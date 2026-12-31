from __future__ import annotations

import asyncio
import functools
import json
import math
import re
from collections.abc import Iterable, Iterator, Mapping
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, NoReturn
from urllib.parse import unquote, unquote_to_bytes

from .._serde import EDGE_TYPES, L_ENTITY, encode_entity_props, encode_relation_props
from .._tables import _words, from_tables
from .._unicode import casefold
from ..errors import (
    STORE_CLOSED_MESSAGE,
    SetupError,
    StoreError,
    TransientError,
    ValidationError,
    connection_reason,
    error_reason,
    escape_controls,
    graph_unavailable,
    install_command,
    mask_uri,
    read_only_store,
    redact_uri,
    require_encoded_userinfo,
    split_scheme,
    unsupported_read,
)
from ..ids import normalize_rel_type, number_text, slug, type_name
from ..models import as_input
from ..retrieval import bare_arabic, mark_partial
from ..schema import Schema

__all__ = ["PgHydraDBStore"]

_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
POSTGRES_SCHEMES = ("postgres", "postgresql")
_MAX_TIMEOUT_MS = 2**31 - 1
_NAME_COLUMNS = ("name", "full_name", "display_name", "title", "label", "login", "username")
_CASTS = {"smallint": "bigint", "integer": "bigint", "bigint": "bigint", "uuid": "uuid"}
_SEEDS_PER_WALK = 128
_MAX_EDGES = 5000
_SEED_TERMS = 16
_CACHED_PAGES = 8
_CACHED_HUBS = 4096
_ID_SAFE = frozenset("abcdefghijklmnopqrstuvwxyz0123456789-._~")
_CHANGED = ("3F000", "42P01", "42703", "42883")
_GRAPH = "SELECT needs_refresh FROM hydradb.graphs WHERE name = $1"
_TABLES = """SELECT t.label, n.nspname, c.relname, t.key_column::text AS key, format_type(k.atttypid, NULL) AS key_type,
has_table_privilege(c.oid, 'SELECT') AS readable, {extra}
FROM hydradb.{registry} t JOIN pg_class c ON c.oid = t.relation JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_attribute k ON k.attrelid = c.oid AND k.attname = t.key_column WHERE t.graph = $1 ORDER BY t.label"""
_VERTEX_TABLES = _TABLES.format(
    registry="graph_vertex_tables",
    extra="ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 "
    "AND NOT a.attisdropped AND a.atttypid IN ('text'::regtype, 'varchar'::regtype, 'bpchar'::regtype) "
    "ORDER BY a.attnum) AS text_columns",
)
_EDGE_TABLES = _TABLES.format(
    registry="graph_edge_tables",
    extra="t.source_column::text AS source, t.source_label, t.target_column::text AS target, t.target_label, "
    "t.kind_column::text AS kind",
)
_TRIGRAM_TABLES = _TABLES.format(
    registry="graph_vertex_tables",
    extra="ARRAY(SELECT a.attname::text FROM pg_index i "
    "CROSS JOIN LATERAL unnest(i.indkey::int2[], i.indclass::oid[]) AS x(attnum, opclass) "
    "JOIN pg_opclass o ON o.oid = x.opclass JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = x.attnum "
    "WHERE i.indrelid = c.oid AND i.indisvalid AND i.indpred IS NULL "
    "AND o.opcname IN ('gin_trgm_ops', 'gist_trgm_ops')) AS trigram_columns",
)
_WALK = (
    "SELECT w->'truncated' AS truncated, (SELECT coalesce(jsonb_agg(jsonb_build_array(i->>'label', i->>'key')), "
    "'[]') FROM jsonb_array_elements(w->'items') i) AS items FROM hydradb.reachable_edges($1, $2::jsonb, $3::jsonb) w"
)
_READS = (
    "get_node",
    "match_nodes",
    "seed_candidates",
    "entities_matching",
    "match_edges",
    "get_current_edge",
    "list_edge_versions",
)


def _ident(name: str) -> str:
    """Quote a Postgres identifier read from the pg_hydradb registry.

    @param name (str): the raw identifier.
    @return (str): the identifier in double quotes, inner quotes doubled.
    """
    return '"' + name.replace('"', '""') + '"'


def _id_key(key: str) -> str:
    """Write a row key as the part of an id after the colon, percent-escaped when the SDK would change it.

    @param key (str): the row key as text.
    @return (str): the key itself when it is already in id form and holds no %, else every byte outside a-z, 0-9,
        and -._~ as %xx.
    """
    if "%" not in key and slug(key) == key:
        return key
    return "".join(c if c in _ID_SAFE else "".join(f"%{b:02x}" for b in c.encode()) for c in key)


def _row_key(text: str) -> str | None:
    """Read a row key back from the part of an id after the colon, as _id_key wrote it.

    @param text (str): the text after the colon.
    @return (str | None): the row key, or None when the text is not a key that _id_key writes.
    """
    if "%" not in text:
        return text
    try:
        key = unquote_to_bytes(text).decode("utf-8")
    except UnicodeDecodeError:
        return None
    return key if _id_key(key) == text else None


def _like(text: str) -> str:
    """Escape the LIKE wildcards and the escape character in text.

    @param text (str): the literal text.
    @return (str): the text, matched literally by ILIKE.
    """
    return re.sub(r"([\\%_])", r"\\\1", text)


@dataclass(frozen=True)
class _Table:
    label: str
    prefix: str
    ref: str
    type: str
    key: str
    cast: str
    name: str | None = None
    source: str = ""
    source_label: str = ""
    target: str = ""
    target_label: str = ""
    kind: str | None = None

    def key_of(self, text: str) -> object:
        """Read one key from the text after an id's colon, typed as the key column is.

        @param text (str): the key text.
        @return (object): an int, a uuid string, or the text with its escapes read; None when the text cannot be a key
            of this table.
        """
        if self.cast == "bigint":
            return int(text) if re.fullmatch(r"-?[0-9]{1,19}", text) and -(2**63) <= int(text) < 2**63 else None
        if self.cast == "uuid":
            return text if re.fullmatch(r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}", text) else None
        return _row_key(text)

    def lookup(self, columns: str, where: str) -> str:
        """Build the fixed read of some columns of this table's rows.

        @param columns (str): the quoted columns, each cast to text.
        @param where (str): the condition, over bound parameters only.
        @return (str): the statement.
        """
        return f"SELECT {self.key}::text AS k, {columns} FROM {self.ref} WHERE {where}"

    def by_keys(self) -> str:
        """The condition that keeps the rows whose key is in the JSON array bound as $1.

        @return (str): the condition; one JSON parameter needs no driver array type.
        """
        return f"{self.key} = ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)::{self.cast}))"


def _refuse(name: str):
    """Build a write primitive that refuses with read_only_store.

    @param name (str): the primitive name.
    @return (Callable[..., Awaitable[NoReturn]]): the refusing method.
    """

    async def refuse(self: PgHydraDBStore, *args: object, **kwargs: object) -> NoReturn:
        """Refuse the write."""
        raise read_only_store(name)

    refuse.__name__ = name
    return refuse


def require_postgres_uri(uri: object) -> None:
    """Reject a store URI whose scheme is not postgres or postgresql.

    @param uri (object): the URI.
    @return (None): nothing; raises ValidationError with code invalid_setting.
    """
    if not isinstance(uri, str) or split_scheme(uri)[0].lower() not in POSTGRES_SCHEMES:
        raise ValidationError(
            "invalid Postgres address: the 'postgres' store expects a postgresql:// URI",
            code="invalid_setting",
            field="uri",
        )


class PgHydraDBStore:
    def __init__(
        self,
        uri: str,
        *,
        graph: str | None = None,
        names: Mapping[str, str] | None = None,
        statement_timeout: float = 10.0,
        seed_limit: int = 200,
        pool_size: int = 4,
        namespace: str = "default",
        connect_timeout: float = 60.0,
    ) -> None:
        """A read-only store over tables a pg_hydradb graph registers: rows are entities, edge rows relations.

        @param uri (str): the postgresql:// URI of a login with SELECT on the graph's tables.
        @param graph (str): the pg_hydradb graph name.
        @param names (Mapping[str, str] | None): the display-name column per vertex label; a label left out uses
            its first text column called name, full_name, display_name, title, label, login, or username, else
            its first text column.
        @param statement_timeout (float): seconds each statement may run before Postgres cancels it, at most Postgres's
            cap of 2**31 - 1 milliseconds.
        @param seed_limit (int): the most rows one name lookup returns per table and query word.
        @param pool_size (int): the most connections the store opens.
        @param namespace (str): the one namespace the rows are read under; a read for another raises ValidationError.
        @param connect_timeout (float): seconds a connection attempt waits for the server.
        """
        require_postgres_uri(uri)
        if not isinstance(graph, str):
            raise ValidationError(f"PgHydraDBStore needs a graph string, got {type_name(graph)}", field="graph")
        require_encoded_userinfo(uri)
        if isinstance(pool_size, bool) or not isinstance(pool_size, int) or pool_size < 1:
            raise ValidationError(f"pool_size must be an integer >= 1, got {pool_size!r}", field="pool_size")
        for name, seconds in (("statement_timeout", statement_timeout), ("connect_timeout", connect_timeout)):
            if isinstance(seconds, bool) or not isinstance(seconds, (int, float)) or not 0 < seconds < math.inf:
                raise ValidationError(f"{name} must be a positive number of seconds, got {seconds!r}", field=name)
        if isinstance(seed_limit, bool) or not isinstance(seed_limit, int) or seed_limit < 1:
            raise ValidationError(f"seed_limit must be an integer >= 1, got {seed_limit!r}", field="seed_limit")
        self._uri, self._graph, self._names = uri, graph, dict(names or {})
        self._timeout_ms = str(max(1, int(min(statement_timeout * 1000, _MAX_TIMEOUT_MS))))
        self._seed_limit, self._pool_size, self._namespace = seed_limit, pool_size, namespace
        self._connect_timeout = connect_timeout
        self._pool: Any = None
        self._closed = self._ready = self._changed = self._loading = False
        self._starting = asyncio.Lock()
        self._vertices: dict[str, _Table] = {}
        self._edges: dict[str, _Table] = {}
        self._draft: dict[str, Any] = {}
        self._pages: dict[tuple, tuple[list[dict], bool]] = {}
        self._hubs: set[tuple] = set()

    async def initialize(self) -> None:
        """Connect and read the graph's registration once, failing when it is missing, paused, or unreadable."""
        if self._ready:
            return
        if self._closed:
            raise StoreError(STORE_CLOSED_MESSAGE, code="store_closed")
        async with self._starting:
            if self._ready:
                return
            if self._closed:
                raise StoreError(STORE_CLOSED_MESSAGE, code="store_closed")
            try:
                import asyncpg
            except ImportError as exc:
                raise SetupError(f"the postgres store needs asyncpg: {install_command('postgres')}") from exc
            settings = {"default_transaction_read_only": "on", "statement_timeout": self._timeout_ms}
            try:
                pool = self._pool = await asyncpg.create_pool(
                    self._uri,
                    min_size=1,
                    max_size=self._pool_size,
                    reset=_keep_session,
                    server_settings=settings,
                    timeout=self._connect_timeout,
                )
            except Exception as exc:  # noqa: BLE001
                raise self._error(exc) from None
            try:
                await self._load_registry()
            except BaseException:
                self._pool = None
                await pool.close()
                raise
            self._ready = True

    async def _open(self, ns: str) -> None:
        """Check that a read is for the store's namespace, then connect once.

        @param ns (str): the namespace the caller reads.
        @return (None): nothing; raises ValidationError for another namespace.
        """
        if ns != self._namespace:
            raise ValidationError(
                f"this postgres store serves namespace {self._namespace!r}, not {ns!r}", field="namespace"
            )
        await self.initialize()

    async def _load_registry(self) -> None:
        """Read the graph's vertex and edge tables, checking that this login can read each one."""
        vertices: dict[str, _Table] = {}
        edges: dict[str, _Table] = {}
        found = await self._query(_GRAPH, self._graph)
        if not found:
            raise graph_unavailable(self._graph, "is not registered; ask the owner to run hydradb.create_graph")
        if found[0]["needs_refresh"] is not None:
            reason = escape_controls(found[0]["needs_refresh"])
            raise graph_unavailable(self._graph, f"is paused ({reason}); ask the owner to run hydradb.refresh_graph")
        vertex_rows = await self._query(_VERTEX_TABLES, self._graph)
        edge_rows = await self._query(_EDGE_TABLES, self._graph)
        for row in [*vertex_rows, *edge_rows]:
            if not row["readable"]:
                table = f"{row['nspname']}.{row['relname']}"
                raise graph_unavailable(self._graph, f"cannot be read by this login: grant SELECT on {table}")
        unknown = sorted(set(self._names) - {row["label"] for row in vertex_rows})
        if unknown:
            raise ValidationError(f"names: {unknown[0]!r} is not a vertex label of {self._graph!r}", field="names")
        draft = from_tables([{"name": row["label"]} for row in vertex_rows], self._graph)
        plain = [" ".join(_words(row["relname"])) for row in vertex_rows]
        entities = draft["entities"]
        drafted = [{casefold(f) for f in (e["name"], *e["synonyms"])} for e in entities]
        chosen: set[str] = set()
        for i, (row, entity) in enumerate(zip(vertex_rows, entities, strict=True)):
            others = chosen.union(*(forms for j, forms in enumerate(drafted) if j != i))
            shared = others | {casefold(p) for j, p in enumerate(plain) if j != i}
            qualified = " ".join(_words(f"{row['nspname']}_{row['relname']}"))
            phrase = plain[i] if casefold(plain[i]) not in shared else qualified
            if casefold(phrase) not in others:
                chosen.add(casefold(phrase))
                entity["synonyms"] = list(dict.fromkeys([*entity["synonyms"], phrase]))
            entity["mappings"] = [{"table": f"{row['nspname']}.{row['relname']}"}]
            texts = row["text_columns"]
            name = self._names.get(row["label"]) or next((c for c in _NAME_COLUMNS if c in texts), None)
            name = name or next(iter(texts), None)
            if name is not None and name not in texts:
                raise ValidationError(f"names: {name!r} is not a text column of {row['relname']!r}", field="names")
            table = _table(row, entity["name"], name=name)
            vertices[table.prefix] = table
        relations: dict[str, dict] = {}
        for row in edge_rows:
            ends = {"source_label": row["source_label"], "target_label": row["target_label"]}
            kind = None if row["kind"] is None else _ident(row["kind"])
            table = _table(
                row,
                normalize_rel_type(row["label"]),
                source=_ident(row["source"]),
                target=_ident(row["target"]),
                kind=kind,
                **ends,
            )
            edges[table.prefix] = table
            self._allowed(table.type)
            if kind is None:
                relation = relations.setdefault(
                    table.type, {"type": table.type, "from": {"types": []}, "to": {"types": []}}
                )
                for side, label in (("from", table.source_label), ("to", table.target_label)):
                    if vertices[slug(label)].type not in relation[side]["types"]:
                        relation[side]["types"].append(vertices[slug(label)].type)
        self._vertices, self._edges, self._draft = vertices, edges, {**draft, "relations": list(relations.values())}
        self._pages.clear()

    async def _reload(self) -> None:
        """Read the registry again after a read found a registered table, column, or function gone."""
        async with self._starting:
            if self._changed and self._pool is not None:
                self._changed, self._loading = False, True
                try:
                    await self._load_registry()
                finally:
                    self._loading = False

    async def draft_schema(self) -> Schema:
        """Draft a schema from the graph's registration: an entity type per vertex label, a relation per edge label.

        Types are named from the labels as Schema.from_tables names tables, with the table as a synonym and a
        mapping. A table name another type also uses is qualified by its schema, as in hr people, and left out when
        that clashes too. An edge table with a kind column adds no relation type, since its types are values in its
        rows.

        @return (Schema): the draft schema.
        """
        await self.initialize()
        return as_input(Schema, self._draft, "schema")

    def _allowed(self, type: str) -> str:
        """Refuse an edge type that Self Graph keeps for its own edges, since reads would hide such relations.

        @param type (str): the relation type of an edge label or kind.
        @return (str): the type; raises StoreError with code graph_unavailable when it is reserved.
        """
        if type in EDGE_TYPES:
            raise graph_unavailable(self._graph, f"has edges of type {type!r}, which Self Graph reserves; rename it")
        return type

    async def close(self) -> None:
        """Close the connection pool once any first connect has finished; later calls raise StoreError."""
        self._closed = True
        async with self._starting:
            self._ready = False
            pool, self._pool = self._pool, None
        if pool is not None:
            await pool.close()

    async def _fetch(self, query: str, *args: object) -> list:
        """Run one fixed, parameterised read and return its rows, mapping a driver error to a coded one.

        @param query (str): the statement.
        @param args (object): its parameters.
        @return (list): the rows.
        """
        await self.initialize()
        return await self._query(query, *args)

    async def _query(self, query: str, *args: object) -> list:
        """Run one statement on the pool, mapping a driver error to a coded one.

        @param query (str): the statement.
        @param args (object): its parameters.
        @return (list): the rows.
        """
        if self._pool is None:
            raise StoreError(STORE_CLOSED_MESSAGE, code="store_closed")
        try:
            return await self._pool.fetch(query, *args)
        except Exception as exc:  # noqa: BLE001
            raise self._error(exc) from None

    def _error(self, exc: BaseException) -> StoreError:
        """Map a driver error to a coded error that never shows the URI's password.

        @param exc (BaseException): the driver error.
        @return (StoreError): the error to raise.
        """
        state = getattr(exc, "sqlstate", None)
        reason = self._redact(error_reason(exc))
        if state is None:
            shown = mask_uri(self._uri.split("?", 1)[0])
            failure = self._redact(connection_reason(exc))
            if isinstance(exc, (TimeoutError, asyncio.TimeoutError)):
                failure = f"no answer in {number_text(self._connect_timeout)} seconds"
            return StoreError(f"cannot reach Postgres at {shown!r}: {failure}", code="store_unreachable")
        if state == "57014":
            return TransientError(f"Postgres cancelled a query at the statement timeout: {reason}", code="store_busy")
        if state in ("28000", "28P01"):
            return StoreError(f"Postgres rejected the login: {reason}", code="store_auth_failed")
        if state == "3D000":
            return StoreError(f"Postgres has no such database: {reason}", code="database_not_found")
        if state == "42501":
            return graph_unavailable(self._graph, f"cannot be read by this login: {reason}")
        if state in _CHANGED and self._ready and not self._loading:
            self._changed = True
            return graph_unavailable(
                self._graph, f"changed after the store read its registration ({reason}); reconnect the store"
            )
        if state in ("3F000", "42P01", "42883"):
            return graph_unavailable(self._graph, "is unavailable: pg_hydradb is not installed in this database")
        if "unknown graph" in reason:
            return graph_unavailable(self._graph, "is not registered; ask the owner to run hydradb.create_graph")
        if "refresh_graph" in reason or "row-level security" in reason:
            return graph_unavailable(self._graph, f"cannot be queried: {reason}")
        return StoreError(f"Postgres rejected a query: {reason}", code="query_failed")

    def _redact(self, text: str) -> str:
        """Hide the URI's user, password, and any password query parameter in a driver message.

        @param text (str): the message.
        @return (str): the message with control characters escaped and credentials replaced by ***.
        """
        text = redact_uri(text, self._uri)
        for secret in re.findall(r"[?&]password=([^&#]+)", self._uri):
            text = text.replace(secret, "***").replace(unquote(secret), "***")
        return escape_controls(text)

    def _keys(self, tables: Mapping[str, _Table], ids: Iterable[str]) -> dict[str, list[Any]]:
        """Group ids by the registered table their prefix names, as typed keys, dropping ids of no table.

        @param tables (Mapping[str, _Table]): the vertex or edge tables by id prefix.
        @param ids (Iterable[str]): the ids, without the "relation:" prefix of a relation id.
        @return (dict[str, list[Any]]): each table prefix with its keys, in first-seen order.
        """
        keys: dict[str, list[Any]] = {}
        for id in dict.fromkeys(ids):
            prefix, colon, text = id.partition(":")
            key = tables[prefix].key_of(text) if colon and prefix in tables else None
            if key is not None:
                keys.setdefault(prefix, []).append(key)
        return keys

    def _entity(self, ns: str, table: _Table, key: str, name: str | None) -> dict:
        """Encode one vertex row as an entity's stored properties.

        @param ns (str): namespace.
        @param table (_Table): the vertex table.
        @param key (str): the row key as text.
        @param name (str | None): the display name, or None to show the key.
        @return (dict): the entity properties.
        """
        at = {"created_at": _EPOCH, "updated_at": _EPOCH}
        name = name if name and name.strip() else key
        empty: dict[str, Any] = {"aliases": [], "external_ids": {}, "properties": {}}
        return encode_entity_props(
            ns=ns, id=f"{table.prefix}:{_id_key(key)}", type=table.type, name=name, source_count=1, **at, **empty
        )

    async def _nodes(self, ns: str, ids: Iterable[str]) -> list[dict]:
        """Read vertex rows by id, one key lookup per table.

        @param ns (str): namespace.
        @param ids (Iterable[str]): entity ids.
        @return (list[dict]): the entities found, as stored properties.
        """
        await self._open(ns)
        found = []
        for prefix, keys in self._keys(self._vertices, ids).items():
            t = self._vertices[prefix]
            query = t.lookup("NULL AS n" if t.name is None else f"{_ident(t.name)}::text AS n", t.by_keys())
            found += [self._entity(ns, t, row["k"], row["n"]) for row in await self._fetch(query, json.dumps(keys))]
        return found

    async def seed_candidates(self, ns: str, terms: Iterable[str]) -> list[dict]:
        """Read the rows whose display name holds a query word, a bounded lookup per table and word.

        @param ns (str): namespace.
        @param terms (Iterable[str]): the query words; an Arabic one is dropped when its bare form is there.
        @return (list[dict]): the matching entities, as stored properties.
        """
        words = set(terms)
        words = sorted(t for t in words if (bare := bare_arabic(t)) == t or bare not in words)
        return await self._named(ns, [f"%{_like(t)}%" for t in words[:_SEED_TERMS]])

    async def entities_matching(self, ns: str, keys: Iterable[str]) -> list[dict]:
        """Read the rows whose display name holds the words of a folded-name match key, for entity lookups.

        @param ns (str): namespace.
        @param keys (Iterable[str]): match keys; only "form:" keys apply, as rows have no aliases or external ids.
        @return (list[dict]): the candidate entities, as stored properties.
        """
        forms = sorted({k[5:] for k in keys if k.startswith("form:") and k[5:].strip()})
        exact = [_like(f) for f in forms]
        return await self._named(ns, [*exact, *("%" + "%".join(_like(w) for w in f.split()) + "%" for f in forms)])

    async def _named(self, ns: str, patterns: list[str]) -> list[dict]:
        """Run the fixed ILIKE lookup per display column and pattern, as many at once as the pool allows.

        @param ns (str): namespace.
        @param patterns (list[str]): ILIKE patterns with literal text escaped.
        @return (list[dict]): the matching entities, as stored properties, each once.
        """
        await self._open(ns)
        lookups = [
            (t, t.lookup(f"{_ident(t.name)}::text AS n", f"{_ident(t.name)} ILIKE $1 LIMIT $2"), pattern)
            for t in self._vertices.values()
            if t.name is not None
            for pattern in patterns
        ]
        gate = asyncio.Semaphore(self._pool_size)

        async def one(query: str, pattern: str) -> list:
            async with gate:
                return await self._fetch(query, pattern, self._seed_limit)

        results = await asyncio.gather(*(one(query, pattern) for _, query, pattern in lookups), return_exceptions=True)
        found: dict[str, dict] = {}
        for (t, _, _), rows in zip(lookups, results, strict=True):
            if isinstance(rows, BaseException):
                raise rows
            for row in rows:
                props = self._entity(ns, t, row["k"], row["n"])
                found[props["id"]] = props
        return list(found.values())

    async def missing_name_indexes(self) -> list[str]:
        """List the CREATE INDEX that each display column without a pg_trgm index needs, since its name lookups scan.

        @return (list[str]): one statement per such column, in label order.
        """
        missing = []
        for row in await self._fetch(_TRIGRAM_TABLES, self._graph):
            t = self._vertices.get(slug(row["label"]))
            if t is None or t.name is None or t.name in row["trigram_columns"]:
                continue
            index = _ident(f"{row['relname']}_{t.name}_trgm")
            table = f"{_ident(row['nspname'])}.{_ident(row['relname'])}"
            missing.append(f"CREATE INDEX {index} ON {table} USING gin ({_ident(t.name)} gin_trgm_ops);")
        return missing

    async def get_node(self, ns: str, label: str, id: str) -> dict | None:
        """Fetch one row as an entity by id.

        @param ns (str): namespace.
        @param label (str): node label; only Entity has rows.
        @param id (str): entity id, "<vertex label>:<key>".
        @return (dict | None): the entity properties, or None.
        """
        found = await self._nodes(ns, [id]) if label == L_ENTITY else []
        return found[0] if found else None

    async def node_exists(self, ns: str, label: str, id: str) -> bool:
        return await self.get_node(ns, label, id) is not None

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
        """Return the rows with the given ids as entities; a read with no id list is refused.

        @param ns (str): namespace.
        @param label (str): node label; only Entity has rows.
        @param equals (dict | None): property name to required value.
        @param any_of (dict | None): must hold only "id", the entity ids to read.
        @param order_by (str): property to order by.
        @param skip (int): rows to skip.
        @param limit (int): maximum rows.
        @param id_gt (str | None): keep only entities whose id sorts after this one.
        @return (list[dict]): entity properties.
        """
        if label != L_ENTITY:
            return []
        if set(any_of or {}) != {"id"}:
            raise unsupported_read("list every entity")
        rows = [p for p in await self._nodes(ns, any_of["id"]) if _keeps(p, equals, id_gt)]
        rows.sort(key=lambda p: (str(p.get(order_by)), p["id"]))
        return rows[skip : skip + limit]

    async def _walk(self, seeds: list[tuple[str, Any]], direction: str, flags: list[bool]) -> list[list[str]]:
        """List the edges one hop from the seeds with reachable_edges, halving the seeds when a walk is cut short.

        @param seeds (list[tuple[str, Any]]): (vertex label, key) pairs, at most _SEEDS_PER_WALK.
        @param direction (str): "outgoing" or "incoming".
        @param flags (list[bool]): gets an entry when one seed alone is cut.
        @return (list[list[str]]): the reached edges as [label, key text]; marks the read partial when one seed alone
            is cut.
        """
        grouped: dict[str, list[Any]] = {}
        for label, key in seeds:
            grouped.setdefault(label, []).append(key)
        options = {"max_depth": 1, "direction": direction, "max_edges": _MAX_EDGES, "max_sources": _SEEDS_PER_WALK}
        [row] = await self._fetch(_WALK, self._graph, json.dumps(grouped), json.dumps(options))
        cut = any(reason != "depth" for reason in json.loads(row["truncated"]))
        if cut and len(seeds) > 1:
            half = len(seeds) // 2
            return [
                *await self._walk(seeds[:half], direction, flags),
                *await self._walk(seeds[half:], direction, flags),
            ]
        if len(seeds) == 1:
            self._hubs.discard((direction, *seeds[0]))
        if cut:
            if len(self._hubs) >= _CACHED_HUBS:
                self._hubs.clear()
            self._hubs.add((direction, *seeds[0]))
            flags.append(True)
            mark_partial()
        return json.loads(row["items"])

    async def _adjacent(self, ns: str, ids: list[str], direction: str, more: bool) -> list[dict]:
        """Read every edge one hop from some entities, reusing the last read of the same entities for a later page.

        A row whose edges a walk once cut short is walked on its own after that, so it does not cut the others.

        @param ns (str): namespace.
        @param ids (list[str]): the entity ids, sorted.
        @param direction (str): "outgoing" or "incoming".
        @param more (bool): whether the caller is reading a later page of the same edges.
        @return (list[dict]): the edges, as _edge_rows returns them.
        """
        await self._open(ns)
        key = (ns, direction, tuple(ids))
        if more and key in self._pages:
            edges, partial = self._pages[key]
            if partial:
                mark_partial()
            return edges
        seeds = [(self._vertices[p].label, k) for p, keys in self._keys(self._vertices, ids).items() for k in keys]
        hubs = [seed for seed in seeds if (direction, *seed) in self._hubs]
        rest = [seed for seed in seeds if (direction, *seed) not in self._hubs]
        items: list[list[str]] = []
        flags: list[bool] = []
        for batch in [[hub] for hub in hubs] + [
            rest[at : at + _SEEDS_PER_WALK] for at in range(0, len(rest), _SEEDS_PER_WALK)
        ]:
            items += await self._walk(batch, direction, flags)
        prefixes = {t.label: t.prefix for t in self._edges.values()}
        edges = await self._edge_rows(ns, [f"relation:{prefixes[label]}:{_id_key(key)}" for label, key in items], flags)
        self._pages.pop(key, None)
        self._pages[key] = (edges, bool(flags))
        while len(self._pages) > _CACHED_PAGES:
            self._pages.pop(next(iter(self._pages)))
        return edges

    async def _edge_rows(self, ns: str, ids: Iterable[str], flags: list[bool] | None = None) -> list[dict]:
        """Read edge rows by relation id, one key lookup per table, leaving out rows whose kind gives no type.

        @param ns (str): namespace.
        @param ids (Iterable[str]): relation ids, "relation:<edge label>:<key>".
        @param flags (list[bool] | None): gets an entry when a row is left out.
        @return (list[dict]): maps with props, from_id, to_id, and type; marks the read partial when a row is left out.
        """
        await self._open(ns)
        found = []
        for prefix, keys in self._keys(self._edges, (i.removeprefix("relation:") for i in ids)).items():
            t = self._edges[prefix]
            kind = "NULL" if t.kind is None else f"{t.kind}::text"
            query = t.lookup(f"{t.source}::text AS s, {t.target}::text AS t, {kind} AS kind", t.by_keys())
            for row in await self._fetch(query, json.dumps(keys)):
                rtype = t.type if row["kind"] is None else _kind_type(row["kind"])
                if rtype is None:
                    mark_partial()
                    if flags is not None:
                        flags.append(True)
                    continue
                rid = f"relation:{t.prefix}:{_id_key(row['k'])}"
                props = encode_relation_props(
                    ns=ns,
                    id=rid,
                    revision=1,
                    properties={},
                    event_time=None,
                    created_at=_EPOCH,
                    is_current=True,
                    source_count=1,
                )
                ends = {
                    "from_id": f"{slug(t.source_label)}:{_id_key(row['s'])}",
                    "to_id": f"{slug(t.target_label)}:{_id_key(row['t'])}",
                }
                found.append({"props": props, **ends, "type": rtype})
        return found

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
        """Return the edges out of or into given entities, walked in pg_hydradb; a read with no endpoint is refused.

        @param ns (str): namespace.
        @param from_label (str): source node label; only Entity has edges.
        @param to_label (str | None): destination node label, or None for any.
        @param type (str | None): required relation type.
        @param from_id (str | None): required source id.
        @param to_id (str | None): required destination id.
        @param from_in (list[str] | None): keep only edges whose source id is in this list.
        @param to_in (list[str] | None): keep only edges whose destination id is in this list.
        @param current_only (bool): every edge row is current, so this changes nothing.
        @param equals (dict | None): required edge property values.
        @param order_by (str): edge property to order by.
        @param skip (int): rows to skip.
        @param limit (int): maximum rows.
        @param id_gt (str | None): keep only edges whose id sorts after this one.
        @return (list[dict]): maps with props, from_id, to_id, type.
        """
        if from_label != L_ENTITY or to_label not in (None, L_ENTITY):
            return []
        froms, tos = _wanted(from_id, from_in), _wanted(to_id, to_in)
        if froms is None and tos is None:
            raise unsupported_read("list every relation")
        start, direction = (froms, "outgoing") if froms is not None else (tos, "incoming")
        rows = [
            e
            for e in await self._adjacent(ns, sorted(start), direction, id_gt is not None or skip > 0)
            if (froms is None or e["from_id"] in froms)
            and (tos is None or e["to_id"] in tos)
            and (type is None or e["type"] == type)
            and _keeps(e["props"], equals, id_gt)
        ]
        rows.sort(key=lambda e: (str(e["props"].get(order_by)), e["props"]["id"], e["from_id"], e["to_id"]))
        return rows[skip : skip + limit]

    async def get_current_edge(self, ns: str, id: str) -> dict | None:
        """Fetch one edge row by relation id.

        @param ns (str): namespace.
        @param id (str): relation id, "relation:<edge label>:<key>".
        @return (dict | None): a map with props, from_id, to_id, type, or None.
        """
        found = await self._edge_rows(ns, [id])
        return found[0] if found else None

    async def list_edge_versions(self, ns: str, id: str) -> list[dict]:
        return await self._edge_rows(ns, [id])

    async def child_nodes(self, ns: str, *args: object, **kwargs: object) -> list[dict]:
        return []

    async def count_nodes_in_ns(self, ns: str, label: str) -> int:
        raise unsupported_read("count every row")

    async def count_edge_versions_in_ns(self, ns: str) -> dict[tuple[str, str, bool], int]:
        raise unsupported_read("count every row")

    async def count_nodes_by_ns(self, label: str) -> dict[str, int]:
        raise unsupported_read("count every row")

    async def count_edges_by_ns(self, from_label: str, to_label: str, *, current_only: bool = False) -> dict[str, int]:
        raise unsupported_read("count every row")

    async def run_cypher(self, query: str, params: Mapping[str, Any] | None = None, **limits: object) -> NoReturn:
        raise unsupported_read("run Cypher")

    @asynccontextmanager
    async def read_snapshot(self):
        """Refuse a snapshot export, which lists every row.

        @return (AsyncIterator[PgHydraDBStore]): never yields; raises StoreError with code unsupported_read.
        """
        raise unsupported_read("export a snapshot")
        yield self

    @asynccontextmanager
    async def transaction(self):
        """Refuse a write transaction, since the tables belong to the application.

        @return (AsyncIterator[PgHydraDBStore]): never yields; raises StoreError with code read_only_store.
        """
        raise read_only_store("a write transaction")
        yield self

    lock_node = _refuse("lock_node")
    upsert_node = _refuse("upsert_node")
    upsert_nodes = _refuse("upsert_nodes")
    create_edge = _refuse("create_edge")
    create_edges = _refuse("create_edges")
    update_current_edge = _refuse("update_current_edge")
    remove_node_label = _refuse("remove_node_label")
    delete_node = _refuse("delete_node")
    delete_nodes = _refuse("delete_nodes")
    delete_nodes_by = _refuse("delete_nodes_by")
    delete_edges = _refuse("delete_edges")
    delete_edges_touching_by_type = _refuse("delete_edges_touching_by_type")


def _reloading(read):
    """Wrap a read so that, when a registered table, column, or function is gone, it reads the registry and tries again.

    @param read (Callable[..., Awaitable[Any]]): the read.
    @return (Callable[..., Awaitable[Any]]): the wrapped read; a second failure raises graph_unavailable.
    """

    @functools.wraps(read)
    async def reloading(self: PgHydraDBStore, *args: object, **kwargs: object) -> object:
        args = tuple(_reusable(a) for a in args)
        kwargs = {k: _reusable(v) for k, v in kwargs.items()}
        try:
            return await read(self, *args, **kwargs)
        except StoreError:
            if not self._changed and not self._loading:
                raise
        await self._reload()
        return await read(self, *args, **kwargs)

    return reloading


def _reusable(value: object) -> object:
    """Turn a one-pass iterator, alone or as a mapping value, into a list, so a retried read gets the same input.

    @param value (object): a read argument.
    @return (object): the argument, with iterators read into lists.
    """
    if isinstance(value, Iterator):
        return list(value)
    if isinstance(value, Mapping):
        return {k: list(v) if isinstance(v, Iterator) else v for k, v in value.items()}
    return value


for _name in _READS:
    setattr(PgHydraDBStore, _name, _reloading(getattr(PgHydraDBStore, _name)))


def _table(
    row: Mapping[str, Any], type: str, *, name: str | None = None, kind: str | None = None, **columns: str
) -> _Table:
    """Describe one registered table from its registry row.

    @param row (Mapping[str, Any]): the registry row.
    @param type (str): the entity or relation type its rows get.
    @param name (str | None): the display column.
    @param kind (str | None): the kind column.
    @param columns (str): the endpoint columns and labels.
    @return (_Table): the table.
    """
    ref = f"{_ident(row['nspname'])}.{_ident(row['relname'])}"
    cast = _CASTS.get(row["key_type"], "text")
    return _Table(row["label"], slug(row["label"]), ref, type, _ident(row["key"]), cast, name, kind=kind, **columns)


def _kind_type(kind: str) -> str | None:
    """Read the relation type an edge row's kind gives it.

    @param kind (str): the kind column's value.
    @return (str | None): the type, or None when the kind gives no valid type or a type Self Graph reserves.
    """
    try:
        rtype = normalize_rel_type(kind)
    except ValidationError:
        return None
    return None if rtype in EDGE_TYPES else rtype


def _keeps(props: Mapping[str, Any], equals: dict | None, id_gt: str | None) -> bool:
    """Report whether a node or edge passes an equality filter and a keyset bound.

    @param props (Mapping[str, Any]): its properties.
    @param equals (dict | None): property name to required value.
    @param id_gt (str | None): the id it must sort after, or None.
    @return (bool): True when it passes.
    """
    return (id_gt is None or props["id"] > id_gt) and all(props.get(k) == v for k, v in (equals or {}).items())


def _wanted(one: str | None, many: list[str] | None) -> set[str] | None:
    """Combine a required id and an id list into the ids to keep, or None for no restriction.

    @param one (str | None): the one id required, or None.
    @param many (list[str] | None): the ids accepted, or None.
    @return (set[str] | None): the ids to keep.
    """
    if one is None:
        return None if many is None else set(many)
    return {one} if many is None or one in many else set()


async def _keep_session(connection: object) -> None:
    """Return a connection to the pool as it is, so the pool runs no reset statement on the user's server.

    @param connection (object): the pooled connection.
    @return (None): nothing.
    """
