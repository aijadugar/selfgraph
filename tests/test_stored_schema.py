import json
import logging

import pytest
from helpers import kuzu_main, make_store, new_graph, run, unique_ns

from selfgraph import Schema, SelfGraph, ValidationError
from selfgraph._serde import L_SCHEMA

SCHEMA = {
    "entities": [{"name": "Person"}, {"name": "Company", "aliases": ["org"]}],
    "relations": [{"type": "WORKS_AT", "from": {"types": ["Person"], "max_count": 1}}],
}
OTHER = {"entities": [{"name": "Person"}, {"name": "Company"}, {"name": "City"}]}


def _ids(g: SelfGraph) -> list[str]:
    return sorted(e.id for e in run(g.entities.list()).items)


def test_a_graph_without_a_schema_loads_the_stored_one():
    ns = unique_ns("stored-schema")
    a = new_graph(namespace=ns, schema=SCHEMA)
    run(
        a.insert.facts(
            {
                "entities": [{"type": "Person", "name": "Ann"}, {"type": "org", "name": "Acme"}],
                "relations": [{"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:acme"}],
            }
        )
    )
    b = new_graph(namespace=ns)
    assert b.schema == a.schema
    result = run(
        b.insert.facts(
            {
                "entities": [{"type": "org", "name": "Acme"}, {"type": "Company", "name": "Globex"}],
                "relations": [{"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:globex"}],
            }
        )
    )
    assert _ids(b) == ["company:acme", "company:globex", "person:ann"]
    assert [w.code for w in result.warnings] == ["contradiction"]


def test_a_different_schema_warns_and_replaces_the_stored_one_on_write(caplog):
    ns = unique_ns("stored-schema")
    run(new_graph(namespace=ns, schema=SCHEMA).entities.create("Ann", "Person"))
    with caplog.at_level(logging.WARNING, logger="selfgraph"):
        other = new_graph(namespace=ns, schema=OTHER)
    message = (
        f"namespace {ns!r} stores a different schema (entity types added ['City']; entity type 'Company': fields "
        "changed ['aliases']; relation types removed ['WORKS_AT']); this graph uses the one passed and stores it on "
        "its next write"
    )
    assert message in [r.getMessage() for r in caplog.records]
    assert new_graph(namespace=ns).schema == Schema.model_validate(SCHEMA)
    run(other.entities.create("Paris", "City"))
    assert new_graph(namespace=ns).schema == other.schema


def test_a_passed_schema_replaces_a_stored_one_that_is_no_longer_valid():
    ns = unique_ns("stored-schema")
    g = new_graph(namespace=ns, schema=SCHEMA)
    run(g.entities.create("Ann", "Person"))
    invalid = json.dumps({"entities": [{"name": "Person", "synonyms": ["the"]}]})
    run(g.store.upsert_node(ns, L_SCHEMA, L_SCHEMA, {"id": L_SCHEMA, "schema_json": invalid}))
    with pytest.raises(ValidationError, match="invalid schema"):
        new_graph(namespace=ns)
    fixed = new_graph(namespace=ns, schema=SCHEMA)
    assert _ids(fixed) == ["person:ann"]
    run(fixed.entities.create("Bob", "Person"))
    assert new_graph(namespace=ns).schema == fixed.schema


def test_an_older_schema_version_never_replaces_a_newer_stored_one(caplog):
    ns = unique_ns("stored-schema")
    v1 = {"version": "1", "entities": [{"name": "Person"}]}
    newer = new_graph(namespace=ns, schema={**SCHEMA, "version": "2"})
    older = new_graph(namespace=ns, schema=v1)
    run(newer.entities.create("Ann", "Person"))
    with pytest.raises(ValidationError) as caught:
        run(older.entities.create("Bob", "Person"))
    assert (caught.value.code, caught.value.field, str(caught.value)) == (
        "schema_outdated",
        "schema",
        f"namespace {ns!r} stores schema version '2', newer than this graph's schema version '1'; "
        "the stored schema was not replaced",
    )
    assert _ids(new_graph(namespace=ns)) == ["person:ann"]
    assert new_graph(namespace=ns).schema == newer.schema
    with caplog.at_level(logging.WARNING, logger="selfgraph"):
        new_graph(namespace=ns, schema=v1)
    assert [r.getMessage() for r in caplog.records] == [
        f"namespace {ns!r} stores schema version '2', newer than this graph's schema version '1'; "
        "this graph's writes fail with schema_outdated"
    ]


def test_schema_versions_compare_as_dotted_numbers():
    cases = [("1.9", "1.10", True), ("1.10", "1.9", False), ("10", "9", False), ("2.0", "2", True), ("2", "beta", True)]
    versions = []
    for stored, passed, _ in cases:
        ns = unique_ns("stored-schema")
        run(new_graph(namespace=ns, schema={**SCHEMA, "version": stored}).entities.create("Ann", "Person"))
        try:
            run(new_graph(namespace=ns, schema={**OTHER, "version": passed}).entities.create("Paris", "City"))
        except ValidationError as exc:
            assert exc.code == "schema_outdated"
        versions.append(new_graph(namespace=ns).schema.version)
    assert versions == [passed if replaced else stored for stored, passed, replaced in cases]


def test_reads_store_no_schema():
    ns = unique_ns("stored-schema")
    graph = SelfGraph(make_store(), namespace=ns, schema=SCHEMA)
    assert run(graph.entities.list()).items == []
    assert new_graph(namespace=ns).schema is None
    run(graph.entities.create("Ann", "Person"))
    assert new_graph(namespace=ns).schema == graph.schema


def test_cli_schema_prints_and_exports_the_stored_schema(capsys, tmp_path):
    assert (
        kuzu_main(tmp_path, "--schema", json.dumps(SCHEMA), "entity", "create", "--name", "Ann", "--type", "Person")
        == 0
    )
    capsys.readouterr()
    assert kuzu_main(tmp_path, "schema") == 0
    assert Schema.model_validate(json.loads(capsys.readouterr().out)) == Schema.model_validate(SCHEMA)
    assert kuzu_main(tmp_path, "schema", "export") == 0
    assert [t["label"] for t in json.loads(capsys.readouterr().out)["node_types"]] == ["Person", "Company"]


def test_import_snapshot_restores_the_stored_schema_only_into_a_graph_without_one():
    source = new_graph(namespace=unique_ns("stored-schema"), schema=SCHEMA)
    run(source.entities.create("Ann", "Person"))
    rows = run(source.export_snapshot(allow_inconsistent=True))
    nodes = sum(row.kind == "node" for row in rows)
    assert [row.label for row in rows if getattr(row, "label", None) == "GraphSchema"] == ["GraphSchema"]
    bare = new_graph(namespace=unique_ns("stored-schema"))
    assert run(bare.import_snapshot(rows)).model_dump() == {"nodes": nodes, "edges": 0}
    assert bare.schema == source.schema
    assert new_graph(namespace=bare.namespace).schema == source.schema
    other = new_graph(namespace=unique_ns("stored-schema"), schema=OTHER)
    assert run(other.import_snapshot(rows)).model_dump() == {"nodes": nodes - 1, "edges": 0}
    assert new_graph(namespace=other.namespace).schema == other.schema
