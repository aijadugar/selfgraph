import itertools
import re

import pytest
from helpers import (
    ANN_ACME_GLOBEX,
    as_read,
    cli,
    employment_graph,
    extracting_llm,
    fresh_graph,
    json_file,
    mcp_session,
    new_graph,
    run,
    utc,
    works_at,
)

from selfgraph import ConflictError, Extraction, NotFoundError, ValidationError, ids
from selfgraph.runtime import settings_from_env

SPEC = {
    "entities": [{"name": "Person"}, {"name": "Company"}],
    "relations": [
        {"type": "WORKS_AT", "aliases": ["employed by"], "from": {"types": ["Person"], "max_count": 1}},
        {"type": "CEO_OF", "to": {"max_count": 1}},
        {"type": "KNOWS"},
    ],
}
PEOPLE = [*ANN_ACME_GLOBEX, {"type": "Person", "name": "Bob"}, {"type": "Company", "name": "Initech"}]
ACME = ids.relation_id("person:ann", "WORKS_AT", "company:acme")
GLOBEX = ids.relation_id("person:ann", "WORKS_AT", "company:globex")


@pytest.mark.parametrize("side", ["from", "to"])
@pytest.mark.parametrize("default_time", [False, True])
def test_strict_retired_historical_replay(side, default_time):
    spec = {
        "entities": [{"name": "Person"}, {"name": "Company"}],
        "relations": [{"type": "WORKS_AT", side: {"max_count": 1}}],
    }
    g = fresh_graph("contra", schema=spec, schema_mode="strict")

    def fact(company, year):
        rel = works_at(company, year)
        if side == "to":
            rel["from_entity"], rel["to_entity"] = rel["to_entity"], rel["from_entity"]
        return rel

    old = fact("acme", 2020)
    run(g.insert.facts({"entities": ANN_ACME_GLOBEX, "relations": [old]}))
    run(g.insert.facts({"relations": [fact("globex", 2023)]}, contradiction="supersede"))
    rid = ids.relation_id(old["from_entity"], old["type"], old["to_entity"])
    before = run(g.relations.versions(rid))
    replay = {k: v for k, v in old.items() if k != "event_time"} if default_time else old
    options = {"event_time": "2020-01-01"} if default_time else {}
    result = run(g.insert.facts({"relations": [replay, replay]}, **options))
    assert result.warnings == []
    assert as_read(result.relations) == before
    assert run(g.relations.versions(rid)) == before
    assert run(g.relations.get(rid)) is None
    assert len(run(g.relations.list()).items) == 1
    for year in (2023, 2024):
        for batch in ([fact("acme", year)], [old, fact("acme", year)], [fact("acme", year), old]):
            with pytest.raises(ValidationError, match="would exceed max_count"):
                run(g.insert.facts({"relations": batch}))
            assert run(g.relations.versions(rid)) == before


def graph(**kwargs):
    g = fresh_graph("contra", schema=SPEC, **kwargs)
    run(g.insert.facts({"entities": PEOPLE}))
    return g


async def collect(items):
    return [r.id async for r in items]


def insert(g, *relations, **kwargs):
    return run(g.insert.facts({"relations": list(relations)}, **kwargs))


@pytest.mark.parametrize(
    ("first", "second"),
    [(("acme", 2020), ("globex", 2023)), (("globex", 2023), ("acme", 2020))],
    ids=["newer-fact", "older-fact"],
)
def test_warn_keeps_both_and_names_the_conflicting_relation(first, second):
    g = graph()
    insert(g, works_at(*first))
    result = insert(g, works_at(*second))
    new, old = (ids.relation_id("person:ann", "WORKS_AT", f"company:{c}") for c, _ in (second, first))
    assert [(w.code, w.message) for w in result.warnings] == [
        (
            "contradiction",
            f"relation {new} contradicts current WORKS_AT relation(s) {old} at from entity person:ann (max_count 1)",
        )
    ]
    assert {r.id for r in run(g.relations.list()).items} == {ACME, GLOBEX}


def test_off_skips_max_count_checks_and_in_batch_conflicts_warn_once_in_any_schema_mode():
    g = graph(contradiction="off")
    insert(g, works_at("acme", 2020))
    assert insert(g, works_at("globex", 2023)).warnings == []
    assert insert(g, works_at("acme"), works_at("globex", 2024)).warnings == []
    assert len(run(g.relations.list()).items) == 2
    for mode in ("warn", "off"):
        g = graph(schema_mode=mode)
        assert [w.code for w in insert(g, works_at("acme"), works_at("globex")).warnings] == ["contradiction"]
        assert {r.id for r in run(g.relations.list()).items} == {ACME, GLOBEX}


def test_supersede_retires_the_older_relation_in_place():
    g = graph(contradiction="supersede")
    insert(g, works_at("acme", 2020))
    result = insert(g, works_at("globex", 2023))
    assert [(w.code, w.message) for w in result.warnings] == [
        (
            "relation_superseded",
            f"relation {ACME} was superseded by {GLOBEX}, a newer WORKS_AT relation at from entity person:ann "
            "(max_count 1)",
        )
    ]
    assert run(g.relations.get(ACME)) is None
    [old] = run(g.relations.versions(ACME))
    assert (old.revision, old.is_current, old.invalidated_at, old.invalidated_by) == (1, False, utc(2023), GLOBEX)
    assert run(g.relations.get(GLOBEX)).invalidated_at is None
    assert [r.id for r in run(g.relations.list()).items] == [GLOBEX]
    listed = run(g.relations.list(include_invalidated=True)).items
    assert sorted((r.id, r.is_current) for r in listed) == sorted([(ACME, False), (GLOBEX, True)])
    assert run(collect(g.relations.iterate(include_invalidated=True))) == [r.id for r in listed]


@pytest.mark.parametrize("flag", ["false", "no", 0, 1])
def test_list_and_versions_flags_must_be_booleans(flag):
    g = graph(contradiction="supersede")
    insert(g, works_at("acme", 2020))
    insert(g, works_at("globex", 2023))
    kind = type(flag).__name__.replace("str", "string").replace("int", "number")
    with pytest.raises(ValidationError, match=rf"^include_invalidated must be a boolean, got {kind}$") as err:
        run(g.relations.list(include_invalidated=flag))
    assert (err.value.code, err.value.field) == ("invalid_argument", "include_invalidated")
    with pytest.raises(ValidationError, match=rf"^include_invalidated must be a boolean, got {kind}$"):
        run(collect(g.relations.iterate(include_invalidated=flag)))
    with pytest.raises(ValidationError, match=rf"^newest_first must be a boolean, got {kind}$"):
        run(g.relations.versions(ACME, newest_first=flag))
    with pytest.raises(ValidationError, match=rf"^newest_first must be a boolean, got {kind}$"):
        run(g.preferences.versions("preference:missing", newest_first=flag))
    assert [r.id for r in run(g.relations.list(include_invalidated=False)).items] == [GLOBEX]


def test_supersede_resolves_conflicts_within_a_batch_in_input_order():
    g = graph(contradiction="supersede")
    result = insert(g, works_at("acme", 2020), works_at("globex", 2023))
    assert [(r.id, r.is_current, r.invalidated_by) for r in result.relations] == [
        (ACME, False, GLOBEX),
        (GLOBEX, True, None),
    ]
    assert [w.code for w in result.warnings] == ["relation_superseded"]
    assert [r.id for r in run(g.relations.list()).items] == [GLOBEX]


def test_supersede_writes_an_older_fact_as_already_invalidated():
    g = graph(contradiction="supersede")
    insert(g, works_at("globex", 2023))
    result = insert(g, works_at("acme", 2020))
    assert [(w.code, w.message) for w in result.warnings] == [
        (
            "contradiction_out_of_order",
            f"relation {ACME} is older than current WORKS_AT relation {GLOBEX} at from entity person:ann, "
            f"so {GLOBEX} stays current",
        )
    ]
    [rel] = result.relations
    assert (rel.is_current, rel.invalidated_at, rel.invalidated_by) == (False, utc(2023), GLOBEX)
    assert [r.id for r in run(g.relations.list()).items] == [GLOBEX]
    assert [r.id for r in run(g.relations.list(include_invalidated=True)).items] == sorted([ACME, GLOBEX])
    assert [(r.id, r.is_current) for r in insert(g, works_at("acme", 2020)).relations] == [(ACME, False)]

    def valid(year):
        return {r.id for r in run(g.retrieve("Ann", as_of=utc(year))).subgraph.relations}

    assert (valid(2019), valid(2021), valid(2024)) == (set(), {ACME}, {GLOBEX})
    late = run(g.relations.create("person:ann", "WORKS_AT", "company:initech", event_time=utc(2022)))
    assert (late.is_current, late.invalidated_by) == (False, GLOBEX)


def test_create_without_event_time_supersedes_from_its_creation_time(capsys):
    g = graph(contradiction="supersede")
    insert(g, works_at("acme", 2020))
    rel = run(g.relations.create("person:ann", "WORKS_AT", "company:globex"))
    assert (rel.event_time, rel.is_current) == (None, True)
    assert run(g.relations.versions(ACME))[0].invalidated_at == rel.created_at
    printed = cli(g, ["relation", "create", "person:ann", "WORKS_AT", "company:initech"], capsys)
    assert run(g.relations.versions(GLOBEX))[0].invalidated_by == printed["id"]


def test_aliases_and_the_to_side_are_constrained():
    g = graph(contradiction="supersede")
    insert(g, works_at("acme", 2020))
    insert(g, {"from_entity": "person:ann", "type": "employed by", "to_entity": "company:globex"})
    assert run(g.relations.get(ACME)) is None
    insert(g, {"from_entity": "person:ann", "type": "CEO_OF", "to_entity": "company:acme"})
    insert(g, {"from_entity": "person:bob", "type": "CEO_OF", "to_entity": "company:acme"})
    assert run(g.relations.get(ids.relation_id("person:ann", "CEO_OF", "company:acme"))) is None
    insert(g, {"from_entity": "person:ann", "type": "KNOWS", "to_entity": "person:bob"})
    assert insert(g, {"from_entity": "person:ann", "type": "KNOWS", "to_entity": "company:acme"}).warnings == []


def test_restating_history_is_idempotent_and_a_newer_reassertion_supersedes_back():
    g = graph(contradiction="supersede")
    insert(g, works_at("acme", 2020))
    insert(g, works_at("globex", 2023))
    for _ in range(2):
        [rel] = insert(g, works_at("acme", 2020)).relations
        assert (rel.revision, rel.is_current, rel.invalidated_by) == (1, False, GLOBEX)
    [changed] = insert(g, works_at("acme", 2020, properties={"role": "dev"})).relations
    assert (changed.revision, changed.is_current, changed.invalidated_at) == (2, False, utc(2023))
    assert [r.id for r in run(g.relations.list()).items] == [GLOBEX]
    [rel] = insert(g, works_at("acme", 2024, properties={"role": "cto"})).relations
    assert (rel.revision, rel.is_current, rel.invalidated_at, rel.properties) == (3, True, None, {"role": "cto"})
    assert [v.revision for v in run(g.relations.versions(ACME))] == [3, 2, 1]
    assert run(g.relations.get(GLOBEX)) is None
    assert run(g.relations.versions(GLOBEX))[0].invalidated_by == ACME


def test_create_reasserts_a_retired_relation_with_a_warning_and_conflicts_on_a_current_one(caplog):
    g = graph(contradiction="supersede")
    insert(g, works_at("acme", 2020, properties={"role": "dev"}))
    insert(g, works_at("globex", 2023))
    with pytest.raises(ConflictError):
        run(g.relations.create("person:ann", "WORKS_AT", "company:globex"))
    with caplog.at_level("WARNING", logger="selfgraph"):
        rel = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time="2025-01-01"))
    assert (rel.revision, rel.is_current, rel.properties, rel.event_time) == (2, True, {}, utc(2025))
    assert run(g.relations.versions(GLOBEX))[0].invalidated_at == utc(2025)
    assert (
        f"schema warning [relation_reasserted]: relation {ACME} was invalidated by {GLOBEX} at 2023-01-01T00:00:00Z "
        "(revision 1); reasserted as revision 2 with exactly the given properties"
    ) in [r.getMessage() for r in caplog.records]


def test_create_warns_on_the_logger_and_honors_a_per_call_mode(caplog):
    g = graph(contradiction="off")
    run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time=utc(2020)))
    with caplog.at_level("WARNING", logger="selfgraph"):
        run(g.relations.create("person:ann", "WORKS_AT", "company:globex", contradiction="warn"))
    assert [r.getMessage() for r in caplog.records] == [
        f"schema warning [contradiction]: relation {GLOBEX} contradicts current WORKS_AT relation(s) {ACME} "
        "at from entity person:ann (max_count 1)"
    ]
    run(g.relations.delete(GLOBEX))
    run(g.relations.create("person:ann", "WORKS_AT", "company:globex", contradiction="supersede"))
    assert run(g.relations.get(ACME)) is None


def test_modes_are_validated():
    with pytest.raises(ValidationError, match="contradiction must be one of off, warn, supersede"):
        new_graph(contradiction="newest")
    g = graph()
    with pytest.raises(ValidationError, match="contradiction must be one of"):
        insert(g, works_at("acme"), contradiction="yes")
    with pytest.raises(ValidationError, match="contradiction must be one of"):
        run(g.relations.create("person:ann", "WORKS_AT", "company:acme", contradiction="yes"))


def test_settings_cli_and_mcp_carry_the_mode(capsys, monkeypatch, tmp_path):
    monkeypatch.setenv("SELFGRAPH_CONTRADICTION", "supersede")
    assert settings_from_env().contradiction == "supersede"
    g = graph()
    cli(g, ["--contradiction", "off", "relation", "list"], capsys)
    path = json_file(tmp_path, "o.json", {"relations": [works_at("acme", 2020), works_at("globex", 2023)]})
    printed = cli(g, ["insert", "facts", path, "--contradiction", "supersede"], capsys)
    assert [w["code"] for w in printed["warnings"]] == ["relation_superseded"]
    assert len(cli(g, ["relation", "list", "--include-invalidated"], capsys)["items"]) == 2

    with mcp_session("contra-mcp", schema=SPEC) as srv:
        run(srv.insert_facts({"entities": PEOPLE, "relations": [works_at("acme", 2020)]}))
        run(srv.create_relation("person:ann", "WORKS_AT", "company:globex", contradiction="supersede"))
        assert len(run(srv.list_relations())["items"]) == 1
        assert len(run(srv.list_relations(include_invalidated=True))["items"]) == 2


def test_decision_steps_may_name_a_retired_relation():
    g = graph(contradiction="supersede")
    insert(g, works_at("acme", 2020), works_at("globex", 2023))
    decision = {"title": "Joined Acme", "actor_entity": "person:ann", "steps": [ACME]}
    [dec] = run(g.insert.facts({"decisions": [decision]}, contradiction="off")).decisions
    assert [(s.relation_id, s.to_entity) for s in dec.steps] == [(ACME, "company:acme")]
    created = run(g.decisions.create("Left Acme", steps=[ACME, GLOBEX], actor_entity="person:ann"))
    assert [s.relation_id for s in created.steps] == [ACME, GLOBEX]
    with pytest.raises(ValidationError, match=r"^unknown references \(decisions\[0\]\.steps\[0\]='relation:ghost'\)"):
        run(g.insert.facts({"decisions": [{**decision, "steps": ["relation:ghost"]}]}))
    with pytest.raises(ValidationError, match="decision step references unknown relation 'relation:ghost'"):
        run(g.decisions.create("Joined Acme", steps=["relation:ghost"], actor_entity="person:ann"))


def test_reads_and_updates_of_a_retired_relation_name_who_retired_it(capsys):
    g = graph()
    insert(g, works_at("acme", 2020))
    insert(g, works_at("globex", 2023), contradiction="supersede")
    assert run(g.relations.get(ACME)) is None
    why = f"relation {ACME} was invalidated by {GLOBEX} at 2023-01-01T00:00:00Z; use relation versions"
    with pytest.raises(ValidationError, match=re.escape(why)) as retired:
        cli(g, ["relation", "get", ACME], capsys)
    assert retired.value.code == "relation_invalidated"
    expected = f"relation {ACME} was invalidated by {GLOBEX} at 2023-01-01T00:00:00Z; create it again"
    with pytest.raises(ValidationError, match=re.escape(expected)):
        run(g.relations.update(ACME, set_properties={"x": 1}))
    with pytest.raises(NotFoundError, match="'relation:ghost' does not exist"):
        cli(g, ["relation", "get", "relation:ghost"], capsys)
    with pytest.raises(NotFoundError, match="'relation:ghost' does not exist"):
        cli(g, ["relation", "versions", "relation:ghost"], capsys)
    with pytest.raises(NotFoundError, match="'preference:ghost' does not exist"):
        run(g.preferences.versions("preference:ghost"))
    with mcp_session("contra-get", schema=SPEC, contradiction="supersede") as srv:
        run(srv.insert_facts({"entities": PEOPLE, "relations": [works_at("acme", 2020), works_at("globex", 2023)]}))
        with pytest.raises(ValidationError, match=re.escape(f"relation {ACME} was invalidated by {GLOBEX}")) as mcp:
            run(srv.get_relation(ACME))
        assert mcp.value.code == "relation_invalidated"
        assert run(srv.get_relation("relation:ghost")) is None
        for versions, ghost in (
            (srv.relation_versions, "relation:ghost"),
            (srv.preference_versions, "preference:ghost"),
        ):
            with pytest.raises(NotFoundError, match="does not exist"):
                run(versions(ghost))
        created = run(srv.create_relation("person:ann", "WORKS_AT", "company:initech"))
        assert [r["id"] for r in run(srv.list_relations())["items"]] == [created["id"]]
    assert run(g.relations.delete(ACME)).deleted_relation_versions == 1
    with pytest.raises(NotFoundError, match="does not exist"):
        run(g.relations.versions(ACME))


def test_strict_schema_rejects_a_max_count_conflict_unless_superseding_or_off():
    g = graph(schema_mode="strict")
    run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    with pytest.raises(ValidationError, match="would exceed max_count 1 for WORKS_AT at from entity person:ann"):
        run(g.relations.create("person:ann", "WORKS_AT", "company:globex"))
    with pytest.raises(ValidationError, match=f"relation {GLOBEX} would exceed max_count 1"):
        insert(g, works_at("globex"))
    assert [r.id for r in run(g.relations.list()).items] == [ACME]
    g = graph(schema_mode="strict", contradiction="off")
    run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    run(g.relations.create("person:ann", "WORKS_AT", "company:globex"))
    assert insert(g, works_at("acme"), works_at("initech")).warnings == []
    assert len(run(g.relations.list()).items) == 3
    g = graph(schema_mode="strict", contradiction="supersede")
    with pytest.raises(ValidationError, match="above max 1"):
        insert(g, works_at("acme"), works_at("globex"))
    assert run(g.relations.list()).items == []
    run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    assert run(g.relations.create("person:ann", "WORKS_AT", "company:globex")).is_current
    insert(g, works_at("initech"))
    assert [r.to_entity for r in run(g.relations.list()).items] == ["company:initech"]


def test_within_batch_conflicts_survive_aliases_case_and_extraction():
    spec = {**SPEC, "entities": [{"name": "Person", "aliases": ["Human"]}, {"name": "Company"}]}
    variants = [
        [("Person", "Ann", "WORKS_AT"), ("Person", "Ann", "employed by")],
        [("Human", "Ann", "WORKS_AT"), ("Person", "Ann", "WORKS_AT")],
        [("person", "Ann", "works at"), ("PERSON", "Ann", "WORKS_AT")],
    ]
    for (t1, n1, r1), (t2, n2, r2) in variants:
        g = fresh_graph("contra", schema=spec)
        companies = [{"type": "Company", "name": "Acme"}, {"type": "Company", "name": "Globex"}]
        ents = [{"type": t1, "name": n1}, {"type": t2, "name": n2}, *companies]
        rels = [
            {"from_entity": ids.entity_id(t1, n1), "type": r1, "to_entity": "company:acme"},
            {"from_entity": ids.entity_id(t2, n2), "type": r2, "to_entity": "company:globex"},
        ]
        result = run(g.insert.facts({"entities": ents, "relations": rels}))
        assert [w.code for w in result.warnings] == ["contradiction"], (t1, t2)
    llm = extracting_llm(
        [("person", "Ann"), ("company", "Acme"), ("company", "Globex")],
        [("Ann", "works at", "Acme"), ("Ann", "WORKS_AT", "Globex")],
    )
    result = run(fresh_graph("contra", schema=spec, llm=llm).insert.text("Ann works at Acme and at Globex."))
    assert [w.code for w in result.warnings] == ["contradiction"]


def test_surface_variants_that_share_an_id_are_one_relation_not_a_conflict():
    g = fresh_graph("contra", schema=SPEC)
    ents = [
        {"type": "Person", "name": "Ann"},
        {"type": "Company", "name": "Acme Corp"},
        {"type": "Company", "name": "Acme Inc"},
    ]
    result = run(g.insert.facts({"entities": ents, "relations": [works_at("acme"), works_at("acme")]}))
    assert [w.code for w in result.warnings] == ["rows_folded"] and {r.id for r in result.relations} == {ACME}


def test_a_child_type_with_the_same_name_is_a_different_entity_without_resolution():
    spec = {**SPEC, "entities": [*SPEC["entities"], {"name": "Manager", "parent": "Person"}]}
    ents = [*PEOPLE, {"type": "Manager", "name": "Ann"}]
    rels = [works_at("acme"), {**works_at("globex"), "from_entity": "manager:ann"}]
    exact = run(fresh_graph("contra", schema=spec).insert.facts({"entities": ents, "relations": rels}))
    assert exact.warnings == []
    g = fresh_graph("contra", schema=spec, resolver="default")
    run(g.insert.facts({"entities": PEOPLE, "relations": [works_at("acme")]}))
    merged = run(g.insert.facts({"entities": [{"type": "Manager", "name": "Ann"}], "relations": rels[1:]}))
    assert [w.code for w in merged.warnings] == ["entity_merged", "contradiction"]


def test_a_moved_relation_that_ties_with_a_retired_one_is_ranked():
    g = fresh_graph("contra", schema=SPEC, contradiction="supersede")
    run(g.insert.facts({"entities": PEOPLE, "relations": [works_at("initech", 2019), works_at("globex", 2020)]}))
    run(g.insert.facts({"entities": [], "relations": [works_at("initech", 2020), works_at("acme", 2020)]}))
    assert [r.to_entity for r in run(g.relations.list()).items] == ["company:acme"]
    for when, company in {"2019-06-01": "initech", "2021-01-01": "acme"}.items():
        found = run(g.neighbors("person:ann", as_of=when)).relations
        assert [r.to_entity for r in found] == [f"company:{company}"]


def test_equal_effective_times_are_not_out_of_order():
    at = utc(2024)
    g = graph(contradiction="supersede")
    insert(g, works_at("acme", 2024))
    result = insert(g, works_at("globex", 2024))
    assert [w.code for w in result.warnings] == ["relation_superseded"]
    assert result.relations[0].is_current
    g = graph(contradiction="supersede")
    run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time=at))
    assert run(g.relations.create("person:ann", "WORKS_AT", "company:globex", event_time=at)).is_current
    g = graph(contradiction="supersede")
    first = run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    later = run(g.relations.create("person:ann", "WORKS_AT", "company:globex", event_time=first.created_at))
    assert later.is_current and run(g.relations.get(ACME)) is None


@pytest.mark.parametrize("companies", [("acme", "globex"), ("globex", "acme")], ids=["acme-first", "globex-first"])
@pytest.mark.parametrize("year", [None, 2024], ids=["undated", "dated"])
def test_equal_effective_times_follow_input_then_write_order(companies, year):
    first, last = (ids.relation_id("person:ann", "WORKS_AT", f"company:{c}") for c in companies)
    g = graph(contradiction="supersede")
    result = insert(g, *(works_at(c, year) for c in companies))
    assert [(r.id, r.is_current) for r in result.relations] == [(first, False), (last, True)]
    insert(g, works_at("initech", 2000))
    insert(g, *(works_at(c, year) for c in companies))
    assert [r.id for r in run(g.relations.list()).items] == [last]
    g = graph(contradiction="supersede")
    insert(g, works_at(companies[0], 2024))
    assert insert(g, works_at(companies[1], 2024)).relations[0].is_current
    insert(g, works_at(companies[0], 2024), works_at(companies[1], 2024))
    assert [r.id for r in run(g.relations.list()).items] == [last]
    g = graph(contradiction="supersede")
    insert(g, *(works_at(c, 2024) for c in (*companies, companies[0])))
    assert [r.id for r in run(g.relations.list()).items] == [first]
    g = graph(contradiction="supersede")
    insert(g, works_at(companies[0], 2024))
    result = insert(g, works_at(companies[1], 2024), works_at(companies[0], 2024))
    assert [(w.code, w.message) for w in result.warnings] == [
        (
            "contradiction_out_of_order",
            f"relation {first} has the same effective time as, and was written before, current WORKS_AT relation "
            f"{last} at from entity person:ann, so {last} stays current",
        )
    ]


def test_a_noop_write_keeps_retired_equal_time_history():
    for companies in itertools.permutations(("acme", "globex", "initech")):
        g = graph(contradiction="supersede")
        for c in companies:
            insert(g, works_at(c, 2024))
        rids = [ids.relation_id("person:ann", "WORKS_AT", f"company:{c}") for c in companies]
        assert [r.id for r in run(g.relations.list()).items] == rids[-1:]
        before = {rid: run(g.relations.versions(rid)) for rid in rids}
        insert(g, works_at(companies[-1], 2024))
        assert {rid: run(g.relations.versions(rid)) for rid in rids} == before
        hooli = {"entities": [{"type": "Company", "name": "Hooli"}], "relations": [works_at("hooli", 2000)]}
        run(g.insert.facts(hooli))
        assert {rid: run(g.relations.versions(rid)) for rid in rids} == before


@pytest.mark.parametrize(
    "companies",
    list(itertools.permutations(("acme", "globex", "initech"))),
    ids=lambda companies: "-".join(companies),
)
def test_deleting_the_newest_equal_time_relation_restores_the_later_write(companies):
    g = graph(contradiction="supersede")
    rids = [ids.relation_id("person:ann", "WORKS_AT", f"company:{company}") for company in companies]
    for company in companies:
        insert(g, works_at(company, 2023))
    assert run(g.relations.delete(rids[2])).restored_relations == 1
    assert run(collect(g.relations.iterate(from_entity="person:ann"))) == [rids[1]]
    first = run(g.relations.versions(rids[0]))[0]
    assert (first.is_current, first.invalidated_by, first.invalidated_at) == (False, rids[1], utc(2023))
    restored = run(g.relations.versions(rids[1]))[0]
    assert (restored.revision, restored.is_current, restored.event_time) == (2, True, utc(2023))
    assert run(g.relations.delete(rids[1])).restored_relations == 1
    assert run(collect(g.relations.iterate(from_entity="person:ann"))) == [rids[0]]


def test_deleting_an_intermediate_relation_keeps_original_write_order():
    for companies in itertools.permutations(("acme", "globex", "initech", "hooli")):
        g = graph(contradiction="supersede")
        run(g.insert.facts({"entities": [{"type": "Company", "name": "Hooli"}]}))
        rids = [ids.relation_id("person:ann", "WORKS_AT", f"company:{company}") for company in companies]
        for company in companies:
            insert(g, works_at(company, 2023))
        assert run(g.relations.delete(rids[1])).restored_relations == 0
        assert run(g.relations.delete(rids[3])).restored_relations == 1
        assert run(collect(g.relations.iterate(from_entity="person:ann"))) == [rids[2]]


def test_a_supersede_reinsert_enforces_the_cap_on_existing_duplicates():
    g = graph()
    insert(g, works_at("acme"))
    insert(g, works_at("globex"))
    assert {r.id for r in run(g.relations.list()).items} == {ACME, GLOBEX}
    res = insert(g, works_at("acme", properties={"r": 1}), contradiction="supersede")
    assert [w.code for w in res.warnings] == ["relation_superseded"]
    assert [r.id for r in run(g.relations.list()).items] == [ACME]


@pytest.mark.parametrize("order", [1, -1], ids=["input-order", "reversed"])
def test_a_supersede_rerun_keeps_the_newest_fact_and_warns_once(order):
    g = graph()
    rels = [works_at("acme", 2020), works_at("globex", 2021)][::order]
    insert(g, *rels)
    res = insert(g, *rels, contradiction="supersede")
    assert [w.code for w in res.warnings] == ["relation_superseded" if order == 1 else "contradiction_out_of_order"]
    assert [r.id for r in run(g.relations.list()).items] == [GLOBEX]
    [old] = run(g.relations.versions(ACME))
    assert (old.is_current, old.invalidated_by, old.invalidated_at) == (False, GLOBEX, utc(2021))


def test_a_retired_fact_is_invalidated_by_the_next_newer_one():
    rels = [works_at("acme", 2019), works_at("initech", 2020), works_at("globex", 2022)]
    initech = ids.relation_id("person:ann", "WORKS_AT", "company:initech")
    warned = graph()
    insert(warned, *rels)
    insert(warned, *rels, contradiction="supersede")
    late = graph(contradiction="supersede")
    for rel in (rels[1], rels[2], rels[0]):
        insert(late, rel)
    for g in (warned, late):
        acme, mid = (run(g.relations.versions(rid))[0] for rid in (ACME, initech))
        assert (acme.invalidated_by, acme.invalidated_at) == (initech, utc(2020))
        assert (mid.invalidated_by, mid.invalidated_at) == (GLOBEX, utc(2022))

        def valid(year, month=1, g=g):
            return {r.id for r in run(g.retrieve("Ann", as_of=utc(year, month))).subgraph.relations}

        assert (valid(2019, 6), valid(2020, 6), valid(2023)) == ({ACME}, {initech}, {GLOBEX})


def test_a_late_middle_fact_corrects_the_retired_history_it_lands_in():
    rels = [works_at("acme", 2020), works_at("globex", 2022), works_at("initech", 2024)]
    globex = ids.relation_id("person:ann", "WORKS_AT", "company:globex")
    initech = ids.relation_id("person:ann", "WORKS_AT", "company:initech")
    orders = [(rels[0], rels[1], rels[2]), (rels[0], rels[2], rels[1]), (rels[2], rels[0], rels[1])]
    for order in orders:
        g = graph(contradiction="supersede")
        for rel in order:
            insert(g, rel)
        acme, mid = (run(g.relations.versions(rid))[0] for rid in (ACME, globex))
        assert (acme.invalidated_by, acme.invalidated_at) == (globex, utc(2022))
        assert (mid.invalidated_by, mid.invalidated_at) == (initech, utc(2024))

        def valid(year, g=g):
            return {r.id for r in run(g.retrieve("Ann", as_of=utc(year, 6))).subgraph.relations}

        assert (valid(2021), valid(2023), valid(2025)) == ({ACME}, {globex}, {initech})


def test_a_relation_ends_at_the_earliest_endpoint_that_displaces_it_in_any_order():
    spec = {
        "entities": [{"name": "Person"}, {"name": "Company"}],
        "relations": [
            {
                "type": "WORKS_AT",
                "from": {"types": ["Person"], "max_count": 1},
                "to": {"types": ["Company"], "max_count": 1},
            }
        ],
    }
    people = [{"type": t, "name": n} for t, n in (("Person", "Ann"), ("Person", "Bob"), ("Company", "Acme"))]
    people += [{"type": "Company", "name": n} for n in ("Globex", "Initech")]

    def link(person, company, year):
        return {
            "from_entity": f"person:{person}",
            "type": "WORKS_AT",
            "to_entity": f"company:{company}",
            "event_time": utc(year),
        }

    rels = [
        link("ann", "acme", 2020),
        link("ann", "globex", 2024),
        link("bob", "acme", 2022),
        link("ann", "initech", 2026),
    ]
    ann_acme, bob_acme = (ids.relation_id(f"person:{p}", "WORKS_AT", "company:acme") for p in ("ann", "bob"))
    for batches in ([[0], [1], [2]], [[2], [1], [0]], [[0], [3], [1, 2]], [[0, 1, 2, 3]]):
        g = fresh_graph("contra", schema=spec, contradiction="supersede")
        run(g.insert.facts({"entities": people}))
        for batch in batches:
            insert(g, *(rels[i] for i in batch))
        ended = run(g.relations.versions(ann_acme))[0]
        assert (ended.invalidated_by, ended.invalidated_at) == (bob_acme, utc(2022)), batches
        assert run(g.relations.get(bob_acme)).is_current


def test_undated_restatement_keeps_event_time_and_supersede_order():
    g = graph(contradiction="supersede")
    insert(g, works_at("acme", 2020), source_id="a")
    insert(g, works_at("acme"), source_id="b")
    current = run(g.relations.get(ACME))
    assert (current.event_time, current.revision, current.source_count) == (utc(2020), 1, 2)
    res = insert(g, works_at("globex", 2022), source_id="c")
    assert [w.code for w in res.warnings] == ["relation_superseded"]
    assert [r.id for r in run(g.relations.list()).items] == [GLOBEX]
    as_of = {r.id for r in run(g.retrieve("Ann", as_of=utc(2023))).subgraph.relations}
    assert as_of == {GLOBEX}


def test_withdrawn_relations_do_not_trigger_supersede_or_lose_invalidation():
    g = graph(contradiction="supersede")
    insert(g, works_at("acme", 2020), source_id="src-acme")
    run(g.insert.text("nothing happened.", source_id="src-acme", replace_source=True))
    older = insert(g, works_at("globex", 2019), source_id="src-globex")
    assert older.warnings == []
    assert [r.id for r in run(g.relations.list(from_entity="person:ann")).items] == [GLOBEX]
    [acme] = run(g.relations.versions(ACME))
    assert (acme.revision, acme.is_current) == (1, False)
    assert acme.invalidated_by and acme.invalidated_by.startswith("sv:")

    g = fresh_graph("contra", schema=SPEC, contradiction="supersede", resolver="default")
    ann_smith = "person:ann-smith"
    smith_acme = ids.relation_id(ann_smith, "WORKS_AT", "company:acme")
    run(
        g.insert.facts(
            {
                "entities": [*PEOPLE, {"type": "Person", "name": "Ann Smith", "aliases": ["Annie"]}],
                "relations": [
                    {
                        "from_entity": ann_smith,
                        "type": "WORKS_AT",
                        "to_entity": "company:acme",
                        "event_time": utc(2020),
                    }
                ],
            },
            source_id="src-withdrawn",
        )
    )
    run(g.insert.text("nothing happened.", source_id="src-withdrawn", replace_source=True))
    run(g.entities.update(ann_smith, aliases=["Annie"]))
    insert(
        g,
        {"from_entity": ann_smith, "type": "WORKS_AT", "to_entity": "company:globex", "event_time": utc(2024)},
        source_id="src-globex",
    )
    merged = run(
        g.insert.facts(
            {
                "entities": [{"type": "Person", "name": "Annie"}],
                "relations": [
                    {
                        "from_entity": "person:annie",
                        "type": "WORKS_AT",
                        "to_entity": "company:initech",
                        "event_time": utc(2022),
                    }
                ],
            },
            source_id="src-initech",
        )
    )
    [acme] = run(g.relations.versions(smith_acme))
    assert (acme.revision, acme.is_current) == (1, False)
    assert acme.invalidated_by and acme.invalidated_by.startswith("sv:")
    run(g.entities.unmerge(merged.merges[0].id))
    [after] = run(g.relations.versions(smith_acme))
    assert (after.revision, after.is_current, after.invalidated_by) == (1, False, acme.invalidated_by)

    class Judge:
        async def generate(self, *, system, user, output):
            return output(retired=[1])

    llm_spec = {**SPEC, "relations": [*SPEC["relations"], {"type": "LEFT"}]}
    g = fresh_graph("contra", schema=llm_spec, contradiction="llm", extraction="regex", llm=Judge())
    run(g.insert.facts({"entities": PEOPLE, "relations": [works_at("acme", 2020)]}))
    run(g.relations.create("person:ann", "LEFT", "company:acme", event_time=utc(2022)))
    late = insert(g, works_at("globex", 2019))
    assert [w.code for w in late.warnings] == ["contradiction_out_of_order"]
    assert run(g.relations.list(from_entity="person:ann", type="WORKS_AT")).items == []


def test_deleting_the_relation_that_superseded_another_restores_it():
    for remove in (lambda g: g.relations.delete(GLOBEX), lambda g: g.entities.delete("company:globex")):
        g = graph(contradiction="supersede")
        insert(g, works_at("acme", 2020))
        insert(g, works_at("globex", 2023))
        assert run(remove(g)).restored_relations == 1
        assert run(collect(g.relations.iterate(from_entity="person:ann"))) == [ACME]
        newest, retired = run(g.relations.versions(ACME))
        assert (newest.revision, newest.is_current, newest.invalidated_by) == (2, True, None)
        assert (newest.event_time, retired.invalidated_by) == (utc(2020), GLOBEX)
        tombstone = next(t for t in run(g.diff("1900-01-01")).relations_deleted if t.id == GLOBEX)
        assert tombstone.deleted_at == newest.created_at
        assert {r.id for r in run(g.retrieve("Ann", as_of=utc(2024))).subgraph.relations} == {ACME}
        assert run(g.relations.delete(ACME)).restored_relations == 0


def test_a_retired_relation_that_still_does_not_fit_is_repointed_to_what_displaces_it():
    initech = ids.relation_id("person:ann", "WORKS_AT", "company:initech")

    def jobs():
        g = graph(contradiction="supersede")
        for company, year in (("acme", 2019), ("globex", 2020), ("initech", 2022)):
            insert(g, works_at(company, year))
        return g

    g = jobs()
    assert run(g.relations.delete(GLOBEX)).restored_relations == 0
    assert run(collect(g.relations.iterate(from_entity="person:ann"))) == [initech]
    acme = run(g.relations.versions(ACME))[0]
    assert (acme.is_current, acme.invalidated_by, acme.invalidated_at) == (False, initech, utc(2022))
    assert {r.id for r in run(g.retrieve("Ann", as_of=utc(2021))).subgraph.relations} == {ACME}

    g = jobs()
    assert run(g.relations.delete(initech)).restored_relations == 1
    assert run(collect(g.relations.iterate(from_entity="person:ann"))) == [GLOBEX]
    acme = run(g.relations.versions(ACME))[0]
    assert (acme.is_current, acme.invalidated_by, acme.invalidated_at) == (False, GLOBEX, utc(2020))


def test_dedupe_repoints_what_a_folded_duplicate_retired_to_the_survivor():
    g = graph(contradiction="supersede")
    bob = run(g.relations.create("person:bob", "CEO_OF", "company:acme", event_time=utc(2020)))
    run(g.relations.create("person:ann", "CEO_OF", "company:acme", id="relation:c2", event_time=utc(2022)))
    assert run(g.relations.versions(bob.id))[0].invalidated_by == "relation:c2"
    run(g.relations.create("person:ann", "CEO_OF", "company:acme", id="relation:c1", contradiction="warn"))
    run(g.maintenance.dedupe_relations(dry_run=False))
    assert run(g.relations.versions(bob.id))[0].invalidated_by == "relation:c1"


USES = {
    "entities": [{"name": "Person"}, {"name": "Tool"}],
    "relations": [{"type": "USES", "from": {"types": ["Person"], "max_count": 2}}],
}


def uses(tool):
    return ids.relation_id("person:ann", "USES", f"tool:{tool}")


def tools(*names):
    g = fresh_graph("contra", schema=USES, contradiction="supersede")
    run(
        g.insert.facts(
            {"entities": [{"type": "Person", "name": "Ann"}, *({"type": "Tool", "name": n} for n in "abcd")]}
        )
    )
    for year, name in enumerate(names, 2020):
        run(g.relations.create("person:ann", "USES", f"tool:{name}", event_time=utc(year)))
    return g


def test_a_delete_settles_the_whole_endpoint_again_newest_first():
    g = tools("a", "b", "c", "d")
    assert run(g.relations.delete(uses("c"))).restored_relations == 1
    assert sorted(run(collect(g.relations.iterate(from_entity="person:ann")))) == sorted([uses("b"), uses("d")])
    a = run(g.relations.versions(uses("a")))[0]
    assert (a.is_current, a.invalidated_by, a.invalidated_at) == (False, uses("d"), utc(2023))

    g = tools("a", "b", "c")
    assert run(g.relations.delete(uses("b"))).restored_relations == 1
    assert sorted(run(collect(g.relations.iterate(from_entity="person:ann")))) == sorted([uses("a"), uses("c")])


def test_a_delete_counts_retired_history_at_the_other_endpoint():
    spec = {
        "entities": [{"name": "Person"}, {"name": "Company"}],
        "relations": [
            {
                "type": "WORKS_AT",
                "from": {"types": ["Person"], "max_count": 1},
                "to": {"types": ["Company"], "max_count": 1},
            }
        ],
    }
    people = [{"type": "Person", "name": n} for n in ("Ann", "Bob")]
    people += [{"type": "Company", "name": n} for n in ("Acme", "Globex", "Initech")]
    g = fresh_graph("contra", schema=spec, contradiction="supersede")
    run(g.insert.facts({"entities": people}))
    for person, company, year in (("ann", "acme", 2020), ("ann", "globex", 2021), ("bob", "acme", 2022)):
        insert(g, works_at(company, year, person=person))
    insert(g, works_at("initech", 2023, person="bob"))
    bob_acme = ids.relation_id("person:bob", "WORKS_AT", "company:acme")
    assert run(g.relations.delete(GLOBEX)).restored_relations == 0
    newest, first = run(g.relations.versions(ACME))
    assert (newest.is_current, newest.invalidated_by, newest.invalidated_at) == (False, bob_acme, utc(2022))
    assert (newest.revision, first.invalidated_by) == (first.revision + 1, GLOBEX)
    assert {r.id for r in run(g.retrieve("Ann", as_of=utc(2021, 6))).subgraph.relations} == {ACME}


BOTH_ENDS_SPEC = {
    "entities": [{"name": "Person"}, {"name": "Company"}],
    "relations": [
        {
            "type": "WORKS_AT",
            "from": {"types": ["Person"], "max_count": 1},
            "to": {"types": ["Company"], "max_count": 1},
        }
    ],
}


def backdate(g, how, rel):
    if how == "insert":
        return [w.code for w in insert(g, rel).warnings]
    rid = ids.relation_id(rel["from_entity"], rel["type"], rel["to_entity"])
    return run(g.relations.update(rid, event_time=rel["event_time"]))


def valid_at(g, *when):
    return {r.id for r in run(g.retrieve("Ann", as_of=utc(*when))).subgraph.relations}


@pytest.mark.parametrize("how", ["insert", "update"])
def test_moving_the_superseding_fact_earlier_reinstates_the_relation_it_retired(how):
    g = graph(contradiction="supersede")
    insert(g, works_at("acme", 2020))
    insert(g, works_at("globex", 2022))
    before = run(g.relations.get(GLOBEX)).created_at
    moved = backdate(g, how, works_at("globex", 2019))
    if how == "update":
        assert (moved.id, moved.is_current, moved.invalidated_by) == (GLOBEX, False, ACME)
    acme, old = run(g.relations.versions(ACME))
    globex = run(g.relations.versions(GLOBEX))[0]
    assert (acme.is_current, acme.revision, acme.event_time, acme.invalidated_by) == (True, 2, utc(2020), None)
    assert (old.is_current, old.invalidated_by, old.invalidated_at) == (False, GLOBEX, utc(2022))
    assert (globex.is_current, globex.invalidated_by, globex.invalidated_at) == (False, ACME, utc(2020))
    assert [r.id for r in run(g.relations.list()).items] == [ACME]
    assert (valid_at(g, 2019, 6), valid_at(g, 2021), valid_at(g, 2023)) == ({GLOBEX}, {ACME}, {ACME})
    held = run(g.retrieve("Ann", as_of=utc(2023), known_at=before)).subgraph.relations
    assert [r.id for r in held] == [GLOBEX]


@pytest.mark.parametrize("start", [2022, 2020], ids=["later", "same-time"])
@pytest.mark.parametrize("how", ["insert", "update"])
def test_moving_the_superseding_fact_later_keeps_the_retirement_it_caused(how, start):
    g = graph(contradiction="supersede")
    insert(g, works_at("acme", 2020))
    insert(g, works_at("globex", start))
    backdate(g, how, {**works_at("globex"), "event_time": utc(2025)})
    assert run(g.relations.get(GLOBEX)).is_current
    [acme] = run(g.relations.versions(ACME))
    assert (acme.is_current, acme.invalidated_by, acme.invalidated_at) == (False, GLOBEX, utc(start))
    first = {ACME} if start > 2020 else {GLOBEX}
    assert (valid_at(g, 2021), valid_at(g, 2023), valid_at(g, 2026)) == (first, {GLOBEX}, {GLOBEX})


@pytest.mark.parametrize("how", ["insert", "update"])
def test_moving_a_fact_later_keeps_older_facts_until_max_count_newer_ones_have_started(how):
    spec = {**SPEC, "relations": [{"type": "WORKS_AT", "from": {"types": ["Person"], "max_count": 2}}]}
    g = fresh_graph("contra", schema=spec, contradiction="supersede")
    run(g.insert.facts({"entities": PEOPLE}))
    initech = ids.relation_id("person:ann", "WORKS_AT", "company:initech")
    insert(g, works_at("acme", 2014))
    insert(g, works_at("globex", 2015))
    backdate(g, how, {**works_at("globex"), "event_time": utc(2018)})
    insert(g, works_at("initech", 2018))
    [acme] = run(g.relations.versions(ACME))
    assert (acme.is_current, acme.invalidated_at) == (False, utc(2018))
    assert (valid_at(g, 2016), valid_at(g, 2019)) == ({ACME, GLOBEX}, {GLOBEX, initech})


@pytest.mark.parametrize("how_move", ["insert", "update"])
@pytest.mark.parametrize("how_fact", ["insert", "update"])
def test_fact_inside_earlier_stretch_of_moved_relation_is_retired_at_arrival(how_move, how_fact):
    g = fresh_graph("contra", schema=SPEC, contradiction="supersede")
    run(g.insert.facts({"entities": PEOPLE}))
    insert(g, works_at("acme", 2012))
    backdate(g, how_move, {**works_at("acme"), "event_time": utc(2016)})
    if how_fact == "insert":
        insert(g, works_at("globex", 2014))
    else:
        run(g.relations.create("person:ann", "WORKS_AT", "company:globex", event_time=utc(2014)))
    [globex] = run(g.relations.versions(GLOBEX))
    assert (globex.is_current, globex.invalidated_by, globex.invalidated_at) == (False, ACME, utc(2014))
    assert (valid_at(g, 2013), valid_at(g, 2015), valid_at(g, 2017)) == ({ACME}, {ACME}, {ACME})


def test_fact_dated_before_multiple_higher_ranked_relations_retires_at_earliest_max_count_valid():
    spec = {**SPEC, "relations": [{"type": "WORKS_AT", "from": {"types": ["Person"], "max_count": 2}}]}
    g = fresh_graph("contra", schema=spec, contradiction="supersede")
    companies = [{"type": "Company", "name": f"Co{i}"} for i in range(5)]
    run(g.insert.facts({"entities": [*PEOPLE, *companies]}))
    co = [ids.relation_id("person:ann", "WORKS_AT", f"company:co{i}") for i in range(5)]
    run(g.relations.create("person:ann", "WORKS_AT", "company:co0", event_time=utc(2016)))
    run(
        g.insert.facts(
            {
                "relations": [
                    {
                        "from_entity": "person:ann",
                        "type": "WORKS_AT",
                        "to_entity": "company:co1",
                        "event_time": utc(2017),
                    }
                ]
            }
        )
    )
    run(
        g.insert.facts(
            {
                "relations": [
                    {
                        "from_entity": "person:ann",
                        "type": "WORKS_AT",
                        "to_entity": "company:co2",
                        "event_time": utc(2013),
                    }
                ]
            }
        )
    )
    run(g.relations.create("person:ann", "WORKS_AT", "company:co3", event_time=utc(2015)))
    run(g.relations.update(co[1], set_properties={"p": 1}))
    run(
        g.insert.facts(
            {
                "relations": [
                    {
                        "from_entity": "person:ann",
                        "type": "WORKS_AT",
                        "to_entity": "company:co2",
                        "event_time": utc(2019),
                    }
                ]
            }
        )
    )
    run(g.relations.create("person:ann", "WORKS_AT", "company:co4", event_time=utc(2012)))
    [co4] = run(g.relations.versions(co[4]))
    assert (co4.is_current, co4.invalidated_at) == (False, utc(2015))
    assert valid_at(g, 2015, 7) == {co[2], co[3]}


def test_an_insert_that_moves_a_fact_reports_what_it_stored():
    g = graph(contradiction="supersede")
    insert(g, works_at("acme", 2020))
    insert(g, works_at("globex", 2022))
    result = insert(g, works_at("acme", 2020), works_at("globex", 2019))
    stored = [run(g.relations.versions(rid))[0] for rid in (ACME, GLOBEX)]
    assert as_read(result.relations) == stored
    assert [(r.is_current, r.invalidated_by) for r in stored] == [(True, None), (False, ACME)]


@pytest.mark.parametrize("how", ["insert", "update"])
def test_a_fact_moved_into_the_middle_of_history_reinstates_only_the_newest(how):
    initech = ids.relation_id("person:ann", "WORKS_AT", "company:initech")
    g = graph(contradiction="supersede")
    for rel in (works_at("acme", 2019), works_at("initech", 2020), works_at("globex", 2022)):
        insert(g, rel)
    backdate(g, how, {**works_at("globex"), "event_time": utc(2019, 7)})
    acme, mid, globex = (run(g.relations.versions(rid))[0] for rid in (ACME, initech, GLOBEX))
    assert (acme.invalidated_by, acme.invalidated_at) == (GLOBEX, utc(2019, 7))
    assert (globex.invalidated_by, globex.invalidated_at) == (initech, utc(2020))
    assert (mid.is_current, mid.invalidated_by) == (True, None)
    assert (valid_at(g, 2019, 3), valid_at(g, 2019, 9), valid_at(g, 2021)) == ({ACME}, {GLOBEX}, {initech})


@pytest.mark.parametrize("how", ["insert", "update"])
def test_reinstating_counts_newer_facts_against_a_max_count_above_one(how):
    spec = {**SPEC, "relations": [{"type": "WORKS_AT", "from": {"types": ["Person"], "max_count": 2}}]}
    initech = ids.relation_id("person:ann", "WORKS_AT", "company:initech")
    g = fresh_graph("contra", schema=spec, contradiction="supersede")
    run(g.insert.facts({"entities": PEOPLE}))
    for rel in (works_at("acme", 2019), works_at("initech", 2020), works_at("globex", 2021)):
        insert(g, rel)
    assert run(g.relations.versions(ACME))[0].invalidated_by == GLOBEX
    backdate(g, how, works_at("initech", 2018))
    moved = run(g.relations.versions(initech))[0]
    assert (moved.invalidated_by, moved.invalidated_at) == (GLOBEX, utc(2021))
    assert sorted(r.id for r in run(g.relations.list()).items) == sorted([ACME, GLOBEX])


@pytest.mark.parametrize("how", ["insert", "update"])
@pytest.mark.parametrize("successor", [False, True], ids=["free", "displaced-at-the-other-end"])
def test_a_relation_capped_at_both_ends_is_reinstated_only_when_neither_end_displaces_it(how, successor):
    def link(person, company, year):
        return works_at(company, year, person=person)

    ann_acme, bob_acme, ann_globex = (
        ids.relation_id(f"person:{p}", "WORKS_AT", f"company:{c}")
        for p, c in (("ann", "acme"), ("bob", "acme"), ("ann", "globex"))
    )
    g = fresh_graph("contra", schema=BOTH_ENDS_SPEC, contradiction="supersede")
    run(g.insert.facts({"entities": PEOPLE}))
    insert(g, link("ann", "acme", 2020))
    insert(g, link("ann", "globex", 2022))
    if successor:
        insert(g, link("bob", "acme", 2024))
    backdate(g, how, link("ann", "globex", 2018))
    held, moved = (run(g.relations.versions(rid))[0] for rid in (ann_acme, ann_globex))
    assert (moved.invalidated_by, moved.invalidated_at) == (ann_acme, utc(2020))
    if successor:
        assert (held.is_current, held.invalidated_by, held.invalidated_at) == (False, bob_acme, utc(2024))
        assert run(g.relations.get(bob_acme)).is_current
    else:
        assert (held.is_current, held.invalidated_by) == (True, None)
    assert (valid_at(g, 2019), valid_at(g, 2023)) == ({ann_globex}, {ann_acme})


def test_restating_a_retired_relation_earlier_by_create_settles_the_other_end_it_sat_at():
    people = [{"type": "Person", "name": n} for n in ("Ann", "Bob", "Cy")]
    people += [{"type": "Company", "name": n} for n in ("Globex", "Initech")]

    def settled(how):
        g = fresh_graph("contra", schema=BOTH_ENDS_SPEC, contradiction="supersede")
        run(g.insert.facts({"entities": people}))
        for rid, person, company, when in (
            ("y", "cy", "initech", (2020, 8, 28)),
            ("b", "bob", "globex", (2020, 5, 30)),
            ("z", "ann", "globex", (2020, 9, 27)),
            ("x", "cy", "globex", (2020, 4, 30)),
        ):
            run(
                g.relations.create(
                    f"person:{person}", "WORKS_AT", f"company:{company}", id=f"relation:{rid}", event_time=utc(*when)
                )
            )
        if how == "insert":
            insert(g, {**works_at("globex", person="bob"), "id": "relation:b", "event_time": utc(2020, 3, 1)})
        else:
            run(
                g.relations.create(
                    "person:bob", "WORKS_AT", "company:globex", id="relation:b", event_time=utc(2020, 3, 1)
                )
            )
        x = run(g.relations.versions("relation:x"))[0]
        return (
            (x.is_current, x.invalidated_by, x.invalidated_at),
            {r.id for r in run(g.retrieve("Cy", as_of=utc(2020, 9, 1))).subgraph.relations},
            {r.id for r in run(g.relations.list()).items},
        )

    created = settled("create")
    assert created == settled("insert")
    assert created == ((False, "relation:y", utc(2020, 8, 28)), {"relation:y"}, {"relation:y", "relation:z"})


@pytest.mark.parametrize("dated", [False, True])
@pytest.mark.parametrize("reverse", [False, True])
def test_same_time_batch_replay_is_idempotent(dated, reverse):
    g = fresh_graph("same-time-replay", schema=SPEC, contradiction="supersede")
    facts = {"entities": PEOPLE, "relations": [works_at("acme"), works_at("globex")]}
    if reverse:
        facts["relations"].reverse()
    kwargs = {"event_time": "2024-01-01"} if dated else {}
    run(g.insert.facts(facts, **kwargs))
    before = sorted((r.id, r.revision, r.is_current) for r in run(g.relations.list(include_invalidated=True)).items)
    assert sum(current for _, _, current in before) == 1
    for _ in range(50):
        run(g.insert.facts(facts, **kwargs))
        after = sorted((r.id, r.revision, r.is_current) for r in run(g.relations.list(include_invalidated=True)).items)
        assert after == before


def capped_graph(from_max, to_max):
    spec = {
        "entities": [{"name": "Person"}, {"name": "Company"}],
        "relations": [
            {
                "type": "WORKS_AT",
                "from": {"types": ["Person"], "max_count": from_max},
                "to": {"types": ["Company"], "max_count": to_max},
            }
        ],
    }
    g = fresh_graph("contra", schema=spec, contradiction="supersede")
    run(g.insert.facts({"entities": PEOPLE}))
    return g


def retirements(g):
    return {
        r.id: (r.is_current, r.invalidated_by, r.invalidated_at)
        for r in run(g.relations.list(include_invalidated=True, limit=100)).items
    }


@pytest.mark.parametrize("how", ["insert", "create"])
def test_a_later_displacement_at_one_end_keeps_a_parallel_relations_earlier_retirement(how):
    g = capped_graph(2, 1)
    for rid, company, month in (("old", "initech", 1), ("new", "initech", 2), ("other", "acme", 12)):
        rel = {**works_at(company), "id": f"relation:{rid}", "event_time": utc(2020, month, 15)}
        if how == "insert":
            insert(g, rel)
        else:
            run(
                g.relations.create(
                    rel["from_entity"], "WORKS_AT", rel["to_entity"], id=rel["id"], event_time=rel["event_time"]
                )
            )
    old = run(g.relations.versions("relation:old"))[0]
    assert (old.is_current, old.invalidated_by, old.invalidated_at) == (False, "relation:new", utc(2020, 2, 15))
    assert {r.id for r in run(g.retrieve("Ann", as_of=utc(2020, 3, 1))).subgraph.relations} == {"relation:new"}


PARALLEL_ARRIVALS = {
    "three-parallel": (1, 2, [("f4", "ann", "acme", 10), ("f0", "ann", "acme", 11), ("f1", "ann", "acme", 12)]),
    "other-end-unread": (
        2,
        2,
        [
            ("f0", "ann", "initech", 3),
            ("f1", "ann", "acme", 4),
            ("f3", "ann", "initech", 11),
            ("f2", "bob", "initech", 12),
        ],
    ),
    "pair-at-third-relation": (
        2,
        2,
        [("f0", "bob", "acme", 6), ("f2", "bob", "initech", 3), ("f4", "bob", "acme", 1), ("f5", "ann", "acme", 9)],
    ),
    "limit-two-from": (
        2,
        1,
        [("f0", "ann", "acme", 7), ("f1", "ann", "acme", 3), ("f2", "ann", "acme", 4), ("f4", "ann", "initech", 2)],
    ),
    "mixed-ends": (
        2,
        1,
        [("f1", "ann", "acme", 7), ("f2", "ann", "acme", 5), ("f3", "ann", "initech", 8)],
    ),
}


@pytest.mark.parametrize("case", PARALLEL_ARRIVALS)
def test_parallel_relations_retire_at_the_earliest_end_whatever_the_arrival_order(case):
    from_max, to_max, facts = PARALLEL_ARRIVALS[case]
    rels = [
        {**works_at(company, person=person), "id": f"relation:{rid}", "event_time": utc(2020, month, 15)}
        for rid, person, company, month in facts
    ]
    arrived = capped_graph(from_max, to_max)
    for rel in rels:
        insert(arrived, rel)
    batch = capped_graph(from_max, to_max)
    insert(batch, *rels)
    assert retirements(arrived) == retirements(batch)


def _note(g, company, version, **kwargs):
    """Replace source "note" with text stating one WORKS_AT relation of Ann, or none.

    @param g (SelfGraph): the graph.
    @param company (str | None): the company Ann works at, or None for no relation.
    @param version (int): a number that makes each text a new version.
    @param kwargs (dict): extra insert.text options.
    @return (InsertResult): the insert result.
    """
    facts = {"entities": PEOPLE, "relations": [works_at(company)] if company else []}
    text = f"Ann works at {company} v{version}."
    return run(g.insert.text(text, source_id="note", replace_source=True, facts=facts, **kwargs))


def _current(g):
    return [r.id for r in run(g.relations.list()).items]


@pytest.mark.parametrize("schema", [None, SPEC])
def test_source_restating_an_earlier_relation_brings_it_back_under_supersede(schema):
    g = fresh_graph("contra", schema=schema, contradiction="supersede")
    _note(g, "acme", 0)
    _note(g, "globex", 1)
    res = _note(g, "acme", 2)
    assert res.source_diff.added == [ACME]
    assert [(r.id, r.is_current) for r in res.relations] == [(ACME, True)]
    assert _current(g) == [ACME]


@pytest.mark.parametrize("schema", [None, SPEC])
def test_source_restating_a_relation_before_its_retirement_leaves_it_retired(schema):
    g = fresh_graph("contra", schema=schema, contradiction="supersede")
    _note(g, "acme", 0, event_time=utc(2020, 1))
    _note(g, "globex", 1, event_time=utc(2020, 6))
    res = _note(g, "acme", 2, event_time=utc(2019, 1))
    assert [(r.id, r.is_current) for r in res.relations] == [(ACME, False)]
    assert _current(g) == [GLOBEX]


def test_replaced_source_brings_back_only_the_displaced_relations_it_states():
    g = fresh_graph("contra", schema=SPEC, contradiction="supersede")
    _note(g, "acme", 0, event_time=utc(2020, 3))
    res = _note(g, "globex", 1, event_time=utc(2020, 1))
    assert [(r.id, r.is_current) for r in res.relations] == [(GLOBEX, False)]
    assert _current(g) == [ACME]

    g = fresh_graph("contra", schema=SPEC, contradiction="supersede")
    _note(g, "acme", 0)
    _note(g, "globex", 1)
    _note(g, None, 2)
    assert _current(g) == []


class _EmployerLines:
    async def extract(self, document):
        """Read one "Ann works at COMPANY since DATE" relation per line.

        @param document (ParsedDocument): the text.
        @return (Extraction): the entities and relations.
        """
        relations = []
        for line in document.text.splitlines():
            company, since = line.removeprefix("Ann works at ").split(" since ")
            relations.append(works_at(company.lower(), event_time=since))
        return Extraction.model_validate({"entities": PEOPLE, "relations": relations})


def _employer(company, year):
    return f"Ann works at {company} since {year}-01-01"


def test_removed_source_brings_back_the_relation_another_source_still_states():
    g = fresh_graph("contra", schema=SPEC, contradiction="supersede", extractor=_EmployerLines())
    acme = _employer("Acme", 2020)
    run(g.insert.sync({"acme.md": acme, "globex.md": _employer("Globex", 2022)}, remove_missing=True))
    assert _current(g) == [GLOBEX]
    res = run(g.insert.sync({"acme.md": acme}, remove_missing=True))
    assert [(s.source_id, s.status) for s in res.sources] == [("acme.md", "unchanged"), ("globex.md", "removed")]
    assert _current(g) == [ACME]

    g = fresh_graph("contra", schema=SPEC, contradiction="supersede", extractor=_EmployerLines())
    run(g.insert.sync({"note.md": _employer("Acme", 2020)}, remove_missing=True))
    run(g.insert.sync({"note.md": _employer("Globex", 2022)}, remove_missing=True))
    run(g.insert.sync({}, remove_missing=True))
    assert _current(g) == []


def test_source_edit_brings_back_the_relation_another_source_still_states():
    g = fresh_graph("contra", schema=SPEC, contradiction="supersede")
    facts = {"entities": PEOPLE, "relations": [works_at("acme", 2020)]}
    run(g.insert.text("Ann works at Acme.", source_id="acme", facts=facts))
    _note(g, "globex", 0)
    assert _current(g) == [GLOBEX]
    _note(g, None, 1)
    assert _current(g) == [ACME]


def test_removed_source_settles_under_the_call_schema_and_mode():
    acme = _employer("Acme", 2020)
    for graph_schema, options, expected in [(None, {"schema": SPEC}, [ACME]), (SPEC, {"contradiction": "warn"}, [])]:
        g = fresh_graph("contra", schema=graph_schema, contradiction="supersede", extractor=_EmployerLines())
        run(g.insert.sync({"acme.md": acme, "globex.md": _employer("Globex", 2022)}, schema=SPEC))
        assert _current(g) == [GLOBEX]
        run(g.insert.sync({"acme.md": acme}, remove_missing=True, **options))
        assert _current(g) == expected


def test_removed_source_restores_the_displaced_relation_after_the_removed_one_ends():
    g = fresh_graph("contra", schema=SPEC, contradiction="supersede", extractor=_EmployerLines())
    acme = _employer("Acme", 2020)
    run(g.insert.sync({"acme.md": acme, "globex.md": _employer("Globex", 2022)}, remove_missing=True))
    run(g.insert.sync({"acme.md": acme}, remove_missing=True))
    assert _current(g) == [ACME]
    employers = run(g.neighbors("person:ann", types=["WORKS_AT"], direction="out", as_of=utc(2023, 6)))
    assert [n.entity.id for n in employers.neighbors] == ["company:globex"]
    [ended] = run(g.relations.versions(GLOBEX))
    assert run(g.relations.get(ACME)).event_time == ended.invalidated_at


@pytest.mark.parametrize(
    ("years", "removals", "employers"),
    [
        (
            {"Globex": 2015, "Acme": 2021, "Initech": 2023},
            [["Acme", "Initech"]],
            {utc(2022, 6): "acme", None: "globex"},
        ),
        (
            {"Acme": 2017, "Globex": 2019, "Initech": 2020},
            [["Globex"], ["Initech"]],
            {utc(2019, 6): "globex", utc(2021, 6): "initech", None: "acme"},
        ),
    ],
    ids=["together", "one_by_one"],
)
def test_removed_sources_restore_the_displaced_relation_after_every_removed_one_ends(years, removals, employers):
    g = fresh_graph("contra", schema=SPEC, contradiction="supersede", extractor=_EmployerLines())
    files = {}
    for company, year in years.items():
        files[f"{company.lower()}.md"] = _employer(company, year)
        run(g.insert.sync(dict(files)))
    for gone in removals:
        for company in gone:
            del files[f"{company.lower()}.md"]
        run(g.insert.sync(dict(files), remove_missing=True))
    for when, company in employers.items():
        found = run(g.neighbors("person:ann", types=["WORKS_AT"], direction="out", as_of=when))
        assert [n.entity.id for n in found.neighbors] == [f"company:{company}"]


def test_versions_say_why_a_version_ended():
    g = employment_graph("ended_reason", contradiction="supersede")
    acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time="2000-01-01"))
    globex = run(g.relations.create("person:ann", "WORKS_AT", "company:globex", event_time="2001-01-01"))
    knows = run(g.relations.create("person:ann", "KNOWS", "company:acme"))
    run(g.relations.end(knows.id))
    run(
        g.insert.facts(
            {"relations": [{"from_entity": "person:ann", "type": "ADVISES", "to_entity": "company:globex"}]},
            source_id="crm",
        )
    )
    run(g.sources.retire("crm"))
    advises = ids.relation_id("person:ann", "ADVISES", "company:globex")
    reasons = {
        rid: run(g.relations.versions(rid))[0].invalidated_reason for rid in (acme.id, globex.id, knows.id, advises)
    }
    assert reasons == {acme.id: "superseded", globex.id: None, knows.id: "ended", advises: "source"}
    listed = run(g.relations.list(as_of="2100-01-01", include_invalidated=True)).items
    assert {r.id: r.invalidated_reason for r in listed} == reasons
