from __future__ import annotations

import argparse
import asyncio
import contextlib
import dataclasses
import errno
import functools
import hashlib
import json
import logging
import math
import os
import re
import secrets
import shlex
import stat
import subprocess
import sys
import time
from collections import Counter
from collections.abc import AsyncIterator, Awaitable, Callable, Collection, Generator, Iterator, Mapping, Sequence
from contextvars import ContextVar
from operator import attrgetter, itemgetter
from pathlib import Path
from types import SimpleNamespace
from typing import Any, NoReturn, TextIO, TypeVar, cast, get_args

from . import _ops
from ._context import CONTEXT_FORMATS
from ._diagram import DIAGRAM_FORMATS, graph_html, neighbors_dot, neighbors_mermaid, subgraph_dot, subgraph_mermaid
from ._diff import _field, timeline_view
from ._human import (
    COLORS,
    OUTPUTS,
    _count,
    color_on,
    log_level,
    moved_name,
    output_mode,
    paint,
    summary,
    write_note,
)
from ._install import (
    _ARG_SETTINGS,
    AGENTS,
    HYDRADB_INSTALL_WARNING,
    SHARED_NAMESPACE,
    Change,
    _secret,
    apply_changes,
    apply_hooks,
    change_states,
    hook_shares_default,
    hook_status,
    hooked,
    install_llm,
    installed_settings,
    memory_notes,
    missing_code_grammar,
    missing_server_packages,
    missing_store_package,
    plan_hooks,
    plan_install,
    server_command,
)
from ._serde import _dumps, json_iso
from ._telemetry import set_entrypoint
from ._tracing import span
from .citations import CitationEvidence, check_citations
from .code._changes import git_diff, stale_files
from .code._files import SKIPPED_RULES, check_roots, ignore_rules, is_directory, outer_rules
from .code._ignore import ignored, parse_rules
from .code._remote import _inside, remote_name
from .errors import (
    WARNING_HINTS,
    NotFoundError,
    SelfGraphError,
    StoreError,
    ValidationError,
    internal_error,
    mask_uri,
    redact_uris,
    split_scheme,
    surface_hint,
)
from .extraction.chunking import CHUNKINGS
from .ids import _has_surrogate
from .llm.base import summarize_error
from .mcp.server import bounded_code_index, bounded_impact, bounded_sync, require_read
from .models import (
    TIMELINE_CHANGES,
    CodeIndexResult,
    CodeLimits,
    InsertResult,
    Page,
    PropertyChange,
    Readiness,
    Relation,
    SourceDiff,
    Stance,
    Status,
    Subgraph,
    SyncResult,
    TimelineEvent,
    Tombstone,
    did_you_mean,
    suggest_key,
)
from .protocols import STORE_METHODS, GraphStore
from .resolution import ResolverMode
from .resources._common import DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT
from .retrieval import DIRECTIONS, KINDS, MAX_DEPTH, STRATEGIES
from .runtime import (
    _FILE_STORES,
    DECISION_CLEARABLE,
    NAMESPACE_SOURCES,
    PREFERENCE_CLEARABLE,
    SETTING_KEYS,
    STORES,
    SYNC_GLOBS,
    FolderScan,
    GraphSettings,
    _build_llm,
    _default_store_path,
    _legacy_file,
    _reject_constant,
    _switch,
    absent_store,
    bind_params,
    build_graph,
    check_settings,
    checked_cypher,
    current_relation,
    dumps,
    ignored_settings,
    maintain,
    migrate_graph,
    misspelt_env,
    misspelt_env_text,
    namespace_listing,
    naming_variable,
    parse_json,
    parse_time,
    present,
    read_json,
    read_text,
    require_changes,
    resolved_kind,
    scan_folder,
    scheduled_prune,
    settings_from_env,
    store_kind,
    store_place,
    surfaced,
    sync_files,
    sync_glob,
    to_jsonable,
)
from .schema import ContradictionMode, Schema, SchemaMode
from .schema_codegen import generate_schema_types
from .tiers import LADDERS, LEVELS

__all__ = ["main", "build_parser"]

_JSON_VALUE = (
    "; KEY=VALUE, VALUE parsed as JSON when valid (so 12345 is a number and zip='\"12345\"' keeps text), else kept as "
    "text"
)
_ISO = "ISO 8601 such as 2021, 2021-06, or 2021-06-01T09:00, no offset means UTC, or relative such as 7d"
_EXPLAIN = "give each score its parts: word match, substring, phrase, embedding, and rerank"
_AT_COMMIT = "read the code graph as indexed at this git commit, or at its nearest indexed ancestor"
_MERMAID_EDGES = 500
_QUERY_EXAMPLES = """examples, scoped to one namespace (stored property names differ per backend):
  Neo4j, Memgraph, FalkorDB:
    selfgraph query 'MATCH (n:Entity {ns: $ns}) RETURN n.id, n.name LIMIT 5' --param ns=default
  HydraDB (the SelfGraph id is n.sid):
    selfgraph query 'MATCH (n:Entity {ns: $ns}) RETURN n.sid, n.name LIMIT 5' --param ns=default
  Kuzu (one node table N, the record as JSON in doc):
    selfgraph query "MATCH (n:N {label: 'Entity', ns: \\$ns}) RETURN n.id, n.doc LIMIT 5" --param ns=default"""
_READ_ONLY_HELP = (
    "serve only the read tools and list_namespaces, plus use_namespace with --no-pin-namespace (default "
    "$SELFGRAPH_READ_ONLY)"
)
_STUDIO_READ_ONLY_HELP = "browse only, with no writes (default $SELFGRAPH_READ_ONLY)"
_PIN_HELP = (
    "keep every session in --namespace: list only it and drop use_namespace and run_cypher (default "
    "$SELFGRAPH_PIN_NAMESPACE, else on with --read-only)"
)
_STDIO_NOTE = (
    "selfgraph mcp: serving MCP over stdio, waiting for a client on stdin; run `selfgraph install` to set up an agent "
    "that starts it"
)
_REMOTE_CODE_HELP = "let index_code fetch remote git URLs as the server user (default $SELFGRAPH_ALLOW_REMOTE_CODE)"
_MAINTENANCE_EVERY_HELP = (
    "prune in the background now and then every INTERVAL, from 1m to 2w, such as 6h (default "
    "$SELFGRAPH_MAINTENANCE_EVERY, else never)"
)
_MAINTENANCE_PRUNE_HELP = (
    "maintenance_prune arguments for each background run, as a JSON object (default $SELFGRAPH_MAINTENANCE_PRUNE; with "
    "no criterion, orphans and history retired over 30d ago); plans only unless dry_run is false"
)
_TOOLS_HELP = "tool profile to serve: core, write, admin, or all (default $SELFGRAPH_TOOLS, else core)"
_INSTALL_TOOLS_HELP = "tool profile the server serves: core, write, admin, or all (default: a global entry's or core)"
_INSTALL_READ_ONLY_HELP = "serve only the read tools; a global entry that already is stays read-only"
_SESSION_HOOK_HELP = (
    "claude only: add a SessionStart hook to .claude/settings.json that runs selfgraph code index in the background"
)
_INSTALL_URL_HELP = (
    "connect to a running HTTP server at this address instead of starting one; the agent sends the bearer token "
    "from SELFGRAPH_MCP_TOKEN in its own environment"
)
_INSTALL_PIN_HELP = (
    "keep every session in --namespace, or with --no-pin-namespace let a read-only server switch; written to the "
    "entry's env as SELFGRAPH_PIN_NAMESPACE"
)
_NO_SCHEMA = "no schema set; pass --schema FILE or SELFGRAPH_SCHEMA"
_OBJECT_TYPES = {
    "entities": "Entity",
    "relations": "Relation",
    "preferences": "Preference",
    "decisions": "DecisionTrace",
}
_CONTRADICTION_HELP = "how to handle a contradicting relation; llm also judges with no max_count (default warn)"
_NOUNS = {"entities": "entity", "relations": "relation", "preferences": "preference", "decisions": "decision"}
_RETIRED_HINT = "use relation versions or relation list --include-invalidated"
_NEO4J_KEYS = ("node_types", "relationship_types", "patterns", "constraints", "nodeTypes", "relationshipTypes")
_SOURCE_EXTENSIONS = frozenset({".astro", ".clj", ".erl", ".groovy", ".hs", ".ipynb", ".ml", ".svelte", ".vue", ".zig"})
_LOGGED_WARNINGS = ("basic_extraction", "ner_extraction", "caseless_script", "extraction_partial_failure")
_HOLD_LOGGED: ContextVar[bool] = ContextVar("selfgraph_hold_logged", default=False)
_SCHEMA_HELP = """schema: print the active schema (--schema FILE, else the one stored in the namespace), or null
schema import [--from neo4j|ossie|ogs] FILE: convert a Neo4j graph schema, an Apache Ossie ontology, or an OGS document
schema codegen FILE [--check FILE]: generate Python models from schema JSON, or check a generated file
schema from-tables FILE: draft a schema from table metadata without reading rows or opening a connection
schema export [--to neo4j|ossie|ogs]: print the active schema as a Neo4j, Apache Ossie, or OGS document
schema suggest [--extend] [--min-count N] [--format selfgraph|neo4j]: suggest a schema from the stored types"""
_USAGE_CODES = frozenset(
    {
        "invalid_argument",
        "unknown_key",
        "credential_in_project",
        "invalid_setting",
        "store_migration_required",
        "llm_required",
        "embedder_required",
        "schema_required",
        "schema_violation",
        "schema_outdated",
        "immutable_identity",
        "unknown_reference",
        "relation_certified",
        "relation_invalidated",
        "preference_invalidated",
        "merge_reverted",
        "merge_order",
        "unfinished_move",
        "invalid_cursor",
        "invalid_resolver_decision",
        "read_only_query",
        "cypher_query_limit",
        "invalid_prompt_template",
    }
)
_GLOBALS_NOTE = (
    "connection and output flags such as --store, --uri, --namespace, and --output\nalso work after the command; "
    "see selfgraph --help"
)
_EXAMPLES = """examples:
  selfgraph --store sqlite --uri graph.db init
  selfgraph upsert text "Ada Lovelace works at Acme." --source-id notes
  selfgraph retrieve who works at Acme --context-only
  selfgraph entity list --type Person"""
_TEXT_EXAMPLES = """examples:
  selfgraph upsert text "Ada Lovelace joined Acme in 2021." --source-id ada.md
  cat notes.md | selfgraph upsert text - --source-id notes.md"""
_FACTS_EXAMPLES = """examples:
  selfgraph upsert facts graph.json --source-id crm
  echo '{"entities": [{"name": "Ada", "type": "Person"}]}' | selfgraph upsert facts -"""
_SYNC_EXAMPLES = """examples:
  selfgraph sync notes --remove-missing
  selfgraph sync notes --extraction off

--extraction off, or SELFGRAPH_EXTRACTION=off, stores the text and extracts
nothing"""
_RETRIEVE_EXAMPLES = """examples:
  selfgraph retrieve who works at Acme
  selfgraph retrieve --entity person:ada --depth 2 --context-only
  selfgraph retrieve billing outage --as-of 2026-01-01 --context-format markdown"""
_QUERY_READ_ONLY_HELP = "run only a single read, with the store opened read-only (default $SELFGRAPH_READ_ONLY)"
_SECONDS = {"s": 1, "m": 60, "h": 3600}
_SHELLS = ("bash", "zsh", "fish")
_BASH_COMPLETION = """_selfgraph_words() {
  case "$1" in
%s
  esac
}
_selfgraph() {
  local at="" value="" word names
  COMPREPLY=()
  for word in "${COMP_WORDS[@]:1:COMP_CWORD-1}"; do
    if [[ -n $value ]]; then
      [[ $word == "=" ]] || value=""
      continue
    fi
    names=" $(_selfgraph_words "$at") "
    case "$names$(_selfgraph_words "") " in *" $word= "*) value=1 ;; esac
    case "$names" in *" $word "*) [[ $word == -* ]] || at="${at:+$at }$word" ;; esac
  done
  names="$(_selfgraph_words "$at")"
  [[ -n $value ]] || COMPREPLY=($(compgen -W "${names//=/}" -- "${COMP_WORDS[COMP_CWORD]}"))
}
complete -F _selfgraph selfgraph"""
_FISH_COMPLETION = """function __selfgraph_words
    switch "$argv"
%s
    end
end
function __selfgraph_complete
    set -l at ''
    set -l value ''
    for word in (commandline -opc)[2..-1]
        set -l names (string split -- ' ' (__selfgraph_words $at))
        if test -n "$value"
            set value ''
        else if contains -- "$word=" $names (string split -- ' ' (__selfgraph_words ''))
            set value 1
        else if not string match -q -- '-*' $word; and contains -- $word $names
            set at (string trim "$at $word")
        end
    end
    test -n "$value"; or string replace -- '=' '' (string split -- ' ' (__selfgraph_words $at))
end
complete -c selfgraph -f -a '(__selfgraph_complete)'"""
_EVIDENCE_HELP = (
    "evidence as JSON: {source_id, chunk_id?, quote?, start_offset?, end_offset?, confidence?} or an array of them "
    "(repeatable)"
)


class _Text(str):
    sources: str = ""


_FAILED_COMMAND: list[str | None] = [None]
_Logged = TypeVar("_Logged", InsertResult, SyncResult, CodeIndexResult)


class _Parser(argparse.ArgumentParser):
    """An argument parser whose flag errors carry SelfGraph's code, field, and hint.

    argparse normally prints a usage dump for an invalid `type=` or `choices=`.
    Those failures are the same invalid_argument the API reports, so they go
    through `error_text` like every other usage error.
    """

    def __init__(self, **kwargs: object) -> None:
        """Make the parser read flags and flag-like values the same way on every Python version and in TypeScript.

        @param kwargs (object): the ArgumentParser keyword arguments.
        """
        given: dict[str, Any] = dict(kwargs)
        super().__init__(**given, allow_abbrev=False)
        self._negative_number_matcher = _NEGATIVE_NUMBER
        self._given: list[str] = []

    def error(self, message: str) -> NoReturn:
        """Raise a coded error for an invalid flag value instead of printing usage.

        @param message (str): argparse's description of the bad value.
        @return (NoReturn): never returns; raises ValidationError.
        """
        _FAILED_COMMAND[0] = self.prog
        if message.startswith(_REQUIRED):
            names = message.removeprefix(_REQUIRED).split(", ")
            sub = _subparsers(self)
            if sub is not None and argparse._get_action_name(sub) in names:
                raise ValidationError(f"missing command; choose from {', '.join(sorted(sub.choices))}")
        match = _ARGUMENT_ERROR.search(message)
        flag = match.group(1) if match else None
        if match and "invalid int value" in message:
            kind = "an integer"
        elif match and "invalid float value" in message:
            kind = "a number"
        else:
            kind = None
        if match and kind is not None:
            value = message.rsplit(": ", 1)[-1]
            text = f"{flag} expects {kind}, got {value}"
        elif match and "invalid choice" in message:
            _, _, detail = message.partition(": ")
            value, _, choices = detail.removeprefix("invalid choice: ").partition(" (choose from ")
            text = f"{flag} got {value}; choose from {_unquote_choices(choices.rstrip(')'))}"
        elif match:
            text = message.removeprefix(f"argument {flag}: ")
        else:
            text = message
        field = flag.removeprefix("--").replace("-", "_") if flag else None
        code = "invalid_setting" if flag in _SETTING_FLAGS else "invalid_argument"
        raise ValidationError(text, code=code, field=field)

    def _check_value(self, action: argparse.Action, value: object) -> None:
        """Name an unknown subcommand and the ones that exist, the same way on every Python version.

        @param action (argparse.Action): the action the value is for.
        @param value (object): the converted value.
        @return (None): nothing; raises ValidationError for an unknown subcommand.
        """
        if isinstance(action, argparse._SubParsersAction) and value not in action.choices:
            _FAILED_COMMAND[0] = self.prog
            flag = _unknown_option_before(self, value)
            if flag is not None:
                raise _unknown_option(self, flag)
            choices = sorted(action.choices)
            raise ValidationError(
                f"unknown command {value!r}; choose from {', '.join(choices)}"
                f"{did_you_mean(suggest_key(str(value), choices))}"
            )
        super()._check_value(action, value)

    def _parse_known_args(self, arg_strings: list[str], *args: Any, **kwargs: Any) -> Any:
        """Keep the arguments this parser was given, to find an unknown flag before the command.

        @param arg_strings (list[str]): the arguments.
        @param args (Any): argparse's other arguments.
        @param kwargs (Any): argparse's other keyword arguments.
        @return (Any): what argparse returns.
        """
        self._given = list(arg_strings)
        return super()._parse_known_args(arg_strings, *args, **kwargs)

    def _get_value(self, action: argparse.Action, arg_string: str) -> Any:
        """Convert a flag's value, naming this parser's command when the converter raises a coded error.

        @param action (argparse.Action): the flag.
        @param arg_string (str): its value as given.
        @return (Any): the converted value; a ValidationError from the converter is raised as it is.
        """
        try:
            return super()._get_value(action, arg_string)
        except ValidationError:
            _FAILED_COMMAND[0] = self.prog
            raise

    def parse_args(
        self, args: Sequence[str] | None = None, namespace: argparse.Namespace | None = None
    ) -> argparse.Namespace:
        """Parse the command line, and name the first unknown flag, else the first extra argument, as a coded error.

        @param args (list[str] | None): the arguments, or None for sys.argv.
        @param namespace (argparse.Namespace | None): the namespace to fill.
        @return (argparse.Namespace): the parsed command.
        """
        parsed, extras = self.parse_known_args(args, namespace or argparse.Namespace())
        cut = extras.index("--") if "--" in extras else len(extras)
        options, rest = extras[:cut], extras[:cut] + extras[cut + 1 :]
        _reject_undecodable(self, parsed)
        if not rest:
            return parsed
        leaf, words = _subcommand(self, parsed)
        _FAILED_COMMAND[0] = " ".join(words)
        flag = next((extra.partition("=")[0] for extra in options if extra.startswith("-") and len(extra) > 1), None)
        if flag is None:
            raise ValidationError(f"unexpected argument {rest[0]!r}")
        raise _unknown_option(leaf, flag)


def _unknown_option(parser: argparse.ArgumentParser, flag: str) -> ValidationError:
    """The error for a flag a command does not have, with the closest flag it has.

    @param parser (argparse.ArgumentParser): the command's parser.
    @param flag (str): the unknown flag, such as "--limt".
    @return (ValidationError): the coded error.
    """
    flags = sorted({name for action in parser._actions for name in action.option_strings if name.startswith("--")})
    return ValidationError(
        f"unknown option {flag!r}{did_you_mean(suggest_key(flag, flags))}",
        field=flag.lstrip("-").replace("-", "_"),
    )


def _unknown_option_before(parser: _Parser, command: object) -> str | None:
    """Find the first unknown flag before the word taken as the command, which is then likely that flag's value.

    @param parser (_Parser): the parser that looked the command up.
    @param command (object): the word taken as the command.
    @return (str | None): the flag, or None when a known flag or nothing comes before the word.
    """
    unknown, skip = None, False
    for arg in parser._given:
        if skip:
            skip = False
            continue
        if arg in (command, "--"):
            break
        name, inline, _ = arg.partition("=")
        action = parser._option_string_actions.get(name) or parser._option_string_actions.get(arg[:2])
        if action is None:
            unknown = unknown or name
        else:
            skip = not inline and action.nargs != 0
    return unknown


def _reject_undecodable(parser: argparse.ArgumentParser, parsed: argparse.Namespace) -> None:
    """Reject an argument holding bytes that are not UTF-8, which Python decodes to lone surrogates.

    @param parser (argparse.ArgumentParser): the CLI parser.
    @param parsed (argparse.Namespace): the parsed command.
    @return (None): nothing; raises ValidationError naming the first such argument.
    """
    for key, value in vars(parsed).items():
        for text in value if isinstance(value, list) else [value]:
            if isinstance(text, str) and _has_surrogate(text):
                _FAILED_COMMAND[0] = " ".join(_subcommand(parser, parsed)[1])
                raise ValidationError(f"{key} is not valid UTF-8", field=key)


def _unquote_choices(choices: str) -> str:
    """Drop the quotes argparse puts around each choice, so the text matches the TypeScript CLI.

    @param choices (str): the choices as argparse prints them, such as "'a', 'b'".
    @return (str): the choices joined by commas, such as "a, b".
    """
    return ", ".join(part.strip().strip("'\"") for part in choices.split(","))


_REQUIRED = "the following arguments are required: "
_NEGATIVE_NUMBER = re.compile(r"^-\d+$|^-\d*\.\d+$")
_ARGUMENT_ERROR = re.compile(r"argument (--[\w-]+|[a-z_]+):")
_ARGUMENT_VALUE = re.compile(r"^(?:argument --[\w-]+: )?(?:invalid \w+ value|invalid choice):? ?")
_SHORT_FLAGS = {"--quiet": "-q", "--verbose": "-v"}
_SETTING_FLAGS = frozenset(
    {"--store", "--schema-mode", "--resolver", "--contradiction", "--extraction", "--level", "--max-tier"}
)


def _time(field: str) -> Callable[[str], str]:
    """An argparse type that checks an ISO 8601 or relative time flag with the shared parser and keeps its text.

    @param field (str): the parameter name, for the error.
    @return (Callable[[str], str]): the converter, which leaves parsing to the call so its relative times share one now.
    """

    def convert(value: str) -> str:
        try:
            parse_time(value, field)
        except ValidationError as exc:
            raise ValidationError(str(exc), field=field) from exc
        return value

    return convert


def _kv(pairs: list[str] | None, flag: str, *, text: bool = False) -> dict[str, Any] | None:
    """Parse repeated key=value flags; each value is JSON if it parses, else text.

    @param pairs (list[str] | None): key=value strings to parse.
    @param flag (str): the flag the pairs came from, for the error.
    @param text (bool): keep every value as text instead of parsing JSON.
    @return (dict[str, Any] | None): the parsed mapping, or None when no pairs were given.
    """
    if not pairs:
        return None
    out: dict[str, Any] = {}
    for pair in pairs:
        key, sep, value = pair.partition("=")
        if not sep:
            raise ValidationError(f"{flag} expects {'SYSTEM=ID' if text else 'KEY=VALUE'}, got {pair!r}")
        if text:
            out[key] = value
            continue
        try:
            out[key] = json.loads(value, parse_constant=_reject_constant)
        except ValueError:
            out[key] = value
    return out


async def _init(graph, args):
    await graph.initialize()
    place = await store_place(graph.store, args.settings)
    return {"ok": True, "store": args.store, "namespace": graph.namespace, **place}


def _installed_version() -> str:
    import selfgraph

    return selfgraph.__version__


def _note(args: argparse.Namespace, text: str) -> None:
    """Print a note on stderr about a command that succeeded, unless -q is given.

    @param args (argparse.Namespace): the parsed command.
    @param text (str): the note.
    @return (None): nothing.
    """
    if not args.quiet:
        write_note(text)


async def _version(graph, args):
    return {"selfgraph": _installed_version()}


async def _doctor(graph, args):
    """Run every doctor check.

    @param graph (None): not opened, since a check may be that it does not open.
    @param args (argparse.Namespace): the parsed command, with its settings.
    @return (dict[str, Any]): the report.
    """
    from ._doctor import doctor_report

    return await doctor_report(args.settings)


def _completion_words(parser: argparse.ArgumentParser, path: str = "") -> dict[str, list[str]]:
    """Map each command path to the subcommands and listed long flags that may follow it, with = after a flag that
    takes a value.

    @param parser (argparse.ArgumentParser): the parser at this path.
    @param path (str): the subcommand words so far, such as "entity create".
    @return (dict[str, list[str]]): the words for this path and every path below it.
    """
    sub = _subparsers(parser)
    listed = [a for a in parser._actions if a.help != argparse.SUPPRESS]
    flags = {name: "=" if a.nargs is None else "" for a in listed for name in a.option_strings if name[:2] == "--"}
    table = {path: [*sorted(sub.choices if sub else []), *(name + flags[name] for name in sorted(flags))]}
    for name, child in sub.choices.items() if sub else []:
        table.update(_completion_words(child, f"{path} {name}".strip()))
    return table


async def _completion(graph, args):
    """Print a script that completes selfgraph's subcommands and flags in bash, zsh, or fish.

    @param graph (None): unused; completion opens no store.
    @param args (argparse.Namespace): the parsed command, with shell.
    @return (_Text): the script.
    """
    table = _completion_words(build_parser())
    if args.shell == "fish":
        cases = [f"        case '{path}'\n            echo {' '.join(words)}" for path, words in table.items()]
        return _Text(_FISH_COMPLETION % "\n".join(cases))
    script = _BASH_COMPLETION % "\n".join(f'    "{path}") echo "{" ".join(words)}" ;;' for path, words in table.items())
    return _Text(f"autoload -U +X bashcompinit && bashcompinit\n{script}" if args.shell == "zsh" else script)


async def _check_citations(graph, args):
    return check_citations(read_text(args.answer), cast(CitationEvidence, read_json(args.evidence)))


async def _schema(graph, args):
    if graph.schema is None:
        await graph.initialize()
    if graph.schema is None:
        write_note(_NO_SCHEMA)
    return graph.schema


def _query_text(text: str) -> str:
    """The query a command was given, or stdin without its last line break when it is '-'.

    @param text (str): the query, or '-'.
    @return (str): the query to run.
    """
    return re.sub(r"\r?\n\Z", "", read_text("-")) if text == "-" else text


def _location(graph, args: argparse.Namespace) -> str:
    """Name the namespace a command read and, when the command line set it up, the store, its URI without credentials.

    @param graph (SelfGraph): the open graph.
    @param args (argparse.Namespace): the parsed command.
    @return (str): such as namespace 'default' in store sqlite at 'graph.sqlite'.
    """
    where = f"namespace {graph.namespace!r}"
    settings = getattr(args, "settings", None)
    if settings is None:
        return where
    return f"{where} in store {args.store}" + (f" at {mask_uri(settings.uri)!r}" if settings.uri else "")


async def _readiness(graph, args):
    """Report the graph's readiness, or of a store file that does not exist with the tiers its settings give.

    @param graph (SelfGraph | None): the open graph, or None when the store file is missing.
    @param args (argparse.Namespace): the parsed command.
    @return (Readiness): the report.
    """
    if graph is not None:
        return await graph.readiness()
    unopened = SimpleNamespace(**dict.fromkeys(STORE_METHODS, lambda: None))
    absent = cast(Readiness, absent_store(args.settings))
    return absent.model_copy(update={"tiers": build_graph(args.settings, cast(GraphStore, unopened)).tiers})


async def _retrieve(graph, args):
    result = await graph.retrieve(
        _query_text(" ".join(args.query)) if args.query else None,
        entity_ids=args.entity,
        strategy=args.strategy,
        depth=args.depth,
        k=args.k,
        max_nodes=args.max_nodes,
        budget_tokens=args.budget_tokens,
        as_of=args.as_of,
        known_at=args.known_at,
        **_window(args),
        at_commit=args.at_commit,
        seeds=args.seeds,
        skip_hubs=args.skip_hubs,
        numbered=args.numbered,
        number_passages_only=args.number_passages_only,
        rerank=args.rerank,
        diversity=args.diversity,
        context_format=args.context_format,
        explain=args.explain,
        max_passages=args.max_passages,
        types=args.type,
        relation_types=args.relation_type,
        source_ids=args.source_id,
    )
    if result.reason is not None:
        _note(args, f"retrieve found no context: {result.reason} ({_location(graph, args)})")
    if not args.context_only:
        return result
    text = _Text(result.context)
    passages = (r for r in result.context_records if r.kind == "passage")
    text.sources = "\n".join(f"  #{r.n or i} {r.source_id!r}" for i, r in enumerate(passages, 1) if r.source_id)
    return text


async def _query(graph, args):
    """Run one raw Cypher statement, read from stdin when it is '-', refusing one that is not a single read when the
    read_only setting is on.

    @param graph (SelfGraph): the open graph.
    @param args (argparse.Namespace): the parsed query command.
    @return (CypherResult): the rows, with notes when there are none.
    """
    cypher = _query_text(args.cypher)
    if _switch(args.settings.read_only):
        require_read(cypher, "query")
    return await checked_cypher(graph, cypher, bind_params(cypher, _kv(args.param, "--param")))


def _mermaid_note(args: argparse.Namespace, text: str, flag: str) -> str:
    """Note on stderr when a Mermaid diagram holds more edges than Mermaid draws by default.

    @param args (argparse.Namespace): the parsed command.
    @param text (str): the flowchart text.
    @param flag (str): the flag that bounds the diagram.
    @return (str): the text.
    """
    edges = text.count(" -->|")
    if edges > _MERMAID_EDGES:
        _note(
            args,
            f"the diagram has {edges} edges and Mermaid draws at most {_MERMAID_EDGES} by default; "
            f"use --format dot or a lower {flag}",
        )
    return text


async def _drawn(walk, args: argparse.Namespace):
    """Await a neighbors or path walk and render it as --format asks: the result as JSON, or a diagram's text.

    @param walk (Awaitable[NeighborsResult | PathResult]): the walk.
    @param args (argparse.Namespace): the parsed command, whose format is json, mermaid, or dot.
    @return (NeighborsResult | PathResult | _Text): the result, or its diagram.
    """
    result = await walk
    if args.format == "json":
        return result
    if args.format == "mermaid":
        return _Text(_mermaid_note(args, neighbors_mermaid(result), "--limit"))
    return _Text(neighbors_dot(result))


def _timeline_line(event: TimelineEvent) -> str:
    """One timeline event as a CLI line: its known time, change kind, record id, revision when it has one, and a
    relation's endpoints and type.

    @param event (TimelineEvent): the event.
    @return (str): the line.
    """
    revision = getattr(event.record, "revision", None)
    tail = "" if revision is None else f" revision {revision}"
    if isinstance(event.record, Relation | Tombstone) and event.change.startswith("relation_"):
        tail += f": {event.record.from_entity} -[{event.record.type}]-> {event.record.to_entity}"
    return f"{json_iso(event.at)} {event.change} {event.record.id}{tail}"


async def _listed(call: Awaitable[list[Any]]) -> Page[Any]:
    """A list result as one page with no next page, the shape every CLI list prints.

    @param call (Awaitable[list[Any]]): the library call that returns the list.
    @return (Page[Any]): the list as items, with next_cursor null.
    """
    return Page(items=await call)


def _changes_text(changes: dict[str, PropertyChange] | None) -> str:
    """The property changes of a diff entry as text, such as ': role "dev" -> "lead"', or nothing without changes.

    @param changes (dict[str, PropertyChange] | None): the changes by key, or None when they are not known.
    @return (str): the text to append to the entry's line.
    """
    if not changes:
        return ""
    return ": " + "; ".join(f"{k} {_dumps(c.old)} -> {_dumps(c.new)}" for k, c in changes.items())


async def _diff(graph, args):
    result = await graph.diff(args.since, args.until, entity=args.entity, cursor=args.cursor, limit=args.limit)
    if args.json:
        return timeline_view(result) if args.timeline else result
    events = result.timeline() if args.timeline else None
    for limitation in result.limitations:
        _note(args, limitation)
    lines = [f"Changes ({json_iso(result.since)}, {json_iso(result.until)}]"]
    more = [] if result.next_cursor is None else [f"Next cursor: {result.next_cursor}"]
    if events is not None:
        lines += [_timeline_line(e) for e in events]
        return _Text("\n".join(lines + more))
    lines += [f"+ entity {e.id}" for e in result.entities_created]
    lines += [f"~ entity {u.id}{_changes_text(u.changes)}" for u in result.entities_updated]
    lines += [
        f"+ relation {r.id} revision {r.revision}: {r.from_entity} -[{r.type}]-> {r.to_entity}"
        for r in result.relations_added
    ]
    lines += [
        f"~ relation {r.id} revision {r.revision}: {r.from_entity} -[{r.type}]-> {r.to_entity}"
        f"{_changes_text(r.changes)}"
        for r in result.relations_revised
    ]
    lines += [
        f"- relation {r.id}: {r.from_entity} -[{r.type}]-> {r.to_entity} invalidated_by={r.invalidated_by} "
        f"reason={r.invalidated_reason}"
        for r in result.relations_retired
    ]
    for action, relations in (("certified", result.relations_certified), ("uncertified", result.relations_uncertified)):
        lines += [f"* {action} relation {r.id} revision {r.revision}" for r in relations]
    for mark, preferences in (("+", result.preferences_added), ("~", result.preferences_revised)):
        lines += [
            f"{mark} preference {p.id} revision {p.revision}: {p.subject_entity} {p.key} -> {p.value_entity}"
            f"{_changes_text(getattr(p, 'changes', None))}"
            for p in preferences
        ]
    lines += [
        f"- preference {p.id}: {p.subject_entity} {p.key} -> {p.value_entity} invalidated_by={p.invalidated_by} "
        f"reason={p.invalidated_reason}"
        for p in result.preferences_retired
    ]
    for mark, decisions in (("+", result.decisions_created), ("~", result.decisions_updated)):
        lines += [f"{mark} decision {d.id}: {d.title}" for d in decisions]
    lines += [f"+ merge {m.id}: {m.absorbed_id} into {m.survivor_id}" for m in result.entities_merged]
    lines += [f"- merge {m.id}: {m.absorbed_id} out of {m.survivor_id}" for m in result.entities_unmerged]
    lines += [f"+ source {v.source_id} version {v.id}" for v in result.source_versions_added]
    lines += [f"x entity {t.id} ({t.cause})" for t in result.entities_deleted]
    lines += [
        f"x relation {t.id} ({t.cause}): {t.from_entity} -[{t.type}]-> {t.to_entity}" for t in result.relations_deleted
    ]
    counts = [(len(getattr(result, _field(c))), _field(c).replace("_", " ")) for c in TIMELINE_CHANGES]
    lines.append(", ".join(f"{n} {label}" for n, label in counts if n) or "No changes")
    return _Text("\n".join(lines + more))


def _prune_args(args) -> dict[str, Any]:
    """The graph.maintenance.prune arguments a parsed prune or maintenance run command asks for.

    @param args (argparse.Namespace): the parsed command.
    @return (dict[str, Any]): the keyword arguments for prune.
    """
    return {
        "min_relevance": args.min_relevance,
        "older_than": args.older_than,
        "types": args.type,
        "relation_types": args.relation_type,
        "orphaned": args.orphaned,
        "retired_before": args.retired_before,
        "include_certified": args.include_certified,
        "max_delete": args.max_delete,
        "dry_run": not args.apply,
    }


async def _prune(graph, args):
    return surfaced(await graph.maintenance.prune(**_prune_args(args)))


async def _maintenance_loop(graph, args) -> AsyncIterator[str]:
    """Run maintenance now and then every --every, yielding a line per run and logging a run that fails.

    @param graph (SelfGraph): the open graph.
    @param args (argparse.Namespace): the parsed maintenance run command; every holds the seconds between runs.
    @return (AsyncIterator[str]): one line per run that finished.
    """
    prune = scheduled_prune(_prune_args(args))
    while True:
        try:
            line = await maintain(graph, prune)
        except Exception as exc:  # noqa: BLE001
            logging.getLogger("selfgraph").warning("maintenance failed: %s", summarize_error(exc))
        else:
            yield line
        await asyncio.sleep(args.every)


async def _maintenance_run(graph, args) -> None:
    """Run maintenance on a schedule until interrupted, printing a line per run.

    @param graph (SelfGraph): the open graph.
    @param args (argparse.Namespace): the parsed maintenance run command.
    @return (None): nothing.
    """
    async for line in _maintenance_loop(graph, args):
        print(line, flush=True)


def _metadata(items: list[str] | None) -> dict[str, Any] | None:
    """Parse repeated --metadata values: each a JSON object, or a KEY=VALUE pair, merged in order.

    @param items (list[str] | None): the flag values.
    @return (dict[str, Any] | None): the metadata, or None when none was given.
    """
    if not items:
        return None
    out: dict[str, Any] = {}
    for item in items:
        if item.lstrip().startswith("{"):
            out.update(cast(dict[str, Any], parse_json(item, " in --metadata", "metadata")))
        else:
            out.update(_kv([item], "--metadata"))
    return out


def _evidence(items: list[str] | None) -> list[Any] | None:
    """Parse repeated --evidence values: each a JSON evidence object, or a JSON array of them.

    @param items (list[str] | None): the flag values.
    @return (list[Any] | None): the evidence records, or None when none was given.
    """
    if not items:
        return None
    out: list[Any] = []
    for item in items:
        value = parse_json(item, " in --evidence", "evidence")
        out.extend(value if isinstance(value, list) else [value])
    return out


def _add_prune_flags(p: argparse.ArgumentParser) -> None:
    """Add the prune criteria, --max-delete, and --apply to a prune or maintenance run parser.

    @param p (argparse.ArgumentParser): the subcommand parser.
    @return (None): nothing.
    """
    p.add_argument("--min-relevance", type=float, help="remove items whose relevance is below this")
    p.add_argument("--older-than", type=_time("older_than"), help=f"remove items last touched before this ({_ISO})")
    p.add_argument("--type", action="append", help="only consider entities of this type (repeatable)")
    p.add_argument("--relation-type", action="append", help="only consider relations of this type (repeatable)")
    p.add_argument("--orphaned", action="store_true", help="remove only entities nothing references")
    p.add_argument(
        "--retired-before", type=_time("retired_before"), help=f"remove relation versions retired before this ({_ISO})"
    )
    p.add_argument(
        "--include-certified", action="store_true", help="also remove certified relations and the entities they connect"
    )
    p.add_argument(
        "--max-delete",
        type=int,
        metavar="N",
        help="with --apply, fail with delete_limit and remove nothing when the plan lists more than N entities and "
        "relations, not counting cascaded preferences, decisions, or evidence (default none)",
    )
    p.add_argument("--apply", action="store_true", help="remove what the plan lists")


def _add_evidence(p: argparse.ArgumentParser, verb: str = "") -> None:
    p.add_argument("--evidence", action="append", metavar="JSON", help=f"{verb}{_EVIDENCE_HELP}")


def _add_versions(sub: argparse._SubParsersAction, resource: str, noun: str) -> None:
    """Add a versions subcommand that lists every version of a relation or preference, newest first by default.

    @param sub (argparse._SubParsersAction): the resource's subparsers.
    @param resource (str): the graph attribute, e.g. "relations".
    @param noun (str): the resource name for the help, e.g. "relation".
    """
    p = sub.add_parser("versions", help=f"list every version of a {noun}, newest first")
    p.add_argument("id", help=f"the {noun} id")
    p.add_argument("--oldest-first", action="store_true", help="list the oldest version first")
    p.set_defaults(func=lambda g, a: _listed(getattr(g, resource).versions(a.id, newest_first=not a.oldest_first)))


def _jsonl_batches(path: str, size: int) -> Generator[tuple[int, dict[str, list[Any]]], None, None]:
    """Read a JSONL file of facts objects, or stdin for '-', a line at a time, and join each size lines into one.

    @param path (str): the file path, or '-'.
    @param size (int): the most lines to join.
    @return (Generator[tuple[int, dict[str, list[Any]]], None, None]): each batch's last line number and joined facts.
    """
    batch: dict[str, list[Any]] = {}
    last = count = 0
    try:
        source = sys.stdin.fileno() if path == "-" else path
        with open(source, encoding="utf-8-sig", errors="surrogateescape", closefd=path != "-") as lines:
            for last, line in enumerate(lines, 1):
                line.encode()
                if not line.strip():
                    continue
                facts = parse_json(line, f" on line {last} of {path!r}", "path")
                if not isinstance(facts, dict) or not all(isinstance(v, list) for v in facts.values()):
                    raise ValidationError(f"line {last} of {path!r} is not a facts object of lists", field="path")
                for key, items in facts.items():
                    batch.setdefault(key, []).extend(items)
                count += 1
                if count == size:
                    yield last, batch
                    batch, count = {}, 0
    except UnicodeEncodeError as exc:
        raise ValidationError(
            f"cannot read {path!r}: not valid UTF-8; save the file as UTF-8 and try again", field="path"
        ) from exc
    except OSError as exc:
        raise ValidationError(f"cannot read {path!r}: {exc.strerror or exc}") from exc
    if count:
        yield last, batch


def _joined(results: list[InsertResult]) -> InsertResult:
    """Join the results of several insert.facts calls into one, with each list and count added up.

    @param results (list[InsertResult]): the results, at least one.
    @return (InsertResult): the last result with the records, warnings, and outcomes of all of them.
    """
    lists = ("entities", "relations", "preferences", "decisions", "warnings", "held", "merges")
    statuses = {r.status for r in results}
    new = results[0].source_id is not None and results[0].status == "created"
    outcomes = {
        kind: {name: sum(r.outcomes[kind][name] for r in results) for name in counts}
        for kind, counts in results[-1].outcomes.items()
    }
    return results[-1].model_copy(
        update={
            **{name: [item for r in results for item in getattr(r, name)] for name in lists},
            "status": statuses.pop() if len(statuses) == 1 else "created" if new else "updated",
            "outcomes": outcomes,
        }
    )


def _inserted(result: _Logged) -> _Logged:
    """Log each insert warning as one "code: message" line, except those the library already logged.

    @param result (_Logged): the insert result.
    @return (_Logged): the same result, its warnings worded for the CLI.
    """
    for w in surfaced(result).warnings:
        if w.code not in _LOGGED_WARNINGS:
            logging.getLogger("selfgraph").warning("%s: %s", w.code, w.message, extra={"code": w.code})
    return result


def _code_reported(args: argparse.Namespace, result: CodeIndexResult) -> CodeIndexResult:
    """Log a code index run's warnings, then note on stderr each file's notices and the source files no parser reads.

    @param args (argparse.Namespace): the parsed code index command.
    @param result (CodeIndexResult): the run's result.
    @return (CodeIndexResult): the same result, its warnings worded for the CLI.
    """
    _inserted(result)
    found: dict[str, list[str]] = {}
    for notice in result.notices:
        found.setdefault(notice.path, []).append(notice.message)
    for path, messages in found.items():
        more = f", and {len(messages) - 1} more" if len(messages) > 1 else ""
        _note(args, f"{path or './'}: {_count(len(messages), 'notice')}: {messages[0]}{more}")
    extensions = Counter(
        ext
        for s in result.skipped
        if (ext := os.path.splitext(s.path)[1].lower())
        and (s.reason == "no_grammar" or (s.reason == "unsupported" and ext in _SOURCE_EXTENSIONS))
    )
    if extensions:
        counts = ", ".join(f"{ext} {n}" for ext, n in sorted(extensions.items()))
        total = _count(sum(extensions.values()), "source file")
        _note(args, f"{total} not indexed, as no parser reads them: {counts}")
    return result


async def _schema_codegen(graph, args):
    source = generate_schema_types(cast(dict[str, Any], read_json(args.path, "path")))
    if args.check is None:
        return _Text(source.removesuffix("\n"))
    if read_text(args.check) != source:
        raise ValidationError(f"{args.check!r} is out of date; run schema codegen again", field="check")
    return _Text("")


async def _schema_from_tables(graph, args):
    return Schema.from_tables(cast(list[dict[str, Any]], read_json(args.path, "path")))


async def _schema_import(graph, args):
    data = read_json(args.path, "path")
    if args.source != "neo4j":
        read = Schema.from_ossie if args.source == "ossie" else Schema.from_ogs
        schema, warnings = read(cast(dict[str, Any], data))
        for warning in warnings:
            logging.getLogger("selfgraph").warning("schema import: %s", warning)
        return schema
    if isinstance(data, dict) and {"entities", "relations"} & data.keys() and not set(_NEO4J_KEYS) & data.keys():
        raise ValidationError(
            f"{args.path!r} looks like a SelfGraph schema, not a Neo4j one; pass it as --schema instead"
        )
    return Schema.from_neo4j_ontology(cast(dict[str, Any], data))


async def _schema_export(graph, args):
    if graph.schema is None:
        await graph.initialize()
    if graph.schema is None:
        raise ValidationError(f"no schema to export; {_NO_SCHEMA}", code="schema_required")
    if args.target == "ogs":
        return graph.schema.to_ogs()
    return graph.schema.to_ossie() if args.target == "ossie" else graph.schema.to_neo4j_ontology()


async def _schema_suggest(graph, args):
    """Suggest a schema from the stored types, as SelfGraph or Neo4j graph schema JSON.

    @param graph (SelfGraph): the graph.
    @param args (argparse.Namespace): extend, min_count, counts, and format.
    @return (Schema | dict): the suggested schema or its Neo4j rendering, under draft beside the counts with counts.
    """
    found = await graph.suggest_schema(extend=args.extend, min_count=args.min_count, counts=True)
    draft = found.draft.to_neo4j_ontology() if args.format == "neo4j" else found.draft
    return {"draft": draft, "counts": found.counts} if args.counts else draft


_WRITE_ERRORS = {
    errno.EEXIST: "file exists",
    errno.ENOTDIR: "not a directory",
    errno.EISDIR: "is a directory",
    errno.EACCES: "permission denied",
    errno.EPERM: "permission denied",
    errno.ENOENT: "no such directory",
}


def _check_diagram_bounds(args) -> None:
    """Reject a negative --depth or a --max-nodes below 1.

    @param args (argparse.Namespace): diagram export or view arguments.
    @return (None): nothing.
    """
    if args.depth < 0:
        raise ValidationError(f"depth must be >= 0, got {args.depth}", field="depth")
    if args.max_nodes < 1:
        raise ValidationError(f"--max-nodes must be >= 1, got {args.max_nodes}", field="max_nodes")


def _write_cli_file(path: str, content: str, label: str, field: str) -> None:
    """Write text to path, turning OSError into a ValidationError.

    @param path (str): destination file path.
    @param content (str): text to write.
    @param label (str): noun phrase for the error message.
    @param field (str): CLI field name for the error.
    @return (None): nothing.
    """
    try:
        Path(path).write_text(content, encoding="utf-8", newline="\n")
    except OSError as exc:
        kind = _WRITE_ERRORS.get(exc.errno) or exc.strerror or exc
        raise ValidationError(f"cannot write the {label} to {path!r}: {kind}", field=field) from exc


async def _select_diagram_entities(
    graph, max_nodes: int, *, entity_type: str | None = None, as_of: str | None = None, known_at: str | None = None
) -> list[str]:
    """Page through entities up to max_nodes, filtering historical reads before capping.

    @param graph (SelfGraph): the open graph.
    @param max_nodes (int): maximum number of seed entities to return.
    @param entity_type (str | None): optional entity type filter.
    @param as_of (str | None): optional valid-time filter.
    @param known_at (str | None): optional known-time filter.
    @return (list[str]): selected entity ids.
    """
    historical = as_of is not None or known_at is not None
    selected: list[str] = []
    cursor: str | None = None
    while len(selected) < max_nodes:
        limit = MAX_PAGE_LIMIT if historical else min(MAX_PAGE_LIMIT, max_nodes - len(selected))
        page = await graph.entities.list(type=entity_type, cursor=cursor, limit=limit)
        if not historical:
            selected.extend(entity.id for entity in page.items)
        else:
            checks = await asyncio.gather(
                *(graph.entities.get(e.id, as_of=as_of, known_at=known_at) for e in page.items)
            )
            selected.extend(v.id for v in checks if v is not None)
        if page.next_cursor is None or not page.items:
            break
        cursor = page.next_cursor
    return selected[:max_nodes]


async def _collect_view_evidence(graph, result, *, historical: bool) -> dict[str, list[dict[str, Any]]]:
    """Fetch evidence quotes and source ids for entities and relations in a view.

    @param graph (SelfGraph): the open graph.
    @param result (RetrievalResult): the retrieved subgraph and context records.
    @param historical (bool): whether the view is filtered by as_of or known_at.
    @return (dict[str, list[dict[str, Any]]]): serialized evidence records keyed by target id.
    """
    allowed: dict[str, set[str]] = {}
    if historical:
        for rec in result.context_records:
            allowed.setdefault(rec.id, set()).update(s for s in (rec.source_id, *rec.source_ids) if s)
    targets = [
        (kind, rec.id)
        for kind, recs in (("entity", result.subgraph.entities), ("relation", result.subgraph.relations))
        for rec in recs
        if rec.source_count > 0 and (not historical or allowed.get(rec.id))
    ]
    out: dict[str, list[dict[str, Any]]] = {}
    for start in range(0, len(targets), 16):
        batch = targets[start : start + 16]
        pages = await asyncio.gather(
            *(
                graph.entities.evidence(tid, limit=20) if k == "entity" else graph.relations.evidence(tid, limit=20)
                for k, tid in batch
            )
        )
        for (_, tid), page in zip(batch, pages, strict=True):
            items = [ev for ev in page.items if not historical or ev.source_id in allowed.get(tid, ())]
            if items:
                out[tid] = [ev.model_dump(mode="json") for ev in items]
    return out


async def _export_facts(graph, args):
    """Export the namespace as insert facts JSON, printed for no file or '-', else written to the file.

    @param graph (SelfGraph): the open graph.
    @param args (argparse.Namespace): the parsed command, with file or None.
    @return (Any): the facts without a file, else the file and the count of each list.
    """
    facts = await graph.export_facts()
    if args.file in (None, "-"):
        return facts
    _write_cli_file(args.file, f"{dumps(facts)}\n", "facts", "file")
    return {"file": args.file, **{key: len(items) for key, items in facts if isinstance(items, list)}}


async def _diagram_export(graph, args):
    """Export a namespace, type neighborhood, or retrieval subgraph as Mermaid or DOT.

    @param graph (SelfGraph): the graph.
    @param args (argparse.Namespace): diagram export arguments.
    @return (Any): diagram text or output metadata.
    """
    _check_diagram_bounds(args)
    ids = (
        None if args.query is not None else await _select_diagram_entities(graph, args.max_nodes, entity_type=args.type)
    )
    subgraph = (
        Subgraph()
        if ids == []
        else (
            await graph.retrieve(
                args.query, entity_ids=ids, depth=args.depth, k=args.max_nodes, max_nodes=args.max_nodes
            )
        ).subgraph
    )
    text = (
        _mermaid_note(args, subgraph_mermaid(subgraph), "--max-nodes")
        if args.format == "mermaid"
        else subgraph_dot(subgraph)
    )
    if args.file in (None, "-"):
        return _Text(text)
    _write_cli_file(args.file, text + "\n", "diagram", "file")
    return {"file": args.file, "entities": len(subgraph.entities), "relations": len(subgraph.relations)}


async def _view_graph(graph, args):
    """Write a self-contained interactive HTML view of a graph slice.

    @param graph (SelfGraph): the graph.
    @param args (argparse.Namespace): view arguments.
    @return (dict): the output file and record counts.
    """
    _check_diagram_bounds(args)
    historical = args.as_of is not None or args.known_at is not None
    ids: list[str] | None = None
    if args.query is None:
        if args.entity is not None:
            ent = (
                await graph.entities.get(args.entity, as_of=args.as_of, known_at=args.known_at) if historical else None
            )
            ids = ([ent.id] if ent is not None else []) if historical else [args.entity]
        else:
            ids = await _select_diagram_entities(graph, args.max_nodes, as_of=args.as_of, known_at=args.known_at)
    if args.query is None and not ids:
        payload = {
            **Subgraph().model_dump(mode="json"),
            "context_records": [],
            "evidence": [],
            "record_evidence": {},
            "hubs": [],
            "conflicts": [],
        }
    else:
        res = await graph.retrieve(
            args.query,
            entity_ids=ids,
            depth=args.depth,
            max_nodes=args.max_nodes,
            as_of=args.as_of,
            known_at=args.known_at,
            numbered=True,
        )
        payload = {
            **res.subgraph.model_dump(mode="json"),
            "context_records": [r.model_dump(mode="json") for r in res.context_records],
            "evidence": [i.model_dump(mode="json") for i in res.evidence or []],
            "record_evidence": await _collect_view_evidence(graph, res, historical=historical),
            "hubs": res.hubs,
            "conflicts": [c.model_dump(mode="json") for c in res.conflicts],
        }
    _write_cli_file(args.out, graph_html(payload), "graph view", "out")
    return {"file": args.out, "entities": len(payload["entities"]), "relations": len(payload["relations"])}


def _has_access_list(path: str) -> bool:
    """Whether a file has an access control list, which its mode does not show, read from ls as in both SDKs.

    @param path (str): the file's absolute path.
    @return (bool): True when it has one, or when ls cannot tell.
    """
    try:
        done = subprocess.run(
            ["ls", "-lde" if sys.platform == "darwin" else "-ld", path],
            capture_output=True,
            text=True,
            errors="replace",
        )
    except OSError:
        return True
    return done.returncode != 0 or done.stdout[10:11] == "+" or done.stdout.count("\n") > 1


def _replace_file(path: str, text: str) -> None:
    """Write a file beside its target and move it over once complete, so a failed write leaves the old file whole.

    A link is written through, and an old file keeps its owner, group, and permissions; when its group cannot be kept
    or a file has an access control list, only the owner can read the new file. A device or pipe is written directly.

    @param path (str): the file.
    @param text (str): its new content.
    @return (None): nothing.
    """
    kept = None
    with (
        contextlib.suppress(FileNotFoundError),
        open(os.open(path, os.O_WRONLY), "w", encoding="utf-8", newline="\n") as old,
    ):
        kept = os.fstat(old.fileno())
        if not stat.S_ISREG(kept.st_mode):
            old.write(text)
            return
    target = os.path.realpath(path)
    draft = os.path.join(os.path.dirname(target), f".selfgraph-{secrets.token_hex(8)}.partial")
    private = None if kept is None else functools.partial(os.open, mode=0o600)
    try:
        with open(draft, "x", encoding="utf-8", newline="\n", opener=private) as out:
            out.write(text)
            out.flush()
            os.fsync(out.fileno())
        if kept is not None:
            made, mode = os.stat(draft), stat.S_IMODE(kept.st_mode)
            if (made.st_uid, made.st_gid) != (kept.st_uid, kept.st_gid):
                for owner in (kept.st_uid, -1):
                    with contextlib.suppress(OSError):
                        os.chown(draft, owner, kept.st_gid)
                        break
                else:
                    mode &= 0o700
            if mode & 0o077 and any(map(_has_access_list, (target, draft))):
                mode &= 0o700
            os.chmod(draft, mode)
        os.replace(draft, target)
    except BaseException:
        with contextlib.suppress(OSError):
            os.remove(draft)
        raise


async def _export_snapshot(graph, args):
    """Export every stored row of the namespace as snapshot JSONL, printed for no file or '-', else written to the file.

    @param graph (SelfGraph): the open graph.
    @param args (argparse.Namespace): the parsed command, with file or None, force, and allow_inconsistent.
    @return (Any): the JSONL without a file, else the file and the node and edge counts.
    """
    rows = await graph.export_snapshot(allow_inconsistent=args.allow_inconsistent)
    text = "\n".join(json.dumps(row.model_dump(), sort_keys=True, ensure_ascii=False) for row in rows)
    if args.file in (None, "-"):
        return _Text(text)
    kinds = [row.kind for row in rows]
    if not args.force and "node" not in kinds and os.path.lexists(args.file):
        raise ValidationError(
            f"cannot write the snapshot to {args.file!r}: namespace {graph.namespace!r} holds nothing to export and "
            "the file exists; pass --namespace with the namespace to export, or --force to replace the file",
            field="file",
        )
    try:
        _replace_file(args.file, f"{text}\n")
    except OSError as exc:
        kind = _WRITE_ERRORS.get(exc.errno) or exc.strerror or exc
        raise ValidationError(f"cannot write the snapshot to {args.file!r}: {kind}", field="file") from exc
    return {"file": args.file, "nodes": kinds.count("node"), "edges": kinds.count("edge")}


async def _import_snapshot(graph, args):
    """Restore snapshot JSONL from the file argument, or stdin for '-', into the empty active namespace.

    @param graph (SelfGraph): the open graph.
    @param args (argparse.Namespace): the parsed command, with file and replace.
    @return (dict): the file and the node and edge counts.
    """
    lines = read_text(args.file).split("\n")
    numbers = [i for i, line in enumerate(lines, 1) if line.strip()]
    rows = [parse_json(lines[i - 1], f" in {args.file!r} line {i}", "file") for i in numbers]
    try:
        counts = await graph.import_snapshot(rows, replace=args.replace)
    except ValidationError as exc:
        row = re.match(r"snapshot row ([0-9]+) ", str(exc))
        if row is None or int(row[1]) >= len(numbers):
            raise
        line = numbers[int(row[1])]
        raise ValidationError(f"{exc} (line {line} of {args.file!r})", code=exc.code, field=exc.field) from exc
    source = rows[0].get("namespace") if isinstance(rows[0], dict) else None
    if isinstance(source, str) and source != graph.namespace:
        _note(args, f"the snapshot was exported from namespace {source!r} and is now in {graph.namespace!r}")
    return {"file": args.file, "namespace": graph.namespace, **counts.model_dump()}


async def _drop_namespace(graph, args):
    """Drop the active namespace, or count what it holds with --dry-run, asking for its name on a terminal.

    @param graph (SelfGraph): the open graph.
    @param args (argparse.Namespace): the parsed command, with yes, dry_run, and confirm.
    @return (DropNamespaceResult): the namespace and what was deleted, or would be.
    """
    confirm = args.confirm
    if not args.dry_run and not args.yes:
        raise ValidationError(
            "drop-namespace needs --yes to drop the namespace, or --dry-run to count what it holds", field="yes"
        )
    if not args.dry_run and confirm is None and sys.stdin.isatty():
        print(f"type the namespace name to drop {graph.namespace!r}: ", end="", file=sys.stderr, flush=True)
        confirm = sys.stdin.readline().strip()
    result = await graph.drop_namespace(dry_run=args.dry_run, confirm=confirm)
    if result.nodes == 0:
        _note(args, f"namespace {result.namespace!r} holds nothing; selfgraph namespaces lists the ones that hold data")
    return result


async def _get_source(graph, args):
    """Print one stored source, failing with not_found when the namespace never stored it.

    @param graph (SelfGraph): the open graph.
    @param args (argparse.Namespace): the parsed command, with id.
    @return (SourceInfo): the source.
    """
    found = await graph.sources.get(args.id)
    if found is None:
        raise NotFoundError("Source", args.id, namespace=graph.namespace)
    return found


async def _erase_source(graph, args):
    """Erase a source for good, or list what would go with --dry-run.

    @param graph (SelfGraph): the open graph.
    @param args (argparse.Namespace): the parsed command, with id, yes, and dry_run.
    @return (SourceEraseResult): what was erased, or would be.
    """
    if not args.dry_run and not args.yes:
        raise ValidationError(
            "source erase needs --yes to erase the source, or --dry-run to list what it would delete", field="yes"
        )
    return await graph.sources.erase(args.id, dry_run=args.dry_run)


_VAULT_MANIFEST = ".selfgraph-export.json"


def _exported_notes(folder: Path) -> dict[str, str]:
    """Read the notes an earlier export recorded in the vault, keeping only Markdown paths inside it.

    @param folder (Path): the vault folder.
    @return (dict[str, str]): the sha256 of each recorded path, or none when the record is missing or unreadable.
    """
    try:
        recorded = json.loads((folder / _VAULT_MANIFEST).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    notes = recorded.get("notes") if isinstance(recorded, dict) else None
    return {
        path: digest
        for path, digest in (notes if isinstance(notes, dict) else {}).items()
        if path.endswith(".md")
        and all(part not in ("", ".", "..") and not {"\\", ":"} & set(part) for part in path.split("/"))
    }


def _note_digest(path: Path) -> str | None:
    """Hash a note, without following a link or opening a device or pipe put in its place.

    @param path (Path): the note's path.
    @return (str | None): the sha256 of its bytes, or None when it is not a regular file or cannot be read.
    """
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest() if stat.S_ISREG(path.lstat().st_mode) else None
    except OSError:
        return None


async def _export_obsidian(graph, args):
    """Write the namespace as an Obsidian vault, removing the unedited notes only an earlier export wrote.

    @param graph (SelfGraph): the open graph.
    @param args (argparse.Namespace): the parsed command, with directory and force.
    @return (dict[str, Any]): the directory, the counts of notes written and stale notes removed, and the edited stale
        notes kept.
    """
    folder = Path(args.directory)
    notes = {path: text.encode() for path, text in (await graph.export_obsidian()).items()}
    removed = 0
    edited: dict[str, str | None] = {}
    try:
        if not args.force and folder.is_dir() and any(folder.iterdir()):
            raise ValidationError(
                f"cannot write the vault to {str(folder)!r}: the directory is not empty; pass --force to write into it",
                field="directory",
            )
        folder.mkdir(parents=True, exist_ok=True)
        root = os.path.realpath(folder)
        for path in [*notes, _VAULT_MANIFEST]:
            if not _inside(os.path.realpath(folder / path), root):
                raise ValidationError(
                    f"cannot write the vault to {str(folder)!r}: {path!r} resolves outside it", field="directory"
                )
        recorded = _exported_notes(folder)
        for path in sorted(recorded.keys() - notes.keys()):
            target = folder / path
            if not _inside(os.path.realpath(target.parent), root) or not os.path.lexists(target):
                continue
            digest = _note_digest(target)
            if digest is None or digest != recorded[path]:
                edited[path] = digest
                continue
            with contextlib.suppress(FileNotFoundError):
                target.unlink()
                removed += 1
        for path, content in notes.items():
            target = folder / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(content)
        digests = {path: hashlib.sha256(notes[path]).hexdigest() for path in sorted(notes)}
        (folder / _VAULT_MANIFEST).write_text(f"{dumps({'notes': digests})}\n", encoding="utf-8", newline="\n")
        kept = [path for path, digest in edited.items() if _note_digest(folder / path) == digest]
    except OSError as exc:
        code = exc.errno
        if code == errno.EEXIST and exc.filename is not None and Path(exc.filename) != folder:
            code = errno.ENOTDIR
        kind = _WRITE_ERRORS.get(code)
        raise ValidationError(
            f"cannot write the vault to {str(folder)!r}: {kind or exc.strerror or exc}", field="directory"
        ) from exc
    return {"directory": str(folder), "notes": len(notes), "removed": removed, "kept": kept}


def _seconds(value: str) -> float:
    """An argparse type for a positive number of seconds, bare or with the unit s, m, or h.

    @param value (str): the flag value, such as 5, 5s, or 1m.
    @return (float): the seconds.
    """
    number, scale = (value[:-1], _SECONDS[value[-1]]) if value[-1:] in _SECONDS else (value, 1)
    try:
        seconds = float(number) * scale
    except ValueError:
        seconds = math.nan
    if not seconds > 0 or math.isinf(seconds):
        raise argparse.ArgumentTypeError(
            f"--watch-interval expects a positive number of seconds, or one with a unit such as 5s or 1m, got {value!r}"
        )
    return seconds


def _interval(value: str) -> int:
    """An argparse type for --every: an interval from 1m to 2w, as seconds.

    @param value (str): the flag value.
    @return (int): the seconds.
    """
    try:
        return _ops.parse_interval(value, "every")
    except ValidationError as exc:
        raise argparse.ArgumentTypeError(exc.args[0]) from exc


async def _sync_files(graph, args, folder: Path, scan: FolderScan, changed: Collection[str]) -> SyncResult:
    """Sync the changed files of a folder, leaving the others as they are, and print each distinct warning on stderr
    once, with the number of files that gave it when more than one did.

    @param graph (SelfGraph): the open graph.
    @param args (argparse.Namespace): the parsed sync command.
    @param folder (Path): the synced folder.
    @param scan (FolderScan): the folder's scan.
    @param changed (Collection[str]): the files to read and sync.
    @return (SyncResult): the result, with a source_skipped warning per directory or file that could not be read.
    """
    held = _HOLD_LOGGED.set(True)
    try:
        result = await sync_files(
            graph,
            folder,
            scan,
            changed,
            remove_missing=args.remove_missing,
            resolver=args.call_resolver,
            contradiction=args.call_contradiction,
            chunking=args.chunking,
            chunk_size=args.chunk_size,
            chunk_overlap=args.chunk_overlap,
            force=args.force,
            dry_run=args.dry_run,
        )
    finally:
        _HOLD_LOGGED.reset(held)
    sources: dict[tuple[str, str], set[str | None]] = {}
    for w in surfaced(result).warnings:
        sources.setdefault((w.code, w.message), set()).add(w.source_id)
    for (code, message), given in sources.items():
        files = len(given - {None})
        text = f"{files} files: {message}" if files > 1 else message
        logging.getLogger("selfgraph").warning("%s: %s", code, text, extra={"code": code})
    return result


async def _still_current(graph, args, folder: Path, scan: FolderScan) -> None:
    """Without --remove-missing, warn on stderr about the synced files that are gone or now ignored.

    @param graph (SelfGraph): the open graph.
    @param args (argparse.Namespace): the parsed sync command.
    @param folder (Path): the synced folder.
    @param scan (FolderScan): the folder's scan.
    @return (None): nothing.
    """
    if args.remove_missing:
        return
    plan = await sync_files(graph, folder, scan, (), remove_missing=True, dry_run=True)
    gone = [source.source_id for source in plan.sources if source.status == "removed"]
    if gone:
        more = f" and {len(gone) - 5} more" if len(gone) > 5 else ""
        logging.getLogger("selfgraph").warning(
            "sources of files gone or now ignored stay current: %s%s; --remove-missing retires them",
            ", ".join(gone[:5]),
            more,
        )


def _changed_line(status: str, name: str, diff: SourceDiff | None) -> str:
    """One line for a source a sync or code index changed: its status, id, and relation counts.

    @param status (str): the source's status.
    @param name (str): the source id.
    @param diff (SourceDiff | None): the relations the change added, kept, and retired, or None.
    @return (str): the line.
    """
    counts = "" if diff is None else f" ({len(diff.added)} added, {len(diff.kept)} kept, {len(diff.retired)} retired)"
    return f"{status} {name}{counts}"


def _check_watch(args) -> None:
    """Refuse --watch-interval without --watch.

    @param args (argparse.Namespace): the parsed sync or code index command.
    @return (None): returns when the flags agree; raises ValidationError otherwise.
    """
    if args.watch_interval is not None and not args.watch:
        raise ValidationError("--watch-interval needs --watch", field="watch_interval")


async def _watch(graph, args) -> AsyncIterator[str]:
    """Sync a folder, then poll it and sync each file whose mtime or size changed, yielding a line per change.

    @param graph (SelfGraph): the open graph.
    @param args (argparse.Namespace): the parsed sync command; watch_interval holds the poll seconds or None.
    @return (AsyncIterator[str]): a line with the folder, its file count, and the poll seconds, then one line per source
        each sync added, updated, moved, removed, or failed.
    """
    folder = Path(args.directory)
    globs = [sync_glob(pattern) for pattern in args.glob or SYNC_GLOBS]
    seen: dict[str, tuple[int, int]] | None = None
    files = len(scan_folder(folder, globs).found)
    yield f"watching {args.directory}: {files} file{'' if files == 1 else 's'}, every {args.watch_interval or 2.0:g}s"
    while True:
        scan = scan_folder(folder, globs)
        found = scan.found
        changed = {path for path, stamp in found.items() if seen is None or seen.get(path) != stamp}
        gone = seen is not None and args.remove_missing and bool(seen.keys() - found.keys())
        if seen is None or changed or gone:
            try:
                result = await _sync_files(graph, args, folder, scan, changed)
                if seen is None:
                    await _still_current(graph, args, folder, scan)
            except Exception as exc:  # noqa: BLE001
                logging.getLogger("selfgraph").warning("sync failed: %s", summarize_error(exc))
                await asyncio.sleep(args.watch_interval or 2.0)
                continue
            if seen is not None and any(source.status == "failed" for source in result.sources):
                found = seen | found
            for source in result.sources:
                if source.status != "unchanged":
                    name = moved_name(source.source_id, source.moved_from)
                    yield _changed_line(source.status, name, source.source_diff)
        if seen is not None and scan.unreadable:
            found = seen | found
        seen = found
        await asyncio.sleep(args.watch_interval or 2.0)


async def _sync(graph, args):
    """Sync a folder once and return its bounded result, or with --watch print a line per change until interrupted.

    @param graph (SelfGraph): the open graph.
    @param args (argparse.Namespace): the parsed sync command.
    @return (dict[str, Any] | None): the sync result with each insert result cut as the MCP tool cuts it, unless
        --full-result, or None with --watch.
    """
    folder = Path(args.directory)
    if not folder.is_dir():
        raise ValidationError(f"{args.directory!r} is not a directory", field="directory")
    _check_watch(args)
    if not args.watch:
        scan = scan_folder(folder, [sync_glob(pattern) for pattern in args.glob or SYNC_GLOBS])
        result = await _sync_files(graph, args, folder, scan, scan.found.keys())
        await _still_current(graph, args, folder, scan)
        return bounded_sync(to_jsonable(result), args.full_result)
    async for line in _watch(graph, args):
        print(line, flush=True)


def _synced(result: dict[str, Any] | None) -> bool:
    """Whether a printed sync result has no failed source.

    @param result (dict[str, Any] | None): the bounded sync result, or None after --watch.
    @return (bool): False when a source failed.
    """
    return result is None or all(source["status"] != "failed" for source in result["sources"])


def _code_options(args) -> dict[str, Any]:
    """The graph.code.index options a parsed code index command asks for.

    @param args (argparse.Namespace): the parsed command.
    @return (dict[str, Any]): the keyword arguments for graph.code.index.
    """
    limits = {key: getattr(args, f"limit_{key}") for key in CodeLimits.model_fields}
    return {
        "languages": args.language,
        "ignore": args.ignore,
        "limits": {key: value for key, value in limits.items() if value is not None} or None,
        "remove_missing": not args.keep_missing,
        "ref": args.ref,
        "scip": args.scip,
    }


def _code_stamps(roots: list[str], patterns: list[str]) -> dict[str, tuple[int, int]]:
    """The mtime and size of every file under the roots, outside hidden folders and folders the ignore rules skip.

    @param roots (list[str]): the root directories.
    @param patterns (list[str]): extra ignore patterns, applied at each root after its ignore files.
    @return (dict[str, tuple[int, int]]): each file's path and its mtime and size.
    """
    found: dict[str, tuple[int, int]] = {}
    pending = []
    real, _ = check_roots(roots)
    for root in real:
        try:
            lead, outer, excluded, _unread, depends = outer_rules(root)
        except OSError:
            lead, outer, excluded, depends = "", [], False, []
        for path in depends:
            try:
                info = os.stat(path)
                found[os.path.abspath(path)] = (info.st_mtime_ns, info.st_size)
            except OSError:
                found[os.path.abspath(path)] = (-1, -1)
        if not excluded:
            extra = parse_rules("\n".join(patterns), lead)
            pending.append((root, "", [*SKIPPED_RULES, *outer], lead + "/" if lead else "", extra))
    while pending:
        directory, rel, rules, at, extra = pending.pop()
        try:
            with os.scandir(directory) as listing:
                entries = list(listing)
            local = [*rules, *ignore_rules(directory, (at + rel).rstrip("/"), [entry.name for entry in entries])[0]]
            for entry in entries:
                child = f"{rel}/{entry.name}" if rel else entry.name
                if is_directory(entry):
                    if not entry.name.startswith(".") and not ignored([*local, *extra], at + child, True):
                        pending.append((entry.path, child, local, at, extra))
                elif entry.is_file(follow_symlinks=False):
                    stat = entry.stat(follow_symlinks=False)
                    found[entry.path] = (stat.st_mtime_ns, stat.st_size)
        except OSError:
            continue
    return found


async def _code_watch(graph, args) -> AsyncIterator[str]:
    """Index code, then poll its directories and index again when a file changes, yielding a line per changed file.

    @param graph (SelfGraph): the open graph.
    @param args (argparse.Namespace): the parsed code index command; watch_interval holds the poll seconds or None.
    @return (AsyncIterator[str]): one line per file each run added, updated, or removed.
    """
    seen: dict[str, tuple[int, int]] | None = None
    while True:
        found = _code_stamps(args.directories, args.ignore or [])
        if found != seen:
            for entry in _code_reported(args, await graph.code.index(args.directories, **_code_options(args))).files:
                if entry.status != "unchanged":
                    yield _changed_line(entry.status, entry.path, entry.source_diff)
            seen = found
        await asyncio.sleep(args.watch_interval or 2.0)


async def _code_impact(graph, args):
    """Follow calls from one code entity, or from the declarations a git range changes.

    @param graph (SelfGraph): the open graph.
    @param args (argparse.Namespace): the code impact arguments.
    @return (dict[str, Any]): the impact, or the change impact for --diff and --since, with a notice per file whose
        indexed text is not the one a work tree diff reads, bounded unless --full-result.
    """
    if [args.id, args.diff, args.since].count(None) != 2:
        raise ValidationError("code impact takes an id, --diff, or --since, exactly one of them", field="id")
    options = {
        "direction": "out" if args.out else "in",
        "types": _relation_types(args, "code impact"),
        "max_depth": args.depth,
        "limit": args.limit,
        "as_of": args.as_of,
        "known_at": args.known_at,
        "at_commit": args.at_commit,
        "tests": args.tests,
    }
    if args.id is not None:
        result = await graph.code.impact(args.id, **options)
        for notice in result.notices:
            _note(args, notice.message)
        return bounded_impact(to_jsonable(result), args.full_result)
    revisions, field = (args.diff, "diff") if args.since is None else (f"{args.since}...HEAD", "since")
    diff = git_diff(revisions, field)
    result = await graph.code.change_impact(diff, **options)
    if ".." not in revisions:
        result.notices[:0] = await stale_files(graph, diff)
    return bounded_impact(to_jsonable(result), args.full_result)


async def _code_commits(graph, args):
    """Record the roots' commits, and the pull request given by flags, and return the bounded result.

    @param graph (SelfGraph): the open graph.
    @param args (argparse.Namespace): the parsed code commits command.
    @return (dict[str, Any]): the sync result with each insert result cut as sync cuts it.
    """
    pull = None
    if args.pr_number is not None or args.pr_title is not None or args.pr_body:
        pull = {"number": args.pr_number, "title": args.pr_title, "body": args.pr_body}
    roots = args.directories or ["."]
    result = await graph.code.commits(roots, revisions=args.revisions, limit=args.limit, pull_request=pull)
    return bounded_sync(to_jsonable(_inserted(result)), False)


async def _code_index(graph, args):
    """Index code once and return the result, or with --watch print a line per change until interrupted.

    @param graph (SelfGraph): the open graph.
    @param args (argparse.Namespace): the parsed code index command.
    @return (dict[str, Any] | None): the result, whole for text output and --full-result, else bounded, or None
        with --watch.
    """
    _check_watch(args)
    if args.watch and any(remote_name(root) is not None for root in args.directories):
        raise ValidationError("watch requires local code roots", field="watch")
    if not args.watch:
        result = _code_reported(args, await graph.code.index(args.directories, **_code_options(args)))
        if not result.files:
            _note(args, "code index found no file it can index")
        full = args.full_result or getattr(args, "output", "json") == "text"
        return bounded_code_index(to_jsonable(result), full)
    async for line in _code_watch(graph, args):
        print(line, flush=True)


def _add_list_paging(p: argparse.ArgumentParser) -> None:
    p.add_argument("--cursor", help="opaque cursor from a previous page's next_cursor")
    p.add_argument(
        "--limit",
        type=int,
        default=DEFAULT_PAGE_LIMIT,
        help=f"page size, 1 to {MAX_PAGE_LIMIT} (default {DEFAULT_PAGE_LIMIT}); pass the printed next_cursor as "
        "--cursor for the next page",
    )


def _id_command(
    sub: argparse._SubParsersAction, resource: str, action: str, *, paged: bool = False, **kwargs: object
) -> None:
    """Add a subcommand that takes an id and calls graph.<resource>.<action>(id).

    @param sub (argparse._SubParsersAction): the resource's subparsers.
    @param resource (str): the graph attribute, e.g. "entities".
    @param action (str): the subcommand and method name.
    @param paged (bool): add --cursor and --limit and pass them through.
    @param kwargs (object): add_parser options such as help.
    """
    given: dict[str, Any] = dict(kwargs)
    p = sub.add_parser(action, **given)
    p.add_argument("id", help="the merge id" if action == "unmerge" else f"the {_NOUNS[resource]} id")
    if paged:
        _add_list_paging(p)
    if action == "get":
        p.add_argument("--as-of", type=_time("as_of"), help=f"read it as of this time ({_ISO})")
        p.add_argument(
            "--known-at", type=_time("known_at"), help=f"read only what the graph held at this time ({_ISO})"
        )

    async def run(graph, args):
        page = {"cursor": args.cursor, "limit": args.limit} if paged else {}
        at = {"as_of": args.as_of, "known_at": args.known_at} if action == "get" else {}
        if (resource, action) == ("relations", "get"):
            result = await current_relation(graph, args.id, _RETIRED_HINT, **at)
        else:
            result = await getattr(getattr(graph, resource), action)(args.id, **page, **at)
        if result is None and action == "get":
            if resource == "entities":
                raise await _ops.missing_entity(graph.store, graph.namespace, args.id)
            raise NotFoundError(_OBJECT_TYPES[resource], args.id, namespace=graph.namespace)
        return result

    p.set_defaults(func=run)


def _bulk_commands(sub: argparse._SubParsersAction, resource: str) -> None:
    """Add update-many and delete-many, which call graph.<resource>.update_many and delete_many.

    @param sub (argparse._SubParsersAction): the resource's subparsers.
    @param resource (str): the graph attribute, entities or relations.
    @return (None): nothing.
    """
    um = sub.add_parser(
        "update-many", help=f"update many {resource} in one write from a JSON list of {{id, fields}} ('-' for stdin)"
    )
    um.add_argument("path", help="the JSON file, or '-' to read it from stdin")
    um.set_defaults(func=lambda g, a: getattr(g, resource).update_many(read_json(a.path, "path")))
    dm = sub.add_parser("delete-many", help=f"delete many {resource} in one write; ids not stored are skipped")
    dm.add_argument("ids", nargs="+", metavar="ID", help="the ids to delete")
    dm.set_defaults(func=lambda g, a: getattr(g, resource).delete_many(a.ids))


def _add_window(p: argparse.ArgumentParser) -> None:
    """Add the event-time range flags of a read: --valid-from, --valid-to, and --valid-mode.

    @param p (argparse.ArgumentParser): the parser to add them to.
    @return (None): nothing.
    """
    p.add_argument("--valid-from", type=_time("valid_from"), help=f"inclusive start of an event-time range ({_ISO})")
    p.add_argument("--valid-to", type=_time("valid_to"), help=f"exclusive end of the event-time range ({_ISO})")
    p.add_argument(
        "--valid-mode",
        choices=_ops.VALID_MODES,
        default="overlaps",
        help="overlaps matches versions valid at some time in the range, starts those that took effect in it "
        "(default overlaps)",
    )


def _window(a: argparse.Namespace) -> dict[str, Any]:
    """The event-time range keyword arguments of a read, from the flags _add_window added.

    @param a (argparse.Namespace): the parsed flags.
    @return (dict[str, Any]): valid_from, valid_to, and valid_mode.
    """
    return {"valid_from": a.valid_from, "valid_to": a.valid_to, "valid_mode": a.valid_mode}


def _add_relation_type(p: argparse.ArgumentParser, text: str) -> None:
    """Add --relation-type with this help text, and --type as its deprecated alias."""
    p.add_argument("--relation-type", action="append", help=text)
    p.add_argument("--type", action="append", help="deprecated alias of --relation-type")


def _relation_types(a: argparse.Namespace, command: str) -> list[str] | None:
    """Return the --relation-type values and those of its deprecated --type alias, warning when --type was given."""
    if a.type:
        print(
            f"warning: {command} --type filters relation types and is deprecated; use --relation-type", file=sys.stderr
        )
    return (a.relation_type or []) + (a.type or []) or None


def _add_walk(p: argparse.ArgumentParser) -> None:
    """Add the flags a graph walk takes: --direction, --relation-type, --as-of, --known-at, and --format.

    @param p (argparse.ArgumentParser): the parser to add them to.
    @return (None): nothing.
    """
    p.add_argument(
        "--direction",
        choices=DIRECTIONS,
        default="both",
        help="out follows relations the way they point, in against it, both either way (default both)",
    )
    _add_relation_type(p, "follow only relations of this type (repeatable)")
    p.add_argument("--as-of", type=_time("as_of"), help=f"walk the graph as of this time ({_ISO})")
    p.add_argument("--known-at", type=_time("known_at"), help=f"walk only what the graph held at this time ({_ISO})")
    p.add_argument(
        "--format",
        choices=DIAGRAM_FORMATS,
        default="json",
        help="print JSON, or a mermaid or dot diagram (default json)",
    )


def _add_contradiction(p: argparse.ArgumentParser) -> None:
    p.add_argument(
        "--contradiction",
        dest="call_contradiction",
        default=None,
        choices=get_args(ContradictionMode),
        help=_CONTRADICTION_HELP,
    )


def _add_call_overrides(p: argparse.ArgumentParser) -> None:
    p.add_argument(
        "--resolver",
        dest="call_resolver",
        default=None,
        choices=get_args(ResolverMode),
        help="entity resolution for this insert (default: the global --resolver)",
    )
    _add_contradiction(p)


def _add_chunking(p: argparse.ArgumentParser) -> None:
    """Add the --chunking, --chunk-size, and --chunk-overlap flags of the commands that store source text.

    @param p (argparse.ArgumentParser): the parser to add them to.
    @return (None): nothing.
    """
    p.add_argument(
        "--chunking",
        default="tokens",
        choices=CHUNKINGS,
        help="how source text is chunked: tokens, or markdown to split on headings and keep each chunk's section "
        "(default tokens)",
    )
    p.add_argument(
        "--chunk-size",
        type=int,
        default=None,
        help="most tokens per chunk (default 512); another size stores the text as a version of its own",
    )
    p.add_argument(
        "--chunk-overlap",
        type=int,
        default=None,
        help="tokens consecutive chunks share (default min(64, chunk size / 4))",
    )


def _add_globals(p: argparse.ArgumentParser, *, nested: bool = False, listed: bool = False) -> None:
    """Add the connection flags; a subcommand gets them too, unlisted and without defaults, so they work after it.

    @param p (argparse.ArgumentParser): the parser to add them to.
    @param nested (bool): add them to a subcommand, keeping any flag of the same name it already defines.
    @param listed (bool): show them in the subcommand's help.
    """
    flags: list[tuple[str, dict[str, Any]]] = [
        (
            "--store",
            {
                "choices": STORES,
                "help": "backend: hydradb, hydradb-cloud, neo4j, cypher, memgraph, falkordb, postgres, kuzu, ladybug, "
                "or sqlite (default $SELFGRAPH_STORE, else hydradb: this project's local node, or the server at --uri)",
            },
        ),
        (
            "--uri",
            {
                "help": "Bolt URI for neo4j/cypher/hydradb, host:port for falkordb, file path for kuzu, ladybug, or "
                "sqlite, API address for hydradb-cloud (default: one per project under ~/.selfgraph/projects)"
            },
        ),
        (
            "--auth",
            {
                "help": "'user:password', or a bare token (user neo4j); falkordb takes 'user:password' or a bare "
                "password for the default user; hydradb-cloud takes the API key; ignored by kuzu, ladybug, and sqlite"
            },
        ),
        ("--auth-env", {"help": "environment variable holding the --auth value, which must be set"}),
        (
            "--database",
            {
                "help": "Bolt: database name (default: server default); FalkorDB: graph name (default selfgraph); "
                "hydradb-cloud: database name, required; ignored by kuzu, ladybug, and sqlite"
            },
        ),
        ("--tenant", {"help": "HydraDB tenant that scopes the database; ignored by every other store"}),
        ("--sub-tenant", {"help": "HydraDB sub-tenant within --tenant; ignored by every other store"}),
        ("--namespace", {"help": "graph namespace (default 'default')"}),
        (
            "--namespace-from",
            {
                "choices": NAMESPACE_SOURCES,
                "help": "keep a graph per git branch or work tree, in the namespace NAMESPACE:branch:NAME or "
                "NAMESPACE:worktree:FOLDER-HASH (default off)",
            },
        ),
        (
            "--telemetry",
            {
                "choices": ("true", "false"),
                "help": "send anonymous usage counts (on by default; false turns them off); see docs/telemetry.md",
            },
        ),
        ("--telemetry-url", {"help": "usage receiver URL; see docs/telemetry.md"}),
        ("--llm-provider", {"help": "any litellm provider, e.g. anthropic, openai, ollama"}),
        ("--llm-model", {"help": "the model; a provider-prefixed one such as openai/gpt-4o-mini sets the provider"}),
        ("--llm-api-key", {"help": "the LLM key; SELFGRAPH_LLM_API_KEY keeps it out of the process list"}),
        ("--llm-api-key-env", {"help": "environment variable holding the LLM key, which must be set"}),
        ("--llm-tasks", {"help": "LLM task settings as inline JSON or a JSON file"}),
        ("--llm-base-url", {"help": "the LLM API address, for a proxy or a self-hosted model"}),
        ("--llm-timeout", {"help": "seconds to wait for each LLM call (default 120)"}),
        ("--llm-concurrency", {"help": "chunks to extract at once, each running the enabled LLM passes (default 4)"}),
        ("--llm-max-tokens", {"help": "most output tokens per LLM call (default 8192)"}),
        ("--llm-max-retries", {"help": "times to retry a failed LLM call (default 3)"}),
        ("--llm-requests-per-minute", {"help": "most LLM requests to start in a minute (default no limit)"}),
        (
            "--schema",
            {
                "help": "schema JSON file applied to every insert and stored for the namespace, "
                "or inline JSON when it starts with '{'"
            },
        ),
        ("--instructions", {"help": "extraction instructions JSON file, or inline JSON when it starts with '{'"}),
        ("--prompts", {"help": "extraction prompt templates JSON file, or inline JSON when it starts with '{'"}),
        (
            "--schema-mode",
            {"choices": get_args(SchemaMode), "help": "default warn; strict needs --schema or a stored schema"},
        ),
        (
            "--resolver",
            {"choices": get_args(ResolverMode), "help": "entity resolution on insert (default: by level)"},
        ),
        ("--contradiction", {"choices": get_args(ContradictionMode), "help": _CONTRADICTION_HELP}),
        ("--extraction", {"choices": LADDERS["extraction"], "help": "text extraction tier (default: by level)"}),
        ("--level", {"choices": LEVELS, "help": "sets every capability's default tier (default balanced)"}),
        ("--max-tier", {"choices": LEVELS, "help": "cost cap no capability climbs past (default max)"}),
        (
            "--redact",
            {
                "help": "mask private blocks and secrets in inserted text before it is stored or sent to the LLM: "
                "true (default), false, or a JSON list of extra regular expressions"
            },
        ),
        (
            "--start-local",
            {
                "action": argparse.BooleanOptionalAction,
                "help": "start this project's local HydraDB node when none runs (default $SELFGRAPH_START_LOCAL, "
                "else on)",
            },
        ),
        (
            "--output",
            {"choices": OUTPUTS, "help": "auto: text on a terminal, else JSON (default $SELFGRAPH_OUTPUT, else auto)"},
        ),
        (
            "--color",
            {"choices": COLORS, "help": "color text and errors (default auto, honouring NO_COLOR, FORCE_COLOR)"},
        ),
        ("--quiet", {"action": "store_true", "help": "print only ids, or nothing, on success; keep errors"}),
        ("--verbose", {"action": "count", "help": "add warnings, tiers, and timings to text; -vv adds debug logs"}),
        (
            "--sqlite-busy-timeout",
            {
                "help": "seconds a SQLite statement waits for another writer's lock before write_conflict "
                "(default 5; 0 waits not at all)"
            },
        ),
        (
            "--kuzu-busy-timeout",
            {
                "help": "seconds to wait for another process to close a Kuzu or LadybugDB file before store_locked "
                "(default 0; 0 waits not at all)"
            },
        ),
    ]
    for flag, options in flags:
        names = (_SHORT_FLAGS[flag], flag) if flag in _SHORT_FLAGS else (flag,)
        if not nested:
            p.add_argument(*names, default=None, **options)
        elif flag not in p._option_string_actions:
            shown = options.get("help") if listed else argparse.SUPPRESS
            kinds = {key: options[key] for key in ("choices", "action") if key in options}
            p.add_argument(*names, default=argparse.SUPPRESS, help=shown, **kinds)


def _finish(p: argparse.ArgumentParser) -> None:
    """Give every subcommand the connection flags, so they work after it.

    @param p (argparse.ArgumentParser): the parser whose subcommands to finish.
    """
    for action in p._actions:
        if isinstance(action, argparse._SubParsersAction):
            helps = {choice.dest: choice.help for choice in action._choices_actions}
            for name, child in action.choices.items():
                _add_globals(child, nested=True)
                if name in helps:
                    child.description = child.description or helps[name]
                    if child._option_string_actions["--store"].help == argparse.SUPPRESS:
                        child.epilog = f"{child.epilog}\n\n{_GLOBALS_NOTE}" if child.epilog else _GLOBALS_NOTE
                    _finish(child)


def build_parser() -> argparse.ArgumentParser:
    parser = _Parser(
        prog="selfgraph",
        description="Build and read a SelfGraph knowledge graph. Connection flags may come before or\nafter the "
        "subcommand.",
        epilog=_EXAMPLES,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("-V", "--version", action="version", version=_installed_version())
    _add_globals(parser)

    sub = parser.add_subparsers(dest="command", required=True, parser_class=_Parser)

    sub.add_parser(
        "init", help="check the connection and create the store's indexes or constraints where the backend has them"
    ).set_defaults(func=_init)
    sub.add_parser("version", help="print the installed version").set_defaults(func=_version)
    sub.add_parser(
        "doctor",
        help="check the version, settings, extras, store, and agent configs, each with a fix; writes nothing and "
        "exits 1 when a check fails",
    ).set_defaults(func=_doctor, passed=itemgetter("ok"))
    comp = sub.add_parser("completion", help="print a shell completion script for selfgraph")
    comp.add_argument("shell", choices=_SHELLS, help="the shell: bash, zsh, or fish")
    comp.set_defaults(func=_completion)
    mcp_help = "run the MCP server over stdio or streamable HTTP; it honours the global options listed below"
    mcp = sub.add_parser("mcp", help="run the MCP server over stdio or streamable HTTP", description=mcp_help)
    mcp.add_argument("--transport", choices=["stdio", "http"], default="stdio", help="default stdio")
    mcp.add_argument("--host", help="HTTP address to bind (default 127.0.0.1)")
    mcp.add_argument("--port", help="HTTP port (default 8765)")
    mcp.add_argument(
        "--token",
        help="bearer token every HTTP request must send (default $SELFGRAPH_MCP_TOKEN, else a random one printed on "
        "stderr)",
    )
    mcp.add_argument("--token-file", metavar="PATH", help="read the bearer token from this file instead of --token")
    mcp.add_argument(
        "--allowed-host",
        action="append",
        metavar="HOST",
        help="on a loopback host, also accept this Host or Origin name, such as a reverse proxy's public name "
        "(repeatable; default $SELFGRAPH_MCP_ALLOWED_HOSTS, comma-separated)",
    )
    mcp.add_argument("--access-log", action="store_true", help="log each served HTTP request on stderr")
    mcp.add_argument("--read-only", action=argparse.BooleanOptionalAction, default=None, help=_READ_ONLY_HELP)
    mcp.add_argument("--pin-namespace", action=argparse.BooleanOptionalAction, default=None, help=_PIN_HELP)
    mcp.add_argument("--allow-remote-code", action=argparse.BooleanOptionalAction, default=None, help=_REMOTE_CODE_HELP)
    mcp.add_argument("--tools", help=_TOOLS_HELP)
    mcp.add_argument("--maintenance-every", metavar="INTERVAL", help=_MAINTENANCE_EVERY_HELP)
    mcp.add_argument("--maintenance-prune", metavar="JSON", help=_MAINTENANCE_PRUNE_HELP)
    _add_globals(mcp, nested=True, listed=True)
    mcp.set_defaults(func=None)
    studio_help = "open SelfGraph Studio, a local web app to browse and repair the graph"
    studio = sub.add_parser("studio", help=studio_help, description=f"{studio_help}; it serves 127.0.0.1 only")
    studio.add_argument("--port", default="4747", help="port on 127.0.0.1 (default 4747)")
    studio.add_argument("--no-open", action="store_true", help="print the link without opening a browser")
    studio.add_argument("--read-only", action=argparse.BooleanOptionalAction, default=None, help=_STUDIO_READ_ONLY_HELP)
    _add_globals(studio, nested=True, listed=True)
    studio.set_defaults(func=None)
    install_help = (
        "add the MCP server and memory instructions to an agent's config; the global options given here go into "
        "its env as SELFGRAPH_* variables"
    )
    ins = sub.add_parser("install", help="add the MCP server to an agent's config", description=install_help)
    agents_help = f"{', '.join(AGENTS)} (default: every agent whose config folder exists)"
    ins.add_argument("agents", nargs="*", metavar="AGENT", help=agents_help)
    ins.add_argument("--global", dest="user", action="store_true", help="write the user-level config")
    ins.add_argument("--dry-run", action="store_true", help="print what would change and write nothing")
    ins.add_argument(
        "--check",
        action="store_true",
        help="print whether each file is what this version writes, write nothing, and exit 1 when one is not",
    )
    ins.add_argument(
        "--remove",
        action="store_true",
        help="remove the selfgraph server, the skill, and the memory instructions, "
        "and each file and skill folder left empty",
    )
    ins.add_argument("--force", action="store_true", help="overwrite skill files edited since install wrote them")
    ins.add_argument("--session-hook", action="store_true", help=_SESSION_HOOK_HELP)
    ins.add_argument("--tools", help=_INSTALL_TOOLS_HELP)
    ins.add_argument("--read-only", action="store_true", default=None, help=_INSTALL_READ_ONLY_HELP)
    ins.add_argument("--url", help=_INSTALL_URL_HELP)
    ins.add_argument("--pin-namespace", action=argparse.BooleanOptionalAction, default=None, help=_INSTALL_PIN_HELP)
    ins.add_argument(
        "--unset",
        action="append",
        default=[],
        metavar="SETTING",
        help="drop a setting an earlier install wrote to the entry, such as namespace (repeatable)",
    )
    _add_globals(ins, nested=True, listed=True)
    ins.set_defaults(func=None)
    analyze_help = "index this folder's code and docs, set up an agent to read the graph, and print a first query"
    an = sub.add_parser(
        "analyze",
        help=analyze_help,
        description=f"{analyze_help}; it calls no LLM and uses the store install writes to the agent's config",
    )
    an.add_argument("agents", nargs="*", metavar="AGENT", help=agents_help)
    _add_globals(an, nested=True, listed=True)
    an.set_defaults(func=None, user=False, remove=False, dry_run=False, force=False)
    llm = sub.add_parser("llm", help="configure LLM extraction").add_subparsers(dest="llm_action", required=True)
    enable = llm.add_parser("enable", help="install the LLM extra and merge settings into existing agent entries")
    enable.add_argument("model", help="provider/model")
    enable.add_argument(
        "agents", nargs="*", metavar="AGENT", help="agents to update (default: each one with a selfgraph entry)"
    )
    enable.add_argument(
        "--api-key-env",
        help="environment variable holding the key (default: the provider's own, such as OPENAI_API_KEY)",
    )
    enable.add_argument("--global", dest="user", action="store_true", help="update the user-level config")
    enable.add_argument("--dry-run", action="store_true", help="print what would change and install or write nothing")
    enable.set_defaults(func=None)
    sc = sub.add_parser(
        "schema",
        help="print the active schema, or import or export a Neo4j, Ossie, or OGS one",
        description=_SCHEMA_HELP,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    sc.set_defaults(func=_schema)
    sca = sc.add_subparsers(dest="schema_action")
    cg = sca.add_parser("codegen", help="generate Python models from schema JSON, or '-' for stdin")
    cg.add_argument("path", help="the schema JSON file, or '-' for stdin")
    cg.add_argument("--check", metavar="FILE", help="fail when FILE is not what codegen writes for this schema")
    cg.set_defaults(func=_schema_codegen)
    st = sca.add_parser("from-tables", help="draft a schema from table metadata JSON, or '-' for stdin")
    st.add_argument("path", help="the table metadata JSON file, or '-' for stdin")
    st.set_defaults(func=_schema_from_tables)
    si = sca.add_parser(
        "import", help="convert a Neo4j graph schema, Ossie ontology, or OGS JSON file, or '-' for stdin, and print it"
    )
    si.add_argument("path", help="the Neo4j graph schema, Ossie ontology, or OGS JSON file, or '-' for stdin")
    si.add_argument(
        "--from",
        dest="source",
        choices=["neo4j", "ossie", "ogs"],
        default="neo4j",
        help="the source format (default neo4j)",
    )
    si.set_defaults(func=_schema_import)
    se = sca.add_parser(
        "export", help="print the active schema (--schema) as a Neo4j graph schema, Ossie ontology, or OGS document"
    )
    se.add_argument(
        "--to",
        dest="target",
        choices=["neo4j", "ossie", "ogs"],
        default="neo4j",
        help="the target format (default neo4j)",
    )
    se.set_defaults(func=_schema_export)
    ss = sca.add_parser("suggest", help="suggest a schema from the types, properties, and endpoints stored")
    ss.add_argument("--extend", action="store_true", help="print only what the active schema (--schema) lacks")
    ss.add_argument("--min-count", type=int, default=1, help="fewest items a type or property needs (default 1)")
    ss.add_argument("--counts", action="store_true", help="also print how many stored items back each suggestion")
    ss.add_argument(
        "--format", choices=["selfgraph", "neo4j"], default="selfgraph", help="the output format (default selfgraph)"
    )
    ss.set_defaults(func=_schema_suggest)

    sub.add_parser(
        "readiness",
        help="check the store is reachable and the namespace holds data, with counts and lint; exits 1 when not ready",
    ).set_defaults(func=_readiness, passed=attrgetter("ready"))
    sub.add_parser(
        "namespaces", help="list the store's namespaces that hold data, with counts, and the active one"
    ).set_defaults(func=lambda g, a: namespace_listing(g))
    dn = sub.add_parser(
        "drop-namespace",
        help="delete everything the active namespace stores, history, tombstones, and schema included",
    )
    dn.add_argument("--yes", action="store_true", help="confirm the drop, which cannot be undone")
    dn.add_argument("--dry-run", action="store_true", help="count what the drop would delete and write nothing")
    dn.add_argument(
        "--confirm", metavar="NAME", help="the namespace name, which must match the active one (asked on a terminal)"
    )
    dn.set_defaults(func=_drop_namespace)
    mg = sub.add_parser(
        "migrate",
        help="copy every namespace of a Kuzu or SQLite graph file, history included, into the store --store names "
        "(only --namespace when given), else this project's HydraDB node",
    )
    mg.add_argument(
        "--from",
        dest="source",
        help=(
            "the Kuzu or SQLite file (default: this project's SQLite file, else its Kuzu file, else "
            "~/.selfgraph/default.kuzu)"
        ),
    )
    mg.add_argument(
        "--to",
        dest="target",
        help="a new or empty SQLite file to copy into instead of HydraDB, or the LadybugDB file with --to-store "
        "ladybug",
    )
    mg.add_argument(
        "--to-store",
        choices=("ladybug",),
        help="ladybug copies into a new or empty LadybugDB file (default: this project's) instead",
    )
    mg.set_defaults(
        func=lambda g, a: migrate_graph(
            a.source,
            a.target,
            a.settings.start_local,
            a.to_store,
            a.settings if a.settings.store else None,
            a.only_namespace,
            a.settings,
        )
    )
    ca = sub.add_parser(
        "check-answerable", help="judge whether the graph holds what a question asks about; words join into one"
    )
    ca.add_argument("question", nargs="*", help="the question; unquoted words join into one")
    ca.add_argument(
        "--term", action="append", help="a key phrase to check instead of the question's words (repeatable)"
    )
    ca.add_argument("--as-of", type=_time("as_of"), help=f"judge the graph as of this time ({_ISO})")
    ca.add_argument("--known-at", type=_time("known_at"), help=f"judge only what the graph held at this time ({_ISO})")
    ca.add_argument("--depth", type=int, default=3, help="most hops between matched entities (default 3)")
    ca.set_defaults(
        func=lambda g, a: g.check_answerable(
            " ".join(a.question or a.term or []), terms=a.term, as_of=a.as_of, known_at=a.known_at, depth=a.depth
        )
    )
    ex = sub.add_parser("export", help="export the graph").add_subparsers(dest="target", required=True)
    for diagram_format in ("mermaid", "dot"):
        diagram = ex.add_parser(diagram_format, help=f"export a namespace or subgraph as {diagram_format}")
        diagram.add_argument("file", nargs="?", help="the file to write, or '-' or none for stdout")
        diagram.add_argument(
            "--type", help="include entities of this type and its subtypes, and their depth-hop neighbors"
        )
        diagram.add_argument("--query", help="retrieve a subgraph for this question")
        diagram.add_argument("--depth", type=int, default=1, help="hops from each selected entity (default 1)")
        diagram.add_argument("--max-nodes", type=int, default=200, help="node cap (default 200)")
        diagram.set_defaults(func=_diagram_export, format=diagram_format)
    eo = ex.add_parser("obsidian", help="write the namespace as an Obsidian vault of Markdown notes into DIRECTORY")
    eo.add_argument("directory", help="the vault folder to write")
    eo.add_argument(
        "--force",
        action="store_true",
        help="write into a non-empty DIRECTORY, overwriting notes of the same name and removing the notes "
        "an earlier export wrote that this one does not",
    )
    eo.set_defaults(func=_export_obsidian)
    view = sub.add_parser("view", help="write a self-contained interactive HTML graph view")
    view.add_argument("--out", default="graph.html", help="the HTML file to write (default graph.html)")
    view.add_argument("--query", help="retrieve a subgraph for this question")
    view.add_argument("--entity", help="start from this entity id")
    view.add_argument("--depth", type=int, default=2, help="hops from each start entity (default 2)")
    view.add_argument("--max-nodes", type=int, default=200, help="node cap (default 200)")
    view.add_argument("--as-of", type=_time("as_of"), help=f"read the graph as of this time ({_ISO})")
    view.add_argument("--known-at", type=_time("known_at"), help=f"read only what the graph held at this time ({_ISO})")
    view.set_defaults(func=_view_graph)
    ef = ex.add_parser(
        "facts", help="write the namespace's current state as insert facts JSON to FILE, or '-' or none for stdout"
    )
    ef.add_argument("file", nargs="?", help="the file to write, or '-' or none for stdout")
    ef.set_defaults(func=_export_facts)
    es = ex.add_parser(
        "snapshot",
        help="write every stored row of the namespace, history included, as JSONL to FILE, or '-' or none for stdout",
    )
    es.add_argument("file", nargs="?", help="the file to write, or '-' or none for stdout")
    es.add_argument("--force", action="store_true", help="replace FILE even when the namespace holds nothing to export")
    es.add_argument(
        "--allow-inconsistent",
        action="store_true",
        help="export from any store without waiting for or holding writers, so stop them first",
    )
    es.set_defaults(func=_export_snapshot)
    im = sub.add_parser("import", help="restore an export").add_subparsers(dest="target", required=True)
    ims = im.add_parser("snapshot", help="restore snapshot JSONL from FILE ('-' for stdin) into an empty namespace")
    ims.add_argument("file", help="the snapshot JSONL file, or '-' for stdin")
    ims.add_argument(
        "--replace",
        action="store_true",
        help="check FILE, then drop what the namespace holds and restore FILE in its place, in one transaction where "
        "the store has them",
    )
    ims.set_defaults(func=_import_snapshot)

    query_help = "run one raw Cypher statement; it can write and is not scoped to the namespace"
    q = sub.add_parser(
        "query",
        help=query_help,
        description=query_help,
        epilog=_QUERY_EXAMPLES,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    q.add_argument("cypher", help="the statement, in the backend's own Cypher dialect")
    q.add_argument("--read-only", action="store_true", default=None, help=_QUERY_READ_ONLY_HELP)
    q.add_argument("--param", action="append", metavar="KEY=VALUE", help=f"query parameter (repeatable){_JSON_VALUE}")
    q.set_defaults(func=_query, settings=GraphSettings())

    diff = sub.add_parser("diff", help="list stored changes by known time, in (since, until]")
    diff.add_argument("--since", required=True, type=_time("since"), help=f"exclusive known-time lower bound ({_ISO})")
    diff.add_argument("--until", type=_time("until"), help=f"inclusive known-time upper bound ({_ISO}; default now)")
    diff.add_argument("--entity", help="list only the changes that involve this entity id")
    diff.add_argument("--timeline", action="store_true", help="list the changes as one time-ordered list of events")
    diff.add_argument("--limit", type=int, help="most changes per page, in timeline order (default: all of them)")
    diff.add_argument("--cursor", help="next_cursor of the previous page (same --since and --entity)")
    diff.add_argument("--json", action="store_true", help="print structured changes instead of a summary")
    diff.set_defaults(func=_diff)

    rt = sub.add_parser(
        "retrieve",
        help="retrieve graph context for a query; unquoted words join into one query",
        epilog=_RETRIEVE_EXAMPLES,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    rt.add_argument("query", nargs="*", help="the query; unquoted words join into one (none with --entity)")
    rt.add_argument("--entity", action="append", help="start from this entity id instead of a query (repeatable)")
    rt.add_argument("--strategy", choices=STRATEGIES, default=None, help="traversal order, or ppr for PageRank ranking")
    rt.add_argument("--seeds", choices=LADDERS["seeds"], default=None, help="seeding tier (default: the level's)")
    rt.add_argument("--rerank", choices=LADDERS["rerank"], default=None, help="reranking tier (default: the level's)")
    rt.add_argument("--diversity", type=float, default=0, help="move repeated records down, 0 to 1 (default 0)")
    rt.add_argument("--depth", type=int, default=3, help="traversal hops (default 3)")
    rt.add_argument("--k", type=int, default=20, help="seed count (default 20)")
    rt.add_argument("--max-nodes", type=int, default=200, help="entity cap (default 200)")
    rt.add_argument("--budget-tokens", type=int, default=3000, help="context budget (default 3000)")
    rt.add_argument("--max-passages", type=int, default=40, help="most source passages, 0 for none (default 40)")
    rt.add_argument("--type", action="append", help="keep only entities of this type and its subtypes (repeatable)")
    rt.add_argument("--relation-type", action="append", help="walk and keep only this relation type (repeatable)")
    rt.add_argument("--source-id", action="append", help="keep only what this source supports (repeatable)")
    rt.add_argument("--as-of", type=_time("as_of"), help=f"read the graph as of this time ({_ISO})")
    rt.add_argument("--known-at", type=_time("known_at"), help=f"read only what the graph held at this time ({_ISO})")
    _add_window(rt)
    rt.add_argument("--at-commit", metavar="SHA", help=_AT_COMMIT)
    rt.add_argument("--skip-hubs", action="store_true", help="do not walk through entities with 50 or more relations")
    rt.add_argument(
        "--context-format",
        choices=CONTEXT_FORMATS,
        default="prompt",
        help="how the context text is laid out (default prompt)",
    )
    rt.add_argument("--context-only", action="store_true", help="print context to stdout and passage sources to stderr")
    rt.add_argument("--numbered", action="store_true", help="number each context record and list them in evidence")
    rt.add_argument(
        "--number-passages-only", action="store_true", help="with --numbered, number only the source passages"
    )
    rt.add_argument("--explain", action="store_true", help=_EXPLAIN)
    rt.set_defaults(func=_retrieve)
    cc = sub.add_parser(
        "check-citations",
        help="check an answer's [n] citations against retrieve --numbered evidence; exits 1 when not ok",
    )
    cc.add_argument("answer", metavar="ANSWER_FILE", help="the answer text file, or - for stdin")
    cc.add_argument(
        "--evidence",
        required=True,
        metavar="FILE",
        help="the JSON that retrieve --numbered printed, or a list of its evidence records",
    )
    cc.set_defaults(func=_check_citations, passed=attrgetter("ok"))

    se = sub.add_parser("search", help="rank the entities and passages matching a query; unquoted words join")
    se.add_argument("query", nargs="+", help="the query; unquoted words join into one")
    se.add_argument(
        "--type",
        action="append",
        help="keep only entities of this type and its subtypes, passages stay unless --kind entity (repeatable)",
    )
    se.add_argument("--kind", choices=KINDS, default=None, help="return only entities or only passages")
    se.add_argument("--source-id", action="append", help="keep only what this source supports (repeatable)")
    se.add_argument("--k", "--limit", dest="k", type=int, default=20, help="most hits (default 20)")
    se.add_argument("--seeds", choices=LADDERS["seeds"], default=None, help="seeding tier (default: the level's)")
    se.add_argument("--rerank", choices=LADDERS["rerank"], default=None, help="reranking tier (default: the level's)")
    se.add_argument("--as-of", type=_time("as_of"), help=f"read the graph as of this time ({_ISO})")
    se.add_argument("--known-at", type=_time("known_at"), help=f"read only what the graph held at this time ({_ISO})")
    _add_window(se)
    se.add_argument("--explain", action="store_true", help=_EXPLAIN)
    se.set_defaults(
        func=lambda g, a: g.search(
            _query_text(" ".join(a.query)),
            types=a.type,
            kinds=a.kind and [a.kind],
            k=a.k,
            seeds=a.seeds,
            rerank=a.rerank,
            as_of=a.as_of,
            known_at=a.known_at,
            **_window(a),
            explain=a.explain,
            source_ids=a.source_id,
        )
    )

    nb = sub.add_parser("neighbors", help="list the entities within --depth hops of an entity, nearest first")
    nb.add_argument("id", help="the entity id to start from")
    nb.add_argument("--depth", type=int, default=1, help=f"hops to walk, 1 to {MAX_DEPTH} (default 1)")
    _add_walk(nb)
    _add_window(nb)
    nb.add_argument("--at-commit", metavar="SHA", help=_AT_COMMIT)
    nb.add_argument("--limit", type=int, default=100, help="most entities to return (default 100)")
    nb.set_defaults(
        func=lambda g, a: _drawn(
            g.neighbors(
                a.id,
                depth=a.depth,
                direction=a.direction,
                types=_relation_types(a, "neighbors"),
                limit=a.limit,
                as_of=a.as_of,
                known_at=a.known_at,
                **_window(a),
                at_commit=a.at_commit,
            ),
            a,
        )
    )
    pt = sub.add_parser("path", help="find one shortest path between two entities")
    pt.add_argument("from_id", metavar="FROM", help="the entity id to start from")
    pt.add_argument("to_id", metavar="TO", help="the entity id to reach")
    pt.add_argument(
        "--max-depth",
        "--depth",
        dest="max_depth",
        type=int,
        default=MAX_DEPTH,
        help=f"most hops, 1 to {MAX_DEPTH} (default {MAX_DEPTH})",
    )
    _add_walk(pt)
    pt.set_defaults(
        func=lambda g, a: _drawn(
            g.find_path(
                a.from_id,
                a.to_id,
                max_depth=a.max_depth,
                direction=a.direction,
                types=_relation_types(a, "path"),
                as_of=a.as_of,
                known_at=a.known_at,
            ),
            a,
        )
    )

    mt = sub.add_parser(
        "maintenance",
        help=(
            "score relevance (decay), prune once or on a schedule (run), deduplicate relations, "
            "migrate-attributes, rename-type, or list duplicate-entities"
        ),
    )
    mta = mt.add_subparsers(dest="maintenance_action", required=True)
    md = mta.add_parser(
        "decay", help="score every entity and relation by recency and frequency; prints them unless --apply"
    )
    md.add_argument("--half-life-days", type=float, default=30, help="days after which recency halves (default 30)")
    md.add_argument("--now", type=_time("now"), help=f"reference time ({_ISO}; default now)")
    md.add_argument("--apply", action="store_true", help="write the scores")
    md.set_defaults(
        func=lambda g, a: g.maintenance.decay(half_life_days=a.half_life_days, now=a.now, dry_run=not a.apply)
    )
    mp = mta.add_parser(
        "prune", help="remove low-relevance, old, or orphaned items and retired history; prints the plan unless --apply"
    )
    _add_prune_flags(mp)
    mp.set_defaults(func=_prune)
    mn = mta.add_parser(
        "run",
        help="prune now and then every INTERVAL until interrupted, printing a line per run; with no prune criterion, "
        "prunes orphans and history retired over 30d ago; plans only unless --apply",
    )
    mn.add_argument(
        "--every",
        required=True,
        type=_interval,
        metavar="INTERVAL",
        help="time between runs, from 1m to 2w, such as 30m, 6h, or 1d",
    )
    _add_prune_flags(mn)
    mn.set_defaults(func=_maintenance_run)
    mc = mta.add_parser("dedupe-relations", help="merge duplicate parallel relations; prints the plan unless --apply")
    mc.add_argument("--apply", action="store_true", help="merge the groups the plan lists")
    mc.set_defaults(func=lambda g, a: g.maintenance.dedupe_relations(dry_run=not a.apply))
    ma = mta.add_parser("migrate-attributes", help="migrate entity properties; prints the plan unless --apply")
    ma.add_argument("type", help="entity type")
    ma.add_argument("action", help="rename, drop, or default")
    ma.add_argument("--from-key", help="with rename: the property to rename")
    ma.add_argument("--to-key", help="with rename: its new name")
    ma.add_argument("--key", help="with drop or default: the property")
    ma.add_argument("--value", default="null", help="literal default, parsed as JSON or text")
    ma.add_argument("--apply", action="store_true", help="apply the migration")
    ma.set_defaults(
        func=lambda g, a: g.maintenance.migrate_attributes(
            a.type,
            a.action,
            from_key=a.from_key,
            to_key=a.to_key,
            key=a.key,
            value=_kv(["value=" + a.value], "--value")["value"],
            dry_run=not a.apply,
        )
    )
    mr = mta.add_parser("rename-type", help="rename an entity or relation type; prints the plan unless --apply")
    mr.add_argument("old", help="the type to rename")
    mr.add_argument("new", help="the new type")
    mr.add_argument("--relation", action="store_true", help="rename a relation type instead of an entity type")
    mr.add_argument("--apply", action="store_true", help="rename what the plan lists")
    mr.set_defaults(
        func=lambda g, a: g.maintenance.rename_type(
            a.old, a.new, kind="relation" if a.relation else "entity", dry_run=not a.apply
        )
    )
    mu = mta.add_parser("duplicate-entities", help="list groups of entities the default resolver would merge")
    mu.add_argument("--type", help="only entities of this type and the types it may merge with")
    mu.add_argument("--threshold", type=float, default=0.92, help="name similarity a pair needs (default 0.92)")
    mu.add_argument("--limit", type=int, default=100, help="most groups to return (default 100)")
    mu.add_argument(
        "--max-comparisons",
        type=int,
        help="fail with scan_too_large past this many same-type name and alias pairs (default none)",
    )
    mu.set_defaults(
        func=lambda g, a: _listed(
            g.maintenance.duplicate_entities(
                type=a.type, threshold=a.threshold, limit=a.limit, max_comparisons=a.max_comparisons
            )
        )
    )

    ins = sub.add_parser(
        "upsert", aliases=["insert"], help="upsert text or facts; insert is a compatibility alias"
    ).add_subparsers(dest="what", required=True)
    it = ins.add_parser(
        "text",
        help="extract and upsert facts from text (LLM if configured, else NER or regex)",
        epilog=_TEXT_EXAMPLES,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    it.add_argument("text", help="the text, or '-' for stdin")
    it.add_argument("--source-id", help="the stable id of the source the text comes from (default text:<digest>)")
    it.add_argument("--event-time", type=_time("event_time"), help=f"when the text's facts became true ({_ISO})")
    it.add_argument(
        "--metadata",
        action="append",
        metavar="JSON|KEY=VALUE",
        help=f"source metadata: a JSON object, or KEY=VALUE pairs (repeatable){_JSON_VALUE}",
    )
    it.add_argument(
        "--replace-source",
        action="store_true",
        help="the text replaces --source-id's earlier versions: retire relations only they stated",
    )
    it.add_argument("--facts", help="a facts JSON file to store with the text instead of extracting, or '-' for stdin")
    it.add_argument(
        "--no-restate",
        dest="restate",
        action="store_false",
        help="with --replace-source and --facts, finish a version written over several calls: keep what they wrote",
    )
    it.add_argument(
        "--force",
        action="store_true",
        help=(
            "extract the text again, even when --source-id already holds it with the same event time, metadata, "
            "and extraction settings"
        ),
    )
    _add_chunking(it)
    _add_call_overrides(it)

    async def insert_text(g, a):
        if a.text != "-" and os.path.isfile(a.text):
            _note(
                a,
                f"{a.text!r} is a file, and only its name is stored as the text; to store what the file holds, pass "
                "'-' and send it on stdin",
            )
        return _inserted(
            await g.insert.text(
                read_text("-") if a.text == "-" else a.text,
                source_id=a.source_id,
                event_time=a.event_time,
                metadata=_metadata(a.metadata),
                resolver=a.call_resolver,
                contradiction=a.call_contradiction,
                replace_source=a.replace_source,
                chunking=a.chunking,
                chunk_size=a.chunk_size,
                chunk_overlap=a.chunk_overlap,
                facts=None if a.facts is None else read_json(a.facts, "facts"),
                force=a.force,
                restate=a.restate,
            )
        )

    it.set_defaults(func=insert_text)

    io = ins.add_parser(
        "facts",
        help="idempotently upsert ready facts (JSON file or '-' for stdin)",
        epilog=_FACTS_EXAMPLES,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    io.add_argument("path", help="the facts JSON or JSONL file, or '-' to read it from stdin")
    io.add_argument("--source-id", help="the source the facts cite; evidence without a source_id cites it")
    io.add_argument(
        "--event-time",
        type=_time("event_time"),
        help=f"default event time for relations, preferences, and decisions without their own ({_ISO})",
    )
    io.add_argument(
        "--placeholders",
        action="store_true",
        help="store a placeholder for an entity reference not yet in the graph instead of failing",
    )
    io.add_argument(
        "--replace-source",
        action="store_true",
        help="the facts replace what --source-id stated before: retire relations only earlier inserts stated",
    )
    io.add_argument(
        "--jsonl",
        action="store_true",
        help="read one facts object per line and write --batch-size lines per insert; a failed batch stops the run, "
        "and the batches before it stay written",
    )
    io.add_argument("--batch-size", type=int, default=100, help="with --jsonl, lines per insert (default 100)")
    _add_call_overrides(io)

    async def insert_facts(g, a):
        if a.path == "-" and sys.stdin.isatty():
            _note(a, "reading facts JSON from stdin; end it with Ctrl-D")
        options = {
            "source_id": a.source_id,
            "event_time": a.event_time,
            "resolver": a.call_resolver,
            "contradiction": a.call_contradiction,
            "placeholders": a.placeholders,
            "replace_source": a.replace_source,
        }
        if not a.jsonl:
            return _inserted(await g.insert.facts(read_json(a.path, "path"), **options))
        if a.replace_source:
            raise ValidationError(
                "--replace-source cannot be used with --jsonl: each batch would retire what the batches before it "
                "wrote",
                field="replace_source",
            )
        if a.batch_size < 1:
            raise ValidationError("--batch-size must be at least 1", field="batch_size")
        results, done = [], 0
        try:
            with contextlib.closing(_jsonl_batches(a.path, a.batch_size)) as batches:
                for last, batch in batches:
                    results.append(_inserted(await g.insert.facts(batch, **options)))
                    done = last
        except BaseException:
            kept = f"lines 1-{done} of {a.path!r} were written, but none after them" if done else ""
            write_note(kept or f"no line of {a.path!r} was written")
            raise
        if not results:
            raise ValidationError(f"{a.path!r} holds no facts lines", field="path")
        return _joined(results)

    io.set_defaults(func=insert_facts)

    sy = sub.add_parser(
        "sync",
        help="sync a folder of text files into the graph, extracting only the files that changed; exits 1 when a "
        "source failed",
        epilog=_SYNC_EXAMPLES,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    sy.add_argument("directory", help="the folder to sync")
    sy.add_argument(
        "--glob",
        action="append",
        metavar="PATTERN",
        help="files to sync, relative to DIRECTORY (repeatable; default **/*.md and **/*.txt)",
    )
    sy.add_argument(
        "--remove-missing",
        action="store_true",
        help=(
            "retire the sources of files gone or now ignored since an earlier sync of DIRECTORY, whatever --glob "
            "matches: relations only they stated are invalidated; a file moved or renamed since keeps its facts "
            "under its new path"
        ),
    )
    sy.add_argument(
        "--dry-run",
        action="store_true",
        help="list the sources that would be added, updated, moved, and removed, with no LLM call and no write",
    )
    sy.add_argument(
        "--force",
        action="store_true",
        help="extract every file again, even when its text and extraction settings are unchanged",
    )
    sy.add_argument(
        "--watch",
        action="store_true",
        help="keep polling DIRECTORY and sync what changed, until interrupted",
    )
    sy.add_argument(
        "--watch-interval",
        type=_seconds,
        metavar="SECONDS",
        help="time between --watch polls, in seconds or with a unit such as 5s or 1m (default 2)",
    )
    sy.add_argument(
        "--full-result",
        action="store_true",
        help="print each insert result in full instead of the first 50 ids of each list and their counts",
    )
    _add_chunking(sy)
    _add_call_overrides(sy)
    sy.set_defaults(func=_sync, passed=_synced)

    code = sub.add_parser("code", help="index source code into the graph, or follow its calls").add_subparsers(
        dest="action", required=True
    )
    ci = code.add_parser(
        "index",
        help="parse source files into files, declarations, module references, and call sites; unchanged "
        "files cost no write",
    )
    ci.add_argument("directories", nargs="+", metavar="DIRECTORY", help="one root, or up to eight that form one graph")
    ci.add_argument("--ref", help="branch, tag or commit for remote roots")
    ci.add_argument("--language", action="append", metavar="LANGUAGE", help="index only this language id (repeatable)")
    ci.add_argument(
        "--ignore", action="append", metavar="PATTERN", help="extra ignore pattern in .gitignore syntax (repeatable)"
    )
    ci.add_argument(
        "--keep-missing",
        action="store_true",
        help=(
            "keep every file indexed before that this run did not index, not only the ones skipped for their "
            "language or grammar"
        ),
    )
    ci.add_argument(
        "--scip",
        action="append",
        metavar="FILE",
        help="SCIP index file of the project; the calls it settles are linked as it says (repeatable)",
    )
    for key, default in CodeLimits().model_dump().items():
        flag = f"--limit-{key.replace('_', '-')}"
        ci.add_argument(flag, dest=f"limit_{key}", type=int, metavar="N", help=f"{key} limit (default {default})")
    ci.add_argument(
        "--watch",
        action="store_true",
        help="keep polling the directories and index again when a file changes, until interrupted",
    )
    ci.add_argument(
        "--watch-interval",
        type=_seconds,
        metavar="SECONDS",
        help="time between --watch polls, in seconds or with a unit such as 5s or 1m (default 2)",
    )
    ci.add_argument(
        "--full-result",
        action="store_true",
        help="print every file and source diff in the JSON instead of the first 50 of each list and their counts",
    )
    ci.set_defaults(func=_code_index)
    cm = code.add_parser(
        "impact",
        help="follow CALLS, CONSTRUCTS, and REFERENCES, into constructors, from a code entity transitively, "
        "nearest first",
    )
    cm.add_argument("id", nargs="?", help="the code entity id to start from, such as function:src/db.py:connect")
    cm.add_argument(
        "--diff",
        nargs="?",
        const="HEAD",
        metavar="RANGE",
        help="start from the declarations git diff RANGE changes, such as main...HEAD (default HEAD: what is not "
        "committed yet; run code index first)",
    )
    cm.add_argument("--since", metavar="REF", help="start from the declarations changed since REF: --diff REF...HEAD")
    cm.add_argument("--out", action="store_true", help="follow what it reaches instead of what reaches it")
    cm.add_argument("--tests", action="store_true", help="list only what is in test code")
    cm.add_argument("--depth", type=int, help="most hops (default: until nothing new is reached)")
    _add_relation_type(cm, "follow this relation type instead (repeatable)")
    cm.add_argument("--limit", type=int, default=500, help="most entities to return (default 500)")
    cm.add_argument("--as-of", type=_time("as_of"), help=f"walk the graph as of this time ({_ISO})")
    cm.add_argument("--known-at", type=_time("known_at"), help=f"walk only what the graph held at this time ({_ISO})")
    cm.add_argument("--at-commit", metavar="SHA", help=_AT_COMMIT)
    cm.add_argument(
        "--full-result",
        action="store_true",
        help="print every entity and relation in full; without it, each list is cut to its first 50 entries and "
        "each entity to its id, name, type, path, and line",
    )
    cm.set_defaults(func=_code_impact)
    un = code.add_parser("unused", help="list the functions and methods nothing calls, constructs, or references")
    un.add_argument("--skip-handlers", action="store_true", help="leave out route handlers")
    un.add_argument("--skip-tests", action="store_true", help="leave out test code")
    un.add_argument(
        "--skip-exported", action="store_true", help="leave out what code outside its file or package can use"
    )
    un.add_argument("--limit", type=int, default=500, help="most functions to return (default 500)")
    un.set_defaults(
        func=lambda g, a: g.code.unused(
            limit=a.limit, skip_handlers=a.skip_handlers, skip_tests=a.skip_tests, skip_exported=a.skip_exported
        )
    )
    en = code.add_parser("endpoints", help="list the endpoints whose handlers reach a code entity, nearest first")
    en.add_argument("id", help="the code entity id")
    en.add_argument("--limit", type=int, default=500, help="most endpoints to return (default 500)")
    en.set_defaults(func=lambda g, a: g.code.endpoints(a.id, limit=a.limit))
    co = code.add_parser("commits", help="record the commits of a git folder as sources linked to the code they change")
    co.add_argument("directories", nargs="*", metavar="DIRECTORY", help="roots in a git working tree (default: .)")
    co.add_argument("--revisions", default="HEAD", help="revision or range git log takes (default HEAD)")
    co.add_argument("--limit", type=int, default=100, help="most commits to read per root, newest first (default 100)")
    co.add_argument("--pr-number", type=int, help="number of a pull request that includes the commits read")
    co.add_argument("--pr-title", help="title of that pull request")
    co.add_argument("--pr-body", default="", help="description of that pull request")
    co.set_defaults(func=_code_commits, passed=_synced)
    hook_help = (
        "write post-commit, post-merge, and post-checkout hooks in this git repository that run code index in the "
        "background with the global options given here"
    )
    hook = code.add_parser("hook", help="keep the code graph fresh on commit, merge, and checkout")
    hooks = hook.add_subparsers(dest="hook_action", required=True)
    hi = hooks.add_parser("install", help="add or remove the git hooks", description=hook_help)
    hi.add_argument("directories", nargs="*", metavar="DIRECTORY", help="roots to index (default: this folder)")
    hi.add_argument("--remove", action="store_true", help="remove the selfgraph lines, and each hook left empty")
    hi.add_argument("--commits", action="store_true", help="also record the roots' commits with code commits")
    _add_globals(hi, nested=True, listed=True)
    hi.set_defaults(func=None)
    hooks.add_parser(
        "status",
        help="show what the git hooks run in this working tree and how the last run ended",
        description="show what each git hook runs in this working tree and how the last run ended",
    ).set_defaults(func=None)

    ent = sub.add_parser(
        "entity", help="create, get, list, find, evidence, merges, merge, unmerge, retype, update, or delete entities"
    ).add_subparsers(dest="action", required=True)
    ec = ent.add_parser("create", help="create an entity; fail if its id exists, except a placeholder is filled")
    ec.add_argument("--name", required=True, help="the entity name")
    ec.add_argument("--type", required=True, help="the entity type, such as Person")
    ec.add_argument("--id", help="the id to store it under (default: TYPE:NAME in id form)")
    ec.add_argument("--alias", action="append", help="alias (repeatable)")
    ec.add_argument("--external-id", action="append", metavar="SYSTEM=ID", help="external id (repeatable)")
    ec.add_argument("--prop", action="append", metavar="KEY=VALUE", help=f"property (repeatable){_JSON_VALUE}")
    ec.set_defaults(
        func=lambda g, a: g.entities.create(
            a.name,
            a.type,
            id=a.id,
            aliases=a.alias,
            external_ids=_kv(a.external_id, "--external-id", text=True),
            properties=_kv(a.prop, "--prop"),
        )
    )
    _id_command(ent, "entities", "get", help="print one entity")
    el = ent.add_parser("list", help="list entities, filtered by type or name")
    el.add_argument("--type", help="only entities of this type")
    el.add_argument("--name", help="exact, case-sensitive match on the current name")
    el.add_argument("--placeholder", action="store_true", help="list only placeholders still waiting for their entity")
    _add_list_paging(el)
    el.set_defaults(
        func=lambda g, a: g.entities.list(
            type=a.type, name=a.name, cursor=a.cursor, limit=a.limit, placeholder=a.placeholder or None
        )
    )
    ef = ent.add_parser("find", help="look up the entities a name, an alias, or an external id could mean")
    ef.add_argument("name", nargs="?", help="a name or alias, or none with --external-id")
    ef.add_argument("--external-id", action="append", metavar="SYSTEM=ID", help="match this external id instead")
    ef.add_argument("--type", help="keep only this type and its subtypes")
    ef.add_argument("--fuzzy", action="store_true", help="also match similar names, as a fuzzy merge would")
    ef.add_argument("--limit", type=int, default=10, help="most matches to return (default 10)")
    ef.set_defaults(
        func=lambda g, a: _listed(
            g.entities.find(
                a.name,
                external_id=_kv(a.external_id, "--external-id", text=True),
                type=a.type,
                fuzzy=a.fuzzy,
                limit=a.limit,
            )
        )
    )
    _id_command(ent, "entities", "evidence", paged=True, help="list the evidence supporting an entity")
    _id_command(ent, "entities", "merges", paged=True, help="list the entities merged into an entity")
    em = ent.add_parser("merge", help="merge ABSORBED into SURVIVOR as entity resolution would")
    em.add_argument("survivor", help="the entity id that stays")
    em.add_argument("absorbed", help="the entity id merged into it")
    em.add_argument("--dry-run", action="store_true", help="print what would move and write nothing")
    em.add_argument("--note", help="why the entities are merged, kept on the merge record")
    em.add_argument("--actor", help="who merges them, kept on the merge record")
    em.set_defaults(
        func=lambda g, a: g.entities.merge(a.survivor, a.absorbed, dry_run=a.dry_run, note=a.note, actor=a.actor)
    )
    _id_command(ent, "entities", "unmerge", help="reverse a merge by merge id")
    er = ent.add_parser("retype", help="give one entity a new type and id, keeping its relations and history")
    er.add_argument("id", help="the entity id")
    er.add_argument("type", help="the new type")
    er.add_argument("--dry-run", action="store_true", help="print what would move and write nothing")
    er.set_defaults(func=lambda g, a: g.entities.retype(a.id, a.type, dry_run=a.dry_run))
    eu = ent.add_parser("update", help="change an entity's name, type, aliases, external ids, or properties")
    eu.add_argument("id", help="the entity id")
    eu.add_argument("--name", help="the new name")
    eu.add_argument("--type", help="change the type's case or spacing only; use entity retype for a new type")
    eu.add_argument("--alias", action="append", help="add an alias (repeatable)")
    eu.add_argument("--external-id", action="append", metavar="SYSTEM=ID", help="set an external id (repeatable)")
    eu.add_argument("--prop", action="append", metavar="KEY=VALUE", help=f"set property (repeatable){_JSON_VALUE}")
    eu.add_argument("--remove-alias", action="append", metavar="ALIAS", help="remove an alias (repeatable)")
    eu.add_argument("--remove-prop", action="append", metavar="KEY", help="remove a property (repeatable)")
    eu.set_defaults(
        func=lambda g, a: g.entities.update(
            a.id,
            **present(
                name=a.name,
                type=a.type,
                aliases=a.alias,
                external_ids=_kv(a.external_id, "--external-id", text=True),
                properties=_kv(a.prop, "--prop"),
                remove_aliases=a.remove_alias,
                remove_properties=a.remove_prop,
            ),
        )
    )
    _id_command(ent, "entities", "delete", help="delete an entity with its relations, preferences, and decisions")
    _bulk_commands(ent, "entities")

    rel = sub.add_parser(
        "relation",
        help="create, get, list, versions, evidence, update, correct, end, certify, uncertify, or delete relations",
    ).add_subparsers(dest="action", required=True)
    rc = rel.add_parser(
        "create", help="create a relation; fail if its current id exists, except a retired relation is reasserted"
    )
    rc.add_argument("from_entity", metavar="FROM", help="the entity id the relation starts at")
    rc.add_argument("type", metavar="TYPE", help="the relation type, such as WORKS_AT")
    rc.add_argument("to_entity", metavar="TO", help="the entity id the relation points to")
    rc.add_argument("--id", help="the id to store it under (default: derived from FROM, TYPE, and TO)")
    rc.add_argument("--prop", action="append", metavar="KEY=VALUE", help=f"property (repeatable){_JSON_VALUE}")
    rc.add_argument("--event-time", type=_time("event_time"), help=f"when the fact became true ({_ISO})")
    _add_evidence(rc)
    _add_contradiction(rc)
    rc.set_defaults(
        func=lambda g, a: g.relations.create(
            a.from_entity,
            a.type,
            a.to_entity,
            id=a.id,
            properties=_kv(a.prop, "--prop"),
            event_time=a.event_time,
            evidence=_evidence(a.evidence) or (),
            contradiction=a.call_contradiction,
        )
    )
    _id_command(rel, "relations", "get", help="print the current version of a relation")
    rl = rel.add_parser("list", help="list current relations, filtered by endpoint or type")
    rl.add_argument("--from", dest="from_entity", help="only relations from this entity id")
    rl.add_argument("--relation-type", "--type", dest="type", help="only relations of this type")
    rl.add_argument("--to", dest="to_entity", help="only relations to this entity id")
    rl.add_argument(
        "--certified",
        action=argparse.BooleanOptionalAction,
        default=None,
        help="list only certified relations, or only those not certified",
    )
    rl.add_argument("--include-invalidated", action="store_true", help="also list relations a contradiction retired")
    rl.add_argument("--as-of", type=_time("as_of"), help=f"list the relations valid at this time ({_ISO})")
    rl.add_argument("--known-at", type=_time("known_at"), help=f"list only what the graph held at this time ({_ISO})")
    _add_window(rl)
    _add_list_paging(rl)
    rl.set_defaults(
        func=lambda g, a: g.relations.list(
            from_entity=a.from_entity,
            type=a.type,
            to_entity=a.to_entity,
            cursor=a.cursor,
            limit=a.limit,
            certified=a.certified,
            include_invalidated=a.include_invalidated,
            as_of=a.as_of,
            known_at=a.known_at,
            **_window(a),
        )
    )
    _add_versions(rel, "relations", "relation")
    _id_command(rel, "relations", "evidence", paged=True, help="list the evidence supporting a relation")
    ru = rel.add_parser("update", help="make a new version with changed properties")
    ru.add_argument("id", help="the relation id")
    ru.add_argument(
        "--set", "--prop", action="append", metavar="KEY=VALUE", help=f"set property (repeatable){_JSON_VALUE}"
    )
    ru.add_argument(
        "--remove",
        "--remove-prop",
        action="append",
        metavar="KEY",
        help="remove property (repeatable; ignored if absent)",
    )
    ru.add_argument("--event-time", type=_time("event_time"), help=f"when the new version became true ({_ISO})")
    _add_evidence(ru, "add ")
    ru.set_defaults(
        func=lambda g, a: g.relations.update(
            a.id,
            **require_changes(
                present(
                    set_properties=_kv(a.set, "--set"),
                    remove_properties=a.remove,
                    event_time=a.event_time,
                    evidence=_evidence(a.evidence),
                )
            ),
        )
    )
    rco = rel.add_parser("correct", help="fix when a relation version took effect, in place, instead of adding one")
    rco.add_argument("id", help="the relation id")
    rco.add_argument(
        "--event-time", type=_time("event_time"), required=True, help=f"when the version really took effect ({_ISO})"
    )
    rco.add_argument("--revision", type=int, help="the revision to correct (default: the current one)")
    rco.set_defaults(func=lambda g, a: g.relations.correct(a.id, event_time=a.event_time, revision=a.revision))
    ren = rel.add_parser("end", help="end a relation at a time with nothing replacing it, keeping its history")
    ren.add_argument("id", help="the relation id")
    ren.add_argument("--at", type=_time("at"), help=f"when it stopped being true (default: now; {_ISO})")
    _add_evidence(ren, "add ")
    ren.set_defaults(func=lambda g, a: g.relations.end(a.id, at=a.at, evidence=_evidence(a.evidence)))
    rce = rel.add_parser("certify", help="mark a current relation as verified, so nothing retires it automatically")
    rce.add_argument("id", help="the relation id")
    rce.add_argument("--by", required=True, help="who verified it")
    rce.add_argument("--note", help="why, kept with the certification")
    rce.set_defaults(func=lambda g, a: g.relations.certify(a.id, by=a.by, note=a.note))
    _id_command(
        rel,
        "relations",
        "uncertify",
        help="remove a relation's certification; under supersede this retires it when newer facts fill its max_count",
    )
    _id_command(
        rel, "relations", "delete", help="delete a relation, its versions, and decision traces that use it as a step"
    )
    _bulk_commands(rel, "relations")

    pref = sub.add_parser(
        "preference", help="create, get, list, versions, update, or delete preferences"
    ).add_subparsers(dest="action", required=True)
    pc = pref.add_parser("create", help="create a preference; fail if its id exists; retires its opposite stance")
    pc.add_argument("subject", help="subject entity id")
    pc.add_argument("key", help="what the preference is for, such as database")
    pc.add_argument("value", help="value entity id (an existing entity, e.g. tool:hydradb)")
    pc.add_argument("--id", help="the id to store it under (default: derived from SUBJECT, --stance, KEY, and VALUE)")
    pc.add_argument(
        "--stance",
        choices=get_args(Stance),
        default="preference",
        help="preference, or disinterest to record a dislike (default preference)",
    )
    pc.add_argument("--about", help="entity id the preference is about")
    pc.add_argument("--strength", type=float, help="how strong the preference is, from 0 to 1")
    pc.add_argument("--prop", action="append", metavar="KEY=VALUE", help=f"property (repeatable){_JSON_VALUE}")
    pc.add_argument("--event-time", type=_time("event_time"), help=f"when the preference became true ({_ISO})")
    pc.set_defaults(
        func=lambda g, a: g.preferences.create(
            a.subject,
            a.key,
            a.value,
            id=a.id,
            stance=a.stance,
            about_entity=a.about,
            strength=a.strength,
            properties=_kv(a.prop, "--prop"),
            event_time=a.event_time,
        )
    )
    _id_command(pref, "preferences", "get", help="print the current version of a preference")
    pl = pref.add_parser("list", help="list current preferences, for one subject or all")
    pl.add_argument("subject", nargs="?", help="subject entity id (omit to list every subject)")
    pl.add_argument("--key", help="only preferences with this key")
    pl.add_argument("--stance", choices=get_args(Stance), help="only preferences with this stance")
    _add_list_paging(pl)
    pl.set_defaults(
        func=lambda g, a: g.preferences.list(a.subject, key=a.key, stance=a.stance, cursor=a.cursor, limit=a.limit)
    )
    pu = pref.add_parser("update", help="make a new version with a changed strength or properties")
    pu.add_argument("id", help="the preference id")
    pu.add_argument("--strength", type=float, help="the new strength, from 0 to 1")
    pu.add_argument("--prop", action="append", metavar="KEY=VALUE", help=f"set property (repeatable){_JSON_VALUE}")
    pu.add_argument("--remove-prop", action="append", metavar="KEY", help="remove a property (repeatable)")
    pu.add_argument("--event-time", type=_time("event_time"), help=f"when the new version became true ({_ISO})")
    pu.add_argument(
        "--clear",
        action="append",
        choices=PREFERENCE_CLEARABLE,
        metavar="FIELD",
        help=f"clear a field (repeatable): {', '.join(PREFERENCE_CLEARABLE)}",
    )
    pu.set_defaults(
        func=lambda g, a: g.preferences.update(
            a.id,
            **require_changes(
                present(
                    strength=a.strength,
                    properties=_kv(a.prop, "--prop"),
                    remove_properties=a.remove_prop,
                    event_time=a.event_time,
                    clear=a.clear,
                )
            ),
        )
    )
    _add_versions(pref, "preferences", "preference")
    _id_command(pref, "preferences", "delete", help="delete a preference and its versions")

    src = sub.add_parser("source", help="list, get, check, retire, or erase what one source wrote").add_subparsers(
        dest="action", required=True
    )
    sl = src.add_parser("list", help="list stored sources with their versions and counts of what each backs")
    _add_list_paging(sl)
    sl.set_defaults(func=lambda g, a: g.sources.list(cursor=a.cursor, limit=a.limit))
    sg = src.add_parser("get", help="print one source")
    sg.add_argument("id", help="the source id")
    sg.set_defaults(func=_get_source)
    sq = src.add_parser("check", help="list the evidence quotes that drifted from a source's current text")
    sq.add_argument("id", help="the source id")
    sq.add_argument("file", help="the source's current text, or - for stdin")
    sq.set_defaults(func=lambda g, a: g.sources.check_quotes(a.id, read_text(a.file)))
    sr = src.add_parser("retire", help="retire a source: what only it states stops counting, history is kept")
    sr.add_argument("id", help="the source id")
    sr.add_argument("--at", type=_time("at"), help=f"when the source stopped stating its facts (default now; {_ISO})")
    sr.set_defaults(func=lambda g, a: g.sources.retire(a.id, at=a.at))
    se = src.add_parser("erase", help="erase a source, its passages, and the facts only it wrote, for good")
    se.add_argument("id", help="the source id")
    se.add_argument("--yes", action="store_true", help="confirm the erase, which cannot be undone")
    se.add_argument("--dry-run", action="store_true", help="list what the erase would delete and write nothing")
    se.set_defaults(func=_erase_source)

    dec = sub.add_parser("decision", help="create, get, list, update, or delete decision traces").add_subparsers(
        dest="action", required=True
    )
    dc = dec.add_parser("create", help="create a decision trace; fail if its id exists")
    dc.add_argument("title", help="what was decided, in a few words")
    dc.add_argument("--step", action="append", help="relation id, in order (repeatable; default no steps)")
    dc.add_argument("--id", help="the id to store it under (default: derived from --actor and the title)")
    dc.add_argument("--actor", help="actor entity id")
    dc.add_argument("--summary", help="a short account of the decision")
    dc.add_argument("--rationale", help="why it was made")
    dc.add_argument("--outcome", help="outcome entity id")
    dc.add_argument("--alternative", action="append", help="alternative entity id (repeatable)")
    dc.add_argument("--status", choices=get_args(Status), default="completed", help="its status (default completed)")
    dc.add_argument("--event-time", type=_time("event_time"), help=f"when the decision was made ({_ISO})")
    dc.set_defaults(
        func=lambda g, a: g.decisions.create(
            a.title,
            steps=a.step or [],
            id=a.id,
            actor_entity=a.actor,
            summary=a.summary,
            rationale=a.rationale,
            outcome_entity=a.outcome,
            alternative_entities=a.alternative or (),
            status=a.status,
            event_time=a.event_time,
        )
    )
    _id_command(dec, "decisions", "get", help="print one decision trace")
    dl = dec.add_parser("list", help="list decision traces, filtered by actor or status")
    dl.add_argument("--actor", help="actor entity id")
    dl.add_argument("--status", choices=get_args(Status), help="only decisions with this status")
    _add_list_paging(dl)
    dl.set_defaults(
        func=lambda g, a: g.decisions.list(actor_entity=a.actor, status=a.status, cursor=a.cursor, limit=a.limit)
    )
    dupd = dec.add_parser("update", help="change a decision trace's fields or steps")
    dupd.add_argument("id", help="the decision id")
    dupd.add_argument("--title", help="the new title")
    dupd.add_argument("--summary", help="the new summary")
    dupd.add_argument("--rationale", help="the new rationale")
    dupd.add_argument("--status", choices=get_args(Status), help="the new status")
    dupd.add_argument("--step", action="append", help="replace steps (repeatable, ordered; --clear steps empties them)")
    dupd.add_argument("--actor", help="actor entity id")
    dupd.add_argument("--outcome", help="outcome entity id")
    dupd.add_argument("--alternative", action="append", help="replace alternative entity ids (repeatable)")
    dupd.add_argument("--event-time", type=_time("event_time"), help=f"when the decision was made ({_ISO})")
    dupd.add_argument(
        "--clear",
        action="append",
        choices=DECISION_CLEARABLE,
        metavar="FIELD",
        help=f"clear a field (repeatable): {', '.join(DECISION_CLEARABLE)}",
    )
    dupd.set_defaults(
        func=lambda g, a: g.decisions.update(
            a.id,
            **require_changes(
                present(
                    title=a.title,
                    summary=a.summary,
                    rationale=a.rationale,
                    status=a.status,
                    steps=a.step,
                    actor_entity=a.actor,
                    outcome_entity=a.outcome,
                    alternative_entities=a.alternative,
                    event_time=a.event_time,
                    clear=a.clear,
                )
            ),
        )
    )
    _id_command(dec, "decisions", "delete", help="delete a decision trace")

    _finish(parser)
    return parser


async def dispatch(graph, args: argparse.Namespace) -> int:
    """Run one parsed command against an open graph and print its JSON result.

    @param graph (SelfGraph | None): the open graph to run the command against.
    @param args (argparse.Namespace): the parsed command and its options.
    @return (int): the process exit code, 1 when a check's result reports that it did not pass.
    """
    started = time.monotonic()
    result = await args.func(graph, args)
    text = _shown(result, args, time.monotonic() - started)
    if text:
        print(text, flush=True)
    if isinstance(result, _Text) and result.sources:
        _note(args, f"Sources:\n{result.sources}")
    passed = getattr(args, "passed", None)
    return 1 if passed is not None and not passed(result) else 0


def _shown(result: object, args: argparse.Namespace, seconds: float) -> str:
    """The text a command prints: its JSON, or in text mode its summary, falling back to JSON when it has none."""
    if isinstance(result, _Text):
        return result
    if getattr(args, "output", "json") != "text":
        return dumps(result)
    verbose, quiet = args.verbose or 0, bool(args.quiet)
    text = summary(to_jsonable(result), verbose=verbose, quiet=quiet, color=args.color)
    text = dumps(result) if text is None else text
    return f"{text}\ntook {seconds:.2f}s" if verbose and not quiet else text


class _StderrHandler(logging.Handler):
    def __init__(self, level: int) -> None:
        """A handler that prints library diagnostics, with a warning code's hint the first time the code appears, and
        holds back the warnings the library logs per file while a sync runs, since the sync prints them once.

        @param level (int): the lowest level to print.
        """
        super().__init__(level)
        self._hinted: set[str] = set()

    def emit(self, record: logging.LogRecord) -> None:
        """Print a library diagnostic to the current stderr.

        @param record (logging.LogRecord): the record.
        @return (None): nothing.
        """
        message = record.getMessage()
        code = message.partition(": ")[0]
        if code in _LOGGED_WARNINGS and _HOLD_LOGGED.get():
            return
        hint = "" if code in self._hinted or code not in WARNING_HINTS else f"\nhint: {WARNING_HINTS[code]}"
        self._hinted.add(code)
        print(f"selfgraph: {surface_hint(message)}{hint}", file=sys.stderr, flush=True)


def _subparsers(parser: argparse.ArgumentParser) -> argparse._SubParsersAction | None:
    """The action that holds a parser's subcommands.

    @param parser (argparse.ArgumentParser): the parser.
    @return (argparse._SubParsersAction | None): the action, or None when the parser has no subcommands.
    """
    return next((a for a in parser._actions if isinstance(a, argparse._SubParsersAction)), None)


def _subcommand(
    parser: argparse.ArgumentParser, args: argparse.Namespace | None
) -> tuple[argparse.ArgumentParser, list[str]]:
    """Find the deepest subcommand parsed, and the words that name it, such as ["selfgraph", "relation", "certify"].

    @param parser (argparse.ArgumentParser): the CLI parser.
    @param args (argparse.Namespace | None): the parsed command, or None when parsing itself failed.
    @return (tuple[argparse.ArgumentParser, list[str]]): the subcommand's parser and its words.
    """
    words = ["selfgraph"]
    while sub := _subparsers(parser):
        name = getattr(args, sub.dest, None) if args is not None else None
        if name is None:
            break
        words.append(name)
        parser = sub.choices[name]
    return parser, words


def _command_path(parser: argparse.ArgumentParser, args: argparse.Namespace | None) -> str:
    """Name the subcommand that ran, such as "selfgraph relation certify".

    @param parser (argparse.ArgumentParser): the CLI parser.
    @param args (argparse.Namespace | None): the parsed command, or None when parsing itself failed.
    @return (str): the command.
    """
    return " ".join(_subcommand(parser, args)[1])


def error_text(exc: SelfGraphError, command: str, color: bool = False) -> str:
    """Format an error for stderr: the code and message, the command, the field at fault, the hint, and both links.

    @param exc (SelfGraphError): the error.
    @param command (str): the command that failed, such as "selfgraph relation certify".
    @param color (bool): color the first line.
    @return (str): the lines.
    """
    lines = [f"{paint(f'error[{exc.code}]', 'error', color)}: {surface_hint(str(exc)).rstrip()}", f"command: {command}"]
    if exc.field is not None:
        lines.append(f"field: {exc.field}")
    lines += [f"hint: {exc.hint}", f"docs: {exc.docs}", f"agent guide: {exc.agent_guide}"]
    return "\n".join(lines)


def _planned(args: argparse.Namespace, given: dict[str, str], settings: GraphSettings) -> list[Change]:
    """Plan the MCP server's files for each agent and check that the server can start, writing nothing.

    @param args (argparse.Namespace): the parsed install or analyze command.
    @param given (dict[str, str]): the settings given as flags that the store does not ignore.
    @param settings (GraphSettings): the effective settings, including inherited environment variables.
    @return (list[Change]): the planned changes.
    """
    check = getattr(args, "check", False)
    url = getattr(args, "url", None)
    unset = getattr(args, "unset", [])
    if url is not None and (given or unset):
        flag = next(iter(given), "unset").replace("_", "-")
        raise ValidationError(
            f"--url connects to a running server, which reads its own settings; drop --{flag}", field="url"
        )
    command, server_args = server_command()
    changes = plan_install(
        args.agents,
        user=args.user,
        remove=args.remove,
        command=command,
        args=server_args,
        settings={}
        if url
        else {
            **{key: value for key, value in _env_store(given, settings).items() if key not in unset},
            **{key: value for key, value in given.items() if key not in ("tools", "read_only")},
        },
        cwd=Path.cwd(),
        home=Path.home(),
        tools=settings.tools if getattr(args, "tools", None) is not None else None,
        read_only=getattr(args, "read_only", None) is True,
        force=args.force,
        session_hook=getattr(args, "session_hook", False),
        check=check,
        url=url,
        unset=unset,
    )
    skipped = args.remove or check or url
    missing = None if skipped else missing_server_packages([c.store for c in changes if c.store])
    if not missing and not skipped and getattr(args, "session_hook", False):
        missing = missing_code_grammar()
    if missing:
        raise ValidationError(missing, code="missing_package")
    for c in changes if os.path.isabs(command) and not check else ():
        if c.store is not None and c.changed and not c.private:
            print(
                f"note: {c.shown!r} starts the server by its absolute path, so it works only on this machine; each "
                "teammate runs selfgraph install",
                file=sys.stderr,
            )
    return changes


def _install(args: argparse.Namespace, given: dict[str, str], settings: GraphSettings) -> int:
    """Add or remove the MCP server in each agent's config and print one line per file.

    @param args (argparse.Namespace): the parsed install command.
    @param given (dict[str, str]): the settings given as flags that the store does not ignore.
    @param settings (GraphSettings): the effective settings, including inherited environment variables.
    @return (int): the process exit code.
    """
    if args.check and (args.dry_run or args.remove):
        raise ValidationError("--check cannot be combined with --dry-run or --remove", field="check")
    changes = _planned(args, given, settings)
    if args.check:
        states = change_states(changes)
        lines = [f"{c.agent}: {state} {c.shown}" for c, state, _ in states]
        lines += dict.fromkeys(f"next: {fix}" for *_, fix in states if fix)
        print("\n".join(lines), flush=True)
        return 1 if any(fix for *_, fix in states) else 0
    if not args.remove and not args.dry_run:
        inherited = {k: v for k in _INHERITED_KEYS if (v := os.environ.get(f"SELFGRAPH_{k.upper()}")) is not None}
        for server, cwd in dict.fromkeys(
            (tuple(sorted(c.settings.items())), c.cwd) for c in changes if c.settings is not None
        ):
            check_server_store(server_settings({**inherited, **dict(server)}), cwd)
    _apply(args, changes, settings)
    left = hooked() if args.remove else ()
    if left:
        print(
            f"warning: {', '.join(left)} still run code index in the background; "
            "remove them with selfgraph code hook install --remove",
            file=sys.stderr,
        )
    if args.remove or args.dry_run:
        return 0
    shared = any(entry.get("namespace", "default") == "default" for entry, _ in installed_settings(changes))
    if shared and hook_shares_default():
        _note(args, SHARED_NAMESPACE)
    return 0


def _apply(args: argparse.Namespace, changes: list[Change], settings: GraphSettings) -> None:
    """Write the planned files and print one line per file.

    @param args (argparse.Namespace): the parsed install or analyze command.
    @param changes (list[Change]): the planned changes.
    @param settings (GraphSettings): the effective settings.
    @return (None): nothing.
    """
    print("\n".join(apply_changes(changes, dry_run=args.dry_run)), flush=True)
    for note in memory_notes(changes):
        print(f"note: {note}", file=sys.stderr)
    remote = getattr(args, "url", None) or settings.auth_env
    if changes and not args.remove and settings.uri and store_kind(settings) == "hydradb" and not remote:
        from .stores._cypher import parse_auth

        auth = parse_auth(settings.auth)
        if auth is None or not auth[1].strip():
            print(f"warning: {HYDRADB_INSTALL_WARNING}", file=sys.stderr)


async def _build_first_graph(settings: GraphSettings, cwd: str | None) -> tuple[list[str], str | None, bool]:
    """Index the current folder's code, sync its docs folder when it has one, and find who calls its most called code.

    @param settings (GraphSettings): the store settings.
    @param cwd (str | None): the working folder the agent's entry sets, where its store opens.
    @return (tuple[list[str], str | None, bool]): the lines to print, the id queried or None when no call resolved,
        and whether every docs file synced.
    """
    with _entry_folder(cwd, store_kind(settings)):
        graph = build_graph(settings)
    try:
        totals = _inserted(await graph.code.index(["."], remove_missing=False)).totals
        count = sum(n for status, n in totals.files.items() if status != "removed")
        lines = [f"code: {count} files, {totals.entities} entities, {totals.relations} relations"]
        synced = True
        docs = Path("docs")
        if docs.is_dir():
            scan = scan_folder(docs, [sync_glob(pattern) for pattern in SYNC_GLOBS])
            options = build_parser().parse_args(["sync", "docs"])
            result = await _sync_files(graph, options, docs, scan, scan.found.keys())
            synced = all(source.status != "failed" for source in result.sources)
            lines.append(f"docs: {len(result.sources)} files")
        calls = await graph.relations.list(type="CALLS", limit=MAX_PAGE_LIMIT)
        counts = Counter(r.to_entity for r in calls.items if r.to_entity != r.from_entity)
        if not counts:
            return lines, None, synced
        top = min(counts, key=lambda id: (-counts[id], id))
        impact = await graph.code.impact(top, max_depth=1, limit=5)
        lines.append(f"what calls {impact.start.name}:")
        lines += [f"  {hit.entity.name} ({hit.entity.id})" for hit in impact.reached]
        return lines, top, synced
    finally:
        await graph.close()


_ANALYZE_KEYS = (
    *_ARG_SETTINGS,
    "auth",
    "auth_env",
    "start_local",
    "schema",
    "schema_mode",
    "redact",
    "sqlite_busy_timeout",
    "kuzu_busy_timeout",
    "telemetry",
    "telemetry_url",
)


def _opened(settings: GraphSettings, cwd: str | None) -> tuple[GraphSettings, tuple[str | None, ...]]:
    """Resolve an agent entry's store file in the folder its server starts in.

    @param settings (GraphSettings): the settings the entry's server starts with.
    @param cwd (str | None): the working folder the entry sets.
    @return (tuple[GraphSettings, tuple[str | None, ...]]): the settings to open, and what names their graph, equal
        for entries that open the same one.
    """
    kind, uri = store_kind(settings), settings.uri
    embedded = kind in _FILE_STORES
    if embedded and uri == ":memory:":
        raise ValidationError(
            "analyze cannot build an in-memory graph, which is gone when the command ends; pass a file path as --uri",
            field="uri",
        )
    with _entry_folder(cwd, kind):
        if embedded and uri and not split_scheme(uri)[0]:
            uri = os.path.abspath(os.path.expanduser(uri))
        where = uri or _default_store_path(kind)
    names = (settings.database, settings.tenant, settings.sub_tenant, settings.namespace or "default")
    return dataclasses.replace(settings, uri=uri), (kind, where, *names)


def _analyze(args: argparse.Namespace, given: dict[str, str], settings: GraphSettings) -> int:
    """Build a first graph of the current folder in the store the agents' MCP server opens, then set the agents up.

    @param args (argparse.Namespace): the parsed analyze command.
    @param given (dict[str, str]): the settings given as flags that the store does not ignore.
    @param settings (GraphSettings): the effective settings, including inherited environment variables.
    @return (int): the process exit code, 1 when a docs file failed to sync.
    """
    changes = _planned(args, given, settings)
    entries = installed_settings(changes)
    servers = [
        _opened(
            GraphSettings(
                read_only=settings.read_only,
                **{key: entry.get(key) or getattr(settings, key) for key in _ANALYZE_KEYS},
            ),
            cwd,
        )
        for entry, cwd in entries
    ]
    if len({graph for _, graph in servers}) > 1:
        raise ValidationError(
            "the agents' selfgraph entries open different stores or namespaces; name one agent, or pass --store, "
            "--uri, and --namespace",
            field="agents",
        )
    entry, cwd = entries[0]
    lines, top, synced = asyncio.run(_build_first_graph(servers[0][0], cwd))
    _apply(args, changes, settings)
    print("\n".join(lines))
    flags = [
        part
        for key in _ARG_SETTINGS
        if (value := entry.get(key)) and _secret({key: value}) is None
        for part in (f"--{key.replace('_', '-')}", value)
    ]
    query = ["code", "impact", top, "--depth", "1"] if top else ["namespaces"]
    folder = f"cd {shlex.quote(os.path.expanduser(cwd))} && " if cwd else ""
    print(f"next: {folder}{shlex.join(['selfgraph', *flags, *query])}", flush=True)
    return 0 if synced else 1


_CHECKED_STORES = ("sqlite", "kuzu")
_UNCHECKED = ("migrate", "doctor")


def _env_store(given: Mapping[str, str], settings: GraphSettings) -> dict[str, str]:
    """The store settings set as SELFGRAPH_* variables and not as flags, which install writes as it writes flags.

    @param given (Mapping[str, str]): the settings given as flags that the store does not ignore.
    @param settings (GraphSettings): the effective settings, with the ignored ones unset.
    @return (dict[str, str]): each store, uri, database, or namespace setting the environment sets, as typed; one
        that holds a credential is left for the environment to supply.
    """
    return {
        key: value
        for key in _ARG_SETTINGS
        if key not in given
        and getattr(settings, key) is not None
        and (value := os.environ.get(f"SELFGRAPH_{key.upper()}"))
        and _secret({key: value}) is None
    }


_INHERITED_KEYS = ("store", "uri", "database", "tenant", "sub_tenant", "read_only")


def server_settings(entry: Mapping[str, str]) -> GraphSettings:
    """The store settings an installed server starts with: no credential and no LLM.

    @param entry (Mapping[str, str]): the entry's settings, from its env and args, over the store settings the server
        inherits from the shell through the agent. SELFGRAPH_AUTH is never inherited here, so no credential is sent.
    @return (GraphSettings): the store, uri, database, namespace, and read_only settings, with every other one unset.
    """
    namespace = entry.get("namespace")
    return GraphSettings(
        store=entry.get("store"),
        uri=entry.get("uri"),
        database=entry.get("database"),
        tenant=entry.get("tenant"),
        sub_tenant=entry.get("sub_tenant"),
        namespace="default" if namespace is None else namespace,
        read_only=entry.get("read_only"),
    )


@contextlib.contextmanager
def _entry_folder(cwd: str | Path | None, kind: str) -> Iterator[None]:
    """Run a block in the working folder an agent's entry sets, where its server resolves its store.

    @param cwd (str | Path | None): the folder, or None to stay in this one.
    @param kind (str): the store kind an error names.
    @return (Iterator[None]): the block's scope; raises StoreError when the folder does not open.
    """
    here = os.getcwd()
    if cwd is not None:
        try:
            os.chdir(os.path.expanduser(str(cwd)))
        except OSError as exc:
            raise StoreError(
                f"nothing was installed: the MCP server cannot open its {kind} store: its cwd {cwd!r} is not a folder",
                code="store_unreachable",
                field="cwd",
            ) from exc
    try:
        yield
    finally:
        os.chdir(here)


def check_server_store(settings: GraphSettings, cwd: str | Path | None = None) -> None:
    """Open the embedded store an installed MCP server will use and read it once, so install fails before writing.

    Only SQLite and Kuzu files are opened: they need no credential, and a server store may start later, so a server
    store's settings are only validated. An existing file opens read-only, so the check never changes it; a missing one
    is created, as the server would. A setting with a ${VAR} reference, which the agent expands at launch, a URI with
    no store named, or a server URI or database the entry leaves to the agent's environment, skips the check. With no
    store and no URI the server opens this project's local HydraDB node, which is not opened here either, unless an
    older SQLite or Kuzu file not yet migrated holds the graph: that file is checked as the server opens or refuses it.

    @param settings (GraphSettings): the store settings the server entry resolves to.
    @param cwd (str | Path | None): the working folder the entry sets, against which the server resolves its store.
    @return (None): nothing; raises StoreError with the cause's code when the store does not open or cannot be read. A
        store another process holds, such as the server install set up before, passes.
    """
    kind = store_kind(settings)
    values = (
        settings.store,
        settings.uri,
        settings.database,
        settings.tenant,
        settings.sub_tenant,
        settings.namespace,
        settings.read_only,
    )
    server = kind in STORES and kind not in _CHECKED_STORES
    default = settings.store is None and settings.uri is None
    omitted = (settings.store is None and settings.uri is not None) or (
        server and not default and (settings.uri is None or (kind == "postgres" and settings.database is None))
    )
    if omitted or any("${" in str(v) for v in values if v is not None):
        return
    head = f"nothing was installed: the MCP server cannot open its {kind} store"
    try:
        settings = check_settings(settings)
    except SelfGraphError as exc:
        raise StoreError(f"{head}: {exc}", code=exc.code, field=exc.field) from exc
    if server and not default:
        return
    with _entry_folder(cwd, kind):
        try:
            if default:
                legacy = _legacy_file(settings)
                if legacy is None:
                    return
                kind = legacy
                head = f"nothing was installed: the MCP server cannot open its {kind} store"
            path = os.path.expanduser(settings.uri or _default_store_path(kind))
            if path != ":memory:" and os.path.exists(path) and (os.path.isdir(path) or os.path.getsize(path) > 0):
                settings = dataclasses.replace(settings, read_only=True)
            asyncio.run(_open_and_read(settings))
        except SelfGraphError as exc:
            if exc.code == "store_locked":
                return
            raise StoreError(f"{head}: {exc}", code=exc.code, field=exc.field) from exc


async def _open_and_read(settings: GraphSettings) -> None:
    """Open the graph the settings describe, read its namespaces once as readiness does, and close it.

    @param settings (GraphSettings): the server's store settings.
    @return (None): nothing; a store error propagates with its code.
    """
    graph = build_graph(settings)
    try:
        await graph.namespaces()
    finally:
        await graph.close()


def _warn_missing_store_packages(changes: list[Change]) -> None:
    """Print one warning for each store package that an installed entry needs and the server Python does not have.

    @param changes (list[Change]): the planned changes, each with the store its entry resolves to.
    @return (None): nothing.
    """
    for missing in dict.fromkeys(missing_store_package(c.store) for c in changes if c.store):
        if missing:
            print(f"warning: {missing}", file=sys.stderr)


def _enable_llm(args: argparse.Namespace, settings: dict[str, str]) -> int:
    """Enable extraction. @param args (Namespace): flags. @param settings (dict): overrides. @return (int): status."""
    provider, separator, model = args.model.partition("/")
    if not provider or not separator or not model:
        raise ValidationError("model must be provider/model", field="model")
    if args.api_key_env is not None and not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", args.api_key_env):
        raise ValidationError("api_key_env must be an environment variable name", field="api_key_env")
    settings = {**settings, "llm_provider": provider, "llm_model": model}
    if args.api_key_env is not None:
        settings["llm_api_key_env"] = args.api_key_env
    _build_llm(settings_from_env(**settings))
    command, server_args = server_command()
    changes = plan_install(
        args.agents,
        user=args.user,
        remove=False,
        command=command,
        args=server_args,
        settings=settings,
        cwd=Path.cwd(),
        home=Path.home(),
        existing_only=True,
    )
    if not changes:
        raise ValidationError("no existing selfgraph entry; run selfgraph install AGENT first", field="agents")
    if not args.dry_run:
        install_llm()
    print("\n".join(apply_changes(changes, dry_run=args.dry_run, diffs=True)), flush=True)
    _warn_missing_store_packages(changes)
    return 0


def _code_hook(args: argparse.Namespace, given: dict[str, str], settings: GraphSettings) -> int:
    """Add, remove, or show the git hooks that index code on commit, merge, and checkout, one line per hook.

    @param args (argparse.Namespace): the parsed code hook install or status command.
    @param given (dict[str, str]): the settings given as flags that the store does not ignore.
    @param settings (GraphSettings): the effective settings, with the ignored ones unset.
    @return (int): the process exit code.
    """
    if args.hook_action == "status":
        print("\n".join(hook_status()), flush=True)
        return 0
    command, server_args = server_command(bare=False)
    changes = plan_hooks(
        args.directories,
        remove=args.remove,
        command=[command, *server_args[:-1]],
        settings={**_env_store(given, settings), **given},
        commits=args.commits,
    )
    lines = apply_hooks(changes, args.remove)
    if lines:
        print("\n".join(lines), flush=True)
    if not args.remove and settings.namespace == "default":
        _note(args, SHARED_NAMESPACE)
    return 0


@contextlib.contextmanager
def _diagnostics(args: argparse.Namespace) -> Iterator[None]:
    """Show the library's warnings and progress (such as 'extracting chunk 3/12') on stderr while the block runs.

    @param args (argparse.Namespace): the parsed command; -q shows only errors and -vv adds debug messages, and
        without either SELFGRAPH_LOG_LEVEL sets the level.
    @return (Iterator[None]): the context.
    """
    level = os.environ.get("SELFGRAPH_LOG_LEVEL")
    with naming_variable({"log_level": level}):
        given = log_level(level) or logging.INFO
    shown = logging.ERROR if args.quiet else logging.DEBUG if (args.verbose or 0) > 1 else given
    logger = logging.getLogger("selfgraph")
    handler, level = _StderrHandler(shown), logger.level
    logger.addHandler(handler)
    logger.setLevel(shown)
    try:
        yield
    finally:
        logger.removeHandler(handler)
        logger.setLevel(level)


async def _run_with_diagnostics(args: argparse.Namespace, settings: GraphSettings) -> int:
    """Run a command showing the library's warnings and progress on stderr.

    @param args (argparse.Namespace): the parsed command.
    @param settings (GraphSettings): the resolved settings.
    @return (int): the process exit code.
    """
    with _diagnostics(args):
        if (
            args.command in (*_UNCHECKED, "version", "completion", "check-citations")
            or args.func in (_schema_from_tables, _schema_codegen)
            or (args.func is _readiness and absent_store(settings) is not None)
        ):
            return await dispatch(None, args)
        graph = build_graph(settings)
        try:
            return await dispatch(graph, args)
        finally:
            await graph.close()


def _utf8_stdio() -> None:
    """Make stdout and stderr write UTF-8 whatever the locale or `PYTHONIOENCODING` chose.

    Windows opens a piped stream with the ANSI code page, so a name outside it made `print` raise after the command had
    already committed, and one inside it came out as bytes that are not UTF-8. Each stream keeps its error handler, so
    stderr still escapes a message it cannot encode with `backslashreplace` rather than losing it. A stream that is
    closed at start (`2>&-`) is None, so it writes to the null device instead.
    """
    if sys.stdout is None:
        sys.stdout = open(os.devnull, "w", encoding="utf-8")  # noqa: SIM115
    else:
        sys.stdout.reconfigure(encoding="utf-8", errors=sys.stdout.errors)
    if sys.stderr is None:
        sys.stderr = open(os.devnull, "w", encoding="utf-8", errors="backslashreplace")  # noqa: SIM115
    else:
        sys.stderr.reconfigure(encoding="utf-8", errors="backslashreplace")


def _color_flag(argv: list[str]) -> str | None:
    """The last valid --color value before any "--", for an error raised while the command line is parsed."""
    found = None
    for arg, after in zip(argv, [*argv[1:], None][: len(argv)], strict=True):
        if arg == "--":
            break
        value = arg.removeprefix("--color=") if arg.startswith("--color=") else after if arg == "--color" else None
        found = value if value in COLORS else found
    return found


def _typed(parser: argparse.ArgumentParser, command: str, argv: list[str]) -> str:
    """Name a command with the words typed, so a failed insert is not reported as upsert, the name its parser has.

    @param parser (argparse.ArgumentParser): the CLI parser.
    @param command (str): the command as its parsers name it, such as "selfgraph upsert text".
    @param argv (list[str]): the arguments.
    @return (str): the command as typed, such as "selfgraph insert text".
    """
    words, at = ["selfgraph"], 0
    for word in command.split()[1:]:
        sub = _subparsers(parser)
        if sub is None or word not in sub.choices:
            return command
        valued = {name for a in parser._actions if a.nargs is None for name in a.option_strings}
        parser = sub.choices[word]
        found = next(
            (
                i
                for i in range(at, len(argv))
                if sub.choices.get(argv[i]) is parser and (not i or argv[i - 1] not in valued)
            ),
            None,
        )
        words.append(word if found is None else argv[found])
        at = at if found is None else found + 1
    return " ".join(words)


class _OutputError(OSError):
    pass


class _Output:
    def __init__(self, stream: TextIO) -> None:
        """Wrap stdout so that a write it refuses, such as on a full disk, is told apart from any other OSError.

        @param stream (TextIO): the real stdout, which every other attribute comes from.
        """
        self._stream = stream

    def __getattr__(self, name: str) -> Any:
        return getattr(self._stream, name)

    def _wrote(self, call: Callable[..., Any], *args: object) -> Any:
        try:
            return call(*args)
        except BrokenPipeError:
            raise
        except OSError as exc:
            raise _OutputError(exc.errno, exc.strerror) from exc

    def write(self, text: str) -> int:
        return self._wrote(self._stream.write, text)

    def flush(self) -> None:
        self._wrote(self._stream.flush)


def _mute_stdout() -> None:
    """Point stdout at the null device, so the output it still buffers does not fail again at exit."""
    null = os.open(os.devnull, os.O_WRONLY)
    try:
        os.dup2(null, sys.stdout.fileno())
    finally:
        os.close(null)


def main(argv: list[str] | None = None) -> int:
    """Run the CLI, ending with one line and exit code 1 when stdout refuses the output, or with 141 on a closed pipe.

    @param argv (list[str] | None): the arguments, or None for the process's own.
    @return (int): the exit code.
    """
    _utf8_stdio()
    stdout = sys.stdout
    sys.stdout = cast(TextIO, _Output(stdout))
    try:
        try:
            return _main(argv)
        finally:
            sys.stdout.flush()
    except BrokenPipeError:
        _mute_stdout()
        return 141
    except _OutputError as exc:
        _mute_stdout()
        print(f"error: cannot write the output to stdout ({errno.errorcode.get(exc.errno or 0, exc)})", file=sys.stderr)
        return 1
    finally:
        sys.stdout = stdout


def _main(argv: list[str] | None = None) -> int:
    """Parse the arguments and run the command, printing a coded error on failure.

    @param argv (list[str] | None): the arguments, or None for the process's own.
    @return (int): the exit code.
    """
    set_entrypoint("cli")
    parser = build_parser()
    typed = sys.argv[1:] if argv is None else argv
    try:
        args = parser.parse_args(argv)
    except ValidationError as exc:
        failed = _FAILED_COMMAND[0]
        _FAILED_COMMAND[0] = None
        colored = color_on(_color_flag(typed), os.environ, sys.stderr.isatty())
        print(error_text(exc, _typed(parser, failed or _command_path(parser, None), typed), colored), file=sys.stderr)
        return 2
    if args.command in ("mcp", "studio"):
        return _run(parser, args)
    with span("selfgraph.cli", {"selfgraph.command": _command_path(parser, args)}) as note:
        code = _run(parser, args)
        note({"selfgraph.exit_code": code})
    return code


def _run(parser: argparse.ArgumentParser, args: argparse.Namespace) -> int:
    """Run a parsed command and report what failed on stderr.

    @param parser (argparse.ArgumentParser): the CLI parser.
    @param args (argparse.Namespace): the parsed command.
    @return (int): the process exit code.
    """
    colored = color_on(args.color, os.environ, sys.stderr.isatty())
    args.color = color_on(args.color, os.environ, sys.stdout.isatty())
    flags = {key: getattr(args, key, None) for key in SETTING_KEYS}
    settings = settings_from_env(**flags)
    args.settings, args.only_namespace = settings, flags["namespace"] or os.environ.get("SELFGRAPH_NAMESPACE")
    args.store = resolved_kind(settings)
    remote = args.command == "install" and args.url is not None
    ignored = ignored_settings(settings) if args.command not in ("version", "migrate") and not remote else []
    for key in ignored:
        if getattr(args, key, None) is not None:
            print(f"warning: --{key.replace('_', '-')} is ignored by store {args.store}", file=sys.stderr)
    misspelt = misspelt_env(settings.llm_api_key_env, auth_env=settings.auth_env)
    settings = dataclasses.replace(settings, **dict.fromkeys(ignored))
    try:
        if args.command == "drop-namespace" and misspelt:
            name, meant = misspelt[0]
            raise ValidationError(
                f"not dropping a namespace: {misspelt_env_text(name, meant)}",
                code="invalid_setting",
                field=meant[len("SELFGRAPH_") :].lower(),
            )
        flags_only = [(f"SELFGRAPH_{key.upper()}", f"--{key}") for key in ("host", "port", "transport")]
        flagged = [(name, flag) for name, flag in flags_only if args.command == "mcp" and name in os.environ]
        for name, meant in () if args.command == "doctor" else [*misspelt, *flagged]:
            print(f"warning: {misspelt_env_text(name, meant)}", file=sys.stderr)
        if args.command not in _UNCHECKED and not remote:
            settings = check_settings(settings)
        output = os.environ.get("SELFGRAPH_OUTPUT")
        if args.command == "diff" and (args.output or output) == "json":
            args.json = True
        with naming_variable({"output": args.output or output}):
            args.output = output_mode(args.output, output, sys.stdout.isatty())
        if args.command == "mcp":
            from .mcp.server import run_http, run_stdio

            level = "error" if args.quiet else "debug" if (args.verbose or 0) > 1 else None
            given = {"maintenance_every": args.maintenance_every, "maintenance_prune": args.maintenance_prune}
            schedule = {key: value for key, value in {**given, "level": level}.items() if value is not None}
            unused = [f"--{key}" for key in ("host", "port") if getattr(args, key) is not None]
            if args.transport != "http" and unused:
                verb = "is" if len(unused) == 1 else "are"
                print(f"warning: {' and '.join(unused)} {verb} ignored without --transport http", file=sys.stderr)
            if args.transport == "http":
                run_http(
                    settings,
                    host="127.0.0.1" if args.host is None else args.host,
                    port="8765" if args.port is None else args.port,
                    token=args.token,
                    token_file=args.token_file,
                    allowed_hosts=args.allowed_host,
                    access_log=args.access_log,
                    **schedule,
                )
            else:
                if sys.stdin.isatty():
                    print(_STDIO_NOTE, file=sys.stderr, flush=True)
                run_stdio(settings, **schedule)
            return 0
        if args.command == "studio":
            from .studio.server import run_studio

            run_studio(settings, port=args.port, open_browser=not args.no_open)
            return 0
        given: dict[str, str] = {
            key: ("1" if v else "0") if isinstance(v, bool) else v
            for key, v in flags.items()
            if v is not None and key not in ignored
        }
        if args.command in ("llm", "install", "analyze"):
            with _diagnostics(args):
                if args.command == "llm":
                    return _enable_llm(args, given)
                return (_analyze if args.command == "analyze" else _install)(args, given, settings)
        if args.command == "code" and args.action == "hook":
            return _code_hook(args, given, settings)
        return asyncio.run(_run_with_diagnostics(args, settings))
    except KeyboardInterrupt:
        return 130
    except (SelfGraphError, FileNotFoundError, RuntimeError) as exc:
        command = _command_path(parser, args)
        if isinstance(exc, SelfGraphError):
            print(error_text(exc, command, colored), file=sys.stderr)
            return 2 if _is_usage_error(exc) else 1
        if isinstance(exc, FileNotFoundError):
            masked = redact_uris(str(exc), settings.uri, settings.llm_base_url)
            print(f"error: {surface_hint(masked).rstrip()}", file=sys.stderr)
            return 2
        print(error_text(internal_error(exc, settings.uri, settings.llm_base_url), command, colored), file=sys.stderr)
        return 1


def _is_usage_error(exc: BaseException) -> bool:
    """Whether a failed command was given invalid input or settings, which exits with code 2.

    The code decides, not the class: `invalid_setting` is raised as both ValidationError and StoreError, and both must
    exit 2 so a script telling "fix your settings" from "the server failed" branches on the code.

    @param exc (BaseException): the error that ended the command.
    @return (bool): True when the command exits 2.
    """
    return isinstance(exc, SelfGraphError) and exc.code in _USAGE_CODES


if __name__ == "__main__":
    sys.exit(main())
