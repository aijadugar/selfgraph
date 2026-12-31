import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { inconsistentSnapshot, StoreError, ValidationError } from "./errors.js";
import { evidenceId } from "./ids.js";
import { loadsStored } from "./internal/json.js";
import { isPlainObject, pyRepr } from "./internal/py.js";
import { fromIso } from "./internal/time.js";
import {
  L_CHUNK,
  L_CODE_INDEX,
  L_EDGE_KEY,
  L_ENTITY,
  L_ENTITY_KEY,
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
  preferenceStanceOf,
  R_HAS_PROFILE,
} from "./labels.js";
import type { DropNamespaceResult, Evidence } from "./models.js";
import * as ops from "./ops.js";
import type { EdgeRow, EdgeWrite, GraphPrimitives, NodeRow, Props } from "./protocols.js";
import { asSchema, type ParsedSchema } from "./schema.js";
import {
  count,
  decodeEntity,
  decodeEvidence,
  decodeSourceVersion,
  decodeTombstone,
  decodeTrace,
  encodeEvidenceProps,
  pyFloat,
  pyInt,
} from "./serde.js";
import { typeName } from "./validate.js";

const SNAPSHOT_VERSION = 1;
const MAX_COUNT = 1_000_000;
const DERIVED_LABELS = [L_WRITE_GENERATION, L_SOURCE_COUNT, L_CODE_INDEX];
const SNAPSHOT_LABELS = LABELS.filter(
  (label) => label !== L_EDGE_KEY && label !== L_ENTITY_KEY && !DERIVED_LABELS.includes(label),
);
const NODE_DECODERS: Readonly<Record<string, (props: Props) => unknown>> = {
  [L_ENTITY]: decodeEntity,
  [L_EVIDENCE]: decodeEvidence,
  [L_SCHEMA]: decodeSchema,
  [L_SOURCE_VERSION]: decodeSourceVersion,
  [L_TOMBSTONE]: decodeTombstone,
  [L_TRACE]: (props) => decodeTrace(props, []),
};
const isString = (value: unknown): value is string => typeof value === "string";
const isNumber = (value: unknown): boolean => typeof value === "number" || typeof value === "bigint";
const isRewrite = (value: unknown): boolean => {
  const { kind, id } = value as Record<string, unknown>;
  return ["relation", "preference", "decision"].includes(kind as string) && isString(id);
};
const jsonOf = (value: unknown, shape?: "object" | "array"): unknown => loadsStored({ value }, "value", null, shape);
const jsonIn = (value: unknown): unknown => (isString(value) ? JSON.parse(value) : null);
const holdsStrings = (value: unknown): boolean => Object.values(value as object).every(isString);
const FIELD_CHECKS = new Map(
  (
    [
      [
        "a string",
        isString,
        "type name text section title summary rationale status key kind cause reason note actor quote alignment " +
          "media_type source_id source_version chunk_id target_id merge_id merge_to retype_to survivor_id absorbed_id " +
          "relation_id subject_entity about_entity actor_entity outcome_entity from_entity to_entity replaced_by " +
          "invalidated_by certified_by sync_folder sync_path",
      ],
      ["a whole number", pyInt, "index DecisionStep.order seq revision"],
      ["a whole number", count, "source_count"],
      [`a whole number up to ${MAX_COUNT}`, (value) => count(value) <= MAX_COUNT, "source_entries rewrite_entries"],
      [`a whole number up to ${MAX_COUNT}`, (value) => pyInt(value) <= MAX_COUNT, "month"],
      ["a whole number", (value) => typeof value === "bigint" || Number.isInteger(value), "start_offset end_offset"],
      ["a finite number", (value) => Number.isFinite(pyFloat(value)), "relevance strength"],
      ["a number", isNumber, "confidence"],
      ["a number", (value) => pyFloat(value === "" ? 0 : value), "EntityMerge.confidence"],
      ["a list of numbers", (value) => Array.isArray(value) && value.filter((x) => x !== null).map(pyFloat), "vector"],
      ["a list of strings", (value) => Array.isArray(value) && value.every(isString), "aliases via"],
      [
        "an ISO 8601 date or time",
        fromIso,
        "created_at updated_at deleted_at event_time invalidated_at invalidated_known_at relevance_at certified_at " +
          "replaced_at reverted_at direct_at ended_at sourced_from",
      ],
      [
        "a JSON object",
        (value) => jsonOf(value, "object"),
        "properties_json metadata_json absorbed_json values_json source_aliases_json",
      ],
      ["the text of a JSON object", (value) => isPlainObject(jsonIn(value)), "applied_json undo_json"],
      ["a JSON array", (value) => jsonOf(value, "array"), "status_history_json certifications_json corrections_json"],
      [
        "a JSON array of objects",
        (value) => (jsonOf(value, "array") as unknown[]).every(isPlainObject),
        "versions_json replacements_json",
      ],
      ["the text of a JSON array", (value) => Array.isArray(jsonIn(value)), "history_json"],
      ["a JSON object of strings", (value) => holdsStrings(jsonOf(value, "object")), "external_ids_json ids"],
      [
        "a JSON array of strings",
        (value) => holdsStrings(jsonOf(value, "array")),
        "alternative_entities_json matched_json added_aliases_json replaced_aliases_json added_external_ids_json " +
          "added_properties_json",
      ],
      ["'source' or 'rewrite'", (value) => value === "source" || value === "rewrite", "EntityMergeEntry.kind"],
      ["a JSON string", (value) => isString(jsonOf(value)), "source.value_json"],
      ["a JSON object with a kind and an id", (value) => isRewrite(jsonOf(value, "object")), "rewrite.value_json"],
    ] satisfies [string, (value: unknown) => unknown, string][]
  ).flatMap(([holds, check, fields]) => fields.split(" ").map((field) => [field, { holds, check }] as const)),
);
const REQUIRED_FIELDS: Readonly<Record<string, readonly string[]>> = {
  [L_CHUNK]: ["index", "text"],
  [L_EVIDENCE]: ["target_id"],
  [L_MERGE]: ["survivor_id", "absorbed_id", "created_at"],
  [L_MERGE_ENTRY]: ["merge_id", "kind", "seq", "value_json"],
  [L_PROFILE]: ["subject_entity", "created_at"],
  [L_SCHEDULE]: ["ids"],
  [L_SOURCE]: ["source_id"],
  [L_STEP]: ["order", "relation_id", "from_entity", "to_entity"],
};

export interface SnapshotHeader {
  kind: "snapshot";
  version: number;
  namespace: string;
}

export interface SnapshotNode {
  kind: "node";
  label: string;
  props: Props;
}

export interface SnapshotEdge {
  kind: "edge";
  type: string;
  from_label: string;
  from_id: string;
  to_label: string;
  to_id: string;
  props: Props;
}

export interface SnapshotEnd {
  kind: "end";
  nodes: number;
  edges: number;
}

export type SnapshotRow = SnapshotHeader | SnapshotNode | SnapshotEdge | SnapshotEnd;

export interface SnapshotImport {
  nodes: number;
  edges: number;
}

/**
 * Drop the namespace from stored properties, so a snapshot restores into any namespace.
 *
 * @param props (Props): the stored properties.
 * @return (Props): the properties without ns.
 */
function local(props: Props): Props {
  const { ns: _ns, ...rest } = props;
  return rest;
}

/**
 * Read a namespace's snapshot rows from one committed state of the store.
 *
 * @param store (GraphPrimitives): the store.
 * @param ns (string): the namespace.
 * @param allowInconsistent (boolean): read without holding or isolating writers, on any store.
 * @return (SnapshotRow[]): the header row, node and edge rows, then the end row; throws StoreError with code inconsistent_snapshot before reading when the store cannot give one state and allowInconsistent is off.
 */
export async function exportRows(
  store: GraphPrimitives,
  ns: string,
  allowInconsistent: boolean,
): Promise<SnapshotRow[]> {
  if (allowInconsistent) return snapshotRows(store, ns);
  if (!store.readSnapshot || store.isolatesProcesses === false) throw inconsistentSnapshot(store.constructor.name);
  return store.readSnapshot((reader) => snapshotRows(reader, ns));
}

/**
 * Read every stored node and edge of a namespace, versions and timestamps included, as snapshot rows.
 *
 * @param reader (GraphPrimitives): the store.
 * @param ns (string): the namespace.
 * @return (SnapshotRow[]): the header row, nodes by label and id, edges by label pair, then the end row.
 */
export async function snapshotRows(reader: GraphPrimitives, ns: string): Promise<SnapshotRow[]> {
  const rows: SnapshotRow[] = [{ kind: "snapshot", version: SNAPSHOT_VERSION, namespace: ns }];
  const held: string[] = [];
  const labelsOf = new Map<string, Set<string>>();
  for (const label of SNAPSHOT_LABELS) {
    const nodes: Props[] = [];
    for await (const page of ops.scanNodes(reader, ns, label)) nodes.push(...page);
    if (nodes.length) held.push(label);
    for (const props of nodes) {
      const labels = labelsOf.get(props.id as string) ?? new Set<string>();
      labels.add(label);
      labelsOf.set(props.id as string, labels);
      rows.push({ kind: "node", label, props: local(props) });
    }
  }
  for (const from_label of held) {
    for (const row of await labelPairEdges(reader, ns, from_label, held, labelsOf)) rows.push(row);
  }
  const count = (kind: string) => rows.filter((row) => row.kind === kind).length;
  return [...rows, { kind: "end", nodes: count("node"), edges: count("edge") }];
}

interface StatedFacts {
  versions: Map<string, Props>;
  stamped: Map<string, string[]>;
  citing: Map<string, Set<string>>;
  facts: Map<string, { stamps: Set<string>; named: Set<string>; decision: boolean }>;
}

/**
 * Index the source versions, evidence, preferences, and decisions of a snapshot.
 *
 * @param rows (readonly SnapshotRow[]): a namespace's snapshot rows.
 * @return (StatedFacts): the versions by id, their ids by created_at, the versions citing each target, and each preference or decision with its created_at stamps and the entities it names.
 */
function statedFacts(rows: readonly SnapshotRow[]): StatedFacts {
  const versions = new Map<string, Props>();
  const stamped = new Map<string, string[]>();
  const citing = new Map<string, Set<string>>();
  const facts: StatedFacts["facts"] = new Map();
  for (const row of rows) {
    if (row.kind === "node") {
      const props = row.props;
      const id = props.id as string;
      const stamp = props.created_at as string;
      if (row.label === L_SOURCE_VERSION && props.source_id && stamp) {
        versions.set(id, props);
        stamped.set(stamp, [...(stamped.get(stamp) ?? []), id]);
      } else if (row.label === L_EVIDENCE) {
        const target = props.target_id as string;
        citing.set(target, (citing.get(target) ?? new Set()).add(props.source_version as string));
      } else if (row.label === L_TRACE) {
        const named = [props.actor_entity, props.outcome_entity].filter((e) => typeof e === "string");
        const stamps = [stamp, props.updated_at as string].filter((at) => at != null);
        facts.set(id, { stamps: new Set(stamps), named: new Set(named), decision: true });
      }
    } else if (row.kind === "edge" && row.from_label === L_PROFILE && preferenceStanceOf(row.type)) {
      const id = row.props.id as string;
      const named = new Set([row.props.subject_entity as string, row.to_id]);
      const fact = facts.get(id) ?? { stamps: new Set(), named, decision: false };
      fact.stamps.add(row.props.created_at as string);
      facts.set(id, fact);
    }
  }
  return { versions, stamped, citing, facts };
}

/**
 * Add the evidence 0.3.0 did not store for the preferences and decisions a source stated, so that editing or retiring
 * the source retires them.
 *
 * 0.3.0 stamped a source version and all it stated with one created_at, so a fact is matched to the one version with
 * its stamp, and to the current version of that source when it names the same entities. A preference that the current
 * version of another source may also state is left as it is. A decision is also recorded under each later
 * current version that names the same entities, so it stays until none of them may state it.
 *
 * @param rows (readonly SnapshotRow[]): a namespace's snapshot rows.
 * @return (SnapshotRow[]): the rows with the missing evidence rows, and the end row's count, added.
 */
export function withSourceEvidence(rows: readonly SnapshotRow[]): SnapshotRow[] {
  const { versions, stamped, citing, facts } = statedFacts(rows);
  const sourceOf = (version: string) => versions.get(version)!.source_id as string;
  const added: SnapshotNode[] = [];
  for (const [target, { stamps, named, decision }] of facts) {
    const held = citing.get(target) ?? new Set();
    const stating = [...stamps]
      .map((stamp) => stamped.get(stamp) ?? [])
      .filter((ids) => ids.length === 1 && !held.has(ids[0]!))
      .map((ids) => ids[0]!);
    if (!stating.length) continue;
    const sources = new Set(stating.map(sourceOf));
    const [first, ...rest] = [...named].map((id) => citing.get(id) ?? new Set<string>());
    let naming = [...(first ?? [])].filter(
      (v) => versions.has(v) && versions.get(v)!.replaced_by == null && !held.has(v) && rest.every((ids) => ids.has(v)),
    );
    if (decision) {
      const [stated] = [...stamps].sort();
      naming = naming.filter((v) => (versions.get(v)!.created_at as string) > stated!);
    } else if (naming.some((v) => !sources.has(sourceOf(v)))) continue;
    for (const version of [...new Set([...stating, ...naming])].sort()) {
      const evidence: Evidence = {
        source_id: sourceOf(version),
        source_version: version,
        chunk_id: null,
        quote: null,
        start_offset: null,
        end_offset: null,
        confidence: null,
        alignment: null,
      };
      const props = encodeEvidenceProps({ ns: "", id: evidenceId(target, evidence), target_id: target, evidence });
      const created_at = versions.get(version)!.created_at;
      added.push({ kind: "node", label: L_EVIDENCE, props: { ...local(props), created_at } });
    }
  }
  const end = rows.at(-1) as SnapshotEnd;
  return [...rows.slice(0, -1), ...added, { ...end, nodes: end.nodes + added.length }];
}

/**
 * Read the edges stored from one label, grouped by their target label.
 *
 * @param reader (GraphPrimitives): the store.
 * @param ns (string): the namespace.
 * @param from_label (string): the label edges are read from.
 * @param held (string[]): the labels holding nodes.
 * @param labelsOf (Map<string, Set<string>>): each node id and the labels holding it.
 * @return (Promise<SnapshotEdge[]>): the edges, by target label in held order.
 */
async function labelPairEdges(
  reader: GraphPrimitives,
  ns: string,
  from_label: string,
  held: string[],
  labelsOf: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<SnapshotEdge[]> {
  const edges = await ops.scan((skip, limit) => reader.matchEdges(ns, { from_label, skip, limit }));
  const byTo = new Map<string, typeof edges>();
  const refetch = new Set<string>();
  for (const edge of edges) {
    const candidates = labelsOf.get(edge.to_id);
    if (!candidates?.size) continue;
    if (candidates.size === 1) {
      const toLabel = [...candidates][0]!;
      const bucket = byTo.get(toLabel);
      if (bucket) bucket.push(edge);
      else byTo.set(toLabel, [edge]);
    } else {
      for (const label of candidates) refetch.add(label);
    }
  }
  const grouped: SnapshotEdge[] = [];
  for (const to_label of held) {
    const pairEdges = refetch.has(to_label)
      ? await ops.scan((skip, limit) => reader.matchEdges(ns, { from_label, to_label, skip, limit }))
      : (byTo.get(to_label) ?? []);
    for (const edge of pairEdges) {
      const { type, from_id, to_id } = edge;
      grouped.push({ kind: "edge", type, from_label, from_id, to_label, to_id, props: local(edge.props) });
    }
  }
  return grouped;
}

/**
 * Whether a snapshot row is a well-formed node or edge row.
 *
 * @param row (unknown): the row.
 * @return (boolean): true for a node or edge row.
 */
function validRow(row: unknown): boolean {
  if (!isPlainObject(row) || !isPlainObject(row.props)) return false;
  if (row.kind === "node") return SNAPSHOT_LABELS.includes(row.label as string) && typeof row.props.id === "string";
  return (
    row.kind === "edge" &&
    typeof row.type === "string" &&
    row.type !== "" &&
    SNAPSHOT_LABELS.includes(row.from_label as string) &&
    SNAPSHOT_LABELS.includes(row.to_label as string) &&
    typeof row.from_id === "string" &&
    typeof row.to_id === "string"
  );
}

/**
 * Decode a schema node.
 *
 * @param props (Props): the node's props.
 * @return (ParsedSchema | null): the schema, or null when the node holds no document.
 */
function decodeSchema(props: Props): ParsedSchema | null {
  return asSchema(loadsStored<ParsedSchema | null>(props, "schema_json", null, "object"));
}

/**
 * The schema a graph reads once the snapshot is restored.
 *
 * @param rows ((SnapshotNode | SnapshotEdge)[]): the node and edge rows from checkSnapshot.
 * @return (ParsedSchema | null): the schema, or null when the snapshot holds none.
 */
export function snapshotSchema(rows: (SnapshotNode | SnapshotEdge)[]): ParsedSchema | null {
  const held = rows.find((row) => row.kind === "node" && row.label === L_SCHEMA && row.props.id === L_SCHEMA);
  return held ? decodeSchema(held.props) : null;
}

/**
 * Name a node or edge row in an error message.
 *
 * @param row (SnapshotNode | SnapshotEdge): a node or edge row.
 * @return (string): its label or type, and its id.
 */
function rowName(row: SnapshotNode | SnapshotEdge): string {
  return `${row.kind === "node" ? `${row.label} node` : `${row.type} edge`} ${pyRepr(row.props.id)}`;
}

/**
 * Find the check of a stored field, which can mean another thing on another label or kind of merge entry.
 *
 * @param label (string): the node label, or "" for an edge.
 * @param props (Props): the stored properties.
 * @param name (string): the field.
 * @return ({ holds: string; check: (value: unknown) => unknown } | undefined): what the field holds and its check, or undefined when any value reads.
 */
function fieldCheck(label: string, props: Props, name: string) {
  const field = label === L_SCHEDULE && ops.SCHEDULE_MONTH.test(name) ? "month" : name;
  const scope = label === L_MERGE_ENTRY && field === "value_json" ? props.kind : label;
  return FIELD_CHECKS.get(`${scope}.${field}`) ?? FIELD_CHECKS.get(field);
}

/**
 * Check that each stored field of a node or edge row is one that reads take, which a store does not check.
 *
 * @param i (number): the row's index in the snapshot.
 * @param row (SnapshotNode | SnapshotEdge): a node or edge row.
 * @return (void): throws ValidationError naming the row and the field.
 */
function checkFields(i: number, row: SnapshotNode | SnapshotEdge): void {
  const label = row.kind === "node" ? row.label : "";
  const required = REQUIRED_FIELDS[label] ?? [];
  for (const field of [...required, ...Object.keys(row.props)]) {
    const value = row.props[field];
    const type = fieldCheck(label, row.props, field);
    if (type === undefined || (value == null && !required.includes(field))) continue;
    let fits = false;
    try {
      fits = value != null && type.check(value) !== false;
    } catch {}
    if (!fits) {
      throw new ValidationError(
        `snapshot row ${i} holds ${rowName(row)} whose ${field} is not ${type.holds}; nothing was written`,
        { field: "snapshot" },
      );
    }
  }
}

/**
 * The decoder a read applies to a node or edge row, or null for a row no typed read decodes.
 *
 * @param row (SnapshotNode | SnapshotEdge): a node or edge row.
 * @return (((row: SnapshotNode | SnapshotEdge) => unknown) | null): the decoder, given the row.
 */
function rowDecoder(row: SnapshotNode | SnapshotEdge): ((row: SnapshotNode | SnapshotEdge) => unknown) | null {
  if (row.kind === "node") {
    const decode = NODE_DECODERS[row.label];
    return decode ? (node) => decode(node.props) : null;
  }
  const type = row.type;
  if (row.from_label === L_ENTITY && row.to_label === L_ENTITY && ops.isRelationType(type)) {
    return (edge) => ops.relationOf(edge as unknown as EdgeRow);
  }
  if (row.from_label === L_PROFILE && preferenceStanceOf(type)) {
    return (edge) => ops.preferenceOf(edge as unknown as EdgeRow);
  }
  return null;
}

/**
 * Decode a node or edge row the way a read decodes it, so a malformed row fails before anything is written.
 *
 * @param i (number): the row's index in the snapshot.
 * @param row (SnapshotNode | SnapshotEdge): a node or edge row.
 * @return (void): throws ValidationError naming the row when a read would reject it.
 */
function checkDecodes(i: number, row: SnapshotNode | SnapshotEdge): void {
  try {
    rowDecoder(row)?.(row);
  } catch (err) {
    if (!(err instanceof StoreError || err instanceof ValidationError)) throw err;
    throw new ValidationError(
      `snapshot row ${i} holds a malformed ${rowName(row)} that reads would reject; nothing was written`,
      { field: "snapshot" },
    );
  }
}

/**
 * Check that the snapshot closes with an end row whose counts match its node and edge rows.
 *
 * @param rows (unknown[]): the rows, header first.
 * @return (void): throws ValidationError for a missing end row or a count that differs.
 */
function checkEnd(rows: unknown[]): void {
  const end = rows.length > 1 && isPlainObject(rows.at(-1)) ? (rows.at(-1) as Record<string, unknown>) : {};
  const [nodes, edges] = [end.nodes, end.edges];
  if (end.kind !== "end" || !Number.isInteger(nodes) || !Number.isInteger(edges)) {
    throw new ValidationError(
      "snapshot has no end row with kind 'end' and its node and edge counts, so it may be cut off; nothing was written",
      { field: "snapshot" },
    );
  }
  const kinds = rows.slice(1, -1).map((row) => (isPlainObject(row) ? row.kind : undefined));
  const [heldNodes, heldEdges] = ["node", "edge"].map((kind) => kinds.filter((k) => k === kind).length);
  if (nodes !== heldNodes || edges !== heldEdges) {
    throw new ValidationError(
      `snapshot end row counts ${nodes} nodes and ${edges} edges, but the snapshot holds ${heldNodes} nodes and ${heldEdges} edges, so it may be cut off; nothing was written`,
      { field: "snapshot" },
    );
  }
}

/**
 * Validate snapshot rows: a version 1 header, node rows, edge rows between those nodes, and a matching end row.
 *
 * @param rows (unknown): the rows, as exportSnapshot returns them.
 * @return ((SnapshotNode | SnapshotEdge)[]): the node and edge rows.
 */
export function checkSnapshot(rows: unknown): (SnapshotNode | SnapshotEdge)[] {
  if (!Array.isArray(rows)) {
    throw new ValidationError(`snapshot must be a list of rows, got ${typeName(rows)}`, { field: "snapshot" });
  }
  if (!rows.length) {
    throw new ValidationError(
      `snapshot is empty; it starts with a header row with kind 'snapshot' and version ${SNAPSHOT_VERSION}`,
      { field: "snapshot" },
    );
  }
  const head = isPlainObject(rows[0]) ? rows[0] : {};
  if (head.kind !== "snapshot") {
    throw new ValidationError(
      `snapshot row 0 is not a header; a snapshot starts with a row with kind 'snapshot' and version ${SNAPSHOT_VERSION}`,
      { field: "snapshot" },
    );
  }
  if (head.version !== SNAPSHOT_VERSION) {
    throw new ValidationError(
      `snapshot version ${pyRepr(head.version)} is not supported; this release reads version ${SNAPSHOT_VERSION}`,
      { field: "snapshot" },
    );
  }
  checkEnd(rows);
  rows.forEach((row, i) => {
    if (i > 0 && i < rows.length - 1 && !validRow(row)) {
      throw new ValidationError(`snapshot row ${i} is not a valid node or edge row`, { field: "snapshot" });
    }
  });
  const checked = rows.slice(1, -1) as (SnapshotNode | SnapshotEdge)[];
  const key = (label: unknown, id: unknown) => JSON.stringify([label, id]);
  const held = new Set<string>();
  checked.forEach((row, i) => {
    if (row.kind !== "node") return;
    if (held.has(key(row.label, row.props.id))) {
      throw new ValidationError(`snapshot row ${i + 1} repeats the ${row.label} node ${pyRepr(row.props.id)}`, {
        field: "snapshot",
      });
    }
    held.add(key(row.label, row.props.id));
  });
  checked.forEach((row, i) => {
    const ends =
      row.kind === "edge"
        ? [
            ["from", row.from_label, row.from_id],
            ["to", row.to_label, row.to_id],
          ]
        : [];
    for (const [end, label, id] of ends) {
      if (!held.has(key(label, id))) {
        throw new ValidationError(
          `snapshot row ${i + 1} is an edge whose ${end} node ${label} ${pyRepr(id)} is not a node row in the snapshot`,
          { field: "snapshot" },
        );
      }
    }
    checkFields(i + 1, row);
    checkDecodes(i + 1, row);
  });
  return checked;
}

/**
 * Whether a namespace holds any stored row other than its schema, deletion records included.
 *
 * @param runner (GraphPrimitives): the store.
 * @param ns (string): the namespace.
 * @return (Promise<boolean>): true when a snapshot could not restore into it.
 */
export async function holdsRows(runner: GraphPrimitives, ns: string): Promise<boolean> {
  for (const label of SNAPSHOT_LABELS) {
    if (label !== L_SCHEMA && (await runner.matchNodes(ns, label, { limit: 1 })).length) return true;
  }
  return false;
}

/** Ignore top-level null properties, which native Cypher removes on write. */
function fingerprint(...parts: unknown[]): string {
  const props = parts.pop() as Props;
  parts.push(Object.fromEntries(Object.entries(props).filter(([, value]) => value !== null)));
  const value = JSON.stringify(parts, (_, item) =>
    isPlainObject(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
  return createHash("sha256").update(value).digest("hex");
}

/** Track attempted batches and match only persisted rows during rollback. */
export class ImportReceipt {
  readonly nodes = new Set<string>();
  readonly edges = new Set<string>();

  /** Record a pending node batch. */
  recordNodes(label: string, rows: NodeRow[]): void {
    for (const [, props] of rows) this.nodes.add(fingerprint(label, local(props)));
  }

  /** Record a pending edge batch. */
  recordEdges(from: string, to: string, rows: EdgeWrite[]): void {
    for (const [type, src, dst, props] of rows) {
      this.edges.add(fingerprint(from, to, type, src, dst, local(props)));
    }
  }

  /** Remove unchanged imported rows without detaching another writer's edges. */
  async undo(tx: GraphPrimitives, ns: string): Promise<void> {
    if (!this.nodes.size) return;
    const nodes = new Map<string, string>();
    const protectedIds = new Set<string>();
    const imported: SnapshotEdge[] = [];
    for (const row of await snapshotRows(tx, ns)) {
      if (row.kind === "node" && this.nodes.has(fingerprint(row.label, row.props))) {
        nodes.set(row.props.id as string, row.label);
      } else if (row.kind === "edge") {
        const key = fingerprint(row.from_label, row.to_label, row.type, row.from_id, row.to_id, row.props);
        if (!this.edges.has(key)) {
          protectedIds.add(row.from_id);
          protectedIds.add(row.to_id);
        } else {
          imported.push(row);
        }
      }
    }
    if (!nodes.size && !imported.length) return;
    for (const edge of imported) {
      const { id, revision } = edge.props;
      if (edge.type === R_HAS_PROFILE && (protectedIds.has(edge.to_id) || !nodes.has(edge.to_id))) {
        protectedIds.add(edge.from_id);
      } else if (typeof id === "string" && typeof revision === "number") {
        await tx.deleteEdges(ns, id, [revision]);
      }
    }
    for (const id of protectedIds) nodes.delete(id);
    await this.deleteNodes(tx, ns, nodes);
    await ops.bumpWriteGeneration(tx, ns);
  }

  /** Group unchanged nodes by label for deletion. */
  private async deleteNodes(tx: GraphPrimitives, ns: string, nodes: Map<string, string>): Promise<void> {
    const batches = new Map<string, string[]>();
    for (const [id, label] of nodes) {
      if (!batches.has(label)) batches.set(label, []);
      batches.get(label)!.push(id);
    }
    for (const [label, ids] of batches) await tx.deleteNodes(ns, label, ids);
  }
}

export const migrationReceipt = new AsyncLocalStorage<ImportReceipt>();

/**
 * Write checked snapshot rows into an empty namespace as stored, keeping a schema the namespace already stores.
 *
 * @param runner (GraphPrimitives): the store, inside a transaction.
 * @param ns (string): the namespace to restore into.
 * @param rows ((SnapshotNode | SnapshotEdge)[]): node and edge rows from checkSnapshot.
 * @return (SnapshotImport): the nodes and edges written.
 */
export async function restoreRows(
  runner: GraphPrimitives,
  ns: string,
  rows: (SnapshotNode | SnapshotEdge)[],
): Promise<SnapshotImport> {
  if (await holdsRows(runner, ns)) {
    throw new ValidationError(
      `cannot import a snapshot into namespace ${pyRepr(ns)}: it already holds data; import into another namespace ` +
        "(--namespace in the CLI), pass replace to swap its data (--replace), or drop it with drop-namespace first",
      { field: "namespace" },
    );
  }
  const nodes = new Map<string, { label: string; extra: string | null; rows: NodeRow[] }>();
  const edges = new Map<string, { from: string; to: string; rows: EdgeWrite[] }>();
  const keepStored = (await runner.getNode(ns, L_SCHEMA, L_SCHEMA)) !== null;
  for (const row of rows) {
    if (keepStored && row.kind === "node" && row.label === L_SCHEMA) continue;
    const props: Props = { ...row.props, ns };
    if (row.kind === "node") {
      const label = row.label;
      const extra = label === L_ENTITY ? ((props.type as string | undefined) ?? null) : null;
      const key = JSON.stringify([label, extra]);
      if (!nodes.has(key)) nodes.set(key, { label, extra, rows: [] });
      nodes.get(key)!.rows.push([props.id as string, props]);
    } else {
      const [from, to] = [row.from_label, row.to_label];
      const key = JSON.stringify([from, to]);
      if (!edges.has(key)) edges.set(key, { from, to, rows: [] });
      edges.get(key)!.rows.push([row.type, row.from_id, row.to_id, props]);
    }
  }
  for (const group of nodes.values()) ops.precheckNodes(runner, ns, group.label, group.rows);
  for (const group of edges.values()) ops.precheckEdges(runner, ns, group.from, group.to, group.rows);
  const receipt = migrationReceipt.getStore();
  for (const group of nodes.values()) {
    receipt?.recordNodes(group.label, group.rows);
    await runner.upsertNodes(ns, group.label, group.rows, { extra_label: group.extra });
  }
  for (const group of edges.values()) {
    receipt?.recordEdges(group.from, group.to, group.rows);
    await runner.createEdges(ns, group.from, group.to, group.rows);
  }
  const count = (groups: Map<string, { rows: unknown[] }>) =>
    [...groups.values()].reduce((n, g) => n + g.rows.length, 0);
  return { nodes: count(nodes), edges: count(edges) };
}

/** Count current and historical edges for a namespace drop. */
async function dropEdgeCounts(runner: GraphPrimitives, ns: string): Promise<Record<string, number>> {
  const edges: Record<string, number> = {};
  const versions = await runner.countEdgeVersionsInNs(ns);
  for (const [from, to, current, count] of versions) {
    if (to !== L_ENTITY || (from !== L_ENTITY && from !== L_PROFILE)) continue;
    const name = from === L_ENTITY ? "relation" : "preference";
    const key = current ? `${name}s` : `${name}_history`;
    edges[key] = (edges[key] ?? 0) + count;
  }
  return edges;
}

/**
 * Delete every stored node of a namespace with its edges, history, tombstones, and stored schema included.
 *
 * @param runner (GraphPrimitives): the store, inside a transaction unless dryRun.
 * @param ns (string): the namespace to drop.
 * @param dryRun (boolean): count what a drop would delete and write nothing.
 * @return (Omit<DropNamespaceResult, "namespace">): the nodes deleted, the counts by kind, and whether a stored schema was deleted.
 */
export async function dropRows(
  runner: GraphPrimitives,
  ns: string,
  dryRun = false,
): Promise<Omit<DropNamespaceResult, "namespace">> {
  const edges = await dropEdgeCounts(runner, ns);
  let held = new Map<string, number>();
  if (dryRun) {
    for (const label of SNAPSHOT_LABELS) held.set(label, await runner.countNodesInNs(ns, label));
  } else if (runner.deleteNamespaceNodes) {
    held = await runner.deleteNamespaceNodes(ns, [...DERIVED_LABELS, ...SNAPSHOT_LABELS]);
    for (const label of DERIVED_LABELS) held.delete(label);
  } else {
    for (const label of DERIVED_LABELS) await runner.deleteNodesBy(ns, label, {});
    for (const label of SNAPSHOT_LABELS) held.set(label, await runner.deleteNodesBy(ns, label, {}));
  }
  const count = (label: string) => held.get(label) ?? 0;
  return {
    dry_run: dryRun,
    nodes: [...held.values()].reduce((n, c) => n + c, 0),
    entities: count(L_ENTITY),
    relations: edges.relations ?? 0,
    relation_history: edges.relation_history ?? 0,
    preferences: edges.preferences ?? 0,
    preference_history: edges.preference_history ?? 0,
    decisions: count(L_TRACE),
    sources: count(L_SOURCE),
    source_versions: count(L_SOURCE_VERSION),
    passages: count(L_CHUNK),
    tombstones: count(L_TOMBSTONE),
    has_schema: count(L_SCHEMA) > 0,
  };
}
