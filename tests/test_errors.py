import ast
import asyncio
import errno
import gc
import json
import logging
import os
import pathlib
import re
import socket
import sys
import threading
import time
import types
from concurrent.futures import Future
from datetime import datetime, timezone
from decimal import InvalidOperation
from typing import get_args, get_type_hints
from unittest.mock import AsyncMock, MagicMock

import pytest
from helpers import DriverError, FakeLLM, error_links, new_graph, rows_cypher, run, skip_without_cypher, unique_ns

from selfgraph import (
    ConflictError,
    Extraction,
    HydraDBCloudStore,
    HydraDBStore,
    KuzuStore,
    LLMConfig,
    Neo4jStore,
    NotFoundError,
    SelfGraph,
    SQLiteStore,
    StoreError,
    TransientError,
    ValidationError,
    _ops,
    runtime,
)
from selfgraph._install import plan_install
from selfgraph._serde import decode_entity
from selfgraph.cli import main
from selfgraph.errors import (
    HINTS,
    WARNING_HINTS,
    ErrorCode,
    SelfGraphError,
    connection_reason,
    error_reason,
    escape_controls,
    inconsistent_snapshot,
    internal_error,
)
from selfgraph.llm.base import _fatal
from selfgraph.mcp import server as mcp_server
from selfgraph.mcp.server import run_cypher
from selfgraph.models import InsertWarning, RelationInput, as_input
from selfgraph.resolution import ResolutionDecision, find_entities
from selfgraph.runtime import GraphSettings, build_graph, check_settings, settings_from_env
from selfgraph.stores._cypher import query_error
from selfgraph.stores.cypher import _translate_cypher_error
from selfgraph.stores.kuzu import _kuzu_error
from selfgraph.stores.pg_hydradb import PgHydraDBStore

ROOT = pathlib.Path(__file__).resolve().parent.parent
DOCS = (ROOT / "docs" / "errors.md").read_text()
CLOSED_PORT = "bolt://127.0.0.1:1"
PEOPLE = {
    "entities": [
        {"name": "Ada", "type": "Person"},
        {"name": "Acme", "type": "Company"},
        {"name": "Globex", "type": "Company"},
    ]
}
WORKS_AT = {"from_entity": "person:ada", "type": "WORKS_AT"}


def _warning_codes():
    """Every literal code= an InsertWarning call names in the source.

    @return (set[str]): the codes.
    """
    found = set()
    for path in (ROOT / "src" / "selfgraph").rglob("*.py"):
        for node in ast.walk(ast.parse(path.read_text())):
            if isinstance(node, ast.Call) and getattr(node.func, "id", None) == "InsertWarning":
                found |= {k.value.value for k in node.keywords if k.arg == "code" and isinstance(k.value, ast.Constant)}
    return found


class _ProviderError(Exception):
    def __init__(self, status_code: int) -> None:
        """An LLM provider error with an HTTP status.

        @param status_code (int): the status.
        """
        super().__init__(f"provider answered {status_code}")
        self.status_code = status_code


class _Resolver:
    def __init__(self, target: str) -> None:
        """A resolver that folds every candidate into one id.

        @param target (str): the id to return.
        """
        self.target = target

    async def resolve(self, candidate, existing):
        return ResolutionDecision(target_id=self.target, confidence=1.0, reason="test")


class _BusyGraph:
    async def query(self, query, params):
        raise RuntimeError("Query timed out")


class _DroppedGraph:
    async def query(self, query, params):
        raise ConnectionError("Connection closed by server.")


class _RefusedGraph:
    async def query(self, query, params):
        raise ConnectionError(
            "Error 111 connecting to localhost:6379. Connect call failed."
        ) from ConnectionRefusedError(errno.ECONNREFUSED, "Connect call failed")


class _RowsGraph:
    async def query(self, query, params):
        return types.SimpleNamespace(header=[[1, "x"]], result_set=[[1], [2], [3]])


def _busy_falkordb(monkeypatch, graph=None, resultset_size=-1):
    """A FalkorDBStore over a stand-in client module whose graph times out every query, unless another is given.

    @param monkeypatch (pytest.MonkeyPatch): the test's monkeypatch.
    @param graph (Any): the stand-in graph that answers queries, or None for one that times out.
    @param resultset_size (Any): what the server reports for RESULTSET_SIZE, or an exception it raises.
    @return (FalkorDBStore): the store.
    """
    module = types.ModuleType("falkordb.asyncio")
    module.FalkorDB = type("FalkorDB", (), {"__init__": lambda self, host=None, port=None: None})
    monkeypatch.setitem(sys.modules, "falkordb", types.ModuleType("falkordb"))
    monkeypatch.setitem(sys.modules, "falkordb.asyncio", module)
    from selfgraph.stores.falkordb import FalkorDBStore

    store = FalkorDBStore()
    store._graph = graph or _BusyGraph()
    store._db = types.SimpleNamespace(config_get=AsyncMock(side_effect=[resultset_size]))
    return store


def test_falkordb_run_cypher_raises_at_the_server_resultset_size(monkeypatch):
    with pytest.raises(StoreError) as caught:
        run(_busy_falkordb(monkeypatch, _RowsGraph(), 3).run_cypher("RETURN 1", max_rows=10))
    assert caught.value.code == "cypher_run_limit" and caught.value.field is None
    assert str(caught.value) == (
        "run_cypher stopped the query at the FalkorDB server's RESULTSET_SIZE cap of 3 rows, which drops any rows past it"
    )
    for cap, max_rows in ((-1, None), (4, None), (RuntimeError("denied"), None), (3, 2)):
        store = _busy_falkordb(monkeypatch, _RowsGraph(), cap)
        assert len(run(store.run_cypher("RETURN 1", max_rows=max_rows)).rows) == 3


def test_falkordb_warns_once_when_it_cannot_read_the_resultset_size(monkeypatch, caplog):
    store = _busy_falkordb(monkeypatch, _RowsGraph(), RuntimeError("no permissions"))
    for _ in range(2):
        assert len(run(store.run_cypher("RETURN 1")).rows) == 3
    assert [(r.levelname, r.getMessage()) for r in caplog.records if r.name == "selfgraph.stores.falkordb"] == [
        (
            "WARNING",
            "could not read RESULTSET_SIZE from FalkorDB at localhost:6379, so run_cypher cannot tell when the server "
            "cuts a result short: no permissions",
        )
    ]


@pytest.fixture
def lease_client(request):
    def client():
        store = HydraDBStore(CLOSED_PORT)
        store._lease = AsyncMock(return_value=None)
        store._set_lease = AsyncMock(return_value=True)
        store._free_lease = AsyncMock()
        store._fetch = AsyncMock()
        request.addfinalizer(lambda: run(store.close()))
        return store

    return client


_DRAIN_FAILURES = ("query_failed", "write_conflict", "no_reply")


def _drain_error(kind):
    return {
        "query_failed": StoreError("boom", code="query_failed"),
        "write_conflict": TransientError("lost", code="write_conflict"),
        "no_reply": StoreError("the server sent no reply within 1 seconds", code="store_unreachable"),
    }[kind]


def test_a_joined_write_during_the_final_drain_reaches_hydradb(lease_client):
    async def write(outcome):
        store, sent_ids = lease_client(), []
        mixed, kind = outcome.startswith("mixed_"), outcome.removeprefix("mixed_")
        draining = asyncio.Event()

        async def child():
            async with store.transaction() as tx:
                await draining.wait()
                await tx.upsert_node("ns", "Source", "late", {"id": "late"})

        async def send(_query, params=None):
            sids = [row["sid"] for row in (params or {}).get("rows", ()) if "sid" in row]
            sent_ids.extend(sids)
            if mixed and sids == ["first"]:
                raise _drain_error("query_failed")
            first = not draining.is_set()
            draining.set()
            await task
            if first and kind != "ok":
                raise _drain_error(kind)

        store._fetch.side_effect = send
        try:
            async with store.transaction() as tx:
                await tx.upsert_node("ns", "Source", "first", {"id": "first"})
                if mixed:
                    await tx.upsert_node("ns", "Source", "second", {"id": "second"})
                task = asyncio.create_task(child())
        except StoreError as raised:
            assert kind != "ok" and raised.code == _drain_error(kind).code
        else:
            assert kind == "ok"
        await task
        async with store.transaction():
            pass
        return sent_ids

    for outcome in ("ok", *_DRAIN_FAILURES, "mixed_write_conflict", "mixed_no_reply"):
        mixed, kind = outcome.startswith("mixed_"), outcome.removeprefix("mixed_")
        expected = ["first", "second"] if mixed else ["first", "late"] if kind in ("ok", "query_failed") else ["first"]
        assert run(asyncio.wait_for(write(outcome), 5)) == expected, outcome


def test_only_terminal_read_drain_errors_stop_later_hydradb_writes(lease_client):
    async def write(outcome):
        store, sent_ids = lease_client(), []
        draining, queued = asyncio.Event(), asyncio.Event()

        async def send(_query, params=None):
            first = not draining.is_set()
            sent_ids.extend(row["sid"] for row in (params or {}).get("rows", ()) if "sid" in row)
            if first:
                draining.set()
                await queued.wait()
                raise _drain_error(outcome)

        store._fetch.side_effect = send
        with pytest.raises(StoreError) as raised:
            async with store.transaction() as tx:
                await tx.upsert_node("ns", "Source", "first", {"id": "first"})
                reader = asyncio.create_task(store.node_exists("ns", "Source", "first"))
                await draining.wait()
                await tx.upsert_node("ns", "Source", "second", {"id": "second"})
                queued.set()
                with pytest.raises(StoreError):
                    await reader
        assert raised.value.code == _drain_error(outcome).code
        return sent_ids

    for outcome in _DRAIN_FAILURES:
        sent = run(asyncio.wait_for(write(outcome), 5))
        assert sent == (["first", "second"] if outcome == "query_failed" else ["first"]), outcome


@pytest.mark.parametrize("case", ["same_client", "second_client", "queued_before_release"])
def test_a_joined_hydradb_write_cannot_escape_its_lease(lease_client, case):
    owner = lease_client()
    client = owner if case == "same_client" else lease_client()
    queued_before = case == "queued_before_release"

    async def write():
        joined, released = asyncio.Event(), asyncio.Event()

        async def child():
            async with client.transaction() as tx:
                if queued_before:
                    await tx.upsert_node("ns", "Source", "x", {"id": "x"})
                joined.set()
                await released.wait()
                with pytest.raises(StoreError) as snap:
                    async with client.read_snapshot() as reader:
                        await reader.run_cypher("MATCH (n) RETURN n")
                assert snap.value.code == "inconsistent_snapshot"
                if not queued_before:
                    await tx.upsert_node("ns", "Source", "x", {"id": "x"})

        async def background():
            await released.wait()
            async with client.transaction() as tx:
                await tx.upsert_node("ns", "Source", "fresh", {"id": "fresh"})

        async with owner.transaction():
            task = asyncio.create_task(child())
            bg = asyncio.create_task(background())
            await asyncio.wait_for(joined.wait(), 5)
        if queued_before:
            async with client.transaction():
                pass
        released.set()
        with pytest.raises(TransientError) as raised:
            await task
        assert raised.value.code == "write_conflict"
        await bg
        client._fetch.assert_awaited_once()
        assert client._set_lease.await_count == (2 if case in ("same_client", "queued_before_release") else 1)

    run(write())


def test_a_second_hydradb_client_stops_when_the_write_lease_expires(monkeypatch, lease_client):
    monkeypatch.setattr("selfgraph.stores.hydradb._WRITE_LEASE_MS", 0)
    first, second = lease_client(), lease_client()

    async def write():
        async with first.transaction(), second.transaction() as tx:
            await tx.run_cypher("CREATE (:Late)")

    with pytest.raises(TransientError) as caught:
        run(write())
    assert caught.value.code == "write_conflict"
    second._fetch.assert_not_called()


def test_a_falkordb_write_stops_once_its_lease_is_not_renewed(monkeypatch):
    sent = []

    class Graph:
        async def query(self, query, params):
            sent.append(query)
            return types.SimpleNamespace(header=[], result_set=[])

    async def write(store, renewal):
        async with store.transaction():
            await store.run_cypher("CREATE (:First)")
            await asyncio.sleep(0.4)
            second = _busy_falkordb(monkeypatch, Graph())

            async def joined():
                async with second.transaction() as tx:
                    await tx.run_cypher("CREATE (:Joined)")

            if renewal == 1:
                await joined()
            else:
                with pytest.raises(TransientError) as lost:
                    await joined()
                assert lost.value.code == "write_conflict"
            await store.run_cypher("CREATE (:Late)")

    async def read(store):
        async with store.read_snapshot():
            await asyncio.sleep(0.4)

    monkeypatch.setattr("selfgraph.stores.falkordb._WRITE_LEASE_MS", 300)
    for renewal in (0, RuntimeError("down"), 1):

        async def reply(command, *args, renewal=renewal):
            if command == "EVAL" and "pexpire" in args[0] and isinstance(renewal, Exception):
                raise renewal
            return renewal if command == "EVAL" else "OK"

        store = _busy_falkordb(monkeypatch, Graph())
        store._db.connection = types.SimpleNamespace(execute_command=reply)
        sent.clear()
        if renewal == 1:
            run(write(store, renewal))
            run(read(store))
            assert sent == ["CREATE (:First)", "CREATE (:Joined)", "CREATE (:Late)"]
            continue
        with pytest.raises(TransientError) as caught:
            run(write(store, renewal))
        assert (caught.value.code, str(caught.value)) == (
            "write_conflict",
            "lost the write lease on FalkorDB graph selfgraph, so another writer may hold it; retry the write",
        )
        with pytest.raises(TransientError) as caught:
            run(read(store))
        assert caught.value.code == "write_conflict"
        run(store.run_cypher("CREATE (:After)"))
        assert sent == ["CREATE (:First)", "CREATE (:After)"]


def test_a_falkordb_write_drains_its_last_renewal_before_it_frees_the_lease(monkeypatch):
    monkeypatch.setattr("selfgraph.stores.falkordb._WRITE_LEASE_MS", 600)
    seen, paused = [], threading.Event()

    async def execute_command(command, *args):
        if command == "SET":
            seen.append("take")
            return "OK"
        if "del" in args[0]:
            seen.append("free")
            return 1
        seen.append("renew_start")

        def answer_the_reply_already_owed():
            paused.wait(5)
            seen.append("renew_end")

        await asyncio.to_thread(answer_the_reply_already_owed)
        return 1

    def answer_the_paused_renewal():
        deadline = time.monotonic() + 0.5
        while "free" not in seen and time.monotonic() < deadline:
            time.sleep(0.005)
        paused.set()

    store = _busy_falkordb(monkeypatch)
    store._db.connection = types.SimpleNamespace(execute_command=execute_command)
    threading.Thread(target=answer_the_paused_renewal, daemon=True).start()

    async def write():
        async with store._hold_writers():
            while "renew_start" not in seen:
                await asyncio.sleep(0.005)

    try:
        run(write())
    finally:
        paused.set()
    assert seen == ["take", "renew_start", "renew_end", "free"]


def test_a_falkordb_write_frees_its_lease_when_the_renewal_reply_lags_past_the_drain(monkeypatch):
    monkeypatch.setattr("selfgraph.stores.falkordb._WRITE_LEASE_MS", 600)
    seen = []

    async def execute_command(command, *args):
        if command == "SET":
            seen.append("take")
            return "OK"
        if "del" in args[0]:
            seen.append("free")
            return 1
        seen.append("renew_start")
        await asyncio.sleep(5)
        return 1

    store = _busy_falkordb(monkeypatch)
    store._db.connection = types.SimpleNamespace(execute_command=execute_command)

    async def write():
        async with store._hold_writers():
            while "renew_start" not in seen:
                await asyncio.sleep(0.005)

    run(write())
    assert seen == ["take", "renew_start", "free"]


class _PreferenceGraph:
    def __init__(self, drop=None):
        """A stand-in graph holding one preference, with floats at 15 digits like FalkorDB's replies.

        @param drop (str | None): text of the statement that loses its reply after it ran, once the edge is gone.
        """
        self.held, self.drop, self.sent = True, drop, []

    async def query(self, query, params):
        self.sent.append(query)
        head, row = [], None
        if self.held and "RETURN k.label AS label, k.src AS src" in query:
            head, row = ["label", "src"], ["Profile", "profile:person:ana"]
        elif self.held and "type(r) AS t" in query:
            props = {
                "id": "preference:1",
                "ns": "t",
                "revision": 1,
                "is_current": True,
                "subject_entity": "person:ana",
                "key": "drink",
                "strength": float(f"{2**-22:.15g}"),
                "created_at": "2026-01-01T00:00:00+00:00",
            }
            edge = types.SimpleNamespace(properties=props)
            head, row = ["r", "from_e", "to_e", "t"], [edge, "profile:person:ana", "drink:tea", "PREFERS"]
        elif "DELETE r" in query:
            head, row, self.held = ["n"], [int(self.held)], False
        if self.drop and self.drop in query and not self.held:
            self.drop = None
            raise ConnectionError("Connection closed by server.")
        return types.SimpleNamespace(header=[[1, name] for name in head], result_set=[row] if row else [])


def _falkordb_graph(monkeypatch, server):
    store = _busy_falkordb(monkeypatch, server)
    store._db.connection = types.SimpleNamespace(execute_command=AsyncMock(return_value=1))
    return SelfGraph(store, namespace="t")


def test_a_falkordb_delete_whose_reply_was_lost_reports_what_it_deleted(monkeypatch):
    for drop in ("DELETE r", "WriteGeneration"):
        server = _PreferenceGraph(drop)
        deleted = run(_falkordb_graph(monkeypatch, server).preferences.delete("preference:1"))
        assert server.drop is None and deleted.deleted_preference_versions == 1

    async def once(store, call):
        with pytest.raises(TransientError):
            await call(store)

    ends = ("t", "HAS_STEP", "DecisionTrace", "decision:1", "DecisionStep", "step:1", {"id": "hasstep:1"})
    for drop, call in (
        ("CREATE (:X)", lambda store: store.run_cypher("CREATE (:X)")),
        ("CREATE (a)-[", lambda store: store.create_edge(*ends)),
    ):
        server = _PreferenceGraph(drop)
        server.held = False
        run(once(_busy_falkordb(monkeypatch, server), call))
        assert sum(drop in query for query in server.sent) == 1

    down = [ConnectionError("Connection closed by server."), ConnectionError("Error 61 connecting to db:6379.")]
    server = types.SimpleNamespace(query=AsyncMock(side_effect=down))
    with pytest.raises(TransientError) as caught:
        run(_busy_falkordb(monkeypatch, server).get_node("t", "Entity", "person:ana"))
    assert caught.value.code == "connection_lost" and server.query.await_count == 2


def test_a_strength_falkordb_returns_rounded_writes_no_new_version(monkeypatch):
    server = _PreferenceGraph()
    graph = _falkordb_graph(monkeypatch, server)
    assert run(graph.preferences.update("preference:1", strength=2**-22)).revision == 1
    assert not any("MERGE (a)-[r:" in query for query in server.sent)


@pytest.mark.parametrize("error", [StoreError, NotImplementedError, AttributeError])
def test_a_failed_batch_endpoint_lookup_falls_back_and_is_logged_at_debug(caplog, error):
    probe = AsyncMock(side_effect=error("batch refused"))
    relation = RelationInput(from_entity="t:a", type="R", to_entity="t:b")
    with caplog.at_level("DEBUG", logger="selfgraph"):
        assert run(_ops._prefetch_endpoints(probe, "ns", [relation], 0, set())) == (1, None)
    assert [(r.levelname, r.getMessage()) for r in caplog.records if r.name == "selfgraph._ops"] == [
        ("DEBUG", "batch endpoint lookup failed, so endpoints are checked one at a time: batch refused")
    ]


@pytest.mark.parametrize("error", [RuntimeError, ValueError])
def test_a_failed_kuzu_interrupt_is_logged_at_debug_and_still_cancels(caplog, error):
    conn = MagicMock()
    conn.interrupt.side_effect = error("no interrupt")
    finish, token, state = threading.Event(), Future(), {}

    async def go():
        call = asyncio.create_task(KuzuStore._in_thread(MagicMock(), lambda: finish.wait(5), conn, token, state))
        await asyncio.sleep(0.05)
        call.cancel()
        with pytest.raises(asyncio.CancelledError):
            await call
        assert state == {"deferred": True} and not token.done()
        finish.set()
        await asyncio.wrap_future(token)

    with caplog.at_level("DEBUG", logger="selfgraph"):
        run(go())
    assert [(r.levelname, r.getMessage()) for r in caplog.records if r.name == "selfgraph.stores.kuzu"] == [
        ("DEBUG", "could not interrupt a cancelled statement: no interrupt")
    ]


def test_find_entities_refuses_a_lookup_with_no_name_or_external_id():
    with pytest.raises(ValidationError) as caught:
        run(find_entities(None, "ns", None, type=None, fuzzy=False, limit=1))
    assert (caught.value.field, str(caught.value)) == ("name", "pass a name or external_id")


def _without_kuzu(monkeypatch, path):
    """Open a KuzuStore while the kuzu package cannot be imported.

    @param monkeypatch (pytest.MonkeyPatch): the test's monkeypatch.
    @param path (str): the database path.
    @return (KuzuStore): the store; raises StoreError first.
    """
    with monkeypatch.context() as patch:
        patch.setitem(sys.modules, "kuzu", None)
        return KuzuStore(path)


def _kuzu_left_behind(monkeypatch, home):
    """Build the default store in a folder whose only graph is its default Kuzu file.

    @param monkeypatch (pytest.MonkeyPatch): the test's monkeypatch.
    @param home (Path): an empty folder to use as the home folder.
    @return (GraphStore): the store; raises StoreError first.
    """
    home.mkdir()
    with monkeypatch.context() as patch:
        patch.setenv("HOME", str(home))
        patch.setenv("USERPROFILE", str(home))
        patch.chdir(home)
        os.makedirs(os.path.dirname(runtime._default_store_path()))
        open(runtime._default_store_path(), "w").close()
        return runtime._build_store(GraphSettings())


def _no_local_node(monkeypatch, home):
    """Initialize the local HydraDB store with no node running for the project.

    @param monkeypatch (pytest.MonkeyPatch): the test's monkeypatch.
    @param home (Path): an empty folder to use as the home folder.
    @return (None): nothing; raises StoreError first.
    """
    home.mkdir()
    with monkeypatch.context() as patch:
        for key in ("HOME", "USERPROFILE", "PATH"):
            patch.setenv(key, str(home))
        patch.chdir(home)
        graph = build_graph(GraphSettings(store="hydradb"))
        try:
            run(graph.initialize())
        finally:
            run(graph.close())


def _core_profile(monkeypatch, call):
    """Run an MCP tool call while the server serves the core tool profile.

    @param monkeypatch (pytest.MonkeyPatch): the test's monkeypatch.
    @param call (Callable[[], Any]): the call, returning a coroutine.
    @return (Any): the call's result.
    """
    with monkeypatch.context() as patch:
        patch.setattr(mcp_server._state, "settings", settings_from_env(tools="core"))
        return run(call())


def _old_kuzu(monkeypatch, path):
    """Open a KuzuStore while the importable kuzu package reports version 0.11.2.

    @param monkeypatch (pytest.MonkeyPatch): the test's monkeypatch.
    @param path (str): the database path.
    @return (KuzuStore): the store; raises StoreError first.
    """
    old = types.ModuleType("kuzu")
    old.__version__ = "0.11.2"
    with monkeypatch.context() as patch:
        patch.setitem(sys.modules, "kuzu", old)
        return KuzuStore(path)


def _unreadable_decimal(monkeypatch, path):
    """Run a statement on a KuzuStore whose driver cannot read a DECIMAL, as Kuzu 0.11.3 does for -0.05.

    @param monkeypatch (pytest.MonkeyPatch): the test's monkeypatch.
    @param path (str): the database path.
    @return (Coroutine): the run_cypher call.
    """

    def get_next():
        raise InvalidOperation

    result = types.SimpleNamespace(
        get_column_names=lambda: ["v"], has_next=lambda: True, get_next=get_next, close=lambda: None
    )
    connection = types.SimpleNamespace(execute=lambda query, parameters=None: result)

    class Database:
        def __init__(self, path, read_only=False, **options):
            pass

    driver = types.SimpleNamespace(Database=Database, Connection=lambda database: connection)
    with monkeypatch.context() as patch:
        patch.setitem(sys.modules, "kuzu", driver)
        store = KuzuStore(path)
    return store.run_cypher("RETURN 1")


def _raise(exc):
    """Raise the error a mapping function returned.

    @param exc (BaseException): the error.
    @return (None): nothing; raises exc.
    """
    raise exc


def _code(call):
    """The code of the SelfGraphError a call raises, or of a coroutine it returns.

    @param call (Callable[[], Any]): the call.
    @return (str | None): the code, or None when nothing was raised.
    """
    try:
        result = call()
        if asyncio.iscoroutine(result):
            run(result)
    except SelfGraphError as exc:
        return exc.code
    return None


def _sections(start, end):
    """The first paragraph of each code section between two second-level headings of docs/errors.md.

    @param start (str): the heading the sections follow.
    @param end (str): the heading after them.
    @return (dict[str, str]): the paragraph by code, as one line of text.
    """
    part = DOCS[DOCS.index(f"\n## {start}\n") : DOCS.index(f"\n## {end}\n")]
    found = re.finditer(r"^#### `(\w+)`\n\n(.*?)(?=\n\n|\n#|\Z)", part, re.S | re.M)
    return {m.group(1): " ".join(m.group(2).split()) for m in found}


def _hydradb_server(monkeypatch, agent):
    driver = MagicMock()
    driver.close = AsyncMock()
    result = MagicMock()
    result.consume = AsyncMock(
        return_value=types.SimpleNamespace(server=types.SimpleNamespace(agent=agent), counters=None)
    )
    driver.session.return_value.__aenter__.return_value.run = AsyncMock(return_value=result)
    monkeypatch.setattr("selfgraph.stores.hydradb.bolt_driver", lambda *_args, **_kwargs: driver)
    monkeypatch.setenv("SELFGRAPH_STORE", "hydradb")
    monkeypatch.setenv("SELFGRAPH_URI", CLOSED_PORT)
    monkeypatch.setenv("SELFGRAPH_AUTH", "local-test-token")


def test_unsupported_hydradb_version_reaches_api_cli_and_mcp(monkeypatch, capsys):
    _hydradb_server(monkeypatch, "Neo4j/5.26.0 compatible - SlateDBGraph/0.5.0")
    message = "HydraDB 0.5.0 is unsupported; SelfGraph requires HydraDB 0.6.0 or newer"
    code = "unsupported_store_version"
    with pytest.raises(StoreError, match=re.escape(message)) as caught:
        run(SelfGraph.from_env().initialize())
    assert caught.value.code == code

    assert main(["entity", "list"]) == 1
    err = capsys.readouterr().err
    assert f"error[{code}]: {message}" in err
    assert caught.value.hint in err

    async def call():
        await mcp_server.configure(settings_from_env(tools="all"))
        try:
            return await mcp_server.build_server().call_tool("get_schema", {})
        finally:
            await mcp_server.configure()

    result = run(call())
    assert result.is_error
    assert result.structured_content == {**caught.value.to_dict(), "tool": "get_schema"}


def test_init_prints_a_servers_masked_address_and_version(monkeypatch, capsys):
    _hydradb_server(monkeypatch, "Neo4j/5.26.0 compatible - SlateDBGraph/0.6.1")
    monkeypatch.setenv("SELFGRAPH_URI", "bolt://neo4j:s3cret@127.0.0.1:1")
    assert main(["init"]) == 0
    printed = json.loads(capsys.readouterr().out)
    assert (printed["uri"], printed["server_version"]) == ("bolt://***@127.0.0.1:1", "HydraDB/0.6.1")


def test_hydradb_quickstart_python_snippet(monkeypatch, capsys):
    quickstart = (ROOT / "docs" / "quickstart.md").read_text().split("## Run HydraDB locally")[1]
    snippet = quickstart.split("```python\n")[1].split("```")[0]
    for version in ("0.6.0", "0.10.0", "0.6.0+build", "unknown"):
        _hydradb_server(monkeypatch, f"Neo4j/5.26.0 compatible - SlateDBGraph/{version}")
        exec(compile(snippet, "docs/quickstart.md", "exec"), {})
        assert capsys.readouterr().out == "Connected to HydraDB\n"
    _hydradb_server(monkeypatch, "Neo4j/5.26.0 compatible - SlateDBGraph/0.6.0-rc.1")
    with pytest.raises(StoreError, match="0.6.0-rc.1"):
        exec(compile(snippet, "docs/quickstart.md", "exec"), {})


def test_every_code_is_documented_and_its_hint_is_the_first_paragraph_of_its_section():
    assert _sections("Codes", "Messages") == HINTS
    assert get_args(ErrorCode) == tuple(HINTS)
    assert _sections("Warning codes", "Warnings and logging") == WARNING_HINTS
    assert _warning_codes() <= WARNING_HINTS.keys()


def test_inconsistent_snapshot_hint_and_export_docs_cover_both_cases():
    hint = HINTS["inconsistent_snapshot"]
    assert "inside a write on the same store" in hint
    assert "wait for the write on the same store to finish" in hint
    assert "Stop every writer first, then set `allow_inconsistent`" in hint
    assert "Ask the user before you set `allow_inconsistent` while anything writes." in hint
    exports = " ".join((ROOT / "docs" / "exports.md").read_text().split())
    assert (
        "When the export replaces an old file and the group cannot be kept, the old file has "
        "such a list, or the folder gives new files one, only the owner can read it."
    ) in exports
    assert "When the group cannot be kept, the old file has such a list" not in exports


def test_insert_warning_code_is_typed_as_the_documented_set_and_takes_a_custom_one():
    typed = get_type_hints(InsertWarning)["code"]
    assert set(get_args(typed)) == set(WARNING_HINTS)
    assert InsertWarning(code="my_check", message="x").model_dump()["code"] == "my_check"
    assert InsertWarning.model_json_schema()["properties"]["code"]["type"] == "string"
    assert "enum" not in InsertWarning.model_json_schema()["properties"]["code"]


@skip_without_cypher
def test_every_code_comes_back_from_a_real_call(monkeypatch, tmp_path):
    with monkeypatch.context() as hydra:
        _hydradb_server(hydra, "Neo4j/5.26.0 compatible - SlateDBGraph/0.5.0")
        unsupported = _code(SelfGraph.from_env().initialize)
    g = new_graph(namespace=unique_ns("codes"))
    two_rows = rows_cypher(g, 2)
    run(g.insert.facts(PEOPLE))
    run(g.entities.create("Augusta", "Person", aliases=["Augusta Ada"]))
    merged = run(
        g.insert.facts(
            {
                "entities": [{"name": "Augusta Ada", "type": "Person"}],
                "relations": [{**WORKS_AT, "from_entity": "person:augusta-ada", "to_entity": "company:acme"}],
            }
        )
    )
    merge_id, moved = merged.merges[0].id, merged.relations[0].id
    run(g.relations.certify(moved, by="test"))
    codes = {
        "relation_certified": _code(lambda: g.entities.unmerge(merge_id)),
        "unsupported_store_version": unsupported,
    }
    run(g.relations.uncertify(moved))
    run(g.entities.unmerge(merge_id))
    chained = run(g.entities.merge("company:acme", "company:globex")).merges[0].id
    run(g.entities.create("Initech", "Company"))
    run(g.entities.merge("company:initech", "company:acme"))
    run(g.entities.create("Bo", "Person"))
    bo = run(g.store.get_node(g.namespace, "Entity", "person:bo"))
    run(g.store.upsert_node(g.namespace, "Entity", "person:bo", {**bo, "retype_to": "person:ada"}))
    schema = {"relations": [{"type": "WORKS_AT", "from": {"types": ["Person"], "max_count": 1}}]}
    gs = new_graph(store=g.store, namespace=unique_ns("codes"), schema=schema, contradiction="supersede")
    run(
        gs.insert.facts(
            {**PEOPLE, "relations": [{**WORKS_AT, "to_entity": "company:acme", "event_time": "2024-01-01"}]}
        )
    )
    retired = run(gs.relations.list()).items[0].id
    run(gs.insert.facts({"relations": [{**WORKS_AT, "to_entity": "company:globex", "event_time": "2025-01-01"}]}))
    liked = run(gs.preferences.create("person:ada", "employer", "company:acme")).id
    run(gs.preferences.create("person:ada", "employer", "company:acme", stance="disinterest"))
    closed_graph = SelfGraph(store=HydraDBStore(CLOSED_PORT, auth="token"))
    run(closed_graph.close())
    closed_store = HydraDBStore(CLOSED_PORT, auth="token")
    run(closed_store.close())
    hydradb, no_token = HydraDBStore(CLOSED_PORT, auth="token"), HydraDBStore(CLOSED_PORT)
    postgres = PgHydraDBStore("postgresql://reader:pw@127.0.0.1:1/app", graph="work")
    denied = type("PostgresError", (Exception,), {"sqlstate": "42501"})("permission denied for table people")
    llm = LLMConfig(provider="openai", model="gpt-4o-mini")
    strict = {"schema": {"entities": [{"name": "Person"}]}, "schema_mode": "strict"}
    bare = SelfGraph(store=g.store, namespace=unique_ns("bare"), schema_mode="strict")
    versioned = unique_ns("versioned")
    run(SelfGraph(store=g.store, namespace=versioned, schema={"version": "2"}).entities.create("Ann", "Person"))
    outdated = SelfGraph(store=g.store, namespace=versioned, schema={"version": "1"})
    monkeypatch.setattr(HydraDBCloudStore, "_post", lambda self, body: (402, b"{}"))
    triggers = {
        "credential_in_project": lambda: plan_install(
            ["cursor"],
            user=False,
            remove=False,
            command="selfgraph",
            args=["mcp"],
            settings={"llm_api_key": "private-key"},
            cwd=tmp_path,
            home=tmp_path,
        ),
        "invalid_argument": lambda: g.entities.list(limit=0),
        "unknown_key": lambda: Extraction(entities=[{"name": "A", "type": "Person", "bogus": 1}]),
        "invalid_setting": lambda: check_settings(GraphSettings(store="bogus")),
        "llm_required": lambda: check_settings(GraphSettings(level="max")),
        "embedder_required": lambda: SelfGraph(store=g.store, seeds="embeddings"),
        "schema_required": lambda: bare.entities.list(),
        "schema_violation": lambda: g.insert.facts({"entities": [{"name": "Bo", "type": "Robot"}]}, **strict),
        "schema_outdated": lambda: outdated.entities.create("Bo", "Person"),
        "immutable_identity": lambda: g.entities.update("person:ada", type="Robot"),
        "unknown_reference": lambda: g.relations.create("person:ada", "KNOWS", "person:nobody"),
        "external_id_conflict": lambda: g.insert.facts(
            {
                "entities": [
                    {"name": "Crm Clash", "type": "Person", "external_ids": {"crm": "A"}},
                    {"name": "Crm Clash", "type": "Person", "external_ids": {"crm": "B"}},
                ]
            }
        ),
        "relation_invalidated": lambda: gs.relations.certify(retired, by="test"),
        "preference_invalidated": lambda: gs.preferences.update(liked, strength=0.5),
        "merge_reverted": lambda: g.entities.unmerge(merge_id),
        "merge_order": lambda: g.entities.unmerge(chained),
        "unfinished_move": lambda: g.entities.retype("person:bo", "Robot"),
        "invalid_cursor": lambda: g.entities.list(cursor="bogus"),
        "invalid_resolver_decision": lambda: g.insert.facts(
            {"entities": [{"name": "Cy", "type": "Person"}]}, resolver=_Resolver("person:nobody")
        ),
        "read_only_query": lambda: run_cypher("CREATE (n)"),
        "remote_code_disabled": lambda: mcp_server.index_code(paths=["https://example.test/team/app.git"]),
        "profile_required": lambda: _core_profile(
            monkeypatch, lambda: mcp_server.insert_text("x", source_id="s", replace_source=True)
        ),
        "unbound_variable": lambda: g.query({"nodes": [{"var": "n"}], "select": ["m.id"]}),
        "unsupported_plan": lambda: g.query({"nodes": [], "select": ["n.id"]}),
        "tool_not_served": lambda: _raise(mcp_server._unknown_tool("insert_text", True, "core", True)),
        "cypher_query_limit": lambda: g.run_cypher("RETURN 1 // " + " " * 65_536),
        "cypher_run_limit": lambda: g.run_cypher(*two_rows, max_rows=1),
        "scan_too_large": lambda: g.maintenance.duplicate_entities(max_comparisons=1),
        "delete_limit": lambda: g.maintenance.prune(older_than=datetime.now(timezone.utc), max_delete=0, dry_run=False),
        "missing_package": lambda: _without_kuzu(monkeypatch, str(tmp_path / "missing")),
        "outdated_package": lambda: _old_kuzu(monkeypatch, str(tmp_path / "old")),
        "not_found": lambda: g.entities.delete("person:nobody"),
        "already_exists": lambda: g.entities.create("Ada", "Person"),
        "extraction_failed": lambda: SelfGraph(
            store=g.store, llm=FakeLLM({"_EntitiesOut": RuntimeError("boom")})
        ).insert.text("Ada."),
        "llm_rate_limited": lambda: SelfGraph(
            store=g.store, llm=FakeLLM({"_EntitiesOut": _ProviderError(429)})
        ).insert.text("Ada."),
        "llm_auth_failed": lambda: _raise(_fatal(_ProviderError(401), llm, llm.model)),
        "llm_model_not_found": lambda: _raise(_fatal(_ProviderError(404), llm, llm.model)),
        "invalid_llm_output": lambda: SelfGraph(
            store=g.store, llm=FakeLLM({"_EntitiesOut": {"nothing": 1}})
        ).insert.text("Ada."),
        "invalid_prompt_template": lambda: SelfGraph(
            store=g.store, prompts={"entities": {"version": "v1", "system": "s", "user": "no placeholder"}}
        ),
        "invalid_stored_data": lambda: decode_entity({"id": "person:broken", "ns": "codes"}),
        "query_failed": lambda: g.run_cypher("RETURN ("),
        "inexact_value": lambda: _unreadable_decimal(monkeypatch, str(tmp_path / "unreadable")),
        "graph_closed": lambda: closed_graph.entities.list(),
        "store_closed": lambda: SelfGraph(store=closed_store).entities.list(),
        "store_unreachable": lambda: SelfGraph(store=Neo4jStore(CLOSED_PORT, auth=("neo4j", "pw"))).entities.list(),
        "store_locked": lambda: _raise(_kuzu_error(RuntimeError("IO exception: Could not set lock on file : g"), "x")),
        "store_migration_required": lambda: _kuzu_left_behind(monkeypatch, tmp_path / "left"),
        "store_not_started": lambda: _no_local_node(monkeypatch, tmp_path / "nonode"),
        "store_auth_failed": lambda: _raise(no_token._error(DriverError("Neo.ClientError.Security.Unauthorized", ""))),
        "database_not_found": lambda: _raise(hydradb._error(DriverError("", "database does not exist"))),
        "plan_limit": lambda: HydraDBCloudStore("acme", api_key="key").run_cypher("RETURN 1"),
        "wrong_engine": lambda: _raise(hydradb._error(DriverError("", "unsupported protocol version"))),
        "read_only_store": lambda: postgres.upsert_node("n", "Entity", "x", {}),
        "unsupported_read": lambda: postgres.count_nodes_by_ns("Entity"),
        "inconsistent_snapshot": lambda: _raise(inconsistent_snapshot("Neo4jStore")),
        "graph_unavailable": lambda: _raise(postgres._error(denied)),
        "write_too_large": lambda: hydradb.upsert_node("n", "Entity", "x", {"id": "x", "blob": "x" * 3_000_000}),
        "write_conflict": lambda: _raise(hydradb._error(DriverError("", "transaction conflict"))),
        "store_busy": lambda: _busy_falkordb(monkeypatch).run_cypher("RETURN 1"),
        "connection_lost": lambda: _busy_falkordb(monkeypatch, _DroppedGraph()).run_cypher("RETURN 1"),
        "internal_error": lambda: _raise(internal_error(RuntimeError("boom"))),
    }
    codes |= {code: _code(call) for code, call in triggers.items()}
    assert codes == {code: code for code in HINTS}


def test_the_identity_and_cursor_errors_name_their_argument():
    g = new_graph()
    run(g.insert.facts(PEOPLE))

    with pytest.raises(SelfGraphError) as raised:
        run(g.entities.update("person:ada", type="Robot"))
    assert (raised.value.code, raised.value.field) == ("immutable_identity", "type")

    with pytest.raises(SelfGraphError) as raised:
        run(g.entities.list(cursor="bogus"))
    assert (raised.value.code, raised.value.field) == ("invalid_cursor", "cursor")


class Foo:
    """A class JSON cannot hold."""


def _documented_messages():
    """Every backticked message in the last column of a docs/errors.md Messages table.

    @return (set[str]): the messages.
    """
    part = DOCS[DOCS.index("\n## Messages\n") :]
    return set(re.findall(r"^\|.*\| `([^`]+)` \|$", part, re.M))


@pytest.mark.parametrize("value", [float("nan"), float("inf"), float("-inf"), Foo()])
def test_a_value_json_cannot_hold_reports_the_documented_message(value):
    g = new_graph()
    with pytest.raises(ValidationError) as raised:
        run(g.entities.create("Ada", "Person", properties={"score": value}))
    assert str(raised.value).replace("properties", "<field>", 1) in _documented_messages()


def test_a_dropped_connection_is_retryable_and_a_failed_connect_is_not(monkeypatch):
    from neo4j.exceptions import ServiceUnavailable

    uri = "bolt://127.0.0.1:7687"
    dropped = [
        ServiceUnavailable("Failed to read from defunct connection IPv4Address(('127.0.0.1', 7687))"),
        ServiceUnavailable("Failed to connect to server. Caused by: read ECONNRESET"),
        ServiceUnavailable("Connection was closed by server"),
    ]
    failed = [
        ServiceUnavailable(
            "Couldn't connect to 127.0.0.1:7687:\nConnection to 127.0.0.1:7687 closed with incomplete handshake"
        ),
        ServiceUnavailable("Failed to connect to server. Caused by: connect ECONNREFUSED 127.0.0.1:7687"),
    ]
    mapped = [query_error(exc, uri, None, "Cypher", lambda _: False) for exc in dropped + failed]
    assert [(type(e), e.code, e.retryable) for e in mapped] == [(TransientError, "connection_lost", True)] * 3 + [
        (StoreError, "store_unreachable", False)
    ] * 2
    assert str(mapped[2]) == "lost the connection to bolt://127.0.0.1:7687: Connection was closed by server"
    with pytest.raises(TransientError) as caught:
        run(_busy_falkordb(monkeypatch, _DroppedGraph()).run_cypher("RETURN 1"))
    assert (caught.value.code, str(caught.value)) == (
        "connection_lost",
        "lost the connection to FalkorDB at localhost:6379: Connection closed by server",
    )
    with pytest.raises(StoreError) as refused:
        run(_busy_falkordb(monkeypatch, _RefusedGraph()).run_cypher("RETURN 1"))
    assert (refused.value.code, refused.value.retryable, str(refused.value)) == (
        "store_unreachable",
        False,
        "failed connecting to FalkorDB at localhost:6379: connection refused",
    )
    with socket.create_server(("127.0.0.1", 0)) as server:

        async def check():
            loop = asyncio.get_running_loop()
            accepting = loop.run_in_executor(None, lambda: server.accept()[0].close())
            store = Neo4jStore(f"bolt://127.0.0.1:{server.getsockname()[1]}", auth=("neo4j", "x"))
            try:
                with pytest.raises(StoreError) as caught:
                    await store.run_cypher("RETURN 1")
            finally:
                await store.close()
                await accepting
            return caught.value

        err = run(check())
    assert (type(err), err.code, err.retryable) == (StoreError, "store_unreachable", False)


class _BoltReply:
    counters = None

    def keys(self):
        return []

    def __aiter__(self):
        return self

    async def __anext__(self):
        raise StopAsyncIteration

    async def consume(self):
        return self


class _Bolt:
    def __init__(self, error=None, commit=None):
        """A Bolt driver whose server fails every statement in a transaction with error, and its commit with commit.

        @param error (Exception | None): what a statement in a transaction raises, or None.
        @param commit (Exception | None): what the commit raises, or None.
        """
        self.error, self.commit_error, self.tries, self.sent = error, commit, 0, []

    def session(self, **_):
        return self

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        pass

    async def begin_transaction(self):
        self.tries += 1
        return self

    async def run(self, query, params=None):
        self.sent.append((query, params))
        if self.error is not None:
            raise self.error
        return _BoltReply()

    async def commit(self):
        if self.commit_error is not None:
            raise self.commit_error

    async def rollback(self):
        pass

    async def close(self):
        pass


def _bolt_write(driver, write):
    store = Neo4jStore("bolt://127.0.0.1:1")
    run(store._driver.close())
    store._driver = driver
    graph = SelfGraph(store)
    graph._ready = True
    return graph._run_tx(write, False)


async def _upsert(tx):
    await tx.upsert_node("ns", "Source", "s", {"id": "s", "ns": "ns"})


def test_a_bolt_commit_that_loses_its_reply_is_not_run_again():
    from neo4j.exceptions import IncompleteCommit

    driver = _Bolt(commit=IncompleteCommit("Failed to read from defunct connection"))
    with pytest.raises(StoreError) as raised:
        run(_bolt_write(driver, _upsert))
    assert (raised.value.code, raised.value.retryable, driver.tries) == ("connection_lost", False, 1)
    assert "the write may already be stored" in str(raised.value)
    assert "read it back first" in raised.value.to_dict()["hint"]


@pytest.mark.parametrize(
    ("code", "expected", "tries"),
    [
        ("Neo.TransientError.General.MemoryPoolOutOfMemoryError", "write_too_large", 1),
        ("Neo.ClientError.Statement.EntityNotFound", "write_conflict", 12),
    ],
)
def test_a_bolt_out_of_memory_is_not_retried_and_a_deleted_node_is(monkeypatch, code, expected, tries):
    monkeypatch.setattr("selfgraph.client._TX_RETRY_BASE_DELAY", 0)
    driver = _Bolt(error=DriverError(code, "dbms.memory.transaction.total.max threshold reached"))
    with pytest.raises(StoreError) as raised:
        run(_bolt_write(driver, _upsert))
    assert (raised.value.code, driver.tries) == (expected, tries)
    if expected == "write_too_large":
        assert "dbms.memory.transaction.total.max" in str(raised.value)
        assert "split the write" in str(raised.value)


def test_bolt_writes_split_by_size_and_refuse_a_row_too_large():
    driver = _Bolt()
    rows = [(f"s{i}", {"id": f"s{i}", "ns": "ns", "text": "x" * 3_000_000}) for i in range(5)]

    async def write(tx):
        await tx.upsert_nodes("ns", "Source", rows)

    run(_bolt_write(driver, write))
    sizes = [len(params["rows"]) for query, params in driver.sent if "UNWIND" in query]
    assert sizes == [2, 2, 1]

    big = {"id": "s", "ns": "ns", "text": "x" * 9_000_000}
    for huge in (
        lambda tx: tx.upsert_node("ns", "Source", "s", big),
        lambda tx: tx.upsert_nodes("ns", "Source", [("s", big)]),
        lambda tx: tx.create_edge("ns", "KNOWS", "Entity", "a", "Entity", "b", big),
        lambda tx: tx.create_edges("ns", "Entity", "Entity", [("KNOWS", "a", "b", big)]),
        lambda tx: tx.update_current_edge("ns", "s", big),
    ):
        driver = _Bolt()
        with pytest.raises(StoreError) as raised:
            run(_bolt_write(driver, huge))
        assert (raised.value.code, driver.sent) == ("write_too_large", [])


def test_a_bolt_server_that_refuses_the_constraint_statement_is_the_wrong_engine():
    store = Neo4jStore("bolt://127.0.0.1:1")
    run(store._driver.close())
    store._driver = _Bolt(error=DriverError("Neo.ClientError.Statement.SyntaxError", "Invalid input 'CONSTRAINT'"))
    store._driver.begin_transaction = None
    with pytest.raises(StoreError) as raised:
        run(store.initialize())
    assert raised.value.code == "wrong_engine"
    assert "use store 'hydradb'" in str(raised.value)


def test_a_failed_connection_reads_in_plain_words():
    lookup = RuntimeError("Failed to DNS resolve address nohost.invalid:7687")
    lookup.__cause__ = socket.gaierror(socket.EAI_NONAME, "Name or service not known")
    refused = ConnectionRefusedError(errno.ECONNREFUSED, "Connection refused")
    assert [connection_reason(lookup), connection_reason(refused)] == ["host not found", "connection refused"]


def test_a_refused_connection_reads_in_plain_words_when_windows_reports_another_errno():
    refused = ConnectionRefusedError(errno.EINVAL, "The remote computer refused the network connection")
    wrapped = RuntimeError("Couldn't connect to 127.0.0.1:1 (reason [WinError 1225])")
    wrapped.__cause__ = refused
    dangling = RuntimeError("Cannot connect to API: ")
    dangling.__cause__ = refused
    assert [connection_reason(refused), connection_reason(wrapped)] == ["connection refused", "connection refused"]
    assert error_reason(dangling) == "Cannot connect to API: connection refused"


def test_an_error_carries_its_code_hint_retryability_and_both_docs_links():
    missing = NotFoundError("Entity", "person:nobody")
    assert missing.to_dict() == {
        "error": "Entity 'person:nobody' does not exist",
        "error_type": "NotFoundError",
        "code": "not_found",
        "retryable": False,
        **error_links("not_found"),
    }
    assert [TransientError().retryable, StoreError().retryable] == [True, False]
    guide, _, section = missing.agent_guide.partition("#")
    assert pathlib.Path(guide).is_absolute() and section == "not_found"
    assert f"#### `{section}`" in pathlib.Path(guide).read_text(encoding="utf-8")


def test_docs_link_uses_the_release_tag_and_main_for_a_dev_build(monkeypatch):
    import selfgraph

    base = "https://github.com/hydra-db/selfgraph/blob/{}/docs/errors.md#not_found"
    monkeypatch.setattr(selfgraph, "__version__", "0.3.0")
    assert NotFoundError("Entity", "person:nobody").docs == base.format("v0.3.0")
    monkeypatch.setattr(selfgraph, "__version__", "0.3.1.dev0")
    assert NotFoundError("Entity", "person:nobody").docs == base.format("main")


def test_a_missing_entity_names_the_namespace_and_the_closest_id_of_its_type():
    ns = unique_ns("missing")
    g = new_graph(namespace=ns)
    run(g.insert.facts({"entities": [{"name": "Ada", "type": "Person"}, {"name": "Acme", "type": "Company"}]}))
    with pytest.raises(NotFoundError) as near:
        run(g.entities.update("person:ad", name="Ad"))
    with pytest.raises(NotFoundError) as far:
        run(g.entities.delete("person:zzzz"))
    assert str(near.value) == f"Entity 'person:ad' does not exist in namespace '{ns}'; did you mean 'person:ada'?"
    assert str(far.value) == f"Entity 'person:zzzz' does not exist in namespace '{ns}'"
    run(g.insert.facts({"entities": [{"name": "Belxy", "type": "Person"}, {"name": "Kelvo", "type": "Person"}]}))
    with pytest.raises(NotFoundError, match="; did you mean 'person:kelvo'\\?$"):
        run(g.entities.delete("person:belvo"))
    run(g.insert.facts({"entities": [{"name": f"A{i:03d}", "type": "Person"} for i in range(500)]}))
    run(g.insert.facts({"entities": [{"name": "Zelda", "type": "Person"}]}))
    for typo in ("person:zeld", "person:zalda"):
        with pytest.raises(NotFoundError, match="; did you mean 'person:zelda'\\?$"):
            run(g.entities.delete(typo))


def test_reads_name_the_namespace_and_the_closest_id_of_a_missing_entity():
    ns = unique_ns("missing-read")
    g = new_graph(namespace=ns)
    run(g.insert.facts({"entities": [{"name": "Ada Lovelace", "type": "Person"}, {"name": "Acme", "type": "Company"}]}))
    reads = (
        lambda: g.neighbors("person:ada-lovelac"),
        lambda: g.find_path("person:ada-lovelac", "company:acme"),
        lambda: g.find_path("company:acme", "person:ada-lovelac"),
        lambda: g.retrieve(entity_ids=["company:acme", "person:ada-lovelac"]),
    )
    for read in reads:
        with pytest.raises(NotFoundError) as exc:
            run(read())
        assert str(exc.value) == (
            f"Entity 'person:ada-lovelac' does not exist in namespace '{ns}'; did you mean 'person:ada-lovelace'?"
        )


@pytest.mark.parametrize(
    ("facts", "code", "field"),
    [
        ({"entities": [{"name": "Ada", "type": "Person", "bogus": 1}]}, "unknown_key", "entities[0].bogus"),
        ({"entities": [{"type": "Person"}]}, "invalid_argument", "entities[0].name"),
    ],
)
def test_bad_input_names_the_field_at_fault(facts, code, field):
    with pytest.raises(SelfGraphError) as exc:
        Extraction(**facts)
    assert (exc.value.code, exc.value.to_dict()["field"]) == (code, field)


@pytest.mark.parametrize("facts", [{1: "x"}, {None: []}, {(1, 2): "y"}])
def test_a_non_string_top_level_key_is_a_coded_error(facts):
    with pytest.raises(SelfGraphError) as exc:
        as_input(Extraction, facts, "facts")
    assert exc.value.code == "unknown_key"
    assert "keys must be strings" in str(exc.value)


@pytest.mark.parametrize(
    ("settings", "code", "field"),
    [
        ({"store": "bogus"}, "invalid_setting", "store"),
        ({"level": "max"}, "llm_required", None),
        ({"llm_timeout": "-1"}, "invalid_setting", "llm_timeout"),
    ],
)
def test_settings_fail_with_a_narrow_code(settings, code, field):
    with pytest.raises(SelfGraphError) as exc:
        check_settings(GraphSettings(**settings))
    assert (exc.value.code, exc.value.to_dict().get("field")) == (code, field)


@skip_without_cypher
def test_query_failed_escapes_control_characters():
    assert escape_controls("a\x1b[2Jb\nc\td\x00\x7f\x85e") == "a\\x1b[2Jb\\nc\\td\\x00\\x7f\\x85e"
    assert escape_controls("a\u202eb") == "a\\u202eb"
    assert escape_controls("a\u200bb\u200cc\u200dd\ufeffe") == "a\\u200bb\\u200cc\\u200dd\\ufeffe"
    assert escape_controls("a\u2066b\u2069c") == "a\\u2066b\\u2069c"
    assert escape_controls("hello world") == "hello world"
    detail = _kuzu_error(RuntimeError("a\tb  c\x85d\u202ee"), "Kuzu query failed")
    assert str(detail) == "Kuzu query failed: a\\tb c\\x85d\\u202ee"
    assert "\t" not in str(detail) and "\x85" not in str(detail) and "\u202e" not in str(detail)
    with pytest.raises(StoreError) as exc:
        run(new_graph().run_cypher("RETURN (\x1b[2J"))
    assert exc.value.code == "query_failed"
    assert "\x1b" not in str(exc.value)
    assert "\\x1b" in str(exc.value)


def test_only_a_selfgraph_key_violation_is_retried():
    neo4j, memgraph = (
        "Neo.ClientError.Schema.ConstraintValidationFailed",
        "Memgraph.ClientError.MemgraphError.MemgraphError",
    )
    cases = [
        (neo4j, "Node(7) already exists with label `Employee` and property `name` = 'Jane Doe'", False),
        (neo4j, "Node(7) already exists with label `Entity` and properties `id` = 'p:j', `ns` = 'x'", True),
        (memgraph, "Unable to commit due to unique constraint violation on :Employee(name)", False),
        (memgraph, "Unable to commit due to unique constraint violation on :Entity(id, ns)", True),
    ]
    mapped = [_translate_cypher_error(DriverError(code, message), "bolt://h:1", None) for code, message, _ in cases]
    assert [(e.retryable, e.code) for e in mapped] == [
        (retryable, "write_conflict" if retryable else "query_failed") for _, _, retryable in cases
    ]


@pytest.mark.parametrize("kind", ["list", "map"])
def test_cypher_result_depth_is_a_coded_error(kind):
    from selfgraph.errors import ValidationError
    from selfgraph.models import CypherResult

    value = 1
    for _ in range(254):
        value = [value] if kind == "list" else {"a": value}
    assert CypherResult(rows=[{"x": value}]).rows == [{"x": value}]
    value = [value] if kind == "list" else {"a": value}
    with pytest.raises(ValidationError) as caught:
        CypherResult(rows=[{"x": value}])
    assert caught.value.code == "invalid_argument"
    assert caught.value.field == "rows"
    assert str(caught.value) == "run_cypher result exceeds the maximum nesting depth of 254"


@pytest.mark.parametrize(
    ("code", "hint"),
    [
        (
            "invalid_argument",
            "An argument, input field, or option has an invalid value. Use the message and `field` to locate it and supply the required type, format, or range.",
        ),
        (
            "unknown_key",
            "The call does not accept the key or option named in the message. Rename it to the `did you mean` suggestion when present; otherwise check the accepted keys for that call. Preserve the intended value.",
        ),
        (
            "invalid_setting",
            "A graph setting is missing or invalid. Correct the setting named by the message or `field` in the graph options, CLI flag, or corresponding `SELFGRAPH_*` environment variable, then reconnect.",
        ),
        (
            "schema_violation",
            "The write contains facts that do not match the strict schema. Correct the types, properties, endpoints, or relation counts identified in the message and retry the write. Ask the user before changing the schema or its mode.",
        ),
        (
            "unknown_reference",
            "An entity or relation id in the input does not exist in the active namespace. Correct the referenced id or namespace, or create the referenced object first when supported by the facts.",
        ),
        (
            "invalid_cursor",
            "The cursor is malformed or does not match this listing. Restart the listing without a cursor, then pass its returned `next_cursor` unchanged with the same filters.",
        ),
        (
            "not_found",
            "The requested object id was not found in the active namespace. Check the id and namespace in the message; use the `did you mean` id when present, or list objects in that namespace to find the correct id. Do not create a placeholder to bypass the error.",
        ),
        (
            "graph_closed",
            "This graph instance has been closed and cannot be reused. Create a new store and graph instance before making another call.",
        ),
        (
            "store_closed",
            "This store instance has been closed because the last SelfGraph using it closed or close() was called on the store. Open a new store for the next graph; do not reuse the closed store.",
        ),
        (
            "store_unreachable",
            "The connection to the backend failed. Check the host, port, and reason in the message, verify the server is running and reachable from this process, and correct the address or network access before retrying.",
        ),
        (
            "store_locked",
            "Another process has the embedded database open. On Linux and macOS, `lsof` with the file's path lists that process's id. Stop it, set `kuzu_busy_timeout` to wait for it, or use a different database path, then open the store again. Do not delete database files to release the lock.",
        ),
        (
            "store_auth_failed",
            "The backend credentials are missing or were rejected. Supply valid credentials with `auth`, `--auth`, or `SELFGRAPH_AUTH`, then reconnect. Keep credentials out of source code and error reports.",
        ),
        (
            "database_not_found",
            "The database named in the connection settings does not exist: the server has no database of that name, or read-only mode found no store file or graph to open. Correct the database name or path, or ask the user to create that database, then reconnect.",
        ),
        (
            "wrong_engine",
            "The server does not match the configured store backend. Check which engine is running at the configured host and port, then correct the `store` setting or server address before reconnecting.",
        ),
    ],
)
def test_actionable_error_hints(code, hint):
    exc = SelfGraphError("invalid input", code=code)
    assert exc.hint == hint
    assert exc.to_dict()["hint"] == hint
    assert "\n" not in hint


def test_a_postgres_password_in_the_uri_query_stays_out_of_errors():
    store = PgHydraDBStore("postgresql://127.0.0.1:1/app?user=reader&password=s3cr%23et", graph="work")
    refused = store._error(ConnectionRefusedError(errno.ECONNREFUSED, "refused"))
    rejected = store._error(type("PgError", (Exception,), {"sqlstate": "28P01"})("password s3cr#et and s3cr%23et"))
    assert str(refused) == "cannot reach Postgres at 'postgresql://127.0.0.1:1/app': connection refused"
    assert (rejected.code, str(rejected)) == ("store_auth_failed", "Postgres rejected the login: password *** and ***")
    with pytest.raises(ValidationError, match="unencoded character") as raw:
        PgHydraDBStore("postgresql://reader:sec/ret@db/app", graph="work")
    assert "sec/ret" not in str(raw.value)


@pytest.mark.parametrize(
    ("receipt", "expected"),
    [
        (
            ("uv-receipt.toml", '[tool]\nrequirements = [{ name = "selfgraph", extras = ["mcp"] }]\n'),
            'uv tool install "selfgraph[mcp,kuzu]" --force',
        ),
        (
            ("uv-receipt.toml", '[tool]\nrequirements = [{ name = "selfgraph", specifier = "==0.3.0" }]\n'),
            'uv tool install "selfgraph[kuzu]" --force',
        ),
        (("pipx_metadata.json", "{}"), 'pipx inject selfgraph "kuzu>=0.11.3"'),
    ],
)
def test_the_install_command_goes_through_the_tool_that_installed_selfgraph(monkeypatch, tmp_path, receipt, expected):
    from selfgraph.errors import install_command

    if receipt:
        (tmp_path / receipt[0]).write_text(receipt[1])
    monkeypatch.setattr(sys, "prefix", str(tmp_path))
    assert install_command("kuzu") == expected


@pytest.mark.parametrize(
    ("uv", "expected"),
    [
        ("/bin/uv", '/bin/uv pip install --python /venv/bin/python "selfgraph[kuzu]"'),
        (None, '/venv/bin/python -m pip install "selfgraph[kuzu]"'),
    ],
)
def test_the_install_command_outside_a_tool_installs_into_the_running_interpreter(monkeypatch, tmp_path, uv, expected):
    from selfgraph.errors import install_command

    monkeypatch.setattr(sys, "prefix", str(tmp_path))
    monkeypatch.setattr(sys, "executable", "/venv/bin/python")
    monkeypatch.setattr("selfgraph.errors.on_path", lambda name: uv if name == "uv" else None)
    assert install_command("kuzu") == expected


def test_the_install_command_runs_a_quoted_windows_python_in_powershell(monkeypatch, tmp_path):
    from selfgraph.errors import install_command

    monkeypatch.setattr(sys, "prefix", str(tmp_path))
    monkeypatch.setattr(sys, "executable", "C:\\My Py\\python.exe")
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr("selfgraph.errors.on_path", lambda name: None)
    assert install_command("kuzu") == '& "C:\\My Py\\python.exe" -m pip install "selfgraph[kuzu]" in PowerShell'


def test_a_deleted_id_says_it_was_deleted_and_suggests_nothing():
    g = new_graph(namespace=unique_ns("deleted"))
    run(g.insert.facts({"entities": [{"type": "Person", "name": n} for n in ("Ann", "Ana")]}))
    run(g.entities.delete("person:ana"))
    with pytest.raises(NotFoundError) as raised:
        run(g.neighbors("person:ana"))
    assert str(raised.value) == f"Entity 'person:ana' does not exist in namespace {g.namespace!r}; it was deleted"
    run(g.close())


def test_a_create_that_shares_an_id_names_the_stored_entity():
    g = new_graph(namespace=unique_ns("same-id"))
    run(g.entities.create(type="Language", name="C++"))
    with pytest.raises(ConflictError) as raised:
        run(g.entities.create(type="Language", name="C plus plus"))
    assert str(raised.value) == (
        "Entity 'language:c-plus-plus' already exists as 'C++', which has the same id as 'C plus plus'"
    )
    run(g.close())


def test_a_failing_context_renderer_raises_a_coded_error_with_its_cause():
    g = new_graph(namespace=unique_ns("renderer"))
    run(g.insert.facts({"entities": [{"type": "Person", "name": "Ann"}]}))
    with pytest.raises(ValidationError) as raised:
        run(g.retrieve("Ann", context_format=lambda data: data.missing))
    assert (raised.value.field, type(raised.value.__cause__)) == ("context_format", AttributeError)
    assert str(raised.value).startswith("context renderer failed: ")
    run(g.close())


def test_a_number_as_row_event_time_says_what_is_accepted():
    g = new_graph(namespace=unique_ns("row-time"))
    rel = {"from_entity": "person:ann", "type": "KNOWS", "to_entity": "person:bob", "event_time": True}
    facts = {"entities": [{"type": "Person", "name": n} for n in ("Ann", "Bob")], "relations": [rel]}
    with pytest.raises(ValidationError, match=r"event_time: expected an ISO 8601 string or a datetime, got boolean"):
        run(g.insert.facts(facts))
    run(g.close())


def test_an_unsafe_integer_names_its_property_and_no_rounded_value():
    g = new_graph(namespace=unique_ns("unsafe-int"))
    entity = {"type": "Person", "name": "Cy", "properties": {"big": 9007199254740993.0}}
    with pytest.raises(ValidationError) as raised:
        run(g.insert.facts({"entities": [entity]}))
    message = "entity property and external id integer is outside the safe range; store 'big' as a string"
    assert (str(raised.value), raised.value.field) == (message, "big")
    run(g.close())


def test_a_store_object_in_from_env_says_to_pass_it_to_selfgraph():
    with pytest.raises(ValidationError) as raised:
        SelfGraph.from_env(store=SQLiteStore(":memory:"))
    assert (raised.value.code, raised.value.field) == ("invalid_setting", "store")
    assert str(raised.value) == (
        "store takes a store name such as 'sqlite', got SQLiteStore; pass a store object to SelfGraph(...) instead"
    )


def test_a_nul_in_a_path_is_a_validation_error(tmp_path):
    for make in (lambda: SQLiteStore("a\0b"), lambda: KuzuStore("a\0b")):
        with pytest.raises(ValidationError, match="^path cannot hold a NUL character$"):
            make()
    g = SelfGraph(SQLiteStore(":memory:"))
    with pytest.raises(ValidationError, match="^roots cannot hold a NUL character$"):
        run(g.code.index(str(tmp_path / "a\0b")))
    run(g.close())


def test_library_warnings_carry_an_origin_and_host_loggers_stay_as_they_are(monkeypatch, capsys):
    from selfgraph import CypherStore, retrieval

    monkeypatch.setattr(logging.getLogger(), "handlers", [])
    retrieval._log.warning("kept apart")
    notifications = logging.getLogger("neo4j.notifications")
    level = notifications.level
    CypherStore("bolt://127.0.0.1:1")
    assert (retrieval._log.name, capsys.readouterr().err, notifications.level) == (
        "selfgraph.retrieval",
        "selfgraph: kept apart\n",
        level,
    )


def test_a_graph_dropped_without_close_warns_naming_its_store():
    graph = SelfGraph(SQLiteStore(":memory:"))
    with pytest.warns(ResourceWarning, match="^SelfGraph on SQLiteStore was not closed") as caught:
        del graph
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and not any("was not closed" in str(w.message) for w in caught):
            gc.collect()
            time.sleep(0.01)


def test_a_record_read_back_prints_without_empty_write_fields():
    g = new_graph(namespace=unique_ns("repr"))
    run(g.insert.facts({"entities": [{"type": "Person", "name": "Ann"}]}))
    shown = repr(run(g.entities.get("person:ann")))
    assert shown.startswith("Entity(id='person:ann', type='Person', name='Ann'")
    assert "warnings" not in shown and "outcome" not in shown
    run(g.close())


def test_a_custom_extractor_can_report_its_own_warning_code():
    from selfgraph import EntityInput, Extraction, InsertWarning

    class Custom:
        async def extract(self, document):
            return Extraction(entities=[EntityInput(type="Person", name="Ann")])

        def pop_warnings(self):
            return [InsertWarning(code="my_check", message="odd text")]

    graph = new_graph(namespace=unique_ns("customcode"), extractor=Custom())
    result = run(graph.insert.text("Ann is here."))
    assert [e.id for e in result.entities] == ["person:ann"]
    assert "my_check" in {w.code for w in result.warnings}


def test_identity_hints_name_retype_and_merge():
    g = new_graph()
    run(g.insert.facts({"entities": [{"name": "Ann", "type": "Person"}, {"name": "Ann", "type": "Tool"}]}))
    with pytest.raises(ValidationError) as changed:
        run(g.entities.update("person:ann", type="Tool"))
    assert "Change an entity's type with `entities.retype`" in changed.value.hint
    with pytest.raises(SelfGraphError) as taken:
        run(g.entities.retype("person:ann", "Tool"))
    assert taken.value.code == "already_exists"
    assert "merge the two entities, or pick another type or name" in taken.value.hint


def test_cli_and_mcp_name_their_own_fix():
    from selfgraph.errors import EMBEDDER_HINT, RERANK_EMBEDDER_HINT, RETYPE_HINT, surface_hint

    seeds = f"seeds 'embeddings' needs an embedder: {EMBEDDER_HINT}"
    rerank = f"rerank 'embeddings' needs an embedder: {RERANK_EMBEDDER_HINT}"
    assert surface_hint(seeds, mcp=True).endswith("the MCP server cannot take one; set seeds to bm25 or synonyms")
    assert surface_hint(rerank, mcp=True).endswith("the MCP server cannot take one; set rerank to lexical")
    assert surface_hint(RETYPE_HINT) == "run selfgraph entity retype ID TYPE to change its type"
    with pytest.raises(ValidationError) as raised:
        run(new_graph().entities.get("Acme"))
    assert str(raised.value).endswith("; to look one up by name, use entities.find")
    assert surface_hint(str(raised.value)).endswith("run selfgraph entity find NAME")
    assert surface_hint(str(raised.value), mcp=True).endswith("call find_entities")


def test_graph_errors_say_what_reads_the_llm_variables_and_that_a_store_is_needed(monkeypatch):
    from selfgraph import SyncSelfGraph

    monkeypatch.setenv("SELFGRAPH_LLM_PROVIDER", "openai")
    monkeypatch.setenv("SELFGRAPH_LLM_MODEL", "gpt-x")
    with pytest.raises(ValidationError, match=r"and use SelfGraph\.from_env\)$"):
        SelfGraph(new_graph().store, level="max")
    for make in (SelfGraph, SyncSelfGraph):
        with pytest.raises(ValidationError, match="use SelfGraph.from_env") as raised:
            make()
        assert raised.value.field == "store"


def test_input_errors_suggest_the_meant_key_and_list_every_unknown_one():
    g = new_graph()
    with pytest.raises(ValidationError, match=r"did you mean 'max_nodes' or 'k'\?$"):
        run(g.retrieve("Ann", limit=5))
    facts = {
        "relations": [{"source": "person:ann", "type": "KNOWS", "target": "tool:ann"}],
        "entities": [{"kind": "x", "type": "P", "name": "q"}],
    }
    with pytest.raises(ValidationError) as raised:
        run(g.insert.facts(facts))
    assert str(raised.value).startswith("unknown key 'kind' in facts.entities[0]")
    assert str(raised.value).endswith("; also unknown: relations[0].source, relations[0].target")
    assert raised.value.field == "entities[0].kind"
    with pytest.raises(ValidationError, match="did you mean 'from_entity'"):
        run(g.insert.facts({"relations": facts["relations"]}))


def test_facts_errors_give_the_input_path_and_the_fix():
    g = new_graph()
    when = {"e": [1, {"dict": datetime(2024, 1, 1, tzinfo=timezone.utc)}]}
    with pytest.raises(ValidationError) as raised:
        run(g.insert.facts({"entities": [{"type": "P", "name": "q", "properties": when}]}))
    assert str(raised.value) == (
        "invalid facts: entities[0].properties.e[1].dict: cannot hold Date values; use an ISO 8601 string"
    )
    assert raised.value.field == "entities[0].properties.e[1].dict"
    day = datetime(2024, 1, 1, tzinfo=timezone.utc)
    for properties, paths in (
        ({"dict": {"a": day}, "a": 1}, ["dict.a"]),
        ({"dict": {"dict": {"list": day}}}, ["dict.dict.list"]),
        ({"list": [day, [day]], "0": 1}, ["list[0]", "list[1][0]"]),
    ):
        with pytest.raises(ValidationError) as raised:
            run(g.insert.facts({"entities": [{"type": "P", "name": "q", "properties": properties}]}))
        assert re.findall(r"entities\[0\]\.properties\.(\S+):", str(raised.value)) == paths
        assert raised.value.field == f"entities[0].properties.{paths[0]}"
    with pytest.raises(ValidationError, match=r"^invalid facts: expected object, got a string; parse the JSON first$"):
        run(g.insert.facts('{"entities": []}'))


def test_a_preference_names_every_unknown_entity():
    g = new_graph()
    with pytest.raises(ValidationError) as raised:
        run(g.preferences.create("person:ann", "editor", "tool:vim", about_entity="project:x"))
    assert str(raised.value) == (
        "preference references unknown entity 'tool:vim'; preference about_entity references unknown entity 'project:x'"
    )
    assert (raised.value.code, raised.value.field) == ("unknown_reference", "value_entity")
    preference = {"subject_entity": "person:ann", "key": "editor", "value_entity": "tool:vim"}
    with pytest.raises(ValidationError) as raised:
        run(g.insert.facts({"preferences": [preference]}))
    assert (raised.value.code, raised.value.field) == ("unknown_reference", "preferences[0].subject_entity")
    run(g.entities.create("Vim", "Tool"))
    with pytest.raises(ValidationError, match="unknown subject entity 'person:ann'") as raised:
        run(g.preferences.create("person:ann", "editor", "tool:vim"))
    assert (raised.value.code, raised.value.field) == ("unknown_reference", "subject_entity")


def test_bad_choices_name_the_argument_at_fault():
    from selfgraph import DefaultResolver

    g = new_graph()
    run(g.entities.create("Ann", "Person"))
    calls = {
        "seeds": lambda: SelfGraph(g.store, seeds="foo"),
        "extraction": lambda: SelfGraph(g.store, extraction="foo"),
        "rerank": lambda: run(g.retrieve("Ann", rerank="foo")),
        "strategy": lambda: run(g.retrieve("Ann", strategy="foo")),
        "stance": lambda: run(g.preferences.create("person:ann", "k", "person:ann", stance="love")),
        "threshold": lambda: DefaultResolver(threshold=2),
    }
    for field, call in calls.items():
        with pytest.raises(ValidationError) as raised:
            call()
        assert raised.value.field == field, field


def test_an_empty_text_names_the_argument_at_fault(capsys):
    from selfgraph import entity_id
    from selfgraph.cli import main

    g = new_graph()
    run(g.entities.create("Ann", "Person"))
    ann = "person:ann"
    for field, call in (
        ("name", lambda: run(g.entities.create("", "Person"))),
        ("type", lambda: run(g.entities.create("x", " "))),
        ("name", lambda: run(g.entities.update(ann, name=""))),
        ("type", lambda: run(g.entities.retype(ann, " "))),
        ("name", lambda: run(g.entities.find(""))),
        ("type", lambda: entity_id("", "x")),
        ("from_entity", lambda: run(g.relations.create("", "KNOWS", ann))),
        ("type", lambda: run(g.relations.create(ann, "", ann))),
        ("type", lambda: run(g.relations.create(ann, "--", ann))),
        ("id", lambda: run(g.relations.get(""))),
        ("key", lambda: run(g.preferences.create(ann, "", ann))),
        ("value_entity", lambda: run(g.preferences.create(ann, "editor", ""))),
        ("title", lambda: run(g.decisions.create(""))),
        ("actor_entity", lambda: run(g.decisions.create("Ship", actor_entity=""))),
        ("merge_id", lambda: run(g.entities.unmerge(""))),
        ("old", lambda: run(g.maintenance.rename_type("", "Tool"))),
    ):
        with pytest.raises(ValidationError, match="cannot be empty") as raised:
            call()
        assert raised.value.field == field, str(raised.value)
    assert main(["--store", "sqlite", "--uri", ":memory:", "entity", "create", "--name", "", "--type", "P"]) == 2
    assert "field: name" in capsys.readouterr().err.splitlines()


def test_bad_level_and_schema_mode_variables_are_invalid_settings(monkeypatch):
    for name in ("SELFGRAPH_LEVEL", "SELFGRAPH_SCHEMA_MODE", "SELFGRAPH_EXTRACTION"):
        monkeypatch.setenv(name, "foo")
        with pytest.raises(ValidationError) as raised:
            check_settings(settings_from_env())
        assert raised.value.code == "invalid_setting", name
        monkeypatch.delenv(name)


def test_swapped_entity_name_and_type_are_named_in_the_warning():
    g = new_graph(schema={"entities": [{"name": "Person"}]})
    created = run(g.entities.create("Person", "Bob Smith"))
    assert [w.message for w in created.warnings if w.code == "unknown_entity_type"] == [
        "entity bob-smith:person has unknown type 'Bob Smith'; its name 'Person' is a schema type, so name and type "
        "look swapped"
    ]


def test_regex_extraction_without_spacy_names_the_install_command(monkeypatch):
    from selfgraph.errors import install_command
    from selfgraph.extraction import basic
    from selfgraph.models import ParsedDocument

    monkeypatch.setattr(basic, "_nlp", lambda: None)
    monkeypatch.setattr(basic._SPACY, "has_lib", False)
    extractor = basic.NERExtractor(engine="spacy")
    run(extractor.extract(ParsedDocument(text="Ann met Bob.", media_type="text/plain")))
    assert f"heuristic regex; run {install_command('ner')} for spaCy NER" in extractor._warnings[0].message
