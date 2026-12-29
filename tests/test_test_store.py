from __future__ import annotations

import pytest
from helpers import TEST_STORES, selected_store


def test_unknown_test_store_name_fails_instead_of_falling_back_to_neo4j():
    with pytest.raises(ValueError, match="unknown test store 'sqllite'; use one of: neo4j, cypher"):
        selected_store({"SELFGRAPH_TEST_STORE": "sqllite"})
    with pytest.raises(ValueError, match="unknown test store 'sqllite'"):
        selected_store({"SELFGRAPH_TEST_STORES": "sqllite,kuzu"})


def test_known_test_store_names_are_selected():
    assert [selected_store({"SELFGRAPH_TEST_STORE": f" {name.upper()} "}) for name in TEST_STORES] == list(TEST_STORES)
    assert selected_store({"SELFGRAPH_TEST_STORES": "sqlite,kuzu"}) == "sqlite"
    assert selected_store({}) == "sqlite"
