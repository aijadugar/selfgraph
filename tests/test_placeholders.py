import logging

import pytest
from helpers import cli, fresh_graph, json_file, mcp_session, run

from selfgraph import ValidationError, relation_id

FACTS = {
    "entities": [{"type": "Company", "name": "Acme"}],
    "relations": [{"from_entity": "person:jane-doe", "type": "WORKS_AT", "to_entity": "company:acme"}],
}
WORKS = relation_id("person:jane-doe", "WORKS_AT", "company:acme")


def test_list_filters_placeholders_and_lint_reports_them():
    g = fresh_graph("ph_list")
    run(g.insert.facts(FACTS, placeholders=True))
    assert [e.id for e in run(g.entities.list(placeholder=True)).items] == ["person:jane-doe"]
    assert [e.id for e in run(g.entities.list(placeholder=False)).items] == ["company:acme"]
    assert [e.id for e in run(g.entities.list(type="Person", placeholder=True)).items] == ["person:jane-doe"]
    assert [e.id for e in run(_collect(g.entities.iterate(placeholder=True)))] == ["person:jane-doe"]
    with pytest.raises(ValidationError, match="placeholder filter must be a boolean"):
        run(g.entities.list(placeholder="yes"))
    lint = {issue.code: issue for issue in run(g.readiness()).lint}
    assert lint["unresolved_placeholder"].sample == ["person:jane-doe"]


async def _collect(items):
    return [item async for item in items]


def test_retrieval_names_a_placeholder_by_its_id_and_check_answerable_skips_it():
    g = fresh_graph("ph_read")
    run(g.insert.facts(FACTS, placeholders=True))
    context = run(g.retrieve("acme")).context
    assert "GRAPH [unsourced] | person:jane-doe -[WORKS_AT]-> Acme" in context
    assert "jane doe" not in context
    assert "[person]" not in context
    report = run(g.check_answerable("jane doe"))
    assert (report.verdict, report.terms[0].status) == ("not_answerable", "missing")
    run(g.insert.facts({"entities": [{"type": "Person", "name": "Jane Doe"}]}))
    assert "Jane Doe -[WORKS_AT]-> Acme" in run(g.retrieve("acme")).context
    assert run(g.check_answerable("jane doe")).verdict == "answerable"


def test_cli_and_mcp_take_the_flag(capsys, tmp_path):
    g = fresh_graph("ph_cli")
    path = json_file(tmp_path, "facts.json", FACTS)
    out = cli(g, ["insert", "facts", path, "--placeholders"], capsys)
    assert [w["code"] for w in out["warnings"]] == ["placeholder_created"]
    listed = cli(g, ["entity", "list", "--placeholder"], capsys)
    assert [(e["id"], e["placeholder"]) for e in listed["items"]] == [("person:jane-doe", True)]
    assert len(cli(g, ["entity", "list"], capsys)["items"]) == 2

    with mcp_session("ph_mcp") as srv:
        with pytest.raises(ValidationError, match="unknown references"):
            run(srv.insert_facts(FACTS))
        out = run(srv.insert_facts(FACTS, placeholders=True))
        assert [w["code"] for w in out["warnings"]] == ["placeholder_created"]
        listed = run(srv.list_entities(placeholder=True))
        assert [e["id"] for e in listed["items"]] == ["person:jane-doe"]
        assert [e["id"] for e in run(srv.list_entities(placeholder=False))["items"]] == ["company:acme"]


def test_placeholder_takes_type_and_name_from_the_id_and_is_reported():
    g = fresh_graph("ph_create")
    with pytest.raises(ValidationError, match="unknown references"):
        run(g.insert.facts(FACTS))
    assert run(g.entities.get("person:jane-doe")) is None
    result = run(g.insert.facts(FACTS, placeholders=True, source_id="memo"))
    assert [(w.code, w.message) for w in result.warnings] == [
        (
            "placeholder_created",
            "entity 'person:jane-doe' is not in the graph yet; stored a placeholder until an entity with this id is "
            "inserted",
        )
    ]
    assert [e.id for e in result.entities] == ["company:acme"]
    held = run(g.entities.get("person:jane-doe"))
    assert (held.type, held.name, held.placeholder, held.source_count) == ("person", "jane doe", True, 0)
    assert run(g.entities.evidence("person:jane-doe")).items == []
    assert run(g.relations.get(WORKS)).source_count == 1
    assert run(g.entities.get("company:acme")).placeholder is False


def test_every_entity_reference_in_facts_can_be_a_placeholder():
    g = fresh_graph("ph_refs")
    facts = {
        "preferences": [{"subject_entity": "person:ann", "key": "editor", "value_entity": "tool:vim"}],
        "decisions": [
            {
                "title": "Pick an editor",
                "actor_entity": "person:ann",
                "outcome_entity": "tool:vim",
                "alternative_entities": ["tool:emacs-29"],
            }
        ],
    }
    result = run(g.insert.facts(facts, placeholders=True))
    assert [w.message.split("'")[1] for w in result.warnings] == ["person:ann", "tool:vim", "tool:emacs-29"]
    assert run(g.entities.get("tool:emacs-29")).name == "emacs 29"


def test_a_reference_that_cannot_name_an_entity_still_fails():
    g = fresh_graph("ph_bad")
    for ref, reason in (
        ("jane", "entity id must be 'type:name'"),
        ("relation:x", "reserved for internal use"),
        ("a@b:x", "can only contain letters"),
    ):
        facts = {"relations": [{"from_entity": ref, "type": "KNOWS", "to_entity": "person:jane"}]}
        with pytest.raises(ValidationError, match=f"cannot create a placeholder for entity {ref!r}: .*{reason}"):
            run(g.insert.facts(facts, placeholders=True))
    assert run(g.entities.list()).items == []
    with pytest.raises(ValidationError, match="placeholders must be a boolean"):
        run(g.insert.facts(FACTS, placeholders="yes"))


def test_inserting_the_real_entity_fills_the_placeholder_and_keeps_its_relations():
    g = fresh_graph("ph_fill")
    run(g.insert.facts(FACTS, placeholders=True))
    created = run(g.entities.get("person:jane-doe")).created_at
    result = run(
        g.insert.facts(
            {"entities": [{"type": "Person", "name": "Jane Doe", "aliases": ["JD"], "properties": {"age": 41}}]},
            source_id="hr",
        )
    )
    assert result.warnings == []
    filled = run(g.entities.get("person:jane-doe"))
    assert (filled.type, filled.name, filled.aliases, filled.properties) == ("Person", "Jane Doe", ["JD"], {"age": 41})
    assert (filled.placeholder, filled.source_count, filled.created_at) == (False, 1, created)
    assert [r.id for r in run(g.relations.list(from_entity="person:jane-doe")).items] == [WORKS]
    assert run(g.entities.list(type="person")).items == [filled]


def test_entities_create_fills_a_placeholder_and_still_conflicts_on_a_real_entity():
    g = fresh_graph("ph_create_fill")
    run(g.relations.create("person:bob", "KNOWS", "person:carl", placeholders=True))
    carl = run(g.entities.create("Carl", "Person", properties={"team": "ops"}))
    assert (carl.name, carl.type, carl.placeholder, carl.properties) == ("Carl", "Person", False, {"team": "ops"})
    assert run(g.entities.get("person:bob")).placeholder is True
    assert len(run(g.relations.list(to_entity="person:carl")).items) == 1
    with pytest.raises(Exception, match="already exists"):
        run(g.entities.create("Carl", "Person"))


def test_relations_create_logs_its_placeholders(caplog):
    g = fresh_graph("ph_relation")
    with pytest.raises(ValidationError, match="relation endpoint"):
        run(g.relations.create("person:bob", "KNOWS", "person:carl"))
    with caplog.at_level(logging.WARNING, logger="selfgraph"):
        run(g.relations.create("person:bob", "KNOWS", "person:carl", placeholders=True))
    assert caplog.text.count("placeholder_created") == 2


def test_placeholders_are_idempotent():
    g = fresh_graph("ph_idem")
    first = run(g.insert.facts(FACTS, placeholders=True))
    stored = run(g.entities.get("person:jane-doe"))
    again = run(g.insert.facts(FACTS, placeholders=True))
    assert len(first.warnings) == 1
    assert again.warnings == []
    assert run(g.entities.get("person:jane-doe")) == stored
    assert len(run(g.relations.versions(WORKS))) == 1
    twice = [{"from_entity": "person:jane-doe", "type": rtype, "to_entity": "company:globex"} for rtype in ("A", "B")]
    result = run(g.insert.facts({"relations": twice}, placeholders=True))
    assert [w.message.split("'")[1] for w in result.warnings] == ["company:globex"]
    assert run(g.entities.get("company:globex")).placeholder is True


def test_resolution_never_merges_a_real_entity_into_a_placeholder():
    g = fresh_graph("ph_resolve", resolver="fuzzy")
    run(g.insert.facts(FACTS, placeholders=True))
    result = run(g.insert.facts({"entities": [{"type": "Person", "name": "Jane Doe."}]}))
    assert result.merges == []
    assert run(g.entities.get("person:jane-doe")).placeholder is False
    knows = {"relations": [{"from_entity": "person:ann-lee", "type": "KNOWS", "to_entity": "company:acme"}]}
    run(g.insert.facts(knows, placeholders=True))
    near = {"entities": [{"type": "Person", "name": "Ann Leee"}]}
    assert run(g.insert.facts(near)).merges == []
    assert run(g.entities.get("person:ann-lee")).placeholder is True
    assert run(g.entities.get("person:ann-leee")).placeholder is False
    real = fresh_graph("ph_resolve_real", resolver="fuzzy")
    run(real.insert.facts({"entities": [{"type": "Person", "name": "Ann Lee"}]}))
    assert [m.survivor_id for m in run(real.insert.facts(near)).merges] == ["person:ann-lee"]
