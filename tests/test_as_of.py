from datetime import datetime, timedelta, timezone
from functools import partial

import pytest
from helpers import (
    AUTO_COMMIT,
    CONCURRENT_TRANSACTIONS,
    as_read,
    cli,
    create_entities,
    employment_graph,
    fresh_graph,
    instant,
    mcp_session,
    run,
    utc,
    works_at,
)

from selfgraph import EntityInput, Extraction, NotFoundError, StoreError, ValidationError, _ops
from selfgraph._ops import _retired
from selfgraph._serde import from_iso
from selfgraph.runtime import to_jsonable


class Names:
    def __init__(self):
        self.names = ["Ann"]

    async def extract(self, document):
        """Extract each listed name as a Person, whatever the text.

        @param document (ParsedDocument): the text.
        @return (Extraction): the entities.
        """
        return Extraction(entities=[EntityInput(type="Person", name=name) for name in self.names])


def graph():
    g = fresh_graph("asof")
    run(g.insert.facts({"entities": [{"type": "Person", "name": "Ann"}, {"type": "Company", "name": "Acme"}]}))
    return g


def lines(g, as_of, query="Ann Acme Globex"):
    return run(g.retrieve(query, as_of=as_of)).context.splitlines()


def test_relations_read_as_the_revision_valid_then():
    g = graph()
    rel = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", properties={"role": "dev"}))
    assert to_jsonable(run(g.retrieve("Ann", as_of=None))) == to_jsonable(run(g.retrieve("Ann")))
    first = instant()
    run(g.relations.update(rel.id, set_properties={"role": "cto"}))
    assert "GRAPH [unsourced] | Ann -[WORKS_AT]-> Acme {role=dev}" in lines(g, first)
    assert "GRAPH [unsourced] | Ann -[WORKS_AT]-> Acme {role=cto}" in lines(g, instant())
    picked = run(g.retrieve("Ann", as_of=first)).subgraph.relations
    assert [(r.id, r.revision) for r in picked] == [(rel.id, 1)]


def test_invalidation_ends_validity_and_reassertion_restores_it():
    g = employment_graph("asof", contradiction="supersede")
    acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    before = instant()
    globex = run(g.relations.create("person:ann", "WORKS_AT", "company:globex"))
    between = instant()
    run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    after = instant()

    def ids(as_of):
        return {r.id for r in run(g.retrieve("Ann", as_of=as_of)).subgraph.relations}

    assert ids(before) == {acme.id}
    assert ids(between) == {globex.id}
    assert ids(after) == {acme.id}


def test_entities_exist_from_when_they_were_stored():
    g = graph()
    first = instant()
    run(g.entities.create("Zed", "Person"))
    run(g.relations.create("person:ann", "KNOWS", "person:zed"))
    seeds = run(g.retrieve("Zed", as_of=first)).seeds
    assert seeds == []
    result = run(g.retrieve("Ann", as_of=first))
    assert [e.id for e in result.subgraph.entities] == ["person:ann"]
    assert result.subgraph.relations == []
    assert run(g.retrieve("Ann Zed", as_of=first - timedelta(days=1))).subgraph.entities == []


def test_event_time_decides_when_a_relation_takes_effect():
    g = graph()
    now = datetime.now(timezone.utc)
    run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time=now + timedelta(days=30)))
    assert run(g.retrieve("Ann", as_of=now + timedelta(days=1))).subgraph.relations == []
    assert len(run(g.retrieve("Ann", as_of=now + timedelta(days=31))).subgraph.relations) == 1


def test_backdated_facts_show_on_the_valid_time_axis():
    g = graph()
    run(g.insert.facts({"relations": [works_at("acme", 2020, properties={"role": "dev"})]}))
    [stored] = run(g.relations.list()).items
    run(g.relations.update(stored.id, set_properties={"role": "cto"}, event_time=utc(2022)))

    def at(year):
        return run(g.retrieve("Ann Acme", as_of=utc(year, 6)))

    assert "GRAPH [unsourced] | Ann -[WORKS_AT]-> Acme {role=dev}" in at(2021).context.splitlines()
    assert {e.id for e in at(2021).subgraph.entities} == {"person:ann", "company:acme"}
    assert "GRAPH [unsourced] | Ann -[WORKS_AT]-> Acme {role=cto}" in at(2023).context.splitlines()
    early = at(2019)
    assert (early.seeds, early.subgraph.entities, early.subgraph.relations, early.context) == ([], [], [], "")


def test_backdated_preferences_and_decisions_name_their_entities():
    g = fresh_graph("asof")
    t2020 = utc(2020)
    create_entities(g, "Person:Jane Q Doe", "Company:Acme", "Tool:Python", "Tool:Rust")
    rel = run(g.relations.create("person:jane-q-doe", "WORKS_AT", "company:acme", event_time=t2020))
    run(g.preferences.create("person:jane-q-doe", "tool", "tool:python", event_time=t2020))
    run(g.decisions.create("Pick Rust", steps=[rel.id], outcome_entity="tool:rust", event_time=t2020))
    result = run(g.retrieve("Jane", as_of=utc(2021)))
    assert "GRAPH [unsourced] | Jane Q Doe prefers Python (tool)" in result.context.splitlines()
    assert "tool:python" not in result.context
    assert [d.title for d in result.subgraph.decisions] == ["Pick Rust"]
    assert [d.title for d in run(g.retrieve("Jane")).subgraph.decisions] == ["Pick Rust"]


def test_backdated_decisions_make_named_entities_visible_as_of_their_event_time():
    g = fresh_graph("backdateddecision")
    learned = instant()
    event_time = utc(2026, 11)
    create_entities(g, "Person:Ana", "Tool:Postgres", "Tool:MySQL")
    run(
        g.decisions.create(
            "Use Postgres for billing",
            actor_entity="person:ana",
            outcome_entity="tool:postgres",
            alternative_entities=["tool:mysql"],
            event_time=event_time,
        )
    )

    historical = run(g.retrieve("Ana Postgres", as_of=utc(2026, 11, 15)))
    assert {e.id for e in historical.subgraph.entities} == {"person:ana", "tool:mysql", "tool:postgres"}
    assert run(g.entities.get("tool:mysql", as_of=utc(2026, 11, 15))) is not None
    assert [d.title for d in historical.subgraph.decisions] == ["Use Postgres for billing"]
    assert "GRAPH [unsourced] | Decision: Use Postgres for billing" in historical.context
    assert run(g.entities.get("tool:mysql", as_of=utc(2026, 11, 15), known_at=learned)) is None
    assert run(g.retrieve("Ana Postgres", as_of=utc(2026, 11, 15), known_at=learned)).subgraph.decisions == []


def test_decision_steps_need_visible_endpoints():
    g = fresh_graph("asof")
    create_entities(g, "Person:Ada", "Person:Bob", "Person:Cy", "Person:Dee")
    old = run(g.relations.create("person:ada", "KNOWS", "person:bob", event_time=utc(2020)))
    future = run(g.relations.create("person:cy", "KNOWS", "person:dee", event_time=utc(2030)))
    decision = run(g.decisions.create("Choose supplier", steps=[old.id, future.id], event_time=utc(2020)))
    result = run(g.retrieve("Ada", k=1, as_of=utc(2025)))
    assert {e.id for e in result.subgraph.entities} == {"person:ada", "person:bob"}
    assert [r.id for r in result.subgraph.relations] == [old.id]
    assert result.subgraph.decisions == []
    assert [d.id for d in run(g.retrieve("Ada", k=1)).subgraph.decisions] == [decision.id]
    run(g.relations.update(future.id, event_time=utc(2022)))
    assert [d.id for d in run(g.retrieve("Ada", k=1, as_of=utc(2025))).subgraph.decisions] == [decision.id]


def test_backdated_decisions_do_not_make_future_step_endpoints_visible():
    g = fresh_graph("asofdecisionsteps")
    create_entities(g, "Person:Ada", "Person:Cy", "Person:Dee")
    future = run(g.relations.create("person:cy", "KNOWS", "person:dee", event_time=utc(2030)))
    run(g.decisions.create("Choose supplier", actor_entity="person:ada", steps=[future.id], event_time=utc(2020)))

    result = run(g.retrieve("Ada", as_of=utc(2025)))
    assert {entity.id for entity in result.subgraph.entities} == {"person:ada"}
    assert run(g.entities.get("person:cy", as_of=utc(2025))) is None
    assert run(g.entities.get("person:dee", as_of=utc(2025))) is None
    assert result.subgraph.decisions == []


def test_backdated_decision_does_not_expose_entity_created_after_known_at():
    g = fresh_graph("asofdecisionknown")
    create_entities(g, "Person:Ada")
    decision = run(g.decisions.create("Choose supplier", actor_entity="person:ada", event_time=utc(2020)))
    learned = instant()
    create_entities(g, "Company:Acme")
    run(g.decisions.update(decision.id, outcome_entity="company:acme"))

    historical = run(g.retrieve("Ada Acme", as_of=utc(2025), known_at=learned))
    assert "company:acme" not in {entity.id for entity in historical.subgraph.entities}
    assert historical.subgraph.decisions == []
    assert run(g.entities.get("company:acme", as_of=utc(2025), known_at=learned)) is None
    assert run(g.entities.get("company:acme", as_of=utc(2025), known_at=instant())) is not None


def test_preferences_and_decisions_are_read_as_of():
    g = graph()
    rel = run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    pref = run(g.preferences.create("person:ann", "employer", "company:acme", strength=0.5))
    first = instant()
    run(g.preferences.update(pref.id, strength=0.9))
    run(g.decisions.create("Join Acme", steps=[rel.id], actor_entity="person:ann"))
    early = run(g.retrieve("Ann", as_of=first))
    assert [p.strength for p in early.subgraph.preferences] == [0.5]
    assert early.subgraph.decisions == []
    late = run(g.retrieve("Ann", as_of=instant()))
    assert [p.strength for p in late.subgraph.preferences] == [0.9]
    assert [d.title for d in late.subgraph.decisions] == ["Join Acme"]


def test_passages_need_their_source_stored_and_its_event_time_reached():
    g = graph()
    first = instant()
    run(g.insert.text("Ann works at Acme.", source_id="note"))
    assert "SOURCE | Ann works at Acme." not in lines(g, first)
    assert "SOURCE | Ann works at Acme." in lines(g, instant())
    run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time=utc(2020)))
    run(g.insert.text("Ann joined Acme.", source_id="dated", event_time=utc(2020)))
    assert "SOURCE | Ann joined Acme." in lines(g, utc(2021))
    assert "SOURCE | Ann joined Acme." not in lines(g, utc(2019))


def test_as_of_parsing_on_every_surface(capsys):
    g = graph()
    with pytest.raises(ValidationError, match="as_of must be a datetime, got number"):
        run(g.retrieve("Ann", as_of=5))
    with pytest.raises(ValidationError, match="invalid as_of: 'soon' is not an ISO 8601"):
        run(g.retrieve("Ann", as_of="soon"))
    assert run(g.retrieve("Ann", as_of="2024-01-01")) == run(g.retrieve("Ann", as_of=utc(2024)))
    naive = run(g.retrieve("Ann", as_of=datetime(2024, 1, 1)))
    assert naive == run(g.retrieve("Ann", as_of=utc(2024)))
    run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    past = "2000-01-01T00:00:00+00:00"
    for as_of in (past, "2000-01-01T00:00:00", "2000-01-01", "2000-01-01T00:00:00Z"):
        assert cli(g, ["retrieve", "Ann", "--as-of", as_of], capsys)["subgraph"]["entities"] == []

    with mcp_session("asof-mcp") as srv:
        run(srv.insert_facts({"entities": [{"type": "Person", "name": "Ann"}]}))
        assert run(srv.retrieve("Ann", include_subgraph=True))["subgraph"]["entities"] != []
        for as_of in (past, "2000-01-01T00:00:00", "2000-01-01T00:00:00Z"):
            assert run(srv.retrieve("Ann", as_of=as_of, include_subgraph=True))["subgraph"]["entities"] == []
        with pytest.raises(ValidationError, match="invalid as_of"):
            run(srv.retrieve("Ann", as_of="yesterday"))
    run(g.close())
    with pytest.raises(StoreError):
        run(g.retrieve("Ann", as_of=datetime.now(timezone.utc)))


def test_the_highest_revision_in_effect_wins_even_when_backdated():
    g = graph()
    rel = run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    run(g.relations.update(rel.id, set_properties={"title": "Dev"}, event_time=utc(2025)))
    assert "GRAPH [unsourced] | Ann -[WORKS_AT]-> Acme {title=Dev}" in lines(g, instant())
    assert "GRAPH [unsourced] | Ann -[WORKS_AT]-> Acme {title=Dev}" in lines(g, utc(2099))
    assert "GRAPH [unsourced] | Ann -[WORKS_AT]-> Acme {title=Dev}" in lines(g, utc(2025, 6))
    assert run(g.retrieve("Ann", as_of=utc(2024))).subgraph.relations == []


def test_known_at_reads_what_the_graph_held_before_a_backdated_correction():
    g = employment_graph("asof", contradiction="supersede")
    acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time=utc(2024)))
    learned = instant()
    globex = run(g.relations.create("person:ann", "WORKS_AT", "company:globex", event_time=utc(2025)))

    def held(**at):
        return run(g.retrieve("Ann", **at)).subgraph.relations

    assert [r.id for r in held(as_of=utc(2025, 6))] == [globex.id]
    [then] = held(as_of=utc(2025, 6), known_at=learned)
    assert (then.id, then.is_current, then.invalidated_at, then.invalidated_known_at) == (acme.id, True, None, None)
    assert [r.id for r in held(known_at=learned)] == [acme.id]
    assert [r.id for r in held(known_at=instant())] == [globex.id]
    [old] = held(as_of=utc(2024, 6))
    assert (old.id, old.is_current, old.invalidated_by) == (acme.id, False, globex.id)
    assert old.invalidated_known_at > learned


def test_known_at_text_to_the_millisecond_covers_that_millisecond():
    g = graph()
    rel = run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    stamp = rel.created_at.astimezone(timezone.utc)
    for known_at in (stamp, stamp.isoformat(), stamp.isoformat(timespec="milliseconds")):
        assert [r.id for r in run(g.neighbors("person:ann", known_at=known_at)).relations] == [rel.id]


def test_known_at_leaves_out_what_was_written_later():
    g = graph()
    rel = run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    learned = instant()
    run(g.relations.certify(rel.id, by="ops"))
    run(g.entities.create("Zed", "Person"))
    run(g.decisions.create("Join Acme", steps=[rel.id], actor_entity="person:ann", event_time=utc(2020)))
    run(g.relations.update(rel.id, set_properties={"role": "cto"}, event_time=utc(2020)))
    then = run(g.retrieve("Ann Acme Zed", as_of=utc(2099), known_at=learned))
    assert {e.id for e in then.subgraph.entities} == {"person:ann", "company:acme"}
    assert then.subgraph.decisions == []
    assert [(r.revision, r.is_current, r.certified_at, r.properties) for r in then.subgraph.relations] == [
        (1, True, None, {})
    ]
    assert "[certified]" not in then.context
    later = run(g.retrieve("Ann Acme Zed", as_of=utc(2099)))
    assert "person:zed" in {e.id for e in later.subgraph.entities}
    assert [d.title for d in later.subgraph.decisions] == ["Join Acme"]
    assert [r.revision for r in later.subgraph.relations] == [2]
    assert run(g.check_answerable("Zed", known_at=learned)).verdict == "not_answerable"
    assert run(g.check_answerable("Zed", known_at=instant())).verdict == "answerable"


def test_known_at_quotes_the_source_version_the_graph_held():
    g = graph()
    run(g.insert.text("Ann works at Acme in Berlin.", source_id="note"))
    learned = instant()
    run(g.insert.text("Ann works at Acme in Paris.", source_id="note", replace_source=True))

    def passages(**at):
        return run(g.retrieve("Ann Acme Berlin Paris", **at)).context

    assert "Ann works at Acme in Berlin." in passages(as_of=utc(2099), known_at=learned)
    assert "Ann works at Acme in Paris." not in passages(as_of=utc(2099), known_at=learned)
    assert "Ann works at Acme in Paris." in passages(as_of=utc(2099))
    assert "Ann works at Acme in Berlin." not in passages(as_of=utc(2099))


def test_known_at_on_every_surface(capsys):
    g = employment_graph("asof", contradiction="supersede")
    run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time=utc(2024)))
    learned = instant()
    run(g.relations.create("person:ann", "WORKS_AT", "company:globex", event_time=utc(2025)))
    with pytest.raises(ValidationError, match="invalid known_at: 'soon' is not an ISO 8601"):
        run(g.retrieve("Ann", known_at="soon"))
    stamp = learned.isoformat()
    out = cli(g, ["retrieve", "Ann", "--known-at", stamp], capsys)
    assert [r["to_entity"] for r in out["subgraph"]["relations"]] == ["company:acme"]
    out = cli(g, ["check-answerable", "Ann", "Globex", "--known-at", stamp, "--as-of", "2025-06-01"], capsys)
    assert (out["verdict"], out["missing"]) == ("partial", ["globex"])

    with mcp_session("asof-mcp") as srv:
        run(srv.insert_facts({"entities": [{"type": "Person", "name": "Ann"}]}))
        learned = instant().isoformat()
        run(srv.insert_facts({"entities": [{"type": "Person", "name": "Zed"}]}))
        assert run(srv.retrieve("Zed", known_at=learned, include_subgraph=True))["subgraph"]["entities"] == []
        assert run(srv.retrieve("Zed", include_subgraph=True))["subgraph"]["entities"] != []
        assert run(srv.check_answerable("Zed", known_at=learned))["verdict"] == "not_answerable"
        with pytest.raises(ValidationError, match="invalid known_at"):
            run(srv.retrieve("Ann", known_at="yesterday"))


def test_known_at_keeps_passages_through_reinserts_and_replacement_history():
    g = graph()
    run(g.insert.text("Ann works at Acme in Berlin.", source_id="note"))
    first = instant()
    run(g.insert.text("Ann works at Acme in Berlin.", source_id="note"))
    run(g.insert.text("Ann works at Acme in Paris.", source_id="note", replace_source=True))
    replaced = instant()
    run(g.insert.text("Ann works at Acme in Berlin.", source_id="note", replace_source=True))

    def quoted(known):
        context = run(g.retrieve("Ann Acme Berlin Paris", as_of=utc(2099), known_at=known)).context.splitlines()
        return [
            line
            for line in ("Ann works at Acme in Berlin.", "Ann works at Acme in Paris.")
            if "SOURCE | " + line in context
        ]

    assert quoted(first) == ["Ann works at Acme in Berlin."]
    assert quoted(replaced) == ["Ann works at Acme in Paris."]
    assert quoted(instant()) == ["Ann works at Acme in Berlin."]


def test_source_backfill_preserves_newer_versions():
    g = graph()
    versions = ["Ann lives in Paris.", "Ann lives in Rome.", "Ann lives in Berlin."]
    for index, year in ((0, 2000), (2, 2004)):
        run(g.insert.text(versions[index], source_id="note", event_time=utc(year), replace_source=True))
    before = instant()
    run(g.insert.text(versions[1], source_id="note", event_time=utc(2002), replace_source=True))

    def quoted(**options):
        result = run(g.search("Ann lives", kinds=["passage"], **options))
        return [hit.passage.text for hit in result.hits]

    assert quoted(as_of=utc(2001)) == [versions[0]]
    assert quoted(as_of=utc(2002)) == [versions[1]]
    assert quoted(as_of=utc(2003), known_at=before) == [versions[0]]
    assert quoted(as_of=utc(2004)) == [versions[2]]
    assert quoted() == [versions[2]]

    run(g.insert.text(versions[1], source_id="note", event_time=utc(2002), replace_source=True))
    assert quoted(as_of=utc(2003)) == [versions[1]]
    assert quoted(as_of=utc(2004)) == [versions[2]]
    assert quoted() == [versions[2]]


def test_restoring_an_older_source_version_does_not_hide_the_newer_version():
    g = graph()
    acme, globex = "Ann works at Acme.", "Ann works at Globex."
    for text, year in ((acme, 2000), (globex, 2004), (acme, 2002)):
        run(g.insert.text(text, source_id="note", event_time=utc(year), replace_source=True))
    for year, expected in ((2001, acme), (2003, acme), (2005, globex)):
        assert "SOURCE | " + expected in run(g.retrieve("Ann Acme Globex", as_of=utc(year))).context.splitlines()
    assert "SOURCE | " + globex in run(g.retrieve("Ann Acme Globex")).context.splitlines()


def test_source_backfill_ends_at_the_next_restored_version_start():
    g = graph()
    paris, rome, berlin = "Ann lives in Paris.", "Ann lives in Rome.", "Ann lives in Berlin."
    for text, year in ((paris, 2000), (rome, 2004), (paris, 2008), (paris, 2008)):
        run(g.insert.text(text, source_id="note", event_time=utc(year), replace_source=True))
    assert "SOURCE | " + paris in run(g.retrieve("Ann Paris Rome")).context.splitlines()
    before = instant()
    run(g.insert.text(berlin, source_id="note", event_time=utc(2006), replace_source=True))
    old = run(g.search("Ann lives", kinds=["passage"], as_of=utc(2007), known_at=before))
    assert [hit.passage.text for hit in old.hits] == [rome]
    for year, expected in ((2001, paris), (2005, rome), (2007, berlin), (2009, paris)):
        result = run(g.search("Ann lives", kinds=["passage"], as_of=utc(year)))
        assert [hit.passage.text for hit in result.hits] == [expected]


def test_a_restored_source_version_stays_replaced_before_its_restore():
    g = graph()
    run(g.insert.text("Ann works at Acme in Berlin.", source_id="note", event_time=utc(2020)))
    run(g.insert.text("Ann works at Acme in Paris.", source_id="note", event_time=utc(2021), replace_source=True))
    before = instant()
    run(g.insert.text("Ann works at Acme in Berlin.", source_id="note", replace_source=True))

    def quoted(**at):
        context = run(g.retrieve("Ann Acme Berlin Paris", **at)).context.splitlines()
        return [
            line
            for line in ("Ann works at Acme in Berlin.", "Ann works at Acme in Paris.")
            if "SOURCE | " + line in context
        ]

    assert quoted(as_of=utc(2020, 6)) == ["Ann works at Acme in Berlin."]
    assert quoted(as_of=utc(2022)) == ["Ann works at Acme in Paris."]
    assert quoted(as_of=utc(2022), known_at=before) == ["Ann works at Acme in Paris."]
    assert quoted(as_of=utc(2022), known_at=instant()) == ["Ann works at Acme in Paris."]
    assert quoted(as_of=utc(2099)) == ["Ann works at Acme in Berlin."]


def test_known_at_shows_the_certification_in_force_then():
    g = graph()
    rel = run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    first = run(g.relations.certify(rel.id, by="alice"))
    assert run(g.relations.certify(rel.id, by="alice")).certified_at == first.certified_at
    alice = instant()
    run(g.relations.certify(rel.id, by="bob"))
    bob = instant()
    run(g.relations.uncertify(rel.id))

    def held(known):
        [r] = run(g.retrieve("Ann", known_at=known)).subgraph.relations
        return r.certified_by, [(c.by, c.until is None) for c in r.certifications]

    assert held(alice) == ("alice", [("alice", True)])
    assert held(bob) == ("bob", [("alice", False), ("bob", True)])
    assert held(instant()) == (None, [("alice", False), ("bob", False)])


def test_update_ends_the_open_certification_with_an_end_time():
    g = graph()
    rel = run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    run(g.relations.certify(rel.id, by="alice"))
    run(g.relations.update(rel.id, set_properties={"role": "senior"}))
    run(g.relations.uncertify(rel.id))
    [new, old] = run(g.relations.versions(rel.id))
    assert (new.certified_by, new.certifications) == (None, [])
    assert (old.certified_at, old.certified_by) == (None, None)
    assert [(c.by, c.until) for c in old.certifications] == [("alice", new.created_at)]


def test_an_insert_that_changes_a_certified_relation_ends_its_certification():
    g = graph()
    [rel] = run(g.insert.facts({"relations": [works_at("acme")]})).relations
    run(g.relations.certify(rel.id, by="alice"))
    run(g.insert.facts({"relations": [works_at("acme", properties={"role": "cto"})]}))
    [new, old] = run(g.relations.versions(rel.id))
    assert (new.certified_by, new.certifications) == (None, [])
    assert (old.certified_at, old.certified_by) == (None, None)
    assert [(c.by, c.until) for c in old.certifications] == [("alice", new.created_at)]


def test_a_failed_update_keeps_the_certification_until_one_succeeds(monkeypatch):
    g = graph()
    rel = run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    certified = run(g.relations.certify(rel.id, by="alice"))

    async def too_large(*_):
        """Reject every edge write, as a store does for a value over its size limit.

        @return (None): nothing; raises StoreError.
        """
        raise StoreError("value too large")

    with monkeypatch.context() as patch:
        patch.setattr(_ops, "_precheck_edges", too_large)
        with pytest.raises(StoreError, match="value too large"):
            run(g.relations.update(rel.id, set_properties={"role": "senior"}))
    assert run(g.relations.versions(rel.id)) == [as_read(certified)]
    run(g.relations.update(rel.id, set_properties={"role": "senior"}))
    [new, old] = run(g.relations.versions(rel.id))
    assert [(c.by, c.until) for c in old.certifications] == [("alice", new.created_at)]


def test_known_at_counts_only_the_sources_recorded_by_then():
    g = graph()
    run(g.insert.facts({"relations": [works_at("acme")]}, source_id="one"))
    [written] = run(g.relations.list()).items
    assert [r.source_count for r in run(g.retrieve("Ann", known_at=written.created_at)).subgraph.relations] == [1]
    learned = instant()
    run(g.insert.facts({"relations": [works_at("acme")]}, source_id="two"))
    assert [r.source_count for r in run(g.retrieve("Ann")).subgraph.relations] == [2]
    assert [r.source_count for r in run(g.retrieve("Ann", known_at=learned)).subgraph.relations] == [1]


def test_relations_get_and_list_count_sources_at_known_at():
    g = graph()
    rid = run(g.insert.facts({"relations": [works_at("acme")]}, source_id="one")).relations[0].id

    def counts(**when):
        near = run(g.neighbors("person:ann", **when)).relations
        [listed] = run(g.relations.list(**when)).items
        point = run(g.relations.get(rid, **when))
        return point.source_count, listed.source_count, next(r.source_count for r in near if r.id == rid)

    with_one = instant()
    run(g.insert.facts({"relations": [works_at("acme")]}, source_id="two"))
    assert counts(known_at=with_one) == (1, 1, 1)
    assert counts() == (2, 2, 2)
    with_two = instant()
    run(g.sources.retire("two"))
    assert counts(known_at=with_one) == (1, 1, 1)
    assert counts(known_at=with_two) == (2, 2, 2)
    assert counts() == (1, 1, 1)


def test_known_at_uses_historical_entity_source_counts_for_scoring_and_results():
    g = fresh_graph("asof")
    east, west = ({"type": "Project", "name": name} for name in ("Orchid East", "Orchid West"))
    run(g.insert.facts({"entities": [east, west]}, source_id="initial"))
    run(g.relations.create("project:orchid-east", "NEIGHBOR", "project:orchid-west"))
    cutoff = instant()
    before = run(g.retrieve("Orchid", known_at=cutoff, k=1))
    assert [seed.id for seed in before.seeds] == ["project:orchid-east"]
    run(g.insert.facts({"entities": [east, west]}, source_id="second"))
    run(g.insert.facts({"entities": [east]}, source_id="third"))

    assert run(g.retrieve("Orchid", k=1)).seeds[0].id == "project:orchid-west"
    replay = run(g.retrieve("Orchid", known_at=cutoff, k=1))
    assert [(s.id, s.score) for s in replay.seeds] == [(s.id, s.score) for s in before.seeds]
    assert [s.entity.source_count for s in replay.seeds] == [1]
    assert {e.id: e.source_count for e in replay.subgraph.entities} == {
        "project:orchid-east": 1,
        "project:orchid-west": 1,
    }


def test_reinserting_the_same_text_keeps_the_version_as_first_stored():
    g = graph()
    run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time=utc(2020)))
    run(g.insert.text("Ann joined Acme.", source_id="dated", event_time=utc(2020)))
    run(g.insert.text("Ann joined Acme.", source_id="dated", event_time=utc(2024)))
    assert "SOURCE | Ann joined Acme." in lines(g, utc(2021))


def test_known_at_quotes_an_entity_passage_once_its_evidence_was_recorded_and_a_text_match_once_stored():
    names = Names()
    g = fresh_graph("asof", extractor=names)
    bob = run(g.entities.create("Bob", "Person")).id
    run(g.insert.text("Ann met Bob.", source_id="note"))
    learned = instant()
    names.names = ["Ann", "Bob"]
    run(g.insert.text("Ann met Bob.", source_id="note", force=True))
    assert "Ann met Bob." in run(g.retrieve(entity_ids=[bob])).context
    assert "Ann met Bob." not in run(g.retrieve(entity_ids=[bob], known_at=learned)).context
    assert "Ann met Bob." in run(g.retrieve("Bob", known_at=learned)).context


def test_known_at_keeps_the_retirement_a_late_middle_fact_corrected():
    g = employment_graph("asof", contradiction="supersede")
    run(g.insert.facts({"entities": [{"type": "Company", "name": "Initech"}]}))
    acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time=utc(2020)))
    initech = run(g.relations.create("person:ann", "WORKS_AT", "company:initech", event_time=utc(2024)))
    learned = instant()
    globex = run(g.relations.create("person:ann", "WORKS_AT", "company:globex", event_time=utc(2022)))

    def held(year, **at):
        return {r.id for r in run(g.retrieve("Ann", as_of=utc(year, 6), **at)).subgraph.relations}

    assert (held(2021), held(2023), held(2025)) == ({acme.id}, {globex.id}, {initech.id})
    assert (held(2021, known_at=learned), held(2023, known_at=learned), held(2025, known_at=learned)) == (
        {acme.id},
        {acme.id},
        {initech.id},
    )
    [new, old] = run(g.relations.versions(acme.id))
    assert (old.invalidated_by, old.invalidated_at) == (initech.id, utc(2024))
    assert (new.invalidated_by, new.invalidated_at, new.revision) == (globex.id, utc(2022), old.revision + 1)


def test_a_retirement_revision_tolerates_a_stored_row_without_event_time():
    edge = {
        "type": "WORKS_AT",
        "from_id": "person:ann",
        "to_id": "company:acme",
        "props": {
            "id": "relation:a",
            "revision": 1,
            "is_current": False,
            "created_at": "2020-01-01T00:00:00+00:00",
            "invalidated_at": "2021-01-01T00:00:00+00:00",
            "invalidated_by": "relation:b",
            "invalidated_known_at": "2022-01-01T00:00:00+00:00",
        },
    }
    revised = _retired(edge, "relation:c", utc(2023), utc(2024))
    assert revised["props"]["event_time"] == edge["props"]["created_at"]
    assert revised["props"]["created_at"] == "2024-01-01T00:00:00+00:00"
    assert revised["props"]["revision"] == 2


def test_correcting_an_undated_relation_keeps_its_effective_time():
    g = employment_graph("asof", contradiction="supersede")
    run(g.insert.facts({"entities": [{"type": "Company", "name": "Initech"}]}))
    start = instant()
    acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    run(g.relations.create("person:ann", "WORKS_AT", "company:initech", event_time=start + timedelta(days=1)))
    point = instant()
    before = instant()
    globex = run(g.relations.create("person:ann", "WORKS_AT", "company:globex", event_time=point))
    after = instant()

    def held(**at):
        return {r.id for r in run(g.retrieve("Ann", as_of=point, **at)).subgraph.relations}

    assert held() == {globex.id}
    assert held(known_at=after) == {globex.id}
    assert held(known_at=before) == {acme.id}
    [new, old] = run(g.relations.versions(acme.id))
    assert new.event_time == old.created_at
    assert new.created_at == new.invalidated_known_at
    assert (new.invalidated_by, new.invalidated_at) == (globex.id, point)


def test_resettling_a_corrected_undated_relation_keeps_its_effective_time():
    g = employment_graph("asof", contradiction="supersede")
    run(g.insert.facts({"entities": [{"type": "Company", "name": "Initech"}]}))
    start = instant()
    acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    initech = run(g.relations.create("person:ann", "WORKS_AT", "company:initech", event_time=start + timedelta(days=2)))
    point = instant()
    globex = run(g.relations.create("person:ann", "WORKS_AT", "company:globex", event_time=point))
    before = instant()
    prior = {r.id for r in run(g.retrieve("Ann", as_of=point, known_at=before)).subgraph.relations}
    assert prior == {globex.id}
    run(g.relations.delete(globex.id))

    held = {r.id for r in run(g.retrieve("Ann", as_of=point)).subgraph.relations}
    assert held == {acme.id}
    versions = run(g.relations.versions(acme.id))
    assert versions[0].invalidated_by == initech.id
    assert versions[0].event_time == versions[-1].created_at
    assert versions[0].created_at == versions[0].invalidated_known_at


def test_from_iso_reads_stored_times_with_the_parse_time_grammar():
    assert from_iso("2024-01-01T00:00:59.1Z") == datetime(2024, 1, 1, 0, 0, 59, 100000, tzinfo=timezone.utc)
    assert from_iso("2024-01-01T00:00:00") == utc(2024)
    assert from_iso("2024-01-01 05:30+05:30") == utc(2024)


def test_entity_property_edits_read_as_of_and_known_at():
    g = fresh_graph("asof")
    run(g.insert.facts({"entities": [{"type": "Person", "name": "Ann", "properties": {"title": "Engineer"}}]}))
    first = instant()
    run(g.entities.update("person:ann", properties={"title": "CTO"}))
    second = instant()
    run(g.insert.facts({"entities": [{"type": "Person", "name": "Ann", "properties": {"title": "CEO"}}]}))
    third = instant()
    run(g.maintenance.migrate_attributes("Person", "rename", from_key="title", to_key="role", dry_run=False))
    run(g.maintenance.decay(dry_run=False))
    run(g.maintenance.rename_type("Person", "Human", dry_run=False))

    def props(**at):
        result = run(g.retrieve("Ann", **at))
        assert result.seeds[0].entity.properties == result.subgraph.entities[0].properties
        return result.subgraph.entities[0].properties

    assert props(as_of=first) == {"title": "Engineer"}
    assert props(as_of=second) == {"title": "CTO"}
    assert "Ann [Human] {title=CTO}" in run(g.retrieve("Ann", as_of=second)).context
    assert props(as_of=third) == {"title": "CEO"}
    assert props() == {"role": "CEO"}
    assert props(as_of=third, known_at=first) == {"title": "Engineer"}
    assert run(g.neighbors("human:ann", as_of=first)).start.properties == {"title": "Engineer"}
    assert run(g.search("Ann", as_of=second)).hits[0].entity.properties == {"title": "CTO"}


def test_check_answerable_reads_entity_properties_as_of_and_known_at():
    g = fresh_graph("asof")
    run(g.insert.facts({"entities": [{"type": "Person", "name": "Ann", "properties": {"title": "Engineer"}}]}))
    first = instant()
    run(g.entities.update("person:ann", properties={"salary": 100}, remove_properties=["title"]))
    second = instant()
    run(g.maintenance.migrate_attributes("Person", "rename", from_key="salary", to_key="compensation", dry_run=False))

    def judge(question: str, **at):
        report = run(g.check_answerable(question, **at))
        return report.verdict, report.missing

    assert judge("what is Ann's title", as_of=first) == ("answerable", [])
    assert judge("what is Ann's salary", as_of=first) == ("partial", ["salary"])
    assert judge("what is Ann's title", known_at=first) == ("answerable", [])
    assert judge("what is Ann's salary", known_at=first) == ("partial", ["salary"])
    assert judge("what is Ann's title", as_of=second, known_at=first) == ("answerable", [])
    assert judge("what is Ann's salary", as_of=second, known_at=first) == ("partial", ["salary"])
    assert judge("what is Ann's salary", as_of=second) == ("answerable", [])
    assert judge("what is Ann's title", as_of=second) == ("partial", ["title"])
    assert judge("what is Ann's compensation", as_of=second) == ("partial", ["compensation"])
    assert judge("what is Ann's compensation") == ("answerable", [])
    assert judge("what is Ann's salary") == ("partial", ["salary"])


def test_point_reads_take_as_of_and_known_at_like_retrieve(capsys):
    g = fresh_graph("asof")
    run(g.insert.facts({"entities": [{"type": "Person", "name": "Ann", "properties": {"title": "Engineer"}}]}))
    first = instant()
    run(g.entities.update("person:ann", properties={"title": "CTO"}))
    second = instant()
    create_entities(g, "Person:Zed", "Company:Acme")
    rel = run(g.relations.create("person:zed", "KNOWS", "company:acme", event_time=utc(2020)))
    pref = run(g.preferences.create("person:ann", "likes", "company:acme", event_time=utc(2022)))
    zed = run(
        g.decisions.create("Hire", actor_entity="person:zed", outcome_entity="company:acme", event_time=utc(2020))
    )
    ann = run(g.decisions.create("Join", actor_entity="person:ann", event_time=utc(2020)))

    assert run(g.entities.get("person:ann", as_of=first)).properties == {"title": "Engineer"}
    assert run(g.entities.get("person:ann", as_of=second)).properties == {"title": "CTO"}
    assert run(g.entities.get("person:ann", known_at=first)).properties == {"title": "Engineer"}
    assert run(g.entities.get("person:ann", as_of=utc(2021))) is not None
    assert run(g.entities.get("person:ann", as_of=utc(2023))).properties == {"title": "Engineer"}
    assert run(g.entities.get("person:zed", as_of=utc(2021))).id == "person:zed"
    assert run(g.entities.get("person:zed", as_of=utc(2019))) is None
    assert run(g.relations.get(rel.id, as_of=utc(2019))) is None
    assert run(g.relations.get(rel.id, as_of=utc(2021))).id == rel.id
    assert run(g.relations.get(rel.id, known_at=first)) is None
    assert run(g.preferences.get(pref.id, as_of=utc(2021))) is None
    assert run(g.preferences.get(pref.id, as_of=utc(2023))).id == pref.id
    assert run(g.decisions.get(zed.id, as_of=utc(2021))).id == zed.id
    assert run(g.decisions.get(zed.id, as_of=utc(2019))) is None
    assert run(g.decisions.get(ann.id, as_of=utc(2021))).id == ann.id
    assert run(g.decisions.get(ann.id, as_of=utc(2023))).id == ann.id
    assert run(g.decisions.get(ann.id)).id == ann.id
    with pytest.raises(ValidationError, match="invalid as_of"):
        run(g.entities.get("person:ann", as_of="yesterday"))

    out = cli(g, ["entity", "get", "person:ann", "--as-of", first.isoformat()], capsys)
    assert out["properties"] == {"title": "Engineer"}
    assert cli(g, ["relation", "get", rel.id, "--as-of", "2021-01-01"], capsys)["id"] == rel.id
    run(g.close())
    with mcp_session("asof-mcp") as srv:
        run(srv.insert_facts({"entities": [{"type": "Person", "name": "Ann"}]}))
        assert run(srv.get_entity("person:ann", as_of="2000-01-01")) is None
        assert run(srv.get_entity("person:ann"))["id"] == "person:ann"
        assert run(srv.get_relation(rel.id, as_of="2000-01-01")) is None


def test_entity_and_decision_gets_without_times_skip_the_scheduled_read(monkeypatch):
    g = fresh_graph("asof")
    create_entities(g, "Person:Ann", "Company:Acme")
    rel = run(g.relations.create("person:ann", "KNOWS", "company:acme", event_time=utc(2090)))
    trace = run(g.decisions.create("Join", actor_entity="person:ann"))
    calls = []
    scheduled = _ops.scheduled_versions

    async def spy(*args):
        calls.append(args)
        return await scheduled(*args)

    monkeypatch.setattr(_ops, "scheduled_versions", spy)
    assert run(g.entities.get("person:ann")).id == "person:ann"
    assert run(g.decisions.get(trace.id)).id == trace.id
    assert calls == []
    assert run(g.relations.get(rel.id)) is None
    assert len(calls) == 1


def test_entity_get_before_it_existed_does_not_suggest_its_own_id(capsys):
    g = fresh_graph("asof")
    create_entities(g, "Person:Ann", "Person:Anne")
    with pytest.raises(NotFoundError, match="; did you mean 'person:anne'\\?$"):
        cli(g, ["entity", "get", "person:ann", "--as-of", "2000-01-01"], capsys)
    with pytest.raises(NotFoundError, match="; did you mean 'person:ann'\\?$"):
        cli(g, ["entity", "get", "person:anne", "--as-of", "2000-01-01"], capsys)
    run(g.close())


def _employers(g, when, **at):
    return [r.to_entity for r in run(g.neighbors("person:ann", as_of=when, **at)).relations]


def test_a_backfilled_source_version_keeps_its_relations_in_event_time_order():
    g = fresh_graph("asof")

    def note(company, year):
        facts = {"entities": [{"type": "Person", "name": "Ann"}, {"type": "Company", "name": company}]}
        facts["relations"] = [works_at(company.lower())]
        text = f"Ann works at {company}."
        return run(g.insert.text(text, source_id="hr", event_time=utc(year), replace_source=True, facts=facts))

    note("Initech", 1990)
    note("Globex", 2004)
    assert note("Acme", 2000).warnings == []
    assert [_employers(g, w) for w in (utc(1995), utc(2001), utc(2005), None)] == [
        ["company:initech"],
        ["company:acme"],
        ["company:globex"],
        ["company:globex"],
    ]


def test_correct_moves_a_start_and_retires_the_rival_from_the_new_time():
    g = employment_graph("correct", contradiction="supersede")
    acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time="2020-01-01"))
    globex = run(g.relations.create("person:ann", "WORKS_AT", "company:globex", event_time="2022-01-01"))
    before = instant()
    fixed = run(g.relations.correct(globex.id, event_time="2025-01-01"))
    assert (fixed.relation.event_time, fixed.relation.is_current, fixed.changed) == (utc(2025), True, [acme.id])
    assert [(c.event_time, c.at > before) for c in fixed.relation.corrections] == [(utc(2022), True)]
    assert [_employers(g, f"{y}-06-01") for y in (2021, 2023, 2026)] == [["company:acme"]] * 2 + [["company:globex"]]
    assert _employers(g, "2023-06-01", known_at=before) == ["company:globex"]
    assert len(run(g.relations.versions(globex.id))) == 1
    back = run(g.relations.correct(globex.id, event_time="2022-01-01"))
    assert back.changed == [acme.id] and len(back.relation.corrections) == 2
    assert _employers(g, "2023-06-01") == ["company:globex"]
    early = run(g.relations.correct(globex.id, event_time="2019-01-01"))
    assert sorted(early.changed) == sorted([acme.id, globex.id]) and not early.relation.is_current
    assert [_employers(g, f"{y}-06-01") for y in (2019, 2021)] == [["company:globex"], ["company:acme"]]
    assert run(g.relations.get(acme.id)).is_current


def test_an_insert_that_restates_a_corrected_start_keeps_the_correction():
    g = employment_graph("correct-restated", contradiction="supersede")
    run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time="2020-01-01"))

    def state(start, source="crm", **props):
        row = {"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:globex", "properties": props}
        result = run(g.insert.facts({"relations": [{**row, "event_time": start}]}, source_id=source))
        return result.relations[0]

    globex = state("2022-01-01")
    run(g.relations.correct(globex.id, event_time="2025-01-01"))
    again = state("2022-01-01")
    assert (again.revision, again.event_time, again.outcome) == (1, utc(2025), "unchanged")
    assert state("2022-01-01", "hr").source_count == 2
    changed = state("2022-01-01", role="cto")
    assert (changed.revision, changed.event_time, changed.properties) == (2, utc(2025), {"role": "cto"})
    assert state("2022-01-01").revision == 2
    assert [_employers(g, f"{y}-06-01") for y in (2021, 2023, 2026)] == [["company:acme"]] * 2 + [["company:globex"]]
    assert state("2023-01-01").event_time == utc(2023)
    assert _employers(g, "2023-06-01") == ["company:globex"]
    run(g.relations.correct(globex.id, event_time="2024-01-01"))
    assert [state(day).event_time for day in ("2023-01-01", "2022-01-01")] == [utc(2024)] * 2
    run(g.relations.update(globex.id, event_time="2022-01-01"))
    run(g.relations.update(globex.id, event_time="2026-01-01"))
    assert state("2022-01-01").event_time == utc(2022)


def test_an_insert_keeps_a_start_corrected_on_a_version_after_the_first():
    g = employment_graph("correct-later-version")
    row = {"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:acme", "event_time": "2022-01-01"}
    run(g.insert.facts({"relations": [row]}))
    changed = run(g.insert.facts({"relations": [{**row, "properties": {"role": "cto"}}]})).relations[0]
    run(g.relations.correct(changed.id, event_time="2025-01-01"))
    again = run(g.insert.facts({"relations": [row]})).relations[0]
    assert (again.revision, again.event_time, again.outcome) == (2, utc(2025), "unchanged")


def test_correct_targets_a_revision_and_rejects_bad_input(capsys):
    g = employment_graph("correct", contradiction="supersede")
    acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time="2020-01-01"))
    run(g.relations.update(acme.id, set_properties={"role": "cto"}, event_time="2022-01-01"))
    fixed = run(g.relations.correct(acme.id, event_time="2018-01-01", revision=1))
    assert (fixed.relation.revision, fixed.relation.event_time, fixed.changed) == (1, utc(2018), [])
    assert [r.properties for r in run(g.neighbors("person:ann", as_of="2019-01-01")).relations] == [{}]
    unchanged = run(g.relations.correct(acme.id, event_time="2018-01-01", revision=1))
    assert len(unchanged.relation.corrections) == 1
    with pytest.raises(ValidationError, match="has no revision 7; its revisions run from 1 to 2") as err:
        run(g.relations.correct(acme.id, event_time="2018-01-01", revision=7))
    assert err.value.field == "revision"
    with pytest.raises(ValidationError, match="needs event_time") as err:
        run(g.relations.correct(acme.id, event_time=None))
    assert err.value.field == "event_time"
    globex = run(g.relations.create("person:ann", "WORKS_AT", "company:globex", event_time="2023-01-01"))
    with pytest.raises(ValidationError) as err:
        run(g.relations.correct(acme.id, event_time="2021-01-01"))
    assert err.value.code == "relation_invalidated"
    out = cli(g, ["relation", "correct", globex.id, "--event-time", "2024-01-01"], capsys)
    assert (out["relation"]["event_time"], out["changed"]) == ("2024-01-01T00:00:00Z", [acme.id])
    with mcp_session("correct") as srv:
        g2 = run(srv._graph_handle())
        run(g2.insert.facts({"entities": [{"type": "Person", "name": "Ann"}, {"type": "Company", "name": "Acme"}]}))
        rel = run(g2.relations.create("person:ann", "WORKS_AT", "company:acme", event_time="2020-01-01"))
        out = run(srv.correct_relation(rel.id, "2021-01-01"))
        assert (out["relation"]["event_time"], out["changed"]) == ("2021-01-01T00:00:00Z", [])


def test_end_retires_a_relation_with_no_successor_and_reads_after_the_end_skip_it():
    g = employment_graph("end", contradiction="supersede")
    acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time="2020-01-01"))
    ended = run(g.relations.end(acme.id, at="2022-01-01"))
    assert (ended.revision, ended.is_current, ended.invalidated_at, ended.invalidated_by) == (1, False, utc(2022), None)
    as_of = [[r.to_entity for r in run(g.relations.list(as_of=f"{y}-06-01")).items] for y in (2021, 2023)]
    assert as_of == [["company:acme"], []]
    for start, rows in (("2021-01-01", ["company:acme"]), ("2023-01-01", [])):
        page = run(g.relations.list(from_entity="person:ann", valid_from=start, valid_to=start[:4] + "-12-31"))
        assert [r.to_entity for r in page.items] == rows
    assert run(g.retrieve("where does Ann work", as_of="2023-06-01")).subgraph.relations == []
    later = run(g.relations.create("person:ann", "WORKS_AT", "company:globex", event_time="2024-01-01"))
    assert later.is_current
    assert [(v.revision, v.invalidated_at) for v in run(g.relations.versions(acme.id))] == [(1, utc(2022))]
    fact = {"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:acme", "event_time": "2025-01-01"}
    back = run(g.insert.facts({"relations": [fact]})).relations[0]
    assert (back.revision, back.is_current) == (2, True)
    assert run(g.relations.versions(later.id))[0].invalidated_by == acme.id


def test_supersede_shortens_a_scheduled_end_without_changing_earlier_knowledge():
    g = employment_graph("end", contradiction="supersede")
    acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time=utc(2020)))
    ended = run(g.relations.end(acme.id, at=utc(2099)))
    globex = run(g.relations.create("person:ann", "WORKS_AT", "company:globex", event_time=utc(2030)))

    def jobs(year, **at):
        result = run(g.retrieve(entity_ids=["person:ann"], as_of=utc(year), **at))
        return [r.id for r in result.subgraph.relations]

    assert jobs(2029) == [acme.id]
    assert jobs(2030) == jobs(2031) == [globex.id]
    assert jobs(2031, known_at=ended.invalidated_known_at) == [acme.id]
    assert jobs(2099, known_at=ended.invalidated_known_at) == []
    new, old = run(g.relations.versions(acme.id))
    assert (new.invalidated_at, new.invalidated_by) == (utc(2030), globex.id)
    assert (old.invalidated_at, old.invalidated_by) == (utc(2099), None)


@pytest.mark.parametrize("remove", ["delete", "move"])
def test_restoring_a_replaced_relation_keeps_its_explicit_end(remove):
    g = employment_graph("end", contradiction="supersede")
    acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time=utc(2020)))
    ended = run(g.relations.end(acme.id, at=utc(2099)))
    globex = run(g.relations.create("person:ann", "WORKS_AT", "company:globex", event_time=utc(2030)))
    before = instant()
    if remove == "delete":
        run(g.relations.delete(globex.id))
    else:
        run(g.relations.correct(globex.id, event_time=utc(2100)))
    assert _employers(g, utc(2031)) == ["company:acme"]
    assert _employers(g, utc(2098)) == ["company:acme"]
    assert _employers(g, utc(2099)) == []
    assert _employers(g, utc(2100)) == ([] if remove == "delete" else ["company:globex"])
    assert _employers(g, utc(2031), known_at=ended.invalidated_known_at) == ["company:acme"]
    assert "company:acme" not in _employers(g, utc(2031), known_at=before)
    latest = run(g.relations.versions(acme.id))[0]
    assert (latest.invalidated_at, latest.invalidated_by) == (utc(2099), None)


def test_newest_statement_ranks_the_same_with_or_without_scheduled_end():
    for scheduled in (False, True):
        g = employment_graph("end", contradiction="supersede")
        acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time=utc(2020)))
        run(g.insert.facts({"relations": [works_at("acme", 2035, properties={"role": "cto"})]}))
        if scheduled:
            run(g.relations.end(acme.id, at=utc(2099)))
        globex = run(g.relations.create("person:ann", "WORKS_AT", "company:globex", event_time=utc(2030)))
        before = instant()
        assert _employers(g, utc(2031)) == _employers(g, utc(2041)) == ["company:acme"]
        latest = run(g.relations.versions(acme.id))[0]
        assert latest.invalidated_at == (utc(2099) if scheduled else None)
        run(g.insert.facts({"relations": [works_at("globex", 2040)]}))
        assert _employers(g, utc(2031)) == ["company:acme"]
        assert _employers(g, utc(2041)) == ["company:globex"]
        assert _employers(g, utc(2041), known_at=before) == ["company:acme"]
        assert run(g.relations.versions(acme.id))[0].invalidated_at == utc(2040)
        run(g.relations.delete(globex.id))
        assert _employers(g, utc(2041)) == ["company:acme"]
        assert _employers(g, utc(2099)) == ([] if scheduled else ["company:acme"])
        replacement = run(g.relations.create("person:ann", "WORKS_AT", "company:globex", event_time=utc(2050)))
        assert _employers(g, utc(2051)) == ["company:globex"]
        assert run(g.relations.versions(acme.id))[0].invalidated_by == replacement.id


def test_scheduled_relation_restated_before_end_keeps_latest_rank():
    g = employment_graph("end", contradiction="supersede")
    acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time=utc(2020)))
    run(g.relations.end(acme.id, at=utc(2090)))
    run(g.insert.facts({"relations": [works_at("acme", 2041)]}))
    run(g.relations.create("person:ann", "WORKS_AT", "company:globex", event_time=utc(2025)))
    assert _employers(g, utc(2026)) == _employers(g, utc(2035)) == ["company:acme"]
    assert run(g.relations.versions(acme.id))[0].invalidated_at == utc(2090)
    run(g.relations.create("person:ann", "WORKS_AT", "company:globex", event_time=utc(2050)))
    assert _employers(g, utc(2051)) == ["company:globex"]
    assert run(g.relations.versions(acme.id))[0].invalidated_at == utc(2050)


@pytest.mark.parametrize("certified", [False, True])
def test_scheduled_relation_superseding_preserves_certification_and_warnings(certified):
    g = employment_graph("end", contradiction="supersede")
    acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time=utc(2020)))
    if certified:
        run(g.relations.certify(acme.id, by="reviewer"))
    run(g.relations.end(acme.id, at=utc(2099)))
    result = run(g.insert.facts({"relations": [works_at("globex", 2030)]}))
    latest = run(g.relations.versions(acme.id))[0]
    assert latest.invalidated_at == utc(2099 if certified else 2030)
    assert [w.code for w in result.warnings] == ["certified_kept" if certified else "relation_superseded"]
    assert sorted(_employers(g, utc(2031))) == (["company:acme", "company:globex"] if certified else ["company:globex"])


def test_recording_explicit_end_after_replacement_preserves_shorter_retirement():
    g = employment_graph("end", contradiction="supersede")
    acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time=utc(2020)))
    globex = run(g.relations.create("person:ann", "WORKS_AT", "company:globex", event_time=utc(2030)))
    before = instant()
    assert _employers(g, utc(2031)) == ["company:globex"]
    ended = run(g.relations.end(acme.id, at=utc(2099)))
    assert (ended.invalidated_at, ended.invalidated_by) == (utc(2030), globex.id)
    assert _employers(g, utc(2031)) == _employers(g, utc(2031), known_at=before) == ["company:globex"]
    run(g.relations.delete(globex.id))
    assert _employers(g, utc(2031)) == ["company:acme"]
    assert _employers(g, utc(2099)) == []


def test_scheduled_end_only_moves_when_enough_newer_relations_overlap():
    schema = {
        "entities": [{"name": "Person"}, {"name": "Company"}],
        "relations": [{"type": "WORKS_AT", "from": {"max_count": 2}}],
    }
    g = fresh_graph("end", schema=schema, contradiction="supersede")
    create_entities(g, "Person:Ann", "Company:Acme", "Company:Globex", "Company:Initech", "Company:Hooli")
    acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time=utc(2020)))
    run(g.relations.end(acme.id, at=utc(2099)))
    globex = run(g.relations.create("person:ann", "WORKS_AT", "company:globex", event_time=utc(2030)))
    run(g.relations.end(globex.id, at=utc(2040)))
    run(g.insert.facts({"relations": [works_at("initech", 2040)]}))
    assert sorted(_employers(g, utc(2040))) == ["company:acme", "company:initech"]
    hooli = run(g.insert.facts({"relations": [works_at("hooli", 2050)]})).relations[0]
    assert sorted(_employers(g, utc(2050))) == ["company:hooli", "company:initech"]
    new, old = run(g.relations.versions(acme.id))
    assert (new.invalidated_at, new.invalidated_by, old.invalidated_at) == (utc(2050), hooli.id, utc(2099))


def test_reassertion_keeps_the_earlier_retirement_in_historical_lists():
    g = graph()
    acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time=utc(2020)))
    run(g.relations.end(acme.id, at=utc(2021)))

    def listed(year):
        page = run(g.relations.list(as_of=utc(year), include_invalidated=True))
        return [(r.revision, r.invalidated_at) for r in page.items]

    assert listed(2022) == [(1, utc(2021))]
    run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time=utc(2023)))
    assert listed(2022) == [(1, utc(2021))]
    assert run(g.relations.list(as_of=utc(2022))).items == []
    assert listed(2023) == [(2, None)]


def test_historical_lists_find_retirement_on_a_future_effective_revision():
    g = graph()
    for source, year in (("one", 2020), ("two", 2035)):
        result = run(
            g.insert.facts({"relations": [works_at("acme", year, properties={"role": source})]}, source_id=source)
        )
    rid = result.relations[0].id
    run(g.sources.retire("one", at=utc(2024)))
    before = instant()
    run(g.sources.retire("two", at=utc(2024)))
    [latest, earlier] = run(g.relations.versions(rid))
    assert (latest.revision, latest.invalidated_at, earlier.invalidated_at) == (2, utc(2024), None)

    def listed(year, **options):
        page = run(g.relations.list(as_of=utc(year), include_invalidated=True, **options))
        return [(r.revision, r.properties, r.invalidated_at, r.invalidated_known_at, r.is_current) for r in page.items]

    assert listed(2030, known_at=before) == [(1, {"role": "one"}, None, None, False)]
    assert listed(2030) == [(1, {"role": "one"}, utc(2024), latest.invalidated_known_at, False)]
    assert listed(2030, known_at=instant()) == listed(2030)
    assert listed(2023) == [(1, {"role": "one"}, None, None, False)]
    assert listed(2019) == []
    assert listed(2035) == [(2, {"role": "two"}, utc(2024), latest.invalidated_known_at, False)]
    assert run(g.relations.list(as_of=utc(2030))).items == []

    g = graph()
    result = run(g.insert.facts({"relations": [works_at("acme", 2090)]}, source_id="hr"))
    rid = result.relations[0].id
    before = instant()
    assert run(g.relations.list(include_invalidated=True)).items == []
    run(g.sources.retire("hr", at=utc(2024)))
    [stored] = run(g.relations.versions(rid))

    def listed_future(**options):
        page = run(g.relations.list(include_invalidated=True, **options))
        return [
            (r.id, r.revision, r.event_time, r.invalidated_at, r.invalidated_known_at, r.is_current) for r in page.items
        ]

    expected = [(rid, 1, utc(2090), utc(2024), stored.invalidated_known_at, False)]
    assert listed_future() == expected
    assert listed_future(as_of=utc(2030)) == expected
    assert listed_future(as_of=utc(2030), known_at=instant()) == expected
    assert listed_future(as_of=utc(2030), known_at=before) == []
    assert listed_future(as_of=utc(2023)) == []
    assert run(g.relations.list()).items == []
    assert run(g.relations.list(as_of=utc(2090))).items == []


def test_historical_retirement_lists_apply_event_time_corrections_at_known_at():
    g = graph()
    acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time=utc(2020)))
    run(g.relations.end(acme.id, at=utc(2021)))
    run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time=utc(2022)))
    before = instant()
    run(g.relations.correct(acme.id, event_time=utc(2024)))

    def listed(**options):
        page = run(g.relations.list(as_of=utc(2023), include_invalidated=True, **options))
        return [(r.revision, r.invalidated_at) for r in page.items]

    assert listed(known_at=before) == [(2, None)]
    assert listed() == [(1, utc(2021))]
    assert listed(known_at=instant()) == [(1, utc(2021))]
    assert run(g.relations.list(as_of=utc(2023))).items == []


def test_end_needs_a_time_after_the_start_and_a_current_relation(capsys):
    g = employment_graph("end-bad")
    acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time="2020-01-01"))
    with pytest.raises(ValidationError) as err:
        run(g.relations.end(acme.id, at="2020-01-01"))
    assert (err.value.field, str(err.value)) == (
        "at",
        f"relation {acme.id} took effect at 2020-01-01T00:00:00Z, so it can only end after that",
    )
    out = cli(g, ["relation", "end", acme.id, "--at", "2021-01-01"], capsys)
    assert (out["invalidated_at"], out["invalidated_by"]) == ("2021-01-01T00:00:00Z", None)
    with pytest.raises(ValidationError) as err:
        run(g.relations.end(acme.id))
    assert (err.value.code, str(err.value)) == (
        "relation_invalidated",
        f"relation {acme.id} ended at 2021-01-01T00:00:00Z; create it again to reassert it",
    )
    with mcp_session("end") as srv:
        g2 = run(srv._graph_handle())
        run(g2.insert.facts({"entities": [{"type": "Person", "name": "Ann"}, {"type": "Company", "name": "Acme"}]}))
        rel = run(g2.relations.create("person:ann", "WORKS_AT", "company:acme", event_time="2020-01-01"))
        out = run(srv.end_relation(rel.id, "2099-01-01"))
        assert out["invalidated_at"] == "2099-01-01T00:00:00Z"
        assert [r.id for r in run(g2.relations.list()).items] == [rel.id]
        assert run(g2.relations.list(as_of="2100-01-01")).items == []


def test_end_records_its_evidence_with_the_relation(capsys):
    g = employment_graph("end-evidence")
    acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time="2020-01-01"))
    errors = []
    for write in (g.relations.update, partial(g.relations.end, at="2022-01-01")):
        with pytest.raises(ValidationError) as err:
            run(write(acme.id, evidence=[{"quote": "left Acme"}]))
        errors.append((err.value.code, err.value.field, str(err.value)))
    assert errors[0] == errors[1]
    assert run(g.relations.get(acme.id)).is_current
    cv = {"source_id": "doc:cv", "quote": "left Acme in 2022"}
    ended = run(g.relations.end(acme.id, at="2022-01-01", evidence=[cv]))
    assert (ended.invalidated_at, ended.source_count) == (utc(2022), 1)
    evidence = run(g.relations.evidence(acme.id)).items
    assert [(e.source_id, e.source_version, e.quote) for e in evidence] == [("doc:cv", "doc:cv:manual", cv["quote"])]
    globex = run(g.relations.create("person:ann", "WORKS_AT", "company:globex", event_time="2023-01-01"))
    note = '{"source_id": "doc:note", "quote": "left Globex"}'
    out = cli(g, ["relation", "end", globex.id, "--at", "2024-01-01", "--evidence", note], capsys)
    assert (out["invalidated_at"], out["source_count"]) == ("2024-01-01T00:00:00Z", 1)
    assert [e.source_id for e in run(g.relations.evidence(globex.id)).items] == ["doc:note"]
    with mcp_session("end-evidence") as srv:
        g2 = run(srv._graph_handle())
        run(g2.insert.facts({"entities": [{"type": "Person", "name": "Ann"}, {"type": "Company", "name": "Acme"}]}))
        rel = run(g2.relations.create("person:ann", "WORKS_AT", "company:acme", event_time="2020-01-01"))
        out = run(srv.end_relation(rel.id, "2021-01-01", [{"source_id": "doc:mail", "quote": "Ann quit"}]))
        assert (out["invalidated_at"], out["source_count"]) == ("2021-01-01T00:00:00Z", 1)
        assert [e.quote for e in run(g2.relations.evidence(rel.id)).items] == ["Ann quit"]


def test_unmerge_keeps_the_end_of_a_relation_the_merge_moved():
    g = employment_graph("end-merge")
    run(g.entities.create("Annie", "Person"))
    rel = run(g.relations.create("person:annie", "WORKS_AT", "company:acme", event_time="2020-01-01"))
    run(g.relations.end(rel.id, at="2099-01-01"))
    merge = run(g.entities.merge("person:ann", "person:annie")).merges[0]
    run(g.entities.unmerge(merge.id))
    [back] = run(g.relations.versions(rel.id))
    assert (back.from_entity, back.invalidated_at, back.invalidated_by) == ("person:annie", utc(2099), None)


@pytest.mark.skipif(CONCURRENT_TRANSACTIONS, reason="a Neo4j or Memgraph transaction writes through its own writer")
def test_correct_again_with_the_same_time_finishes_one_cut_off_before_settling(monkeypatch):
    g = employment_graph("correct-cut", contradiction="supersede")
    acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time="2020-01-01"))
    globex = run(g.relations.create("person:ann", "WORKS_AT", "company:globex", event_time="2022-01-01"))
    original, calls = g.store.create_edges, []

    async def drop_second(*args):
        calls.append(args)
        if len(calls) == 2:
            raise ConnectionError("dropped")
        return await original(*args)

    with monkeypatch.context() as patch:
        patch.setattr(g.store, "create_edges", drop_second)
        with pytest.raises(ConnectionError):
            run(g.relations.correct(globex.id, event_time="2025-01-01"))
    retry = run(g.relations.correct(globex.id, event_time="2025-01-01"))
    assert (retry.relation.event_time, retry.changed) == (utc(2025), [acme.id])
    assert [_employers(g, f"{y}-06-01") for y in (2021, 2023, 2026)] == [["company:acme"]] * 2 + [["company:globex"]]
    assert run(g.relations.correct(globex.id, event_time="2025-01-01")).changed == []


@pytest.mark.skipif(not AUTO_COMMIT, reason="only an auto-commit store leaves the gap between retire and revive")
def test_correct_again_with_the_same_time_finishes_one_cut_after_retiring_it_before_its_rival(monkeypatch):
    g = employment_graph("correct-cut-early", contradiction="supersede")
    acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time="2020-01-01"))
    globex = run(g.relations.create("person:ann", "WORKS_AT", "company:globex", event_time="2022-01-01"))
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
            run(g.relations.correct(globex.id, event_time="2019-01-01"))
    assert [run(g.relations.get(r.id)) for r in (acme, globex)] == [None, None]
    retry = run(g.relations.correct(globex.id, event_time="2019-01-01"))
    assert (retry.relation.event_time, retry.relation.is_current, retry.changed) == (utc(2019), False, [acme.id])
    assert run(g.relations.get(acme.id)).is_current
    assert [_employers(g, f"{y}-06-01") for y in (2019, 2021, 2023)] == [["company:globex"]] + [["company:acme"]] * 2


def test_correct_refuses_a_start_at_or_after_the_next_revision_or_the_end():
    g = employment_graph("correct-limit", contradiction="supersede")
    acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time="2020-01-01"))
    run(g.relations.update(acme.id, set_properties={"role": "cto"}, event_time="2022-01-01"))
    with pytest.raises(ValidationError) as err:
        run(g.relations.correct(acme.id, event_time="2024-01-01", revision=1))
    assert (err.value.code, err.value.field, str(err.value)) == (
        "invalid_argument",
        "event_time",
        f"relation {acme.id} revision 1 cannot start at 2024-01-01T00:00:00+00:00; it must start before "
        "2022-01-01T00:00:00+00:00, when revision 2 starts",
    )
    run(g.relations.create("person:ann", "WORKS_AT", "company:globex", event_time="2030-01-01"))
    with pytest.raises(ValidationError, match="it must start before 2030-01-01T00:00:00\\+00:00, when it ends"):
        run(g.relations.correct(acme.id, event_time="2030-01-01"))
    assert [_employers(g, f"{y}-06-01") for y in (2021, 2031)] == [["company:acme"], ["company:globex"]]
    assert not any(v.corrections for v in run(g.relations.versions(acme.id)))


def test_a_decision_reads_with_the_status_stored_at_known_at():
    g = graph()
    hire = {"decisions": [{"title": "Hire", "actor_entity": "person:ann", "status": "active"}]}
    [dec] = run(g.insert.facts(hire, source_id="note")).decisions
    times = [instant()]
    run(g.sources.retire("note"))
    times.append(instant())
    run(g.decisions.update(dec.id, status="completed"))
    times.append(instant())
    run(g.decisions.update(dec.id, status="reversed"))
    assert [c.status for c in run(g.decisions.get(dec.id)).status_history] == ["active", "reversed", "completed"]
    assert [run(g.decisions.get(dec.id, known_at=t)).status for t in times] == ["active", "reversed", "completed"]
    assert run(g.decisions.get(dec.id, as_of=times[0])).status == "active"
    old = run(g.retrieve("Ann Hire", known_at=times[0]))
    assert [(d.id, d.status) for d in old.subgraph.decisions] == [(dec.id, "active")]
    assert "[reversed]" not in old.context
    assert "[reversed]" in run(g.retrieve("Ann Hire", known_at=times[1])).context


def test_a_known_at_more_than_a_minute_ahead_is_refused():
    g = employment_graph("asof_future")
    run(g.relations.create("person:ann", "WORKS_AT", "company:acme", event_time="2050-01-01"))
    later = datetime.now(timezone.utc) + timedelta(days=1)
    reads = (
        lambda: g.relations.list(known_at=later),
        lambda: g.entities.get("person:ann", known_at=later),
        lambda: g.retrieve("Ann", known_at=later),
    )
    for read in reads:
        with pytest.raises(ValidationError, match=r"^known_at \S+ is in the future") as raised:
            run(read())
        assert raised.value.field == "known_at"
    soon = datetime.now(timezone.utc) + timedelta(seconds=30)
    assert run(g.relations.list(known_at=soon)).items == []
