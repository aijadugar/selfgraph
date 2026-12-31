from __future__ import annotations

import asyncio
import hashlib
import importlib.util
import ipaddress
import json
import logging
import math
import os
import re
import stat
import sys
import threading
from collections.abc import AsyncIterator, Awaitable, Callable, Collection, Iterator, Mapping, Sequence
from contextlib import asynccontextmanager, contextmanager, suppress
from dataclasses import dataclass, field, fields, replace
from datetime import datetime
from functools import partial
from pathlib import Path
from typing import Any, TypeVar, cast, overload

from pydantic import BaseModel

from ._cypher_guard import blank_lexical_tokens, referenced_params
from ._glob import ANY, DIRS, NAME_STAR, PATH_STAR, Glob, Token
from ._glob import literal as glob_literal
from ._human import write_note
from ._maintenance import scan_entities, scan_relations
from ._ops import (
    DECISION_CLEARABLE,
    OUTPUT_WHOLE_FLOAT_LIMIT,
    PREFERENCE_CLEARABLE,
    _whole_floats_as_ints,
    invalidated_note,
    parse_time,
    read_at,
    require_changes,
)
from ._redact import redactor
from ._serde import EDGE_TYPES, L_SCHEMA, L_TOMBSTONE, LABELS, PREFERENCE_EDGE_TYPES, json_iso
from ._snapshot import ImportReceipt, holds_rows, migration_receipt, with_source_evidence
from ._telemetry import telemetry_enabled, telemetry_url
from ._unicode import casefold
from .client import SelfGraph
from .code._files import _opened_path, ignore_rules, is_directory, outer_rules
from .code._git import git_bytes
from .code._ignore import Rule, ignored
from .code._remote import checked_source, remote_name
from .code._scip import ReadIndexes, read_indexes
from .errors import (
    MALFORMED_USERINFO_ESCAPE,
    STORE_HYDRADB_HINT,
    STORE_KUZU_HINT,
    STORE_SQLITE_HINT,
    ExtractionError,
    NotFoundError,
    SelfGraphError,
    StoreError,
    ValidationError,
    escape_controls,
    install_command,
    mask_uri,
    missing_store,
    needs_llm,
    require_encoded_userinfo,
    setting_hint,
    split_scheme,
    surface_hint,
)
from .extraction.prompts import check_prompts
from .ids import (
    _MAX_JSON_DEPTH,
    MAX_SAFE_INTEGER,
    _fold_name,
    _has_control,
    _is_blank,
    _require_clean_json,
    _require_namespace,
    _unstorable,
    type_name,
)
from .llm.tasks import LLMTasks, check_llm_tasks
from .models import (
    _SECRET_MASK,
    LLM_CONCURRENCY,
    LLM_MAX_RETRIES,
    LLM_TIMEOUT,
    CodeIndexResult,
    CypherResult,
    ExtractionInstructions,
    ExtractionPrompts,
    InsertResult,
    InsertWarning,
    LLMConfig,
    PruneResult,
    Readiness,
    Relation,
    SnapshotRow,
    SyncResult,
    as_input,
    check_options,
    conflicting_prefix,
    did_you_mean,
    suggest_key,
)
from .protocols import GraphStore
from .resolution import require_resolver
from .retrieval import _fold
from .schema import Schema, as_schema, require_contradiction_mode, require_schema_mode
from .tiers import PRESETS, ExtractionTier, clamp, require_level, require_tier

__all__ = [
    "SETTING_KEYS",
    "GraphSettings",
    "build_graph",
    "check_settings",
    "settings_from_env",
    "misspelt_env",
    "to_jsonable",
    "dumps",
    "read_json",
    "read_text",
    "store_kind",
    "resolved_kind",
    "parse_time",
    "require_changes",
    "current_relation",
    "DECISION_CLEARABLE",
    "PREFERENCE_CLEARABLE",
    "surfaced",
    "scheduled_prune",
    "maintain",
    "blank_lexical_tokens",
    "bind_params",
    "ignored_settings",
    "cypher_etypes",
    "cypher_names",
    "checked_cypher",
    "namespace_listing",
    "store_place",
    "migrate_graph",
]

_log = logging.getLogger(__name__)
_CASELESS_ENV = frozenset(
    {"level", "max_tier", "schema_mode", "resolver", "contradiction", "extraction", "namespace_from"}
)

_FILE_STORES = ("kuzu", "ladybug", "sqlite")
STORES = ("neo4j", "cypher", "memgraph", "hydradb", "hydradb-cloud", "falkordb", "postgres", *_FILE_STORES)
_TENANT_SETTINGS = ("tenant", "sub_tenant")
_IGNORED_BY_STORE = {
    "neo4j": _TENANT_SETTINGS,
    "cypher": _TENANT_SETTINGS,
    "memgraph": _TENANT_SETTINGS,
    "hydradb-cloud": _TENANT_SETTINGS,
    "falkordb": _TENANT_SETTINGS,
    "kuzu": ("auth", "auth_env", "database", "sqlite_busy_timeout", *_TENANT_SETTINGS),
    "ladybug": ("auth", "auth_env", "database", "sqlite_busy_timeout", *_TENANT_SETTINGS),
    "sqlite": ("auth", "auth_env", "database", "kuzu_busy_timeout", *_TENANT_SETTINGS),
    "postgres": ("auth", "auth_env", "sqlite_busy_timeout", "kuzu_busy_timeout", *_TENANT_SETTINGS),
}
_FALKOR_SCHEMES = ("redis", "rediss", "falkor", "falkors")
_FALKOR_ADDRESS = "host:port or a redis://, rediss://, falkor://, or falkors:// URL"
_READ_ONLY_WORDS = {
    **dict.fromkeys(("1", "true", "yes", "on"), True),
    **dict.fromkeys(("", "0", "false", "no", "off"), False),
}
NAMESPACE_SOURCES = ("branch", "worktree", "off")
TOOL_PROFILES = ("core", "write", "admin", "all")
SCHEDULED_PRUNE = {"orphaned": True, "retired_before": "30d"}
_PRUNE_CRITERIA = ("min_relevance", "older_than", "orphaned", "retired_before")
_Hinted = TypeVar("_Hinted", InsertResult, SyncResult, CodeIndexResult, PruneResult)
_T = TypeVar("_T")


@dataclass
class GraphSettings:
    store: str | None = None
    uri: str | None = None
    auth: str | tuple[str, str] | None = None
    auth_env: str | None = None
    database: str | None = None
    tenant: str | None = None
    sub_tenant: str | None = None
    namespace: str = "default"
    namespace_from: str | None = None
    llm_provider: str | None = None
    llm_model: str | None = None
    llm_tasks: LLMTasks | str | None = None
    llm_api_key: str | None = None
    llm_api_key_env: str | None = None
    llm_base_url: str | None = None
    llm_timeout: float | str | None = None
    llm_concurrency: int | str | None = None
    llm_max_tokens: int | str | None = None
    llm_max_retries: int | str | None = None
    llm_requests_per_minute: int | str | None = None
    schema: str | Schema | Mapping[str, Any] | None = None
    instructions: str | ExtractionInstructions | Mapping[str, Any] | None = None
    prompts: str | ExtractionPrompts | Mapping[str, Any] | None = None
    schema_mode: str | None = None
    resolver: str | None = None
    contradiction: str | None = None
    extraction: str | None = None
    level: str | None = None
    max_tier: str | None = None
    read_only: bool | str | None = None
    pin_namespace: bool | str | None = None
    allow_remote_code: bool | str | None = None
    tools: str | None = None
    start_local: bool | str | None = None
    redact: bool | str | Sequence[str] | None = None
    sqlite_busy_timeout: float | str | None = None
    kuzu_busy_timeout: float | str | None = None

    telemetry: bool | str | None = None
    telemetry_url: str | None = None

    def __repr__(self) -> str:
        """Show the settings with the API key, the auth password, and URI credentials masked.

        @return (str): the dataclass repr with each secret replaced.
        """
        shown = {f.name: getattr(self, f.name) for f in fields(self)}
        if self.llm_api_key:
            shown["llm_api_key"] = _SECRET_MASK
        if isinstance(self.auth, tuple | list) and len(self.auth) == 2:
            shown["auth"] = (self.auth[0], _SECRET_MASK)
        elif self.auth:
            shown["auth"] = _SECRET_MASK
        for key in ("uri", "llm_base_url"):
            if isinstance(shown[key], str):
                shown[key] = re.sub(r"([?&]password=)[^&#]+", r"\1***", mask_uri(shown[key]))
        return f"GraphSettings({', '.join(f'{k}={v!r}' for k, v in shown.items())})"


SETTING_KEYS = tuple(f.name for f in fields(GraphSettings))
_ENV_KEYS = (
    *SETTING_KEYS,
    "mcp_token",
    "mcp_allowed_hosts",
    "maintenance_every",
    "maintenance_prune",
    "output",
    "log_level",
)
_KEY_SETTINGS = (("auth", "auth_env"), ("llm_api_key", "llm_api_key_env"))


def settings_from_env(**overrides: object) -> GraphSettings:
    """Read GraphSettings from SELFGRAPH_* env vars; overrides win when set, a given key or login skips both of its
    vars, and an empty variable other than SELFGRAPH_URI and SELFGRAPH_NAMESPACE counts as unset.

    @param overrides (object): field values that take precedence over the environment.
    @return (GraphSettings): the resolved settings.
    """
    check_options("settings_from_env", overrides, SETTING_KEYS)
    keyed = {key for pair in _KEY_SETTINGS if any(overrides.get(k) is not None for k in pair) for key in pair}
    values: dict[str, Any] = {}
    for key in SETTING_KEYS:
        value = overrides.get(key)
        if value is None and key not in keyed:
            value = os.environ.get(f"SELFGRAPH_{key.upper()}")
            if value == "" and key not in ("uri", "namespace"):
                value = None
            value = value.lower() if value and key in _CASELESS_ENV else value
        values[key] = value
    if values["namespace"] is None:
        values["namespace"] = "default"
    return GraphSettings(**values)


def misspelt_env(
    key_env: str | None = None, env: Mapping[str, str] | None = None, auth_env: str | None = None
) -> list[tuple[str, str]]:
    """Find SELFGRAPH_* variables that are not settings but are spelt close to one.

    @param key_env (str | None): the variable llm_api_key_env names, which is never reported.
    @param env (Mapping[str, str] | None): the environment to read, defaulting to os.environ.
    @param auth_env (str | None): the variable auth_env names, which is never reported.
    @return (list[tuple[str, str]]): each misspelt name and the variable it most likely meant, sorted by name.
    """
    found = []
    for name in sorted(os.environ if env is None else env):
        key = name[len("SELFGRAPH_") :].lower()
        if name.startswith("SELFGRAPH_") and name not in (key_env, auth_env) and key not in _ENV_KEYS:
            guess = suggest_key(key, list(_ENV_KEYS))
            if guess is not None:
                found.append((name, f"SELFGRAPH_{guess.upper()}"))
    return found


def misspelt_env_text(name: str, meant: str) -> str:
    """The warning for a misspelt SELFGRAPH_* variable.

    @param name (str): the variable as set.
    @param meant (str): the variable it most likely meant.
    @return (str): the warning, such as "SELFGRAPH_READONLY is not a selfgraph setting and is ignored; ...".
    """
    return f"{name} is not a selfgraph setting and is ignored{did_you_mean(meant)}"


@contextmanager
def naming_variable(given: Mapping[str, object], key: str | None = None, prefix: str = "") -> Iterator[None]:
    """Name the SELFGRAPH_* variable a setting came from in an error about it, once.

    @param given (Mapping[str, object]): the settings in use, by key.
    @param key (str | None): the setting every error is about, or None for the one the error's field names.
    @param prefix (str): what the variable has between SELFGRAPH_ and the setting.
    @return (Iterator[None]): the context to check or use the settings in.
    """
    try:
        yield
    except SelfGraphError as exc:
        exc.field = exc.field or key
        name, value = f"SELFGRAPH_{prefix}{(key or exc.field or '').upper()}", given.get(key or exc.field or "")
        env = os.environ.get(name)
        if env is not None and value in (env, env.lower()) and name not in str(exc):
            exc.args = (f"{exc} (from {name})",)
        raise


def _stdin_utf8() -> str:
    """Read stdin as strict UTF-8, dropping a leading byte order mark, whatever error handler the locale chose.

    `sys.stdin` decodes with the locale's handler, which is surrogateescape on
    macOS, so invalid bytes would arrive as lone surrogates instead of raising
    and the caller could not report them as bad input.

    @return (str): the decoded text.
    """
    buffer = getattr(sys.stdin, "buffer", None)
    if buffer is None:
        return sys.stdin.read().encode("utf-8", "surrogateescape").decode("utf-8-sig")
    return buffer.read().decode("utf-8-sig")


def read_text(path: str, field: str | None = None) -> str:
    """Read a UTF-8 text file, or stdin when the path is '-'. A leading byte order mark is dropped.

    @param path (str): the file path, or '-'.
    @param field (str | None): the setting that names the file, when one does.
    @return (str): the text.
    """
    try:
        if path == "-":
            return _stdin_utf8()
        return Path(path).read_text(encoding="utf-8-sig")
    except UnicodeDecodeError as exc:
        raise ValidationError(
            f"cannot read {path!r}: not valid UTF-8; save the file as UTF-8 and try again",
            field=field or "path",
        ) from exc
    except OSError as exc:
        raise ValidationError(f"cannot read {path!r}: {exc.strerror or exc}", field=field) from exc


def _reject_constant(name: str) -> object:
    """Refuse NaN, Infinity, and -Infinity, which Python's json accepts but JSON and the TypeScript SDK do not.

    @param name (str): the constant as written.
    @return (object): never returns; raises ValueError.
    """
    raise ValueError(f"{name} is not a JSON value")


def parse_json(text: str, where: str = "", field: str | None = None) -> object:
    """Parse strict JSON text, naming where it came from in the error.

    A document nested past `_MAX_JSON_DEPTH` raises instead of returning a value, so an
    error cannot leak downstream as data. The depth counts the parsed value itself, not
    the wrapper the caller typed, so `{"k": <deep>}` and `<deep>` agree.

    @param text (str): the JSON text.
    @param where (str): appended to "invalid JSON" in the error, e.g. " in 'graph.json'".
    @param field (str | None): the argument or key at fault, when one is.
    @return (object): the parsed value.
    """
    try:
        value = json.loads(text, parse_constant=_reject_constant)
    except ValueError as exc:
        raise ValidationError(f"invalid JSON{where}: {exc}", field=field) from exc
    try:
        _require_clean_json("JSON", value, safe_ints=False)
    except ValidationError as exc:
        if "nested too deeply" not in str(exc):
            raise
        raise ValidationError(
            f"invalid JSON{where}: nested too deeply; keep it under {_MAX_JSON_DEPTH} levels", field=field
        ) from exc
    return value


def read_json(path: str, field: str = "path") -> object:
    """Read and parse a JSON file, or stdin when the path is '-'.

    @param path (str): the file path, or '-'.
    @param field (str): the argument or key at fault, when the JSON inside is too deep.
    @return (object): the parsed JSON.
    """
    return parse_json(read_text(path), f" in {path!r}", field)


def _json_setting(value: object, what: str) -> object:
    """Read a JSON setting such as the schema: inline JSON when it starts with "{", else a file path ('-' for stdin).

    @param value (object): the inline JSON or the path, or an already parsed value, returned as is.
    @param what (str): the setting name, for the error on bad inline JSON.
    @return (object): the parsed value.
    """
    if not isinstance(value, str):
        return value
    if value.lstrip().startswith("{"):
        return parse_json(value, f" in the inline {what}", what)
    return parse_json(read_text(value, what), f" in {value!r} (the {what} file must be JSON)", what)


_PATTERN_NAMES = re.compile(
    r"([(\[])\s*(?:[A-Za-z_]\w*)?\s*((?::\s*(?:`[^`]+`|\w+)\s*(?:\|\s*:?\s*(?:`[^`]+`|\w+)\s*)*)+)"
)
_NAME_PART = re.compile(r"`([^`]+)`|(\w+)")
_NAME_LITERAL = re.compile(r"""(?:\.\s*name\s*=|\bname\s*:)\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")""")
_QUOTED = r"""(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")"""
_QUOTED_RAW = r"""(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")"""
_ETYPE_FILTER = re.compile(
    rf"""(?:\.\s*etype\s*=|\betype\s*:)\s*{_QUOTED}|\.\s*etype\s+[Ii][Nn]\s*\[((?:[^\]'"]|{_QUOTED_RAW})*)\]"""
)
_QUOTED_ITEM = re.compile(_QUOTED)
_LISTED_NAMES = 20


def cypher_names(query: str) -> tuple[list[str], list[str], list[str]]:
    """Read the node labels, relationship types, and entity name literals a Cypher query matches on.

    Labels come from node patterns, (n:Label), types from relationship patterns, [r:TYPE|OTHER], and names from
    n.name = 'x' or {name: 'x'}. This is a lexical read for advice, not a parse.

    @param query (str): the Cypher query.
    @return (tuple[list[str], list[str], list[str]]): the distinct labels, relationship types, and names, in order.
    """
    labels: dict[str, None] = {}
    types: dict[str, None] = {}
    for opener, names in _PATTERN_NAMES.findall(query):
        for quoted, bare in _NAME_PART.findall(names):
            (labels if opener == "(" else types)[quoted or bare] = None
    literals = {single or double: None for single, double in _NAME_LITERAL.findall(query)}
    return list(labels), list(types), list(literals)


def cypher_etypes(query: str) -> list[str]:
    """Read the relation types a Cypher query compares to r.etype, as = 'x', {etype: 'x'}, or IN ['x', 'y'].

    @param query (str): the Cypher query.
    @return (list[str]): the distinct relation types, in order.
    """
    found: dict[str, None] = {}
    for match in _ETYPE_FILTER.finditer(query):
        single, double, items = match.groups()
        if items is None:
            found[single if single is not None else double] = None
        for one, two in _QUOTED_ITEM.findall(items or ""):
            found[one or two] = None
    return list(found)


def _squash(text: str) -> str:
    """Collapse whitespace and casefold, so a literal matches a stored name that differs only in case or spacing.

    @param text (str): the text.
    @return (str): the squashed text.
    """
    return casefold(" ".join(text.split()))


async def _candidate_names(store: GraphStore, ns: str, literals: list[str]) -> set[str]:
    """Read only the entity names a name literal could squash-match, through the match-key index.

    @param store (GraphStore): the graph store.
    @param ns (str): namespace.
    @param literals (list[str]): the name literals a query compares against.
    @return (set[str]): the candidate entity names.
    """
    lookup = getattr(store, "entities_matching", None)
    if lookup is None:
        return {e.name for e in await scan_entities(store, ns)}
    keys = sorted({f"form:{_fold(' '.join(literal.split()))}" for literal in literals})
    return {row["name"] for row in await lookup(ns, keys) if row.get("name") is not None}


async def _cypher_notes(graph: SelfGraph, query: str) -> list[str]:
    """Explain likely mistakes in a Cypher query that found nothing; see checked_cypher.

    @param graph (SelfGraph): the open graph.
    @param query (str): the Cypher query.
    @return (list[str]): one note per suspect label, relationship type, or name literal.
    """
    labels, types, literals = cypher_names(query)
    edge = getattr(graph.store, "relation_edge", None)
    etypes = cypher_etypes(query) if edge else []
    if not (labels or types or literals or etypes):
        return []
    ns = graph.namespace
    at = await read_at(graph.store, ns)
    catalog = getattr(graph.store, "catalog", None)
    entities = None
    if catalog is not None and at is None:
        found_types, found_relations = await catalog(ns)
        entity_types, stored_types = sorted(found_types), sorted(found_relations)
    else:
        entities = await scan_entities(graph.store, ns)
        relations = await scan_relations(graph.store, ns, at)
        entity_types = sorted({e.type for e in entities})
        stored_types = sorted({r.type for r in relations})
    advice = f"match [r:{edge}] and filter on r.etype"
    physical = {*LABELS, *EDGE_TYPES, *PREFERENCE_EDGE_TYPES, *getattr(graph.store, "query_labels", ())}
    type_match = getattr(graph.store, "type_match", None) or ""
    type_label = getattr(graph.store, "type_label", None)
    unlabeled = {
        t for t in entity_types if type_match and t not in physical and not (type_label and type_label.fullmatch(t))
    }
    notes = []
    for kind, used, stored in (
        ("label", labels, entity_types),
        ("relationship type", types, stored_types),
    ):
        listed = ", ".join(stored[:_LISTED_NAMES]) or "none"
        for name in used:
            on_edge = kind != "label" and edge and name != edge
            if kind == "label" and name in unlabeled:
                notes.append(
                    f"label {name!r} is an entity type, not a label in this store; {type_match.replace('{}', name)}"
                )
                continue
            if name in physical or name in stored:
                if on_edge:
                    notes.append(f"{kind} {name!r} is not an edge type in this store; {advice} = {name!r}")
                continue
            note = f"{kind} {name!r} is not stored in namespace {ns!r}; stored: {listed}"
            notes.append(f"{note}; {advice}" if on_edge else note)
    listed = ", ".join(stored_types[:_LISTED_NAMES]) or "none"
    for name in etypes:
        if name not in physical and name not in stored_types and name not in types:
            notes.append(f"relationship type {name!r} is not stored in namespace {ns!r}; stored: {listed}")
    names = {e.name for e in entities} if entities is not None else await _candidate_names(graph.store, ns, literals)
    squashed: dict[str, str] = {}
    for name in sorted(names):
        squashed.setdefault(_squash(name), name)
    for literal in literals:
        near = squashed.get(_squash(literal))
        if literal not in names and near is not None:
            notes.append(f"no entity in namespace {ns!r} is named {literal!r}, but one is named {near!r}")
    return notes


async def checked_cypher(graph: SelfGraph, query: str, params: Mapping[str, Any] | None) -> CypherResult:
    """Run a Cypher query and, when it returns no rows or fails, explain likely mistakes.

    A note names each label or relationship type the namespace never stored (internal ones and the store's own
    physical names count as stored) and each name literal no entity has exactly while one differs only by letter
    case or spacing. On a store that keeps every relation under one edge type, such as HydraDB, a note also says to
    match that type and filter on r.etype, and on a store that keeps an entity type out of labels, such as Kuzu, a
    note says how to match that type. A note also names each r.etype value in a filter that the namespace never
    stored. Notes go in the result's warnings, or are appended to the StoreError of a failed query. On a store with
    a catalog read the type sets come from it, and name literals are looked up through the match-key index, so the
    checks stay cheap on a large graph.

    @param graph (SelfGraph): the open graph.
    @param query (str): the Cypher query.
    @param params (Mapping[str, Any] | None): the query parameters.
    @return (CypherResult): the result, with warnings when it is empty.
    """
    try:
        result = await graph.run_cypher(query, params)
    except StoreError as exc:
        if exc.code == "cypher_run_limit":
            raise
        notes = await _cypher_notes(graph, query)
        if notes:
            raise type(exc)(f"{exc}; {'; '.join(notes)}", code=exc.code) from exc
        raise
    if not result.rows:
        result.warnings = await _cypher_notes(graph, query)
    return result


def bind_params(query: str, params: Mapping[str, Any] | None) -> dict[str, Any]:
    """Check a raw query's $name parameters are all supplied and drop the supplied ones it never references.

    References inside string literals, backtick identifiers, and comments are ignored, so an engine that
    returns null for an unbound parameter or rejects an unused one never sees either.

    @param query (str): the raw Cypher statement.
    @param params (Mapping[str, Any] | None): the supplied parameters, or None.
    @return (dict[str, Any]): the supplied parameters the query references.
    """
    given = dict(params or {})
    referenced = referenced_params(query, given)
    return {key: value for key, value in given.items() if key in referenced}


def surfaced(result: _Hinted, mcp: bool = False) -> _Hinted:
    """Reword an insert, sync, or code index result's warnings, or a prune result's note, for the CLI and MCP server,
    which take settings from flags or the environment.

    @param result (InsertResult | SyncResult | CodeIndexResult | PruneResult): the insert, sync, code index, or prune
        result.
    @param mcp (bool): word the SDK calls that have an MCP tool as that tool, for the MCP server.
    @return (InsertResult | SyncResult | CodeIndexResult | PruneResult): the same result.
    """
    if isinstance(result, (InsertResult, SyncResult, CodeIndexResult)):
        for warning in result.warnings:
            warning.message = surface_hint(warning.message, mcp)
    elif result.note is not None:
        result.note = surface_hint(result.note, mcp)
    return result


def scheduled_prune(options: Mapping[str, Any]) -> dict[str, Any]:
    """The prune arguments of a scheduled maintenance run: the given ones, or with no criterion set, orphans and the
    history retired over 30 days ago added to them.

    @param options (Mapping[str, Any]): graph.maintenance.prune arguments.
    @return (dict[str, Any]): the arguments each run passes to prune.
    """
    if any(options.get(key) is not None and options.get(key) is not False for key in _PRUNE_CRITERIA):
        return dict(options)
    return {**options, **SCHEDULED_PRUNE}


async def maintain(graph: SelfGraph, prune: Mapping[str, Any]) -> str:
    """Run one scheduled maintenance pass, a prune, and describe it in one line.

    @param graph (SelfGraph): the open graph.
    @param prune (Mapping[str, Any]): the prune arguments, from scheduled_prune.
    @return (str): the counts of entities, relations, and retired versions the prune removed, or would on a dry run.
    """
    result = surfaced(await graph.maintenance.prune(**prune))
    line = (
        f"prune dry_run={str(result.dry_run).lower()} entities={len(result.entity_ids)} "
        f"relations={len(result.relation_ids)} retired_versions={sum(result.retired_versions.values())}"
    )
    return line if result.note is None else f"{line}; {result.note}"


def present(**fields: object) -> dict[str, Any]:
    """Keep the fields that are not None, so only those reach an SDK update.

    @param fields (object): the candidate fields.
    @return (dict[str, Any]): the fields that were given.
    """
    return {key: value for key, value in fields.items() if value is not None}


def store_kind(settings: GraphSettings) -> str:
    """The store name the settings resolve to: the named store, else hydradb.

    @param settings (GraphSettings): the resolved store configuration.
    @return (str): the lowercase store name.
    """
    if settings.store is not None and not isinstance(settings.store, str):
        raise ValidationError(
            f"store takes a store name such as 'sqlite', got {type_name(settings.store)}; pass a store object to "
            "SelfGraph(...) instead",
            code="invalid_setting",
            field="store",
        )
    return (settings.store or "hydradb").lower()


def _older_file() -> str:
    """The project's older embedded file: its SQLite file, unless that one is empty beside a Kuzu file.

    @return (str): the SQLite file or the Kuzu file, which need not exist.
    """
    from .stores.sqlite import holds_nodes

    sqlite, kuzu = _default_store_path("sqlite"), _kuzu_file()
    return sqlite if os.path.exists(sqlite) and (not os.path.exists(kuzu) or holds_nodes(sqlite)) else kuzu


def _legacy_file(settings: GraphSettings) -> str | None:
    """The older embedded store the default opens or refuses instead of this project's node, when not yet migrated.

    @param settings (GraphSettings): the resolved store configuration.
    @return (str | None): "sqlite" or "kuzu" for the project's older file, or None when the settings open the node.
    """
    if settings.store or settings.uri or os.path.exists(os.path.join(_default_store_path("hydradb"), "migrated")):
        return None
    older = _older_file()
    if older == _default_store_path("sqlite"):
        return "sqlite"
    if older != _default_store_path() and os.path.isdir(_default_store_path("hydradb")):
        return None
    return "kuzu" if os.path.exists(older) else None


def resolved_kind(settings: GraphSettings) -> str:
    """The store name the settings open here: sqlite for an older SQLite file not yet migrated, else store_kind.

    @param settings (GraphSettings): the resolved store configuration.
    @return (str): the lowercase store name.
    """
    return "sqlite" if _legacy_file(settings) == "sqlite" else store_kind(settings)


def ignored_settings(settings: GraphSettings) -> list[str]:
    """The connection settings that are set but ignored by the store the settings resolve to.

    @param settings (GraphSettings): the resolved store configuration.
    @return (list[str]): the ignored setting names, such as "database" for kuzu.
    """
    return [key for key in _IGNORED_BY_STORE.get(resolved_kind(settings), ()) if getattr(settings, key)]


def _require_server_uri(kind: str, uri: str) -> None:
    """Reject a server store URI with an unencoded user or password, or a scheme-less Kuzu or SQLite path.

    @param kind (str): the resolved store name.
    @param uri (str): the configured URI.
    @return (None): nothing; raises ValidationError on a path or on an unencoded user or password.
    """
    require_encoded_userinfo(uri)
    if split_scheme(uri)[0]:
        return
    if uri.endswith(".kuzu"):
        engine, hint = "Kuzu", STORE_KUZU_HINT
    elif uri == ":memory:" or (kind != "falkordb" and uri.endswith((".sqlite", ".db"))) or "/" in uri or os.sep in uri:
        engine, hint = "SQLite", STORE_SQLITE_HINT
    else:
        return
    raise ValidationError(
        f"{mask_uri(uri)!r} is not a URI for the {kind!r} store; this looks like a {engine} path; {hint}",
        code="invalid_setting",
        field="uri",
    )


def _falkor_address(uri: str) -> tuple[Any, int | None, bool]:
    """Parse a FalkorDB address: host:port, or a redis://, rediss://, falkor://, or falkors:// URL.

    urlparse refuses some netlocs (such as an unbalanced [ or ] in the host) with a ValueError that quotes the netloc,
    so that error is turned into the masked address error after its except block, leaving it out of the traceback.

    @param uri (str): the address.
    @return (tuple[Any, int | None, bool]): the parsed URL, its port (None when absent), and whether it asks for
        TLS (rediss:// or falkors://).
    """
    from urllib.parse import urlparse

    scheme = split_scheme(uri)[0].lower()
    if scheme and scheme not in _FALKOR_SCHEMES:
        raise ValidationError(
            f"invalid FalkorDB address {mask_uri(uri)!r}: the 'falkordb' store expects {_FALKOR_ADDRESS}",
            code="invalid_setting",
            field="uri",
        )
    try:
        parsed = urlparse(uri if scheme else f"//{uri}")
        port = parsed.port
    except ValueError:
        parsed, port = None, 0
    if port == 0:
        raise ValidationError(
            f"invalid FalkorDB address {mask_uri(uri)!r}: expected host:port with a port from 1 to 65535",
            code="invalid_setting",
            field="uri",
        )
    return parsed, port, scheme in ("rediss", "falkors")


def _require_postgres(settings: GraphSettings) -> None:
    """Reject a postgres store setting without a postgresql:// URI or without the pg_hydradb graph name.

    @param settings (GraphSettings): the resolved settings.
    @return (None): nothing; raises ValidationError with code invalid_setting.
    """
    from .stores.pg_hydradb import require_postgres_uri

    require_postgres_uri(settings.uri)
    if not settings.database:
        raise ValidationError(
            f"the 'postgres' store needs the pg_hydradb graph name; pass {setting_hint('database')}",
            code="invalid_setting",
            field="database",
        )


def _url_unquote(text: str) -> str:
    """Decode the percent escapes of a URL user or password, rejecting a malformed escape as the TypeScript SDK does.

    @param text (str): the user or password as written in the URL.
    @return (str): the decoded text; raises ValidationError for a % not followed by two hex digits or escapes that
        are not UTF-8, without quoting the text.
    """
    from urllib.parse import unquote

    if re.search(r"%(?![0-9A-Fa-f]{2})", text):
        raise ValidationError(MALFORMED_USERINFO_ESCAPE, code="invalid_setting", field="uri")
    try:
        return unquote(text, errors="strict")
    except UnicodeDecodeError:
        raise ValidationError(MALFORMED_USERINFO_ESCAPE, code="invalid_setting", field="uri") from None


def _falkor_credentials(uri: str, auth: object) -> tuple[str | None, str | None]:
    """The user name and password a FalkorDB store logs in with: auth, else the URL's, percent-decoded.

    @param uri (str): the address.
    @param auth (object): the auth setting.
    @return (tuple[str | None, str | None]): the user name and password, None when empty.
    """
    parsed, _, _ = _falkor_address(uri)
    if auth:
        from .stores._cypher import parse_auth

        username, password = parse_auth(auth, None)
    else:
        username, password = _url_unquote(parsed.username or ""), _url_unquote(parsed.password or "")
    return username or None, password or None


def _falkor_store(uri: str, settings: GraphSettings) -> GraphStore:
    """A FalkorDB store from host:port or a redis:// style URL; auth, else the URL credentials, logs in.

    @param uri (str): the address.
    @param settings (GraphSettings): the resolved auth and database settings.
    @return (GraphStore): the store.
    """
    parsed, port, tls = _falkor_address(uri)
    username, password = _falkor_credentials(uri, settings.auth)
    from .stores.falkordb import FalkorDBStore

    credentials: dict[str, Any] = {k: v for k, v in (("username", username), ("password", password)) if v}
    if tls:
        credentials["ssl"] = True
    return FalkorDBStore(
        host=parsed.hostname or "localhost",
        port=port or 6379,
        graph=settings.database or "selfgraph",
        read_only=_switch(settings.read_only),
        **credentials,
    )


def _cloud_store(settings: GraphSettings) -> GraphStore:
    """A hosted HydraDB store, which takes the API key as auth and its default address when no uri is set.

    @param settings (GraphSettings): the resolved uri, auth and database settings.
    @return (GraphStore): the store, not yet connected.
    """
    from .stores.hydradb_cloud import CLOUD_URI, HydraDBCloudStore

    key = settings.auth if isinstance(settings.auth, str) else ""
    return HydraDBCloudStore(settings.database or "", api_key=key, uri=settings.uri or CLOUD_URI)


def _work_tree() -> str | None:
    """The nearest folder below home holding .git, from this one up. @return (str | None): its real path, or None."""
    top = os.path.realpath(os.path.expanduser("~"))
    root = os.path.realpath(os.getcwd())
    while not os.path.exists(os.path.join(root, ".git")) and root != top and os.path.dirname(root) != root:
        root = os.path.dirname(root)
    return root if root != top and os.path.exists(os.path.join(root, ".git")) else None


def _folder_id(root: str) -> str:
    """Name a folder uniquely. @param root (str): its real path. @return (str): <folder name>-<hash of its path>."""
    digest = hashlib.sha256(root.encode("utf-8", "surrogateescape")).hexdigest()[:12]
    return f"{os.path.basename(root)}-{digest}"


def _active_namespace(settings: GraphSettings) -> str:
    """The namespace a graph opens: the one set, or with namespace_from the current git branch's or work tree's own.

    @param settings (GraphSettings): the checked settings.
    @return (str): <namespace>, <namespace>:branch:<branch>, or <namespace>:worktree:<folder name>-<hash of its path>;
        a branch name cannot hold ":", so no two branches share one.
    """
    base = "default" if settings.namespace is None else settings.namespace
    if settings.namespace_from in (None, "", "off"):
        return base
    if settings.namespace_from == "worktree":
        root = _work_tree()
        if root is None:
            raise ValidationError(
                "the current folder is in no git work tree below the home folder to name the namespace after; run "
                f"inside one, or set {setting_hint('namespace_from')} to off",
                code="invalid_setting",
                field="namespace_from",
            )
        name = _folder_id(root)
    else:
        try:
            name = git_bytes(["branch", "--show-current"], "namespace_from").decode("utf-8").removesuffix("\n")
        except UnicodeDecodeError as exc:
            raise ValidationError(
                "the current branch's name is not valid UTF-8, so the namespace cannot be named after it; rename the "
                f"branch, or set {setting_hint('namespace_from')} to worktree or off",
                code="invalid_setting",
                field="namespace_from",
            ) from exc
        if not name:
            raise ValidationError(
                "HEAD is detached, so there is no branch to name the namespace after; check out a branch, or set "
                f"{setting_hint('namespace_from')} to worktree or off",
                code="invalid_setting",
                field="namespace_from",
            )
    return f"{base}:{settings.namespace_from}:{name}"


def _default_store_path(kind: str = "kuzu") -> str:
    """The default store path: one per project, the nearest folder below home holding .git, else this folder.

    @param kind (str): kuzu, ladybug, or sqlite, which names the file extension, or hydradb for the local node's folder.
    @return (str): ~/.selfgraph/projects/<folder name>-<hash of its path>.<kind>, or ~/.selfgraph/default.<kind> when
        the project is the home folder or the filesystem root.
    """
    home = os.path.expanduser("~")
    root = _work_tree() or os.path.realpath(os.getcwd())
    if root == os.path.realpath(home) or os.path.dirname(root) == root:
        return os.path.join(home, ".selfgraph", f"default.{kind}")
    return os.path.join(home, ".selfgraph", "projects", f"{_folder_id(root)}.{kind}")


def _repo_origin(root: str) -> str | None:
    """The origin remote URL a work tree's .git/config names.

    @param root (str): the work tree.
    @return (str | None): the URL, or None when .git is no folder or names no origin.
    """
    try:
        text = Path(root, ".git", "config").read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    section = re.search(r'^\s*\[remote "origin"\](.*(?:\n(?!\s*\[).*)*)', text, re.M)
    url = re.search(r"^\s*url\s*=\s*(.+?)\s*$", section[1], re.M) if section else None
    return url[1] if url else None


def _note_other_repo(store: str, read_only: bool, new: bool) -> None:
    """Warn when this project's default store was made for another repository at the same path, else record this one.

    @param store (str): the default store path, for the warning.
    @param read_only (bool): whether the store opens read-only, which records nothing.
    @param new (bool): whether the store is only now created, so no other repository made it. It takes over a record
        that no other default store here is left for.
    @return (None): nothing; the repository is kept as a hash of its origin URL next to the store.
    """
    root = _work_tree()
    origin = _repo_origin(root) if root else None
    if origin is None:
        return
    marker = _default_store_path("origin")
    digest = hashlib.sha256(origin.encode("utf-8", "surrogateescape")).hexdigest()
    kept = (_default_store_path(kind) for kind in (*_FILE_STORES, "hydradb"))
    try:
        if new and not any(path != store and os.path.exists(path) for path in kept):
            raise FileNotFoundError
        recorded = Path(marker).read_text(encoding="utf-8").strip()
    except FileNotFoundError:
        if not read_only:
            with suppress(OSError):
                Path(marker).write_text(f"{digest}\n", encoding="utf-8")
        return
    except OSError:
        return
    if recorded != digest and not new:
        _log.warning(
            "the default store %r was made for another repository at this path; set the uri to a new file to keep "
            "the two graphs apart, or delete %r to keep using it",
            store,
            marker,
        )


def _kuzu_file() -> str:
    """This project's Kuzu file, else ~/.selfgraph/default.kuzu, which every project shared in earlier releases.

    @return (str): the project's Kuzu file, or the shared one when only that exists.
    """
    path = _default_store_path()
    shared = os.path.join(os.path.expanduser("~"), ".selfgraph", "default.kuzu")
    return shared if not os.path.exists(path) and os.path.exists(shared) else path


def _require_store_file(path: str, read_only: bool) -> None:
    """Refuse a read-only open of an embedded store file that does not exist, since opening it would create it.

    @param path (str): the store file, already expanded.
    @param read_only (bool): whether the store opens read-only.
    @return (None): nothing; raises StoreError with code database_not_found.
    """
    if read_only and path not in ("", ":memory:") and not split_scheme(path)[0] and not os.path.exists(path):
        raise missing_store(f"no store exists at {os.path.abspath(path)!r}", "uri")


def absent_store(settings: GraphSettings) -> Readiness | None:
    """Report an embedded store file that does not exist as unreachable, since opening it to read it would create it.

    @param settings (GraphSettings): the checked settings.
    @return (Readiness | None): a not ready report whose error names the missing file and whose tiers are left to the
        caller, or None for a store that has its file, keeps none, or sits below a file, which opening reports.
    """
    kind = store_kind(settings)
    if kind not in _FILE_STORES:
        return None
    path = os.path.expanduser(settings.uri or (_kuzu_file() if kind == "kuzu" else _default_store_path(kind)))
    if path == ":memory:" or split_scheme(path)[0] or os.path.exists(path):
        return None
    folder = os.path.dirname(os.path.abspath(path))
    while not os.path.exists(folder):
        folder = os.path.dirname(folder)
    if not os.path.isdir(folder):
        return None
    return Readiness(
        ready=False,
        store={"kuzu": "KuzuStore", "ladybug": "LadybugStore", "sqlite": "SQLiteStore"}[kind],
        namespace=_active_namespace(settings),
        reachable=False,
        error=(
            f"no store exists at {os.path.abspath(path)!r}; the first save creates it, so check the path if it should "
            "hold data"
        ),
        error_code="database_not_found",
        has_schema=settings.schema is not None,
        tiers={},
    )


def is_loopback(name: str | None) -> bool:
    """Whether a host name or address names this machine: localhost, an address in 127.0.0.0/8, or ::1.

    @param name (str | None): the name, with or without IPv6 brackets.
    @return (bool): True for a loopback name.
    """
    name = (name or "").lower().removeprefix("[").removesuffix("]")
    if name == "localhost":
        return True
    try:
        address = ipaddress.ip_address(name)
    except ValueError:
        return False
    return str(address) == "::1" or (address.version == 4 and address.is_loopback)


def _private_default(path: str, kind: str) -> None:
    """Create the missing folders from ~/.selfgraph down to a default store 0700, and a new default SQLite file 0600.

    @param path (str): the default store path, under ~/.selfgraph.
    @param kind (str): hydradb when the path is the store's folder, else the embedded store kind it names a file for.
    @return (None): nothing; leaves an existing folder or file as it is, and paths outside ~/.selfgraph alone.
    """
    top = os.path.join(os.path.expanduser("~"), ".selfgraph")
    folder = path if kind == "hydradb" else os.path.dirname(path)
    if os.path.commonpath([top, folder]) != top:
        return
    parts = os.path.relpath(folder, top).split(os.sep)
    try:
        for depth in range(len(parts) + 1):
            step = os.path.normpath(os.path.join(top, *parts[:depth]))
            with suppress(FileExistsError):
                os.mkdir(step, 0o700)
        if kind == "sqlite":
            os.close(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
    except OSError:
        pass


def _new_default(path: str, kind: str) -> None:
    """Create what a default store needs, saying where a new one goes and which stores same-named folders have.

    @param path (str): the default store path.
    @param kind (str): the store kind, as _private_default takes it.
    @return (None): nothing.
    """
    if not os.path.exists(path):
        parent, stem = os.path.dirname(path), os.path.basename(path).removesuffix(f".{kind}")
        name, digest = stem[:-13], stem[-13:]
        store = re.compile(rf"{re.escape(name)}-[0-9a-f]{{12}}\.(?:kuzu|ladybug|sqlite|hydradb)")
        others: list[str] = []
        if re.fullmatch("-[0-9a-f]{12}", digest) and os.path.isdir(parent):
            others = sorted(os.path.join(parent, entry) for entry in os.listdir(parent) if store.fullmatch(entry))
        new = f"this folder has no default {kind} store yet, so SelfGraph creates {path!r}"
        if others:
            _log.warning(
                "%s; stores of folders named %r exist: %s; a moved project or another worktree does not find its "
                "earlier graph, so to open one of the files, set the store and the uri to it",
                new,
                name,
                ", ".join(map(repr, others)),
            )
        else:
            _log.info("%s", new)
    _private_default(path, kind)


def _build_store(settings: GraphSettings) -> GraphStore:
    settings = _store_login(settings)
    kind = store_kind(settings)
    for key in ignored_settings(settings):
        _log.warning("%s is ignored by store %s", key, resolved_kind(settings))
    read_only = _switch(settings.read_only)
    if kind in ("kuzu", "ladybug"):
        from .stores.kuzu import KuzuStore, _open_here
        from .stores.ladybug import LadybugStore

        embedded = LadybugStore if kind == "ladybug" else KuzuStore
        path = os.path.expanduser(settings.uri or (_kuzu_file() if kind == "kuzu" else _default_store_path(kind)))
        if kind == "kuzu" and not settings.uri and path != _default_store_path():
            _log.warning(
                "this project has no Kuzu file, so SelfGraph opens %r, the Kuzu file every project shared in earlier "
                "releases; set the uri to a new file to keep this project separate",
                path,
            )
        _require_store_file(path, read_only)
        new = not os.path.exists(path)
        if not settings.uri and not read_only:
            _new_default(path, kind)
        if not settings.uri:
            _note_other_repo(path, read_only, new)
        busy_timeout = _busy_timeout(settings.kuzu_busy_timeout, "kuzu_busy_timeout", 0.0)
        if read_only and path != ":memory:" and not _open_here(path):
            return embedded(path, read_only=True, busy_timeout=busy_timeout)
        return embedded(path, busy_timeout=busy_timeout)
    if kind == "sqlite":
        from .stores.sqlite import SQLiteStore

        path = settings.uri or _default_store_path(kind)
        _require_store_file(os.path.expanduser(path), read_only)
        new = not os.path.exists(path)
        if not settings.uri and not read_only:
            _new_default(path, kind)
        if not settings.uri:
            _note_other_repo(path, read_only, new)
        return SQLiteStore(path, read_only=read_only, busy_timeout=_busy_timeout(settings.sqlite_busy_timeout))
    if kind == "hydradb" and not settings.uri:
        return _local_store(settings, read_only)
    if kind in ("neo4j", "cypher", "memgraph"):
        from .stores.cypher import CypherStore, Neo4jStore

        store_cls = Neo4jStore if kind == "neo4j" else CypherStore
        return store_cls(settings.uri, auth=settings.auth, database=settings.database, read_only=read_only)
    if kind == "falkordb":
        return _falkor_store(settings.uri, settings)
    if kind == "hydradb-cloud":
        return _cloud_store(settings)
    if kind == "postgres":
        from .stores.pg_hydradb import PgHydraDBStore

        return PgHydraDBStore(settings.uri, graph=settings.database, namespace=settings.namespace or "default")
    from .stores.hydradb import HydraDBStore

    return HydraDBStore(
        settings.uri,
        auth=settings.auth,
        database=settings.database,
        tenant=settings.tenant,
        sub_tenant=settings.sub_tenant,
    )


async def store_place(store: GraphStore, settings: GraphSettings) -> dict[str, str]:
    """Where an open store keeps its graph, for init to print.

    @param store (GraphStore): the initialized store the settings opened.
    @param settings (GraphSettings): the settings it was built from.
    @return (dict[str, str]): path for an embedded file; else uri, without credentials, and server_version when the
        server names one over Bolt.
    """
    opened: Any = store
    if resolved_kind(settings) in _FILE_STORES:
        return {"path": opened._path if resolved_kind(settings) != "sqlite" else opened.path}
    place = {"uri": mask_uri(settings.uri or getattr(opened, "uri", None) or f"bolt://127.0.0.1:{opened.port}")}
    server_version = getattr(opened, "_server_version", None)
    version = await server_version() if server_version else None
    return {**place, "server_version": version} if version else place


def _local_store(settings: GraphSettings, read_only: bool) -> GraphStore:
    """Open this project's local HydraDB node, or with no store set an older SQLite file not yet migrated into it.

    @param settings (GraphSettings): the resolved store configuration.
    @param read_only (bool): whether the store opens read-only.
    @return (GraphStore): the store; raises StoreError when only an older Kuzu file holds the project's graph.
    """
    from .stores._local import LocalHydraDBStore

    legacy = _legacy_file(settings)
    if legacy == "sqlite":
        from .stores.sqlite import SQLiteStore

        sqlite = _default_store_path("sqlite")
        _log.warning(
            "this project's graph is in the SQLite file %r, so SelfGraph keeps using it; run selfgraph migrate "
            "to copy it into HydraDB, the default store",
            sqlite,
        )
        return SQLiteStore(sqlite, read_only=read_only, busy_timeout=_busy_timeout(settings.sqlite_busy_timeout))
    if legacy == "kuzu":
        kuzu = _kuzu_file()
        shared = (
            f"; it is the file every project shared in earlier releases, so migrate copies all of it into this "
            f"project, or {STORE_HYDRADB_HINT} to start this project empty"
            if kuzu != _default_store_path()
            else ""
        )
        steps = [] if importlib.util.find_spec("kuzu") else [install_command("kuzu")]
        steps += [
            "selfgraph migrate",
            "selfgraph install again for the agents you set up, such as selfgraph install claude",
        ]
        raise StoreError(
            f"no store is set, so SelfGraph now uses HydraDB, but this project's graph is in the Kuzu file "
            f"{kuzu!r}; to copy it into HydraDB run {', then '.join(steps)}; or {STORE_KUZU_HINT}{shared}",
            code="store_migration_required",
            field="store",
        )
    folder = _default_store_path("hydradb")
    _require_store_file(folder, read_only)
    new = not os.path.exists(folder)
    if not read_only:
        _new_default(folder, "hydradb")
    start = _start_local(settings.start_local)
    _note_other_repo(folder, read_only, new)
    local = LocalHydraDBStore(
        folder,
        database=settings.database,
        tenant=settings.tenant,
        sub_tenant=settings.sub_tenant,
        start=start,
        setup=not read_only or bool(start),
    )
    if not settings.store and not read_only:
        opened = local.initialize

        async def initialize() -> None:
            """Open the node, then mark the project migrated so the default stays on it.

            @return (None): nothing; a node that does not open leaves the project unmarked.
            """
            await opened()
            Path(folder, "migrated").touch()

        local.initialize = initialize
    return local


def _remove_files(path: str, suffixes: tuple[str, ...] = ("", "-wal", "-shm")) -> None:
    """Delete a database file and its WAL sidecars, skipping any that are missing.

    @param path (str): the database file.
    @param suffixes (tuple[str, ...]): the suffixes to delete, the main file being "".
    @return (None): nothing.
    """
    for suffix in suffixes:
        with suppress(FileNotFoundError):
            os.remove(path + suffix)


def _is_sqlite(path: str) -> bool:
    """Whether a path is a SQLite database file, by its header.

    @param path (str): the file or folder.
    @return (bool): True for a SQLite file.
    """
    try:
        with open(path, "rb") as head:
            return head.read(16) == b"SQLite format 3\x00"
    except OSError as error:
        if isinstance(error, PermissionError) or os.path.isdir(path):
            return False
        raise


_Reading = tuple[list[str], list[str], Callable[[str], Awaitable[list[SnapshotRow] | list[dict[str, Any]]]]]
_DUMP = (
    "import json, sys; sys.path = [p for p in sys.path if p]; from selfgraph.runtime import dump_graph; "
    "dump_graph(sys.argv[1], json.loads(sys.argv[2]), float(sys.argv[3]))"
)


async def _in_namespace(
    store: GraphStore, ns: str, options: dict[str, Any], call: Callable[..., Awaitable[_T]], *args: object
) -> _T:
    """Run one SelfGraph method on a namespace of a store through a graph closed after it, leaving the store open."""
    graph = SelfGraph(store=store, namespace=ns, **options)
    try:
        return await call(graph, *args)
    finally:
        await graph.close()


@asynccontextmanager
async def _read_store(source: GraphStore, options: dict[str, Any]) -> AsyncIterator[_Reading]:
    """Read a store's namespaces, those holding only a schema included, those holding only deletion records, and
    each namespace's snapshot.

    @param source (GraphStore): the store to read, closed on exit.
    @param options (dict[str, Any]): the telemetry options of the graphs that read.
    @return (AsyncIterator[_Reading]): the namespaces, the skipped ones, and the snapshot reader.
    """
    async with SelfGraph(store=source, **options) as reader:
        names = [info.namespace for info in await reader.namespaces()]
        runner: Any = source
        names = sorted({*names, *await runner.count_nodes_by_ns(L_SCHEMA)})
        skipped = sorted(set(await runner.count_nodes_by_ns(L_TOMBSTONE)) - set(names))
        export = partial(SelfGraph.export_snapshot, allow_inconsistent=True)
        yield names, skipped, lambda ns: _in_namespace(source, ns, options, export)


def dump_graph(path: str, options: dict[str, Any], busy_timeout: float) -> None:
    """Print a Kuzu file's namespaces as one JSON line, then each namespace's snapshot rows as one line each.

    @param path (str): the Kuzu file.
    @param options (dict[str, Any]): the telemetry options of the graphs that read.
    @param busy_timeout (float): seconds to wait for another process to close the file.
    @return (None): nothing; a SelfGraphError is printed as an error line.
    """
    from .stores.kuzu import KuzuStore

    def put(value: object) -> None:
        sys.stdout.write(json.dumps(value) + "\n")
        sys.stdout.flush()

    async def dump() -> None:
        async with _read_store(KuzuStore(path, busy_timeout=busy_timeout), options) as (names, skipped, export):
            put({"namespaces": names, "skipped": skipped})
            for ns in names:
                put([row.model_dump() if isinstance(row, BaseModel) else row for row in await export(ns)])

    try:
        asyncio.run(dump())
    except SelfGraphError as exc:
        put({"error": str(exc), "code": exc.code, "field": exc.field})


@asynccontextmanager
async def _read_apart(path: str, options: dict[str, Any], busy_timeout: float) -> AsyncIterator[_Reading]:
    """Read a Kuzu file in a child process, since the kuzu and ladybug packages cannot load into one Python process.

    @param path (str): the Kuzu file.
    @param options (dict[str, Any]): the telemetry options of the graphs that read.
    @param busy_timeout (float): seconds to wait for another process to close the file.
    @return (AsyncIterator[_Reading]): the namespaces, the skipped ones, and the snapshot reader.
    """
    child = await asyncio.create_subprocess_exec(
        sys.executable,
        "-c",
        _DUMP,
        path,
        json.dumps(options),
        str(busy_timeout),
        stdout=asyncio.subprocess.PIPE,
        limit=sys.maxsize,
    )
    out = child.stdout
    if out is None:
        raise StoreError(f"could not read the Kuzu graph at {path!r}; the reader has no output pipe")

    async def line() -> object:
        text = await out.readline()
        if not text:
            raise StoreError(f"could not read the Kuzu graph at {path!r}; the reader stopped, see its error above")
        value = json.loads(text)
        if isinstance(value, dict) and "error" in value:
            raise StoreError(value["error"], code=value["code"], field=value["field"])
        return value

    try:
        head = cast(dict[str, Any], await line())
        order = iter(head["namespaces"])

        async def export(ns: str) -> list[dict[str, Any]]:
            """Read one namespace's snapshot rows, skipping the lines of the namespaces before it.

            @param ns (str): the namespace, in the order the reader listed them.
            @return (list[dict[str, Any]]): the namespace's snapshot rows.
            """
            while next(order) != ns:
                await line()
            return cast(list[dict[str, Any]], await line())

        yield head["namespaces"], head["skipped"], export
    finally:
        if child.returncode is None:
            child.kill()
        await child.wait()


@asynccontextmanager
async def _held(store: GraphStore, options: dict[str, Any]) -> AsyncIterator[SelfGraph]:
    """Hold a store through a graph that is closed even when nothing ever opened it.

    @param store (GraphStore): the store to hold.
    @param options (dict[str, Any]): the telemetry options of the graph.
    @return (AsyncIterator[SelfGraph]): the graph, not yet initialized.
    """
    graph = SelfGraph(store=store, **options)
    try:
        yield graph
    finally:
        await graph.close()


async def _copy_graph(
    source: GraphStore | str,
    target: GraphStore,
    to: str,
    hint: str,
    only: str | None = None,
    shared: bool = False,
    options: dict[str, Any] | None = None,
    busy_timeout: float = 0.0,
) -> list[dict[str, Any]]:
    """Copy every namespace of one store, history included, into another that holds none, through snapshots.

    @param source (GraphStore | str): the store to read, or a Kuzu file to read in a child process.
    @param target (GraphStore): the store to write; only unchanged imported rows are removed on failure.
    @param to (str): the target's path or URI, for the error when it already holds data.
    @param hint (str): how to proceed when the target already holds data.
    @param only (str | None): the one namespace to copy, else every one.
    @param shared (bool): refuse only the copied namespaces the target holds, not every one it holds.
    @param options (dict[str, Any] | None): the telemetry options of the graphs that read and write.
    @param busy_timeout (float): seconds the child process waits for another process to close the Kuzu file.
    @return (list[dict[str, Any]]): the nodes and edges written, and the entities and relations held, per namespace.
    """
    options = options or {}
    reading = _read_apart(source, options, busy_timeout) if isinstance(source, str) else _read_store(source, options)
    async with _held(target, options) as writer, reading as (names, skipped, export):
        await writer.initialize()
        if only is not None:
            if only not in names and only not in skipped:
                raise ValidationError(
                    f"the graph to migrate has no namespace {only!r}; it holds {', '.join(map(repr, names)) or 'none'}",
                    field="namespace",
                )
            names, skipped = [ns for ns in names if ns == only], [ns for ns in skipped if ns == only]
        for ns in skipped:
            write_note(f"namespace {ns!r} holds only deletion records, so migrate skips it")
        held = {info.namespace for info in await writer.namespaces() if not shared or info.namespace in names}
        schemas = await cast(Any, target).count_nodes_by_ns(L_SCHEMA)
        held.update([ns for ns in names if ns in schemas or await holds_rows(target, ns)])
        if held:
            raise ValidationError(
                f"cannot migrate into {to!r}: it already holds data in {', '.join(map(repr, sorted(held)))}; {hint}",
                field="to",
            )
        copied = []
        written: dict[str, ImportReceipt] = {}
        try:
            for ns in names:
                rows = with_source_evidence(await export(ns))
                written[ns] = ImportReceipt()
                token = migration_receipt.set(written[ns])
                try:
                    counts = await _in_namespace(target, ns, options, SelfGraph.import_snapshot, rows)
                finally:
                    migration_receipt.reset(token)
                copied.append({"namespace": ns, **counts.model_dump()})
            held_now = {info.namespace: info for info in await writer.namespaces()}
            for entry in copied:
                info = held_now.get(entry["namespace"])
                entry.update(entities=info.entities if info else 0, relations=info.relations if info else 0)
        except BaseException:
            for ns, receipt in written.items():
                if receipt.nodes:
                    with suppress(Exception):
                        async with target.transaction() as tx:
                            await receipt.undo(tx, ns)
            raise
    return copied


async def migrate_graph(
    source: str | None = None,
    target: str | None = None,
    start: bool | str | None = None,
    to_store: str | None = None,
    into: GraphSettings | None = None,
    only: str | None = None,
    scope: GraphSettings | None = None,
) -> dict[str, Any]:
    """Copy every namespace of a Kuzu or SQLite file, history included, into this project's HydraDB node or a new file.

    @param source (str | None): the Kuzu or SQLite file, default this project's SQLite file, else, or when that
        one is empty, its Kuzu file, else ~/.selfgraph/default.kuzu.
    @param target (str | None): a new or empty SQLite file to copy into instead of this project's HydraDB node, or
        the LadybugDB file with to_store ladybug (default this project's).
    @param start (bool | str | None): the start_local setting, on by default: start the project's node when none runs.
    @param to_store (str | None): ladybug to copy into a LadybugDB file, else None.
    @param into (GraphSettings | None): the store settings to copy into instead, its namespaces kept apart from the
        target's others; no migrated marker is written.
    @param only (str | None): with into, the one namespace to copy, else every one.
    @param scope (GraphSettings | None): the settings whose database, tenant, and sub_tenant scope this project's
        HydraDB node, so the copy lands where later commands read, whose telemetry settings the copying graphs
        follow, and whose kuzu_busy_timeout the read of a Kuzu source waits; None for the node's default database.
    @return (dict[str, Any]): the source path, the target path or URI, and the nodes and edges written per namespace.
    """
    from .stores._local import LocalHydraDBStore
    from .stores.kuzu import KuzuStore
    from .stores.ladybug import LadybugStore
    from .stores.sqlite import SQLiteStore

    if into is not None and (target is not None or to_store is not None):
        flag = "--to" if target is not None else "--to-store"
        raise ValidationError(
            f"cannot pass both --store and {flag} to migrate; --store copies into the store it names and {flag} "
            "into a file, so drop one",
            field="store",
        )
    if source is None:
        source = _older_file()
    source = os.path.abspath(os.path.expanduser(source))
    if not os.path.exists(source):
        raise ValidationError(
            f"there is no Kuzu or SQLite graph at {source!r}; pass --from with its path", field="from"
        )
    sqlite = _is_sqlite(source)
    options = _reporting(scope) if scope else {}
    with naming_variable(vars(scope) if scope else {}):
        wait = _busy_timeout(scope.kuzu_busy_timeout if scope else None, "kuzu_busy_timeout", 0.0)

    def read_kuzu() -> KuzuStore:
        """Open the Kuzu source, waiting for another process to close it.

        @return (KuzuStore): the store.
        """
        return KuzuStore(source, busy_timeout=wait)

    if into is not None:
        into = check_settings(replace(into, namespace=only or into.namespace))
        kind = store_kind(into)
        path = into.uri or (_kuzu_file() if kind == "kuzu" else _default_store_path(kind))
        to = os.path.abspath(os.path.expanduser(path)) if kind in _FILE_STORES else ""
        if to and os.path.realpath(to) == os.path.realpath(source):
            raise ValidationError(
                f"cannot migrate {source!r} into itself; pass --uri with another store, or --from with the file "
                "to copy",
                field="uri",
            )
        reader: GraphStore | str = SQLiteStore(source) if sqlite else source if kind == "ladybug" else read_kuzu()
        store = _open_store(into if kind in ("kuzu", "ladybug") else replace(into, kuzu_busy_timeout=None))
        uri = into.uri or getattr(store, "uri", None)
        to = to or (mask_uri(uri) if uri else f"bolt://127.0.0.1:{getattr(store, 'port', '')}")
        hint = (
            "drop each there with selfgraph drop-namespace --yes and the same --store and --namespace, copy into "
            "another store, or copy one into a new namespace with selfgraph export snapshot and import snapshot"
        )
        copied = await _copy_graph(reader, store, to, hint, only, shared=True, options=options, busy_timeout=wait)
        return {"from": source, "to": to, "namespaces": copied}
    if to_store == "ladybug":
        reader = SQLiteStore(source) if sqlite else source
        open_target, sidecars = LadybugStore, ("", ".wal")
        if not target:
            target = _default_store_path("ladybug")
            _private_default(target, "ladybug")
    else:
        reader = SQLiteStore(source) if sqlite else read_kuzu()
        open_target, sidecars = SQLiteStore, ("", "-wal", "-shm")
    if target is None:
        _private_default(_default_store_path("hydradb"), "hydradb")
        local = LocalHydraDBStore(
            _default_store_path("hydradb"),
            database=scope.database if scope else None,
            tenant=scope.tenant if scope else None,
            sub_tenant=scope.sub_tenant if scope else None,
            start=_start_local(start),
        )
        to = f"bolt://127.0.0.1:{local.port}"
        copied = await _copy_graph(
            reader,
            local,
            to,
            "drop each with selfgraph --store hydradb --namespace NAME drop-namespace --yes, "
            "or pass --to with a new SQLite file",
            options=options,
            busy_timeout=wait,
        )
        with open(os.path.join(local.folder, "migrated"), "w", encoding="utf-8") as marker:
            marker.write(source + "\n")
        return {"from": source, "to": f"bolt://127.0.0.1:{local.port}", "namespaces": copied}
    target = os.path.abspath(os.path.expanduser(target))
    suffix = os.path.splitext(target)[1].lower()
    if suffix in (".kuzu", ".ladybug") and suffix != f".{to_store}":
        raise ValidationError(
            f"cannot migrate into {target!r}: migrate writes a SQLite file, or a LadybugDB file with --to-store "
            "ladybug, not Kuzu; pass --to with a .sqlite file, or add --to-store ladybug for a .ladybug file",
            field="to",
        )
    if os.path.exists(target):
        async with SelfGraph(store=open_target(target), **options) as existing:
            if await existing.namespaces() or await cast(Any, existing.store).count_nodes_by_ns(L_SCHEMA):
                raise ValidationError(
                    f"cannot migrate into {target!r}: it already holds data; pass --to with a new file", field="to"
                )
    work = target + ".migrating"
    _remove_files(work, sidecars)
    try:
        copied = await _copy_graph(
            reader, open_target(work), work, "pass --to with a new file", options=options, busy_timeout=wait
        )
    except BaseException:
        _remove_files(work, sidecars)
        raise
    _remove_files(target, sidecars[1:])
    os.replace(work, target)
    return {"from": source, "to": target, "namespaces": copied}


async def migrate(source: GraphStore, target: GraphStore) -> list[dict[str, Any]]:
    """Copy every namespace of one store, history included, into another store that holds none of those namespaces.

    Each namespace goes through export_snapshot and import_snapshot. A failure removes the rows already copied
    that nothing changed since. Both stores are closed afterwards unless an open SelfGraph still holds them.

    Args:
        source: the store to copy from.
        target: the store to copy into; a namespace it already holds data in fails before anything is written.

    Returns:
        the namespace, the nodes and edges written, and the entities and relations held, for each namespace copied.
    """
    hint = "drop each there first, or copy into another store"
    return await _copy_graph(source, target, type(target).__name__, hint, shared=True)


_LLM_TIMEOUT_NUMBER = re.compile(r"[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?")
_BUSY_TIMEOUT_NUMBER = re.compile(r"[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?")
_LLM_CONCURRENCY_NUMBER = re.compile(r"\+?([0-9]+)")


def _llm_timeout(value: float | str | None) -> float:
    """Parse the LLM timeout setting: seconds as a positive number, default 120.

    @param value (float | str | None): the setting, or None for the default.
    @return (float): the timeout in seconds.
    """
    if value is None or value == "":
        return LLM_TIMEOUT
    text = value.strip() if isinstance(value, str) else value
    if isinstance(text, bool) or (isinstance(text, str) and not _LLM_TIMEOUT_NUMBER.fullmatch(text)):
        text = math.nan
    try:
        seconds = float(text)
    except (TypeError, ValueError, OverflowError):
        seconds = math.nan
    if not seconds > 0 or math.isinf(seconds):
        raise ValidationError(
            f"llm_timeout must be a positive number of seconds, got {value!r}",
            code="invalid_setting",
            field="llm_timeout",
        )
    return seconds


def _positive_integer(value: int | str | None, field: str, least: int = 1) -> int | None:
    """Parse a positive integer setting such as llm_concurrency.

    @param value (int | str | None): the setting, or None or empty when unset.
    @param field (str): the setting's name for the error.
    @param least (int): the smallest value allowed, 1, or 0 for a non-negative setting.
    @return (int | None): the integer, or None when unset.
    """
    if value is None or value == "":
        return None
    text = value.strip() if isinstance(value, str) else value
    if isinstance(text, str):
        match = _LLM_CONCURRENCY_NUMBER.fullmatch(text)
        digits = match[1].lstrip("0") if match else None
        text = int(digits or "0") if digits is not None and len(digits) <= len(str(MAX_SAFE_INTEGER)) else None
    if type(text) is not int or not least <= text <= MAX_SAFE_INTEGER:
        kind = "positive" if least else "non-negative"
        raise ValidationError(f"{field} must be a {kind} integer, got {value!r}", code="invalid_setting", field=field)
    return text


def _busy_timeout(value: float | str | None, field: str = "sqlite_busy_timeout", default: float = 5.0) -> float:
    """Parse a busy timeout setting: seconds as a non-negative number; 0 waits not at all.

    @param value (float | str | None): the setting, or None for the default.
    @param field (str): the setting's name, for the message.
    @param default (float): the seconds when it is unset.
    @return (float): the timeout in seconds.
    """
    if value is None or value == "":
        return default
    text = value.strip() if isinstance(value, str) else value
    if isinstance(text, bool) or (isinstance(text, str) and not _BUSY_TIMEOUT_NUMBER.fullmatch(text)):
        text = math.nan
    try:
        seconds = float(text)
    except (TypeError, ValueError, OverflowError):
        seconds = math.nan
    if not seconds >= 0 or math.isinf(seconds):
        raise ValidationError(
            f"{field} must be a non-negative number of seconds, got {value!r}",
            code="invalid_setting",
            field=field,
        )
    return seconds


def _llm_concurrency(value: int | str | None) -> int:
    """Parse the LLM concurrency setting: how many chunks extract at once, a positive integer, default 4.

    @param value (int | str | None): the setting, or None for the default.
    @return (int): the number of chunks.
    """
    parsed = _positive_integer(value, "llm_concurrency")
    return LLM_CONCURRENCY if parsed is None else parsed


def _llm_max_tokens(value: int | str | None) -> int | None:
    """Parse the LLM max_tokens setting: the most output tokens per call, a positive integer.

    @param value (int | str | None): the setting, or None when unset.
    @return (int | None): the limit, or None for the default.
    """
    return _positive_integer(value, "llm_max_tokens")


def _llm_max_retries(value: int | str | None) -> int:
    """Parse the LLM max_retries setting: how many times a failed call is retried, a non-negative integer, default 3.

    @param value (int | str | None): the setting, or None for the default.
    @return (int): the number of retries.
    """
    parsed = _positive_integer(value, "llm_max_retries", 0)
    return LLM_MAX_RETRIES if parsed is None else parsed


def _llm_requests_per_minute(value: int | str | None) -> int | None:
    """Parse the LLM requests_per_minute setting: the most requests to start in a minute, a positive integer.

    @param value (int | str | None): the setting, or None when unset.
    @return (int | None): the limit, or None for no limit.
    """
    return _positive_integer(value, "llm_requests_per_minute")


def _redact_setting(value: bool | str | Sequence[str] | None) -> bool | list[str]:
    """Parse the redact setting: on when unset or empty, a switch word, or a JSON list of extra regular expressions.

    @param value (bool | str | Sequence[str] | None): the setting.
    @return (bool | list[str]): True, False, or the extra patterns, checked.
    """
    if value is None or isinstance(value, bool):
        return value is not False
    if isinstance(value, str):
        text = value.strip()
        if text.startswith("["):
            value = cast(list[str], parse_json(text, " in the inline redact", "redact"))
        elif text.lower() in _READ_ONLY_WORDS:
            return not text or _READ_ONLY_WORDS[text.lower()]
        else:
            raise ValidationError(
                f"redact must be true, false, or a JSON list of regular expressions, got {value!r}",
                code="invalid_setting",
                field="redact",
            )
    redactor(value, code="invalid_setting")
    return list(value)  # type: ignore[arg-type]


def _switch(value: bool | str | None, field: str = "read_only") -> bool:
    """Parse an on or off setting such as read_only: a boolean, or 1, true, yes, on, 0, false, no, off in any case.

    @param value (bool | str | None): the setting, or None or empty for off.
    @param field (str): the setting's name for the error.
    @return (bool): whether the switch is on.
    """
    if value is None or isinstance(value, bool):
        return bool(value)
    text = value.strip().lower() if isinstance(value, str) else None
    if text not in _READ_ONLY_WORDS:
        raise ValidationError(
            f"{field} must be true or false (1, true, yes, on, 0, false, no, off), got {value!r}",
            code="invalid_setting",
            field=field,
        )
    return _READ_ONLY_WORDS[text]


def _start_local(value: bool | str | None) -> bool | str:
    """Parse start_local, which is on unless set off, or "volume" to keep a new local store in a Docker volume.

    @param value (bool | str | None): the setting, or None for the default.
    @return (bool | str): whether SelfGraph may start this project's local node, or "volume".
    """
    if value is None:
        return True
    if isinstance(value, str) and value.strip().lower() == "volume":
        return "volume"
    try:
        return _switch(value, "start_local")
    except ValidationError:
        raise ValidationError(
            f"start_local must be true, false, or volume (1, true, yes, on, 0, false, no, off, volume), got {value!r}",
            code="invalid_setting",
            field="start_local",
        ) from None


def _pinned_namespace(settings: GraphSettings) -> bool:
    """Whether the MCP server keeps to its starting namespace: pin_namespace when set, else read_only.

    @param settings (GraphSettings): the settings.
    @return (bool): True when the server is pinned.
    """
    if settings.pin_namespace is None or (
        isinstance(settings.pin_namespace, str) and not settings.pin_namespace.strip()
    ):
        return _switch(settings.read_only)
    return _switch(settings.pin_namespace, "pin_namespace")


def _tool_profile(value: str | None) -> str:
    """Parse the MCP tool profile setting: core, write, admin, or all in any case.

    @param value (str | None): the setting, or None or empty for core.
    @return (str): the profile whose tools the MCP server serves.
    """
    text = value.strip().lower() if isinstance(value, str) else value
    if text is None or text == "":
        return "core"
    if text not in TOOL_PROFILES:
        raise ValidationError(
            f"tools must be one of core, write, admin, all, got {value!r}", code="invalid_setting", field="tools"
        )
    return text


def _require_env_name(value: object, field: str) -> None:
    """Check that a setting naming an environment variable holds a valid name.

    @param value (object): the setting, or None when unset.
    @param field (str): the setting's name.
    @return (None): nothing; raises ValidationError when the name is not valid.
    """
    if value is not None and (not isinstance(value, str) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", value)):
        raise ValidationError(f"{field} must be an environment variable name", code="invalid_setting", field=field)


def _store_login(settings: GraphSettings) -> GraphSettings:
    """Fill auth from the variable auth_env names, failing when it is unset, empty or blank.

    @param settings (GraphSettings): the resolved settings.
    @return (GraphSettings): the settings, with auth read from the environment when auth_env is set.
    """
    name = settings.auth_env
    if not name or "auth_env" in ignored_settings(settings):
        return settings
    value = os.environ.get(name) or ""
    if not value.strip():
        raise StoreError(
            f"no store login: {name}, named by {setting_hint('auth_env')}, is unset, empty or blank; "
            f"set {name} to the login",
            code="store_auth_failed",
            field="auth_env",
        )
    return replace(settings, auth=value)


def _build_llm(settings: GraphSettings) -> LLMConfig | None:
    """Build the LLM config the settings name.

    @param settings (GraphSettings): the resolved LLM settings.
    @return (LLMConfig | None): the config, or None when no LLM is set.
    """
    _require_env_name(settings.llm_api_key_env, "llm_api_key_env")
    if not settings.llm_provider and not settings.llm_model:
        return None
    provider = settings.llm_provider
    if not provider and settings.llm_model and "/" in settings.llm_model:
        provider = settings.llm_model.partition("/")[0]
    if not settings.llm_model:
        raise ValidationError(
            f"an LLM needs a model; pass {setting_hint('llm_model')}, e.g. gpt-4o-mini",
            code="invalid_setting",
            field="llm_model",
        )
    if not provider:
        raise ValidationError(
            f"an LLM needs a provider; pass {setting_hint('llm_provider')}, or a provider-prefixed "
            "model such as openai/gpt-4o-mini",
            code="invalid_setting",
            field="llm_provider",
        )
    prefix = conflicting_prefix(provider, settings.llm_model, settings.llm_base_url)
    if prefix is not None:
        raise ValidationError(
            f"llm_provider {provider!r} conflicts with model prefix {prefix!r}; "
            f"pass {setting_hint('llm_provider')} matching the model",
            code="invalid_setting",
            field="llm_provider",
        )
    timeout = _llm_timeout(settings.llm_timeout)
    concurrency = _llm_concurrency(settings.llm_concurrency)
    max_tokens = _llm_max_tokens(settings.llm_max_tokens)
    max_retries = _llm_max_retries(settings.llm_max_retries)
    requests_per_minute = _llm_requests_per_minute(settings.llm_requests_per_minute)
    try:
        return LLMConfig(
            provider=provider,
            model=settings.llm_model,
            api_key=os.environ.get(settings.llm_api_key_env) if settings.llm_api_key_env else settings.llm_api_key,
            base_url=settings.llm_base_url,
            timeout=timeout,
            concurrency=concurrency,
            max_tokens=max_tokens,
            max_retries=max_retries,
            requests_per_minute=requests_per_minute,
        )
    except ValidationError as exc:
        named = "model" if exc.field == "provider" and not settings.llm_provider else exc.field
        exc.field = f"llm_{named}" if named else None
        raise


def _keyed_llm(settings: GraphSettings) -> LLMConfig | None:
    """Build a graph's LLM config, failing when the key variable that llm_api_key_env names is unset, empty or blank.

    @param settings (GraphSettings): the resolved settings.
    @return (LLMConfig | None): the LLM config, or None when no LLM is set.
    """
    llm = _build_llm(settings)
    name = settings.llm_api_key_env
    if llm is not None and name and not (os.environ.get(name) or "").strip():
        raise ExtractionError(
            f"no API key for LLM provider {llm.provider}: {name}, named by {setting_hint('llm_api_key_env')}, "
            f"is unset, empty or blank; set {name} to the key",
            code="llm_auth_failed",
            field="llm_api_key_env",
        )
    return llm


def _reporting(settings: GraphSettings) -> dict[str, Any]:
    """The telemetry options of a graph built from these settings. @return (dict[str, Any]): its two options."""
    telemetry = None if settings.telemetry in (None, "") else _switch(settings.telemetry, "telemetry")
    return {"telemetry": telemetry, "telemetry_url": settings.telemetry_url}


def check_settings(settings: GraphSettings) -> GraphSettings:
    """Validate every setting, naming the SELFGRAPH_* variable a bad value came from.

    @param settings (GraphSettings): the resolved settings.
    @return (GraphSettings): the settings with the schema, instructions, and prompts parsed.
    """
    with naming_variable(vars(settings)):
        return _check_settings(settings)


def _check_settings(settings: GraphSettings) -> GraphSettings:
    """Validate every setting without a store or LLM call, so a bad one fails before any command runs.

    The schema, instructions, and prompts are read (inline JSON, a file, or '-' for stdin) and validated here,
    prompt placeholders included, so the returned settings carry them parsed and nothing reads them twice.

    @param settings (GraphSettings): the resolved settings.
    @return (GraphSettings): the settings with the schema, instructions, and prompts parsed.
    """
    _require_namespace("default" if settings.namespace is None else settings.namespace)
    if settings.uri is not None and not settings.uri.strip():
        raise ValidationError(
            f"uri cannot be empty; omit {setting_hint('uri')} to use the default store",
            code="invalid_setting",
            field="uri",
        )
    if settings.namespace_from and settings.namespace_from not in NAMESPACE_SOURCES:
        raise ValidationError(
            f"namespace_from must be one of {', '.join(NAMESPACE_SOURCES)}, got {settings.namespace_from!r}",
            code="invalid_setting",
            field="namespace_from",
        )
    kind = store_kind(settings)
    if kind not in STORES:
        raise ValidationError(
            f"unknown store {settings.store!r}; choose one of {', '.join(STORES)}",
            code="invalid_setting",
            field="store",
        )
    _require_env_name(settings.auth_env, "auth_env")
    if kind == "hydradb-cloud":
        _cloud_store(replace(settings, auth=settings.auth_env) if settings.auth_env else settings)
    elif kind not in _FILE_STORES and (settings.uri or kind != "hydradb"):
        if not settings.uri:
            address = {"falkordb": _FALKOR_ADDRESS, "postgres": "a postgresql:// URI"}.get(kind, "a Bolt URI")
            raise ValidationError(
                f"the {kind!r} store needs {address}; pass {setting_hint('uri')}", code="invalid_setting", field="uri"
            )
        _require_server_uri(kind, settings.uri)
        if kind == "falkordb":
            _falkor_address(settings.uri)
        if kind == "postgres":
            _require_postgres(settings)
    if kind == "hydradb":
        from .stores.hydradb import tenant_database

        tenant_database(settings.database, settings.tenant, settings.sub_tenant)
    try:
        require_schema_mode(settings.schema_mode or "warn")
        require_level("level", settings.level or "balanced")
        require_level("max_tier", settings.max_tier or "max")
        if settings.contradiction is not None:
            require_contradiction_mode(settings.contradiction)
        if settings.resolver is not None:
            require_resolver(settings.resolver)
        if settings.extraction is not None:
            require_tier("extraction", settings.extraction)
    except ValidationError as exc:
        raise ValidationError(str(exc), code="invalid_setting", field=exc.field) from None
    _llm_timeout(settings.llm_timeout)
    _llm_concurrency(settings.llm_concurrency)
    _llm_max_tokens(settings.llm_max_tokens)
    _llm_max_retries(settings.llm_max_retries)
    _llm_requests_per_minute(settings.llm_requests_per_minute)
    _busy_timeout(settings.sqlite_busy_timeout)
    _busy_timeout(settings.kuzu_busy_timeout, "kuzu_busy_timeout")
    read_only = _switch(settings.read_only)
    pin_namespace = _pinned_namespace(settings)
    allow_remote_code = _switch(settings.allow_remote_code, "allow_remote_code")
    start_local = _start_local(settings.start_local)
    tools = _tool_profile(settings.tools)
    redact = _redact_setting(settings.redact)
    telemetry = _reporting(settings)["telemetry"]
    telemetry_url(telemetry_enabled(telemetry), settings.telemetry_url)
    given = vars(settings)
    with naming_variable(given, "llm_tasks"):
        tasks = check_llm_tasks(cast(LLMTasks | None, _json_setting(settings.llm_tasks, "llm_tasks")))
    llm = _build_llm(settings)
    if llm is None and not tasks:
        level = settings.level or "balanced"
        cap = settings.max_tier or "max"
        if level == "max" and cap == "max":
            raise needs_llm("level 'max'")
        preset = PRESETS[level]
        if clamp("resolution", settings.resolver or preset["resolution"], cap) == "llm":
            raise needs_llm("resolver 'llm'")
        if clamp("contradiction", settings.contradiction or preset["contradiction"], cap) == "llm":
            raise needs_llm("contradiction 'llm'")
        if settings.extraction is not None and clamp("extraction", settings.extraction, cap) == "llm":
            raise needs_llm("extraction 'llm'")
    with naming_variable(given, "schema"):
        schema = as_schema(cast(Schema | None, _json_setting(settings.schema, "schema")))
    with naming_variable(given, "instructions"):
        instructions = as_input(
            ExtractionInstructions, _json_setting(settings.instructions, "instructions"), "instructions"
        )
    with naming_variable(given, "prompts"):
        prompts = as_input(ExtractionPrompts, _json_setting(settings.prompts, "prompts"), "prompts")
        check_prompts(prompts)
    return replace(
        settings,
        schema=schema,
        instructions=instructions,
        prompts=prompts,
        read_only=read_only,
        pin_namespace=pin_namespace,
        allow_remote_code=allow_remote_code,
        start_local=start_local,
        tools=tools,
        llm_tasks=tasks,
        redact=redact,
        telemetry=telemetry,
    )


def _open_store(settings: GraphSettings) -> GraphStore:
    """Build the store the settings name. @return (GraphStore): the store; an error names the bad variable."""
    with naming_variable(vars(settings)):
        return _build_store(settings)


def build_graph(settings: GraphSettings, store: GraphStore | None = None) -> SelfGraph:
    """Construct a SelfGraph from settings, closing a store it opened when a later step fails; does not call initialize.

    @param settings (GraphSettings): the resolved store, LLM, and schema configuration.
    @param store (GraphStore | None): an open store to reuse instead of opening one from the settings.
    @return (SelfGraph): the constructed graph.
    """
    settings = check_settings(settings)
    settings = replace(settings, namespace=_active_namespace(settings), namespace_from=None)
    owned = store is None
    store = _open_store(settings) if store is None else store
    try:
        return SelfGraph(
            store=store,
            llm=_keyed_llm(settings),
            llm_tasks=settings.llm_tasks,
            instructions=settings.instructions,
            prompts=settings.prompts,
            namespace=settings.namespace,
            schema=settings.schema,
            schema_mode=settings.schema_mode or "warn",
            resolver=settings.resolver,
            contradiction=settings.contradiction,
            extraction=cast(ExtractionTier | None, settings.extraction),
            level=settings.level or "balanced",
            max_tier=settings.max_tier or "max",
            redact=_redact_setting(settings.redact),
            telemetry=None if settings.telemetry is None else bool(settings.telemetry),
            telemetry_url=settings.telemetry_url,
        )
    except BaseException:
        if owned:
            _close_unused(store)
        raise


def _close_unused(store: GraphStore) -> None:
    """Close a store before any query ran on it, synchronously, dropping an error from the close.

    @param store (GraphStore): the store build_graph built.
    @return (None): nothing.
    """
    discard = getattr(store, "_discard", None)
    if discard is not None:
        with suppress(Exception):
            discard()
        return

    def close() -> None:
        with suppress(Exception):
            asyncio.run(store.close())

    closing = threading.Thread(target=close, name="selfgraph-close-store")
    closing.start()
    closing.join()


async def namespace_listing(graph: SelfGraph, pinned: bool = False) -> dict[str, Any]:
    """The namespaces of the graph's store with their counts, and the one the graph reads and writes.

    @param graph (SelfGraph): the graph.
    @param pinned (bool): list only the graph's own namespace, hiding the others.
    @return (dict[str, Any]): active, the graph's namespace, and namespaces, the store's non-empty ones.
    """
    held = [n for n in await graph.namespaces() if not pinned or n.namespace == graph.namespace]
    return {"active": graph.namespace, "namespaces": to_jsonable(held)}


async def current_relation(
    graph: SelfGraph, rid: str, hint: str, as_of: str | None = None, known_at: str | None = None
) -> Relation | None:
    """Fetch the current version of a relation, failing with who retired it when a contradiction did.

    @param graph (SelfGraph): the graph.
    @param rid (str): the relation id.
    @param hint (str): how to read a retired relation on this surface, appended to the error.
    @param as_of (str | None): fetch the version valid at this time instead, never failing for a retired one.
    @param known_at (str | None): read only what the graph held at this time; alone, it also sets as_of.
    @return (Relation | None): the version, or None when the id has no version.
    """
    rel = await graph.relations.get(rid, as_of=as_of, known_at=known_at)
    if rel is not None or as_of is not None or known_at is not None:
        return rel
    try:
        latest = (await graph.relations.versions(rid))[0]
    except NotFoundError:
        return None
    if latest.invalidated_at is None:
        return None
    raise ValidationError(f"{invalidated_note(latest)}; {hint}", code="relation_invalidated")


def code_roots(paths: list[str] | None, tool: str = "index_code", allow_remote: bool = False) -> list[str]:
    """Resolve the directories an MCP index_code or sync_folder call names, keeping them inside the working directory.

    @param paths (list[str] | None): directories relative to the working directory, or None for the directory itself.
    @param tool (str): the tool name the error messages start with.
    @param allow_remote (bool): whether index_code may fetch network git URLs.
    @return (list[str]): the real paths; raises ValidationError when the working directory is the home or filesystem
        root, or a path leads outside it.
    """
    base = os.path.realpath(os.getcwd())
    if base == os.path.realpath(os.path.expanduser("~")) or os.path.dirname(base) == base:
        raise ValidationError(
            f"{tool} reads only directories inside the server's working directory, which is the home or "
            "filesystem root here; start the server in the project directory"
        )
    roots: list[str] = []
    for path in ["."] if paths is None else paths:
        if tool == "index_code":
            path = checked_source(path)
            if remote_name(path) is not None:
                if not allow_remote and not path.lower().startswith("file:"):
                    raise ValidationError(
                        f"{tool} fetches remote git URLs only when the server is started with --allow-remote-code; "
                        f"{mask_uri(path)!r} is a remote URL",
                        code="remote_code_disabled",
                        field="paths",
                    )
                roots.append(path)
                continue
        real = os.path.realpath(os.path.join(base, path))
        if real != base and not real.startswith(base + os.sep):
            raise ValidationError(
                f"{tool} reads only directories inside the server's working directory; {mask_uri(path)!r} is outside it"
            )
        roots.append(real)
    return roots


def scip_files(paths: list[str] | None) -> ReadIndexes | None:
    """Read the SCIP files an MCP index_code call names, only when they are inside the working directory.

    @param paths (list[str] | None): files relative to the working directory, or None for none.
    @return (ReadIndexes | None): the indexes; raises ValidationError when a file is outside the working directory or
        is no longer the one checked when it is opened.
    """
    if paths is None:
        return None
    base = os.path.realpath(os.getcwd())
    files = [os.path.realpath(os.path.join(base, path)) for path in paths]
    for path, real in zip(paths, files, strict=True):
        if not real.startswith(base + os.sep):
            raise ValidationError(
                f"index_code reads only SCIP files inside the server's working directory; {mask_uri(path)!r} is "
                "outside it",
                field="scip",
            )
    return ReadIndexes(read_indexes(files, base))


def code_summary(result: CodeIndexResult) -> dict[str, Any]:
    """Shorten a code index result for an agent: counts by status, calls, the files that changed, and every skip and
    notice.

    @param result (CodeIndexResult): the result.
    @return (dict[str, Any]): the summary.
    """
    return {
        "roots": result.roots,
        "counts": result.totals.files,
        "calls": result.totals.calls,
        "changed": [
            {"path": f.path, "status": f.status, "entities": f.entities, "relations": f.relations}
            for f in result.files
            if f.status != "unchanged"
        ],
        "skipped": to_jsonable(result.skipped),
        "notices": to_jsonable(result.notices),
        "ignored": result.ignored,
        "warnings": to_jsonable(result.warnings),
    }


SYNC_GLOBS = ("**/*.md", "**/*.txt")


_SYNC_TOKENS = {"**/": DIRS, "**": (PATH_STAR,), "*": (NAME_STAR,), "?": (ANY,)}


def sync_glob(pattern: str) -> Glob:
    """Compile a glob over slash-separated relative paths: ** spans directories, * and ? stay within one name.

    @param pattern (str): the glob, such as notes/?.txt.
    @return (Glob): the glob, for fullmatch.
    """
    pattern = pattern.replace("\\", "/")
    while pattern.startswith("./"):
        pattern = pattern[2:]
    tokens: list[Token] = []
    i = 0
    while i < len(pattern):
        part = next((part for part in _SYNC_TOKENS if pattern.startswith(part, i)), pattern[i])
        tokens += _SYNC_TOKENS.get(part, (glob_literal(part),))
        i += len(part)
    return Glob(tokens)


@dataclass
class FolderScan:
    found: dict[str, tuple[int, int]] = field(default_factory=dict)
    kept: set[str] = field(default_factory=set)
    failed: list[str] = field(default_factory=list)
    unreadable: list[tuple[str, str]] = field(default_factory=list)
    named: list[str] = field(default_factory=list)


def _could_sync(name: str, path: str, is_dir: bool, globs: list[Glob]) -> bool:
    """Tell whether an ignored folder entry could hold a file that sync would read.

    @param name (str): the entry's name.
    @param path (str): its relative path.
    @param is_dir (bool): whether it is a directory.
    @param globs (list[Glob]): the compiled globs.
    @return (bool): True for a directory that is not hidden or a file that matches a glob.
    """
    return not name.startswith(".") if is_dir else any(glob.fullmatch(path) for glob in globs)


def _repeats(folder: Path, links: list[str], found: Collection[str]) -> list[str]:
    """List the links whose target is a file the scan also found, whatever letter case the link spells it in.

    @param folder (Path): the scanned folder.
    @param links (list[str]): the relative paths of the found links.
    @param found (Collection[str]): the relative path of every found file.
    @return (list[str]): the links to leave out.
    """
    files: dict[str, list[str]] = {}
    for path in set(found).difference(links):
        files.setdefault(_fold_name(path), []).append(path)
    real = os.path.realpath(folder)
    out = []
    for path in links:
        try:
            target = os.path.realpath(folder / path)
            spelled = files.get(_fold_name(os.path.relpath(target, real).replace(os.sep, "/")), [])
            if any(os.path.samefile(target, folder / file) for file in spelled):
                out.append(path)
        except (OSError, ValueError):
            continue
    return out


def scan_folder(folder: Path, globs: list[Glob]) -> FolderScan:
    """Find the files under a folder whose relative path matches a glob, skipping hidden, ignored, and unreadable ones
    and links to a file it also finds.

    @param folder (Path): the folder.
    @param globs (list[Glob]): the compiled globs.
    @return (FolderScan): each matched file's relative path, with forward slashes, and its mtime and size; every other
        entry still on disk outside the ignore rules git applies; each matched entry that could not be read; and each
        directory skipped because it is ignored from above, ignore rules exclude every file it would sync, or it or an
        ignore file that applies to it could not be read, with the reason; and each matched file or directory whose
        name is not valid UTF-8 or holds a control character.
    """
    scan = FolderScan()
    lead, outer, excluded, unread, _depends = outer_rules(str(folder))
    for name in unread:
        limit = "4 MiB" if name.endswith("config file") else "64 KiB"
        scan.unreadable.append(("", f"{name} above it is a link, over {limit}, or cannot be read"))
    if excluded and not unread:
        scan.unreadable.append(("", "an ignore rule above it excludes it"))
    if excluded or unread:
        return scan
    at = lead + "/" if lead else ""
    masked = False
    links: list[str] = []
    pending: list[tuple[Path, str, list[Rule]]] = [(folder, "", outer)]
    while pending:
        directory, prefix, rules = pending.pop()
        try:
            with os.scandir(directory) as listing:
                entries = list(listing)
        except OSError:
            scan.unreadable.append((prefix, "it cannot be read"))
            continue
        found, failed = ignore_rules(str(directory), (at + prefix).rstrip("/"), {entry.name for entry in entries})
        if failed:
            scan.unreadable += [(prefix, f"its {name} is a link, over 64 KiB, or cannot be read") for name in failed]
            continue
        rules = [*rules, *found]
        for entry in entries:
            path = prefix + entry.name
            is_dir = is_directory(entry)
            if ignored(rules, at + path, is_dir):
                masked = masked or _could_sync(entry.name, path, is_dir, globs)
                continue
            if is_dir:
                if entry.name.startswith("."):
                    continue
                if _has_control(entry.name):
                    scan.named.append(f"{path}/")
                else:
                    pending.append((Path(entry.path), f"{path}/", rules))
                continue
            info = None
            if any(glob.fullmatch(path) for glob in globs):
                if _has_control(entry.name):
                    scan.named.append(path)
                    continue
                try:
                    info = entry.stat()
                except OSError:
                    scan.failed.append(path)
            if info is not None and stat.S_ISREG(info.st_mode):
                scan.found[path] = (info.st_mtime_ns, info.st_size)
                if entry.is_symlink():
                    links.append(path)
            else:
                scan.kept.add(path)
    for path in _repeats(folder, links, scan.found) if links else ():
        del scan.found[path]
    if masked and not scan.found and not scan.failed and not scan.unreadable and not scan.named:
        scan.unreadable.append(("", "an ignore rule excludes every file it would sync"))
    return scan


def _disk_name(real: str) -> str:
    """Get the name of a real directory as its parent lists it, which differs in letter case on some file systems.

    @param real (str): the real path.
    @return (str): the name as stored on disk.
    """
    parent, name = os.path.split(real)
    try:
        names = os.listdir(parent)
    except OSError:
        return name
    return name if name in names else next((n for n in names if n.casefold() == name.casefold()), name)


def _shown_name(path: str) -> str:
    """Render a path whose name is not valid UTF-8 or holds a control character as the TypeScript SDK reads it.

    @param path (str): the relative path, with undecodable bytes as lone surrogates.
    @return (str): the path with undecodable bytes as U+FFFD and control characters escaped.
    """
    try:
        path = path.encode("utf-8", "surrogateescape").decode("utf-8", "replace")
    except UnicodeEncodeError:
        pass
    return escape_controls(path)


def _source_text(folder: Path, path: str, inside: str | None) -> tuple[str | None, str | None]:
    """Read a file as UTF-8 text for sync.

    @param folder (Path): the synced folder.
    @param path (str): the file's relative path.
    @param inside (str | None): the real directory a linked file must lead into, or None to follow any link.
    @return (tuple[str | None, str | None]): the text, or None with the reason the file is skipped.
    """
    try:
        if inside is None:
            data = (folder / path).read_bytes()
        else:
            resolved = os.path.realpath(folder / path)
            prefix = inside.rstrip(os.sep) + os.sep
            if not resolved.startswith(prefix):
                return None, "it leads outside the server's working directory"
            fd = os.open(
                resolved,
                os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0),
            )
            with os.fdopen(fd, "rb") as source:
                opened = _opened_path(source.fileno())
                if not opened.startswith(prefix):
                    return None, "it leads outside the server's working directory"
                if not stat.S_ISREG(os.fstat(source.fileno()).st_mode):
                    return None, "it cannot be read"
                data = source.read()
    except OSError:
        return None, "it cannot be read"
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        return None, "it is not valid UTF-8 text"
    if _unstorable(text):
        return None, "it holds a NUL character"
    return text, None


async def sync_files(
    graph: SelfGraph,
    folder: Path,
    scan: FolderScan,
    changed: Collection[str],
    *,
    inside: str | None = None,
    **options: object,
) -> SyncResult:
    """Sync the changed files of a folder as sources named by the folder's name and their relative path.

    @param graph (SelfGraph): the open graph.
    @param folder (Path): the synced folder, whose name also scopes remove_missing.
    @param scan (FolderScan): the folder's scan.
    @param changed (Collection[str]): the files to read and sync.
    @param inside (str | None): the real directory a linked file must lead into, or None to follow any link.
    @param options (object): remove_missing, resolver, contradiction, chunking, force, dry_run for insert.sync;
        remove_missing retires and moves nothing when a directory was skipped.
    @return (SyncResult): the result, with a source_skipped warning per directory or file that was skipped.
    """
    given: dict[str, Any] = dict(options)
    if scan.unreadable:
        given["remove_missing"] = False
    real = os.path.realpath(folder)
    name = _disk_name(real)
    prefix = f"{name}/" if name else ""
    kept = scan.kept if given.get("remove_missing") is True else ()
    sources: dict[str, str | None] = dict.fromkeys(prefix + p for p in kept if not _is_blank(p) and not _has_control(p))
    skipped = [
        InsertWarning(code="source_skipped", message=f"{prefix + path or './'} was skipped: {reason}")
        for path, reason in sorted(scan.unreadable)
    ]
    skipped += [
        InsertWarning(
            code="source_skipped", message=f"{prefix}{path} was skipped: it cannot be read", source_id=prefix + path
        )
        for path in sorted(scan.failed)
    ]
    skipped += [
        InsertWarning(
            code="source_skipped",
            message=f"{prefix}{shown} was skipped: its name is not valid UTF-8 or holds a control character",
        )
        for shown in sorted(_shown_name(path) for path in scan.named)
    ]
    for path in sorted(scan.found):
        text, reason = _source_text(folder, path, inside) if path in changed else (None, None)
        sources[prefix + path] = text
        if reason is not None:
            message = f"{prefix}{path} was skipped: {reason}"
            skipped.append(InsertWarning(code="source_skipped", message=message, source_id=prefix + path))
    result = await graph.insert.sync(sources, folder=name or real, path=real, **given)
    result.warnings[:0] = skipped
    return result


@overload
def to_jsonable(obj: BaseModel | Mapping[str, Any]) -> dict[str, Any]: ...
@overload
def to_jsonable(obj: BaseModel | None) -> dict[str, Any] | None: ...
@overload
def to_jsonable(obj: list[_T] | tuple[_T, ...]) -> list[dict[str, Any]]: ...
@overload
def to_jsonable(obj: object) -> object: ...
def to_jsonable(obj: object) -> object:
    """Turn an SDK return value (model, page, list, counts) into JSON-ready data.

    @param obj (object): the SDK return value to convert.
    @return (object): JSON-ready data.
    """
    if isinstance(obj, float) and not math.isfinite(obj):
        return None
    if obj is None or isinstance(obj, str | int | float | bool):
        return obj
    if isinstance(obj, BaseModel):
        return to_jsonable(obj.model_dump(mode="json", by_alias=True))
    if isinstance(obj, datetime):
        return json_iso(obj)
    if isinstance(obj, dict):
        return {k: to_jsonable(v) for k, v in obj.items()}
    if isinstance(obj, list | tuple):
        return [to_jsonable(v) for v in obj]
    return obj


def dumps(obj: object) -> str:
    """JSON string for any SDK return value, stable and non-ASCII-safe.

    @param obj (object): the SDK return value to serialise.
    @return (str): the JSON string.
    """
    return json.dumps(
        _whole_floats_as_ints(to_jsonable(obj), limit=OUTPUT_WHOLE_FLOAT_LIMIT),
        sort_keys=True,
        indent=2,
        ensure_ascii=False,
        default=str,
    )
