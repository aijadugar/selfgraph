import { z } from "zod";
import { type Chunk, type Chunking, chunkBy, loadTokenizer } from "../chunking.js";
import { ExtractionError, ValidationError } from "../errors.js";
import * as ids from "../ids.js";
import { log } from "../internal/log.js";
import { comparePy, cpLen, deepEqual, pyRepr, pySplit, pyStrip } from "../internal/py.js";
import { epochMicros, parseIso, toIso } from "../internal/time.js";
import { llmAttributes, traced } from "../internal/tracing.js";
import { LETTER_CLASS, lower } from "../internal/unicode.js";
import { EDGE_TYPES, preferenceStanceOf } from "../labels.js";
import { rateLimited, resolveLlm, summarizeError } from "../llm/index.js";
import { checkLlmTasks, extractionTasks, type LLMTask, QUOTED_PASSES } from "../llm/tasks.js";
import {
  Extraction,
  ExtractionInstructions,
  ExtractionPrompts,
  type HeldFact,
  type InsertWarning,
  insertWarning,
  issueLine,
  type JsonObject,
  LLM_DEFAULTS,
  type ParsedDocument,
  type ParsedExtraction,
  parseOrThrow,
  type QuoteAlignment,
  Stance,
  Status,
} from "../models.js";
import { foldWarning, rejectReservedRelType, validateEntityIdentity, validateStrength } from "../ops.js";
import type { Extractor, LLMClient } from "../protocols.js";
import { locateQuote } from "../provenance.js";
import { canonicalEntityType, canonicalizeTypes, type ParsedSchema, renderSchemaCatalog } from "../schema.js";
import {
  checkOptions,
  keysOf,
  rejectProtoKeys,
  requireCleanJson,
  requireJsonMapping,
  requireNoControl,
  requireOptionalText,
  requireStr,
} from "../validate.js";
import {
  checkPrompts,
  effectiveInstruction,
  effectivePrompt,
  type ObjectType,
  QUOTE_INSTRUCTION,
  render,
} from "./prompts.js";

/** Accept canonical endpoint fields and their legacy name aliases. @param value (unknown): the raw item. @return (unknown): the item with canonical fields. */
function endpointAliases(value: unknown): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  const result = { ...value } as Record<string, unknown>;
  for (const [legacy, canonical] of Object.entries(ENDPOINT_ALIASES)) {
    if (!(canonical in result) && legacy in result) result[canonical] = result[legacy];
  }
  return result;
}

const ENDPOINT_ALIASES = {
  from_name: "from_entity",
  to_name: "to_entity",
  subject_name: "subject_entity",
  value_name: "value_entity",
  about_name: "about_entity",
  actor_name: "actor_entity",
  outcome_name: "outcome_entity",
  alternative_names: "alternative_entities",
};

export const EntityOut = z.object({
  type: z.string(),
  name: z.string(),
  aliases: z.array(z.string()).nullable().default(null),
});
export type EntityOut = z.output<typeof EntityOut>;
export const EntitiesOut = z.object({ entities: z.array(EntityOut) });
export type EntitiesOut = z.output<typeof EntitiesOut>;

export const RelationOut = z.preprocess(
  endpointAliases,
  z.object({
    from_entity: z.string(),
    type: z.string(),
    to_entity: z.string(),
    event_time: z.string().nullable().default(null),
    properties: z.record(z.string(), z.unknown()).optional(),
  }),
);
export type RelationOut = z.output<typeof RelationOut>;
export const RelationsOut = z.object({ relations: z.array(RelationOut) });
export type RelationsOut = z.output<typeof RelationsOut>;

/**
 * Coerce extracted strength like Python's lax float output field.
 * @param value (unknown): the extracted strength.
 * @return (unknown): the coerced number, or the original invalid value.
 */
function coerceStrength(value: unknown): unknown {
  if (typeof value === "boolean") return Number(value);
  if (typeof value === "string") {
    const text = pyStrip(value);
    const numeric = text.replaceAll("_", "");
    if (!/^_|_$|__/.test(text) && /^[+-]?(?:nan|inf(?:inity)?|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)$/i.test(numeric)) {
      return Number(numeric);
    }
  }
  return value;
}

const PreferenceFields = z.object({
  subject_entity: z.string(),
  stance: Stance.default("preference"),
  key: z.string(),
  value_entity: z.string(),
  about_entity: z.string().nullable().default(null),
  strength: z.union([z.number(), z.boolean(), z.string()]).nullable().default(null),
});
export const PreferenceOut = z.preprocess(endpointAliases, PreferenceFields);
export type PreferenceOut = z.output<typeof PreferenceOut>;
export const PreferencesOut = z.object({ preferences: z.array(PreferenceOut) });
export type PreferencesOut = z.output<typeof PreferencesOut>;

const CheckedPreferencesOut = PreferencesOut.extend({
  preferences: z.array(
    z.preprocess(
      endpointAliases,
      PreferenceFields.extend({
        strength: z.preprocess(
          coerceStrength,
          z
            .union([z.number(), z.nan(), z.literal(Infinity), z.literal(-Infinity)])
            .nullable()
            .default(null),
        ),
      }),
    ),
  ),
});

export const StepOut = z.preprocess(
  endpointAliases,
  z.object({ from_entity: z.string(), type: z.string(), to_entity: z.string() }),
);
export type StepOut = z.output<typeof StepOut>;
export const DecisionOut = z.preprocess(
  endpointAliases,
  z.object({
    title: z.string(),
    actor_entity: z.string().nullable().default(null),
    summary: z.string().nullable().default(null),
    rationale: z.string().nullable().default(null),
    outcome_entity: z.string().nullable().default(null),
    alternative_entities: z.array(z.string()).default([]),
    status: Status.nullable().default(null),
    steps: z.array(StepOut).default([]),
  }),
);
export type DecisionOut = z.output<typeof DecisionOut>;
export const DecisionsOut = z.object({ decisions: z.array(DecisionOut) });
export type DecisionsOut = z.output<typeof DecisionsOut>;

const QUOTE = { quote: z.string().nullable().default(null) };
export const QuotedRelationsOut = z.object({
  relations: z.array(z.preprocess(endpointAliases, RelationOut.out.extend(QUOTE))),
});
export const QuotedPreferencesOut = z.object({
  preferences: z.array(z.preprocess(endpointAliases, PreferenceOut.out.extend(QUOTE))),
});
const CheckedQuotedPreferencesOut = z.object({
  preferences: z.array(
    z.preprocess(endpointAliases, CheckedPreferencesOut.shape.preferences.element.out.extend(QUOTE)),
  ),
});
export const QuotedDecisionsOut = z.object({
  decisions: z.array(z.preprocess(endpointAliases, DecisionOut.out.extend(QUOTE))),
});

const MIN_QUOTE = 3;

export interface RawEntity {
  type: string;
  name: string;
  aliases?: string[] | null;
  evidence?: ChunkEvidence | null;
}

export interface RawRelation {
  from_name: string;
  type: string;
  to_name: string;
  properties?: Record<string, unknown> | null;
  event_time?: string | null;
  evidence?: ChunkEvidence | null;
}

type ChunkEvidence = {
  source_id: string;
  chunk_id: string;
  quote?: string;
  start_offset?: number;
  end_offset?: number;
  alignment?: QuoteAlignment;
};
type Placed = { chunk: Chunk; evidence: ChunkEvidence | null };

export interface RawPreference {
  subject_name: string;
  stance: Stance;
  key: string;
  value_name: string;
  about_name?: string | null;
  strength?: number | null;
  evidence?: ChunkEvidence | null;
}

export interface RawDecision {
  title: string;
  actor_name?: string | null;
  summary?: string | null;
  rationale?: string | null;
  outcome_name?: string | null;
  alternative_names?: string[];
  status?: Status | null;
  steps?: Array<{ from_name: string; type: string; to_name: string }>;
  evidence?: ChunkEvidence | null;
}

const HAS_LETTER = new RegExp(`[${LETTER_CLASS}]`, "u");
export const FALLBACK_TYPE = "Thing";

const norm = (name: string): string => lower(pyStrip(name));

/**
 * List the entity types a schema allows on one side of a relation type.
 *
 * @param schema (ParsedSchema | null): the schema, or null for none.
 * @param rtype (string): the relation type as extracted, matched with its schema aliases ignoring case.
 * @param side ("from" | "to"): the side.
 * @return (string[]): the allowed types, empty when the schema does not name the relation type.
 */
function endpointTypes(schema: ParsedSchema | null, rtype: string, side: "from" | "to"): string[] {
  const rel = schema?.relations.find((r) => [r.type, ...r.aliases].some((t) => norm(t) === norm(rtype)));
  return rel?.[side].types ?? [];
}

/**
 * Report whether a name is a bare quantity or phrase fragment (empty, over six words, or without a letter) rather than an entity.
 *
 * @param name (string): the candidate entity name.
 * @return (boolean): true when the name should not become an entity.
 */
export function isNoiseName(name: string): boolean {
  const text = pyStrip(name);
  if (!text) return true;
  if (isLongName(text)) return true;
  return !HAS_LETTER.test(text);
}

/**
 * Report whether a name has more than six words, too many for an entity name.
 *
 * @param name (string): the candidate entity name.
 * @return (boolean): true when the name is too long to become an entity.
 */
function isLongName(name: string): boolean {
  return pySplit(pyStrip(name)).length > 6;
}

/**
 * Report whether an extracted relation type names one of SelfGraph's internal edge types.
 *
 * @param rtype (string): the type as the model wrote it.
 * @return (boolean): true for a reserved type such as CONSIDERED.
 */
function isReserved(rtype: string): boolean {
  try {
    return EDGE_TYPES.has(ids.normalizeRelType(rtype));
  } catch (error) {
    if (error instanceof ValidationError) return false;
    throw error;
  }
}

/**
 * Run a check on one extracted item, recording a warning and reporting false when the item is invalid.
 *
 * @param warnings (InsertWarning[]): the warning list to append to.
 * @param kind (string): the kind of item, for the message.
 * @param check (() => void): throws ValidationError when the item is invalid.
 * @param rtype (string | null): the relation type of a relation or decision step, so a reserved one gets the dropped_reserved_relation code.
 * @return (boolean): true when the item is valid and should be kept.
 */
function admitted(warnings: InsertWarning[], kind: string, check: () => void, rtype: string | null = null): boolean {
  try {
    check();
    return true;
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
    const code = rtype !== null && isReserved(rtype) ? "dropped_reserved_relation" : "extraction_partial_failure";
    warnings.push(insertWarning(code, `dropped an extracted ${kind}: ${error.message}`));
    return false;
  }
}

/**
 * Parse an extracted event_time; a bare year 0001-9999 becomes Jan 1 UTC, and unparseable values become null.
 *
 * @param value (string | null | undefined): ISO text, a four-digit year, or null.
 * @return (Date | null): the time, or null when absent or not parseable.
 */
export function lenientTime(value: string | null | undefined): Date | null {
  const text = pyStrip(value ?? "");
  if (!text) return null;
  try {
    const parsed = parseIso(text);
    toIso(parsed);
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Log each extraction_partial_failure warning, so the CLI need not print it again.
 *
 * @param warnings (InsertWarning[]): the extraction's warnings.
 */
export function logPartialFailures(warnings: InsertWarning[]): void {
  for (const warning of warnings) {
    if (warning.code === "extraction_partial_failure")
      log(`${warning.code}: ${warning.message}`, "warning", warning.code);
  }
}

/**
 * Resolve raw extracted names to deterministic ids and assemble deduplicated facts.
 *
 * @param rawEntities (RawEntity[]): the extracted entities.
 * @param rawRelations (RawRelation[]): the extracted relations, by name.
 * @param rawPreferences (RawPreference[]): the extracted preferences, by name.
 * @param rawDecisions (RawDecision[]): the extracted decisions, by name.
 * @param warnings (InsertWarning[]): receives one warning per dropped invalid item, and a rows_folded warning per
 *   relation id, with the schema's types, whose rows give it two event times or two values for one property.
 * @param schema (ParsedSchema | null): endpoint types for resolving ambiguous names, and the types relation ids use.
 * @param lost (string[][]): receives, per relation, preference, or decision dropped with a warning, the names of it that
 *   did resolve, or for a decision whose actor was dropped its other names, if any.
 * @param stored (ReadonlySet<string>): the lowercased names a stored entity has, which keep the Thing fallback.
 * @param titles (string[]): receives the title of each decision whose actor was dropped.
 * @return (ParsedExtraction): the assembled facts.
 */
export function assembleExtraction(
  rawEntities: RawEntity[],
  rawRelations: RawRelation[],
  rawPreferences: RawPreference[],
  rawDecisions: RawDecision[],
  warnings: InsertWarning[] = [],
  schema: ParsedSchema | null = null,
  lost: string[][] = [],
  stored: ReadonlySet<string> = new Set(),
  titles: string[] = [],
): ParsedExtraction {
  const registry = new Map<string, RawEntity>();
  const canonical = new Map<boolean, { type: string; names: Map<string, RawEntity[]> }>();
  const rejected = new Set<string>();
  const journal: Array<[string, RawEntity]> = [];
  /**
   * Yield each item, then tie the warnings it caused to the chunk it came from.
   *
   * @param items (T[]): the extracted items, each with the evidence of its chunk when known.
   * @return (Generator<T>): the items in order.
   */
  function* tagged<T extends { evidence?: ChunkEvidence | null }>(items: T[]): Generator<T> {
    for (const item of items) {
      const start = warnings.length;
      yield item;
      const evidence = item.evidence;
      if (!evidence) continue;
      for (let at = start; at < warnings.length; at++) {
        if (warnings[at]!.chunk_id === null) {
          warnings[at] = { ...warnings[at]!, source_id: evidence.source_id, chunk_id: evidence.chunk_id };
        }
      }
    }
  }
  /**
   * Report whether a name is noise, warning once for a name dropped only for being too long.
   *
   * @param name (string): the extracted name.
   * @return (boolean): true when the name should not become an entity.
   */
  const noise = (name: string): boolean => {
    if (!isNoiseName(name)) return false;
    const key = norm(name);
    if (isLongName(name) && !rejected.has(key)) {
      rejected.add(key);
      warnings.push(
        insertWarning(
          "extraction_partial_failure",
          `dropped an extracted entity: name ${pyRepr(pyStrip(name))} has more than 6 words`,
        ),
      );
    }
    return true;
  };
  const admit = (ent: RawEntity): boolean =>
    admitted(warnings, "entity", () => validateEntityIdentity(ids.entityId(ent.type, ent.name), ent.type, ent.name));
  /**
   * Add an entity to the registry and to the index of canonical names.
   *
   * @param key (string): the entity id the registry stores it under.
   * @param ent (RawEntity): the entity to register.
   * @return (void): nothing.
   */
  const register = (key: string, ent: RawEntity): void => {
    const org = ids.isOrgType(ent.type);
    if (!canonical.has(org)) canonical.set(org, { type: ent.type, names: new Map() });
    const { names } = canonical.get(org)!;
    const name = ids.canonicalName(ent.type, ent.name);
    if (!names.has(name)) names.set(name, []);
    names.get(name)!.push(ent);
    registry.set(key, ent);
    journal.push([key, ent]);
  };
  /**
   * Unregister the entities added since a journal position, so a dropped item leaves none behind.
   *
   * @param mark (number): the journal length taken before the item resolved its names.
   * @return (void): nothing.
   */
  const rollback = (mark: number): void => {
    while (journal.length > mark) {
      const [key, ent] = journal.pop()!;
      registry.delete(key);
      const org = ids.isOrgType(ent.type);
      const { names } = canonical.get(org)!;
      const name = ids.canonicalName(ent.type, ent.name);
      const bucket = names.get(name)!;
      bucket.pop();
      if (!bucket.length) names.delete(name);
      if (!names.size) canonical.delete(org);
    }
  };
  /**
   * List the registered entities whose canonical name equals the canonical form of a name.
   *
   * @param name (string): the extracted name to look up.
   * @return (RawEntity[]): every registered entity that matches, across entity types.
   */
  const matching = (name: string): RawEntity[] => {
    if (registry.size === 0) return [];
    requireStr("entity name", name);
    return [...canonical.values()].flatMap(({ type, names }) => names.get(ids.canonicalName(type, name)) ?? []);
  };
  for (const ent of tagged(rawEntities)) {
    if (!admit(ent) || noise(ent.name)) continue;
    const key = ids.entityId(ent.type, ent.name);
    const cleanAliases = (ent.aliases ?? []).filter((alias) =>
      admitted(warnings, "alias", () => requireNoControl("entity alias", alias)),
    );
    if (!registry.has(key)) register(key, { ...ent, aliases: [] });
    const kept = registry.get(key)!;
    kept.aliases = [...new Set([...(kept.aliases ?? []), ...cleanAliases])];
  }
  const aliased = new Set([...stored, ...[...registry.values()].flatMap((ent) => (ent.aliases ?? []).map(norm))]);

  /**
   * Resolve an extracted name to the id of one registered entity, registering a fallback entity when none match.
   *
   * @param name (string | null | undefined): the extracted name.
   * @param types (string[]): the endpoint types that narrow several matches to one; a fallback takes the only one, unless
   *   a listed or stored entity has the name as its name or an alias, and is a Thing else.
   * @return (string | null): the entity id, or null when the name is blank, invalid, or matches several types.
   */
  const resolve = (name: string | null | undefined, types: string[] = []): string | null => {
    if (name == null || !pyStrip(name)) return null;
    const key = norm(name);
    let matches: RawEntity[];
    try {
      matches = matching(name);
      if (matches.length > 1 && types.length) {
        const typed = matches.filter((e) => types.some((t) => norm(t) === norm(e.type)));
        if (typed.length) matches = typed;
      }
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      if (!rejected.has(key)) {
        rejected.add(key);
        warnings.push(insertWarning("extraction_partial_failure", `dropped an extracted entity: ${error.message}`));
      }
      return null;
    }
    if (matches.length > 1) {
      rejected.add(key);
      warnings.push(
        insertWarning(
          "extraction_partial_failure",
          `unresolved extracted entity reference ${pyRepr(name)}: multiple entity types match`,
        ),
      );
      return null;
    }
    let ent = matches[0];
    if (ent === undefined) {
      if (rejected.has(key) || noise(name)) return null;
      const sole = types.length === 1 && !aliased.has(key);
      ent = { type: sole ? types[0]! : FALLBACK_TYPE, name: pyStrip(name) };
      if (!admit(ent)) {
        rejected.add(key);
        return null;
      }
      register(ids.entityId(ent.type, ent.name), ent);
    }
    return ids.entityId(ent.type, ent.name);
  };

  /**
   * Note the resolved names of an item that a name dropped with a warning keeps out of the facts.
   *
   * @param ends (Array<[string | null | undefined, string | null]>): each name of the item with the id it resolved to.
   */
  const hold = (ends: Array<[string | null | undefined, string | null]>): void => {
    if (ends.some(([name, eid]) => eid === null && name != null && rejected.has(norm(name))))
      lost.push(ends.filter(([name, eid]) => name != null && eid !== null).map(([name]) => name as string));
  };

  const relations = new Map<
    string,
    Record<string, unknown> & { properties: JsonObject; event_time: Date | null; evidence: ChunkEvidence[] }
  >();
  const rows = new Map<string, number>();
  const clashed = new Set<string>();
  /**
   * Report whether a row gives a relation another event time or another value for one of its properties.
   *
   * @param held ({ properties: JsonObject; event_time: Date | null }): the relation as stored so far.
   * @param props (Record<string, unknown>): the row's properties.
   * @param eventTime (Date | null | undefined): the row's event time.
   * @return (boolean): true when storing the row replaces a value the relation holds.
   */
  const overwrites = (
    held: { properties: JsonObject; event_time: Date | null },
    props: Record<string, unknown>,
    eventTime?: Date | null,
  ): boolean =>
    (eventTime != null && held.event_time !== null && epochMicros(held.event_time) !== epochMicros(eventTime)) ||
    Object.entries(props).some(
      ([key, value]) => Object.hasOwn(held.properties, key) && !deepEqual(held.properties[key], value),
    );
  const addRelation = (
    fromId: string,
    rtype: string,
    toId: string,
    props?: Record<string, unknown> | null,
    eventTime?: Date | null,
    evidence?: ChunkEvidence | null,
  ): string => {
    const rid = ids.relationId(fromId, rtype, toId);
    rejectReservedRelType(ids.normalizeRelType(rtype), rtype);
    props = { ...props };
    for (const key of Object.keys(props)) {
      if (!pyStrip(key)) {
        admitted(warnings, "relation property", () => requireJsonMapping("properties", { [key]: props![key] }));
        delete props[key];
      }
    }
    rejectProtoKeys(props);
    requireCleanJson("relation property", props);
    if (!relations.has(rid)) {
      relations.set(rid, {
        from_entity: fromId,
        type: rtype,
        to_entity: toId,
        properties: {},
        event_time: null,
        evidence: [],
      });
    }
    const relation = relations.get(rid)!;
    if (overwrites(relation, props, eventTime)) clashed.add(rid);
    Object.assign(relation.properties, props);
    if (eventTime != null) relation.event_time = eventTime;
    if (evidence && !relation.evidence.some((ev) => deepEqual(ev, evidence))) relation.evidence.push(evidence);
    return rid;
  };

  const promoted: RawPreference[] = [];
  const promotedEnds: Array<[string, string]> = [];
  for (const rel of tagged(rawRelations)) {
    const fromId = resolve(rel.from_name, endpointTypes(schema, rel.type, "from"));
    const toId = resolve(rel.to_name, endpointTypes(schema, rel.type, "to"));
    if (fromId && toId) {
      const kept = admitted(
        warnings,
        "relation",
        () => {
          const stance = preferenceStanceOf(ids.normalizeRelType(rel.type));
          const value = registry.get(toId);
          if (stance !== null && value !== undefined && value.type !== FALLBACK_TYPE) {
            promoted.push({
              subject_name: rel.from_name,
              stance,
              key: lower(canonicalEntityType(value.type, schema)),
              value_name: rel.to_name,
              evidence: rel.evidence ?? null,
            });
            promotedEnds.push([fromId, toId]);
          } else {
            const rid = addRelation(fromId, rel.type, toId, rel.properties, lenientTime(rel.event_time), rel.evidence);
            rows.set(rid, (rows.get(rid) ?? 0) + 1);
          }
        },
        rel.type,
      );
      if (!kept) lost.push([rel.from_name, rel.to_name]);
    } else {
      hold([
        [rel.from_name, fromId],
        [rel.to_name, toId],
      ]);
    }
  }

  const preferences = new Map<string, Record<string, unknown>>();
  const stated = new Set<string>();
  let index = -1;
  for (const pref of tagged([...rawPreferences, ...promoted])) {
    index++;
    const mark = journal.length;
    const isPromoted = index >= rawPreferences.length;
    const [subjectId, valueId]: [string | null, string | null] = isPromoted
      ? promotedEnds[index - rawPreferences.length]!
      : [resolve(pref.subject_name), resolve(pref.value_name)];
    if (!(subjectId && valueId)) {
      rollback(mark);
      hold([
        [pref.subject_name, subjectId],
        [pref.value_name, valueId],
      ]);
      continue;
    }
    const triple = JSON.stringify([subjectId, pref.stance, valueId]);
    if (isPromoted && stated.has(triple)) continue;
    let pid = "";
    const valid = admitted(warnings, "preference", () => {
      validateStrength(pref.strength);
      pid = ids.preferenceId(subjectId, pref.stance, pref.key, valueId);
    });
    if (!valid) {
      rollback(mark);
      lost.push([pref.subject_name, pref.value_name]);
      continue;
    }
    stated.add(triple);
    if (!preferences.has(pid)) {
      preferences.set(pid, {
        subject_entity: subjectId,
        stance: pref.stance,
        key: pref.key,
        value_entity: valueId,
        about_entity: resolve(pref.about_name),
        strength: pref.strength ?? null,
      });
    }
  }

  const decisions = new Map<string, Record<string, unknown>>();
  for (const dec of tagged(rawDecisions)) {
    const mark = journal.length;
    const actorId = resolve(dec.actor_name);
    const named = [dec.outcome_name, ...(dec.steps ?? []).flatMap((s) => [s.from_name, s.to_name])];
    if (dec.actor_name != null && actorId === null && rejected.has(norm(dec.actor_name))) {
      titles.push(dec.title);
      const others = named.filter((name): name is string => name != null);
      if (others.length) lost.push(others);
      continue;
    }
    let tid = "";
    const valid = admitted(warnings, "decision", () => {
      requireOptionalText("decision summary", dec.summary, true);
      requireOptionalText("decision rationale", dec.rationale, true);
      tid = ids.decisionId(actorId, dec.title);
    });
    if (!valid) {
      rollback(mark);
      lost.push([dec.actor_name, ...named].filter((name): name is string => name != null));
      continue;
    }
    const stepIds: string[] = [];
    for (const step of dec.steps ?? []) {
      const fromId = resolve(step.from_name, endpointTypes(schema, step.type, "from"));
      const toId = resolve(step.to_name, endpointTypes(schema, step.type, "to"));
      if (fromId && toId) {
        const kept = admitted(
          warnings,
          "decision step",
          () => stepIds.push(addRelation(fromId, step.type, toId, null, null, dec.evidence)),
          step.type,
        );
        if (!kept) lost.push([step.from_name, step.to_name]);
      } else {
        hold([
          [step.from_name, fromId],
          [step.to_name, toId],
        ]);
      }
    }
    if (!decisions.has(tid)) {
      decisions.set(tid, {
        title: dec.title,
        steps: stepIds,
        actor_entity: actorId,
        summary: dec.summary ?? null,
        rationale: dec.rationale ?? null,
        outcome_entity: resolve(dec.outcome_name),
        alternative_entities: (dec.alternative_names ?? [])
          .map((name) => resolve(name))
          .filter((a): a is string => Boolean(a)),
        status: dec.status ?? null,
      });
    }
  }

  const facts = Extraction.parse({
    entities: [...registry.values()].map((e) => ({ type: e.type, name: e.name, aliases: e.aliases ?? [] })),
    relations: [...relations.values()],
    preferences: [...preferences.values()],
    decisions: [...decisions.values()],
  });
  const groups = new Map<string, string[]>();
  const cited = new Set([...relations.values()].flatMap((rel) => [rel.from_entity, rel.to_entity]));
  const keys = [...registry.keys()];
  const ends = facts.entities.filter((_, at) => cited.has(keys[at]!));
  const named = canonicalizeTypes({ ...facts, entities: ends }, schema).relations;
  [...relations.keys()].forEach((rid, at) => {
    const rel = named[at]!;
    const key = ids.relationId(rel.from_entity, rel.type, rel.to_entity);
    groups.set(key, [...(groups.get(key) ?? []), rid]);
  });
  for (const [key, members] of groups) {
    const folded =
      members.some((rid) => clashed.has(rid)) ||
      members.some((a, at) =>
        members
          .slice(at + 1)
          .some((b) => overwrites(relations.get(a)!, relations.get(b)!.properties, relations.get(b)!.event_time)),
      );
    if (folded)
      warnings.push(
        foldWarning(
          "relation",
          key,
          members.reduce((n, rid) => n + (rows.get(rid) ?? 0), 0),
        ),
      );
  }
  return facts;
}

export interface LLMExtractorOptions {
  llm_tasks?: Partial<Record<ObjectType, LLMTask>> | undefined;
  prompts?: ExtractionPrompts | null | undefined;
  instructions?: ExtractionInstructions | null | undefined;
  call_prompts?: ExtractionPrompts | null | undefined;
  call_instructions?: ExtractionInstructions | null | undefined;
  schema?: ParsedSchema | null | undefined;
  source_id?: string | null | undefined;
  chunking?: Chunking | undefined;
  sizes?: [number, number] | null | undefined;
  stored?: ((names: string[]) => Promise<string[]>) | null | undefined;
}

const OPTION_KEYS = keysOf<LLMExtractorOptions>({
  llm_tasks: true,
  prompts: true,
  instructions: true,
  call_prompts: true,
  call_instructions: true,
  schema: true,
  source_id: true,
  chunking: true,
  sizes: true,
  stored: true,
});

export class WarningSink {
  protected warnings: InsertWarning[] = [];

  popWarnings(): InsertWarning[] {
    const out = this.warnings;
    this.warnings = [];
    return out;
  }
}

export class LLMExtractor extends WarningSink implements Extractor {
  private readonly llm: LLMClient | null;
  private readonly models: Record<ObjectType, LLMClient | null>;
  private readonly catalogs: Partial<Record<ObjectType, string>>;
  private readonly options: LLMExtractorOptions;
  private readonly sourceId: string | null;
  private readonly chunking: Chunking;
  private readonly sizes: [number, number] | null;
  private readonly schema: ParsedSchema | null;
  private readonly stored: ((names: string[]) => Promise<string[]>) | null;
  held: Set<string> | null = null;
  heldTitles: Set<string> = new Set();
  heldFacts: HeldFact[] = [];
  private readonly quoted: ReadonlySet<ObjectType>;

  /**
   * Extract entities, relations, preferences, and decisions from text with an LLM, chunk by chunk.
   *
   * @param llm (LLMClient | string | null): the default client or model shorthand.
   * @param options (LLMExtractorOptions): client-level and per-call prompts, instructions, and schema guidance.
   */
  constructor(llm: LLMClient | string | null, options: LLMExtractorOptions = {}) {
    super();
    checkOptions("LLMExtractor", options, OPTION_KEYS);
    this.llm = typeof llm === "string" ? resolveLlm(llm) : llm;
    const tasks = checkLlmTasks(options.llm_tasks);
    this.models = extractionTasks(tasks, this.llm, llm);
    this.quoted = new Set(QUOTED_PASSES.filter((name) => tasks[name]?.quotes));
    this.options = {
      prompts: parseOrThrow(ExtractionPrompts.nullish(), options.prompts, "prompts"),
      instructions: parseOrThrow(ExtractionInstructions.nullish(), options.instructions, "instructions"),
      call_prompts: parseOrThrow(ExtractionPrompts.nullish(), options.call_prompts, "call prompts"),
      schema: options.schema,
      call_instructions: parseOrThrow(ExtractionInstructions.nullish(), options.call_instructions, "call instructions"),
    };
    checkPrompts(this.options.prompts);
    checkPrompts(this.options.call_prompts);
    const [entities, relations] = options.schema ? renderSchemaCatalog(options.schema) : ["", ""];
    this.catalogs = { entities, relations };
    this.sourceId = options.source_id ?? null;
    this.chunking = options.chunking ?? "tokens";
    this.sizes = options.sizes ?? null;
    this.schema = options.schema ?? null;
    this.stored = options.stored ?? null;
  }

  /**
   * Ask which endpoint names the entity pass did not list, on a side the schema allows one type on, are stored.
   *
   * @param entities (RawEntity[]): the extracted entities.
   * @param relations (RawRelation[]): the extracted relations.
   * @param decisions (RawDecision[]): the extracted decisions, whose steps are relations.
   * @return (Promise<Set<string>>): the lowercased names a stored entity has as its name or an alias.
   */
  private async storedNames(
    entities: RawEntity[],
    relations: RawRelation[],
    decisions: RawDecision[],
  ): Promise<Set<string>> {
    if (this.stored === null || this.schema === null) return new Set();
    const listed = new Set(entities.flatMap((ent) => [ent.name, ...(ent.aliases ?? [])].map(norm)));
    const ends = [...relations, ...decisions.flatMap((dec) => dec.steps ?? [])];
    const names = new Set<string>();
    for (const rel of ends) {
      for (const [side, name] of [
        ["from", rel.from_name],
        ["to", rel.to_name],
      ] as const) {
        if (pyStrip(name) && !listed.has(norm(name)) && endpointTypes(this.schema, rel.type, side).length === 1) {
          names.add(pyStrip(name));
        }
      }
    }
    if (!names.size) return new Set();
    return new Set((await this.stored([...names].sort(comparePy))).map(norm));
  }

  private messages(objectType: ObjectType, text: string): [string, string] {
    const template = effectivePrompt(objectType, this.options.prompts, this.options.call_prompts);
    let instruction = effectiveInstruction(objectType, this.options.instructions, this.options.call_instructions);
    const catalog = this.catalogs[objectType] ?? "";
    if (catalog) instruction = instruction ? `${instruction}\n\n${catalog}` : catalog;
    if (this.quoted.has(objectType))
      instruction = instruction ? `${instruction}\n\n${QUOTE_INSTRUCTION}` : QUOTE_INSTRUCTION;
    return render(template, text, instruction, objectType);
  }

  /**
   * Describe what decides this extractor's output: each pass's model id and its prompts around the text.
   *
   * @return (Record<string, unknown>): each pass's model id and rendered prompts, or null for a disabled pass.
   */
  settings(): Record<string, unknown> {
    return Object.fromEntries(
      Object.entries(this.models).map(([kind, model]) => {
        if (model === null) return [kind, null];
        const id = (model as { model_id?: unknown }).model_id;
        return [kind, { model: typeof id === "string" ? id : null, prompts: this.messages(kind as ObjectType, "") }];
      }),
    );
  }

  /**
   * Keep the items of one reply whose quote the chunk holds, citing it, and hold the others.
   *
   * @param kind (HeldFact["kind"]): the kind of fact.
   * @param items (T[]): the extracted items, each with the quote the model gave when the pass asks for one.
   * @param placed (Placed): the chunk the model read, without a repeated table header, and the evidence that cites it.
   * @return (Array<T & { evidence: ChunkEvidence | null }>): the items to store with their evidence.
   */
  private grounded<T extends object>(
    kind: HeldFact["kind"],
    items: T[],
    { chunk, evidence }: Placed,
  ): Array<T & { evidence: ChunkEvidence | null }> {
    if (!this.quoted.has(`${kind}s`)) return items.map((item) => ({ ...item, evidence }));
    return items.flatMap((item) => {
      const { quote: given, ...fact } = item as T & { quote: string | null };
      const quote = pyStrip(given ?? "");
      const long = cpLen(quote) >= MIN_QUOTE;
      const found = long ? locateQuote(chunk.text, quote) : null;
      if (found === null) {
        const wellFormed = (_: string, value: unknown) =>
          typeof value === "string" ? value.replace(/\p{Surrogate}/gu, "\ufffd") : value;
        this.heldFacts.push({
          kind,
          reason: long ? "quote_not_found" : quote ? "quote_too_short" : "quote_missing",
          ...JSON.parse(JSON.stringify({ quote: given, fact }), wellFormed),
          source_id: this.sourceId,
          chunk_id: evidence?.chunk_id ?? null,
        });
        return [];
      }
      const [start, end, alignment] = found;
      const cited = evidence && {
        ...evidence,
        quote: Array.from(chunk.text).slice(start, end).join(""),
        start_offset: chunk.start_offset + start,
        end_offset: chunk.start_offset + end,
        alignment,
      };
      return [{ ...item, evidence: cited }];
    });
  }

  async extract(document: ParsedDocument): Promise<ParsedExtraction> {
    this.warnings = [];
    this.heldFacts = [];
    await loadTokenizer();
    const chunks = chunkBy(document.text, this.chunking, this.sizes);
    if (!chunks.length) return Extraction.parse({});

    const rawEntities: RawEntity[] = [];
    const rawRelations: RawRelation[] = [];
    const rawPreferences: RawPreference[] = [];
    const rawDecisions: RawDecision[] = [];

    const step = <T, U = T>(
      kind: ObjectType,
      schema: z.ZodType<T>,
      sink: (result: U, placed: Placed, raw: unknown) => void,
      checked: z.ZodType<U> = schema as unknown as z.ZodType<U>,
    ) => ({
      kind,
      model: this.models[kind],
      run: async (text: string) => {
        const [system, user] = this.messages(kind, text);
        const result = await traced("selfgraph.llm", llmAttributes("extraction", this.models[kind]), () =>
          this.models[kind]!.generate({ system, user, output: schema }),
        );
        const parsed = checked.safeParse(result);
        if (!parsed.success) {
          const line = issueLine(parsed.error.issues[0]!, result);
          throw new ExtractionError(`LLM client returned an invalid result for the ${kind} pass: ${line}`, {
            cause: parsed.error,
            code: "invalid_llm_output",
          });
        }
        return (placed: Placed) => sink(parsed.data, placed, result);
      },
    });
    const steps = [
      step("entities", EntitiesOut, (r, { evidence }) =>
        rawEntities.push(...r.entities.map((x) => ({ ...x, evidence }))),
      ),
      step("relations", this.quoted.has("relations") ? QuotedRelationsOut : RelationsOut, (r, placed, raw) => {
        const items = r.relations.map((x, i) => ({
          ...x,
          properties:
            (raw as { relations: Pick<RawRelation, "properties">[] }).relations[i]!.properties ?? x.properties ?? {},
        }));
        rawRelations.push(
          ...this.grounded("relation", items, placed).map((x) => ({
            ...x,
            from_name: x.from_entity,
            to_name: x.to_entity,
          })),
        );
      }),
      step(
        "preferences",
        this.quoted.has("preferences") ? QuotedPreferencesOut : PreferencesOut,
        (r, placed) =>
          rawPreferences.push(
            ...this.grounded("preference", r.preferences, placed).map((x) => ({
              ...x,
              subject_name: x.subject_entity,
              value_name: x.value_entity,
              about_name: x.about_entity,
            })),
          ),
        this.quoted.has("preferences") ? CheckedQuotedPreferencesOut : CheckedPreferencesOut,
      ),
      step("decisions", this.quoted.has("decisions") ? QuotedDecisionsOut : DecisionsOut, (r, placed) =>
        rawDecisions.push(
          ...this.grounded("decision", r.decisions, placed).map((x) => ({
            ...x,
            actor_name: x.actor_entity,
            outcome_name: x.outcome_entity,
            alternative_names: x.alternative_entities,
            steps: x.steps.map((step) => ({ from_name: step.from_entity, type: step.type, to_name: step.to_entity })),
          })),
        ),
      ),
    ].filter(({ model }) => model !== null);

    for (const { kind } of steps) this.messages(kind, "");
    const calls = chunks.flatMap((chunk) => steps.map(({ kind, run, model }) => ({ chunk, kind, run, model })));
    const outcomes: Array<{ apply: (placed: Placed) => void } | { error: unknown }> = [];
    let next = 0;
    let fatal: ExtractionError | null = null;
    const worker = async () => {
      while (next < calls.length && fatal === null) {
        const i = next++;
        const { chunk, kind, run } = calls[i]!;
        if (chunks.length > 1 && kind === steps[0]!.kind)
          log(`extracting chunk ${chunk.index + 1}/${chunks.length}`, "info");
        outcomes[i] = await run(chunk.text).then(
          (apply) => ({ apply }),
          (error: unknown) => {
            if (error instanceof ExtractionError) fatal ??= error;
            return { error };
          },
        );
      }
    };
    const concurrency = (this.llm as (LLMClient & { concurrency?: unknown }) | null)?.concurrency;
    const chunksAtOnce =
      typeof concurrency === "number" && Number.isSafeInteger(concurrency) && concurrency > 0
        ? concurrency
        : LLM_DEFAULTS.concurrency;
    await Promise.all(Array.from({ length: Math.min(chunksAtOnce * steps.length, calls.length) }, worker));
    if (fatal !== null) throw fatal;

    const version = this.sourceId === null ? null : ids.textVersionId(this.sourceId, document.text, this.sizes);
    const cps = this.quoted.size ? Array.from(document.text) : [];
    calls.forEach(({ chunk, kind, model }, i) => {
      const baseUrl = (model as { base_url?: string | null }).base_url ?? null;
      const outcome = outcomes[i]!;
      const chunkId = version === null ? null : ids.chunkId(version, chunk.index);
      if ("apply" in outcome) {
        outcome.apply({
          chunk: { ...chunk, text: cps.slice(chunk.start_offset, chunk.end_offset).join("") },
          evidence: chunkId === null ? null : { source_id: this.sourceId!, chunk_id: chunkId },
        });
      } else {
        this.warnings.push({
          ...insertWarning(
            "extraction_partial_failure",
            `${kind} extraction failed on chunk ${chunk.index}: ${summarizeError(outcome.error, baseUrl)}`,
          ),
          source_id: this.sourceId,
          chunk_id: chunkId,
        });
      }
    });

    const failed = this.warnings.length;
    const lost: string[][] = [];
    const titles: string[] = [];
    const facts = assembleExtraction(
      rawEntities,
      rawRelations,
      rawPreferences,
      rawDecisions,
      this.warnings,
      this.options.schema,
      lost,
      await this.storedNames(rawEntities, rawRelations, rawDecisions),
      titles,
    );
    const whole = failed > 0 || lost.some((names) => names.length === 0);
    this.held = whole ? null : new Set(lost.flat().map(norm));
    this.heldTitles = new Set(titles.map(norm));
    const { entities, relations, preferences, decisions } = facts;
    if (failed && !(entities.length || relations.length || preferences.length || decisions.length)) {
      const busy = outcomes.every((outcome) => "apply" in outcome || rateLimited(outcome.error));
      throw new ExtractionError(
        `extraction failed for the whole input (${failed} of ${calls.length} LLM calls failed); ` +
          `first: ${this.warnings[0]!.message}`,
        busy ? { code: "llm_rate_limited" } : undefined,
      );
    }
    logPartialFailures(this.warnings);
    if (this.heldFacts.length) log(`held ${this.heldFacts.length} extracted fact(s) whose quote failed the check`);
    log(
      `LLM extraction: ${entities.length} entities, ${relations.length} relations from ${chunks.length} chunks (${this.warnings.length} warnings)`,
      "debug",
    );
    return facts;
  }
}
