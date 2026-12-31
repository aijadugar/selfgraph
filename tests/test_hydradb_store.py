import asyncio
import threading
from contextlib import suppress

import pytest
from helpers import ANN_ACME_GLOBEX, HYDRADB, WORKS_AT_SPEC, fresh_graph, make_store, run, unique_ns, works_at

from selfgraph import SelfGraph, StoreError, TransientError, _serde
from selfgraph.stores.hydradb import _edge_sort_key, _sk

pytestmark = pytest.mark.skipif(not HYDRADB, reason="the write queue is HydraDB's")


def _props(ns, eid):
    return {"id": eid, "ns": ns, "name": eid}


def test_a_nested_transaction_on_another_store_runs_its_own_writes():
    outer, inner, ns = make_store(), make_store(), unique_ns("queue")

    async def go():
        async with outer.transaction() as a:
            await a.upsert_node(ns, "Source", "x:outer", _props(ns, "x:outer"))
            async with inner.transaction() as b:
                await b.upsert_node(ns, "Source", "x:inner", _props(ns, "x:inner"))
        found = [await outer.get_node(ns, "Source", i) is not None for i in ("x:outer", "x:inner")]
        await outer.close()
        await inner.close()
        return found

    assert run(go()) == [True, True]


def test_create_edge_checks_the_label_of_an_endpoint_still_queued():
    store, ns = make_store(), unique_ns("queue")

    async def go():
        async with store.transaction() as tx:
            await tx.upsert_node(ns, "Source", "x:a", _props(ns, "x:a"))
            await tx.upsert_node(ns, "Profile", "x:b", _props(ns, "x:b"))
            wrong = await tx.create_edge(ns, "KNOWS", "Source", "x:a", "Source", "x:b", {"id": "e1", "ns": ns})
            right = await tx.create_edge(ns, "KNOWS", "Source", "x:a", "Profile", "x:b", {"id": "e2", "ns": ns})
        stored = [e["props"]["id"] for e in await store.list_edge_versions(ns, "e2")]
        await store.close()
        return wrong, right, stored

    assert run(go()) == (False, True, ["e2"])


def test_evidence_is_not_written_when_a_write_queued_before_it_fails():
    store, ns = make_store(), unique_ns("queue")
    real = store._exec

    async def failing(query, params=None):
        if "SET n:Source" in query:
            raise StoreError("write failed")
        return await real(query, params)

    async def go():
        store._exec = failing
        with pytest.raises(StoreError):
            async with store.transaction() as tx:
                await tx.upsert_node(ns, "Source", "x:s", _props(ns, "x:s"))
                await tx.upsert_node(ns, "Evidence", "x:e", {**_props(ns, "x:e"), "target_id": "x:s"})
        store._exec = real
        found = await store.get_node(ns, "Evidence", "x:e")
        await store.close()
        return found

    assert run(go()) is None


def test_an_update_of_two_relations_cut_off_between_statements_never_leaves_one_with_two_current_versions():
    g = fresh_graph("mixed-update")
    entities = [{"type": "T", "name": n, "id": f"t:{n}"} for n in ("a", "b", "c")]
    dated = {"from_entity": "t:a", "type": "KNOWS", "to_entity": "t:b", "event_time": "2020-01-01T00:00:00+00:00"}
    undated = {"from_entity": "t:a", "type": "KNOWS", "to_entity": "t:c"}
    [a, b] = run(
        g.insert.facts({"entities": entities, "relations": [{**dated, "properties": {"k": 1}}, undated]})
    ).relations
    real = g.store._exec

    async def failing(query, params=None):
        rows = (params or {}).get("rows", ())
        if any(row.get("sid") == b.id and row.get("is_current") is False for row in rows):
            raise StoreError("write failed")
        return await real(query, params)

    g.store._exec = failing
    with pytest.raises(StoreError):
        run(g.insert.facts({"relations": [{**dated, "properties": {"k": 2}}, {**undated, "event_time": "2021-01-01"}]}))
    g.store._exec = real

    for rel in (a, b):
        versions = run(g.store.list_edge_versions(g.namespace, rel.id))
        assert sum(1 for v in versions if v["props"]["is_current"]) <= 1, rel.id


def test_a_current_version_waits_for_the_retirements_queued_before_it_and_not_for_other_current_versions():
    g = fresh_graph("retire-first", schema=WORKS_AT_SPEC, contradiction="supersede")
    run(g.insert.facts({"entities": ANN_ACME_GLOBEX, "relations": [works_at("acme", 2024)]}))
    real = g.store._exec

    async def failing(query, params=None):
        if any(row.get("invalidated_by") for row in (params or {}).get("rows", ())):
            raise StoreError("write failed")
        return await real(query, params)

    g.store._exec = failing
    with pytest.raises(StoreError):
        run(g.insert.facts({"relations": [works_at("globex", 2025)]}))
    g.store._exec = real

    assert [r.to_entity for r in run(g.relations.list(from_entity="person:ann")).items] == ["company:acme"]

    store, ns, seen = make_store(), unique_ns("queue"), {"active": 0, "peak": 0}
    real = store._exec

    async def overlapping(query, params=None):
        if "MERGE (a)-[r:" not in query:
            return await real(query, params)
        seen["active"] += 1
        seen["peak"] = max(seen["peak"], seen["active"])
        try:
            await asyncio.sleep(0.05)
            return await real(query, params)
        finally:
            seen["active"] -= 1

    async def go():
        store._exec = overlapping
        async with store.transaction() as tx:
            for node in ("x:a", "x:b"):
                await tx.upsert_node(ns, "Source", node, _props(ns, node))
            for i in range(3):
                edge = {"id": f"e{i}", "ns": ns, "revision": 1, "is_current": True}
                await tx.create_edges(ns, "Source", "Source", [("KNOWS", "x:a", "x:b", edge)])
        store._exec = real
        await store.close()

    run(go())
    assert seen["peak"] == 3


def test_upsert_nodes_applies_extra_label():
    store, ns = make_store(), unique_ns("queue")

    async def go():
        async with store.transaction() as tx:
            await tx.upsert_nodes(
                ns,
                "Source",
                [("x:a", _props(ns, "x:a")), ("x:b", _props(ns, "x:b"))],
                extra_label="CustomLabel",
            )
        found_primary = [await store.get_node(ns, "Source", i) for i in ("x:a", "x:b")]
        found_extra = [await store.get_node(ns, "CustomLabel", i) for i in ("x:a", "x:b")]
        await store.close()
        return [f["id"] for f in found_primary if f], [f["id"] for f in found_extra if f]

    assert run(go()) == (["x:a", "x:b"], ["x:a", "x:b"])


def test_match_nodes_reads_a_value_list_with_one_in_list_per_chunk():
    store, ns = make_store(), unique_ns("seek")
    real, lists = store._exec, []
    names = [f"n{i}" for i in range(8)]

    async def recording(query, params=None):
        lists.extend(len(value) for key, value in (params or {}).items() if key.startswith("in"))
        return await real(query, params)

    async def go():
        rows = [
            (f"x:{i:02d}", {**_props(ns, f"x:{i:02d}"), "name": names[i % 8], "kind": "ab"[i % 2]}) for i in range(16)
        ]
        await store.upsert_nodes(ns, "Source", rows)
        store._exec = recording
        every = await store.match_nodes(ns, "Source", any_of={"name": names + names})
        page = await store.match_nodes(ns, "Source", any_of={"name": names}, skip=5, limit=4)
        after = await store.match_nodes(ns, "Source", any_of={"name": names}, id_gt="x:11")
        few = await store.match_nodes(ns, "Source", any_of={"name": names[:3]}, equals={"kind": "a"})
        await store.close()
        return [[row["id"] for row in found] for found in (every, page, after, few)]

    ids = [f"x:{i:02d}" for i in range(16)]
    assert run(go()) == [ids, ids[5:9], ids[12:], ["x:00", "x:02", "x:08", "x:10"]]
    assert lists == [8, 8, 8, 3]


def test_a_value_list_of_one_and_true_reads_the_nodes_of_each_once():
    store, ns = make_store(), unique_ns("seek")

    async def go():
        rows = [(f"x:{k}", {**_props(ns, f"x:{k}"), "flag": flag}) for k, flag in (("a", 1), ("b", True), ("c", 2))]
        await store.upsert_nodes(ns, "Source", rows)
        found = await store.match_nodes(ns, "Source", any_of={"flag": [1, True, 1, True]})
        await store.close()
        return [row["id"] for row in found]

    assert run(go()) == ["x:a", "x:b"]


def test_clearing_a_column_finds_the_stored_rows_by_an_id_seek():
    store, ns = make_store(), unique_ns("clear")
    real, probes = store._exec, []

    async def recording(query, params=None):
        if "IS NOT NULL" in query:
            probes.append(query)
        return await real(query, params)

    async def go():
        await store.upsert_node(ns, "Source", "x:a", {**_props(ns, "x:a"), "note": "stored"})
        store._exec = recording
        await store.upsert_nodes(ns, "Source", [(i, {**_props(ns, i), "note": None}) for i in ("x:a", "x:new")])
        found = [await store.get_node(ns, "Source", i) for i in ("x:a", "x:new")]
        await store.close()
        return [(row["id"], row.get("note")) for row in found]

    assert run(go()) == [("x:a", None), ("x:new", None)]
    assert probes and all(query.startswith("UNWIND $iids AS __n MATCH (n:Source {id: __n})") for query in probes)


def test_entity_types_that_are_not_hydradb_labels_still_write():
    ns = unique_ns("labels")
    g = SelfGraph(make_store(), namespace=ns)

    async def go():
        await g.initialize()
        for name, type in (("Acme", "Big Co"), ("Delhi", "शहर"), ("Ada", "Person"), ("Bot", "Big-Co.v2")):
            await g.entities.create(name, type)
        types = {e.id: e.type for e in (await g.entities.list()).items}
        labelled = await g.store.get_node(ns, "Person", "person:ada") is not None
        await g.close()
        return types, labelled

    types, labelled = run(go())
    assert types == {"big-co:acme": "Big Co", "शहर:delhi": "शहर", "person:ada": "Person", "big-co.v2:bot": "Big-Co.v2"}
    assert labelled


@pytest.mark.parametrize("operation", ["node", "edge", "update"])
def test_json_blobs_use_the_full_hydradb_row_budget(operation):
    store, ns = make_store(), unique_ns("blob")
    blob = '{"text":"' + "x" * (1100 * 1024) + '"}'

    async def go():
        await store.initialize()
        await store.upsert_node(ns, "Source", "x:a", _props(ns, "x:a"))
        await store.upsert_node(ns, "Source", "x:b", _props(ns, "x:b"))
        props = {"id": "e:blob", "ns": ns, "revision": 1, "is_current": True, "properties_json": blob}
        if operation == "node":
            await store.upsert_node(ns, "Source", "x:a", {**_props(ns, "x:a"), "properties_json": blob})
            assert (await store.get_node(ns, "Source", "x:a"))["properties_json"] == blob
            query = "MATCH (n:Source {ns: $ns, sid: 'x:a'}) RETURN n.properties_json AS duplicate"
        else:
            initial = {**props, "properties_json": "{}"} if operation == "update" else props
            assert await store.create_edge(ns, "LINK", "Source", "x:a", "Source", "x:b", initial)
            if operation == "update":
                await store.update_current_edge(ns, "e:blob", {"properties_json": blob})
            assert (await store.get_current_edge(ns, "e:blob"))["props"]["properties_json"] == blob
            query = "MATCH (:Source {ns: $ns})-[r:RELATES]->() RETURN r.properties_json AS duplicate"
        assert (await store.run_cypher(query, {"ns": ns})).rows == [{"duplicate": None}]
        await store.delete_node(ns, "Source", "x:a")
        await store.delete_node(ns, "Source", "x:b")

    run(go())


def test_batched_edge_delete_removes_every_version_from_each_source():
    store = make_store()
    ns = unique_ns("batched_delete")
    sid = "relation:moved"
    nodes = ("x:a", "x:b", "x:c", "x:d")
    edges = [(sid, 1, "x:a", "x:b"), (sid, 2, "x:a", "x:b"), (sid, 3, "x:c", "x:d"), ("relation:kept", 1, "x:a", "x:b")]

    async def go():
        try:
            await store.initialize()
            for node in nodes:
                await store.upsert_node(
                    ns,
                    "Entity",
                    node,
                    {
                        **_props(ns, node),
                        "type": "X",
                        "aliases": [],
                        "external_ids_json": "{}",
                        "properties_json": "{}",
                        "source_count": 0,
                        "created_at": "2026-01-01T00:00:00+00:00",
                        "updated_at": "2026-01-01T00:00:00+00:00",
                    },
                )
            for rid, revision, source, target in edges:
                props = {"id": rid, "ns": ns, "revision": revision, "is_current": revision != 1 or rid != sid}
                assert await store.create_edge(ns, "LINK", "Entity", source, "Entity", target, props)
            assert await store.delete_edges_from(ns, [sid, "relation:missing"], ["x:a", "x:c", "x:a"]) == 3
            assert await store.list_edge_versions(ns, sid) == []
            assert len(await store.list_edge_versions(ns, "relation:kept")) == 1
        finally:
            for node in nodes:
                await store.delete_node(ns, "Entity", node)
            await store.close()

    run(go())


def test_relation_point_reads_keep_parallel_versions_and_namespace_isolation():
    store = make_store()
    namespaces = [unique_ns("point"), unique_ns("point_other")]
    sid = "relation:shared"

    async def go():
        try:
            await store.initialize()
            for ns in namespaces:
                for node in ("x:a", "x:b", "x:c", "x:d"):
                    await store.upsert_node(
                        ns,
                        "Entity",
                        node,
                        {
                            **_props(ns, node),
                            "type": "X",
                            "aliases": [],
                            "external_ids_json": "{}",
                            "properties_json": "{}",
                            "source_count": 0,
                            "created_at": "2026-01-01T00:00:00+00:00",
                            "updated_at": "2026-01-01T00:00:00+00:00",
                        },
                    )
                for revision, source, target in ((1, "x:a", "x:b"), (2, "x:a", "x:b"), (3, "x:c", "x:d")):
                    assert await store.create_edge(
                        ns,
                        "LINK",
                        "Entity",
                        source,
                        "Entity",
                        target,
                        {"id": sid, "ns": ns, "revision": revision, "is_current": revision == 3},
                    )
                for other_id, current in (("relation:other", True), ("relation:retired", False)):
                    assert await store.create_edge(
                        ns,
                        "LINK",
                        "Entity",
                        "x:a",
                        "Entity",
                        "x:b",
                        {"id": other_id, "ns": ns, "revision": 1, "is_current": current},
                    )
            for ns in namespaces:
                versions = await store.list_edge_versions(ns, sid)
                assert [v["props"]["revision"] for v in versions] == [1, 2, 3]
                assert all(v["props"]["ns"] == ns and v["props"]["id"] == sid for v in versions)
                bulk = await store.edge_versions(ns, "Entity", "Entity", [sid, "relation:missing"])
                assert sorted(v["props"]["revision"] for v in bulk) == [1, 2, 3]
                assert all(v["props"]["ns"] == ns and v["props"]["id"] == sid for v in bulk)
                assert await store.edge_versions(ns, "Source", "Entity", [sid]) == []
                current = await store.get_current_edge(ns, sid)
                assert current["props"]["revision"] == 3 and current["props"]["ns"] == ns
                assert (current["from_id"], current["to_id"]) == ("x:c", "x:d")
                assert await store.count_edges(ns, sid) == 3
                assert await store.get_current_edge(ns, "relation:retired") is None
                assert len(await store.list_edge_versions(ns, "relation:retired")) == 1
                assert await store.get_current_edge(ns, "relation:missing") is None
                assert await store.list_edge_versions(ns, "relation:missing") == []
                assert await store.count_edges(ns, "relation:missing") == 0
                assert await store.delete_edges(ns, sid) == 3
                assert await store.list_edge_versions(ns, sid) == []
                assert await store.delete_edges(ns, sid) == 0
                assert await store.get_current_edge(ns, "relation:other") is not None
        finally:
            for ns in namespaces:
                for node in ("x:a", "x:b", "x:c", "x:d"):
                    await store.delete_node(ns, "Entity", node)
            await store.close()

    run(go())


def test_a_write_longer_than_the_lease_keeps_it_until_it_ends(monkeypatch):
    monkeypatch.setattr("selfgraph.stores.hydradb._WRITE_LEASE_MS", 300)
    first, second = make_store(), make_store()

    async def go():
        loop, held, ended = asyncio.get_running_loop(), asyncio.Event(), []

        async def hold():
            async with first.transaction():
                held.set()
                await asyncio.sleep(1)
                ended.append(loop.time())

        holder = asyncio.create_task(hold())
        await held.wait()
        async with second.transaction():
            taken = loop.time()
        await holder
        await first.close()
        await second.close()
        return taken > ended[0]

    assert run(go()), "a second store took the lease while a write longer than the lease still held it"


def test_a_write_that_lost_its_lease_refuses_its_remaining_writes(monkeypatch):
    monkeypatch.setattr("selfgraph.stores.hydradb._WRITE_LEASE_MS", 300)
    store, thief, ns = make_store(), make_store(), unique_ns("lease")

    async def go():
        with pytest.raises(TransientError) as caught:
            async with store.transaction() as tx:
                lease = await thief._lease()
                await thief._set_lease(lease["fence"] + 1, "thief")
                await asyncio.sleep(0.3)
                await tx.upsert_node(ns, "Source", "x:late", _props(ns, "x:late"))
        await thief._pass_lease("thief", "")
        found = await store.get_node(ns, "Source", "x:late")
        await store.close()
        await thief.close()
        return caught.value.code, found

    assert run(go()) == ("write_conflict", None)


def test_a_snapshot_read_that_lost_its_lease_fails_instead_of_returning_its_rows(monkeypatch):
    monkeypatch.setattr("selfgraph.stores.hydradb._WRITE_LEASE_MS", 300)
    store, thief = make_store(), make_store()

    async def go():
        with pytest.raises(TransientError) as caught:
            async with store.read_snapshot():
                lease = await thief._lease()
                await thief._set_lease(lease["fence"] + 1, "thief")
                await asyncio.sleep(0.3)
        await thief._pass_lease("thief", "")
        await store.close()
        await thief.close()
        return caught.value.code

    assert run(go()) == "write_conflict"


def test_a_write_stalled_past_its_lease_refuses_its_writes_after_a_takeover(monkeypatch):
    monkeypatch.setattr("selfgraph.stores.hydradb._WRITE_LEASE_MS", 300)
    store, other, ns = make_store(), make_store(), unique_ns("lease")

    async def take_over():
        async with other.transaction() as tx:
            await tx.upsert_node(ns, "Source", "x:other", _props(ns, "x:other"))
        await other.close()

    async def go():
        with pytest.raises(TransientError) as caught:
            async with store.transaction() as tx:
                stall = threading.Thread(target=asyncio.run, args=(take_over(),))
                stall.start()
                stall.join()
                await tx.upsert_node(ns, "Source", "x:late", _props(ns, "x:late"))
        found = [await store.get_node(ns, "Source", eid) is not None for eid in ("x:other", "x:late")]
        await store.close()
        return caught.value.code, found

    assert run(go()) == ("write_conflict", [True, False])


def test_counts_by_namespace_read_one_row_per_namespace_of_nodes_and_only_the_asked_edges():
    store = make_store()
    first, second = unique_ns("count"), unique_ns("count_other")
    nodes = {first: ("x:a", "x:b", "x:c"), second: ("x:a", "x:b")}
    edges = {first: (("r1", "x:a", "x:b", True), ("r2", "x:a", "x:c", False)), second: (("r1", "x:a", "x:b", True),)}

    async def go():
        try:
            await store.initialize()
            for ns, names in nodes.items():
                for node in names:
                    await store.upsert_node(ns, "Source", node, _props(ns, node))
                await store.upsert_node(ns, "Profile", "p:one", _props(ns, "p:one"))
            for ns, rows in edges.items():
                for rid, source, target, current in rows:
                    props = {"id": rid, "ns": ns, "revision": 1, "is_current": current}
                    assert await store.create_edge(ns, "LINK", "Source", source, "Source", target, props)
            props = {"id": "r3", "ns": first, "revision": 1, "is_current": True}
            assert await store.create_edge(first, "LINK", "Profile", "p:one", "Source", "x:a", props)

            run_query, rows_read = store._run, []

            async def recording(*args, **kwargs):
                res = await run_query(*args, **kwargs)
                rows_read.append(len(res.rows))
                return res

            store._run = recording
            try:
                sources = await store.count_nodes_by_ns("Source")
            finally:
                store._run = run_query
            every = await store.count_edges_by_ns("Source", "Source")
            assert (sources[first], sources[second]) == (3, 2)
            assert rows_read == [len(sources)]
            assert (every[first], every[second]) == (2, 1)
            current = await store.count_edges_by_ns("Source", "Source", current_only=True)
            assert (current[first], current[second]) == (1, 1)
            assert (await store.count_nodes_by_ns("Profile"))[first] == 1
            assert (await store.count_edges_by_ns("Profile", "Source"))[first] == 1
        finally:
            for ns, names in nodes.items():
                for node in names:
                    await store.delete_node(ns, "Source", node)
                await store.delete_node(ns, "Profile", "p:one")
            await store.close()

    run(go())


def test_empty_list_filters_succeed_against_hydradb():
    ns = unique_ns("empty")
    g = SelfGraph(make_store(), namespace=ns)

    async def go():
        await g.initialize()
        await g.entities.create("Ann", "Person")
        rel = await g.relations.create("person:ann", "LINKS", "person:ann")
        empty = [
            await g.store.match_nodes(ns, "Entity", any_of={"id": []}),
            await g.store.match_nodes(ns, "Entity", any_of={"type": []}),
            await g.store.match_nodes(ns, "Entity", any_of={"id": ["person:ann"], "type": []}),
            await g.store.match_edges(ns, from_label="Entity", from_in=[]),
            await g.store.match_edges(ns, from_label="Entity", to_in=[]),
            await g.store.match_edges(ns, from_label="Entity", from_id="person:ann", to_in=[]),
        ]
        zero = [
            await g.store.delete_edges_from(ns, [], ["person:ann"]),
            await g.store.delete_edges_from(ns, ["r:1"], []),
        ]
        kept = (await g.entities.get("person:ann")).id == "person:ann"
        edge = (await g.relations.get(rel.id)).id == rel.id
        await g.close()
        return empty, zero, kept, edge

    assert run(go()) == ([[], [], [], [], [], []], [0, 0], True, True)


def test_create_edges_scopes_unset_probe_and_handles_over_1024_relations():
    store, ns = make_store(), unique_ns("unset_batch")

    async def go():
        await store.initialize()
        removes = []
        real = store._exec

        async def spy(query, params=None):
            if " REMOVE " in query:
                removes.append(len(params["rows"]))
            return await real(query, params)

        try:
            store._exec = spy
            await store.upsert_node(ns, "Source", "x:a", _props(ns, "x:a"))
            await store.upsert_node(ns, "Source", "x:b", _props(ns, "x:b"))
            await store.create_edge(
                ns,
                "LINK",
                "Source",
                "x:a",
                "Source",
                "x:b",
                {
                    "id": "r:dated",
                    "ns": ns,
                    "revision": 1,
                    "is_current": True,
                    "event_time": "2024-01-01T00:00:00+00:00",
                },
            )
            await store.create_edges(
                ns,
                "Source",
                "Source",
                [
                    (
                        "LINK",
                        "x:a",
                        "x:b",
                        {"id": "r:plain", "ns": ns, "revision": 1, "is_current": True, "event_time": None},
                    )
                ],
            )
            scoped = list(removes)
            removes.clear()
            await store.create_edges(
                ns,
                "Source",
                "Source",
                [
                    (
                        "LINK",
                        "x:a",
                        "x:b",
                        {
                            "id": f"r:{i}",
                            "ns": ns,
                            "revision": 1,
                            "is_current": True,
                            "event_time": "2024-01-01T00:00:00+00:00",
                        },
                    )
                    for i in range(1050)
                ],
            )
            removes.clear()
            await store.create_edges(
                ns,
                "Source",
                "Source",
                [
                    (
                        "LINK",
                        "x:a",
                        "x:b",
                        {"id": f"r:{i}", "ns": ns, "revision": 1, "is_current": True, "event_time": None},
                    )
                    for i in range(1050)
                ],
            )
            first = (await store.get_current_edge(ns, "r:0"))["props"].get("event_time")
            last = (await store.get_current_edge(ns, "r:1049"))["props"].get("event_time")
            dated = (await store.get_current_edge(ns, "r:dated"))["props"].get("event_time")
            over_1024 = list(removes)
            removes.clear()
            await store.create_edges(
                ns,
                "Source",
                "Source",
                [
                    (
                        "LINK",
                        "x:a",
                        "x:b",
                        {
                            "id": "r:dated",
                            "ns": ns,
                            "revision": 2,
                            "is_current": True,
                            "event_time": None,
                        },
                    )
                ],
            )
            rev2_removes = list(removes)
            removes.clear()
            revs = await store.list_edge_versions(ns, "r:dated")
            await store.create_edges(
                ns,
                "Source",
                "Source",
                [
                    (
                        "LINK",
                        "x:a",
                        "x:b",
                        {
                            "id": "r:dated",
                            "ns": ns,
                            "revision": 1,
                            "is_current": True,
                            "event_time": None,
                        },
                    )
                ],
            )
            rev1 = [v for v in await store.list_edge_versions(ns, "r:dated") if v["props"].get("revision") == 1][0]
            return (
                scoped,
                over_1024,
                first,
                last,
                dated,
                rev2_removes,
                revs,
                list(removes),
                rev1["props"].get("event_time"),
            )
        finally:
            await store.close()

    scoped, over_1024, first, last, dated, rev2_removes, revs, rev1_removes, rev1_time = run(go())
    assert scoped == []
    assert over_1024 == [1000, 50]
    assert first is None and last is None
    assert dated == "2024-01-01T00:00:00+00:00"
    assert rev2_removes == []
    assert [v["props"].get("event_time") for v in sorted(revs, key=lambda v: v["props"]["revision"])] == [
        "2024-01-01T00:00:00+00:00",
        None,
    ]
    assert rev1_removes == [1]
    assert rev1_time is None


def test_unanchored_match_edges_walk_the_sort_key_against_hydradb():
    store, ns = make_store(), unique_ns("edge_seek")

    async def go():
        await store.initialize()
        queries = []
        real = store._exec

        async def spy(query, params=None):
            queries.append(query)
            return await real(query, params)

        try:
            stamp = _serde.now()
            for eid in ("x:a", "x:b", "x:c"):
                await store.upsert_node(
                    ns,
                    "Entity",
                    eid,
                    _serde.encode_entity_props(
                        ns=ns,
                        id=eid,
                        type="Entity",
                        name=eid,
                        aliases=[],
                        external_ids={},
                        properties={},
                        source_count=1,
                        created_at=stamp,
                        updated_at=stamp,
                    ),
                )
            await store.upsert_node(ns, "Profile", "p:1", _props(ns, "p:1"))
            await store.create_edges(
                ns,
                "Entity",
                "Entity",
                [
                    ("RELATED", "x:a", "x:b", {"id": "r:1", "ns": ns, "revision": 1, "is_current": True}),
                    ("RELATED", "x:b", "x:c", {"id": "r:2", "ns": ns, "revision": 1, "is_current": True}),
                    ("OWNS", "x:a", "x:c", {"id": "r:3", "ns": ns, "revision": 1, "is_current": True}),
                ],
            )
            await store.create_edge(
                ns,
                "PREFERS",
                "Profile",
                "p:1",
                "Entity",
                "x:a",
                {"id": "r:4", "ns": ns, "revision": 1, "is_current": True},
            )
            store._exec = spy
            owns = await store.match_edges(ns, from_label="Entity", to_label="Entity", type="OWNS", current_only=True)
            owns_queries, queries[:] = list(queries), []
            missing = await store.match_edges(
                ns, from_label="Entity", to_label="Entity", type="MISSING", current_only=True
            )
            missing_queries, queries[:] = list(queries), []
            pref = await store.match_edges(ns, from_label="Profile", current_only=True)
            pref_queries, queries[:] = list(queries), []
            trace = await store.match_edges(ns, from_label="DecisionTrace", current_only=True)
            trace_queries, queries[:] = list(queries), []
            all_e = await store.match_edges(ns, from_label="Entity", to_label="Entity", current_only=True)
            all_queries = list(queries)
            return (
                owns,
                owns_queries,
                missing,
                missing_queries,
                pref,
                pref_queries,
                trace,
                trace_queries,
                all_e,
                all_queries,
            )
        finally:
            await store.close()

    owns, owns_queries, missing, missing_queries, pref, pref_queries, trace, trace_queries, all_e, all_queries = run(
        go()
    )
    walk = {
        label: f"r.`{_edge_sort_key(ns, label)}` STARTS WITH ''" for label in ("Entity", "Profile", "DecisionTrace")
    }
    assert [r["props"]["id"] for r in owns] == ["r:3"]
    assert len(owns_queries) == 2 and "IS NULL" in owns_queries[0] and walk["Entity"] in owns_queries[1]
    assert missing == [] and len(missing_queries) == 1 and walk["Entity"] in missing_queries[0]
    assert [r["props"]["id"] for r in pref] == ["r:4"]
    assert len(pref_queries) == 1 and walk["Profile"] in pref_queries[0]
    assert trace == [] and len(trace_queries) == 1 and walk["DecisionTrace"] in trace_queries[0]
    assert sorted(r["props"]["id"] for r in all_e) == ["r:1", "r:2", "r:3"]
    assert len(all_queries) == 1 and walk["Entity"] in all_queries[0]
    assert not any("seek_limit" in q for q in (*owns_queries, *missing_queries, *pref_queries, *trace_queries))


def test_drop_counts_only_the_requested_namespace_in_one_edge_read(monkeypatch):
    target, other = fresh_graph("drop-grouped"), fresh_graph("drop-unrelated")
    for graph in (target, other):
        [rel] = run(graph.insert.facts({"entities": ANN_ACME_GLOBEX, "relations": [works_at("acme")]})).relations
        run(graph.relations.update(rel.id, set_properties={"role": "editor"}))
        pref = run(graph.preferences.create("person:ann", "employer", "company:acme"))
        run(graph.preferences.update(pref.id, strength=0.5))

    statements = []
    execute = target.store._exec

    async def record(query, params=None):
        if "count(*)" in query and "MATCH" in query:
            statements.append((query, params))
        return await execute(query, params)

    monkeypatch.setattr(target.store, "_exec", record)

    preview = run(target.drop_namespace(dry_run=True, confirm=target.namespace))
    assert preview.entities == 3
    assert (preview.relations, preview.relation_history) == (1, 1)
    assert (preview.preferences, preview.preference_history) == (1, 1)
    assert run(target.drop_namespace()) == preview.model_copy(update={"dry_run": False})
    empty = run(target.drop_namespace(dry_run=True, confirm=target.namespace))
    assert (empty.nodes, empty.entities, empty.relations, empty.preferences) == (0, 0, 0, 0)
    assert run(other.drop_namespace()) == preview.model_copy(update={"dry_run": False, "namespace": other.namespace})
    assert sum("RELATES" in q for q, _ in statements) == 3
    assert all(".ns = $ns" in query and params["ns"] == target.namespace for query, params in statements)


def test_drop_batches_labels_and_preserves_foreign_nodes(monkeypatch):
    graph = fresh_graph("drop_batch")
    store, ns = graph.store, graph.namespace
    other = unique_ns("keep_batch")
    run(graph.entities.create("Ada", "Person"))
    for label in ("Chunk", "Source", "Archive"):
        run(store.upsert_node(ns, label, label, _props(ns, label)))
    run(store.upsert_node(other, "Source", "Source", _props(other, "Source")))
    write_generation = {
        row["iid"]
        for row in run(store._run("MATCH (n:WriteGeneration) WHERE n.ns = $ns RETURN n.id AS iid", {"ns": ns})).rows
    }
    execute = store._exec
    calls = []
    deletes = []

    async def record(query, params=None):
        if "DETACH DELETE" in query and "UNWIND $rows" in query:
            deletes.append([row["id"] for row in params["rows"]])
        if "_SgWriteLock" not in query and "RELATES" not in query:
            calls.append(query)
        return await execute(query, params)

    monkeypatch.setattr(store, "_exec", record)
    result = run(graph.drop_namespace(confirm=ns))
    assert (result.nodes, result.entities, result.sources, result.passages) == (3, 1, 1, 1)
    assert sum("DETACH DELETE" in q for q in calls) == 1
    assert write_generation
    assert deletes and set(deletes[0][: len(write_generation)]) == write_generation
    scans = [q for q in calls if " AS kind " in q]
    assert len(scans) == (sum(q.count(" AS kind ") for q in scans) + 3) // 4
    assert len(calls) == len(scans) + 1
    assert run(store.count_nodes_in_ns(ns, "_SgEntityKey")) == 0
    assert run(store.count_nodes_in_ns(ns, "Archive")) == 1
    assert run(store.count_nodes_in_ns(other, "Source")) == 1


def test_drop_pages_full_labels_and_counts_each_id_once():
    graph = fresh_graph("drop_pages")
    store, ns = graph.store, graph.namespace
    rows = [(f"s:{i}", _props(ns, f"s:{i}")) for i in range(1025)]
    run(store.upsert_nodes(ns, "Source", rows))
    run(store.upsert_node(ns, "Chunk", "s:1", _props(ns, "s:1")))
    run(store.upsert_node(ns, "Chunk", "c:1", _props(ns, "c:1")))
    result = run(graph.drop_namespace(confirm=ns))
    assert (result.nodes, result.sources, result.passages) == (1026, 1025, 1)
    assert run(graph.drop_namespace(confirm=ns)).nodes == 0


def test_property_in_lists_stay_exact_past_the_index_alternative_limit():
    store = make_store()
    ns1, ns2, ns3 = unique_ns("propin_match"), unique_ns("propin_delete"), unique_ns("propin_anyof")

    def entity_props(ns, eid, name, **extra):
        return {
            "id": eid,
            "ns": ns,
            "name": name,
            "type": "T",
            "aliases": [],
            "external_ids_json": "{}",
            "properties_json": "{}",
            "source_count": 0,
            "created_at": "2026-01-01T00:00:00+00:00",
            "updated_at": "2026-01-01T00:00:00+00:00",
            **extra,
        }

    async def count_keys(ns: str) -> int:
        res = await store._run("MATCH (k:_SgEntityKey) WHERE k.ns = $ns RETURN count(*) AS c", {"ns": ns})
        return res.rows[0]["c"]

    async def go():
        try:
            await store.initialize()
            keys = [f"plain:item{i}" for i in range(256)]
            last = max(keys, key=lambda k: _sk(ns1, k))
            hit = f"thing:{last[6:]}"
            await store.upsert_node(ns1, "Entity", hit, entity_props(ns1, hit, hit[6:]))
            solo = await store.entities_matching(ns1, [last])
            grouped = await store.entities_matching(ns1, keys)
            assert [d["id"] for d in grouped] == [d["id"] for d in solo] == [hit]

            ids = [f"thing:e{i}" for i in range(1300)]
            await store.upsert_nodes(ns2, "Entity", [(i, entity_props(ns2, i, i[6:])) for i in ids[:650]])
            await store.upsert_nodes(ns2, "Entity", [(i, entity_props(ns2, i, i[6:])) for i in ids[650:]])
            assert await count_keys(ns2) == 2600
            await store.delete_nodes(ns2, "Entity", ids[:1024])
            assert await count_keys(ns2) == 552
            await store.delete_nodes(ns2, "Entity", ids[1024:])
            assert await count_keys(ns2) == 0

            await store.upsert_nodes(
                ns3,
                "Entity",
                [
                    ("thing:t0", entity_props(ns3, "thing:t0", "t0", type="T0", rank=0)),
                    ("thing:t519", entity_props(ns3, "thing:t519", "t519", type="T519", rank=179)),
                    ("thing:other", entity_props(ns3, "thing:other", "other", type="Other", rank=999)),
                    ("thing:norank", entity_props(ns3, "thing:norank", "norank", type="Other")),
                ],
            )

            def ids_of(rows):
                return sorted(d["id"] for d in rows)

            dup = await store.match_nodes(ns3, "Entity", any_of={"type": ["T0"] * 512 + ["T519"]})
            assert ids_of(dup) == ["thing:t0", "thing:t519"]
            over = await store.match_nodes(ns3, "Entity", any_of={"type": [f"T{i}" for i in range(520)]})
            assert ids_of(over) == ["thing:t0", "thing:t519"]
            ranked = await store.match_nodes(ns3, "Entity", any_of={"rank": list(range(180))})
            assert ids_of(ranked) == ["thing:t0", "thing:t519"]
        finally:
            for ns in (ns1, ns2, ns3):
                with suppress(Exception):
                    await store.delete_nodes_by(ns, "Entity", equals={})
                with suppress(Exception):
                    await store.delete_nodes_by(ns, "_SgEntityKey", equals={})
            await store.close()

    run(go())


def test_drop_namespace_survives_a_thousand_parallel_edge_versions():
    ns, other = unique_ns("drop1005"), unique_ns("drop1005_other")
    g = SelfGraph(make_store(), namespace=ns)
    rest = SelfGraph(make_store(), namespace=other)
    entities = [{"name": "A", "type": "T", "id": "t:a"}, {"name": "B", "type": "T", "id": "t:b"}]

    async def go():
        try:
            await g.initialize()
            await rest.initialize()
            await g.insert.facts({"entities": entities})
            await rest.insert.facts(
                {
                    "entities": entities,
                    "relations": [{"id": "relation:o", "from_entity": "t:a", "type": "KNOWS", "to_entity": "t:b"}],
                }
            )
            await g.store.create_edges(
                ns,
                "Entity",
                "Entity",
                [
                    (
                        "KNOWS",
                        "t:a",
                        "t:b",
                        {"id": "relation:p", "ns": ns, "revision": rev, "is_current": rev == 1005},
                    )
                    for rev in range(1, 1006)
                ],
            )
            listed = {info.namespace: info for info in await g.namespaces()}
            assert (listed[ns].entities, listed[ns].relations) == (2, 1)
            assert (await g.store.count_edges_by_ns("Entity", "Entity"))[ns] == 1005
            assert (await g.store.count_edges_by_ns("Entity", "Entity", current_only=True))[ns] == 1
            preview = await g.drop_namespace(dry_run=True, confirm=ns)
            assert (preview.entities, preview.relations, preview.relation_history) == (2, 1, 1004)
            dropped = await g.drop_namespace()
            assert (dropped.relations, dropped.relation_history) == (1, 1004)
            empty = await g.drop_namespace(dry_run=True, confirm=ns)
            assert (empty.nodes, empty.entities, empty.relations, empty.relation_history) == (0, 0, 0, 0)
            kept = await rest.drop_namespace(dry_run=True, confirm=other)
            return dropped.nodes, (kept.entities, kept.relations, kept.relation_history)
        finally:
            for graph in (g, rest):
                with suppress(Exception):
                    await graph.drop_namespace()
                await graph.close()

    nodes, kept = run(go())
    assert nodes > 0
    assert kept == (2, 1, 0)


def test_unfiltered_edge_pages_walk_the_sort_key_in_the_same_order_as_the_filtered_read():
    store, ns = make_store(), unique_ns("walk")

    async def go():
        async with SelfGraph(store, namespace=ns) as g:
            names = [f"w{i}" for i in range(30)]
            relations = [
                {
                    "from_entity": f"person:{names[i % 30]}",
                    "type": ("KNOWS", "LIKES")[i % 2],
                    "to_entity": f"person:{names[(i * 7 + 3) % 30]}",
                }
                for i in range(60)
            ]
            await g.insert.facts({"entities": [{"type": "Person", "name": n} for n in names], "relations": relations})
            first = (await g.relations.list(limit=10)).items
            for relation in first[:4]:
                await g.relations.update(relation.id, set_properties={"note": "x"})
            cases = [
                {},
                {"skip": 25},
                {"current_only": True},
                {"type": "KNOWS"},
                {"to_label": "Entity", "current_only": True, "skip": 5},
                {"id_gt": first[2].id},
                {"id_gt": first[1].id, "current_only": True, "limit": 7},
            ]
            out = []
            for case in cases:
                args = {"from_label": "Entity", "limit": 40, **case}
                walked = await store.match_edges(ns, **args)
                filtered = await store.match_edges(ns, equals={"ns": ns}, **args)
                out.append((len(walked) > 0, walked == filtered))
            await g.drop_namespace()
        return out

    assert run(go()) == [(True, True)] * 7


def test_edges_stored_without_the_sort_key_still_list_and_export():
    ns = unique_ns("keyless")
    entities = [{"type": "Person", "name": n} for n in ("Ann", "Bob", "Cy")]
    relations = [
        {"from_entity": "person:ann", "type": "KNOWS", "to_entity": "person:bob"},
        {"from_entity": "person:bob", "type": "KNOWS", "to_entity": "person:cy"},
    ]

    async def go():
        async with SelfGraph(make_store(), namespace=ns) as g:
            await g.insert.facts({"entities": entities, "relations": relations})
            await g.store._run(
                f"MATCH ()-[r:RELATES]->() WHERE NOT r.ns <> $ns REMOVE r.`{_edge_sort_key(ns, 'Entity')}`", {"ns": ns}
            )
        store = make_store()
        async with SelfGraph(store, namespace=ns) as g:
            listed = len((await g.relations.list()).items)
            exported = sum(1 for row in await g.export_snapshot() if row.kind == "edge")
            walked = await store.match_edges(ns, from_label="Entity")
            same = walked == await store.match_edges(ns, from_label="Entity", equals={"ns": ns})
            await g.drop_namespace()
        return listed, exported, len(walked), same

    assert run(go()) == (2, 2, 2, True)
