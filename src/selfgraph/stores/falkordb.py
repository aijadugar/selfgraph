from __future__ import annotations

import asyncio
import inspect
import logging
import math
import secrets
import time
from collections.abc import AsyncIterator, Mapping
from contextlib import asynccontextmanager, suppress
from contextvars import ContextVar
from typing import Any

from .._cypher_guard import cypher_timeout_error, timeout_ms
from .._serde import LABELS
from ..errors import (
    SelfGraphError,
    StoreError,
    TransientError,
    connection_lost,
    connection_reason,
    escape_controls,
    install_command,
    missing_store,
)
from ..models import CypherResult, JsonValue, check_options
from ._cypher import (
    CONNECT_TIMEOUT,
    LOOKUP_INDEXES,
    READ_TIMEOUT,
    WRITE_COUNTERS,
    AutoCommitStore,
    CypherPrimitives,
    check_lease,
    check_read_timeout,
    graph_properties,
    within,
)

__all__ = ["FalkorDBStore"]

_TRANSIENT_MARKERS = (
    "max pending queries",
    "too many connections",
    "timeout",
    "timed out",
    "busy",
    "deadlock",
    "try again",
)
_EDGE_CREATE = "CREATE (a)-["
_WRITE_LEASE_MS = 10_000
_WRITE_WAIT = 5.0
_RELEASE = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0"
_RENEW = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) end return 0"
_HELD: ContextVar[tuple[FalkorDBStore, dict[str, float]] | None] = ContextVar("falkordb_lease", default=None)

_log = logging.getLogger(__name__)


def _to_json(value: object) -> object:
    """Convert FalkorDB graph values to plain JSON.

    @param value (object): the value to convert.
    @return (object): the plain-JSON equivalent.
    """
    if value is None or type(value) in (str, int, bool):
        return value
    if type(value) is float:
        return value if math.isfinite(value) else None
    props = getattr(value, "properties", None)
    if props is not None:
        return graph_properties(props.items(), _to_json)
    nodes, edges = getattr(value, "nodes", None), getattr(value, "edges", None)
    if callable(nodes) and callable(edges):
        return {"nodes": [_to_json(n) for n in nodes()], "relationships": [_to_json(e) for e in edges()]}
    if isinstance(value, float) and not math.isfinite(value):
        return None
    if isinstance(value, dict):
        return {k: _to_json(v) for k, v in value.items()}
    if isinstance(value, list | tuple):
        return [_to_json(v) for v in value]
    if isinstance(value, str | int | float | bool) or value is None:
        return value
    iso = getattr(value, "isoformat", None)
    return iso() if callable(iso) else str(value)


def _failure(exc: Exception, where: str) -> StoreError:
    """The SelfGraph error for a failed FalkorDB command: TransientError when the server was busy or the link dropped.

    @param exc (Exception): the driver error.
    @param where (str): host:port, for the message.
    @return (StoreError): the error to raise.
    """
    if connection_lost(exc):
        return TransientError(
            f"lost the connection to FalkorDB at {where}: {connection_reason(exc)}", code="connection_lost"
        )
    lowered = str(exc).lower()
    if type(exc).__name__ == "ConnectionError" and " connecting to " in lowered:
        return StoreError(
            f"failed connecting to FalkorDB at {where}: {connection_reason(exc)}", code="store_unreachable"
        )
    if any(k in lowered for k in _TRANSIENT_MARKERS):
        return TransientError(f"FalkorDB transient error: {exc}", code="store_busy")
    return StoreError(f"FalkorDB query failed: {escape_controls(str(exc))}")


class FalkorDBStore(AutoCommitStore, CypherPrimitives):
    isolates_processes = True

    def __init__(
        self,
        host: str = "localhost",
        port: int = 6379,
        *,
        graph: str = "selfgraph",
        read_only: bool = False,
        read_timeout: float | None = READ_TIMEOUT,
        **client_kwargs: object,
    ) -> None:
        try:
            from falkordb.asyncio import FalkorDB
        except ImportError as exc:  # pragma: no cover
            raise StoreError(
                f"the 'falkordb' package is required for FalkorDBStore; {install_command('falkordb')}",
                code="missing_package",
            ) from exc
        client_options = [
            p for p in inspect.signature(FalkorDB.__init__).parameters if p not in {"self", "host", "port"}
        ]
        check_options("FalkorDBStore", client_kwargs, ["graph", "read_only", "read_timeout", *client_options])
        self._read_timeout = check_read_timeout(read_timeout)
        client_kwargs.setdefault("socket_connect_timeout", CONNECT_TIMEOUT)
        self._FalkorDB = FalkorDB
        self._host, self._port, self._graph_name, self._client_kwargs = host, port, graph, client_kwargs
        self._read_only = read_only
        self._db: Any = None
        self._graph: Any = None
        self._cap_unknown = False

    def _ensure_connected(self) -> None:
        """Connect to FalkorDB on first use so construction stays lazy like the other stores.

        @return (None): nothing; raises StoreError when the server is unreachable.
        """
        if self._graph is None:
            try:
                self._db = self._FalkorDB(host=self._host, port=self._port, **self._client_kwargs)
                self._graph = self._db.select_graph(self._graph_name)
            except Exception as exc:  # noqa: BLE001
                raise StoreError(
                    f"failed connecting to FalkorDB at {self._host}:{self._port}: {connection_reason(exc)}",
                    code="store_unreachable",
                ) from exc

    async def _run(self, query: str, params: Mapping[str, Any] | None = None) -> CypherResult:
        """Run one of SelfGraph's statements, once more when the connection drops before its reply.

        The statement can have run before the drop. Every one but a plain edge CREATE has the same effect twice.
        When the server cannot be reached again yet, the drop is raised, so the caller's retry waits for it.

        @param query (str): the statement.
        @param params (Mapping[str, Any] | None): its parameters.
        @return (CypherResult): the rows.
        """
        try:
            return await self._send(query, params)
        except TransientError as exc:
            if exc.code != "connection_lost" or _EDGE_CREATE in query:
                raise
            try:
                return await self._send(query, params)
            except StoreError as again:
                raise (exc if again.code == "store_unreachable" else again) from None

    async def _send(
        self, query: str, params: Mapping[str, Any] | None = None, *, timeout: float | None = None
    ) -> CypherResult:
        """Send one statement, with FalkorDB's per-query timeout when one is given.

        @param query (str): the statement.
        @param params (Mapping[str, Any] | None): its parameters.
        @param timeout (float | None): seconds it may run, or None for the server default.
        @return (CypherResult): the rows.
        """
        self._require_lease()
        self._require_open()
        self._ensure_connected()
        run = self._graph.ro_query if self._read_only else self._graph.query
        limit = {} if timeout is None else {"timeout": timeout_ms(timeout)}
        where = f"{self._host}:{self._port}"
        try:
            res = await within(run(query, dict(params or {}), **limit), self._deadline(timeout), where)
        except SelfGraphError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise _failure(exc, where) from exc
        columns = [head[-1] for head in (res.header or [])]
        rows = [{col: _to_json(val) for col, val in zip(columns, row, strict=False)} for row in (res.result_set or [])]
        counters = {name: int(getattr(res, name, 0) or 0) for name in WRITE_COUNTERS}
        return CypherResult(columns=columns, rows=rows, counters={k: v for k, v in counters.items() if v})

    async def _redis(self, *args: object) -> object:
        """Send one Redis command on the graph's connection.

        @param args (object): the command and its arguments.
        @return (object): the reply.
        """
        self._require_open()
        self._ensure_connected()
        where = f"{self._host}:{self._port}"
        try:
            return await within(self._db.connection.execute_command(*args), self._deadline(), where)
        except SelfGraphError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise _failure(exc, where) from exc

    def _scope(self) -> object:
        """What a running write must hold for this store's writes to join it: its server graph, which has one lease.

        @return (object): a value every store object on the same server graph shares.
        """
        return ("falkordb", self._host, self._port, self._graph_name)

    def _require_lease(self) -> None:
        """Fail when the write lease this store holds has expired or passed to another writer.

        @return (None): nothing; raises TransientError with code write_conflict.
        """
        check_lease(_HELD.get(), self, f"FalkorDB graph {self._graph_name}")

    @asynccontextmanager
    async def _hold_writers(self) -> AsyncIterator[None]:
        """Hold a Redis lease on the graph for one write, so writers in other processes or stores wait their turn.

        @return (AsyncIterator[None]): held, and renewed, until the write finishes.
        """
        key, token = f"selfgraph:write-lock:{self._graph_name}", secrets.token_hex(16)
        deadline = time.monotonic() + _WRITE_WAIT
        while True:
            sent = time.monotonic()
            if await self._redis("SET", key, token, "NX", "PX", _WRITE_LEASE_MS):
                break
            if time.monotonic() >= deadline:
                raise TransientError(
                    f"FalkorDB graph {self._graph_name} is locked by another writer", code="write_conflict"
                )
            await asyncio.sleep(0.02)
        state = {"until": sent + _WRITE_LEASE_MS / 1000}
        held = _HELD.set((self, state))
        done = asyncio.Event()
        renew = asyncio.create_task(self._renew_lease(key, token, state, done))
        try:
            yield
        finally:
            done.set()
            _HELD.reset(held)
            await self._release_writers(key, token, renew)

    async def _release_writers(self, key: str, token: str, renew: asyncio.Task[None]) -> None:
        """Wait a lease term for the last renewal, then free the lease, each step bound on its own.

        Cancelling the renewal would drop the reply to a renewal already sent, leaving that request to reach the server
        after the release, so the renewal is told to stop instead and its last request is drained first. The drain may
        time out when the server is slow to reply, but the owner-checked release is still attempted, so a renewal the
        server granted cannot keep the lease for another term: a renewal that lands after the release finds the key
        gone or held by another writer, and the script leaves it alone.

        @param key (str): the lease key.
        @param token (str): this write's token.
        @param renew (asyncio.Task[None]): the renewal task, told to stop.
        @return (None): nothing.
        """
        with suppress(Exception):
            await asyncio.wait_for(asyncio.shield(renew), _WRITE_LEASE_MS / 1000)
        with suppress(Exception):
            await asyncio.wait_for(self._redis("EVAL", _RELEASE, 1, key, token), _WRITE_LEASE_MS / 1000)

    async def _renew_lease(self, key: str, token: str, state: dict[str, float], done: asyncio.Event) -> None:
        """Extend the write lease while this store still holds it, moving its expiry only when the server renewed it.

        @param key (str): the lease key.
        @param token (str): this write's token.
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
                renewed = await self._redis("EVAL", _RENEW, 1, key, token, _WRITE_LEASE_MS)
            except StoreError:
                continue
            state["until"] = sent + _WRITE_LEASE_MS / 1000 if renewed else 0

    async def run_cypher(
        self,
        query: str,
        params: Mapping[str, JsonValue] | None = None,
        *,
        timeout: float | None = None,
        max_rows: int | None = None,
    ) -> CypherResult:
        """Run one raw statement with FalkorDB's per-query timeout, raising when the server's result cap cut it short.

        @param query (str): the statement.
        @param params (Mapping[str, JsonValue] | None): its parameters.
        @param timeout (float | None): seconds it may run, or None for the server default.
        @param max_rows (int | None): most rows it may return, which the graph checks on the result.
        @return (CypherResult): the rows.
        """
        try:
            result = await self._send(query, params, timeout=timeout)
        except TransientError as exc:
            if timeout is not None and "timed out" in str(exc).lower():
                raise cypher_timeout_error(timeout) from exc
            raise
        if result.rows and (max_rows is None or len(result.rows) <= max_rows):
            cap = await self._resultset_size()
            if cap is not None and 0 <= cap <= len(result.rows):
                raise StoreError(
                    f"run_cypher stopped the query at the FalkorDB server's RESULTSET_SIZE cap of {cap} rows, "
                    "which drops any rows past it",
                    code="cypher_run_limit",
                )
        return result

    async def _resultset_size(self) -> int | None:
        """Read the server's RESULTSET_SIZE, the most rows FalkorDB returns for one query, warning once when it cannot.

        @return (int | None): the cap, negative when unlimited, or None when the server does not say.
        """
        try:
            return int(await self._db.config_get("RESULTSET_SIZE"))
        except Exception as exc:  # noqa: BLE001
            if not self._cap_unknown:
                self._cap_unknown = True
                _log.warning(
                    "could not read RESULTSET_SIZE from FalkorDB at %s:%s, so run_cypher cannot tell when the server "
                    "cuts a result short: %s",
                    self._host,
                    self._port,
                    escape_controls(connection_reason(exc)),
                )
            return None

    async def initialize(self) -> None:
        """Create the FalkorDB graph key and the id, evidence target and entity key indexes, then backfill missing
        keys; a read-only store only checks that the graph exists.

        @return (None): nothing.
        """
        if self._read_only:
            self._require_open()
            self._ensure_connected()
            try:
                graphs = await self._db.list_graphs()
            except Exception as exc:  # noqa: BLE001
                raise _failure(exc, f"{self._host}:{self._port}") from exc
            if self._graph_name not in graphs:
                raise missing_store(f"FalkorDB has no graph {self._graph_name!r}", "database")
            return
        await self._run("CREATE (n:_SgInit) DELETE n")
        for label, prop in [*((label, "id") for label in LABELS), *LOOKUP_INDEXES]:
            try:
                await self._run(f"CREATE INDEX ON :{label}({prop})")
            except StoreError as exc:
                if str(exc) != f"FalkorDB query failed: Attribute '{prop}' is already indexed":
                    raise
        await self._backfill_edge_keys()
        await self._backfill_entity_keys()

    async def close(self) -> None:
        """Close the underlying connection; later calls fail with StoreError."""
        self._closed = True
        if self._db is None:
            return
        close = getattr(self._db, "aclose", None) or getattr(getattr(self._db, "connection", None), "aclose", None)
        if close is not None:
            await close()
