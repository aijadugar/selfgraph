import asyncio
import inspect
import uuid
from collections.abc import Awaitable, Callable, Mapping
from functools import partial
from typing import Any, TypeVar

from pydantic import BaseModel, JsonValue

from ._serde import reset_clock
from .errors import StoreError
from .protocols import GraphStore

__all__ = ["WALL_CLOCK_FIELDS", "FakeLLM", "StoreFactory", "reset_clock", "scrub_times", "store_contract"]

T = TypeVar("T", bound=BaseModel)

WALL_CLOCK_FIELDS = frozenset(
    {
        "at",
        "certified_at",
        "created_at",
        "deleted_at",
        "exported_at",
        "invalidated_at",
        "invalidated_known_at",
        "now",
        "relevance_at",
        "retired_at",
        "reverted_at",
        "until",
        "updated_at",
    }
)

StoreFactory = Callable[[], GraphStore | Awaitable[GraphStore]]


def _node(id: str, **props) -> dict:
    """Build node properties keyed by their id.

    @param id (str): the node id.
    @return (dict): the properties.
    """
    return {"id": id, **props}


def _edge(id: str, revision: int = 1, **props) -> dict:
    """Build the properties of one current edge version.

    @param id (str): the edge id.
    @param revision (int): the version number.
    @return (dict): the properties.
    """
    return {"id": id, "revision": revision, "is_current": True, **props}


def _own(props: dict | None) -> dict | None:
    """Drop the namespace key a store may keep on a node or edge.

    @param props (dict | None): the stored properties.
    @return (dict | None): the properties without ns.
    """
    return None if props is None else {k: v for k, v in props.items() if k != "ns"}


async def _ids(rows) -> list[str]:
    """Read the sorted ids of node rows.

    @param rows (Awaitable[list[dict]]): the pending read.
    @return (list[str]): the ids.
    """
    return sorted(row["id"] for row in await rows)


async def _edges(store, ns: str, **filters) -> list[tuple[str, int, str, str, str]]:
    """Read edges as sorted (id, revision, type, from id, to id) tuples.

    @param store (GraphStore): the store under test.
    @param ns (str): the namespace.
    @return (list[tuple]): the edges.
    """
    rows = await store.match_edges(ns, from_label="Item", **filters)
    return sorted((e["props"]["id"], e["props"]["revision"], e["type"], e["from_id"], e["to_id"]) for e in rows)


async def _triangle(store, ns: str) -> None:
    """Write nodes a, b and c with edges a-KNOWS->b, a-LIKES->c and b-KNOWS->c.

    @param store (GraphStore): the store under test.
    @param ns (str): the namespace.
    """
    await store.upsert_nodes(ns, "Item", [(i, _node(i)) for i in "abc"])
    rows = [("KNOWS", "a", "b", _edge("ab", w=1)), ("LIKES", "a", "c", _edge("ac", w=2))]
    await store.create_edges(ns, "Item", "Item", [*rows, ("KNOWS", "b", "c", _edge("bc", w=1))])


async def nodes_round_trip(store, ns: str) -> None:
    """A node reads back by namespace, label and id, and a second upsert updates it."""
    assert await store.get_node(ns, "Item", "a") is None
    assert not await store.node_exists(ns, "Item", "a")
    await store.upsert_node(ns, "Item", "a", _node("a", name="A", n=1))
    await store.upsert_node(ns, "Item", "a", _node("a", name="A", n=2))
    assert _own(await store.get_node(ns, "Item", "a")) == _node("a", name="A", n=2)
    assert await store.node_exists(ns, "Item", "a")
    assert await store.get_node(ns, "Other", "a") is None


async def namespaces_are_isolated(store, ns: str) -> None:
    """The same id in two namespaces is two nodes, counted per namespace."""
    other = f"{ns}_other"
    await store.upsert_node(ns, "Item", "a", _node("a", name="mine"))
    await store.upsert_node(other, "Item", "a", _node("a", name="theirs"))
    assert (await store.get_node(ns, "Item", "a"))["name"] == "mine"
    counts = await store.count_nodes_by_ns("Item")
    assert (counts.get(ns), counts.get(other)) == (1, 1)


async def match_nodes_filters_and_pages(store, ns: str) -> None:
    """match_nodes filters on equals and any_of and pages by skip, limit and id_gt in id order."""
    await store.upsert_nodes(ns, "Item", [(f"n{i}", _node(f"n{i}", kind="ab"[i % 2])) for i in range(5)])
    assert await _ids(store.match_nodes(ns, "Item", equals={"kind": "a"})) == ["n0", "n2", "n4"]
    assert await _ids(store.match_nodes(ns, "Item", any_of={"kind": ["b"]})) == ["n1", "n3"]
    assert [row["id"] for row in await store.match_nodes(ns, "Item", skip=1, limit=2)] == ["n1", "n2"]
    assert await _ids(store.match_nodes(ns, "Item", id_gt="n2")) == ["n3", "n4"]


async def deletes_remove_only_the_named_nodes(store, ns: str) -> None:
    """delete_node, delete_nodes and delete_nodes_by remove only what they name."""
    await store.upsert_nodes(ns, "Item", [(f"n{i}", _node(f"n{i}", kind="ab"[i % 2])) for i in range(5)])
    await store.delete_node(ns, "Item", "n0")
    await store.delete_nodes(ns, "Item", ["n1", "missing"])
    assert await store.delete_nodes_by(ns, "Item", equals={"kind": "b"}) == 1
    assert await _ids(store.match_nodes(ns, "Item")) == ["n2", "n4"]


async def extra_labels_keep_the_node(store, ns: str) -> None:
    """Removing an extra label keeps the node under its own label."""
    await store.upsert_node(ns, "Item", "a", _node("a"), extra_label="Person")
    await store.remove_node_label(ns, "Item", "a", "Person")
    assert _own(await store.get_node(ns, "Item", "a")) == _node("a")


async def edges_need_both_endpoints(store, ns: str) -> None:
    """create_edge and create_edges skip an edge whose endpoint is missing."""
    await store.upsert_nodes(ns, "Item", [("a", _node("a")), ("b", _node("b"))])
    assert not await store.create_edge(ns, "KNOWS", "Item", "a", "Item", "zz", _edge("az"))
    assert await store.create_edge(ns, "KNOWS", "Item", "a", "Item", "b", _edge("ab", w=1))
    rows = await store.match_edges(ns, from_label="Item")
    found = [(_own(e["props"]), e["from_id"], e["to_id"], e["type"]) for e in rows]
    assert found == [(_edge("ab", w=1), "a", "b", "KNOWS")]
    await store.create_edges(ns, "Item", "Item", [("KNOWS", "b", "a", _edge("ba")), ("KNOWS", "b", "zz", _edge("bz"))])
    assert await _edges(store, ns) == [("ab", 1, "KNOWS", "a", "b"), ("ba", 1, "KNOWS", "b", "a")]


async def match_edges_filters(store, ns: str) -> None:
    """match_edges filters on type, endpoints, endpoint lists, properties and id_gt."""
    await _triangle(store, ns)
    assert [e[0] for e in await _edges(store, ns, type="KNOWS")] == ["ab", "bc"]
    assert [e[0] for e in await _edges(store, ns, from_id="a")] == ["ab", "ac"]
    assert [e[0] for e in await _edges(store, ns, to_id="c")] == ["ac", "bc"]
    assert [e[0] for e in await _edges(store, ns, from_in=["b", "c"])] == ["bc"]
    assert [e[0] for e in await _edges(store, ns, to_in=["b"])] == ["ab"]
    assert [e[0] for e in await _edges(store, ns, equals={"w": 2})] == ["ac"]
    assert [e[0] for e in await _edges(store, ns, to_label="Item", id_gt="ab")] == ["ac", "bc"]


async def edge_versions(store, ns: str) -> None:
    """Edge versions keep one current version, count, and delete by revision."""
    await store.upsert_nodes(ns, "Item", [("a", _node("a")), ("b", _node("b"))])
    await store.create_edge(ns, "KNOWS", "Item", "a", "Item", "b", _edge("ab", w=1))
    await store.update_current_edge(ns, "ab", {"is_current": False})
    await store.create_edge(ns, "KNOWS", "Item", "a", "Item", "b", _edge("ab", 2, w=2))
    assert _own((await store.get_current_edge(ns, "ab"))["props"]) == _edge("ab", 2, w=2)
    assert [e["props"]["revision"] for e in await store.list_edge_versions(ns, "ab")] == [1, 2]
    assert [e[1] for e in await _edges(store, ns, current_only=True)] == [2]
    assert (await store.count_edges_by_ns("Item", "Item")).get(ns) == 2
    assert (await store.count_edges_by_ns("Item", "Item", current_only=True)).get(ns) == 1
    assert await store.delete_edges(ns, "ab", [1]) == 1
    assert [e["props"]["revision"] for e in await store.list_edge_versions(ns, "ab")] == [2]
    assert await store.delete_edges(ns, "ab") == 1
    assert await store.get_current_edge(ns, "ab") is None


async def children_and_touching_edges(store, ns: str) -> None:
    """child_nodes follows one edge type and delete_edges_touching_by_type drops only edges."""
    await _triangle(store, ns)
    assert await _ids(store.child_nodes(ns, "Item", "a", "KNOWS", "Item")) == ["b"]
    await store.delete_edges_touching_by_type(ns, "Item", "b", "KNOWS")
    assert [e[0] for e in await _edges(store, ns)] == ["ac"]
    assert await _ids(store.match_nodes(ns, "Item")) == ["a", "b", "c"]


async def deleting_a_node_drops_its_edges(store, ns: str) -> None:
    """Deleting a node detaches it from its edges."""
    await _triangle(store, ns)
    await store.delete_node(ns, "Item", "b")
    assert [e[0] for e in await _edges(store, ns)] == ["ac"]


async def transactions_commit_on_exit(store, ns: str) -> None:
    """Writes inside a transaction are visible once it exits cleanly."""
    async with store.transaction() as tx:
        await tx.upsert_node(ns, "Item", "a", _node("a"))
        await tx.lock_node(ns, "Item", "a")
    assert _own(await store.get_node(ns, "Item", "a")) == _node("a")


async def a_closed_store_refuses_calls(store, ns: str) -> None:
    """After close(), a read and a write raise StoreError with code store_closed; a store without close() passes."""
    if not hasattr(store, "close"):
        return
    await store.close()
    for call in (lambda: store.get_node(ns, "Item", "a"), lambda: store.upsert_node(ns, "Item", "a", _node("a"))):
        try:
            await call()
        except StoreError as exc:
            assert exc.code == "store_closed", exc.code
        else:
            raise AssertionError("a closed store must raise StoreError with code store_closed")


_CASES = (
    nodes_round_trip,
    namespaces_are_isolated,
    match_nodes_filters_and_pages,
    deletes_remove_only_the_named_nodes,
    extra_labels_keep_the_node,
    edges_need_both_endpoints,
    match_edges_filters,
    edge_versions,
    children_and_touching_edges,
    deleting_a_node_drops_its_edges,
    transactions_commit_on_exit,
    a_closed_store_refuses_calls,
)


async def _check(factory: StoreFactory, case: Callable) -> None:
    """Open a store from the factory, run one case in a fresh namespace, and close the store.

    @param factory (StoreFactory): makes the store under test.
    @param case (Callable): the contract case.
    """
    store = factory()
    if inspect.isawaitable(store):
        store = await store
    try:
        await store.initialize()
        await case(store, f"contract_{uuid.uuid4().hex[:12]}")
    finally:
        if close := getattr(store, "close", None):
            await close()


def _run(factory: StoreFactory, case: Callable) -> None:
    """Run one contract case to completion on its own event loop.

    @param factory (StoreFactory): makes the store under test.
    @param case (Callable): the contract case.
    """
    asyncio.run(_check(factory, case))


def store_contract(factory: StoreFactory) -> dict[str, Callable[[], None]]:
    """Bind the GraphStore contract cases to a store factory, for a test runner to call one by one.

    Every built-in store passes these cases. Parametrize a test over the names and call each case:
    a failed assertion raises AssertionError.

    Args:
        factory: makes a fresh store, or a coroutine that returns one; each case opens and closes its own.

    Returns:
        The cases by name, each a function that runs one case to completion.
    """
    return {case.__name__: partial(_run, factory, case) for case in _CASES}


_USER_FIELDS = frozenset({"properties", "metadata", "external_ids"})


class FakeLLM:
    """An LLMClient for tests that returns prepared replies instead of calling a model.

    Each output model SelfGraph asks for has one field, such as `entities` for the entities pass or `same`
    for entity resolution. The reply fills that field from `replies`, or with an empty list when it has none.

    Args:
        replies: the value of each output field, such as {"entities": [{"type": "Person", "name": "Ann"}]}.
    """

    def __init__(self, replies: Mapping[str, Any] | None = None) -> None:
        self.replies = dict(replies or {})
        self.calls: list[dict[str, str]] = []

    async def generate(self, *, system: str, user: str, output: type[T]) -> T:
        """Record the prompt and return the prepared reply for the output's fields.

        @param system (str): the system prompt.
        @param user (str): the user prompt.
        @param output (type[T]): the model the reply must validate against.
        @return (T): the reply.
        """
        self.calls.append({"system": system, "user": user})
        return output.model_validate({name: self.replies.get(name, []) for name in output.model_fields})


def scrub_times(value: Any) -> JsonValue:
    """Turn a result into JSON with every wall-clock field that has a value replaced by "<time>", for snapshot tests.

    Args:
        value: a result model, or lists and mappings of them.

    Returns:
        The JSON form of the value, with each key in WALL_CLOCK_FIELDS that is not null set to "<time>". What you
        stored in properties, metadata, and external_ids stays as it is.
    """
    if isinstance(value, BaseModel):
        value = value.model_dump(mode="json")
    if isinstance(value, Mapping):
        return {
            k: "<time>" if k in WALL_CLOCK_FIELDS and v is not None else v if k in _USER_FIELDS else scrub_times(v)
            for k, v in value.items()
        }
    if isinstance(value, (list, tuple)):
        return [scrub_times(v) for v in value]
    return value
