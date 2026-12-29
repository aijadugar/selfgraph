import json
from datetime import datetime, timezone

import pytest
from helpers import ANN_ACME_GLOBEX, WORKS_AT_SPEC, fresh_graph, instant, kuzu_main, mcp_session, run

from selfgraph import ValidationError
from selfgraph.extraction.chunking import count_tokens

PLACE = {"metadata", "start_offset", "end_offset", "score"}


def test_context_formats_share_records_and_trust_labels():
    graph = fresh_graph("context-formats")
    names = ["Ada", *(f"Leaf {i}" for i in range(49))]
    run(
        graph.insert.facts(
            {
                "entities": [{"type": "Thing", "name": n} for n in ["Hub", *names]],
                "relations": [
                    {
                        "id": f"relation:has-{i}",
                        "from_entity": "thing:hub",
                        "type": "HAS",
                        "to_entity": f"thing:{n.lower()}",
                    }
                    for i, n in enumerate(names)
                ],
            }
        )
    )
    relation_id = "relation:has-0"
    run(graph.relations.certify(relation_id, by="reviewer"))

    def retrieve(**options):
        return run(graph.retrieve(entity_ids=["thing:ada"], depth=1, skip_hubs=True, numbered=3, **options))

    prompt = retrieve()
    assert (
        prompt.context
        == "GRAPH [certified] [unsourced] (via hub) #3 | Hub -[HAS]-> Ada\nGRAPH #4 | Ada [Thing]\nGRAPH #5 | Hub [Thing]"
    )
    assert retrieve(context_format="prompt").context == prompt.context
    assert retrieve(context_format="compact").context == " || ".join(prompt.context.splitlines())
    assert retrieve(context_format="markdown").context == "\n".join(
        f"- ` {line} `" for line in prompt.context.splitlines()
    )

    structured = retrieve(context_format="json")
    records = json.loads(structured.context)
    assert records == [r.model_dump(exclude=PLACE) for r in structured.context_records]
    assert [r.model_dump(include=PLACE) for r in structured.context_records] == [dict.fromkeys(PLACE)] * len(records)
    assert structured.context_records == prompt.context_records
    assert structured.evidence == prompt.evidence
    assert records[0] == {
        "kind": "relation",
        "id": relation_id,
        "text": "Hub -[HAS]-> Ada",
        "labels": ["certified", "unsourced", "via_hub"],
        "n": 3,
        "source_id": None,
        "source_version": None,
        "source_ids": [],
    }
    assert retrieve(
        context_format=lambda data: f"{data.subgraph.relations[0].id}:{','.join(data.records[0].labels)}"
    ).context == (f"{relation_id}:certified,unsourced,via_hub")
    assert json.loads(retrieve(context_format="json", budget_tokens=1).context) == []


def test_relations_over_a_max_count_are_marked_as_conflicts_at_read_time():
    graph = fresh_graph("context-conflicts", schema=WORKS_AT_SPEC, contradiction="warn")
    run(graph.insert.facts({"entities": [*ANN_ACME_GLOBEX, {"type": "Company", "name": "Initech"}]}))
    acme, globex, initech = (
        run(graph.relations.create("person:ann", "WORKS_AT", f"company:{c}", event_time=f"{y}-01-01T00:00:00Z")).id
        for c, y in (("acme", 2020), ("globex", 2022), ("initech", 2024))
    )
    run(graph.relations.delete(initech))
    expected = [{"endpoint": "person:ann", "side": "from", "type": "WORKS_AT", "relations": sorted([acme, globex])}]

    prompt = run(graph.retrieve("where does Ann work"))
    assert prompt.context.splitlines()[:2] == [
        "GRAPH [conflict] [unsourced] | Ann -[WORKS_AT]-> Globex",
        "GRAPH [conflict] [unsourced] | Ann -[WORKS_AT]-> Acme",
    ]
    assert [c.model_dump() for c in prompt.conflicts] == expected
    assert run(graph.retrieve("where does Ann work", context_format="compact")).context.startswith(
        "GRAPH [conflict] [unsourced] | Ann -[WORKS_AT]-> Globex || GRAPH [conflict] [unsourced] | Ann -[WORKS_AT]-> Acme"
    )
    markdown = run(graph.retrieve("where does Ann work", context_format="markdown")).context
    assert markdown.startswith("- ` GRAPH [conflict] [unsourced] | Ann -[WORKS_AT]-> Globex `")
    records = json.loads(run(graph.retrieve("where does Ann work", context_format="json")).context)
    assert [(r["id"], r["labels"]) for r in records[:2]] == [
        (globex, ["conflict", "unsourced"]),
        (acme, ["conflict", "unsourced"]),
    ]
    assert prompt.model_dump(mode="json")["conflicts"] == expected

    cut = run(graph.retrieve(entity_ids=["company:acme"], depth=1, budget_tokens=60))
    assert [r.id for r in cut.subgraph.relations] == [acme]
    assert cut.context.splitlines()[0] == "GRAPH [conflict] [unsourced] | Ann -[WORKS_AT]-> Acme"
    assert [c.model_dump() for c in cut.conflicts] == expected
    before = run(graph.retrieve("where does Ann work", as_of="2021-01-01T00:00:00Z"))
    assert "[conflict]" not in before.context and before.conflicts == []

    run(graph.relations.create("person:ann", "WORKS_AT", "company:initech", contradiction="supersede"))
    settled = run(graph.retrieve("where does Ann work"))
    assert "[conflict]" not in settled.context and settled.conflicts == []


def test_entity_records_carry_aliases_and_properties():
    graph = fresh_graph("context-entity-details")
    entity = {"type": "Person", "name": "Ann", "aliases": ["Annie"], "properties": {"title": "CTO"}}
    run(graph.insert.facts({"entities": [entity]}))
    line = "Ann [Person] (aka Annie) {title=CTO}"
    assert run(graph.retrieve("what is Ann's title")).context == f"GRAPH | {line}"
    records = json.loads(run(graph.retrieve("what is Ann's title", context_format="json")).context)
    entity = {"kind": "entity", "id": "person:ann", "text": line, "labels": [], "n": None}
    assert records == [{**entity, "source_id": None, "source_version": None, "source_ids": []}]
    tight = run(graph.retrieve("what is Ann's title", budget_tokens=5))
    assert count_tokens(tight.context) <= 5
    assert tight.context_records == []
    trimmed = run(graph.retrieve("what is Ann's title", budget_tokens=16, context_format="markdown"))
    assert (trimmed.context, trimmed.context_records, trimmed.reason) == ("", [], "no_visible_context")


def test_reason_follows_records_in_every_format():
    graph = fresh_graph("context-format-reason")
    formats = ("prompt", "compact", "markdown", "json", lambda data: "custom")

    def reasons(query, **options):
        return [run(graph.retrieve(query, context_format=f, **options)).reason for f in formats]

    assert reasons("who is ann") == ["empty_graph"] * 5
    run(graph.entities.create("Ann", "Person"))
    assert reasons("zzz") == ["no_seeds_matched"] * 5
    assert reasons("who is ann", budget_tokens=1)[:4] == ["no_visible_context"] * 4
    assert reasons("who is ann") == [None] * 5


def test_every_builtin_format_stays_within_the_budget():
    graph = fresh_graph("context-format-budget")
    people = [{"type": "Person", "name": f"Person {i}", "properties": {"title": "engineer"}} for i in range(60)]
    works = [{"from_entity": f"person:person-{i}", "type": "WORKS_AT", "to_entity": "company:acme"} for i in range(60)]
    run(graph.insert.facts({"entities": [{"type": "Company", "name": "Acme"}, *people], "relations": works}))
    for budget in (100, 500):
        for format in ("prompt", "compact", "markdown", "json"):
            result = run(
                graph.retrieve("who works at Acme", budget_tokens=budget, numbered=True, context_format=format)
            )
            assert count_tokens(result.context) <= budget, (format, budget)
            assert [e.n for e in result.evidence] == [r.n for r in result.context_records]
            assert result.context_records
        structured = run(graph.retrieve("who works at Acme", budget_tokens=budget, context_format="json"))
        assert json.loads(structured.context) == [r.model_dump(exclude=PLACE) for r in structured.context_records]
        assert all(r.model_dump(include=PLACE) == dict.fromkeys(PLACE) for r in structured.context_records)


def test_passages_give_way_to_facts_in_every_builtin_format():
    graph = fresh_graph("context-format-facts")
    works = {"id": "relation:works", "from_entity": "person:ann-lee", "type": "WORKS_AT", "to_entity": "company:acme"}
    entities = [{"type": "Person", "name": "Ann Lee"}, {"type": "Company", "name": "Acme"}]
    run(graph.insert.facts({"entities": entities, "relations": [works]}))
    run(graph.relations.certify("relation:works", by="reviewer"))
    for i in range(24):
        run(graph.insert.text(f"Ann Lee wrote note {i} about the Acme office move.", source_id=f"note-{i}"))
    counts = []
    for budget in range(600, 3001, 300):
        for format in ("prompt", "compact", "markdown", "json"):
            result = run(
                graph.retrieve("where does Ann Lee work", budget_tokens=budget, context_format=format, numbered=3)
            )
            records = result.context_records
            assert "relation:works" in [r.id for r in records], (format, budget)
            assert [r.n for r in records] == list(range(3, 3 + len(records)))
            assert count_tokens(result.context) <= budget
            counts.append(sum(r.kind == "passage" for r in records))
    assert min(counts) >= 4 and max(counts) == 24


def test_best_seed_record_survives_a_tight_budget():
    graph = fresh_graph("context-best-seed")
    text = (
        "NaviOS data is encrypted at rest with keys held in Orbitly's key vault. The security lead is Rashid Haddad, "
        "who joined from Lumen Optics. Rashid Haddad runs the annual SOC 2 audit with the firm Aldermere Audit."
    )
    rashid = {"type": "Person", "name": "Rashid Haddad", "properties": {"title": "Security Lead"}}
    names = [("Company", "Orbitly"), ("Company", "Lumen Optics"), ("Company", "Aldermere Audit")]
    others = [{"type": t, "name": n} for t, n in [*names, ("Certification", "SOC 2"), ("Software", "NaviOS")]]
    links = [
        ("person:rashid-haddad", "WORKS_AT", "company:orbitly"),
        ("person:rashid-haddad", "FORMERLY_AT", "company:lumen-optics"),
        ("person:rashid-haddad", "RUNS_AUDIT", "certification:soc-2"),
        ("company:aldermere-audit", "AUDITS", "company:orbitly"),
        ("software:navios", "PROTECTED_BY", "certification:soc-2"),
    ]
    relations = [{"from_entity": a, "type": t, "to_entity": b} for a, t, b in links]
    run(graph.insert.text(text, source_id="security", facts={"entities": [rashid, *others], "relations": relations}))
    lines = run(graph.retrieve("who is the security lead", budget_tokens=120)).context.splitlines()
    assert lines[1] == "GRAPH | Rashid Haddad [Person] {title=Security Lead}"


def test_context_format_cli_mcp_and_validation(tmp_path, capsys):
    assert kuzu_main(tmp_path, "retrieve", "unknown", "--context-format", "json", "--context-only") == 0
    assert capsys.readouterr().out.strip() == "[]"
    assert kuzu_main(tmp_path, "retrieve", "unknown", "--context-format", "xml") == 2
    assert "--context-format got 'xml'; choose from prompt, compact, markdown, json" in capsys.readouterr().err
    with mcp_session("context-formats") as srv:
        assert run(srv.retrieve(query="unknown", context_format="json"))["context"] == "[]"
    graph = fresh_graph("context-format-validation")
    for format in ("xml", lambda _: 42):
        with pytest.raises(ValidationError) as exc:
            run(graph.retrieve("unknown", context_format=format))
        assert exc.value.field == "context_format"


def test_context_records_and_evidence_carry_their_sources():
    graph = fresh_graph("context-sources")
    ann, globex = {"type": "Person", "name": "Ann Lee"}, {"type": "Company", "name": "Globex"}
    facts = {
        "entities": [ann, globex],
        "relations": [{"from_entity": "person:ann-lee", "type": "WORKS_AT", "to_entity": "company:globex"}],
    }
    run(graph.insert.text("Ann Lee works at Globex.", source_id="notes/b.md", facts=facts))
    rid = run(graph.insert.text("Ann Lee joined Globex in March.", source_id="notes/a.md", facts=facts)).relations[0].id
    before = datetime.now(timezone.utc).isoformat()
    run(graph.insert.text("Ann Lee left.", source_id="notes/b.md", facts={"entities": [ann]}, replace_source=True))

    def sources(result):
        return {r.id: (r.source_id, r.source_version, r.source_ids) for r in result.context_records}

    now = run(graph.retrieve("Ann Lee Globex", numbered=True))
    passages = {r.text: r for r in now.context_records if r.kind == "passage"}
    assert {text: r.source_ids for text, r in passages.items()} == {
        "Ann Lee joined Globex in March.": ["notes/a.md"],
        "Ann Lee left.": ["notes/b.md"],
    }
    for r in passages.values():
        assert (r.source_id, r.source_version) == (r.source_ids[0], r.id.rpartition(":chunk:")[0])
    found = sources(now)
    assert found[rid] == ("notes/a.md", None, ["notes/a.md"])
    assert found["person:ann-lee"] == ("notes/a.md", None, ["notes/a.md", "notes/b.md"])
    assert found["company:globex"] == ("notes/a.md", None, ["notes/a.md"])
    assert [e.model_dump() for e in now.evidence] == [r.model_dump(exclude={"score"}) for r in now.context_records]

    earlier = run(graph.retrieve("Ann Lee Globex", as_of=before))
    assert sources(earlier)[rid] == ("notes/a.md", None, ["notes/a.md", "notes/b.md"])
    structured = run(graph.retrieve("Ann Lee Globex", context_format="json"))
    assert json.loads(structured.context) == [r.model_dump(exclude=PLACE) for r in structured.context_records]

    with mcp_session("context-sources") as srv:
        run(srv.insert_text("Ann Lee joined Globex in March.", source_id="notes/a.md"))
        evidence = run(srv.retrieve(query="Ann Lee Globex", numbered=True))["evidence"]
        assert {e["source_id"] for e in evidence} == {"notes/a.md"}
        assert evidence[0]["source_version"] == evidence[0]["id"].rpartition(":chunk:")[0]


def test_passages_carry_source_metadata_and_offsets_and_evidence_keeps_labels():
    graph = fresh_graph("context-place")
    facts = {
        "entities": [{"type": "Person", "name": "Ann"}, {"type": "Company", "name": "Acme"}],
        "relations": [{"from_entity": "person:ann", "type": "RUNS", "to_entity": "company:acme"}],
    }
    url = {"url": "https://example.com/1"}
    text = "Ann runs Acme."
    stored = run(graph.insert.text(text, source_id="note-1", metadata=url, facts=facts))
    run(graph.relations.certify(stored.relations[0].id, by="ops"))
    found = run(graph.retrieve("who runs Acme", numbered=True))
    passage = next(r for r in found.context_records if r.kind == "passage")
    assert (passage.metadata, text[passage.start_offset : passage.end_offset]) == (url, text)
    relation = next(r for r in found.context_records if r.kind == "relation")
    assert (relation.labels, relation.metadata, relation.start_offset) == (["certified"], None, None)
    assert [(e.id, e.labels) for e in found.evidence] == [(r.id, r.labels) for r in found.context_records]
    assert next(e for e in found.evidence if e.kind == "passage").metadata == url

    with mcp_session("context-place") as srv:
        run(srv.insert_text(text, source_id="note-1", metadata=url, facts=facts))
        evidence = run(srv.retrieve(query="who runs Acme", numbered=True))["evidence"]
    first = next(e for e in evidence if e["kind"] == "passage")
    assert (first["metadata"], first["start_offset"], first["end_offset"]) == (url, 0, len(text))
    assert all("labels" in e for e in evidence)


def test_records_with_no_evidence_are_marked_unsourced():
    graph = fresh_graph("context-unsourced")
    board = [
        {"id": "hypothesis:leak", "type": "Hypothesis", "name": "cache leak"},
        {"id": "observation:heap", "type": "Observation", "name": "heap dump"},
        {"id": "observation:gc", "type": "Observation", "name": "gc pauses"},
    ]
    heap = {"from_entity": "observation:heap", "type": "SUPPORTS", "to_entity": "hypothesis:leak"}
    gc = {"from_entity": "observation:gc", "type": "SUPPORTS", "to_entity": "hypothesis:leak"}
    preference = {"subject_entity": "observation:gc", "key": "cause", "value_entity": "hypothesis:leak"}
    decision = {"title": "Cap the cache", "outcome_entity": "hypothesis:leak"}
    evidence = [{"source_id": "obs:heap", "quote": "LRU cache holding 3.1 GB"}]
    run(graph.insert.facts({"entities": board, "relations": [{**heap, "evidence": evidence}]}))
    run(graph.insert.facts({"relations": [gc], "preferences": [preference], "decisions": [decision]}))

    def marks(result):
        return [(r.kind, r.labels, r.source_ids) for r in result.context_records if r.kind not in ("passage", "entity")]

    unsourced = [("preference", ["unsourced"], []), ("decision", ["unsourced"], [])]
    now = run(graph.retrieve("cache leak"))
    assert now.context.splitlines()[:4] == [
        "GRAPH | heap dump -[SUPPORTS]-> cache leak",
        "GRAPH [unsourced] | gc pauses -[SUPPORTS]-> cache leak",
        "GRAPH [unsourced] | gc pauses prefers cache leak (cause)",
        "GRAPH [unsourced] | Decision: Cap the cache; outcome cache leak",
    ]
    assert marks(now) == [("relation", [], ["obs:heap"]), ("relation", ["unsourced"], []), *unsourced]
    assert run(graph.retrieve("cache leak", context_format="compact")).context.startswith(
        "GRAPH | heap dump -[SUPPORTS]-> cache leak || GRAPH [unsourced] | gc pauses -[SUPPORTS]-> cache leak"
    )
    records = json.loads(run(graph.retrieve("cache leak", context_format="json")).context)
    assert [r["labels"] for r in records if r["kind"] == "relation"] == [[], ["unsourced"]]

    learned = instant()
    facts = {
        "relations": [{**gc, "evidence": [{"quote": "The gc pauses grow with the cache."}]}],
        "preferences": [preference],
    }
    run(
        graph.insert.text(
            "The gc pauses grow with the cache.", source_id="obs:gc", facts={**facts, "decisions": [decision]}
        )
    )
    then = run(graph.retrieve("cache leak", known_at=learned))
    assert marks(then) == [("relation", [], ["obs:heap"]), ("relation", ["unsourced"], []), *unsourced]
    assert [labels for _, labels, _ in marks(run(graph.retrieve("cache leak")))] == [[], [], [], []]
