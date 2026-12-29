from __future__ import annotations

import os
import platform
from dataclasses import replace
from pathlib import Path
from typing import Any

from . import __version__
from ._install import (
    _can_start_node,
    _has_package,
    _writable,
    entry_states,
    server_command,
)
from ._ops import list_namespaces
from .errors import SelfGraphError, StoreError, install_command, internal_error, mask_uri, split_scheme, surface_hint
from .runtime import (
    _FILE_STORES,
    GraphSettings,
    _default_store_path,
    _kuzu_file,
    _legacy_file,
    build_graph,
    check_settings,
    ignored_settings,
    misspelt_env,
    misspelt_env_text,
    store_kind,
)

_EXTRAS = {
    "code": "tree_sitter",
    "falkordb": "falkordb",
    "kuzu": "kuzu",
    "ladybug": "ladybug",
    "llm": "litellm",
    "mcp": "mcp",
    "postgres": "asyncpg",
}
_INIT = "selfgraph init, with the same flags"


def _store_place(settings: GraphSettings) -> tuple[str, str | None]:
    """Name the store the settings open and where its data is.

    @param settings (GraphSettings): the resolved store configuration.
    @return (tuple[str, str | None]): the store name, and its file, local node folder, or URI as given, or None.
    """
    kind = _legacy_file(settings) or store_kind(settings)
    if settings.uri is not None:
        file = kind in _FILE_STORES and settings.uri != ":memory:" and not split_scheme(settings.uri)[0]
        return kind, os.path.abspath(os.path.expanduser(settings.uri)) if file else settings.uri
    if kind == "kuzu":
        return kind, _kuzu_file()
    return kind, _default_store_path(kind) if kind in (*_FILE_STORES, "hydradb") else None


def _check(name: str, status: str, detail: str, fix: str | None = None) -> dict[str, Any]:
    """One doctor row. @return (dict[str, Any]): name, status (ok, warn, or fail), detail, and fix."""
    return {"name": name, "status": status, "detail": detail, "fix": fix}


def _failed(name: str, exc: Exception, settings: GraphSettings, status: str = "fail") -> dict[str, Any]:
    """The row for a check that raised, worded as the CLI prints the error.

    @param name (str): the check.
    @param exc (Exception): the error.
    @param settings (GraphSettings): the settings whose URIs are masked in an unexpected error.
    @param status (str): the row's status.
    @return (dict[str, Any]): the row, with the error's hint as its fix.
    """
    coded = exc if isinstance(exc, SelfGraphError) else internal_error(exc, settings.uri, settings.llm_base_url)
    return _check(name, status, f"{coded.code}: {surface_hint(str(coded)).rstrip()}", coded.hint)


async def _store_checks(settings: GraphSettings) -> list[dict[str, Any]]:
    """Open the store read-only and read it once, and check that its file may be written; nothing is written or started.

    @param settings (GraphSettings): the validated settings.
    @return (list[dict[str, Any]]): the store row, and the writable row where it can be told without a write.
    """
    kind, place = _store_place(settings)
    where = f"{kind} at {mask_uri(place)}" if place else kind
    file = Path(place) if place and kind in _FILE_STORES and os.path.isabs(place) else None
    rows, found = [], None
    try:
        found = file.stat() if file else None
    except (FileNotFoundError, NotADirectoryError):
        pass
    except OSError:
        fix = f"make {str(file)!r} and its folder readable, or pass another --uri"
        return [_check("store", "fail", f"cannot read {str(file)!r}", fix)]
    if kind == "hydradb" and place and settings.uri is None:
        from .stores._local import _listening, node_port

        fresh = not os.path.exists(os.path.join(place, "auth-token"))
        try:
            running = not fresh and _listening(node_port(place), place)
        except StoreError as exc:
            return [_failed("store", exc, settings)]
        if not running:
            state = f"local HydraDB node in {place} is not {'set up yet' if fresh else 'running'}"
            if not settings.start_local:
                fix = "pass --start-local, or start the node yourself (docs/backends.md, The local HydraDB node)"
                return [_check("store", "fail", f"the {state}, and start_local is off", fix)]
            if not _can_start_node():
                fix = "install Docker, or pass --store sqlite"
                detail = f"the {state}, and no Docker or graph-node is on PATH to start it"
                return [_check("store", "fail", detail, fix)]
            return [_check("store", "warn", f"the {state}; the next command starts it", _INIT)]
    if file and (not found or (file.is_file() and not found.st_size)):
        module = _EXTRAS.get(kind)
        if module and not _has_package(module):
            detail = f"the {kind} store needs the {module} package, which is not installed"
            rows.append(_check("store", "fail", detail, install_command(kind)))
        else:
            rows.append(_check("store", "warn", f"{where} does not exist yet; the first write creates it", _INIT))
    else:
        kept = (
            "store",
            "uri",
            "auth",
            "auth_env",
            "database",
            "tenant",
            "sub_tenant",
            "namespace",
            "sqlite_busy_timeout",
        )
        opened = GraphSettings(read_only=True, start_local=False, telemetry=False)
        opened = replace(opened, **{key: getattr(settings, key) for key in kept})
        try:
            graph = build_graph(opened)
            try:
                await (list_namespaces(graph.store) if kind == "hydradb-cloud" else graph.namespaces())
            finally:
                await graph.close()
            rows.append(_check("store", "ok", f"{where} opens and reads"))
        except (SelfGraphError, OSError, RuntimeError) as exc:
            code = getattr(exc, "code", None)
            if code == "unsupported_read":
                rows.append(_check("store", "ok", f"{where} opens and reads"))
            elif code == "database_not_found" and kind == "falkordb":
                rows.append(_check("store", "warn", f"{where} has no graph yet; the first write creates it", _INIT))
            else:
                rows.append(_failed("store", exc, settings, "warn" if code == "store_locked" else "fail"))
    if settings.read_only:
        fix = "unset SELFGRAPH_READ_ONLY to write"
        rows.append(_check("writable", "warn", "SELFGRAPH_READ_ONLY is on, so every write fails", fix))
    elif file:
        writable = _writable(file, False) and (not found or _writable(file, True))
        fix = None if writable else f"make {str(file)!r} and its folder writable, or pass another --uri"
        detail = "the store file and its folder are writable" if writable else f"cannot write {str(file)!r}"
        rows.append(_check("writable", "ok" if writable else "fail", detail, fix))
    return rows


def _package_check(settings: GraphSettings) -> dict[str, Any]:
    """List the optional extras installed, warning when the MCP server or the configured LLM lacks its own.

    @param settings (GraphSettings): the settings.
    @return (dict[str, Any]): the row.
    """
    have = [extra for extra, module in _EXTRAS.items() if _has_package(module)]
    lack = [extra for extra in _EXTRAS if extra not in have]
    wanted = ["mcp", *(["llm"] if settings.llm_model or settings.llm_provider else [])]
    needed = [extra for extra in wanted if extra in lack]
    detail = f"installed: {', '.join(have) or 'none'}; not installed: {', '.join(lack) or 'none'}"
    return _check("extras", "warn" if needed else "ok", detail, install_command(*needed) if needed else None)


async def doctor_report(settings: GraphSettings) -> dict[str, Any]:
    """Check the install, the settings, the store, and each agent's config, writing nothing.

    @param settings (GraphSettings): the resolved settings, not yet validated.
    @return (dict[str, Any]): ok, False when a check failed, and checks, each with a name, status, detail, and fix.
    """
    rows = [_check("version", "ok", f"selfgraph {__version__} on Python {platform.python_version()}")]
    settings = replace(settings, **dict.fromkeys(ignored_settings(settings)))
    for name, meant in misspelt_env(settings.llm_api_key_env, auth_env=settings.auth_env):
        rows.append(_check("settings", "warn", misspelt_env_text(name, meant), f"rename {name} to {meant}"))
    try:
        valid = check_settings(settings)
        rows.append(_check("settings", "ok", "every setting is valid"))
    except (SelfGraphError, OSError, RuntimeError) as exc:
        valid = None
        rows.append(_failed("settings", exc, settings))
    rows.append(_package_check(settings))
    if valid is not None:
        rows += await _store_checks(valid)
    command, args = server_command()
    agents = entry_states(Path.cwd(), Path.home(), command, args)
    rows += [_check("agents", *row) for row in agents]
    if not agents:
        rows.append(_check("agents", "ok", "no agent config here starts selfgraph; selfgraph install AGENT adds it"))
    return {"ok": all(row["status"] != "fail" for row in rows), "checks": rows}
