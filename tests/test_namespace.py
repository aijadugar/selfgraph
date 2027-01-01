import asyncio
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from threading import Event

import pytest
from helpers import AB_FACTS, extracting_llm, make_store, new_graph, run, unique_ns

from selfgraph import Schema, SelfGraph, SQLiteStore, StoreError, SyncSelfGraph, ValidationError
from selfgraph.errors import CLOSED_MESSAGE, CLOSED_READ_MESSAGE, CLOSED_WRITE_MESSAGE


def test_namespaces_lists_each_graph_with_counts():
    store = make_store()
    a, b, c, d = (SelfGraph(store=store, namespace=unique_ns(f"list-{x}")) for x in "abcd")
    run(a.initialize())
    run(a.insert.facts(AB_FACTS))
    run(a.relations.update("relation:ab", set_properties={"w": 1}))
    run(b.entities.create("Solo", "Person"))
    run(c.decisions.create("Only a decision"))
    listed = {n.namespace: n for n in run(d.namespaces()) if n.namespace in (a.namespace, b.namespace, c.namespace)}
    assert [(n.entities, n.relations) for n in listed.values()] == [(2, 1), (1, 0), (0, 0)]
    assert d.namespace not in [n.namespace for n in run(d.namespaces())]
    names = [n.namespace for n in run(a.namespaces())]
    assert names == sorted(names)
    with SyncSelfGraph(store=make_store(), namespace=b.namespace) as sync:
        assert b.namespace in [n.namespace for n in sync.namespaces()]


def test_namespaces_count_what_each_namespace_holds_by_kind():
    store = make_store()
    a, b = (SelfGraph(store=store, namespace=unique_ns(f"kinds-{x}")) for x in "ab")
    run(a.insert.text("plain words only", source_id="note"))
    run(b.insert.facts(AB_FACTS))
    run(b.relations.update("relation:ab", set_properties={"w": 1}))
    run(b.preferences.create("t:a", "likes", "t:b"))
    run(b.decisions.create("Only a decision"))
    listed = {n.namespace: n.model_dump(exclude={"namespace"}) for n in run(a.namespaces())}
    kinds = ("entities", "relations", "relation_history", "preferences", "preference_history", "decisions")
    assert listed[a.namespace] == {**dict.fromkeys(kinds, 0), "sources": 1, "passages": 1}
    assert listed[b.namespace] == {**listed[b.namespace], "relations": 1, "preferences": 1, "decisions": 1}
    assert listed[b.namespace]["sources"] == 0


def test_namespaces_isolate_reads_and_writes():
    store = make_store()
    a = SelfGraph(store=store, namespace="tenant-a")
    b = SelfGraph(store=store, namespace="tenant-b")
    run(a.initialize())

    run(a.entities.create("Soham", "Person", id="person:soham"))
    assert run(a.entities.get("person:soham")) is not None
    assert run(b.entities.get("person:soham")) is None

    run(b.entities.create("Other", "Person", id="person:soham"))
    assert run(b.entities.get("person:soham")).name == "Other"
    assert run(a.entities.get("person:soham")).name == "Soham"

    a_list = run(a.entities.list())
    assert all(e.name == "Soham" for e in a_list.items)


def test_closing_one_namespace_keeps_a_shared_store_open_until_the_last_graph_closes():
    store = make_store()
    work, home = (SelfGraph(store=store, namespace=unique_ns(f"shared-{x}")) for x in ("work", "home"))
    run(work.entities.create("Ann", "Person"))
    run(home.entities.create("Bo", "Person"))
    run(home.close())
    run(home.close())
    run(work.entities.create("Cy", "Person"))
    assert sorted(e.name for e in run(work.entities.list()).items) == ["Ann", "Cy"]
    run(work.close())
    with pytest.raises(StoreError) as err:
        run(SelfGraph(store=store, namespace=work.namespace).entities.list())
    assert err.value.code == "store_closed"


def test_transaction_rolls_back_on_error():
    g = new_graph()
    run(g.entities.create("A", "T", id="t:a"))
    with pytest.raises(ValidationError):
        run(
            g.insert.facts(
                {
                    "entities": [{"id": "t:b", "type": "T", "name": "B"}],
                    "relations": [{"from_entity": "t:b", "type": "R", "to_entity": "t:ghost"}],
                }
            )
        )
    assert run(g.entities.get("t:b")) is None


def test_calls_after_close_raise_store_error():
    g = new_graph()
    run(g.close())
    run(g.close())
    for call in (g.entities.get("person:x"), g.entities.create("X", "Person"), g.initialize()):
        with pytest.raises(StoreError, match="closed") as err:
            run(call)
        assert err.value.code == "graph_closed"


def test_sync_graph_exposes_schema_and_raises_after_close():
    schema = {"entities": [{"name": "Person"}]}
    g = SyncSelfGraph(store=make_store(), schema=schema)
    assert g.schema == Schema.model_validate(schema)
    g.close()
    g.close()
    with pytest.raises(StoreError, match="closed"):
        g.entities.get("person:x")


@pytest.mark.parametrize("inside_loop", [False, True])
def test_sync_graph_serializes_calls_from_threads(inside_loop):
    with SyncSelfGraph(store=make_store(), namespace=unique_ns("sync-threads")) as g:
        entity = g.entities.create("Ann", "Person")
        entered, release, second_started = Event(), Event(), Event()
        original = g.store.get_node

        async def delayed(*args, **kwargs):
            entered.set()
            await asyncio.to_thread(release.wait)
            return await original(*args, **kwargs)

        g.store.get_node = delayed

        def get():
            if inside_loop:

                async def nested():
                    return g.entities.get(entity.id)

                return asyncio.run(nested())
            return g.entities.get(entity.id)

        def second_get():
            second_started.set()
            return get()

        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(get)
            try:
                assert entered.wait(2)
                second = pool.submit(second_get)
                assert second_started.wait(2)
                time.sleep(0.05)
                assert not second.done()
            finally:
                release.set()
            assert first.result().id == entity.id
            assert second.result().id == entity.id


def test_sync_graph_close_waits_for_a_call():
    g = SyncSelfGraph(store=make_store(), namespace=unique_ns("sync-close"))
    g.initialize()
    entity = g.entities.create("Ann", "Person")
    entered, release = Event(), Event()
    original = g.store.get_node

    async def delayed(*args, **kwargs):
        entered.set()
        await asyncio.to_thread(release.wait)
        return await original(*args, **kwargs)

    g.store.get_node = delayed
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(g.entities.get, entity.id)
        try:
            assert entered.wait(2)
            closing = pool.submit(g.close)
            time.sleep(0.05)
            assert not closing.done()
        finally:
            release.set()
        assert first.result().id == entity.id
        closing.result()
    with pytest.raises(StoreError, match="closed"):
        g.entities.get(entity.id)


def _gated(g: SelfGraph) -> tuple[asyncio.Event, asyncio.Event]:
    """Hold every write of g inside its open transaction until the returned gate is set.

    @param g (SelfGraph): the graph whose store is wrapped.
    @return (tuple[asyncio.Event, asyncio.Event]): the event set once a write is inside, and the gate.
    """
    entered, gate = asyncio.Event(), asyncio.Event()
    inner = g.store.transaction

    @asynccontextmanager
    async def transaction():
        """Open the real transaction, then wait at the gate. @return (Any): the transaction."""
        async with inner() as tx:
            entered.set()
            await gate.wait()
            yield tx

    g.store.transaction = transaction
    return entered, gate


def test_close_waits_for_a_running_write():
    g = new_graph(namespace=unique_ns("close-wait"))

    async def body():
        entered, gate = _gated(g)
        write = asyncio.create_task(g.entities.create("Ann", "Person"))
        await entered.wait()
        closing = asyncio.create_task(g.close())
        await asyncio.sleep(0.05)
        assert not closing.done()
        gate.set()
        await closing
        return await write

    assert run(body()).name == "Ann"


def test_a_second_close_waits_for_the_same_shutdown(monkeypatch):
    g = new_graph(namespace=unique_ns("close-twice"))
    closed = []
    store_close = g.store.close

    async def close():
        """Record the store close, then close it. @return (None): nothing."""
        closed.append(True)
        await store_close()

    monkeypatch.setattr(g.store, "close", close)

    async def body():
        entered, gate = _gated(g)
        write = asyncio.create_task(g.entities.create("Ann", "Person"))
        await entered.wait()
        first = asyncio.create_task(g.close())
        await asyncio.sleep(0.05)
        second = asyncio.create_task(g.close())
        await asyncio.sleep(0.05)
        try:
            assert not first.done()
            assert not second.done()
        except AssertionError:
            gate.set()
            await asyncio.gather(write, first, second, return_exceptions=True)
            raise
        with pytest.raises(StoreError) as err:
            await g.entities.create("Bo", "Person")
        assert (err.value.code, str(err.value)) == ("graph_closed", CLOSED_MESSAGE)
        gate.set()
        await first
        await second
        await g.close()
        assert closed == [True]
        return await write

    assert run(body()).name == "Ann"


def test_close_past_the_wait_fails_the_write_as_graph_closed(monkeypatch):
    monkeypatch.setattr("selfgraph.client._CLOSE_WAIT", 0.05)

    g = new_graph(namespace=unique_ns("close-late"))

    async def body():
        entered, gate = _gated(g)
        write = asyncio.create_task(g.entities.create("Ann", "Person"))
        await entered.wait()
        await g.close()
        gate.set()
        with pytest.raises(StoreError) as err:
            await write
        assert (err.value.code, str(err.value)) == ("graph_closed", CLOSED_WRITE_MESSAGE)

    run(body())


def test_close_waits_for_a_running_read():
    g = new_graph(namespace=unique_ns("close-read"))

    async def body():
        await g.insert.facts(AB_FACTS)
        entered, gate = _held(g.store, "get_node")
        return await _close_while_held(g.entities.get("t:a"), entered, gate, g)

    assert run(body()).name == "A"


@pytest.mark.parametrize(
    ("call", "found"),
    [
        (lambda g: g.entities.get_many(["t:a"]), 1),
        (lambda g: g.entities.count(), 2),
        (lambda g: g.relations.count(), 1),
    ],
)
def test_close_waits_for_a_running_count_or_get_many(call, found):
    g = new_graph(namespace=unique_ns("close-count"))

    async def body():
        await g.insert.facts(AB_FACTS)
        entered, gate = _held(g, "_reader")
        return await _close_while_held(call(g), entered, gate, g)

    got = run(body())
    assert (got if isinstance(got, int) else len(got)) == found


@pytest.mark.parametrize("kind", ["relations", "preferences"])
def test_close_waits_for_a_listing_still_reading_its_schedule(kind):
    g = new_graph(namespace=unique_ns("close-list"))

    async def body():
        await g.insert.facts(AB_FACTS)
        entered, gate = _held(g, "_read_at")
        return await _close_while_held(getattr(g, kind).list(), entered, gate, g)

    assert len(run(body()).items) == (kind == "relations")


@pytest.mark.parametrize("name", ["facts", "sync"])
def test_close_waits_for_an_insert_still_preparing(monkeypatch, name):
    import threading

    from selfgraph import insert as module

    g = new_graph(namespace=unique_ns("close-prepare"), extraction="regex")
    preparing, go = threading.Event(), threading.Event()
    build, check = g._build_extractor, module.as_input

    async def slow_build(*args, **kwargs):
        preparing.set()
        while not go.is_set():
            await asyncio.sleep(0.01)
        return await build(*args, **kwargs)

    def slow_check(model, value, what):
        if value is not None:
            preparing.set()
            go.wait(10)
        return check(model, value, what)

    async def body():
        await g.initialize()
        if name == "facts":
            monkeypatch.setattr(module, "as_input", slow_check)
            write = asyncio.create_task(g.insert.facts(AB_FACTS))
        else:
            monkeypatch.setattr(g, "_build_extractor", slow_build)
            write = asyncio.create_task(g.insert.sync({"note": "Ann works at Acme."}))
        while not preparing.is_set():
            await asyncio.sleep(0.01)
        closing = asyncio.create_task(g.close())
        await asyncio.sleep(0.05)
        assert not closing.done()
        go.set()
        await closing
        return await write

    assert run(body())


@pytest.mark.parametrize(
    ("call", "bad", "good"),
    [
        ("retrieve", {"query": "Ann", "as_of": "nope"}, {"query": "Ann"}),
        ("relations.list", {"as_of": "nope"}, {}),
        ("maintenance.prune", {"min_relevance": "x"}, {"orphaned": True}),
        ("insert.facts", {"facts": {"bogus": 1}}, {"facts": AB_FACTS}),
        ("insert.sync", {"sources": {"s": 5}}, {"sources": {}}),
    ],
)
def test_a_closed_graph_still_reports_a_bad_argument_first(call, bad, good):
    g = new_graph(namespace=unique_ns("closed-checks"))
    run(g.close())
    method = g
    for name in call.split("."):
        method = getattr(method, name)
    with pytest.raises(ValidationError):
        run(method(**bad))
    with pytest.raises(StoreError) as err:
        run(method(**good))
    assert (err.value.code, str(err.value)) == ("graph_closed", CLOSED_MESSAGE)


def test_close_past_the_wait_fails_the_read_as_graph_closed(monkeypatch):
    monkeypatch.setattr("selfgraph.client._CLOSE_WAIT", 0.05)
    g = new_graph(namespace=unique_ns("close-read-late"))

    async def body():
        await g.insert.facts(AB_FACTS)
        entered, gate = _held(g.store, "get_node")
        read = asyncio.create_task(g.entities.get("t:a"))
        await entered.wait()
        await g.close()
        gate.set()
        with pytest.raises(StoreError) as err:
            await read
        assert (err.value.code, str(err.value)) == ("graph_closed", CLOSED_READ_MESSAGE)

    run(body())


def test_close_after_cancelling_a_sqlite_write_keeps_the_cancel(tmp_path):
    async def body():
        g = SelfGraph(store=SQLiteStore(str(tmp_path / "g.sqlite")))
        await g.initialize()
        entered, _ = _gated(g)
        write = asyncio.create_task(g.entities.create("Ann", "Person"))
        await entered.wait()
        write.cancel()
        await g.close()
        with pytest.raises(asyncio.CancelledError):
            await write

    run(body())


def _held(owner, name: str) -> tuple[asyncio.Event, asyncio.Event]:
    """Make owner's async method wait at a gate before it runs.

    @param owner (Any): the object whose method is wrapped.
    @param name (str): the method's name.
    @return (tuple[asyncio.Event, asyncio.Event]): the event set once the method is called, and the gate.
    """
    entered, gate = asyncio.Event(), asyncio.Event()
    inner = getattr(owner, name)

    async def held(*args, **kwargs):
        """Wait at the gate, then run the method. @return (Any): its result."""
        entered.set()
        await gate.wait()
        return await inner(*args, **kwargs)

    setattr(owner, name, held)
    return entered, gate


async def _close_while_held(write, entered: asyncio.Event, gate: asyncio.Event, g: SelfGraph):
    """Close g while write is held at the gate, check close waits, then open the gate.

    @param write (Awaitable[Any]): the write to start.
    @param entered (asyncio.Event): set once the write reaches the gate.
    @param gate (asyncio.Event): holds the write.
    @param g (SelfGraph): the graph to close.
    @return (Any): the write's result.
    """
    task = asyncio.create_task(write)
    await entered.wait()
    closing = asyncio.create_task(g.close())
    await asyncio.sleep(0.05)
    assert not closing.done()
    gate.set()
    await closing
    return await task


def test_close_waits_for_first_use_initialize():
    g = SelfGraph(store=make_store(), namespace=unique_ns("close-init"))

    async def body():
        entered, gate = _held(g.store, "initialize")
        with pytest.raises(StoreError) as err:
            await _close_while_held(g.entities.create("Ann", "Person"), entered, gate, g)
        assert (err.value.code, str(err.value)) == ("graph_closed", CLOSED_MESSAGE)

    run(body())


def test_close_waits_for_a_text_insert_still_extracting():
    ns = unique_ns("close-extract")
    llm = extracting_llm([("Person", "Ann")])
    g = new_graph(namespace=ns, llm=llm)

    async def body():
        entered, gate = _held(llm, "generate")
        return await _close_while_held(g.insert.text("Ann is here."), entered, gate, g)

    assert [e.name for e in run(body()).entities] == ["Ann"]
    assert [e.name for e in run(new_graph(namespace=ns).entities.list()).items] == ["Ann"]


def test_cancelled_close_still_closes_the_store(monkeypatch):
    g = new_graph(namespace=unique_ns("close-cancel"))
    closed = []
    store_close = g.store.close

    async def close():
        """Record the store close, then close it. @return (None): nothing."""
        closed.append(True)
        await store_close()

    monkeypatch.setattr(g.store, "close", close)

    async def body():
        entered, gate = _gated(g)
        write = asyncio.create_task(g.entities.create("Ann", "Person"))
        await entered.wait()
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(g.close(), 0.05)
        assert closed == [True]
        gate.set()
        with pytest.raises(StoreError) as err:
            await write
        assert (err.value.code, str(err.value)) == ("graph_closed", CLOSED_WRITE_MESSAGE)

    run(body())


def test_close_from_inside_store_close_returns_without_waiting(monkeypatch):
    g = new_graph(namespace=unique_ns("close-reentrant"))
    closed = []
    store_close = g.store.close

    async def close():
        """Call graph.close() from inside store.close(), then finish closing. @return (None): nothing."""
        closed.append(True)
        await g.close()
        await store_close()

    monkeypatch.setattr(g.store, "close", close)

    async def body():
        await g.initialize()
        await asyncio.wait_for(g.close(), 1.0)
        assert closed == [True]

    run(body())


def test_close_from_a_running_write_returns_without_waiting():
    g = new_graph(namespace=unique_ns("close-in-write"))

    async def body():
        await g.initialize()
        entered, gate = asyncio.Event(), asyncio.Event()
        inner = g.store.transaction

        @asynccontextmanager
        async def transaction():
            """Hold the write open, then call graph.close() from inside it. @return (Any): the transaction."""
            async with inner() as tx:
                entered.set()
                await gate.wait()
                await g.close()
                yield tx

        g.store.transaction = transaction
        write = asyncio.create_task(g.entities.create("Ann", "Person"))
        await entered.wait()
        closing = asyncio.create_task(g.close())
        await asyncio.sleep(0.05)
        assert not closing.done()
        gate.set()
        assert (await asyncio.wait_for(write, 1.0)).name == "Ann"
        await asyncio.wait_for(closing, 1.0)

    run(body())


def test_close_from_a_task_started_in_a_finished_write_still_waits():
    g = new_graph(namespace=unique_ns("close-child-after-write"))

    async def body():
        await g.initialize()
        after_first = asyncio.Event()
        child_holder: list[asyncio.Task[None]] = []
        inner = g.store.transaction
        first_tx = True

        @asynccontextmanager
        async def transaction():
            """Spawn a task in the first write that closes the graph later. @return (Any): the transaction."""
            nonlocal first_tx
            async with inner() as tx:
                if first_tx:
                    first_tx = False

                    async def later_close():
                        """Wait until the first write ends, then close the graph. @return (None): nothing."""
                        await after_first.wait()
                        await g.close()

                    child_holder.append(asyncio.create_task(later_close()))
                yield tx

        g.store.transaction = transaction
        await g.entities.create("First", "Person")
        entered, gate = _gated(g)
        write = asyncio.create_task(g.entities.create("Second", "Person"))
        await entered.wait()
        closing = asyncio.create_task(g.close())
        await asyncio.sleep(0.05)
        after_first.set()
        await asyncio.sleep(0.05)
        assert not closing.done()
        assert not child_holder[0].done()
        gate.set()
        await asyncio.wait_for(closing, 1.0)
        await asyncio.wait_for(child_holder[0], 1.0)
        assert (await write).name == "Second"

    run(body())


def test_cancelling_the_first_close_keeps_the_second_waiting_until_store_closes(monkeypatch):
    g = new_graph(namespace=unique_ns("close-cancel-second"))
    closed = []
    finished = []
    entered, gate = asyncio.Event(), asyncio.Event()
    store_close = g.store.close

    async def close():
        """Pause store.close() until the gate opens. @return (None): nothing."""
        closed.append(True)
        entered.set()
        await gate.wait()
        await store_close()
        finished.append(True)

    monkeypatch.setattr(g.store, "close", close)

    async def body():
        await g.initialize()
        first = asyncio.create_task(g.close())
        await entered.wait()
        second = asyncio.create_task(g.close())
        await asyncio.sleep(0.05)
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        await asyncio.sleep(0.05)
        assert not second.done()
        assert finished == []
        gate.set()
        await asyncio.wait_for(second, 1.0)
        assert closed == [True]
        assert finished == [True]

    run(body())


def test_overlapping_close_receives_shutdown_failure(monkeypatch):
    g = new_graph(namespace=unique_ns("close-failure"))
    entered, gate = asyncio.Event(), asyncio.Event()

    async def close():
        """Pause store.close(), then raise. @return (None): nothing."""
        entered.set()
        await gate.wait()
        raise RuntimeError("close boom")

    monkeypatch.setattr(g.store, "close", close)

    async def body():
        await g.initialize()
        first = asyncio.create_task(g.close())
        await entered.wait()
        second = asyncio.create_task(g.close())
        await asyncio.sleep(0.05)
        gate.set()
        with pytest.raises(RuntimeError, match="close boom"):
            await first
        with pytest.raises(RuntimeError, match="close boom"):
            await second
        await g.close()

    run(body())


def test_new_namespaces_follow_the_name_rules_and_existing_ones_stay_usable(monkeypatch):
    store = make_store()
    hidden = unique_ns("te\u200bam")
    for ns, reason in [
        (hidden, "holds an invisible character"),
        (unique_ns("cafe\u0301"), "is not in Unicode NFC form"),
        ("x" * 1100, r"namespace is too long \(1100 bytes\)"),
    ]:
        with pytest.raises(ValidationError, match=reason) as exc:
            run(SelfGraph(store=store, namespace=ns).entities.create("Ana", "Person"))
        assert exc.value.field == "namespace"
    monkeypatch.setattr("selfgraph.client.namespace_problem", lambda value: None)
    run(SelfGraph(store=store, namespace=hidden).entities.create("Ana", "Person"))
    monkeypatch.undo()
    old = SelfGraph(store=store, namespace=hidden)
    run(old.entities.create("Bo", "Person"))
    assert sorted(e.name for e in run(old.entities.list()).items) == ["Ana", "Bo"]


def test_namespace_is_read_only_on_both_clients():
    graph = SelfGraph(store=SQLiteStore(":memory:"), namespace="team")
    sync = SyncSelfGraph(store=SQLiteStore(":memory:"), namespace="team")
    for client in (graph, sync):
        with pytest.raises(AttributeError):
            client.namespace = "  "  # type: ignore[misc]
        assert client.namespace == "team"
    sync.close()
