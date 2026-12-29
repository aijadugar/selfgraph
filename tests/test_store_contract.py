import re
from pathlib import Path

import pytest
from helpers import OPEN_STORES, make_store

from selfgraph.testing import store_contract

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
