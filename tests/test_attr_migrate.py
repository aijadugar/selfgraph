import logging

import pytest
from helpers import as_read, cli, fresh_graph, make_store, mcp_session, run

from selfgraph import ConflictError, EntityType, Schema, SelfGraph, SyncSelfGraph, ValidationError


def test_migrate_attributes_preserves_values_clashes_scope_and_idempotence():
    g = fresh_graph("attr")
    value = {"nested": [None, False, 0, "", {"x": 2}]}
    run(g.entities.create("A", "Person", properties={"old": value}))
    run(g.entities.create("B", "Person", properties={"old": 1, "new": False}))
    run(g.entities.create("C", "Person", properties={"new": 0}))
    run(g.entities.create("X", "Other", properties={"old": value}))
    other = SelfGraph(g.store, namespace=g.namespace + "_other")
    run(other.entities.create("A", "Person", properties={"old": value}))
    rel = run(g.relations.create("person:a", "KNOWS", "person:b", properties={"old": value}))
    args = {"from_key": "old", "to_key": "new"}
    before = run(g.entities.get("person:a"))
    plan = run(g.maintenance.migrate_attributes("person", "rename", **args))
    assert plan.model_dump() == {"dry_run": True, "entities": 1, "conflicts": ["person:b"], "warnings": []}
    assert run(g.entities.get("person:a")) == before
    with pytest.raises(
        ConflictError, match="^cannot rename property 'old' to 'new': entity 'person:b' already has 'new'$"
    ) as taken:
        run(g.maintenance.migrate_attributes("Person", "rename", **args, dry_run=False))
    assert "for a property, pick a key no entity of the type has" in taken.value.hint
    assert run(g.entities.get("person:a")) == before
    assert run(g.entities.get("person:b")).properties == {"old": 1, "new": False}
    assert run(g.maintenance.migrate_attributes("Person", "drop", key="new", dry_run=False)).entities == 2
    done = run(g.maintenance.migrate_attributes("Person", "rename", **args, dry_run=False))
    assert done.entities == 2 and done.conflicts == []
    assert run(g.entities.get("person:a")).properties == {"new": value}
    assert run(g.entities.get("person:b")).properties == {"new": 1}
    assert run(g.maintenance.migrate_attributes("Person", "rename", **args, dry_run=False)).entities == 0
    for action, expected in (("default", 1), ("drop", 3), ("drop", 0), ("default", 3), ("default", 0)):
        result = run(g.maintenance.migrate_attributes("Person", action, key="new", dry_run=False))
        assert result.entities == expected
    assert run(g.entities.get("person:a")).properties == {"new": None}
    assert (
        run(g.maintenance.migrate_attributes("Person", "rename", from_key="new", to_key="nil", dry_run=False)).entities
        == 3
    )
    assert run(g.entities.get("person:a")).properties == {"nil": None}
    assert run(g.maintenance.migrate_attributes("Person", "default", key="new", dry_run=False)).entities == 3
    assert run(g.maintenance.migrate_attributes("Person", "rename", from_key="nil", to_key="new")).conflicts == [
        "person:a",
        "person:b",
        "person:c",
    ]
    assert run(g.entities.get("other:x")).properties == {"old": value}
    assert run(other.entities.get("person:a")).properties == {"old": value}
    assert run(g.relations.get(rel.id)) == as_read(rel)
    assert run(g.maintenance.migrate_attributes("Missing", "drop", key="old")).entities == 0


def test_migrate_attributes_validates_arguments_and_schema_aliases():
    g = fresh_graph("attr", schema=Schema(entities=[EntityType(name="Person", aliases=["Human"])]))
    run(g.entities.create("A", "Person"))
    assert run(g.maintenance.migrate_attributes("Human", "default", key="x", value=[1])).entities == 1
    for type, action, args in [
        ("Missing", "drop", {"key": "x"}),
        ("", "drop", {"key": "x"}),
        ("Person", "other", {}),
        ("Person", "rename", {"from_key": "x", "to_key": "x"}),
        ("Person", "rename", {"from_key": "x"}),
        ("Person", "drop", {"key": " "}),
        ("Person", "drop", {"key": "x", "value": 1}),
        ("Person", "default", {"key": "x", "value": float("nan")}),
        ("Person", "default", {"key": "__proto__"}),
        ("Person", "default", {"key": "x", "dry_run": "false"}),
        ("Person", "default", {"key": "x", "unknown": 1}),
    ]:
        with pytest.raises(ValidationError):
            run(g.maintenance.migrate_attributes(type, action, **args))
    with SyncSelfGraph(make_store(), namespace=g.namespace, schema=g.schema) as sync:
        assert (
            sync.maintenance.migrate_attributes("Human", "default", key="x", value=False, dry_run=False).entities == 1
        )
    assert run(g.entities.get("person:a")).properties == {"x": False}


def test_migrate_attributes_names_the_closest_type_when_none_is_stored():
    g = fresh_graph("attr")
    run(g.entities.create("A", "Person", properties={"old": 1}))
    plan = run(g.maintenance.migrate_attributes("Persn", "drop", key="old"))
    assert (plan.entities, [(w.code, w.message) for w in plan.warnings]) == (
        0,
        [("type_not_stored", "no stored entity has type 'Persn'; did you mean 'Person'?")],
    )
    assert run(g.maintenance.migrate_attributes("person", "drop", key="missing")).warnings == []
    typed = fresh_graph("attr", schema={"entities": [{"name": "Person"}]}, schema_mode="warn")
    with pytest.raises(ValidationError) as err:
        run(typed.maintenance.migrate_attributes("Persn", "drop", key="old"))
    assert (str(err.value), err.value.code) == (
        "entity type 'Persn' is not in the schema; did you mean 'Person'?",
        "schema_violation",
    )


def test_migrate_attributes_cli_and_mcp_default_to_dry_run(capsys):
    g = fresh_graph("attr")
    run(g.entities.create("A", "Person", properties={"old": 0}))
    command = ["maintenance", "migrate-attributes", "Person", "rename", "--from-key", "old", "--to-key", "new"]
    assert cli(g, command, capsys)["entities"] == 1
    assert run(g.entities.get("person:a")).properties == {"old": 0}
    assert cli(g, command + ["--apply"], capsys)["dry_run"] is False
    assert (
        cli(
            g,
            [
                "maintenance",
                "migrate-attributes",
                "Person",
                "default",
                "--key",
                "status",
                "--value",
                "[false,0]",
                "--apply",
            ],
            capsys,
        )["entities"]
        == 1
    )
    assert run(g.entities.get("person:a")).properties == {"new": 0, "status": [False, 0]}
    with mcp_session("attr") as srv:
        run(srv.create_entity("A", "Person", properties={"old": 0}))
        assert run(srv.maintenance_migrate_attributes("Person", "drop", key="old"))["entities"] == 1
        assert run(srv.get_entity("person:a"))["properties"] == {"old": 0}
        assert run(srv.maintenance_migrate_attributes("Person", "drop", key="old", dry_run=False))["entities"] == 1
        assert run(srv.get_entity("person:a"))["properties"] == {}


def test_decay_and_migrate_attributes_log_what_they_wrote(caplog):
    g = fresh_graph("maintenance-log")
    run(g.entities.create("Ann", "Person", properties={"old": 1}))
    run(g.entities.create("Bob", "Person"))
    run(g.relations.create("person:ann", "KNOWS", "person:bob"))
    with caplog.at_level(logging.INFO, logger="selfgraph"):
        for dry_run in (True, False):
            run(g.maintenance.decay(dry_run=dry_run))
            run(g.maintenance.migrate_attributes("Person", "rename", from_key="old", to_key="new", dry_run=dry_run))
    assert [r.getMessage() for r in caplog.records if r.levelno == logging.INFO] == [
        f"scored relevance on 2 entities and 1 relations in namespace {g.namespace!r}",
        f"migrated attributes of 1 entities of type 'person' in namespace {g.namespace!r} "
        "(action='rename', from_key='old', to_key='new', key=None)",
    ]
