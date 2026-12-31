import json
from datetime import datetime, timezone

import pytest
from helpers import fresh_graph, kuzu_main, make_store, new_graph, run, unique_ns

from selfgraph import ValidationError

SCHEMA = {
    "entities": [
        {
            "name": "Employee",
            "properties": [
                {"name": "email", "type": "string", "required": True},
                {"name": "joined", "type": "datetime"},
            ],
        },
        {"name": "Customer", "properties": [{"name": "email", "type": "string", "required": True}]},
        {"name": "Lead"},
    ]
}


def test_strict_retype_and_migrate_attributes_check_properties():
    g = fresh_graph("evolve", schema=SCHEMA, schema_mode="strict")
    run(g.entities.create("Dee", "Lead"))
    run(g.entities.create("Bob", "Employee", properties={"email": "b@x"}))
    with pytest.raises(ValidationError, match="^entity customer:dee is missing required property 'email'$") as caught:
        run(g.entities.retype("lead:dee", "Customer"))
    assert caught.value.code == "schema_violation"
    assert run(g.entities.get("lead:dee")) is not None
    for action, args, message in (
        ("default", {"key": "joined", "value": 5}, "entity employee:bob property 'joined' should be datetime"),
        ("drop", {"key": "email"}, "entity employee:bob is missing required property 'email'"),
    ):
        for dry_run in (True, False):
            with pytest.raises(ValidationError, match=f"^{message}$") as caught:
                run(g.maintenance.migrate_attributes("Employee", action, **args, dry_run=dry_run))
            assert caught.value.code == "schema_violation"
    assert run(g.entities.get("employee:bob")).properties == {"email": "b@x"}
    run(g.entities.update("lead:dee", properties={"email": "d@x"}))
    assert run(g.entities.retype("lead:dee", "Customer")).entity.id == "customer:dee"


def test_warn_retype_reports_property_warnings():
    g = fresh_graph("evolve", schema=SCHEMA)
    run(g.entities.create("Dee", "Lead"))
    result = run(g.entities.retype("lead:dee", "Customer"))
    assert result.entity.id == "customer:dee"
    assert [w.code for w in result.warnings] == ["missing_required_property"]


def test_migrate_attributes_matches_entities_stored_under_an_alias():
    store, ns = make_store(), unique_ns("alias")
    old = new_graph(store=store, namespace=ns, schema={"entities": [{"name": "Person"}]})
    run(old.entities.create("Ann", "Person"))
    run(old.entities.create("Bob", "Person"))
    g = new_graph(store=store, namespace=ns, schema={"entities": [{"name": "Employee", "aliases": ["Person"]}]})
    assert [e.id for e in run(g.entities.list(type="Employee")).items] == ["person:ann", "person:bob"]
    for type in ("Employee", "Person"):
        assert run(g.maintenance.migrate_attributes(type, "default", key="email", value="x")).entities == 2
    assert (
        run(g.maintenance.migrate_attributes("Person", "default", key="email", value="x", dry_run=False)).entities == 2
    )
    assert run(g.entities.get("person:ann")).properties == {"email": "x"}


def test_relation_type_filters_match_relations_stored_under_an_alias():
    store, ns = make_store(), unique_ns("relalias")
    old = new_graph(store=store, namespace=ns, schema={"relations": [{"type": "EMPLOYED_BY"}]})
    people = [{"name": n, "type": "Person"} for n in ("Ann", "Bob")]
    run(old.insert.facts({"entities": [*people, {"name": "Acme", "type": "Company"}]}))
    for who, rtype in (("ann", "EMPLOYED_BY"), ("bob", "WORKS_AT"), ("bob", "KNOWS")):
        target = "company:acme" if rtype != "KNOWS" else "person:ann"
        run(old.relations.create(f"person:{who}", rtype, target))
    g = new_graph(store=store, namespace=ns, schema={"relations": [{"type": "WORKS_AT", "aliases": ["employed by"]}]})
    employed = sorted(r.id for r in run(g.relations.list()).items if r.type != "KNOWS")
    for rtype in ("EMPLOYED_BY", "WORKS_AT", "works at"):
        for window in ({}, {"include_invalidated": True}, {"valid_from": "2000-01-01"}):
            assert [r.id for r in run(g.relations.list(type=rtype, **window)).items] == employed
        assert [r.id for r in run(g.relations.list(type=rtype, limit=1)).items] == employed[:1]
        hop = run(g.neighbors("person:ann", types=[rtype]))
        assert [n.entity.id for n in hop.neighbors] == ["company:acme"]
        assert run(g.find_path("person:ann", "company:acme", types=[rtype])).found
        pruned = run(g.maintenance.prune(older_than=datetime.now(timezone.utc), relation_types=[rtype]))
        assert pruned.relation_ids == employed
    assert [r.type for r in run(g.relations.list(type="KNOWS")).items] == ["KNOWS"]


def test_strict_mode_uses_the_stored_schema(tmp_path, capsys):
    store, ns = make_store(), unique_ns("stored")
    run(
        new_graph(store=store, namespace=ns, schema=SCHEMA).entities.create(
            "Bob", "Employee", properties={"email": "b@x"}
        )
    )
    g = new_graph(store=store, namespace=ns, schema_mode="strict")
    assert [t.name for t in g.schema.entities] == ["Employee", "Customer", "Lead"]
    with pytest.raises(ValidationError, match="^entity customer:zed is missing required property 'email'$"):
        run(g.entities.create("Zed", "Customer"))
    assert (
        kuzu_main(tmp_path, "--schema", json.dumps(SCHEMA), "entity", "create", "--name", "Dee", "--type", "Lead") == 0
    )
    capsys.readouterr()
    assert kuzu_main(tmp_path, "--schema-mode", "strict", "entity", "list") == 0
    assert json.loads(capsys.readouterr().out)["items"][0]["id"] == "lead:dee"


def test_retype_and_migrate_attributes_accept_stored_values_that_skipped_validation():
    g = fresh_graph("evolve")
    run(g.entities.create("Max", "Person", properties={"n": 1}))
    rows = run(g.export_snapshot(allow_inconsistent=True))
    rows[1].props["properties_json"] = json.dumps({"n": 2**53 + 1})
    store, ns = make_store(), unique_ns("evolve")
    back = new_graph(store=store, namespace=ns)
    run(back.import_snapshot(rows))
    assert run(back.maintenance.migrate_attributes("Person", "default", key="m", value=2, dry_run=False)).entities == 1
    assert run(back.entities.retype("person:max", "Lead")).entity.properties == {"n": 2**53 + 1, "m": 2}
    schemed = new_graph(store=store, namespace=ns, schema=SCHEMA)
    result = run(schemed.entities.retype("lead:max", "Customer"))
    assert (result.entity.id, [w.code for w in result.warnings]) == ("customer:max", ["missing_required_property"])
