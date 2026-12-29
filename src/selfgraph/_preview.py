"""A graph runner that keeps the edges written to it in memory, so a write can be planned without storing anything."""

from __future__ import annotations

from typing import Any

from ._serde import L_ENTITY, L_PROFILE, PREFERENCE_EDGE_TYPES
from .protocols import GraphPrimitives

_READS = frozenset({"get_node", "node_exists", "match_nodes", "child_nodes"})


class EdgePreview:
    """Reads through to a runner. The relation and preference edges written to it show in later reads, and every node
    write is dropped."""

    def __init__(self, runner: GraphPrimitives) -> None:
        """Start with nothing written.

        @param runner (GraphPrimitives): the runner to read from.
        """
        self._runner = runner
        self._held: dict[str, list[dict[str, Any]]] = {}
        self._hidden = 0

    def __getattr__(self, name: str) -> Any:
        """Pass a node read on; anything else is missing, so callers take the path that uses the methods here.

        @param name (str): the attribute.
        @return (Any): the runner's method.
        """
        if name in _READS:
            return getattr(self._runner, name)
        raise AttributeError(name)

    async def _drop(self, *args: object, **kwargs: object) -> None:
        """Take a lock or a node write and do nothing."""

    lock_node = upsert_node = upsert_nodes = delete_node = delete_nodes = delete_nodes_by = _drop

    async def _versions(self, ns: str, id: str) -> list[dict[str, Any]]:
        """Get the versions of an edge to change, read from the runner the first time.

        @param ns (str): namespace.
        @param id (str): edge id.
        @return (list[dict[str, Any]]): the versions held here.
        """
        if id not in self._held:
            self._held[id] = await self._runner.list_edge_versions(ns, id)
            self._hidden += len(self._held[id])
        return self._held[id]

    async def list_edge_versions(self, ns: str, id: str) -> list[dict[str, Any]]:
        """Read every version of an edge, in revision order. @return (list[dict[str, Any]]): the versions."""
        return list(self._held[id]) if id in self._held else await self._runner.list_edge_versions(ns, id)

    async def get_current_edge(self, ns: str, id: str) -> dict[str, Any] | None:
        """Read the current version of an edge. @return (dict[str, Any] | None): the edge, or None."""
        if id not in self._held:
            return await self._runner.get_current_edge(ns, id)
        return next((e for e in self._held[id] if e["props"].get("is_current")), None)

    async def match_edges(
        self, ns: str, *, skip: int = 0, limit: int = 1000, id_gt: str | None = None, **filters: Any
    ) -> list[dict[str, Any]]:
        """Read one page of edges by id and revision, with the versions held here in place of the stored ones.

        @param ns (str): namespace.
        @param skip (int): rows to skip.
        @param limit (int): most rows to return.
        @param id_gt (str | None): the edge id to resume after.
        @param filters (Any): the other match_edges filters.
        @return (list[dict[str, Any]]): the edges.
        """
        if not self._held or filters["from_label"] not in (L_ENTITY, L_PROFILE):
            return await self._runner.match_edges(ns, skip=skip, limit=limit, id_gt=id_gt, **filters)
        need = skip + limit + self._hidden
        rows = await self._runner.match_edges(ns, limit=need, id_gt=id_gt, **filters)
        found = [e for e in rows if e["props"]["id"] not in self._held]
        found += [e for versions in self._held.values() for e in versions if _matches(e, filters)]
        found = [e for e in found if id_gt is None or e["props"]["id"] > id_gt]
        found.sort(key=lambda e: (e["props"]["id"], e["props"].get("revision", 1)))
        return found[skip : skip + limit]

    async def create_edge(
        self, ns: str, type: str, from_label: str, from_id: str, to_label: str, to_id: str, props: dict[str, Any]
    ) -> bool:
        """Hold one relation or preference edge, and drop any other. @return (bool): True."""
        await self.create_edges(ns, from_label, to_label, [(type, from_id, to_id, props)])
        return True

    async def create_edges(
        self, ns: str, from_label: str, to_label: str, rows: list[tuple[str, str, str, dict[str, Any]]]
    ) -> None:
        """Hold relation and preference edges, each in place of the same revision, and drop any other.

        @param ns (str): namespace.
        @param from_label (str): source node label.
        @param to_label (str): destination node label.
        @param rows (list[tuple[str, str, str, dict[str, Any]]]): the edge type, source id, destination id, and props.
        """
        if from_label not in (L_ENTITY, L_PROFILE) or to_label != L_ENTITY:
            return
        for type, from_id, to_id, props in rows:
            versions = await self._versions(ns, props["id"])
            versions[:] = [e for e in versions if e["props"].get("revision", 1) != props.get("revision", 1)]
            versions.append({"type": type, "from_id": from_id, "to_id": to_id, "props": dict(props)})
            versions.sort(key=lambda e: e["props"].get("revision", 1))

    async def update_current_edge(self, ns: str, id: str, props: dict[str, Any]) -> None:
        """Set properties on the current version of an edge, here only."""
        for edge in await self._versions(ns, id):
            if edge["props"].get("is_current"):
                edge["props"] = {**edge["props"], **props}

    async def delete_edges(self, ns: str, id: str, revisions: list[int] | None = None) -> int:
        """Drop every version of an edge, or some revisions, here only. @return (int): how many went."""
        versions = await self._versions(ns, id)
        left = [] if revisions is None else [e for e in versions if e["props"].get("revision", 1) not in revisions]
        gone = len(versions) - len(left)
        versions[:] = left
        return gone


def _matches(edge: dict[str, Any], filters: dict[str, Any]) -> bool:
    """Report whether an edge held in memory fits the filters of match_edges.

    @param edge (dict[str, Any]): the edge.
    @param filters (dict[str, Any]): the filters given.
    @return (bool): True when it fits each.
    """
    props, given = edge["props"], filters.get
    labels = (L_PROFILE if edge["type"] in PREFERENCE_EDGE_TYPES else L_ENTITY, L_ENTITY)
    exact = {"from_label": labels[0], "to_label": labels[1], **{k: edge[k] for k in ("type", "from_id", "to_id")}}
    return (
        all(given(name) in (None, value) for name, value in exact.items())
        and all(
            given(side) is None or edge[end] in given(side)
            for side, end in (("from_in", "from_id"), ("to_in", "to_id"))
        )
        and (not given("current_only") or bool(props.get("is_current")))
        and all(props.get(name) == value for name, value in (given("equals") or {}).items())
    )
