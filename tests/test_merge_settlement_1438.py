import pytest
from helpers import FakeLLM, fresh_graph, run

from selfgraph import NotFoundError, SelfGraph, _ops, preference_id, relation_id


@pytest.mark.parametrize("survivor", ["person:ann", "person:annie"])
def test_merge_settles_and_unmerge_restores_relations_and_preferences(survivor):
    schema = {
        "relations": [{"type": "WORKS_AT", "from": {"types": ["Person"], "max_count": 1}, "to": {"types": ["Company"]}}]
    }
    g = fresh_graph("merge-settlement", schema=schema, contradiction="supersede")
    for name, kind in [
        ("Ann", "Person"),
        ("Annie", "Person"),
        ("Acme", "Company"),
        ("Globex", "Company"),
        ("HydraDB", "Database"),
    ]:
        run(g.entities.create(name, kind))
    run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time="2020-01-01"))
    run(g.relations.create("person:annie", "WORKS_AT", "company:globex", event_time="2022-01-01"))
    run(g.preferences.create("person:ann", "database", "database:hydradb", event_time="2020-01-01"))
    run(
        g.preferences.create(
            "person:annie", "database", "database:hydradb", stance="disinterest", event_time="2022-01-01"
        )
    )
    absorbed = "person:annie" if survivor == "person:ann" else "person:ann"
    merged = run(g.entities.merge(survivor, absorbed))
    codes = {w.code for w in merged.warnings}
    assert "preference_superseded" in codes
    assert codes & {"relation_superseded", "contradiction_out_of_order"}
    assert [r.to_entity for r in run(g.relations.list()).items] == ["company:globex"]
    assert [p.stance for p in run(g.preferences.list()).items] == ["disinterest"]
    assert [r.to_entity for r in run(g.relations.list(as_of="2021-01-01")).items] == ["company:acme"]
    assert [r.to_entity for r in run(g.relations.list(as_of="2023-01-01")).items] == ["company:globex"]
    run(g.entities.unmerge(merged.merges[0].id))
    assert sorted((r.from_entity, r.to_entity) for r in run(g.relations.list()).items) == [
        ("person:ann", "company:acme"),
        ("person:annie", "company:globex"),
    ]
    assert sorted((p.subject_entity, p.stance) for p in run(g.preferences.list()).items) == [
        ("person:ann", "preference"),
        ("person:annie", "disinterest"),
    ]
    for mode in ("off", "warn", "llm"):
        check_merge_without_supersede_keeps_conflicting_facts(mode)


@pytest.mark.parametrize("order", [(0, 1), (1, 0)])
def test_nested_manual_merges_can_be_unmerged_in_either_order(order):
    schema = {
        "relations": [{"type": "WORKS_AT", "from": {"types": ["Person"], "max_count": 1}, "to": {"types": ["Company"]}}]
    }
    g = fresh_graph("merge-order", schema=schema, contradiction="supersede")
    for name, kind in [
        ("Ann", "Person"),
        ("Annie", "Person"),
        ("Anna", "Person"),
        ("Acme", "Company"),
        ("Globex", "Company"),
        ("Initech", "Company"),
        ("HydraDB", "Database"),
    ]:
        run(g.entities.create(name, kind))
    for person, company, year in [("ann", "acme", 2020), ("annie", "globex", 2021), ("anna", "initech", 2022)]:
        run(g.relations.create(f"person:{person}", "WORKS_AT", f"company:{company}", event_time=f"{year}-01-01"))
        run(
            g.preferences.create(
                f"person:{person}",
                "database",
                "database:hydradb",
                stance="disinterest" if person == "annie" else "preference",
                event_time=f"{year}-01-01",
            )
        )
    first = run(g.entities.merge("person:ann", "person:annie"))
    assert [p.stance for p in run(g.preferences.list("person:ann")).items] == ["disinterest"]
    records = [first.merges[0].id, run(g.entities.merge("person:ann", "person:anna")).merges[0].id]
    for index in order:
        run(g.entities.unmerge(records[index]))
    assert sorted((r.from_entity, r.to_entity) for r in run(g.relations.list()).items) == [
        ("person:ann", "company:acme"),
        ("person:anna", "company:initech"),
        ("person:annie", "company:globex"),
    ]
    assert sorted((p.subject_entity, p.stance) for p in run(g.preferences.list()).items) == [
        ("person:ann", "preference"),
        ("person:anna", "preference"),
        ("person:annie", "disinterest"),
    ]


def test_unmerge_does_not_revive_preference_against_a_later_opposite_stance():
    g = fresh_graph("merge-later", contradiction="supersede")
    for name, kind in (("Ann", "Person"), ("Annie", "Person"), ("Anna", "Person"), ("HydraDB", "Database")):
        run(g.entities.create(name, kind))
    for person, year, stance in (
        ("ann", 2020, "preference"),
        ("annie", 2021, "disinterest"),
        ("anna", 2022, "preference"),
    ):
        run(
            g.preferences.create(
                f"person:{person}", "database", "database:hydradb", stance=stance, event_time=f"{year}-01-01"
            )
        )
    first = run(g.entities.merge("person:ann", "person:annie")).merges[0].id
    assert [p.stance for p in run(g.preferences.list("person:ann")).items] == ["disinterest"]
    second = run(g.entities.merge("person:ann", "person:anna")).merges[0].id
    run(g.entities.unmerge(first))
    run(
        g.preferences.create(
            "person:ann", "database", "database:hydradb", stance="disinterest", event_time="2023-01-01"
        )
    )
    run(g.entities.unmerge(second))
    current = [(p.subject_entity, p.stance) for p in run(g.preferences.list()).items]
    assert ("person:ann", "disinterest") in current
    assert ("person:ann", "preference") not in current


def check_merge_without_supersede_keeps_conflicting_facts(mode):
    schema = {
        "relations": [{"type": "WORKS_AT", "from": {"types": ["Person"], "max_count": 1}, "to": {"types": ["Company"]}}]
    }
    llm = FakeLLM() if mode == "llm" else None
    g = fresh_graph("merge-no-settlement", schema=schema, contradiction=mode, llm=llm, extraction="regex")
    for name, kind in (
        ("Ann", "Person"),
        ("Annie", "Person"),
        ("Acme", "Company"),
        ("Globex", "Company"),
        ("HydraDB", "Database"),
    ):
        run(g.entities.create(name, kind))
    for person, company, stance in (("ann", "acme", "preference"), ("annie", "globex", "disinterest")):
        run(g.relations.create(f"person:{person}", "WORKS_AT", f"company:{company}"))
        run(g.preferences.create(f"person:{person}", "database", "database:hydradb", stance=stance))
    merged = run(g.entities.merge("person:ann", "person:annie"))
    assert len(run(g.relations.list()).items) == 2
    assert len(run(g.preferences.list()).items) == 2
    conflicts = [w.message for w in merged.warnings if w.code == "contradiction"]
    if mode == "off":
        assert conflicts == []
        return
    [moved], [stance] = merged.relations, merged.preferences
    kept = relation_id("person:ann", "WORKS_AT", "company:acme")
    liked = preference_id("person:ann", "preference", "database", "database:hydradb")
    assert conflicts == [
        f"relation {moved.id} contradicts current WORKS_AT relation(s) {kept} at from entity person:ann (max_count 1)",
        f"preference {stance.id} contradicts current preference {liked}, its opposite stance on the same value",
    ]


def test_merge_warns_about_a_changed_value_and_not_about_facts_it_only_repointed():
    schema = {
        "relations": [{"type": "WORKS_AT", "from": {"types": ["Person"]}, "to": {"types": ["Company"], "max_count": 2}}]
    }
    g = fresh_graph("merge-repointed", schema=schema)
    for name, kind in (
        ("Ann", "Person"),
        ("Annie", "Person"),
        ("Bob", "Person"),
        ("Acme", "Company"),
        ("Globex", "Company"),
    ):
        run(g.entities.create(name, kind))
    for person in ("bob", "annie"):
        run(g.relations.create(f"person:{person}", "WORKS_AT", "company:acme"))
    for person in ("ann", "annie"):
        run(g.preferences.create(f"person:{person}", "employer", "company:acme"))
    run(g.preferences.create("person:annie", "employer", "company:globex"))
    merged = run(g.entities.merge("person:ann", "person:annie"))
    assert [w.code for w in merged.warnings] == ["entity_merged", "preference_value_changed"]


def test_merge_reads_for_conflicts_do_not_grow_with_the_facts_it_moves(monkeypatch):
    schema = {"relations": [{"type": "USES", "from": {"types": ["Person"], "max_count": 1}, "to": {"types": ["Tool"]}}]}
    reads = []
    for count in (2, 6):
        g = fresh_graph("merge-reads", schema=schema)
        people = [f"person:p{i}" for i in range(count)]
        entities = [{"type": "Person", "name": f"P{i}"} for i in range(count)]
        tools = [{"type": "Tool", "name": name} for name in ("Vim", "Emacs")]
        ends = [{"from_entity": person, "type": "USES", "to_entity": "tool:emacs"} for person in people]
        prefs = [{"subject_entity": person, "key": "editor", "value_entity": "tool:emacs"} for person in people]
        run(g.insert.facts({"entities": [*entities, *tools], "relations": ends, "preferences": prefs}))
        merged = run(g.entities.merge("tool:vim", "tool:emacs"))
        assert (len(merged.relations), len(merged.preferences)) == (count, count)
        read, calls = g.store.match_edges, []
        monkeypatch.setattr(
            g.store, "match_edges", lambda *a, read=read, calls=calls, **k: calls.append(k) or read(*a, **k)
        )
        _, caps = g._contradiction_for(None, g.schema)
        assert run(_ops.moved_conflicts(g.store, g.namespace, merged.relations, merged.preferences, caps)) == []
        reads.append(len(calls))
    assert reads == [2, 2]


def stance_graph(name, stated):
    g = fresh_graph(name, contradiction="supersede")
    for person in ("Ann", "Annie", "Anna"):
        run(g.entities.create(person, "Person"))
    run(g.entities.create("HydraDB", "Database"))
    for person, year, stance in stated:
        run(
            g.preferences.create(
                f"person:{person}", "database", "database:hydradb", stance=stance, event_time=f"{year}-01-01"
            )
        )
    return g


def current_stances(g):
    return sorted((p.subject_entity, p.stance) for p in run(g.preferences.list()).items)


def test_unmerge_restores_a_stance_the_merge_retired_without_moving_it():
    g = stance_graph(
        "merge-revived", [("ann", 2020, "preference"), ("ann", 2021, "disinterest"), ("annie", 2022, "preference")]
    )
    before = current_stances(g)
    merged = run(g.entities.merge("person:ann", "person:annie"))
    assert current_stances(g) == [("person:ann", "preference")]
    run(g.entities.unmerge(merged.merges[0].id))
    assert current_stances(g) == before == [("person:ann", "disinterest"), ("person:annie", "preference")]


def test_undoing_the_later_merge_restores_the_stance_the_earlier_merge_moved():
    g = stance_graph(
        "merge-chain-later",
        [("ann", 2020, "preference"), ("annie", 2021, "disinterest"), ("anna", 2022, "preference")],
    )
    run(g.entities.merge("person:ann", "person:annie"))
    between = current_stances(g)
    second = run(g.entities.merge("person:ann", "person:anna")).merges[0].id
    run(g.entities.unmerge(second))
    assert current_stances(g) == between == [("person:ann", "disinterest"), ("person:anna", "preference")]


def test_merge_returns_preferences_as_stored_after_settlement():
    g = stance_graph("merge-returned", [("ann", 2022, "preference"), ("annie", 2020, "disinterest")])
    merged = run(g.entities.merge("person:ann", "person:annie"))
    [moved] = merged.preferences
    assert (moved.stance, moved.is_current) == ("disinterest", False)
    assert moved.invalidated_by == run(g.preferences.list("person:ann")).items[0].id
    assert moved.invalidated_at is not None


def test_first_merge_on_a_reopened_graph_applies_the_stored_caps():
    schema = {
        "relations": [{"type": "WORKS_AT", "from": {"types": ["Person"], "max_count": 1}, "to": {"types": ["Company"]}}]
    }
    g = fresh_graph("merge-reopened", schema=schema, contradiction="supersede")
    for name, kind in (("Ann", "Person"), ("Annie", "Person"), ("Acme", "Company"), ("Globex", "Company")):
        run(g.entities.create(name, kind))
    run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time="2020-01-01"))
    run(g.relations.create("person:annie", "WORKS_AT", "company:globex", event_time="2022-01-01"))
    reopened = SelfGraph(store=g.store, namespace=g.namespace, contradiction="supersede")
    run(reopened.entities.merge("person:ann", "person:annie"))
    assert [r.to_entity for r in run(reopened.relations.list()).items] == ["company:globex"]


@pytest.mark.parametrize(
    ("ends", "stated", "kept"),
    [
        (
            {"to": {"types": ["Person"], "max_count": 2}},
            [("bob", "carl", 2020), ("annie", "carl", 2022)],
            [("ann", "carl"), ("bob", "carl")],
        ),
        (
            {"from": {"types": ["Person"], "max_count": 2}},
            [("ann", "bob", 2020), ("annie", "carl", 2021), ("ann", "annie", 2022)],
            [("ann", "bob"), ("ann", "carl")],
        ),
        (
            {"to": {"types": ["Person"], "max_count": 2}},
            [("bob", "carl", 2015), ("ann", "carl", 2017), ("annie", "carl", 2019)],
            [("ann", "carl")],
        ),
        (
            {"to": {"types": ["Person"], "max_count": 2}},
            [("bob", "ann", 1993), ("carl", "ann", 1995), ("annie", "ann", 2001), ("carl", "annie", 2006)],
            [("carl", "ann")],
        ),
    ],
    ids=["moved", "self_loop", "joined", "loop_and_joined"],
)
def test_merge_does_not_count_the_relations_it_removes(ends, stated, kept):
    schema = {"relations": [{"type": "KNOWS", **ends}]}
    g = fresh_graph("merge-counted-once", schema=schema, contradiction="supersede")
    for name in ("Ann", "Annie", "Bob", "Carl"):
        run(g.entities.create(name, "Person"))
    for source, target, year in stated:
        run(g.relations.create(f"person:{source}", "KNOWS", f"person:{target}", event_time=f"{year}-01-01"))

    def current():
        items = run(g.relations.list()).items
        return sorted((r.from_entity.split(":")[1], r.to_entity.split(":")[1]) for r in items)

    before = current()
    merged = run(g.entities.merge("person:ann", "person:annie"))
    assert current() == kept
    assert {w.code for w in merged.warnings} <= {"entity_merged", "merge_self_loop"}
    run(g.entities.unmerge(merged.merges[0].id))
    assert current() == before


def _state_again_after_merge(properties):
    """State a retired relation again on the survivor, which an unmerge leaves there.

    @param properties (dict): the properties of the new statement.
    """
    schema = {"relations": [{"type": "WORKS_AT", "from": {"types": ["Person"], "max_count": 1}}]}
    g = fresh_graph("unmerge-stated", schema=schema, contradiction="supersede")
    for name, kind in (("Ann", "Person"), ("Annie", "Person"), ("Acme", "Company"), ("Globex", "Company")):
        run(g.entities.create(name, kind))
    job = ("person:annie", "WORKS_AT", "company:acme")
    first = run(g.relations.create(*job, properties={"title": "Engineer"}, event_time="2010-01-01"))
    run(g.relations.create("person:annie", "WORKS_AT", "company:globex", event_time="2020-01-01"))
    before = run(g.relations.versions(first.id))
    merged = run(g.entities.merge("person:ann", "person:annie"))
    again = run(g.relations.create("person:ann", *job[1:], properties=properties, event_time="2010-01-01"))
    assert not again.is_current
    run(g.entities.unmerge(merged.merges[0].id))
    assert [r.properties for r in run(g.relations.versions(again.id))] == [properties]
    assert run(g.relations.versions(first.id)) == before


def _retire_untimed_after_merge():
    """Retire a moved relation without a time again after a merge, which an unmerge still moves back."""
    schema = {"relations": [{"type": "WORKS_AT", "from": {"types": ["Person"], "max_count": 1}}]}
    g = fresh_graph("unmerge-untimed", schema=schema, contradiction="supersede")
    for name, kind in (("Ann", "Person"), ("Annie", "Person"), ("Acme", "Company"), ("Globex", "Company")):
        run(g.entities.create(name, kind))
    first = run(g.relations.create("person:annie", "WORKS_AT", "company:acme"))
    run(g.relations.create("person:annie", "WORKS_AT", "company:globex", event_time="2990-01-01"))
    merged = run(g.entities.merge("person:ann", "person:annie"))
    run(g.entities.create("Hooli", "Company"))
    run(g.relations.create("person:ann", "WORKS_AT", "company:hooli", event_time="2980-01-01"))
    run(g.entities.unmerge(merged.merges[0].id))
    with pytest.raises(NotFoundError):
        run(g.relations.versions(relation_id("person:ann", "WORKS_AT", "company:acme")))
    assert run(g.relations.versions(first.id))


@pytest.mark.parametrize(
    ("ends", "stated"),
    [
        ({"from": 2}, [("annie", "dan", 2000), ("ann", "bob", 2003), ("annie", "carl", 2015)]),
        ({"from": 1}, [("ann", "bob", 2000), ("dan", "annie", 2006), ("annie", "dan", 2010), ("annie", "carl", 2015)]),
        ({"to": 1}, [("carl", "annie", 2001), ("bob", "ann", 2004), ("annie", "carl", 2008), ("carl", "ann", 2013)]),
        ({"from": 1}, [("ann", "dan", 2004), ("annie", "carl", 2014), ("annie", "dan", 2015), ("carl", "ann", 2017)]),
    ],
    ids=["under_the_limit", "by_moved_history", "joined_a_retired_one", "joined_by_a_retired_one"],
)
def test_unmerge_leaves_current_what_was_current_before_the_merge(ends, stated):
    ends = {side: {"types": ["Person"], "max_count": limit} for side, limit in ends.items()}
    schema = {"relations": [{"type": "KNOWS", **ends}]}
    g = fresh_graph("unmerge-current", schema=schema, contradiction="supersede")
    people = [{"name": name, "type": "Person"} for name in ("Ann", "Annie", "Bob", "Carl", "Dan")]
    facts = [
        {"from_entity": f"person:{a}", "type": "KNOWS", "to_entity": f"person:{b}", "event_time": f"{year}-01-01"}
        for a, b, year in stated
    ]
    run(g.insert.facts({"entities": people, "relations": facts}))

    def current():
        return sorted((r.from_entity, r.to_entity) for r in run(g.relations.list()).items)

    before = current()
    merged = run(g.entities.merge("person:ann", "person:annie"))
    assert current() != before
    run(g.entities.unmerge(merged.merges[0].id))
    assert current() == before
    for title in ("CTO", "Engineer"):
        _state_again_after_merge({"title": title})
    _retire_untimed_after_merge()


def test_unmerge_keeps_a_judged_retirement_written_since_the_merge():
    class Judge:
        async def generate(self, *, system, user, output):
            return output(retired=[1])

    capped = {"type": "ADVISES", "from": {"types": ["Person"], "max_count": 2}}
    schema = {"relations": [capped, {"type": "WORKS_AT"}]}
    g = fresh_graph("unmerge-judged", schema=schema, contradiction="llm", llm=Judge(), extraction="regex")
    for name in ("Ann", "Annie"):
        run(g.entities.create(name, "Person"))
    for name in ("Acme", "Globex", "Hooli", "Initech"):
        run(g.entities.create(name, "Company"))
    run(g.relations.create("person:annie", "ADVISES", "company:globex", event_time="2019-01-01"))
    run(g.relations.create("person:ann", "ADVISES", "company:acme", event_time="2020-01-01"))
    run(g.relations.create("person:annie", "ADVISES", "company:initech", event_time="2021-01-01"))
    judged = run(g.relations.create("person:ann", "ADVISES", "company:hooli", event_time="2022-01-01")).id
    settling = SelfGraph(store=g.store, namespace=g.namespace, schema=schema, contradiction="supersede")
    merged = run(settling.entities.merge("person:ann", "person:annie"))
    fact = {"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:hooli", "event_time": "2023-01-01"}
    run(g.insert.facts({"relations": [fact]}))
    assert not run(g.relations.versions(judged))[0].is_current
    run(g.entities.unmerge(merged.merges[0].id))
    assert not run(g.relations.versions(judged))[0].is_current
    advised = [r.to_entity for r in run(g.relations.list(type="ADVISES")).items]
    assert sorted(advised) == ["company:acme", "company:globex", "company:initech"]
