from __future__ import annotations

import re
import sys
from collections import Counter
from functools import partial
from typing import TYPE_CHECKING, Any

from .. import _ops
from ..models import EndpointsResult, Entity, ReachedEndpoint, UnusedFunction, UnusedResult
from ..retrieval import _endpoint, _flags_partial, _load, _neighbors, _walk
from ._languages import CONSTRUCTION, DATA, in_tests

if TYPE_CHECKING:
    from ..client import SelfGraph

__all__ = ["endpoints", "unused"]

_CALLEE_PARTS = re.compile(r"[.:>\\ \t\r\n]")


def _called(callee: str) -> str:
    """Read the name a callee calls: its last segment, without the type arguments after it.

    @param callee (str): the callee as written, such as "service.save::<u8>".
    @return (str): the name, or "" when type arguments are all it holds.
    """
    end = len(callee)
    while True:
        while end and callee[end - 1] in ": \t\r\n":
            end -= 1
        if not end or callee[end - 1] not in ">]}":
            return _CALLEE_PARTS.split(callee[:end])[-1]
        depth = 0
        while end:
            end -= 1
            if callee[end] in "<[{":
                depth -= 1
            elif callee[end] in ">]}" and (not end or callee[end - 1] not in "-="):
                depth += 1
            if depth <= 0:
                break


def _plain_name(entity: Entity) -> str:
    """Take the name a call to a function ends in.

    @param entity (Entity): the function.
    @return (str): the last part of its qualified name.
    """
    return _called(entity.name) or entity.name.rpartition(".")[2]


async def _unresolved(graph: SelfGraph, names: set[str], as_of: _ops.AsOf | None = None) -> Counter[str]:
    """Count the unresolved calls that use some names.

    @param graph (SelfGraph): the open graph.
    @param names (set[str]): the plain function names.
    @param as_of (_ops.AsOf | None): the time to read the calls at.
    @return (Counter[str]): the unresolved calls by name.
    """
    ns = graph.namespace

    def named(row: dict[str, Any]) -> bool:
        """Whether an entity is a call site whose callee ends in one of the names.

        @param row (dict[str, Any]): the stored entity.
        @return (bool): True when it is.
        """
        return row["type"] == "CallSite" and _called(row["name"]) in names

    prefixes = [("callsite:", True)]
    sites = {
        row["id"]: _called(row["name"])
        for row in await _ops._read_prefixes(graph.store, ns, {}, prefixes, None, sys.maxsize, named)
    }
    count: Counter[str] = Counter()
    for eid, rels in (await _neighbors(graph, ns, list(sites), as_of, "in")).items():
        for rel in rels:
            held = rel.properties.get("unresolved") if rel.type == "CALL_SITE" else None
            count[sites[eid]] += held if type(held) is int else 0
    return count


@_flags_partial
async def unused(
    graph: SelfGraph,
    *,
    types: frozenset[str],
    limit: int,
    skip_handlers: bool,
    skip_tests: bool,
    skip_exported: bool,
) -> UnusedResult:
    """List the functions and methods the indexed code declares that no current relation of the given types reaches.

    @param graph (SelfGraph): the open graph.
    @param types (frozenset[str]): the relation types that use a function.
    @param limit (int): the most functions to return, by id.
    @param skip_handlers (bool): leave out what exposes an endpoint.
    @param skip_tests (bool): leave out what is in test code.
    @param skip_exported (bool): leave out what the index marked as exported.
    @return (UnusedResult): each function with the unresolved calls that use its name, and whether limit cut the list.
    """
    ns = graph.namespace
    found: list[Entity] = []
    for kind in ("function", "method"):
        listed = partial(_ops.list_entities, graph.store, ns, type=DATA["types"][kind], name=None, skip=0)
        async for page in _ops._keyset(lambda after, size, listed=listed: listed(after=after, limit=size)):
            pool = [
                e
                for e in page
                if not (skip_tests and in_tests(e)) and not (skip_exported and e.properties.get("exported") is True)
            ]
            into = await _neighbors(graph, ns, [e.id for e in pool], None, "in")
            held = {eid: {r.type for r in rels} for eid, rels in into.items()}
            pool = [e for e in pool if "CONTAINS" in held[e.id] and types.isdisjoint(held[e.id])]
            if skip_handlers:
                out = await _neighbors(graph, ns, [e.id for e in pool], None, "out")
                pool = [e for e in pool if all(r.type != "EXPOSES" for r in out[e.id])]
            found += pool
            if len(found) > limit:
                break
        if len(found) > limit:
            break
    names = [_plain_name(e) for e in found[:limit]]
    count = await _unresolved(graph, set(names)) if names else Counter()
    return UnusedResult(
        unused=[
            UnusedFunction(entity=e, unresolved_calls=count[name]) for e, name in zip(found[:limit], names, strict=True)
        ],
        truncated=len(found) > limit,
    )


@_flags_partial
async def endpoints(graph: SelfGraph, entity_id: str, *, types: frozenset[str], limit: int) -> EndpointsResult:
    """List the endpoints whose handler is an entity or reaches it over relations of the given types.

    @param graph (SelfGraph): the open graph.
    @param entity_id (str): the canonical id of the entity.
    @param types (frozenset[str]): the relation types to follow, with the ones that lead through a constructor.
    @param limit (int): the most endpoints to return, nearest first, then by id.
    @return (EndpointsResult): the start, each endpoint with its nearest handler and that handler's distance, and
        whether limit cut the list; raises NotFoundError when the start does not exist.
    """
    ns = graph.namespace
    start = await _endpoint(graph, ns, entity_id)
    entities, dist, _, _, _ = await _walk(graph, [start], None, "in", types, sys.maxsize, None, CONSTRUCTION)
    out = await _neighbors(graph, ns, [e.id for e in entities], None, "out")
    nearest: dict[str, Entity] = {}
    for entity in entities:
        for rel in out[entity.id]:
            if rel.type == "EXPOSES":
                nearest.setdefault(rel.to_entity, entity)
    known: dict[str, Entity] = {}
    await _load(graph, ns, known, nearest)
    ranked = sorted((dist[nearest[eid].id], eid) for eid in known)
    return EndpointsResult(
        start=start,
        endpoints=[
            ReachedEndpoint(endpoint=known[eid], handler=nearest[eid], distance=hops) for hops, eid in ranked[:limit]
        ],
        truncated=len(ranked) > limit,
    )
