import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes, randomInt } from "node:crypto";

import {
  ConflictError,
  errorReason,
  NotFoundError,
  RETYPE_HINT,
  StoreError,
  TransientError,
  ValidationError,
} from "./errors.js";
import * as ids from "./ids.js";
import { casefold, unfold } from "./internal/casefold.js";
import { warnSchema } from "./internal/execution.js";
import { dumps, loads, loadsStored } from "./internal/json.js";
import { log } from "./internal/log.js";
import { comparePy, deepEqual, isPlainObject, pyJsonDumps, pyRepr, pyStrip } from "./internal/py.js";
import { endOfMilli, epochMicros, fromIso, jsonIso, now, toIso } from "./internal/time.js";
import { ALNUM_CLASS, lower } from "./internal/unicode.js";
import {
  childEdgeId,
  EDGE_TYPES,
  L_CHUNK,
  L_EMBEDDING,
  L_ENTITY,
  L_EVIDENCE,
  L_MERGE,
  L_MERGE_ENTRY,
  L_PROFILE,
  L_SCHEDULE,
  L_SCHEMA,
  L_SOURCE,
  L_SOURCE_COUNT,
  L_SOURCE_VERSION,
  L_STEP,
  L_TOMBSTONE,
  L_TRACE,
  L_WRITE_GENERATION,
  LABELS,
  PREFERENCE_EDGE_TYPES,
  preferenceEdgeType,
  preferenceStanceOf,
  R_CONSIDERED,
  R_FROM,
  R_HAS_CHUNK,
  R_HAS_PROFILE,
  R_HAS_STEP,
  R_HAS_VERSION,
  R_MADE_DECISION,
  R_RESULTED_IN,
  R_TO,
} from "./labels.js";
import {
  type CorrectedPreference,
  type CorrectedRelation,
  type DateTimeInput,
  DEFAULT_STANCE,
  type DecisionStep,
  type DecisionTrace,
  type DeleteResult,
  type Entity,
  type Evidence,
  type EvidenceRecord,
  entityError,
  type HeldFact,
  type InsertResult,
  type InsertWarning,
  insertWarning,
  type JsonObject,
  type NamespaceInfo,
  type Outcome,
  type ParsedDecisionTraceInput,
  type ParsedEntityInput,
  type ParsedEvidenceInput,
  type ParsedExtraction,
  type ParsedPreferenceInput,
  type ParsedRelationInput,
  type Preference,
  type Relation,
  type SourceEraseResult,
  type SourceInfo,
  Stance,
  Status,
  type StatusChange,
  type Tombstone,
} from "./models.js";
import type {
  EdgeRow,
  EdgeWrite,
  GraphPrimitives,
  MatchEdgesOptions,
  MatchNodesOptions,
  NodeRow,
  Props,
} from "./protocols.js";
import type { ParsedSchema, SchemaSubject } from "./schema.js";
import {
  ABOUT_DROPPED,
  decodeEntity,
  decodeEvidence,
  decodePreference,
  decodeRelation,
  decodeSourceVersion,
  decodeTrace,
  encodeEntityProps,
  encodeEvidenceProps,
  encodePreferenceProps,
  encodeRelationProps,
  encodeTraceProps,
  evidenceOf,
} from "./serde.js";
import {
  checkOptions,
  hasControl,
  hasSurrogate,
  isRelativeTime,
  isUnstorable,
  keysOf,
  parseTime,
  requireBool,
  requireDatetime,
  requireInt,
  requireJsonMapping,
  requireList,
  requireOptionalText,
  requireStr,
  requireStrMapping,
  requireUnit,
  suggestKey,
  typeName,
} from "./validate.js";

type Runner = GraphPrimitives;
export type SchemaCheck = (runner: Runner, subject: SchemaSubject, before?: SchemaSubject) => Promise<void>;

export const NO_DELETES: Readonly<DeleteResult> = Object.freeze({
  warnings: [],
  deleted_entities: 0,
  deleted_relation_versions: 0,
  deleted_decisions: 0,
  deleted_preference_versions: 0,
  restored_relations: 0,
});

const RESERVED_LABELS = new Set(LABELS.map(lower));
export const SCHEDULE_MONTH = /^m[0-9]{6}$/;
const SCHEDULE_BUCKET = 32;
const TYPE_CHAR = new RegExp(`[${ALNUM_CLASS} _.-]`, "u");
export const ENTITY_UPDATE_FIELDS = keysOf<UpdateEntityFields>({
  type: true,
  name: true,
  aliases: true,
  external_ids: true,
  properties: true,
  remove_aliases: true,
  remove_properties: true,
});
const DECISION_UPDATE_FIELDS = keysOf<UpdateTraceFields>({
  title: true,
  steps: true,
  actor_entity: true,
  summary: true,
  rationale: true,
  outcome_entity: true,
  alternative_entities: true,
  status: true,
  event_time: true,
  clear: true,
});
export const PREFERENCE_CLEARABLE = ["strength", "about_entity", "event_time"] as const;
export const DECISION_CLEARABLE = [
  "actor_entity",
  "summary",
  "rationale",
  "outcome_entity",
  "alternative_entities",
  "steps",
  "event_time",
] as const;
const LIST_FIELDS: readonly string[] = ["alternative_entities", "steps"];
const STANCES: readonly Stance[] = [...Stance.options].sort();
const STATUSES: readonly Status[] = [...Status.options].sort();
const ENDPOINT_HINT = "create the entities first, then reference them by id ('type:name')";

export const cleanText = ids.cleanName;

/**
 * The key entity type filters compare on: the cleaned type, through canonical when given, case-folded.
 *
 * @param etype (string): the entity type.
 * @param canonical ((type: string) => string | undefined): maps a type to its schema type name, or undefined for no schema.
 * @return (string): the comparison key.
 */
export function entityTypeKey(etype: string, canonical?: (type: string) => string): string {
  const clean = cleanText(etype);
  return casefold(canonical ? canonical(clean) : clean);
}

const idOf = (props: Props): string => props.id as string;

/**
 * Reject a relation type that names one of SelfGraph's internal edge types.
 *
 * @param rtype (string): the normalized relation type.
 * @param given (string): the type as the caller wrote it, for the message.
 */
export function rejectReservedRelType(rtype: string, given: string): void {
  if (EDGE_TYPES.has(rtype)) {
    throw new ValidationError(`relation type ${pyRepr(given)} is reserved for internal use; choose another type`);
  }
}

/**
 * Reject an entity id whose type prefix is not the id form of the entity's type.
 *
 * @param eid (string): the canonical entity id.
 * @param type (string): the entity type, after schema alias canonicalization.
 * @return (void): nothing; throws ValidationError when the prefix and the type differ.
 */
function requireIdMatchesType(eid: string, type: string): void {
  const expected = ids.slug(type);
  if (eid.slice(0, eid.indexOf(":")) !== expected) {
    throw new ValidationError(`id ${pyRepr(eid)} does not match type ${pyRepr(type)} (expected prefix '${expected}:')`);
  }
}

/**
 * Compare two preference strengths, allowing for FalkorDB returning a stored float at 15 significant digits.
 *
 * @param left (number | null | undefined): the first strength.
 * @param right (number | null | undefined): the second strength.
 * @return (boolean): whether they are the same strength.
 */
function sameStrength(left: number | null | undefined, right: number | null | undefined): boolean {
  if (left == null || right == null) return left === right;
  return Math.abs(left - right) <= 1e-14 * Math.max(Math.abs(left), Math.abs(right));
}

/**
 * Validate an entity's type, name, and resolved id before writing.
 *
 * @param eid (unknown): the resolved entity id.
 * @param type (unknown): the entity type, used as a backend label.
 * @param name (unknown): the entity name.
 */
export function validateEntityIdentity(eid: unknown, type: unknown, name: unknown): void {
  if (typeof eid !== "string") throw new ValidationError(`entity id must be a string, got ${typeName(eid)}`);
  if (typeof type !== "string" || typeof name !== "string" || !pyStrip(type) || !pyStrip(name)) {
    throw new ValidationError(
      "entity type and name cannot be empty; an entity needs both, e.g. type='Person', name='Jane Doe'",
      { field: typeof type !== "string" || !pyStrip(type) ? "type" : "name" },
    );
  }
  if (RESERVED_LABELS.has(lower(pyStrip(type)))) {
    throw new ValidationError(`entity type ${pyRepr(type)} is reserved for internal use; choose another type`);
  }
  if (type.includes("`")) throw new ValidationError("entity type cannot contain a backtick");
  ids.rejectTypeColon(type);
  if (hasControl(name) || hasControl(type)) {
    throw new ValidationError("entity type and name cannot contain control or surrogate characters");
  }
  if (![...type].every((ch) => TYPE_CHAR.test(ch) || ids.isMark(ch))) {
    throw new ValidationError(
      `entity type ${pyRepr(type)} can only contain letters, digits, spaces, '_', '-', and '.'`,
    );
  }
  if (hasControl(eid)) throw new ValidationError("entity id cannot contain control or surrogate characters");
  ids.requireEntityShape(eid);
  const prefix = eid.slice(0, eid.indexOf(":"));
  if (ids.RESERVED_ID_PREFIXES.has(lower(prefix))) {
    throw new ValidationError(`entity id prefix ${pyRepr(prefix)} is reserved for internal use`);
  }
  ids.requireIdSize("entity", eid);
}

export function validateStrength(strength: unknown): void {
  if (strength != null) requireUnit("preference strength", strength);
}

/**
 * Validate a caller-chosen relation, preference, or decision id, which must carry its own kind as prefix.
 *
 * @param kind (string): the object kind and required id prefix.
 * @param oid (unknown): the id, or null to skip the check.
 */
export function validateOwnId(kind: string, oid: unknown): void {
  if (oid == null) return;
  if (typeof oid !== "string")
    throw new ValidationError(`${kind} id must be a string, got ${typeName(oid)}`, { field: "id" });
  if (!oid) throw new ValidationError(`${kind} id cannot be empty`, { field: "id" });
  if (hasControl(oid))
    throw new ValidationError(`${kind} id cannot contain control or surrogate characters`, { field: "id" });
  ids.requireIdSize(kind, oid);
  const sep = oid.indexOf(":");
  const prefix = sep >= 0 ? lower(oid.slice(0, sep)) : "";
  if (prefix !== kind)
    throw new ValidationError(`${kind} id must start with '${kind}:', got ${pyRepr(oid)}`, { field: "id" });
  if (!pyStrip(oid.slice(sep + 1))) {
    throw new ValidationError(`${kind} id must have a non-empty name after '${kind}:', got ${pyRepr(oid)}`, {
      field: "id",
    });
  }
}

/**
 * Reject an update whose every given field is null, which keeps the stored value, naming the fields and clear.
 *
 * @param fields (object): the update options as given.
 * @param keeps (readonly string[] | null): the fields where null keeps the value, or null for every field.
 * @param clearable (readonly string[]): the fields the method's clear option removes.
 */
export function requireNonNull(
  fields: object,
  keeps: readonly string[] | null,
  clearable: readonly string[] = [],
): void {
  const given = Object.entries(fields).filter(([, value]) => value !== undefined);
  if (!given.length || given.some(([key, value]) => value !== null || (keeps !== null && !keeps.includes(key)))) return;
  const names = given.map(([key]) => key);
  const cleared = names.filter((name) => clearable.includes(name));
  const remove = cleared.length ? `; list ${cleared.join(", ")} in clear to remove the value` : "";
  throw new ValidationError(`nothing to update; null keeps the stored value of ${names.join(", ")}${remove}`);
}

/**
 * Reject an update that names no field to change.
 *
 * @param changes (T): the fields the update sets or clears.
 * @return (T): the same fields.
 */
export function requireChanges<T extends object>(changes: T): T {
  if (!Object.values(changes).some((v) => v !== undefined)) {
    throw new ValidationError("nothing to update; pass at least one field to change");
  }
  return changes;
}

/**
 * Validate the fields an update clears: each must be clearable and not also given a value.
 *
 * @param method (string): the update method, for the error.
 * @param clear (unknown): the field names to clear.
 * @param allowed (readonly string[]): the fields this update can clear.
 * @param given (Record<string, unknown>): the values the update sets, by field.
 * @return (Set<string>): the fields to clear.
 */
function requireClear(
  method: string,
  clear: unknown,
  allowed: readonly string[],
  given: Record<string, unknown>,
): Set<string> {
  requireList("clear", clear);
  for (const key of clear) {
    if (!allowed.includes(key)) {
      throw new ValidationError(`${method} cannot clear ${pyRepr(key)}; clearable fields: ${allowed.join(", ")}`);
    }
    if (given[key] != null) throw new ValidationError(`${method} cannot both set and clear ${pyRepr(key)}`);
  }
  return new Set(clear);
}

/**
 * Validate a value is one of the allowed strings.
 *
 * @param field (string): the field name for the error message.
 * @param value (unknown): the value to check.
 * @param choices (readonly T[]): the allowed values, sorted.
 */
export function requireChoice<T extends string>(
  field: string,
  value: unknown,
  choices: readonly T[],
  attach = false,
): asserts value is T {
  if (typeof value !== "string" || !(choices as readonly string[]).includes(value)) {
    throw new ValidationError(`${field} must be one of ${pyRepr(choices)}, got ${pyRepr(value)}`, {
      field: attach ? field.split(" ").pop() : undefined,
    });
  }
}

export function canonProps(props: Props | null | undefined): JsonObject {
  if (!props || Object.keys(props).length === 0) return {};
  return loads(dumps(props), {});
}

/**
 * Overlay stored property values, including explicit nulls from an export.
 *
 * @param base (JsonObject | null): the existing properties, or null for a new entity.
 * @param values (Props | null | undefined): the supplied properties.
 * @return (JsonObject): the combined properties in their stored form.
 */
export function overlayProps(base: JsonObject | null, values: Props | null | undefined): JsonObject {
  return { ...base, ...canonProps(values) };
}

/**
 * Apply property changes over stored properties, where a null value removes its key.
 *
 * @param base (JsonObject | null): the stored properties, or null for a new object.
 * @param changes (Props | null | undefined): the caller's properties; null values clear keys.
 * @param removed (readonly string[]): further keys to drop.
 * @return (JsonObject): the merged properties, with no null-valued key from the changes.
 */
export function mergeProps(
  base: JsonObject | null,
  changes: Props | null | undefined,
  removed: readonly string[] = [],
): JsonObject {
  const merged = overlayProps(base, changes);
  for (const [key, value] of Object.entries(changes ?? {})) if (value === null) delete merged[key];
  for (const key of removed) delete merged[key];
  return merged;
}

/**
 * Validate one evidence input, since a caller's extractor can hand back objects the schema never parsed.
 *
 * @param ev (unknown): the evidence to validate.
 * @return (void): nothing; throws ValidationError on a bad source id, quote, confidence, or offsets.
 */
export function requireCleanEvidence(ev: unknown): void {
  if (!isPlainObject(ev)) throw new ValidationError(`evidence must be EvidenceInput objects, got a ${typeName(ev)}`);
  requireStr("evidence source_id", ev.source_id);
  requireOptionalText("evidence chunk_id", ev.chunk_id);
  if (ev.quote != null) {
    if (typeof ev.quote !== "string")
      throw new ValidationError(`evidence quote must be a string, got ${typeName(ev.quote)}`);
    if (isUnstorable(ev.quote))
      throw new ValidationError("evidence quote cannot contain NUL or unpaired surrogate characters");
  }
  if (ev.confidence != null) requireUnit("evidence confidence", ev.confidence, true);
  for (const [name, offset] of [
    ["evidence start_offset", ev.start_offset],
    ["evidence end_offset", ev.end_offset],
  ] as const) {
    if (offset == null) continue;
    requireInt(name, offset);
    if (offset < 0) throw new ValidationError(`${name} cannot be negative, got ${offset}`);
  }
  if (ev.start_offset != null && ev.end_offset != null && ev.start_offset > ev.end_offset) {
    throw new ValidationError(`evidence start_offset ${ev.start_offset} is greater than end_offset ${ev.end_offset}`);
  }
}

/**
 * Turn caller-supplied evidence inputs into stored evidence.
 *
 * @param inputs (readonly ParsedEvidenceInput[]): the evidence to convert.
 * @param sourceId (string | null): the source being inserted; only evidence citing it takes sourceVersion.
 * @param sourceVersion (string | null): the inserted source's version; other evidence gets "<source_id>:manual".
 * @return (Evidence[]): the stored evidence.
 */
export function evidenceFromInputs(
  inputs: readonly ParsedEvidenceInput[],
  sourceId: string | null = null,
  sourceVersion: string | null = null,
): Evidence[] {
  if (!Array.isArray(inputs)) {
    throw new ValidationError(`evidence must be a list of Evidence objects, got ${typeName(inputs)}`);
  }
  return inputs.map((ev) => {
    requireCleanEvidence(ev);
    return evidenceOf({
      source_id: ev.source_id,
      source_version: sourceVersion && ev.source_id === sourceId ? sourceVersion : `${ev.source_id}:manual`,
      chunk_id: ev.chunk_id,
      quote: ev.quote,
      start_offset: ev.start_offset,
      end_offset: ev.end_offset,
      confidence: ev.confidence,
      alignment: ev.alignment,
    });
  });
}

/**
 * The evidence an inserted relation records: its own, plus the source-level one unless it cites that version.
 *
 * @param inputs (readonly ParsedEvidenceInput[]): the relation's explicit evidence.
 * @param base (readonly Evidence[]): the insert's source-level evidence, empty without a source.
 * @param sourceId (string | null): the inserted source, if any.
 * @param sourceVersion (string | null): the inserted source's version, if any.
 * @return (Evidence[]): the evidence to record for the relation.
 */
export function relationEvidence(
  inputs: readonly ParsedEvidenceInput[],
  base: readonly Evidence[],
  sourceId: string | null,
  sourceVersion: string | null,
): Evidence[] {
  const own = evidenceFromInputs(inputs, sourceId, sourceVersion);
  const cited = sourceVersion !== null && own.some((ev) => ev.source_version === sourceVersion);
  return cited ? own : [...base, ...own];
}

export const dedupList = (items: readonly string[]): string[] => [...new Set(items)];

/**
 * Keep one item per id: the last write wins, at the position the id first appeared.
 *
 * @param items (readonly T[]): models with an id.
 * @return (T[]): the deduplicated items.
 */
export const uniqueById = <T extends { id: string }>(items: readonly T[]): T[] => [
  ...new Map(items.map((item) => [item.id, item] as const)).values(),
];

/**
 * Mark each written record created, updated, or unchanged by whether this write, begun at since, stamped it.
 *
 * @param records (readonly unknown[]): entities, relations, preferences, and decisions; anything else, and a record whose outcome its write already set, is left alone.
 * @param since (Date): the time the write began, before it stamped anything.
 * @return (Record<Outcome, number>): how many records got each outcome.
 */
export function stampOutcomes(records: readonly unknown[], since: Date): Record<Outcome, number> {
  const counts: Record<Outcome, number> = { created: 0, updated: 0, unchanged: 0 };
  const start = epochMicros(since);
  for (const item of records) {
    if (item === null || typeof item !== "object" || !("outcome" in item)) continue;
    const record = item as {
      outcome: Outcome | null;
      created_at: Date;
      updated_at?: Date;
      invalidated_known_at?: Date | null;
      revision?: number;
    };
    const stamps = [record.updated_at, record.invalidated_known_at];
    if (record.outcome === null) {
      if (epochMicros(record.created_at) >= start) {
        record.outcome = (record.revision ?? 1) === 1 ? "created" : "updated";
      } else if (stamps.some((t) => t != null && epochMicros(t) >= start)) {
        record.outcome = "updated";
      } else {
        record.outcome = "unchanged";
      }
    }
    counts[record.outcome] += 1;
  }
  return counts;
}

/**
 * Stamp an insert's records with their outcomes, and the insert with its status and the counts of each.
 *
 * @param result (InsertResult): the insert's result.
 * @param had (readonly string[]): the source's current versions before the insert, empty for none or no source.
 * @param since (Date): the time the insert began, before it stamped anything.
 * @return (InsertResult): the result with status and outcomes.
 */
export function insertOutcomes(result: InsertResult, had: readonly string[], since: Date): InsertResult {
  const kinds = ["entities", "relations", "preferences", "decisions"] as const;
  const outcomes = Object.fromEntries(kinds.map((kind) => [kind, stampOutcomes(result[kind], since)]));
  const counts = Object.values(outcomes);
  const moved = result.merges.length > 0 || (result.source_diff?.retired.length ?? 0) > 0;
  const changed = moved || counts.some((c) => c.created + c.updated > 0);
  const fresh = !moved && counts.every((c) => c.updated + c.unchanged === 0);
  let status: Outcome;
  if (result.source_id !== null && !had.length) status = "created";
  else if (!changed && (result.source_id === null || had.includes(result.source_version ?? ""))) status = "unchanged";
  else status = result.source_id === null && fresh ? "created" : "updated";
  return { ...result, status, outcomes };
}

/**
 * Dedup an entity's aliases after cleaning each like a name, dropping blank ones and any equal to the name.
 *
 * Of aliases that differ only in case one is kept, the first with a capital if any, since an all-lowercase alias cannot trigger a merge.
 *
 * @param name (string): the entity name.
 * @param items (readonly string[]): the aliases.
 * @return (string[]): the trimmed, NFC-normalized aliases, order preserved, without duplicates, blanks, case variants, or the name itself ignoring case.
 */
export function aliasList(name: string, items: readonly string[]): string[] {
  const own = casefold(cleanText(name));
  const picked = new Map<string, string>();
  for (const a of dedupList(items.map(cleanText))) {
    const held = picked.get(casefold(a));
    if (held === undefined || (held === lower(held) && a !== lower(a))) picked.set(casefold(a), a);
  }
  return [...picked.values()].filter((a) => a && casefold(a) !== own);
}

export const PAGE = 500;
const BATCH = 1000;
const MAX_PAGE = 8000;
const TYPE_PREFIXES = 64;
const LIVE_SLACK = 16;
const LIVE_PAGE = 256;
const RELATION_ID_BATCH = 256;
const EXISTS_BATCH = 256;
const KEY_READS = 4;
const WRITE_GENERATION_SLOTS = 16;

/**
 * Call a skip/limit list function page by page until it runs dry.
 *
 * @param fetch ((skip: number, limit: number) => Promise<T[]>): the list call.
 * @param page (number): the rows to read in the first call; see pages.
 * @return (T[]): every row read, in store order.
 */
export async function scan<T>(fetch: (skip: number, limit: number) => Promise<T[]>, page = PAGE): Promise<T[]> {
  const out: T[] = [];
  for await (const rows of pages(fetch, page)) out.push(...rows);
  return out;
}

/**
 * Yield the pages of a skip/limit list function, each twice as long as the last up to MAX_PAGE.
 *
 * A store sorts every match again for each page, so growing pages keep a long read from repeating that sort for every few hundred rows. Only a page shorter than the first ends the read, as a server may cap a longer one.
 *
 * @param fetch ((skip: number, limit: number) => Promise<T[]>): the list call.
 * @param page (number): the rows to read in the first call.
 * @return (AsyncGenerator<T[]>): each non-empty page, in store order.
 */
export async function* pages<T>(
  fetch: (skip: number, limit: number) => Promise<T[]>,
  page = PAGE,
): AsyncGenerator<T[]> {
  let skip = 0;
  let limit = page;
  for (;;) {
    const rows = await fetch(skip, limit);
    if (rows.length) yield rows;
    if (rows.length < page) return;
    skip += rows.length;
    limit = Math.max(page, Math.min(limit * 2, MAX_PAGE));
  }
}

/**
 * Split a list into consecutive batches of at most size items.
 *
 * @param items (readonly T[]): the items to split.
 * @param size (number): the largest batch.
 * @return (T[][]): the batches, in order.
 */
export function batches<T>(items: readonly T[], size = BATCH): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Fetch the stored properties of many nodes of one label by id, a batch per query.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param label (string): the node label.
 * @param nodeIds (readonly string[]): the node ids.
 * @return (Map<string, Props>): each found node's properties by id.
 */
export async function nodesById(
  runner: Runner,
  ns: string,
  label: string,
  nodeIds: readonly string[],
): Promise<Map<string, Props>> {
  const found = new Map<string, Props>();
  for (const batch of batches(nodeIds)) {
    for (const props of await runner.matchNodes(ns, label, { any_of: { id: batch }, limit: batch.length })) {
      found.set(idOf(props), props);
    }
  }
  return found;
}

/**
 * Read the stored vectors of entities whose embedded text and model are unchanged and whose length matches.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param keys (ReadonlyMap<string, string>): entity id to the embedding key of its current text.
 * @param size (number): the query vector's length.
 * @return (Map<string, number[]>): entity id to its stored vector, for the entities that have a usable one.
 */
export async function storedEmbeddings(
  runner: Runner,
  ns: string,
  keys: ReadonlyMap<string, string>,
  size: number,
): Promise<Map<string, number[]>> {
  const rows = await nodesById(runner, ns, L_EMBEDDING, [...keys.keys()].map(ids.embeddingId));
  const found = new Map<string, number[]>();
  for (const [eid, key] of keys) {
    const row = rows.get(ids.embeddingId(eid));
    if (row?.key === key && Array.isArray(row.vector) && row.vector.length === size) found.set(eid, [...row.vector]);
  }
  return found;
}

/**
 * Store entity vectors with their embedding keys; a store that refuses the write keeps none of them.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param vectors (ReadonlyMap<string, readonly [string, number[]]>): entity id to its embedding key and vector.
 * @return (Promise<void>): resolves when written.
 */
export async function storeEmbeddings(
  runner: Runner,
  ns: string,
  vectors: ReadonlyMap<string, readonly [string, number[]]>,
): Promise<void> {
  const rows: Array<[string, Props]> = [...vectors].map(([eid, [key, vector]]) => {
    const id = ids.embeddingId(eid);
    return [id, { id, entity_id: eid, key, vector }];
  });
  try {
    for (const batch of batches(rows)) await runner.upsertNodes(ns, L_EMBEDDING, batch);
  } catch (exc) {
    if (!(exc instanceof StoreError)) throw exc;
  }
}

/**
 * Delete entity nodes and their stored embedding vectors.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param eids (readonly string[]): the entity ids.
 * @return (Promise<void>): resolves when deleted.
 */
export async function deleteEntityNodes(runner: Runner, ns: string, eids: readonly string[]): Promise<void> {
  await runner.deleteNodes(ns, L_EMBEDDING, eids.map(ids.embeddingId));
  await runner.deleteNodes(ns, L_ENTITY, [...eids]);
}

/**
 * Read every node of one label whose property is one of some values, a batch of values per paged query.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param label (string): the node label.
 * @param key (string): the property.
 * @param values (readonly unknown[]): the accepted values.
 * @param equals (Props | null): exact property matches every node must also have.
 * @return (Props[]): the node property maps.
 */
export async function nodesWhere(
  runner: Runner,
  ns: string,
  label: string,
  key: string,
  values: readonly unknown[],
  equals: Props | null = null,
): Promise<Props[]> {
  const rows: Props[] = [];
  for (const batch of batches(values)) {
    rows.push(...(await scan(nodeListing(runner, ns, label, { equals, any_of: { [key]: batch } }), BATCH)));
  }
  return rows;
}

/**
 * Yield the pages of an id-ordered read, each resuming after the last id read, until it runs dry.
 *
 * @param fetch ((after: string | null, limit: number) => Promise<T[]>): the read, given the id to resume after (null to start) and the page size; it returns rows with an id, in id order.
 * @param page (number): the rows to read per call.
 * @return (AsyncGenerator<T[]>): each non-empty page, in id order.
 */
export async function* keyset<T extends { id?: unknown }>(
  fetch: (after: string | null, limit: number) => Promise<T[]>,
  page = PAGE,
): AsyncGenerator<T[]> {
  let after: string | null = null;
  for (;;) {
    const rows = await fetch(after, page);
    if (rows.length) yield rows;
    if (rows.length < page) return;
    after = rows[rows.length - 1]!.id as string;
  }
}

/**
 * Yield every node of one label in id-ordered pages, from one store read when the store has iterNodes.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param label (string): the node label.
 * @param page (number): the most rows per page.
 * @return (AsyncGenerator<Props[]>): each non-empty page of node properties, in id order.
 */
export async function* scanNodes(runner: Runner, ns: string, label: string, page = PAGE): AsyncGenerator<Props[]> {
  if (runner.iterNodes) yield* runner.iterNodes(ns, label, page);
  else yield* keyset((after, limit) => runner.matchNodes(ns, label, { id_gt: after, limit }), page);
}

/**
 * A skip/limit node listing for scan, ordered by id.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param label (string): the node label.
 * @param filters (Pick<MatchNodesOptions, "equals" | "any_of">): the filters forwarded to matchNodes.
 * @return ((skip: number, limit: number) => Promise<Props[]>): the listing.
 */
export function nodeListing(
  runner: Runner,
  ns: string,
  label: string,
  filters: Pick<MatchNodesOptions, "equals" | "any_of">,
): (skip: number, limit: number) => Promise<Props[]> {
  return (skip, limit) => runner.matchNodes(ns, label, { ...filters, skip, limit });
}

/**
 * Tell which of many ids are stored nodes of one label, a batch per query.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param label (string): the node label.
 * @param given (Iterable<string>): the candidate ids.
 * @return (Set<string>): the stored ones.
 */
async function existing(runner: Runner, ns: string, label: string, given: Iterable<string>): Promise<Set<string>> {
  const wanted = dedupList([...given]);
  if (!runner.nodesExist) return new Set((await nodesById(runner, ns, label, wanted)).keys());
  const found = new Set<string>();
  for (const batch of batches(wanted, EXISTS_BATCH)) {
    for (const id of await runner.nodesExist(ns, label, batch)) found.add(id);
  }
  return found;
}

/**
 * Fetch the stored source versions that some evidence records came from.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rows (readonly Props[]): evidence records.
 * @return (Promise<Map<string, Props>>): each stored version by id; hand-added evidence has none.
 */
async function evidenceVersions(runner: Runner, ns: string, rows: readonly Props[]): Promise<Map<string, Props>> {
  const versions = rows.map((row) => (row.source_version as string | null | undefined) ?? "").filter((sv) => sv);
  return nodesById(runner, ns, L_SOURCE_VERSION, dedupList(versions));
}

/**
 * Group the distinct sources of some evidence records by target, leaving out records from replaced versions.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rows (readonly Props[]): evidence records.
 * @param overrides (ReadonlyMap<string, Props>): unwritten source version rows keyed by id.
 * @return (Promise<Map<string, Set<string>>>): each target's sources.
 */
export async function liveSources(
  runner: Runner,
  ns: string,
  rows: readonly Props[],
  overrides?: ReadonlyMap<string, Props>,
): Promise<Map<string, Set<string>>> {
  const versions = await evidenceVersions(runner, ns, rows);
  if (overrides) {
    for (const [id, row] of overrides) versions.set(id, row);
  }
  const out = new Map<string, Set<string>>();
  for (const row of rows) {
    if (isHand(row) || versions.get(row.source_version as string)?.replaced_by) continue;
    const target = row.target_id as string;
    out.set(target, (out.get(target) ?? new Set<string>()).add(row.source_id as string));
  }
  return out;
}

/**
 * Use the planned count or the current relation's count, recounting a retired relation from its evidence.
 *
 * @param runner (Runner): graph runner.
 * @param ns (string): namespace.
 * @param rel (Relation): the stored relation.
 * @param counts (Map<string, number> | undefined): planned counts, consumed once per id.
 * @param overrides (ReadonlyMap<string, Props> | undefined): pending source version rows keyed by id.
 * @return (Promise<number>): the number of current sources.
 */
async function relationSourceCount(
  runner: Runner,
  ns: string,
  rel: Relation,
  counts?: Map<string, number>,
  overrides?: ReadonlyMap<string, Props>,
): Promise<number> {
  if (counts?.has(rel.id)) return takeCount(counts, rel.id, rel.source_count);
  if (rel.is_current) return rel.source_count;
  const evidence = await nodesWhere(runner, ns, L_EVIDENCE, "target_id", [rel.id]);
  const live = await liveSources(runner, ns, evidence, overrides);
  return live.get(rel.id)?.size ?? 0;
}

/**
 * Copy the stored counts into the insert result when a replaced version was saved again or a backfill replaced one.
 *
 * @param runner (Runner): graph runner.
 * @param ns (string): namespace.
 * @param before (Props | null | undefined): the source version before this insert, or as a backfill leaves it.
 * @param relations (Relation[]): the relations returned by this insert.
 * @param entities (Entity[]): the entities returned by this insert.
 * @return (Promise<void>): nothing.
 */
export async function refreshRevivedCounts(
  runner: Runner,
  ns: string,
  before: Props | null | undefined,
  relations: Relation[],
  entities: Entity[],
): Promise<void> {
  if (!before?.replaced_by) return;
  for (const rel of relations) {
    const current = await getRelationCurrent(runner, ns, rel.id);
    if (current?.revision === rel.revision) rel.source_count = current.source_count;
  }
  const ids = entities.map((e) => e.id);
  const stored = await nodesById(runner, ns, L_ENTITY, ids);
  for (const entity of entities) entity.source_count = Number(stored.get(entity.id)?.source_count ?? 0);
}

/**
 * Store each entity's and current relation's source count where it differs from the stored one.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param counts (ReadonlyMap<string, number>): the source count of each entity or relation id.
 * @return (Promise<void>): nothing.
 */
export async function writeSourceCounts(
  runner: Runner,
  ns: string,
  counts: ReadonlyMap<string, number>,
): Promise<void> {
  await dropWitnesses(runner, ns, [...counts.keys()]);
  const entities = await nodesById(runner, ns, L_ENTITY, [...counts.keys()]);
  const byType = new Map<string, NodeRow[]>();
  for (const [eid, props] of entities) {
    if (props.source_count === counts.get(eid)) continue;
    const etype = props.type as string;
    const rows = byType.get(etype) ?? [];
    if (!byType.has(etype)) byType.set(etype, rows);
    rows.push([eid, { ...props, source_count: counts.get(eid)! }]);
  }
  for (const [etype, rows] of byType) await runner.upsertNodes(ns, L_ENTITY, rows, { extra_label: etype });
  const rids = [...counts.keys()].filter((rid) => !entities.has(rid));
  const current = new Map<string, EdgeRow>();
  for (const batch of batches(rids, RELATION_ID_BATCH)) {
    const rows = runner.edgeVersions ? await runner.edgeVersions(ns, L_ENTITY, L_ENTITY, batch) : null;
    if (rows === null) {
      for (const rid of batch) {
        const edge = await runner.getCurrentEdge(ns, rid);
        if (edge !== null) current.set(rid, edge);
      }
      continue;
    }
    for (const edge of rows) {
      if (!(edge.props.is_current as boolean) || !isRelationType(edge.type)) continue;
      const rid = idOf(edge.props);
      if (!current.has(rid)) current.set(rid, edge);
    }
  }
  const changed: EdgeWrite[] = [...current.entries()]
    .filter(([, edge]) => isRelationType(edge.type) && edge.props.source_count !== counts.get(idOf(edge.props)))
    .map(([rid, edge]) => [edge.type, edge.from_id, edge.to_id, { ...edge.props, source_count: counts.get(rid)! }]);
  if (changed.length) {
    await precheckEdges(runner, ns, L_ENTITY, L_ENTITY, changed);
    await runner.createEdges(ns, L_ENTITY, L_ENTITY, changed);
  }
}

/** The statement of an evidence row no merge rewrote (see evidenceVia). */
export const DIRECT = "";

/** The evidence of a write without a source (see isHand). */
export const HAND: Evidence = evidenceOf({ source_id: "", source_version: ":manual" });
/** The same once relations.end ended what it stated. */
export const ENDED: Evidence = evidenceOf({ source_id: "", source_version: ":ended" });
/** The mark of an entity that eraseSource kept only because a fact references it. */
const KEPT: Evidence = evidenceOf({ source_id: "", source_version: ":kept" });
/** The record of a hand update to a preference or decision that only sources state. */
export const EDITED: Evidence = evidenceOf({ source_id: "", source_version: ":edited" });

export const UNLISTED: readonly string[] = [HAND, ENDED, KEPT, EDITED].map((record) => record.source_version);

/**
 * Whether a stored evidence row names no source: HAND for a target also written without one, ENDED once
 * relations.end ended what the hand write stated, which keeps the relation only until that end, KEPT for an
 * entity that eraseSource kept only because a fact references it, which nobody wrote by hand, or EDITED for the
 * values a hand update gave a preference or decision that only sources state, which does not keep it once they are gone.
 *
 * HAND and ENDED are stored only on an entity or relation that has other evidence too: one with no evidence at all
 * was written by hand. No read lists any of them, and they count as no source.
 *
 * @param row ({ source_version?: unknown }): the stored evidence row.
 * @return (boolean): true for a record that names no source.
 */
export function isHand(row: { source_version?: unknown }): boolean {
  return [HAND, ENDED, KEPT, EDITED].some((record) => row.source_version === record.source_version);
}

/**
 * Whether the record of a hand write still states its fact: HAND does, and ENDED until the end it was given.
 *
 * @param row (Props): a stored evidence row that isHand accepts.
 * @param at (Date): the time to judge it at.
 * @return (boolean): true while it states the fact.
 */
export function handStands(row: Props, at = now()): boolean {
  const end = fromIso(row.ended_at);
  return row.source_version === HAND.source_version || (end !== null && epochMicros(end) > epochMicros(at));
}

const handId = (target: string, record = HAND): string => ids.evidenceId(target, record);

/**
 * The record of the hand write a stored version shows: ENDED for one relations.end retired, else HAND.
 *
 * @param props (Props): the stored entity or relation version.
 * @return (Evidence): the record.
 */
function handRecord(props: Props): Evidence {
  return props.invalidated_at && !props.invalidated_by ? ENDED : HAND;
}

/**
 * An evidence row, with no id, for the hand write that a target with no evidence implies.
 *
 * @param properties (Props): the target's properties.
 * @param aliases (readonly string[]): an entity's aliases and name.
 * @return (Props): the row.
 */
export function handRow(properties: Props, aliases: readonly string[] = []): Props {
  return { ...HAND, ...valuesProps(statedValues(properties, aliases)) };
}

/**
 * The property values and aliases a hand write gave, read from what the entity or relation it wrote stores.
 *
 * @param props (Props): the stored entity or relation version.
 * @return (StatedValues): the values, as statedValues gives them.
 */
function handValues(props: Props): StatedValues {
  const names = "name" in props ? [...((props.aliases as string[] | null) ?? []), props.name as string] : [];
  return statedValues(loadsStored<JsonObject>(props, "properties_json", {}, "object"), names);
}

/** What a hand update set on an entity or relation, and what it removed. */
interface HandEdit {
  properties?: Props | null;
  remove_properties?: readonly string[] | null;
  aliases?: readonly string[] | null;
  remove_aliases?: readonly string[] | null;
}

/**
 * Give each evidence record of some entities its own value of a renamed property under the new key.
 *
 * A source's record keeps the old key too, so erase still finds what the source wrote in earlier property sets.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param targets (readonly string[]): the entity ids.
 * @param from (string): the key renamed.
 * @param to (string): the new key, which takes the place of a value the record still holds for it.
 * @return (Promise<void>): nothing.
 */
export async function renameStated(
  runner: Runner,
  ns: string,
  targets: readonly string[],
  from: string,
  to: string,
): Promise<void> {
  const changed: NodeRow[] = [];
  for (const row of await nodesWhere(runner, ns, L_EVIDENCE, "target_id", targets)) {
    const had = evidenceValues(row);
    const value = new Map(Object.entries(had.properties ?? {})).get(from);
    if (value === undefined) continue;
    const at = new Map(Object.entries(had.again ?? {})).get(from);
    const values = addValues(had, {
      properties: { [to]: value },
      ...(at === undefined ? {} : { again: { [to]: at } }),
    });
    if (isHand(row)) delete values.properties![from];
    changed.push([idOf(row), { ...row, values_json: dumps(values) }]);
  }
  for (const batch of batches(changed)) await runner.upsertNodes(ns, L_EVIDENCE, batch);
}

/**
 * Apply hand updates to the values the record of a hand write keeps, for the targets that have one.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param edits (ReadonlyMap<string, HandEdit>): what each update set and removed, by target id.
 * @return (Promise<void>): nothing.
 */
export async function editHand(runner: Runner, ns: string, edits: ReadonlyMap<string, HandEdit>): Promise<void> {
  const changed: NodeRow[] = [];
  const evids = [...edits.keys()].flatMap((t) => [handId(t), handId(t, ENDED)]);
  for (const [evid, row] of await nodesById(runner, ns, L_EVIDENCE, evids)) {
    const edit = edits.get(row.target_id as string)!;
    const had = evidenceValues(row);
    const more = addValues(had, statedValues(edit.properties, edit.aliases ?? []));
    const values = filledValues({
      ...more,
      properties: mergeProps(more.properties ?? {}, edit.properties, edit.remove_properties ?? []),
      aliases: (more.aliases ?? []).filter((a) => !edit.remove_aliases?.includes(a)),
    });
    if (!deepEqual(values, had)) changed.push([evid, { ...row, values_json: dumps(values) }]);
  }
  if (changed.length) await runner.upsertNodes(ns, L_EVIDENCE, changed);
}

/**
 * The statements that wrote one stored evidence row, as recorded in its via property.
 *
 * Each entry is DIRECT for a statement no merge rewrote, or the space-separated, sorted ids of the merges whose rewrite carried the statement onto the row's target. A row written before via was recorded counts as direct.
 *
 * @param props (Props): the stored evidence row.
 * @return (string[]): the row's statements.
 */
export function evidenceVia(props: Props): string[] {
  const via = props.via as string[] | null | undefined;
  return via?.length ? [...via] : [DIRECT];
}

/**
 * The via entry of a statement that the given merges rewrote, or DIRECT for none.
 *
 * @param mergeIds (Iterable<string>): the merge ids.
 * @return (string): the entry.
 */
export function viaOf(mergeIds: Iterable<string>): string {
  return [...new Set(mergeIds)].sort(comparePy).join(" ");
}

/**
 * The via entries of an evidence row a later merge moves: each it held, with that merge's statements added.
 *
 * @param row (Props): the stored evidence row.
 * @param statements (readonly string[]): the moving merge's statements, as viaOf gives them.
 * @return (string[]): the entries to record on the moved row.
 */
export function movedVia(row: Props, statements: readonly string[]): string[] {
  const words = (entry: string): string[] => entry.split(" ").filter(Boolean);
  return dedupList(evidenceVia(row).flatMap((held) => statements.map((s) => viaOf([...words(held), ...words(s)]))));
}

/** The property values and aliases one statement gave a target, as its evidence record keeps them. */
export interface StatedValues {
  properties?: JsonObject;
  aliases?: string[];
  /** The values that lost to a later one, by key, oldest first. */
  earlier?: Record<string, JsonObject[string][]>;
  /** When each of those was stated, null for the record's first, and when it lost, or null where not known. */
  ended?: Record<string, Span[]>;
  /** When a source last stated a value over another write's, by key. */
  again?: Record<string, string>;
  /** Whether a merge or a dedupe moved the values from another target. */
  moved?: boolean;
  /** What was stated for a preference by key, oldest first. */
  said?: Record<string, Statement[]>;
  /** Every start stated of a relation, with when it was, oldest first (see statedStarts). */
  starts?: StatedStart[];
  /** When the source stopped stating a relation with its text unchanged, oldest first. */
  dropped?: string[];
  /** When the source stated a relation again after its current text dropped it, oldest first. */
  returned?: string[];
}

/** One start stated of a relation, or null for a statement that gave none, and when it was stated. */
export type StatedStart = [start: string | null, at: string];

type Span = [begun: string | null, end: string] | null;

/** One value stated for a preference, when it was, and the merges that rewrote the entity id it names. */
type Statement = [value: unknown, at: string, via: string[]];

/** Property values by key, oldest first, each under its jsonKey. */
type ValuesByKey = Map<string, Map<string, JsonObject[string]>>;

/**
 * Index a stored JSON value, so two values share a key exactly when deepEqual finds them equal.
 *
 * @param value (unknown): the JSON value.
 * @return (string): the key.
 */
const jsonKey = (value: unknown): string => pyJsonDumps(value, { sortKeys: true });

/**
 * The property values and aliases one statement gave a target, as its evidence record keeps them.
 *
 * @param properties (Props | null | undefined): the properties stated; a null value clears a key and is left out.
 * @param aliases (readonly string[]): the aliases and surface names stated.
 * @return (StatedValues): properties and aliases, each left out when empty.
 */
export function statedValues(properties?: Props | null, aliases: readonly string[] = []): StatedValues {
  const kept = canonProps(Object.fromEntries(Object.entries(properties ?? {}).filter(([, v]) => v !== null)));
  return addValues({}, { properties: kept, aliases: [...aliases] });
}

/**
 * Add one statement's values to those an evidence record holds, a later property value winning. The values of a
 * preference are all kept, oldest first, a repeated one only when the preference was written since.
 *
 * A value that lost to a later one is kept under earlier, since the target's history still holds it, and ended has the
 * time each of those lost, or null. again has the time a source last stated a property's value over another write's, or
 * "" for a value the target refused, which only wins over another refused one.
 *
 * @param held (StatedValues): the values held.
 * @param more (StatedValues & { since?: string }): the values added.
 * @param at (string | null | undefined): when the source stated the values added, if the target took them then.
 * @return (StatedValues): properties, aliases, earlier, ended, again, moved, and said, each left out when empty.
 */
export function addValues(
  held: StatedValues,
  more: StatedValues & { since?: string },
  at?: string | null,
): StatedValues {
  const last = new Map(Object.entries(held.again ?? {}));
  const refused = new Set(Object.keys(more.again ?? {}).filter((k) => more.again![k] === "" && last.get(k) !== ""));
  const kept = new Set(Object.keys(held.properties ?? {}));
  const won = new Map(Object.entries(more.properties ?? {}).filter(([k]) => !kept.has(k) || !refused.has(k)));
  const properties = { ...held.properties, ...Object.fromEntries(won) };
  const aliases = dedupList([...(held.aliases ?? []), ...(more.aliases ?? [])]);
  const [was, added] = [valuesByKey(held), valuesByKey(more)];
  const earlier = new Map<string, JsonObject[string][]>();
  const ended = new Map<string, Span[]>();
  for (const [key, value] of Object.entries(properties)) {
    const lost = new Map([...(was.get(key) ?? []), ...(added.get(key) ?? [])]);
    lost.delete(jsonKey(value));
    if (!lost.size) continue;
    earlier.set(key, [...lost.values()]);
    const ends = new Map([...endedOf(more, key), ...endedOf(held, key)]);
    const now = kept.has(key) ? jsonKey(held.properties![key]!) : undefined;
    if (at && now !== undefined && !ends.get(now)) ends.set(now, [last.get(key) ?? null, at]);
    const unknown = [...ends.values()].includes(null) && !last.get(key);
    const span: Span = at ? [unknown ? OPEN : (last.get(key) ?? null), at] : null;
    const spans = [...lost.keys()].map((index) => (ends.has(index) ? ends.get(index)! : span));
    ended.set(key, spans);
  }
  const said = { ...held.said };
  for (const [key, given] of Object.entries(more.said ?? {})) {
    const old = said[key] ?? [];
    const last = old.at(-1);
    if (!last || comparePy(last[1], more.since ?? "") < 0 || !deepEqual(last[0], given.at(-1)![0])) {
      said[key] = [...old, ...given];
    }
  }
  const again = Object.fromEntries([
    ...[...last].filter(([k, v]) => v || !won.has(k)),
    ...Object.entries(more.again ?? {}).filter(([k]) => won.has(k)),
  ]);
  const moved = held.moved || more.moved;
  const past = { earlier: Object.fromEntries(earlier), ended: Object.fromEntries(ended) };
  const starts = [
    ...new Map([...(held.starts ?? []), ...(more.starts ?? [])].map((s) => [JSON.stringify(s), s])).values(),
  ];
  const times = {
    starts: starts.sort((a, b) => comparePy(a[1], b[1])),
    dropped: [...new Set([...(held.dropped ?? []), ...(more.dropped ?? [])])].sort(comparePy),
    returned: [...new Set([...(held.returned ?? []), ...(more.returned ?? [])])].sort(comparePy),
  };
  const out = { ...held, ...more, properties, aliases, ...past, again, moved, said, ...times, since: undefined };
  return filledValues(out);
}

/**
 * Leave the empty fields out of some stated values.
 *
 * @param values (StatedValues): the values.
 * @return (StatedValues): the fields that hold something.
 */
function filledValues(values: StatedValues): StatedValues {
  return Object.fromEntries(Object.entries(values).filter(([, v]) => v === true || (v && Object.keys(v).length)));
}

/**
 * When a source stated and changed each earlier value of a property.
 *
 * @param values (StatedValues): the values, as addValues returns them.
 * @param key (string): the property key.
 * @return (Map<string, Span>): both times, or null where not known, each under its value's jsonKey.
 */
function endedOf(values: StatedValues, key: string): Map<string, Span> {
  const [earlier, ended] = [values.earlier, values.ended].map((held) => new Map(Object.entries(held ?? {})).get(key));
  return new Map((earlier ?? []).map((value, i) => [jsonKey(value), (ended?.[i] as Span | undefined) ?? null]));
}

/**
 * Every value some statements gave each property, the newest last.
 *
 * @param values (StatedValues): the values, as addValues returns them.
 * @return (ValuesByKey): the values by property key.
 */
function valuesByKey(values: StatedValues): ValuesByKey {
  const earlier = new Map(Object.entries(values.earlier ?? {}));
  return new Map(
    Object.entries(values.properties ?? {}).map(([key, value]) => [
      key,
      new Map([...(earlier.get(key) ?? []), value].map((v) => [jsonKey(v), v])),
    ]),
  );
}

type FactKind = "preference" | "decision";

const FACT_FIELDS: Record<FactKind, readonly string[]> = {
  preference: ["strength", "about_entity"],
  decision: ["summary", "rationale", "outcome_entity"],
};
export const REF_FIELDS: readonly string[] = ["about_entity", "outcome_entity"];

/**
 * The own fields and property values a preference or decision gives, a property under the key properties.<name>.
 *
 * @param kind (FactKind): preference or decision.
 * @param fact (object): the fact's fields. A null one is not stated, and a null property clears its key.
 * @return (JsonObject): the values by key.
 */
function factValues(kind: FactKind, fact: object): JsonObject {
  const given = fact as Props;
  const own = FACT_FIELDS[kind].filter((k) => (given[k] ?? null) !== null).map((k) => [k, given[k]]);
  const properties = Object.entries((given.properties as Props | null) ?? {}).map(([k, v]) => [`properties.${k}`, v]);
  return canonProps(Object.fromEntries([...own, ...properties]));
}

/**
 * Compare two values of a preference's field or property, a strength as sameStrength does.
 *
 * @param key (string): the key, as factValues gives it.
 * @param left (unknown): the first value.
 * @param right (unknown): the second value.
 * @return (boolean): whether they are the same value.
 */
function sameValue(key: string, left: unknown, right: unknown): boolean {
  return key === "strength" ? sameStrength(left as number | null, right as number | null) : deepEqual(left, right);
}

/**
 * Put a preference's values in the form its evidence record keeps.
 *
 * @param values (JsonObject): the values, as factValues gives them.
 * @param at (Date | string): when they were stated.
 * @param since (Date | string | null): when the stored fact was last written, this write included.
 * @param through (Record<string, string[]>): the merge ids behind each entity id a merge rewrote, by key.
 * @return (StatedValues & { since: string }): the values for addValues.
 */
export function saying(
  values: JsonObject,
  at: Date | string,
  since: Date | string | null = null,
  through: Record<string, string[]> = {},
): StatedValues & { since: string } {
  const stamp = (t: Date | string | null): string => (typeof t === "string" ? t : (toIso(t) ?? ""));
  const time = stamp(at);
  const said = Object.entries(values).map(([k, v]): [string, Statement[]] => [k, [[v, time, through[k] ?? []]]]);
  return { said: Object.fromEntries(said), since: stamp(since) };
}

/**
 * The values an insert states for each preference and decision, for recordEvidence to keep.
 *
 * @param preferences (readonly ParsedPreferenceInput[]): the preferences to write.
 * @param decisions (readonly ParsedDecisionTraceInput[]): the decisions to write, before stored fields fill them in.
 * @return (Map<string, JsonObject>): the values by preference or decision id.
 */
export function statedFacts(
  preferences: readonly ParsedPreferenceInput[],
  decisions: readonly ParsedDecisionTraceInput[],
): Map<string, JsonObject> {
  const given = new Map<string, JsonObject>();
  for (const p of preferences) {
    const pid = p.id || ids.preferenceId(p.subject_entity, p.stance, p.key, p.value_entity);
    given.set(pid, { ...given.get(pid), ...factValues("preference", p) });
  }
  for (const d of decisions) {
    const tid = d.id || ids.decisionId(d.actor_entity, d.title);
    given.set(tid, { ...given.get(tid), ...factValues("decision", d) });
  }
  return given;
}

/**
 * The values an insert states for a decision that its write takes, without those a stored one keeps its own over.
 *
 * @param given (object): the decision as inserted.
 * @param dec (object): the decision to write.
 * @return (JsonObject): the values taken.
 */
export function takenValues(given: object, dec: object): JsonObject {
  const written = factValues("decision", dec);
  const stated = Object.entries(factValues("decision", given));
  return Object.fromEntries(stated.filter(([k, v]) => deepEqual(written[k] ?? null, v)));
}

/**
 * Build the record of the hand write of each stored preference and decision with no evidence, before a source writes
 * over the values it gave.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param targets (readonly string[]): the preference and decision ids the write is about to state.
 * @param evidence (readonly Evidence[]): the write's source-level evidence, empty for a write without a source.
 * @return (Promise<NodeRow[]>): the evidence ids and properties to write, none for a write without a source.
 */
export async function handFacts(
  runner: Runner,
  ns: string,
  targets: readonly string[],
  evidence: readonly Evidence[],
): Promise<NodeRow[]> {
  if (!targets.length || !evidence.length) return [];
  const sorted = [...targets].sort(comparePy);
  const backed = await evidenceRowsOf(runner, ns, sorted);
  const alone = sorted.filter((tid) => !backed.has(tid));
  const starts = await firstWritten(runner, ns, alone);
  const traces = await nodesById(runner, ns, L_TRACE, [...starts.keys()]);
  const records: NodeRow[] = [];
  for (const [tid, start] of starts) {
    const trace = traces.get(tid);
    let said: StatedValues = trace ? addValues({}, saying(factValues("decision", trace), start)) : {};
    const versions = await typedEdgeVersions(runner, ns, tid, isPreferenceType);
    for (const { props } of versions.sort((a, b) => revisionOf(a) - revisionOf(b))) {
      const properties = loadsStored<JsonObject>(props, "properties_json", {}, "object");
      const dropped = Object.fromEntries(Object.keys(said.said ?? {}).map((k) => [k, null]));
      const values = { ...dropped, ...factValues("preference", { ...props, properties }) };
      said = addValues(said, saying(values, props.created_at as string));
    }
    const row = encodeEvidenceProps({ ns, id: handId(tid), target_id: tid, evidence: HAND });
    records.push([handId(tid), { ...row, ...valuesProps(said), created_at: toIso(start)! }]);
  }
  return records;
}

/**
 * Store the records of hand writes handFacts built, for the preferences and decisions a source then wrote.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param records (readonly NodeRow[]): the evidence ids and properties to write.
 * @param stated (ReadonlySet<string>): the ids the source wrote.
 * @return (Promise<void>): nothing.
 */
export async function writeHandFacts(
  runner: Runner,
  ns: string,
  records: readonly NodeRow[],
  stated: ReadonlySet<string>,
): Promise<void> {
  for (const batch of batches(records.filter(([, row]) => stated.has(row.target_id as string)))) {
    await runner.upsertNodes(ns, L_EVIDENCE, batch);
  }
}

/**
 * Add a hand update to the values the record of a preference's or decision's hand write keeps, or to an EDITED record
 * when only sources state it. One with no evidence needs neither, as what it stores shows what was written.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param target (string): the preference or decision id.
 * @param values (JsonObject): the values set, as factValues gives them, null for one cleared.
 * @param at (string): the update's timestamp.
 * @param since (string): when the target was last written, which an update that changes nothing is not.
 * @return (Promise<void>): nothing.
 */
async function editHandFact(
  runner: Runner,
  ns: string,
  target: string,
  values: JsonObject,
  at: string,
  since: string,
): Promise<void> {
  const [hand, edited] = [handId(target), handId(target, EDITED)];
  const rows = await nodesById(runner, ns, L_EVIDENCE, [hand, edited]);
  let row = rows.get(hand) ?? rows.get(edited);
  if (row === undefined) {
    const held = await runner.matchNodes(ns, L_EVIDENCE, { equals: { target_id: target }, limit: 1 });
    if (!held.length) return;
    row = { ...encodeEvidenceProps({ ns, id: edited, target_id: target, evidence: EDITED }), created_at: at };
  }
  const said = addValues(evidenceValues(row), saying(values, at, since));
  await runner.upsertNode(ns, L_EVIDENCE, idOf(row), { ...row, ...valuesProps(said) });
}

/**
 * Point the entity ids the evidence of some preferences and decisions keeps at the ids those entities now have. A new entity type
 * also reaches the evidence of others, as no merge record leads erase to the new id.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param targets (Iterable<string>): the preference ids.
 * @param renamed (ReadonlyMap<string, string>): each entity id to its new id.
 * @param merge (string | null): the merge that moves them, or null for a new entity type.
 * @param back (boolean): undo the merge, which gives back only the ids it moved.
 * @return (Promise<void>): nothing.
 */
export async function renameStatedRefs(
  runner: Runner,
  ns: string,
  targets: Iterable<string>,
  renamed: ReadonlyMap<string, string>,
  merge: string | null = null,
  back = false,
): Promise<void> {
  const move = ([ref, at, via]: Statement): Statement => {
    const to = renamed.get(ref as string);
    if (to === undefined || (back && via.at(-1) !== merge)) return [ref, at, via];
    return [to, at, back ? via.slice(0, -1) : merge === null ? via : [...via, merge]];
  };
  let rows = await nodesWhere(runner, ns, L_EVIDENCE, "target_id", [...new Set(targets)].sort(comparePy));
  if (merge === null) {
    rows = rows.filter((row) => !renamed.has(row.ref as string));
    rows.push(...(await nodesWhere(runner, ns, L_EVIDENCE, "ref", [...renamed.keys()].sort(comparePy))));
  }
  const changed: NodeRow[] = [];
  for (const row of rows) {
    const values = evidenceValues(row);
    const old = values.said ?? {};
    const said = Object.fromEntries(
      Object.entries(old).map(([k, given]) => [k, REF_FIELDS.includes(k) ? given.map(move) : given]),
    );
    if (!deepEqual(said, old)) changed.push([idOf(row), { ...row, ...valuesProps({ ...values, said }) }]);
  }
  for (const batch of batches(changed)) await runner.upsertNodes(ns, L_EVIDENCE, batch);
}

/**
 * Take the values stated from some time on off the EDITED records among some evidence rows.
 *
 * @param rows (readonly Props[]): evidence rows.
 * @param at (string): the time.
 * @return (Props[]): the rows, without an EDITED record that has no value left.
 */
export function editsBefore(rows: readonly Props[], at: string): Props[] {
  return rows.flatMap((row) => {
    if (row.source_version !== EDITED.source_version) return [row];
    const said = Object.entries(evidenceValues(row).said ?? {})
      .map(([k, v]): [string, Statement[]] => [k, v.filter(([, when]) => comparePy(when, at) < 0)])
      .filter(([, v]) => v.length);
    if (!said.length) return [];
    const { ref: _, ...bare } = row;
    return [{ ...bare, ...valuesProps({ said: Object.fromEntries(said) }) }];
  });
}

/**
 * Add to evidence rows about to be stored the preference values the rows they replace hold, oldest first.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param rows (readonly NodeRow[]): the evidence ids and properties to write.
 * @return (Promise<NodeRow[]>): the same rows with both sets of values.
 */
export async function joinSaid(runner: GraphPrimitives, ns: string, rows: readonly NodeRow[]): Promise<NodeRow[]> {
  const facts = rows.filter(([, row]) => lower((row.target_id as string).split(":", 1)[0]!) in FACT_FIELDS);
  const stored = await nodesById(
    runner,
    ns,
    L_EVIDENCE,
    facts.map(([evid]) => evid),
  );
  return rows.map(([evid, row]) => {
    const values = evidenceValues(row);
    const had = stored.has(evid) ? evidenceValues(stored.get(evid)!).said : undefined;
    if (had === undefined) return [evid, row];
    const both: Record<string, Statement[]> = {};
    for (const key of Object.keys({ ...had, ...values.said })) {
      const all = [...(had[key] ?? []), ...(values.said?.[key] ?? [])];
      const once = all.filter((s, i) => !all.slice(0, i).some((t) => deepEqual(s, t)));
      both[key] = once.sort((a, b) => comparePy(a[1], b[1]));
    }
    return [evid, { ...row, ...valuesProps({ ...values, said: both }) }];
  });
}

/**
 * The starts a source stated of a relation directly, oldest first.
 *
 * A record keeps them from its first dated or repeated statement on. One that kept none has a single statement with no
 * start, made when it was recorded, unless a merge moved it there.
 *
 * @param row (Props): the stored evidence row.
 * @return (StatedStart[]): the starts, each with when it was stated.
 */
export function statedStarts(row: Props): StatedStart[] {
  const first: StatedStart[] =
    row.created_at && evidenceVia(row)[0] === DIRECT ? [[null, row.created_at as string]] : [];
  return evidenceValues(row).starts ?? first;
}

/**
 * What a source states of a relation with one write, for its record: the start, and whether the source states it again.
 *
 * A start already stated is kept again only when the relation was written, or the source dropped it, since.
 *
 * @param prior (Props | undefined): the stored record, or undefined for a new one.
 * @param start (Date | null): the start stated, or null for none.
 * @param at (Date): the write's timestamp.
 * @param anew (boolean): the record had no direct statement, or its source states the relation again after dropping it.
 * @param returned (boolean): the source states it again after its current text dropped it.
 * @param written (Date | undefined): when the relation was last written.
 * @return (StatedValues): the starts and times to add, empty for a statement that adds nothing.
 */
function statingStart(
  prior: Props | undefined,
  start: Date | null,
  at: Date,
  anew: boolean,
  returned: boolean,
  written: Date | undefined,
): StatedValues {
  const back = returned ? { returned: [toIso(at)!] } : {};
  const stating: StatedStart = [toIso(start), toIso(at)!];
  if (prior === undefined) return { ...(start ? { starts: [stating] } : {}), ...back };
  const said = statedStarts(prior);
  const last = said.at(-1);
  const since = [toIso(written) ?? "", evidenceValues(prior).dropped?.at(-1) ?? ""].sort(comparePy)[1]!;
  if (!anew && !returned && last && last[0] === stating[0] && comparePy(last[1], since) >= 0) return {};
  return { starts: [...said, stating], ...back };
}

/**
 * The property values and aliases a stored evidence row's statements gave its target.
 *
 * @param props (Props): the stored evidence row.
 * @return (StatedValues): properties, aliases, and earlier property values, empty for a row that recorded none.
 */
export function evidenceValues(props: Props): StatedValues {
  return loadsStored<StatedValues>(props, "values_json", {}, "object");
}

/**
 * The values_json field to store on an evidence row, or nothing when it holds no values.
 *
 * @param values (StatedValues): properties and aliases.
 * @return (Props): values_json, or nothing.
 */
function valuesProps(values: StatedValues): Props {
  const named = REF_FIELDS.flatMap((key) => (values.said?.[key] ?? []).filter(([ref]) => ref !== null)).at(-1);
  return {
    ...(Object.keys(values).length ? { values_json: dumps(values) } : {}),
    ...(named ? { ref: named[0] } : {}),
  };
}

const WITNESS_FROM = 16;
const WITNESS_EVIDENCE = 256;
const ERASE_SAMPLE = 32;

/**
 * The id of a target's source count witness (see witnessed).
 *
 * @param target (string): the entity or relation id.
 * @return (string): the witness id.
 */
function witnessId(target: string): string {
  return `${L_SOURCE_COUNT}:${target}`;
}

/**
 * Delete the source count witnesses of targets whose live sources change outside an insert, so the next insert
 * recounts them; a retired relation keeps its count and would otherwise pass the witness check.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param targets (readonly string[]): the entity and relation ids.
 * @return (Promise<void>): nothing.
 */
export async function dropWitnesses(runner: Runner, ns: string, targets: readonly string[]): Promise<void> {
  for (const batch of batches(targets.map(witnessId))) await runner.deleteNodes(ns, L_SOURCE_COUNT, batch);
}

/**
 * List the targets whose stored source count the write that last raised it finished, so it can be added to.
 *
 * A write that raises a target's count first stores a witness with the new count and the evidence it adds; one that
 * adds more than WITNESS_EVIDENCE records stores none, so the old witness no longer matches the count. The
 * count can be added to when it still equals the witness's and that evidence is all stored; a write stopped before
 * its evidence, or a count changed since by another path, sends the target back to a full recount.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param held (ReadonlyMap<string, number>): each target's stored source count.
 * @return (Promise<Map<string, string[]>>): the evidence ids in the witness of each target whose stored count is whole.
 */
export async function witnessed(
  runner: Runner,
  ns: string,
  held: ReadonlyMap<string, number>,
): Promise<Map<string, string[]>> {
  const stored = await nodesById(runner, ns, L_SOURCE_COUNT, [...held.keys()].map(witnessId));
  const marks = new Map<string, string[]>();
  for (const [target, count] of held) {
    const mark = stored.get(witnessId(target));
    if (mark !== undefined && mark.count === count) marks.set(target, mark.evidence as string[]);
  }
  const found = await nodesById(runner, ns, L_EVIDENCE, dedupList([...marks.values()].flat()));
  return new Map([...marks].filter(([, evids]) => evids.every((e) => found.has(e))));
}

/** Source counts, and stored evidence of each target to store a witness for, by target id. */
export interface SourceCounts {
  counts: Map<string, number>;
  evidence: Map<string, string[]>;
}

/**
 * Lock the entities among some ids that WITNESS_FROM or more sources state, so no other writer changes their counts
 * until this write commits, and read which of the counts are whole (see witnessed).
 *
 * Fifteen or more other sources still state an entity with a whole count, so no edit of one source retires it.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param ids (Iterable<string>): the candidate ids, of any kind.
 * @param lock (boolean): take the locks; false only reads, for a dry run.
 * @return (Promise<[SourceCounts, Set<string>]>): the whole counts with the evidence their witnesses name, and the
 *   ids of every such entity, whole or not.
 */
export async function lockHubs(
  runner: Runner,
  ns: string,
  ids: Iterable<string>,
  lock = true,
): Promise<[SourceCounts, Set<string>]> {
  const countOf = (node: Props | undefined) => (node?.source_count as number | null | undefined) ?? 0;
  let nodes = await nodesById(runner, ns, L_ENTITY, [...new Set(ids)].sort(comparePy));
  const hubs = [...nodes.keys()].filter((eid) => countOf(nodes.get(eid)) >= WITNESS_FROM).sort(comparePy);
  if (hubs.length && lock) {
    await lockNodes(runner, ns, L_ENTITY, hubs);
    if (runner.lockRefreshesReads !== false) nodes = await nodesById(runner, ns, L_ENTITY, hubs);
  }
  const held = new Map(hubs.map((eid) => [eid, countOf(nodes.get(eid))]));
  const evidence = await witnessed(runner, ns, new Map([...held].filter(([, n]) => n >= WITNESS_FROM)));
  const counts = new Map([...evidence.keys()].map((eid) => [eid, held.get(eid)!]));
  return [{ counts, evidence }, new Set(hubs)];
}

/**
 * Store the witnesses of the counts a write changed or kept, as its last step, so the next write that names the
 * target does not read all its evidence.
 *
 * The version marks and the counts are read back first. A store that queues writes then has them stored, and a count
 * another path changed since gets no witness.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param counted (SourceCounts): the counts, and the evidence to name for each target to store a witness for.
 * @param marks (readonly NodeRow[]): the version marks the counts rely on, already written.
 * @return (Promise<void>): nothing.
 */
export async function keepWitnesses(
  runner: Runner,
  ns: string,
  counted: SourceCounts,
  marks: readonly NodeRow[] = [],
): Promise<void> {
  const due = [...counted.counts].filter(([t, n]) => n >= WITNESS_FROM && counted.evidence.has(t));
  if (!due.length) return;
  const versions = await nodesById(
    runner,
    ns,
    L_SOURCE_VERSION,
    marks.map(([id]) => id),
  );
  const written = ([id, row]: NodeRow) =>
    versions.has(id) && (versions.get(id)!.replaced_by ?? null) === (row.replaced_by ?? null);
  if (!marks.every(written)) return;
  const stored = await nodesById(
    runner,
    ns,
    L_ENTITY,
    due.map(([t]) => t),
  );
  const rows = due
    .filter(([t, n]) => stored.get(t)?.source_count === n)
    .map(([t, n]): NodeRow => {
      const id = witnessId(t);
      return [id, { id, ns, target_id: t, count: n, evidence: counted.evidence.get(t)! }];
    });
  for (const batch of batches(rows)) await runner.upsertNodes(ns, L_SOURCE_COUNT, batch);
}

/**
 * Read what the targets' counts start from: the live sources of a target with a whole stored count among the
 * given sources only, and every live source of any other target.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param targets (readonly string[]): the targets that gain an evidence record.
 * @param sources (readonly string[]): the sources of the records they gain.
 * @param held (ReadonlyMap<string, number>): the stored source count of each target the caller read.
 * @return (Promise<[Map<string, Set<string>>, Map<string, number>, Set<string>]>): each target's live sources read,
 *   the count of its live sources left unread, and the targets with no evidence at all.
 */
async function heldSources(
  runner: Runner,
  ns: string,
  targets: readonly string[],
  sources: readonly string[],
  held: ReadonlyMap<string, number>,
): Promise<[Map<string, Set<string>>, Map<string, number>, Set<string>]> {
  const big = new Map(targets.filter((t) => (held.get(t) ?? 0) >= WITNESS_FROM).map((t) => [t, held.get(t)!]));
  const whole = await witnessed(runner, ns, big);
  const rest = targets.filter((t) => !whole.has(t));
  const heldRows = await nodesWhere(runner, ns, L_EVIDENCE, "target_id", rest);
  const sourcesOf = await liveSources(runner, ns, heldRows);
  const rows: Props[] = [];
  for (const batch of batches([...whole.keys()])) {
    for (const of of batches(sources)) {
      const listing = nodeListing(runner, ns, L_EVIDENCE, { any_of: { target_id: batch, source_id: of } });
      rows.push(...(await scan(listing, BATCH)));
    }
  }
  const live = await liveSources(runner, ns, rows);
  const unread = new Map<string, number>();
  for (const target of whole.keys()) {
    const found = live.get(target) ?? new Set<string>();
    sourcesOf.set(target, found);
    unread.set(target, held.get(target)! - found.size);
  }
  const bare = new Set(rest);
  for (const row of heldRows) bare.delete(row.target_id as string);
  return [sourcesOf, unread, bare];
}

/** How planEvidence counts sources. */
interface PlanOptions {
  /** Each item's statements, as viaOf gives them; omitted for all direct. */
  via?: ReadonlyArray<readonly string[]> | null;
  /** The stored source count of targets the caller read under its lock. */
  held?: ReadonlyMap<string, number>;
  /** Count sources; false skips the reads for a caller that stores no count. */
  count?: boolean;
  /** Each item's stated values, as statedValues gives them; omitted for none. */
  values?: readonly StatedValues[] | null;
  /** The records already back another target, as in a merge, so one from a replaced source version does not count. */
  moving?: boolean;
  /** The write's timestamp, for a stored record that states a value anew. */
  at?: Date | null;
  /** The stored targets before the write. */
  current?: ReadonlyMap<string, Entity | Relation>;
  /** The start stated of each relation, which its records keep with the time (see statedStarts). */
  starts?: ReadonlyMap<string, Date | null>;
  /** The ids the source states again after its current text dropped them. */
  returned?: ReadonlySet<string>;
  /**
   * The properties of the stored entities and relation versions among the targets, placeholders left out, to record a
   * hand write from, or a function that reads them, called only when a target has no evidence.
   */
  storedProps?: ReadonlyMap<string, Props> | (() => Promise<ReadonlyMap<string, Props>>);
}

type PendingEvidence = Map<string, readonly [string, Evidence, Set<string>]>;

/**
 * Add the record of the hand write behind each stored target that gets its first evidence, and drop the ones that a
 * target with no evidence implies. One with no evidence but a source count is what a source's write stopped before
 * its evidence left, not a hand write.
 *
 * @param pending (PendingEvidence): the evidence to record by id, updated in place.
 * @param gave (Map<string, StatedValues>): each record's stated values by id, updated in place.
 * @param bare (ReadonlySet<string>): the stored targets with no evidence.
 * @param newTargets (ReadonlySet<string>): the targets not stored yet.
 * @param storedProps (ReadonlyMap<string, Props>): the stored properties by target id.
 * @return (Map<string, Props>): by record id, when each hand write added was made, so a later source's value is newer,
 *     and when relations.end ended it.
 */
function addHandWrites(
  pending: PendingEvidence,
  gave: Map<string, StatedValues>,
  bare: ReadonlySet<string>,
  newTargets: ReadonlySet<string>,
  storedProps: ReadonlyMap<string, Props>,
): Map<string, Props> {
  const made = new Map<string, Props>();
  const backed = new Set<string>();
  for (const [target, ev, statements] of pending.values()) {
    if (ev.source_version !== HAND.source_version || statements.size !== 1 || !statements.has(DIRECT))
      backed.add(target);
  }
  const targets = [...new Set([...pending.values()].map(([target]) => target))].sort(comparePy);
  for (const target of targets.filter((t) => bare.has(t) || newTargets.has(t))) {
    const props = storedProps.get(target);
    if (!backed.has(target)) pending.delete(handId(target));
    else if (bare.has(target) && props !== undefined && !props.source_count) {
      const record = handRecord(props);
      const evid = handId(target, record);
      pending.set(evid, [target, record, new Set([...(pending.get(evid)?.[2] ?? []), DIRECT])]);
      gave.set(evid, addValues(handValues(props), gave.get(evid) ?? {}));
      const ending = record === ENDED ? { ended_at: props.invalidated_at } : {};
      made.set(evid, { created_at: props.created_at, ...ending });
    }
  }
  return made;
}

/**
 * Show the end relations.end gave each relation with no evidence that another relation retires before that end.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param bare (ReadonlySet<string>): the stored targets with no evidence.
 * @param storedProps (ReadonlyMap<string, Props>): the newest stored properties by target id.
 * @return (Promise<Map<string, Props>>): the properties, with that end in place of the other relation's.
 */
async function withHandEnds(
  runner: Runner,
  ns: string,
  bare: ReadonlySet<string>,
  storedProps: ReadonlyMap<string, Props>,
): Promise<Map<string, Props>> {
  const out = new Map(storedProps);
  const bounded = [...bare].filter((t) => out.get(t)?.invalidated_by).sort(comparePy);
  for (const [rid, edges] of await relationVersions(runner, ns, bounded)) {
    const end = scheduledExplicitEnd(edges.map(relationOf));
    if (end !== null)
      out.set(rid, { ...out.get(rid)!, invalidated_by: null, invalidated_at: toIso(end.invalidated_at) });
  }
  return out;
}

/**
 * Find which evidence records are not stored yet and how many distinct sources each target then holds.
 *
 * Records are looked up by id first; only a target missing a record is then read for the sources it already has.
 * Evidence from a replaced source version does not count, so a removed source stops counting.
 * The count is the distinct sources the target's evidence will hold, not an increment on a count read before a
 * write that may have stopped, so a write retried after one that stopped between the count and the evidence ends
 * on the same number. A target with a whole stored count in held (see witnessed) reads only its evidence from the
 * records' sources and adds the new ones to that count; any other target reads all its evidence. A target with no
 * stored version has no stored evidence, so targets in newTargets skip both lookups.
 * Each record also lists the statements that wrote it (see evidenceVia), so an unmerge moves exactly the rows a
 * merge carried; a stored record that gains a statement is rewritten with its original created_at.
 *
 * HAND as the evidence is a write without a source. A target with no evidence was written by hand, so nothing is
 * stored for one no source states. When a source first states a stored target with no evidence, the hand write is
 * recorded with it (see isHand), as is one on a target a source stated.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param items (ReadonlyArray<readonly [string, Evidence]>): (target id, evidence) pairs to record, HAND for one with no source.
 * @param newTargets (ReadonlySet<string>): targets known to have no stored evidence.
 * @param options (PlanOptions): the statements of each item, the stored counts, and whether to count.
 * @return ([NodeRow[], Map<string, number>]): the records to write, and the source count of each target that gains a
 *   source or the record of a hand write, since a retired relation it states again keeps an old one.
 */
async function planEvidence(
  runner: Runner,
  ns: string,
  items: ReadonlyArray<readonly [string, Evidence]>,
  newTargets: ReadonlySet<string>,
  {
    via = null,
    held = new Map(),
    count = true,
    values = null,
    moving = false,
    storedProps = new Map(),
    at = null,
    current,
    starts,
    returned,
  }: PlanOptions = {},
): Promise<[NodeRow[], Map<string, number>]> {
  const pending: PendingEvidence = new Map();
  const gave = new Map<string, StatedValues>();
  items.forEach(([target, ev], i) => {
    const evid = ids.evidenceId(target, ev);
    const entry = pending.get(evid) ?? ([target, ev, new Set<string>()] as const);
    for (const statement of via === null ? [DIRECT] : via[i]!) entry[2].add(statement);
    pending.set(evid, entry);
    if (values === null) return;
    const one = moving && values[i]!.properties ? { ...values[i], moved: true } : values[i]!;
    gave.set(evid, gave.has(evid) ? addValues(gave.get(evid)!, one) : one);
  });
  const known = [...pending].filter(([, [target]]) => !newTargets.has(target)).map(([evid]) => evid);
  const stored = await nodesById(runner, ns, L_EVIDENCE, known);
  const unstored = known
    .filter((evid) => !stored.has(evid) || isHand(stored.get(evid)!))
    .map((evid) => pending.get(evid)!);
  const [sourcesOf, unread, bare] =
    count && unstored.length
      ? await heldSources(
          runner,
          ns,
          dedupList(unstored.map(([target]) => target)),
          dedupList(unstored.map(([, ev]) => ev.source_id)),
          held,
        )
      : [new Map<string, Set<string>>(), new Map<string, number>(), new Set<string>()];
  const props = typeof storedProps !== "function" ? storedProps : bare.size ? await storedProps() : new Map();
  const made = addHandWrites(pending, gave, bare, newTargets, await withHandEnds(runner, ns, bare, props));
  const replaced = new Set<string | null | undefined>();
  if (count && moving) {
    const rows = [...pending].filter(([evid]) => !stored.has(evid)).map(([, [, ev]]) => ({ ...ev }));
    for (const [sv, props] of await evidenceVersions(runner, ns, rows)) if (props.replaced_by) replaced.add(sv);
  }
  const stating = (evid: string, target: string, statements: ReadonlySet<string>, anew: boolean): StatedValues => {
    const start = starts?.get(target);
    if (start === undefined || !at || !statements.has(DIRECT) || isHand(pending.get(evid)![1])) return {};
    const holds = current?.get(target);
    const written = holds && "created_at" in holds ? holds.created_at : undefined;
    return statingStart(stored.get(evid), start, at, anew, returned?.has(target) ?? false, written);
  };
  const records: NodeRow[] = [];
  const counts = new Map<string, number>();
  const added = new Map<string, string[]>();
  for (const [evid, [target, ev, statements]] of pending) {
    const prior = stored.get(evid);
    if (isHand(ev) && !newTargets.has(target) && !counts.has(target)) {
      counts.set(target, (unread.get(target) ?? 0) + (sourcesOf.get(target)?.size ?? 0));
    }
    if (prior !== undefined) {
      const heldVia = evidenceVia(prior);
      const newVia = [...statements].filter((s) => !heldVia.includes(s));
      const had = evidenceValues(prior);
      let given = gave.get(evid) ?? {};
      const holds = current?.get(target);
      const taken = holds && !moving ? toIso(at) : null;
      if (holds && taken) {
        const since = toIso("updated_at" in holds ? holds.updated_at : holds.created_at)!;
        const last = new Map(Object.entries(had.again ?? {}));
        const before = (k: string) => comparePy(last.get(k) ?? (prior.created_at as string | null) ?? "", since) < 0;
        const more = Object.entries(given.properties ?? {});
        const anew = more.filter(([k, v]) => before(k) || !deepEqual(holds.properties[k], v));
        const again = Object.entries(given.again ?? {});
        given = { ...given, again: Object.fromEntries([...anew.map(([k]) => [k, taken] as const), ...again]) };
      }
      if (given.starts) given = { ...given, starts: [...statedStarts(prior), ...given.starts] };
      given = { ...given, ...stating(evid, target, statements, newVia.includes(DIRECT)) };
      const more = moving ? addValues(given, had) : addValues(had, given, taken);
      if (newVia.length || !deepEqual(more, had)) {
        const grown: Props = newVia.length ? { via: [...heldVia, ...newVia] } : {};
        if (newVia.includes(DIRECT) && isHand(prior)) grown.direct_at = null;
        records.push([evid, { ...prior, ...grown, ...valuesProps(more) }]);
      }
      continue;
    }
    const props = encodeEvidenceProps({ ns, id: evid, target_id: target, evidence: ev });
    if (statements.size !== 1 || !statements.has(DIRECT)) props.via = [...statements];
    const said = { ...gave.get(evid), ...stating(evid, target, statements, true) };
    Object.assign(props, valuesProps(addValues({}, said)));
    Object.assign(props, made.get(evid));
    records.push([evid, props]);
    if (isHand(ev)) continue;
    added.set(target, [...(added.get(target) ?? []), evid]);
    const sources = sourcesOf.get(target) ?? new Set<string>();
    sourcesOf.set(target, sources);
    if (count && !sources.has(ev.source_id) && !replaced.has(ev.source_version)) {
      sources.add(ev.source_id);
      counts.set(target, (unread.get(target) ?? 0) + sources.size);
    }
  }
  const marks: NodeRow[] = [...counts]
    .filter(
      ([t, n]) => n >= WITNESS_FROM && (added.get(t)?.length ?? Infinity) <= WITNESS_EVIDENCE && !newTargets.has(t),
    )
    .map(([t, n]) => [witnessId(t), { id: witnessId(t), ns, target_id: t, count: n, evidence: added.get(t)! }]);
  for (const batch of batches(marks)) await runner.upsertNodes(ns, L_SOURCE_COUNT, batch);
  return [records, counts];
}

/**
 * Record an insert's source-level evidence for the preferences and decisions it stated, so replace_source can
 * retire one that only replaced versions stated. A write without a source is recorded, as HAND, for the ones that
 * have evidence: one with none was written by hand.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param targets (Iterable<string>): the preference and decision ids.
 * @param evidence (readonly Evidence[]): the insert's source-level evidence, empty for a write without a source.
 * @param known (Date): the write's timestamp.
 * @param values (ReadonlyMap<string, StatedValues>): the values stated of a target, by its id.
 * @return (Promise<void>): nothing.
 */
export async function recordEvidence(
  runner: Runner,
  ns: string,
  targets: Iterable<string>,
  evidence: readonly Evidence[],
  known: Date,
  values: ReadonlyMap<string, StatedValues> = new Map(),
): Promise<void> {
  const stated = evidence.length ? targets : (await evidenceRowsOf(runner, ns, [...targets])).keys();
  const stating = evidence.length ? evidence : [HAND];
  const items = [...stated].flatMap((t) => stating.map((ev) => [t, ev] as const));
  const gave = items.map(([t]) => values.get(t) ?? {});
  const [records] = await planEvidence(runner, ns, items, new Set(), { count: false, values: gave });
  await writeEvidence(runner, ns, records, known);
}

/**
 * Write the records of hand writes, before the source counts that would hide them from a retry.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param records (readonly NodeRow[]): the evidence ids and properties to write.
 * @param known (Date): the write's timestamp.
 * @param every (boolean): write the other records too, right after.
 * @return (NodeRow[]): the other records, to write last.
 */
async function writeHand(
  runner: Runner,
  ns: string,
  records: readonly NodeRow[],
  known: Date,
  every = false,
): Promise<NodeRow[]> {
  await writeEvidence(
    runner,
    ns,
    records.filter(([, props]) => isHand(props)),
    known,
  );
  const others = records.filter(([, props]) => !isHand(props));
  if (every) await writeEvidence(runner, ns, others.splice(0), known);
  return others;
}

/**
 * Write evidence records, each new one stamped with the write that recorded it, for known_at reads.
 *
 * A stored record rewritten with more statements keeps the created_at it already has, which orders the values its
 * writers gave. A direct_at of null, which planEvidence sets on the record of a hand write that a merge moved to the
 * fact and that is now stated of it directly too, becomes the time of this write.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param records (readonly NodeRow[]): the evidence ids and properties to write.
 * @param known (Date): the write's timestamp.
 * @return (Promise<void>): nothing.
 */
async function writeEvidence(runner: Runner, ns: string, records: readonly NodeRow[], known: Date): Promise<void> {
  if (!records.length) return;
  const stamp = toIso(known);
  const rows = records.map(([evid, props]): NodeRow => {
    const direct = "direct_at" in props ? { direct_at: props.direct_at ?? stamp } : {};
    return [evid, { created_at: stamp, ...props, ...direct }];
  });
  await runner.upsertNodes(ns, L_EVIDENCE, rows);
}

/**
 * Take and remove a target's new source count, so it applies to the first input naming the target.
 *
 * @param counts (Map<string, number>): the source count of each target that gained a source.
 * @param target (string): the entity or relation id.
 * @param stored (number): the count the target already has.
 * @return (number): the new count, or the stored one when the target gained no source or the count was taken.
 */
function takeCount(counts: Map<string, number>, target: string, stored: number): number {
  const n = counts.get(target) ?? stored;
  counts.delete(target);
  return n;
}

/**
 * List the evidence records supporting one entity or relation, ordered by evidence id.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param targetId (string): the entity or relation id.
 * @param kind ("entity" | "relation"): which object the id names, for validation and the not-found error.
 * @param skip (number): rows to skip.
 * @param limit (number): maximum rows.
 * @return (EvidenceRecord[]): the evidence, marked by whether its source still states it; throws NotFoundError when the first page is empty and the target is unknown.
 */
export async function listEvidence(
  runner: Runner,
  ns: string,
  given: string,
  kind: "entity" | "relation",
  skip: number,
  limit: number,
): Promise<EvidenceRecord[]> {
  if (kind !== "entity") requireStr(`${kind} id`, given, "id");
  const targetId = kind === "entity" ? ids.canonicalEntityId(given) : given;
  const hidden = [
    ...(
      await nodesById(
        runner,
        ns,
        L_EVIDENCE,
        [HAND, ENDED, KEPT, EDITED].map((record) => handId(targetId, record)),
      )
    ).keys(),
  ];
  const found = await runner.matchNodes(ns, L_EVIDENCE, {
    equals: { target_id: targetId },
    skip,
    limit: limit + hidden.length,
  });
  const before = hidden.filter((evid) => found.length && comparePy(evid, idOf(found[0]!)) < 0).length;
  const rows = found.filter((row) => !isHand(row)).slice(before, before + limit);
  if (!rows.length) {
    if (kind === "entity") {
      if (!(await runner.nodeExists(ns, L_ENTITY, targetId))) throw await missingEntity(runner, ns, targetId);
    } else if (!(await relationExists(runner, ns, targetId))) {
      throw new NotFoundError("Relation", targetId, undefined, { namespace: ns });
    }
  }
  const versions = await evidenceVersions(runner, ns, rows);
  return rows.map((row) => ({
    ...decodeEvidence(row),
    is_current: !versions.get(row.source_version as string)?.replaced_by,
  }));
}

export async function deleteEvidence(runner: Runner, ns: string, targetId: string): Promise<void> {
  await runner.deleteNodesBy(ns, L_EVIDENCE, { target_id: targetId });
}

export const precheckNodes = (runner: Runner, ns: string, label: string, rows: readonly NodeRow[]): void =>
  runner.checkNodeWrites?.(ns, label, rows);

export const precheckEdges = (
  runner: Runner,
  ns: string,
  fromLabel: string,
  toLabel: string,
  rows: readonly EdgeWrite[],
): void => runner.checkEdgeWrites?.(ns, fromLabel, toLabel, rows);

/**
 * The type and name a placeholder for an entity id carries, read from the id the way entityId writes it.
 *
 * @param eid (string): the canonical entity id the placeholder stands in for.
 * @return ([string, string]): the id's type prefix and its name part with hyphens read as spaces, or the name part as is when that leaves nothing; throws ValidationError when no entity can have the id.
 */
function placeholderIdentity(eid: string): [string, string] {
  const colon = eid.indexOf(":");
  const prefix = colon < 0 ? eid : eid.slice(0, colon);
  const rest = colon < 0 ? "" : eid.slice(colon + 1);
  const name = rest.split("-").filter(Boolean).join(" ") || rest;
  try {
    ids.requireEntityShape(eid);
    validateEntityIdentity(eid, prefix, name);
    requireIdMatchesType(eid, prefix);
  } catch (exc) {
    if (!(exc instanceof ValidationError)) throw exc;
    throw new ValidationError(`cannot create a placeholder for entity ${pyRepr(eid)}: ${exc.message}`);
  }
  return [prefix, name];
}

/**
 * Report whether an entity reference is in known or in the graph, or record it in missing when that is given.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param eid (unknown): the entity reference.
 * @param known (Set<string>): entity ids that count as present; gains each one found stored.
 * @param missing (string[] | undefined): receives each absent reference once, which then counts as present.
 * @return (Promise<boolean>): true when the reference is present or recorded in missing.
 */
async function entityKnown(
  runner: Runner,
  ns: string,
  eid: unknown,
  known: Set<string>,
  missing?: string[],
): Promise<boolean> {
  if (typeof eid !== "string") throw new ValidationError(`entity reference must be a string id, got ${typeName(eid)}`);
  if (hasControl(eid)) throw new ValidationError("entity reference cannot contain control or surrogate characters");
  if (known.has(eid) || missing?.includes(eid)) return true;
  const present = await runner.nodeExists(ns, L_ENTITY, eid);
  if (present) known.add(eid);
  if (present || !missing) return present;
  placeholderIdentity(eid);
  missing.push(eid);
  return true;
}

/**
 * Tell whether an entity reference is a clean string id not yet known present.
 * @param eid (unknown): the entity reference.
 * @param known (Set<string>): entity ids known present.
 * @return (boolean): true when the store would be asked about it.
 */
const unchecked = (eid: unknown, known: Set<string>): eid is string =>
  typeof eid === "string" && !known.has(eid) && !hasControl(eid);

type NodesExist = NonNullable<Runner["nodesExist"]>;

/**
 * Ask the store once which unchecked endpoints of the next relations exist, adding the present ones to known.
 * @param probe (NodesExist): the store's nodesExist.
 * @param ns (string): the namespace.
 * @param relations (readonly ParsedRelationInput[]): the relations being validated.
 * @param start (number): the index of the first relation to look ahead from.
 * @param known (Set<string>): entity ids known present; updated in place.
 * @return ([number, NodesExist | null]): the index after the relations covered, and the probe to use next, or null
 */
async function prefetchEndpoints(
  probe: NodesExist,
  ns: string,
  relations: readonly ParsedRelationInput[],
  start: number,
  known: Set<string>,
): Promise<[number, NodesExist | null]> {
  const batch = new Set<string>();
  let end = start;
  while (end < relations.length && batch.size <= EXISTS_BATCH - 2) {
    for (const eid of [relations[end]!.from_entity, relations[end]!.to_entity]) {
      if (unchecked(eid, known)) batch.add(eid);
    }
    end += 1;
  }
  if (!batch.size) return [end, probe];
  let present: Set<string>;
  try {
    present = await probe(ns, L_ENTITY, [...batch]);
  } catch (exc) {
    log(`batch endpoint lookup failed, so endpoints are checked one at a time: ${errorReason(exc)}`, "debug");
    return [end, null];
  }
  for (const eid of batch) if (present.has(eid)) known.add(eid);
  return [end, probe];
}

/**
 * Throw a ValidationError naming each relation endpoint that is not in the graph.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param fromId (unknown): the source entity id.
 * @param toId (unknown): the destination entity id.
 * @param hint (string): the advice appended to the error.
 */
async function requireEndpoints(
  runner: Runner,
  ns: string,
  fromId: unknown,
  toId: unknown,
  hint: string,
): Promise<void> {
  const absent: string[] = [];
  for (const [end, eid] of [
    ["from", fromId],
    ["to", toId],
  ] as const) {
    if (!(await entityKnown(runner, ns, eid, new Set()))) absent.push(`${end}=${pyRepr(eid)}`);
  }
  if (absent.length) {
    throw new ValidationError(
      `relation endpoint${absent.length > 1 ? "s" : ""} not found (${absent.join(", ")}); ${hint}`,
      { code: "unknown_reference" },
    );
  }
}

async function requireEntity(
  runner: Runner,
  ns: string,
  eid: string | null | undefined,
  context: string,
): Promise<void> {
  if (eid == null) return;
  if (!(await entityKnown(runner, ns, eid, new Set()))) {
    throw new ValidationError(`${context} references unknown entity ${pyRepr(eid)}`, { code: "unknown_reference" });
  }
}

async function requirePreferenceRefs(
  runner: Runner,
  ns: string,
  pref: { value_entity: string; about_entity?: string | null },
): Promise<void> {
  const unknown: [string, string][] = [];
  for (const [field, context, eid] of [
    ["value_entity", "preference", pref.value_entity],
    ["about_entity", "preference about_entity", pref.about_entity],
  ] as const) {
    if (eid != null && !(await entityKnown(runner, ns, eid, new Set()))) {
      unknown.push([field, `${context} references unknown entity ${pyRepr(eid)}`]);
    }
  }
  if (unknown.length) {
    throw new ValidationError(unknown.map(([, text]) => text).join("; "), {
      code: "unknown_reference",
      field: unknown[0]![0],
    });
  }
}

async function requireTraceRefs(
  runner: Runner,
  ns: string,
  trace: { actor_entity: string | null; outcome_entity: string | null; alternative_entities: readonly string[] },
): Promise<void> {
  await requireEntity(runner, ns, trace.actor_entity, "decision actor_entity");
  await requireEntity(runner, ns, trace.outcome_entity, "decision outcome_entity");
  for (const alt of trace.alternative_entities) await requireEntity(runner, ns, alt, "decision alternative_entity");
}

/**
 * Canonicalise every explicit entity id and entity reference in facts with canonicalEntityId.
 *
 * @param facts (ParsedExtraction): the facts.
 * @return (ParsedExtraction): a copy whose entity ids and references are canonical.
 */
function canonicalRefs(facts: ParsedExtraction): ParsedExtraction {
  const c = ids.canonicalId;
  return {
    ...facts,
    entities: facts.entities.map((e) => ({ ...e, id: c(e.id) })),
    relations: facts.relations.map((r) => ({ ...r, from_entity: c(r.from_entity), to_entity: c(r.to_entity) })),
    preferences: facts.preferences.map((p) => ({
      ...p,
      subject_entity: c(p.subject_entity),
      value_entity: c(p.value_entity),
      about_entity: c(p.about_entity),
    })),
    decisions: facts.decisions.map((d) => ({
      ...d,
      actor_entity: c(d.actor_entity),
      outcome_entity: c(d.outcome_entity),
      alternative_entities: Array.isArray(d.alternative_entities)
        ? d.alternative_entities.map(c)
        : d.alternative_entities,
    })),
  };
}

const SUGGEST_SCAN = 500;

/**
 * The error for an entity id that does not exist, naming the merge that absorbed it, else the closest id.
 *
 * @param runner (Runner): the store.
 * @param ns (string): namespace.
 * @param eid (string): the missing entity id.
 * @return (Promise<NotFoundError>): the error, naming the namespace, and the survivor and merge id of a live merge that absorbed the id, or that it was deleted, or else the suggestion when an id is close.
 */
export async function missingEntity(runner: Runner, ns: string, eid: string): Promise<NotFoundError> {
  const unread = (exc: unknown): Props[] => {
    if (exc instanceof StoreError) return [];
    throw exc;
  };
  const merges = await nodesWhere(runner, ns, L_MERGE, "absorbed_id", [eid]).catch(unread);
  const live = merges
    .filter((m) => !m.reverted_at)
    .sort(
      (a, b) => comparePy(a.created_at as string, b.created_at as string) || comparePy(a.id as string, b.id as string),
    );
  const last = live.at(-1);
  if (last !== undefined) {
    const message = `Entity ${pyRepr(eid)} does not exist in namespace ${pyRepr(ns)}; it was merged into ${pyRepr(last.survivor_id as string)} by merge ${last.id}`;
    return new NotFoundError("Entity", eid, message, { namespace: ns });
  }
  const deleted = await nodesWhere(runner, ns, L_TOMBSTONE, "target_id", [eid], { kind: "entity" }).catch(unread);
  if (deleted.length) {
    const message = `Entity ${pyRepr(eid)} does not exist in namespace ${pyRepr(ns)}; it was deleted`;
    return new NotFoundError("Entity", eid, message, { namespace: ns });
  }
  const cut = eid.indexOf(":");
  const [kind, name] = cut < 0 ? [eid, ""] : [eid.slice(0, cut), eid.slice(cut + 1)];
  const chars = Array.from(name);
  const ids = new Set<string>();
  for (const stem of new Set([chars.slice(0, -2), chars.slice(0, 1), []].map((part) => `${kind}:${part.join("")}`))) {
    for (const row of await runner.matchNodes(ns, L_ENTITY, { id_gt: stem, limit: SUGGEST_SCAN })) {
      if ((row.id as string).startsWith(stem)) ids.add(row.id as string);
    }
  }
  ids.delete(eid);
  const suggestion = suggestKey(eid, [...ids]);
  return new NotFoundError("Entity", eid, undefined, { namespace: ns, suggestion });
}

/**
 * Check every reference and value in facts before any write, so a bad one fails atomically.
 *
 * Explicit entity ids and entity references are canonicalized first (see canonicalEntityId), and entity identities checked, before the rewrite.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param given (ParsedExtraction): the facts to check.
 * @param rewrite ((facts: ParsedExtraction) => Promise<ParsedExtraction> | undefined): applied after id canonicalization and before the reference checks, such as the schema's type alias canonicalization, so references in either form resolve.
 * @param placeholders (string[] | undefined): receives each entity reference that is neither in the facts nor in the graph, in the order first seen, instead of failing on it; undefined to fail.
 * @return (ParsedExtraction): the facts with canonical entity ids.
 */
const LISTED_REFS = 20;

export async function validateFacts(
  runner: Runner,
  ns: string,
  given: ParsedExtraction,
  rewrite?: (facts: ParsedExtraction) => Promise<ParsedExtraction>,
  placeholders?: string[],
): Promise<ParsedExtraction> {
  let facts = canonicalRefs(given);
  let entityIds: string[] = [];
  for (const [i, ent] of facts.entities.entries()) {
    try {
      const eid = ent.id || ids.entityId(ent.type, ent.name);
      validateEntityIdentity(eid, ent.type, ent.name);
      entityIds.push(eid);
    } catch (error) {
      throw entityError(error, i, ent);
    }
  }
  if (rewrite) {
    facts = await rewrite(facts);
    entityIds = facts.entities.map((e) => e.id || ids.entityId(e.type, e.name));
  }
  for (const [i, ent] of facts.entities.entries()) {
    try {
      requireIdMatchesType(entityIds[i]!, ent.type);
    } catch (error) {
      throw entityError(error, i, ent);
    }
  }
  const entities = new Set(entityIds);
  const relations = new Set(facts.relations.map((r) => r.id || ids.relationId(r.from_entity, r.type, r.to_entity)));

  for (const item of [...facts.entities, ...facts.relations, ...facts.preferences]) {
    if (item.properties == null) throw new ValidationError("properties must be a mapping, got null");
    requireJsonMapping("properties", item.properties);
  }
  for (const ent of facts.entities) {
    requireStrMapping("external_ids", ent.external_ids);
    requireList("entity aliases", ent.aliases);
  }

  const unknown: string[] = [];
  const check = async (path: string, eid: string | null | undefined): Promise<void> => {
    if (eid != null && !(await entityKnown(runner, ns, eid, entities, placeholders)))
      unknown.push(`${path}=${pyRepr(eid)}`);
  };
  let probe = runner.nodesExist?.bind(runner) ?? null;
  let window = 0;
  for (const [at, rel] of facts.relations.entries()) {
    validateOwnId("relation", rel.id);
    requireDatetime("relation event_time", rel.event_time);
    rejectReservedRelType(ids.normalizeRelType(rel.type), rel.type);
    if (!Array.isArray(rel.evidence))
      throw new ValidationError(`relation evidence must be a list, got ${typeName(rel.evidence)}`);
    for (const ev of rel.evidence) requireCleanEvidence(ev);
    if (probe && at >= window && (unchecked(rel.from_entity, entities) || unchecked(rel.to_entity, entities))) {
      [window, probe] = await prefetchEndpoints(probe, ns, facts.relations, at, entities);
    }
    await check(`relations[${at}].from_entity`, rel.from_entity);
    await check(`relations[${at}].to_entity`, rel.to_entity);
  }

  const refs = facts.preferences.flatMap((p) => [p.subject_entity, p.value_entity, p.about_entity]);
  const listed = refs.filter((eid): eid is string => unchecked(eid, entities));
  for (const eid of await existing(runner, ns, L_ENTITY, listed)) entities.add(eid);
  for (const [at, pref] of facts.preferences.entries()) {
    validateOwnId("preference", pref.id);
    requireDatetime("preference event_time", pref.event_time);
    requireChoice("preference stance", pref.stance, STANCES, true);
    requireStr("preference key", pref.key);
    validateStrength(pref.strength);
    for (const field of ["subject_entity", "value_entity", "about_entity"] as const) {
      await check(`preferences[${at}].${field}`, pref[field]);
    }
  }

  for (const [at, dec] of facts.decisions.entries()) {
    validateOwnId("decision", dec.id);
    requireDatetime("decision event_time", dec.event_time);
    if (dec.status !== null) requireChoice("decision status", dec.status, STATUSES);
    requireStr("decision title", dec.title);
    requireOptionalText("decision summary", dec.summary, true);
    requireOptionalText("decision rationale", dec.rationale, true);
    requireList("decision steps", dec.steps);
    requireList("decision alternative_entities", dec.alternative_entities);
    const named = dedupList(dec.steps.filter((relId) => !relations.has(relId)));
    const stored = await relationVersions(runner, ns, named);
    for (const [step, relId] of dec.steps.entries()) {
      if (!relations.has(relId) && !stored.has(relId)) {
        unknown.push(`decisions[${at}].steps[${step}]=${pyRepr(relId)}`);
      }
    }
    await check(`decisions[${at}].actor_entity`, dec.actor_entity);
    await check(`decisions[${at}].outcome_entity`, dec.outcome_entity);
    for (const [alt, eid] of dec.alternative_entities.entries()) {
      await check(`decisions[${at}].alternative_entities[${alt}]`, eid);
    }
  }
  if (unknown.length) {
    const more = unknown.length > LISTED_REFS ? `, and ${unknown.length - LISTED_REFS} more` : "";
    throw new ValidationError(
      `unknown references (${unknown.slice(0, LISTED_REFS).join(", ")}${more}); entity references must be entity ` +
        "ids ('type:name') or {type, name} objects naming an entity in these facts or already in the graph, and " +
        "placeholders stores a placeholder for each missing entity instead",
      { code: "unknown_reference", field: unknown[0]!.split("=", 1)[0] },
    );
  }
  return facts;
}

export async function getEntity(runner: Runner, ns: string, eid: string): Promise<Entity | null> {
  const props = await runner.getNode(ns, L_ENTITY, ids.canonicalEntityId(eid));
  return props ? decodeEntity(props) : null;
}

/**
 * Fetch many entities by id, a batch per query.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param eids (readonly string[]): entity ids.
 * @return (Promise<Array<Entity | null>>): each entity in the order given, or null where it is not stored.
 */
export async function getEntities(runner: Runner, ns: string, eids: readonly string[]): Promise<Array<Entity | null>> {
  const canonical = eids.map((eid) => ids.canonicalEntityId(eid));
  const found = await nodesById(runner, ns, L_ENTITY, [...new Set(canonical)]);
  return canonical.map((eid) => {
    const props = found.get(eid);
    return props ? decodeEntity(props) : null;
  });
}

/**
 * Keep explicitly written fields out of live merges' removal sets. An alias a merge spells in another case is noted on the merge, so undoing it brings the written spelling back.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param writes (Iterable<readonly [string, UpdateEntityFields]>): entity ids and explicitly written fields.
 * @param merges (Props[] | null): the merge rows whose survivor is one of the ids, when the caller read them.
 * @return (Promise<void>): nothing.
 */
export async function preserveEntityWrites(
  runner: Runner,
  ns: string,
  writes: Iterable<readonly [string, UpdateEntityFields]>,
  merges: Props[] | null = null,
): Promise<void> {
  const fieldsById = new Map<string, UpdateEntityFields[]>();
  for (const [eid, fields] of writes) {
    const group = fieldsById.get(eid) ?? [];
    group.push(fields);
    fieldsById.set(eid, group);
  }
  const rows = merges ?? (await nodesWhere(runner, ns, L_MERGE, "survivor_id", [...fieldsById.keys()]));
  for (const row of rows) {
    if (row.reverted_at != null) continue;
    const props = { ...row };
    for (const fields of fieldsById.get(row.survivor_id as string) ?? []) {
      const aliases = (fields.aliases ?? []).map(cleanText);
      const added = new Map(
        loadsStored<string[]>(props, "added_aliases_json", [], "array").map((a) => [casefold(a), a]),
      );
      const spelled = aliases.filter((a) => (added.get(casefold(a)) ?? a) !== a);
      if (spelled.length) {
        const held = loadsStored<string[]>(props, "replaced_aliases_json", [], "array");
        props.replaced_aliases_json = dumps(dedupList([...held, ...spelled]));
      }
      for (const [key, values] of [
        ["aliases", aliases],
        ["properties", Object.keys(fields.properties ?? {})],
        ["external_ids", Object.keys(fields.external_ids ?? {})],
      ] as const) {
        const column = `added_${key}_json`;
        props[column] = dumps(loadsStored<string[]>(props, column, [], "array").filter((v) => !values.includes(v)));
      }
    }
    if (!deepEqual(props, row)) {
      await runner.lockNode(ns, L_MERGE, row.id as string);
      await runner.upsertNode(ns, L_MERGE, row.id as string, props);
    }
  }
}

/**
 * Acquire all supplied locks before any dependent reads.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param label (string): the node label.
 * @param ids (readonly string[]): the ids, in acquisition order.
 */
export async function lockNodes(runner: Runner, ns: string, label: string, ids: readonly string[]): Promise<void> {
  if (ids.length > 1 && runner.lockNodes) {
    await runner.lockNodes(ns, label, ids);
  } else {
    for (const id of ids) await runner.lockNode(ns, label, id);
  }
}

/**
 * Hold keys until the write commits, so transactional writers that share one run one after the other.
 *
 * An auto-commit store already runs one write at a time, so only a transactional store implements lockKeys.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param keys (Iterable<string>): the keys to hold.
 */
export async function lockKeys(runner: Runner, ns: string, keys: Iterable<string>): Promise<void> {
  const wanted = [...new Set(keys)].sort(comparePy);
  if (runner.lockKeys && wanted.length) await runner.lockKeys(ns, wanted);
}

export interface AliasMarks {
  /** The case-folded aliases a source added, as the entity did not have them before. */
  own?: string[];
  /** The marks each entity merged into it had, by merge id, which an unmerge gives back. */
  merged?: Record<string, AliasMarks>;
}

/**
 * Read which aliases of a stored entity a source added, as the entity did not have them before.
 *
 * @param node (Props | null | undefined): the entity as stored, or nothing when it is not.
 * @return (AliasMarks): its marks, empty when nothing is marked.
 */
export function aliasMarks(node: Props | null | undefined): AliasMarks {
  return loadsStored<AliasMarks>(node ?? {}, "source_aliases_json", {}, "object");
}

/**
 * The case-folded forms of some aliases, cleaned as they are stored.
 *
 * @param aliases (Iterable<string>): the aliases.
 * @return (Set<string>): their folded forms.
 */
export function folded(aliases: Iterable<string>): Set<string> {
  return new Set([...aliases].map((a) => casefold(cleanText(a))));
}

/**
 * Join two sets of alias marks.
 *
 * @param held (AliasMarks): the marks held.
 * @param more (AliasMarks): the marks added.
 * @return (Required<AliasMarks>): both.
 */
function joinMarks(held: AliasMarks, more: AliasMarks): Required<AliasMarks> {
  const merged = { ...held.merged };
  for (const [mid, marks] of Object.entries(more.merged ?? {})) merged[mid] = joinMarks(merged[mid] ?? {}, marks);
  return { own: dedupList([...(held.own ?? []), ...(more.own ?? [])]).sort(comparePy), merged };
}

/**
 * Take some aliases out of alias marks, the merged ones included.
 *
 * @param marks (AliasMarks): the marks.
 * @param gone (ReadonlySet<string>): the case-folded aliases.
 * @return (Required<AliasMarks>): the marks left.
 */
function trimMarks(marks: AliasMarks, gone: ReadonlySet<string>): Required<AliasMarks> {
  const merged = Object.entries(marks.merged ?? {}).map(([mid, brought]) => [mid, trimMarks(brought, gone)] as const);
  return { own: (marks.own ?? []).filter((a) => !gone.has(a)), merged: Object.fromEntries(merged) };
}

/**
 * The property that stores an entity's alias marks, without those of an alias it no longer has.
 *
 * @param node (Props | undefined): the entity as stored, or undefined when it is not.
 * @param marks (AliasMarks): the marks.
 * @param aliases (Iterable<string>): the aliases the entity is written with.
 * @return (Props): source_aliases_json, null when nothing is marked any more, or no property when nothing was.
 */
function marksProps(node: Props | undefined, marks: AliasMarks, aliases: Iterable<string>): Props {
  const has = folded(aliases);
  const merged = Object.entries(marks.merged ?? {}).filter(
    ([, brought]) => brought.own?.length || Object.keys(brought.merged ?? {}).length,
  );
  const own = (marks.own ?? []).filter((a) => has.has(a));
  if (own.length || merged.length) return { source_aliases_json: dumps({ own, merged: Object.fromEntries(merged) }) };
  return Object.keys(aliasMarks(node)).length ? { source_aliases_json: null } : {};
}

/**
 * Take the marks of a merge that was undone off its survivor.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param eid (string): the survivor's id.
 * @param mergeId (string): the merge.
 * @return (Promise<void>): nothing.
 */
export async function forgetMergeMarks(runner: Runner, ns: string, eid: string, mergeId: string): Promise<void> {
  const node = await runner.getNode(ns, L_ENTITY, eid);
  const { own, merged: { [mergeId]: undone, ...merged } = {} } = aliasMarks(node);
  if (node === null || undone === undefined) return;
  const props = { ...node, ...marksProps(node, { own, merged }, (node.aliases as string[] | null) ?? []) };
  await runner.upsertNodes(ns, L_ENTITY, [[eid, props]], { extra_label: node.type as string });
}

/**
 * Take off entities the aliases a source added that no current source states. The names and aliases of an entity
 * merged into one stay on it.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param candidateIds (Iterable<string>): the ids to check; those that are no entity with a marked alias are passed over.
 * @param known (Date): the timestamp of the write.
 * @param versions (readonly NodeRow[]): source versions this write changes but has not stored yet.
 * @param keep (ReadonlySet<string>): entities that keep their aliases for good, since a dropped item may state them.
 * @param undone (string | null): a merge being undone, which no longer counts.
 * @return (Promise<Map<string, Entity>>): each entity that lost an alias, by id.
 */
export async function dropWithdrawnAliases(
  runner: Runner,
  ns: string,
  candidateIds: Iterable<string>,
  known: Date,
  versions: readonly NodeRow[] = [],
  keep: ReadonlySet<string> = new Set(),
  undone: string | null = null,
): Promise<Map<string, Entity>> {
  const changed = new Map<string, Entity>();
  const seen = await nodesById(runner, ns, L_ENTITY, [...new Set(candidateIds)].sort(comparePy));
  const eids = [...seen].filter(([, node]) => aliasMarks(node).own?.length).map(([eid]) => eid);
  if (!eids.length) return changed;
  await lockNodes(runner, ns, L_ENTITY, eids);
  const nodes = await nodesById(runner, ns, L_ENTITY, eids);
  const rows = await nodesWhere(runner, ns, L_EVIDENCE, "target_id", eids);
  const current = new Map([...(await evidenceVersions(runner, ns, rows)), ...versions]);
  const kept = new Map(eids.map((eid) => [eid, new Set<string>()]));
  const hold = (eid: unknown, names: readonly string[]) => {
    for (const name of folded(names)) kept.get(eid as string)!.add(name);
  };
  for (const row of rows)
    if (!current.get((row.source_version as string) ?? "")?.replaced_by)
      hold(row.target_id, evidenceValues(row).aliases ?? []);
  for (const merge of await nodesWhere(runner, ns, L_MERGE, "survivor_id", eids)) {
    if (merge.reverted_at != null || merge.id === undone) continue;
    const absorbed = loadsStored<{ name?: string; aliases?: string[] }>(merge, "absorbed_json", {}, "object");
    hold(merge.survivor_id, [absorbed.name ?? "", ...(absorbed.aliases ?? [])]);
  }
  const byType = new Map<string, NodeRow[]>();
  for (const [eid, node] of nodes) {
    const marks = aliasMarks(node);
    const gone = new Set((marks.own ?? []).filter((a) => !kept.get(eid)!.has(a)));
    if (!gone.size) continue;
    const had = (node.aliases as string[] | null) ?? [];
    const aliases = keep.has(eid) ? had : had.filter((a) => !gone.has(casefold(a)));
    const own = marks.own!.filter((a) => !gone.has(a));
    const props: Props = { ...node, aliases, ...marksProps(node, { ...marks, own }, aliases) };
    if (aliases.length !== had.length) {
      props.updated_at = toIso(known);
      changed.set(eid, decodeEntity(props));
    }
    const etype = node.type as string;
    byType.set(etype, [...(byType.get(etype) ?? []), [eid, props]]);
  }
  for (const [etype, group] of byType)
    for (const batch of batches(group)) await runner.upsertNodes(ns, L_ENTITY, batch, { extra_label: etype });
  return changed;
}

/**
 * Insert-semantics upsert of many entities: keep stored names, record new surface forms as aliases, merge the rest.
 *
 * A stored placeholder takes the input's type, name, aliases, external ids, and properties, and loses its mark.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param ents (readonly ParsedEntityInput[]): the entities to upsert, in order.
 * @param evidence (Evidence[]): evidence recorded for every entity.
 * @param createdAt (Date): the timestamp for the created and updated fields.
 * @param schemaTypes (ReadonlySet<string>): the schema's entity type names, which a stored entity's type may adopt.
 * @param via (ReadonlyMap<string, ReadonlyArray<Iterable<string>>> | null): the statements behind each record of each entity's evidence (see evidenceVia), by entity id; an entity not listed, or null, records direct statements.
 * @param values (ReadonlyMap<string, readonly StatedValues[]> | null): the stated values of each record of each entity's evidence (see statedValues), by entity id; an entity not listed, or null, records the input's own.
 * @param moving (boolean): the evidence moves from another entity (see planEvidence).
 * @param marks (ReadonlyMap<string, AliasMarks> | null): alias marks to add to each entity (see aliasMarks), by id.
 * @param sourced (boolean | null): true marks the aliases an entity did not have yet as added by a source, false is a write by hand, which takes the marks off the aliases it gives, and null leaves them.
 * @param exportedAt (Date | null): when the facts were exported, or null for ordinary property updates.
 * @param evidenceFirst (boolean): write the evidence before the entities, for a caller that recounts what a stopped write left.
 * @return (Entity[]): each input's stored entity, in input order.
 */
export async function upsertEntities(
  runner: Runner,
  ns: string,
  ents: readonly ParsedEntityInput[],
  evidence: Evidence[],
  createdAt: Date,
  schemaTypes: ReadonlySet<string> = new Set(),
  via: ReadonlyMap<string, ReadonlyArray<Iterable<string>>> | null = null,
  values: ReadonlyMap<string, readonly StatedValues[]> | null = null,
  moving = false,
  marks: ReadonlyMap<string, AliasMarks> | null = null,
  sourced: boolean | null = null,
  exportedAt: Date | null = null,
  evidenceFirst = false,
): Promise<Entity[]> {
  const merge = exportedAt !== null ? overlayProps : mergeProps;
  const byHand = sourced === false && exportedAt === null;
  const stated = new Map<string, StatedValues>();
  const keyed = ents.map((ent) => {
    const etype = cleanText(ent.type);
    const ename = cleanText(ent.name);
    const eid = ent.id || ids.entityId(etype, ename);
    validateEntityIdentity(eid, etype, ename);
    const statement = { properties: merge(null, ent.properties), aliases: [...ent.aliases, ename] };
    stated.set(eid, addValues(stated.get(eid) ?? {}, statement));
    return { eid, etype, ename, ent };
  });
  const eids = dedupList(keyed.map((k) => k.eid));
  await lockNodes(runner, ns, L_ENTITY, eids);
  const raw = await nodesById(runner, ns, L_ENTITY, eids);
  const stored = new Map<string, Entity>();
  for (const [eid, props] of raw) stored.set(eid, decodeEntity(props));
  const giving = new Map(eids.map((eid) => [eid, new Set<string>()]));
  for (const { eid, ename, ent } of keyed) for (const a of folded([...ent.aliases, ename])) giving.get(eid)!.add(a);
  const heldMarks = new Map([...raw].map(([eid, node]) => [eid, aliasMarks(node)]));
  if (sourced === false)
    for (const [eid, held] of heldMarks)
      if (Object.keys(held).length) heldMarks.set(eid, trimMarks(held, giving.get(eid)!));
  const [planned, counts] = await planEvidence(
    runner,
    ns,
    eids.flatMap((eid) => evidence.map((ev) => [eid, ev] as const)),
    new Set(eids.filter((eid) => !stored.has(eid))),
    {
      via: via === null ? null : eids.flatMap((eid) => evidence.map((_, i) => [...(via.get(eid)?.[i] ?? [DIRECT])])),
      held: new Map([...stored].map(([eid, e]) => [eid, e.source_count])),
      storedProps: new Map([...raw].filter(([eid]) => !stored.get(eid)!.placeholder)),
      values: eids.flatMap((eid) => evidence.map((_, i) => values?.get(eid)?.[i] ?? stated.get(eid)!)),
      moving,
      at: createdAt,
      current: stored,
    },
  );

  const current = new Map(stored);
  const writes = new Map<string, Props>();
  const out: Entity[] = [];
  for (const { eid, etype: given, ename, ent } of keyed) {
    let etype = given;
    const prev = current.get(eid);
    const sources = takeCount(counts, eid, prev?.source_count ?? 0);
    let props: Props;
    if (prev === undefined || prev.placeholder) {
      const properties = merge(null, ent.properties);
      props = encodeEntityProps({
        ns,
        id: eid,
        type: etype,
        name: ename,
        aliases: aliasList(ename, ent.aliases),
        external_ids: { ...ent.external_ids },
        properties,
        source_count: sources,
        created_at: prev?.created_at ?? createdAt,
        updated_at: createdAt,
        relevance: prev?.relevance ?? null,
        relevance_at: prev?.relevance_at ?? null,
      });
      Object.assign(props, propertyHistory(raw.get(eid), properties, createdAt, byHand));
    } else {
      if (!schemaTypes.has(etype)) etype = prev.type;
      const name = cleanText(prev.name) || ename;
      const aliases = aliasList(name, [...prev.aliases, ...ent.aliases, ename]);
      const externalIds = { ...prev.external_ids, ...ent.external_ids };
      const properties = merge(prev.properties, ent.properties);
      if (
        etype === prev.type &&
        name === prev.name &&
        deepEqual(aliases, prev.aliases) &&
        deepEqual(externalIds, prev.external_ids) &&
        deepEqual(properties, prev.properties) &&
        sources === prev.source_count
      ) {
        if (!writes.has(eid) && (marks?.has(eid) || Object.keys(heldMarks.get(eid) ?? {}).length))
          writes.set(eid, { ...raw.get(eid)! });
        out.push(prev);
        continue;
      }
      props = encodeEntityProps({
        ns,
        id: eid,
        type: etype,
        name,
        aliases,
        external_ids: externalIds,
        properties,
        source_count: sources,
        created_at: prev.created_at,
        updated_at: createdAt,
        relevance: prev.relevance,
        relevance_at: prev.relevance_at,
      });
      Object.assign(props, propertyHistory(raw.get(eid), properties, createdAt, byHand));
    }
    writes.set(eid, props);
    current.set(eid, decodeEntity(props));
    out.push(current.get(eid)!);
  }

  for (const [eid, props] of writes) {
    const prev = stored.get(eid);
    if (prev?.placeholder) Object.assign(props, { placeholder: null }, moveMarks(raw.get(eid)!));
    const had = folded(prev === undefined || prev.placeholder ? [props.name as string] : [prev.name, ...prev.aliases]);
    const aliases = props.aliases as string[];
    const more = marks?.get(eid) ?? {};
    let held = heldMarks.get(eid) ?? {};
    if (moving) {
      const given = giving.get(eid)!;
      const merged = { ...held.merged };
      for (const mid of Object.keys(more.merged ?? {})) if (merged[mid]) merged[mid] = trimMarks(merged[mid], given);
      const brought = new Set(Object.values(more.merged ?? {}).flatMap((m) => m.own ?? []));
      held = { own: held.own?.filter((a) => brought.has(a) || !given.has(a)), merged };
    }
    const added = sourced ? [...folded(aliases)].filter((a) => !had.has(a)) : [];
    Object.assign(props, marksProps(raw.get(eid), joinMarks(joinMarks(held, more), { own: added }), aliases));
    if (deepEqual(props, raw.get(eid))) writes.delete(eid);
  }
  precheckNodes(runner, ns, L_ENTITY, [...writes]);
  for (const [eid, props] of writes) {
    const before = stored.get(eid);
    if (before !== undefined && props.type !== before.type)
      await runner.removeNodeLabel(ns, L_ENTITY, eid, before.type);
  }
  const records = await writeHand(runner, ns, planned, createdAt, evidenceFirst);
  const byType = new Map<string, NodeRow[]>();
  for (const [eid, props] of writes) {
    const rows = byType.get(props.type as string) ?? [];
    rows.push([eid, props]);
    byType.set(props.type as string, rows);
  }
  if (runner.upsertTypedNodes) {
    if (runner.upsertNewNodes && [...writes.keys()].every((eid) => !stored.has(eid))) {
      for (const [etype, rows] of byType) await runner.upsertNewNodes(ns, L_ENTITY, rows, { extra_label: etype });
    } else {
      await runner.upsertTypedNodes(ns, L_ENTITY, byType);
    }
    byType.clear();
  }
  for (const [etype, rows] of byType) {
    if (runner.upsertNewNodes && rows.every(([eid]) => !stored.has(eid)))
      await runner.upsertNewNodes(ns, L_ENTITY, rows, { extra_label: etype });
    else await runner.upsertNodes(ns, L_ENTITY, rows, { extra_label: etype });
  }
  await writeEvidence(runner, ns, records, createdAt);
  return out;
}

/**
 * The insert warning that reports a placeholder written for a reference the graph did not hold.
 *
 * @param entity (Entity): the placeholder.
 * @return (InsertWarning): a "placeholder_created" warning naming its id.
 */
export function placeholderWarning(entity: Entity): InsertWarning {
  return insertWarning(
    "placeholder_created",
    `entity ${pyRepr(entity.id)} is not in the graph yet; stored a placeholder until an entity with this id is inserted`,
  );
}

const FOLD_ADVICE = { entity: "later properties win", relation: "give each row its own id to keep them apart" };

/**
 * The insert warning that reports rows of one call that share an id and were stored as one.
 *
 * @param kind ("entity" | "relation"): the kind of row.
 * @param key (string): the shared id.
 * @param count (number): how many rows share it.
 * @return (InsertWarning): a "rows_folded" warning naming the row count, the id, and how such rows are kept apart.
 */
export function foldWarning(kind: keyof typeof FOLD_ADVICE, key: string, count: number): InsertWarning {
  return insertWarning(
    "rows_folded",
    `${count} ${kind} rows share id ${pyRepr(key)} and were stored as one; ${FOLD_ADVICE[kind]}`,
  );
}

/**
 * The insert warnings that report differing entity or relation rows of one call that share an id.
 *
 * @param facts (ParsedExtraction): the validated facts, with canonical entity ids.
 * @return (InsertWarning[]): a "rows_folded" warning per shared id whose rows differ in more than their evidence, which is joined, with booleans distinct from numbers, entities first, in first-appearance order.
 */
export function foldedWarnings(facts: ParsedExtraction): InsertWarning[] {
  const kinds: [keyof typeof FOLD_ADVICE, [string, object][]][] = [
    ["entity", facts.entities.map((e) => [e.id || ids.entityId(e.type, e.name), e])],
    ["relation", facts.relations.map((r) => [r.id || ids.relationId(r.from_entity, r.type, r.to_entity), r])],
  ];
  return kinds.flatMap(([kind, keyed]) => {
    const groups = new Map<string, unknown[]>();
    for (const [key, row] of keyed)
      groups.set(key, [...(groups.get(key) ?? []), { ...row, id: key, evidence: undefined }]);
    return [...groups]
      .filter(([, rows]) => rows.some((row) => !deepEqual(row, rows[0])))
      .map(([key, rows]) => foldWarning(kind, key, rows.length));
  });
}

const storedKept = (kind: string, id: string, fields: readonly string[]): InsertWarning =>
  insertWarning(
    "stored_kept",
    `${kind} ${id} was written after these facts were exported, so it keeps its stored ${fields.join(", ")}`,
  );

/**
 * Whether a relation or preference changed after an export, with the warning when it was retired since.
 *
 * @param kind (string): "relation" or "preference".
 * @param prev (Relation | Preference | null): the newest stored version, or null when there is none.
 * @param at (number): when the facts were exported, in epoch microseconds.
 * @return ([boolean, InsertWarning | null]): whether it changed since, and the warning for a retired one.
 */
function newerEdge(kind: string, prev: Relation | Preference | null, at: number): [boolean, InsertWarning | null] {
  if (prev === null) return [false, null];
  if (!prev.is_current && prev.invalidated_known_at != null && epochMicros(prev.invalidated_known_at) > at) {
    const message = `${kind} ${prev.id} was retired after these facts were exported, so it stays retired`;
    return [true, insertWarning("stored_kept", message)];
  }
  return [prev.is_current && epochMicros(prev.created_at) > at, null];
}

/**
 * Take out of exported facts what would undo a later write to an entity, relation, or preference.
 *
 * A record written since the export keeps its stored values, and one retired since is left out. The locks the writes of these facts take are held before anything is read, entities first. Decisions are checked as they are written (see keepDecision).
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param facts (ParsedExtraction): the validated facts, with canonical entity ids.
 * @param defaultEventTime (Date | null): the insert's event time, given to every item without one but a kept one, whose stored version may have none on purpose.
 * @param caps (ReadonlyMap<string, RelationCap> | null): the schema's max_count limits, or null without a schema.
 * @return ([ParsedExtraction, InsertWarning[], Date | null]): the facts to write, a "stored_kept" warning per record whose stored values differ, and the event time left to apply; facts with no exported_at come back unchanged.
 */
export async function keepNewer(
  runner: Runner,
  ns: string,
  facts: ParsedExtraction,
  defaultEventTime: Date | null = null,
  caps: ReadonlyMap<string, RelationCap> | null = null,
): Promise<[ParsedExtraction, InsertWarning[], Date | null]> {
  if (facts.exported_at === null) return [facts, [], defaultEventTime];
  const at = epochMicros(facts.exported_at);
  const found: InsertWarning[] = [];
  const keyed = facts.entities.map((ent) => [ent.id || ids.entityId(ent.type, ent.name), ent] as const);
  const ends = facts.relations.map((r) => [ids.normalizeRelType(r.type), r.from_entity, r.to_entity] as const);
  const locked = dedupList([...keyed.map(([eid]) => eid), ...relationLockIds(caps, ends)]);
  await lockNodes(runner, ns, L_ENTITY, locked.sort(comparePy));
  const profiles = dedupList(facts.preferences.map((p) => ids.profileId(p.subject_entity)));
  await lockNodes(runner, ns, L_PROFILE, profiles.sort(comparePy));
  const nodes = await nodesById(runner, ns, L_ENTITY, dedupList(keyed.map(([eid]) => eid)));
  const entities = keyed.map(([eid, ent]) => {
    const held = nodes.has(eid) ? decodeEntity(nodes.get(eid)!) : null;
    if (held === null || held.placeholder || epochMicros(held.updated_at) <= at) return ent;
    const merged = {
      aliases: aliasList(held.name, [...held.aliases, ...ent.aliases, ent.name]),
      external_ids: { ...held.external_ids, ...ent.external_ids },
      properties: overlayProps(held.properties, ent.properties),
    };
    const differ = (["aliases", "external_ids", "properties"] as const).filter((f) => !deepEqual(merged[f], held[f]));
    if (differ.length) found.push(storedKept("entity", eid, differ));
    return { ...ent, id: eid, name: held.name, aliases: [], external_ids: {}, properties: {} };
  });

  const pairs = facts.relations.map((r) => [r.id || ids.relationId(r.from_entity, r.type, r.to_entity), r] as const);
  const edges = await currentRelations(runner, ns, pairs);
  const relations: ParsedRelationInput[] = [];
  for (const [rid, rel] of pairs) {
    const prev = edges.has(rid) ? relationOf(edges.get(rid)!) : null;
    const [newer, retired] = newerEdge("relation", prev, at);
    if (retired !== null) {
      found.push(retired);
    } else if (prev !== null && newer) {
      const differ = deepEqual(mergeProps(prev.properties, rel.properties), prev.properties) ? [] : ["properties"];
      if (rel.event_time !== null && toIso(rel.event_time) !== toIso(prev.event_time)) differ.push("event_time");
      if (differ.length) found.push(storedKept("relation", rid, differ));
      relations.push({ ...rel, properties: {}, event_time: prev.event_time });
    } else {
      relations.push({ ...rel, event_time: rel.event_time ?? defaultEventTime });
    }
  }

  const named = facts.preferences.map(
    (p) => [p.id || ids.preferenceId(p.subject_entity, p.stance, p.key, p.value_entity), p] as const,
  );
  const versions = await relationVersions(runner, ns, dedupList(named.map(([pid]) => pid)), "preference");
  const preferences: ParsedPreferenceInput[] = [];
  for (const [pid, pref] of named) {
    const edge = newestEdge(versions.get(pid) ?? []);
    const base = edge === null ? null : preferenceOf(edge);
    const [newer, retired] = newerEdge("preference", base, at);
    if (retired !== null) {
      found.push(retired);
    } else if (base !== null && newer) {
      const differ: string[] = (["strength", "about_entity"] as const).filter(
        (f) => pref[f] !== null && pref[f] !== base[f],
      );
      if (!deepEqual(mergeProps(base.properties, pref.properties), base.properties)) differ.push("properties");
      if (pref.event_time !== null && toIso(pref.event_time) !== toIso(base.event_time)) differ.push("event_time");
      if (differ.length) found.push(storedKept("preference", pid, differ));
      preferences.push({ ...pref, strength: null, about_entity: null, properties: {}, event_time: base.event_time });
    } else {
      preferences.push({ ...pref, event_time: pref.event_time ?? defaultEventTime });
    }
  }
  return [{ ...facts, entities, relations, preferences }, found, null];
}

/**
 * Keep a stored decision's values over an insert that may not replace them.
 *
 * A decision written after the facts were exported keeps every field. Otherwise an insert that only adds may fill an empty field, and bring back a decision its sources dropped, but not change a value.
 *
 * @param dec (T): the decision to write, already merged over the stored one.
 * @param stored (DecisionTrace | null): the trace as stored before the insert, or null when it is new.
 * @param revived (boolean): the stored trace was reversed only because its sources stopped stating it.
 * @param exportedAt (Date | null): when the facts were exported, or null.
 * @param addsOnly (boolean): the graph's inserts may not change a stored decision.
 * @return ([T, InsertWarning[]]): the decision to write, with a "stored_kept" warning when a stored value was kept over another.
 */
export function keepDecision<T extends ParsedDecisionTraceInput>(
  dec: T,
  stored: DecisionTrace | null,
  revived: boolean,
  exportedAt: Date | null,
  addsOnly: boolean,
): [T, InsertWarning[]] {
  if (stored === null) return [dec, []];
  const newer = exportedAt !== null && epochMicros(stored.updated_at) > epochMicros(exportedAt);
  if (!newer && !addsOnly) return [dec, []];
  const given: Record<string, unknown> = {
    ...dec,
    title: ids.normalizeText(dec.title),
    alternative_entities: dedupList(dec.alternative_entities),
  };
  const held = {
    title: stored.title,
    steps: stored.steps.map((s) => s.relation_id),
    actor_entity: stored.actor_entity,
    summary: stored.summary,
    rationale: stored.rationale,
    outcome_entity: stored.outcome_entity,
    alternative_entities: stored.alternative_entities,
    status: stored.status,
    event_time: stored.event_time,
  };
  const plain = (value: unknown) => (value instanceof Date ? toIso(value) : value);
  const empty = (value: unknown) => value === null || (Array.isArray(value) && value.length === 0);
  const kept = Object.entries(held).filter(
    ([name, value]) =>
      !(name === "status" && revived && !newer) &&
      !deepEqual(plain(given[name]), plain(value)) &&
      (newer || !empty(value)),
  );
  if (!kept.length) return [dec, []];
  const fields = kept.map(([name]) => name);
  const message = `decision ${stored.id} keeps its stored ${fields.join(", ")}, because the core tool profile cannot change a stored decision`;
  const warning = newer ? storedKept("decision", stored.id, fields) : insertWarning("stored_kept", message);
  return [{ ...dec, ...Object.fromEntries(kept) }, [warning]];
}

/**
 * Store a placeholder entity, with no evidence, for each id the graph does not hold yet.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param eids (readonly string[]): canonical entity ids; stored ones are left as they are.
 * @param createdAt (Date): the timestamp for the created and updated fields.
 * @return (Entity[]): the placeholders written, in input order.
 */
export async function upsertPlaceholders(
  runner: Runner,
  ns: string,
  eids: readonly string[],
  createdAt: Date,
): Promise<Entity[]> {
  const identities = new Map(dedupList(eids).map((eid) => [eid, placeholderIdentity(eid)] as const));
  await lockNodes(runner, ns, L_ENTITY, [...identities.keys()]);
  const stored = await nodesById(runner, ns, L_ENTITY, [...identities.keys()]);
  const rows: NodeRow[] = [];
  for (const [eid, [type, name]] of identities) {
    if (stored.has(eid)) continue;
    const props = encodeEntityProps({
      ns,
      id: eid,
      type,
      name,
      aliases: [],
      external_ids: {},
      properties: {},
      source_count: 0,
      created_at: createdAt,
      updated_at: createdAt,
      placeholder: true,
    });
    rows.push([eid, props]);
  }
  precheckNodes(runner, ns, L_ENTITY, rows);
  const byType = new Map<string, NodeRow[]>();
  for (const [eid, props] of rows) {
    const typed = byType.get(props.type as string) ?? [];
    typed.push([eid, props]);
    byType.set(props.type as string, typed);
  }
  for (const [etype, typed] of byType) await runner.upsertNodes(ns, L_ENTITY, typed, { extra_label: etype });
  return rows.map(([, props]) => decodeEntity(props));
}

export interface CreateEntityArgs {
  name: string;
  type: string;
  id?: string | null;
  aliases?: readonly string[] | null;
  external_ids?: Record<string, string> | null;
  properties?: JsonObject | null;
}

/**
 * Create one entity, failing if its id already exists unless it is a placeholder, which the entity replaces.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param args (CreateEntityArgs): the entity fields.
 * @param schemaCheck (SchemaCheck | undefined): checks the entity against the schema before the write.
 * @return (Entity): the created entity.
 */
export async function createEntity(
  runner: Runner,
  ns: string,
  args: CreateEntityArgs,
  schemaCheck?: SchemaCheck,
): Promise<Entity> {
  requireStr("entity type", args.type);
  requireStr("entity name", args.name);
  const type = cleanText(args.type);
  const name = cleanText(args.name);
  const eid = ids.canonicalId(args.id) || ids.entityId(type, name);
  validateEntityIdentity(eid, type, name);
  requireIdMatchesType(eid, type);
  if (args.aliases != null) requireList("aliases", args.aliases);
  if (args.external_ids != null) requireStrMapping("external_ids", args.external_ids);
  requireJsonMapping("properties", args.properties);
  const properties = mergeProps(null, args.properties);
  await schemaCheck?.(runner, { entities: [{ id: args.id ? eid : null, type, name, properties }], relations: [] });
  await runner.lockNode(ns, L_ENTITY, eid);
  const stored = await runner.getNode(ns, L_ENTITY, eid);
  const held = stored ? decodeEntity(stored) : null;
  if (held !== null && !held.placeholder) {
    const same = held.name === name ? "" : ` as ${pyRepr(held.name)}, which has the same id as ${pyRepr(name)}`;
    throw new ConflictError("Entity", eid, `Entity ${pyRepr(eid)} already exists${same}`);
  }
  const ts = now();
  const props = encodeEntityProps({
    ns,
    id: eid,
    type,
    name,
    aliases: aliasList(name, args.aliases ?? []),
    external_ids: { ...(args.external_ids ?? {}) },
    properties,
    source_count: 0,
    created_at: held?.created_at ?? ts,
    updated_at: ts,
    relevance: held?.relevance ?? null,
    relevance_at: held?.relevance_at ?? null,
  });
  props.manual = true;
  if (stored && held !== null) {
    Object.assign(props, { placeholder: null }, moveMarks(stored));
    precheckNodes(runner, ns, L_ENTITY, [[eid, props]]);
    if (held.type !== type) await runner.removeNodeLabel(ns, L_ENTITY, eid, held.type);
  }
  await runner.upsertNode(ns, L_ENTITY, eid, props, { extra_label: type });
  return decodeEntity(props);
}

export interface UpdateEntityFields {
  name?: string | undefined;
  type?: string | undefined;
  aliases?: readonly string[] | undefined;
  external_ids?: Record<string, string> | undefined;
  properties?: JsonObject | undefined;
  remove_aliases?: readonly string[] | undefined;
  remove_properties?: readonly string[] | undefined;
}

/**
 * Update an entity: scalars (name, type) replace, collections (aliases, external_ids, properties) merge.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param given (string): the entity id.
 * @param fields (UpdateEntityFields): the fields to change, plus remove_aliases and remove_properties.
 * @param schemaCheck (SchemaCheck | undefined): checks the resulting entity against the schema before the write.
 * @param removeExternalIds (readonly string[]): external id keys to drop, used by unmerge.
 * @param schemaTypes (ReadonlySet<string>): the schema's entity type names, which a case-only type change may adopt.
 * @return (Entity): the updated entity; throws ValidationError when no field is given.
 */
export async function updateEntity(
  runner: Runner,
  ns: string,
  given: string,
  fields: UpdateEntityFields,
  schemaCheck?: SchemaCheck,
  removeExternalIds: readonly string[] = [],
  schemaTypes: ReadonlySet<string> = new Set(),
  renamed: Map<string, string> = new Map(),
): Promise<Entity> {
  checkOptions("entities.update", fields, ENTITY_UPDATE_FIELDS);
  const [updated] = await updateEntities(
    runner,
    ns,
    [[given, fields ?? {}]],
    schemaCheck,
    removeExternalIds,
    schemaTypes,
    renamed,
  );
  return updated!;
}

/**
 * Update many entities' fields, scalars (name, type) replace and collections (aliases, external_ids, properties) merge.
 *
 * A type that differs from the stored one only in case or spacing keeps the stored type, unless it is a schema type
 * name. A new name keeps the old one as an alias, so lookups by the old name still find the entity, unless the update
 * removes it or the entity is a placeholder. Every id is read and every field checked before anything is written.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param updates (ReadonlyArray<readonly [string, UpdateEntityFields]>): (entity id, fields) pairs, each id at most once.
 * @param schemaCheck (SchemaCheck | undefined): checks the resulting entities against the schema before the write, given the stored entities too so only violations the updates introduce count.
 * @param removeExternalIds (readonly string[]): external id keys to drop from every entity, used by unmerge.
 * @param schemaTypes (ReadonlySet<string>): the schema's entity type names, which a case-only type change may adopt.
 * @param renamed (Map<string, string>): filled with the new name of each entity the updates rename, by id.
 * @return (Entity[]): the updated entities in the order given; throws ValidationError when one names no field.
 */
export async function updateEntities(
  runner: Runner,
  ns: string,
  updates: ReadonlyArray<readonly [string, UpdateEntityFields]>,
  schemaCheck?: SchemaCheck,
  removeExternalIds: readonly string[] = [],
  schemaTypes: ReadonlySet<string> = new Set(),
  renamed: Map<string, string> = new Map(),
): Promise<Entity[]> {
  for (const [, fields] of updates) requireChanges(fields);
  const eids = updates.map(([given]) => ids.canonicalEntityId(given));
  requireDistinct("entity", eids);
  const readStored = () => nodesById(runner, ns, L_ENTITY, eids);
  let merges = () => nodesWhere(runner, ns, L_MERGE, "survivor_id", eids);
  const refresh = runner.lockRefreshesReads !== false;
  let stored: Map<string, Props>;
  if (refresh) stored = await readStored();
  else [stored, merges] = await readAlongside(runner, readStored, merges);
  for (const eid of eids) if (!stored.has(eid)) throw await missingEntity(runner, ns, eid);
  for (const [, fields] of updates) {
    for (const key of ["aliases", "remove_aliases", "remove_properties"] as const) {
      if (fields[key] !== undefined) requireList(key, fields[key]);
    }
    if (fields.properties !== undefined) requireJsonMapping("properties", fields.properties);
    if (fields.external_ids !== undefined) requireStrMapping("external_ids", fields.external_ids);
    if (fields.type !== undefined) requireStr("entity type", fields.type);
    if (fields.name !== undefined) requireStr("entity name", fields.name);
  }
  for (const eid of [...eids].sort()) await runner.lockNode(ns, L_ENTITY, eid);
  if (refresh) {
    [stored, merges] = await readAlongside(runner, readStored, merges);
    for (const eid of eids) {
      if (!stored.has(eid)) throw new TransientError(`entity ${pyRepr(eid)} was changed concurrently; retry`);
    }
  }
  const existing = new Map(eids.map((eid) => [eid, decodeEntity(stored.get(eid)!)]));
  const subjects: SchemaSubject["entities"][number][] = [];
  const befores: SchemaSubject["entities"][number][] = [];
  const rows: Array<[string, Props, string]> = [];
  const results: Entity[] = [];
  renamed.clear();
  for (const [at, eid] of eids.entries()) {
    const fields = updates[at]![1];
    const old = existing.get(eid)!;
    let type = fields.type !== undefined ? cleanText(fields.type) : old.type;
    if (ids.slug(type) !== ids.slug(old.type)) {
      throw new ValidationError(`type is part of the id ${pyRepr(eid)}; ${RETYPE_HINT}`, {
        code: "immutable_identity",
        field: "type",
      });
    }
    if (!schemaTypes.has(type)) type = old.type;
    const oldName = cleanText(old.name);
    const name = fields.name !== undefined ? cleanText(fields.name) : oldName;
    validateEntityIdentity(eid, type, name);
    if (!old.placeholder && ids.slug(name) !== ids.slug(oldName)) renamed.set(eid, name);
    const removed = new Set((fields.remove_aliases ?? []).map(cleanText));
    const given = new Set([...old.aliases, ...(fields.aliases ?? [])].map((a) => casefold(cleanText(a))));
    const kept = renamed.has(eid) && !given.has(casefold(oldName)) ? [oldName] : [];
    const spelled = [...old.aliases, ...(fields.aliases ?? []), ...kept].map(cleanText);
    const aliases = aliasList(
      name,
      spelled.filter((a) => !removed.has(a)),
    );
    const properties = mergeProps(old.properties, fields.properties, fields.remove_properties);
    const externalIds = { ...old.external_ids, ...fields.external_ids };
    for (const key of removeExternalIds) delete externalIds[key];
    const node = stored.get(eid)!;
    const marks = marksProps(node, trimMarks(aliasMarks(node), folded(fields.aliases ?? [])), aliases);
    subjects.push({ id: eid, type, name, properties });
    befores.push({ id: eid, type: old.type, name: old.name, properties: old.properties });
    if (
      type === old.type &&
      name === old.name &&
      deepEqual(aliases, old.aliases) &&
      deepEqual(externalIds, old.external_ids) &&
      deepEqual(properties, old.properties)
    ) {
      if (!deepEqual({ ...node, ...marks }, node)) rows.push([eid, { ...node, ...marks }, type]);
      results.push(old);
      continue;
    }
    const ts = now();
    const props = encodeEntityProps({
      ns,
      id: eid,
      type,
      name,
      aliases,
      external_ids: externalIds,
      properties,
      source_count: old.source_count,
      created_at: old.created_at,
      updated_at: ts,
      relevance: old.relevance,
      relevance_at: old.relevance_at,
      placeholder: old.placeholder,
    });
    Object.assign(props, propertyHistory(node, properties, ts, true), marks);
    rows.push([eid, props, type]);
    results.push(decodeEntity(props));
  }
  await requireRenamesUncertified(runner, ns, renamed);
  await schemaCheck?.(runner, { entities: subjects, relations: [] }, { entities: befores, relations: [] });
  await preserveEntityWrites(
    runner,
    ns,
    eids.map((eid, at) => [eid, updates[at]![1]]),
    await merges(),
  );
  precheckNodes(
    runner,
    ns,
    L_ENTITY,
    rows.map(([eid, props]) => [eid, props]),
  );
  const byType = new Map<string, NodeRow[]>();
  for (const [eid, props, type] of rows) {
    const oldType = existing.get(eid)!.type;
    if (type !== oldType) await runner.removeNodeLabel(ns, L_ENTITY, eid, oldType);
    byType.set(type, [...(byType.get(type) ?? []), [eid, props]]);
  }
  for (const [type, group] of byType) {
    for (const batch of batches(group)) await runner.upsertNodes(ns, L_ENTITY, batch, { extra_label: type });
  }
  await editHand(runner, ns, new Map(eids.map((eid, at) => [eid, updates[at]![1]])));
  return results;
}

/**
 * Split a batch of updates into [id, fields] pairs, copying each update so the caller's objects stay as given.
 *
 * @param updates (unknown): the batch, an array of objects that each hold an id.
 * @return (Array<[unknown, Record<string, unknown>]>): the id and the remaining fields of each update; throws ValidationError when the batch is not an array of objects with an id.
 */
export function splitUpdates(updates: unknown): Array<[unknown, Record<string, unknown>]> {
  if (!Array.isArray(updates)) {
    throw new ValidationError(`updates must be a list of mappings, got ${typeName(updates)}`, { field: "updates" });
  }
  return updates.map((update) => {
    if (update === null || typeof update !== "object" || Array.isArray(update) || !("id" in update)) {
      throw new ValidationError("each update must be a mapping with an id", { field: "updates" });
    }
    const { id, ...fields } = update as Record<string, unknown>;
    return [id, fields];
  });
}

/**
 * Reject a batch that names the same record twice, since the second change would overwrite the first.
 *
 * @param kind (string): "entity" or "relation", for the error.
 * @param given (readonly string[]): the ids in the batch.
 * @return (void): nothing; throws ValidationError naming the first repeated id.
 */
function requireDistinct(kind: string, given: readonly string[]): void {
  const seen = new Set<string>();
  for (const oid of given) {
    if (seen.has(oid)) {
      throw new ValidationError(`${kind} ${pyRepr(oid)} appears more than once in the batch`, { field: "id" });
    }
    seen.add(oid);
  }
}

/**
 * The id prefixes an entity of one of these types can carry, since an entity id starts with its type's id form.
 *
 * Ids lowercase the type and the filter folds its case, so a prefix holds every lowercase spelling with the same case
 * folding, such as straße: for strasse:.
 *
 * @param types (readonly string[]): the types, cleaned.
 * @return (Array<[string, boolean]> | null): each prefix in order, true when it is a type's own id form; null when
 * there are more than TYPE_PREFIXES.
 */
function idPrefixes(types: readonly string[]): Array<[string, boolean]> | null {
  const own = new Set(types.map((type) => ids.slug(type)));
  const found = new Set(own);
  for (const spelling of own) {
    const variants = unfold(casefold(spelling), TYPE_PREFIXES);
    for (const variant of variants ?? []) found.add(variant);
    if (variants === null || found.size > TYPE_PREFIXES) return null;
  }
  return [...found]
    .map((prefix): [string, boolean] => [`${prefix}:`, own.has(prefix)])
    .sort(([a], [b]) => comparePy(a, b));
}

/**
 * Read the entities whose id starts with one of some prefixes, in id order, until want of them pass keep.
 *
 * Each prefix is read from its first id on and stops at the first id past it. A prefix that is not a type's own id
 * form rarely holds an entity, so its first read asks for one row; each further read asks for at least twice the rows
 * of the last, so a filter that rejects most rows takes few reads.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param equals (Props): the exact property filters.
 * @param prefixes (Array<[string, boolean]>): the id prefixes in order, each true when it is a type's own id form.
 * @param after (string | null | undefined): read only ids after this one.
 * @param want (number): the most entities to return.
 * @param keep ((row: Props) => boolean): the filter an entity must pass.
 * @return (Props[]): the entities, in id order.
 */
export async function readPrefixes(
  runner: Runner,
  ns: string,
  equals: Props,
  prefixes: Array<[string, boolean]>,
  after: string | null | undefined,
  want: number,
  keep: (row: Props) => boolean,
): Promise<Props[]> {
  const found: Props[] = [];
  for (const [prefix, own] of prefixes) {
    if (found.length >= want) break;
    if (after != null && comparePy(after, prefix) > 0 && !after.startsWith(prefix)) continue;
    let cursor = after != null && comparePy(after, prefix) > 0 ? after : prefix;
    let size = own ? Math.min(BATCH, want - found.length) : 1;
    for (;;) {
      const rows = await runner.matchNodes(ns, L_ENTITY, { equals, skip: 0, limit: size, id_gt: cursor });
      const inside = rows.filter((row) => (row.id as string).startsWith(prefix));
      found.push(...inside.filter(keep));
      if (inside.length < size || found.length >= want) break;
      cursor = inside[inside.length - 1]!.id as string;
      size = Math.min(BATCH, Math.max(want - found.length, 2 * size));
    }
  }
  return found;
}

/**
 * List entities, optionally filtered by type, exact name, and placeholder mark.
 *
 * The type filter ignores letter case, as entity ids do, and compares every spelling with the stored type after
 * canonical (the schema's alias canonicalization) when given. Stores match properties exactly, so a type filter
 * reads only the ids that start with the id form of a type spelling that can match, and a placeholder filter alone
 * reads entities in id order; both filter what they read here.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param args ({ type?: string | null; name?: string | null; skip: number; limit: number; canonical?: (type: string) => string; spellings?: (type: string) => string[]; after?: string | null; placeholder?: boolean | null }): the type filter, exact name filter, page, schema type canonicalizer, every type a stored entity can carry and still match the filter, the id to list after for keyset paging, and true for placeholders only or false for the rest.
 * @return (Entity[]): the entities.
 */
export async function listEntities(
  runner: Runner,
  ns: string,
  args: {
    type?: string | null;
    name?: string | null;
    skip: number;
    limit: number;
    canonical?: (type: string) => string;
    spellings?: (type: string) => string[];
    after?: string | null;
    placeholder?: boolean | null;
  },
): Promise<Entity[]> {
  requireOptionalText("type filter", args.type);
  requireOptionalText("name filter", args.name);
  const placeholder = args.placeholder ?? null;
  if (placeholder !== null) requireBool("placeholder filter", placeholder);
  const equals: Props = {};
  if (args.name != null) equals.name = cleanText(args.name);
  if (args.type == null && placeholder === null) {
    return (
      await runner.matchNodes(ns, L_ENTITY, { equals, skip: args.skip, limit: args.limit, id_gt: args.after })
    ).map(decodeEntity);
  }
  const key = (etype: string): string => entityTypeKey(etype, args.canonical);
  const clean = args.type == null ? null : cleanText(args.type);
  const types = clean === null ? null : (args.spellings?.(clean) ?? [clean]);
  const wanted = types && new Set(types.map(key));
  const keep = (row: Props): boolean =>
    (wanted === null || wanted.has(key(row.type as string))) &&
    (placeholder === null || Boolean(row.placeholder) === placeholder);
  const want = args.skip + args.limit;
  if (types !== null) {
    const prefixes = idPrefixes(types);
    if (prefixes !== null) {
      const found = await readPrefixes(runner, ns, equals, prefixes, args.after, want, keep);
      return found.slice(args.skip, want).map(decodeEntity);
    }
  }
  const found: Props[] = [];
  let cursor: string | null | undefined = args.after;
  while (found.length < want) {
    const rows = await runner.matchNodes(ns, L_ENTITY, { equals, skip: 0, limit: BATCH, id_gt: cursor });
    if (!rows.length) break;
    cursor = rows[rows.length - 1]!.id as string;
    found.push(...rows.filter(keep));
    if (rows.length < BATCH) break;
  }
  return found.slice(args.skip, want).map(decodeEntity);
}

/**
 * Delete the steps of some decisions no lookup can find, then their trace nodes, then the steps the lookup found.
 *
 * A cut-off delete then leaves each decision as either a trace the lookup still reaches through the steps it found,
 * or a trace with no steps that an actor or outcome lookup reaches.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param traces (ReadonlyMap<string, ReadonlySet<string>>): each trace id and the ids of its steps the lookup returned.
 * @return (number): how many traces had a node or a found step removed.
 */
async function deleteTracesQuietly(
  runner: Runner,
  ns: string,
  traces: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<number> {
  const stored = await existing(runner, ns, L_TRACE, [...traces.keys()].sort(comparePy));
  const tids = [...stored].sort(comparePy);
  const filter = { from_label: L_TRACE, to_label: L_STEP, type: R_HAS_STEP };
  const steps = await edgesAt(runner, ns, filter, "from_in", tids);
  const hidden = steps.filter((edge) => !traces.get(edge.from_id)!.has(edge.to_id)).map((edge) => edge.to_id);
  const found = dedupList([...traces.values()].flatMap((sids) => [...sids])).sort(comparePy);
  for (const [label, list] of [
    [L_STEP, hidden],
    [L_TRACE, tids],
    [L_STEP, found],
  ] as const) {
    for (const batch of batches(list)) await runner.deleteNodes(ns, label, batch);
  }
  return [...traces].filter(([tid, sids]) => stored.has(tid) || sids.size > 0).length;
}

/**
 * Delete a decision written again at a new id, its node before its steps, so a cut never leaves it fewer steps.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param tid (string): the old trace id.
 * @param found (ReadonlySet<string>): ids of its steps a lookup returned, deleted even when the node is already gone.
 * @return (Promise<void>): nothing.
 */
export async function deleteMovedTrace(
  runner: Runner,
  ns: string,
  tid: string,
  found: ReadonlySet<string> = new Set(),
): Promise<void> {
  const steps = await runner.childNodes(ns, L_TRACE, tid, R_HAS_STEP, L_STEP);
  await deleteTracesQuietly(runner, ns, new Map([[tid, new Set([...found, ...steps.map(idOf)])]]));
}

/**
 * Delete decision traces, each with the ids of its steps a lookup found, and their evidence.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param traces (ReadonlyMap<string, ReadonlySet<string>>): each trace id and its found step ids.
 * @return (number): how many traces had a node or a found step removed.
 */
async function deleteTraces(
  runner: Runner,
  ns: string,
  traces: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<number> {
  const deleted = await deleteTracesQuietly(runner, ns, traces);
  await deleteNodesWhere(runner, ns, L_EVIDENCE, "target_id", [...traces.keys()].sort(comparePy));
  return deleted;
}

/**
 * Find decision traces that use any of some relations as one of their steps, with the steps that matched.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rids (readonly string[]): the relation ids.
 * @return (Map<string, Set<string>>): each owning trace id and the ids of its matching steps.
 */
export async function tracesTouchingRelations(
  runner: Runner,
  ns: string,
  rids: readonly string[],
): Promise<Map<string, Set<string>>> {
  const found = new Map<string, Set<string>>();
  for (const step of await nodesWhere(runner, ns, L_STEP, "relation_id", rids)) {
    const tid = ids.traceOfStep(idOf(step));
    found.set(tid, (found.get(tid) ?? new Set<string>()).add(idOf(step)));
  }
  return found;
}

/**
 * Find decision traces that reference any of some entities as actor, outcome, or step endpoint.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param eids (readonly string[]): the entity ids.
 * @return (Map<string, Set<string>>): each referencing trace id and the ids of its steps that matched, none when only
 *   the trace node does.
 */
export async function tracesTouchingEntities(
  runner: Runner,
  ns: string,
  eids: readonly string[],
): Promise<Map<string, Set<string>>> {
  const found = new Map<string, Set<string>>();
  const lookups: Array<[string, string[]]> = [
    [L_TRACE, ["actor_entity", "outcome_entity"]],
    [L_STEP, ["from_entity", "to_entity"]],
  ];
  for (const [label, keys] of lookups) {
    for (const key of keys) {
      for (const node of await nodesWhere(runner, ns, label, key, eids)) {
        const tid = label === L_TRACE ? idOf(node) : ids.traceOfStep(idOf(node));
        const steps = found.get(tid) ?? new Set<string>();
        if (label === L_STEP) steps.add(idOf(node));
        found.set(tid, steps);
      }
    }
  }
  for (const edge of await edgesAt(runner, ns, { from_label: L_STEP, to_label: L_ENTITY }, "to_in", eids)) {
    const tid = ids.traceOfStep(edge.from_id);
    found.set(tid, (found.get(tid) ?? new Set<string>()).add(edge.from_id));
  }
  return found;
}

/**
 * Find decision traces that name any of some entities as actor, outcome, or considered alternative.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param eids (readonly string[]): the entity ids.
 * @return (Set<string>): the trace ids.
 */
export async function tracesNamingEntities(runner: Runner, ns: string, eids: readonly string[]): Promise<Set<string>> {
  const found = new Set((await tracesWithAlternatives(runner, ns, eids)).keys());
  for (const key of ["actor_entity", "outcome_entity"]) {
    for (const node of await nodesWhere(runner, ns, L_TRACE, key, eids)) found.add(idOf(node));
  }
  return found;
}

/**
 * Find decision traces that list any of some entities as a considered alternative.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param eids (readonly string[]): the entity ids.
 * @return (Map<string, Set<string>>): each trace id with the given entities it considered.
 */
async function tracesWithAlternatives(
  runner: Runner,
  ns: string,
  eids: readonly string[],
): Promise<Map<string, Set<string>>> {
  const found = new Map<string, Set<string>>();
  for (const edge of await edgesAt(
    runner,
    ns,
    { from_label: L_TRACE, to_label: L_ENTITY, type: R_CONSIDERED },
    "to_in",
    eids,
  )) {
    found.set(edge.from_id, (found.get(edge.from_id) ?? new Set<string>()).add(edge.to_id));
  }
  return found;
}

/**
 * Drop considered alternatives from kept traces, leaving their links to the entity delete.
 *
 * The considered links stay until the entities are deleted with them, so a delete cut off after this write and
 * retried still finds the traces by those links and sees nothing left to drop.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param considered (ReadonlyMap<string, ReadonlySet<string>>): the alternative entity ids to drop from each trace.
 */
async function dropAlternatives(
  runner: Runner,
  ns: string,
  considered: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<void> {
  const tids = [...considered.keys()].sort(comparePy);
  await lockNodes(runner, ns, L_TRACE, tids);
  const stored = await nodesById(runner, ns, L_TRACE, tids);
  const rows: Array<[string, Props]> = [];
  for (const tid of tids.filter((id) => stored.has(id))) {
    const trace = decodeTrace(stored.get(tid)!, []);
    const remaining = trace.alternative_entities.filter((a) => !considered.get(tid)!.has(a));
    if (deepEqual(remaining, trace.alternative_entities)) continue;
    const props = encodeTraceProps({
      ns,
      id: tid,
      title: trace.title,
      actor_entity: trace.actor_entity,
      summary: trace.summary,
      rationale: trace.rationale,
      status: trace.status,
      outcome_entity: trace.outcome_entity,
      alternative_entities: remaining,
      event_time: trace.event_time,
      created_at: trace.created_at,
      updated_at: now(),
      status_history: trace.status_history,
    });
    rows.push([tid, props]);
  }
  for (const batch of batches(rows)) await runner.upsertNodes(ns, L_TRACE, batch);
}

/**
 * Point the steps of decision traces at the new ids of relations that moved, in trace id order.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param tids (Iterable<string>): the trace ids to rewrite.
 * @param moved (ReadonlyMap<string, string>): each moved relation id to its new id.
 * @param preserveTimestamp (boolean): rewrite only the steps without updating the decision itself.
 */
export async function repointSteps(
  runner: Runner,
  ns: string,
  tids: Iterable<string>,
  moved: ReadonlyMap<string, string>,
  preserveTimestamp = false,
): Promise<void> {
  for (const tid of [...tids].sort(comparePy)) {
    if (preserveTimestamp) await runner.lockNode(ns, L_TRACE, tid);
    const trace = await getTrace(runner, ns, tid);
    if (trace === null) continue;
    const steps = trace.steps.map((s) => moved.get(s.relation_id) ?? s.relation_id);
    if (preserveTimestamp) await writeSteps(runner, ns, tid, await resolveSteps(runner, ns, steps));
    else await updateTrace(runner, ns, tid, { steps });
  }
}

/**
 * Delete an entity and everything attached to it, including the merge records it survived or was absorbed in.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param given (string): the entity id.
 * @param caps (ReadonlyMap<string, RelationCap> | null | undefined): the schema's max_count limits, or null without a schema.
 * @return (DeleteResult): counts of what was removed and restored, and a warning per certified relation removed.
 */
export async function deleteEntity(
  runner: Runner,
  ns: string,
  given: string,
  caps?: ReadonlyMap<string, RelationCap> | null,
): Promise<DeleteResult> {
  const eid = ids.canonicalEntityId(given);
  const counts = await deleteEntities(runner, ns, [eid], caps);
  if (!counts.deleted_entities) throw await missingEntity(runner, ns, eid);
  return counts;
}

/**
 * Read every version of the edges matching a filter and anchored at a list of endpoints, a batch per query.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param filter (Omit<MatchEdgesOptions, "from_in" | "to_in" | "skip" | "limit">): the edge filter.
 * @param side ("from_in" | "to_in"): which endpoint the ids anchor.
 * @param endpoints (readonly string[]): the endpoint ids.
 * @return (EdgeRow[]): the edge rows.
 */
export async function edgesAt(
  runner: Runner,
  ns: string,
  filter: Omit<MatchEdgesOptions, "from_in" | "to_in" | "skip" | "limit">,
  side: "from_in" | "to_in",
  endpoints: readonly string[],
): Promise<EdgeRow[]> {
  const rows: EdgeRow[] = [];
  for (const batch of batches(endpoints)) rows.push(...(await allEdges(runner, ns, { ...filter, [side]: batch })));
  return rows;
}

/**
 * Refuse renaming an endpoint of a current certified relation, since the certification verified the old name.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param renamed (ReadonlyMap<string, string>): the new name of each renamed entity, by id.
 * @return (Promise<void>): nothing; throws ValidationError naming the first certified relation in id order.
 */
async function requireRenamesUncertified(
  runner: Runner,
  ns: string,
  renamed: ReadonlyMap<string, string>,
): Promise<void> {
  const endpoints = [...renamed.keys()].sort(comparePy);
  const edges: EdgeRow[] = [];
  for (const side of ["from_in", "to_in"] as const) {
    const rows = await edgesAt(
      runner,
      ns,
      { from_label: L_ENTITY, to_label: L_ENTITY, current_only: true },
      side,
      endpoints,
    );
    edges.push(...rows.filter((e) => isRelationType(e.type) && e.props.certified_at));
  }
  const edge = edges.sort((a, b) => comparePy(String(a.props.id), String(b.props.id)))[0];
  if (edge === undefined) return;
  const eid = renamed.has(edge.from_id) ? edge.from_id : edge.to_id;
  throw new ValidationError(
    `relation ${String(edge.props.id)} is certified by ${pyRepr(edge.props.certified_by)}, and renaming ${pyRepr(eid)} to ${pyRepr(renamed.get(eid))} would change it`,
    { code: "relation_certified", field: "name" },
  );
}

/**
 * Read every edge row matching a filter, page by page.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param filter (Omit<MatchEdgesOptions, "skip" | "limit">): the edge filter.
 * @param page (number): the rows to read per call.
 * @return (EdgeRow[]): the edge rows, in store order.
 */
export function allEdges(
  runner: Runner,
  ns: string,
  filter: Omit<MatchEdgesOptions, "skip" | "limit">,
  page = BATCH,
): Promise<EdgeRow[]> {
  return scan((skip, limit) => runner.matchEdges(ns, { ...filter, skip, limit }), page);
}

/**
 * Read the current preferences whose about_entity is one of some entities.
 *
 * One entity is matched by property; several read current preferences anchored at the namespace profiles.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param eids (ReadonlySet<string>): the entity ids.
 * @return (EdgeRow[]): the current preference edge rows.
 */
export async function preferencesAbout(runner: Runner, ns: string, eids: ReadonlySet<string>): Promise<EdgeRow[]> {
  if (eids.size === 1) {
    return allEdges(runner, ns, {
      from_label: L_PROFILE,
      current_only: true,
      equals: { about_entity: [...eids][0]! },
    });
  }
  const profiles = (await scan(nodeListing(runner, ns, L_PROFILE, {}), BATCH)).map(idOf);
  const current = await edgesAt(runner, ns, { from_label: L_PROFILE, current_only: true }, "from_in", profiles);
  current.sort((a, b) => comparePy(idOf(a.props), idOf(b.props)));
  return current.filter((e) => eids.has(e.props.about_entity as string));
}

/**
 * Detach-delete every node of one label whose property is one of some values, a batch per query.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param label (string): the node label.
 * @param key (string): the property.
 * @param values (readonly string[]): the accepted values.
 */
async function deleteNodesWhere(
  runner: Runner,
  ns: string,
  label: string,
  key: string,
  values: readonly string[],
): Promise<void> {
  const doomed = (await nodesWhere(runner, ns, label, key, values)).map(idOf);
  for (const batch of batches(doomed)) await runner.deleteNodes(ns, label, batch);
}

/**
 * Count the preference versions a caller wrote, leaving out those only written to drop a deleted about_entity.
 *
 * @param edges (readonly EdgeRow[]): preference edge rows.
 * @return (number): how many rows were not written by an entity delete.
 */
function authoredVersions(edges: readonly EdgeRow[]): number {
  return edges.filter((edge) => edge.props[ABOUT_DROPPED] !== true).length;
}

/**
 * Run independent reads in bounded groups, waiting for the whole group before raising a failure.
 *
 * @param runner (Runner): graph runner, sequential unless it supports parallelReads.
 * @param tasks (Array<() => Promise<unknown>>): deferred independent reads.
 * @return (Promise<T>): their results, in order.
 */
export async function independentReads<T extends unknown[]>(
  runner: Runner,
  ...tasks: { [K in keyof T]: () => Promise<T[K]> }
): Promise<T> {
  const width = Math.max(1, runner.parallelReads ?? 1);
  const out: unknown[] = [];
  for (let start = 0; start < tasks.length; start += width) {
    if (width === 1) {
      out.push(await tasks[start]!());
      continue;
    }
    const results = await Promise.allSettled(tasks.slice(start, start + width).map((task) => task()));
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
      out.push(result.value);
    }
  }
  return out as T;
}

/**
 * Run a read, starting an independent read the caller needs later in the same group when the store overlaps reads.
 *
 * The later read's failure is held until the caller awaits it, so errors surface where they did when it ran alone.
 * A store without parallelReads runs the later read only when it is awaited, as before.
 *
 * @param runner (Runner): graph runner.
 * @param read (() => Promise<T>): the read needed now.
 * @param later (() => Promise<U>): the independent read needed later.
 * @return (Promise<[T, () => Promise<U>]>): the read's result, and the later read to await.
 */
async function readAlongside<T, U>(
  runner: Runner,
  read: () => Promise<T>,
  later: () => Promise<U>,
): Promise<[T, () => Promise<U>]> {
  if (Math.max(1, runner.parallelReads ?? 1) === 1) return [await read(), later];
  const deferred = async (): Promise<PromiseSettledResult<U>> => {
    try {
      return { status: "fulfilled", value: await later() };
    } catch (reason) {
      return { status: "rejected", reason };
    }
  };
  const [first, held] = await independentReads<[T, PromiseSettledResult<U>]>(runner, read, deferred);
  return [
    first,
    async () => {
      if (held.status === "rejected") throw held.reason;
      return held.value;
    },
  ];
}

/**
 * Delete many entities and everything attached to them, reading and deleting in batches.
 *
 * The result matches deleting them one by one: their relations with every version and the relations' evidence,
 * decisions that reference an entity or use one of those relations as a step, their profiles and the preferences
 * pointing at them, their evidence, and the merge records they survived or were absorbed in. A considered
 * alternative is dropped from a decision that is kept, and a kept preference about a deleted entity loses its
 * about_entity in a new version. Ids that are not stored are skipped.
 *
 * deleted_preference_versions counts the versions of each preference removed with its subject or value entity, once
 * per preference however many of its entities are deleted. A version written only to drop a deleted about_entity
 * is never counted, so the total is the same in any delete order, in one batch, and in a prune.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param given (readonly string[]): the canonical entity ids.
 * @param caps (ReadonlyMap<string, RelationCap> | null | undefined): the schema's max_count limits, or null without a schema.
 * @param cause (Tombstone["cause"]): what the tombstones record as the cause, "delete" or "prune".
 * @return (DeleteResult): counts of what was removed and restored, and a warning per certified relation removed.
 */
export async function deleteEntities(
  runner: Runner,
  ns: string,
  given: readonly string[],
  caps?: ReadonlyMap<string, RelationCap> | null,
  cause: Tombstone["cause"] = "delete",
): Promise<DeleteResult> {
  const counts: DeleteResult = { ...NO_DELETES, warnings: [] };
  const stored = await nodesById(runner, ns, L_ENTITY, dedupList(given));
  const eids = [...stored.keys()];
  if (!eids.length) return counts;
  const doomed = new Set(eids);
  const [outgoing, incoming, traces, considered, foundProfiles, about, valued, survived, absorbed] =
    await independentReads(
      runner,
      () => edgesAt(runner, ns, { from_label: L_ENTITY, to_label: L_ENTITY }, "from_in", eids),
      () => edgesAt(runner, ns, { from_label: L_ENTITY, to_label: L_ENTITY }, "to_in", eids),
      () => tracesTouchingEntities(runner, ns, eids),
      () => tracesWithAlternatives(runner, ns, eids),
      () => nodesById(runner, ns, L_PROFILE, eids.map(ids.profileId)),
      () => preferencesAbout(runner, ns, doomed),
      () => edgesAt(runner, ns, { from_label: L_PROFILE, to_label: L_ENTITY }, "to_in", eids),
      () => nodesWhere(runner, ns, L_MERGE, "survivor_id", eids),
      () => nodesWhere(runner, ns, L_MERGE, "absorbed_id", eids),
    );
  const seen = new Map<string, string>();
  const newest = new Map<string, EdgeRow>();
  for (const edge of [...outgoing, ...incoming]) {
    if (!isRelationType(edge.type)) continue;
    seen.set(JSON.stringify([idOf(edge.props), revisionOf(edge)]), idOf(edge.props));
    keepNewest(newest, edge);
  }
  const rids = dedupList([...seen.values()]);
  counts.deleted_relation_versions = seen.size;
  const at = now();
  const history = [...outgoing, ...incoming].filter((edge) => isRelationType(edge.type));
  const backing = await nodesWhere(runner, ns, L_EVIDENCE, "target_id", rids);
  await bury(runner, ns, cause, stored.values(), newest.values(), at, history, true, backing);
  const profiles = [...foundProfiles.keys()];
  const goneProfiles = new Set(profiles);
  const merges = dedupList([...survived, ...absorbed].map(idOf));
  const [stepped, authored, evidence, entries] = await independentReads(
    runner,
    () => tracesTouchingRelations(runner, ns, rids),
    () => edgesAt(runner, ns, { from_label: L_PROFILE }, "from_in", profiles),
    () => nodesWhere(runner, ns, L_EVIDENCE, "target_id", eids),
    () => nodesWhere(runner, ns, L_MERGE_ENTRY, "merge_id", merges),
  );
  for (const [tid, steps] of stepped) {
    traces.set(tid, new Set([...(traces.get(tid) ?? []), ...steps]));
  }
  counts.deleted_decisions = await deleteTraces(runner, ns, traces);
  await dropAlternatives(runner, ns, new Map([...considered].filter(([tid]) => !traces.has(tid))));
  counts.deleted_preference_versions = authoredVersions(authored);
  for (const pref of about) {
    if (!doomed.has(pref.to_id) && !goneProfiles.has(pref.from_id)) {
      await updatePreference(
        runner,
        ns,
        idOf(pref.props),
        { properties: null, remove_properties: [], clear: ["about_entity"] },
        true,
      );
    }
  }
  counts.deleted_preference_versions += authoredVersions(
    valued.filter((edge) => PREFERENCE_EDGE_TYPES.includes(edge.type) && !goneProfiles.has(edge.from_id)),
  );
  for (const batch of batches(profiles)) await runner.deleteNodes(ns, L_PROFILE, batch);
  for (const batch of batches([...backing, ...evidence].map(idOf))) await runner.deleteNodes(ns, L_EVIDENCE, batch);
  const gonePrefs = [...authored, ...valued].filter((e) => isPreferenceType(e.type)).map((e) => idOf(e.props));
  await deleteNodesWhere(runner, ns, L_EVIDENCE, "target_id", dedupList(gonePrefs));
  for (const batch of batches(eids)) await deleteEntityNodes(runner, ns, batch);
  for (const batch of batches(entries.map(idOf))) await runner.deleteNodes(ns, L_MERGE_ENTRY, batch);
  for (const batch of batches(merges)) await runner.deleteNodes(ns, L_MERGE, batch);
  counts.deleted_entities = eids.length;
  counts.warnings = certifiedDeleted(newest.values());
  counts.restored_relations = await resettleEndpoints(
    runner,
    ns,
    newest.values(),
    caps,
    at,
    false,
    null,
    new Set(),
    false,
    [],
    "",
  );
  return counts;
}

/**
 * Return the oldest created_at time stored for each relation id.
 *
 * @param edges (Iterable<EdgeRow>): edge rows with id and created_at props.
 * @return (Map<string, Date>): each relation id to its earliest created_at.
 */
export function firstCreated(edges: Iterable<EdgeRow>): Map<string, Date> {
  const first = new Map<string, Date>();
  for (const edge of edges) {
    const rid = idOf(edge.props);
    const created = fromIso(edge.props.created_at as string)!;
    const prev = first.get(rid);
    if (!prev || epochMicros(created) < epochMicros(prev)) first.set(rid, created);
  }
  return first;
}

/**
 * Return every tombstone written at or after a still-stored target's first write time.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param kind ("entity" | "relation"): the target kind.
 * @param written (ReadonlyMap<string, Date>): when each still stored target was first written.
 * @return (Promise<Props[]>): matching tombstone rows.
 */
async function pendingTombstones(
  runner: Runner,
  ns: string,
  kind: "entity" | "relation",
  written: ReadonlyMap<string, Date>,
): Promise<Props[]> {
  if (!written.size) return [];
  const rows = await nodesWhere(runner, ns, L_TOMBSTONE, "target_id", [...written.keys()].sort(), { kind });
  return rows.filter(
    (row) => epochMicros(fromIso(row.deleted_at as string)!) >= epochMicros(written.get(row.target_id as string)!),
  );
}

/**
 * Remove pending tombstones for targets moved or removed without burying them.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param kind ("entity" | "relation"): the target kind.
 * @param written (ReadonlyMap<string, Date>): when each still stored target was first written.
 */
export async function clearPendingTombstones(
  runner: Runner,
  ns: string,
  kind: "entity" | "relation",
  written: ReadonlyMap<string, Date>,
): Promise<void> {
  const rows = await pendingTombstones(runner, ns, kind, written);
  for (const batch of batches(rows.map((row) => row.id as string))) await runner.deleteNodes(ns, L_TOMBSTONE, batch);
}

/**
 * Find the targets a cut-off delete already buried, so a retry of that delete keeps their tombstones.
 *
 * A tombstone belongs to an interrupted delete when its target is still stored and was first written at or before the
 * tombstone's deleted_at; a target written after it was created again since an earlier delete.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param kind ("entity" | "relation"): the target kind.
 * @param written (Map<string, Date>): when each still stored target was first written.
 * @return (Promise<Map<string, Props>>): the latest matching tombstone for each target.
 */
async function interrupted(
  runner: Runner,
  ns: string,
  kind: "entity" | "relation",
  written: ReadonlyMap<string, Date>,
): Promise<Map<string, Props>> {
  const found = new Map<string, Props>();
  for (const row of await pendingTombstones(runner, ns, kind, written)) {
    const previous = found.get(row.target_id as string);
    if (
      !previous ||
      epochMicros(fromIso(row.deleted_at as string)!) > epochMicros(fromIso(previous.deleted_at as string)!)
    ) {
      found.set(row.target_id as string, row);
    }
  }
  return found;
}

/** By property key, the last set each value counts in, under its jsonKey, and the value to go back to. */
type StatedUntil = Map<string, { until: Map<string, number>; back: JsonObject[string]; last: number }>;

/** Some values stated of one property, each under its jsonKey, with when their source changed each, or OPEN. */
type Stated = {
  at: string;
  rank: string;
  key: string;
  stated: Map<string, JsonObject[string]>;
  ended: Map<string, string>;
};
const OPEN = "~";

/**
 * The values each source stated of one target, by property key, a source's records taken as one.
 *
 * Records that a merge or a dedupe moved have no known order, so with one of those they stay apart. A value the target
 * refused comes before the source's others when the target kept one of those, and before another source's value.
 *
 * @param rows (readonly Props[]): the target's evidence rows.
 * @param held ((key: string, when: string) => string | null): the jsonKey of the value the target held of a property at a time, or null for none.
 * @return (Stated[]): property keys with some values, the newest last, and those stated last at the end.
 */
function statedInTurn(rows: readonly Props[], held: (key: string, when: string) => string | null): Stated[] {
  type Said = Stated & { first: string; spans: Map<string, [begun: string, end: string]> };
  const said = new Map<string, { apart: boolean; records: Said[] }>();
  const own = new Set<string>();
  for (const row of rows) {
    for (const [key, stated] of valuesByKey(evidenceValues(row))) {
      for (const index of stated.keys()) own.add(JSON.stringify([key, row.source_id ?? null, index]));
    }
  }
  for (const row of [...rows].sort(evidenceOrder)) {
    const values = evidenceValues(row);
    const again = new Map(Object.entries(values.again ?? {}));
    for (const [key, stated] of valuesByKey(values)) {
      const id = JSON.stringify([key, row.source_id ?? null]);
      const source = said.get(id) ?? { apart: false, records: [] };
      said.set(id, source);
      const first = (row.created_at as string | null) ?? "";
      const newest = [...stated.keys()].at(-1)!;
      let at = again.get(key) ?? first;
      let rank = at;
      if (!at) {
        const now = held(key, first);
        const kept = now !== newest && own.has(JSON.stringify([key, row.source_id ?? null, now]));
        [at, rank] = [kept ? "" : first, now === newest ? first : ""];
      }
      const spans: Said["spans"] = new Map();
      for (const [i, span] of endedOf(values, key)) spans.set(i, span ? [span[0] ?? first, span[1]] : [OPEN, OPEN]);
      spans.set(newest, [at, OPEN]);
      source.records.push({ at, rank, first, key, stated, ended: new Map(), spans });
      source.apart ||= values.moved === true;
    }
  }
  const out = [...said.values()].flatMap(({ apart, records }) => {
    if (apart) return records;
    const [turns, ends]: [Stated["stated"], Stated["ended"]] = [new Map(), new Map()];
    records.sort((a, b) => comparePy(a.at, b.at));
    const times = records.flatMap(({ at, first, stated, spans }) => [
      ...[...spans].map(([index, [begun]]) => [begun, index] as const),
      ...(at && stated.size === 1 ? [[first, [...stated.keys()][0]!] as const] : []),
    ]);
    for (const { stated, spans } of records) {
      for (const [index, value] of stated) {
        turns.delete(index);
        turns.set(index, value);
        const [begun, end] = spans.get(index)!;
        const next = times.filter(([t, other]) => comparePy(t, begun) > 0 && other !== index).map(([t]) => t);
        ends.set(index, [ends.get(index) ?? "", [end, ...next].sort(comparePy)[0]!].sort(comparePy)[1]!);
      }
    }
    return [{ ...records.at(-1)!, stated: turns, ended: ends }];
  });
  return out.sort((a, b) => comparePy(a.rank, b.rank));
}

/**
 * How long the values some evidence rows state of one target count as theirs, over the property sets it held.
 *
 * A value a source changed was stated before the target last held the source's newest one, so a later set with the
 * changed value got it from someone else, as did a set that took it back after the source changed it. An erased source
 * and one that stays count alike, so that erasing both leaves no value of theirs.
 *
 * @param rows (readonly Props[]): the target's evidence rows.
 * @param sets (readonly JsonObject[]): the property sets the target held, oldest first.
 * @param starts (readonly string[]): when the target took each set.
 * @param byHand (HandSets): the values known to be written by hand, which are not theirs.
 * @return (StatedUntil): the last set each value counts in, and the newest value of the record whose newest value the
 *     target held last.
 */
function statedUntil(
  rows: readonly Props[],
  sets: readonly JsonObject[],
  starts: readonly string[],
  byHand: HandSets = new Map(),
): StatedUntil {
  const keys = rows.flatMap((row) => Object.keys(evidenceValues(row).properties ?? {}));
  const runs = new Map(keys.map((key) => [key, new Map<string, Array<[first: number, last: number]>>()]));
  for (const [at, properties] of sets.entries()) {
    for (const [key, value] of Object.entries(properties)) {
      const held = runs.get(key);
      if (!held) continue;
      const found = held.get(jsonKey(value)) ?? [];
      if (found.at(-1)?.[1] === at - 1) found.at(-1)![1] = at;
      else held.set(jsonKey(value), [...found, [at, at]]);
    }
  }
  const said = statedInTurn(rows, (key, when) => {
    const properties = sets[starts.findLastIndex((start) => comparePy(start, when) <= 0)] ?? {};
    return Object.hasOwn(properties, key) ? jsonKey(properties[key]!) : null;
  });
  const out: StatedUntil = new Map();
  for (const { key, stated, ended } of said) {
    const [newest, value] = [...stated].at(-1)!;
    const last = runs.get(key)!.get(newest)?.at(-1)?.[1];
    const entry = out.get(key) ?? { until: new Map<string, number>(), back: value, last: -1 };
    out.set(key, entry);
    for (const index of stated.keys()) {
      let until = last === undefined || index === newest ? Number.POSITIVE_INFINITY : last;
      const held = index === newest ? (runs.get(key)!.get(index) ?? []) : [];
      const own = held.filter(([first]) => !byHand.get(first)?.has(key));
      if (own.at(-1) !== held.at(-1)) until = own.at(-1)?.[1] ?? 0;
      const left = ended.get(index) ?? OPEN;
      if (index !== newest && left !== OPEN) {
        const own = (runs.get(key)!.get(index) ?? []).filter(([first]) => comparePy(starts[first]!, left) <= 0);
        until = Math.min(until, own.at(-1)?.[1] ?? 0);
      }
      entry.until.set(index, Math.max(entry.until.get(index) ?? 0, until));
    }
    if ((last ?? -1) >= entry.last) [entry.back, entry.last] = [value, last ?? -1];
  }
  return out;
}

/**
 * Cut some evidence rows down to what tells which source stated which values, and when.
 *
 * @param evidence (Iterable<Props>): the stored evidence rows.
 * @return (Map<string, Props[]>): each target's rows, oldest first, leaving out rows with no values.
 */
function statementsOf(evidence: Iterable<Props>): Map<string, Props[]> {
  const out = new Map<string, Props[]>();
  for (const { id, target_id, source_id, created_at, values_json } of [...evidence].sort(evidenceOrder)) {
    const kept = { id, target_id, source_id, created_at, values_json };
    const { starts: _starts, dropped: _dropped, returned: _returned, ...values } = evidenceValues(kept);
    if (!Object.keys(values).length) continue;
    out.set(target_id as string, [...(out.get(target_id as string) ?? []), kept]);
  }
  return out;
}

/**
 * Write a tombstone for each entity and relation about to be deleted, so a diff reports the delete.
 *
 * Call it before the first delete, since a relation's versions exist nowhere else once they are deleted. A target
 * that an earlier, cut-off delete already buried keeps that tombstone, so retrying the delete adds no second one.
 * A relation's tombstone also keeps the values each source stated, since its evidence is deleted too and eraseSource
 * must still tell which of them a source gave.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param cause (Tombstone["cause"]): "delete", "prune", or "dedupe".
 * @param entities (Iterable<Props>): the stored entity nodes.
 * @param relations (Iterable<EdgeRow>): one edge row of each relation, its newest version.
 * @param deletedAt (Date): the delete time, shared with the restores it causes.
 * @param history (Iterable<EdgeRow>): every version of those relations, in any order and possibly repeated.
 * @param keepProperties (boolean): keep the versions' properties; false stores them empty.
 * @param evidence (Iterable<Props>): the stored evidence rows of those relations.
 */
export async function bury(
  runner: Runner,
  ns: string,
  cause: Tombstone["cause"],
  entities: Iterable<Props>,
  relations: Iterable<EdgeRow>,
  deletedAt: Date = now(),
  history: Iterable<EdgeRow> = [],
  keepProperties = true,
  evidence: Iterable<Props> = [],
): Promise<void> {
  const at = toIso(deletedAt)!;
  const stored = [...entities];
  const newest = [...relations];
  const allHistory = [...history];
  const versions = new Map<string, Map<number, Props>>();
  for (const edge of allHistory) {
    const { ns: _, ...props } = edge.props;
    if (!keepProperties) props.properties_json = dumps({});
    const byRevision = versions.get(idOf(props)) ?? new Map<number, Props>();
    byRevision.set(revisionOf(edge), props);
    versions.set(idOf(props), byRevision);
  }
  const stated = keepProperties ? statementsOf(evidence) : new Map<string, Props[]>();
  const rows: Props[] = stored.map((e) => ({ kind: "entity", target_id: e.id, type: e.type }));
  for (const e of newest) {
    const row: Props = {
      kind: "relation",
      target_id: idOf(e.props),
      type: e.type,
      from_entity: e.from_id,
      to_entity: e.to_id,
    };
    const kept = versions.get(idOf(e.props));
    if (kept) row.versions_json = dumps([...kept].sort(([a], [b]) => a - b).map(([, v]) => v));
    const said = stated.get(idOf(e.props));
    if (said) row.stated_json = dumps(said);
    rows.push(row);
  }
  const buriedEntities = await interrupted(
    runner,
    ns,
    "entity",
    new Map(stored.map((e) => [e.id as string, fromIso(e.created_at as string)!])),
  );
  const buriedRelations = await interrupted(runner, ns, "relation", firstCreated([...newest, ...allHistory]));
  const nodes: NodeRow[] = [];
  for (const row of rows) {
    const target = row.target_id as string;
    const previous = (row.kind === "entity" ? buriedEntities : buriedRelations).get(target);
    if (previous) {
      const current = versions.get(target);
      if (row.kind === "relation" && current) {
        const merged = new Map(loads<Props[]>(previous.versions_json, []).map((v) => [Number(v.revision), v]));
        for (const [revision, props] of current) merged.set(revision, props);
        const updated: Props = {
          ...previous,
          versions_json: dumps([...merged].sort(([a], [b]) => a - b).map(([, v]) => v)),
        };
        const said = [...loadsStored<Props[]>(previous, "stated_json", [], "array"), ...(stated.get(target) ?? [])];
        if (said.length) updated.stated_json = dumps([...new Map(said.map((one) => [idOf(one), one])).values()]);
        nodes.push([previous.id as string, updated]);
      }
      continue;
    }
    const tid = ids.tombstoneId(row.kind as string, target, at);
    nodes.push([tid, { ...row, id: tid, ns, cause, deleted_at: at }]);
  }
  for (const batch of batches(nodes)) await runner.upsertNodes(ns, L_TOMBSTONE, batch);
}

/**
 * Add one delete's counts into a running total.
 *
 * @param total (DeleteResult): the running counts, updated in place.
 * @param counts (DeleteResult): one delete's counts.
 */
export function addCounts(total: DeleteResult, counts: DeleteResult): void {
  for (const key of Object.keys(total) as Array<keyof DeleteResult>) {
    if (key === "warnings") total.warnings = [...total.warnings, ...counts.warnings];
    else total[key] += counts[key];
  }
}

/**
 * Delete many relations with every version, skipping ids that are not stored, reading and deleting in batches.
 *
 * The result matches deleting them one by one, except that the max_count endpoints are settled once after every
 * delete, so a relation that an earlier delete would restore and a later one deletes is never restored and so is
 * counted neither as restored nor as a deleted version of that intermediate revision.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rids (readonly string[]): the relation ids.
 * @param caps (ReadonlyMap<string, RelationCap> | null | undefined): the schema's max_count limits, or null without a schema.
 * @param cause (Tombstone["cause"]): what the tombstones record as the cause, "delete" or "prune".
 * @param keepProperties (boolean): keep the properties in the tombstones' versions; false stores them empty.
 * @param erasing (string): the source being erased, or empty for a plain deletion.
 * @return (DeleteResult): counts of what was removed and restored, and a warning per certified relation removed.
 */
export async function deleteRelations(
  runner: Runner,
  ns: string,
  rids: readonly string[],
  caps?: ReadonlyMap<string, RelationCap> | null,
  cause: Tombstone["cause"] = "delete",
  keepProperties = true,
  erasing = "",
): Promise<DeleteResult> {
  const counts: DeleteResult = { ...NO_DELETES, warnings: [] };
  const versions = await relationVersions(runner, ns, dedupList(rids));
  if (!versions.size) return counts;
  const found = [...versions.keys()];
  const newest = [...versions.values()].map((edges) => newestEdge(edges)!);
  const at = now();
  const evidence = await nodesWhere(runner, ns, L_EVIDENCE, "target_id", found);
  await bury(runner, ns, cause, [], newest, at, [...versions.values()].flat(), keepProperties, evidence);
  counts.deleted_decisions = await deleteTraces(runner, ns, await tracesTouchingRelations(runner, ns, found));
  for (const batch of batches(found, RELATION_ID_BATCH)) {
    if (runner.deleteEdgesFrom) {
      const sources = batch.flatMap((rid) => versions.get(rid)!.map((e) => e.from_id));
      await runner.deleteEdgesFrom(ns, batch, sources);
    } else {
      for (const rid of batch) await runner.deleteEdges(ns, rid);
    }
  }
  counts.deleted_relation_versions = [...versions.values()].flat().length;
  for (const batch of batches(evidence.map(idOf))) await runner.deleteNodes(ns, L_EVIDENCE, batch);
  counts.warnings = certifiedDeleted(newest);
  counts.restored_relations = await resettleEndpoints(
    runner,
    ns,
    newest,
    caps,
    at,
    false,
    null,
    new Set(),
    false,
    [],
    erasing,
  );
  return counts;
}

/**
 * Read every version of many relations or preferences, a batch of ids per query where the store can.
 *
 * A server may cap a long answer, so a batch with a page of rows or more is read again in halves.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rids (readonly string[]): the relation or preference ids.
 * @param kind ("relation" | "preference"): what the ids name.
 * @return (Map<string, EdgeRow[]>): the versions of each stored one by id, in the order the ids were given; ids that name none are left out.
 */
export async function relationVersions(
  runner: Runner,
  ns: string,
  rids: readonly string[],
  kind: "relation" | "preference" = "relation",
): Promise<Map<string, EdgeRow[]>> {
  const [label, keep] = kind === "relation" ? [L_ENTITY, isRelationType] : [L_PROFILE, isPreferenceType];
  const found = new Map<string, EdgeRow[]>();
  const pending = [...batches(rids, RELATION_ID_BATCH)].reverse();
  for (let batch = pending.pop(); batch !== undefined; batch = pending.pop()) {
    let rows = runner.edgeVersions ? await runner.edgeVersions(ns, label, L_ENTITY, batch) : null;
    if (rows === null) {
      rows = [];
      for (const rid of batch) rows.push(...(await runner.listEdgeVersions(ns, rid)));
    } else if (rows.length >= PAGE && batch.length > 1) {
      const half = Math.floor(batch.length / 2);
      pending.push(batch.slice(half), batch.slice(0, half));
      continue;
    }
    for (const edge of rows) {
      if (keep(edge.type)) found.set(idOf(edge.props), [...(found.get(idOf(edge.props)) ?? []), edge]);
    }
  }
  return new Map(rids.filter((rid) => found.has(rid)).map((rid) => [rid, found.get(rid)!]));
}

export const isRelationType = (rtype: string): boolean => !EDGE_TYPES.has(rtype);

type RelationEnds = Pick<Relation, "from_entity" | "type" | "to_entity">;

export const relationOf = (e: EdgeRow): Relation =>
  decodeRelation(e.props, { from_entity: e.from_id, to_entity: e.to_id, type: e.type });
const isPreferenceType = (rtype: string): boolean => preferenceStanceOf(rtype) !== null;

async function typedEdgeVersions(
  runner: Runner,
  ns: string,
  eid: string,
  keep: (t: string) => boolean,
): Promise<EdgeRow[]> {
  return (await runner.listEdgeVersions(ns, eid)).filter((e) => keep(e.type));
}

/**
 * Fetch the current version of a relation by id.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rid (string): the relation id.
 * @param at (AsOf | null): fetch the version valid at this time (see readAt) instead of the current one, with source_count recounted for at.known.
 * @return (Promise<Relation | null>): the current version, or null.
 */
export async function getRelationCurrent(
  runner: Runner,
  ns: string,
  rid: string,
  at: AsOf | null = null,
): Promise<Relation | null> {
  requireStr("relation id", rid, "id");
  if (at !== null && (!at.scheduled || at.scheduled.has(rid))) {
    const picked = versionAsOf((await typedEdgeVersions(runner, ns, rid, isRelationType)).map(relationOf), at);
    return picked === null ? null : (await withKnownSources(runner, ns, [picked], at.known))[0]!;
  }
  const edge = await runner.getCurrentEdge(ns, rid);
  return edge === null || !isRelationType(edge.type) ? null : relationOf(edge);
}

export async function relationExists(runner: Runner, ns: string, rid: string): Promise<boolean> {
  return (await typedEdgeVersions(runner, ns, rid, isRelationType)).length > 0;
}

export async function listRelationVersions(
  runner: Runner,
  ns: string,
  rid: string,
  newestFirst: boolean,
): Promise<Relation[]> {
  requireStr("relation id", rid, "id");
  const rels = (await typedEdgeVersions(runner, ns, rid, isRelationType)).map(relationOf);
  if (newestFirst) rels.reverse();
  return rels;
}

interface ClaimState {
  active: number;
  seen: number;
}

interface Claim {
  readonly states: Map<string, ClaimState>;
  readonly key: string;
  readonly state: ClaimState;
  readonly contended: () => boolean;
}

const CLAIMS = new WeakMap<Runner, Map<string, ClaimState>>();
const HELD = new AsyncLocalStorage<Map<ClaimState, Claim>>();

/**
 * Hold the relations and preferences a write attempt claims until it ends, sharing an enclosing attempt's scope.
 *
 * @param write (() => Promise<T>): the write attempt.
 * @return (Promise<T>): the write's result; the claims taken inside are released when it settles.
 */
export async function withClaims<T>(write: () => Promise<T>): Promise<T> {
  if (HELD.getStore() !== undefined) return write();
  const held = new Map<ClaimState, Claim>();
  try {
    return await HELD.run(held, write);
  } finally {
    for (const { states, key, state } of held.values()) {
      state.active -= 1;
      if (!state.active) states.delete(key);
    }
  }
}

/**
 * Claim a relation or preference for the running write attempt, before it is read.
 *
 * On an auto-commit store the retire and the create are two statements, and writers that share an outer
 * transaction share its lock, so of the writes that find a record with no current version only the one that held
 * it first completes it, and only when no write found it current meanwhile.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param id (string): the relation or preference id.
 * @return (Claim): the record's holding attempts and times one found it current, and whether another may write it.
 */
function takeClaim(runner: Runner, ns: string, id: string): Claim {
  const held = HELD.getStore()!;
  const states = CLAIMS.get(runner) ?? new Map<string, ClaimState>();
  CLAIMS.set(runner, states);
  const key = JSON.stringify([ns, id]);
  const existing = states.get(key);
  const own = existing === undefined ? undefined : held.get(existing);
  if (own !== undefined) return own;
  const state = existing ?? { active: 0, seen: 0 };
  states.set(key, state);
  state.active += 1;
  const [first, seen] = [state.active === 1, state.seen];
  const claim = { states, key, state, contended: () => !first || state.seen !== seen };
  held.set(state, claim);
  return claim;
}

/**
 * Record that a write attempt found a record current, so it may retire that version before writing the next.
 *
 * @param claim (Claim): the attempt's claim on the record, from takeClaim.
 * @return (void): nothing.
 */
function foundCurrent(claim: Claim): void {
  claim.state.seen += 1;
}

/**
 * Throw TransientError when another write may be writing a relation or preference found with no current version.
 *
 * @param claim (Claim): the record's claim, from takeClaim.
 * @param id (string): the relation or preference id.
 * @param kind ("relation" | "preference"): the object kind, for the error.
 * @return (void): nothing; throws TransientError for a record another write may still be writing.
 */
function requireUnshared(claim: Claim, id: string, kind: "relation" | "preference"): void {
  if (claim.contended()) {
    throw new TransientError(`${kind} ${pyRepr(id)} has no current version right now (concurrent write); retry`);
  }
}

/**
 * Write a relation version as the current one.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param ends (RelationEnds): the endpoints and type.
 * @param props (Props): the encoded version.
 * @return (Relation): the written version.
 */
async function writeRelationVersion(runner: Runner, ns: string, ends: RelationEnds, props: Props): Promise<Relation> {
  rejectReservedRelType(ends.type, ends.type);
  await schedule(runner, ns, [props]);
  if (!(await runner.createEdge(ns, ends.type, L_ENTITY, ends.from_entity, L_ENTITY, ends.to_entity, props))) {
    await throwMissingEndpoints(runner, ns, ends.from_entity, ends.to_entity);
  }
  return decodeRelation(props, ends);
}

/**
 * Throw the error for a relation version whose endpoints are gone.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param fromId (string): the source entity id.
 * @param toId (string): the destination entity id.
 * @return (Promise<never>): never; always throws, naming a close id when one endpoint is missing.
 */
async function throwMissingEndpoints(runner: Runner, ns: string, fromId: string, toId: string): Promise<never> {
  await requireEndpoints(runner, ns, fromId, toId, ENDPOINT_HINT);
  throw new ValidationError(
    `relation endpoints not found (from=${pyRepr(fromId)}, to=${pyRepr(toId)}); ${ENDPOINT_HINT}`,
    {
      code: "unknown_reference",
    },
  );
}

export const revisionOf = (e: EdgeRow): number => Math.trunc(Number(e.props.revision));

/**
 * Every stored version of a relation as an edge row, oldest first.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rid (string): the relation id.
 * @return (Promise<EdgeRow[]>): the versions, empty when the id names a different edge type.
 */
export async function relationEdges(runner: Runner, ns: string, rid: string): Promise<EdgeRow[]> {
  return (await typedEdgeVersions(runner, ns, rid, isRelationType)).sort((a, b) => revisionOf(a) - revisionOf(b));
}

/**
 * Every stored version of a preference, as edge rows, oldest revision first.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param pid (string): the preference id.
 * @return (EdgeRow[]): the edge rows.
 */
export async function preferenceEdges(runner: Runner, ns: string, pid: string): Promise<EdgeRow[]> {
  return (await typedEdgeVersions(runner, ns, pid, isPreferenceType)).sort((a, b) => revisionOf(a) - revisionOf(b));
}

/**
 * Keep an edge version by id when it has a higher revision than the one kept so far.
 *
 * @param found (Map<string, EdgeRow>): the newest edge row by id, updated in place.
 * @param edge (EdgeRow): the edge version.
 */
function keepNewest(found: Map<string, EdgeRow>, edge: EdgeRow): void {
  const kept = found.get(idOf(edge.props));
  if (kept === undefined || revisionOf(edge) > revisionOf(kept)) found.set(idOf(edge.props), edge);
}

/**
 * Pick the highest revision among edge versions.
 *
 * @param edges (readonly EdgeRow[]): the versions.
 * @return (EdgeRow | null): the newest version, or null when there is none.
 */
function newestEdge(edges: readonly EdgeRow[]): EdgeRow | null {
  let best: EdgeRow | null = null;
  for (const e of edges) if (best === null || revisionOf(e) > revisionOf(best)) best = e;
  return best;
}

/**
 * Reject a write that would change the endpoints or type of an existing relation.
 *
 * @param rid (string): the relation id.
 * @param stored (readonly [string, string, string]): the stored (from, type, to).
 * @param given (readonly [string, string, string]): the written (from, type, to).
 */
function requireSameEnds(
  rid: string,
  stored: readonly [string, string, string],
  given: readonly [string, string, string],
): void {
  if (stored.some((part, i) => part !== given[i])) {
    throw new ValidationError(
      `relation ${pyRepr(rid)} already exists with different endpoints/type; ` +
        "endpoints and type are immutable; create a new relation to change them",
      { code: "immutable_identity" },
    );
  }
}

/**
 * Describe which relation retired a relation and when, for errors about a relation that is not current.
 *
 * @param rel (Relation): the retired version.
 * @return (string): the description.
 */
export const invalidatedNote = (rel: Relation | Preference): string =>
  rel.invalidated_by == null
    ? `${"stance" in rel ? "preference" : "relation"} ${rel.id} ended at ${jsonIso(rel.invalidated_at as Date)}`
    : `${"stance" in rel ? "preference" : "relation"} ${rel.id} was invalidated by ${rel.invalidated_by} at ${jsonIso(rel.invalidated_at as Date)}`;

/**
 * Return the highest revision of a relation, current or not.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rid (string): the relation id.
 * @return (Relation | null): the newest version, or null when the relation does not exist.
 */
async function newestRelation(runner: Runner, ns: string, rid: string): Promise<Relation | null> {
  const edge = newestEdge(await typedEdgeVersions(runner, ns, rid, isRelationType));
  return edge === null ? null : relationOf(edge);
}

/**
 * Return the highest revision of a preference, current or not.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param pid (string): the preference id.
 * @return (Preference | null): the newest version, or null when the preference does not exist.
 */
async function newestPreference(runner: Runner, ns: string, pid: string): Promise<Preference | null> {
  const edge = newestEdge(await typedEdgeVersions(runner, ns, pid, isPreferenceType));
  return edge === null ? null : preferenceOf(edge);
}

/**
 * Fetch the current version of many relations, or the newest version of one that has no current version.
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param keyed (ReadonlyArray<readonly [string, Pick<ParsedRelationInput, "id" | "from_entity">]>): (relation id, input) pairs.
 * @param allIds (boolean): look up every id across all endpoints, since an explicit id can match a generated id.
 * @return (Map<string, EdgeRow>): each found relation's current edge row, else its newest edge row, by id.
 */
export async function currentRelations(
  runner: Runner,
  ns: string,
  keyed: ReadonlyArray<readonly [string, Pick<ParsedRelationInput, "id" | "from_entity">]>,
  allIds = false,
): Promise<Map<string, EdgeRow>> {
  const wanted = new Set(keyed.map(([rid]) => rid));
  const found = new Map<string, EdgeRow>();
  const ids = [...wanted];
  let versions: EdgeRow[] | null = null;
  if (runner.edgeVersions) {
    versions = [];
    for (const batch of batches(ids, RELATION_ID_BATCH)) {
      const rows = await runner.edgeVersions(ns, L_ENTITY, L_ENTITY, batch);
      if (rows === null) {
        versions = null;
        break;
      }
      for (const edge of rows) versions.push(edge);
    }
  }
  for (const currentOnly of [true, false]) {
    const pending = dedupList(keyed.filter(([rid]) => !found.has(rid)).map(([, rel]) => rel.from_entity));
    const filter = { from_label: L_ENTITY, to_label: L_ENTITY, current_only: currentOnly };
    const edges =
      versions === null
        ? await edgesAt(runner, ns, filter, "from_in", pending)
        : versions.filter((e) => Boolean(e.props.is_current) || !currentOnly);
    for (const edge of edges) {
      if (wanted.has(idOf(edge.props)) && isRelationType(edge.type)) keepNewest(found, edge);
    }
    for (const rid of found.keys()) wanted.delete(rid);
  }
  if (versions !== null) return found;
  const missing = dedupList(keyed.filter(([rid, rel]) => (allIds || rel.id) && !found.has(rid)).map(([rid]) => rid));
  for (const rid of missing) {
    const edge = newestEdge(await typedEdgeVersions(runner, ns, rid, isRelationType));
    if (edge !== null) found.set(rid, edge);
  }
  return found;
}

/**
 * Reject conflicting relation ids before the insert writes any facts or provenance.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): namespace.
 * @param relations (readonly ParsedRelationInput[]): the final canonical relations to write.
 * @return (Promise<void>): nothing; raises ValidationError if a relation id names different endpoints or types.
 */
export async function requireRelationIdentities(
  runner: Runner,
  ns: string,
  relations: readonly ParsedRelationInput[],
): Promise<void> {
  if (!relations.length) return;
  const keyed = relations.map((rel) => {
    const rtype = ids.normalizeRelType(rel.type);
    const rid = rel.id ?? ids.relationId(rel.from_entity, rtype, rel.to_entity);
    return [rid, rel, [rel.from_entity, rtype, rel.to_entity]] as const;
  });
  const stored = await currentRelations(
    runner,
    ns,
    keyed.map(([rid, rel]) => [rid, rel]),
    true,
  );
  const identities = new Map<string, readonly [string, string, string]>(
    [...stored].map(([rid, edge]) => [rid, [edge.from_id, edge.type, edge.to_id]]),
  );
  for (const [rid, , identity] of keyed) {
    const previous = identities.get(rid);
    if (previous === undefined) identities.set(rid, identity);
    else requireSameEnds(rid, previous, identity);
  }
}

export interface RelationCap {
  canonical: string;
  types: readonly string[];
  limits: ReadonlyArray<readonly [string, number]>;
}

/**
 * The time a relation, preference, or decision took effect: its event time, else its creation time.
 *
 * @param version (Relation | Preference | DecisionTrace): the version.
 * @return (Date): the effective time.
 */
export const effectiveTime = (version: Relation | Preference | DecisionTrace): Date =>
  version.event_time ?? version.created_at;

/**
 * Tell whether a write at an effective time brings a retired relation back as current.
 *
 * @param prev (Relation): the stored version.
 * @param effective (Date): the write's effective time.
 * @param retiredWithSource (ReadonlySet<string>): relation ids retired along with a self-retired source version.
 * @return (boolean): true when prev is retired and the write reasserts it.
 */
const reasserts = (prev: Relation, effective: Date, retiredWithSource?: ReadonlySet<string>): boolean =>
  !prev.is_current &&
  (prev.invalidated_at === null ||
    epochMicros(effective) >= epochMicros(prev.invalidated_at) ||
    retiredWithSource?.has(prev.id) === true);

/**
 * Tell whether a retirement was by a source version that stopped stating the relation, not by a rival.
 *
 * @param by (unknown): the retired version's invalidated_by.
 * @return (boolean): true when a source version retired it.
 */
const bySource = (by: unknown): boolean => typeof by === "string" && by.startsWith("sv:");

/**
 * List the stored relations that ended at the time their invalidator source version retired itself.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param stored (Map<string, EdgeRow>): the stored edge rows keyed by relation id.
 * @param resaved (readonly string[]): the ids retired along with one that is current again, which are listed too.
 * @return (Promise<Set<string>>): the relation ids retired along with a self-retired source version.
 */
async function retiredWithSource(
  runner: Runner,
  ns: string,
  stored: Map<string, EdgeRow>,
  resaved: readonly string[] = [],
): Promise<Set<string>> {
  const retired = [...stored.entries()].filter(
    ([, edge]) => !edge.props.is_current && bySource(edge.props.invalidated_by),
  );
  const ids = dedupList(retired.map(([, edge]) => edge.props.invalidated_by as string));
  if (ids.length === 0) return new Set(resaved);
  const rows = await nodesById(runner, ns, L_SOURCE_VERSION, ids);
  const marks = new Map<string, readonly [Date | null, Date | null]>();
  for (const [vid, row] of rows) {
    if (row.replaced_by !== vid) continue;
    const history = loadsStored<Array<Record<string, string | null>>>(row, "replacements_json", [], "array");
    const last = history.at(-1);
    const known = last?.by === vid ? fromIso(last.known_at) : null;
    marks.set(vid, [fromIso(row.replaced_at), known]);
  }
  const matched = new Set(resaved);
  for (const [rid, edge] of retired) {
    const mark = marks.get(edge.props.invalidated_by as string);
    if (mark === undefined || mark[0] === null) continue;
    const end = fromIso(edge.props.invalidated_at);
    if (end === null || epochMicros(end) !== epochMicros(mark[0])) continue;
    const known = fromIso(edge.props.invalidated_known_at);
    if (mark[1] !== null && (known === null || epochMicros(known) !== epochMicros(mark[1]))) continue;
    matched.add(rid);
  }
  return matched;
}

type Slot = readonly [string, string, string];
type Rank = readonly number[];

/**
 * Order a relation among others at one endpoint: by effective time, then write time when current or restoring.
 *
 * @param rel (Relation): the relation version.
 * @param restored (boolean): whether a retired version is being restored as current.
 * @param written (Date): stored write time used when the version is current or restoring.
 * @return (Rank): the sort key, newer last.
 */
const rankOf = (rel: Relation, restored: boolean, written: Date): Rank => [
  epochMicros(effectiveTime(rel)),
  rel.is_current || restored ? epochMicros(written) : Number.NEGATIVE_INFINITY,
];

/**
 * When a relation's latest unbroken stretch of validity began; a reassertion after a retirement starts a new one.
 *
 * @param versions (readonly (Relation | Preference)[]): versions of one relation or preference.
 * @return (Date): the start of the newest version's stretch.
 */
function runStart(versions: readonly (Relation | Preference)[]): Date {
  const ordered = [...versions].sort((a, b) => b.revision - a.revision);
  let start = effectiveTime(ordered[0]!);
  for (let i = 1; i < ordered.length; i++) {
    const older = ordered[i]!;
    const newer = ordered[i - 1]!;
    if (older.invalidated_at !== null && epochMicros(effectiveTime(newer)) >= epochMicros(older.invalidated_at)) break;
    if (epochMicros(effectiveTime(older)) < epochMicros(start)) start = effectiveTime(older);
  }
  return start;
}

/**
 * Find the explicit scheduled end of the latest retired stretch, before contradiction adjustments.
 *
 * @param versions (readonly Relation[]): all revisions of the relation.
 * @return (Relation | null): the explicitly ended revision, if still part of this stretch.
 */
function scheduledExplicitEnd(versions: readonly Relation[]): Relation | null {
  const ordered = [...versions].sort((a, b) => b.revision - a.revision);
  let explicit: Relation | null = null;
  for (let index = 0; index < ordered.length; index++) {
    const version = ordered[index]!;
    const end = version.invalidated_at;
    const known = version.invalidated_known_at;
    if (end === null) break;
    if (index) {
      const newer = epochMicros(effectiveTime(ordered[index - 1]!));
      if (newer >= epochMicros(end) && newer !== epochMicros(effectiveTime(version))) break;
    }
    if (version.invalidated_by === null && known !== null && epochMicros(end) > epochMicros(known)) {
      if (explicit !== null && epochMicros(explicit.invalidated_at!) !== epochMicros(end)) break;
      explicit = version;
    }
  }
  return explicit;
}

/**
 * Compare two (rank, id) pairs, older first.
 *
 * @param a (readonly [Rank, string]): the first pair.
 * @param b (readonly [Rank, string]): the second pair.
 * @return (number): negative, zero, or positive.
 */
function compareRanked(a: readonly [Rank, string], b: readonly [Rank, string]): number {
  for (let i = 0; i < Math.min(a[0].length, b[0].length); i++) {
    if (a[0][i] !== b[0][i]) return a[0][i]! < b[0][i]! ? -1 : 1;
  }
  return comparePy(a[1], b[1]);
}

/**
 * List the constrained endpoint groups a relation belongs to, with each group's max_count.
 *
 * @param caps (ReadonlyMap<string, RelationCap>): the max_count limits by normalized relation type and alias.
 * @param rtype (string): the normalized relation type.
 * @param fromEntity (string): the source entity id.
 * @param toEntity (string): the destination entity id.
 * @return (Array<[Slot, number]>): ((canonical type, side, endpoint), max_count) pairs.
 */
export function capSlots(
  caps: ReadonlyMap<string, RelationCap>,
  rtype: string,
  fromEntity: string,
  toEntity: string,
): Array<[Slot, number]> {
  const cap = caps.get(rtype);
  if (cap === undefined) return [];
  return cap.limits.map(([side, limit]) => [[cap.canonical, side, side === "from" ? fromEntity : toEntity], limit]);
}

/**
 * The entity ids to lock before a relation write: every source, and every endpoint a max_count constrains.
 *
 * @param caps (ReadonlyMap<string, RelationCap> | null | undefined): the schema's max_count limits, or null without a schema.
 * @param ends (ReadonlyArray<readonly [string, string, string]>): each relation's (normalized type, source id, destination id).
 * @return (string[]): the entity ids to lock, in id order.
 */
function relationLockIds(
  caps: ReadonlyMap<string, RelationCap> | null | undefined,
  ends: ReadonlyArray<readonly [string, string, string]>,
): string[] {
  const targets = new Set<string>();
  for (const [rtype, fromEntity, toEntity] of ends) {
    targets.add(fromEntity);
    if (caps) for (const [[, , endpoint]] of capSlots(caps, rtype, fromEntity, toEntity)) targets.add(endpoint);
  }
  return [...targets].sort();
}

export class Contradictions {
  private readonly groups = new Map<string, Map<string, Rank>>();
  private readonly past = new Map<string, Map<string, Rank>>();
  private readonly ended = new Map<string, [string, Date]>();
  private readonly where = new Map<string, Set<string>>();
  private readonly times = new Map<string, Date>();
  private readonly order = new Map<string, number>();
  private readonly dirty = new Map<string, number>();
  private readonly certified = new Set<string>();
  private readonly versions = new Map<string, Relation[]>();
  private readonly starts = new Map<string, Date>();

  /**
   * Track the current relations at every endpoint a schema max_count constrains.
   *
   * @param caps (ReadonlyMap<string, RelationCap>): the max_count limits by normalized relation type and alias.
   * @param mode (string): "warn" keeps both relations of a conflict, "supersede" retires the older ones, "strict" throws ValidationError.
   * @param current (Iterable<Relation>): the stored current relations at the constrained endpoints.
   * @param history (Iterable<Relation>): the newest versions retired by contradictions or explicit ends there.
   * @param versions (ReadonlyMap<string, readonly Relation[]>): every stored version of those relations by id.
   */
  constructor(
    private readonly caps: ReadonlyMap<string, RelationCap>,
    private readonly mode: string,
    current: Iterable<Relation>,
    history: Iterable<Relation> = [],
    versions: ReadonlyMap<string, readonly Relation[]> = new Map(),
  ) {
    for (const [rid, found] of versions) this.versions.set(rid, [...found]);
    for (const rel of history) {
      if (rel.certified_at !== null) this.certified.add(rel.id);
      this.times.set(rel.id, effectiveTime(rel));
      if (rel.invalidated_by !== null && rel.invalidated_at !== null) {
        this.ended.set(rel.id, [rel.invalidated_by, rel.invalidated_at]);
      }
      for (const [slot] of capSlots(this.caps, rel.type, rel.from_entity, rel.to_entity)) {
        const key = JSON.stringify(slot);
        this.past.set(
          key,
          (this.past.get(key) ?? new Map<string, Rank>()).set(rel.id, [...this.rank(rel), epochMicros(rel.created_at)]),
        );
      }
    }
    for (const rel of current) {
      if (rel.certified_at !== null) this.certified.add(rel.id);
      for (const [slot] of capSlots(this.caps, rel.type, rel.from_entity, rel.to_entity)) {
        this.seat(slot, rel.id, [...this.rank(rel), 0], effectiveTime(rel));
      }
    }
  }

  /**
   * Order a relation by effective time, then a current or restoring version by write time, and record when it began.
   *
   * A restored version ranks by its earliest stored write time, so a pointer revision added when its retirer is
   * deleted does not move it ahead of a relation written later. The rank uses the newest statement's
   * effective time even if it has a scheduled end; the stretch start is only for validity windows.
   *
   * @param version (Relation): the relation version.
   * @param restored (boolean): whether a retired version is being restored as current.
   * @return (Rank): the sort key, newer last.
   */
  rank(version: Relation, restored = false): Rank {
    const found = [...(this.versions.get(version.id) ?? []).filter((v) => v.revision < version.revision), version];
    this.versions.set(version.id, found);
    const explicit = scheduledExplicitEnd(found);
    const stretch = explicit === null ? found : found.filter((v) => v.revision <= explicit.revision);
    this.starts.set(version.id, runStart(stretch));
    const written = restored
      ? found.reduce(
          (min, v) => (epochMicros(v.created_at) < epochMicros(min) ? v.created_at : min),
          version.created_at,
        )
      : version.created_at;
    if (version.is_current) this.ended.delete(version.id);
    return rankOf(version, restored, written);
  }

  /**
   * Tell whether a max_count limits two edges together.
   *
   * @param one (EdgeRow): an edge row.
   * @param other (EdgeRow): another edge row.
   * @return (boolean): true when both sit at one constrained endpoint.
   */
  shareSlot(one: EdgeRow, other: EdgeRow): boolean {
    const slots = (e: EdgeRow) => capSlots(this.caps, e.type, e.from_id, e.to_id).map(([slot]) => JSON.stringify(slot));
    const held = new Set(slots(one));
    return slots(other).some((slot) => held.has(slot));
  }

  /**
   * Validity intervals of a relation by its recorded revisions and retirements.
   *
   * @param rid (string): the relation id.
   * @param retired (ReadonlyMap<string, [string, Date]> | undefined): pending retirements from the current settle run.
   * @return (Array<[Date, Date | null]>): list of [start, end] intervals where the relation was valid.
   */
  private factWindows(rid: string, retired?: ReadonlyMap<string, [string, Date]>): Array<[Date, Date | null]> {
    const versions = this.versions.get(rid);
    if (!versions || versions.length === 0) {
      const start = this.starts.get(rid);
      if (start === undefined) return [];
      const item = retired?.get(rid) ?? this.ended.get(rid);
      return [[start, item !== undefined ? item[1] : null]];
    }
    const item = retired?.get(rid) ?? this.ended.get(rid);
    let checkVersions = versions;
    if (item !== undefined) {
      const last = versions.at(-1)!;
      if (last.invalidated_at !== item[1] || last.invalidated_by !== item[0]) {
        checkVersions = [...versions.slice(0, -1), { ...last, invalidated_at: item[1], invalidated_by: item[0] }];
      }
    }
    const pointsMap = new Map<number, Date>();
    for (const v of checkVersions) {
      const eff = effectiveTime(v);
      pointsMap.set(epochMicros(eff), eff);
      if (v.invalidated_at != null) {
        pointsMap.set(epochMicros(v.invalidated_at), v.invalidated_at);
      }
    }
    const sortedPoints = [...pointsMap.entries()].sort(([a], [b]) => a - b).map(([, d]) => d);
    const windows: Array<[Date, Date | null]> = [];
    for (let i = 0; i < sortedPoints.length; i++) {
      const t = sortedPoints[i]!;
      if (versionAsOf(checkVersions, { valid: t, known: null }) !== null) {
        const end = i + 1 < sortedPoints.length ? sortedPoints[i + 1]! : null;
        if (windows.length > 0 && windows.at(-1)![1] !== null && epochMicros(windows.at(-1)![1]!) === epochMicros(t)) {
          windows.at(-1)![1] = end;
        } else {
          windows.push([t, end]);
        }
      }
    }
    return windows;
  }

  /**
   * When newer relations displaced an older one: the retiring relation and the earliest displacement time.
   *
   * @param newer (Array<[Rank, string]>): the newer relations' ranks and ids, oldest first.
   * @param limit (number): the endpoint's max_count.
   * @param old (string): the displaced relation's id.
   * @param windows (ReadonlyMap<string, Array<[Date, Date | null]>>): validity windows for relations at the endpoint.
   * @return ([string, Date]): the displacing relation id and the displacement time.
   */
  private displacedAt(
    newer: Array<[Rank, string]>,
    limit: number,
    old: string,
    windows: ReadonlyMap<string, Array<[Date, Date | null]>>,
  ): [string, Date] {
    const by = newer[limit - 1]![1];
    const effective = this.times.get(by)!;
    return this.overlapBefore(newer, limit, old, windows, effective) ?? [by, effective];
  }

  /**
   * Find the first time enough newer relations held the slot before an exclusive end.
   *
   * @param newer (Array<[Rank, string]>): the newer relations' ranks and ids, oldest first.
   * @param limit (number): the endpoint's max_count.
   * @param old (string): the relation that may be displaced.
   * @param windows (ReadonlyMap<string, Array<[Date, Date | null]>>): validity windows at the endpoint.
   * @param effective (Date): the exclusive end of the search.
   * @return ([string, Date] | null): the displacing relation and time, or null without an overlap.
   */
  private overlapBefore(
    newer: Array<[Rank, string]>,
    limit: number,
    old: string,
    windows: ReadonlyMap<string, Array<[Date, Date | null]>>,
    effective: Date,
  ): [string, Date] | null {
    const since = this.starts.get(old);
    if (since === undefined || epochMicros(since) >= epochMicros(effective)) return null;

    const sinceUs = epochMicros(since);
    const effectiveUs = epochMicros(effective);

    const activeIds = new Set<string>();
    for (const [, rid] of newer) {
      const rWindows = windows.get(rid) ?? [];
      for (const [s, e] of rWindows) {
        if (epochMicros(s) <= sinceUs && (e === null || sinceUs < epochMicros(e))) {
          activeIds.add(rid);
          break;
        }
      }
    }

    if (activeIds.size >= limit) {
      const valid = newer.map(([, rid]) => rid).filter((rid) => activeIds.has(rid));
      return [valid[limit - 1]!, since];
    }

    const events = new Map<number, { time: Date; changes: Array<[number, string]> }>();
    for (const [, rid] of newer) {
      const rWindows = windows.get(rid) ?? [];
      for (const [s, e] of rWindows) {
        const sUs = epochMicros(s);
        if (sinceUs < sUs && sUs < effectiveUs) {
          let entry = events.get(sUs);
          if (!entry) {
            entry = { time: s, changes: [] };
            events.set(sUs, entry);
          }
          entry.changes.push([1, rid]);
        }
        if (e !== null) {
          const eUs = epochMicros(e);
          if (sinceUs < eUs && eUs < effectiveUs) {
            let entry = events.get(eUs);
            if (!entry) {
              entry = { time: e, changes: [] };
              events.set(eUs, entry);
            }
            entry.changes.push([-1, rid]);
          }
        }
      }
    }

    const sortedEvents = [...events.entries()].sort(([a], [b]) => a - b);
    for (const [, { time, changes }] of sortedEvents) {
      changes.sort(([kindA], [kindB]) => kindA - kindB);
      for (const [kind, rid] of changes) {
        if (kind === 1) {
          activeIds.add(rid);
        } else {
          activeIds.delete(rid);
        }
      }
      if (activeIds.size >= limit) {
        const valid = newer.map(([, rid]) => rid).filter((rid) => activeIds.has(rid));
        return [valid[limit - 1]!, time];
      }
    }

    return null;
  }

  /**
   * The earliest displacement of a retired relation across the endpoints its retiring relation shares with it.
   *
   * @param rid (string): the retired relation id.
   * @param by (string): the relation that retired it.
   * @param found ([string, Date]): the displacing relation id and time at the endpoint being settled.
   * @param key (string): the endpoint being settled, as JSON.
   * @param retired (ReadonlyMap<string, [string, Date]>): pending retirements from the current settle run.
   * @return ([string, Date]): the displacing relation id and the earliest displacement time.
   */
  private sharedDisplacement(
    rid: string,
    by: string,
    found: [string, Date],
    key: string,
    retired: ReadonlyMap<string, [string, Date]>,
  ): [string, Date] {
    const version = this.versions.get(rid)!.at(-1)!;
    for (const [slot, limit] of capSlots(this.caps, version.type, version.from_entity, version.to_entity)) {
      const other = JSON.stringify(slot);
      const facts = new Map([...(this.past.get(other) ?? []), ...(this.groups.get(other) ?? [])]);
      if (other === key || !facts.has(by)) continue;
      const newer = this.newer(facts, rid);
      if (newer.length < limit) continue;
      const windows = new Map([...facts.keys()].map((fact) => [fact, this.factWindows(fact, retired)]));
      const displaced = this.displacedAt(newer, limit, rid, windows);
      if (epochMicros(displaced[1]) < epochMicros(found[1])) found = displaced;
    }
    return found;
  }

  /**
   * Keep an earlier displacement even when the rival was itself withdrawn, and find which withdrawals freed a slot: one
   * that ended a candidate or its rival, or that kept a stated candidate below max_count newer ones.
   *
   * @param ids (readonly string[]): the candidates no longer stated after a deletion.
   * @param stated (readonly string[]): the candidates still stated.
   * @param ended (Map<string, [string, Date]>): their pending ends, shortened in place.
   * @return (string[]): the relations whose withdrawal freed a slot.
   */
  checkWithdrawals(ids: readonly string[], stated: readonly string[], ended: Map<string, [string, Date]>): string[] {
    const withdrawn = new Set(ids);
    const rivals = new Map<string, Map<string, Rank>>();
    for (const versions of this.versions.values()) {
      const rel = versions.reduce((a, b) => (a.revision > b.revision ? a : b));
      if (!bySource(rel.invalidated_by)) continue;
      withdrawn.add(rel.id);
      for (const [slot] of capSlots(this.caps, rel.type, rel.from_entity, rel.to_entity)) {
        const key = JSON.stringify(slot);
        rivals.set(key, (rivals.get(key) ?? new Map<string, Rank>()).set(rel.id, [...this.rank(rel, true), 0]));
      }
    }
    const slots = new Map<string, Array<[string, number]>>();
    const ranks = new Map<string, Rank>();
    const facts = new Map<string, Map<string, Rank>>();
    for (const rid of [...ids, ...stated]) {
      if (!ended.has(rid)) continue;
      const rel = this.versions.get(rid)!.at(-1)!;
      const found = capSlots(this.caps, rel.type, rel.from_entity, rel.to_entity);
      slots.set(
        rid,
        found.map(([slot, limit]) => [JSON.stringify(slot), limit]),
      );
      ranks.set(rid, this.rank(rel, true));
      for (const [key] of slots.get(rid)!) {
        const at = [this.past, this.groups, rivals].flatMap((held) => [...(held.get(key) ?? [])]);
        if (!facts.has(key)) facts.set(key, new Map(at));
      }
    }
    const freed = new Set<string>();
    const windows = new Map<string, Array<[Date, Date | null]>>();
    const gone = ids.filter((rid) => ended.has(rid));
    for (const rid of gone.sort((a, b) => compareRanked([ranks.get(b)!, b], [ranks.get(a)!, a]))) {
      for (const [key, limit] of slots.get(rid)!) {
        if (!rivals.has(key)) continue;
        const newer = this.newer(facts.get(key)!, rid);
        for (const [, o] of newer) if (!windows.has(o)) windows.set(o, this.factWindows(o, ended));
        const displaced = this.overlapBefore(newer, limit, rid, windows, ended.get(rid)![1]);
        if (displaced) ended.set(rid, displaced);
      }
      const [by] = ended.get(rid)!;
      if (bySource(by)) freed.add(rid);
      else if (!ended.has(by) && withdrawn.has(by)) freed.add(by);
    }
    for (const rid of stated) {
      const above = (slots.get(rid) ?? []).map(([key]) => this.newer(facts.get(key)!, rid).map(([, o]) => o));
      const held = (slots.get(rid) ?? []).some(([key, limit], i) => {
        const group = this.groups.get(key);
        return above[i]!.filter((o) => !withdrawn.has(o) && (slots.has(o) || group?.has(o))).length >= limit;
      });
      if (held) continue;
      for (const o of above.flat()) {
        if (withdrawn.has(o) && (!ended.has(o) || bySource(ended.get(o)![0]))) freed.add(o);
      }
    }
    return [...freed];
  }

  private seat(slot: Slot, rid: string, rank: Rank, effective: Date): void {
    const key = JSON.stringify(slot);
    const group = this.groups.get(key) ?? new Map<string, Rank>();
    this.groups.set(key, group.set(rid, rank));
    this.past.get(key)?.delete(rid);
    this.times.set(rid, effective);
    const keys = this.where.get(rid) ?? new Set<string>();
    this.where.set(rid, keys.add(key));
  }

  private newer(facts: ReadonlyMap<string, Rank>, rid: string): Array<[Rank, string]> {
    const mine: [Rank, string] = [facts.get(rid)!, rid];
    return [...facts]
      .map(([o, r]) => [r, o] as [Rank, string])
      .filter((pair) => compareRanked(pair, mine) > 0)
      .sort(compareRanked);
  }

  private drop(rid: string): void {
    for (const key of this.where.get(rid) ?? []) {
      const group = this.groups.get(key)!;
      this.past.set(key, (this.past.get(key) ?? new Map<string, Rank>()).set(rid, group.get(rid)!));
      group.delete(rid);
    }
    this.where.delete(rid);
  }

  /**
   * Record a relation becoming current at every constrained endpoint.
   *
   * @param rid (string): the relation id.
   * @param rtype (string): the normalized relation type.
   * @param fromEntity (string): the source entity id.
   * @param toEntity (string): the destination entity id.
   * @param rank (Rank): the relation's rank, from rank.
   * @param effective (Date): the relation's effective time.
   * @param certified (boolean): whether the version becoming current is certified, which spares it in settle.
   * @param recheck (boolean): check limits even when the relation is already current.
   * @param restored (boolean): whether a retired version is being restored, which keeps its stored write time.
   * @return (InsertWarning[]): the warn-mode contradiction warnings.
   */
  admit(
    rid: string,
    rtype: string,
    fromEntity: string,
    toEntity: string,
    rank: Rank,
    effective: Date,
    certified = false,
    recheck = false,
    restored = false,
  ): InsertWarning[] {
    if (certified) this.certified.add(rid);
    else this.certified.delete(rid);
    const warnings: InsertWarning[] = [];
    const slots = capSlots(this.caps, rtype, fromEntity, toEntity);
    for (const [slot, limit] of slots) {
      const key = JSON.stringify(slot);
      const group = this.groups.get(key) ?? new Map<string, Rank>();
      if (this.mode === "supersede") {
        this.dirty.set(key, limit);
        continue;
      }
      if ((group.has(rid) && !recheck) || group.size + (group.has(rid) ? 0 : 1) <= limit) continue;
      const [canonical, side, endpoint] = slot;
      const others = [...group.keys()].filter((other) => other !== rid).join(", ");
      const message =
        `relation ${rid} contradicts current ${canonical} relation(s) ${others} ` +
        `at ${side} entity ${endpoint} (max_count ${limit})`;
      if (this.mode === "strict") {
        const value = group.size + (group.has(rid) ? 0 : 1);
        throw new ValidationError(
          `relation ${rid} would exceed max_count ${limit} for ${canonical} at ${side} entity ${endpoint} ` +
            `(current: ${others}); schema_mode 'strict' rejects it; use contradiction='supersede' to ` +
            "retire the older relation instead",
          {
            code: "schema_violation",
            violations: [{ code: "contradiction", message, item: rid, property: null, value }],
          },
        );
      }
      warnings.push(insertWarning("contradiction", message));
    }
    if (!this.order.has(rid)) this.order.set(rid, this.order.size + 1);
    for (const [slot] of slots) this.seat(slot, rid, [...rank, restored ? 0 : this.order.get(rid)!], effective);
    return warnings;
  }

  /**
   * Retire the oldest current relations beyond max_count at every endpoint a supersede-mode write touched.
   *
   * The current relations at an endpoint, the ones just written included, rank as rank orders them, then by their
   * place in this write, then by relation id, and all but the newest max_count are retired, except a certified
   * relation, which stays current with a "certified_kept" warning. A retired relation is invalidated by the fact that
   * displaced it in time order, the max_count-th newer fact at the endpoint with retired history counted, at the time
   * it displaced it (see displacedAt). Each retired relation gets one warning: "contradiction_out_of_order" when it was
   * written by this write after that fact was current, else "relation_superseded".
   *
   * @return ([Map<string, [string, Date]>, InsertWarning[]]): each retired relation id with the id that invalidated it and when, and the warnings.
   */
  settle(): [Map<string, [string, Date]>, InsertWarning[]] {
    const retired = new Map<string, [string, Date]>();
    const why = new Map<string, [string, number, string, boolean]>();
    const slots: Array<InsertWarning | string> = [];
    for (const [key, limit] of this.dirty) {
      const group = this.groups.get(key) ?? new Map<string, Rank>();
      const facts = new Map([...(this.past.get(key) ?? []), ...group]);
      const ranked = [...group.keys()].sort((a, b) => compareRanked([group.get(b)!, b], [group.get(a)!, a]));
      const [canonical, side, endpoint] = JSON.parse(key) as [string, string, string];
      const windows = new Map<string, Array<[Date, Date | null]>>();
      for (const rid of facts.keys()) {
        windows.set(rid, this.factWindows(rid, retired));
      }
      for (const old of ranked) {
        const newer = this.newer(facts, old);
        if (newer.length < limit) continue;
        if (this.certified.has(old)) {
          slots.push(
            insertWarning(
              "certified_kept",
              `relation ${old} is certified, so it stays current beside newer ${canonical} relations at ${side} ` +
                `entity ${endpoint} (max_count ${limit})`,
            ),
          );
          continue;
        }
        const [by, at] = this.displacedAt(newer, limit, old, windows);
        if (!retired.has(old)) slots.push(old);
        if (!retired.has(old) || epochMicros(at) < epochMicros(retired.get(old)![1])) {
          retired.set(old, [by, at]);
          windows.set(old, this.factWindows(old, retired));
          const keeper = ranked.length >= limit ? ranked[limit - 1]! : by;
          why.set(old, [key, limit, keeper, facts.get(keeper)![0] === facts.get(old)![0]]);
        }
      }
      for (const rid of this.past.get(key)?.keys() ?? []) {
        const newer = this.newer(facts, rid);
        if (newer.length < limit) continue;
        const ended = retired.get(rid) ?? this.ended.get(rid);
        let displaced: [string, Date] | null;
        if (ended === undefined) {
          const last = this.versions.get(rid)?.at(-1);
          if (last === undefined) continue;
          const { invalidated_at: until, invalidated_known_at: known } = last;
          if (until === null || known === null || epochMicros(until) <= epochMicros(known)) continue;
          displaced = this.overlapBefore(newer, limit, rid, windows, until);
          if (displaced === null) continue;
          if (this.certified.has(rid)) {
            slots.push(
              insertWarning(
                "certified_kept",
                `relation ${rid} is certified, so it stays current beside newer ${canonical} relations at ${side} ` +
                  `entity ${endpoint} (max_count ${limit})`,
              ),
            );
            continue;
          }
          if (!retired.has(rid)) slots.push(rid);
          const keeper = displaced[0];
          why.set(rid, [key, limit, keeper, facts.get(keeper)![0] === facts.get(rid)![0]]);
        } else {
          displaced = this.sharedDisplacement(
            rid,
            ended[0],
            this.displacedAt(newer, limit, rid, windows),
            key,
            retired,
          );
          const [by, at] = displaced;
          if (by === ended[0] && epochMicros(at) === epochMicros(ended[1])) continue;
          if (!facts.has(ended[0]) && epochMicros(at) >= epochMicros(ended[1])) continue;
        }
        retired.set(rid, displaced);
        this.ended.set(rid, displaced);
        windows.set(rid, this.factWindows(rid, retired));
      }
    }
    const warnings: InsertWarning[] = [];
    for (const slot of slots) {
      if (typeof slot !== "string") {
        warnings.push(slot);
        continue;
      }
      const [by] = retired.get(slot)!;
      const [key, limit, keeper, tie] = why.get(slot)!;
      const [canonical, side, endpoint] = JSON.parse(key) as [string, string, string];
      this.drop(slot);
      if ((this.order.get(by) ?? 0) < (this.order.get(slot) ?? 0)) {
        warnings.push(
          insertWarning(
            "contradiction_out_of_order",
            `relation ${slot} ${tie ? "has the same effective time as, and was written before," : "is older than"} ` +
              `current ${canonical} relation ${keeper} at ${side} entity ${endpoint}, so ${keeper} stays current`,
          ),
        );
      } else {
        warnings.push(
          insertWarning(
            "relation_superseded",
            `relation ${slot} was superseded by ${by}, a newer ${canonical} relation at ${side} entity ${endpoint} ` +
              `(max_count ${limit})`,
          ),
        );
      }
    }
    this.dirty.clear();
    return [retired, warnings];
  }
}

/**
 * Read the relations at every endpoint a max_count constrains, one query per endpoint and stored type.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param caps (ReadonlyMap<string, RelationCap>): the max_count limits by normalized relation type and alias.
 * @param ends (Iterable<readonly [string, string, string]>): (normalized type, source id, destination id) of each write.
 * @param every (Map<string, EdgeRow[]>): receives every version read, by relation id.
 * @param twins (boolean): also read, and lock, the other endpoint of a relation retired by one with the same endpoints.
 * @return ([Map<string, EdgeRow>, Map<string, EdgeRow>]): each current relation's edge row by id, in read order, and the newest version of each relation a contradiction retired there by id.
 */
async function constrainedCurrent(
  runner: Runner,
  ns: string,
  caps: ReadonlyMap<string, RelationCap>,
  ends: Iterable<readonly [string, string, string]>,
  every: Map<string, EdgeRow[]>,
  twins: boolean,
): Promise<[Map<string, EdgeRow>, Map<string, EdgeRow>]> {
  const writes = [...ends];
  const seen = new Set<string>();
  const found = await endpointEdges(runner, ns, caps, writes, every, seen);
  if (twins) {
    const shared: Array<[string, string, string]> = [];
    for (const e of found.values()) {
      const twin = typeof e.props.invalidated_by === "string" ? found.get(e.props.invalidated_by) : undefined;
      if (
        !e.props.is_current &&
        twin?.from_id === e.from_id &&
        twin.to_id === e.to_id &&
        capSlots(caps, e.type, e.from_id, e.to_id).length > 1
      ) {
        shared.push([e.type, e.from_id, e.to_id]);
      }
    }
    const locked = new Set(relationLockIds(caps, writes));
    for (const eid of relationLockIds(caps, shared)) {
      if (!locked.has(eid)) await runner.lockNode(ns, L_ENTITY, eid);
    }
    for (const [rid, edge] of await endpointEdges(runner, ns, caps, shared, every, seen)) {
      if (!found.has(rid)) found.set(rid, edge);
    }
  }
  const rows = [...found.values()];
  return [
    new Map(rows.filter((e) => e.props.is_current).map((e) => [idOf(e.props), e])),
    new Map(
      rows
        .filter((e) => !e.props.is_current && e.props.invalidated_at && !bySource(e.props.invalidated_by))
        .map((e) => [idOf(e.props), e]),
    ),
  ];
}

/**
 * Read the newest version of every relation at the constrained endpoints of some relations.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param caps (ReadonlyMap<string, RelationCap>): the schema's max_count limits by relation type.
 * @param ends (Iterable<readonly [string, string, string]>): (normalized type, source id, destination id) of each relation.
 * @param every (Map<string, EdgeRow[]> | undefined): receives every version read, by relation id, when given.
 * @param seen (Set<string>): the reads already made, as JSON [side, endpoint, stored type], which are skipped and added to.
 * @return (Map<string, EdgeRow>): each relation's newest edge row by id, in read order.
 */
async function endpointEdges(
  runner: Runner,
  ns: string,
  caps: ReadonlyMap<string, RelationCap>,
  ends: Iterable<readonly [string, string, string]>,
  every?: Map<string, EdgeRow[]>,
  seen = new Set<string>(),
): Promise<Map<string, EdgeRow>> {
  const found = new Map<string, EdgeRow>();
  for (const [rtype, fromEntity, toEntity] of ends) {
    const cap = caps.get(rtype);
    for (const [side] of cap?.limits ?? []) {
      const endpoint = side === "from" ? fromEntity : toEntity;
      for (const stored of cap!.types) {
        const key = JSON.stringify([side, endpoint, stored]);
        if (seen.has(key)) continue;
        seen.add(key);
        const anchor = side === "from" ? { from_id: endpoint } : { to_id: endpoint };
        const filter = { from_label: L_ENTITY, to_label: L_ENTITY, type: stored, ...anchor };
        for (const edge of await allEdges(runner, ns, filter)) {
          keepNewest(found, edge);
          if (every !== undefined) {
            const id = idOf(edge.props);
            const versions = every.get(id);
            if (versions === undefined) every.set(id, [edge]);
            else versions.push(edge);
          }
        }
      }
    }
  }
  return found;
}

/**
 * Reject relations that would exceed a schema max_count, against the stored graph or each other, before writing.
 *
 * Strict schema mode runs this unless the contradiction mode is supersede, which resolves the conflict instead.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param caps (ReadonlyMap<string, RelationCap> | null): the max_count limits, or null without a schema.
 * @param relations (readonly ParsedRelationInput[]): the relations about to be written.
 * @param defaultEventTime (Date | null): fallback event time.
 * @param createdAt (Date): timestamp of the planned write.
 * @param saidAt (Date | null): when the text was saved, for facts written only now (see standsLate).
 */
export async function requireMaxCount(
  runner: Runner,
  ns: string,
  caps: ReadonlyMap<string, RelationCap> | null,
  relations: readonly ParsedRelationInput[],
  defaultEventTime: Date | null,
  createdAt: Date,
  saidAt: Date | null = null,
): Promise<void> {
  const keyed = relations.map((rel) => {
    const rtype = ids.normalizeRelType(rel.type);
    return { rid: rel.id || ids.relationId(rel.from_entity, rtype, rel.to_entity), rtype, rel };
  });
  const [tracker] = await contradictionCheck(
    runner,
    ns,
    { contradiction: "strict", caps },
    keyed.map(({ rtype, rel }) => [rtype, rel.from_entity, rel.to_entity] as const),
  );
  if (tracker === null) return;
  const stored = await currentRelations(
    runner,
    ns,
    keyed.map(({ rid, rel }) => [rid, rel] as const),
  );
  const retiredWithSourceIds = await retiredWithSource(runner, ns, stored);
  const admitted = new Set<string>();
  for (const { rid, rtype, rel } of keyed) {
    const effective = rel.event_time ?? defaultEventTime ?? createdAt;
    const edge = stored.get(rid);
    if (edge !== undefined && !admitted.has(rid)) {
      const prev = relationOf(edge);
      const stands = await standsLate(runner, ns, edge.props, saidAt, rel.event_time ?? defaultEventTime);
      if (!prev.is_current && !(stands ?? reasserts(prev, effective, retiredWithSourceIds))) continue;
    }
    const rank: Rank = [epochMicros(effective)];
    tracker.admit(rid, rtype, rel.from_entity, rel.to_entity, rank, effective);
    admitted.add(rid);
  }
}

/**
 * Mark a relation or preference version as no longer current.
 *
 * @param edge (EdgeRow): the edge row, current or already retired.
 * @param by (string | null): the relation, preference, or source version that superseded it, or null for an explicit end.
 * @param at (Date): when the version ceased to be valid.
 * @param known (Date): when the retirement is written, for reads with known_at.
 * @param inPlace (boolean): rewrite an already retired version under its own revision instead of adding one.
 * @param judged (boolean): mark the retirement as made by the LLM contradiction judge.
 * @return (EdgeRow): the edge row with its version retired.
 */
function retiredEdge(
  edge: EdgeRow,
  by: string | null,
  at: Date,
  known: Date,
  inPlace = false,
  judged = false,
): EdgeRow {
  const { invalidated_reason: _, ...kept } = edge.props;
  const props: Record<string, unknown> = {
    ...kept,
    is_current: false,
    invalidated_at: toIso(at),
    invalidated_by: by,
    invalidated_known_at: toIso(known),
    ...(judged ? { invalidated_reason: "judge" } : {}),
  };
  if (!edge.props.is_current && !inPlace) {
    props.revision = (edge.props.revision as number) + 1;
    props.created_at = toIso(known);
    props.event_time = edge.props.event_time || edge.props.created_at;
  }
  return { ...edge, props };
}

export interface ContradictionOptions {
  dry_run?: boolean;
  contradiction?: string;
  caps?: ReadonlyMap<string, RelationCap> | null;
  warnings?: InsertWarning[];
  /** For each relation input, each evidence record's statements (see planEvidence); omitted for all direct. */
  via?: ReadonlyArray<ReadonlyArray<readonly string[]>>;
  /** For each input, each evidence record's stated values (see statedValues); omitted records each input's own properties. */
  values?: ReadonlyArray<readonly StatedValues[]>;
  /** The ids the source states again after its current text dropped them (see returnedTargets); one a rival retired comes back even when nothing about it changed, starting at the write when its stored start is before that retirement. */
  returned?: ReadonlySet<string>;
  /** The ids the source already supports, which count as returned only to finish a stopped write. */
  unfinished?: ReadonlySet<string>;
  /** The ids retired along with a source version that is current again, which come back as they do when its text is saved again. */
  resaved?: readonly string[];
  /** Each stored relation the caller is about to delete to the input id it moves to, or undefined when nothing replaces it. One counts toward max_count only when it joins a relation that was already current, so the endpoint keeps the place it held. */
  replaces?: ReadonlyMap<string, string | undefined>;
  /** The evidence moves from other relations (see planEvidence). */
  moving?: boolean;
  /** Write the evidence before the relations, for a caller that recounts what a stopped write left. */
  evidence_first?: boolean;
  /** When the text was saved, for facts written only now (see standsLate). */
  said_at?: Date | null;
}

/**
 * Prepare the contradiction check for a write, reading the current relations it can conflict with.
 *
 * Under supersede it also reads, and locks, the other endpoint of each relation that a relation with the same
 * endpoints retired, since that endpoint can have displaced it earlier.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param options (ContradictionOptions): the mode and the max_count limits.
 * @param ends (Iterable<readonly [string, string, string]>): (normalized type, source id, destination id) of each write.
 * @param drop (ReadonlySet<string>): the ids of relations that no longer count, current or retired.
 * @return ([Contradictions | null, Map<string, EdgeRow>]): the tracker, or null when off, and the rows read.
 */
async function contradictionCheck(
  runner: Runner,
  ns: string,
  options: ContradictionOptions,
  ends: Iterable<readonly [string, string, string]>,
  drop: ReadonlySet<string> = new Set(),
): Promise<[Contradictions | null, Map<string, EdgeRow>]> {
  const { contradiction = "off", caps } = options;
  if (contradiction === "off" || !caps?.size) return [null, new Map()];
  const every = new Map<string, EdgeRow[]>();
  const [existing, history] = await constrainedCurrent(runner, ns, caps, ends, every, contradiction === "supersede");
  const counted = (rows: Map<string, EdgeRow>) =>
    [...rows].filter(([rid]) => !drop.has(rid)).map(([, edge]) => relationOf(edge));
  const tracker = new Contradictions(
    caps,
    contradiction,
    counted(existing),
    counted(history),
    new Map([...every].map(([rid, edges]) => [rid, edges.map(relationOf)])),
  );
  return [tracker, new Map([...history, ...existing])];
}

/**
 * Find the older current relations each written relation may make untrue, for a judge to rule on.
 *
 * A rival shares the written relation's source entity and either its type with another destination, or its
 * destination with another type. It took effect no later than the written relation and is not part of the same
 * write. A written relation whose type carries a max_count has none, since the cardinality rule already settled it.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param written (readonly Relation[]): the relations a write just stored.
 * @param caps (ReadonlyMap<string, RelationCap> | null): the schema's max_count limits by relation type.
 * @param limit (number): the most rivals to list per relation, lowest id first.
 * @param saidAt (Date | null): when the text was saved, for facts written only now, which have no rival that was stated since.
 * @return (Map<string, EdgeRow[]>): each written relation id with a rival, mapped to the rivals' edge rows.
 */
export async function rivalRelations(
  runner: Runner,
  ns: string,
  written: readonly Relation[],
  caps: ReadonlyMap<string, RelationCap> | null,
  limit: number,
  saidAt: Date | null = null,
): Promise<Map<string, EdgeRow[]>> {
  const fresh = written.filter((r) => r.is_current && !caps?.has(r.type));
  const batch = new Set(written.map((r) => r.id));
  const current = new Map<string, EdgeRow[]>();
  for (const source of dedupList(fresh.map((r) => r.from_entity))) {
    const found = new Map<string, EdgeRow>();
    const filter = { from_label: L_ENTITY, to_label: L_ENTITY, from_id: source };
    for (const edge of await allEdges(runner, ns, filter)) keepNewest(found, edge);
    const rows = [...found].sort((a, b) => comparePy(a[0], b[0])).map(([, e]) => e);
    current.set(
      source,
      rows.filter((e) => e.props.is_current),
    );
  }
  const out = new Map<string, EdgeRow[]>();
  for (const rel of fresh) {
    const start = epochMicros(rel.event_time ?? saidAt ?? rel.created_at);
    let rivals = current
      .get(rel.from_entity)!
      .filter(
        (e) =>
          !batch.has(idOf(e.props)) &&
          (e.type === rel.type) !== (e.to_id === rel.to_entity) &&
          epochMicros(effectiveTime(relationOf(e))) <= start,
      );
    if (saidAt !== null) {
      const undated = rivals.map((e) => ({ ...relationOf(e), event_time: null }));
      const since = await Promise.all(undated.map((rival) => saidBefore(runner, ns, [rival], saidAt)));
      rivals = rivals.filter((_, i) => !since[i]);
    }
    if (rivals.length) out.set(rel.id, rivals.slice(0, limit));
  }
  return out;
}

/**
 * Retire current relations, each once, by the first retirement named for it.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param retirements (Iterable<readonly [EdgeRow, string | null, Date]>): each current edge row with what retired it
 * (a relation or source version id, or null for an end) and when.
 * @param known (Date): the timestamp of the write that retires them.
 * @param judged (boolean): mark the retirements as made by the LLM contradiction judge.
 * @return (Relation[]): the retired versions.
 */
export async function retireRelations(
  runner: Runner,
  ns: string,
  retirements: Iterable<readonly [EdgeRow, string | null, Date]>,
  known: Date,
  judged = false,
): Promise<Relation[]> {
  const gone = new Map<string, EdgeRow>();
  for (const [edge, by, at] of retirements) {
    if (!gone.has(idOf(edge.props))) gone.set(idOf(edge.props), retiredEdge(edge, by, at, known, false, judged));
  }
  const rows: EdgeWrite[] = [...gone.values()].map((e) => [e.type, e.from_id, e.to_id, e.props]);
  precheckEdges(runner, ns, L_ENTITY, L_ENTITY, rows);
  if (rows.length) {
    await schedule(
      runner,
      ns,
      rows.map(([, , , props]) => props),
    );
    await runner.createEdges(ns, L_ENTITY, L_ENTITY, rows);
  }
  return [...gone.values()].map(relationOf);
}

/**
 * End a displaced relation at its last withdrawal unless a surviving rival displaced it earlier.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param erasing (string): the source being erased, or empty for a plain deletion.
 * @param ids (string[]): relations displaced at the deleted endpoint.
 * @param tracker (Contradictions): the settled endpoint and its history.
 * @param ended (Map<string, [string, Date]>): the displacements to correct with source retirements.
 * @return (string[]): the relations whose withdrawal freed a slot.
 */
async function applyWithdrawals(
  runner: Runner,
  ns: string,
  erasing: string,
  ids: string[],
  tracker: Contradictions,
  ended: Map<string, [string, Date]>,
): Promise<string[]> {
  const stated = await statedElsewhere(runner, ns, erasing, ids);
  const withdrawn = ids.filter((id) => !stated.has(id));
  if (!withdrawn.length) return [];
  const found = await nodesWhere(runner, ns, L_EVIDENCE, "target_id", withdrawn);
  const byHand = found.filter(isHand);
  const rows = found.filter((row) => !isHand(row) && row.source_id !== erasing);
  const versions = await evidenceVersions(runner, ns, rows);
  const latest = new Map<string, [Date, Date, string]>();
  for (const row of rows) {
    const rid = row.target_id as string;
    const version = versions.get(row.source_version as string)!;
    const history = loadsStored<Array<Record<string, string | null>>>(version, "replacements_json", [], "array");
    const when = fromIso(version.replaced_at)!;
    const known = fromIso(history.at(-1)?.known_at) ?? when;
    const by = version.replaced_by as string;
    const prev = latest.get(rid);
    const order = prev
      ? epochMicros(known) - epochMicros(prev[0]) || epochMicros(when) - epochMicros(prev[1]) || comparePy(by, prev[2])
      : 1;
    if (order > 0) latest.set(rid, [known, when, by]);
  }
  for (const [rid, [, when, by]] of latest) {
    if (byHand.some((row) => row.target_id === rid && handStands(row, when))) continue;
    const rival = ended.get(rid);
    if (!rival || epochMicros(when) < epochMicros(rival[1])) ended.set(rid, [by, when]);
  }
  const kept = ids.filter((id) => stated.has(id));
  return tracker.checkWithdrawals(withdrawn, kept, ended);
}

/**
 * Settle again each max_count endpoint a deleted or moved relation sat at, as supersede would settle it now.
 *
 * A relation that comes back is a new revision, with a bounded interval when a future rival still displaces it. With inPlace the retired version becomes current again under its own revision, and one another relation still retires keeps its revision with the new pointer. A relation only turns away no longer displaces the others, unless keep names it. With kept, the moved relations stay as retired versions, so one that comes back starts no earlier than the latest end of a moved relation at its slot, or of the moved relation its invalidated_by names.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param given (Iterable<EdgeRow>): the edge rows of the deleted relations, read before they were deleted, or of the new versions of the moved ones.
 * @param caps (ReadonlyMap<string, RelationCap> | null | undefined): the schema's max_count limits, or null without a schema.
 * @param at (Date): the write's timestamp, the created_at of each restored revision.
 * @param inPlace (boolean): undo a retirement inside the version list instead of adding a revision, as unmerge does.
 * @param only (((ids: string[]) => Promise<ReadonlySet<string>>) | null): given the ids that would come back, reads those that may, or null for any.
 * @param keep (ReadonlySet<string>): the ids only turns away that a source still states.
 * @param kept (boolean): the moved relations were retired, not deleted.
 * @param back (readonly EdgeRow[]): the newest edge rows of other retired relations to bring back as well.
 * @param deleting (string | null): on deletion, the erased source id or empty string. Null for moves and retirements.
 * @param overrides (ReadonlyMap<string, Props> | undefined): pending source version rows keyed by id.
 * @return (number): how many relations came back.
 */
export async function resettleEndpoints(
  runner: Runner,
  ns: string,
  given: Iterable<EdgeRow>,
  caps: ReadonlyMap<string, RelationCap> | null | undefined,
  at: Date,
  inPlace = false,
  only: ((ids: string[]) => Promise<ReadonlySet<string>>) | null = null,
  keep: ReadonlySet<string> = new Set(),
  kept = false,
  back: readonly EdgeRow[] = [],
  deleting: string | null = null,
  overrides?: ReadonlyMap<string, Props>,
): Promise<number> {
  const limits = caps ?? new Map<string, RelationCap>();
  const slotsOf = (edge: EdgeRow) => capSlots(limits, edge.type, edge.from_id, edge.to_id);
  const endsOf = (edges: readonly EdgeRow[]) => edges.map((e) => [e.type, e.from_id, e.to_id] as const);
  const all = [...given];
  const endsAt = new Map(
    (kept ? all : []).map((e) => [idOf(e.props), fromIso(e.props.invalidated_at as string | null)]),
  );
  const moved = all.filter((edge) => slotsOf(edge).length);
  if (!moved.length && !back.length) return 0;
  const ends = dedupList([...moved, ...back].flatMap((edge) => [edge.from_id, edge.to_id]));
  await lockNodes(runner, ns, L_ENTITY, ends);
  const every = new Map<string, EdgeRow[]>();
  const found = await endpointEdges(runner, ns, limits, endsOf(moved), every);
  const members = new Map<string, Set<string>>();
  for (const edge of [...moved, ...found.values()]) {
    for (const [slot] of slotsOf(edge)) {
      const key = JSON.stringify(slot);
      members.set(key, (members.get(key) ?? new Set<string>()).add(idOf(edge.props)));
    }
  }
  const freed = new Set(moved.flatMap((edge) => slotsOf(edge).map(([slot]) => JSON.stringify(slot))));
  const movedIds = new Set(moved.map((edge) => idOf(edge.props)));
  let stale = [...found.values()].filter(
    (edge) =>
      !movedIds.has(idOf(edge.props)) &&
      !edge.props.is_current &&
      edge.props.invalidated_at &&
      slotsOf(edge).some(([slot]) => {
        const key = JSON.stringify(slot);
        return freed.has(key) && members.get(key)!.has(edge.props.invalidated_by as string);
      }),
  );
  const staleIds = new Set(stale.map((edge) => idOf(edge.props)));
  stale.push(...back.filter((edge) => !staleIds.has(idOf(edge.props))));
  const drop = new Set<string>();
  if (only !== null && stale.length) {
    const allowed = await only(stale.map((edge) => idOf(edge.props)));
    for (const edge of stale)
      if (!allowed.has(idOf(edge.props)) && !keep.has(idOf(edge.props))) drop.add(idOf(edge.props));
    stale = stale.filter((edge) => allowed.has(idOf(edge.props)));
  }
  const gone = new Set(moved.map((edge) => idOf(edge.props)));
  const older = new Map<string, EdgeWrite>();
  for (const [rid, edges] of inPlace ? every : []) {
    for (const edge of edges) {
      if (edge === found.get(rid) || !gone.has(edge.props.invalidated_by as string)) continue;
      const props = { ...edge.props, invalidated_at: null, invalidated_by: null, invalidated_known_at: null };
      older.set(`${rid}:${revisionOf(edge)}`, [edge.type, edge.from_id, edge.to_id, props]);
    }
  }
  if (!stale.length) {
    if (older.size) await runner.createEdges(ns, L_ENTITY, L_ENTITY, [...older.values()]);
    return 0;
  }
  const [tracker, read] = await contradictionCheck(
    runner,
    ns,
    { contradiction: "supersede", caps: limits },
    endsOf(stale),
    drop,
  );
  for (const edge of tracker ? stale : []) {
    const rel = relationOf(edge);
    tracker!.admit(
      rel.id,
      rel.type,
      rel.from_entity,
      rel.to_entity,
      tracker!.rank(rel, true),
      effectiveTime(rel),
      false,
      false,
      true,
    );
  }
  const [ended] = tracker ? tracker.settle() : [new Map<string, [string, Date]>()];
  const candidates = deleting !== null ? stale.map((e) => idOf(e.props)) : [];
  const withdrawn =
    deleting !== null && tracker ? await applyWithdrawals(runner, ns, deleting, candidates, tracker, ended) : [];
  const until = new Map<string, Date>();
  for (const edge of kept ? moved : []) {
    if (!edge.props.invalidated_at) continue;
    const end = fromIso(edge.props.invalidated_at as string)!;
    for (const [slot] of slotsOf(edge)) {
      const key = JSON.stringify(slot);
      const prev = until.get(key);
      if (prev === undefined || end > prev) until.set(key, end);
    }
  }
  const rows: EdgeWrite[] = [];
  const starts = new Map<string, Date>();
  const explicitEnds = new Map<string, Date>();
  for (const edge of stale) {
    const rel = relationOf(edge);
    const start = [
      endsAt.get(edge.props.invalidated_by as string),
      ...slotsOf(edge).map(([slot]) => until.get(JSON.stringify(slot))),
    ].reduce<Date>((a, b) => (b && b > a ? b : a), effectiveTime(rel));
    starts.set(rel.id, start);
    const history = every.get(rel.id) ?? (await typedEdgeVersions(runner, ns, rel.id, isRelationType));
    const explicit = scheduledExplicitEnd(history.map(relationOf))?.invalidated_at ?? null;
    if (explicit !== null) explicitEnds.set(rel.id, explicit);
    if (ended.has(rel.id)) continue;
    const source_count = await relationSourceCount(runner, ns, rel, undefined, overrides);
    const props = inPlace
      ? {
          ...edge.props,
          source_count,
          is_current: true,
          invalidated_at: null,
          invalidated_by: null,
          invalidated_known_at: null,
        }
      : encodeRelationProps({
          ns,
          id: rel.id,
          revision: rel.revision + 1,
          properties: rel.properties,
          event_time: start,
          created_at: at,
          is_current: true,
          source_count,
        });
    if (explicit !== null)
      Object.assign(props, {
        is_current: false,
        invalidated_at: toIso(explicit),
        invalidated_by: null,
        invalidated_known_at: toIso(at),
      });
    rows.push([edge.type, edge.from_id, edge.to_id, props]);
  }
  let restored = rows.length;
  rows.push(...older.values());
  for (const [rid, [retirer, displacedAt]] of ended) {
    const edge = read.get(rid)!;
    const explicit = explicitEnds.get(rid);
    const keepExplicit = explicit !== undefined && epochMicros(explicit) <= epochMicros(displacedAt);
    const by = keepExplicit ? null : retirer;
    const when = keepExplicit ? explicit! : displacedAt;
    if (by === edge.props.invalidated_by && toIso(when) === edge.props.invalidated_at) continue;
    const gone = retiredEdge(edge, by, when, at, inPlace);
    const start = starts.get(rid);
    const previousEnd = fromIso(edge.props.invalidated_at);
    if (kept && !inPlace && start !== undefined && previousEnd !== null && previousEnd <= start) {
      if (when <= start) continue;
      gone.props.event_time = toIso(start);
      restored++;
    }
    rows.push([gone.type, gone.from_id, gone.to_id, gone.props]);
  }
  precheckEdges(runner, ns, L_ENTITY, L_ENTITY, rows);
  if (rows.length) {
    await schedule(
      runner,
      ns,
      rows.map(([, , , props]) => props),
    );
    await runner.createEdges(ns, L_ENTITY, L_ENTITY, rows);
  }
  if (withdrawn.length && deleting !== null) {
    const stated = (ids: string[]) => statedElsewhere(runner, ns, deleting, ids);
    restored += await resettleRetired(runner, ns, withdrawn, caps, at, stated, undefined, undefined, deleting !== "");
  }
  if (deleting !== null && restored) await recountSources(runner, ns, candidates);
  return restored;
}

/**
 * Settle again the endpoints of relations a source version retired, restoring what it or another source states.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string): the source id.
 * @param retired (readonly string[]): the ids of the relations the source version retired.
 * @param written (Relation[]): the relations the insert wrote from the source version, in input order.
 * @param caps (ReadonlyMap<string, RelationCap> | null | undefined): the schema's max_count limits, or null without a schema.
 * @param at (Date): the write's timestamp, the created_at of each restored revision.
 * @param overrides (ReadonlyMap<string, Props> | undefined): pending source version rows keyed by id.
 * @return (Relation[]): the written relations, each read again when it came back.
 */
export async function restoreStated(
  runner: Runner,
  ns: string,
  sourceId: string,
  retired: readonly string[],
  written: Relation[],
  caps: ReadonlyMap<string, RelationCap> | null | undefined,
  at: Date,
  overrides?: ReadonlyMap<string, Props>,
): Promise<Relation[]> {
  const stated = new Set(
    written
      .filter((rel) => toIso(rel.invalidated_known_at) === toIso(at) || reasserts(rel, rel.event_time ?? at))
      .map((rel) => rel.id),
  );
  const allowed = async (ids: string[]) => new Set([...stated, ...(await statedElsewhere(runner, ns, sourceId, ids))]);
  const keep = new Set(written.map((rel) => rel.id));
  if (!(await resettleRetired(runner, ns, retired, caps, at, allowed, keep, overrides))) return written;
  const out = [];
  for (const rel of written) out.push((await newestRelation(runner, ns, rel.id)) ?? rel);
  return out;
}

/**
 * Settle again the max_count endpoints of some retired relations, read by id (see resettleEndpoints), and bring back what they had retired outside those endpoints, as the LLM judge does.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param retired (readonly string[]): the retired relation ids.
 * @param caps (ReadonlyMap<string, RelationCap> | null | undefined): the schema's max_count limits, or null to settle nothing.
 * @param at (Date): the write's timestamp, the created_at of each restored revision.
 * @param only ((ids: string[]) => Promise<ReadonlySet<string>>): given the ids that would come back, reads those that may.
 * @param keep (ReadonlySet<string>): the ids only turns away that a source still states.
 * @param overrides (ReadonlyMap<string, Props> | undefined): pending source version rows keyed by id.
 * @param ended (boolean): read only ended versions (see retiredBy).
 * @return (number): how many relations came back.
 */
async function resettleRetired(
  runner: Runner,
  ns: string,
  retired: readonly string[],
  caps: ReadonlyMap<string, RelationCap> | null | undefined,
  at: Date,
  only: (ids: string[]) => Promise<ReadonlySet<string>>,
  keep: ReadonlySet<string> = new Set(),
  overrides?: ReadonlyMap<string, Props>,
  ended = false,
): Promise<number> {
  if (!caps) return 0;
  const edges = [...(await relationVersions(runner, ns, retired)).values()].map((found) => newestEdge(found)!);
  for (const eid of [...new Set(edges.map((e) => e.from_id))].sort(comparePy)) {
    await runner.lockNode(ns, L_ENTITY, eid);
  }
  const back = await freedBy(runner, ns, edges, only, ended);
  return resettleEndpoints(runner, ns, edges, caps, at, false, only, keep, true, back, null, overrides);
}

/**
 * Find the relations some withdrawn relations had retired. One that may not come back is withdrawn too, so those it had retired are looked at next, named as retired by the relation withdrawn first.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param withdrawn (readonly EdgeRow[]): the edge rows of the withdrawn relations.
 * @param only ((ids: string[]) => Promise<ReadonlySet<string>>): given the ids that would come back, reads those that may.
 * @param ended (boolean): read only ended versions (see retiredBy).
 * @return (EdgeRow[]): the newest edge rows of the retired relations, with those that may not come back.
 */
async function freedBy(
  runner: Runner,
  ns: string,
  withdrawn: readonly EdgeRow[],
  only: (ids: string[]) => Promise<ReadonlySet<string>>,
  ended = false,
): Promise<EdgeRow[]> {
  const roots = new Map(withdrawn.map((e) => [idOf(e.props), idOf(e.props)]));
  const back: EdgeRow[] = [];
  let gone = withdrawn;
  while (gone.length) {
    const found: EdgeRow[] = [];
    for (const edge of await retiredBy(runner, ns, gone, new Set(gone.map((e) => idOf(e.props))), ended)) {
      if (roots.has(idOf(edge.props))) continue;
      const root = roots.get(edge.props.invalidated_by as string)!;
      roots.set(idOf(edge.props), root);
      found.push({ ...edge, props: { ...edge.props, invalidated_by: root } });
    }
    const allowed = found.length ? await only(found.map((e) => idOf(e.props))) : new Set<string>();
    back.push(...found);
    gone = found.filter((e) => !allowed.has(idOf(e.props)));
  }
  return back;
}

/**
 * Tell what stands in for each relation about to be deleted in the retirements that name it.
 *
 * @param edges (readonly EdgeRow[]): the newest edge rows of the relations.
 * @return (Map<string, string | null>): each relation id to the kept relation that retired it, directly or through other deleted ones, or null when it was withdrawn. One that relations.end ended is left out.
 */
function successors(edges: readonly EdgeRow[]): Map<string, string | null> {
  const byId = new Map(edges.map((e) => [idOf(e.props), e.props]));
  const out = new Map<string, string | null>();
  for (const [rid, props] of byId) {
    const by = (props.invalidated_by ?? null) as string | null;
    if (props.is_current || bySource(by)) out.set(rid, null);
    else if (by && !byId.has(by)) out.set(rid, by);
  }
  for (let size = -1; size !== out.size; ) {
    size = out.size;
    for (const [rid, props] of byId) {
      const by = props.invalidated_by as string;
      if (!out.has(rid) && out.has(by)) out.set(rid, out.get(by)!);
    }
  }
  return out;
}

/**
 * The newest versions of the relations at some relations' max_count endpoints that the limit retired since a time.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param moved (EdgeRow[]): the edge rows whose endpoints to read, each with its type and endpoints.
 * @param caps (ReadonlyMap<string, RelationCap> | null | undefined): the schema's max_count limits, if any.
 * @param since (string): the earliest time the retirement was written.
 * @return (Promise<EdgeRow[]>): the retired edge rows.
 */
export async function retiredSince(
  runner: Runner,
  ns: string,
  moved: EdgeRow[],
  caps: ReadonlyMap<string, RelationCap> | null | undefined,
  since: string,
): Promise<EdgeRow[]> {
  const ends = moved.map((e) => [e.type, e.from_id, e.to_id] as const);
  const found = [...(await endpointEdges(runner, ns, caps ?? new Map(), ends)).values()].filter(
    ({ props }) => props.invalidated_by && (props.invalidated_known_at as string) >= since,
  );
  const by = (edge: EdgeRow) => edge.props.invalidated_by as string;
  const rivals = await relationVersions(runner, ns, dedupList(found.map(by)));
  return found.filter((edge) => {
    const [rival] = rivals.get(by(edge)) ?? [];
    return rival !== undefined && caps!.get(edge.type)!.types.includes(rival.type);
  });
}

/**
 * The newest versions of the relations at some deleted relations' endpoints that one of the given ids retired.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param deleted (readonly EdgeRow[]): the edge rows of the deleted relations, each with its id, type, and endpoints.
 * @param ids (ReadonlySet<string>): the relation ids whose retirements to find.
 * @param ended (boolean): read only the ended versions at the endpoints, then the newest of the relations found.
 * @return (EdgeRow[]): the retired edge rows, by id.
 */
export async function retiredBy(
  runner: Runner,
  ns: string,
  deleted: readonly EdgeRow[],
  ids: ReadonlySet<string>,
  ended = false,
): Promise<EdgeRow[]> {
  const filter = { from_label: L_ENTITY, to_label: L_ENTITY, ...(ended ? { equals: { is_current: false } } : {}) };
  const found = new Map<string, EdgeRow>();
  for (const [side, end] of [
    ["from_in", "from_id"],
    ["to_in", "to_id"],
  ] as const) {
    const anchors = dedupList(deleted.map((e) => e[end]));
    for (const edge of await edgesAt(runner, ns, filter, side, anchors)) {
      if (isRelationType(edge.type)) keepNewest(found, edge);
    }
  }
  const retired = [...found]
    .sort((a, b) => comparePy(a[0], b[0]))
    .map(([, e]) => e)
    .filter((e) => !ids.has(idOf(e.props)) && !e.props.is_current && ids.has(e.props.invalidated_by as string));
  if (!ended || !retired.length) return retired;
  const versions = await relationVersions(
    runner,
    ns,
    retired.map((e) => idOf(e.props)),
  );
  return retired.filter((e) => revisionOf(e) === revisionOf(newestEdge(versions.get(idOf(e.props))!)!));
}

/**
 * Re-point the relations some deleted relations had retired to the ids those relations moved to, in place.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param deleted (readonly EdgeRow[]): the edge rows of the deleted relations, each with its id, type, and endpoints.
 * @param moved (ReadonlyMap<string, string>): each deleted relation id to the id it moved to.
 * @param ended (boolean): read only ended versions (see retiredBy).
 */
export async function repointRetired(
  runner: Runner,
  ns: string,
  deleted: readonly EdgeRow[],
  moved: ReadonlyMap<string, string>,
  ended = false,
): Promise<void> {
  const rows: EdgeWrite[] = (await retiredBy(runner, ns, deleted, new Set(moved.keys()), ended)).map((e) => [
    e.type,
    e.from_id,
    e.to_id,
    { ...e.props, invalidated_by: moved.get(e.props.invalidated_by as string)! },
  ]);
  precheckEdges(runner, ns, L_ENTITY, L_ENTITY, rows);
  if (rows.length) await runner.createEdges(ns, L_ENTITY, L_ENTITY, rows);
}

interface KeyedRelation {
  rid: string;
  rtype: string;
  rel: ParsedRelationInput;
  evidence: Evidence[];
  via: Array<readonly string[]> | null;
}

/**
 * Fold the inputs that share a relation id into one input per id, ending where applying them in turn would.
 *
 * Later properties overwrite earlier ones and keep their null values so a stored key is still removed, the newest
 * named event time wins, and the evidence records and their statements are joined in input order.
 *
 * @param keyed (KeyedRelation[]): each input with its id, normalized type, evidence, and statements per record.
 * @param defaultEventTime (Date | null): the event time an input without one is written at.
 * @return (KeyedRelation[]): one entry per distinct id, in last-appearance order.
 */
function foldRelations(keyed: readonly KeyedRelation[], defaultEventTime: Date | null): KeyedRelation[] {
  const folded = new Map<string, KeyedRelation>();
  for (const { rid, rtype, rel, evidence, via } of keyed) {
    const first = folded.get(rid);
    if (first === undefined) {
      folded.set(rid, { rid, rtype, rel, evidence: [...evidence], via: via === null ? null : [...via] });
      continue;
    }
    const named = rel.event_time ?? defaultEventTime ?? null;
    first.rel = {
      ...first.rel,
      properties: { ...canonProps(first.rel.properties), ...canonProps(rel.properties) },
      event_time: named ?? first.rel.event_time,
    };
    first.evidence.push(...evidence);
    if (first.via !== null && via !== null) first.via.push(...via);
    folded.delete(rid);
    folded.set(rid, first);
  }
  return [...folded.values()];
}

/**
 * Report whether the newest version that ever had a start had it corrected away.
 *
 * @param named (Date): the start an insert gives.
 * @param versions (ReadonlyArray<Relation | Preference>): every version of the relation or preference.
 * @return (boolean): true when the insert restates a start known to be wrong.
 */
function correctedAway(named: Date, versions: ReadonlyArray<Relation | Preference>): boolean {
  const start = toIso(named);
  for (const version of [...versions].sort((a, b) => b.revision - a.revision)) {
    if (toIso(version.event_time) === start) return false;
    if (version.corrections.some((c) => toIso(c.event_time) === start)) return true;
  }
  return false;
}

/**
 * Find the stored relations an insert restates with a start that was corrected away.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param stored (ReadonlyMap<string, EdgeRow>): the newest edge of each stored relation by id.
 * @param starts (ReadonlyMap<string, Date | null>): the start the insert gives each relation.
 * @return (Map<string, Date | null>): the stored start each of those relations keeps, by id.
 */
async function correctedRelations(
  runner: Runner,
  ns: string,
  stored: ReadonlyMap<string, EdgeRow>,
  starts: ReadonlyMap<string, Date | null>,
): Promise<Map<string, Date | null>> {
  const held = new Map([...stored].map(([rid, edge]) => [rid, relationOf(edge).event_time ?? null] as const));
  const differ = [...held].filter(([rid, at]) => starts.get(rid) != null && toIso(starts.get(rid)) !== toIso(at));
  const kept = new Map<string, Date | null>();
  if (!differ.length) return kept;
  const versions = await relationVersions(
    runner,
    ns,
    differ.map(([rid]) => rid),
  );
  for (const [rid, edges] of versions) {
    if (correctedAway(starts.get(rid)!, edges.map(relationOf))) kept.set(rid, held.get(rid)!);
  }
  return kept;
}

/**
 * The starts a relation write's evidence records keep, none when it moves or restores records that have their own.
 *
 * @param options (ContradictionOptions): the write's options.
 * @param starts (ReadonlyMap<string, Date | null>): the start stated of each relation.
 * @return (Pick<PlanOptions, "starts" | "returned">): the options for planEvidence.
 */
function statingOptions(
  options: ContradictionOptions,
  starts: ReadonlyMap<string, Date | null>,
): Pick<PlanOptions, "starts" | "returned"> {
  if (options.moving || options.values) return {};
  const returned = [...(options.returned ?? [])].filter((id) => !options.unfinished?.has(id));
  return { starts: new Map(starts), returned: new Set(returned) };
}

/**
 * Give a rival the dates it had before a fact ended it, when it only came back since.
 *
 * It came back at an end of the fact or at its own write. A start a later statement gave it stays, also in that write.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rival (Relation | Preference): a current version that contradicts the fact.
 * @param id (string): the fact id.
 * @return (Promise<Relation | Preference>): the rival, as given when the fact never retired it.
 */
async function rivalBefore<T extends Relation | Preference>(
  runner: Runner,
  ns: string,
  rival: T,
  id: string,
): Promise<T> {
  if (rival.event_time === null) return rival;
  const fact = (await runner.listEdgeVersions(ns, id)).filter((edge) => edge.props.invalidated_by !== rival.id);
  const versions = (await runner.listEdgeVersions(ns, rival.id)).sort((a, b) => revisionOf(b) - revisionOf(a));
  const ends = new Set([
    ...fact.map((edge) => edge.props.invalidated_at ?? null),
    ...versions.map((edge) => edge.props.created_at ?? null),
  ]);
  const rows = await nodesWhere(runner, ns, L_EVIDENCE, "target_id", [rival.id]);
  const ended = versions.filter((edge) => edge.props.invalidated_by === id);
  for (const { replaced_by, created_at } of (await evidenceVersions(runner, ns, rows)).values()) {
    if (!replaced_by && !ended.some((edge) => edge.props.created_at === created_at)) ends.delete(created_at as string);
  }
  for (const { props } of ended) {
    if (!ends.has(toIso(rival.event_time))) break;
    rival = { ...rival, event_time: fromIso(props.event_time), created_at: fromIso(props.created_at)! };
  }
  return rival;
}

/**
 * Tell whether an undated fact written late is older than a current rival.
 *
 * A text that came back counts from then only while it is current and has its facts, as a save that nothing built
 * stated nothing. A hand write counts from its record, or without one from the version of a rival with no evidence.
 * A rival that came back can have the time of that write as its date, which nothing stated.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rivals (readonly (Relation | Preference)[]): the current versions that contradict it.
 * @param at (Date): when its text was saved.
 * @return (Promise<boolean>): true when a rival has a later date, or has none and a source stated it since.
 */
async function saidBefore(
  runner: Runner,
  ns: string,
  rivals: readonly Pick<Relation | Preference, "id" | "event_time" | "created_at">[],
  at: Date,
): Promise<boolean> {
  const later = (time: Date | null) => time !== null && epochMicros(time) > epochMicros(at);
  const undated = rivals.filter(({ event_time, created_at }) => [null, toIso(created_at)].includes(toIso(event_time)));
  if (rivals.some((rival) => !undated.includes(rival) && later(rival.event_time))) return true;
  const ids = undated.map((rival) => rival.id);
  const rows = await nodesWhere(runner, ns, L_EVIDENCE, "target_id", ids);
  const stated = new Set(rows.map((row) => row.target_id));
  const byHand = rows.filter(isHand).map((row) => fromIso(row.direct_at ?? row.created_at));
  byHand.push(...undated.filter((rival) => !stated.has(rival.id)).map((rival) => rival.created_at));
  if (byHand.some(later)) return true;
  return [...(await evidenceVersions(runner, ns, rows)).values()].some((version) => {
    const silent = version.replaced_by || waits(version);
    const back = silent
      ? []
      : loadsStored<Array<Record<string, string | null>>>(version, "replacements_json", [], "array");
    return [version.created_at as string, ...back.map((r) => r.until)].some((time) => time && later(fromIso(time)));
  });
}

const replacementsOf = (version: Props) =>
  loadsStored<Array<{ known_at: string; until: string | null }>>(version, "replacements_json", [], "array");

/**
 * List the texts that replaced some versions and wait for their first facts, as one saved twice does.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param versions (Iterable<Props>): the source version rows.
 * @param at (Date): when the text being written was saved, after which evidence is of a stopped run.
 * @return (Promise<Set<string>>): the version ids.
 */
async function unbuiltTexts(runner: Runner, ns: string, versions: Iterable<Props>, at: Date): Promise<Set<string>> {
  const by = new Set([...versions].flatMap((v) => (v.replaced_by ? [v.replaced_by as string] : [])));
  const rows = await nodesById(runner, ns, L_SOURCE_VERSION, [...by].sort(comparePy));
  const waiting = [...rows].filter(([, row]) => waits(row)).map(([id]) => id);
  const sources = new Set(waiting.map((id) => rows.get(id)!.source_id as string));
  const built = await nodesWhere(runner, ns, L_EVIDENCE, "source_id", [...sources].sort(comparePy));
  const earlier = built.filter((row) => epochMicros(fromIso(row.created_at as string)!) < epochMicros(at));
  const had = new Set(earlier.map((row) => row.source_version));
  return new Set(waiting.filter((id) => !had.has(id)));
}

/**
 * Give a relation written late, and the rivals it meets, the starts that rank them as an insert at the save would.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param edge (EdgeRow): the edge about to be written as current.
 * @param existing (Map<string, EdgeRow>): the edges at its endpoints, where a rival gets back the start it had.
 * @param tracker (Contradictions): the ranks of those edges.
 * @param late (object): when the text was saved, nothing for a normal insert, and whether the relation was current before.
 * @return (Promise<EdgeRow>): the edge with the save time in said_at, which other reads ignore, when a max_count limits it, and written as of the save when it has no date and a rival is newer.
 */
async function placeLate(
  runner: Runner,
  ns: string,
  edge: EdgeRow,
  existing: Map<string, EdgeRow>,
  tracker: Contradictions,
  late: { said_at: Date | null | undefined; joined: boolean; contradiction: string | undefined },
): Promise<EdgeRow> {
  if (late.said_at == null || late.joined || late.contradiction !== "supersede") return edge;
  const rivals: Relation[] = [];
  for (const [other, found] of existing) {
    const held = relationOf(found);
    const byHand = held.invalidated_at != null && held.invalidated_by == null;
    if (other === edge.props.id || !tracker.shareSlot(edge, found) || !(held.is_current || byHand)) continue;
    const before = byHand ? held : await rivalBefore(runner, ns, held, edge.props.id as string);
    rivals.push(before);
    if (before === held) continue;
    const placed = { ...found, props: { ...found.props, event_time: toIso(effectiveTime(before)) } };
    existing.set(other, placed);
    const rival = relationOf(placed);
    const certified = rival.certified_at !== null;
    const ends = [rival.type, rival.from_entity, rival.to_entity] as const;
    tracker.admit(other, ...ends, tracker.rank(rival), effectiveTime(rival), certified);
  }
  const said = tracker.shareSlot(edge, edge) ? { said_at: toIso(late.said_at) } : {};
  const older = (edge.props.event_time ?? null) === null && (await saidBefore(runner, ns, rivals, late.said_at));
  return { ...edge, props: { ...edge.props, ...said, ...(older ? { created_at: toIso(late.said_at) } : {}) } };
}

/**
 * Count the sources of the current relations a late text stated that came back or whose evidence was stored before.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param saidAt (Date | null | undefined): when the text was saved, or nothing for a normal insert, which counts nothing.
 * @param stored (Map<string, EdgeRow>): the newest edge of each relation before the write.
 * @param current (Map<string, EdgeRow>): the newest edge of each after it.
 * @param writes (Map<string, [string, Props]>): the properties of each written edge, by id and revision, which get the
 *     count too.
 * @param records (NodeRow[]): the evidence of this write, whose relations are counted already when they were current.
 */
async function recountBack(
  runner: Runner,
  ns: string,
  saidAt: Date | null | undefined,
  stored: ReadonlyMap<string, EdgeRow>,
  current: ReadonlyMap<string, EdgeRow>,
  writes: Map<string, readonly [string, Props]>,
  records: readonly NodeRow[],
): Promise<void> {
  if (saidAt == null) return;
  const written = new Set(records.map(([, props]) => props.target_id));
  const held = [...stored]
    .filter(([id, was]) => current.get(id)!.props.is_current && !(was.props.is_current && written.has(id)))
    .map(([id]) => id);
  if (!held.length) return;
  for (const [id, count] of await recountSources(runner, ns, held)) {
    const { props } = current.get(id)!;
    const key = JSON.stringify([id, props.revision]);
    writes.set(key, [id, { ...(writes.get(key)?.[1] ?? props), source_count: count }]);
  }
}

/**
 * Tell when a retired fact ended as an insert at the save time would have, and read what retired it.
 *
 * A late write retires a fact when the later of the two was said, which said_at on a relation keeps (see placeLate).
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param props (Props): the properties of the newest stored version, a retired one.
 * @return (Promise<[number, Props | null]>): the time in microseconds, and the newest version of the rival, null without one.
 */
async function endedWhen(runner: Runner, ns: string, props: Props): Promise<[number, Props | null]> {
  const time = (value: unknown) => epochMicros(fromIso(value as string)!);
  const ended = time(props.invalidated_known_at ?? props.invalidated_at);
  const by = props.invalidated_by as string | null | undefined;
  if (by == null || bySource(by)) return [ended, null];
  const versions = (await runner.listEdgeVersions(ns, by)).sort((a, b) => revisionOf(a) - revisionOf(b));
  const rival = versions.map((edge) => edge.props);
  const pair = [props, ...rival.filter((p) => time(p.created_at) <= ended).slice(-1)];
  const said = pair.some((p) => p.said_at) ? Math.max(...pair.map((p) => time(p.said_at ?? p.created_at))) : ended;
  return [said, rival.at(-1) ?? null];
}

/**
 * Tell whether a retired fact is current for a text that stated it before it ended, and is written only now.
 *
 * The rule: facts written late are what a normal insert at the save time would have left, with everything that
 * happened since. A source that withdrew the fact would have left it to this text, a rival that left since the save
 * gives it back, one that retired it since is compared with it again unless the LLM judge ruled for it, and a fact
 * ended by hand stays ended. One that was said before the save and only built since retired it before the save. What
 * a stopped run of the same write left stays as it is, as does a version since the save with the same date, until its
 * rival is gone.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param prev (Props): the properties of the newest stored version.
 * @param saidAt (Date | null | undefined): when the text was saved, or nothing for a normal insert.
 * @param start (Date | null): the date the text gives a relation, on which alone a max_count compares it.
 * @return (Promise<boolean | null>): whether it stands, or null when the write decides as any insert does.
 */
async function standsLate(
  runner: Runner,
  ns: string,
  prev: Props,
  saidAt: Date | null | undefined,
  start: Date | null = null,
): Promise<boolean | null> {
  if (saidAt == null || prev.is_current || prev.invalidated_at == null) return null;
  if (bySource(prev.invalidated_by as string | null | undefined)) return true;
  const saved = toIso(saidAt);
  if (prev.said_at === saved || (prev.event_time === saved && prev.created_at !== saved)) return false;
  const at = epochMicros(saidAt);
  const [ended, rival] = await endedWhen(runner, ns, prev);
  if (prev.invalidated_by == null) return ended < at ? null : false;
  const same = start && prev.event_time === toIso(start) && epochMicros(fromIso(prev.created_at as string)!) > at;
  if (same && (rival?.is_current || rival?.invalidated_by === prev.id)) return null;
  if (rival === null || ended >= at) {
    if (!rival?.is_current) return true;
    if (prev.invalidated_reason === "judge") return false;
    const stated = { id: rival.id as string, event_time: null, created_at: fromIso(rival.created_at as string)! };
    return prev.said_at || rival.said_at || (await saidBefore(runner, ns, [stated], saidAt)) ? true : null;
  }
  return rival.is_current || (await endedWhen(runner, ns, rival))[0] < at ? null : true;
}

/**
 * Whether a statement moves the start of a stored relation, so its endpoints settle again.
 *
 * @param prev (Relation): the newest stored version.
 * @param start (Date | null): the start the new version gets, or null without one.
 * @param effective (Date): when the new version takes effect.
 * @param reassert (boolean): a retired relation becomes current again.
 * @param stands (boolean | null): it does so for a text whose facts are written only now (see standsLate).
 * @return (boolean): true when it does.
 */
function startMoves(
  prev: Relation,
  start: Date | null,
  effective: Date,
  reassert: boolean,
  stands: boolean | null,
): boolean {
  if (start === null || toIso(prev.event_time) === toIso(start)) return false;
  if (prev.is_current || toIso(effective) === toIso(prev.invalidated_at)) return true;
  return (stands || !reassert) && epochMicros(effective) < epochMicros(effectiveTime(prev));
}

/**
 * Insert-semantics upsert of many relations: merge properties, versioning on change, recording evidence.
 *
 * Relations are read and written in batches; inputs that share an id are folded into one input first, so a
 * repeated id writes at most one new revision, and replaying the same inputs writes none. A relation invalidated
 * by a contradiction is reasserted, as a new current revision, by an input whose effective time is at or after its
 * invalidation; an earlier input restates history and leaves it retired. An input that gives a start a correction
 * replaced keeps the corrected one (see correctRelation).
 * A superseded relation is retired in place: its version keeps its revision and gains invalidated_at and
 * invalidated_by, so the version list shows exactly the writes that happened. In supersede mode each constrained
 * endpoint the batch touches is settled once after the whole batch (see Contradictions.settle): an input older than
 * the relations it conflicts with is written already invalidated. The versions go out in one write with every version
 * that is not current ahead of the current ones, so a write cut off part way can leave an endpoint with no current
 * relation, which running the insert again completes, and never with more than max_count. A new relation starts with
 * the certifications its input lists, while a stored one keeps its own. A new revision of a certified relation is
 * not certified, and a certified_dropped warning says so; the superseded version keeps the certification, ended at the
 * write.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param items (ReadonlyArray<readonly [ParsedRelationInput, Evidence[]]>): relations with their evidence, in order.
 * @param defaultEventTime (Date | null): the fallback event time.
 * @param createdAt (Date): the timestamp.
 * @param options (ContradictionOptions): the contradiction mode, the schema's max_count limits, and a list that receives the contradiction warnings.
 * @return (Relation[]): each input's stored version, in input order.
 */
export async function upsertRelations(
  runner: Runner,
  ns: string,
  items: ReadonlyArray<readonly [ParsedRelationInput, Evidence[]]>,
  defaultEventTime: Date | null,
  createdAt: Date,
  options: ContradictionOptions = {},
): Promise<Relation[]> {
  const gave = new Map<string, StatedValues[]>();
  const inputs = items.map(([rel, evidence], position): KeyedRelation => {
    validateOwnId("relation", rel.id);
    const rtype = ids.normalizeRelType(rel.type);
    rejectReservedRelType(rtype, rtype);
    const rid = rel.id || ids.relationId(rel.from_entity, rtype, rel.to_entity);
    const own = evidence.map(() => statedValues(rel.properties));
    gave.set(rid, [...(gave.get(rid) ?? []), ...(options.values?.[position] ?? own)]);
    return { rid, rtype, rel, evidence, via: options.via === undefined ? null : [...options.via[position]!] };
  });
  const keyed = foldRelations(inputs, defaultEventTime);
  await lockNodes(
    runner,
    ns,
    L_ENTITY,
    relationLockIds(
      options.caps,
      keyed.map((k) => [k.rtype, k.rel.from_entity, k.rel.to_entity] as const),
    ),
  );
  const rids = dedupList(keyed.map((k) => k.rid));
  const claims = new Map(rids.map((rid) => [rid, takeClaim(runner, ns, rid)] as const));
  const stored = await currentRelations(
    runner,
    ns,
    keyed.map((k) => [k.rid, k.rel] as const),
  );
  for (const [rid, edge] of stored) if (edge.props.is_current) foundCurrent(claims.get(rid)!);
  const drop = new Set(
    [...(options.replaces ?? [])].filter(([, to]) => !stored.get(to ?? "")?.props.is_current).map(([old]) => old),
  );
  const starts = new Map(keyed.map((k) => [k.rid, k.rel.event_time ?? defaultEventTime ?? null] as const));
  const [planned, counts] = await planEvidence(
    runner,
    ns,
    keyed.flatMap((k) => k.evidence.map((ev) => [k.rid, ev] as const)),
    new Set(rids.filter((rid) => !stored.has(rid))),
    {
      via: options.via === undefined ? null : keyed.flatMap((k) => k.via!),
      held: new Map([...stored].map(([rid, edge]) => [rid, relationOf(edge).source_count])),
      storedProps: new Map([...stored].map(([rid, edge]) => [rid, edge.props])),
      values: keyed.flatMap((k) => gave.get(k.rid)!),
      moving: options.moving,
      at: createdAt,
      current: new Map([...stored].map(([rid, edge]) => [rid, relationOf(edge)])),
      ...statingOptions(options, starts),
    },
  );
  const [tracker, existing] = await contradictionCheck(
    runner,
    ns,
    options,
    keyed.map((k) => [k.rtype, k.rel.from_entity, k.rel.to_entity] as const),
    drop,
  );

  const current = new Map(stored);
  const writes = new Map<string, readonly [string, Props]>();
  const retires = new Map<string, readonly [string, Props]>();
  const out: Array<readonly [string, number, Relation]> = [];
  const moved = new Set<string>();
  for (const [rid, start] of await correctedRelations(runner, ns, stored, starts)) starts.set(rid, start);
  const retiredWithSourceIds = await retiredWithSource(runner, ns, stored, options.resaved);
  for (const { rid, rtype, rel } of keyed) {
    const named = starts.get(rid)!;
    let edge = current.get(rid);
    let props: Props;
    let write = true;
    let eventTime: Date | null;
    if (edge === undefined) {
      eventTime = named;
      props = encodeRelationProps({
        ns,
        id: rid,
        revision: 1,
        properties: mergeProps(null, rel.properties),
        event_time: eventTime,
        created_at: createdAt,
        is_current: true,
        source_count: takeCount(counts, rid, 0),
      });
      Object.assign(props, insertedCertifications(rel));
      edge = { props, from_id: rel.from_entity, to_id: rel.to_entity, type: rtype };
    } else {
      requireSameEnds(rid, [edge.from_id, edge.type, edge.to_id], [rel.from_entity, rtype, rel.to_entity]);
      const prev = relationOf(edge);
      if (!prev.is_current && prev.invalidated_at == null) requireUnshared(claims.get(rid)!, rid, "relation");
      const returns = named === null && !prev.is_current && options.returned?.has(rid) === true;
      eventTime = named ?? inheritedStart(prev, options.contradiction, returns, createdAt);
      const effective = eventTime ?? createdAt;
      const stands = await standsLate(runner, ns, edge.props, options.said_at, named);
      const sources = await relationSourceCount(runner, ns, prev, counts);
      const mergedProperties = mergeProps(prev.properties, rel.properties);
      let reassert = stands ?? reasserts(prev, effective, retiredWithSourceIds);
      const unchanged = deepEqual(prev.properties, mergedProperties) && toIso(prev.event_time) === toIso(eventTime);
      if (
        unchanged &&
        stands === null &&
        prev.invalidated_at != null &&
        !returns &&
        !bySource(prev.invalidated_by) &&
        options.contradiction === "supersede" &&
        (named === null || toIso(effective) === toIso(prev.invalidated_at))
      )
        reassert = false;
      if (startMoves(prev, eventTime, effective, reassert, stands)) moved.add(rid);
      if (unchanged && !reassert) {
        write = sources !== prev.source_count;
        props = { ...edge.props, source_count: sources };
      } else {
        if (prev.is_current) {
          writes.set(JSON.stringify([rid, prev.revision]), [
            rid,
            { ...edge.props, ...certifications(prev, createdAt), is_current: false },
          ]);
        }
        if (prev.is_current && prev.certified_at !== null) options.warnings?.push(certifiedDropped(rid));
        const live = prev.is_current || reassert;
        props = encodeRelationProps({
          ns,
          id: rid,
          revision: prev.revision + 1,
          properties: mergedProperties,
          event_time: eventTime,
          created_at: createdAt,
          is_current: live,
          source_count: sources,
          invalidated_at: live ? null : prev.invalidated_at,
          invalidated_by: live ? null : prev.invalidated_by,
          invalidated_known_at: live ? null : prev.invalidated_known_at,
          invalidated_reason: live ? null : prev.invalidated_reason,
        });
      }
      edge = { ...edge, props };
    }
    if (tracker !== null && props.is_current) {
      const joined = Boolean(stored.get(rid)?.props.is_current);
      const { said_at, contradiction } = options;
      edge = await placeLate(runner, ns, edge, existing, tracker, { said_at, joined, contradiction });
      props = edge.props;
      const version = relationOf(edge);
      options.warnings?.push(
        ...tracker.admit(
          rid,
          rtype,
          rel.from_entity,
          rel.to_entity,
          tracker.rank(version),
          effectiveTime(version),
          version.certified_at !== null,
        ),
      );
    }
    if (write) writes.set(JSON.stringify([rid, props.revision]), [rid, props]);
    current.set(rid, edge);
    out.push([rid, props.revision as number, relationOf(edge)]);
  }
  const [ended, settled] = tracker?.settle() ?? [new Map<string, [string, Date]>(), []];
  options.warnings?.push(...settled);
  for (const [old, [by, at]] of ended) {
    const gone = retiredEdge(current.get(old) ?? existing.get(old)!, by, at, createdAt);
    const key = JSON.stringify([old, gone.props.revision]);
    (writes.has(key) ? writes : retires).set(key, [old, gone.props]);
    current.set(old, gone);
  }

  const rows = [...retires.values(), ...writes.values()].map(([rid, props]): EdgeWrite => {
    const edge = current.get(rid)!;
    return [edge.type, edge.from_id, edge.to_id, props];
  });
  rows.sort((a, b) => Number(Boolean(a[3].is_current)) - Number(Boolean(b[3].is_current)));
  precheckEdges(runner, ns, L_ENTITY, L_ENTITY, rows);
  if (!options.dry_run) {
    await schedule(runner, ns, [
      { event_time: toIso(defaultEventTime ?? null) },
      ...rows.map(([, , , props]) => props),
    ]);
    const records = await writeHand(runner, ns, planned, createdAt, options.evidence_first);
    if (rows.length) await runner.createEdges(ns, L_ENTITY, L_ENTITY, rows);
    await writeEvidence(runner, ns, records, createdAt);
    await recountBack(runner, ns, options.said_at, stored, current, writes, planned);
  }
  if (!options.dry_run && options.contradiction === "supersede" && moved.size) {
    await resettleEndpoints(
      runner,
      ns,
      [...moved].map((rid) => current.get(rid)!),
      options.caps,
      createdAt,
    );
    const stored = new Map<string, Relation>();
    for (const rid of dedupList(out.map(([rid]) => rid))) stored.set(rid, (await newestRelation(runner, ns, rid))!);
    return inputs.map(({ rid }) => stored.get(rid)!);
  }
  const result = new Map<string, Relation>();
  for (const [rid, revision, rel] of out) {
    const key = JSON.stringify([rid, revision]);
    const final = retires.get(key) ?? writes.get(key);
    result.set(rid, final === undefined ? rel : relationOf({ ...current.get(rid)!, props: final[1] }));
  }
  return inputs.map(({ rid }) => result.get(rid)!);
}

export interface CreateRelationArgs {
  from_entity: string;
  type: string;
  to_entity: string;
  id?: string | null;
  properties?: JsonObject | null;
  event_time?: Date | null;
  evidence: Evidence[];
  /** Store a placeholder for an endpoint the graph does not hold, instead of failing. */
  placeholders?: boolean;
}

/**
 * Create one relation version, normalizing the type to UPPER_SNAKE, failing if the id already exists unless a contradiction invalidated it.
 *
 * Creating an invalidated relation again reasserts it as a new current revision with exactly the given properties,
 * nothing carried over from the retired one, and adds a "relation_reasserted" warning. Without event_time the effective
 * time is the creation time. Every relation it supersedes is retired before the new version is written, so a write
 * cut off between them never leaves more than max_count current; in supersede mode one older than the current
 * relations it conflicts with is written already invalidated. A reassertion in
 * supersede mode then settles its max_count endpoints again (see resettleEndpoints), as an insert that moves the
 * relation does.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param args (CreateRelationArgs): the relation fields.
 * @param schemaCheck (SchemaCheck | undefined): checks the relation against the schema before the write.
 * @param options (ContradictionOptions): the contradiction mode, the schema's max_count limits, and a list that receives the contradiction warnings.
 * @return (Relation): the created relation.
 */
export async function createRelation(
  runner: Runner,
  ns: string,
  given: CreateRelationArgs,
  schemaCheck?: SchemaCheck,
  options: ContradictionOptions = {},
): Promise<Relation> {
  requireStr("relation from_entity", given.from_entity);
  requireStr("relation type", given.type);
  requireStr("relation to_entity", given.to_entity);
  const placeholders = given.placeholders ?? false;
  requireBool("placeholders", placeholders);
  const args = {
    ...given,
    from_entity: ids.canonicalId(given.from_entity),
    to_entity: ids.canonicalId(given.to_entity),
  };
  if (placeholders) for (const eid of [args.from_entity, args.to_entity]) placeholderIdentity(eid);
  requireJsonMapping("properties", args.properties);
  requireDatetime("event_time", args.event_time);
  validateOwnId("relation", args.id);
  const rtype = ids.normalizeRelType(args.type);
  const rid = args.id || ids.relationId(args.from_entity, rtype, args.to_entity);
  const properties = mergeProps(null, args.properties);
  const ends = { from_entity: args.from_entity, type: rtype, to_entity: args.to_entity };
  await schemaCheck?.(runner, { entities: [], relations: [{ id: args.id || null, ...ends, properties }] });
  for (const eid of relationLockIds(options.caps, [[rtype, args.from_entity, args.to_entity]]))
    await runner.lockNode(ns, L_ENTITY, eid);
  const newest = newestEdge(await typedEdgeVersions(runner, ns, rid, isRelationType));
  const prior = newest ? relationOf(newest) : null;
  if (prior !== null) {
    if (prior.is_current || prior.invalidated_at === null) throw new ConflictError("Relation", rid);
    requireSameEnds(rid, [prior.from_entity, prior.type, prior.to_entity], [args.from_entity, rtype, args.to_entity]);
  }
  const [planned, counts] = await planEvidence(
    runner,
    ns,
    (args.evidence.length ? args.evidence : [HAND]).map((ev) => [rid, ev] as const),
    prior === null ? new Set([rid]) : new Set(),
    {
      held: prior === null ? new Map() : new Map([[rid, prior.source_count]]),
      values: args.evidence.length ? null : [statedValues(properties)],
      storedProps: newest ? new Map([[rid, newest.props]]) : new Map(),
    },
  );
  const createdAt = now();
  const props = encodeRelationProps({
    ns,
    id: rid,
    revision: prior === null ? 1 : prior.revision + 1,
    properties,
    event_time: args.event_time ?? null,
    created_at: createdAt,
    is_current: true,
    source_count: prior === null ? (counts.get(rid) ?? 0) : await relationSourceCount(runner, ns, prior, counts),
  });
  const [tracker, existing] = await contradictionCheck(runner, ns, options, [
    [rtype, args.from_entity, args.to_entity],
  ]);
  let retires: EdgeRow[] = [];
  let written = props;
  if (tracker !== null) {
    const edge = { props, from_id: args.from_entity, to_id: args.to_entity, type: rtype };
    const version = relationOf(edge);
    const found = tracker.admit(
      rid,
      rtype,
      args.from_entity,
      args.to_entity,
      tracker.rank(version),
      effectiveTime(version),
    );
    const [ended, settled] = tracker.settle();
    options.warnings?.push(...found, ...settled);
    retires = [...ended]
      .filter(([old]) => old !== rid)
      .map(([old, [by, at]]) => retiredEdge(existing.get(old)!, by, at, createdAt));
    const own = ended.get(rid);
    if (own !== undefined) written = retiredEdge(edge, ...own, createdAt).props;
  }
  const retired: EdgeWrite[] = retires.map((e) => [e.type, e.from_id, e.to_id, e.props]);
  precheckEdges(runner, ns, L_ENTITY, L_ENTITY, [[ends.type, ends.from_entity, ends.to_entity, written], ...retired]);
  if (options.dry_run)
    return relationOf({ type: rtype, from_id: args.from_entity, to_id: args.to_entity, props: written });
  if (placeholders) {
    const held = await upsertPlaceholders(runner, ns, [args.from_entity, args.to_entity], createdAt);
    options.warnings?.push(...held.map(placeholderWarning));
  }
  const records = await writeHand(runner, ns, planned, createdAt);
  if (retired.length) {
    await requireEndpoints(runner, ns, args.from_entity, args.to_entity, ENDPOINT_HINT);
    await schedule(
      runner,
      ns,
      retired.map(([, , , props]) => props),
    );
    await runner.createEdges(ns, L_ENTITY, L_ENTITY, retired);
  }
  const rel = await writeRelationVersion(runner, ns, ends, written);
  await writeEvidence(runner, ns, records, createdAt);
  if (prior !== null) {
    options.warnings?.push(
      insertWarning(
        "relation_reasserted",
        `${invalidatedNote(prior)} (revision ${prior.revision}); reasserted as revision ${rel.revision} ` +
          "with exactly the given properties",
      ),
    );
  }
  if (prior !== null && options.contradiction === "supersede") {
    const edge = { type: rtype, from_id: args.from_entity, to_id: args.to_entity, props: written };
    await resettleEndpoints(runner, ns, [edge], options.caps, createdAt);
    return (await newestRelation(runner, ns, rid))!;
  }
  return rel;
}

export interface UpdateRelationArgs {
  set_properties?: JsonObject | null;
  remove_properties: readonly string[];
  event_time?: DateTimeInput | null;
  evidence?: Evidence[] | null;
  /** What each evidence record stated, when the change folds in another relation rather than being written by hand. */
  values?: StatedValues[];
  /** The properties and event time the version valid now gets when the current one takes effect later. */
  valid_now?: readonly [JsonObject, Date | null];
}

/**
 * Return the current version of a relation or preference, read again under its lock so no writer slips in.
 *
 * An object whose newest version carries invalidated_at was retired by a contradiction, which is a settled state
 * and throws ValidationError. One another write may still be writing throws TransientError (see takeClaim). Any
 * other object with versions but no current one lost its create to an interrupted write, so its newest version is
 * returned for the caller to complete.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param id (string): the relation or preference id.
 * @param kind ("relation" | "preference"): the object kind, for the errors.
 * @param get ((runner: Runner, ns: string, id: string) => Promise<T | null>): reads the current version, or null.
 * @param newest ((runner: Runner, ns: string, id: string) => Promise<T | null>): reads the highest revision, current or not, or null.
 * @param lockOn ((current: T) => [string, string]): maps the current version to the (label, id) node to lock.
 * @return (T): the current version under the lock, or the newest version when an interrupted update left none.
 */
async function lockCurrent<T extends { is_current: boolean }>(
  runner: Runner,
  ns: string,
  id: string,
  kind: "relation" | "preference",
  get: (runner: Runner, ns: string, id: string) => Promise<T | null>,
  newest: (runner: Runner, ns: string, id: string) => Promise<T | null>,
  lockOn: (current: T) => [string, string],
): Promise<T> {
  const claim = takeClaim(runner, ns, id);
  const before = (await get(runner, ns, id)) ?? (await newestUnretired(runner, ns, id, kind, newest));
  await runner.lockNode(ns, ...lockOn(before));
  if (runner.lockRefreshesReads === false) {
    if (before.is_current) foundCurrent(claim);
    else requireUnshared(claim, id, kind);
    return before;
  }
  const current = await get(runner, ns, id);
  if (current !== null) {
    foundCurrent(claim);
    return current;
  }
  if (before.is_current) throw new TransientError(`${kind} ${pyRepr(id)} was changed concurrently; retry`);
  requireUnshared(claim, id, kind);
  return newestUnretired(runner, ns, id, kind, newest);
}

/**
 * Return the newest version of a relation or preference with no current one, unless a contradiction retired it.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param id (string): the relation or preference id.
 * @param kind ("relation" | "preference"): the object kind, for the errors.
 * @param newest ((runner: Runner, ns: string, id: string) => Promise<T | null>): reads the highest revision, current or not, or null.
 * @return (T): the newest version.
 */
async function newestUnretired<T>(
  runner: Runner,
  ns: string,
  id: string,
  kind: "relation" | "preference",
  newest: (runner: Runner, ns: string, id: string) => Promise<T | null>,
): Promise<T> {
  return unretired(await newest(runner, ns, id), ns, id, kind);
}

/**
 * Return the newest version of a record with no current one, unless there is none or a contradiction retired it.
 *
 * A version whose retirement is still ahead of now is current until then, so it is returned.
 *
 * @param latest (T | null): the newest version, or null when the record has none.
 * @param ns (string): the namespace.
 * @param id (string): the relation or preference id.
 * @param kind ("relation" | "preference"): the object kind, for the errors.
 * @return (T): the newest version; throws NotFoundError without one and ValidationError for a retired one.
 */
function unretired<T>(latest: T | null, ns: string, id: string, kind: "relation" | "preference"): T {
  if (latest === null) {
    throw new NotFoundError(kind === "relation" ? "Relation" : "Preference", id, undefined, { namespace: ns });
  }
  const ended = latest as Relation | Preference;
  if (ended.invalidated_at != null && epochMicros(ended.invalidated_at) <= epochMicros(now())) {
    throw new ValidationError(`${invalidatedNote(ended)}; create it again to reassert it`, {
      code: `${kind}_invalidated`,
    });
  }
  return latest;
}

/**
 * Create a new version of a relation, settling its max_count endpoints again under supersede.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rid (string): the relation id.
 * @param args (UpdateRelationArgs): the properties to set and remove, a new valid time, and evidence to add.
 * @param schemaCheck (SchemaCheck | undefined): checks the resulting relation against the schema before the write.
 * @param options (ContradictionOptions): the endpoint contradiction mode and limits, as updateRelations takes them.
 * @return (Relation): the new version, current unless supersede retired it.
 */
export async function updateRelation(
  runner: Runner,
  ns: string,
  rid: string,
  args: UpdateRelationArgs,
  schemaCheck?: SchemaCheck,
  options: ContradictionOptions = {},
): Promise<Relation> {
  const [updated] = await updateRelations(runner, ns, [[rid, args]], schemaCheck, options);
  return updated!;
}

/**
 * Create a new version of many relations, settling their max_count endpoints again under supersede.
 *
 * The mark belongs to the version: a later revision starts uncertified, with a certified_dropped warning on it, and
 * the superseded version keeps its open certification, ended at the update in the same write that retires it. Every
 * relation is read and every change checked before anything is written, and the retired and new versions go out
 * together, a batch per statement.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param updates (ReadonlyArray<readonly [string, UpdateRelationArgs]>): (relation id, change) pairs, each id at most once.
 * @param schemaCheck (SchemaCheck | undefined): checks the resulting relations against the schema before the write, given the stored versions too so only violations the updates introduce count.
 * @param options (ContradictionOptions): "supersede" settles the endpoints again when event_time moves or the new revision of a certified relation, which starts uncertified, loses the exemption that kept it current, against the max_count limits; any other mode leaves them as they are, since an update adds no relation.
 * @param known (Date | null): the timestamp of the write the updates are part of, or null for now.
 * @return (Relation[]): the new versions in the order given, each current unless supersede retired it, including when a later relation's settlement retired an earlier one; throws ValidationError for a relation a contradiction invalidated. A change without event_time to a relation whose current version takes effect later is written to the version valid now too, which is returned.
 */
export async function updateRelations(
  runner: Runner,
  ns: string,
  updates: ReadonlyArray<readonly [string, UpdateRelationArgs]>,
  schemaCheck?: SchemaCheck,
  options: ContradictionOptions = {},
  known: Date | null = null,
): Promise<Relation[]> {
  const rids = updates.map(([rid]) => rid);
  requireDistinct("relation", rids);
  const whens: (Date | null)[] = [];
  for (const [, args] of updates) {
    requireJsonMapping("set_properties", args.set_properties);
    requireList("remove_properties", args.remove_properties);
    requireChanges({
      set_properties: args.set_properties ?? undefined,
      remove_properties: args.remove_properties.length ? args.remove_properties : undefined,
      event_time: args.event_time ?? undefined,
      evidence: args.evidence ?? undefined,
    });
    whens.push(parseTime(args.event_time, "event_time"));
  }
  const plan = () => {
    const cited = updates.flatMap(([rid, args]) => (args.evidence ?? []).map((ev) => [rid, ev] as const));
    const storedProps = async () =>
      new Map([...(await relationStates(runner, ns, rids))].map(([rid, edge]) => [rid, edge.props]));
    const values = updates.flatMap(([, a]) => a.values ?? (a.evidence ?? []).map(() => ({})));
    const moving = updates.some(([, a]) => a.values?.length);
    return planEvidence(runner, ns, cited, new Set(), { storedProps, values, moving });
  };
  const [stored, planned] = await lockCurrentRelations(runner, ns, rids, plan);
  const currents = new Map([...stored].map(([rid, edge]) => [rid, relationOf(edge)]));
  const merged = updates.map(([rid, args]) =>
    mergeProps(currents.get(rid)!.properties, args.set_properties, args.remove_properties),
  );
  const subjects = updates.map(([rid], at) => {
    const { from_entity, type, to_entity } = currents.get(rid)!;
    return { id: rid, from_entity, type, to_entity, properties: merged[at]! };
  });
  await schemaCheck?.(
    runner,
    { entities: [], relations: subjects },
    { entities: [], relations: subjects.map((s) => ({ ...s, properties: currents.get(s.id)!.properties })) },
  );
  const createdAt = known ?? now();
  const [evidence, counts] = await planned();
  const records = await writeHand(runner, ns, evidence, createdAt);
  const rows: EdgeWrite[] = [];
  const written: Array<[Relation, Props, Date | null]> = [];
  const results = new Map<string, Relation>();
  const dropped: string[] = [];
  const shown = new Map<string, EdgeWrite>();
  for (const [at, [rid, args]] of updates.entries()) {
    const current = currents.get(rid)!;
    const properties = merged[at]!;
    const newEventTime = whens[at] ?? current.event_time;
    const sources = counts.get(rid) ?? current.source_count;
    const { type, from_entity, to_entity } = current;
    const nowEdge = whens[at] === null ? await validNow(runner, ns, current) : null;
    if (nowEdge !== null) {
      const was = relationOf(nowEdge);
      const same = () => mergeProps(was.properties, args.set_properties, args.remove_properties);
      const [nowProperties, nowTime] = args.valid_now ?? [same(), was.event_time];
      const lead = encodeRelationProps({
        ns,
        id: rid,
        revision: current.revision + 1,
        properties: nowProperties,
        event_time: nowTime,
        created_at: createdAt,
        is_current: false,
        source_count: sources,
      });
      shown.set(rid, [type, from_entity, to_entity, lead]);
    }
    if (
      current.is_current &&
      !shown.has(rid) &&
      deepEqual(properties, current.properties) &&
      toIso(newEventTime) === toIso(current.event_time)
    ) {
      if (sources !== current.source_count) {
        await runner.updateCurrentEdge(ns, rid, { source_count: sources });
        current.source_count = sources;
      }
      results.set(rid, current);
      continue;
    }
    const version = encodeRelationProps({
      ns,
      id: rid,
      revision: current.revision + (shown.has(rid) ? 2 : 1),
      properties,
      event_time: newEventTime,
      created_at: createdAt,
      is_current: current.invalidated_at === null,
      source_count: sources,
      invalidated_at: current.invalidated_at,
      invalidated_by: current.invalidated_by,
      invalidated_known_at: current.invalidated_known_at,
      invalidated_reason: current.invalidated_reason,
    });
    if (current.is_current) {
      const retired = { ...stored.get(rid)!.props, ...certifications(current, createdAt), is_current: false };
      rows.push([type, from_entity, to_entity, retired]);
      if (current.certified_at !== null) dropped.push(rid);
    }
    if (shown.has(rid)) rows.push(shown.get(rid)!);
    rows.push([type, from_entity, to_entity, version]);
    written.push([current, version, newEventTime]);
  }
  if (rows.length) {
    const present = await nodesById(runner, ns, L_ENTITY, dedupList(rows.flatMap(([, from, to]) => [from, to])));
    for (const [, from, to] of rows) {
      if (!present.has(from) || !present.has(to)) await throwMissingEndpoints(runner, ns, from, to);
    }
    precheckEdges(runner, ns, L_ENTITY, L_ENTITY, rows);
    await schedule(
      runner,
      ns,
      rows.map(([, , , props]) => props),
    );
    for (const batch of batches(rows)) await runner.createEdges(ns, L_ENTITY, L_ENTITY, batch);
  }
  await writeEvidence(runner, ns, records, createdAt);
  const edits = updates.filter(
    ([, a]) => !a.values && (Object.keys(a.set_properties ?? {}).length || a.remove_properties.length),
  );
  await editHand(
    runner,
    ns,
    new Map(
      edits.map(([rid, a]) => [rid, { properties: a.set_properties ?? null, remove_properties: a.remove_properties }]),
    ),
  );
  let settled = false;
  for (const [current, version, newEventTime] of written) {
    const rel = decodeRelation(version, current);
    const moved = toIso(newEventTime) !== toIso(current.event_time);
    const lostCertification = current.is_current
      ? current.certified_at !== null
      : current.certifications.slice(-1).some((c) => c.until !== null);
    if (options.contradiction === "supersede" && (moved || lostCertification)) {
      if (lostCertification) await settleUncertified(runner, ns, rel, options.caps, createdAt);
      if (moved) {
        const edge = { type: rel.type, from_id: rel.from_entity, to_id: rel.to_entity, props: version };
        await resettleEndpoints(runner, ns, [edge], options.caps, createdAt);
      }
      settled = true;
    }
    results.set(rel.id, rel);
  }
  if (settled) {
    const newest = await independentReads(runner, ...rids.map((rid) => () => newestRelation(runner, ns, rid)));
    for (const [at, rid] of rids.entries()) results.set(rid, newest[at]!);
  }
  for (const [rid, [type, from_entity, to_entity, props]] of shown) {
    results.set(rid, decodeRelation(props, { type, from_entity, to_entity }));
  }
  for (const rid of dropped) results.get(rid)!.warnings.push(certifiedDropped(rid));
  return rids.map((rid) => results.get(rid)!);
}

/**
 * Return the current version of many relations, read again under their locks, as lockCurrent does for one.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rids (readonly string[]): the relation ids, each at most once.
 * @param later (() => Promise<U>): an independent read the caller needs after the lock, started with the read the result comes from (see readAlongside).
 * @return ([Map<string, EdgeRow>, () => Promise<U>]): each relation's current edge row, or its newest one when an interrupted update left none, and the later read to await; throws NotFoundError, ValidationError, or TransientError as lockCurrent does.
 */
async function lockCurrentRelations<U>(
  runner: Runner,
  ns: string,
  rids: readonly string[],
  later: () => Promise<U>,
): Promise<[Map<string, EdgeRow>, () => Promise<U>]> {
  const claims = new Map(rids.map((rid) => [rid, takeClaim(runner, ns, rid)]));
  const read = () => relationStates(runner, ns, rids);
  const refresh = runner.lockRefreshesReads !== false;
  let before: Map<string, EdgeRow>;
  if (refresh) before = await read();
  else [before, later] = await readAlongside(runner, read, later);
  for (const node of [...new Set([...before.values()].map((edge) => edge.from_id))].sort()) {
    await runner.lockNode(ns, L_ENTITY, node);
  }
  if (!refresh) {
    for (const rid of rids) {
      if (before.get(rid)!.props.is_current) foundCurrent(claims.get(rid)!);
      else requireUnshared(claims.get(rid)!, rid, "relation");
    }
    return [before, later];
  }
  let after: Map<string, EdgeRow>;
  [after, later] = await readAlongside(runner, read, later);
  for (const rid of rids) {
    if (after.get(rid)!.props.is_current) foundCurrent(claims.get(rid)!);
    else if (before.get(rid)!.props.is_current) {
      throw new TransientError(`relation ${pyRepr(rid)} was changed concurrently; retry`);
    } else requireUnshared(claims.get(rid)!, rid, "relation");
  }
  return [after, later];
}

/**
 * Read the current version of many relations, or the newest unretired one of a relation with no current version.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rids (readonly string[]): the relation ids.
 * @return (Map<string, EdgeRow>): the edge row by id; throws NotFoundError or ValidationError as newestUnretired does.
 */
async function relationStates(runner: Runner, ns: string, rids: readonly string[]): Promise<Map<string, EdgeRow>> {
  const versions = await relationVersions(runner, ns, rids);
  const found = new Map<string, EdgeRow>();
  for (const rid of rids) {
    const edges = versions.get(rid) ?? [];
    const latest = newestEdge(edges);
    const current = edges.find((edge) => Boolean(edge.props.is_current));
    if (!current) unretired(latest && relationOf(latest), ns, rid, "relation");
    found.set(rid, current ?? latest!);
  }
  return found;
}

/**
 * Settle the max_count endpoints of a relation whose new revision dropped the certification that kept it current.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rel (Relation): the new, uncertified revision, already written.
 * @param caps (ReadonlyMap<string, RelationCap> | null | undefined): the schema's max_count limits, or null without a schema.
 * @param at (Date): the write's timestamp, stamped on each retirement.
 * @param mode (string): the endpoint contradiction mode.
 * @return (Promise<InsertWarning[]>): endpoint warnings.
 */
async function settleUncertified(
  runner: Runner,
  ns: string,
  rel: Relation,
  caps: ReadonlyMap<string, RelationCap> | null | undefined,
  at: Date,
  mode: string = "supersede",
): Promise<InsertWarning[]> {
  const [tracker, found] = await contradictionCheck(runner, ns, { contradiction: mode, caps }, [
    [rel.type, rel.from_entity, rel.to_entity],
  ]);
  if (tracker === null) return [];
  const warnings = tracker.admit(
    rel.id,
    rel.type,
    rel.from_entity,
    rel.to_entity,
    tracker.rank(rel),
    effectiveTime(rel),
    false,
    true,
  );
  const [ended, foundWarnings] = tracker.settle();
  await retireRelations(
    runner,
    ns,
    [...ended].map(([old, [by, when]]) => [found.get(old)!, by, when] as const),
    at,
  );
  return [...warnings, ...foundWarnings];
}

/**
 * List current relations, optionally filtered by endpoints and type.
 *
 * With include_invalidated, the newest version of each relation a contradiction invalidated is listed too, in id
 * order with the current ones; this reads every version matching the filters.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param args (object): the endpoint and type filters, aliases (other stored types the type filter also matches), the page window, include_invalidated, and the id to list after for keyset paging.
 * @return (Relation[]): the current relations, and the invalidated ones when asked.
 */
export async function listRelations(
  runner: Runner,
  ns: string,
  args: {
    from_entity?: string | null;
    type?: string | null;
    to_entity?: string | null;
    skip: number;
    limit: number;
    from_in?: readonly string[] | null;
    to_in?: readonly string[] | null;
    include_invalidated?: boolean;
    after?: string | null;
    at?: AsOf | null;
    aliases?: Iterable<string>;
  },
): Promise<Relation[]> {
  requireOptionalText("from_entity filter", args.from_entity);
  requireOptionalText("type filter", args.type);
  requireOptionalText("to_entity filter", args.to_entity);
  if (args.from_in != null) requireList("from_in filter", args.from_in);
  if (args.to_in != null) requireList("to_in filter", args.to_in);
  const all = args.include_invalidated === true;
  const rtype = args.type == null ? null : ids.normalizeRelType(args.type);
  const types = new Set(rtype === null ? [] : [rtype, ...[...(args.aliases ?? [])].map(ids.normalizeRelType)]);
  const filter = {
    from_label: L_ENTITY,
    to_label: L_ENTITY,
    from_id: ids.canonicalId(args.from_entity ?? null),
    to_id: ids.canonicalId(args.to_entity ?? null),
    from_in: args.from_in ?? null,
    to_in: args.to_in ?? null,
    current_only: !all && !explicit(args.at),
  };
  const filters = types.size
    ? [...types].sort(comparePy).map((type) => ({ ...filter, type }))
    : [{ ...filter, type: null }];
  const byId = (a: EdgeRow, b: EdgeRow) => comparePy(idOf(a.props), idOf(b.props));
  const fetch = async (skip: number, limit: number, id_gt = args.after): Promise<EdgeRow[]> => {
    if (filters.length === 1) return runner.matchEdges(ns, { ...filters[0]!, id_gt, skip, limit });
    const rows: EdgeRow[] = [];
    for (const f of filters) {
      const wanted = rows.length + skip + limit;
      const read = (from: number, size: number) => runner.matchEdges(ns, { ...f, id_gt, skip: from, limit: size });
      for await (const page of pages(read, Math.min(skip + limit, BATCH))) {
        rows.push(...page);
        if (rows.length >= wanted) break;
      }
    }
    return rows.sort(byId).slice(skip, skip + limit);
  };
  if (args.at?.scheduled && !all) {
    const keep = (r: Relation) =>
      [
        [filter.from_id, r.from_entity],
        [filter.to_id, r.to_entity],
      ].every(([want, got]) => want == null || want === got) &&
      (types.size === 0 || types.has(r.type)) &&
      (filter.from_in === null || filter.from_in.includes(r.from_entity)) &&
      (filter.to_in === null || filter.to_in.includes(r.to_entity));
    return scheduledPage(fetch, relationOf, args.at, "relation", keep, args);
  }
  if (!args.at && !all) return (await fetch(args.skip, args.limit)).map(relationOf);
  const found: Relation[] = [];
  const end = args.skip + args.limit;
  for await (const edges of wholeIds(fetch, args.after, end, filters.length === 1 ? MAX_PAGE : BATCH)) {
    if (args.at) found.push(...pickAsOf(edges, relationOf, args.at, all));
    else {
      const newest = new Map<string, EdgeRow>();
      for (const edge of edges) keepNewest(newest, edge);
      const rows = [...newest.values()].filter((e) => e.props.is_current || e.props.invalidated_at);
      found.push(...rows.map(relationOf));
    }
    if (found.length >= end) break;
  }
  const page = found.slice(args.skip, end);
  return args.at ? withKnownSources(runner, ns, page, args.at.known) : page;
}

/**
 * Yield the edges of an id-ordered read in groups that hold every version of each id in them.
 *
 * The last id of a page may have more versions on the next one, so it is left to the next read.
 *
 * @param fetch ((skip: number, limit: number, after?: string | null) => Promise<EdgeRow[]>): the edge read, given the rows to skip, the most to return, and the id to read after.
 * @param start (string | null | undefined): the id to start after, or null to start.
 * @param wanted (number): how many ids the caller needs, which sets the size of the first read.
 * @param top (number): the most rows to ask for at once, as later reads double in size.
 * @return (AsyncGenerator<EdgeRow[]>): the groups, in id order.
 */
async function* wholeIds(
  fetch: (skip: number, limit: number, after?: string | null) => Promise<EdgeRow[]>,
  start: string | null | undefined,
  wanted: number,
  top: number,
): AsyncGenerator<EdgeRow[]> {
  let after = start;
  for (let size = Math.min(wanted + 1, BATCH); ; size = Math.min(size * 2, top)) {
    let rows = await fetch(0, size, after);
    let more = rows.length >= Math.min(size, BATCH);
    while (more && idOf(rows[0]!.props) === idOf(rows.at(-1)!.props)) {
      const rest = await fetch(rows.length, size, after);
      rows = rows.concat(rest);
      more = rest.length >= Math.min(size, BATCH);
    }
    if (!more) {
      yield rows;
      return;
    }
    const cut = idOf(rows.at(-1)!.props);
    rows = rows.filter((row) => idOf(row.props) !== cut);
    yield rows;
    after = idOf(rows.at(-1)!.props);
  }
}

/**
 * List relations as listRelations does, keeping only the certified ones, or only the others.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param certified (boolean | null): whether a listed version is certified, or null for both.
 * @param args (object): the filters and page window of listRelations.
 * @return (Relation[]): the relations, in id order.
 */
export async function listCertified(
  runner: Runner,
  ns: string,
  certified: boolean | null,
  args: Parameters<typeof listRelations>[2],
): Promise<Relation[]> {
  if (certified === null) return listRelations(runner, ns, args);
  const kept: Relation[] = [];
  const pages = keyset((last, limit) =>
    listRelations(runner, ns, { ...args, skip: 0, limit, after: last ?? args.after }),
  );
  for await (const rows of pages) {
    for (const r of rows) if ((r.certified_at !== null) === certified) kept.push(r);
    if (kept.length >= args.skip + args.limit) break;
  }
  return kept.slice(args.skip, args.skip + args.limit);
}

export interface Window {
  start: Date | null;
  end: Date | null;
  starts: boolean;
}

export interface AsOf {
  valid: Date;
  known: Date | null;
  scheduled?: ReadonlyMap<string, Relation | Preference | null> | null;
  window?: Window | null;
}

export const VALID_MODES = ["overlaps", "starts"] as const;
export type ValidMode = (typeof VALID_MODES)[number];

/**
 * The as_of a caller asked for, or null for a default read (see readAt), which reads the stored current versions.
 *
 * @param at (AsOf | null | undefined): the time a read goes by.
 * @return (AsOf | null): at when the caller gave it, else null.
 */
export function explicit(at: AsOf | null | undefined): AsOf | null {
  return at && !at.scheduled ? at : null;
}

/**
 * Swap the scheduled versions of a default read (see readAt) into rows read from the current versions.
 *
 * @param rows (readonly T[]): current relations or preferences, in id order.
 * @param at (AsOf | null | undefined): the time the read goes by; rows come back unchanged unless it is a default read's.
 * @param kind ("relation" | "preference"): the kind of the rows.
 * @param keep ((v: T) => boolean): accepts a scheduled version that matches the read's filters.
 * @return (T[]): each row valid now, in id order.
 */
export function withScheduled<T extends Relation | Preference>(
  rows: readonly T[],
  at: AsOf | null | undefined,
  kind: "relation" | "preference",
  keep: (v: T) => boolean = () => true,
): T[] {
  const scheduled = at?.scheduled;
  if (!scheduled) return [...rows];
  const merged = new Map(rows.filter((row) => !scheduled.has(row.id)).map((row) => [row.id, row]));
  for (const v of scheduled.values()) {
    if (v !== null && ("stance" in v ? "preference" : "relation") === kind && keep(v as T)) merged.set(v.id, v as T);
  }
  return [...merged.keys()].sort(comparePy).map((id) => merged.get(id)!);
}

/**
 * Read one page of a default read from the current versions, with the scheduled ones swapped in (see readAt).
 *
 * It reads as many current rows as fill the page after dropping each scheduled id, and adds only the scheduled
 * versions that sort within the rows read.
 *
 * @param fetch ((skip: number, limit: number) => Promise<EdgeRow[]>): the current-version edge read.
 * @param decode ((e: EdgeRow) => T): turns an edge row into a Relation or Preference.
 * @param at (AsOf): the default read's time, with its scheduled versions.
 * @param kind ("relation" | "preference"): the kind of the rows.
 * @param keep ((v: T) => boolean): accepts a scheduled version that matches the read's filters.
 * @param window ({ skip: number; limit: number; after?: string | null }): the page window and keyset id.
 * @return (Promise<T[]>): the page, in id order.
 */
async function scheduledPage<T extends Relation | Preference>(
  fetch: (skip: number, limit: number) => Promise<EdgeRow[]>,
  decode: (e: EdgeRow) => T,
  at: AsOf,
  kind: "relation" | "preference",
  keep: (v: T) => boolean,
  window: { skip: number; limit: number; after?: string | null },
): Promise<T[]> {
  const wanted = window.skip + window.limit + (at.scheduled?.size ?? 0);
  const rows = (await fetch(0, wanted)).map(decode);
  const last = rows.length === wanted ? rows[rows.length - 1]!.id : null;
  const after = window.after ?? null;
  const page = withScheduled(
    rows,
    at,
    kind,
    (v) => keep(v) && (after === null || comparePy(v.id, after) > 0) && (last === null || comparePy(v.id, last) <= 0),
  );
  return page.slice(window.skip, window.skip + window.limit);
}

const SKEW_MS = 60_000;

/**
 * Reject a reference time more than one minute ahead of now, allowing for clock skew.
 *
 * @param name (string): the argument name for the error message.
 * @param at (Date): the reference time.
 * @param action (string): what the operation does relative to the time, for the error message.
 */
export function requireNotFuture(name: string, at: Date, action: string): void {
  if (at.getTime() > Date.now() + SKEW_MS) {
    throw new ValidationError(`${name} ${jsonIso(at)} is in the future; ${action} a past or present time`, {
      field: name,
    });
  }
}

/**
 * Parse as_of, known_at, and a valid_from to valid_to range, reading a time with no offset as UTC; known_at alone sets both.
 *
 * A range reads passages, decisions, and entities as as_of valid_to does, else as of known_at, else now.
 *
 * @param asOf (unknown): the valid time, as a Date, ISO 8601 or relative text, or null.
 * @param knownAt (unknown): the time the graph knew it by, in the same forms.
 * @param validFrom (unknown): the inclusive start of an event-time range, in the same forms, or null.
 * @param validTo (unknown): the exclusive end of the range, or null.
 * @param validMode (unknown): "overlaps" (or null) to match versions valid at some time in the range, "starts" to match those that took effect in it.
 * @param stored (boolean): knownAt is a stored write time, which may be ahead of this machine's clock.
 * @return (AsOf | null): the times to read at, or null to read the current graph.
 */
export function parseAsOf(
  asOf: unknown,
  knownAt: unknown,
  validFrom: unknown = null,
  validTo: unknown = null,
  validMode: unknown = "overlaps",
  stored = false,
): AsOf | null {
  const at = now();
  const valid = parseTime(asOf, "as_of", at);
  const parsedKnown = parseTime(knownAt, "known_at", at);
  if (parsedKnown !== null && !stored) requireNotFuture("known_at", parsedKnown, "read what the graph knew at");
  const known = isRelativeTime(knownAt) ? parsedKnown : endOfMilli(parsedKnown);
  const start = parseTime(validFrom, "valid_from", at);
  const end = parseTime(validTo, "valid_to", at);
  if (validMode != null && !(VALID_MODES as readonly unknown[]).includes(validMode)) {
    throw new ValidationError(`valid_mode must be overlaps or starts, got ${pyRepr(validMode)}`, {
      field: "valid_mode",
    });
  }
  if (start === null && end === null) {
    if (validMode === "starts") {
      throw new ValidationError("valid_mode starts needs valid_from or valid_to", { field: "valid_mode" });
    }
    if (valid === null && known === null) return null;
    return { valid: valid ?? known!, known };
  }
  if (valid !== null) {
    throw new ValidationError("pass as_of or a valid_from and valid_to range, not both", { field: "as_of" });
  }
  if (start !== null && end !== null && epochMicros(start) >= epochMicros(end)) {
    throw new ValidationError("valid_from must be before valid_to", { field: "valid_to" });
  }
  return { valid: end ?? known ?? at, known, window: { start, end, starts: validMode === "starts" } };
}

/**
 * Report whether an opposite stance valid at the same time started after this one, or was written after it.
 *
 * @param version (T): the version valid at that time.
 * @param rivals (ReadonlyArray<readonly T[]>): every version of each stance that ever retired it.
 * @param at (AsOf): the valid time, and the time the graph knew it by.
 * @return (boolean): true when the opposite stance holds instead.
 */
function outranked<T extends Relation | Preference>(
  version: T,
  rivals: ReadonlyArray<readonly T[]>,
  at: AsOf,
): boolean {
  const start = epochMicros(effectiveTime(version));
  return rivals.some((group) => {
    const rival = versionAsOf(group, at);
    if (rival === null) return false;
    const other = epochMicros(effectiveTime(rival));
    return other > start || (other === start && epochMicros(rival.created_at) > epochMicros(version.created_at));
  });
}

/**
 * Pick the last version of a relation or preference valid at some time in asOf.window, as versionAsOf reads each time; with window.starts, the last one that took effect in it.
 *
 * @param versions (readonly T[]): every version of one relation or preference.
 * @param asOf (AsOf): the range, and the time the graph knew it by.
 * @param rivals (ReadonlyArray<readonly T[]>): every version of each opposite stance that retired it; a time one of them holds instead does not count.
 * @return (T | null): the matching version, or null.
 */
export function versionIn<T extends Relation | Preference>(
  versions: readonly T[],
  asOf: AsOf,
  rivals: ReadonlyArray<readonly T[]> = [],
): T | null {
  const { start = null, end = null, starts = false } = asOf.window ?? {};
  const known = versions.filter((v) => knownBy(v.created_at, asOf.known)).map((v) => asKnown(v, asOf.known));
  const changes = [...known.map(effectiveTime), ...rivals.flat().map((v) => v.invalidated_at)];
  const inside = new Map<number, Date>();
  for (const t of changes) {
    if (t == null) continue;
    const micros = epochMicros(t);
    if ((start === null || micros >= epochMicros(start)) && (end === null || micros < epochMicros(end))) {
      inside.set(micros, t);
    }
  }
  const times = [...inside.entries()].sort((a, b) => a[0] - b[0]).map(([, t]) => t);
  let found: T | null = null;
  for (const t of starts || start === null ? times : [start, ...times]) {
    const at = { valid: t, known: asOf.known };
    const version = versionAsOf(versions, at);
    if (version === null || (starts && epochMicros(effectiveTime(version)) !== epochMicros(t))) continue;
    if (!outranked(version, rivals, at)) found = version;
  }
  return found;
}

/**
 * Report whether something written at a time was in the graph by another time.
 *
 * @param stamp (Date | null): when it was written; null counts as always.
 * @param known (Date | null): the time read on the knowledge axis, or null for everything stored.
 * @return (boolean): true when it was written by then.
 */
export function knownBy(stamp: Date | null, known: Date | null): boolean {
  return stamp === null || known === null || epochMicros(stamp) <= epochMicros(known);
}

/**
 * Show a decision with the status stored at a point in time, undoing the status changes written after it.
 *
 * @param trace (DecisionTrace): the decision as stored now.
 * @param asOf (AsOf): the valid time, and the time the graph knew it by.
 * @return (DecisionTrace): the decision with the status stored at the earlier of asOf.valid and asOf.known.
 */
export function traceAsOf(trace: DecisionTrace, asOf: AsOf): DecisionTrace {
  const cutoff = asOf.known !== null && asOf.known < asOf.valid ? asOf.known : asOf.valid;
  const kept = trace.status_history.filter((c) => epochMicros(c.at) <= epochMicros(cutoff));
  if (kept.length === trace.status_history.length) return trace;
  return { ...trace, status: trace.status_history[kept.length]!.status, status_history: kept };
}

/**
 * Show a version with the event time it had at a known time, undoing the corrections written after it.
 *
 * @param version (T): the version.
 * @param known (Date | null): the time read on the knowledge axis, or null for everything stored.
 * @return (T): the version as the graph held it then.
 */
function asKnown<T extends Relation | Preference>(version: T, known: Date | null): T {
  const corrections = (version as Partial<Relation>).corrections ?? [];
  const later = corrections.filter((c) => !knownBy(c.at, known));
  if (!later.length) return version;
  const kept = corrections.filter((c) => knownBy(c.at, known));
  return { ...version, event_time: later[0]!.event_time, corrections: kept };
}

/**
 * Find the first known retirement, including adjustments to a scheduled explicit end.
 *
 * @param ordered (readonly T[]): known versions in revision order.
 * @param picked (T): the selected effective revision.
 * @param known (Date | null): the time read on the knowledge axis.
 * @return (T | null): the applicable retirement revision.
 */
function knownRetirement<T extends Relation | Preference>(
  ordered: readonly T[],
  picked: T,
  known: Date | null,
): T | null {
  let retirement: T | null = null;
  let scheduled = false;
  for (const version of ordered) {
    if (version.revision < picked.revision) continue;
    const ended = version.invalidated_at;
    if (
      retirement !== null &&
      (!scheduled || epochMicros(effectiveTime(version)) !== epochMicros(effectiveTime(retirement)) || ended === null)
    )
      break;
    if (ended === null || !knownBy(version.invalidated_known_at, known)) continue;
    if (retirement === null) {
      const stamp = version.invalidated_known_at;
      scheduled = version.invalidated_by === null && stamp !== null && epochMicros(ended) > epochMicros(stamp);
    }
    retirement = version;
  }
  return retirement;
}

/**
 * Pick the version of a relation or preference that was valid at a point in time.
 *
 * The picked version is the highest revision whose effective time is at or before asOf.valid, so a later write
 * overrides earlier ones from its effective time on. It is valid unless the first invalidation recorded at or after
 * its revision happened at or before asOf.valid. With asOf.known, only the versions and invalidations written by then
 * count, and the picked version is shown as the graph held it then: an invalidation written later is cleared, its
 * certification is the one in force then, and it is current when no newer revision and no invalidation was written by
 * then.
 *
 * @param versions (Iterable<T>): every version of one relation or preference.
 * @param asOf (AsOf): the valid time, and the time the graph knew it by.
 * @return (T | null): the version valid at asOf, or null.
 */
export function versionAsOf<T extends Relation | Preference>(versions: Iterable<T>, asOf: AsOf): T | null {
  const at = epochMicros(asOf.valid);
  const ordered = [...versions]
    .filter((v) => knownBy(v.created_at, asOf.known))
    .map((v) => asKnown(v, asOf.known))
    .sort((a, b) => a.revision - b.revision);
  let picked: T | null = null;
  for (const version of ordered) {
    if (epochMicros(effectiveTime(version)) <= at) picked = version;
  }
  if (picked === null) return null;
  const retirement = knownRetirement(ordered, picked, asOf.known);
  if (retirement?.invalidated_at != null && epochMicros(retirement.invalidated_at) <= at) return null;
  if (asOf.known === null) return picked;
  const held = picked as Partial<Relation>;
  const update: Partial<Relation> = { is_current: picked.revision === ordered.at(-1)!.revision };
  if ((held.invalidated_at ?? null) !== null) {
    if (knownBy(held.invalidated_known_at ?? null, asOf.known)) update.is_current = false;
    else
      Object.assign(update, {
        invalidated_at: null,
        invalidated_by: null,
        invalidated_known_at: null,
        invalidated_reason: null,
      });
  }
  if (held.certifications !== undefined) {
    const known = epochMicros(asOf.known);
    const seen = held.certifications
      .filter((c) => knownBy(c.at, asOf.known))
      .map((c) => ({ ...c, until: c.until !== null && epochMicros(c.until) <= known ? c.until : null }));
    const inForce = seen.length && seen.at(-1)!.until === null ? seen.at(-1)! : null;
    Object.assign(update, {
      certifications: seen,
      certified_at: inForce?.at ?? null,
      certified_by: inForce?.by ?? null,
    });
  }
  return { ...picked, ...update };
}

/**
 * Pick the preferences valid at a point in time or in a range, leaving out the times an opposite stance holds.
 *
 * A later statement can move the start of a stance back past the end it gave the opposite one, which keeps that end.
 * Of two opposite stances valid at one time, the one that started later holds.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param edges (readonly EdgeRow[]): every version of the preferences to pick from.
 * @param asOf (AsOf): the valid time or range, and the time the graph knew it by.
 * @return (Promise<Preference[]>): the preferences valid then, in read order.
 */
async function stancesAsOf(runner: Runner, ns: string, edges: readonly EdgeRow[], asOf: AsOf): Promise<Preference[]> {
  const held = new Map<string, Preference[]>();
  for (const edge of edges) {
    const group = held.get(idOf(edge.props));
    if (group === undefined) held.set(idOf(edge.props), [preferenceOf(edge)]);
    else group.push(preferenceOf(edge));
  }
  const picked = pickAsOf(edges, preferenceOf, asOf);
  const retirers = new Map(
    picked.map((p) => [p.id, new Set(held.get(p.id)!.flatMap((v) => v.invalidated_by ?? []))] as const),
  );
  const unread = [...new Set([...retirers.values()].flatMap((ids) => [...ids]))].filter((id) => !held.has(id));
  if (unread.length) {
    const rest = await relationVersions(runner, ns, unread.sort(comparePy), "preference");
    for (const [id, group] of rest) held.set(id, group.map(preferenceOf));
  }
  return picked.flatMap((pref) => {
    const rivals = [...retirers.get(pref.id)!].flatMap((id) => (held.has(id) ? [held.get(id)!] : []));
    if (asOf.window && rivals.length) return versionIn(held.get(pref.id)!, asOf, rivals) ?? [];
    return outranked(pref, rivals, asOf) ? [] : [pref];
  });
}

/**
 * Group edge versions by id in read order and keep the version of each valid at a point in time.
 *
 * @param edges (readonly EdgeRow[]): the edge versions.
 * @param decode ((e: EdgeRow) => T): turns an edge row into a Relation or Preference.
 * @param asOf (AsOf): the valid time, and the time the graph knew it by.
 * @param retired (boolean): keep the newest version of one invalidated by then instead of leaving it out. With
 *   asOf.known, only a version written by then whose invalidation was also written by then counts, shown as the graph
 *   held it then.
 * @return (T[]): the valid versions, one per id at most.
 */
export function pickAsOf<T extends Relation | Preference>(
  edges: readonly EdgeRow[],
  decode: (e: EdgeRow) => T,
  asOf: AsOf,
  retired = false,
): T[] {
  const versions = new Map<string, T[]>();
  for (const edge of edges) {
    const group = versions.get(idOf(edge.props));
    if (group === undefined) versions.set(idOf(edge.props), [decode(edge)]);
    else group.push(decode(edge));
  }
  const picked: T[] = [];
  for (const group of versions.values()) {
    const version =
      (asOf.window ? versionIn(group, asOf) : versionAsOf(group, asOf)) ??
      (retired && !asOf.window ? retiredAsOf(group, asOf) : null);
    if (version !== null) picked.push(version);
  }
  return picked;
}

/**
 * The effective version, or newest known if none started, with its first known retirement at or after it.
 *
 * @param versions (readonly T[]): every version of one relation or preference.
 * @param asOf (AsOf): the valid time, and the time the graph knew it by.
 * @return (T | null): the picked version with retirement metadata, if retired by asOf.
 */
function retiredAsOf<T extends Relation | Preference>(versions: readonly T[], asOf: AsOf): T | null {
  const at = epochMicros(asOf.valid);
  const ordered = versions
    .filter((v) => knownBy(v.created_at, asOf.known))
    .map((v) => asKnown(v, asOf.known))
    .sort((a, b) => a.revision - b.revision);
  let picked = ordered.at(-1) ?? null;
  if (picked === null) return null;
  for (const version of ordered) {
    if (epochMicros(effectiveTime(version)) <= at) picked = version;
  }
  const retirement = knownRetirement(ordered, picked, asOf.known);
  if (retirement?.invalidated_at == null || epochMicros(retirement.invalidated_at) > at) return null;
  return {
    ...picked,
    is_current: false,
    invalidated_at: retirement.invalidated_at,
    invalidated_by: retirement.invalidated_by,
    invalidated_known_at: retirement.invalidated_known_at,
    invalidated_reason: retirement.invalidated_reason,
  };
}

/**
 * The UTC day a time falls in, which sorts in time order.
 *
 * @param at (Date): the time.
 * @return (string): the day as dYYYYMMDD.
 */
function scheduleDay(at: Date): string {
  return `d${at.toISOString().slice(0, 10).replaceAll("-", "")}`;
}

/**
 * The schedule node property counting the buckets of the month a day falls in.
 *
 * @param day (string): the dYYYYMMDD day.
 * @return (string): the month as mYYYYMM.
 */
function scheduleMonth(day: string): string {
  return `m${day.slice(1, 7)}`;
}

/**
 * The bucket count of each month on a namespace's schedule node, passed or not.
 *
 * @param node (Props): the stored schedule node.
 * @return (Map<string, number>): the counts by mYYYYMM month.
 */
function scheduleCounts(node: Props): Map<string, number> {
  return new Map(
    Object.keys(node)
      .filter((key) => SCHEDULE_MONTH.test(key) && node[key] != null)
      .map((key) => [key, Number(node[key])]),
  );
}

/**
 * The id of one of the nodes holding the ids recorded for a month once the schedule node is full.
 *
 * @param month (string): the mYYYYMM month.
 * @param k (number): the bucket's place among the month's buckets, from 0.
 * @return (string): the node id.
 */
function scheduleBucket(month: string, k: number): string {
  return `${L_SCHEDULE}:${month}:${k}`;
}

/**
 * The ids of every bucket of some months.
 *
 * @param counts (Map<string, number>): each month's bucket count.
 * @param months (string[]): the mYYYYMM months.
 * @return (string[]): the node ids, in month and bucket order.
 */
function scheduleBuckets(counts: Map<string, number>, months: string[]): string[] {
  return months.flatMap((month) => Array.from({ length: counts.get(month) ?? 0 }, (_, k) => scheduleBucket(month, k)));
}

/**
 * Record each written version that takes effect or is retired later than now, by the UTC day it settles.
 *
 * The schedule node keeps each month with a day ahead and its count of buckets, and up to SCHEDULE_BUCKET ids with their day. Further ids go to their month's last bucket with their day, a new one when that is full, so a write stores a bounded amount however many facts or days are scheduled, and the schedule node changes only when a month or one of its ids does. A month that has passed is cleared, written once as null, and its buckets are deleted. Default reads swap the recorded relations and preferences in (see readAt) until their day has passed.
 *
 * @param runner (Runner): the graph runner, inside the write's transaction.
 * @param ns (string): the namespace.
 * @param versions (Iterable<Props>): the stored properties written; one without an id, as a decision's, records only its day.
 * @return (Promise<void>): resolves once recorded.
 */
export async function schedule(runner: Runner, ns: string, versions: Iterable<Props>): Promise<void> {
  const at = now();
  const due = new Map<string, string>();
  const months = new Set<string>();
  for (const props of versions) {
    const ahead = [fromIso(props.event_time), fromIso(props.invalidated_at)].filter(
      (t): t is Date => t !== null && epochMicros(t) > epochMicros(at),
    );
    if (!ahead.length) continue;
    const day = scheduleDay(ahead.reduce((a, b) => (epochMicros(b) > epochMicros(a) ? b : a)));
    months.add(scheduleMonth(day));
    const oid = props.id as string | undefined;
    if (oid && (due.get(oid) ?? "") < day) due.set(oid, day);
  }
  if (!months.size) return;
  await runner.lockNode(ns, L_SCHEDULE, L_SCHEDULE);
  const node = (await runner.getNode(ns, L_SCHEDULE, L_SCHEDULE)) ?? {};
  const today = scheduleDay(at);
  const month = scheduleMonth(today);
  const held = new Map(Object.entries(loads<Record<string, string>>(node.ids, {})).filter(([, day]) => day >= today));
  const counts = scheduleCounts(node);
  const gone = [...counts.keys()].filter((key) => key < month).sort();
  const live = new Map([...counts].filter(([key]) => key >= month));
  const index = dumps([[...live].sort(), [...held].sort()]);
  for (const key of months) live.set(key, live.get(key) ?? 0);
  const spill = new Map<string, Map<string, string>>();
  for (const [oid, day] of [...due].sort(([a], [b]) => comparePy(a, b))) {
    const was = held.get(oid);
    if (was !== undefined || held.size < SCHEDULE_BUCKET) held.set(oid, was !== undefined && was > day ? was : day);
    else {
      const key = scheduleMonth(day);
      spill.set(key, (spill.get(key) ?? new Map<string, string>()).set(oid, day));
    }
  }
  const rows = new Map<string, Map<string, string>>();
  for (const [key, ids] of [...spill].sort(([a], [b]) => (a < b ? -1 : 1))) {
    let count = live.get(key) ?? 0;
    const top = count ? await runner.getNode(ns, L_SCHEDULE, scheduleBucket(key, count - 1)) : null;
    let kept = new Map(Object.entries(loads<Record<string, string>>(top?.ids, {})));
    for (const [oid, day] of ids) {
      if ((kept.get(oid) ?? "") >= day) continue;
      if (!kept.has(oid) && (!count || kept.size >= SCHEDULE_BUCKET)) [kept, count] = [new Map(), count + 1];
      kept.set(oid, day);
      rows.set(scheduleBucket(key, count - 1), kept);
    }
    live.set(key, count);
  }
  if (gone.length || dumps([[...live].sort(), [...held].sort()]) !== index) {
    const buckets = scheduleBuckets(counts, gone);
    if (buckets.length) await runner.deleteNodes(ns, L_SCHEDULE, buckets);
    const listed = {
      id: L_SCHEDULE,
      ...Object.fromEntries(gone.map((key) => [key, null])),
      ...Object.fromEntries([...live].sort()),
    };
    const ordered = [...held].sort(([a], [b]) => comparePy(a, b));
    await runner.upsertNode(ns, L_SCHEDULE, L_SCHEDULE, { ...listed, ids: dumps(Object.fromEntries(ordered)) });
  }
  if (rows.size) {
    await runner.upsertNodes(
      ns,
      L_SCHEDULE,
      [...rows].map(([bid, ids]): NodeRow => {
        const ordered = [...ids].sort(([a], [b]) => comparePy(a, b));
        return [bid, { id: bid, ids: dumps(Object.fromEntries(ordered)) }];
      }),
    );
  }
}

/**
 * Read every version of each relation and preference recorded on the namespace's schedule for a day not over.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param at (Date): the time.
 * @param relations (boolean): false to read the preferences only.
 * @return (Promise<Map<string, (Relation | Preference)[]> | null>): the versions by id, or null once every scheduled month has passed.
 */
export async function scheduledVersions(
  runner: Runner,
  ns: string,
  at: Date,
  relations = true,
): Promise<Map<string, (Relation | Preference)[]> | null> {
  const node = (await runner.getNode(ns, L_SCHEDULE, L_SCHEDULE)) ?? {};
  const today = scheduleDay(at);
  const counts = scheduleCounts(node);
  const months = [...counts.keys()].filter((key) => key >= scheduleMonth(today)).sort();
  if (!months.length) return null;
  const listed = Object.entries(loads<Record<string, string>>(node.ids, {}));
  const held = new Set(listed.filter(([, day]) => day >= today).map(([oid]) => oid));
  for (const bucket of (await nodesById(runner, ns, L_SCHEDULE, scheduleBuckets(counts, months))).values()) {
    for (const [oid, day] of Object.entries(loads<Record<string, string>>(bucket.ids, {}))) {
      if (day >= today) held.add(oid);
    }
  }
  const ids = [...held].filter((oid) => relations || lower(oid.split(":", 1)[0]!) !== "relation").sort(comparePy);
  return factVersions(runner, ns, ids);
}

/**
 * Read every version of many relations and preferences.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param ids (string[]): relation and preference ids.
 * @return (Promise<Map<string, (Relation | Preference)[]>>): the versions of each stored one by id.
 */
async function factVersions(
  runner: Runner,
  ns: string,
  ids: string[],
): Promise<Map<string, (Relation | Preference)[]>> {
  const rids = ids.filter((oid) => lower(oid.split(":", 1)[0]!) === "relation");
  const found = new Map<string, (Relation | Preference)[]>();
  for (const [rid, edges] of await relationVersions(runner, ns, rids)) found.set(rid, edges.map(relationOf));
  const rest = ids.filter((pid) => !found.has(pid));
  for (const [pid, edges] of await relationVersions(runner, ns, rest, "preference"))
    found.set(pid, edges.map(preferenceOf));
  return found;
}

/**
 * Keep the relations and preferences that were valid once and no longer are at a time.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param ids (string[]): relation and preference ids.
 * @param asOf (AsOf | null): the time to judge at, or null for now.
 * @return (Promise<Set<string>>): the ids whose versions had begun by then with none valid then.
 */
export async function supersededFacts(
  runner: Runner,
  ns: string,
  ids: string[],
  asOf: AsOf | null,
): Promise<Set<string>> {
  const at = asOf ?? { valid: now(), known: null };
  const begun = (v: Relation | Preference): boolean =>
    knownBy(v.created_at, at.known) && epochMicros(effectiveTime(asKnown(v, at.known))) <= epochMicros(at.valid);
  const versions = [...(await factVersions(runner, ns, ids))];
  return new Set(versions.filter(([, vs]) => versionAsOf(vs, at) === null && vs.some(begun)).map(([oid]) => oid));
}

export type ScheduleHeld = Map<string, readonly [string, Map<string, (Relation | Preference)[]> | null]>;

/**
 * Read the schedule's versions as scheduledVersions does, kept in held until the write token or the day changes.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param at (Date): the time.
 * @param held (ScheduleHeld | null): the graph's kept schedules by namespace, or null to read without keeping.
 * @return (Promise<Map<string, (Relation | Preference)[]> | null>): the versions by id, or null once every scheduled month has passed.
 */
async function scheduledHeld(
  runner: Runner,
  ns: string,
  at: Date,
  held: ScheduleHeld | null,
): Promise<Map<string, (Relation | Preference)[]> | null> {
  const token = held === null ? null : await writeGeneration(runner, ns);
  if (held === null || token === null) return scheduledVersions(runner, ns, at);
  const key = `${token}@${scheduleDay(at)}`;
  const kept = held.get(ns);
  if (kept !== undefined && kept[0] === key) return kept[1];
  const found = await scheduledVersions(runner, ns, at);
  held.set(ns, [key, found]);
  return found;
}

/**
 * The time a read goes by: asOf when given, now with the scheduled versions while one is ahead, else null.
 *
 * A default read while a recorded day is ahead reads the current versions and swaps in, for each recorded relation and
 * preference, its version valid now (see withScheduled), so it answers as asOf now does.
 * The versions it returns are copies, so a caller editing a returned record cannot change the kept schedule.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param asOf (AsOf | null): the time the caller asked for, or null for the current graph.
 * @param held (ScheduleHeld | null): the graph's kept schedules by namespace, reused while the write token holds, or null.
 * @return (Promise<AsOf | null>): the time to read at, or null to read the current versions.
 */
export async function readAtHeld(
  runner: Runner,
  ns: string,
  asOf: AsOf | null,
  held: ScheduleHeld | null,
): Promise<AsOf | null> {
  if (asOf !== null) return asOf;
  const at = now();
  const found = await scheduledHeld(runner, ns, at, held);
  if (found === null) return null;
  const valid = { valid: at, known: null };
  return {
    valid: at,
    known: null,
    scheduled: new Map(
      [...found].map(([id, group]) => {
        const v = versionAsOf(group, valid);
        return [id, v === null ? null : structuredClone(v)];
      }),
    ),
  };
}

/**
 * The time a read goes by, as readAtHeld gives it with no kept schedule.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param asOf (AsOf | null): the time the caller asked for, or null for the current graph.
 * @return (Promise<AsOf | null>): the time to read at, or null to read the current versions.
 */
export async function readAt(runner: Runner, ns: string, asOf: AsOf | null = null): Promise<AsOf | null> {
  return readAtHeld(runner, ns, asOf, null);
}

/**
 * Tell whether a version is scheduled to take effect, or be retired, after a time.
 *
 * @param version (Relation | Preference): the version.
 * @param at (Date): the time.
 * @return (boolean): true when its event time or its invalidation is still ahead of at.
 */
export function pending(version: Relation | Preference, at: Date): boolean {
  return [version.event_time, version.invalidated_at].some((t) => t !== null && epochMicros(t) > epochMicros(at));
}

/**
 * Retire the moved copy of each relation or preference as its original was, naming the moved one that retires it.
 *
 * @param runner (Runner): the graph runner, inside the write's transaction.
 * @param ns (string): the namespace.
 * @param retired (Iterable<Relation | Preference>): the originals, each with its retirement still ahead.
 * @param moved (ReadonlyMap<string, string>): each original id to the id its copy was written under; one left out was dropped.
 * @param known (Date): when the retirement is written.
 * @return (Promise<void>): resolves once written.
 */
export async function retireMoved(
  runner: Runner,
  ns: string,
  retired: Iterable<Relation | Preference>,
  moved: ReadonlyMap<string, string>,
  known: Date,
): Promise<void> {
  for (const old of [...retired].filter((v) => moved.has(v.id))) {
    const by = old.invalidated_by;
    const ended = { invalidated_at: toIso(old.invalidated_at), invalidated_known_at: toIso(known) };
    await schedule(runner, ns, [{ id: moved.get(old.id)!, ...ended }]);
    await runner.updateCurrentEdge(ns, moved.get(old.id)!, {
      is_current: false,
      invalidated_by: by ? (moved.get(by) ?? by) : by,
      ...ended,
    });
  }
}

/**
 * Keep the newest version of each relation or preference that is current, or whose retirement is after a time.
 *
 * @param edges (Iterable<EdgeRow>): edge versions, of any revisions.
 * @param decode ((edge: EdgeRow) => T): turns an edge row into a Relation or Preference.
 * @param at (Date): the time.
 * @return (T[]): the kept versions.
 */
export function liveVersions<T extends Relation | Preference>(
  edges: Iterable<EdgeRow>,
  decode: (edge: EdgeRow) => T,
  at: Date,
): T[] {
  const newest = new Map<string, EdgeRow>();
  for (const edge of edges) keepNewest(newest, edge);
  return [...newest.values()]
    .map(decode)
    .filter((v) => v.is_current || (v.invalidated_at !== null && epochMicros(v.invalidated_at) > epochMicros(at)));
}

/**
 * Read every version of the relations starting or ending at some entities, as each stood at a point in time. With
 * asOf.known and countSources, each relation's source_count counts only the sources whose evidence was written by
 * then.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param asOf (AsOf): the valid time, and the time the graph knew it by.
 * @param anchor ({ from_in?: readonly string[]; to_in?: readonly string[] }): the entity ids the relations start or end at.
 * @param countSources (boolean): recount source_count for asOf.known; left as stored otherwise.
 * @return (Relation[]): the relations valid at asOf, in id order.
 */
export async function relationsAsOf(
  runner: Runner,
  ns: string,
  asOf: AsOf,
  anchor: { from_in?: readonly string[]; to_in?: readonly string[] },
  countSources = false,
): Promise<Relation[]> {
  if (asOf.scheduled) {
    const rows = await scan((skip, limit) => listRelations(runner, ns, { ...anchor, skip, limit }), BATCH);
    return withScheduled(
      rows,
      asOf,
      "relation",
      (r) =>
        (!anchor.from_in || anchor.from_in.includes(r.from_entity)) &&
        (!anchor.to_in || anchor.to_in.includes(r.to_entity)),
    );
  }
  const edges = (await allEdges(runner, ns, { from_label: L_ENTITY, to_label: L_ENTITY, ...anchor }, PAGE)).filter(
    (e) => isRelationType(e.type),
  );
  const picked = pickAsOf(edges, relationOf, asOf);
  return countSources ? withKnownSources(runner, ns, picked, asOf.known) : picked;
}

/**
 * Read the type of every relation version in the namespace, ended and scheduled ones included, decoding none.
 *
 * @param runner (Runner): graph runner.
 * @param ns (string): namespace.
 * @return (Set<string>): the types.
 */
export async function relationTypesEver(runner: Runner, ns: string): Promise<Set<string>> {
  const edges = await allEdges(runner, ns, { from_label: L_ENTITY, to_label: L_ENTITY }, PAGE);
  return new Set(edges.map((e) => e.type).filter(isRelationType));
}

/**
 * Report whether a source version stood replaced as the graph knew it at a cutoff.
 *
 * @param version (Props | undefined): the stored source version, or undefined for hand-added evidence.
 * @param known (Date): the knowledge cutoff.
 * @return (boolean): true when a replacement was written by then and not undone by then.
 */
function replacedBy(version: Props | undefined, known: Date): boolean {
  if (version === undefined) return false;
  return loadsStored<Array<Record<string, string | null>>>(version, "replacements_json", [], "array").some(
    (r) => knownBy(fromIso(r.known_at!), known) && !(r.until && knownBy(fromIso(r.until), known)),
  );
}

/**
 * Count distinct sources whose evidence was recorded by the knowledge cutoff from a version not replaced by then.
 *
 * @param runner (Runner): graph reader.
 * @param ns (string): namespace.
 * @param records (T[]): entities or relations to recount.
 * @param known (Date | null): knowledge cutoff, or null to keep the stored counts.
 * @return (Promise<T[]>): records with the source counts visible at the cutoff.
 */
export async function withKnownSources<T extends Entity | Relation>(
  runner: Runner,
  ns: string,
  records: T[],
  known: Date | null,
): Promise<T[]> {
  if (known === null || !records.length) return records;
  const rows = (
    await nodesWhere(
      runner,
      ns,
      L_EVIDENCE,
      "target_id",
      records.map((r) => r.id),
    )
  ).filter((row) => !isHand(row) && knownBy(fromIso(row.created_at), known));
  const versions = await evidenceVersions(runner, ns, rows);
  const sources = new Map<string, Set<string>>();
  for (const row of rows) {
    if (replacedBy(versions.get(row.source_version as string), known)) continue;
    const target = row.target_id as string;
    if (!sources.has(target)) sources.set(target, new Set());
    sources.get(target)!.add(row.source_id as string);
  }
  return records.map((r) => ({ ...r, source_count: sources.get(r.id)?.size ?? 0 }));
}

type HandSets = ReadonlyMap<number, ReadonlySet<string>>;

export type PropertyVersion = { properties: JsonObject; until: string; by_hand?: string[] };

export const MOVE_MARKS = [
  ["merge_to", "merge", L_MERGE],
  ["retype_to", "retype", L_ENTITY],
] as const;

/**
 * The marks of a merge or retype of an entity that has not finished, to write with it again.
 *
 * @param stored (Props): the entity as stored.
 * @return (Props): merge_to or retype_to, the id the entity moves to, move_id, the attempt, and moved_in, the attempt that wrote the entity at its new id.
 */
export function moveMarks(stored: Props): Props {
  const marks = [...MOVE_MARKS.map(([mark]) => mark), "move_id", "moved_in"];
  return Object.fromEntries(marks.filter((mark) => stored[mark]).map((mark) => [mark, stored[mark]]));
}

/**
 * Mark an entity with the move out of it that begins, or that a second run finishes.
 *
 * @param stored (Props): the entity as stored.
 * @param mark ("merge_to" | "retype_to"): the kind of move.
 * @param target (string): the id it moves to.
 * @return (Props & { move_id: string }): the entity to write; an unfinished run of the same move keeps its move_id.
 */
export function beginMove(stored: Props, mark: "merge_to" | "retype_to", target: string): Props & { move_id: string } {
  const same = stored[mark] === target ? (stored.move_id as string | null | undefined) : null;
  const move_id = same || randomBytes(8).toString("hex");
  return { ...stored, merge_to: null, retype_to: null, [mark]: target, move_id };
}

/**
 * The history_json field and manual mark to write with an entity, adding its stored properties when the write
 * replaces them.
 *
 * @param stored (Props | undefined): the entity as stored, or undefined when it is new.
 * @param properties (JsonObject | null): the properties written, or null to carry the history unchanged.
 * @param at (Date | null): when the write happens, which ends the stored properties.
 * @param byHand (boolean): no source states the properties written, so the entry they end names the changed ones.
 * @return (Props): history_json with each earlier set of properties and when it ended, manual when
 * entities.create made the entity, source_aliases_json as stored, and the marks of a move that has not finished, or
 * nothing.
 */
export function propertyHistory(
  stored: Props | undefined,
  properties: JsonObject | null = null,
  at: Date | null = null,
  byHand = false,
): Props {
  if (stored === undefined) return {};
  const history = loadsStored<PropertyVersion[]>(stored, "history_json", [], "array");
  const old = loadsStored<JsonObject>(stored, "properties_json", {}, "object");
  if (properties !== null && at !== null && !deepEqual(old, properties)) {
    const changed = Object.keys(properties).filter((k) => !Object.hasOwn(old, k) || !deepEqual(old[k], properties[k]));
    const wrote = byHand ? changed.sort(comparePy) : [];
    history.push({ properties: old, until: toIso(at)!, ...(wrote.length ? { by_hand: wrote } : {}) });
  }
  return {
    ...(history.length ? { history_json: dumps(history) } : {}),
    ...(stored.manual ? { manual: true } : {}),
    ...(stored.source_aliases_json ? { source_aliases_json: stored.source_aliases_json } : {}),
    ...moveMarks(stored),
  };
}

/**
 * The property values written by hand among the property sets an entity held.
 *
 * @param history (readonly PropertyVersion[]): the entity's decoded history_json.
 * @return (HandSets): the property keys by the place of their set, counted from the oldest.
 */
function handSets(history: readonly PropertyVersion[]): HandSets {
  return new Map(history.map((h, i) => [i + 1, new Set(h.by_hand)]));
}

/**
 * Refuse a move while another merge or retype out of one of its entities, or into one that leaves, is unfinished.
 *
 * A merge has moved nothing before its record is stored, nor a retype before its new entity is, and a reverted merge is over, so a mark left by any of those does not count. The record or entity must carry the move_id of the mark, so one that another call wrote does not count either.
 *
 * @param runner (Runner): graph runner.
 * @param ns (string): namespace.
 * @param stored (ReadonlyMap<string, Props>): the stored rows of the entities the move takes part in, by id.
 * @param moves (ReadonlyMap<string, readonly [string, string]>): each entity that leaves its id to the mark and target of its move.
 * @return (Promise<void>): nothing; throws ValidationError with code unfinished_move.
 */
export async function requireFinished(
  runner: Runner,
  ns: string,
  stored: ReadonlyMap<string, Props>,
  moves: ReadonlyMap<string, readonly [string, string]>,
): Promise<void> {
  const rows = [...stored.values()];
  for (const [mark] of MOVE_MARKS) rows.push(...(await nodesWhere(runner, ns, L_ENTITY, mark, [...moves.keys()])));
  for (const row of rows) {
    for (const [mark, kind, label] of MOVE_MARKS) {
      const [eid, target] = [idOf(row), row[mark] as string | null | undefined];
      const own = moves.get(eid);
      if (!target || (own?.[0] === mark && own[1] === target)) continue;
      const written = await runner.getNode(ns, label, kind === "merge" ? ids.entityMergeId(target, eid) : target);
      const attempt = written?.[kind === "merge" ? "move_id" : "moved_in"] ?? null;
      if (written !== null && attempt === (row.move_id ?? null) && !written.reverted_at) {
        throw new ValidationError(
          `entity ${pyRepr(eid)} has an unfinished ${kind} into ${pyRepr(target)}; run that ${kind} again to finish it first`,
          { code: "unfinished_move" },
        );
      }
    }
  }
}

/**
 * Give each entity the properties it held at asOf and the source count the graph knew by then.
 *
 * An edit takes effect when it is written, on both axes, so the properties shown are those stored at the earlier
 * of asOf.valid and asOf.known.
 *
 * @param runner (Runner): graph reader.
 * @param ns (string): namespace.
 * @param entities (Entity[]): the entities as stored now.
 * @param asOf (AsOf): the valid time, and the time the graph knew it by.
 * @return (Promise<Entity[]>): the entities as they stood at asOf, in the order given.
 */
export async function entitiesAsOf(runner: Runner, ns: string, entities: Entity[], asOf: AsOf): Promise<Entity[]> {
  if (!entities.length) return entities;
  const stored = await nodesById(
    runner,
    ns,
    L_ENTITY,
    entities.map((e) => e.id),
  );
  const out = entities.map((e) =>
    entityAt(e, loadsStored<PropertyVersion[]>(stored.get(e.id) ?? {}, "history_json", [], "array"), asOf),
  );
  return withKnownSources(runner, ns, out, asOf.known);
}

/**
 * Give an entity the properties it held at asOf, from its stored property history.
 *
 * @param entity (Entity): the entity as stored now.
 * @param history (PropertyVersion[]): its decoded history_json.
 * @param asOf (AsOf): the valid time, and the time the graph knew it by.
 * @return (Entity): the entity with the properties stored at the earlier of asOf.valid and asOf.known.
 */
export function entityAt(entity: Entity, history: PropertyVersion[], asOf: AsOf): Entity {
  const cutoff = asOf.known !== null && asOf.known < asOf.valid ? asOf.known : asOf.valid;
  const held = history.find((h) => fromIso(h.until)! > cutoff);
  return held === undefined ? entity : { ...entity, properties: held.properties };
}

/**
 * Read every preference as it stood at a point in time, or the current ones.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param asOf (AsOf | null): the valid time, and the time the graph knew it by, or null for the current versions.
 * @return (Preference[]): the preferences valid at asOf, in id order.
 */
export async function preferencesAsOf(runner: Runner, ns: string, asOf: AsOf | null): Promise<Preference[]> {
  const asked = explicit(asOf);
  if (asked === null) {
    const rows = await scan((skip, limit) => listPreferences(runner, ns, { skip, limit }), BATCH);
    return withScheduled(rows, asOf, "preference");
  }
  const edges = (await allEdges(runner, ns, { from_label: L_PROFILE, to_label: null }, PAGE)).filter((e) =>
    isPreferenceType(e.type),
  );
  return stancesAsOf(runner, ns, edges, asked);
}

/**
 * Warn that a write changed a certified relation, so its new revision is not certified.
 *
 * @param rid (string): the relation id.
 * @return (InsertWarning): the certified_dropped warning.
 */
function certifiedDropped(rid: string): InsertWarning {
  return insertWarning(
    "certified_dropped",
    `relation ${rid} was certified, but this write changed it, so its new revision is not`,
  );
}

/**
 * Warn about each deleted relation whose current version was certified, in id order.
 *
 * @param edges (Iterable<EdgeRow>): the newest edge row of each deleted relation.
 * @return (InsertWarning[]): one certified_deleted warning per certified relation.
 */
function certifiedDeleted(edges: Iterable<EdgeRow>): InsertWarning[] {
  return [...edges]
    .filter((e) => e.props.is_current && e.props.certified_at)
    .map((e) => idOf(e.props))
    .sort(comparePy)
    .map((rid) => insertWarning("certified_deleted", `relation ${rid} was certified, but this delete removed it`));
}

/**
 * Encode a relation version's certifications with the open one ended at a time, and a new one from then by someone.
 *
 * @param rel (Relation): the stored version.
 * @param at (Date): when the open certification ends, and the new one starts.
 * @param by (string | null): who certifies the version from then on, or null to leave it uncertified.
 * @param note (string | null): the reason stored with the new certification.
 * @return (Props): the version's certified_at, certified_by, and certifications_json, or none when no certification is open and none starts.
 */
function certifications(rel: Relation, at: Date, by: string | null = null, note: string | null = null): Props {
  if (rel.certified_at === null && by === null) return {};
  const history = rel.certifications.map((c) => ({
    by: c.by,
    at: toIso(c.at),
    until: toIso(c.until ?? at),
    note: c.note,
  }));
  if (by !== null) history.push({ by, at: toIso(at), until: null, note });
  return { certified_at: by === null ? null : toIso(at), certified_by: by, certifications_json: dumps(history) };
}

/**
 * Encode the certifications an inserted relation starts with; the last one is in force when it has no until.
 *
 * @param rel (ParsedRelationInput): the inserted relation.
 * @return (Props): the version's certified_at, certified_by, and certifications_json, or none without certifications.
 */
function insertedCertifications(rel: ParsedRelationInput): Props {
  const given = rel.certifications ?? [];
  const last = given.at(-1);
  if (last === undefined) return {};
  const held = last.until === null;
  const history = given.map((c) => ({ by: c.by, at: toIso(c.at), until: toIso(c.until), note: c.note }));
  return {
    certified_at: held ? toIso(last.at) : null,
    certified_by: held ? last.by : null,
    certifications_json: dumps(history),
  };
}

/**
 * Read the version a certification marks: the current one, else the newest while its retirement is ahead.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rid (string): the relation id.
 * @return (Promise<EdgeRow | null>): the edge row, or null.
 */
async function certifiable(runner: Runner, ns: string, rid: string): Promise<EdgeRow | null> {
  const edge = await runner.getCurrentEdge(ns, rid);
  if (edge !== null) return edge;
  const newest = newestEdge(await typedEdgeVersions(runner, ns, rid, isRelationType));
  const ended = newest === null ? null : relationOf(newest).invalidated_at;
  return ended !== null && epochMicros(ended) > epochMicros(now()) ? newest : null;
}

/**
 * Read the version default reads show of a relation or preference whose stored current version takes effect later.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param current (Relation | Preference): the stored current version.
 * @return (Promise<EdgeRow | null>): the edge row of the version valid now, or null when that is the stored one or there is none.
 */
async function validNow(runner: Runner, ns: string, current: Relation | Preference): Promise<EdgeRow | null> {
  const at = now();
  if (epochMicros(effectiveTime(current)) <= epochMicros(at)) return null;
  const preference = "stance" in current;
  const edges = await typedEdgeVersions(runner, ns, current.id, preference ? isPreferenceType : isRelationType);
  const decode: (e: EdgeRow) => Relation | Preference = preference ? preferenceOf : relationOf;
  const shown = versionAsOf(edges.map(decode), { valid: at, known: null });
  if (shown === null || shown.revision === current.revision) return null;
  return edges.find((e) => revisionOf(e) === shown.revision)!;
}

/**
 * Mark the current version of a relation as verified by someone, in place, or clear the mark when by is null.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rid (string): the relation id.
 * @param by (string | null): who verified it, or null to remove the certification.
 * @param at (Date): when it was certified.
 * @param mode (string): the endpoint contradiction mode.
 * @param caps (ReadonlyMap<string, RelationCap> | null | undefined): schema endpoint limits.
 * @param note (string | null): the reason stored with the certification.
 * @return (Relation): the stored version after certification and settlement.
 */
export async function certifyRelation(
  runner: Runner,
  ns: string,
  rid: string,
  by: string | null,
  at: Date,
  mode: string = "off",
  caps?: ReadonlyMap<string, RelationCap> | null,
  note: string | null = null,
): Promise<Relation> {
  requireStr("relation id", rid, "id");
  if (by !== null && (typeof by !== "string" || !pyStrip(by))) {
    throw new ValidationError("by must be a non-empty string", { field: "by" });
  }
  if (by !== null && hasSurrogate(by)) {
    throw new ValidationError("by cannot contain unpaired surrogate characters", { field: "by" });
  }
  if (note !== null && (typeof note !== "string" || !pyStrip(note))) {
    throw new ValidationError("note must be a non-empty string", { field: "note" });
  }
  if (note !== null && hasControl(note, true)) {
    throw new ValidationError("note cannot contain control or surrogate characters", { field: "note" });
  }
  let edge = await certifiable(runner, ns, rid);
  if (edge !== null) {
    for (const eid of relationLockIds(caps, [[edge.type, edge.from_id, edge.to_id]])) {
      await runner.lockNode(ns, L_ENTITY, eid);
    }
    edge = await certifiable(runner, ns, rid);
  }
  if (edge === null || !isRelationType(edge.type)) {
    const newest = await newestRelation(runner, ns, rid);
    if (newest === null) throw new NotFoundError("Relation", rid, undefined, { namespace: ns });
    throw new ValidationError(`${invalidatedNote(newest)}; only a current relation can be certified`, {
      code: "relation_invalidated",
    });
  }
  const shown = await validNow(runner, ns, relationOf(edge));
  const rows: EdgeWrite[] = [];
  for (const row of shown === null ? [edge] : [edge, shown]) {
    const was = relationOf(row);
    if (was.certified_by === by && (note === null || note === was.certifications.at(-1)!.note)) continue;
    row.props = { ...row.props, ...certifications(was, at, by, note) };
    rows.push([row.type, row.from_id, row.to_id, row.props]);
  }
  if (rows.length) {
    precheckEdges(runner, ns, L_ENTITY, L_ENTITY, rows);
    await runner.createEdges(ns, L_ENTITY, L_ENTITY, rows);
  }
  let rel = relationOf(shown ?? edge);
  if (by === null && mode !== "off" && caps?.size) {
    const warnings = await settleUncertified(runner, ns, rel, caps, at, mode);
    warnSchema(warnings);
    rel = (await newestRelation(runner, ns, rid))!;
  }
  if (rows.length) rel.outcome = "updated";
  return rel;
}

/**
 * Read, under its lock, the revision of a relation or preference that a correction rewrites.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param id (string): the relation or preference id.
 * @param kind ("relation" | "preference"): the record kind.
 * @param eventTime (unknown): when the revision really took effect.
 * @param revision (number | null): the revision to correct, or null for the current one.
 * @return ([Date, Relation | Preference, EdgeRow]): the new event time, the current version, and the target's edge row; throws ValidationError for a missing time, a retired record, an unknown revision, or a time at or after the next revision's start or the target's end.
 */
async function revisionToCorrect(
  runner: Runner,
  ns: string,
  id: string,
  kind: "relation" | "preference",
  eventTime: unknown,
  revision: number | null,
): Promise<[Date, Relation | Preference, EdgeRow]> {
  const when = parseTime(eventTime, "event_time");
  if (when === null) {
    throw new ValidationError(`correcting ${kind} ${id} needs event_time, the time the revision really took effect`, {
      field: "event_time",
    });
  }
  if (revision !== null) requireInt("revision", revision);
  const keep = kind === "relation" ? isRelationType : isPreferenceType;
  const versionOf = (e: EdgeRow): Relation | Preference => (kind === "relation" ? relationOf(e) : preferenceOf(e));
  let current: Relation | Preference;
  try {
    current =
      kind === "relation"
        ? await lockCurrent(runner, ns, id, kind, getRelationCurrent, newestRelation, (r) => [L_ENTITY, r.from_entity])
        : await lockCurrent(runner, ns, id, kind, getPreference, newestPreference, (p) => [L_PROFILE, p.profile_id]);
  } catch (e) {
    if (!(e instanceof ValidationError) || e.code !== `${kind}_invalidated`) throw e;
    const newest = versionOf(newestEdge(await typedEdgeVersions(runner, ns, id, keep))!);
    const by = newest.invalidated_by
      ? newestEdge(await typedEdgeVersions(runner, ns, newest.invalidated_by, keep))
      : null;
    if (by === null) throw e;
    if (kind === "relation") await runner.lockNode(ns, L_ENTITY, (newest as Relation).from_entity);
    else await runner.lockNode(ns, L_PROFILE, (newest as Preference).profile_id);
    if (
      versionOf(by).invalidated_by !== id &&
      !(kind === "preference" && (await pendingPreferenceCorrection(runner, ns, newest as Preference, when, revision)))
    ) {
      throw e;
    }
    current = newest;
  }
  const target = revision ?? current.revision;
  const edges = new Map((await typedEdgeVersions(runner, ns, id, keep)).map((e) => [revisionOf(e), e]));
  const edge = edges.get(target);
  if (edge === undefined) {
    throw new ValidationError(
      `${kind} ${id} has no revision ${target}; its revisions run from ${Math.min(...edges.keys())} to ${Math.max(...edges.keys())}`,
      { field: "revision" },
    );
  }
  const was = versionOf(edge);
  if (toIso(was.event_time) !== toIso(when)) {
    const limits: [Date, string][] = [...edges]
      .filter(([r]) => r > target)
      .map(([r, e]) => [effectiveTime(versionOf(e)), `revision ${r} starts`]);
    if (was.invalidated_at) limits.push([was.invalidated_at, "it ends"]);
    const [limit, reason] = limits.reduce<[Date, string] | [null, string]>(
      (best, next) => (best[0] === null || epochMicros(next[0]) < epochMicros(best[0]) ? next : best),
      [null, ""],
    );
    if (limit !== null && epochMicros(when) >= epochMicros(limit)) {
      throw new ValidationError(
        `${kind} ${id} revision ${target} cannot start at ${toIso(when)}; it must start before ${toIso(limit)}, when ${reason}`,
        { field: "event_time" },
      );
    }
  }
  return [when, current, edge];
}

/**
 * Rewrite a version's event time in place, keeping the old one in its corrections.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param edge (EdgeRow): the version's edge row, updated in place.
 * @param was (Relation | Preference): the version before the correction.
 * @param when (Date): the new event time.
 * @param fromLabel (string): the label of the edge's source node.
 * @return (Date): when the correction was written.
 */
async function writeCorrection(
  runner: Runner,
  ns: string,
  edge: EdgeRow,
  was: Relation | Preference,
  when: Date,
  fromLabel: string,
): Promise<Date> {
  const at = now();
  const history = was.corrections.map((c) => ({ event_time: toIso(c.event_time), at: toIso(c.at) }));
  history.push({ event_time: toIso(was.event_time), at: toIso(at) });
  edge.props = { ...edge.props, event_time: toIso(when), corrections_json: dumps(history) };
  const row: EdgeWrite = [edge.type, edge.from_id, edge.to_id, edge.props];
  precheckEdges(runner, ns, fromLabel, L_ENTITY, [row]);
  await schedule(runner, ns, [edge.props]);
  await runner.createEdges(ns, fromLabel, L_ENTITY, [row]);
  return at;
}

/**
 * Turn the record of a relation's hand write into the record of an ended one, before the relation is retired.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rid (string): the relation id.
 * @param at (Date): the end.
 * @return (Promise<void>): nothing.
 */
async function endHand(runner: Runner, ns: string, rid: string, at: Date): Promise<void> {
  const [old, id] = [handId(rid), handId(rid, ENDED)];
  const rows = await nodesById(runner, ns, L_EVIDENCE, [old, id]);
  const hand = rows.get(old);
  if (hand === undefined) return;
  const row: Props = { ...hand, id, source_version: ENDED.source_version, ended_at: toIso(at) };
  const was = rows.get(id);
  if (was !== undefined) {
    row.via = dedupList([...evidenceVia(was), ...evidenceVia(hand)]);
    Object.assign(row, valuesProps(addValues(evidenceValues(was), evidenceValues(hand))));
  }
  await runner.upsertNode(ns, L_EVIDENCE, id, row);
  await runner.deleteNodes(ns, L_EVIDENCE, [old]);
}

/**
 * Retire the current version of a relation at a time, with nothing replacing it, keeping its history.
 *
 * @param runner (Runner): graph runner.
 * @param ns (string): namespace.
 * @param rid (string): relation id.
 * @param at (unknown): when the relation stopped being true, or null for now.
 * @param evidence (Evidence[] | null): evidence for the end, recorded on the relation as update records it.
 * @return (Relation): the ended version; throws ValidationError for a retired relation or a time at or before its start.
 */
export async function endRelation(
  runner: Runner,
  ns: string,
  rid: string,
  at: unknown = null,
  evidence: readonly Evidence[] | null = null,
): Promise<Relation> {
  const known = now();
  const when = parseTime(at, "at") ?? known;
  const current = await lockCurrent(runner, ns, rid, "relation", getRelationCurrent, newestRelation, (r) => [
    L_ENTITY,
    r.from_entity,
  ]);
  const start = current.event_time ?? current.created_at;
  if (epochMicros(when) <= epochMicros(start)) {
    throw new ValidationError(`relation ${rid} took effect at ${jsonIso(start)}, so it can only end after that`, {
      field: "at",
    });
  }
  const newest = newestEdge(await typedEdgeVersions(runner, ns, rid, isRelationType))!;
  const cited = (evidence ?? []).map((ev) => [rid, ev] as const);
  const storedProps = new Map([[rid, newest.props]]);
  const [planned, counts] = await planEvidence(runner, ns, cited, new Set(), { storedProps });
  const count = counts.get(rid);
  const edge = count === undefined ? newest : { ...newest, props: { ...newest.props, source_count: count } };
  const records = await writeHand(runner, ns, planned, known);
  await endHand(runner, ns, rid, when);
  const { invalidated_by: retiredBy, invalidated_at: retiredAt } = current;
  let ended: Relation;
  if (retiredBy !== null && !bySource(retiredBy) && retiredAt !== null && epochMicros(retiredAt) < epochMicros(when)) {
    const explicit = retiredEdge(edge, null, when, known);
    const bounded = retiredEdge(explicit, retiredBy, retiredAt, known);
    const rows: EdgeWrite[] = [explicit, bounded].map((e) => [e.type, e.from_id, e.to_id, e.props]);
    precheckEdges(runner, ns, L_ENTITY, L_ENTITY, rows);
    await schedule(
      runner,
      ns,
      rows.map((row) => row[3]),
    );
    await runner.createEdges(ns, L_ENTITY, L_ENTITY, rows);
    ended = relationOf(bounded);
  } else {
    ended = (await retireRelations(runner, ns, [[edge, null, when]], known))[0]!;
  }
  await writeEvidence(runner, ns, records, known);
  return ended;
}

/**
 * Move when a revision of a relation took effect, in place, settling its max_count endpoints again under supersede.
 *
 * The old event time stays in the revision's corrections, so a read with known_at before the correction still sees
 * it. Unlike updateRelation, which adds a revision that takes effect later, the corrected revision no longer answers
 * for the time between its old and new start, and the relations it retired are retired from the new start instead.
 * The same time again settles without rewriting, which finishes a correction an auto-commit store left half written.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rid (string): the relation id.
 * @param eventTime (unknown): when the revision really took effect.
 * @param revision (number | null): the revision to correct, or null for the current one.
 * @param options (ContradictionOptions): "supersede" settles the endpoints again; any other mode leaves them as they are.
 * @return (CorrectedRelation): the corrected revision as stored after settling, and the ids of the relations whose validity changed; throws ValidationError for a retired relation or an unknown revision.
 */
export async function correctRelation(
  runner: Runner,
  ns: string,
  rid: string,
  eventTime: unknown,
  revision: number | null = null,
  options: ContradictionOptions = {},
): Promise<CorrectedRelation> {
  const [when, current, edge] = await revisionToCorrect(runner, ns, rid, "relation", eventTime, revision);
  const was = relationOf(edge);
  const same = toIso(was.event_time) === toIso(when);
  const ends = [edge.type, edge.from_id, edge.to_id] as const;
  const caps = options.caps ?? new Map<string, RelationCap>();
  const settle = options.contradiction === "supersede" && capSlots(caps, ...ends).length > 0;
  if (same && !settle) return { relation: was, changed: [] };
  const validity = async (): Promise<Map<string, string>> => {
    const found = settle ? await endpointEdges(runner, ns, caps, [ends]) : new Map<string, EdgeRow>();
    return new Map(
      [...found].map(([k, e]) => [k, JSON.stringify([Boolean(e.props.is_current), e.props.invalidated_at ?? null])]),
    );
  };
  for (const eid of relationLockIds(settle ? caps : null, [ends])) await runner.lockNode(ns, L_ENTITY, eid);
  const before = await validity();
  const at = same ? now() : await writeCorrection(runner, ns, edge, was, when, L_ENTITY);
  if (settle) await resettleEndpoints(runner, ns, [edge], caps, at);
  if (same && settle) await settleUncertified(runner, ns, current as Relation, caps, at);
  const after = await validity();
  const changed = [...new Set([...before.keys(), ...after.keys()])]
    .filter((k) => before.get(k) !== after.get(k))
    .sort(comparePy);
  const fresh = (await typedEdgeVersions(runner, ns, rid, isRelationType)).find((e) => revisionOf(e) === was.revision)!;
  return { relation: relationOf(fresh), changed };
}

/**
 * Move when a revision of a preference took effect, in place, settling again the opposite stance it retired.
 *
 * The old event time stays in the revision's corrections, as correctRelation keeps it. When any revision moves, the opposite stance this preference retired is retired from the new start of its stretch instead, or comes back as current, retiring this one, when it now took effect later. The same time again settles without rewriting, which finishes a correction an auto-commit store left half written.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param pid (string): the preference id.
 * @param eventTime (unknown): when the revision really took effect.
 * @param revision (number | null): the revision to correct, or null for the current one.
 * @return (CorrectedPreference): the corrected revision as stored after settling, and the ids of the preferences whose validity changed; throws ValidationError for a retired preference or an unknown revision.
 */
export async function correctPreference(
  runner: Runner,
  ns: string,
  pid: string,
  eventTime: unknown,
  revision: number | null = null,
): Promise<CorrectedPreference> {
  const [when, , edge] = await revisionToCorrect(runner, ns, pid, "preference", eventTime, revision);
  const was = preferenceOf(edge);
  const same = toIso(was.event_time) === toIso(when);
  const at = same ? now() : await writeCorrection(runner, ns, edge, was, when, L_PROFILE);
  const groups = await oppositePreferenceVersions(runner, ns, was);
  if (!groups.size) return { preference: preferenceOf(edge), changed: [] };
  const versions = await typedEdgeVersions(runner, ns, pid, isPreferenceType);
  const newest = newestEdge(versions)!;
  const start = runStart(versions.map(preferenceOf));
  const rows = preferenceCorrectionRows(groups, newest, start, at);
  if (!rows.length) return { preference: preferenceOf(edge), changed: [] };
  const changed = [...new Set(rows.map((e) => idOf(e.props)))].sort(comparePy);
  const written = rows.map((e): EdgeWrite => [e.type, e.from_id, e.to_id, e.props]);
  precheckEdges(runner, ns, L_PROFILE, L_ENTITY, written);
  await schedule(
    runner,
    ns,
    written.map(([, , , props]) => props),
  );
  await runner.createEdges(ns, L_PROFILE, L_ENTITY, written);
  const shown = rows.find((e) => e.props.id === pid && revisionOf(e) === was.revision) ?? edge;
  return { preference: preferenceOf(shown), changed };
}

/**
 * Find versions of the opposite stance of the same subject, key and value, regardless of id.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param pref (Preference): the corrected preference.
 * @return (Map<string, EdgeRow[]>): opposite preference versions grouped by stored id.
 */
async function oppositePreferenceVersions(
  runner: Runner,
  ns: string,
  pref: Preference,
): Promise<Map<string, EdgeRow[]>> {
  const opposite = STANCES.find((s) => s !== pref.stance)!;
  const groups = new Map<string, EdgeRow[]>();
  const edges = await allEdges(runner, ns, {
    from_label: L_PROFILE,
    to_label: L_ENTITY,
    type: preferenceEdgeType(opposite),
    from_id: pref.profile_id,
    to_id: pref.value_entity,
    equals: { subject_entity: pref.subject_entity, key: pref.key },
  });
  for (const rivalEdge of edges) {
    const id = idOf(rivalEdge.props);
    const group = groups.get(id);
    if (group === undefined) groups.set(id, [rivalEdge]);
    else group.push(rivalEdge);
  }
  return groups;
}

/**
 * Check whether the same correction still needs to settle an opposite preference after an interrupted write.
 *
 * @param runner (Runner): graph runner, with the preference's profile locked.
 * @param ns (string): the namespace.
 * @param pref (Preference): the newest, already retired preference.
 * @param when (Date): the requested event time.
 * @param revision (number | null): the revision to correct or null for the newest.
 * @return (boolean): true only if the requested time is already written and further settlement is needed.
 */
async function pendingPreferenceCorrection(
  runner: Runner,
  ns: string,
  pref: Preference,
  when: Date,
  revision: number | null,
): Promise<boolean> {
  const versions = await typedEdgeVersions(runner, ns, pref.id, isPreferenceType);
  const target = versions.find((e) => revisionOf(e) === (revision ?? pref.revision));
  if (!target || toIso(preferenceOf(target).event_time) !== toIso(when)) return false;
  const groups = await oppositePreferenceVersions(runner, ns, pref);
  const invalidator = groups.get(pref.invalidated_by ?? "");
  if (!invalidator) return false;
  const rival = preferenceOf(newestEdge(invalidator)!);
  if (
    !rival.is_current ||
    toIso(rival.created_at) !== toIso(pref.invalidated_known_at) ||
    !invalidator.some((e) => revisionOf(e) === rival.revision - 1 && e.props.invalidated_by === pref.id)
  ) {
    return false;
  }
  const newest = newestEdge(versions)!;
  const start = runStart(versions.map(preferenceOf));
  return preferenceCorrectionRows(groups, newest, start, now()).length > 0;
}

/**
 * Resettle the opposite preferences affected by a corrected start, using their stored ids.
 *
 * @param groups (Map<string, EdgeRow[]>): opposite preference versions grouped by stored id.
 * @param newest (EdgeRow): newest edge of the corrected preference.
 * @param start (Date): start of its current stretch.
 * @param at (Date): when the correction was written.
 * @return (EdgeRow[]): changed edge rows, with the corrected preference retired at most once.
 */
function preferenceCorrectionRows(groups: Map<string, EdgeRow[]>, newest: EdgeRow, start: Date, at: Date): EdgeRow[] {
  const pid = idOf(newest.props);
  const rows: EdgeRow[] = [];
  const resumed: [Date, string][] = [];
  let restored = false;
  for (const rivalId of [...groups.keys()].sort(comparePy)) {
    const rivals = groups.get(rivalId)!;
    const rivalEdge = newestEdge(rivals)!;
    const rival = preferenceOf(rivalEdge);
    const effective = effectiveTime(rival);
    if (rival.is_current) {
      const revived = rivals.some((e) => revisionOf(e) === rival.revision - 1 && e.props.invalidated_by === pid);
      if (revived && epochMicros(start) <= epochMicros(effective)) resumed.push([effective, rivalId]);
    } else if (rival.invalidated_by === pid) {
      if (epochMicros(start) > epochMicros(effective)) {
        if (!rival.invalidated_at || epochMicros(rival.invalidated_at) !== epochMicros(start)) {
          rows.push(retiredEdge(rivalEdge, pid, start, at));
        }
      } else {
        const back = {
          ...rivalEdge.props,
          invalidated_at: null,
          invalidated_by: null,
          invalidated_known_at: null,
          is_current: true,
          revision: rival.revision + 1,
          created_at: toIso(at),
          event_time: toIso(effective),
        };
        rows.push({ ...rivalEdge, props: back });
        resumed.push([effective, rivalId]);
        restored = true;
      }
    }
  }
  if (resumed.length && (restored || newest.props.is_current)) {
    resumed.sort((a, b) => epochMicros(a[0]) - epochMicros(b[0]) || comparePy(a[1], b[1]));
    const [effective, rivalId] = resumed[0]!;
    if (
      newest.props.invalidated_by !== rivalId ||
      newest.props.invalidated_at !== toIso(effective) ||
      !preferenceOf(newestEdge(groups.get(rivalId)!)!).is_current
    ) {
      rows.push(retiredEdge(newest, rivalId, effective, at));
    }
  }
  return rows;
}

export const versionsOf = (runner: Runner, ns: string, sourceId: string): Promise<Props[]> =>
  runner.childNodes(ns, L_SOURCE, ids.sourceNodeId(sourceId), R_HAS_VERSION, L_SOURCE_VERSION);

/**
 * List the entities and relations that have evidence from any version of a source not replaced, or left
 * unfinished by a stopped code.index.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string): the source id.
 * @param only (string | null): a version of the source, to list only the targets no other unreplaced version supports.
 * @return (Set<string>): the evidence target ids.
 */
export async function sourceTargets(
  runner: Runner,
  ns: string,
  sourceId: string,
  only: string | null = null,
): Promise<Set<string>> {
  const versions = await versionsOf(runner, ns, sourceId);
  const replaced = new Set(versions.filter((row) => !retirable(row)).map((row) => row.id as string));
  const listed = await scan(nodeListing(runner, ns, L_EVIDENCE, { equals: { source_id: sourceId } }), BATCH);
  const rows = listed.filter((row) => !replaced.has(row.source_version as string));
  if (only === null) return new Set(rows.map((row) => row.target_id as string));
  const others = new Set(rows.filter((row) => row.source_version !== only).map((row) => row.target_id as string));
  return new Set(
    rows
      .filter((row) => row.source_version === only && !others.has(row.target_id as string))
      .map((row) => row.target_id as string),
  );
}

/**
 * List the relations and preferences a source states again after its current versions stopped stating them.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string | null): the source whose text is replaced, or null for none.
 * @param prior (ReadonlySet<string>): the ids the source's current versions support, from sourceTargets.
 * @param facts (ParsedExtraction): the facts the source's new text states.
 * @param saidAt (Date | null): when a text written late was saved; later evidence is of a stopped run of it, and a version that this save did not bring back, or that it replaced, stated its facts all along.
 * @return (Set<string>): the ids whose evidence from the source is all from replaced versions.
 */
export async function returnedTargets(
  runner: Runner,
  ns: string,
  sourceId: string | null,
  prior: ReadonlySet<string>,
  facts: ParsedExtraction,
  saidAt: Date | null = null,
): Promise<Set<string>> {
  if (sourceId === null) return new Set();
  const stated = new Set([
    ...facts.relations.map((r) => r.id || ids.relationId(r.from_entity, r.type, r.to_entity)),
    ...facts.preferences.map((p) => p.id || ids.preferenceId(p.subject_entity, p.stance, p.key, p.value_entity)),
  ]);
  const dropped = [...stated].filter((id) => !prior.has(id)).sort(comparePy);
  const rows = await nodesWhere(runner, ns, L_EVIDENCE, "target_id", dropped, { source_id: sourceId });
  const said = rows.filter((row) => saidAt === null || epochMicros(fromIso(row.created_at)!) < epochMicros(saidAt));
  const found = new Set(said.map((row) => row.target_id as string));
  if (saidAt === null) return found;
  const kept = new Set<string>();
  const versions = await evidenceVersions(runner, ns, said);
  const unbuilt = await unbuiltTexts(runner, ns, versions.values(), saidAt);
  for (const [id, version] of versions) {
    const history = replacementsOf(version);
    const by = version.replaced_by as string | null | undefined;
    const ended = by && !unbuilt.has(by) && history.at(-1)!.known_at !== toIso(saidAt);
    if (!ended && !history.some((r) => r.until === toIso(saidAt))) kept.add(id);
  }
  for (const row of said) if (kept.has(row.source_version as string)) found.delete(row.target_id as string);
  return found;
}

/**
 * List the facts that come back when a replaced version of a source is saved again.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string | null): the source that saves the text, or null for none.
 * @param version (string | null): the recorded version of the text, or null without a source.
 * @param facts (ParsedExtraction): the facts the text states.
 * @return (Promise<Set<string>>): what returnedTargets lists, or nothing when the version is not a replaced one.
 */
export async function resavedTargets(
  runner: Runner,
  ns: string,
  sourceId: string | null,
  version: string | null,
  facts: ParsedExtraction,
): Promise<Set<string>> {
  const row = version === null ? null : await runner.getNode(ns, L_SOURCE_VERSION, version);
  if (sourceId === null || row === null || (row.replaced_by ?? null) === null) return new Set();
  const prior = await sourceTargets(runner, ns, sourceId);
  return returnedTargets(runner, ns, sourceId, prior, facts);
}

/**
 * Report whether a source with no stored evidence was never recorded, and states only entities and relations.
 *
 * Such a source has no version to replace and no fact that comes back, and nothing its insert reads after its first write depends on that write, so a store that can hold the writes commits them together.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string | null): the source, or null for none.
 * @param facts (ParsedExtraction): the facts the source states.
 * @param warnings (readonly InsertWarning[]): what extraction reported; an incomplete source is not first stated.
 * @return (Promise<boolean>): true for a source this insert writes for the first time.
 */
export async function firstStatement(
  runner: Runner,
  ns: string,
  sourceId: string | null,
  facts: ParsedExtraction,
  warnings: readonly InsertWarning[],
): Promise<boolean> {
  if (sourceId === null || warnings.length || facts.preferences.length || facts.decisions.length) return false;
  if (await runner.nodeExists(ns, L_SOURCE, ids.sourceNodeId(sourceId))) return false;
  runner.holdWrites?.();
  return true;
}

/**
 * Tell whether a stored source version still waits for its facts.
 *
 * The mark counts only with the incomplete mark, which every insert of the text clears, so facts that an older version
 * of SelfGraph wrote end the wait too.
 *
 * @param row (Props | null | undefined): the version row, or null when absent.
 * @return (boolean): true for a version saved with facts "later" that nothing has written the facts of, or whose extraction failed.
 */
export function waits(row: Props | null | undefined): boolean {
  return (row?.facts_state ?? null) !== null && Boolean(row?.incomplete);
}

/**
 * Tell whether a part of the last extraction of a stored source version failed, so the next one finishes it.
 *
 * @param row (Props | null): the version row, or null when absent.
 * @return (boolean): false for a complete version, and for one that only waits for its first extraction.
 */
export function failedInPart(row: Props | null): boolean {
  if (row === null || !row.incomplete) return false;
  return row.facts_state !== "waiting" || Boolean(loadsStored<{ partial?: boolean }>(row, "facts_json", {}).partial);
}

/**
 * When a text was saved whose facts are written only now.
 *
 * @param row (Props | null): the stored version of the text, or null when it is new.
 * @param current (readonly string[]): the ids of the source's current versions.
 * @param saving (boolean): this write saves the text without its facts.
 * @return (Date | null): the save time, or null for a text that does not wait for its facts.
 */
export function savedAt(row: Props | null, current: readonly string[], saving = false): Date | null {
  if (saving) return null;
  return row !== null && current.includes(row.id as string) && waits(row) ? fromIso(row.facts_since as string) : null;
}

/**
 * Take the waiting mark off source versions, leaving no key of it behind.
 *
 * A null removes a property from a store that merges what it is given, and leaving the key out removes it from one
 * that replaces the whole node, so each version is written both ways.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rows (Props[]): the version rows.
 */
export async function clearMarks(runner: Runner, ns: string, rows: Props[]): Promise<void> {
  const keys = ["incomplete", "unfinished", "facts_state", "facts_since", "facts_json"];
  const write = (marked: (row: Props) => Props) =>
    runner.upsertNodes(
      ns,
      L_SOURCE_VERSION,
      rows.map((row) => [row.id as string, marked(row)]),
    );
  await write((row) => ({ ...row, ...Object.fromEntries(keys.map((key) => [key, null])) }));
  await write((row) => Object.fromEntries(Object.entries(row).filter(([key]) => !keys.includes(key))));
}

/**
 * List the current source versions saved without their facts, whose facts still wait or failed, oldest save first.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @return (Props[]): the version rows, by save time and then id.
 */
export async function waitingVersions(runner: Runner, ns: string): Promise<Props[]> {
  const any_of = { facts_state: ["waiting", "failed"] };
  const listed = await scan(nodeListing(runner, ns, L_SOURCE_VERSION, { any_of }), BATCH);
  const rows = listed.filter((row) => waits(row) && (row.replaced_by ?? null) === null);
  const key = (row: Props) => [row.facts_since as string, row.id as string] as const;
  return rows.sort((a, b) => comparePy(key(a)[0], key(b)[0]) || comparePy(key(a)[1], key(b)[1]));
}

/**
 * List the linked versions of a source that no other version replaced, oldest first.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string): the source id.
 * @return (string[]): the version ids, by creation time and then id.
 */
export async function currentVersions(runner: Runner, ns: string, sourceId: string): Promise<string[]> {
  return unreplaced(await versionsOf(runner, ns, sourceId));
}

/**
 * List the sources a stopped insert left part way: one of their versions is marked unfinished, or one is neither linked nor replaced beside another that is not replaced. Texts added to one source are all linked, so they do not count.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceIds (string[]): the source ids.
 * @return (Set<string>): the ids of those sources.
 */
export async function stoppedSources(runner: Runner, ns: string, sourceIds: string[]): Promise<Set<string>> {
  const stopped = new Set<string>();
  const live = new Map<string, string[]>();
  for (const row of await nodesWhere(runner, ns, L_SOURCE_VERSION, "source_id", sourceIds)) {
    const id = String(row.source_id);
    if (row.unfinished) stopped.add(id);
    if ((row.replaced_by ?? null) === null) live.set(id, [...(live.get(id) ?? []), idOf(row)]);
  }
  const loose = new Map<string, string>();
  for (const [id, versions] of live)
    if (versions.length > 1 && !stopped.has(id)) for (const version of versions) loose.set(version, id);
  for (const to_in of batches([...loose.keys()])) {
    const ends = { from_label: L_SOURCE, to_label: L_SOURCE_VERSION, type: R_HAS_VERSION, to_in };
    for (const edge of await allEdges(runner, ns, ends)) loose.delete(edge.to_id);
  }
  for (const id of loose.values()) stopped.add(id);
  return stopped;
}

/**
 * Read the linked version of each of many sources that has exactly one no other version replaced.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceIds (readonly string[]): the source ids.
 * @return (Map<string, Props>): the version node of each such source, by source id.
 */
export async function onlyCurrentVersions(
  runner: Runner,
  ns: string,
  sourceIds: readonly string[],
): Promise<Map<string, Props>> {
  const parents = sourceIds.map(ids.sourceNodeId);
  const found = await childrenOf(runner, ns, L_SOURCE, parents, R_HAS_VERSION, L_SOURCE_VERSION);
  const only = new Map<string, Props>();
  for (const [index, sourceId] of sourceIds.entries()) {
    const current = (found.get(parents[index]!) ?? []).filter((row) => (row.replaced_by ?? null) === null);
    if (current.length === 1) only.set(sourceId, current[0]!);
  }
  return only;
}

/**
 * The event time an undated write of a stored relation keeps from it.
 *
 * @param prev (Relation): the stored version.
 * @param contradiction (string | undefined): the contradiction mode.
 * @param returns (boolean): the source states it again after dropping it, so a start before its retirement is not kept.
 * @param createdAt (Date): the write's timestamp.
 * @return (Date | null): the event time, or null to start at the write.
 */
function inheritedStart(
  prev: Relation,
  contradiction: string | undefined,
  returns: boolean,
  createdAt: Date,
): Date | null {
  if (prev.invalidated_at != null && contradiction !== "supersede") return null;
  return returns && !reasserts(prev, prev.event_time ?? createdAt) ? null : prev.event_time;
}

/** List every version node of a source, linked or left unlinked by a failed insert. */
const versionNodes = (runner: Runner, ns: string, sourceId: string): Promise<Props[]> =>
  scan(nodeListing(runner, ns, L_SOURCE_VERSION, { equals: { source_id: sourceId } }), BATCH);

/** Report whether a source version still has facts to retire: none replaced it, or a stopped code.index left it unfinished. */
export const retirable = (row: Props): boolean => (row.replaced_by ?? null) === null || Boolean(row.unfinished);

/** Take the mark of a stopped code.index off a version row, unchanged without the mark. */
export const finished = (row: Props): Props => (row.unfinished ? { ...row, unfinished: null } : row);

/** Keep the version ids no other version replaced, oldest first, by creation time and then id. */
export const unreplaced = (rows: readonly Props[]): string[] =>
  rows
    .filter((row) => (row.replaced_by ?? null) === null)
    .sort(
      (a, b) => comparePy(a.created_at as string, b.created_at as string) || comparePy(a.id as string, b.id as string),
    )
    .map((row) => row.id as string);

/**
 * List the entities with evidence only from replaced source versions and no current relation, as a removed file's.
 *
 * An entity with no evidence, such as one written by hand, is never retired. Reading an entity's evidence stops at
 * its first record from a version not replaced, so an entity named by many sources costs about one page; the read
 * resumes after the last record id, so no record is read twice.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param entityIds (readonly string[]): the entity ids to judge.
 * @return (Set<string>): the retired entity ids.
 */
export async function retiredEntities(runner: Runner, ns: string, entityIds: readonly string[]): Promise<Set<string>> {
  const held = new Set<string>();
  const live = new Set<string>();
  const replaced = new Map<string, boolean>();
  for (const batch of batches(dedupList(entityIds))) {
    let open = batch;
    let after: string | null = null;
    while (open.length) {
      const rows = await runner.matchNodes(ns, L_EVIDENCE, {
        any_of: { target_id: open },
        limit: LIVE_PAGE,
        id_gt: after,
      });
      const unseen = dedupList(
        rows
          .map((row) => (row.source_version as string | null | undefined) ?? "")
          .filter((sv) => sv && !replaced.has(sv)),
      );
      const found = await nodesById(runner, ns, L_SOURCE_VERSION, unseen);
      for (const sv of unseen) replaced.set(sv, (found.get(sv)?.replaced_by ?? null) !== null);
      for (const row of rows) {
        if (row.source_version === KEPT.source_version) continue;
        held.add(row.target_id as string);
        if (!replaced.get((row.source_version as string | null | undefined) ?? "")) live.add(row.target_id as string);
      }
      if (rows.length < LIVE_PAGE) break;
      open = open.filter((eid) => !live.has(eid));
      after = rows.at(-1)!.id as string;
    }
  }
  const stale = [...held].filter((eid) => !live.has(eid)).sort(comparePy);
  const linked = new Set<string>();
  const page = (filter: { from_in?: string[]; to_in?: string[] }) => (skip: number, limit: number) =>
    listRelations(runner, ns, { skip, limit, ...filter });
  for (const batch of batches(stale)) {
    for (const rel of await scan(page({ from_in: batch }), BATCH)) linked.add(rel.from_entity);
    for (const rel of await scan(page({ to_in: batch }), BATCH)) linked.add(rel.to_entity);
  }
  return new Set(stale.filter((eid) => !linked.has(eid)));
}

/**
 * Keep the first k ranked items whose entity is not retired, judging a doubling window at a time.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param ranked (T[]): the items, best first.
 * @param k (number): the most items to keep.
 * @param entityId ((item: T) => string): the entity id of an item.
 * @return (T[]): up to k items whose entity is not retired, in their order.
 */
export async function liveRanked<T>(
  runner: Runner,
  ns: string,
  ranked: readonly T[],
  k: number,
  entityId: (item: T) => string,
): Promise<T[]> {
  const kept: T[] = [];
  for (let start = 0, size = k + LIVE_SLACK; kept.length < k && start < ranked.length; start += size, size *= 2) {
    const window = ranked.slice(start, start + size);
    const retired = await retiredEntities(runner, ns, window.map(entityId));
    kept.push(...window.filter((item) => !retired.has(entityId(item))));
  }
  return kept.slice(0, k);
}

/**
 * Map each source id a sync of one folder recorded in a namespace to the directory that sync read it from.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param folder (string): the folder key the sync stored on each source.
 * @return (Map<string, string | null>): each source id, sorted, with its stored directory or null.
 */
export async function syncedSources(runner: Runner, ns: string, folder: string): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const equals = { sync_folder: folder };
  for await (const page of keyset((after, limit) => runner.matchNodes(ns, L_SOURCE, { equals, id_gt: after, limit }))) {
    for (const row of page) out.set(row.source_id as string, (row.sync_path as string | undefined) ?? null);
  }
  return new Map([...out].sort(([a], [b]) => comparePy(a, b)));
}

/**
 * Keep the sources that do not hold the folder key and directory of a sync, so only those need markSynced.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceIds (readonly string[]): the source ids.
 * @param folder (string): the folder key.
 * @param path (string | null): the directory the sync read the sources from, or null to accept any stored one.
 * @return (string[]): the ids to mark, in the given order; a source that is not stored is one of them.
 */
export async function unsyncedSources(
  runner: Runner,
  ns: string,
  sourceIds: readonly string[],
  folder: string,
  path: string | null,
): Promise<string[]> {
  const nodes = await nodesById(runner, ns, L_SOURCE, sourceIds.map(ids.sourceNodeId));
  return sourceIds.filter((sourceId) => {
    const node = nodes.get(ids.sourceNodeId(sourceId));
    return node?.sync_folder !== folder || (path !== null && node.sync_path !== path);
  });
}

/**
 * Store the folder key and directory of the sync that wrote some sources, on those that do not hold them.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceIds (readonly string[]): the source ids.
 * @param folder (string): the folder key.
 * @param path (string | null): the directory the sync read the sources from, or null to keep the stored one.
 */
export async function markSynced(
  runner: Runner,
  ns: string,
  sourceIds: readonly string[],
  folder: string,
  path: string | null,
): Promise<void> {
  const nodes = await nodesById(runner, ns, L_SOURCE, sourceIds.map(ids.sourceNodeId));
  const props: Record<string, string> =
    path === null ? { sync_folder: folder } : { sync_folder: folder, sync_path: path };
  const rows = [...nodes]
    .filter(([, node]) => Object.entries(props).some(([k, v]) => node[k] !== v))
    .map(([nodeId, node]): [string, Props] => [nodeId, { ...node, ...props }]);
  if (rows.length) await runner.upsertNodes(ns, L_SOURCE, rows);
}

/**
 * Read the schema stored for a namespace.
 *
 * @param runner (Runner): graph runner.
 * @param ns (string): namespace.
 * @return (JsonObject | null): the stored schema document, or null when the namespace stores none.
 */
export async function storedSchema(runner: Runner, ns: string): Promise<JsonObject | null> {
  const props = await runner.getNode(ns, L_SCHEMA, L_SCHEMA);
  return props === null ? null : loadsStored<JsonObject | null>(props, "schema_json", null, "object");
}

/**
 * Store a namespace's schema, replacing the one stored before.
 *
 * @param runner (Runner): graph runner.
 * @param ns (string): namespace.
 * @param schema (ParsedSchema): the schema.
 */
export async function storeSchema(runner: Runner, ns: string, schema: ParsedSchema): Promise<void> {
  await runner.upsertNode(ns, L_SCHEMA, L_SCHEMA, { id: L_SCHEMA, schema_json: dumps(schema) });
}

/**
 * Read the tokens the writes to a namespace stored, so a cached read can tell the namespace changed.
 *
 * @param runner (Runner): graph runner.
 * @param ns (string): namespace.
 * @return (string | null): every token node's id and token, or null before the first write.
 */
export async function writeGeneration(runner: Runner, ns: string): Promise<string | null> {
  const rows = await runner.matchNodes(ns, L_WRITE_GENERATION);
  return (
    rows
      .map((row) => `${row.id}=${row.token}`)
      .sort()
      .join(" ") || null
  );
}

/** Apply one bumped slot to a write-generation string. @param gen (string | null): prior generation. @param slot (string): slot id. @param token (string): token. @return (string): updated generation. */
export function applyGen(gen: string | null, slot: string, token: string): string {
  const slots = new Map<string, string>();
  for (const part of gen ? gen.split(" ") : []) {
    const eq = part.indexOf("=");
    if (eq > 0) slots.set(part.slice(0, eq), part.slice(eq + 1));
  }
  slots.set(slot, token);
  return [...slots]
    .map(([k, v]) => `${k}=${v}`)
    .sort()
    .join(" ");
}

/**
 * Store a new random token in a random one of a namespace's token nodes, as part of the write that changed it.
 *
 * @param runner (Runner): graph runner, inside the write's transaction.
 * @param ns (string): namespace.
 * @return (Promise<[string, string]>): the slot id and token written.
 */
export async function bumpWriteGeneration(runner: Runner, ns: string): Promise<[string, string]> {
  const slot = `${L_WRITE_GENERATION}${randomInt(WRITE_GENERATION_SLOTS)}`;
  const token = randomBytes(16).toString("hex");
  await runner.upsertNode(ns, L_WRITE_GENERATION, slot, { id: slot, token });
  return [slot, token];
}

/**
 * Make a replaced version of a source current again, when its content is saved again without replace_source.
 *
 * The source's other versions stay as they are.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string): the source id.
 * @param version (string): the replaced version that was saved again.
 * @param at (Date): the insert's effective time, when the version counts again.
 * @param known (Date): the timestamp of the write.
 */
export async function reviveVersion(
  runner: Runner,
  ns: string,
  sourceId: string,
  version: string,
  at: Date,
  known: Date,
): Promise<void> {
  const row = await runner.getNode(ns, L_SOURCE_VERSION, version);
  if (row === null || (row.replaced_by ?? null) === null) return;
  const history = loadsStored<Array<Record<string, string | null>>>(row, "replacements_json", [], "array");
  const last = history.at(-1);
  if (last) Object.assign(last, { until: toIso(known), valid_until: toIso(at) });
  const mark = { ...row, replaced_at: null, replaced_by: null, replacements_json: dumps(history) };
  const targets = await versionTargets(runner, ns, sourceId, version);
  const [whole, hubs] = await lockHubs(runner, ns, targets);
  await dropWitnesses(runner, ns, targets);
  const counted = await restoredCounts(runner, ns, sourceId, targets, whole, new Map([[version, mark]]));
  await writeSourceCounts(runner, ns, counted.counts);
  await runner.upsertNode(ns, L_SOURCE_VERSION, version, mark);
  const counts = new Map([...hubs].map((t) => [t, counted.counts.get(t)!]));
  await keepWitnesses(runner, ns, { ...counted, counts }, [[version, mark]]);
}

/**
 * Count the live sources of targets as they are once some version marks of one source are stored, reading only that
 * source's evidence of a target with a whole count.
 *
 * The write that brings a replaced version back may first have added evidence to it and counted the source for that.
 * The witness then names the evidence, so all evidence of that target is read instead. The evidence returned leaves out
 * the source's own, so a witness that names evidence of a replaced version is only ever from such a write.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string): the source whose versions change.
 * @param targets (readonly string[]): the entity and relation ids.
 * @param whole (SourceCounts): the whole counts, from lockHubs.
 * @param marks (ReadonlyMap<string, Props>): the unwritten version rows by id.
 * @param read (ReadonlyMap<string, Props[]>): the evidence rows the caller already read, by target id.
 * @return (Promise<SourceCounts>): each target's count, and stored evidence of its other sources, if known.
 */
async function restoredCounts(
  runner: Runner,
  ns: string,
  sourceId: string,
  targets: readonly string[],
  whole: SourceCounts,
  marks: ReadonlyMap<string, Props>,
  read: ReadonlyMap<string, Props[]> = new Map(),
): Promise<SourceCounts> {
  const held = targets.filter((t) => whole.counts.has(t));
  const own = await nodesWhere(runner, ns, L_EVIDENCE, "target_id", held, { source_id: sourceId });
  const before = await liveSources(runner, ns, own);
  const after = await liveSources(runner, ns, own, marks);
  const named = own.filter((r) => whole.evidence.get(r.target_id as string)!.includes(idOf(r)));
  const unsure = new Set(named.map((r) => r.target_id as string).filter((t) => !before.has(t)));
  const rest = targets.filter((t) => !whole.counts.has(t) || unsure.has(t));
  const sure = held.filter((t) => !unsure.has(t));
  const unread = rest.filter((t) => !read.has(t));
  const support = [...(await nodesWhere(runner, ns, L_EVIDENCE, "target_id", unread)), ...[...read.values()].flat()];
  const live = await liveSources(runner, ns, support, marks);
  const counts = new Map(rest.map((t) => [t, live.get(t)?.size ?? 0]));
  for (const t of sure) counts.set(t, whole.counts.get(t)! - Number(before.has(t)) + Number(after.has(t)));
  const mine = new Set(own.map(idOf));
  const evidence = new Map(rest.map((t): [string, string[]] => [t, []]));
  for (const t of sure)
    evidence.set(
      t,
      whole.evidence.get(t)!.filter((e) => !mine.has(e)),
    );
  for (const r of support) if (r.source_id !== sourceId) evidence.set(r.target_id as string, [idOf(r)]);
  return { counts, evidence };
}

/**
 * Make one version of a source replace its others: mark them replaced_at and replaced_by, so retrieval stops quoting
 * them, and retire the current relations and preferences among some candidates whose every evidence record is from
 * one of them, as a newer fact retires one: invalidated_at is set and nothing is deleted. Such a decision is marked
 * reversed. Each version keeps its replacements, with when
 * each was written and undone, in replacements_json for known_at reads.
 *
 * A relation with evidence from the given version, or from a version of another source that was not itself replaced,
 * stays current, and so does one also written without a source, and a certified one, with a "certified_kept" warning. Evidence recorded by hand has no stored
 * version and always counts.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string): the source id.
 * @param version (string): the source version just recorded; it is stored as invalidated_by.
 * @param stale (Iterable<string>): the ids the source supported before and the new version did not produce again.
 * @param at (Date): the insert's effective time, for a version it stores or restores.
 * @param known (Date): the timestamp of the insert that recorded the new version.
 * @param restated (boolean): the write restated the whole source, so a candidate it did not produce again is retired
 *   at the insert's effective time even when its evidence is from the version just recorded, as when the text is
 *   unchanged but what it yields is not.
 * @param wasCurrent (boolean): the kept version was linked and current before recording it again.
 * @return ([string[], InsertWarning[], NodeRow[], SourceCounts]): the retired relation ids, one warning per decision,
 *   the version marks still to write last, and the counts to pass to keepWitnesses once they are written.
 */
export async function replaceSource(
  runner: Runner,
  ns: string,
  sourceId: string,
  version: string,
  stale: Iterable<string>,
  at: Date,
  known: Date,
  restated = false,
  wasCurrent = false,
): Promise<[string[], InsertWarning[], NodeRow[], SourceCounts]> {
  const stored = restated ? null : await runner.getNode(ns, L_SOURCE_VERSION, version);
  if (stored !== null && (stored.replaced_by ?? null) === null) {
    at = sourceVersionStart(
      stored,
      loadsStored<Array<Record<string, string | null>>>(stored, "replacements_json", [], "array"),
    );
  }
  return supersedeSource(runner, ns, sourceId, version, version, stale, at, known, restated, wasCurrent);
}

/**
 * List the entities among some ids with one of some names, the relations, preferences, and decisions that touch one, and the decisions with one of some titles.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param candidateIds (Iterable<string>): the candidate ids.
 * @param groups (ReadonlyArray<Iterable<string>>): sets of entity names or aliases to look for, matched by canonical name.
 * @param every (boolean): list only the relations, preferences, and decisions whose every end has a name of one set.
 * @param titles (Iterable<string>): decision titles to look for, ignoring case.
 * @return (Set<string>): the candidates of such a name, with an endpoint, subject, value, actor, or outcome of one, or with such a title.
 */
export async function heldTargets(
  runner: Runner,
  ns: string,
  candidateIds: Iterable<string>,
  groups: ReadonlyArray<Iterable<string>>,
  every = false,
  titles: Iterable<string> = [],
): Promise<Set<string>> {
  const wantedTitles = new Set([...titles].map(ids.foldName));
  const any = wantedTitles.size || groups.some((names) => [...names].length);
  const candidates = any ? [...new Set(candidateIds)].sort(comparePy) : [];
  const traces = await nodesById(runner, ns, L_TRACE, candidates);
  const ends = new Map<string, Set<string>>();
  for (const rid of candidates) {
    const trace = traces.get(rid);
    if (trace !== undefined) {
      ends.set(rid, new Set([trace.actor_entity, trace.outcome_entity].filter((e): e is string => Boolean(e))));
      continue;
    }
    const edge = await runner.getCurrentEdge(ns, rid);
    if (edge !== null) ends.set(rid, new Set([(edge.props.subject_entity as string) || edge.from_id, edge.to_id]));
    else if (!every) ends.set(rid, new Set([rid]));
  }
  const rows = await nodesById(
    runner,
    ns,
    L_ENTITY,
    [...new Set([...ends.values()].flatMap((e) => [...e]))].sort(comparePy),
  );
  const called = [...rows].map(([eid, row]) => {
    const type = row.type as string;
    const names = [row.name as string, ...((row.aliases as string[] | undefined) ?? [])];
    return { eid, type, names: names.map((n) => ids.canonicalName(type, n)) };
  });
  const titled = [...traces].filter(([, row]) => wantedTitles.has(ids.foldName(pyStrip(row.title as string))));
  const found = new Set(titled.map(([rid]) => rid));
  for (const names of groups) {
    const wanted = new Map<string, Set<string>>();
    for (const { type } of called)
      if (!wanted.has(type)) wanted.set(type, new Set([...names].map((n) => ids.canonicalName(type, n))));
    const named = new Set(called.filter((e) => e.names.some((n) => wanted.get(e.type)!.has(n))).map((e) => e.eid));
    for (const [rid, held] of ends) {
      const hits = [...held].filter((e) => named.has(e)).length;
      if (hits && (!every || hits === held.size)) found.add(rid);
    }
  }
  return found;
}

/**
 * List the relations, preferences, and decisions among some ids that link the same entities as a held fact.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param candidateIds (Iterable<string>): the candidate ids.
 * @param facts (readonly HeldFact[]): the held facts; each step of a held decision counts as one.
 * @return (Set<string>): the candidates whose ends are all named by one held fact.
 */
export async function restatedByHeld(
  runner: Runner,
  ns: string,
  candidateIds: Iterable<string>,
  facts: readonly HeldFact[],
): Promise<Set<string>> {
  const keys = ["from_entity", "to_entity", "subject_entity", "value_entity", "actor_entity", "outcome_entity"];
  const rows = facts.flatMap((held) => [held.fact, ...((held.fact.steps ?? []) as JsonObject[])]);
  const ends = rows.map((row) => keys.map((key) => (row[key] as string | null) ?? "").filter((name) => pyStrip(name)));
  return heldTargets(runner, ns, candidateIds, ends, true);
}

/**
 * Record a version's evidence for the facts it keeps because of a dropped or held item, with the property values the
 * versions it replaces gave them and it does not.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string): the source id.
 * @param version (string): the version that keeps them.
 * @param held (ReadonlySet<string>): the ids to keep, from heldTargets and restatedByHeld.
 * @param stale (ReadonlySet<string>): the ids the version did not produce again.
 * @param evidence (readonly Evidence[]): the version's source-level evidence.
 * @param known (Date): the timestamp of the write.
 * @return (Set<string>): the ids recorded.
 */
export async function keepHeld(
  runner: Runner,
  ns: string,
  sourceId: string,
  version: string,
  held: ReadonlySet<string>,
  stale: ReadonlySet<string>,
  evidence: readonly Evidence[],
  known: Date,
): Promise<Set<string>> {
  if (!held.size) return new Set();
  const targets = [...held].sort(comparePy);
  const rows = await nodesWhere(runner, ns, L_EVIDENCE, "target_id", targets, { source_id: sourceId });
  const versions = await evidenceVersions(runner, ns, rows);
  const gave = new Map<string, JsonObject>();
  const fresh = new Map<string, JsonObject>();
  for (const row of rows.sort(evidenceOrder)) {
    const sv = row.source_version as string;
    if (versions.get(sv)?.replaced_by) continue;
    const said = sv === version ? fresh : gave;
    const target = row.target_id as string;
    said.set(target, { ...said.get(target), ...evidenceValues(row).properties });
  }
  const values = new Map<string, StatedValues>();
  for (const [target, props] of gave) {
    const restated = fresh.get(target) ?? {};
    const left = Object.entries(props).filter(([key]) => !Object.hasOwn(restated, key));
    if (left.length) values.set(target, { properties: Object.fromEntries(left) });
  }
  const entities = await nodesById(runner, ns, L_ENTITY, targets);
  const kept = targets.filter((t) => values.has(t) || (stale.has(t) && !entities.has(t)));
  await recordEvidence(runner, ns, kept, evidence, known, values);
  return new Set(kept);
}

/**
 * Compare evidence rows so the oldest sort first.
 *
 * @param a (Props): a stored evidence row.
 * @param b (Props): another one.
 * @return (number): negative when a was recorded first, by id on a tie.
 */
function evidenceOrder(a: Props, b: Props): number {
  return comparePy((a.created_at as string) ?? "", (b.created_at as string) ?? "") || comparePy(idOf(a), idOf(b));
}

/**
 * Take the property values only withdrawn source versions stated off a target's newest properties.
 *
 * Each goes back to the newest value the target held that evidence which still counts states or that was written by
 * hand, else to the newest one such evidence states, or is dropped. A value counts as written by hand when byHand
 * has it, or when no source stated it at the time it was stored and no later write cleared its key.
 *
 * @param sets (ReadonlyArray<readonly [Date, JsonObject]>): the target's property sets and when each was stored, oldest first.
 * @param ended (ReadonlyMap<string, unknown>): the source versions being withdrawn, by id.
 * @param rows (readonly Props[]): the target's evidence rows, oldest first.
 * @param versions (ReadonlyMap<string, Props>): the stored source versions of the rows, by id.
 * @param active (function): whether a row still counts.
 * @param byHand (HandSets): the values known to be written by hand.
 * @return (JsonObject): the properties left.
 */
function valuesLeft(
  sets: ReadonlyArray<readonly [Date, JsonObject]>,
  ended: ReadonlyMap<string, unknown>,
  rows: readonly Props[],
  versions: ReadonlyMap<string, Props>,
  active: (row: Props) => boolean,
  byHand: HandSets = new Map(),
): JsonObject {
  const out: JsonObject = { ...sets.at(-1)![1] };
  const stated = new Map<
    string,
    Array<[row: Props, newest: JsonObject[string], spans: Map<string, [begun: string, end: string]>]>
  >();
  for (const row of rows) {
    const values = evidenceValues(row);
    for (const [key, value] of Object.entries(values.properties ?? {})) {
      const spans = new Map<string, [begun: string, end: string]>();
      for (const [i, span] of endedOf(values, key)) {
        spans.set(i, span ? [span[0] ?? "", span[1]] : [OPEN, OPEN]);
      }
      if (!stated.has(key)) stated.set(key, []);
      stated.get(key)!.push([row, value, spans.set(jsonKey(value), [OPEN, OPEN])]);
    }
  }
  for (const [key, said] of stated) {
    const gone = said.filter(([row]) => ended.has(row.source_version as string));
    if (!Object.hasOwn(out, key) || !gone.some(([, value]) => deepEqual(out[key], value))) continue;
    const live = said.filter(([row]) => active(row)).map(([, value]) => value);
    const bySource = (value: JsonObject[string], at: Date): boolean =>
      said.some(([row, newest, spans]) => {
        const [begun, end] = spans.get(jsonKey(value)) ?? ["", ""];
        const stored = toIso(at)!;
        const wrote = fromIso((row.created_at as string | undefined) ?? null);
        return (
          knownBy(wrote, at) &&
          ((wrote !== null && epochMicros(wrote) === epochMicros(at)) ||
            deepEqual(newest, value) ||
            begun === stored ||
            (begun === OPEN && end !== OPEN && comparePy(stored, end) < 0)) &&
          !replacedBy(versions.get(row.source_version as string), at)
        );
      });
    let cleared = false;
    let found = false;
    for (let i = sets.length - 1; i >= 0 && !found; i--) {
      const [at, props] = sets[i]!;
      if (!Object.hasOwn(props, key)) {
        cleared = true;
        continue;
      }
      const value = props[key]!;
      const older = sets[i - 1]?.[1];
      if (older !== undefined && Object.hasOwn(older, key) && deepEqual(older[key], value)) continue;
      const own = !cleared && (byHand.get(i)?.has(key) || !bySource(value, at));
      found = own || live.some((other) => deepEqual(value, other));
      if (found) out[key] = value;
    }
    if (found) continue;
    if (live.length) out[key] = live.at(-1)!;
    else delete out[key];
  }
  return out;
}

/**
 * Record when an active evidence row restores a property value after a later one is withdrawn.
 *
 * @param rows (readonly Props[]): the target's evidence rows.
 * @param active ((row: Props) => boolean): true when a row's source version stays active.
 * @param old (JsonObject): the target's previous properties.
 * @param fresh (JsonObject): the target's properties after withdrawal.
 * @param taken (string): ISO timestamp of the withdrawal.
 * @param restated (Map<string, Props>): updated evidence rows by id, modified in place.
 */
function restoredAgain(
  rows: readonly Props[],
  active: (row: Props) => boolean,
  old: JsonObject,
  fresh: JsonObject,
  taken: string,
  restated: Map<string, Props>,
): void {
  const changed = Object.entries(fresh).filter(([k, v]) => Object.hasOwn(old, k) && !deepEqual(old[k], v));
  if (!changed.length) return;
  for (const row of rows) {
    if (!active(row) || isHand(row)) continue;
    const id = row.id as string;
    const cur = restated.get(id) ?? row;
    const vals = evidenceValues(cur);
    const props = vals.properties ?? {};
    const again = { ...(vals.again ?? {}) };
    let updated = false;
    for (const [key, value] of changed) {
      if (!Object.hasOwn(props, key) || !deepEqual(props[key], value)) continue;
      if (((cur.created_at as string | null) ?? "") < taken && (again[key] ?? "") < taken) {
        again[key] = taken;
        updated = true;
      }
    }
    if (updated) restated.set(id, { ...cur, ...valuesProps({ ...vals, again }) });
  }
}

/**
 * Take the property values only the source versions being replaced stated off the entities and current relations they
 * back (see valuesLeft). An entity keeps its earlier properties in its history, and a relation gets a new revision that
 * starts when the version was replaced. When its current version takes effect later, the version valid now loses the values
 * too while something still states it, and the later one keeps its start. A certified relation keeps its values, with a warning.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string): the source id.
 * @param marks (readonly NodeRow[]): the version marks replaceSource returned, not written yet.
 * @param known (Date): the timestamp of the write.
 * @return ([Map<string, Entity>, Map<string, Relation>, InsertWarning[]]): the changed entities and relations by id, and a warning per certified relation.
 */
export async function withdrawValues(
  runner: Runner,
  ns: string,
  sourceId: string,
  marks: readonly NodeRow[],
  known: Date,
): Promise<[Map<string, Entity>, Map<string, Relation>, InsertWarning[]]> {
  const entities = new Map<string, Entity>();
  const relations = new Map<string, Relation>();
  const warnings: InsertWarning[] = [];
  const marked = new Map(marks);
  const stored = await nodesById(runner, ns, L_SOURCE_VERSION, [...marked.keys()]);
  const ended = new Map(
    marks
      .filter(([sv, row]) => row.replaced_by && !stored.get(sv)!.replaced_by)
      .map(([sv, row]) => [sv, row.replaced_at as string]),
  );
  const said = await nodesWhere(runner, ns, L_EVIDENCE, "source_version", [...ended.keys()].sort(comparePy), {
    source_id: sourceId,
  });
  const targets = [
    ...new Set(said.filter((row) => evidenceValues(row).properties).map((row) => row.target_id as string)),
  ].sort(comparePy);
  if (!targets.length) return [entities, relations, warnings];
  const isRelation = (t: string): boolean => lower(t.split(":", 1)[0]!) === "relation";
  const rids = targets.filter(isRelation);
  const eids = targets.filter((t) => !isRelation(t));
  const ends = [...(await relationVersions(runner, ns, rids)).values()].flat().map((edge) => edge.from_id);
  await lockNodes(runner, ns, L_ENTITY, [...new Set([...ends, ...eids])].sort(comparePy));
  const evidence = await nodesWhere(runner, ns, L_EVIDENCE, "target_id", targets);
  const backing = new Map<string, Props[]>();
  for (const row of evidence.sort(evidenceOrder)) {
    const target = row.target_id as string;
    if (!backing.has(target)) backing.set(target, []);
    backing.get(target)!.push(row);
  }
  const versions = await evidenceVersions(runner, ns, evidence);
  const active = (row: Props): boolean => {
    const sv = row.source_version as string;
    return !(marked.get(sv) ?? versions.get(sv))?.replaced_by;
  };
  const stands = (row: Props): boolean => (isHand(row) ? handStands(row) : active(row));

  const byType = new Map<string, NodeRow[]>();
  const restated = new Map<string, Props>();
  const taken = toIso(known) ?? "";
  for (const [eid, node] of await nodesById(runner, ns, L_ENTITY, eids)) {
    const old = loadsStored<JsonObject>(node, "properties_json", {}, "object");
    const history = loadsStored<PropertyVersion[]>(node, "history_json", [], "array");
    const starts = [node.created_at as string, ...history.map((h) => h.until)];
    const sets = [...history.map((h) => h.properties), old].map((p, i) => [fromIso(starts[i]!)!, p] as const);
    const fresh = valuesLeft(sets, ended, backing.get(eid) ?? [], versions, active, handSets(history));
    if (deepEqual(fresh, old)) continue;
    restoredAgain(backing.get(eid) ?? [], active, old, fresh, taken, restated);
    const props = {
      ...node,
      ...propertyHistory(node, fresh, known),
      properties_json: dumps(fresh),
      updated_at: taken,
    };
    const type = node.type as string;
    if (!byType.has(type)) byType.set(type, []);
    byType.get(type)!.push([eid, props]);
    entities.set(eid, decodeEntity(props));
  }

  const updates: Array<[string, UpdateRelationArgs]> = [];
  for (const [rid, edges] of await relationVersions(runner, ns, rids)) {
    const revisions = edges.map(relationOf).sort((a, b) => a.revision - b.revision);
    const current = revisions.at(-1)!;
    if (!current.is_current) continue;
    const rows = backing.get(rid) ?? [];
    const sets = revisions.map((r) => [r.created_at, r.properties] as const);
    const fresh = valuesLeft(sets, ended, rows, versions, active);
    const edge = await validNow(runner, ns, current);
    const was = edge === null ? current : relationOf(edge);
    const seen = sets.filter((_, i) => revisions[i]!.revision <= was.revision);
    const ahead = new Set(revisions.slice(seen.length).map((r) => toIso(r.created_at)));
    const said = rows.filter((row) => !ahead.has(row.created_at as string));
    const recorded = new Set(said.map((row) => row.created_at));
    const backed = said.some(stands) || seen.some(([created]) => !recorded.has(toIso(created)));
    const nowFresh = backed ? valuesLeft(seen, ended, rows, versions, active) : was.properties;
    if (deepEqual(fresh, current.properties) && deepEqual(nowFresh, was.properties)) continue;
    if (current.certified_at !== null || was.certified_at !== null) {
      const message = `relation ${rid} is certified, so it keeps property values source ${sourceId} no longer states`;
      warnings.push(insertWarning("certified_kept", message));
      continue;
    }
    const at = rows
      .filter((row) => ended.has(row.source_version as string))
      .map((row) => fromIso(ended.get(row.source_version as string)!)!)
      .reduce((a, b) => (epochMicros(a) < epochMicros(b) ? b : a));
    const moves = (r: Relation): boolean =>
      epochMicros(effectiveTime(r)) < epochMicros(at) &&
      (r.event_time !== null || epochMicros(at) < epochMicros(known));
    restoredAgain(rows, active, current.properties, fresh, taken, restated);
    if (was.revision !== current.revision) restoredAgain(rows, active, was.properties, nowFresh, taken, restated);
    updates.push([
      rid,
      {
        set_properties: Object.fromEntries(
          Object.entries(fresh).filter(([key, value]) => !deepEqual(value, current.properties[key])),
        ),
        remove_properties: Object.keys(current.properties).filter((key) => !Object.hasOwn(fresh, key)),
        event_time: moves(current) ? at : null,
        evidence: null,
        valid_now: [nowFresh, moves(was) && !deepEqual(nowFresh, was.properties) ? at : was.event_time],
        values: [],
      },
    ]);
  }
  for (const batch of batches([...restated.entries()])) await runner.upsertNodes(ns, L_EVIDENCE, batch);
  for (const [etype, group] of byType) {
    for (const batch of batches(group)) await runner.upsertNodes(ns, L_ENTITY, batch, { extra_label: etype });
  }
  if (updates.length)
    for (const rel of await updateRelations(runner, ns, updates, undefined, {}, known)) relations.set(rel.id, rel);
  return [entities, relations, warnings];
}

/**
 * Retire a source that is gone, as replaceSource retires what a new version no longer states: every current version,
 * linked or not, is marked replaced by the newest of them, which each retired relation stores as invalidated_by.
 * The retired relations' max_count endpoints are then settled again, bringing back a relation they had displaced, by
 * max_count or the LLM judge, that another source still states. The versions are marked last, so on an auto-commit
 * store a retry after a failed attempt still finds the source current and finishes the counts.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string): the source id.
 * @param at (Date): when the source stopped stating its facts.
 * @param known (Date): the timestamp of the write.
 * @param caps (ReadonlyMap<string, RelationCap> | null | undefined): the schema's max_count limits, or null without a schema.
 * @param values (boolean): take back the property values and aliases only the source stated (see withdrawValues).
 * @param erased (ReadonlySet<string>): the ids of the preferences about to be deleted for good, which no longer count
 *   as having held until they were retired.
 * @param resumes (boolean): mark the versions unfinished first, for code.index, whose next run finishes a stopped one.
 * @return ([string[], InsertWarning[]] | null): the retired relation ids and one warning per decision, or null when no version of the source is current.
 */
export async function removeSource(
  runner: Runner,
  ns: string,
  sourceId: string,
  at: Date,
  known: Date,
  caps: ReadonlyMap<string, RelationCap> | null = null,
  values = true,
  erased: ReadonlySet<string> = new Set(),
  resumes = false,
): Promise<[string[], InsertWarning[]] | null> {
  await lockKeys(runner, ns, [ids.sourceNodeId(sourceId)]);
  const rows = (await versionNodes(runner, ns, sourceId)).filter(retirable);
  if (!rows.length) return null;
  const by = unreplaced(rows).at(-1) ?? idOf(rows.at(-1)!);
  if (resumes) {
    const marked = rows.map((row): NodeRow => [idOf(row), { ...row, unfinished: true }]);
    await runner.upsertNodes(ns, L_SOURCE_VERSION, marked);
  }
  const stale = await sourceTargets(runner, ns, sourceId);
  const [retired, warnings, marks, counted] = await supersedeSource(
    runner,
    ns,
    sourceId,
    null,
    by,
    stale,
    at,
    known,
    false,
    false,
    erased,
  );
  await resettleRetired(
    runner,
    ns,
    retired,
    caps,
    known,
    (ids) => statedElsewhere(runner, ns, sourceId, ids),
    undefined,
    new Map(marks),
  );
  if (values) {
    await dropWithdrawnAliases(runner, ns, stale, known, marks);
    warnings.push(...(await withdrawValues(runner, ns, sourceId, marks, known))[2]);
  }
  if (marks.length) await runner.upsertNodes(ns, L_SOURCE_VERSION, marks);
  await keepWitnesses(runner, ns, counted, marks);
  return [retired, warnings];
}

/**
 * Retire a stored source as removeSource does, failing when the namespace never stored it.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string): the source id.
 * @param at (Date): when the source stopped stating its facts.
 * @param known (Date): the timestamp of the write.
 * @param caps (ReadonlyMap<string, RelationCap> | null): the schema's max_count limits, or null without a schema.
 * @return ([string[], InsertWarning[]] | null): what removeSource returns.
 */
export async function retireSource(
  runner: Runner,
  ns: string,
  sourceId: string,
  at: Date,
  known: Date,
  caps: ReadonlyMap<string, RelationCap> | null = null,
): Promise<[string[], InsertWarning[]] | null> {
  if ((await runner.getNode(ns, L_SOURCE, ids.sourceNodeId(sourceId))) === null) {
    throw new NotFoundError("Source", sourceId, undefined, { namespace: ns });
  }
  return removeSource(runner, ns, sourceId, at, known, caps);
}

type DeleteCount = Exclude<keyof DeleteResult, "warnings">;
export type SourceErased = Omit<SourceEraseResult, "source_id" | "dry_run">;

/**
 * List the entities to keep: those entities.create made, and those a relation, preference, or decision outside
 * some ids still references.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param eids (readonly string[]): the entity ids.
 * @param gone (ReadonlySet<string>): the relation, preference, and decision ids that do not count.
 * @param refs (ReadonlyMap<string, string | null>): the about_entity or outcome_entity each preference or decision an
 *   erase changes is left with; any other keeps its stored one.
 * @return (Set<string>): the entity ids to keep.
 */
async function entitiesHeld(
  runner: Runner,
  ns: string,
  eids: readonly string[],
  gone: ReadonlySet<string>,
  refs: ReadonlyMap<string, string | null>,
): Promise<Set<string>> {
  if (!eids.length) return new Set();
  const wanted = new Set(eids);
  const owners = new Map(eids.map((eid) => [ids.profileId(eid), eid]));
  const [stored, outgoing, incoming, valued, authored, considered, about] = await independentReads(
    runner,
    () => nodesById(runner, ns, L_ENTITY, eids),
    () => edgesAt(runner, ns, { from_label: L_ENTITY, to_label: L_ENTITY }, "from_in", eids),
    () => edgesAt(runner, ns, { from_label: L_ENTITY, to_label: L_ENTITY }, "to_in", eids),
    () => edgesAt(runner, ns, { from_label: L_PROFILE, to_label: L_ENTITY }, "to_in", eids),
    () => edgesAt(runner, ns, { from_label: L_PROFILE }, "from_in", [...owners.keys()]),
    () => edgesAt(runner, ns, { from_label: L_TRACE, to_label: L_ENTITY, type: R_CONSIDERED }, "to_in", eids),
    () => preferencesAbout(runner, ns, wanted),
  );
  const held = new Set([...stored].filter(([, props]) => props.manual).map(([eid]) => eid));
  for (const edge of [...outgoing, ...incoming, ...valued, ...authored]) {
    if (!(isRelationType(edge.type) || isPreferenceType(edge.type)) || gone.has(idOf(edge.props))) continue;
    for (const eid of [owners.get(edge.from_id) ?? edge.from_id, edge.to_id]) if (wanted.has(eid)) held.add(eid);
  }
  for (const edge of considered) if (!gone.has(edge.from_id)) held.add(edge.to_id);
  const left = new Set([...gone, ...refs.keys()]);
  for (const edge of about) if (!left.has(idOf(edge.props))) held.add(edge.props.about_entity as string);
  for (const [key, but] of [
    ["actor_entity", gone],
    ["outcome_entity", left],
  ] as const) {
    for (const row of await nodesWhere(runner, ns, L_TRACE, key, eids)) {
      if (!but.has(idOf(row))) held.add(row[key] as string);
    }
  }
  for (const ref of refs.values()) if (ref !== null && wanted.has(ref)) held.add(ref);
  return held;
}

/**
 * Delete merge records with their entries, so none can be undone, and take their ids off the evidence they moved.
 * Evidence that names an absorbed entity names its survivor instead, as no record leads there any more.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param merges (readonly string[]): the merge record ids.
 * @param skip (ReadonlySet<string>): evidence ids about to be deleted, left as they are.
 * @param named (ReadonlySet<string>): the preferences to check for an absorbed entity named before another one.
 * @return (void): nothing.
 */
async function dropMerges(
  runner: Runner,
  ns: string,
  merges: readonly string[],
  skip: ReadonlySet<string>,
  named: ReadonlySet<string>,
): Promise<void> {
  const [records, entries] = await independentReads(
    runner,
    () => nodesById(runner, ns, L_MERGE, merges),
    () => nodesWhere(runner, ns, L_MERGE_ENTRY, "merge_id", merges),
  );
  const moved = entries
    .filter((row) => row.kind === "rewrite")
    .map((row) => loadsStored<Props>(row, "value_json", {}, "object"));
  const targets = dedupList([
    ...[...records.values()].map((row) => row.survivor_id as string),
    ...moved.map((rw) => rw.id as string),
  ]);
  const doomed = new Set(merges);
  const changed: Array<[string, Props]> = [];
  for (const row of await nodesWhere(runner, ns, L_EVIDENCE, "target_id", targets)) {
    const via = evidenceVia(row);
    const kept = dedupList(via.map((entry) => viaOf(entry.split(" ").filter((m) => m && !doomed.has(m)))));
    if (!skip.has(idOf(row)) && (kept.length !== via.length || kept.some((entry, i) => entry !== via[i]))) {
      changed.push([idOf(row), { ...row, via: kept }]);
    }
  }
  for (const batch of batches(changed)) await runner.upsertNodes(ns, L_EVIDENCE, batch);
  const live = [...records.values()].filter((row) => !row.reverted_at);
  const absorbed = dedupList(live.map((row) => row.absorbed_id as string));
  const stored = await nodesById(runner, ns, L_ENTITY, absorbed.sort(comparePy));
  const madeAt = (row: Props): string => row.created_at as string;
  live.sort((a, b) => comparePy(madeAt(a), madeAt(b)) || comparePy(idOf(a), idOf(b)));
  for (const { absorbed_id, survivor_id } of live) {
    if (stored.has(absorbed_id as string)) continue;
    await renameStatedRefs(runner, ns, named, new Map([[absorbed_id as string, survivor_id as string]]));
  }
  for (const batch of batches(entries.map(idOf))) await runner.deleteNodes(ns, L_MERGE_ENTRY, batch);
  for (const batch of batches([...records.keys()])) await runner.deleteNodes(ns, L_MERGE, batch);
}

/**
 * Take the property values only an erased source stated off one of the property sets a target held.
 *
 * A key still holding a value the source stated, which no other evidence states too, goes back to the newest value in
 * left, or is dropped when there is none. A value written since by hand or by another source stays.
 *
 * @param properties (JsonObject): the properties.
 * @param at (number): the place of the set among those the target held.
 * @param gone (StatedUntil): the values the erased source stated.
 * @param kept (StatedUntil): the values other evidence states.
 * @param left (StatedUntil): the values a key can go back to, from statedUntil.
 * @return (JsonObject): the properties left.
 */
function unstated(
  properties: JsonObject,
  at: number,
  gone: StatedUntil,
  kept: StatedUntil,
  left: StatedUntil = new Map(),
): JsonObject {
  const out: JsonObject = { ...properties };
  for (const [key, { until }] of gone) {
    if (!Object.hasOwn(out, key)) continue;
    const index = jsonKey(out[key]);
    if ((until.get(index) ?? -1) < at || (kept.get(key)?.until.get(index) ?? -1) >= at) continue;
    if (left.has(key)) out[key] = left.get(key)!.back;
    else delete out[key];
  }
  return out;
}

/**
 * The aliases some evidence rows gave their target, folded to compare.
 *
 * @param rows (readonly Props[]): the evidence rows.
 * @return (Set<string>): the folded aliases.
 */
const namedBy = (rows: readonly Props[]): Set<string> =>
  new Set(rows.flatMap((row) => evidenceValues(row).aliases ?? []).map((alias) => casefold(cleanText(alias))));

/**
 * The property keys whose value a target keeps without a source, though no current source states it: replacing the
 * others would have left it (see valuesLeft), or did while the target was certified.
 *
 * @param rows (readonly Props[]): the target's evidence rows, oldest first, those of the source included.
 * @param versions (ReadonlyMap<string, Props>): the stored source versions of the rows, by id.
 * @param sourceId (string): the source.
 * @param sets (ReadonlyArray<readonly [Date, JsonObject]>): the target's property sets and when each was stored, oldest
 *   first.
 * @param byHand (HandSets): the values known to be written by hand.
 * @param certifications (ReadonlyArray): the decoded certifications_json of each set, none for an entity.
 * @return (Set<string>): the keys of the newest set.
 */
function keptOver(
  rows: readonly Props[],
  versions: ReadonlyMap<string, Props>,
  sourceId: string,
  sets: ReadonlyArray<readonly [Date, JsonObject]>,
  byHand: HandSets = new Map(),
  certifications: ReadonlyArray<ReadonlyArray<{ at: string; until?: string | null }>> = [],
): Set<string> {
  const old = sets.at(-1)![1];
  const versionOf = (row: Props) => versions.get(row.source_version as string);
  const withdrawn = rows.filter((row) => row.source_id === sourceId || versionOf(row)?.replaced_by);
  const gone = new Map(withdrawn.map((row) => [row.source_version as string, true]));
  const left = valuesLeft(sets, gone, rows, versions, (row) => !gone.has(row.source_version as string), byHand);
  const kept = new Set(Object.keys(left).filter((key) => deepEqual(left[key], old[key])));
  for (const row of certifications.length ? rows : []) {
    if (row.source_id === sourceId) continue;
    const ends = loadsStored<Array<{ known_at: string; until?: string }>>(
      versionOf(row) ?? {},
      "replacements_json",
      [],
      "array",
    );
    for (const { known_at: at } of ends.filter((r) => !r.until)) {
      const then = Math.max(
        sets.findLastIndex(([start]) => start < fromIso(at)!),
        0,
      );
      if (!certifications[then]!.some((c) => c.at < at && (!c.until || at <= c.until))) continue;
      for (const [key, value] of Object.entries(evidenceValues(row).properties ?? {})) {
        if (sets.slice(then).every(([, set]) => Object.hasOwn(set, key) && deepEqual(set[key], value))) kept.add(key);
      }
    }
  }
  return kept;
}

/**
 * Take the property values and aliases only an erased source stated off the entities and relations that stay,
 * every relation version and earlier entity property set included.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string): the erased source.
 * @param erased (readonly Props[]): the erased source's evidence rows.
 * @param others (readonly Props[]): the other evidence rows of the targets it backs.
 * @param staying (ReadonlySet<string>): the entity and relation ids that stay.
 * @param source (readonly Props[]): the erased source's versions as stored before the erase.
 * @return (Promise<void>): nothing.
 */
async function unstate(
  runner: Runner,
  ns: string,
  sourceId: string,
  erased: readonly Props[],
  others: readonly Props[],
  staying: ReadonlySet<string>,
  source: readonly Props[],
): Promise<void> {
  const gone = statementsOf(erased.filter((row) => staying.has(row.target_id as string)));
  const stay = others.filter((row) => gone.has(row.target_id as string) && Object.keys(evidenceValues(row)).length);
  const versions = await evidenceVersions(runner, ns, stay);
  const backing = new Map<string, Props[]>();
  for (const row of [...stay, ...erased].sort(evidenceOrder)) {
    const target = row.target_id as string;
    if (!backing.has(target)) backing.set(target, []);
    backing.get(target)!.push(row);
  }
  const stored = new Map([...versions, ...source.map((row) => [idOf(row), row] as const)]);
  const kept = statementsOf(stay);
  const current = statementsOf(stay.filter((row) => !versions.get(row.source_version as string)?.replaced_by));
  const rids = [...gone.keys()].filter((t) => lower(t.split(":", 1)[0]!) === "relation");
  const edges: EdgeWrite[] = [];
  for (const [rid, found] of await relationVersions(runner, ns, rids)) {
    const revisions = [...found].sort((a, b) => revisionOf(a) - revisionOf(b));
    const sets = revisions.map((edge) => loadsStored<JsonObject>(edge.props, "properties_json", {}, "object"));
    const starts = revisions.map((edge) => edge.props.created_at as string);
    const said = [gone.get(rid)!, kept.get(rid) ?? [], current.get(rid) ?? []];
    const [values, also, left] = said.map((rows) => statedUntil(rows, sets, starts));
    const stamped = sets.map((set, i) => [fromIso(starts[i]!)!, set] as const);
    const certified = revisions.map((edge) =>
      loadsStored<Array<{ at: string; until?: string | null }>>(edge.props, "certifications_json", [], "array"),
    );
    const over = [...keptOver(backing.get(rid)!, stored, sourceId, stamped, undefined, certified)].filter((k) =>
      also!.has(k),
    );
    const protecting = new Map([...left!, ...over.map((k) => [k, also!.get(k)!] as const)]);
    for (const [i, edge] of revisions.entries()) {
      const old = sets[i]!;
      const newest = i === revisions.length - 1;
      const fresh = newest ? unstated(old, i, values!, protecting, left) : unstated(old, i, values!, also!, also);
      if (!deepEqual(fresh, old)) {
        edges.push([edge.type, edge.from_id, edge.to_id, { ...edge.props, properties_json: dumps(fresh) }]);
      }
    }
  }
  for (const batch of batches(edges)) await runner.createEdges(ns, L_ENTITY, L_ENTITY, batch);
  const eids = [...gone.keys()].filter((t) => !rids.includes(t));
  const byType = new Map<string, NodeRow[]>();
  for (const [eid, node] of await nodesById(runner, ns, L_ENTITY, eids)) {
    const [said, stated] = [gone.get(eid)!, kept.get(eid) ?? []];
    const restated = namedBy(stated);
    const dropped = new Set([...namedBy(said)].filter((a) => !restated.has(a)));
    const old = loadsStored<JsonObject>(node, "properties_json", {}, "object");
    const history = loadsStored<PropertyVersion[]>(node, "history_json", [], "array");
    const sets = [...history.map((h) => h.properties), old];
    const starts = ["", ...history.map((h) => h.until)];
    const values = statedUntil(said, sets, starts, handSets(history));
    const also = statedUntil(stated, sets, starts);
    const left = statedUntil(current.get(eid) ?? [], sets, starts);
    const stamped = sets.map((set, i) => [fromIso(i ? starts[i]! : (node.created_at as string))!, set] as const);
    const over = [...keptOver(backing.get(eid)!, stored, sourceId, stamped, handSets(history))].filter((k) =>
      also.has(k),
    );
    const protecting = new Map([...left, ...over.map((k) => [k, also.get(k)!] as const)]);
    const last = unstated(old, history.length, values, protecting, left);
    const held = [...history.map((h, i) => unstated(h.properties, i, values, also)), last];
    const props: Props = {
      ...node,
      aliases: ((node.aliases as string[] | null) ?? []).filter((a) => !dropped.has(casefold(cleanText(a)))),
      properties_json: dumps(last),
    };
    Object.assign(props, marksProps(node, trimMarks(aliasMarks(node), dropped), props.aliases as string[]));
    if (history.length) {
      props.history_json = dumps(
        history.map((h, i) => {
          const same = (k: string) => Object.hasOwn(held[i + 1]!, k) && deepEqual(held[i + 1]![k], sets[i + 1]![k]);
          return { ...h, properties: held[i]!, ...(h.by_hand ? { by_hand: h.by_hand.filter(same) } : {}) };
        }),
      );
    }
    if (deepEqual(props, node)) continue;
    const etype = node.type as string;
    byType.set(etype, [...(byType.get(etype) ?? []), [eid, props]]);
  }
  for (const [etype, group] of byType) {
    for (const batch of batches(group)) await runner.upsertNodes(ns, L_ENTITY, batch, { extra_label: etype });
  }
}

/**
 * Whether an entity loses nothing with an erased source, judged by the evidence of some of its other sources.
 *
 * Evidence of more sources never turns a yes into a no, as long as every record of a source is given at once. The
 * newest properties must stand by every record and by the current ones alone, since unstate may use either.
 *
 * @param node (Props): the stored entity.
 * @param gone (readonly Props[]): what the erased source stated of it, from statementsOf.
 * @param kept (readonly Props[]): what the other sources given stated of it.
 * @param current (readonly Props[]): the part of kept from versions not replaced.
 * @return (boolean): true when no value or alias has to go.
 */
function keepsAll(
  node: Props,
  gone: readonly Props[],
  kept: readonly Props[] = [],
  current: readonly Props[] = [],
): boolean {
  const restated = namedBy(kept);
  const dropped = new Set([...namedBy(gone)].filter((a) => !restated.has(a)));
  const marks = aliasMarks(node);
  if ([...folded((node.aliases as string[] | null) ?? [])].some((a) => dropped.has(a))) return false;
  if (!deepEqual(trimMarks(marks, dropped), trimMarks(marks, new Set()))) return false;
  const history = loadsStored<PropertyVersion[]>(node, "history_json", [], "array");
  const sets = [...history.map((h) => h.properties), loadsStored<JsonObject>(node, "properties_json", {}, "object")];
  const starts = ["", ...history.map((h) => h.until)];
  const values = statedUntil(gone, sets, starts, handSets(history));
  const [also, left] = [kept, current].map((rows) => statedUntil(rows, sets, starts));
  const stands = (i: number, by: StatedUntil) =>
    Object.keys(unstated(sets[i]!, i, values, by)).length === Object.keys(sets[i]!).length;
  return sets.every((_, i) => stands(i, also!)) && stands(history.length, left!);
}

/**
 * List the entities that lose nothing with an erased source, reading the evidence of a few other sources only for
 * those that hold something it stated. Any other entity needs all its evidence read.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string): the erased source.
 * @param erased (readonly Props[]): its evidence rows.
 * @param hubs (ReadonlySet<string>): the ids of stored entities.
 * @return (Promise<Set<string>>): the ids of those that stay as they are.
 */
async function unchangedHubs(
  runner: Runner,
  ns: string,
  sourceId: string,
  erased: readonly Props[],
  hubs: ReadonlySet<string>,
): Promise<Set<string>> {
  const gone = statementsOf(erased.filter((row) => hubs.has(row.target_id as string)));
  const nodes = await nodesById(runner, ns, L_ENTITY, [...gone.keys()].sort(comparePy));
  const unsure = [...nodes.keys()].filter((eid) => !keepsAll(nodes.get(eid)!, gone.get(eid)!));
  const pages = await independentReads<Props[][]>(
    runner,
    ...unsure.map((id) => () => runner.matchNodes(ns, L_EVIDENCE, { equals: { target_id: id }, limit: ERASE_SAMPLE })),
  );
  const sources = dedupList(pages.flat().map((row) => row.source_id as string)).filter((id) => id !== sourceId);
  const rows: Props[] = [];
  for (const batch of batches(unsure)) {
    for (const of of batches(sources)) {
      const listing = nodeListing(runner, ns, L_EVIDENCE, { any_of: { target_id: batch, source_id: of } });
      rows.push(...(await scan(listing, BATCH)));
    }
  }
  const versions = await evidenceVersions(runner, ns, rows);
  const kept = statementsOf(rows);
  const current = statementsOf(rows.filter((row) => !versions.get(row.source_version as string)?.replaced_by));
  const changed = unsure.filter((e) => !keepsAll(nodes.get(e)!, gone.get(e)!, kept.get(e), current.get(e)));
  return new Set([...hubs].filter((eid) => !changed.includes(eid)));
}

/**
 * Take the values only an erased source stated off the relation versions that tombstones keep.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string): the erased source.
 * @return (Promise<void>): nothing.
 */
async function unstateDeleted(runner: Runner, ns: string, sourceId: string): Promise<void> {
  const changed: NodeRow[] = [];
  for await (const page of scanNodes(runner, ns, L_TOMBSTONE)) {
    for (const row of page) {
      const stated = loadsStored<Props[]>(row, "stated_json", [], "array");
      const others = stated.filter((r) => r.source_id !== sourceId);
      if (others.length === stated.length) continue;
      const held = loadsStored<Props[]>(row, "versions_json", [], "array");
      const sets = held.map((v) => loads<JsonObject>(v.properties_json, {}));
      const starts = held.map((v) => v.created_at as string);
      const own = stated.filter((r) => r.source_id === sourceId);
      const [gone, kept] = [statedUntil(own, sets, starts), statedUntil(others, sets, starts)];
      const versions = held.map((v, i) => ({
        ...v,
        properties_json: dumps(unstated(sets[i]!, i, gone, kept, kept)),
      }));
      changed.push([idOf(row), { ...row, versions_json: dumps(versions), stated_json: dumps(others) }]);
    }
  }
  for (const batch of batches(changed)) await runner.upsertNodes(ns, L_TOMBSTONE, batch);
}

/**
 * Find the stored entity each entity id now stands for: itself, or the one merges folded it into.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param eids (readonly string[]): the entity ids.
 * @return (Promise<Map<string, string>>): each id to the stored entity's, an id of no stored entity left out.
 */
async function mergedInto(runner: Runner, ns: string, eids: readonly string[]): Promise<Map<string, string>> {
  const found = new Map(eids.map((eid) => [eid, eid]));
  const seen = new Map(eids.map((eid) => [eid, new Set([eid])]));
  const sorted = (ids: Iterable<string>) => [...new Set(ids)].sort(comparePy);
  for (let pending = [...found]; pending.length; ) {
    const held = await nodesById(runner, ns, L_ENTITY, sorted(pending.map(([, to]) => to)));
    pending = pending.filter(([, to]) => !held.has(to));
    const rows = await nodesWhere(runner, ns, L_MERGE, "absorbed_id", sorted(pending.map(([, to]) => to)));
    const live = rows.filter((row) => !row.reverted_at);
    live.sort((a, b) => comparePy(a.created_at as string, b.created_at as string));
    const into = new Map(live.map((row) => [row.absorbed_id as string, row.survivor_id as string]));
    pending = pending
      .flatMap(([eid, to]) => (into.has(to) ? [[eid, into.get(to)!] as [string, string]] : []))
      .filter(([eid, to]) => !seen.get(eid)!.has(to));
    for (const [eid, to] of pending) {
      seen.get(eid)!.add(to);
      found.set(eid, to);
    }
  }
  const stored = await nodesById(runner, ns, L_ENTITY, sorted(found.values()));
  return new Map([...found].filter(([, to]) => stored.has(to)));
}

/**
 * The values some evidence rows state of preferences and decisions, a removal left out.
 *
 * @param rows (readonly Props[]): the evidence rows.
 * @return (Map<string, Map<string, unknown[]>>): the values by target and key.
 */
function saidValues(rows: readonly Props[]): Map<string, Map<string, unknown[]>> {
  const out = new Map<string, Map<string, unknown[]>>();
  for (const row of rows) {
    const target = row.target_id as string;
    for (const [key, said] of Object.entries(evidenceValues(row).said ?? {})) {
      const keys = out.get(target) ?? new Map<string, unknown[]>();
      const values = said.map(([v]) => v).filter((v) => v !== null);
      out.set(target, keys.set(key, [...(keys.get(key) ?? []), ...values]));
    }
  }
  return out;
}

/**
 * Find the merges whose record keeps a value that only an erased source stated of a preference or decision it rewrote.
 *
 * @param runner (Runner): graph runner.
 * @param ns (string): namespace.
 * @param erased (readonly Props[]): the erased source's evidence rows.
 * @param others (readonly Props[]): the other evidence rows of the targets it backs.
 * @return (Promise<string[]>): the merge ids.
 */
async function mergesKeeping(
  runner: Runner,
  ns: string,
  erased: readonly Props[],
  others: readonly Props[],
): Promise<string[]> {
  const [gone, kept] = [saidValues(erased), saidValues(others)];
  if (!gone.size) return [];
  const rows = await scan(nodeListing(runner, ns, L_MERGE_ENTRY, { equals: { kind: "rewrite" } }), BATCH);
  const facts = rows.flatMap((row) => {
    const rw = loadsStored<Props>(row, "value_json", {}, "object");
    if (!((rw.kind as string) in FACT_FIELDS)) return [];
    const sides = [rw.original, rw.rewritten] as Props[];
    const from = (sides[0]!.id as string | null | undefined) || (rw.id as string);
    return [{ merge: row.merge_id as string, kind: rw.kind as FactKind, from, to: rw.id as string, sides }];
  });
  const became = new Map<string, string[]>();
  for (const { from, to } of facts) became.set(from, [...(became.get(from) ?? []), to]);
  const said = [...gone.values(), ...kept.values()];
  const refs = [
    ...facts.flatMap(({ sides }) => sides.flatMap((side) => REF_FIELDS.map((k) => side[k]))),
    ...said.flatMap((keys) => REF_FIELDS.flatMap((k) => keys.get(k) ?? [])),
  ];
  const nowAt = await mergedInto(runner, ns, dedupList(refs.filter((ref) => (ref ?? null) !== null) as string[]));
  const states = (values: readonly unknown[] | undefined, key: string, value: unknown): boolean => {
    const at = (v: unknown): unknown => (REF_FIELDS.includes(key) ? (nowAt.get(v as string) ?? v) : v);
    return (values ?? []).some((v) => sameValue(key, at(value), at(v)));
  };
  const keeps = facts.filter(({ kind, from, to, sides }) => {
    const reached = new Set([from, to]);
    for (const fact of reached) for (const next of became.get(fact) ?? []) reached.add(next);
    const held = sides.flatMap((side) => Object.entries(factValues(kind, side)));
    return [...reached].some((fact) =>
      held.some(([k, v]) => states(gone.get(fact)?.get(k), k, v) && !states(kept.get(fact)?.get(k), k, v)),
    );
  });
  return dedupList(keeps.map(({ merge }) => merge));
}

/**
 * Take the property values and fields only an erased source stated off the preferences and decisions that stay, every
 * preference version included. Each goes back to what other evidence had last stated by then, a removal included.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param erased (readonly Props[]): the erased source's evidence rows.
 * @param others (readonly Props[]): the other evidence rows of the targets it backs.
 * @param staying (ReadonlySet<string>): the ids that stay, of any kind.
 * @param write (boolean): store the changes, or only work out the references they leave.
 * @return (Promise<Map<string, string | null>>): the about_entity or outcome_entity each preference or decision it
 *   changes is left with, by id.
 */
async function unstateFacts(
  runner: Runner,
  ns: string,
  erased: readonly Props[],
  others: readonly Props[],
  staying: ReadonlySet<string>,
  write: boolean,
): Promise<Map<string, string | null>> {
  const kindOf = (target: string): string => lower(target.split(":", 1)[0]!);
  const statements = (rows: readonly Props[]): Map<string, Map<string, Statement[]>> => {
    const out = new Map<string, Map<string, Statement[]>>();
    for (const row of [...rows].sort((a, b) => comparePy(idOf(a), idOf(b)))) {
      const target = row.target_id as string;
      if (!staying.has(target) || !(kindOf(target) in FACT_FIELDS)) continue;
      for (const [key, said] of Object.entries(evidenceValues(row).said ?? {})) {
        const keys = out.get(target) ?? new Map<string, Statement[]>();
        out.set(target, keys.set(key, [...(keys.get(key) ?? []), ...said]));
      }
    }
    for (const keys of out.values()) for (const said of keys.values()) said.sort((a, b) => comparePy(a[1], b[1]));
    return out;
  };
  const [gone, kept] = [statements(erased), statements(others)];
  const refs = [...gone.keys()].flatMap((t) =>
    [gone, kept].flatMap((held) => {
      const keys = held.get(t);
      return keys === undefined ? [] : REF_FIELDS.filter((k) => keys.has(k)).map((k) => [keys, k, held] as const);
    }),
  );
  const named = refs.flatMap(([keys, k]) => keys.get(k)!.flatMap(([ref]) => (ref === null ? [] : [ref as string])));
  const nowAt = await mergedInto(runner, ns, named);
  for (const [keys, k, held] of refs) {
    const given = keys.get(k)!.filter(([ref]) => held === gone || ref === null || nowAt.has(ref as string));
    keys.set(
      k,
      given.map(([ref, at, via]) => [nowAt.get(ref as string) ?? ref, at, via]),
    );
  }
  const left = (target: string, held: JsonObject, at: string): JsonObject => {
    const out: Props = { ...held };
    for (const [key, said] of gone.get(target)!) {
      const stored = held[key] ?? null;
      const value = REF_FIELDS.includes(key) ? (nowAt.get(stored as string) ?? stored) : stored;
      const same = said.filter(([v, when]) => sameValue(key, v, value) && (v !== null || comparePy(when, at) <= 0));
      if (!same.length) continue;
      const also = kept.get(target)?.get(key) ?? [];
      const last = same.findLast(([, when]) => comparePy(when, at) <= 0)?.[1] ?? "";
      const before = also.filter(([, when]) => comparePy(when, last) <= 0).slice(-1);
      const later = also.filter(([, when]) => comparePy(when, last) > 0);
      if ([...before, ...later].some(([v]) => sameValue(key, v, value))) continue;
      out[key] = also.findLast(([, when]) => comparePy(when, at) <= 0)?.[0] ?? null;
    }
    return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== null)) as JsonObject;
  };

  const refsLeft = new Map<string, string | null>();
  const edges: EdgeWrite[] = [];
  for (const pid of [...gone.keys()].filter((t) => kindOf(t) === "preference")) {
    const versions = await typedEdgeVersions(runner, ns, pid, isPreferenceType);
    for (const { type, from_id, to_id, props } of versions.sort((a, b) => revisionOf(a) - revisionOf(b))) {
      const properties = loadsStored<JsonObject>(props, "properties_json", {}, "object");
      const held = factValues("preference", { ...props, properties });
      const now = left(pid, held, props.created_at as string);
      refsLeft.set(pid, (now.about_entity as string | undefined) ?? null);
      if (deepEqual(now, held)) continue;
      const given = Object.entries(now).filter(([k]) => k.startsWith("properties."));
      const changed = {
        strength: now.strength ?? null,
        about_entity: refsLeft.get(pid)!,
        properties_json: dumps(Object.fromEntries(given.map(([k, v]) => [k.slice("properties.".length), v]))),
      };
      edges.push([type, from_id, to_id, { ...props, ...changed }]);
    }
  }
  if (write) for (const batch of batches(edges)) await runner.createEdges(ns, L_PROFILE, L_ENTITY, batch);
  const tids = [...gone.keys()].filter((t) => kindOf(t) === "decision");
  for (const trace of await getTraces(runner, ns, tids)) {
    const held = factValues("decision", trace);
    const kept_ = left(trace.id, held, toIso(now())!);
    const field = (key: string) => (kept_[key] as string | undefined) ?? null;
    refsLeft.set(trace.id, field("outcome_entity"));
    if (!write || deepEqual(kept_, held)) continue;
    await upsertTrace(runner, ns, {
      ...trace,
      tid: trace.id,
      step_rel_ids: trace.steps.map((s) => s.relation_id),
      summary: field("summary"),
      rationale: field("rationale"),
      outcome_entity: field("outcome_entity"),
      alternative_entities: trace.alternative_entities.filter(
        (a) => a !== field("outcome_entity") || a === trace.outcome_entity,
      ),
    });
  }
  return refsLeft;
}

/**
 * Erase a stored source for good: retire it, delete the facts only it wrote and the merges that moved its
 * evidence, settle the max_count endpoints and what the LLM judge retired only after those deletes so a fact they
 * displaced comes back from its own start, take its own values off what stays and tombstones, then delete its
 * evidence, passages, versions, and node. A fact or entity also written without a source is kept, and so is an entity
 * that a kept fact still references, marked KEPT so the next source is not taken for a second writer. Who first wrote
 * a preference or decision that stays is recorded, as HAND or in the sourced_from of its other evidence, since erasing
 * the source takes the proof away.
 *
 * An entity with a whole source count (see lockHubs) has other sources, so all its evidence is read only when the
 * source may be the only one that stated something it holds, or still counts once retired.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string): the source id.
 * @param caps (ReadonlyMap<string, RelationCap> | null): the schema's max_count limits, or null without a schema.
 * @param dryRun (boolean): only count what would go and write nothing.
 * @return (SourceErased): the delete counts, the erased fact ids, and the counts of versions, passages, and evidence records removed.
 */
export async function eraseSource(
  runner: Runner,
  ns: string,
  sourceId: string,
  caps: ReadonlyMap<string, RelationCap> | null = null,
  dryRun = false,
): Promise<SourceErased> {
  const nodeId = ids.sourceNodeId(sourceId);
  if (!dryRun) await lockKeys(runner, ns, [nodeId]);
  if ((await runner.getNode(ns, L_SOURCE, nodeId)) === null) {
    throw new NotFoundError("Source", sourceId, undefined, { namespace: ns });
  }
  const rows = await scan(nodeListing(runner, ns, L_EVIDENCE, { equals: { source_id: sourceId } }), BATCH);
  const evidence = rows.map(idOf);
  const targets = dedupList(rows.map((row) => row.target_id as string));
  const hubs = new Set((await lockHubs(runner, ns, targets, !dryRun))[0].counts.keys());
  const support = await evidenceRowsOf(
    runner,
    ns,
    targets.filter((target) => !hubs.has(target)),
  );
  const others = [...support.values()]
    .flat()
    .filter((row) => (row.source_id ?? null) !== sourceId && row.source_version !== KEPT.source_version);
  const hand = await writtenByHand(runner, ns, targets, support);
  const backing = others.filter((row) => row.source_version !== EDITED.source_version);
  const shared = new Set([...hand, ...hubs, ...backing.map((row) => row.target_id as string)]);
  const kinds = new Map<string, string[]>([
    ["relation", []],
    ["preference", []],
    ["decision", []],
    ["entity", []],
  ]);
  for (const target of targets) {
    if (shared.has(target)) continue;
    const kind = lower(target.split(":", 1)[0]!);
    kinds.get(kinds.has(kind) ? kind : "entity")!.push(target);
  }
  const stepped = await tracesTouchingRelations(runner, ns, kinds.get("relation")!);
  const decisions = dedupList([...kinds.get("decision")!, ...[...stepped.keys()].sort(comparePy)]);
  const gone = new Set([...kinds.get("relation")!, ...kinds.get("preference")!, ...decisions]);
  const staying = new Set([...shared].filter((t) => !gone.has(t)));
  const refs = await unstateFacts(runner, ns, rows, others, staying, false);
  const held = await entitiesHeld(runner, ns, kinds.get("entity")!, gone, refs);
  const entities = kinds.get("entity")!.filter((eid) => !held.has(eid));
  const merges = dedupList([
    ...rows.flatMap((row) => evidenceVia(row).flatMap((entry) => entry.split(" ").filter(Boolean))),
    ...(await mergesKeeping(runner, ns, rows, others)),
  ]);
  const stored = await versionNodes(runner, ns, sourceId);
  const versions = stored.map(idOf);
  const chunks = await edgesAt(
    runner,
    ns,
    { from_label: L_SOURCE_VERSION, to_label: L_CHUNK, type: R_HAS_CHUNK },
    "from_in",
    versions,
  );
  const counts: SourceErased = {
    ...NO_DELETES,
    warnings: [],
    erased: [...gone, ...entities].sort(comparePy),
    source_versions: versions.length,
    passages: chunks.length,
    evidence: evidence.length,
  };
  if (dryRun) return counts;
  const starts = await firstWritten(runner, ns, [...shared].sort(comparePy));
  const told = others.flatMap((row): NodeRow[] => {
    const start = starts.get(row.target_id as string);
    if (start === undefined || hand.has(row.target_id as string)) return [];
    return [[idOf(row), { ...row, sourced_from: toIso(start)! }]];
  });
  const byHand = others.filter((row) => row.source_version === HAND.source_version);
  const recorded = new Map(byHand.map((row) => [row.target_id as string, row]));
  for (const tid of [...hand].sort(comparePy)) {
    const row = recorded.get(tid) ?? encodeEvidenceProps({ ns, id: handId(tid), target_id: tid, evidence: HAND });
    told.push([idOf(row), { ...row, created_at: toIso(starts.get(tid)!)! }]);
  }
  for (const eid of [...held].sort(comparePy)) {
    const id = handId(eid, KEPT);
    told.push([id, encodeEvidenceProps({ ns, id, target_id: eid, evidence: KEPT })]);
  }
  for (const batch of batches(told)) await runner.upsertNodes(ns, L_EVIDENCE, batch);
  const known = now();
  const erased = new Set(kinds.get("preference")!);
  const retired = await removeSource(runner, ns, sourceId, known, known, null, false, erased);
  const versionsOf = await relationVersions(runner, ns, kinds.get("relation")!);
  const newest = [...versionsOf.values()].map((edges) => newestEdge(edges)!);
  for (const eid of [...new Set(newest.map((e) => e.from_id))].sort(comparePy)) {
    await runner.lockNode(ns, L_ENTITY, eid);
  }
  const deleted = [await deleteRelations(runner, ns, kinds.get("relation")!, caps, "delete", false, sourceId)];
  const kept = (retired?.[0] ?? []).filter((rid) => !gone.has(rid));
  const stated = (ids: string[]) => statedElsewhere(runner, ns, sourceId, ids);
  const heirs = successors(newest);
  const moved = new Map([...heirs].filter((heir): heir is [string, string] => heir[1] !== null));
  const repointed = newest.filter((e) => moved.has(idOf(e.props)));
  await repointRetired(runner, ns, repointed, moved, true);
  counts.restored_relations += await resettleRetired(runner, ns, kept, caps, known, stated, undefined, undefined, true);
  const withdrawn = newest.filter((e) => heirs.get(idOf(e.props)) === null);
  const back = await freedBy(runner, ns, withdrawn, stated, true);
  counts.restored_relations += await resettleEndpoints(
    runner,
    ns,
    [],
    caps,
    known,
    false,
    stated,
    new Set(),
    false,
    back,
  );
  for (const pid of kinds.get("preference")!) {
    if ((await typedEdgeVersions(runner, ns, pid, isPreferenceType)).length) {
      deleted.push(await deletePreference(runner, ns, pid));
    }
  }
  counts.deleted_decisions += await deleteTraces(runner, ns, new Map(decisions.map((tid) => [tid, new Set()])));
  await unstateFacts(runner, ns, rows, others, staying, true);
  deleted.push(await deleteEntities(runner, ns, entities, caps));
  for (const result of deleted) {
    for (const key of Object.keys(NO_DELETES).filter((k) => k !== "warnings") as DeleteCount[]) {
      counts[key] += result[key];
    }
    counts.warnings.push(...result.warnings);
  }
  const cited = rows.filter((row) => shared.has(row.target_id as string));
  const counted = await liveSources(runner, ns, cited);
  const unchanged = await unchangedHubs(runner, ns, sourceId, rows, hubs);
  const unread = [...hubs].filter((eid) => !unchanged.has(eid) || counted.has(eid)).sort(comparePy);
  const late = [...(await evidenceRowsOf(runner, ns, unread)).values()].flat();
  others.push(...late.filter((row) => (row.source_id ?? null) !== sourceId));
  const changing = new Set([...shared, ...held].filter((target) => !unchanged.has(target)));
  await unstate(runner, ns, sourceId, rows, others, changing, stored);
  await unstateDeleted(runner, ns, sourceId);
  await dropMerges(runner, ns, merges, new Set(evidence), shared);
  const [whole] = await lockHubs(runner, ns, shared);
  const uncounted = [...new Set([...shared, ...held])].filter((target) => !whole.counts.has(target));
  await dropWitnesses(runner, ns, uncounted.sort(comparePy));
  const remaining = others.filter((row) => counted.has(row.target_id as string));
  const left = await liveSources(runner, ns, remaining);
  const sizes = [...counted.keys()].map((target) => [target, left.get(target)?.size ?? 0] as const);
  await writeSourceCounts(runner, ns, new Map(sizes));
  const doomed: Array<[string, string[]]> = [
    [L_EVIDENCE, evidence],
    [L_CHUNK, chunks.map((edge) => edge.to_id)],
    [L_SOURCE_VERSION, versions],
  ];
  for (const [label, list] of doomed) for (const batch of batches(list)) await runner.deleteNodes(ns, label, batch);
  await runner.deleteNode(ns, L_SOURCE, nodeId);
  return counts;
}

/**
 * Describe stored sources: their versions, the current one, when each was retired, and what it backs.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sources (readonly Props[]): the source nodes.
 * @return (SourceInfo[]): the sources, in the given order.
 */
async function sourceInfos(runner: Runner, ns: string, sources: readonly Props[]): Promise<SourceInfo[]> {
  const sourceIds = sources.map((row) => row.source_id as string);
  const versions = new Map<string, Props[]>(sourceIds.map((id) => [id, []]));
  const targets = new Map<string, Set<string>>(sourceIds.map((id) => [id, new Set()]));
  const stored = await nodesWhere(runner, ns, L_SOURCE_VERSION, "source_id", sourceIds);
  for (const row of stored) versions.get(row.source_id as string)!.push(row);
  const filter = { from_label: L_SOURCE, to_label: L_SOURCE_VERSION, type: R_HAS_VERSION };
  const marked = stored.filter((v) => (v.replaced_by ?? null) !== null).map(idOf);
  const replaced = new Set((await edgesAt(runner, ns, filter, "to_in", marked)).map((edge) => edge.to_id));
  for (const batch of batches(sourceIds)) {
    for await (const rows of pages(nodeListing(runner, ns, L_EVIDENCE, { any_of: { source_id: batch } }), BATCH)) {
      for (const row of rows) {
        if (!replaced.has(row.source_version as string))
          targets.get(row.source_id as string)!.add(row.target_id as string);
      }
    }
  }
  return sources.map((row) => {
    const id = row.source_id as string;
    return sourceInfo(row, versions.get(id)!, targets.get(id)!);
  });
}

/**
 * Describe one stored source from its version nodes and the ids it backs.
 *
 * @param row (Props): the source node.
 * @param stored (readonly Props[]): its version nodes.
 * @param targets (ReadonlySet<string>): the ids with evidence from a version of it that was not replaced.
 * @return (SourceInfo): the source.
 */
function sourceInfo(row: Props, stored: readonly Props[], targets: ReadonlySet<string>): SourceInfo {
  const rows = [...stored].sort(
    (a, b) => comparePy(a.created_at as string, b.created_at as string) || comparePy(a.id as string, b.id as string),
  );
  const current = unreplaced(rows);
  const ended = rows.filter((v) => v.replaced_at).map((v) => fromIso(v.replaced_at as string)!.getTime());
  const kinds: Record<string, number> = { relation: 0, preference: 0, decision: 0, entity: 0 };
  for (const target of targets) {
    const kind = target.split(":", 1)[0]!;
    kinds[kind in kinds ? kind : "entity"]! += 1;
  }
  const versions = rows.map(decodeSourceVersion);
  return {
    id: row.id as string,
    source_id: row.source_id as string,
    source_version: current.at(-1) ?? null,
    versions,
    created_at: versions[0]?.created_at ?? null,
    retired_at: ended.length && !current.length ? new Date(Math.max(...ended)) : null,
    entities: kinds.entity!,
    relations: kinds.relation!,
    preferences: kinds.preference!,
    decisions: kinds.decision!,
  };
}

/**
 * Look up a stored source by its id.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string): the source id.
 * @return (SourceInfo | null): the source, or null when the namespace never stored it.
 */
export async function getSource(runner: Runner, ns: string, sourceId: string): Promise<SourceInfo | null> {
  const row = await runner.getNode(ns, L_SOURCE, ids.sourceNodeId(sourceId));
  return row === null ? null : (await sourceInfos(runner, ns, [row]))[0]!;
}

/**
 * List the evidence that quotes a source for a current relation, leaving out records from replaced versions.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string): the source id.
 * @param at (AsOf | null): the default read's time (see readAt), whose scheduled versions decide what is current.
 * @return (Array<[string, Evidence]>): each relation id with its evidence, by evidence id; throws NotFoundError when the source is not stored and no evidence cites it.
 */
export async function sourceQuotes(
  runner: Runner,
  ns: string,
  sourceId: string,
  at: AsOf | null,
): Promise<Array<[string, Evidence]>> {
  const rows = await scan(nodeListing(runner, ns, L_EVIDENCE, { equals: { source_id: sourceId } }), BATCH);
  if (!rows.length && (await runner.getNode(ns, L_SOURCE, ids.sourceNodeId(sourceId))) === null) {
    throw new NotFoundError("Source", sourceId, undefined, { namespace: ns });
  }
  const quoted = rows.filter((row) => pyStrip((row.quote as string | null | undefined) ?? ""));
  const versions = await evidenceVersions(runner, ns, quoted);
  const live = quoted.filter((row) => !versions.get(row.source_version as string)?.replaced_by);
  const edges = await relationVersions(runner, ns, dedupList(live.map((row) => row.target_id as string)));
  const current = (rid: string): boolean =>
    at?.scheduled?.has(rid)
      ? at.scheduled.get(rid) !== null
      : (edges.get(rid)?.some((edge) => Boolean(edge.props.is_current)) ?? false);
  return live
    .filter((row) => current(row.target_id as string))
    .map((row) => [row.target_id as string, decodeEvidence(row)]);
}

/**
 * List stored sources in id order.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param args ({ skip: number; limit: number; after?: string | null }): the page window and the node id to list after.
 * @return (SourceInfo[]): the sources.
 */
export async function listSources(
  runner: Runner,
  ns: string,
  args: { skip: number; limit: number; after?: string | null },
): Promise<SourceInfo[]> {
  const rows = await runner.matchNodes(ns, L_SOURCE, { skip: args.skip, limit: args.limit, id_gt: args.after });
  return sourceInfos(runner, ns, rows);
}

/**
 * Read the evidence rows of some targets.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param ids (readonly string[]): the target ids.
 * @return (Map<string, Props[]>): the rows by target id, without the targets that have none.
 */
async function evidenceRowsOf(runner: Runner, ns: string, ids: readonly string[]): Promise<Map<string, Props[]>> {
  const support = new Map<string, Props[]>();
  for (const row of await nodesWhere(runner, ns, L_EVIDENCE, "target_id", ids)) {
    const target = row.target_id as string;
    const rows = support.get(target);
    if (rows === undefined) support.set(target, [row]);
    else rows.push(row);
  }
  return support;
}

/**
 * Read the evidence of some targets, and tell which records still count once a source keeps only one version.
 *
 * Evidence recorded by hand has no stored version and always counts, and so does the record of a hand write until
 * relations.end ends the relation.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string): the source id.
 * @param keep (string | null): the version of the source that stays current, or null when none does.
 * @param ids (readonly string[]): the target ids.
 * @param restated (boolean): evidence from this source no longer counts, whatever its version.
 * @return ([Map<string, Props[]>, (r: Props) => boolean]): the evidence rows by target id, and whether a row still counts.
 */
async function sourceSupport(
  runner: Runner,
  ns: string,
  sourceId: string,
  keep: string | null,
  ids: readonly string[],
  restated = false,
): Promise<[Map<string, Props[]>, (r: Props) => boolean]> {
  const support = await evidenceRowsOf(runner, ns, ids);
  const others = dedupList(
    [...support.values()]
      .flat()
      .filter((r) => r.source_id !== sourceId)
      .map((r) => r.source_version as string),
  );
  const replaced = new Set(
    [...(await nodesById(runner, ns, L_SOURCE_VERSION, others))].filter(([, row]) => row.replaced_by).map(([sv]) => sv),
  );
  const active = (r: Props): boolean =>
    isHand(r)
      ? handStands(r)
      : r.source_version === `${r.source_id}:manual` ||
        (r.source_id === sourceId ? !restated && r.source_version === keep : !replaced.has(r.source_version as string));
  return [support, active];
}

/**
 * Delete the stand-in entities only withdrawn versions of a source stated, not edited since, that no fact uses.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string): the source that no longer states them.
 * @param candidates (string[]): the candidate ids, of any kind.
 * @param standIn (string): the type extraction gives a name it could not type.
 * @return (Promise<void>): nothing.
 */
export async function dropStandIns(
  runner: Runner,
  ns: string,
  sourceId: string,
  candidates: readonly string[],
  standIn: string,
): Promise<void> {
  const found = new Map(
    [...(await nodesById(runner, ns, L_ENTITY, [...candidates].sort(comparePy)))].filter(
      ([, row]) => row.type === standIn && !row.placeholder,
    ),
  );
  if (!found.size) return;
  const [support, active] = await sourceSupport(runner, ns, sourceId, null, [...found.keys()], true);
  const micros = (iso: unknown) => epochMicros(fromIso(iso as string)!);
  const loose = [...found].flatMap(([eid, row]) => {
    const rows = support.get(eid) ?? [];
    const older = rows.some((r) => r.created_at && micros(row.created_at) < micros(r.created_at));
    const edited = rows.every((r) => r.created_at && micros(r.created_at) < micros(row.updated_at ?? row.created_at));
    const kept = rows.some(active) || older || edited;
    return rows.length && !kept ? [eid] : [];
  });
  if (!loose.length) return;
  const used = new Set<string>();
  const current = { to_label: L_ENTITY, current_only: true };
  for (const edge of [
    ...(await edgesAt(runner, ns, { ...current, from_label: L_ENTITY }, "from_in", loose)),
    ...(await edgesAt(runner, ns, { ...current, from_label: L_ENTITY }, "to_in", loose)),
    ...(await edgesAt(runner, ns, { ...current, from_label: L_PROFILE }, "to_in", loose)),
  ]) {
    used.add(edge.from_id);
    used.add(edge.to_id);
  }
  const profiles = loose.map(ids.profileId);
  for (const edge of await edgesAt(runner, ns, { from_label: L_PROFILE, current_only: true }, "from_in", profiles)) {
    used.add(edge.props.subject_entity as string);
  }
  for (const edge of await preferencesAbout(runner, ns, new Set(loose))) used.add(edge.props.about_entity as string);
  const tids = new Set(await tracesNamingEntities(runner, ns, loose));
  for (const tid of (await tracesTouchingEntities(runner, ns, loose)).keys()) tids.add(tid);
  for (const trace of await getTraces(runner, ns, [...tids].sort(comparePy))) {
    if (trace.status === "reversed") continue;
    for (const eid of [trace.actor_entity, trace.outcome_entity, ...trace.alternative_entities]) if (eid) used.add(eid);
    for (const step of trace.steps) used.add(step.from_entity).add(step.to_entity);
  }
  await deleteEntities(
    runner,
    ns,
    loose.filter((eid) => !used.has(eid)),
  );
}

/**
 * Keep the relations no source withdrew besides one: stated by hand, by a current version of another source, or with no evidence at all.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string): the source whose evidence does not count.
 * @param ids (string[]): the relation ids.
 * @return (Set<string>): the ids kept.
 */
async function statedElsewhere(runner: Runner, ns: string, sourceId: string, ids: string[]): Promise<Set<string>> {
  const [support, active] = await sourceSupport(runner, ns, sourceId, null, ids);
  return new Set(ids.filter((rid) => !support.get(rid)?.length || support.get(rid)!.some(active)));
}

/**
 * Read when some preferences and decisions were written, or rewritten since a source retired them.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param ids (readonly string[]): the candidate ids, of any kind.
 * @return (Map<string, Date>): the time by id, without the ids of other kinds and those still retired.
 */
async function firstWritten(runner: Runner, ns: string, ids: readonly string[]): Promise<Map<string, Date>> {
  const traces = await nodesById(runner, ns, L_TRACE, ids);
  const starts = new Map<string, Date>();
  for (const tid of ids) {
    const trace = traces.get(tid);
    if (trace !== undefined) {
      starts.set(tid, fromIso(trace.created_at as string)!);
      continue;
    }
    if (!tid.startsWith("preference:")) continue;
    const edges = (await typedEdgeVersions(runner, ns, tid, isPreferenceType)).sort(
      (a, b) => revisionOf(a) - revisionOf(b),
    );
    const cut = edges.reduce((at, e, i) => (bySource(e.props.invalidated_by) ? i + 1 : at), 0);
    if (cut < edges.length) starts.set(tid, fromIso(edges[cut].props.created_at as string)!);
  }
  return starts;
}

/**
 * Keep the preferences and decisions with the record of a hand write, and those no current source stated when
 * written, or rewritten since a source retired.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param ids (readonly string[]): the candidate ids.
 * @param support (ReadonlyMap<string, Props[]>): the evidence rows by target id.
 * @return (Set<string>): the ids written by hand.
 */
async function writtenByHand(
  runner: Runner,
  ns: string,
  ids: readonly string[],
  support: ReadonlyMap<string, Props[]>,
): Promise<Set<string>> {
  const starts = await firstWritten(runner, ns, ids);
  const versions = await evidenceVersions(
    runner,
    ns,
    [...starts.keys()].flatMap((tid) => support.get(tid) ?? []),
  );
  const hand = new Set<string>();
  for (const [tid, start] of starts) {
    const rows = (support.get(tid) ?? []).filter((r) => r.source_version !== EDITED.source_version);
    const stated = rows.some(
      (r) =>
        (r.sourced_from && knownBy(start, fromIso(r.sourced_from as string))) ||
        (r.created_at &&
          knownBy(fromIso(r.created_at as string), start) &&
          !replacedBy(versions.get(r.source_version as string), start)),
    );
    if (rows.some(isHand) || !stated) hand.add(tid);
  }
  return hand;
}

/**
 * Keep every stored value of a decision written by hand over the ones a source states.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string): the source that states the decision.
 * @param dec (ParsedDecisionTraceInput): the decision as the source states it.
 * @param stored (DecisionTrace): the stored trace with the same id.
 * @return ([ParsedDecisionTraceInput & { status: Status }, InsertWarning[]] | null): the decision to write, with a "stored_kept" warning when the source gives another value, or null when the stored one was not written by hand.
 */
export async function keepHandWritten(
  runner: Runner,
  ns: string,
  sourceId: string,
  dec: ParsedDecisionTraceInput,
  stored: DecisionTrace,
): Promise<[ParsedDecisionTraceInput & { status: Status }, InsertWarning[]] | null> {
  const support = new Map([[stored.id, await nodesWhere(runner, ns, L_EVIDENCE, "target_id", [stored.id])]]);
  if (!(await writtenByHand(runner, ns, [stored.id], support)).size) return null;
  const steps = stored.steps.map((s) => s.relation_id);
  const alternatives = dedupList(dec.alternative_entities);
  const given: Array<[string, unknown, unknown]> = [
    ["title", ids.normalizeText(dec.title), stored.title],
    ["steps", dec.steps.length ? dec.steps : null, steps],
    ["actor_entity", dec.actor_entity, stored.actor_entity],
    ["summary", dec.summary, stored.summary],
    ["rationale", dec.rationale, stored.rationale],
    ["outcome_entity", dec.outcome_entity, stored.outcome_entity],
    ["alternative_entities", alternatives.length ? alternatives : null, stored.alternative_entities],
    ["status", dec.status, stored.status],
    ["event_time", toIso(dec.event_time ?? null), toIso(stored.event_time)],
  ];
  const kept = given.filter(([, value, was]) => value != null && dumps(value) !== dumps(was)).map(([name]) => name);
  const message = `decision ${stored.id} was written by hand, so it keeps its stored ${kept.join(", ")} over what source ${sourceId} states`;
  const { title, actor_entity, summary, rationale, outcome_entity, alternative_entities, status, event_time } = stored;
  return [
    {
      ...{ id: stored.id, title, steps, actor_entity, summary, rationale },
      ...{ outcome_entity, alternative_entities, status, event_time },
    },
    kept.length ? [insertWarning("stored_kept", message)] : [],
  ];
}

/**
 * The newest versions of the opposite stances the given preferences retired.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param retired (readonly EdgeRow[]): the edge rows of the retiring preferences.
 * @return (Promise<EdgeRow[]>): the newest edge row of each preference one of them retired.
 */
export async function staleStances(runner: Runner, ns: string, retired: readonly EdgeRow[]): Promise<EdgeRow[]> {
  const gone = new Set(retired.map((edge) => idOf(edge.props)));
  const found = new Map<string, EdgeRow>();
  const keys = dedupList(retired.map((e) => JSON.stringify([e.props.subject_entity, e.props.key])));
  for (const key of keys) {
    const [subject_entity, k] = JSON.parse(key) as [string, string];
    const equals = { subject_entity, key: k };
    for (const edge of await allEdges(runner, ns, { from_label: L_PROFILE, to_label: null, equals })) {
      if (isPreferenceType(edge.type)) keepNewest(found, edge);
    }
  }
  return [...found.values()].filter((e) => !e.props.is_current && gone.has(e.props.invalidated_by as string));
}

/**
 * Make current again, under its own revision, each opposite stance one of the removed preferences retired.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param removed (readonly EdgeRow[]): the edge rows of the deleted preferences, or of the removed versions, read before.
 * @param own (boolean): only the stances a removed version retired when it was written.
 */
export async function reinstateStances(
  runner: Runner,
  ns: string,
  removed: readonly EdgeRow[],
  own = false,
): Promise<void> {
  const ends = { is_current: true, invalidated_at: null, invalidated_by: null, invalidated_known_at: null };
  const stamp = (id: unknown, at: unknown): string =>
    JSON.stringify([id, at == null ? null : epochMicros(fromIso(at)!)]);
  const wrote = new Set(removed.map((e) => stamp(e.props.id, e.props.created_at)));
  const stale = (await staleStances(runner, ns, removed)).filter(
    (e) => !own || wrote.has(stamp(e.props.invalidated_by, e.props.invalidated_known_at)),
  );
  const rows: EdgeWrite[] = stale.map((e) => [e.type, e.from_id, e.to_id, { ...e.props, ...ends }]);
  precheckEdges(runner, ns, L_PROFILE, L_ENTITY, rows);
  if (rows.length) await runner.createEdges(ns, L_PROFILE, L_ENTITY, rows);
}

/**
 * Bring back the opposite stances some retired or deleted preferences had superseded that are still stated.
 *
 * One comes back as a new current revision that starts when the preference that superseded it was retired, or at its
 * own start when that preference was deleted or is erased.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param retired (readonly EdgeRow[]): the edge rows of the retired or deleted preferences, read before.
 * @param support ((ids: string[]) => Promise<[Map<string, Props[]>, (r: Props) => boolean]>): given ids, reads their evidence rows and whether a row still counts.
 * @param at (Date | null): when the preferences were retired, or null when they were deleted.
 * @param known (Date): the timestamp of the write.
 * @param erased (ReadonlySet<string>): the ids of the preferences about to be deleted for good, which no longer count
 *   as having held until they were retired.
 * @return (string[]): the ids of the preferences that came back.
 */
async function restoreStances(
  runner: Runner,
  ns: string,
  retired: readonly EdgeRow[],
  support: (ids: string[]) => Promise<[Map<string, Props[]>, (r: Props) => boolean]>,
  at: Date | null,
  known: Date,
  erased: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  const stale = await staleStances(runner, ns, retired);
  if (!stale.length) return [];
  const ids = stale.map((edge) => idOf(edge.props));
  const [rows, active] = await support(ids);
  const hand = await writtenByHand(runner, ns, ids, rows);
  const held = retired.filter((e) => !erased.has(idOf(e.props)));
  const ends = new Map(at === null ? [] : held.map((e) => [idOf(e.props), fromIso(e.props.invalidated_at) ?? at]));
  const restored: EdgeWrite[] = [];
  for (const edge of stale) {
    const pid = idOf(edge.props);
    if (!hand.has(pid) && !(rows.get(pid) ?? []).some(active)) continue;
    const start = effectiveTime(preferenceOf(edge));
    const when = ends.get(edge.props.invalidated_by as string) ?? start;
    const props = {
      ...edge.props,
      revision: revisionOf(edge) + 1,
      event_time: toIso(start > when ? start : when),
      created_at: toIso(known),
      is_current: true,
      invalidated_at: null,
      invalidated_by: null,
      invalidated_known_at: null,
    };
    restored.push([edge.type, edge.from_id, edge.to_id, props]);
  }
  precheckEdges(runner, ns, L_PROFILE, L_ENTITY, restored);
  if (restored.length) {
    await schedule(
      runner,
      ns,
      restored.map(([, , , props]) => props),
    );
    await runner.createEdges(ns, L_PROFILE, L_ENTITY, restored);
  }
  return restored.map(([, , , props]) => idOf(props));
}

/**
 * Read the effective start of a source version's most recent activation.
 * @param row (Props): the stored source version.
 * @param history (Array<Record<string, string | null>>): its decoded replacements_json.
 * @return (Date): its most recent restore time or its first effective time.
 */
function sourceVersionStart(row: Props, history: Array<Record<string, string | null>>): Date {
  let following: Record<string, string | null> | undefined;
  for (const replacement of [...history].reverse()) {
    const restored = fromIso(replacement.valid_until);
    const shortened =
      restored !== null &&
      following !== undefined &&
      following.known_at === replacement.until &&
      epochMicros(restored) === epochMicros(fromIso(replacement.at)!) &&
      epochMicros(fromIso(following.at)!) <= epochMicros(restored);
    if (restored !== null && !shortened) return restored;
    following = replacement;
  }
  return fromIso(row.event_time ?? row.created_at)!;
}

/**
 * Find the version of a source that takes effect first after a time, other than the one being written.
 *
 * @param rows (Props[]): every stored version of the source.
 * @param keep (string): the version being added or restored.
 * @param at (Date): when that version takes effect.
 * @param histories (Map<string, Array<Record<string, string | null>>>): each version's decoded replacements_json, by id.
 * @return ({ id: string; start: Date } | undefined): the next version's id and start, or undefined when none starts later.
 */
function nextVersion(
  rows: Props[],
  keep: string,
  at: Date,
  histories: Map<string, Array<Record<string, string | null>>>,
): { id: string; start: Date } | undefined {
  const atMicros = epochMicros(at);
  return rows
    .map((row) => ({ id: idOf(row), start: sourceVersionStart(row, histories.get(idOf(row))!) }))
    .filter(({ id, start }) => id !== keep && epochMicros(start) > atMicros)
    .sort((a, b) => epochMicros(a.start) - epochMicros(b.start) || comparePy(a.id, b.id))[0];
}

/**
 * List the ids one version of a source has evidence on.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string): the source id.
 * @param version (string): the source version.
 * @return (string[]): the target ids, sorted.
 */
async function versionTargets(runner: Runner, ns: string, sourceId: string, version: string): Promise<string[]> {
  const equals = { source_id: sourceId, source_version: version };
  const rows = await scan(nodeListing(runner, ns, L_EVIDENCE, { equals }), BATCH);
  return [...new Set(rows.map((row) => row.target_id as string))].sort(comparePy);
}

/**
 * End the relations of a backfilled source version, and of the version it cuts short, where their windows end.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string): the source id.
 * @param keep (string): the backfilled version.
 * @param head (string | null): the version that stays current, or null when none does.
 * @param rows (Props[]): every stored version of the source, as read before the backfill's marks.
 * @param histories (Map<string, Array<Record<string, string | null>>>): each version's decoded replacements_json, by id.
 * @param at (Date): when the backfilled version takes effect.
 * @param known (Date): the timestamp of the write.
 * @param stated (readonly string[]): the ids the backfilled version has evidence on.
 * @param whole (ReadonlyMap<string, number>): the ids other sources are known to state still (see lockHubs).
 */
async function endBackfill(
  runner: Runner,
  ns: string,
  sourceId: string,
  keep: string,
  head: string | null,
  rows: Props[],
  histories: Map<string, Array<Record<string, string | null>>>,
  at: Date,
  known: Date,
  stated: readonly string[],
  whole: ReadonlyMap<string, number>,
): Promise<void> {
  const later = nextVersion(rows, keep, at, histories);
  if (later === undefined) return;
  const unsure = stated.filter((rid) => !whole.has(rid));
  const [support, active] = await sourceSupport(runner, ns, sourceId, head, unsure);
  const retirements: Array<readonly [EdgeRow, string, Date]> = [];
  for (const rid of unsure) {
    if ((support.get(rid) ?? []).some(active)) continue;
    const edge = await runner.getCurrentEdge(ns, rid);
    if (edge !== null && isRelationType(edge.type) && (edge.props.certified_at ?? null) === null) {
      retirements.push([edge, later.id, later.start]);
    }
  }
  const atMicros = epochMicros(at);
  const backfilled = new Set(stated);
  for (const row of rows) {
    const start = epochMicros(sourceVersionStart(row, histories.get(idOf(row))!));
    const end = fromIso(row.replaced_at);
    if (idOf(row) === keep || start > atMicros || end === null || epochMicros(end) <= atMicros) continue;
    for (const rid of await versionTargets(runner, ns, sourceId, idOf(row))) {
      if (backfilled.has(rid)) continue;
      const edge = newestEdge(await typedEdgeVersions(runner, ns, rid, isRelationType));
      if (edge !== null && edge.props.invalidated_by === row.replaced_by) retirements.push([edge, keep, at]);
    }
  }
  await retireRelations(runner, ns, retirements, known);
}

/**
 * Close a backfilled source version at the next version's effective start.
 * @param rows (Props[]): every stored version of the source.
 * @param keep (string): the version being added or restored.
 * @param at (Date): when the version takes effect.
 * @param known (Date): when the graph learned about the write.
 * @param histories (Map<string, Array<Record<string, string | null>>>): each version's decoded replacements_json, by id.
 * @return (NodeRow[] | null): the changed rows, or null for a write at the end of the timeline.
 */
function sourceBackfillMarks(
  rows: Props[],
  keep: string,
  at: Date,
  known: Date,
  histories: Map<string, Array<Record<string, string | null>>>,
): NodeRow[] | null {
  const atMicros = epochMicros(at);
  const later = nextVersion(rows, keep, at, histories);
  if (later === undefined) return null;
  const starts = rows.map((row) => ({
    row,
    id: idOf(row),
    start: sourceVersionStart(row, histories.get(idOf(row))!),
  }));
  const knownAt = toIso(known);
  const marks: NodeRow[] = [];
  for (const { row, id, start } of starts) {
    const end = fromIso(row.replaced_at);
    if (id !== keep && (epochMicros(start) > atMicros || (end && epochMicros(end) <= atMicros))) continue;
    const boundary = id === keep ? later.start : at;
    const successor = id === keep ? later.id : keep;
    if (end !== null && epochMicros(end) === epochMicros(boundary) && row.replaced_by === successor) continue;
    const newEnd = toIso(boundary);
    const history = histories.get(id)!;
    if (end !== null) {
      history.at(-1)!.until = knownAt;
      history.at(-1)!.valid_until = id === keep ? toIso(at) : (row.replaced_at as string);
    }
    history.push({ at: newEnd, by: successor, known_at: knownAt, until: null });
    marks.push([id, { ...row, replaced_at: newEnd, replaced_by: successor, replacements_json: dumps(history) }]);
  }
  return marks;
}

/**
 * Note on the records a source version keeps of some relations that it no longer states them.
 *
 * Its text is the same, so neither the version nor the record tells it apart from one that still does.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rows (readonly Props[]): the evidence rows of the targets it no longer states.
 * @param version (string): the source version.
 * @param at (Date): the timestamp of the write.
 * @return (Promise<void>): nothing.
 */
async function dropStatements(
  runner: Runner,
  ns: string,
  rows: readonly Props[],
  version: string,
  at: Date,
): Promise<void> {
  const own = rows.filter(
    (r) => r.source_version === version && (r.target_id as string).toLowerCase().startsWith("relation:"),
  );
  const changed = own.map((r): NodeRow => {
    const values = addValues(evidenceValues(r), { dropped: [toIso(at)!] });
    return [idOf(r), { ...r, ...valuesProps(values) }];
  });
  for (const batch of batches(changed)) await runner.upsertNodes(ns, L_EVIDENCE, batch);
}

/**
 * Retire the candidates no current evidence supports, mark every version of the source but one replaced, and
 * recount the sources of each candidate and, when the kept version was replaced before or is backfilled, of each of its
 * targets, as they are with the marks stored. The version marks are returned unwritten, for
 * the caller to write last, and then the source count witnesses this drops.
 *
 * A relation or preference is retired at the effective time, and a decision is marked reversed. A preference or
 * decision written by hand stays, and a preference a retired opposite stance superseded comes back when still stated.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string): the source id.
 * @param keep (string | null): the version that stays current, or null when the source is removed.
 * @param by (string): the version stored as invalidated_by and replaced_by.
 * @param stale (Iterable<string>): the candidate ids.
 * @param at (Date): the effective time of the retirements and replacements.
 * @param known (Date): the timestamp of the write.
 * @param restated (boolean): evidence from this source no longer supports a candidate, whatever its version.
 * @param wasCurrent (boolean): the kept version was linked and current before recording it again.
 * @param erased (ReadonlySet<string>): the ids of the preferences about to be deleted for good, which no longer count
 *   as having held until they were retired.
 * @return ([string[], InsertWarning[], NodeRow[], SourceCounts]): the retired relation ids, one warning per decision,
 *   the version marks still to write last, and the counts to pass to keepWitnesses once they are written.
 */
async function supersedeSource(
  runner: Runner,
  ns: string,
  sourceId: string,
  keep: string | null,
  by: string,
  stale: Iterable<string>,
  at: Date,
  known: Date,
  restated = false,
  wasCurrent = false,
  erased: ReadonlySet<string> = new Set(),
): Promise<[string[], InsertWarning[], NodeRow[], SourceCounts]> {
  const rows = await versionNodes(runner, ns, sourceId);
  const histories = new Map(
    rows.map(
      (row) =>
        [idOf(row), loadsStored<Array<Record<string, string | null>>>(row, "replacements_json", [], "array")] as const,
    ),
  );
  const knownAt = toIso(known);
  const historicalMarks = keep === null || wasCurrent ? null : sourceBackfillMarks(rows, keep, at, known, histories);
  const unreplaced = rows.find((row) => idOf(row) !== keep && (row.replaced_by ?? null) === null);
  const head = historicalMarks === null ? keep : unreplaced === undefined ? null : idOf(unreplaced);
  const candidates = [...new Set(stale)].sort(comparePy);
  const returns = historicalMarks !== null || rows.some((r) => idOf(r) === keep && (r.replaced_by ?? null) !== null);
  const revived = keep !== null && returns ? await versionTargets(runner, ns, sourceId, keep) : [];
  const [whole, hubs] = await lockHubs(runner, ns, [...candidates, ...revived]);
  await dropWitnesses(runner, ns, dedupList([...candidates, ...revived]));
  const unsure = candidates.filter((rid) => !whole.counts.has(rid));
  const [support, active] = await sourceSupport(runner, ns, sourceId, head, unsure, restated);
  const reason =
    keep === null
      ? `source ${sourceId} was removed`
      : restated
        ? `source ${sourceId} no longer states it`
        : `only older versions of source ${sourceId} stated it`;
  const retired: string[] = [];
  const retirements: Array<readonly [EdgeRow, string, Date]> = [];
  const warnings: InsertWarning[] = [];
  const sourceless = unsure.filter((rid) => !(support.get(rid) ?? []).some(active));
  const hand = await writtenByHand(runner, ns, sourceless, support);
  const unstated = sourceless.filter((rid) => !hand.has(rid));
  const traces = await nodesById(runner, ns, L_TRACE, unstated);
  const stances: EdgeRow[] = [];
  const ended = { invalidated_at: toIso(at), invalidated_by: by, invalidated_known_at: toIso(known) };
  for (const rid of unstated) {
    const trace = traces.get(rid);
    if (trace !== undefined) {
      if (trace.status !== "reversed") {
        const was = { status: trace.status, at: toIso(known) };
        const history = dumps([...loadsStored<unknown[]>(trace, "status_history_json", [], "array"), was]);
        const props = { ...trace, status: "reversed", updated_at: toIso(known), status_history_json: history };
        await runner.upsertNode(ns, L_TRACE, rid, props);
        warnings.push(insertWarning("fact_retired_by_source", `decision ${rid} was marked reversed: ${reason}`));
      }
      continue;
    }
    let edge = await runner.getCurrentEdge(ns, rid);
    const lower = rid.toLowerCase();
    if (edge === null && (lower.startsWith("relation:") || lower.startsWith("preference:"))) {
      const newest = newestEdge(
        await typedEdgeVersions(runner, ns, rid, (t) => isRelationType(t) || isPreferenceType(t)),
      );
      const end = fromIso(newest?.props.invalidated_at);
      if ((support.get(rid) ?? []).some((r) => isHand(r) && handStands(r, at))) continue;
      if (newest !== null && !newest.props.is_current && end !== null && epochMicros(end) > epochMicros(at)) {
        edge = newest;
      } else if (newest !== null && !newest.props.is_current && newest.props.invalidated_by === by) {
        if (restated && wasCurrent) {
          if (!isRelationType(newest.type)) continue;
          const displaced = await retiredBy(runner, ns, [newest], new Set([rid]));
          const ids = displaced.map((rival) => idOf(rival.props));
          if (ids.length === 0 || (await statedElsewhere(runner, ns, sourceId, ids)).size === 0) continue;
        }
        if (isPreferenceType(newest.type)) {
          warnings.push(insertWarning("fact_retired_by_source", `preference ${rid} was retired: ${reason}`));
          stances.push(newest);
        } else {
          retired.push(rid);
          warnings.push(insertWarning("fact_retired_by_source", `relation ${rid} was retired: ${reason}`));
        }
      }
    }
    if (edge === null) continue;
    if (isPreferenceType(edge.type)) {
      const gone = retiredEdge(edge, by, at, known);
      if (edge.props.is_current) {
        await schedule(runner, ns, [{ id: rid, ...ended }]);
        await runner.updateCurrentEdge(ns, rid, { is_current: false, ...ended });
      } else {
        const rows: EdgeWrite[] = [[gone.type, gone.from_id, gone.to_id, gone.props]];
        precheckEdges(runner, ns, L_PROFILE, L_ENTITY, rows);
        await schedule(runner, ns, [gone.props]);
        await runner.createEdges(ns, L_PROFILE, L_ENTITY, rows);
      }
      warnings.push(insertWarning("fact_retired_by_source", `preference ${rid} was retired: ${reason}`));
      stances.push(gone);
      continue;
    }
    if (!isRelationType(edge.type)) continue;
    if (edge.props.certified_at !== null && edge.props.certified_at !== undefined) {
      const message = `relation ${rid} is certified, so it stays current though source ${sourceId} no longer states it`;
      warnings.push(insertWarning("certified_kept", message));
      continue;
    }
    retirements.push([edge, by, at]);
    retired.push(rid);
    warnings.push(insertWarning("fact_retired_by_source", `relation ${rid} was retired: ${reason}`));
  }
  await retireRelations(runner, ns, retirements, known);
  if (restated && wasCurrent) {
    const rows = unsure.flatMap((rid) => support.get(rid) ?? []);
    await dropStatements(runner, ns, rows, by, known);
  }
  if (keep !== null && historicalMarks !== null) {
    await endBackfill(runner, ns, sourceId, keep, head, rows, histories, at, known, revived, whole.counts);
  }
  await restoreStances(
    runner,
    ns,
    stances,
    (ids) => sourceSupport(runner, ns, sourceId, head, ids, restated),
    at,
    known,
    erased,
  );
  const marks = historicalMarks ?? [];
  for (const row of historicalMarks === null ? rows : []) {
    const history = histories.get(row.id as string)!;
    if (row.id === keep && row.replaced_by) {
      history.at(-1)!.until = knownAt;
      history.at(-1)!.valid_until = toIso(at);
      marks.push([
        row.id as string,
        { ...row, replaced_at: null, replaced_by: null, replacements_json: dumps(history) },
      ]);
    } else if (row.id !== keep && !row.replaced_by) {
      history.push({ at: toIso(at), by, known_at: knownAt, until: null });
      const mark = { replaced_at: toIso(at), replaced_by: by, replacements_json: dumps(history) };
      marks.push([row.id as string, { ...finished(row), ...mark }]);
    } else if (row.id !== keep && row.unfinished) marks.push([row.id as string, finished(row)]);
  }
  const targets = dedupList([...candidates, ...revived]);
  const read = new Map(unsure.map((rid) => [rid, support.get(rid) ?? []]));
  const counted = await restoredCounts(runner, ns, sourceId, targets, whole, new Map(marks), read);
  await writeSourceCounts(runner, ns, counted.counts);
  const counts = new Map([...hubs].map((t) => [t, counted.counts.get(t)!]));
  return [retired, warnings, marks, { ...counted, counts }];
}

/**
 * Count the live sources of entities and relations from their stored evidence, and store what changed.
 *
 * A retired relation keeps the count it was retired with.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param targets (readonly string[]): the entity and relation ids.
 * @return (Promise<Map<string, number>>): the live source count of each id.
 */
export async function recountSources(
  runner: Runner,
  ns: string,
  targets: readonly string[],
): Promise<Map<string, number>> {
  const live = await liveSources(runner, ns, await nodesWhere(runner, ns, L_EVIDENCE, "target_id", targets));
  const counts = new Map(targets.map((target) => [target, live.get(target)?.size ?? 0]));
  await writeSourceCounts(runner, ns, counts);
  return counts;
}

/**
 * Delete a relation, all of its versions, and any decision trace that uses it as a step.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rid (string): the relation id.
 * @param caps (ReadonlyMap<string, RelationCap> | null | undefined): the schema's max_count limits, or null without a schema.
 * @return (DeleteResult): counts of what was removed and restored, and a warning per certified relation removed.
 */
export async function deleteRelation(
  runner: Runner,
  ns: string,
  rid: string,
  caps?: ReadonlyMap<string, RelationCap> | null,
): Promise<DeleteResult> {
  requireStr("relation id", rid, "id");
  const counts = await deleteRelations(runner, ns, [rid], caps);
  if (!counts.deleted_relation_versions) throw new NotFoundError("Relation", rid, undefined, { namespace: ns });
  return counts;
}

/**
 * Return the id of one subject's preference profile, as ensureProfiles does.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param subjectId (string): the subject entity id.
 * @param createdAt (Date): the timestamp of a new profile.
 * @return (string): the profile id.
 */
export async function ensureProfile(runner: Runner, ns: string, subjectId: string, createdAt: Date): Promise<string> {
  return (await ensureProfiles(runner, ns, [subjectId], createdAt)).get(subjectId)!;
}

/**
 * Return the ids of some subjects' preference profiles, creating the missing profile nodes and their links.
 *
 * A profile counts as missing until its link is stored, so a retry finishes a write cut off before the links.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param subjects (Iterable<string>): the subject entity ids.
 * @param createdAt (Date): the timestamp of a new profile.
 * @return (Map<string, string>): each subject's profile id.
 */
export async function ensureProfiles(
  runner: Runner,
  ns: string,
  subjects: Iterable<string>,
  createdAt: Date,
): Promise<Map<string, string>> {
  const profiles = new Map([...subjects].map((subject) => [subject, ids.profileId(subject)]));
  const filter = { from_label: L_ENTITY, to_label: L_PROFILE, type: R_HAS_PROFILE };
  const linked = await edgesAt(runner, ns, filter, "to_in", dedupList([...profiles.values()]));
  const held = new Set(linked.map((edge) => edge.to_id));
  const added = [...profiles].filter(([, pid]) => !held.has(pid));
  const present = await existing(
    runner,
    ns,
    L_ENTITY,
    added.map(([subject]) => subject),
  );
  for (const [subject] of added) {
    if (!present.has(subject)) {
      throw new ValidationError(`preference references unknown subject entity ${pyRepr(subject)}`, {
        code: "unknown_reference",
        field: "subject_entity",
      });
    }
  }
  const at = toIso(createdAt);
  for (const batch of batches(added)) {
    const rows = batch.map(([subject, id]): [string, Props] => [
      id,
      { id, ns, subject_entity: subject, created_at: at },
    ]);
    await runner.upsertNodes(ns, L_PROFILE, rows);
  }
  for (const batch of batches(added)) {
    const links = batch.map(([subject, pid]): EdgeWrite => {
      return [R_HAS_PROFILE, subject, pid, { ns, id: childEdgeId(R_HAS_PROFILE, pid), revision: 1 }];
    });
    await runner.createEdges(ns, L_ENTITY, L_PROFILE, links);
  }
  return profiles;
}

type PreferenceEnds = Pick<Preference, "value_entity" | "profile_id" | "stance">;

export const preferenceOf = (e: EdgeRow): Preference =>
  decodePreference(e.props, {
    value_entity: e.to_id,
    profile_id: e.from_id,
    stance: preferenceStanceOf(e.type) ?? DEFAULT_STANCE,
  });

/**
 * Write a preference version as the current one, retiring the previous current version when there is one.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param ends (PreferenceEnds): the profile, value entity, and stance.
 * @param props (Props): the encoded version.
 * @param retire (boolean): true when an existing current version must be flipped first.
 * @return (Preference): the written version.
 */
export async function writePreferenceVersion(
  runner: Runner,
  ns: string,
  ends: PreferenceEnds,
  props: Props,
  retire: boolean,
): Promise<Preference> {
  const type = preferenceEdgeType(ends.stance);
  if (retire) {
    precheckEdges(runner, ns, L_PROFILE, L_ENTITY, [[type, ends.profile_id, ends.value_entity, props]]);
    await runner.updateCurrentEdge(ns, idOf(props), { is_current: false });
  }
  await schedule(runner, ns, [props]);
  await runner.createEdge(ns, type, L_PROFILE, ends.profile_id, L_ENTITY, ends.value_entity, props);
  return decodePreference(props, ends);
}

/**
 * Fetch the current version of a preference by id.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param pid (string): the preference id.
 * @param at (AsOf | null): fetch the version valid at this time (see readAt) instead of the current one.
 * @return (Promise<Preference | null>): the current version, or null.
 */
export async function getPreference(
  runner: Runner,
  ns: string,
  pid: string,
  at: AsOf | null = null,
): Promise<Preference | null> {
  requireStr("preference id", pid, "id");
  if (at !== null && (!at.scheduled || at.scheduled.has(pid))) {
    const edges = await typedEdgeVersions(runner, ns, pid, isPreferenceType);
    if (at.scheduled) return versionAsOf(edges.map(preferenceOf), at);
    return (await stancesAsOf(runner, ns, edges, at))[0] ?? null;
  }
  const edge = await runner.getCurrentEdge(ns, pid);
  return edge === null || !isPreferenceType(edge.type) ? null : preferenceOf(edge);
}

export async function preferenceExists(runner: Runner, ns: string, pid: string): Promise<boolean> {
  return (await typedEdgeVersions(runner, ns, pid, isPreferenceType)).length > 0;
}

/**
 * Retire the older of a newly written preference and its current opposite stance, and flag other values.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param pref (Preference): the version just written.
 * @param given (Map<string, Preference> | null): the current preferences of its subject and key by id, updated in place, or null to read them.
 * @param saidAt (Date | null): when the text was saved, for one written only now (see standsLate).
 * @return ([Preference, InsertWarning[]]): the written version, retired when an opposite stance that took effect later stays current, with a "preference_superseded" warning per retired preference, and one "preference_value_changed" warning when the subject and key hold other values with the same stance.
 */
export async function settlePreference(
  runner: Runner,
  ns: string,
  pref: Preference,
  given: Map<string, Preference> | null = null,
  saidAt: Date | null = null,
): Promise<[Preference, InsertWarning[]]> {
  const held = given ?? (await keyRivals(runner, ns, [pref])).get(slotOf(pref))!;
  const rivals = [...held.values()].sort((a, b) => comparePy(a.id, b.id));
  const warnings: InsertWarning[] = [];
  for (let old of rivals) {
    if (!opposes(old, pref) || !pref.is_current) continue;
    if (saidAt !== null) old = await rivalBefore(runner, ns, old, pref.id);
    const wins =
      saidAt !== null && pref.event_time === null
        ? await saidBefore(runner, ns, [old], saidAt)
        : effectiveTime(old).getTime() > effectiveTime(pref).getTime();
    const [newer, older] = wins ? [old, pref] : [pref, old];
    const ended = { is_current: false, invalidated_by: newer.id };
    const start = older === pref && saidAt !== null && pref.event_time === null ? { event_time: saidAt } : {};
    const times = { ...start, invalidated_at: effectiveTime(newer), invalidated_known_at: pref.created_at };
    const stamps = Object.fromEntries(Object.entries(times).map(([key, time]) => [key, toIso(time)]));
    await schedule(runner, ns, [{ id: older.id, ...stamps }]);
    await runner.updateCurrentEdge(ns, older.id, { ...ended, ...stamps });
    if (older === pref) pref = { ...pref, ...ended, ...times };
    else held.delete(older.id);
    const message = `preference ${older.id} was superseded by ${newer.id}, its opposite stance on the same value`;
    warnings.push(insertWarning("preference_superseded", message));
  }
  const changed = valueChanged(pref, rivals);
  if (pref.is_current) held.set(pref.id, pref);
  return [pref, changed === null ? warnings : [...warnings, changed]];
}

const slotOf = (pref: Preference): string => JSON.stringify([pref.subject_entity, pref.key]);

const opposes = (old: Preference, pref: Preference): boolean =>
  old.value_entity === pref.value_entity && old.stance !== pref.stance;

/**
 * Read the current preferences of the subject and key of some preferences.
 *
 * A few keys are read one by one, more keys with one read of everything those subjects prefer.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param prefs (readonly Preference[]): the preferences.
 * @return (Map<string, Map<string, Preference>>): the current preferences by id, under the slotOf of their subject and key.
 */
async function keyRivals(
  runner: Runner,
  ns: string,
  prefs: readonly Preference[],
): Promise<Map<string, Map<string, Preference>>> {
  const held = new Map(prefs.map((pref) => [slotOf(pref), new Map<string, Preference>()]));
  const profiles = dedupList(prefs.map((pref) => pref.profile_id));
  const keys = dedupList(prefs.map((pref) => pref.key));
  for (const equals of keys.length <= KEY_READS ? keys.map((key) => ({ key })) : [null]) {
    const filter = { from_label: L_PROFILE, to_label: null, current_only: true, equals };
    for (const edge of await edgesAt(runner, ns, filter, "from_in", profiles)) {
      if (!isPreferenceType(edge.type)) continue;
      const old = preferenceOf(edge);
      held.get(slotOf(old))?.set(old.id, old);
    }
  }
  return held;
}

/**
 * Build the "preference_value_changed" warning for a current preference whose key holds other current values.
 *
 * @param pref (Preference): the preference just written.
 * @param rivals (readonly Preference[]): the current preferences of its subject and key.
 * @return (InsertWarning | null): the warning, or null when no other value with its stance is current.
 */
function valueChanged(pref: Preference, rivals: readonly Preference[]): InsertWarning | null {
  const others = rivals.filter((o) => o.stance === pref.stance && o.value_entity !== pref.value_entity);
  if (!others.length || !pref.is_current) return null;
  const message =
    `preference ${pref.id} gives ${pref.subject_entity} a new ${pyRepr(pref.key)} value ${pref.value_entity}; ` +
    `current preference(s) ${others.map((o) => o.id).join(", ")} with another value stay current`;
  return insertWarning("preference_value_changed", message);
}

/**
 * Report the conflicts that relations and preferences a merge moved are left in, retiring none of them.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param relations (readonly Relation[]): the relations the merge wrote; one that is not current is skipped.
 * @param preferences (readonly Preference[]): the preferences the merge wrote; one that is not current is skipped.
 * @param caps (ReadonlyMap<string, RelationCap> | null): the schema's max_count limits, or null without a schema.
 * @return (InsertWarning[]): a "contradiction" warning per relation over a max_count and per preference whose opposite stance is current, and the "preference_value_changed" warnings.
 */
export async function movedConflicts(
  runner: Runner,
  ns: string,
  relations: readonly Relation[],
  preferences: readonly Preference[],
  caps: ReadonlyMap<string, RelationCap> | null,
): Promise<InsertWarning[]> {
  const limits = caps ?? new Map<string, RelationCap>();
  const ends = new Map<string, Set<string>>();
  for (const rel of relations) {
    const cap = limits.get(rel.type);
    for (const [side] of cap?.limits ?? []) {
      for (const stored of cap!.types) {
        const key = JSON.stringify([side, stored]);
        ends.set(key, (ends.get(key) ?? new Set()).add(side === "from" ? rel.from_entity : rel.to_entity));
      }
    }
  }
  const rows: EdgeRow[] = [];
  for (const [key, eids] of ends) {
    const [side, type] = JSON.parse(key) as ["from" | "to", string];
    const filter = { from_label: L_ENTITY, to_label: L_ENTITY, type, current_only: true };
    rows.push(...(await edgesAt(runner, ns, filter, `${side}_in`, [...eids])));
  }
  const byId = (a: { id: string }, b: { id: string }) => comparePy(a.id, b.id);
  const current = new Map(
    rows
      .map(relationOf)
      .sort(byId)
      .map((r) => [r.id, r]),
  );
  const moved = relations.flatMap((r) => current.get(r.id) ?? []);
  for (const r of moved) current.delete(r.id);
  const tracker = new Contradictions(limits, "warn", [...current.values()]);
  const warnings = moved.flatMap((r) =>
    tracker.admit(r.id, r.type, r.from_entity, r.to_entity, tracker.rank(r), effectiveTime(r)),
  );
  const profiles = dedupList(preferences.map((p) => p.profile_id));
  const edges = await edgesAt(runner, ns, { from_label: L_PROFILE, current_only: true }, "from_in", profiles);
  const held = edges.filter((e) => isPreferenceType(e.type)).map(preferenceOf);
  const keyed = new Map<string, Preference[]>();
  for (const old of held.sort(byId)) {
    const key = JSON.stringify([old.subject_entity, old.key]);
    keyed.set(key, [...(keyed.get(key) ?? []), old]);
  }
  const pending = new Set(preferences.map((p) => p.id));
  for (const pref of preferences) {
    pending.delete(pref.id);
    const group = keyed.get(JSON.stringify([pref.subject_entity, pref.key])) ?? [];
    const rivals = group.filter((old) => !pending.has(old.id));
    if (!rivals.some((old) => old.id === pref.id)) continue;
    for (const old of rivals) {
      if (old.value_entity !== pref.value_entity || old.stance === pref.stance) continue;
      const message = `preference ${pref.id} contradicts current preference ${old.id}, its opposite stance on the same value`;
      warnings.push(insertWarning("contradiction", message));
    }
    const changed = valueChanged(pref, rivals);
    if (changed !== null) warnings.push(changed);
  }
  return warnings;
}

/**
 * Build each "preference_value_changed" warning again from the values still current, after a source replacement.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param preferences (readonly Preference[]): the preferences the insert wrote.
 * @param warnings (readonly InsertWarning[]): the insert's warnings.
 * @return (InsertWarning[]): the warnings, each such warning naming only the other values still current, and dropped when none is.
 */
export async function recheckValueChanges(
  runner: Runner,
  ns: string,
  preferences: readonly Preference[],
  warnings: readonly InsertWarning[],
): Promise<InsertWarning[]> {
  const mine = new Map(preferences.map((p) => [p.id, p]));
  const named = warnings.map((w) => valueChangedIn(w, mine));
  const rivals = await keyRivals(
    runner,
    ns,
    named.filter((pref) => pref !== null),
  );
  return warnings.flatMap((w, at) => {
    const pref = named[at]!;
    return pref === null ? [w] : (valueChanged(pref, [...rivals.get(slotOf(pref))!.values()]) ?? []);
  });
}

/**
 * Find the preference a "preference_value_changed" warning is about.
 *
 * @param warning (InsertWarning): any insert warning.
 * @param preferences (ReadonlyMap<string, Preference>): the preferences to look in, by id.
 * @return (Preference | null): the preference, or null for another warning or a preference not given.
 */
function valueChangedIn(warning: InsertWarning, preferences: ReadonlyMap<string, Preference>): Preference | null {
  if (warning.code !== "preference_value_changed") return null;
  const text = warning.message.slice("preference ".length);
  for (let end = text.indexOf(" gives "); end !== -1; end = text.indexOf(" gives ", end + 1)) {
    const pref = preferences.get(text.slice(0, end));
    if (pref !== undefined) return pref;
  }
  return null;
}

/**
 * The fields that identify a preference and cannot change: subject, stance, folded key, and value.
 *
 * @param pref (Preference | ParsedPreferenceInput): a stored preference or an input to write.
 * @return (string): its identity as one comparable key.
 */
function preferenceIdentity(pref: Preference | ParsedPreferenceInput): string {
  return JSON.stringify([pref.subject_entity, pref.stance, ids.preferenceKey(pref.key), pref.value_entity]);
}

/**
 * Reject a write that would change the subject, stance, key, or value of an existing preference.
 *
 * @param pid (string): the preference id.
 * @param stored (string): the stored identity.
 * @param given (string): the written identity.
 * @return (void): nothing; throws ValidationError when they differ.
 */
function requireSamePreference(pid: string, stored: string, given: string): void {
  if (stored !== given) {
    throw new ValidationError(
      `preference ${pyRepr(pid)} already exists with different subject/stance/key/value; ` +
        "these identify the preference and are immutable; create a new preference to change them",
      { code: "immutable_identity" },
    );
  }
}

/**
 * Reject conflicting preference ids before the insert writes any facts or provenance.
 *
 * An id conflicts when it is stored, or given earlier in the batch, with a different identity.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param preferences (readonly ParsedPreferenceInput[]): the final canonical preferences to write.
 * @return (Promise<void>): nothing; throws ValidationError if a preference id names a different identity.
 */
export async function requirePreferenceIdentities(
  runner: Runner,
  ns: string,
  preferences: readonly ParsedPreferenceInput[],
): Promise<void> {
  const pidOf = (p: ParsedPreferenceInput) =>
    p.id || ids.preferenceId(p.subject_entity, p.stance, p.key, p.value_entity);
  const identities = new Map<string, string>();
  for (const [pid, edges] of await relationVersions(runner, ns, dedupList(preferences.map(pidOf)), "preference")) {
    const current = edges.find((edge) => edge.props.is_current);
    if (current) identities.set(pid, preferenceIdentity(preferenceOf(current)));
  }
  for (const pref of preferences) {
    const given = preferenceIdentity(pref);
    const stored = identities.get(pidOf(pref)) ?? given;
    identities.set(pidOf(pref), stored);
    requireSamePreference(pidOf(pref), stored, given);
  }
}

/**
 * Tell whether an unchanged statement of a preference its opposite stance retired makes it current again.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param pref (Preference): the retired preference.
 * @param sourceId (string | null): the source of an undated statement written after the retirement, or null.
 * @return (boolean): true when the source never stated it before, or the preference that retired it was deleted.
 */
async function standsAgain(runner: Runner, ns: string, pref: Preference, sourceId: string | null): Promise<boolean> {
  if (sourceId !== null) {
    const equals = { target_id: pref.id, source_id: sourceId };
    if (!(await runner.matchNodes(ns, L_EVIDENCE, { equals, limit: 1 })).length) return true;
  }
  return pref.invalidated_by != null && !(await preferenceExists(runner, ns, pref.invalidated_by));
}

/**
 * Decide the version an upsert of a preference writes: merge properties, versioning on change.
 *
 * A preference an interrupted update left with no current version is written again from its newest version. One an opposite stance retired stays retired unless the write changes it, names an event time after its retirement, or, with settle, is an undated statement from a source that never stated it or finds the opposite stance deleted. One a replaced source retired is current again, and a reasserted one does not inherit the retired event time. One given a start a correction replaced keeps the corrected one (see correctPreference).
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param pid (string): the preference id.
 * @param pref (ParsedPreferenceInput): the preference to upsert.
 * @param edges (readonly EdgeRow[]): every stored version of it, read under its lock.
 * @param claim (Claim): the write attempt's claim on it, taken before that read.
 * @param defaultEventTime (Date | null): the fallback event time.
 * @param createdAt (Date): the timestamp.
 * @param settle (boolean): passed on as upsertPreferences takes it.
 * @param returned (ReadonlySet<string>): passed on as upsertPreferences takes it.
 * @param sourceId (string | null): passed on as upsertPreferences takes it.
 * @param saidAt (Date | null): passed on as upsertPreferences takes it.
 * @return ([Preference | null, Props | null]): the newest stored version, and the encoded version to write, or null when the write changes nothing.
 */
async function nextPreference(
  runner: Runner,
  ns: string,
  pid: string,
  pref: ParsedPreferenceInput,
  edges: readonly EdgeRow[],
  claim: Claim,
  defaultEventTime: Date | null,
  createdAt: Date,
  settle: boolean,
  returned: ReadonlySet<string>,
  sourceId: string | null,
  saidAt: Date | null,
): Promise<[Preference | null, Props | null]> {
  let named = pref.event_time ?? defaultEventTime ?? null;
  const latest = newestEdge(edges);
  const base = latest === null ? null : preferenceOf(latest);
  const current = base?.is_current ? base : null;
  if (current !== null) foundCurrent(claim);
  else if (base !== null) requireUnshared(claim, pid, "preference");
  if (base !== null) requireSamePreference(pid, preferenceIdentity(base), preferenceIdentity(pref));
  if (base !== null && named !== null && toIso(named) !== toIso(base.event_time)) {
    if (correctedAway(named, edges.map(preferenceOf))) named = base.event_time;
  }
  const eventTime = named ?? (base?.invalidated_at == null ? (base?.event_time ?? null) : null);
  const strength = base === null || pref.strength != null ? pref.strength : base.strength;
  const aboutEntity = base === null || pref.about_entity != null ? pref.about_entity : base.about_entity;
  const mergedProps = mergeProps(base?.properties ?? null, pref.properties);
  const props = encodePreferenceProps({
    ns,
    id: pid,
    revision: base === null ? 1 : base.revision + 1,
    subject_entity: pref.subject_entity,
    key: ids.preferenceKey(pref.key),
    about_entity: aboutEntity ?? null,
    strength: strength ?? null,
    properties: mergedProps,
    event_time: eventTime,
    created_at: createdAt,
    is_current: true,
  });

  const same =
    base !== null &&
    sameStrength(base.strength, strength) &&
    base.about_entity === aboutEntity &&
    deepEqual(base.properties, mergedProps);
  if (same && current !== null && toIso(current.event_time) === toIso(eventTime)) return [base, null];
  const stands = latest === null ? null : await standsLate(runner, ns, latest.props, saidAt);
  if (stands === false) return [base, null];
  const undated = named === null && base?.invalidated_at != null && createdAt >= base.invalidated_at ? sourceId : null;
  if (
    same &&
    stands === null &&
    base.invalidated_at != null &&
    !(named === null && returned.has(pid)) &&
    !bySource(base.invalidated_by) &&
    (named === null || named.getTime() <= base.invalidated_at.getTime()) &&
    !(settle && (await standsAgain(runner, ns, base, undated)))
  ) {
    if (
      settle &&
      named !== null &&
      named.getTime() < base.invalidated_at.getTime() &&
      toIso(named) !== toIso(base.event_time)
    ) {
      props.is_current = false;
      props.invalidated_by = base.invalidated_by;
      props.invalidated_at = toIso(base.invalidated_at);
      props.invalidated_known_at = toIso(createdAt);
      return [base, props];
    }
    return [base, null];
  }
  return [base, props];
}

/**
 * Insert-semantics upsert of many preferences, folding the inputs that share an id into one write.
 *
 * Later properties overwrite earlier ones and keep their null values so a stored key is still removed, and a later
 * strength, about_entity, or event time replaces an earlier one only when it is given. A repeated id writes at most
 * one new revision, and replaying the same inputs writes none. With settle, opposite stances for the same subject,
 * key, and value rank by effective time even in one insert (see settlePreference). When the folded times match or
 * both are absent, only the last stance listed is written and returned. Otherwise they are written in two batches, so
 * one can settle against the other (see stanceBatches). They are read and written in batches, except that one with a
 * current opposite stance is written on its own, so a write cut off between the two leaves at most one such pair.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param prefs (readonly ParsedPreferenceInput[]): the preferences to upsert, in order.
 * @param defaultEventTime (Date | null): the fallback event time.
 * @param createdAt (Date): the timestamp.
 * @param warnings (InsertWarning[] | null): receives the stance and value warnings.
 * @param settle (boolean): settle opposite stances, break time ties by input order, and warn on other values. Merges and unmerges turn it off.
 * @param returned (ReadonlySet<string>): the ids the source states again after its current text dropped them, which come back even when unchanged (see returnedTargets).
 * @param sourceId (string | null): the source that states them, or null without one.
 * @param saidAt (Date | null): when the text was saved, for facts written only now (see standsLate).
 * @return (Preference[]): each written input's stored version, in input order, still retired when the write left a retired one unchanged.
 */
export async function upsertPreferences(
  runner: Runner,
  ns: string,
  prefs: readonly ParsedPreferenceInput[],
  defaultEventTime: Date | null,
  createdAt: Date,
  warnings: InsertWarning[] | null = null,
  settle = true,
  returned: ReadonlySet<string> = new Set(),
  sourceId: string | null = null,
  saidAt: Date | null = null,
): Promise<Preference[]> {
  const folded = new Map<string, ParsedPreferenceInput>();
  const order: string[] = [];
  const last = new Map<string, string>();
  const valueKey = (p: ParsedPreferenceInput) =>
    JSON.stringify([p.subject_entity, ids.preferenceKey(p.key), p.value_entity]);
  for (const pref of prefs) {
    const pid = pref.id || ids.preferenceId(pref.subject_entity, pref.stance, pref.key, pref.value_entity);
    order.push(pid);
    last.set(valueKey(pref), pid);
    const first = folded.get(pid);
    if (first === undefined) {
      folded.set(pid, pref);
      continue;
    }
    folded.set(pid, {
      ...first,
      properties: { ...canonProps(first.properties), ...canonProps(pref.properties) },
      event_time: pref.event_time ?? defaultEventTime ?? first.event_time,
      strength: pref.strength ?? first.strength,
      about_entity: pref.about_entity ?? first.about_entity,
    });
  }
  const final = new Map([...folded].map(([pid, pref]) => [pid, last.get(valueKey(pref))!]));
  const opposed = settle && [...folded].some(([pid, pref]) => pref.stance !== folded.get(final.get(pid)!)!.stance);
  const [leading, rest] = opposed
    ? await stanceBatches(runner, ns, folded, final, defaultEventTime)
    : [new Map<string, ParsedPreferenceInput>(), folded];

  const write = (batch: ReadonlyMap<string, ParsedPreferenceInput>) =>
    writePreferenceBatch(runner, ns, batch, defaultEventTime, createdAt, warnings, settle, returned, sourceId, saidAt);
  if (leading.size) await write(leading);
  const stored = await write(rest);
  if (leading.size) {
    const versions = await relationVersions(runner, ns, [...leading.keys()], "preference");
    for (const [pid, edges] of versions) stored.set(pid, preferenceOf(newestEdge(edges)!));
    if (warnings?.length) {
      const checked = await recheckValueChanges(runner, ns, [...stored.values()], warnings);
      warnings.splice(0, warnings.length, ...checked);
    }
  }
  return order.filter((pid) => stored.has(pid)).map((pid) => stored.get(pid)!);
}

/**
 * Split the folded inputs of one insert into two batches, so opposite stances settle by the times it gives them.
 *
 * The stance listed earlier goes first. A stored preference the insert moves to an earlier time goes before its
 * opposite stance instead, which then settles against that time, and one moved to a later time goes after it, so the
 * opposite stance settles against the time it still had. An earlier-listed stance with the same time as the last one is
 * left out, unless it moves a stored preference to an earlier time. Every profile is locked before the read.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param folded (ReadonlyMap<string, ParsedPreferenceInput>): folded inputs by id.
 * @param final (ReadonlyMap<string, string>): for each id, the id listed last for the same subject, key, and value.
 * @param defaultEventTime (Date | null): the fallback event time.
 * @return ([Map<string, ParsedPreferenceInput>, Map<string, ParsedPreferenceInput>]): the inputs to write first, and
 *     the rest.
 */
async function stanceBatches(
  runner: Runner,
  ns: string,
  folded: ReadonlyMap<string, ParsedPreferenceInput>,
  final: ReadonlyMap<string, string>,
  defaultEventTime: Date | null,
): Promise<[Map<string, ParsedPreferenceInput>, Map<string, ParsedPreferenceInput>]> {
  const lastOf = (pid: string) => final.get(pid)!;
  const against = new Set(
    [...folded].filter(([pid, pref]) => pref.stance !== folded.get(lastOf(pid))!.stance).map(([pid]) => pid),
  );
  const opposed = new Set([...against].map(lastOf));
  const named = new Map<string, Date | null>();
  for (const [pid, pref] of folded)
    if (opposed.has(lastOf(pid))) named.set(pid, pref.event_time ?? defaultEventTime ?? null);
  const profiles = new Set([...folded.values()].map((pref) => ids.profileId(pref.subject_entity)));
  await lockNodes(runner, ns, L_PROFILE, [...profiles].sort(comparePy));
  const back = new Set<string>();
  const onward = new Set<string>();
  for (const [pid, edges] of await relationVersions(runner, ns, [...named.keys()], "preference")) {
    const newest = preferenceOf(newestEdge(edges)!);
    const when = named.get(pid) ?? null;
    if (when === null || !newest.is_current || correctedAway(when, edges.map(preferenceOf))) continue;
    const moved = when.getTime() - effectiveTime(newest).getTime();
    if (moved !== 0) (moved < 0 ? back : onward).add(pid);
  }
  const rivals = new Set(
    [...against].filter((pid) => back.has(pid) || toIso(named.get(pid)) !== toIso(named.get(lastOf(pid)))),
  );
  const paired = new Set([...rivals].map(lastOf));
  const swapped = new Set(
    [...[...back].filter((pid) => !rivals.has(pid)), ...[...onward].filter((pid) => rivals.has(pid))]
      .map(lastOf)
      .filter((pid) => paired.has(pid)),
  );
  const leading = new Map<string, ParsedPreferenceInput>();
  const rest = new Map<string, ParsedPreferenceInput>();
  for (const [pid, pref] of folded) {
    if (against.has(pid) && !rivals.has(pid)) continue;
    (rivals.has(pid) === swapped.has(lastOf(pid)) ? rest : leading).set(pid, pref);
  }
  return [leading, rest];
}

/**
 * Write one batch of folded preferences, settling against stances already in the graph.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param kept (ReadonlyMap<string, ParsedPreferenceInput>): folded inputs by id.
 * @param defaultEventTime (Date | null): the fallback event time.
 * @param createdAt (Date): the timestamp.
 * @param warnings (InsertWarning[] | null): receives the stance and value warnings.
 * @param settle (boolean): whether to settle stances and warn on other values.
 * @param returned (ReadonlySet<string>): ids the source states again.
 * @param sourceId (string | null): source stating the inputs.
 * @param saidAt (Date | null): as upsertPreferences takes it.
 * @return (Map<string, Preference>): stored versions by id.
 */
async function writePreferenceBatch(
  runner: Runner,
  ns: string,
  kept: ReadonlyMap<string, ParsedPreferenceInput>,
  defaultEventTime: Date | null,
  createdAt: Date,
  warnings: InsertWarning[] | null,
  settle: boolean,
  returned: ReadonlySet<string>,
  sourceId: string | null,
  saidAt: Date | null,
): Promise<Map<string, Preference>> {
  const given = [...kept.values()];
  const refs = given.flatMap((p) => [p.value_entity, p.about_entity]).filter((eid) => eid != null);
  const known = await existing(runner, ns, L_ENTITY, refs);
  for (const pref of given) {
    validateStrength(pref.strength);
    validateOwnId("preference", pref.id);
    if (![pref.value_entity, pref.about_entity].every((eid) => eid == null || known.has(eid)))
      await requirePreferenceRefs(runner, ns, pref);
  }
  const subjects = given.map((pref) => pref.subject_entity);
  const profiles = await ensureProfiles(runner, ns, subjects, createdAt);
  const claims = new Map([...kept.keys()].map((pid) => [pid, takeClaim(runner, ns, pid)]));
  await lockNodes(runner, ns, L_PROFILE, [...profiles.values()].sort(comparePy));
  const versions = await relationVersions(runner, ns, [...kept.keys()], "preference");
  const stored = new Map<string, Preference>();
  const retired: EdgeWrite[] = [];
  const rows: EdgeWrite[] = [];
  const fresh = new Map<string, Props>();
  const dated: Array<[string, Preference]> = [];
  const write = (p: Preference, props: Props): EdgeWrite => [
    preferenceEdgeType(p.stance),
    p.profile_id,
    p.value_entity,
    props,
  ];
  for (const [pid, pref] of kept) {
    const edges = versions.get(pid) ?? [];
    const [base, props] = await nextPreference(
      runner,
      ns,
      pid,
      pref,
      edges,
      claims.get(pid)!,
      defaultEventTime,
      createdAt,
      settle,
      returned,
      sourceId,
      saidAt,
    );
    if (props === null) {
      stored.set(pid, base!);
      continue;
    }
    const { value_entity, stance } = pref;
    const next = decodePreference(props, { value_entity, stance, profile_id: profiles.get(pref.subject_entity)! });
    stored.set(pid, next);
    if (base?.is_current) {
      retired.push(write(next, { ...newestEdge(edges)!.props, is_current: false }));
      rows.push(write(next, props));
      if (settle && props.event_time != null) dated.push([pid, next]);
    } else if (props.is_current === false) {
      rows.push(write(next, props));
      if (settle && props.event_time != null) dated.push([pid, next]);
    } else {
      fresh.set(pid, props);
      if (settle && props.event_time != null) dated.push([pid, next]);
    }
  }
  const rivals = await keyRivals(runner, ns, settle ? [...fresh.keys()].map((pid) => stored.get(pid)!) : []);
  for (const [pid, pref] of stored) {
    const held = rivals.get(slotOf(pref));
    const props = fresh.get(pid);
    if (props === undefined) {
      if (held?.has(pid)) held.set(pid, pref);
      continue;
    }
    if (held && [...held.values()].some((old) => opposes(old, pref))) {
      await writePreferenceVersion(runner, ns, pref, props, false);
    } else rows.push(write(pref, props));
    if (held) {
      const [settled, found] = await settlePreference(runner, ns, pref, held, saidAt);
      stored.set(pid, settled);
      warnings?.push(...found);
    }
  }
  if (rows.length) {
    precheckEdges(runner, ns, L_PROFILE, L_ENTITY, [...retired, ...rows]);
    await schedule(
      runner,
      ns,
      rows.map(([, , , props]) => props),
    );
    await runner.createEdges(ns, L_PROFILE, L_ENTITY, [...retired, ...rows]);
  }
  if (dated.length) await syncStanceIntervals(runner, ns, dated, stored, createdAt);
  return stored;
}

interface StanceRun {
  start: Date;
  gid: string;
  stance: Stance;
  props: Props;
  end: Date | null;
  nextGid: string | null;
}

const payloadKey = (props: Props): string =>
  JSON.stringify([props.strength ?? null, props.about_entity ?? null, props.properties_json ?? "{}"]);

/**
 * Keep stance switches and payload changes, ending each entry at the next opposite stance.
 *
 * @param ordered (ReadonlyArray<[Date, string, Stance, Props]>): sorted events.
 * @return (StanceRun[]): ordered interval entries.
 */
function collapseStanceEvents(ordered: ReadonlyArray<[Date, string, Stance, Props]>): StanceRun[] {
  const kept: Array<[Date, string, Stance, Props]> = [];
  const lastForId = new Map<string, string>();
  let lastStance: Stance | null = null;
  for (const [at, gid, stance, props] of ordered) {
    const payload = payloadKey(props);
    if (stance === lastStance && lastForId.get(gid) === payload) continue;
    kept.push([at, gid, stance, props]);
    lastForId.set(gid, payload);
    lastStance = stance;
  }
  return kept.map(([start, gid, stance, props], i) => {
    let end: Date | null = null;
    let nextGid: string | null = null;
    for (let j = i + 1; j < kept.length; j += 1) {
      if (kept[j]![2] !== stance) {
        end = kept[j]![0];
        nextGid = kept[j]![1];
        break;
      }
    }
    return { start, gid, stance, props, end, nextGid };
  });
}

/**
 * Build ordered stance entries from opposing preferences, preserving payloads and skipping corrected starts.
 *
 * @param group (ReadonlyMap<string, EdgeRow[]>): stored edge versions keyed by preference id.
 * @return (StanceRun[]): ordered entries, or empty when reconciliation is not needed.
 */
function stanceRuns(group: ReadonlyMap<string, EdgeRow[]>): StanceRun[] {
  const decoded = new Map<string, Array<[EdgeRow, Preference]>>();
  const stances = new Set<Stance>();
  for (const [gid, edges] of group) {
    const pairs = [...edges]
      .sort((a, b) => revisionOf(a) - revisionOf(b))
      .map((e): [EdgeRow, Preference] => [e, preferenceOf(e)]);
    decoded.set(gid, pairs);
    for (const [, ver] of pairs) stances.add(ver.stance);
  }
  if (stances.size < 2) return [];
  const datedByStance = new Map<Stance, Set<string>>([...stances].map((s) => [s, new Set()]));
  const stampedEvents: Array<[number, Date, number, string, Stance, Props]> = [];
  for (const [gid, pairs] of decoded) {
    const vers = pairs.map(([, ver]) => ver);
    for (const [edge, ver] of pairs) {
      if (ver.event_time !== null && correctedAway(ver.event_time, vers)) continue;
      if (ver.event_time !== null) datedByStance.get(ver.stance)!.add(toIso(ver.event_time) ?? "");
      stampedEvents.push([ver.created_at.getTime(), effectiveTime(ver), ver.revision, gid, ver.stance, edge.props]);
    }
  }
  if (Math.min(...[...datedByStance.values()].map((s) => s.size)) < 2) return [];
  stampedEvents.sort((a, b) => a[0] - b[0] || a[2] - b[2]);
  const points = new Map<string, [Date, string, Stance, Props]>();
  for (const [, at, , gid, stance, props] of stampedEvents) {
    const ms = at.getTime();
    for (const [k, val] of [...points.entries()]) {
      if (val[0].getTime() === ms && val[1] !== gid && val[2] !== stance) points.delete(k);
    }
    points.set(JSON.stringify([ms, gid]), [at, gid, stance, props]);
  }
  const ordered = [...points.values()].sort((a, b) => a[0].getTime() - b[0].getTime() || comparePy(a[1], b[1]));
  if (new Set(ordered.map(([at]) => at.getTime())).size < 2) return [];
  return collapseStanceEvents(ordered);
}

/**
 * Report whether stored versions already match every expected stance interval and payload.
 *
 * @param group (ReadonlyMap<string, EdgeRow[]>): stored edge versions keyed by preference id.
 * @param runs (readonly StanceRun[]): expected entries.
 * @return (boolean): true when every interval resolves to the expected ids and payloads.
 */
function runsMatch(group: ReadonlyMap<string, EdgeRow[]>, runs: readonly StanceRun[]): boolean {
  const decoded = new Map([...group.entries()].map(([id, es]) => [id, es.map(preferenceOf)] as const));
  const byId = new Map<string, StanceRun[]>();
  for (const run of runs) {
    const list = byId.get(run.gid);
    if (list === undefined) byId.set(run.gid, [run]);
    else list.push(run);
  }
  for (const [gid, intervals] of byId) {
    const vers = decoded.get(gid)!;
    for (const { start, end, props } of intervals) {
      const picked = versionAsOf(vers, { valid: start, known: null });
      if (picked === null) return false;
      const wantProps = JSON.parse((props.properties_json as string | null) || "{}");
      if (
        !sameStrength(picked.strength, (props.strength as number | null | undefined) ?? null) ||
        picked.about_entity !== ((props.about_entity as string | null | undefined) ?? null) ||
        !deepEqual(picked.properties, wantProps)
      )
        return false;
      if (end !== null && versionAsOf(vers, { valid: end, known: null }) !== null) return false;
    }
  }
  return true;
}

/**
 * Read preference edge versions only for the affected (subject, key, value) slots.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param slots (ReadonlyArray<[string, string, string]>): distinct (subject_entity, key, value_entity) triples.
 * @return (Promise<EdgeRow[]>): matching preference edge rows.
 */
async function loadSlotEdges(
  runner: Runner,
  ns: string,
  slots: ReadonlyArray<[string, string, string]>,
): Promise<EdgeRow[]> {
  const edges: EdgeRow[] = [];
  if (slots.length <= KEY_READS) {
    for (const [subj, key, val] of slots) {
      const filter = { from_label: L_PROFILE, to_label: null, to_id: val, equals: { key } };
      edges.push(...(await edgesAt(runner, ns, filter, "from_in", [ids.profileId(subj)])));
    }
  } else {
    const profiles = dedupList(slots.map(([subj]) => ids.profileId(subj)));
    const keys = dedupList(slots.map(([, key]) => key));
    for (const equals of keys.length <= KEY_READS ? keys.map((key) => ({ key })) : [null]) {
      const filter = { from_label: L_PROFILE, to_label: null, equals };
      edges.push(...(await edgesAt(runner, ns, filter, "from_in", profiles)));
    }
  }
  const wanted = new Set(slots.map((slot) => JSON.stringify(slot)));
  return edges.filter((e) => {
    if (!isPreferenceType(e.type)) return false;
    const p = preferenceOf(e);
    return wanted.has(JSON.stringify([p.subject_entity, p.key, p.value_entity]));
  });
}

/**
 * Reconcile stored revisions when dated opposite stances arrive out of chronological order.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param dated (ReadonlyArray<[string, Preference]>): dated preferences written.
 * @param stored (Map<string, Preference>): stored versions by id, updated in place.
 * @param createdAt (Date): write timestamp.
 */
async function syncStanceIntervals(
  runner: Runner,
  ns: string,
  dated: ReadonlyArray<[string, Preference]>,
  stored: Map<string, Preference>,
  createdAt: Date,
): Promise<void> {
  const slotMap = new Map<string, [string, string, string]>();
  for (const [pid] of dated) {
    const pref = stored.get(pid);
    if (pref === undefined) continue;
    const slot: [string, string, string] = [pref.subject_entity, pref.key, pref.value_entity];
    slotMap.set(JSON.stringify(slot), slot);
  }
  const slots = [...slotMap.values()];
  if (!slots.length) return;
  const bySlot = new Map<string, Map<string, EdgeRow[]>>();
  for (const edge of await loadSlotEdges(runner, ns, slots)) {
    const pref = preferenceOf(edge);
    const key = JSON.stringify([pref.subject_entity, pref.key, pref.value_entity]);
    let group = bySlot.get(key);
    if (group === undefined) {
      group = new Map();
      bySlot.set(key, group);
    }
    const list = group.get(pref.id);
    if (list === undefined) group.set(pref.id, [edge]);
    else list.push(edge);
  }
  const stamped = toIso(createdAt)!;
  const retired: EdgeWrite[] = [];
  const rows: EdgeWrite[] = [];
  for (const [slotKey] of slotMap) {
    const group = bySlot.get(slotKey);
    if (group === undefined) continue;
    const runs = stanceRuns(group);
    if (!runs.length || runsMatch(group, runs)) continue;
    const latestById = new Map<string, EdgeRow>();
    const revs = new Map<string, number>();
    const sourceRetired = new Set<string>();
    for (const [gid, edges] of group) {
      const latest = newestEdge(edges)!;
      latestById.set(gid, latest);
      revs.set(gid, revisionOf(latest));
      if (!latest.props.is_current && bySource(latest.props.invalidated_by)) sourceRetired.add(gid);
      if (latest.props.is_current) {
        retired.push([latest.type, latest.from_id, latest.to_id, { ...latest.props, is_current: false }]);
      }
    }
    const lastForGid = new Map<string, number>();
    for (const [i, { gid }] of runs.entries()) lastForGid.set(gid, i);
    for (let i = 0; i < runs.length; i += 1) {
      const { start, gid, props: srcProps, end, nextGid } = runs[i]!;
      const latest = latestById.get(gid)!;
      const nextRev = (revs.get(gid) ?? 0) + 1;
      revs.set(gid, nextRev);
      const isLast = end === null && i === lastForGid.get(gid);
      const keepRetired = isLast && sourceRetired.has(gid);
      const entry: Props = {
        ...srcProps,
        revision: nextRev,
        event_time: toIso(start),
        is_current: isLast && !keepRetired,
        invalidated_by: keepRetired ? latest.props.invalidated_by : end === null ? null : nextGid,
        invalidated_at: keepRetired ? latest.props.invalidated_at : end === null ? null : toIso(end),
        invalidated_known_at: keepRetired ? latest.props.invalidated_known_at : end === null ? null : stamped,
        created_at: stamped,
      };
      rows.push([latest.type, latest.from_id, latest.to_id, entry]);
      if (isLast) {
        stored.set(
          gid,
          preferenceOf({ type: latest.type, from_id: latest.from_id, to_id: latest.to_id, props: entry }),
        );
      }
    }
  }
  if (rows.length) {
    precheckEdges(runner, ns, L_PROFILE, L_ENTITY, [...retired, ...rows]);
    await schedule(
      runner,
      ns,
      rows.map(([, , , props]) => props),
    );
    await runner.createEdges(ns, L_PROFILE, L_ENTITY, [...retired, ...rows]);
  }
}

export interface CreatePreferenceArgs {
  subject_entity: string;
  key: string;
  value_entity: string;
  id?: string | null;
  stance: Stance;
  about_entity?: string | null;
  strength?: number | null;
  properties?: JsonObject | null;
  event_time?: Date | null;
}

/**
 * Create one preference, failing if its id exists, except one an opposite stance retired is reasserted.
 *
 * The new preference settles with its current opposite stance by effective time (see settlePreference).
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param args (CreatePreferenceArgs): the preference fields.
 * @param warnings (InsertWarning[] | null): receives the stance and value warnings.
 * @return (Preference): the created preference.
 */
export async function createPreference(
  runner: Runner,
  ns: string,
  given: CreatePreferenceArgs,
  warnings: InsertWarning[] | null = null,
): Promise<Preference> {
  requireChoice("preference stance", given.stance, STANCES, true);
  validateStrength(given.strength);
  requireStr("preference subject_entity", given.subject_entity);
  requireStr("preference key", given.key);
  requireStr("preference value_entity", given.value_entity);
  const args = {
    ...given,
    subject_entity: ids.canonicalId(given.subject_entity),
    value_entity: ids.canonicalId(given.value_entity),
    about_entity: ids.canonicalId(given.about_entity),
  };
  const key = ids.preferenceKey(args.key);
  requireJsonMapping("properties", args.properties);
  requireDatetime("event_time", args.event_time);
  validateOwnId("preference", args.id);
  const pid = args.id || ids.preferenceId(args.subject_entity, args.stance, key, args.value_entity);
  await requirePreferenceRefs(runner, ns, args);
  const props = encodePreferenceProps({
    ns,
    id: pid,
    revision: 1,
    subject_entity: args.subject_entity,
    key,
    about_entity: args.about_entity ?? null,
    strength: args.strength ?? null,
    properties: mergeProps(null, args.properties),
    event_time: args.event_time ?? null,
    created_at: now(),
    is_current: true,
  });
  const type = preferenceEdgeType(args.stance);
  precheckEdges(runner, ns, L_PROFILE, L_ENTITY, [
    [type, ids.profileId(args.subject_entity), args.value_entity, props],
  ]);
  const profileId = await ensureProfile(runner, ns, args.subject_entity, now());
  await runner.lockNode(ns, L_PROFILE, profileId);
  const prior = await newestPreference(runner, ns, pid);
  if (prior !== null) {
    if (prior.invalidated_at === null) throw new ConflictError("Preference", pid);
    const { subject_entity, stance, value_entity } = args;
    const given = preferenceIdentity({ ...prior, subject_entity, stance, key, value_entity });
    requireSamePreference(pid, preferenceIdentity(prior), given);
    props.revision = prior.revision + 1;
    const cleared = Object.keys(factValues("preference", prior)).map((k) => [k, null] as const);
    const stating = factValues("preference", { ...props, properties: args.properties });
    const said = { ...Object.fromEntries(cleared), ...stating };
    const at = fromIso(props.created_at as string)!;
    await recordEvidence(runner, ns, [pid], [], at, new Map([[pid, saying(said, at, at)]]));
  }
  const ends = { value_entity: args.value_entity, profile_id: profileId, stance: args.stance };
  const written = await writePreferenceVersion(runner, ns, ends, props, false);
  const [settled, found] = await settlePreference(runner, ns, written);
  warnings?.push(...found);
  return settled;
}

export interface UpdatePreferenceArgs {
  strength?: number | null;
  properties?: JsonObject | null;
  remove_properties: readonly string[];
  event_time?: Date | null;
  clear?: readonly string[];
}

/**
 * Create a new version of a preference, merging properties; an unchanged update is a no-op.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param pid (string): the preference id.
 * @param args (UpdatePreferenceArgs): the new strength, properties to merge and remove, valid time, and the fields to clear (strength, about_entity, event_time).
 * @param aboutDropped (boolean): true when an entity delete writes the version to drop a deleted about_entity.
 * @return (Preference): the current version, or without event_time to one whose current version takes effect later, the new version valid now, written alongside it.
 */
export async function updatePreference(
  runner: Runner,
  ns: string,
  pid: string,
  args: UpdatePreferenceArgs,
  aboutDropped = false,
): Promise<Preference> {
  validateStrength(args.strength);
  requireJsonMapping("properties", args.properties);
  requireList("remove_properties", args.remove_properties);
  requireDatetime("event_time", args.event_time);
  const cleared = requireClear("preferences.update", args.clear ?? [], PREFERENCE_CLEARABLE, {
    strength: args.strength,
    event_time: args.event_time,
  });
  requireChanges({
    strength: args.strength ?? undefined,
    properties: args.properties ?? undefined,
    remove_properties: args.remove_properties.length ? args.remove_properties : undefined,
    event_time: args.event_time ?? undefined,
    clear: cleared.size ? cleared : undefined,
  });
  const current = await lockCurrent(runner, ns, pid, "preference", getPreference, newestPreference, (pref) => [
    L_PROFILE,
    pref.profile_id,
  ]);
  const newStrength = cleared.has("strength") ? null : (args.strength ?? current.strength);
  const newProps = mergeProps(current.properties, args.properties, args.remove_properties);
  const newEventTime = cleared.has("event_time") ? null : (args.event_time ?? current.event_time);
  const newAbout = cleared.has("about_entity") ? null : current.about_entity;
  const dated = args.event_time != null || cleared.has("event_time");
  const nowEdge = dated ? null : await validNow(runner, ns, current);
  const removed = Object.fromEntries((args.remove_properties ?? []).map((k) => [k, null]));
  const values = factValues("preference", {
    strength: args.strength,
    properties: { ...args.properties, ...removed },
  });
  for (const key of FACT_FIELDS.preference) if (cleared.has(key)) values[key] = null;
  if (
    current.is_current &&
    nowEdge === null &&
    sameStrength(newStrength, current.strength) &&
    newAbout === current.about_entity &&
    deepEqual(newProps, current.properties) &&
    toIso(newEventTime) === toIso(current.event_time)
  ) {
    await editHandFact(runner, ns, pid, values, toIso(now())!, toIso(current.created_at)!);
    return current;
  }
  const createdAt = now();
  let shown: Preference | null = null;
  if (nowEdge !== null) {
    const was = preferenceOf(nowEdge);
    const lead = encodePreferenceProps({
      ns,
      id: pid,
      revision: current.revision + 1,
      subject_entity: was.subject_entity,
      key: was.key,
      about_entity: cleared.has("about_entity") ? null : was.about_entity,
      strength: cleared.has("strength") ? null : (args.strength ?? was.strength),
      properties: mergeProps(was.properties, args.properties, args.remove_properties),
      event_time: was.event_time,
      created_at: createdAt,
      is_current: false,
      about_dropped: aboutDropped,
    });
    shown = await writePreferenceVersion(runner, ns, was, lead, false);
  }
  const props = encodePreferenceProps({
    ns,
    id: pid,
    revision: current.revision + (shown === null ? 1 : 2),
    subject_entity: current.subject_entity,
    key: current.key,
    about_entity: newAbout,
    strength: newStrength,
    properties: newProps,
    event_time: newEventTime,
    created_at: createdAt,
    is_current: current.invalidated_at === null,
    about_dropped: aboutDropped,
  });
  if (current.invalidated_at !== null) {
    Object.assign(props, {
      invalidated_at: toIso(current.invalidated_at),
      invalidated_by: current.invalidated_by,
      invalidated_known_at: toIso(current.invalidated_known_at),
    });
  }
  const written = await writePreferenceVersion(runner, ns, current, props, current.is_current);
  const at = props.created_at as string;
  await editHandFact(runner, ns, pid, values, at, at);
  return shown ?? written;
}

export async function listPreferenceVersions(
  runner: Runner,
  ns: string,
  pid: string,
  newestFirst: boolean,
): Promise<Preference[]> {
  requireStr("preference id", pid, "id");
  const prefs = (await typedEdgeVersions(runner, ns, pid, isPreferenceType)).map(preferenceOf);
  if (newestFirst) prefs.reverse();
  return prefs;
}

export async function listPreferences(
  runner: Runner,
  ns: string,
  args: {
    subject_entity?: string | null;
    key?: string | null;
    stance?: Stance | null;
    skip: number;
    limit: number;
    after?: string | null;
    at?: AsOf | null;
  },
): Promise<Preference[]> {
  requireOptionalText("subject_entity filter", args.subject_entity);
  requireOptionalText("key filter", args.key);
  if (args.stance != null) requireChoice("preference stance", args.stance, STANCES, true);
  const equals: Props = {};
  if (args.subject_entity != null) equals.subject_entity = ids.canonicalId(args.subject_entity);
  if (args.key != null) equals.key = ids.preferenceKey(args.key);
  const filter = {
    from_label: L_PROFILE,
    to_label: null,
    type: args.stance != null ? preferenceEdgeType(args.stance) : null,
    current_only: !explicit(args.at),
    equals,
    id_gt: args.after,
  };
  if (args.at?.scheduled) {
    const keep = (p: Preference) =>
      [
        [equals.subject_entity, p.subject_entity],
        [equals.key, p.key],
        [args.stance, p.stance],
      ].every(([want, got]) => want == null || want === got);
    const fetch = (skip: number, limit: number) => runner.matchEdges(ns, { ...filter, skip, limit });
    return scheduledPage(fetch, preferenceOf, args.at, "preference", keep, args);
  }
  if (args.at) {
    const edges = (await allEdges(runner, ns, filter)).filter((e) => isPreferenceType(e.type));
    return (await stancesAsOf(runner, ns, edges, args.at)).slice(args.skip, args.skip + args.limit);
  }
  return (await runner.matchEdges(ns, { ...filter, skip: args.skip, limit: args.limit })).map(preferenceOf);
}

/**
 * Delete a preference and all of its versions, and bring back the opposite stance it retired when still stated.
 *
 * The count leaves out a version an entity delete wrote only to drop a deleted about_entity.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param pid (string): the preference id.
 * @return (DeleteResult): counts of what was removed.
 */
export async function deletePreference(runner: Runner, ns: string, pid: string): Promise<DeleteResult> {
  requireStr("preference id", pid, "id");
  const versions = await typedEdgeVersions(runner, ns, pid, isPreferenceType);
  if (!versions.length) throw new NotFoundError("Preference", pid, undefined, { namespace: ns });
  await runner.lockNode(ns, L_PROFILE, versions[0]!.from_id);
  await deleteEvidence(runner, ns, pid);
  await runner.deleteEdges(ns, pid);
  const support = (ids: string[]) => sourceSupport(runner, ns, "", null, ids);
  for (const back of await restoreStances(runner, ns, versions, support, null, now())) {
    const pref = await getPreference(runner, ns, back);
    if (pref !== null) await settlePreference(runner, ns, pref);
  }
  return { ...NO_DELETES, warnings: [], deleted_preference_versions: authoredVersions(versions) };
}

async function readSteps(runner: Runner, ns: string, tid: string): Promise<DecisionStep[]> {
  return stepsOf(await runner.childNodes(ns, L_TRACE, tid, R_HAS_STEP, L_STEP));
}

/**
 * Decode a trace's stored step nodes into its steps, in step order.
 *
 * @param rows (readonly Props[]): the step nodes' properties.
 * @return (DecisionStep[]): the steps.
 */
function stepsOf(rows: readonly Props[]): DecisionStep[] {
  return rows
    .map((r) => ({
      order: Math.trunc(Number(r.order)),
      relation_id: r.relation_id as string,
      from_entity: r.from_entity as string,
      to_entity: r.to_entity as string,
    }))
    .sort((a, b) => a.order - b.order);
}

export async function getTrace(runner: Runner, ns: string, tid: string): Promise<DecisionTrace | null> {
  requireStr("decision id", tid, "id");
  const props = await runner.getNode(ns, L_TRACE, tid);
  if (props === null) return null;
  return decodeTrace(props, await readSteps(runner, ns, tid));
}

/**
 * Report whether a decision was last marked reversed by an edit or removal of the sources that stated it.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param trace (DecisionTrace): the stored decision.
 * @return (Promise<boolean>): true when it is reversed and was last written when a version of one of its sources was replaced.
 */
export async function reversedBySource(runner: Runner, ns: string, trace: DecisionTrace): Promise<boolean> {
  if (trace.status !== "reversed") return false;
  const rows = await nodesWhere(runner, ns, L_EVIDENCE, "target_id", [trace.id]);
  const stated = new Set(rows.map((row) => row.source_version));
  return [...(await evidenceVersions(runner, ns, rows)).values()].some((version) =>
    loads<Array<Record<string, string | null>>>(version.replacements_json, []).some(
      (r) =>
        fromIso(r.known_at!)!.getTime() === trace.updated_at.getTime() && (r.by === version.id || !stated.has(r.by)),
    ),
  );
}

/**
 * Fetch many decision traces by id, in the order given, skipping ids with no trace.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param tids (readonly string[]): decision ids.
 * @return (DecisionTrace[]): the traces found.
 */
export async function getTraces(runner: Runner, ns: string, tids: readonly string[]): Promise<DecisionTrace[]> {
  const nodes = await nodesById(runner, ns, L_TRACE, tids);
  const rows = tids.filter((tid) => nodes.has(tid)).map((tid) => nodes.get(tid)!);
  return decodeTraces(runner, ns, rows);
}

/**
 * Read the nodes that edges of one type link to each of many nodes.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param parent (string): the parents' label.
 * @param parentIds (string[]): the parents' node ids.
 * @param etype (string): the edge type from parent to child.
 * @param child (string): the children's label.
 * @return (Map<string, Props[]>): the children of each parent that has any, by its id.
 */
async function childrenOf(
  runner: Runner,
  ns: string,
  parent: string,
  parentIds: string[],
  etype: string,
  child: string,
): Promise<Map<string, Props[]>> {
  if (runner.childrenOf) return runner.childrenOf(ns, parent, parentIds, etype, child);
  const edges = await edgesAt(runner, ns, { from_label: parent, to_label: child, type: etype }, "from_in", parentIds);
  const nodes = await nodesById(
    runner,
    ns,
    child,
    edges.map((edge) => edge.to_id),
  );
  const children = new Map<string, Props[]>();
  for (const edge of edges) {
    const node = nodes.get(edge.to_id);
    if (!node) continue;
    if (!children.has(edge.from_id)) children.set(edge.from_id, []);
    children.get(edge.from_id)!.push(node);
  }
  return children;
}

/**
 * Rebuild stored decision traces with their steps, in the order given, reading every trace's steps at once.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rows (readonly Props[]): the stored decision trace nodes.
 * @return (DecisionTrace[]): the traces.
 */
export async function decodeTraces(runner: Runner, ns: string, rows: readonly Props[]): Promise<DecisionTrace[]> {
  const tids = rows.map(idOf);
  const steps = await childrenOf(runner, ns, L_TRACE, tids, R_HAS_STEP, L_STEP);
  return rows.map((row) => decodeTrace(row, stepsOf(steps.get(idOf(row)) ?? [])));
}

/**
 * The relation and ends one decision step names, to compare a stored step with a resolved one.
 *
 * @param s (DecisionStep): the step.
 * @return (string[]): its relation id and end ids.
 */
function stepEnds(s: DecisionStep): string[] {
  return [s.relation_id, s.from_entity, s.to_entity];
}

/**
 * Resolve decision step relation ids to their latest versions, so a step can name a retired relation.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param stepRelIds (readonly string[]): ordered relation ids.
 * @return (DecisionStep[]): the steps; throws ValidationError for an id with no version.
 */
async function resolveSteps(runner: Runner, ns: string, stepRelIds: readonly string[]): Promise<DecisionStep[]> {
  const versions = await relationVersions(runner, ns, dedupList(stepRelIds));
  const steps: DecisionStep[] = [];
  for (const [order, relId] of stepRelIds.entries()) {
    const edge = newestEdge(versions.get(relId) ?? []);
    if (edge === null)
      throw new ValidationError(`decision step references unknown relation ${pyRepr(relId)}`, {
        code: "unknown_reference",
      });
    steps.push({ order, relation_id: relId, from_entity: edge.from_id, to_entity: edge.to_id });
  }
  return steps;
}

async function writeTraceStructure(
  runner: Runner,
  ns: string,
  args: {
    tid: string;
    actor_entity: string | null;
    outcome_entity: string | null;
    alternative_entities: string[];
  },
): Promise<void> {
  const { tid } = args;
  if (args.actor_entity !== null)
    await runner.createEdges(ns, L_ENTITY, L_TRACE, [[R_MADE_DECISION, args.actor_entity, tid, { ns }]]);
  const outcome: EdgeWrite[] = args.outcome_entity === null ? [] : [[R_RESULTED_IN, tid, args.outcome_entity, { ns }]];
  const considered = args.alternative_entities.map((alt): EdgeWrite => [R_CONSIDERED, tid, alt, { ns }]);
  await runner.createEdges(ns, L_TRACE, L_ENTITY, [...outcome, ...considered]);
}

/**
 * Write the steps of a decision trace, the new step nodes before the stale ones are deleted.
 *
 * A linked step keeps its stored ends until its links are rewritten, so a cut-off write still names the old ends.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param tid (string): the trace id.
 * @param steps (DecisionStep[]): the ordered steps to store.
 * @return (Promise<void>): resolves once the steps are stored.
 */
async function writeSteps(runner: Runner, ns: string, tid: string, steps: DecisionStep[]): Promise<void> {
  const keyed = steps.map((step) => [ids.stepId(tid, step.order), step] as const);
  const sids = keyed.map(([sid]) => sid);
  const rows = keyed.map(
    ([sid, step]): NodeRow => [
      sid,
      {
        id: sid,
        ns,
        relation_id: step.relation_id,
        order: step.order,
        from_entity: step.from_entity,
        to_entity: step.to_entity,
      },
    ],
  );
  const linked = new Set((await runner.childNodes(ns, L_TRACE, tid, R_HAS_STEP, L_STEP)).map(idOf));
  await runner.upsertNodes(
    ns,
    L_STEP,
    rows.filter(([sid]) => !linked.has(sid)),
  );
  await runner.createEdges(
    ns,
    L_TRACE,
    L_STEP,
    keyed
      .filter(([sid]) => !linked.has(sid))
      .map(([sid, step]): EdgeWrite => [R_HAS_STEP, tid, sid, { ns, order: step.order }]),
  );
  await runner.deleteNodes(ns, L_STEP, [...linked].filter((sid) => !sids.includes(sid)).sort());
  const stored = new Map<string, string[]>();
  for (const edge of await edgesAt(runner, ns, { from_label: L_STEP, to_label: L_ENTITY }, "from_in", sids)) {
    stored.set(edge.from_id, [...(stored.get(edge.from_id) ?? []), `${edge.type}\u0000${edge.to_id}`]);
  }
  const wanted = new Map(
    keyed.map(([sid, step]) => [sid, [`${R_FROM}\u0000${step.from_entity}`, `${R_TO}\u0000${step.to_entity}`].sort()]),
  );
  const stale = sids.filter((sid) => !deepEqual((stored.get(sid) ?? []).sort(), wanted.get(sid)));
  for (const sid of stale.filter((s) => stored.has(s))) {
    for (const kind of [R_FROM, R_TO]) await runner.deleteEdgesTouchingByType(ns, L_STEP, sid, kind);
  }
  await runner.createEdges(
    ns,
    L_STEP,
    L_ENTITY,
    keyed
      .filter(([sid]) => stale.includes(sid))
      .flatMap(([sid, step]): EdgeWrite[] => [
        [R_FROM, sid, step.from_entity, { ns }],
        [R_TO, sid, step.to_entity, { ns }],
      ]),
  );
  await runner.upsertNodes(
    ns,
    L_STEP,
    rows.filter(([sid]) => linked.has(sid)),
  );
}

async function clearTraceStructure(runner: Runner, ns: string, tid: string): Promise<void> {
  for (const rtype of [R_MADE_DECISION, R_RESULTED_IN, R_CONSIDERED]) {
    await runner.deleteEdgesTouchingByType(ns, L_TRACE, tid, rtype);
  }
}

export interface UpsertTraceArgs {
  tid: string | null;
  title: string;
  step_rel_ids: readonly string[];
  actor_entity: string | null;
  summary: string | null;
  rationale: string | null;
  outcome_entity: string | null;
  alternative_entities: readonly string[];
  status: Status;
  event_time: Date | null;
  created_at: Date;
  create?: boolean;
  updated_at?: Date | null;
  status_history?: readonly StatusChange[];
}

/**
 * Report whether a stored trace has exactly the links its fields name: actor, outcome, alternatives, step ends.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param trace (DecisionTrace): the stored trace, with its steps.
 * @return (boolean): true when no link is missing, extra, or repeated.
 */
async function traceLinksIntact(runner: Runner, ns: string, trace: DecisionTrace): Promise<boolean> {
  const made = await edgesAt(runner, ns, { from_label: L_ENTITY, to_label: L_TRACE, type: R_MADE_DECISION }, "to_in", [
    trace.id,
  ]);
  const actors = made.map((e) => e.from_id).sort();
  if (!deepEqual(actors, trace.actor_entity === null ? [] : [trace.actor_entity])) return false;
  const named = trace.alternative_entities.map((alt) => `${R_CONSIDERED}\u0000${alt}`);
  if (trace.outcome_entity !== null) named.push(`${R_RESULTED_IN}\u0000${trace.outcome_entity}`);
  const out = await edgesAt(runner, ns, { from_label: L_TRACE, to_label: L_ENTITY }, "from_in", [trace.id]);
  if (!deepEqual(out.map((e) => `${e.type}\u0000${e.to_id}`).sort(), named.sort())) return false;
  return stepLinksIntact(runner, ns, trace);
}

/**
 * Report whether the steps of a stored trace have exactly the FROM and TO links their relations name.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param trace (DecisionTrace): the stored trace, with its steps.
 * @return (boolean): true when no step link is missing, extra, or repeated.
 */
async function stepLinksIntact(runner: Runner, ns: string, trace: DecisionTrace): Promise<boolean> {
  const sids = trace.steps.map((step) => ids.stepId(trace.id, step.order));
  const ends = await edgesAt(runner, ns, { from_label: L_STEP, to_label: L_ENTITY }, "from_in", sids);
  const expected = trace.steps.flatMap((step, k) => [
    `${R_FROM}\u0000${sids[k]}\u0000${step.from_entity}`,
    `${R_TO}\u0000${sids[k]}\u0000${step.to_entity}`,
  ]);
  return deepEqual(ends.map((e) => `${e.type}\u0000${e.from_id}\u0000${e.to_id}`).sort(), expected.sort());
}

/**
 * Insert-semantics upsert of a decision trace and its structure; an unchanged trace is a no-op.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param args (UpsertTraceArgs): the trace fields, ordered step relation ids, timestamp, the update time to store (default the timestamp), and create, which throws ConflictError after every input is checked when the trace already exists.
 * @return (DecisionTrace): the stored trace.
 */
export async function upsertTrace(runner: Runner, ns: string, given: UpsertTraceArgs): Promise<DecisionTrace> {
  requireChoice("decision status", given.status, STATUSES);
  requireStr("decision title", given.title);
  const title = ids.normalizeText(given.title);
  if (given.actor_entity !== null) requireStr("decision actor_entity", given.actor_entity);
  requireOptionalText("decision summary", given.summary, true);
  requireOptionalText("decision rationale", given.rationale, true);
  requireList("decision steps", given.step_rel_ids);
  requireList("alternative_entities", given.alternative_entities);
  requireDatetime("event_time", given.event_time);
  await schedule(runner, ns, [{ event_time: toIso(given.event_time ?? null) }]);
  validateOwnId("decision", given.tid);
  const args = {
    ...given,
    actor_entity: ids.canonicalId(given.actor_entity),
    outcome_entity: ids.canonicalId(given.outcome_entity),
  };
  const alternatives = dedupList(args.alternative_entities.map(ids.canonicalId));
  const tid = args.tid || ids.decisionId(args.actor_entity, title);
  await requireTraceRefs(runner, ns, { ...args, alternative_entities: alternatives });
  const steps = await resolveSteps(runner, ns, args.step_rel_ids);
  await runner.lockNode(ns, L_TRACE, tid);
  const existing = await getTrace(runner, ns, tid);
  if (args.create && existing !== null) throw new ConflictError("DecisionTrace", tid);
  if (
    existing !== null &&
    existing.title === title &&
    existing.actor_entity === args.actor_entity &&
    existing.summary === args.summary &&
    existing.rationale === args.rationale &&
    existing.status === args.status &&
    existing.outcome_entity === args.outcome_entity &&
    deepEqual(existing.alternative_entities, alternatives) &&
    toIso(existing.event_time) === toIso(args.event_time) &&
    deepEqual(existing.steps.map(stepEnds), steps.map(stepEnds)) &&
    (await traceLinksIntact(runner, ns, existing))
  ) {
    return existing;
  }
  const stamp = args.updated_at ?? args.created_at;
  const history = [...(existing?.status_history ?? args.status_history ?? [])];
  if (existing !== null && existing.status !== args.status) history.push({ status: existing.status, at: stamp });
  const props = encodeTraceProps({
    ns,
    id: tid,
    title,
    actor_entity: args.actor_entity,
    summary: args.summary,
    rationale: args.rationale,
    status: args.status,
    outcome_entity: args.outcome_entity,
    alternative_entities: alternatives,
    event_time: args.event_time,
    created_at: existing !== null ? existing.created_at : args.created_at,
    updated_at: stamp,
    status_history: history,
  });
  precheckNodes(runner, ns, L_TRACE, [[tid, props]]);
  const keepSteps =
    existing !== null &&
    deepEqual(existing.steps.map(stepEnds), steps.map(stepEnds)) &&
    (await stepLinksIntact(runner, ns, existing));
  if (existing === null) await runner.upsertNode(ns, L_TRACE, tid, props);
  else await clearTraceStructure(runner, ns, tid);
  await writeTraceStructure(runner, ns, {
    tid,
    actor_entity: args.actor_entity,
    outcome_entity: args.outcome_entity,
    alternative_entities: alternatives,
  });
  if (existing !== null) await runner.upsertNode(ns, L_TRACE, tid, props);
  if (!keepSteps) await writeSteps(runner, ns, tid, steps);
  return decodeTrace(props, steps);
}

export interface CreateTraceArgs {
  title: string;
  steps: readonly string[];
  id?: string | null;
  actor_entity?: string | null;
  summary?: string | null;
  rationale?: string | null;
  outcome_entity?: string | null;
  alternative_entities: readonly string[];
  status: Status;
  event_time?: Date | null;
}

/**
 * Refuse a decision that lists its outcome among the alternatives it passed over.
 *
 * @param outcomeEntity (string | null): the outcome entity id.
 * @param alternativeEntities (readonly string[]): the alternative entity ids.
 */
function requireUnchosen(outcomeEntity: string | null, alternativeEntities: readonly string[]): void {
  requireList("alternative_entities", alternativeEntities);
  const outcome = ids.canonicalId(outcomeEntity);
  if (outcome != null && alternativeEntities.some((a) => ids.canonicalId(a) === outcome)) {
    throw new ValidationError(
      `alternative_entities lists the outcome_entity ${pyRepr(outcome)}; list only the entities not chosen`,
      { field: "alternative_entities" },
    );
  }
}

/**
 * Create one decision trace, failing if its id already exists.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param args (CreateTraceArgs): the trace fields.
 * @return (DecisionTrace): the created trace.
 */
export async function createTrace(runner: Runner, ns: string, args: CreateTraceArgs): Promise<DecisionTrace> {
  requireStr("decision title", args.title);
  const actor = args.actor_entity ?? null;
  if (actor !== null) requireStr("decision actor_entity", actor);
  validateOwnId("decision", args.id);
  requireUnchosen(args.outcome_entity ?? null, args.alternative_entities);
  return upsertTrace(runner, ns, {
    tid: args.id ?? null,
    title: args.title,
    step_rel_ids: args.steps,
    actor_entity: actor,
    summary: args.summary ?? null,
    rationale: args.rationale ?? null,
    outcome_entity: args.outcome_entity ?? null,
    alternative_entities: args.alternative_entities,
    status: args.status,
    event_time: args.event_time ?? null,
    created_at: now(),
    create: true,
  });
}

export interface UpdateTraceFields {
  title?: string;
  steps?: readonly string[];
  actor_entity?: string | null;
  summary?: string | null;
  rationale?: string | null;
  outcome_entity?: string | null;
  alternative_entities?: readonly string[];
  status?: Status;
  event_time?: Date | null;
  clear?: readonly string[];
}

/**
 * Update a decision trace in place, rewriting its structure; omitted fields and null keep their values.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param tid (string): the trace id.
 * @param fields (UpdateTraceFields): the fields to change.
 * @return (DecisionTrace): the updated trace.
 */
export async function updateTrace(
  runner: Runner,
  ns: string,
  tid: string,
  fields: UpdateTraceFields,
): Promise<DecisionTrace> {
  checkOptions("decisions.update", fields, DECISION_UPDATE_FIELDS);
  fields = Object.fromEntries(Object.entries(fields).filter(([, value]) => value != null));
  const cleared = requireClear("decisions.update", fields.clear ?? [], DECISION_CLEARABLE, { ...fields });
  requireChanges({ ...fields, clear: cleared.size ? cleared : undefined });
  await runner.lockNode(ns, L_TRACE, tid);
  const existing = await getTrace(runner, ns, tid);
  if (existing === null) throw new NotFoundError("DecisionTrace", tid, undefined, { namespace: ns });
  const pick = <K extends keyof UpdateTraceFields>(key: K, fallback: Exclude<UpdateTraceFields[K], undefined>) =>
    cleared.has(key)
      ? ((LIST_FIELDS.includes(key) ? [] : null) as Exclude<UpdateTraceFields[K], undefined>)
      : fields[key] !== undefined
        ? (fields[key] as Exclude<UpdateTraceFields[K], undefined>)
        : fallback;
  const outcome = pick("outcome_entity", existing.outcome_entity);
  const alternatives = pick("alternative_entities", existing.alternative_entities);
  if (fields.outcome_entity !== undefined || fields.alternative_entities !== undefined) {
    requireUnchosen(outcome, alternatives);
  }
  const written = await upsertTrace(runner, ns, {
    tid,
    title: pick("title", existing.title),
    step_rel_ids: pick(
      "steps",
      existing.steps.map((s) => s.relation_id),
    ),
    actor_entity: pick("actor_entity", existing.actor_entity),
    summary: pick("summary", existing.summary),
    rationale: pick("rationale", existing.rationale),
    outcome_entity: outcome,
    alternative_entities: alternatives,
    status: pick("status", existing.status),
    event_time: pick("event_time", existing.event_time),
    created_at: now(),
  });
  const own = FACT_FIELDS.decision.filter((k) => k in fields || cleared.has(k as keyof UpdateTraceFields));
  const values = Object.fromEntries(own.map((k) => [k, written[k as keyof DecisionTrace]])) as JsonObject;
  const at = toIso(written.updated_at)!;
  await editHandFact(runner, ns, tid, values, at, at);
  return written;
}

export async function listTraces(
  runner: Runner,
  ns: string,
  args: {
    actor_entity?: string | null;
    status?: Status | null;
    skip: number;
    limit: number;
    after?: string | null;
  },
): Promise<DecisionTrace[]> {
  requireOptionalText("actor_entity filter", args.actor_entity);
  requireOptionalText("status filter", args.status);
  if (args.status != null) requireChoice("decision status", args.status, STATUSES);
  const equals: Props = {};
  if (args.actor_entity != null) equals.actor_entity = ids.canonicalId(args.actor_entity);
  if (args.status != null) equals.status = args.status;
  const rows = await runner.matchNodes(ns, L_TRACE, { equals, skip: args.skip, limit: args.limit, id_gt: args.after });
  return decodeTraces(runner, ns, rows);
}

export async function deleteTrace(runner: Runner, ns: string, tid: string): Promise<DeleteResult> {
  requireStr("decision id", tid, "id");
  if (!(await deleteTracesQuietly(runner, ns, new Map([[tid, new Set()]])))) {
    throw new NotFoundError("DecisionTrace", tid, undefined, { namespace: ns });
  }
  await deleteEvidence(runner, ns, tid);
  return { ...NO_DELETES, warnings: [], deleted_decisions: 1 };
}

const NAMESPACE_SEPARATORS = /[-_. ]+/g;

/**
 * List the namespaces holding data whose names differ from an empty one only by case or separators.
 *
 * @param ns (string): the namespace.
 * @param held (Iterable<NamespaceInfo>): the namespaces that hold data, in name order.
 * @return (string[]): their names in name order, or none when ns holds data itself.
 */
export function similarNamespaces(ns: string, held: Iterable<NamespaceInfo>): string[] {
  const names = [...held].map((n) => n.namespace);
  if (names.includes(ns)) return [];
  const fold = (name: string): string => lower(name).replace(NAMESPACE_SEPARATORS, "-");
  return names.filter((n) => fold(n) === fold(ns));
}

/**
 * List the namespaces that hold entities, sources, or decisions, with what each holds by kind.
 *
 * @param runner (Runner): the graph runner.
 * @return (NamespaceInfo[]): one entry per namespace, in name order.
 */
export async function listNamespaces(runner: Runner): Promise<NamespaceInfo[]> {
  const counts = {
    entities: await runner.countNodesByNs(L_ENTITY),
    relations: await runner.countEdgesByNs(L_ENTITY, L_ENTITY, { current_only: true }),
    relation_history: await runner.countEdgesByNs(L_ENTITY, L_ENTITY),
    preferences: await runner.countEdgesByNs(L_PROFILE, L_ENTITY, { current_only: true }),
    preference_history: await runner.countEdgesByNs(L_PROFILE, L_ENTITY),
    decisions: await runner.countNodesByNs(L_TRACE),
    sources: await runner.countNodesByNs(L_SOURCE),
    passages: await runner.countNodesByNs(L_CHUNK),
  };
  for (const [current, every] of [
    [counts.relations, counts.relation_history],
    [counts.preferences, counts.preference_history],
  ]) {
    for (const [ns, n] of every) every.set(ns, n - (current.get(ns) ?? 0));
  }
  const held = new Set(
    [counts.entities, counts.relations, counts.sources, counts.decisions].flatMap((m) => [...m.keys()]),
  );
  const of = (ns: string, by: Map<string, number>) => by.get(ns) ?? 0;
  return [...held].sort(comparePy).map((ns) => ({
    namespace: ns,
    entities: of(ns, counts.entities),
    relations: of(ns, counts.relations),
    relation_history: of(ns, counts.relation_history),
    preferences: of(ns, counts.preferences),
    preference_history: of(ns, counts.preference_history),
    decisions: of(ns, counts.decisions),
    sources: of(ns, counts.sources),
    passages: of(ns, counts.passages),
  }));
}

export { placeholderIdentity, requireIdMatchesType };
