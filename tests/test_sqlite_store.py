import asyncio
import json
import logging
import os
import random
import re
import sqlite3
import subprocess
import sys
import threading
import time
from contextlib import closing, contextmanager

import pytest
from helpers import AB_FACTS, extracting_llm, run

from selfgraph import SelfGraph, SQLiteStore
from selfgraph.errors import StoreError, TransientError
from selfgraph.stores.sqlite import _KEY_SCHEMA, _PROPERTY_INDEXES, _SCHEMA, _TERMS, _WORDS


def test_sqlite_store_persists_a_graph_across_reopen(tmp_path):
    path = str(tmp_path / "graph.sqlite")
    g = SelfGraph(store=SQLiteStore(path), namespace="sq")
    run(g.initialize())
    run(g.insert.facts(AB_FACTS))
    run(g.close())
    again = SelfGraph(store=SQLiteStore(path), namespace="sq")
    run(again.initialize())
    assert run(again.entities.get("t:a")).name == "A"
    assert run(again.relations.get("relation:ab")).to_entity == "t:b"
    assert [r.id for r in run(again.neighbors("t:a")).relations] == ["relation:ab"]
    run(again.close())


def test_sqlite_store_writes_a_file_with_synchronous_normal_in_wal_mode(tmp_path):
    store = SQLiteStore(str(tmp_path / "graph.sqlite"))
    g = SelfGraph(store=store, namespace="sq")
    run(g.initialize())
    assert store._conn.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
    assert store._conn.execute("PRAGMA synchronous").fetchone()[0] == 1
    run(g.close())


def test_sqlite_erase_leaves_no_erased_text_in_the_closed_files(tmp_path):
    path = tmp_path / "graph.sqlite"
    secret = "PATIENT-HIV-POSITIVE-7731"
    g = SelfGraph(store=SQLiteStore(str(path)), namespace="sq")
    run(g.initialize())
    run(g.insert.text(f"Medical note: {secret}. Keep private. " * 200, source_id="note-1"))
    for i in range(50):
        run(g.insert.text(f"Public doc {i} about Paris. " * 40, source_id=f"p{i}"))
    run(g.sources.erase("note-1"))
    run(g.close())
    assert not [f.name for f in tmp_path.iterdir() if secret.encode() in f.read_bytes()]


def test_sqlite_store_rolls_back_a_failed_transaction_and_refuses_cypher():
    store = SQLiteStore(":memory:")
    run(store.initialize())

    async def fail():
        async with store.transaction() as tx:
            await tx.upsert_node("ns", "Entity", "x:y", {"id": "x:y", "ns": "ns"})
            raise RuntimeError("boom")

    with pytest.raises(RuntimeError):
        run(fail())
    assert run(store.get_node("ns", "Entity", "x:y")) is None
    with pytest.raises(StoreError) as exc:
        run(store.run_cypher("RETURN 1"))
    assert exc.value.code == "unsupported_read"
    with pytest.raises(StoreError) as exc:
        SQLiteStore("bolt://localhost:7687")
    assert (exc.value.code, exc.value.field) == ("invalid_setting", "uri")
    run(store.close())


def test_a_database_that_cannot_be_opened_says_why(tmp_path):
    (tmp_path / "file").write_text("x")
    sub = str(tmp_path / "file" / "sub")
    for path, reason in (
        (f"{sub}/x.db", f"cannot create directory {sub!r} (ENOTDIR)"),
        (str(tmp_path), "unable to open database file"),
    ):
        with pytest.raises(StoreError) as exc:
            SQLiteStore(path)
        assert str(exc.value) == f"could not open SQLite database {path!r}: {reason}"
        assert exc.value.code == "store_unreachable"


def _lock(store, busy_ms=0):
    store._conn.execute(f"PRAGMA busy_timeout = {busy_ms}")
    holder = sqlite3.connect(store.path, isolation_level=None, check_same_thread=False)
    holder.execute("BEGIN IMMEDIATE")
    return holder


def test_sqlite_store_maps_a_locked_database_to_a_retryable_write_conflict(tmp_path):
    path = str(tmp_path / "graph.sqlite")
    store = SQLiteStore(path)
    run(store.initialize())
    holder = _lock(store)
    with pytest.raises(TransientError) as exc:
        run(store.upsert_node("ns", "Entity", "x:y", {"id": "x:y", "ns": "ns"}))
    assert exc.value.code == "write_conflict"
    assert repr(path) in str(exc.value)
    assert exc.value.hint.startswith("A concurrent write conflicted")
    assert str(exc.value).endswith("wait longer with busy_timeout (currently 5 seconds)")
    holder.rollback()
    holder.close()
    run(store.close())


def test_sqlite_write_waits_for_another_writer_once_and_names_the_file(tmp_path):
    path = str(tmp_path / "graph.sqlite")
    g = SelfGraph(store=SQLiteStore(path), namespace="sq")
    run(g.initialize())
    holder = _lock(g.store, 200)
    started = time.monotonic()
    with pytest.raises(TransientError) as exc:
        run(g.entities.create("Bob", "Person"))
    assert time.monotonic() - started < 1
    assert (exc.value.code, str(exc.value)) == (
        "write_conflict",
        f"SQLite database {path!r} is locked by another writer; wait longer with busy_timeout (currently 5 seconds)",
    )
    holder.rollback()
    holder.close()
    holder = _lock(g.store, 5000)
    release = threading.Timer(0.1, holder.rollback)
    release.start()
    run(g.insert.facts(AB_FACTS))
    release.join()
    holder.close()
    assert run(g.entities.get("t:a")).name == "A"
    run(g.close())


def test_a_change_to_an_entity_writes_only_the_name_rows_that_differ():
    store, fresh = SQLiteStore(":memory:"), SQLiteStore(":memory:")
    ann = {"id": "person:ann-lee", "ns": "sq", "type": "Person", "name": "Ann Lee", "aliases": ["Annie Lee", "Bo"]}
    ann |= {"created_at": "2024-01-01T00:00:00+00:00", "updated_at": "2024-01-01T00:00:00+00:00"}
    renamed = {**ann, "aliases": ["Annie Lee", "Nan"]}

    def write(to, props):
        run(to.upsert_nodes("sq", "Entity", [("person:ann-lee", props)]))

    def changes(props):
        with _recorded(store) as seen:
            write(store, props)
        return [sql.split("(")[0] for sql, _ in seen if sql.startswith(("INSERT INTO entity_", "DELETE FROM entity_"))]

    def rows(of):
        return [of._conn.execute(f"SELECT ns, key, id FROM {t}").fetchall() for t in ("entity_keys", "entity_terms_v5")]

    for each in (store, fresh):
        run(each.initialize())
    write(store, ann)
    assert [sql for sql in changes({**ann, "source_count": 2}) if "_dirty" not in sql] == []
    assert len([sql for sql in changes(renamed) if "_dirty" not in sql]) == 4
    write(fresh, renamed)
    assert [list(map(tuple, part)) for part in rows(store)] == [list(map(tuple, part)) for part in rows(fresh)]
    run(store.close())
    run(fresh.close())


def test_a_waiting_sqlite_writer_looks_for_a_free_file_often(tmp_path):
    store = SQLiteStore(str(tmp_path / "graph.sqlite"), busy_timeout=1.5)
    g = SelfGraph(store=store, namespace="sq")
    run(g.initialize())
    holder, tries, call = _lock(store, 1500), [], store._sqlite

    def counted(fn, *args):
        if args == ("BEGIN IMMEDIATE",):
            tries.append(1)
            if len(tries) == 40:
                holder.rollback()
        return call(fn, *args)

    store._sqlite = counted
    run(g.insert.facts(AB_FACTS))
    assert len(tries) >= 40
    assert store._conn.execute("PRAGMA busy_timeout").fetchone()[0] == 1500
    holder.close()
    run(g.close())


def test_sqlite_relation_inserts_batch_their_endpoint_probes(tmp_path):
    path = str(tmp_path / "graph.sqlite")
    g = SelfGraph(store=SQLiteStore(path), namespace="sq")
    n = 1000
    run(
        g.insert.facts(
            {
                "entities": (
                    [{"type": "Person", "name": f"Person {i}"} for i in range(n)]
                    + [{"type": "Company", "name": f"Company {i}"} for i in range(n)]
                )
            }
        )
    )
    statements = []
    g.store._conn.set_trace_callback(statements.append)
    run(
        g.insert.facts(
            {
                "relations": [
                    {
                        "from_entity": f"person:person-{i}",
                        "type": "WORKS_AT",
                        "to_entity": f"company:company-{i}",
                    }
                    for i in range(n)
                ]
            }
        )
    )
    g.store._conn.set_trace_callback(None)
    assert len(statements) < 2500
    assert len(run(g.relations.list(limit=1000)).items) == n
    run(g.close())


def test_sqlite_busy_timeout_zero_fails_at_once_and_names_the_setting(tmp_path):
    path = str(tmp_path / "graph.sqlite")
    g = SelfGraph(store=SQLiteStore(path, busy_timeout=0), namespace="sq")
    run(g.initialize())
    holder = _lock(g.store)
    started = time.monotonic()
    with pytest.raises(TransientError) as exc:
        run(g.entities.create("Bob", "Person"))
    assert time.monotonic() - started < 1
    assert (exc.value.code, str(exc.value)) == (
        "write_conflict",
        f"SQLite database {path!r} is locked by another writer; wait longer with busy_timeout (currently 0 seconds)",
    )
    holder.rollback()
    holder.close()
    run(g.close())


def test_sqlite_busy_timeout_waits_for_a_writer_that_releases_the_file(tmp_path):
    path = str(tmp_path / "graph.sqlite")
    g = SelfGraph(store=SQLiteStore(path, busy_timeout=2), namespace="sq")
    run(g.initialize())
    holder = sqlite3.connect(path, isolation_level=None, check_same_thread=False)
    holder.execute("BEGIN IMMEDIATE")
    release = threading.Timer(0.1, holder.rollback)
    release.start()
    run(g.insert.facts(AB_FACTS))
    release.join()
    holder.close()
    assert run(g.entities.get("t:a")).name == "A"
    run(g.close())


def test_a_zero_busy_timeout_fails_fast_opening_a_locked_file(tmp_path):
    path = str(tmp_path / "graph.sqlite")
    store = SQLiteStore(path)
    run(store.initialize())
    run(store.close())
    holder = sqlite3.connect(path, isolation_level=None)
    holder.execute("PRAGMA journal_mode = DELETE")
    holder.execute("BEGIN IMMEDIATE")
    started = time.monotonic()
    with pytest.raises(StoreError) as exc:
        SQLiteStore(path, busy_timeout=0)
    assert time.monotonic() - started < 2
    assert exc.value.code == "store_unreachable"
    holder.rollback()
    holder.close()


def test_sqlite_busy_timeout_must_be_a_non_negative_number_of_seconds():
    for given in (-1, -0.5, True, "30", float("inf"), float("nan"), 10**400):
        with pytest.raises(StoreError) as exc:
            SQLiteStore(":memory:", busy_timeout=given)
        assert (exc.value.code, exc.value.field) == ("invalid_setting", "busy_timeout")
        assert str(exc.value) == f"busy_timeout must be a non-negative number of seconds, got {given!r}"


def test_a_large_busy_timeout_reads_back_clamped_to_the_sqlite_maximum(tmp_path):
    store = SQLiteStore(str(tmp_path / "graph.sqlite"), busy_timeout=3000000)
    run(store.initialize())
    assert store._conn.execute("PRAGMA busy_timeout").fetchone()[0] == 2147483647
    run(store.close())


def test_the_sqlite_busy_timeout_setting_reaches_the_store(tmp_path):
    from selfgraph.errors import ValidationError
    from selfgraph.runtime import GraphSettings, _build_store, check_settings

    store = _build_store(GraphSettings(store="sqlite", uri=str(tmp_path / "graph.sqlite"), sqlite_busy_timeout="30"))
    assert store.busy_timeout == 30.0
    run(store.close())
    with pytest.raises(ValidationError) as exc:
        check_settings(GraphSettings(sqlite_busy_timeout="-1"))
    assert (exc.value.code, exc.value.field) == ("invalid_setting", "sqlite_busy_timeout")
    assert str(exc.value) == "sqlite_busy_timeout must be a non-negative number of seconds, got '-1'"


def test_sqlite_store_serializes_writers_on_separate_store_objects_without_warning(tmp_path, caplog):
    path = str(tmp_path / "graph.sqlite")
    schema = {
        "entities": [{"name": "Person"}, {"name": "Company"}],
        "relations": [{"type": "WORKS_AT", "from": {"types": ["Person"], "max_count": 1}}],
    }
    graphs = [
        SelfGraph(store=SQLiteStore(path), namespace="sq", schema=schema, contradiction="supersede") for _ in range(2)
    ]
    companies = [{"type": "Company", "name": f"C{i}"} for i in range(8)]

    async def writers():
        await graphs[0].insert.facts({"entities": [{"type": "Person", "name": "Ann"}, *companies]})
        await asyncio.gather(
            *(graphs[i % 2].relations.create("person:ann", "WORKS_AT", f"company:c{i}") for i in range(8)),
            *(graphs[i % 2].entities.update("person:ann", aliases=[f"ann{i}"]) for i in range(8)),
        )

    with caplog.at_level(logging.WARNING, logger="selfgraph"):
        run(writers())
    assert not [r for r in caplog.records if "isolates writes" in r.getMessage()]
    assert len(run(graphs[1].relations.list()).items) == 1
    assert len(run(graphs[1].entities.get("person:ann")).aliases) == 8
    for g in graphs:
        run(g.close())


def test_sqlite_store_serves_a_read_while_a_large_write_runs(tmp_path):
    g = SelfGraph(store=SQLiteStore(str(tmp_path / "graph.sqlite")), namespace="sq")
    run(g.insert.facts({"entities": [{"type": "Person", "name": "P0"}]}))
    people = [{"type": "Person", "name": f"P{i}"} for i in range(1, 2001)]
    knows = [{"from_entity": f"person:p{i}", "type": "KNOWS", "to_entity": f"person:p{i + 1}"} for i in range(1, 2000)]

    async def read_during_write():
        write = asyncio.create_task(g.insert.facts({"entities": people, "relations": knows}))
        await asyncio.sleep(0)
        read = await g.entities.get("person:p0")
        return read.name, write.done(), len((await write).relations)

    assert run(read_during_write()) == ("P0", False, 1999)
    run(g.close())


def test_sqlite_store_cancelled_while_waiting_to_begin_leaves_no_open_transaction(tmp_path):
    path = str(tmp_path / "graph.sqlite")
    g = SelfGraph(store=SQLiteStore(path), namespace="sq")
    run(g.initialize())
    holder = sqlite3.connect(path, isolation_level=None, check_same_thread=False)
    holder.execute("BEGIN IMMEDIATE")
    release = threading.Timer(0.5, holder.commit)
    release.start()

    async def cancel_then_write():
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(g.insert.facts({"entities": [{"type": "Person", "name": "A"}]}), 0.1)
        await asyncio.sleep(0.6)
        await g.insert.facts({"entities": [{"type": "Person", "name": "B"}]})
        return g.store._conn.in_transaction

    assert run(cancel_then_write()) is False
    release.join()
    holder.close()
    run(g.close())
    again = SelfGraph(store=SQLiteStore(path), namespace="sq")
    assert run(again.entities.get("person:b")).name == "B"
    run(again.close())


def test_sqlite_store_cancelled_while_its_commit_is_queued_still_commits(tmp_path):
    path = str(tmp_path / "graph.sqlite")
    store = SQLiteStore(path)
    run(store.initialize())
    gate = threading.Event()

    async def cancel_before_commit():
        queued = asyncio.Event()

        async def write():
            async with store.transaction() as tx:
                await tx.upsert_node("ns", "Entity", "x:y", {"id": "x:y", "ns": "ns"})
                store._worker.submit(gate.wait)
                queued.set()

        task = asyncio.create_task(write())
        await asyncio.wait_for(queued.wait(), 10)
        task.cancel()
        await asyncio.sleep(0.05)
        gate.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        return store._conn.in_transaction

    assert run(cancel_before_commit()) is False
    run(store.close())
    again = SQLiteStore(path)
    assert run(again.get_node("ns", "Entity", "x:y")) is not None
    run(again.close())


_SQL_PROCESS = """
import sqlite3, sys
conn = sqlite3.connect(sys.argv[1], isolation_level=None)
for line in sys.stdin:
    conn.execute(line)
    print("ok", flush=True)
"""


@contextmanager
def _other_process(path):
    child = subprocess.Popen(
        [sys.executable, "-c", _SQL_PROCESS, path], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True
    )

    def sql(*statements):
        for statement in statements:
            child.stdin.write(statement + "\n")
            child.stdin.flush()
            assert child.stdout.readline() == "ok\n"

    try:
        yield sql
    finally:
        child.stdin.close()
        child.wait(10)


def test_sqlite_store_opens_and_reads_while_another_process_writes(tmp_path):
    path = str(tmp_path / "graph.sqlite")
    g = SelfGraph(store=SQLiteStore(path), namespace="sq")
    run(g.insert.facts(AB_FACTS))
    run(g.close())
    with _other_process(path) as sql:
        sql("BEGIN IMMEDIATE")
        started = time.monotonic()
        g = SelfGraph(store=SQLiteStore(path), namespace="sq")
        assert [e.name for e in run(g.entities.list()).items] == ["A", "B"]
        run(g.close())
        assert time.monotonic() - started < 2


def test_sqlite_store_opens_a_new_file_while_another_process_creates_it_and_keeps_writing(tmp_path):
    path = str(tmp_path / "graph.sqlite")
    with _other_process(path) as sql:
        sql("PRAGMA journal_mode = WAL", "BEGIN IMMEDIATE")

        async def open_while_created():
            g = SelfGraph(store=SQLiteStore(path), namespace="sq")
            listed = asyncio.create_task(g.entities.list())
            await asyncio.sleep(0.3)
            sql(*_SCHEMA, *_PROPERTY_INDEXES, *_KEY_SCHEMA, *_TERMS, *_WORDS, "COMMIT", "BEGIN IMMEDIATE")
            try:
                return (await listed).items
            finally:
                await g.close()

        assert run(open_while_created()) == []


_FIRST_WRITE = """
import asyncio, sys
from selfgraph import SelfGraph, SQLiteStore, _unicode

compiled, held = [], [False]
begin, end, compile_ = SQLiteStore._begin, SQLiteStore._end, _unicode.LazyPattern.__getattr__
SQLiteStore._begin = lambda self: held.__setitem__(0, True) or begin(self)
SQLiteStore._end = lambda self, commit: held.__setitem__(0, False) or end(self, commit)


def recorded(self, name):
    if held[0] and self.__dict__.get("_compiled") is None:
        compiled.append(self._source[:20])
    return compile_(self, name)


_unicode.LazyPattern.__getattr__ = recorded


async def main():
    g = SelfGraph(store=SQLiteStore(sys.argv[1]), namespace="sq")
    await g.insert.facts({"entities": [{"type": "Person", "name": "Ann Lee"}, {"type": "Company", "name": "Acme Inc."}]})
    await g.close()


asyncio.run(main())
print(len(compiled))
"""


def test_sqlite_first_write_compiles_no_name_pattern_while_it_holds_the_write_lock(tmp_path):
    import selfgraph

    src = os.path.dirname(os.path.dirname(selfgraph.__file__))
    env = {**os.environ, "PYTHONPATH": os.pathsep.join([src, os.environ.get("PYTHONPATH", "")])}
    out = subprocess.run(
        [sys.executable, "-c", _FIRST_WRITE, str(tmp_path / "graph.sqlite")],
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )
    assert out.stdout.strip() == "0"


def test_sqlite_edge_versions_reads_many_ids_like_one_read_per_id():
    rng = random.Random(7)
    store = SQLiteStore(":memory:")
    g = SelfGraph(store=store, namespace="ev")
    run(g.initialize())
    people = [{"type": "Person", "name": f"P{i}"} for i in range(5)]
    run(g.insert.facts({"entities": people}))
    for round_ in range(4):
        rels = [
            {
                "from_entity": f"person:p{rng.randrange(5)}",
                "type": rng.choice(["KNOWS", "LIKES"]),
                "to_entity": f"person:p{rng.randrange(5)}",
                "properties": {"round": rng.choice([0, round_])},
            }
            for _ in range(6)
        ]
        run(g.insert.facts({"relations": rels}))
    edges = run(store.match_edges("ev", from_label="Entity", limit=10_000))
    ids = sorted({e["props"]["id"] for e in edges} | {"relation:missing"})
    rng.shuffle(ids)
    expected = [edge for rid in ids for edge in run(store.list_edge_versions("ev", rid))]
    assert any(len(run(store.list_edge_versions("ev", rid))) > 1 for rid in ids)
    assert run(store.edge_versions("ev", "Entity", "Entity", ids)) == expected
    assert run(store.edge_versions("ev", None, None, ids)) == expected
    assert run(store.edge_versions("ev", "Source", "Entity", ids)) == []
    assert run(store.edge_versions("ev", None, None, [])) == []
    assert run(store.edge_versions("ev", None, None, [str(i) for i in range(257)])) is None
    run(g.close())


@contextmanager
def _recorded(store):
    seen: list[tuple[str, list]] = []
    execute = store._execute

    def record(sql, params=()):
        seen.append((sql, list(params)))
        return execute(sql, params)

    store._execute = record
    try:
        yield seen
    finally:
        store._execute = execute


def test_sqlite_check_answerable_reads_only_the_entities_whose_values_hold_a_term(tmp_path):
    async def scenario():
        store = SQLiteStore(str(tmp_path / "values.sqlite"))
        notes = ["Café Noir", "张伟在东京", "thé vert"]
        people = [{"type": "Person", "name": f"P{i}", "properties": {"note": note}} for i, note in enumerate(notes)]
        async with SelfGraph(store=store, namespace="sq") as graph:
            await graph.insert.facts({"entities": people})
            for spellings, ids in ([[["cafe"]], ["person:p0"]], [[["absent"], ["张伟"]], ["person:p1"]], [[["x"]], []]):
                assert [e["id"] for e in await store.value_candidates("sq", spellings)] == ids
            assert (await graph.check_answerable("x" * 60_000)).verdict == "not_answerable"
            store.value_candidates = None
            report = await graph.check_answerable("x", terms=["cafe noir"])
            assert (report.verdict, report.terms[0].status) == ("answerable", "value")

    run(scenario())


def test_sqlite_check_answerable_reuses_vocabulary_until_the_database_changes(tmp_path):
    async def scenario():
        path = str(tmp_path / "graph.sqlite")
        store = SQLiteStore(path)
        async with SelfGraph(store=store, namespace="sq") as graph:
            await graph.insert.facts({"entities": [{"type": "Person", "name": "Ann", "properties": {"team": "A"}}]})
            question = "Is region recorded?"
            with _recorded(store) as seen:
                first = await graph.check_answerable(question, terms=["region"])
                assert await graph.check_answerable(question, terms=["region"]) == first
            assert sum("json_each(CASE" in sql for sql, _ in seen) == 2
            assert first.missing == ["region"]

            await graph.insert.facts({"entities": [{"type": "Person", "name": "Bob", "properties": {"role": "B"}}]})
            assert set((await store.answer_vocabulary("sq"))["keys"]) == {"team", "role"}

            async with SelfGraph(store=SQLiteStore(path), namespace="sq") as writer:
                await writer.insert.facts(
                    {"entities": [{"type": "Person", "name": "Cam", "properties": {"region": "C"}}]}
                )
            with _recorded(store) as seen:
                updated = await graph.check_answerable(question, terms=["region"])
                assert await graph.check_answerable(question, terms=["region"]) == updated
            assert sum("json_each(CASE" in sql for sql, _ in seen) == 2
            assert updated.missing == []
            assert updated.verdict == "answerable"
            assert set((await store.answer_vocabulary("sq"))["keys"]) == {"team", "role", "region"}

            with pytest.raises(RuntimeError, match="^rollback$"):
                async with store.transaction() as tx:
                    await tx.upsert_node(
                        "sq", "Entity", "person:dev", {"type": "Person", "properties_json": '{"temporary":true}'}
                    )
                    assert "temporary" in (await store.answer_vocabulary("sq"))["keys"]
                    raise RuntimeError("rollback")
            assert set((await store.answer_vocabulary("sq"))["keys"]) == {"team", "role", "region"}
            assert (await store.answer_vocabulary("other"))["keys"] == []

    run(scenario())


def _assert_indexed(store, seen):
    keys = {"$.target_id", "$.source_id"}
    keyed = [(sql, params) for sql, params in seen if "FROM nodes n" in sql and keys & {*params, *sql.split("'")}]
    assert keys <= {part for sql, params in keyed for part in (*params, *sql.split("'"))}
    for sql, params in keyed:
        plan = " ".join(row[3] for row in store._conn.execute(f"EXPLAIN QUERY PLAN {sql}", params))
        assert re.search(r"INDEX nodes_(target|source)_id ", plan), (sql, plan)


def test_sqlite_store_reads_evidence_and_sources_through_property_indexes():
    store = SQLiteStore(":memory:")
    g = SelfGraph(store=store, namespace="sq", llm=extracting_llm([("Company", "Acme"), ("Person", "Ann")]))
    run(g.initialize())
    run(g.insert.sync({"a": "Ann works at Acme.", "b": "Ann joined Acme."}))
    with _recorded(store) as seen:
        run(g.insert.sync({"c": "Ann likes Acme."}))
        run(g.insert.sync({"a": "Ann left Acme."}))
    _assert_indexed(store, seen)
    run(g.close())


def test_sqlite_store_indexed_filters_match_a_full_scan():
    rng = random.Random(7)
    store = SQLiteStore(":memory:")
    run(store.initialize())
    pick = ["t1", "t2", "t3", None, 4, "s1", "s2"]
    nodes = {}
    for label in ("Evidence", "SourceVersion"):
        rows = []
        for i in range(300):
            props = {"id": f"{label}{i:03d}", "ns": "sq"}
            for key in ("target_id", "source_id"):
                value = rng.choice([*pick, "absent"])
                if value != "absent":
                    props[key] = value
            rows.append((props["id"], props))
        run(store.upsert_nodes("sq", label, rows))
        nodes[label] = [props for _, props in rows]

    def scan(label, equals, any_of):
        return [
            n["id"]
            for n in nodes[label]
            if all(n.get(k) == v for k, v in equals.items()) and all(n.get(k) in vs for k, vs in any_of.items())
        ]

    with _recorded(store) as seen:
        for _ in range(200):
            label = rng.choice(["Evidence", "SourceVersion"])
            keys = rng.sample(["target_id", "source_id"], rng.randint(1, 2))
            equals = {k: rng.choice([v for v in pick if v is not None]) for k in keys[:1] if rng.random() < 0.5}
            any_of = {k: rng.sample(pick[:3] + pick[4:], rng.randint(0, 3)) for k in keys if k not in equals}
            want = scan(label, equals, any_of)
            limit = rng.choice([2, 5, 1000])
            got, after = [], None
            while True:
                page = run(store.match_nodes("sq", label, equals=equals, any_of=any_of, limit=limit, id_gt=after))
                got += [n["id"] for n in page]
                if len(page) < limit:
                    break
                after = page[-1]["id"]
            assert got == want, (label, equals, any_of)
        doomed = scan("Evidence", {"target_id": "t2"}, {})
        assert run(store.delete_nodes_by("sq", "Evidence", equals={"target_id": "t2"})) == len(doomed)
    assert run(store.match_nodes("sq", "Evidence", any_of={"id": doomed})) == []
    _assert_indexed(store, seen)
    run(store.close())


@pytest.mark.skipif(not hasattr(os, "geteuid") or os.geteuid() == 0, reason="root writes a read-only file")
def test_sqlite_store_reads_a_read_only_file_made_before_the_property_indexes(tmp_path):
    path = str(tmp_path / "graph.sqlite")
    g = SelfGraph(store=SQLiteStore(path), namespace="sq", llm=extracting_llm([("Company", "Acme"), ("Person", "Ann")]))
    run(g.insert.sync({"a": "Ann works at Acme.", "b": "Ann joined Acme."}))
    target = run(g.store.match_nodes("sq", "Evidence"))[0]["target_id"]
    want = run(g.store.match_nodes("sq", "Evidence", equals={"target_id": target}))
    entities = run(g.entities.list()).items
    run(g.close())
    with sqlite3.connect(path) as conn:
        conn.execute("DROP INDEX nodes_target_id")
        conn.execute("DROP INDEX nodes_source_id")
    raw = SQLiteStore(path)
    assert run(raw.match_nodes("sq", "Evidence", equals={"target_id": target})) == want
    run(raw.close())
    os.chmod(path, 0o400)
    try:
        g = SelfGraph(store=SQLiteStore(path), namespace="sq")
        assert run(g.entities.list()).items == entities
        assert run(g.store.match_nodes("sq", "Evidence", equals={"target_id": target})) == want
        assert run(g.store.match_nodes("sq", "Evidence", any_of={"source_id": [want[0]["source_id"]]}))
        run(g.close())
    finally:
        os.chmod(path, 0o600)


def test_sqlite_find_reads_the_entity_key_table_instead_of_every_entity(tmp_path):
    path = str(tmp_path / "graph.sqlite")
    g = SelfGraph(store=SQLiteStore(path), namespace="sq")
    people = [{"type": "Person", "name": f"Person {i}"} for i in range(30)]
    run(g.insert.facts({"entities": [*people, {"type": "Person", "name": "José Müller", "aliases": ["Pepe"]}]}))
    scans = []
    read = g.store.match_nodes
    g.store.match_nodes = lambda ns, label, **kw: scans.append(label) or read(ns, label, **kw)
    for name in ("pepe", "Jose Muller", "Person 7"):
        assert len(run(g.entities.find(name))) == 1
    assert "Entity" not in scans
    run(g.entities.update("person:josé-müller", remove_aliases=["Pepe"]))
    assert run(g.entities.find("pepe")) == []
    run(g.entities.delete("person:person-7"))
    run(g.close())
    with sqlite3.connect(path) as conn:
        assert not conn.execute("SELECT 1 FROM entity_keys WHERE id = 'person:person-7'").fetchall()
        conn.executescript("DROP TRIGGER nodes_drop_keys; DROP TABLE entity_keys")
    g = SelfGraph(store=SQLiteStore(path), namespace="sq")
    assert [m.entity.id for m in run(g.entities.find("Jose Muller"))] == ["person:josé-müller"]
    run(g.close())


def test_sqlite_insert_resolves_an_alias_another_writer_added_without_key_rows(tmp_path):
    path = str(tmp_path / "graph.sqlite")
    g = SelfGraph(store=SQLiteStore(path), namespace="sq")
    run(g.insert.facts({"entities": [{"name": "Robert Smith", "type": "Person"}]}))
    run(g.close())
    with sqlite3.connect(path) as conn:
        conn.execute("UPDATE nodes SET doc = json_set(doc, '$.aliases', json('[\"Bobby\"]')) WHERE label = 'Entity'")
    g = SelfGraph(store=SQLiteStore(path), namespace="sq")
    res = run(g.insert.facts({"entities": [{"name": "Bobby", "type": "Person"}]}))
    assert [e.id for e in res.entities] == ["person:robert-smith"]
    assert [m.entity.id for m in run(g.entities.find("Bobby"))] == ["person:robert-smith"]
    run(g.close())


def test_sqlite_read_only_setting_refuses_writes_and_keeps_reads(tmp_path):
    path = str(tmp_path / "graph.sqlite")

    async def scenario():
        async with SelfGraph.connect(store="sqlite", uri=path, namespace="sq") as g:
            await g.insert.facts(AB_FACTS)
        async with SelfGraph.connect(store="sqlite", uri=path, namespace="sq", read_only=True) as g:
            assert (await g.entities.get("t:a")).name == "A"
            with pytest.raises(StoreError) as caught:
                await g.insert.facts({"entities": [{"type": "Person", "name": "Bob Roe"}]})
        async with SelfGraph.connect(store="sqlite", uri=path, namespace="sq") as g:
            return caught.value, await g.entities.get("person:bob-roe")

    err, bob = run(scenario())
    assert err.code == "read_only_store"
    assert str(err) == "SQLite statement failed: this SQLite database is open read-only and refuses writes"
    assert bob is None


def test_sqlite_store_reads_the_edges_of_one_entity_through_the_endpoint_indexes():
    store = SQLiteStore(":memory:")
    g = SelfGraph(store=store, namespace="sq")
    run(g.initialize())
    run(g.insert.facts(AB_FACTS))
    with _recorded(store) as seen:
        for filters in ({"from_id": "t:a"}, {"to_id": "t:b"}, {"from_in": ["t:a"]}, {"to_in": ["t:b"]}):
            assert run(store.match_edges("sq", from_label="Entity", **filters))
    reads = [(sql, params) for sql, params in seen if "FROM edges r JOIN nodes a" in sql]
    assert len(reads) == 4
    for sql, params in reads:
        plan = " ".join(row[3] for row in store._conn.execute(f"EXPLAIN QUERY PLAN {sql}", params))
        assert re.search(r"INDEX edges_(from|to) ", plan), (sql, plan)
    run(g.close())


_TOUCHING_A = [("LINKS", "a", "b"), ("LINKS", "b", "a"), ("LINKS", "a", "a")]


def _store_with_edges(namespaces, edges):
    store = SQLiteStore(":memory:")
    run(store.initialize())
    for ns in namespaces:
        run(store.upsert_nodes(ns, "Entity", [(i, {"id": i, "ns": ns}) for i in "abc"]))
        rows = [(t, a, b, {"id": f"{a}-{t}-{b}", "ns": ns, "revision": 1, "is_current": True}) for t, a, b in edges]
        run(store.create_edges(ns, "Entity", "Entity", rows))
    return store


def _stored_edges(store, ns):
    return {tuple(row) for row in store._conn.execute("SELECT etype, from_id, to_id FROM edges WHERE ns = ?", (ns,))}


def _stored_entities(store, ns):
    return {n["id"] for n in run(store.match_nodes(ns, "Entity"))}


@contextmanager
def _second_edge_delete_fails(store):
    execute, deletes = store._execute, []

    def fail_second(sql, params=()):
        if sql.startswith("DELETE FROM edges "):
            deletes.append(sql)
            if len(deletes) == 2:
                raise RuntimeError("boom")
        return execute(sql, params)

    store._execute = fail_second
    try:
        with pytest.raises(RuntimeError, match="^boom$"):
            yield
    finally:
        store._execute = execute


def test_sqlite_deletes_the_edges_of_a_type_at_each_end_of_an_entity_through_that_ends_index():
    others = [("LINKS", "b", "c"), ("LIKES", "a", "b"), ("LIKES", "b", "a")]
    store = _store_with_edges(("sq", "other"), _TOUCHING_A + others)
    with _recorded(store) as seen:
        run(store.delete_edges_touching_by_type("sq", "Entity", "a", "LINKS"))
    assert _stored_edges(store, "sq") == set(others)
    assert _stored_edges(store, "other") == {*_TOUCHING_A, *others}
    plans = [row[3] for sql, params in seen for row in store._conn.execute(f"EXPLAIN QUERY PLAN {sql}", params)]
    assert sorted(plan.partition(" INDEX ")[2] for plan in plans) == [
        "edges_from (ns=? AND from_id=? AND etype=?)",
        "edges_to (ns=? AND to_id=? AND etype=?)",
    ]
    run(store.close())


def test_sqlite_keeps_every_edge_of_an_entity_when_the_delete_at_its_second_end_fails():
    store = _store_with_edges(("sq",), _TOUCHING_A)
    with _second_edge_delete_fails(store):
        run(store.delete_edges_touching_by_type("sq", "Entity", "a", "LINKS"))
    assert _stored_edges(store, "sq") == set(_TOUCHING_A)
    run(store.close())


def test_sqlite_deletes_the_edges_at_each_end_of_several_entities_through_that_ends_index():
    edges = [*_TOUCHING_A, ("LINKS", "a", "c"), ("LINKS", "c", "b"), ("LIKES", "c", "a"), ("LINKS", "c", "c")]
    store = _store_with_edges(("sq", "other"), edges)
    with _recorded(store) as seen:
        run(store.delete_nodes("sq", "Entity", ["a", "b"]))
    assert _stored_edges(store, "sq") == {("LINKS", "c", "c")}
    assert _stored_entities(store, "sq") == {"c"}
    assert _stored_edges(store, "other") == set(edges)
    assert _stored_entities(store, "other") == {"a", "b", "c"}
    deletes = [(sql, params) for sql, params in seen if sql.startswith("DELETE FROM edges ")]
    plans = [row[3] for sql, params in deletes for row in store._conn.execute(f"EXPLAIN QUERY PLAN {sql}", params)]
    assert sorted(plan.partition(" INDEX ")[2] for plan in plans) == [
        "edges_from (ns=? AND from_id=?)",
        "edges_to (ns=? AND to_id=?)",
    ]
    run(store.close())


def test_sqlite_keeps_several_entities_and_their_edges_when_the_delete_at_their_second_end_fails():
    edges = [*_TOUCHING_A, ("LINKS", "a", "c"), ("LINKS", "c", "b")]
    store = _store_with_edges(("sq",), edges)
    with _second_edge_delete_fails(store):
        run(store.delete_nodes("sq", "Entity", ["a", "b"]))
    assert _stored_edges(store, "sq") == set(edges)
    assert _stored_entities(store, "sq") == {"a", "b", "c"}
    run(store.close())


def test_catalog_skips_malformed_and_non_string_types(tmp_path):
    path = str(tmp_path / "graph.sqlite")
    g = SelfGraph(store=SQLiteStore(path), namespace="sq")
    run(g.initialize())
    run(g.entities.create("Ada", "Person"))
    run(g.entities.create("Bo", "Person"))
    run(g.entities.create("Cy", "Drink"))
    raw = sqlite3.connect(path)
    numeric = json.loads(raw.execute("SELECT doc FROM nodes WHERE id = 'person:ada'").fetchone()[0])
    numeric["type"] = 123
    raw.execute("UPDATE nodes SET doc = ? WHERE id = 'person:ada'", (json.dumps(numeric),))
    raw.execute("DROP INDEX IF EXISTS nodes_source_id")
    raw.execute("DROP INDEX IF EXISTS nodes_target_id")
    raw.execute("UPDATE nodes SET doc = '{' WHERE id = 'person:bo'")
    raw.commit()
    raw.close()
    assert run(g.store.catalog("sq")) == ({"Drink": 1}, {})
    run(g.close())


def test_sqlite_label_scans_read_the_label_index():
    store = SQLiteStore(":memory:")
    g = SelfGraph(store=store, namespace="sq", llm=extracting_llm([("Company", "Acme"), ("Person", "Ann")]))
    run(g.initialize())
    run(g.insert.sync({"a": "Ann works at Acme.", "b": "Ann joined Acme."}))
    with _recorded(store) as seen:
        run(g.search("Ann", k=3))
        run(g.entities.list())
    scans = [
        (sql, params)
        for sql, params in seen
        if "FROM nodes n" in sql
        and "n.label = ?" in sql
        and "n.id IN" not in sql
        and "nodes_target_id" not in sql
        and "nodes_source_id" not in sql
    ]
    assert scans
    for sql, params in scans:
        plan = " ".join(row[3] for row in store._conn.execute(f"EXPLAIN QUERY PLAN {sql}", params))
        assert "INDEX nodes_label" in plan, (sql, plan)
    run(g.close())


def test_sqlite_search_and_retrieve_read_each_new_evidence_record_of_a_named_entity_once(tmp_path):
    g = SelfGraph(store=SQLiteStore(str(tmp_path / "hub.sqlite")), namespace="hub")
    real, seen = g.store.match_nodes, []

    async def counted(ns, label, *args, **kwargs):
        found = await real(ns, label, *args, **kwargs)
        if label == "Evidence":
            seen.extend(row["id"] for row in found)
        return found

    asked, sources = [], g.store.evidence_sources

    async def listed(ns, ids, unlisted):
        asked.extend(ids)
        return await sources(ns, ids, unlisted)

    g.store.match_nodes, g.store.evidence_sources = counted, listed
    reads, written = {}, 0
    for mentions in (270, 400):
        while written < mentions:
            person = f"person:p{written}"
            facts = {
                "entities": [{"type": "Person", "name": f"P{written}"}, {"type": "Company", "name": "Acme"}],
                "relations": [{"from_entity": person, "type": "WORKS_AT", "to_entity": "company:acme"}],
            }
            run(g.insert.facts(facts, source_id=f"s{written}"))
            written += 1
        for name, call in (("search", lambda: g.search("Acme", kinds=["entity"])), ("retrieve", g.retrieve)):
            seen.clear()
            asked.clear()
            run(call("Who works at Acme?") if name == "retrieve" else call())
            assert len(seen) == len(set(seen)) and len(asked) == len(set(asked))
            reads[name, mentions] = len(seen)
        assert "company:acme" in asked
    assert reads["search", 400] == reads["search", 270]
    assert reads["retrieve", 400] == reads["retrieve", 270]
    run(g.close())


def test_sqlite_retrieve_reads_each_chunk_behind_a_named_entity_once(tmp_path):
    g = SelfGraph(store=SQLiteStore(str(tmp_path / "chunks.sqlite")), namespace="chunks")
    for i in range(60):
        run(g.insert.text(f"Person {i} Lee works at Acme. Person {i} Lee likes topic {i}.", source_id=f"note-{i}"))
    real, seen = g.store.match_nodes, []

    async def counted(ns, label, *args, **kwargs):
        found = await real(ns, label, *args, **kwargs)
        if label == "Chunk":
            seen.extend(row["id"] for row in found)
        return found

    g.store.match_nodes = counted
    result = run(g.retrieve("Who works at Acme?"))
    assert "works at Acme" in result.context
    quoted = [r.id for r in result.context_records if r.kind == "passage"]
    assert 20 < len(quoted) <= len(seen) == len(set(seen)) <= 40
    run(g.close())


def test_sqlite_retired_check_reads_each_evidence_record_once_and_stops_at_a_live_record(tmp_path):
    from selfgraph import _ops

    g = SelfGraph(store=SQLiteStore(str(tmp_path / "mixed.sqlite")), namespace="mixed")
    for i in range(300):
        run(g.insert.facts({"entities": [{"type": "Thing", "name": "Old"}]}, source_id=f"old{i}"))
        run(g.sources.retire(f"old{i}"))
        run(g.insert.facts({"entities": [{"type": "Thing", "name": "Hub"}]}, source_id=f"hub{i}"))
    run(
        g.insert.facts(
            {"entities": [{"type": "Thing", "name": "Live"}, {"type": "Thing", "name": "Kept"}]}, source_id="new"
        )
    )
    real, seen = g.store.match_nodes, []

    async def counted(ns, label, *args, **kwargs):
        found = await real(ns, label, *args, **kwargs)
        if label == "Evidence":
            seen.extend(row["id"] for row in found)
        return found

    g.store.match_nodes = counted
    ids = ["thing:old", "thing:hub", "thing:live", "thing:kept"]
    assert run(_ops.retired_entities(g.store, g.namespace, ids)) == {"thing:old"}
    assert len(seen) == len(set(seen))
    assert 302 <= len(seen) < 302 + 300
    run(g.close())


def test_read_only_store_on_a_missing_file_is_database_not_found(tmp_path):
    path = tmp_path / "none.sqlite"
    with pytest.raises(StoreError) as raised:
        SQLiteStore(str(path), read_only=True)
    assert (raised.value.code, raised.value.field) == ("database_not_found", "uri")
    assert not path.exists()


def test_many_entities_are_written_and_keyed_in_blocks(tmp_path):
    store = SQLiteStore(str(tmp_path / "blocks.sqlite"))
    g = SelfGraph(store=store, namespace="sq")
    run(g.initialize())
    statements = []
    execute = store._execute
    store._execute = lambda sql, *args: statements.append(sql) or execute(sql, *args)
    facts = {"entities": [{"type": kind, "name": f"{kind} {i}"} for kind in ("Person", "Company") for i in range(300)]}
    run(g.insert.facts(facts))
    assert len([sql for sql in statements if sql.startswith(("INSERT", "DELETE"))]) < 60
    rows = {
        table: run(store._rows(f"SELECT count(DISTINCT id) AS n FROM {table}"))[0]["n"]
        for table in ("entity_keys", "entity_terms_v5", "entity_terms_v5_dirty")
    }
    assert rows == {"entity_keys": 600, "entity_terms_v5": 600, "entity_terms_v5_dirty": 0}
    assert [m.entity.id for m in run(g.entities.find("Company 299", limit=1))] == ["company:company-299"]
    run(g.close())


def test_a_new_file_has_small_pages_so_a_change_rewrites_little(tmp_path):
    store = SQLiteStore(str(tmp_path / "new.sqlite"))
    assert run(store._rows("PRAGMA page_size"))[0]["page_size"] == 4096
    run(store.close())


@pytest.mark.parametrize("page_size", [4096, 16384])
def test_the_log_is_copied_at_the_same_size_whatever_the_page_size(tmp_path, page_size):
    path = str(tmp_path / "pages.sqlite")
    with closing(sqlite3.connect(path)) as conn:
        conn.execute(f"PRAGMA page_size = {page_size}")
        conn.execute("PRAGMA journal_mode = WAL")
        conn.execute("CREATE TABLE older(x)")
    store = SQLiteStore(path)
    g = SelfGraph(store=store, namespace="sq")

    def log_mb():
        pages = store._conn.execute("PRAGMA wal_autocheckpoint").fetchone()[0]
        return pages * store._conn.execute("PRAGMA page_size").fetchone()[0] / 2**20

    assert run(store._rows("PRAGMA page_size"))[0]["page_size"] == page_size
    assert run(store._off(log_mb)) == 32
    run(g.insert.text("Ann works at Acme.", source_id="a.md"))
    during = []
    write = store._write_words
    store._write_words = lambda *args: during.append(log_mb()) or write(*args)
    assert run(g.search("Acme")).hits
    assert during == [64]
    assert run(store._off(log_mb)) == 32
    run(g.close())
