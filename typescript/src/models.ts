import { z } from "zod";
import { ValidationError } from "./errors.js";
import { canonicalEntityId, entityId, normalizeRelType } from "./ids.js";
import { comparePy, cpLen, isPlainObject, pyRepr, pyStrip } from "./internal/py.js";
import { epochMicros, parseIso, toIso } from "./internal/time.js";
import { STANCES } from "./labels.js";
import { Redactor } from "./redact.js";
import {
  didYouMean,
  hasControl,
  isBlank,
  isUnstorable,
  keyHint,
  LISTED_KEYS,
  PROTO_KEY_ERROR,
  rejectProtoKeys,
  requireCleanJson,
  requireJsonDepth,
  requireNoControl,
  requireUnit,
  suggestKey,
  typeName,
} from "./validate.js";

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | readonly JsonValue[]
  | { [key: string]: JsonValue };

/** Some settings of T, where an undefined one counts as not given. */
export type Given<T> = { [K in keyof T]?: T[K] | undefined };

export type DeepReadonly<T> = T extends Date
  ? T
  : T extends ReadonlyArray<infer U>
    ? ReadonlyArray<DeepReadonly<U>>
    : T extends object
      ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
      : T;
export type JsonObject = { [key: string]: JsonValue };

export const JsonValue: z.ZodType<JsonValue> = z.json() as z.ZodType<JsonValue>;

export const Stance = z.enum(STANCES);
export type Stance = z.infer<typeof Stance>;

export const Status = z.enum(["active", "completed", "reversed"]);
export type Status = z.infer<typeof Status>;

export type Outcome = "created" | "updated" | "unchanged";

export const DEFAULT_STANCE: Stance = "preference";
export const DEFAULT_STATUS: Status = "completed";

export const LLM_DEFAULTS = { temperature: 0, max_retries: 3, timeout: 120, concurrency: 4, max_tokens: 8192 } as const;

export const DateTimeInput = z
  .union([z.date(), z.string()], {
    error: (issue) => `expected an ISO 8601 string or a datetime, got ${typeName(issue.input)}`,
  })
  .transform((value, ctx) => {
    if (value instanceof Date) {
      if (Number.isNaN(value.getTime())) {
        ctx.addIssue({ code: "custom", message: "invalid date" });
        return z.NEVER;
      }
      return value;
    }
    try {
      const parsed = parseIso(value);
      toIso(parsed);
      return parsed;
    } catch {
      ctx.addIssue({ code: "custom", message: `Invalid ISO 8601 string: ${JSON.stringify(value)}` });
      return z.NEVER;
    }
  });
export type DateTimeInput = z.input<typeof DateTimeInput>;

const nullable = <T extends z.ZodType>(schema: T) => schema.nullish().transform((v) => v ?? null);
export const optString = nullable(z.string());
const optNumber = nullable(z.number());
/** Any number, NaN and infinity included, so the unit check reports them with the Python wording. */
const optUnit = nullable(z.custom<number>((value) => typeof value === "number", { error: "Expected number" }));
export const optInt = nullable(z.number().int());
const optDate = nullable(DateTimeInput);
/** Any defined value without a Date, left to requireCleanJson, so a property takes what entities.update takes, a bigint included. */
const PropertyValue = z
  .custom<JsonValue>((value) => value !== undefined)
  .superRefine((value, ctx) => {
    for (const path of datePaths(value, []))
      ctx.addIssue({ code: "custom", path, message: "cannot hold Date values; use an ISO 8601 string" });
  });
const props = <V extends z.ZodType<JsonValue, JsonValue> = z.ZodType<JsonValue, JsonValue>>(
  label: string,
  values?: V,
) =>
  z.preprocess(
    (value: Record<string, z.input<V>> | undefined) => {
      rejectProtoKeys(value);
      if (values === undefined) requireJsonDepth(label, value);
      return value;
    },
    z
      .record(z.string(), values ?? (PropertyValue as unknown as V))
      .default({})
      .transform((value) => {
        requireCleanJson(label, value);
        return value;
      }),
  );

const entityText = z.string().transform((value) => {
  if (!value || isBlank(value)) {
    throw new ValidationError(
      "entity type and name cannot be empty; an entity needs both, e.g. type='Person', name='Jane Doe'",
    );
  }
  return pyStrip(value);
});

const noControl = (label: string) =>
  z.string().transform((value) => {
    requireNoControl(label, value);
    return value;
  });

export const QuoteAlignment = z.enum(["exact", "normalized"]);
export type QuoteAlignment = z.output<typeof QuoteAlignment>;

export interface Evidence {
  /** The source the fact was read from. */
  source_id: string;
  /** The source version the fact was read from. */
  source_version: string;
  /** The chunk of that source version, when it was split. */
  chunk_id: string | null;
  /** The text that states the fact. */
  quote: string | null;
  /** Where the quote starts, in characters into the source text as stored, after any masking. */
  start_offset: number | null;
  /** Where the quote ends, in characters into the source text as stored, after any masking. */
  end_offset: number | null;
  /** How sure the extractor was, from 0 to 1. */
  confidence: number | null;
  /** How the quote matched the source text: exact, normalized when only case or whitespace differed, or null when it was not checked. */
  alignment: QuoteAlignment | null;
}

export interface EvidenceRecord extends Evidence {
  /** False once the source was retired or its text replaced, so it no longer states the fact. */
  is_current: boolean;
}

export const EvidenceSchema = z.object({
  source_id: z.string(),
  source_version: z.string(),
  chunk_id: optString,
  quote: optString,
  start_offset: optNumber,
  end_offset: optNumber,
  confidence: optNumber,
  alignment: QuoteAlignment.nullable(),
});

export interface Entity {
  /** Warnings this write call raised; empty when the record is read back. */
  warnings: InsertWarning[];
  /** What this write did to the record; null when the record is read back. */
  outcome: Outcome | null;
  /** The deterministic id, type:name in slug form. */
  id: string;
  /** The entity type, the schema's name when one matches. */
  type: string;
  /** The display name. */
  name: string;
  /** Other names the entity is known by. */
  aliases: string[];
  /** Ids in other systems, by system name. */
  external_ids: Record<string, string>;
  /** Stored properties, as JSON values. */
  properties: JsonObject;
  /** How many distinct sources mention the entity. */
  source_count: number;
  /** When the entity was first stored. */
  created_at: Date;
  /** When the entity was last written. */
  updated_at: Date;
  /** The last stored relevance score; null until maintenance decay runs. */
  relevance: number | null;
  /** When relevance was stored. */
  relevance_at: Date | null;
  /** True when stored only because a fact referenced it. */
  placeholder: boolean;
}

export interface Certification {
  /** Who certified the relation. */
  by: string;
  /** When the certification took effect. */
  at: Date;
  /** When the certification ended; null while it is in force. */
  until: Date | null;
  /** Why the relation was certified, if a reason was given. */
  note: string | null;
}

export interface Correction {
  /** The event time the version had before. */
  event_time: Date | null;
  /** When the correction was written. */
  at: Date;
}

export interface StatusChange {
  /** The status the decision had before. */
  status: Status;
  /** When the new status was written. */
  at: Date;
}

export type EndReason = "ended" | "superseded" | "judge" | "source";

export interface Relation {
  /** Warnings this write call raised; empty when the record is read back. */
  warnings: InsertWarning[];
  /** What this write did to the record; null when the record is read back. */
  outcome: Outcome | null;
  /** The deterministic id, the same for every version. */
  id: string;
  /** The version number, from 1. */
  revision: number;
  /** The id of the entity the relation starts at. */
  from_entity: string;
  /** The relation type in UPPER_SNAKE form. */
  type: string;
  /** The id of the entity the relation ends at. */
  to_entity: string;
  /** Stored properties, as JSON values. */
  properties: JsonObject;
  /** When the fact became true in the world, if known. */
  event_time: Date | null;
  /** When this version was stored. */
  created_at: Date;
  /** True for the version in force now. */
  is_current: boolean;
  /** How many distinct sources state the relation. */
  source_count: number;
  /** When this version stopped being true; null while current. */
  invalidated_at: Date | null;
  /** The version id that replaced this one. */
  invalidated_by: string | null;
  /** When the retirement was written. */
  invalidated_known_at: Date | null;
  /** Why this version was retired: ended by hand, superseded by a rival, retired by the LLM judge, or no longer stated by its source; null while not retired. */
  invalidated_reason: EndReason | null;
  /** The last stored relevance score; null until maintenance decay runs. */
  relevance: number | null;
  /** When relevance was stored. */
  relevance_at: Date | null;
  /** When the version was last certified as verified. */
  certified_at: Date | null;
  /** Who last certified the version. */
  certified_by: string | null;
  /** Every certification of this version, oldest first. */
  certifications: Certification[];
  /** Earlier event times this version had, oldest first. */
  corrections: Correction[];
}

export interface PropertyChange {
  /** The value before, or null when the key was not set. */
  old: JsonValue;
  /** The value after, or null when the key was removed. */
  new: JsonValue;
}

export interface RevisedRelation extends Relation {
  /** Each property key whose value differs from the previous revision; null when that is not stored. */
  changes: Record<string, PropertyChange> | null;
}

export interface CorrectedRelation {
  /** The corrected version. */
  relation: Relation;
  /** The ids of relations whose validity the correction changed. */
  changed: string[];
}

export interface Preference {
  /** Warnings this write call raised; empty when the record is read back. */
  warnings: InsertWarning[];
  /** What this write did to the record; null when the record is read back. */
  outcome: Outcome | null;
  /** The deterministic id, the same for every version. */
  id: string;
  /** The version number, from 1. */
  revision: number;
  /** The id of the subject's preference profile. */
  profile_id: string;
  /** The id of the entity that holds the preference. */
  subject_entity: string;
  /** preference or disinterest. */
  stance: Stance;
  /** What the preference is about, such as database. */
  key: string;
  /** The id of the entity preferred or not. */
  value_entity: string;
  /** The id of an entity that scopes the preference, if any. */
  about_entity: string | null;
  /** How strong the preference is, from 0 to 1. */
  strength: number | null;
  /** Stored properties, as JSON values. */
  properties: JsonObject;
  /** When the preference became true in the world, if known. */
  event_time: Date | null;
  /** When this version was stored. */
  created_at: Date;
  /** True for the version in force now. */
  is_current: boolean;
  /** When this version stopped being true; null while current. */
  invalidated_at: Date | null;
  /** The version id that replaced this one. */
  invalidated_by: string | null;
  /** When the retirement was written. */
  invalidated_known_at: Date | null;
  /** Why this version was retired: ended by hand, superseded by a rival, retired by the LLM judge, or no longer stated by its source; null while not retired. */
  invalidated_reason: EndReason | null;
  /** Earlier event times this version had, oldest first. */
  corrections: Correction[];
}

export interface RevisedPreference extends Preference {
  /** Each property key whose value differs from the previous revision; null when that is not stored. */
  changes: Record<string, PropertyChange> | null;
}

export interface CorrectedPreference {
  /** The corrected version. */
  preference: Preference;
  /** The ids of preferences whose validity the correction changed. */
  changed: string[];
}

export interface DecisionStep {
  /** The step's position in the trace, from 0. */
  order: number;
  /** The id of the relation the step follows. */
  relation_id: string;
  /** The id of the relation's start entity. */
  from_entity: string;
  /** The id of the relation's end entity. */
  to_entity: string;
}

export interface DecisionTrace {
  /** Warnings this write call raised; empty when the record is read back. */
  warnings: InsertWarning[];
  /** What this write did to the record; null when the record is read back. */
  outcome: Outcome | null;
  /** The deterministic id, from the actor and title. */
  id: string;
  /** The id of the entity that made the decision. */
  actor_entity: string | null;
  /** A short name for the decision. */
  title: string;
  /** What was decided. */
  summary: string | null;
  /** Why it was decided. */
  rationale: string | null;
  /** active, completed, or reversed. */
  status: Status;
  /** The id of the entity the decision chose. */
  outcome_entity: string | null;
  /** The ids of the entities it considered and passed over. */
  alternative_entities: string[];
  /** The relations the reasoning followed, in order. */
  steps: DecisionStep[];
  /** When the decision was made, if known. */
  event_time: Date | null;
  /** When the decision was first stored. */
  created_at: Date;
  /** When the decision was last written. */
  updated_at: Date;
  /** The statuses the decision had before, oldest first, with when each changed. */
  status_history: StatusChange[];
}

export interface InsertWarning {
  /** The warning code; docs/errors.md has a section for each. */
  code: string;
  /** What happened, naming the ids involved. */
  message: string;
  /** The source the warning is about, if any. */
  source_id: string | null;
  /** The chunk the warning is about, if any. */
  chunk_id: string | null;
  /** The merge record to pass to unmerge, for entity_merged. */
  merge_id: string | null;
}

/**
 * An insert warning not tied to a source or chunk.
 *
 * @param code (string): the warning code.
 * @param message (string): the warning message.
 * @return (InsertWarning): the warning.
 */
export function insertWarning(code: string, message: string): InsertWarning {
  return { code, message, source_id: null, chunk_id: null, merge_id: null };
}

export interface SchemaViolation {
  /** The warning code the write would raise in warn mode. */
  code: string;
  /** The same text as the warning. */
  message: string;
  /** The entity or relation id, from -TYPE-> to for a relation without one, or the type to rename. */
  item: string;
  /** The property at fault, if any. */
  property: string | null;
  /** What the item has: the property value, the unknown type, the endpoint id, or the relation count. */
  value: JsonValue;
}

export interface MergeRewrite {
  /** relation, preference, or decision. */
  kind: "relation" | "preference" | "decision";
  /** The id of the record after the rewrite. */
  id: string;
  /** The record before the merge. */
  original: JsonObject;
  /** The record as the merge wrote it. */
  rewritten: JsonObject;
  /** True when the rewritten id was already stored before the merge. */
  existed: boolean;
  /** True when the relation became a self-loop and was dropped. */
  dropped: boolean;
  /** The evidence of a dropped relation, or of a decision that moved, kept so unmerge restores it. */
  evidence: Evidence[];
  /** For each evidence row, the merges that carried it; empty when all were direct. */
  evidence_via: string[][];
  /** True when the relation had no current version and moved with every version and its evidence. */
  retired: boolean;
  /** For a retired record, each version the merge moved: its revision, creation time and ends. */
  carried: JsonObject[];
}

export interface MergeRecord {
  /** The merge id to pass to unmerge. */
  id: string;
  /** The id of the entity that was kept. */
  survivor_id: string;
  /** The id of the entity merged into it. */
  absorbed_id: string;
  /** The absorbed entity's input, restored by unmerge. */
  absorbed: JsonObject;
  /** Why the entities matched, such as alias. */
  reason: string;
  /** How sure the resolver was, from 0 to 1. */
  confidence: number;
  /** The two names or aliases, the external id, or the id that matched; empty for a manual merge. */
  matched: string[];
  /** Why the merge was made by hand, as given to entities.merge. */
  note: string | null;
  /** Who made the merge by hand, as given to entities.merge. */
  actor: string | null;
  /** The first source that caused the merge. */
  source_id: string | null;
  /** Every source that caused the merge. */
  source_ids: string[];
  /** The aliases the merge added to the survivor. */
  added_aliases: string[];
  /** The survivor's aliases the merge respelled with a capital letter. */
  replaced_aliases: string[];
  /** The external id keys the merge added to the survivor. */
  added_external_ids: string[];
  /** The property keys the merge added to the survivor. */
  added_properties: string[];
  /** Each relation, preference, and decision the merge moved. */
  rewrites: MergeRewrite[];
  /** When the merge was stored. */
  created_at: Date;
  /** When the merge was undone; null while it is live. */
  reverted_at: Date | null;
}

export interface SourceDiff {
  /** Relation ids both the old and new source text state. */
  kept: string[];
  /** Relation ids only the new source text states. */
  added: string[];
  /** Relation ids only older versions stated, now retired. */
  retired: string[];
}

export interface SourceVersion {
  id: string;
  source_id: string;
  media_type: string;
  metadata: JsonObject;
  event_time: Date | null;
  created_at: Date;
}

export interface SourceInfo {
  id: string;
  source_id: string;
  source_version: string | null;
  versions: SourceVersion[];
  created_at: Date | null;
  retired_at: Date | null;
  entities: number;
  relations: number;
  preferences: number;
  decisions: number;
}

export interface SourceRetireResult {
  source_id: string;
  source_diff: SourceDiff;
  warnings: InsertWarning[];
}

export interface QuoteDrift {
  relation_id: string;
  status: "moved" | "ambiguous" | "changed" | "gone";
  evidence: Evidence;
  start_offset: number | null;
  end_offset: number | null;
}

export interface QuoteCheck {
  source_id: string;
  intact: number;
  drifted: QuoteDrift[];
}

export interface Tombstone {
  id: string;
  kind: "entity" | "relation";
  type: string;
  cause: "delete" | "prune" | "dedupe";
  deleted_at: Date;
  from_entity: string | null;
  to_entity: string | null;
}

export interface EntityUpdate {
  /** The entity id. */
  id: string;
  /** The entity type. */
  type: string;
  /** The display name. */
  name: string;
  /** When the edit was written. */
  at: Date;
  /** Each property key the edit changed. */
  changes: Record<string, PropertyChange>;
}

export const TIMELINE_CHANGES = [
  "entity_created",
  "entity_updated",
  "relation_added",
  "relation_revised",
  "relation_retired",
  "relation_certified",
  "relation_uncertified",
  "preference_added",
  "preference_revised",
  "preference_retired",
  "decision_created",
  "decision_updated",
  "entity_merged",
  "entity_unmerged",
  "source_version_added",
  "entity_deleted",
  "relation_deleted",
] as const;
export type TimelineChange = (typeof TIMELINE_CHANGES)[number];

export interface TimelineEvent {
  at: Date;
  change: TimelineChange;
  record: Entity | EntityUpdate | Relation | Preference | DecisionTrace | MergeRecord | SourceVersion | Tombstone;
}

export interface GraphDiff {
  since: Date;
  until: Date;
  relations_added: Relation[];
  relations_retired: Relation[];
  relations_revised: RevisedRelation[];
  entities_created: Entity[];
  entities_updated: EntityUpdate[];
  relations_certified: Relation[];
  relations_uncertified: Relation[];
  preferences_added: Preference[];
  preferences_revised: RevisedPreference[];
  preferences_retired: Preference[];
  decisions_created: DecisionTrace[];
  decisions_updated: DecisionTrace[];
  entities_merged: MergeRecord[];
  entities_unmerged: MergeRecord[];
  source_versions_added: SourceVersion[];
  entities_deleted: Tombstone[];
  relations_deleted: Tombstone[];
  limitations: string[];
  limitation_codes: string[];
  next_cursor: string | null;
}

/**
 * Count no record of any kind as created, updated, or unchanged.
 *
 * @return (Record<string, Record<Outcome, number>>): zero of each outcome for entities, relations, preferences, and decisions.
 */
export function noOutcomes(): Record<string, Record<Outcome, number>> {
  return Object.fromEntries(
    ["entities", "relations", "preferences", "decisions"].map((kind) => [
      kind,
      { created: 0, updated: 0, unchanged: 0 },
    ]),
  );
}

export interface HeldFact {
  /** The kind of fact that was held. */
  kind: "relation" | "preference" | "decision";
  /** Why its quote failed the check. */
  reason: "quote_missing" | "quote_too_short" | "quote_not_found";
  /** The quote the model gave, if any. */
  quote: string | null;
  /** The fact as extracted, with entities by name. */
  fact: JsonObject;
  /** The source the fact was extracted from. */
  source_id: string | null;
  /** The chunk the fact was extracted from. */
  chunk_id: string | null;
}

export interface InsertResult {
  /** The source the facts were read from, if any. */
  source_id: string | null;
  /** The version of the source text this insert stored. */
  source_version: string | null;
  /** When the insert ran. */
  created_at: Date;
  /** The entities written. */
  entities: Entity[];
  /** The relation versions written. */
  relations: Relation[];
  /** The preference versions written. */
  preferences: Preference[];
  /** The decision traces written. */
  decisions: DecisionTrace[];
  /** What went wrong or was changed, with a code each. */
  warnings: InsertWarning[];
  /** The extracted facts not written because their quote failed the check. */
  held: HeldFact[];
  /** The entity merges entity resolution made. */
  merges: MergeRecord[];
  /** The engine that ran, by capability, such as extraction. */
  tiers: Record<string, string>;
  /** With replace_source, the relations kept, added, and retired. */
  source_diff: SourceDiff | null;
  /** Whether the insert created, updated, or left unchanged the source. */
  status: Outcome;
  /** Per record kind, how many records were created, updated, or unchanged. */
  outcomes: Record<string, Record<Outcome, number>>;
  /** The input_tokens and output_tokens of the LLM calls, when the provider reported them. */
  usage: Record<string, number> | null;
}

export type SyncStatus = "unchanged" | "added" | "updated" | "moved" | "removed" | "failed";

export interface SyncedSource {
  source_id: string;
  status: SyncStatus;
  source_version: string | null;
  source_diff: SourceDiff | null;
  result: InsertResult | null;
  moved_from: string | null;
}

export interface SyncResult {
  sources: SyncedSource[];
  warnings: InsertWarning[];
}

export interface WaitingSource {
  /** The id of the source. */
  source_id: string;
  /** The version whose facts are not built. */
  source_version: string;
  /** waiting for its first extraction, or failed when a part of the last one failed. */
  state: "waiting" | "failed";
  /** When `insert.text` saved the text. */
  since: Date;
  /** Why the last extraction failed, when it is known. */
  error: string | null;
}

export interface CodeLimits {
  files: number;
  file_bytes: number;
  total_bytes: number;
  entries: number;
  entities: number;
  relations: number;
}

export const CODE_LIMITS: Readonly<CodeLimits> = Object.freeze({
  files: 5000,
  file_bytes: 1_048_576,
  total_bytes: 52_428_800,
  entries: 200_000,
  entities: 200_000,
  relations: 500_000,
});

export interface CodeSkip {
  path: string;
  reason: string;
  message: string;
}

export interface CodeNotice {
  path: string;
  line: number | null;
  code: string;
  message: string;
}

export interface CodeFile {
  path: string;
  status: SyncStatus;
  language: string | null;
  source_version: string | null;
  entities: number;
  relations: number;
  source_diff: SourceDiff | null;
}

export interface CodeTotals {
  files: Record<string, number>;
  skipped: number;
  skipped_by_reason: Record<string, number>;
  calls: Record<string, number>;
  entities: number;
  relations: number;
  retired: number;
}

export interface CodeIndexResult {
  roots: string[];
  files: CodeFile[];
  skipped: CodeSkip[];
  notices: CodeNotice[];
  ignored: number;
  warnings: InsertWarning[];
  totals: CodeTotals;
}

export interface UnmergeResult {
  merge: MergeRecord;
  entity: Entity;
  survivor: Entity | null;
  relations: Relation[];
  preferences: Preference[];
  decisions: DecisionTrace[];
}

export interface Page<T> extends Iterable<T>, Pick<readonly T[], "length"> {
  /** The records on this page. */
  items: T[];
  /** The cursor of the next page; null on the last page. */
  next_cursor: string | null;
}

export interface DeleteResult {
  warnings: InsertWarning[];
  deleted_entities: number;
  deleted_relation_versions: number;
  deleted_decisions: number;
  deleted_preference_versions: number;
  restored_relations: number;
}

export interface SourceEraseResult extends DeleteResult {
  source_id: string;
  dry_run: boolean;
  erased: string[];
  source_versions: number;
  passages: number;
  evidence: number;
}

export interface EntityLabel {
  /** The entity type. */
  type: string;
  /** The display name. */
  name: string;
}

export interface RelationLabel {
  /** The id of the entity the relation starts at. */
  from_entity: string;
  /** The relation type. */
  type: string;
  /** The id of the entity the relation ends at. */
  to_entity: string;
}

export type PruneCriterion = "min_relevance" | "older_than" | "orphaned" | "retired_before" | "endpoint";

export interface PrunedEntity extends EntityLabel {
  /** The criteria the entity matched. */
  matched: PruneCriterion[];
}

export interface PrunedRelation extends RelationLabel {
  /** The criteria the relation matched; endpoint when it goes with a removed entity. */
  matched: PruneCriterion[];
}

export interface DecayResult {
  dry_run: boolean;
  half_life_days: number;
  now: Date;
  entities: Record<string, number>;
  relations: Record<string, number>;
  entity_details: Record<string, EntityLabel>;
  relation_details: Record<string, RelationLabel>;
  updated_entities: number;
  updated_relations: number;
}

export interface PruneResult {
  dry_run: boolean;
  entity_ids: string[];
  relation_ids: string[];
  /** The certified relations kept, with the entities they connect, unless include_certified was set. */
  certified: string[];
  /** The relations kept because a decision uses them as a step. */
  decision_steps: string[];
  /** The live merge records a removed entity takes with it, whose unmerge is then lost. */
  merge_ids: string[];
  /** Each relation that keeps its newest version with how many older versions retired_before removes. */
  retired_versions: Record<string, number>;
  /** The name, type, and matched criteria of each entity removed. */
  entity_details: Record<string, PrunedEntity>;
  /** The endpoints, type, and matched criteria of each relation removed. */
  relation_details: Record<string, PrunedRelation>;
  /** The delete counts; absent on a dry run. */
  deleted?: DeleteResult;
  note: string | null;
}

export interface DedupeGroup {
  from_entity: string;
  type: string;
  to_entity: string;
  survivor: string;
  duplicates: string[];
  conflicts: Record<string, string[]>;
  versions_lost: Record<string, number>;
}

export interface DedupeResult {
  dry_run: boolean;
  groups: DedupeGroup[];
  /** The groups left alone because one of their relations is certified. */
  certified: DedupeGroup[];
  /** The delete counts; absent on a dry run. */
  deleted?: DeleteResult;
  note: string | null;
}

export interface MigrateAttributesResult {
  dry_run: boolean;
  entities: number;
  conflicts: string[];
  warnings: InsertWarning[];
}

export interface RenameTypeResult {
  dry_run: boolean;
  old: string;
  new: string;
  entities: number;
  relations: number;
  preferences: number;
  decisions: number;
  /** The new ids that are already stored; an apply with any fails before writing. */
  conflicts: string[];
  warnings: InsertWarning[];
}

export interface RetypeResult {
  entity: Entity;
  old_id: string;
  old_type: string;
  relations: number;
  preferences: number;
  decisions: number;
  new_ids: Record<string, string>;
  warnings: InsertWarning[];
}

export interface DuplicateEntityGroup {
  entities: string[];
  reason: "external_id" | "alias" | "similarity";
  confidence: number;
}

export type CypherRow = Record<string, JsonValue | bigint>;

export interface CypherResult {
  columns: string[];
  /** Row values; an integer beyond Number.MAX_SAFE_INTEGER, such as a HydraDB internal id, is a bigint (toJsonable renders it as a string). */
  rows: CypherRow[];
  counters: Record<string, number>;
  warnings: string[];
}

export const PlanNode = z.strictObject({ var: z.string(), type: optString });
export type PlanNode = z.input<typeof PlanNode>;

export const PlanRelation = z.strictObject({
  var: z.string(),
  from_node: z.string(),
  to_node: z.string(),
  type: optString,
});
export type PlanRelation = z.input<typeof PlanRelation>;

export const PlanFilter = z.strictObject({
  field: z.string(),
  op: z.enum(["eq", "ne", "lt", "lte", "gt", "gte", "in", "starts_with"]).default("eq"),
  value: z.custom<string | string[]>((value) => value !== undefined, { error: "field required" }),
});
export type PlanFilter = z.input<typeof PlanFilter>;

export const PlanOrder = z.strictObject({ field: z.string(), descending: z.boolean().default(false) });
export type PlanOrder = z.input<typeof PlanOrder>;

export const QueryPlan = z.strictObject({
  nodes: z.array(PlanNode),
  relations: z.array(PlanRelation).default([]),
  where: z.array(PlanFilter).default([]),
  select: z.array(z.string()),
  order_by: z.array(PlanOrder).default([]),
  limit: z.custom<number>().default(50),
});
export type QueryPlan = DeepReadonly<z.input<typeof QueryPlan>>;
export type ParsedQueryPlan = z.output<typeof QueryPlan>;

export interface QueryResult {
  columns: string[];
  rows: CypherRow[];
  query: string;
  params: Record<string, unknown>;
}

const EntityInputObject = z.strictObject({
  id: optString,
  type: entityText,
  name: entityText,
  aliases: z.array(noControl("entity alias")).default([]),
  external_ids: props("entity property and external id", z.string()),
  properties: props("entity property and external id"),
});
export const EntityInput = z.preprocess(
  (
    value:
      | z.input<typeof EntityInputObject>
      | (Omit<z.input<typeof EntityInputObject>, "id" | "type"> & { id: string; type?: string | undefined }),
  ) => {
    if (isPlainObject(value) && value.type === undefined && typeof value.id === "string") {
      const id = canonicalEntityId(value.id);
      return { ...value, type: id.slice(0, id.indexOf(":")) };
    }
    return value;
  },
  EntityInputObject,
);
export type EntityInput = DeepReadonly<z.input<typeof EntityInput>>;
export type ParsedEntityInput = z.output<typeof EntityInput>;

export const EvidenceInput = z.strictObject({
  source_id: noControl("evidence source_id"),
  chunk_id: nullable(noControl("evidence chunk_id")),
  quote: nullable(z.string()).transform((value) => {
    if (value !== null && isUnstorable(value)) {
      throw new ValidationError("evidence quote cannot contain NUL or unpaired surrogate characters");
    }
    return value;
  }),
  start_offset: nullable(z.number().int()),
  end_offset: nullable(z.number().int()),
  confidence: optUnit.transform((value) => {
    if (value !== null) requireUnit("evidence confidence", value, true);
    return value;
  }),
  alignment: nullable(QuoteAlignment),
});
export type EvidenceInput = DeepReadonly<z.input<typeof EvidenceInput>>;
export type ParsedEvidenceInput = z.output<typeof EvidenceInput>;

export const CertificationInput = z
  .strictObject({
    by: z.string().transform((value) => {
      if (!pyStrip(value)) throw new ValidationError("certification by must be a non-empty string");
      requireNoControl("certification by", value);
      return value;
    }),
    at: optDate,
    until: optDate,
    note: nullable(z.string()).transform((value) => {
      if (value !== null && !pyStrip(value)) {
        throw new ValidationError("certification note must be a non-empty string");
      }
      if (value !== null && hasControl(value, true)) {
        throw new ValidationError("certification note cannot contain control or surrogate characters");
      }
      return value;
    }),
  })
  .transform((value) => {
    if (value.at === null) throw new ValidationError("certification at must be a datetime or ISO 8601 text");
    if (value.at.getTime() > Date.now()) throw new ValidationError("certification at must not be in the future");
    if (value.until !== null && value.until.getTime() > Date.now())
      throw new ValidationError("certification until must not be in the future");
    if (value.until !== null && epochMicros(value.until) < epochMicros(value.at))
      throw new ValidationError("certification until must not be before at");
    return value as typeof value & { at: Date };
  });
export type CertificationInput = DeepReadonly<z.input<typeof CertificationInput>>;
export type ParsedCertificationInput = z.output<typeof CertificationInput>;

const EntityRefInput = z.strictObject({ type: z.string(), name: z.string() });
export type EntityRef = string | DeepReadonly<z.input<typeof EntityRefInput>>;
const entityRef = z.preprocess((value: EntityRef) => {
  if (!isPlainObject(value)) return value;
  const ref = parseOrThrow(EntityRefInput, value, "entity reference");
  return entityId(ref.type, ref.name);
}, z.string());

export const RelationInput = z.strictObject({
  id: optString,
  from_entity: entityRef,
  type: z.string().transform(normalizeRelType),
  to_entity: entityRef,
  properties: props("relation property"),
  event_time: optDate,
  evidence: z.array(EvidenceInput).default([]),
  certifications: z
    .array(CertificationInput)
    .optional()
    .transform((value) => (value?.length ? value : undefined)),
});
export type RelationInput = DeepReadonly<z.input<typeof RelationInput>>;
export type ParsedRelationInput = z.output<typeof RelationInput>;

export const PreferenceInput = z.strictObject({
  id: optString,
  subject_entity: entityRef,
  stance: Stance.default(DEFAULT_STANCE),
  key: noControl("preference key"),
  value_entity: entityRef,
  about_entity: nullable(entityRef),
  strength: optUnit,
  properties: props("preference property"),
  event_time: optDate,
});
export type PreferenceInput = DeepReadonly<z.input<typeof PreferenceInput>>;
export type ParsedPreferenceInput = z.output<typeof PreferenceInput>;

export const DecisionTraceInput = z.strictObject({
  id: optString,
  title: z.string(),
  steps: z.array(z.string()).default([]),
  actor_entity: nullable(entityRef),
  summary: optString,
  rationale: optString,
  outcome_entity: nullable(entityRef),
  alternative_entities: z.array(entityRef).default([]),
  status: nullable(Status),
  event_time: optDate,
});
export type DecisionTraceInput = DeepReadonly<z.input<typeof DecisionTraceInput>>;
export type ParsedDecisionTraceInput = z.output<typeof DecisionTraceInput>;

export const Extraction = z.strictObject({
  entities: z.array(EntityInput).default([]),
  relations: z.array(RelationInput).default([]),
  preferences: z.array(PreferenceInput).default([]),
  decisions: z.array(DecisionTraceInput).default([]),
  extraction_fingerprint: nullable(z.string()),
  exported_at: optDate,
});
export type Extraction = DeepReadonly<z.input<typeof Extraction>>;
export type ParsedExtraction = z.output<typeof Extraction>;
export type ExportFacts = Omit<Extraction, "extraction_fingerprint">;
export type FactsInput = Omit<Extraction, "relations"> & {
  readonly relations?: ReadonlyArray<
    Omit<RelationInput, "evidence"> & {
      readonly evidence?: ReadonlyArray<Omit<EvidenceInput, "source_id"> & { readonly source_id?: string }>;
    }
  >;
};

const DIRECT_PROVIDERS = [
  "anthropic",
  "openai",
  "gemini",
  "google",
  "mistral",
  "xai",
  "deepseek",
  "cohere",
  "perplexity",
];
export const KNOWN_PROVIDERS = [
  ...DIRECT_PROVIDERS,
  "azure",
  "bedrock",
  "cerebras",
  "fireworks",
  "fireworks_ai",
  "gateway",
  "groq",
  "ollama",
  "openrouter",
  "together_ai",
  "togetherai",
  "vertex",
  "vertex_ai",
];
const SAME_PROVIDER: Record<string, string> = { google: "gemini" };

/**
 * Find a known provider prefix on a first-party provider's model that names another provider, such as gemini/x. Routers (openrouter, groq, together, and the like) and any provider with a base_url take vendor-prefixed models, so only a first-party provider without a base_url is checked, and only against a known provider prefix.
 *
 * @param provider (string): the configured provider.
 * @param model (string): the configured model.
 * @param baseUrl (string | null | undefined): the configured base URL.
 * @return (string | null): the conflicting prefix as written in the model, or null when there is no conflict.
 */
export function conflictingPrefix(provider: string, model: string, baseUrl: string | null | undefined): string | null {
  const i = model.indexOf("/");
  const prefix = model.slice(0, i);
  const own = provider.toLowerCase();
  const other = prefix.toLowerCase();
  if (i < 0 || baseUrl || !DIRECT_PROVIDERS.includes(own) || !KNOWN_PROVIDERS.includes(other)) return null;
  return (SAME_PROVIDER[own] ?? own) !== (SAME_PROVIDER[other] ?? other) ? prefix : null;
}

/**
 * Reject a model prefixed with another provider than a first-party provider's own, such as anthropic with gemini/x.
 *
 * @param provider (string): the configured provider.
 * @param model (string): the configured model.
 * @param baseUrl (string | null | undefined): the configured base URL.
 */
function requireMatchingPrefix(provider: string, model: string, baseUrl: string | null | undefined): void {
  const prefix = conflictingPrefix(provider, model, baseUrl);
  if (prefix !== null) {
    throw new ValidationError(`provider ${pyRepr(provider)} conflicts with model prefix ${pyRepr(prefix)}`, {
      code: "invalid_setting",
      field: "provider",
    });
  }
}

/**
 * Reject an unsupported provider unless a custom endpoint is configured, suggesting the closest one.
 *
 * @param config (object): the provider and optional endpoint.
 */
function requireProvider(config: { provider: string; base_url?: string | null }): void {
  const provider = config.provider.toLowerCase();
  if (KNOWN_PROVIDERS.includes(provider) || config.base_url != null) return;
  const hint = didYouMean(suggestKey(provider, [...KNOWN_PROVIDERS].sort(comparePy), cpLen(provider) < 5 ? 1 : 2));
  throw new ValidationError(
    `unknown LLM provider ${pyRepr(config.provider)}: use a supported provider, such as anthropic, gemini, ollama, or openai${hint}`,
    { code: "invalid_setting", field: "provider" },
  );
}

const MASK = "**********";
const inspectCustom = Symbol.for("nodejs.util.inspect.custom");

export class SecretStr {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  /** Read the secret in clear. @return (string): the secret. */
  getSecretValue(): string {
    return this.#value;
  }

  toString(): string {
    return MASK;
  }

  toJSON(): string {
    return MASK;
  }

  [inspectCustom](): string {
    return `SecretStr('${MASK}')`;
  }
}

const unwrapSecret = (v: string | SecretStr) => (v instanceof SecretStr ? v.getSecretValue() : v);
const optSecret = nullable(
  z
    .preprocess(unwrapSecret, z.string())
    .refine((v) => v !== MASK, "the masked placeholder is not a key; pass the real key")
    .transform((v) => new SecretStr(v)),
);
const secretHeaders = z
  .record(z.string(), z.preprocess(unwrapSecret, z.string()))
  .refine(
    (headers) => !Object.values(headers).includes(MASK),
    "the masked placeholder is not a header value; pass the real value",
  )
  .transform((headers) => Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, new SecretStr(v)])));

export const LLMConfig = z
  .strictObject({
    provider: z.string(),
    model: z.string(),
    api_key: optSecret,
    base_url: optString,
    temperature: z.number().default(LLM_DEFAULTS.temperature),
    max_retries: z.number().int().min(0).default(LLM_DEFAULTS.max_retries),
    timeout: z.number().positive().nullable().default(LLM_DEFAULTS.timeout),
    concurrency: z.number().int().min(1).default(LLM_DEFAULTS.concurrency),
    max_tokens: z.number().int().min(1).nullable().default(null),
    requests_per_minute: z.number().int().min(1).nullable().default(null),
    extra_headers: secretHeaders.nullable().default(null),
    extra_body: z.record(z.string(), z.unknown()).nullable().default(null),
  })
  .superRefine((config) => {
    requireMatchingPrefix(config.provider, config.model, config.base_url);
    requireProvider(config);
  });
export type LLMConfig = z.input<typeof LLMConfig>;
export type ParsedLLMConfig = z.output<typeof LLMConfig>;

export const PromptTemplate = z.strictObject({
  system: z.string(),
  user: z.string(),
  version: z.string(),
});
export type PromptTemplate = z.output<typeof PromptTemplate>;

export const ExtractionInstructions = z.strictObject({
  entities: optString,
  relations: optString,
  preferences: optString,
  decisions: optString,
});
export type ExtractionInstructions = z.input<typeof ExtractionInstructions>;

export const ExtractionPrompts = z.strictObject({
  entities: nullable(PromptTemplate),
  relations: nullable(PromptTemplate),
  preferences: nullable(PromptTemplate),
  decisions: nullable(PromptTemplate),
});
export type ExtractionPrompts = z.input<typeof ExtractionPrompts>;

export interface ParsedDocument {
  text: string;
  media_type: string;
  metadata: JsonObject;
}

export interface ScoreParts {
  words: number | null;
  substring: number | null;
  phrase: number | null;
  link: number | null;
  embedding: number | null;
  rerank: number | null;
}

export interface RetrievalSeed {
  id: string;
  score: number;
  matched: string[];
  entity: Entity | null;
  parts?: ScoreParts;
}

export interface Subgraph {
  entities: Entity[];
  relations: Relation[];
  preferences: Preference[];
  decisions: DecisionTrace[];
}

export interface ContextEvidence {
  n: number;
  kind: "passage" | "relation" | "preference" | "decision" | "entity";
  id: string;
  text: string;
  labels?: ContextLabel[];
  source_id: string | null;
  source_version: string | null;
  source_ids: string[];
  metadata?: JsonObject | null;
  /** Where a passage starts, in characters into the source text as stored, after any masking. */
  start_offset?: number | null;
  /** Where a passage ends, in characters into the source text as stored, after any masking. */
  end_offset?: number | null;
}

export type CitationEvidence =
  | RetrievalResult
  | { readonly evidence?: readonly CitationRecord[] | null }
  | readonly CitationRecord[]
  | null;

type CitationRecord = Pick<ContextEvidence, "n" | "text"> & Partial<Pick<ContextEvidence, "kind" | "id">>;

export type ContextLabel = "certified" | "conflict" | "unsourced" | "via_hub" | "reversed" | "superseded";

export interface ContextRecord {
  kind: ContextEvidence["kind"];
  id: string;
  text: string;
  labels: ContextLabel[];
  n: number | null;
  source_id: string | null;
  source_version: string | null;
  source_ids: string[];
  metadata?: JsonObject | null;
  /** Where a passage starts, in characters into the source text as stored, after any masking. */
  start_offset?: number | null;
  /** Where a passage ends, in characters into the source text as stored, after any masking. */
  end_offset?: number | null;
  score?: number | null;
}

export interface ContextData {
  subgraph: Subgraph;
  records: ContextRecord[];
}

export interface RelationConflict {
  endpoint: string;
  side: "from" | "to";
  type: string;
  relations: string[];
}

export type RetrievalReason = "empty_graph" | "no_terms" | "stored_later" | "no_seeds_matched" | "no_visible_context";
export type SearchReason = "empty_graph" | "no_terms" | "no_matches";

export interface RetrievalResult {
  reason: RetrievalReason | null;
  query: string;
  strategy: string;
  seeds: RetrievalSeed[];
  subgraph: Subgraph;
  context: string;
  tiers: Record<string, string>;
  hubs: string[];
  evidence?: ContextEvidence[];
  context_records: ContextRecord[];
  conflicts: RelationConflict[];
  truncated?: boolean;
  similar?: string[];
  /** Tokens in context, by the same count as budget_tokens. */
  context_tokens: number;
  /** Context records the budget left out. */
  omitted_records: number;
  /** True when max_nodes stopped the walk with more entities to reach. */
  max_nodes_reached?: boolean;
}

export interface UnsupportedSentence {
  sentence: string;
  cited: number[];
  missing: string[];
  closest: number | null;
}

export interface CitationReport {
  ok: boolean;
  unknown: number[];
  uncited: string[];
  unsupported: UnsupportedSentence[];
}

export interface SearchPassage {
  source_id: string;
  source_version: string;
  section: string;
  text: string;
}

export interface SearchLink {
  id: string;
  name: string;
}

export interface SearchHit {
  kind: "entity" | "passage";
  id: string;
  score: number;
  matched: string[];
  entity: Entity | null;
  passage: SearchPassage | null;
  parts?: ScoreParts;
  via?: SearchLink;
}

export interface SearchResult {
  reason: SearchReason | null;
  query: string;
  hits: SearchHit[];
  tiers: Record<string, string>;
}

export interface EntityMatch {
  /** The matched entity. */
  entity: Entity;
  /** How well it matched, from 0 to 1. */
  score: number;
  /** What the lookup matched. */
  matched: "name" | "alias" | "similarity" | "external_id";
}

export interface Neighbor {
  entity: Entity;
  distance: number;
}

export interface NeighborsResult {
  start: Entity;
  neighbors: Neighbor[];
  relations: Relation[];
  truncated: boolean;
}

export interface ImpactedEntity {
  entity: Entity;
  distance: number;
  via: Relation;
}

export interface ImpactResult {
  start: Entity;
  reached: ImpactedEntity[];
  notices: CodeNotice[];
  truncated: boolean;
}

export interface ChangeImpactResult {
  changed: Entity[];
  reached: ImpactedEntity[];
  deleted: string[];
  notices: CodeNotice[];
  truncated: boolean;
}

export interface UnusedFunction {
  entity: Entity;
  unresolved_calls: number;
}

export interface UnusedResult {
  unused: UnusedFunction[];
  truncated: boolean;
}

export interface ReachedEndpoint {
  endpoint: Entity;
  handler: Entity;
  distance: number;
}

export interface EndpointsResult {
  start: Entity;
  endpoints: ReachedEndpoint[];
  truncated: boolean;
}

export interface PathStep {
  relation: Relation;
  direction: "out" | "in";
  entity: Entity;
}

export interface PathResult {
  start: Entity;
  end: Entity;
  found: boolean;
  steps: PathStep[];
  truncated?: boolean;
}

export interface TermCoverage {
  term: string;
  status: "entity" | "type" | "definition" | "relation" | "property" | "passage" | "value" | "schema_only" | "missing";
  matches: string[];
  certified: boolean;
  matched: "name" | "alias" | null;
}

export interface MatchedValue {
  term: string;
  entity_id: string;
  property: string;
  value: string;
}

export interface MissingInformation {
  reason:
    | "no_terms"
    | "not_stored"
    | "stored_later"
    | "schema_only"
    | "not_connected"
    | "hub_only"
    | "no_shared_passage"
    | "empty_graph";
  terms: string[];
  suggestion: string | null;
}

export interface AmbiguousEntity {
  id: string;
  name: string;
  type: string;
}

export interface TermAmbiguity {
  term: string;
  count: number;
  entities: AmbiguousEntity[];
}

export interface AnswerabilityReport {
  question: string;
  verdict: "answerable" | "partial" | "not_answerable" | "uncertain";
  terms: TermCoverage[];
  missing: string[];
  connected: boolean;
  hops: number | null;
  hub_only: string[][];
  matched_values: MatchedValue[];
  missing_information: MissingInformation[];
  ambiguities: TermAmbiguity[];
  /** Set when the check cannot rule out what embedding seeds would find. */
  note: string | null;
  truncated?: boolean;
}

export interface LintIssue {
  code:
    | "orphan_entity"
    | "unsupported_fact"
    | "stale_decision_step"
    | "type_off_schema"
    | "missing_required_property"
    | "property_type_mismatch"
    | "property_rule_violation"
    | "undeclared_property"
    | "endpoint_type_violation"
    | "cardinality_violation"
    | "unresolved_placeholder"
    | "missing_trgm_index"
    | "similar_namespace";
  severity: "error" | "warning" | "info";
  count: number;
  sample: string[];
}

export interface Readiness {
  ready: boolean;
  store: string;
  namespace: string;
  reachable: boolean;
  error: string | null;
  error_code: string | null;
  has_schema: boolean;
  tiers: Record<string, string>;
  counts: ReadinessCounts | null;
  lint: LintIssue[];
}

export interface ReadinessCounts {
  entities: number;
  relations: number;
  preferences: number;
  decisions: number;
  sources: number;
  entity_types: Record<string, number>;
  relation_types: Record<string, number>;
}

export interface NamespaceInfo {
  namespace: string;
  entities: number;
  relations: number;
  relation_history: number;
  preferences: number;
  preference_history: number;
  decisions: number;
  sources: number;
  passages: number;
}

export interface DropNamespaceResult {
  namespace: string;
  dry_run: boolean;
  nodes: number;
  entities: number;
  relations: number;
  relation_history: number;
  preferences: number;
  preference_history: number;
  decisions: number;
  sources: number;
  source_versions: number;
  passages: number;
  tombstones: number;
  has_schema: boolean;
}

/**
 * Strip optional, nullable, default, and transform wrappers off a zod schema.
 *
 * @param schema (z.core.$ZodType): the schema.
 * @return (z.core.$ZodType): the innermost schema.
 */
function unwrapSchema(schema: z.core.$ZodType): z.core.$ZodType {
  let current = schema;
  for (;;) {
    const def = current._zod.def as {
      type: string;
      innerType?: z.core.$ZodType;
      in?: z.core.$ZodType;
      out?: z.core.$ZodType;
    };
    if (def.innerType) current = def.innerType;
    else if (def.type === "pipe" && def.in)
      current = def.in._zod.def.type === "transform" && def.out ? def.out : def.in;
    else return current;
  }
}

/**
 * The declared keys of an object schema, or null when the schema is not an object.
 *
 * @param schema (z.core.$ZodType): the unwrapped schema.
 * @return (Record<string, z.core.$ZodType> | null): the object's shape.
 */
function shapeOf(schema: z.core.$ZodType): Record<string, z.core.$ZodType> | null {
  const def = schema._zod.def as { type: string; shape?: Record<string, z.core.$ZodType> };
  return def.type === "object" && def.shape ? def.shape : null;
}

/**
 * Walk raw input against an object schema and collect every unknown key, depth first in declared order.
 *
 * @param schema (z.core.$ZodType): the schema the value should match.
 * @param value (unknown): the raw input.
 * @param path (string): the location of the value inside the input, such as "entities[0]".
 * @return ([string, string, string[]][]): the [path, key, accepted keys] of each unknown key.
 */
function unknownKeys(schema: z.core.$ZodType, value: unknown, path = ""): [string, string, string[]][] {
  const shape = shapeOf(unwrapSchema(schema));
  if (shape === null || !isPlainObject(value)) return [];
  const keys = Object.keys(shape);
  const found = Object.keys(value)
    .filter((k) => !keys.includes(k))
    .sort(comparePy)
    .map((k): [string, string, string[]] => [path, k, keys]);
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) continue;
    const field = unwrapSchema(shape[key]!);
    const at = path ? `${path}.${key}` : key;
    const def = field._zod.def as { type: string; element?: z.core.$ZodType };
    if (def.type === "array" && def.element) {
      const items = value[key];
      if (!Array.isArray(items)) continue;
      for (const [i, item] of items.entries())
        for (const unknown of unknownKeys(def.element, item, `${at}[${i}]`)) found.push(unknown);
    } else {
      for (const unknown of unknownKeys(field, value[key], at)) found.push(unknown);
    }
  }
  return found;
}

/**
 * Report the unknown keys of raw input in one error at the first of them, listing up to eight more by path.
 *
 * @param schema (z.core.$ZodType): the schema the value should match.
 * @param value (unknown): the raw input.
 * @param label (string): what the input is, for the message.
 * @return (ValidationError | null): the error, or null when every key is known.
 */
function unknownKey(schema: z.core.$ZodType, value: unknown, label: string): ValidationError | null {
  const found = unknownKeys(schema, value);
  if (!found.length) return null;
  const [path, key, valid] = found[0]!;
  const where = path ? `${label}.${path}` : label;
  let message = `unknown key ${pyRepr(key)} in ${where}${keyHint(key, valid)}`;
  const more = found.slice(1).map(([at, name]) => (at ? `${at}.${name}` : name));
  if (more.length) {
    const rest = more.length - LISTED_KEYS;
    message += `; also unknown: ${more.slice(0, LISTED_KEYS).join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`;
  }
  return new ValidationError(message, { code: "unknown_key", field: path ? `${path}.${key}` : key });
}

/**
 * Locate a facts error without printing the full entity.
 *
 * @param error (unknown): the original failure.
 * @param index (number): zero-based position in the batch.
 * @param entity (object): supplied entity identity.
 * @return (ValidationError): the failure with a bounded identity preview.
 */
export function entityError(
  error: unknown,
  index: number,
  entity: { type?: unknown; name?: unknown },
): ValidationError {
  if (!(error instanceof ValidationError)) throw error;
  const redactor = new Redactor();
  const [type, name] = [entity.type, entity.name].map((value) => {
    const text = typeof value === "string" ? redactor.mask(value)[0] : "?";
    const chars = Array.from(text);
    return pyRepr(chars.length > 40 ? `${chars.slice(0, 40).join("")}...` : text);
  });
  return new ValidationError(`${error.message} (type=${type}, name=${name})`, {
    code: error.code,
    field: `entities[${index}]`,
  });
}

/**
 * Parse a value with a zod schema, raising SelfGraph's ValidationError on failure.
 *
 * @param schema (z.ZodType<T>): the schema.
 * @param value (unknown): the value.
 * @param what (string): a label for the error message.
 * @return (T): the parsed value.
 */
export function parseOrThrow<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const unknown = unknownKey(schema, value, what);
  if (unknown !== null) throw unknown;
  let result: z.ZodSafeParseResult<T>;
  try {
    result = schema.safeParse(value);
  } catch (error) {
    if (
      Object.is(schema, Extraction) &&
      what === "facts" &&
      error instanceof ValidationError &&
      error.field == null &&
      error.message !== PROTO_KEY_ERROR &&
      isPlainObject(value) &&
      Array.isArray(value.entities)
    ) {
      for (const [i, raw] of value.entities.entries()) {
        if (!isPlainObject(raw)) continue;
        try {
          EntityInput.safeParse(raw);
        } catch (item) {
          if (item instanceof ValidationError && item.message === error.message) throw entityError(error, i, raw);
          break;
        }
      }
    }
    throw error;
  }
  if (result.success) return result.data;
  throw validationError(`invalid ${what}`, result.error, value);
}

const JSON_TYPES: Record<string, string> = { int: "integer", record: "object", map: "object", tuple: "array" };

/**
 * Render an error location as entities[0].name: keys joined by dots, list indexes in brackets.
 *
 * @param path (readonly PropertyKey[]): the location parts, keys as strings and indexes as numbers.
 * @return (string): the path, or "" at the root.
 */
function errorPath(path: readonly PropertyKey[]): string {
  let out = "";
  for (const part of path) {
    if (typeof part === "number") out += `[${part}]`;
    else out += out ? `.${String(part)}` : String(part);
  }
  return out;
}

/**
 * Join literal choices the way pydantic does: 'a', 'b' or 'c'.
 *
 * @param values (readonly unknown[]): the accepted values.
 * @return (string): the choices.
 */
function choices(values: readonly unknown[]): string {
  const shown = values.map((value) => pyRepr(value));
  return shown.length < 2 ? (shown[0] ?? "") : `${shown.slice(0, -1).join(", ")} or ${shown.at(-1)}`;
}

/**
 * Describe one zod issue in the wording the Python package uses for the same pydantic error.
 *
 * @param issue (z.core.$ZodIssue): the issue.
 * @param value (unknown): the input that was parsed, to tell a missing field from a mistyped one.
 * @return (string): the message, such as "field required" or "expected string".
 */
function issueMessage(issue: z.core.$ZodIssue, value: unknown): string {
  let at: unknown = value;
  for (const part of issue.path)
    at = isPlainObject(at) || Array.isArray(at) ? (at as Record<PropertyKey, unknown>)[part as string] : undefined;
  if (at === undefined && issue.path.length && issue.code !== "custom") return "field required";
  if (!issue.path.length && issue.code === "invalid_type" && issue.expected === "object" && typeof at === "string") {
    return "expected object, got a string; parse the JSON first";
  }
  if (issue.code === "invalid_type") return `expected ${JSON_TYPES[issue.expected] ?? issue.expected}`;
  if (issue.code === "invalid_value") return `expected ${choices(issue.values)}`;
  if (
    (issue.code === "too_small" || issue.code === "too_big") &&
    (issue.origin === "number" || issue.origin === "int")
  ) {
    const bound = issue.code === "too_small" ? issue.minimum : issue.maximum;
    const op = issue.code === "too_small" ? ">" : "<";
    return `must be ${op}${issue.inclusive ? "=" : ""} ${String(bound)}`;
  }
  return issue.message.charAt(0).toLowerCase() + issue.message.slice(1);
}

/**
 * Format one zod issue as a "path: message" line, or the message alone at the root.
 *
 * @param issue (z.core.$ZodIssue): the issue.
 * @param value (unknown): the input that was parsed.
 * @return (string): the line.
 */
export function issueLine(issue: z.core.$ZodIssue, value: unknown): string {
  const path = errorPath(issue.path);
  const message = issueMessage(issue, value);
  return path ? `${path}: ${message}` : message;
}

/**
 * The path of every Date inside a value, which a JSON value cannot hold.
 *
 * @param value (unknown): the value.
 * @param path (PropertyKey[]): the value's own path.
 * @return (PropertyKey[][]): the paths, in input order.
 */
function datePaths(value: unknown, path: PropertyKey[]): PropertyKey[][] {
  if (value instanceof Date) return [path];
  const entries = Array.isArray(value) ? [...value.entries()] : isPlainObject(value) ? Object.entries(value) : [];
  return entries.flatMap(([key, item]) => datePaths(item, [...path, key]));
}

/**
 * Turn a zod error into SelfGraph's ValidationError, one "path: message" line per issue, at the first issue's field. One issue stays inline after the heading; several go on indented lines.
 *
 * @param head (string): what failed, such as "invalid facts".
 * @param error (z.ZodError): the error.
 * @param value (unknown): the input that was parsed.
 * @return (ValidationError): the error.
 */
export function validationError(head: string, error: z.ZodError, value: unknown): ValidationError {
  const lines = error.issues.map((issue) => issueLine(issue, value));
  const message =
    lines.length === 1 ? `${head}: ${lines[0]}` : `${head}:${lines.map((line) => `\n  ${line}`).join("")}`;
  const field = errorPath(error.issues[0]!.path);
  return new ValidationError(message, { cause: error, ...(field ? { field } : {}) });
}

/**
 * Coerce an optional input argument: null and undefined stay null, anything else is parsed.
 *
 * @param schema (z.ZodType<T>): the schema.
 * @param value (unknown): the argument.
 * @param what (string): a label for the error message.
 * @return (T | null): the parsed value, or null.
 */
export function asInput<T>(schema: z.ZodType<T>, value: unknown, what: string): T | null {
  return value === null || value === undefined ? null : parseOrThrow(schema, value, what);
}

/** Check result cell nesting. @param rows (unknown[]): rows. @return (void): nothing. */
export function checkResultDepth(rows: Record<string, unknown>[]): void {
  const pending: [object, number][] = [];
  for (const row of rows) {
    for (const value of Object.values(row)) {
      if (value !== null && typeof value === "object") pending.push([value, 0]);
    }
  }
  while (pending.length) {
    const [value, depth] = pending.pop()!;
    if (depth >= 254) {
      throw new ValidationError("run_cypher result exceeds the maximum nesting depth of 254", { field: "rows" });
    }
    for (const item of Object.values(value)) {
      if (item !== null && typeof item === "object") pending.push([item, depth + 1]);
    }
  }
}
