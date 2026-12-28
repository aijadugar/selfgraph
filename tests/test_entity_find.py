import pytest
from helpers import cli, fresh_graph, kuzu_main, make_store, mcp_session, run, unique_ns

from selfgraph import SyncSelfGraph, ValidationError
from selfgraph.resolution import find_entities

PEOPLE = [
    ("Ann Lee", "Person", ["Ann", "Annie"]),
    ("Ann", "Person", []),
    ("Ann", "Company", []),
    ("Jonathan Smithers", "Person", []),
    ("Project 12", "Project", []),
]


def graph(**kwargs):
    g = fresh_graph("find", **kwargs)
    for name, etype, aliases in PEOPLE:
        run(g.entities.create(name, etype, aliases=aliases))
    return g


def found(matches):
    return [(m.entity.id, m.score, m.matched) for m in matches]


class NoKeyTable:
    def __init__(self, store):
        self._store = store

    def __getattr__(self, name):
        if name == "entities_matching":
            raise AttributeError(name)
        return getattr(self._store, name)


def test_name_and_alias_matches_ignore_case_and_rank_by_id():
    g = graph()
    assert found(run(g.entities.find("ann"))) == [
        ("company:ann", 1.0, "name"),
        ("person:ann", 1.0, "name"),
        ("person:ann-lee", 1.0, "alias"),
    ]
    assert found(run(g.entities.find("  ANNIE "))) == [("person:ann-lee", 1.0, "alias")]
    assert found(run(g.entities.find("ann", limit=1))) == [("company:ann", 1.0, "name")]
    assert run(g.entities.find("Ann Le")) == []


def test_a_declaration_comes_before_call_sites_with_its_name():
    g = fresh_graph("find-callsite")
    for i in range(12):
        run(g.entities.create("connect", "CallSite", id=f"callsite:m{i:02}.py:connect"))
    run(g.entities.create("connect", "Function", id="function:db.py:connect"))
    assert [m.entity.id for m in run(g.entities.find("connect"))][:2] == [
        "function:db.py:connect",
        "callsite:m00.py:connect",
    ]


def test_type_filter_matches_a_schema_alias():
    g = graph(schema={"entities": [{"name": "Person", "aliases": ["Human"]}, {"name": "Company"}, {"name": "Project"}]})
    assert [m.entity.id for m in run(g.entities.find("ann", type="person"))] == ["person:ann", "person:ann-lee"]
    assert [m.entity.id for m in run(g.entities.find("ann", type="Human"))] == ["person:ann", "person:ann-lee"]
    assert run(g.entities.find("ann", type="Place")) == []


def test_type_filter_includes_schema_subtypes():
    schema = {"entities": [{"name": "Party"}, {"name": "Company", "parent": "Party"}, {"name": "Person"}]}
    g = graph(schema=schema)
    expected = [("company:ann", 1.0, "name")]
    for name, fuzzy in (("Ann", False), ("Ann Inc", False), ("Ann", True)):
        assert found(run(g.entities.find(name, type="party", fuzzy=fuzzy))) == expected


def test_fuzzy_adds_similar_names_but_keeps_distinct_ones_apart():
    g = graph()
    assert run(g.entities.find("Jonathon Smithers")) == []
    (match,) = run(g.entities.find("Jonathon Smithers", fuzzy=True))
    assert (match.entity.id, match.matched) == ("person:jonathan-smithers", "similarity")
    assert 0.92 <= match.score < 1
    assert run(g.entities.find("Project 13", fuzzy=True)) == []
    assert found(run(g.entities.find("ann", fuzzy=True, type="Company"))) == [("company:ann", 1.0, "name")]


def test_deleted_entities_and_removed_keys_are_not_found():
    g = graph()
    run(g.entities.create("Gone", "Thing", aliases=["Ann"]))
    assert "thing:gone" in [m.entity.id for m in run(g.entities.find("ann"))]
    run(g.entities.delete("thing:gone"))
    assert "thing:gone" not in [m.entity.id for m in run(g.entities.find("ann"))]
    assert "thing:gone" not in [m.entity.id for m in run(g.entities.find("ann", fuzzy=True))]


def test_a_removed_alias_is_no_longer_found():
    g = graph()
    run(g.entities.update("person:ann-lee", remove_aliases=["Annie"]))
    assert run(g.entities.find("annie")) == []
    assert run(g.entities.find("annie", fuzzy=True)) == []


def test_a_store_without_a_key_table_scans_for_the_same_matches():
    g = graph()
    scanned = run(find_entities(NoKeyTable(g.store), g.namespace, "ann", type=None, fuzzy=False, limit=10))
    assert found(scanned) == found(run(g.entities.find("ann")))


def test_names_insert_merges_and_accent_free_spellings_are_found():
    g = fresh_graph("find")
    run(
        g.insert.facts(
            {"entities": [{"type": "Company", "name": "Acme Inc"}, {"type": "Person", "name": "José Müller"}]}
        )
    )
    run(g.entities.create("Zoe Muller", "Person", aliases=["Chloé"]))
    for name, kwargs in [
        ("Acme Incorporated", {"type": "Company"}),
        ("Acme Incorporated", {"type": "Company", "fuzzy": True}),
        ("Acme, Inc.", {}),
        ("Acme", {}),
    ]:
        assert found(run(g.entities.find(name, **kwargs))) == [("company:acme", 1.0, "name")]
    assert found(run(g.entities.find("josé müller"))) == [("person:josé-müller", 1.0, "name")]
    assert found(run(g.entities.find("Jose Muller"))) == [("person:josé-müller", 0.95, "name")]
    assert found(run(g.entities.find("Jose Muller", fuzzy=True)))[0] == ("person:josé-müller", 0.95, "name")
    assert found(run(g.entities.find("Zöe Müller"))) == [("person:zoe-muller", 0.95, "name")]
    assert found(run(g.entities.find("chloe"))) == [("person:zoe-muller", 0.95, "alias")]
    for name in ("Acme", "Jose Muller", "chloe"):
        scanned = run(find_entities(NoKeyTable(g.store), g.namespace, name, type=None, fuzzy=False, limit=10))
        assert found(scanned) == found(run(g.entities.find(name)))


def test_invisible_characters_are_dropped_from_stored_names_and_aliases():
    g = fresh_graph("find")
    joined = "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645"
    entities = [
        {"type": "Org", "name": "Zeta\u200bCorp", "aliases": ["Ze\u00adta\ufeff", "Z\u3164"]},
        {"type": "Org", "name": joined},
    ]
    run(g.insert.facts({"entities": entities}))
    run(g.insert.facts({"entities": [{"type": "Org", "name": "Zeta\u2060Corp"}]}))
    stored = run(g.entities.get("org:zetacorp"))
    assert (stored.name, sorted(stored.aliases)) == ("ZetaCorp", ["Z", "Zeta"])
    for name in ("ZetaCorp", "Zeta\u200bCorp"):
        assert [e.id for e in run(g.entities.list(name=name)).items] == ["org:zetacorp"]
    assert "ZetaCorp" in run(g.retrieve("ZetaCorp")).context
    assert [e.name for e in run(g.entities.list(name=joined)).items] == [joined]


def test_writing_an_older_entity_again_cleans_its_stored_name():
    g = fresh_graph("find")
    run(g.entities.create("Alice", "Person"))
    changes = {
        "same": lambda n: g.insert.facts({"entities": [{"type": "Org", "name": f"{n}\u200bCorp"}]}),
        "plain": lambda n: g.insert.facts({"entities": [{"type": "Org", "name": f"{n}Corp"}]}),
        "update": lambda n: g.entities.update(f"org:{n}corp", properties={"size": 1}),
    }
    for name, write in changes.items():
        eid = f"org:{name}corp"
        run(g.entities.create(f"{name}Corp", "Org"))
        fact = {"from_entity": "person:alice", "to_entity": eid, "type": "RUNS"}
        rid = run(g.relations.create(**fact)).id
        run(g.relations.certify(rid, by="ann"))
        node = run(g.store.get_node(g.namespace, "Entity", eid))
        run(g.store.upsert_node(g.namespace, "Entity", eid, {**node, "name": f"{name}\u200bCorp"}, extra_label="Org"))
        assert run(g.entities.list(name=f"{name}Corp")).items == []
        run(write(name))
        (stored,) = run(g.entities.list(name=f"{name}Corp")).items
        assert (stored.id, stored.name, stored.aliases) == (eid, f"{name}Corp", [])


def test_the_combining_grapheme_joiner_stays_in_a_stored_name_but_not_in_its_id():
    g = fresh_graph("find")
    name = "\u05dc\u05b7\u034f\u05b4\u05dd"
    stored = run(g.entities.create(name, "Place"))
    assert (stored.name, stored.id) == (name, "place:\u05dc\u05b4\u05b7\u05dd")
    assert [e.id for e in run(g.entities.list(name=name)).items] == [stored.id]


def test_fuzzy_leaves_out_a_name_that_only_starts_alike():
    g = fresh_graph("find")
    for name in ("Austria", "Bank of Austria", "Microsoft"):
        run(g.entities.create(name, "Place"))
    assert run(g.entities.find("Australia", fuzzy=True)) == []
    assert run(g.entities.find("Bank of Australia", fuzzy=True)) == []
    assert [m.entity.id for m in run(g.entities.find("Microsft", fuzzy=True))] == ["place:microsoft"]


def test_external_id_matches_exactly_by_system_and_id():
    g = graph()
    run(g.entities.update("person:ann-lee", external_ids={"crm": "42", "github": "ann"}))
    run(g.entities.update("company:ann", external_ids={"crm": "42"}))
    run(g.entities.update("person:ann", external_ids={"crm": "420"}))
    assert found(run(g.entities.find(external_id={"crm": "42"}))) == [
        ("company:ann", 1.0, "external_id"),
        ("person:ann-lee", 1.0, "external_id"),
    ]
    assert [m.entity.id for m in run(g.entities.find(external_id={"crm": "42"}, type="Person"))] == ["person:ann-lee"]
    assert [m.entity.id for m in run(g.entities.find(external_id={"crm": "42"}, limit=1))] == ["company:ann"]
    assert run(g.entities.find(external_id={"CRM": "42"})) == []
    assert run(g.entities.find(external_id={"crm": "4"})) == []
    assert run(g.entities.find(external_id={"github": "Ann"})) == []
    run(g.entities.update("company:ann", external_ids={"crm": "99"}))
    assert [m.entity.id for m in run(g.entities.find(external_id={"crm": "42"}))] == ["person:ann-lee"]
    run(g.entities.delete("person:ann-lee"))
    assert run(g.entities.find(external_id={"crm": "42"})) == []
    scanned = run(
        find_entities(
            NoKeyTable(g.store), g.namespace, None, type=None, fuzzy=False, limit=10, external_id=("crm", "99")
        )
    )
    assert found(scanned) == found(run(g.entities.find(external_id={"crm": "99"})))


def test_arguments_are_validated():
    g = graph()
    for call, message in (
        (g.entities.find(" "), "name cannot be empty"),
        (g.entities.find(5), "name must be a string, got number"),
        (g.entities.find("ann", limit=0), "limit must be >= 1, got 0"),
        (g.entities.find("ann", fuzzy="yes"), "fuzzy must be a boolean, got str"),
        (g.entities.find("ann", type=5), "type filter must be a string or None"),
        (g.entities.find("ann", depth=1), "unknown option .depth. for entities.find"),
        (g.entities.find(), "pass a name or external_id"),
        (g.entities.find("ann", external_id={"crm": "42"}), "pass a name or external_id, not both"),
        (g.entities.find(external_id={}), "external_id must hold one {system: id} pair, got 0"),
        (g.entities.find(external_id={"a": "1", "b": "2"}), "external_id must hold one {system: id} pair, got 2"),
        (g.entities.find(external_id={"crm": " "}), "external_id values cannot be empty or whitespace"),
        (g.entities.find(external_id={"crm": "42"}, fuzzy=True), "fuzzy works only with a name"),
    ):
        with pytest.raises(ValidationError, match=message):
            run(call)


def test_sync_client_finds_entities():
    with SyncSelfGraph(make_store(), namespace=unique_ns("find-sync")) as g:
        g.entities.create("Ann Lee", "Person", aliases=["Ann"])
        assert [m.entity.id for m in g.entities.find("ann")] == ["person:ann-lee"]


def test_cli_entity_find(capsys, tmp_path):
    g = graph()
    hits = cli(g, ["entity", "find", "ANN", "--type", "person"], capsys)["items"]
    assert [(m["entity"]["id"], m["matched"]) for m in hits] == [("person:ann", "name"), ("person:ann-lee", "alias")]
    assert cli(g, ["entity", "find", "ann", "--limit", "1"], capsys)["items"][0]["entity"]["id"] == "company:ann"
    run(g.entities.update("person:ann", external_ids={"crm": "42"}))
    by_id = cli(g, ["entity", "find", "--external-id", "crm=42"], capsys)["items"]
    assert [(m["entity"]["id"], m["matched"]) for m in by_id] == [("person:ann", "external_id")]
    fuzzy = cli(g, ["entity", "find", "Jonathon Smithers", "--fuzzy"], capsys)["items"]
    assert [m["matched"] for m in fuzzy] == ["similarity"]
    assert kuzu_main(tmp_path, "entity", "find", "ann", "--limit", "0") == 2
    assert "limit must be >= 1, got 0" in capsys.readouterr().err


def test_mcp_find_entities():
    with mcp_session("find-mcp") as srv:
        run(srv.create_entity("Ann Lee", "Person", aliases=["Ann"]))
        run(srv.create_entity("Ann", "Company"))
        hits = run(srv.find_entities("ANN", type="person"))
        assert [(m["entity"]["id"], m["matched"]) for m in hits] == [("person:ann-lee", "alias")]
        assert len(run(srv.find_entities("Anne Lee", fuzzy=True, limit=1))) == 1
        run(srv.update_entity("company:ann", external_ids={"crm": "42"}))
        assert [m["entity"]["id"] for m in run(srv.find_entities(external_id={"crm": "42"}))] == ["company:ann"]
        with pytest.raises(ValidationError, match="name cannot be empty"):
            run(srv.find_entities(" "))
