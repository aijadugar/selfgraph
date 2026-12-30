import pytest
from helpers import cli, employment_graph, fresh_graph, instant, kuzu_main, mcp_session, run

from selfgraph import NotFoundError, RetrievalSeed, ValidationError

FACTS = {
    "entities": [
        {"type": "Service", "name": "Auth"},
        {"type": "Service", "name": "DB"},
        {"type": "Host", "name": "H1"},
        {"type": "Team", "name": "Core"},
    ],
    "relations": [
        {"id": "relation:dep", "from_entity": "service:auth", "type": "DEPENDS_ON", "to_entity": "service:db"},
        {"id": "relation:runs", "from_entity": "service:db", "type": "RUNS_ON", "to_entity": "host:h1"},
        {"id": "relation:owns", "from_entity": "team:core", "type": "OWNS", "to_entity": "service:auth"},
    ],
}


def graph():
    g = fresh_graph("by-ids")
    run(g.insert.facts(FACTS))
    run(g.relations.certify("relation:owns", by="sre"))
    return g


def test_entity_ids_are_the_seeds_at_full_score_with_their_context():
    g = graph()
    run(g.insert.text("Auth keeps sessions short.", source_id="note"))
    result = run(g.retrieve(entity_ids=["Service:Auth", "service:auth"], depth=1))
    assert result.seeds == [RetrievalSeed(id="service:auth", score=1.0, entity=run(g.entities.get("service:auth")))]
    assert result.seeds[0].entity.id == "service:auth"
    assert (result.query, result.tiers) == ("", {"seeds": "entity_ids", "traversal": "bfs", "rerank": "off"})
    assert {e.id for e in result.subgraph.entities} == {"service:auth", "service:db", "team:core"}
    assert "GRAPH [certified] [unsourced] | Core -[OWNS]-> Auth" in result.context
    assert "GRAPH [unsourced] | Auth -[DEPENDS_ON]-> DB" in result.context
    assert "SOURCE | Auth keeps sessions short." in result.context
    deep = run(g.retrieve(entity_ids=["service:auth"], depth=2))
    assert "GRAPH [unsourced] | DB -[RUNS_ON]-> H1" in deep.context
    both = run(g.retrieve(entity_ids=["host:h1", "team:core"], k=1, depth=0, strategy="ppr"))
    assert [(s.id, s.score) for s in both.seeds] == [("host:h1", 1.0), ("team:core", 1.0)]
    assert {e.id for e in both.subgraph.entities} == {"host:h1", "team:core"}


def test_entity_ids_read_the_graph_as_of_a_time():
    g = employment_graph("by-ids-as-of", contradiction="supersede")
    run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    before = instant()
    run(g.relations.create("person:ann", "WORKS_AT", "company:globex"))
    for at, kept, gone in ((before, "Acme", "Globex"), (None, "Globex", "Acme")):
        context = run(g.retrieve(entity_ids=["person:ann"], as_of=at)).context
        assert f"Ann -[WORKS_AT]-> {kept}" in context
        assert f"Ann -[WORKS_AT]-> {gone}" not in context
    assert "Globex" not in run(g.retrieve(entity_ids=["person:ann"], known_at=before)).context


def test_entity_ids_skip_entities_stored_after_the_historical_cutoff():
    g = fresh_graph("by-ids-visibility")
    ann = run(g.entities.create("Ann", "Person"))
    cutoff = instant()
    bob = run(g.entities.create("Bob", "Person", properties={"city": "Delhi"}))
    for when in ({"known_at": cutoff}, {"as_of": cutoff}):
        result = run(g.retrieve(entity_ids=[bob.id], **when))
        assert result.seeds == []
        assert result.subgraph.entities == []
        assert result.context_records == []
        assert (result.context, result.reason) == ("", "stored_later")
        mixed = run(g.retrieve(entity_ids=[bob.id, ann.id], **when))
        assert [(s.id, s.score) for s in mixed.seeds] == [(ann.id, 1.0)]
        assert [e.id for e in mixed.subgraph.entities] == [ann.id]
        assert "Bob" not in mixed.context and "Delhi" not in mixed.context

    run(g.relations.create(ann.id, "KNOWS", bob.id, event_time=cutoff))
    assert [s.id for s in run(g.retrieve(entity_ids=[bob.id], as_of=cutoff)).seeds] == [bob.id]
    assert run(g.retrieve(entity_ids=[bob.id], as_of=cutoff, known_at=cutoff)).seeds == []


def test_entity_ids_still_seed_after_their_only_source_retires():
    g = fresh_graph("by-ids-retired")
    before = instant()
    run(g.insert.facts({"entities": [{"type": "Person", "name": "Ann"}]}, source_id="note"))
    run(g.sources.retire("note"))
    assert run(g.retrieve(entity_ids=["person:ann"], known_at=before)).seeds == []
    for cutoff in (None, instant()):
        result = run(g.retrieve(entity_ids=["person:ann"], known_at=cutoff))
        assert [(s.id, s.score) for s in result.seeds] == [("person:ann", 1.0)]


def test_query_or_entity_ids_and_missing_ids():
    g = graph()
    for call, message in (
        (g.retrieve(), "pass a query or entity_ids"),
        (g.retrieve("auth", entity_ids=["service:auth"]), "pass a query or entity_ids, not both"),
        (g.retrieve(entity_ids=[]), "entity_ids must name at least one entity"),
        (g.retrieve(entity_ids="service:auth"), "entity_ids must be a list of strings"),
        (g.retrieve(entity_ids=["auth"]), "entity id must be 'type:name'"),
    ):
        with pytest.raises(ValidationError, match=message):
            run(call)
    with pytest.raises(NotFoundError, match="Entity 'service:zed' does not exist"):
        run(g.retrieve(entity_ids=["service:auth", "Service:Zed"]))


def test_cli_and_mcp_retrieve_from_entity_ids(capsys, tmp_path):
    g = graph()
    out = cli(g, ["retrieve", "--entity", "Service:Auth", "--entity", "team:core", "--depth", "0"], capsys)
    assert [(s["id"], s["score"], s["entity"]["id"]) for s in out["seeds"]] == [
        ("service:auth", 1.0, "service:auth"),
        ("team:core", 1.0, "team:core"),
    ]
    assert kuzu_main(tmp_path, "retrieve") == 2
    assert "pass a query or entity_ids" in capsys.readouterr().err
    assert kuzu_main(tmp_path, "retrieve", "--entity", "service:zed") == 1
    assert "error[not_found]: Entity 'service:zed' does not exist" in capsys.readouterr().err
    with mcp_session("by-ids-mcp") as srv:
        run(srv.insert_facts(FACTS))
        found = run(srv.retrieve(entity_ids=["service:db"], depth=1))
        assert found["seeds"] == [{"id": "service:db", "score": 1.0, "matched": []}]
        assert "DB -[RUNS_ON]-> H1" in found["context"]
        with pytest.raises(ValidationError, match="pass a query or entity_ids"):
            run(srv.retrieve())
        with pytest.raises(NotFoundError):
            run(srv.retrieve(entity_ids=["service:zed"]))
