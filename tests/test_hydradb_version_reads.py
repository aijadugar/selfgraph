import asyncio
import json
import re
from unittest.mock import AsyncMock

from selfgraph import HydraDBStore
from selfgraph.models import CypherResult
from selfgraph.stores.hydradb import _edge_id, _sk


def test_hydradb_version_reads_filter_after_selecting_sources(monkeypatch):
    async def go():
        store = HydraDBStore("bolt://127.0.0.1:1", auth=("neo4j", "unused"))
        execute = AsyncMock(return_value=CypherResult())
        monkeypatch.setattr(store, "_exec", execute)
        try:
            await store.match_edges("versions", from_label="Entity", to_label="Entity", type="KNOWS", current_only=True)
            await store.match_edges("versions", from_label="Entity", to_label="Entity", from_in=["person:a"])
            await store.get_current_edge("versions", "relation:a")
            await store.list_edge_versions("versions", "relation:a")
            assert await store.edge_versions("versions", "Entity", "Entity", ["relation:b", "relation:a"]) == []
        finally:
            await store.close()
        keyless, current, history, by_id, versions, batch = (call.args[0] for call in execute.await_args_list)
        assert "MATCH ()-[r:RELATES {ns: $ns}]->()" in keyless and "` IS NULL" in keyless
        assert "RETURN DISTINCT r.fl AS fl" in keyless
        assert "MATCH ()-[r:RELATES]->() WHERE r.`k_RELATES_Entity_" in current and "STARTS WITH ''" in current
        assert "NOT r.`tl` <> $tl" in current and "NOT r.`etype` <> $etype" in current
        assert "NOT r.is_current <> true" in current
        assert "UNWIND $fiids_in AS __a MATCH (a:Entity {id: __a})" in history and "NOT r.`ns` <> $eq0" in history
        assert "r.is_current" not in history
        assert "{sid: $sid}" in by_id
        assert "NOT r.is_current <> true" in by_id
        assert "MATCH ()-[r:RELATES {sid: $sid}]->()" in versions and "NOT r.`ns` <> $ns" in versions
        assert "ORDER BY rev" in versions and "r.`sid`" not in versions
        assert "r.sid IN $sids" in batch and "NOT r.`fl` <> $fl" in batch
        assert "RETURN r.sid AS sid" in batch

    asyncio.run(go())


def test_bulk_version_reads_deduplicate_ids_and_preserve_requested_id_order(monkeypatch):
    async def go():
        store = HydraDBStore("bolt://127.0.0.1:1")
        rows = [
            {
                "sid": sid,
                "stored_id": sid,
                "stored_ns": "versions",
                "doc": json.dumps({"id": sid, "revision": revision}),
                "fa": "x:a",
                "tb": "x:b",
                "et": "LINK",
            }
            for sid, revision in (("relation:a", 1), ("relation:b", 1), ("relation:a", 2))
        ]
        execute = AsyncMock(side_effect=[CypherResult(rows=rows)])
        monkeypatch.setattr(store, "_exec", execute)
        try:
            result = await store.edge_versions(
                "versions", "Entity", "Entity", ["relation:b", "relation:a", "relation:b"]
            )
            assert [(r["props"]["id"], r["props"]["revision"]) for r in result] == [
                ("relation:b", 1),
                ("relation:a", 1),
                ("relation:a", 2),
                ("relation:b", 1),
            ]
            read = execute.await_args_list[0]
            assert read.args[1]["sids"] == ["relation:b", "relation:a"]
            assert "MATCH ()-[r:RELATES]->() WHERE r.sid IN $sids" in read.args[0]
            assert "NOT r.`ns` <> $ns" in read.args[0]
            assert "NOT r.`fl` <> $fl" in read.args[0] and "NOT r.`tl` <> $tl" in read.args[0]
            execute.reset_mock()
            assert await store.edge_versions("versions", None, None, []) == []
            assert await store.edge_versions("versions", None, None, [str(i) for i in range(257)]) is None
            execute.assert_not_awaited()
        finally:
            await store.close()

    asyncio.run(go())


def test_unanchored_scalar_filters_seek_sources_before_reading_histories(monkeypatch):
    async def go():
        store = HydraDBStore("bolt://127.0.0.1:1")
        execute = AsyncMock(return_value=CypherResult())
        monkeypatch.setattr(store, "_exec", execute)
        try:
            assert (
                await store.match_edges(
                    "versions", from_label="Profile", to_label="Entity", equals={"about_entity": "x:missing"}
                )
                == []
            )
            execute.assert_awaited_once()
            assert "{`about_entity`: $seek}" in execute.call_args.args[0]
            execute.reset_mock()
            execute.side_effect = [CypherResult(rows=[{"source": 1}, {"source": 1}, {"source": 2}]), CypherResult()]
            assert (
                await store.match_edges(
                    "versions",
                    from_label="Profile",
                    to_label="Entity",
                    equals={"about_entity": "x:a"},
                    type="PREF",
                    current_only=True,
                    skip=2,
                    limit=3,
                    id_gt="relation:a",
                )
                == []
            )
            second = execute.await_args_list[1]
            assert "UNWIND $sources AS __a MATCH (a:Profile {id: __a})" in second.args[0]
            assert second.args[1]["sources"] == [1, 2]
            assert second.args[1]["ns"] == "versions" and second.args[1]["skip"] == 2 and second.args[1]["limit"] == 3
            assert "NOT r.is_current <> true" in second.args[0] and "ORDER BY __ob, __rev" in second.args[0]
        finally:
            await store.close()

    asyncio.run(go())


def test_filtered_source_seek_caps_history_rows_and_falls_back(monkeypatch):
    async def go():
        store = HydraDBStore("bolt://127.0.0.1:1")
        execute = AsyncMock(side_effect=[CypherResult(rows=[{"source": 1}] * 257), CypherResult()])
        monkeypatch.setattr(store, "_exec", execute)
        try:
            assert (
                await store.match_edges("versions", from_label="Profile", equals={"about_entity": "x:a"}, limit=1) == []
            )
            first, second = execute.await_args_list
            assert "LIMIT $seek_limit" in first.args[0] and first.args[1]["seek_limit"] == 257
            assert "(a:Profile {ns: $ns})" in second.args[0] and "sources" not in second.args[1]
            execute.reset_mock()
            execute.side_effect = None
            execute.return_value = CypherResult()
            assert await store.match_edges("versions", from_label="Entity", equals={"value": ["a"]}, limit=1) == []
            execute.assert_awaited_once()
            assert "seek_limit" not in execute.call_args.args[1]
            execute.reset_mock()
            execute.side_effect = None
            execute.return_value = CypherResult()
            assert await store.match_edges("versions", from_label="Profile", equals={"value": ["a"]}, limit=1) == []
            execute.assert_awaited_once()
            assert "{`fl`: $seek}" in execute.call_args.args[0]
            assert execute.call_args.args[1]["seek"] == "Profile"
        finally:
            await store.close()

    asyncio.run(go())


def test_create_edges_writes_retirements_first_in_one_statement_per_column_set(monkeypatch):
    async def go():
        store = HydraDBStore("bolt://127.0.0.1:1")
        execute = AsyncMock(return_value=CypherResult())
        monkeypatch.setattr(store, "_exec", execute)
        rows = [
            (
                "KNOWS",
                "x:a",
                f"x:{i}",
                {"id": f"relation:{i}", "ns": "edges", "revision": 1, "is_current": current, **extra}
                | ({} if current else {"invalidated_by": f"relation:{i}"}),
            )
            for current in (False, True)
            for i in range(200)
            for extra in [{"role": "dev"} if i % 2 else {"since": 2020}]
        ]
        try:
            await store.create_edges("edges", "Entity", "Entity", rows)
        finally:
            await store.close()
        return [
            {row["is_current"] for row in call.args[1]["rows"]}
            for call in execute.await_args_list
            if "MERGE (a)-[r:" in call.args[0]
        ]

    assert asyncio.run(go()) == [{False}, {False}, {True}, {True}]


def test_empty_list_filters_return_without_running_a_query(monkeypatch):
    async def go():
        store = HydraDBStore("bolt://127.0.0.1:1", auth=("neo4j", "unused"))
        execute = AsyncMock(return_value=CypherResult())
        monkeypatch.setattr(store, "_exec", execute)
        try:
            assert await store.match_nodes("ns", "Entity", any_of={"id": []}) == []
            assert await store.match_nodes("ns", "Entity", any_of={"type": []}) == []
            assert await store.match_nodes("ns", "Entity", any_of={"id": ["x:a"], "type": []}) == []
            assert await store.match_edges("ns", from_label="Entity", from_in=[]) == []
            assert await store.match_edges("ns", from_label="Entity", to_in=[]) == []
            assert await store.match_edges("ns", from_label="Entity", from_id="x:a", to_in=[]) == []
            assert await store.delete_edges_from("ns", [], ["x:a"]) == 0
            assert await store.delete_edges_from("ns", ["r:1"], []) == 0
        finally:
            await store.close()
        execute.assert_not_awaited()

    asyncio.run(go())


def test_create_edges_scopes_and_batches_unset_probes_and_removes(monkeypatch):
    async def go():
        store = HydraDBStore("bolt://127.0.0.1:1", auth=("neo4j", "unused"))

        stored = [
            {"fa": "x:a", "etype": "LINKS", "tb": "x:b", "sid": f"relation:{i}", "revision": 1} for i in range(1050)
        ]
        stored.append({"fa": "x:c", "etype": "LINKS", "tb": "x:d", "sid": None, "revision": None})

        async def fake(query, params=None):
            if "IS NOT NULL" in query:
                return CypherResult(rows=stored)
            return CypherResult()

        execute = AsyncMock(side_effect=fake)
        monkeypatch.setattr(store, "_exec", execute)
        rows = [
            ("LINKS", "x:a", "x:b", {"id": f"relation:{i}", "ns": "edges", "revision": 1, "event_time": None})
            for i in range(1050)
        ]
        rows.append(("LINKS", "x:c", "x:d", {"ns": "edges", "event_time": None}))
        try:
            await store.create_edges("edges", "Entity", "Entity", rows)
        finally:
            await store.close()
        calls = [(call.args[0], call.args[1] or {}) for call in execute.await_args_list]
        probes = [(q, p) for q, p in calls if "IS NOT NULL" in q]
        scoped = [(q, p) for q, p in probes if "r.sid IN $sids" in q]
        assert [len(p["sids"]) for _, p in scoped] == [1000, 50]
        assert all(
            "NOT (NOT r.sid IN $sids)" in q and "NOT (NOT r.revision IN $revs)" in q and "ids" not in p
            for q, p in scoped
        )
        assert all(p["ns"] == "edges" and p["revs"] == [1] for _, p in scoped)
        unscoped = [(q, p) for q, p in probes if "r.sid IN $sids" not in q]
        assert len(unscoped) == 1 and len(unscoped[0][1]["sources"]) == 1
        assert unscoped[0][1]["ns"] == "edges" and "sids" not in unscoped[0][1] and "revs" not in unscoped[0][1]
        removes = [(q, p) for q, p in calls if " REMOVE " in q]
        assert [len(p["rows"]) for _, p in removes] == [1000, 50, 1]

    asyncio.run(go())


def test_create_edges_removes_unset_keys_only_for_edges_that_exist(monkeypatch):
    async def go():
        store = HydraDBStore("bolt://127.0.0.1:1", auth=("neo4j", "unused"))
        stored = []
        probes, removes = [], []

        async def fake(query, params=None):
            if "IS NOT NULL" in query:
                probes.append((query, params))
                return CypherResult(rows=list(stored))
            if " REMOVE " in query:
                removes.append(params["rows"])
            return CypherResult()

        execute = AsyncMock(side_effect=fake)
        monkeypatch.setattr(store, "_exec", execute)
        try:
            await store.create_edges(
                "edges",
                "Entity",
                "Entity",
                [
                    ("LINKS", "x:a", "x:b", {"id": "rel:1", "ns": "edges", "revision": 2, "event_time": None}),
                ],
            )
            query, params = probes[-1]
            assert "NOT (NOT r.sid IN $sids)" in query and "NOT (NOT r.revision IN $revs)" in query
            assert params["ns"] == "edges" and params["sids"] == ["rel:1"] and params["revs"] == [2]
            assert removes == []

            stored.append({"fa": "x:a", "etype": "LINKS", "tb": "x:b", "sid": "rel:1", "revision": 1})
            await store.create_edges(
                "edges",
                "Entity",
                "Entity",
                [
                    ("LINKS", "x:a", "x:b", {"id": "rel:1", "ns": "edges", "revision": 2, "event_time": None}),
                    ("LINKS", "x:a", "x:b", {"id": "rel:2", "ns": "edges", "revision": 1, "event_time": None}),
                ],
            )
            assert removes == []

            stored.append({"fa": "x:a", "etype": "LINKS", "tb": "x:b", "sid": "rel:2", "revision": 1})
            await store.create_edges(
                "edges",
                "Entity",
                "Entity",
                [
                    ("LINKS", "x:a", "x:b", {"id": "rel:1", "ns": "edges", "revision": 2, "event_time": None}),
                    ("LINKS", "x:a", "x:b", {"id": "rel:2", "ns": "edges", "revision": 1, "event_time": None}),
                    ("LINKS", "x:a", "x:b", {"id": "rel:3", "ns": "edges", "revision": 1, "event_time": None}),
                ],
            )
            assert removes == [
                [
                    {
                        "f": _sk("edges", "x:a"),
                        "t": _sk("edges", "x:b"),
                        "id": _edge_id("edges", "x:a", "LINKS", "x:b", "rel:2", 1),
                    }
                ]
            ]
        finally:
            await store.close()

    asyncio.run(go())


def test_unanchored_match_edges_seeks_the_edge_type_then_label_then_scan(monkeypatch):
    async def go():
        store = HydraDBStore("bolt://127.0.0.1:1", auth=("neo4j", "unused"))
        execute = AsyncMock(return_value=CypherResult())
        monkeypatch.setattr(store, "_exec", execute)
        monkeypatch.setattr(store, "_all_keyed", AsyncMock(return_value=False))
        try:
            assert (
                await store.match_edges(
                    "versions", from_label="Entity", to_label="Entity", type="OWNS", current_only=True
                )
                == []
            )
            query, params = execute.call_args.args
            assert "LIMIT $seek_limit" in query and "{`etype`: $seek}" in query
            assert params["seek"] == "OWNS" and params["seek_limit"] == 257

            execute.reset_mock()
            execute.side_effect = [
                CypherResult(rows=[{"source": 1}, {"source": 1}, {"source": 2}]),
                CypherResult(rows=[]),
            ]
            assert (
                await store.match_edges(
                    "versions", from_label="Entity", to_label="Entity", type="OWNS", current_only=True
                )
                == []
            )
            seeded = execute.await_args_list[1].args
            assert "UNWIND $sources AS __a MATCH (a:Entity {id: __a})" in seeded[0]
            assert seeded[1]["sources"] == [1, 2]
            assert "NOT r.`etype` <> $eq1" in seeded[0] and "NOT r.is_current <> true" in seeded[0]

            execute.reset_mock()
            execute.side_effect = [CypherResult(rows=[{"source": i} for i in range(257)]), CypherResult(rows=[])]
            assert (
                await store.match_edges(
                    "versions", from_label="Entity", to_label="Entity", type="OWNS", current_only=True
                )
                == []
            )
            fallback = execute.await_args_list[1].args
            assert "(a:Entity {ns: $ns})" in fallback[0] and "sources" not in fallback[1]
            assert "NOT r.`etype` <> $eq1" in fallback[0]

            for equals in (None, {"value": ["a"]}):
                execute.reset_mock()
                execute.side_effect = [CypherResult(rows=[{"source": 7}]), CypherResult(rows=[])]
                assert await store.match_edges("versions", from_label="Profile", current_only=True, equals=equals) == []
                probe, seeded = (call.args for call in execute.await_args_list)
                assert "{`fl`: $seek}" in probe[0] and probe[1]["seek"] == "Profile" and probe[1]["seek_limit"] == 257
                assert "UNWIND $sources AS __a MATCH (a:Profile {id: __a})" in seeded[0]
                assert seeded[1]["sources"] == [7]

            execute.reset_mock()
            execute.side_effect = None
            execute.return_value = CypherResult()
            assert await store.match_edges("versions", from_label="Profile", current_only=True) == []
            execute.assert_awaited_once()
            query, params = execute.call_args.args
            assert "{`fl`: $seek}" in query and params["seek"] == "Profile" and params["seek_limit"] == 257

            execute.reset_mock()
            execute.side_effect = [CypherResult(rows=[{"source": i} for i in range(257)]), CypherResult(rows=[])]
            assert await store.match_edges("versions", from_label="Profile", current_only=True) == []
            fallback = execute.await_args_list[1].args
            assert "(a:Profile {ns: $ns})" in fallback[0] and "sources" not in fallback[1]

            execute.reset_mock()
            execute.side_effect = None
            execute.return_value = CypherResult()
            assert (
                await store.match_edges("versions", from_label="DecisionTrace", to_label="Entity", type="CONSIDERED")
                == []
            )
            query, params = execute.call_args.args
            assert "{`etype`: $seek}" in query and params["seek"] == "CONSIDERED"

            execute.reset_mock()
            assert (
                await store.match_edges(
                    "versions", from_label="Profile", to_label="Entity", type="PREF", equals={"about_entity": "x:a"}
                )
                == []
            )
            query, params = execute.call_args.args
            assert "{`about_entity`: $seek}" in query and params["seek"] == "x:a"

            execute.reset_mock()
            assert await store.match_edges("versions", from_label="Entity", to_label="Entity") == []
            query, params = execute.call_args.args
            assert "(a:Entity {ns: $ns})" in query and "seek_limit" not in params
        finally:
            await store.close()

    asyncio.run(go())


def test_property_in_lists_dedupe_and_batch_inside_the_index_alternative_limit(monkeypatch):
    async def go():
        store = HydraDBStore("bolt://127.0.0.1:1", auth=("neo4j", "unused"))
        execute = AsyncMock(return_value=CypherResult())
        monkeypatch.setattr(store, "_exec", execute)
        try:
            await store.entities_matching("ns", [f"plain:item{i}" for i in range(256)])
            await store.delete_nodes("ns", "Entity", [f"e:{i}" for i in range(1024)] + ["e:0", "e:1"])
            await store.delete_nodes("ns", "Entity", [f"e:{i}" for i in range(5)])
            await store.match_nodes("ns", "Entity", any_of={"type": ["T0"] * 512 + ["T1"]})
            await store.match_nodes("ns", "Entity", any_of={"type": [f"T{i}" for i in range(513)]})
            await store.match_nodes("ns", "Entity", any_of={"rank": list(range(170))})
            await store.match_nodes("ns", "Entity", any_of={"rank": list(range(171))})
            await store.match_nodes("ns", "Entity", any_of={"flag": [1, True, 1, True]})
        finally:
            await store.close()
        calls = [(call.args[0], call.args[1] or {}) for call in execute.await_args_list]
        key_lookups = [params["keys"] for query, params in calls if "k.key IN $keys" in query]
        assert [len(batch) for batch in key_lookups] == [170, 86]
        key_deletes = [
            params["iids"] for query, params in calls if "k.eid IN $iids" in query and "DETACH DELETE" in query
        ]
        assert [len(batch) for batch in key_deletes] == [170, 170, 170, 170, 170, 170, 4]
        probes = [params for query, params in calls if "RETURN k.id AS id LIMIT" in query]
        assert len(probes) == 1 and len(probes[0]["iids"]) == 5
        assert any("UNWIND $rows" in query for query, _ in calls)
        matches = [(q, p) for q, p in calls if "RETURN n.doc" in q]
        (dup_q, dup_p), *rest, (flag_q, flag_p) = matches
        over, rank, rank_over = rest[:17], rest[17:23], rest[23:]
        assert "n.`type` IN $in0" in dup_q and "NOT (NOT" not in dup_q
        assert dup_p["in0"] == ["T0", "T1"]
        assert all("n.`type` IN $in0" in q and "NOT (NOT" not in q for q, _ in over)
        assert [v for _, p in over for v in p["in0"]] == [f"T{i}" for i in range(513)]
        assert all("n.`rank` IN $in0" in q and "NOT (NOT" not in q for q, _ in rank + rank_over)
        assert [len(p["in0"]) for _, p in rank] == [32] * 5 + [10]
        assert [v for _, p in rank for v in p["in0"]] == list(range(170))
        assert all(p["skip"] == 0 and p["limit"] == 1000 for _, p in rank)
        assert [v for _, p in rank_over for v in p["in0"]] == list(range(171))
        assert flag_p["in0"] == [1, True] and [type(v) for v in flag_p["in0"]] == [int, bool]

    asyncio.run(go())


def test_a_list_past_the_index_limit_is_sought_in_chunks_and_pages_in_id_order(monkeypatch):
    async def go():
        store = HydraDBStore("bolt://127.0.0.1:1", auth=("neo4j", "unused"))
        calls = []

        async def execute(query, params=None):
            calls.append((query, params))
            ids = sorted(f"evidence:{t[2:]}" for t in params.get("in0", ()))[params["skip"] :][: params["limit"]]
            rows = [{"doc": json.dumps({"id": i}), "stored_id": i, "stored_ns": "ns", "__ob": i} for i in ids]
            return CypherResult(rows=rows)

        monkeypatch.setattr(store, "_exec", execute)
        many = [f"x:{i:04}" for i in reversed(range(1000))]
        try:
            page = await store.match_nodes("ns", "Evidence", any_of={"target_id": many}, skip=300, limit=250)
            assert [row["id"] for row in page] == [f"evidence:{i:04}" for i in range(300, 550)]
            assert [len(p["in0"]) for _, p in calls] == [32] * 31 + [8] and all("NOT (NOT" not in q for q, p in calls)

            calls.clear()
            await store.match_nodes("ns", "Evidence", any_of={"source_id": many, "target_id": ["x:0001"]})
            ((query, params),) = calls
            assert "NOT (NOT n.`source_id` IN $in0)" in query and " AND n.`target_id` IN $in1" in query

            calls.clear()
            await store.match_nodes("ns", "Evidence", any_of={"id": ["evidence:a"], "target_id": many})
            ((query, _),) = calls
            assert "UNWIND $iids" in query and "NOT (NOT n.`target_id` IN $in1)" in query
        finally:
            await store.close()

    asyncio.run(go())


def test_namespace_edge_counts_walk_edge_ids_and_never_use_edge_property_equality(monkeypatch):
    async def go():
        store = HydraDBStore("bolt://127.0.0.1:1", auth=("neo4j", "unused"))
        edges = [
            {"iid": 1, "ns": "work", "fl": "Entity", "tl": "Entity", "active": True},
            {"iid": 2, "ns": "work", "fl": "Entity", "tl": "Entity", "active": None},
            {"iid": 3, "ns": None, "fl": "Entity", "tl": "Entity", "active": True},
            {"iid": 4, "ns": "work", "fl": "Entity", "tl": "Source", "active": True},
        ]
        results = [
            CypherResult(rows=edges),
            CypherResult(rows=edges),
            CypherResult(
                rows=[
                    {"fl": "Entity", "tl": "Entity", "active": True, "n": 1},
                    {"fl": "Entity", "tl": "Entity", "active": None, "n": 4},
                ]
            ),
        ]
        execute = AsyncMock(side_effect=results)
        monkeypatch.setattr(store, "_exec", execute)
        try:
            every = await store.count_edges_by_ns("Entity", "Entity")
            current = await store.count_edges_by_ns("Entity", "Entity", current_only=True)
            versions = await store.count_edge_versions_in_ns("work")
        finally:
            await store.close()
        assert every == {"work": 2}
        assert current == {"work": 1}
        assert versions == {("Entity", "Entity", True): 1, ("Entity", "Entity", False): 4}
        calls = execute.await_args_list
        every_q, current_q, versions_q = (call.args[0] for call in calls)
        for query in (every_q, current_q, versions_q):
            assert re.search(r"\br\.`?[A-Za-z_][A-Za-z0-9_]*`?\s*=", query) is None
        for query in (every_q, current_q):
            assert "MATCH ()-[r:RELATES]->() WHERE r.id > $after" in query and "ORDER BY r.id LIMIT $limit" in query
        assert calls[0].args[1] == calls[1].args[1] == {"after": -1, "limit": 4096}
        assert "MATCH (a)-[r:RELATES {ns: $ns}]->()" in versions_q and "a.ns = $ns" in versions_q
        assert calls[2].args[1] == {"ns": "work"}

    asyncio.run(go())
