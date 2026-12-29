import asyncio
import json
import re
from datetime import datetime, timezone
from unittest.mock import AsyncMock

from selfgraph import HydraDBStore, StoreError, _ops
from selfgraph._serde import encode_entity_props
from selfgraph.models import CypherResult


def _row(id: str, ob: str) -> dict:
    return {"doc": json.dumps({"id": id, "ns": "seek"}), "stored_id": id, "stored_ns": "seek", "__ob": ob}


def test_a_value_list_sends_each_distinct_value_once_keeping_one_and_true_apart(monkeypatch):
    async def go():
        store = HydraDBStore("bolt://127.0.0.1:1", auth=("neo4j", "unused"))
        execute = AsyncMock(return_value=CypherResult())
        monkeypatch.setattr(store, "_exec", execute)
        try:
            await store.match_nodes("seek", "Source", any_of={"flag": [1, True, 1, True]})
        finally:
            await store.close()
        sent = [value for call in execute.await_args_list for value in call.args[1]["in0"]]
        assert [(type(value).__name__, value) for value in sent] == [("int", 1), ("bool", True)]
        assert all("n.`flag` IN $in0" in call.args[0] for call in execute.await_args_list)

    asyncio.run(go())


def test_a_node_more_than_one_chunk_returns_is_read_once(monkeypatch):
    async def go():
        store = HydraDBStore("bolt://127.0.0.1:1", auth=("neo4j", "unused"))
        rows = [_row("x:b", "x:b"), _row("x:a", "x:a")]
        execute = AsyncMock(return_value=CypherResult(rows=rows))
        monkeypatch.setattr(store, "_exec", execute)
        try:
            found = await store.match_nodes("seek", "Source", any_of={"flag": list(range(33))})
        finally:
            await store.close()
        assert [doc["id"] for doc in found] == ["x:a", "x:b"]
        assert [call.args[1]["in0"] for call in execute.await_args_list] == [list(range(32)), [32]]

    asyncio.run(go())


def test_a_type_filter_seeks_to_its_ids_instead_of_reading_every_entity(monkeypatch):
    async def go():
        made = datetime(2024, 1, 1, tzinfo=timezone.utc)
        named = [("Passage", f"p{i:04}") for i in range(3000)] + [("Company", n) for n in ("acme", "zeta")]
        stored = sorted(
            (
                encode_entity_props(
                    ns="seek",
                    id=f"{t.lower()}:{n}",
                    type=t,
                    name=n,
                    aliases=[],
                    external_ids={},
                    properties={},
                    source_count=1,
                    created_at=made,
                    updated_at=made,
                )
                for t, n in named
            ),
            key=lambda doc: doc["id"],
        )
        sent = []

        async def execute(query, params=None):
            sent.append((query, dict(params or {})))
            after = [d for d in stored if d["id"] > params.get("id_gt", "")][params["skip"] :][: params["limit"]]
            return CypherResult(rows=[{"doc": json.dumps(d), "stored_id": d["id"], "stored_ns": "seek"} for d in after])

        store = HydraDBStore("bolt://127.0.0.1:1", auth=("neo4j", "unused"))
        monkeypatch.setattr(store, "_exec", execute)
        try:
            found = await _ops.list_entities(store, "seek", type="COMPANY", name=None, skip=0, limit=50)
        finally:
            await store.close()
        assert [e.id for e in found] == ["company:acme", "company:zeta"]
        assert [(params["id_gt"], params["limit"]) for _, params in sent] == [("company:", 50)]
        assert "STARTS WITH '' AND n.`" in sent[0][0] and "` > $id_gt" in sent[0][0]

    asyncio.run(go())


def test_namespaces_pages_the_edge_count_on_a_server_that_times_out_a_full_edge_read(monkeypatch):
    nodes = {
        "Entity": ["a", "b", "a", "a", "b", "a", "a"],
        "Source": ["c", "a"],
        "DecisionTrace": [],
        "Chunk": [],
    }
    edges = [
        ("a", 8, "Entity", "Entity", True),
        ("a", 2, "Entity", "Entity", True),
        ("a", 30, "Entity", "Entity", True),
        ("a", 6, "Entity", "Entity", False),
        ("a", 11, "Entity", "Source", True),
        ("b", 15, "Entity", "Entity", True),
        (None, 4, "Entity", "Entity", True),
    ]
    page = 3

    async def execute(query, params=None):
        if "-[r:RELATES]->" not in query:
            held = nodes[re.search(r"MATCH \(n:(\w+)\)", query).group(1)]
            return CypherResult(rows=[{"ns": ns, "c": held.count(ns)} for ns in sorted(set(held))])
        rows = [{"iid": i, "ns": ns, "fl": fl, "tl": tl, "active": cur} for ns, i, fl, tl, cur in edges]
        if "$after" in query:
            rows = sorted((r for r in rows if r["iid"] > params["after"]), key=lambda r: r["iid"])[: params["limit"]]
        if len(rows) > page:
            raise StoreError("HydraDB query failed: cypher_edge_metadata exceeded query timeout after 29999 ms")
        return CypherResult(rows=rows)

    async def go():
        store = HydraDBStore("bolt://127.0.0.1:1", auth=("neo4j", "unused"))
        monkeypatch.setattr(store, "_exec", execute)
        monkeypatch.setattr("selfgraph.stores.hydradb._COUNT_PAGE", page, raising=False)
        try:
            return await _ops.list_namespaces(store)
        finally:
            await store.close()

    listed = asyncio.run(go())
    counts = [(n.namespace, n.entities, n.relations, n.relation_history, n.sources) for n in listed]
    assert counts == [("a", 5, 3, 1, 1), ("b", 2, 1, 0, 0), ("c", 0, 0, 0, 1)]
