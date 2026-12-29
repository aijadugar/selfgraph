import json
import random
import sqlite3
import unicodedata

from answerable_graphs import answer_reports, fill_graph
from helpers import run

from selfgraph import SelfGraph, SQLiteStore


def _graph(rng, path):
    return fill_graph(rng, lambda schema: SelfGraph(store=SQLiteStore(path), namespace="ans", schema=schema))


def test_sqlite_check_answerable_reads_the_index_for_the_full_scan_report(tmp_path):
    for trial in range(10):
        rng = random.Random(trial)
        g = _graph(rng, str(tmp_path / f"{trial}.sqlite"))
        indexed = answer_reports(g, random.Random(trial))
        g.store.answer_candidates = None
        assert indexed == answer_reports(g, random.Random(trial))
        del g.store.answer_candidates
        run(g.close())
        with sqlite3.connect(str(tmp_path / f"{trial}.sqlite")) as conn:
            conn.execute("DROP TABLE entity_terms_v5")
        reopened = SelfGraph(store=SQLiteStore(str(tmp_path / f"{trial}.sqlite")), namespace="ans", schema=g.schema)
        assert answer_reports(reopened, random.Random(trial)) == indexed
        run(reopened.close())


def test_sqlite_check_answerable_reads_only_the_entities_a_term_names():
    store = SQLiteStore(":memory:")
    g = SelfGraph(store=store, namespace="ans")
    people = [{"name": f"Person {i}", "type": "Person"} for i in range(400)]
    knows = [
        {"from_entity": f"person:person-{i}", "type": "KNOWS", "to_entity": "company:acme"} for i in range(0, 400, 9)
    ]
    run(g.insert.facts({"entities": [*people, {"name": "Acme", "type": "Company"}], "relations": knows}))
    fetch = store._fetch
    rows: list[int] = []

    def counted(sql, params=()):
        out = fetch(sql, params)
        rows.append(len(out))
        return out

    store._fetch = counted
    missing = run(g.check_answerable("Where does Zorblax work?"))
    named = run(g.check_answerable("Does Person 9 know Acme?"))
    store._fetch = fetch
    assert sum(rows) < 160
    assert missing.verdict == "not_answerable"
    assert named.verdict == "answerable"
    run(g.close())


def _old_writer(path, name, *, drop=()):
    """Write to the nodes table as an SDK without the answer-key table does: add an entity, rename one, delete one.

    @param path (str): the database file.
    @param name (str): the name of the entity to add.
    @param drop (tuple[str, ...]): answer-key objects to drop first, as a file from before the triggers lacks them.
    @return (None): nothing.
    """
    with sqlite3.connect(path) as conn:
        for obj in drop:
            conn.execute(f"DROP {'TABLE' if obj.endswith('dirty') else 'TRIGGER'} IF EXISTS {obj}")
        ids = [r[0] for r in conn.execute("SELECT id FROM nodes WHERE label = 'Entity' ORDER BY id")]
        doc = json.loads(conn.execute("SELECT doc FROM nodes WHERE id = ?", (ids[0],)).fetchone()[0])
        new = {**doc, "id": f"person:{name.lower()}", "type": "Person", "name": name, "aliases": [f"{name} Jr"]}
        conn.execute(
            "INSERT INTO nodes(ns, id, label, doc) VALUES (?, ?, 'Entity', ?) "
            "ON CONFLICT(ns, id) DO UPDATE SET label = excluded.label, doc = excluded.doc",
            ("ans", new["id"], json.dumps(new)),
        )
        old = json.loads(conn.execute("SELECT doc FROM nodes WHERE id = ?", (ids[1],)).fetchone()[0])
        conn.execute("UPDATE nodes SET doc = ? WHERE id = ?", (json.dumps({**old, "name": f"{name}son"}), ids[1]))
        conn.execute("DELETE FROM nodes WHERE id = ?", (ids[0],))


def _same_as_full_scan(path, **opts):
    g = SelfGraph(store=SQLiteStore(path, **opts), namespace="ans")
    questions = [f"Who is {n}?" for n in ("Zorblax", "Zorblax Jr", "Zorblaxson", "Plimby", "Plimbyson", "Acme", "Bob")]
    indexed = [run(g.check_answerable(q)).model_dump() for q in questions]
    g.store.answer_candidates = None
    assert indexed == [run(g.check_answerable(q)).model_dump() for q in questions]
    run(g.close())
    return [r["verdict"] for r in indexed]


def test_sqlite_check_answerable_sees_entities_an_older_sdk_wrote(tmp_path):
    path = str(tmp_path / "old.sqlite")
    g = SelfGraph(store=SQLiteStore(path), namespace="ans")
    people = [{"name": n, "type": "Person"} for n in ("Ann", "Bob", "Cy", "Di")]
    run(g.insert.facts({"entities": [{"name": "Acme", "type": "Company"}, *people]}))
    run(g.check_answerable("Where is Acme?"))
    _old_writer(path, "Zorblax")
    run(g.close())
    assert _same_as_full_scan(path, read_only=True)[:3] == ["answerable"] * 3
    assert _same_as_full_scan(path)[:3] == ["answerable"] * 3
    with sqlite3.connect(path) as conn:
        assert conn.execute("SELECT count(*) FROM entity_terms_v5_dirty").fetchone() == (0,)
        assert conn.execute("SELECT count(*) FROM entity_terms_v5 WHERE id = 'person:zorblax'").fetchone()[0] > 0
    _old_writer(
        path,
        "Plimby",
        drop=("entity_terms_v5_insert", "entity_terms_v5_update", "entity_terms_v5_delete", "entity_terms_v5_dirty"),
    )
    assert _same_as_full_scan(path)[3:] == ["answerable", "answerable", "not_answerable", "not_answerable"]


_UNSPACED_CASES = [
    (["张三", "东京大学"], "张三在东京大学工作吗", ["张三", "东京大学", "工作"]),
    (["山田", "東京"], "山田先生は東京タワーにいますか", ["山田", "先生", "東京", "タワー"]),
    (["สมชาย", "กรุงเทพ"], "สมชายทำงานที่กรุงเทพไหม", ["สมชาย", "ทำงานที่", "กรุงเทพ"]),
]


def _unspaced_reports(path):
    g = SelfGraph(store=SQLiteStore(path), namespace="ans")
    reports = []
    for names, question, _ in _UNSPACED_CASES:
        run(g.insert.facts({"entities": [{"name": n, "type": "Person"} for n in names]}))
        indexed = run(g.check_answerable(question)).model_dump()
        g.store.answer_candidates = None
        assert indexed == run(g.check_answerable(question)).model_dump()
        del g.store.answer_candidates
        reports.append(indexed)
    run(g.close())
    return reports


def test_sqlite_check_answerable_splits_unspaced_questions_at_names_like_a_full_scan(tmp_path):
    path = str(tmp_path / "unspaced.sqlite")
    for report, (_, _, terms) in zip(_unspaced_reports(path), _UNSPACED_CASES, strict=True):
        assert [t["term"] for t in report["terms"]] == [unicodedata.normalize("NFKC", t) for t in terms]
        assert report["verdict"] == "partial"
    with sqlite3.connect(path) as conn:
        conn.execute("DELETE FROM entity_terms_v5 WHERE key LIKE 'head:%'")
        conn.execute("ALTER TABLE entity_terms_v5 RENAME TO entity_terms")
        conn.execute("ALTER TABLE entity_terms_v5_dirty RENAME TO entity_terms_dirty")
    assert [[t["term"] for t in r["terms"]] for r in _unspaced_reports(path)] == [
        [unicodedata.normalize("NFKC", t) for t in c[2]] for c in _UNSPACED_CASES
    ]
    with sqlite3.connect(path) as conn:
        names = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE name LIKE 'entity_terms%'")}
    assert names == {f"entity_terms_v5{part}" for part in ("", "_id", "_dirty", "_insert", "_update", "_delete")}


def test_sqlite_upgrade_rebuilds_answer_keys_written_with_the_old_stems(tmp_path):
    path = str(tmp_path / "upgrade.sqlite")
    g = SelfGraph(store=SQLiteStore(path), namespace="ans")
    run(g.insert.facts({"entities": [{"name": "Virus", "type": "Pathogen"}]}))
    run(g.close())
    with sqlite3.connect(path) as conn:
        conn.execute("UPDATE entity_terms_v5 SET key = REPLACE(key, 'virus', 'viru')")
        conn.execute("ALTER TABLE entity_terms_v5 RENAME TO entity_terms_v2")
    g = SelfGraph(store=SQLiteStore(path), namespace="ans")
    report = run(g.check_answerable("Which viruses are known?")).model_dump()
    run(g.close())
    assert report["verdict"] == "partial"
    assert [t["term"] for t in report["terms"]] == ["viruses", "known"]


def test_sqlite_upgrade_rebuilds_answer_keys_written_before_irregular_plurals(tmp_path):
    path = str(tmp_path / "plurals.sqlite")
    g = SelfGraph(store=SQLiteStore(path), namespace="ans")
    run(g.insert.facts({"entities": [{"name": n, "type": "Program"} for n in ("Childrens Fund", "Fraud Matrices")]}))
    asked = ["Childrens Fund", "Children Fund", "child fund", "Fraud Matrices", "fraud matrix"]
    assert run(g.check_answerable("x", terms=asked)).missing == []
    run(g.close())
    with sqlite3.connect(path) as conn:
        conn.execute("UPDATE entity_terms_v5 SET key = REPLACE(key, 'word:child', 'word:children')")
        conn.execute("UPDATE entity_terms_v5 SET key = REPLACE(key, 'word:matrix', 'word:matrice')")
        conn.execute("ALTER TABLE entity_terms_v5 RENAME TO entity_terms_v4")
    g = SelfGraph(store=SQLiteStore(path), namespace="ans")
    assert run(g.check_answerable("x", terms=asked)).missing == []
    run(g.close())
    with sqlite3.connect(path) as conn:
        old = conn.execute("SELECT count(*) FROM sqlite_master WHERE name LIKE 'entity_terms_v4%'").fetchone()
    assert old == (0,)


def test_sqlite_search_retrieve_and_answerable_fold_full_width_letters_like_ids(tmp_path):
    path = str(tmp_path / "wide.sqlite")
    g = SelfGraph(store=SQLiteStore(path), namespace="ans")
    entities = [
        {"name": "Ｈｙｄｒａ Ｌａｂｓ", "type": "Company"},
        {"name": "Orbit Works", "type": "Company"},
        {"name": "Ann", "type": "Person"},
    ]
    works = {"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": {"name": "Hydra Labs", "type": "Company"}}
    run(g.insert.facts({"entities": entities, "relations": [works]}))
    for query, eid in (
        ("Hydra Labs", "company:hydra-labs"),
        ("hydra", "company:hydra-labs"),
        ("Ｏｒｂｉｔ", "company:orbit-works"),
    ):
        assert [h.id for h in run(g.search(query)).hits] == [eid]
        assert eid in [s.id for s in run(g.retrieve(f"who works at {query}")).seeds]
        assert run(g.check_answerable(f"who works at {query}", terms=[query])).verdict == "answerable"
    run(g.close())
    with sqlite3.connect(path) as conn:
        conn.execute(
            "UPDATE entity_terms_v5 SET key = REPLACE(REPLACE(key, 'hydra', 'ｈｙｄｒａ'), 'labs', 'ｌａｂｓ')"
        )
        conn.execute("ALTER TABLE entity_terms_v5 RENAME TO entity_terms_v3")
    g = SelfGraph(store=SQLiteStore(path), namespace="ans")
    report = run(g.check_answerable("who works at Hydra Labs", terms=["Hydra Labs"]))
    run(g.close())
    assert report.verdict == "answerable"
