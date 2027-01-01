from __future__ import annotations

import asyncio
import json
import logging
import math
import re
import sys
import threading
import time
from collections.abc import Awaitable, Callable, Iterable, Iterator, Mapping
from concurrent.futures import Future
from contextlib import asynccontextmanager, contextmanager
from contextvars import ContextVar
from functools import lru_cache
from typing import TYPE_CHECKING, Any, TypeVar, cast

from .._cypher_guard import check_run_limits
from .._ops import _batches
from .._serde import L_EDGE_KEY, L_ENTITY, L_ENTITY_KEY, L_EVIDENCE, LABELS, decode_entity
from ..errors import (
    STORE_CLOSED_MESSAGE,
    SelfGraphError,
    StoreError,
    TransientError,
    ValidationError,
    connection_lost,
    connection_reason,
    escape_controls,
    inconsistent_snapshot,
    mask_uri,
    redact_uri,
    require_encoded_userinfo,
    setting_hint,
    split_scheme,
)
from ..ids import quote_label, quote_reltype, require_identifier
from ..models import CypherResult, JsonValue, check_options
from ..protocols import StorePlan
from ..resolution import lookup_keys
from ._plans import render_plan

if TYPE_CHECKING:
    from neo4j import AsyncDriver, Auth
    from neo4j.graph import Node, Path, Relationship


CONNECT_TIMEOUT = 10.0
READ_TIMEOUT = 30.0
NO_REPLY = "sent no reply within"
_WRITE_BATCH = 500
MAX_WRITE_BYTES = 8 * 1024 * 1024
_BOLT_DRIVER_OPTIONS = (
    "auth",
    "database",
    "user_agent",
    "connection_timeout",
    "connection_acquisition_timeout",
    "max_connection_lifetime",
    "max_connection_pool_size",
    "keep_alive",
    "encrypted",
    "trusted_certificates",
    "resolver",
    "fetch_size",
    "max_transaction_retry_time",
    "notifications_min_severity",
)
_SELFGRAPH_BOLT_KEYS = frozenset({"connection_timeout", "connection_acquisition_timeout", "notifications_min_severity"})
_AUTH_MARKERS = ("security.unauthorized", "security.unauthenticated", "autherror", "authentication failure")
_MISSING_DB_MARKERS = (
    "databasenotfound",
    "unknown graph database",
    "unknown database",
    "database does not exist",
    "graph not found",
)
_UNREACHABLE_MARKERS = (
    "serviceunavailable",
    "couldn't connect",
    "failed to establish",
    "connection refused",
    "connection acquisition timed out",
)
_SYNTAX_MARKERS = ("syntax", "parsing error", "parse error")
_BOLT_SCHEMES = ("bolt", "bolt+s", "bolt+ssc", "neo4j", "neo4j+s", "neo4j+ssc")
_DETAIL_CHARS = 120
INTERNAL_PROPERTIES = frozenset({"_lock", "_keys"})
LOOKUP_INDEXES = ((L_EVIDENCE, "target_id"), (L_ENTITY_KEY, "key"), (L_ENTITY_KEY, "eid"))
_UNKEYED = "*"
_ENTITY_KEY_SEP = "\n"


class _DecodeErrorLogFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        """Drop the driver's own log line for a response it could not decode, which query_error reports instead.

        @param record (logging.LogRecord): the driver log record.
        @return (bool): False when an error record has a UnicodeDecodeError among its arguments, else True.
        """
        return record.levelno < logging.ERROR or not any(isinstance(arg, UnicodeDecodeError) for arg in record.args)


_DECODE_ERROR_LOG_FILTER = _DecodeErrorLogFilter()


def parse_auth(auth: object, default_user: str | None = "neo4j") -> tuple[str | None, str] | None:
    """Split 'user:password' auth; a bare token is the password for default_user, and a pair passes through.

    @param auth (object): the auth setting: a string, a (user, password) pair, or None.
    @param default_user (str | None): the user for a bare token.
    @return (tuple[str | None, str] | None): the user and password, or None without auth.
    """
    if auth is None or auth == "":
        return None
    if isinstance(auth, tuple | list) and len(auth) == 2 and all(isinstance(part, str) for part in auth):
        return auth[0], auth[1]
    if not isinstance(auth, str):
        raise ValidationError("auth must be 'user:password', a bare token, or a (user, password) pair")
    user, sep, secret = auth.partition(":")
    return (user, secret) if sep else (default_user, user)


def bolt_auth(auth: object) -> Auth | tuple[str | None, str] | None:
    """Normalize a Bolt store's auth: a driver auth object passes through, anything else goes through parse_auth.

    @param auth (object): 'user:password', a bare token (user neo4j), a (user, password) pair, a neo4j Auth, or None.
    @return (Auth | tuple[str | None, str] | None): the auth the driver takes, or None.
    """
    if not isinstance(auth, str | tuple | list) and hasattr(auth, "scheme"):
        return cast("Auth", auth)
    return parse_auth(auth)


def _rejected_options(exc: BaseException) -> list[str]:
    """The option names a Bolt driver rejected as unexpected, dropping the ones selfgraph sets itself.

    @param exc (BaseException): the driver error.
    @return (list[str]): the caller's unrecognized option names, in the order the driver reported them.
    """
    marker = "Unexpected config keys:"
    text = str(exc)
    at = text.find(marker)
    if at < 0:
        return []
    names = (part.strip() for part in text[at + len(marker) :].split(","))
    return [name for name in names if name and name not in _SELFGRAPH_BOLT_KEYS]


def bolt_driver(uri: str, auth: object, *, store: str = "the store", **kwargs: object) -> AsyncDriver:
    """Open an async Bolt driver with bounded connect timeouts.

    Raises ValidationError on an unencoded user or password or an unknown driver option, and StoreError on a bad URI
    or driver config. The driver's own error quotes the raw URI, so the StoreError is raised after its except block,
    leaving it out of the traceback.

    @param uri (str): the Bolt URI.
    @param auth (object): the auth, as bolt_auth takes it.
    @param store (str): the store class name, for an unknown-option message.
    @param kwargs (object): extra driver config; connection_timeout and connection_acquisition_timeout default to 10 s.
    @return (AsyncDriver): the driver.
    """
    credentials = cast("Auth", bolt_auth(auth))
    try:
        from neo4j import AsyncGraphDatabase
    except ImportError as exc:  # pragma: no cover
        raise StoreError("the 'neo4j' Bolt driver is required; pip install neo4j", code="missing_package") from exc
    require_encoded_userinfo(uri)
    scheme, rest = split_scheme(uri)
    if not scheme:
        raise StoreError(
            f"{mask_uri(uri)!r} has no scheme; add bolt://, as in bolt://host:port", code="invalid_setting", field="uri"
        )
    if scheme.lower() not in _BOLT_SCHEMES:
        raise StoreError(
            f"{mask_uri(uri)!r} is not a Bolt URI; use bolt://host:port", code="invalid_setting", field="uri"
        )
    port = re.search(r":([0-9]+)$", re.split(r"[/?#]", rest)[0].rpartition("@")[2])
    if port and not 1 <= int(port[1]) <= 65535:
        raise StoreError(
            f"port {int(port[1])} in {mask_uri(uri)!r} is outside 1 to 65535", code="invalid_setting", field="uri"
        )
    logging.getLogger("neo4j.io").addFilter(_DECODE_ERROR_LOG_FILTER)
    kwargs.setdefault("connection_timeout", CONNECT_TIMEOUT)
    kwargs.setdefault("connection_acquisition_timeout", CONNECT_TIMEOUT)
    try:
        return AsyncGraphDatabase.driver(uri, auth=credentials, **kwargs)
    except Exception as exc:  # noqa: BLE001
        check_options(store, _rejected_options(exc), _BOLT_DRIVER_OPTIONS)
        reason = redact_uri(str(exc), uri)
    raise StoreError(f"cannot open a Bolt driver for {mask_uri(uri)!r}: {reason}", code="invalid_setting", field="uri")


_T = TypeVar("_T")


def check_read_timeout(value: object) -> float | None:
    """Check a store's read_timeout: seconds a call may wait for the server past its own query timeout, or None.

    @param value (object): the option value.
    @return (float | None): the seconds, or None for no bound.
    """
    if value is None:
        return None
    check_run_limits(value, 1, "read_")
    return float(value)  # type: ignore[arg-type]


def check_busy_timeout(value: object) -> float:
    """Check a store's busy_timeout: seconds to wait for a lock another process holds; 0 waits not at all.

    @param value (object): the option value.
    @return (float): the seconds.
    """
    try:
        seconds = float(value) if isinstance(value, int | float) and not isinstance(value, bool) else math.nan
    except OverflowError:
        seconds = math.inf
    if not 0 <= seconds < math.inf:
        raise StoreError(
            f"busy_timeout must be a non-negative number of seconds, got {value!r}",
            code="invalid_setting",
            field="busy_timeout",
        )
    return seconds


async def within(work: Awaitable[_T], seconds: float | None, server: str, where: str = "") -> _T:
    """Await one exchange with a server, failing with store_unreachable when no reply comes in time.

    @param work (Awaitable[_T]): the exchange.
    @param seconds (float | None): how long to wait, or None to wait for ever.
    @param server (str): the server for the message, with any credentials masked.
    @param where (str): text for the message on where to look, such as the server's log, or "".
    @return (_T): the exchange's result.
    """
    if seconds is None:
        return await work
    try:
        return await asyncio.wait_for(work, seconds)
    except asyncio.TimeoutError:
        raise StoreError(
            f"the server at {server} {NO_REPLY} {seconds!r} seconds; check that it is running and not "
            f"stalled{where}, or raise read_timeout for slow queries",
            code="store_unreachable",
        ) from None


def bolt_failure(exc: BaseException) -> str | None:
    """Classify a Bolt error as a failed login, a missing database, a dropped connection, or an unreachable server.

    @param exc (BaseException): the driver exception.
    @return (str | None): "auth", "database", "lost", or "unreachable", or None when the error is something else.
    """
    lowered = f"{getattr(exc, 'code', '') or ''} {type(exc).__name__} {exc}".lower()
    if any(k in lowered for k in _AUTH_MARKERS):
        return "auth"
    if any(k in lowered for k in _MISSING_DB_MARKERS):
        return "database"
    if connection_lost(exc):
        return "lost"
    if any(k in lowered for k in _UNREACHABLE_MARKERS):
        return "unreachable"
    return None


def bolt_error(exc: BaseException, uri: str, database: str | None, has_auth: bool = True) -> StoreError | None:
    """Map a failed login, missing database, or unreachable server to a StoreError, and a drop to a TransientError.

    @param exc (BaseException): the driver exception.
    @param uri (str): the Bolt URI, for the message.
    @param database (str | None): the database name, for the message.
    @param has_auth (bool): whether the store was given credentials, so a failed login without them says so.
    @return (StoreError | None): the error to raise, or None when the error is something else.
    """
    failure = bolt_failure(exc)
    if failure == "auth" and not has_auth:
        return StoreError(
            f"authentication failed for {mask_uri(uri)}: no credentials were given; pass {setting_hint('auth')}",
            code="store_auth_failed",
        )
    if failure == "auth":
        return StoreError(
            f"authentication failed for {mask_uri(uri)}: check the token/password", code="store_auth_failed"
        )
    if failure == "database":
        return StoreError(
            f"database {database!r} not found" if database else "database not found", code="database_not_found"
        )
    if failure == "lost":
        return TransientError(
            f"lost the connection to {mask_uri(uri)}: {redact_uri(connection_reason(exc), uri)}", code="connection_lost"
        )
    if failure == "unreachable":
        return StoreError(
            f"could not connect to {mask_uri(uri)}: {redact_uri(connection_reason(exc), uri)}", code="store_unreachable"
        )
    return None


def syntax_detail(exc: BaseException) -> str | None:
    """The first line of a syntax error's message, cut to a readable length, without the engine's expected-token list.

    @param exc (BaseException): the driver exception.
    @return (str | None): the trimmed message, or None when the error is not a syntax error.
    """
    if not any(k in f"{getattr(exc, 'code', '') or ''} {exc}".lower() for k in _SYNTAX_MARKERS):
        return None
    lines = str(getattr(exc, "message", None) or exc).strip().splitlines()
    head = lines[0] if lines else ""
    return head if len(head) <= _DETAIL_CHARS else f"{head[: _DETAIL_CHARS - 3]}..."


def query_error(
    exc: BaseException,
    uri: str,
    database: str | None,
    engine: str,
    transient: Callable[[str], bool],
    has_auth: bool = True,
) -> StoreError:
    """Map a Bolt query error to a connection StoreError, a TransientError for a retryable race, or a StoreError.

    @param exc (BaseException): the driver exception; a UnicodeDecodeError stands for the server's message, read with
        replacement characters.
    @param uri (str): the Bolt URI, for connection errors.
    @param database (str | None): the database name, for a missing-database error.
    @param engine (str): the engine name for the message.
    @param transient (Callable[[str], bool]): whether the lowercased error code and message is a retryable race.
    @param has_auth (bool): whether the store was given credentials.
    @return (StoreError): the library error to raise.
    """
    if isinstance(exc, UnicodeDecodeError):
        exc = ValueError(exc.object.decode("utf-8", "replace"))
    connection = bolt_error(exc, uri, database, has_auth)
    if connection is not None:
        return connection
    if transient(f"{getattr(exc, 'code', '') or ''} {exc}".lower()):
        return TransientError(f"{engine} transaction conflict: {exc}")
    return StoreError(f"{engine} query failed: {escape_controls(str(syntax_detail(exc) or exc))}")


_NESTED_WAIT = 5.0
_IN_WRITE: ContextVar[tuple[list[object], ...]] = ContextVar("selfgraph_in_write", default=())


WRITE_COUNTERS = (
    "nodes_created",
    "nodes_deleted",
    "relationships_created",
    "relationships_deleted",
    "properties_set",
)
_COUNTER_NAMES = (*WRITE_COUNTERS, "labels_added", "labels_removed")


def graph_properties(items: Iterable[tuple[str, Any]], convert: Callable[[Any], Any]) -> dict[str, Any]:
    """The JSON properties of a returned node or relationship, without SelfGraph's internal ones such as _lock.

    @param items (Iterable[tuple[str, Any]]): the property name and value pairs.
    @param convert (Callable[[Any], Any]): converts each value to plain JSON.
    @return (dict[str, Any]): the properties.
    """
    return {k: convert(v) for k, v in items if k not in INTERNAL_PROPERTIES}


def _to_json(value: object) -> object:
    """Convert Bolt graph types to plain JSON; a Bolt value exists only once the driver is loaded, so it is not loaded.

    @param value (object): the value to convert.
    @return (object): the plain-JSON equivalent.
    """
    if value is None or type(value) in (str, int, float, bool):
        return value
    graph = sys.modules.get("neo4j.graph")
    if graph is not None and isinstance(value, graph.Node | graph.Relationship):
        return graph_properties(cast("Node | Relationship", value).items(), _to_json)
    if graph is not None and isinstance(value, graph.Path):
        path = cast("Path", value)
        return {"nodes": [_to_json(n) for n in path.nodes], "relationships": [_to_json(r) for r in path.relationships]}
    if isinstance(value, bytes | bytearray):
        return value.hex()
    iso = getattr(value, "isoformat", None)
    if callable(iso):
        return iso()
    if type(value).__name__ in ("Duration", "Point"):
        return str(value)
    if isinstance(value, dict):
        return {k: _to_json(v) for k, v in value.items()}
    if isinstance(value, list | tuple):
        return [_to_json(v) for v in value]
    return value


def entity_keys(props: Mapping[str, Any]) -> frozenset[str]:
    """The match keys of a stored entity, none for a document that is not a readable entity.

    @param props (Mapping[str, Any]): the encoded entity properties.
    @return (frozenset[str]): its keys, as resolution.lookup_keys derives them.
    """
    try:
        ent = decode_entity(dict(props))
    except (SelfGraphError, AttributeError, KeyError, RecursionError, TypeError, ValueError):
        return frozenset()
    return lookup_keys(ent.id, ent.name, ent.aliases, ent.external_ids)


def _with_keys(label: str, props: dict) -> dict:
    """The properties to write for a node, with an entity's match keys as _keys, or null when they are not known.

    @param label (str): the node label.
    @param props (dict): the encoded properties, which may be a partial update.
    @return (dict): the properties, with _keys on an entity.
    """
    if label != L_ENTITY:
        return props
    keys = entity_keys(props) if {"name", "aliases", "external_ids_json"} <= props.keys() else frozenset()
    return {**props, "_keys": sorted(keys) or None}


def _edge_row(row: dict) -> dict:
    """An edge from an r, from_e (from id), to_e (to id) and t (edge type) row.

    @param row (dict): the row.
    @return (dict): the edge's props, from_id, to_id and type.
    """
    return {"props": row["r"], "from_id": row["from_e"], "to_id": row["to_e"], "type": row["t"]}


@lru_cache(maxsize=1024)
def _require_names(names: tuple[str, ...]) -> None:
    """Reject names that are not all plain identifiers, checking each set of names a store writes once.

    @param names (tuple[str, ...]): the property names.
    @return (None): nothing; raises ValidationError, which is never cached.
    """
    for name in names:
        require_identifier(name)


def require_keys(props: Mapping[str, Any]) -> None:
    """Reject a property map whose keys are not all plain identifiers.

    @param props (Mapping[str, Any]): the properties about to be written.
    @return (None): nothing.
    """
    _require_names(tuple(props))


def where_equals(alias: str, equals: dict | None, where: list[str], params: dict) -> None:
    """Add one alias.key = $eqN clause per equality-filter entry, in sorted key order, and bind its parameter.

    @param alias (str): the node or relationship variable.
    @param equals (dict | None): the property filter.
    @param where (list[str]): the clauses to extend.
    @param params (dict): the parameters to extend.
    @return (None): nothing.
    """
    for i, (key, value) in enumerate(sorted((equals or {}).items())):
        where.append(f"{alias}.{require_identifier(key)} = $eq{i}")
        params[f"eq{i}"] = value


def where_any_of(alias: str, any_of: dict | None, where: list[str], params: dict) -> None:
    """Add one alias.key IN $inN clause per membership-filter entry, in sorted key order, and bind its parameter.

    @param alias (str): the node or relationship variable.
    @param any_of (dict | None): property name to the list of accepted values.
    @param where (list[str]): the clauses to extend.
    @param params (dict): the parameters to extend.
    @return (None): nothing.
    """
    for i, (key, values) in enumerate(sorted((any_of or {}).items())):
        where.append(f"{alias}.{require_identifier(key)} IN $in{i}")
        params[f"in{i}"] = list(values)


def where_after(column: str, id_gt: str | None, where: list[str], params: dict) -> None:
    """Add a column > $id_gt clause for keyset paging when id_gt is given, and bind its parameter.

    @param column (str): the id column, qualified with its variable.
    @param id_gt (str | None): the id to resume after, or None for no clause.
    @param where (list[str]): the clauses to extend.
    @param params (dict): the parameters to extend.
    @return (None): nothing.
    """
    if id_gt is not None:
        where.append(f"{column} > $id_gt")
        params["id_gt"] = id_gt


class CypherRunner:
    _closed = False
    _read_timeout: float | None = None

    def _deadline(self, timeout: float | None = None) -> float | None:
        """Seconds a call may wait for the server: the read timeout plus any query timeout, or None with no bound.

        @param timeout (float | None): the query's own timeout in seconds, or None.
        @return (float | None): the seconds.
        """
        return None if self._read_timeout is None else self._read_timeout + (timeout or 0)

    async def _run(self, query: str, params: Mapping[str, Any] | None = None) -> CypherResult:
        raise NotImplementedError

    def _require_open(self) -> None:
        """Fail with a plain StoreError when the store was closed, instead of a driver error.

        @return (None): nothing; raises StoreError after close.
        """
        if self._closed:
            raise StoreError(STORE_CLOSED_MESSAGE, code="store_closed")

    async def run_cypher(
        self,
        query: str,
        params: Mapping[str, JsonValue] | None = None,
        *,
        timeout: float | None = None,
        max_rows: int | None = None,
    ) -> CypherResult:
        """Run one raw Cypher statement (backend-specific escape hatch); a store without a query timeout ignores it.

        @param query (str): the statement.
        @param params (Mapping[str, JsonValue] | None): query parameters.
        @param timeout (float | None): seconds it may run, applied by stores that support one.
        @param max_rows (int | None): most rows it may return, which the graph checks on the result.
        @return (CypherResult): the rows.
        """
        return await self._run(query, params)


_PENDING: ContextVar[tuple[Future[None], ...]] = ContextVar("selfgraph_queue_locks", default=())


class QueueLock:
    def __init__(self) -> None:
        released: Future[None] = Future()
        released.set_result(None)
        self._tail = released
        self._claim = threading.Lock()

    def _join(self) -> tuple[Future[None], Future[None]]:
        """Take the next place in the queue.

        @return (tuple[Future[None], Future[None]]): the future to wait on, and this waiter's own token.
        """
        with self._claim:
            previous = self._tail
            mine: Future[None] = Future()
            self._tail = mine
        return previous, mine

    async def __aenter__(self) -> None:
        """Wait for the holder ahead in the queue to release, from any thread or event loop.

        A task that holds another store's lock waits a limited time, so two writes that need each other's store end.

        @return (None): nothing; raises TransientError with code write_conflict when that time runs out.
        """
        previous, mine = self._join()
        _PENDING.set((*_PENDING.get(), mine))
        try:
            if not previous.done():
                wait = _NESTED_WAIT if any(_IN_WRITE.get()) else None
                done, _ = await asyncio.wait({asyncio.wrap_future(previous)}, timeout=wait)
                if not done:
                    raise TransientError(
                        f"another write held this store for {_NESTED_WAIT:g} seconds while this write held another "
                        "store; retry the write",
                        code="write_conflict",
                    )
        except BaseException:
            _PENDING.set(_PENDING.get()[:-1])
            previous.add_done_callback(lambda _done, _mine=mine: _mine.set_result(None))
            raise

    async def __aexit__(self, *exc_info: object) -> None:
        """Release the lock and hand the queue to the next waiter.

        @param exc_info (object): the exception triple, ignored.
        @return (None): nothing.
        """
        pending = _PENDING.get()
        token = pending[-1]
        _PENDING.set(pending[:-1])
        token.set_result(None)


_LEASES: ContextVar[tuple[dict[object, dict[str, Any]], ...]] = ContextVar("selfgraph_leases", default=())


@contextmanager
def with_lease(scope: object, state: dict[str, Any], *, owner: bool = True) -> Iterator[None]:
    """Share a lease until the write ends, including in tasks that inherit its context.

    @param scope (object): the server graph shared by the clients.
    @param state (dict[str, Any]): the deadline updated by lease renewals and closed flag set on exit.
    @param owner (bool): only the acquiring transaction closes the lease for all joined writes.
    @return (Iterator[None]): the lifetime of this transaction's reference to the lease.
    """
    held = {scope: state}
    token = _LEASES.set((*_LEASES.get(), held))
    try:
        yield
    finally:
        if owner:
            state["closed"] = True
        held.clear()
        _LEASES.reset(token)


def lease_for(scope: object) -> dict[str, Any] | None:
    """Find a graph's active lease, ignoring writes that have ended in the parent task.

    @param scope (object): the server graph shared by the clients.
    @return (dict[str, Any] | None): the lease state if the graph is held.
    """
    return next((held[scope] for held in reversed(_LEASES.get()) if scope in held), None)


def check_lease(scope: object, target: str) -> None:
    """Refuse the next statement of a write whose lease has expired or passed to another writer.

    @param scope (object): the server graph shared by clients of this write.
    @param target (str): the leased graph, as the message names it.
    @return (None): nothing.
    """
    state = lease_for(scope)
    if state is not None and (state.get("closed") or time.monotonic() >= state["until"]):
        raise TransientError(
            f"lost the write lease on {target}, so another writer may hold it; retry the write", code="write_conflict"
        )


class AutoCommitStore(CypherRunner):
    lock_refreshes_reads = False
    isolates_processes = False

    async def lock_node(self, ns: str, label: str, id: str) -> None:
        """No-op: writes are already serialized per store by transaction, so a read after it sees nothing new.

        @param ns (str): namespace.
        @param label (str): node label.
        @param id (str): node id.
        @return (None): nothing.
        """
        return None

    @asynccontextmanager
    async def transaction(self):
        """Run one write at a time on this store, since an auto-commit backend cannot isolate a read-modify-write.

        A write inside another one on the same store joins it.

        @return (AsyncIterator[AutoCommitStore]): this store, held until the write finishes.
        """
        async with self._turn():
            yield self

    def _scope(self) -> object:
        """What a running write must hold for this store's writes to join it: its lock, or its server graph.

        @return (object): the lock, or a value every store object on the same server graph shares.
        """
        return self.__dict__.setdefault("_write_lock", QueueLock())

    def _joins(self) -> bool:
        """Whether the running write already keeps this store's other writers out.

        @return (bool): True inside a write on this store or its server graph.
        """
        scope = self._scope()
        return lease_for(scope) is not None or any(scope in hold for hold in _IN_WRITE.get())

    @asynccontextmanager
    async def _turn(self):
        """Wait for this store's turn to write and keep other writers out, unless the running write already does.

        @return (AsyncIterator[None]): held until exit.
        """
        scope = self._scope()
        state = lease_for(scope)
        if state is not None:
            with with_lease(scope, state, owner=False):
                yield
            return
        if self._joins():
            yield
            return
        async with self.__dict__.setdefault("_write_lock", QueueLock()), self._hold_writers():
            hold = [scope]
            token = _IN_WRITE.set((*_IN_WRITE.get(), hold))
            try:
                yield
            finally:
                hold.clear()
                _IN_WRITE.reset(token)

    @asynccontextmanager
    async def read_snapshot(self):
        """Hold every SelfGraph writer on this database while reading, so every read sees one committed state.

        @return (AsyncIterator[AutoCommitStore]): this store, its writers held until exit; raises StoreError with code
            inconsistent_snapshot inside a write on it, whose rows are not all written yet, and TransientError with
            code write_conflict at the end when another writer took over the lease meanwhile.
        """
        if self._joins():
            raise inconsistent_snapshot(type(self).__name__, in_write=True)
        async with self._turn():
            yield self
            self._require_lease()

    def _require_lease(self) -> None:
        """Fail when the write lease this store holds has expired or passed on; a store without one passes.

        @return (None): nothing.
        """

    @asynccontextmanager
    async def _hold_writers(self):
        """Keep writers in other processes out for one write; a store with no shared lock lets them in.

        @return (AsyncIterator[None]): held until the write finishes.
        """
        yield


def row_bytes(row: object, limit: int) -> int:
    """The size of a write row as JSON, refusing one larger than a write statement may carry.

    @param row (object): the row about to be written.
    @param limit (int): the most bytes one statement may carry.
    @return (int): the row's size in bytes.
    """
    size = len(json.dumps(row, ensure_ascii=False, separators=(",", ":"), default=str).encode(errors="replace"))
    if size > limit:
        raise StoreError(
            f"a node or edge row of {size} bytes is over the {limit} bytes one write statement may carry; "
            "split large property values or text",
            code="write_too_large",
        )
    return size


def write_batches(rows: Iterable[tuple[Any, dict]], max_bytes: int | None = None) -> list[tuple[Any, list[dict]]]:
    """Split keyed write rows into runs of at most _WRITE_BATCH, and max_bytes when given, that share a key, in order.

    @param rows (Iterable[tuple[Any, dict]]): (key, row) pairs; a key change starts a new batch.
    @param max_bytes (int | None): the most bytes of JSON rows one batch may carry, or None for no limit.
    @return (list[tuple[Any, list[dict]]]): (key, rows) batches, one UNWIND statement each.
    """
    batches: list[tuple[Any, list[dict]]] = []
    size = 0
    for key, row in rows:
        row_size = 0 if max_bytes is None else row_bytes(row, max_bytes)
        if (
            not batches
            or batches[-1][0] != key
            or len(batches[-1][1]) >= _WRITE_BATCH
            or (max_bytes is not None and size + row_size > max_bytes)
        ):
            batches.append((key, []))
            size = 0
        batches[-1][1].append(row)
        size += row_size
    return batches


def count_of(rows: list[dict]) -> int:
    """The n column of the first row as an int, or 0 when there is no row.

    @param rows (list[dict]): the rows of a count query.
    @return (int): the count.
    """
    return int(rows[0]["n"]) if rows else 0


def counts_by_ns(rows: list[dict]) -> dict[str, int]:
    """The n column of each row as an int, keyed by its ns column.

    @param rows (list[dict]): the rows of a count query grouped by namespace.
    @return (dict[str, int]): the count per namespace.
    """
    return {row["ns"]: int(row["n"]) for row in rows if row["ns"] is not None}


async def records_to_result(result) -> CypherResult:
    """Drain an async Bolt result into a CypherResult, with write counters when present.

    @param result (Any): the driver result.
    @return (CypherResult): the materialised rows and counters.
    """
    keys = list(result.keys())
    rows = [{k: _to_json(record[k]) for k in keys} async for record in result]
    summary = await result.consume()
    counters = {name: getattr(summary.counters, name, 0) for name in _COUNTER_NAMES}
    return CypherResult(columns=keys, rows=rows, counters={k: v for k, v in counters.items() if v})


_EDGE_KEYS_DONE = {"id": "backfilled", "ns": ""}
_ENTITY_KEYS_DONE = {"id": "backfilled", "ns": ""}


class CypherPrimitives(CypherRunner):
    _node_page_maps = False
    _counted_node_delete = False
    _max_write_bytes: int | None = None
    _property_maps = False

    def _require_size(self, props: dict) -> None:
        """Refuse properties larger than one write statement of this store may carry.

        @param props (dict): the properties about to be written.
        @return (None): nothing.
        """
        if self._max_write_bytes is not None:
            row_bytes(props, self._max_write_bytes)

    def _returned(self, name: str) -> str:
        """The RETURN item that reads a node or edge, as its property map when the server mixes other fields into it.

        @param name (str): the node or edge variable.
        @return (str): the item, named as the variable.
        """
        return f"properties({name}) AS {name}" if self._property_maps else name

    async def get_node(self, ns: str, label: str, id: str) -> dict | None:
        """Fetch a node's properties by label and id.

        @param ns (str): namespace.
        @param label (str): node label.
        @param id (str): node id.
        @return (dict | None): the node property map, or None.
        """
        res = await self._run(
            f"MATCH (n:{label} {{id:$id, ns:$ns}}) RETURN {self._returned('n')}", {"id": id, "ns": ns}
        )
        return res.rows[0]["n"] if res.rows else None

    async def node_exists(self, ns: str, label: str, id: str) -> bool:
        """Report whether a node exists.

        @param ns (str): namespace.
        @param label (str): node label.
        @param id (str): node id.
        @return (bool): True when it exists.
        """
        res = await self._run(f"MATCH (n:{label} {{id:$id, ns:$ns}}) RETURN n.id AS id", {"id": id, "ns": ns})
        return bool(res.rows)

    async def nodes_exist(self, ns: str, label: str, ids: list[str]) -> set[str]:
        """Report existing ids by label and namespace in bounded queries.

        @param ns (str): namespace.
        @param label (str): node label.
        @param ids (list[str]): candidate node ids.
        @return (set[str]): present ids.
        """
        found: set[str] = set()
        for batch in _batches(list(dict.fromkeys(ids)), 256):
            res = await self._run(
                f"MATCH (n:{label}) WHERE n.ns=$ns AND n.id IN $ids RETURN n.id AS id",
                {"ns": ns, "ids": batch},
            )
            found.update(row["id"] for row in res.rows)
        return found

    async def lock_node(self, ns: str, label: str, id: str) -> None:
        """Take a write lock on a node to serialize concurrent read-modify-write updates.

        Bumping a dedicated counter forces a write lock on Neo4j and a write-write conflict
        on Memgraph, so concurrent updates that lock the same node run one at a time or retry.
        The counter lives outside the entity's properties_json, so it never decodes into data.

        @param ns (str): namespace.
        @param label (str): node label.
        @param id (str): node id.
        @return (None): nothing.
        """
        await self._run(
            f"MATCH (n:{label} {{id:$id, ns:$ns}}) SET n._lock = coalesce(n._lock, 0) + 1",
            {"id": id, "ns": ns},
        )

    async def upsert_node(self, ns: str, label: str, id: str, props: dict, *, extra_label: str | None = None) -> None:
        """Merge a node by id and set its properties, optionally adding a second label.

        @param ns (str): namespace.
        @param label (str): the primary label matched on.
        @param id (str): node id.
        @param props (dict): properties to set.
        @param extra_label (str | None): an additional label to add.
        """
        extra = f", n:{quote_label(extra_label)}" if extra_label is not None else ""
        require_keys(props)
        written = _with_keys(label, props)
        self._require_size(written)
        await self._run(
            f"MERGE (n:{label} {{id:$id, ns:$ns}}) SET n += $props{extra}",
            {"id": id, "ns": ns, "props": written},
        )
        if label == L_ENTITY:
            await self._write_entity_keys(ns, {id: written["_keys"]})

    async def upsert_nodes(
        self, ns: str, label: str, rows: list[tuple[str, dict]], *, extra_label: str | None = None
    ) -> None:
        """Merge many nodes of one label by id, a batch per statement, and set their properties.

        @param ns (str): namespace.
        @param label (str): the primary label matched on.
        @param rows (list[tuple[str, dict]]): (node id, properties) pairs.
        @param extra_label (str | None): an additional label to add to every node.
        @return (None): nothing.
        """
        extra = f", n:{quote_label(extra_label)}" if extra_label is not None else ""
        for _, props in rows:
            require_keys(props)
        written = [(id, _with_keys(label, props)) for id, props in rows]
        for _, batch in write_batches(
            ((None, {"id": id, "props": props}) for id, props in written), self._max_write_bytes
        ):
            await self._run(
                f"UNWIND $rows AS row MERGE (n:{label} {{id: row.id, ns: $ns}}) SET n += row.props{extra}",
                {"rows": batch, "ns": ns},
            )
        if label == L_ENTITY:
            await self._write_entity_keys(ns, {id: props["_keys"] for id, props in written})

    async def _write_entity_keys(self, ns: str, keys: dict[str, list[str] | None]) -> None:
        """Replace the EntityKey nodes of some entities, one per match key, or one unkeyed node when keys are not known.

        @param ns (str): namespace.
        @param keys (dict[str, list[str] | None]): each entity id's match keys, or None when they are not known.
        @return (None): nothing.
        """
        rows = ({"id": id, "keys": known or [_UNKEYED]} for id, known in keys.items())
        for _, batch in write_batches((None, row) for row in rows):
            await self._run(
                f"UNWIND $rows AS row MATCH (k:{L_ENTITY_KEY} {{ns: $ns, eid: row.id}}) "
                "WHERE NOT k.key IN row.keys DELETE k",
                {"rows": batch, "ns": ns},
            )
            await self._run(
                "UNWIND $rows AS row UNWIND row.keys AS key "
                f"MERGE (k:{L_ENTITY_KEY} {{id: row.id + $sep + key, ns: $ns}}) "
                "ON CREATE SET k.key = key, k.eid = row.id",
                {"rows": batch, "ns": ns, "sep": _ENTITY_KEY_SEP},
            )

    async def create_edges(
        self, ns: str, from_label: str, to_label: str, rows: list[tuple[str, str, str, dict]]
    ) -> None:
        """Create or update many edges, a batch per statement and edge type, skipping rows with a missing endpoint.

        @param ns (str): namespace.
        @param from_label (str): source node label.
        @param to_label (str): destination node label.
        @param rows (list[tuple[str, str, str, dict]]): (edge type, source id, destination id, properties) rows.
        @return (None): nothing.
        """
        for *_, props in rows:
            require_keys(props)
        batches = write_batches(
            (
                (
                    (type, "id" in props and "revision" in props),
                    {"f": from_id, "t": to_id, "rid": props.get("id"), "rev": props.get("revision"), "props": props},
                )
                for type, from_id, to_id, props in rows
            ),
            self._max_write_bytes,
        )
        await self._write_edge_keys(ns, from_label, [(from_id, props) for _, from_id, _, props in rows])
        match = (
            f"UNWIND $rows AS row MATCH (a:{from_label} {{id: row.f, ns: $ns}}), (b:{to_label} {{id: row.t, ns: $ns}}) "
        )
        for (type, versioned), batch in batches:
            rel = quote_reltype(type)
            write = (
                f"MERGE (a)-[r:{rel} {{id: row.rid, ns: $ns, revision: row.rev}}]->(b)"
                if versioned
                else f"CREATE (a)-[r:{rel}]->(b)"
            )
            await self._run(f"{match}{write} SET r += row.props", {"rows": batch, "ns": ns})

    async def remove_node_label(self, ns: str, label: str, id: str, drop_label: str) -> None:
        """Remove a label from a node.

        @param ns (str): namespace.
        @param label (str): the label matched on.
        @param id (str): node id.
        @param drop_label (str): the label to remove.
        """
        await self._run(
            f"MATCH (n:{label} {{id:$id, ns:$ns}}) REMOVE n:{quote_label(drop_label)}",
            {"id": id, "ns": ns},
        )

    async def match_nodes(
        self,
        ns: str,
        label: str,
        *,
        equals: dict | None = None,
        any_of: dict | None = None,
        order_by: str = "id",
        skip: int = 0,
        limit: int = 1000,
        id_gt: str | None = None,
    ) -> list[dict]:
        """Return node property maps for a label, filtered by exact property matches and membership.

        @param ns (str): namespace.
        @param label (str): node label.
        @param equals (dict | None): property name to required value.
        @param any_of (dict | None): property name to the list of accepted values.
        @param order_by (str): node property to order by.
        @param skip (int): rows to skip.
        @param limit (int): maximum rows.
        @param id_gt (str | None): keep only nodes whose id sorts after this one.
        @return (list[dict]): node property maps.
        """
        where = ["n.ns = $ns"]
        params: dict[str, Any] = {"ns": ns, "skip": skip, "limit": limit}
        where_equals("n", equals, where, params)
        where_any_of("n", any_of, where, params)
        where_after("n.id", id_gt, where, params)
        ob = require_identifier(order_by, "order_by")
        project = self._node_page_maps and order_by == "id"
        page = "WITH n" if project else f"RETURN {self._returned('n')}"
        projection = " RETURN properties(n) AS n" if project else ""
        query = (
            f"MATCH (n:{label}) WHERE {' AND '.join(where)} {page} ORDER BY n.{ob} SKIP $skip LIMIT $limit{projection}"
        )
        res = await self._run(query, params)
        if project:
            return [graph_properties(r["n"].items(), lambda value: value) for r in res.rows]
        return [r["n"] for r in res.rows]

    async def entities_matching(self, ns: str, keys: Iterable[str]) -> list[dict]:
        """Read the entities sharing a match key with some keys, and any entity stored without known keys, by EntityKey.

        @param ns (str): namespace.
        @param keys (Iterable[str]): the match keys, as resolution.lookup_keys derives them.
        @return (list[dict]): the matching entities' properties.
        """
        project = " RETURN properties(n) AS n" if self._node_page_maps else " RETURN n"
        res = await self._run(
            f"MATCH (k:{L_ENTITY_KEY}) WHERE k.ns = $ns AND k.key IN $keys WITH DISTINCT k.eid AS eid "
            f"MATCH (n:{L_ENTITY} {{id: eid, ns: $ns}}){project}",
            {"ns": ns, "keys": sorted({*keys, _UNKEYED})},
        )
        if self._node_page_maps:
            return [graph_properties(r["n"].items(), lambda value: value) for r in res.rows]
        return [r["n"] for r in res.rows]

    async def count_nodes_in_ns(self, ns: str, label: str) -> int:
        """Count nodes of one label in a namespace.

        @param ns (str): namespace to read.
        @param label (str): node label.
        @return (int): node count.
        """
        res = await self._run(f"MATCH (n:{label}) WHERE n.ns = $ns RETURN count(n) AS n", {"ns": ns})
        return count_of(res.rows)

    async def count_edge_versions_in_ns(self, ns: str) -> dict[tuple[str, str, bool], int]:
        """Group one namespace's edges by endpoint labels and current status.

        @param ns (str): namespace to read.
        @return (dict): counts keyed by source label, target label and whether the version is current.
        """
        res = await self._run(
            "MATCH (a)-[r]->(b) WHERE r.ns = $ns UNWIND labels(a) AS fl UNWIND labels(b) AS tl "
            "WITH fl, tl, r WHERE fl IN $labels AND tl IN $labels RETURN fl, tl, "
            "coalesce(r.is_current, false) AS active, count(*) AS n",
            {"ns": ns, "labels": list(LABELS)},
        )
        return {(r["fl"], r["tl"], r["active"] is True): r["n"] for r in res.rows}

    async def count_nodes_by_ns(self, label: str) -> dict[str, int]:
        """Count the nodes of a label in each namespace.

        @param label (str): node label.
        @return (dict[str, int]): the count per namespace, for namespaces holding any.
        """
        res = await self._run(f"MATCH (n:{label}) WHERE n.ns IS NOT NULL RETURN n.ns AS ns, count(n) AS n")
        return counts_by_ns(res.rows)

    async def catalog(self, ns: str) -> tuple[dict[str, int], dict[str, int]]:
        """Count a namespace's entities by stored type and its current relations between entities by type.

        @param ns (str): namespace.
        @return (tuple[dict[str, int], dict[str, int]]): the count of each entity type, and of each relation type.
        """
        entities = await self._run(f"MATCH (n:{L_ENTITY} {{ns: $ns}}) RETURN n.type AS t, count(*) AS n", {"ns": ns})
        relations = await self._run(
            f"MATCH (a:{L_ENTITY} {{ns: $ns}})-[r]->(b:{L_ENTITY} {{ns: $ns}}) "
            "WHERE r.is_current = true RETURN type(r) AS t, count(*) AS n",
            {"ns": ns},
        )
        return (
            {r["t"]: int(r["n"]) for r in entities.rows if isinstance(r["t"], str)},
            {r["t"]: int(r["n"]) for r in relations.rows if r["t"] is not None},
        )

    async def count_edges_by_ns(self, from_label: str, to_label: str, *, current_only: bool = False) -> dict[str, int]:
        """Count the edges between two node labels in each namespace.

        @param from_label (str): source node label.
        @param to_label (str): destination node label.
        @param current_only (bool): count only current versions.
        @return (dict[str, int]): the count per namespace, for namespaces holding any.
        """
        current = " AND r.is_current = true" if current_only else ""
        res = await self._run(
            f"MATCH (:{from_label})-[r]->(:{to_label}) WHERE r.ns IS NOT NULL{current} RETURN r.ns AS ns, count(r) AS n"
        )
        return counts_by_ns(res.rows)

    async def _backfill_edge_keys(self) -> None:
        """Write the missing EdgeKey nodes of edges stored before edge keys once, then a marker so later opens skip it.

        @return (None): nothing.
        """
        if (await self._run(f"MATCH (k:{L_EDGE_KEY} {{id:$id, ns:$ns}}) RETURN k.id AS id", _EDGE_KEYS_DONE)).rows:
            return
        for label in LABELS:
            await self._run(
                f"MATCH (a:{label})-[r]->() WHERE r.id IS NOT NULL AND r.ns IS NOT NULL "
                "WITH DISTINCT r.id AS rid, r.ns AS ns, a.id AS src "
                f"MERGE (k:{L_EDGE_KEY} {{id: rid, ns: ns}}) ON CREATE SET k.label = $label, k.src = src",
                {"label": label},
            )
        await self._run(f"MERGE (k:{L_EDGE_KEY} {{id:$id, ns:$ns}})", _EDGE_KEYS_DONE)

    async def _backfill_entity_keys(self) -> None:
        """Write the EntityKey nodes of entities stored before entity keys once, then a marker so later opens skip it.

        @return (None): nothing.
        """
        if (await self._run(f"MATCH (k:{L_ENTITY_KEY} {{id:$id, ns:$ns}}) RETURN k.id AS id", _ENTITY_KEYS_DONE)).rows:
            return
        await self._run(
            f"MATCH (n:{L_ENTITY}) WHERE n.id IS NOT NULL AND n.ns IS NOT NULL "
            "UNWIND coalesce(n._keys, [$unkeyed]) AS key "
            f"MERGE (k:{L_ENTITY_KEY} {{id: n.id + $sep + key, ns: n.ns}}) ON CREATE SET k.key = key, k.eid = n.id",
            {"unkeyed": _UNKEYED, "sep": _ENTITY_KEY_SEP},
        )
        await self._run(f"MERGE (k:{L_ENTITY_KEY} {{id:$id, ns:$ns}})", _ENTITY_KEYS_DONE)

    async def _drop_edge_keys(self, ns: str, ids: list[str]) -> None:
        """Delete the EdgeKey nodes of deleted edges, keeping each one whose source still has an edge with its id.

        @param ns (str): namespace.
        @param ids (list[str]): the deleted edge ids.
        @return (None): nothing.
        """
        if not ids:
            return
        keys = await self._run(
            f"MATCH (k:{L_EDGE_KEY}) WHERE k.ns = $ns AND k.id IN $ids "
            "RETURN k.id AS id, k.label AS label, k.src AS src",
            {"ns": ns, "ids": ids},
        )
        live: set[str] = set()
        for label in {r["label"] for r in keys.rows if r["label"]}:
            rows = [{"id": r["id"], "src": r["src"]} for r in keys.rows if r["label"] == label]
            res = await self._run(
                f"UNWIND $rows AS row MATCH (a:{quote_label(label)} {{id: row.src, ns: $ns}})-[r]->() "
                "WHERE r.id = row.id AND r.ns = $ns RETURN DISTINCT row.id AS id",
                {"rows": rows, "ns": ns},
            )
            live.update(r["id"] for r in res.rows)
        doomed = [r["id"] for r in keys.rows if r["id"] not in live]
        if doomed:
            await self._run(
                f"MATCH (k:{L_EDGE_KEY}) WHERE k.ns = $ns AND k.id IN $ids DELETE k", {"ns": ns, "ids": doomed}
            )

    async def _detach_delete(self, ns: str, label: str, where: str, params: dict[str, Any], *, counted: bool) -> int:
        """Detach-delete the matching nodes, then the EdgeKey nodes of the edges they touched and any EntityKey nodes.

        @param ns (str): namespace.
        @param label (str): node label.
        @param where (str): the condition on n.
        @param params (dict[str, Any]): the condition's parameters.
        @param counted (bool): return the deleted count from the delete statement itself.
        @return (int): the number deleted when counted, else 0.
        """
        edges = await self._run(
            f"MATCH (n:{label})-[r]-() WHERE {where} AND r.id IS NOT NULL RETURN DISTINCT r.id AS id", params
        )
        entities = []
        if label == L_ENTITY:
            entities = [
                r["id"] for r in (await self._run(f"MATCH (n:{label}) WHERE {where} RETURN n.id AS id", params)).rows
            ]
        res = await self._run(
            f"MATCH (n:{label}) WHERE {where} DETACH DELETE n" + (" RETURN count(n) AS n" if counted else ""), params
        )
        await self._drop_edge_keys(ns, [r["id"] for r in edges.rows])
        for ids in _batches(entities, _WRITE_BATCH):
            await self._run(
                f"MATCH (k:{L_ENTITY_KEY}) WHERE k.ns = $ns AND k.eid IN $ids DELETE k", {"ns": ns, "ids": ids}
            )
        return count_of(res.rows) if counted else 0

    async def delete_node(self, ns: str, label: str, id: str) -> None:
        """Detach-delete a node and its edges.

        @param ns (str): namespace.
        @param label (str): node label.
        @param id (str): node id.
        """
        await self.delete_nodes(ns, label, [id])

    async def delete_nodes(self, ns: str, label: str, ids: list[str]) -> None:
        """Detach-delete many nodes by id in one statement.

        @param ns (str): namespace.
        @param label (str): node label.
        @param ids (list[str]): node ids; unknown ones are skipped.
        """
        if ids:
            await self._detach_delete(ns, label, "n.ns = $ns AND n.id IN $ids", {"ns": ns, "ids": ids}, counted=False)

    async def delete_nodes_by(self, ns: str, label: str, *, equals: dict) -> int:
        """Detach-delete nodes matching exact property values.

        @param ns (str): namespace.
        @param label (str): node label.
        @param equals (dict): property name to required value.
        @return (int): number of nodes deleted.
        """
        where = ["n.ns = $ns"]
        params: dict[str, Any] = {"ns": ns}
        where_equals("n", equals, where, params)
        if self._counted_node_delete:
            return await self._detach_delete(ns, label, " AND ".join(where), params, counted=True)
        count = await self._run(f"MATCH (n:{label}) WHERE {' AND '.join(where)} RETURN count(n) AS n", params)
        n = count_of(count.rows)
        if n:
            await self._detach_delete(ns, label, " AND ".join(where), params, counted=False)
        return n

    async def create_edge(
        self,
        ns: str,
        type: str,
        from_label: str,
        from_id: str,
        to_label: str,
        to_id: str,
        props: dict,
    ) -> bool:
        """Create a directed typed edge between two existing nodes.

        @param ns (str): namespace.
        @param type (str): edge type.
        @param from_label (str): source node label.
        @param from_id (str): source node id.
        @param to_label (str): destination node label.
        @param to_id (str): destination node id.
        @param props (dict): edge properties.
        @return (bool): True when both endpoints were found and the edge created.
        """
        require_keys(props)
        self._require_size(props)
        await self._write_edge_keys(ns, from_label, [(from_id, props)])
        match = f"MATCH (a:{from_label} {{id:$from, ns:$ns}}), (b:{to_label} {{id:$to, ns:$ns}}) "
        params: dict[str, Any] = {"from": from_id, "to": to_id, "ns": ns, "props": props}
        if "id" in props and "revision" in props:
            write = (
                f"MERGE (a)-[r:{quote_reltype(type)} {{id:$rid, ns:$ns, revision:$rev}}]->(b) "
                "SET r += $props RETURN r.id AS id"
            )
            params["rid"] = props["id"]
            params["rev"] = props["revision"]
        else:
            write = f"CREATE (a)-[r:{quote_reltype(type)}]->(b) SET r += $props RETURN r.id AS id"
        res = await self._run(match + write, params)
        return bool(res.rows)

    async def _write_edge_keys(self, ns: str, from_label: str, rows: list[tuple[str, dict]]) -> None:
        """Record the source node of each edge id in an EdgeKey node, so a by-id read seeks it instead of a scan.

        @param ns (str): namespace.
        @param from_label (str): source node label.
        @param rows (list[tuple[str, dict]]): (source id, edge properties) pairs; edges without an id are skipped.
        @return (None): nothing.
        """
        sources = {props["id"]: from_id for from_id, props in rows if props.get("id") is not None}
        for _, batch in write_batches((None, {"rid": rid, "f": f}) for rid, f in sources.items()):
            await self._run(
                f"UNWIND $rows AS row MERGE (k:{L_EDGE_KEY} {{id: row.rid, ns: $ns}}) SET k.label = $fl, k.src = row.f",
                {"rows": batch, "ns": ns, "fl": from_label},
            )

    async def _by_id(self, ns: str, id: str) -> tuple[str, dict] | None:
        """Read an edge id's source node from its EdgeKey node, so a by-id statement expands only that node.

        @param ns (str): namespace.
        @param id (str): edge id.
        @return (tuple[str, dict] | None): the edge pattern and its parameters, or None when no edge has that id.
        """
        res = await self._run(
            f"MATCH (k:{L_EDGE_KEY} {{id:$id, ns:$ns}}) RETURN k.label AS label, k.src AS src", {"id": id, "ns": ns}
        )
        if not res.rows:
            return None
        row = res.rows[0]
        pattern = f"(a:{quote_label(row['label'])} {{id:$src, ns:$ns}})-[r {{id:$id, ns:$ns}}]->(b)"
        return pattern, {"id": id, "ns": ns, "src": row["src"]}

    async def get_current_edge(self, ns: str, id: str) -> dict | None:
        """Fetch the current version of an edge by id.

        @param ns (str): namespace.
        @param id (str): edge id.
        @return (dict | None): a map with props, from_id, to_id, type, or None.
        """
        found = await self._by_id(ns, id)
        if found is None:
            return None
        pattern, params = found
        res = await self._run(
            f"MATCH {pattern} WHERE r.is_current = true RETURN {self._returned('r')}, a.id AS from_e, b.id AS to_e, "
            "type(r) AS t LIMIT 1",
            params,
        )
        return _edge_row(res.rows[0]) if res.rows else None

    async def list_edge_versions(self, ns: str, id: str) -> list[dict]:
        """Return every version of an edge by id, oldest first.

        @param ns (str): namespace.
        @param id (str): edge id.
        @return (list[dict]): maps with props, from_id, to_id, type.
        """
        found = await self._by_id(ns, id)
        if found is None:
            return []
        pattern, params = found
        res = await self._run(
            f"MATCH {pattern} RETURN {self._returned('r')}, a.id AS from_e, b.id AS to_e, type(r) AS t "
            "ORDER BY r.revision",
            params,
        )
        return [_edge_row(r) for r in res.rows]

    async def edge_versions(
        self, ns: str, from_label: str | None, to_label: str | None, ids: list[str]
    ) -> list[dict] | None:
        """Read edge versions for a bounded list of ids in one query.

        @param ns (str): namespace.
        @param from_label (str | None): source label, or None for any.
        @param to_label (str | None): target label, or None for any.
        @param ids (list[str]): edge ids.
        @return (list[dict] | None): rows grouped by requested id, or None for more than 256 ids.
        """
        if len(ids) > 256:
            return None
        if not ids:
            return []
        from_pattern = "" if from_label is None else f":{quote_label(from_label)}"
        to_pattern = "" if to_label is None else f":{quote_label(to_label)}"
        result = await self._run(
            f"MATCH (a{from_pattern})-[r]->(b{to_pattern}) WHERE r.ns = $ns AND r.id IN $ids "
            f"RETURN {self._returned('r')}, a.id AS from_e, b.id AS to_e, type(r) AS t",
            {"ns": ns, "ids": ids},
        )
        rows = [_edge_row(row) for row in result.rows]
        order = {rid: i for i, rid in enumerate(ids)}
        return sorted(rows, key=lambda row: order[row["props"]["id"]])

    async def update_current_edge(self, ns: str, id: str, props: dict) -> None:
        """Set properties on the current version of an edge.

        @param ns (str): namespace.
        @param id (str): edge id.
        @param props (dict): properties to set.
        """
        require_keys(props)
        self._require_size(props)
        found = await self._by_id(ns, id)
        if found is not None:
            pattern, params = found
            await self._run(f"MATCH {pattern} WHERE r.is_current = true SET r += $props", {**params, "props": props})

    async def count_edges(self, ns: str, id: str) -> int:
        """Count the versions of an edge by id.

        @param ns (str): namespace.
        @param id (str): edge id.
        @return (int): the number of versions.
        """
        found = await self._by_id(ns, id)
        if found is None:
            return 0
        pattern, params = found
        return count_of((await self._run(f"MATCH {pattern} RETURN count(r) AS n", params)).rows)

    async def delete_edges(self, ns: str, id: str, revisions: list[int] | None = None) -> int:
        """Delete every version of an edge by id, or only some revisions, which keeps its key.

        @param ns (str): namespace.
        @param id (str): edge id.
        @param revisions (list[int] | None): the revisions to delete, or None for every version.
        @return (int): the number deleted.
        """
        found = await self._by_id(ns, id)
        if found is None:
            return 0
        pattern, params = found
        if revisions is not None:
            res = await self._run(
                f"MATCH {pattern} WHERE r.revision IN $revs DELETE r RETURN count(r) AS n",
                {**params, "revs": [int(r) for r in revisions]},
            )
            return count_of(res.rows)
        res = await self._run(f"MATCH {pattern} DELETE r RETURN count(r) AS n", params)
        await self._run(f"MATCH (k:{L_EDGE_KEY} {{id:$id, ns:$ns}}) DELETE k", {"id": id, "ns": ns})
        return count_of(res.rows)

    async def match_edges(
        self,
        ns: str,
        *,
        from_label: str,
        to_label: str | None = None,
        type: str | None = None,
        from_id: str | None = None,
        to_id: str | None = None,
        from_in: list[str] | None = None,
        to_in: list[str] | None = None,
        current_only: bool = False,
        equals: dict | None = None,
        order_by: str = "id",
        skip: int = 0,
        limit: int = 1000,
        id_gt: str | None = None,
    ) -> list[dict]:
        """Return current or historical edges matching endpoint labels and filters.

        @param ns (str): namespace.
        @param from_label (str): source node label.
        @param to_label (str | None): destination node label, or None for any.
        @param type (str | None): required edge type.
        @param from_id (str | None): required source id.
        @param to_id (str | None): required destination id.
        @param from_in (list[str] | None): keep only edges whose source id is in this list.
        @param to_in (list[str] | None): keep only edges whose destination id is in this list.
        @param current_only (bool): restrict to current versions.
        @param equals (dict | None): required edge property values.
        @param order_by (str): edge property to order by.
        @param skip (int): rows to skip.
        @param limit (int): maximum rows.
        @param id_gt (str | None): keep only edges whose id sorts after this one.
        @return (list[dict]): maps with props, from_id, to_id, type.
        """
        blabel = f":{to_label}" if to_label else ""
        where = ["r.ns = $ns"]
        params: dict[str, Any] = {"ns": ns, "skip": skip, "limit": limit}
        if current_only:
            where.append("r.is_current = true")
        if from_id is not None:
            where.append("a.id = $from_e")
            params["from_e"] = from_id
        if to_id is not None:
            where.append("b.id = $to_e")
            params["to_e"] = to_id
        if from_in is not None:
            where.append("a.id IN $from_in")
            params["from_in"] = list(from_in)
        if to_in is not None:
            where.append("b.id IN $to_in")
            params["to_in"] = list(to_in)
        if type is not None:
            where.append("type(r) = $etype")
            params["etype"] = type
        where_equals("r", equals, where, params)
        where_after("r.id", id_gt, where, params)
        order_by = require_identifier(order_by, "order_by")
        order = "r.id, r.revision" if order_by == "id" else f"r.{order_by}"
        query = (
            f"MATCH (a:{from_label})-[r]->(b{blabel}) WHERE {' AND '.join(where)} "
            f"RETURN {self._returned('r')}, a.id AS from_e, b.id AS to_e, type(r) AS t "
            f"ORDER BY {order}, from_e, to_e, t SKIP $skip LIMIT $limit"
        )
        res = await self._run(query, params)
        return [_edge_row(r) for r in res.rows]

    async def read_plan(self, ns: str, plan: StorePlan) -> tuple[str, dict[str, Any], list[dict]]:
        """Run a query plan. @param plan (StorePlan): it. @return (tuple[str, dict, list]): query, parameters, rows."""
        head = f"MATCH (a:{L_ENTITY})" + (f"-[r]->(b:{L_ENTITY})" if plan.relation else "")
        scope = "r.ns = $ns AND r.is_current = true" if plan.relation else "a.ns = $ns"
        where, items, tail, params = render_plan(
            plan, scope, lambda alias, field: "type(r)" if (alias, field) == ("r", "type") else f"{alias}.{field}"
        )
        query, params = f"{head} WHERE {where} RETURN {items} {tail}", {"ns": ns, **params}
        return query, params, (await self._run(query, params)).rows

    async def child_nodes(
        self,
        ns: str,
        parent_label: str,
        parent_id: str,
        edge_type: str,
        child_label: str,
        *,
        order_by: str | None = None,
    ) -> list[dict]:
        """Return property maps of child nodes reached by a typed edge.

        @param ns (str): namespace.
        @param parent_label (str): parent node label.
        @param parent_id (str): parent node id.
        @param edge_type (str): connecting edge type.
        @param child_label (str): child node label.
        @param order_by (str | None): child property to order by.
        @return (list[dict]): child property maps.
        """
        order = f" ORDER BY c.{require_identifier(order_by, 'order_by')}" if order_by else ""
        res = await self._run(
            f"MATCH (p:{parent_label} {{id:$id, ns:$ns}})-[:{edge_type}]->(c:{child_label}) "
            f"RETURN {self._returned('c')}{order}",
            {"id": parent_id, "ns": ns},
        )
        return [r["c"] for r in res.rows]

    async def delete_edges_touching_by_type(self, ns: str, label: str, id: str, type: str) -> None:
        """Delete all edges of a type incident to a node.

        @param ns (str): namespace.
        @param label (str): node label.
        @param id (str): node id.
        @param type (str): edge type to delete.
        """
        match = f"MATCH (t:{label} {{id:$id, ns:$ns}}) MATCH (x)-[e:{type}]-(t) "
        edges = await self._run(match + "WHERE e.id IS NOT NULL RETURN DISTINCT e.id AS id", {"id": id, "ns": ns})
        await self._run(match + "DELETE e", {"id": id, "ns": ns})
        await self._drop_edge_keys(ns, [r["id"] for r in edges.rows])
