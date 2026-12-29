from __future__ import annotations

import asyncio
import logging
from collections.abc import AsyncIterator, Mapping
from contextlib import asynccontextmanager, suppress
from contextvars import ContextVar
from typing import Any, cast

from neo4j import Query

from .._cypher_guard import cypher_timeout_error, timeout_ms
from .._serde import L_EDGE_KEY, LABELS
from ..errors import SelfGraphError, StoreError, TransientError, escape_controls, mask_uri
from ..ids import content_hash
from ..models import CypherResult, JsonValue
from ._cypher import (
    LOOKUP_INDEXES,
    MAX_WRITE_BYTES,
    READ_TIMEOUT,
    CypherPrimitives,
    bolt_auth,
    bolt_driver,
    bolt_error,
    check_read_timeout,
    query_error,
    records_to_result,
    syntax_detail,
    within,
)

__all__ = ["CypherStore", "Neo4jStore"]


_INIT_RETRIES = 5
_INIT_BASE_DELAY = 0.05
_SHOW_CONSTRAINTS = ("SHOW CONSTRAINTS", "SHOW CONSTRAINT INFO")
_KEY = ["id", "ns"]
_NEO4J_INDEXES = (
    "CREATE RANGE INDEX selfgraph_evidence_ns_target_id IF NOT EXISTS FOR (n:Evidence) ON (n.ns, n.target_id)",
    "CREATE RANGE INDEX selfgraph_entitykey_ns_key IF NOT EXISTS FOR (n:EntityKey) ON (n.ns, n.key)",
    "CREATE RANGE INDEX selfgraph_entitykey_ns_eid IF NOT EXISTS FOR (n:EntityKey) ON (n.ns, n.eid)",
)

_log = logging.getLogger(__name__)
_IN_SESSION: ContextVar[bool] = ContextVar("selfgraph_cypher_session", default=False)


def _own_notification(record: logging.LogRecord) -> bool:
    """Drop a driver notification below ERROR that a CypherStore session logged, keeping every other record.

    @param record (logging.LogRecord): the record.
    @return (bool): False to drop it.
    """
    return record.levelno >= logging.ERROR or not _IN_SESSION.get()


_SYNTAX_MARKERS = ("syntaxerror", "parsing error")
_HYDRADB_HINT = "; if this is a HydraDB server use store 'hydradb'"
_CONFLICT_MARKERS = ("constraintvalidationfailed", "unique constraint violation")
_OWN_KEY_MARKERS = ("(id, ns)", "(ns, id)")
_OUT_OF_MEMORY = "memorypooloutofmemory"


def _lost_schema_race(exc: BaseException) -> bool:
    """Report whether index DDL failed only because another client created the same index first.

    Neo4j's IF NOT EXISTS does not cover two clients creating the same rule at the same time.

    @param exc (BaseException): the raw driver error, or a store error raised from it.
    @return (bool): True when the rule now exists.
    """
    code = "Neo.ClientError.Schema.EquivalentSchemaRuleAlreadyExists"
    return any(getattr(e, "code", None) == code for e in (exc, exc.__cause__))


def _own_key_conflict(lowered: str) -> bool:
    """Report whether a lowercased uniqueness violation is on SelfGraph's own (id, ns) key in Neo4j or Memgraph words.

    @param lowered (str): the lowercased error code and message.
    @return (bool): True when the violated constraint is the (id, ns) key.
    """
    return any(k in lowered for k in _OWN_KEY_MARKERS) or ("`id` = " in lowered and "`ns` = " in lowered)


def _cypher_transient(lowered: str) -> bool:
    """Report whether a lowercased Cypher error is a retryable race.

    A violation of SelfGraph's own (id, ns) key surfaces only after a managed write has already
    passed its pre-existence check, so it is a lost race the retry loop resolves. Any other
    constraint, such as one the user added, fails the same way on every attempt, so it is not
    retried, and neither is a syntax error that lists CONSTRAINT and UNIQUE as expected keywords.

    @param lowered (str): the lowercased error code and message.
    @return (bool): True when the error is a lost race or a transient conflict.
    """
    if any(k in lowered for k in _SYNTAX_MARKERS):
        return False
    if any(k in lowered for k in _CONFLICT_MARKERS):
        return _own_key_conflict(lowered)
    return ("constraint" in lowered and "already exists" in lowered) or any(
        k in lowered for k in ("transient", "serializ", "conflicting transactions", "cannot get", "entitynotfound")
    )


def _translate_cypher_error(exc: BaseException, uri: str, database: str | None, has_auth: bool = True) -> StoreError:
    """Map a Bolt error as query_error does, and a server out of transaction memory to write_too_large.

    @param exc (BaseException): the driver exception.
    @param uri (str): the Bolt URI, for connection errors.
    @param database (str | None): the database name, for a missing-database error.
    @param has_auth (bool): whether the store was given a login, for a rejected one.
    @return (StoreError): the library error to raise.
    """
    if _OUT_OF_MEMORY in str(getattr(exc, "code", "") or "").lower():
        return StoreError(
            f"the server ran out of transaction memory: {escape_controls(str(getattr(exc, 'message', None) or exc))}; "
            "split the write into smaller calls, read less in one query, or raise the server's transaction memory "
            "limit",
            code="write_too_large",
        )
    return query_error(exc, uri, database, "Cypher", _cypher_transient, has_auth)


def _unique_labels(rows: list[dict]) -> set[str]:
    """The labels carrying an (id, ns) uniqueness constraint, from Neo4j or Memgraph constraint listing rows.

    @param rows (list[dict]): the constraint rows.
    @return (set[str]): the constrained labels.
    """
    out: set[str] = set()
    for row in rows:
        kind = str(row.get("type") or row.get("constraint type") or "").lower()
        if "unique" not in kind or sorted(row.get("properties") or []) != _KEY:
            continue
        labels = row.get("labelsOrTypes") or [row.get("label")]
        out.update(label for label in labels if isinstance(label, str))
    return out


class _CypherWriter(CypherPrimitives):
    _node_page_maps = True
    _counted_node_delete = True
    _max_write_bytes = MAX_WRITE_BYTES

    def __init__(self, tx, uri: str, database: str | None, read_timeout: float | None) -> None:
        self._tx = tx
        self._uri = uri
        self._database = database
        self._read_timeout = read_timeout
        self._keys: dict[str, set[str]] = {}

    async def lock_and_get_node(self, ns: str, label: str, id: str) -> dict | None:
        """Acquire a write lock and return the refreshed node properties.

        @param ns (str): namespace.
        @param label (str): node label.
        @param id (str): node id.
        @return (dict | None): refreshed properties, or None.
        """
        res = await self._run(
            f"MATCH (n:{label} {{id:$id, ns:$ns}}) SET n._lock = coalesce(n._lock, 0) + 1 RETURN n",
            {"id": id, "ns": ns},
        )
        return res.rows[0]["n"] if res.rows else None

    async def lock_nodes(self, ns: str, label: str, ids: list[str]) -> None:
        """Drain ordered parameter batches before returning to the caller.

        @param ns (str): namespace.
        @param label (str): node label.
        @param ids (list[str]): ids in acquisition order, including duplicates.
        @return (None): nothing.
        """
        for start in range(0, len(ids), 256):
            rows = [{"id": id, "ordinal": ordinal} for ordinal, id in enumerate(ids[start : start + 256])]
            await self._run(
                f"UNWIND $rows AS row WITH row ORDER BY row.ordinal "
                f"MATCH (n:{label} {{id:row.id, ns:$ns}}) SET n._lock = coalesce(n._lock, 0) + 1",
                {"ns": ns, "rows": rows},
            )

    async def lock_keys(self, ns: str, keys: list[str]) -> None:
        """Hold each key until commit as an EdgeKey row under its uniqueness constraint, so a writer of one waits.

        @param ns (str): namespace.
        @param keys (list[str]): the keys to hold.
        @return (None): nothing.
        """
        ids = sorted({f"lock:{content_hash(key.encode())}" for key in keys} - self._keys.get(ns, set()))
        query = f"UNWIND $ids AS id MERGE (:{L_EDGE_KEY} {{id: id, ns: $ns}})"
        for start in range(0, len(ids), 256):
            await self._run(query, {"ns": ns, "ids": ids[start : start + 256]})
        self._keys.setdefault(ns, set()).update(ids)

    async def release_keys(self) -> None:
        """Delete the rows lock_keys wrote, before the commit, so none is ever stored.

        @return (None): nothing.
        """
        for ns, ids in self._keys.items():
            await self._run(
                f"MATCH (k:{L_EDGE_KEY}) WHERE k.ns = $ns AND k.id IN $ids DELETE k", {"ns": ns, "ids": sorted(ids)}
            )

    async def _run(self, query: str, params: Mapping[str, Any] | None = None) -> CypherResult:
        try:
            return await within(self._fetch(query, params), self._deadline(), mask_uri(self._uri))
        except SelfGraphError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise _translate_cypher_error(exc, self._uri, self._database) from exc

    async def _fetch(self, query: str, params: Mapping[str, Any] | None) -> CypherResult:
        return await records_to_result(await self._tx.run(query, dict(params or {})))


class CypherStore(CypherPrimitives):
    _node_page_maps = True
    _counted_node_delete = True
    _max_write_bytes = MAX_WRITE_BYTES

    def __init__(
        self,
        uri: str,
        *,
        auth: str | tuple[str, str] | None = None,
        database: str | None = None,
        read_only: bool = False,
        read_timeout: float | None = READ_TIMEOUT,
        **driver_kwargs: object,
    ) -> None:
        """Open a Bolt driver with server notifications off.

        Memgraph ignores the server-side notifications_min_severity=OFF filter and sends a warning per
        CREATE CONSTRAINT, which the driver logs to stderr, so a filter on the driver's notification logger
        drops the records below ERROR that this store's own sessions log, and leaves the rest alone.

        @param uri (str): the Bolt URI.
        @param auth (str | tuple[str, str] | None): the auth, as bolt_auth takes it.
        @param database (str | None): the database name, or None for the server default.
        @param read_only (bool): skip schema setup and backfill in initialize, checking only that the server answers.
        @param read_timeout (float | None): seconds a call waits for a reply past its own query timeout, 30 by
            default; None waits for ever.
        @param driver_kwargs (object): extra keyword arguments for the neo4j driver.
        """
        self._read_timeout = check_read_timeout(read_timeout)
        notifications = logging.getLogger("neo4j.notifications")
        if _own_notification not in notifications.filters:
            notifications.addFilter(_own_notification)
        kwargs = dict(driver_kwargs)
        kwargs.setdefault("notifications_min_severity", "OFF")
        try:
            self._driver = bolt_driver(uri, auth, store=type(self).__name__, **kwargs)
        except StoreError:
            kwargs.pop("notifications_min_severity", None)
            self._driver = bolt_driver(uri, auth, store=type(self).__name__, **kwargs)
        self._uri = uri
        self._has_auth = bolt_auth(auth) is not None
        self._database = database
        self._read_only = read_only

    @asynccontextmanager
    async def _session(self) -> AsyncIterator[Any]:
        """Open a session, marking the notifications it logs as this store's own.

        @return (AsyncIterator[Any]): the session.
        """
        token = _IN_SESSION.set(True)
        try:
            session = self._driver.session(database=self._database) if self._database else self._driver.session()
            async with session as opened:
                yield opened
        finally:
            _IN_SESSION.reset(token)

    async def _run(self, query: str | Query, params: Mapping[str, Any] | None = None) -> CypherResult:
        """Run one statement in an auto-commit transaction; a Query carries its own transaction timeout.

        @param query (str | Query): the statement, or a Query with a timeout.
        @param params (Mapping[str, Any] | None): its parameters.
        @return (CypherResult): the rows.
        """
        self._require_open()
        deadline = self._deadline(query.timeout if isinstance(query, Query) else None)
        try:
            return await within(self._fetch(query, params), deadline, mask_uri(self._uri))
        except SelfGraphError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise _translate_cypher_error(exc, self._uri, self._database, has_auth=self._has_auth) from exc

    async def _fetch(self, query: str | Query, params: Mapping[str, Any] | None) -> CypherResult:
        async with self._session() as session:
            return await records_to_result(await session.run(cast(Query, query), dict(params or {})))

    async def run_cypher(
        self,
        query: str,
        params: Mapping[str, JsonValue] | None = None,
        *,
        timeout: float | None = None,
        max_rows: int | None = None,
    ) -> CypherResult:
        """Run one raw statement in an auto-commit transaction with the Bolt transaction timeout.

        @param query (str): the statement.
        @param params (Mapping[str, JsonValue] | None): its parameters.
        @param timeout (float | None): seconds the transaction may run, or None for the server default.
        @param max_rows (int | None): most rows it may return, which the graph checks on the result.
        @return (CypherResult): the rows.
        """
        if timeout is None:
            return await self._run(query, params)
        try:
            return await self._run(Query(query, timeout=timeout_ms(timeout) / 1000), params)
        except StoreError as exc:
            cause = exc.__cause__
            if (
                "TransactionTimedOut" in str(getattr(cause, "code", "") or "")
                or "transaction timeout" in str(cause).lower()
            ):
                raise cypher_timeout_error(timeout) from exc
            raise

    async def _server_version(self) -> str:
        """The name and version the server reports, such as Neo4j/5.26.0.

        @return (str): the server agent.
        """

        async def agent() -> str:
            async with self._session() as session:
                return (await (await session.run("RETURN 1")).consume()).server.agent

        try:
            return await within(agent(), self._deadline(), mask_uri(self._uri))
        except StoreError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise _translate_cypher_error(exc, self._uri, self._database) from exc

    async def _list_constraints(self) -> list[dict]:
        """List the existing constraints in the engine's own dialect, trying each SHOW form the engines accept.

        @return (list[dict]): the constraint rows, or [] when the engine cannot list them.
        """
        for query in _SHOW_CONSTRAINTS:
            try:
                result = await self._run(query)
                self._memgraph = (
                    query == "SHOW CONSTRAINT INFO"
                    or "constraint type" in result.columns
                    or any("constraint type" in row for row in result.rows)
                )
                return result.rows
            except TransientError:
                raise
            except StoreError as exc:
                cause = exc.__cause__ or exc
                if bolt_error(cause, self._uri, self._database) is not None:
                    raise
                if syntax_detail(cause) is None:
                    raise
        return []

    async def _constraints_exist(self) -> bool | None:
        """Report whether the uniqueness constraints are already in place, so initialize can skip the DDL.

        Constraint DDL needs exclusive access on Memgraph, so a check that keeps conflicting with another
        client's work means the store is in use and is treated as set up.

        @return (bool | None): whether every label has its constraint, or None when the store stays busy.
        """
        for attempt in range(_INIT_RETRIES):
            try:
                return set(LABELS) <= _unique_labels(await self._list_constraints())
            except TransientError:
                if attempt < _INIT_RETRIES - 1:
                    await asyncio.sleep(_INIT_BASE_DELAY * 2**attempt)
        _log.debug("skipping constraint setup: the store is busy with another client")
        return None

    async def initialize(self) -> None:
        """Create constraints, indexes, and missing edge and entity keys; a read-only store only pings the server."""
        self._require_open()
        self._memgraph = False
        if self._read_only:
            await self._run("RETURN 1")
            return
        constraints_exist = await self._constraints_exist()
        if constraints_exist is None:
            return
        for label in () if constraints_exist else LABELS:
            query = (
                f"CREATE CONSTRAINT selfgraph_{label.lower()}_id IF NOT EXISTS "
                f"FOR (n:{label}) REQUIRE (n.id, n.ns) IS UNIQUE"
            )
            for attempt in range(_INIT_RETRIES):
                try:
                    async with self._session() as session:
                        await session.run(query)
                    break
                except Exception as exc:  # noqa: BLE001
                    err = _translate_cypher_error(exc, self._uri, self._database, has_auth=self._has_auth)
                    if isinstance(err, TransientError) and attempt < _INIT_RETRIES - 1:
                        await asyncio.sleep(_INIT_BASE_DELAY * 2**attempt)
                        continue
                    if isinstance(err, TransientError) or bolt_error(exc, self._uri, self._database):
                        raise err from exc
                    lowered = f"{getattr(exc, 'code', '') or ''} {exc}".lower()
                    hint = _HYDRADB_HINT if "syntax" in lowered or "parse error" in lowered else ""
                    detail = getattr(exc, "message", None) or exc
                    raise StoreError(
                        f"failed creating constraint on {label}: {detail}{hint}",
                        code="wrong_engine" if hint else "query_failed",
                    ) from exc

        if getattr(self, "_memgraph", False):
            await self._initialize_indexes()
        else:
            for query in _NEO4J_INDEXES:
                for attempt in range(_INIT_RETRIES):
                    try:
                        await self._run(query)
                        break
                    except StoreError as exc:
                        if _lost_schema_race(exc):
                            break
                        if not isinstance(exc, TransientError) or attempt == _INIT_RETRIES - 1:
                            raise
                        await asyncio.sleep(_INIT_BASE_DELAY * 2**attempt)
        for attempt in range(_INIT_RETRIES):
            try:
                await self._backfill_edge_keys()
                await self._backfill_entity_keys()
                break
            except TransientError:
                if attempt == _INIT_RETRIES - 1:
                    raise
                await asyncio.sleep(_INIT_BASE_DELAY * 2**attempt)

    async def _initialize_indexes(self) -> None:
        """Create missing Memgraph lookup indexes, retrying exclusive-access conflicts.

        @return (None): None after plain label, id, evidence target and entity key lookup indexes exist.
        """
        for attempt in range(_INIT_RETRIES):
            try:
                rows = (await self._run("SHOW INDEX INFO")).rows
                indexed = {
                    (row.get("label"), prop)
                    for row in rows
                    if isinstance(row.get("label"), str)
                    and row["label"] in LABELS
                    and row.get("index type") == "label+property"
                    for prop in ("id", *(name for _, name in LOOKUP_INDEXES))
                    if row.get("property") in (prop, [prop])
                }
                labeled = {
                    row["label"]
                    for row in rows
                    if row.get("index type") == "label" and isinstance(row.get("label"), str) and row["label"] in LABELS
                }
                for label in LABELS:
                    if label not in labeled:
                        await self._run(f"CREATE INDEX ON :{label}")
                for label, prop in [*((label, "id") for label in LABELS), *LOOKUP_INDEXES]:
                    if (label, prop) not in indexed:
                        await self._run(f"CREATE INDEX ON :{label}({prop})")
                rows = (await self._run("SHOW INDEX INFO")).rows
                modern = any(
                    row.get("index type") == "label+property"
                    and isinstance(row.get("label"), str)
                    and row["label"] in LABELS
                    and row.get("property") == ["id"]
                    for row in rows
                )
                if modern:
                    versions = (await self._run("SHOW VERSION")).rows
                    version = versions[0].get("version") if len(versions) == 1 else None
                    if version == "3.14.0" and not any(
                        row.get("index type") == "edge-property"
                        and "label" in row
                        and row["label"] is None
                        and row.get("property") == "id"
                        for row in rows
                    ):
                        await self._run("CREATE GLOBAL EDGE INDEX ON :(id)")
                return
            except TransientError:
                if attempt == _INIT_RETRIES - 1:
                    raise
                await asyncio.sleep(_INIT_BASE_DELAY * 2**attempt)

    @asynccontextmanager
    async def transaction(self):
        self._require_open()
        server, deadline = mask_uri(self._uri), self._deadline()
        async with self._session() as session:
            try:
                tx = await within(session.begin_transaction(), deadline, server)
            except SelfGraphError:
                raise
            except Exception as exc:  # noqa: BLE001
                raise _translate_cypher_error(exc, self._uri, self._database, has_auth=self._has_auth) from exc
            try:
                writer = _CypherWriter(tx, self._uri, self._database, deadline)
                yield writer
                await writer.release_keys()
            except BaseException:
                with suppress(Exception):
                    await within(tx.rollback(), deadline, server)
                raise
            else:
                try:
                    await within(tx.commit(), deadline, server)
                except SelfGraphError:
                    raise
                except Exception as exc:  # noqa: BLE001
                    err = _translate_cypher_error(exc, self._uri, self._database, self._has_auth)
                    if err.code == "connection_lost":
                        err = StoreError(
                            f"{err}; it dropped during the commit, so the write may already be stored: read it "
                            "back before running it again",
                            code="connection_lost",
                        )
                    raise err from exc

    async def close(self) -> None:
        """Close the driver and its connection pool; later calls fail with StoreError."""
        self._closed = True
        await self._driver.close()


class Neo4jStore(CypherStore):
    pass
