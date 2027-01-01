import { statSync } from "node:fs";

import type { GraphAccess } from "./access.js";
import { CHUNKINGS, type Chunking, chunkSizes, requireChunking } from "./chunking.js";
import { heldSources, retiredNotes } from "./code/index.js";
import { judgeContradictions } from "./contradiction.js";
import { ExtractionError, errorMessage, SelfGraphError, ValidationError } from "./errors.js";
import { NERExtractor, NoExtractor } from "./extraction/basic.js";
import { FALLBACK_TYPE, LLMExtractor } from "./extraction/extractor.js";
import * as ids from "./ids.js";
import { loadsStored } from "./internal/json.js";
import { log } from "./internal/log.js";
import { comparePy, deepEqual, isPlainObject, pyJsonDumps, pyRepr, pyStr, pyStrip, utf8 } from "./internal/py.js";
import { countMethods } from "./internal/telemetry.js";
import { epochMicros, fromIso, now } from "./internal/time.js";
import { insertAttributes, syncAttributes, traced } from "./internal/tracing.js";
import { L_ENTITY, L_EVIDENCE, L_SOURCE_VERSION, L_TRACE } from "./labels.js";
import { summarizeError } from "./llm/index.js";
import { type ExtractionTasks, taskCap } from "./llm/tasks.js";
import {
  asInput,
  type DateTimeInput,
  DEFAULT_STATUS,
  type DecisionTrace,
  type Entity,
  type Evidence,
  Extraction,
  ExtractionInstructions,
  ExtractionPrompts,
  type FactsInput,
  type HeldFact,
  type InsertResult,
  type InsertWarning,
  insertWarning,
  type JsonObject,
  noOutcomes,
  type ParsedDecisionTraceInput,
  type ParsedDocument,
  type ParsedExtraction,
  parseOrThrow,
  type Relation,
  type SourceDiff,
  type Status,
  type SyncedSource,
  type SyncResult,
  type SyncStatus,
  type WaitingSource,
} from "./models.js";
import * as ops from "./ops.js";
import type { Extractor, GraphPrimitives, LLMClient, Props } from "./protocols.js";
import {
  appliedFields,
  checkQuotes,
  findMoves,
  insertVersion,
  linkVersion,
  moveSource,
  recordSource,
  versionFields,
} from "./provenance.js";
import { type Redact, type Redactor, redactedWarning, redactor } from "./redact.js";
import {
  candidateMarks,
  changedFacts,
  type EntityResolver,
  foldBridges,
  mergeBridges,
  mergeWarnings,
  noteDecisionEvidence,
  planResolution,
  type Resolution,
  type ResolverMode,
  resolverFor,
  reviseRestated,
  saveMerges,
  statementsOf,
  trimResolution,
} from "./resolution.js";
import {
  asSchema,
  type ContradictionMode,
  canonicalizeStoredTypes,
  dropOffSchema,
  enforceSchema,
  type ParsedSchema,
  requireSchemaForMode,
  requireSchemaMode,
  type Schema,
  type SchemaMode,
} from "./schema.js";
import { clamp, type ExtractionTier, requireTier } from "./tiers.js";
import {
  checkOptions,
  isUnstorable,
  keysOf,
  parseTime,
  requireBool,
  requireJsonMapping,
  requireOptionalText,
  requireStr,
  typeName,
} from "./validate.js";

export interface InsertTextOptions {
  /** Stable id of the source text belongs to. */
  source_id?: string | null | undefined;
  /** Default event time for the extracted facts. */
  event_time?: DateTimeInput | null | undefined;
  /** Extra properties to store on the source. */
  metadata?: JsonObject | null | undefined;
  /** Domain guidance for this extraction. Defaults to the graph guidance. */
  instructions?: ExtractionInstructions | null | undefined;
  /** Template overrides for this extraction. Defaults to the graph templates. */
  prompts?: ExtractionPrompts | null | undefined;
  /** Schema for this insert. Defaults to the graph schema. */
  schema?: Schema | ParsedSchema | null | undefined;
  /** How to handle facts outside the schema. Defaults to the graph mode. */
  schema_mode?: SchemaMode | null | undefined;
  /** Entity matching policy for this insert. Defaults to the graph policy. */
  resolver?: EntityResolver | ResolverMode | null | undefined;
  /** Conflict handling policy for this insert. Defaults to the graph policy. */
  contradiction?: ContradictionMode | null | undefined;
  /** "off", "regex", "spacy", or "llm" for this insert. Defaults to the graph tier. */
  extraction?: ExtractionTier | null | undefined;
  /** Retire facts that were stated only by earlier versions of this source. */
  replace_source?: boolean | undefined;
  /** Split by token count or by heading. */
  chunking?: Chunking | undefined;
  /** The maximum tokens per chunk, null for 512. A size other than the default makes the text a version of its own, next to the one chunked another way; with replace_source it retires that one. */
  chunk_size?: number | null | undefined;
  /** The tokens consecutive chunks share, null for min(64, chunk_size / 4) rounded down. */
  chunk_overlap?: number | null | undefined;
  /** Entities, relations, preferences, and decisions to store with the text instead of extracting them; evidence without a source_id cites source_id. Facts whose extraction_fingerprint matches this call's extraction settings are stored as an extraction of the text, so a later insert.text or sync of the same text finds it unchanged. "later" saves the text, which search and retrieve then find, and leaves its facts to a later insert of the same text. */
  facts?: FactsInput | "later" | null | undefined;
  /** Mask private blocks and secrets in the text and evidence quotes: true for the shared patterns, false for none, or extra regular expressions. Defaults to the graph's setting. */
  redact?: Redact | null | undefined;
  /** Extract the text again even when source_id already holds it with the same event_time, metadata, and extraction settings. */
  force?: boolean | undefined;
  /** False on the last call of a version whose facts are written over several calls with the same text, so replace_source retires only what older versions stated and keeps what the earlier calls wrote; needs replace_source and facts. */
  restate?: boolean | undefined;
}

export interface InsertExtractOptions {
  /** The source the text will be stored under; defaults to text:<digest of the text>, as in insert.text. */
  source_id?: string | null | undefined;
  /** Domain guidance for this extraction. Defaults to the graph guidance. */
  instructions?: ExtractionInstructions | null | undefined;
  /** Template overrides for this extraction. Defaults to the graph templates. */
  prompts?: ExtractionPrompts | null | undefined;
  /** Schema for this extraction. Defaults to the graph schema. */
  schema?: Schema | ParsedSchema | null | undefined;
  /** Split by token count or by heading, as insert.text will store it. */
  chunking?: Chunking | undefined;
  /** The maximum tokens per chunk, as insert.text takes it. */
  chunk_size?: number | null | undefined;
  /** The tokens consecutive chunks share, as insert.text takes it. */
  chunk_overlap?: number | null | undefined;
  /** Mask private blocks and secrets in the text before extraction, as insert.text takes it. */
  redact?: Redact | null | undefined;
}

const EXTRACT_KEYS = keysOf<InsertExtractOptions>({
  source_id: true,
  instructions: true,
  prompts: true,
  schema: true,
  chunking: true,
  chunk_size: true,
  chunk_overlap: true,
  redact: true,
});

export interface InsertFactsOptions {
  source_id?: string | null | undefined;
  event_time?: DateTimeInput | null | undefined;
  schema?: Schema | ParsedSchema | null | undefined;
  schema_mode?: SchemaMode | null | undefined;
  resolver?: EntityResolver | ResolverMode | null | undefined;
  contradiction?: ContradictionMode | null | undefined;
  placeholders?: boolean | undefined;
  /** How relation evidence quotes are masked before they are stored, as insert.text takes it. */
  redact?: Redact | null | undefined;
  /** Treat the facts as a replacement of what source_id stated before; needs source_id. */
  replace_source?: boolean | undefined;
  /** Called as progress(done, total) after the entities, relations, preferences, and decisions are each written, counting the facts written; on a transactional store a later failure rolls them back. */
  progress?: ((done: number, total: number) => unknown) | null | undefined;
}

const FACTS_KEYS = keysOf<InsertFactsOptions>({
  source_id: true,
  event_time: true,
  schema: true,
  schema_mode: true,
  resolver: true,
  contradiction: true,
  placeholders: true,
  redact: true,
  replace_source: true,
  progress: true,
});
const TEXT_KEYS = keysOf<InsertTextOptions>({
  source_id: true,
  event_time: true,
  metadata: true,
  instructions: true,
  prompts: true,
  schema: true,
  schema_mode: true,
  resolver: true,
  contradiction: true,
  extraction: true,
  replace_source: true,
  chunking: true,
  chunk_size: true,
  chunk_overlap: true,
  facts: true,
  redact: true,
  force: true,
  restate: true,
});

export interface SyncOptions {
  remove_missing?: boolean | undefined;
  folder?: string | null | undefined;
  /** The directory the sources were read from, stored on each source to tell two folders apart. */
  path?: string | null | undefined;
  instructions?: ExtractionInstructions | null | undefined;
  prompts?: ExtractionPrompts | null | undefined;
  schema?: Schema | ParsedSchema | null | undefined;
  schema_mode?: SchemaMode | null | undefined;
  resolver?: EntityResolver | ResolverMode | null | undefined;
  contradiction?: ContradictionMode | null | undefined;
  extraction?: ExtractionTier | null | undefined;
  chunking?: Chunking | undefined;
  /** The maximum tokens per chunk of a changed source, as insert.text takes it. */
  chunk_size?: number | null | undefined;
  /** The tokens consecutive chunks share, as insert.text takes it. */
  chunk_overlap?: number | null | undefined;
  /** Extract every given source again, even when its text and extraction settings are unchanged. */
  force?: boolean | undefined;
  /** How each text is masked before it is hashed, stored, or sent to the LLM, as insert.text takes it. */
  redact?: Redact | null | undefined;
  /** Report the status each source would get, with no extraction and no write. */
  dry_run?: boolean | undefined;
  /** Each source id with the default event time of its facts, as insert.text takes it. */
  event_time?: Record<string, DateTimeInput> | null | undefined;
  /** Each source id with the extra properties to store on its source, as insert.text takes it. */
  metadata?: Record<string, JsonObject> | null | undefined;
}

const SYNC_PAGE = 100;
const STOPS_SYNC = new Set(["llm_auth_failed", "llm_model_not_found", "missing_package"]);
const SYNC_KEYS = keysOf<SyncOptions>({
  remove_missing: true,
  folder: true,
  path: true,
  instructions: true,
  prompts: true,
  schema: true,
  schema_mode: true,
  resolver: true,
  contradiction: true,
  extraction: true,
  chunking: true,
  chunk_size: true,
  chunk_overlap: true,
  force: true,
  redact: true,
  dry_run: true,
  event_time: true,
  metadata: true,
});

/**
 * Check a per-source sync option is a mapping keyed by ids that sources names, and return its entries.
 *
 * @param name (string): the option name, for the error.
 * @param values (Record<string, T> | null | undefined): the option, or null for none.
 * @param sources (Record<string, unknown>): the sync's sources.
 * @return ([string, T][]): the source ids with their values.
 */
function perSource<T>(
  name: string,
  values: Record<string, T> | null | undefined,
  sources: Record<string, unknown>,
): [string, T][] {
  if (values == null) return [];
  if (!isPlainObject(values)) {
    throw new ValidationError(`${name} must be a mapping of source id to value, got ${typeName(values)}`, {
      field: name,
    });
  }
  const unknown = Object.keys(values)
    .filter((k) => !Object.hasOwn(sources, k))
    .sort(comparePy);
  if (unknown.length) {
    throw new ValidationError(`${name} names sources that sources does not: ${unknown.join(", ")}`, { field: name });
  }
  return Object.entries(values);
}

/**
 * Find another directory, still on disk, that an earlier sync of the folder read a source from.
 *
 * @param path (string | null): the directory this sync reads, or null to look for none.
 * @param stored ((string | null)[]): the directories stored on the sources remove_missing would retire.
 * @return (string | null): the first such directory in sorted order, or null.
 */
function elsewhere(path: string | null, stored: (string | null)[]): string | null {
  if (path === null) return null;
  const others = [...new Set(stored)].filter((p): p is string => p !== null && p !== path).sort(comparePy);
  return others.find(isDirectory) ?? null;
}

/**
 * Tell whether a path leads to a directory, as Python's os.path.isdir does.
 *
 * @param path (string): the path.
 * @return (boolean): true when it is a directory, false when it is not or cannot be read.
 */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Digest the extraction settings that decide what a source yields, so a change to them reads as a change.
 *
 * @param extractor (Extractor | null): the extractor of the insert, or null for none.
 * @param tier (string): the extraction tier it runs.
 * @param chunking (Chunking): how the text is chunked.
 * @param sizes ([number, number] | null): the chunk size and overlap, or null for the defaults, which add nothing.
 * @return (string): the digest.
 */
function fingerprint(
  extractor: Extractor | null,
  tier: string,
  chunking: Chunking,
  sizes: [number, number] | null = null,
): string {
  const settings: Record<string, unknown> = { chunking, extraction: tier };
  if (sizes !== null) [settings.chunk_size, settings.chunk_overlap] = sizes;
  if (extractor instanceof LLMExtractor) settings.passes = extractor.settings();
  return ids.contentHash(utf8(pyJsonDumps(settings, { sortKeys: true })));
}

/**
 * Tell whether a stored source version is complete and was extracted with these extraction settings.
 *
 * @param stored (Props | null): the stored version, or null when absent.
 * @param settings (string): the digest of this insert's extraction settings.
 * @return (boolean): true when extracting it again would repeat the stored extraction.
 */
function fresh(stored: Props | null, settings: string): boolean {
  return !stored?.incomplete && stored?.extraction_fingerprint === settings;
}

/**
 * Report a text insert skipped because its source already holds the text, its inputs, and extraction settings.
 *
 * @param sourceId (string): the source id.
 * @param version (string): the stored version id.
 * @param diff (SourceDiff | null): what replace_source keeps, or null without replace_source.
 * @return (InsertResult): the result with no new facts and a source_unchanged warning.
 */
function unchanged(sourceId: string, version: string, diff: SourceDiff | null): InsertResult {
  const message = `source ${pyRepr(sourceId)} already holds this text as version ${version}, extracted with the same settings; nothing was extracted or written, pass force to extract it again`;
  return {
    source_id: sourceId,
    source_version: version,
    created_at: now(),
    entities: [],
    relations: [],
    preferences: [],
    decisions: [],
    warnings: [{ ...insertWarning("source_unchanged", message), source_id: sourceId }],
    held: [],
    merges: [],
    tiers: {},
    source_diff: diff,
    status: "unchanged",
    outcomes: noOutcomes(),
    usage: null,
  };
}

/**
 * Warn that sources with unchanged text were extracted again only because the extraction settings changed.
 *
 * @param stored (string[]): the fingerprint each such source was last extracted with.
 * @param tier (string): the extraction tier this sync runs.
 * @param chunking (Chunking): how this sync chunks the text.
 * @param sizes ([number, number] | null): the chunk size and overlap this sync uses, or null for the defaults.
 * @return (InsertWarning): the extraction_settings_changed warning.
 */
function settingsChanged(
  stored: string[],
  tier: string,
  chunking: Chunking,
  sizes: [number, number] | null = null,
): InsertWarning {
  const named = new Map(["custom", "off", "regex", "spacy"].map((t) => [t, fingerprint(null, t, chunking, sizes)]));
  const digests = new Set(named.values());
  const known = [...named].filter(([, digest]) => stored.includes(digest)).map(([t]) => `tier ${pyRepr(t)}`);
  const was = [
    ...known,
    ...(stored.some((digest) => !digests.has(digest)) ? ["other chunking, spaCy model, or LLM settings"] : []),
  ];
  const message = `extracted ${stored.length} source(s) with unchanged text again because they were last extracted with ${was.join(" or ")} and this sync runs tier ${pyRepr(tier)}; hosts that sync one graph with different extraction settings extract it all again on every sync`;
  return insertWarning("extraction_settings_changed", message);
}

type StoredBefore = Map<string, [DecisionTrace | null, boolean]>;

/**
 * Merge an inserted decision over the stored one, keeping the stored values the insert may not replace: those of one written by hand that a source states, and those keepDecision keeps.
 *
 * @param tx (GraphPrimitives): the transaction.
 * @param ns (string): the namespace.
 * @param tid (string): the decision id.
 * @param dec (ParsedDecisionTraceInput): the decision as inserted.
 * @param sourceId (string | null): the insert's source, or null.
 * @param defaultEventTime (Date | null): the insert's event_time, for a decision that names none.
 * @param createdAt (Date): the insert's timestamp, which a decision this insert created carries.
 * @param original (JsonObject | undefined): the decision before the merges of this insert, when one rewrote it.
 * @param exportedAt (Date | null): when the facts were exported, or null.
 * @param addsOnly (boolean): the graph's inserts may not change a stored decision.
 * @param before (StoredBefore): each decision of this insert as stored before it, and whether only its sources reversed it; added to, so a repeated id is judged by what was stored.
 * @param refused (Set<string>): receives the id of a decision written by hand, which keeps every value.
 * @return ([ParsedDecisionTraceInput & { status: Status }, InsertWarning[]]): the decision to write, and its warnings.
 */
async function overStored(
  tx: GraphPrimitives,
  ns: string,
  tid: string,
  dec: ParsedDecisionTraceInput,
  sourceId: string | null,
  defaultEventTime: Date | null,
  createdAt: Date,
  original: JsonObject | undefined,
  exportedAt: Date | null,
  addsOnly: boolean,
  before: StoredBefore,
  refused: Set<string>,
): Promise<[ParsedDecisionTraceInput & { status: Status }, InsertWarning[]]> {
  const stored = await ops.getTrace(tx, ns, tid);
  if (sourceId !== null && stored !== null && epochMicros(stored.created_at) !== epochMicros(createdAt)) {
    const kept = await ops.keepHandWritten(tx, ns, sourceId, dec, stored);
    if (kept !== null) {
      refused.add(tid);
      return kept;
    }
  }
  const revived = stored !== null && (await ops.reversedBySource(tx, ns, stored));
  if (!before.has(tid)) before.set(tid, [stored, revived]);
  const [held, wasRevived] = before.get(tid)!;
  const merged = restated(dec, stored, defaultEventTime, revived);
  const [kept, notes] = ops.keepDecision(merged, held, wasRevived, exportedAt, addsOnly);
  const same =
    kept.outcome_entity === merged.outcome_entity && deepEqual(kept.alternative_entities, merged.alternative_entities);
  const [written, dropped] = dropChosen(kept, tid, stored, same ? original : undefined);
  return [written, [...notes, ...dropped]];
}

/**
 * Merge an inserted decision over the stored one, so a restatement keeps every field it leaves out.
 *
 * @param dec (ParsedDecisionTraceInput): the decision as inserted.
 * @param stored (DecisionTrace | null): the stored trace with the same id, or null when it is new.
 * @param defaultEventTime (Date | null): the insert's event_time, for a decision that names none.
 * @param revived (boolean): the stored trace was reversed only because its sources stopped stating it.
 * @return (ParsedDecisionTraceInput & { status: Status }): the decision to write; a new or revived one without a status is completed.
 */
function restated(
  dec: ParsedDecisionTraceInput,
  stored: DecisionTrace | null,
  defaultEventTime: Date | null,
  revived: boolean,
): ParsedDecisionTraceInput & { status: Status } {
  const eventTime = dec.event_time ?? defaultEventTime;
  if (stored === null) return { ...dec, status: dec.status ?? DEFAULT_STATUS, event_time: eventTime };
  const list = (given: string[], kept: string[]) => (given.length > 0 ? given : kept);
  return {
    ...dec,
    steps: list(
      dec.steps,
      stored.steps.map((s) => s.relation_id),
    ),
    actor_entity: dec.actor_entity ?? stored.actor_entity,
    summary: dec.summary ?? stored.summary,
    rationale: dec.rationale ?? stored.rationale,
    outcome_entity: dec.outcome_entity ?? stored.outcome_entity,
    alternative_entities: list(dec.alternative_entities, stored.alternative_entities),
    status: dec.status ?? (revived ? DEFAULT_STATUS : stored.status),
    event_time: eventTime ?? stored.event_time,
  };
}

/**
 * The key that finds a resolved decision among the ones a merge rewrote.
 *
 * @param tid (string): its id.
 * @param dec (object): the decision, with resolved ids.
 * @return (string): its id, outcome, and alternatives.
 */
function decisionKey(tid: string, dec: { outcome_entity?: unknown; alternative_entities?: unknown }): string {
  return JSON.stringify([tid, dec.outcome_entity ?? null, dec.alternative_entities ?? []]);
}

/**
 * Read the decisions the merges of this insert rewrote as they were given.
 *
 * @param resolution (Resolution | null): the planned resolution, or null without a resolver.
 * @return (Map<string, JsonObject>): each decision before the merges, by decisionKey after them.
 */
function beforeMerges(resolution: Resolution | null): Map<string, JsonObject> {
  const rewrites = (resolution?.merges ?? []).flatMap((rec) => rec.rewrites.filter((rw) => rw.kind === "decision"));
  return new Map(rewrites.map((rw) => [decisionKey(rw.id, rw.rewritten), rw.original]));
}

/**
 * The id a decision is stored under.
 *
 * @param dec (JsonObject): the decision, with resolved ids.
 * @return (string): its own id, or the one its actor and title give.
 */
const tidOf = (dec: JsonObject): string =>
  (dec.id as string | null) || ids.decisionId((dec.actor_entity as string | null) ?? null, dec.title as string);

/**
 * The merges that gave the preferences and decisions of an insert the entity ids they name. A rewrite of a decision that took nothing from the insert is dropped when the decision had the same id before the merge, so an unmerge does not write what the insert did not.
 *
 * @param resolution (Resolution | null): the planned resolution, or null without a resolver.
 * @param refused (ReadonlySet<string>): the ids of the decisions that kept every stored value.
 * @return (Map<string, Record<string, string[]>>): by preference or decision id, the merge ids behind each field.
 */
function mergedRefs(
  resolution: Resolution | null,
  refused: ReadonlySet<string>,
): Map<string, Record<string, string[]>> {
  const through = new Map<string, Record<string, string[]>>();
  for (const rec of resolution?.merges ?? []) {
    rec.rewrites = rec.rewrites.filter((rw) => !refused.has(rw.id) || tidOf(rw.original) !== rw.id);
    for (const rw of rec.rewrites) {
      if (refused.has(rw.id)) continue;
      for (const key of ops.REF_FIELDS) {
        const [was, now] = [rw.original[key] ?? null, rw.rewritten[key] ?? null];
        if (was === now) continue;
        through.set(rw.id, { ...through.get(rw.id), [key]: [ids.entityMergeId(String(now), String(was))] });
      }
    }
  }
  return through;
}

/**
 * Report whether a decision's outcome is an alternative only because a merge of this insert joined the two.
 *
 * @param dec (ParsedDecisionTraceInput): the decision to write, already merged over the stored one.
 * @param original (JsonObject): the decision as given, before the merges; what it leaves out is unchanged.
 * @return (boolean): true when no alternative that is the outcome now was the outcome before.
 */
function isFolded(dec: ParsedDecisionTraceInput, original: JsonObject): boolean {
  const outcome = original.outcome_entity || dec.outcome_entity;
  const given = (original.alternative_entities ?? []) as string[];
  const before = given.length ? given : dec.alternative_entities;
  return dec.alternative_entities.every((id, i) => id !== dec.outcome_entity || before[i] !== outcome);
}

/**
 * Take a decision's outcome out of the alternatives it passed over, with an outcome_in_alternatives warning.
 *
 * @param dec (ParsedDecisionTraceInput & { status: Status }): the decision to write.
 * @param tid (string): its id, which the warning names.
 * @param stored (DecisionTrace | null): the stored trace with the same id, or null when it is new.
 * @param original (JsonObject | undefined): the decision before the merges of this insert, when one rewrote it.
 * @return ([ParsedDecisionTraceInput & { status: Status }, InsertWarning[]]): the decision, whose alternatives leave out its outcome unless a merge folded one into it, which an unmerge puts back; and the warning, if any.
 */
function dropChosen(
  dec: ParsedDecisionTraceInput & { status: Status },
  tid: string,
  stored: DecisionTrace | null,
  original: JsonObject | undefined,
): [ParsedDecisionTraceInput & { status: Status }, InsertWarning[]] {
  const outcome = dec.outcome_entity;
  const kept =
    stored !== null &&
    stored.outcome_entity === outcome &&
    deepEqual(stored.alternative_entities, dec.alternative_entities);
  if (kept || outcome == null || !dec.alternative_entities.includes(outcome)) return [dec, []];
  if (original !== undefined && isFolded(dec, original)) return [dec, []];
  const message = `decision ${tid} listed its outcome ${outcome} as an alternative, so that alternative was dropped`;
  const left = dec.alternative_entities.filter((a) => a !== outcome);
  return [{ ...dec, alternative_entities: left }, [insertWarning("outcome_in_alternatives", message)]];
}

export interface ExtractionSetup {
  llm: LLMClient | null;
  passes?: ExtractionTasks;
  llm_passes: () => ExtractionTasks;
  resolver_llm: LLMClient | null;
  instructions: ExtractionInstructions | null;
  prompts: ExtractionPrompts | null;
  extractor: Extractor | null;
  resolver: EntityResolver | null;
  resolver_tier: string;
  extraction: string | null;
  redact: Redactor | null;
  stored?: (names: string[]) => Promise<string[]>;
}

export interface Provenance {
  source_id: string | null;
  parsed_text: string | null;
  media_type: string;
  metadata: JsonObject | null;
  default_event_time: Date | null;
  warnings: InsertWarning[];
  replace_source: boolean;
  restated?: boolean;
  chunking?: Chunking;
  fingerprint?: string | null;
  held?: Set<string> | null;
  held_titles?: Set<string>;
  held_facts?: HeldFact[];
  sizes?: [number, number] | null;
  progress?: ((done: number, total: number) => unknown) | null;
  /** Given by code.index: whether an earlier run stopped while writing this source; without it, a replacing insert reads that from the stored versions. A replacing version is marked unfinished while written, and its evidence goes out before the facts, so the next write finds what a stopped one left, retires what the source no longer states, and counts again. */
  stopped?: boolean;
  /** The text is saved without its facts, which a later build writes. */
  waits?: boolean;
}

/**
 * Retire stale source facts, restore displaced max_count relations, and mark replaced source versions.
 *
 * @param tx (GraphPrimitives): the active write runner.
 * @param ns (string): the namespace.
 * @param args (object): source, version, whether it replaces the other versions, whether the graph may finish an incomplete version, prior targets, entities, relations, stated ids, flags, caps, timestamps, and whether the insert completes a version stored incomplete.
 * @return (Promise<[Entity[], Relation[], SourceDiff, InsertWarning[], boolean]>): the updated entities and relations, source diff, warnings, and whether stale facts were kept because the graph may not finish the version.
 */
async function finishSourceReplacement(
  tx: GraphPrimitives,
  ns: string,
  args: {
    source_id: string;
    source_version: string;
    replace: boolean;
    finishes: boolean;
    prior: ReadonlySet<string>;
    entities: Entity[];
    relations: Relation[];
    stated: ReadonlySet<string>;
    base_evidence: readonly Evidence[];
    default_event_time: Date | null | undefined;
    created_at: Date;
    incomplete: boolean;
    held: ReadonlySet<string> | null;
    held_titles: ReadonlySet<string> | undefined;
    held_facts: readonly HeldFact[];
    restates: boolean;
    fresh: boolean;
    was_current: boolean;
    conflicts: string;
    completes: boolean;
    caps: Parameters<typeof ops.restoreStated>[5];
  },
): Promise<[Entity[], Relation[], SourceDiff, InsertWarning[], boolean]> {
  const produced = new Set(args.relations.map((r) => r.id));
  const at = args.default_event_time ?? args.created_at;
  const stale = [...args.prior].filter((id) => !produced.has(id) && !args.stated.has(id));
  const entities =
    stale.length > 0 && !args.replace && !args.finishes ? await ops.nodesById(tx, ns, L_ENTITY, stale) : null;
  const withheld = entities !== null && stale.some((id) => !entities.has(id));
  const held =
    args.incomplete && args.held !== null
      ? await ops.heldTargets(tx, ns, args.prior, [args.held], false, args.held_titles)
      : new Set<string>();
  for (const id of await ops.restatedByHeld(tx, ns, args.prior, args.held_facts)) held.add(id);
  const { source_id, source_version, base_evidence, created_at } = args;
  const spared = new Set(held);
  const kept = await ops.keepHeld(tx, ns, source_id, source_version, held, new Set(stale), base_evidence, created_at);
  const [retired, notes, marks, counted]: Awaited<ReturnType<typeof ops.replaceSource>> =
    args.fresh || withheld || (args.incomplete && args.held === null)
      ? [[], [], [], { counts: new Map(), evidence: new Map() }]
      : await ops.replaceSource(
          tx,
          ns,
          args.source_id,
          args.source_version,
          stale.filter((id) => !kept.has(id)),
          at,
          args.created_at,
          args.restates,
          args.was_current,
        );
  let written = args.entities;
  let relations =
    args.conflicts === "supersede" && retired.length
      ? await ops.restoreStated(
          tx,
          ns,
          args.source_id,
          retired,
          args.relations,
          args.caps,
          args.created_at,
          new Map(marks),
        )
      : args.relations;
  if (args.completes && !withheld && !(args.incomplete && args.held === null)) {
    const inserted = new Set(args.entities.map((e) => e.id));
    const loose = stale.filter((id) => !kept.has(id) && !inserted.has(id));
    await ops.dropStandIns(tx, ns, args.source_id, loose, FALLBACK_TYPE);
  }
  if (args.replace) {
    const touched = args.fresh ? [] : [...args.prior, ...written.map((e) => e.id)];
    const lost = await ops.dropWithdrawnAliases(tx, ns, touched, created_at, marks, spared);
    written = written.map((e) => lost.get(e.id) ?? e);
  }
  if (args.replace && marks.length) {
    const [trimmed, revised, certified] = await ops.withdrawValues(tx, ns, args.source_id, marks, args.created_at);
    written = written.map((e) => trimmed.get(e.id) ?? e);
    relations = relations.map((r) => revised.get(r.id) ?? r);
    notes.push(...certified);
    await tx.upsertNodes(ns, L_SOURCE_VERSION, marks);
  }
  if (args.replace) {
    await ops.keepWitnesses(tx, ns, counted, marks);
    await ops.refreshRevivedCounts(tx, ns, new Map(marks).get(source_version), relations, written);
  }
  const sorted = (keep: (id: string) => boolean) => [...produced].filter(keep).sort(comparePy);
  return [
    written,
    relations,
    { kept: sorted((id) => args.prior.has(id)), added: sorted((id) => !args.prior.has(id)), retired },
    notes,
    withheld,
  ];
}

/**
 * Read what an insert has to know about the source it replaces: whether the graph never held it, so there is nothing to replace, which facts it states again after dropping them, and whether to mark its version unfinished while written. What a stopped code.index left is counted again.
 *
 * @param tx (GraphPrimitives): the active write runner.
 * @param ns (string): the namespace.
 * @param source (Provenance): the source and provenance fields.
 * @param facts (ParsedExtraction): the resolved facts.
 * @param resolution (Resolution | null): the resolution the insert planned.
 * @param check ({ judged: boolean; caps: ReadonlyMap<string, unknown>; given: ParsedExtraction }): the contradiction check, which reads what the insert writes, and the facts as given.
 * @return (Promise<[Set<string>, boolean, Set<string>, boolean]>): the ids the source's current versions support, true for a source first stated by this insert, what ops.returnedTargets lists, and whether to mark the version.
 */
async function sourceState(
  tx: GraphPrimitives,
  ns: string,
  source: Provenance,
  facts: ParsedExtraction,
  resolution: Resolution | null,
  check: { judged: boolean; caps: ReadonlyMap<string, unknown>; given: ParsedExtraction },
): Promise<[Set<string>, boolean, Set<string>, boolean]> {
  const replaced = source.replace_source ? source.source_id : null;
  const prior = replaced === null ? new Set<string>() : await ops.sourceTargets(tx, ns, replaced);
  const stopped =
    source.stopped ?? (replaced === null ? undefined : (await ops.stoppedSources(tx, ns, [replaced])).size > 0);
  if (stopped) await ops.recountSources(tx, ns, [...prior].sort(comparePy));
  const tracked = stopped !== undefined && !source.waits;
  const plain = source.restated && source.fingerprint == null && !check.judged && !check.caps.size && !prior.size;
  if (plain && !(resolution && changedFacts(resolution))) {
    if (await ops.firstStatement(tx, ns, replaced, facts, source.warnings)) return [prior, true, new Set(), tracked];
  }
  const returned = await ops.returnedTargets(tx, ns, replaced, stopped ? new Set() : prior, facts);
  const id = source.source_id;
  if (!source.replace_source && id !== null) {
    const version = await insertVersion(tx, ns, id, source.parsed_text, source.sizes ?? null, check.given, false);
    for (const resaved of await ops.resavedTargets(tx, ns, id, version, facts)) returned.add(resaved);
  }
  return [prior, false, returned, tracked];
}

/**
 * Revive the version of a text that was saved again without replace_source after it was replaced.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param source (object): the source of the insert.
 * @param version (string | null): the recorded version, or null without a source.
 * @param createdAt (Date): the timestamp of the insert.
 */
async function reviveResaved(
  runner: GraphPrimitives,
  ns: string,
  source: { source_id: string | null; replace_source?: boolean; default_event_time?: Date | null },
  version: string | null,
  createdAt: Date,
): Promise<void> {
  if (source.replace_source || source.source_id === null || version === null) return;
  await ops.reviveVersion(runner, ns, source.source_id, version, source.default_event_time ?? createdAt, createdAt);
}

export class Insert {
  readonly upsertText = this.text.bind(this);
  readonly upsertFacts = this.facts.bind(this);
  private readonly extractionLogged = new Set<string>();
  constructor(
    private readonly graph: GraphAccess,
    private readonly setup: ExtractionSetup,
  ) {}

  /**
   * Resolve a call's redact option against the graph's.
   *
   * @param redact (Redact | null | undefined): the call's option, or null for the graph's.
   * @return (Redactor | null): the redactor, or null when redaction is off.
   */
  private rules(redact: Redact | null | undefined): Redactor | null {
    return redact == null ? this.setup.redact : redactor(redact);
  }

  private resolverFor(resolver: EntityResolver | ResolverMode): [string, EntityResolver | null] {
    const { llm_tasks, max_tier } = this.graph.tiers;
    return resolverFor(resolver, this.setup.resolver_llm, taskCap(llm_tasks.resolution, max_tier));
  }

  /**
   * Validate a per-call extraction tier, lower it to the cost cap, and resolve the LLM passes it runs.
   *
   * @param extraction (unknown): "off", "regex", "spacy", or "llm".
   * @return ([string, ExtractionTasks | undefined]): the tier and its passes; throws ValidationError for llm without an LLM.
   */
  private extractionFor(extraction: unknown): [string, ExtractionTasks | undefined] {
    requireTier("extraction", extraction);
    const tier = clamp("extraction", extraction, this.graph.tiers.max_tier);
    const { extractor, passes, llm_passes } = this.setup;
    if (tier !== "llm" || passes !== undefined || extractor !== null) return [tier, passes];
    return [tier, llm_passes()];
  }

  /**
   * Choose the extractor for one insert: custom, then the one of the extraction tier, then the LLM-free fallback.
   *
   * @param callInstructions (ExtractionInstructions | null): per-call extraction instructions.
   * @param callPrompts (ExtractionPrompts | null): per-call prompt overrides.
   * @param schema (ParsedSchema | null): the per-call schema, or null for the graph's.
   * @param sourceId (string | null): the source id the warnings belong to.
   * @param chunking (Chunking): how the LLM extractor splits the text, the same way the source is stored.
   * @param sizes ([number, number] | null): the chunk size and overlap from chunkSizes, or null for the defaults.
   * @param callExtraction (string | null): the per-call extraction tier, or null for the graph's.
   * @return (Extractor): the extractor.
   */
  private extractorFor(
    callInstructions: ExtractionInstructions | null,
    callPrompts: ExtractionPrompts | null,
    schema: ParsedSchema | null,
    sourceId: string | null,
    chunking: Chunking,
    sizes: [number, number] | null = null,
    callExtraction: string | null = null,
  ): Extractor {
    const { extractor, llm, passes, prompts, instructions, extraction } = this.setup;
    if (extractor !== null) return extractor;
    const [tier, tasks] = callExtraction === null ? [extraction, passes] : this.extractionFor(callExtraction);
    if (tier === "off") return new NoExtractor();
    if (tier !== "llm") return new NERExtractor(this.extractionLogged);
    return new LLMExtractor(llm, {
      llm_tasks: tasks,
      prompts,
      instructions,
      call_prompts: callPrompts,
      call_instructions: callInstructions,
      schema: schema ?? this.graph.schema,
      source_id: sourceId,
      chunking,
      sizes,
      stored: this.setup.stored ?? null,
    });
  }

  /**
   * Validate and write facts, with optional source provenance, in one store transaction. Internal: use insert.text or insert.facts.
   *
   * @internal
   *
   * @param facts (ParsedExtraction): the parsed facts.
   * @param source (Provenance): the source and provenance fields, the warnings to report, restated, set by a writer that restates the whole source so when the text's version is already stored replace_source retires what it no longer yields, and held, the lowercased names an item dropped from extraction named, whose facts an incomplete version keeps (null keeps every fact of an incomplete version), held_titles, the lowercased titles of the decisions dropped for their actor's name, whose stored decisions such a version keeps too, and held_facts, the extracted facts whose quote failed the check, reported with the result; what older versions stated between the same entities is not retired.
   * @param schema (ParsedSchema | null): the per-call schema, or null for the graph's.
   * @param schemaMode (SchemaMode | null): the per-call schema mode, or null for the graph's.
   * @param resolver (EntityResolver | ResolverMode | null): the per-call entity resolver, or null for the graph's.
   * @param contradiction (ContradictionMode | null): the per-call contradiction mode, or null for the graph's.
   * @param extracted (boolean): the facts came from extraction, so strict mode drops what is off schema instead of throwing.
   * @param extraction (string | null): the extraction tier that ran, named in the result's tiers, or null when nothing was extracted.
   * @param placeholders (boolean): store a placeholder for each entity reference the graph does not hold yet.
   * @param guard ((tx: GraphPrimitives) => Promise<void>): run in the transaction before replace_source replaces anything; what it throws cancels the write.
   * @return (InsertResult): the insert result.
   */
  async apply(
    facts: ParsedExtraction,
    source: Provenance,
    schema: ParsedSchema | null,
    schemaMode: SchemaMode | null,
    resolver: EntityResolver | ResolverMode | null,
    contradiction: ContradictionMode | null,
    extracted = false,
    extraction: string | null = null,
    placeholders = false,
    guard?: (tx: GraphPrimitives) => Promise<void>,
  ): Promise<InsertResult> {
    await this.graph.ensureReady();
    const activeSchema = schema ?? this.graph.schema;
    const mode = schemaMode ?? this.graph.schemaMode;
    requireSchemaMode(mode);
    requireSchemaForMode(mode, activeSchema);
    const { llm } = this.graph.tiers;
    const [resolverTier, activeResolver] =
      resolver === null ? [this.setup.resolver_tier, this.setup.resolver] : this.resolverFor(resolver);
    const { contradiction: conflicts, caps, judged } = this.graph.contradictionFor(contradiction, activeSchema);
    const used: Record<string, string> = {
      ...(extraction !== null && { extraction }),
      resolution: resolverTier,
      contradiction: judged ? "llm" : conflicts,
    };
    return this.graph.write(async (tx, ns) => {
      const createdAt = now();
      const report = (kind: number): void => {
        const kinds = [resolved.entities, resolved.relations, resolved.preferences, resolved.decisions];
        const written = kinds.slice(0, kind + 1).reduce((n, items) => n + items.length, 0);
        source.progress?.(
          written,
          kinds.reduce((n, items) => n + items.length, 0),
        );
      };
      if (source.replace_source && source.source_id !== null) {
        await ops.lockKeys(tx, ns, [ids.sourceNodeId(source.source_id)]);
        await guard?.(tx);
      }
      const missing: string[] | undefined = placeholders ? [] : undefined;
      const valid = await ops.validateFacts(
        tx,
        ns,
        facts,
        (o) => canonicalizeStoredTypes(tx, ns, o, activeSchema),
        missing,
      );
      const [canonical, outdated, start] = await ops.keepNewer(tx, ns, valid, source.default_event_time, caps);
      const stamped = {
        ...canonical,
        relations: canonical.relations.map((r) => ({ ...r, event_time: r.event_time ?? start })),
      };
      let resolution =
        activeResolver === null ? null : await planResolution(tx, ns, stamped, activeResolver, activeSchema, createdAt);
      let resolved = resolution?.facts ?? canonical;
      let dropped: InsertWarning[] = [];
      if (extracted && mode === "strict") {
        [resolved, dropped] = await dropOffSchema(tx, ns, resolved, activeSchema);
        if (resolution !== null && dropped.length) resolution = trimResolution(resolution, resolved);
      }
      const maxCount = mode === "strict" && conflicts !== "off";
      const checked = await enforceSchema(tx, ns, resolved, activeSchema, mode, true, maxCount, null, true);
      const found = [...outdated, ...(extracted ? [] : ops.foldedWarnings(canonical))];
      if (mode === "strict" && conflicts === "warn")
        await ops.requireMaxCount(tx, ns, caps, resolved.relations, start, createdAt);
      await ops.requireRelationIdentities(tx, ns, resolved.relations);
      await ops.requirePreferenceIdentities(tx, ns, resolved.preferences);
      const check = { judged, caps, given: facts };
      const [prior, fresh, returned, tracked] = await sourceState(tx, ns, source, resolved, resolution, check);
      let judgment: ((at: Date) => Promise<InsertWarning[]>) | null = null;
      if (judged && llm !== null) {
        const planned = await ops.upsertRelations(
          tx,
          ns,
          resolved.relations.map((rel) => [rel, []] as const),
          start,
          createdAt,
          { contradiction: conflicts, caps, returned, dry_run: true },
        );
        judgment = await judgeContradictions(
          tx,
          ns,
          llm,
          planned,
          caps,
          createdAt,
          new Map(resolved.entities.map((ent) => [ent.id || ids.entityId(ent.type, ent.name), ent.name])),
        );
      }
      let sourceVersion: string | null = null;
      let baseEvidence: Evidence[] = [];
      let recorded: Props | null = null;
      const had = source.source_id === null ? [] : await ops.currentVersions(tx, ns, source.source_id);

      const { source_id: id, parsed_text: body, sizes = null, replace_source: replace } = source;
      const version = id === null ? null : await insertVersion(tx, ns, id, body, sizes, facts, replace);
      const before = version === null ? null : await tx.getNode(ns, L_SOURCE_VERSION, version);
      const restates = source.restated === true && before !== null;
      const incomplete = source.warnings.some((w) => w.code === "extraction_partial_failure" && w.chunk_id !== null);
      if (source.source_id !== null) {
        [sourceVersion, baseEvidence, recorded] = await recordSource(tx, ns, {
          ...source,
          source_id: source.source_id,
          version,
          created_at: createdAt,
          event_time: source.default_event_time,
          incomplete,
          unfinished: tracked,
          code_index: source.stopped !== undefined,
        });
      }

      await ops.preserveEntityWrites(
        tx,
        ns,
        canonical.entities.map(
          (ent) =>
            [
              ent.id || ids.entityId(ent.type, ent.name),
              { aliases: [...ent.aliases, ent.name], properties: ent.properties, external_ids: ent.external_ids },
            ] as const,
        ),
      );
      const stating = baseEvidence.length ? [...baseEvidence] : [ops.HAND];
      let entities = await ops.upsertEntities(
        tx,
        ns,
        resolved.entities,
        stating,
        createdAt,
        new Set(activeSchema?.entities.map((t) => t.name) ?? []),
        perRecord(resolution?.entity_via, stating.length),
        perRecord(resolution?.entity_stated, stating.length),
        false,
        await candidateMarks(tx, ns, source.source_id, resolution),
        source.source_id !== null,
        facts.exported_at,
        tracked,
      );
      report(0);
      if (missing?.length) {
        found.push(...(await ops.upsertPlaceholders(tx, ns, missing, createdAt)).map(ops.placeholderWarning));
      }
      const items = resolved.relations.map((rel) => {
        const evidence = ops.relationEvidence(rel.evidence, baseEvidence, source.source_id, sourceVersion);
        return [rel, evidence.length ? evidence : [ops.HAND]] as const;
      });
      const via = resolution && items.map(([rel, ev]) => ev.map(() => statementsOf(resolution, rel)));
      let relations = await ops.upsertRelations(tx, ns, items, start, createdAt, {
        contradiction: conflicts,
        caps,
        warnings: found,
        returned,
        unfinished: prior,
        evidence_first: tracked,
        ...(via ? { via } : {}),
      });
      if (judgment !== null) found.push(...(await judgment(createdAt)));
      report(1);

      const values = ops.statedFacts(resolved.preferences, resolved.decisions);
      const byHand = await ops.handFacts(tx, ns, [...values.keys()], baseEvidence);
      const written = await ops.upsertPreferences(
        tx,
        ns,
        resolved.preferences,
        start,
        createdAt,
        found,
        true,
        returned,
        source.source_id,
      );
      const preferences = await reviseRestated(tx, ns, source.source_id, written, createdAt);
      report(2);

      const decisions = [];
      const originals = beforeMerges(resolution);
      const earlier: StoredBefore = new Map();
      const taken: typeof values = new Map();
      const refused = new Set<string>();
      for (const given of resolved.decisions) {
        const tid = given.id || ids.decisionId(given.actor_entity, given.title);
        await tx.lockNode(ns, L_TRACE, tid);
        const [dec, notes] = await overStored(
          tx,
          ns,
          tid,
          given,
          source.source_id,
          source.default_event_time,
          createdAt,
          originals.get(decisionKey(tid, given)),
          facts.exported_at,
          this.graph.adds_only,
          earlier,
          refused,
        );
        taken.set(tid, { ...taken.get(tid), ...ops.takenValues(given, dec) });
        found.push(...notes);
        decisions.push(
          await ops.upsertTrace(tx, ns, {
            tid,
            title: dec.title,
            step_rel_ids: [...dec.steps],
            actor_entity: dec.actor_entity,
            summary: dec.summary,
            rationale: dec.rationale,
            outcome_entity: dec.outcome_entity,
            alternative_entities: [...dec.alternative_entities],
            status: dec.status,
            event_time: dec.event_time,
            created_at: createdAt,
          }),
        );
      }

      report(3);
      const stated = new Set([...preferences.map((p) => p.id), ...decisions.map((d) => d.id)]);
      await ops.writeHandFacts(tx, ns, byHand, stated);
      const since = new Map([
        ...preferences.map((p) => [p.id, p.created_at] as const),
        ...decisions.map((d) => [d.id, d.updated_at] as const),
      ]);
      const through = mergedRefs(resolution, refused);
      const given = new Map(
        [...values, ...taken].map(([id, v]) => [id, ops.saying(v, createdAt, since.get(id), through.get(id))]),
      );
      await ops.recordEvidence(tx, ns, stated, baseEvidence, createdAt, given);

      if (resolution !== null) noteDecisionEvidence(resolution, stated, stating);
      const merges =
        resolution === null
          ? []
          : await saveMerges(tx, ns, resolution, source.source_id, sourceVersion, baseEvidence, createdAt);
      let diff: SourceDiff | null = null;
      let withheld = false;
      const completes =
        !(incomplete || source.waits) &&
        ops.failedInPart(before) &&
        (source.replace_source === true || (sourceVersion !== null && had.includes(sourceVersion)));
      if ((source.replace_source || completes) && source.source_id !== null && sourceVersion !== null) {
        let notes: InsertWarning[];
        let restatedDiff: SourceDiff;
        [entities, relations, restatedDiff, notes, withheld] = await finishSourceReplacement(tx, ns, {
          source_id: source.source_id,
          source_version: sourceVersion,
          replace: source.replace_source === true,
          finishes: !this.graph.adds_only,
          prior: source.replace_source ? prior : await ops.sourceTargets(tx, ns, source.source_id, sourceVersion),
          entities,
          relations,
          stated,
          base_evidence: baseEvidence,
          default_event_time: source.default_event_time,
          created_at: createdAt,
          incomplete,
          held: source.held ?? null,
          held_titles: source.held_titles,
          held_facts: source.held_facts ?? [],
          restates: restates || completes,
          fresh,
          was_current: had.includes(sourceVersion),
          conflicts,
          caps,
          completes,
        });
        if (source.replace_source) diff = restatedDiff;
        found.splice(0, found.length, ...(await ops.recheckValueChanges(tx, ns, preferences, found)), ...notes);
      }
      await reviveResaved(tx, ns, source, sourceVersion, createdAt);
      await ops.refreshRevivedCounts(tx, ns, before, relations, entities);
      const left = conflicts === "off" ? "off" : "warn";
      const bridges = resolution?.bridges ?? [];
      const bridged = await mergeBridges(tx, ns, bridges, activeSchema, source.source_id, left, caps);
      if (source.source_id !== null && sourceVersion !== null) {
        const { source_id: linked, fingerprint = null, waits } = source;
        const fields = versionFields(source.metadata, source.default_event_time);
        const partly = incomplete || withheld;
        await linkVersion(tx, ns, linked, sourceVersion, fingerprint, partly, fields, waits, recorded);
      }
      log(
        `inserted ${entities.length} entities, ${relations.length} relations, ${preferences.length} preferences, ${decisions.length} decisions (source=${pyStr(source.source_id)})`,
        "debug",
      );
      const result: InsertResult = {
        source_id: source.source_id,
        source_version: sourceVersion,
        created_at: createdAt,
        entities: ops.uniqueById(entities),
        relations: ops.uniqueById(relations),
        preferences: ops.uniqueById(preferences),
        decisions: ops.uniqueById(decisions),
        warnings: [
          ...source.warnings,
          ...dropped,
          ...checked,
          ...mergeWarnings(merges.filter((rec) => epochMicros(rec.created_at) === epochMicros(createdAt))),
          ...(resolution?.warnings ?? []),
          ...found,
        ].map((w) => (w.source_id == null ? { ...w, source_id: source.source_id } : w)),
        held: [...(source.held_facts ?? [])],
        merges,
        tiers: used,
        source_diff: diff,
        status: "unchanged",
        outcomes: noOutcomes(),
        usage: null,
      };
      return ops.insertOutcomes(foldBridges(result, bridged), had, createdAt);
    });
  }

  /**
   * Extract the facts of a text with the graph's LLM, when the graph extracts with one.
   *
   * @param text (string): the text.
   * @param sourceId (string): the source the text is recorded under.
   * @return ([ParsedExtraction, InsertWarning[], HeldFact[]] | null): the facts, the extraction warnings, and the facts held for their quote, or null when the graph has no LLM extraction.
   */
  async llmFacts(text: string, sourceId: string): Promise<[ParsedExtraction, InsertWarning[], HeldFact[]] | null> {
    const extractor = this.extractorFor(null, null, null, sourceId, "tokens");
    if (!(extractor instanceof LLMExtractor)) return null;
    const facts = await this.runExtractor(extractor, { text, media_type: "text/plain", metadata: {} });
    return [facts, extractor.popWarnings(), extractor.heldFacts];
  }

  private async runExtractor(extractor: Extractor, document: ParsedDocument): Promise<ParsedExtraction> {
    let raw: Extraction;
    try {
      raw = await extractor.extract(document);
    } catch (exc) {
      if (exc instanceof SelfGraphError) throw exc;
      throw new ExtractionError(`extraction failed: ${errorMessage(exc)}`, { cause: exc });
    }
    return parseOrThrow(Extraction, raw, "facts from extractor");
  }

  /**
   * Extract the facts of a text as insert.text would, with the graph's extraction settings, and write nothing.
   *
   * Pass the result with the same text, source_id, chunking, chunk_size, and chunk_overlap to insert.text as facts to
   * store it, so the LLM calls can run in parallel while one writer stores the results. A failed chunk is logged at
   * WARNING and its facts are missing; a failure of every call raises ExtractionError.
   *
   * @param text - Text to extract facts from.
   * @param options - The source id the text will be stored under, extraction and schema overrides, chunking, chunk sizes, and redaction.
   * @returns The extracted entities, relations, preferences, and decisions, with the extraction_fingerprint insert.text stores, or null when a chunk failed.
   */
  async extract(text: string, options: InsertExtractOptions = {}): Promise<ParsedExtraction> {
    checkOptions("insert.extract", options, EXTRACT_KEYS);
    const rules = this.rules(options.redact);
    if (typeof text !== "string") throw new ValidationError(`text must be a string, got ${typeName(text)}`);
    if (isUnstorable(text)) {
      throw new ValidationError("text cannot contain NUL or unpaired surrogate characters");
    }
    requireOptionalText("source_id", options.source_id);
    const chunking = options.chunking ?? "tokens";
    requireChunking(chunking);
    const sizes = chunkSizes(options.chunk_size, options.chunk_overlap);
    let normalized = ids.normalizeSourceText(text);
    if (!pyStrip(normalized)) throw new ValidationError("text cannot be empty or whitespace");
    if (rules !== null) [normalized] = rules.mask(normalized);
    const sourceId = options.source_id ?? `text:${ids.contentHash(utf8(normalized))}`;
    await this.graph.ensureReady();
    const extractor = this.extractorFor(
      asInput(ExtractionInstructions, options.instructions, "instructions"),
      asInput(ExtractionPrompts, options.prompts, "prompts"),
      asSchema(options.schema),
      sourceId,
      chunking,
      sizes,
    );
    const facts = await this.runExtractor(extractor, { text: normalized, media_type: "text/plain", metadata: {} });
    const failed = (extractor.popWarnings?.() ?? []).some(
      (w) => w.code === "extraction_partial_failure" && w.chunk_id !== null,
    );
    const settings = failed ? null : fingerprint(extractor, this.tierOf(extractor), chunking, sizes);
    return { ...masked(facts, rules)[0], extraction_fingerprint: settings };
  }

  /**
   * Extract and upsert text facts; content.upsertText and insert.upsertText are aliases of insert.text.
   *
   * With replace_source, the text is the new content of source_id: every current relation that only older versions of
   * the source stated, and that this text no longer yields, is retired (invalidated_at set, nothing deleted, still
   * visible to as_of), and the result's source_diff lists what was kept, added, and retired. Facts given with a
   * text the source held before restate it, so what they no longer state is retired the same way. Text that a
   * current, complete version of source_id already holds, with the same event_time and metadata and extracted with
   * the same extraction settings, is not extracted or written again (with replace_source, only when that version is
   * the only current one); the result has a source_unchanged warning, unless force is set.
   *
   * @param text - Text to extract facts from.
   * @param options - Source metadata, extraction and schema overrides, and replacement behavior.
   * @returns The inserted facts and, for replacements, a source diff.
   */
  async text(text: string, options: InsertTextOptions = {}): Promise<InsertResult> {
    return this.graph.tracked(() => this.tracedText(text, options, false, this.rules(options?.redact)));
  }

  /**
   * Run insert.text in its span.
   *
   * @param text (string): the text to extract from.
   * @param options (InsertTextOptions): the insert.text options.
   * @param restated (boolean): the text restates its whole source, so replace_source retires what it no longer yields even when the text is unchanged.
   * @param rules (Redactor | null): masks the text and evidence quotes before anything else reads them.
   * @return (InsertResult): what was inserted.
   */
  private tracedText(
    text: string,
    options: InsertTextOptions,
    restated: boolean,
    rules: Redactor | null,
  ): Promise<InsertResult> {
    return traced(
      "selfgraph.insert.text",
      { "selfgraph.namespace": this.graph.namespace },
      () => this.extractText(text, options, restated, rules),
      insertAttributes,
    );
  }

  /**
   * Pick the sources that hold what a stopped insert left, which only another write clears.
   *
   * @param sourceIds (string[]): the source ids.
   * @return (Promise<Set<string>>): the ids of those sources.
   */
  private stopped(sourceIds: string[]): Promise<Set<string>> {
    return this.graph.read((store, ns) => ops.stoppedSources(store, ns, sourceIds));
  }

  /**
   * Read the only current version of each of many sources, without the sources a stopped insert left part way.
   *
   * @param sourceIds (string[]): the source ids.
   * @return (Promise<Map<string, Props>>): the version node of each source that has exactly one, by source id.
   */
  private async wholeVersions(sourceIds: string[]): Promise<Map<string, Props>> {
    const single = await this.graph.read((store, ns) => ops.onlyCurrentVersions(store, ns, sourceIds));
    for (const id of await this.stopped([...single.keys()])) single.delete(id);
    return single;
  }

  /**
   * Tell whether a source holds nothing a stopped insert left.
   *
   * @param sourceId (string): the source id.
   * @param known (boolean): wholeVersions listed it, and nothing was written since.
   * @return (Promise<boolean>): true when it does not have to be written again.
   */
  private async isWhole(sourceId: string, known: boolean): Promise<boolean> {
    return known || !(await this.stopped([sourceId])).size;
  }

  /**
   * Read a source's current versions and one stored version of it.
   *
   * @param sourceId (string): the source id.
   * @param version (string): the version id to read.
   * @return ([string[], Props | null]): the current version ids, and the stored version, or null when absent.
   */
  private storedVersion(sourceId: string, version: string): Promise<[string[], Props | null]> {
    return this.graph.read(async (store, ns) => [
      await ops.currentVersions(store, ns, sourceId),
      await store.getNode(ns, L_SOURCE_VERSION, version),
    ]);
  }

  /**
   * Tell whether a stored source version has its facts or already waits for them, so saving it again adds nothing.
   *
   * @param stored (Props | null): the stored version, or null when absent.
   * @param sizes ([number, number] | null): the chunk size and overlap, or null for the defaults.
   * @return (boolean): true for a waiting or failed version, and for a complete one with extracted facts, or with facts given with the text, which leave evidence and no fingerprint.
   */
  private async saved(stored: Props | null, sizes: [number, number] | null): Promise<boolean> {
    if (stored === null || stored.incomplete) return ops.waits(stored);
    const done = (stored.extraction_fingerprint as string | null | undefined) ?? null;
    if (done !== null) return !CHUNKINGS.some((chunking) => done === fingerprint(null, "off", chunking, sizes));
    const equals = { source_id: stored.source_id, source_version: stored.id };
    return this.graph.read(
      async (store, ns) => (await store.matchNodes(ns, L_EVIDENCE, { equals, limit: 1 })).length > 0,
    );
  }

  /**
   * Diff a source that a skipped replace_source insert keeps as it is: every current relation it states is kept.
   *
   * @param sourceId (string): the source id.
   * @return (SourceDiff): the kept relation ids, with nothing added or retired.
   */
  private kept(sourceId: string): Promise<SourceDiff> {
    return this.graph.read(async (store, ns) => {
      const kept: string[] = [];
      const targets = await ops.sourceTargets(store, ns, sourceId);
      const relations = [...targets].filter((id) => id.toLowerCase().startsWith("relation:"));
      for (const target of relations.sort(comparePy)) {
        if ((await ops.getRelationCurrent(store, ns, target)) !== null) kept.push(target);
      }
      return { kept, added: [], retired: [] };
    });
  }

  /**
   * Name the extraction tier an extractor runs: custom for a caller's own, llm, or the NER engine.
   *
   * @param extractor (Extractor): the extractor of the insert.
   * @return (string): the tier.
   */
  private tierOf(extractor: Extractor): string {
    if (this.setup.extractor !== null) return "custom";
    return extractor instanceof LLMExtractor ? "llm" : (extractor.tier ?? "custom");
  }

  /**
   * Validate text, extract its facts, and apply them, as insert.text does inside its span.
   *
   * @param text (string): the text to extract from.
   * @param options (InsertTextOptions): the insert.text options.
   * @param restated (boolean): the text restates its whole source, as tracedText takes it.
   * @param rules (Redactor | null): masks the text and evidence quotes, as tracedText takes it.
   * @return (InsertResult): what was inserted.
   */
  private async extractText(
    given: string,
    options: InsertTextOptions,
    restated: boolean,
    rules: Redactor | null,
  ): Promise<InsertResult> {
    let text = given;
    if (typeof text !== "string") throw new ValidationError(`text must be a string, got ${typeName(text)}`);
    checkOptions("insert.text", options, TEXT_KEYS);
    if (isUnstorable(text)) {
      throw new ValidationError("text cannot contain NUL or unpaired surrogate characters");
    }
    requireOptionalText("source_id", options.source_id);
    if (options.source_id != null) ids.requireIdSize("source", options.source_id);
    const replaceSource = options.replace_source ?? false;
    requireBool("replace_source", replaceSource);
    const force = options.force ?? false;
    requireBool("force", force);
    const restate = options.restate ?? true;
    requireBool("restate", restate);
    const chunking = options.chunking ?? "tokens";
    requireChunking(chunking);
    const sizes = chunkSizes(options.chunk_size, options.chunk_overlap);
    if (replaceSource && options.source_id == null) {
      throw new ValidationError("replace_source needs a source_id: it replaces that source's earlier versions");
    }
    if (!restate && (!replaceSource || options.facts == null)) {
      throw new ValidationError(
        "restate needs replace_source and facts: it finishes a version written over several insert.text calls",
        { field: "restate" },
      );
    }
    const later = typeof options.facts === "string";
    if (later) {
      const { instructions, prompts, schema, schema_mode, resolver, contradiction, extraction } = options;
      const perCall = [instructions, prompts, schema, schema_mode, resolver, contradiction, extraction];
      if (options.facts !== "later" || !restate || perCall.some((option) => option != null)) {
        throw new ValidationError(
          'facts takes the facts to store or "later", which uses the settings of the graph that builds them and no instructions, prompts, schema, schema_mode, resolver, contradiction, extraction, or restate',
          { field: "facts" },
        );
      }
    }
    requireJsonMapping("metadata", options.metadata);
    if (options.resolver != null) this.resolverFor(options.resolver);
    if (options.extraction != null) this.extractionFor(options.extraction);
    const eventTime = parseTime(options.event_time, "event_time");
    text = ids.normalizeSourceText(text);
    if (!pyStrip(text)) throw new ValidationError("text cannot be empty or whitespace");
    let secrets = 0;
    let hidden = 0;
    let percent: number | null = null;
    if (rules !== null) {
      const whole = text;
      [text, secrets, hidden] = rules.mask(whole);
      if (hidden) percent = rules.privatePercent(whole);
    }
    const sourceId = options.source_id ?? `text:${ids.contentHash(utf8(text))}`;
    await this.graph.ensureReady();
    const activeSchema = asSchema(options.schema);
    requireSchemaForMode(options.schema_mode ?? this.graph.schemaMode, activeSchema ?? this.graph.schema);
    const callInstructions = asInput(ExtractionInstructions, options.instructions, "instructions");
    const callPrompts = asInput(ExtractionPrompts, options.prompts, "prompts");
    if (options.facts != null && options.facts !== "later") {
      if (callInstructions != null || callPrompts != null) {
        throw new ValidationError(
          "instructions and prompts guide extraction, which facts skip; pass one or the other",
          {
            field: "facts",
          },
        );
      }
      const [given, found, held] = masked(
        parseOrThrow(Extraction, inheritSource(options.facts, sourceId), "facts"),
        rules,
      );
      const [facts, missed] = await checkQuotes(given, sourceId, text, chunking, sizes);
      let tier: string | null = null;
      let settings: string | null = null;
      if (facts.extraction_fingerprint !== null) {
        const extractor = this.extractorFor(
          null,
          null,
          activeSchema,
          sourceId,
          chunking,
          sizes,
          options.extraction ?? null,
        );
        tier = this.tierOf(extractor);
        settings = fingerprint(extractor, tier, chunking, sizes);
        if (facts.extraction_fingerprint !== settings) [tier, settings] = [null, null];
      }
      return this.apply(
        facts,
        {
          source_id: sourceId,
          parsed_text: text,
          media_type: "text/plain",
          metadata: options.metadata ?? null,
          default_event_time: eventTime,
          warnings: [...redactedWarning(secrets + found, hidden + held, percent), ...missed],
          replace_source: replaceSource,
          restated: replaceSource && restate,
          chunking,
          fingerprint: settings,
          sizes,
        },
        activeSchema,
        options.schema_mode ?? null,
        options.resolver ?? null,
        options.contradiction ?? null,
        settings !== null,
        tier,
      );
    }
    const extractor = this.extractorFor(
      callInstructions,
      callPrompts,
      activeSchema,
      sourceId,
      chunking,
      sizes,
      options.extraction ?? null,
    );
    const tier = this.tierOf(extractor);
    const settings = fingerprint(extractor, tier, chunking, sizes);
    if (!force) {
      const version = ids.textVersionId(sourceId, text, sizes);
      const [current, stored] = await this.storedVersion(sourceId, version);
      const held = replaceSource ? current.length === 1 && current[0] === version : current.includes(version);
      const same = deepEqual(versionFields(options.metadata ?? null, eventTime), appliedFields(stored));
      const whole = held && same && (later ? await this.saved(stored, sizes) : fresh(stored, settings));
      if (whole && (await this.isWhole(sourceId, !replaceSource)))
        return unchanged(sourceId, version, replaceSource ? await this.kept(sourceId) : null);
    }
    if (later) {
      const source: Provenance = {
        source_id: sourceId,
        parsed_text: text,
        media_type: "text/plain",
        metadata: options.metadata ?? null,
        default_event_time: eventTime,
        warnings: redactedWarning(secrets, hidden),
        replace_source: replaceSource,
        chunking,
        sizes,
        waits: true,
      };
      return this.apply(parseOrThrow(Extraction, {}, "facts"), source, null, null, null, null);
    }
    const document: ParsedDocument = { text, media_type: "text/plain", metadata: { ...(options.metadata ?? {}) } };
    const [extracted, found, held] = masked(await this.runExtractor(extractor, document), rules);
    const [facts, missed] = await checkQuotes(extracted, sourceId, text, chunking, sizes);
    const warnings: InsertWarning[] = [
      ...(extractor.popWarnings?.() ?? []),
      ...redactedWarning(secrets + found, hidden + held, percent),
      ...missed,
    ];
    const { instructions, prompts } = this.setup;
    const customized = callInstructions || callPrompts || instructions || prompts;
    if (customized && !(extractor instanceof LLMExtractor)) {
      warnings.push(
        insertWarning(
          "prompts_ignored",
          "instructions and prompts apply only to LLM extraction, and no LLM is configured",
        ),
      );
    }
    return this.apply(
      facts,
      {
        source_id: sourceId,
        parsed_text: text,
        media_type: document.media_type,
        metadata: options.metadata ?? null,
        default_event_time: eventTime,
        warnings,
        replace_source: replaceSource,
        restated,
        chunking,
        fingerprint: settings,
        held: extractor instanceof LLMExtractor ? extractor.held : null,
        held_titles: extractor instanceof LLMExtractor ? extractor.heldTitles : new Set(),
        held_facts: extractor instanceof LLMExtractor ? extractor.heldFacts : [],
        sizes,
      },
      activeSchema,
      options.schema_mode ?? null,
      options.resolver ?? null,
      options.contradiction ?? null,
      true,
      tier,
    );
  }

  /**
   * List the sources insert.text saved with facts "later" whose facts still wait or failed, oldest save first.
   *
   * @returns Each source with its version, state, save time, and the error of a failed one.
   */
  async waiting(): Promise<WaitingSource[]> {
    const rows = await this.graph.read((store, ns) => ops.waitingVersions(store, ns));
    return rows.map((row) => ({
      source_id: row.source_id as string,
      source_version: row.id as string,
      state: row.facts_state as WaitingSource["state"],
      since: fromIso(row.facts_since as string)!,
      error: loadsStored<{ error?: string }>(row, "facts_json", {}).error ?? null,
    }));
  }

  /**
   * Sync a set of text sources into the graph, extracting only the sources whose text or extraction changed.
   *
   * A source whose only current version already has this exact text, extracted with the same extraction settings
   * (extractor, model, prompts, instructions, schema, and chunking), is unchanged and costs no extraction and no
   * write, unless a chunk of that version failed extraction and marked it incomplete. Any other source goes through
   * insert.text with replace_source; one whose text is unchanged restates the source, so what the new extraction no
   * longer yields is retired. An empty text, or one of only whitespace, retires its source as replace_source would
   * retire it (invalidated_at set, nothing deleted), or adds a source_skipped warning when no version of it is
   * current. With remove_missing, every other source an earlier sync with the
   * same folder wrote is retired the same way, except that a new source with the text and extraction settings of
   * exactly one of them, and no other event_time or metadata given, takes over its facts, with no extraction and the status moved; force, or another source with
   * the same text, turns that off. A source that throws is reported as failed with a source_failed
   * warning, the rest still run, and remove_missing then retires nothing. An LLM error every source would hit
   * (llm_auth_failed, llm_model_not_found, missing_package) stops the sync and is thrown once. With a path,
   * remove_missing also retires nothing, with a folder_conflict warning, while a source it would retire was synced
   * from another directory that still exists. Sources whose text is unchanged but whose extraction settings changed
   * add one extraction_settings_changed warning. A source given an event_time or metadata that differs from the
   * one it was last inserted with is not unchanged. The fact_retired_by_source warnings of a source are counted
   * in one, and its source_diff lists the retired relations.
   *
   * @param sources (Record<string, string | null>): each source id with its full text, empty to retire it; null leaves that source as it is.
   * @param options (SyncOptions): remove_missing, the folder that scopes it (null is a folder of its own), the path of the directory the sources were read from, force to extract every given source again, dry_run to report the status each source would get with no extraction and no write, event_time and metadata by source id, and the extraction, schema, resolver, contradiction, and chunking options of insert.text.
   * @return (SyncResult): each source's status with its insert result or source diff, and every warning.
   */
  async sync(sources: Record<string, string | null>, options: SyncOptions = {}): Promise<SyncResult> {
    return traced(
      "selfgraph.insert.sync",
      { "selfgraph.namespace": this.graph.namespace },
      () => this.graph.tracked(() => this.syncSources(sources, options)),
      syncAttributes,
    );
  }

  /**
   * Sync the sources, as insert.sync does inside its span.
   *
   * @param sources (Record<string, string | null>): each source id with its full text, or null to leave it.
   * @param options (SyncOptions): the insert.sync options.
   * @return (SyncResult): each source's status and every warning.
   */
  private async syncSources(sources: Record<string, string | null>, options: SyncOptions): Promise<SyncResult> {
    checkOptions("insert.sync", options, SYNC_KEYS);
    if (!isPlainObject(sources)) {
      throw new ValidationError(`sources must be a mapping of source id to text, got ${typeName(sources)}`);
    }
    const {
      remove_missing: removeMissing = false,
      folder = null,
      path = null,
      force = false,
      dry_run: dryRun = false,
      event_time: eventTimes,
      metadata,
      ...textOptions
    } = options;
    const times = new Map(
      perSource("event_time", eventTimes, sources).map(([k, v]) => [k, parseTime(v, `event_time[${pyRepr(k)}]`)]),
    );
    const extras = new Map(perSource("metadata", metadata, sources));
    for (const [k, v] of extras) requireJsonMapping(`metadata[${pyRepr(k)}]`, v);
    requireBool("remove_missing", removeMissing);
    if (folder !== null) requireStr("folder", folder);
    if (path !== null) requireStr("path", path);
    requireBool("force", force);
    requireBool("dry_run", dryRun);
    const chunking = textOptions.chunking ?? "tokens";
    requireChunking(chunking);
    const sizes = chunkSizes(textOptions.chunk_size, textOptions.chunk_overlap);
    const rules = this.rules(textOptions.redact);
    for (const [sourceId, text] of Object.entries(sources)) {
      requireStr("source_id", sourceId);
      if (text != null && (typeof text !== "string" || isUnstorable(text))) {
        throw new ValidationError(`sources[${pyRepr(sourceId)}] must be text without NUL characters`);
      }
    }
    const active = asSchema(textOptions.schema);
    const extractor = this.extractorFor(
      asInput(ExtractionInstructions, textOptions.instructions, "instructions"),
      asInput(ExtractionPrompts, textOptions.prompts, "prompts"),
      active,
      null,
      chunking,
      sizes,
      textOptions.extraction ?? null,
    );
    const tier = this.tierOf(extractor);
    const settings = fingerprint(extractor, tier, chunking, sizes);
    const synced: SyncedSource[] = [];
    const warnings: InsertWarning[] = [];
    const changed: string[] = [];
    let stop: SelfGraphError | null = null;
    const given = Object.keys(sources)
      .filter((sourceId) => sources[sourceId] != null)
      .sort(comparePy);
    const unchanged = (sourceId: string, stored: Props | null): boolean => {
      const fields = versionFields(extras.get(sourceId) ?? null, times.get(sourceId) ?? null);
      const applied = appliedFields(stored);
      return (
        fresh(stored, settings) &&
        (!times.has(sourceId) || fields.event_time === applied.event_time) &&
        (!extras.has(sourceId) || fields.metadata_json === applied.metadata_json)
      );
    };
    const moves =
      removeMissing && !force
        ? await this.syncMoves(sources, folder ?? "", path, sizes, rules, unchanged)
        : new Map<string, string>();
    const entry = (sourceId: string, status: SyncStatus, version: string | null = null, from: string | null = null) =>
      synced.push({
        source_id: sourceId,
        status,
        source_version: version,
        source_diff: null,
        result: null,
        moved_from: from,
      });
    const blank = given.filter((sourceId) => !pyStrip(ids.normalizeSourceText(sources[sourceId]!)));
    const held = blank.length ? await this.graph.read((store, ns) => heldSources(store, ns, blank)) : new Set();
    let digests = new Map<string, string>();
    let single = new Map<string, Props>();
    for (const [index, sourceId] of given.entries()) {
      if (index % SYNC_PAGE === 0) {
        digests = new Map();
        for (const id of given.slice(index, index + SYNC_PAGE)) {
          const page = ids.normalizeSourceText(sources[id]!);
          if (pyStrip(page)) digests.set(id, ids.textDigest(rules === null ? page : rules.mask(page)[0], sizes));
        }
        const listed = [...digests.keys()];
        if (!force) {
          single = await this.wholeVersions(listed);
        }
      }
      const text = ids.normalizeSourceText(sources[sourceId]!);
      if (!pyStrip(text)) {
        if (held.has(sourceId)) {
          single = new Map();
          await this.removeSynced(sourceId, synced, warnings, active, textOptions.contradiction, dryRun);
        } else {
          warnings.push({
            ...insertWarning("source_skipped", `${sourceId} was skipped: it is empty`),
            source_id: sourceId,
          });
        }
        continue;
      }
      const digest = digests.get(sourceId)!;
      const version = ids.sourceVersionId(sourceId, digest);
      const old = moves.get(sourceId) ?? null;
      const only = single.get(sourceId) ?? null;
      const [current, stored]: [string[], Props | null] =
        only?.id === version ? [[version], only] : await this.storedVersion(sourceId, version);
      const same = current.length === 1 && current[0] === version;
      const kept = old === null && same && !force && unchanged(sourceId, stored);
      if (kept && (await this.isWhole(sourceId, stored === only))) {
        entry(sourceId, "unchanged", version);
        continue;
      }
      if (dryRun && old === null) {
        entry(sourceId, current.length ? "updated" : "added", version);
        continue;
      }
      single = new Map();
      let result: InsertResult;
      try {
        if (
          old !== null &&
          (dryRun || (await this.graph.write((tx, ns) => moveSource(tx, ns, old, sourceId, digest))))
        ) {
          entry(sourceId, "moved", version, old);
          continue;
        }
        log(`syncing ${sourceId} (${index + 1}/${given.length})`, "info");
        result = await this.tracedText(
          text,
          {
            ...textOptions,
            source_id: sourceId,
            event_time: times.get(sourceId) ?? null,
            metadata: extras.get(sourceId) ?? null,
            replace_source: true,
            force: true,
          },
          same,
          rules,
        );
      } catch (exc) {
        if (exc instanceof SelfGraphError && STOPS_SYNC.has(exc.code)) {
          stop = exc;
          break;
        }
        entry(sourceId, "failed");
        const message = `${sourceId} failed: ${summarizeError(exc)}`;
        warnings.push({ ...insertWarning("source_failed", message), source_id: sourceId });
        continue;
      }
      synced.push({
        source_id: sourceId,
        status: current.length ? "updated" : "added",
        source_version: result.source_version,
        source_diff: result.source_diff,
        result,
        moved_from: null,
      });
      warnings.push(
        ...retiredNotes(sourceId, result.warnings, result.source_diff?.retired.length ?? 0, "no longer states them"),
      );
      const before = stored?.extraction_fingerprint as string | null | undefined;
      if (same && !force && !stored?.incomplete && before && before !== settings) {
        changed.push(before);
      }
    }
    if (changed.length) warnings.push(settingsChanged(changed, tier, chunking, sizes));
    const key = folder ?? "";
    const kept = synced.filter((s) => s.status !== "removed").map((s) => s.source_id);
    let stale = await this.graph.read((store, ns) => ops.unsyncedSources(store, ns, kept, key, path));
    if (!stale.length && (await this.graph.read((store) => this.graph.schemaPending(store)))) stale = kept.slice(0, 1);
    for (const batch of dryRun ? [] : ops.batches(stale))
      await this.graph.write((tx, ns) => ops.markSynced(tx, ns, batch, key, path));
    if (stop !== null) throw stop;
    if (removeMissing && !synced.some((s) => s.status === "failed")) {
      const stored = await this.graph.read((store, ns) => ops.syncedSources(store, ns, key));
      const moved = new Set(synced.map((s) => s.moved_from));
      const missing = [...stored.keys()].filter((s) => !Object.hasOwn(sources, s) && !moved.has(s));
      const other = elsewhere(
        path,
        missing.map((sourceId) => stored.get(sourceId) ?? null),
      );
      if (other !== null) {
        const message = `remove_missing retired nothing: folder ${pyRepr(key)} was synced from ${other}, which still exists, not from ${path}`;
        warnings.push(insertWarning("folder_conflict", message));
      }
      const live = other === null ? await this.graph.read((store, ns) => heldSources(store, ns, missing)) : new Set();
      for (const sourceId of missing.filter((id) => live.has(id))) {
        await this.removeSynced(sourceId, synced, warnings, active, textOptions.contradiction, dryRun);
      }
    }
    return { sources: synced.sort((a, b) => comparePy(a.source_id, b.source_id)), warnings };
  }

  /**
   * Find the new sources of a sync that have the text of a source remove_missing would retire.
   *
   * @param sources (Record<string, string | null>): the sources as given, null for one left as it is.
   * @param folder (string): the folder key.
   * @param path (string | null): the directory the sync read the sources from.
   * @param sizes ([number, number] | null): the chunk size and overlap, or null for the defaults.
   * @param rules (Redactor | null): the redactor, or null when redaction is off.
   * @param unchanged ((sourceId: string, stored: Props) => boolean): whether a stored version has this sync's settings and the event time and metadata given for a source id.
   * @return (Map<string, string>): each new source id with the id it moved from.
   */
  private async syncMoves(
    sources: Record<string, string | null>,
    folder: string,
    path: string | null,
    sizes: [number, number] | null,
    rules: Redactor | null,
    unchanged: (sourceId: string, stored: Props) => boolean,
  ): Promise<Map<string, string>> {
    const stored = await this.graph.read((store, ns) => ops.syncedSources(store, ns, folder));
    const gone = [...stored.keys()].filter((sourceId) => !Object.hasOwn(sources, sourceId));
    const paths = gone.map((sourceId) => stored.get(sourceId) ?? null);
    if (!gone.length || elsewhere(path, paths) !== null) return new Map();
    const digests = new Map<string, string>();
    const unread: string[] = [];
    for (const [sourceId, given] of Object.entries(sources)) {
      if (given == null) {
        unread.push(sourceId);
        continue;
      }
      const text = ids.normalizeSourceText(given);
      if (pyStrip(text)) digests.set(sourceId, ids.textDigest(rules === null ? text : rules.mask(text)[0], sizes));
    }
    return this.graph.read((store, ns) => findMoves(store, ns, digests, unread, gone, unchanged));
  }

  /**
   * Retire a source as replace_source would, with a removed status and its warnings when a version was current.
   *
   * @param sourceId (string): the source id.
   * @param synced (SyncedSource[]): the sync's statuses, appended to.
   * @param warnings (InsertWarning[]): the sync's warnings, appended to.
   * @param schema (ParsedSchema | null): the per-call schema, or null for the graph's.
   * @param contradiction (ContradictionMode | null | undefined): the per-call contradiction mode, or null for the graph's.
   * @param dryRun (boolean): only report the removed status, with no write.
   */
  private async removeSynced(
    sourceId: string,
    synced: SyncedSource[],
    warnings: InsertWarning[],
    schema: ParsedSchema | null,
    contradiction: ContradictionMode | null | undefined,
    dryRun: boolean,
  ): Promise<void> {
    const removal = { source_id: sourceId, status: "removed", source_version: null, moved_from: null } as const;
    if (dryRun) {
      synced.push({ ...removal, source_diff: null, result: null });
      return;
    }
    const at = now();
    const { contradiction: mode, caps } = this.graph.contradictionFor(contradiction, schema ?? this.graph.schema);
    const settle = mode === "supersede" ? caps : null;
    const removed = await this.graph.write((tx, ns) => ops.removeSource(tx, ns, sourceId, at, at, settle));
    if (removed === null) return;
    const [retired, notes] = removed;
    const sourceDiff = { kept: [], added: [], retired };
    synced.push({ ...removal, source_diff: sourceDiff, result: null });
    const sourced = notes.map((w) => ({ ...w, source_id: sourceId }));
    warnings.push(...retiredNotes(sourceId, sourced, retired.length, "was removed"));
  }

  /**
   * Merge ready facts as idempotent upserts, validating every reference before any write.
   *
   * With placeholders, an entity reference that is neither in the facts nor in the graph is stored as a placeholder
   * entity instead of failing the batch, and each one is reported as a "placeholder_created" warning. A later insert
   * or entities.create of an entity with that id fills it in.
   *
   * With replace_source, the facts are the new content of source_id: every current relation that only earlier inserts
   * of the source stated, and that these facts do not state, is retired as insert.text retires it, and the result's
   * source_diff lists what was kept, added, and retired.
   *
   * @param facts (FactsInput): the facts object; relation evidence may omit source_id to cite the call's.
   * @param options (InsertFactsOptions): the source id to record provenance under, event_time, the default event time for relations, preferences, and decisions that carry none of their own, placeholders, replace_source, and progress.
   * @return (InsertResult): what was inserted, with source_diff when replace_source is set.
   */
  async facts(facts: FactsInput, options: InsertFactsOptions = {}): Promise<InsertResult> {
    return traced(
      "selfgraph.insert.facts",
      { "selfgraph.namespace": this.graph.namespace },
      () => this.graph.tracked(() => this.applyFacts(facts, options)),
      insertAttributes,
    );
  }

  /**
   * Validate and apply ready facts, as insert.facts does inside its span.
   *
   * @param facts (FactsInput): the facts object; relation evidence may omit source_id to cite the call's.
   * @param options (InsertFactsOptions): the insert.facts options.
   * @return (InsertResult): what was inserted.
   */
  private async applyFacts(facts: FactsInput, options: InsertFactsOptions): Promise<InsertResult> {
    checkOptions("insert.facts", options, FACTS_KEYS);
    requireOptionalText("source_id", options.source_id);
    const placeholders = options.placeholders ?? false;
    requireBool("placeholders", placeholders);
    const replaceSource = options.replace_source ?? false;
    requireBool("replace_source", replaceSource);
    if (replaceSource && options.source_id == null) {
      throw new ValidationError("replace_source needs a source_id: it replaces that source's earlier versions");
    }
    const progress = options.progress ?? null;
    if (progress !== null && typeof progress !== "function") {
      throw new ValidationError(`progress must be a function, got ${typeName(progress)}`, { field: "progress" });
    }
    const rules = this.rules(options.redact);
    const eventTime = parseTime(options.event_time, "event_time");
    const [parsed, secrets, hidden] = masked(
      parseOrThrow(Extraction, inheritSource(facts, options.source_id ?? null), "facts"),
      rules,
    );
    return this.apply(
      parsed,
      {
        source_id: options.source_id ?? null,
        parsed_text: null,
        media_type: "application/octet-stream",
        metadata: null,
        default_event_time: eventTime,
        warnings: redactedWarning(secrets, hidden),
        replace_source: replaceSource,
        restated: replaceSource,
        progress,
      },
      asSchema(options.schema),
      options.schema_mode ?? null,
      options.resolver ?? null,
      options.contradiction ?? null,
      false,
      null,
      placeholders,
    );
  }
}

/**
 * Give every evidence record of an insert the value its entity has.
 *
 * @param byEntity (ReadonlyMap<string, T> | undefined): the values by entity id.
 * @param records (number): how many evidence records each entity gets.
 * @return (Map<string, T[]> | null): each entity's value once per record, or null without values.
 */
function perRecord<T>(byEntity: ReadonlyMap<string, T> | undefined, records: number): Map<string, T[]> | null {
  if (byEntity === undefined) return null;
  return new Map([...byEntity].map(([eid, value]) => [eid, new Array<T>(records).fill(value)]));
}

/**
 * Mask the evidence quotes of a set of facts when redaction is on.
 *
 * @param facts (ParsedExtraction): the facts.
 * @param rules (Redactor | null): the redactor, or null when redaction is off.
 * @return ([ParsedExtraction, number, number]): the facts, the secrets masked, and the private blocks masked.
 */
function masked(facts: ParsedExtraction, rules: Redactor | null): [ParsedExtraction, number, number] {
  return rules === null ? [facts, 0, 0] : rules.maskQuotes(facts);
}

/**
 * Give relation evidence that names no source the call's source_id.
 *
 * @param facts (unknown): the facts as given.
 * @param sourceId (string | null): the call's source id.
 * @return (unknown): the facts, with each evidence item lacking a source_id citing the call's source.
 */
function inheritSource(facts: unknown, sourceId: string | null): unknown {
  if (sourceId === null || !isPlainObject(facts) || !Array.isArray(facts.relations)) return facts;
  const relations = facts.relations.map((rel: unknown) =>
    isPlainObject(rel) && Array.isArray(rel.evidence)
      ? {
          ...rel,
          evidence: rel.evidence.map((ev: unknown) =>
            isPlainObject(ev) && ev.source_id === undefined ? { ...ev, source_id: sourceId } : ev,
          ),
        }
      : rel,
  );
  return { ...facts, relations };
}

countMethods(Insert, "insert");
