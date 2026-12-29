import asyncio
import weakref

from helpers import fresh_graph, run


def test_shared_update_and_clear():
    graph = fresh_graph("resource-verbs")

    async def check():
        await graph.entities.create("Ada", "Person")
        await graph.entities.create("Engine", "Machine")
        relation = await graph.relations.create("person:ada", "WORKED_ON", "machine:engine")
        pref = await graph.preferences.create("person:ada", "choice", "machine:engine", strength=0.5)
        decision = await graph.decisions.create("Pick", summary="kept")
        kept = [
            (await graph.preferences.update(pref.id, strength=None, properties={"x": 1})).strength,
            (await graph.relations.update(relation.id, event_time=None, set_properties={"x": 1})).properties["x"],
            (await graph.decisions.update(decision.id, summary=None, title="Picked")).summary,
        ]
        cleared = [
            (await graph.preferences.update(pref.id, clear=["strength"])).strength,
            (await graph.relations.update(relation.id, clear=["x"])).properties.get("x"),
            (await graph.decisions.update(decision.id, clear=["summary"])).summary,
        ]
        assert kept == [0.5, 1, "kept"]
        assert cleared == [None, None, None]
        changed = await graph.relations.update(relation.id, set_properties={"a": 1, "b": 2})
        changed = await graph.relations.update(changed.id, clear=["a"], remove_properties=["b"])
        assert "a" not in changed.properties and "b" not in changed.properties
        changed = (await graph.relations.update_many([{"id": changed.id, "clear": ["flag"]}]))[0]
        assert "flag" not in changed.properties
        await graph.close()

    run(check())


_PEOPLE = {
    "entities": [*({"type": "Person", "name": n} for n in ("Ann", "Bob", "Cid")), {"type": "Org", "name": "Acme"}],
    "relations": [
        {"from_entity": "person:ann", "type": "works at", "to_entity": "org:acme"},
        {"from_entity": "person:bob", "type": "WORKS_AT", "to_entity": "org:acme"},
        {"from_entity": "person:ann", "type": "KNOWS", "to_entity": "person:bob"},
    ],
}


def test_a_list_page_iterates_over_its_items_and_has_their_length():
    graph = fresh_graph("page-iter")

    async def check():
        await graph.insert.facts(_PEOPLE, source_id="notes")
        page = await graph.entities.list(limit=3)
        assert [e.id for e in page] == [e.id for e in page.items] == ["org:acme", "person:ann", "person:bob"]
        assert len(page) == 3 and page.next_cursor is not None
        assert list(page.model_dump()) == ["items", "next_cursor"]
        await graph.close()

    run(check())


def test_count_matches_list_by_type():
    graph = fresh_graph("count-type")

    async def check():
        await graph.insert.facts(_PEOPLE, source_id="notes")
        entities = [await graph.entities.count(type=t) for t in (None, "person", "Org", "Place")]
        relations = [await graph.relations.count(type=t) for t in (None, "works at", "KNOWS", "OWNS")]
        assert entities == [4, 3, 1, 0]
        assert relations == [3, 2, 1, 0]
        await graph.close()

    run(check())


def test_count_keeps_no_item_on_a_store_without_a_catalog_read(monkeypatch):
    graph = fresh_graph("count-memory")
    alive, most = weakref.WeakSet(), []

    class Item:
        pass

    async def iterate(**filters):
        for _ in range(20):
            item = Item()
            alive.add(item)
            most.append(len(alive))
            yield item

    async def check():
        for resource in (graph.entities, graph.relations):
            monkeypatch.setattr(resource, "iterate", iterate, raising=False)
            monkeypatch.setattr(resource, "_catalog", lambda: asyncio.sleep(0))
            assert await resource.count() == 20
        await graph.close()

    run(check())
    assert max(most) <= 3


def test_get_many_reads_entities_in_the_order_given():
    graph = fresh_graph("get-many")

    async def check():
        await graph.insert.facts(_PEOPLE, source_id="notes")
        found = await graph.entities.get_many(["person:bob", "person:zed", "Person:Ann", "person:bob"])
        assert [e and e.id for e in found] == ["person:bob", None, "person:ann", "person:bob"]
        assert await graph.entities.get_many([]) == []
        await graph.close()

    run(check())
