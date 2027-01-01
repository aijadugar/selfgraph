from contextlib import suppress
from itertools import permutations

import pytest
from helpers import AUTO_COMMIT, cli, cut_store_write, fresh_graph, instant, mcp_session, run

from selfgraph import ConflictError, NotFoundError, ValidationError, preference_id, relation_id
from selfgraph._serde import L_STEP

ACME, ACME_INC, ADA, GLOBEX = "company:acme", "company:acme-widgets", "person:ada", "company:globex"
WORKS = {"from_entity": ADA, "type": "WORKS_AT", "to_entity": ACME_INC, "evidence": [{"source_id": "s1", "quote": "q"}]}
FACTS = {
    "entities": [
        {"type": "Company", "name": "Acme", "properties": {"hq": "SF"}},
        {
            "type": "Company",
            "name": "Acme Widgets",
            "aliases": ["AW"],
            "external_ids": {"ticker": "AC"},
            "properties": {"hq": "NY", "size": 5},
        },
        {"type": "Person", "name": "Ada"},
        {"type": "Company", "name": "Globex"},
    ],
    "relations": [
        WORKS,
        {"from_entity": ACME_INC, "type": "PARTNER_OF", "to_entity": GLOBEX, "properties": {"since": 2020}},
        {"from_entity": ACME_INC, "type": "OWNS", "to_entity": ACME},
    ],
    "preferences": [{"subject_entity": ADA, "key": "vendor", "value_entity": ACME_INC, "strength": 0.5}],
    "decisions": [
        {
            "title": "pick",
            "actor_entity": ADA,
            "outcome_entity": ACME_INC,
            "alternative_entities": [GLOBEX],
            "steps": [],
        }
    ],
}


def _graph(**kwargs):
    g = fresh_graph("merge", resolver="exact", **kwargs)
    works = run(g.insert.facts({"entities": FACTS["entities"], "relations": [WORKS]}, source_id="s1")).relations[0]
    facts = {**FACTS, "decisions": [{**FACTS["decisions"][0], "steps": [works.id]}]}
    run(g.insert.facts(facts, source_id="s2"))
    return g


def _state(g):
    entities = {}
    for ent in run(g.entities.list(limit=1000)).items:
        evidence = sorted((e.source_id, e.quote) for e in run(g.entities.evidence(ent.id)).items)
        entities[ent.id] = (ent.name, sorted(ent.aliases), ent.external_ids, ent.properties, ent.source_count, evidence)
    relations = {}
    for rel in run(g.relations.list(include_invalidated=True, limit=1000)).items:
        evidence = sorted((e.source_id, e.quote) for e in run(g.relations.evidence(rel.id)).items)
        relations[rel.id] = (rel.revision, rel.is_current, rel.properties, rel.source_count, evidence)
    prefs = [(p.id, p.about_entity, p.strength) for p in run(g.preferences.list(limit=1000)).items]
    decisions = [
        (d.id, d.actor_entity, d.outcome_entity, d.alternative_entities, [s.relation_id for s in d.steps])
        for d in run(g.decisions.list(limit=1000)).items
    ]
    return entities, relations, prefs, decisions


def test_merge_moves_everything_to_the_survivor_and_unmerge_restores_it():
    g = _graph()
    before = _state(g)
    res = run(g.entities.merge(ACME, ACME_INC))
    assert run(g.entities.get(ACME_INC)) is None
    survivor = run(g.entities.get(ACME))
    assert (survivor.name, sorted(survivor.aliases)) == ("Acme", ["AW", "Acme Widgets"])
    assert (survivor.external_ids, survivor.properties) == ({"ticker": "AC"}, {"hq": "SF", "size": 5})
    assert sorted((e.source_id, e.quote) for e in run(g.entities.evidence(ACME)).items) == [("s1", None), ("s2", None)]
    rels = {(r.from_entity, r.type, r.to_entity): r for r in run(g.relations.list()).items}
    assert set(rels) == {(ADA, "WORKS_AT", ACME), (ACME, "PARTNER_OF", GLOBEX)}
    works = rels[ADA, "WORKS_AT", ACME].id
    moved = sorted((e.source_id, e.quote) for e in run(g.relations.evidence(works)).items)
    assert moved == before[1][relation_id(ADA, "WORKS_AT", ACME_INC)][-1]
    [pref] = run(g.preferences.list()).items
    assert pref.value_entity == ACME
    [dec] = run(g.decisions.list()).items
    assert (dec.outcome_entity, [s.relation_id for s in dec.steps]) == (ACME, [works])
    assert [w.code for w in res.warnings] == ["entity_merged", "merge_self_loop"]
    [rec] = run(g.entities.merges(ACME)).items
    assert (rec.id, rec.absorbed_id, rec.reason, rec.confidence) == (res.merges[0].id, ACME_INC, "manual", 1.0)
    run(g.entities.unmerge(rec.id))
    assert _state(g) == before


@pytest.mark.parametrize(
    "survivor, absorbed, error, field",
    [
        (ACME, "company:nope", NotFoundError, None),
        ("company:nope", ACME, NotFoundError, None),
        (ACME, ACME, ValidationError, "absorbed_id"),
        (ACME, ADA, ValidationError, "absorbed_id"),
        ("company:ghost", ACME, ValidationError, "survivor_id"),
    ],
)
def test_merge_refuses_missing_same_incompatible_and_placeholder_entities(survivor, absorbed, error, field):
    g = _graph()
    run(
        g.insert.facts(
            {"relations": [{"from_entity": ADA, "type": "KNOWS", "to_entity": "company:ghost"}]}, placeholders=True
        )
    )
    with pytest.raises(error) as exc:
        run(g.entities.merge(survivor, absorbed))
    assert getattr(exc.value, "field", None) == field


def test_merge_of_one_name_under_two_types_names_the_schema_route():
    g = fresh_graph("merge")
    run(g.insert.facts({"entities": [{"type": "Company", "name": "Acme"}, {"type": "Organization", "name": "Acme"}]}))
    with pytest.raises(ValidationError, match="declare one type as a parent or alias of the other in the schema"):
        run(g.entities.merge(ACME, "organization:acme"))


def test_merge_dry_run_writes_nothing_and_lists_what_would_move(capsys):
    g = _graph()
    before = _state(g)
    plan = run(g.entities.merge(ACME, ACME_INC, dry_run=True))
    assert _state(g) == before and run(g.entities.merges(ACME)).items == []
    assert cli(g, ["entity", "merge", ACME, ACME_INC, "--dry-run"], capsys)["merges"][0]["id"] == plan.merges[0].id
    assert _state(g) == before
    done = run(g.entities.merge(ACME, ACME_INC))
    assert [(rw.kind, rw.id) for rw in plan.merges[0].rewrites] == [(rw.kind, rw.id) for rw in done.merges[0].rewrites]
    assert sorted(plan.entities[0].aliases) == sorted(done.entities[0].aliases)
    assert [w.code for w in plan.warnings] == ["entity_merged", "merge_self_loop"]
    with pytest.raises(NotFoundError):
        run(g.entities.merge(ACME, ACME_INC, dry_run=True))


@pytest.mark.parametrize(
    ("mode", "codes"),
    [
        ("warn", {"entity_merged", "merge_self_loop", "contradiction", "preference_value_changed"}),
        ("supersede", {"entity_merged", "relation_superseded", "preference_superseded"}),
        ("off", {"entity_merged", "merge_self_loop"}),
    ],
)
def test_merge_dry_run_gives_the_warnings_of_the_merge(mode, codes):
    schema = {"relations": [{"type": "WORKS_AT", "from": {"max_count": 1}}, {"type": "LEADS", "to": {"max_count": 1}}]}
    g = fresh_graph("merge", schema=schema, contradiction=mode)
    ann, two = "person:ann", "person:ann-two"
    people = [{"type": "Person", "name": name} for name in ("Ann", "Ann Two", "Bob")]
    firms = [{"type": "Company", "name": name} for name in ("Acme", "Globex")]
    ends = [
        (ann, "WORKS_AT", "company:acme", 2020),
        (two, "WORKS_AT", "company:globex", 2021),
        ("person:bob", "LEADS", ann, 2022),
        (ann, "LEADS", two, 2023),
        (two, "KNOWS", "person:bob", 2023),
    ]
    relations = [{"from_entity": a, "type": t, "to_entity": b, "event_time": f"{year}-01-01"} for a, t, b, year in ends]
    relations.append({**relations[1], "id": "relation:own", "type": "KNOWS"})
    likes = {"subject_entity": ann, "key": "firm", "value_entity": "company:acme"}
    preferences = [likes, {**likes, "subject_entity": two, "stance": "disinterest"}]
    preferences.append({**likes, "subject_entity": two, "value_entity": "company:globex"})
    run(g.insert.facts({"entities": [*people, *firms], "relations": relations, "preferences": preferences}))
    if mode == "supersede":
        run(g.relations.create("person:bob", "LEADS", two, event_time="2024-01-01"))
    before = _state(g)
    plan = run(g.entities.merge(ann, two, dry_run=True))
    assert _state(g) == before
    done = run(g.entities.merge(ann, two))
    assert [(w.code, w.message) for w in plan.warnings] == [(w.code, w.message) for w in done.warnings]
    assert {w.code for w in plan.warnings} == codes


def test_merge_keeps_its_note_and_actor_on_the_record(capsys):
    g = _graph()
    start = instant()
    done = run(g.entities.merge(ACME, ACME_INC, note="same company", actor="ops"))
    assert (done.merges[0].note, done.merges[0].actor, done.merges[0].matched) == ("same company", "ops", [])
    [listed] = run(g.entities.merges(ACME)).items
    assert (listed.note, listed.actor) == ("same company", "ops")
    assert [(m.note, m.actor) for m in run(g.diff(start)).entities_merged] == [("same company", "ops")]
    for given, kept in (({}, ("same company", "ops")), ({"note": "", "actor": ""}, ("", ""))):
        run(g.entities.create("Acme Inc", "Company", id=ACME_INC))
        again = run(g.entities.merge(ACME, ACME_INC, **given)).merges[0]
        assert (again.note, again.actor) == kept
    run(g.entities.create("Globex Two", "Company"))
    out = cli(g, ["entity", "merge", GLOBEX, "company:globex-two", "--note", "dup", "--actor", "ana"], capsys)
    assert (out["merges"][0]["note"], out["merges"][0]["actor"]) == ("dup", "ana")
    with mcp_session("mergenote") as srv:
        run(srv.insert_facts({"entities": FACTS["entities"]}))
        assert run(srv.merge_entities(ACME, ACME_INC, dry_run=True))["merges"][0]["note"] is None
        res = run(srv.merge_entities(ACME, ACME_INC, note="n", actor="a"))
        assert [(m["note"], m["actor"]) for m in run(srv.entity_merges(ACME))["items"]] == [("n", "a")]
        assert res["merges"][0]["actor"] == "a"


def test_merge_follows_schema_type_compatibility():
    schema = {"entities": [{"name": "Org"}, {"name": "Company", "parent": "Org"}, {"name": "Person"}]}
    g = fresh_graph("merge", schema=schema)
    run(g.insert.facts({"entities": [{"type": "Org", "name": "Acme"}, {"type": "Company", "name": "Acme Widgets"}]}))
    assert run(g.entities.merge("org:acme", ACME_INC)).merges[0].survivor_id == "org:acme"


def test_unmerge_retires_a_survivor_relation_the_merge_reasserted():
    schema = {
        "entities": [{"name": "Person"}, {"name": "Company"}],
        "relations": [
            {"type": "WORKS_AT", "from": {"types": ["Person"], "max_count": 1}, "to": {"types": ["Company"]}}
        ],
    }
    g = fresh_graph("merge", schema=schema, contradiction="supersede")
    run(g.insert.facts({"entities": FACTS["entities"][:3]}))
    run(g.relations.create(ADA, "WORKS_AT", ACME, event_time="2020-01-01", properties={"title": "engineer"}))
    run(g.relations.create(ADA, "WORKS_AT", ACME_INC, event_time="2023-01-01", properties={"title": "CTO"}))
    before = _state(g)
    run(g.entities.merge(ACME, ACME_INC))
    assert [(r.to_entity, r.properties) for r in run(g.relations.list()).items] == [(ACME, {"title": "CTO"})]
    run(g.entities.unmerge(run(g.entities.merges(ACME)).items[0].id))
    assert [(r.to_entity, r.properties) for r in run(g.relations.list()).items] == [(ACME_INC, {"title": "CTO"})]
    assert _state(g) == before


class _Judge:
    async def generate(self, *, system, user, output):
        return output(retired=[1])


@pytest.mark.parametrize(("rival", "restated"), [("WORKS_AT", False), ("ADVISES", False), ("WORKS_AT", True)])
def test_unmerge_restores_a_survivor_relation_the_judge_retired_for_the_merge(rival, restated):
    capped = {"type": "ADVISES", "from": {"types": ["Person"], "max_count": 1}}
    rivals = [{"type": "WORKS_AT"}, *([capped] if rival == "ADVISES" else [])]
    schema = {"entities": [{"name": "Person"}, {"name": "Company"}], "relations": rivals}
    g = fresh_graph("merge", schema=schema, contradiction="llm", llm=_Judge(), extraction="regex")
    ann, kept = "person:ann-smith", relation_id("person:ann-smith", rival, GLOBEX)
    people = [{"type": "Person", "name": "Ann Smith", "aliases": ["Annie"]}, FACTS["entities"][0], FACTS["entities"][3]]
    old = {"from_entity": ann, "type": rival, "to_entity": GLOBEX, "event_time": "2020-01-01"}
    own = [{**old, "type": "WORKS_AT", "to_entity": ACME}] if restated else []
    run(g.insert.facts({"entities": people, "relations": [old, *own]}, source_id="a"))
    new = {"from_entity": "person:annie", "type": "WORKS_AT", "to_entity": ACME, "event_time": "2022-01-01"}
    if rival == "ADVISES":
        new["to_entity"] = GLOBEX
    res = run(g.insert.facts({"entities": [{"type": "Person", "name": "Annie"}], "relations": [new]}, source_id="b"))
    assert [w.code for w in res.warnings] == ["entity_merged", "relation_superseded"]
    assert not run(g.relations.versions(kept))[0].is_current
    run(g.entities.unmerge(res.merges[0].id))
    [back] = run(g.relations.versions(kept))
    assert (back.revision, back.is_current, back.invalidated_by, back.invalidated_at) == (1, True, None, None)
    assert {r.from_entity for r in run(g.relations.list()).items} == {ann, "person:annie"}
    if restated:
        assert [v.revision for v in run(g.relations.versions(relation_id(ann, "WORKS_AT", ACME)))] == [1]


def test_merge_keeps_the_survivors_own_preference_and_decision_and_unmerge_restores_both():
    g = fresh_graph("merge", resolver="exact")
    pref = {"key": "partner", "value_entity": GLOBEX, "properties": {"tier": "gold"}}
    dec = {"title": "pick a supplier", "steps": []}
    facts = {
        "entities": FACTS["entities"],
        "preferences": [
            {**pref, "subject_entity": ACME, "strength": 0.9},
            {**pref, "subject_entity": ACME_INC, "strength": 0.1, "properties": {"tier": "bronze", "since": 2020}},
        ],
        "decisions": [
            {**dec, "actor_entity": ACME, "outcome_entity": GLOBEX, "status": "active"},
            {
                **dec,
                "actor_entity": ACME_INC,
                "outcome_entity": ADA,
                "alternative_entities": [GLOBEX],
                "status": "reversed",
                "summary": "dropped",
            },
        ],
    }
    run(g.insert.facts(facts))
    before = _state(g)
    run(g.entities.merge(ACME, ACME_INC))
    [p] = run(g.preferences.list()).items
    assert (p.subject_entity, p.strength, p.properties, p.revision) == (ACME, 0.9, {"tier": "gold"}, 1)
    [d] = run(g.decisions.list()).items
    assert (d.actor_entity, d.outcome_entity, d.status, d.summary) == (ACME, GLOBEX, "active", None)
    run(g.entities.unmerge(run(g.entities.merges(ACME)).items[0].id))
    assert _state(g)[2:] == before[2:]
    prefs = {(p.subject_entity, p.strength, p.revision): p.properties for p in run(g.preferences.list()).items}
    assert prefs == {(ACME, 0.9, 1): {"tier": "gold"}, (ACME_INC, 0.1, 1): {"tier": "bronze", "since": 2020}}
    decisions = {
        (d.actor_entity, d.outcome_entity, tuple(d.alternative_entities), d.status, d.summary)
        for d in run(g.decisions.list()).items
    }
    assert decisions == {(ACME, GLOBEX, (), "active", None), (ACME_INC, ADA, (GLOBEX,), "reversed", "dropped")}


def test_unmerge_keeps_the_values_of_an_entity_created_since_under_the_absorbed_id():
    g = _graph()
    merge = run(g.entities.merge(ACME, ACME_INC)).merges[0]
    run(g.entities.create("Acme Widgets", "Company", external_ids={"ticker": "AW"}, properties={"hq": "LA"}))
    run(g.entities.unmerge(merge.id))
    ent = run(g.entities.get(ACME_INC))
    assert (ent.external_ids, ent.properties) == ({"ticker": "AW"}, {"hq": "LA", "size": 5})


def _undo_chain(g, pairs):
    start = _state(g)
    ids = [run(g.entities.merge(survivor, absorbed)).merges[0].id for survivor, absorbed in pairs]
    merged = _state(g)
    for mid in ids[:-1]:
        with pytest.raises(ValidationError) as exc:
            run(g.entities.unmerge(mid))
        assert (exc.value.code, exc.value.field) == ("merge_order", "merge_id")
        assert str(exc.value).endswith(f"moved what it wrote; unmerge {ids[-1]!r} first")
        assert _state(g) == merged
    for mid in reversed(ids):
        run(g.entities.unmerge(mid))
    assert _state(g) == start


@pytest.mark.parametrize("second", [("person:ada-l", ADA), (GLOBEX, ACME)], ids=["other-endpoint", "survivor"])
def test_chained_merges_unmerge_newest_first_and_refuse_oldest_first(second):
    g = _graph()
    run(g.insert.facts({"entities": [{"type": "Person", "name": "Ada L"}]}, source_id="s3"))
    _undo_chain(g, [(ACME, ACME_INC), second])


def test_a_chain_of_three_merges_unmerges_newest_first():
    g = _graph()
    run(g.insert.facts({"entities": [{"type": "Company", "name": "Initech"}]}, source_id="s3"))
    _undo_chain(g, [(ACME, ACME_INC), (GLOBEX, ACME), ("company:initech", GLOBEX)])


def test_cli_and_mcp_merge_entities(capsys):
    g = _graph()
    out = cli(g, ["entity", "merge", ACME, ACME_INC], capsys)
    assert (out["merges"][0]["reason"], out["entities"][0]["id"]) == ("manual", ACME)
    with mcp_session("mergemcp") as srv:
        run(srv.insert_facts({"entities": FACTS["entities"]}))
        res = run(srv.merge_entities(ACME, ACME_INC))
        assert [m["absorbed_id"] for m in res["merges"]] == [ACME_INC]
        assert [m["id"] for m in run(srv.entity_merges(ACME))["items"]] == [res["merges"][0]["id"]]


def test_merge_moves_a_retired_relation_with_its_history_and_unmerge_moves_it_back():
    schema = {
        "entities": [{"name": "Person"}, {"name": "Company"}],
        "relations": [
            {"type": "WORKS_AT", "from": {"types": ["Person"], "max_count": 1}, "to": {"types": ["Company"]}}
        ],
    }
    g = fresh_graph("merge", resolver="exact", schema=schema, contradiction="supersede")
    run(g.insert.facts({"entities": FACTS["entities"]}))
    run(g.insert.facts({"relations": [{**WORKS, "event_time": "2010-01-01"}]}, source_id="s1"))
    run(g.insert.facts({"relations": [{**WORKS, "to_entity": GLOBEX, "event_time": "2015-01-01"}]}, source_id="s2"))
    before = _state(g)
    res = run(g.entities.merge(ACME, ACME_INC))
    then = run(g.neighbors(ADA, depth=1, direction="out", types=["WORKS_AT"], as_of="2012-06-01"))
    assert [r.to_entity for r in then.relations] == [ACME]
    [old] = [r for r in run(g.relations.list(from_entity=ADA, include_invalidated=True)).items if not r.is_current]
    assert (old.to_entity, old.event_time.year, old.invalidated_at is not None) == (ACME, 2010, True)
    assert [(e.source_id, e.quote) for e in run(g.relations.evidence(old.id)).items] == [("s1", "q")]
    run(g.entities.unmerge(res.merges[0].id))
    assert _state(g) == before


ONE_EMPLOYER = {
    "entities": [{"name": "Person"}, {"name": "Company"}],
    "relations": [{"type": "WORKS_AT", "from": {"types": ["Person"], "max_count": 1}, "to": {"types": ["Company"]}}],
}


def _moved_job():
    g = fresh_graph("merge", resolver="exact", schema=ONE_EMPLOYER, contradiction="supersede")
    run(g.insert.facts({"entities": FACTS["entities"]}))
    run(g.insert.facts({"relations": [{**WORKS, "event_time": "2010-01-01"}]}, source_id="s1"))
    run(g.insert.facts({"relations": [{**WORKS, "to_entity": GLOBEX, "event_time": "2015-01-01"}]}, source_id="s2"))
    return g


def _jobs(g):
    rels = run(g.relations.list(from_entity=ADA, include_invalidated=True)).items
    return sorted((r.to_entity, r.is_current, r.event_time.year) for r in rels)


@pytest.mark.skipif(not AUTO_COMMIT, reason="only an auto-commit store keeps the writes before a cut")
def test_a_merge_cut_off_at_any_write_keeps_the_retired_history_and_a_retry_moves_it(monkeypatch):
    g = _moved_job()
    with cut_store_write(g, monkeypatch) as writes:
        run(g.entities.merge(ACME, ACME_INC))
    whole = _jobs(g)
    assert whole == [(ACME, False, 2010), (GLOBEX, True, 2015)]
    for cut in range(len(writes)):
        g = _moved_job()
        with cut_store_write(g, monkeypatch, cut), pytest.raises(ConnectionError):
            run(g.entities.merge(ACME, ACME_INC))
        with suppress(NotFoundError):
            run(g.entities.merge(ACME, ACME_INC))
        assert _jobs(g) == whole, f"cut at write {cut}: {writes[cut]}"
        run(g.close())


def _known():
    g = fresh_graph("merge", resolver="exact")
    knows = {"from_entity": ADA, "type": "KNOWS", "to_entity": ACME_INC}
    run(g.insert.facts({"entities": FACTS["entities"]}))
    run(g.insert.facts({"relations": [knows]}, source_id="s1"))
    run(g.sources.retire("s1"))
    run(g.insert.facts({"relations": [{**knows, "to_entity": ACME}]}, source_id="s2"))
    return g


def _explicit_job():
    g = fresh_graph("merge", resolver="exact")
    run(g.insert.facts({"entities": FACTS["entities"]}))
    job = {"id": "relation:job", "from_entity": ADA, "type": "WORKS_AT", "to_entity": ACME_INC}
    run(g.insert.facts({"relations": [{**job, "event_time": "2010-01-01"}]}, source_id="s1"))
    run(g.sources.retire("s1"))
    return g


def _histories(g):
    rels = run(g.relations.list(from_entity=ADA, include_invalidated=True)).items
    quotes = {r.id: sorted(e.source_id for e in run(g.relations.evidence(r.id)).items) for r in rels}
    return sorted((r.id, r.type, r.to_entity, r.revision, r.is_current, quotes[r.id]) for r in rels)


@pytest.mark.skipif(not AUTO_COMMIT, reason="only an auto-commit store keeps the writes before a cut")
@pytest.mark.parametrize("again", [False, True], ids=["untouched", "stated again since"])
@pytest.mark.parametrize("build", [_moved_job, _known, _explicit_job], ids=["moved", "kept id", "explicit id"])
def test_an_unmerge_cut_off_at_any_write_keeps_the_retired_history_and_a_retry_finishes_it(monkeypatch, build, again):
    def merged():
        g = build()
        before = _histories(g)
        merge = run(g.entities.merge(ACME, ACME_INC)).merges[0]
        if again:
            old = next(
                r for r in run(g.relations.list(from_entity=ADA, include_invalidated=True)).items if not r.is_current
            )
            fact = {"id": old.id, "from_entity": ADA, "type": old.type, "to_entity": old.to_entity}
            run(g.insert.facts({"relations": [{**fact, "event_time": "2020-01-01"}]}, source_id="s3"))
        return g, merge, before

    g, merge, before = merged()
    with cut_store_write(g, monkeypatch) as writes:
        run(g.entities.unmerge(merge.id))
    whole = _histories(g)
    assert (whole == before) is not again
    assert {row[0] for row in before} <= {row[0] for row in whole}
    for cut in range(len(writes)):
        g, merge, _ = merged()
        with cut_store_write(g, monkeypatch, cut), pytest.raises(ConnectionError):
            run(g.entities.unmerge(merge.id))
        try:
            run(g.entities.unmerge(merge.id))
        except ValidationError as exc:
            assert exc.code == "merge_reverted"
        assert _histories(g) == whole, f"cut at write {cut}: {writes[cut]}"
        run(g.close())


def test_unmerge_refuses_to_overwrite_a_fact_written_since_under_a_moved_retired_id():
    g = _moved_job()
    merge = run(g.entities.merge(ACME, ACME_INC)).merges[0]
    run(g.entities.create("Acme Widgets", "Company"))
    run(g.insert.facts({"relations": [{**WORKS, "event_time": "2020-01-01"}]}, source_id="s3"))
    held = _jobs(g)
    with pytest.raises(ConflictError):
        run(g.entities.unmerge(merge.id))
    assert _jobs(g) == held


def test_unmerge_refuses_a_certified_reassertion_of_a_moved_retired_relation():
    g = _moved_job()
    merge = run(g.entities.merge(ACME, ACME_INC)).merges[0]
    [back] = run(
        g.insert.facts({"relations": [{**WORKS, "to_entity": ACME, "event_time": "2020-01-01"}]}, source_id="s3")
    ).relations
    run(g.relations.certify(back.id, by="ops"))
    with pytest.raises(ValidationError) as exc:
        run(g.entities.unmerge(merge.id))
    assert exc.value.code == "relation_certified"


def _history(g, rid):
    versions = [(v.revision, v.is_current, v.event_time.year, v.source_count) for v in run(g.relations.versions(rid))]
    return versions, sorted(e.source_id for e in run(g.relations.evidence(rid)).items)


def test_unmerge_leaves_a_retired_relation_stated_again_since_on_the_survivor():
    again = {**WORKS, "to_entity": ACME, "event_time": "2020-01-01", "evidence": []}
    old, new = relation_id(ADA, "WORKS_AT", ACME_INC), relation_id(ADA, "WORKS_AT", ACME)
    for write, kept in (
        (lambda g: g.insert.facts({"relations": [again]}, source_id="s3"), ([(1, True, 2020, 1)], ["s3"])),
        (
            lambda g: g.insert.facts({"relations": [{**again, "event_time": "2010-01-01"}]}, source_id="s3"),
            ([(1, False, 2010, 1)], ["s3"]),
        ),
        (lambda g: g.relations.create(ADA, "WORKS_AT", ACME, event_time="2020-01-01"), ([(1, True, 2020, 0)], [])),
    ):
        g = _moved_job()
        before = _history(g, old)
        merge = run(g.entities.merge(ACME, ACME_INC)).merges[0]
        run(write(g))
        later = run(g.decisions.create("later", actor_entity=ADA, steps=[new]))
        run(g.entities.unmerge(merge.id))
        assert _history(g, old) == before
        assert _history(g, new) == kept
        assert [s.relation_id for s in run(g.decisions.get(later.id)).steps] == [new]
        [globex] = run(g.relations.versions(relation_id(ADA, "WORKS_AT", GLOBEX)))
        assert globex.invalidated_by == (new if kept[0][0][1] else None)


def test_unmerge_keeps_a_relation_that_came_back_only_while_a_current_source_states_it():
    def says(source, company=ACME):
        job = {"from_entity": ADA, "type": "WORKS_AT", "to_entity": company}
        return lambda g: g.insert.text(f"{source} says so.", source_id=source, facts={"relations": [job]})

    kept, other = (ACME, 1), (ACME_INC, 2)
    for writes, expected in (
        ([], [other]),
        ([says("s3")], [kept, other]),
        ([says("s3"), lambda g: g.sources.retire("s3")], [other]),
        ([says("s3"), lambda g: g.sources.erase("s3")], [other]),
        ([says("s3"), says("s4"), lambda g: g.sources.retire("s3")], [kept, other]),
        ([says("s1")], [kept, other]),
        ([says("s2")], [kept, other]),
        ([says("s2"), lambda g: g.sources.retire("s2")], [(ACME_INC, 1)]),
        ([lambda g: g.sources.retire("s2"), lambda g: g.insert.text("s2 says so.", source_id="s2")], [other]),
    ):
        g = fresh_graph("merge", resolver="exact")
        run(g.insert.facts({"entities": FACTS["entities"]}))
        run(says("s1")(g))
        run(says("s2", ACME_INC)(g))
        run(says("s5", ACME_INC)(g))
        run(g.sources.retire("s1"))
        merge = run(g.entities.merge(ACME, ACME_INC)).merges[0]
        for write in writes:
            run(write(g))
        run(g.entities.unmerge(merge.id))
        current = run(g.relations.list(from_entity=ADA)).items
        assert sorted((r.to_entity, r.source_count) for r in current) == expected
        versions = run(g.relations.versions(relation_id(ADA, "WORKS_AT", ACME)))
        assert [v.is_current for v in versions] == ([True, False] if kept in expected else [False])


@pytest.mark.parametrize(
    "schema, start, other, since, expected",
    [
        pytest.param(ONE_EMPLOYER, 2019, 2024, [("s3", ACME)], [(ACME_INC, 2024)], id="undated"),
        pytest.param(ONE_EMPLOYER, None, 2024, [("s3", ACME)], [(ACME, None)], id="undated over undated"),
        pytest.param(ONE_EMPLOYER, 2019, 2024, [("s3", ACME, 2024)], [(ACME, 2024)], id="dated"),
        pytest.param(None, 2019, 2024, [("s3", ACME, 2024)], [(ACME, 2024), (ACME_INC, 2024)], id="dated, no limit"),
        pytest.param(None, 2019, None, [("s1", ACME, 2019)], [(ACME, 2019), (ACME_INC, None)], id="saved again"),
        pytest.param(None, None, None, [("s1", GLOBEX)], [(ACME_INC, None), (GLOBEX, None)], id="saved without it"),
        pytest.param(None, 2019, 2024, [("s3", ACME), ("s3", None)], [(ACME_INC, 2024)], id="dropped, same text"),
        pytest.param(
            None,
            2024,
            2024,
            [("s3", ACME), ("s3", None, None, "v2"), ("s3", ACME, 2024)],
            [(ACME_INC, 2024)],
            id="dropped and dated before that",
        ),
        pytest.param(
            ONE_EMPLOYER,
            2019,
            2024,
            [("s3", ACME, 2024), ("s3", None, None, "v2"), ("s4", ACME)],
            [(ACME_INC, instant().year)],
            id="dropped after it took the place",
        ),
        pytest.param(
            None, 2019, 2024, [("s1",), ("s3", ACME, 2024)], [(ACME, 2024), (ACME_INC, 2024)], id="first source erased"
        ),
    ],
)
def test_unmerge_settles_what_a_source_stated_since_as_it_would_without_the_merge(
    schema, start, other, since, expected
):
    def says(g, source, company, year=None, text="v1", kind="WORKS_AT"):
        job = {"from_entity": ADA, "type": kind, "to_entity": company}
        if year:
            job["event_time"] = f"{year}-01-01T00:00:00Z"
        facts = {"relations": [job] if company else []}
        run(g.insert.text(f"{source} says {text}.", source_id=source, facts=facts, replace_source=True))

    for merging in (False, True):
        g = fresh_graph("merge", resolver="exact", schema=schema, contradiction="supersede")
        run(g.insert.facts({"entities": FACTS["entities"]}))
        says(g, "s1", ACME, start)
        says(g, "s2", ACME_INC, other)
        says(g, "still", ACME, kind="KNOWS")
        says(g, "other", ACME_INC, kind="KNOWS")
        for source in ("s1", "still"):
            run(g.sources.retire(source))
        merge = run(g.entities.merge(ACME, ACME_INC)).merges[0] if merging else None
        says(g, "still", ACME, kind="KNOWS")
        for source, *stated in since:
            if stated:
                says(g, source, *stated)
            else:
                run(g.sources.erase(source))
        if merge:
            run(g.entities.unmerge(merge.id))
        found = {"KNOWS": [], "WORKS_AT": []}
        for rel in run(g.relations.list(from_entity=ADA)).items:
            found[rel.type].append((rel.to_entity, rel.event_time and rel.event_time.year))
        assert {kind: sorted(facts) for kind, facts in found.items()} == {
            "KNOWS": [(ACME, None), (ACME_INC, None)],
            "WORKS_AT": expected,
        }


def test_unmerge_settles_a_source_the_merge_carried_when_its_record_kept_no_starts():
    g = fresh_graph("merge", resolver="exact")
    run(g.insert.facts({"entities": FACTS["entities"]}))

    def says(source, company):
        facts = {"relations": [{"from_entity": ADA, "type": "WORKS_AT", "to_entity": company}]}
        run(g.insert.text(f"{source} says v1.", source_id=source, facts=facts, replace_source=True))

    says("s1", ACME)
    says("s2", ACME_INC)
    run(g.sources.retire("s1"))
    merge = run(g.entities.merge(ACME, ACME_INC)).merges[0]
    says("s2", ACME)
    rows = run(g.store.match_nodes(g.namespace, "Evidence", equals={"source_id": "s2"}))
    older = [
        (r["id"], {**r, "values_json": None}) for r in rows if r["target_id"] == relation_id(ADA, "WORKS_AT", ACME)
    ]
    run(g.store.upsert_nodes(g.namespace, "Evidence", older))
    says("s2", ACME)
    run(g.entities.unmerge(merge.id))
    assert sorted(r.to_entity for r in run(g.relations.list(from_entity=ADA)).items) == [ACME, ACME_INC]


@pytest.mark.skipif(not AUTO_COMMIT, reason="only an auto-commit store keeps the writes before a cut")
@pytest.mark.parametrize(
    "since, expected",
    [
        ([("s3", ACME, 2024)], (ACME, 2024)),
        ([("s3", ACME, 2024), ("s3", None, None, "v2"), ("s4", ACME)], (ACME_INC, instant().year)),
    ],
    ids=["stated", "dropped after it took the place"],
)
def test_an_unmerge_cut_off_at_any_write_settles_what_a_source_stated_since_on_a_retry(monkeypatch, since, expected):
    def says(g, source, company, year=None, text="v1"):
        job = {"from_entity": ADA, "type": "WORKS_AT", "to_entity": company}
        if year:
            job["event_time"] = f"{year}-01-01"
        facts = {"relations": [job] if company else []}
        run(g.insert.text(f"{source} says {text}.", source_id=source, facts=facts, replace_source=True))

    def merged():
        g = fresh_graph("merge", resolver="exact", schema=ONE_EMPLOYER, contradiction="supersede")
        run(g.insert.facts({"entities": FACTS["entities"]}))
        says(g, "s1", ACME, 2019)
        says(g, "s2", ACME_INC, 2024)
        run(g.sources.retire("s1"))
        merge = run(g.entities.merge(ACME, ACME_INC)).merges[0]
        for stated in since:
            says(g, *stated)
        return g, merge

    def employers(g):
        return [(r.to_entity, r.event_time.year) for r in run(g.relations.list(from_entity=ADA)).items]

    g, merge = merged()
    with cut_store_write(g, monkeypatch) as writes:
        run(g.entities.unmerge(merge.id))
    assert employers(g) == [expected]
    for cut in range(len(writes)):
        g, merge = merged()
        with cut_store_write(g, monkeypatch, cut), pytest.raises(ConnectionError):
            run(g.entities.unmerge(merge.id))
        try:
            run(g.entities.unmerge(merge.id))
        except ValidationError as exc:
            assert exc.code == "merge_reverted"
        assert employers(g) == [expected], f"cut at write {cut}: {writes[cut]}"
        run(g.close())


def test_unmerge_moves_nothing_back_when_the_moved_relation_was_deleted_and_stated_again():
    g = _moved_job()
    merge = run(g.entities.merge(ACME, ACME_INC)).merges[0]
    run(g.relations.delete(relation_id(ADA, "WORKS_AT", ACME)))
    run(g.insert.facts({"relations": [{**WORKS, "to_entity": ACME, "event_time": "2020-01-01"}]}, source_id="s3"))
    run(g.entities.unmerge(merge.id))
    assert _jobs(g) == [(ACME, True, 2020), (GLOBEX, False, 2015)]


def test_unmerge_leaves_a_retired_relation_stated_again_under_its_own_id_on_the_survivor():
    g = fresh_graph("merge", resolver="exact", schema=ONE_EMPLOYER, contradiction="supersede")
    run(g.insert.facts({"entities": FACTS["entities"]}))
    job = {"id": "relation:job", "from_entity": ADA, "type": "WORKS_AT", "to_entity": ACME_INC}
    run(g.insert.facts({"relations": [{**job, "event_time": "2010-01-01"}]}, source_id="s1"))
    run(g.insert.facts({"relations": [{**WORKS, "to_entity": GLOBEX, "event_time": "2015-01-01"}]}, source_id="s2"))
    before = _history(g, "relation:job")
    merge = run(g.entities.merge(ACME, ACME_INC)).merges[0]
    run(g.insert.facts({"relations": [{**job, "to_entity": ACME, "event_time": "2020-01-01"}]}, source_id="s3"))
    run(g.entities.unmerge(merge.id))
    assert _history(g, "relation:job") == before
    new = relation_id(ADA, "WORKS_AT", ACME)
    assert _history(g, new) == ([(1, True, 2020, 1)], ["s3"])
    assert [v.invalidated_by for v in run(g.relations.versions(relation_id(ADA, "WORKS_AT", GLOBEX)))] == [new]


def test_unmerge_moves_back_a_retired_relation_that_came_back_without_being_stated_again():
    job = {**WORKS, "evidence": []}
    for undo in (
        lambda g: g.relations.delete(relation_id(ADA, "WORKS_AT", GLOBEX)),
        lambda g: g.sources.retire("s2"),
    ):
        g = fresh_graph("merge", resolver="exact", schema=ONE_EMPLOYER, contradiction="supersede")
        run(g.insert.facts({"entities": FACTS["entities"]}))
        run(g.insert.facts({"relations": [{**job, "event_time": "2010-01-01"}]}, source_id="s1"))
        run(g.insert.facts({"relations": [{**job, "to_entity": GLOBEX, "event_time": "2015-01-01"}]}, source_id="s2"))
        merge = run(g.entities.merge(ACME, ACME_INC)).merges[0]
        run(undo(g))
        assert [r.to_entity for r in run(g.relations.list(from_entity=ADA)).items] == [ACME]
        run(g.entities.unmerge(merge.id))
        assert [r.to_entity for r in run(g.relations.list(from_entity=ADA)).items] == [ACME_INC]
        with pytest.raises(NotFoundError):
            run(g.relations.versions(relation_id(ADA, "WORKS_AT", ACME)))


def test_a_decision_step_on_a_retired_relation_follows_it_through_a_merge_and_back():
    g = _moved_job()
    old, kept = relation_id(ADA, "WORKS_AT", ACME_INC), relation_id(ADA, "WORKS_AT", GLOBEX)
    run(g.insert.facts({"decisions": [{"title": "pick", "actor_entity": ADA, "steps": [old, kept]}]}, source_id="s4"))
    before = _state(g)
    merge = run(g.entities.merge(ACME, ACME_INC)).merges[0]
    moved = relation_id(ADA, "WORKS_AT", ACME)

    def steps():
        return {d.title: [(s.relation_id, s.to_entity) for s in d.steps] for d in run(g.decisions.list(limit=10)).items}

    assert steps() == {"pick": [(moved, ACME), (kept, GLOBEX)]}
    run(g.entities.unmerge(merge.id))
    assert _state(g) == before
    assert steps() == {"pick": [(old, ACME_INC), (kept, GLOBEX)]}
    merge = run(g.entities.merge(ACME, ACME_INC)).merges[0]
    run(g.decisions.create("later", actor_entity=ADA, steps=[moved]))
    run(g.entities.unmerge(merge.id))
    assert steps() == {"pick": [(old, ACME_INC), (kept, GLOBEX)], "later": [(old, ACME_INC)]}


def test_a_retired_relation_names_the_relation_that_retired_it_after_both_move_and_move_back():
    ada_l = "person:ada-l"
    facts = {"entities": [*FACTS["entities"], {"type": "Person", "name": "Ada L"}]}
    job = {"from_entity": ada_l, "type": "WORKS_AT", "to_entity": ACME, "event_time": "2010-01-01"}

    def retirer(g, who):
        return [v.invalidated_by for v in run(g.relations.versions(relation_id(who, "WORKS_AT", ACME)))]

    g = fresh_graph("merge", resolver="exact", schema=ONE_EMPLOYER, contradiction="supersede")
    run(g.insert.facts(facts))
    run(g.insert.facts({"relations": [job]}, source_id="s1"))
    run(g.insert.facts({"relations": [{**job, "to_entity": GLOBEX, "event_time": "2015-01-01"}]}, source_id="s2"))
    before = _state(g)
    merge = run(g.entities.merge(ADA, ada_l)).merges[0]
    assert retirer(g, ADA) == [relation_id(ADA, "WORKS_AT", GLOBEX)]
    run(g.entities.unmerge(merge.id))
    assert _state(g) == before
    assert retirer(g, ada_l) == [relation_id(ada_l, "WORKS_AT", GLOBEX)]
    run(g.relations.delete(relation_id(ada_l, "WORKS_AT", GLOBEX)))
    assert [r.to_entity for r in run(g.relations.list(from_entity=ada_l)).items] == [ACME]


def test_a_merged_retired_relation_comes_back_when_the_relation_that_retired_it_is_removed():
    g = fresh_graph("merge", resolver="exact", schema=ONE_EMPLOYER, contradiction="supersede")
    run(g.insert.facts({"entities": [*FACTS["entities"], {"type": "Person", "name": "Ada L"}]}))
    job = {"from_entity": "person:ada-l", "type": "WORKS_AT", "to_entity": ACME, "event_time": "2010-01-01"}
    run(g.insert.facts({"relations": [job]}, source_id="s1"))
    run(g.insert.facts({"relations": [{**job, "to_entity": GLOBEX, "event_time": "2015-01-01"}]}, source_id="s2"))
    run(g.entities.merge(ADA, "person:ada-l"))
    run(g.sources.retire("s2"))
    assert [r.to_entity for r in run(g.relations.list(from_entity=ADA)).items] == [ACME]


def test_merge_moves_a_retired_preference_with_its_history_and_unmerge_moves_it_back():
    g = fresh_graph("merge", resolver="exact")
    run(g.insert.facts({"entities": FACTS["entities"]}))
    pref = {"subject_entity": ADA, "key": "vendor", "value_entity": ACME_INC, "event_time": "2010-01-01"}
    [created] = run(g.insert.facts({"preferences": [pref]}, source_id="s1")).preferences
    run(g.sources.retire("s1"))

    def history(pid):
        return [(p.value_entity, p.is_current, p.event_time) for p in run(g.preferences.versions(pid))]

    before = history(created.id)
    res = run(g.entities.merge(ACME, ACME_INC))
    [moved] = [rw.id for rw in res.merges[0].rewrites if rw.kind == "preference"]
    assert [(v, current) for v, current, _ in history(moved)] == [(ACME, False)]
    assert history(moved)[0][2] == before[0][2]
    run(g.entities.unmerge(res.merges[0].id))
    assert history(created.id) == before


def test_unmerge_gives_each_retired_preference_version_its_own_entities_and_a_merge_keeps_a_current_one():
    for first, second in ((ACME, ACME_INC), (ACME_INC, ACME), (GLOBEX, ACME_INC)):
        g = fresh_graph("merge", resolver="exact")
        run(g.insert.facts({"entities": FACTS["entities"]}))
        pref = {"subject_entity": ADA, "key": "vendor", "value_entity": ACME_INC}
        run(g.insert.facts({"preferences": [{**pref, "about_entity": first}]}, source_id="s1"))
        [p] = run(g.insert.facts({"preferences": [{**pref, "about_entity": second}]}, source_id="s2")).preferences
        run(g.sources.retire("s1"))
        run(g.sources.retire("s2"))
        before = run(g.preferences.versions(p.id))
        assert [(v.about_entity, v.is_current) for v in before] == [(second, False), (first, False)]
        res = run(g.entities.merge(ACME, ACME_INC))
        [moved] = [rw.id for rw in res.merges[0].rewrites if rw.kind == "preference"]
        assert {v.about_entity for v in run(g.preferences.versions(moved))} <= {ACME, GLOBEX}
        assert len(run(g.preferences.versions(moved))) == len(before)
        run(g.entities.unmerge(res.merges[0].id))
        assert run(g.preferences.versions(p.id)) == before
    g = fresh_graph("merge", resolver="exact")
    run(g.insert.facts({"entities": FACTS["entities"]}))
    pref = {"subject_entity": ADA, "key": "vendor", "value_entity": GLOBEX}
    run(g.insert.facts({"preferences": [{**pref, "about_entity": ACME_INC}]}, source_id="s1"))
    [now] = run(g.insert.facts({"preferences": [{**pref, "about_entity": ACME}]}, source_id="s2")).preferences
    res = run(g.entities.merge(ACME, ACME_INC))
    assert [rw for rw in res.merges[0].rewrites if rw.kind == "preference"] == []
    kept = run(g.preferences.get(now.id))
    assert (kept.about_entity, kept.is_current, kept.revision) == (ACME, True, now.revision)
    assert len(run(g.preferences.versions(now.id))) == 2


def test_unmerge_refuses_to_overwrite_a_preference_written_since_under_a_moved_id():
    g = fresh_graph("merge", resolver="exact")
    run(g.insert.facts({"entities": FACTS["entities"]}))
    pref = {"subject_entity": ADA, "key": "vendor", "value_entity": ACME_INC}
    [old] = run(g.insert.facts({"preferences": [pref]}, source_id="s1")).preferences
    run(g.sources.retire("s1"))
    res = run(g.entities.merge(ACME, ACME_INC))
    run(g.preferences.create(ADA, "vendor", GLOBEX, id=old.id))
    with pytest.raises(ConflictError):
        run(g.entities.unmerge(res.merges[0].id))
    kept = run(g.preferences.get(old.id))
    assert (kept.value_entity, kept.is_current) == (GLOBEX, True)


@pytest.mark.skipif(not AUTO_COMMIT, reason="only an auto-commit store keeps the writes before a cut")
@pytest.mark.parametrize("explicit", [{}, {"id": "preference:vendor"}], ids=["moved", "kept id"])
def test_a_merge_or_unmerge_cut_off_at_any_write_keeps_a_retired_preference_and_a_retry_moves_it(monkeypatch, explicit):
    old = explicit.get("id") or preference_id(ADA, "preference", "vendor", ACME_INC)
    new = explicit.get("id") or preference_id(ADA, "preference", "vendor", ACME)

    def retired():
        g = fresh_graph("merge", resolver="exact")
        run(g.insert.facts({"entities": FACTS["entities"]}))
        pref = {"subject_entity": ADA, "key": "vendor", "value_entity": ACME_INC, "about_entity": ACME_INC, **explicit}
        run(g.insert.facts({"preferences": [pref]}, source_id="s1"))
        run(g.sources.retire("s1"))
        return g

    def history(g, pid):
        return [(p.value_entity, p.about_entity, p.is_current) for p in run(g.preferences.versions(pid))]

    g = retired()
    with cut_store_write(g, monkeypatch) as merging:
        merge = run(g.entities.merge(ACME, ACME_INC)).merges[0]
    assert history(g, new) == [(ACME, ACME, False)]
    with cut_store_write(g, monkeypatch) as undoing:
        run(g.entities.unmerge(merge.id))
    assert history(g, old) == [(ACME_INC, ACME_INC, False)]
    for cut in range(len(merging)):
        g = retired()
        with cut_store_write(g, monkeypatch, cut), pytest.raises(ConnectionError):
            run(g.entities.merge(ACME, ACME_INC))
        with suppress(NotFoundError):
            run(g.entities.merge(ACME, ACME_INC))
        assert history(g, new) == [(ACME, ACME, False)], f"cut at write {cut}: {merging[cut]}"
        run(g.close())
    for cut in range(len(undoing)):
        g = retired()
        merge = run(g.entities.merge(ACME, ACME_INC)).merges[0]
        with cut_store_write(g, monkeypatch, cut), pytest.raises(ConnectionError):
            run(g.entities.unmerge(merge.id))
        try:
            run(g.entities.unmerge(merge.id))
        except ValidationError as exc:
            assert exc.code == "merge_reverted"
        assert history(g, old) == [(ACME_INC, ACME_INC, False)], f"cut at write {cut}: {undoing[cut]}"
        run(g.close())


def test_unmerge_moves_nothing_back_when_the_moved_preference_was_deleted_and_stated_again():
    g = fresh_graph("merge", resolver="exact")
    run(g.insert.facts({"entities": FACTS["entities"]}))
    vendor = {"subject_entity": ADA, "key": "vendor"}
    first = {**vendor, "value_entity": ACME_INC, "event_time": "2010-01-01"}
    run(g.insert.facts({"preferences": [first]}, source_id="s1"))
    run(g.sources.retire("s1"))
    merge = run(g.entities.merge(ACME, ACME_INC)).merges[0]
    run(g.preferences.delete(preference_id(ADA, "preference", "vendor", ACME)))
    run(g.insert.facts({"preferences": [{**vendor, "value_entity": ACME, "event_time": "2020-01-01"}]}, source_id="s3"))
    run(g.entities.unmerge(merge.id))
    ids = [preference_id(ADA, "preference", "vendor", value) for value in (ACME, ACME_INC)]
    kept = [p for pid in ids if run(g.preferences.get(pid)) for p in run(g.preferences.versions(pid))]
    assert [(p.value_entity, p.is_current, p.event_time.year) for p in kept] == [(ACME, True, 2020)]


@pytest.mark.parametrize("explicit", [{}, {"id": "preference:vendor"}], ids=["moved", "kept id"])
def test_unmerge_leaves_a_retired_preference_stated_again_since_on_the_survivor(monkeypatch, explicit):
    vendor = {"subject_entity": ADA, "key": "vendor"}
    old = explicit.get("id") or preference_id(ADA, "preference", "vendor", ACME_INC)
    new = preference_id(ADA, "preference", "vendor", ACME)

    def merged():
        g = fresh_graph("merge", resolver="exact")
        run(g.insert.facts({"entities": FACTS["entities"]}))
        first = {**vendor, **explicit, "value_entity": ACME_INC, "event_time": "2010-01-01"}
        run(g.insert.facts({"preferences": [first]}, source_id="s1"))
        run(g.sources.retire("s1"))
        before = history(g, old)
        merge = run(g.entities.merge(ACME, ACME_INC)).merges[0]
        again = {**vendor, **explicit, "value_entity": ACME, "event_time": "2020-01-01"}
        run(g.insert.facts({"preferences": [again]}, source_id="s3"))
        return g, merge, before

    def history(g, pid):
        return [(p.value_entity, p.event_time.year, p.is_current) for p in run(g.preferences.versions(pid))]

    g, merge, before = merged()
    with cut_store_write(g, monkeypatch) as writes:
        run(g.entities.unmerge(merge.id))
    whole = [(ACME, 2020, True)]
    assert (history(g, old), history(g, new)) == (before, whole)
    for cut in range(len(writes) if AUTO_COMMIT else 0):
        g, merge, _ = merged()
        with cut_store_write(g, monkeypatch, cut), pytest.raises(ConnectionError):
            run(g.entities.unmerge(merge.id))
        try:
            run(g.entities.unmerge(merge.id))
        except ValidationError as exc:
            assert exc.code == "merge_reverted"
        assert (history(g, old), history(g, new)) == (before, whole), f"cut at write {cut}: {writes[cut]}"
        run(g.close())


def _picked(explicit):
    g = fresh_graph("merge", resolver="exact")
    for name in ("Acme", "Acme Widgets", "Globex"):
        run(g.entities.create(name, "Company"))
    rel = run(g.relations.create(ACME_INC, "PARTNER_OF", GLOBEX))
    made = run(g.decisions.create("Pick", steps=[rel.id], actor_entity=ACME_INC, **explicit))
    return g, run(g.entities.merge(ACME, ACME_INC)).merges[0], made.id


def _picks(g):
    decisions = sorted((d.id, [s.relation_id for s in d.steps]) for d in run(g.decisions.list()).items)
    return decisions, sorted(n["id"] for n in run(g.store.match_nodes(g.namespace, L_STEP)))


@pytest.mark.skipif(not AUTO_COMMIT, reason="only an auto-commit store keeps the writes before a cut")
@pytest.mark.parametrize("explicit", [{"id": "decision:pick"}, {}], ids=["explicit id", "moved id"])
def test_an_unmerge_cut_off_at_any_write_keeps_the_decision_steps_after_a_retry(monkeypatch, explicit):
    g, merge, did = _picked(explicit)
    with cut_store_write(g, monkeypatch) as writes:
        run(g.entities.unmerge(merge.id))
    whole = _picks(g)
    assert whole[0] == [(did, [relation_id(ACME_INC, "PARTNER_OF", GLOBEX)])]
    for cut in range(len(writes)):
        g, merge, _ = _picked(explicit)
        with cut_store_write(g, monkeypatch, cut), pytest.raises(ConnectionError):
            run(g.entities.unmerge(merge.id))
        try:
            run(g.entities.unmerge(merge.id))
        except ValidationError as exc:
            assert exc.code == "merge_reverted"
        assert _picks(g) == whole, f"cut at write {cut}: {writes[cut]}"
        run(g.close())


def _owned():
    g = fresh_graph("merge", resolver="exact")
    owns = {"type": "OWNS", "to_entity": GLOBEX}
    entities = [{"type": "Company", "name": n} for n in ("Acme", "Acme Widgets", "Globex", "Acme Widget")]
    relations = [
        {"from_entity": ACME, "event_time": "2020-01-01", **owns},
        {"from_entity": ACME_INC, "event_time": "2023-01-01", **owns},
    ]
    run(g.insert.facts({"entities": entities, "relations": relations}))
    return g, relation_id(ACME, "OWNS", GLOBEX)


def test_unmerge_restores_a_survivor_relation_and_the_certification_the_merge_ended():
    g, rid = _owned()
    run(g.relations.certify(rid, by="ann", note="Read the filing."))
    merged = run(g.entities.merge(ACME, ACME_INC))
    assert run(g.relations.get(rid)).certified_by is None
    run(g.entities.unmerge(merged.merges[0].id))
    rel = run(g.relations.get(rid))
    assert (rel.revision, rel.event_time.year, rel.certified_by) == (1, 2020, "ann")
    assert [(c.by, c.until, c.note) for c in rel.certifications] == [("ann", None, "Read the filing.")]


def test_merge_and_unmerge_keep_the_created_at_of_a_decision_that_moves_with_its_actor():
    g, _ = _owned()
    made = run(g.decisions.create("Pick Postgres", actor_entity=ACME_INC)).created_at
    merged = run(g.entities.merge(ACME, ACME_INC))
    assert [d.created_at for d in run(g.decisions.list()).items] == [made]
    run(g.entities.unmerge(merged.merges[0].id))
    assert [(d.actor_entity, d.created_at) for d in run(g.decisions.list()).items] == [(ACME_INC, made)]


def test_merging_a_pair_again_after_an_unmerge_keeps_the_earlier_merge_and_its_undo():
    g, _ = _owned()
    first = run(g.entities.merge(ACME, ACME_INC)).merges[0]
    undone = run(g.entities.unmerge(first.id)).merge
    again = run(g.entities.merge(ACME, ACME_INC)).merges[0]
    listed = {(m.created_at, m.reverted_at) for m in run(g.entities.merges(ACME)).items}
    assert listed == {(first.created_at, undone.reverted_at), (again.created_at, None)}
    assert again.id == first.id


def test_unmerge_gives_a_survivor_its_own_spelling_of_an_alias_back():
    g = _graph()
    run(g.entities.update(ACME, aliases=["zz", "Kept"]))
    run(g.entities.update(ACME_INC, aliases=["ZZ", "kept"]))
    [merge] = run(g.entities.merge(ACME, ACME_INC)).merges
    assert merge.replaced_aliases == ["zz"] and "ZZ" in run(g.entities.get(ACME)).aliases
    assert run(g.entities.unmerge(merge.id)).survivor.aliases == ["Kept", "zz"]
    run(g.entities.update(ACME, remove_aliases=["zz"]))
    [again] = run(g.entities.merge(ACME, ACME_INC)).merges
    run(g.entities.update(ACME, aliases=["zz"]))
    assert "ZZ" in run(g.entities.get(ACME)).aliases
    assert run(g.entities.unmerge(again.id)).survivor.aliases == ["Kept", "zz"]


@pytest.mark.parametrize("own", [[], ["ax"]])
@pytest.mark.parametrize("order", list(permutations(range(3))))
def test_unmerging_in_any_order_leaves_a_survivor_the_aliases_it_had(order, own):
    g = fresh_graph("merge")
    spelled = [["ax", "strasse"], ["AX"], ["Ax", "STRASSE"]]
    run(g.entities.create("Globex", "Company", aliases=own))
    merges = []
    for i, aliases in enumerate(spelled):
        run(g.entities.create(f"N{i}", "Company", aliases=aliases))
        merges.append(run(g.entities.merge(GLOBEX, f"company:n{i}")).merges[0].id)
    live = set(range(3))
    for i in order:
        run(g.entities.unmerge(merges[i]))
        live.remove(i)
        brought = {a.casefold() for j in live for a in (f"N{j}", *spelled[j])}
        left = run(g.entities.get(GLOBEX)).aliases
        assert sorted(a.casefold() for a in left) == sorted(brought | set(own))
        assert run(g.entities.get(f"company:n{i}")).aliases == spelled[i]
    assert left == own


def test_an_absorbed_id_finds_its_merge_and_errors_name_the_survivor():
    g, _ = _owned()
    run(g.entities.create("Acme Labs", "Company"))
    run(g.entities.merge(ACME_INC, "company:acme-labs"))
    merge_id = run(g.entities.merge(ACME, ACME_INC)).merges[0].id
    assert [m.id for m in run(g.entities.merges(ACME_INC)).items] == [merge_id]
    said = f"it was merged into {ACME!r} by merge {merge_id}"
    with pytest.raises(NotFoundError, match=said):
        run(g.entities.update(ACME_INC, aliases=["AW"]))
    with pytest.raises(NotFoundError, match=said):
        run(g.neighbors(ACME_INC))
    with pytest.raises(NotFoundError, match=r"unmerge takes a merge id \(entitymerge:\.\.\.\)"):
        run(g.entities.unmerge(ACME))


def test_unmerge_brings_back_a_decision_alternative_the_merge_folded():
    g = fresh_graph("merge")
    for name in ("Fjord Tiles", "Azulejos Lisboa", "Azulejos Porto"):
        run(g.entities.create(name, "Company"))
    options = ["company:azulejos-lisboa", "company:azulejos-porto"]
    decision = run(
        g.decisions.create("Pick the tiles", outcome_entity="company:fjord-tiles", alternative_entities=options)
    )
    merged = run(g.entities.merge(*options))
    assert run(g.decisions.get(decision.id)).alternative_entities == options[:1]

    run(g.entities.unmerge(merged.merges[0].id))

    assert run(g.decisions.get(decision.id)).alternative_entities == options


def test_2299_erase_reaches_the_decision_an_unmerge_gives_back():
    for steps, left in (
        ("a ann, merge, b anne", ["ann"]),
        ("a ann, b anne, merge", ["ann"]),
        ("hand ann, merge, b anne", ["ann"]),
        ("a ann, hand anne, merge, b anne", ["ann", "anne"]),
        ("a ann, b anne, c anne, merge", ["ann", "anne"]),
        ("a ann, merge, b anne, c anne", ["ann", "anne"]),
        ("a ann, merge, b anne, hand anne", ["ann", "anne"]),
    ):
        g = fresh_graph("src")
        for name in ("Ann", "Anne"):
            run(g.entities.create(name, "Person"))
        for step in steps.split(", "):
            if step == "merge":
                [merge] = run(g.entities.merge("person:ann", "person:anne")).merges
                continue
            who, name = step.split()
            pick = {"title": "Pick", "actor_entity": f"person:{name}", "rationale": who}
            facts = {"entities": [{"type": "Person", "name": name.title()}], "decisions": [pick]}
            run(g.insert.facts(facts, source_id=None if who == "hand" else who))
        run(g.entities.unmerge(merge.id))
        assert sorted(d.actor_entity for d in run(g.decisions.list()).items) == ["person:ann", "person:anne"], steps
        run(g.sources.erase("b"))
        assert sorted(d.actor_entity for d in run(g.decisions.list()).items) == [f"person:{n}" for n in left], steps


@pytest.mark.parametrize("cut_off", ["merge", "unmerge"])
def test_2299_erase_reaches_the_decision_after_a_merge_or_unmerge_cut_off_at_any_write(monkeypatch, cut_off):
    def picked():
        g = fresh_graph("src")
        for source, name in (("a", "Ann"), ("b", "Anne")):
            pick = {"title": "Pick", "actor_entity": f"person:{name.lower()}", "rationale": source}
            facts = {"entities": [{"type": "Person", "name": name}], "decisions": [pick]}
            run(g.insert.facts(facts, source_id=source))
        if cut_off == "unmerge":
            run(g.entities.merge("person:ann", "person:anne"))
        return g

    def undo(g):
        [merge] = run(g.entities.merges("person:ann")).items
        if merge.reverted_at is None:
            run(g.entities.unmerge(merge.id))

    def act(g):
        run(g.entities.merge("person:ann", "person:anne")) if cut_off == "merge" else undo(g)

    def left(g):
        undo(g)
        before = sorted(d.actor_entity for d in run(g.decisions.list()).items)
        run(g.sources.erase("b"))
        return before, [d.actor_entity for d in run(g.decisions.list()).items]

    whole = (["person:ann", "person:anne"], ["person:ann"])
    g = picked()
    with cut_store_write(g, monkeypatch) as writes:
        act(g)
    assert left(g) == whole
    for cut in range(len(writes) if AUTO_COMMIT else 0):
        g = picked()
        with cut_store_write(g, monkeypatch, cut), pytest.raises(ConnectionError):
            act(g)
        with suppress(NotFoundError):
            act(g)
        assert left(g) == whole, f"cut at write {cut}: {writes[cut]}"
        run(g.close())
