from __future__ import annotations

import asyncio
from contextlib import suppress

import pytest
from helpers import (
    AUTO_COMMIT,
    CONCURRENT_TRANSACTIONS,
    CYPHER,
    FALKORDB,
    ONE_PROCESS,
    TEST_STORE,
    fresh_graph,
    make_store,
    new_graph,
    run,
)

from selfgraph.resolution import DefaultResolver

concurrent_only = pytest.mark.skipif(
    not CONCURRENT_TRANSACTIONS, reason="only a server Cypher store runs write transactions concurrently"
)


class _Meet:
    within_batch = False

    def __init__(self, arrived: asyncio.Event, other: asyncio.Event) -> None:
        """A resolver that first waits a moment for the other writer, so both read before either writes.

        @param arrived (asyncio.Event): set when this writer reaches resolution.
        @param other (asyncio.Event): set when the other writer reaches resolution.
        """
        self.arrived, self.other = arrived, other

    async def resolve(self, candidate, existing):
        """Wait for the other writer, then resolve as the default resolver does.

        @param candidate (EntityInput): the candidate entity.
        @param existing (list[Entity]): the entities it may merge into.
        @return (ResolutionDecision): the default resolver's decision.
        """
        if not self.arrived.is_set():
            self.arrived.set()
            with suppress(asyncio.TimeoutError):
                await asyncio.wait_for(self.other.wait(), 1)
        return await DefaultResolver().resolve(candidate, existing)


def _meeting() -> tuple[_Meet, _Meet]:
    first, second = asyncio.Event(), asyncio.Event()
    return _Meet(first, second), _Meet(second, first)


def _on_call(who: str) -> dict:
    return {
        "entities": [{"type": "Person", "name": who}, {"type": "Team", "name": "Payments"}],
        "relations": [{"from_entity": f"person:{who.lower()}", "type": "ON_CALL_FOR", "to_entity": "team:payments"}],
    }


@concurrent_only
def test_concurrent_replace_source_leaves_one_version_current():
    g = fresh_graph("replace-race")

    async def write(who: str, resolver) -> None:
        await g.insert.text(
            f"{who} is on call.", source_id="oncall.md", replace_source=True, facts=_on_call(who), resolver=resolver
        )

    async def race() -> None:
        await write("Zed", None)
        a, b = _meeting()
        await asyncio.gather(write("Ann", a), write("Bob", b))

    run(race())
    current = sorted(r.from_entity for r in run(g.relations.list(to_entity="team:payments")).items)
    assert len(current) == 1, f"both replacements stayed current: {current}"
    run(write("Cat", None))
    current = [r.from_entity for r in run(g.relations.list(to_entity="team:payments")).items]
    assert current == ["person:cat"], f"a stale fact stayed current: {current}"


@concurrent_only
@pytest.mark.skipif(CYPHER, reason="Memgraph isolates snapshots, so a lock on a row no writer stored does not block")
def test_concurrent_alias_and_name_resolve_into_one_entity():
    g = fresh_graph("resolve-race")
    a, b = _meeting()

    async def race() -> None:
        await asyncio.gather(
            g.insert.facts(
                {"entities": [{"type": "Company", "name": "Northwind Holdings", "aliases": ["NWH"]}]}, resolver=a
            ),
            g.insert.facts(
                {"entities": [{"type": "Company", "name": "NWH", "properties": {"hq": "Oslo"}}]}, resolver=b
            ),
        )

    run(race())
    names = sorted(e.name for e in run(g.entities.list()).items)
    assert len(names) == 1, f"one company resolved into {names}"


@pytest.mark.skipif(not FALKORDB, reason="the FalkorDB write lease is shared by every store object on a graph")
def test_a_write_on_another_store_object_waits_for_the_running_one():
    first = fresh_graph("store-wait")
    second = new_graph(namespace=first.namespace)

    async def race() -> bool:
        held, release = asyncio.Event(), asyncio.Event()

        async def hold() -> None:
            async with first.store.transaction():
                held.set()
                await release.wait()

        holder = asyncio.create_task(hold())
        await held.wait()
        writer = asyncio.create_task(second.insert.facts(_on_call("Ann")))
        await asyncio.sleep(0.3)
        waited = not writer.done()
        release.set()
        await asyncio.gather(holder, writer)
        return waited

    assert run(race()), "a write on a second store object ran while the first held the graph"


ONE_EMPLOYEE = {
    "entities": [{"name": "Person"}, {"name": "Company"}],
    "relations": [{"type": "WORKS_AT", "to": {"types": ["Company"], "max_count": 1}}],
}


def _joins(who: str, alias: str) -> dict:
    return {
        "entities": [
            {"type": "Person", "name": who},
            {"type": "Company", "name": "Acme", "aliases": [alias]},
        ],
        "relations": [{"from_entity": f"person:{who.lower()}", "type": "WORKS_AT", "to_entity": "company:acme"}],
    }


@pytest.mark.skipif(not AUTO_COMMIT or ONE_PROCESS, reason="only a server auto-commit store has store objects to race")
def test_writers_on_two_store_objects_keep_max_count_and_merge_aliases():
    first = fresh_graph("two-stores", schema=ONE_EMPLOYEE, contradiction="supersede")
    second = new_graph(namespace=first.namespace, schema=ONE_EMPLOYEE, contradiction="supersede")
    run(first.insert.facts({"entities": [{"type": "Company", "name": "Acme"}]}))

    async def race() -> None:
        a, b = _meeting()
        await asyncio.gather(
            first.insert.facts(_joins("Ann", "Acme Inc"), resolver=a),
            second.insert.facts(_joins("Bob", "Acme Corp"), resolver=b),
        )

    run(race())
    current = [r.from_entity for r in run(first.relations.list(to_entity="company:acme")).items]
    aliases = sorted(run(first.entities.get("company:acme")).aliases)
    run(second.close())
    assert len(current) == 1, f"max_count 1 left {current} current"
    assert aliases == ["Acme Corp", "Acme Inc"], f"a concurrent alias merge was lost: {aliases}"


@pytest.mark.skipif(TEST_STORE != "neo4j", reason="only Neo4j creates the evidence range index")
def test_concurrent_initialize_creates_the_evidence_index():
    stores = [make_store() for _ in range(8)]

    async def race() -> list[str]:
        for _ in range(5):
            await stores[0].run_cypher("DROP INDEX selfgraph_evidence_ns_target_id IF EXISTS")
            await asyncio.gather(*(s.initialize() for s in stores))
        return [row["name"] for row in (await stores[0].run_cypher("SHOW INDEXES YIELD name")).rows]

    assert "selfgraph_evidence_ns_target_id" in run(race())


@pytest.mark.skipif(
    TEST_STORE not in ("neo4j", "cypher", "memgraph"), reason="only Neo4j and Memgraph backfill edge keys"
)
def test_concurrent_initialize_backfills_edge_keys():
    g = fresh_graph("edgekeys")
    things = [{"type": "Thing", "name": f"t{i}"} for i in range(31)]
    nexts = [{"from_entity": f"thing:t{i}", "type": "NEXT", "to_entity": f"thing:t{i + 1}"} for i in range(30)]
    run(g.insert.facts({"entities": things, "relations": nexts}))
    stores = [make_store() for _ in range(8)]
    forget = "MATCH (k:EdgeKey) WHERE k.ns = $ns OR (k.id = 'backfilled' AND k.ns = '') DELETE k"

    async def race() -> int:
        for _ in range(5):
            await stores[0].run_cypher(forget, {"ns": g.namespace})
            await asyncio.gather(*(s.initialize() for s in stores))
        return (
            await stores[0].run_cypher("MATCH (k:EdgeKey {ns: $ns}) RETURN count(k) AS n", {"ns": g.namespace})
        ).rows[0]["n"]

    assert run(race()) == 30
