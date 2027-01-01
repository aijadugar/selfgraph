from functools import partial

import pytest
from helpers import (
    AUTO_COMMIT,
    HYDRADB,
    RAW_CYPHER,
    as_read,
    create_entities,
    fresh_graph,
    interrupt_write,
    new_graph,
    run,
    store_calls,
)

from selfgraph import ConflictError, NotFoundError, StoreError, TransientError, ValidationError, _ops, preference_id
from selfgraph.stores.hydradb import _MAX_WRITE_BYTES


def seed(g):
    create_entities(g, "Person:Soham", "Company:HydraDB", "Company:Neo4j")


def test_create_preference_makes_profile():
    g = new_graph()
    seed(g)
    pref = run(g.preferences.create("person:soham", "database", "company:hydradb", strength=0.9))
    assert pref.stance == "preference"
    assert pref.key == "database"
    assert pref.value_entity == "company:hydradb"
    assert pref.subject_entity == "person:soham"
    assert pref.profile_id == "profile:person:soham"
    assert pref.revision == 1 and pref.is_current

    if RAW_CYPHER:
        rows = run(g.run_cypher("MATCH (s {id:'person:soham'})-[:HAS_PROFILE]->(p:Profile) RETURN p.id AS id"))
        assert rows.rows and rows.rows[0]["id"] == "profile:person:soham"


def test_disinterest_uses_avoids_edge():
    g = new_graph()
    seed(g)
    pref = run(g.preferences.create("person:soham", "database", "company:neo4j", stance="disinterest"))
    assert pref.stance == "disinterest"
    if RAW_CYPHER:
        rows = run(g.run_cypher("MATCH (p:Profile)-[r:AVOIDS]->(v) RETURN v.id AS id"))
        assert rows.rows[0]["id"] == "company:neo4j"


def test_update_adds_version():
    g = new_graph()
    seed(g)
    pref = run(g.preferences.create("person:soham", "database", "company:hydradb", strength=0.5))
    pref2 = run(g.preferences.update(pref.id, strength=1.0))
    assert pref2.revision == 2 and pref2.strength == 1.0
    history = run(g.preferences.versions(pref.id))
    assert [v.revision for v in history] == [2, 1]


def test_list_and_filters():
    g = new_graph()
    seed(g)
    run(g.preferences.create("person:soham", "database", "company:hydradb"))
    run(g.preferences.create("person:soham", "ide", "company:neo4j", stance="disinterest"))
    allp = run(g.preferences.list("person:soham"))
    assert len(allp.items) == 2
    db = run(g.preferences.list("person:soham", key="database"))
    assert len(db.items) == 1 and db.items[0].key == "database"
    dis = run(g.preferences.list("person:soham", stance="disinterest"))
    assert len(dis.items) == 1 and dis.items[0].stance == "disinterest"


def test_missing_refs_and_errors():
    g = new_graph()
    seed(g)
    with pytest.raises(ValidationError):
        run(g.preferences.create("person:ghost", "database", "company:hydradb"))
    with pytest.raises(ValidationError):
        run(g.preferences.create("person:soham", "database", "company:ghost"))
    with pytest.raises(NotFoundError):
        run(g.preferences.update("preference:nope", strength=1.0))
    run(g.preferences.create("person:soham", "database", "company:hydradb", id="preference:x"))
    with pytest.raises(ConflictError):
        run(g.preferences.create("person:soham", "database", "company:hydradb", id="preference:x"))


def test_delete_preference():
    g = new_graph()
    seed(g)
    pref = run(g.preferences.create("person:soham", "database", "company:hydradb"))
    run(g.preferences.update(pref.id, strength=0.5))
    dr = run(g.preferences.delete(pref.id))
    assert dr.deleted_preference_versions == 2
    assert run(g.preferences.get(pref.id)) is None


def test_list_relations_excludes_preference_edges():
    g = new_graph()
    seed(g)
    run(g.relations.create("person:soham", "WORKS_AT", "company:hydradb"))
    run(g.preferences.create("person:soham", "database", "company:hydradb"))
    listed = run(g.relations.list())
    assert [r.type for r in listed.items] == ["WORKS_AT"]
    assert all(not r.from_entity.startswith("profile:") for r in listed.items)


def test_insert_result_lists_each_preference_once():
    g = new_graph()
    seed(g)
    pref = {"subject_entity": "person:soham", "key": "database", "value_entity": "company:hydradb"}
    result = run(g.insert.facts({"preferences": [pref, {**pref, "strength": 0.5}, {**pref, "strength": 0.7}]}))
    assert [(p.id, p.strength) for p in result.preferences] == [(result.preferences[0].id, 0.7)]


def test_undated_preference_restatement_keeps_strength_and_event_time():
    g = fresh_graph("pref-restatement")
    seed(g)
    run(
        g.insert.facts(
            {
                "preferences": [
                    {
                        "subject_entity": "person:soham",
                        "key": "database",
                        "value_entity": "company:hydradb",
                        "strength": 0.9,
                        "about_entity": "company:neo4j",
                        "event_time": "2020-01-01T00:00:00+00:00",
                    }
                ]
            },
            source_id="a",
        )
    )
    run(
        g.insert.facts(
            {
                "preferences": [
                    {
                        "subject_entity": "person:soham",
                        "key": "database",
                        "value_entity": "company:hydradb",
                    }
                ]
            },
            source_id="b",
        )
    )
    [pref] = run(g.preferences.list()).items
    assert (pref.strength, pref.about_entity, pref.revision) == (0.9, "company:neo4j", 1)
    assert pref.event_time.isoformat() == "2020-01-01T00:00:00+00:00"


def test_update_clears_named_fields_and_null_keeps():
    g = fresh_graph("q4")
    seed(g)
    pref = run(
        g.preferences.create("person:soham", "database", "company:hydradb", about_entity="company:neo4j", strength=0.9)
    )
    same = run(g.preferences.update(pref.id, strength=None, properties={}))
    assert (same.strength, same.revision) == (0.9, 1)
    with pytest.raises(ValidationError, match="nothing to update"):
        run(g.preferences.update(pref.id, strength=None))
    cleared = run(g.preferences.update(pref.id, clear=["strength", "about_entity"], event_time="2024-01-02"))
    assert (cleared.strength, cleared.about_entity, cleared.revision) == (None, None, 2)
    assert cleared.event_time.isoformat() == "2024-01-02T00:00:00+00:00"
    with pytest.raises(ValidationError, match="cannot clear 'key'"):
        run(g.preferences.update(pref.id, clear=["key"]))
    with pytest.raises(ValidationError, match="cannot both set and clear 'strength'"):
        run(g.preferences.update(pref.id, strength=0.5, clear=["strength"]))


@pytest.mark.skipif(not HYDRADB, reason="the Bolt message limit is HydraDB's")
def test_an_update_over_the_hydradb_message_limit_keeps_the_current_version():
    g = new_graph()
    seed(g)
    pref = run(g.preferences.create("person:soham", "employer", "company:hydradb"))
    with pytest.raises(StoreError, match="Bolt message"):
        run(g.preferences.update(pref.id, properties={"blob": "x" * (_MAX_WRITE_BYTES + 1)}))
    current = run(g.preferences.get(pref.id))
    assert (current.revision, current.properties) == (1, {})


@pytest.mark.skipif(not AUTO_COMMIT, reason="only an auto-commit store leaves the gap between retire and create")
@pytest.mark.parametrize(
    ("changes", "expected"),
    [
        ({"strength": 0.9}, 0.9),
        ({"strength": 0.5}, 0.5),
        ({"clear": ["strength"]}, None),
    ],
)
def test_an_update_completes_a_preference_an_interrupted_update_left_without_a_current_version(
    monkeypatch, changes, expected
):
    g = fresh_graph("interrupted-update")
    seed(g)
    pref = run(g.preferences.create("person:soham", "database", "company:hydradb", strength=0.5))
    interrupt_write(g, g.preferences.update(pref.id, strength=1.0), monkeypatch)
    assert run(g.preferences.get(pref.id)) is None
    assert [(v.revision, v.is_current) for v in run(g.preferences.versions(pref.id))] == [(1, False)]

    updated = run(g.preferences.update(pref.id, **changes))

    assert (updated.revision, updated.is_current, updated.strength) == (2, True, expected)
    assert run(g.preferences.get(pref.id)) == as_read(updated)
    history = run(g.preferences.versions(pref.id))
    assert [(v.revision, v.is_current, v.strength) for v in history] == [(2, True, expected), (1, False, 0.5)]
    assert [p.id for p in run(g.preferences.list("person:soham")).items] == [pref.id]


@pytest.mark.skipif(not AUTO_COMMIT, reason="only an auto-commit store leaves the gap between retire and create")
def test_an_insert_completes_a_preference_an_interrupted_update_left_without_a_current_version(monkeypatch):
    g = fresh_graph("interrupted-update")
    seed(g)
    pref = run(g.preferences.create("person:soham", "database", "company:hydradb", strength=0.5, properties={"a": 1}))
    interrupt_write(g, g.preferences.update(pref.id, strength=1.0), monkeypatch)
    facts = {"subject_entity": "person:soham", "key": "database", "value_entity": "company:hydradb"}

    [inserted] = run(g.insert.facts({"preferences": [{**facts, "properties": {"b": 2}}]})).preferences

    assert (inserted.revision, inserted.is_current, inserted.strength) == (2, True, 0.5)
    assert run(g.preferences.get(pref.id)) == as_read(inserted)
    history = run(g.preferences.versions(pref.id))
    assert [(v.revision, v.is_current, v.properties) for v in history] == [
        (2, True, {"a": 1, "b": 2}),
        (1, False, {"a": 1}),
    ]


@pytest.mark.skipif(not AUTO_COMMIT, reason="only an auto-commit store leaves the gap between retire and create")
@pytest.mark.parametrize("by", ["update", "insert", "recovery"])
def test_a_preference_update_waits_for_a_write_still_running_in_its_transaction_and_completes_it_once_interrupted(
    monkeypatch, by
):
    monkeypatch.setattr("selfgraph.client._TX_RETRY_BASE_DELAY", 0)
    g = fresh_graph("live-write")
    seed(g)
    pref = run(g.preferences.create("person:soham", "database", "company:hydradb", strength=0.5))
    facts = {"subject_entity": "person:soham", "key": "database", "value_entity": "company:hydradb"}
    if by == "recovery":
        interrupt_write(g, g.preferences.update(pref.id, strength=0.7), monkeypatch)
    write = (
        g.insert.facts({"preferences": [{**facts, "strength": 1.0}]})
        if by == "insert"
        else g.preferences.update(pref.id, strength=1.0)
    )

    async def concurrent() -> None:
        with pytest.raises(TransientError) as caught:
            await g.preferences.update(pref.id, strength=0.9)
        assert "concurrent write" in str(caught.value.__cause__)
        with pytest.raises(TransientError) as caught:
            await g.insert.facts({"preferences": [{**facts, "strength": 0.9}]})
        assert "concurrent write" in str(caught.value.__cause__)
        assert [(v.revision, v.is_current) for v in await g.preferences.versions(pref.id)] == [(1, False)]

    method = "create_edges" if by == "insert" else "create_edge"
    interrupt_write(g, write, monkeypatch, method=method, while_stuck=concurrent)
    updated = run(g.preferences.update(pref.id, strength=0.9))

    assert (updated.revision, updated.is_current, updated.strength) == (2, True, 0.9)
    assert [(v.revision, v.is_current) for v in run(g.preferences.versions(pref.id))] == [(2, True), (1, False)]


def test_an_opposite_stance_supersedes_the_preference_and_creating_it_again_reasserts_it():
    g = new_graph()
    seed(g)
    liked = run(g.preferences.create("person:soham", "database", "company:neo4j", event_time="2025-01-01"))
    avoided = run(g.preferences.create("person:soham", "database", "company:neo4j", stance="disinterest"))
    assert [w.code for w in avoided.warnings] == ["preference_superseded"]
    assert liked.id in avoided.warnings[0].message and avoided.id in avoided.warnings[0].message
    assert [p.id for p in run(g.preferences.list("person:soham")).items] == [avoided.id]
    assert run(g.preferences.get(liked.id)) is None
    assert run(g.preferences.versions(liked.id))[0].invalidated_by == avoided.id
    assert "avoids Neo4j" in run(g.retrieve("Soham")).context
    assert "prefers Neo4j" not in run(g.retrieve("Soham")).context
    assert "prefers Neo4j" in run(g.retrieve("Soham", as_of="2025-06-01")).context
    with pytest.raises(ValidationError) as exc:
        run(g.preferences.update(liked.id, strength=0.5))
    assert exc.value.code == "preference_invalidated"
    again = run(g.preferences.create("person:soham", "database", "company:neo4j"))
    assert again.revision == 2 and [w.code for w in again.warnings] == ["preference_superseded"]
    assert [p.id for p in run(g.preferences.list("person:soham")).items] == [liked.id]
    with pytest.raises(ConflictError):
        run(g.preferences.create("person:soham", "database", "company:neo4j"))


def test_a_new_value_for_a_preference_key_warns_and_keeps_both_current():
    g = new_graph()
    seed(g)
    first = run(g.preferences.create("person:soham", "database", "company:neo4j"))
    second = run(g.preferences.create("person:soham", "database", "company:hydradb"))
    assert [w.code for w in second.warnings] == ["preference_value_changed"]
    assert first.id in second.warnings[0].message
    assert {p.id for p in run(g.preferences.list("person:soham")).items} == {first.id, second.id}
    other = run(g.preferences.create("person:soham", "ide", "company:hydradb"))
    avoided = run(g.preferences.create("person:soham", "database", "company:hydradb", stance="disinterest"))
    assert other.warnings == [] and [w.code for w in avoided.warnings] == ["preference_superseded"]


def test_a_replaced_source_that_changes_a_preference_value_warns_only_of_values_still_current():
    g = new_graph()
    create_entities(g, "Person:Soham", "Company:HydraDB", "Company:Neo4j", "Company:Kuzu")
    old = {"subject_entity": "person:soham", "key": "database", "value_entity": "company:neo4j"}
    new = {**old, "value_entity": "company:hydradb"}
    run(g.insert.text("note one", source_id="note:soham", facts={"preferences": [old]}))
    changed = run(g.insert.text("note two", source_id="note:soham", facts={"preferences": [new]}, replace_source=True))
    assert [w.code for w in changed.warnings] == ["fact_retired_by_source"]
    assert [p.value_entity for p in run(g.preferences.list("person:soham")).items] == ["company:hydradb"]
    kept = run(g.preferences.create("person:soham", "database", "company:kuzu"))
    newer = {**old, "value_entity": "company:neo4j"}
    again = run(
        g.insert.text("note three", source_id="note:soham", facts={"preferences": [newer]}, replace_source=True)
    )
    assert sorted(w.code for w in again.warnings) == ["fact_retired_by_source", "preference_value_changed"]
    [warning] = [w for w in again.warnings if w.code == "preference_value_changed"]
    assert kept.id in warning.message and changed.preferences[0].id not in warning.message


def test_retrieve_marks_the_current_values_of_a_changed_preference_as_a_conflict_newest_first():
    g = new_graph()
    seed(g)
    new = run(g.preferences.create("person:soham", "database", "company:hydradb", event_time="2026-12-01"))
    old = run(g.preferences.create("person:soham", "database", "company:neo4j", event_time="2026-11-01"))
    run(g.preferences.create("person:soham", "editor", "company:neo4j"))
    result = run(g.retrieve("Soham"))
    marked = [(r.id, r.text) for r in result.context_records if "conflict" in r.labels]
    assert marked == [
        (new.id, "Soham prefers HydraDB (database, since 2026-12-01)"),
        (old.id, "Soham prefers Neo4j (database, since 2026-11-01)"),
    ]
    assert "GRAPH [conflict] [unsourced] | Soham prefers HydraDB (database, since 2026-12-01)" in result.context
    assert [c.model_dump() for c in result.conflicts] == [
        {"endpoint": "person:soham", "side": "from", "type": "PREFERS:database", "relations": sorted([new.id, old.id])}
    ]
    past = run(g.retrieve("Soham", as_of="2026-11-15"))
    assert past.conflicts == [] and "Soham prefers Neo4j (database)" in past.context
    run(g.preferences.create("person:soham", "ide", "company:hydradb", event_time="1960-01-01"))
    run(g.preferences.create("person:soham", "ide", "company:neo4j", event_time="1965-01-01"))
    marked = [r.text for r in run(g.retrieve("Soham")).context_records if r.kind == "preference"][:4]
    assert [t.split(" (")[1][:3] for t in marked] == ["dat", "dat", "ide", "ide"]
    assert "since 1965-01-01" in marked[2] and "since 1960-01-01" in marked[3]


def test_retrieve_names_the_entity_a_preference_is_about():
    g = new_graph()
    create_entities(g, "Person:Ana", "Tool:bun", "Project:Atlas")
    run(g.preferences.create("person:ana", "manager", "tool:bun", about_entity="project:atlas"))
    assert "Ana prefers bun (manager, about Atlas)" in run(g.retrieve("Ana")).context


def test_retrieve_seeds_from_decision_text_and_preference_keys_written_as_facts():
    g = new_graph()
    create_entities(g, "Tool:Postgres", "Tool:MySQL", "Person:Ana", "Tool:bun")
    decision = {
        "title": "Use Postgres for billing",
        "rationale": "The billing team already runs it.",
        "outcome_entity": "tool:postgres",
        "alternative_entities": ["tool:mysql"],
    }
    pref = {"subject_entity": "person:ana", "key": "package_manager", "value_entity": "tool:bun"}
    run(g.insert.facts({"decisions": [decision], "preferences": [pref]}))
    billing = run(g.retrieve("what did we decide for billing"))
    assert billing.reason is None and "Decision: Use Postgres for billing" in billing.context
    manager = run(g.retrieve("what package manager"))
    assert manager.reason is None and "Ana prefers bun (package_manager)" in manager.context
    report = run(g.check_answerable("what did we decide for billing"))
    assert "billing" not in report.missing and report.verdict != "not_answerable"


def test_check_answerable_matches_decision_terms_only_for_visible_decisions():
    g = new_graph()
    question = "What did we decide about billing?"
    run(g.decisions.create("Use Postgres for billing", event_time="2099-01-01"))
    assert run(g.check_answerable(question)).missing == ["decide", "billing"]
    assert run(g.check_answerable(question, as_of="2099-01-01")).verdict == "answerable"

    current = run(g.decisions.create("Pick a database", rationale="Postgres runs billing reliably"))
    for text in (question, "What is the billing decision?", "What was decided about billing?"):
        report = run(g.check_answerable(text))
        assert (report.verdict, report.missing) == ("answerable", [])
        assert [t.matches for t in report.terms if t.status == "type"] == [["Decision"]]
    terms = ["DECIDED", "decisions", "indecision", "shipping decision"]
    assert run(g.check_answerable("x", terms=terms)).missing == ["indecision", "shipping decision"]
    assert run(g.check_answerable("What did we decide about shipping?")).missing == ["shipping"]
    run(g.decisions.delete(current.id))
    assert run(g.check_answerable(question)).missing == ["decide", "billing"]


def test_record_seeds_collect_unlinked_decisions_and_skip_records_not_yet_in_effect():
    g = new_graph()
    create_entities(g, "Person:Ana", "Tool:bun")
    run(g.insert.facts({"decisions": [{"title": "Deploy on Fridays"}]}))
    assert "Decision: Deploy on Fridays" in run(g.retrieve("deploy fridays")).context
    later = {"subject_entity": "person:ana", "key": "package_manager", "value_entity": "tool:bun"}
    run(g.insert.facts({"preferences": [{**later, "event_time": "2099-01-01"}]}))
    run(g.insert.facts({"decisions": [{"title": "Move billing", "event_time": "2099-01-01"}]}))
    assert run(g.retrieve("what package manager")).reason == "no_seeds_matched"
    assert "billing" in run(g.check_answerable("what about billing")).missing


def test_record_seeds_and_check_answerable_read_a_decision_summary():
    g = new_graph()
    run(g.insert.facts({"decisions": [{"title": "Pick a DB", "summary": "Postgres runs billing"}]}))
    assert "Decision: Pick a DB; summary Postgres runs billing" in run(g.retrieve("billing")).context
    assert run(g.check_answerable("billing")).verdict == "answerable"


def test_record_seeds_skip_a_stem_most_decisions_hold_and_stop_at_k():
    g = new_graph()
    create_entities(g, "Tool:Postgres")
    common = [{"title": f"Topic {i}", "rationale": "We decided this in the weekly sync."} for i in range(40)]
    billing = {"title": "Use Postgres for billing", "outcome_entity": "tool:postgres"}
    run(g.insert.facts({"decisions": [*common, billing]}))
    result = run(g.retrieve("what did we decide about Postgres"))
    assert [r.text for r in result.context_records if r.kind == "decision"] == [
        "Decision: Use Postgres for billing; outcome Postgres"
    ]
    sync = run(g.retrieve("weekly sync", k=3))
    assert len([r for r in sync.context_records if r.kind == "decision"]) == 3


def test_a_newer_value_from_insert_facts_sorts_above_an_older_value_from_a_note():
    g = new_graph()
    seed(g)
    noted = {"subject_entity": "person:soham", "key": "database", "value_entity": "company:neo4j"}
    run(g.insert.text("note", source_id="note:soham", facts={"preferences": [noted]}, event_time="2026-11-01"))
    fact = {**noted, "value_entity": "company:hydradb", "event_time": "2026-12-01"}
    run(g.insert.facts({"preferences": [fact]}))
    lines = [(r.text, r.labels) for r in run(g.retrieve("Soham")).context_records if r.kind == "preference"]
    assert lines == [
        ("Soham prefers HydraDB (database, since 2026-12-01)", ["conflict", "unsourced"]),
        ("Soham prefers Neo4j (database, since 2026-11-01)", ["conflict"]),
    ]


def test_a_value_that_replaced_another_is_no_conflict_over_a_range():
    g = new_graph()
    create_entities(g, "Person:Soham", "Company:HydraDB", "Company:Neo4j")
    old = {"subject_entity": "person:soham", "key": "database", "value_entity": "company:neo4j"}
    run(g.insert.text("v1", source_id="note:s", facts={"preferences": [old]}, event_time="2026-01-01"))
    new = {**old, "value_entity": "company:hydradb", "id": "preference:soham db choice"}
    changed = run(
        g.insert.text(
            "v2", source_id="note:s", facts={"preferences": [new]}, event_time="2026-02-01", replace_source=True
        )
    )
    assert [w.code for w in changed.warnings] == ["fact_retired_by_source"]
    ranged = run(g.retrieve("Soham", valid_from="2026-01-01", valid_to="2026-03-01"))
    assert "Soham prefers Neo4j (database)" in ranged.context and ranged.conflicts == []


def test_an_insert_supersedes_an_opposite_stance_and_warns_once():
    g = new_graph()
    seed(g)
    pref = {"subject_entity": "person:soham", "key": "database", "value_entity": "company:neo4j"}
    liked = run(g.insert.facts({"preferences": [pref]})).preferences[0]
    flipped = {"preferences": [{**pref, "stance": "disinterest"}]}
    result = run(g.insert.facts(flipped))
    assert [w.code for w in result.warnings] == ["preference_superseded"]
    assert run(g.preferences.list("person:soham")).items == [as_read(result.preferences[0])]
    assert run(g.preferences.get(liked.id)) is None
    assert run(g.insert.facts(flipped)).warnings == []


def state_stance(g, source, stance="preference", **fields):
    pref = {"subject_entity": "person:soham", "key": "database", "value_entity": "company:neo4j", "stance": stance}
    return run(g.insert.facts({"preferences": [{**pref, **fields}]}, source_id=source))


def test_a_new_source_that_states_a_retired_stance_makes_it_current_and_an_old_one_does_not():
    g = new_graph()
    seed(g)
    liked = state_stance(g, "mon").preferences[0]
    avoided = state_stance(g, "tue", "disinterest").preferences[0]
    replayed = state_stance(g, "mon")
    assert replayed.warnings == [] and not replayed.preferences[0].is_current
    again = state_stance(g, "wed")
    assert [w.code for w in again.warnings] == ["preference_superseded"]
    assert again.preferences[0].id == liked.id and again.preferences[0].revision == 2
    for source, stance in (("mon", "preference"), ("tue", "disinterest"), ("wed", "preference")):
        assert state_stance(g, source, stance).warnings == []
    assert run(g.preferences.list("person:soham")).items == [as_read(again.preferences[0])]
    assert [p.revision for p in run(g.preferences.versions(avoided.id))] == [1]
    later = state_stance(g, "mon", key="ide").preferences[0]
    state_stance(g, "tue", "disinterest", key="ide", event_time="2999-01-01")
    assert state_stance(g, "wed", key="ide").warnings == []
    assert len(run(g.preferences.versions(later.id))) == 1


def test_deleting_a_preference_brings_back_the_opposite_stance_still_stated_from_its_own_start():
    g = new_graph()
    seed(g)
    liked = state_stance(g, "a", event_time="2020-01-01").preferences[0]
    avoided = state_stance(g, "b", "disinterest", event_time="2022-01-01").preferences[0]
    assert run(g.preferences.delete(avoided.id)).deleted_preference_versions == 1
    [back] = run(g.preferences.list("person:soham")).items
    assert (back.id, back.revision, back.event_time) == (liked.id, 2, liked.event_time)
    assert "prefers Neo4j" in run(g.retrieve("Soham", as_of="2023-01-01")).context
    first = state_stance(g, "b", "disinterest", event_time="2022-01-01").preferences[0]
    second = state_stance(g, "c", "disinterest", id="preference:other", event_time="2023-01-01").preferences[0]
    run(g.preferences.delete(first.id))
    assert [p.id for p in run(g.preferences.list("person:soham")).items] == [second.id]
    run(g.preferences.delete(second.id))
    assert [p.id for p in run(g.preferences.list("person:soham")).items] == [liked.id]
    made = run(g.preferences.create("person:soham", "ide", "company:neo4j"))
    flipped = run(g.preferences.create("person:soham", "ide", "company:neo4j", stance="disinterest"))
    run(g.preferences.delete(flipped.id))
    assert run(g.preferences.get(made.id)).is_current


@pytest.mark.parametrize("event_time", [None, "2021-01-01"])
def test_a_stance_whose_rival_was_deleted_is_current_once_a_note_states_it(event_time):
    g = new_graph()
    seed(g)
    liked = state_stance(g, "a").preferences[0]
    avoided = state_stance(g, "b", "disinterest").preferences[0]
    run(g.sources.retire("a"))
    run(g.preferences.delete(avoided.id))
    assert run(g.preferences.list("person:soham")).items == []
    stated = state_stance(g, "c", event_time=event_time)
    assert stated.warnings == [] and stated.preferences[0].id == liked.id
    assert run(g.preferences.list("person:soham")).items == [as_read(stated.preferences[0])]


def test_a_changed_insert_reasserts_a_superseded_preference_from_now_not_its_old_event_time():
    g = new_graph()
    seed(g)
    pref = {"subject_entity": "person:soham", "key": "database", "value_entity": "company:neo4j"}
    run(g.insert.facts({"preferences": [{**pref, "event_time": "2025-01-01"}]}))
    run(g.insert.facts({"preferences": [{**pref, "stance": "disinterest", "event_time": "2025-06-01"}]}))
    again = run(g.insert.facts({"preferences": [{**pref, "strength": 0.9}]}))
    assert [w.code for w in again.warnings] == ["preference_superseded"] and again.preferences[0].is_current
    context = run(g.retrieve("Soham", as_of="2025-09-01")).context
    assert "avoids Neo4j" in context and "prefers Neo4j" not in context


def test_replays_write_no_preference_revisions_or_warnings_and_merges_keep_both_stances():
    g = new_graph()
    seed(g)
    pref = {"subject_entity": "person:soham", "key": "database", "value_entity": "company:neo4j"}
    liked = {"preferences": [{**pref, "event_time": "2025-01-01"}]}
    avoided = {"preferences": [{**pref, "stance": "disinterest", "event_time": "2025-06-01"}]}
    run(g.insert.facts(liked))
    newest = run(g.insert.facts(avoided)).preferences[0]
    for _ in range(2):
        stale = run(g.insert.facts(liked))
        assert stale.warnings == [] and not stale.preferences[0].is_current
        assert run(g.insert.facts(avoided)).warnings == []
    assert run(g.preferences.list("person:soham")).items == [as_read(newest)]
    both = {"preferences": [{**pref, "key": "ide"}, {**pref, "key": "ide", "stance": "disinterest"}]}
    for _ in range(3):
        result = run(g.insert.facts(both))
        assert result.warnings == []
        assert [(p.stance, p.revision, p.is_current) for p in result.preferences] == [("disinterest", 1, True)]
    aura = run(g.entities.create("Neo4j Aura", "Company")).id
    chosen = run(g.preferences.create("person:soham", "editor", "company:neo4j"))
    refused = run(g.preferences.create("person:soham", "editor", aura, stance="disinterest"))
    merged = run(g.entities.merge("company:neo4j", aura))
    assert [w.code for w in merged.warnings] == ["entity_merged", "contradiction"]
    editor = [p for p in run(g.preferences.list("person:soham")).items if p.key == "editor"]
    assert {p.stance for p in editor} == {"preference", "disinterest"}
    run(g.entities.unmerge(merged.merges[0].id))
    editor = [p for p in run(g.preferences.list("person:soham")).items if p.key == "editor"]
    assert {p.id for p in editor} == {chosen.id, refused.id}


@pytest.mark.parametrize("reverse", [False, True])
def test_one_insert_keeps_both_dated_stances_in_input_order(reverse):
    g = new_graph()
    seed(g)
    run(g.preferences.create("person:soham", "database", "company:hydradb"))
    pref = {"subject_entity": "person:soham", "key": "database", "value_entity": "company:neo4j"}
    liked = {**pref, "stance": "preference", "event_time": "2020-01-01"}
    avoided = {**pref, "key": "Database", "stance": "disinterest", "event_time": "2024-06-01"}
    batch = [avoided, liked] if reverse else [liked, avoided]
    result = run(g.insert.facts({"preferences": batch}))
    assert [p.stance for p in result.preferences] == [p["stance"] for p in batch]
    assert [w.code for w in result.warnings] == ["preference_superseded"]
    old, new = reversed(result.preferences) if reverse else result.preferences
    assert new.is_current and not old.is_current
    assert old.invalidated_by == new.id and old.invalidated_at == new.event_time
    history = run(g.preferences.versions(old.id))
    assert len(history) == 1 and not history[0].is_current
    assert history[0].invalidated_by == new.id and history[0].invalidated_at == new.event_time
    for at, visible, hidden in (("2021-01-01", old, new), ("2025-01-01", new, old)):
        assert run(g.preferences.get(visible.id, as_of=at)) is not None
        assert run(g.preferences.get(hidden.id, as_of=at)) is None
    replay = run(g.insert.facts({"preferences": batch}))
    assert replay.warnings == [] and [p.revision for p in replay.preferences] == [1, 1]


@pytest.mark.parametrize("reverse", [False, True])
@pytest.mark.parametrize("date, stored", [("2024-06-01", False), ("2099-01-01", False), ("2022-01-01", True)])
def test_one_insert_settles_an_undated_stance_using_its_stored_time_or_now(reverse, date, stored):
    g = new_graph()
    seed(g)
    pref = {"subject_entity": "person:soham", "key": "database", "value_entity": "company:neo4j"}
    if stored:
        run(g.insert.facts({"preferences": [{**pref, "event_time": "2020-01-01"}]}))
    avoided = {**pref, "stance": "disinterest", "event_time": date}
    batch = [avoided, pref] if reverse else [pref, avoided]
    result = run(g.insert.facts({"preferences": batch}))
    assert [w.code for w in result.warnings] == ["preference_superseded"]
    assert [p.stance for p in run(g.preferences.list("person:soham")).items] == [
        "disinterest" if stored else "preference"
    ]
    if stored or date == "2099-01-01":
        avoided_id = result.preferences[0 if reverse else 1].id
        assert run(g.preferences.get(avoided_id, as_of=date)) is not None
    else:
        assert [p.stance for p in result.preferences if p.is_current] == ["preference"]
    replay = run(g.insert.facts({"preferences": batch}))
    assert replay.warnings == [] and [p.revision for p in replay.preferences] == [1, 1]


def test_one_insert_breaks_only_folded_time_ties_by_last_position():
    g = new_graph()
    seed(g)
    pref = {"subject_entity": "person:soham", "value_entity": "company:neo4j"}
    avoided = {**pref, "stance": "disinterest"}
    dated = {**avoided, "event_time": "2024-06-01"}
    for key, batch, default, expected in (
        ("same", [{**pref, "event_time": dated["event_time"]}, dated], None, ["disinterest"]),
        ("default", [pref, dated], "2024-05-31T20:00:00-04:00", ["disinterest"]),
        ("none", [pref, avoided], None, ["disinterest"]),
        ("last", [pref, avoided, pref], None, ["preference"]),
        ("folded", [{**pref, "event_time": "2020-01-01"}, dated, pref], None, ["disinterest"]),
    ):
        facts = {"preferences": [{**p, "key": key} for p in batch]}
        result = run(g.insert.facts(facts, event_time=default))
        assert [p.stance for p in run(g.preferences.list("person:soham", key=key)).items] == expected
        assert [w.code for w in result.warnings] == (["preference_superseded"] if key == "folded" else [])
        if key != "folded":
            assert [p.stance for p in result.preferences] == expected
        replay = run(g.insert.facts(facts, event_time=default))
        assert replay.warnings == [] and all(p.revision == 1 for p in replay.preferences)


@pytest.mark.parametrize("reverse", [False, True])
@pytest.mark.parametrize(
    "liked, avoided, shown",
    [
        (2010, 2014, {2012: "preference", 2016: "disinterest"}),
        (2020, 2014, {2014: "disinterest", 2016: "preference", 2021: "preference"}),
        (2020, 2017, {2016: "preference", 2018: "disinterest", 2021: "preference"}),
    ],
)
def test_one_insert_ranks_a_stored_stance_by_the_time_it_moves_to(reverse, liked, avoided, shown):
    g = new_graph()
    seed(g)
    pref = {"subject_entity": "person:soham", "key": "database", "value_entity": "company:neo4j"}
    run(g.insert.facts({"preferences": [{**pref, "event_time": "2015-01-01"}]}))
    batch = [
        {**pref, "event_time": f"{liked}-01-01"},
        {**pref, "stance": "disinterest", "event_time": f"{avoided}-01-01"},
    ]
    facts = {"preferences": batch[::-1] if reverse else batch}
    result = run(g.insert.facts(facts))
    current = [p for p in result.preferences if p.is_current]
    assert [p.stance for p in current] == ["preference" if liked > avoided else "disinterest"]
    assert run(g.preferences.list("person:soham")).items == [as_read(p) for p in current]
    for year, stance in shown.items():
        at = f"{year}-06-01"
        assert [p.stance for p in result.preferences if run(g.preferences.get(p.id, as_of=at))] == [stance]
    replay = run(g.insert.facts(facts))
    assert replay.warnings == []
    assert [p.revision for p in replay.preferences] == [p.revision for p in result.preferences]


def test_one_insert_gives_a_tie_to_the_last_stance_when_it_moves_a_stored_one_back():
    g = new_graph()
    seed(g)
    pref = {"subject_entity": "person:soham", "value_entity": "company:neo4j"}
    for key, reverse in (("listed", False), ("reversed", True)):
        run(g.insert.facts({"preferences": [{**pref, "key": key, "event_time": "2015-01-01"}]}))
        batch = [{**pref, "key": key, "stance": s, "event_time": "2014-01-01"} for s in ("preference", "disinterest")]
        facts = {"preferences": batch[::-1] if reverse else batch}
        last = run(g.insert.facts(facts)).preferences[-1]
        assert last.is_current and last.stance == facts["preferences"][-1]["stance"]
        assert run(g.preferences.list("person:soham", key=key)).items == [as_read(last)]
        assert run(g.insert.facts(facts)).warnings == []


def test_one_insert_rechecks_value_warnings_with_one_look_and_the_same_reads_for_any_number(monkeypatch):
    reads = []
    for size in (8, 24):
        g = fresh_graph("prefs_recheck")
        tools = [{"type": "Tool", "name": f"T{i}"} for i in range(size + 1)]
        run(g.insert.facts({"entities": [{"type": "Person", "name": "Ann"}, *tools]}))
        slots = [{"subject_entity": "person:ann", "key": f"k{i}"} for i in range(size)]
        run(g.insert.facts({"preferences": [{**slot, "value_entity": f"tool:t{size}"} for slot in slots]}))
        batch = [
            {**slot, "value_entity": f"tool:t{i}", "stance": stance, "event_time": at}
            for i, slot in enumerate(slots)
            for stance, at in (("disinterest", "2020-01-01"), ("preference", "2024-01-01"))
        ]
        found = []

        async def insert(g=g, batch=batch, found=found):
            found.extend((await g.insert.facts({"preferences": batch})).warnings)

        reads.append([name for name, _ in store_calls(g, monkeypatch, insert)].count("match_edges"))
        codes = [w.code for w in found]
        assert codes.count("preference_superseded") == codes.count("preference_value_changed") == size
    assert reads[0] == reads[1] > 0
    looks = []

    class Looked:
        @property
        def id(self):
            looks.append(1)
            return "preference:seen"

    superseded = [w for w in found if w.code == "preference_superseded"]
    assert run(_ops.recheck_value_changes(g.store, g.namespace, [Looked()], superseded)) == superseded
    assert len(looks) == 1


def test_one_insert_replacing_a_source_keeps_the_older_stance_for_delete():
    g = new_graph()
    seed(g)
    pref = {"subject_entity": "person:soham", "key": "database", "value_entity": "company:neo4j"}
    liked = {**pref, "event_time": "2020-01-01"}
    avoided = {**pref, "stance": "disinterest", "event_time": "2024-06-01"}
    old = run(g.insert.text("old", source_id="note", facts={"preferences": [liked]})).preferences[0]
    replace = partial(
        g.insert.text, "new", source_id="note", replace_source=True, facts={"preferences": [avoided, liked]}
    )
    result = run(replace())
    assert [p.stance for p in result.preferences if p.is_current] == ["disinterest"]
    assert run(replace()).warnings == []
    assert all(len(run(g.preferences.versions(p.id))) == 1 for p in result.preferences)
    run(g.preferences.delete(result.preferences[0].id))
    assert [p.id for p in run(g.preferences.list("person:soham")).items] == [old.id]


def test_an_older_opposite_stance_arriving_late_is_written_as_history_and_keeps_the_newer_one_current():
    g = new_graph()
    seed(g)
    pref = {"subject_entity": "person:soham", "key": "database", "value_entity": "company:neo4j"}
    avoided = run(g.insert.facts({"preferences": [{**pref, "stance": "disinterest", "event_time": "2026-06-01"}]}))
    late = run(g.insert.facts({"preferences": [{**pref, "event_time": "2025-01-01"}]}))
    newest, liked = avoided.preferences[0], late.preferences[0]
    assert [w.code for w in late.warnings] == ["preference_superseded"]
    assert late.warnings[0].message.startswith(f"preference {liked.id} was superseded by {newest.id}")
    assert not liked.is_current and liked.invalidated_by == newest.id
    assert liked.invalidated_at == newest.event_time
    assert run(g.preferences.list("person:soham")).items == [as_read(newest)]
    assert "avoids Neo4j" in run(g.retrieve("Soham", as_of="2026-09-01")).context
    early = run(g.retrieve("Soham", as_of="2025-06-01")).context
    assert "prefers Neo4j" in early and "avoids Neo4j" not in early
    created = run(g.preferences.create("person:soham", "ide", "company:neo4j", event_time="2026-06-01"))
    older = run(
        g.preferences.create("person:soham", "ide", "company:neo4j", stance="disinterest", event_time="2025-01-01")
    )
    assert not older.is_current and older.invalidated_by == created.id
    assert [w.code for w in older.warnings] == ["preference_superseded"]


def test_preference_keys_that_differ_only_in_case_are_one_key():
    g = new_graph()
    seed(g)
    liked = run(g.preferences.create("person:soham", "Database", "company:neo4j"))
    avoided = run(g.preferences.create("person:soham", "DATABASE", "company:neo4j", stance="disinterest"))
    assert liked.key == avoided.key == "database"
    assert [w.code for w in avoided.warnings] == ["preference_superseded"]
    for key in ("database", "Database", "DATABASE"):
        assert [p.id for p in run(g.preferences.list("person:soham", key=key)).items] == [avoided.id]
    flipped = {"subject_entity": "person:soham", "key": "dataBase", "value_entity": "company:neo4j", "strength": 0.9}
    result = run(g.insert.facts({"preferences": [flipped]}))
    assert result.preferences[0].id == liked.id and [w.code for w in result.warnings] == ["preference_superseded"]
    assert preference_id("person:soham", "preference", "DATABASE", "company:neo4j") == liked.id


def test_correct_moves_a_preference_start_and_resettles_the_opposite_stance():
    g = new_graph()
    seed(g)
    liked = run(g.preferences.create("person:soham", "database", "company:neo4j", event_time="2020-01-01"))
    avoided = run(
        g.preferences.create("person:soham", "database", "company:neo4j", stance="disinterest", event_time="2022-01-01")
    )

    def context(when):
        return run(g.retrieve("Soham", as_of=when)).context

    fixed = run(g.preferences.correct(avoided.id, event_time="2025-01-01"))
    assert (fixed.preference.is_current, fixed.changed, len(fixed.preference.corrections)) == (True, [liked.id], 1)
    assert "prefers Neo4j" in context("2023-06-01") and "avoids Neo4j" in context("2026-06-01")
    early = run(g.preferences.correct(avoided.id, event_time="2019-01-01"))
    assert (early.preference.is_current, early.changed) == (False, sorted([liked.id, avoided.id]))
    assert run(g.preferences.get(liked.id)).is_current
    assert "prefers Neo4j" in context("2021-06-01")
    with pytest.raises(ValidationError) as err:
        run(g.preferences.correct(avoided.id, event_time="2018-01-01"))
    assert err.value.code == "preference_invalidated"


def test_correct_resettles_an_opposite_stance_with_custom_ids():
    g = new_graph()
    seed(g)
    args = ("person:soham", "database", "company:neo4j")
    liked = run(g.preferences.create(*args, id="preference:survey", event_time="2020-01-01"))
    avoided = run(g.preferences.create(*args, id="preference:review", stance="disinterest", event_time="2022-01-01"))
    later = run(g.preferences.correct(avoided.id, event_time="2025-01-01"))
    assert later.changed == [liked.id]
    repeated = run(g.preferences.correct(avoided.id, event_time="2025-01-01"))
    assert repeated.changed == [] and repeated.preference == later.preference
    assert "prefers Neo4j" in run(g.retrieve("Soham", as_of="2023-06-01")).context
    early = run(g.preferences.correct(avoided.id, event_time="2019-01-01"))
    assert early.changed == sorted([liked.id, avoided.id])
    assert early.preference.invalidated_by == liked.id
    assert early.preference.invalidated_at.year == 2020
    assert run(g.preferences.get(liked.id)).is_current
    assert run(g.preferences.get(avoided.id)) is None


def test_correct_resettles_all_matching_rivals_without_reviving_other_preferences():
    g = new_graph()
    seed(g)
    args = ("person:soham", "database", "company:neo4j")
    sourced = {
        "id": "preference:withdrawn",
        "subject_entity": args[0],
        "key": args[1],
        "value_entity": args[2],
        "event_time": "2018-01-01",
    }
    run(g.insert.facts({"preferences": [sourced]}, source_id="old-survey"))
    run(g.sources.retire("old-survey", at="2019-01-01"))
    withdrawn = run(g.preferences.versions(sourced["id"]))[0]
    first = run(g.preferences.create(*args, id="preference:z-first", event_time="2020-01-01"))
    second = run(g.preferences.create(*args, event_time="2021-01-01"))
    third = run(g.preferences.create(*args, id="preference:a-later", event_time="2021-06-01"))
    other_key = run(g.preferences.create(args[0], "editor", args[2], event_time="2020-01-01"))
    other_value = run(g.preferences.create(args[0], args[1], "company:hydradb", event_time="2020-01-01"))
    run(g.entities.create("Ann", "Person"))
    other_subject = run(g.preferences.create("person:ann", args[1], args[2], event_time="2020-01-01"))
    avoided = run(g.preferences.create(*args, stance="disinterest", event_time="2022-01-01"))

    fixed = run(g.preferences.correct(avoided.id, event_time="2019-06-01"))
    assert fixed.changed == sorted([first.id, second.id, third.id, avoided.id])
    assert (fixed.preference.invalidated_by, fixed.preference.invalidated_at.year) == (first.id, 2020)
    assert run(g.preferences.get(avoided.id)) is None
    for item in (first, second, third, other_key, other_value, other_subject):
        assert run(g.preferences.get(item.id)).is_current
    assert run(g.preferences.versions(withdrawn.id))[0] == withdrawn
    context = run(g.retrieve("Soham", as_of="2023-01-01")).context
    assert "prefers Neo4j" in context and "avoids Neo4j" not in context


def test_an_insert_that_restates_a_corrected_preference_start_keeps_the_correction():
    g = new_graph()
    seed(g)

    def state(start, **fields):
        row = {"subject_entity": "person:soham", "key": "database", "value_entity": "company:neo4j", **fields}
        return run(g.insert.facts({"preferences": [{**row, "event_time": start}]})).preferences[0]

    liked = state("2022-01-01")
    fixed = run(g.preferences.correct(liked.id, event_time="2025-01-01")).preference.event_time
    again = state("2022-01-01")
    assert (again.revision, again.event_time, again.outcome) == (1, fixed, "unchanged")
    stronger = state("2022-01-01", strength=0.9)
    assert (stronger.revision, stronger.event_time) == (2, fixed)
    assert state("2022-01-01").revision == 2
    assert state("2023-01-01").event_time.year == 2023


@pytest.mark.skipif(not AUTO_COMMIT, reason="only an auto-commit store leaves the gap between retire and revive")
def test_correct_again_with_the_same_time_finishes_a_preference_cut_after_retiring_it_before_its_rival(monkeypatch):
    g = new_graph()
    seed(g)
    liked = run(g.preferences.create("person:soham", "database", "company:neo4j", event_time="2020-01-01"))
    avoided = run(
        g.preferences.create("person:soham", "database", "company:neo4j", stance="disinterest", event_time="2022-01-01")
    )
    original, calls = g.store.create_edges, []

    async def retire_then_drop(ns, from_label, to_label, rows):
        calls.append(rows)
        if len(calls) == 2:
            await original(ns, from_label, to_label, [r for r in rows if r[3].get("is_current") is False])
            raise ConnectionError("dropped")
        return await original(ns, from_label, to_label, rows)

    with monkeypatch.context() as patch:
        patch.setattr(g.store, "create_edges", retire_then_drop)
        with pytest.raises(ConnectionError):
            run(g.preferences.correct(avoided.id, event_time="2019-01-01"))
    assert [run(g.preferences.get(p.id)) for p in (liked, avoided)] == [None, None]
    retry = run(g.preferences.correct(avoided.id, event_time="2019-01-01"))
    assert (retry.preference.is_current, retry.changed) == (False, sorted([liked.id, avoided.id]))
    assert run(g.preferences.get(liked.id)).is_current
    assert "prefers Neo4j" in run(g.retrieve("Soham", as_of="2023-06-01")).context


@pytest.mark.skipif(not AUTO_COMMIT, reason="only an auto-commit store leaves the gap between retiring and reviving")
def test_correct_same_time_finishes_an_interrupted_multi_rival_correction(monkeypatch):
    g = new_graph()
    seed(g)
    args = ("person:soham", "database", "company:neo4j")
    first = run(g.preferences.create(*args, id="preference:first", event_time="2020-01-01"))
    second = run(g.preferences.create(*args, id="preference:second", event_time="2021-01-01"))
    avoided = run(g.preferences.create(*args, stance="disinterest", event_time="2022-01-01"))
    original, calls = g.store.create_edges, []

    async def retire_and_revive_first(ns, from_label, to_label, rows):
        calls.append(rows)
        if len(calls) == 2:
            await original(
                ns, from_label, to_label, [r for r in rows if r[3].get("is_current") is False or r[3]["id"] == first.id]
            )
            raise ConnectionError("dropped")
        return await original(ns, from_label, to_label, rows)

    with monkeypatch.context() as patch:
        patch.setattr(g.store, "create_edges", retire_and_revive_first)
        with pytest.raises(ConnectionError):
            run(g.preferences.correct(avoided.id, event_time="2019-01-01"))
    assert run(g.preferences.get(first.id)).is_current
    assert run(g.preferences.get(second.id)) is None
    with pytest.raises(ValidationError):
        run(g.preferences.correct(avoided.id, event_time="2018-01-01"))
    retry = run(g.preferences.correct(avoided.id, event_time="2019-01-01"))
    assert retry.changed == [second.id]
    assert retry.preference.invalidated_by == first.id
    assert run(g.preferences.get(second.id)).is_current
    assert len(run(g.preferences.versions(first.id))) == 2


def test_correct_sets_a_decision_time_and_needs_one():
    g = new_graph()
    seed(g)
    trace = run(g.decisions.create(title="Pick a database", event_time="2022-01-01"))
    fixed = run(g.decisions.correct(trace.id, event_time="2021-01-01"))
    assert fixed.event_time.year == 2021
    with pytest.raises(ValidationError, match="needs event_time") as err:
        run(g.decisions.correct(trace.id, event_time=None))
    assert err.value.field == "event_time"


@pytest.mark.parametrize("revision", [1, 2])
def test_correct_any_revision_keeps_the_opposite_stance_retired_from_the_preference_start(revision):
    g = new_graph()
    seed(g)
    liked = run(g.preferences.create("person:soham", "database", "company:neo4j", event_time="2020-01-01"))
    avoided = run(
        g.preferences.create("person:soham", "database", "company:neo4j", stance="disinterest", event_time="2022-01-01")
    )
    run(g.preferences.update(avoided.id, properties={"why": "cost"}, event_time="2023-01-01"))
    moved = {1: "2021-01-01", 2: "2024-01-01"}[revision]
    fixed = run(g.preferences.correct(avoided.id, event_time=moved, revision=revision))
    assert fixed.changed == ([liked.id] if revision == 1 else [])

    def stances(year):
        context = run(g.retrieve("Soham", as_of=f"{year}-06-01")).context
        return ("prefers Neo4j" in context, "avoids Neo4j" in context)

    start = 2021 if revision == 1 else 2022
    assert [stances(y) for y in (2020, start, 2023, 2025)] == [(True, False)] + [(False, True)] * 3


def test_many_preferences_are_written_together_as_one_at_a_time_writes_them(monkeypatch):
    def wants(i, key, value, stance="preference", **fields):
        ends = {"subject_entity": f"person:p{i}", "key": key, "value_entity": f"person:p{value}"}
        return {**ends, "stance": stance, **fields}

    def graph(size):
        g = fresh_graph("prefs_batch")
        run(g.insert.facts({"entities": [{"type": "Person", "name": f"P{i}"} for i in range(size + 6)]}))
        old = [wants(i, "lead", i + 1) for i in range(size)]
        against = [wants(i, "peer", 5, "disinterest", event_time=f"202{i}-01-01") for i in (1, 3)]
        run(g.insert.facts({"preferences": [*old, *against]}))
        return g

    def batch(size):
        return [
            *(wants(i, "lead", i + 1, strength=0.5) for i in range(size)),
            *(wants(i, "lead", i + 2, about_entity="person:p0") for i in range(size)),
            *(wants(i, f"topic{i}", i + 3, properties={"i": i}) for i in range(size)),
        ]

    facts = [*batch(6), *(wants(i, "peer", value, event_time="2022-01-01") for i in (1, 3) for value in (4, 5))]
    ids = [preference_id(p["subject_entity"], p["stance"], p["key"], p["value_entity"]) for p in facts]

    def written(parts):
        g = graph(6)
        warnings = [w for part in parts for w in run(g.insert.facts({"preferences": part})).warnings]
        kept = {"revision", "is_current", "strength", "about_entity", "properties", "invalidated_by"}
        versions = {pid: [v.model_dump(include=kept) for v in run(g.preferences.versions(pid))] for pid in ids}
        return versions, [(w.code, w.message) for w in warnings]

    together = written([facts])
    assert together == written([[fact] for fact in facts])
    assert [code for code, _ in together[1]].count("preference_superseded") == 2
    counts = []
    for size in (8, 24):
        g = graph(size)
        counts.append(len(store_calls(g, monkeypatch, partial(g.insert.facts, {"preferences": batch(size)}))))
    assert counts[0] == counts[1]


def _state_stance(g, stance, year, strength=None):
    """Insert one stance on Core's chat tool as its own source.

    @param g (SyncSelfGraph): the graph.
    @param stance (str): preference or disinterest.
    @param year (int): the year it holds from.
    @param strength (float | None): how strong it is, or None to leave it out.
    @return (InsertResult): the insert's result.
    """
    pref = {"subject_entity": "team:core", "key": "chat", "value_entity": "tool:slack", "stance": stance}
    facts = {"preferences": [{**pref, "event_time": f"{year}-01-01", "strength": strength}]}
    return run(g.insert.facts(facts, source_id=f"note-{stance}-{year}"))


def test_an_opposite_stance_ends_where_the_restated_one_starts():
    team = {"entities": [{"type": "Team", "name": "Core"}, {"type": "Tool", "name": "Slack"}]}
    liked, avoided = (preference_id("team:core", s, "chat", "tool:slack") for s in ("preference", "disinterest"))
    for order in ((2018, 2022, 2020), (2020, 2022, 2018), (2022, 2018, 2020), (2018, 2022, 2018)):
        g = fresh_graph("prefs")
        run(g.insert.facts(team))
        written = []
        for index, year in enumerate(order):
            stance = "preference" if year == 2018 and order.index(year) == index else "disinterest"
            written.append(_state_stance(g, stance, year).created_at)

        read = {"as_of": "2021-01-01"}
        context = run(g.retrieve("what does Core think of Slack", **read)).context
        assert "Core avoids Slack" in context and "Core prefers Slack" not in context, order
        assert run(g.preferences.get(avoided, **read)) is not None, order
        assert run(g.preferences.get(liked, **read)) is None, order
        if order == (2018, 2022, 2020):
            assert run(g.preferences.get(liked, known_at=written[1], **read)) is not None

    g = fresh_graph("prefs")
    run(g.insert.facts(team))
    for stance, year in (("disinterest", 2022), ("preference", 2018), ("disinterest", 2019), ("preference", 2021)):
        _state_stance(g, stance, year)
    assert [p.id for p in run(g.preferences.list()).items] == [avoided]
    assert run(g.preferences.get(liked, as_of="2020-01-01")) is None


def test_opposite_stances_restated_across_revisions_hold_one_at_a_time():
    liked, avoided = (preference_id("team:core", s, "chat", "tool:slack") for s in ("preference", "disinterest"))
    team = {"entities": [{"type": "Team", "name": "Core"}, {"type": "Tool", "name": "Slack"}]}
    g = fresh_graph("prefs")
    run(g.insert.facts(team))
    for stance, year in (("preference", 2018), ("disinterest", 2022), ("preference", 2024)):
        _state_stance(g, stance, year)
    _state_stance(g, "disinterest", 2020, 0.5)

    def held(**read):
        return [p for p in (liked, avoided) if run(g.preferences.get(p, **read)) is not None]

    assert [held(as_of=f"{year}-06-01") for year in (2019, 2021, 2023, 2025)] == [
        [liked],
        [avoided],
        [avoided],
        [liked],
    ]

    def said(start, end):
        found = run(g.retrieve("what does Core think of Slack", valid_from=start, valid_to=end)).context
        return [word for word in ("prefers", "avoids") if f"Core {word} Slack" in found]

    assert said("2021-01-01", "2022-01-01") == ["avoids"]
    assert said("2019-01-01", "2021-01-01") == ["prefers", "avoids"]
    assert said("2023-01-01", "2025-01-01") == ["prefers", "avoids"]


def test_dated_stance_restatement_matches_chronological_order():
    team = {"entities": [{"type": "Team", "name": "Core"}, {"type": "Tool", "name": "Slack"}]}
    notes = [("preference", 2021), ("disinterest", 2012), ("disinterest", 2017), ("preference", 2015)]
    orders = [
        notes,
        sorted(notes, key=lambda n: n[1]),
        [("preference", 2021), ("disinterest", 2012), ("preference", 2015), ("disinterest", 2017)],
    ]
    for order in orders:
        g = fresh_graph("prefs")
        run(g.insert.facts(team))
        for stance, year in order:
            _state_stance(g, stance, year)

        at_2018 = run(g.retrieve("what does Core think of Slack", as_of="2018-06-01")).context
        assert "Core avoids Slack (chat)" in at_2018, order
        assert "Core prefers Slack (chat)" not in at_2018, order

        seen = []
        for year in (2013, 2016, 2018, 2022):
            context = run(g.retrieve("what does Core think of Slack", as_of=f"{year}-06-01")).context
            seen.append([w for w in ("prefers", "avoids") if f"Core {w} Slack (chat)" in context])
        assert seen == [["avoids"], ["prefers"], ["avoids"], ["prefers"]], order


def test_stance_reconciliation_preserves_payloads_custom_ids_corrections_and_retirements():
    team = {"entities": [{"type": "Team", "name": "Core"}, {"type": "Tool", "name": "Slack"}]}
    liked, avoided = (preference_id("team:core", s, "chat", "tool:slack") for s in ("preference", "disinterest"))
    notes = [("preference", 2021), ("disinterest", 2012), ("disinterest", 2017), ("preference", 2015)]

    def put(g, source_id, stance, year=None, **extra):
        pref = {"subject_entity": "team:core", "key": "chat", "value_entity": "tool:slack", "stance": stance, **extra}
        if year is not None:
            pref["event_time"] = f"{year}-01-01"
        return run(g.insert.facts({"preferences": [pref]}, source_id=source_id))

    g = fresh_graph("prefs")
    run(g.insert.facts(team))
    put(g, "p15", "preference", 2015, strength=0.2)
    put(g, "p21", "preference", 2021, strength=0.9)
    put(g, "d12", "disinterest", 2012)
    put(g, "d17", "disinterest", 2017)
    assert run(g.preferences.get(liked, as_of="2016-06-01")).strength == 0.2
    assert run(g.preferences.get(liked, as_of="2022-06-01")).strength == 0.9

    g = fresh_graph("prefs")
    run(g.insert.facts(team))
    for pid, years in (("preference:a", (2012, 2017)), ("preference:b", (2015, 2021))):
        for year in years:
            put(g, f"{pid}-{year}", "preference", year, id=pid)
    assert {p.id for p in run(g.preferences.list("team:core")).items} == {"preference:a", "preference:b"}

    g = fresh_graph("prefs")
    run(g.insert.facts(team))
    for stance, year in notes:
        _state_stance(g, stance, year)
    run(g.sources.retire("note-preference-2015"))
    run(g.sources.retire("note-preference-2021"))
    _state_stance(g, "disinterest", 2014)
    assert run(g.preferences.get(liked)) is None

    g = fresh_graph("prefs")
    run(g.insert.facts(team))
    for stance, year in notes:
        _state_stance(g, stance, year)
    put(g, "fresh-undated", "disinterest")
    _state_stance(g, "preference", 2014)
    assert [p.id for p in run(g.preferences.list("team:core")).items] == [avoided]

    g = fresh_graph("prefs")
    run(g.insert.facts(team))
    for stance, year in notes:
        _state_stance(g, stance, year)
    run(g.preferences.correct(liked, event_time="2023-01-01"))
    _state_stance(g, "disinterest", 2022)
    ctx_2021 = run(g.retrieve("what does Core think of Slack", as_of="2021-06-01")).context
    assert "Core avoids Slack (chat)" in ctx_2021 and "Core prefers Slack (chat)" not in ctx_2021

    g = fresh_graph("prefs")
    run(g.insert.facts(team))
    for i, (stance, year, strength) in enumerate(
        (
            ("disinterest", 2018, 0.5),
            ("disinterest", 2019, 0.1),
            ("preference", 2013, 0.5),
            ("preference", 2014, 0.5),
        )
    ):
        put(g, f"dup-{i}", stance, year, strength=strength)
    listed = run(g.preferences.list("team:core")).items
    assert [(p.stance, p.event_time.year, p.strength) for p in listed] == [("disinterest", 2019, 0.1)]
