import asyncio
import re
from collections.abc import Awaitable
from datetime import datetime, timezone
from functools import partial

import pytest
from helpers import (
    AUTO_COMMIT,
    EDGE_ID_INDEX,
    HYDRADB,
    KUZU,
    EmbeddedStore,
    as_read,
    create_entities,
    employment_graph,
    fresh_graph,
    interrupt_write,
    new_graph,
    overlap_reads,
    run,
    store_calls,
    utc,
    works_at,
)

from selfgraph import (
    ConflictError,
    NotFoundError,
    Relation,
    SelfGraph,
    StoreError,
    TransientError,
    ValidationError,
    _ops,
)
from selfgraph._serde import L_ENTITY, L_EVIDENCE
from selfgraph.stores.hydradb import _MAX_WRITE_BYTES


def seed(g):
    create_entities(g, "Person:Soham", "Company:HydraDB")


@pytest.mark.skipif(not KUZU, reason="fixed-size embedded buffer pool")
def test_relation_updates_fit_in_the_kuzu_buffer_pool(tmp_path):
    async def check():
        async with SelfGraph(EmbeddedStore(str(tmp_path / "graph.kuzu"), buffer_pool_size=64 * 1024**2)) as graph:
            await graph.insert.facts(
                {"entities": [{"type": "Person", "name": "Ann"}, {"type": "Company", "name": "Acme"}]}
            )
            relation = await graph.relations.create("person:ann", "WORKS_AT", "company:acme")
            for step in range(1, 513):
                await graph.relations.update(relation.id, set_properties={"step": step})
            history = await graph.relations.versions(relation.id, newest_first=False)
            assert [version.properties.get("step", 0) for version in history] == list(range(513))
            assert [version.revision for version in history if version.is_current] == [513]

    asyncio.run(check())


@pytest.mark.skipif(EDGE_ID_INDEX, reason="the store seeks a relation id through its own edge index")
def test_relation_by_id_reads_seek_the_source_node(monkeypatch):
    g = fresh_graph("relation_by_id")
    seed(g)
    rel = run(g.relations.create("person:soham", "WORKS_AT", "company:hydradb"))
    store, ns = g.store, g.namespace
    original = store._run
    edge_reads = []

    async def capture(query, params=None, **kwargs):
        if "]->" in query:
            edge_reads.append(query)
        return await original(query, params, **kwargs)

    monkeypatch.setattr(store, "_run", capture)
    assert run(store.get_current_edge(ns, rel.id))["from_id"] == "person:soham"
    run(store.update_current_edge(ns, rel.id, {"rank": "founder"}))
    assert [e["props"]["rank"] for e in run(store.list_edge_versions(ns, rel.id))] == ["founder"]
    assert run(store.count_edges(ns, rel.id)) == 1
    assert run(store.delete_edges(ns, rel.id)) == 1
    assert run(store.get_current_edge(ns, rel.id)) is None
    monkeypatch.setattr(store, "_run", original)
    assert edge_reads
    assert all(re.search(r"\(a:\S+ \{(pk|id):\$src", q) for q in edge_reads), edge_reads
    run(store.delete_node(ns, "Entity", "person:soham"))
    run(g.entities.create("Soham", "Person"))
    again = run(g.relations.create("person:soham", "WORKS_AT", "company:hydradb"))
    assert run(g.relations.get(again.id)).from_entity == "person:soham"


def _edge_ids_and_keys(store, ns: str) -> tuple[set[str], set[str]]:
    if isinstance(store, EmbeddedStore):
        edges = run(
            store._run("MATCH ()-[r:R]->() WHERE r.ns = $ns AND r.sid IS NOT NULL RETURN r.sid AS id", {"ns": ns})
        )
        keys = run(store._run("MATCH (e:E) RETURN e.pk AS pk"))
        return {r["id"] for r in edges.rows}, {r["pk"][len(ns) + 1 :] for r in keys.rows if r["pk"][: len(ns)] == ns}
    edges = run(store._run("MATCH ()-[r]->() WHERE r.ns = $ns AND r.id IS NOT NULL RETURN r.id AS id", {"ns": ns}))
    keys = run(store._run("MATCH (k:EdgeKey {ns: $ns}) RETURN k.id AS id", {"ns": ns}))
    return {r["id"] for r in edges.rows}, {r["id"] for r in keys.rows}


@pytest.mark.skipif(EDGE_ID_INDEX, reason="the store seeks a relation id through its own edge index")
def test_deleting_an_entity_drops_the_edge_keys_of_its_relations():
    g = fresh_graph("relation_key_delete")
    create_entities(g, "Person:A Lee", "Person:Al Lee", "Company:HydraDB")
    run(g.relations.create("person:a-lee", "WORKS_AT", "company:hydradb"))
    run(g.relations.create("person:al-lee", "KNOWS", "person:a-lee"))
    kept = run(g.relations.create("person:al-lee", "WORKS_AT", "company:hydradb"))
    merged = run(g.entities.merge("person:al-lee", "person:a-lee"))
    run(g.entities.unmerge(merged.merges[0].id))
    run(g.entities.delete("person:a-lee"))
    assert [r.id for r in run(g.relations.list()).items] == [kept.id]
    edges, keys = _edge_ids_and_keys(g.store, g.namespace)
    assert kept.id in edges
    assert keys == edges


def _drop_edge_keys(store, ns: str | None = None, id: str | None = None) -> None:
    kuzu = isinstance(store, EmbeddedStore)
    if id is None:
        run(store._run("MATCH (e:E) DELETE e" if kuzu else "MATCH (k:EdgeKey) DELETE k"))
    elif kuzu:
        run(store._run("MATCH (e:E {pk: $pk}) DELETE e", {"pk": f"{ns}\x00{id}"}))
    else:
        run(store._run("MATCH (k:EdgeKey {id: $id, ns: $ns}) DELETE k", {"id": id, "ns": ns}))


@pytest.mark.skipif(EDGE_ID_INDEX, reason="the store seeks a relation id through its own edge index")
def test_reopening_a_store_backfills_the_edge_keys_of_older_relations_once():
    g = fresh_graph("relation_key_backfill")
    create_entities(g, "Person:Soham", "Company:HydraDB", "Company:Acme")
    kept = run(g.relations.create("person:soham", "WORKS_AT", "company:hydradb"))
    gone = run(g.relations.create("person:soham", "WORKS_AT", "company:acme"))
    _drop_edge_keys(g.store)
    assert run(g.relations.get(kept.id)) is None
    again = new_graph(namespace=g.namespace)
    assert run(again.relations.get(kept.id)).from_entity == "person:soham"
    assert run(again.relations.update(kept.id, set_properties={"rank": "founder"})).properties["rank"] == "founder"
    run(again.relations.delete(gone.id))
    assert run(again.relations.get(gone.id)) is None
    edges, keys = _edge_ids_and_keys(again.store, again.namespace)
    assert kept.id in keys
    assert keys == edges
    _drop_edge_keys(again.store, again.namespace, kept.id)
    assert run(new_graph(namespace=g.namespace).relations.get(kept.id)) is None


@pytest.mark.skipif(EDGE_ID_INDEX, reason="the store seeks a relation id through its own edge index")
def test_deleting_edges_touching_a_node_by_type_drops_their_edge_keys():
    g = fresh_graph("relation_key_touching")
    seed(g)
    store, ns = g.store, g.namespace
    props = {"ns": ns, "id": "edge:touching", "revision": 1, "is_current": True}
    run(store.create_edges(ns, L_ENTITY, L_ENTITY, [("LINKS", "person:soham", "company:hydradb", props)]))
    assert _edge_ids_and_keys(store, ns) == ({"edge:touching"}, {"edge:touching"})
    run(store.delete_edges_touching_by_type(ns, L_ENTITY, "company:hydradb", "LINKS"))
    assert _edge_ids_and_keys(store, ns) == (set(), set())


def test_create_and_versions():
    g = new_graph()
    seed(g)
    r = run(
        g.relations.create(
            "person:soham", "WORKS_AT", "company:hydradb", properties={"role": "Founder"}, event_time=utc(2026, 1, 10)
        )
    )
    assert r.revision == 1 and r.is_current
    assert r.from_entity == "person:soham" and r.to_entity == "company:hydradb"
    assert r.type == "WORKS_AT"
    assert r.event_time == utc(2026, 1, 10)

    r2 = run(g.relations.update(r.id, set_properties={"role": "CEO"}, event_time=utc(2026, 6, 1)))
    assert r2.revision == 2 and r2.is_current
    assert r2.properties == {"role": "CEO"}

    current = run(g.relations.get(r.id))
    assert current.revision == 2

    history = run(g.relations.versions(r.id))
    assert [v.revision for v in history] == [2, 1]
    assert history[-1].is_current is False
    oldest_first = run(g.relations.versions(r.id, newest_first=False))
    assert [v.revision for v in oldest_first] == [1, 2]


def test_relation_versions_distinguish_json_booleans_from_numbers():
    g = new_graph()
    seed(g)
    r = run(g.relations.create("person:soham", "WORKS_AT", "company:hydradb", properties={"flags": [1]}))

    run(g.relations.update(r.id, set_properties={"flags": [1.0]}))
    run(g.relations.update(r.id, set_properties={"flags": [True]}))
    run(g.relations.update(r.id, set_properties={"flags": [True]}))
    latest, first = run(g.relations.versions(r.id))
    assert latest.revision == 2 and latest.properties["flags"][0] is True
    assert type(first.properties["flags"][0]) is int


def test_remove_properties_in_update():
    g = new_graph()
    seed(g)
    r = run(
        g.relations.create(
            "person:soham", "WORKS_AT", "company:hydradb", properties={"role": "Founder", "team": "core"}
        )
    )
    r2 = run(g.relations.update(r.id, remove_properties=["team"]))
    assert r2.properties == {"role": "Founder"}


def test_create_conflict_and_update_of_a_missing_relation():
    g = new_graph()
    seed(g)
    run(g.relations.create("person:soham", "WORKS_AT", "company:hydradb", id="relation:x"))
    with pytest.raises(ConflictError):
        run(g.relations.create("person:soham", "WORKS_AT", "company:hydradb", id="relation:x"))
    with pytest.raises(NotFoundError):
        run(g.relations.update("relation:nope", set_properties={"a": 1}))


def test_list_filters():
    g = new_graph()
    seed(g)
    create_entities(g, "Company:Neo4j")
    run(g.relations.create("person:soham", "WORKS_AT", "company:hydradb"))
    run(g.relations.create("person:soham", "LIKES", "company:neo4j"))

    by_type = run(g.relations.list(type="WORKS_AT"))
    assert len(by_type.items) == 1 and by_type.items[0].type == "WORKS_AT"

    by_to = run(g.relations.list(to_entity="company:neo4j"))
    assert len(by_to.items) == 1 and by_to.items[0].to_entity == "company:neo4j"

    by_from = run(g.relations.list(from_entity="person:soham"))
    assert len(by_from.items) == 2


def test_an_empty_type_filter_is_rejected_like_a_blank_one_instead_of_listing_every_relation():
    g = new_graph()
    seed(g)
    run(g.relations.create("person:soham", "WORKS_AT", "company:hydradb"))

    for blank in ("", " "):
        with pytest.raises(ValidationError, match="^relation type cannot be empty$"):
            run(g.relations.list(type=blank))

        async def drain(blank=blank):
            return [r async for r in g.relations.iterate(type=blank)]

        with pytest.raises(ValidationError, match="^relation type cannot be empty$"):
            run(drain())
    assert len(run(g.relations.list(type=None)).items) == 1


def test_a_type_with_a_digit_before_a_letter_reads_back_and_reinserts():
    g = new_graph()
    create_entities(g, "Thing:App", "Thing:Cluster")
    rel = run(g.relations.create("thing:app", "uses k8s", "thing:cluster"))
    assert rel.type == "USES_K8_S"
    assert [r.id for r in run(g.relations.list(type=rel.type)).items] == [rel.id]
    facts = {"relations": [{"from_entity": "thing:app", "type": "uses k8s", "to_entity": "thing:cluster"}]}
    assert [r.id for r in run(g.insert.facts(facts)).relations] == [rel.id]


def test_multiple_relations_same_endpoints():
    g = new_graph()
    seed(g)
    r1 = run(g.relations.create("person:soham", "WORKS_AT", "company:hydradb"))
    r2 = run(g.relations.create("person:soham", "FOUNDED", "company:hydradb"))
    assert r1.id != r2.id
    both = run(g.relations.list(from_entity="person:soham"))
    assert {x.type for x in both.items} == {"WORKS_AT", "FOUNDED"}


def test_the_type_filter_follows_schema_relation_aliases():
    schema = {
        "entities": [{"name": "Person"}, {"name": "Company"}],
        "relations": [
            {"type": "WORKS_AT", "aliases": ["employed_by", "works at"]},
            {"type": "LIKES", "aliases": ["fond of"]},
        ],
    }
    g = fresh_graph("rel", schema=schema)
    seed(g)
    create_entities(g, "Company:Neo4j")
    r1 = run(g.relations.create("person:soham", "WORKS_AT", "company:hydradb"))
    run(g.relations.create("person:soham", "LIKES", "company:neo4j"))

    for alias in ("employed_by", "works at", "WORKS_AT", "EMPLOYED_BY"):
        res = run(g.relations.list(type=alias))
        assert [r.id for r in res.items] == [r1.id]

    async def collect():
        return [r.id async for r in g.relations.iterate(type="employed_by")]

    assert run(collect()) == [r1.id]


def test_whole_number_floats_are_stored_and_read_as_ints_like_typescript():
    g = new_graph()
    create_entities(g, "Person:Ann", "Company:Acme")
    props = {"weight": 2.0, "ratio": 0.5, "zero": -0.0, "nested": {"level": 3.0, "list": [1.0, 1.5]}}
    created = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", properties=props))
    expected = {"weight": 2, "ratio": 0.5, "zero": -0.0, "nested": {"level": 3, "list": [1, 1.5]}}
    for rel in (created, run(g.relations.get(created.id))):
        assert rel.properties == expected
        assert type(rel.properties["weight"]) is int and type(rel.properties["nested"]["list"][0]) is int
        assert type(rel.properties["zero"]) is float
    assert "weight=2," in run(g.retrieve("Ann")).context
    assert run(g.relations.update(created.id, set_properties={"weight": 2})).revision == created.revision
    with pytest.raises(ValidationError, match="outside the safe range"):
        run(g.relations.create("person:ann", "WORKS_AT", "company:acme", properties={"big": 1e16}))
    assert len(run(g.relations.list(limit=5.0)).items) == 1
    facts = {
        "entities": [{"type": "Person", "name": "Bo", "properties": {"age": 30.0}}],
        "preferences": [
            {
                "subject_entity": "person:ann",
                "key": "employer",
                "value_entity": "company:acme",
                "properties": {"n": 1.0},
            }
        ],
    }
    run(g.insert.facts(facts))
    assert type(run(g.entities.get("person:bo")).properties["age"]) is int
    assert type(run(g.preferences.list("person:ann")).items[0].properties["n"]) is int


@pytest.mark.skipif(not HYDRADB, reason="the Bolt message limit is HydraDB's")
def test_an_update_over_the_hydradb_message_limit_keeps_the_current_version():
    g = new_graph()
    seed(g)
    rel = run(g.relations.create("person:soham", "WORKS_AT", "company:hydradb"))
    with pytest.raises(StoreError, match="Bolt message"):
        run(g.relations.update(rel.id, set_properties={"blob": "x" * (_MAX_WRITE_BYTES + 1)}))
    current = run(g.relations.get(rel.id))
    assert (current.revision, current.properties) == (1, {})


@pytest.mark.skipif(not HYDRADB, reason="the Bolt message limit is HydraDB's")
def test_an_update_whose_edge_row_is_over_the_hydradb_limit_keeps_the_current_version():
    g = new_graph()
    seed(g)
    rel = run(g.relations.create("person:soham", "LINKS_" + "X" * 20_000, "company:hydradb"))
    with pytest.raises(StoreError, match="Bolt message"):
        run(g.relations.update(rel.id, set_properties={"blob": "x" * (_MAX_WRITE_BYTES - 10_000)}))
    current = run(g.relations.get(rel.id))
    assert (current.revision, current.properties) == (1, {})


@pytest.mark.skipif(not AUTO_COMMIT, reason="only an auto-commit store leaves the gap between retire and create")
@pytest.mark.parametrize(
    ("changes", "expected"),
    [
        ({"set_properties": {"role": "manager"}}, {"role": "manager"}),
        ({"set_properties": {"role": "engineer"}}, {"role": "engineer"}),
        ({"set_properties": {"team": "core"}}, {"role": "engineer", "team": "core"}),
        ({"remove_properties": ["role"]}, {}),
    ],
)
def test_an_update_completes_a_relation_an_interrupted_update_left_without_a_current_version(
    monkeypatch, changes, expected
):
    g = fresh_graph("interrupted-update")
    seed(g)
    rel = run(g.relations.create("person:soham", "WORKS_AT", "company:hydradb", properties={"role": "engineer"}))
    interrupt_write(g, g.relations.update(rel.id, set_properties={"role": "cto"}), monkeypatch, method="create_edges")
    assert run(g.relations.get(rel.id)) is None
    assert [(v.revision, v.is_current) for v in run(g.relations.versions(rel.id))] == [(1, False)]

    updated = run(g.relations.update(rel.id, **changes))

    assert (updated.revision, updated.is_current, updated.properties) == (2, True, expected)
    assert run(g.relations.get(rel.id)) == as_read(updated)
    history = run(g.relations.versions(rel.id))
    assert [(v.revision, v.is_current, v.properties) for v in history] == [
        (2, True, expected),
        (1, False, {"role": "engineer"}),
    ]
    assert [r.id for r in run(g.relations.list(from_entity="person:soham")).items] == [rel.id]


@pytest.mark.skipif(not AUTO_COMMIT, reason="only an auto-commit store leaves the gap between retire and create")
@pytest.mark.parametrize("by", ["update", "insert", "recovery"])
def test_an_update_waits_for_a_write_still_running_in_its_transaction_and_completes_it_once_interrupted(
    monkeypatch, by
):
    monkeypatch.setattr("selfgraph.client._TX_RETRY_BASE_DELAY", 0)
    g = fresh_graph("live-write")
    seed(g)
    rel = run(g.relations.create("person:soham", "WORKS_AT", "company:hydradb", properties={"role": "engineer"}))
    ends = rel.model_dump(include={"from_entity", "type", "to_entity"})
    if by == "recovery":
        interrupt_write(
            g, g.relations.update(rel.id, set_properties={"role": "lead"}), monkeypatch, method="create_edges"
        )
    write = (
        g.insert.facts({"relations": [{**ends, "properties": {"role": "cto"}}]})
        if by == "insert"
        else g.relations.update(rel.id, set_properties={"role": "cto"})
    )

    async def concurrent() -> None:
        with pytest.raises(TransientError) as caught:
            await g.relations.update(rel.id, set_properties={"team": "core"})
        assert "concurrent write" in str(caught.value.__cause__)
        with pytest.raises(TransientError) as caught:
            await g.insert.facts({"relations": [{**ends, "properties": {"team": "core"}}]})
        assert "concurrent write" in str(caught.value.__cause__)
        assert [(v.revision, v.is_current) for v in await g.relations.versions(rel.id)] == [(1, False)]

    interrupt_write(g, write, monkeypatch, method="create_edges", while_stuck=concurrent)
    updated = run(g.relations.update(rel.id, set_properties={"team": "core"}))

    assert (updated.revision, updated.is_current, updated.properties) == (2, True, {"role": "engineer", "team": "core"})
    assert [(v.revision, v.is_current) for v in run(g.relations.versions(rel.id))] == [(2, True), (1, False)]


@pytest.mark.skipif(not AUTO_COMMIT, reason="only an auto-commit store leaves the gap between retire and create")
def test_the_first_of_two_updates_of_a_relation_left_without_a_current_version_completes_it(monkeypatch):
    g = fresh_graph("first-recoverer")
    seed(g)
    rel = run(g.relations.create("person:soham", "WORKS_AT", "company:hydradb", properties={"role": "engineer"}))
    interrupt_write(g, g.relations.update(rel.id, set_properties={"role": "cto"}), monkeypatch, method="create_edges")
    go: list[asyncio.Event] = []
    original = g.store.lock_node

    async def gated(*args: object) -> None:
        if len(go) < 2:
            go.append(asyncio.Event())
            await go[-1].wait()
        await original(*args)

    async def holding(update: Awaitable[Relation], held: int) -> asyncio.Future:
        task = asyncio.ensure_future(update)
        while len(go) < held and not task.done():
            await asyncio.sleep(0.01)
        assert not task.done(), task.exception()
        return task

    async def two_updates() -> tuple:
        async with g.store.transaction():
            first = await holding(g.relations.update(rel.id, set_properties={"team": "core"}), 1)
            second = await holding(g.relations.update(rel.id, set_properties={"level": 3}), 2)
            go[0].set()
            done = await first
            go[1].set()
            return done, await second

    monkeypatch.setattr(g.store, "lock_node", gated)
    first, second = run(two_updates())

    assert (first.revision, first.properties) == (2, {"role": "engineer", "team": "core"})
    assert (second.revision, second.properties) == (3, {"role": "engineer", "team": "core", "level": 3})
    history = run(g.relations.versions(rel.id))
    assert [(v.revision, v.is_current) for v in history] == [(3, True), (2, False), (1, False)]


@pytest.mark.skipif(not AUTO_COMMIT, reason="only an auto-commit store leaves the gap between retire and create")
@pytest.mark.parametrize(
    ("contradiction", "properties", "expected"),
    [
        ("off", {"team": "core"}, {"role": "eng", "team": "core"}),
        ("supersede", {"role": "eng"}, {"role": "eng"}),
    ],
)
def test_an_insert_completes_a_relation_an_interrupted_update_left_without_a_current_version(
    monkeypatch, contradiction, properties, expected
):
    g = employment_graph("interrupted-insert", contradiction=contradiction)
    [rel] = run(g.insert.facts({"relations": [works_at("acme", 2024, properties={"role": "eng"})]})).relations
    interrupt_write(g, g.relations.update(rel.id, set_properties={"role": "cto"}), monkeypatch, method="create_edges")

    [inserted] = run(g.insert.facts({"relations": [works_at("acme", properties=properties)]})).relations

    assert (inserted.revision, inserted.is_current, inserted.properties) == (2, True, expected)
    assert inserted.event_time == utc(2024)
    assert run(g.relations.get(rel.id)) == as_read(inserted)
    assert [(v.revision, v.is_current) for v in run(g.relations.versions(rel.id))] == [(2, True), (1, False)]


@pytest.mark.skipif(not AUTO_COMMIT, reason="only an auto-commit store leaves the gap between retire and create")
def test_an_update_of_a_certified_relation_left_without_a_current_version_settles_its_endpoints_again(monkeypatch):
    g = employment_graph("interrupted-certified", contradiction="supersede")
    old = run(g.insert.facts({"relations": [works_at("acme", 2024)]})).relations[0]
    run(g.relations.certify(old.id, by="hr"))
    newer = run(g.insert.facts({"relations": [works_at("globex", 2025)]})).relations[0]
    interrupt_write(g, g.relations.update(old.id, set_properties={"role": "cto"}), monkeypatch, method="create_edges")
    assert run(g.relations.get(old.id)) is None

    updated = run(g.relations.update(old.id, set_properties={"role": "cto"}))

    assert (updated.revision, updated.is_current, updated.invalidated_by) == (2, False, newer.id)
    assert (updated.certified_at, updated.certified_by, updated.certifications) == (None, None, [])
    assert [r.id for r in run(g.relations.list(from_entity="person:ann")).items] == [newer.id]
    [second, first] = run(g.relations.versions(old.id))
    assert (first.revision, first.is_current, first.certified_at) == (1, False, None)
    assert [(c.by, c.until is not None) for c in first.certifications] == [("hr", True)]
    assert second.properties == {"role": "cto"}


def test_update_many_writes_a_new_version_of_each_relation():
    g = fresh_graph("update-many")
    create_entities(g, "Person:Ann", "Company:Acme", "Company:Globex")
    acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", properties={"role": "engineer"}))
    globex = run(g.relations.create("person:ann", "WORKS_AT", "company:globex"))
    updated = run(
        g.relations.update_many(
            [{"id": acme.id, "set_properties": {"role": "cto"}}, {"id": globex.id, "set_properties": {"team": "core"}}]
        )
    )
    assert [(r.id, r.revision, r.is_current, r.properties) for r in updated] == [
        (acme.id, 2, True, {"role": "cto"}),
        (globex.id, 2, True, {"team": "core"}),
    ]
    assert [(v.revision, v.is_current) for v in run(g.relations.versions(acme.id))] == [(2, True), (1, False)]


def test_update_many_writes_nothing_when_one_relation_fails():
    g = fresh_graph("update-many-fails")
    create_entities(g, "Person:Ann", "Company:Acme")
    rel = run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    with pytest.raises(NotFoundError):
        run(
            g.relations.update_many(
                [{"id": rel.id, "set_properties": {"role": "cto"}}, {"id": "relation:nope", "set_properties": {"x": 1}}]
            )
        )
    with pytest.raises(ValidationError, match="more than once"):
        run(g.relations.update_many([{"id": rel.id, "event_time": utc(2020)}, {"id": rel.id, "event_time": utc(2021)}]))
    assert run(g.relations.get(rel.id)).revision == 1
    assert run(g.relations.update_many([])) == []


def test_update_many_result_reflects_a_later_relations_settlement():
    g = employment_graph("update-many-settle", contradiction="supersede")
    a = run(g.insert.facts({"relations": [works_at("acme", 2024)]}, contradiction="warn")).relations[0]
    b = run(g.insert.facts({"relations": [works_at("globex", 2025)]}, contradiction="warn")).relations[0]
    run(g.relations.certify(b.id, by="hr"))
    updated = {
        r.id: r
        for r in run(
            g.relations.update_many(
                [
                    {"id": a.id, "set_properties": {"role": "x"}},
                    {"id": b.id, "set_properties": {"role": "y"}},
                ]
            )
        )
    }
    assert (updated[a.id].is_current, updated[a.id].invalidated_by) == (False, b.id)
    assert run(g.relations.get(a.id)) is None
    assert run(g.relations.get(b.id)).is_current is True


def test_update_many_checks_a_repeated_id_before_a_field_and_a_field_in_order():
    g = fresh_graph("update-many-order")
    create_entities(g, "Person:Ann", "Company:Acme", "Company:Globex")
    one = run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    two = run(g.relations.create("person:ann", "WORKS_AT", "company:globex"))
    with pytest.raises(ValidationError, match="more than once") as repeated:
        run(g.relations.update_many([{"id": one.id, "set_properties": {"x": 1}}, {"id": one.id, "event_time": "bad"}]))
    assert repeated.value.field == "id"
    with pytest.raises(ValidationError, match="set_properties must be a mapping"):
        run(g.relations.update_many([{"id": one.id, "set_properties": "bad"}, {"id": two.id, "event_time": "bad"}]))
    assert run(g.relations.get(one.id)).revision == 1


def test_delete_many_removes_every_version_and_skips_unknown_ids():
    g = fresh_graph("delete-many")
    create_entities(g, "Person:Ann", "Company:Acme", "Company:Globex")
    acme = run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    globex = run(g.relations.create("person:ann", "WORKS_AT", "company:globex"))
    run(g.relations.update(acme.id, set_properties={"role": "cto"}))
    result = run(g.relations.delete_many([acme.id, globex.id, "relation:nope"]))
    assert result.deleted_relation_versions == 3
    assert run(g.relations.get(acme.id)) is None
    assert run(g.relations.get(globex.id)) is None
    assert run(g.relations.delete_many([])).deleted_relation_versions == 0


@pytest.mark.skipif(not AUTO_COMMIT, reason="the store is patched in place, which a Bolt transaction does not use")
def test_a_relation_update_plans_its_evidence_with_the_relation_read_where_the_store_overlaps_reads(monkeypatch):
    g = fresh_graph("update_rel_overlap")
    create_entities(g, "Person:Ann", "Company:Acme")
    rel = run(g.relations.create("person:ann", "WORKS_AT", "company:acme", evidence=[{"source_id": "s0"}]))
    reads = overlap_reads(monkeypatch, g.store, "match_nodes", "edge_versions", "list_edge_versions")
    updated = run(
        g.relations.update(rel.id, set_properties={"role": "cto"}, evidence=[{"source_id": "s1", "quote": "CTO"}])
    )
    assert reads["peak"] == 2
    assert (updated.revision, updated.properties, updated.source_count) == (2, {"role": "cto"}, 2)
    cited = sorted((e.source_id, e.quote) for e in run(g.relations.evidence(rel.id)).items)
    assert cited == [("s0", None), ("s1", "CTO")]


@pytest.mark.skipif(not AUTO_COMMIT, reason="the store is patched in place, which a Bolt transaction does not use")
def test_a_missing_relation_still_raises_not_found_when_the_evidence_read_beside_it_fails(monkeypatch):
    g = fresh_graph("update_rel_overlap_missing")
    create_entities(g, "Person:Ann", "Company:Acme")
    rel = run(g.relations.create("person:ann", "WORKS_AT", "company:acme"))
    match = g.store.match_nodes

    async def failing(ns, label, **kwargs):
        if label == L_EVIDENCE:
            raise StoreError("evidence read failed")
        return await match(ns, label, **kwargs)

    monkeypatch.setattr(g.store, "match_nodes", failing)
    reads = overlap_reads(monkeypatch, g.store, "match_nodes")
    with pytest.raises(NotFoundError, match="relation:nope"):
        run(g.relations.update("relation:nope", evidence=[{"source_id": "s1"}]))
    assert ("match_nodes", L_EVIDENCE) in [(name, args[1]) for name, args in reads["calls"]]
    with pytest.raises(StoreError, match="evidence read failed"):
        run(g.relations.update(rel.id, set_properties={"role": "cto"}, evidence=[{"source_id": "s1"}]))
    assert run(g.relations.get(rel.id)).revision == 1


@pytest.mark.skipif(not AUTO_COMMIT, reason="the store is patched in place, which a Bolt transaction does not use")
def test_a_settled_batch_update_reads_its_relations_back_together_where_the_store_overlaps_reads(monkeypatch):
    g = employment_graph("update_many_settle_overlap", contradiction="supersede")
    a = run(g.insert.facts({"relations": [works_at("acme", 2024)]}, contradiction="warn")).relations[0]
    b = run(g.insert.facts({"relations": [works_at("globex", 2025)]}, contradiction="warn")).relations[0]
    run(g.relations.certify(b.id, by="hr"))
    reads = overlap_reads(monkeypatch, g.store, "list_edge_versions")
    updated = run(
        g.relations.update_many(
            [{"id": a.id, "set_properties": {"role": "x"}}, {"id": b.id, "set_properties": {"role": "y"}}]
        )
    )
    assert reads["peak"] == 2
    assert [(r.id, r.is_current, r.invalidated_by, r.properties) for r in updated] == [
        (a.id, False, b.id, {"role": "x"}),
        (b.id, True, None, {"role": "y"}),
    ]


def test_iterating_past_relations_reads_the_versions_of_each_page_once(monkeypatch):
    g = fresh_graph("iterate_past")
    n = 24
    ids = [f"relation:r{i:02}" for i in range(n)]
    links = [
        {"id": rid, "from_entity": f"t:{i}", "type": ("KNOWS", "LIKES")[i % 2], "to_entity": "t:hub"}
        for i, rid in enumerate(ids)
    ]
    people = [{"type": "T", "name": name} for name in ("hub", *map(str, range(n)))]
    run(g.insert.facts({"entities": people, "relations": links}, event_time="2020-01-01"))
    for role in range(3):
        run(g.relations.update_many([{"id": rid, "set_properties": {"role": role}} for rid in ids[:12]]))
    run(g.relations.end(ids[3], at="2021-01-01"))
    run(g.relations.certify(ids[7], by="ann"))

    async def drain(**options):
        return [r async for r in g.relations.iterate(**options)]

    known_at = datetime.now(timezone.utc).isoformat()
    for mode in ({"as_of": "2040-01-01"}, {"known_at": known_at}, {"include_invalidated": True}):
        alive = [rid for rid in ids if rid != ids[3] or "include_invalidated" in mode]
        for limit in (1, 7, 100):
            found = run(drain(**mode, limit=limit))
            assert [r.id for r in found] == alive
            assert [r.revision for r in found] == [4 if rid in ids[:12] else 1 for rid in alive]
            assert [r.id for r in run(drain(**mode, limit=limit, type="LIKES"))] == [r for r in ids[1::2] if r in alive]
            assert [r.id for r in run(drain(**mode, limit=limit, certified=True))] == [ids[7]]
        calls = store_calls(g, monkeypatch, partial(drain, **mode, limit=3))
        read = [edge for name, rows in calls if name == "match_edges" for edge in rows]
        assert len(read) < 4 * (12 * 4 + 12)

    async def edited():
        seen = []
        async for r in g.relations.iterate(as_of="2040-01-01", limit=2):
            seen.append(r.id)
            if r.id == ids[1]:
                await g.relations.delete(ids[9])
                await g.relations.create("t:1", "KNOWS", "t:2", id="relation:r99", event_time="2020-01-01")
        return seen

    assert run(edited()) == [*(rid for rid in ids if rid not in (ids[3], ids[9])), "relation:r99"]


@pytest.mark.parametrize("server_cap", [None, 1200])
def test_past_relations_of_a_type_and_its_alias_are_whole_under_a_server_row_cap(server_cap):
    g = fresh_graph("past_cap")
    links = [
        {"id": f"relation:{name}", "from_entity": "t:a", "type": type, "to_entity": "t:b"}
        for name, type in (("many", "KNOWS"), ("next", "KNOWS"), ("other", "LIKES"))
    ]
    run(g.insert.facts({"entities": [{"type": "T", "name": name} for name in "ab"], "relations": links}))
    ends = {"from_label": "Entity", "to_label": "Entity"}
    stored = sorted(run(g.store.match_edges(g.namespace, **ends)), key=lambda e: e["props"]["id"])
    past = [
        {**stored[0], "props": {**stored[0]["props"], "revision": n, "is_current": n == 1300}} for n in range(1, 1301)
    ]
    edges = [*past, *stored[1:]]

    class Capped:
        async def match_edges(self, ns, *, type, id_gt, skip, limit, **_):
            rows = [e for e in edges if e["type"] == type and (id_gt is None or e["props"]["id"] > id_gt)]
            return rows[skip : skip + min(limit, server_cap or limit)]

    filters = {"from_entity": None, "type": "KNOWS", "to_entity": None, "aliases": ["LIKES"]}
    listed = run(_ops.list_relations(Capped(), g.namespace, **filters, skip=0, limit=50, include_invalidated=True))
    assert [(r.id, r.revision) for r in listed] == [
        ("relation:many", 1300),
        ("relation:next", 1),
        ("relation:other", 1),
    ]
