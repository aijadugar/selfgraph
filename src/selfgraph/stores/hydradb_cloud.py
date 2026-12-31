from __future__ import annotations

import asyncio
import json
import re
import secrets
import time
from collections.abc import AsyncIterator, Mapping
from contextlib import asynccontextmanager, suppress
from contextvars import ContextVar
from http.client import HTTPConnection, HTTPException, HTTPSConnection
from typing import Any

from pydantic import SecretStr

from .._serde import L_ENTITY_KEY, LABELS
from ..errors import (
    ErrorCode,
    StoreError,
    TransientError,
    ValidationError,
    connection_reason,
    escape_controls,
    mask_uri,
    setting_hint,
)
from ..models import CypherResult, JsonValue
from ._cypher import (
    _ENTITY_KEYS_DONE,
    CONNECT_TIMEOUT,
    LOOKUP_INDEXES,
    AutoCommitStore,
    CypherPrimitives,
    check_lease,
    graph_properties,
)

__all__ = ["HydraDBCloudStore"]

CLOUD_URI = "https://api.hydradb.com"
_MAX_BODY_BYTES = 256 * 1024
_SPLIT_PARAMS = ("rows", "ids", "keys")
_REPLY_SECONDS = 60
_IDLE_SECONDS = 30.0
_WRITE_LEASE_MS = 30_000
_WRITE_WAIT = 10.0
_LEASE_TAKE = (
    "MERGE (l:_SgLease {id: 'write'}) WITH l WHERE coalesce(l.until, 0) < timestamp() "
    "SET l.holder = $holder, l.until = timestamp() + $term RETURN l.holder AS holder"
)
_LEASE_HELD = "MATCH (l:_SgLease {id: 'write'}) WHERE l.holder = $holder SET "
_LEASE_RENEW = f"{_LEASE_HELD}l.until = timestamp() + $term RETURN l.holder AS holder"
_LEASE_FREE = f"{_LEASE_HELD}l.holder = '', l.until = 0"
_ERROR_CODES: dict[int, ErrorCode] = {
    401: "store_auth_failed",
    402: "plan_limit",
    403: "store_auth_failed",
    404: "database_not_found",
    413: "write_too_large",
}
_HELD: ContextVar[tuple[HydraDBCloudStore, dict[str, float]] | None] = ContextVar("hydradb_cloud_lease", default=None)


def _address(uri: str) -> tuple[type[HTTPConnection], str, str]:
    """Split the API address, which must be https unless it is this machine, since requests carry the API key.

    @param uri (str): the address.
    @return (tuple[type[HTTPConnection], str, str]): the connection class, the host and port, and the query path.
    """
    scheme, _, rest = uri.partition("://")
    host, _, path = rest.partition("/")
    local = scheme == "http" and host.split(":")[0] in ("localhost", "127.0.0.1")
    if not host or re.search(r"[@?#\\\s]", rest) or not (scheme == "https" or local):
        raise ValidationError(
            f"invalid HydraDB address {mask_uri(uri)!r}: the 'hydradb-cloud' store expects an https:// URL with no "
            "credentials or query, or http:// on localhost",
            code="invalid_setting",
            field="uri",
        )
    return HTTPConnection if local else HTTPSConnection, host, f"/{path}".rstrip("/") + "/byog/query"


class HydraDBCloudStore(AutoCommitStore, CypherPrimitives):
    isolates_processes = True
    parallel_reads = 4
    _node_page_maps = True
    _property_maps = True

    def __init__(
        self,
        database: str,
        *,
        api_key: str,
        collection: str = "selfgraph",
        uri: str = CLOUD_URI,
    ) -> None:
        for name, key, value in (("database name", "database", database), ("API key", "auth", api_key)):
            if not value or not (value.isascii() and value.isprintable()):
                raise ValidationError(
                    f"the 'hydradb-cloud' store needs a HydraDB {name}; pass {setting_hint(key)}",
                    code="invalid_setting",
                    field=key,
                )
        self._connection, self._host, self._path = _address(uri)
        self.uri = uri
        self._api_key = SecretStr(api_key)
        self._target = {"database": database, "collection": collection}
        self._idle: list[tuple[HTTPConnection, float]] = []

    def _connect(self) -> HTTPConnection:
        """Open a connection, or reuse one that has not been idle long enough for the server to have closed it.

        @return (HTTPConnection): the connection.
        """
        while self._idle:
            conn, since = self._idle.pop()
            if time.monotonic() - since < _IDLE_SECONDS:
                return conn
            conn.close()
        try:
            conn = self._connection(self._host, timeout=CONNECT_TIMEOUT)
            conn.connect()
        except (OSError, HTTPException) as exc:
            raise StoreError(
                f"failed connecting to HydraDB at {self.uri}: {connection_reason(exc)}", code="store_unreachable"
            ) from exc
        conn.sock.settimeout(_REPLY_SECONDS)
        return conn

    def _post(self, body: bytes) -> tuple[int, bytes]:
        """Send one query request and read its reply, on the calling thread.

        @param body (bytes): the JSON body.
        @return (tuple[int, bytes]): the HTTP status and the reply body.
        """
        conn = self._connect()
        headers = {
            "Authorization": f"Bearer {self._api_key.get_secret_value()}",
            "Content-Type": "application/json",
            "User-Agent": "selfgraph",
        }
        try:
            conn.request("POST", self._path, body, headers)
            response = conn.getresponse()
            data = response.read()
        except TimeoutError as exc:
            conn.close()
            raise StoreError(
                f"HydraDB at {self.uri} sent no reply within {_REPLY_SECONDS} seconds", code="store_unreachable"
            ) from exc
        except (OSError, HTTPException) as exc:
            conn.close()
            raise TransientError(
                f"lost the connection to HydraDB at {self.uri}: {connection_reason(exc)}", code="connection_lost"
            ) from exc
        if response.will_close or self._closed:
            conn.close()
        else:
            self._idle.append((conn, time.monotonic()))
        return response.status, data

    def _body(self, query: str, params: Mapping[str, Any] | None) -> bytes:
        """Encode one query request.

        @param query (str): the statement.
        @param params (Mapping[str, Any] | None): its parameters.
        @return (bytes): the JSON body.
        """
        request = {**self._target, "query": query, "params": dict(params or {})}
        return json.dumps(request, ensure_ascii=False, separators=(",", ":")).encode()

    async def _send(self, body: bytes, *, managed: bool = True) -> CypherResult:
        """Send one encoded request and map its reply or its error.

        @param body (bytes): the JSON body.
        @param managed (bool): True for SelfGraph's own statements, whose node and edge maps drop internal properties.
        @return (CypherResult): the rows; the API reports no write counters and no column order.
        """
        self._require_open()
        status, data = await asyncio.to_thread(self._post, body)
        try:
            reply = json.loads(data)
        except ValueError:
            reply = None
        reply = reply if isinstance(reply, dict) else {}
        if status == 200 and isinstance(reply.get("data"), list):
            rows = reply["data"]
            if managed:
                rows = [
                    {k: graph_properties(v.items(), lambda x: x) if isinstance(v, dict) else v for k, v in row.items()}
                    for row in rows
                ]
            return CypherResult(columns=list(rows[0]) if rows else [], rows=rows)
        detail = reply.get("detail")
        message = detail.get("message") if isinstance(detail, dict) else detail
        if isinstance(message, str):
            message = message.replace(self._api_key.get_secret_value(), "***")
        reason = escape_controls(message) if isinstance(message, str) else "no reason given"
        text = f"HydraDB at {self.uri} answered HTTP {status}: {reason}"
        if status == 429 or status >= 500:
            raise TransientError(text, code="store_busy")
        over = status == 400 and "execution time budget" in reason
        raise StoreError(text, code="cypher_run_limit" if over else _ERROR_CODES.get(status, "query_failed"))

    async def _run(self, query: str, params: Mapping[str, Any] | None = None) -> CypherResult:
        """Run one of SelfGraph's statements, splitting its rows or ids over several requests when they do not fit one.

        @param query (str): the statement.
        @param params (Mapping[str, Any] | None): its parameters.
        @return (CypherResult): the rows of every request.
        """
        self._require_lease()
        body = self._body(query, params)
        given = params or {}
        key = next((k for k in _SPLIT_PARAMS if len(given.get(k) or ()) > 1), None)
        if len(body) <= _MAX_BODY_BYTES or key is None:
            return await self._send(body)
        half = len(given[key]) // 2
        first = await self._run(query, {**given, key: given[key][:half]})
        second = await self._run(query, {**given, key: given[key][half:]})
        return CypherResult(columns=first.columns, rows=first.rows + second.rows)

    async def run_cypher(
        self,
        query: str,
        params: Mapping[str, JsonValue] | None = None,
        *,
        timeout: float | None = None,
        max_rows: int | None = None,
    ) -> CypherResult:
        """Run one raw statement in one request, never split, under the time budget the API sets.

        @param query (str): the statement.
        @param params (Mapping[str, JsonValue] | None): its parameters.
        @param timeout (float | None): ignored, since the API takes no query timeout.
        @param max_rows (int | None): most rows it may return, which the graph checks on the result.
        @return (CypherResult): the rows.
        """
        self._require_lease()
        return await self._send(self._body(query, params), managed=False)

    def _scope(self) -> object:
        """What a running write must hold for this store's writes to join it: its server graph, which has one lease.

        @return (object): a value every store object on the same server graph shares.
        """
        return ("hydradb-cloud", self._host, self._path, *self._target.values())

    def _require_lease(self) -> None:
        """Fail when the write lease this store holds has expired or passed to another writer.

        @return (None): nothing; raises TransientError with code write_conflict.
        """
        check_lease(_HELD.get(), self, f"HydraDB database {self._target['database']}")

    @asynccontextmanager
    async def _hold_writers(self) -> AsyncIterator[None]:
        """Hold the collection's write lease for one write, so writers on other machines or stores wait their turn.

        @return (AsyncIterator[None]): held, and renewed, until the write finishes.
        """
        lease = {"holder": secrets.token_hex(16), "term": _WRITE_LEASE_MS}
        deadline, pause = time.monotonic() + _WRITE_WAIT, 0.1
        while True:
            sent = time.monotonic()
            if (await self._run(_LEASE_TAKE, lease)).rows:
                break
            if sent >= deadline:
                raise TransientError(
                    f"HydraDB database {self._target['database']} is locked by another writer", code="write_conflict"
                )
            await asyncio.sleep(pause)
            pause = min(pause * 2, 1.0)
        state = {"until": sent + _WRITE_LEASE_MS / 1000}
        held = _HELD.set((self, state))
        done = asyncio.Event()
        renew = asyncio.create_task(self._renew_lease(lease, state, done))
        try:
            yield
        finally:
            done.set()
            _HELD.reset(held)
            await self._release_writers(lease, renew)

    async def _release_writers(self, lease: dict[str, Any], renew: asyncio.Task[None]) -> None:
        """Wait a lease term for the last renewal, then free the lease, each step bound on its own.

        The renewal runs in threads, so cancelling it would not stop a request already in flight, which would reach the
        server after the free; the renewal is told to stop instead, and its last request is drained first. The drain may
        time out when the server is slow to reply, but the owner-checked release is still attempted, so a renewal the
        server granted cannot keep the lease for another term: a renewal that lands after the free finds the lease
        cleared or held by another writer, and sets nothing.

        @param lease (dict[str, Any]): the lease parameters.
        @param renew (asyncio.Task[None]): the renewal task, told to stop.
        @return (None): nothing.
        """
        with suppress(Exception):
            await asyncio.wait_for(asyncio.shield(renew), _WRITE_LEASE_MS / 1000)
        with suppress(Exception):
            await asyncio.wait_for(self._send(self._body(_LEASE_FREE, lease)), _WRITE_LEASE_MS / 1000)

    async def _renew_lease(self, lease: dict[str, Any], state: dict[str, float], done: asyncio.Event) -> None:
        """Extend the write lease while the write runs, moving its expiry only when the server matched the renewal.

        @param lease (dict[str, Any]): the lease parameters.
        @param state (dict[str, float]): the confirmed expiry, on the monotonic clock; 0 once the lease is lost.
        @param done (asyncio.Event): set when the write finishes.
        @return (None): nothing; returns once done is set, or once the lease is lost.
        """
        while state["until"]:
            with suppress(asyncio.TimeoutError):
                await asyncio.wait_for(done.wait(), _WRITE_LEASE_MS / 3000)
                return
            sent = time.monotonic()
            try:
                held = await self._send(self._body(_LEASE_RENEW, lease))
            except StoreError:
                continue
            if not held.rows or time.monotonic() >= state["until"]:
                state["until"] = 0
                return
            state["until"] = sent + _WRITE_LEASE_MS / 1000

    async def initialize(self) -> None:
        """Create the id, evidence target and entity key indexes and backfill missing keys once; later opens only read
        the marker the last backfill writes.

        @return (None): nothing.
        """
        if await self.node_exists(label=L_ENTITY_KEY, **_ENTITY_KEYS_DONE):
            return
        for label, prop in [*((label, "id") for label in LABELS), *LOOKUP_INDEXES]:
            try:
                await self._run(f"CREATE INDEX FOR (n:{label}) ON (n.{prop})")
            except StoreError as exc:
                if "already indexed" not in str(exc):
                    raise
        await self._backfill_edge_keys()
        await self._backfill_entity_keys()

    async def close(self) -> None:
        """Close the idle connections; later calls fail with StoreError."""
        self._closed = True
        while self._idle:
            self._idle.pop()[0].close()
