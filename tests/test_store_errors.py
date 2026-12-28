import json
import sqlite3
from datetime import datetime, timezone

import pytest
from helpers import HYDRADB, KUZU, EmbeddedStore, fresh_graph, run

from selfgraph import SelfGraph, SQLiteStore, StoreError, ValidationError
from selfgraph._serde import _stored_json, decode_entity
from selfgraph.runtime import checked_cypher


def _stored(g, label, id):
    return run(g.store.get_node(g.namespace, label, id))


def _document(g, label, id):
    return {key: value for key, value in (_stored(g, label, id) or {}).items() if not key.startswith("_")}


def _corrupt(g, label, id, key, text):
    props = _stored(g, label, id)
    assert props is not None
    if not HYDRADB:
        run(g.store.upsert_node(g.namespace, label, id, {**props, key: text}))
        return
    query = f"MATCH (n:{label}) WHERE n.ns = $ns AND n.sid = $id SET n.doc = $doc RETURN count(n) AS c"
    params = {"ns": g.namespace, "id": id, "doc": json.dumps({**props, key: text})}
    assert run(g.run_cypher(query, params)).rows == [{"c": 1}]


def _assert_coded(raised, field, id, g):
    assert raised.value.code == "invalid_stored_data"
    assert raised.value.field == field
    assert field in str(raised.value)
    assert id in str(raised.value)
    assert g.namespace in str(raised.value)


@pytest.mark.skipif(not KUZU, reason="stored JSON documents use Kuzu's generic tables")
@pytest.mark.parametrize("doc", ["x", "{}", "[]", "null", "missing_fields", "{", "numeric_type"])
@pytest.mark.parametrize("edge", [False, True])
def test_malformed_stored_document_is_coded(doc, edge):
    g = fresh_graph("bad-doc")
    run(g.entities.create("Ada", "Person"))
    run(g.entities.create("Bo", "Person"))
    rel = run(g.relations.create("person:ada", "KNOWS", "person:bo"))
    if edge:
        query = "MATCH ()-[r:R]->() WHERE r.ns = $ns AND r.sid = $id SET r.doc = $doc"
        id = rel.id
        reads = [lambda: g.relations.get(id), lambda: g.relations.list(), lambda: g.relations.versions(id)]
    else:
        query = "MATCH (n:N) WHERE n.ns = $ns AND n.id = $id SET n.doc = $doc"
        id = "person:ada"
        reads = [lambda: g.entities.get(id), lambda: g.entities.list()]
    if doc == "missing_fields":
        doc = json.dumps({"id": id, "ns": g.namespace})
    elif doc == "numeric_type":
        doc = json.dumps({"id": id, "ns": g.namespace, "type": 123, "name": "Ada"})
    run(g.run_cypher(query, {"ns": g.namespace, "id": id, "doc": doc}))
    for read in reads:
        with pytest.raises(StoreError) as raised:
            run(read())
        assert raised.value.code == "invalid_stored_data"
        assert raised.value.field == "doc"
        assert id in str(raised.value)
        assert g.namespace in str(raised.value)
    assert run(checked_cypher(g, "MATCH (n:N) WHERE false RETURN n", None)).warnings == []


@pytest.mark.skipif(not KUZU, reason="read-only Kuzu stores use Kuzu's generic tables")
def test_read_only_kuzu_entities_matching_keeps_stale_key_rows(tmp_path):
    path = str(tmp_path / "graph.kuzu")
    g = SelfGraph(store=EmbeddedStore(path), namespace="sq")
    run(g.entities.create("Ann", "Person"))
    run(g.run_cypher("MATCH (n:N) WHERE n.ns = $ns AND n.id = $id DELETE n", {"ns": "sq", "id": "person:ann"}))
    run(g.close())
    store = EmbeddedStore(path, read_only=True)
    run(store.initialize())
    assert run(store.entities_matching("sq", ["form:ann"])) == []
    assert run(store._run("MATCH (k:K) RETURN count(*) AS n")).rows[0]["n"] >= 1
    ro = SelfGraph(store=store, namespace="sq")
    with pytest.raises(StoreError) as raised:
        run(checked_cypher(ro, "MATCH (p:Persn {name: 'ann'}) RETURN p", None))
    assert "Persn" in str(raised.value) and "refuses writes" not in str(raised.value)
    run(store.close())


def test_sqlite_notes_name_lookup_codes_a_malformed_doc(tmp_path):
    path = str(tmp_path / "graph.sqlite")
    g = SelfGraph(store=SQLiteStore(path), namespace="sq")
    run(g.initialize())
    run(g.entities.create("Ada", "Person"))
    raw = sqlite3.connect(path)
    raw.execute("DROP INDEX IF EXISTS nodes_source_id")
    raw.execute("DROP INDEX IF EXISTS nodes_target_id")
    raw.execute("UPDATE nodes SET doc = '{' WHERE id = 'person:ada'")
    raw.commit()
    raw.close()
    with pytest.raises(StoreError) as raised:
        run(checked_cypher(g, "MATCH (p:Persn {name: 'ann'}) RETURN p", None))
    assert raised.value.code == "invalid_stored_data" and raised.value.field == "doc"
    run(g.close())


@pytest.mark.skipif(not (KUZU or HYDRADB), reason="regression backends")
def test_certification_surrogate_is_coded_and_does_not_write():
    g = fresh_graph("surrogate")
    run(g.entities.create("Ada", "Person"))
    run(g.entities.create("Bo", "Person"))
    rel = run(g.relations.create("person:ada", "KNOWS", "person:bo"))
    with pytest.raises(ValidationError) as raised:
        run(g.relations.certify(rel.id, by="a\ud83dlonely"))
    assert raised.value.code == "invalid_argument"
    assert raised.value.field == "by"
    assert str(raised.value) == "by cannot contain unpaired surrogate characters"
    assert run(g.relations.get(rel.id)).certified_by is None
    assert run(g.relations.certify(rel.id, by="Ada 😀")).certified_by == "Ada 😀"


@pytest.mark.parametrize("text", ['{"title": "v4"', "[]", "5"])
def test_malformed_properties_json_is_coded_on_read_and_write_and_keeps_the_document(text):
    g = fresh_graph("bad-properties")
    run(g.entities.create("Ada", "Person"))
    run(g.entities.update("person:ada", properties={"title": "v2"}))
    _corrupt(g, "Entity", "person:ada", "properties_json", text)
    corrupt = _document(g, "Entity", "person:ada")
    with pytest.raises(StoreError) as raised:
        run(g.entities.get("person:ada"))
    _assert_coded(raised, "properties_json", "person:ada", g)
    with pytest.raises(StoreError) as raised:
        run(g.entities.update("person:ada", properties={"title": "v4"}))
    _assert_coded(raised, "properties_json", "person:ada", g)
    assert _document(g, "Entity", "person:ada") == corrupt


def test_malformed_history_json_fails_the_next_write_before_it_erases_the_history():
    g = fresh_graph("bad-history")
    run(g.entities.create("Ada", "Person"))
    run(g.entities.update("person:ada", properties={"title": "v1"}))
    run(g.entities.update("person:ada", properties={"title": "v2"}))
    _corrupt(g, "Entity", "person:ada", "history_json", '[{"properties": {"title": "v1"}, "until": ')
    corrupt = _document(g, "Entity", "person:ada")
    facts = {"entities": [{"id": "person:ada", "type": "Person", "name": "Ada", "properties": {"title": "v3"}}]}
    with pytest.raises(StoreError) as raised:
        run(g.insert.facts(facts))
    _assert_coded(raised, "history_json", "person:ada", g)
    assert _document(g, "Entity", "person:ada") == corrupt


def test_malformed_history_json_is_coded_on_an_as_of_read():
    g = fresh_graph("bad-history-read")
    run(g.entities.create("Ada", "Person"))
    run(g.entities.update("person:ada", properties={"title": "v1"}))
    _corrupt(g, "Entity", "person:ada", "history_json", "{")
    with pytest.raises(StoreError) as raised:
        run(g.retrieve("Ada", as_of=datetime.now(timezone.utc)))
    _assert_coded(raised, "history_json", "person:ada", g)


def test_malformed_merge_absorbed_json_is_coded_and_unmerge_keeps_the_document():
    g = fresh_graph("bad-merge")
    ada = run(g.entities.create("Ada", "Person"))
    lovelace = run(g.entities.create("Ada Lovelace", "Person"))
    merge = run(g.entities.merge(ada.id, lovelace.id)).merges[0]
    _corrupt(g, "EntityMerge", merge.id, "absorbed_json", "{oops")
    corrupt = _document(g, "EntityMerge", merge.id)
    with pytest.raises(StoreError) as raised:
        run(g.entities.unmerge(merge.id))
    _assert_coded(raised, "absorbed_json", merge.id, g)
    assert _document(g, "EntityMerge", merge.id) == corrupt


def test_array_valued_merge_rewrite_is_coded_and_unmerge_keeps_the_graph():
    g = fresh_graph("bad-merge-rewrite")
    ada = run(g.entities.create("Ada", "Person"))
    lovelace = run(g.entities.create("Ada Lovelace", "Person"))
    bob = run(g.entities.create("Bob", "Person"))
    run(g.relations.create(lovelace.id, "KNOWS", bob.id))
    merge = run(g.entities.merge(ada.id, lovelace.id)).merges[0]
    [entry] = run(
        g.store.match_nodes(g.namespace, "EntityMergeEntry", equals={"merge_id": merge.id, "kind": "rewrite"})
    )
    _corrupt(g, "EntityMergeEntry", entry["id"], "value_json", "[]")
    before_merge = _document(g, "EntityMerge", merge.id)
    before_entry = _document(g, "EntityMergeEntry", entry["id"])
    before_entities = run(g.entities.list(limit=100)).items
    before_relations = run(g.relations.list(include_invalidated=True, limit=100)).items
    with pytest.raises(StoreError) as raised:
        run(g.entities.unmerge(merge.id))
    _assert_coded(raised, "value_json", entry["id"], g)
    assert _document(g, "EntityMerge", merge.id) == before_merge
    assert _document(g, "EntityMergeEntry", entry["id"]) == before_entry
    assert run(g.entities.list(limit=100)).items == before_entities
    assert run(g.relations.list(include_invalidated=True, limit=100)).items == before_relations


def test_malformed_source_replacements_json_is_coded():
    g = fresh_graph("bad-replacements")
    inserted = run(g.insert.text("Ada met Bob.", source_id="s1"))
    assert inserted.source_version is not None
    _corrupt(g, "SourceVersion", inserted.source_version, "replacements_json", "[")
    corrupt = _document(g, "SourceVersion", inserted.source_version)
    with pytest.raises(StoreError) as raised:
        run(g.retrieve("Ada", as_of=datetime.now(timezone.utc)))
    _assert_coded(raised, "replacements_json", inserted.source_version, g)
    assert _document(g, "SourceVersion", inserted.source_version) == corrupt


def test_corrupt_source_removal_does_not_retire_facts_or_versions():
    g = fresh_graph("bad-source-removal")
    facts = {
        "entities": [
            {"type": "Person", "name": "Ada"},
            {"type": "Person", "name": "Bob"},
            {"type": "Tool", "name": "Kuzu"},
            {"type": "Practice", "name": "Mocks"},
        ],
        "relations": [{"from_entity": "person:ada", "type": "KNOWS", "to_entity": "person:bob"}],
        "preferences": [
            {
                "subject_entity": "person:ada",
                "key": "practice",
                "value_entity": "practice:mocks",
                "stance": "disinterest",
            }
        ],
        "decisions": [{"title": "Use Kuzu", "outcome_entity": "tool:kuzu", "status": "active"}],
    }
    inserted = run(g.insert.text("Ada knows Bob, avoids mocks, and chooses Kuzu.", source_id="s1", facts=facts))
    assert inserted.source_version is not None
    _corrupt(g, "SourceVersion", inserted.source_version, "replacements_json", "[")
    source_before = _document(g, "SourceVersion", inserted.source_version)
    relations_before = {r.id: run(g.relations.versions(r.id)) for r in inserted.relations}
    preferences_before = {p.id: run(g.preferences.versions(p.id)) for p in inserted.preferences}
    decisions_before = {d.id: run(g.decisions.get(d.id)) for d in inserted.decisions}

    with pytest.raises(StoreError) as raised:
        run(g.insert.sync({"s1": ""}))

    _assert_coded(raised, "replacements_json", inserted.source_version, g)
    assert _document(g, "SourceVersion", inserted.source_version) == source_before
    assert {r.id: run(g.relations.versions(r.id)) for r in inserted.relations} == relations_before
    assert {p.id: run(g.preferences.versions(p.id)) for p in inserted.preferences} == preferences_before
    assert {d.id: run(g.decisions.get(d.id)) for d in inserted.decisions} == decisions_before


@pytest.mark.parametrize("text", ["[NaN]", "[Infinity]", "[-Infinity]"])
def test_nonstandard_json_constants_are_coded_as_malformed_stored_data(text):
    with pytest.raises(StoreError) as raised:
        _stored_json({"id": "person:ada", "ns": "nonstandard", "history_json": text}, "history_json", [], list)
    assert raised.value.code == "invalid_stored_data"
    assert raised.value.field == "history_json"
    assert "person:ada" in str(raised.value)
    assert "nonstandard" in str(raised.value)


def test_absent_json_fields_still_take_their_defaults():
    assert _stored_json({"id": "person:ada", "ns": "absent"}, "properties_json", {}, dict) == {}
    assert _stored_json({"id": "person:ada", "ns": "absent"}, "history_json", [], list) == []
    entity = decode_entity(
        {
            "id": "person:ada",
            "ns": "absent",
            "type": "Person",
            "name": "Ada",
            "created_at": "2024-01-01T00:00:00+00:00",
            "updated_at": "2024-01-01T00:00:00+00:00",
        }
    )
    assert (entity.external_ids, entity.properties) == ({}, {})


@pytest.mark.skipif(not HYDRADB, reason="HydraDB size guard")
def test_hydradb_size_guard_surrogate_is_coded():
    g = fresh_graph("bad-size")
    with pytest.raises(StoreError) as raised:
        run(g.store.upsert_node(g.namespace, "Entity", "person:ada", {"id": "person:ada", "name": "a\ud83dlonely"}))
    assert raised.value.code == "invalid_argument"
    assert raised.value.field == "name"
    assert str(raised.value) == "HydraDB write field 'name' cannot contain unpaired surrogate characters"
