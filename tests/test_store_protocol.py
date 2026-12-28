import inspect
import re
from contextlib import asynccontextmanager
from pathlib import Path

import pytest

from selfgraph import CypherResult, GraphStore, SelfGraph, ValidationError
from selfgraph.protocols import STORE_METHODS, GraphPrimitives
from selfgraph.stores._local import LocalHydraDBStore
from selfgraph.stores.cypher import CypherStore, Neo4jStore
from selfgraph.stores.falkordb import FalkorDBStore
from selfgraph.stores.hydradb import HydraDBStore
from selfgraph.stores.kuzu import KuzuStore
from selfgraph.stores.pg_hydradb import PgHydraDBStore
from selfgraph.stores.sqlite import SQLiteStore

TS_PROTOCOLS = Path(__file__).resolve().parents[1] / "typescript" / "src" / "protocols.ts"


class CypherOnly:
    async def run_cypher(self, query, params=None, *, timeout=None, max_rows=None):
        return CypherResult()

    async def initialize(self):
        return None

    @asynccontextmanager
    async def transaction(self):
        yield self


def test_a_store_with_only_cypher_is_refused_at_construction_naming_the_first_missing_method():
    assert not isinstance(CypherOnly(), GraphStore)
    with pytest.raises(ValidationError) as caught:
        SelfGraph(CypherOnly())
    assert str(caught.value) == "store must have a get_node method, got CypherOnly"
    assert (caught.value.code, caught.value.field) == ("invalid_argument", "store")


@pytest.mark.parametrize(
    "store",
    [CypherStore, Neo4jStore, FalkorDBStore, HydraDBStore, LocalHydraDBStore, KuzuStore, SQLiteStore, PgHydraDBStore],
)
def test_every_built_in_store_has_every_required_primitive(store):
    assert [name for name in STORE_METHODS if not callable(getattr(store, name, None))] == []


def test_the_required_primitives_match_the_typescript_graph_store():
    source = TS_PROTOCOLS.read_text(encoding="utf-8")
    required = []
    for interface in ("GraphPrimitives", "GraphStore"):
        body = source.split(f"export interface {interface} ", 1)[1].split("\n}\n", 1)[0]
        required += re.findall(r"^  (\w+)(?:<\w+>)?\(", body, re.M)
    assert [re.sub(r"(?<=[a-z])([A-Z])", r"_\1", name).lower() for name in required] == list(STORE_METHODS)


def test_match_and_child_reads_take_the_same_options_as_the_typescript_graph_store():
    source = TS_PROTOCOLS.read_text(encoding="utf-8")
    for method, options in (("match_nodes", "MatchNodesOptions"), ("match_edges", "MatchEdgesOptions")):
        body = source.split(f"export interface {options} ", 1)[1].split("\n}\n", 1)[0]
        keyword = [
            p.name
            for p in inspect.signature(getattr(GraphPrimitives, method)).parameters.values()
            if p.kind == p.KEYWORD_ONLY
        ]
        assert keyword == re.findall(r"^  (\w+)\??:", body, re.M)
    assert list(inspect.signature(GraphPrimitives.child_nodes).parameters)[1:] == [
        "ns",
        "parent_label",
        "parent_id",
        "edge_type",
        "child_label",
    ]
