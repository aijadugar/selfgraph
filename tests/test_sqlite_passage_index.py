import asyncio
import contextlib
import hashlib
import json
import pathlib
import random
import re
import sqlite3
import string
import subprocess
import sys
import threading
import time
from array import array
from concurrent.futures import ThreadPoolExecutor

import pytest
from helpers import run

from selfgraph import SelfGraph, SQLiteStore, StoreError, TransientError, retrieval
from selfgraph.stores import sqlite
from selfgraph.stores._cypher import AutoCommitStore

QUERIES = [
    "invoice retry policy",
    "Who owns the invoice retry?",
    "parseInvoiceLine error handling",
    "Zürich office",
    "日本語の検索",
    "nothing here matches zzz",
    "the of and",
]
WORDS = ["invoice", "retry", "policy", "acme", "zurich", "owner", "日本", "検索", "zzz"]


def open_graph(path, **kwargs):
    return SelfGraph(store=SQLiteStore(str(path), **kwargs), namespace="words")


def places(held, no):
    return sorted((found[no][0], word, found[no][1]) for word, found in held.items() if no in found)


def snapshot(g):
    run(g.store.initialize())
    index = run(g.store.passage_index("words", WORDS))
    assert index is not None
    rows, held = index
    orders = run(g.store.passage_orders(list(rows)))
    return {row.id: (row[2:], places(held, no), orders[no]) for no, row in rows.items()}


def drop_index(path):
    conn = sqlite3.connect(path)
    names = conn.execute(
        "SELECT type, name FROM sqlite_master WHERE name GLOB 'passage_*_v3*' AND type <> 'index'"
    ).fetchall()
    for kind, name in sorted(names, reverse=True):
        conn.execute(f"DROP {kind} IF EXISTS {name}")
    conn.close()


def answers(g):
    return [
        (
            [h.model_dump() for h in run(g.search(q, kinds=["passage"], k=50, explain=True)).hits],
            run(g.retrieve(q)).context,
        )
        for q in QUERIES
    ]


def assert_same_as_scan(g):
    retrieval._passage_docs.clear()
    indexed = answers(g)
    assert not retrieval._passage_docs
    g.store.passage_index = None
    try:
        assert indexed == answers(g)
    finally:
        del g.store.passage_index


def words_in(path, *words):
    conn = sqlite3.connect(path)
    try:
        ((salt,),) = conn.execute("SELECT salt FROM passage_salt_v3")
        keys = {int.from_bytes(hashlib.sha256(salt + w.encode()).digest()[:6], "big"): w for w in words}
        held = (
            "SELECT v.word FROM passage_words_v3 w LEFT JOIN passage_vocabulary_v3 v ON v.no = w.word "
            "UNION SELECT word FROM passage_vocabulary_v3"
        )
        return {keys.get(k, k) for (k,) in conn.execute(held)}
    finally:
        conn.close()


def index_bytes(path):
    conn = sqlite3.connect(path)
    try:
        tables = ("chunks", "words", "orders", "vocabulary")
        rows = [r for t in tables for r in conn.execute(f"SELECT * FROM passage_{t}_v3")]
        return repr(rows)
    finally:
        conn.close()


def load(g):
    pick = random.Random(3)
    vocabulary = [
        "invoice",
        "retry",
        "policy",
        "owner",
        "Mara",
        "Acme",
        "Zürich",
        "office",
        "parseInvoiceLine",
        "retryPolicy",
        "error",
        "日本語",
        "検索",
    ]
    for i in range(30):
        lines = [" ".join(pick.choices(vocabulary, k=9)) + "." for _ in range(4)]
        run(g.insert.text(f"# Part {i % 4}\n\n" + "\n".join(lines), source_id=f"s{i}", chunking="markdown"))
    for i in range(3):
        run(g.insert.text("The invoice retry policy is shared.", source_id=f"same{i}"))


def test_the_passage_index_holds_the_words_of_every_current_chunk(tmp_path):
    g = open_graph(tmp_path / "g.sqlite")
    load(g)
    found = snapshot(g)
    chunks = {c["id"]: c for c in run(g.store.match_nodes("words", "Chunk"))}
    assert found.keys() == chunks.keys()
    for id, (row, held, order) in found.items():
        length, counts, stems, digests = retrieval.passage_words(
            chunks[id].get("section") or "", chunks[id]["text"].strip()
        )
        assert row == (id.split(":chunk:")[0], *digests, length)
        assert held == [(at, word, n) for at, (word, n) in enumerate(counts.items()) if word in WORDS]
        assert order == stems
    assert {word for _, held, _ in found.values() for _, word, _ in held} == set(WORDS) - {"zzz"}
    run(g.close())


def test_the_passage_index_after_edits_equals_one_built_anew(tmp_path):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    load(g)
    before = snapshot(g)
    run(g.insert.text("Mara owns the invoice retry now.", source_id="s1", replace_source=True))
    run(g.sources.retire("s2"))
    run(g.sources.erase("s3"))
    run(g.insert.text("A new invoice error.", source_id="late"))
    edited = snapshot(g)
    assert edited != before
    run(g.close())
    drop_index(path)
    g = open_graph(path, read_only=True)
    run(g.store.initialize())
    assert run(g.store.passage_index("words", WORDS)) is None
    run(g.close())
    g = open_graph(path)
    assert snapshot(g) == edited
    run(g.close())


def test_erasing_a_source_takes_its_words_out_of_the_file(tmp_path):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    run(g.insert.text("the passphrase is xylophonequartz", source_id="secret"))
    run(g.insert.text("the invoice retry policy", source_id="kept"))
    run(g.store.passage_index("words", ["passphrase"]))
    asked = ("invoice", "retry", "xylophonequartz")
    assert words_in(path, *asked) > set(asked)
    run(g.sources.erase("secret"))
    assert words_in(path, *asked) & set(asked) == {"invoice", "retry"}
    run(g.close())
    assert b"xylophonequartz" not in b"".join(f.read_bytes() for f in tmp_path.iterdir())


def test_the_index_holds_no_readable_word_and_a_file_with_many_erased_sources_none_at_all(tmp_path):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    pick = random.Random(5)
    texts = [["".join(pick.choices(string.ascii_lowercase, k=9)) for _ in range(12)] for _ in range(300)]

    async def fill():
        for i, words in enumerate(texts):
            await g.insert.text(" ".join(words), source_id=f"s{i}")
        await g.store.passage_index("words", [])

    async def empty():
        for i in range(len(texts)):
            await g.sources.erase(f"s{i}")

    stems = {w for words in texts for w in retrieval.passage_words("", " ".join(words))[1]}
    run(fill())
    held = index_bytes(path)
    assert len(held) > 100_000 and not [w for w in stems if w in held]
    run(empty())
    run(g.close())
    left = b"".join(f.read_bytes() for f in tmp_path.iterdir())
    assert not [w for w in stems if w.encode() in left]


def test_other_calls_run_between_the_batches_that_build_the_index(tmp_path, monkeypatch):
    g = open_graph(tmp_path / "g.sqlite")

    async def main():
        for i in range(20):
            await g.insert.text(f"invoice number {i}", source_id=f"s{i}")
        monkeypatch.setattr(sqlite, "_BATCH", 5)
        done = []
        write = g.store._write_words
        g.store._write_words = lambda ns, rows: (write(ns, rows), done.append(len(rows)))[0]
        build = asyncio.create_task(g.store.passage_index("words", ["invoice"]))
        await asyncio.sleep(0)
        await g.store.node_exists("words", "Chunk", "none")
        during = len(done)
        rows, held = await build
        return during, done, len(rows), len(held["invoice"])

    during, done, rows, held = run(main())
    assert during < 3 and done == [5, 5, 5, 5]
    assert rows == held == 20
    run(g.close())


def test_a_transaction_that_rolls_back_beside_the_build_takes_no_passage_along(tmp_path):
    async def roll_back(store, opened, stepped):
        with pytest.raises(RuntimeError):
            async with store.transaction() as tx:
                await tx.upsert_node("words", "Entity", "undone", {"name": "undone"})
                opened.set()
                with contextlib.suppress(asyncio.TimeoutError):
                    await asyncio.wait_for(stepped.wait(), 0.3)
                raise RuntimeError

    async def check():
        async with open_graph(tmp_path / "beside.sqlite") as g:
            for n in range(3):
                await g.insert.text(f"invoice number {n}", source_id=f"s{n}")
            opened, stepped, run_job, jobs = asyncio.Event(), asyncio.Event(), g.store._off, []
            undone = asyncio.create_task(roll_back(g.store, opened, stepped))
            await opened.wait()

            async def roll_back_after_the_second_job(*job):
                done = await run_job(*job)
                jobs.append(done)
                if len(jobs) == 2:
                    stepped.set()
                    await undone
                return done

            g.store._off = roll_back_after_the_second_job
            rows, held = await g.store.passage_index("words", ["invoice"])
            assert (len(rows), len(held["invoice"])) == (3, 3)
            assert await g.store.get_node("words", "Entity", "undone") is None

    run(check())


def test_a_writer_that_adds_more_than_a_batch_each_time_does_not_keep_the_read_waiting(tmp_path, monkeypatch):
    monkeypatch.setattr(sqlite, "_BATCH", 5)

    async def check():
        async with open_graph(tmp_path / "busy.sqlite") as g:
            for n in range(12):
                await g.insert.text(f"invoice number {n}", source_id=f"s{n}")
            written = []

            async def write():
                for n in range(60):
                    ids = [f"late{n}:{i}" for i in range(20)]
                    chunks = [(id, {"id": id, "ns": "words", "text": f"invoice {id}"}) for id in ids]
                    async with g.store.transaction() as tx:
                        await tx.upsert_nodes("words", "Chunk", chunks)
                    written.append(n)

            writer = asyncio.create_task(write())
            while not written:
                await asyncio.sleep(0)
            rows, held = await g.store.passage_index("words", ["invoice"])
            assert (len(rows), len(held["invoice"])) == (12, 12)
            assert len(written) < 40
            await writer

    run(check())


def test_a_word_gets_the_same_number_in_both_sdks(tmp_path):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    run(g.store.initialize())
    conn = sqlite3.connect(path)
    with conn:
        conn.execute("UPDATE passage_salt_v3 SET salt = ?", (bytes(range(16)),))
    conn.close()
    assert g.store._word_keys(["invoice", "日本"]) == {"invoice": 4592393271973, "日本": 15707920101857}
    run(g.close())


def marked(path):
    conn = sqlite3.connect(path)
    try:
        return conn.execute("SELECT count(*) FROM passage_chunks_v3_dirty").fetchone()[0]
    finally:
        conn.close()


def test_a_load_indexes_a_batch_whenever_that_many_chunks_were_written(tmp_path, monkeypatch):
    monkeypatch.setattr(sqlite, "_LOAD_BATCH", 5)
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    saved, write = [], SQLiteStore._write_words

    def spy(store, ns, rows):
        conn = sqlite3.connect(path)
        saved.append((len(rows), conn.execute("SELECT count(*) FROM nodes WHERE label = 'Chunk'").fetchone()[0]))
        conn.close()
        write(store, ns, rows)

    monkeypatch.setattr(SQLiteStore, "_write_words", spy)
    waiting = []
    for i in range(12):
        run(g.insert.text(f"invoice number {i}", source_id=f"s{i}"))
        waiting.append(marked(path))
    assert waiting == [1, 2, 3, 4, 0, 1, 2, 3, 4, 0, 1, 2]
    assert saved == [(5, 5), (5, 10)]
    assert_same_as_scan(g)
    assert saved == [(5, 5), (5, 10), (2, 12)]
    run(g.close())


def test_a_long_write_indexes_its_own_batches_and_a_rolled_back_one_none(tmp_path, monkeypatch):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    run(g.insert.text("the invoice", source_id="s"))
    (chunk,) = run(g.store.match_nodes("words", "Chunk"))
    monkeypatch.setattr(sqlite, "_LOAD_BATCH", 5)

    async def write(ids, fail):
        async with g.store.transaction():
            async with g.store.transaction():
                rows = [(i, {**chunk, "id": i, "text": f"the quokka {i}"}) for i in ids]
                await g.store.upsert_nodes("words", "Chunk", rows)
            assert g.store._fetch(sqlite._WORDS_WAIT, ("words",)) == [{"n": 13}]
            if fail:
                raise RuntimeError("stop")

    with pytest.raises(RuntimeError, match="stop"):
        run(write([f"a{i}" for i in range(12)], True))
    assert marked(path) == 1
    run(write([f"b{i}" for i in range(12)], False))
    assert marked(path) == 3
    batches, index = [], SQLiteStore._index_batch
    monkeypatch.setattr(SQLiteStore, "_index_batch", lambda *a: batches.append(a[2]) or index(*a))
    run(g.insert.text("a short invoice", source_id="short"))
    assert batches == [] and marked(path) == 4
    run(g.close())


def test_an_insert_never_counts_or_indexes_the_chunks_that_waited_before_it(tmp_path, monkeypatch):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    load(g)
    run(g.close())
    conn = sqlite3.connect(path)
    with conn:
        conn.execute("INSERT OR IGNORE INTO passage_chunks_v3_dirty SELECT ns, id FROM nodes WHERE label = 'Chunk'")
    conn.close()
    waited = marked(path)
    monkeypatch.setattr(sqlite, "_LOAD_BATCH", 3)
    g = open_graph(path)
    execute, asked = g.store._execute, []
    g.store._execute = lambda sql, params=(): asked.append(sql) or execute(sql, params)
    left = []
    for i in range(3):
        run(g.insert.text(f"a short invoice {i}", source_id=f"short{i}"))
        left.append(marked(path))
    assert waited > 6 and left == [waited + 1, waited + 2, waited]
    assert not [sql for sql in asked if "count(*)" in sql and "v3_dirty" in sql]
    del g.store._execute
    assert_same_as_scan(g)
    run(g.close())


def test_the_words_of_a_part_go_with_its_last_chunk_and_later_ones_stay_found(tmp_path, monkeypatch):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    run(g.insert.text("the first quokka", source_id="first"))
    assert len(run(g.search("quokka", kinds=["passage"])).hits) == 1
    conn = sqlite3.connect(path)
    with conn:
        conn.execute("UPDATE sqlite_sequence SET seq = 3000 WHERE name = 'passage_chunks_v3'")
    run(g.insert.text("the second quokka", source_id="second"))
    assert len(run(g.search("quokka", kinds=["passage"])).hits) == 2
    parts = "SELECT no FROM passage_parts_v3 ORDER BY no"
    assert conn.execute(parts).fetchall() == [(0,), (2,)]
    assert_same_as_scan(g)
    run(g.sources.erase("first"))
    assert conn.execute(parts).fetchall() == [(2,)]
    assert len(run(g.search("quokka", kinds=["passage"])).hits) == 1
    assert "quokka" in words_in(path, "quokka")
    run(g.sources.erase("second"))
    assert conn.execute(parts).fetchall() == [] and words_in(path) == set()
    conn.close()
    run(g.close())


@pytest.mark.parametrize("error", [StoreError("broken"), TransientError("busy"), ValueError("odd")])
def test_a_batch_that_fails_after_an_insert_leaves_the_insert_saved(tmp_path, monkeypatch, error):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    monkeypatch.setattr(sqlite, "_LOAD_BATCH", 3)
    tried = []

    def fail(store, ns, rows):
        tried.append(len(rows))
        raise error

    with monkeypatch.context() as broken:
        broken.setattr(SQLiteStore, "_write_words", fail)
        for i in range(4):
            assert run(g.insert.text(f"invoice number {i}", source_id=f"s{i}")).source_version
    assert tried == [3] and marked(path) == 4
    assert len(run(g.search("invoice", kinds=["passage"])).hits) == 4
    assert_same_as_scan(g)
    run(g.close())


def test_an_insert_is_saved_once_when_its_batch_cannot_get_a_turn(tmp_path, monkeypatch):
    monkeypatch.setattr(sqlite, "_LOAD_BATCH", 2)
    g = open_graph(tmp_path / "g.sqlite")
    run(g.insert.text("the invoice", source_id="s"))
    turn, turns = AutoCommitStore.transaction, []

    def refuse_the_second(store):
        turns.append(store)
        if len(turns) == 2:
            raise TransientError("another write held this store", code="write_conflict")
        return turn(store)

    with monkeypatch.context() as busy:
        busy.setattr(AutoCommitStore, "transaction", refuse_the_second)
        assert run(g.insert.text("one more invoice", source_id="more")).source_version
    assert len(turns) == 2
    assert len(run(g.search("invoice", kinds=["passage"])).hits) == 2
    run(g.close())


def test_a_cancel_during_the_batch_leaves_the_insert_saved_and_the_store_usable(tmp_path, monkeypatch):
    path = tmp_path / "g.sqlite"
    monkeypatch.setattr(sqlite, "_LOAD_BATCH", 2)
    started, write = threading.Event(), SQLiteStore._write_words

    def slow(store, ns, rows):
        started.set()
        time.sleep(0.2)
        write(store, ns, rows)

    async def main():
        async with open_graph(path) as g:
            await g.insert.text("invoice one", source_id="one")
            monkeypatch.setattr(SQLiteStore, "_write_words", slow)
            insert = asyncio.create_task(g.insert.text("invoice two", source_id="two"))
            while not started.is_set():
                await asyncio.sleep(0.01)
            insert.cancel()
            with pytest.raises(asyncio.CancelledError):
                await insert
            await g.insert.text("invoice three", source_id="three")
            return len((await g.search("invoice", kinds=["passage"])).hits)

    assert run(main()) == 3
    assert marked(path) == 0


def test_inserts_side_by_side_leave_less_than_a_batch_waiting(tmp_path, monkeypatch):
    path = tmp_path / "g.sqlite"
    monkeypatch.setattr(sqlite, "_LOAD_BATCH", 5)
    g = open_graph(path)

    async def load_all():
        await asyncio.gather(*(g.insert.text(f"invoice number {i}", source_id=f"s{i}") for i in range(23)))

    run(load_all())
    assert marked(path) == 3
    assert_same_as_scan(g)
    run(g.close())


def test_an_insert_indexes_only_the_chunks_of_its_own_namespace(tmp_path, monkeypatch):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    other = SelfGraph(store=g.store, namespace="other")
    for i in range(4):
        run(other.insert.text(f"quokka number {i}", source_id=f"o{i}"))
    monkeypatch.setattr(sqlite, "_LOAD_BATCH", 3)
    run(g.insert.text("the invoice", source_id="s"))
    assert marked(path) == 5
    run(other.insert.text("one more quokka", source_id="more"))
    assert marked(path) == 3
    assert len(run(other.search("quokka", kinds=["passage"])).hits) == 5
    run(g.close())


def test_inserts_go_on_in_an_open_store_whose_index_was_removed(tmp_path, monkeypatch):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    load(g)
    drop_index(path)
    monkeypatch.setattr(sqlite, "_LOAD_BATCH", 1)
    assert run(g.insert.text("the late quokka", source_id="late")).source_version
    assert len(run(g.search("quokka", kinds=["passage"])).hits) == 1
    run(g.close())
    monkeypatch.setattr(sqlite, "_LOAD_BATCH", 10)
    g = open_graph(path)
    run(g.insert.text("one more quokka", source_id="more"))
    assert marked(path) == 35
    assert_same_as_scan(g)
    run(g.close())


def test_a_passage_whose_link_is_deleted_leaves_the_index(tmp_path):
    g = open_graph(tmp_path / "g.sqlite")
    version = run(g.insert.text("the invoice retry policy", source_id="kept")).source_version
    assert len(snapshot(g)) == 1
    (link,) = run(g.store.match_edges("words", from_label="SourceVersion", to_label="Chunk", from_id=version))
    run(g.store.delete_edges("words", link["props"]["id"]))
    assert snapshot(g) == {}
    run(g.close())


def test_a_node_that_stops_or_starts_being_a_chunk_is_indexed_so(tmp_path):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    run(g.insert.text("the invoice retry policy", source_id="kept"))
    before = snapshot(g)
    conn = sqlite3.connect(path)
    marked = []
    for label in ("Chunk", "Other", "Chunk"):
        with conn:
            conn.execute("UPDATE nodes SET label = ? WHERE id = ?", (label, *before))
        marked.append(conn.execute("SELECT count(*) FROM passage_chunks_v3_dirty").fetchone()[0])
        assert snapshot(g) == (before if label == "Chunk" else {})
    conn.close()
    assert marked == [0, 1, 1]
    run(g.close())


def test_a_chunk_deleted_by_an_older_release_takes_its_words_along(tmp_path):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    run(g.insert.text("the passphrase is xylophonequartz", source_id="secret"))
    run(g.store.passage_index("words", ["passphrase"]))
    run(g.close())
    assert "xylophonequartz" in words_in(path, "xylophonequartz")
    conn = sqlite3.connect(path)
    conn.execute("DELETE FROM nodes WHERE label = 'Chunk'")
    conn.commit()
    conn.close()
    assert words_in(path) == set()


def test_erasing_one_source_reads_only_its_own_words(tmp_path):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    load(g)
    run(g.store.passage_index("words", ["invoice"]))
    run(g.close())
    conn = sqlite3.connect(path)
    (trigger,) = conn.execute("SELECT sql FROM sqlite_master WHERE name = 'passage_chunks_v3_delete'").fetchone()
    steps = trigger.partition("BEGIN ")[2].removesuffix("; END").split("; ")
    plans = [
        row[3]
        for step in steps
        for row in conn.execute("EXPLAIN QUERY PLAN " + step.replace("OLD.ns", "'words'").replace("OLD.id", "'x'"))
    ]
    conn.close()
    assert len(steps) == 6
    assert plans and not [p for p in plans if p.startswith("SCAN") and not re.search("VIRTUAL|subquery|parts_v3", p)]


def test_the_passage_index_reads_only_the_words_of_its_own_current_passages(tmp_path):
    path = tmp_path / "g.sqlite"
    other = SelfGraph(store=SQLiteStore(str(path)), namespace="other")
    for i in range(20):
        run(other.insert.text(f"invoice number {i}", source_id=f"o{i}"))
    run(other.store.passage_index("other", ["invoice"]))
    run(other.close())
    g = open_graph(path)
    for i in range(5):
        run(g.insert.text(f"the invoice, edition {i}", source_id="edited", replace_source=True))
    run(g.store.passage_index("words", ["invoice"]))
    execute, read = g.store._execute, []

    def counted(sql, params=()):
        if "FROM passage_words_v3" in sql:
            read.extend(execute(sql, params))
        return execute(sql, params)

    g.store._execute = counted
    rows, held = run(g.store.passage_index("words", ["invoice"]))
    assert len(rows) == len(held["invoice"]) == len(read) == 1
    run(g.close())


def test_the_passage_index_ranks_like_a_scan_through_edits_and_erasure(tmp_path):
    g = open_graph(tmp_path / "g.sqlite")
    load(g)
    assert_same_as_scan(g)
    run(g.insert.text("Mara owns the invoice retry now.", source_id="s1", replace_source=True))
    run(g.sources.retire("s2"))
    assert_same_as_scan(g)
    run(g.sources.erase("s3"))
    run(g.insert.text("A new invoice error.", source_id="late"))
    assert_same_as_scan(g)
    run(g.close())


def test_a_file_without_the_passage_index_answers_the_same(tmp_path):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    load(g)
    before = answers(g)
    run(g.close())
    drop_index(path)
    g = open_graph(path, read_only=True)
    assert answers(g) == before
    run(g.close())
    g = open_graph(path)
    assert_same_as_scan(g)
    assert answers(g) == before
    run(g.close())


_FRESH_PROCESS = """
import asyncio, json, sys
from selfgraph import SelfGraph, SQLiteStore, StoreError, TransientError, retrieval

counted, real = [], retrieval._count_passage
retrieval._count_passage = lambda *a: counted.append(a) or real(*a)


async def main():
    async with SelfGraph(store=SQLiteStore(sys.argv[1]), namespace="words") as g:
        hits = (await g.search("invoice retry", kinds=["passage"], k=50)).hits
        print(json.dumps([len(counted), [h.model_dump(mode="json") for h in hits]]))


asyncio.run(main())
"""


def test_a_new_process_searches_without_counting_any_passage_again(tmp_path):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    load(g)
    hits = [h.model_dump(mode="json") for h in run(g.search("invoice retry", kinds=["passage"], k=50)).hits]
    run(g.close())
    out = subprocess.run([sys.executable, "-c", _FRESH_PROCESS, str(path)], capture_output=True, text=True, check=True)
    assert hits
    assert json.loads(out.stdout) == [0, hits]


def test_retrieve_by_entity_id_reads_only_the_passages_of_its_sources(tmp_path, monkeypatch):
    g = open_graph(tmp_path / "g.sqlite")
    load(g)
    run(g.insert.facts({"entities": [{"type": "Person", "name": "Nobody Known"}]}))
    chapters = [f"Ilse Brandt reads book {i}." for i in range(8)]
    for i, text in enumerate(chapters):
        run(g.insert.text(text, source_id=f"ilse{i}"))
    counted = []
    real = retrieval._count_passage
    monkeypatch.setattr(retrieval, "_count_passage", lambda *a: counted.append(a[1]) or real(*a))
    run(g.retrieve(entity_ids=["person:nobody-known"]))
    assert counted == []
    records = run(g.retrieve(entity_ids=["thing:ilse-brandt"], depth=0)).context_records
    assert len([r for r in records if r.kind == "passage"]) == 8
    assert sorted(counted) == chapters
    run(g.close())


def test_each_passage_is_indexed_once(tmp_path, monkeypatch):
    g = open_graph(tmp_path / "g.sqlite")
    load(g)
    counted = []
    real = retrieval._count_passage
    monkeypatch.setattr(retrieval, "_count_passage", lambda *a: counted.append(a) or real(*a))
    run(g.search("invoice", kinds=["passage"]))
    chunks = len(run(g.store.match_nodes("words", "Chunk")))
    assert len(counted) == chunks
    run(g.search("retry", kinds=["passage"]))
    run(g.retrieve("Who owns the invoice?"))
    run(g.insert.text("One more invoice.", source_id="more"))
    run(g.search("invoice", kinds=["passage"]))
    assert len(counted) == chunks + 1
    run(g.close())


@pytest.mark.parametrize("moment", ["2030-01-01T00:00:00Z", "2020-01-01T00:00:00Z"])
def test_only_a_search_of_the_present_reads_the_index(tmp_path, moment):
    g = open_graph(tmp_path / "g.sqlite")
    load(g)
    asked, read = [], g.store.passage_index

    async def spy(ns, words):
        asked.append(words)
        return await read(ns, words)

    g.store.passage_index = spy
    then = run(g.search("invoice", kinds=["passage"], k=50, as_of=moment)).hits
    assert asked == []
    now = run(g.search("invoice", kinds=["passage"], k=50)).hits
    assert asked == [["invoice"]]
    assert then == (now if moment > "2026" else [])
    run(g.close())


@pytest.mark.parametrize("cached", [40_000, 5])
def test_a_scan_gives_what_the_index_gives(tmp_path, monkeypatch, cached):
    monkeypatch.setattr(retrieval, "_PASSAGE_CACHE", cached)
    g = open_graph(tmp_path / "g.sqlite")
    load(g)

    def read(source):
        rows, held = run(source.passage_index("words", WORDS))
        orders = run(source.passage_orders(sorted({no for found in held.values() for no in found})))
        names = run(source.passage_holders("words", [["acme"], ["acme", "mara"], ["zzz"]], 1000))
        found = {row.id: (row[2:], places(held, no), orders.get(no)) for no, row in rows.items()}
        return found, [{rows[no].id for no in nos} for nos in names]

    indexed = read(g.store)
    assert read(retrieval._PassageScan(g, "words", None, None)) == indexed
    assert [bool(ids) for ids in indexed[1]] == [True, True, False]
    rows, _ = run(retrieval._PassageScan(g, "words", None, ["s3"]).passage_index("words", []))
    stored = run(g.store.match_nodes("words", "SourceVersion", equals={"source_id": "s3"}))
    assert {row.version for row in rows.values()} == {version["id"] for version in stored}
    run(g.close())


def add_index(path, version, alone):
    """Give a file the word index another release of the SDK would, holding every word under a wrong number."""
    if alone:
        drop_index(path)
    conn = sqlite3.connect(path)
    if alone:
        conn.execute("DROP INDEX passage_versions_v3")
    for stmt in sqlite._WORDS:
        conn.execute(stmt.replace("_v3", version))
    conn.execute(
        f"INSERT INTO passage_chunks{version}(ns, id, version, identity, quoted, body, length) SELECT ns, id, "
        "substr(id, 1, instr(id, ':chunk:') - 1), zeroblob(32), zeroblob(32), randomblob(32), 1 FROM nodes "
        "WHERE label = 'Chunk'"
    )
    conn.execute(f"DELETE FROM passage_chunks{version}_dirty")
    conn.commit()
    conn.close()


def index_versions(path):
    conn = sqlite3.connect(path)
    names = " ".join(n for (n,) in conn.execute("SELECT name FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'"))
    held = {
        v: conn.execute(f"SELECT count(*) FROM passage_chunks_v{v}").fetchone()[0]
        for v in range(1, 5)
        if f"passage_chunks_v{v}" in names
    }
    conn.close()
    return held


def test_a_file_with_an_older_index_is_read_in_full_and_then_indexed_anew(tmp_path):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    load(g)
    before = answers(g)
    run(g.close())
    add_index(path, "_v1", alone=True)
    g = open_graph(path, read_only=True)
    assert answers(g) == before
    run(g.close())
    assert index_versions(path).keys() == {1}
    g = open_graph(path)
    assert answers(g) == before
    assert_same_as_scan(g)
    run(g.sources.erase("s3"))
    run(g.close())
    assert index_versions(path).keys() == {3}


@pytest.mark.parametrize("version", [2, 4])
def test_an_older_and_a_newer_release_each_keep_their_own_index(tmp_path, monkeypatch, version):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    load(g)
    before = answers(g)
    run(g.close())
    add_index(path, f"_v{version}", alone=False)
    held = index_versions(path)
    assert held.keys() == {3, version} and len(set(held.values())) == 1
    indexed, write = [], SQLiteStore._write_words
    monkeypatch.setattr(SQLiteStore, "_write_words", lambda *a: indexed.extend(a[2]) or write(*a))
    for _ in range(3):
        g = open_graph(path)
        assert answers(g) == before
        run(g.close())
    assert indexed == [] and index_versions(path) == held
    g = open_graph(path)
    run(g.sources.erase("s3"))
    run(g.close())
    assert index_versions(path) == {v: count - 1 for v, count in held.items()}


class NewerStore(SQLiteStore):
    """The store of a later release, whose word index has the next number."""

    async def initialize(self):
        with pytest.MonkeyPatch.context() as patch:
            now, after = f"_v{sqlite._WORD_INDEX}", f"_v{sqlite._WORD_INDEX + 1}"
            raised = tuple(stmt.replace(now, after) for stmt in sqlite._WORDS)
            patch.setattr(sqlite, "_WORDS", raised)
            patch.setattr(sqlite, "_WORD_NAMES", frozenset(name.replace(now, after) for name in sqlite._WORD_NAMES))
            drops = (stmt.replace(now, after) for stmt in sqlite._WORD_DROPS)
            patch.setattr(sqlite, "_WORD_DROPS", tuple(dict.fromkeys([*sqlite._WORD_DROPS, *drops])))
            await super().initialize()


def test_a_newer_release_removes_an_older_index_only_when_it_builds_its_own(tmp_path, monkeypatch):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    load(g)
    before = answers(g)
    run(g.close())
    built, ensure = [], SQLiteStore._ensure_schema

    def spy(store):
        had = store._schema_names()
        names = ensure(store)
        built.append(sorted(n for n in names - had if re.fullmatch(r"passage_words_v\d", n)))
        return names

    monkeypatch.setattr(SQLiteStore, "_ensure_schema", spy)
    seen = []
    for release in (NewerStore, SQLiteStore, NewerStore, SQLiteStore, NewerStore):
        store = release(str(path))
        run(store.initialize())
        run(store.close())
        seen.append(sorted(index_versions(path)))
    assert seen == [[4], [3, 4], [3, 4], [3, 4], [3, 4]]
    assert built == [["passage_words_v4"], ["passage_words_v3"], [], [], []]
    g = open_graph(path)
    assert answers(g) == before
    run(g.close())


def test_a_graph_that_stays_open_reads_in_full_after_a_newer_release_removed_its_index(tmp_path):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    load(g)
    before = answers(g)
    newer = NewerStore(str(path))
    run(newer.initialize())
    run(newer.close())
    assert index_versions(path).keys() == {4}
    assert answers(g) == before
    run(g.insert.text("the quokka policy", source_id="late"))
    assert [h.passage.text for h in run(g.search("quokka", kinds=["passage"])).hits] == ["the quokka policy"]
    run(g.sources.erase("late"))
    assert run(g.search("quokka", kinds=["passage"])).hits == []
    run(g.close())
    g = open_graph(path)
    assert_same_as_scan(g)
    run(g.close())
    assert index_versions(path).keys() == {3, 4}


class Counts:
    async def embed(self, texts):
        return [[t.lower().count("invoice"), t.lower().count("retry"), 1.0] for t in texts]


@pytest.mark.parametrize("ask", ["search", "retrieve", "retrieve by meaning"])
def test_an_index_removed_in_the_middle_of_a_question_does_not_change_the_answer(tmp_path, ask):
    path = tmp_path / "g.sqlite"
    g = SelfGraph(store=SQLiteStore(str(path)), namespace="words", embedder=Counts())
    load(g)

    def answer():
        if ask == "search":
            return run(g.search("invoice retry policy", kinds=["passage"], k=50, explain=True)).model_dump()
        rerank = "embeddings" if "meaning" in ask else "off"
        return run(g.retrieve("Who owns the invoice retry of Acme?", rerank=rerank)).model_dump()

    before, read, removed = answer(), g.store.passage_index, []

    async def removed_after(ns, words):
        index = await read(ns, words)
        if index is not None:
            newer = NewerStore(str(path))
            await newer.initialize()
            await newer.close()
            removed.append(index_versions(path).keys() == {4})
        return index

    g.store.passage_index = removed_after
    assert answer() == before
    assert removed == [True]
    run(g.close())


def test_an_index_removed_after_the_question_was_embedded_does_not_change_the_answer(tmp_path, monkeypatch):
    monkeypatch.setattr(retrieval, "_PASSAGE_POOL", 6)
    path = tmp_path / "g.sqlite"
    counts = Counts()
    g = SelfGraph(store=SQLiteStore(str(path)), namespace="words", embedder=counts)
    load(g)

    def answer():
        return run(g.retrieve("Who owns the invoice retry of Acme?", rerank="embeddings")).model_dump()

    before, embed, removed = answer(), counts.embed, []

    async def removed_first(texts):
        if not removed:
            newer = NewerStore(str(path))
            await newer.initialize()
            await newer.close()
            removed.append(index_versions(path).keys() == {4})
        return await embed(texts)

    counts.embed = removed_first
    assert answer() == before
    assert removed == [True] and not g.store._worded
    run(g.close())


def test_a_number_that_another_process_freed_never_finds_another_word_or_passage(tmp_path):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    run(g.insert.text("the policy is kept", source_id="kept"))
    snapshot(g)
    run(g.insert.text("invoice", source_id="last"))
    rows, held = run(g.store.passage_index("words", ["invoice"]))
    (old,) = {row.no for row in rows.values()} - {min(rows)}
    numbers, new = g.store._word_numbers, []

    def replaced_after(words):
        found = numbers(words)
        conn = sqlite3.connect(path)
        with conn:
            conn.execute("DELETE FROM nodes WHERE label = 'Chunk' AND id = ?", (rows[old].id,))
            word = conn.execute("INSERT INTO passage_vocabulary_v3(word) VALUES (77)").lastrowid
            new.append(
                conn.execute(
                    "INSERT INTO passage_chunks_v3(ns, id, version, identity, quoted, body, length) "
                    "SELECT ns, 'quokka', version, identity, quoted, body, length FROM passage_chunks_v3"
                ).lastrowid
            )
            conn.execute("INSERT INTO passage_words_v3 VALUES (0, ?, ?, 1, 0)", (word, new[0]))
            conn.execute("INSERT INTO passage_orders_v3 VALUES (?, ?, ?)", (new[0], str(word), b"\0\0"))
        conn.close()
        return found

    g.store._word_numbers = replaced_after
    (found,) = run(g.store.passage_holders("words", [["invoice"]], 10))
    del g.store._word_numbers
    assert new[0] > old and new[0] not in found
    assert run(g.store.passage_orders([old])) == {}
    run(g.close())


def test_the_word_index_gets_a_new_number_when_the_word_rules_change():
    rules = json.loads((pathlib.Path(__file__).parent / "fixtures" / "word_rules.json").read_text(encoding="utf-8"))
    counted = [
        [length, [list(item) for item in counts.items()], array("I", order).tolist()]
        for length, counts, order, _ in (retrieval.passage_words(*text) for text in rules["texts"])
    ]
    digest = hashlib.sha256(json.dumps(counted, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()
    assert (sqlite._WORD_INDEX, digest) == (rules["index"], rules["digest"]), (
        "the word rules changed, so files hold an index of the old ones: rename its tables to the next _v number in "
        "sqlite.py and sqlite.ts, and set that number and the new digest in tests/fixtures/word_rules.json"
    )


@pytest.mark.parametrize("words", [3, 65_534, 65_535, 65_536, 70_000])
def test_the_stem_order_of_a_passage_with_very_many_words_survives_the_packing(words):
    order = array("I", [0, 0xFFFFFFFF, *range(words)]).tobytes()
    packed = sqlite._narrow(order, words)
    assert len(packed) == (len(order) // 2 if words < 0xFFFF else len(order) + 1)
    assert sqlite._widen(packed) == order


def test_an_erased_passage_leaves_no_word_number_behind(tmp_path):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    run(g.insert.text("the invoice retry policy", source_id="kept"))
    snapshot(g)

    def numbered():
        conn = sqlite3.connect(path)
        rows = conn.execute("SELECT no, word FROM passage_vocabulary_v3 ORDER BY no").fetchall()
        conn.close()
        return rows

    before = numbered()
    for _ in range(2):
        run(g.insert.text("the invoice passphrase is xylophonequartz", source_id="secret"))
        snapshot(g)
        assert len(numbered()) > len(before)
        run(g.sources.erase("secret"))
        assert numbered() == before
    run(g.close())


_OTHER_WRITER = """
import asyncio, sys
from selfgraph import SelfGraph, SQLiteStore


async def main():
    async with SelfGraph(store=SQLiteStore(sys.argv[1]), namespace="words") as g:
        await g.insert.text(sys.argv[2], source_id=sys.argv[3], replace_source=True)
        await g.search("quokka", kinds=["passage"])


asyncio.run(main())
"""


def write_in_a_process(path, text, source):
    subprocess.run([sys.executable, "-c", _OTHER_WRITER, str(path), text, source], check=True, capture_output=True)


def write_in_a_store(path, text, source):
    other = open_graph(path)
    run(other.insert.text(text, source_id=source, replace_source=True))
    run(other.search("quokka", kinds=["passage"]))
    run(other.close())


def write_in_a_thread(path, text, source):
    with ThreadPoolExecutor(1) as pool:
        pool.submit(write_in_a_store, path, text, source).result()


def passage_reads(g):
    execute, read = g.store._execute, []

    def counted(sql, params=()):
        if sql.startswith("SELECT no, id, version"):
            read.append(params[0])
        return execute(sql, params)

    g.store._execute = counted
    return read


@pytest.mark.parametrize("write", [None, write_in_a_store, write_in_a_thread, write_in_a_process])
def test_a_search_reads_the_passages_again_only_after_a_write_and_after_any(tmp_path, write):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    load(g)
    read = passage_reads(g)

    def put(text, source):
        if write is None:
            run(g.insert.text(text, source_id=source, replace_source=True))
        else:
            write(path, text, source)

    def texts(query):
        return {h.passage.text for h in run(g.search(query, kinds=["passage"], k=50)).hits}

    assert texts("quokka") == set()
    for step, text in enumerate(["quokka one", "quokka two", "wombat"]):
        put(text, "changing")
        assert texts("quokka") == ({text} if "quokka" in text else set())
        assert texts("wombat") == ({text} if "wombat" in text else set())
        run(g.retrieve("quokka"))
        assert len(read) == step + 2
    assert_same_as_scan(g)
    run(g.close())


def test_erased_and_retired_passages_are_not_answered_from_the_kept_rows(tmp_path):
    path = tmp_path / "g.sqlite"
    g, other = open_graph(path), open_graph(path)
    load(g)
    for change in (other.sources.retire, other.sources.erase, g.sources.retire, g.sources.erase):
        for source in ("s1", "s2"):
            run(g.insert.text("quokka", source_id=source, replace_source=True))
        assert len(run(g.search("quokka", kinds=["passage"])).hits) == 1
        assert g.store._passages is not None
        for source in ("s1", "s2"):
            run(change(source))
        assert run(g.search("quokka", kinds=["passage"])).hits == []
    assert_same_as_scan(g)
    run(other.close())
    run(g.close())


def test_many_edits_that_leave_high_numbers_keep_the_short_way_to_the_words(tmp_path):
    g = open_graph(tmp_path / "g.sqlite")
    execute, asked = g.store._execute, []

    def spied(sql, params=()):
        assert not ("count(*)" in sql and "FROM passage_chunks_v3" in sql.replace("_v3_dirty", ""))
        if "SELECT chunk, first, n FROM passage_words_v3" in sql:
            asked.append(sql)
        return execute(sql, params)

    g.store._execute = spied
    for i in range(12):
        run(g.insert.text(f"the invoice, edition {i}", source_id="edited"))
        rows, _ = run(g.store.passage_index("words", ["invoice"]))
        if i < 11:
            run(g.sources.erase("edited"))
    assert min(rows) > 2 * len(rows)
    assert len(asked) == 12 and not [sql for sql in asked if "AND +chunk IN" in sql]
    for i in range(3):
        run(SelfGraph(g.store, namespace="other").insert.text(f"an invoice {i}", source_id=f"other{i}"))
    assert len(run(g.store.passage_index("other", ["invoice"]))[0]) == 3
    assert len(run(g.store.passage_index("words", ["invoice"]))[0]) == 1
    assert "AND +chunk IN" in asked[-1]
    run(g.close())


def test_passages_read_in_a_transaction_that_rolls_back_are_not_kept(tmp_path):
    g = open_graph(tmp_path / "g.sqlite")
    load(g)

    async def main():
        with pytest.raises(RuntimeError):
            async with g.store.transaction():
                await g.insert.text("quokka", source_id="undone")
                assert len((await g.search("quokka", kinds=["passage"])).hits) == 1
                raise RuntimeError
        assert (await g.search("quokka", kinds=["passage"])).hits == []

    before = snapshot(g)
    assert g.store._passages is not None
    run(main())
    assert snapshot(g) == before
    run(g.close())


def test_the_kept_passages_belong_to_one_namespace_and_are_bounded(tmp_path, monkeypatch):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    load(g)
    other = SelfGraph(store=g.store, namespace="other")
    run(other.insert.text("the invoice of another namespace", source_id="o"))
    for _ in range(2):
        assert len(run(g.search("invoice", kinds=["passage"], k=50)).hits) > 1
        assert len(run(other.search("invoice", kinds=["passage"], k=50)).hits) == 1
        assert len(g.store._passages[1]) == 1
    rows = len(snapshot(g))
    for most in (rows, rows - 1):
        monkeypatch.setattr(sqlite, "_PASSAGE_CACHE", most)
        run(other.search("invoice", kinds=["passage"]))
        assert_same_as_scan(g)
        assert (g.store._passages is not None) == (most == rows)
    run(g.close())


def test_the_rows_and_the_words_of_one_read_come_from_the_same_state_of_the_file(tmp_path):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    run(g.insert.text("quokka", source_id="s1"))
    snapshot(g)
    numbers = g.store._word_numbers

    def erased_meanwhile(words):
        conn = sqlite3.connect(path)
        with conn:
            conn.execute("DELETE FROM nodes WHERE label = 'Chunk'")
        conn.close()
        return numbers(words)

    g.store._word_numbers = erased_meanwhile
    rows, held = run(g.store.passage_index("words", ["quokka"]))
    assert len(rows) == len(held["quokka"]) == 1
    del g.store._word_numbers
    assert run(g.store.passage_index("words", ["quokka"])) == ({}, {})
    run(g.close())


class Passages:
    def __init__(self, texts):
        self.rows, self.held, self.orders = retrieval.PassageRows(), {}, {}
        for no, (section, text) in enumerate(texts):
            length, counts, order, digests = retrieval.passage_words(section, text)
            self.rows[no] = retrieval.PassageRow(no, f"c{(no * 7919) % 10007:05}", "v", *digests, length)
            self.orders[no] = order
            for first, (word, n) in enumerate(counts.items()):
                self.held.setdefault(word, {})[no] = first, n

    async def passage_orders(self, chunks):
        return {no: self.orders[no] for no in chunks}

    def best(self, query, k, bound):
        terms = retrieval._stems(retrieval._tokens(query))
        index = self.rows, {word: found for word, found in self.held.items() if word in terms}
        pairs = retrieval._query_pairs(query, terms)
        scores, _, _ = run(
            retrieval._indexed_scores(self, index, terms, pairs, lambda row: row.identity, k=k if bound else None)
        )
        return [(no, scores[no]) for no in retrieval._best_rows(index, scores, k)], len(scores)


@pytest.mark.parametrize("seed", range(12))
def test_dropping_passages_early_never_changes_the_best_ones(seed):
    pick = random.Random(seed)
    words = ["invoice", "retry", "policy", "owner", "mara", "acme", "office", "error", "ledger", "quota", "budget"]
    weights = [2 ** -(i / 2) for i in range(len(words))]
    texts = []
    for _ in range(400):
        text = " ".join(pick.choices([*words, "filler", "padding"], [*weights, 3, 3], k=pick.randint(2, 40)))
        texts += [(pick.choice(["", "invoice", "Retry policy"]), text) for _ in range(pick.choice([1, 1, 1, 2, 4]))]
    pick.shuffle(texts)
    passages = Passages(texts)
    scored = every = 0
    for _ in range(25):
        query = " ".join(pick.choices(words, k=pick.randint(1, 5)))
        for k in (1, 3, 10, 40, 5000):
            full, count = passages.best(query, k, False)
            kept, fewer = passages.best(query, k, True)
            assert kept == full
            scored, every = scored + (fewer if k < 40 else 0), every + (count if k < 40 else 0)
    assert scored < every / 2


def in_full(monkeypatch, ask):
    quick, scored, real = ask(), [], retrieval._contenders

    def all_of(index, *rest):
        every = dict.fromkeys(no for found in index[1].values() for no in found)
        scored.append((len(list(real(index, *rest))), len(every)))
        return every

    monkeypatch.setattr(retrieval, "_contenders", all_of)
    full = ask()
    monkeypatch.setattr(retrieval, "_contenders", real)
    return quick, full, scored


def answers_to(g, queries):
    async def rest_too(found, more):
        ranked.append([*found, *await more()])
        return {cid: cid for copies in found for cid, _ in copies[:1]}

    out = []
    for query in queries:
        ranked = []
        hits = [(h.id, h.score, h.matched) for h in run(g.search(query, kinds=["passage"], k=12)).hits]
        tokens = retrieval._tokens(retrieval._code_words(query))
        run(retrieval._choose_passages(g, "words", query, tokens, None, {}, None, {}, rest_too))
        records = run(g.retrieve(query, budget_tokens=4000)).context_records
        out.append((hits, ranked, [(r.id, r.text) for r in records]))
    return out


@pytest.mark.parametrize("indexed", [True, False])
def test_a_text_under_many_sections_ranks_as_in_full_scoring(tmp_path, monkeypatch, indexed):
    g = open_graph(tmp_path / "g.sqlite")
    pick = random.Random(11)
    heads = ["Invoice retry", "Owner", "Office policy", "Acme", "Mara Lind", "Invoice", "Error"]
    texts = [" ".join(pick.choices([*QUERIES[0].split(), "Mara Lind", "note", "plan"], k=9)) + "." for _ in range(90)]

    def put(source, head, body):
        text = f"# {head}\n\n{'x y z ' * 40}\n\n## Notes\n\n{body}"
        run(g.insert.text(text, source_id=source, chunking="markdown", chunk_size=130, chunk_overlap=0))

    for i in range(150):
        put(f"s{i}", pick.choice(heads), texts[i % 7] if i % 3 == 0 else f"{texts[pick.randrange(90)]} Number{i}.")
    run(g.insert.text("invoice retry policy retry invoice, says Quinn Vale.", source_id="best"))
    weak = f"Quinn Vale {'wrote a long plan about the summer party ' * 9}"
    for i, head in enumerate(["Party", "Games", "Policy", "Food", "Invoice policy", "Music"]):
        put(f"weak{i}", head, weak)
    if not indexed:
        g.store.passage_index = None
    queries = ["invoice retry policy", "retry", "who is Mara Lind, owner of the policy?", "invoice"]
    quick, full, scored = in_full(monkeypatch, lambda: answers_to(g, queries))
    assert quick == full
    assert any(len(copies) > 3 for _, (ranked,), _ in quick for copies in ranked)
    assert sum(few for few, _ in scored) < sum(every for _, every in scored)
    run(g.close())


class Counted:
    """A group of chunks or the chunks of a word that counts how many of them are looked at, one by one or in a loop."""

    looked = 0

    def __init__(self, held):
        self.held = held

    def __iter__(self):
        for item in self.held:
            Counted.looked += 1
            yield item

    def __len__(self):
        return len(self.held)

    def __getitem__(self, key):
        Counted.looked += 1
        return self.held[key]

    def __contains__(self, key):
        Counted.looked += 1
        return key in self.held


@pytest.mark.parametrize("others", [0, 60])
def test_a_text_repeated_under_many_sections_is_looked_at_once_and_not_once_per_section(tmp_path, monkeypatch, others):
    monkeypatch.setattr(Counted, "looked", 0)
    measure = retrieval._corpus

    def counted(rows, same):
        corpus = measure(rows, same)
        groups = {id(group): Counted(group) for group in corpus.twins.values() if not isinstance(group, Counted)}
        if groups:
            corpus = corpus._replace(twins={no: groups[id(group)] for no, group in corpus.twins.items()})
            rows.corpus = corpus
        return corpus

    monkeypatch.setattr(retrieval, "_corpus", counted)
    line = (
        "The heater in the office on the second floor of the building is broken again, and it will stay cold until "
        "the landlord sends a person who can repair the old boiler in the cellar before winter."
    )
    looked = []
    for sections in (100, 400):
        g = open_graph(tmp_path / f"{sections}.sqlite")
        text = "\n\n".join(f"# Page{i}\n\n{line}" for i in range(sections))
        run(g.insert.text(text, source_id="big", chunking="markdown", chunk_size=40, chunk_overlap=0))
        for i in range(others):
            run(g.insert.text(f"Person {i} repairs an old boiler in cellar {i}.", source_id=f"o{i}"))
        Counted.looked = 0
        assert run(g.retrieve("who repairs the old boiler in the cellar")).context_records
        assert run(g.search("who repairs the old boiler", kinds=["passage"])).hits
        looked.append(Counted.looked)
        run(g.close())
    assert 400 <= looked[1] <= 12 * 400
    assert looked[1] <= 6 * looked[0]


def test_a_lone_character_ranks_as_in_full_scoring_and_never_reads_the_index(tmp_path, monkeypatch):
    g = open_graph(tmp_path / "g.sqlite")
    pick = random.Random(4)
    words = ["税", "税金", "消費税", "所得", "申告", "会議", "東京都", "猫", "invoice", "を払う", "の"]
    for i in range(130):
        text = "".join(pick.choice(words) + pick.choice(["", "", "。", " "]) for _ in range(pick.randint(3, 25)))
        run(g.insert.text(f"{text} {i % 60}", source_id=f"s{i}"))
    asked, read = [], g.store.passage_index

    async def spy(ns, terms):
        asked.append(terms)
        return await read(ns, terms)

    g.store.passage_index = spy
    queries = ["税", "猫 invoice", "税 申告"]
    quick, full, scored = in_full(monkeypatch, lambda: answers_to(g, queries))
    assert asked == []
    assert quick == full
    assert all(hits for hits, _, _ in quick)
    assert sum(few for few, _ in scored) < sum(every for _, every in scored)
    run(g.search("invoice", kinds=["passage"]))
    assert asked == [["invoice"]]
    run(g.close())


def test_names_are_looked_up_alike_with_and_without_the_kept_rows(tmp_path):
    path = tmp_path / "g.sqlite"
    g = open_graph(path)
    load(g)
    run(SelfGraph(store=g.store, namespace="other").insert.text("Acme and Mara elsewhere", source_id="o"))
    run(g.store.passage_index("other", []))
    names = [["acme"], ["acme", "mara"], ["mara", "zurich", "invoice"], ["acme", "zzz"], ["zzz"]]

    def holders(most=1000):
        return run(g.store.passage_holders("words", names, most))

    def both():
        rows, _ = run(g.store.passage_index("words", []))
        assert g.store._passages is not None
        kept = holders()
        g.store._passages = None
        assert holders() == kept and set.union(*kept) <= rows.keys()
        return kept

    before = both()
    assert [bool(found) for found in before] == [True, True, True, False, False]
    run(g.store.passage_index("words", []))
    other = open_graph(path)
    for i in range(10):
        run(other.sources.retire(f"s{i}"))
    run(other.close())
    after = holders()
    assert after[0] < before[0]
    assert both() == after
    run(g.store.passage_index("words", []))
    assert [len(found) for found in holders(2)] == [min(len(found), 3) for found in after]
    run(g.close())
