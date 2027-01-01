import pytest
from helpers import cli, employment_graph, fresh_graph, instant, mcp_session, run, works_at

from selfgraph import ConflictError, EvidenceInput, NotFoundError, SelfGraph, ValidationError
from selfgraph.ids import decision_id, embedding_id, preference_id, relation_id


def test_rename_relation_type_keeps_versions_evidence_steps_and_retirements(capsys):
    g = employment_graph("rn", contradiction="supersede")
    first = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", evidence=[EvidenceInput(source_id="s1")]))
    run(g.relations.update(first.id, set_properties={"role": "dev"}))
    run(g.relations.create("person:ann", "WORKS_AT", "company:globex"))
    run(g.decisions.create("Join", steps=[first.id]))
    plan = run(g.maintenance.rename_type("works at", "employed_by", kind="relation"))
    assert (plan.old, plan.new, plan.entities, plan.relations, plan.decisions) == ("WORKS_AT", "EMPLOYED_BY", 0, 2, 1)
    assert [w.code for w in plan.warnings] == ["unknown_relation_type"] and plan.conflicts == []
    assert run(g.maintenance.rename_type("WORKS_AT", "EMPLOYED_BY", kind="relation", dry_run=False)).relations == 2
    assert run(g.relations.get(first.id)) is None
    moved = relation_id("person:ann", "EMPLOYED_BY", "company:acme")
    versions = run(g.relations.versions(moved, newest_first=False))
    assert [(v.type, v.revision, v.properties) for v in versions] == [
        ("EMPLOYED_BY", 1, {}),
        ("EMPLOYED_BY", 2, {"role": "dev"}),
    ]
    assert versions[-1].invalidated_by == relation_id("person:ann", "EMPLOYED_BY", "company:globex")
    assert [e.source_id for e in run(g.relations.evidence(moved)).items] == ["s1"]
    assert [s.relation_id for s in run(g.decisions.list()).items[0].steps] == [moved]

    run(g.relations.create("person:ann", "LIKES", "company:acme"))
    run(g.relations.create("person:ann", "ENJOYS", "company:acme"))
    taken = relation_id("person:ann", "ENJOYS", "company:acme")
    assert cli(g, ["maintenance", "rename-type", "likes", "enjoys", "--relation"], capsys)["conflicts"] == [taken]
    with pytest.raises(ConflictError, match=taken):
        run(g.maintenance.rename_type("LIKES", "ENJOYS", kind="relation", dry_run=False))
    for kind, new in (("relation", "prefers"), ("edge", "X")):
        with pytest.raises(ValidationError):
            run(g.maintenance.rename_type("LIKES", new, kind=kind))
    with mcp_session("rn") as srv:
        run(srv.create_entity("Ann", "Person"))
        run(srv.create_relation("person:ann", "KNOWS", "person:ann"))
        assert run(srv.maintenance_rename_type("knows", "MET", kind="relation", dry_run=False))["relations"] == 1
        assert run(srv.get_relation(relation_id("person:ann", "MET", "person:ann")))["type"] == "MET"


def test_rename_relation_type_preserves_decision_update_window():
    g = fresh_graph("rn")
    run(g.entities.create("Ann", "Person"))
    run(g.entities.create("Acme", "Company"))
    first = run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    other = run(g.relations.create("person:ann", "KNOWS", "company:acme"))
    decision = run(
        g.decisions.create(
            "Join",
            actor_entity="person:ann",
            outcome_entity="company:acme",
            status="active",
            steps=[first.id, other.id, first.id],
        )
    )
    untouched = run(g.decisions.create("Consider", steps=[first.id]))
    unaffected = run(g.decisions.create("Know", steps=[other.id]))
    completed = run(g.decisions.update(decision.id, status="completed"))
    cutoff = instant()
    assert [t.id for t in run(g.diff(decision.created_at, cutoff)).decisions_updated] == [decision.id]

    plan = run(g.maintenance.rename_type("WORKS_AT", "EMPLOYED_BY", kind="relation"))
    assert plan.decisions == 2
    assert run(g.decisions.get(decision.id)).updated_at == completed.updated_at
    run(g.maintenance.rename_type("WORKS_AT", "EMPLOYED_BY", kind="relation", dry_run=False))

    moved = relation_id("person:ann", "EMPLOYED_BY", "company:acme")
    after = run(g.decisions.get(decision.id))
    assert (after.created_at, after.updated_at, after.status, after.status_history) == (
        decision.created_at,
        completed.updated_at,
        completed.status,
        completed.status_history,
    )
    assert (after.actor_entity, after.outcome_entity) == (decision.actor_entity, decision.outcome_entity)
    assert [(s.order, s.relation_id, s.from_entity, s.to_entity) for s in after.steps] == [
        (i, rid, "person:ann", "company:acme") for i, rid in enumerate([moved, other.id, moved])
    ]
    untouched_after = run(g.decisions.get(untouched.id))
    assert untouched_after.updated_at == untouched.created_at
    assert [s.relation_id for s in untouched_after.steps] == [moved]
    assert run(g.decisions.get(unaffected.id)).updated_at == unaffected.updated_at
    earlier = run(g.diff(decision.created_at, cutoff))
    assert [(t.id, t.updated_at) for t in earlier.decisions_updated] == [(decision.id, completed.updated_at)]
    assert run(g.diff(cutoff)).decisions_updated == []

    edited = run(g.decisions.update(decision.id, summary="Accepted"))
    assert edited.updated_at > cutoff
    assert [t.id for t in run(g.diff(cutoff)).decisions_updated] == [decision.id]


@pytest.mark.parametrize("new", ["works at", "employed by"])
def test_rename_relation_type_equivalent_spelling_keeps_history(new):
    g = fresh_graph("rn", schema={"relations": [{"type": "WORKS_AT", "aliases": ["employed by"]}]})
    run(g.entities.create("Ann", "Person"))
    run(g.entities.create("Acme", "Company"))
    first = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", evidence=[EvidenceInput(source_id="s1")]))
    run(g.relations.update(first.id, set_properties={"role": "dev"}))
    before = [v.model_dump() for v in run(g.relations.versions(first.id))]
    for dry_run in (False, True):
        result = run(g.maintenance.rename_type("WORKS_AT", new, kind="relation", dry_run=dry_run))
        assert [v.model_dump() for v in run(g.relations.versions(first.id))] == before
        assert (result.old, result.new, result.relations, result.dry_run) == ("WORKS_AT", "WORKS_AT", 0, dry_run)
    assert [e.source_id for e in run(g.relations.evidence(first.id)).items] == ["s1"]


def _staffed():
    g = employment_graph("rn", contradiction="supersede")
    run(g.entities.create("Initech", "Startup"))
    first = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", evidence=[EvidenceInput(source_id="s1")]))
    run(g.relations.update(first.id, set_properties={"role": "dev"}))
    run(g.relations.create("person:ann", "WORKS_AT", "startup:initech"))
    run(g.relations.create("company:globex", "OWNS", "company:acme", id="relation:own"))
    run(g.preferences.create("person:ann", "employer", "company:globex", about_entity="company:acme"))
    run(
        g.decisions.create(
            "Join", steps=[first.id], actor_entity="company:acme", alternative_entities=["company:globex"]
        )
    )
    run(g.insert.facts({"relations": [works_at("hooli", person="bob")]}, placeholders=True))
    run(g.entities.create("Acme Corp", "Company", id="company:acme-corp"))
    run(g.entities.merge("company:acme", "company:acme-corp"))
    return g, first


def test_rename_type_moves_ids_history_and_references():
    g, first = _staffed()
    plan = run(g.maintenance.rename_type("company", "Employer"))
    assert (plan.dry_run, plan.entities, plan.relations, plan.preferences, plan.decisions) == (True, 3, 3, 1, 1)
    assert plan.conflicts == [] and [w.code for w in plan.warnings] == ["unknown_entity_type"]
    assert run(g.entities.get("company:acme")) is not None

    done = run(g.maintenance.rename_type("company", "Employer", dry_run=False))
    assert done.model_dump(exclude={"dry_run", "warnings"}) == plan.model_dump(exclude={"dry_run", "warnings"})
    assert run(g.entities.get("company:acme")) is None and run(g.relations.get(first.id)) is None
    acme = run(g.entities.get("employer:acme"))
    assert (acme.type, acme.name) == ("Employer", "Acme")
    assert run(g.entities.get("employer:hooli")).placeholder
    moved = relation_id("person:ann", "WORKS_AT", "employer:acme")
    versions = run(g.relations.versions(moved, newest_first=False))
    assert [(v.revision, v.properties) for v in versions] == [(1, {}), (2, {"role": "dev"})]
    assert versions[-1].invalidated_by == relation_id("person:ann", "WORKS_AT", "startup:initech")
    assert [e.source_id for e in run(g.relations.evidence(moved)).items] == ["s1"]
    own = run(g.relations.get("relation:own"))
    assert (own.from_entity, own.to_entity) == ("employer:globex", "employer:acme")
    [pref] = run(g.preferences.list("person:ann")).items
    assert pref.id == preference_id("person:ann", "preference", "employer", "employer:globex")
    assert (pref.value_entity, pref.about_entity) == ("employer:globex", "employer:acme")
    trace = run(g.decisions.get(decision_id("employer:acme", "Join")))
    assert [s.relation_id for s in trace.steps] == [moved]
    assert (trace.alternative_entities, trace.steps[0].to_entity) == (["employer:globex"], "employer:acme")
    assert [m.survivor_id for m in run(g.entities.merges("employer:acme")).items] == ["employer:acme"]
    assert run(g.maintenance.rename_type("company", "Employer", dry_run=False)).entities == 0


def test_rename_type_conflicts_schema_and_validation(capsys):
    g = fresh_graph("rn", schema={"entities": [{"name": "Person"}, {"name": "Firm", "aliases": ["Biz"]}]})
    run(g.entities.create("Acme", "Company"))
    run(g.entities.create("Acme", "Firm"))
    plan = run(g.maintenance.rename_type("Company", "biz"))
    assert (plan.new, plan.conflicts, plan.warnings) == ("Firm", ["firm:acme"], [])
    with pytest.raises(ConflictError, match="firm:acme"):
        run(g.maintenance.rename_type("Company", "Firm", dry_run=False))
    assert run(g.entities.get("company:acme")).type == "Company"
    with pytest.raises(ValidationError) as err:
        run(g.maintenance.rename_type("Firm", "Biz", dry_run=False))
    assert (str(err.value), err.value.field) == (
        "new type 'Biz' is an alias of 'Firm' in the schema, so renaming 'Firm' to it changes nothing",
        "new",
    )
    with pytest.raises(ValidationError, match="^entity type 'BigCorp' is not in the schema$"):
        run(g.maintenance.migrate_attributes("BigCorp", "drop", key="a"))
    with pytest.raises(ValidationError) as err:
        run(g.maintenance.rename_type("Company", "Relation"))
    assert "reserved" in str(err.value)
    strict = fresh_graph("rn", schema={"entities": [{"name": "Person"}]}, schema_mode="strict")
    with pytest.raises(ValidationError) as err:
        run(strict.maintenance.rename_type("person", "Human"))
    assert err.value.code == "schema_violation"

    plain = fresh_graph("rn")
    run(plain.entities.create("Ann", "person"))
    out = cli(plain, ["maintenance", "rename-type", "person", "Person", "--apply"], capsys)
    assert (out["entities"], out["relations"], out["dry_run"]) == (1, 0, False)
    assert run(plain.entities.get("person:ann")).type == "Person"
    with mcp_session("rn") as srv:
        run(srv.create_entity("Ann", "Person"))
        assert run(srv.maintenance_rename_type("Person", "User"))["entities"] == 1
        assert run(srv.maintenance_rename_type("Person", "User", dry_run=False))["dry_run"] is False
        assert run(srv.get_entity("user:ann"))["type"] == "User"


def test_rename_type_warns_when_no_stored_item_has_the_type():
    g = fresh_graph("rn")
    run(g.entities.create("Acme", "Company"))
    run(g.entities.create("Ann", "Person"))
    run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    plan = run(g.maintenance.rename_type("Compnay", "Firm"))
    assert [(w.code, w.message) for w in plan.warnings] == [
        ("type_not_stored", "no stored entity has type 'Compnay'; did you mean 'Company'?")
    ]
    plan = run(g.maintenance.rename_type("WORK_AT", "EMPLOYED_BY", kind="relation"))
    assert [w.message for w in plan.warnings] == ["no stored relation has type 'WORK_AT'; did you mean 'WORKS_AT'?"]
    assert run(g.maintenance.rename_type("works at", "EMPLOYED_BY", kind="relation")).warnings == []


def _state(g):
    """Everything a retype could touch, keyed so a full undo compares equal.

    @param g (SelfGraph): the graph.
    @return (dict): entities, relation versions with evidence, preferences, decisions, and merge records.
    """
    entities = run(g.entities.list(limit=1000)).items
    relations = run(g.relations.list(include_invalidated=True, limit=1000)).items
    return {
        "entities": [e.model_dump() for e in entities],
        "merges": [m.model_dump() for e in entities for m in run(g.entities.merges(e.id)).items],
        "relations": {
            r.id: (
                [v.model_dump() for v in run(g.relations.versions(r.id))],
                [ev.model_dump() for ev in run(g.relations.evidence(r.id)).items],
            )
            for r in relations
        },
        "preferences": [p.model_dump() for p in run(g.preferences.list("person:ann")).items],
        "decisions": [d.model_dump() for d in run(g.decisions.list()).items],
    }


def test_retype_moves_one_entity_and_retyping_back_undoes_it(capsys):
    g, first = _staffed()
    before = _state(g)
    done = run(g.entities.retype("Company:Acme", "Employer"))
    assert (done.entity.id, done.entity.type, done.old_id, done.old_type) == (
        "employer:acme",
        "Employer",
        "company:acme",
        "Company",
    )
    assert (done.relations, done.preferences, done.decisions) == (2, 1, 1)
    assert [w.code for w in done.warnings] == ["unknown_entity_type"]
    assert run(g.entities.get("company:acme")) is None and run(g.relations.get(first.id)) is None
    assert run(g.entities.get("company:globex")).type == "Company"
    moved = relation_id("person:ann", "WORKS_AT", "employer:acme")
    versions = run(g.relations.versions(moved, newest_first=False))
    assert [(v.revision, v.properties) for v in versions] == [(1, {}), (2, {"role": "dev"})]
    assert [e.source_id for e in run(g.relations.evidence(moved)).items] == ["s1"]
    own = run(g.relations.get("relation:own"))
    assert (own.from_entity, own.to_entity) == ("company:globex", "employer:acme")
    assert run(g.preferences.list("person:ann")).items[0].about_entity == "employer:acme"
    assert run(g.decisions.get(decision_id("employer:acme", "Join"))).steps[0].relation_id == moved
    assert [m.absorbed_id for m in run(g.entities.merges("employer:acme")).items] == ["company:acme-corp"]
    back = run(g.entities.retype(done.entity.id, done.old_type))
    assert (back.entity.id, back.old_id, back.relations) == ("company:acme", "employer:acme", 2)
    assert _state(g) == before

    run(g.entities.create("Globex", "Startup"))
    with pytest.raises(ConflictError, match="company:globex"):
        run(g.entities.retype("startup:globex", "Company"))
    assert run(g.entities.get("startup:globex")) is not None
    with pytest.raises(NotFoundError, match="did you mean 'company:acme'"):
        run(g.entities.retype("company:acmee", "Employer"))
    with pytest.raises(ValidationError) as err:
        run(g.entities.retype("company:acme", "Relation"))
    assert "reserved" in str(err.value)
    vector = embedding_id("startup:initech")
    row = {"id": vector, "entity_id": "startup:initech", "key": "k", "vector": [1.0]}
    run(g.store.upsert_nodes(g.namespace, "EntityEmbedding", [(vector, row)]))
    out = cli(g, ["entity", "retype", "startup:initech", "Company"], capsys)
    assert (out["entity"]["id"], out["old_type"], out["relations"]) == ("company:initech", "Startup", 1)
    assert run(g.store.get_node(g.namespace, "EntityEmbedding", vector)) is None
    with mcp_session("rn") as srv:
        run(srv.create_entity("Paris", "Person"))
        assert run(srv.retype_entity("person:paris", "City"))["entity"]["id"] == "city:paris"
        assert run(srv.get_entity("city:paris"))["type"] == "City"


def test_retype_dry_run_writes_nothing_and_maps_every_moved_id(capsys):
    g, first = _staffed()
    before = _state(g)
    plan = run(g.entities.retype("company:acme", "Employer", dry_run=True))
    assert _state(g) == before
    assert (plan.entity.id, plan.entity.outcome, plan.relations, plan.preferences, plan.decisions) == (
        "employer:acme",
        "updated",
        2,
        1,
        1,
    )
    assert cli(g, ["entity", "retype", "company:acme", "Employer", "--dry-run"], capsys)["new_ids"] == plan.new_ids
    with mcp_session("rn") as srv:
        run(srv.create_entity("Paris", "Person"))
        assert run(srv.retype_entity("person:paris", "City", dry_run=True))["entity"]["id"] == "city:paris"
        assert run(srv.get_entity("person:paris"))["type"] == "Person"
    assert _state(g) == before
    done = run(g.entities.retype("company:acme", "Employer"))
    assert done.new_ids == plan.new_ids
    assert done.new_ids[first.id] == relation_id("person:ann", "WORKS_AT", "employer:acme")
    assert done.new_ids["relation:own"] == "relation:own"
    assert done.new_ids[decision_id("company:acme", "Join")] == decision_id("employer:acme", "Join")
    [pref] = run(g.preferences.list("person:ann")).items
    assert pref.id in done.new_ids.values()
    run(g.entities.create("Globex", "Startup"))
    with pytest.raises(ConflictError, match="company:globex"):
        run(g.entities.retype("startup:globex", "Company", dry_run=True))
    schema = {"entities": [{"name": "Startup"}, {"name": "Firm", "properties": [{"name": "city", "required": True}]}]}
    checked = SelfGraph(g.store, namespace=g.namespace, schema=schema, schema_mode="warn")
    warned = [run(checked.entities.retype("startup:globex", "Firm", dry_run=dry)).warnings for dry in (True, False)]
    assert warned[0] == warned[1] and [w.code for w in warned[0]] == ["missing_required_property"]


@pytest.mark.parametrize("rename", [False, True])
def test_unmerge_after_retype_retires_the_moved_relation(rename):
    g = fresh_graph("rn")
    for name in ("acme", "acme-corp"):
        run(g.entities.create(name, "Company", id=f"company:{name}"))
    run(g.entities.create("Bob", "Person"))
    run(g.relations.create("person:bob", "WORKS_AT", "company:acme-corp"))
    [merge] = run(g.entities.merge("company:acme", "company:acme-corp")).merges
    if rename:
        run(g.maintenance.rename_type("Company", "Org", dry_run=False))
    else:
        run(g.entities.retype("company:acme", "Org"))
    run(g.entities.unmerge(merge.id))
    current = {(r.from_entity, r.type, r.to_entity) for r in run(g.relations.list(limit=100)).items}
    assert current == {("person:bob", "WORKS_AT", "company:acme-corp")}


@pytest.mark.parametrize("how", ["retype", "rename_type"])
def test_type_change_preserves_decision_status_history(how):
    g = fresh_graph("rn")
    run(g.entities.create("Ann", "Person"))
    hire = run(g.decisions.create("Hire", actor_entity="person:ann", status="active", event_time="2020-01-01"))
    reversed_ = run(g.decisions.update(hire.id, status="reversed"))
    completed = run(g.decisions.update(hire.id, status="completed"))

    if how == "retype":
        run(g.entities.retype("person:ann", "Employee"))
    else:
        run(g.maintenance.rename_type("Person", "Employee", dry_run=False))

    moved = run(g.decisions.get(decision_id("employee:ann", "Hire")))
    assert moved.status == "completed"
    assert moved.status_history == completed.status_history
    assert run(g.decisions.get(moved.id, known_at=hire.created_at)).status == "active"
    assert run(g.decisions.get(moved.id, known_at=reversed_.updated_at)).status == "reversed"


@pytest.mark.parametrize("how", ["retype", "rename_type"])
def test_sources_retire_reaches_the_preferences_and_decisions_a_type_change_moved(how):
    g = fresh_graph("rn")
    facts = {
        "entities": [{"type": "Organization", "name": "Acme"}, {"type": "Tool", "name": "Vim"}],
        "relations": [{"from_entity": "organization:acme", "type": "USES", "to_entity": "tool:vim"}],
        "preferences": [{"subject_entity": "organization:acme", "key": "editor", "value_entity": "tool:vim"}],
        "decisions": [{"title": "Pick editor", "actor_entity": "organization:acme", "outcome_entity": "tool:vim"}],
    }
    run(g.insert.facts(facts, source_id="s1"))
    against = {**facts["preferences"][0], "stance": "disinterest"}
    run(g.insert.facts({"preferences": [against]}, source_id="s2"))
    if how == "retype":
        run(g.entities.retype("organization:acme", "Company"))
    else:
        run(g.maintenance.rename_type("Organization", "Company", dry_run=False))
    run(g.sources.retire("s2"))
    assert [p.id for p in run(g.preferences.list(stance="preference")).items] == [
        preference_id("company:acme", "preference", "editor", "tool:vim")
    ]
    run(g.sources.retire("s1"))
    assert run(g.preferences.list(stance="preference")).items == []
    assert run(g.decisions.list()).items[0].status == "reversed"
