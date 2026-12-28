from collections.abc import Mapping
from contextlib import AbstractAsyncContextManager
from typing import NamedTuple, Protocol, TypeVar, runtime_checkable

from .models import CypherResult, Extraction, JsonValue, ParsedDocument

__all__ = [
    "LLMClient",
    "Extractor",
    "Embedder",
    "Reranker",
    "GraphStore",
    "GraphPrimitives",
    "StorePlan",
    "Provider",
    "EmbeddingVectors",
    "RerankScores",
]

EmbeddingVectors = list[list[float]]
RerankScores = list[float]

T = TypeVar("T")


class StorePlan(NamedTuple):
    relation: bool
    where: list[tuple[str, str, str, str | list[str]]]
    select: list[tuple[str, str]]
    order_by: list[tuple[str, str, bool]]
    limit: int


@runtime_checkable
class LLMClient(Protocol):
    async def generate(self, *, system: str, user: str, output: type[T]) -> T:
        """Return structured output for one prompt.

        Extraction calls this once per pass for each chunk (entities, relations, preferences, decisions),
        each with a different output model, so the reply must match the model it is given; a mismatch raises
        ExtractionError naming the pass.

        See also the public EntitiesOut, RelationsOut, PreferencesOut, and DecisionsOut extraction models,
        SameEntity for entity resolution, and Verdict for contradiction judging.

        @param system (str): the system prompt.
        @param user (str): the user prompt.
        @param output (type[T]): the pydantic model the reply must validate against, such as one with a
            "relations" list.
        @return (T): an instance of output, or a mapping that validates against it.
        """
        ...


@runtime_checkable
class Extractor(Protocol):
    async def extract(self, document: ParsedDocument) -> Extraction: ...


@runtime_checkable
class Embedder(Protocol):
    async def embed(self, texts: list[str]) -> EmbeddingVectors:
        """Return one vector per text, in order, all of one length.

        @param texts (list[str]): the texts to embed.
        @return (list[list[float]]): the vectors.
        """
        ...


@runtime_checkable
class Reranker(Protocol):
    async def score(self, query: str, texts: list[str]) -> RerankScores:
        """Return one relevance score per context record text, in order, higher first.

        @param query (str): the retrieve query.
        @param texts (list[str]): the context records' texts.
        @return (list[float]): the scores.
        """
        ...


@runtime_checkable
class Provider(LLMClient, Embedder, Protocol):
    async def rerank(self, query: str, texts: list[str]) -> RerankScores:
        """Return one finite score per text in input order, with higher scores ranked first.

        @param query (str): the query.
        @param texts (list[str]): the candidate texts.
        @return (RerankScores): the scores.
        """
        ...


@runtime_checkable
class GraphPrimitives(Protocol):
    async def run_cypher(
        self,
        query: str,
        params: Mapping[str, JsonValue] | None = None,
        *,
        timeout: float | None = None,
        max_rows: int | None = None,
    ) -> CypherResult:
        """Run a single Cypher statement and return its rows, stopping it at the timeout or row cap the store supports.

        @param query (str): the Cypher statement to run.
        @param params (Mapping[str, JsonValue] | None): query parameters.
        @param timeout (float | None): seconds the statement may run, or None for no limit.
        @param max_rows (int | None): most rows it may return, or None for no cap.
        @return (CypherResult): the resulting rows.
        """
        ...

    async def get_node(self, ns: str, label: str, id: str, /) -> dict | None:
        """Read one node's properties by id, or None when it is absent."""
        ...

    async def node_exists(self, ns: str, label: str, id: str, /) -> bool:
        """Report whether a node exists."""
        ...

    async def lock_node(self, ns: str, label: str, id: str, /) -> None:
        """Take a write lock on a node so read-modify-write updates serialize; a no-op on auto-commit stores."""
        ...

    async def upsert_node(
        self, ns: str, label: str, id: str, props: dict, /, *, extra_label: str | None = None
    ) -> None:
        """Merge one node by id and set its properties, optionally adding a second label."""
        ...

    async def upsert_nodes(
        self, ns: str, label: str, rows: list[tuple[str, dict]], /, *, extra_label: str | None = None
    ) -> None:
        """Merge many nodes of one label from (id, properties) rows, optionally adding a second label to each."""
        ...

    async def remove_node_label(self, ns: str, label: str, id: str, drop_label: str, /) -> None:
        """Remove a second label from a node."""
        ...

    async def match_nodes(
        self,
        ns: str,
        label: str,
        /,
        *,
        equals: dict | None = None,
        any_of: dict | None = None,
        skip: int = 0,
        limit: int = 1000,
        id_gt: str | None = None,
    ) -> list[dict]:
        """Read one page of a label's nodes matching exact values or any of some values per property."""
        ...

    async def count_nodes_in_ns(self, ns: str, label: str, /) -> int:
        """Count nodes of one label in a namespace."""
        ...

    async def count_edge_versions_in_ns(self, ns: str, /) -> dict[tuple[str, str, bool], int]:
        """Count edges in a namespace by endpoint labels and current status."""
        ...

    async def count_nodes_by_ns(self, label: str, /) -> dict[str, int]:
        """Count the nodes of a label in each namespace that holds any."""
        ...

    async def delete_node(self, ns: str, label: str, id: str, /) -> None:
        """Detach-delete one node by id."""
        ...

    async def delete_nodes(self, ns: str, label: str, ids: list[str], /) -> None:
        """Detach-delete many nodes of a label by id, skipping unknown ids."""
        ...

    async def delete_nodes_by(self, ns: str, label: str, /, *, equals: dict) -> int:
        """Detach-delete the nodes of a label matching exact property values and return how many went."""
        ...

    async def create_edge(
        self, ns: str, type: str, from_label: str, from_id: str, to_label: str, to_id: str, props: dict, /
    ) -> bool:
        """Create or update one directed typed edge and return whether both endpoints existed."""
        ...

    async def create_edges(
        self, ns: str, from_label: str, to_label: str, rows: list[tuple[str, str, str, dict]], /
    ) -> None:
        """Create or update many edges from (type, from id, to id, properties) rows, skipping a missing endpoint."""
        ...

    async def get_current_edge(self, ns: str, id: str, /) -> dict | None:
        """Read the current version of an edge by id, or None."""
        ...

    async def list_edge_versions(self, ns: str, id: str, /) -> list[dict]:
        """Read every version of an edge by id."""
        ...

    async def update_current_edge(self, ns: str, id: str, props: dict, /) -> None:
        """Set properties on the current version of an edge."""
        ...

    async def delete_edges(self, ns: str, id: str, revisions: list[int] | None = None, /) -> int:
        """Delete every version of an edge by id, or only the given revisions, and return how many went."""
        ...

    async def match_edges(
        self,
        ns: str,
        /,
        *,
        from_label: str,
        to_label: str | None = None,
        type: str | None = None,
        from_id: str | None = None,
        to_id: str | None = None,
        from_in: list[str] | None = None,
        to_in: list[str] | None = None,
        current_only: bool = False,
        equals: dict | None = None,
        skip: int = 0,
        limit: int = 1000,
        id_gt: str | None = None,
    ) -> list[dict]:
        """Read one page of edges between labels, as dicts with props, from_id, to_id, and type."""
        ...

    async def count_edges_by_ns(
        self, from_label: str, to_label: str, /, *, current_only: bool = False
    ) -> dict[str, int]:
        """Count the edges between two labels in each namespace that holds any."""
        ...

    async def child_nodes(
        self,
        ns: str,
        parent_label: str,
        parent_id: str,
        edge_type: str,
        child_label: str,
        /,
    ) -> list[dict]:
        """Read the nodes one parent points to along one edge type."""
        ...

    async def delete_edges_touching_by_type(self, ns: str, label: str, id: str, type: str, /) -> None:
        """Delete every edge of one type into or out of a node."""
        ...


@runtime_checkable
class GraphStore(GraphPrimitives, Protocol):
    async def initialize(self) -> None:
        """Create the ID constraints and any indexes the store needs."""
        ...

    def transaction(self) -> AbstractAsyncContextManager[GraphPrimitives]:
        """Group writes so an insert or relation update is all-or-nothing.

        @return (AbstractAsyncContextManager[GraphPrimitives]): a context manager
            whose primitives join the transaction; it commits on clean exit
            and rolls back if the block raises.
        """
        ...


STORE_METHODS = tuple(name for cls in (GraphPrimitives, GraphStore) for name in vars(cls) if not name.startswith("_"))
