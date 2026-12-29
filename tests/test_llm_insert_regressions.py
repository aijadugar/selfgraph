import pytest
from helpers import FakeLLM, fresh_graph, run

from selfgraph import ExtractionError, HeldFact, relation_id
from selfgraph._ops import restated_by_held
from selfgraph.errors import HINTS


@pytest.fixture
def graph():
    g = fresh_graph(llm=FakeLLM(), extraction="llm", contradiction="llm")
    yield g
    run(g.close())


def extraction(g, properties=None):
    g._llm.responses.update(
        {
            "_EntitiesOut": {"entities": [{"type": "T", "name": n} for n in ("A", "B", "C")]},
            "_RelationsOut": {
                "relations": [{"from_name": "A", "type": "KNOWS", "to_name": "C", "properties": properties or {}}]
            },
        }
    )


@pytest.mark.parametrize("key", ["", "   "])
def test_339_empty_extracted_property(graph, key):
    extraction(graph, {key: "bad", "since": 2020})
    result = run(graph.insert.text("A knows C."))
    assert len(result.entities) == 3
    assert [r.properties for r in result.relations] == [{"since": 2020}]
    [warning] = result.warnings
    assert warning.code == "extraction_partial_failure"
    assert warning.message == "dropped an extracted relation property: properties keys cannot be empty or whitespace"


class UpstreamError(Exception):
    pass


def judged_write(graph, operation, reply):
    run(
        graph.insert.facts(
            {
                "entities": [{"type": "T", "name": n} for n in ("A", "B", "C")],
                "relations": [{"from_entity": "t:a", "type": "KNOWS", "to_entity": "t:b"}],
            }
        )
    )
    before = run(graph.relations.list()).items
    graph._llm.responses["_Verdict"] = reply
    extraction(graph)
    with pytest.raises(ExtractionError) as caught:
        if operation == "text":
            run(graph.insert.text("A knows C.", source_id="new-source"))
        elif operation == "create":
            run(graph.relations.create("t:a", "KNOWS", "t:c"))
        else:
            run(
                graph.insert.facts(
                    {
                        "entities": [{"type": "T", "name": "D"}],
                        "relations": [{"from_entity": "t:a", "type": "KNOWS", "to_entity": "t:c"}],
                    },
                    source_id="new-source",
                )
            )
    assert run(graph.relations.list()).items == before
    assert run(graph.entities.get("t:d")) is None
    assert run(graph.store.get_node(graph.namespace, "Source", "new-source")) is None
    return caught.value


@pytest.mark.parametrize("operation", ["facts", "text", "create"])
@pytest.mark.parametrize("reply", [{"retired": "bad"}, {"retired": [None]}])
def test_336_invalid_verdict_before_writes(graph, operation, reply):
    error = judged_write(graph, operation, reply)
    assert (error.code, error.field, error.hint) == ("invalid_llm_output", "retired", HINTS["invalid_llm_output"])
    assert str(error) == "LLM client returned an invalid contradiction verdict"


@pytest.mark.parametrize("operation", ["facts", "text", "create"])
@pytest.mark.parametrize(
    ("reply", "reason"),
    [
        (UpstreamError("upstream overloaded"), "UpstreamError: upstream overloaded"),
        (TimeoutError("timed out"), "TimeoutError: timed out"),
    ],
)
def test_judge_llm_failure_is_coded(graph, operation, reply, reason):
    error = judged_write(graph, operation, reply)
    assert (error.code, error.field, error.hint, error.retryable) == (
        "extraction_failed",
        None,
        HINTS["extraction_failed"],
        False,
    )
    assert str(error) == f"LLM contradiction judge failed: {reason}"
    assert error.__cause__ is reply
    coded = ExtractionError("LLM authentication failed for provider openai", code="llm_auth_failed")
    assert judged_write(graph, operation, coded) is coded


BLANK_NAME = "dropped an extracted entity: entity name cannot be empty"
BLANK_TYPE = "dropped an extracted entity: entity type cannot be empty"
CONTROL_NAME = "dropped an extracted entity: entity name cannot contain control or surrogate characters"


@pytest.mark.parametrize(
    ("bad", "message"),
    [
        ({"type": "Person", "name": ""}, BLANK_NAME),
        ({"type": "Person", "name": "   "}, BLANK_NAME),
        ({"type": "Company", "name": "\t"}, BLANK_NAME),
    ],
)
def test_333_invalid_entity_keeps_the_rest_of_the_chunk_typed(graph, bad, message):
    graph._llm.responses.update(
        {
            "_EntitiesOut": {"entities": [{"type": "Person", "name": "Ann"}, {"type": "Company", "name": "Acme"}, bad]},
            "_RelationsOut": {"relations": [{"from_name": "Ann", "type": "WORKS_AT", "to_name": "Acme"}]},
        }
    )
    result = run(graph.insert.text("Ann works at Acme."))
    stored = {e.id: e.type for e in run(graph.entities.list()).items}
    assert stored == {"person:ann": "Person", "company:acme": "Company"}
    assert [(r.from_entity, r.type, r.to_entity) for r in result.relations] == [
        ("person:ann", "WORKS_AT", "company:acme")
    ]
    assert [(w.code, w.message) for w in result.warnings] == [("extraction_partial_failure", message)]


@pytest.mark.parametrize(
    ("bad", "stored", "messages"),
    [
        ({"type": " ", "name": "Bob"}, {"thing:bob": "Thing"}, [BLANK_NAME, BLANK_TYPE]),
        ({"type": "Person", "name": "Bob\x07"}, {}, [BLANK_NAME, CONTROL_NAME, CONTROL_NAME]),
    ],
)
def test_333_relation_naming_a_dropped_entity_follows_the_unknown_name_rule(graph, bad, stored, messages):
    graph._llm.responses.update(
        {
            "_EntitiesOut": {"entities": [{"type": "Person", "name": "Ann"}, {"type": "Person", "name": ""}, bad]},
            "_RelationsOut": {"relations": [{"from_name": "Ann", "type": "KNOWS", "to_name": bad["name"]}]},
        }
    )
    result = run(graph.insert.text("Ann knows Bob."))
    types = {e.id: e.type for e in run(graph.entities.list()).items}
    assert types == {"person:ann": "Person", **stored}
    assert [r.to_entity for r in result.relations] == list(stored)
    assert [w.message for w in result.warnings] == messages


def test_333_chunk_with_only_invalid_entities_still_inserts(graph):
    graph._llm.responses.update(
        {
            "_EntitiesOut": {
                "entities": [
                    {"type": "Person", "name": ""},
                    {"type": " ", "name": "Ann"},
                    {"type": "Company", "name": "  "},
                    {"type": "", "name": "Cy"},
                ]
            },
            "_RelationsOut": {"relations": [{"from_name": "Ann", "type": "WORKS_AT", "to_name": "Acme"}]},
        }
    )
    result = run(graph.insert.text("Ann works at Acme."))
    assert {e.id: e.type for e in run(graph.entities.list()).items} == {"thing:ann": "Thing", "thing:acme": "Thing"}
    assert [w.message for w in result.warnings] == [BLANK_NAME, BLANK_TYPE, BLANK_NAME, BLANK_TYPE]


def test_484_extracted_plus_and_sharp_names_keep_their_own_entities(graph):
    graph._llm.responses.update(
        {
            "_EntitiesOut": {
                "entities": [{"type": "Language", "name": n} for n in ("C++", "C#", "C")]
                + [{"type": "Person", "name": n} for n in ("Ann", "Bob")]
            },
            "_RelationsOut": {
                "relations": [
                    {"from_name": "Ann", "type": "USES", "to_name": "C++"},
                    {"from_name": "Bob", "type": "USES", "to_name": "C#"},
                ]
            },
        }
    )
    result = run(graph.insert.text("Ann uses C++ and Bob uses C#."))
    langs = {e.id: (e.name, e.aliases) for e in run(graph.entities.list(type="Language")).items}
    assert langs == {"language:c-plus-plus": ("C++", []), "language:c-sharp": ("C#", []), "language:c": ("C", [])}
    assert {r.from_entity: r.to_entity for r in result.relations} == {
        "person:ann": "language:c-plus-plus",
        "person:bob": "language:c-sharp",
    }


def test_1556_extracted_rows_that_clash_on_one_relation_id_are_reported(graph):
    rows = [
        ("A", "WORKS_AT", "B", {}, "2019"),
        ("A", "WORKS_AT", "B", {}, "2021-06-01"),
        ("A", "lives in", "C", {"flag": True}, None),
        ("A", "LIVES_IN", "C", {"flag": 1}, None),
        ("A", "VISITED", "D", {}, "2020-01-01T00:00:00Z"),
        ("A", "VISITED", "D", {"x": 1}, "2020-01-01T05:30:00+05:30"),
        ("A", "VISITED", "D", {"y": 2}, "2020"),
        ("A", "VISITED", "D", {}, None),
        ("C", "KNOWS", "E", {"since": 2020, "constructor": "x"}, "2020"),
        ("C", "KNOWS", "E", {"since": 2020, "constructor": "x"}, "2020"),
        ("B", "PARTNERS_WITH", "E", {"tier": "gold"}, None),
        ("B", "PARTNERS_WITH", "E", {"tier": "gold"}, None),
        ("B", "PARTNERS_WITH", "E", {"tier": "silver"}, None),
    ]
    graph._llm.responses.update(
        {
            "_EntitiesOut": {"entities": [{"type": "T", "name": n} for n in "ABCDE"]},
            "_RelationsOut": {
                "relations": [
                    {"from_name": a, "type": t, "to_name": b, "properties": p, "event_time": e}
                    for a, t, b, p, e in rows
                ]
            },
            "_DecisionsOut": {
                "decisions": [
                    {
                        "title": "Visit D",
                        "actor_name": "A",
                        "steps": [{"from_name": "A", "type": "VISITED", "to_name": "D"}],
                    }
                ]
            },
        }
    )
    result = run(graph.insert.text("A worked at B, lives in C, visited D; C knows E; B partners with E."))
    advice = "and were stored as one; give each row its own id to keep them apart"
    clashes = ((2, "t:a", "WORKS_AT", "t:b"), (2, "t:a", "LIVES_IN", "t:c"), (3, "t:b", "PARTNERS_WITH", "t:e"))
    assert [(w.code, w.message) for w in result.warnings] == [
        ("rows_folded", f"{n} relation rows share id {relation_id(a, t, b)!r} {advice}") for n, a, t, b in clashes
    ]
    stored = {(r.type, r.to_entity): r for r in run(graph.relations.list()).items}
    assert {key: r.properties for key, r in stored.items()} == {
        ("WORKS_AT", "t:b"): {},
        ("LIVES_IN", "t:c"): {"flag": 1},
        ("VISITED", "t:d"): {"x": 1, "y": 2},
        ("KNOWS", "t:e"): {"since": 2020, "constructor": "x"},
        ("PARTNERS_WITH", "t:e"): {"tier": "silver"},
    }
    assert type(stored[("LIVES_IN", "t:c")].properties["flag"]) is int
    assert [stored[key].event_time.isoformat() for key in (("WORKS_AT", "t:b"), ("VISITED", "t:d"))] == [
        "2021-06-01T00:00:00+00:00",
        "2020-01-01T00:00:00+00:00",
    ]


def test_1556_extracted_rows_that_clash_through_schema_aliases_name_the_stored_id(graph):
    schema = {
        "entities": [{"name": "Person"}, {"name": "Organization", "aliases": ["Company"]}],
        "relations": [{"type": "WORKS_AT", "aliases": ["EMPLOYED_BY"]}],
    }
    rows = [
        ("Ann", "WORKS_AT", {"role": "engineer"}, None),
        ("Ann", "EMPLOYED_BY", {"role": "cto"}, None),
        ("Bob", "WORKS_AT", {}, "2024-01-01T00:00:00.000001Z"),
        ("Bob", "WORKS_AT", {}, "2024-01-01T00:00:00.000002Z"),
        ("Cy", "EMPLOYED_BY", {"a": 1}, None),
        ("Cy", "WORKS_AT", {"b": 2}, None),
    ]
    graph._llm.responses.update(
        {
            "_EntitiesOut": {
                "entities": [
                    *({"type": "Person", "name": n} for n in ("Ann", "Bob", "Cy")),
                    {"type": "Company", "name": "Acme"},
                ]
            },
            "_RelationsOut": {
                "relations": [
                    {"from_name": a, "type": t, "to_name": "Acme", "properties": p, "event_time": e}
                    for a, t, p, e in rows
                ]
            },
        }
    )
    result = run(graph.insert.text("Ann, Bob and Cy work at Acme.", schema=schema))
    advice = "and were stored as one; give each row its own id to keep them apart"
    assert [(w.code, w.message) for w in result.warnings] == [
        (
            "rows_folded",
            f"2 relation rows share id {relation_id(f'person:{n}', 'WORKS_AT', 'organization:acme')!r} {advice}",
        )
        for n in ("ann", "bob")
    ]
    stored = {r.from_entity: r for r in run(graph.relations.list()).items}
    assert {eid: (r.type, r.to_entity, r.properties) for eid, r in stored.items()} == {
        "person:ann": ("WORKS_AT", "organization:acme", {"role": "cto"}),
        "person:bob": ("WORKS_AT", "organization:acme", {}),
        "person:cy": ("WORKS_AT", "organization:acme", {"a": 1, "b": 2}),
    }
    assert stored["person:bob"].event_time.isoformat() == "2024-01-01T00:00:00.000002+00:00"


QUOTED = {name: {"quotes": True} for name in ("relations", "preferences", "decisions")}


def quoted_graph(name, relations=(), preferences=(), decisions=()):
    replies = {
        "_QuotedRelationsOut": {"relations": list(relations)},
        "_QuotedPreferencesOut": {"preferences": list(preferences)},
        "_QuotedDecisionsOut": {"decisions": list(decisions)},
    }
    return fresh_graph(name, llm=FakeLLM(replies), llm_tasks=QUOTED)


def stated(from_entity, type_, to_entity, quote):
    return {"from_entity": from_entity, "type": type_, "to_entity": to_entity, "quote": quote}


def test_a_quoted_pass_stores_the_quotes_it_finds_and_holds_the_other_facts():
    text = "Ann works at Acme.\nBob   leads Globex, and Bob likes tea."
    g = quoted_graph(
        "quotes-held",
        [
            stated("Ann", "WORKS_AT", "Acme", "Ann works at Acme"),
            stated("Bob", "LEADS", "Globex", "bob leads globex"),
            stated("Ann", "OWNS", "Mars", "Ann owns Mars"),
            stated("Ann", "KNOWS", "Bob", " at "),
            stated("Ann", "KNOWS", "Bob", None),
        ],
        [
            {"subject_entity": "Bob", "key": "drink", "value_entity": "tea", "quote": "Bob likes tea"},
            {"subject_entity": "Bob", "key": "drink", "value_entity": "rum", "quote": "Bob likes rum"},
        ],
        [{"title": "Move", "steps": [{"from_entity": "Ann", "type": "LEFT", "to_entity": "Acme"}], "quote": "we move"}],
    )
    result = run(g.insert.text(text, source_id="note"))
    found = {}
    for rel in result.relations:
        [ev] = run(g.relations.evidence(rel.id)).items
        assert text[ev.start_offset : ev.end_offset] == ev.quote and ev.chunk_id is not None
        found[rel.type] = (ev.quote, ev.alignment)
    assert found == {"WORKS_AT": ("Ann works at Acme", "exact"), "LEADS": ("Bob   leads Globex", "normalized")}
    assert [(h.kind, h.reason, h.quote, h.fact.get("type"), h.source_id) for h in result.held] == [
        ("relation", "quote_not_found", "Ann owns Mars", "OWNS", "note"),
        ("relation", "quote_too_short", " at ", "KNOWS", "note"),
        ("relation", "quote_missing", None, "KNOWS", "note"),
        ("preference", "quote_not_found", "Bob likes rum", None, "note"),
        ("decision", "quote_not_found", "we move", None, "note"),
    ]
    assert len(result.preferences) == 1 and result.decisions == [] and result.warnings == []
    assert run(g.entities.get("thing:mars")) is None


def test_a_pass_without_quotes_keeps_its_prompt_and_output_model():
    g = fresh_graph("quotes-off", llm=FakeLLM(), llm_tasks={"relations": {"quotes": True}})
    run(g.insert.text("Ann works at Acme."))
    asked = {name: "`quote`" in user for name, _, user in g._llm.calls}
    assert asked == {
        "_EntitiesOut": False,
        "_QuotedRelationsOut": True,
        "_PreferencesOut": False,
        "_DecisionsOut": False,
    }


def test_a_quote_from_a_continued_table_keeps_its_place_in_the_text():
    text = "| Name | Team |\n|---|---|\n" + "".join(f"| Person{i} | Team{i} |\n" for i in range(40))
    row = "| Person39 | Team39 |"
    facts = [stated("Ann", "LEADS", "Acme", row), stated("Ann", "OWNS", "Acme", f"|---|---|\n{row}")]
    g = quoted_graph("quotes-table", facts)
    given = run(g.insert.extract(text, source_id="note", chunking="markdown", chunk_size=80, chunk_overlap=0))
    cited = [(rel.type, ev.quote, ev.start_offset, ev.end_offset) for rel in given.relations for ev in rel.evidence]
    assert cited == [("LEADS", row, text.index(row), text.index(row) + len(row))]


def test_held_facts_read_the_older_facts_once(monkeypatch):
    facts = [stated("Hub", "KNOWS", f"P{i}", f"Hub knows P{i}") for i in range(12)]
    g = quoted_graph("quotes-reads", facts)
    ids = {r.id for r in run(g.insert.text(". ".join(f["quote"] for f in facts), source_id="note")).relations}
    read, reads = g.store.get_current_edge, []
    monkeypatch.setattr(g.store, "get_current_edge", lambda ns, rid: reads.append(rid) or read(ns, rid))
    held = [HeldFact(kind="relation", reason="quote_missing", fact=f) for f in facts[1:]]
    first = relation_id("thing:hub", "KNOWS", "thing:p0")
    assert run(restated_by_held(g.store, g.namespace, ids, held)) == ids - {first}
    assert len(reads) == 12


def test_a_held_fact_does_not_retire_the_same_fact_an_older_version_stated():
    works, leads = (
        stated("Ann", "WORKS_AT", "Acme", "Ann works at Acme"),
        stated("Ann", "LEADS", "Globex", "Ann leads Globex"),
    )
    g = quoted_graph("quotes-replace", [works, leads])
    first = run(g.insert.text("Ann works at Acme. Ann leads Globex.", source_id="note"))
    kept, gone = (next(r.id for r in first.relations if r.type == t) for t in ("WORKS_AT", "LEADS"))
    ends = {"from_entity": "thing:ann", "type": "WORKS_AT", "to_entity": "thing:acme"}
    ann = {"type": "Thing", "name": "Ann", "properties": {"shift": "late"}}
    role = {"entities": [ann], "relations": [{**ends, "properties": {"role": "cook"}}]}
    run(g.insert.text("Ann works at Acme. Ann leads Globex.", source_id="note", facts=role))
    g._llm.responses["_QuotedRelationsOut"] = {"relations": [{**works, "quote": "Ann is employed by Acme"}]}
    second = run(g.insert.text("Ann works at Acme.", source_id="note", replace_source=True))
    assert [h.reason for h in second.held] == ["quote_not_found"]
    assert second.source_diff.retired == [gone]
    assert [(r.id, r.properties) for r in run(g.relations.list()).items] == [(kept, {"role": "cook"})]
    assert run(g.entities.get("thing:ann")).properties == {}
