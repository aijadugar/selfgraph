import json

import pytest
from helpers import (
    cli,
    employment_graph,
    fresh_graph,
    instant,
    json_file,
    kuzu_main,
    make_store,
    mcp_session,
    run,
    unique_ns,
)

from selfgraph import NotFoundError, SyncSelfGraph, ValidationError, retrieval

LINKS = [("a", "b"), ("a", "c"), ("b", "d"), ("c", "d"), ("d", "e"), ("f", "a")]


def facts():
    return {
        "entities": [{"type": "Thing", "name": n} for n in "abcdef"],
        "relations": [
            *(
                {"id": f"relation:{a}{b}", "from_entity": f"thing:{a}", "type": "LINKS", "to_entity": f"thing:{b}"}
                for a, b in LINKS
            ),
            {"id": "relation:owns", "from_entity": "thing:a", "type": "OWNS", "to_entity": "thing:b"},
        ],
    }


def graph(**kwargs):
    g = fresh_graph("nav", **kwargs)
    run(g.insert.facts(facts()))
    return g


def reached(result):
    return [(n.entity.id, n.distance) for n in result.neighbors]


def steps(result):
    return [(s.relation.id, s.direction, s.entity.id) for s in result.steps]


def test_neighbors_by_depth_and_direction():
    g = graph()
    one = run(g.neighbors("thing:a"))
    assert one.start.id == "thing:a"
    assert reached(one) == [("thing:b", 1), ("thing:c", 1), ("thing:f", 1)]
    assert [r.id for r in one.relations] == ["relation:ab", "relation:ac", "relation:fa", "relation:owns"]
    assert one.truncated is False
    out = run(g.neighbors("thing:a", depth=2, direction="out"))
    assert reached(out) == [("thing:b", 1), ("thing:c", 1), ("thing:d", 2)]
    impact = run(g.neighbors("thing:d", depth=3, direction="in"))
    assert reached(impact) == [("thing:b", 1), ("thing:c", 1), ("thing:a", 2), ("thing:f", 3)]
    assert reached(run(g.neighbors("thing:e", depth=4, direction="out"))) == []


def test_neighbors_read_only_the_requested_direction(monkeypatch):
    g = graph()
    run(
        g.insert.facts(
            {"relations": [{"id": "relation:aa", "from_entity": "thing:a", "type": "LINKS", "to_entity": "thing:a"}]}
        )
    )
    match = g.store.match_edges
    reads = []

    async def record(*args, **kwargs):
        for key in ("from_in", "to_in"):
            if kwargs.get(key):
                reads.append(key)
        return await match(*args, **kwargs)

    monkeypatch.setattr(g.store, "match_edges", record)
    for direction, anchors in (("out", ["from_in"]), ("in", ["to_in"]), ("both", ["from_in", "to_in"])):
        reads.clear()
        result = run(g.neighbors("thing:a", direction=direction))
        assert sorted(reads) == anchors
        assert [r.id for r in result.relations].count("relation:aa") == 1
        past = run(g.neighbors("thing:a", direction=direction, as_of=instant()))
        assert [r.id for r in past.relations] == [r.id for r in result.relations]


def test_neighbors_follow_only_the_given_types():
    g = graph(schema={"relations": [{"type": "OWNS", "aliases": ["HOLDS"]}, {"type": "LINKS"}]})
    owned = run(g.neighbors("thing:a", depth=3, types=["owns"]))
    assert reached(owned) == [("thing:b", 1)]
    assert [r.id for r in owned.relations] == ["relation:owns"]
    assert reached(run(g.neighbors("thing:a", types=["holds"]))) == [("thing:b", 1)]
    assert len(run(g.neighbors("thing:a", depth=3, types=["Links", "owns"])).neighbors) == 5


def test_limit_keeps_the_nearest_and_reports_truncation():
    g = graph()
    cut = run(g.neighbors("thing:a", depth=4, limit=3))
    assert reached(cut) == [("thing:b", 1), ("thing:c", 1), ("thing:f", 1)]
    assert cut.truncated is True
    assert all(r.from_entity != "thing:d" and r.to_entity != "thing:d" for r in cut.relations)
    whole = run(g.neighbors("thing:a", depth=4, limit=5))
    assert [e for e, _ in reached(whole)] == ["thing:b", "thing:c", "thing:f", "thing:d", "thing:e"]
    assert whole.truncated is False


def test_shortest_path_breaks_ties_on_the_lowest_ids():
    g = graph()
    path = run(g.find_path("thing:f", "thing:e"))
    assert path.found is True
    assert (path.start.id, path.end.id) == ("thing:f", "thing:e")
    assert steps(path) == [
        ("relation:fa", "out", "thing:a"),
        ("relation:ab", "out", "thing:b"),
        ("relation:bd", "out", "thing:d"),
        ("relation:de", "out", "thing:e"),
    ]
    back = run(g.find_path("thing:e", "thing:f"))
    assert [s.direction for s in back.steps] == ["in"] * 4
    assert [s.entity.id for s in back.steps] == ["thing:d", "thing:b", "thing:a", "thing:f"]
    same = run(g.find_path("thing:a", "thing:a"))
    assert (same.found, same.steps) == (True, [])


def test_no_path_within_the_bounds():
    g = graph()
    run(g.entities.create("Island", "Thing"))
    for result in (
        run(g.find_path("thing:a", "thing:island")),
        run(g.find_path("thing:e", "thing:a", direction="out")),
        run(g.find_path("thing:f", "thing:e", max_depth=3)),
        run(g.find_path("thing:f", "thing:e", types=["OWNS"])),
    ):
        assert (result.found, result.steps) == (False, [])
    assert run(g.find_path("thing:e", "thing:f", direction="in")).found is True


def test_as_of_walks_the_relations_valid_then():
    g = employment_graph("nav", contradiction="supersede")
    run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    before = instant()
    run(g.relations.create("person:ann", "WORKS_AT", "company:globex"))
    after = instant()
    assert reached(run(g.neighbors("person:ann", as_of=before))) == [("company:acme", 1)]
    assert reached(run(g.neighbors("person:ann", as_of=after))) == [("company:globex", 1)]
    assert reached(run(g.neighbors("person:ann"))) == [("company:globex", 1)]
    assert reached(run(g.neighbors("person:ann", known_at=before))) == [("company:acme", 1)]
    assert run(g.find_path("person:ann", "company:acme", as_of=before)).found is True
    assert run(g.find_path("person:ann", "company:acme", as_of=after)).found is False
    assert run(g.find_path("person:ann", "company:acme")).found is False


def test_missing_and_deleted_entities():
    g = graph()
    with pytest.raises(NotFoundError, match="Entity 'thing:zed' does not exist"):
        run(g.neighbors("thing:zed"))
    with pytest.raises(NotFoundError, match="Entity 'thing:zed' does not exist"):
        run(g.find_path("thing:zed", "thing:a"))
    with pytest.raises(NotFoundError, match="Entity 'thing:zed' does not exist"):
        run(g.find_path("thing:a", "thing:zed"))
    run(g.entities.delete("thing:d"))
    assert reached(run(g.neighbors("thing:b", depth=4, direction="out"))) == []
    assert run(g.find_path("thing:a", "thing:e")).found is False
    with pytest.raises(NotFoundError):
        run(g.neighbors("thing:d"))


def test_arguments_are_validated():
    g = graph()
    for call, message in (
        (g.neighbors("thing:a", depth=0), "depth must be between 1 and 4, got 0"),
        (g.neighbors("thing:a", depth=True), "depth must be an integer"),
        (g.neighbors("thing:a", direction="up"), "direction must be one of out, in, both, got 'up'"),
        (g.neighbors("thing:a", types="LINKS"), "types must be a list of strings"),
        (g.neighbors("thing:a", types=[]), "types must name at least one relation type"),
        (g.neighbors("thing:a", limit=0), "limit must be >= 1, got 0"),
        (g.neighbors("a"), "entity id must be 'type:name'"),
        (g.find_path("thing:a", "thing:b", max_depth=5), "max_depth must be between 1 and 4, got 5"),
        (g.find_path("thing:a", "thing:b", as_of="soon"), "invalid as_of"),
        (g.check_answerable("q", depth=5), "depth must be between 1 and 4, got 5"),
        (g.check_answerable("q", depth=0), "depth must be between 1 and 4, got 0"),
        (
            g.check_answerable("q", terms=[f"t{i}" for i in range(1001)]),
            "terms must name at most 1000 phrases, got 1001",
        ),
        (
            g.check_answerable("q", terms=["x" * 501]),
            r"a term is too long \(501 characters\); keep terms at most 500 characters",
        ),
    ):
        with pytest.raises(ValidationError, match=message):
            run(call)
    assert run(g.check_answerable("q", terms=["🚀" * 500])).missing == ["🚀" * 500]
    with pytest.raises(
        ValidationError, match=r"a term is too long \(501 characters\); keep terms at most 500 characters"
    ):
        run(g.check_answerable("q", terms=["🚀" * 501]))


def test_term_links_skips_walks_for_a_single_term(monkeypatch):
    calls = []
    real = retrieval._reach_set

    def counting(*args, **kwargs):
        calls.append(args)
        return real(*args, **kwargs)

    monkeypatch.setattr(retrieval, "_reach_set", counting)
    adjacency = {"thing:a": {"thing:b"}, "thing:b": {"thing:a"}}
    assert retrieval._term_links({"a": {"thing:a"}}, adjacency, 3, set()) == ([], [], None)
    assert calls == []
    assert retrieval._term_links({"a": {"thing:a"}, "b": {"thing:a"}}, adjacency, 3, set()) == ([], [], 0)
    assert len(calls) == 1


def test_sync_client_navigates():
    with SyncSelfGraph(make_store(), namespace=unique_ns("nav-sync")) as g:
        g.insert.facts(facts())
        assert [n.entity.id for n in g.neighbors("thing:d", direction="in").neighbors] == ["thing:b", "thing:c"]
        assert g.find_path("thing:a", "thing:d").steps[0].entity.id == "thing:b"


def test_cli_neighbors_and_path(capsys, tmp_path):
    g = graph()
    near = cli(g, ["neighbors", "thing:a", "--depth", "2", "--direction", "out", "--relation-type", "links"], capsys)
    assert [(n["entity"]["id"], n["distance"]) for n in near["neighbors"]] == [
        ("thing:b", 1),
        ("thing:c", 1),
        ("thing:d", 2),
    ]
    assert near["truncated"] is False
    assert cli(g, ["neighbors", "thing:a", "--depth", "4", "--limit", "1"], capsys)["truncated"] is True
    path = cli(g, ["path", "thing:a", "thing:e", "--max-depth", "3", "--direction", "both"], capsys)
    assert [(s["relation"]["id"], s["direction"]) for s in path["steps"]] == [
        ("relation:ab", "out"),
        ("relation:bd", "out"),
        ("relation:de", "out"),
    ]
    short = cli(g, ["path", "thing:a", "thing:e", "--max-depth", "2"], capsys)
    assert (short["end"]["id"], short["found"], short["steps"]) == ("thing:e", False, [])
    assert kuzu_main(tmp_path, "neighbors", "thing:zed") == 1
    assert "error[not_found]: Entity 'thing:zed' does not exist" in capsys.readouterr().err
    assert kuzu_main(tmp_path, "path", "thing:a", "thing:b", "--max-depth", "9") == 2
    assert "max_depth must be between 1 and 4, got 9" in capsys.readouterr().err


def test_cli_relation_type_names_the_walk_filter_and_type_warns(capsys, tmp_path):
    assert kuzu_main(tmp_path, "insert", "facts", json_file(tmp_path, "nav.json", facts())) == 0
    capsys.readouterr()
    walks = {
        "neighbors": (
            ["neighbors", "thing:a", "--direction", "out"],
            lambda r: [n["entity"]["id"] for n in r["neighbors"]],
        ),
        "path": (
            ["path", "thing:a", "thing:b", "--direction", "out"],
            lambda r: [s["relation"]["id"] for s in r["steps"]],
        ),
        "code impact": (["code", "impact", "thing:b"], lambda r: [n["entity"]["id"] for n in r["reached"]]),
    }
    expected = {"neighbors": ["thing:b"], "path": ["relation:owns"], "code impact": ["thing:a"]}
    for command, (walk, ids) in walks.items():
        assert kuzu_main(tmp_path, *walk, "--relation-type", "OWNS") == 0
        exact = capsys.readouterr()
        assert (ids(json.loads(exact.out)), exact.err) == (expected[command], "")
        assert kuzu_main(tmp_path, *walk, "--type", "OWNS") == 0
        alias = capsys.readouterr()
        assert alias.err == f"warning: {command} --type filters relation types and is deprecated; use --relation-type\n"
        assert ids(json.loads(alias.out)) == expected[command]


def test_mcp_neighbors_and_find_path():
    with mcp_session("nav-mcp") as srv:
        run(srv.insert_facts(facts()))
        near = run(srv.neighbors("thing:a", depth=2, direction="in"))
        assert [n["entity"]["id"] for n in near["neighbors"]] == ["thing:f"]
        path = run(srv.find_path("thing:f", "thing:d", types=["LINKS"], max_depth=3))
        assert [s["entity"]["id"] for s in path["steps"]] == ["thing:a", "thing:b", "thing:d"]
        assert run(srv.find_path("thing:d", "thing:f", direction="out"))["found"] is False
        with pytest.raises(NotFoundError):
            run(srv.neighbors("thing:zed"))
        with pytest.raises(ValidationError, match="invalid known_at"):
            run(srv.find_path("thing:a", "thing:b", known_at="later"))


def test_historical_navigation_rejects_endpoints_created_after_cutoff():
    g = fresh_graph("nav")
    alice = run(g.entities.create("Alice", "Person"))
    bob = run(g.entities.create("Bob", "Person"))
    carol = run(g.entities.create("Carol", "Person"))
    run(g.relations.create(bob.id, "KNOWS", carol.id, event_time="1999-06-01T00:00:00Z"))
    run(g.relations.create(alice.id, "KNOWS", bob.id))
    before = "2000-01-01T00:00:00Z"
    assert run(g.entities.get(alice.id, known_at=before)) is None
    assert run(g.entities.get(bob.id, as_of=before)) is not None
    for kw in ({"known_at": before}, {"as_of": before}):
        with pytest.raises(NotFoundError, match=f"Entity '{alice.id}' does not exist"):
            run(g.neighbors(alice.id, **kw))
        with pytest.raises(NotFoundError, match=f"Entity '{alice.id}' does not exist"):
            run(g.find_path(alice.id, alice.id, **kw))
    window = {"known_at": before, "valid_from": "1990-01-01", "valid_to": "2100-01-01"}
    with pytest.raises(NotFoundError, match=f"Entity '{alice.id}' does not exist"):
        run(g.neighbors(alice.id, **window))
    with pytest.raises(NotFoundError, match=f"Entity '{alice.id}' does not exist"):
        run(g.find_path(alice.id, bob.id, as_of=before))
    with pytest.raises(NotFoundError, match=f"Entity '{alice.id}' does not exist"):
        run(g.find_path(bob.id, alice.id, as_of=before))
    near = run(g.neighbors(bob.id, as_of=before))
    assert near.start.id == bob.id
    assert [n.entity.id for n in near.neighbors] == [carol.id]
    same_at_cutoff = run(g.find_path(bob.id, bob.id, as_of=before))
    assert same_at_cutoff.found is True
    assert same_at_cutoff.steps == []
    hist_path = run(g.find_path(bob.id, carol.id, as_of=before))
    assert hist_path.found is True
    assert [s.entity.id for s in hist_path.steps] == [carol.id]
    assert run(g.neighbors(alice.id)).start.id == alice.id
    zero_hop = run(g.find_path(alice.id, alice.id))
    assert zero_hop.found is True
    assert zero_hop.start.id == alice.id
    assert zero_hop.end.id == alice.id
    current_path = run(g.find_path(alice.id, bob.id))
    assert current_path.found is True
    assert [s.entity.id for s in current_path.steps] == [bob.id]
