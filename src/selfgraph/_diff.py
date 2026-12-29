from __future__ import annotations

import json
from bisect import bisect_right
from collections.abc import AsyncIterator, Callable, Iterable
from datetime import datetime
from typing import Any

from . import _ops
from ._serde import (
    L_ENTITY,
    L_MERGE,
    L_PROFILE,
    L_SOURCE_VERSION,
    L_TOMBSTONE,
    L_TRACE,
    _loads,
    _stored_json,
    aware,
    decode_entity,
    decode_relation,
    decode_source_version,
    decode_tombstone,
    from_iso,
    to_iso,
)
from .models import (
    TIMELINE_CHANGES,
    Certification,
    DecisionTrace,
    Entity,
    EntityUpdate,
    GraphDiff,
    Preference,
    PropertyChange,
    Relation,
    RevisedPreference,
    RevisedRelation,
    TimelineEvent,
)
from .protocols import GraphPrimitives
from .resolution import decode_merges
from .resources._common import cursor_json, cursor_text, encode_cursor

_RANK = {change: i for i, change in enumerate(TIMELINE_CHANGES)}


def _nodes(runner: GraphPrimitives, ns: str, label: str) -> AsyncIterator[list[dict[str, Any]]]:
    """Page through every node of one label in id order.

    @param runner (GraphPrimitives): the graph runner.
    @param ns (str): the namespace.
    @param label (str): the node label.
    @return (AsyncIterator[list[dict[str, Any]]]): each non-empty page of node properties.
    """
    return _ops.scan_nodes(runner, ns, label)


def _own(relation: Relation) -> list[Certification]:
    """The certifications made on or after this relation version was written, not copied from an earlier version.

    @param relation (Relation): the relation version.
    @return (list[Certification]): its own certifications.
    """
    return [c for c in relation.certifications if aware(relation.created_at) <= aware(c.at)]


def property_changes(old: dict[str, Any], new: dict[str, Any]) -> dict[str, PropertyChange]:
    """The property keys whose values differ between two sets of properties, with the old and new value of each.

    @param old (dict[str, Any]): the properties before.
    @param new (dict[str, Any]): the properties after.
    @return (dict[str, PropertyChange]): the changed keys in sorted order.
    """
    keys = sorted(set(old) | set(new))
    return {
        k: PropertyChange(old=old.get(k), new=new.get(k))
        for k in keys
        if k not in old or k not in new or not _ops._json_equal(old[k], new[k])
    }


def _revised(versions: list[Any], properties: dict[tuple[str, int], dict[str, Any]]) -> None:
    """Set each revised version's changes from the properties of its previous revision, None when it is not stored.

    @param versions (list[Any]): the revised relation or preference versions.
    @param properties (dict[tuple[str, int], dict[str, Any]]): the properties of every version read, by id and
        revision.
    @return (None): nothing.
    """
    for version in versions:
        before = properties.get((version.id, version.revision - 1))
        version.changes = None if before is None else property_changes(before, version.properties)


def _entity_updates(
    entity: Entity, row: dict[str, Any], within: Callable[[datetime | None], bool]
) -> list[EntityUpdate]:
    """The property edits of one entity written in the window, read from its stored property history.

    @param entity (Entity): the entity as stored now.
    @param row (dict[str, Any]): its stored node properties.
    @param within (Callable[[datetime | None], bool]): whether a known time falls in the window.
    @return (list[EntityUpdate]): one update per edit in the window, oldest first.
    """
    history = [h for h in _stored_json(row, "history_json", [], list) if isinstance(h, dict)]
    states = [h.get("properties") or {} for h in history] + [entity.properties]
    updates = []
    for i, h in enumerate(history):
        at = from_iso(h.get("until"))
        if at is not None and within(at):
            changes = property_changes(states[i], states[i + 1])
            updates.append(EntityUpdate(id=entity.id, type=entity.type, name=entity.name, at=at, changes=changes))
    return updates


def _retire(
    retired: dict[tuple[str, datetime], Any], version: Relation | Preference, within: Callable[[datetime | None], bool]
) -> None:
    """Keep a version retired in the window, one per id and retirement time, the newest revision winning.

    @param retired (dict[tuple[str, datetime], Any]): the retired versions found so far, by id and retirement time.
    @param version (Relation | Preference): the relation or preference version.
    @param within (Callable[[datetime | None], bool]): whether a known time falls in the window.
    @return (None): nothing.
    """
    ended = version.invalidated_known_at
    if within(ended) and aware(version.created_at) <= aware(ended):
        key = (version.id, ended)
        previous = retired.get(key)
        if previous is None or previous.revision < version.revision:
            retired[key] = version


def _by_retirement(retired: dict[tuple[str, datetime], Any]) -> list[Any]:
    """The retired versions sorted by id and retirement time.

    @param retired (dict[tuple[str, datetime], Any]): the retired versions by id and retirement time.
    @return (list[Any]): the versions in order.
    """
    return sorted(retired.values(), key=lambda v: (v.id, aware(v.invalidated_known_at)))


def _relation(
    relation: Relation,
    within: Callable[[datetime | None], bool],
    result: GraphDiff,
    retired: dict[tuple[str, datetime], Relation],
) -> None:
    """Add one relation version to the lists it was written, retired, certified, or uncertified in.

    @param relation (Relation): the relation version, stored or kept by its tombstone.
    @param within (Callable[[datetime | None], bool]): whether a known time falls in the window.
    @param result (GraphDiff): the diff to fill.
    @param retired (dict[tuple[str, datetime], Relation]): the retired versions found so far.
    @return (None): nothing.
    """
    if within(relation.created_at):
        if relation.revision == 1:
            result.relations_added.append(relation)
        else:
            result.relations_revised.append(RevisedRelation(**dict(relation)))
    _retire(retired, relation, within)
    own = _own(relation)
    if any(within(c.at) for c in own):
        result.relations_certified.append(relation)
    if any(within(c.until) for c in own):
        result.relations_uncertified.append(relation)


async def _relations(
    runner: GraphPrimitives, ns: str, within: Callable[[datetime | None], bool], result: GraphDiff
) -> None:
    """Add the entity and relation changes in the window, the versions a relation tombstone keeps included.

    A tombstone whose target is still stored and was first written before it belongs to a delete that was cut off, so
    the diff leaves it out until the delete is retried.

    @param runner (GraphPrimitives): the graph runner.
    @param ns (str): the namespace.
    @param within (Callable[[datetime | None], bool]): whether a known time falls in the window.
    @param result (GraphDiff): the diff to fill.
    @return (None): nothing.
    """
    retired: dict[tuple[str, datetime], Relation] = {}
    written: dict[str, datetime] = {}
    stored: dict[tuple[str, int], dict[str, Any]] = {}
    async for page in _nodes(runner, ns, L_ENTITY):
        for row in page:
            entity = decode_entity(row)
            written[entity.id] = aware(entity.created_at)
            if within(entity.created_at):
                result.entities_created.append(entity)
            result.entities_updated += _entity_updates(entity, row, within)
        for row in await _ops._edges_into(runner, ns, L_ENTITY, L_ENTITY, "from_in", [row["id"] for row in page]):
            relation = _ops._relation_of(row)
            stored[(relation.id, relation.revision)] = relation.properties
            written[relation.id] = min(written.get(relation.id, aware(relation.created_at)), aware(relation.created_at))
            _relation(relation, within, result, retired)
    _revised(result.relations_revised, stored)
    async for page in _nodes(runner, ns, L_TOMBSTONE):
        for row in page:
            tombstone = decode_tombstone(row)
            if tombstone.id in written and aware(tombstone.deleted_at) >= written[tombstone.id]:
                continue
            if within(tombstone.deleted_at):
                target = result.entities_deleted if tombstone.kind == "entity" else result.relations_deleted
                target.append(tombstone)
            first, deleted = len(result.relations_revised), {}
            for props in _loads(row.get("versions_json"), []):
                ends = {"from_entity": row["from_entity"], "to_entity": row["to_entity"], "type": tombstone.type}
                relation = decode_relation(props, **ends)
                deleted[(relation.id, relation.revision)] = relation.properties
                _relation(relation, within, result, retired)
            _revised(result.relations_revised[first:], deleted)
    result.relations_retired = _by_retirement(retired)


async def graph_diff(runner: GraphPrimitives, ns: str, since: datetime, until: datetime) -> GraphDiff:
    """Read the history stored in the known-time window (since, until], one list per kind and change.

    @param runner (GraphPrimitives): the graph runner.
    @param ns (str): the namespace.
    @param since (datetime): exclusive lower bound.
    @param until (datetime): inclusive upper bound.
    @return (GraphDiff): changes in deterministic id and revision order.
    """
    result = GraphDiff(since=since, until=until)

    def within(stamp: datetime | None) -> bool:
        return stamp is not None and since < aware(stamp) <= until

    await _relations(runner, ns, within, result)
    retired: dict[tuple[str, datetime], Any] = {}
    properties: dict[tuple[str, int], dict[str, Any]] = {}
    async for page in _nodes(runner, ns, L_PROFILE):
        for row in await _ops._edges_into(runner, ns, L_PROFILE, L_ENTITY, "from_in", [row["id"] for row in page]):
            preference = _ops._preference_of(row)
            properties[(preference.id, preference.revision)] = preference.properties
            if within(preference.created_at):
                if preference.revision == 1:
                    result.preferences_added.append(preference)
                else:
                    result.preferences_revised.append(RevisedPreference(**dict(preference)))
            _retire(retired, preference, within)
    result.preferences_retired = _by_retirement(retired)
    _revised(result.preferences_revised, properties)
    async for page in _nodes(runner, ns, L_TRACE):
        rows = [row for row in page if within(from_iso(row["created_at"])) or within(from_iso(row["updated_at"]))]
        for trace in await _ops.decode_traces(runner, ns, rows):
            if within(trace.created_at):
                result.decisions_created.append(trace)
            if trace.updated_at > trace.created_at and within(trace.updated_at):
                result.decisions_updated.append(trace)
    async for page in _nodes(runner, ns, L_MERGE):
        rows = [row for row in page if within(from_iso(row["created_at"])) or within(from_iso(row.get("reverted_at")))]
        for record in await decode_merges(runner, ns, rows):
            if within(record.created_at):
                result.entities_merged.append(record)
            if within(record.reverted_at):
                result.entities_unmerged.append(record)
    async for page in _nodes(runner, ns, L_SOURCE_VERSION):
        result.source_versions_added += [v for v in map(decode_source_version, page) if within(v.created_at)]
    for versions in (
        result.relations_added,
        result.relations_revised,
        result.relations_certified,
        result.relations_uncertified,
        result.preferences_added,
        result.preferences_revised,
    ):
        versions.sort(key=lambda v: (v.id, v.revision))
    result.entities_created.sort(key=lambda e: e.id)
    result.entities_updated.sort(key=lambda u: (u.id, aware(u.at)))
    for tombstones in (result.entities_deleted, result.relations_deleted):
        tombstones.sort(key=lambda t: (t.id, aware(t.deleted_at)))
    return result


def about_entity(result: GraphDiff, entity_id: str) -> GraphDiff:
    """Keep only the changes in a diff that involve one entity, dropping source versions, which name no entity.

    @param result (GraphDiff): the diff of the whole namespace, filtered in place.
    @param entity_id (str): the canonical entity id.
    @return (GraphDiff): the same diff, holding only the entity's own creation, edits, and delete and the relations,
        preferences, decisions, and merges that name it.
    """
    result.entities_created = [e for e in result.entities_created if e.id == entity_id]
    result.entities_updated = [u for u in result.entities_updated if u.id == entity_id]
    result.entities_deleted = [t for t in result.entities_deleted if t.id == entity_id]
    result.relations_deleted = [t for t in result.relations_deleted if entity_id in (t.from_entity, t.to_entity)]
    for name in ("added", "retired", "revised", "certified", "uncertified"):
        key = f"relations_{name}"
        setattr(result, key, [r for r in getattr(result, key) if entity_id in (r.from_entity, r.to_entity)])
    for name in ("added", "retired", "revised"):
        key = f"preferences_{name}"
        named = [p for p in getattr(result, key) if entity_id in (p.subject_entity, p.value_entity, p.about_entity)]
        setattr(result, key, named)
    for name in ("created", "updated"):
        key = f"decisions_{name}"
        setattr(result, key, [d for d in getattr(result, key) if entity_id in _decision_entities(d)])
    for name in ("merged", "unmerged"):
        key = f"entities_{name}"
        setattr(result, key, [m for m in getattr(result, key) if entity_id in (m.survivor_id, m.absorbed_id)])
    result.source_versions_added = []
    return result


def _decision_entities(trace: DecisionTrace) -> set[str | None]:
    """The entities a decision trace names: its actor, outcome, alternatives, and the endpoints of its steps.

    @param trace (DecisionTrace): the decision trace.
    @return (set[str | None]): the entity ids, with None for an unset actor or outcome.
    """
    steps = {eid for step in trace.steps for eid in (step.from_entity, step.to_entity)}
    return {trace.actor_entity, trace.outcome_entity, *trace.alternative_entities, *steps}


def timeline(diff: GraphDiff) -> list[TimelineEvent]:
    """The changes of a diff as one list of events, at the known time that put each in the window.

    @param diff (GraphDiff): the diff, whole or scoped to one entity.
    @return (list[TimelineEvent]): one event per list entry, ordered by time, then by TIMELINE_CHANGES, id, and
        revision.
    """

    def first(stamps: Iterable[datetime | None]) -> datetime | None:
        return min((aware(s) for s in stamps if s is not None and diff.since < aware(s) <= diff.until), default=None)

    def timed(records: list[Any], at: Callable[[Any], datetime | None]) -> list[tuple[datetime | None, Any]]:
        return [(at(record), record) for record in records]

    when = {
        "entity_created": timed(diff.entities_created, lambda e: e.created_at),
        "entity_updated": timed(diff.entities_updated, lambda u: u.at),
        "relation_added": timed(diff.relations_added, lambda r: r.created_at),
        "relation_revised": timed(diff.relations_revised, lambda r: r.created_at),
        "relation_retired": timed(diff.relations_retired, lambda r: r.invalidated_known_at),
        "relation_certified": timed(diff.relations_certified, lambda r: first(c.at for c in _own(r))),
        "relation_uncertified": timed(diff.relations_uncertified, lambda r: first(c.until for c in _own(r))),
        "preference_added": timed(diff.preferences_added, lambda p: p.created_at),
        "preference_revised": timed(diff.preferences_revised, lambda p: p.created_at),
        "preference_retired": timed(diff.preferences_retired, lambda p: p.invalidated_known_at),
        "decision_created": timed(diff.decisions_created, lambda d: d.created_at),
        "decision_updated": timed(diff.decisions_updated, lambda d: d.updated_at),
        "entity_merged": timed(diff.entities_merged, lambda m: m.created_at),
        "entity_unmerged": timed(diff.entities_unmerged, lambda m: m.reverted_at),
        "source_version_added": timed(diff.source_versions_added, lambda v: v.created_at),
        "entity_deleted": timed(diff.entities_deleted, lambda t: t.deleted_at),
        "relation_deleted": timed(diff.relations_deleted, lambda t: t.deleted_at),
    }
    events = [
        TimelineEvent(at=at, change=change, record=record) for change in TIMELINE_CHANGES for at, record in when[change]
    ]
    events.sort(key=_key)
    return events


def timeline_view(diff: GraphDiff) -> dict[str, Any]:
    """A diff as one time-ordered list of events, the shape graph_diff returns with timeline.

    @param diff (GraphDiff): the diff or one page of it.
    @return (dict[str, Any]): since, until, events, limitations, limitation_codes, and next_cursor.
    """
    return {
        "since": diff.since,
        "until": diff.until,
        "events": timeline(diff),
        "limitations": diff.limitations,
        "limitation_codes": diff.limitation_codes,
        "next_cursor": diff.next_cursor,
    }


def _key(event: TimelineEvent) -> tuple[datetime, int, str, int]:
    """The timeline order of one event: its time, then its change kind, record id, and revision.

    @param event (TimelineEvent): the event.
    @return (tuple[datetime, int, str, int]): the sort key.
    """
    return aware(event.at), _RANK[event.change], event.record.id, getattr(event.record, "revision", 0)


def _field(change: str) -> str:
    """The GraphDiff list that holds one change kind, e.g. entities_created for entity_created.

    @param change (str): the change kind.
    @return (str): the list's field name.
    """
    noun, _, verb = change.rpartition("_")
    return f"{noun[:-1]}ies_{verb}" if noun.endswith("y") else f"{noun}s_{verb}"


def _is_iso(value: object) -> bool:
    """Whether a cursor field is a UTC time in the exact form the cursor writes.

    @param value (object): the field.
    @return (bool): True for canonical ISO text.
    """
    try:
        return isinstance(value, str) and to_iso(from_iso(value)) == value
    except ValueError:
        return False


def decode_diff_cursor(
    cursor: str | None, since: datetime | None, until: datetime | None, entity: str | None
) -> tuple[datetime, datetime, tuple[datetime, int, str, int]] | None:
    """Decode a diff cursor, requiring the same entity, and the same since and until when they are given.

    @param cursor (str | None): the next_cursor of a previous page, or None to start.
    @param since (datetime | None): the window's exclusive lower bound, or None to take the cursor's.
    @param until (datetime | None): the window's inclusive upper bound, or None to take the cursor's.
    @param entity (str | None): the canonical entity id the diff is scoped to, or None.
    @return (tuple[datetime, datetime, tuple[datetime, int, str, int]] | None): the cursor's since and until and
        the timeline key of the last change it covered, or None to start.
    """

    def valid(text: str) -> bool:
        try:
            value = json.loads(text)
        except (ValueError, RecursionError):
            return False
        if not isinstance(value, list) or len(value) != 7 or cursor_json(value) != text:
            return False
        start, end, eid, at, change, rid, revision = value
        return (
            _is_iso(start)
            and (since is None or start == to_iso(since))
            and eid == entity
            and _is_iso(end)
            and (until is None or end == to_iso(until))
            and _is_iso(at)
            and change in _RANK
            and isinstance(rid, str)
            and type(revision) is int
            and 0 <= revision < 2**53
        )

    text = cursor_text(cursor, valid)
    if text is None:
        return None
    start, end, _, at, change, rid, revision = json.loads(text)
    return aware(from_iso(start)), aware(from_iso(end)), (aware(from_iso(at)), _RANK[change], rid, revision)


def page(
    diff: GraphDiff, entity: str | None, after: tuple[datetime, int, str, int] | None, limit: int | None
) -> GraphDiff:
    """Keep one page of a diff: up to limit changes in timeline order after the cursor's last one.

    @param diff (GraphDiff): the whole diff, filtered in place.
    @param entity (str | None): the canonical entity id the diff is scoped to, which the next cursor carries.
    @param after (tuple[datetime, int, str, int] | None): the timeline key of the last change already read, or None.
    @param limit (int | None): the page size, or None for every remaining change.
    @return (GraphDiff): the same diff holding only the page's changes, with next_cursor set when more follow.
    """
    events = timeline(diff)
    start = 0 if after is None else bisect_right(events, after, key=_key)
    end = len(events) if limit is None else min(start + limit, len(events))
    kept = {(e.change, id(e.record)) for e in events[start:end]}
    for change in TIMELINE_CHANGES:
        name = _field(change)
        setattr(diff, name, [r for r in getattr(diff, name) if (change, id(r)) in kept])
    diff.next_cursor = None
    if end < len(events):
        at, _, rid, revision = _key(events[end - 1])
        window = [to_iso(diff.since), to_iso(diff.until), entity]
        diff.next_cursor = encode_cursor(cursor_json([*window, to_iso(at), events[end - 1].change, rid, revision]))
    return diff
