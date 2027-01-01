import { ConflictError, ValidationError } from "./errors.js";
import {
  canonicalEntityId,
  decisionId,
  evidenceId,
  mergeEntryId,
  normalizeRelType,
  preferenceId,
  profileId,
  relationId,
  requireIdSize,
  slug,
} from "./ids.js";
import { dumps, loadsStored } from "./internal/json.js";
import { comparePy, deepEqual, pyRepr } from "./internal/py.js";
import { epochMicros, fromIso, now, toIso } from "./internal/time.js";
import {
  EDGE_TYPES,
  L_ENTITY,
  L_EVIDENCE,
  L_MERGE,
  L_MERGE_ENTRY,
  L_PROFILE,
  L_SOURCE,
  L_SOURCE_VERSION,
  L_STEP,
  L_TRACE,
  preferenceStanceOf,
  R_CONSIDERED,
} from "./labels.js";
import type {
  DecisionTrace,
  DedupeGroup,
  DeleteResult,
  Entity,
  Evidence,
  JsonObject,
  JsonValue,
  LintIssue,
  MigrateAttributesResult,
  Preference,
  ReadinessCounts,
  Relation,
  RenameTypeResult,
  RetypeResult,
} from "./models.js";
import * as ops from "./ops.js";
import type { EdgeRow, EdgeWrite, GraphPrimitives, NodeRow, Props } from "./protocols.js";
import {
  canonicalEntityType,
  canonicalRelationType,
  type ParsedSchema,
  relationIndex,
  type SchemaSubject,
  schemaViolations,
} from "./schema.js";
import { decodeEntity, decodeEvidence, encodeEntityProps, relevanceProps } from "./serde.js";

const DAY_MS = 86_400_000;
const SCALE = 1_000_000;
const LINT_SAMPLE = 5;
const LINT_SEVERITY: Record<LintIssue["code"], LintIssue["severity"]> = {
  orphan_entity: "info",
  unsupported_fact: "warning",
  stale_decision_step: "warning",
  type_off_schema: "warning",
  missing_required_property: "error",
  property_type_mismatch: "error",
  property_rule_violation: "error",
  undeclared_property: "error",
  endpoint_type_violation: "error",
  cardinality_violation: "error",
  unresolved_placeholder: "warning",
  missing_trgm_index: "info",
  similar_namespace: "warning",
};

/**
 * The most recent of the given timestamps, ignoring missing ones.
 *
 * @param timestamps (ReadonlyArray<Date | null>): created_at, updated_at, or event_time values.
 * @return (Date): the latest one.
 */
export function latest(timestamps: ReadonlyArray<Date | null>): Date {
  let best: Date | null = null;
  for (const t of timestamps) if (t !== null && (best === null || t.getTime() > best.getTime())) best = t;
  return best!;
}

/**
 * The stored relevance of an entity or relation version, or null when it was written after decay scored it.
 *
 * @param item (Entity | Relation): the entity or relation version.
 * @return (number | null): the relevance, or null when unscored or stale.
 */
export function freshRelevance(item: Entity | Relation): number | null {
  const written = "updated_at" in item ? item.updated_at : item.created_at;
  if (item.relevance_at === null || written.getTime() > item.relevance_at.getTime()) return null;
  return item.relevance;
}

/**
 * Score how relevant a memory is from its recency and how often it was seen.
 *
 * recency = 0.5 ** (age_days / half_life_days), where age_days counts whole milliseconds from the latest timestamp to now and is never negative; frequency = signal / (signal + 1); the score is recency * (1 + frequency) / 2, rounded half up to six decimals, so it lies in [0, 1).
 *
 * @param timestamps (ReadonlyArray<Date | null>): the item's timestamps; the latest one dates it.
 * @param now (Date): the reference time.
 * @param halfLifeDays (number): the days after which recency halves.
 * @param signal (number): source_count, plus degree for an entity.
 * @return (number): the relevance score.
 */
export function relevanceScore(
  timestamps: ReadonlyArray<Date | null>,
  now: Date,
  halfLifeDays: number,
  signal: number,
): number {
  const ageMs = Math.max(0, now.getTime() - latest(timestamps).getTime());
  const recency = 0.5 ** (ageMs / DAY_MS / halfLifeDays);
  const frequency = signal / (signal + 1);
  return Math.min(Math.floor(((recency * (1 + frequency)) / 2) * SCALE + 0.5) / SCALE, 0.999999);
}

/**
 * Validate a value is a finite real number, optionally strictly positive or within [0, upper].
 *
 * @param field (string): the field name for the error message.
 * @param value (unknown): the value to check.
 * @param positive (boolean): also require the value to be greater than zero.
 * @param upper (number | null): also require the value to be between 0 and this, inclusive.
 */
export function requireNumber(
  field: string,
  value: unknown,
  positive = false,
  upper: number | null = null,
): asserts value is number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ValidationError(`${field} must be a finite number, got ${pyRepr(value)}`);
  }
  if (positive && value <= 0) throw new ValidationError(`${field} must be greater than 0, got ${pyRepr(value)}`);
  if (upper !== null && !(value >= 0 && value <= upper)) {
    throw new ValidationError(`${field} must be between 0 and ${upper}, got ${pyRepr(value)}`);
  }
}

/**
 * Read every entity in the namespace, in one store read when the store has iterNodes.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @return (Entity[]): the entities in id order.
 */
export async function scanEntities(runner: GraphPrimitives, ns: string): Promise<Entity[]> {
  const out: Entity[] = [];
  for await (const rows of ops.scanNodes(runner, ns, L_ENTITY)) out.push(...rows.map(decodeEntity));
  return out;
}

/**
 * Read every node of one label in the namespace, in one store read when the store has iterNodes.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param label (string): the node label.
 * @return (Props[]): the node properties, in id order.
 */
async function scanRows(runner: GraphPrimitives, ns: string, label: string): Promise<Props[]> {
  const out: Props[] = [];
  for await (const rows of ops.scanNodes(runner, ns, label)) out.push(...rows);
  return out;
}

/**
 * Read every merge record in the namespace that has not been reverted, a page at a time.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @return (Props[]): the stored merge records, in id order.
 */
export async function scanLiveMerges(runner: GraphPrimitives, ns: string): Promise<Props[]> {
  const rows = await scanRows(runner, ns, L_MERGE);
  return rows
    .filter((row) => (row.reverted_at ?? null) === null)
    .sort((a, b) => comparePy(a.id as string, b.id as string));
}

/**
 * Read the current version of every relation in the namespace, in one store read when the store has iterEdges.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param at (AsOf | null): read the versions valid at this time (see readAt) instead of the current ones.
 * @return (Relation[]): the current relations in id order.
 */
export async function scanRelations(
  runner: GraphPrimitives,
  ns: string,
  at: ops.AsOf | null = null,
): Promise<Relation[]> {
  const asked = ops.explicit(at);
  if (asked !== null) return ops.relationsAsOf(runner, ns, asked, {});
  const out: Relation[] = [];
  if (!runner.iterEdges) {
    const listed = ops.keyset((after, limit) => ops.listRelations(runner, ns, { skip: 0, limit, after }));
    for await (const relations of listed) out.push(...relations);
    return ops.withScheduled(out, at, "relation");
  }
  const pages = runner.iterEdges(ns, { from_label: L_ENTITY, to_label: L_ENTITY, current_only: true });
  for await (const edges of pages) out.push(...edges.map(ops.relationOf));
  return ops.withScheduled(out, at, "relation");
}

/**
 * Store relevance on entities in place, rereading each under its lock so a concurrent edit is kept.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param scores (Map<string, number>): the relevance per entity id.
 * @param at (Date): when the scores were computed.
 * @return (number): how many entities were written; deleted ones are skipped.
 */
export async function writeEntityRelevance(
  runner: GraphPrimitives,
  ns: string,
  scores: Map<string, number>,
  at: Date,
): Promise<number> {
  for (const eid of scores.keys()) await runner.lockNode(ns, L_ENTITY, eid);
  const byType = new Map<string, NodeRow[]>();
  let written = 0;
  for (const [eid, props] of await ops.nodesById(runner, ns, L_ENTITY, [...scores.keys()])) {
    const e = decodeEntity(props);
    const encoded = {
      ...encodeEntityProps({ ns, ...e, relevance: scores.get(eid)!, relevance_at: at }),
      ...ops.propertyHistory(props),
    };
    byType.set(e.type, [...(byType.get(e.type) ?? []), [eid, encoded]]);
    written++;
  }
  ops.precheckNodes(runner, ns, L_ENTITY, [...byType.values()].flat());
  for (const [etype, rows] of byType) await runner.upsertNodes(ns, L_ENTITY, rows, { extra_label: etype });
  return written;
}

/**
 * Store relevance on the current version of relations in place, without a new version, in batched writes.
 *
 * Each current version is read again in a batch and rewritten with its revision, so a relation retired or deleted since the scan is skipped.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param relations (readonly Relation[]): the scanned relations to score.
 * @param scores (Map<string, number>): the relevance per relation id.
 * @param at (Date): when the scores were computed.
 * @return (number): how many relations were written.
 */
export async function writeRelationRelevance(
  runner: GraphPrimitives,
  ns: string,
  relations: readonly Relation[],
  scores: Map<string, number>,
  at: Date,
): Promise<number> {
  const found = await ops.currentRelations(
    runner,
    ns,
    relations.map((rel) => [rel.id, rel] as const),
  );
  const rows: EdgeWrite[] = [];
  for (const [rid, edge] of found) {
    if (!edge.props.is_current) continue;
    rows.push([edge.type, edge.from_id, edge.to_id, { ...edge.props, ...relevanceProps(scores.get(rid)!, at) }]);
  }
  ops.precheckEdges(runner, ns, L_ENTITY, L_ENTITY, rows);
  if (rows.length) await runner.createEdges(ns, L_ENTITY, L_ENTITY, rows);
  return rows.length;
}

/**
 * Union the properties of parallel relations, the survivor winning a conflict, then each duplicate in order.
 *
 * @param survivor (Relation): the relation that is kept.
 * @param duplicates (readonly Relation[]): the relations folded into it, in id order.
 * @return ([JsonObject, Record<string, string[]>]): the merged properties, and per duplicate id the sorted keys whose value lost to an earlier one (duplicates without a conflict are left out).
 */
export function foldProperties(
  survivor: Relation,
  duplicates: readonly Relation[],
): [JsonObject, Record<string, string[]>] {
  const merged: JsonObject = { ...survivor.properties };
  const conflicts: Record<string, string[]> = {};
  for (const rel of duplicates) {
    for (const [key, value] of Object.entries(rel.properties)) {
      if (!Object.hasOwn(merged, key)) merged[key] = value;
      else if (!deepEqual(merged[key], value)) conflicts[rel.id] = [...(conflicts[rel.id] ?? []), key];
    }
  }
  for (const keys of Object.values(conflicts)) keys.sort(comparePy);
  return [merged, conflicts];
}

/**
 * The earliest of the given timestamps, ignoring missing ones.
 *
 * @param timestamps (ReadonlyArray<Date | null>): event_time values.
 * @return (Date | null): the earliest one, or null when all are missing.
 */
function earliest(timestamps: ReadonlyArray<Date | null>): Date | null {
  let best: Date | null = null;
  for (const t of timestamps) if (t !== null && (best === null || epochMicros(t) < epochMicros(best))) best = t;
  return best;
}

/**
 * Fold duplicate parallel relations into a survivor: merge properties, event time, and evidence, then delete.
 *
 * Properties are unioned with the survivor winning a conflict, then each duplicate in id order (see foldProperties). The survivor takes the earliest event_time of the group. Evidence is rewritten onto the survivor, which recounts its distinct sources. Every decision step that used any duplicate moves to the survivor before a duplicate is deleted, and deleting a duplicate never deletes a decision, so none is lost. The group is read again under its source entity's lock, and left alone when any of it is now certified. Only relations that still have the planned endpoints and type are folded, and none when the survivor lost them.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param survivor (string): the relation id that is kept.
 * @param duplicates (readonly string[]): the relation ids folded into it.
 * @param ends (readonly [string, string, string]): the planned [from_entity, type, to_entity], checked again.
 * @return ([DeleteResult, boolean, DedupeGroup | null]): the delete counts of the removed duplicates, whether the group was left alone because a relation in it is certified, and the group as merged (the duplicates folded, the keys each lost, and the versions deleted per duplicate), or null when none was.
 */
export async function mergeRelations(
  runner: GraphPrimitives,
  ns: string,
  survivor: string,
  duplicates: readonly string[],
  ends: readonly [string, string, string],
): Promise<[DeleteResult, boolean, DedupeGroup | null]> {
  const counts = { ...ops.NO_DELETES, warnings: [] };
  const planned = (rel: Relation | null): rel is Relation =>
    rel !== null && rel.from_entity === ends[0] && rel.type === ends[1] && rel.to_entity === ends[2];
  const before = await ops.getRelationCurrent(runner, ns, survivor);
  if (before === null) return [counts, false, null];
  await runner.lockNode(ns, L_ENTITY, before.from_entity);
  const current = await ops.getRelationCurrent(runner, ns, survivor);
  if (!planned(current)) return [counts, false, null];
  const found: Relation[] = [];
  for (const rid of duplicates) {
    const rel = await ops.getRelationCurrent(runner, ns, rid);
    if (planned(rel)) found.push(rel);
  }
  if ([current, ...found].some((rel) => rel.certified_at !== null)) return [counts, true, null];
  if (!found.length) return [counts, false, null];
  const evidence: Evidence[] = [];
  const values: ops.StatedValues[] = [];
  for (const rel of found) {
    const rows = await ops.scan(ops.nodeListing(runner, ns, L_EVIDENCE, { equals: { target_id: rel.id } }));
    if (!rows.length && !rel.source_count) rows.push(ops.handRow(rel.properties));
    evidence.push(...rows.map(decodeEvidence));
    values.push(...rows.map(ops.evidenceValues));
  }
  const [merged, conflicts] = foldProperties(current, found);
  const first = earliest([current.event_time, ...found.map((rel) => rel.event_time)]);
  await ops.updateRelation(runner, ns, survivor, {
    set_properties: Object.fromEntries(
      Object.entries(merged).filter(([key]) => !Object.hasOwn(current.properties, key)),
    ),
    remove_properties: [],
    event_time: toIso(first) === toIso(current.event_time) ? null : first,
    evidence,
    values,
  });
  const gone = found.map((rel) => ({
    props: { id: rel.id, created_at: toIso(rel.created_at) },
    type: rel.type,
    from_id: rel.from_entity,
    to_id: rel.to_entity,
  }));
  const rids = found.map((rel) => rel.id);
  await ops.bury(runner, ns, "dedupe", [], gone);
  const tids = await ops.tracesTouchingRelations(runner, ns, rids);
  await ops.repointSteps(runner, ns, tids.keys(), new Map(rids.map((rid) => [rid, survivor])));
  const versionsLost: Record<string, number> = {};
  for (const rid of rids) {
    versionsLost[rid] = await runner.deleteEdges(ns, rid);
    counts.deleted_relation_versions += versionsLost[rid];
    await ops.deleteEvidence(runner, ns, rid);
  }
  await ops.repointRetired(runner, ns, gone, new Map(rids.map((rid) => [rid, survivor])));
  const group: DedupeGroup = {
    from_entity: ends[0],
    type: ends[1],
    to_entity: ends[2],
    survivor,
    duplicates: rids,
    conflicts,
    versions_lost: versionsLost,
  };
  return [counts, false, group];
}

export interface PruneBatch {
  counts: DeleteResult;
  entity_ids: string[];
  relation_ids: string[];
  certified: string[];
  merge_ids: string[];
  decision_steps: string[];
}

/**
 * Read the current relations that start or end at some entities.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param eids (readonly string[]): the entity ids.
 * @return (Map<string, Relation>): the current relations by id.
 */
async function currentTouching(
  runner: GraphPrimitives,
  ns: string,
  eids: readonly string[],
): Promise<Map<string, Relation>> {
  const found = new Map<string, Relation>();
  for (const side of ["from_in", "to_in"] as const) {
    const filter = { from_label: L_ENTITY, to_label: L_ENTITY, current_only: true };
    for (const edge of await ops.edgesAt(runner, ns, filter, side, eids)) {
      if (!EDGE_TYPES.has(edge.type)) found.set(edge.props.id as string, ops.relationOf(edge));
    }
  }
  return found;
}

/**
 * List the subject, value, and about entities of each preference version that takes effect or ends after a time.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param at (Date): the time.
 * @return (Set<string>): the entity ids.
 */
export async function scheduledStanceEntities(runner: GraphPrimitives, ns: string, at: Date): Promise<Set<string>> {
  const scheduled = await ops.scheduledVersions(runner, ns, at, false);
  const stances = [...(scheduled?.values() ?? [])].flat().filter((p) => "stance" in p && ops.pending(p, at));
  return new Set(
    (stances as Preference[]).flatMap((p) => [p.subject_entity, p.value_entity, p.about_entity ?? ""]).filter(Boolean),
  );
}

/**
 * Read every relation version, current or retired, that starts or ends at some entities.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param eids (readonly string[]): the entity ids.
 * @return (Relation[]): the relation versions.
 */
export async function versionsTouching(
  runner: GraphPrimitives,
  ns: string,
  eids: readonly string[],
): Promise<Relation[]> {
  const found: Relation[] = [];
  for (const side of ["from_in", "to_in"] as const) {
    for (const edge of await ops.edgesAt(runner, ns, { from_label: L_ENTITY, to_label: L_ENTITY }, side, eids)) {
      if (!EDGE_TYPES.has(edge.type)) found.push(ops.relationOf(edge));
    }
  }
  return found;
}

/**
 * Return the ids of the relations with a version that starts or ends at some entities.
 *
 * @param versions (readonly Relation[]): relation versions.
 * @param doomed (Iterable<string>): the entity ids.
 * @return (Set<string>): the relation ids.
 */
export function takenBy(versions: readonly Relation[], doomed: Iterable<string>): Set<string> {
  const gone = new Set(doomed);
  return new Set(versions.filter((r) => gone.has(r.from_entity) || gone.has(r.to_entity)).map((r) => r.id));
}

/**
 * Delete the entities a prune planned, after checking the plan again under their locks.
 *
 * Each entity is read again with the current relations that touch it, and those relations' source entities are locked too, so a concurrent certify or edit either lands before the check or waits for the delete. An entity that no longer matches, or that a certified relation (unless includeCertified) or a current or retired relation version holds keeps now connects, or a scheduled preference version now names, is kept. The relations listed are those with a current or retired version the deleted entities took with them, including any created since the scan, and the merges listed are the live merge records they took with them, including any made since the scan.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param eids (readonly string[]): the planned entity ids.
 * @param stillMatches ((e: Entity) => boolean): the prune criteria, applied to the entity as stored now.
 * @param includeCertified (boolean): also delete entities a certified relation connects.
 * @param caps (ReadonlyMap<string, ops.RelationCap>): the schema's max_count limits, to settle endpoints after deletes.
 * @param orphaned (boolean): also keep an entity that something now references (see referencedEntities).
 * @param holds ((r: Relation) => boolean): whether a relation version, current or retired, keeps both its endpoints.
 * @param at (Date): a preference version that takes effect or ends after this keeps the entities it names.
 * @return (PruneBatch): the delete counts, the entities, relations, and live merge records deleted, and the certified relations kept.
 */
export async function pruneEntities(
  runner: GraphPrimitives,
  ns: string,
  eids: readonly string[],
  stillMatches: (e: Entity) => boolean,
  includeCertified: boolean,
  caps: ReadonlyMap<string, ops.RelationCap>,
  orphaned: boolean,
  holds: (r: Relation) => boolean,
  at: Date,
): Promise<PruneBatch> {
  for (const eid of eids) await runner.lockNode(ns, L_ENTITY, eid);
  const planned = new Set(eids);
  const sources = new Set([...(await currentTouching(runner, ns, eids)).values()].map((r) => r.from_entity));
  for (const source of [...sources].filter((s) => !planned.has(s)).sort(comparePy)) {
    await runner.lockNode(ns, L_ENTITY, source);
  }
  let live: string[] = [];
  for (const [eid, props] of await ops.nodesById(runner, ns, L_ENTITY, [...eids])) {
    if (stillMatches(decodeEntity(props))) live.push(eid);
  }
  if (orphaned) live = await unreferenced(runner, ns, live);
  const touching = await currentTouching(runner, ns, live);
  const certified = includeCertified ? [] : [...touching.values()].filter((r) => r.certified_at !== null);
  const versions = await versionsTouching(runner, ns, live);
  const held = new Set([...certified, ...versions.filter(holds)].flatMap((r) => [r.from_entity, r.to_entity]));
  for (const eid of await scheduledStanceEntities(runner, ns, at)) held.add(eid);
  const doomed = live.filter((eid) => !held.has(eid)).sort(comparePy);
  const taken = [...takenBy(versions, doomed)].sort(comparePy);
  const merges = new Set((await liveMergesOf(runner, ns, doomed)).map((row) => row.id as string));
  const counts = await ops.deleteEntities(runner, ns, doomed, caps, "prune");
  return {
    counts,
    entity_ids: doomed,
    relation_ids: taken,
    certified: certified.map((r) => r.id).sort(comparePy),
    merge_ids: [...merges].sort(comparePy),
    decision_steps: [],
  };
}

/**
 * Read the merge records not reverted that some entities survived or were absorbed in.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param eids (readonly string[]): the entity ids.
 * @return (Props[]): the stored merge records; one that names two of the entities is listed twice.
 */
async function liveMergesOf(runner: GraphPrimitives, ns: string, eids: readonly string[]): Promise<Props[]> {
  const found: Props[] = [];
  for (const side of ["survivor_id", "absorbed_id"]) {
    found.push(...(await ops.nodesWhere(runner, ns, L_MERGE, side, eids)).filter((row) => row.reverted_at == null));
  }
  return found;
}

/**
 * Keep the entities that nothing referencedEntities counts references, reading only what touches them.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param eids (readonly string[]): the entity ids.
 * @return (string[]): the ids still orphaned, in the given order.
 */
async function unreferenced(runner: GraphPrimitives, ns: string, eids: readonly string[]): Promise<string[]> {
  if (!eids.length) return [];
  const relations = [...(await currentTouching(runner, ns, eids)).values()];
  const current = { from_label: L_PROFILE, to_label: L_ENTITY, current_only: true };
  const stances = [
    ...(await ops.edgesAt(runner, ns, current, "from_in", eids.map(profileId))),
    ...(await ops.edgesAt(runner, ns, current, "to_in", eids)),
    ...(await ops.preferencesAbout(runner, ns, new Set(eids))),
  ];
  const traces = new Set([
    ...(await ops.tracesTouchingEntities(runner, ns, eids)).keys(),
    ...(await ops.tracesNamingEntities(runner, ns, eids)),
  ]);
  const merged = (await liveMergesOf(runner, ns, eids)).flatMap((m) => [
    m.survivor_id as string,
    m.absorbed_id as string,
  ]);
  const decisions = await ops.getTraces(runner, ns, [...traces].sort(comparePy));
  const used = referenced(relations, stances.map(ops.preferenceOf), decisions, merged);
  for (const row of await ops.nodesWhere(runner, ns, L_EVIDENCE, "target_id", eids)) {
    if (!ops.isHand(row)) used.add(row.target_id as string);
  }
  return eids.filter((eid) => !used.has(eid));
}

/**
 * Read which entities a current relation, current preference, decision, live merge record, or evidence references.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param relations (Relation[]): every current relation.
 * @return (Set<string>): the referenced entity ids; every other entity is orphaned.
 */
export async function referencedEntities(
  runner: GraphPrimitives,
  ns: string,
  relations: Relation[],
): Promise<Set<string>> {
  const preferences = await ops.scan((skip, limit) => ops.listPreferences(runner, ns, { skip, limit }));
  const decisions = await ops.decodeTraces(runner, ns, await scanRows(runner, ns, L_TRACE));
  const evidence = await scanRows(runner, ns, L_EVIDENCE);
  const merged = (await scanLiveMerges(runner, ns)).flatMap((m) => [m.survivor_id as string, m.absorbed_id as string]);
  const used = referenced(relations, preferences, decisions, merged);
  for (const row of evidence) if (!ops.isHand(row)) used.add(row.target_id as string);
  return used;
}

/**
 * Pick the versions of one relation that left the graph before a time.
 *
 * A relation whose newest version a contradiction retired, with the retirement written and in effect, before the time loses every version. Otherwise each older version goes when the version after it was written and took effect before the time, so the newest one always stays and a scheduled version never removes the one it displaces.
 *
 * @param edges (readonly EdgeRow[]): every version of the relation.
 * @param before (Date): the cutoff.
 * @return (EdgeRow[]): the versions to remove, oldest first.
 */
function retiredVersions(edges: readonly EdgeRow[], before: Date): EdgeRow[] {
  const sorted = [...edges].sort((a, b) => ops.revisionOf(a) - ops.revisionOf(b));
  const newest = ops.relationOf(sorted[sorted.length - 1]!);
  const ended = [newest.invalidated_known_at, newest.invalidated_at];
  const cutoff = before.getTime();
  if (!newest.is_current && ended.some((t) => t !== null) && latest(ended).getTime() < cutoff) return sorted;
  const later = sorted.slice(1).map(ops.relationOf);
  return sorted.filter(
    (_, i) => i < later.length && latest([later[i]!.created_at, later[i]!.event_time]).getTime() < cutoff,
  );
}

/**
 * Split relations into those a history compaction deletes whole and those it trims to their later versions.
 *
 * @param versions (ReadonlyMap<string, EdgeRow[]>): every version of each relation, by id.
 * @param before (Date): the cutoff.
 * @param includeCertified (boolean): also delete a retired relation that is certified.
 * @return ([string[], string[], Map<string, EdgeRow[]>]): the relations deleted whole, the certified ones kept, and each trimmed relation with the versions it keeps.
 */
export function planHistory(
  versions: ReadonlyMap<string, EdgeRow[]>,
  before: Date,
  includeCertified: boolean,
): [string[], string[], Map<string, EdgeRow[]>] {
  const whole: string[] = [];
  const certified: string[] = [];
  const keep = new Map<string, EdgeRow[]>();
  for (const [rid, edges] of versions) {
    const doomed = retiredVersions(edges, before);
    if (!doomed.length) continue;
    const gone = new Set(doomed.map(ops.revisionOf));
    if (doomed.length < edges.length)
      keep.set(
        rid,
        edges.filter((e) => !gone.has(ops.revisionOf(e))),
      );
    else if (includeCertified || ops.relationOf(doomed.at(-1)!).certified_at === null) whole.push(rid);
    else certified.push(rid);
  }
  return [whole, certified, keep];
}

/**
 * Find which of some relations a decision uses as a step, so a prune keeps them and deletes no decision.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param rids (readonly string[]): relation ids.
 * @return (Set<string>): the ids among them that some decision step points at.
 */
export async function steppedRelations(
  runner: GraphPrimitives,
  ns: string,
  rids: readonly string[],
): Promise<Set<string>> {
  return new Set(
    (await ops.nodesWhere(runner, ns, L_STEP, "relation_id", rids)).map((step) => step.relation_id as string),
  );
}

/**
 * Read every version of every relation in the namespace, a page at a time.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @return (Map<string, EdgeRow[]>): the versions of each relation, by id in id order.
 */
export async function scanHistory(runner: GraphPrimitives, ns: string): Promise<Map<string, EdgeRow[]>> {
  const found = new Map<string, EdgeRow[]>();
  for (const edge of await ops.allEdges(runner, ns, { from_label: L_ENTITY, to_label: L_ENTITY })) {
    if (!ops.isRelationType(edge.type)) continue;
    const rid = edge.props.id as string;
    found.set(rid, [...(found.get(rid) ?? []), edge]);
  }
  return new Map([...found].sort(([a], [b]) => comparePy(a, b)));
}

/**
 * Remove the versions of some relations retired before a time, rereading them under their source entities' locks.
 *
 * A relation deleted whole goes through the normal delete, unless a decision now uses it as a step. A trimmed relation loses only the versions it drops, so a run cut off part way never touches a version it keeps, and running it again finishes the rest.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param rids (readonly string[]): the planned relation ids.
 * @param before (Date): the cutoff.
 * @param includeCertified (boolean): also delete a retired relation that is certified.
 * @param caps (ReadonlyMap<string, ops.RelationCap>): the schema's max_count limits, to settle endpoints after deletes.
 * @return ([PruneBatch, Map<string, number>]): the delete counts, the relations deleted whole, the certified ones kept, and the ones kept as decision steps, then each trimmed relation with how many versions it lost.
 */
export async function compactHistory(
  runner: GraphPrimitives,
  ns: string,
  rids: readonly string[],
  before: Date,
  includeCertified: boolean,
  caps: ReadonlyMap<string, ops.RelationCap>,
): Promise<[PruneBatch, Map<string, number>]> {
  const found = await ops.relationVersions(runner, ns, rids);
  const sources = new Set([...found.values()].flatMap((edges) => edges.map((e) => e.from_id)));
  await ops.lockNodes(runner, ns, L_ENTITY, [...sources].sort(comparePy));
  const versions = await ops.relationVersions(runner, ns, rids);
  const [planned, certified, keep] = planHistory(versions, before, includeCertified);
  const steps = await steppedRelations(runner, ns, planned);
  const whole = planned.filter((rid) => !steps.has(rid));
  const counts = await ops.deleteRelations(runner, ns, whole, caps);
  const trimmed = new Map<string, number>();
  for (const [rid, edges] of keep) {
    const kept = new Set(edges.map(ops.revisionOf));
    const doomed = [...new Set(versions.get(rid)!.map(ops.revisionOf))]
      .filter((r) => !kept.has(r))
      .sort((a, b) => a - b);
    trimmed.set(rid, await runner.deleteEdges(ns, rid, doomed));
    counts.deleted_relation_versions += trimmed.get(rid)!;
  }
  return [
    {
      counts,
      entity_ids: [],
      relation_ids: whole,
      certified,
      merge_ids: [],
      decision_steps: [...steps].sort(comparePy),
    },
    trimmed,
  ];
}

/**
 * Delete the relations a prune planned, after reading each again under its source entity's lock.
 *
 * A relation that is gone, no longer current, no longer matches, is now certified (unless includeCertified), or that a decision now uses as a step is kept.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param rids (readonly string[]): the planned relation ids.
 * @param stillMatches ((r: Relation) => boolean): the prune criteria, applied to the relation as stored now.
 * @param includeCertified (boolean): also delete certified relations.
 * @param caps (ReadonlyMap<string, ops.RelationCap>): the schema's max_count limits, to settle endpoints after deletes.
 * @return (PruneBatch): the delete counts, the relations deleted, the certified relations kept, and the ones kept as decision steps.
 */
export async function pruneRelations(
  runner: GraphPrimitives,
  ns: string,
  rids: readonly string[],
  stillMatches: (r: Relation) => boolean,
  includeCertified: boolean,
  caps: ReadonlyMap<string, ops.RelationCap>,
): Promise<PruneBatch> {
  const matched: string[] = [];
  const certified: string[] = [];
  for (const rid of rids) {
    const before = await ops.getRelationCurrent(runner, ns, rid);
    if (before === null) continue;
    await runner.lockNode(ns, L_ENTITY, before.from_entity);
    const rel = await ops.getRelationCurrent(runner, ns, rid);
    if (rel === null || !stillMatches(rel)) continue;
    if (rel.certified_at !== null && !includeCertified) certified.push(rid);
    else matched.push(rid);
  }
  const steps = await steppedRelations(runner, ns, matched);
  const doomed = matched.filter((rid) => !steps.has(rid));
  const counts = await ops.deleteRelations(runner, ns, doomed, caps, "prune");
  return {
    counts,
    entity_ids: [],
    relation_ids: doomed,
    certified,
    merge_ids: [],
    decision_steps: [...steps].sort(comparePy),
  };
}

/**
 * A stored evidence row as it reads on another target, under the id derived there.
 *
 * @param row (Props): the stored row.
 * @param target (string): the target it moves to.
 * @return (NodeRow): the new id and the row to write.
 */
export function evidenceAt(row: Props, target: string): NodeRow {
  const evid = evidenceId(target, decodeEvidence(row));
  return [evid, { ...row, id: evid, target_id: target }];
}

/**
 * Move the evidence of any targets that changed id onto their new ids, rederiving each evidence id.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param moved (ReadonlyMap<string, string>): each old target id to its new id.
 */
export async function moveEvidence(
  runner: GraphPrimitives,
  ns: string,
  moved: ReadonlyMap<string, string>,
): Promise<void> {
  const changed = [...moved].filter(([k, v]) => k !== v).map(([k]) => k);
  const rows = await ops.nodesWhere(runner, ns, L_EVIDENCE, "target_id", changed);
  const fresh = rows.map((row) => evidenceAt(row, moved.get(row.target_id as string)!));
  await runner.upsertNodes(ns, L_EVIDENCE, await ops.joinSaid(runner, ns, fresh));
  const old = rows.map((row) => row.id as string);
  await runner.deleteNodes(ns, L_EVIDENCE, old);
}

/**
 * The id each relation takes when its endpoints or type change: derived again when it was derived, else kept.
 *
 * @param edges (readonly EdgeRow[]): the relation versions that move.
 * @param ends (ReadonlyMap<string, string>): each entity id that changes to its new id.
 * @param rtype (string | null): the new relation type, or null to keep each one's type.
 * @return (Map<string, string>): each relation id to its new id.
 */
export function relationIds(edges: readonly EdgeRow[], ends: ReadonlyMap<string, string>, rtype: string | null) {
  const moved = new Map<string, string>();
  for (const e of edges) {
    const [rid, f, t] = [e.props.id as string, e.from_id, e.to_id];
    const derived = rid === relationId(f, e.type, t);
    moved.set(rid, derived ? relationId(ends.get(f) ?? f, rtype ?? e.type, ends.get(t) ?? t) : rid);
  }
  return moved;
}

/**
 * The rows that write every version of some relations onto new endpoints or a new type, under their new ids.
 *
 * @param edges (readonly EdgeRow[]): every version of the relations that move.
 * @param ends (ReadonlyMap<string, string>): each entity id that changes to its new id.
 * @param rtype (string | null): the new relation type, or null to keep each one's type.
 * @param moved (ReadonlyMap<string, string>): each relation id to its new id.
 * @return (EdgeWrite[]): the rows, as createEdges takes them.
 */
function movedRows(
  edges: readonly EdgeRow[],
  ends: ReadonlyMap<string, string>,
  rtype: string | null,
  moved: ReadonlyMap<string, string>,
): EdgeWrite[] {
  return edges.map((e) => {
    const by = (e.props.invalidated_by ?? null) as string | null;
    const props = {
      ...e.props,
      id: moved.get(e.props.id as string)!,
      ...(by ? { invalidated_by: moved.get(by) ?? by } : {}),
    };
    return [rtype ?? e.type, ends.get(e.from_id) ?? e.from_id, ends.get(e.to_id) ?? e.to_id, props];
  });
}

/**
 * Write every version of some relations onto new endpoints or a new type, keeping their history and evidence.
 *
 * The old versions stay for the caller to delete once everything that names them has moved, so a move cut off part way leaves them for the next run to move again.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param edges (readonly EdgeRow[]): every version of the relations that move.
 * @param ends (ReadonlyMap<string, string>): each entity id that changes to its new id.
 * @param rtype (string | null): the new relation type, or null to keep each one's type.
 * @param ids (ReadonlyMap<string, string> | null): each relation id to the id it takes, or null to derive them as relationIds.
 * @return (Map<string, string>): each moved relation id to its new id.
 */
export async function moveRelations(
  runner: GraphPrimitives,
  ns: string,
  edges: readonly EdgeRow[],
  ends: ReadonlyMap<string, string>,
  rtype: string | null = null,
  ids: ReadonlyMap<string, string> | null = null,
): Promise<Map<string, string>> {
  const moved = ids !== null ? new Map(ids) : relationIds(edges, ends, rtype);
  const rows = movedRows(edges, ends, rtype, moved);
  ops.precheckEdges(runner, ns, L_ENTITY, L_ENTITY, rows);
  await ops.schedule(
    runner,
    ns,
    rows.map(([, , , props]) => props),
  );
  await runner.createEdges(ns, L_ENTITY, L_ENTITY, rows);
  await ops.repointRetired(runner, ns, edges, moved);
  await moveEvidence(runner, ns, moved);
  return moved;
}

/**
 * Give every entity of one type a new type and id, and move everything that references it to the new id.
 *
 * An entity keeps the name part of its id under the new type's prefix. Its relations keep every version, and a relation, preference, or decision id derived from it is derived again. Evidence, profiles, decision steps, and the survivor and rewrites of merge records follow. Nothing is written when a new id is already stored by another entity.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param old (string): the type to rename, ignoring letter case.
 * @param type (string): the new type, already validated.
 * @param apply (boolean): write the rename; false only plans it.
 * @return (RenameTypeResult): what moves, and the new ids already stored; throws ConflictError on apply when any is.
 */
export async function renameEntityType(
  runner: GraphPrimitives,
  ns: string,
  old: string,
  type: string,
  apply: boolean,
): Promise<RenameTypeResult> {
  const key = ops.entityTypeKey(old);
  const entities = (await scanEntities(runner, ns)).filter((e) => ops.entityTypeKey(e.type) === key);
  return (await retype(runner, ns, entities, ops.cleanText(old), type, apply))[0];
}

/**
 * Give one entity a new type and id, and move everything that references it to the new id, as a rename does.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param eid (string): the entity id.
 * @param type (string): the new type, already validated.
 * @param schemaCheck (ops.SchemaCheck | undefined): checks the entity under its new type against the schema before the write.
 * @param apply (boolean): write the change; false only plans it, and throws the ConflictError the write would.
 * @return (RetypeResult): the entity under its new id, its old id and type, what moved, and each moved id's new id.
 */
export async function retypeEntity(
  runner: GraphPrimitives,
  ns: string,
  eid: string,
  type: string,
  schemaCheck?: ops.SchemaCheck,
  apply = true,
): Promise<RetypeResult> {
  const id = canonicalEntityId(eid);
  const entity = await ops.getEntity(runner, ns, id);
  if (entity === null) throw await ops.missingEntity(runner, ns, id);
  const nid = `${slug(type)}:${id.slice(id.indexOf(":") + 1)}`;
  const subject = { id: nid, type, name: entity.name, properties: entity.properties };
  await schemaCheck?.(runner, { entities: [subject], relations: [] });
  const [moved, newIds] = await retype(runner, ns, [entity], entity.type, type, apply);
  if (moved.conflicts.length) throw new ConflictError("Entity", moved.conflicts[0]!);
  const retyped = apply ? (await ops.getEntity(runner, ns, nid))! : { ...entity, id: nid, type };
  retyped.outcome = retyped.id !== id || retyped.type !== entity.type ? "updated" : "unchanged";
  return {
    entity: retyped,
    old_id: id,
    old_type: entity.type,
    relations: moved.relations,
    preferences: moved.preferences,
    decisions: moved.decisions,
    new_ids: newIds,
    warnings: [],
  };
}

/**
 * Give some entities a new type and id, and move everything that references them to the new ids.
 *
 * Each old entity is first marked with its new id, everything is written at its new id before the old one is deleted, and the old entities go last, so a run cut off part way leaves them for the next run to finish; the new id of a marked entity is that unfinished run, not a conflict. Another unfinished move of one of them is refused.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param entities (Entity[]): the entities that change type.
 * @param old (string): the type reported as renamed.
 * @param type (string): the new type, already validated.
 * @param apply (boolean): write the change; false only plans it.
 * @return ([RenameTypeResult, Record<string, string>]): what moves, and the new ids already stored, with each moved relation, preference, and decision id to its new id; throws ConflictError on apply when a new id is stored.
 */
async function retype(
  runner: GraphPrimitives,
  ns: string,
  entities: Entity[],
  old: string,
  type: string,
  apply: boolean,
): Promise<[RenameTypeResult, Record<string, string>]> {
  await ops.lockNodes(runner, ns, L_ENTITY, apply ? entities.map((e) => e.id) : []);
  const renamed = entities.map((e) => [e.id, `${slug(type)}:${e.id.slice(e.id.indexOf(":") + 1)}`] as const);
  for (const [, nid] of renamed) requireIdSize("entity", nid);
  const moved = new Map(renamed.filter(([eid, nid]) => eid !== nid));
  const eids = [...moved.keys()];
  const swap = <T extends string | null>(eid: T): T => (moved.get(eid as string) as T) ?? eid;
  const found = new Map<string, EdgeRow>();
  for (const side of ["from_in", "to_in"] as const) {
    for (const e of await ops.edgesAt(runner, ns, { from_label: L_ENTITY, to_label: L_ENTITY }, side, eids)) {
      if (ops.isRelationType(e.type)) found.set(`${e.props.id}\u0000${e.props.revision}`, e);
    }
  }
  const edges = [...found.values()];
  const profiles = eids.map(profileId);
  const touched = new Set([...profiles, ...eids]);
  const prefs = (await ops.allEdges(runner, ns, { from_label: L_PROFILE, to_label: L_ENTITY })).filter((e) =>
    [e.from_id, e.to_id, e.props.about_entity].some((id) => touched.has(id as string)),
  );
  let rids = relationIds(edges, moved, null);
  const considered = await ops.edgesAt(
    runner,
    ns,
    { from_label: L_TRACE, to_label: L_ENTITY, type: R_CONSIDERED },
    "to_in",
    eids,
  );
  const touching = await ops.tracesTouchingEntities(runner, ns, eids);
  const tids = new Set([
    ...touching.keys(),
    ...(
      await ops.tracesTouchingRelations(
        runner,
        ns,
        [...rids].filter(([r, n]) => r !== n).map(([r]) => r),
      )
    ).keys(),
    ...considered.map((e) => e.from_id),
  ]);
  const pids = new Map(prefs.map((e) => [e.props.id as string, preferenceIdAfter(e, swap)]));
  const dids = decisionIds(await ops.getTraces(runner, ns, [...tids].sort(comparePy)), swap);
  const newIds = Object.fromEntries([...rids, ...pids, ...dids].sort(([a], [b]) => comparePy(a, b)));
  const stored = await ops.nodesById(
    runner,
    ns,
    L_ENTITY,
    entities.map((e) => e.id),
  );
  await ops.requireFinished(
    runner,
    ns,
    stored,
    new Map([...moved].map(([eid, nid]) => [eid, ["retype_to", nid] as const])),
  );
  const taken = await ops.nodesById(runner, ns, L_ENTITY, [...moved.values()]);
  const begun = new Map([...moved].map(([eid, nid]) => [eid, ops.beginMove(stored.get(eid)!, "retype_to", nid)]));
  const own = (eid: string, found: Props): boolean => {
    const from = stored.get(eid)!;
    return from.retype_to === found.id && (from.move_id ?? null) === (found.moved_in ?? null);
  };
  const result: RenameTypeResult = {
    dry_run: !apply,
    old,
    new: type,
    entities: entities.length,
    relations: rids.size,
    preferences: new Set(prefs.map((e) => e.props.id)).size,
    decisions: tids.size,
    conflicts: [...moved]
      .filter(([eid, nid]) => taken.has(nid) && !own(eid, taken.get(nid)!))
      .map(([, nid]) => nid)
      .sort(comparePy),
    warnings: [],
  };
  if (!apply) return [result, newIds];
  if (result.conflicts.length) throw new ConflictError("Entity", result.conflicts[0]!);
  for (const e of entities) if (!moved.has(e.id)) await runner.removeNodeLabel(ns, L_ENTITY, e.id, e.type);
  const rows: NodeRow[] = entities.map((e) => {
    const kept = ops.propertyHistory(stored.get(e.id));
    if (begun.has(e.id)) {
      for (const mark of Object.keys(ops.moveMarks(kept))) delete kept[mark];
      kept.moved_in = begun.get(e.id)!.move_id;
    }
    return [swap(e.id), { ...encodeEntityProps({ ...e, ns, id: swap(e.id), type }), ...kept }];
  });
  ops.precheckNodes(runner, ns, L_ENTITY, rows);
  await runner.upsertNodes(ns, L_ENTITY, [...begun]);
  await runner.upsertNodes(ns, L_ENTITY, rows, { extra_label: type });
  rids = await moveRelations(runner, ns, edges, moved);
  await moveEvidence(runner, ns, moved);
  for (const row of (await ops.nodesById(runner, ns, L_PROFILE, profiles)).values()) {
    await ops.ensureProfile(runner, ns, swap(row.subject_entity as string), fromIso(row.created_at)!);
  }
  const links: EdgeWrite[] = prefs.map((e) => {
    const p = e.props as { id: string; subject_entity: string; key: string; about_entity?: string | null };
    const [subject, value] = [swap(p.subject_entity), swap(e.to_id)];
    const props = { ...p, id: pids.get(p.id)!, subject_entity: subject, about_entity: swap(p.about_entity ?? null) };
    return [e.type, profileId(subject), value, props];
  });
  for (const [, , , props] of links) {
    const by = pids.get(props.invalidated_by as string);
    if (by !== undefined) props.invalidated_by = by;
  }
  await ops.schedule(
    runner,
    ns,
    links.map(([, , , props]) => props),
  );
  await runner.createEdges(ns, L_PROFILE, L_ENTITY, links);
  await moveTraces(runner, ns, tids, swap, rids);
  await moveEvidence(runner, ns, new Map([...pids, ...dids]));
  await ops.renameStatedRefs(runner, ns, [...pids.values(), ...dids.values()], moved);
  const merges = await ops.nodesWhere(runner, ns, L_MERGE, "survivor_id", eids);
  await runner.upsertNodes(
    ns,
    L_MERGE,
    merges.map((m) => [m.id as string, { ...m, survivor_id: swap(m.survivor_id as string) }]),
  );
  await moveMergeRewrites(runner, ns, moved, { relation: rids, preference: pids, decision: dids });
  for (const did of [...tids].sort(comparePy)) {
    if (dids.get(did) !== did) await ops.deleteMovedTrace(runner, ns, did, touching.get(did));
  }
  await ops.clearPendingTombstones(
    runner,
    ns,
    "entity",
    new Map(entities.filter((e) => moved.has(e.id)).map((e) => [e.id, e.created_at])),
  );
  await ops.clearPendingTombstones(
    runner,
    ns,
    "relation",
    new Map([...ops.firstCreated(edges)].filter(([rid]) => rids.get(rid) !== rid)),
  );
  const types = [...new Set(edges.map((e) => e.type))].sort(comparePy);
  for (const eid of eids) for (const rtype of types) await runner.deleteEdgesTouchingByType(ns, L_ENTITY, eid, rtype);
  await moveTraces(runner, ns, (await ops.tracesTouchingEntities(runner, ns, eids)).keys(), swap, rids);
  await runner.deleteNodes(ns, L_PROFILE, profiles);
  await ops.deleteEntityNodes(runner, ns, eids);
  return [result, newIds];
}

/**
 * The id a preference takes when its entities move: derived again when it was derived, else kept.
 *
 * @param edge (EdgeRow): the preference edge.
 * @param swap (<T extends string | null>(eid: T) => T): each entity id to its new id.
 * @return (string): its new id.
 */
function preferenceIdAfter(edge: EdgeRow, swap: <T extends string | null>(eid: T) => T): string {
  const p = edge.props as { id: string; subject_entity: string; key: string };
  const stance = preferenceStanceOf(edge.type)!;
  if (p.id !== preferenceId(p.subject_entity, stance, p.key, edge.to_id)) return p.id;
  return preferenceId(swap(p.subject_entity), stance, p.key, swap(edge.to_id));
}

/**
 * The id each decision takes when its actor moves: derived again when it was derived, else kept.
 *
 * @param traces (readonly DecisionTrace[]): the decisions.
 * @param swap (<T extends string | null>(eid: T) => T): each entity id to its new id.
 * @return (Map<string, string>): each decision id to its new id.
 */
function decisionIds(
  traces: readonly DecisionTrace[],
  swap: <T extends string | null>(eid: T) => T,
): Map<string, string> {
  return new Map(
    traces.map((d) => [
      d.id,
      d.id === decisionId(d.actor_entity, d.title) ? decisionId(swap(d.actor_entity), d.title) : d.id,
    ]),
  );
}

/**
 * Write some decisions at their new ids with their references moved, rereading each step's relation ends.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param tids (Iterable<string>): the decision ids.
 * @param swap (<T extends string | null>(eid: T) => T): each entity id to its new id.
 * @param rids (ReadonlyMap<string, string>): each moved relation id to its new id.
 * @return (Map<string, string>): each decision id to its new id.
 */
async function moveTraces(
  runner: GraphPrimitives,
  ns: string,
  tids: Iterable<string>,
  swap: <T extends string | null>(eid: T) => T,
  rids: ReadonlyMap<string, string>,
): Promise<Map<string, string>> {
  const traces = await ops.getTraces(runner, ns, [...tids].sort(comparePy));
  const dids = decisionIds(traces, swap);
  for (const d of traces) {
    await ops.upsertTrace(runner, ns, {
      ...d,
      tid: dids.get(d.id)!,
      step_rel_ids: d.steps.map((s) => rids.get(s.relation_id) ?? s.relation_id),
      actor_entity: swap(d.actor_entity),
      outcome_entity: swap(d.outcome_entity),
      alternative_entities: d.alternative_entities.map(swap),
    });
  }
  return dids;
}

/**
 * A merge rewrite pointed at the new ids of what a retype moved: its object, and what that object references.
 *
 * The original keeps its entity ids, which unmerge reads back through the rewritten ones once they are gone.
 *
 * @param rw (JsonObject): the rewrite as stored.
 * @param ents (ReadonlyMap<string, string>): each entity id that changes to its new id.
 * @param idsByKind (Record<string, ReadonlyMap<string, string>>): each moved relation, preference, and decision id by kind.
 * @return (JsonObject): the rewrite at its new ids.
 */
function movedRewrite(
  rw: JsonObject,
  ents: ReadonlyMap<string, string>,
  idsByKind: Record<string, ReadonlyMap<string, string>>,
): JsonObject {
  const rids = idsByKind.relation!;
  const own = idsByKind[rw.kind as string]!;
  const at = (m: ReadonlyMap<string, string>, v: JsonValue | undefined): JsonValue =>
    typeof v === "string" ? (m.get(v) ?? v) : (v ?? null);
  const out: JsonObject = Object.fromEntries(
    Object.entries(rw.rewritten as JsonObject).map(([k, v]) => [k, k.endsWith("_entity") ? at(ents, v) : v]),
  );
  out.id = at(own, out.id);
  if ("alternative_entities" in out)
    out.alternative_entities = (out.alternative_entities as string[]).map((a) => at(ents, a));
  let original = rw.original as JsonObject;
  if ("steps" in out) {
    out.steps = (out.steps as string[]).map((s) => at(rids, s));
    original = { ...original, steps: ((original.steps ?? []) as string[]).map((s) => at(rids, s)) };
  }
  return { ...rw, id: at(own, rw.id), original, rewritten: out };
}

/**
 * Point the rewrites of every live merge at the new ids of what a retype moved, so an unmerge undoes them there.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param ents (ReadonlyMap<string, string>): each entity id that changes to its new id.
 * @param idsByKind (Record<string, ReadonlyMap<string, string>>): each moved relation, preference, and decision id by kind.
 * @return (Promise<void>): nothing.
 */
async function moveMergeRewrites(
  runner: GraphPrimitives,
  ns: string,
  ents: ReadonlyMap<string, string>,
  idsByKind: Record<string, ReadonlyMap<string, string>>,
): Promise<void> {
  const wanted = (await scanLiveMerges(runner, ns)).flatMap((m) =>
    Array.from({ length: Number(m.rewrite_entries ?? 0) || 0 }, (_, seq) =>
      mergeEntryId(m.id as string, "rewrite", seq),
    ),
  );
  const rows: NodeRow[] = [];
  for (const row of (await ops.nodesById(runner, ns, L_MERGE_ENTRY, wanted)).values()) {
    const rw = loadsStored<JsonObject>(row, "value_json", {}, "object");
    const moved = movedRewrite(rw, ents, idsByKind);
    if (!deepEqual(moved, rw)) rows.push([row.id as string, { ...row, value_json: dumps(moved) }]);
  }
  ops.precheckNodes(runner, ns, L_MERGE_ENTRY, rows);
  if (rows.length) await runner.upsertNodes(ns, L_MERGE_ENTRY, rows);
}

/**
 * Give every relation of one type, with every version, a new type, deriving its id again when it was derived.
 *
 * Evidence, decision steps, and the relations each one retired follow the new ids before the old versions are deleted, so a run cut off part way leaves them for the next run to finish. Nothing is written when a new id is already stored by another relation.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param old (string): the relation type to rename, in any spelling normalizeRelType accepts.
 * @param type (string): the new relation type, already normalized and validated.
 * @param apply (boolean): write the rename; false only plans it.
 * @return (RenameTypeResult): what moves, and the new ids already stored; throws ConflictError on apply when any is.
 */
export async function renameRelationType(
  runner: GraphPrimitives,
  ns: string,
  old: string,
  type: string,
  apply: boolean,
): Promise<RenameTypeResult> {
  const rtype = normalizeRelType(old);
  const result: RenameTypeResult = {
    dry_run: !apply,
    old: rtype,
    new: type,
    entities: 0,
    relations: 0,
    preferences: 0,
    decisions: 0,
    conflicts: [],
    warnings: [],
  };
  if (rtype === type) return result;
  const edges = await ops.allEdges(runner, ns, { from_label: L_ENTITY, to_label: L_ENTITY, type: rtype });
  const sources = [...new Set(edges.map((e) => e.from_id))].sort(comparePy);
  await ops.lockNodes(runner, ns, L_ENTITY, apply ? sources : []);
  const rids = relationIds(edges, new Map(), type);
  const changed = [...rids].filter(([rid, nid]) => rid !== nid).map(([rid]) => rid);
  const tids = await ops.tracesTouchingRelations(runner, ns, changed);
  const fresh = new Set(changed.map((rid) => rids.get(rid)!));
  result.relations = rids.size;
  result.decisions = tids.size;
  result.conflicts = await takenRelations(runner, ns, movedRows(edges, new Map(), type, rids), fresh);
  if (!apply) return result;
  if (result.conflicts.length) throw new ConflictError("Relation", result.conflicts[0]!);
  await ops.repointSteps(runner, ns, tids.keys(), await moveRelations(runner, ns, edges, new Map(), type), true);
  const dropped = new Set(changed);
  await ops.clearPendingTombstones(
    runner,
    ns,
    "relation",
    new Map([...ops.firstCreated(edges)].filter(([rid]) => dropped.has(rid))),
  );
  for (const source of sources) await runner.deleteEdgesTouchingByType(ns, L_ENTITY, source, rtype);
  return result;
}

/**
 * The ids among some new relation ids that hold a stored version other than the rows a move writes there.
 *
 * A version a move already wrote is the move's own unfinished run, not a conflict.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param rows (readonly EdgeWrite[]): the rows the move writes, as createEdges takes them.
 * @param ids (ReadonlySet<string>): the new ids to check.
 * @return (string[]): the ids taken by another relation, sorted.
 */
async function takenRelations(
  runner: GraphPrimitives,
  ns: string,
  rows: readonly EdgeWrite[],
  ids: ReadonlySet<string>,
): Promise<string[]> {
  const planned = rows.filter((row) => ids.has(row[3].id as string));
  const ours = (e: EdgeRow) =>
    planned.some(([t, f, to, props]) => e.type === t && e.from_id === f && e.to_id === to && deepEqual(e.props, props));
  const stored = await ops.relationVersions(runner, ns, [...ids].sort(comparePy));
  return [...stored]
    .filter(([, versions]) => !versions.every(ours))
    .map(([rid]) => rid)
    .sort(comparePy);
}

/**
 * Collect the entity ids that current relations, current preferences, decisions, and live merges reference.
 *
 * @param relations (Relation[]): every current relation.
 * @param preferences (Preference[]): every current preference.
 * @param decisions (DecisionTrace[]): every decision.
 * @param merged (Iterable<string>): the entity ids a live merge record references.
 * @return (Set<string>): the referenced entity ids.
 */
function referenced(
  relations: Relation[],
  preferences: Preference[],
  decisions: DecisionTrace[],
  merged: Iterable<string>,
): Set<string> {
  const used = new Set<string>(merged);
  for (const r of relations) used.add(r.from_entity).add(r.to_entity);
  for (const p of preferences)
    for (const eid of [p.subject_entity, p.value_entity, p.about_entity]) if (eid) used.add(eid);
  for (const d of decisions) {
    for (const eid of [d.actor_entity, d.outcome_entity, ...d.alternative_entities]) if (eid) used.add(eid);
    for (const step of d.steps) used.add(step.from_entity).add(step.to_entity);
  }
  return used;
}

/**
 * Find what makes a graph a weak source of answers, without changing it.
 *
 * orphan_entity: an entity no current relation, preference, decision, or live merge record references; a merge survivor is kept off it, since deleting it would delete the merge and lose its unmerge. unsupported_fact: a current relation with no evidence record. stale_decision_step: a decision with a step whose relation is no longer current. type_off_schema: with a schema, an entity other than a placeholder, or a relation, whose type it does not declare. missing_required_property, property_type_mismatch, property_rule_violation, undeclared_property, endpoint_type_violation, and cardinality_violation: with a schema, a stored entity or current relation that the insert warning of that code would name, counting current relations against max_count only. unresolved_placeholder: a placeholder entity that no insert has filled in yet.
 *
 * @param entities (Entity[]): every entity.
 * @param relations (Relation[]): every current relation.
 * @param preferences (Preference[]): every current preference.
 * @param decisions (DecisionTrace[]): every decision.
 * @param supported (ReadonlySet<string>): the ids that have at least one evidence record.
 * @param schema (ParsedSchema | null): the schema, or null to skip the schema checks.
 * @param merged (Iterable<string>): the entity ids a live merge record references.
 * @return (LintIssue[]): each problem found, with its count and the first ids in id order.
 */
export function lint(
  entities: Entity[],
  relations: Relation[],
  preferences: Preference[],
  decisions: DecisionTrace[],
  supported: ReadonlySet<string>,
  schema: ParsedSchema | null,
  merged: Iterable<string> = [],
): LintIssue[] {
  const used = referenced(relations, preferences, decisions, merged);
  const current = new Set(relations.map((r) => r.id));
  const found: Array<[LintIssue["code"], string[]]> = [
    ["orphan_entity", entities.filter((e) => !used.has(e.id)).map((e) => e.id)],
    ["unsupported_fact", relations.filter((r) => !supported.has(r.id)).map((r) => r.id)],
    ["stale_decision_step", decisions.filter((d) => d.steps.some((s) => !current.has(s.relation_id))).map((d) => d.id)],
    ["type_off_schema", []],
  ];
  if (schema !== null) {
    const names = new Set(schema.entities.map((t) => t.name));
    const declared = relationIndex(schema);
    found[3]![1] = [
      ...entities.filter((e) => !e.placeholder && !names.has(canonicalEntityType(e.type, schema))).map((e) => e.id),
      ...relations
        .filter((r) => !declared.has(normalizeRelType(canonicalRelationType(r.type, schema))))
        .map((r) => r.id),
    ];
    found.push(...schemaViolations(entities, relations, schema));
  }
  found.push(["unresolved_placeholder", entities.filter((e) => e.placeholder).map((e) => e.id)]);
  return issues(found);
}

/**
 * Turn each lint code's findings into an issue with its severity, their count and the first five in order.
 *
 * @param found (Array<[LintIssue["code"], string[]]>): each lint code with what it found.
 * @return (LintIssue[]): the issues, in code order, empty ones skipped.
 */
function issues(found: Array<[LintIssue["code"], string[]]>): LintIssue[] {
  return found
    .filter(([, ids]) => ids.length)
    .map(([code, ids]) => ({
      code,
      severity: LINT_SEVERITY[code],
      count: ids.length,
      sample: [...ids].sort(comparePy).slice(0, LINT_SAMPLE),
    }));
}

/**
 * Lint a store's name lookups: display columns that have no pg_trgm index, for a store that reports them.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @return (LintIssue[]): a missing_trgm_index issue whose sample holds the CREATE INDEX statements, or none.
 */
export async function indexLint(runner: GraphPrimitives): Promise<LintIssue[]> {
  return issues([["missing_trgm_index", (await runner.missingNameIndexes?.()) ?? []]]);
}

/**
 * Lint an empty namespace: the namespaces holding data whose names differ from it only by case or separators.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @return (LintIssue[]): a similar_namespace issue whose sample holds their names, or none.
 */
export async function namespaceLint(runner: GraphPrimitives, ns: string): Promise<LintIssue[]> {
  return issues([["similar_namespace", ops.similarNamespaces(ns, await ops.listNamespaces(runner))]]);
}

/**
 * The type of each entity, a placeholder's spelled as a stored entity of the same type, ignoring case, spells it.
 *
 * @param entities (Entity[]): the entities.
 * @return (Array<{ type: string }>): their types, in order.
 */
function entityTypes(entities: Entity[]): Array<{ type: string }> {
  const spelled = new Map<string, string>();
  for (const e of entities) {
    const key = ops.entityTypeKey(e.type);
    if (!e.placeholder && !spelled.has(key)) spelled.set(key, e.type);
  }
  return entities.map((e) => ({ type: e.placeholder ? (spelled.get(ops.entityTypeKey(e.type)) ?? e.type) : e.type }));
}

/**
 * Count items by type, keys sorted.
 *
 * @param items (Array<{ type: string }>): the entities or relations.
 * @return (Record<string, number>): each type with its count, in type order.
 */
function byType(items: Array<{ type: string }>): Record<string, number> {
  const counts = new Map<string, number>();
  for (const { type } of items) counts.set(type, (counts.get(type) ?? 0) + 1);
  return Object.fromEntries([...counts].sort(([a], [b]) => comparePy(a, b)));
}

/**
 * Count what a namespace holds and lint it, reading every item a page at a time.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param schema (ParsedSchema | null): the schema to check types against, or null.
 * @return ([ReadinessCounts, LintIssue[]]): the counts of entities, current relations, current preferences, decisions, and sources with a version not replaced, entities and current relations by type, and the lint issues.
 */
export async function inspect(
  runner: GraphPrimitives,
  ns: string,
  schema: ParsedSchema | null,
): Promise<[ReadinessCounts, LintIssue[]]> {
  const at = await ops.readAt(runner, ns);
  const entities = await scanEntities(runner, ns);
  const relations = await scanRelations(runner, ns, at);
  const preferences = await ops.preferencesAsOf(runner, ns, at);
  const decisions = await ops.decodeTraces(runner, ns, await scanRows(runner, ns, L_TRACE));
  const cutoff = at === null ? now() : at.valid;
  const inEffect = decisions.filter(
    (d) =>
      epochMicros(ops.effectiveTime(d)) <= epochMicros(cutoff) && (at === null || ops.knownBy(d.created_at, at.known)),
  );
  const sources = await scanRows(runner, ns, L_SOURCE);
  const versions = await scanRows(runner, ns, L_SOURCE_VERSION);
  const live = new Set(versions.filter((row) => (row.replaced_by ?? null) === null).map((row) => row.source_id));
  const evidence = await scanRows(runner, ns, L_EVIDENCE);
  const counts = {
    entities: entities.length,
    relations: relations.length,
    preferences: preferences.length,
    decisions: inEffect.length,
    sources: sources.filter((row) => live.has(row.source_id)).length,
    entity_types: byType(entityTypes(entities)),
    relation_types: byType(relations),
  };
  const supported = new Set(evidence.filter((row) => !ops.isHand(row)).map((row) => row.target_id as string));
  const merged = (await scanLiveMerges(runner, ns)).flatMap((m) => [m.survivor_id as string, m.absorbed_id as string]);
  return [counts, lint(entities, relations, preferences, decisions, supported, schema, merged)];
}

/**
 * Rename, drop, or default one property key on every entity of a type, checking the result against the schema.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param type (string): the type key to match, as entityTypeKey gives it.
 * @param action (string): "rename", "drop", or "default".
 * @param fromKey (string | null): the key rename moves.
 * @param toKey (string | null): the key rename moves it to.
 * @param key (string | null): the key drop removes or default sets.
 * @param value (JsonValue): the value default sets.
 * @param apply (boolean): write the change; false only plans it.
 * @param canonical ((type: string) => string | undefined): maps a stored type to its schema type name, as entities.list does.
 * @param schemaCheck (ops.SchemaCheck | undefined): checks the changed entities against the schema, counting only new violations.
 * @return (MigrateAttributesResult): what changes, throwing ConflictError on apply when a rename target is taken.
 */
export async function migrateAttributes(
  runner: GraphPrimitives,
  ns: string,
  type: string,
  action: string,
  fromKey: string | null,
  toKey: string | null,
  key: string | null,
  value: JsonValue,
  apply: boolean,
  canonical?: (type: string) => string,
  schemaCheck?: ops.SchemaCheck,
): Promise<MigrateAttributesResult> {
  const result: MigrateAttributesResult = { dry_run: !apply, entities: 0, conflicts: [], warnings: [] };
  const planned: Array<{ id: string; updates: JsonObject; removes: string[]; row: NodeRow; type: string }> = [];
  const subjects: SchemaSubject["entities"][number][] = [];
  const befores: SchemaSubject["entities"][number][] = [];
  for (let entity of await scanEntities(runner, ns)) {
    if (ops.entityTypeKey(entity.type, canonical) !== type) continue;
    let stored: Props | undefined;
    if (apply) {
      await runner.lockNode(ns, L_ENTITY, entity.id);
      stored = (await runner.getNode(ns, L_ENTITY, entity.id)) ?? undefined;
      const current = stored && decodeEntity(stored);
      if (!current || ops.entityTypeKey(current.type, canonical) !== type) continue;
      entity = current;
    }
    const props = entity.properties;
    const updates: JsonObject = {};
    const removes: string[] = [];
    if (action === "rename") {
      if (!Object.hasOwn(props, fromKey!)) continue;
      if (Object.hasOwn(props, toKey!)) {
        result.conflicts.push(entity.id);
        continue;
      }
      updates[toKey!] = props[fromKey!]!;
      removes.push(fromKey!);
    } else if (action === "drop") {
      if (!Object.hasOwn(props, key!)) continue;
      removes.push(key!);
    } else {
      if (Object.hasOwn(props, key!)) continue;
      updates[key!] = value;
    }
    result.entities++;
    const properties = { ...props, ...updates };
    for (const k of removes) delete properties[k];
    subjects.push({ id: entity.id, type: entity.type, name: entity.name, properties });
    befores.push({ id: entity.id, type: entity.type, name: entity.name, properties: props });
    if (apply) {
      const ts = now();
      const encoded = {
        ...encodeEntityProps({ ...entity, ns, properties, updated_at: ts }),
        ...ops.propertyHistory(stored, properties, ts),
      };
      planned.push({ id: entity.id, updates, removes, row: [entity.id, encoded], type: entity.type });
    }
  }
  result.conflicts.sort(comparePy);
  if (subjects.length)
    await schemaCheck?.(runner, { entities: subjects, relations: [] }, { entities: befores, relations: [] });
  if (!apply) return result;
  const taken = result.conflicts[0];
  if (taken !== undefined) {
    throw new ConflictError(
      "Entity",
      taken,
      `cannot rename property ${pyRepr(fromKey)} to ${pyRepr(toKey)}: entity ${pyRepr(taken)} already has ${pyRepr(toKey)}`,
    );
  }
  ops.precheckNodes(
    runner,
    ns,
    L_ENTITY,
    planned.map((p) => p.row),
  );
  if (action === "rename") {
    await ops.renameStated(
      runner,
      ns,
      planned.map((p) => p.id),
      fromKey!,
      toKey!,
    );
  } else {
    const edits = planned.map((p) => [p.id, { properties: p.updates, remove_properties: p.removes }] as const);
    await ops.editHand(runner, ns, new Map(edits));
  }
  for (const p of planned) {
    await ops.preserveEntityWrites(runner, ns, [[p.id, { properties: p.updates, remove_properties: p.removes }]]);
    await runner.upsertNode(ns, L_ENTITY, p.id, p.row[1], { extra_label: p.type });
  }
  return result;
}
