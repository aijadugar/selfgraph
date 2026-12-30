import { StoreError, storedDataError } from "./errors.js";
import { dumps, loadsStored } from "./internal/json.js";
import { fromIso, toIso } from "./internal/time.js";
import {
  type Correction,
  type DecisionStep,
  type DecisionTrace,
  type EndReason,
  type Entity,
  type Evidence,
  EvidenceSchema,
  type JsonObject,
  type Preference,
  type Relation,
  type SourceVersion,
  type Stance,
  Status,
  type StatusChange,
  type Tombstone,
} from "./models.js";
import type { Props } from "./protocols.js";

/**
 * Normalize evidence to the full stored shape, with every optional field present as null.
 *
 * @param e (Partial<Evidence> & Pick<Evidence, "source_id" | "source_version">): the evidence.
 * @return (Evidence): the normalized evidence.
 */
export function evidenceOf(e: Partial<Evidence> & Pick<Evidence, "source_id" | "source_version">): Evidence {
  return {
    source_id: e.source_id,
    source_version: e.source_version,
    chunk_id: e.chunk_id ?? null,
    quote: e.quote ?? null,
    start_offset: e.start_offset ?? null,
    end_offset: e.end_offset ?? null,
    confidence: e.confidence ?? null,
    alignment: e.alignment ?? null,
  };
}

export function encodeEvidenceProps(args: { ns: string; id: string; target_id: string; evidence: Evidence }): Props {
  return { id: args.id, ns: args.ns, target_id: args.target_id, ...evidenceOf(args.evidence) };
}

export function decodeEvidence(props: Props): Evidence {
  try {
    return EvidenceSchema.parse(evidenceOf(props as unknown as Evidence));
  } catch (exc) {
    if (exc instanceof StoreError) throw exc;
    throw storedDataError(props);
  }
}

const str = (v: unknown): string => {
  if (typeof v !== "string") throw new Error();
  return v;
};
const optStr = (v: unknown): string | null => (v === undefined || v === null ? null : (v as string));
const INT_TEXT = /^[+-]?\d(?:_?\d)*$/;
const FLOAT_TEXT = /^[+-]?(?:\d(?:_?\d)*(?:\.\d(?:_?\d)*|\.)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?$/;
export const pyInt = (v: unknown): number => {
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "bigint") {
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error();
    return n;
  }
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error();
    return Math.trunc(v);
  }
  if (typeof v !== "string") throw new Error();
  const text = v.trim();
  if (!INT_TEXT.test(text)) throw new Error();
  const n = Number(text.replace(/_/g, ""));
  if (!Number.isFinite(n)) throw new Error();
  return n;
};
export const pyFloat = (v: unknown): number => {
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "bigint") {
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error();
    return n;
  }
  if (typeof v === "number") return v;
  if (typeof v !== "string") throw new Error();
  const text = v.trim().toLowerCase();
  if (text === "inf" || text === "infinity" || text === "+inf" || text === "+infinity") return Infinity;
  if (text === "-inf" || text === "-infinity") return -Infinity;
  if (text === "nan" || text === "+nan" || text === "-nan") return NaN;
  if (!FLOAT_TEXT.test(text)) throw new Error();
  return Number(text.replace(/_/g, ""));
};
const pyBool = (v: unknown): boolean => {
  if (v === undefined || v === null || v === false || v === 0 || v === "") return false;
  if (typeof v === "number" && Number.isNaN(v)) return true;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "object") return Object.keys(v).length > 0;
  return true;
};
const optNum = (v: unknown): number | null => (v === undefined || v === null ? null : pyFloat(v));
const date = (v: unknown): Date => {
  const value = fromIso(v);
  if (value === null) throw new Error();
  return value;
};
export const count = (v: unknown): number =>
  pyInt(v === undefined || v === null || v === false || v === 0 || v === "" ? 0 : v);
const reqBool = (v: unknown): boolean => {
  if (v === undefined) throw new Error();
  return pyBool(v);
};
const oneOf = <T extends string>(allowed: readonly T[], v: unknown): T => {
  const text = str(v);
  if (!(allowed as readonly string[]).includes(text)) throw new Error();
  return text as T;
};
const TOMBSTONE_KINDS = ["entity", "relation"] as const;
const TOMBSTONE_CAUSES = ["delete", "prune", "dedupe"] as const;

export function encodeEntityProps(args: {
  ns: string;
  id: string;
  type: string;
  name: string;
  aliases: string[];
  external_ids: Record<string, string>;
  properties: JsonObject;
  source_count: number;
  created_at: Date;
  updated_at: Date;
  relevance?: number | null;
  relevance_at?: Date | null;
  placeholder?: boolean;
}): Props {
  return {
    id: args.id,
    ns: args.ns,
    type: args.type,
    name: args.name,
    aliases: [...args.aliases],
    external_ids_json: dumps(args.external_ids),
    properties_json: dumps(args.properties),
    source_count: args.source_count,
    created_at: toIso(args.created_at),
    updated_at: toIso(args.updated_at),
    ...relevanceProps(args.relevance ?? null, args.relevance_at ?? null),
    ...(args.placeholder ? { placeholder: true } : {}),
  };
}

/**
 * The stored relevance fields of a node or edge, empty when it was never scored.
 *
 * @param relevance (number | null): the relevance score, or null.
 * @param relevanceAt (Date | null): when the score was computed.
 * @return (Props): relevance and relevance_at, or nothing.
 */
export function relevanceProps(relevance: number | null, relevanceAt: Date | null): Props {
  return relevance === null ? {} : { relevance, relevance_at: toIso(relevanceAt) };
}

/**
 * Why a stored relation or preference version was retired, read from its invalidated_by and judge mark.
 *
 * @param props (Props): the stored edge properties.
 * @return (EndReason | null): ended, superseded, judge, or source, or null when the version is not retired.
 */
export function endReason(props: Props): EndReason | null {
  if (props.invalidated_at == null) return null;
  const by = props.invalidated_by;
  if (by == null) return "ended";
  if (String(by).startsWith("sv:")) return "source";
  return props.invalidated_reason === "judge" ? "judge" : "superseded";
}

export function decodeEntity(props: Props): Entity {
  try {
    return {
      warnings: [],
      outcome: null,
      id: str(props.id),
      type: str(props.type),
      name: str(props.name),
      aliases: [...((props.aliases as string[] | null | undefined) ?? [])],
      external_ids: loadsStored(props, "external_ids_json", {}, "object"),
      properties: loadsStored(props, "properties_json", {}, "object"),
      source_count: count(props.source_count),
      created_at: date(props.created_at),
      updated_at: date(props.updated_at),
      relevance: optNum(props.relevance),
      relevance_at: fromIso(props.relevance_at),
      placeholder: pyBool(props.placeholder),
    };
  } catch (exc) {
    if (exc instanceof StoreError) throw exc;
    throw storedDataError(props);
  }
}

export function encodeRelationProps(args: {
  ns: string;
  id: string;
  revision: number;
  properties: JsonObject;
  event_time: Date | null;
  created_at: Date;
  is_current: boolean;
  source_count: number;
  invalidated_at?: Date | null;
  invalidated_by?: string | null;
  invalidated_known_at?: Date | null;
  invalidated_reason?: EndReason | null;
}): Props {
  return {
    id: args.id,
    ns: args.ns,
    revision: args.revision,
    is_current: args.is_current,
    created_at: toIso(args.created_at),
    event_time: toIso(args.event_time),
    properties_json: dumps(args.properties),
    source_count: args.source_count,
    invalidated_at: toIso(args.invalidated_at),
    invalidated_by: args.invalidated_by ?? null,
    invalidated_known_at: toIso(args.invalidated_known_at),
    ...(args.invalidated_reason === "judge" ? { invalidated_reason: "judge" } : {}),
  };
}

/**
 * Decode the event time corrections stored on a relation or preference version.
 *
 * @param props (Props): the stored edge properties.
 * @return (Correction[]): each earlier event time and when it was corrected, oldest first.
 */
function correctionsOf(props: Props): Correction[] {
  const stored = loadsStored<Array<{ event_time: string | null; at: string }>>(props, "corrections_json", [], "array");
  return stored.map((c) => ({ event_time: fromIso(c.event_time), at: date(c.at) }));
}

export function decodeRelation(props: Props, edge: { from_entity: string; to_entity: string; type: string }): Relation {
  try {
    return {
      warnings: [],
      outcome: null,
      id: str(props.id),
      revision: pyInt(props.revision),
      from_entity: edge.from_entity,
      type: edge.type,
      to_entity: edge.to_entity,
      properties: loadsStored(props, "properties_json", {}, "object"),
      event_time: fromIso(props.event_time),
      created_at: date(props.created_at),
      is_current: reqBool(props.is_current),
      source_count: count(props.source_count),
      invalidated_at: fromIso(props.invalidated_at),
      invalidated_by: optStr(props.invalidated_by),
      invalidated_known_at: fromIso(props.invalidated_known_at),
      invalidated_reason: endReason(props),
      relevance: optNum(props.relevance),
      relevance_at: fromIso(props.relevance_at),
      certified_at: fromIso(props.certified_at),
      certified_by: optStr(props.certified_by),
      certifications: loadsStored<Array<{ by: string; at: string; until: string | null; note?: string | null }>>(
        props,
        "certifications_json",
        [],
        "array",
      ).map((c) => ({ by: str(c.by), at: date(c.at), until: fromIso(c.until), note: optStr(c.note) })),
      corrections: correctionsOf(props),
    };
  } catch (exc) {
    if (exc instanceof StoreError) throw exc;
    throw storedDataError(props);
  }
}

export const ABOUT_DROPPED = "about_dropped";

export function encodePreferenceProps(args: {
  ns: string;
  id: string;
  revision: number;
  subject_entity: string;
  key: string;
  about_entity: string | null;
  strength: number | null;
  properties: JsonObject;
  event_time: Date | null;
  created_at: Date;
  is_current: boolean;
  about_dropped?: boolean;
}): Props {
  const props: Props = {
    id: args.id,
    ns: args.ns,
    revision: args.revision,
    is_current: args.is_current,
    subject_entity: args.subject_entity,
    key: args.key,
    about_entity: args.about_entity,
    strength: args.strength,
    properties_json: dumps(args.properties),
    event_time: toIso(args.event_time),
    created_at: toIso(args.created_at),
  };
  if (args.about_dropped) props[ABOUT_DROPPED] = true;
  return props;
}

export function decodePreference(
  props: Props,
  edge: { value_entity: string; profile_id: string; stance: Stance },
): Preference {
  try {
    return {
      warnings: [],
      outcome: null,
      id: str(props.id),
      revision: pyInt(props.revision),
      profile_id: edge.profile_id,
      subject_entity: str(props.subject_entity),
      stance: edge.stance,
      key: str(props.key),
      value_entity: edge.value_entity,
      about_entity: optStr(props.about_entity),
      strength: optNum(props.strength),
      properties: loadsStored(props, "properties_json", {}, "object"),
      event_time: fromIso(props.event_time),
      created_at: date(props.created_at),
      is_current: reqBool(props.is_current),
      invalidated_at: fromIso(props.invalidated_at),
      invalidated_by: optStr(props.invalidated_by),
      invalidated_known_at: fromIso(props.invalidated_known_at),
      invalidated_reason: endReason(props),
      corrections: correctionsOf(props),
    };
  } catch (exc) {
    if (exc instanceof StoreError) throw exc;
    throw storedDataError(props);
  }
}

export function encodeTraceProps(args: {
  ns: string;
  id: string;
  title: string;
  actor_entity: string | null;
  summary: string | null;
  rationale: string | null;
  status: string;
  outcome_entity: string | null;
  alternative_entities: string[];
  event_time: Date | null;
  created_at: Date;
  updated_at: Date;
  status_history: StatusChange[];
}): Props {
  return {
    id: args.id,
    ns: args.ns,
    title: args.title,
    actor_entity: args.actor_entity,
    summary: args.summary,
    rationale: args.rationale,
    status: args.status,
    outcome_entity: args.outcome_entity,
    alternative_entities_json: dumps([...args.alternative_entities]),
    event_time: toIso(args.event_time),
    created_at: toIso(args.created_at),
    updated_at: toIso(args.updated_at),
    status_history_json: dumps(args.status_history.map((c) => ({ status: c.status, at: toIso(c.at) }))),
  };
}

export function decodeTrace(props: Props, steps: DecisionStep[]): DecisionTrace {
  try {
    return {
      warnings: [],
      outcome: null,
      id: str(props.id),
      actor_entity: optStr(props.actor_entity),
      title: str(props.title),
      summary: optStr(props.summary),
      rationale: optStr(props.rationale),
      status: Status.parse(props.status),
      outcome_entity: optStr(props.outcome_entity),
      alternative_entities: loadsStored(props, "alternative_entities_json", [], "array"),
      steps,
      event_time: fromIso(props.event_time),
      created_at: date(props.created_at),
      updated_at: date(props.updated_at),
      status_history: loadsStored<Array<{ status: string; at: string }>>(props, "status_history_json", [], "array").map(
        (c) => ({ status: Status.parse(c.status), at: date(c.at) }),
      ),
    };
  } catch (exc) {
    if (exc instanceof StoreError) throw exc;
    throw storedDataError(props);
  }
}

/**
 * Rebuild the record of a deleted entity or relation from its stored node.
 *
 * @param props (Props): the tombstone node.
 * @return (Tombstone): the tombstone, keyed by the deleted id.
 */
export function decodeTombstone(props: Props): Tombstone {
  try {
    return {
      id: str(props.target_id),
      kind: oneOf(TOMBSTONE_KINDS, props.kind),
      type: str(props.type),
      cause: oneOf(TOMBSTONE_CAUSES, props.cause),
      deleted_at: date(props.deleted_at),
      from_entity: optStr(props.from_entity),
      to_entity: optStr(props.to_entity),
    };
  } catch (exc) {
    if (exc instanceof StoreError) throw exc;
    throw storedDataError(props);
  }
}

/**
 * Rebuild a source version from its stored node.
 *
 * @param props (Props): the source version node.
 * @return (SourceVersion): the version.
 */
export function decodeSourceVersion(props: Props): SourceVersion {
  try {
    return {
      id: str(props.id),
      source_id: str(props.source_id),
      media_type: str(props.media_type),
      metadata: loadsStored(props, "metadata_json", {}, "object"),
      event_time: fromIso(props.event_time),
      created_at: date(props.created_at),
    };
  } catch (exc) {
    if (exc instanceof StoreError) throw exc;
    throw storedDataError(props);
  }
}
