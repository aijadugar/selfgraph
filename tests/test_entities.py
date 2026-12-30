import asyncio
import re
from types import SimpleNamespace

import pytest
from helpers import (
    AUTO_COMMIT,
    HYDRADB,
    create_entities,
    fresh_graph,
    make_store,
    new_graph,
    overlap_reads,
    run,
    unique_ns,
    utc,
)

from selfgraph import ConflictError, NotFoundError, StoreError, SyncSelfGraph, ValidationError, _ops, entity_id
from selfgraph._serde import L_MERGE
from selfgraph.resources._common import DEFAULT_PAGE_LIMIT, encode_cursor
from selfgraph.stores.hydradb import _MAX_WRITE_BYTES


def test_create_get_update_delete():
    g = new_graph()
    e = run(g.entities.create("HydraDB", "Company", id="company:hydradb"))
    assert e.id == "company:hydradb"
    assert e.name == "HydraDB" and e.type == "Company"
    assert e.created_at == e.updated_at

    got = run(g.entities.get("company:hydradb"))
    assert got.name == "HydraDB"

    updated = run(g.entities.update(e.id, aliases=["Hydra DB"], properties={"stage": "seed"}))
    assert updated.aliases == ["Hydra DB"]
    assert updated.properties == {"stage": "seed"}
    assert updated.updated_at >= updated.created_at

    dr = run(g.entities.delete(e.id))
    assert dr.deleted_entities == 1
    assert run(g.entities.get(e.id)) is None
    with pytest.raises(NotFoundError):
        run(g.entities.update(e.id, name="Y"))
    with pytest.raises(NotFoundError):
        run(g.entities.delete(e.id))


def test_a_blank_external_id_value_is_rejected_so_unrelated_entities_never_merge():
    g = fresh_graph("blank_xid")
    ann = run(g.entities.create("Ann Lee", "Person"))
    for bad in ({"crm": ""}, {"crm": "  "}):
        bob = {"name": "Bob Stone", "type": "Person", "external_ids": bad}
        for call in (
            lambda bad=bad: g.entities.create("Bob Stone", "Person", external_ids=bad),
            lambda bad=bad: g.entities.update(ann.id, external_ids=bad),
            lambda bob=bob: g.insert.facts({"entities": [bob]}),
        ):
            with pytest.raises(ValidationError, match="^external_ids values cannot be empty or whitespace$") as err:
                run(call())
            assert (err.value.code, err.value.field) == ("invalid_argument", "external_ids")
    stored = run(g.entities.list()).items
    assert [(e.id, e.aliases, e.external_ids) for e in stored] == [(ann.id, [], {})]
    assert run(g.entities.merges(ann.id)).items == []


def test_list_filters_and_pagination():
    g = new_graph()
    for i in range(3):
        run(g.entities.create(f"P{i}", "Person", id=f"person:p{i}"))
    run(g.entities.create("Co", "Company", id="company:co"))

    page = run(g.entities.list(type="Person", limit=2))
    assert len(page.items) == 2
    assert page.next_cursor is not None
    page2 = run(g.entities.list(type="Person", cursor=page.next_cursor, limit=2))
    assert len(page2.items) == 1
    assert page2.next_cursor is None

    by_name = run(g.entities.list(name="Co"))
    assert [e.id for e in by_name.items] == ["company:co"]


def test_update_rejects_unknown_options_and_type_changes_but_keeps_a_case_only_type():
    g = fresh_graph("ent")
    run(g.entities.create("Jane Doe", "Person"))
    with pytest.raises(
        ValidationError, match=r"^unknown option 'nmae' for entities.update; did you mean 'name'\? \(valid options: "
    ):
        run(g.entities.update("person:jane-doe", nmae="Jane"))
    with pytest.raises(ValidationError, match=r"^type is part of the id 'person:jane-doe'; use entities.retype"):
        run(g.entities.update("person:jane-doe", type="Human"))
    assert run(g.entities.update("person:jane-doe", type="person")).type == "Person"
    assert run(g.entities.update("person:jane-doe", type=" PERSON ")).type == "Person"
    run(g.entities.create("Bob", "person"))
    s = new_graph(namespace=g.namespace, schema={"entities": [{"name": "Person"}]})
    assert run(s.entities.update("person:bob", type="PERSON")).type == "Person"


def test_insert_keeps_the_stored_type_when_only_its_case_differs():
    g = fresh_graph("ent")
    ibm = {"type": "Company", "name": "International Business Machines", "aliases": ["IBM"]}
    first = run(g.insert.facts({"entities": [ibm, {"type": "COMPANY", "name": "International Business Machines"}]}))
    assert [e.type for e in first.entities] == ["Company"]
    again = run(g.insert.facts({"entities": [{"type": "company", "name": "International Business Machines"}]}))
    assert (again.entities[0].type, again.entities[0].updated_at) == ("Company", first.entities[0].updated_at)
    run(g.insert.facts({"entities": [{"type": "Company", "name": "IBM"}]}))
    assert [(e.id, e.type) for e in run(g.entities.list()).items] == [
        ("company:international-business-machines", "Company")
    ]
    run(g.entities.create("Bob", "person"))
    s = new_graph(namespace=g.namespace, schema={"entities": [{"name": "Person"}]})
    assert run(s.insert.facts({"entities": [{"type": "person", "name": "Bob"}]})).entities[0].type == "Person"


@pytest.mark.parametrize(("name", "type"), [("İ\u0327", "Person"), ("Ada", "İ\u0327")])
def test_an_entity_named_with_a_dotted_capital_i_and_a_cedilla_is_found_by_its_id(name, type):
    g = fresh_graph()
    e = run(g.entities.create(name, type))
    assert run(g.entities.get(e.id)).id == e.id
    assert run(g.entities.update(e.id, properties={"k": 1})).properties == {"k": 1}
    rel = run(g.relations.create(e.id, "KNOWS", e.id))
    assert (rel.from_entity, rel.to_entity) == (e.id, e.id)
    assert [x.id for x in run(g.insert.facts({"entities": [{"type": type, "name": name}]})).entities] == [e.id]
    assert run(g.entities.delete(e.id)).deleted_entities == 1
    assert run(g.entities.get(e.id)) is None


def test_explicit_ids_are_canonical_on_every_input_path():
    g = new_graph()
    t = run(g.entities.create("X", "T", id="T:X"))
    assert t.id == "t:x"
    with pytest.raises(ConflictError):
        run(g.entities.create("X", "T", id="t:X"))
    assert run(g.entities.get("T:x")).id == "t:x"
    assert run(g.entities.update("T:X", properties={"k": 1})).properties == {"k": 1}
    assert run(g.entities.evidence("T:X")).items == []
    assert run(g.entities.merges("T:X")).items == []
    run(g.entities.create("Y", "T", id="t:y"))
    rel = run(g.relations.create("T:X", "KNOWS", "T:Y"))
    assert (rel.from_entity, rel.to_entity) == ("t:x", "t:y")
    assert [r.id for r in run(g.relations.list(from_entity="T:X")).items] == [rel.id]
    pref = run(g.preferences.create("T:X", "likes", "T:Y", about_entity="T:Y"))
    assert (pref.subject_entity, pref.value_entity, pref.about_entity) == ("t:x", "t:y", "t:y")
    assert [p.id for p in run(g.preferences.list(subject_entity="T:X")).items] == [pref.id]
    dec = run(g.decisions.create("Pick", steps=[rel.id], actor_entity="T:X", alternative_entities=["T:Y"]))
    assert (dec.actor_entity, dec.alternative_entities) == ("t:x", ["t:y"])
    assert [d.id for d in run(g.decisions.list(actor_entity="T:X")).items] == [dec.id]
    res = run(
        g.insert.facts(
            {
                "entities": [{"id": "Person:Jane Doe", "type": "Person", "name": "Jane Doe"}],
                "relations": [{"from_entity": "PERSON:Jane Doe", "type": "KNOWS", "to_entity": "T:X"}],
            }
        )
    )
    assert [e.id for e in res.entities] == ["person:jane-doe"]
    assert [(r.from_entity, r.to_entity) for r in res.relations] == [("person:jane-doe", "t:x")]
    assert run(g.entities.delete("T:X")).deleted_entities == 1
    assert run(g.entities.get("t:x")) is None


def test_property_values_and_keys_are_checked_and_null_clears_a_key():
    g = fresh_graph("ent")
    e = run(g.entities.create("Ann", "Person", properties={"m": 1, "gone": None}))
    assert e.properties == {"m": 1}
    e = run(g.entities.update(e.id, properties={"m": None, "n": 2}))
    assert e.properties == {"n": 2}
    run(g.entities.create("Acme", "Company"))
    rel = run(g.relations.create(e.id, "WORKS_AT", "company:acme", properties={"a": 1, "b": None}))
    assert rel.properties == {"a": 1}
    rel = run(g.relations.update(rel.id, set_properties={"a": None, "c": 3}))
    assert (rel.properties, rel.revision) == ({"c": 3}, 2)
    assert run(g.relations.update(rel.id, remove_properties=["x"])).revision == 2
    pref = run(g.preferences.create(e.id, "employer", "company:acme", properties={"x": 1, "y": None}))
    assert pref.properties == {"x": 1}
    assert run(g.preferences.update(pref.id, properties={"x": None})).properties == {}

    assert run(g.entities.create("Max", "Person", properties={"n": 2**53 - 1})).properties == {"n": 2**53 - 1}
    with pytest.raises(ValidationError, match=r"integer is outside the safe range; store 'n' as a string"):
        run(g.entities.create("Bob", "Person", properties={"n": 2**53 + 1}))
    with pytest.raises(ValidationError, match="outside the safe range"):
        run(g.entities.update("person:ann", properties={"deep": [-(2**60)]}))
    with pytest.raises(ValidationError, match="outside the safe range"):
        run(g.insert.text("Ann met Bob.", source_id="s", metadata={"n": 2**64}))
    with pytest.raises(ValidationError, match=r"properties integer is outside the safe range; store 'p' as a string"):
        run(g.entities.create("Huge", "Person", properties={"p": 1e21}))
    with pytest.raises(ValidationError, match="outside the safe range"):
        run(g.entities.create("HugeNeg", "Person", properties={"p": -1e20}))
    assert len(run(g.entities.list(limit=5.0)).items) >= 1
    with pytest.raises(ValidationError, match="cannot hold Date values; use an ISO 8601 string"):
        run(g.entities.create("Cy", "Person", properties={"at": utc(2024)}))
    with pytest.raises(ValidationError, match="cannot hold Date values"):
        run(g.relations.create("person:ann", "R", "person:ann", properties={"at": utc(2024)}))

    for bad in ({"": 1}, {"  ": 2}):
        with pytest.raises(ValidationError, match="properties keys cannot be empty or whitespace"):
            run(g.entities.create("A", "T", properties=bad))
    for bad in ({"": "v"}, {"  ": "v"}):
        with pytest.raises(ValidationError, match="external_ids keys cannot be empty or whitespace") as bad_key:
            run(g.entities.create("B", "T", external_ids=bad))
        assert bad_key.value.field == "external_ids"
        with pytest.raises(ValidationError, match="external_ids keys cannot be empty or whitespace"):
            run(g.entities.update(e.id, external_ids=bad))
    with pytest.raises(ValidationError, match="properties keys cannot be empty"):
        bad_rel = {"from_entity": e.id, "type": "R", "to_entity": e.id, "properties": {" ": 1}}
        run(g.insert.facts({"relations": [bad_rel]}))
    with pytest.raises(ValidationError, match="set_properties keys cannot be empty"):
        run(g.relations.update(rel.id, set_properties={"": 1}))
    with pytest.raises(ValidationError, match="metadata keys cannot be empty"):
        run(g.insert.text("A met B.", source_id="s", metadata={" ": "x"}))
    assert run(g.entities.get(e.id)).properties == {"n": 2}


def test_entity_types_and_ids_are_validated():
    g = fresh_graph("ent")
    with pytest.raises(ValidationError, match="entity type 'Per:son' cannot contain ':'"):
        run(g.entities.create("A", "Per:son"))
    with pytest.raises(ValidationError, match="cannot contain ':'"):
        run(g.insert.facts({"entities": [{"type": "Per:son", "name": "A"}]}))
    with pytest.raises(ValidationError, match="can only contain letters, digits, spaces"):
        run(g.entities.create("X", "bad type!"))
    with pytest.raises(ValidationError):
        run(g.entities.create("NoType", ""))
    assert run(g.entities.create("Zoë", "Café Owner_v2.1-b")).type == "Café Owner_v2.1-b"
    calls = (
        g.entities.get,
        g.entities.delete,
        g.entities.evidence,
        g.entities.merges,
        lambda eid: g.entities.update(eid, name="X"),
    )
    for call in calls:
        with pytest.raises(
            ValidationError,
            match=r"^entity id must be 'type:name', e.g. 'person:jane', got 'nocolon'; to look one up by name, "
            r"use entities.find$",
        ):
            run(call("nocolon"))


def test_the_type_filter_ignores_case_and_follows_schema_aliases():
    g = fresh_graph("ent")
    create_entities(g, "Person:Ann", "PERSON:Bob", "human:Cy", "Company:Acme")
    assert [e.id for e in run(g.entities.list(type="person")).items] == ["person:ann", "person:bob"]
    first = run(g.entities.list(type="pErSoN", limit=1))
    assert [e.id for e in first.items] == ["person:ann"]
    assert [e.id for e in run(g.entities.list(type="pErSoN", cursor=first.next_cursor, limit=1)).items] == [
        "person:bob"
    ]
    assert run(g.entities.list(type="Person", name="ann")).items == []
    schema = {"entities": [{"name": "Person", "aliases": ["Human"]}, {"name": "Company"}]}
    s = new_graph(namespace=g.namespace, schema=schema)
    expected = ["human:cy", "person:ann", "person:bob"]
    for given in ("person", "HUMAN"):
        assert [e.id for e in run(s.entities.list(type=given)).items] == expected


def test_the_type_filter_includes_schema_subtypes_and_pages_across_them():
    staff = [
        {"name": "Person", "aliases": ["Human"]},
        {"name": "Manager", "aliases": ["Boss"], "parent": "Person"},
        {"name": "Director", "parent": "Manager"},
        {"name": "Company"},
    ]
    g = fresh_graph("ent", schema={"entities": staff})
    create_entities(g, "Person:Zoe", "Manager:Ann", "Director:Bea", "Company:Acme")
    for given in ("Person", "human"):
        assert _page_ids(g, given) == ["director:bea", "manager:ann", "person:zoe"]
    assert _page_ids(g, "boss") == ["director:bea", "manager:ann"]
    assert _page_ids(g, "Director") == ["director:bea"]


def test_a_filtered_list_pages_by_keyset_not_offset(monkeypatch):
    g = fresh_graph("entpaging")
    run(
        g.insert.facts(
            {
                "entities": (
                    [{"type": "Person", "name": f"Person {i}"} for i in range(1200)]
                    + [{"type": "Rare", "name": f"Rare {i}"} for i in range(3)]
                )
            }
        )
    )
    skips = []
    real = g.store.match_nodes

    async def counting(ns, label, **kwargs):
        if kwargs.get("skip"):
            skips.append(label)
        return await real(ns, label, **kwargs)

    monkeypatch.setattr(g.store, "match_nodes", counting)
    assert [e.id for e in run(g.entities.list(type="Rare")).items] == ["rare:rare-0", "rare:rare-1", "rare:rare-2"]
    assert skips == []


def _page_ids(graph, type):
    seen, cursor = [], None
    while True:
        page = run(graph.entities.list(type=type, cursor=cursor, limit=1))
        seen += [e.id for e in page.items]
        if page.next_cursor is None:
            return seen
        cursor = page.next_cursor


def test_a_type_filter_reads_only_the_entities_near_its_type(monkeypatch):
    g = fresh_graph("entseek")
    spelled = (
        ("Org", "A"),
        ("Org Team", "B"),
        ("Org", "C"),
        ("Straße", "Ann"),
        ("STRASSE", "Bob"),
        ("Strasse X", "Cy"),
    )
    facts = {
        "entities": [{"type": "Company", "name": f"C {i}"} for i in range(1200)]
        + [{"type": t, "name": n} for t, n in spelled],
        "relations": [{"from_entity": "company:c-0", "type": "OWNS", "to_entity": "company:zz-ghost"}],
    }
    run(g.insert.facts(facts, placeholders=True))
    read, calls = [], []
    real = g.store.match_nodes

    async def counting(ns, label, **kwargs):
        rows = await real(ns, label, **kwargs)
        read.extend(rows)
        calls.append(label)
        return rows

    monkeypatch.setattr(g.store, "match_nodes", counting)
    first = run(anext(aiter(g.entities.iterate(type="org"))))
    assert first.id == "org:a"
    assert len(read) <= DEFAULT_PAGE_LIMIT + 1
    calls.clear()
    page = run(g.entities.list(type="company", placeholder=True, limit=2))
    assert [e.id for e in page.items] == ["company:zz-ghost"]
    assert len(calls) <= 20
    assert _page_ids(g, "strasse") == ["strasse:bob", "straße:ann"]
    s = new_graph(namespace=g.namespace, schema={"entities": [{"name": "Org", "aliases": ["Org Team"]}]})
    assert _page_ids(s, "org") == ["org-team:b", "org:a", "org:c"]


def test_an_explicit_id_must_carry_the_entity_type():
    g = fresh_graph("ent")
    message = "id 'company:x' does not match type 'Person' (expected prefix 'person:')"
    with pytest.raises(ValidationError, match=re.escape(message)):
        run(g.entities.create("X", "Person", id="company:x"))
    with pytest.raises(ValidationError, match=re.escape("id 'company:zzz' does not match type 'Person'")):
        run(g.insert.facts({"entities": [{"id": "company:zzz", "type": "Person", "name": "Z"}]}))
    assert run(g.entities.create("X", "Big Co", id="Big Co:x")).id == "big-co:x"
    s = fresh_graph("ent", schema={"entities": [{"name": "Company", "aliases": ["org"]}]})
    assert run(s.entities.create("Acme", "org", id="company:acme")).type == "Company"
    assert run(s.entities.create("Beta", "Company", id="ORG:Beta")).id == "company:beta"
    result = run(
        s.insert.facts(
            {
                "entities": [
                    {"id": "org:acme", "type": "org", "name": "Acme"},
                    {"id": "org:gamma", "type": "Company", "name": "Gamma"},
                ],
                "relations": [{"from_entity": "org:gamma", "type": "OWNS", "to_entity": "org:acme"}],
            }
        )
    )
    assert sorted(e.id for e in result.entities) == ["company:acme", "company:gamma"]
    assert result.relations[0].from_entity == "company:gamma" and result.relations[0].to_entity == "company:acme"
    with pytest.raises(ValidationError, match=re.escape("(expected prefix 'company:')")):
        run(s.insert.facts({"entities": [{"id": "person:acme", "type": "org", "name": "Acme"}]}))
    with pytest.raises(ValidationError, match=re.escape("(expected prefix 'company:')")):
        run(s.entities.create("Acme", "org", id="person:acme"))


def test_aliases_are_trimmed_and_an_alias_equal_to_the_name_is_dropped():
    g = fresh_graph("ent")
    e = run(g.entities.create("Jane Doe", "Person", aliases=["jane doe", " JANE DOE ", "JD"]))
    assert e.aliases == ["JD"]
    assert run(g.entities.update(e.id, aliases=["Jane Doe", "Janie"])).aliases == ["JD", "Janie"]
    assert run(g.entities.update(e.id, name="JD")).aliases == ["Janie", "Jane Doe"]
    ent = run(g.entities.create("Ann", "Person", aliases=[" Other", "Other ", "\u0041nnie\u0301 ", "  ", " ann "]))
    assert ent.aliases == ["Other", "Annié"]
    assert run(g.entities.update(ent.id, aliases=[" More "], remove_aliases=[" Other "])).aliases == ["Annié", "More"]


def test_aliases_that_differ_only_in_case_are_kept_once_preferring_a_capital():
    g = fresh_graph("ent")
    assert run(g.entities.create("Bob", "Person", aliases=["ZZ", "zz", "Zz"])).aliases == ["ZZ"]
    assert run(g.entities.create("Ann", "Person", aliases=["zz", "Zz", "ZZ", "yy"])).aliases == ["Zz", "yy"]
    assert run(g.entities.update("person:ann", aliases=["YY"])).aliases == ["Zz", "YY"]


@pytest.mark.parametrize("kind", ["entities", "relations", "preferences", "decisions"])
def test_iterate_survives_deletes_between_pages(kind):
    g = fresh_graph("ent")
    create_entities(g, *(f"T:{c}" for c in "abcdefg"), "Hub:Hub")
    for c in "abcdefg":
        if kind == "relations":
            run(g.relations.create("hub:hub", "LINKS", f"t:{c}"))
        elif kind == "preferences":
            run(g.preferences.create("hub:hub", f"k{c}", f"t:{c}"))
        elif kind == "decisions":
            run(g.decisions.create(f"Decide {c}"))
    resource = getattr(g, kind)

    async def drain():
        seen = []
        async for item in resource.iterate(limit=2):
            seen.append(item.id)
            if kind != "entities" or item.id.startswith("t:"):
                await resource.delete(item.id)
        return seen

    seen = run(drain())
    assert len(seen) == len(set(seen)) == (8 if kind == "entities" else 7)
    assert run(resource.list()).items == ([] if kind != "entities" else [run(g.entities.get("hub:hub"))])


def test_every_list_rejects_a_cursor_it_did_not_write():
    g = fresh_graph("cur")
    create_entities(g, "Person:Ann", "Person:Bob", "Person:Cy")
    rel = run(g.relations.create("person:ann", "KNOWS", "person:bob"))
    page = run(g.entities.list(limit=1))
    assert [e.id for e in run(g.entities.list(cursor=page.next_cursor)).items] == ["person:bob", "person:cy"]
    offset, decision_key = encode_cursor(1), encode_cursor("decision:x")
    lists = (
        (lambda c: g.entities.list(cursor=c), offset),
        (lambda c: g.entities.evidence("person:ann", cursor=c), page.next_cursor),
        (lambda c: g.entities.merges("person:ann", cursor=c), page.next_cursor),
        (lambda c: g.relations.list(cursor=c), decision_key),
        (lambda c: g.relations.evidence(rel.id, cursor=c), decision_key),
        (lambda c: g.decisions.list(cursor=c), page.next_cursor),
        (lambda c: g.preferences.list(cursor=c), decision_key),
    )
    for list_fn, foreign in lists:
        for bad in ("", "AAAA", "garbage", "MQ", "MQ==\n", "cGVyc29uOmFubg", foreign):
            with pytest.raises(ValidationError, match="^invalid cursor "):
                run(list_fn(bad))


def test_a_cursor_reused_with_other_filters_is_rejected():
    g = fresh_graph("cur-filters")
    for i in range(3):
        create_entities(g, f"Company:Co{i}", f"Person:P{i}")
    run(g.relations.create("person:p0", "KNOWS", "person:p1"))
    run(g.relations.create("person:p1", "KNOWS", "person:p2"))
    people = run(g.entities.list(limit=1, type="Person"))
    assert people.next_cursor == encode_cursor('["person",null,null,"person:p0"]')
    for same in ("Person", "person"):
        assert [e.id for e in run(g.entities.list(limit=1, type=same, cursor=people.next_cursor)).items] == [
            "person:p1"
        ]
    run(g.relations.create("person:p0", "KNOWS", "person:p2"))
    for i in (1, 2):
        run(g.preferences.create("person:p0", "employer", f"company:co{i}"))
        run(g.decisions.create(f"D{i}", actor_entity="person:p0"))
    known = run(g.relations.list(limit=1, type="KNOWS"))
    from_p0 = run(g.relations.list(limit=1, from_entity="person:p0"))
    prefs = run(g.preferences.list("person:p0", key="employer", stance="preference", limit=1))
    decided = run(g.decisions.list(actor_entity="person:p0", limit=1))
    create_entities(g, "Team:P0")
    named = run(g.entities.list(limit=1, name="P0"))
    equivalent = (
        lambda: g.entities.list(limit=1, name=" P0 ", cursor=named.next_cursor),
        lambda: g.relations.list(limit=1, type="knows", cursor=known.next_cursor),
        lambda: g.relations.list(limit=1, from_entity=" Person:P0", cursor=from_p0.next_cursor),
        lambda: g.preferences.list("Person:P0", key="employer", stance="preference", cursor=prefs.next_cursor),
        lambda: g.decisions.list(actor_entity="Person:P0", cursor=decided.next_cursor),
    )
    for call in equivalent:
        assert len(run(call()).items) == 1
    mismatched = (
        lambda: g.entities.list(type="Company", cursor=people.next_cursor),
        lambda: g.entities.list(type="Person", name="P2", cursor=people.next_cursor),
        lambda: g.entities.list(cursor=people.next_cursor),
        lambda: g.relations.list(type="KNOWS", include_invalidated=True, cursor=known.next_cursor),
        lambda: g.relations.list(from_entity="person:p0", type="KNOWS", cursor=known.next_cursor),
        lambda: g.preferences.list("person:p0", key="employer", stance="disinterest", cursor=prefs.next_cursor),
        lambda: g.decisions.list(actor_entity="person:p0", status="reversed", cursor=decided.next_cursor),
    )
    for call in mismatched:
        with pytest.raises(ValidationError, match=r"was returned for other filters; pass the filters of") as exc:
            run(call())
        assert (exc.value.code, exc.value.field) == ("invalid_cursor", "cursor")


def test_names_that_differ_only_in_vowel_signs_stay_separate():
    g = fresh_graph("vowel-signs")
    ram, reema = entity_id("Person", "राम"), entity_id("Person", "रीमा")
    assert ram != reema
    result = run(
        g.insert.facts(
            {
                "entities": [
                    {"type": "Person", "name": "राम"},
                    {"type": "Person", "name": "रीमा"},
                    {"type": "शहर", "name": "दिल्ली"},
                    {"type": "व्यक्ति", "name": "सीता"},
                    {"type": "City", "name": "Mumbai"},
                ],
                "relations": [
                    {"from_entity": ram, "type": "रहता है", "to_entity": entity_id("शहर", "दिल्ली")},
                    {"from_entity": reema, "type": "रहती है", "to_entity": "city:mumbai"},
                ],
            }
        )
    )
    assert result.warnings == []
    people = {e.id: e for e in run(g.entities.list(type="Person")).items}
    assert {eid: (e.name, e.aliases) for eid, e in people.items()} == {ram: ("राम", []), reema: ("रीमा", [])}
    assert run(g.entities.get("व्यक्ति:सीता")).type == "व्यक्ति"
    assert {(r.from_entity, r.type, r.to_entity) for r in run(g.relations.list()).items} == {
        (ram, "रहता_है", "शहर:दिल्ली"),
        (reema, "रहती_है", "city:mumbai"),
    }
    found = run(g.retrieve("रीमा कहाँ रहती है?"))
    assert [e.id for e in found.seeds] == [reema]
    assert "Mumbai" in found.context and "राम" not in found.context


def test_entity_and_relation_documents_over_32_kb_round_trip():
    g = fresh_graph("big")
    blob = "x" * 40_000
    run(g.entities.create("Huge", "Thing", properties={"blob": blob}))
    run(g.entities.create("Other", "Thing"))
    rel = run(g.relations.create("thing:huge", "LINKS", "thing:other", properties={"blob": blob}))
    assert run(g.entities.get("thing:huge")).properties["blob"] == blob
    assert run(g.relations.get(rel.id)).properties["blob"] == blob


@pytest.mark.skipif(not HYDRADB, reason="the Bolt message limit is HydraDB's")
def test_an_insert_larger_than_one_hydradb_message_writes_every_entity():
    g = fresh_graph("split")
    size = _MAX_WRITE_BYTES // 2 + 100_000
    blob = "x" * size
    facts = {"entities": [{"type": "Doc", "name": f"Doc {i}", "properties": {"blob": blob}} for i in range(2)]}
    run(g.insert.facts(facts))
    assert [(e.name, len(e.properties["blob"])) for e in run(g.entities.list()).items] == [
        ("Doc 0", size),
        ("Doc 1", size),
    ]


@pytest.mark.parametrize("properties", [{"__proto__": "x"}, {"nested": [{"__proto__": "x"}]}])
def test_proto_keys_are_rejected_before_writes(properties):
    g = fresh_graph("proto")
    for field, value in [("properties", properties), ("external_ids", {"__proto__": "x"})]:
        with pytest.raises(ValidationError, match="^property and external id keys cannot be '__proto__'$"):
            run(g.entities.create("Ann", "Person", **{field: value}))
        with pytest.raises(ValidationError, match="^property and external id keys cannot be '__proto__'$"):
            run(g.insert.facts({"entities": [{"type": "Person", "name": "Ann", field: value}]}))
    assert run(g.entities.list()).items == []
    good = {"constructor": "x", "prototype": "y", "value": "__proto__"}
    assert run(g.entities.create("Ann", "Person", properties=good)).properties == good


def test_update_many_updates_each_entity_and_writes_nothing_when_one_fails():
    g = fresh_graph("update-many")
    create_entities(g, "Person:Ann", "Person:Bob")
    updated = run(
        g.entities.update_many(
            [{"id": "person:ann", "properties": {"team": "core"}}, {"id": "person:bob", "aliases": ["Bobby"]}]
        )
    )
    assert [(e.id, e.properties) for e in updated] == [("person:ann", {"team": "core"}), ("person:bob", {})]
    assert "Bobby" in run(g.entities.get("person:bob")).aliases
    with pytest.raises(NotFoundError):
        run(g.entities.update_many([{"id": "person:ann", "name": "Anna"}, {"id": "person:nobody", "name": "N"}]))
    with pytest.raises(ValidationError, match="more than once"):
        run(g.entities.update_many([{"id": "person:ann", "name": "Anna"}, {"id": "person:ann", "name": "Annie"}]))
    with pytest.raises(ValidationError):
        run(g.entities.update_many([{"id": "person:ann", "colour": "red"}]))
    assert run(g.entities.get("person:ann")).name == "Ann"
    assert run(g.entities.update_many([])) == []


def test_delete_many_removes_each_entity_and_skips_unknown_ids():
    g = fresh_graph("delete-many")
    create_entities(g, "Person:Ann", "Person:Bob", "Company:Acme")
    run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    result = run(g.entities.delete_many(["person:ann", "person:bob", "person:nobody"]))
    assert (result.deleted_entities, result.deleted_relation_versions) == (2, 1)
    assert run(g.entities.get("person:ann")) is None
    assert run(g.entities.get("company:acme")) is not None
    assert run(g.entities.delete_many([])).deleted_entities == 0


def test_the_sync_client_runs_the_batch_methods():
    with SyncSelfGraph(make_store(), namespace=unique_ns("many-sync")) as g:
        g.entities.create("Ann", "Person")
        assert [e.name for e in g.entities.update_many([{"id": "person:ann", "name": "Anna"}])] == ["Anna"]
        assert g.entities.delete_many(["person:ann"]).deleted_entities == 1


def test_parallel_reads_wait_for_the_whole_group_before_raising_a_failure():
    async def go():
        release = asyncio.Event()
        slow_done = False

        async def fail():
            raise StoreError("read failed")

        async def slow():
            nonlocal slow_done
            await release.wait()
            slow_done = True
            return "ok"

        runner = SimpleNamespace(parallel_reads=4)
        task = asyncio.ensure_future(_ops._reads(runner, fail, slow))
        await asyncio.sleep(0.05)
        assert not task.done()
        assert not slow_done
        release.set()
        with pytest.raises(StoreError, match="read failed"):
            await task
        assert slow_done

    run(go())


def test_preferences_about_returns_current_edges_in_id_order():
    async def go():
        async def nodes(ns, label, **kwargs):
            return [{"id": "profile:p1"}]

        async def edges(ns, **kwargs):
            return [
                {
                    "from_id": "profile:p1",
                    "to_id": "person:x",
                    "type": "VALUES",
                    "props": {"id": "preference:z", "about_entity": "person:x"},
                },
                {
                    "from_id": "profile:p1",
                    "to_id": "person:x",
                    "type": "VALUES",
                    "props": {"id": "preference:a", "about_entity": "person:x"},
                },
            ]

        runner = SimpleNamespace(match_nodes=nodes, match_edges=edges)
        got = await _ops._preferences_about(runner, "ns", {"person:x", "person:y"})
        assert [e["props"]["id"] for e in got] == ["preference:a", "preference:z"]

    run(go())


@pytest.mark.skipif(not AUTO_COMMIT, reason="the store is patched in place, which a Bolt transaction does not use")
def test_an_entity_update_reads_its_merge_records_with_the_entity_where_the_store_overlaps_reads(monkeypatch):
    g = fresh_graph("update_overlap")
    create_entities(g, "Company:Acme", "Company:Acme Widgets")
    run(g.entities.merge("company:acme", "company:acme-widgets"))
    reads = overlap_reads(monkeypatch, g.store, "match_nodes")
    updated = run(g.entities.update("company:acme", aliases=["Acme Widgets"], properties={"hq": "SF"}))
    assert reads["peak"] == 2
    assert [args[1] for _, args in reads["calls"]] == ["Entity", L_MERGE, "Evidence"]
    assert (updated.aliases, updated.properties) == (["Acme Widgets"], {"hq": "SF"})
    [merge] = run(g.entities.merges("company:acme")).items
    run(g.entities.unmerge(merge.id))
    assert run(g.entities.get("company:acme")).aliases == ["Acme Widgets"]


@pytest.mark.skipif(not AUTO_COMMIT, reason="the store is patched in place, which a Bolt transaction does not use")
def test_a_missing_entity_still_raises_not_found_when_the_merge_read_beside_it_fails(monkeypatch):
    g = fresh_graph("update_overlap_missing")
    create_entities(g, "Person:Ann")
    match = g.store.match_nodes

    async def failing(ns, label, **kwargs):
        if label == L_MERGE:
            raise StoreError("merge read failed")
        return await match(ns, label, **kwargs)

    monkeypatch.setattr(g.store, "match_nodes", failing)
    reads = overlap_reads(monkeypatch, g.store, "match_nodes")
    with pytest.raises(NotFoundError, match="person:anne"):
        run(g.entities.update("person:anne", name="Anne"))
    assert ("match_nodes", L_MERGE) in [(name, args[1]) for name, args in reads["calls"]]
    with pytest.raises(StoreError, match="merge read failed"):
        run(g.entities.update("person:ann", name="Anna"))
    assert run(g.entities.get("person:ann")).name == "Ann"


def test_1437_a_rename_keeps_the_old_name_as_an_alias_and_warns_on_a_taken_name():
    g = fresh_graph("ent")
    run(
        g.insert.facts(
            {
                "entities": [
                    {"type": "Company", "name": "Twitter"},
                    {"type": "Person", "name": "Jack"},
                    {"type": "Person", "name": "Ann"},
                    {"type": "Person", "name": "Bob"},
                ],
                "relations": [{"from_entity": "person:jack", "type": "FOUNDED", "to_entity": "company:twitter"}],
            }
        )
    )
    x = run(g.entities.update("company:twitter", name="X"))
    assert (x.name, x.aliases, x.warnings) == ("X", ["Twitter"], [])
    assert run(g.retrieve("who founded Twitter")).reason is None
    assert [h.id for h in run(g.search("Twitter")).hits] == ["company:twitter"]
    assert run(g.entities.update("company:twitter", name="Twitter", remove_aliases=["X"])).aliases == []
    ann = run(g.entities.update("person:ann", name="Bob"))
    assert ann.aliases == ["Ann"]
    assert [(w.code, w.message) for w in ann.warnings] == [
        (
            "duplicate_name",
            "entity 'person:ann' was renamed to 'Bob', the name of 'person:bob' of the same type; a lookup by that "
            "name finds both",
        )
    ]
    assert run(g.entities.update("person:ann", properties={"age": 30})).warnings == []
    [jack] = run(g.entities.update_many([{"id": "person:jack", "name": "Ann"}]))
    assert (jack.aliases, jack.warnings) == (["Jack"], [])
    holder = run(
        g.insert.facts(
            {"relations": [{"from_entity": "person:ann", "type": "KNOWS", "to_entity": "person:zoe"}]},
            placeholders=True,
        )
    )
    assert [w.code for w in holder.warnings] == ["placeholder_created"]
    assert run(g.entities.update("person:zoe", name="Zoe Lee")).aliases == []


def test_1479_swapping_names_does_not_warn_and_the_callers_alias_spelling_wins():
    g = fresh_graph("ent")
    run(
        g.insert.facts(
            {
                "entities": [
                    {"type": "Person", "name": "Ann"},
                    {"type": "Person", "name": "Bob"},
                    {"type": "Company", "name": "Twitter"},
                ]
            }
        )
    )
    swapped = run(g.entities.update_many([{"id": "person:ann", "name": "Bob"}, {"id": "person:bob", "name": "Ann"}]))
    assert [(e.name, e.aliases, e.warnings) for e in swapped] == [("Bob", ["Ann"], []), ("Ann", ["Bob"], [])]
    assert run(g.entities.update("company:twitter", name="X", aliases=["twitter"])).aliases == ["twitter"]
    with pytest.raises(ValidationError, match="unknown option 'renamed'"):
        run(g.entities.update("person:ann", name="Zed", renamed={}))


def test_1479_a_name_clash_warns_when_alias_holders_sort_first():
    g = fresh_graph("ent", resolver="exact")
    people = [
        {"type": "Person", "name": "Ann"},
        {"type": "Person", "name": "Bob"},
        {"type": "Person", "name": "Abe", "aliases": ["Bob"]},
        {"type": "Person", "name": "Abby", "aliases": ["Bob"]},
    ]
    run(g.insert.facts({"entities": people}))
    ann = run(g.entities.update("person:ann", name="Bob"))
    assert [(w.code, w.message) for w in ann.warnings] == [
        (
            "duplicate_name",
            "entity 'person:ann' was renamed to 'Bob', the name of 'person:bob' of the same type;"
            " a lookup by that name finds both",
        )
    ]
