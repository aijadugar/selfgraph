from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import re
import secrets
from collections.abc import AsyncIterator, Awaitable, Iterable, Mapping
from contextlib import asynccontextmanager, suppress
from contextvars import ContextVar
from typing import Any, TypeVar, cast

from neo4j import Query

from .._ops import _batches
from .._serde import L_ENTITY, L_EVIDENCE, L_MERGE, LABELS, decode_entity
from ..errors import (
    OTHER_ENGINE_HINT,
    TOKEN_HINT,
    SelfGraphError,
    StoreError,
    TransientError,
    ValidationError,
    mask_uri,
)
from ..ids import quote_label, require_identifier
from ..models import CypherResult, JsonValue
from ..protocols import StorePlan
from ..resolution import lookup_keys
from ._cypher import (
    NO_REPLY,
    READ_TIMEOUT,
    AutoCommitStore,
    bolt_auth,
    bolt_driver,
    bolt_failure,
    check_read_timeout,
    count_of,
    lease_for,
    query_error,
    records_to_result,
    require_keys,
    where_after,
    with_lease,
    within,
)
from ._docrows import docs, edge_row, first_doc, merged_current_edge, parse_doc
from ._plans import render_plan

__all__ = ["HydraDBStore"]

_T = TypeVar("_T")
_EDGE = "RELATES"
_KEY = "_SgEntityKey"
_SEEK_BATCH = 256
_PROP_IN_KEYS = 512
_PROP_IN_BATCH = 170
_PARALLEL = 32
_SEEK_CHUNK = 32
_QUEUES: ContextVar[tuple[_WriteQueue, ...]] = ContextVar("selfgraph_hydradb_queues", default=())
_SCALARS = (str, int, float, bool)
_MAX_MESSAGE_BYTES = 2 * 1024 * 1024
_MAX_WRITE_BYTES = _MAX_MESSAGE_BYTES - 64 * 1024
_WRITE_BATCH = 1000
_DELETE_BATCH = 1024
_COUNT_PAGE = 4096
_DROP_LABEL_BATCH = 4
_TRANSIENT_MARKERS = ("snapshot", "epoch", "transient", "serializ", "conflict", "lock")
_PROTOCOL_MARKERS = ("protocol version", "unsupported protocol")
_OTHER_ENGINE_MARKERS = (*_PROTOCOL_MARKERS, "neo.clienterror.database.databasenotfound", "memgraph")
_OTHER_ENGINE_HINT = f"; if this is Neo4j or Memgraph, {OTHER_ENGINE_HINT}"
_NO_TOKEN = f"HydraDB needs a token: {TOKEN_HINT}"
_LABEL_KEY = re.compile(r"[A-Za-z0-9_.-]+")
_MIN_VERSION = (0, 6, 0)
_WRITE_LEASE_MS = 10_000
_WRITE_WAIT = 5.0
_LEASE_READ = "MATCH (n:_SgWriteLock {id: $id}) RETURN n.fence AS fence, n.holder AS holder"
_LEASE_WRITE = (
    "UNWIND $rows AS row MERGE (n {id: row.id}) SET n:_SgWriteLock, n.fence = row.fence, n.holder = row.holder, "
    "n.__hydradb_update_if_newer_by = row.fence"
)
_INIT_WRITE = "UNWIND $rows AS row MERGE (n {id: row.id}) SET n:_SgInit"
_WRITES = re.compile(r"\b(?:CREATE|MERGE|SET|DELETE|REMOVE)\b")
_SERVER_VERSION = re.compile(
    r"(?:^| )SlateDBGraph/(([0-9]{1,9})\.([0-9]{1,9})\.([0-9]{1,9})(-[0-9A-Za-z.-]+)?)(?:\+[0-9A-Za-z.-]+)?$"
)


def _transient(lowered: str) -> bool:
    return any(k in lowered for k in _TRANSIENT_MARKERS)


def _write_size(row: Mapping[str, Any]) -> int:
    """The bytes a row adds to a HydraDB write: its column names, its strings, and 9 for each other value.

    @param row (Mapping[str, Any]): the column names and values about to be written.
    @return (int): the size in bytes.
    """
    size = 0
    for key, value in row.items():
        try:
            size += len(key.encode()) + (len(value.encode()) if isinstance(value, str) else 9)
        except UnicodeEncodeError:
            raise StoreError(
                f"HydraDB write field {key!r} cannot contain unpaired surrogate characters",
                code="invalid_argument",
                field=key,
            ) from None
    return size


def _guard_sizes(row: Mapping[str, Any]) -> None:
    """Reject a write that would not fit in one HydraDB Bolt message.

    @param row (Mapping[str, Any]): the column names and values about to be written.
    @return (None): nothing; raises when the write is too large.
    """
    size = _write_size(row)
    if size > _MAX_WRITE_BYTES:
        raise StoreError(
            f"HydraDB rejects this write at {size} bytes; a node or edge row goes in one Bolt message, which HydraDB "
            f"caps at {_MAX_MESSAGE_BYTES} bytes, so a row may take at most {_MAX_WRITE_BYTES}",
            code="write_too_large",
        )


def _sk(ns: str, sid: str) -> int:
    """Derive a stable non-negative integer surrogate key for a string node id.

    @param ns (str): namespace.
    @param sid (str): the string id.
    @return (int): the surrogate integer id.
    """
    digest = hashlib.blake2b(f"{ns}\x00{sid}".encode(), digest_size=8).digest()
    return int.from_bytes(digest, "big") >> 1


def _sort_key(ns: str, label: str) -> str:
    """The string property holding a node's id for one label in one namespace, which id-ordered reads walk.

    The engine walks a property's index in value order and stops once the page is full, not at the end of a
    prefix, so a property shared by every namespace would make a namespace's last page read the nodes of every
    namespace sorting after it.

    @param ns (str): namespace.
    @param label (str): the node label.
    @return (str): the property name.
    """
    return f"k_{label}_{_sk(ns, label)}"


def _edge_sort_key(ns: str, from_label: str) -> str:
    """The string property holding an edge version's list order for one source label in one namespace.

    @param ns (str): namespace.
    @param from_label (str): the source node label.
    @return (str): the property name.
    """
    return f"k_{_EDGE}_{from_label}_{_sk(ns, _EDGE + from_label)}"


def _edge_order(sid: object, revision: object, from_id: str, to_id: str, type: str) -> str:
    """Encode an edge version's id, revision, endpoints and type as one string that sorts in the order lists return.

    @param sid (object): the stored relation id, or None, which sorts last.
    @param revision (object): the revision, or None, which sorts last among one id's versions.
    @param from_id (str): the source node id.
    @param to_id (str): the destination node id.
    @param type (str): the edge type.
    @return (str): the sort key.
    """
    rev = "z"
    if isinstance(revision, (int, float)) and not isinstance(revision, bool) and 0 <= revision < 10**12:
        rev = f"{int(revision):012d}" if revision == int(revision) else "z"
    return "\x00".join(("\U0010ffff" if sid is None else str(sid), rev, from_id, to_id, type))


def _scalars(props: dict) -> dict:
    return {
        k: v for k, v in props.items() if k not in ("id", "ns") and not k.endswith("_json") and isinstance(v, _SCALARS)
    }


def _unset(props: Mapping[str, Any]) -> tuple[str, ...]:
    """The properties set to None, whose stored columns must be removed since the engine cannot write a null.

    @param props (Mapping[str, Any]): the encoded properties about to be written.
    @return (tuple[str, ...]): the cleared property names, sorted.
    """
    return tuple(sorted(k for k, v in props.items() if v is None and k not in ("id", "ns")))


def _removes(alias: str, keys: tuple[str, ...]) -> str:
    return ", ".join(f"{alias}.`{require_identifier(k)}`" for k in keys)


def _doc(props: Mapping[str, Any]) -> str:
    return json.dumps(dict(props), default=str)


def _same(alias: str, key: str, param: str) -> str:
    """An equality the engine applies as a filter rather than an index seek, for broad keys such as the namespace.

    @param alias (str): the node or relationship variable.
    @param key (str): the property.
    @param param (str): the parameter name.
    @return (str): the predicate.
    """
    return f"NOT {alias}.`{require_identifier(key)}` <> ${param}"


def _edge_seek(from_label: str, type: str | None, equals: dict | None) -> tuple[str, Any] | None:
    """Pick the edge column an unanchored match seeds its source vertices on.

    @param from_label (str): the source node label.
    @param type (str | None): the requested edge type.
    @param equals (dict | None): the equality filters.
    @return (tuple[str, Any] | None): the column and value to seek, preferring a scalar equals entry (an `*_entity`
        one first, since a value such as a preference key can match more edges than a seek keeps), then the edge
        type, then a non-Entity source label; None falls back to a namespace scan.
    """
    for key, value in sorted((equals or {}).items(), key=lambda kv: (not kv[0].endswith("_entity"), kv[0])):
        if key != "ns" and isinstance(value, _SCALARS):
            return (key, value)
    if type is not None:
        return ("etype", type)
    if from_label != "Entity":
        return ("fl", from_label)
    return None


def _unique_values(values: Iterable[Any]) -> list[Any]:
    """The distinct values of a property list, keeping 1 and True apart.

    @param values (Iterable[Any]): the values to deduplicate.
    @return (list[Any]): the first occurrence of each (type, value) pair, in order.
    """
    seen: set[tuple[type, Any]] = set()
    out: list[Any] = []
    for value in values:
        marker = (type(value), value)
        try:
            if marker in seen:
                continue
            seen.add(marker)
        except TypeError:
            if any(type(item) is type(value) and item == value for item in out):
                continue
        out.append(value)
    return out


def _prop_in_cost(values: Iterable[Any]) -> int:
    """The encoded index keys an IN list costs: 1 for strings and booleans, 3 per number, 4 for zero.

    @param values (Iterable[Any]): the IN list values.
    @return (int): the encoded key count.
    """
    total = 0
    for value in values:
        if isinstance(value, (str, bool)):
            total += 1
        elif value == 0:
            total += 4
        else:
            total += 3
    return total


def _in_order(rows: list[dict], columns: tuple[str, ...]) -> list[dict]:
    """Sort rows as the engine's ascending ORDER BY on some columns does, with nulls last.

    @param rows (list[dict]): the rows.
    @param columns (tuple[str, ...]): the columns to order by, in turn.
    @return (list[dict]): the rows in order.
    """
    return sorted(rows, key=lambda row: tuple((row[c] is None, "" if row[c] is None else row[c]) for c in columns))


def _seek(alias: str, label: str | None, param: str) -> str:
    """Seek each surrogate id of a list parameter, which HydraDB plans as an id lookup where `id IN` scans every vertex.

    @param alias (str): the node variable.
    @param label (str | None): the node label, or None for any.
    @param param (str): the parameter holding the distinct ids.
    @return (str): the UNWIND and the start of its MATCH, open after the node pattern.
    """
    return f"UNWIND ${param} AS __{alias} MATCH ({alias}{'' if label is None else ':' + label} {{id: __{alias}}})"


_PLAN_OPS = {"in": "NOT (NOT {} IN {})"}
_BY_SID = f"MATCH ()-[r:{_EDGE} {{sid: $sid}}]->() WHERE {_same('r', 'ns', 'ns')}"
_DELETE_BY_ID = "UNWIND $rows AS row MATCH (n {id: row.id}) DETACH DELETE n"
_SET_BY_SID = f"UNWIND $rows AS row MATCH ()-[r:{_EDGE} {{sid: row.sid}}]->() WHERE {_same('r', 'ns', 'ns')}"


def _plan_column(alias: str, field: str) -> str:
    """Find where a query plan field is stored. @return (str): the expression."""
    column = {"id": "sid", "type": "etype" if alias == "r" else "type"}.get(field, field)
    return f"{alias}.`{column}`"


def _keyed(alias: str, label: str, equals: dict | None, params: dict) -> str:
    """A node pattern carrying the equality filters in its property map, so the engine seeks on them.

    @param alias (str): the node variable.
    @param label (str): the node label.
    @param equals (dict | None): property name to required value.
    @param params (dict): the parameters to extend.
    @return (str): the pattern body, for example "n:Entity {`type`: $eq0}".
    """
    entries = []
    for i, (key, value) in enumerate(sorted((equals or {}).items())):
        entries.append(f"`{require_identifier(key)}`: $eq{i}")
        params[f"eq{i}"] = value
    return f"{alias}:{label} {{{', '.join(entries)}}}" if entries else f"{alias}:{label}"


def _node_write_row(ns: str, label: str, id: str, props: dict) -> dict:
    """The row a node upsert writes.

    @param ns (str): namespace.
    @param label (str): the node label.
    @param id (str): the node id.
    @param props (dict): the encoded node properties.
    @return (dict): the row, with its surrogate id, sort key, document, and scalar columns.
    """
    return {
        "id": _sk(ns, id),
        "sid": id,
        "ns": ns,
        "label": label,
        _sort_key(ns, label): id,
        "doc": _doc(props),
        **_scalars(props),
    }


def _edge_id(ns: str, from_id: str, type: str, to_id: str, sid: object, revision: object) -> int:
    """The surrogate id an edge write creates, derivable from its stored identity columns.

    @param ns (str): namespace.
    @param from_id (str): the source node id.
    @param type (str): the edge type.
    @param to_id (str): the destination node id.
    @param sid (object): the stored relation id, or None for unversioned edges.
    @param revision (object): the stored revision, or None for unversioned edges.
    @return (int): the edge's surrogate id.
    """
    return _sk(ns, f"{from_id}|{type}|{to_id}|{sid}|{revision}")


def _edge_write_row(ns: str, type: str, from_label: str, from_id: str, to_label: str, to_id: str, props: dict) -> dict:
    """The row an edge write creates.

    @param ns (str): namespace.
    @param type (str): the edge type.
    @param from_label (str): the source node label.
    @param from_id (str): the source node id.
    @param to_label (str): the destination node label.
    @param to_id (str): the destination node id.
    @param props (dict): the encoded edge properties.
    @return (dict): the row, with its endpoints, surrogate id, document, and scalar columns.
    """
    sid = props.get("id")
    row: dict[str, Any] = {
        "f": _sk(ns, from_id),
        "t": _sk(ns, to_id),
        "fa": from_id,
        "tb": to_id,
        "fl": from_label,
        "tl": to_label,
        "id": _edge_id(ns, from_id, type, to_id, sid, props.get("revision")),
        "ns": ns,
        "etype": type,
        _edge_sort_key(ns, from_label): _edge_order(sid, props.get("revision"), from_id, to_id, type),
        "doc": _doc(props),
    }
    if sid is not None:
        row["sid"] = sid
    row.update(_scalars(props))
    return row


def _by_columns(rows: list[dict]) -> list[list[dict]]:
    """Group write rows by column set into batches, since an UNWIND write needs every row to carry the same fields.

    @param rows (list[dict]): the rows to group.
    @return (list[list[dict]]): batches sharing one column set, each at most _WRITE_BATCH rows and _MAX_WRITE_BYTES
        bytes, in first-seen order.
    """
    groups: dict[tuple[str, ...], list[dict]] = {}
    for row in rows:
        groups.setdefault(tuple(sorted(row)), []).append(row)
    out: list[list[dict]] = []
    for group in groups.values():
        batch: list[dict] = []
        size = 0
        for row in group:
            row_size = _write_size(row)
            if batch and (len(batch) == _WRITE_BATCH or size + row_size > _MAX_WRITE_BYTES):
                out.append(batch)
                batch, size = [], 0
            batch.append(row)
            size += row_size
        out.append(batch)
    return out


def _sets(alias: str, row: dict, skip: tuple[str, ...]) -> str:
    cols = (require_identifier(k) for k in sorted(row) if k not in skip)
    return ", ".join(f"{alias}.`{c}` = row.`{c}`" for c in cols)


def _keys_of(props: Mapping[str, Any]) -> frozenset[str]:
    """The match keys of a stored entity.

    @param props (Mapping[str, Any]): the encoded entity properties.
    @return (frozenset[str]): its keys, as resolution.lookup_keys derives them.
    """
    ent = decode_entity(dict(props))
    return lookup_keys(ent.id, ent.name, ent.aliases, ent.external_ids)


def _key_rows(ns: str, rows: Iterable[tuple[str, Mapping[str, Any]]]) -> list[dict]:
    """The key index rows of some entities, one per entity and match key, keyed so a rewrite merges in place.

    @param ns (str): namespace.
    @param rows (Iterable[tuple[str, Mapping[str, Any]]]): (entity id, encoded entity properties) pairs.
    @return (list[dict]): the key rows, each with its own id, the hashed key, the entity's surrogate id, and ns.
    """
    return [
        {"id": _sk(ns, f"\x00key\x00{key}\x00{id}"), "key": _sk(ns, key), "eid": _sk(ns, id), "ns": ns}
        for id, props in rows
        for key in sorted(_keys_of(props))
    ]


def _sid_key(ns: str, sid: str) -> int:
    """The key an edge id's versions are tracked under, so they are written in order and reads by edge id wait.

    @param ns (str): namespace.
    @param sid (str): the edge id.
    @return (int): the key.
    """
    return _sk(ns, f"\x00sid\x00{sid}")


def _label_key(label: str) -> int:
    """The key a queued node write is tracked under for reads of every node of its label.

    @param label (str): the node label.
    @return (int): the key.
    """
    return _sk("", f"\x00label\x00{label}")


def _engine_label(label: str | None) -> str | None:
    """The label as HydraDB can store it, or None when the engine rejects it as a label key.

    @param label (str | None): the label to add or remove, such as an entity type.
    @return (str | None): the label, or None when it is missing or not a valid HydraDB label key.
    """
    return label if label is not None and _LABEL_KEY.fullmatch(label) else None


_MAX_DATABASE_BYTES = 255


def _scope_segment(value: str, field: str) -> str:
    """Encode one tenant id as HydraDB spells it in a scoped database name.

    @param value (str): the tenant or sub-tenant id.
    @param field (str): the option that holds it, named in the error.
    @return (str): the id as URL-safe base64 without padding.
    """
    if not value or any(ord(ch) < 0x20 or 0x7F <= ord(ch) <= 0x9F or 0xD800 <= ord(ch) <= 0xDFFF for ch in value):
        raise ValidationError(
            f"HydraDB {field} must be a nonempty string with no control characters or lone surrogates",
            code="invalid_setting",
            field=field,
        )
    return base64.urlsafe_b64encode(value.encode()).decode().rstrip("=")


def tenant_database(database: str | None, tenant: str | None, sub_tenant: str | None) -> str | None:
    """Check the tenant settings and name the database a HydraDB store connects to, without opening a driver.

    @param database (str | None): the base database; None for "default".
    @param tenant (str | None): the tenant that scopes it, or None for no scope.
    @param sub_tenant (str | None): the sub-tenant within the tenant, or None.
    @return (str | None): the scoped database name with a tenant, else the database as given.
    """
    if sub_tenant and not tenant:
        raise ValidationError("HydraDB sub_tenant needs a tenant", code="invalid_setting", field="sub_tenant")
    return database if tenant is None else _scoped_database(tenant, sub_tenant, database)


def _scoped_database(tenant: str, sub_tenant: str | None = None, base: str | None = None) -> str:
    """Build the Bolt database name of a HydraDB tenant scope, `{base}.scope1.{tenant}.{sub_tenant}`.

    @param tenant (str): the tenant id.
    @param sub_tenant (str | None): the sub-tenant id; None or empty for none.
    @param base (str | None): the base database; None for "default".
    @return (str): the scoped database name.
    """
    sub = _scope_segment(sub_tenant, "sub_tenant") if sub_tenant else "_"
    name = f"{base or 'default'}.scope1.{_scope_segment(tenant, 'tenant')}.{sub}"
    size = len(name.encode())
    if size > _MAX_DATABASE_BYTES:
        raise ValidationError(
            f"HydraDB scoped database name is {size} bytes, over the {_MAX_DATABASE_BYTES}-byte limit; "
            "use a shorter tenant or sub_tenant",
            code="invalid_setting",
            field="tenant",
        )
    return name


_LEASE_ID = _sk("", "selfgraph:write-lock")
_INIT_ID = _sk("", "selfgraph:init")


def _stops_drain(exc: BaseException | None) -> bool:
    """Whether a drain failure must stop further queued writes from being sent.

    @param exc (BaseException | None): the failure to inspect.
    @return (bool): True for a read timeout or a lost write lease.
    """
    return exc is not None and (NO_REPLY in str(exc) or (isinstance(exc, StoreError) and exc.code == "write_conflict"))


class _WriteQueue:
    def __init__(self, store: HydraDBStore) -> None:
        self.store: HydraDBStore | None = store
        self.queued: list[tuple[str, dict, frozenset[int], frozenset[int]]] = []
        self.dirty: set[int] = set()
        self.retiring: set[int] = set()
        self.pending_nodes: set[tuple[str, int]] = set()
        self.failure: BaseException | None = None
        self.draining = asyncio.Lock()


class HydraDBStore(AutoCommitStore):
    isolates_processes = True
    parallel_reads = 4
    query_labels = (_EDGE,)
    relation_edge = _EDGE
    type_match = "match (n:Entity) and filter on n.type = '{}'"
    type_label = _LABEL_KEY

    def __init__(
        self,
        uri: str,
        *,
        auth: str | tuple[str, str] | None = None,
        database: str | None = None,
        tenant: str | None = None,
        sub_tenant: str | None = None,
        read_timeout: float | None = READ_TIMEOUT,
        **driver_kwargs: object,
    ) -> None:
        """Open a Bolt driver for a HydraDB server.

        @param uri (str): the Bolt URI.
        @param auth (str | tuple[str, str] | None): the token, as bolt_auth takes it.
        @param database (str | None): the database name, or None for "default".
        @param tenant (str | None): the tenant that scopes the database, or None for none.
        @param sub_tenant (str | None): the sub-tenant within the tenant, or None for none.
        @param read_timeout (float | None): seconds a call waits for a reply past its own query timeout, 30 by
            default; None waits for ever.
        @param driver_kwargs (object): extra keyword arguments for the neo4j driver.
        """
        self._read_timeout = check_read_timeout(read_timeout)
        database = tenant_database(database, tenant, sub_tenant)
        credentials = bolt_auth(auth)
        self._driver = bolt_driver(uri, credentials, store=type(self).__name__, **driver_kwargs)
        self._uri = uri
        self._has_auth = credentials is not None
        self._database = database or "default"
        self._keyed: dict[tuple[str, str], bool] = {}
        self._lease_seen: tuple[tuple[int, str], float] | None = None
        self._fence = 0

    def _session(self):
        self._require_open()
        return self._driver.session(database=self._database)

    def _log_help(self) -> str:
        """Where to find the server's log, for the read timeout message.

        @return (str): text that follows "not stalled", or "" when this store does not know.
        """
        return ""

    async def _answer(self, work: Awaitable[_T], timeout: float | None = None) -> _T:
        """Await one exchange with the server within the read timeout, mapping a driver error to a library error.

        @param work (Awaitable[_T]): the exchange.
        @param timeout (float | None): the query's own timeout in seconds, which adds to the read timeout, or None.
        @return (_T): the exchange's result.
        """
        try:
            return await within(work, self._deadline(timeout), mask_uri(self._uri), self._log_help())
        except SelfGraphError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise self._error(exc) from exc

    async def _run(
        self, query: str, params: Mapping[str, Any] | None = None, *, reads: Iterable[int] | None = None
    ) -> CypherResult:
        """Run one statement, inside the write transaction once the queued writes it can see have run.

        Only the transaction that queued the writes runs them, so another task reads what is committed.

        @param query (str): the statement.
        @param params (Mapping[str, Any] | None): the parameters.
        @param reads (Iterable[int] | None): the only ids the statement reads, so it waits only for queued writes
            to them, or None to wait for every queued write.
        @return (CypherResult): the rows.
        """
        await self._drain_for(reads)
        return await self._exec(query, params)

    def _queue(self) -> _WriteQueue | None:
        """Find this client's queue in the current transaction, skipping completed writes.

        @return (_WriteQueue | None): the active queue, if any.
        """
        return next((queue for queue in reversed(_QUEUES.get()) if queue.store is self), None)

    async def _drain_for(self, reads: Iterable[int] | None) -> None:
        """Run the queued writes a statement can see, when this task's write transaction queued them.

        @param reads (Iterable[int] | None): the only ids the statement reads, or None for every id.
        @return (None): nothing.
        """
        queue = self._queue()
        if queue is not None and (
            queue.draining.locked() or (queue.queued and (reads is None or not queue.dirty.isdisjoint(reads)))
        ):
            await self._drain(queue)

    async def run_cypher(
        self,
        query: str,
        params: Mapping[str, JsonValue] | None = None,
        *,
        timeout: float | None = None,
        max_rows: int | None = None,
    ) -> CypherResult:
        """Run one raw statement; HydraDB is sent no timeout, so timeout only extends the wait for its reply.

        @param query (str): the statement.
        @param params (Mapping[str, JsonValue] | None): its parameters.
        @param timeout (float | None): seconds to wait past the read timeout, or None for the read timeout alone.
        @param max_rows (int | None): most rows it may return, which the graph checks on the result.
        @return (CypherResult): the rows.
        """
        if timeout is None:
            return await self._run(query, params)
        await self._drain_for(None)
        return await self._exec(query, params, timeout)

    async def _exec(
        self, query: str, params: Mapping[str, Any] | None = None, timeout: float | None = None
    ) -> CypherResult:
        """Run one statement now, bypassing the write queue.

        @param query (str): the Cypher statement.
        @param params (Mapping[str, Any] | None): its parameters.
        @param timeout (float | None): the query's own timeout in seconds, or None.
        @return (CypherResult): the rows.
        """
        if query is not _LEASE_WRITE and _WRITES.search(query):
            self._require_lease()
        return await self._answer(self._fetch(query, params), timeout)

    def _scope(self) -> object:
        """What a running write must hold for this store's writes to join it: its server graph, which has one lease.

        @return (object): a value every store object on the same server graph shares.
        """
        return ("hydradb", self._uri, self._database)

    def _require_lease(self) -> None:
        """Fail when the write lease this store holds has expired or passed to another writer.

        @return (None): nothing; raises TransientError with code write_conflict.
        """
        state = lease_for(self._scope())
        if state is not None and (state.get("closed") or asyncio.get_running_loop().time() >= state["until"]):
            raise TransientError(
                f"HydraDB database {self._database} write lease was taken over by another writer",
                code="write_conflict",
            )

    async def _fetch(self, query: str, params: Mapping[str, Any] | None) -> CypherResult:
        async with self._session() as session:
            return await records_to_result(await session.run(cast(Query, query), dict(params or {})))

    def _error(self, exc: BaseException) -> StoreError:
        """Map a driver error to a library error, saying when a token is missing or the server is another engine.

        A missing database on HydraDB itself gets no engine hint; only a protocol mismatch or a Neo4j or Memgraph
        error code does.

        @param exc (BaseException): the driver exception.
        @return (StoreError): the error to raise.
        """
        failure = bolt_failure(exc)
        if failure == "auth" and not self._has_auth:
            return StoreError(_NO_TOKEN, code="store_auth_failed")
        err = query_error(exc, self._uri, self._database, "HydraDB", _transient)
        lowered = f"{getattr(exc, 'code', '') or ''} {exc}".lower()
        if any(k in lowered for k in _OTHER_ENGINE_MARKERS):
            return StoreError(f"{err}{_OTHER_ENGINE_HINT}", code="wrong_engine")
        return err

    async def _write(
        self,
        query: str,
        params: dict,
        writes: Iterable[int],
        needs: Iterable[int] = (),
        marks: Iterable[int] = (),
        *,
        after_all: bool = False,
        retires: bool = False,
        current: bool = False,
    ) -> None:
        """Run a write, or queue it inside a write transaction so it runs concurrently with the writes around it.

        Every write waits for a WAL flush, and writes in flight together share one, so queued writes run in waves:
        a write runs in the wave after the last one that writes an id it writes or needs, or needs an id it writes.

        @param query (str): the statement.
        @param params (dict): the parameters.
        @param writes (Iterable[int]): the surrogate ids of the nodes or edges it writes.
        @param needs (Iterable[int]): the surrogate ids of the nodes it reads, such as an edge's endpoints.
        @param marks (Iterable[int]): further keys reads wait on, such as its label.
        @param after_all (bool): run after every write queued before it, for a write that records that they are
            done (evidence, a merge record, a retirement), so a failure never leaves it without them.
        @param retires (bool): the write retires versions, so a current version queued after it runs after it.
        @param current (bool): the write holds a current version, so it runs after the retirements queued before it.
        @return (None): nothing.
        """
        queue = self._queue()
        if queue is None:
            await self._exec(query, params)
            return
        self._require_lease()
        writes = frozenset(writes)
        before = (w for _, _, w, _ in queue.queued) if after_all else ()
        queue.queued.append((query, params, writes, frozenset(needs).union(queue.retiring if current else (), *before)))
        if retires:
            queue.retiring.update(writes)
        queue.dirty.update(writes, marks)

    def _take_queued(self, queue: _WriteQueue) -> list[tuple[str, dict, frozenset[int], frozenset[int]]]:
        """Empty the write queue and what reads track about it.

        @param queue (_WriteQueue): the queue of this transaction.
        @return (list[tuple[str, dict, frozenset[int], frozenset[int]]]): the queued writes.
        """
        queued, queue.queued = queue.queued, []
        queue.dirty.clear()
        queue.retiring.clear()
        queue.pending_nodes.clear()
        return queued

    async def _drain(self, queue: _WriteQueue) -> None:
        """Run the queued writes in waves, up to _PARALLEL writes at a time, one wave after another.

        A failure is also kept for the transaction to raise, so it is never lost to a caller that drops it.

        @param queue (_WriteQueue): the queue of this transaction.
        @return (None): nothing; stops at the first failing batch. Raise a no-reply timeout first, then a write
            conflict, otherwise the first error in the batch.
        """
        async with queue.draining:
            if _stops_drain(queue.failure):
                self._take_queued(queue)
                assert queue.failure is not None
                raise queue.failure
            queued = self._take_queued(queue)
            waves: list[tuple[list[tuple[str, dict]], set[int], set[int]]] = []
            for query, params, writes, needs in queued:
                after = max(
                    (i for i, (_, w, n) in enumerate(waves) if writes & (w | n) or needs & w),
                    default=-1,
                )
                if after + 1 == len(waves):
                    waves.append(([], set(), set()))
                waves[after + 1][0].append((query, params))
                waves[after + 1][1].update(writes)
                waves[after + 1][2].update(needs)
            for statements, _, _ in waves:
                for batch in _batches(statements, _PARALLEL):
                    results = await asyncio.gather(*(self._exec(q, p) for q, p in batch), return_exceptions=True)
                    failures = [res for res in results if isinstance(res, BaseException)]
                    if failures:
                        failure = next(
                            (exc for exc in failures if NO_REPLY in str(exc)),
                            next((exc for exc in failures if _stops_drain(exc)), failures[0]),
                        )
                        if queue.failure is None or (_stops_drain(failure) and not _stops_drain(queue.failure)):
                            queue.failure = failure
                        raise failure

    async def _lease(self) -> dict | None:
        """Read the database's write lease.

        @return (dict | None): its fence and holder, or None before any writer took it.
        """
        rows = (await self._exec(_LEASE_READ, {"id": _LEASE_ID})).rows
        return rows[0] if rows else None

    async def _set_lease(self, fence: int, holder: str) -> bool:
        """Write the lease when fence is newer than the stored one, which HydraDB checks and writes atomically.

        @param fence (int): the stored fence plus one, so only one of several writers that read the same lease wins.
        @param holder (str): the new holder's token, or "" to free the lease.
        @return (bool): whether the write won, so holder now holds the lease at fence.
        """
        await self._exec(_LEASE_WRITE, {"rows": [{"id": _LEASE_ID, "fence": fence, "holder": holder}]})
        lease = await self._lease()
        won = lease is not None and lease["fence"] == fence and lease["holder"] == holder
        if won:
            self._fence = fence
        return won

    async def _free_lease(self) -> None:
        """Free the lease with one write past the last fence this store set, which lands only while nobody took it over.

        @return (None): nothing.
        """
        await self._exec(_LEASE_WRITE, {"rows": [{"id": _LEASE_ID, "fence": self._fence + 1, "holder": ""}]})

    async def _probe_write(self) -> None:
        """Run one idempotent internal write to check that the node accepts writes.

        @return (None): nothing; raises StoreError when the node refuses writes.
        """
        await self._exec(_INIT_WRITE, {"rows": [{"id": _INIT_ID}]})

    async def _wait_for_start(self, exc: StoreError, since: float) -> None:
        """Wait before retrying a lease failure while the server starts, or raise the failure when it is not that.

        @param exc (StoreError): the lease failure.
        @param since (float): the event loop time of this write's first lease failure.
        @return (None): nothing; this store raises exc.
        """
        raise exc

    async def _pass_lease(self, token: str, holder: str) -> bool:
        """Renew or free the lease this write holds, unless another writer has taken it over.

        @param token (str): this write's token.
        @param holder (str): the holder to pass it to, token to renew or "" to free it.
        @return (bool): whether the lease was passed on.
        """
        lease = await self._lease()
        if lease is None or lease["holder"] != token:
            return False
        return await self._set_lease(lease["fence"] + 1, holder)

    def _lease_free(self, lease: dict | None, now: float) -> bool:
        """Whether a writer may take the lease: nobody holds it, or its holder has not renewed it for a lease term.

        Each renewal bumps the fence, so an unchanged fence and holder for a whole term on this store's own monotonic
        clock means the holder died, whatever the writers' wall clocks say.

        @param lease (dict | None): the lease as read.
        @param now (float): this store's monotonic clock in seconds.
        @return (bool): whether the lease is free or dead.
        """
        if lease is None or not lease["holder"]:
            return True
        seen = (lease["fence"], lease["holder"])
        if self._lease_seen is None or self._lease_seen[0] != seen:
            self._lease_seen = (seen, now)
            return False
        return now - self._lease_seen[1] >= _WRITE_LEASE_MS / 1000

    @asynccontextmanager
    async def _hold_writers(self) -> AsyncIterator[None]:
        """Hold the database's write lease for one write, so writers in other processes or stores wait their turn.

        @return (AsyncIterator[None]): held, and renewed, until the write finishes.
        """
        token, loop = secrets.token_hex(16), asyncio.get_running_loop()
        deadline, since = loop.time() + _WRITE_WAIT, None
        while True:
            started = loop.time()
            try:
                lease = await self._lease()
                if self._lease_free(lease, loop.time()) and await self._set_lease(
                    (lease["fence"] if lease else 0) + 1, token
                ):
                    break
            except StoreError as exc:
                since = loop.time() if since is None else since
                await self._wait_for_start(exc, since)
                continue
            if loop.time() >= deadline:
                raise TransientError(
                    f"HydraDB database {self._database} is locked by another writer", code="write_conflict"
                )
            await asyncio.sleep(0.02)
        self._lease_seen = None
        state = {"until": started + _WRITE_LEASE_MS / 1000}
        done = asyncio.Event()
        renew = asyncio.create_task(self._renew_lease(token, done, state))
        try:
            with with_lease(self._scope(), state):
                yield
        finally:
            done.set()
            with suppress(Exception):
                await asyncio.wait_for(self._release_writers(renew), _WRITE_LEASE_MS / 1000)

    async def _release_writers(self, renew: asyncio.Task[None]) -> None:
        """Wait for the last renewal and free the lease; the caller gives up after a lease term, when it is dead anyway.

        @param renew (asyncio.Task[None]): the renewal task, told to stop.
        @return (None): nothing.
        """
        with suppress(Exception):
            await renew
        await self._free_lease()

    async def _renew_lease(self, token: str, done: asyncio.Event, state: dict[str, float]) -> None:
        """Bump the write lease's fence while this write runs, so waiters see its holder is alive.

        @param token (str): this write's token.
        @param done (asyncio.Event): set when the write finishes.
        @param state (dict[str, float]): lease deadline shared by clients of this database.
        @return (None): nothing; returns once done is set, or once the lease was lost, which stops later writes.
        """
        while True:
            with suppress(asyncio.TimeoutError):
                await asyncio.wait_for(done.wait(), _WRITE_LEASE_MS / 3000)
                return
            started = asyncio.get_running_loop().time()
            with suppress(StoreError):
                if not await self._pass_lease(token, token):
                    state["until"] = 0
                    return
                state["until"] = started + _WRITE_LEASE_MS / 1000

    async def _drain_all(self, queue: _WriteQueue) -> None:
        """Drain queued writes until empty, then detach the queue with no await in between.

        @param queue (_WriteQueue): the queue of this transaction.
        @return (None): nothing; stops immediately on read timeout or lease loss, leaving other errors on queue.failure.
        """
        try:
            while queue.queued or queue.draining.locked():
                try:
                    await self._drain(queue)
                except Exception as exc:
                    if _stops_drain(exc):
                        self._take_queued(queue)
                        raise
        finally:
            queue.store = None

    @asynccontextmanager
    async def transaction(self) -> AsyncIterator[HydraDBStore]:
        """Run one write at a time on this store, running its queued writes before it ends, even when it fails.

        @return (AsyncIterator[HydraDBStore]): this store, held until the write and its queued writes finish.
        """
        async with super().transaction() as tx:
            if self._queue() is not None:
                yield tx
                return
            queue = _WriteQueue(self)
            token = _QUEUES.set((*_QUEUES.get(), queue))
            try:
                yield tx
            except StoreError as exc:
                if NO_REPLY in str(exc):
                    self._take_queued(queue)
                raise
            finally:
                try:
                    await self._drain_all(queue)
                finally:
                    _QUEUES.reset(token)
            if queue.failure is not None:
                raise queue.failure

    async def _server_agent(self) -> Any:
        """Read once and return the name and version the server reports.

        @return (Any): the server agent.
        """
        async with self._session() as session:
            result = await session.run("MATCH (n:_SgInit) RETURN count(*) AS n", {})
            return (await result.consume()).server.agent

    async def _server_version(self) -> str:
        """The server's version as HydraDB/<version>, or the name and version it reports when it is another one.

        @return (str): the version.
        """
        agent = str(await self._answer(self._server_agent()))
        version = _SERVER_VERSION.search(agent)
        return f"HydraDB/{version[1]}" if version else agent

    async def initialize(self) -> None:
        """Check connectivity, credentials, and the HydraDB version with one read.

        @return (None): nothing; raises StoreError on a failed read or an unsupported version.
        """
        agent = await self._answer(self._server_agent())
        version = _SERVER_VERSION.search(agent) if isinstance(agent, str) else None
        if version is None:
            return
        numbers = (int(version[2]), int(version[3]), int(version[4]))
        if numbers < _MIN_VERSION or (numbers == _MIN_VERSION and version[5]):
            minimum = ".".join(map(str, _MIN_VERSION))
            raise StoreError(
                f"HydraDB {version[1]} is unsupported; SelfGraph requires HydraDB {minimum} or newer",
                code="unsupported_store_version",
            )

    async def close(self) -> None:
        """Close the driver and its connection pool; later calls fail with StoreError."""
        self._closed = True
        await self._driver.close()

    async def get_node(self, ns: str, label: str, id: str) -> dict | None:
        iid = _sk(ns, id)
        res = await self._run(
            f"MATCH (n:{label} {{id: $iid}}) RETURN n.doc AS doc, n.sid AS stored_id, n.ns AS stored_ns",
            {"iid": iid},
            reads=[iid],
        )
        return first_doc(res.rows)

    async def node_exists(self, ns: str, label: str, id: str) -> bool:
        iid = _sk(ns, id)
        res = await self._run(f"MATCH (n:{label} {{id: $iid}}) RETURN n.sid AS sid", {"iid": iid}, reads=[iid])
        return bool(res.rows)

    async def nodes_exist(self, ns: str, label: str, ids: list[str]) -> set[str]:
        """Report which of some node ids exist under one label, seeking their keys in bounded batches.

        @param ns (str): namespace.
        @param label (str): the node label.
        @param ids (list[str]): the node ids.
        @return (set[str]): the ids node_exists would report present.
        """
        by_key: dict[int, list[str]] = {}
        for id in ids:
            by_key.setdefault(_sk(ns, id), []).append(id)
        found: set[str] = set()
        for batch in _batches(sorted(by_key), _SEEK_BATCH):
            res = await self._run(f"{_seek('n', label, 'iids')} RETURN n.id AS id", {"iids": batch}, reads=batch)
            for row in res.rows:
                found.update(by_key.get(row["id"], ()))
        return found

    def check_node_writes(self, ns: str, label: str, rows: list[tuple[str, dict]]) -> None:
        """Reject node upserts that would not fit in one HydraDB Bolt message, before any write.

        @param ns (str): namespace.
        @param label (str): the node label.
        @param rows (list[tuple[str, dict]]): (id, encoded properties) pairs, as upsert_nodes takes them.
        @return (None): nothing; raises StoreError when a row is too large.
        """
        for id, props in rows:
            _guard_sizes(_node_write_row(ns, label, id, props))

    def check_edge_writes(
        self, ns: str, from_label: str, to_label: str, rows: list[tuple[str, str, str, dict]]
    ) -> None:
        """Reject edge writes that would not fit in one HydraDB Bolt message, before any write.

        @param ns (str): namespace.
        @param from_label (str): the source node label.
        @param to_label (str): the destination node label.
        @param rows (list[tuple[str, str, str, dict]]): (type, from id, to id, encoded properties), as create_edges
            takes them.
        @return (None): nothing; raises StoreError when a row is too large.
        """
        for type, from_id, to_id, props in rows:
            _guard_sizes(_edge_write_row(ns, type, from_label, from_id, to_label, to_id, props))

    async def upsert_node(self, ns: str, label: str, id: str, props: dict, *, extra_label: str | None = None) -> None:
        await self.upsert_nodes(ns, label, [(id, props)], extra_label=extra_label)

    async def upsert_nodes(
        self, ns: str, label: str, rows: list[tuple[str, dict]], *, extra_label: str | None = None
    ) -> None:
        await self._upsert_nodes(ns, label, rows, extra_label, probe_labels=True)

    async def upsert_new_nodes(
        self, ns: str, label: str, rows: list[tuple[str, dict]], *, extra_label: str | None = None
    ) -> None:
        """Upsert nodes with an idempotent extra-label write instead of a label probe.

        @param ns (str): namespace.
        @param label (str): the node label.
        @param rows (list[tuple[str, dict]]): (id, encoded properties) pairs, as upsert_nodes takes them.
        @param extra_label (str | None): an additional label to add to every node.
        @return (None): nothing.
        """
        await self._upsert_nodes(ns, label, rows, extra_label, probe_labels=False)

    async def _upsert_nodes(
        self, ns: str, label: str, rows: list[tuple[str, dict]], extra_label: str | None, *, probe_labels: bool
    ) -> None:
        """Upsert nodes with their key rows first, then clear the columns their properties unset.

        @param ns (str): namespace.
        @param label (str): the node label.
        @param rows (list[tuple[str, dict]]): (id, encoded properties) pairs.
        @param extra_label (str | None): an additional label to add to every node.
        @param probe_labels (bool): read which nodes lack the extra label and write it only to those, else write it
        @return (None): nothing.
        """
        if extra_label is not None:
            quote_label(extra_label)
        out = []
        cleared: dict[tuple[str, ...], list[int]] = {}
        for id, props in rows:
            require_keys(props)
            row = _node_write_row(ns, label, id, props)
            _guard_sizes(row)
            out.append(row)
            if keys := _unset(props):
                cleared.setdefault(keys, []).append(row["id"])
        held = []
        for keys, iids in cleared.items():
            for batch in _batches(list(dict.fromkeys(iids)), _DELETE_BATCH):
                have = " OR ".join(f"n.`{require_identifier(k)}` IS NOT NULL" for k in keys)
                found = await self._run(
                    f"{_seek('n', label, 'iids')} WHERE {have} RETURN n.sid AS sid",
                    {"iids": batch},
                    reads=batch,
                )
                members = set(batch)
                if found.rows or any(r["id"] in members and not r.keys().isdisjoint(keys) for r in out):
                    held.append((keys, {"rows": [{"id": iid} for iid in batch]}))
        index_rows = _key_rows(ns, rows) if label == L_ENTITY else []
        await self._merge_rows(_KEY, index_rows)
        await self._merge_rows(
            label, out, [r["id"] for r in index_rows], extra_label=extra_label, probe_labels=probe_labels
        )
        for keys, params in held:
            await self._run(
                f"UNWIND $rows AS row MATCH (n:{label} {{id: row.id}}) REMOVE {_removes('n', keys)}", params
            )

    async def _merge_rows(
        self,
        label: str,
        rows: list[dict],
        needs: list[int] | None = None,
        *,
        extra_label: str | None = None,
        probe_labels: bool = True,
    ) -> None:
        """Upsert node rows by surrogate id with one UNWIND statement per batch of rows sharing a column set.

        @param label (str): the node label.
        @param rows (list[dict]): the rows, each with its surrogate id and the columns to set.
        @param needs (list[int] | None): ids that must be written first, such as the entities' key rows, so a
        @param extra_label (str | None): an additional label to add to every node.
        @param probe_labels (bool): read which nodes lack the extra label and write it only to those, else write it
        @return (None): nothing.
        """
        extra_label = _engine_label(extra_label)
        labels = [label] if extra_label is None else [label, extra_label]
        marks = [_label_key(name) for name in labels]
        after_all = label in (L_EVIDENCE, L_MERGE)
        for batch in _by_columns(rows):
            ids = [r["id"] for r in batch]
            missing_labels = []
            if extra_label is not None and not probe_labels:
                missing_labels = ids
            elif extra_label is not None:
                found = await self._run(
                    f"{_seek('n', quote_label(extra_label), 'iids')} RETURN n.id AS id",
                    {"iids": ids},
                    reads=ids,
                )
                labelled = {row["id"] for row in found.rows}
                missing_labels = [iid for iid in ids if iid not in labelled]
            await self._write(
                f"UNWIND $rows AS row MERGE (n {{id: row.id}}) SET n:{label}, {_sets('n', batch[0], ('id',))}",
                {"rows": batch},
                ids,
                needs or (),
                marks,
                after_all=after_all,
            )
            if missing_labels:
                await self._write(
                    f"UNWIND $rows AS row MATCH (n:{label} {{id: row.id}}) SET n:{quote_label(extra_label)}",
                    {"rows": [{"id": iid} for iid in missing_labels]},
                    missing_labels,
                    missing_labels,
                    marks,
                    after_all=after_all,
                )
            if (queue := self._queue()) is not None:
                queue.pending_nodes.update((name, i) for name in labels for i in ids)

    async def entities_matching(self, ns: str, keys: Iterable[str]) -> list[dict]:
        """Read the entities sharing a match key with some keys, through the key index instead of a scan.

        A key row whose entity is gone or no longer has that key, after an alias or external id was removed, is
        deleted on the way, so the index never grows stale.

        @param ns (str): namespace.
        @param keys (Iterable[str]): the match keys, as resolution.lookup_keys derives them.
        @return (list[dict]): the matching entities' properties.
        """
        wanted = {_sk(ns, k): k for k in keys}
        hits: list[tuple[int, str, int]] = []
        for batch in _batches(sorted(wanted), _PROP_IN_BATCH):
            res = await self._run(
                f"MATCH (k:{_KEY}) WHERE k.key IN $keys RETURN k.id AS id, k.key AS key, k.eid AS eid", {"keys": batch}
            )
            hits += [(r["id"], wanted[r["key"]], r["eid"]) for r in res.rows]
        found: dict[int, dict] = {}
        for batch in _batches(sorted({eid for _, _, eid in hits}), _SEEK_BATCH):
            res = await self._run(
                f"{_seek('n', L_ENTITY, 'iids')} WHERE {_same('n', 'ns', 'ns')} "
                "RETURN n.id AS iid, n.doc AS doc, n.sid AS stored_id, n.ns AS stored_ns",
                {"iids": batch, "ns": ns},
            )
            found.update((r["iid"], parse_doc(r)) for r in res.rows if r["doc"] is not None)
        stale = sorted(rid for rid, key, eid in hits if eid not in found or key not in _keys_of(found[eid]))
        for batch in _batches(stale, _SEEK_BATCH):
            await self._write(_DELETE_BY_ID, {"rows": [{"id": rid} for rid in batch]}, batch)
        return list(found.values())

    async def _drop_keys(self, label: str, iids: list[int], *, ns: str | None = None) -> None:
        """Delete the key index rows of deleted entities, so the index only holds stored entities' keys.

        @param label (str): the label of the deleted nodes; only entities have key rows.
        @param iids (list[int]): the deleted nodes' surrogate ids.
        @param ns (str | None): the namespace the delete is scoped to, when the caller knows it.
        @return (None): nothing.
        """
        if label != L_ENTITY:
            return
        where = f"k.eid IN $iids AND {_same('k', 'ns', 'ns')}" if ns is not None else "k.eid IN $iids"
        params: dict[str, Any] = {"ns": ns} if ns is not None else {}
        for batch in _batches(list(dict.fromkeys(iids)), _PROP_IN_BATCH):
            await self._run(f"MATCH (k:{_KEY}) WHERE {where} DETACH DELETE k", {**params, "iids": batch})

    async def remove_node_label(self, ns: str, label: str, id: str, drop_label: str) -> None:
        quoted = quote_label(drop_label)
        if _engine_label(drop_label) is None:
            return
        await self._run(f"MATCH (n:{label} {{id: $iid}}) REMOVE n:{quoted}", {"iid": _sk(ns, id)})

    async def _chunked(self, query: str, params: dict, key: str, reads: list[int] | None = None) -> list[dict]:
        """Run a read per chunk of a list parameter, concurrently, since HydraDB probes one list's values in turn.

        @param query (str): the read.
        @param params (dict): its parameters.
        @param key (str): the list parameter to split.
        @param reads (list[int] | None): the only ids the read reads, or None for any.
        @return (list[dict]): the rows of every chunk, chunk by chunk.
        """
        chunks = [{**params, key: chunk} for chunk in _batches(params[key], _SEEK_CHUNK)]
        rows: list[dict] = []
        for wave in _batches(chunks, _PARALLEL):
            for res in await asyncio.gather(*(self._run(query, chunk, reads=reads) for chunk in wave)):
                rows += res.rows
        return rows

    async def _ordered(
        self, query: str, params: dict, split: str | None, columns: tuple[str, ...], reads: list[int] | None = None
    ) -> list[dict]:
        """Run an ordered, paged read, split into concurrent chunks of a long list parameter merged back in order.

        A row two chunks both return, such as a node whose value equals both 1 and 1.0, is kept once.

        @param query (str): the read, ending in ORDER BY the columns, SKIP $skip and LIMIT $limit.
        @param params (dict): its parameters.
        @param split (str | None): the list parameter to split, or None to run it whole.
        @param columns (tuple[str, ...]): the columns it orders by, which order its rows fully.
        @param reads (list[int] | None): the only ids the read reads, or None for any.
        @return (list[dict]): the page's rows, in order.
        """
        if split is None or len(params[split]) <= _SEEK_CHUNK:
            return (await self._run(query, params, reads=reads)).rows
        skip, limit = params["skip"], params["limit"]
        rows = await self._chunked(query, {**params, "skip": 0, "limit": skip + limit}, split, reads)
        unique = {tuple(row[c] for c in columns): row for row in rows}
        return _in_order(list(unique.values()), columns)[skip : skip + limit]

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
        if any_of:
            any_of = {key: list(values) for key, values in any_of.items()}
            if any(not values for values in any_of.values()):
                return []
        if order_by == "id" and not equals and not any_of:
            key = _sort_key(ns, label)
            params: dict[str, Any] = {"skip": skip, "limit": limit}
            where = [f"n.`{key}` STARTS WITH ''"]
            where_after(f"n.`{key}`", id_gt, where, params)
            res = await self._run(
                f"MATCH (n:{label}) WHERE {' AND '.join(where)} "
                f"RETURN n.doc AS doc, n.sid AS stored_id, n.ns AS stored_ns"
                f" ORDER BY n.`{key}` SKIP $skip LIMIT $limit",
                params,
                reads=[_label_key(label)],
            )
            return docs(res.rows)
        params = {"ns": ns, "label": label, "skip": skip, "limit": limit}
        ids = (any_of or {}).get("id")
        if ids is not None:
            pattern = None
            where = [_same("n", "label", "label"), _same("n", "ns", "ns")]
            params["iids"] = list(dict.fromkeys(_sk(ns, i) for i in ids))
            for i, (key, value) in enumerate(sorted((equals or {}).items())):
                where.append(_same("n", key, f"eq{i}"))
                params[f"eq{i}"] = value
        else:
            pattern = _keyed("n", label, equals, params)
            where = [_same("n", "ns", "ns")]
        lists = {
            f"in{i}": (key, _unique_values(values))
            for i, (key, values) in enumerate(sorted((any_of or {}).items()))
            if key != "id"
        }
        seeks = [name for name, (_, unique) in lists.items() if _prop_in_cost(unique) <= _PROP_IN_KEYS]
        if not seeks and ids is None and order_by == "id":
            seeks = list(lists)[:1]
        for name, (key, unique) in lists.items():
            pred = f"n.`{require_identifier(key)}` IN ${name}"
            where.append(pred if name in seeks else f"NOT (NOT {pred})")
            params[name] = unique
        split = seeks[0] if seeks and order_by == "id" else None
        where_after("n.sid", id_gt, where, params)
        ob = "sid" if order_by == "id" else require_identifier(order_by, "order_by")
        match = _seek("n", None, "iids") if pattern is None else f"MATCH ({pattern})"
        query = (
            f"{match} WHERE {' AND '.join(where)} "
            f"RETURN n.doc AS doc, n.sid AS stored_id, n.ns AS stored_ns, n.`{ob}` AS __ob"
            f" ORDER BY __ob SKIP $skip LIMIT $limit"
        )
        return docs(await self._ordered(query, params, split, ("__ob",), params.get("iids", [_label_key(label)])))

    async def count_nodes_in_ns(self, ns: str, label: str) -> int:
        """Count nodes of one label in a namespace.

        @param ns (str): namespace to read.
        @param label (str): node label.
        @return (int): node count.
        """
        res = await self._run(
            f"MATCH (n:{label}) WHERE n.ns = $ns RETURN count(*) AS c", {"ns": ns}, reads=[_label_key(label)]
        )
        return res.rows[0]["c"]

    async def count_edge_versions_in_ns(self, ns: str) -> dict[tuple[str, str, bool], int]:
        """Group one namespace's edges by endpoint labels and current status.

        @param ns (str): namespace to read.
        @return (dict): counts keyed by source label, target label and whether the version is current.
        """
        res = await self._run(
            f"MATCH (a)-[r:{_EDGE} {{ns: $ns}}]->() WHERE a.ns = $ns "
            "RETURN r.fl AS fl, r.tl AS tl, r.is_current AS active, count(*) AS n",
            {"ns": ns},
        )
        counts: dict[tuple[str, str, bool], int] = {}
        for row in res.rows:
            key = (row["fl"], row["tl"], row["active"] is True)
            counts[key] = counts.get(key, 0) + row["n"]
        return counts

    async def count_nodes_by_ns(self, label: str) -> dict[str, int]:
        """Count the nodes of a label in each namespace with one grouped count.

        @param label (str): node label.
        @return (dict[str, int]): the count per namespace, for namespaces holding any.
        """
        res = await self._run(f"MATCH (n:{label}) RETURN n.ns AS ns, count(*) AS c", reads=[_label_key(label)])
        return {r["ns"]: r["c"] for r in res.rows if r["ns"] is not None}

    async def count_edges_by_ns(self, from_label: str, to_label: str, *, current_only: bool = False) -> dict[str, int]:
        """Count the edges between two node labels in each namespace, walking the edge id index a page at a time.

        @param from_label (str): source node label.
        @param to_label (str): destination node label.
        @param current_only (bool): count only current versions.
        @return (dict[str, int]): the count per namespace, for namespaces holding any.
        """
        counts: dict[str, int] = {}
        after = -1
        while True:
            res = await self._run(
                f"MATCH ()-[r:{_EDGE}]->() WHERE r.id > $after RETURN r.id AS iid, r.ns AS ns, r.fl AS fl, r.tl AS tl, "
                "r.is_current AS active ORDER BY r.id LIMIT $limit",
                {"after": after, "limit": _COUNT_PAGE},
            )
            for row in res.rows:
                if row["ns"] is None or (row["fl"], row["tl"]) != (from_label, to_label):
                    continue
                if not current_only or row["active"] is True:
                    counts[row["ns"]] = counts.get(row["ns"], 0) + 1
            if len(res.rows) < _COUNT_PAGE:
                return counts
            after = res.rows[-1]["iid"]

    async def delete_node(self, ns: str, label: str, id: str) -> None:
        await self._run(f"MATCH (n:{label} {{id: $iid}}) DETACH DELETE n", {"iid": _sk(ns, id)})
        await self._drop_keys(label, [_sk(ns, id)])

    async def delete_nodes(self, ns: str, label: str, ids: list[str]) -> None:
        for batch in _batches(list(dict.fromkeys(ids)), _DELETE_BATCH):
            iids = [_sk(ns, i) for i in batch]
            keys = []
            need_drop = False
            if label == L_ENTITY:
                if len(iids) <= _PROP_IN_BATCH:
                    found = await self._run(
                        f"MATCH (k:{_KEY}) WHERE k.eid IN $iids AND {_same('k', 'ns', 'ns')} "
                        "RETURN k.id AS id LIMIT $limit",
                        {"iids": iids, "ns": ns, "limit": _DELETE_BATCH},
                    )
                    keys = [row["id"] for row in found.rows]
                    need_drop = len(keys) == _DELETE_BATCH
                else:
                    need_drop = True
            for doomed in _batches([*iids, *keys], _DELETE_BATCH):
                await self._run(_DELETE_BY_ID, {"rows": [{"id": iid} for iid in doomed]})
            if need_drop:
                await self._drop_keys(label, iids, ns=ns)

    async def delete_namespace_nodes(self, ns: str, labels: tuple[str, ...]) -> dict[str, int]:
        """Delete namespace nodes and entity keys in bounded batches.

        @param ns (str): namespace to drop.
        @param labels (tuple[str, ...]): physical labels in deletion order.
        @return (dict[str, int]): counts attributed to the first matching label.
        """
        counts = dict.fromkeys(labels, 0)
        pending = (*labels, _KEY)
        full_page = False
        ids: dict[int, None] = {}
        while pending:
            group = pending[:1] if full_page else pending[:_DROP_LABEL_BATCH]
            query = " UNION ALL ".join(
                f"MATCH (n:{require_identifier(label)}) WHERE {_same('n', 'ns', 'ns')} "
                f"RETURN n.id AS iid, '{label}' AS kind LIMIT $limit"
                for label in group
            )
            result = await self._run(query, {"ns": ns, "limit": _DELETE_BATCH})
            pages: dict[str, list[int]] = {label: [] for label in group}
            for row in result.rows:
                if type(row["iid"]) is not int:
                    raise StoreError(f"Invalid HydraDB node id in namespace {ns!r}")
                pages[row["kind"]].append(row["iid"])
            for label, page in pages.items():
                before = len(ids)
                ids.update(dict.fromkeys(page))
                if label != _KEY:
                    counts[label] += len(ids) - before
                full_page = len(page) == _DELETE_BATCH
                if full_page:
                    break
                pending = pending[1:]
            if full_page or len(ids) >= _DELETE_BATCH or not pending:
                for batch in _batches(list(ids), _DELETE_BATCH):
                    await self._run(_DELETE_BY_ID, {"rows": [{"id": iid} for iid in batch]})
                ids.clear()
        return counts

    async def delete_nodes_by(self, ns: str, label: str, *, equals: dict) -> int:
        params: dict[str, Any] = {"ns": ns, "batch": _DELETE_BATCH}
        pattern = _keyed("n", label, equals, params)
        where = _same("n", "ns", "ns")
        deleted = 0
        while True:
            res = await self._run(f"MATCH ({pattern}) WHERE {where} RETURN n.id AS iid LIMIT $batch", params)
            ids = [r["iid"] for r in res.rows]
            if ids:
                await self._run(_DELETE_BY_ID, {"rows": [{"id": iid} for iid in ids]})
                await self._drop_keys(label, ids)
            deleted += len(ids)
            if len(ids) < _DELETE_BATCH:
                return deleted

    async def create_edge(
        self, ns: str, type: str, from_label: str, from_id: str, to_label: str, to_id: str, props: dict
    ) -> bool:
        queue = self._queue()
        pending = queue.pending_nodes if queue is not None else set()
        ends = {
            k: iid
            for k, label, iid in (("f", from_label, _sk(ns, from_id)), ("t", to_label, _sk(ns, to_id)))
            if (label, iid) not in pending
        }
        if ends:
            nodes = {"f": f"(a:{from_label} {{id: $f}})", "t": f"(b:{to_label} {{id: $t}})"}
            found = await self._run(
                f"MATCH {', '.join(nodes[k] for k in ends)} RETURN {'a' if 'f' in ends else 'b'}.sid AS sid",
                ends,
                reads=ends.values(),
            )
            if not found.rows:
                return False
        await self.create_edges(ns, from_label, to_label, [(type, from_id, to_id, props)])
        return True

    async def create_edges(
        self, ns: str, from_label: str, to_label: str, rows: list[tuple[str, str, str, dict]]
    ) -> None:
        out = []
        cleared: dict[tuple[str, ...], list[dict]] = {}
        for type, from_id, to_id, props in rows:
            require_keys(props)
            row = _edge_write_row(ns, type, from_label, from_id, to_label, to_id, props)
            _guard_sizes(row)
            out.append(row)
            if keys := _unset(props):
                entry: dict[str, Any] = {"f": row["f"], "t": row["t"], "id": row["id"]}
                if "sid" in row:
                    entry["sid"] = row["sid"]
                if "revision" in row:
                    entry["revision"] = row["revision"]
                cleared.setdefault(keys, []).append(entry)
        for keys, ends in cleared.items():
            await self._clear_unset_edge_keys(ns, from_label, to_label, keys, ends)
        retiring = [r for r in out if r.get("is_current") is False]
        for batch in [*_by_columns(retiring), *_by_columns([r for r in out if r.get("is_current") is not False])]:
            await self._write(
                f"UNWIND $rows AS row MATCH (a:{from_label} {{id: row.f}}), (b:{to_label} {{id: row.t}}) "
                f"MERGE (a)-[r:{_EDGE} {{id: row.id}}]->(b) SET {_sets('r', batch[0], ('f', 't', 'id'))}",
                {"rows": batch},
                [*(r["id"] for r in batch), *(_sid_key(ns, r["sid"]) for r in batch if "sid" in r)],
                [i for r in batch for i in (r["f"], r["t"])],
                after_all=(retires := any(r.get("is_current") is False and r.get("invalidated_by") for r in batch)),
                retires=retires,
                current=any(r.get("is_current") is True for r in batch),
            )

    async def _clear_unset_edge_keys(
        self, ns: str, from_label: str, to_label: str, keys: tuple[str, ...], ends: list[dict[str, Any]]
    ) -> None:
        """Probe for stored copies of the edges about to lose properties, then remove those columns, batched like MERGE.

        @param ns (str): namespace.
        @param from_label (str): source node label.
        @param to_label (str): destination node label.
        @param keys (tuple[str, ...]): the properties being unset.
        @param ends (list[dict[str, Any]]): the f, t, id, sid, and revision (when known) of each edge being written.
        @return (None): nothing.
        """
        have = " OR ".join(f"r.`{require_identifier(k)}` IS NOT NULL" for k in keys)
        remove = _removes("r", keys)
        for batch in _by_columns(ends):
            ids = [row["id"] for row in batch]
            sources = list(dict.fromkeys(row["f"] for row in batch))
            params: dict[str, Any] = {"sources": sources, "ns": ns}
            reads: list[int] = [*ids, *sources]
            scoped = _same("r", "ns", "ns")
            if "sid" in batch[0]:
                sids = list(dict.fromkeys(row["sid"] for row in batch))
                scoped += " AND NOT (NOT r.sid IN $sids)"
                params["sids"] = sids
                reads.extend(_sid_key(ns, sid) for sid in sids)
            if "revision" in batch[0]:
                revs = list(dict.fromkeys(row["revision"] for row in batch))
                scoped += " AND NOT (NOT r.revision IN $revs)"
                params["revs"] = revs
            found = await self._run(
                f"{_seek('a', from_label, 'sources')}-[r:{_EDGE}]->() WHERE {scoped} "
                f"AND ({have}) RETURN r.fa AS fa, r.etype AS etype, r.tb AS tb, r.sid AS sid, r.revision AS revision",
                params,
                reads=reads,
            )
            hits = {_edge_id(ns, r["fa"], r["etype"], r["tb"], r.get("sid"), r.get("revision")) for r in found.rows}
            remove_rows = [{"f": row["f"], "t": row["t"], "id": row["id"]} for row in batch if row["id"] in hits]
            if not remove_rows:
                continue
            await self._run(
                f"UNWIND $rows AS row MATCH (a:{from_label} {{id: row.f}})-[r:{_EDGE} {{id: row.id}}]->"
                f"(b:{to_label} {{id: row.t}}) REMOVE {remove}",
                {"rows": remove_rows},
            )

    async def get_current_edge(self, ns: str, id: str) -> dict | None:
        res = await self._run(
            f"{_BY_SID} AND NOT r.is_current <> true RETURN r.doc AS doc, r.sid AS stored_id, r.ns AS stored_ns"
            f", r.fa AS fa, r.tb AS tb, r.etype AS et",
            {"ns": ns, "sid": id},
            reads=[_sid_key(ns, id)],
        )
        return edge_row(res.rows[0]) if res.rows else None

    async def list_edge_versions(self, ns: str, id: str) -> list[dict]:
        res = await self._run(
            f"{_BY_SID} RETURN r.doc AS doc, r.sid AS stored_id, r.ns AS stored_ns"
            f", r.fa AS fa, r.tb AS tb, r.etype AS et, "
            "r.revision AS rev ORDER BY rev",
            {"ns": ns, "sid": id},
            reads=[_sid_key(ns, id)],
        )
        return [edge_row(r) for r in res.rows]

    async def edge_versions(
        self, ns: str, from_label: str | None, to_label: str | None, ids: list[str]
    ) -> list[dict] | None:
        """Read every version after seeking source vertices by a bounded set of edge ids.

        @param ns (str): namespace.
        @param from_label (str | None): the source node label the edges must have, or None for any.
        @param to_label (str | None): the destination node label the edges must have, or None for any.
        @param ids (list[str]): the edge ids.
        @return (list[dict] | None): the edge rows, grouped by id in the order given, or None for too many ids.
        """
        if len(ids) > _SEEK_BATCH:
            return None
        if not ids:
            return []
        labels = {k: v for k, v in (("fl", from_label), ("tl", to_label)) if v is not None}
        where = "".join(f" AND {_same('r', k, k)}" for k in labels)
        rows = await self._chunked(
            f"MATCH ()-[r:{_EDGE}]->() WHERE r.sid IN $sids AND {_same('r', 'ns', 'ns')}{where} "
            "RETURN r.sid AS sid, r.doc AS doc, r.sid AS stored_id, r.ns AS stored_ns"
            ", r.fa AS fa, r.tb AS tb, r.etype AS et",
            {"ns": ns, "sids": list(dict.fromkeys(ids)), **labels},
            "sids",
            [_sid_key(ns, sid) for sid in ids],
        )
        by_id: dict[str, list[dict]] = {}
        for row in rows:
            by_id.setdefault(row["sid"], []).append(edge_row(row))
        return [edge for sid in ids for edge in by_id.get(sid, ())]

    async def update_current_edge(self, ns: str, id: str, props: dict) -> None:
        require_keys(props)
        merged = await merged_current_edge(self, ns, id, props)
        if merged is None:
            return
        sets = ["r.doc = $doc"]
        params: dict[str, Any] = {"ns": ns, "sid": id, "doc": _doc(merged)}
        for k, v in _scalars(merged).items():
            sets.append(f"r.`{require_identifier(k)}` = $s_{k}")
            params[f"s_{k}"] = v
        _guard_sizes(params)
        params["rows"] = [{"sid": params.pop("sid")}]
        keys = _unset(merged)
        remove = f" REMOVE {_removes('r', keys)}" if keys else ""
        await self._run(
            f"{_SET_BY_SID} AND r.is_current = true{remove} SET {', '.join(sets)}",
            params,
        )

    async def count_edges(self, ns: str, id: str) -> int:
        res = await self._run(f"{_BY_SID} RETURN count(*) AS n", {"ns": ns, "sid": id})
        return count_of(res.rows)

    async def delete_edges(self, ns: str, id: str, revisions: list[int] | None = None) -> int:
        """Delete every version of an edge by id, or only some revisions.

        @param ns (str): namespace.
        @param id (str): edge id.
        @param revisions (list[int] | None): the revisions to delete, or None for every version.
        @return (int): the number deleted.
        """
        params: dict[str, Any] = {"ns": ns, "sid": id}
        only = ""
        if revisions is not None:
            only = " AND r.revision IN $revs"
            params["revs"] = [int(r) for r in revisions]
        res = await self._run(f"{_BY_SID}{only} DELETE r RETURN count(r) AS n", params)
        return count_of(res.rows)

    async def delete_edges_from(self, ns: str, ids: list[str], sources: list[str]) -> int:
        """Delete every version of many edges in one statement, seeking them from their source vertices.

        @param ns (str): namespace.
        @param ids (list[str]): the edge ids.
        @param sources (list[str]): the source node ids of every version of those edges.
        @return (int): the number deleted.
        """
        if not ids or not sources:
            return 0
        res = await self._run(
            f"MATCH (a)-[r:{_EDGE}]->() WHERE a.id IN $sources AND {_same('r', 'ns', 'ns')} "
            "AND NOT (NOT r.sid IN $sids) DELETE r RETURN count(r) AS n",
            {"ns": ns, "sids": ids, "sources": [_sk(ns, s) for s in dict.fromkeys(sources)]},
        )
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
        if (from_in is not None and not from_in) or (to_in is not None and not to_in):
            return []
        unanchored = from_id is None and to_id is None and from_in is None and to_in is None
        if unanchored and order_by == "id" and not equals and await self._all_keyed(ns, from_label):
            return await self._walk_edges(ns, from_label, to_label, type, current_only, skip, limit, id_gt)
        params: dict[str, Any] = {"ns": ns, "skip": skip, "limit": limit}
        apat = f"a:{from_label}"
        bpat = f"b:{to_label}" if to_label else "b"
        where = []
        unwind = ""
        split = None
        if from_id is not None:
            apat += " {id: $fiid}"
            params["fiid"] = _sk(ns, from_id)
        if to_id is not None:
            bpat += " {id: $tiid}"
            params["tiid"] = _sk(ns, to_id)
        if from_in is not None:
            params["fiids_in"] = list(dict.fromkeys(_sk(ns, i) for i in from_in))
            if from_id is None:
                unwind, apat, split = "UNWIND $fiids_in AS __a ", apat + " {id: __a}", "fiids_in"
            else:
                where.append("a.id IN $fiids_in")
        if to_in is not None:
            params["tiids_in"] = list(dict.fromkeys(_sk(ns, i) for i in to_in))
            if to_id is None and from_id is None and from_in is None:
                unwind, bpat, split = "UNWIND $tiids_in AS __b ", bpat + " {id: __b}", "tiids_in"
            else:
                where.append("b.id IN $tiids_in")
        from_anchored = from_id is not None or from_in is not None
        to_anchored = to_id is not None or to_in is not None
        filters = {"ns": ns, **({"etype": type} if type is not None else {}), **dict(sorted((equals or {}).items()))}
        if from_anchored and not to_anchored:
            bpat = ""
            if to_label:
                filters["tl"] = to_label
        elif to_anchored and not from_anchored:
            apat = ""
            filters["fl"] = from_label
        elif not from_anchored and not to_anchored:
            apat += " {ns: $ns}"
        for i, (key, value) in enumerate(filters.items()):
            where.append(_same("r", key, f"eq{i}"))
            params[f"eq{i}"] = value
        if current_only:
            where.append("NOT r.is_current <> true")
        if id_gt is not None:
            where.append("NOT r.sid <= $id_gt")
            params["id_gt"] = id_gt
        ob = "sid" if order_by == "id" else require_identifier(order_by, "order_by")
        tie_break, order = (", r.revision AS __rev", "__ob, __rev") if order_by == "id" else ("", "__ob")
        if not from_anchored and not to_anchored:
            seek = _edge_seek(from_label, type, equals)
            if seek is not None:
                key, value = seek
                seeds = await self._run(
                    f"MATCH (a)-[r:{_EDGE} {{`{require_identifier(key)}`: $seek}}]->() "
                    f"WHERE {_same('r', 'ns', 'ns')} RETURN a.id AS source LIMIT $seek_limit",
                    {"ns": ns, "seek": value, "seek_limit": _SEEK_BATCH + 1},
                )
                if len(seeds.rows) <= _SEEK_BATCH:
                    sources = list(dict.fromkeys(row["source"] for row in seeds.rows))
                    if not sources:
                        return []
                    unwind, apat, split = "UNWIND $sources AS __a ", f"a:{from_label} {{id: __a}}", "sources"
                    params["sources"] = sources
        edge = f"({apat})-[r:{_EDGE}]->({bpat})"
        if to_anchored and not from_anchored:
            edge = f"({bpat})<-[r:{_EDGE}]-({apat})"
        query = (
            f"{unwind}MATCH {edge} WHERE {' AND '.join(where)} "
            f"RETURN r.doc AS doc, r.sid AS stored_id, r.ns AS stored_ns"
            f", r.fa AS fa, r.tb AS tb, r.etype AS et, r.`{ob}` AS __ob{tie_break} "
            f"ORDER BY {order}, fa, tb, et SKIP $skip LIMIT $limit"
        )
        split = split if order_by == "id" else None
        return [edge_row(r) for r in await self._ordered(query, params, split, ("__ob", "__rev", "fa", "tb", "et"))]

    async def _all_keyed(self, ns: str, from_label: str) -> bool:
        """Whether every edge from one source label in a namespace has its sort key, so a list may walk it.

        One read of the namespace's edges answers it for every known source label at once.

        @param ns (str): namespace.
        @param from_label (str): the source node label.
        @return (bool): False when an edge written before the key existed is stored there.
        """
        if (ns, from_label) not in self._keyed:
            labels = sorted({*LABELS, from_label})
            params: dict[str, Any] = {"ns": ns}
            lacking = []
            for i, label in enumerate(labels):
                lacking.append(f"(r.fl = $l{i} AND r.`{_edge_sort_key(ns, label)}` IS NULL)")
                params[f"l{i}"] = label
            res = await self._run(
                f"MATCH ()-[r:{_EDGE} {{ns: $ns}}]->() WHERE {' OR '.join(lacking)} RETURN DISTINCT r.fl AS fl", params
            )
            legacy = {row["fl"] for row in res.rows}
            self._keyed.update(((ns, label), label not in legacy) for label in labels)
        return self._keyed[(ns, from_label)]

    async def _walk_edges(
        self,
        ns: str,
        from_label: str,
        to_label: str | None,
        type: str | None,
        current_only: bool,
        skip: int,
        limit: int,
        id_gt: str | None,
    ) -> list[dict]:
        """Page a namespace's edges from one source label in id order by walking their sort key's index.

        @param ns (str): namespace.
        @param from_label (str): the source node label.
        @param to_label (str | None): the destination node label, or None for any.
        @param type (str | None): the edge type, or None for any.
        @param current_only (bool): keep only current versions.
        @param skip (int): rows to skip.
        @param limit (int): most rows to return.
        @param id_gt (str | None): the id to resume after, or None.
        @return (list[dict]): the edge rows.
        """
        key = _edge_sort_key(ns, from_label)
        params: dict[str, Any] = {"skip": skip, "limit": limit}
        where = [f"r.`{key}` STARTS WITH ''"]
        if id_gt is not None:
            where = [f"r.`{key}` > $id_gt", "NOT r.sid <= $id_gt"]
            params["id_gt"] = id_gt
        for name, value in (("tl", to_label), ("etype", type)):
            if value is not None:
                where.append(_same("r", name, name))
                params[name] = value
        if current_only:
            where.append("NOT r.is_current <> true")
        res = await self._run(
            f"MATCH ()-[r:{_EDGE}]->() WHERE {' AND '.join(where)} "
            "RETURN r.doc AS doc, r.sid AS stored_id, r.ns AS stored_ns, r.fa AS fa, r.tb AS tb, r.etype AS et "
            f"ORDER BY r.`{key}` SKIP $skip LIMIT $limit",
            params,
        )
        return [edge_row(r) for r in res.rows]

    async def read_plan(self, ns: str, plan: StorePlan) -> tuple[str, dict[str, Any], list[dict]]:
        """Run a query plan. @param plan (StorePlan): it. @return (tuple[str, dict, list]): query, parameters, rows."""
        head, scope = f"(a:{L_ENTITY})", _same("a", "ns", "ns")
        if plan.relation:
            head = f"(a:{L_ENTITY} {{ns: $ns}})-[r:{_EDGE}]->(b:{L_ENTITY})"
            scope = f"{_same('r', 'ns', 'ns')} AND NOT r.is_current <> true"
        where, items, tail, params = render_plan(plan, scope, _plan_column, _PLAN_OPS)
        query, params = f"MATCH {head} WHERE {where} RETURN {items} {tail}", {"ns": ns, **params}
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
        ob = "" if order_by is None else f", c.`{require_identifier(order_by, 'order_by')}` AS __ob"
        order = "" if order_by is None else " ORDER BY __ob"
        res = await self._run(
            f"MATCH (p:{parent_label} {{id: $iid}})-[r:{_EDGE}]->(c:{child_label}) "
            f"WHERE {_same('r', 'ns', 'ns')} AND {_same('r', 'etype', 'et')} "
            f"RETURN c.doc AS doc, c.sid AS stored_id, c.ns AS stored_ns{ob}{order}",
            {"iid": _sk(ns, parent_id), "ns": ns, "et": edge_type},
        )
        return docs(res.rows)

    async def children_of(
        self, ns: str, parent_label: str, parent_ids: list[str], edge_type: str, child_label: str
    ) -> dict[str, list[dict]]:
        """Read the child nodes of many parents along one edge type, a batch of parents per read.

        @param ns (str): namespace.
        @param parent_label (str): the parents' label.
        @param parent_ids (list[str]): the parent ids.
        @param edge_type (str): the edge type from parent to child.
        @param child_label (str): the children's label.
        @return (dict[str, list[dict]]): each parent's children's properties, by parent id, for parents with any.
        """
        out: dict[str, list[dict]] = {}
        for batch in _batches(parent_ids, _SEEK_BATCH):
            res = await self._run(
                f"{_seek('p', parent_label, 'iids')}-[r:{_EDGE}]->(c:{child_label}) "
                f"WHERE {_same('r', 'ns', 'ns')} AND {_same('r', 'etype', 'et')} "
                f"RETURN p.sid AS parent, c.doc AS doc, c.sid AS stored_id, c.ns AS stored_ns",
                {"iids": list(dict.fromkeys(_sk(ns, i) for i in batch)), "ns": ns, "et": edge_type},
            )
            for row in res.rows:
                if row["doc"] is not None:
                    out.setdefault(row["parent"], []).append(parse_doc(row))
        return out

    async def delete_edges_touching_by_type(self, ns: str, label: str, id: str, type: str) -> None:
        await self._run(
            f"MATCH (t:{label} {{id: $iid}})-[r:{_EDGE}]-(o) "
            f"WHERE {_same('r', 'ns', 'ns')} AND {_same('r', 'etype', 'et')} DELETE r",
            {"iid": _sk(ns, id), "ns": ns, "et": type},
        )
