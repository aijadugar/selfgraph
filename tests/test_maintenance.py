import logging
import time
from datetime import datetime, timedelta, timezone

import pytest
from helpers import (
    cli,
    create_entities,
    cut_store_write,
    employment_graph,
    fresh_graph,
    kuzu_main,
    make_store,
    mcp_session,
    new_graph,
    run,
    t_entities,
    unique_ns,
    utc,
    works_at,
)

from selfgraph import EntityType, EvidenceInput, RelationType, Schema, SyncSelfGraph, ValidationError, _ops
from selfgraph import _maintenance as _m
from selfgraph._maintenance import relevance_score

T0 = utc(2026)


def _later(days):
    return datetime.now(timezone.utc) + timedelta(days=days)


def test_relevance_formula():
    assert relevance_score([T0], T0, 30, 0) == 0.5
    assert relevance_score([T0, None], T0 + timedelta(days=30), 30, 1) == 0.375
    assert relevance_score([T0 - timedelta(days=60), T0], T0 + timedelta(days=60), 30, 3) == 0.21875
    assert relevance_score([T0 + timedelta(days=5)], T0, 30, 0) == 0.5
    assert relevance_score([T0], T0, 30, 63) == 0.992188
    assert relevance_score([datetime(2026, 1, 1)], T0 + timedelta(days=10), 7, 2) == 0.309582
    assert relevance_score([T0], T0, 30, 999_998) == 0.999999
    assert relevance_score([T0], T0, 0.25, 999_999_999) == 0.999999


def test_decay_scores_in_place_and_is_idempotent():
    g = fresh_graph("mt")
    run(g.entities.create("A", "T", id="t:a", properties={"k": 1}))
    t_entities(g, "b", "c")
    rel = run(g.relations.create("t:a", "KNOWS", "t:b", evidence=[EvidenceInput(source_id="s1")]))
    run(g.relations.create("t:a", "LIKES", "t:c"))
    at = _later(0)

    dry = run(g.maintenance.decay(now=at))
    assert dry.dry_run and dry.updated_entities == dry.updated_relations == 0
    assert run(g.entities.get("t:a")).relevance is None

    before = run(g.entities.get("t:a"))
    result = run(g.maintenance.decay(now=at, dry_run=False))
    assert result.entities == dry.entities and result.relations == dry.relations
    assert (result.updated_entities, result.updated_relations) == (3, 2)
    expected = relevance_score([before.created_at, before.updated_at], at, 30, 2)
    assert result.entities["t:a"] == expected

    a = run(g.entities.get("t:a"))
    assert a.relevance == expected and a.relevance_at == at
    assert a.updated_at == before.updated_at and a.properties == {"k": 1}
    stored = run(g.relations.get(rel.id))
    assert stored.revision == 1 and stored.relevance == result.relations[rel.id]
    assert stored.relevance == relevance_score([rel.created_at], at, 30, 1)
    assert len(run(g.relations.versions(rel.id))) == 1

    again = run(g.maintenance.decay(now=at, dry_run=False))
    assert (again.updated_entities, again.updated_relations) == (0, 0)
    assert again.entities == result.entities

    run(g.entities.update("t:a", properties={"k": 2}))
    assert run(g.entities.get("t:a")).relevance == expected


def test_decay_counts_a_self_relation_once_toward_degree():
    g = fresh_graph("mt")
    t_entities(g, "a", "b")
    run(g.relations.create("t:a", "KNOWS", "t:a"))
    run(g.relations.create("t:a", "KNOWS", "t:b"))
    at = _later(0)
    a = run(g.entities.get("t:a"))
    scores = run(g.maintenance.decay(now=at)).entities
    assert scores["t:a"] == relevance_score([a.created_at, a.updated_at], at, 30, 2)


def test_maintenance_rejects_bad_arguments():
    g = fresh_graph("mt")
    for bad in (0, -1, float("inf"), True, "30"):
        with pytest.raises(ValidationError):
            run(g.maintenance.decay(half_life_days=bad))
    with pytest.raises(ValidationError):
        run(g.maintenance.decay(dry_run="no"))
    with pytest.raises(ValidationError, match=r"^now \d{4}-\d\d-\d\dT[\d:.]+Z is in the future"):
        run(g.maintenance.decay(now=_later(1)))
    for kwargs in ({}, {"types": ["Temp"]}, {"dry_run": False}):
        with pytest.raises(ValidationError):
            run(g.maintenance.prune(**kwargs))
    with pytest.raises(ValidationError):
        run(g.maintenance.prune(older_than=_later(0.0005), dry_run="false"))
    with pytest.raises(ValidationError, match="older_than .* is in the future"):
        run(g.maintenance.prune(older_than=_later(1)))
    for bad in (-1, 1.5):
        with pytest.raises(ValidationError, match="min_relevance must be between 0 and 1"):
            run(g.maintenance.prune(min_relevance=bad))


def test_retrieval_ties_break_on_relevance_only_after_decay():
    g = fresh_graph("mt")
    run(g.entities.create("Acme Red", "Org", id="org:a"))
    run(g.entities.create("Acme Tan", "Org", id="org:z"))
    for name in ("x", "y", "w"):
        run(g.entities.create(name.upper(), "Thing", id=f"thing:{name}"))
        run(g.relations.create("org:z", "OWNS", f"thing:{name}"))
    plain = run(g.retrieve("acme", k=2, depth=0))
    assert [s.id for s in plain.seeds] == ["org:a", "org:z"]
    assert plain.seeds[0].score == plain.seeds[1].score
    assert run(g.retrieve("acme", k=2, depth=0)) == plain

    run(g.maintenance.decay(now=_later(0), dry_run=False))
    decayed = run(g.retrieve("acme", k=2, depth=0))
    assert [s.id for s in decayed.seeds] == ["org:z", "org:a"]
    assert [s.score for s in decayed.seeds] == [s.score for s in plain.seeds]


def _cascading(g):
    create_entities(g, "Person:Keep", "Temp:X", "Temp:Y")
    uses = run(g.relations.create("person:keep", "USES", "temp:x", evidence=[EvidenceInput(source_id="s", quote="q")]))
    link = run(g.relations.create("temp:x", "LINKS", "temp:y"))
    run(g.relations.update(link.id, set_properties={"v": 2}))
    run(g.preferences.create("person:keep", "tool", "person:keep", about_entity="temp:x"))
    run(g.preferences.create("temp:y", "tool", "person:keep"))
    run(
        g.decisions.create(
            "Keep", steps=[], id="decision:keep", alternative_entities=["temp:x", "temp:y", "person:keep"]
        )
    )
    run(g.decisions.create("Gone", steps=[link.id], id="decision:gone"))
    return uses, link


def _state(g):
    pref = run(g.preferences.list(subject_entity="person:keep")).items[0]
    return (
        [e.id for e in run(g.entities.list()).items],
        [(r.from_entity, r.type, r.to_entity) for r in run(g.relations.list()).items],
        [d.id for d in run(g.decisions.list()).items],
        run(g.decisions.get("decision:keep")).alternative_entities,
        (pref.about_entity, pref.revision),
        run(g.store.match_nodes(g.namespace, "Evidence")),
    )


def test_prune_dry_run_then_apply_matches_deleting_entities_one_by_one(caplog):
    one = fresh_graph("mt")
    _cascading(one)
    run(one.preferences.create("person:keep", "pick", "temp:y", about_entity="temp:x"))
    counts = {"warnings": []}
    for eid in ("temp:x", "temp:y"):
        for key, value in run(one.entities.delete(eid)).model_dump().items():
            if key == "warnings":
                assert value == []
            else:
                counts[key] = counts.get(key, 0) + value
    batched = fresh_graph("mt")
    uses, link = _cascading(batched)
    run(batched.preferences.create("person:keep", "pick", "temp:y", about_entity="temp:x"))
    cutoff = _later(0.0005)
    plan = run(batched.maintenance.prune(older_than=cutoff, types=["Temp"]))
    assert plan.dry_run and plan.entity_ids == ["temp:x", "temp:y"]
    assert plan.relation_ids == sorted([uses.id, link.id])
    assert plan.deleted is None and "deleted" not in plan.model_dump()
    assert run(batched.entities.get("temp:x")) is not None
    narrow = run(batched.maintenance.prune(older_than=T0, types=["Temp"]))
    assert narrow.entity_ids == [] and narrow.relation_ids == []
    with caplog.at_level(logging.INFO, logger="selfgraph"):
        done = run(batched.maintenance.prune(older_than=cutoff, types=["Temp"], dry_run=False))
    assert "pruned 2 entities and 2 relations" in caplog.text
    assert [r.levelname for r in caplog.records] == ["INFO"]
    assert (done.entity_ids, done.relation_ids) == (plan.entity_ids, plan.relation_ids)
    assert done.deleted.model_dump() == counts
    assert counts == {
        "warnings": [],
        "deleted_entities": 2,
        "deleted_relation_versions": 3,
        "deleted_decisions": 1,
        "deleted_preference_versions": 2,
        "restored_relations": 0,
    }
    assert _state(batched) == _state(one)
    assert _state(one)[:5] == (["person:keep"], [], ["decision:keep"], ["person:keep"], (None, 2))


def test_prune_by_relevance_skips_unscored_items_and_filters_by_type():
    g = fresh_graph("mt")
    uses, _ = _cascading(g)
    assert run(g.maintenance.prune(min_relevance=1.0)).entity_ids == []
    run(g.maintenance.decay(now=_later(0), half_life_days=1e-9, dry_run=False))
    run(g.entities.create("Fresh", "Person", id="person:fresh"))
    plan = run(g.maintenance.prune(min_relevance=0.01, relation_types=["USES"]))
    assert plan.entity_ids == [] and plan.relation_ids == [uses.id]
    done = run(g.maintenance.prune(min_relevance=0.01, dry_run=False))
    assert "person:fresh" not in done.entity_ids
    assert run(g.entities.get("person:fresh")) is not None
    assert run(g.entities.get("person:keep")) is None
    g = fresh_graph("mt")
    create_entities(g, "Thing:X", "Thing:Y", "Gadget:Z")
    gadget = run(g.relations.create("thing:x", "GADGET", "thing:y"))
    cutoff = _later(0.0005)
    by_type = run(g.maintenance.prune(older_than=cutoff, types=["Gadget"]))
    assert (by_type.entity_ids, by_type.relation_ids) == (["gadget:z"], [])
    by_rel = run(g.maintenance.prune(older_than=cutoff, relation_types=["gadget"]))
    assert (by_rel.entity_ids, by_rel.relation_ids) == ([], [gadget.id])


def test_prune_relation_type_alias_matches_canonical_type():
    schema = Schema(
        entities=[EntityType(name="Person"), EntityType(name="Company")],
        relations=[RelationType(type="WORKS_AT", aliases=["employed_by"])],
    )
    g = fresh_graph("mt", schema=schema)
    person = run(g.entities.create("Alice", "Person"))
    company = run(g.entities.create("Acme", "Company"))
    relation = run(g.relations.create(person.id, "employed_by", company.id))
    run(g.maintenance.decay(now=_later(0), half_life_days=1e-9, dry_run=False))

    by_alias = run(g.maintenance.prune(min_relevance=1.0, relation_types=["employed_by"]))
    by_canonical = run(g.maintenance.prune(min_relevance=1.0, relation_types=["WORKS_AT"]))
    assert by_alias.relation_ids == [relation.id]
    assert by_canonical.relation_ids == [relation.id]


def test_prune_types_ignore_case_and_match_schema_aliases():
    g = fresh_graph("mt", schema={"entities": [{"name": "Company", "aliases": ["org"]}, {"name": "Person"}]})
    run(g.entities.create("Acme", "Company"))
    run(g.entities.create("Ann", "Person"))
    cutoff = _later(0.0005)
    for types in (["Company"], ["company"], ["COMPANY"], ["org"]):
        assert run(g.maintenance.prune(older_than=cutoff, types=types)).entity_ids == ["company:acme"]


def test_dedupe_relations_merges_duplicates_into_the_lowest_id(caplog):
    g = fresh_graph("mt")
    t_entities(g, "a", "b")
    one, two = EvidenceInput(source_id="s1", quote="one"), EvidenceInput(source_id="s2", quote="two")
    run(g.relations.create("t:a", "knows", "t:b", id="relation:x1", properties={"w": 1, "k": True}, evidence=[one]))
    x2 = {"w": 2, "only2": "y"}
    run(
        g.relations.create(
            "t:a", "KNOWS", "t:b", id="relation:x2", properties=x2, event_time=utc(2021), evidence=[two, one]
        )
    )
    run(g.relations.update("relation:x2", set_properties={"v": 2}))
    run(g.relations.create("t:a", "KNOWS", "t:b", id="relation:x4", properties={"only2": "z"}, event_time=utc(2020)))
    run(g.relations.create("t:b", "KNOWS", "t:a", id="relation:x3"))
    dec = run(g.decisions.create("D", steps=["relation:x2", "relation:x3"], id="decision:d"))

    plan = run(g.maintenance.dedupe_relations())
    assert plan.dry_run
    [group] = plan.groups
    assert (group.survivor, group.duplicates, group.type) == ("relation:x1", ["relation:x2", "relation:x4"], "KNOWS")
    assert group.versions_lost == {"relation:x2": 2, "relation:x4": 1}
    assert group.conflicts == {"relation:x2": ["w"], "relation:x4": ["only2"]}
    assert "lowest relation id" in plan.note and "versions_lost" in plan.note
    assert run(g.relations.get("relation:x2")) is not None

    with caplog.at_level(logging.INFO, logger="selfgraph"):
        done = run(g.maintenance.dedupe_relations(dry_run=False))
    assert "deduplicated 1 relation groups" in caplog.text
    assert [r.levelname for r in caplog.records] == ["INFO"]
    assert done.groups[0].conflicts == group.conflicts
    assert done.deleted.deleted_relation_versions == 3 and done.deleted.deleted_decisions == 0
    assert run(g.relations.get("relation:x2")) is None
    survivor = run(g.relations.get("relation:x1"))
    assert survivor.properties == {"w": 1, "k": True, "only2": "y", "v": 2}
    assert (survivor.source_count, survivor.event_time) == (2, utc(2020))
    evidence = run(g.relations.evidence("relation:x1"))
    assert sorted((e.source_id, e.quote) for e in evidence.items) == [("s1", "one"), ("s2", "two")]
    assert [s.relation_id for s in run(g.decisions.get(dec.id)).steps] == ["relation:x1", "relation:x3"]
    again = run(g.maintenance.dedupe_relations())
    assert (again.groups, again.note) == ([], None)


def test_maintenance_skips_relations_a_contradiction_invalidated():
    g = employment_graph("mt", contradiction="supersede")
    acme, globex = (
        run(g.insert.facts({"relations": [works_at(c, year)]})).relations[0].id
        for c, year in (("acme", 2020), ("globex", 2021))
    )
    decay = run(g.maintenance.decay(now=_later(0), dry_run=False))
    assert list(decay.relations) == [globex]
    assert decay.updated_relations == 1
    assert run(g.maintenance.dedupe_relations()).groups == []
    plan = run(g.maintenance.prune(older_than=_later(0.0005), relation_types=["WORKS_AT"]))
    assert plan.relation_ids == [globex]
    run(g.maintenance.prune(older_than=_later(0.0005), relation_types=["WORKS_AT"], dry_run=False))
    assert [r.id for r in run(g.relations.list(include_invalidated=True)).items] == [acme]


def _history_graph():
    g = employment_graph("mt", contradiction="supersede")
    rels = [
        run(g.insert.facts({"relations": [works_at(c, y)]})).relations[0].id
        for c, y in (("acme", 2020), ("globex", 2021))
    ]
    create_entities(g, "Person:Bo", "Person:Cy")
    rels += [run(g.relations.create("person:ann", "KNOWS", f"person:{p}")).id for p in ("bo", "cy")]
    for rid in rels[1:]:
        for v in (1, 2):
            run(g.relations.update(rid, set_properties={"v": v}))
    return g


def _history(g):
    edges = [
        r
        for r in run(g.export_snapshot(allow_inconsistent=True))
        if r.kind == "edge" and r.type in ("KNOWS", "WORKS_AT")
    ]
    return sorted((e.props["id"], e.props["revision"], e.props.get("is_current")) for e in edges)


def test_a_history_prune_cut_off_at_any_write_keeps_current_facts_and_a_retry_finishes_it(monkeypatch):
    g = _history_graph()
    current = [e for e in _history(g) if e[2]]
    with cut_store_write(g, monkeypatch) as writes:
        run(g.maintenance.prune(retired_before=_later(0.0005), dry_run=False))
    whole = _history(g)
    assert whole == current
    for cut in range(len(writes)):
        g = _history_graph()
        with cut_store_write(g, monkeypatch, cut), pytest.raises(ConnectionError):
            run(g.maintenance.prune(retired_before=_later(0.0005), dry_run=False))
        assert [e for e in _history(g) if e[2]] == current, f"cut at write {cut}: {writes[cut]}"
        run(g.maintenance.prune(retired_before=_later(0.0005), dry_run=False))
        assert _history(g) == whole, f"cut at write {cut}: {writes[cut]}"


def test_prune_compacts_retired_history_and_removes_orphans(capsys):
    g = employment_graph("mt", contradiction="supersede")
    acme, globex = (
        run(g.insert.facts({"relations": [works_at(c, year)]})).relations[0].id
        for c, year in (("acme", 2020), ("globex", 2021))
    )
    for v in (1, 2):
        run(g.relations.update(globex, set_properties={"v": v}))
    run(g.entities.create("Lonely", "Person"))
    run(g.entities.create("Liked", "Company"))
    run(g.preferences.create("person:ann", "tool", "company:liked"))
    cutoff = _later(0.0005)
    plan = run(g.maintenance.prune(retired_before=cutoff))
    assert (plan.entity_ids, plan.relation_ids, plan.retired_versions) == ([], [acme], {globex: 2})
    assert run(g.maintenance.prune(retired_before=T0)).retired_versions == {}
    assert run(g.maintenance.prune(retired_before=cutoff, relation_types=["KNOWS"])).relation_ids == []
    orphans = cli(g, ["maintenance", "prune", "--orphaned"], capsys)
    assert (orphans["entity_ids"], orphans["relation_ids"]) == (["company:acme", "person:lonely"], [acme])
    assert run(g.maintenance.prune(orphaned=True, older_than=T0)).entity_ids == []
    done = run(g.maintenance.prune(retired_before=cutoff, dry_run=False))
    assert (done.relation_ids, done.retired_versions, done.deleted.deleted_relation_versions) == (
        [acme],
        {globex: 2},
        3,
    )
    assert [r.id for r in run(g.relations.list(include_invalidated=True)).items] == [globex]
    assert [(v.revision, v.properties) for v in run(g.relations.versions(globex))] == [(3, {"v": 2})]
    done = run(g.maintenance.prune(orphaned=True, dry_run=False))
    assert done.entity_ids == ["company:acme", "person:lonely"]
    assert run(g.entities.get("company:liked")) is not None
    with pytest.raises(ValidationError, match="prune needs min_relevance, older_than, orphaned, or retired_before"):
        run(g.maintenance.prune(types=["Person"]))


def test_prune_lists_retired_relations_an_orphaned_endpoint_takes():
    g = employment_graph("mt", contradiction="supersede")
    acme = run(g.insert.facts({"relations": [works_at("acme", 2020)]})).relations[0].id
    run(g.insert.facts({"relations": [works_at("globex", 2021)]}))
    cutoff = _later(0.0005)
    plan = run(g.maintenance.prune(retired_before=cutoff, orphaned=True))
    done = run(g.maintenance.prune(retired_before=cutoff, orphaned=True, dry_run=False))
    for result in (plan, done):
        assert (result.entity_ids, result.relation_ids, result.retired_versions) == (["company:acme"], [acme], {})
    assert done.deleted.deleted_relation_versions == 1


def test_history_prune_keeps_a_retired_relation_a_decision_uses_as_a_step():
    g = employment_graph("mt", contradiction="supersede")
    acme, globex = (
        run(g.insert.facts({"relations": [works_at(c, year)]})).relations[0].id
        for c, year in (("acme", 2020), ("globex", 2021))
    )
    dec = run(g.decisions.create("Move to Globex", steps=[acme, globex], actor_entity="person:ann"))
    cutoff = _later(0.0005)
    plan = run(g.maintenance.prune(retired_before=cutoff, orphaned=True))
    done = run(g.maintenance.prune(retired_before=cutoff, orphaned=True, max_delete=0, dry_run=False))
    for result in (plan, done):
        assert (result.entity_ids, result.relation_ids, result.retired_versions) == ([], [], {})
        assert result.decision_steps == [acme]
    assert done.deleted.deleted_decisions == 0
    assert [s.relation_id for s in run(g.decisions.get(dec.id)).steps] == [acme, globex]
    assert [v.is_current for v in run(g.relations.versions(acme))] == [False]
    run(g.decisions.delete(dec.id))
    done = run(g.maintenance.prune(retired_before=cutoff, orphaned=True, dry_run=False))
    assert (done.entity_ids, done.relation_ids, done.decision_steps) == (["company:acme"], [acme], [])


def test_relation_prune_keeps_relations_a_decision_uses_as_steps():
    g = employment_graph("mt")
    create_entities(g, "Person:Bo")
    job = run(g.relations.create("person:ann", "WORKS_AT", "company:acme")).id
    knows = run(g.relations.create("person:ann", "KNOWS", "person:bo")).id
    lone = run(g.relations.create("person:bo", "KNOWS", "person:ann")).id
    run(g.decisions.create("Hire Ann", steps=[job, knows], actor_entity="person:bo"))
    time.sleep(0.01)
    run(g.maintenance.decay(now=_later(0), half_life_days=1e-9, dry_run=False))
    narrowed = ["WORKS_AT", "KNOWS"]
    scored = run(g.maintenance.prune(min_relevance=0.5, relation_types=narrowed))
    assert (scored.relation_ids, scored.decision_steps) == ([lone], sorted([job, knows]))
    plan = run(g.maintenance.prune(older_than=_later(0.0005), relation_types=narrowed))
    done = run(g.maintenance.prune(older_than=_later(0.0005), relation_types=narrowed, dry_run=False))
    for result in (plan, done):
        assert (result.entity_ids, result.relation_ids, result.decision_steps) == ([], [lone], sorted([job, knows]))
    assert done.deleted.deleted_decisions == 0
    assert sorted(r.id for r in run(g.relations.list()).items) == sorted([job, knows])


def _steps_unseen_by_the_plan(monkeypatch, lookups):
    real, calls = _m.stepped_relations, []

    async def unseen(runner, ns, rids):
        calls.append(rids)
        return set() if len(calls) <= lookups else await real(runner, ns, rids)

    monkeypatch.setattr(_m, "stepped_relations", unseen)


def test_applied_prune_keeps_a_relation_a_decision_took_as_a_step_since_the_scan(monkeypatch):
    g = employment_graph("mt")
    job = run(g.relations.create("person:ann", "WORKS_AT", "company:acme")).id
    run(g.decisions.create("Hire Ann", steps=[job], actor_entity="person:ann"))
    _steps_unseen_by_the_plan(monkeypatch, 1)
    done = run(g.maintenance.prune(older_than=_later(0.0005), relation_types=["WORKS_AT"], dry_run=False))
    assert (done.relation_ids, done.decision_steps, done.deleted.deleted_decisions) == ([], [job], 0)
    assert run(g.relations.get(job)) is not None


def test_applied_history_prune_keeps_a_retired_relation_a_decision_took_as_a_step_since_the_scan(monkeypatch):
    g = employment_graph("mt", contradiction="supersede")
    acme, globex = (
        run(g.insert.facts({"relations": [works_at(c, year)]})).relations[0].id
        for c, year in (("acme", 2020), ("globex", 2021))
    )
    run(g.decisions.create("Move to Globex", steps=[acme, globex], actor_entity="person:ann"))
    _steps_unseen_by_the_plan(monkeypatch, 2)
    done = run(g.maintenance.prune(retired_before=_later(0.0005), orphaned=True, dry_run=False))
    assert (done.entity_ids, done.relation_ids, done.decision_steps) == ([], [], [acme])
    assert done.deleted.deleted_decisions == 0
    assert [v.is_current for v in run(g.relations.versions(acme))] == [False]


def test_orphan_prune_keeps_history_retired_after_retired_before():
    g = employment_graph("mt", contradiction="supersede")
    acme = run(g.insert.facts({"relations": [works_at("acme", 2020)]})).relations[0].id
    run(g.insert.facts({"relations": [works_at("globex", 2021)]}))
    run(g.entities.create("Lonely", "Person"))
    plan = run(g.maintenance.prune(orphaned=True, retired_before=_later(-30)))
    done = run(g.maintenance.prune(orphaned=True, retired_before=_later(-30), dry_run=False))
    for result in (plan, done):
        assert (result.entity_ids, result.relation_ids) == (["person:lonely"], [])
    assert [v.is_current for v in run(g.relations.versions(acme))] == [False]
    found = run(g.retrieve("where does Ann work", as_of="2020-06-01"))
    assert [r.to_entity for r in found.subgraph.relations] == ["company:acme"]


def test_sync_cli_and_mcp_expose_maintenance(capsys):
    ns = unique_ns("mtx")
    sg = SyncSelfGraph(make_store(), namespace=ns)
    sg.entities.create("A", "T", id="t:a")
    try:
        assert sg.maintenance.decay(dry_run=True).entities["t:a"] == 0.5
    finally:
        sg.close()

    g = new_graph(namespace=ns)
    out = cli(g, ["maintenance", "prune", "--older-than", _later(0.0005).isoformat()], capsys)
    assert out["dry_run"] is True and out["entity_ids"] == ["t:a"]
    assert cli(g, ["maintenance", "dedupe-relations"], capsys)["groups"] == []
    assert cli(g, ["maintenance", "decay"], capsys)["dry_run"] is True
    assert cli(g, ["maintenance", "decay", "--half-life-days", "7", "--apply"], capsys)["updated_entities"] == 1

    with mcp_session("mtx") as srv:
        run(srv.create_entity("A", "T", id="t:a"))
        assert run(srv.maintenance_prune(older_than=_later(0.0005).isoformat()))["entity_ids"] == ["t:a"]
        assert run(srv.maintenance_dedupe_relations())["dry_run"] is True
        assert run(srv.maintenance_decay(dry_run=True))["entities"]["t:a"] > 0
        with pytest.raises(ValidationError):
            run(srv.maintenance_prune(older_than="not a date"))


def test_prune_notes_when_nothing_is_scored(capsys):
    g = fresh_graph("mt")
    t_entities(g, "a")
    plan = run(g.maintenance.prune(min_relevance=0.5))
    assert (
        plan.entity_ids == []
        and plan.note == "no items have a relevance score yet; run maintenance.decay(dry_run=False) first"
    )
    assert run(g.maintenance.prune(older_than=_later(0.0005))).note is None
    out = cli(g, ["maintenance", "prune", "--min-relevance", "0.5"], capsys)
    assert out["note"] == "no items have a relevance score yet; run maintenance decay --apply first"
    assert run(g.maintenance.decay(now=_later(0.0005))).dry_run
    run(g.maintenance.decay(dry_run=False))
    assert run(g.maintenance.prune(min_relevance=0.5)).note is None


def test_dedupe_relations_repoints_every_step_and_never_deletes_a_decision():
    g = fresh_graph("mt")
    t_entities(g, "a", "b", "c")
    for rid in ("relation:x1", "relation:x2", "relation:x3"):
        run(g.relations.create("t:a", "KNOWS", "t:b", id=rid))
    run(g.relations.create("t:b", "KNOWS", "t:c", id="relation:y1"))
    run(g.relations.create("t:b", "KNOWS", "t:c", id="relation:y2"))
    run(g.relations.update("relation:x3", set_properties={"v": 2}))
    run(g.relations.update("relation:x3", set_properties={"v": 3}))
    steps = {
        "decision:both": ["relation:x1", "relation:x2"],
        "decision:versions": ["relation:x3"],
        "decision:groups": ["relation:x3", "relation:y2", "relation:x2"],
    }
    for tid, ids in steps.items():
        run(g.decisions.create(tid, steps=ids, id=tid))
    done = run(g.maintenance.dedupe_relations(dry_run=False))
    assert done.deleted.deleted_decisions == 0
    assert done.deleted.deleted_relation_versions == 5
    got = {tid: [s.relation_id for s in run(g.decisions.get(tid)).steps] for tid in steps}
    assert got == {
        "decision:both": ["relation:x1", "relation:x1"],
        "decision:versions": ["relation:x1"],
        "decision:groups": ["relation:x1", "relation:y1", "relation:x1"],
    }


def test_dedupe_relations_keeps_a_step_on_a_retired_relation():
    g = employment_graph("mt", contradiction="supersede")
    old = run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    run(g.relations.create("person:ann", "WORKS_AT", "company:globex", id="relation:g1"))
    run(g.relations.create("person:ann", "WORKS_AT", "company:globex", id="relation:g2", contradiction="off"))
    run(g.decisions.create("Move", steps=[old.id, "relation:g2"], id="decision:move"))
    done = run(g.maintenance.dedupe_relations(dry_run=False))
    assert [(p.survivor, p.duplicates) for p in done.groups] == [("relation:g1", ["relation:g2"])]
    assert done.deleted.deleted_decisions == 0
    assert [s.relation_id for s in run(g.decisions.get("decision:move")).steps] == [old.id, "relation:g1"]


def _fresh_link(g):
    t_entities(g, "a", "b", "c")
    time.sleep(0.01)
    cutoff = _later(0)
    time.sleep(0.01)
    return cutoff, run(g.relations.create("t:a", "KNOWS", "t:b"))


def test_prune_older_than_keeps_the_endpoints_of_a_newer_relation():
    g = fresh_graph("mt")
    cutoff, fresh = _fresh_link(g)
    plan = run(g.maintenance.prune(older_than=cutoff))
    assert (plan.entity_ids, plan.relation_ids) == (["t:c"], [])
    done = run(g.maintenance.prune(older_than=cutoff, dry_run=False))
    assert (done.entity_ids, done.relation_ids) == (["t:c"], [])
    assert run(g.relations.get(fresh.id)) is not None
    assert sorted(e.id for e in run(g.entities.list()).items) == ["t:a", "t:b"]


def test_prune_min_relevance_keeps_what_was_written_since_decay():
    g = fresh_graph("mt")
    t_entities(g, "a", "b", "c", "d")
    time.sleep(0.01)
    run(g.maintenance.decay(now=_later(0), half_life_days=1e-9, dry_run=False))
    time.sleep(0.01)
    run(g.insert.facts({"entities": [{"name": "A", "type": "T"}]}, source_id="again"))
    fresh = run(g.relations.create("t:b", "KNOWS", "t:c"))
    assert run(g.entities.get("t:a")).relevance is not None
    plan = run(g.maintenance.prune(min_relevance=0.5))
    assert (plan.entity_ids, plan.relation_ids) == (["t:d"], [])
    done = run(g.maintenance.prune(min_relevance=0.5, dry_run=False))
    assert (done.entity_ids, done.relation_ids) == (["t:d"], [])
    assert run(g.relations.get(fresh.id)) is not None
    assert sorted(e.id for e in run(g.entities.list()).items) == ["t:a", "t:b", "t:c"]
    time.sleep(0.01)
    run(g.maintenance.decay(now=_later(0), half_life_days=1e-9, dry_run=False))
    again = run(g.maintenance.prune(min_relevance=0.5))
    assert (again.entity_ids, again.relation_ids) == (["t:a", "t:b", "t:c"], [fresh.id])


def _unseen_by_the_scan(monkeypatch):
    real, calls = _m.versions_touching, []

    async def unseen(runner, ns, eids):
        calls.append(eids)
        return [] if len(calls) == 1 else await real(runner, ns, eids)

    monkeypatch.setattr(_m, "versions_touching", unseen)


def test_applied_prune_keeps_the_endpoints_of_a_relation_made_since_the_scan(monkeypatch):
    g = fresh_graph("mt")
    cutoff, fresh = _fresh_link(g)
    _unseen_by_the_scan(monkeypatch)
    done = run(g.maintenance.prune(older_than=cutoff, dry_run=False))
    assert (done.entity_ids, done.relation_ids) == (["t:c"], [])
    assert run(g.relations.get(fresh.id)) is not None


def _write_after_the_scan(monkeypatch, g, late):
    real = g._write

    async def write(*args, **kwargs):
        monkeypatch.setattr(g, "_write", real)
        await late()
        return await real(*args, **kwargs)

    monkeypatch.setattr(g, "_write", write)


def test_applied_orphan_prune_keeps_entities_referenced_since_the_scan(monkeypatch):
    g = fresh_graph("mt")
    t_entities(g, "subject", "value", "about", "actor", "outcome", "option", "survivor", "absorbed", "lonely")

    async def late():
        await g.preferences.create("t:subject", "tool", "t:value", about_entity="t:about")
        await g.decisions.create(
            "Pick", steps=[], actor_entity="t:actor", outcome_entity="t:outcome", alternative_entities=["t:option"]
        )
        await g.entities.merge("t:survivor", "t:absorbed")

    _write_after_the_scan(monkeypatch, g, late)
    done = run(g.maintenance.prune(orphaned=True, dry_run=False))
    assert (done.entity_ids, done.merge_ids) == (["t:lonely"], [])
    assert (done.deleted.deleted_preference_versions, done.deleted.deleted_decisions) == (0, 0)
    assert run(g.preferences.list("t:subject")).items[0].about_entity == "t:about"
    assert run(g.decisions.list()).items[0].alternative_entities == ["t:option"]


def test_applied_prune_keeps_the_entities_of_a_preference_scheduled_since_the_scan(monkeypatch):
    g = fresh_graph("mt")
    t_entities(g, "a", "b", "c")
    _write_after_the_scan(monkeypatch, g, lambda: g.preferences.create("t:a", "tool", "t:b", event_time=_later(30)))
    done = run(g.maintenance.prune(older_than=_later(0.0005), dry_run=False))
    assert (done.entity_ids, done.deleted.deleted_preference_versions) == (["t:c"], 0)


def test_applied_prune_does_not_read_the_history_of_unrelated_scheduled_relations(monkeypatch):
    g = fresh_graph("mt")
    t_entities(g, "a", "b", "c", "d", "e", "lonely")
    ahead = run(g.relations.create("t:a", "KNOWS", "t:b", event_time=_later(30)))
    run(g.preferences.create("t:c", "tool", "t:d", about_entity="t:e", event_time=_later(30)))
    real, read = _ops._relation_versions, []

    async def versions(runner, ns, rids, *kind):
        read.extend(rids)
        return await real(runner, ns, rids, *kind)

    monkeypatch.setattr(_ops, "_relation_versions", versions)
    done = run(g.maintenance.prune(orphaned=True, dry_run=False))
    assert done.entity_ids == ["t:lonely"]
    assert ahead.id not in read


@pytest.mark.parametrize("since_scan", [False, True])
def test_prune_older_than_keeps_the_endpoints_of_a_newer_retired_relation(monkeypatch, since_scan):
    g = employment_graph("mt", contradiction="supersede")
    time.sleep(0.01)
    cutoff = _later(0)
    time.sleep(0.01)
    acme, globex = (run(g.insert.facts({"relations": [works_at(c)]})).relations[0].id for c in ("acme", "globex"))
    assert [r.id for r in run(g.relations.list()).items] == [globex]
    plan = run(g.maintenance.prune(older_than=cutoff))
    assert (plan.entity_ids, plan.relation_ids) == ([], [])
    if since_scan:
        _unseen_by_the_scan(monkeypatch)
    done = run(g.maintenance.prune(older_than=cutoff, dry_run=False))
    assert (done.entity_ids, done.relation_ids) == ([], [])
    assert run(g.entities.get("company:acme")) is not None
    assert sorted(r.id for r in run(g.relations.list(include_invalidated=True)).items) == sorted([acme, globex])


def test_prune_max_delete_fails_an_apply_past_the_limit_and_deletes_nothing(tmp_path, capsys):
    g = fresh_graph("mt")
    t_entities(g, "a", "b", "c")
    time.sleep(0.01)
    cutoff = _later(0)
    assert run(g.maintenance.prune(older_than=cutoff, max_delete=0)).entity_ids == ["t:a", "t:b", "t:c"]
    with pytest.raises(ValidationError) as over:
        run(g.maintenance.prune(older_than=cutoff, max_delete=2, dry_run=False))
    assert (over.value.code, over.value.field, str(over.value).splitlines()[0]) == (
        "delete_limit",
        "max_delete",
        f"prune would delete 3 entities and 0 relations in namespace {g.namespace!r}, 3 in all, more than "
        "max_delete 2; nothing was deleted",
    )
    assert len(run(g.entities.list()).items) == 3
    for bad in (-1, "2", True):
        with pytest.raises(ValidationError) as invalid:
            run(g.maintenance.prune(older_than=cutoff, max_delete=bad))
        assert (invalid.value.code, invalid.value.field) == ("invalid_argument", "max_delete")
    assert run(g.maintenance.prune(older_than=cutoff, max_delete=3, dry_run=False)).entity_ids == ["t:a", "t:b", "t:c"]

    with mcp_session("mtx") as srv:
        run(srv.create_entity("A", "T", id="t:a"))
        time.sleep(0.01)
        with pytest.raises(ValidationError) as tool:
            run(srv.maintenance_prune(older_than=_later(0).isoformat(), max_delete=0, dry_run=False))
        assert tool.value.code == "delete_limit"

    assert kuzu_main(tmp_path, "entity", "create", "--type", "T", "--name", "A", "--id", "t:a") == 0
    capsys.readouterr()
    time.sleep(0.01)
    argv = ["maintenance", "prune", "--older-than", _later(0).isoformat(), "--max-delete", "0", "--apply"]
    assert kuzu_main(tmp_path, *argv) == 1
    assert capsys.readouterr().err.startswith("error[delete_limit]: prune would delete 1 entities")
    assert kuzu_main(tmp_path, "entity", "get", "t:a") == 0


def test_decay_and_prune_plans_name_each_item_and_print_short_text():
    from selfgraph._human import summary
    from selfgraph.runtime import to_jsonable

    g = employment_graph("mt_plan", contradiction="supersede")
    acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time="2000-01-01"))
    globex = run(g.relations.create("person:ann", "WORKS_AT", "company:globex", event_time="2001-01-01"))
    decay = run(g.maintenance.decay())
    assert decay.entity_details["person:ann"].model_dump() == {"type": "Person", "name": "Ann"}
    ends = {"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:globex"}
    assert {k: v.model_dump() for k, v in decay.relation_details.items()} == {globex.id: ends}
    lines = summary(to_jsonable(decay)).splitlines()
    assert lines[0].endswith("half life 30 days: 3 entities, 1 relation scored")
    assert lines[-1].endswith(f"  {globex.id}  person:ann -[WORKS_AT]-> company:globex")
    retired = run(g.maintenance.prune(retired_before=datetime.now(timezone.utc)))
    assert retired.relation_details[acme.id].matched == ["retired_before"]
    plan = run(g.maintenance.prune(older_than=datetime.now(timezone.utc)))
    assert {k: v.matched for k, v in plan.entity_details.items()} == dict.fromkeys(plan.entity_ids, ["older_than"])
    assert plan.entity_details["company:acme"].name == "Acme"
    assert plan.relation_details[globex.id].model_dump() == {**ends, "matched": ["endpoint"]}
    lines = summary(to_jsonable(plan)).splitlines()
    assert lines[0] == "prune would remove 3 entities, 2 relations"
    assert "- company:acme  Acme  (Company)  [older_than]" in lines
    assert f"- {globex.id}  person:ann -[WORKS_AT]-> company:globex  [endpoint]" in lines
