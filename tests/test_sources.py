from datetime import datetime, timedelta, timezone

import pytest
from helpers import (
    AUTO_COMMIT,
    WORKS_AT_SPEC,
    employment_graph,
    extracting_llm,
    fresh_graph,
    run,
    store_calls,
    utc,
)

import selfgraph.resources.sources as sources_mod
from selfgraph import (
    Evidence,
    NotFoundError,
    Schema,
    ValidationError,
    _ops,
    decision_id,
    preference_id,
    provenance,
    relation_id,
    resolution,
)

PEOPLE = [{"type": "Person", "name": "Ann"}, {"type": "Company", "name": "Acme"}, {"type": "Company", "name": "Globex"}]
WORKS = {"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:acme"}
ADVISES = {"from_entity": "person:ann", "type": "ADVISES", "to_entity": "company:globex"}


def test_sources_list_get_and_retire_what_one_source_wrote():
    g = fresh_graph("sources")
    first = run(g.insert.facts({"entities": PEOPLE, "relations": [WORKS, ADVISES]}, source_id="crm"))
    run(g.insert.facts({"entities": PEOPLE[:2], "relations": [WORKS]}, source_id="wiki"))
    works, advises = relation_id(**WORKS), relation_id(**ADVISES)

    page = run(g.sources.list(limit=1))
    assert [s.source_id for s in page.items] == ["crm"]
    rest = run(g.sources.list(limit=1, cursor=page.next_cursor))
    assert ([s.id for s in rest.items], rest.next_cursor) == (["source:wiki"], None)
    crm = page.items[0]
    assert (crm.entities, crm.relations, crm.preferences, crm.decisions) == (3, 2, 0, 0)
    assert crm.source_version == crm.versions[0].id == first.source_version
    assert (crm.created_at, crm.retired_at) == (first.created_at, None)

    at = datetime.now(timezone.utc)
    result = run(g.sources.retire("crm", at=at))
    assert (result.source_id, result.source_diff.retired) == ("crm", [advises])
    assert [w.code for w in result.warnings] == ["fact_retired_by_source"]
    assert {w.source_id for w in result.warnings} == {"crm"}
    assert run(g.relations.get(advises)) is None
    assert run(g.relations.get(works)).source_count == 1

    def related(**when):
        return sorted(r.id for r in run(g.retrieve(entity_ids=["person:ann"], **when)).subgraph.relations)

    assert related(as_of=first.created_at) == sorted([works, advises])
    assert related() == [works]
    gone = run(g.sources.get("crm"))
    assert (gone.source_version, gone.retired_at, gone.entities, gone.relations) == (None, at, 0, 0)
    assert len(gone.versions) == 1
    assert run(g.sources.get("wiki")).relations == 1
    again = run(g.sources.retire("crm"))
    assert (again.source_diff.retired, again.warnings) == ([], [])


def test_sources_retire_shortens_a_scheduled_relation_end():
    for shared in (False, True):
        g = fresh_graph("sources-scheduled", schema=WORKS_AT_SPEC, contradiction="supersede")
        works = {**WORKS, "event_time": "2020-01-01"}
        run(g.insert.facts({"entities": PEOPLE, "relations": [works]}, source_id="crm"))
        if shared:
            run(g.insert.facts({"relations": [works]}, source_id="wiki"))
        later = run(g.relations.create("person:ann", "WORKS_AT", "company:globex", event_time="2099-01-01"))
        rid = relation_id(**WORKS)
        assert run(g.relations.get(rid)).invalidated_by == later.id
        at = datetime(2024, 1, 1, tzinfo=timezone.utc)
        result = run(g.sources.retire("crm", at=at))
        assert result.source_diff.retired == ([] if shared else [rid])
        assert [w.code for w in result.warnings] == ([] if shared else ["fact_retired_by_source"])
        assert run(g.sources.get("crm")).retired_at == at
        assert sorted(r.id for r in run(g.retrieve("Ann")).subgraph.relations) == ([rid] if shared else [])
        assert (run(g.relations.get(rid)) is not None) == shared
        assert run(g.relations.get(rid, as_of="2023-01-01")).id == rid
        assert run(g.relations.get(rid, as_of="2025-01-01", known_at=later.created_at)).id == rid
        assert run(g.relations.get(later.id, as_of="2099-01-01")).id == later.id
        newest = run(g.relations.versions(rid))[0]
        assert newest.invalidated_at == (later.event_time if shared else at)
        assert run(g.sources.retire("crm")).source_diff.retired == []


def test_sources_retire_restores_only_the_gap_before_scheduled_successor():
    for older in (False, True):
        g = fresh_graph("sources-bounded-restore", schema=WORKS_AT_SPEC, contradiction="supersede")
        people = [*PEOPLE, {"type": "Company", "name": "Initech"}, {"type": "Company", "name": "Umbrella"}]
        run(g.insert.facts({"entities": people}))
        if older:
            prior = {**WORKS, "to_entity": "company:umbrella", "event_time": "2019-01-01"}
            old = run(g.insert.facts({"relations": [prior]}, source_id="old")).relations[0]
        first = run(g.insert.facts({"relations": [{**WORKS, "event_time": "2020-01-01"}]}, source_id="wiki")).relations[
            0
        ]
        middle = run(
            g.insert.facts(
                {"relations": [{**WORKS, "to_entity": "company:globex", "event_time": "2022-01-01"}]},
                source_id="crm",
            )
        ).relations[0]
        later = run(g.relations.create("person:ann", "WORKS_AT", "company:initech", event_time="2099-01-01"))
        at = datetime(2024, 1, 1, tzinfo=timezone.utc)

        def related(as_of, graph=g, **when):
            return sorted(
                r.id for r in run(graph.retrieve(entity_ids=["person:ann"], as_of=as_of, **when)).subgraph.relations
            )

        assert related("2023-01-01") == [middle.id]
        assert related("2025-01-01") == [middle.id]
        removed = run(g.sources.retire("crm", at=at))
        assert removed.source_diff.retired == [middle.id]
        assert related("2021-01-01") == [first.id]
        assert related("2022-01-01") == [middle.id]
        assert related("2023-01-01") == [middle.id]
        assert related("2024-01-01") == [first.id]
        assert related("2098-12-31") == [first.id]
        assert related("2099-01-01") == [later.id]
        assert related("2025-01-01", known_at=later.created_at) == [middle.id]
        restored, original = run(g.relations.versions(first.id))
        assert (restored.event_time, restored.invalidated_at, restored.invalidated_by) == (
            at,
            later.event_time,
            later.id,
        )
        assert (original.event_time, original.invalidated_at, original.invalidated_by) == (
            first.event_time,
            middle.event_time,
            middle.id,
        )
        if older:
            assert related("2019-06-01") == [old.id]
            assert len(run(g.relations.versions(old.id))) == 1
        assert run(g.sources.retire("crm")).source_diff.retired == []
        assert len(run(g.relations.versions(first.id))) == 2


def test_sources_retire_shortens_a_scheduled_preference_end():
    for shared in (False, True):
        g = fresh_graph("sources-scheduled-preference")
        liked = {
            "subject_entity": "person:ann",
            "key": "company",
            "value_entity": "company:acme",
            "event_time": "2020-01-01",
        }
        first = run(g.insert.facts({"entities": PEOPLE, "preferences": [liked]}, source_id="crm")).preferences[0]
        if shared:
            run(g.insert.facts({"preferences": [liked]}, source_id="wiki"))
        later = run(
            g.preferences.create("person:ann", "company", "company:acme", stance="disinterest", event_time="2099-01-01")
        )
        assert run(g.preferences.get(first.id)).invalidated_by == later.id
        at = datetime(2024, 1, 1, tzinfo=timezone.utc)
        result = run(g.sources.retire("crm", at=at))
        assert result.source_diff.retired == []
        assert [w.code for w in result.warnings] == ([] if shared else ["fact_retired_by_source"])
        assert [p.id for p in run(g.preferences.list()).items] == ([first.id] if shared else [])
        assert (run(g.preferences.get(first.id)) is not None) == shared
        assert run(g.preferences.get(first.id, as_of="2023-01-01")).id == first.id
        assert run(g.preferences.get(first.id, as_of="2025-01-01", known_at=later.created_at)).id == first.id
        assert run(g.preferences.get(later.id, as_of="2099-01-01")).id == later.id
        newest = run(g.preferences.versions(first.id))[0]
        assert newest.invalidated_at == (later.event_time if shared else at)
        assert run(g.sources.retire("crm")).warnings == []


@pytest.mark.parametrize("by", ["create", "insert"])
def test_a_source_changes_only_a_decision_that_a_source_stated_first(by):
    g = fresh_graph("hand-decision")
    run(g.insert.facts({"entities": PEOPLE, "relations": [WORKS]}))
    hand = {"title": "Use Postgres", "actor_entity": "person:ann", "rationale": "Reviewed.", "status": "active"}
    if by == "create":
        run(g.decisions.create(**hand))
    else:
        run(g.insert.facts({"decisions": [hand]}))
    did = decision_id("person:ann", "Use Postgres")
    before = run(g.decisions.get(did))
    note = {
        **{"title": "Use Postgres", "actor_entity": "person:ann", "summary": "Dropped it.", "rationale": "Heard."},
        **{"status": "reversed", "steps": [relation_id(**WORKS)], "outcome_entity": "company:acme"},
    }
    texts = ["Ann dropped Postgres.", "Ann dropped Postgres again."]
    for text in texts:
        result = run(
            g.insert.text(
                text, source_id="chat", event_time="2024-01-01", facts={"decisions": [note]}, replace_source=True
            )
        )
        assert [(w.code, w.message) for w in result.warnings] == [
            (
                "stored_kept",
                f"decision {did} was written by hand, so it keeps its stored steps, summary, rationale, "
                "outcome_entity, status over what source chat states",
            )
        ]
        assert run(g.decisions.get(did)) == before
    same = run(g.insert.text(texts[1], source_id="wiki", facts={"decisions": [hand]}))
    assert same.warnings == []
    assert run(g.sources.get("chat")).decisions == 1
    for source in ("chat", "wiki"):
        assert run(g.sources.retire(source)).warnings == []
        assert run(g.decisions.get(did)) == before
    assert run(g.decisions.update(did, status="reversed")).status == "reversed"

    stated = {"title": "Use Kafka", "status": "active"}
    twice = [stated, {**stated, "summary": "For billing."}]
    first = run(g.insert.facts({"decisions": twice}, source_id="chat"))
    assert (first.warnings, first.decisions[0].summary) == ([], "For billing.")
    for source, status in (("chat", "completed"), ("wiki", "reversed")):
        result = run(g.insert.facts({"decisions": [{**stated, "status": status}]}, source_id=source))
        assert (result.warnings, result.decisions[0].status) == ([], status)


def test_sources_reject_an_unknown_source_and_a_future_time():
    g = fresh_graph("sources-bad")
    run(g.insert.facts({"entities": PEOPLE[:1]}, source_id="crm"))
    assert run(g.sources.get("nope")) is None
    with pytest.raises(NotFoundError, match="Source 'nope' does not exist"):
        run(g.sources.retire("nope"))
    with pytest.raises(ValidationError, match="is in the future"):
        run(g.sources.retire("crm", at=datetime.now(timezone.utc) + timedelta(days=1)))
    with pytest.raises(ValidationError, match="source_id cannot be empty"):
        run(g.sources.get(" "))
    with pytest.raises(ValidationError, match="unknown option"):
        run(g.sources.retire("crm", mode="erase"))
    assert run(g.sources.get("crm")).source_version is not None


FIRST_DRAFT = (
    "Ann works at Acme. Ann advises Globex. Ann founded Initech. Ann left Umbrella in the spring of 2019. "
    "Ann likes Hooli."
)
NEXT_DRAFT = "Ann  works at ACME. So, Ann advises Globex. Ann founded Initech! Ann founded Initech."
QUOTES = {
    "WORKS_AT": "works at",
    "ADVISES": "Ann advises Globex",
    "FOUNDED": "Ann founded Initech",
    "LEFT": "Ann left Umbrella",
    "LIKES": "Ann likes Hooli",
}


def _cited(quote, start, end):
    return Evidence(source_id="memo", source_version="", quote=quote, start_offset=start, end_offset=end)


def _quoting(quotes, source_id="memo"):
    relations = [
        {**WORKS, "type": rtype, "evidence": [{"source_id": source_id, "quote": quote}]}
        for rtype, quote in quotes.items()
    ]
    return {"entities": PEOPLE[:2], "relations": relations}


def test_check_quotes_tells_how_each_quote_drifted_from_the_current_text():
    g = fresh_graph("sources-quotes")
    run(g.insert.text(FIRST_DRAFT, source_id="memo", facts=_quoting(QUOTES)))
    same = run(g.sources.check_quotes("memo", "\ufeff" + FIRST_DRAFT))
    assert (same.source_id, same.intact, same.drifted) == ("memo", 5, [])

    found = run(g.sources.check_quotes("memo", FIRST_DRAFT.replace("works at", "WORKS\nAT", 1)))
    assert (found.intact, found.drifted) == (5, [])

    found = run(g.sources.check_quotes("memo", NEXT_DRAFT))
    at = NEXT_DRAFT.index("Ann advises")
    moved = NEXT_DRAFT.index("works at")
    drift = {d.relation_id: (d.status, d.start_offset, d.end_offset) for d in found.drifted}
    ids = {rtype: relation_id("person:ann", rtype, "company:acme") for rtype in QUOTES}
    assert drift == {
        ids["WORKS_AT"]: ("moved", moved, moved + 8),
        ids["ADVISES"]: ("moved", at, at + 18),
        ids["FOUNDED"]: ("ambiguous", None, None),
        ids["LEFT"]: ("changed", None, None),
        ids["LIKES"]: ("gone", None, None),
    }
    assert {d.evidence.quote for d in found.drifted} == set(QUOTES.values())
    assert run(g.sources.check_quotes("memo", FIRST_DRAFT)).intact == 5

    run(g.relations.end(ids["LIKES"], at=datetime.now(timezone.utc)))
    empty = run(g.sources.check_quotes("memo", ""))
    assert sorted(d.relation_id for d in empty.drifted) == sorted(v for k, v in ids.items() if k != "LIKES")
    assert {d.status for d in empty.drifted} == {"gone"}


def test_check_quotes_reads_only_what_the_source_still_states():
    g = fresh_graph("sources-quotes-live")
    run(g.insert.text(FIRST_DRAFT, source_id="memo", facts=_quoting({"ADVISES": QUOTES["ADVISES"]})))
    again = _quoting({"ADVISES": QUOTES["ADVISES"]})
    run(g.insert.text(NEXT_DRAFT, source_id="memo", facts=again, replace_source=True))
    found = run(g.sources.check_quotes("memo", NEXT_DRAFT))
    assert (found.intact, found.drifted) == (1, [])

    by_hand = _quoting({"KNOWS": "Ann knows Acme", "MET": "Ann"}, "call")
    run(g.insert.facts(by_hand))
    found = run(g.sources.check_quotes("call", "Ann knows Acme. Ann called."))
    assert (found.intact, [d.status for d in found.drifted]) == (1, ["ambiguous"])
    assert [d.status for d in run(g.sources.check_quotes("call", "Bob called.")).drifted] == ["gone", "gone"]

    secret = "password=hunter2x9"
    run(g.insert.text(f"Ann: {secret} ok", source_id="keys", facts=_quoting({"HAS": f"{secret} ok"}, "keys")))
    assert run(g.sources.check_quotes("keys", f"Ann: {secret} ok")).intact == 1
    assert run(g.sources.check_quotes("keys", f"Ann: {secret} ok", redact=False)).intact == 0

    with pytest.raises(NotFoundError, match="Source 'nope' does not exist"):
        run(g.sources.check_quotes("nope", "text"))
    with pytest.raises(ValidationError, match="text must be a string, got number"):
        run(g.sources.check_quotes("memo", 3))


def test_check_quotes_covers_a_relation_until_its_scheduled_end():
    g = fresh_graph("sources-quotes-scheduled")
    run(g.insert.text(FIRST_DRAFT, source_id="memo", facts=_quoting(QUOTES)))
    rid = relation_id("person:ann", "LEFT", "company:acme")
    run(g.relations.end(rid, at=datetime.now(timezone.utc) + timedelta(days=1)))
    assert run(g.relations.get(rid)) is not None
    assert run(g.sources.check_quotes("memo", FIRST_DRAFT)).intact == 5


def test_check_quotes_stops_looking_once_repeats_settle_the_answer(monkeypatch):
    looked = []
    spots = provenance._quote_spots

    def counted(*args):
        for spot in spots(*args):
            looked.append(spot)
            yield spot

    monkeypatch.setattr(provenance, "_quote_spots", counted)
    text = "ab " * 1000
    for start, end, status, most in (
        (None, None, "ambiguous", 2),
        (31, 33, "ambiguous", 12),
        (None, 31, "ambiguous", 11),
        (30, None, None, 11),
        (None, 62, None, 21),
    ):
        looked.clear()
        found = provenance.quote_check("memo", text, [("relation:a", _cited("ab", start, end))])
        assert ([d.status for d in found.drifted] or [None]) == [status]
        assert len(looked) <= most


def test_check_quotes_reads_an_end_offset_of_zero_as_no_place():
    for text in ("", "Bob called."):
        found = provenance.quote_check("memo", text, [("relation:a", _cited("Ann", None, 0))])
        assert [d.status for d in found.drifted] == ["gone"]


def test_sources_erase_removes_what_only_one_source_backs():
    g = fresh_graph("sources-erase")
    liked = {"subject_entity": "person:ann", "key": "company", "value_entity": "company:globex"}
    facts = {"entities": PEOPLE, "relations": [WORKS, ADVISES], "preferences": [liked]}
    first = run(g.insert.text("Ann advises Globex and likes it.", source_id="crm", facts=facts))
    run(g.insert.facts({"entities": PEOPLE[:2], "relations": [WORKS]}, source_id="wiki"))
    works, advises = relation_id(**WORKS), relation_id(**ADVISES)
    liked_id = preference_id("person:ann", "preference", "company", "company:globex")

    assert run(g.search("advises Globex", kinds=["passage"])).hits
    plan = run(g.sources.erase("crm", dry_run=True))
    assert plan.erased == sorted([advises, liked_id, "company:globex"])
    assert (plan.dry_run, plan.source_versions, plan.passages, plan.deleted_entities) == (True, 1, 1, 0)
    assert run(g.relations.get(advises)) is not None

    done = run(g.sources.erase("crm"))
    assert (done.dry_run, done.erased, done.evidence) == (False, plan.erased, plan.evidence)
    assert (done.deleted_entities, done.deleted_relation_versions, done.deleted_preference_versions) == (1, 1, 1)
    assert run(g.sources.get("crm")) is None
    assert [s.source_id for s in run(g.sources.list()).items] == ["wiki"]
    with pytest.raises(NotFoundError, match="does not exist"):
        run(g.relations.versions(advises))
    assert run(g.entities.get("company:globex")) is None
    assert run(g.relations.get(works)).source_count == 1
    assert run(g.entities.get("person:ann")).source_count == 1
    past = run(g.retrieve(entity_ids=["person:ann"], as_of=first.created_at))
    assert [r.id for r in past.subgraph.relations] == [works]
    assert run(g.search("advises Globex", kinds=["passage"])).hits == []
    with pytest.raises(NotFoundError, match="Source 'crm' does not exist"):
        run(g.sources.erase("crm"))
    with pytest.raises(ValidationError, match="dry_run must be a boolean"):
        run(g.sources.erase("wiki", dry_run="yes"))


def test_sources_erase_takes_back_the_values_only_that_source_wrote():
    g = fresh_graph("sources-erase-values")
    secret = "SSN-987-65-4321"
    knows = {"from_entity": "person:ann", "type": "KNOWS", "to_entity": "person:bob"}
    bob = {"type": "Person", "name": "Bob"}
    wiki_ann = {"type": "Person", "name": "Ann", "properties": {"team": "blue", "city": "Paris"}}
    smith = {"type": "Person", "name": "A. Smith"}
    wiki = {"entities": [wiki_ann, bob, smith], "relations": [{**knows, "properties": {"since": "2019"}}]}
    run(g.insert.facts(wiki, source_id="wiki"))
    ann = {
        "type": "Person",
        "name": "Ann",
        "aliases": [f"Annie {secret}"],
        "properties": {"ssn": secret, "team": "red", "city": "Paris", "desk": "4B"},
    }
    alias = {**smith, "properties": {"pin": f"pin {secret}"}}
    note = {"note": secret, "since": "2019"}
    crm = {
        "entities": [ann, bob, alias, PEOPLE[1]],
        "relations": [{**knows, "properties": note}, {**WORKS, "properties": {"note": secret}}],
    }
    run(g.insert.facts(crm, source_id="crm"))
    run(g.entities.merge("person:ann", "person:a-smith"))
    run(g.entities.update("person:ann", properties={"desk": "5C"}))

    run(g.sources.erase("crm"))
    kept = run(g.entities.get("person:ann"))
    assert (kept.aliases, kept.properties) == (["A. Smith"], {"team": "blue", "city": "Paris", "desk": "5C"})
    versions = run(g.relations.versions(relation_id(**knows)))
    assert {v.properties.get("note") for v in versions} == {None}
    assert all(v.properties["since"] == "2019" for v in versions)
    assert run(g.search(secret)).hits == []
    assert secret not in run(g.retrieve(f"Ann {secret}")).context
    assert secret not in run(g.diff("2000-01-01")).model_dump_json()


def test_sources_erase_keeps_an_alias_another_source_spells_with_an_invisible_character():
    g = fresh_graph("sources-erase-alias")
    run(g.entities.create("Acme", "Company"))
    for source, alias in (("plain", "Zeta"), ("hidden", "Ze\u200bta")):
        run(g.insert.facts({"entities": [{"type": "Company", "name": "Acme", "aliases": [alias]}]}, source_id=source))
    run(g.sources.erase("plain"))
    assert run(g.entities.get("company:acme")).aliases == ["Zeta"]
    run(g.sources.erase("hidden"))
    assert run(g.entities.get("company:acme")).aliases == []


OWNS = {"from_entity": "person:ann", "type": "WORKS_ON", "to_entity": "service:billing"}


def _billing(owner=None, role=None):
    return {
        "entities": [
            {"type": "Service", "name": "Billing", "properties": {"owner": owner} if owner else {}},
            {"type": "Person", "name": "Ann"},
        ],
        "relations": [{**OWNS, "properties": {"role": role} if role else {}}],
    }


def _held(g, **when):
    entity = run(g.entities.get("service:billing", **when))
    relation = run(g.relations.list(**when)).items[0]
    return entity.properties.get("owner"), relation.properties.get("role")


def _withdraw(g, how):
    if how == "replace":
        return run(g.insert.text("Ann works on it.", source_id="note", replace_source=True, facts=_billing()))
    return run(g.sources.retire("note") if how == "retire" else g.insert.sync({"note": ""}))


@pytest.mark.parametrize("how", ["replace", "retire", "sync"])
@pytest.mark.parametrize("before", ["nothing", "source", "hand"])
def test_a_withdrawn_source_takes_back_the_values_only_it_stated(how, before):
    g = fresh_graph(f"sources-values-{how}-{before}")
    was = (None, None) if before == "nothing" else ("Bob", "dev")
    run(g.insert.text("Ann works on Billing.", source_id="wiki", facts=_billing(*(was if before == "source" else ()))))
    if before == "hand":
        run(g.entities.update("service:billing", properties={"owner": "Bob"}))
        run(g.relations.update(relation_id(**OWNS), set_properties={"role": "dev"}))
    run(g.insert.text("Ann leads Billing and owns it.", source_id="note", facts=_billing("Ann", "lead")))
    stated = datetime.now(timezone.utc)
    result = _withdraw(g, how)
    assert _held(g) == was
    assert _held(g, as_of=stated) == ("Ann", "lead")
    versions = run(g.relations.versions(relation_id(**OWNS)))
    assert [v.is_current for v in versions].count(True) == 1
    if how == "replace":
        assert _held(g, as_of=result.created_at) == was
        assert result.entities[0].properties.get("owner") == was[0]
        assert result.relations[0].properties.get("role") == was[1]


def test_a_withdrawn_source_leaves_values_others_state_or_wrote_since():
    g = fresh_graph("sources-values-kept")
    run(g.entities.create("Billing", "Service", properties={"owner": "Ann"}))
    run(g.insert.text("Ann leads Billing.", source_id="note", facts=_billing("Ann", "lead")))
    run(g.insert.text("Ann is the lead.", source_id="wiki", facts=_billing(None, "lead")))
    _withdraw(g, "retire")
    assert _held(g) == ("Ann", "lead")
    run(g.insert.text("Cy owns Billing.", source_id="note", replace_source=True, facts=_billing("Cy", "boss")))
    run(g.entities.update("service:billing", properties={"owner": "Dee"}))
    run(g.relations.update(relation_id(**OWNS), set_properties={"role": "chief"}))
    _withdraw(g, "sync")
    assert _held(g) == ("Dee", "chief")
    run(g.insert.text("Eve runs Billing.", source_id="note", facts=_billing("Eve", "head")))
    _withdraw(g, "retire")
    assert _held(g) == ("Dee", "chief")


def test_a_withdrawn_source_does_not_bring_back_what_an_earlier_one_stated():
    g = fresh_graph("sources-values-chain")
    run(g.insert.text("Ann works on Billing.", source_id="wiki", facts=_billing()))
    run(g.insert.text("Bob owns Billing.", source_id="old", facts=_billing("Bob", "dev")))
    run(g.insert.text("Cy owns Billing.", source_id="note", facts=_billing("Cy", "ops")))
    run(g.insert.text("Ann owns it.", source_id="note", replace_source=True, facts=_billing("Ann", "lead")))
    run(g.sources.retire("old"))
    assert _held(g) == ("Ann", "lead")
    _withdraw(g, "retire")
    assert _held(g) == (None, None)


@pytest.mark.parametrize("first", ["wiki", "note", "hand"])
def test_a_withdrawn_source_leaves_the_past_and_the_scheduled_start_of_a_relation(first):
    g = fresh_graph(f"sources-values-scheduled-{first}")
    rid = relation_id(**OWNS)
    for source, year in (("wiki", 2021), *([("note", 2021)] if first == "hand" else [(first, 2021), ("note", 2099)])):
        facts = _billing(None, "lead" if source == "note" else None)
        facts["relations"][0]["event_time"] = f"{year}-01-01"
        run(g.insert.text(f"{source} on Billing in {year}.", source_id=source, facts=facts))
    if first == "hand":
        run(g.relations.update(rid, remove_properties=["role"], event_time="2099-01-01"))
    run(g.sources.retire("note", at="2025-01-01"))
    found = [run(g.relations.get(rid, as_of=at)) for at in ("2024-01-01", "2025-02-01", None, "2099-02-01")]
    held = None if first == "wiki" else "lead"
    assert [r.properties.get("role") for r in found] == [held, None, None, None]
    assert [r.event_time.year for r in found[1:]] == [2025 if held else 2021] * 2 + [2099]


def test_a_value_that_filled_a_placeholder_goes_with_its_source():
    g = fresh_graph("sources-values-placeholder")
    run(g.insert.facts({"entities": [{"type": "Person", "name": "Ann"}], "relations": [OWNS]}, placeholders=True))
    run(g.insert.text("Ann owns Billing.", source_id="note", facts=_billing("Ann")))
    _withdraw(g, "retire")
    assert run(g.entities.get("service:billing")).properties == {}


def test_a_certified_relation_keeps_the_values_of_a_withdrawn_source():
    g = fresh_graph("sources-values-certified")
    run(g.insert.text("Ann works on Billing.", source_id="wiki", facts=_billing()))
    run(g.insert.text("Ann leads Billing.", source_id="note", facts=_billing(None, "lead")))
    rid = relation_id(**OWNS)
    run(g.relations.certify(rid, by="ops"))
    message = f"relation {rid} is certified, so it keeps property values source note no longer states"
    assert [(w.code, w.message) for w in _withdraw(g, "retire").warnings] == [("certified_kept", message)]
    kept = run(g.relations.get(rid))
    assert (kept.properties, kept.certified_by) == ({"role": "lead"}, "ops")


def test_an_incomplete_version_keeps_the_values_of_the_entities_a_dropped_item_names():
    name = "University of Texas MD Anderson Cancer Center"
    llm = extracting_llm([("Person", "Ann"), ("Service", "Billing")], [])
    g = fresh_graph("sources-values-incomplete", llm=llm)
    run(g.insert.text("Ann leads Billing and owns it.", source_id="note", facts=_billing("Ann", "lead")))
    llm.responses = extracting_llm(
        [("Service", "Billing"), ("Organization", name)], [("Billing", "USES", name)]
    ).responses
    run(g.insert.sync({"note": f"Billing uses {name}."}))
    assert _held(g) == ("Ann", "lead")
    llm.responses = extracting_llm([("Service", "Billing")], []).responses
    run(g.insert.sync({"note": "Billing."}))
    assert run(g.entities.get("service:billing")).properties == {}


@pytest.mark.parametrize("mode", ["retire", "replace", "sync"])
def test_withdrawing_a_source_takes_back_the_aliases_only_it_added(mode):
    g = fresh_graph(f"sources-alias-{mode}")
    ann, bob = PEOPLE[0], {"type": "Person", "name": "Bob Stone"}
    run(g.entities.create("Ann", "Person", aliases=["Annie"]))
    named = {"entities": [{**ann, "aliases": ["Bob Stone", "Annie", "Nan"]}]}
    run(g.insert.text("Ann, also Bob Stone, Annie or Nan.", source_id="crm", facts=named))
    run(g.insert.facts({"entities": [{**ann, "aliases": ["nan"]}]}, source_id="wiki"))

    if mode == "retire":
        run(g.sources.retire("crm"))
    elif mode == "sync":
        run(g.insert.sync({"crm": ""}))
    else:
        result = run(g.insert.text("Ann.", source_id="crm", facts={"entities": [ann]}, replace_source=True))
        assert (result.entities[0].aliases, result.entities[0].outcome) == (["Annie", "Nan"], "updated")
    assert run(g.entities.get("person:ann")).aliases == ["Annie", "Nan"]
    run(g.insert.facts({"entities": [bob, PEOPLE[1]], "relations": [{**WORKS, "from_entity": "person:bob-stone"}]}))
    assert [rel.from_entity for rel in run(g.relations.list()).items] == ["person:bob-stone"]

    run(g.sources.retire("wiki"))
    assert run(g.entities.get("person:ann")).aliases == ["Annie"]


@pytest.mark.parametrize("by", ["update", "insert"])
@pytest.mark.parametrize("retired", [False, True])
def test_an_alias_written_by_hand_stays_when_its_sources_are_retired(by, retired):
    g = fresh_graph(f"sources-alias-hand-{by}-{retired}")
    named = {"entities": [{**PEOPLE[0], "aliases": ["Annie"]}]}
    run(g.insert.facts(named, source_id="crm"))
    if retired:
        run(g.sources.retire("crm"))
        assert run(g.entities.get("person:ann")).aliases == []
    run(g.entities.update("person:ann", aliases=["annie"]) if by == "update" else g.insert.facts(named))
    run(g.insert.facts(named, source_id="wiki"))
    for source in ("crm", "wiki"):
        run(g.sources.retire(source))
    assert [a.lower() for a in run(g.entities.get("person:ann")).aliases] == ["annie"]


def test_an_alias_a_merged_entity_had_by_hand_stays_after_the_merge_is_undone():
    g = fresh_graph("sources-alias-merged-hand")
    named = {"entities": [{**PEOPLE[0], "aliases": ["Annie"]}]}
    run(g.insert.facts(named, source_id="crm"))
    run(g.entities.create("Bob", "Person", aliases=["Annie"]))
    merge = run(g.entities.merge("person:ann", "person:bob")).merges[0]
    run(g.sources.retire("crm"))
    assert run(g.entities.get("person:ann")).aliases == ["Annie", "Bob"]
    run(g.entities.unmerge(merge.id))
    assert run(g.entities.get("person:bob")).aliases == ["Annie"]


def test_replaying_a_replaced_text_does_not_bring_back_its_alias():
    g = fresh_graph("sources-alias-replay")
    run(g.entities.create("Ann", "Person"))
    ann, bob = {**PEOPLE[0], "aliases": ["Annie"]}, {"type": "Person", "name": "Bob"}
    for year, person in ((2020, ann), (2021, bob), (2020, ann)):
        args = {"source_id": "crm", "event_time": f"{year}-01-01", "replace_source": True}
        found = run(g.insert.text(f"About {person['name']}.", facts={"entities": [person]}, **args))
    assert found.entities[0].aliases == run(g.entities.get("person:ann")).aliases == []


def test_retiring_a_merged_entitys_source_keeps_the_aliases_it_brought():
    g = fresh_graph("sources-alias-merge")
    run(
        g.insert.facts({"entities": [{"type": "Person", "name": "A Lee", "aliases": ["Annie", "Al"]}]}, source_id="crm")
    )
    run(g.entities.create("Ann", "Person", aliases=["Annie"]))
    run(g.entities.merge("person:ann", "person:a-lee"))
    run(g.sources.retire("crm"))
    assert run(g.entities.get("person:ann")).aliases == ["Annie", "Al", "A Lee"]


@pytest.mark.parametrize("again", [False, True])
def test_retiring_a_source_keeps_an_alias_that_names_a_merged_entity(again):
    g = fresh_graph("sources-alias-absorbed")
    run(g.entities.create("Ann", "Person"))
    run(g.entities.create("Bob Stone", "Person", aliases=["Bobby"]))
    bob = {"type": "Person", "name": "Bob Stone"}
    named = {"entities": [{**PEOPLE[0], "aliases": ["Bob Stone", "Bobby", "Nan"]}, bob]}
    run(g.insert.text("Ann, also Bob Stone.", source_id="crm", facts=named))
    run(g.entities.merge("person:ann", "person:bob-stone"))
    kept, names = "person:ann", ["Bob Stone", "Bobby"]
    if again:
        run(g.entities.create("Carol", "Person"))
        run(g.entities.merge("person:carol", "person:ann"))
        kept, names = "person:carol", ["Ann", "Bob Stone", "Bobby", "Nan"]
    run(g.sources.retire("crm"))
    assert sorted(run(g.entities.get(kept)).aliases) == names
    later = run(g.insert.facts({"entities": [bob]}))
    assert later.entities[0].id == kept


def test_a_retry_of_an_insert_cut_off_before_its_evidence_still_marks_its_aliases(monkeypatch):
    g = fresh_graph("sources-alias-retry")
    run(g.entities.create("Ann", "Person"))
    named = {"entities": [{**PEOPLE[0], "aliases": ["Annie"]}]}
    monkeypatch.setattr(_ops, "_write_evidence", _raise_once(_ops._write_evidence))
    with pytest.raises(RuntimeError):
        run(g.insert.facts(named, source_id="crm"))
    run(g.insert.facts(named, source_id="crm"))
    assert run(g.entities.get("person:ann")).aliases == ["Annie"]
    run(g.sources.retire("crm"))
    assert run(g.entities.get("person:ann")).aliases == []


def _raise_once(real):
    failed = []

    async def call(*args):
        if not failed and args[2]:
            failed.append(True)
            raise RuntimeError("cut off")
        return await real(*args)

    return call


@pytest.mark.parametrize("resolved", [False, True])
@pytest.mark.parametrize("first", ["retire", "unmerge"])
def test_an_undone_merge_gives_back_only_the_aliases_a_current_source_states(first, resolved):
    g = fresh_graph(f"sources-alias-undone-{first}-{resolved}", resolver="default" if resolved else "exact")
    bob = {"type": "Person", "name": "Bob"}
    run(g.entities.create("Robert", "Person", aliases=["Al", "Bob"]))
    for source, names in (("wiki", ["Lee"]), ("crm", ["Al", "Lee"])):
        found = run(g.insert.facts({"entities": [{**bob, "aliases": names}]}, source_id=source))
    merge = (found if resolved else run(g.entities.merge("person:robert", "person:bob"))).merges[0]
    steps = [lambda: run(g.sources.retire("crm")), lambda: run(g.entities.unmerge(merge.id))]
    for step in steps if first == "retire" else reversed(steps):
        step()
    assert run(g.entities.get("person:bob")).aliases == ["Lee"]
    assert run(g.entities.get("person:robert")).aliases == ["Al", "Bob"]
    run(g.sources.retire("wiki"))
    assert run(g.entities.get("person:bob")).aliases == []


def test_a_retry_of_an_unmerge_cut_off_before_its_end_drops_the_withdrawn_alias(monkeypatch):
    g = fresh_graph("sources-alias-unmerge-retry", resolver="exact")
    run(g.entities.create("Ann", "Person"))
    run(g.insert.facts({"entities": [{"type": "Person", "name": "Bob", "aliases": ["Al"]}]}, source_id="crm"))
    merge = run(g.entities.merge("person:ann", "person:bob")).merges[0]
    run(g.sources.retire("crm"))
    monkeypatch.setattr(resolution, "_write_merges", _raise_once(resolution._write_merges))
    with pytest.raises(RuntimeError):
        run(g.entities.unmerge(merge.id))
    run(g.entities.unmerge(merge.id))
    assert run(g.entities.get("person:ann")).aliases == run(g.entities.get("person:bob")).aliases == []


def test_erasing_a_source_leaves_no_trace_of_the_aliases_it_gave():
    g = fresh_graph("sources-alias-erased")
    run(g.entities.create("Ann", "Person"))
    for source, names in (("crm", ["Zelda", "Nan"]), ("wiki", ["Nan"])):
        run(g.insert.facts({"entities": [{**PEOPLE[0], "aliases": names}]}, source_id=source))
    run(g.sources.erase("crm"))
    node = run(g.store.get_node(g.namespace, "Entity", "person:ann"))
    assert node["aliases"] == ["Nan"] and "zelda" not in str(node).lower()
    run(g.sources.retire("wiki"))
    assert run(g.entities.get("person:ann")).aliases == []


def test_sources_erase_keeps_a_created_entity_and_drops_the_merges_that_moved_the_source():
    g = fresh_graph("sources-erase-created")
    run(g.entities.create("Ann", "Person"))
    run(g.entities.create("Bob", "Person"))
    robert = {"type": "Person", "name": "Robert"}
    run(g.insert.facts({"entities": PEOPLE[:2], "relations": [WORKS]}, source_id="crm"))
    run(g.insert.facts({"entities": [robert]}, source_id="crm"))
    merge = run(g.entities.merge("person:bob", "person:robert")).warnings[0].merge_id

    done = run(g.sources.erase("crm"))
    assert done.erased == sorted([relation_id(**WORKS), "company:acme"])
    assert [run(g.entities.get(eid)).source_count for eid in ("person:ann", "person:bob")] == [0, 0]
    assert run(g.entities.get("company:acme")) is None
    assert run(g.entities.merges("person:bob")).items == []
    with pytest.raises(NotFoundError, match="does not exist"):
        run(g.entities.unmerge(merge))
    assert run(g.entities.get("person:robert")) is None


def test_sources_erase_restores_what_the_source_superseded_from_its_own_start():
    g = fresh_graph("sources-erase-superseder", schema=WORKS_AT_SPEC, contradiction="supersede")
    acme = relation_id(**WORKS)
    globex = {**WORKS, "to_entity": "company:globex"}
    run(g.insert.facts({"entities": PEOPLE[:2], "relations": [WORKS]}, source_id="hr", event_time="2020-01-01"))
    run(g.insert.facts({"entities": PEOPLE[::2], "relations": [globex]}, source_id="bad", event_time="2022-01-01"))

    done = run(g.sources.erase("bad"))
    assert (done.erased, done.restored_relations) == (sorted([relation_id(**globex), "company:globex"]), 1)
    current = run(g.relations.get(acme))
    assert (current.is_current, current.event_time.date().isoformat()) == (True, "2020-01-01")
    seen = run(g.retrieve(entity_ids=["person:ann"], as_of="2023-06-01")).subgraph.relations
    assert [r.id for r in seen] == [acme]


class _Judge:
    async def generate(self, *, system, user, output):
        return output(retired=[1])


def test_source_retirement_restores_a_judged_fact_until_its_scheduled_successor():
    schema = Schema.model_validate(
        {
            "entities": [{"name": "Person"}, {"name": "Company"}],
            "relations": [{"type": "WORKS_AT", "from": {"types": ["Person"], "max_count": 1}}, {"type": "LEFT"}],
        }
    )
    g = fresh_graph("sources-judged-bounded", schema=schema, contradiction="llm", llm=_Judge(), extraction="regex")
    people = [*PEOPLE, {"type": "Company", "name": "Initech"}]
    first = run(
        g.insert.facts({"entities": people, "relations": [WORKS]}, source_id="wiki", event_time="2020-01-01")
    ).relations[0]
    invalidator = run(
        g.insert.text(
            "Ann left Acme.", source_id="crm", facts={"relations": [{**WORKS, "type": "LEFT"}]}, event_time="2022-01-01"
        )
    ).relations[0]
    assert run(g.relations.versions(first.id))[0].invalidated_by == invalidator.id
    later = run(g.relations.create("person:ann", "WORKS_AT", "company:initech", event_time="2099-01-01"))
    at = datetime(2024, 1, 1, tzinfo=timezone.utc)

    def related(as_of, **when):
        return sorted(r.id for r in run(g.retrieve(entity_ids=["person:ann"], as_of=as_of, **when)).subgraph.relations)

    assert related("2023-01-01") == [invalidator.id]
    assert run(g.sources.retire("crm", at=at)).source_diff.retired == [invalidator.id]
    assert related("2021-01-01") == [first.id]
    assert related("2023-01-01") == [invalidator.id]
    assert related("2024-01-01") == [first.id]
    assert related("2098-12-31") == [first.id]
    assert related("2099-01-01") == [later.id]
    assert related("2025-01-01", known_at=later.created_at) == [invalidator.id]
    restored, original = run(g.relations.versions(first.id))
    assert (restored.event_time, restored.invalidated_at, restored.invalidated_by) == (at, later.event_time, later.id)
    assert (original.event_time, original.invalidated_at, original.invalidated_by) == (
        first.event_time,
        invalidator.event_time,
        invalidator.id,
    )


@pytest.mark.parametrize("how", ["retire", "erase", "replace", "sync"])
@pytest.mark.parametrize("order", [("one", "two"), ("two", "one")])
def test_withdrawing_a_source_brings_back_what_the_judge_retired_for_it(how, order):
    g = fresh_graph("sources-judged", contradiction="llm", llm=_Judge(), extraction="regex")
    globex, initech = ({**WORKS, "to_entity": f"company:{name}"} for name in ("globex", "initech"))
    people = [*PEOPLE, {"type": "Company", "name": "Initech"}]
    run(g.insert.facts({"entities": people, "relations": [WORKS]}, event_time="2020-01-01"))
    for source, rel, year in (("one", globex, 2022), ("two", initech, 2023)):
        facts = {"entities": people, "relations": [rel]}
        run(g.insert.text(f"note {source}", source_id=source, facts=facts, event_time=f"{year}-01-01"))
    assert [r.to_entity for r in run(g.relations.list()).items] == ["company:initech"]

    def withdraw(source):
        if how == "replace":
            return run(g.insert.text("nothing", source_id=source, replace_source=True, facts={}))
        return run(g.insert.sync({source: ""}) if how == "sync" else getattr(g.sources, how)(source))

    withdraw(order[0])
    left = "initech" if order[0] == "one" else "globex"
    assert [r.to_entity for r in run(g.relations.list()).items] == [f"company:{left}"]
    done = withdraw(order[1])
    [back] = run(g.relations.list()).items
    assert (back.id, back.revision, back.invalidated_by) == (relation_id(**WORKS), 2, None)
    if how == "erase":
        assert (back.event_time.year, done.restored_relations) == (2020, 1)
    else:
        rival = relation_id(**(initech if order[1] == "two" else globex))
        assert back.event_time == run(g.relations.versions(rival))[0].invalidated_at


def test_withdrawing_a_source_brings_back_only_what_is_still_stated():
    g = fresh_graph("sources-judged-own", contradiction="llm", llm=_Judge(), extraction="regex")
    globex, initech = ({**WORKS, "to_entity": f"company:{name}"} for name in ("globex", "initech"))
    people = [*PEOPLE, {"type": "Company", "name": "Initech"}]
    run(g.insert.facts({"entities": people, "relations": [WORKS]}))
    for text, rel in (("old", globex), ("new", initech)):
        run(g.insert.text(text, source_id="crm", facts={"entities": people, "relations": [rel]}))
    run(g.sources.retire("crm"))
    assert [r.to_entity for r in run(g.relations.list()).items] == ["company:acme"]


@pytest.mark.parametrize("order", [("one", "two"), ("two", "one")])
def test_withdrawing_what_max_count_and_the_judge_retired_brings_back_the_first_fact(order):
    schema = Schema.model_validate(
        {
            "entities": [{"name": "Person"}, {"name": "Company"}],
            "relations": [{"type": "WORKS_AT", "from": {"types": ["Person"], "max_count": 1}}, {"type": "LEFT"}],
        }
    )
    g = fresh_graph("sources-judged-cap", contradiction="llm", llm=_Judge(), extraction="regex", schema=schema)
    globex = {**WORKS, "to_entity": "company:globex"}
    run(g.insert.facts({"entities": PEOPLE, "relations": [WORKS]}, event_time="2020-01-01"))
    for source, rel, year in (("one", globex, 2021), ("two", {**globex, "type": "LEFT"}, 2022)):
        facts = {"entities": PEOPLE, "relations": [rel]}
        run(g.insert.text(f"note {source}", source_id=source, facts=facts, event_time=f"{year}-01-01"))
    assert [r.type for r in run(g.relations.list()).items] == ["LEFT"]
    for source in order:
        run(g.sources.retire(source))
    assert [r.to_entity for r in run(g.relations.list()).items] == ["company:acme"]


def test_sources_erase_keeps_a_preference_context_and_previews_the_decisions_it_takes():
    g = fresh_graph("sources-erase-held")
    run(g.insert.facts({"entities": PEOPLE, "relations": [ADVISES]}, source_id="crm"))
    liked = {"subject_entity": "person:ann", "key": "company", "value_entity": "company:acme"}
    picked = {"title": "Pick adviser", "steps": [relation_id(**ADVISES)]}
    run(g.insert.facts({"preferences": [{**liked, "about_entity": "company:globex"}]}, source_id="wiki"))
    run(g.insert.facts({"decisions": [picked]}, source_id="wiki"))
    picked_id = decision_id(None, "Pick adviser")

    plan = run(g.sources.erase("crm", dry_run=True))
    assert plan.erased == sorted([relation_id(**ADVISES), picked_id])
    done = run(g.sources.erase("crm"))
    assert (done.erased, done.deleted_decisions, done.deleted_entities) == (plan.erased, 1, 0)
    assert run(g.entities.get("company:globex")) is not None
    [pref] = run(g.preferences.list()).items
    assert pref.about_entity == "company:globex"


def test_a_retire_that_fails_partway_finishes_on_retry(monkeypatch):
    g = fresh_graph("sources-retry")
    run(g.insert.facts({"entities": PEOPLE, "relations": [WORKS, ADVISES]}, source_id="crm"))
    run(g.insert.facts({"entities": PEOPLE[:2], "relations": [WORKS]}, source_id="wiki"))

    async def crash(*args, **kwargs):
        raise RuntimeError("crash")

    with monkeypatch.context() as patch:
        patch.setattr(_ops, "_write_source_counts", crash)
        with pytest.raises(RuntimeError, match="crash"):
            run(g.sources.retire("crm"))
    run(g.sources.retire("crm"))
    assert run(g.relations.get(relation_id(**WORKS))).source_count == 1
    assert run(g.entities.get("person:ann")).source_count == 1
    assert run(g.relations.get(relation_id(**ADVISES))) is None
    assert run(g.sources.get("crm")).source_version is None


def _replace_without_repeating_retirement(g, globex):
    initech = {"type": "Company", "name": "Initech"}
    initech_rel = {"from_entity": "person:ann", "type": "ADVISES", "to_entity": "company:initech"}
    initech_id = relation_id(**initech_rel)

    first = run(
        g.insert.text(
            "Ann works at Globex and advises Initech.",
            source_id="doc2",
            replace_source=True,
            event_time="2024-01-01",
            facts={"entities": [PEOPLE[0], PEOPLE[2], initech], "relations": [globex, initech_rel]},
        )
    )
    second = run(
        g.insert.text(
            "Ann works at Globex and advises Initech.",
            source_id="doc2",
            replace_source=True,
            event_time="2024-06-01",
            facts={"entities": [PEOPLE[0], PEOPLE[2]], "relations": [globex]},
        )
    )
    assert second.source_diff.retired == [initech_id]
    versions_after_second = run(g.relations.versions(initech_id))
    assert len(versions_after_second) == 1
    retired_at = versions_after_second[0].invalidated_at
    assert retired_at is not None
    assert versions_after_second[0].invalidated_by == first.source_version

    third = run(
        g.insert.text(
            "Ann works at Globex.",
            source_id="doc2",
            replace_source=True,
            event_time="2024-09-01",
            facts={"entities": [PEOPLE[0], PEOPLE[2]], "relations": [globex]},
        )
    )
    assert third.source_diff.retired == []
    assert [w for w in third.warnings if w.code == "fact_retired_by_source"] == []
    versions_after_third = run(g.relations.versions(initech_id))
    assert len(versions_after_third) == 1
    assert versions_after_third[0].invalidated_at == retired_at
    assert versions_after_third[0].invalidated_by == first.source_version


def test_same_text_replace_does_not_re_report_retirement_with_no_supported_rival():
    schema = {
        **WORKS_AT_SPEC,
        "relations": [*WORKS_AT_SPEC["relations"], {"type": "ADVISES", "from": {"types": ["Person"], "max_count": 1}}],
    }
    g = fresh_graph("sources-restated-unsupported", schema=schema, contradiction="supersede")
    oldco = {"type": "Company", "name": "Oldco"}
    initech = {"type": "Company", "name": "Initech"}
    old_rel = {**ADVISES, "to_entity": "company:oldco"}
    new_rel = {**ADVISES, "to_entity": "company:initech"}
    old_id, new_id = relation_id(**old_rel), relation_id(**new_rel)
    globex = {**WORKS, "to_entity": "company:globex"}
    text = "Ann works at Globex and advises Initech."
    run(
        g.insert.text(
            "Ann advises Oldco.",
            source_id="doc0",
            event_time="2010-01-01",
            facts={"entities": [PEOPLE[0], oldco], "relations": [old_rel]},
        )
    )
    run(
        g.insert.text(
            text,
            source_id="doc2",
            replace_source=True,
            event_time="2024-01-01",
            facts={"entities": [PEOPLE[0], PEOPLE[2], initech], "relations": [globex, new_rel]},
        )
    )
    assert run(g.relations.versions(old_id))[0].invalidated_by == new_id
    run(g.sources.retire("doc0"))

    def record():
        return run(
            g.insert.text(
                text,
                source_id="doc2",
                replace_source=True,
                facts={"entities": [PEOPLE[0], PEOPLE[2]], "relations": [globex]},
            )
        )

    assert record().source_diff.retired == [new_id]
    retried = record()
    assert retried.source_diff.retired == []
    assert not any(w.code == "fact_retired_by_source" for w in retried.warnings)
    assert run(g.relations.get(old_id)) is None
    assert run(g.relations.get(new_id)) is None


@pytest.mark.parametrize("mode", ["retire", "replace", "restated"])
def test_a_retire_or_replace_cut_off_before_restore_finishes_on_retry(monkeypatch, mode):
    schema = {**WORKS_AT_SPEC, "relations": [*WORKS_AT_SPEC["relations"], {"type": "ADVISES"}]}
    g = fresh_graph(f"sources-restore-{mode}", schema=schema, contradiction="supersede")
    acme = {"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:acme"}
    globex = {"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:globex"}
    run(
        g.insert.text(
            "Ann works at Acme.",
            source_id="doc1",
            event_time="2020-01-01",
            facts={"entities": PEOPLE[:2], "relations": [acme]},
        )
    )
    if mode == "restated":
        _replace_without_repeating_retirement(g, globex)
    else:
        run(
            g.insert.text(
                "Ann works at Globex.",
                source_id="doc2",
                event_time="2024-01-01",
                facts={"entities": [PEOPLE[0], PEOPLE[2]], "relations": [globex]},
            )
        )
    text = "Ann works at Globex." if mode == "restated" else "Ann moved on."

    def replace():
        return run(
            g.insert.text(text, source_id="doc2", replace_source=True, facts={"entities": PEOPLE[:1], "relations": []})
        )

    acme_id = relation_id(**acme)
    original = g.store.create_edges

    async def flaky(ns, from_label, to_label, rows):
        if any(row[3].get("id") == acme_id for row in rows):
            raise ConnectionError("store disconnected")
        return await original(ns, from_label, to_label, rows)

    if AUTO_COMMIT:
        with monkeypatch.context() as patch:
            patch.setattr(g.store, "create_edges", flaky)
            with pytest.raises(ConnectionError, match="store disconnected"):
                if mode == "retire":
                    run(g.sources.retire("doc2"))
                else:
                    replace()
    result = run(g.sources.retire("doc2")) if mode == "retire" else replace()
    assert result.source_diff.retired == [relation_id(**globex)]
    if mode == "restated":
        assert replace().source_diff.retired == []
    assert [r.to_entity for r in run(g.relations.list()).items] == ["company:acme"]
    assert run(g.relations.get(relation_id(**globex))) is None
    assert (run(g.sources.get("doc2")).source_version is not None) is (mode != "retire")


@pytest.mark.skipif(not AUTO_COMMIT, reason="auto-commit stores keep earlier writes when restore fails")
def test_a_preference_retire_cut_off_before_restore_keeps_retirement_time(monkeypatch):
    g = fresh_graph("sources-pref-restore")
    liked = {"subject_entity": "person:ann", "key": "company", "value_entity": "company:acme", "stance": "preference"}
    avoided = {**liked, "stance": "disinterest"}
    run(
        g.insert.text(
            "Ann prefers Acme.",
            source_id="doc1",
            event_time="2020-01-01",
            facts={"entities": PEOPLE[:2], "preferences": [liked]},
        )
    )
    run(
        g.insert.text(
            "Ann avoids Acme.",
            source_id="doc2",
            event_time="2024-01-01",
            facts={"entities": PEOPLE[:2], "preferences": [avoided]},
        )
    )
    liked_id = preference_id("person:ann", "preference", "company", "company:acme")
    t1 = datetime.now(timezone.utc).replace(microsecond=0) - timedelta(hours=2)
    t2 = t1 + timedelta(hours=1)
    between = t1 + timedelta(minutes=30)
    original = g.store.create_edges

    async def flaky(ns, from_label, to_label, rows):
        if any(row[3].get("id") == liked_id for row in rows):
            raise ConnectionError("store disconnected")
        return await original(ns, from_label, to_label, rows)

    with monkeypatch.context() as patch:
        patch.setattr(g.store, "create_edges", flaky)
        patch.setattr(sources_mod, "now", lambda: t1)
        with pytest.raises(ConnectionError, match="store disconnected"):
            run(g.sources.retire("doc2"))

    with monkeypatch.context() as patch:
        patch.setattr(sources_mod, "now", lambda: t2)
        run(g.sources.retire("doc2"))

    restored = run(g.preferences.get(liked_id))
    assert restored is not None
    assert restored.event_time == t1
    assert "prefers Acme" in run(g.retrieve("Ann", as_of=between)).context


def _forget(g, source: str, way: str):
    if way == "erase":
        plan = run(g.sources.erase(source, dry_run=True))
        done = run(g.sources.erase(source))
        assert plan.erased == done.erased
        return done
    if way == "edit":
        facts = {"entities": PEOPLE[:1]}
        return run(g.insert.text(f"{source} says nothing.", source_id=source, facts=facts, replace_source=True))
    return run(g.sources.retire(source)) if way == "retire" else run(g.insert.sync({source: ""}))


def _stored(g) -> tuple[int, int, int]:
    current, stored = (len(run(g.relations.list(include_invalidated=every)).items) for every in (False, True))
    return current, stored, len(run(g.entities.list()).items)


def _state(g, source: str | None, properties: dict | None = None):
    facts = {"entities": PEOPLE[:2], "relations": [{**WORKS, "properties": properties or {}}]}
    if source is None:
        return run(g.insert.facts(facts))
    return run(g.insert.text(f"{source}: Ann works at Acme.", source_id=source, facts=facts))


@pytest.mark.parametrize("way", ["erase", "retire", "edit", "sync"])
@pytest.mark.parametrize("order", [(None, "crm"), ("crm", None)])
def test_a_relation_written_by_hand_outlives_a_source_that_states_it(way, order):
    g = fresh_graph("sources-hand")
    for source in order:
        _state(g, source)
    works = relation_id(**WORKS)
    assert [e.source_id for e in run(g.relations.evidence(works)).items] == ["crm"]
    assert run(g.relations.get(works)).source_count == 1
    warnings = [w.code for w in _forget(g, "crm", way).warnings]
    assert (_stored(g), warnings) == ((1, 1, 2), [])
    kept = run(g.relations.get(works))
    assert (kept.source_count, kept.revision) == (0, 1)
    assert "[unsourced]" in run(g.retrieve(entity_ids=["person:ann"])).context

    sourced = fresh_graph("sources-only")
    for source in ("crm", "wiki"):
        _state(sourced, source)
    _forget(sourced, "crm", way)
    assert _stored(sourced) == (1, 1, 2)
    _forget(sourced, "wiki", way)
    assert _stored(sourced) == ((0, 0, 0) if way == "erase" else (0, 1, 2))


def test_a_relation_written_by_hand_after_its_source_went_counts_no_source():
    g = fresh_graph("sources-hand-again")
    _state(g, "crm")
    run(g.sources.retire("crm"))
    _state(g, None)
    assert run(g.relations.get(relation_id(**WORKS))).source_count == 0
    run(g.sources.erase("crm"))
    assert _stored(g) == (1, 1, 2)


def test_erase_keeps_the_values_written_by_hand():
    g = fresh_graph("sources-hand-values")
    works = relation_id(**WORKS)
    _state(g, None, {"role": "engineer", "level": 1})
    _state(g, "crm", {"role": "manager", "level": 1, "desk": "4"})
    run(g.relations.update(works, set_properties={"team": "core"}))
    _state(g, "wiki", {"team": "core"})
    run(g.entities.update("person:ann", properties={"email": "ann@acme.example"}))
    ann = {**PEOPLE[0], "aliases": ["Annie"], "properties": {"email": "ann@acme.example", "city": "Oslo"}}
    run(g.insert.text("Annie lives in Oslo.", source_id="hr", facts={"entities": [ann]}))
    for source in ("crm", "wiki", "hr"):
        run(g.sources.erase(source))
    assert run(g.relations.get(works)).properties == {"role": "engineer", "level": 1, "team": "core"}
    kept = run(g.entities.get("person:ann"))
    assert (kept.properties, kept.aliases, kept.source_count) == ({"email": "ann@acme.example"}, [], 0)


def test_a_relation_ended_by_hand_does_not_come_back_when_a_source_that_restated_it_goes():
    g = fresh_graph("sources-hand-ended")
    _state(g, None)
    _state(g, "crm")
    run(g.relations.end(relation_id(**WORKS)))
    _state(g, "wiki")
    assert _stored(g) == (1, 1, 2)
    run(g.sources.erase("wiki"))
    run(g.sources.erase("crm"))
    assert _stored(g) == (0, 1, 2)


def test_a_preference_and_decision_written_by_hand_outlive_an_erased_source():
    g = fresh_graph("sources-hand-memory")
    liked = {"subject_entity": "person:ann", "key": "company", "value_entity": "company:acme"}
    facts = {"entities": PEOPLE[:2], "preferences": [liked], "decisions": [{"title": "Join Acme"}]}

    def kept():
        return len(run(g.preferences.list()).items), [d.status for d in run(g.decisions.list()).items]

    run(g.insert.facts(facts))
    for source in ("crm", "wiki"):
        run(g.insert.text(f"{source}: Ann likes Acme.", source_id=source, facts=facts))
    for source in ("crm", "wiki"):
        run(g.sources.erase(source))
    assert kept() == (1, ["completed"])
    g = fresh_graph("sources-only-memory")
    for source in ("crm", "wiki", "hr"):
        run(g.insert.text(f"{source}: Ann likes Acme.", source_id=source, facts=facts))
    for source in ("crm", "wiki"):
        run(g.sources.erase(source))
        assert kept() == (1, ["completed"])
    run(g.sources.erase("hr"))
    assert kept() == (0, [])


@pytest.mark.parametrize("way", ["erase", "retire", "edit", "sync"])
def test_a_preference_and_decision_written_by_hand_after_a_source_outlive_it(way):
    g = fresh_graph("sources-memory-hand")
    liked = {"subject_entity": "person:ann", "key": "company", "value_entity": "company:acme"}
    facts = {"entities": PEOPLE[:2], "preferences": [liked], "decisions": [{"title": "Join Acme"}]}
    run(g.insert.text("crm: Ann likes Acme.", source_id="crm", facts=facts))
    run(g.insert.facts(facts))
    assert _forget(g, "crm", way).warnings == []
    assert len(run(g.preferences.list()).items) == 1
    assert [d.status for d in run(g.decisions.list()).items] == ["completed"]


def test_a_preference_created_again_by_hand_outlives_the_source_that_first_stated_it():
    g = fresh_graph("sources-memory-created")
    liked = {"subject_entity": "person:ann", "key": "company", "value_entity": "company:acme"}
    run(g.insert.facts({"entities": PEOPLE[:2], "preferences": [liked]}, source_id="crm"))
    run(g.preferences.create(**liked, stance="disinterest"))
    run(g.preferences.create(**liked))
    run(g.sources.erase("crm"))
    assert [p.stance for p in run(g.preferences.list()).items] == ["preference"]


def test_an_erase_tells_who_rewrote_a_preference_after_a_source_retired_it():
    liked = {"subject_entity": "person:ann", "key": "company", "value_entity": "company:acme"}
    facts = {"entities": PEOPLE[:2], "preferences": [liked]}
    for writer, kept in ((None, 1), ("wiki", 0)):
        g = fresh_graph("sources-rewritten-memory")
        run(g.insert.facts(facts, source_id="crm"))
        run(g.sources.retire("crm"))
        for source in (writer, "hr", "ops"):
            run(g.insert.facts(facts, source_id=source))
        for source in filter(None, ("crm", writer, "hr", "ops")):
            run(g.sources.erase(source))
        assert len(run(g.preferences.list()).items) == kept


def test_a_preference_a_retired_source_states_again_goes_with_that_source():
    g = fresh_graph("sources-revived-memory")
    liked = {"subject_entity": "person:ann", "key": "company", "value_entity": "company:acme"}
    facts = {"entities": PEOPLE[:2], "preferences": [liked]}
    for source in ("crm", "wiki"):
        run(g.insert.text("Ann likes Acme.", source_id=source, facts=facts))
    run(g.sources.erase("crm"))
    run(g.sources.retire("wiki"))
    run(g.insert.text("Ann likes Acme.", source_id="wiki", facts=facts, replace_source=True))
    assert len(run(g.preferences.list()).items) == 1
    run(g.sources.retire("wiki"))
    assert run(g.preferences.list()).items == []
    erased = run(g.sources.erase("wiki")).erased
    assert len([i for i in erased if i.startswith("preference:")]) == 1


def test_a_preference_rewritten_by_hand_outlives_the_erase_of_the_sources_it_had():
    g = fresh_graph("sources-rewritten-by-hand")
    liked = {"subject_entity": "person:ann", "key": "company", "value_entity": "company:acme"}
    facts = {"entities": PEOPLE[:2], "preferences": [liked]}
    for source in ("crm", "wiki"):
        run(g.insert.facts(facts, source_id=source))
    run(g.sources.retire("wiki"))
    run(g.sources.erase("crm"))
    assert run(g.preferences.list()).items == []
    run(g.insert.facts(facts))
    run(g.sources.erase("wiki"))
    assert len(run(g.preferences.list()).items) == 1


@pytest.mark.parametrize("hand", ["api", "gateway"])
def test_a_merge_and_its_unmerge_keep_apart_what_a_hand_and_a_source_wrote(hand):
    g = fresh_graph("sources-hand-merge")
    sourced = "gateway" if hand == "api" else "api"

    def uses(name):
        entities = [{"type": "Service", "name": name}, {"type": "Database", "name": "Postgres"}]
        relation = {"from_entity": f"service:{name}", "type": "USES", "to_entity": "database:postgres"}
        return {"entities": entities, "relations": [relation]}

    run(g.insert.facts(uses(hand)))
    run(g.insert.text(f"The {sourced} uses Postgres.", source_id="crm", facts=uses(sourced)))
    [merge] = run(g.entities.merge("service:api", "service:gateway")).merges
    assert [r.source_count for r in run(g.relations.list()).items] == [1]
    run(g.entities.unmerge(merge.id))
    counts = {r.from_entity: r.source_count for r in run(g.relations.list()).items}
    assert counts == {f"service:{hand}": 0, f"service:{sourced}": 1}
    run(g.entities.merge("service:api", "service:gateway"))
    run(g.sources.erase("crm"))
    assert [r.from_entity for r in run(g.relations.list()).items] == ["service:api"]


def test_merge_records_leave_out_the_record_of_a_hand_write_and_unmerge_restores_it():
    g = fresh_graph("sources-hand-loop")
    entities = [{"type": "Service", "name": "api"}, {"type": "Service", "name": "gateway"}]
    calls = {"from_entity": "service:api", "type": "CALLS", "to_entity": "service:gateway"}
    facts = {"entities": entities, "relations": [calls]}
    run(g.insert.facts(facts))
    run(g.insert.text("The api calls the gateway.", source_id="n", facts=facts))
    merged = run(g.entities.merge("service:api", "service:gateway")).merges
    listed = run(g.entities.merges("service:api")).items
    diffed = run(g.diff("2000-01-01")).entities_merged
    assert [len(merged), len(listed), len(diffed)] == [1, 1, 1]
    undone = run(g.entities.unmerge(merged[0].id)).merge
    for record in (*merged, *listed, *diffed, undone):
        [loop] = [rw for rw in record.rewrites if rw.dropped]
        assert [e.source_id for e in loop.evidence] == ["n"]
    run(g.sources.erase("n"))
    assert [(r.from_entity, r.source_count) for r in run(g.relations.list()).items] == [("service:api", 0)]


def test_a_snapshot_keeps_the_record_of_a_hand_write_and_exported_facts_leave_it_out():
    g = fresh_graph("sources-hand-snapshot")
    _state(g, "crm")
    _state(g, None)
    [works] = run(g.export_facts()).relations
    assert [e.source_id for e in works.evidence] == ["crm"]
    copy = fresh_graph("sources-hand-copy")
    run(copy.import_snapshot(run(g.export_snapshot())))
    run(copy.sources.erase("crm"))
    assert _stored(copy) == (1, 1, 2)


@pytest.mark.skipif(not AUTO_COMMIT, reason="the store rolls a cut-off insert back")
@pytest.mark.parametrize("hand", [True, False])
def test_an_insert_cut_off_before_its_evidence_does_not_change_who_wrote_the_fact(hand, monkeypatch):
    g = fresh_graph("sources-hand-cut")
    if hand:
        _state(g, None)
    upsert = g.store.upsert_nodes

    async def cut(ns, label, rows, **kwargs):
        if label == _ops.L_EVIDENCE and any(not _ops.is_hand(row) for _, row in rows):
            raise RuntimeError("connection lost")
        return await upsert(ns, label, rows, **kwargs)

    with monkeypatch.context() as m:
        m.setattr(g.store, "upsert_nodes", cut)
        with pytest.raises(RuntimeError, match="connection lost"):
            _state(g, "crm")
    _state(g, "crm")
    run(g.sources.erase("crm"))
    assert _stored(g) == ((1, 1, 2) if hand else (0, 0, 0))


@pytest.mark.parametrize("ids", [("relation:a", "relation:b"), ("relation:b", "relation:a")])
def test_deduplicated_relations_keep_apart_the_values_a_hand_and_a_source_gave(ids):
    g = fresh_graph("sources-dedupe")
    for rid, source, own in zip(ids, (None, "crm"), ("team", "desk"), strict=True):
        relation = {**WORKS, "id": rid, "properties": {"level": 1, own: "x"}}
        run(g.insert.facts({"entities": PEOPLE[:2], "relations": [relation]}, source_id=source))
    run(g.maintenance.dedupe_relations(dry_run=False))
    run(g.sources.erase("crm"))
    assert [r.properties for r in run(g.relations.list()).items] == [{"level": 1, "team": "x"}]


@pytest.mark.parametrize("how", ["merge", "dedupe"])
def test_a_relation_ended_by_hand_stays_ended_through(how):
    g = fresh_graph("sources-ended")
    _state(g, None)
    _state(g, "crm")
    run(g.relations.end(relation_id(**WORKS)))
    _state(g, "wiki")
    if how == "merge":
        run(g.entities.create("Bo", "Person"))
        run(g.entities.merge("person:bo", "person:ann"))
    else:
        run(g.insert.facts({"relations": [{**WORKS, "id": "relation:0"}]}, source_id="wiki"))
        run(g.maintenance.dedupe_relations(dry_run=False))
    for source in ("crm", "wiki"):
        run(g.sources.retire(source))
    assert _stored(g)[:2] == (0, 1)
    for source in ("crm", "wiki"):
        run(g.sources.erase(source))
    assert _stored(g)[:2] == (0, 1)


@pytest.mark.skipif(not AUTO_COMMIT, reason="the store rolls a cut-off unmerge back")
def test_an_unmerge_cut_off_keeps_a_relation_ended_by_hand(monkeypatch):
    g = fresh_graph("sources-ended-cut")
    _state(g, None)
    run(g.relations.end(relation_id(**WORKS)))
    bo = [{"type": "Person", "name": "Bo"}, PEOPLE[1]]
    run(g.insert.facts({"entities": bo, "relations": [{**WORKS, "from_entity": "person:bo"}]}, source_id="crm"))
    [merge] = run(g.entities.merge("person:ann", "person:bo")).merges
    create, calls = g.store.create_edges, []

    async def cut(ns, label, *args, **kwargs):
        calls.append(label)
        if calls.count(_ops.L_ENTITY) == 2:
            raise RuntimeError("connection lost")
        return await create(ns, label, *args, **kwargs)

    with monkeypatch.context() as m:
        m.setattr(g.store, "create_edges", cut)
        with pytest.raises(RuntimeError, match="connection lost"):
            run(g.entities.unmerge(merge.id))
    run(g.entities.unmerge(merge.id))
    run(g.sources.erase("crm"))
    assert _stored(g)[:2] == (0, 1)


def test_a_renamed_attribute_written_by_hand_outlives_a_source_that_states_it():
    g = fresh_graph("sources-attribute")
    run(g.entities.create("Ann", "Person", properties={"title": "cto"}))
    run(g.insert.facts({"entities": [PEOPLE[0]]}, source_id="crm"))
    run(g.maintenance.migrate_attributes("Person", "rename", from_key="title", to_key="role", dry_run=False))
    run(g.insert.facts({"entities": [{**PEOPLE[0], "properties": {"role": "cto"}}]}, source_id="wiki"))
    for source in ("crm", "wiki"):
        run(g.sources.erase(source))
    assert run(g.entities.get("person:ann")).properties == {"role": "cto"}


@pytest.mark.parametrize("first", [None, "hr"])
def test_a_renamed_attribute_goes_back_to_the_value_each_writer_gave(first):
    g = fresh_graph("sources-rename")

    def titled(source, **properties):
        run(g.insert.facts({"entities": [{**PEOPLE[0], "properties": properties}]}, source_id=source))

    titled(first, title="cto", role="old")
    run(g.entities.update("person:ann", remove_properties=["role"]))
    titled("crm", title="ceo")
    run(g.maintenance.migrate_attributes("Person", "rename", from_key="title", to_key="role", dry_run=False))
    run(g.sources.erase("crm"))
    assert run(g.entities.get("person:ann")).properties == {"role": "cto"}
    assert '"ceo"' not in str([row.model_dump() for row in run(g.export_snapshot())])


def test_an_entity_kept_only_for_a_relation_is_not_taken_for_a_hand_write():
    ann = {"entities": [{"type": "Person", "name": "Ann"}]}
    left = {}
    for hand in (True, False):
        g = fresh_graph(f"sources-kept-entity-{hand}")
        run(g.insert.text("Ann.", source_id="crm", facts=ann))
        run(g.entities.create("Vim", "Tool"))
        uses = run(g.relations.create("person:ann", "USES", "tool:vim"))
        run(g.sources.erase("crm"))
        if hand:
            run(g.insert.facts(ann))
        run(g.insert.text("Ann again.", source_id="wiki", facts=ann))
        assert run(g.entities.get("person:ann")).source_count == 1
        assert [e.source_id for e in run(g.entities.evidence("person:ann")).items] == ["wiki"]
        run(g.sources.erase("wiki"))
        run(g.insert.text("Ann once more.", source_id="hr", facts=ann))
        run(g.relations.delete(uses.id))
        run(g.sources.erase("hr"))
        left[hand] = [e.id for e in run(g.entities.list()).items]
    assert left == {True: ["person:ann", "tool:vim"], False: ["tool:vim"]}


def test_an_erased_source_gives_back_the_newest_value_and_not_an_older_hand_write():
    g = fresh_graph("sources-newest")
    names = [f"n{i}" for i in range(12)]
    for source, city in ((None, "Rome"), ("crm", "Oslo"), ("wiki", "Bonn")):
        entities = [{"type": "Person", "name": name, "properties": {"city": city}} for name in names]
        run(g.insert.facts({"entities": entities}, source_id=source))
    for source, left in (("wiki", "Oslo"), ("crm", "Rome")):
        run(g.sources.erase(source))
        assert {e.properties["city"] for e in run(g.entities.list()).items} == {left}


def test_a_page_of_sources_is_read_together_as_each_source_is_read_alone(monkeypatch):
    counts = []
    for size in (4, 16):
        g = fresh_graph("sources_page")
        for i in range(size):
            run(g.insert.facts({"entities": PEOPLE, "relations": [WORKS] if i % 2 else [ADVISES]}, source_id=f"s{i}"))
        run(g.insert.text("Ann works at Acme.", source_id="s0", facts={"entities": PEOPLE}, replace_source=True))
        run(g.sources.retire("s1"))
        pages = []

        async def read(g=g, pages=pages):
            pages.append(await g.sources.list())

        counts.append(len(store_calls(g, monkeypatch, read)))
        assert len(pages[0].items) == size
        assert pages[0].items == [run(g.sources.get(source.source_id)) for source in pages[0].items]
    assert counts[0] == counts[1]


@pytest.mark.parametrize("way", ["retire", "edit", "sync", "erase"])
@pytest.mark.parametrize("order", [(None, "crm"), ("crm", None)])
def test_a_value_written_by_hand_outlives_a_source_that_states_it(way, order):
    g = fresh_graph("sources-hand-value")
    for source, role in [*((source, "lead") for source in order), ("wiki", "ops")]:
        ann = {**PEOPLE[0], "properties": {"role": role}}
        facts = {"entities": [ann, PEOPLE[1]], "relations": [{**WORKS, "properties": {"role": role}}]}
        run(g.insert.facts(facts) if source is None else g.insert.text(source, source_id=source, facts=facts))
    for source in ("wiki", "crm"):
        _forget(g, source, way)
        kept = [run(g.relations.get(relation_id(**WORKS))), run(g.entities.get("person:ann"))]
        assert [record.properties for record in kept] == [{"role": "lead"}] * 2


def test_a_value_that_comes_back_from_a_source_is_not_taken_for_a_hand_write():
    g = fresh_graph("sources-hand-back")
    for source, role in ((None, {}), ("crm", {"role": "dev"}), ("wiki", {"role": "lead"})):
        _state(g, source, role)
    for source, left in (("wiki", {"role": "dev"}), ("crm", {})):
        run(g.sources.retire(source))
        assert run(g.relations.get(relation_id(**WORKS))).properties == left


@pytest.mark.parametrize("way", ["retire", "edit", "sync", "erase"])
@pytest.mark.parametrize("order", [(None, "crm", "end"), ("crm", None, "end"), (None, "end", "crm")])
def test_a_hand_write_with_an_end_ahead_holds_until_then(way, order):
    g = fresh_graph("sources-hand-until")
    works, until = relation_id(**WORKS), utc(2099)
    for step in order:
        run(g.relations.end(works, at=until)) if step == "end" else _state(g, step)
    _forget(g, "crm", way)
    latest = run(g.relations.versions(works))[0]
    assert (latest.invalidated_at, latest.invalidated_by) == (until, None)


@pytest.mark.parametrize("order", [("crm", "end"), ("end", "crm")])
def test_an_end_by_hand_past_a_scheduled_one_marks_the_hand_write_ended(order):
    g = employment_graph("sources-hand-bound", contradiction="supersede")
    works = {**WORKS, "event_time": "2020-01-01"}
    run(g.insert.facts({"entities": PEOPLE, "relations": [works]}))
    rival = run(g.relations.create("person:ann", "WORKS_AT", "company:globex", event_time=utc(2050)))
    for step in order:
        if step == "end":
            run(g.relations.end(relation_id(**WORKS), at=utc(2060)))
        else:
            run(g.insert.text("Ann works at Acme.", source_id="crm", facts={"entities": PEOPLE, "relations": [works]}))
    rows = run(g.store.match_nodes(g.namespace, _ops.L_EVIDENCE, equals={"target_id": relation_id(**WORKS)}))
    [hand] = [row for row in rows if _ops.is_hand(row)]
    assert (hand["source_version"], hand["ended_at"]) == (_ops.ENDED.source_version, utc(2060).isoformat())
    run(g.sources.retire("crm"))
    latest = run(g.relations.versions(relation_id(**WORKS)))[0]
    assert (latest.invalidated_at, latest.invalidated_by) == (utc(2050), rival.id)


@pytest.mark.parametrize("merged", ["wiki", None])
def test_an_unmerge_keeps_a_relation_written_by_hand_since_the_merge(merged):
    g = fresh_graph("sources-hand-unmerge")
    _state(g, "crm")
    bo = [{"type": "Person", "name": "Bo"}, PEOPLE[1]]
    run(g.insert.facts({"entities": bo, "relations": [{**WORKS, "from_entity": "person:bo"}]}, source_id=merged))
    run(g.sources.retire("crm"))
    [merge] = run(g.entities.merge("person:ann", "person:bo")).merges
    _state(g, None)
    run(g.entities.unmerge(merge.id))
    assert sorted(r.from_entity for r in run(g.relations.list()).items) == ["person:ann", "person:bo"]
    run(g.sources.erase(merged or "crm"))
    left = ["person:ann"] if merged else ["person:ann", "person:bo"]
    assert sorted(r.from_entity for r in run(g.relations.list()).items) == left


@pytest.mark.parametrize("start", ["2010-01-01", None])
@pytest.mark.parametrize("by_hand", [False, True])
def test_1978_erase_brings_a_preference_back_from_its_own_start(start, by_hand):
    g = fresh_graph(f"sources-1978-{start}-{by_hand}")
    avoided = {"subject_entity": "person:ann", "key": "db", "value_entity": "company:acme", "stance": "disinterest"}
    later = "2015-01-01" if start else "2090-01-01"
    if by_hand:
        run(g.entities.create("Ann", "Person"))
        run(g.entities.create("Acme", "Company"))
        run(g.preferences.create(**avoided, event_time=start))
    else:
        facts = {"entities": PEOPLE[:2], "preferences": [{**avoided, "event_time": start}]}
        run(g.insert.facts(facts, source_id="a"))
    [first] = run(g.preferences.list()).items
    liked = {**avoided, "stance": "preference", "event_time": later}
    run(g.insert.facts({"entities": PEOPLE[:2], "preferences": [liked]}, source_id="b"))
    run(g.sources.erase("b"))

    [back] = run(g.preferences.list()).items
    assert (back.id, back.is_current, back.event_time) == (first.id, True, first.event_time or first.created_at)
    for year in (2020, 2025) if start else (2091,):
        assert run(g.preferences.get(first.id, as_of=f"{year}-01-01")) is not None, year
