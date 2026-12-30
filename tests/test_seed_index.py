import random
from contextlib import suppress
from datetime import datetime, timezone

import pytest
from helpers import fresh_graph, run

from selfgraph import SelfGraph, ValidationError, _ops, retrieval

WORDS = ["card", "cards", "charge", "charging", "ann", "acme", "billing", "x", "q", "río", "東京", "payments", "pay"]
TYPES = ["Person", "Company", "Function"]


def _name(rng):
    return " ".join(rng.choice(WORDS) for _ in range(rng.randint(1, 3)))


def _entity(rng, i):
    entity = {"type": rng.choice(TYPES), "name": f"{_name(rng)} {i}" if rng.random() < 0.8 else rng.choice(WORDS)}
    if rng.random() < 0.3:
        entity["aliases"] = [_name(rng)]
    if rng.random() < 0.3:
        entity["properties"] = {"note": _name(rng), "size": rng.randint(1, 9)}
    return entity


async def _reads(g, rng):
    out = []
    for _ in range(4):
        query = _name(rng)
        out.append((await g.search(query, k=5)).model_dump())
        out.append((await g.search(query, types=[rng.choice(TYPES)], kinds=["entity"], k=3)).model_dump())
        out.append((await g.retrieve(query, k=4, depth=1)).model_dump())
        out.append((await g.search(query, as_of="2999-01-01")).model_dump())
    return out


async def _compare(g, rng, monkeypatch):
    state = rng.getstate()
    cached = await _reads(g, rng)
    rng.setstate(state)
    with monkeypatch.context() as m:
        m.setattr(retrieval, "_seed_index", _no_index)
        streamed = await _reads(g, rng)
    assert cached == streamed


async def _no_index(graph, ns):
    return None


def test_seed_index_matches_the_full_scan_across_writes(monkeypatch):
    rng = random.Random(7)
    g = fresh_graph("seedindex", resolver="exact")
    other = SelfGraph(store=g.store, namespace=g.namespace, resolver="exact")

    async def check():
        entities = [_entity(rng, i) for i in range(60)]
        await g.insert.facts({"entities": entities})
        ids = [e.id for e in (await g.entities.list(limit=100)).items]
        relations = [{"from_entity": rng.choice(ids), "type": "KNOWS", "to_entity": rng.choice(ids)} for _ in range(40)]
        await g.insert.facts({"relations": relations})
        await _compare(g, rng, monkeypatch)
        before = (await g.search("charge card")).model_dump()
        await g.entities.update(ids[0], name="charge card billing", aliases=["acme pay"])
        await other.insert.facts({"entities": [_entity(rng, i) for i in range(60, 70)]})
        await _compare(g, rng, monkeypatch)
        await other.entities.delete(ids[1])
        await g.entities.merge(ids[2], ids[3])
        await _compare(g, rng, monkeypatch)
        await other.entities.update(ids[4], properties={"note": "río 東京 payments"})
        await _compare(g, rng, monkeypatch)
        assert (await g.search("charge card")).model_dump() != before

    run(check())


def test_seed_index_reads_entities_once_per_write(monkeypatch):
    g = fresh_graph("seedonce", resolver="exact")
    other = SelfGraph(store=g.store, namespace=g.namespace, resolver="exact")
    scans = []
    scan = _ops.scan_nodes

    def counted(runner, ns, label, *args, **kwargs):
        if label == "Entity":
            scans.append(label)
        return scan(runner, ns, label, *args, **kwargs)

    monkeypatch.setattr(_ops, "scan_nodes", counted)

    async def check():
        await g.insert.facts({"entities": [{"type": "Person", "name": "Ann"}, {"type": "Company", "name": "Acme"}]})
        first = await g.search("ann")
        await g.retrieve("acme")
        await g.search("acme", types=["Company"])
        assert len(scans) == 1
        hit = first.hits[0].entity
        hit.aliases.append("changed")
        assert (await g.search("ann")).hits[0].entity.aliases == []
        await other.insert.facts({"entities": [{"type": "Person", "name": "Annie Ann"}]})
        assert [h.id for h in (await g.search("ann")).hits] == ["person:ann", "person:annie-ann"]
        assert len(scans) == 2

    run(check())


def test_seed_index_sees_a_write_cut_off_after_its_data(monkeypatch):
    g = fresh_graph("seedcut", resolver="exact")
    other = SelfGraph(store=g.store, namespace=g.namespace, resolver="exact")

    async def cut(*args, **kwargs):
        raise RuntimeError("cut off")

    async def check():
        await g.insert.facts({"entities": [{"type": "Person", "name": "Ann"}]})
        assert await _ops.write_generation(g.store, g.namespace) is not None
        assert (await g.search("zeb")).hits == []
        with monkeypatch.context() as m:
            m.setattr(g.store, "create_edges", cut)
            with suppress(RuntimeError):
                await other.insert.facts(
                    {
                        "entities": [{"type": "Person", "name": "Zeb"}, {"type": "Person", "name": "Bob"}],
                        "relations": [{"from_entity": "person:zeb", "type": "KNOWS", "to_entity": "person:bob"}],
                    }
                )
        fresh = SelfGraph(store=g.store, namespace=g.namespace, resolver="exact")
        assert (await g.search("zeb")).model_dump() == (await fresh.search("zeb")).model_dump()

    run(check())


def test_drop_namespace_removes_the_write_tokens():
    g = fresh_graph("seeddrop", resolver="exact")
    other = SelfGraph(store=g.store, namespace=g.namespace, resolver="exact")

    async def check():
        await g.insert.facts({"entities": [{"type": "Person", "name": "Ann"}]})
        assert [h.id for h in (await g.search("ann")).hits] == ["person:ann"]
        assert await g.store.match_nodes(g.namespace, "WriteGeneration") != []
        await other.drop_namespace()
        assert await g.store.match_nodes(g.namespace, "WriteGeneration") == []
        assert (await g.search("ann")).hits == []

    run(check())


def test_seed_index_serves_as_of_and_known_at_reads(monkeypatch):
    g = fresh_graph("seedasof", resolver="exact")
    scans = []
    scan = _ops.scan_nodes

    def counted(runner, ns, label, *args, **kwargs):
        if label == "Entity":
            scans.append(label)
        return scan(runner, ns, label, *args, **kwargs)

    async def reads(at):
        return [
            (await g.search("ann card", as_of=at)).model_dump(),
            (await g.search("billing", as_of=at, types=["Person"])).model_dump(),
            (await g.search("ann", known_at=at if at < "2999" else None)).model_dump(),
            (await g.retrieve("ann acme", k=4, depth=1, as_of=at, known_at=at if at < "2999" else None)).model_dump(),
        ]

    async def check():
        await g.insert.facts(
            {
                "entities": [
                    {"type": "Person", "name": "Ann", "properties": {"note": "card"}},
                    {"type": "Company", "name": "Acme"},
                ]
            },
            source_id="one",
        )
        before = datetime.now(timezone.utc).isoformat()
        await g.entities.update("person:ann", properties={"note": "billing"})
        await g.insert.facts(
            {
                "entities": [{"type": "Person", "name": "Ann Card"}, {"type": "Company", "name": "Acme"}],
                "relations": [{"from_entity": "person:ann-card", "type": "WORKS_AT", "to_entity": "company:acme"}],
            },
            source_id="two",
        )
        times = [before, "2000-01-01", "2999-01-01"]
        monkeypatch.setattr(_ops, "scan_nodes", counted)
        assert [h.id for h in (await g.search("ann")).hits] == ["person:ann", "person:ann-card"]
        indexed = [await reads(at) for at in times]
        assert len(scans) == 1
        typed = await g.retrieve("WORKS_AT", as_of="2999-01-01")
        assert [s.id for s in typed.seeds] == ["person:ann-card", "company:acme"]
        with pytest.raises(ValidationError, match="in the future"):
            await g.search("ann", known_at="2999-01-01")
        with monkeypatch.context() as m:
            m.setattr(retrieval, "_seed_index", _no_index)
            assert [await reads(at) for at in times] == indexed
            assert (await g.retrieve("WORKS_AT", as_of="2999-01-01")).seeds == []

    run(check())


def test_seed_index_drops_histories_over_their_byte_budget(monkeypatch):
    g = fresh_graph("seedbudget", resolver="exact")
    scans = []
    scan = _ops.scan_nodes

    def counted(runner, ns, label, *args, **kwargs):
        if label == "Entity":
            scans.append(label)
        return scan(runner, ns, label, *args, **kwargs)

    async def reads(at):
        return [
            (await g.search("ann card", as_of=at)).model_dump(),
            (await g.search("billing", as_of=at, types=["Person"])).model_dump(),
            (await g.search("ann", known_at=at if at < "2999" else None)).model_dump(),
            (await g.retrieve("ann acme", k=4, depth=1, as_of=at, known_at=at if at < "2999" else None)).model_dump(),
        ]

    async def check():
        people = [
            {"type": "Person", "name": name, "properties": {"note": "card"}} for name in ("Ann", "Ann Card", "Zed")
        ]
        await g.insert.facts({"entities": [*people, {"type": "Company", "name": "Acme"}]})
        before = datetime.now(timezone.utc).isoformat()
        for i in range(4):
            await g.entities.update("person:ann-card", properties={"note": f"billing {i} " + "é" * 200})
        times = [before, "2000-01-01", "2999-01-01"]
        kept = [await reads(at) for at in times]
        assert all(entry[5] is not None for entry in g._seed_index[g.namespace][1])
        current = (await g.search("ann card")).model_dump()

        monkeypatch.setattr(retrieval, "_SEED_HISTORY_BYTES", 600)
        g._seed_index.clear()
        monkeypatch.setattr(_ops, "scan_nodes", counted)
        assert (await g.search("ann card")).model_dump() == current
        await g.search("billing")
        assert len(scans) == 1
        assert [entry[5] for entry in g._seed_index[g.namespace][1]] == [None] * 4
        assert [await reads(at) for at in times] == kept
        assert len(scans) > 1
        with pytest.raises(ValidationError, match="in the future"):
            await g.search("ann", known_at="2999-01-01")

    run(check())
