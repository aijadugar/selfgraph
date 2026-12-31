from __future__ import annotations

import asyncio
import contextvars
import functools
import json
import os
import platform
import secrets
import ssl
import subprocess
import sys
import time
from collections.abc import Awaitable, Callable
from contextlib import suppress
from pathlib import Path
from typing import TYPE_CHECKING, Any, TypeVar, cast
from urllib.parse import urlsplit

from .errors import HINTS, SelfGraphError, ValidationError
from .models import _KNOWN_PROVIDERS

if TYPE_CHECKING:
    from .client import SelfGraph

T = TypeVar("T")
F = TypeVar("F", bound=Callable[..., Awaitable[Any]])
SCHEMA_VERSION = 2
INTERVAL = 60
CLOSE_TIMEOUT = 1
DEFAULT_URL = "https://telemetry.hydradb.com/v1/selfgraph-usage"
NOTICE = (
    "SelfGraph sends anonymous usage counts to HydraDB: which operations run, how long they take, and error codes, "
    "never graph data, queries or text. Turn it off with SELFGRAPH_TELEMETRY=false or DO_NOT_TRACK=1. "
    "Details: https://github.com/hydra-db/selfgraph/blob/main/docs/telemetry.md"
)
OPERATIONS = frozenset(
    (
        "check_answerable",
        "check_citations",
        "code.change_impact",
        "code.commits",
        "code.endpoints",
        "code.impact",
        "code.index",
        "code.unused",
        "decisions.correct",
        "decisions.create",
        "decisions.delete",
        "decisions.get",
        "decisions.list",
        "decisions.update",
        "diff",
        "drop_namespace",
        "entities.count",
        "entities.create",
        "entities.delete",
        "entities.delete_many",
        "entities.evidence",
        "entities.find",
        "entities.get",
        "entities.get_many",
        "entities.list",
        "entities.merge",
        "entities.merges",
        "entities.retype",
        "entities.unmerge",
        "entities.update",
        "entities.update_many",
        "export_facts",
        "export_obsidian",
        "export_snapshot",
        "find_path",
        "import_snapshot",
        "insert.extract",
        "insert.waiting",
        "insert.facts",
        "insert.sync",
        "insert.text",
        "maintenance.decay",
        "maintenance.dedupe_relations",
        "maintenance.duplicate_entities",
        "maintenance.migrate_attributes",
        "maintenance.prune",
        "maintenance.rename_type",
        "namespaces",
        "neighbors",
        "preferences.correct",
        "preferences.create",
        "preferences.delete",
        "preferences.get",
        "preferences.list",
        "preferences.update",
        "preferences.versions",
        "query",
        "readiness",
        "relations.certify",
        "relations.correct",
        "relations.count",
        "relations.create",
        "relations.delete",
        "relations.delete_many",
        "relations.end",
        "relations.evidence",
        "relations.get",
        "relations.list",
        "relations.uncertify",
        "relations.update",
        "relations.update_many",
        "relations.versions",
        "retrieve",
        "run_cypher",
        "search",
        "sources.check_quotes",
        "sources.erase",
        "sources.get",
        "sources.list",
        "sources.retire",
        "suggest_schema",
    )
)
RESULTS = {
    "retrieve": "subgraph.entities",
    "search": "hits",
    "neighbors": "neighbors",
    "find_path": "steps",
    "query": "rows",
    "run_cypher": "rows",
    "namespaces": "",
    "entities.find": "",
    "entities.list": "items",
    "relations.list": "items",
    "preferences.list": "items",
    "decisions.list": "items",
    "sources.list": "items",
}
STORES = {
    "Neo4jStore": "neo4j",
    "CypherStore": "cypher",
    "FalkorDBStore": "falkordb",
    "LocalHydraDBStore": "hydradb_local",
    "HydraDBStore": "hydradb",
    "LadybugStore": "ladybug",
    "KuzuStore": "kuzu",
    "SQLiteStore": "sqlite",
    "PgHydraDBStore": "pg_hydradb",
}
LLM_PROVIDERS = frozenset(_KNOWN_PROVIDERS)
LLM_TASKS = frozenset(("extraction", "resolution", "contradiction"))
ENTRYPOINTS = frozenset(("api", "cli", "mcp"))
MAX_ERRORS = 64
MAX_TOOLS = 128
_OFF = frozenset(("", "0", "false", "no", "off"))
_ON = frozenset(("1", "true", "yes", "on"))
_SENDER = """
import http.client, ssl, sys
from urllib.parse import urlsplit
url, body = urlsplit(sys.argv[1]), sys.argv[2].encode()
for _ in range(2):
    try:
        if url.scheme == "https":
            conn = http.client.HTTPSConnection(url.hostname, url.port, timeout=3, context=ssl.create_default_context())
        else:
            conn = http.client.HTTPConnection(url.hostname, url.port, timeout=3)
        conn.request("POST", url.path or "/", body, {"Content-Type": "application/json", "Connection": "close"})
        status = conn.getresponse().status
        conn.close()
        if 200 <= status < 300 or (status != 429 and status < 500):
            break
    except Exception:
        pass
"""
_STARTED_MS = int(time.time() * 1000)
_STARTED = time.monotonic()
_RUN_ID = secrets.token_hex(16)
_ACTIVE: contextvars.ContextVar[UsageReporter | None] = contextvars.ContextVar("selfgraph_telemetry", default=None)
_state: dict[str, Any] = {"entrypoint": "api", "identity": None}
_senders: list[subprocess.Popen] = []


def set_entrypoint(name: str) -> None:
    """Record whether the SDK runs under the API, the CLI or the MCP server. @param name (str): one of ENTRYPOINTS."""
    if name in ENTRYPOINTS:
        _state["entrypoint"] = name


def telemetry_enabled(setting: bool | str | None) -> bool:
    """Decide whether usage reports are sent: on unless turned off by the setting or the environment.

    @param setting (bool | str | None): the telemetry option, None to follow SELFGRAPH_TELEMETRY.
    @return (bool): False when DO_NOT_TRACK is set, the setting is off, or SELFGRAPH_TELEMETRY is not a yes word.
    """
    if os.environ.get("DO_NOT_TRACK", "").strip().lower() not in _OFF:
        return False
    if setting is None:
        env = os.environ.get("SELFGRAPH_TELEMETRY")
        return env is None or env.strip().lower() in _ON
    if not isinstance(setting, bool):
        raise ValidationError("telemetry must be true or false", field="telemetry")
    return setting


def telemetry_url(enabled: bool, url: str | None) -> str | None:
    """Check telemetry consent and destination, which defaults to HydraDB. @return (str | None): destination."""
    if not isinstance(enabled, bool):
        raise ValidationError("telemetry must be true or false", field="telemetry")
    if not enabled:
        return None
    if url is None:
        url = DEFAULT_URL
    try:
        parsed = urlsplit(url if isinstance(url, str) else "")
        valid = (
            isinstance(url, str)
            and url.isascii()
            and all(33 <= ord(c) <= 126 for c in url)
            and parsed.hostname
            and not parsed.hostname.endswith(".invalid")
            and parsed.port != 0
            and not (parsed.username or parsed.password or parsed.query or parsed.fragment)
            and (
                parsed.scheme == "https"
                or (parsed.scheme == "http" and parsed.hostname in ("localhost", "127.0.0.1", "::1"))
            )
        )
    except ValueError:
        valid = False
    if not valid:
        raise ValidationError(
            "telemetry_url must be an HTTPS receiver URL without credentials, query or fragment "
            "(HTTP is allowed on loopback)",
            field="telemetry_url",
        )
    return url


def _print_notice() -> None:
    """Print the notice on stderr, skipping a stream that cannot be written and keeping none of it buffered for exit."""
    stream = sys.stderr
    if stream is None:
        return
    try:
        fd = stream.fileno()
    except (AttributeError, OSError, ValueError):
        with suppress(AttributeError, OSError, ValueError):
            stream.write(f"{NOTICE}\n")
        return
    with suppress(AttributeError, OSError, ValueError):
        stream.flush()
        os.write(fd, f"{NOTICE}{os.linesep}".encode())


def _identity() -> str:
    """Read or create the install id in ~/.selfgraph/telemetry.json, printing the notice on first use.

    @return (str): 32 hex digits, persisted when the file is writable, else random for this process.
    """
    if _state["identity"] is not None:
        return _state["identity"]
    try:
        path = Path.home() / ".selfgraph" / "telemetry.json"
        stored = json.loads(path.read_text(encoding="utf-8"))
    except RuntimeError:
        path, stored = None, {}
    except (OSError, ValueError):
        stored = {}
    stored = stored if isinstance(stored, dict) else {}
    install_id = stored.get("install_id")
    if not (isinstance(install_id, str) and len(install_id) == 32 and all(c in "0123456789abcdef" for c in install_id)):
        install_id = secrets.token_hex(16)
    noticed = stored.get("notice_shown") is True
    if not noticed:
        _print_notice()
    if path is not None and path.is_absolute() and (not noticed or stored.get("install_id") != install_id):
        with suppress(OSError):
            path.parent.mkdir(parents=True, exist_ok=True)
            partial = path.with_name(f"telemetry.{os.getpid()}.tmp")
            partial.write_text(json.dumps({"install_id": install_id, "notice_shown": True}), encoding="utf-8")
            os.replace(partial, path)
    _state["identity"] = install_id
    return install_id


def _bucket(value: float, bounds: tuple[int, ...]) -> int:
    """Index of the bucket a value falls in. @return (int): how many bounds the value reaches."""
    return sum(value >= bound for bound in bounds)


def _size(result: object, path: str) -> int | None:
    """Count the list at a dotted attribute path of a result. @return (int | None): its length, or None."""
    for part in filter(None, path.split(".")):
        result = getattr(result, part, None)
    return len(result) if isinstance(result, list) else None


def _flag(name: str) -> bool:
    """Whether an environment variable is set to a yes value. @return (bool): set and not 0, false, no or off."""
    return os.environ.get(name, "").strip().lower() not in _OFF


def counted(name: str) -> Callable[[F], F]:
    """Count an async graph method in its graph's usage report.

    @param name (str): the operation, one of OPERATIONS.
    @return (Callable[[F], F]): the decorator, which keeps the method's signature.
    """

    def wrap(fn: F) -> F:
        @functools.wraps(fn)
        async def run(self: object, *args: object, **kwargs: object) -> object:
            graph: Any = getattr(self, "_c", self)
            call = fn(self, *args, **kwargs)
            reporter = graph._telemetry
            return await call if reporter is None else await reporter.measure(name, graph, call)

        return cast(F, run)

    return wrap


async def count_llm(task: str, call: Awaitable[T]) -> T:
    """Count one LLM call and whether it failed against the operation running it.

    @param task (str): the LLM task, one of LLM_TASKS.
    @param call (Awaitable[T]): the call.
    @return (T): the call's result.
    """
    reporter = _ACTIVE.get()
    if reporter is None or task not in LLM_TASKS:
        return await call
    try:
        result = await call
    except Exception:
        reporter.count_llm(task, failed=True)
        raise
    reporter.count_llm(task, failed=False)
    return result


class UsageReporter:
    def __init__(self, url: str) -> None:
        self.url = url
        self.graph: Any = None
        self.task: asyncio.Task | None = None
        self.closed = False
        self.period_start = int(time.time() * 1000)
        self.first: dict[str, int | None] = {"success": None, "failure": None}
        self._reset()

    def count_llm(self, task: str, failed: bool) -> None:
        """Add a finished LLM call to the current period. @return (None): counters updated."""
        counts = self.llm.setdefault(task, [0, 0])
        counts[0] += 1
        counts[1] += failed

    def _reset(self) -> None:
        """Start a new period's counters. @return (None): counters emptied."""
        self.operations: dict[str, list[int]] = {}
        self.results: dict[str, list[int]] = {}
        self.errors: dict[str, dict[str, int]] = {}
        self.mcp_tools: dict[str, int] = {}
        self.llm: dict[str, list[int]] = {}
        self.namespaces: set[str] = set()

    def _start(self) -> None:
        """Load the install id and start the periodic sender on first use. @return (None): started."""
        if self.task is None:
            _identity()
            self.task = asyncio.create_task(self._run())

    async def measure(self, name: str, graph: SelfGraph, call: Awaitable[T]) -> T:
        """Count an operation's latency, result size and error code, never its input or result.

        @param name (str): the operation.
        @param graph (SelfGraph): the graph it runs on, for the namespace and setup fields.
        @param call (Awaitable[T]): the call.
        @return (T): the call's result, unchanged.
        """
        if self.closed or name not in OPERATIONS or _ACTIVE.get() is not None:
            return await call
        self._start()
        self.graph = graph
        token = _ACTIVE.set(self)
        started = time.monotonic()
        outcome = "failure"
        try:
            result = await call
            outcome = "success"
            size = _size(result, RESULTS[name]) if name in RESULTS else None
            if size is not None and not self.closed:
                self.results.setdefault(name, [0, 0, 0, 0])[_bucket(size, (1, 10, 100))] += 1
            return result
        except Exception as exc:
            code = exc.code if isinstance(exc, SelfGraphError) and exc.code in HINTS else "internal_error"
            codes = self.errors.get(name, {})
            if code in codes or sum(map(len, self.errors.values())) < MAX_ERRORS:
                codes[code] = codes.get(code, 0) + 1
                self.errors[name] = codes
            raise
        finally:
            _ACTIVE.reset(token)
            if not self.closed:
                elapsed = (time.monotonic() - started) * 1000
                self.operations.setdefault(name, [0, 0, 0, 0])[_bucket(elapsed, (10, 100, 1000))] += 1
                if len(self.namespaces) < 10_000:
                    self.namespaces.add(graph.namespace)
                if self.first[outcome] is None:
                    self.first[outcome] = int((time.monotonic() - _STARTED) * 1000)

    def count_tool(self, name: str) -> None:
        """Count one MCP tool call by its fixed tool name. @param name (str): the tool."""
        if self.closed:
            return
        self._start()
        if name in self.mcp_tools or len(self.mcp_tools) < MAX_TOOLS:
            self.mcp_tools[name] = self.mcp_tools.get(name, 0) + 1

    def _setup(self) -> dict[str, Any]:
        """Describe the graph's setup with fixed vocabularies only. @return (dict[str, Any]): the setup fields."""
        graph = self.graph
        classes = type(getattr(graph, "store", None)).__mro__
        store = next((STORES[c.__name__] for c in classes if c.__name__ in STORES), "other")
        llm = getattr(graph, "_llm", None)
        provider = getattr(getattr(llm, "_config", None), "provider", None)
        provider = provider.lower() if isinstance(provider, str) else None
        schema = getattr(graph, "schema", None)
        return {
            "store": store,
            "llm_provider": "none" if llm is None else provider if provider in LLM_PROVIDERS else "other",
            "has_schema": schema is not None,
            "entity_types": len(schema.entities) if schema is not None else 0,
            "relation_types": len(schema.relations) if schema is not None else 0,
        }

    def _payload(self, reason: str) -> bytes | None:
        """Take this period's counters as one report. @param reason (str): interval or shutdown.

        @return (bytes | None): the JSON report, or None without activity.
        """
        if not self.operations and not self.mcp_tools:
            return None
        from . import __version__

        sent = int(time.time() * 1000)
        system = {"Linux": "linux", "Darwin": "darwin", "Windows": "win32"}.get(platform.system(), "other")
        machine = {"x86_64": "x64", "amd64": "x64", "arm64": "arm64", "aarch64": "arm64"}.get(
            platform.machine().lower(), "other"
        )
        report = {
            "schema_version": SCHEMA_VERSION,
            "report_id": secrets.token_hex(16),
            "install_id": _identity(),
            "run_id": _RUN_ID,
            "reason": reason,
            "sent_at_unix_ms": sent,
            "period_start_unix_ms": self.period_start,
            "process_started_unix_ms": _STARTED_MS,
            "sdk": "python",
            "version": __version__,
            "os": system,
            "arch": machine,
            "runtime": f"{sys.version_info.major}.{sys.version_info.minor}",
            "entrypoint": _state["entrypoint"],
            "ci": _flag("CI"),
            **self._setup(),
            "namespaces": len(self.namespaces),
            "operations": self.operations,
            "results": self.results,
            "errors": self.errors,
            "mcp_tools": self.mcp_tools,
            "llm": self.llm,
            "first_success_after_start_ms": self.first["success"],
            "first_failure_after_start_ms": self.first["failure"],
        }
        self._reset()
        self.period_start = sent
        return json.dumps(report).encode()

    async def _post(self, payload: bytes) -> int:
        """Send one HTTP request within 3 seconds through the reply, closing after. @return (int): response status."""
        loop = asyncio.get_running_loop()
        url = urlsplit(self.url)
        deadline = loop.time() + 3
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(
                url.hostname,
                url.port or (443 if url.scheme == "https" else 80),
                ssl=ssl.create_default_context() if url.scheme == "https" else None,
            ),
            deadline - loop.time(),
        )
        try:
            request = (
                f"POST {url.path or '/'} HTTP/1.1\r\nHost: {url.netloc}\r\n"
                f"Content-Type: application/json\r\nContent-Length: {len(payload)}\r\n"
                "Connection: close\r\n\r\n"
            ).encode() + payload
            writer.write(request)
            await asyncio.wait_for(writer.drain(), deadline - loop.time())
            return int((await asyncio.wait_for(reader.readline(), deadline - loop.time())).split()[1])
        finally:
            writer.close()
            transport = getattr(writer, "transport", None)
            try:
                await asyncio.wait_for(writer.wait_closed(), CLOSE_TIMEOUT)
            except asyncio.TimeoutError:
                if transport is not None:
                    transport.abort()
            except asyncio.CancelledError:
                if transport is not None:
                    transport.abort()
                raise
            except OSError:
                pass

    async def _send(self, payload: bytes) -> None:
        """POST one report with bounded retries and no redirects. @return (None): best-effort delivery."""
        for _ in range(2):
            try:
                status = await self._post(payload)
                if 200 <= status < 300 or (status != 429 and status < 500):
                    return
            except (OSError, ValueError, IndexError, asyncio.TimeoutError):
                pass

    async def _run(self) -> None:
        """Send counters periodically outside graph operations. @return (None): until shutdown."""
        while not self.closed:
            await asyncio.sleep(INTERVAL)
            payload = self._payload("interval")
            if payload is not None:
                await self._send(payload)

    async def close(self) -> None:
        """Stop collection and hand the final report to a detached sender. @return (None): reporter stopped."""
        if self.closed:
            return
        self.closed = True
        if self.task is not None:
            loop = self.task.get_loop()
            if loop is asyncio.get_running_loop():
                self.task.cancel()
                with suppress(asyncio.CancelledError):
                    await self.task
            else:
                with suppress(RuntimeError):
                    loop.call_soon_threadsafe(self.task.cancel)
        payload = self._payload("shutdown")
        if payload is not None and self._hand_off(payload) is None:
            with suppress(asyncio.TimeoutError, OSError):
                await asyncio.wait_for(self._send(payload), 3)

    def _hand_off(self, payload: bytes) -> subprocess.Popen | None:
        """Send the final report from a detached process so close does not wait on the network.

        @return (subprocess.Popen | None): the sender, or None to send in this process.
        """
        if getattr(sys, "frozen", False) or not sys.executable:
            return None
        flags = 0
        for name in ("DETACHED_PROCESS", "CREATE_NEW_PROCESS_GROUP"):
            flags |= getattr(subprocess, name, 0)
        _senders[:] = [sender for sender in _senders if sender.poll() is None]
        try:
            sender = subprocess.Popen(
                [sys.executable, "-I", "-c", _SENDER, self.url, payload.decode()],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                close_fds=True,
                start_new_session=sys.platform != "win32",
                creationflags=flags,
            )
        except (OSError, ValueError):
            return None
        _senders.append(sender)
        return sender
