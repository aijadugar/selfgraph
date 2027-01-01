from __future__ import annotations

import asyncio
import errno
import importlib.util
import inspect
import json
import logging
import os
import re
import sys
import threading
import time
import traceback
import weakref
from collections import OrderedDict
from collections.abc import AsyncIterator, Callable, Iterable, Mapping
from concurrent.futures import Future
from contextlib import asynccontextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from dataclasses import field as dataclass_field
from decimal import InvalidOperation
from types import ModuleType
from typing import TYPE_CHECKING, Any, TypeVar, cast

from .._cypher_guard import cypher_rows_error, cypher_timeout_error, referenced_params, timeout_ms
from .._execution import _ACTIVE
from .._ops import _PAGE, _batches
from .._serde import L_ENTITY, L_WRITE_GENERATION
from ..errors import (
    SelfGraphError,
    StoreError,
    ValidationError,
    error_reason,
    escape_controls,
    install_command,
    mask_uri,
    split_scheme,
)
from ..ids import quote_label, require_identifier
from ..models import CypherResult, JsonValue, check_options
from ..protocols import StorePlan
from ._cypher import (
    AutoCommitStore,
    QueueLock,
    check_busy_timeout,
    count_of,
    counts_by_ns,
    entity_keys,
    require_keys,
    where_after,
    write_batches,
)
from ._docrows import docs, edge_row, first_doc, merged_current_edge, parse_doc
from ._kuzu_values import UNREADABLE_DECIMAL, normalize
from ._plans import render_plan

if TYPE_CHECKING:
    import kuzu

    from .ladybug import _ReadOnlyFile


__all__ = ["KuzuStore"]

_log = logging.getLogger(__name__)
_T = TypeVar("_T")


_SCHEMA = (
    "CREATE NODE TABLE IF NOT EXISTS N(pk STRING, id STRING, ns STRING, label STRING, doc STRING, PRIMARY KEY(pk))",
    "CREATE REL TABLE IF NOT EXISTS R(FROM N TO N, sid STRING, ns STRING, etype STRING, "
    "is_current BOOLEAN, revision INT64, doc STRING)",
    "CREATE NODE TABLE IF NOT EXISTS K(pk STRING, ns STRING, key STRING, eid STRING, PRIMARY KEY(pk))",
    "CREATE NODE TABLE IF NOT EXISTS E(pk STRING, src STRING, PRIMARY KEY(pk))",
    "CREATE NODE TABLE IF NOT EXISTS WriteGeneration(pk STRING, id STRING, ns STRING, label STRING, token UUID, "
    "PRIMARY KEY(pk))",
)
_EDGE_KEYS_DONE = ""
_BACKFILL_EDGE_KEYS = (
    "MATCH (a:N)-[r:R]->(:N) WHERE r.sid IS NOT NULL AND r.ns IS NOT NULL "
    "WITH DISTINCT concat(r.ns, $sep, r.sid) AS k, a.pk AS src MERGE (e:E {pk: k}) ON CREATE SET e.src = src"
)
_MOVE_TOKENS = (
    "MATCH (n:N) WHERE n.label = $label MERGE (w:WriteGeneration {pk: n.pk}) "
    "ON CREATE SET w.id = n.id, w.ns = n.ns, w.label = n.label SET w.token = gen_random_uuid() DELETE n"
)
_TOKEN_DOC = (
    """concat('{"id": "', n.id, '", "token": "', regexp_replace(CAST(n.token AS STRING), '-', '', 'g'), '"}')"""
)
_SEEK_BATCH = 256
_HELD_BYTES = 64 * 1024**2
_HELD_ROWS = 4096
_DATABASES: dict[object, Any] = {}
_DATABASE_OPTIONS: dict[object, dict[str, Any]] = {}
_HOLDS: dict[object, Any] = {}
_SAVERS: dict[object, _Saver] = {}


@dataclass
class _Cache:
    lock: threading.Lock = dataclass_field(default_factory=threading.Lock)


_CACHE = _Cache()
_LIVE: weakref.WeakSet[KuzuStore] = weakref.WeakSet()
_LOCKS: dict[object, QueueLock] = {}
_WRITE_LOCKS: dict[object, QueueLock] = {}
_OPEN_STORES: dict[object, int] = {}
_SCHEMA_GEN: dict[object, int] = {}
_MAX_SKIP = 10_000_000
_RECONNECT_EVERY = 500
_PLAN_CACHE_MAX = 64
_DEFAULT_CHECKPOINT_THRESHOLD = 16 * 1024**2
_CHECKPOINT_POOL_DIVISOR = 512
_REOPEN_WAIT = 5.0
_NOW = "RETURN current_timestamp()"
_CHECKPOINT = re.compile(r"(?i)(?<!\w)CHECKPOINT(?!\w)")
_KEEP_LOG_ON_CLOSE = "CALL force_checkpoint_on_close=false"
_CLOCK_TICK = 0.02
_MULTI_STATEMENT = "{} runs one statement per query; pass one statement, not several joined by ';'"
_NATIVE = {"kuzu": "kuzu._kuzu", "ladybug": "ladybug._lbug"}
_ENGINE_DEFAULTS = {
    "buffer_pool_size": 0,
    "compression": True,
    "read_only": False,
    "max_db_size": 1 << 43,
    "auto_checkpoint": True,
    "checkpoint_threshold": -1,
}


def _non_empty_statements(query: str) -> int:
    """Count the ';'-separated statements in a query, ignoring semicolons inside string literals and comments.

    @param query (str): the raw Cypher query.
    @return (int): the number of statements that hold a non-whitespace token outside literals and comments.
    """
    from .._cypher_guard import blank_lexical_tokens

    return sum(1 for part in blank_lexical_tokens(query).split(";") if part.replace("\x00", "").split())


def _is_checkpoint(query: str) -> bool:
    """Tell whether a raw query runs a checkpoint.

    @param query (str): the raw Cypher query.
    @return (bool): True when CHECKPOINT stands outside literals and comments.
    """
    from .._cypher_guard import blank_lexical_tokens

    return _CHECKPOINT.search(blank_lexical_tokens(query)) is not None


def _require_typed_params(params: Mapping[str, Any] | None, engine: str = "Kuzu") -> None:
    """Reject empty lists and maps in Kuzu parameters, which it cannot give a type.

    @param params (Mapping[str, Any] | None): the query parameters.
    @param engine (str): the engine name for the message, Kuzu or LadybugDB.
    @return (None): nothing; raises ValidationError naming the parameter.
    """
    for name, value in (params or {}).items():
        found = _empty_container(value, name)
        if found is not None:
            kind, path = found
            raise ValidationError(
                f"parameter {path!r} is an empty {kind}, which {engine} cannot type; pass a non-empty {kind}",
                field=name,
            )


def _empty_container(value: object, path: str) -> tuple[str, str] | None:
    """Find the first empty list or map in a parameter value, depth first.

    Map keys are sorted before the walk so both SDKs report the same first empty
    container: Python keeps insertion order while a JS object puts integer-like
    keys first.

    @param value (object): the parameter value or a nested value.
    @param path (str): where the value sits in the parameter.
    @return (tuple[str, str] | None): the kind, "list" or "map", and its path, or None when every container has a value.
    """
    if isinstance(value, list | tuple):
        if not value:
            return "list", path
        for i, item in enumerate(value):
            found = _empty_container(item, f"{path}[{i}]")
            if found is not None:
                return found
    elif isinstance(value, Mapping):
        if not value:
            return "map", path
        for key in sorted(value, key=str):
            item = value[key]
            found = _empty_container(item, f"{path}.{key}")
            if found is not None:
                return found
    return None


_MIN_KUZU = (0, 11, 3)
_VERSION = re.compile(r"([0-9]+)\.([0-9]+)(?:\.([0-9]+))?")
_DENIED = re.compile(r"Cannot open file (.+?): (Permission denied|Read-only file system)")
_DENIED_ERRNO = {"Permission denied": "EACCES", "Read-only file system": "EROFS"}
_WS_RUN = re.compile("[ \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+")


def _locked_error(prefix: str, engine: str) -> StoreError:
    """Build the error for a database file another process holds.

    @param prefix (str): what failed, for the message.
    @param engine (str): the engine name for the message, Kuzu or LadybugDB.
    @return (StoreError): the error to raise, with code store_locked.
    """
    return StoreError(
        f"{prefix}: another process (an MCP server or script) has this {engine} database open; {engine} allows one "
        "process at a time",
        code="store_locked",
    )


def _kuzu_error(
    exc: BaseException, prefix: str, path: str = "", read_only: bool = False, engine: str = "Kuzu"
) -> StoreError:
    """Map a Kuzu error to a StoreError, adding what to do for the lock, file access and mmap failures.

    @param exc (BaseException): the Kuzu exception.
    @param prefix (str): what failed, for the message.
    @param path (str): the database path; a denied file maps to invalid_setting only when it is this path or path.*.
    @param read_only (bool): whether the database is opened read-only, which changes the file access hint.
    @param engine (str): the engine name for the message, Kuzu or LadybugDB.
    @return (StoreError): the error to raise.
    """
    if "Could not set lock on file" in str(exc):
        return _locked_error(prefix, engine)
    if "Cannot execute write operations in a read-only database" in str(exc):
        return StoreError(
            f"{prefix}: this {engine} database is open read-only and refuses writes", code="read_only_store"
        )
    denied = _DENIED.search(str(exc))
    if denied and path and (denied[1] == path or denied[1].startswith(f"{path}.")):
        fix = (
            "make the file readable by this process"
            if read_only
            else "make the file and its directory writable by this process, pass a path it can write, or set "
            "read_only to read an existing database"
        )
        return StoreError(
            f"{prefix}: cannot open file {denied[1]!r} ({_DENIED_ERRNO[denied[2]]}); {fix}",
            code="invalid_setting",
            field="uri",
        )
    message = f"{prefix}: {_WS_RUN.sub(' ', escape_controls(str(exc))).strip()}"
    if "Buffer manager exception: Mmap for size" in str(exc):
        message += (
            f"; too many {engine} databases open in this process or max_db_size too large; pass a smaller max_db_size"
        )
    return StoreError(message)


def _open_database(
    kuzu: ModuleType, path: str, options: dict[str, Any], *, fallback: bool, engine: str = "Kuzu"
) -> kuzu.Database:
    """Open a Kuzu database, read-only when another process holds it and the caller left read_only unset.

    @param kuzu (ModuleType): the loaded kuzu module.
    @param path (str): the database path.
    @param options (dict[str, Any]): the kuzu.Database options; read_only is set to True on a fallback.
    @param fallback (bool): whether a locked database may be opened read-only.
    @param engine (str): the engine name for the message, Kuzu or LadybugDB.
    @return (kuzu.Database): the database; raises StoreError with code store_locked when no open succeeds.
    """
    try:
        return kuzu.Database(path, **options)
    except Exception as exc:  # noqa: BLE001
        error = _kuzu_error(
            exc, f"could not open {engine} database {path!r}", path, bool(options.get("read_only")), engine
        )
        if not fallback or error.code != "store_locked":
            raise error from exc
    options["read_only"] = True
    try:
        return kuzu.Database(path, **options)
    except Exception as exc:  # noqa: BLE001
        raise _kuzu_error(exc, f"could not open {engine} database {path!r}", path, True, engine) from exc


class _Writes(list[tuple[str, dict]]):
    ended = False
    held = False
    nested = 0
    size = 0

    def take(self) -> list[tuple[str, dict]]:
        """Take the queued statements, so what is queued during their commit waits for the next one.

        @return (list[tuple[str, dict]]): the statements and their parameters, in order.
        """
        taken = self[:]
        self.clear()
        self.size = 0
        return taken


def _grouped(writes: list[tuple[str, dict]]) -> list[tuple[str, dict]]:
    """Join the held statements between two that must keep their place: a deletion, an update, or one written alone,
    and a merge of an edge that an earlier merge wrote with is_current null where this one has a value, or the reverse.

    @param writes (list[tuple[str, dict]]): the statements and their parameters, in order.
    @return (list[tuple[str, dict]]): fewer statements that leave the same graph, except for an edge _joined keeps.
    """
    done: list[tuple[str, dict]] = []
    run: list[tuple[str, dict]] = []
    merged: dict[str, bool] = {}
    for query, params in writes:
        alone = query not in _WRITES
        rows = params["rows"] if not alone and _MERGE_EDGES in query else []
        null = bool(rows) and rows[0]["isc"] is None
        if alone or any(merged.get(row["k"], null) != null for row in rows):
            done += _joined(run)
            run, merged = [], {}
        merged.update((row["k"], null) for row in rows)
        (done if alone else run).append((query, params))
    return done + _joined(run)


def _joined(writes: list[tuple[str, dict]]) -> list[tuple[str, dict]]:
    """Join the held statements that differ only in their rows or labels, since every edge statement scans the
    node table once for its endpoints.

    Nodes go first and merged edges last, so an edge finds its endpoints and a merge finds an edge created before it.
    An edge written before its endpoints may so be kept, where a group that holds nothing drops it.
    Rows with nulls in other columns stay apart, so every statement binds one type per column.

    @param writes (list[tuple[str, dict]]): the statements and their parameters, in order.
    @return (list[tuple[str, dict]]): fewer statements that leave the same graph, except for an edge _joined keeps.
    """
    groups: dict[tuple, tuple[str, dict, list[dict]]] = {}
    for query, params in writes:
        shared = {name: value for name, value in params.items() if name != "rows"}
        rows = params["rows"]
        if query.startswith(_EDGE_ROWS):
            query = query.replace("$fl", "row.fl").replace("$tl", "row.tl")
            labels = {"fl": shared.pop("fl"), "tl": shared.pop("tl")}
            rows = [{**row, **labels} for row in rows]
        elif query == _UPSERT_NODES:
            query = query.replace("$label", "row.label")
            label = shared.pop("label")
            rows = [{**row, "label": label} for row in rows]
        key = (query, *(value is None for value in rows[0].values()), *shared.items())
        groups.setdefault(key, (query, shared, []))[2].extend(rows)
    joined = []
    for query, shared, rows in groups.values():
        rank = 0 if "pk" in rows[0] else 2 if _MERGE_EDGES in query else 1
        if not rank:
            rows = list({row["pk"]: row for row in rows}.values())
        joined += [(rank, query, {**shared, "rows": batch}) for batch in _batches(rows, _HELD_ROWS)]
    return [(query, params) for _, query, params in sorted(joined, key=lambda group: group[0])]


class _Saver:
    def __init__(self, path: str, limit: float, reopen: Callable[..., Any]) -> None:
        """Track the write-ahead log of one open Kuzu file, which SelfGraph saves by closing and reopening the database.

        A Kuzu checkpoint inside an open session can leave a stale relation index that crashes the next read.

        @param path (str): the database path.
        @param limit (float): the log size in bytes above which the database is saved.
        @param reopen (Callable[..., Any]): opens the database again, with other options when given.
        @return (None): nothing.
        """
        self.reopen = reopen
        self.writing: set[int] = set()
        self._log = f"{path}.wal"
        self._limit = limit
        self.reset()
        self._due_at = limit

    def size(self) -> int:
        try:
            return os.path.getsize(self._log)
        except OSError:
            return 0

    def reset(self) -> None:
        """Start from a database that was just saved and opened, whose log is empty unless Kuzu could not write it.

        @return (None): nothing.
        """
        self.closed = False
        self.seen = self.size()
        self._due_at = self.seen + self._limit
        self._checkpointed = False
        self.skipped = -1

    def checkpoint_failed(self, conn: kuzu.Connection) -> None:
        """Keep the log when the database closes, and save on a new database before the next statement.

        A second checkpoint on a database whose last one failed empties documents, and a close makes one by default.

        @param conn (kuzu.Connection): a connection to the database.
        @return (None): nothing.
        """
        cast("kuzu.QueryResult", conn.execute(_KEEP_LOG_ON_CLOSE)).close()
        self._checkpointed = True

    def due(self) -> bool:
        """Tell whether the log is over its limit, or shrank because a raw statement made Kuzu checkpoint.

        @return (bool): True when the database should be saved before the next statement.
        """
        size = self.size()
        self._checkpointed = self._checkpointed or size < self.seen
        self.seen = size
        return (self._checkpointed or size > self._due_at) and size != self.skipped


def _make_parent(path: str, engine: str = "Kuzu") -> None:
    """Create the directory a Kuzu database path sits in.

    @param path (str): the database path.
    @param engine (str): the engine name for the message, Kuzu or LadybugDB.
    @return (None): nothing; raises StoreError with code invalid_setting when the directory cannot be created.
    """
    parent = os.path.dirname(path) or "."
    try:
        os.makedirs(parent, exist_ok=True)
    except OSError as exc:
        reason = errno.errorcode.get(exc.errno or 0, type(exc).__name__)
        raise StoreError(
            f"could not open {engine} database {path!r}: cannot create directory {parent!r} ({reason})",
            code="invalid_setting",
            field="uri",
        ) from exc


def _real_path(path: str) -> str:
    """Resolve a database path through its symlinks, so every spelling shares one database and one log file.

    @param path (str): the database path, not an in-memory one.
    @return (str): the absolute path of the file itself, which need not exist yet.
    """
    return os.path.realpath(os.path.abspath(os.path.expanduser(path)))


def _open_here(path: str) -> bool:
    """Report whether this process already holds the Kuzu database at a path.

    @param path (str): the database path.
    @return (bool): True when a store in this process has it open.
    """
    with _CACHE.lock:
        return _real_path(path) in _DATABASES


def _check_kuzu_version(
    version: object, minimum: tuple[int, int, int] = _MIN_KUZU, store: str = "KuzuStore", package: str = "kuzu"
) -> None:
    """Refuse a package older than a store needs, kuzu 0.11.3 being the first whose JSON functions are built in.

    @param version (object): the package's __version__, or None when it has none.
    @param minimum (tuple[int, int, int]): the oldest version the store takes.
    @param store (str): the store class name, for the message.
    @param package (str): the package name, for the message.
    @return (None): nothing; raises StoreError with code outdated_package for an older package.
    """
    match = _VERSION.match(version) if isinstance(version, str) else None
    if match is None or tuple(int(part or 0) for part in match.groups()) >= minimum:
        return
    least = ".".join(map(str, minimum))
    raise StoreError(
        f'{store} needs {package} {least} or later, found {escape_controls(version)}; pip install "{package}>={least}"',
        code="outdated_package",
    )


def _kuzu_version(kuzu: ModuleType) -> object:
    """Read the version of a loaded kuzu module, which kuzu computes in native code.

    @param kuzu (ModuleType): the loaded kuzu module.
    @return (object): the version string, or None when the module cannot report one.
    """
    try:
        return kuzu.__version__
    except (AttributeError, ImportError, RuntimeError, ValueError):
        return None


def _clear_tracebacks(exc: BaseException | None) -> None:
    """Clear frame references from an exception chain so a cancelled call releases its prepared statement.

    @param exc (BaseException | None): the discarded exception, if any.
    @return (None): nothing.
    """
    seen: set[int] = set()
    stack = [exc]
    while stack:
        cur = stack.pop()
        if cur is None or id(cur) in seen:
            continue
        seen.add(id(cur))
        if cur.__traceback__ is not None:
            traceback.clear_frames(cur.__traceback__)
            cur.__traceback__ = None
        stack.append(cur.__cause__)
        stack.append(cur.__context__)


def _release_store(key: object) -> None:
    """Release one open-store reference, closing the cached database once the last store lets it go.

    @param key (object): the cache key the store was opened under.
    @return (None): nothing.
    """
    with _CACHE.lock:
        _OPEN_STORES[key] -= 1
        if _OPEN_STORES[key] == 0:
            del _OPEN_STORES[key]
            _DATABASES.pop(key).close()
            hold = _HOLDS.pop(key, None)
            if hold is not None:
                hold.close()
            _SAVERS.pop(key, None)
            _DATABASE_OPTIONS.pop(key, None)
            _LOCKS.pop(key, None)
            _WRITE_LOCKS.pop(key, None)
            _SCHEMA_GEN.pop(key, None)


def _schema_gen(key: object) -> int:
    """Read the schema generation for a path, bumped whenever a raw statement may have changed its schema.

    @param key (object): the cache key the store was opened under.
    @return (int): the current generation, zero before any raw statement has run.
    """
    with _CACHE.lock:
        return _SCHEMA_GEN.get(key, 0)


def _bump_schema_gen(key: object) -> None:
    """Advance the schema generation for a path so every store on it rebuilds its prepared plans.

    @param key (object): the cache key the store was opened under.
    @return (None): nothing.
    """
    with _CACHE.lock:
        _SCHEMA_GEN[key] = _SCHEMA_GEN.get(key, 0) + 1


def _db_options(kuzu: ModuleType, db_kwargs: dict[str, Any]) -> dict[str, Any]:
    """Resolve database kwargs against the Database defaults, reading a None default as the engine's own value.

    @param kuzu (ModuleType): the lazily imported kuzu module.
    @param db_kwargs (dict[str, Any]): options a store was constructed with.
    @return (dict[str, Any]): every kuzu.Database option resolved to its effective value.
    """
    params = inspect.signature(kuzu.Database.__init__).parameters
    defaults = {n: p.default for n, p in params.items() if p.default is not inspect.Parameter.empty}
    unset = {key: value for key, value in _ENGINE_DEFAULTS.items() if defaults.get(key) is None}
    return {**defaults, **unset, **db_kwargs}


def _pk(ns: str, id: str) -> str:
    return f"{ns}\x00{id}"


def _readable(rows: Iterable[dict]) -> list[tuple[str, dict]]:
    """The (id, properties) pairs of stored rows whose document is valid JSON, so a corrupt row never blocks a
    backfill.

    @param rows (Iterable[dict]): the rows, each with doc, stored_id, and stored_ns columns.
    @return (list[tuple[str, dict]]): the readable entities.
    """
    out = []
    for row in rows:
        try:
            props = parse_doc(row)
        except SelfGraphError:
            continue
        out.append((row["stored_id"], props))
    return out


_jv = json.JSONEncoder(ensure_ascii=False, default=str).encode


_BY_SID = "MATCH (a:N {pk:$src})-[r:R]->(b:N) WHERE r.ns = $ns AND r.sid = $sid"
_MERGE_EDGE_KEY = " WITH a, row, row.k AS k MERGE (e:E {pk: k}) SET e.src = a.pk"
_STORED_EDGE_KEYS = "UNWIND $pks AS seek MATCH (e:E {pk:seek}) RETURN e.pk AS pk"
_UPSERT_NODES = (
    "UNWIND $rows AS row WITH row, row.pk AS k MERGE (n:N {pk: k}) "
    "SET n.id = row.id, n.ns = $ns, n.label = $label, n.doc = row.doc"
)
_MERGE_KEYS = (
    "UNWIND $rows AS row WITH row, row.pk AS k MERGE (n:K {pk: k}) SET n.ns = $ns, n.key = row.key, n.eid = row.eid"
)
_MERGE_TOKENS = (
    "UNWIND $rows AS row WITH row, row.pk AS k MERGE (n:WriteGeneration {pk: k}) "
    "ON CREATE SET n.id = row.id, n.ns = $ns, n.label = $label SET n.token = CAST(row.token AS UUID)"
)
_UPSERT_NEW_NODES = (
    "UNWIND $keys AS key WITH key, key.pk AS kp MERGE (k:K {pk: kp}) "
    "SET k.ns = $ns, k.key = key.key, k.eid = key.eid "
    "WITH count(*) AS key_count " + _UPSERT_NODES
)
_EDGE_ROWS = (
    "UNWIND $rows AS row WITH row, row.f AS f MATCH (a:N {pk: f}) WITH a, row, row.t AS t MATCH (b:N {pk: t}) "
    "WHERE a.label = $fl AND b.label = $tl "
)
_MERGE_EDGES = (
    "MERGE (a)-[r:R {sid: row.sid, ns: $ns, revision: CAST(row.rev AS INT64)}]->(b) "
    "SET r.etype = row.et, r.is_current = CAST(row.isc AS BOOL), r.doc = row.doc"
)
_CREATE_EDGES = (
    "CREATE (a)-[r:R {sid: CAST(row.sid AS STRING), ns: $ns, etype: row.et, is_current: CAST(row.isc AS BOOL), "
    "revision: CAST(row.rev AS INT64), doc: row.doc}]->(b)"
)
_UNESCAPE = {"escaped": r"\\(.)", "char": r"\1"}
_BOTH_WAYS = ("(x:N {pk:$pk})-[r:R]->(o:N)", "(o:N)-[r:R]->(x:N {pk:$pk})")


def _where_doc_equals(alias: str, equals: dict | None, where: list[str], params: dict) -> None:
    """Add one json_extract equality clause per filter entry, in sorted key order, binding the key and JSON value.

    @param alias (str): the node or relationship variable.
    @param equals (dict | None): the property filter.
    @param where (list[str]): the clauses to extend.
    @param params (dict): the parameters to extend.
    @return (None): nothing.
    """
    for i, (key, value) in enumerate(sorted((equals or {}).items())):
        where.append(f"json_extract({alias}.doc, $k{i}) = json($v{i})")
        params[f"k{i}"] = require_identifier(key)
        params[f"v{i}"] = _jv(value)


def _plan_column(alias: str, field: str) -> str:
    """A field's text, unescaped from the JSON by a pattern that _UNESCAPE binds. @return (str): the expression."""
    column = {"id": "sid", "type": "etype"}.get(field) if alias == "r" else {"id": "id", "pk": "pk"}.get(field)
    if column is not None:
        return f"{alias}.{column}"
    text = f"CAST(json_extract({alias}.doc, '{field}') AS STRING)"
    text = f"substring({text}, 2, size({text}) - 2)"
    return f"regexp_replace({text}, $escaped, $char, 'g')"


def _where_doc_any_of(ns: str, any_of: dict | None, where: list[str], params: dict) -> None:
    """Add one membership clause per any_of entry, matching id on the primary key and other keys inside the document.

    @param ns (str): the namespace the primary keys are scoped to.
    @param any_of (dict | None): property name to the list of accepted values.
    @param where (list[str]): the clauses to extend.
    @param params (dict): the parameters to extend.
    @return (None): nothing.
    """
    for i, (key, values) in enumerate(sorted((any_of or {}).items())):
        key = require_identifier(key)
        if not values:
            where.append("false")
        elif key == "id":
            where.append(f"n.pk IN $in{i}")
            params[f"in{i}"] = [_pk(ns, v) for v in values]
        else:
            where.append(f"CAST(json_extract(n.doc, $ik{i}) AS STRING) IN list_transform($in{i}, x -> json(x))")
            params[f"ik{i}"] = key
            params[f"in{i}"] = [_jv(v) for v in values]


_WRITES = (
    _UPSERT_NODES,
    _UPSERT_NEW_NODES,
    _MERGE_KEYS,
    _MERGE_TOKENS,
    _EDGE_ROWS + _MERGE_EDGES + _MERGE_EDGE_KEY,
    _EDGE_ROWS + _CREATE_EDGES + _MERGE_EDGE_KEY,
    _EDGE_ROWS + _CREATE_EDGES,
)


_SCHEME_STORES = {
    "bolt": "Neo4jStore",
    "neo4j": "Neo4jStore",
    "memgraph": "Neo4jStore",
    "redis": "FalkorDBStore",
    "falkor": "FalkorDBStore",
    "falkors": "FalkorDBStore",
    "hydradb": "HydraDBStore",
}


class KuzuStore(AutoCommitStore):
    query_labels = ("N", "R")
    relation_edge = "R"
    type_match = "match (n:N) and filter on json_extract(n.doc, 'type') = '\"{}\"'"
    isolates_processes = True
    checkpoints_safely = False
    _forked = False
    engine = "Kuzu"
    package = "kuzu"
    extra = "kuzu"
    minimum = _MIN_KUZU
    python = (3, 10)

    def __init__(self, path: str = "selfgraph_kuzu", *, busy_timeout: float = 0, **db_kwargs: object) -> None:
        """Open a Kuzu store on a path, sharing one cached database per path in this process.

        @param path (str): the database directory or file.
        @param busy_timeout (float): seconds to wait for another process to close the file before store_locked;
            0, the default, waits not at all. The wait blocks the calling thread, and a file others only read opens
            read-only once it ends.
        @param db_kwargs (object): kuzu.Database options, applied when this process first opens the path;
            a second store on the path must not pass different values.
        @return (None): nothing.
        """
        if "\x00" in path:
            raise ValidationError("path cannot hold a NUL character", field="uri")
        name = type(self).__name__
        installed = self.package not in sys.modules and importlib.util.find_spec(self.package) is not None
        loaded = next((p for p, native in _NATIVE.items() if p != self.package and native in sys.modules), None)
        if installed and loaded:
            raise StoreError(
                f"{name} cannot load the {self.package!r} package into a Python process that already loaded "
                f"{loaded!r}; open it in another process",
                code="invalid_setting",
                field="store",
            )
        try:
            kuzu = importlib.import_module(self.package)
        except ImportError as exc:  # pragma: no cover
            fix = install_command(self.extra)
            if sys.version_info[:2] < self.python:
                fix = "it needs Python {}.{} or newer, and this is Python {}.{}".format(
                    *self.python, *sys.version_info[:2]
                )
            raise StoreError(
                f"the {self.package!r} package is required for {name}; {fix}", code="missing_package"
            ) from exc
        _check_kuzu_version(_kuzu_version(kuzu), self.minimum, name, self.package)
        check_options(
            name,
            (key for key in db_kwargs if key not in inspect.signature(kuzu.Database).parameters),
            ("buffer_pool_size", "max_db_size", "compression", "read_only", "busy_timeout"),
        )
        wait = check_busy_timeout(busy_timeout)
        max_db_size = db_kwargs.get("max_db_size")
        if max_db_size is not None and (type(max_db_size) is not int or max_db_size < 1):
            raise ValidationError(f"max_db_size must be a positive integer of bytes, got {max_db_size!r}")
        scheme = split_scheme(path)[0]
        if scheme:
            store = _SCHEME_STORES.get(scheme.lower(), "a server store")
            raise StoreError(
                f"{name} takes a local path, not the server URI {mask_uri(path)!r}; use {store} for that "
                f"scheme, or pass a file path for {self.engine}",
                code="invalid_setting",
                field="uri",
            )
        if path in ("", ":memory:"):
            key: object = object()
        else:
            path = key = _real_path(path)
        deadline = time.monotonic() + wait
        while True:
            last = time.monotonic() >= deadline
            try:
                db = self._acquire(kuzu, key, path, db_kwargs, last and "read_only" not in db_kwargs)
                break
            except StoreError as exc:
                if last or exc.code != "store_locked":
                    raise
            time.sleep(_CLOCK_TICK)
        self._cache_key = key
        self._path = path
        self._read_only = _DATABASE_OPTIONS[key]["read_only"]
        self._edge_keys = True
        self._token_table = True
        self._db = db
        self._connect = lambda: kuzu.Connection(self._db)
        self._statements = 0
        self._leases = 0
        self._raw = False
        self._plans: OrderedDict[str, Any] = OrderedDict()
        self._plans_gen = _schema_gen(key)
        try:
            with _CACHE.lock:
                self._db = _DATABASES[key]
                saver = _SAVERS.get(key)
                self._conn: Any = None if saver is not None and saver.closed else self._connect()
                _LIVE.add(self)
        except Exception:
            _release_store(key)
            raise
        self._plans_conn = self._conn

    def _acquire(
        self, kuzu: ModuleType, key: object, path: str, db_kwargs: dict[str, Any], fallback: bool
    ) -> kuzu.Database:
        """Open the path's database, or join the one this process has open, and count this store on it.

        @param kuzu (ModuleType): the loaded package.
        @param key (object): the cache key of the path.
        @param path (str): the database path.
        @param db_kwargs (dict[str, Any]): the database options the caller passed.
        @param fallback (bool): whether a file other processes only read may be opened read-only.
        @return (kuzu.Database): the database; raises StoreError with code store_locked when another process has it.
        """
        name = type(self).__name__
        with _CACHE.lock:
            db = _DATABASES.get(key)
            if db is None:
                _make_parent(path, self.engine)
                options = dict(db_kwargs)
                pool_size = options.get("buffer_pool_size", 0)
                if path not in ("", ":memory:") and type(pool_size) is int and pool_size > 0:
                    options.setdefault(
                        "checkpoint_threshold",
                        min(_DEFAULT_CHECKPOINT_THRESHOLD, max(1, pool_size // _CHECKPOINT_POOL_DIVISOR)),
                    )
                hold = self._hold(path)
                native = dict(options)
                if not self.checkpoints_safely:
                    native["auto_checkpoint"] = False
                db = _open_database(kuzu, path, native, fallback=fallback, engine=self.engine)
                try:
                    self._load_extensions(kuzu, db)
                    if hold is not None:
                        hold = hold.lock() if native.get("read_only", False) else None
                except BaseException:
                    db.close()
                    raise
                if hold is not None:
                    _HOLDS[key] = hold
                _DATABASES[key] = db
                shown = _db_options(kuzu, {**options, "read_only": native.get("read_only", False)})
                _DATABASE_OPTIONS[key] = shown
                if not (self.checkpoints_safely or shown["read_only"] or path in ("", ":memory:")):
                    limit = shown["checkpoint_threshold"]
                    limit = limit if limit >= 0 else _DEFAULT_CHECKPOINT_THRESHOLD
                    _SAVERS[key] = _Saver(
                        path,
                        limit if shown["auto_checkpoint"] else float("inf"),
                        lambda **other: _open_database(
                            kuzu, path, {**native, **other}, fallback=False, engine=self.engine
                        ),
                    )
            else:
                open_options = _DATABASE_OPTIONS[key]
                diffs = ", ".join(
                    f"{k} {open_options.get(k)!r} vs {v!r}"
                    for k, v in sorted(db_kwargs.items())
                    if v != open_options.get(k)
                )
                if diffs:
                    raise ValidationError(f"{name}({path!r}) is already open with different options: {diffs}")
            _OPEN_STORES[key] = _OPEN_STORES.get(key, 0) + 1
            self._lock = _LOCKS.setdefault(key, QueueLock())
            self._write_lock = _WRITE_LOCKS.setdefault(key, QueueLock())
        return db

    def _require_open(self) -> None:
        """Fail with store_locked in a forked child, whose copy of the parent's database cannot run queries.

        @return (None): nothing; raises StoreError when forked or closed.
        """
        if self._forked:
            raise StoreError(
                f"this {self.engine} store was opened before os.fork(), and the parent process holds its database; "
                f"open the store in the child instead, since {self.engine} allows one process at a time",
                code="store_locked",
            )
        super()._require_open()

    def _load_extensions(self, kuzu: ModuleType, db: kuzu.Database) -> None:
        """Load the extensions the store's queries need into a newly opened database; Kuzu builds its JSON functions in.

        @param kuzu (ModuleType): the loaded package.
        @param db (kuzu.Database): the database.
        @return (None): nothing.
        """

    def _hold(self, path: str) -> _ReadOnlyFile | None:
        """Start guarding a database about to open against writes from other processes; Kuzu's file lock does that.

        @param path (str): the database path, or "" or ":memory:" in memory.
        @return (_ReadOnlyFile | None): the guard, whose lock() returns one with check() and close(), or None.
        """
        return None

    async def _in_thread(
        self, fn: Callable[[], _T], conn: kuzu.Connection | None, token: Future[None], state: dict[str, bool]
    ) -> _T:
        """Run a Kuzu call in a worker thread, holding the path lock until the thread leaves the native call.

        Cancelling the await returns at once, but releasing the path lock while the worker is still inside the
        native call would let close() or a reconnect free the connection under it and crash the process. So on
        cancellation the lock token's release is handed to the worker's done callback and the caller re-raises
        immediately; close() and a reconnect wait on the token and never free a live connection. interrupt() is a
        best effort, since on some platforms it does not stop an in-flight statement; there the worker runs on.

        @param fn (Callable[[], _T]): the no-argument callable to run on conn.
        @param conn (kuzu.Connection | None): the connection fn runs on, interrupted on cancellation, or None.
        @param token (Future[None]): the path-lock token, released by the worker when the caller is cancelled.
        @param state (dict[str, bool]): set state["deferred"] so the caller leaves the token to the worker.
        @return (_T): the callable's result.
        """
        work = asyncio.get_running_loop().run_in_executor(None, fn)
        try:
            return await asyncio.shield(work)
        except asyncio.CancelledError:
            try:
                if conn is not None:
                    conn.interrupt()
            except Exception as exc:  # noqa: BLE001
                _log.debug("could not interrupt a cancelled statement: %s", error_reason(exc))
            state["deferred"] = True

            def _release(done: asyncio.Future[_T], _t: Future[None] = token) -> None:
                """Consume the finished worker's result, then release the path lock to the next waiter.

                @param done (asyncio.Future[_T]): the finished worker future.
                @param _t (Future[None]): the path-lock token to release.
                @return (None): nothing.
                """
                try:
                    if not done.cancelled():
                        _clear_tracebacks(done.exception())
                finally:
                    _t.set_result(None)

            work.add_done_callback(_release)
            raise

    def _plan(self, conn: kuzu.Connection, query: str) -> object:
        """Return a prepared statement to reuse for a parameterized SDK query, or the query string on failure.

        @param conn (kuzu.Connection): the connection the plan is prepared on and executed with.
        @param query (str): the SDK-generated parameterized query.
        @return (object): a Kuzu PreparedStatement bound to conn, or the query string if preparing did not succeed.
        """
        gen = _schema_gen(self._cache_key)
        if self._plans_conn is not conn or self._plans_gen != gen:
            self._plans.clear()
            self._plans_conn = conn
            self._plans_gen = gen
        cached = self._plans.get(query)
        if cached is not None:
            self._plans.move_to_end(query)
            return cached
        prepare = getattr(conn, "_prepare", None)
        if prepare is None:
            return query
        prepared = prepare(query)
        if not prepared.is_success():
            return query
        self._plans[query] = prepared
        if len(self._plans) > _PLAN_CACHE_MAX:
            self._plans.popitem(last=False)
        return prepared

    async def _ready(self, token: Future[None], state: dict[str, bool]) -> None:
        """Save the database when its log is due, and give this store a live connection for its next statement.

        A write saves only before its first statement, so a database that fails to open again never splits it.

        @param token (Future[None]): the path-lock token this statement holds.
        @param state (dict[str, bool]): the deferral state _in_thread sets on cancellation.
        @return (None): nothing.
        """
        self._statements += 1
        saver = _SAVERS.get(self._cache_key)
        if saver is not None:
            if (saver.due() and not saver.writing) or saver.closed:
                await self._in_thread(lambda: self._save(saver), None, token, state)
            writes = self._writes()
            if writes is not None and not writes.ended:
                saver.writing.add(id(writes))
        old = self._conn
        if old is not None:
            if self._statements <= _RECONNECT_EVERY or self._leases > 0:
                return
            self._statements = 1
            if self._raw and await self._in_thread(lambda: self._in_transaction(old), old, token, state):
                return
        self._statements = 1
        self._conn = self._connect()
        self._raw = False
        self._plans.clear()
        self._plans_conn = self._conn

    def _save(self, saver: _Saver) -> None:
        """Write the log to the database file by closing the database, then open it again for every store on the path.

        Runs under the path lock, so no statement is running. A pinned read scope or an open raw transaction on any
        store leaves the save to a later statement. A close that lacks buffer memory keeps the log without an error, so
        the save is made again with Kuzu's default pool: a second checkpoint on the same database empties documents.
        When another process takes the file between the close and the open, the database stays closed and the next
        statement tries to open it again.

        @param saver (_Saver): the log tracker of the path.
        @return (None): nothing; raises StoreError when the database cannot be opened again.
        """
        key = self._cache_key
        with _CACHE.lock:
            stores = [s for s in _LIVE if s._cache_key == key and s._conn is not None and not s._closed]
            if any(s._leases > 0 for s in stores):
                return
            if any(s._raw and s._in_transaction(s._conn) for s in stores):
                saver.skipped = saver.seen
                return
            for store in stores:
                store._plans.clear()
                store._plans_conn = None
                store._raw = False
                store._conn.close()
                store._conn = None
            saver.closed = True
            _DATABASES[key].close()
        deadline = time.monotonic() + _REOPEN_WAIT
        while True:
            try:
                with _CACHE.lock:
                    if saver.size():
                        saver.reopen(buffer_pool_size=0).close()
                    db = _DATABASES[key] = saver.reopen()
                    for store in _LIVE:
                        if store._cache_key == key:
                            store._db = db
                    saver.reset()
                return
            except StoreError as exc:
                if exc.code != "store_locked" or time.monotonic() > deadline:
                    raise
            time.sleep(_CLOCK_TICK)

    def _release_read(self) -> None:
        """Release the connection lease a read scope took when its first statement pinned the connection.

        @return (None): nothing.
        """
        self._leases -= 1

    def _commit(self, conn: kuzu.Connection, writes: list[tuple[str, dict]]) -> None:
        """Run held writes as one Kuzu transaction, or as part of the one a raw statement left open.

        @param conn (kuzu.Connection): the connection.
        @param writes (list[tuple[str, dict]]): the statements and their parameters, in order.
        @return (None): nothing; raises what failed once the transaction is rolled back.
        """

        def run(query: Any, params: dict[str, Any] | None = None) -> None:
            cast("kuzu.QueryResult", conn.execute(query, parameters=params)).close()

        own = not (self._raw and self._in_transaction(conn))
        if own:
            run("BEGIN TRANSACTION")
        try:
            for query, params in _grouped(writes):
                run(self._plan(conn, query), params)
            if own:
                run("COMMIT")
        except BaseException:
            if own:
                try:
                    run("ROLLBACK")
                except RuntimeError as exc:
                    _log.debug("kuzu had already ended a failed transaction: %s", error_reason(exc))
            raise

    async def _execute(
        self,
        query: str,
        params: Mapping[str, Any] | None = None,
        *,
        writes: list[tuple[str, dict]] | None = None,
        raw: bool = False,
        timeout: float | None = None,
        max_rows: int | None = None,
    ) -> CypherResult:
        """Execute one statement on the shared connection and normalize its result, within any timeout and row cap.

        @param query (str): the statement.
        @param params (Mapping[str, Any] | None): its parameters.
        @param writes (list[tuple[str, dict]] | None): held writes to commit together instead of running the statement.
        @param raw (bool): the statement is a caller's raw Cypher.
        @param timeout (float | None): seconds the statement may run, set on the connection for it alone.
        @param max_rows (int | None): most rows it may return, checked before any row is read.
        @return (CypherResult): the rows.
        """

        def _exec(conn: kuzu.Connection) -> tuple[list[str], list[dict]]:
            if writes is not None:
                self._commit(conn, writes)
                return [], []
            if raw:
                _bump_schema_gen(self._cache_key)
                self._plans.clear()
                target: Any = query
            elif params:
                target = self._plan(conn, query)
            else:
                target = query
            qr: Any = None
            try:
                if timeout is not None:
                    conn.set_query_timeout(timeout_ms(timeout))
                try:
                    qr = conn.execute(target, parameters=dict(params or {}))
                except RuntimeError as exc:
                    saver = _SAVERS.get(self._cache_key)
                    if raw and saver is not None and _is_checkpoint(query):
                        saver.checkpoint_failed(conn)
                    if timeout is not None and str(exc) == "Interrupted.":
                        raise cypher_timeout_error(timeout) from exc
                    raise
                finally:
                    if timeout is not None:
                        conn.set_query_timeout(0)
                if isinstance(qr, list):
                    raise StoreError(_MULTI_STATEMENT.format(self.engine))
                if max_rows is not None and qr.get_num_tuples() > max_rows:
                    raise cypher_rows_error(max_rows)
                columns = qr.get_column_names()
                rows = []
                while qr.has_next():
                    try:
                        values = qr.get_next()
                    except InvalidOperation as exc:
                        raise StoreError(UNREADABLE_DECIMAL, code="inexact_value") from exc
                    rows.append({k: normalize(v) for k, v in zip(columns, values, strict=False)})
                return columns, rows
            finally:
                for result in qr if isinstance(qr, list) else [qr]:
                    if result is not None:
                        result.close()
                if raw:
                    _bump_schema_gen(self._cache_key)
                    self._plans.clear()

        previous, token = self._lock._join()
        try:
            if not previous.done():
                await asyncio.shield(asyncio.wrap_future(previous))
        except BaseException:
            previous.add_done_callback(lambda _done, _t=token: _t.set_result(None))
            raise
        state = {"deferred": False}
        try:
            self._require_open()
            await self._ready(token, state)
            scope = (_ACTIVE.get() or {}).get(id(self))
            if scope is not None and not scope[0]:
                scope[0] = True
                self._leases += 1
            self._raw = self._raw or raw
            conn = self._conn
            hold = _HOLDS.get(self._cache_key)
            if hold is not None:
                hold.check()
            try:
                columns, rows = await self._in_thread(lambda: _exec(conn), conn, token, state)
            finally:
                if hold is not None:
                    hold.check()
            return CypherResult(columns=columns, rows=rows)
        except SelfGraphError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise _kuzu_error(exc, f"{self.engine} query failed", self._path, self._read_only, self.engine) from exc
        finally:
            if not state["deferred"]:
                token.set_result(None)

    @asynccontextmanager
    async def transaction(self):
        """Coalesce adjacent writes while retaining read barriers and write serialization."""
        async with super().transaction():
            if getattr(self, "_pending_writes", None) is None:
                self._pending_writes = ContextVar("selfgraph_kuzu_writes", default=None)
            outer = self._pending_writes.get()
            if outer is not None:
                outer.nested += 1
                try:
                    yield self
                finally:
                    outer.nested -= 1
                return
            writes = _Writes()
            token = self._pending_writes.set(writes)
            try:
                yield self
                await self._commit_held(writes)
            finally:
                try:
                    if not writes.held:
                        await self._flush_writes()
                finally:
                    writes.ended = True
                    saver = _SAVERS.get(self._cache_key)
                    if saver is not None:
                        saver.writing.discard(id(writes))
                    self._pending_writes.reset(token)

    def hold_writes(self) -> None:
        """Keep the writes of the running write group until it ends, then commit them as one Kuzu transaction, so the
        file holds all of them or none.

        Reads in the group see the graph as it was before the held writes, so only a write that reads nothing it wrote
        may ask for this. A group that fails writes nothing, except what its raw statements wrote, which run at once.
        Writes past _HELD_BYTES are committed as the group goes, to bound its memory. A group inside another one, which
        may read what this one writes, holds nothing.

        @return (None): nothing.
        """
        writes = self._writes()
        if writes is not None and not writes.nested and not writes:
            writes.held = True

    async def _commit_held(self, writes: _Writes) -> None:
        """Commit the held writes of a write group, if any.

        @param writes (_Writes): the group's writes.
        @return (None): nothing.
        """
        if writes.held and writes:
            self._statements += len(writes) - 1
            await self._execute("", writes=writes.take())

    def _writes(self) -> _Writes | None:
        """The writes the current write group still has to run.

        @return (_Writes | None): the queued writes, or None outside a write.
        """
        return self._pending_writes.get() if hasattr(self, "_pending_writes") else None

    async def _flush_writes(self) -> None:
        """Drain the current write group as ordered clauses separated by aggregate barriers."""
        pending = self._writes()
        if not pending or pending.held:
            return
        writes = pending[:]
        pending.clear()
        pending.size = 0
        parts = []
        params = {}
        for i, (query, values) in enumerate(writes):
            parts.append(re.sub(r"\$(\w+)", lambda match, i=i: f"$w{i}_{match[1]}", query))
            params.update((f"w{i}_{key}", value) for key, value in values.items())
        await self._execute(" WITH count(*) AS barrier ".join(parts), params)

    async def _run(self, query: str, params: Mapping[str, Any] | None = None, *, writes: bool = False) -> CypherResult:
        """Queue bounded internal writes and flush them before any result-bearing statement.

        @param query (str): the statement.
        @param params (Mapping[str, Any] | None): its parameters.
        @param writes (bool): the statement changes the graph and is not one of _WRITES, so a held write group keeps it.
        @return (CypherResult): the rows, or none for a queued statement.
        """
        pending = self._writes()
        if pending is not None and (query in _WRITES or (writes and pending.held)):
            self._require_open()
            pending.append((query, dict(params or {})))
            pending.size += len(_jv(pending[-1][1]).encode("utf-8"))
            if pending.held:
                if pending.size >= _HELD_BYTES:
                    await self._commit_held(pending)
            elif len(pending) >= 16 or pending.size >= 65536:
                await self._flush_writes()
            return CypherResult(columns=[], rows=[])
        await self._flush_writes()
        return await self._execute(query, params)

    def _in_transaction(self, conn: kuzu.Connection) -> bool:
        """Report whether a raw statement left a transaction open, as two current_timestamp() reads a tick apart match.

        @param conn (kuzu.Connection): the connection to probe.
        @return (bool): True when a transaction is open.
        """
        first = cast("kuzu.QueryResult", conn.execute(_NOW)).get_next()
        time.sleep(_CLOCK_TICK)
        return cast("kuzu.QueryResult", conn.execute(_NOW)).get_next() == first

    async def run_cypher(
        self,
        query: str,
        params: Mapping[str, JsonValue] | None = None,
        *,
        timeout: float | None = None,
        max_rows: int | None = None,
    ) -> CypherResult:
        """Run one raw statement, stopping it at the Kuzu query timeout and checking the row cap before reading rows.

        @param query (str): the statement.
        @param params (Mapping[str, JsonValue] | None): its parameters.
        @param timeout (float | None): seconds it may run, or None for no limit.
        @param max_rows (int | None): most rows it may return, or None for no cap.
        @return (CypherResult): the rows.
        """
        if _non_empty_statements(query) > 1:
            raise StoreError(_MULTI_STATEMENT.format(self.engine))
        referenced_params(query, params)
        _require_typed_params(params, self.engine)
        await self._flush_writes()
        return await self._execute(query, params, raw=True, timeout=timeout, max_rows=max_rows)

    async def initialize(self) -> None:
        """Create the node, relationship, key, and write token tables if they do not exist, index entities stored
        before the key table, and move write tokens stored as nodes; a read-only store writes nothing, so it only
        checks whether its edge keys and token table are there.
        """
        if self._read_only:
            self._edge_keys = await self._edge_keys_done()
            self._token_table = await self._has_table(L_WRITE_GENERATION)
            return
        for stmt in _SCHEMA:
            await self._run(stmt)
        held = await self._run("MATCH (n:N) WHERE n.label = $label RETURN count(*) AS n", {"label": L_WRITE_GENERATION})
        if count_of(held.rows):
            await self._run(_MOVE_TOKENS, {"label": L_WRITE_GENERATION})
        await self._backfill_edge_keys()
        if count_of((await self._run("MATCH (k:K) RETURN count(*) AS n")).rows):
            return
        after = ""
        while True:
            page = await self._run(
                "MATCH (n:N) WHERE n.label = $label AND n.pk > $after RETURN n.pk AS pk, n.ns AS ns, "
                "n.id AS stored_id, n.ns AS stored_ns, n.doc AS doc ORDER BY n.pk LIMIT 1000",
                {"label": L_ENTITY, "after": after},
            )
            if not page.rows:
                return
            after = page.rows[-1]["pk"]
            for ns in sorted({r["ns"] for r in page.rows}):
                await self._merge_keys(ns, _readable(r for r in page.rows if r["ns"] == ns))

    async def _has_table(self, name: str) -> bool:
        """Tell whether the database holds a table.

        @param name (str): the table name.
        @return (bool): True when it exists.
        """
        return name in {r["name"] for r in (await self._run("CALL show_tables() RETURN name")).rows}

    def _on(self, label: str, query: str) -> str:
        """Point a query over nodes n of one label at the table that stores them, the token table for write tokens.

        Tokens sit apart because Kuzu rewrites every document of the node table after an update of one row, and as
        UUIDs because it never frees a replaced string.

        @param label (str): the node label.
        @param query (str): the query, matching (n:N) and reading n.doc.
        @return (str): the query for that table.
        """
        if label != L_WRITE_GENERATION or not self._token_table:
            return query
        return query.replace("(n:N", "(n:WriteGeneration").replace("n.doc", _TOKEN_DOC)

    async def _edge_keys_done(self) -> bool:
        """Tell whether the edge key table exists and holds the marker that every stored edge has its key.

        @return (bool): True when edge keys can be trusted.
        """
        if not await self._has_table("E"):
            return False
        return bool((await self._run("MATCH (e:E {pk:$pk}) RETURN e.pk AS pk", {"pk": _EDGE_KEYS_DONE})).rows)

    async def _backfill_edge_keys(self) -> None:
        """Write the missing edge keys of edges stored before the key table once, then a marker so later opens skip it.

        @return (None): nothing.
        """
        if await self._edge_keys_done():
            return
        await self._run(_BACKFILL_EDGE_KEYS, {"sep": "\x00"})
        await self._run("MERGE (e:E {pk:$pk}) SET e.src = $pk", {"pk": _EDGE_KEYS_DONE})

    async def _merge_keys(self, ns: str, rows: list[tuple[str, dict]]) -> None:
        """Write the key rows of some entities, one per entity and match key, so a rewrite merges in place.

        @param ns (str): namespace.
        @param rows (list[tuple[str, dict]]): (entity id, encoded entity properties) pairs.
        @return (None): nothing.
        """
        keyed = (
            (None, {"pk": f"{ns}\x00{key}\x00{id}", "key": key, "eid": id})
            for id, props in rows
            for key in sorted(entity_keys(props))
        )
        for _, batch in write_batches(keyed):
            await self._run(_MERGE_KEYS, {"rows": batch, "ns": ns})

    async def _drop_keys(self, ns: str, ids: list[str]) -> None:
        """Delete the key rows of deleted entities, so the index only holds stored entities' keys.

        @param ns (str): namespace.
        @param ids (list[str]): the deleted entity ids.
        @return (None): nothing.
        """
        for batch in _batches(ids, _SEEK_BATCH):
            await self._run(
                "MATCH (k:K) WHERE k.ns = $ns AND k.eid IN $ids DELETE k", {"ns": ns, "ids": batch}, writes=True
            )

    async def entities_matching(self, ns: str, keys: Iterable[str]) -> list[dict]:
        """Read the entities sharing a match key with some keys, through the key table instead of a scan.

        A key row whose entity is gone or no longer has that key, after an alias or external id was removed, is
        deleted on the way, so the index never grows stale. A read-only store deletes nothing, and scans when its
        database has no key table.

        @param ns (str): namespace.
        @param keys (Iterable[str]): the match keys, as resolution.lookup_keys derives them.
        @return (list[dict]): the matching entities' properties.
        """
        if self._read_only and not await self._has_table("K"):
            res = await self._run(
                "MATCH (n:N) WHERE n.ns = $ns AND n.label = $label "
                "RETURN n.doc AS doc, n.id AS stored_id, n.ns AS stored_ns",
                {"ns": ns, "label": L_ENTITY},
            )
            return docs(res.rows)
        hits: list[tuple[str, str, str]] = []
        for batch in _batches(sorted(set(keys)), _SEEK_BATCH):
            res = await self._run(
                "MATCH (k:K) WHERE k.ns = $ns AND k.key IN $keys RETURN k.pk AS pk, k.key AS key, k.eid AS eid",
                {"ns": ns, "keys": batch},
            )
            hits += [(r["pk"], r["key"], r["eid"]) for r in res.rows]
        found: dict[str, dict] = {}
        for batch in _batches(sorted({eid for _, _, eid in hits}), _SEEK_BATCH):
            res = await self._run(
                "MATCH (n:N) WHERE n.pk IN $pks AND n.label = $label "
                "RETURN n.doc AS doc, n.id AS stored_id, n.ns AS stored_ns",
                {"pks": [_pk(ns, eid) for eid in batch], "label": L_ENTITY},
            )
            found.update((props["id"], props) for props in docs(res.rows))
        held = {eid: entity_keys(props) for eid, props in found.items()}
        stale = [pk for pk, key, eid in hits if eid not in found or key not in held[eid]]
        if not self._read_only:
            for batch in _batches(stale, _SEEK_BATCH):
                await self._run("MATCH (k:K) WHERE k.pk IN $pks DELETE k", {"pks": batch}, writes=True)
        return list(found.values())

    def _discard(self) -> None:
        """Close a store no query has run on, without waiting for the path lock, which only queries hold.

        @return (None): nothing.
        """
        if self._closed:
            return
        self._closed = True
        if self._conn is not None:
            self._conn.close()
        _release_store(self._cache_key)

    async def close(self) -> None:
        """Close the connection, and the database once no other store in this process holds it.

        @return (None): nothing.
        """
        async with self._lock:
            if self._closed:
                return
            self._closed = True
            self._plans.clear()
            self._plans_conn = None
            if self._conn is not None:
                self._conn.close()
            _release_store(self._cache_key)

    async def get_node(self, ns: str, label: str, id: str) -> dict | None:
        res = await self._run(
            self._on(
                label,
                "MATCH (n:N {pk:$pk}) WHERE n.label = $label RETURN n.doc AS doc, n.id AS stored_id, n.ns AS stored_ns",
            ),
            {"pk": _pk(ns, id), "label": label},
        )
        return first_doc(res.rows)

    async def node_exists(self, ns: str, label: str, id: str) -> bool:
        res = await self._run(
            self._on(label, "MATCH (n:N {pk:$pk}) WHERE n.label = $label RETURN n.pk AS pk"),
            {"pk": _pk(ns, id), "label": label},
        )
        return bool(res.rows)

    async def nodes_exist(self, ns: str, label: str, ids: list[str]) -> set[str]:
        """Return which of the given ids exist as nodes with this label, in batches to bound each query.

        @param ns (str): namespace.
        @param label (str): the node label.
        @param ids (list[str]): the candidate node ids.
        @return (set[str]): the ids that exist.
        """
        found: set[str] = set()
        for batch in _batches(list(dict.fromkeys(ids)), _SEEK_BATCH):
            res = await self._run(
                self._on(label, "UNWIND $pks AS seek MATCH (n:N {pk:seek}) WHERE n.label = $label RETURN n.pk AS pk"),
                {"pks": [_pk(ns, id) for id in batch], "label": label},
            )
            hits = {row["pk"] for row in res.rows}
            found.update(id for id in batch if _pk(ns, id) in hits)
        return found

    async def upsert_node(self, ns: str, label: str, id: str, props: dict, *, extra_label: str | None = None) -> None:
        await self.upsert_nodes(ns, label, [(id, props)], extra_label=extra_label)

    async def upsert_typed_nodes(self, ns: str, label: str, by_type: Mapping[str, list[tuple[str, dict]]]) -> None:
        """Merge the nodes of several types, in one call when the writes are held, which needs no small atomic groups.

        @param ns (str): namespace.
        @param label (str): node label.
        @param by_type (Mapping[str, list[tuple[str, dict]]]): (node id, properties) pairs by type.
        @return (None): nothing.
        """
        for type in by_type:
            quote_label(type)
        writes = self._writes()
        held = writes is not None and writes.held
        groups = [[row for rows in by_type.values() for row in rows]] if held else by_type.values()
        for rows in groups:
            await self.upsert_nodes(ns, label, rows)

    async def upsert_nodes(
        self, ns: str, label: str, rows: list[tuple[str, dict]], *, extra_label: str | None = None
    ) -> None:
        """Merge many nodes by id, a batch per statement, since each Kuzu statement commits on its own.

        @param ns (str): namespace.
        @param label (str): the node label.
        @param rows (list[tuple[str, dict]]): (node id, properties) pairs.
        @param extra_label (str | None): validated only; the generic node table has no second label.
        @return (None): nothing.
        """
        if extra_label is not None:
            quote_label(extra_label)
        for _, props in rows:
            require_keys(props)
        if label == L_WRITE_GENERATION:
            tokens = [{"pk": _pk(ns, id), "id": id, "token": props["token"]} for id, props in rows]
            await self._run(_MERGE_TOKENS, {"rows": tokens, "ns": ns, "label": label})
            return
        writes = self._writes()
        held = writes is not None and writes.held
        if not held and await self._upsert_bounded_entities(ns, label, rows):
            return
        if label == L_ENTITY:
            await self._merge_keys(ns, rows)
        for _, batch in write_batches((None, {"pk": _pk(ns, id), "id": id, "doc": _jv(props)}) for id, props in rows):
            await self._run(_UPSERT_NODES, {"rows": batch, "ns": ns, "label": label})

    async def _upsert_bounded_entities(self, ns: str, label: str, rows: list[tuple[str, dict]]) -> bool:
        """Merge eligible entities and their keys atomically.

        @param ns (str): namespace.
        @param label (str): node label.
        @param rows (list[tuple[str, dict]]): validated node rows.
        @return (bool): whether the atomic write ran.
        """
        if label != L_ENTITY or not rows or len(rows) > 50:
            return False
        keys = []
        for id, props in rows:
            derived = entity_keys(props)
            if len(keys) + len(derived) > 256:
                return False
            keys.extend({"pk": f"{ns}\x00{key}\x00{id}", "key": key, "eid": id} for key in sorted(derived))
        if not keys:
            return False
        params = {
            "keys": keys,
            "rows": [{"pk": _pk(ns, id), "id": id, "doc": _jv(props)} for id, props in rows],
            "ns": ns,
            "label": label,
        }
        if len(_jv(params).encode("utf-8")) > 64 * 1024:
            return False
        await self._run(_UPSERT_NEW_NODES, params)
        return True

    async def create_edges(
        self, ns: str, from_label: str, to_label: str, rows: list[tuple[str, str, str, dict]]
    ) -> None:
        """Create or update many edges, a batch per statement, skipping rows with a missing endpoint.

        Rows are batched in order by which of id, revision, and is_current are null, so every batch binds one type
        per column; rows with an id and a revision merge on them, the rest are created.

        @param ns (str): namespace.
        @param from_label (str): source node label.
        @param to_label (str): destination node label.
        @param rows (list[tuple[str, str, str, dict]]): (edge type, source id, destination id, properties) rows.
        @return (None): nothing.
        """
        for *_, props in rows:
            require_keys(props)
        edge_rows = [
            {
                "f": _pk(ns, from_id),
                "t": _pk(ns, to_id),
                "sid": props.get("id"),
                "k": None if props.get("id") is None else _pk(ns, props["id"]),
                "et": type,
                "isc": props.get("is_current"),
                "rev": props.get("revision"),
                "doc": _jv(props),
            }
            for type, from_id, to_id, props in rows
        ]
        keyed = (((r["sid"] is None, r["rev"] is None, r["isc"] is None), r) for r in edge_rows)
        for (no_sid, no_rev, _), batch in write_batches(keyed):
            write = (_CREATE_EDGES if no_sid or no_rev else _MERGE_EDGES) + ("" if no_sid else _MERGE_EDGE_KEY)
            await self._run(_EDGE_ROWS + write, {"rows": batch, "ns": ns, "fl": from_label, "tl": to_label})

    async def _stored_edge_keys(self, keys: list[str]) -> set[str]:
        """Find which edge keys are stored.

        @param keys (list[str]): the edge keys.
        @return (set[str]): the stored ones.
        """
        found: set[str] = set()
        for batch in _batches(keys, _SEEK_BATCH):
            found.update(r["pk"] for r in (await self._run(_STORED_EDGE_KEYS, {"pks": batch})).rows)
        return found

    async def remove_node_label(self, ns: str, label: str, id: str, drop_label: str) -> None:
        return None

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
        if skip > _MAX_SKIP:
            return []
        where = ["n.ns = $ns", "n.label = $label"]
        params: dict[str, Any] = {"ns": ns, "label": label}
        any_of = dict(any_of or {})
        ids = any_of.get("id")
        match = "MATCH (n:N)"
        if isinstance((equals or {}).get("id"), str):
            params["seek"] = _pk(ns, equals["id"])
            match = "MATCH (n:N {pk:$seek})"
        elif ids:
            del any_of["id"]
            params["seek"] = [_pk(ns, id) for id in dict.fromkeys(ids)]
            match = "UNWIND $seek AS seek MATCH (n:N {pk:seek})"
        _where_doc_equals("n", equals, where, params)
        _where_doc_any_of(ns, any_of, where, params)
        where_after("n.id", id_gt, where, params)
        ob = "n.id" if order_by == "id" else f"json_extract(n.doc, '{require_identifier(order_by, 'order_by')}')"
        query = (
            f"{match} WHERE {' AND '.join(where)} "
            f"RETURN n.doc AS doc, n.id AS stored_id, n.ns AS stored_ns"
            f" ORDER BY {ob} SKIP {int(skip)} LIMIT {int(limit)}"
        )
        res = await self._run(self._on(label, query), params)
        return docs(res.rows)

    async def iter_nodes(self, ns: str, label: str, *, page: int = _PAGE) -> AsyncIterator[list[dict]]:
        """Yield every node of one label in id order, read by one query instead of one query per page.

        @param ns (str): namespace.
        @param label (str): node label.
        @param page (int): the most rows per page.
        @return (AsyncIterator[list[dict]]): each non-empty page of node properties.
        """
        res = await self._run(
            self._on(
                label,
                "MATCH (n:N) WHERE n.ns = $ns AND n.label = $label "
                "RETURN n.doc AS doc, n.id AS stored_id, n.ns AS stored_ns ORDER BY n.id",
            ),
            {"ns": ns, "label": label},
        )
        for rows in _batches(docs(res.rows), page):
            yield rows

    async def iter_edges(
        self, ns: str, *, from_label: str, to_label: str | None = None, current_only: bool = False, page: int = _PAGE
    ) -> AsyncIterator[list[dict]]:
        """Yield every edge between two labels in id order, read by one query instead of one query per page.

        @param ns (str): namespace.
        @param from_label (str): source node label.
        @param to_label (str | None): destination node label, or None for any.
        @param current_only (bool): read only current versions.
        @param page (int): the most rows per page.
        @return (AsyncIterator[list[dict]]): each non-empty page of edge rows, ordered as match_edges orders them.
        """
        where = ["r.ns = $ns", "a.label = $fl"]
        params: dict[str, Any] = {"ns": ns, "fl": from_label}
        if to_label is not None:
            where.append("b.label = $tl")
            params["tl"] = to_label
        if current_only:
            where.append("r.is_current = true")
        res = await self._run(
            f"MATCH (a:N)-[r:R]->(b:N) WHERE {' AND '.join(where)} "
            "RETURN r.doc AS doc, r.sid AS stored_id, r.ns AS stored_ns, a.id AS fa, b.id AS tb, r.etype AS et "
            "ORDER BY r.sid, r.revision, a.id, b.id, r.etype",
            params,
        )
        for rows in _batches([edge_row(r) for r in res.rows], page):
            yield rows

    async def count_nodes_in_ns(self, ns: str, label: str) -> int:
        """Count nodes of one label in a namespace.

        @param ns (str): namespace to read.
        @param label (str): node label.
        @return (int): node count.
        """
        res = await self._run(
            self._on(label, "MATCH (n:N) WHERE n.ns = $ns AND n.label = $label RETURN count(*) AS n"),
            {"ns": ns, "label": label},
        )
        return count_of(res.rows)

    async def count_edge_versions_in_ns(self, ns: str) -> dict[tuple[str, str, bool], int]:
        """Group one namespace's edges by endpoint labels and current status.

        @param ns (str): namespace to read.
        @return (dict): counts keyed by source label, target label and whether the version is current.
        """
        res = await self._run(
            "MATCH (a:N)-[r:R]->(b:N) WHERE r.ns = $ns "
            "RETURN a.label AS fl, b.label AS tl, "
            "coalesce(r.is_current, false) AS active, count(*) AS n",
            {"ns": ns},
        )
        return {(r["fl"], r["tl"], r["active"] is True): r["n"] for r in res.rows}

    async def catalog(self, ns: str) -> tuple[dict[str, int], dict[str, int]]:
        """Count a namespace's entities by stored type and its current relations between entities by type.

        @param ns (str): namespace.
        @return (tuple[dict[str, int], dict[str, int]]): the count of each entity type, and of each relation type.
        """
        entities = await self._run(
            "MATCH (n:N) WHERE n.ns = $ns AND n.label = $label AND json_valid(n.doc) "
            "RETURN json_extract(n.doc, 'type') AS t, count(*) AS n",
            {"ns": ns, "label": L_ENTITY},
        )
        relations = await self._run(
            "MATCH (a:N)-[r:R]->(b:N) WHERE a.ns = $ns AND b.ns = $ns AND a.label = $label AND b.label = $label "
            "AND r.is_current = true RETURN r.etype AS t, count(*) AS n",
            {"ns": ns, "label": L_ENTITY},
        )
        types: dict[str, int] = {}
        for row in entities.rows:
            value = row["t"]
            if isinstance(value, str) and value.startswith('"'):
                value = json.loads(value)
                if isinstance(value, str) and value:
                    types[value] = types.get(value, 0) + int(row["n"])
        return types, {r["t"]: int(r["n"]) for r in relations.rows if r["t"] is not None}

    async def count_nodes_by_ns(self, label: str) -> dict[str, int]:
        """Count the nodes of a label in each namespace.

        @param label (str): node label.
        @return (dict[str, int]): the count per namespace, for namespaces holding any.
        """
        query = self._on(label, "MATCH (n:N) WHERE n.label = $label RETURN n.ns AS ns, count(*) AS n")
        res = await self._run(query, {"label": label})
        return counts_by_ns(res.rows)

    async def count_edges_by_ns(self, from_label: str, to_label: str, *, current_only: bool = False) -> dict[str, int]:
        """Count the edges between two node labels in each namespace.

        @param from_label (str): source node label.
        @param to_label (str): destination node label.
        @param current_only (bool): count only current versions.
        @return (dict[str, int]): the count per namespace, for namespaces holding any.
        """
        current = " AND r.is_current = true" if current_only else ""
        res = await self._run(
            f"MATCH (a:N)-[r:R]->(b:N) WHERE a.label = $fl AND b.label = $tl{current} RETURN r.ns AS ns, count(*) AS n",
            {"fl": from_label, "tl": to_label},
        )
        return counts_by_ns(res.rows)

    async def delete_node(self, ns: str, label: str, id: str) -> None:
        await self.delete_nodes(ns, label, [id])

    async def _detach_delete(self, ns: str, label: str, pks: list[str]) -> None:
        """Detach-delete nodes by primary key, then the edge keys of the edges they touched.

        @param ns (str): namespace.
        @param label (str): the label of the nodes.
        @param pks (list[str]): the node primary keys.
        @return (None): nothing.
        """
        edges = await self._run(
            self._on(
                label, "MATCH (n:N)-[r:R]-(:N) WHERE n.pk IN $pks AND r.sid IS NOT NULL RETURN DISTINCT r.sid AS sid"
            ),
            {"pks": pks},
        )
        await self._run(self._on(label, "MATCH (n:N) WHERE n.pk IN $pks DETACH DELETE n"), {"pks": pks}, writes=True)
        await self._drop_edge_keys(ns, {r["sid"] for r in edges.rows})

    async def _drop_edge_keys(self, ns: str, sids: set[str]) -> None:
        """Delete the edge keys of deleted edges, keeping each one whose source still has an edge with its id.

        @param ns (str): namespace.
        @param sids (set[str]): the deleted edge ids.
        @return (None): nothing.
        """
        if not sids:
            return
        rows = [{"pk": _pk(ns, sid), "sid": sid} for sid in sorted(sids)]
        live = await self._run(
            "UNWIND $rows AS row MATCH (e:E {pk: row.pk}) WITH row, e.src AS src MATCH (a:N {pk: src})-[r:R]->(:N) "
            "WHERE r.ns = $ns AND r.sid = row.sid RETURN DISTINCT row.pk AS pk",
            {"rows": rows, "ns": ns},
        )
        kept = {r["pk"] for r in live.rows}
        doomed = [row["pk"] for row in rows if row["pk"] not in kept]
        if doomed:
            await self._run("MATCH (e:E) WHERE e.pk IN $pks DELETE e", {"pks": doomed}, writes=True)

    async def delete_nodes(self, ns: str, label: str, ids: list[str]) -> None:
        if ids:
            await self._detach_delete(ns, label, [_pk(ns, i) for i in ids])
            if label == L_ENTITY:
                await self._drop_keys(ns, ids)

    async def delete_nodes_by(self, ns: str, label: str, *, equals: dict) -> int:
        where = ["n.ns = $ns", "n.label = $label"]
        params: dict[str, Any] = {"ns": ns, "label": label}
        _where_doc_equals("n", equals, where, params)
        query = f"MATCH (n:N) WHERE {' AND '.join(where)} RETURN n.pk AS pk, n.id AS id"
        res = await self._run(self._on(label, query), params)
        pks = [r["pk"] for r in res.rows]
        if pks:
            await self._detach_delete(ns, label, pks)
            if label == L_ENTITY:
                await self._drop_keys(ns, [r["id"] for r in res.rows])
        return len(pks)

    async def create_edge(
        self, ns: str, type: str, from_label: str, from_id: str, to_label: str, to_id: str, props: dict
    ) -> bool:
        if not await self.node_exists(ns, from_label, from_id) or not await self.node_exists(ns, to_label, to_id):
            return False
        await self.create_edges(ns, from_label, to_label, [(type, from_id, to_id, props)])
        return True

    async def _by_sid(self, ns: str, id: str) -> dict | None:
        """Read an edge id's source node from the edge key table, or by a scan on a read-only file stored before it.

        @param ns (str): namespace.
        @param id (str): edge id.
        @return (dict | None): the parameters of a _BY_SID statement, or None when no edge has that id.
        """
        if self._edge_keys:
            res = await self._run("MATCH (e:E {pk:$pk}) RETURN e.src AS src", {"pk": _pk(ns, id)})
        else:
            res = await self._run(
                "MATCH (a:N)-[r:R]->(:N) WHERE r.ns = $ns AND r.sid = $sid RETURN a.pk AS src LIMIT 1",
                {"ns": ns, "sid": id},
            )
        return {"ns": ns, "sid": id, "src": res.rows[0]["src"]} if res.rows else None

    async def get_current_edge(self, ns: str, id: str) -> dict | None:
        params = await self._by_sid(ns, id)
        if params is None:
            return None
        res = await self._run(
            f"{_BY_SID} AND r.is_current = true "
            f"RETURN r.doc AS doc, r.sid AS stored_id, r.ns AS stored_ns, a.id AS fa, b.id AS tb, r.etype AS et",
            params,
        )
        return edge_row(res.rows[0]) if res.rows else None

    async def list_edge_versions(self, ns: str, id: str) -> list[dict]:
        params = await self._by_sid(ns, id)
        if params is None:
            return []
        res = await self._run(
            f"{_BY_SID} RETURN r.doc AS doc, r.sid AS stored_id, r.ns AS stored_ns, "
            "a.id AS fa, b.id AS tb, r.etype AS et, r.revision AS rev ORDER BY rev",
            params,
        )
        return [edge_row(r) for r in res.rows]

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
        order = {rid: i for i, rid in enumerate(ids)}
        stored = ids
        if self._edge_keys and ids:
            pks = {_pk(ns, rid): rid for rid in ids}
            stored = [pks[key] for key in sorted(await self._stored_edge_keys(list(pks)))]
        if not stored:
            return []
        where = ["r.ns = $ns", "r.sid IN $ids"]
        params: dict[str, Any] = {"ns": ns, "ids": stored}
        for alias, label in (("a", from_label), ("b", to_label)):
            if label is not None:
                where.append(f"{alias}.label = ${alias}_label")
                params[f"{alias}_label"] = label
        result = await self._run(
            f"MATCH (a:N)-[r:R]->(b:N) WHERE {' AND '.join(where)} "
            "RETURN r.doc AS doc, r.sid AS stored_id, r.ns AS stored_ns, a.id AS fa, b.id AS tb, r.etype AS et",
            params,
        )
        rows = [edge_row(row) for row in result.rows]
        return sorted(rows, key=lambda row: order[row["props"]["id"]])

    async def update_current_edge(self, ns: str, id: str, props: dict) -> None:
        require_keys(props)
        merged = await merged_current_edge(self, ns, id, props)
        params = await self._by_sid(ns, id)
        if merged is None or params is None:
            return
        assignments = ["r.doc = $doc"]
        params["doc"] = _jv(merged)
        for field in ("is_current", "revision"):
            if field in props:
                assignments.append(f"r.{field} = ${field}")
                params[field] = merged.get(field)
        await self._run(f"{_BY_SID} AND r.is_current = true SET {', '.join(assignments)}", params, writes=True)

    async def count_edges(self, ns: str, id: str) -> int:
        params = await self._by_sid(ns, id)
        if params is None:
            return 0
        res = await self._run(f"{_BY_SID} RETURN count(*) AS n", params)
        return count_of(res.rows)

    async def delete_edges(self, ns: str, id: str, revisions: list[int] | None = None) -> int:
        """Delete every version of an edge by id, or only some revisions, which keeps its key.

        @param ns (str): namespace.
        @param id (str): edge id.
        @param revisions (list[int] | None): the revisions to delete, or None for every version.
        @return (int): the number deleted.
        """
        params = await self._by_sid(ns, id)
        if params is None:
            return 0
        match = _BY_SID if revisions is None else f"{_BY_SID} AND r.revision IN $revs"
        if revisions is not None:
            params["revs"] = [int(r) for r in revisions]
        n = count_of((await self._run(f"{match} RETURN count(*) AS n", params)).rows)
        if n:
            await self._run(f"{match} DELETE r", params, writes=True)
        if revisions is None:
            await self._run("MATCH (e:E {pk:$pk}) DELETE e", {"pk": _pk(ns, id)}, writes=True)
        return n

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
        if skip > _MAX_SKIP:
            return []
        where = ["r.ns = $ns", "a.label = $fl"]
        params: dict[str, Any] = {"ns": ns, "fl": from_label}
        if to_label is not None:
            where.append("b.label = $tl")
            params["tl"] = to_label
        if current_only:
            where.append("r.is_current = true")
        if type is not None:
            where.append("r.etype = $etype")
            params["etype"] = type
        if from_id is not None:
            where.append("a.pk = $fpk")
            params["fpk"] = _pk(ns, from_id)
        if to_id is not None:
            where.append("b.pk = $tpk")
            params["tpk"] = _pk(ns, to_id)
        if from_in is not None:
            where.append("a.pk IN $fpks")
            params["fpks"] = [_pk(ns, i) for i in from_in]
        if to_in is not None:
            where.append("b.pk IN $tpks")
            params["tpks"] = [_pk(ns, i) for i in to_in]
        _where_doc_equals("r", equals, where, params)
        where_after("r.sid", id_gt, where, params)
        if order_by == "id":
            ob = "r.sid, r.revision"
        elif order_by == "revision":
            ob = "r.revision"
        else:
            ob = f"json_extract(r.doc, '{require_identifier(order_by, 'order_by')}')"
        match = "MATCH (a:N)-[r:R]->(b:N)"
        if from_id is not None:
            match = "MATCH (a:N {pk:$fpk})-[r:R]->(b:N)"
        elif to_id is not None:
            match = "MATCH (a:N)-[r:R]->(b:N {pk:$tpk})"
        elif from_in and to_in is None and len(set(from_in)) == 1:
            params["seek"] = params["fpks"][0]
            match = "MATCH (a:N {pk:$seek})-[r:R]->(b:N)"
        elif to_in and from_in is None and len(set(to_in)) == 1:
            params["seek"] = params["tpks"][0]
            match = "MATCH (a:N)-[r:R]->(b:N {pk:$seek})"
        res = await self._run(
            f"{match} WHERE {' AND '.join(where)} "
            f"RETURN r.doc AS doc, r.sid AS stored_id, r.ns AS stored_ns, a.id AS fa, b.id AS tb, r.etype AS et "
            f"ORDER BY {ob}, a.id, b.id, r.etype SKIP {int(skip)} LIMIT {int(limit)}",
            params,
        )
        return [edge_row(r) for r in res.rows]

    async def read_plan(self, ns: str, plan: StorePlan) -> tuple[str, dict[str, Any], list[dict]]:
        """Run a query plan. @param plan (StorePlan): it. @return (tuple[str, dict, list]): query, parameters, rows."""
        scope = "a.ns = $ns AND a.label = $label"
        if plan.relation:
            scope = "r.ns = $ns AND r.is_current = true AND a.label = $label AND b.label = $label"
        keyed: list[tuple[str, str, str, str | list[str]]] = [
            (a, "pk", op, _pk(ns, str(v))) if a != "r" and (field, op) == ("id", "eq") else (a, field, op, v)
            for a, field, op, v in plan.where
        ]
        where, items, tail, params = render_plan(plan._replace(where=keyed), scope, _plan_column)
        query = f"MATCH (a:N){'-[r:R]->(b:N)' if plan.relation else ''} WHERE {where} RETURN {items} {tail}"
        params = {"ns": ns, "label": L_ENTITY, **params}
        if "$escaped" in query:
            params.update(_UNESCAPE)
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
        order = (
            "" if order_by is None else f" ORDER BY json_extract(c.doc, '{require_identifier(order_by, 'order_by')}')"
        )
        res = await self._run(
            "MATCH (p:N {pk:$pk})-[r:R]->(c:N) "
            f"WHERE r.ns = $ns AND r.etype = $et AND c.label = $cl "
            f"RETURN c.doc AS doc, c.id AS stored_id, c.ns AS stored_ns{order}",
            {"pk": _pk(ns, parent_id), "ns": ns, "et": edge_type, "cl": child_label},
        )
        return docs(res.rows)

    async def delete_edges_touching_by_type(self, ns: str, label: str, id: str, type: str) -> None:
        params = {"pk": _pk(ns, id), "ns": ns, "et": type}
        sids: set[str] = set()
        for pattern in _BOTH_WAYS:
            res = await self._run(
                f"MATCH {pattern} WHERE r.ns = $ns AND r.etype = $et AND r.sid IS NOT NULL "
                "RETURN DISTINCT r.sid AS sid",
                params,
            )
            sids |= {r["sid"] for r in res.rows}
            await self._run(f"MATCH {pattern} WHERE r.ns = $ns AND r.etype = $et DELETE r", params, writes=True)
        await self._drop_edge_keys(ns, sids)


def _reset_after_fork() -> None:
    """Retire every store and database a forked child inherited, whose engine threads stayed in the parent.

    Closing or freeing an inherited database waits on those threads forever, so each one is kept alive to the end.

    @return (None): nothing.
    """
    _CACHE.lock = threading.Lock()
    stores = list(_LIVE)
    inherited = [*_DATABASES.values(), *(store._conn for store in stores)]
    for table in (_DATABASES, _DATABASE_OPTIONS, _HOLDS, _SAVERS, _LOCKS, _WRITE_LOCKS, _OPEN_STORES, _SCHEMA_GEN):
        table.clear()
    for store in stores:
        store._forked = store._closed = True
        store._lock, store._write_lock = QueueLock(), QueueLock()
    try:
        import ctypes
    except ImportError:  # pragma: no cover
        return
    for native in inherited:
        ctypes.pythonapi.Py_IncRef(ctypes.py_object(native))


if hasattr(os, "register_at_fork"):
    os.register_at_fork(after_in_child=_reset_after_fork)
