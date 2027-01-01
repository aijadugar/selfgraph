import asyncio
import importlib.util
import os
import signal
import socket
import subprocess
import sys
import textwrap
import threading
import time
import types
from contextlib import suppress
from pathlib import Path

import pytest
from helpers import run

import selfgraph
from selfgraph import FalkorDBStore, Neo4jStore, SelfGraph, SQLiteStore, StoreError, ValidationError
from selfgraph.stores._cypher import lease_for
from selfgraph.stores.hydradb import HydraDBStore
from selfgraph.stores.kuzu import KuzuStore

needs_fork = pytest.mark.skipif(not hasattr(os, "fork"), reason="needs os.fork")
needs_mcp = pytest.mark.skipif(importlib.util.find_spec("mcp") is None, reason="mcp is not installed")
needs_kuzu = pytest.mark.skipif(importlib.util.find_spec("kuzu") is None, reason="kuzu is not installed")
ANN = {"entities": [{"name": "Ann", "type": "Person"}]}
BOB = {"entities": [{"name": "Bob", "type": "Person"}]}


def _env(tmp_path: Path) -> dict[str, str]:
    """The environment for a child Python that imports this checkout's selfgraph.

    @param tmp_path (Path): the test's folder, used as HOME.
    @return (dict[str, str]): the environment.
    """
    src = str(Path(selfgraph.__file__).parents[1])
    return {**os.environ, "HOME": str(tmp_path), "PYTHONPATH": os.pathsep.join([src, os.environ.get("PYTHONPATH", "")])}


def _in_child(work) -> int:
    """Fork, run work in the child under a 15 second alarm, and return the child's exit status.

    @param work (Callable[[], Awaitable[None]]): the coroutine function the child runs.
    @return (int): the raw wait status.
    """
    pid = os.fork()
    if pid == 0:
        signal.alarm(15)
        try:
            asyncio.run(work())
        except BaseException:  # noqa: BLE001
            os._exit(1)
        os._exit(0)
    return os.waitpid(pid, 0)[1]


@needs_fork
def test_sqlite_graph_opened_before_fork_reads_and_writes_in_the_child(tmp_path):
    graph = SelfGraph(SQLiteStore(str(tmp_path / "g.sqlite")))
    asyncio.new_event_loop().run_until_complete(graph.insert.facts(ANN))

    async def child():
        assert len((await graph.entities.list()).items) == 1
        await graph.insert.facts(BOB)
        await graph.close()

    assert _in_child(child) == 0
    assert len(run(graph.entities.list()).items) == 2
    run(graph.close())


@needs_fork
@needs_kuzu
def test_kuzu_graph_opened_before_fork_fails_fast_in_the_child(tmp_path):
    graph = SelfGraph(KuzuStore(str(tmp_path / "g.kuzu"), buffer_pool_size=128 << 20))
    asyncio.new_event_loop().run_until_complete(graph.insert.facts(ANN))

    async def child():
        with pytest.raises(StoreError) as raised:
            await graph.entities.list()
        assert raised.value.code == "store_locked"
        assert "os.fork()" in str(raised.value)
        await graph.close()

    assert _in_child(child) == 0
    assert len(run(graph.entities.list()).items) == 1
    run(graph.close())


def test_one_sqlite_graph_serves_threads_that_each_run_their_own_loop(tmp_path):
    graph = SelfGraph(SQLiteStore(str(tmp_path / "t.sqlite")))
    results: list[str] = []

    def work(i: int) -> None:
        async def go():
            for j in range(5):
                await graph.insert.facts({"entities": [{"name": f"P{i}x{j}", "type": "Person"}]})
                await graph.entities.list()

        try:
            asyncio.run(go())
            results.append("ok")
        except Exception as exc:  # noqa: BLE001
            results.append(repr(exc))

    threads = [threading.Thread(target=work, args=(i,), daemon=True) for i in range(4)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(30)
    assert results == ["ok"] * 4
    assert run(graph.entities.list(limit=100)).items.__len__() == 20
    run(graph.close())


@pytest.mark.parametrize("close", ["g.close", "lambda: asyncio.run(a.close())"])
def test_closing_a_sqlite_graph_from_atexit_is_clean(tmp_path, close):
    script = textwrap.dedent(
        f"""
        import asyncio, atexit
        from selfgraph import SelfGraph, SyncSelfGraph, SQLiteStore
        g = SyncSelfGraph(SQLiteStore({str(tmp_path / "s.sqlite")!r}))
        g.insert.facts({ANN!r})
        a = SelfGraph(SQLiteStore({str(tmp_path / "a.sqlite")!r}))
        asyncio.run(a.insert.facts({ANN!r}))
        atexit.register({close})
        """
    )
    done = subprocess.run(
        [sys.executable, "-c", script], env=_env(tmp_path), capture_output=True, text=True, timeout=60
    )
    assert done.returncode == 0, done.stderr
    assert "Exception ignored" not in done.stderr, done.stderr


@needs_mcp
def test_stdio_mcp_server_exits_on_sigint(tmp_path):
    proc = subprocess.Popen(
        [sys.executable, "-m", "selfgraph", "--store", "sqlite", "--uri", str(tmp_path / "m.sqlite"), "mcp"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        env=_env(tmp_path),
    )
    try:
        assert proc.stdin is not None and proc.stdout is not None
        proc.stdin.write(
            b'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18",'
            b'"capabilities":{},"clientInfo":{"name":"t","version":"1"}}}\n'
        )
        proc.stdin.flush()
        assert b'"id":1' in proc.stdout.readline()
        proc.stdin.write(
            b'{"jsonrpc":"2.0","method":"notifications/initialized"}\n'
            b'{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"find_entities","arguments":{"name":"x"}}}\n'
        )
        proc.stdin.flush()
        assert b'"id":2' in proc.stdout.readline()
        proc.send_signal(signal.SIGINT)
        assert proc.wait(10) == 130
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()


async def _never(*args, **kwargs):
    await asyncio.Event().wait()


class _StalledSession:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc_info):
        return None

    run = staticmethod(_never)
    begin_transaction = staticmethod(_never)


class _StalledGraph:
    query = ro_query = staticmethod(_never)


async def _takes_the_lock_then_stalls(*args):
    return True if args[0] == "SET" else await _never()


class _StalledFalkorDB:
    def __init__(self, **kwargs):
        self.connection = types.SimpleNamespace(execute_command=_takes_the_lock_then_stalls)

    def select_graph(self, name):
        return _StalledGraph()


def test_calls_to_a_stalled_bolt_or_falkordb_server_fail_after_the_read_timeout(monkeypatch):
    bolt = Neo4jStore("bolt://127.0.0.1:1", read_timeout=0.25)
    run(bolt._driver.close())
    bolt._driver = types.SimpleNamespace(session=lambda **kwargs: _StalledSession(), close=_never)
    module = types.ModuleType("falkordb.asyncio")
    module.FalkorDB = _StalledFalkorDB
    monkeypatch.setitem(sys.modules, "falkordb", types.ModuleType("falkordb"))
    monkeypatch.setitem(sys.modules, "falkordb.asyncio", module)
    falkor = FalkorDBStore("127.0.0.1", 1, read_timeout=0.25)
    for store, server in ((bolt, "bolt://127.0.0.1:1"), (falkor, "127.0.0.1:1")):
        for call, seconds in ((store.run_cypher("RETURN 1"), 0.25), (store.run_cypher("RETURN 1", timeout=1), 1.25)):
            with pytest.raises(StoreError) as raised:
                run(asyncio.wait_for(call, 10))
            assert raised.value.code == "store_unreachable"
            assert str(raised.value).startswith(f"the server at {server} sent no reply within {seconds!r} seconds")
    with pytest.raises(StoreError) as raised:
        run(asyncio.wait_for(SelfGraph(bolt).insert.facts(ANN), 10))
    assert raised.value.code == "store_unreachable"

    async def write():
        async with falkor.transaction() as tx:
            await tx.run_cypher("CREATE (:X)")

    with pytest.raises(StoreError) as raised:
        run(asyncio.wait_for(write(), 10))
    assert raised.value.code == "store_unreachable"
    for bad in (0, -1, "30", True):
        with pytest.raises(ValidationError) as invalid:
            FalkorDBStore("127.0.0.1", 1, read_timeout=bad)
        assert invalid.value.field == "read_timeout"


_BOLT_SUCCESS = bytes.fromhex("0003b170a00000")
_BOLT_LOGINS = {0x01, 0x0F, 0x54, 0x6A, 0x6B}


def _answer_logins_only(conn: socket.socket) -> None:
    """Speak Bolt 5.4 on one connection: answer the handshake and each login or reset, and never answer a query.

    @param conn (socket.socket): the client connection.
    @return (None): nothing; returns when the client closes the connection.
    """
    with conn, suppress(OSError):
        conn.recv(20)
        conn.sendall(bytes.fromhex("00000405"))
        data, message = b"", b""
        while chunk := conn.recv(65536):
            data += chunk
            while len(data) >= 2 and len(data) >= 2 + int.from_bytes(data[:2], "big"):
                size = int.from_bytes(data[:2], "big")
                message, data = message + data[2 : 2 + size], data[2 + size :]
                if size == 0:
                    if message[1:2] and message[1] in _BOLT_LOGINS:
                        conn.sendall(_BOLT_SUCCESS)
                    message = b""


@pytest.fixture
def silent_node():
    """A Bolt server that logs clients in and never answers a query, like a HydraDB node that is not ready.

    @return (Iterator[str]): its Bolt URI.
    """
    server = socket.create_server(("127.0.0.1", 0))

    def serve():
        with suppress(OSError):
            while True:
                threading.Thread(target=_answer_logins_only, args=(server.accept()[0],), daemon=True).start()

    threading.Thread(target=serve, daemon=True).start()
    yield f"bolt://127.0.0.1:{server.getsockname()[1]}"
    server.close()


def test_a_hydradb_node_that_accepts_bolt_but_never_answers_fails_after_the_read_timeout(silent_node):
    store = HydraDBStore(silent_node, auth="token", read_timeout=0.25)

    async def write():
        async with store.transaction():
            pytest.fail("the write must not run without a lease")

    for call, seconds in (
        (store.initialize(), 0.25),
        (store.run_cypher("RETURN 1"), 0.25),
        (store.run_cypher("RETURN 1", timeout=1), 1.25),
        (store.get_node("ns", "Entity", "x"), 0.25),
        (write(), 0.25),
        (SelfGraph(store).insert.facts(ANN), 0.25),
    ):
        started = time.monotonic()
        with pytest.raises(StoreError) as raised:
            run(asyncio.wait_for(call, 10))
        assert seconds - 0.05 <= time.monotonic() - started < seconds + 3
        assert (raised.value.code, raised.value.retryable) == ("store_unreachable", False)
        assert str(raised.value) == (
            f"the server at {silent_node} sent no reply within {seconds!r} seconds; check that it is running and not "
            "stalled, or raise read_timeout for slow queries"
        )
    run(asyncio.wait_for(store.close(), 10))


def test_hydradb_store_checks_its_read_timeout():
    for bad in (0, -1, "30", True, float("nan"), float("inf")):
        with pytest.raises(ValidationError) as invalid:
            HydraDBStore("bolt://127.0.0.1:1", read_timeout=bad)
        assert invalid.value.field == "read_timeout"
    for given, stored in ((None, None), (5, 5.0)):
        assert HydraDBStore("bolt://127.0.0.1:1", read_timeout=given)._read_timeout == stored
    assert HydraDBStore("bolt://127.0.0.1:1")._read_timeout == 30


class _LeaseReply:
    def __init__(self, rows):
        self._rows = iter(rows)

    def keys(self):
        return ["fence", "holder"]

    def __aiter__(self):
        return self

    async def __anext__(self):
        for row in self._rows:
            return row
        raise StopAsyncIteration

    async def consume(self):
        return types.SimpleNamespace(counters=None)


class _StallsAfterLease(_StalledSession):
    def __init__(self, renews: bool) -> None:
        """A HydraDB session that gives out the write lease and never answers anything else.

        @param renews (bool): whether it still answers lease statements once the lease is taken.
        """
        self.lease, self.renews, self.sent = None, renews, []

    async def run(self, query, params=None):
        if "_SgWriteLock" not in query:
            self.sent.append(query)
            await _never()
        if self.sent and not self.renews:
            await _never()
        if "MERGE" in query:
            self.lease = {key: params["rows"][0][key] for key in ("fence", "holder")}
            return _LeaseReply([])
        return _LeaseReply([self.lease] if self.lease else [])


@pytest.mark.parametrize("renews", [True, False])
def test_a_hydradb_write_that_gets_no_reply_fails_once_and_is_not_retried(monkeypatch, renews):
    monkeypatch.setattr("selfgraph.stores.hydradb._WRITE_LEASE_MS", 200)
    store = HydraDBStore("bolt://127.0.0.1:1", read_timeout=0.5)
    run(store._driver.close())
    session = _StallsAfterLease(renews)
    store._driver = types.SimpleNamespace(session=lambda **kwargs: session, close=_never)
    graph = SelfGraph(store)
    graph._ready = True

    attempts = []

    async def write(tx):
        attempts.append(1)
        await tx.upsert_node("ns", "Source", "x:queued", {"id": "x:queued", "ns": "ns"})
        await tx.node_exists("ns", "Source", "x:other")

    async def attempt():
        with pytest.raises(StoreError) as raised:
            await graph._run_tx(write, False)
        assert store._queue() is None
        assert lease_for(store._scope()) is None
        return raised.value

    started = time.monotonic()
    error = run(asyncio.wait_for(attempt(), 10))
    assert time.monotonic() - started < 3
    assert (error.code, error.retryable) == ("store_unreachable", False)
    assert (len(attempts), len(session.sent)) == (1, 1) and "x:queued" not in str(session.sent)
    assert (session.lease["holder"] == "") is renews


class _ResetsThenStalls(_StallsAfterLease):
    async def run(self, query, params=None):
        from neo4j.exceptions import SessionExpired

        if "_SgWriteLock" not in query and not self.sent:
            self.sent.append(query)
            raise SessionExpired("connection reset by peer")
        return await super().run(query, params)


def test_a_hydradb_write_with_one_reset_and_one_unanswered_statement_is_not_retried():
    store = HydraDBStore("bolt://127.0.0.1:1", read_timeout=0.3)
    run(store._driver.close())
    session = _ResetsThenStalls(True)
    store._driver = types.SimpleNamespace(session=lambda **kwargs: session, close=_never)
    graph = SelfGraph(store)
    graph._ready = True
    attempts = []

    async def write(tx):
        attempts.append(1)
        for name in ("a", "b"):
            await tx.upsert_node("ns", "Source", name, {"id": name, "ns": "ns"})

    with pytest.raises(StoreError) as raised:
        run(asyncio.wait_for(graph._run_tx(write, False), 10))
    assert (raised.value.code, raised.value.retryable) == ("store_unreachable", False)
    assert "sent no reply within" in str(raised.value)
    assert (len(attempts), len(session.sent)) == (1, 2)


class _StallsOneRenewal(_StalledSession):
    def __init__(self) -> None:
        """A HydraDB session that keeps the write lease and, once stall is set, holds back one reply until settle is."""
        self.lease, self.stall = {"fence": 0, "holder": ""}, False
        self.stalled, self.settle = asyncio.Event(), asyncio.Event()

    async def run(self, query, params=None):
        if "MERGE" in query and params["rows"][0]["fence"] > self.lease["fence"]:
            self.lease = {key: params["rows"][0][key] for key in ("fence", "holder")}
        reply = _LeaseReply([] if "MERGE" in query else [self.lease])
        if self.stall and not self.stalled.is_set():
            self.stalled.set()
            await self.settle.wait()
        return reply


def test_a_late_lease_renewal_of_an_earlier_write_leaves_the_lease_of_a_later_write_alone(monkeypatch):
    monkeypatch.setattr("selfgraph.stores.hydradb._WRITE_LEASE_MS", 300)
    store = HydraDBStore("bolt://127.0.0.1:1", read_timeout=5)
    run(store._driver.close())

    async def check():
        session = _StallsOneRenewal()
        store._driver = types.SimpleNamespace(session=lambda **kwargs: session, close=_never)
        async with store._hold_writers():
            first, session.stall = session.lease["holder"], True
            await session.stalled.wait()
        async with store._hold_writers():
            assert (second := session.lease["holder"]) not in ("", first)
            session.settle.set()
            await asyncio.sleep(0.05)
            assert session.lease["holder"] == second
        assert session.lease["holder"] == ""

    run(asyncio.wait_for(check(), 10))
