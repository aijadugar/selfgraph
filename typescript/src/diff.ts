import { loads, loadsStored } from "./internal/json.js";
import { comparePy, deepEqual } from "./internal/py.js";
import { epochMicros, fromIso, parseIso, toIso } from "./internal/time.js";
import { L_ENTITY, L_MERGE, L_PROFILE, L_SOURCE_VERSION, L_TOMBSTONE, L_TRACE } from "./labels.js";
import {
  type Certification,
  type DecisionTrace,
  type Entity,
  type EntityUpdate,
  type GraphDiff,
  type JsonObject,
  type Preference,
  type PropertyChange,
  type Relation,
  type RevisedPreference,
  type RevisedRelation,
  TIMELINE_CHANGES,
  type TimelineChange,
  type TimelineEvent,
} from "./models.js";
import { decodeTraces, edgesAt, preferenceOf, relationOf, scanNodes } from "./ops.js";
import type { GraphPrimitives, Props } from "./protocols.js";
import { decodeMerges } from "./resolution.js";
import { cursorText, encodeCursor } from "./resources/common.js";
import { decodeEntity, decodeRelation, decodeSourceVersion, decodeTombstone } from "./serde.js";

const order = (a: { id: string; revision: number }, b: { id: string; revision: number }): number =>
  comparePy(a.id, b.id) || a.revision - b.revision;

/**
 * The certifications made on or after this relation version was written, not copied from an earlier version.
 *
 * @param relation (Relation): the relation version.
 * @return (Certification[]): its own certifications.
 */
const ownCertifications = (relation: Relation): Certification[] =>
  relation.certifications.filter((c) => epochMicros(relation.created_at) <= epochMicros(c.at));

/**
 * Page through every node of one label in id order.
 *
 * @param runner (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace.
 * @param label (string): the node label.
 * @return (AsyncGenerator<Props[]>): each non-empty page of node properties.
 */
function nodes(runner: GraphPrimitives, ns: string, label: string): AsyncGenerator<Props[]> {
  return scanNodes(runner, ns, label);
}

/**
 * The property keys whose values differ between two sets of properties, with the old and new value of each.
 *
 * @param old (JsonObject): the properties before.
 * @param next (JsonObject): the properties after.
 * @return (Record<string, PropertyChange>): the changed keys in sorted order.
 */
export function propertyChanges(old: JsonObject, next: JsonObject): Record<string, PropertyChange> {
  const keys = [...new Set([...Object.keys(old), ...Object.keys(next)])].sort(comparePy);
  const changes: Record<string, PropertyChange> = {};
  for (const k of keys) {
    const [had, has] = [Object.hasOwn(old, k), Object.hasOwn(next, k)];
    if (!had || !has || !deepEqual(old[k], next[k])) {
      changes[k] = { old: had ? old[k]! : null, new: has ? next[k]! : null };
    }
  }
  return changes;
}

/**
 * Set each revised version's changes from the properties of its previous revision, null when it is not stored.
 *
 * @param versions (Array<RevisedRelation | RevisedPreference>): the revised relation or preference versions.
 * @param properties (Map<string, JsonObject>): the properties of every version read, by id and revision.
 * @return (void): nothing.
 */
function setChanges(versions: Array<RevisedRelation | RevisedPreference>, properties: Map<string, JsonObject>): void {
  for (const version of versions) {
    const before = properties.get(JSON.stringify([version.id, version.revision - 1]));
    version.changes = before === undefined ? null : propertyChanges(before, version.properties);
  }
}

/**
 * The property edits of one entity written in the window, read from its stored property history.
 *
 * @param entity (Entity): the entity as stored now.
 * @param row (Props): its stored node properties.
 * @param within ((stamp: Date | null) => boolean): whether a known time falls in the window.
 * @return (EntityUpdate[]): one update per edit in the window, oldest first.
 */
function entityUpdates(entity: Entity, row: Props, within: (stamp: Date | null) => boolean): EntityUpdate[] {
  const history = loadsStored<unknown[]>(row, "history_json", [], "array").filter(
    (h): h is { properties?: JsonObject; until?: string } => h !== null && typeof h === "object" && !Array.isArray(h),
  );
  const states = [...history.map((h) => h.properties ?? {}), entity.properties];
  return history.flatMap((h, i) => {
    const at = fromIso(h.until ?? null);
    if (!within(at)) return [];
    return [
      {
        id: entity.id,
        type: entity.type,
        name: entity.name,
        at: at!,
        changes: propertyChanges(states[i]!, states[i + 1]!),
      },
    ];
  });
}

/**
 * Keep a version retired in the window, one per id and retirement time, the newest revision winning.
 *
 * @param retired (Map<string, T>): the retired versions found so far, by id and retirement time.
 * @param version (T): the relation or preference version.
 * @param within ((stamp: Date | null) => boolean): whether a known time falls in the window.
 * @return (void): nothing.
 */
function retire<T extends Relation | Preference>(
  retired: Map<string, T>,
  version: T,
  within: (stamp: Date | null) => boolean,
): void {
  const ended = version.invalidated_known_at;
  if (within(ended) && epochMicros(version.created_at) <= epochMicros(ended!)) {
    const key = JSON.stringify([version.id, epochMicros(ended!)]);
    const previous = retired.get(key);
    if (!previous || previous.revision < version.revision) retired.set(key, version);
  }
}

/**
 * The retired versions sorted by id and retirement time.
 *
 * @param retired (Map<string, T>): the retired versions by id and retirement time.
 * @return (T[]): the versions in order.
 */
function byRetirement<T extends Relation | Preference>(retired: Map<string, T>): T[] {
  return [...retired.values()].sort(
    (a, b) => comparePy(a.id, b.id) || epochMicros(a.invalidated_known_at!) - epochMicros(b.invalidated_known_at!),
  );
}

/**
 * Add one relation version to the lists it was written, retired, certified, or uncertified in.
 *
 * @param relation (Relation): the relation version, stored or kept by its tombstone.
 * @param within ((stamp: Date | null) => boolean): whether a known time falls in the window.
 * @param result (GraphDiff): the diff to fill.
 * @param retired (Map<string, Relation>): the retired versions found so far.
 * @return (void): nothing.
 */
function addRelation(
  relation: Relation,
  within: (stamp: Date | null) => boolean,
  result: GraphDiff,
  retired: Map<string, Relation>,
): void {
  if (within(relation.created_at)) {
    if (relation.revision === 1) result.relations_added.push(relation);
    else result.relations_revised.push({ ...relation, changes: null });
  }
  retire(retired, relation, within);
  const own = ownCertifications(relation);
  if (own.some((c) => within(c.at))) result.relations_certified.push(relation);
  if (own.some((c) => within(c.until))) result.relations_uncertified.push(relation);
}

/**
 * Add the entity and relation changes in the window, the versions a relation tombstone keeps included.
 *
 * A tombstone whose target is still stored and was first written before it belongs to a delete that was cut off, so
 * the diff leaves it out until the delete is retried.
 *
 * @param runner (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace.
 * @param within ((stamp: Date | null) => boolean): whether a known time falls in the window.
 * @param result (GraphDiff): the diff to fill.
 * @return (Promise<void>): nothing.
 */
async function relations(
  runner: GraphPrimitives,
  ns: string,
  within: (stamp: Date | null) => boolean,
  result: GraphDiff,
): Promise<void> {
  const retired = new Map<string, Relation>();
  const written = new Map<string, number>();
  const stored = new Map<string, JsonObject>();
  for await (const page of nodes(runner, ns, L_ENTITY)) {
    for (const row of page) {
      const entity = decodeEntity(row);
      written.set(entity.id, epochMicros(entity.created_at));
      if (within(entity.created_at)) result.entities_created.push(entity);
      result.entities_updated.push(...entityUpdates(entity, row, within));
    }
    const from = page.map((row) => row.id as string);
    for (const row of await edgesAt(runner, ns, { from_label: L_ENTITY, to_label: L_ENTITY }, "from_in", from)) {
      const relation = relationOf(row);
      stored.set(JSON.stringify([relation.id, relation.revision]), relation.properties);
      written.set(relation.id, Math.min(written.get(relation.id) ?? Infinity, epochMicros(relation.created_at)));
      addRelation(relation, within, result, retired);
    }
  }
  setChanges(result.relations_revised, stored);
  for await (const page of nodes(runner, ns, L_TOMBSTONE)) {
    for (const row of page) {
      const tombstone = decodeTombstone(row);
      const last = written.get(tombstone.id);
      if (last !== undefined && epochMicros(tombstone.deleted_at) >= last) continue;
      if (within(tombstone.deleted_at)) {
        (tombstone.kind === "entity" ? result.entities_deleted : result.relations_deleted).push(tombstone);
      }
      const first = result.relations_revised.length;
      const deleted = new Map<string, JsonObject>();
      for (const props of loads<Props[]>(row.versions_json, [])) {
        const ends = {
          from_entity: row.from_entity as string,
          to_entity: row.to_entity as string,
          type: tombstone.type,
        };
        const relation = decodeRelation(props, ends);
        deleted.set(JSON.stringify([relation.id, relation.revision]), relation.properties);
        addRelation(relation, within, result, retired);
      }
      setChanges(result.relations_revised.slice(first), deleted);
    }
  }
  result.relations_retired = byRetirement(retired);
}

/**
 * Read the history stored in the known-time window (since, until], one list per kind and change.
 *
 * @param runner (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace.
 * @param since (Date): exclusive known-time lower bound.
 * @param until (Date): inclusive known-time upper bound.
 * @return (GraphDiff): changes in id and revision order.
 */
export async function graphDiff(runner: GraphPrimitives, ns: string, since: Date, until: Date): Promise<GraphDiff> {
  const result: GraphDiff = {
    since,
    until,
    relations_added: [],
    relations_retired: [],
    relations_revised: [],
    entities_created: [],
    entities_updated: [],
    relations_certified: [],
    relations_uncertified: [],
    preferences_added: [],
    preferences_revised: [],
    preferences_retired: [],
    decisions_created: [],
    decisions_updated: [],
    entities_merged: [],
    entities_unmerged: [],
    source_versions_added: [],
    entities_deleted: [],
    relations_deleted: [],
    limitations: [
      "Entity edits other than property changes are not visible.",
      "Event time corrections are not visible.",
    ],
    limitation_codes: ["entity_edits_not_visible", "event_time_corrections_not_visible"],
    next_cursor: null,
  };
  const within = (stamp: Date | null): boolean =>
    stamp !== null && epochMicros(since) < epochMicros(stamp) && epochMicros(stamp) <= epochMicros(until);
  await relations(runner, ns, within, result);
  const retired = new Map<string, Preference>();
  const properties = new Map<string, JsonObject>();
  for await (const page of nodes(runner, ns, L_PROFILE)) {
    const from = page.map((row) => row.id as string);
    for (const row of await edgesAt(runner, ns, { from_label: L_PROFILE, to_label: L_ENTITY }, "from_in", from)) {
      const preference = preferenceOf(row);
      properties.set(JSON.stringify([preference.id, preference.revision]), preference.properties);
      if (within(preference.created_at)) {
        if (preference.revision === 1) result.preferences_added.push(preference);
        else result.preferences_revised.push({ ...preference, changes: null });
      }
      retire(retired, preference, within);
    }
  }
  result.preferences_retired = byRetirement(retired);
  setChanges(result.preferences_revised, properties);
  for await (const page of nodes(runner, ns, L_TRACE)) {
    const rows = page.filter((row) => within(fromIso(row.created_at)) || within(fromIso(row.updated_at)));
    for (const trace of await decodeTraces(runner, ns, rows)) {
      if (within(trace.created_at)) result.decisions_created.push(trace);
      if (epochMicros(trace.updated_at) > epochMicros(trace.created_at) && within(trace.updated_at)) {
        result.decisions_updated.push(trace);
      }
    }
  }
  for await (const page of nodes(runner, ns, L_MERGE)) {
    const rows = page.filter((row) => within(fromIso(row.created_at)) || within(fromIso(row.reverted_at)));
    for (const record of await decodeMerges(runner, ns, rows)) {
      if (within(record.created_at)) result.entities_merged.push(record);
      if (within(record.reverted_at)) result.entities_unmerged.push(record);
    }
  }
  for await (const page of nodes(runner, ns, L_SOURCE_VERSION)) {
    result.source_versions_added.push(...page.map(decodeSourceVersion).filter((v) => within(v.created_at)));
  }
  for (const versions of [
    result.relations_added,
    result.relations_revised,
    result.relations_certified,
    result.relations_uncertified,
    result.preferences_added,
    result.preferences_revised,
  ]) {
    versions.sort(order);
  }
  result.entities_created.sort((a, b) => comparePy(a.id, b.id));
  result.entities_updated.sort((a, b) => comparePy(a.id, b.id) || epochMicros(a.at) - epochMicros(b.at));
  for (const tombstones of [result.entities_deleted, result.relations_deleted]) {
    tombstones.sort((a, b) => comparePy(a.id, b.id) || epochMicros(a.deleted_at) - epochMicros(b.deleted_at));
  }
  return result;
}

/**
 * The entities a decision trace names: its actor, outcome, alternatives, and the endpoints of its steps.
 *
 * @param trace (DecisionTrace): the decision trace.
 * @return (Set<string | null>): the entity ids, with null for an unset actor or outcome.
 */
function decisionEntities(trace: DecisionTrace): Set<string | null> {
  const steps = trace.steps.flatMap((step) => [step.from_entity, step.to_entity]);
  return new Set([trace.actor_entity, trace.outcome_entity, ...trace.alternative_entities, ...steps]);
}

/**
 * Keep only the changes in a diff that involve one entity, dropping source versions, which name no entity.
 *
 * @param result (GraphDiff): the diff of the whole namespace, filtered in place.
 * @param entityId (string): the canonical entity id.
 * @return (GraphDiff): the same diff, holding only the entity's own creation, edits, and delete and the relations, preferences, decisions, and merges that name it.
 */
export function aboutEntity(result: GraphDiff, entityId: string): GraphDiff {
  const relation = (r: Relation) => r.from_entity === entityId || r.to_entity === entityId;
  const preference = (p: GraphDiff["preferences_added"][number]) =>
    [p.subject_entity, p.value_entity, p.about_entity].includes(entityId);
  const merge = (m: GraphDiff["entities_merged"][number]) => m.survivor_id === entityId || m.absorbed_id === entityId;
  result.entities_created = result.entities_created.filter((e) => e.id === entityId);
  result.entities_updated = result.entities_updated.filter((u) => u.id === entityId);
  result.entities_deleted = result.entities_deleted.filter((t) => t.id === entityId);
  result.relations_deleted = result.relations_deleted.filter(
    (t) => t.from_entity === entityId || t.to_entity === entityId,
  );
  result.relations_added = result.relations_added.filter(relation);
  result.relations_retired = result.relations_retired.filter(relation);
  result.relations_revised = result.relations_revised.filter(relation);
  result.relations_certified = result.relations_certified.filter(relation);
  result.relations_uncertified = result.relations_uncertified.filter(relation);
  result.preferences_added = result.preferences_added.filter(preference);
  result.preferences_revised = result.preferences_revised.filter(preference);
  result.preferences_retired = result.preferences_retired.filter(preference);
  result.decisions_created = result.decisions_created.filter((d) => decisionEntities(d).has(entityId));
  result.decisions_updated = result.decisions_updated.filter((d) => decisionEntities(d).has(entityId));
  result.entities_merged = result.entities_merged.filter(merge);
  result.entities_unmerged = result.entities_unmerged.filter(merge);
  result.source_versions_added = [];
  return result;
}

/**
 * The changes of a diff as one list of events, at the known time that put each in the window.
 *
 * @param diff (GraphDiff): the diff, whole or scoped to one entity.
 * @return (TimelineEvent[]): one event per list entry, ordered by time, then by TIMELINE_CHANGES, id, and revision.
 */
export function diffTimeline(diff: GraphDiff): TimelineEvent[] {
  const within = (stamp: Date | null): boolean =>
    stamp !== null && epochMicros(diff.since) < epochMicros(stamp) && epochMicros(stamp) <= epochMicros(diff.until);
  const first = (stamps: Array<Date | null>): Date | null =>
    stamps.filter(within).reduce<Date | null>((a, b) => (a === null || epochMicros(b!) < epochMicros(a) ? b : a), null);
  const timed = <T extends TimelineEvent["record"]>(records: T[], at: (record: T) => Date | null) =>
    records.map((record) => ({ at: at(record)!, record }));
  const when: Record<TimelineChange, Array<Omit<TimelineEvent, "change">>> = {
    entity_created: timed(diff.entities_created, (e) => e.created_at),
    entity_updated: timed(diff.entities_updated, (u) => u.at),
    relation_added: timed(diff.relations_added, (r) => r.created_at),
    relation_revised: timed(diff.relations_revised, (r) => r.created_at),
    relation_retired: timed(diff.relations_retired, (r) => r.invalidated_known_at),
    relation_certified: timed(diff.relations_certified, (r) => first(ownCertifications(r).map((c) => c.at))),
    relation_uncertified: timed(diff.relations_uncertified, (r) => first(ownCertifications(r).map((c) => c.until))),
    preference_added: timed(diff.preferences_added, (p) => p.created_at),
    preference_revised: timed(diff.preferences_revised, (p) => p.created_at),
    preference_retired: timed(diff.preferences_retired, (p) => p.invalidated_known_at),
    decision_created: timed(diff.decisions_created, (d) => d.created_at),
    decision_updated: timed(diff.decisions_updated, (d) => d.updated_at),
    entity_merged: timed(diff.entities_merged, (m) => m.created_at),
    entity_unmerged: timed(diff.entities_unmerged, (m) => m.reverted_at),
    source_version_added: timed(diff.source_versions_added, (v) => v.created_at),
    entity_deleted: timed(diff.entities_deleted, (t) => t.deleted_at),
    relation_deleted: timed(diff.relations_deleted, (t) => t.deleted_at),
  };
  return TIMELINE_CHANGES.flatMap((change) => when[change].map((e) => ({ ...e, change }))).sort(compareEvents);
}

/**
 * A diff as one time-ordered list of events, the shape graph_diff returns with timeline.
 *
 * @param diff (GraphDiff): the diff or one page of it.
 * @return (object): since, until, events, limitations, limitation_codes, and next_cursor.
 */
export function diffTimelineView(diff: GraphDiff) {
  const { since, until, limitations, limitation_codes, next_cursor } = diff;
  return { since, until, events: diffTimeline(diff), limitations, limitation_codes, next_cursor };
}

type Position = Pick<TimelineEvent, "at" | "change"> & { record: { id: string; revision?: number } };
type ChangeList = Exclude<
  { [K in keyof GraphDiff]: GraphDiff[K] extends unknown[] ? K : never }[keyof GraphDiff],
  "limitations" | "limitation_codes"
>;

/**
 * The revision of an event's record, 0 for a record without one.
 *
 * @param event (Position): the event.
 * @return (number): the revision.
 */
const revisionOf = (event: Position): number => event.record.revision ?? 0;

/**
 * Order two events on the timeline: by time, then change kind, record id, and revision.
 *
 * @param a (Position): the first event.
 * @param b (Position): the second event.
 * @return (number): negative, zero, or positive as a sorts before, with, or after b.
 */
function compareEvents(a: Position, b: Position): number {
  return (
    epochMicros(a.at) - epochMicros(b.at) ||
    TIMELINE_CHANGES.indexOf(a.change) - TIMELINE_CHANGES.indexOf(b.change) ||
    comparePy(a.record.id, b.record.id) ||
    revisionOf(a) - revisionOf(b)
  );
}

/**
 * The GraphDiff list that holds one change kind, e.g. entities_created for entity_created.
 *
 * @param change (TimelineChange): the change kind.
 * @return (ChangeList): the list's field name.
 */
export function field(change: TimelineChange): ChangeList {
  const cut = change.lastIndexOf("_");
  const noun = change.slice(0, cut);
  return `${noun.endsWith("y") ? `${noun.slice(0, -1)}ies` : `${noun}s`}${change.slice(cut)}` as ChangeList;
}

/**
 * Whether a cursor field is a UTC time in the exact form the cursor writes.
 *
 * @param value (unknown): the field.
 * @return (boolean): true for canonical ISO text.
 */
function isIso(value: unknown): value is string {
  try {
    return typeof value === "string" && toIso(parseIso(value)) === value;
  } catch {
    return false;
  }
}

/**
 * Decode a diff cursor, requiring the same entity, and the same since and until when they are given.
 *
 * @param cursor (unknown): the next_cursor of a previous page, or null to start.
 * @param since (Date | null): the window's exclusive lower bound, or null to take the cursor's.
 * @param until (Date | null): the window's inclusive upper bound, or null to take the cursor's.
 * @param entity (string | null): the canonical entity id the diff is scoped to, or null.
 * @return ({ since: Date; until: Date; after: Position } | null): the cursor's since and until and the last change it covered, or null to start.
 */
export function decodeDiffCursor(
  cursor: unknown,
  since: Date | null,
  until: Date | null,
  entity: string | null,
): { since: Date; until: Date; after: Position } | null {
  const text = cursorText(cursor, (t) => {
    let value: unknown;
    try {
      value = JSON.parse(t);
    } catch {
      return false;
    }
    if (!Array.isArray(value) || value.length !== 7 || JSON.stringify(value) !== t) return false;
    const [start, end, eid, at, change, id, revision] = value;
    return (
      isIso(start) &&
      (since === null || start === toIso(since)) &&
      eid === entity &&
      isIso(end) &&
      (until === null || end === toIso(until)) &&
      isIso(at) &&
      TIMELINE_CHANGES.includes(change) &&
      typeof id === "string" &&
      Number.isSafeInteger(revision) &&
      revision >= 0
    );
  });
  if (text === null) return null;
  const [start, end, , at, change, id, revision] = JSON.parse(text);
  return {
    since: parseIso(start),
    until: parseIso(end),
    after: { at: parseIso(at), change, record: { id, revision } },
  };
}

/**
 * Keep one page of a diff: up to limit changes in timeline order after the cursor's last one.
 *
 * @param diff (GraphDiff): the whole diff, filtered in place.
 * @param entity (string | null): the canonical entity id the diff is scoped to, which the next cursor carries.
 * @param after (Position | null): the last change already read, or null.
 * @param limit (number | null): the page size, or null for every remaining change.
 * @return (GraphDiff): the same diff holding only the page's changes, with next_cursor set when more follow.
 */
export function pageDiff(
  diff: GraphDiff,
  entity: string | null,
  after: Position | null,
  limit: number | null,
): GraphDiff {
  const events = diffTimeline(diff);
  const next = after === null ? 0 : events.findIndex((e) => compareEvents(e, after) > 0);
  const start = next < 0 ? events.length : next;
  const end = limit === null ? events.length : Math.min(start + limit, events.length);
  const kept = new Map(TIMELINE_CHANGES.map((change) => [change, new Set<unknown>()]));
  for (const e of events.slice(start, end)) kept.get(e.change)!.add(e.record);
  const lists = diff as Record<ChangeList, unknown[]>;
  for (const change of TIMELINE_CHANGES)
    lists[field(change)] = lists[field(change)].filter((r) => kept.get(change)!.has(r));
  const last = events[end - 1];
  const window = [toIso(diff.since), toIso(diff.until), entity];
  diff.next_cursor =
    end < events.length && last
      ? encodeCursor(JSON.stringify([...window, toIso(last.at), last.change, last.record.id, revisionOf(last)]))
      : null;
  return diff;
}
