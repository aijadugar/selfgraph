from __future__ import annotations

import asyncio
import getpass
import secrets
import shlex
import socket
import subprocess
import sys
import webbrowser
from collections.abc import Mapping
from dataclasses import replace
from pathlib import Path
from typing import TYPE_CHECKING, Any
from urllib.parse import unquote

from .. import _ops
from .._human import write_stderr
from .._install import _absolute_uri, agent_entries
from .._serde import L_CHUNK, L_EVIDENCE, L_SOURCE_VERSION, decode_source_version
from ..client import SelfGraph
from ..errors import ValidationError, mask_uri
from ..mcp import server as mcp_server
from ..models import Relation
from ..runtime import GraphSettings, _switch, check_settings, settings_from_env, to_jsonable

if TYPE_CHECKING:
    from starlette.types import ASGIApp, Message, Receive, Scope, Send


__all__ = ["build_app", "run_studio"]

STATIC = Path(__file__).resolve().parent / "static"
_HOST = "127.0.0.1"
_EVIDENCE_FIELDS = ("target_id", "source_id", "source_version", "quote")
_CHANGES = ("relations_retired", "relations_deleted", "entities_deleted", "entities_merged")
_EVER = "36500d"
_TOOLS = frozenset(
    {
        "certify_relation",
        "code_impact",
        "delete_entity",
        "delete_relation",
        "get_schema",
        "graph_diff",
        "insert_facts",
        "list_decisions",
        "list_namespaces",
        "list_preferences",
        "list_relations",
        "maintenance_prune",
        "relation_evidence",
        "retrieve",
        "uncertify_relation",
        "unmerge_entity",
        "upsert_text",
        "use_namespace",
    }
)
_HEADERS = {
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
    "worker-src blob:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
}


def _source_text(chunks: list[dict[str, Any]]) -> str:
    """Join a source version's stored passages into its text, dropping the overlap between neighbours.

    @param chunks (list[dict[str, Any]]): the stored passages of one version.
    @return (str): the source text.
    """
    text, end = "", None
    for chunk in sorted(chunks, key=lambda c: c["index"]):
        start, body = chunk.get("start_offset"), chunk["text"]
        if end is None or start is None:
            text += ("\n" if text else "") + body
        else:
            text += ("\n" if start > end else "") + body[max(0, end - start) :]
        end = chunk.get("end_offset")
    return text


async def _every_relation(
    graph: SelfGraph, *, at: _ops.AsOf | None = None, include_invalidated: bool = False
) -> list[Relation]:
    """Read every relation at once, since a paged read of past or retired relations reads them all for each page.

    @param graph (SelfGraph): the graph.
    @param at (AsOf | None): the time to read at.
    @param include_invalidated (bool): include retired relations.
    @return (list[Relation]): the relations, in id order.
    """
    return await _ops.list_relations(
        await graph._reader(),
        graph.namespace,
        from_entity=None,
        type=None,
        to_entity=None,
        skip=0,
        limit=sys.maxsize,
        at=at,
        include_invalidated=include_invalidated,
    )


async def _records() -> dict[str, Any]:
    """Read the whole namespace in one pass, from any store, without the raw call sites of a code index.

    @return (dict[str, Any]): entities, relations with the retired ones, what was retired, deleted, or merged, source
        versions, their texts by version id, and evidence records.
    """
    graph = await mcp_server._graph_handle()
    reader, ns = await graph._reader(), graph.namespace

    async def nodes(label: str) -> list[dict[str, Any]]:
        return [node async for page in _ops.scan_nodes(reader, ns, label) for node in page]

    rows = [n for n in await nodes(L_EVIDENCE) if not _ops.is_hand(n)]
    evidence = [n for n in rows if not n["target_id"].startswith("callsite:")]
    passages: dict[str, list[dict[str, Any]]] = {}
    for chunk in await nodes(L_CHUNK):
        passages.setdefault(chunk["id"].rpartition(":chunk:")[0], []).append(chunk)
    relations = await _every_relation(graph, include_invalidated=True)
    call_sites = {r.id for r in relations if r.type == "CALL_SITE"}
    changes = await graph.diff(_EVER)

    def kept(rows: list[Any]) -> list[Any]:
        return [to_jsonable(row) for row in rows if row.id not in call_sites and not row.id.startswith("callsite:")]

    return {
        "entities": kept([entity async for entity in graph.entities.iterate()]),
        "relations": kept(relations),
        "changes": {key: kept(getattr(changes, key)) for key in _CHANGES},
        "versions": [to_jsonable(decode_source_version(node)) for node in await nodes(L_SOURCE_VERSION)],
        "texts": {version: _source_text(chunks) for version, chunks in passages.items()},
        "evidence": [
            {key: node.get(key) for key in _EVIDENCE_FIELDS} for node in evidence if node["target_id"] not in call_sites
        ],
    }


async def _true_on(time: str) -> dict[str, Any]:
    """Read the relations and preferences true at a time in one pass, without the raw call sites of a code index.

    @param time (str): the time, as as_of takes it.
    @return (dict[str, Any]): the relations and the preferences.
    """
    graph = await mcp_server._graph_handle()
    at = await graph._read_at(time, None)
    held = await _every_relation(graph, at=at)
    preferences = await _ops.preferences_as_of(await graph._reader(), graph.namespace, at)
    return {
        "relations": [to_jsonable(r) for r in held if r.type != "CALL_SITE"],
        "preferences": [to_jsonable(p) for p in preferences],
    }


def _person(project: Path) -> str:
    """The name a certification made in Studio records: the project's git user, else the account name.

    @param project (Path): the folder Studio runs in.
    @return (str): the name.
    """
    try:
        command = ["git", "config", "user.name"]
        found = subprocess.run(command, capture_output=True, text=True, cwd=project, check=False).stdout.strip()
    except OSError:
        found = ""
    return found or getpass.getuser()


def _agents(settings: GraphSettings, project: Path) -> dict[str, Any]:
    """Which agents use this graph, and the command that connects one to it, with no credential in it.

    @param settings (GraphSettings): the settings Studio runs with.
    @param project (Path): the folder Studio runs in.
    @return (dict[str, Any]): the install command without an agent name, and each agent as same, other, or none.
    """
    named = {"store": settings.store, "uri": settings.uri, "database": settings.database}
    given = _absolute_uri({k: v for k, v in named.items() if v}, project)
    if "uri" in given and mask_uri(given["uri"]) != given["uri"]:
        del given["uri"]
    if settings.namespace != "default":
        given["namespace"] = settings.namespace
    given["namespace_from"] = settings.namespace_from or "off"

    def place(entry: dict[str, str]) -> tuple[str | None, ...]:
        return (
            (entry.get("store") or "hydradb").lower(),
            entry.get("uri"),
            entry.get("database"),
            entry.get("namespace") or "default",
            entry.get("namespace_from") or "off",
        )

    entries = agent_entries(project, Path.home())
    flags = [part for key, value in given.items() for part in (f"--{key.replace('_', '-')}", value)]
    return {
        "install": shlex.join(["selfgraph", *flags, "install"]),
        "agents": {
            name: "none" if entry is None else "same" if place(entry) == place(given) else "other"
            for name, entry in entries.items()
        },
    }


def _foreign_call(headers: Mapping[str, str]) -> tuple[int, str] | None:
    """Why an API call is refused: another origin sent it, or its body is not JSON, which a form can post unasked.

    @param headers (Headers): the request headers, whose Host was already checked to be loopback.
    @return (tuple[int, str] | None): the status and message, or None to serve the call.
    """
    if headers.get("origin") != f"http://{headers.get('host')}":
        return 403, "Studio takes API calls only from its own page"
    if headers.get("content-type", "").split(";")[0].strip().lower() != "application/json":
        return 415, "Studio takes API calls only as application/json"
    return None


def build_app(token: str) -> ASGIApp:
    """Create the Studio web app over the configured MCP tools. Requires selfgraph[mcp].

    @param token (str): the secret every API call carries as a bearer token, which the page reads from its link.
    @return (Starlette): the app.
    """
    from starlette.applications import Starlette
    from starlette.requests import Request
    from starlette.responses import JSONResponse, Response
    from starlette.routing import Mount, Route
    from starlette.staticfiles import StaticFiles

    tools = mcp_server.build_server("selfgraph-studio")
    project = Path.cwd()

    switching = asyncio.Lock()

    async def stale(request: Request) -> Response | None:
        shown = request.headers.get("x-selfgraph-namespace")
        if shown is None:
            return None
        current = (await mcp_server._graph_handle()).namespace
        if unquote(shown) == current:
            return None
        return JSONResponse(
            {"error": f"another Studio tab opened the namespace {current}; reload this page to follow it"}, 409
        )

    async def index(request: Request) -> Response:
        return Response((STATIC / "index.html").read_bytes(), media_type="text/html")

    async def meta(request: Request) -> Response:
        if refused := await stale(request):
            return refused
        settings = mcp_server._state.settings or settings_from_env()
        graph = await mcp_server._graph_handle()
        return JSONResponse(
            {
                "project": project.name,
                "store": type(graph.store).__name__,
                "namespace": graph.namespace,
                "read_only": bool(_switch(settings.read_only)),
                "contradiction": "supersede" if graph.tiers["contradiction"] == "llm" else graph.tiers["contradiction"],
                "person": _person(project),
                **_agents(settings, project),
            }
        )

    async def generation(request: Request) -> Response:
        if refused := await stale(request):
            return refused
        graph = await mcp_server._graph_handle()
        return JSONResponse({"generation": await _ops.write_generation(await graph._reader(), graph.namespace)})

    async def records(request: Request) -> Response:
        time = (await request.json()).get("as_of") if await request.body() else None
        if refused := await stale(request):
            return refused
        return JSONResponse(await (_true_on(time) if time else _records()))

    async def tool(request: Request) -> Response:
        body = await request.json()
        name = body.get("name") if isinstance(body, dict) else None
        if name not in _TOOLS:
            return JSONResponse({"error": f"Studio does not serve the tool {name}"}, 403)
        async with switching:
            if refused := await stale(request):
                return refused
            result = await tools.call_tool(name, body.get("args") or {})
        structured = getattr(result, "structured_content", None)
        if structured is None:
            structured = getattr(result, "structuredContent", None)
        return JSONResponse(structured)

    api = [
        Route("/api/meta", meta, methods=["POST"]),
        Route("/api/generation", generation, methods=["POST"]),
        Route("/api/records", records, methods=["POST"]),
        Route("/api/tool", tool, methods=["POST"]),
    ]
    app = Starlette(routes=[Route("/", index), *api, Mount("/", StaticFiles(directory=STATIC))])

    async def guarded(scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            return await app(scope, receive, send)
        request = Request(scope)
        api = scope["path"].startswith("/api/")
        refusal = mcp_server._http_refusal(dict(request.headers), True, token if api else None)
        if refusal is not None and refusal[0] == 401:
            refusal = 401, "open the link that selfgraph studio printed"
        if refusal is None and api:
            refusal = _foreign_call(request.headers)

        async def send_with_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                extra = [(k.lower().encode(), v.encode()) for k, v in _HEADERS.items()]
                message = {**message, "headers": [*message["headers"], *extra]}
            await send(message)

        if refusal is not None:
            return await JSONResponse({"error": refusal[1]}, refusal[0])(scope, receive, send_with_headers)
        await app(scope, receive, send_with_headers)

    return guarded


def _listen(port: int) -> socket.socket:
    """Bind the port before anything opens, so a taken port fails with a coded error instead of a dead link.

    @param port (int): the port.
    @return (socket.socket): the bound socket.
    """
    bound = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    if sys.platform != "win32":
        bound.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    try:
        bound.bind((_HOST, port))
    except OSError as exc:
        bound.close()
        raise ValidationError(
            f"port {port} on {_HOST} is not available: {exc.strerror}; pass another --port",
            code="invalid_setting",
            field="port",
        ) from exc
    return bound


async def _serve(settings: GraphSettings, port: int, open_browser: bool) -> None:
    """Serve Studio on loopback until interrupted, printing its link once the store opens.

    @param settings (GraphSettings): the checked backend settings.
    @param port (int): the port.
    @param open_browser (bool): whether to open the link in the default browser.
    @return (None): nothing.
    """
    await mcp_server.configure(settings)
    token = secrets.token_urlsafe(24)
    app = build_app(token)
    import uvicorn

    bound = _listen(port)
    try:
        await mcp_server._graph_handle()
        link = f"http://{_HOST}:{port}/#token={token}"
        write_stderr(f"selfgraph studio: {link}")
        if open_browser:
            asyncio.get_running_loop().call_later(0.5, webbrowser.open, link)
        await uvicorn.Server(uvicorn.Config(app, log_level="warning")).serve(sockets=[bound])
    finally:
        bound.close()
        await mcp_server.close()


def run_studio(settings: GraphSettings | None = None, *, port: int | str = 4747, open_browser: bool = True) -> None:
    """Serve SelfGraph Studio, the local web app for reading and repairing a graph, on 127.0.0.1 (blocks).

    @param settings (GraphSettings | None): the backend settings, or None to read the environment.
    @param port (int | str): the port.
    @param open_browser (bool): whether to open Studio in the default browser.
    """
    checked = replace(check_settings(settings or settings_from_env()), tools="all")
    _, number, _ = mcp_server._http_options(_HOST, port, None)
    asyncio.run(_serve(checked, number, open_browser))
