from __future__ import annotations

import asyncio
import errno
import hashlib
import json
import os
import pathlib
import random
import re
import sqlite3
import time
import weakref
from array import array
from collections.abc import Callable, Collection, Iterable, Iterator, Mapping
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager, closing, contextmanager, suppress
from functools import lru_cache, partial
from itertools import chain
from typing import Any, TypeVar, cast

from .._serde import L_CHUNK, L_ENTITY, L_EVIDENCE, L_SOURCE_VERSION, R_HAS_CHUNK
from ..errors import (
    StoreError,
    TransientError,
    ValidationError,
    inconsistent_snapshot,
    mask_uri,
    missing_store,
    split_scheme,
    stored_data_error,
)
from ..ids import quote_label, require_identifier
from ..models import CypherResult, JsonValue
from ..protocols import StorePlan
from ..retrieval import (
    _PASSAGE_CACHE,
    PassageIndex,
    PassageRow,
    PassageRows,
    answer_keys,
    holds_spelling,
    passage_words,
)
from ._cypher import AutoCommitStore, check_busy_timeout, entity_keys, require_keys
from ._docrows import docs, edge_row, first_doc, merged_current_edge, parse_doc
from ._plans import render_plan

_T = TypeVar("_T")

__all__ = ["SQLiteStore"]

_LIVE: weakref.WeakSet[SQLiteStore] = weakref.WeakSet()

_SCHEMA = (
    "CREATE TABLE IF NOT EXISTS nodes(ns TEXT NOT NULL, id TEXT NOT NULL, label TEXT NOT NULL, doc TEXT NOT NULL, "
    "PRIMARY KEY(ns, id))",
    "CREATE INDEX IF NOT EXISTS nodes_label ON nodes(label, ns, id)",
    "CREATE TABLE IF NOT EXISTS edges(seq INTEGER PRIMARY KEY, ns TEXT NOT NULL, sid TEXT, etype TEXT NOT NULL, "
    "from_id TEXT NOT NULL, to_id TEXT NOT NULL, is_current INTEGER, revision INTEGER, doc TEXT NOT NULL)",
    "CREATE INDEX IF NOT EXISTS edges_sid ON edges(ns, sid, revision)",
    "CREATE INDEX IF NOT EXISTS edges_from ON edges(ns, from_id, etype)",
    "CREATE INDEX IF NOT EXISTS edges_to ON edges(ns, to_id, etype)",
)
_KEY_SCHEMA = (
    "CREATE TABLE IF NOT EXISTS entity_keys(ns TEXT NOT NULL, key TEXT NOT NULL, id TEXT NOT NULL, "
    "PRIMARY KEY(ns, key, id)) WITHOUT ROWID",
    "CREATE INDEX IF NOT EXISTS entity_keys_id ON entity_keys(ns, id)",
    "CREATE TRIGGER IF NOT EXISTS nodes_drop_keys AFTER DELETE ON nodes "
    "BEGIN DELETE FROM entity_keys WHERE ns = old.ns AND id = old.id; END",
)
_DIRTY = (
    "INSERT INTO entity_terms_v5_dirty(ns, id) SELECT {0}.ns, {0}.id WHERE NOT EXISTS "
    "(SELECT 1 FROM entity_terms_v5_dirty WHERE ns = {0}.ns AND id = {0}.id);"
)
_TERMS = (
    *(
        f"DROP TABLE IF EXISTS {name}{part}"
        for name in ("entity_terms", "entity_terms_v2", "entity_terms_v3", "entity_terms_v4", "entity_terms_v5")
        for part in ("", "_dirty")
    ),
    *(
        f"DROP TRIGGER IF EXISTS {name}_{event}"
        for name in ("entity_terms", "entity_terms_v2", "entity_terms_v3", "entity_terms_v4", "entity_terms_v5")
        for event in ("insert", "update", "delete")
    ),
    "CREATE TABLE entity_terms_v5(ns TEXT NOT NULL, key TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(ns, key, id)) "
    "WITHOUT ROWID",
    "CREATE INDEX entity_terms_v5_id ON entity_terms_v5(ns, id)",
    "CREATE TABLE entity_terms_v5_dirty(ns TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(ns, id)) WITHOUT ROWID",
    f"CREATE TRIGGER entity_terms_v5_insert AFTER INSERT ON nodes WHEN NEW.label = '{L_ENTITY}' "
    f"BEGIN {_DIRTY.format('NEW')} END",
    f"CREATE TRIGGER entity_terms_v5_update AFTER UPDATE ON nodes WHEN OLD.label = '{L_ENTITY}' OR NEW.label = "
    f"'{L_ENTITY}' BEGIN {_DIRTY.format('OLD')} {_DIRTY.format('NEW')} END",
    f"CREATE TRIGGER entity_terms_v5_delete AFTER DELETE ON nodes WHEN OLD.label = '{L_ENTITY}' "
    f"BEGIN {_DIRTY.format('OLD')} END",
)
_TERM_NAMES = frozenset(
    {
        "entity_terms_v5",
        "entity_terms_v5_dirty",
        "entity_terms_v5_insert",
        "entity_terms_v5_update",
        "entity_terms_v5_delete",
    }
)
_WORD_DIRTY = (
    "INSERT INTO passage_chunks_v3_dirty(ns, id) SELECT {0}.ns, {0}.{1} WHERE NOT EXISTS "
    "(SELECT 1 FROM passage_chunks_v3_dirty WHERE ns = {0}.ns AND id = {0}.{1});"
)
_WORDS_WAIT = "SELECT count(*) AS n FROM passage_chunks_v3_dirty WHERE ns = ?"
_WORDS_OF = (
    "(SELECT sum(w.value) OVER (PARTITION BY o.chunk ORDER BY w.key) AS no, o.chunk AS chunk FROM passage_orders_v3 o, "
    "json_each('[' || o.words || ']') w WHERE o.chunk IN (SELECT no FROM passage_chunks_v3 WHERE {0}))"
)
_PART = 1024
_PARTS = "IN (SELECT no FROM passage_parts_v3)"
_WORD_DROP = (
    f"DELETE FROM passage_words_v3 WHERE (part, word, chunk) IN (SELECT chunk / {_PART}, no, chunk FROM {_WORDS_OF})",
    f"DELETE FROM passage_parts_v3 WHERE no IN (SELECT no / {_PART} FROM passage_chunks_v3 WHERE {{0}}) "
    "AND NOT EXISTS (SELECT 1 FROM passage_words_v3 w WHERE w.part = passage_parts_v3.no)",
    f"DELETE FROM passage_vocabulary_v3 WHERE no IN (SELECT no FROM {_WORDS_OF}) "
    f"AND NOT EXISTS (SELECT 1 FROM passage_words_v3 w WHERE w.part {_PARTS} AND w.word = passage_vocabulary_v3.no)",
    "DELETE FROM passage_orders_v3 WHERE chunk IN (SELECT no FROM passage_chunks_v3 WHERE {0})",
    "DELETE FROM passage_chunks_v3 WHERE {0}",
    "DELETE FROM passage_chunks_v3_dirty WHERE {0}",
)
_LIVE_VERSION = f"label = '{L_SOURCE_VERSION}' AND json_extract(doc, '$.replaced_at') IS NULL"
_CURRENT = (
    "FROM passage_chunks_v3 WHERE ns = ? AND version IN "
    f"(SELECT id FROM nodes INDEXED BY passage_versions_v3 WHERE ns = ? AND {_LIVE_VERSION})"
)
_WORDS = (
    f"CREATE INDEX passage_versions_v3 ON nodes(ns, id) WHERE {_LIVE_VERSION}",
    "CREATE TABLE passage_chunks_v3(no INTEGER PRIMARY KEY AUTOINCREMENT, ns TEXT NOT NULL, id TEXT NOT NULL, "
    "version TEXT, identity BLOB NOT NULL, quoted BLOB NOT NULL, body BLOB NOT NULL, "
    "length INTEGER NOT NULL, UNIQUE(ns, id))",
    "CREATE TABLE passage_salt_v3(salt BLOB NOT NULL)",
    "INSERT INTO passage_salt_v3 VALUES (randomblob(16))",
    "CREATE TABLE passage_parts_v3(no INTEGER PRIMARY KEY)",
    "CREATE TABLE passage_words_v3(part INTEGER NOT NULL, word INTEGER NOT NULL, chunk INTEGER NOT NULL, "
    "n INTEGER NOT NULL, first INTEGER NOT NULL, PRIMARY KEY(part, word, chunk)) WITHOUT ROWID",
    "CREATE TABLE passage_vocabulary_v3(no INTEGER PRIMARY KEY AUTOINCREMENT, word INTEGER NOT NULL UNIQUE)",
    "CREATE TABLE passage_orders_v3(chunk INTEGER PRIMARY KEY, words TEXT NOT NULL, stems BLOB NOT NULL)",
    "CREATE TABLE passage_chunks_v3_dirty(ns TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(ns, id)) WITHOUT ROWID",
    f"CREATE TRIGGER passage_chunks_v3_insert AFTER INSERT ON nodes WHEN NEW.label = '{L_CHUNK}' "
    f"BEGIN {_WORD_DIRTY.format('NEW', 'id')} END",
    f"CREATE TRIGGER passage_chunks_v3_update AFTER UPDATE ON nodes WHEN '{L_CHUNK}' IN (OLD.label, NEW.label) AND "
    "(OLD.ns, OLD.id, OLD.label, OLD.doc) <> (NEW.ns, NEW.id, NEW.label, NEW.doc) "
    f"BEGIN {_WORD_DIRTY.format('OLD', 'id')} {_WORD_DIRTY.format('NEW', 'id')} END",
    f"CREATE TRIGGER passage_chunks_v3_delete AFTER DELETE ON nodes WHEN OLD.label = '{L_CHUNK}' "
    f"BEGIN {'; '.join(_WORD_DROP).format('ns = OLD.ns AND id = OLD.id')}; END",
    f"CREATE TRIGGER passage_chunks_v3_link AFTER INSERT ON edges WHEN NEW.etype = '{R_HAS_CHUNK}' "
    f"BEGIN {_WORD_DIRTY.format('NEW', 'to_id')} END",
    f"CREATE TRIGGER passage_chunks_v3_unlink AFTER DELETE ON edges WHEN OLD.etype = '{R_HAS_CHUNK}' "
    f"BEGIN {_WORD_DIRTY.format('OLD', 'to_id')} END",
    "CREATE TRIGGER passage_chunks_v3_relink AFTER UPDATE OF ns, etype, from_id, to_id ON edges "
    f"WHEN '{R_HAS_CHUNK}' IN (OLD.etype, NEW.etype) "
    f"BEGIN {_WORD_DIRTY.format('OLD', 'to_id')} {_WORD_DIRTY.format('NEW', 'to_id')} END",
    f"INSERT INTO passage_chunks_v3_dirty(ns, id) SELECT ns, id FROM nodes WHERE label = '{L_CHUNK}'",
)
_WORD_INDEX = int(re.findall(r"passage_words_v(\d+)", " ".join(_WORDS))[0])
_WORD_DROPS = tuple(
    f"DROP {kind} IF EXISTS {name.replace(f'_v{_WORD_INDEX}', f'_v{version}')}"
    for version in range(1, _WORD_INDEX + 1)
    for kind, name in re.findall(r"CREATE (TABLE|INDEX|TRIGGER) (\w+)", " ".join(_WORDS))
)
_WORD_NAMES = frozenset(re.findall(r"CREATE (?:TABLE|INDEX|TRIGGER) (\w+)", " ".join(_WORDS)))
_KEYS_OF = (
    "SELECT DISTINCT {} j.key AS key FROM ({}) s LEFT JOIN json_each(CASE WHEN s.p <> '{{}}' AND json_valid(s.p) "
    "AND json_type(s.p) = 'object' THEN s.p ELSE '{{}}' END) j ON 1"
)
_EDGES = "SELECT r.doc AS doc, r.sid AS stored_id, r.ns AS stored_ns, r.from_id AS fa, r.to_id AS tb, r.etype AS et"
_NODES = "SELECT n.doc AS doc, n.id AS stored_id, n.ns AS stored_ns"
_JOIN = "edges r JOIN nodes a ON a.ns = r.ns AND a.id = r.from_id JOIN nodes b ON b.ns = r.ns AND b.id = r.to_id"
_PLAN_OPS = {"in": "{} IN (SELECT value FROM json_each({}))", "starts_with": "instr({}, {}) = 1"}
_INDEXED = ("source_id", "target_id")
_PROPERTY_INDEXES = tuple(
    f"CREATE INDEX IF NOT EXISTS nodes_{key} ON nodes(label, json_extract(doc, '$.{key}'))" for key in _INDEXED
)
_SCHEMA_NAMES = frozenset(re.findall(r"EXISTS (\w+)", " ".join((*_SCHEMA, *_PROPERTY_INDEXES, *_KEY_SCHEMA))))
_READONLY = "attempt to write a readonly database"
_BATCH = 500
_LOAD_BATCH = 125
_ROWS = 200
_BUSY_MS = 5000
_NO_CYPHER = "the sqlite store cannot run Cypher; it has no Cypher engine, so read through the typed calls"


_jv = json.JSONEncoder(ensure_ascii=False, default=str).encode


def _path(key: str, what: str = "property name") -> str:
    return "$." + require_identifier(key, what)


def _prop(alias: str, key: str, what: str = "property name") -> str:
    return f"json_extract({alias}.doc, '{_path(key, what)}')"


def _plan_column(alias: str, field: str) -> str:
    """Find where a query plan field is stored. @return (str): the expression."""
    column = {"id": "sid", "type": "etype"}.get(field) if alias == "r" else {"id": "id"}.get(field)
    return _prop(alias, field) if column is None else f"{alias}.{column}"


def _gaps(numbers: Iterable[int]) -> str:
    """Write numbers in ascending order as the first one and the differences, which _WORDS_OF adds up again.

    @param numbers (Iterable[int]): different positive numbers.
    @return (str): the first number and the differences, with commas between them.
    """
    ordered = sorted(numbers)
    return ",".join(str(b - a) for a, b in zip([0, *ordered], ordered, strict=False))


def _narrow(order: bytes, words: int) -> bytes:
    """Pack a chunk's stem ids into 16 bits each when they fit; wider ones get one more byte, so the length is odd.

    @param order (bytes): the stem ids as unsigned 32-bit integers.
    @param words (int): how many different stems the chunk has.
    @return (bytes): the packed ids, with 0xFFFF between sentences.
    """
    if words >= 0xFFFF:
        return order + b"\0"
    ids = array("I")
    ids.frombytes(order)
    return array("H", [i & 0xFFFF for i in ids]).tobytes()


def _widen(packed: bytes) -> bytes:
    """Undo _narrow.

    @param packed (bytes): the stored stem ids.
    @return (bytes): them as unsigned 32-bit integers.
    """
    if len(packed) % 2:
        return packed[:-1]
    ids = array("H")
    ids.frombytes(packed)
    return array("I", [0xFFFFFFFF if i == 0xFFFF else i for i in ids]).tobytes()


def _marks(values: list[Any]) -> str:
    return ", ".join("?" * len(values))


@lru_cache(maxsize=1024)
def _values(rows: int, columns: int) -> str:
    """The placeholders of a multi-row insert. @return (str): one parenthesized group per row."""
    return ", ".join([f"({', '.join('?' * columns)})"] * rows)


def _flag(value: object) -> int | None:
    return None if value is None else int(bool(value))


def _where_equals(alias: str, equals: dict | None, where: list[str], params: list[Any]) -> None:
    """Add one JSON equality clause per filter entry, in sorted key order.

    @param alias (str): the table alias whose doc column is filtered.
    @param equals (dict | None): the property filter.
    @param where (list[str]): the clauses to extend.
    @param params (list[Any]): the parameters to extend.
    @return (None): nothing.
    """
    for key, value in sorted((equals or {}).items()):
        if value is None:
            where.append(f"json_type({alias}.doc, ?) = 'null'")
            params.append(_path(key))
        elif isinstance(value, dict | list):
            where.append(f"{_prop(alias, key)} = json(?)")
            params.append(_jv(value))
        else:
            where.append(f"{_prop(alias, key)} = ?")
            params.append(value)


def _nodes_from(indexed: frozenset[str], equals: dict | None, any_of: dict | None) -> str:
    """The FROM clause of a node read, pinned to the property index of the first indexed key it filters on,
    else to the label index unless it filters on ids.

    @param indexed (frozenset[str]): the keys whose property index exists in the file.
    @param equals (dict | None): property name to required value.
    @param any_of (dict | None): property name to accepted values.
    @return (str): the clause.
    """
    filtered = {k for k, v in (equals or {}).items() if v is not None and not isinstance(v, dict | list)}
    filtered.update(k for k, v in (any_of or {}).items() if v)
    key = next((k for k in _INDEXED if k in filtered and k in indexed), None)
    if key is not None:
        return f"nodes n INDEXED BY nodes_{key}"
    if "id" in filtered:
        return "nodes n"
    return "nodes n INDEXED BY nodes_label"


def _while_locked(call: Callable[[], _T], timeout_ms: int = _BUSY_MS) -> _T:
    """Run a call, retrying it after a short random pause while the file is locked, until the busy timeout runs out.

    @param call (Callable[[], _T]): the work, which may raise a locked error at once instead of waiting.
    @param timeout_ms (int): how long to keep retrying, in milliseconds.
    @return (_T): its result.
    """
    deadline = time.monotonic() + timeout_ms / 1000
    while True:
        try:
            return call()
        except (sqlite3.OperationalError, TransientError) as exc:
            locked = isinstance(exc, TransientError) or "database is locked" in str(exc)
            if not locked or time.monotonic() >= deadline:
                raise
        time.sleep(random.uniform(0.001, 0.02))


def _seconds_text(seconds: float) -> str:
    """Render a seconds value for error messages: Python's float text without a trailing .0.

    @param seconds (float): the value in seconds.
    @return (str): its text.
    """
    text = repr(seconds)
    return text[:-2] if text.endswith(".0") else text


def _busy_ms(busy_timeout: float) -> int:
    """Convert the busy_timeout setting in seconds to the milliseconds SQLite takes.

    @param busy_timeout (float): seconds a writer waits for the file lock; 0 waits not at all.
    @return (int): the timeout in milliseconds.
    """
    return 2_147_483_647 if busy_timeout > 2_147_483.647 else int(round(busy_timeout * 1000))


def _checkpoint_every(execute: Callable[[str], sqlite3.Cursor], megabytes: int) -> None:
    """Set how large the log grows before SQLite copies it into the file, whatever page size the file has.

    @param execute (Callable[[str], sqlite3.Cursor]): runs one statement on the connection.
    @param megabytes (int): the log size.
    @return (None): nothing.
    """
    pages = (megabytes << 20) // execute("PRAGMA page_size").fetchone()[0]
    execute(f"PRAGMA wal_autocheckpoint = {pages}")


def _connect(path: str, read_only: bool = False, busy_ms: int = 5000) -> sqlite3.Connection:
    """Open the store's one connection, on the worker thread that runs all its statements.

    @param path (str): the database file, or ":memory:".
    @param read_only (bool): open an existing file read-only, so SQLite refuses every write.
    @param busy_ms (int): how long a writer waits for the file lock, in milliseconds.
    @return (sqlite3.Connection): the connection; a file opened to write uses WAL, synchronous NORMAL, secure_delete.
    """
    target = pathlib.Path(path).as_uri() + "?mode=ro" if read_only else path
    conn = sqlite3.connect(target, isolation_level=None, check_same_thread=False, uri=read_only)
    conn.execute(f"PRAGMA busy_timeout = {busy_ms}")
    if path != ":memory:" and not read_only:
        conn.execute("PRAGMA page_size = 4096")
        _while_locked(lambda: conn.execute("PRAGMA journal_mode = WAL"), busy_ms)
        conn.execute("PRAGMA synchronous = NORMAL")
        _checkpoint_every(conn.execute, 32)
        conn.execute("PRAGMA cache_size = -16384")
        conn.execute("PRAGMA secure_delete = ON")
    conn.row_factory = sqlite3.Row
    return conn


def holds_nodes(path: str) -> bool:
    """Whether a SQLite file holds a graph; one that cannot be read counts as holding one.

    @param path (str): the existing file.
    @return (bool): False when it has no nodes table or no node.
    """
    try:
        with closing(sqlite3.connect(pathlib.Path(path).as_uri() + "?mode=rw", uri=True)) as conn:
            return bool(conn.execute("SELECT EXISTS(SELECT 1 FROM nodes)").fetchone()[0])
    except sqlite3.Error as exc:
        return "no such table" not in str(exc)


def _order(alias: str, column: str, order_by: str) -> str:
    """The ORDER BY term for an id column or a document property, nulls last as Cypher sorts them.

    @param alias (str): the table alias.
    @param column (str): the column that order_by "id" sorts on.
    @param order_by (str): "id" or a property name.
    @return (str): the term.
    """
    if order_by == "id":
        return f"{alias}.{column}"
    term = _prop(alias, order_by, "order_by")
    return f"{term} IS NULL, {term}"


class SQLiteStore(AutoCommitStore):
    query_labels = ()
    isolates_processes = True
    waits_for_writers = True
    page_rows = 8000
    _worker: ThreadPoolExecutor | None = None
    _conn: Any = None

    def __init__(self, path: str = "selfgraph.sqlite", *, read_only: bool = False, busy_timeout: float = 5.0) -> None:
        """Open a SQLite store on a file path, or ":memory:" for a database that lives only in this store.

        @param path (str): the database file, created with its folder when missing unless read_only is set.
        @param read_only (bool): open an existing file read-only, so every write raises read_only_store.
        @param busy_timeout (float): seconds a statement waits for another writer's lock before write_conflict;
            0 waits not at all.
        @return (None): nothing.
        """
        self.busy_timeout = check_busy_timeout(busy_timeout)
        if split_scheme(path)[0]:
            raise StoreError(
                f"SQLiteStore takes a local path, not the server URI {mask_uri(path)!r}; pass a file path for SQLite",
                code="invalid_setting",
                field="uri",
            )
        if "\x00" in path:
            raise ValidationError("path cannot hold a NUL character", field="uri")
        path = os.path.expanduser(path) or ":memory:"
        self._read_only = read_only and path != ":memory:"
        self.path = path if path == ":memory:" else os.path.abspath(path)
        self._indexed: frozenset[str] = frozenset()
        self._keyed = False
        self._termed = False
        self._worded = False
        self._chunked: dict[str, int] = {}
        self._unindexed: dict[str, int] = {}
        self._passages: tuple[tuple[str, int, int], PassageRows] | None = None
        self._vocabulary: tuple[tuple[str, int, int], tuple[list[dict], list[dict]]] | None = None
        self._pool()
        _LIVE.add(self)

    def _pool(self) -> ThreadPoolExecutor:
        """Return the store's one worker thread, starting it and opening the connection on it when there is none.

        @return (ThreadPoolExecutor): the worker.
        """
        if self._worker is None:
            if self._conn is None and self._read_only and not os.path.exists(self.path):
                raise missing_store(f"no store exists at {self.path!r}", "uri")
            worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="selfgraph-sqlite")
            try:
                if self._conn is None:
                    if self.path != ":memory:" and not self._read_only:
                        os.makedirs(os.path.dirname(self.path), exist_ok=True)
                    self._conn = worker.submit(
                        _connect, self.path, self._read_only, _busy_ms(self.busy_timeout)
                    ).result()
            except (OSError, sqlite3.Error) as exc:
                worker.shutdown(wait=False)
                reason = str(exc)
                if isinstance(exc, OSError):
                    failed = errno.errorcode.get(exc.errno or 0, type(exc).__name__)
                    reason = f"cannot create directory {os.path.dirname(self.path)!r} ({failed})"
                raise StoreError(
                    f"could not open SQLite database {self.path!r}: {reason}", code="store_unreachable"
                ) from exc
            self._worker = worker
        return self._worker

    def _after_fork(self) -> None:
        """Drop the worker thread and write queue a fork left behind, and a file's connection, which the child reopens.

        @return (None): nothing.
        """
        self._worker = None
        self._vocabulary = None
        self._passages = None
        self.__dict__.pop("_write_lock", None)
        if self.path != ":memory:":
            self._conn = None

    async def _off(self, fn: Callable[..., _T], *args: object) -> _T:
        """Run SQLite work on this store's one worker thread, so a long write never blocks the event loop.

        @param fn (Callable[..., _T]): the synchronous work.
        @param args (object): its arguments.
        @return (_T): its result.
        """
        self._require_open()
        return await asyncio.get_running_loop().run_in_executor(self._pool(), partial(fn, *args))

    async def _settle(self, fn: Callable[..., _T], *args: object, undo: Callable[[], Any] | None = None) -> _T:
        """Run SQLite work on the worker so a cancel cannot drop it, undoing it if a cancel came after it returned True.

        @param fn (Callable[..., _T]): the synchronous work.
        @param args (object): its arguments.
        @param undo (Callable[[], Any] | None): work that reverses fn, run when a cancel arrives after fn returned True.
        @return (_T): its result.
        """
        self._require_open()
        work = asyncio.get_running_loop().run_in_executor(self._pool(), partial(fn, *args))
        try:
            return await asyncio.shield(work)
        except asyncio.CancelledError:
            await asyncio.wait([work])
            if undo is not None and work.exception() is None and work.result() is True:
                await self._settle(undo)
            raise

    def _execute(self, sql: str, params: list[Any] | tuple | dict[str, Any] = ()) -> sqlite3.Cursor:
        """Run one statement, turning a SQLite failure into a StoreError.

        @param sql (str): the statement.
        @param params (list[Any] | tuple | dict[str, Any]): positional or named parameters.
        @return (sqlite3.Cursor): the cursor, with rowcount for a write.
        """
        self._require_open()
        return self._sqlite(self._conn.execute, sql, params)

    def _sqlite(self, call: Callable[..., _T], *args: object) -> _T:
        """Run one sqlite3 call, raising TransientError for a locked database and StoreError for any other failure."""
        try:
            return call(*args)
        except sqlite3.Error as exc:
            if "database is locked" in str(exc):
                raise TransientError(
                    f"SQLite database {self.path!r} is locked by another writer; wait longer with busy_timeout "
                    f"(currently {_seconds_text(self.busy_timeout)} seconds)",
                    code="write_conflict",
                ) from None
            if _READONLY in str(exc):
                raise StoreError(
                    "SQLite statement failed: this SQLite database is open read-only and refuses writes",
                    code="read_only_store",
                ) from None
            raise StoreError(f"SQLite statement failed: {exc}") from None

    def _fetch(self, sql: str, params: list[Any] | tuple | dict[str, Any] = ()) -> list[dict]:
        return [dict(row) for row in self._execute(sql, params).fetchall()]

    async def _rows(self, sql: str, params: list[Any] | tuple | dict[str, Any] = ()) -> list[dict]:
        return await self._off(self._fetch, sql, params)

    async def _write(self, sql: str, params: list[Any] | tuple = ()) -> int:
        return await self._off(lambda: self._execute(sql, params).rowcount)

    def _has(self, ns: str, label: str, id: str) -> bool:
        return bool(self._fetch("SELECT 1 AS x FROM nodes WHERE ns = ? AND id = ? AND label = ?", (ns, id, label)))

    def _begin(self) -> bool:
        """Open a SQLite transaction unless one is already open, which the caller then joins.

        A writer that saves many texts frees the file only for a few milliseconds between two, which SQLite's own wait
        misses, since it looks every 100 ms. So this looks more often.

        @return (bool): True when this call opened it.
        """
        self._require_open()
        if self._conn.in_transaction:
            return False
        wait = self._conn.execute("PRAGMA busy_timeout").fetchone()[0]
        self._conn.execute("PRAGMA busy_timeout = 0")
        try:
            _while_locked(partial(self._sqlite, self._conn.execute, "BEGIN IMMEDIATE"), wait)
        finally:
            self._conn.execute(f"PRAGMA busy_timeout = {wait}")
        return True

    def _end(self, commit: bool) -> None:
        """Commit or roll back the open transaction unless the store was closed meanwhile.

        @param commit (bool): True to commit, False to roll back.
        @return (None): nothing.
        """
        if not self._closed:
            self._sqlite(self._conn.commit if commit else self._conn.rollback)

    @contextmanager
    def _atomic(self) -> Iterator[None]:
        """Run the statements inside as one SQLite transaction, joining one that is already open.

        @return (Iterator[None]): a context that commits on clean exit and rolls back on error.
        """
        began = self._begin()
        try:
            yield
        except BaseException:
            if began:
                self._end(False)
            raise
        if began:
            self._end(True)

    @contextmanager
    def _snapshot(self) -> Iterator[bool]:
        """Let the reads inside see the file as it is at the first one, whatever another process commits meanwhile.

        @return (Iterator[bool]): a context, True when no transaction was open, so nothing read can be rolled back.
        """
        settled = not self._conn.in_transaction
        if settled:
            self._execute("BEGIN")
        try:
            yield settled
        finally:
            if settled:
                self._end(True)

    @asynccontextmanager
    async def transaction(self):
        """Run one write group at a time as a SQLite transaction, so an insert is all-or-nothing.

        Once it is saved, the word index gets one batch for each full batch of chunks this store wrote since the last
        one, so a long document pays for its own words and a short one after it does not. A failure there is left to
        the next read, so it never fails or repeats the saved write.

        @return (AsyncIterator[SQLiteStore]): this store, committed on clean exit and rolled back on error.
        """
        written: dict[str, int] = {}
        async with super().transaction():
            began = await self._settle(self._begin, undo=partial(self._end, False))
            try:
                yield self
            except BaseException:
                if began:
                    self._chunked = {}
                    await self._settle(self._end, False)
                raise
            if began:
                await self._settle(self._end, True)
                written, self._chunked = self._chunked, written
        for ns, count in written.items():
            self._unindexed[ns] = self._unindexed.get(ns, 0) + count
            while self._unindexed.get(ns, 0) >= _LOAD_BATCH:
                self._unindexed[ns] -= _LOAD_BATCH
                indexed = False
                with suppress(Exception):
                    async with super().transaction():
                        indexed = await self._off(self._index_load_batch, ns)
                if not indexed:
                    self._unindexed.pop(ns, None)

    @asynccontextmanager
    async def read_snapshot(self):
        """Read the file on a connection of its own, in one read transaction, so every read sees one committed state.

        Writers go on meanwhile. An in-memory database has one connection, so it is copied first and the copy is read.

        @return (AsyncIterator[SQLiteStore]): the store to read from; raises StoreError with code
            inconsistent_snapshot inside a write on the same in-memory database.
        """
        self._require_open()
        memory = self.path == ":memory:"
        if memory and self._joins():
            raise inconsistent_snapshot(type(self).__name__, in_write=True)
        reader = SQLiteStore(self.path, read_only=True, busy_timeout=self.busy_timeout)
        try:
            if memory:
                async with self._turn():
                    await self._settle(self._sqlite, self._conn.backup, reader._conn)
            else:
                await reader._off(reader._execute, "BEGIN")
                await reader._off(reader._fetch, "SELECT 1 FROM sqlite_master LIMIT 1")
            yield reader
        finally:
            await reader.close()

    async def run_cypher(
        self, query: str, params: Mapping[str, JsonValue] | None = None, **limits: object
    ) -> CypherResult:
        raise StoreError(_NO_CYPHER, code="unsupported_read")

    def _schema_names(self) -> set[str]:
        return {r["name"] for r in self._fetch("SELECT name FROM sqlite_master")}

    def _ensure_schema(self) -> set[str]:
        """Create any missing tables and indexes, skipping optional ones on a read-only file, and key earlier entities.

        @return (set[str]): the table and index names, read without the write lock when none is missing.
        """
        names = self._schema_names()
        if names >= _SCHEMA_NAMES | _TERM_NAMES | _WORD_NAMES:
            return names
        with self._atomic():
            for stmt in _SCHEMA:
                self._execute(stmt)
            for stmt in (*_PROPERTY_INDEXES, *_KEY_SCHEMA):
                try:
                    self._execute(stmt)
                except StoreError as exc:
                    if exc.code != "read_only_store":
                        raise
            if "entity_keys" not in names and "nodes_drop_keys" in self._schema_names():
                for ns, id, doc in self._execute(
                    "SELECT ns, id, doc FROM nodes WHERE label = ?", (L_ENTITY,)
                ).fetchall():
                    with suppress(ValueError):
                        self._write_keys(ns, {id: json.loads(doc)})
            if _TERM_NAMES - self._schema_names():
                try:
                    self._create_terms()
                except StoreError as exc:
                    if exc.code != "read_only_store":
                        raise
            if _WORD_NAMES - self._schema_names():
                try:
                    for stmt in (*_WORD_DROPS, *_WORDS):
                        self._execute(stmt)
                except StoreError as exc:
                    if exc.code != "read_only_store":
                        raise
        return self._schema_names()

    def _insert(self, into: str, rows: list[tuple], conflict: str = "") -> None:
        """Insert rows a block per statement, since a statement per row costs more than the row.

        @param into (str): the table and its columns.
        @param rows (list[tuple]): one value per column.
        @param conflict (str): the ON CONFLICT clause, or "" for none.
        @return (None): nothing.
        """
        for at in range(0, len(rows), _ROWS):
            block = rows[at : at + _ROWS]
            values = _values(len(block), len(block[0]))
            self._execute(f"INSERT INTO {into} VALUES {values}{conflict}", list(chain.from_iterable(block)))

    def _index_entities(self, ns: str, entities: Mapping[str, dict]) -> None:
        """Replace the lookup-key and answer-key rows of some entities, so neither table needs a scan to be read.

        @param ns (str): namespace.
        @param entities (Mapping[str, dict]): the encoded entity properties by id, at most one batch.
        @return (None): nothing.
        """
        if self._keyed:
            self._write_keys(ns, entities)
        if self._termed:
            self._write_terms(ns, entities)

    def _write_keys(self, ns: str, entities: Mapping[str, dict]) -> None:
        """Replace the key rows of some entities, one per lookup key, so entities_matching reads them without a scan.

        @param ns (str): namespace.
        @param entities (Mapping[str, dict]): the encoded entity properties by id, at most one batch.
        @return (None): nothing.
        """
        self._replace_rows("entity_keys", ns, {id: set(entity_keys(props)) for id, props in entities.items()})

    def _replace_rows(self, table: str, ns: str, keys: Mapping[str, Collection[str]]) -> None:
        """Give some entities new rows in a key table, touching only the rows that differ.

        @param table (str): the key table, with the columns ns, key, and id.
        @param ns (str): namespace.
        @param keys (Mapping[str, Collection[str]]): the keys each entity has now, by entity id.
        @return (None): nothing.
        """
        ids = list(keys)
        held = self._fetch(f"SELECT key, id FROM {table} WHERE ns = ? AND id IN ({_marks(ids)})", [ns, *ids])
        stored = {(row["key"], row["id"]) for row in held}
        wanted = {(key, id) for id, own in keys.items() for key in own}
        gone = sorted(stored - wanted)
        for at in range(0, len(gone), _ROWS):
            block = gone[at : at + _ROWS]
            self._execute(
                f"DELETE FROM {table} WHERE (ns, key, id) IN (VALUES {_values(len(block), 3)})",
                [value for key, id in block for value in (ns, key, id)],
            )
        self._insert(f"{table}(ns, key, id)", [(ns, key, id) for key, id in sorted(wanted - stored)])

    def _create_schema(self) -> None:
        """Set up the schema, rechecking it between lock attempts so processes opening a new file at once pass."""
        self._execute("PRAGMA busy_timeout = 0")
        try:
            names = _while_locked(self._ensure_schema, _busy_ms(self.busy_timeout))
        finally:
            self._execute(f"PRAGMA busy_timeout = {_busy_ms(self.busy_timeout)}")
        self._indexed = frozenset(key for key in _INDEXED if f"nodes_{key}" in names)
        self._keyed = "nodes_drop_keys" in names
        self._termed = names >= _TERM_NAMES
        self._worded = names >= _WORD_NAMES

    def _create_terms(self) -> None:
        """Create the answer-key table, filled from the stored entities, and the triggers that mark changed entities."""
        for stmt in _TERMS:
            self._execute(stmt)
        for row in self._fetch("SELECT ns, id, doc FROM nodes WHERE label = ?", (L_ENTITY,)):
            self._write_terms(row["ns"], {row["id"]: json.loads(row["doc"])})

    def _write_terms(self, ns: str, entities: Mapping[str, dict]) -> None:
        """Replace some entities' rows in the answer-key table with the keys of their names.

        @param ns (str): namespace.
        @param entities (Mapping[str, dict]): the encoded entity properties by id, at most one batch.
        @return (None): nothing.
        """
        keys = {}
        for id, props in entities.items():
            names = [props.get("name"), *(props.get("aliases") or [])]
            keys[id] = set(answer_keys(n for n in names if isinstance(n, str)))
        self._replace_rows("entity_terms_v5", ns, keys)
        ids = list(entities)
        self._execute(f"DELETE FROM entity_terms_v5_dirty WHERE ns = ? AND id IN ({_marks(ids)})", [ns, *ids])

    def _drop_terms(self, ns: str, ids: list[str]) -> None:
        """Delete some entities' rows from the answer-key table and its table of changed entities.

        @param ns (str): namespace.
        @param ids (list[str]): entity ids, at most one batch.
        @return (None): nothing.
        """
        for table in ("entity_terms_v5", "entity_terms_v5_dirty"):
            self._execute(f"DELETE FROM {table} WHERE ns = ? AND id IN ({_marks(ids)})", [ns, *ids])

    def _refresh_terms(self, ns: str) -> bool:
        """Re-key the entities of a namespace that a writer changed without updating the answer-key and key tables.

        @param ns (str): namespace.
        @return (bool): False when changed entities remain because the file is read-only or locked.
        """
        if not self._fetch("SELECT 1 AS x FROM entity_terms_v5_dirty WHERE ns = ? LIMIT 1", (ns,)):
            return True
        try:
            with self._atomic():
                for row in self._fetch(
                    "SELECT d.id AS id, n.doc AS doc FROM entity_terms_v5_dirty d LEFT JOIN nodes n "
                    "ON n.ns = d.ns AND n.id = d.id AND n.label = ? WHERE d.ns = ?",
                    (L_ENTITY, ns),
                ):
                    if row["doc"] is None:
                        props = {}
                    else:
                        try:
                            props = json.loads(row["doc"])
                        except json.JSONDecodeError:
                            raise stored_data_error({"id": row["id"], "ns": ns}) from None
                        if not isinstance(props, dict):
                            raise stored_data_error({"id": row["id"], "ns": ns})
                    if self._keyed:
                        self._write_keys(ns, {row["id"]: props})
                    if row["doc"] is None:
                        self._drop_terms(ns, [row["id"]])
                    else:
                        self._write_terms(ns, {row["id"]: props})
        except StoreError as exc:
            if isinstance(exc, TransientError) or exc.code == "read_only_store":
                return False
            raise
        return True

    def _drop_words(self, ns: str, ids: list[str]) -> None:
        """Take some chunks and their words out of the word index and its table of changed chunks.

        @param ns (str): namespace.
        @param ids (list[str]): chunk ids, at most one batch.
        @return (None): nothing.
        """
        for stmt in _WORD_DROP:
            self._execute(stmt.format(f"ns = ? AND id IN ({_marks(ids)})"), [ns, *ids])

    def _word_keys(self, words: Iterable[str]) -> dict[str, int]:
        """Number word stems for the word index, so the file never holds a readable word there.

        @param words (Iterable[str]): the word stems.
        @return (dict[str, int]): each stem's 48-bit digest, salted per file; the same in both SDKs.
        """
        salted = hashlib.sha256(self._fetch("SELECT salt FROM passage_salt_v3")[0]["salt"])
        keys = {}
        for word in words:
            digest = salted.copy()
            digest.update(word.encode("utf-8", "surrogatepass"))
            keys[word] = int.from_bytes(digest.digest()[:6], "big")
        return keys

    def _index_load_batch(self, ns: str) -> bool:
        """Index one batch of a namespace's new and changed chunks during a load, without counting those that wait.

        @param ns (str): namespace.
        @return (bool): False when the word index is missing, or the file is read-only or locked.
        """
        return self._worded and self._index_batch(ns, _LOAD_BATCH)

    def _index_batch(self, ns: str, size: int) -> bool:
        """Index the words of one batch of a namespace's new and changed chunks, in one transaction.

        The word table is kept in parts of consecutive chunks, so a batch rewrites pages of the last part only and not
        all over the table. SQLite copies its log back to the file less often meanwhile.

        @param ns (str): namespace.
        @param size (int): the most chunks to index.
        @return (bool): False when changed chunks remain because the file is read-only or locked.
        """
        sql = (
            "SELECT d.id AS id, n.doc AS doc, (SELECT e.from_id FROM edges e WHERE e.ns = d.ns AND e.to_id = d.id AND "
            "e.etype = ? LIMIT 1) AS version FROM (SELECT ns, id FROM passage_chunks_v3_dirty WHERE ns = ? LIMIT ?) d "
            "LEFT JOIN nodes n ON n.ns = d.ns AND n.id = d.id AND n.label = ?"
        )
        _checkpoint_every(self._execute, 64)
        try:
            with self._atomic():
                rows = self._fetch(sql, (R_HAS_CHUNK, ns, size, L_CHUNK))
                self._drop_words(ns, [r["id"] for r in rows])
                self._write_words(ns, [(r["id"], r["version"], r["doc"]) for r in rows if r["doc"] is not None])
        except StoreError as exc:
            if isinstance(exc, TransientError) or exc.code == "read_only_store":
                return False
            raise
        finally:
            if not self._closed:
                _checkpoint_every(self._execute, 32)
        return True

    def _write_words(self, ns: str, rows: list[tuple[str, str | None, str]]) -> None:
        """Add chunks to the word index.

        @param ns (str): namespace.
        @param rows (list[tuple[str, str | None, str]]): each chunk's id, source version id, and stored document.
        @return (None): nothing.
        """
        counted: list[tuple[int, dict[str, int], bytes]] = []
        for id, version, doc in rows:
            props = parse_doc({"doc": doc, "stored_id": id, "stored_ns": ns})
            text = (props.get("text") or "").strip()
            if not text:
                continue
            length, counts, order, digests = passage_words(props.get("section") or "", text)
            row = self._execute(
                "INSERT INTO passage_chunks_v3(ns, id, version, identity, quoted, body, length) "
                "VALUES (?, ?, ?, ?, ?, ?, ?)",
                (ns, id, version, *digests, length),
            )
            counted.append((cast(int, row.lastrowid), counts, order))
        numbers = self._number_words({word for _, counts, _ in counted for word in counts})
        words = (
            (no // _PART, numbers[word], no, n, at)
            for no, counts, _ in counted
            for at, (word, n) in enumerate(counts.items())
        )
        orders = (
            (no, _gaps(numbers[word] for word in counts), _narrow(order, len(counts))) for no, counts, order in counted
        )
        parts = [(part,) for part in sorted({no // _PART for no, counts, _ in counted if counts})]
        self._sqlite(self._conn.executemany, "INSERT OR IGNORE INTO passage_parts_v3 VALUES (?)", parts)
        self._sqlite(self._conn.executemany, "INSERT INTO passage_words_v3 VALUES (?, ?, ?, ?, ?)", sorted(words))
        self._sqlite(self._conn.executemany, "INSERT INTO passage_orders_v3 VALUES (?, ?, ?)", orders)

    def _word_numbers(self, words: Iterable[str]) -> dict[str, int]:
        """Look up the short numbers of some word stems in the word index.

        @param words (Iterable[str]): the word stems.
        @return (dict[str, int]): the number of each stem the index holds.
        """
        keys = self._word_keys(words)
        wanted = list(keys.values())
        found: dict[int, int] = {}
        for i in range(0, len(wanted), _BATCH):
            batch = wanted[i : i + _BATCH]
            sql = f"SELECT word, no FROM passage_vocabulary_v3 WHERE word IN ({_marks(batch)})"
            found.update((r["word"], r["no"]) for r in self._fetch(sql, batch))
        return {word: found[key] for word, key in keys.items() if key in found}

    def _number_words(self, words: set[str]) -> dict[str, int]:
        """Give each word stem a short number, adding the stems the word index does not hold yet.

        @param words (set[str]): the word stems.
        @return (dict[str, int]): each stem's number.
        """
        found = self._word_numbers(words)
        new = words - found.keys()
        rows = [(key,) for key in sorted(set(self._word_keys(new).values()))]
        self._sqlite(self._conn.executemany, "INSERT INTO passage_vocabulary_v3(word) VALUES (?)", rows)
        return found | self._word_numbers(new)

    def _state(self, ns: str) -> tuple[str, int, int]:
        """Name the state of the file for a namespace's cached reads.

        @param ns (str): namespace.
        @return (tuple[str, int, int]): the namespace and two counters; this connection's writes move one of them and
            the commits of every other connection, in this process or another, move the other.
        """
        version, changes = self._execute("SELECT data_version, total_changes() FROM pragma_data_version").fetchone()
        return ns, version, changes

    def _current_passages(self, ns: str, settled: bool) -> PassageRows:
        """Read the chunks of the source versions no newer one replaced, or reuse the last read until a write.

        @param ns (str): namespace.
        @param settled (bool): from _snapshot; rows read inside an open transaction are not kept, as it may roll back.
        @return (PassageRows): the chunks by number; at most _PASSAGE_CACHE of one namespace are kept.
        """
        state = self._state(ns)
        if self._passages is not None and self._passages[0] == state:
            return self._passages[1]
        self._passages = None
        sql = f"SELECT no, id, version, identity, quoted, body, length {_CURRENT}"
        rows = PassageRows((r[0], PassageRow(*r)) for r in self._execute(sql, (ns, ns)))
        more = self._execute("SELECT 1 FROM passage_chunks_v3 LIMIT 1 OFFSET ?", (2 * len(rows),))
        rows.others = more.fetchone() is not None
        if settled and len(rows) <= _PASSAGE_CACHE:
            self._passages = state, rows
        return rows

    async def passage_index(self, ns: str, words: list[str]) -> PassageIndex | None:
        """Read the word index, or give None for good once a newer release removed it to build its own.

        @param ns (str): namespace.
        @param words (list[str]): the word stems.
        @return (PassageIndex | None): the chunks and the counts, or None to read every chunk instead.
        """
        try:
            return await self._read_index(ns, words) if self._worded else None
        except StoreError as exc:
            if "no such table: passage_" not in str(exc):
                raise
            self._worded = False
            return None

    async def _read_index(self, ns: str, words: list[str]) -> PassageIndex | None:
        """Read the chunks of the source versions no newer one replaced, and where some word stems stand in them.

        Each batch waits its turn in the write queue, so it never joins a transaction of another task, whose rollback
        would take the indexed rows along. Writes run between the batches of the chunks that waited at the start. One
        last turn indexes what those writes added, so a busy writer cannot keep a search waiting. The read checks for
        waiting chunks in the same job, so none is missing.

        @param ns (str): namespace.
        @param words (list[str]): the word stems.
        @return (PassageIndex | None): the chunks and the counts, or None when the word index is missing or stale.
        """

        def batches() -> int:
            return -(-self._fetch(_WORDS_WAIT, (ns,))[0]["n"] // _BATCH)

        def read() -> PassageIndex | None:
            with self._snapshot() as settled:
                if batches():
                    return None
                chunks = self._current_passages(ns, settled)
                own, params = (f" AND +chunk IN (SELECT no {_CURRENT})", (ns, ns)) if chunks.others else ("", ())
                held: dict[str, dict[int, tuple[int, int]]] = {}
                for word, number in self._word_numbers(words).items():
                    sql = f"SELECT chunk, first, n FROM passage_words_v3 WHERE part {_PARTS} AND word = ?{own}"
                    found = {no: (first, n) for no, first, n in self._execute(sql, (number, *params)) if no in chunks}
                    if found:
                        held[word] = found
                return chunks, held

        if (index := await self._off(read)) is not None:
            return index
        for _ in range(await self._off(batches) - 1):
            async with super().transaction():
                if not await self._off(self._index_batch, ns, _BATCH):
                    return None
        async with super().transaction():
            for _ in range(await self._off(batches)):
                if not await self._off(self._index_batch, ns, _BATCH):
                    return None
            self._unindexed.pop(ns, None)
            return await self._off(read)

    async def passage_holders(self, ns: str, names: list[list[str]], most: int) -> list[set[int]]:
        """Find the current chunks of the word index that hold every word of a name, from its rarest word's rows.

        @param ns (str): namespace.
        @param names (list[list[str]]): each name's word stems, at least one.
        @param most (int): stop reading a name's chunks after one more than this.
        @return (list[set[int]]): the chunk numbers per name.
        """
        counted = f"SELECT count(*) FROM (SELECT 1 FROM passage_words_v3 WHERE part {_PARTS} AND word = ? LIMIT 1000)"
        holding = f"SELECT w.chunk FROM passage_words_v3 w WHERE w.part {_PARTS} AND w.word = ?"
        also = (
            " AND EXISTS (SELECT 1 FROM passage_words_v3 o WHERE o.part = w.part AND o.word = ? AND o.chunk = w.chunk)"
        )
        current = (
            " AND EXISTS (SELECT 1 FROM passage_chunks_v3 c JOIN nodes n INDEXED BY passage_versions_v3 "
            f"ON n.ns = c.ns AND n.id = c.version AND {_LIVE_VERSION} WHERE c.no = w.chunk AND c.ns = ?)"
        )

        def read() -> list[set[int]]:
            with self._snapshot():
                kept = self._passages if self._passages is not None and self._passages[0] == self._state(ns) else None
                numbers = self._word_numbers({w for name in names for w in name})
                paired = {word for name in names if len(name) > 1 for word in name}
                held = {w: self._execute(counted, (no,)).fetchone()[0] for w, no in numbers.items() if w in paired}
                found: list[set[int]] = []
                for name in names:
                    chunks: set[int] = set()
                    found.append(chunks)
                    if not numbers.keys() >= set(name):
                        continue
                    words = [numbers[word] for word in sorted(name, key=lambda word: (held.get(word, 0), word))]
                    sql = f"{holding}{also * (len(words) - 1)}"
                    rows = self._execute(sql, words) if kept else self._execute(sql + current, [*words, ns])
                    for (no,) in rows:
                        if kept is None or no in kept[1]:
                            chunks.add(no)
                            if len(chunks) > most:
                                break
                    rows.close()
                return found

        return await self._off(read)

    async def evidence_sources(self, ns: str, ids: list[str], unlisted: list[str]) -> dict[str, set[str]]:
        """List the sources of some facts and entities whose evidence is current or outlived its source version.

        @param ns (str): namespace.
        @param ids (list[str]): the entity, relation, preference, and decision ids.
        @param unlisted (list[str]): the source versions that mark evidence without a source.
        @return (dict[str, set[str]]): the source ids of each id that has such evidence.
        """
        index = "INDEXED BY nodes_target_id " if "target_id" in self._indexed else ""
        found: dict[str, set[str]] = {}

        def read() -> None:
            for at in range(0, len(ids), _BATCH):
                batch = ids[at : at + _BATCH]
                for row in self._fetch(
                    "SELECT DISTINCT e.target AS target, e.source AS source FROM (SELECT DISTINCT "
                    "json_extract(doc, '$.target_id') AS target, json_extract(doc, '$.source_id') AS source, "
                    f"json_extract(doc, '$.source_version') AS version FROM nodes {index}"
                    f"WHERE label = ? AND json_extract(doc, '$.target_id') IN ({_marks(batch)}) AND ns = ?) e "
                    f"WHERE coalesce(e.version, '') NOT IN ({_marks(unlisted)}) AND NOT EXISTS (SELECT 1 FROM nodes v "
                    "WHERE v.ns = ? AND v.id = e.version AND v.label = ? "
                    "AND json_extract(v.doc, '$.replaced_at') IS NOT NULL)",
                    [L_EVIDENCE, *batch, ns, *unlisted, ns, L_SOURCE_VERSION],
                ):
                    found.setdefault(row["target"], set()).add(row["source"])

        await self._off(read)
        return found

    async def relation_counts(self, ns: str, ids: list[str], most: int) -> dict[str, int]:
        """Count the current relations of some entities, one between an entity and itself once.

        @param ns (str): namespace.
        @param ids (list[str]): the entity ids.
        @param most (int): stop counting an entity's outgoing or incoming relations here.
        @return (dict[str, int]): the count of each entity, exact when it is below most.
        """
        side = (
            f"(SELECT count(*) FROM (SELECT 1 FROM {_JOIN} WHERE r.ns = ? AND {{0}} = wanted.id AND r.is_current = 1 "
            f"AND a.label = '{L_ENTITY}' AND b.label = '{L_ENTITY}' {{1}} LIMIT ?))"
        )
        both = side.format("r.from_id", "") + " + " + side.format("r.to_id", "AND r.from_id != r.to_id")

        def read() -> dict[str, int]:
            counts = {}
            for at in range(0, len(ids), _BATCH):
                batch = ids[at : at + _BATCH]
                sql = f"WITH wanted(id) AS (VALUES {_values(len(batch), 1)}) SELECT id, {both} AS n FROM wanted"
                counts.update((row["id"], row["n"]) for row in self._fetch(sql, [*batch, ns, most, ns, most]))
            return counts

        return await self._off(read)

    async def passage_orders(self, chunks: list[int]) -> dict[int, bytes]:
        """Read the stem order of some chunks of the word index.

        @param chunks (list[int]): the chunk numbers, from passage_index.
        @return (dict[int, bytes]): each chunk's stem ids in text order, as retrieval.passage_words packs them.
        """
        found: dict[int, bytes] = {}
        for i in range(0, len(chunks), _BATCH):
            batch = chunks[i : i + _BATCH]
            rows = await self._rows(
                f"SELECT chunk, stems FROM passage_orders_v3 WHERE chunk IN ({_marks(batch)})", batch
            )
            found.update((r["chunk"], _widen(r["stems"])) for r in rows)
        return found

    async def initialize(self) -> None:
        await self._off(self._create_schema)

    async def close(self) -> None:
        """Close the connection on the worker, or directly once interpreter shutdown has stopped the worker.

        @return (None): nothing.
        """
        if self._closed:
            return
        if self._conn is not None:
            try:
                await self._off(self._conn.close)
            except RuntimeError:
                self._conn.close()
        self._closed = True
        if self._worker is not None:
            self._worker.shutdown(wait=False)

    async def get_node(self, ns: str, label: str, id: str) -> dict | None:
        return first_doc(
            await self._rows(f"{_NODES} FROM nodes n WHERE ns = ? AND id = ? AND label = ?", (ns, id, label))
        )

    async def node_exists(self, ns: str, label: str, id: str) -> bool:
        return await self._off(self._has, ns, label, id)

    async def nodes_exist(self, ns: str, label: str, ids: list[str]) -> set[str]:
        """Return which of the given ids exist as nodes with this label.

        @param ns (str): namespace.
        @param label (str): node label.
        @param ids (list[str]): candidate node ids.
        @return (set[str]): the ids that exist.
        """
        ids = list(dict.fromkeys(ids))
        found: set[str] = set()
        for i in range(0, len(ids), _BATCH):
            batch = ids[i : i + _BATCH]
            sql = f"SELECT id FROM nodes WHERE ns = ? AND label = ? AND id IN ({_marks(batch)})"
            rows = await self._rows(sql, [ns, label, *batch])
            found.update(r["id"] for r in rows)
        return found

    async def upsert_node(self, ns: str, label: str, id: str, props: dict, *, extra_label: str | None = None) -> None:
        await self.upsert_nodes(ns, label, [(id, props)], extra_label=extra_label)

    async def upsert_typed_nodes(self, ns: str, label: str, by_type: Mapping[str, list[tuple[str, dict]]]) -> None:
        """Merge the nodes of several types in one call, since the node table has no second label to group them by.

        @param ns (str): namespace.
        @param label (str): node label.
        @param by_type (Mapping[str, list[tuple[str, dict]]]): (node id, properties) pairs by type.
        @return (None): nothing.
        """
        for type in by_type:
            quote_label(type)
        await self.upsert_nodes(ns, label, [row for rows in by_type.values() for row in rows])

    async def upsert_nodes(
        self, ns: str, label: str, rows: list[tuple[str, dict]], *, extra_label: str | None = None
    ) -> None:
        """Merge many nodes by namespace and id in one transaction, replacing each stored document.

        @param ns (str): namespace.
        @param label (str): node label.
        @param rows (list[tuple[str, dict]]): (node id, properties) pairs.
        @param extra_label (str | None): validated only; the node table has no second label.
        @return (None): nothing.
        """
        if extra_label is not None:
            quote_label(extra_label)
        for _, props in rows:
            require_keys(props)

        def write() -> None:
            with self._atomic():
                for at in range(0, len(rows), _ROWS):
                    batch = rows[at : at + _ROWS]
                    self._insert(
                        "nodes(ns, id, label, doc)",
                        [(ns, id, label, _jv(props)) for id, props in batch],
                        " ON CONFLICT(ns, id) DO UPDATE SET label = excluded.label, doc = excluded.doc",
                    )
                    if label == L_ENTITY:
                        self._index_entities(ns, dict(batch))
                if label == L_CHUNK:
                    self._chunked[ns] = self._chunked.get(ns, 0) + len(rows)

        await self._off(write)

    async def create_edges(
        self, ns: str, from_label: str, to_label: str, rows: list[tuple[str, str, str, dict]]
    ) -> None:
        """Write edges between existing nodes; a row with an id and a revision replaces that version in place.

        @param ns (str): namespace.
        @param from_label (str): source node label.
        @param to_label (str): destination node label.
        @param rows (list[tuple[str, str, str, dict]]): (edge type, source id, destination id, properties) rows.
        @return (None): nothing.
        """
        for *_, props in rows:
            require_keys(props)
        await self._off(self._write_edges, ns, from_label, to_label, rows)

    def _existing_nodes(self, ns: str, label: str, ids: list[str]) -> set[str]:
        """Return which of the given ids exist as nodes with this label, in batches of one query each.

        @param ns (str): namespace.
        @param label (str): node label.
        @param ids (list[str]): candidate node ids.
        @return (set[str]): the ids that exist.
        """
        found: set[str] = set()
        unique = list(dict.fromkeys(ids))
        for i in range(0, len(unique), _BATCH):
            batch = unique[i : i + _BATCH]
            found.update(
                r["id"]
                for r in self._fetch(
                    f"SELECT id FROM nodes WHERE ns = ? AND label = ? AND id IN ({_marks(batch)})",
                    [ns, label, *batch],
                )
            )
        return found

    def _write_edges(self, ns: str, from_label: str, to_label: str, rows: list[tuple[str, str, str, dict]]) -> None:
        with self._atomic():
            from_ok = self._existing_nodes(ns, from_label, [from_id for _, from_id, _, _ in rows])
            to_ok = self._existing_nodes(ns, to_label, [to_id for _, _, to_id, _ in rows])

            def version_key(sid: object, rev: object, from_id: str, to_id: str) -> tuple[Any, Any, str, str]:
                """Key one edge version as the edges table stores it, so a text revision matches its integer row."""
                if isinstance(rev, str) and rev.lstrip("-").isdigit():
                    rev = int(rev)
                return (sid, rev, from_id, to_id)

            versioned = {
                version_key(props.get("id"), props.get("revision"), from_id, to_id)
                for _, from_id, to_id, props in rows
                if props.get("id") is not None
                and props.get("revision") is not None
                and from_id in from_ok
                and to_id in to_ok
            }
            held: set[tuple[Any, Any, str, str]] = set()
            pairs = list(versioned)
            for i in range(0, len(pairs), 200):
                batch = pairs[i : i + 200]
                marks = ", ".join("(?, ?, ?, ?)" for _ in batch)
                held.update(
                    (r["sid"], r["revision"], r["from_id"], r["to_id"])
                    for r in self._fetch(
                        "SELECT sid, revision, from_id, to_id FROM edges "
                        f"WHERE ns = ? AND (sid, revision, from_id, to_id) IN (VALUES {marks})",
                        [ns, *(value for pair in batch for value in pair)],
                    )
                )
            updates: list[tuple] = []
            inserts: list[tuple] = []
            seen: set[tuple[Any, Any, str, str]] = set()
            for type, from_id, to_id, props in rows:
                if from_id not in from_ok or to_id not in to_ok:
                    continue
                sid, rev = props.get("id"), props.get("revision")
                isc, doc = _flag(props.get("is_current")), _jv(props)
                key = version_key(sid, rev, from_id, to_id)
                if sid is not None and rev is not None and (key in held or key in seen):
                    updates.append((type, isc, doc, ns, sid, rev, from_id, to_id))
                else:
                    inserts.append((ns, sid, type, from_id, to_id, isc, rev, doc))
                    if sid is not None and rev is not None:
                        seen.add(key)
            if inserts:
                self._sqlite(
                    self._conn.executemany,
                    "INSERT INTO edges(ns, sid, etype, from_id, to_id, is_current, revision, doc) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    inserts,
                )
            if updates:
                self._sqlite(
                    self._conn.executemany,
                    "UPDATE edges SET etype = ?, is_current = ?, doc = ? "
                    "WHERE ns = ? AND sid = ? AND revision = ? AND from_id = ? AND to_id = ?",
                    updates,
                )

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
        """Read the nodes of a label matching the filters, in order and one page at a time.

        @param ns (str): namespace.
        @param label (str): node label.
        @param equals (dict | None): property name to required value.
        @param any_of (dict | None): property name to accepted values.
        @param order_by (str): "id" or a property name.
        @param skip (int): rows to skip.
        @param limit (int): most rows to return.
        @param id_gt (str | None): the id to resume after.
        @return (list[dict]): the node properties.
        """
        where = ["n.ns = ?", "n.label = ?"]
        params: list[Any] = [ns, label]
        _where_equals("n", equals, where, params)
        any_of = {key: list(values) for key, values in (any_of or {}).items()}
        for key, values in sorted(any_of.items()):
            if not values:
                where.append("0")
            elif require_identifier(key) == "id":
                where.append(f"n.id IN ({_marks(values)})")
                params += values
            else:
                where.append(f"{_prop('n', key)} IN ({_marks(values)})")
                params += values
        if id_gt is not None:
            where.append("n.id > ?")
            params.append(id_gt)
        sql = f"{_NODES} FROM {_nodes_from(self._indexed, equals, any_of)} WHERE {' AND '.join(where)}"
        sql += f" ORDER BY {_order('n', 'id', order_by)}, n.id LIMIT ? OFFSET ?"
        return docs(await self._rows(sql, [*params, int(limit), int(skip)]))

    async def entities_matching(self, ns: str, keys: Iterable[str]) -> list[dict]:
        """Read the entities sharing a lookup key with some keys, through the key table instead of a scan.

        @param ns (str): namespace.
        @param keys (Iterable[str]): the keys, as resolution.lookup_keys derives them.
        @return (list[dict]): the matching entities' properties, or every entity when the key table is missing or stale.
        """
        if not self._keyed or (self._termed and not await self._off(self._refresh_terms, ns)):
            return docs(await self._rows(f"{_NODES} FROM nodes n WHERE n.ns = ? AND n.label = ?", (ns, L_ENTITY)))
        keys = sorted(set(keys))
        found: dict[str, dict] = {}
        for i in range(0, len(keys), _BATCH):
            batch = keys[i : i + _BATCH]
            sql = (
                f"{_NODES} FROM nodes n WHERE n.ns = ? AND n.label = ? AND n.id IN "
                f"(SELECT k.id FROM entity_keys k WHERE k.ns = ? AND k.key IN ({_marks(batch)}))"
            )
            found.update((d["id"], d) for d in docs(await self._rows(sql, [ns, L_ENTITY, ns, *batch])))
        return list(found.values())

    async def answer_candidates(self, ns: str, keys: list[str], every: bool) -> list[dict]:
        """Read the entities holding any, or every, of some retrieval.answer_keys keys, through the answer-key table.

        @param ns (str): namespace.
        @param keys (list[str]): the keys.
        @param every (bool): keep only the entities holding every key, which then fit in one batch.
        @return (list[dict]): the entities' properties, every entity when the answer-key table is missing or stale.
        """
        if not self._termed or not await self._off(self._refresh_terms, ns):
            return await self.match_nodes(ns, L_ENTITY, limit=-1)
        found: list[dict] = []
        for i in range(0, len(keys), _BATCH):
            batch = keys[i : i + _BATCH]
            held = f" GROUP BY t.id HAVING count(DISTINCT t.key) = {len(set(batch))}" if every else ""
            sql = (
                f"{_NODES} FROM nodes n WHERE n.ns = ? AND n.label = ? AND n.id IN "
                f"(SELECT t.id FROM entity_terms_v5 t WHERE t.ns = ? AND t.key IN ({_marks(batch)}){held})"
            )
            found += docs(await self._rows(sql, [ns, L_ENTITY, ns, *batch]))
        return found

    async def value_candidates(self, ns: str, spellings: list[list[str]]) -> list[dict]:
        """Read the entities whose properties hold every spelling of some list, folding each row's text inside SQLite.

        @param ns (str): namespace.
        @param spellings (list[list[str]]): lists of folded word starts.
        @return (list[dict]): the entities' properties.
        """
        held = "json_extract(n.doc, '$.properties_json')"
        sql = f"{_NODES} FROM nodes n WHERE n.ns = ? AND n.label = ? AND {held} <> '{{}}' AND holds_spelling({held})"

        def read() -> list[dict]:
            self._sqlite(self._conn.create_function, "holds_spelling", 1, partial(holds_spelling, spellings))
            return self._fetch(sql, [ns, L_ENTITY])

        return docs(await self._off(read))

    async def answer_vocabulary(self, ns: str) -> dict[str, list]:
        """Read the distinct entity types, current relation types, and property keys of a namespace in SQL.

        @param ns (str): namespace.
        @return (dict[str, list]): types as [type, placeholder] pairs, relation_types between entities, and the
            property keys of every entity and current relation between entities.
        """
        nodes, edges = await self._off(self._vocabulary_rows, ns)
        return {
            "types": list(dict.fromkeys((r["type"], r["placeholder"]) for r in nodes)),
            "relation_types": list(dict.fromkeys(r["type"] for r in edges)),
            "keys": list(dict.fromkeys(r["key"] for r in (*nodes, *edges) if r["key"] is not None)),
        }

    def _vocabulary_rows(self, ns: str) -> tuple[list[dict], list[dict]]:
        """Reuse the last namespace's vocabulary until this or another connection writes.

        @param ns (str): namespace.
        @return (tuple[list[dict], list[dict]]): the entity and relation vocabulary rows.
        """
        key = None
        if not self._conn.in_transaction:
            key = self._state(ns)
            if self._vocabulary is not None and self._vocabulary[0] == key:
                return self._vocabulary[1]
        nodes = self._fetch(
            _KEYS_OF.format(
                "s.type AS type, s.placeholder AS placeholder,",
                "SELECT json_extract(doc, '$.type') AS type, json_extract(doc, '$.placeholder') AS placeholder, "
                "json_extract(doc, '$.properties_json') AS p FROM nodes WHERE ns = ? AND label = ?",
            ),
            (ns, L_ENTITY),
        )
        edges = self._fetch(
            _KEYS_OF.format(
                "s.type AS type,",
                f"SELECT r.etype AS type, json_extract(r.doc, '$.properties_json') AS p FROM {_JOIN} "
                "WHERE r.ns = ? AND a.label = ? AND b.label = ? AND r.is_current = 1",
            ),
            (ns, L_ENTITY, L_ENTITY),
        )
        rows = nodes, edges
        if key is not None:
            self._vocabulary = key, rows
        return rows

    async def count_nodes_in_ns(self, ns: str, label: str) -> int:
        """Count nodes of one label in a namespace.

        @param ns (str): namespace to read.
        @param label (str): node label.
        @return (int): node count.
        """
        rows = await self._rows("SELECT count(*) AS n FROM nodes WHERE ns = ? AND label = ?", (ns, label))
        return rows[0]["n"]

    async def count_edge_versions_in_ns(self, ns: str) -> dict[tuple[str, str, bool], int]:
        """Group one namespace's edges by endpoint labels and current status.

        @param ns (str): namespace to read.
        @return (dict): counts keyed by source label, target label and whether the version is current.
        """
        rows = await self._rows(
            f"SELECT a.label AS fl, b.label AS tl, r.is_current IS 1 AS active, count(*) AS n FROM {_JOIN} "
            "WHERE r.ns = ? GROUP BY a.label, b.label, active",
            (ns,),
        )
        return {(r["fl"], r["tl"], bool(r["active"])): r["n"] for r in rows}

    async def catalog(self, ns: str) -> tuple[dict[str, int], dict[str, int]]:
        """Count a namespace's entities by stored type and its current relations between entities by type.

        @param ns (str): namespace.
        @return (tuple[dict[str, int], dict[str, int]]): the count of each entity type, and of each relation type.
        """
        entities = await self._rows(
            "SELECT CASE WHEN json_valid(doc) THEN json_extract(doc, '$.type') END AS t, count(*) AS n "
            "FROM nodes WHERE ns = ? AND label = ? GROUP BY t",
            (ns, L_ENTITY),
        )
        relations = await self._rows(
            f"SELECT r.etype AS t, count(*) AS n FROM {_JOIN} WHERE r.ns = ? AND a.label = ? AND b.label = ? "
            "AND r.is_current = 1 GROUP BY r.etype",
            (ns, L_ENTITY, L_ENTITY),
        )
        return (
            {r["t"]: r["n"] for r in entities if isinstance(r["t"], str)},
            {r["t"]: r["n"] for r in relations if r["t"] is not None},
        )

    async def count_nodes_by_ns(self, label: str) -> dict[str, int]:
        """Count the nodes of a label in each namespace.

        @param label (str): node label.
        @return (dict[str, int]): the count per namespace that holds any.
        """
        rows = await self._rows("SELECT ns, count(*) AS n FROM nodes WHERE label = ? GROUP BY ns", (label,))
        return {r["ns"]: r["n"] for r in rows}

    async def count_edges_by_ns(self, from_label: str, to_label: str, *, current_only: bool = False) -> dict[str, int]:
        """Count the edges between two node labels in each namespace.

        @param from_label (str): source node label.
        @param to_label (str): destination node label.
        @param current_only (bool): count only current versions.
        @return (dict[str, int]): the count per namespace that holds any.
        """
        current = " AND r.is_current = 1" if current_only else ""
        rows = await self._rows(
            f"SELECT r.ns AS ns, count(*) AS n FROM {_JOIN} WHERE a.label = ? AND b.label = ?{current} GROUP BY r.ns",
            (from_label, to_label),
        )
        return {r["ns"]: r["n"] for r in rows}

    async def delete_node(self, ns: str, label: str, id: str) -> None:
        await self.delete_nodes(ns, label, [id])

    async def delete_nodes(self, ns: str, label: str, ids: list[str]) -> None:
        def delete() -> None:
            with self._atomic():
                for i in range(0, len(ids), _BATCH):
                    batch = ids[i : i + _BATCH]
                    marks = _marks(batch)
                    for end in ("from_id", "to_id"):
                        self._execute(f"DELETE FROM edges WHERE ns = ? AND {end} IN ({marks})", [ns, *batch])
                    self._execute(f"DELETE FROM nodes WHERE ns = ? AND id IN ({marks})", [ns, *batch])
                    if self._termed:
                        self._drop_terms(ns, batch)

        await self._off(delete)

    async def delete_nodes_by(self, ns: str, label: str, *, equals: dict) -> int:
        """Delete the nodes of a label matching exact property values, with their edges.

        @param ns (str): namespace.
        @param label (str): node label.
        @param equals (dict): property name to required value.
        @return (int): the number of nodes deleted.
        """
        where = ["n.ns = ?", "n.label = ?"]
        params: list[Any] = [ns, label]
        _where_equals("n", equals, where, params)
        sql = f"SELECT n.id AS id FROM {_nodes_from(self._indexed, equals, None)} WHERE {' AND '.join(where)}"
        ids = [r["id"] for r in await self._rows(sql, params)]
        await self.delete_nodes(ns, label, ids)
        return len(ids)

    async def create_edge(
        self, ns: str, type: str, from_label: str, from_id: str, to_label: str, to_id: str, props: dict
    ) -> bool:
        """Write one edge when both endpoints exist with their labels.

        @param ns (str): namespace.
        @param type (str): edge type.
        @param from_label (str): source node label.
        @param from_id (str): source node id.
        @param to_label (str): destination node label.
        @param to_id (str): destination node id.
        @param props (dict): edge properties.
        @return (bool): whether both endpoints existed.
        """
        if not await self._off(lambda: self._has(ns, from_label, from_id) and self._has(ns, to_label, to_id)):
            return False
        await self.create_edges(ns, from_label, to_label, [(type, from_id, to_id, props)])
        return True

    async def get_current_edge(self, ns: str, id: str) -> dict | None:
        """Read the current version of an edge.

        @param ns (str): namespace.
        @param id (str): edge id.
        @return (dict | None): the edge, or None when no version is current.
        """
        rows = await self._rows(
            f"{_EDGES} FROM edges r WHERE r.ns = ? AND r.sid = ? AND r.is_current = 1 LIMIT 1", (ns, id)
        )
        return edge_row(rows[0]) if rows else None

    async def list_edge_versions(self, ns: str, id: str) -> list[dict]:
        """Read every version of an edge in revision order.

        @param ns (str): namespace.
        @param id (str): edge id.
        @return (list[dict]): the versions.
        """
        rows = await self._rows(
            f"{_EDGES} FROM edges r WHERE r.ns = ? AND r.sid = ? ORDER BY r.revision, r.seq", (ns, id)
        )
        return [edge_row(r) for r in rows]

    async def edge_versions(
        self, ns: str, from_label: str | None, to_label: str | None, ids: list[str]
    ) -> list[dict] | None:
        """Read edge versions for a bounded list of ids in one query.

        @param ns (str): namespace.
        @param from_label (str | None): source label, or None for any.
        @param to_label (str | None): target label, or None for any.
        @param ids (list[str]): edge ids.
        @return (list[dict] | None): rows grouped by requested id in revision order, or None for more than 256 ids.
        """
        if len(ids) > 256:
            return None
        if not ids:
            return []
        where, params = [f"r.ns = ? AND r.sid IN ({_marks(ids)})"], [ns, *ids]
        for clause, label in (("a.label = ?", from_label), ("b.label = ?", to_label)):
            if label is not None:
                where.append(clause)
                params.append(label)
        rows = await self._rows(f"{_EDGES} FROM {_JOIN} WHERE {' AND '.join(where)} ORDER BY r.revision, r.seq", params)
        order = {rid: i for i, rid in enumerate(ids)}
        return sorted((edge_row(r) for r in rows), key=lambda row: order[row["props"]["id"]])

    async def update_current_edge(self, ns: str, id: str, props: dict) -> None:
        """Merge properties into the current version of an edge.

        @param ns (str): namespace.
        @param id (str): edge id.
        @param props (dict): the properties to set.
        @return (None): nothing.
        """
        require_keys(props)
        merged = await merged_current_edge(self, ns, id, props)
        if merged is None:
            return
        sets, params = ["doc = ?"], [_jv(merged)]
        for field, value in (("is_current", _flag(merged.get("is_current"))), ("revision", merged.get("revision"))):
            if field in props:
                sets.append(f"{field} = ?")
                params.append(value)
        sql = f"UPDATE edges SET {', '.join(sets)} WHERE ns = ? AND sid = ? AND is_current = 1"
        await self._write(sql, [*params, ns, id])

    async def delete_edges(self, ns: str, id: str, revisions: list[int] | None = None) -> int:
        """Delete every version of an edge by id, or only some revisions.

        @param ns (str): namespace.
        @param id (str): edge id.
        @param revisions (list[int] | None): the revisions to delete, or None for every version.
        @return (int): the number deleted.
        """
        if revisions is None:
            return await self._write("DELETE FROM edges WHERE ns = ? AND sid = ?", (ns, id))
        revs = [int(r) for r in revisions]
        marks = ", ".join("?" * len(revs))
        return await self._write(
            f"DELETE FROM edges WHERE ns = ? AND sid = ? AND revision IN ({marks})", (ns, id, *revs)
        )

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
        """Read the edges matching the filters, in order and one page at a time.

        @param ns (str): namespace.
        @param from_label (str): source node label.
        @param to_label (str | None): destination node label, or None for any.
        @param type (str | None): edge type, or None for any.
        @param from_id (str | None): source node id.
        @param to_id (str | None): destination node id.
        @param from_in (list[str] | None): accepted source node ids.
        @param to_in (list[str] | None): accepted destination node ids.
        @param current_only (bool): read only current versions.
        @param equals (dict | None): property name to required value.
        @param order_by (str): "id", "revision", or a property name.
        @param skip (int): rows to skip.
        @param limit (int): most rows to return.
        @param id_gt (str | None): the edge id to resume after.
        @return (list[dict]): the edges.
        """
        where = ["r.ns = ?", "a.label = ?"]
        params: list[Any] = [ns, from_label]
        for clause, value in (
            ("b.label = ?", to_label),
            ("r.etype = ?", type),
            ("r.from_id = ?", from_id),
            ("r.to_id = ?", to_id),
            ("r.sid > ?", id_gt),
        ):
            if value is not None:
                where.append(clause)
                params.append(value)
        for column, values in (("r.from_id", from_in), ("r.to_id", to_in)):
            if values is not None:
                where.append(f"{column} IN ({_marks(values)})" if values else "0")
                params += values
        if current_only:
            where.append("r.is_current = 1")
        _where_equals("r", equals, where, params)
        sid = "+r.sid" if any(v is not None for v in (from_id, to_id, from_in, to_in)) else "r.sid"
        ob = {"id": f"{sid}, r.revision", "revision": "r.revision"}.get(order_by) or _order("r", "sid", order_by)
        sql = f"{_EDGES} FROM {_JOIN} WHERE {' AND '.join(where)} ORDER BY {ob}, r.from_id, r.to_id, r.etype, r.seq"
        rows = await self._rows(f"{sql} LIMIT ? OFFSET ?", [*params, int(limit), int(skip)])
        return [edge_row(r) for r in rows]

    async def read_plan(self, ns: str, plan: StorePlan) -> tuple[str, dict[str, Any], list[dict]]:
        """Run a query plan. @param plan (StorePlan): it. @return (tuple[str, dict, list]): query, parameters, rows."""
        scope = f"a.ns = $ns AND a.label = '{L_ENTITY}'"
        if plan.relation:
            scope = f"r.ns = $ns AND r.is_current = 1 AND a.label = '{L_ENTITY}' AND b.label = '{L_ENTITY}'"
        where, items, tail, params = render_plan(plan, scope, _plan_column, _PLAN_OPS)
        query = f"SELECT {items} FROM {_JOIN if plan.relation else 'nodes a'} WHERE {where} {tail}"
        params = {"ns": ns, **{k: _jv(v) if isinstance(v, list) else v for k, v in params.items()}}
        return query, params, await self._rows(query, params)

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
        """Read the nodes an edge type points to from one parent node.

        @param ns (str): namespace.
        @param parent_label (str): parent node label, unused since ids are unique per namespace.
        @param parent_id (str): parent node id.
        @param edge_type (str): edge type.
        @param child_label (str): child node label.
        @param order_by (str | None): a property to sort children by, or None.
        @return (list[dict]): the child node properties.
        """
        order = "" if order_by is None else f" ORDER BY {_order('n', 'id', order_by)}"
        rows = await self._rows(
            f"{_NODES} FROM edges r JOIN nodes n ON n.ns = r.ns AND n.id = r.to_id "
            f"WHERE r.ns = ? AND r.from_id = ? AND r.etype = ? AND n.label = ?{order}",
            (ns, parent_id, edge_type, child_label),
        )
        return docs(rows)

    async def delete_edges_touching_by_type(self, ns: str, label: str, id: str, type: str) -> None:
        def delete() -> None:
            with self._atomic():
                for end in ("from_id", "to_id"):
                    self._execute(f"DELETE FROM edges WHERE ns = ? AND etype = ? AND {end} = ?", (ns, type, id))

        await self._off(delete)


def _reset_after_fork() -> None:
    """Give every open store in a forked child its own worker thread and connection.

    @return (None): nothing.
    """
    for store in list(_LIVE):
        store._after_fork()


if hasattr(os, "register_at_fork"):
    os.register_at_fork(after_in_child=_reset_after_fork)
