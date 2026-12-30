from __future__ import annotations

import asyncio
import errno
import gc
import io
import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
import uuid
import warnings
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import pytest

from selfgraph import SelfGraph, SelfGraphError, SyncSelfGraph, ValidationError, _telemetry
from selfgraph._telemetry import (
    LLM_PROVIDERS,
    NOTICE,
    OPERATIONS,
    STORES,
    UsageReporter,
    count_llm,
    telemetry_url,
)
from selfgraph._tracing import traced
from selfgraph.cli import build_parser
from selfgraph.runtime import build_graph, settings_from_env
from selfgraph.stores import SQLiteStore

PRIVATE = "PRIVATE_NAME_QUERY_PROMPT_PATH_PASSWORD"
KEYS = [
    "schema_version",
    "report_id",
    "install_id",
    "run_id",
    "reason",
    "sent_at_unix_ms",
    "period_start_unix_ms",
    "process_started_unix_ms",
    "sdk",
    "version",
    "os",
    "arch",
    "runtime",
    "entrypoint",
    "ci",
    "store",
    "llm_provider",
    "has_schema",
    "entity_types",
    "relation_types",
    "namespaces",
    "operations",
    "results",
    "errors",
    "mcp_tools",
    "llm",
    "first_success_after_start_ms",
    "first_failure_after_start_ms",
]
HEX32 = re.compile(r"[0-9a-f]{32}")


@pytest.fixture
def receiver():
    reports, statuses = [], []
    own = f"/{uuid.uuid4().hex}/usage"

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            report = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if self.path != own:
                self.send_error(404)
                return
            reports.append(report)
            self.send_response(statuses.pop(0) if statuses else 202)
            self.send_header("Content-Length", "0")
            self.send_header("Location", "/redirected")
            self.end_headers()

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}{own}", reports, statuses
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


@pytest.fixture(autouse=True)
def senders_finish(request, monkeypatch):
    if "detached" in request.fixturenames:
        return
    hand_off = UsageReporter._hand_off

    def finished(self, payload):
        sender = hand_off(self, payload)
        if sender is not None:
            sender.wait(30)
        return sender

    monkeypatch.setattr(UsageReporter, "_hand_off", finished)


def arrived(reports, count):
    deadline = time.monotonic() + 30
    while len(reports) < count and time.monotonic() < deadline:
        time.sleep(0.05)
    return reports


@pytest.fixture
def home(tmp_path, monkeypatch):
    monkeypatch.delenv("DO_NOT_TRACK", raising=False)
    monkeypatch.delenv("SELFGRAPH_TELEMETRY", raising=False)
    monkeypatch.delenv("CI", raising=False)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setitem(_telemetry._state, "identity", None)
    monkeypatch.setitem(_telemetry._state, "entrypoint", "api")
    return tmp_path


def fake_graph():
    return SimpleNamespace(namespace="default", store=None, schema=None, _llm=None)


class _FakeTransport:
    def __init__(self):
        self.aborted = False

    def abort(self):
        self.aborted = True


class _FakeWriter:
    def __init__(self, drain_error=None, wait_closed_error=None, wait_closed_delay=0):
        self.written = b""
        self.closed = False
        self.wait_closed_calls = 0
        self.transport = _FakeTransport()
        self._drain_error = drain_error
        self._wait_closed_error = wait_closed_error
        self._wait_closed_delay = wait_closed_delay

    def write(self, data):
        self.written += data

    async def drain(self):
        if self._drain_error is not None:
            raise self._drain_error

    def close(self):
        self.closed = True

    async def wait_closed(self):
        self.wait_closed_calls += 1
        if self._wait_closed_delay:
            await asyncio.sleep(self._wait_closed_delay)
        if self._wait_closed_error is not None:
            raise self._wait_closed_error


class _BlockedWaitClosedWriter(_FakeWriter):
    def __init__(self):
        super().__init__()
        self.wait_closed_started = asyncio.Event()

    async def wait_closed(self):
        self.wait_closed_calls += 1
        self.wait_closed_started.set()
        await asyncio.Event().wait()


class _FakeReader:
    def __init__(self, line=b"HTTP/1.1 204 No Content\r\n", error=None, hang=False, delay=0):
        self._line = line
        self._error = error
        self._hang = hang
        self._delay = delay

    async def readline(self):
        if self._delay:
            await asyncio.sleep(self._delay)
        if self._hang:
            await asyncio.sleep(60)
        if self._error is not None:
            raise self._error
        return self._line


def _install_fake_connection(monkeypatch, reader, writer):
    async def open_connection(*args, **kwargs):
        return reader, writer

    monkeypatch.setattr(asyncio, "open_connection", open_connection)


async def use(graph):
    await graph.insert.facts({"entities": [{"type": "Person", "name": "Ada"}]})
    await graph.search("Ada")
    with pytest.raises(ValidationError):
        await graph.search("")
    await graph.entities.get("person:ada")


def test_telemetry_is_on_by_default_and_reports_every_v2_field(receiver, home, capsys):
    url, reports, _ = receiver

    async def check():
        graph = SelfGraph(SQLiteStore(":memory:"), telemetry_url=url)
        assert graph._telemetry is not None
        await use(graph)
        assert reports == []
        await graph.close()

    asyncio.run(check())
    assert len(reports) == 1
    report = reports[0]
    assert list(report) == KEYS
    assert report["schema_version"] == 2 and report["reason"] == "shutdown"
    assert all(HEX32.fullmatch(report[key]) for key in ("report_id", "install_id", "run_id"))
    assert report["sdk"] == "python" and report["entrypoint"] == "api" and report["ci"] is False
    assert report["os"] in ("linux", "darwin", "win32", "other") and report["arch"] in ("x64", "arm64", "other")
    assert re.fullmatch(r"\d+\.\d+", report["runtime"])
    assert report["store"] == "sqlite" and report["llm_provider"] == "none"
    assert report["has_schema"] is False and report["entity_types"] == 0 and report["relation_types"] == 0
    assert report["namespaces"] == 1
    assert set(report["operations"]) == {"insert.facts", "search", "entities.get"}
    assert sum(report["operations"]["search"]) == 2
    assert report["results"] == {"search": [0, 1, 0, 0]}
    assert report["errors"] == {"search": {"invalid_argument": 1}}
    assert report["mcp_tools"] == {} and report["llm"] == {}
    assert isinstance(report["first_success_after_start_ms"], int)
    assert isinstance(report["first_failure_after_start_ms"], int)
    assert report["process_started_unix_ms"] <= report["period_start_unix_ms"] <= report["sent_at_unix_ms"]
    out, err = capsys.readouterr()
    assert out == "" and NOTICE in err


@pytest.mark.parametrize("off", ["option", "env", "do_not_track"])
def test_telemetry_turns_off_without_a_worker_or_a_request(receiver, home, monkeypatch, off):
    url, reports, _ = receiver
    if off == "env":
        monkeypatch.setenv("SELFGRAPH_TELEMETRY", "false")
    if off == "do_not_track":
        monkeypatch.setenv("DO_NOT_TRACK", "1")

    async def check():
        before = asyncio.all_tasks()
        options = {"telemetry": False} if off == "option" else {}
        graph = SelfGraph(SQLiteStore(":memory:"), telemetry_url=url, **options)
        await use(graph)
        await graph.close()
        assert graph._telemetry is None
        assert asyncio.all_tasks() == before

    asyncio.run(check())
    assert reports == []
    assert not (home / ".selfgraph" / "telemetry.json").exists()


def test_do_not_track_overrides_an_explicit_true(home, monkeypatch):
    monkeypatch.setenv("DO_NOT_TRACK", "true")
    assert SelfGraph(SQLiteStore(":memory:"), telemetry=True)._telemetry is None


def test_the_notice_prints_once_per_machine_on_stderr_and_the_install_id_persists(receiver, home, capsys, monkeypatch):
    url, reports, _ = receiver

    async def session():
        graph = SelfGraph(SQLiteStore(":memory:"), telemetry_url=url)
        await graph.search("Ada")
        await graph.close()

    asyncio.run(session())
    first = capsys.readouterr()
    stored = json.loads((home / ".selfgraph" / "telemetry.json").read_text())
    monkeypatch.setitem(_telemetry._state, "identity", None)
    asyncio.run(session())
    second = capsys.readouterr()
    assert first.err.count(NOTICE) == 1 and second.err == "" and first.out == second.out == ""
    assert stored == {"install_id": reports[0]["install_id"], "notice_shown": True}
    assert reports[0]["install_id"] == reports[1]["install_id"]


class Unwritable(io.TextIOBase):
    def write(self, text):
        raise OSError(errno.EINVAL, "Invalid argument")


class Writeless:
    pass


@pytest.mark.parametrize("stream", ["closed", "unwritable", "writeless", "missing"])
def test_an_unwritable_stderr_skips_the_notice_and_graph_calls_still_work(receiver, home, monkeypatch, capsys, stream):
    url, reports, _ = receiver
    closed = io.StringIO()
    closed.close()
    streams = {"closed": closed, "unwritable": Unwritable(), "writeless": Writeless(), "missing": None}
    monkeypatch.setattr(sys, "stderr", streams[stream])

    async def session():
        graph = SelfGraph(SQLiteStore(":memory:"), telemetry_url=url)
        await graph.insert.facts({"entities": [{"type": "Person", "name": "Ada"}]})
        assert [hit.id for hit in (await graph.search("Ada")).hits] == ["person:ada"]
        await graph.close()

    asyncio.run(session())
    assert len(reports) == 1 and reports[0]["errors"] == {}
    assert sum(reports[0]["operations"]["search"]) == 1
    assert NOTICE not in capsys.readouterr().out


def test_a_process_whose_stderr_pipe_is_closed_runs_and_exits_zero(receiver, tmp_path):
    url, reports, _ = receiver
    src = os.path.dirname(os.path.dirname(os.path.abspath(_telemetry.__file__)))
    env = {k: v for k, v in os.environ.items() if k not in ("DO_NOT_TRACK", "SELFGRAPH_TELEMETRY", "CI")}
    env.update({"PYTHONPATH": src, "HOME": str(tmp_path), "USERPROFILE": str(tmp_path)})
    child = (
        "import asyncio, sys\n"
        "from selfgraph import SelfGraph, SQLiteStore\n"
        "sys.stdin.read()\n"
        "async def main():\n"
        f"    graph = SelfGraph(SQLiteStore(':memory:'), telemetry_url={url!r})\n"
        "    await graph.search('Ada')\n"
        "    await graph.close()\n"
        "    print('ok')\n"
        "asyncio.run(main())\n"
    )
    proc = subprocess.Popen(
        [sys.executable, "-c", child], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env
    )
    proc.stderr.close()
    proc.stderr = None
    out, _ = proc.communicate(b"", timeout=120)
    assert (proc.returncode, out.decode().strip()) == (0, "ok")
    assert len(arrived(reports, 1)) == 1 and reports[0]["errors"] == {}


def test_an_unwritable_home_falls_back_to_a_process_install_id(receiver, home, monkeypatch, capsys):
    url, reports, _ = receiver
    blocked = home / "file"
    blocked.write_text("")
    monkeypatch.setenv("HOME", str(blocked))

    async def session():
        graph = SelfGraph(SQLiteStore(":memory:"), telemetry_url=url)
        await graph.search("Ada")
        await graph.close()

    asyncio.run(session())
    monkeypatch.setitem(_telemetry._state, "identity", None)
    asyncio.run(session())
    assert len(reports) == 2 and all(HEX32.fullmatch(r["install_id"]) for r in reports)
    assert reports[0]["install_id"] != reports[1]["install_id"]
    assert capsys.readouterr().err.count(NOTICE) == 2


def test_an_unresolvable_home_keeps_graph_calls_working(receiver, home, monkeypatch):
    url, reports, _ = receiver

    def no_home():
        raise RuntimeError("Could not determine home directory.")

    monkeypatch.setattr(_telemetry.Path, "home", staticmethod(no_home))

    async def session():
        graph = SelfGraph(SQLiteStore(":memory:"), telemetry_url=url)
        await graph.search("Ada")
        await graph.close()

    asyncio.run(session())
    assert len(reports) == 1 and HEX32.fullmatch(reports[0]["install_id"])
    assert not (home / ".selfgraph").exists()


def test_the_report_carries_no_private_data(receiver, home):
    url, reports, _ = receiver

    async def check():
        graph = SelfGraph(SQLiteStore(":memory:"), namespace=PRIVATE, telemetry_url=url)
        await graph.insert.facts({"entities": [{"type": "Person", "name": PRIVATE}]})
        await graph.search(PRIVATE)
        with pytest.raises(SelfGraphError):
            await graph.run_cypher(f"MATCH (n:{PRIVATE}) RETURN n")
        await graph.close()

    asyncio.run(check())
    assert len(reports) == 1 and PRIVATE not in json.dumps(reports)
    assert set(reports[0]["errors"]) == {"run_cypher"}


@pytest.mark.parametrize("statuses,attempts", [([503, 202], 2), ([429, 202], 2), ([400], 1), ([302], 1)])
def test_telemetry_delivery_retries_only_transient_failures_with_the_same_report_id(receiver, home, statuses, attempts):
    url, reports, responses = receiver
    responses.extend(statuses)

    async def check():
        reporter = UsageReporter(url)
        assert await reporter.measure("retrieve", fake_graph(), asyncio.sleep(0, result=42)) == 42
        await reporter.close()

    asyncio.run(check())
    assert len(reports) == attempts
    assert all(report == reports[0] for report in reports)


def test_telemetry_failed_receiver_does_not_fail_graph(receiver, home):
    url, _, statuses = receiver
    statuses.extend([503, 503])

    async def check():
        reporter = UsageReporter(url)
        result = object()
        assert await reporter.measure("retrieve", fake_graph(), asyncio.sleep(0, result=result)) is result
        await reporter.close()
        assert reporter.task.done()

    asyncio.run(check())


def test_post_awaits_wait_closed_on_success(monkeypatch):
    writer = _FakeWriter()
    _install_fake_connection(monkeypatch, _FakeReader(), writer)

    async def check():
        reporter = UsageReporter("http://127.0.0.1/usage")
        assert await reporter._post(b"{}") == 204

    asyncio.run(check())
    assert writer.closed and writer.wait_closed_calls == 1
    assert writer.written.startswith(b"POST /usage HTTP/1.1\r\n")


@pytest.mark.parametrize("kind", ["readline_error", "malformed_response", "drain_error"])
def test_post_awaits_wait_closed_on_failure(monkeypatch, kind):
    writer = _FakeWriter(drain_error=OSError("reset") if kind == "drain_error" else None)
    reader = _FakeReader(
        line=b"garbage\r\n" if kind == "malformed_response" else b"HTTP/1.1 204 No Content\r\n",
        error=OSError("reset") if kind == "readline_error" else None,
    )
    _install_fake_connection(monkeypatch, reader, writer)
    expected = IndexError if kind == "malformed_response" else OSError

    async def check():
        reporter = UsageReporter("http://127.0.0.1/usage")
        with pytest.raises(expected):
            await reporter._post(b"{}")

    asyncio.run(check())
    assert writer.closed and writer.wait_closed_calls == 1


def test_post_awaits_wait_closed_on_timeout(monkeypatch):
    writer = _FakeWriter()
    _install_fake_connection(monkeypatch, _FakeReader(hang=True), writer)

    async def check():
        reporter = UsageReporter("http://127.0.0.1/usage")
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(reporter._post(b"{}"), 0.1)

    asyncio.run(check())
    assert writer.closed and writer.wait_closed_calls == 1


def test_post_suppresses_a_wait_closed_error(monkeypatch):
    writer = _FakeWriter(wait_closed_error=OSError("reset"))
    _install_fake_connection(monkeypatch, _FakeReader(), writer)

    async def check():
        reporter = UsageReporter("http://127.0.0.1/usage")
        assert await reporter._post(b"{}") == 204

    asyncio.run(check())
    assert writer.closed and writer.wait_closed_calls == 1


def test_post_timeout_is_bounded_when_wait_closed_stalls(monkeypatch):
    writer = _FakeWriter(wait_closed_delay=60)
    _install_fake_connection(monkeypatch, _FakeReader(hang=True), writer)
    monkeypatch.setattr(_telemetry, "CLOSE_TIMEOUT", 0.05)

    async def check():
        reporter = UsageReporter("http://127.0.0.1/usage")
        started = time.monotonic()
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(reporter._post(b"{}"), 0.1)
        assert time.monotonic() - started < 1

    asyncio.run(check())
    assert writer.closed and writer.wait_closed_calls == 1
    assert writer.transport.aborted


def test_post_aborts_the_transport_when_wait_closed_is_cancelled(monkeypatch):
    writer = _BlockedWaitClosedWriter()
    _install_fake_connection(monkeypatch, _FakeReader(), writer)
    monkeypatch.setattr(_telemetry, "CLOSE_TIMEOUT", 60)

    async def check():
        reporter = UsageReporter("http://127.0.0.1/usage")
        send = asyncio.create_task(reporter._post(b"{}"))
        await asyncio.wait_for(writer.wait_closed_started.wait(), 5)
        send.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(send, 5)
        assert writer.closed and writer.wait_closed_calls == 1
        assert writer.transport.aborted

    asyncio.run(check())


def test_a_late_reply_and_a_hanging_close_send_one_request(monkeypatch):
    writers = []

    async def open_connection(*args, **kwargs):
        writer = _BlockedWaitClosedWriter()
        writers.append(writer)
        return _FakeReader(delay=2.5), writer

    monkeypatch.setattr(asyncio, "open_connection", open_connection)

    async def check():
        reporter = UsageReporter("http://127.0.0.1/usage")
        started = time.monotonic()
        await reporter._send(b"{}")
        return time.monotonic() - started

    elapsed = asyncio.run(check())
    assert len(writers) == 1
    assert writers[0].written.startswith(b"POST /usage HTTP/1.1\r\n")
    assert writers[0].transport.aborted
    assert elapsed >= 2.5


def test_shutdown_is_bounded_when_wait_closed_stalls(home, monkeypatch):
    writer = _FakeWriter(wait_closed_delay=60)
    _install_fake_connection(monkeypatch, _FakeReader(), writer)
    monkeypatch.setattr(_telemetry, "CLOSE_TIMEOUT", 0.05)

    async def check():
        reporter = UsageReporter("http://127.0.0.1/usage")
        monkeypatch.setattr(reporter, "_hand_off", lambda payload: None)
        assert await reporter.measure("retrieve", fake_graph(), asyncio.sleep(0, result=42)) == 42
        started = time.monotonic()
        await asyncio.wait_for(reporter.close(), 1)
        assert time.monotonic() - started < 1
        assert reporter.task.done()

    asyncio.run(check())
    assert writer.closed and writer.wait_closed_calls == 1
    assert writer.transport.aborted


def test_closing_a_reporter_after_sending_emits_no_unclosed_transport_warnings(receiver, home, monkeypatch):
    url, reports, _ = receiver
    real_open_connection = asyncio.open_connection
    writers, wait_closed_calls = [], []

    async def recording_open_connection(*args, **kwargs):
        reader, writer = await real_open_connection(*args, **kwargs)
        writers.append(writer)
        original_wait_closed = writer.wait_closed

        async def wait_closed():
            wait_closed_calls.append(True)
            await original_wait_closed()

        writer.wait_closed = wait_closed
        return reader, writer

    monkeypatch.setattr(asyncio, "open_connection", recording_open_connection)

    async def check():
        reporter = UsageReporter(url)
        monkeypatch.setattr(reporter, "_hand_off", lambda payload: None)
        assert await reporter.measure("retrieve", fake_graph(), asyncio.sleep(0, result=42)) == 42
        await reporter.close()
        assert writers and all(writer.is_closing() for writer in writers)

    gc.collect()
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        asyncio.run(check())
        gc.collect()
    assert len(reports) == 1
    assert len(wait_closed_calls) == len(writers) == 1
    assert not [
        warning
        for warning in caught
        if issubclass(warning.category, ResourceWarning) or "unclosed" in str(warning.message).lower()
    ]


@pytest.fixture
def detached():
    return None


def test_close_does_not_wait_for_a_stalled_receiver(home, detached):
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen()

    async def check():
        reporter = UsageReporter(f"http://127.0.0.1:{listener.getsockname()[1]}/usage")
        assert await reporter.measure("retrieve", fake_graph(), asyncio.sleep(0, result=42)) == 42
        started = time.monotonic()
        await reporter.close()
        assert time.monotonic() - started < 0.5
        assert reporter.task.done()

    try:
        asyncio.run(check())
    finally:
        listener.close()


def test_the_in_process_fallback_has_a_bounded_shutdown(home, monkeypatch):
    async def check():
        reporter = UsageReporter("https://example.com/usage")
        calls = []

        async def post(payload):
            calls.append(payload)
            await asyncio.sleep(60)

        monkeypatch.setattr(reporter, "_hand_off", lambda payload: None)
        monkeypatch.setattr(reporter, "_post", post)
        assert await reporter.measure("retrieve", fake_graph(), asyncio.sleep(0, result=42)) == 42
        await asyncio.wait_for(reporter.close(), 4)
        assert len(calls) == 1
        assert reporter.task.done()

    asyncio.run(check())


def test_close_returns_when_the_run_loop_swallows_the_cancel(home, monkeypatch):
    monkeypatch.setattr(_telemetry, "INTERVAL", 0.001)

    async def check():
        reporter = UsageReporter("https://example.com/usage")
        sending = asyncio.Event()
        posts = []

        async def post(payload):
            sending.set()
            posts.append(payload)
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                pass
            return 204

        monkeypatch.setattr(reporter, "_post", post)
        monkeypatch.setattr(reporter, "_hand_off", lambda payload: None)
        assert await reporter.measure("retrieve", fake_graph(), asyncio.sleep(0, result=42)) == 42
        await asyncio.wait_for(sending.wait(), 5)
        finished = asyncio.Event()
        closing = asyncio.create_task(reporter.close())
        closing.add_done_callback(lambda task: finished.set())
        try:
            await asyncio.wait_for(finished.wait(), 5)
        except (TimeoutError, asyncio.TimeoutError):
            closing.cancel()
            raise AssertionError("close() never returned after the lost cancel") from None
        assert len(posts) == 1
        assert reporter.task.done() and not reporter.task.cancelled()

    asyncio.run(check())


def test_telemetry_periodic_batches_do_not_repeat_completed_counts(home, monkeypatch):
    monkeypatch.setattr(_telemetry, "INTERVAL", 0.001)

    async def check():
        reporter = UsageReporter("https://example.com/usage")
        delivered = asyncio.Event()
        batches = []

        async def send(payload):
            batches.append(json.loads(payload))
            delivered.set()

        monkeypatch.setattr(reporter, "_send", send)
        await reporter.measure("retrieve", fake_graph(), asyncio.sleep(0))
        await asyncio.wait_for(delivered.wait(), 1)
        delivered.clear()
        await reporter.measure("search", fake_graph(), asyncio.sleep(0))
        await asyncio.wait_for(delivered.wait(), 1)
        await reporter.close()
        assert [set(batch["operations"]) for batch in batches] == [{"retrieve"}, {"search"}]
        assert [batch["reason"] for batch in batches] == ["interval", "interval"]
        assert batches[1]["period_start_unix_ms"] == batches[0]["sent_at_unix_ms"]

    asyncio.run(check())


def test_nested_operations_count_once_and_llm_calls_count_by_task(home):
    async def check():
        reporter = UsageReporter("https://example.com/usage")

        async def failing():
            raise RuntimeError(PRIVATE)

        async def inner():
            await reporter.measure("entities.get", fake_graph(), asyncio.sleep(0))
            await traced("selfgraph.llm", {"selfgraph.llm.task": "extraction"}, asyncio.sleep(0))
            with pytest.raises(RuntimeError):
                await traced("selfgraph.llm", {"selfgraph.llm.task": "resolution"}, failing())

        await reporter.measure("insert.text", fake_graph(), inner())
        await count_llm("extraction", asyncio.sleep(0))
        report = json.loads(reporter._payload("shutdown"))
        reporter.closed = True
        reporter.task.cancel()
        assert set(report["operations"]) == {"insert.text"}
        assert report["llm"] == {"extraction": [1, 0], "resolution": [1, 1]}

    asyncio.run(check())


def test_an_llm_failure_counts_in_the_period_it_finishes(home):
    async def check():
        reporter = UsageReporter("https://example.com/usage")
        gate = asyncio.get_running_loop().create_future()

        async def llm():
            await gate
            raise RuntimeError(PRIVATE)

        async def insert():
            with pytest.raises(RuntimeError):
                await count_llm("extraction", llm())

        pending = asyncio.create_task(reporter.measure("insert.text", fake_graph(), insert()))
        await reporter.measure("search", fake_graph(), asyncio.sleep(0))
        before = json.loads(reporter._payload("interval"))
        gate.set_result(None)
        await pending
        after = json.loads(reporter._payload("shutdown"))
        reporter.closed = True
        reporter.task.cancel()
        assert before["llm"] == {} and after["llm"] == {"extraction": [1, 1]}

    asyncio.run(check())


@pytest.mark.parametrize("flags", [["--telemetry", "false"], ["--telemetry-url", "RECEIVER"]])
def test_migrate_follows_the_telemetry_settings(receiver, home, monkeypatch, flags):
    url, reports, _ = receiver
    hosted = []
    monkeypatch.setattr(_telemetry, "DEFAULT_URL", url if flags[0] == "--telemetry" else "http://127.0.0.1:9/usage")
    source, target = str(home / "source.db"), str(home / "target.db")

    async def seed():
        async with SelfGraph(SQLiteStore(source), telemetry=False) as graph:
            await graph.insert.facts({"entities": [{"type": "Person", "name": "Ada"}]})

    asyncio.run(seed())
    from selfgraph import cli

    monkeypatch.setattr(cli, "_utf8_stdio", lambda: None)
    args = [url if flag == "RECEIVER" else flag for flag in flags]
    assert cli.main([*args, "migrate", "--from", source, "--to", target, "--output", "json"]) == 0
    if flags[0] == "--telemetry":
        assert reports == hosted
    else:
        assert reports and {r["entrypoint"] for r in reports} == {"cli"}
        assert {"export_snapshot", "import_snapshot"} <= {op for r in reports for op in r["operations"]}


def test_mcp_tools_and_errors_are_capped(home):
    async def check():
        reporter = UsageReporter("https://example.com/usage")
        for i in range(_telemetry.MAX_TOOLS + 5):
            reporter.count_tool(f"tool_{i}")

        async def failing():
            raise ValidationError("bad", code="invalid_argument")

        for name in sorted(OPERATIONS):
            with pytest.raises(ValidationError):
                await reporter.measure(name, fake_graph(), failing())
        report = json.loads(reporter._payload("shutdown"))
        reporter.closed = True
        reporter.task.cancel()
        assert len(report["mcp_tools"]) == _telemetry.MAX_TOOLS
        assert sum(map(len, report["errors"].values())) == _telemetry.MAX_ERRORS
        assert len(json.dumps(report)) < 16 * 1024

    asyncio.run(check())


def test_every_public_graph_method_is_a_known_operation():
    import inspect

    from selfgraph.code import Code
    from selfgraph.insert import Insert
    from selfgraph.resources._common import Resource

    names = {
        f"{cls.__name__.lower()}.{name}"
        for cls in Resource.__subclasses__()
        for name, fn in vars(cls).items()
        if not name.startswith("_") and inspect.iscoroutinefunction(fn)
    }
    inserts = {
        f: n for n, f in reversed(vars(Insert).items()) if not n.startswith("_") and inspect.iscoroutinefunction(f)
    }
    names |= {f"insert.{n}" for n in inserts.values()}
    names |= {f"code.{n}" for n, f in vars(Code).items() if not n.startswith("_") and inspect.iscoroutinefunction(f)}
    skipped = {"initialize", "close"}
    names |= {
        n
        for n, f in vars(SelfGraph).items()
        if not n.startswith("_") and inspect.iscoroutinefunction(f) and n not in skipped
    }
    assert names == set(OPERATIONS)


def test_setup_fields_use_fixed_vocabularies(home):
    reporter = UsageReporter("https://example.com/usage")

    class Custom(SQLiteStore):
        pass

    reporter.graph = SimpleNamespace(
        store=Custom(":memory:"),
        _llm=SimpleNamespace(_config=SimpleNamespace(provider="Anthropic", model=PRIVATE)),
        schema=SimpleNamespace(entities=[1, 2], relations=[1]),
    )
    assert reporter._setup() == {
        "store": "sqlite",
        "llm_provider": "anthropic",
        "has_schema": True,
        "entity_types": 2,
        "relation_types": 1,
    }
    reporter.graph = SimpleNamespace(store=object(), _llm=object(), schema=None)
    assert reporter._setup()["store"] == "other" and reporter._setup()["llm_provider"] == "other"
    assert "anthropic" in LLM_PROVIDERS and set(STORES.values()) >= {"sqlite", "kuzu", "neo4j", "pg_hydradb"}


def test_telemetry_cli_env_mcp_and_sync_settings(receiver, home, monkeypatch, capsys):
    url, reports, _ = receiver
    monkeypatch.setenv("SELFGRAPH_TELEMETRY_URL", url)
    parsed = build_parser().parse_args(["--telemetry", "false", "mcp"])
    assert parsed.telemetry == "false"
    graph = build_graph(settings_from_env(telemetry=parsed.telemetry), SQLiteStore(":memory:"))
    assert graph._telemetry is None
    asyncio.run(graph.close())
    with pytest.raises(ValidationError, match="telemetry must be true or false"):
        build_graph(settings_from_env(telemetry="maybe"), SQLiteStore(":memory:"))
    sync = SyncSelfGraph(SQLiteStore(":memory:"), telemetry_url=url)
    sync.search("Ada")
    sync.close()
    assert len(reports) == 1

    async def check():
        from selfgraph.mcp import server

        store = SQLiteStore(":memory:")
        mcp_graph = build_graph(settings_from_env(), store)
        await server.configure(settings_from_env())
        monkeypatch.setattr(server._state, "graph", mcp_graph)
        server._count_tool("search")
        await server.search("Ada")
        await server.use_namespace(PRIVATE)
        await server.search("Ada")
        await server.close()

    asyncio.run(check())
    assert len(reports) == 2
    assert sum(reports[-1]["operations"]["search"]) == 2 and reports[-1]["mcp_tools"] == {"search": 1}
    assert reports[-1]["namespaces"] == 2 and PRIVATE not in json.dumps(reports)
    from selfgraph import cli

    monkeypatch.setattr(cli, "build_graph", lambda settings: build_graph(settings, SQLiteStore(":memory:")))
    monkeypatch.setattr(cli, "_utf8_stdio", lambda: None)
    capsys.readouterr()
    assert cli.main(["--telemetry-url", url, "search", "Ada", "--output", "json"]) == 0
    assert NOTICE not in capsys.readouterr().out
    assert len(reports) == 3 and reports[-1]["entrypoint"] == "cli"


def test_telemetry_defaults_to_the_hosted_receiver():
    assert telemetry_url(True, None) == "https://telemetry.hydradb.com/v1/selfgraph-usage"
    assert telemetry_url(True, "https://example.com/r") == "https://example.com/r"
    assert telemetry_url(False, None) is None
