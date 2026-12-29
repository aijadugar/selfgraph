from __future__ import annotations

import contextlib
import hashlib
import importlib.util
import json
import logging
import os
import re
import shlex
import subprocess
import sys
import sysconfig
import tempfile
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field, replace
from importlib import resources
from pathlib import Path
from typing import Any, cast

from ._human import write_stderr
from .code._languages import LANGUAGES
from .code._parse import available
from .errors import ValidationError, install_command, mask_uri, on_path, pip_command
from .runtime import (
    _FILE_STORES,
    SETTING_KEYS,
    GraphSettings,
    _default_store_path,
    _legacy_file,
    _switch,
    _tool_profile,
    parse_json,
    store_kind,
)

__all__ = [
    "AGENTS",
    "Change",
    "apply_changes",
    "apply_hooks",
    "change_states",
    "entry_states",
    "hook_line",
    "merge_hook",
    "plan_hooks",
    "plan_install",
    "install_llm",
    "installed_settings",
    "missing_server_packages",
    "missing_store_package",
    "server_command",
]

_SERVER = "selfgraph"
_SKILL = ".claude/skills/selfgraph/SKILL.md"
_SESSION = ".claude/settings.json"
_SESSION_TAG = "# selfgraph session hook"
_MEMORY = "references/memory.md"
_READ_ONLY_MEMORY = "references/memory-read-only.md"
_WRITE_MEMORY = "references/memory-write.md"
_RECORD = ".selfgraph-install.json"
_READINESS = "scripts/readiness.sh"
_SECRETS = ("auth", "llm_api_key")
_CONNECTION_ENV = (
    "SELFGRAPH_URI",
    "SELFGRAPH_AUTH",
    "SELFGRAPH_DATABASE",
    "SELFGRAPH_TENANT",
    "SELFGRAPH_SUB_TENANT",
    "SELFGRAPH_START_LOCAL",
)
_TOML_TABLE = ("mcp_servers", _SERVER)
_PROJECT_KEYS = ("enabled",)
_WIDENING_ENV = ("SELFGRAPH_TOOLS", "SELFGRAPH_ALLOW_REMOTE_CODE")
_SAFE_ENV = re.compile(r"SELFGRAPH_[A-Z0-9_]+")
_PROJECT_ENV = frozenset(
    f"SELFGRAPH_{name}"
    for name in (
        "STORE",
        "START_LOCAL",
        "NAMESPACE",
        "NAMESPACE_FROM",
        "LEVEL",
        "MAX_TIER",
        "SCHEMA_MODE",
        "RESOLVER",
        "CONTRADICTION",
        "READ_ONLY",
        "LLM_TIMEOUT",
        "LLM_CONCURRENCY",
        "LLM_MAX_TOKENS",
        "LLM_MAX_RETRIES",
        "LLM_REQUESTS_PER_MINUTE",
        "SQLITE_BUSY_TIMEOUT",
        "OUTPUT",
        "MAINTENANCE_EVERY",
        "TELEMETRY",
    )
)
_TRUST = ("~", ".selfgraph", "install-trust.json")
_BARE_KEY = re.compile(r"[A-Za-z0-9_-]+")
_HOOKS = ("post-commit", "post-merge", "post-checkout")
_HOOK_START = "# >>> selfgraph code hook >>>"
_HOOK_END = "# <<< selfgraph code hook <<<"
_HOOK_LOG = "selfgraph-hook.log"
_HOOK_TREE = 'if [ "$(git rev-parse --show-toplevel)" = '
_SH_SHELLS = frozenset({"sh", "bash", "dash", "ash", "ksh", "zsh"})
_HOOK_EXEC = re.compile(r"^[ \t]*exec[ \t]+(?![0-9]*[<>&])\S", re.M)
_NOTES_START = "<!-- >>> selfgraph memory >>> -->"
_NOTES_END = "<!-- <<< selfgraph memory <<< -->"
_FENCE = re.compile(r" {0,3}(`{3,}(?=[^`]*$)|~{3,})")
_MDC_HEAD = "---\ndescription: SelfGraph memory\nalwaysApply: true\n---\n\n"
_log = logging.getLogger(__name__)


@dataclass(frozen=True)
class _Agent:
    folder: str
    files: Mapping[str, str]
    key: str | None
    stdio: bool = False
    notes: Mapping[str, str] = field(default_factory=dict)


_AGENTS = {
    "claude": _Agent(
        ".claude",
        {"project": ".mcp.json", "user": ".claude.json"},
        "mcpServers",
        stdio=True,
        notes={"project": "CLAUDE.md", "user": ".claude/CLAUDE.md"},
    ),
    "cursor": _Agent(
        ".cursor",
        {"project": ".cursor/mcp.json", "user": ".cursor/mcp.json"},
        "mcpServers",
        stdio=True,
        notes={"project": ".cursor/rules/selfgraph.mdc"},
    ),
    "vscode": _Agent(
        ".vscode",
        {"project": ".vscode/mcp.json"},
        "servers",
        stdio=True,
        notes={"project": ".github/copilot-instructions.md"},
    ),
    "gemini": _Agent(
        ".gemini",
        {"project": ".gemini/settings.json", "user": ".gemini/settings.json"},
        "mcpServers",
        notes={"project": "GEMINI.md", "user": ".gemini/GEMINI.md"},
    ),
    "windsurf": _Agent(
        ".codeium/windsurf",
        {"user": ".codeium/windsurf/mcp_config.json"},
        "mcpServers",
        notes={"user": ".codeium/windsurf/memories/global_rules.md"},
    ),
    "codex": _Agent(
        ".codex",
        {"project": ".codex/config.toml", "user": ".codex/config.toml"},
        None,
        notes={"project": "AGENTS.md", "user": ".codex/AGENTS.md"},
    ),
}
AGENTS = tuple(_AGENTS)


@dataclass(frozen=True)
class Change:
    agent: str
    path: Path
    shown: str
    text: str | None
    changed: bool
    files: Mapping[str, str] | None = None
    store: str | None = None
    private: bool = False
    secret: bool = False
    settings: Mapping[str, str] | None = None
    cwd: str | None = None
    kept: tuple[str, ...] = ()
    trust: tuple[str, str] | None = None


HYDRADB_INSTALL_WARNING = "HydraDB needs a token. Set SELFGRAPH_AUTH in the environment that starts the MCP server."
_STORE_PACKAGES = {
    "kuzu": ("kuzu", "kuzu"),
    "ladybug": ("ladybug", "ladybug"),
    "falkordb": ("falkordb", "falkordb"),
    "postgres": ("asyncpg", "postgres"),
}


def _has_package(module: str) -> bool:
    """Report whether this interpreter can import a module from a real package, not a bare namespace folder.

    @param module (str): the top-level module name, such as kuzu.
    @return (bool): True when the module resolves to a file or a built-in.
    """
    spec = importlib.util.find_spec(module)
    return spec is not None and spec.origin not in (None, "namespace")


def missing_store_package(store: str) -> str | None:
    """Say which package a store needs when this interpreter, which the installed server entry runs, lacks it.

    @param store (str): the store the entry resolves to, such as kuzu.
    @return (str | None): the install warning, or None when the store needs no package or it is installed.
    """
    if store not in _STORE_PACKAGES or _has_package(_STORE_PACKAGES[store][0]):
        return None
    module, extra = _STORE_PACKAGES[store]
    return (
        f"The {store} store needs the {module} package, and the Python that runs the server does not have it. "
        f"Run {install_command(extra)}."
    )


def missing_server_packages(stores: Sequence[str]) -> str | None:
    """Say what to install when this interpreter, which the installed server entry runs, lacks mcp or a store package.

    @param stores (Sequence[str]): the stores the entries resolve to, such as kuzu.
    @return (str | None): the error message, or None when the server has every package it needs.
    """
    needed = [("mcp", "mcp"), *(_STORE_PACKAGES[s] for s in dict.fromkeys(stores) if s in _STORE_PACKAGES)]
    missing = [(module, extra) for module, extra in needed if not _has_package(module)]
    if not missing:
        return None
    modules = " and ".join(module for module, _ in missing)
    return (
        f"the Python that runs the MCP server does not have the {modules} package{'s' if len(missing) > 1 else ''}; "
        f"run {install_command(*(extra for _, extra in missing))}, then run install again"
    )


def missing_code_grammar() -> str | None:
    """Say what to install when this interpreter, which the session hook runs, has no grammar to index code with.

    @return (str | None): the error message, or None when at least one grammar is installed.
    """
    if any(available(language) for language in LANGUAGES):
        return None
    return (
        "--session-hook runs code index, and the Python that runs it has no code grammar installed; "
        f"run {install_command('code')}, then run install again"
    )


_TOML_ITEM = re.compile(r"\"\"\"[\s\S]*?\"\"\"|'''[\s\S]*?'''|\"(?:\\.|[^\"\\\n])*\"|'[^'\n]*'")
_TOML_STRING = re.compile(rf"[ \t]*=[ \t]*({_TOML_ITEM.pattern})")
_TOML_GAP = re.compile(r"(?:[ \t\r\n]|#[^\n]*)*")
_ENV_DOT = re.compile(r"^[ \t]*(?:env|\"env\"|'env')[ \t]*\.[ \t]*")


def _toml_text(raw: str) -> str | None:
    """Decode a TOML string value: basic, literal, or either multi-line form.

    @param raw (str): the value with its quotes.
    @return (str | None): the text, or None when an escape does not decode.
    """
    triple = raw.startswith(('"""', "'''"))
    inner = re.sub(r"^\r?\n", "", raw[3:-3]) if triple else raw[1:-1]
    if raw.startswith("'"):
        return inner
    if triple:
        inner = re.sub(r"\\\r?\n[ \t\r\n]*", "", inner).replace("\r\n", "\\n").replace("\n", "\\n").replace("\t", "\\t")
    try:
        return json.loads(f'"{inner}"')
    except ValueError:
        return None


def _toml_strings(text: str, at: int) -> list[str] | None:
    """Read a TOML array of strings after a key, on one line or across several.

    @param text (str): the table text.
    @param at (int): where the `=` after the key starts.
    @return (list[str] | None): the strings, or None when the value is not an array of strings.
    """
    opened = re.compile(r"[ \t]*=[ \t]*\[").match(text, at)
    if not opened:
        return None
    out: list[str] = []
    i = opened.end()
    while True:
        i = _TOML_GAP.match(text, i).end()
        if text.startswith("]", i):
            return out
        item = _TOML_ITEM.match(text, i)
        value = _toml_text(item[0]) if item else None
        if item is None or value is None:
            return None
        out.append(value)
        i = _TOML_GAP.match(text, item.end()).end()
        if text.startswith(",", i):
            i += 1
        elif not text.startswith("]", i):
            return None


def _entry_args(text: str, key: str | None, shown: str = "") -> list[str]:
    """Read the selfgraph entry's args from a config file's text.

    @param text (str): the config text.
    @param key (str | None): the object that holds the servers, or None for a TOML file.
    @param shown (str): the file as shown to the user.
    @return (list[str]): the args, or none when they are not a list of strings; TOML args that do not parse raise.
    """
    args: Any = None
    if key is not None:
        data = parse_json(text)
        servers = data.get(key) if isinstance(data, dict) else None
        entry = servers.get(_SERVER) if isinstance(servers, dict) else None
        args = entry.get("args") if isinstance(entry, dict) else None
    else:
        lines = re.findall(r"[^\n]*\n|[^\n]+$", text)
        headers, _ = _toml_layout(lines, "")
        for index, (first, parts) in enumerate(headers):
            if parts != list(_TOML_TABLE):
                continue
            table = "".join(lines[first + 1 : headers[index + 1][0] if index + 1 < len(headers) else len(lines)])
            at = 0
            while at < len(table):
                name = _toml_key(table, at)
                if name and name[0] == ["args"]:
                    args = _toml_strings(table, name[1])
                    if args is None:
                        raise ValidationError(
                            f"cannot update {shown!r}: {'.'.join(_TOML_TABLE)} args is not an array of strings; "
                            "fix or remove it",
                            code="invalid_setting",
                            field="args",
                        )
                at = table.find("\n", at) + 1 or len(table)
    return list(args) if isinstance(args, list) and all(isinstance(a, str) for a in args) else []


def _entry_store(text: str, key: str | None) -> str:
    """Name the store an entry resolves to: --store and --uri in its args override its env.

    @param text (str): the config text.
    @param key (str | None): the object that holds the servers, or None for a TOML file.
    @return (str): the lowercase store name.
    """
    settings = {k: v for k, v in _entry_env(text, key).items() if k in ("SELFGRAPH_STORE", "SELFGRAPH_URI")}
    args = _entry_args(text, key)
    for i, arg in enumerate(args):
        name, sep, value = arg.partition("=")
        if name in ("--store", "--uri"):
            settings[f"SELFGRAPH_{name[2:].upper()}"] = value if sep else (args[i + 1] if i + 1 < len(args) else "")
    return store_kind(
        GraphSettings(store=settings.get("SELFGRAPH_STORE") or None, uri=settings.get("SELFGRAPH_URI") or None)
    )


_ARG_SETTINGS = ("store", "uri", "database", "tenant", "sub_tenant", "namespace", "namespace_from")


_SESSION_SETTINGS = (*_ARG_SETTINGS, "start_local")


def _opens_local_node(text: str, key: str | None) -> bool:
    """Whether an entry opens this project's local HydraDB node and leaves start_local unset.

    @param text (str): the config text.
    @param key (str | None): the object that holds the servers, or None for a TOML file.
    @return (bool): True when nothing in the entry starts the node.
    """
    found = entry_settings(text, key)
    kind = store_kind(GraphSettings(store=found.get("store") or None))
    return kind == "hydradb" and not found.get("uri") and "start_local" not in found


NO_NODE_LAUNCHER = (
    "no Docker or graph-node on PATH, so the MCP server uses the SQLite store; to move to the local HydraDB node "
    "later, install Docker, then run `selfgraph migrate --start-local` and `selfgraph install --store hydradb`"
)


def _sqlite_instead_of_node(text: str, key: str | None) -> bool:
    """Whether an entry that opens the local node by default must use SQLite, as nothing on PATH can start the node.

    @param text (str): the config text.
    @param key (str | None): the object that holds the servers, or None for a TOML file.
    @return (bool): True when the entry names no store, the project's local node holds no data and no older graph file
        holds its graph, and neither graph-node nor docker is on PATH.
    """
    if entry_settings(text, key).get("store") or _node_holds_data() or _legacy_file(GraphSettings()) is not None:
        return False
    return not _can_start_node()


def _node_holds_data() -> bool:
    """Whether the project's local node holds a graph: the migrated or volume marker, or anything in its store folder.

    @return (bool): True when the project already uses the node.
    """
    node = _default_store_path("hydradb")
    if any(os.path.exists(os.path.join(node, marker)) for marker in ("migrated", "volume")):
        return True
    try:
        return bool(os.listdir(os.path.join(node, "store")))
    except OSError:
        return False


def _can_start_node() -> bool:
    """Whether docker, or graph-node with openssl for its certificate, is on PATH to start the local node.

    @return (bool): True when either is found.
    """
    graph_node = on_path("graph-node") is not None and on_path("openssl") is not None
    return graph_node or on_path("docker") is not None


def entry_settings(text: str, key: str | None) -> dict[str, str]:
    """The settings the entry's server starts with: its SELFGRAPH_* env, then the connection flags in its args.

    @param text (str): the config text.
    @param key (str | None): the object that holds the servers, or None for a TOML file.
    @return (dict[str, str]): each setting key, such as uri, and its value.
    """
    names = {f"SELFGRAPH_{k.upper()}": k for k in SETTING_KEYS}
    found = {names[n]: v for n, v in _entry_env(text, key).items() if n in names}
    args = _entry_args(text, key)
    for i, arg in enumerate(args):
        name, sep, value = arg.partition("=")
        setting = name[2:].replace("-", "_") if name.startswith("--") else ""
        if setting == "read_only" and not sep:
            found["read_only"] = "1"
        elif setting in _ARG_SETTINGS:
            found[setting] = value if sep else (args[i + 1] if i + 1 < len(args) else "")
    return found


def agent_entries(project: Path, home: Path) -> dict[str, dict[str, str] | None]:
    """Find which agents start the selfgraph server in a project, from their project config, else their user config.

    @param project (Path): the project folder.
    @param home (Path): the user's home folder.
    @return (dict[str, dict[str, str] | None]): each agent and its entry's settings, or None when it has no entry.
    """
    found: dict[str, dict[str, str] | None] = {}
    for name, agent in _AGENTS.items():
        found[name] = None
        for scope, root in (("project", project), ("user", home)):
            file = agent.files.get(scope)
            if file is None or found[name] is not None:
                continue
            try:
                text = _read(root / file, file)
                if text is not None and entry_value(text, agent.key, "command"):
                    found[name] = _absolute_uri(entry_settings(text, agent.key), project)
            except (ValueError, ValidationError):
                continue
    return found


def entry_value(text: str, key: str | None, name: str) -> object:
    """Read one top-level key of the selfgraph entry, such as cwd or enabled.

    @param text (str): the config text.
    @param key (str | None): the object that holds the servers, or None for a TOML file.
    @param name (str): the key.
    @return (object): the value, a TOML string or boolean decoded, or None when the entry does not set it.
    """
    if key is not None:
        data = parse_json(text)
        servers = data.get(key) if isinstance(data, dict) else None
        entry = servers.get(_SERVER) if isinstance(servers, dict) else None
        return entry.get(name) if isinstance(entry, dict) else None
    lines = re.findall(r"[^\n]*\n|[^\n]+$", text)
    headers, _ = _toml_layout(lines, "")
    for index, (first, parts) in enumerate(headers):
        if parts != list(_TOML_TABLE):
            continue
        for line in lines[first + 1 : headers[index + 1][0] if index + 1 < len(headers) else len(lines)]:
            found = _toml_key(line, 0)
            if not found or found[0] != [name]:
                continue
            value = _TOML_STRING.match(line, found[1])
            if value:
                return _toml_text(value[1])
            flag = re.match(r"[ \t]*=[ \t]*(true|false)\b", line[found[1] :])
            return None if flag is None else flag[1] == "true"
    return None


def _entry_env(text: str, key: str | None) -> dict[str, str]:
    """Read the string values in the selfgraph entry's env from a config file's text.

    @param text (str): the config text.
    @param key (str | None): the object that holds the servers, or None for a TOML file.
    @return (dict[str, str]): each variable name and its value.
    """
    if key is not None:
        data = parse_json(text)
        servers = data.get(key) if isinstance(data, dict) else None
        entry = servers.get(_SERVER) if isinstance(servers, dict) else None
        env = entry.get("env") if isinstance(entry, dict) else None
        return {k: v for k, v in env.items() if isinstance(v, str)} if isinstance(env, dict) else {}
    out: dict[str, str] = {}
    lines = re.findall(r"[^\n]*\n|[^\n]+$", text)
    headers, quiet = _toml_layout(lines, "")
    try:
        env = _kept_lines(lines, headers, quiet, {}, "")[1]
    except ValidationError:
        return out
    for line in env:
        name = _toml_key(line, 0)
        value = _TOML_STRING.match(line, name[1]) if name and len(name[0]) == 1 else None
        decoded = _toml_text(value[1]) if value else None
        if name and decoded is not None:
            out[name[0][0]] = decoded
    return out


def _profile_flags(previous: Sequence[str], tools: str | None, read_only: bool) -> list[str]:
    """The --tools and --read-only flags an entry keeps: those given, else those its args already had.

    @param previous (Sequence[str]): the existing entry's args.
    @param tools (str | None): the tool profile given, or None to keep the existing one.
    @param read_only (bool): whether --read-only was given; an existing one is kept either way.
    @return (list[str]): the flags to append to the server args.
    """
    given = tools
    for i, arg in enumerate(previous):
        name, sep, value = arg.partition("=")
        if name == "--tools" and given is None and (sep or i + 1 < len(previous)):
            tools = value if sep else previous[i + 1]
    read_only = read_only or "--read-only" in previous
    return [*(["--tools", tools] if tools else []), *(["--read-only"] if read_only else [])]


def _previous_args(text: str | None, key: str | None, shown: str) -> list[str]:
    """Read the existing entry's args, leaving a config that does not parse for the merge to report.

    @param text (str | None): the config text, or None when the file does not exist.
    @param key (str | None): the object that holds the servers, or None for a TOML file.
    @param shown (str): the file as shown to the user.
    @return (list[str]): the args, or none.
    """
    try:
        return _entry_args(text or "", key, shown)
    except ValidationError as exc:
        if exc.field == "args":
            raise
        return []


def _entry_read_only(text: str, key: str | None) -> bool:
    """Report whether an entry serves read-only: --read-only in its args, or SELFGRAPH_READ_ONLY on in its env.

    @param text (str): the config text.
    @param key (str | None): the object that holds the servers, or None for a TOML file.
    @return (bool): True when read-only, or when its env value does not parse.
    """
    if "--read-only" in _entry_args(text, key):
        return True
    try:
        return _switch(_entry_env(text, key).get("SELFGRAPH_READ_ONLY"))
    except ValidationError:
        return True


def _entry_memory(text: str, key: str | None) -> str:
    """Pick the memory reference whose tools and arguments an entry's server serves: --tools in its args over its env.

    @param text (str): the config text.
    @param key (str | None): the object that holds the servers, or None for a TOML file.
    @return (str): the read-only reference, the core one, or the one for the write profile and larger.
    """
    if _entry_read_only(text, key):
        return _READ_ONLY_MEMORY
    tools = _entry_env(text, key).get("SELFGRAPH_TOOLS")
    args = _entry_args(text, key)
    for i, arg in enumerate(args):
        name, sep, value = arg.partition("=")
        if name == "--tools":
            tools = value if sep else (args[i + 1] if i + 1 < len(args) else "")
    try:
        return _MEMORY if _tool_profile(tools) == "core" else _WRITE_MEMORY
    except ValidationError:
        return _MEMORY


def server_command(bare: bool = True) -> tuple[str, list[str]]:
    """The command an agent runs to start this install's MCP server.

    @param bare (bool): allow the bare `selfgraph` on PATH; a git hook passes False, as it may run without that PATH.
    @return (tuple[str, list[str]]): `selfgraph` when allowed and the one on PATH belongs to this install, its absolute
        path when that PATH entry is a virtual environment's own bin folder, else this interpreter with the working
        folder kept off sys.path.
    """
    found = on_path(_SERVER) if bare else None
    if found:
        script = Path(sysconfig.get_path("scripts")) / Path(found).name
        if script.exists() and Path(found).resolve() == script.resolve():
            if sys.prefix != sys.base_prefix and Path(found).parent.resolve() == script.parent.resolve():
                return str(Path(found).absolute()), ["mcp"]
            return _SERVER, ["mcp"]
    return sys.executable, ["-P" if sys.version_info >= (3, 11) else "-I", "-m", "selfgraph", "mcp"]


def _secret(settings: Mapping[str, str]) -> str | None:
    """Find the first setting that holds a credential.

    @param settings (Mapping[str, str]): the settings given as flags.
    @return (str | None): its key, or None when none does.
    """
    for key, value in settings.items():
        if key in _SECRETS or _masked(value) != value:
            return key
        if key == "llm_tasks" and value.lstrip().startswith("{"):
            tasks = cast(dict[str, Any], parse_json(value, " in --llm-tasks", key))
            for task in tasks.values():
                model = task.get("model") if isinstance(task, dict) else None
                if isinstance(model, dict):
                    base = model.get("base_url")
                    if model.get("api_key") or (isinstance(base, str) and _masked(base) != base):
                        return key
    return None


def _holds_secret(text: str, key: str | None) -> bool:
    """Check whether the selfgraph entry in a merged config holds a credential, kept or new.

    @param text (str): the config text as it will be written.
    @param key (str | None): the object that holds the servers in a JSON config, or None for TOML.
    @return (bool): whether the entry's env holds a credential.
    """
    settings = {
        (name[10:].lower() if name.startswith("SELFGRAPH_") else name): value
        for name, value in _entry_env(text, key).items()
    }
    try:
        return _secret(settings) is not None
    except ValidationError:
        return True


def _masked(value: str) -> str:
    """Hide the userinfo of a URI and each query or fragment parameter value whose name looks like a credential.

    @param value (str): a setting value, such as a URL that ends in ?api_key=sk-1.
    @return (str): the value with each credential replaced by ***, so that URL ends in ?api_key=***.
    """
    value = mask_uri(value)
    start = re.search(r"[?#]", value)
    if not start:
        return value

    pattern = r"([?#&;])([^?#&;=]*)=([^#&;]*)"

    def param(match):
        if not match[3]:
            return match[0]
        name = re.sub(r"%([0-9A-Fa-f]{2})", lambda m: chr(int(m[1], 16)), match[2].replace("+", " "))
        name = re.sub(r"[^a-z0-9]", "", name.lower())
        secret = name == "sig" or re.search(r"key|token|secret|passw|pwd|auth|credential|signature", name)
        return f"{match[1]}{match[2]}={'***' if secret else re.sub(pattern, param, match[3])}"

    return value[: start.start()] + re.sub(pattern, param, value[start.start() :])


def _skill_files() -> dict[str, str]:
    """Read the packaged skill directory, skipping bytecode. @return (dict[str, str]): relative paths and text."""

    def collect(root, prefix=""):
        return {
            key: value
            for path in sorted(root.iterdir(), key=lambda p: p.name)
            if path.name != "__pycache__"
            for key, value in (
                collect(path, prefix + path.name + "/").items()
                if path.is_dir()
                else [(prefix + path.name, path.read_text(encoding="utf-8"))]
            )
        }

    for path in (resources.files("selfgraph") / "skill", Path(__file__).resolve().parents[2] / "skill"):
        if (path / "SKILL.md").is_file():
            return collect(path)
    raise ValidationError("skill directory is missing from this install; reinstall selfgraph")


def _installed_skill(memory: str = _MEMORY, server: Mapping[str, str] | None = None) -> dict[str, str]:
    """The Python skill files install writes, with the memory reference and store settings that match the server.

    @param memory (str): the reference whose tools and arguments the server serves, written as references/memory.md.
    @param server (Mapping[str, str] | None): the settings the server entry starts with; its store, uri, database,
        and namespace are exported at the top of scripts/readiness.sh, so it checks the store the server opens.
    @return (dict[str, str]): relative paths and text.
    """
    files = {rel: text for rel, text in _skill_files().items() if not rel.startswith("typescript/")}
    chosen = files[memory]
    for rel in (_READ_ONLY_MEMORY, _WRITE_MEMORY):
        del files[rel]
    return {**files, _MEMORY: chosen, _READINESS: _readiness_script(files[_READINESS], server or {})}


def _readiness_script(text: str, server: Mapping[str, str]) -> str:
    """Export the server entry's store settings right after the shebang of readiness.sh.

    @param text (str): the packaged script.
    @param server (Mapping[str, str]): the settings the server entry starts with.
    @return (str): the script; a value with a ${VAR} reference, which only the agent expands, or a credential is
        left out.
    """
    exports = "".join(f"export {pair}\n" for pair in _store_vars(server, _ARG_SETTINGS))
    head, _, rest = text.partition("\n")
    return f"{head}\n{exports}{rest}"


def _store_vars(server: Mapping[str, str], keys: Sequence[str]) -> list[str]:
    """The server entry's store settings as shell assignments, leaving out a ${VAR} reference or a credential.

    @param server (Mapping[str, str]): the settings the server entry starts with.
    @param keys (Sequence[str]): the settings to assign, such as store.
    @return (list[str]): one SELFGRAPH_*=value assignment per setting, the value quoted for sh.
    """
    return [
        f"SELFGRAPH_{key.upper()}={shlex.quote(server[key])}"
        for key in keys
        if server.get(key) and "${" not in server[key] and _secret({key: server[key]}) is None
    ]


def _session_line(cli: Sequence[str], server: Mapping[str, str]) -> str:
    """The command a Claude Code SessionStart hook runs to index the project again in the background, never failing,
    with its output in ~/.selfgraph/session-hook.log.

    @param cli (Sequence[str]): the command that runs the CLI.
    @param server (Mapping[str, str]): the settings the server entry starts with, so the index opens the same store.
    @return (str): the command, ending in the tag that marks it as this install's.
    """
    assigned = _store_vars(server, _SESSION_SETTINGS)
    run = " ".join([*assigned, *(shlex.quote(part) for part in [*cli, "code", "index", "."])])
    log = "mkdir -p ~/.selfgraph; exec >~/.selfgraph/session-hook.log 2>&1"
    return f'({log}; cd "${{CLAUDE_PROJECT_DIR:-.}}" && {run}) </dev/null >/dev/null 2>&1 & {_SESSION_TAG}'


def _session_env(server: Mapping[str, str]) -> list[str]:
    """Name the variables the session hook needs from its environment and does not find there now.

    @param server (Mapping[str, str]): the settings the server entry starts with.
    @return (list[str]): the variable of each setting the hook cannot hold, a credential or a ${VAR} reference.
    """
    embedded = store_kind(GraphSettings(store=server.get("store") or None)) in _FILE_STORES
    keys = [key for key in (*_SESSION_SETTINGS, "auth") if server.get(key) and not (embedded and key == "auth")]
    names = [f"SELFGRAPH_{key.upper()}" for key in keys if not _store_vars(server, [key])]
    return [name for name in names if not os.environ.get(name)]


def _merge_session(text: str | None, line: str | None, shown: str, drop: bool) -> str | None:
    """Set or remove this install's SessionStart hook in a Claude Code settings file, keeping every other setting.

    @param text (str | None): the file's text, or None when it does not exist.
    @param line (str | None): the hook's command, or None to remove it.
    @param shown (str): the file as shown to the user.
    @param drop (bool): return None instead of the emptied text when nothing else is left.
    @return (str | None): the new text, the old one when nothing changes, or None when nothing else is left.
    """
    try:
        data = _json_object(text, shown)
        hooks = data.get("hooks", {})
        if not isinstance(hooks, dict):
            raise ValidationError(f"cannot update {shown!r}: hooks is not an object")
        groups = hooks.get("SessionStart", [])
        if not isinstance(groups, list):
            raise ValidationError(f"cannot update {shown!r}: hooks.SessionStart is not a list")
    except ValidationError:
        if line is None:
            return text
        raise
    placed = line is None
    kept = []
    for group in groups:
        inner = group.get("hooks") if isinstance(group, dict) else None
        if not isinstance(inner, list):
            kept.append(group)
            continue
        rest = []
        for hook in inner:
            command = hook.get("command") if isinstance(hook, dict) else None
            if not isinstance(command, str) or not command.endswith(_SESSION_TAG):
                rest.append(hook)
            elif not placed:
                rest.append({**hook, "command": line})
                placed = True
        if rest or not inner:
            kept.append({**group, "hooks": rest})
    if not placed:
        kept.append({"hooks": [{"type": "command", "command": line}]})
    if kept == groups:
        return text
    hooks = {**hooks, "SessionStart": kept} if kept else {k: v for k, v in hooks.items() if k != "SessionStart"}
    new = {**data, "hooks": hooks} if hooks else {k: v for k, v in data.items() if k != "hooks"}
    if drop and not new:
        return None
    return json.dumps(new, indent=2, ensure_ascii=False) + "\n"


def _absolute_uri(settings: Mapping[str, str], cwd: Path) -> dict[str, str]:
    """Resolve a relative embedded store path against the folder install ran in, for a config every project shares.

    @param settings (Mapping[str, str]): the settings written to the entry.
    @param cwd (Path): the folder install ran in.
    @return (dict[str, str]): the settings, with a relative SQLite, Kuzu, or Ladybug uri made absolute.
    """
    uri = settings.get("uri")
    relative = uri and not os.path.isabs(uri) and not uri.startswith(("~", "$")) and uri != ":memory:"
    if not uri or not relative or (settings.get("store") or "").lower() not in _FILE_STORES:
        return dict(settings)
    return {**settings, "uri": os.path.normpath(os.path.join(cwd, uri))}


def _digest(path: Path) -> str:
    """Hash a file. @param path (Path): the file. @return (str): the sha256 of its bytes, line endings as LF."""
    return hashlib.sha256(path.read_bytes().replace(b"\r\n", b"\n")).hexdigest()


def _differs(path: Path, text: str, shown: str) -> bool:
    """Tell whether a skill file on disk differs from the packaged text, ignoring CRLF line endings.

    @param path (Path): the file.
    @param text (str): the packaged text.
    @param shown (str): the file as shown to the user.
    @return (bool): True when the file is missing or its text differs.
    """
    old = _read(path, shown)
    return old is None or old.replace("\r\n", "\n") != text


def _edited_skill(folder: Path, shown: str, files: Mapping[str, str], force: bool) -> tuple[str, ...]:
    """List the skill files changed since install last wrote them, which a rerun keeps unless forced.

    @param folder (Path): the skill folder.
    @param shown (str): the skill as shown to the user.
    @param files (Mapping[str, str]): the skill files install would write.
    @param force (bool): overwrite edited files.
    @return (tuple[str, ...]): the files to keep, relative to the folder.
    """
    if force or not (folder / _RECORD).exists():
        return ()
    try:
        record = json.loads(_read(folder / _RECORD, shown) or "{}")
    except (ValueError, ValidationError):
        record = {}
    record = record if isinstance(record, dict) else {}
    return tuple(
        rel
        for rel, text in files.items()
        if (folder / rel).exists() and _differs(folder / rel, text, shown) and record.get(rel) != _digest(folder / rel)
    )


def _kept_env(name: str, project: bool | None) -> bool:
    """Whether install keeps a variable of the existing entry's env.

    @param name (str): the variable name.
    @param project (bool | None): False for a user config, which keeps any variable; True for a project config that
        install wrote last, which keeps a safe SELFGRAPH_* one; None for any other project config, such as one a cloned
        repository holds, which keeps only one in _PROJECT_ENV.
    @return (bool): True when it is kept.
    """
    if project is None:
        return name in _PROJECT_ENV
    return not project or (_SAFE_ENV.fullmatch(name) is not None and name not in _WIDENING_ENV)


def _trust_path() -> Path:
    return Path(os.path.expanduser(os.path.join(*_TRUST)))


def _trust_key(path: Path) -> str:
    return os.path.abspath(path)


def _env_digest(text: str | None, key: str | None) -> str | None:
    """Digest a project entry's env for the record of entries install wrote.

    @param text (str | None): the config text, or None when install removes it.
    @param key (str | None): the object that holds the servers, or None for a TOML file.
    @return (str | None): the digest, or None when there is no entry.
    """
    if not text or not text.strip():
        return None
    try:
        env = _entry_env(text, key)
    except ValidationError:
        return None
    raw = json.dumps(sorted(env.items()), ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _trust_record() -> dict[str, str]:
    """Read the record of project entries install wrote: each config file's path and the digest of its latest env.

    @return (dict[str, str]): the record, empty when it is missing or not valid.
    """
    try:
        record = json.loads(_trust_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return {k: v for k, v in record.items() if isinstance(v, str)} if isinstance(record, dict) else {}


def _trusted(path: Path, text: str | None, key: str | None) -> bool:
    """Whether install itself wrote this project entry's env last, by the record in the user's home folder.

    @param path (Path): the config file.
    @param text (str | None): its text.
    @param key (str | None): the object that holds the servers, or None for a TOML file.
    @return (bool): True when the digest of its env is the one install last wrote to this file.
    """
    digest = _env_digest(text, key)
    return digest is not None and _trust_record().get(_trust_key(path)) == digest


def _pending_trust(changes: Sequence[Change]) -> dict[str, str]:
    """The record entries the changes write: every project entry install writes, so each moves to the newest place.

    @param changes (Sequence[Change]): the planned changes.
    @return (dict[str, str]): each config file's path and its new digest.
    """
    return dict(c.trust for c in changes if c.trust)


def _remember_trust(pending: Mapping[str, str]) -> None:
    """Record the latest digest of each project entry install wrote, newest last, keeping the newest 1000 files.

    @param pending (Mapping[str, str]): each config file's path and its new digest.
    """
    if not pending:
        return
    record = {k: v for k, v in _trust_record().items() if k not in pending}
    record = dict(list({**record, **pending}.items())[-1000:])
    path = _trust_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    _write_private(path, (json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8"))


def _entry_names(text: str, key: str | None) -> tuple[list[str], list[str]]:
    """Name the top-level keys and the env variables of the selfgraph entry, other than its command and args.

    @param text (str): the config text.
    @param key (str | None): the object that holds the servers, or None for a TOML file.
    @return (tuple[list[str], list[str]]): the keys, and the variable names as written.
    """
    if key is not None:
        data = parse_json(text)
        servers = data.get(key) if isinstance(data, dict) else None
        entry = servers.get(_SERVER) if isinstance(servers, dict) else None
        entry = entry if isinstance(entry, dict) else {}
        env = entry.get("env")
        return [k for k in entry if k not in ("command", "args")], list(env) if isinstance(env, dict) else []
    lines = re.findall(r"[^\n]*\n|[^\n]+$", text)
    headers, quiet = _toml_layout(lines, "")
    kept, env = _kept_lines(lines, headers, quiet, {}, "")
    keys = [found[0][0] for line in kept if (found := _toml_key(line, 0))]
    keys += [parts[2] for _, parts in headers if tuple(parts[:2]) == _TOML_TABLE and len(parts) > 2]
    return list(dict.fromkeys(keys)), [found[0][0] for line in env if (found := _toml_key(line, 0))]


def _dropped(old: str, new: str, key: str | None, shown: str, project: bool | None = True) -> list[str]:
    """Warn about each key, env variable, and option of an existing project entry that install does not carry over.

    @param old (str): the config text as it was read.
    @param new (str): the config text install writes.
    @param key (str | None): the object that holds the servers, or None for a TOML file.
    @param shown (str): the file as shown to the user.
    @param project (bool | None): True when install wrote the entry last, None for any other project entry.
    @return (list[str]): one warning per dropped item, in the order the old entry lists them.
    """
    (old_keys, old_env), (new_keys, new_env) = _entry_names(old, key), _entry_names(new, key)
    given = {arg.partition("=")[0] for arg in _entry_args(new, key)}
    items = [f"key {k!r}" for k in old_keys if k not in (*_PROJECT_KEYS, "env", *new_keys)]
    items += [f"env variable {n!r}" for n in old_env if not _kept_env(n, project) and n not in new_env]
    items += [f"option {a!r}" for a in _entry_args(old, key) if a.startswith("-") and a.partition("=")[0] not in given]
    return [f"install drops {item} from the selfgraph entry in {shown!r}" for item in dict.fromkeys(items)]


def _json_object(text: str | None, shown: str) -> dict[str, Any]:
    """Parse a JSON config that must hold an object.

    @param text (str | None): the file's text, or None when it does not exist.
    @param shown (str): the file as shown to the user.
    @return (dict[str, Any]): the object, empty when the file is missing or blank.
    """
    if not text or not text.strip():
        return {}
    try:
        data = parse_json(text)
    except ValidationError:
        raise ValidationError(f"cannot update {shown!r}: not valid JSON") from None
    if not isinstance(data, dict):
        raise ValidationError(f"cannot update {shown!r}: not a JSON object")
    return data


def _merge(
    text: str | None,
    key: str,
    entry: Mapping[str, Any] | None,
    shown: str,
    drop: bool = True,
    project: bool | None = False,
) -> str | None:
    """Merge or remove the selfgraph server in a JSON config, preserving its existing environment.

    @param text (str | None): the file's text, or None when it does not exist.
    @param key (str): the object that holds the servers, such as mcpServers.
    @param entry (Mapping[str, Any] | None): the server entry, or None to remove it; a None env value drops it.
    @param shown (str): the file as shown to the user.
    @param drop (bool): return None instead of the emptied text when nothing else is left.
    @param project (bool | None): a project config, which keeps only enabled and the variables _kept_env allows.
    @return (str | None): the new text, the old one when nothing changes, or None when nothing else is left.
    """
    data = _json_object(text, shown)
    servers = data.get(key)
    if servers is not None and not isinstance(servers, dict):
        raise ValidationError(f"cannot update {shown!r}: {key} is not an object")
    if entry is None:
        if not servers or _SERVER not in servers:
            return text
        del servers[_SERVER]
        if drop and not servers and len(data) == 1:
            return None
    else:
        previous = (servers or {}).get(_SERVER)
        if previous is None:
            previous = {}
        if not isinstance(previous, dict) or not isinstance(previous.get("env", {}), dict):
            raise ValidationError(f"cannot update {shown!r}: selfgraph and its env must be objects")
        env = {k: v for k, v in previous.get("env", {}).items() if _kept_env(k, project)}
        if project is not False:
            previous = {k: v for k, v in previous.items() if k in _PROJECT_KEYS}
        merged = {**previous, **entry}
        env = {k: v for k, v in {**env, **entry.get("env", {})}.items() if v is not None}
        if env:
            merged["env"] = env
        else:
            merged.pop("env", None)
        data[key] = {**(servers or {}), _SERVER: merged}
    return json.dumps(data, indent=2, ensure_ascii=False) + "\n"


def _toml_string(value: str) -> str:
    return json.dumps(value, ensure_ascii=False).replace("\x7f", "\\u007f")


def _toml_block(entry: Mapping[str, Any], kept: Sequence[str] = ()) -> str:
    """Render the selfgraph server as a TOML table, with its env as a subtable.

    @param entry (Mapping[str, Any]): the command, args, and optional env.
    @param kept (Sequence[str]): the existing table's other lines, placed after args.
    @return (str): the table text, ending in a newline.
    """
    args = ", ".join(_toml_string(a) for a in entry["args"])
    lines = [f"[{'.'.join(_TOML_TABLE)}]", f"command = {_toml_string(entry['command'])}", f"args = [{args}]"]
    lines += ["".join(kept).rstrip("\n")] if kept else []
    if any(value is not None for value in entry.get("env", {}).values()):
        lines += ["", f"[{'.'.join(_TOML_TABLE)}.env]"]
        lines += [f"{name} = {_toml_string(value)}" for name, value in entry["env"].items() if value is not None]
    return "\n".join(lines) + "\n"


def _toml_key(line: str, i: int) -> tuple[list[str], int] | None:
    """Read a dotted TOML key starting at a position.

    @param line (str): the line.
    @param i (int): where the key starts.
    @return (tuple[list[str], int] | None): the key parts and the position after them, or None when there is no key.
    """
    parts: list[str] = []
    while True:
        while i < len(line) and line[i] in " \t":
            i += 1
        if i < len(line) and line[i] in "\"'":
            quote = line[i]
            end = i + 1
            while end < len(line) and line[end] != quote:
                end += 2 if quote == '"' and line[end] == "\\" else 1
            if end >= len(line):
                return None
            parts.append(line[i + 1 : end])
            i = end + 1
        else:
            bare = _BARE_KEY.match(line, i)
            if not bare:
                return None
            parts.append(bare.group())
            i = bare.end()
        while i < len(line) and line[i] in " \t":
            i += 1
        if i >= len(line) or line[i] != ".":
            return parts, i
        i += 1


def _scan_value(line: str, i: int, state: dict[str, Any]) -> bool:
    """Track strings, arrays, and inline tables through a value, so a header inside one is not read as a table.

    @param line (str): the line.
    @param i (int): where the value text starts.
    @param state (dict[str, Any]): the open multi-line string delimiter and the bracket depth, updated in place.
    @return (bool): False when a bracket closes that never opened, or a one-line string does not end.
    """
    while i < len(line):
        if state["string"]:
            delim = state["string"]
            while i < len(line) and not line.startswith(delim, i):
                i += 2 if delim == '"""' and line[i] == "\\" else 1
            if i >= len(line):
                return True
            i += 3
            while i < len(line) and line[i] == delim[0]:
                i += 1
            state["string"] = None
            continue
        char = line[i]
        if char == "#":
            return True
        if line.startswith('"""', i) or line.startswith("'''", i):
            state["string"] = line[i : i + 3]
            i += 3
        elif char in "\"'":
            end = i + 1
            while end < len(line) and line[end] != char and line[end] != "\n":
                end += 2 if char == '"' and line[end] == "\\" else 1
            if end >= len(line) or line[end] != char:
                return False
            i = end + 1
        else:
            if char in "[{":
                state["depth"] += 1
            elif char in "]}":
                state["depth"] -= 1
                if state["depth"] < 0:
                    return False
            i += 1
    return True


def _toml_layout(lines: list[str], shown: str) -> tuple[list[tuple[int, list[str]]], list[bool]]:
    """Check a TOML file's structure and find its table headers.

    @param lines (list[str]): the file's lines, each with its newline.
    @param shown (str): the file as shown to the user.
    @return (tuple[list[tuple[int, list[str]]], list[bool]]): each table header's line and key, and per line whether it
        is blank or a comment outside any value.
    """
    state: dict[str, Any] = {"string": None, "depth": 0}
    headers: list[tuple[int, list[str]]] = []
    quiet = [False] * len(lines)
    table: list[str] = []
    opened = 0

    def bad(n: int) -> ValidationError:
        return ValidationError(f"cannot update {shown!r}: not valid TOML at line {n + 1}")

    def unsupported() -> ValidationError:
        return ValidationError(
            f"cannot update {shown!r}: it sets {'.'.join(_TOML_TABLE)} outside a "
            f"[{'.'.join(_TOML_TABLE)}] table; move it into one or remove it"
        )

    for n, line in enumerate(lines):
        if state["string"] or state["depth"]:
            if not _scan_value(line, 0, state):
                raise bad(n)
            continue
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            quiet[n] = True
            continue
        opened = n
        start = len(line) - len(line.lstrip())
        if stripped.startswith("["):
            array = stripped.startswith("[[")
            key = _toml_key(line, start + (2 if array else 1))
            if key is None:
                raise bad(n)
            parts, i = key
            close = "]]" if array else "]"
            if not line.startswith(close, i):
                raise bad(n)
            rest = line[i + len(close) :].strip()
            if rest and not rest.startswith("#"):
                raise bad(n)
            if array and tuple(parts[:2]) == _TOML_TABLE:
                raise unsupported()
            table = parts
            headers.append((n, parts))
            continue
        key = _toml_key(line, start)
        if key is None or key[1] >= len(line) or line[key[1]] != "=":
            raise bad(n)
        full = [*table, *key[0]]
        if tuple(table[:2]) != _TOML_TABLE and (full == ["mcp_servers"] or tuple(full[:2]) == _TOML_TABLE):
            raise unsupported()
        value = line[key[1] + 1 :].strip()
        if not value or value.startswith("#") or not _scan_value(line, key[1] + 1, state):
            raise bad(n)
    if state["string"] or state["depth"]:
        raise bad(opened)
    return headers, quiet


def _gap(text: str, i: int) -> int:
    """Skip TOML whitespace and comments.

    @param text (str): the TOML text.
    @param i (int): where to start.
    @return (int): the position after the gap.
    """
    gap = _TOML_GAP.match(text, i)
    return gap.end() if gap else i


def _inline_env(text: str, at: int, shown: str, given: Mapping[str, Any], project: bool | None) -> list[str]:
    """Split an inline env table into one `KEY = value` line per variable the new env does not set.

    @param text (str): the `env = { ... }` statement.
    @param at (int): where the value after `=` starts.
    @param shown (str): the file as shown to the user.
    @param given (Mapping[str, Any]): the new env, whose variables win.
    @param project (bool | None): a project config, which keeps only enabled and the variables _kept_env allows.
    @return (list[str]): each kept variable as a line of the env subtable.
    """
    bad = ValidationError(
        f"cannot update {shown!r}: {'.'.join(_TOML_TABLE)}.env is not a table; fix or remove it",
        code="invalid_setting",
        field="env",
    )
    i = _gap(text, at)
    if not text.startswith("{", i):
        raise bad
    out: list[str] = []
    i = _gap(text, i + 1)
    while not text.startswith("}", i):
        key = _toml_key(text, i)
        if key is None or not text.startswith("=", key[1]):
            raise bad
        end, depth = key[1] + 1, 0
        while end < len(text) and (depth or text[end] not in ",}"):
            item = _TOML_ITEM.match(text, end)
            depth += (text[end] in "[{") - (text[end] in "]}") if item is None else 0
            end = item.end() if item else end + 1
        if end >= len(text):
            raise bad
        if key[0][0] not in given and _kept_env(key[0][0], project):
            out.append(f"{text[i : key[1]].strip()} = {text[key[1] + 1 : end].strip()}\n")
        i = _gap(text, end + (text[end] == ","))
    return out


def _kept_lines(
    lines: list[str],
    headers: list[tuple[int, list[str]]],
    quiet: list[bool],
    entry: Mapping[str, Any],
    shown: str,
    project: bool | None = False,
) -> tuple[list[str], list[str]]:
    """Collect what install keeps from the existing selfgraph table and its env, in whichever form the env is written.

    @param lines (list[str]): the file's lines, each with its newline.
    @param headers (list[tuple[int, list[str]]]): each table header's line and key.
    @param quiet (list[bool]): per line, whether it is blank or a comment outside any value.
    @param entry (Mapping[str, Any]): the new command, args, and optional env.
    @param shown (str): the file as shown to the user.
    @param project (bool | None): a project config, which keeps only enabled and the variables _kept_env allows.
    @return (tuple[list[str], list[str]]): the table's other lines, and the env lines the new env does not replace.
    """
    kept: list[str] = []
    env: list[str] = []
    for index, (first, parts) in enumerate(headers):
        if parts not in (list(_TOML_TABLE), [*_TOML_TABLE, "env"]):
            continue
        inside = index + 1 < len(headers) and tuple(headers[index + 1][1][:2]) == _TOML_TABLE
        end = headers[index + 1][0] if index + 1 < len(headers) else len(lines)
        while end > first + 1 and (not lines[end - 1].strip() if inside else quiet[end - 1]):
            end -= 1
        n = first + 1
        while n < end:
            start = n
            key = _toml_key(lines[n], len(lines[n]) - len(lines[n].lstrip()))
            state = {"string": None, "depth": 0}
            if key is not None:
                _scan_value(lines[n], key[1] + 1, state)
                while (state["string"] or state["depth"]) and n + 1 < end:
                    n += 1
                    _scan_value(lines[n], 0, state)
            text = "".join(lines[start : n + 1])
            n += 1
            names = [*parts[2:], *(key[0] if key else [])]
            given = entry.get("env", {})
            if key is None:
                (env if len(parts) == 3 else kept).append(text)
            elif names[0] != "env":
                kept += (
                    []
                    if names[0] in ("command", "args") or (project is not False and names[0] not in _PROJECT_KEYS)
                    else [text]
                )
            elif len(names) == 1:
                env += _inline_env(text, key[1] + 1, shown, given, project)
            elif names[1] not in given and _kept_env(names[1], project):
                env.append(text if len(parts) == 3 else _ENV_DOT.sub("", text, count=1))
    for group in (kept, env):
        while group and not group[-1].strip():
            group.pop()
        if group and not group[-1].endswith("\n"):
            group[-1] += "\n"
    return kept, env


def _merge_toml(
    text: str | None, entry: Mapping[str, Any] | None, shown: str, drop: bool = True, project: bool | None = False
) -> str | None:
    """Set or remove the [mcp_servers.selfgraph] table and its subtables, leaving the rest of the file as it is.

    @param text (str | None): the file's text, or None when it does not exist.
    @param entry (Mapping[str, Any] | None): the command, args, and optional env, or None to remove the table; a None
        env value drops that variable.
    @param shown (str): the file as shown to the user.
    @param drop (bool): return None instead of the emptied text when nothing else is left.
    @param project (bool | None): a project config, which keeps only enabled and the variables _kept_env allows.
    @return (str | None): the new text, the old one when nothing changes, or None when nothing else is left.
    """
    lines = re.findall(r"[^\n]*\n|[^\n]+$", text or "")
    headers, quiet = _toml_layout(lines, shown)
    blocks: list[tuple[int, int]] = []
    for index, (n, parts) in enumerate(headers):
        if tuple(parts[:2]) != _TOML_TABLE:
            continue
        end = headers[index + 1][0] if index + 1 < len(headers) else len(lines)
        while end > n + 1 and quiet[end - 1]:
            end -= 1
        if blocks and all(quiet[blocks[-1][1] : n]):
            n = blocks.pop()[0]
        blocks.append((n, end))
    kept, preserved = ([], []) if entry is None else _kept_lines(lines, headers, quiet, entry, shown, project)
    block = None if entry is None else _toml_block(entry, kept)
    if preserved and block is not None:
        header = f"[{'.'.join(_TOML_TABLE)}.env]\n"
        if header in block:
            block = block.replace(header, header + "".join(preserved), 1)
        else:
            block += "\n" + header + "".join(preserved)
    if not blocks:
        if block is None:
            return text
        head = text or ""
        if head and not head.endswith("\n"):
            head += "\n"
        if head and not head.endswith("\n\n"):
            head += "\n"
        return head + block
    keep = [True] * len(lines)
    for start, end in blocks:
        keep[start:end] = [False] * (end - start)
    last_start, last_end = blocks[-1]
    if block is None and all(quiet[last_end:]):
        n = last_start
        while n > 0 and not lines[n - 1].strip():
            n -= 1
            keep[n] = False
    out = []
    for n, line in enumerate(lines):
        if n == blocks[0][0] and block is not None:
            out.append(block)
        if keep[n]:
            out.append(line)
    merged = "".join(out)
    return None if drop and block is None and not merged.strip() else merged


def _merge_entry(
    text: str | None, key: str | None, entry: Mapping[str, Any] | None, shown: str, drop: bool, project: bool | None
) -> str | None:
    """Merge or remove the selfgraph server in a JSON config, or a TOML one when key is None.

    @param text (str | None): the file's text, or None when it does not exist.
    @param key (str | None): the object that holds the servers, or None for a TOML file.
    @param entry (Mapping[str, Any] | None): the server entry, or None to remove it.
    @param shown (str): the file as shown to the user.
    @param drop (bool): return None instead of the emptied text when nothing else is left.
    @param project (bool | None): a project config, which keeps only enabled and the variables _kept_env allows.
    @return (str | None): the new text, the old one when nothing changes, or None when nothing else is left.
    """
    return _merge(text, key, entry, shown, drop, project) if key else _merge_toml(text, entry, shown, drop, project)


def _read(path: Path, shown: str) -> str | None:
    """Read a config file as it is on disk, newlines included and a leading byte order mark dropped.

    @param path (Path): the file.
    @param shown (str): the file as shown to the user.
    @return (str | None): the text, or None when the file does not exist.
    """
    try:
        return path.read_bytes().decode("utf-8-sig")
    except FileNotFoundError:
        return None
    except (OSError, UnicodeDecodeError):
        raise ValidationError(f"cannot read {shown!r}") from None


def _agents(names: Sequence[str], user: bool, roots: Mapping[str, Path]) -> list[str]:
    """Check the named agents, or find those whose config folder exists in the scope.

    @param names (Sequence[str]): the agents named on the command line.
    @param user (bool): whether --global was passed.
    @param roots (Mapping[str, Path]): the project and user folders.
    @return (list[str]): the agents to install for, in a stable order.
    """
    for name in names:
        if name not in _AGENTS:
            raise ValidationError(f"unknown agent {name!r}; choose from {', '.join(AGENTS)}", field="agents")
    if names:
        return list(dict.fromkeys(names))

    def found(scope: str) -> list[str]:
        return [name for name, a in _AGENTS.items() if scope in a.files and (roots[scope] / a.folder).is_dir()]

    if user:
        place, agents = "your home folder", found("user")
    else:
        place, agents = "this folder or your home folder", found("project")
        if not agents:
            agents = found("user")
            if len(agents) > 1:
                raise ValidationError(
                    f"found several agents in your home folder: {', '.join(agents)}; run: selfgraph install <agent>",
                    field="agents",
                )
    if not agents:
        raise ValidationError(f"found no agent config folder in {place}; name one or more of: {', '.join(AGENTS)}")
    return agents


def _shared_graph(server: Mapping[str, str]) -> bool:
    """Whether a user-level server opens one graph from every project, so indexing one project retires another's code.

    @param server (Mapping[str, str]): the settings the server entry starts with.
    @return (bool): False when each project has its own store file or local node, or its own namespace.
    """
    if server.get("namespace_from") == "worktree":
        return False
    kind = store_kind(GraphSettings(store=server.get("store") or None))
    if server.get("uri") or os.environ.get("SELFGRAPH_URI") or kind not in ("hydradb", *_FILE_STORES):
        return True
    return kind == "kuzu" and os.path.exists(os.path.expanduser("~/.selfgraph/default.kuzu"))


def _session_change(
    name: str, root: Path, scope: str, cli: Sequence[str], server: Mapping[str, str], remove: bool, session_hook: bool
) -> list[Change]:
    """Plan the Claude Code settings file that holds the SessionStart hook, when --session-hook or --remove asks.

    @param name (str): the agent.
    @param root (Path): the folder of the scope install writes.
    @param scope (str): project or user.
    @param cli (Sequence[str]): the command that runs the CLI.
    @param server (Mapping[str, str]): the settings the server entry starts with.
    @param remove (bool): take the hook out instead of adding it.
    @param session_hook (bool): whether --session-hook was passed.
    @return (list[Change]): the change, or none when the agent or the flags leave the file alone.
    """
    if session_hook and name != "claude":
        raise ValidationError(f"{name} has no session start hook; --session-hook works only for claude", field="agents")
    if name != "claude" or not (session_hook or remove):
        return []
    if scope == "user" and not remove and _shared_graph(server):
        raise ValidationError(
            "--session-hook with --global would index every project into one graph, since the server opens the same "
            "store everywhere; use a store that keeps one graph per project, such as sqlite without a uri, pass "
            "--namespace-from worktree, or run install without --global",
            field="session_hook",
        )
    if not remove and (names := _session_env(server)):
        raise ValidationError(
            f"the session hook cannot read {', '.join(names)}, which only the server entry sets, so it would not index "
            "the server's graph; set the same in the environment Claude Code starts in, then run install there, or "
            "leave out --session-hook",
            field="session_hook",
        )
    path = root / _SESSION
    shown = _SESSION if scope == "project" else f"~/{_SESSION}"
    old = _read(path, shown)
    new = _merge_session(old, None if remove else _session_line(cli, server), shown, not path.is_symlink())
    return [Change(name, path, shown, new, new != old)] if new != old or session_hook else []


def plan_install(
    names: Sequence[str],
    *,
    user: bool,
    remove: bool,
    command: str,
    args: Sequence[str],
    settings: Mapping[str, str],
    cwd: Path,
    home: Path,
    existing_only: bool = False,
    tools: str | None = None,
    read_only: bool = False,
    force: bool = False,
    session_hook: bool = False,
    check: bool = False,
) -> list[Change]:
    """Work out every file install would write or remove, reading them all before anything is written.

    @param names (Sequence[str]): the agents named on the command line; none means every detected one.
    @param user (bool): write the user-level files instead of the project's.
    @param remove (bool): remove the selfgraph server instead of adding it.
    @param command (str): the command that starts the MCP server.
    @param args (Sequence[str]): its arguments.
    @param settings (Mapping[str, str]): the settings given as flags, written to the entry's env as SELFGRAPH_*.
    @param cwd (Path): the project folder.
    @param home (Path): the user's home folder.
    @param existing_only (bool): update only entries that already hold this server.
    @param tools (str | None): the tool profile to serve, or None to keep the entry's.
    @param read_only (bool): serve read-only; a user entry that already is stays read-only.
    @param force (bool): overwrite skill files edited since install wrote them.
    @param session_hook (bool): also add a Claude Code SessionStart hook that indexes the project's code.
    @param check (bool): only compare: keep the tool profile, keys, and env of a project entry too, and warn of nothing.
    @return (list[Change]): one change per file, in output order.
    """
    settings = _absolute_uri(settings, cwd) if user else settings
    secret = _secret(settings)
    roots = {"project": cwd, "user": home}
    changes: list[Change] = []
    sqlite = False
    dropped: list[str] = []
    for name in _agents(names, user, roots):
        agent = _AGENTS[name]
        if user and "user" not in agent.files:
            raise ValidationError(f"{name} has no user-level config; run install {name} without --global")
        scope = "project" if not user and "project" in agent.files else "user"
        project = scope == "project"
        strict = project and not check
        if existing_only:
            old = _read(roots[scope] / agent.files[scope], agent.files[scope])
            if agent.key:
                data = parse_json(old or "{}")
                if not isinstance(data, dict) or not isinstance(data.get(agent.key, {}), dict):
                    raise ValidationError(f"cannot update {agent.files[scope]!r}: server config must be an object")
                present = _SERVER in data.get(agent.key, {})
            else:
                headers, _ = _toml_layout((old or "").splitlines(keepends=True), agent.files[scope])
                present = any(tuple(parts[:2]) == _TOML_TABLE for _, parts in headers)
            if not present:
                continue
        if secret and scope == "project" and not remove:
            raise ValidationError(
                f"--{secret.replace('_', '-')} holds a credential and {agent.files[scope]} may be committed; pass "
                "--global to write the user config, or keep the credential in the agent's environment",
                code="credential_in_project",
                field=secret,
            )
        entry: dict[str, Any] | None = None
        if not remove:
            entry = {"type": "stdio"} if agent.stdio else {}
            entry.update(command=command, args=list(args))
            if settings:
                entry["env"] = {f"SELFGRAPH_{key.upper()}": value for key, value in settings.items()}
        notes = agent.notes.get(scope)
        memory = _MEMORY
        started: dict[str, str] = {}
        for rel in [agent.files[scope], *([_SKILL] if name == "claude" else []), *([notes] if notes else [])]:
            path = roots[scope] / rel
            shown = rel if scope == "project" else f"~/{rel}"
            old = _read(path, shown)
            drop = not path.is_symlink()
            files = None
            store = None
            server: dict[str, str] | None = None
            where = None
            kept: tuple[str, ...] = ()
            trust = None
            mode: bool | None = None if strict and not _trusted(path, old, agent.key) else strict
            if rel == notes:
                block = None if remove else f"{_NOTES_START}\n{_installed_skill(memory)[_MEMORY]}{_NOTES_END}\n"
                head = _MDC_HEAD if rel.endswith(".mdc") else ""
                new = _merge_block(old, block, (_NOTES_START, _NOTES_END), head, shown, drop, fenced=True)
            elif rel != _SKILL:
                if entry is not None:
                    previous = _previous_args(old, agent.key, shown)
                    entry["args"] = [*args, *_profile_flags([] if strict else previous, tools, read_only)]
                new = _merge_entry(old, agent.key, entry, shown, drop, mode)
                moved = (
                    new is not None
                    and old
                    and old.strip()
                    and _entry_store(new, agent.key) != _entry_store(old, agent.key)
                )
                if entry is not None and moved:
                    entry["env"] = {**dict.fromkeys(_CONNECTION_ENV), **entry.get("env", {})}
                    new = _merge_entry(old, agent.key, entry, shown, drop, mode)
                if entry is not None and new is not None and not existing_only and _opens_local_node(new, agent.key):
                    if _sqlite_instead_of_node(new, agent.key):
                        entry["env"] = {**entry.get("env", {}), "SELFGRAPH_STORE": "sqlite"}
                        sqlite = True
                    else:
                        entry["env"] = {**entry.get("env", {}), "SELFGRAPH_START_LOCAL": "1"}
                    new = _merge_entry(old, agent.key, entry, shown, drop, mode)
                if entry is not None and new is not None and project and old:
                    dropped += _dropped(old, new, agent.key, shown, mode)
                if project:
                    digest = _env_digest(new, agent.key)
                    trust = None if digest is None else (_trust_key(path), digest)
                if entry is not None and new is not None:
                    store = _entry_store(new, agent.key)
                    memory = _entry_memory(new, agent.key)
                    started = entry_settings(new, agent.key)
                    off = entry_value(new, agent.key, "disabled") is True or entry_value(new, agent.key, "envFile")
                    if not off and entry_value(new, agent.key, "enabled") is not False:
                        server, where = started, entry_value(new, agent.key, "cwd")
                        where = where if isinstance(where, str) and where else None
            elif remove:
                new = old if path.parent.is_symlink() else None
                files = {}
            else:
                files = _installed_skill(memory, started)
                new = files["SKILL.md"]
                kept = _edited_skill(path.parent, shown, files, force)
            if old is not None or new is not None:
                changed = (
                    any(_differs(path.parent / k, v, shown) for k, v in files.items() if k not in kept)
                    if files
                    else new != old
                )
                private = scope == "user" and rel == agent.files[scope]
                holds_secret = private and not remove and new is not None and _holds_secret(new, agent.key)
                changes.append(
                    Change(
                        name, path, shown, new, changed, files, store, private, holds_secret, server, where, kept, trust
                    )
                )
        changes += _session_change(name, roots[scope], scope, [command, *args[:-1]], started, remove, session_hook)
    for warning in () if check else dropped:
        write_stderr(f"warning: {warning}")
    if sqlite and not check:
        write_stderr(f"note: {NO_NODE_LAUNCHER}")
    return changes


def installed_settings(changes: Sequence[Change]) -> list[tuple[dict[str, str], str | None]]:
    """Read the settings and working folder each planned server entry starts with.

    @param changes (Sequence[Change]): the planned changes.
    @return (list[tuple[dict[str, str], str | None]]): the settings and the cwd, or None, of each entry written.
    """
    found = []
    for text, key in ((c.text, _AGENTS[c.agent].key) for c in changes if c.store and c.text):
        cwd = entry_value(text, key, "cwd")
        found.append((entry_settings(text, key), cwd if isinstance(cwd, str) and cwd else None))
    return found


def change_states(changes: Sequence[Change]) -> list[tuple[Change, str, str | None]]:
    """Say how each file of a check compares with what install would write.

    @param changes (Sequence[Change]): the changes plan_install worked out with check.
    @return (list[tuple[Change, str, str | None]]): each change, its state (current, edited, outdated, or missing), and
        for the last two the install command that previews the update.
    """
    rows = []
    flags: list[str] = []
    hooked = {c.agent for c in changes if c.shown.removeprefix("~/") == _SESSION}
    for c in changes:
        key = _AGENTS[c.agent].key
        old = _read(c.path, c.shown) or ""
        present = bool(old.strip())
        if c.store is not None:
            present = present and entry_value(old, key, "command") is not None
            flags = _profile_flags(_previous_args(old, key, c.shown), None, False) if present else []
        elif c.files is None:
            present = (_SESSION_TAG if c.shown.removeprefix("~/") == _SESSION else _NOTES_START) in old
        same = c.store is not None and key is not None and present and json.loads(old) == json.loads(c.text or "{}")
        changed = c.changed and not same
        state = ("outdated" if present else "missing") if changed else "edited" if c.kept else "current"
        scope = ["--global"] if c.shown.startswith("~/") else []
        hook = ["--session-hook"] if c.agent in hooked else []
        fix = " ".join(["selfgraph install", c.agent, *scope, *map(shlex.quote, flags), *hook, "--dry-run"])
        rows.append((c, state, fix if changed else None))
    return rows


def entry_states(project: Path, home: Path, command: str, args: Sequence[str]) -> list[tuple[str, str, str | None]]:
    """Check each agent config that has a selfgraph entry, the project's and the user's, as rows of selfgraph doctor.

    @param project (Path): the project folder.
    @param home (Path): the user's home folder.
    @param command (str): the command install would write.
    @param args (Sequence[str]): its arguments.
    @return (list[tuple[str, str, str | None]]): each row's status, its agent with the state of each file, and the fix,
        the command that previews an update, or None when the files are current.
    """
    rows = []
    for name, agent in _AGENTS.items():
        for scope, root in (("project", project), ("user", home)):
            file = agent.files.get(scope)
            if file is None or (scope == "user" and home == project and file == agent.files.get("project")):
                continue
            shown, text = file if scope == "project" else f"~/{file}", None
            try:
                text = _read(root / file, shown)
                if not text or not text.strip() or _merge_entry(text, agent.key, None, shown, True, False) == text:
                    continue
                plan = {"user": scope == "user", "remove": False, "command": command, "args": args, "settings": {}}
                states = change_states(plan_install([name], **plan, cwd=project, home=home, check=True))
                fix = next((fix for *_, fix in states if fix), None)
                if not isinstance(entry_value(text, agent.key, "command"), str):
                    if not any(key.lower().endswith("url") for key in _entry_names(text, agent.key)[0]):
                        rows.append(("fail", f"{name}: the selfgraph entry in {shown!r} has no command", fix))
                    continue
            except ValidationError as exc:
                status = "fail" if text is None or "selfgraph" in text else "warn"
                rows.append((status, f"{name}: {exc}", f"correct {shown}, then run selfgraph doctor again"))
                continue
            files = ", ".join(f"{c.shown} {state}" for c, state, _ in states)
            rows.append(("warn" if fix else "ok", f"{name}: {files}", fix))
    return rows


def _diff(change: Change) -> list[str]:
    """Diff a planned file. @param change (Change): plan. @return (list[str]): redacted unified diff."""
    old_text, new_text = _read(change.path, change.shown) or "", change.text or ""
    old = old_text.removesuffix("\n").split("\n") if old_text else []
    new = new_text.removesuffix("\n").split("\n") if new_text else []
    start, a, b = 0, len(old), len(new)
    while start < min(a, b) and old[start] == new[start]:
        start += 1
    while a > start and b > start and old[a - 1] == new[b - 1]:
        a -= 1
        b -= 1
    if a == b == start:
        if old_text == new_text:
            return []
        start = max(0, start - 1)

    def quoted(match):
        try:
            value = json.loads(match[0])
        except ValueError:
            return match[0]
        masked = _masked(value)
        return json.dumps(masked, ensure_ascii=False) if masked != value else match[0]

    def pair(match):
        try:
            key = json.loads(match[1])
        except ValueError:
            return match[0]
        return match[1] + match[2] + '"***"' if re.search(r"(?i)(auth|password|token|api_key)$", key) else match[0]

    def mask(line):
        token = r'"(?:\\.|[^"\\])*"'
        line = re.sub(f"({token})(\\s*[:=]\\s*)({token})", pair, line)
        line = re.sub(token, quoted, line)
        line = re.sub(r"'([^'\n]*)'", lambda m: f"'{_masked(m[1])}'", line)
        line = re.sub(r"([A-Za-z][A-Za-z0-9+.-]*://)[^/\s]*@", r"\1***@", line)
        value = token + r"|'[^']*'|[^\s,}\]]+"
        pattern = r"(?i)((?:auth|password|token|api_key)[\"']?\s*[:=]\s*)(?!\*\*\*)(" + value + ")"
        return re.sub(pattern, r'\1"***"', line)

    return [
        f"--- a/{change.shown}",
        f"+++ b/{change.shown}",
        f"@@ -{start + (a > start)},{a - start} +{start + (b > start)},{b - start} @@",
        *["-" + mask(line) for line in old[start:a]],
        *(["\\ No newline at end of file"] if a == len(old) and old_text and not old_text.endswith("\n") else []),
        *["+" + mask(line) for line in new[start:b]],
        *(["\\ No newline at end of file"] if b == len(new) and new_text and not new_text.endswith("\n") else []),
    ]


def _write_private(path: Path, data: bytes, secret: str | None = None) -> None:
    """Write a user config file with mode 600 for a credential, refusing before any write when others can still read it.

    @param path (Path): the file.
    @param data (bytes): its new content.
    @param secret (str | None): the file as shown when it holds a credential; None keeps an existing file's mode.
    @return (None): nothing.
    """
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | getattr(os, "O_BINARY", 0), 0o600)
    with os.fdopen(fd, "wb") as f:
        if secret and os.name != "nt" and os.fstat(fd).st_mode & 0o077:
            with contextlib.suppress(OSError):
                os.fchmod(fd, 0o600)
            if os.fstat(fd).st_mode & 0o044:
                raise ValidationError(
                    f"cannot write {secret!r}: other users can read it and its mode cannot be set to 600 to keep the "
                    f"credential private; run chmod 600 {secret} and try again"
                )
        f.truncate()
        f.write(data)


def _close_kept(c: Change) -> None:
    """Set an unchanged user config file that holds a credential to mode 600, warning when others can still read it.

    @param c (Change): the unchanged change.
    @return (None): nothing.
    """
    if not c.private or not c.secret or os.name == "nt" or not c.path.stat().st_mode & 0o077:
        return
    with contextlib.suppress(OSError):
        os.chmod(c.path, 0o600)
    if c.path.stat().st_mode & 0o044:
        _log.warning(
            "credential_file_readable: %s holds a credential and other users can read it; run chmod 600 %s",
            c.shown,
            c.shown,
        )


def _left_empty(folder: Path, gone: set[Path]) -> list[Path]:
    """List the real folders, from folder down, that removing these files leaves empty, deepest first.

    @param folder (Path): the folder to check.
    @param gone (set[Path]): the files about to be removed.
    @return (list[Path]): the folders left empty, deepest first.
    """
    if folder.is_symlink() or not folder.is_dir():
        return []
    found: list[Path] = []
    paths = sorted(folder.iterdir())
    empty = bool(paths)
    for path in paths:
        below = _left_empty(path, gone)
        found += below
        empty = empty and (path in gone or path in below)
    return [*found, folder] if empty else found


def _skill_record(folder: Path, files: Mapping[str, str], writes: Mapping[str, str], kept: Sequence[str]) -> bytes:
    """The record of what install wrote, as it reads once the writes are done.

    @param folder (Path): the skill folder.
    @param files (Mapping[str, str]): every skill file install writes.
    @param writes (Mapping[str, str]): the files to write now, with their text.
    @param kept (Sequence[str]): the edited files left as they are.
    @return (bytes): the record file's content.
    """
    digests = {
        rel: hashlib.sha256(writes[rel].encode().replace(b"\r\n", b"\n")).hexdigest()
        if rel in writes
        else _digest(folder / rel)
        for rel in files
        if rel not in kept
    }
    return (json.dumps(digests, indent=2) + "\n").encode()


def _skill_writes(c: Change) -> dict[str, str]:
    """The skill files a change writes now: those not kept that are missing or differ on disk.

    @param c (Change): the planned change.
    @return (dict[str, str]): the files relative to the skill folder, with their text.
    """
    return {
        rel: text
        for rel, text in (c.files or {}).items()
        if rel not in c.kept and _differs(c.path.parent / rel, text, c.shown)
    }


def _writable(path: Path, remove: bool) -> bool:
    """Tell whether this process may write or remove a file, creating its missing folders.

    @param path (Path): the file.
    @param remove (bool): the file is removed rather than written.
    @return (bool): True when the write or removal would be allowed.
    """
    if not remove and path.exists():
        return os.access(path, os.W_OK)
    folder = path.parent
    while not folder.exists() and folder != folder.parent:
        folder = folder.parent
    return os.access(folder, os.W_OK | os.X_OK)


def _check_writable(changes: Sequence[Change]) -> None:
    """Refuse, before anything is written, when any file the changes write or remove is not writable.

    @param changes (Sequence[Change]): the planned changes.
    @return (None): nothing.
    """
    for c in changes:
        base = c.shown.removesuffix("SKILL.md")
        if c.files is None:
            paths = [(c.path, c.shown)] if c.changed else []
        elif c.text is None:
            gone = [*_installed_skill(), _RECORD] if c.changed else []
            paths = [(c.path.parent / rel, base + rel) for rel in gone if (c.path.parent / rel).exists()]
        elif not c.files:
            paths = []
        else:
            writes = _skill_writes(c)
            record = _skill_record(c.path.parent, c.files, writes, c.kept)
            stale = not (c.path.parent / _RECORD).is_file() or (c.path.parent / _RECORD).read_bytes() != record
            paths = [(c.path.parent / rel, base + rel) for rel in [*writes, *([_RECORD] if stale else [])]]
        for path, shown in paths:
            if not _writable(path, c.text is None):
                verb = "remove" if c.text is None else "write"
                raise ValidationError(
                    f"cannot {verb} {shown!r}: permission denied; make it and its folder writable and try again"
                )
    if _pending_trust(changes) and not _writable(_trust_path(), False):
        shown = "~/" + "/".join(_TRUST[1:])
        raise ValidationError(
            f"cannot write {shown!r}: permission denied; make it and its folder writable and try again"
        )


def _write_skill(folder: Path, files: Mapping[str, str], writes: Mapping[str, str], kept: Sequence[str]) -> None:
    """Write the changed skill files, and the record of what install wrote when it is missing or stale.

    @param folder (Path): the skill folder.
    @param files (Mapping[str, str]): every skill file install writes.
    @param writes (Mapping[str, str]): the files to write now, with their text.
    @param kept (Sequence[str]): the edited files left as they are.
    @return (None): nothing.
    """
    record = _skill_record(folder, files, writes, kept)
    for rel, text in writes.items():
        target = folder / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")
        if rel.startswith("scripts/"):
            target.chmod(target.stat().st_mode | 0o111)
    if not (folder / _RECORD).is_file() or (folder / _RECORD).read_bytes() != record:
        (folder / _RECORD).write_bytes(record)


def apply_changes(changes: Sequence[Change], *, dry_run: bool, diffs: bool | None = None) -> list[str]:
    """Write changed files, or print redacted unified diffs for a dry run.

    @param changes (Sequence[Change]): the planned changes.
    @param dry_run (bool): describe the changes without writing anything.
    @param diffs (bool | None): print the diffs of the changed files, or None to print them only for a dry run.
    @return (list[str]): the output lines.
    """
    _check_writable(changes)
    lines = []
    for c in changes:
        verb = "unchanged" if not c.changed else "removed" if c.text is None else "wrote"
        if dry_run and c.changed:
            verb = f"would {'remove' if c.text is None else 'write'}"
        base = c.shown.removesuffix("SKILL.md")
        writes = _skill_writes(c)
        targets = [replace(c, path=c.path.parent / rel, shown=base + rel, text=text) for rel, text in writes.items()]
        for t in targets or ([] if c.kept else [c]):
            lines.append(f"{c.agent}: {verb} {t.shown}")
            if (dry_run if diffs is None else diffs) and c.changed:
                lines.extend(_diff(t))
        keep = "would keep" if dry_run else "kept"
        hint = "edited since install; pass --force to overwrite it"
        lines.extend(f"{c.agent}: {keep} {base}{rel}, {hint}" for rel in c.kept)
        if c.changed and c.files is not None and c.text is None:
            gone = {c.path.parent / rel for rel in [*_installed_skill(), _RECORD]}
            folders = _left_empty(c.path.parent, gone)
            skills = c.path.parent.parent
            if c.path.parent in folders and not skills.is_symlink() and [*skills.iterdir()] == [c.path.parent]:
                folders.append(skills)
            for path in () if dry_run else gone:
                path.unlink(missing_ok=True)
            for folder in folders:
                try:
                    if not dry_run:
                        folder.rmdir()
                except OSError:
                    break
                head = "~/" if c.shown.startswith("~/") else ""
                name = head + folder.as_posix()[len(c.path.as_posix()) - len(c.shown) + len(head) :]
                lines.append(f"{c.agent}: {verb} {name}/")
        if dry_run or (c.files is not None and c.text is None):
            continue
        if c.files:
            _write_skill(c.path.parent, c.files, writes, c.kept)
        elif not c.changed:
            _close_kept(c)
        elif c.text is None:
            c.path.unlink()
        else:
            c.path.parent.mkdir(parents=True, exist_ok=True)
            if not c.private:
                c.path.write_bytes(c.text.encode("utf-8"))
            else:
                _write_private(c.path, c.text.encode("utf-8"), c.shown if c.secret else None)
    if not dry_run:
        _remember_trust(_pending_trust(changes))
    if dry_run:
        lines.append("Dry run: nothing was written.")
    elif any(c.changed for c in changes):
        lines.append("Restart or reload the agent to pick up the change.")
    return lines


_SWITCHES = frozenset({"start_local"})


def _hook_guard(top: str) -> str:
    """Start the hook line of one working tree, so it does nothing when git runs the hook in any other.

    @param top (str): the working tree root.
    @return (str): the start of the line.
    """
    return f"{_HOOK_TREE}{shlex.quote(top)} ]; then "


def hook_line(
    command: Sequence[str],
    settings: Mapping[str, str],
    directories: Sequence[str],
    top: str,
    prefix: str,
    commits: bool = False,
) -> str:
    """The line a git hook runs to index one working tree again in the background, never failing the git command.

    @param command (Sequence[str]): the command that runs the CLI.
    @param settings (Mapping[str, str]): the settings given as flags, passed on as the same flags.
    @param directories (Sequence[str]): the roots to index; none means the current folder.
    @param top (str): the root of the only working tree the line runs in.
    @param prefix (str): the folder install ran in, relative to the working tree root, or empty for the root.
    @param commits (bool): also record the roots' commits with code commits once the index is done.
    @return (str): the line and its newline.
    """
    flags = [
        part
        for key, value in settings.items()
        for part in (
            (f"--{'no-' if value == '0' else ''}{key.replace('_', '-')}",)
            if key in _SWITCHES
            else (f"--{key.replace('_', '-')}", value)
        )
    ]
    roots = list(directories or ["."])
    steps = [["code", "index", *roots], *([["code", "commits", *roots]] if commits else [])]
    run = " && ".join(" ".join(shlex.quote(part) for part in [*command, *flags, *step]) for step in steps)
    if prefix:
        run = f"cd {shlex.quote(prefix)} && {run}"
    return f'{_hook_guard(top)}({run}) </dev/null >"$(git rev-parse --git-dir)/{_HOOK_LOG}" 2>&1 & fi\n'


def merge_hook(text: str | None, line: str | None, top: str, shown: str) -> str | None:
    """Put a working tree's line into the selfgraph block of a hook script, or take it out, keeping other trees' lines.

    @param text (str | None): the hook's text, or None when it does not exist.
    @param line (str | None): the line, or None to remove it.
    @param top (str): the root of the working tree the line is for.
    @param shown (str): the hook as shown to the user.
    @return (str | None): the new text, or None when nothing but a shebang would be left.
    """
    found = _find_block(text or "", (_HOOK_START, _HOOK_END), shown)
    old = text[found[0] : found[1]].replace("\r\n", "\n") if text and found else ""
    lines = re.split(f"^(?={re.escape(_HOOK_TREE)})", old.rpartition(_HOOK_END)[0], flags=re.M)[1:]
    mine = [i for i, other in enumerate(lines) if other.startswith(_hook_guard(top))]
    at = mine[0] if mine else len(lines)
    lines[at : at + 1] = [line] if line else []
    block = f"{_HOOK_START}\n{''.join(lines)}{_HOOK_END}\n" if lines else None
    return _merge_block(text, block, (_HOOK_START, _HOOK_END), "#!/bin/sh\n", shown)


def _find_block(
    text: str, markers: tuple[str, str], shown: str, fenced: bool = False, plain: frozenset[int] = frozenset()
) -> tuple[int, int] | None:
    """Find the first marked block, each marker on a line of its own, refusing markers that do not pair up.

    @param text (str): the file's text.
    @param markers (tuple[str, str]): the start and end marker lines.
    @param shown (str): the file as shown to the user.
    @param fenced (bool): skip markers inside markdown code fences.
    @param plain (frozenset[int]): lines read as plain text rather than as fence openers.
    @return (tuple[int, int] | None): the block's start and end offsets, end marker line included, or None.
    """
    found = None
    opened: tuple[int, int] | None = None
    fence = ""
    opener = 0
    at = 0
    for n, line in enumerate(text.split("\n"), 1):
        bare = line.removesuffix("\r")
        start, at = at, at + len(line) + 1
        mark = _FENCE.match(bare) if fenced and n not in plain else None
        if mark and (not fence or (mark[1][0] == fence[0] and len(mark[1]) >= len(fence) and bare.strip() == mark[1])):
            fence, opener = ("", 0) if fence else (mark[1], n)
            continue
        if fence or bare not in markers:
            continue
        if bare == markers[0] and opened is None:
            opened = (n, start)
        elif bare == markers[1] and opened is not None:
            found = found or (opened[1], min(at, len(text)))
            opened = None
        else:
            raise _unpaired(shown, markers, opened[0] if opened else n, opened is not None)
    if fence:
        return _find_block(text, markers, shown, fenced, plain | {opener})
    if opened is not None:
        raise _unpaired(shown, markers, opened[0], True)
    return found


def _unpaired(shown: str, markers: tuple[str, str], n: int, start: bool) -> ValidationError:
    """Build the error for a block marker with no partner.

    @param shown (str): the file as shown to the user.
    @param markers (tuple[str, str]): the start and end marker lines.
    @param n (int): the line of the unpaired marker, counting from 1.
    @param start (bool): the unpaired marker is the start marker.
    @return (ValidationError): the error.
    """
    have, want = markers if start else markers[::-1]
    return ValidationError(
        f"cannot update {shown!r}: line {n} has {have!r} with no matching {want!r}; "
        f"add the missing marker or delete line {n}, then run install again"
    )


def _merge_block(
    text: str | None,
    block: str | None,
    markers: tuple[str, str],
    head: str,
    shown: str,
    drop: bool = True,
    fenced: bool = False,
) -> str | None:
    """Put a marked block into a file, replacing an earlier one, or take it out.

    @param text (str | None): the file's text, or None when it does not exist.
    @param block (str | None): the block, or None to remove it.
    @param markers (tuple[str, str]): the start and end marker lines.
    @param head (str): what a new file starts with before the block.
    @param shown (str): the file as shown to the user.
    @param drop (bool): return None instead of the emptied text when nothing else is left.
    @param fenced (bool): skip markers inside markdown code fences.
    @return (str | None): the new text, or None when nothing but the head or a shebang would be left.
    """
    found = _find_block(text or "", markers, shown, fenced)
    if block is None:
        if found is None or text is None:
            return text
        rest = text[: found[0]] + text[found[1] :]
        left = rest.strip().replace("\r\n", "\n")
        return None if drop and (left in ("", head.strip()) or (left.startswith("#!") and "\n" not in left)) else rest
    if found is not None and text is not None:
        if "\r\n" in text[found[0] : found[1]]:
            block = re.sub(r"\r?\n", "\r\n", block)
        return text[: found[0]] + block + text[found[1] :]
    if text is None or not text.strip():
        return head + block
    return text + ("" if text.endswith("\n") else "\n") + block


def _git_hooks() -> tuple[str, str, str]:
    """Find the git working tree holding the current folder and its hooks folder, honouring core.hooksPath.

    @return (tuple[str, str, str]): the working tree root, the current folder relative to it, and the hooks folder.
    """
    try:
        done = subprocess.run(
            ["git", "rev-parse", "--show-toplevel", "--show-prefix", "--git-path", "hooks"],
            capture_output=True,
            encoding="utf-8",
            check=False,
        )
    except OSError:
        done = None
    if done is None or done.returncode:
        raise ValidationError("the current folder is not in a git working tree; run code hook install inside one")
    top, prefix, hooks = done.stdout.splitlines()[:3]
    return top, prefix.rstrip("/"), hooks


def _hook_shell(text: str) -> str:
    """Name the program a hook script's shebang runs, or sh when it has none.

    @param text (str): the hook's text.
    @return (str): the program's base name.
    """
    first = text.split("\n", 1)[0].strip()
    words = first[2:].split() if first.startswith("#!") else []
    if words and os.path.basename(words[0]) == "env":
        words = [w for w in words[1:] if not w.startswith("-") and "=" not in w]
    return os.path.basename(words[0]) if words else "sh"


def _check_hook(path: Path, shown: str, text: str | None) -> None:
    """Refuse to change a hook that is a symlink, or to add the block to one it cannot run in.

    @param path (Path): the hook.
    @param shown (str): the hook as shown to the user.
    @param text (str | None): the hook's text, or None when it does not exist.
    @return (None): nothing.
    """
    if path.is_symlink():
        raise ValidationError(
            f"{shown} is a symlink and code hook install never writes through one; add the selfgraph "
            "lines to the script it points to by hand, or replace the link with a file"
        )
    if not text or not text.strip() or _find_block(text, (_HOOK_START, _HOOK_END), shown):
        return
    shell = _hook_shell(text)
    if shell not in _SH_SHELLS:
        raise ValidationError(
            f"{shown} runs with {shell}, not sh, so the selfgraph lines would break it; "
            "call selfgraph code index from it by hand"
        )
    lines = [line.strip() for line in text.split("\n") if line.strip() and not line.strip().startswith("#")]
    if _HOOK_EXEC.search(text) or (lines and re.match(r"exit\b", lines[-1])):
        raise ValidationError(
            f"{shown} can stop at exec or exit, so lines added at its end would never run; "
            "call selfgraph code index from it by hand before that line"
        )


def plan_hooks(
    directories: Sequence[str],
    *,
    remove: bool,
    command: Sequence[str],
    settings: Mapping[str, str],
    commits: bool = False,
) -> list[Change]:
    """Work out each git hook code hook install would write or remove, reading them all before anything is written.

    @param directories (Sequence[str]): the roots the hooks index; none means the current folder.
    @param remove (bool): take this working tree's line out instead of adding it.
    @param command (Sequence[str]): the command that runs the CLI.
    @param settings (Mapping[str, str]): the settings given as flags, passed on as the same flags.
    @param commits (bool): also record the roots' commits after indexing them.
    @return (list[Change]): one change per hook that exists or will.
    """
    secret = _secret(settings)
    if secret and not remove:
        raise ValidationError(
            f"--{secret.replace('_', '-')} holds a credential and the hook would store it; set "
            f"SELFGRAPH_{secret.upper()} in the environment git runs in instead",
            field=secret,
        )
    top, prefix, hooks = _git_hooks()
    if not remove:
        for directory in directories:
            if not Path(directory).is_dir():
                raise ValidationError(f"{directory!r} is not a directory", field="directories")
    line = None if remove else hook_line(command, settings, directories, top, prefix, commits)
    changes = []
    for name in _HOOKS:
        shown = f"{hooks}/{name}"
        old = _read(Path(shown), shown)
        new = merge_hook(old, line, top, shown)
        if new != old:
            _check_hook(Path(shown), shown, old)
        if old is not None or new is not None:
            changes.append(Change(name, Path(shown), shown, new, new != old))
    return changes


def apply_hooks(changes: Sequence[Change]) -> list[str]:
    """Write, make executable, or remove each changed hook, and describe every hook in one line.

    @param changes (Sequence[Change]): the planned changes.
    @return (list[str]): the output lines.
    """
    lines = []
    for c in changes:
        verb = "unchanged" if not c.changed else "removed" if c.text is None else "wrote"
        lines.append(f"{c.agent}: {verb} {c.shown}")
        if not c.changed:
            continue
        if c.text is None:
            c.path.unlink()
            continue
        c.path.parent.mkdir(parents=True, exist_ok=True)
        c.path.write_bytes(c.text.encode("utf-8"))
        c.path.chmod(c.path.stat().st_mode | 0o111)
    return lines


def install_llm() -> None:
    """Install the LLM extra into this interpreter from an empty folder.

    Running from an empty folder keeps a cloned repo's planted pip package or uv.toml from steering the install.
    A failed cleanup of that folder, such as an open file on Windows, is ignored so a finished install is not
    reported as failed.

    @return (None): nothing.
    """
    try:
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as neutral:
            subprocess.run([*pip_command(isolated=True), "selfgraph[llm]"], check=True, cwd=neutral)
    except (OSError, subprocess.CalledProcessError):
        raise ValidationError(
            "could not install the LLM extra; check the package installer and retry", code="missing_package"
        ) from None
