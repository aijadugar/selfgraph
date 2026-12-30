import json

import pytest
from helpers import CONCURRENT_TRANSACTIONS, PARALLEL_WRITES, WORKS_AT_SPEC, cli, fresh_graph, run, utc, works_at

from selfgraph import ExportFacts, Extraction, RelationInput, ValidationError, decision_id, relation_id
from selfgraph._serde import json_iso
from selfgraph.ids import profile_id
from selfgraph.runtime import dumps, to_jsonable

ANN_ACME = relation_id("person:ann", "WORKS_AT", "company:acme")
ANN_GLOBEX = relation_id("person:ann", "WORKS_AT", "company:globex")
BOB_ACME = relation_id("person:bob", "WORKS_AT", "company:acme")
BOB_GLOBEX = relation_id("person:bob", "WORKS_AT", "company:globex")
ANN_CY = relation_id("person:ann", "KNOWS", "person:cy")
QUOTE = {"source_id": "cv", "quote": "Ann joined Acme", "start_offset": 0, "end_offset": 15, "confidence": 0.75}
FIRST = {
    "entities": [
        {"type": "Company", "name": "Globex"},
        {"type": "Person", "name": "Ann", "aliases": ["Annie"], "external_ids": {"hr": "7"}, "properties": {"age": 40}},
        {"type": "Person", "name": "Bob"},
        {"type": "Company", "name": "Acme"},
    ],
    "relations": [
        works_at("acme", 2020, evidence=[QUOTE, QUOTE]),
        works_at("acme", 2019, person="bob"),
        {"from_entity": "person:ann", "type": "KNOWS", "to_entity": "person:cy", "properties": {"since": 2001}},
    ],
}
LATER = {
    "relations": [works_at("globex", 2021), works_at("globex", 2021, person="bob")],
    "preferences": [
        {
            "subject_entity": "person:ann",
            "stance": "disinterest",
            "key": "employer",
            "value_entity": "company:acme",
            "about_entity": "person:bob",
            "strength": 0.25,
            "properties": {"why": "commute"},
            "event_time": "2022-03-01T00:00:00Z",
        }
    ],
    "decisions": [
        {
            "title": "Move to Globex",
            "actor_entity": "person:ann",
            "steps": [ANN_GLOBEX, BOB_ACME],
            "summary": "Ann left Acme",
            "outcome_entity": "company:globex",
            "alternative_entities": ["company:acme"],
            "status": "active",
            "event_time": "2021-02-01T00:00:00Z",
        }
    ],
}


def _graph(prefix):
    return fresh_graph(prefix, schema=WORKS_AT_SPEC, contradiction="supersede")


def _filled():
    g = _graph("export")
    run(g.insert.facts(FIRST, source_id="hr", placeholders=True))
    run(g.relations.certify(ANN_ACME, by="alice"))
    run(g.relations.certify(ANN_ACME, by="bob", note="Read the contract."))
    run(g.insert.facts(LATER))
    return g


def test_export_lists_current_facts_by_id_and_inserts_back_to_the_same_json():
    g = _filled()
    facts = run(g.export_facts())
    out = to_jsonable(facts)
    alice, bob = run(g.relations.get(ANN_ACME)).certifications
    hr = {"source_id": "hr"}
    expected = {
        ANN_ACME: {
            **works_at("acme"),
            "event_time": "2020-01-01T00:00:00Z",
            "evidence": [QUOTE, hr],
            "certifications": [
                {"by": "alice", "at": json_iso(alice.at), "until": json_iso(alice.until)},
                {"by": "bob", "at": json_iso(bob.at), "note": "Read the contract."},
            ],
        },
        ANN_GLOBEX: {**works_at("globex"), "event_time": "2021-01-01T00:00:00Z"},
        BOB_GLOBEX: {**works_at("globex", person="bob"), "event_time": "2021-01-01T00:00:00Z"},
        ANN_CY: {**FIRST["relations"][2], "evidence": [hr]},
    }
    assert [e["id"] for e in out["entities"]] == ["company:acme", "company:globex", "person:ann", "person:bob"]
    assert out["entities"][2] == {"id": "person:ann", **FIRST["entities"][1]}
    assert out["relations"] == [{"id": rid, **expected[rid]} for rid in sorted(expected)]
    [pref] = out["preferences"]
    assert pref == {"id": pref["id"], **LATER["preferences"][0]}
    assert out["decisions"] == [
        {"id": decision_id("person:ann", "Move to Globex"), **LATER["decisions"][0], "steps": [ANN_GLOBEX]}
    ]
    empty = _graph("export_back")
    run(empty.insert.facts(facts, placeholders=True))
    again = to_jsonable(run(empty.export_facts()))
    assert again["exported_at"] > out["exported_at"]
    assert dumps({**again, "exported_at": None}) == dumps({**out, "exported_at": None})


def test_export_round_trip_preserves_null_attribute_defaults():
    g = fresh_graph("export_null")
    ann = run(g.entities.create("Ann", "Person", properties={"keep": False}))
    run(g.maintenance.migrate_attributes("Person", "default", key="nickname", dry_run=False))
    facts = run(g.export_facts())
    assert facts.entities[0].properties == {"keep": False, "nickname": None}
    assert run(g.insert.facts(facts)).status == "unchanged"
    for payload in (facts, json.loads(dumps(facts))):
        back = fresh_graph("restore_null")
        result = run(back.insert.facts(payload, placeholders=True))
        assert result.entities[0].properties == facts.entities[0].properties
        again = to_jsonable(run(back.export_facts()))
        assert dumps({**again, "exported_at": None}) == dumps({**to_jsonable(facts), "exported_at": None})
        assert run(back.maintenance.migrate_attributes("Person", "default", key="nickname")).entities == 0
        replay = run(back.insert.facts(payload))
        assert replay.status == "unchanged" and not replay.warnings
        assert run(back.entities.update(ann.id, properties={"nickname": None})).properties == {"keep": False}
        stale = run(back.insert.facts(payload))
        assert [w.code for w in stale.warnings] == ["stored_kept"]
        assert stale.entities[0].properties == {"keep": False}
    run(g.insert.facts({"entities": [{"type": "Person", "name": "Ann", "properties": {"nickname": None}}]}))
    assert run(g.entities.get(ann.id)).properties == {"keep": False}


def test_erasing_an_import_source_removes_its_null_default():
    back = fresh_graph("restore_sourced_null")
    ann = run(back.entities.create("Ann", "Person", properties={"keep": False}))
    g = fresh_graph("export_sourced_null")
    run(g.entities.create("Ann", "Person"))
    run(g.maintenance.migrate_attributes("Person", "default", key="nickname", dry_run=False))
    run(back.insert.facts(run(g.export_facts()), source_id="import"))
    assert run(back.entities.get(ann.id)).properties == {"keep": False, "nickname": None}
    run(back.sources.erase("import"))
    assert run(back.entities.get(ann.id)).properties == {"keep": False}


def test_an_old_export_does_not_undo_what_was_written_since():
    g = fresh_graph("export_stale")
    pref = {"subject_entity": "person:ann", "key": "db", "value_entity": "tool:pg"}
    liked = {**pref, "key": "editor", "strength": 0.2}
    decision = {"title": "Pick a database", "actor_entity": "person:ann", "outcome_entity": "tool:pg"}
    uses = {"from_entity": "person:ann", "type": "USES", "to_entity": "tool:pg"}
    knows = {**uses, "type": "KNOWS"}
    names = [("Person", "Ann"), ("Tool", "PG"), ("Tool", "My")]
    entities = [{"type": kind, "name": name, "properties": {"note": "old"}} for kind, name in names]
    likes = {**uses, "type": "LIKES"}
    relations = [{**r, "properties": {"plan": "old"}} for r in (uses, likes)] + [knows]
    decisions = [{**decision, "status": "active"}]
    facts = {"entities": entities, "relations": relations, "preferences": [pref, liked], "decisions": decisions}
    run(g.insert.facts(facts))
    old = run(g.export_facts())
    assert run(g.insert.facts(old)).status == "unchanged"
    run(
        g.insert.facts(
            {
                "entities": [{**entities[0], "properties": {"note": "new"}}],
                "relations": [
                    {**uses, "properties": {"plan": "new"}, "event_time": "2024-01-01"},
                    {**likes, "properties": {"plan": "new"}},
                ],
                "preferences": [{**pref, "stance": "disinterest"}, {**liked, "strength": 0.9}],
                "decisions": [{**decision, "status": "reversed", "outcome_entity": "tool:my"}],
            }
        )
    )
    run(g.relations.end(relation_id("person:ann", "KNOWS", "tool:pg")))
    before = to_jsonable(run(g.export_facts()))

    late = run(g.insert.facts(old))
    exported = "after these facts were exported, so it"
    kept = {p.key: p.id for p in old.preferences}
    assert {(w.code, w.message) for w in late.warnings} == {
        ("stored_kept", message)
        for message in (
            f"entity person:ann was written {exported} keeps its stored properties",
            f"relation {relation_id('person:ann', 'USES', 'tool:pg')} was written {exported} keeps its stored properties",
            f"relation {relation_id('person:ann', 'LIKES', 'tool:pg')} was written {exported} keeps its stored properties",
            f"relation {relation_id('person:ann', 'KNOWS', 'tool:pg')} was retired {exported} stays retired",
            f"preference {kept['db']} was retired {exported} stays retired",
            f"preference {kept['editor']} was written {exported} keeps its stored strength",
            f"decision {late.decisions[0].id} was written {exported} keeps its stored outcome_entity, status",
        )
    }
    assert late.status == "unchanged"
    twice = old.model_copy(update={"decisions": old.decisions * 2})
    assert run(g.insert.facts(twice, event_time="2022-01-01")).status == "unchanged"
    assert {**to_jsonable(run(g.export_facts())), "exported_at": None} == {**before, "exported_at": None}
    run(g.insert.facts(old.model_copy(update={"exported_at": None})))
    assert run(g.decisions.get(late.decisions[0].id)).status == "active"


def test_export_facts_is_a_typed_extraction_that_dumps_only_the_fields_each_record_sets(capsys):
    facts = run(_filled().export_facts())
    assert isinstance(facts, ExportFacts) and isinstance(facts, Extraction)
    ann = next(r for r in facts.relations if r.id == ANN_ACME)
    assert isinstance(ann, RelationInput) and ann.event_time == utc(2020)
    assert [(c.by, c.note) for c in ann.certifications] == [("alice", None), ("bob", "Read the contract.")]
    dumped = facts.model_dump(mode="json")
    assert dumped["entities"][0] == {"id": "company:acme", "type": "Company", "name": "Acme"}
    assert json.loads(facts.model_dump_json()) == dumped == to_jsonable(facts)
    assert ExportFacts.model_validate(dumped).model_dump(mode="json") == dumped


def test_exported_facts_match_the_schema_the_mcp_insert_tools_advertise():
    pytest.importorskip("mcp")
    from jsonschema import Draft202012Validator

    from selfgraph.mcp.server import FACTS_SCHEMA

    facts = to_jsonable(run(_filled().export_facts()))
    Draft202012Validator(FACTS_SCHEMA).validate(facts)
    facts["relations"][0]["certifications"] = [{"by": "bob", "at": "2024-01-01", "reason": "Seen."}]
    assert not Draft202012Validator(FACTS_SCHEMA).is_valid(facts)


def test_inserted_certifications_start_a_new_relation_and_leave_a_stored_one_alone():
    g = fresh_graph("export_cert")
    held = [{"by": "ann", "at": "2024-01-01T00:00:00Z", "until": "2024-02-01T00:00:00Z"}]
    held.append({"by": "bob", "at": "2024-02-01T00:00:00Z"})
    rel = {"from_entity": "t:a", "type": "KNOWS", "to_entity": "t:b", "certifications": held}
    run(g.insert.facts({"entities": [{"type": "T", "name": "A"}, {"type": "T", "name": "B"}], "relations": [rel]}))
    stored = run(g.relations.get(relation_id("t:a", "KNOWS", "t:b")))
    assert (stored.certified_by, stored.certified_at.isoformat()) == ("bob", "2024-02-01T00:00:00+00:00")
    run(g.insert.facts({"relations": [{**rel, "certifications": held[:1]}]}))
    assert run(g.relations.get(stored.id)).certifications == stored.certifications
    with pytest.raises(ValidationError, match="certification by must be a non-empty string"):
        run(g.insert.facts({"relations": [{**rel, "certifications": [{"by": " ", "at": "2024-01-01T00:00:00Z"}]}]}))
    with pytest.raises(ValidationError, match="^certification at must be a datetime or ISO 8601 text$"):
        run(g.insert.facts({"relations": [{**rel, "certifications": [{"by": "ann"}]}]}))
    with pytest.raises(ValidationError, match="^certification at must not be in the future$"):
        run(g.insert.facts({"relations": [{**rel, "certifications": [{"by": "ann", "at": "2999-01-01T00:00:00Z"}]}]}))
    for until, message in (("2999-01-01T00:00:00Z", "not be in the future"), ("2023-01-01", "not be before at")):
        ended = [{**held[0], "until": until}]
        with pytest.raises(ValidationError, match=f"^certification until must {message}$"):
            run(g.insert.facts({"relations": [{**rel, "certifications": ended}]}))


def test_cli_exports_to_stdout_or_a_file_that_insert_facts_reads(capsys, tmp_path):
    g = _filled()
    out = to_jsonable(run(g.export_facts()))
    first = cli(g, ["export", "facts"], capsys)
    assert {**first, "exported_at": None} == {**out, "exported_at": None}
    path = str(tmp_path / "facts.json")
    counts = {"entities": 4, "relations": 4, "preferences": 1, "decisions": 1}
    assert cli(g, ["export", "facts", path], capsys) == {"file": path, **counts}
    text = (tmp_path / "facts.json").read_text(encoding="utf-8")
    assert text == dumps({**out, "exported_at": json.loads(text)["exported_at"]}) + "\n"
    back = _graph("export_cli")
    cli(back, ["insert", "facts", path, "--placeholders"], capsys)
    copied = cli(back, ["export", "facts"], capsys)
    assert copied["exported_at"] > out["exported_at"]
    assert {**copied, "exported_at": None} == {**out, "exported_at": None}
    with pytest.raises(ValidationError, match=f"^cannot write the facts to {str(tmp_path)!r}: is a directory$") as bad:
        cli(g, ["export", "facts", str(tmp_path)], capsys)
    assert bad.value.field == "file"


@pytest.mark.skipif(CONCURRENT_TRANSACTIONS or PARALLEL_WRITES, reason="the other write runs inside the insert's own")
def test_an_old_export_keeps_what_a_writer_it_waited_for_wrote(monkeypatch):
    spec = {"relations": [{"type": "LEADS", "to": {"max_count": 1}}]}
    g = fresh_graph("export_locks", schema=spec, contradiction="supersede")
    people = [{"type": "Person", "name": name} for name in ("Ann", "Bob")]
    leads = {"from_entity": "person:ann", "type": "LEADS", "to_entity": "company:acme"}
    pref = {"subject_entity": "person:ann", "key": "editor", "value_entity": "company:acme", "strength": 0.2}
    decision = {"title": "Pick Acme", "actor_entity": "person:ann", "status": "active"}
    facts = {"relations": [leads], "preferences": [pref], "decisions": [decision]}
    done = run(g.insert.facts({"entities": [*people, {"type": "Company", "name": "Acme"}], **facts}))
    old = run(g.export_facts()).model_copy(update={"entities": []})
    picked = done.decisions[0].id
    writes = {
        "company:acme": lambda: g.relations.create("person:bob", "LEADS", "company:acme"),
        profile_id("person:ann"): lambda: g.preferences.update(done.preferences[0].id, strength=0.9),
        picked: lambda: g.decisions.update(picked, status="completed"),
    }
    real = g.store.lock_node

    async def lock_node(ns, label, oid):
        await real(ns, label, oid)
        if write := writes.pop(oid, None):
            await write()

    monkeypatch.setattr(g.store, "lock_node", lock_node)
    late = run(g.insert.facts(old))
    assert writes == {}
    assert [w.code for w in late.warnings] == ["stored_kept"] * 3
    assert [r.from_entity for r in run(g.relations.list()).items] == ["person:bob"]
    assert run(g.preferences.get(done.preferences[0].id)).strength == 0.9
    assert run(g.decisions.get(picked)).status == "completed"
