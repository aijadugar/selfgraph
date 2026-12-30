import asyncio
import re
from datetime import datetime, timezone
from pathlib import Path

import pytest
from helpers import OPEN_STORES, make_store

from selfgraph import SelfGraph, SQLiteStore, _serde
from selfgraph.testing import FakeLLM, reset_clock, scrub_times, store_contract

TS_TESTING = Path(__file__).resolve().parents[1] / "typescript" / "src" / "testing.ts"


def contract_store():
    """Open the selected test store and leave closing it to the contract.

    @return (Any): the store.
    """
    store = make_store()
    OPEN_STORES.remove(store)
    return store


CASES = store_contract(contract_store)


@pytest.mark.parametrize("name", list(CASES))
def test_the_selected_store_meets_the_store_contract(name):
    CASES[name]()


def test_both_sdks_run_the_same_contract_cases():
    names = re.findall(r'^  "?(\w+)"?: async \(', TS_TESTING.read_text(encoding="utf-8"), re.M)
    assert names == list(CASES)


def test_a_store_that_breaks_the_contract_fails_it():
    from selfgraph.stores.sqlite import SQLiteStore

    class Forgetful(SQLiteStore):
        async def delete_nodes(self, ns, label, ids):
            return None

    broken = store_contract(lambda: Forgetful(":memory:"))
    with pytest.raises(AssertionError):
        broken["deletes_remove_only_the_named_nodes"]()


def test_a_store_that_stays_open_after_close_fails_the_contract():
    from selfgraph.stores.sqlite import SQLiteStore

    class StaysOpen(SQLiteStore):
        async def close(self):
            return None

    with pytest.raises(AssertionError, match="store_closed"):
        store_contract(lambda: StaysOpen(":memory:"))["a_closed_store_refuses_calls"]()


def test_a_store_without_close_passes_the_closed_store_case():
    class NoClose:
        async def initialize(self):
            return None

    store_contract(NoClose)["a_closed_store_refuses_calls"]()


async def _ann(**options):
    """Create Ann on a fresh in-memory graph.

    @return (Entity): the entity.
    """
    async with SelfGraph(SQLiteStore(":memory:"), **options) as graph:
        return await graph.entities.create(type="Person", name="Ann")


def test_fake_llm_feeds_prepared_replies_to_extraction():
    llm = FakeLLM({"entities": [{"type": "Person", "name": "Ann"}]})

    async def scenario():
        async with SelfGraph(SQLiteStore(":memory:"), llm=llm) as graph:
            return await graph.insert.text("Ann is here.")

    assert [e.id for e in asyncio.run(scenario()).entities] == ["person:ann"]
    assert len(llm.calls) == 4 and all("Ann is here." in call["user"] for call in llm.calls)


def test_scrub_times_replaces_only_wall_clock_fields_that_have_a_value():
    [ann] = scrub_times([asyncio.run(_ann())])
    assert ann["created_at"] == ann["updated_at"] == "<time>"
    assert ann["relevance_at"] is None and ann["name"] == "Ann"
    stored = {"properties": {"at": "home", "log": [{"until": "May"}]}, "metadata": {"now": 1}, "at": "2026"}
    assert scrub_times(stored) == {**stored, "at": "<time>"}

    async def exported():
        async with SelfGraph(SQLiteStore(":memory:")) as graph:
            return await graph.export_facts()

    assert scrub_times(asyncio.run(exported()))["exported_at"] == "<time>"


def test_reset_clock_gives_a_frozen_clock_the_same_times(monkeypatch):
    frozen = datetime(2026, 1, 1, tzinfo=timezone.utc)

    class Frozen(datetime):
        @classmethod
        def now(cls, tz=None):
            return frozen

    monkeypatch.setattr(_serde, "datetime", Frozen)
    reset_clock()
    first, second = asyncio.run(_ann()).created_at, asyncio.run(_ann()).created_at
    reset_clock()
    assert second > first == asyncio.run(_ann()).created_at
