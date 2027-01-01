from __future__ import annotations

import math
from collections import Counter
from collections.abc import Callable, Iterable, Mapping
from datetime import datetime, timedelta, timezone
from functools import partial
from typing import Any, Literal, NamedTuple

from . import _ops
from . import ids as _ids
from ._serde import (
    L_ENTITY,
    L_EVIDENCE,
    L_MERGE,
    L_MERGE_ENTRY,
    L_PROFILE,
    L_SOURCE,
    L_SOURCE_VERSION,
    L_STEP,
    L_TRACE,
    R_CONSIDERED,
    _dumps,
    _stored_json,
    aware,
    decode_entity,
    decode_evidence,
    encode_entity_props,
    from_iso,
    preference_stance_of,
    relevance_props,
    to_iso,
)
from .errors import ConflictError, ValidationError
from .ids import normalize_rel_type, number_text
from .models import (
    DecisionTrace,
    DedupeGroup,
    Entity,
    EntityInput,
    Extraction,
    LintIssue,
    MigrateAttributesResult,
    Preference,
    Relation,
    RenameTypeResult,
    RetypeResult,
)
from .protocols import GraphPrimitives
from .schema import Schema, _relation_index, canonical_entity_type, canonical_relation_type, schema_violations

_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
_MS = timedelta(milliseconds=1)
_DAY_MS = 86_400_000
_SCALE = 1_000_000
_LINT_SAMPLE = 5
_LINT_SEVERITY: dict[str, Literal["error", "warning", "info"]] = {
    "orphan_entity": "info",
    "unsupported_fact": "warning",
    "stale_decision_step": "warning",
    "type_off_schema": "warning",
    "missing_required_property": "error",
    "property_type_mismatch": "error",
    "property_rule_violation": "error",
    "undeclared_property": "error",
    "endpoint_type_violation": "error",
    "cardinality_violation": "error",
    "unresolved_placeholder": "warning",
    "missing_trgm_index": "info",
    "similar_namespace": "warning",
}


def epoch_ms(dt: datetime) -> int:
    """Whole milliseconds since the Unix epoch, floored, so Python and TypeScript see the same instant.

    @param dt (datetime): the datetime.
    @return (int): milliseconds since 1970-01-01T00:00:00Z.
    """
    return (aware(dt) - _EPOCH) // _MS


def latest(timestamps: Iterable[datetime | None]) -> datetime:
    """The most recent of the given timestamps, ignoring missing ones.

    @param timestamps (Iterable[datetime | None]): created_at, updated_at, or event_time values.
    @return (datetime): the latest one, compared as UTC.
    """
    return max((aware(t) for t in timestamps if t is not None), key=epoch_ms)


def fresh_relevance(item: Entity | Relation) -> float | None:
    """The stored relevance of an entity or relation version, or None when it was written after decay scored it.

    @param item (Entity | Relation): the entity or relation version.
    @return (float | None): the relevance, or None when unscored or stale.
    """
    written = item.updated_at if isinstance(item, Entity) else item.created_at
    if item.relevance_at is None or epoch_ms(written) > epoch_ms(item.relevance_at):
        return None
    return item.relevance


def relevance_score(timestamps: Iterable[datetime | None], now: datetime, half_life_days: float, signal: int) -> float:
    """Score how relevant a memory is from its recency and how often it was seen.

    recency = 0.5 ** (age_days / half_life_days), where age_days counts whole milliseconds from the latest
    timestamp to now and is never negative; frequency = signal / (signal + 1); the score is
    recency * (1 + frequency) / 2, rounded half up to six decimals, so it lies in [0, 1).

    @param timestamps (Iterable[datetime | None]): the item's timestamps; the latest one dates it.
    @param now (datetime): the reference time.
    @param half_life_days (float): the days after which recency halves.
    @param signal (int): source_count, plus degree for an entity.
    @return (float): the relevance score.
    """
    age_ms = max(0, epoch_ms(now) - epoch_ms(latest(timestamps)))
    recency = 0.5 ** (age_ms / _DAY_MS / half_life_days)
    frequency = signal / (signal + 1)
    return min(math.floor(recency * (1 + frequency) / 2 * _SCALE + 0.5) / _SCALE, 0.999999)


def require_number(field: str, value: object, *, positive: bool = False, upper: float | None = None) -> None:
    """Validate a value is a finite real number, optionally strictly positive or within [0, upper].

    @param field (str): the field name for the error message.
    @param value (object): the value to check.
    @param positive (bool): also require the value to be greater than zero.
    @param upper (float | None): also require the value to be between 0 and this, inclusive.
    @return (None): nothing; raises ValidationError otherwise.
    """
    if isinstance(value, bool) or not isinstance(value, int | float) or not math.isfinite(value):
        raise ValidationError(f"{field} must be a finite number, got {value!r}")
    if positive and value <= 0:
        raise ValidationError(f"{field} must be greater than 0, got {number_text(value)}")
    if upper is not None and not 0 <= value <= upper:
        raise ValidationError(f"{field} must be between 0 and {upper}, got {number_text(value)}")


async def scan_entities(runner: GraphPrimitives, ns: str) -> list[Entity]:
    """Read every entity in the namespace, in one store read when the store has iter_nodes.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @return (list[Entity]): the entities in id order.
    """
    return [decode_entity(row) async for rows in _ops.scan_nodes(runner, ns, L_ENTITY) for row in rows]


async def scan_live_merges(runner: GraphPrimitives, ns: str) -> list[dict]:
    """Read every merge record in the namespace that has not been reverted, a page at a time.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @return (list[dict]): the stored merge records, in id order.
    """
    pages = _ops.scan_nodes(runner, ns, L_MERGE)
    return [row async for rows in pages for row in rows if row.get("reverted_at") is None]


async def scan_relations(runner: GraphPrimitives, ns: str, at: _ops.AsOf | None = None) -> list[Relation]:
    """Read the current version of every relation in the namespace, in one store read when the store has iter_edges.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param at (AsOf | None): read the versions valid at this time (see read_at) instead of the current ones.
    @return (list[Relation]): the current relations in id order.
    """
    asked = _ops.explicit(at)
    if asked is not None:
        return await _ops.relations_as_of(runner, ns, asked)
    stream = getattr(runner, "iter_edges", None)
    if stream is None:
        fetch = partial(_ops.list_relations, runner, ns, from_entity=None, type=None, to_entity=None)
        listed = _ops._keyset(lambda after, limit: fetch(skip=0, limit=limit, after=after))
        return _ops.with_scheduled([rel async for rels in listed for rel in rels], at, Relation)
    pages = stream(ns, from_label=L_ENTITY, to_label=L_ENTITY, current_only=True)
    return _ops.with_scheduled([_ops._relation_of(edge) async for edges in pages for edge in edges], at, Relation)


async def write_entity_relevance(runner: GraphPrimitives, ns: str, scores: dict[str, float], at: datetime) -> int:
    """Store relevance on entities in place, rereading each under its lock so a concurrent edit is kept.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param scores (dict[str, float]): the relevance per entity id.
    @param at (datetime): when the scores were computed.
    @return (int): how many entities were written; deleted ones are skipped.
    """
    for eid in scores:
        await runner.lock_node(ns, L_ENTITY, eid)
    by_type: dict[str, list[tuple[str, dict]]] = {}
    for eid, props in (await _ops._nodes_by_id(runner, ns, L_ENTITY, list(scores))).items():
        e = decode_entity(props)
        fields = e.model_dump(exclude={"relevance", "relevance_at", "warnings", "outcome"})
        encoded = encode_entity_props(ns=ns, **fields, relevance=scores[eid], relevance_at=at) | _ops.property_history(
            props
        )
        by_type.setdefault(e.type, []).append((eid, encoded))
    await _ops._precheck_nodes(runner, ns, L_ENTITY, [row for rows in by_type.values() for row in rows])
    for etype, rows in by_type.items():
        await runner.upsert_nodes(ns, L_ENTITY, rows, extra_label=etype)
    return sum(len(rows) for rows in by_type.values())


async def write_relation_relevance(
    runner: GraphPrimitives, ns: str, relations: list[Relation], scores: dict[str, float], at: datetime
) -> int:
    """Store relevance on the current version of relations in place, without a new version, in batched writes.

    Each current version is read again in a batch and rewritten with its revision, so a relation retired or deleted
    since the scan is skipped.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param relations (list[Relation]): the scanned relations to score.
    @param scores (dict[str, float]): the relevance per relation id.
    @param at (datetime): when the scores were computed.
    @return (int): how many relations were written.
    """
    found = await _ops._current_relations(runner, ns, [(rel.id, rel) for rel in relations])
    rows = [
        (edge["type"], edge["from_id"], edge["to_id"], {**edge["props"], **relevance_props(scores[rid], at)})
        for rid, edge in found.items()
        if edge["props"]["is_current"]
    ]
    await _ops._precheck_edges(runner, ns, L_ENTITY, L_ENTITY, rows)
    if rows:
        await runner.create_edges(ns, L_ENTITY, L_ENTITY, rows)
    return len(rows)


class PruneBatch(NamedTuple):
    counts: dict[str, Any]
    entity_ids: list[str]
    relation_ids: list[str]
    certified: list[str]
    merge_ids: list[str]
    decision_steps: list[str]


async def _current_touching(runner: GraphPrimitives, ns: str, eids: list[str]) -> dict[str, Relation]:
    """Read the current relations that start or end at some entities.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param eids (list[str]): the entity ids.
    @return (dict[str, Relation]): the current relations by id.
    """
    found: dict[str, Relation] = {}
    for side in ("from_in", "to_in"):
        for edge in await _ops._edges_into(runner, ns, L_ENTITY, L_ENTITY, side, eids, current_only=True):
            if _ops._is_relation_type(edge["type"]):
                found[edge["props"]["id"]] = _ops._relation_of(edge)
    return found


async def versions_touching(runner: GraphPrimitives, ns: str, eids: list[str]) -> list[Relation]:
    """Read every relation version, current or retired, that starts or ends at some entities.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param eids (list[str]): the entity ids.
    @return (list[Relation]): the relation versions.
    """
    return [
        _ops._relation_of(edge)
        for side in ("from_in", "to_in")
        for edge in await _ops._edges_into(runner, ns, L_ENTITY, L_ENTITY, side, eids)
        if _ops._is_relation_type(edge["type"])
    ]


async def scheduled_stance_entities(runner: GraphPrimitives, ns: str, at: datetime) -> set[str]:
    """List the subject, value, and about entities of each preference version that takes effect or ends after a time.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param at (datetime): the time.
    @return (set[str]): the entity ids.
    """
    scheduled = await _ops.scheduled_versions(runner, ns, at, relations=False) or {}
    stances = [p for group in scheduled.values() for p in group if isinstance(p, Preference) and _ops.pending(p, at)]
    return {eid for p in stances for eid in (p.subject_entity, p.value_entity, p.about_entity) if eid}


def taken_by(versions: list[Relation], doomed: Iterable[str]) -> set[str]:
    """Return the ids of the relations with a version that starts or ends at some entities.

    @param versions (list[Relation]): relation versions.
    @param doomed (Iterable[str]): the entity ids.
    @return (set[str]): the relation ids.
    """
    gone = set(doomed)
    return {r.id for r in versions if r.from_entity in gone or r.to_entity in gone}


async def prune_entities(
    runner: GraphPrimitives,
    ns: str,
    eids: list[str],
    still_matches: Callable[[Entity], bool],
    include_certified: bool,
    caps: Mapping[str, _ops.RelationCap],
    orphaned: bool,
    holds: Callable[[Relation], bool],
    at: datetime,
) -> PruneBatch:
    """Delete the entities a prune planned, after checking the plan again under their locks.

    Each entity is read again with the current relations that touch it, and those relations' source entities are locked
    too, so a concurrent certify or edit either lands before the check or waits for the delete. An entity that no longer
    matches, or that a certified relation (unless include_certified) or a current or retired relation version holds
    keeps now connects, or a scheduled preference version now names, is kept. The relations listed are those with a
    current or retired version the deleted entities took with them, including any created since the scan, and the merges
    listed are the live merge records they took with them, including any made since the scan.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param eids (list[str]): the planned entity ids.
    @param still_matches (Callable[[Entity], bool]): the prune criteria, applied to the entity as stored now.
    @param include_certified (bool): also delete entities a certified relation connects.
    @param caps (Mapping[str, RelationCap]): the schema's max_count limits, to settle endpoints after deletes.
    @param orphaned (bool): also keep an entity that something now references (see referenced_entities).
    @param holds (Callable[[Relation], bool]): whether a relation version, current or retired, keeps both its endpoints.
    @param at (datetime): a preference version that takes effect or ends after this keeps the entities it names.
    @return (PruneBatch): the delete counts, the entities, relations, and live merge records deleted, and the
        certified relations kept.
    """
    for eid in eids:
        await runner.lock_node(ns, L_ENTITY, eid)
    touching = await _current_touching(runner, ns, eids)
    for source in sorted({r.from_entity for r in touching.values()} - set(eids)):
        await runner.lock_node(ns, L_ENTITY, source)
    stored = await _ops._nodes_by_id(runner, ns, L_ENTITY, list(eids))
    live = [eid for eid, props in stored.items() if still_matches(decode_entity(props))]
    if orphaned:
        live = await _unreferenced(runner, ns, live)
    touching = await _current_touching(runner, ns, live)
    certified = [] if include_certified else [r for r in touching.values() if r.certified_at is not None]
    versions = await versions_touching(runner, ns, live)
    held = {eid for r in [*certified, *filter(holds, versions)] for eid in (r.from_entity, r.to_entity)}
    held |= await scheduled_stance_entities(runner, ns, at)
    doomed = sorted(eid for eid in live if eid not in held)
    taken = sorted(taken_by(versions, doomed))
    merges = {row["id"] for row in await _live_merges_of(runner, ns, doomed)}
    counts = await _ops.delete_entities(runner, ns, doomed, caps, "prune")
    return PruneBatch(counts, doomed, taken, sorted(r.id for r in certified), sorted(merges), [])


async def _live_merges_of(runner: GraphPrimitives, ns: str, eids: list[str]) -> list[dict]:
    """Read the merge records not reverted that some entities survived or were absorbed in.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param eids (list[str]): the entity ids.
    @return (list[dict]): the stored merge records; one that names two of the entities is listed twice.
    """
    return [
        row
        for side in ("survivor_id", "absorbed_id")
        for row in await _ops._nodes_where(runner, ns, L_MERGE, side, eids)
        if row.get("reverted_at") is None
    ]


async def _unreferenced(runner: GraphPrimitives, ns: str, eids: list[str]) -> list[str]:
    """Keep the entities that nothing referenced_entities counts references, reading only what touches them.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param eids (list[str]): the entity ids.
    @return (list[str]): the ids still orphaned, in the given order.
    """
    if not eids:
        return []
    relations = list((await _current_touching(runner, ns, eids)).values())
    profiles = [_ids.profile_id(eid) for eid in eids]
    stances = [
        *await _ops._edges_into(runner, ns, L_PROFILE, L_ENTITY, "from_in", profiles, current_only=True),
        *await _ops._edges_into(runner, ns, L_PROFILE, L_ENTITY, "to_in", eids, current_only=True),
        *await _ops._preferences_about(runner, ns, set(eids)),
    ]
    traces = {
        *await _ops._traces_touching_entities(runner, ns, eids),
        *await _ops._traces_naming_entities(runner, ns, eids),
    }
    merged = {m[side] for m in await _live_merges_of(runner, ns, eids) for side in ("survivor_id", "absorbed_id")}
    preferences = [_ops._preference_of(edge) for edge in stances]
    used = referenced(relations, preferences, await _ops.get_traces(runner, ns, sorted(traces)), merged)
    rows = await _ops._nodes_where(runner, ns, L_EVIDENCE, "target_id", eids)
    used.update(row["target_id"] for row in rows if not _ops.is_hand(row))
    return [eid for eid in eids if eid not in used]


async def referenced_entities(runner: GraphPrimitives, ns: str, relations: list[Relation]) -> set[str]:
    """Read which entities a current relation, current preference, decision, live merge record, or evidence references.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param relations (list[Relation]): every current relation.
    @return (set[str]): the referenced entity ids; every other entity is orphaned.
    """
    preferences = await _ops._paged(
        partial(_ops.list_preferences, runner, ns, subject_entity=None, key=None, stance=None)
    )
    traces = _ops.scan_nodes(runner, ns, L_TRACE)
    decisions = [d async for rows in traces for d in await _ops.decode_traces(runner, ns, rows)]
    evidence = [row async for rows in _ops.scan_nodes(runner, ns, L_EVIDENCE) for row in rows]
    merged = {m[side] for m in await scan_live_merges(runner, ns) for side in ("survivor_id", "absorbed_id")}
    sourced = {row["target_id"] for row in evidence if not _ops.is_hand(row)}
    return referenced(relations, preferences, decisions, merged) | sourced


def retired_versions(edges: list[dict], before: datetime) -> list[dict]:
    """Pick the versions of one relation that left the graph before a time.

    A relation whose newest version a contradiction retired, with the retirement written and in effect, before the
    time loses every version. Otherwise each older version goes when the version after it was written and took effect
    before the time, so the newest one always stays and a scheduled version never removes the one it displaces.

    @param edges (list[dict]): every version of the relation.
    @param before (datetime): the cutoff.
    @return (list[dict]): the versions to remove, oldest first.
    """
    edges = sorted(edges, key=_ops._revision)
    newest = _ops._relation_of(edges[-1])
    ended = (newest.invalidated_known_at, newest.invalidated_at)
    cutoff = epoch_ms(before)
    if not newest.is_current and any(ended) and epoch_ms(latest(ended)) < cutoff:
        return edges
    later = [_ops._relation_of(new) for new in edges[1:]]
    return [
        old
        for old, new in zip(edges, later, strict=False)
        if epoch_ms(latest((new.created_at, new.event_time))) < cutoff
    ]


def plan_history(
    versions: Mapping[str, list[dict]], before: datetime, include_certified: bool
) -> tuple[list[str], list[str], dict[str, list[dict]]]:
    """Split relations into those a history compaction deletes whole and those it trims to their later versions.

    @param versions (Mapping[str, list[dict]]): every version of each relation, by id.
    @param before (datetime): the cutoff.
    @param include_certified (bool): also delete a retired relation that is certified.
    @return (tuple[list[str], list[str], dict[str, list[dict]]]): the relations deleted whole, the certified ones
        kept, and each trimmed relation with the versions it keeps.
    """
    whole: list[str] = []
    certified: list[str] = []
    keep: dict[str, list[dict]] = {}
    for rid, edges in versions.items():
        doomed = retired_versions(edges, before)
        if not doomed:
            continue
        gone = {_ops._revision(e) for e in doomed}
        if len(doomed) < len(edges):
            keep[rid] = [e for e in edges if _ops._revision(e) not in gone]
        elif include_certified or _ops._relation_of(doomed[-1]).certified_at is None:
            whole.append(rid)
        else:
            certified.append(rid)
    return whole, certified, keep


async def stepped_relations(runner: GraphPrimitives, ns: str, rids: list[str]) -> set[str]:
    """Find which of some relations a decision uses as a step, so a prune keeps them and deletes no decision.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rids (list[str]): relation ids.
    @return (set[str]): the ids among them that some decision step points at.
    """
    return {step["relation_id"] for step in await _ops._nodes_where(runner, ns, L_STEP, "relation_id", rids)}


async def scan_history(runner: GraphPrimitives, ns: str) -> dict[str, list[dict]]:
    """Read every version of every relation in the namespace, a page at a time.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @return (dict[str, list[dict]]): the versions of each relation, by id in id order.
    """
    fetch = partial(runner.match_edges, ns, from_label=L_ENTITY, to_label=L_ENTITY)
    found: dict[str, list[dict]] = {}
    for edge in await _ops._paged(fetch, page=_ops._BATCH):
        if _ops._is_relation_type(edge["type"]):
            found.setdefault(edge["props"]["id"], []).append(edge)
    return dict(sorted(found.items()))


async def compact_history(
    runner: GraphPrimitives,
    ns: str,
    rids: list[str],
    before: datetime,
    include_certified: bool,
    caps: Mapping[str, _ops.RelationCap],
) -> tuple[PruneBatch, dict[str, int]]:
    """Remove the versions of some relations retired before a time, rereading them under their source entities' locks.

    A relation deleted whole goes through the normal delete, unless a decision now uses it as a step. A trimmed
    relation loses only the versions it drops, so a run cut off part way never touches a version it keeps, and running
    it again finishes the rest.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rids (list[str]): the planned relation ids.
    @param before (datetime): the cutoff.
    @param include_certified (bool): also delete a retired relation that is certified.
    @param caps (Mapping[str, RelationCap]): the schema's max_count limits, to settle endpoints after deletes.
    @return (tuple[PruneBatch, dict[str, int]]): the delete counts, the relations deleted whole, the certified ones
        kept, and the ones kept as decision steps, then each trimmed relation with how many versions it lost.
    """
    found = await _ops._relation_versions(runner, ns, rids)
    await _ops._lock_nodes(runner, ns, L_ENTITY, sorted({e["from_id"] for edges in found.values() for e in edges}))
    versions = await _ops._relation_versions(runner, ns, rids)
    whole, certified, keep = plan_history(versions, before, include_certified)
    steps = await stepped_relations(runner, ns, whole)
    whole = [rid for rid in whole if rid not in steps]
    counts = await _ops.delete_relations(runner, ns, whole, caps)
    trimmed: dict[str, int] = {}
    for rid, edges in keep.items():
        kept = {_ops._revision(e) for e in edges}
        doomed = sorted({_ops._revision(e) for e in versions[rid]} - kept)
        trimmed[rid] = await runner.delete_edges(ns, rid, doomed)
        counts["deleted_relation_versions"] += trimmed[rid]
    return PruneBatch(counts, [], whole, certified, [], sorted(steps)), trimmed


async def prune_relations(
    runner: GraphPrimitives,
    ns: str,
    rids: list[str],
    still_matches: Callable[[Relation], bool],
    include_certified: bool,
    caps: Mapping[str, _ops.RelationCap],
) -> PruneBatch:
    """Delete the relations a prune planned, after reading each again under its source entity's lock.

    A relation that is gone, no longer current, no longer matches, is now certified (unless include_certified), or
    that a decision now uses as a step is kept.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rids (list[str]): the planned relation ids.
    @param still_matches (Callable[[Relation], bool]): the prune criteria, applied to the relation as stored now.
    @param include_certified (bool): also delete certified relations.
    @param caps (Mapping[str, RelationCap]): the schema's max_count limits, to settle endpoints after deletes.
    @return (PruneBatch): the delete counts, the relations deleted, the certified relations kept, and the ones kept as
        decision steps.
    """
    doomed: list[str] = []
    certified: list[str] = []
    for rid in rids:
        rel = await _ops.get_relation_current(runner, ns, rid)
        if rel is None:
            continue
        await runner.lock_node(ns, L_ENTITY, rel.from_entity)
        rel = await _ops.get_relation_current(runner, ns, rid)
        if rel is None or not still_matches(rel):
            continue
        if rel.certified_at is not None and not include_certified:
            certified.append(rid)
            continue
        doomed.append(rid)
    steps = await stepped_relations(runner, ns, doomed)
    doomed = [rid for rid in doomed if rid not in steps]
    counts = await _ops.delete_relations(runner, ns, doomed, caps, "prune")
    return PruneBatch(counts, [], doomed, certified, [], sorted(steps))


def add_counts(total: dict[str, Any], counts: dict[str, Any]) -> None:
    """Add one delete's counts and warnings into a running total.

    @param total (dict[str, Any]): the running DeleteResult counts and warnings.
    @param counts (dict[str, Any]): one delete's counts and warnings.
    @return (None): nothing; total is updated in place.
    """
    for key, value in counts.items():
        total[key] = [*total.get(key, []), *value] if key == "warnings" else total.get(key, 0) + value


def fold_properties(survivor: Relation, duplicates: list[Relation]) -> tuple[dict[str, Any], dict[str, list[str]]]:
    """Union the properties of parallel relations, the survivor winning a conflict, then each duplicate in order.

    @param survivor (Relation): the relation that is kept.
    @param duplicates (list[Relation]): the relations folded into it, in id order.
    @return (tuple[dict[str, Any], dict[str, list[str]]]): the merged properties, and per duplicate id the sorted
        keys whose value lost to an earlier one (duplicates without a conflict are left out).
    """
    merged = dict(survivor.properties)
    conflicts: dict[str, list[str]] = {}
    for rel in duplicates:
        for key, value in rel.properties.items():
            if key not in merged:
                merged[key] = value
            elif not _ops._json_equal(merged[key], value):
                conflicts.setdefault(rel.id, []).append(key)
    return merged, {rid: sorted(keys) for rid, keys in conflicts.items()}


async def merge_relations(
    runner: GraphPrimitives, ns: str, survivor: str, duplicates: list[str], ends: tuple[str, str, str]
) -> tuple[dict[str, int], bool, DedupeGroup | None]:
    """Fold duplicate parallel relations into a survivor: merge properties, event time, and evidence, then delete.

    Properties are unioned with the survivor winning a conflict, then each duplicate in id order (see
    fold_properties). The survivor takes the earliest event_time of the group. Evidence is rewritten onto the
    survivor, which recounts its distinct sources. Every decision step that used any duplicate moves to the
    survivor before a duplicate is deleted, and deleting a duplicate never deletes a decision, so none is lost.
    The group is read again under its source entity's lock, and left alone when any of it is now certified. Only
    relations that still have the planned endpoints and type are folded, and none when the survivor lost them.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param survivor (str): the relation id that is kept.
    @param duplicates (list[str]): the relation ids folded into it.
    @param ends (tuple[str, str, str]): the planned (from_entity, type, to_entity), checked again.
    @return (tuple[dict[str, int], bool, DedupeGroup | None]): the DeleteResult counts of the removed duplicates,
        whether the group was left alone because a relation in it is certified, and the group as merged (the
        duplicates folded, the keys each lost, and the versions deleted per duplicate), or None when none was.
    """
    counts = dict(_ops._NO_DELETES)

    def planned(rel: Relation | None) -> bool:
        return rel is not None and (rel.from_entity, rel.type, rel.to_entity) == ends

    current = await _ops.get_relation_current(runner, ns, survivor)
    if current is None:
        return counts, False, None
    await runner.lock_node(ns, L_ENTITY, current.from_entity)
    current = await _ops.get_relation_current(runner, ns, survivor)
    if not planned(current):
        return counts, False, None
    found = [rel for rid in duplicates if planned(rel := await _ops.get_relation_current(runner, ns, rid))]
    if any(rel.certified_at is not None for rel in (current, *found)):
        return counts, True, None
    if not found:
        return counts, False, None
    evidence, values = [], []
    for rel in found:
        rows = await _ops._paged(partial(runner.match_nodes, ns, L_EVIDENCE, equals={"target_id": rel.id}))
        if not rows and rel is not None and not rel.source_count:
            rows = [_ops.hand_row(rel.properties)]
        evidence.extend(decode_evidence(row) for row in rows)
        values.extend(_ops.evidence_values(row) for row in rows)
    merged, conflicts = fold_properties(current, found)
    first = min((aware(r.event_time) for r in (current, *found) if r.event_time is not None), default=None)
    same_time = to_iso(first) == to_iso(current.event_time)
    await _ops.update_relation(
        runner,
        ns,
        survivor,
        set_properties={k: v for k, v in merged.items() if k not in current.properties},
        remove_properties=[],
        event_time=None if same_time else first,
        evidence=evidence,
        values=values,
    )
    gone = [
        {
            "props": {"id": rel.id, "created_at": to_iso(rel.created_at)},
            "type": rel.type,
            "from_id": rel.from_entity,
            "to_id": rel.to_entity,
        }
        for rel in found
    ]
    found = [rel.id for rel in found]
    await _ops.bury(runner, ns, "dedupe", [], gone)
    tids = await _ops._traces_touching_relations(runner, ns, found)
    await _ops._repoint_steps(runner, ns, tids, dict.fromkeys(found, survivor))
    versions_lost: dict[str, int] = {}
    for rid in found:
        versions_lost[rid] = await runner.delete_edges(ns, rid)
        counts["deleted_relation_versions"] += versions_lost[rid]
        await _ops._delete_evidence(runner, ns, rid)
    await _ops.repoint_retired(runner, ns, gone, dict.fromkeys(found, survivor))
    group = DedupeGroup(
        from_entity=ends[0],
        type=ends[1],
        to_entity=ends[2],
        survivor=survivor,
        duplicates=found,
        conflicts=conflicts,
        versions_lost=versions_lost,
    )
    return counts, False, group


def evidence_at(row: dict[str, Any], target: str) -> tuple[str, dict[str, Any]]:
    """A stored evidence row as it reads on another target, under the id derived there.

    @param row (dict[str, Any]): the stored row.
    @param target (str): the target it moves to.
    @return (tuple[str, dict[str, Any]]): the new id and the row to write.
    """
    ev = decode_evidence(row)
    evid = _ids.evidence_id(
        target, ev.source_id, ev.source_version, ev.chunk_id, ev.quote, ev.start_offset, ev.end_offset
    )
    return evid, {**row, "id": evid, "target_id": target}


async def _move_evidence(runner: GraphPrimitives, ns: str, moved: Mapping[str, str]) -> None:
    """Move the evidence of any targets that changed id onto their new ids, rederiving each evidence id.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param moved (Mapping[str, str]): each old target id to its new id.
    @return (None): nothing.
    """
    rows = await _ops._nodes_where(runner, ns, L_EVIDENCE, "target_id", [k for k, v in moved.items() if k != v])
    fresh = []
    for row in rows:
        fresh.append(evidence_at(row, moved[row["target_id"]]))
    await runner.upsert_nodes(ns, L_EVIDENCE, await _ops.join_said(runner, ns, fresh))
    await runner.delete_nodes(ns, L_EVIDENCE, [row["id"] for row in rows])


def _relation_ids(edges: list[dict], ends: Mapping[str, str], rtype: str | None) -> dict[str, str]:
    """The id each relation takes when its endpoints or type change: derived again when it was derived, else kept.

    @param edges (list[dict]): the relation versions that move.
    @param ends (Mapping[str, str]): each entity id that changes to its new id.
    @param rtype (str | None): the new relation type, or None to keep each one's type.
    @return (dict[str, str]): each relation id to its new id.
    """
    moved = {}
    for e in edges:
        rid, f, t = e["props"]["id"], e["from_id"], e["to_id"]
        derived = rid == _ids.relation_id(f, e["type"], t)
        moved[rid] = _ids.relation_id(ends.get(f, f), rtype or e["type"], ends.get(t, t)) if derived else rid
    return moved


def _moved_rows(
    edges: list[dict], ends: Mapping[str, str], rtype: str | None, moved: Mapping[str, str]
) -> list[tuple[str, str, str, dict]]:
    """The rows that write every version of some relations onto new endpoints or a new type, under their new ids.

    @param edges (list[dict]): every version of the relations that move.
    @param ends (Mapping[str, str]): each entity id that changes to its new id.
    @param rtype (str | None): the new relation type, or None to keep each one's type.
    @param moved (Mapping[str, str]): each relation id to its new id.
    @return (list[tuple[str, str, str, dict]]): the rows, as create_edges takes them.
    """
    rows = []
    for e in edges:
        by = e["props"].get("invalidated_by")
        props = {**e["props"], "id": moved[e["props"]["id"]], **({"invalidated_by": moved.get(by, by)} if by else {})}
        rows.append((rtype or e["type"], ends.get(e["from_id"], e["from_id"]), ends.get(e["to_id"], e["to_id"]), props))
    return rows


async def move_relations(
    runner: GraphPrimitives,
    ns: str,
    edges: list[dict],
    ends: Mapping[str, str],
    rtype: str | None = None,
    ids: Mapping[str, str] | None = None,
) -> dict[str, str]:
    """Write every version of some relations onto new endpoints or a new type, keeping their history and evidence.

    The old versions stay for the caller to delete once everything that names them has moved, so a move cut off part
    way leaves them for the next run to move again.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param edges (list[dict]): every version of the relations that move.
    @param ends (Mapping[str, str]): each entity id that changes to its new id.
    @param rtype (str | None): the new relation type, or None to keep each one's type.
    @param ids (Mapping[str, str] | None): each relation id to the id it takes, or None to derive them as _relation_ids.
    @return (dict[str, str]): each moved relation id to its new id.
    """
    moved = dict(ids) if ids is not None else _relation_ids(edges, ends, rtype)
    rows = _moved_rows(edges, ends, rtype, moved)
    await _ops._precheck_edges(runner, ns, L_ENTITY, L_ENTITY, rows)
    await _ops.schedule(runner, ns, [props for *_, props in rows])
    await runner.create_edges(ns, L_ENTITY, L_ENTITY, rows)
    await _ops.repoint_retired(runner, ns, edges, moved)
    await _move_evidence(runner, ns, moved)
    return moved


async def rename_entity_type(runner: GraphPrimitives, ns: str, old: str, new: str, apply: bool) -> RenameTypeResult:
    """Give every entity of one type a new type and id, and move everything that references it to the new id.

    An entity keeps the name part of its id under the new type's prefix. Its relations keep every version, and a
    relation, preference, or decision id derived from it is derived again. Evidence, profiles, decision steps, and the
    survivor and rewrites of merge records follow. Nothing is written when a new id is already stored by another
    entity.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param old (str): the type to rename, ignoring letter case.
    @param new (str): the new type, already validated.
    @param apply (bool): write the rename; False only plans it.
    @return (RenameTypeResult): what moves, and the new ids already stored; raises ConflictError on apply when any is.
    """
    key = _ops.entity_type_key(old)
    entities = [e for e in await scan_entities(runner, ns) if _ops.entity_type_key(e.type) == key]
    return (await _retype(runner, ns, entities, _ops._clean_text(old), new, apply))[0]


async def retype_entity(
    runner: GraphPrimitives,
    ns: str,
    eid: str,
    new: str,
    schema_check: _ops.SchemaCheck | None = None,
    apply: bool = True,
) -> RetypeResult:
    """Give one entity a new type and id, and move everything that references it to the new id, as a rename does.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param eid (str): the entity id.
    @param new (str): the new type, already validated.
    @param schema_check (SchemaCheck | None): checks the entity under its new type against the schema before the write.
    @param apply (bool): write the change; False only plans it, and raises the ConflictError the write would.
    @return (RetypeResult): the entity under its new id, its old id and type, what moved, and each moved id's new id.
    """
    eid = _ids.canonical_entity_id(eid)
    entity = await _ops.get_entity(runner, ns, eid)
    if entity is None:
        raise await _ops.missing_entity(runner, ns, eid)
    nid = f"{_ids.slug(new)}:{eid.split(':', 1)[1]}"
    if schema_check is not None:
        subject = EntityInput.model_construct(id=nid, type=new, name=entity.name, properties=entity.properties)
        await schema_check(runner, Extraction(entities=[subject]))
    moved, new_ids = await _retype(runner, ns, [entity], entity.type, new, apply)
    if moved.conflicts:
        raise ConflictError("Entity", moved.conflicts[0])
    result = RetypeResult(
        entity=await _ops.get_entity(runner, ns, nid) if apply else entity.model_copy(update={"id": nid, "type": new}),
        old_id=eid,
        old_type=entity.type,
        new_ids=new_ids,
        **moved.model_dump(include={"relations", "preferences", "decisions"}),
    )
    changed = (result.entity.id, result.entity.type) != (eid, entity.type)
    result.entity.outcome = "updated" if changed else "unchanged"
    return result


async def _retype(
    runner: GraphPrimitives, ns: str, entities: list[Entity], old: str, new: str, apply: bool
) -> tuple[RenameTypeResult, dict[str, str]]:
    """Give some entities a new type and id, and move everything that references them to the new ids.

    Each old entity is first marked with its new id, everything is written at its new id before the old one is deleted,
    and the old entities go last, so a run cut off part way leaves them for the next run to finish; the new id of a
    marked entity is that unfinished run, not a conflict. Another unfinished move of one of them is refused.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param entities (list[Entity]): the entities that change type.
    @param old (str): the type reported as renamed.
    @param new (str): the new type, already validated.
    @param apply (bool): write the change; False only plans it.
    @return (tuple[RenameTypeResult, dict[str, str]]): what moves, and the new ids already stored, with each moved
        relation, preference, and decision id to its new id; raises ConflictError on apply when a new id is stored.
    """
    await _ops._lock_nodes(runner, ns, L_ENTITY, [e.id for e in entities] if apply else [])
    renamed = {e.id: f"{_ids.slug(new)}:{e.id.split(':', 1)[1]}" for e in entities}
    for nid in renamed.values():
        _ops._require_id_size("entity", nid)
    moved = {eid: nid for eid, nid in renamed.items() if eid != nid}
    eids = list(moved)

    def swap(eid: str) -> str:
        return moved.get(eid, eid)

    edges = [
        e
        for side in ("from_in", "to_in")
        for e in await _ops._edges_into(runner, ns, L_ENTITY, L_ENTITY, side, eids)
        if _ops._is_relation_type(e["type"])
    ]
    edges = list({(e["props"]["id"], _ops._revision(e)): e for e in edges}.values())
    profiles = [_ids.profile_id(eid) for eid in eids]
    every = await _ops._paged(
        partial(runner.match_edges, ns, from_label=L_PROFILE, to_label=L_ENTITY), page=_ops._BATCH
    )
    prefs = [e for e in every if {e["from_id"], e["to_id"], e["props"].get("about_entity")} & {*profiles, *eids}]
    rids = _relation_ids(edges, moved, None)
    touching = await _ops._traces_touching_entities(runner, ns, eids)
    tids = {
        *touching,
        *await _ops._traces_touching_relations(runner, ns, [r for r, n in rids.items() if r != n]),
        *(
            e["from_id"]
            for e in await _ops._edges_into(runner, ns, L_TRACE, L_ENTITY, "to_in", eids, type=R_CONSIDERED)
        ),
    }
    pids = {e["props"]["id"]: _preference_id_after(e, swap) for e in prefs}
    dids = _decision_ids(await _ops.get_traces(runner, ns, sorted(tids)), swap)
    new_ids = dict(sorted({**rids, **pids, **dids}.items()))
    stored = await _ops._nodes_by_id(runner, ns, L_ENTITY, [e.id for e in entities])
    await _ops.require_finished(runner, ns, stored, {eid: ("retype_to", nid) for eid, nid in moved.items()})
    taken = await _ops._nodes_by_id(runner, ns, L_ENTITY, list(moved.values()))

    def own(eid: str, found: dict) -> bool:
        return stored[eid].get("retype_to") == found["id"] and stored[eid].get("move_id") == found.get("moved_in")

    begun = {eid: _ops.begin_move(stored[eid], "retype_to", nid) for eid, nid in moved.items()}
    gone = {eid: _ops.move_marks(stored[eid]) for eid in moved}
    result = RenameTypeResult(
        dry_run=not apply,
        old=old,
        new=new,
        entities=len(entities),
        relations=len(rids),
        preferences=len({e["props"]["id"] for e in prefs}),
        decisions=len(tids),
        conflicts=sorted(nid for eid, nid in moved.items() if nid in taken and not own(eid, taken[nid])),
    )
    if not apply:
        return result, new_ids
    if result.conflicts:
        raise ConflictError("Entity", result.conflicts[0])
    for e in entities:
        if e.id not in moved:
            await runner.remove_node_label(ns, L_ENTITY, e.id, e.type)
    rows = [
        (
            swap(e.id),
            encode_entity_props(
                ns=ns, **{**e.model_dump(exclude={"warnings", "outcome"}), "id": swap(e.id), "type": new}
            )
            | {k: v for k, v in _ops.property_history(stored[e.id]).items() if k not in gone.get(e.id, ())}
            | ({"moved_in": begun[e.id]["move_id"]} if e.id in begun else {}),
        )
        for e in entities
    ]
    await _ops._precheck_nodes(runner, ns, L_ENTITY, rows)
    await runner.upsert_nodes(ns, L_ENTITY, list(begun.items()))
    await runner.upsert_nodes(ns, L_ENTITY, rows, extra_label=new)
    rids = await move_relations(runner, ns, edges, moved)
    await _move_evidence(runner, ns, moved)
    for row in (await _ops._nodes_by_id(runner, ns, L_PROFILE, profiles)).values():
        await _ops._ensure_profile(runner, ns, swap(row["subject_entity"]), from_iso(row["created_at"]))
    rows = []
    for e in prefs:
        p, subject, value = e["props"], swap(e["props"]["subject_entity"]), swap(e["to_id"])
        props = {**p, "id": pids[p["id"]], "subject_entity": subject, "about_entity": swap(p.get("about_entity"))}
        rows.append((e["type"], _ids.profile_id(subject), value, props))
    for *_, props in rows:
        if props.get("invalidated_by") in pids:
            props["invalidated_by"] = pids[props["invalidated_by"]]
    await _ops.schedule(runner, ns, [props for *_, props in rows])
    await runner.create_edges(ns, L_PROFILE, L_ENTITY, rows)
    dids = await _move_traces(runner, ns, tids, swap, rids)
    await _move_evidence(runner, ns, {**pids, **dids})
    await _ops.rename_stated_refs(runner, ns, [*pids.values(), *dids.values()], moved)
    merges = await _ops._nodes_where(runner, ns, L_MERGE, "survivor_id", eids)
    await runner.upsert_nodes(ns, L_MERGE, [(m["id"], {**m, "survivor_id": swap(m["survivor_id"])}) for m in merges])
    await _move_merge_rewrites(runner, ns, moved, {"relation": rids, "preference": pids, "decision": dids})
    for did in sorted(d for d in tids if dids.get(d) != d):
        await _ops._delete_moved_trace(runner, ns, did, touching.get(did, ()))
    await _ops.clear_pending_tombstones(runner, ns, "entity", {e.id: e.created_at for e in entities if e.id in moved})
    await _ops.clear_pending_tombstones(
        runner, ns, "relation", {rid: at for rid, at in _ops._first_created(edges).items() if rids.get(rid) != rid}
    )
    for eid in eids:
        for rtype in sorted({e["type"] for e in edges}):
            await runner.delete_edges_touching_by_type(ns, L_ENTITY, eid, rtype)
    await _move_traces(runner, ns, await _ops._traces_touching_entities(runner, ns, eids), swap, rids)
    await runner.delete_nodes(ns, L_PROFILE, profiles)
    await _ops.delete_entity_nodes(runner, ns, eids)
    return result, new_ids


def _preference_id_after(edge: dict, swap: Callable[[Any], Any]) -> str:
    """The id a preference takes when its entities move: derived again when it was derived, else kept.

    @param edge (dict): the preference edge.
    @param swap (Callable[[Any], Any]): each entity id to its new id.
    @return (str): its new id.
    """
    p, stance = edge["props"], preference_stance_of(edge["type"])
    if p["id"] != _ids.preference_id(p["subject_entity"], stance, p["key"], edge["to_id"]):
        return p["id"]
    return _ids.preference_id(swap(p["subject_entity"]), stance, p["key"], swap(edge["to_id"]))


def _decision_ids(traces: Iterable[DecisionTrace], swap: Callable[[Any], Any]) -> dict[str, str]:
    """The id each decision takes when its actor moves: derived again when it was derived, else kept.

    @param traces (Iterable[DecisionTrace]): the decisions.
    @param swap (Callable[[Any], Any]): each entity id to its new id.
    @return (dict[str, str]): each decision id to its new id.
    """
    return {
        d.id: _ids.decision_id(swap(d.actor_entity), d.title)
        if d.id == _ids.decision_id(d.actor_entity, d.title)
        else d.id
        for d in traces
    }


async def _move_traces(
    runner: GraphPrimitives, ns: str, tids: Iterable[str], swap: Callable[[Any], Any], rids: Mapping[str, str]
) -> dict[str, str]:
    """Write some decisions at their new ids with their references moved, rereading each step's relation ends.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param tids (Iterable[str]): the decision ids.
    @param swap (Callable[[Any], Any]): each entity id to its new id.
    @param rids (Mapping[str, str]): each moved relation id to its new id.
    @return (dict[str, str]): each decision id to its new id.
    """
    traces = await _ops.get_traces(runner, ns, sorted(tids))
    dids = _decision_ids(traces, swap)
    for d in traces:
        await _ops.upsert_trace(
            runner,
            ns,
            tid=dids[d.id],
            step_rel_ids=[rids.get(s.relation_id, s.relation_id) for s in d.steps],
            actor_entity=swap(d.actor_entity),
            outcome_entity=swap(d.outcome_entity),
            alternative_entities=[swap(a) for a in d.alternative_entities],
            created_at=d.created_at,
            updated_at=d.updated_at,
            status_history=d.status_history,
            **d.model_dump(include={"title", "summary", "rationale", "status", "event_time"}),
        )
    return dids


def _moved_rewrite(rw: dict, ents: Mapping[str, str], ids: Mapping[str, Mapping[str, str]]) -> dict:
    """A merge rewrite pointed at the new ids of what a retype moved: its object, and what that object references.

    The original keeps its entity ids, which unmerge reads back through the rewritten ones once they are gone.

    @param rw (dict): the rewrite as stored.
    @param ents (Mapping[str, str]): each entity id that changes to its new id.
    @param ids (Mapping[str, Mapping[str, str]]): each moved relation, preference, and decision id by kind.
    @return (dict): the rewrite at its new ids.
    """
    rids, own = ids["relation"], ids[rw["kind"]]
    out = {k: ents.get(v, v) if k.endswith("_entity") else v for k, v in rw["rewritten"].items()}
    out["id"] = own.get(out.get("id"), out.get("id"))
    if "alternative_entities" in out:
        out["alternative_entities"] = [ents.get(a, a) for a in out["alternative_entities"]]
    original = rw["original"]
    if "steps" in out:
        out["steps"] = [rids.get(s, s) for s in out["steps"]]
        original = {**original, "steps": [rids.get(s, s) for s in original.get("steps", [])]}
    return {**rw, "id": own.get(rw["id"], rw["id"]), "original": original, "rewritten": out}


async def _move_merge_rewrites(
    runner: GraphPrimitives, ns: str, ents: Mapping[str, str], ids: Mapping[str, Mapping[str, str]]
) -> None:
    """Point the rewrites of every live merge at the new ids of what a retype moved, so an unmerge undoes them there.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param ents (Mapping[str, str]): each entity id that changes to its new id.
    @param ids (Mapping[str, Mapping[str, str]]): each moved relation, preference, and decision id by kind.
    @return (None): nothing.
    """
    wanted = [
        _ids.merge_entry_id(m["id"], "rewrite", seq)
        for m in await scan_live_merges(runner, ns)
        for seq in range(int(m.get("rewrite_entries") or 0))
    ]
    rows = []
    for row in (await _ops._nodes_by_id(runner, ns, L_MERGE_ENTRY, wanted)).values():
        value = _dumps(_moved_rewrite(_stored_json(row, "value_json", {}, dict), ents, ids))
        if value != row["value_json"]:
            rows.append((row["id"], {**row, "value_json": value}))
    await _ops._precheck_nodes(runner, ns, L_MERGE_ENTRY, rows)
    if rows:
        await runner.upsert_nodes(ns, L_MERGE_ENTRY, rows)


async def rename_relation_type(runner: GraphPrimitives, ns: str, old: str, new: str, apply: bool) -> RenameTypeResult:
    """Give every relation of one type, with every version, a new type, deriving its id again when it was derived.

    Evidence, decision steps, and the relations each one retired follow the new ids before the old versions are
    deleted, so a run cut off part way leaves them for the next run to finish. Nothing is written when a new id is
    already stored by another relation.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param old (str): the relation type to rename, in any spelling normalize_rel_type accepts.
    @param new (str): the new relation type, already normalized and validated.
    @param apply (bool): write the rename; False only plans it.
    @return (RenameTypeResult): what moves, and the new ids already stored; raises ConflictError on apply when any is.
    """
    rtype = normalize_rel_type(old)
    if rtype == new:
        return RenameTypeResult(dry_run=not apply, old=rtype, new=new)
    fetch = partial(runner.match_edges, ns, from_label=L_ENTITY, to_label=L_ENTITY, type=rtype)
    edges = await _ops._paged(fetch, page=_ops._BATCH)
    await _ops._lock_nodes(runner, ns, L_ENTITY, sorted({e["from_id"] for e in edges}) if apply else [])
    rids = _relation_ids(edges, {}, new)
    changed = [rid for rid, nid in rids.items() if rid != nid]
    tids = await _ops._traces_touching_relations(runner, ns, changed)
    conflicts = await _taken_relations(runner, ns, _moved_rows(edges, {}, new, rids), {rids[rid] for rid in changed})
    result = RenameTypeResult(
        dry_run=not apply, old=rtype, new=new, relations=len(rids), decisions=len(tids), conflicts=conflicts
    )
    if not apply:
        return result
    if conflicts:
        raise ConflictError("Relation", conflicts[0])
    await _ops._repoint_steps(
        runner, ns, tids, await move_relations(runner, ns, edges, {}, new), preserve_timestamp=True
    )
    await _ops.clear_pending_tombstones(
        runner, ns, "relation", {rid: at for rid, at in _ops._first_created(edges).items() if rid in changed}
    )
    for source in sorted({e["from_id"] for e in edges}):
        await runner.delete_edges_touching_by_type(ns, L_ENTITY, source, rtype)
    return result


async def _taken_relations(
    runner: GraphPrimitives, ns: str, rows: list[tuple[str, str, str, dict]], ids: set[str]
) -> list[str]:
    """The ids among some new relation ids that hold a stored version other than the rows a move writes there.

    A version a move already wrote is the move's own unfinished run, not a conflict.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param rows (list[tuple[str, str, str, dict]]): the rows the move writes, as create_edges takes them.
    @param ids (set[str]): the new ids to check.
    @return (list[str]): the ids taken by another relation, sorted.
    """
    planned = [row for row in rows if row[3]["id"] in ids]

    def ours(edge: dict) -> bool:
        ends = (edge["type"], edge["from_id"], edge["to_id"])
        return any(ends == row[:3] and _ops._json_equal(edge["props"], row[3]) for row in planned)

    stored = await _ops._relation_versions(runner, ns, sorted(ids))
    return sorted(rid for rid, versions in stored.items() if not all(map(ours, versions)))


def referenced(
    relations: list[Relation], preferences: list[Preference], decisions: list[DecisionTrace], merged: Iterable[str]
) -> set[str]:
    """Collect the entity ids that current relations, current preferences, decisions, and live merges reference.

    @param relations (list[Relation]): every current relation.
    @param preferences (list[Preference]): every current preference.
    @param decisions (list[DecisionTrace]): every decision.
    @param merged (Iterable[str]): the entity ids a live merge record references.
    @return (set[str]): the referenced entity ids.
    """
    used = {*merged, *(eid for r in relations for eid in (r.from_entity, r.to_entity))}
    used.update(eid for p in preferences for eid in (p.subject_entity, p.value_entity, p.about_entity) if eid)
    for d in decisions:
        used.update(eid for eid in (d.actor_entity, d.outcome_entity, *d.alternative_entities) if eid)
        used.update(eid for step in d.steps for eid in (step.from_entity, step.to_entity))
    return used


def lint(
    entities: list[Entity],
    relations: list[Relation],
    preferences: list[Preference],
    decisions: list[DecisionTrace],
    supported: set[str],
    schema: Schema | None,
    merged: Iterable[str] = (),
) -> list[LintIssue]:
    """Find what makes a graph a weak source of answers, without changing it.

    orphan_entity: an entity no current relation, preference, decision, or live merge record references; a merge
    survivor is kept off it, since deleting it would delete the merge and lose its unmerge. unsupported_fact: a current
    relation with no evidence record. stale_decision_step: a decision with a step whose relation is no longer
    current. type_off_schema: with a schema, an entity other than a placeholder, or a relation, whose type it does not
    declare. missing_required_property, property_type_mismatch, property_rule_violation, undeclared_property,
    endpoint_type_violation, and cardinality_violation: with a schema, a stored entity or current relation that the
    insert warning of that code would name, counting current relations against max_count only. unresolved_placeholder:
    a placeholder entity that no insert has filled in yet.

    @param entities (list[Entity]): every entity.
    @param relations (list[Relation]): every current relation.
    @param preferences (list[Preference]): every current preference.
    @param decisions (list[DecisionTrace]): every decision.
    @param supported (set[str]): the ids that have at least one evidence record.
    @param schema (Schema | None): the schema, or None to skip the schema checks.
    @param merged (Iterable[str]): the entity ids a live merge record references.
    @return (list[LintIssue]): each problem found, with its count and the first ids in id order.
    """
    used = referenced(relations, preferences, decisions, merged)
    current = {r.id for r in relations}
    found = {
        "orphan_entity": [e.id for e in entities if e.id not in used],
        "unsupported_fact": [r.id for r in relations if r.id not in supported],
        "stale_decision_step": [d.id for d in decisions if any(s.relation_id not in current for s in d.steps)],
        "type_off_schema": [],
    }
    if schema is not None:
        names = {t.name for t in schema.entities}
        declared = _relation_index(schema)
        found["type_off_schema"] = [
            *(e.id for e in entities if not e.placeholder and canonical_entity_type(e.type, schema) not in names),
            *(r.id for r in relations if normalize_rel_type(canonical_relation_type(r.type, schema)) not in declared),
        ]
        found.update(schema_violations(entities, relations, schema))
    found["unresolved_placeholder"] = [e.id for e in entities if e.placeholder]
    return _issues(found)


def _issues(found: Mapping[str, list[str]]) -> list[LintIssue]:
    """Turn each lint code's findings into an issue with its severity, their count and the first five in order.

    @param found (Mapping[str, list[str]]): each lint code with what it found.
    @return (list[LintIssue]): the issues, in code order, empty ones skipped.
    """
    return [
        LintIssue(code=code, severity=_LINT_SEVERITY[code], count=len(ids), sample=sorted(ids)[:_LINT_SAMPLE])
        for code, ids in found.items()
        if ids
    ]


def _by_type(types: Iterable[str]) -> dict[str, int]:
    """Count items by type, keys sorted.

    @param types (Iterable[str]): the type of each entity or relation.
    @return (dict[str, int]): each type with its count, in type order.
    """
    return dict(sorted(Counter(types).items()))


def _entity_types(entities: list[Entity]) -> list[str]:
    """The type of each entity, a placeholder's spelled as a stored entity of the same type, ignoring case, spells it.

    @param entities (list[Entity]): the entities.
    @return (list[str]): their types, in order.
    """
    spelled: dict[str, str] = {}
    for e in entities:
        if not e.placeholder:
            spelled.setdefault(_ops.entity_type_key(e.type), e.type)
    return [spelled.get(_ops.entity_type_key(e.type), e.type) if e.placeholder else e.type for e in entities]


async def inspect(runner: GraphPrimitives, ns: str, schema: Schema | None) -> tuple[dict[str, Any], list[LintIssue]]:
    """Count what a namespace holds and lint it, reading every item a page at a time.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param schema (Schema | None): the schema to check types against, or None.
    @return (tuple[dict[str, Any], list[LintIssue]]): the counts of entities, current relations, current
        preferences, decisions, and sources with a version not replaced, entities and current relations by type, and the
        lint issues.
    """
    at = await _ops.read_at(runner, ns)
    entities = await scan_entities(runner, ns)
    relations = await scan_relations(runner, ns, at)
    preferences = await _ops.preferences_as_of(runner, ns, at)
    traces = _ops.scan_nodes(runner, ns, L_TRACE)
    decisions = [d async for rows in traces for d in await _ops.decode_traces(runner, ns, rows)]
    cutoff = at.valid if at is not None else _ops.now()
    in_effect = [
        d
        for d in decisions
        if _ops.effective_time(d) <= cutoff and (at is None or _ops._known_by(d.created_at, at.known))
    ]
    sources = [row async for rows in _ops.scan_nodes(runner, ns, L_SOURCE) for row in rows]
    versions = [row async for rows in _ops.scan_nodes(runner, ns, L_SOURCE_VERSION) for row in rows]
    live = {row["source_id"] for row in versions if row.get("replaced_by") is None}
    evidence = [row async for rows in _ops.scan_nodes(runner, ns, L_EVIDENCE) for row in rows]
    counts = {
        "entities": len(entities),
        "relations": len(relations),
        "preferences": len(preferences),
        "decisions": len(in_effect),
        "sources": sum(row["source_id"] in live for row in sources),
        "entity_types": _by_type(_entity_types(entities)),
        "relation_types": _by_type(r.type for r in relations),
    }
    supported = {row["target_id"] for row in evidence if not _ops.is_hand(row)}
    merged = {m[side] for m in await scan_live_merges(runner, ns) for side in ("survivor_id", "absorbed_id")}
    return counts, lint(entities, relations, preferences, decisions, supported, schema, merged)


async def index_lint(runner: GraphPrimitives) -> list[LintIssue]:
    """Lint a store's name lookups: display columns that have no pg_trgm index, for a store that reports them.

    @param runner (GraphPrimitives): graph runner.
    @return (list[LintIssue]): a missing_trgm_index issue whose sample holds the CREATE INDEX statements, or none.
    """
    missing = getattr(runner, "missing_name_indexes", None)
    statements = [] if missing is None else await missing()
    return _issues({"missing_trgm_index": statements})


async def namespace_lint(runner: GraphPrimitives, ns: str) -> list[LintIssue]:
    """Lint an empty namespace: the namespaces holding data whose names differ from it only by case or separators.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): the namespace.
    @return (list[LintIssue]): a similar_namespace issue whose sample holds their names, or none.
    """
    return _issues({"similar_namespace": _ops.similar_namespaces(ns, await _ops.list_namespaces(runner))})


async def migrate_attributes(
    runner: GraphPrimitives,
    ns: str,
    type: str,
    action: str,
    from_key: str | None,
    to_key: str | None,
    key: str | None,
    value: object,
    apply: bool,
    canonical: Callable[[str], str] | None = None,
    schema_check: _ops.SchemaCheck | None = None,
) -> MigrateAttributesResult:
    """Rename, drop, or default one property key on every entity of a type, checking the result against the schema.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @param type (str): the type key to match, as entity_type_key gives it.
    @param action (str): "rename", "drop", or "default".
    @param from_key (str | None): the key rename moves.
    @param to_key (str | None): the key rename moves it to.
    @param key (str | None): the key drop removes or default sets.
    @param value (object): the value default sets.
    @param apply (bool): write the change; False only plans it.
    @param canonical (Callable[[str], str] | None): maps a stored type to its schema type name, as entities.list does.
    @param schema_check (SchemaCheck | None): checks the changed entities against the schema, counting only new
        violations.
    @return (MigrateAttributesResult): what changes, raising ConflictError on apply when a rename target is taken.
    """
    result = MigrateAttributesResult(dry_run=not apply)
    planned = []
    subjects: list[EntityInput] = []
    befores: list[EntityInput] = []
    for entity in await scan_entities(runner, ns):
        if _ops.entity_type_key(entity.type, canonical) != type:
            continue
        if apply:
            await runner.lock_node(ns, L_ENTITY, entity.id)
            stored = await runner.get_node(ns, L_ENTITY, entity.id)
            entity = decode_entity(stored) if stored else None
            if entity is None or _ops.entity_type_key(entity.type, canonical) != type:
                continue
        props = entity.properties
        updates = {}
        removes = []
        if action == "rename":
            if from_key not in props:
                continue
            if to_key in props:
                result.conflicts.append(entity.id)
                continue
            updates[to_key] = props[from_key]
            removes.append(from_key)
        elif action == "drop":
            if key not in props:
                continue
            removes.append(key)
        else:
            if key in props:
                continue
            updates[key] = value
        result.entities += 1
        properties = {k: v for k, v in props.items() if k not in removes} | updates
        subjects.append(
            EntityInput.model_construct(id=entity.id, type=entity.type, name=entity.name, properties=properties)
        )
        befores.append(EntityInput.model_construct(id=entity.id, type=entity.type, name=entity.name, properties=props))
        if apply:
            fields = entity.model_dump(exclude={"warnings", "outcome"})
            fields["properties"] = properties
            fields["updated_at"] = _ops.now()
            encoded = encode_entity_props(ns=ns, **fields) | _ops.property_history(
                stored, fields["properties"], fields["updated_at"]
            )
            planned.append((entity.id, updates, removes, encoded, entity.type))
    result.conflicts.sort()
    if schema_check is not None and subjects:
        await schema_check(runner, Extraction(entities=subjects), Extraction(entities=befores))
    if not apply:
        return result
    if result.conflicts:
        taken = result.conflicts[0]
        raise ConflictError(
            "Entity",
            taken,
            f"cannot rename property {from_key!r} to {to_key!r}: entity {taken!r} already has {to_key!r}",
        )
    await _ops._precheck_nodes(runner, ns, L_ENTITY, [(eid, encoded) for eid, _, _, encoded, _ in planned])
    if action == "rename" and from_key is not None and to_key is not None:
        await _ops.rename_stated(runner, ns, [eid for eid, *_ in planned], from_key, to_key)
    else:
        await _ops.edit_hand(runner, ns, {e: {"properties": u, "remove_properties": x} for e, u, x, *_ in planned})
    for eid, updates, removes, encoded, etype in planned:
        await _ops.preserve_entity_writes(runner, ns, [(eid, {"properties": updates, "remove_properties": removes})])
        await runner.upsert_node(ns, L_ENTITY, eid, encoded, extra_label=etype)
    return result
