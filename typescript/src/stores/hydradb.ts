import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";

import { blake2b } from "@noble/hashes/blake2.js";
import type { Driver, Session } from "neo4j-driver";

import {
  errorMessage,
  maskUri,
  OTHER_ENGINE_HINT,
  SelfGraphError,
  StoreError,
  TOKEN_HINT,
  TransientError,
  ValidationError,
} from "../errors.js";
import type { CypherLimits } from "../internal/cypherGuard.js";
import { comparePy, pyJsonDumps, pyRepr, pyStr, utf8 } from "../internal/py.js";
import { sleep } from "../internal/time.js";
import { L_ENTITY, L_EVIDENCE, L_MERGE, LABELS } from "../labels.js";
import { type CypherResult, type CypherRow, type JsonValue, SecretStr } from "../models.js";
import { batches } from "../ops.js";
import {
  type CountEdgesOptions,
  DEFAULT_MATCH_LIMIT,
  type EdgeRow,
  type EdgeWrite,
  type GraphPrimitives,
  type GraphStore,
  type MatchEdgesOptions,
  type MatchNodesOptions,
  type NodeRow,
  type Props,
  type StorePlan,
  type UpsertNodeOptions,
} from "../protocols.js";
import { lookupKeys } from "../resolution.js";
import { decodeEntity } from "../serde.js";
import { checkOptions, hasSurrogate, requireArgStr } from "../validate.js";
import {
  BOLT_KEYS,
  type BoltStoreOptions,
  boltFailure,
  confirmLost,
  errorCode,
  hiddenDriver,
  queryError,
  recordsToResult,
  toBoltParams,
} from "./bolt.js";
import {
  AutoCommitStore,
  checkReadTimeout,
  closeLease,
  leaseFor,
  noReply,
  quoteLabel,
  READ_TIMEOUT,
  requireIdentifier,
  requireKeys,
  sortedEntries,
  toCount,
  whereAfter,
  within,
  withLease,
} from "./cypherPrimitives.js";
import { docs, edgeRow, firstDoc, mergedCurrentEdge } from "./docRows.js";
import { type PlanOps, renderPlan } from "./plans.js";

const EDGE = "RELATES";
const KEY = "_SgEntityKey";
const SEEK_BATCH = 256;
const PROP_IN_KEYS = 512;
const PROP_IN_BATCH = 170;
const PARALLEL = 32;
const SEEK_CHUNK = 32;
const queues = new AsyncLocalStorage<readonly WriteQueue[]>();
const HANDSHAKE_PAUSE_MS = 25;
const HANDSHAKE_MAX_PAUSE_MS = 1_000;
const MIN_VERSION = [0, 6, 0] as const;
const WRITE_LEASE_MS = 10_000;
const WRITE_WAIT_MS = 5_000;
const LEASE_READ = "MATCH (n:_SgWriteLock {id: $id}) RETURN n.fence AS fence, n.holder AS holder";
const LEASE_WRITE =
  "UNWIND $rows AS row MERGE (n {id: row.id}) SET n:_SgWriteLock, n.fence = row.fence, n.holder = row.holder, " +
  "n.__hydradb_update_if_newer_by = row.fence";
const INIT_WRITE = "UNWIND $rows AS row MERGE (n {id: row.id}) SET n:_SgInit";
const WRITES = /\b(?:CREATE|MERGE|SET|DELETE|REMOVE)\b/;
const SERVER_VERSION =
  /(?:^| )SlateDBGraph\/(([0-9]{1,9})\.([0-9]{1,9})\.([0-9]{1,9})(-[0-9A-Za-z.-]+)?)(?:\+[0-9A-Za-z.-]+)?$/;

const MAX_MESSAGE_BYTES = 2 * 1024 * 1024;
export const MAX_WRITE_BYTES = MAX_MESSAGE_BYTES - 64 * 1024;
const WRITE_BATCH = 1000;
const DELETE_BATCH = 1024;
const COUNT_PAGE = 4096;
const DROP_LABEL_BATCH = 4;
const TRANSIENT_MARKERS = ["snapshot", "epoch", "transient", "serializ", "conflict", "lock"];
const OTHER_ENGINE_MARKERS = [
  "protocol version",
  "unsupported protocol",
  "neo.clienterror.database.databasenotfound",
  "memgraph",
];

/**
 * The bytes a row adds to a HydraDB write: its column names, its strings, and 9 for each other value.
 *
 * @param row (Props): the column names and values about to be written.
 * @return (number): the size in bytes.
 */
function writeSize(row: Props): number {
  let size = 0;
  for (const [key, value] of Object.entries(row)) {
    if (hasSurrogate(key) || (typeof value === "string" && hasSurrogate(value))) {
      throw new StoreError(`HydraDB write field ${pyRepr(key)} cannot contain unpaired surrogate characters`, {
        code: "invalid_argument",
        field: key,
      });
    }
    size += utf8(key).length + (typeof value === "string" ? utf8(value).length : 9);
  }
  return size;
}

/**
 * Reject a write that would not fit in one HydraDB Bolt message.
 *
 * @param row (Props): the column names and values about to be written.
 */
function guardSizes(row: Props): void {
  const size = writeSize(row);
  if (size <= MAX_WRITE_BYTES) return;
  throw new StoreError(
    `HydraDB rejects this write at ${size} bytes; a node or edge row goes in one Bolt message, which HydraDB ` +
      `caps at ${MAX_MESSAGE_BYTES} bytes, so a row may take at most ${MAX_WRITE_BYTES}`,
    { code: "write_too_large" },
  );
}

const replied = new WeakSet<object>();

function isSplitHandshake(exc: unknown): boolean {
  return (
    exc instanceof RangeError &&
    errorCode(exc) === "ERR_OUT_OF_RANGE" &&
    !replied.has(exc) &&
    /handshake/i.test(exc.stack ?? "")
  );
}

/**
 * Run an operation, retrying it with jittered exponential backoff while it fails on a split Bolt handshake reply; the caller's read timeout bounds it.
 *
 * @param op (() => Promise<T>): the operation; it must open a fresh connection or session on each call.
 * @return (T): the operation's result.
 */
async function withHandshakeRetry<T>(op: () => Promise<T>): Promise<T> {
  for (let pause = HANDSHAKE_PAUSE_MS; ; pause = Math.min(pause * 2, HANDSHAKE_MAX_PAUSE_MS)) {
    try {
      return await op();
    } catch (exc) {
      if (!isSplitHandshake(exc)) throw exc;
      await sleep(Math.random() * pause);
    }
  }
}

/**
 * A stable non-negative 63-bit surrogate key for a string node id, as a bigint (it exceeds Number.MAX_SAFE_INTEGER).
 *
 * @param ns (string): the namespace.
 * @param sid (string): the string id.
 * @return (bigint): the surrogate key.
 */
export function surrogateKey(ns: string, sid: string): bigint {
  const digest = blake2b(utf8(`${ns}\x00${sid}`), { dkLen: 8 });
  let n = 0n;
  for (const byte of digest) n = (n << 8n) | BigInt(byte);
  return n >> 1n;
}

const LABEL_KEY = /^[A-Za-z0-9_.-]+$/;

/**
 * The label as HydraDB can store it, or null when the engine rejects it as a label key.
 *
 * @param label (string | null | undefined): the label to add or remove, such as an entity type.
 * @return (string | null): the label, or null when it is missing or not a valid HydraDB label key.
 */
function engineLabel(label: string | null | undefined): string | null {
  return label != null && LABEL_KEY.test(label) ? label : null;
}

/**
 * The string property holding a node's id for one label in one namespace, which id-ordered reads walk.
 *
 * The engine walks a property's index in value order and stops once the page is full, not at the end of a prefix,
 * so a property shared by every namespace would make a namespace's last page read the nodes of every namespace
 * sorting after it.
 *
 * @param ns (string): the namespace.
 * @param label (string): the node label.
 * @return (string): the property name.
 */
function sortKey(ns: string, label: string): string {
  return `k_${label}_${surrogateKey(ns, label)}`;
}

/**
 * The string property holding an edge version's list order for one source label in one namespace.
 *
 * @param ns (string): the namespace.
 * @param fromLabel (string): the source node label.
 * @return (string): the property name.
 */
function edgeSortKey(ns: string, fromLabel: string): string {
  return `k_${EDGE}_${fromLabel}_${surrogateKey(ns, EDGE + fromLabel)}`;
}

/**
 * Encode an edge version's id, revision, endpoints and type as one string that sorts in the order lists return.
 *
 * @param sid (unknown): the stored relation id, or null, which sorts last.
 * @param revision (unknown): the revision, or null, which sorts last among one id's versions.
 * @param fromId (string): the source node id.
 * @param toId (string): the destination node id.
 * @param type (string): the edge type.
 * @return (string): the sort key.
 */
function edgeOrder(sid: unknown, revision: unknown, fromId: string, toId: string, type: string): string {
  const rev = typeof revision === "bigint" ? Number(revision) : revision;
  const whole = typeof rev === "number" && Number.isInteger(rev) && rev >= 0 && rev < 1e12;
  return [
    sid == null ? "\u{10ffff}" : String(sid),
    whole ? String(rev).padStart(12, "0") : "z",
    fromId,
    toId,
    type,
  ].join("\u0000");
}

/**
 * Whether an edge read pages a namespace in id order with no endpoint or property filter, which the sort key serves.
 *
 * @param options (MatchEdgesOptions): the read's filters.
 * @return (boolean): true when no endpoint is anchored and no equality filter is given.
 */
function walksSortKey(options: MatchEdgesOptions): boolean {
  const { from_id, to_id, from_in, to_in, equals } = options;
  const unanchored = from_id == null && to_id == null && from_in == null && to_in == null;
  return unanchored && (equals == null || Object.keys(equals).length === 0);
}

function scalars(props: Props): Props {
  const out: Props = {};
  for (const [k, v] of Object.entries(props)) {
    if (k === "id" || k === "ns" || k.endsWith("_json")) continue;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[k] = v;
  }
  return out;
}

/**
 * The properties set to null, whose stored columns must be removed since the engine cannot write a null.
 *
 * @param props (Props): the encoded properties about to be written.
 * @return (string[]): the cleared property names, sorted.
 */
function unset(props: Props): string[] {
  return Object.keys(props)
    .filter((k) => props[k] == null && k !== "id" && k !== "ns")
    .sort();
}

const removes = (alias: string, keys: readonly string[]): string =>
  keys.map((k) => `${alias}.\`${requireIdentifier(k)}\``).join(", ");

const docOf = (value: unknown): string => pyJsonDumps(value, { default: pyStr });

/**
 * An equality the engine applies as a filter rather than an index seek, for broad keys such as the namespace.
 *
 * @param alias (string): the node or relationship variable.
 * @param key (string): the property.
 * @param param (string): the parameter name.
 * @return (string): the predicate.
 */
const same = (alias: string, key: string, param: string): string =>
  `NOT ${alias}.\`${requireIdentifier(key)}\` <> $${param}`;

const PLAN_OPS: PlanOps = { in: (column, param) => `NOT (NOT ${column} IN ${param})` };

const planColumn = (alias: string, field: string): string =>
  `${alias}.\`${field === "id" ? "sid" : alias === "r" && field === "type" ? "etype" : field}\``;

/**
 * Pick the edge column an unanchored match seeds its source vertices on.
 *
 * @param fromLabel (string): the source node label.
 * @param type (string | null | undefined): the requested edge type.
 * @param equals (Props | null | undefined): the equality filters.
 * @return ([string, unknown] | undefined): the column and value to seek, preferring a scalar equals entry (an
 *   `*_entity` one first, since a value such as a preference key can match more edges than a seek keeps), then the
 *   edge type, then a non-Entity source label; undefined falls back to a namespace scan.
 */
const edgeSeek = (
  fromLabel: string,
  type: string | null | undefined,
  equals: Props | null | undefined,
): [string, unknown] | undefined => {
  const entries = sortedEntries(equals).sort(
    ([a], [b]) => Number(!a.endsWith("_entity")) - Number(!b.endsWith("_entity")),
  );
  for (const [key, value] of entries) {
    if (key !== "ns" && ["string", "number", "boolean"].includes(typeof value)) return [key, value];
  }
  if (type != null) return ["etype", type];
  if (fromLabel !== "Entity") return ["fl", fromLabel];
  return undefined;
};

/**
 * The distinct values of a property list, in order.
 *
 * @param values (Iterable<unknown>): the values to deduplicate.
 * @return (unknown[]): the first occurrence of each value, in order.
 */
function uniqueValues(values: Iterable<unknown>): unknown[] {
  const seen = new Set<unknown>();
  const out: unknown[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/**
 * The encoded index keys an IN list costs: 1 for strings and booleans, 3 per number, 4 for zero.
 *
 * @param values (readonly unknown[]): the IN list values.
 * @return (number): the encoded key count.
 */
function propInCost(values: readonly unknown[]): number {
  let total = 0;
  for (const value of values) {
    if (typeof value === "string" || typeof value === "boolean") total += 1;
    else if (value === 0 || value === 0n) total += 4;
    else total += 3;
  }
  return total;
}

/**
 * Seek each surrogate id of a list parameter, which HydraDB plans as an id lookup where `id IN` scans every vertex.
 *
 * @param alias (string): the node variable.
 * @param label (string | null): the node label, or null for any.
 * @param param (string): the parameter holding the distinct ids.
 * @return (string): the UNWIND and the start of its MATCH, open after the node pattern.
 */
const seek = (alias: string, label: string | null, param: string): string =>
  `UNWIND $${param} AS __${alias} MATCH (${alias}${label === null ? "" : `:${label}`} {id: __${alias}})`;

/**
 * Sort rows as the engine's ascending ORDER BY on some columns does, with nulls last.
 *
 * @param rows (CypherRow[]): the rows.
 * @param columns (readonly string[]): the columns to order by, in turn.
 * @return (CypherRow[]): the rows in order.
 */
function inOrder(rows: CypherRow[], columns: readonly string[]): CypherRow[] {
  const compare = (x: unknown, y: unknown): number => {
    if (x == null || y == null) return Number(x == null) - Number(y == null);
    if (typeof x === "string" && typeof y === "string") return comparePy(x, y);
    return x < y ? -1 : x > y ? 1 : 0;
  };
  return [...rows].sort((a, b) => {
    for (const column of columns) {
      const order = compare(a[column], b[column]);
      if (order) return order;
    }
    return 0;
  });
}

const BY_SID = `MATCH ()-[r:${EDGE} {sid: $sid}]->() WHERE ${same("r", "ns", "ns")}`;
const DELETE_BY_ID = "UNWIND $rows AS row MATCH (n {id: row.id}) DETACH DELETE n";
const SET_BY_SID = `UNWIND $rows AS row MATCH ()-[r:${EDGE} {sid: row.sid}]->() WHERE ${same("r", "ns", "ns")}`;

/**
 * A node pattern carrying the equality filters in its property map, so the engine seeks on them.
 *
 * @param alias (string): the node variable.
 * @param label (string): the node label.
 * @param equals (Props | null | undefined): property name to required value.
 * @param params (Props): the parameters to extend.
 * @return (string): the pattern body, for example "n:Entity {`type`: $eq0}".
 */
function keyed(alias: string, label: string, equals: Props | null | undefined, params: Props): string {
  const entries = sortedEntries(equals).map(([key, value], i) => {
    params[`eq${i}`] = value;
    return `\`${requireIdentifier(key)}\`: $eq${i}`;
  });
  return entries.length ? `${alias}:${label} {${entries.join(", ")}}` : `${alias}:${label}`;
}

/**
 * The row a node upsert writes.
 *
 * @param ns (string): the namespace.
 * @param label (string): the node label.
 * @param id (string): the node id.
 * @param props (Props): the encoded node properties.
 * @return (Props): the row, with its surrogate id, sort key, document, and scalar columns.
 */
function nodeWriteRow(ns: string, label: string, id: string, props: Props): Props {
  return {
    id: surrogateKey(ns, id),
    sid: id,
    ns,
    label,
    [sortKey(ns, label)]: id,
    doc: docOf(props),
    ...scalars(props),
  };
}

/**
 * The surrogate id an edge write creates, derivable from its stored identity columns.
 *
 * @param ns (string): namespace.
 * @param fromId (string): the source node id.
 * @param type (string): the edge type.
 * @param toId (string): the destination node id.
 * @param sid (unknown): the stored relation id, or null/undefined for unversioned edges.
 * @param revision (unknown): the stored revision, or null/undefined for unversioned edges.
 * @return (bigint): the edge's surrogate id.
 */
function edgeId(ns: string, fromId: string, type: string, toId: string, sid: unknown, revision: unknown): bigint {
  return surrogateKey(ns, `${fromId}|${type}|${toId}|${pyStr(sid ?? null)}|${pyStr(revision ?? null)}`);
}

/**
 * The row an edge write creates.
 *
 * @param ns (string): the namespace.
 * @param type (string): the edge type.
 * @param fromLabel (string): the source node label.
 * @param fromId (string): the source node id.
 * @param toLabel (string): the destination node label.
 * @param toId (string): the destination node id.
 * @param props (Props): the encoded edge properties.
 * @return (Props): the row, with its endpoints, surrogate id, document, and scalar columns.
 */
function edgeWriteRow(
  ns: string,
  type: string,
  fromLabel: string,
  fromId: string,
  toLabel: string,
  toId: string,
  props: Props,
): Props {
  const sid = props.id;
  const row: Props = {
    f: surrogateKey(ns, fromId),
    t: surrogateKey(ns, toId),
    fa: fromId,
    tb: toId,
    fl: fromLabel,
    tl: toLabel,
    id: edgeId(ns, fromId, type, toId, sid, props.revision),
    ns,
    etype: type,
    [edgeSortKey(ns, fromLabel)]: edgeOrder(sid, props.revision, fromId, toId, type),
    doc: docOf(props),
  };
  if (sid != null) row.sid = sid;
  Object.assign(row, scalars(props));
  return row;
}

/**
 * Group write rows by column set into batches, since an UNWIND write needs every row to carry the same fields.
 *
 * @param rows (Props[]): the rows to group.
 * @return (Props[][]): batches sharing one column set, each at most WRITE_BATCH rows and MAX_WRITE_BYTES bytes, in first-seen order.
 */
function byColumns(rows: Props[]): Props[][] {
  const groups = new Map<string, Props[]>();
  for (const row of rows) {
    const key = Object.keys(row).sort().join("\x00");
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  const out: Props[][] = [];
  for (const group of groups.values()) {
    let batch: Props[] = [];
    let size = 0;
    for (const row of group) {
      const rowSize = writeSize(row);
      if (batch.length && (batch.length === WRITE_BATCH || size + rowSize > MAX_WRITE_BYTES)) {
        out.push(batch);
        batch = [];
        size = 0;
      }
      batch.push(row);
      size += rowSize;
    }
    out.push(batch);
  }
  return out;
}

const sets = (alias: string, row: Props, skip: readonly string[]): string =>
  Object.keys(row)
    .sort()
    .filter((k) => !skip.includes(k))
    .map((k) => {
      const c = requireIdentifier(k);
      return `${alias}.\`${c}\` = row.\`${c}\``;
    })
    .join(", ");

/**
 * The match keys a stored entity is indexed under.
 *
 * @param props (Props): the entity's encoded properties.
 * @return (Set<string>): the keys.
 */
function keysOf(props: Props): Set<string> {
  const ent = decodeEntity(props);
  return lookupKeys(ent.id, ent.name, ent.aliases, ent.external_ids);
}

/**
 * The key index rows of some entities, one per entity and match key, keyed so a rewrite merges in place.
 *
 * @param ns (string): the namespace.
 * @param rows (Iterable<NodeRow>): (entity id, encoded entity properties) pairs.
 * @return (Props[]): the key rows, each with its own id, the hashed key, the entity's surrogate id, and ns.
 */
function keyRows(ns: string, rows: Iterable<NodeRow>): Props[] {
  const out: Props[] = [];
  for (const [id, props] of rows) {
    for (const key of [...keysOf(props)].sort(comparePy)) {
      out.push({
        id: surrogateKey(ns, `\x00key\x00${key}\x00${id}`),
        key: surrogateKey(ns, key),
        eid: surrogateKey(ns, id),
        ns,
      });
    }
  }
  return out;
}

/**
 * The key an edge id's versions are tracked under, so they are written in order and reads by edge id wait.
 *
 * @param ns (string): the namespace.
 * @param sid (string): the edge id.
 * @return (bigint): the key.
 */
const sidKey = (ns: string, sid: string): bigint => surrogateKey(ns, `\x00sid\x00${sid}`);

/**
 * The key a queued node write is tracked under for reads of every node of its label.
 *
 * @param label (string): the node label.
 * @return (bigint): the key.
 */
const labelKey = (label: string): bigint => surrogateKey("", `\x00label\x00${label}`);

/**
 * Read the rows of a grouped count into a count per namespace.
 *
 * @param rows (CypherResult["rows"]): rows with an ns column and a c count.
 * @return (Map<string, number>): the count per namespace.
 */
function perNamespace(rows: CypherResult["rows"]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { ns, c } of rows) if (ns != null) counts.set(ns as string, Number(c));
  return counts;
}

const compareKeys = (a: unknown, b: unknown): number => {
  const [x, y] = [BigInt(a as bigint), BigInt(b as bigint)];
  return x < y ? -1 : x > y ? 1 : 0;
};

interface QueuedWrite {
  query: string;
  params: Record<string, unknown>;
  writes: ReadonlySet<bigint>;
  needs: ReadonlySet<bigint>;
}

/**
 * Whether a drain failure must stop further queued writes from being sent.
 * @param exc (unknown): the failure to inspect.
 * @return (boolean): true for a read timeout or a lost write lease.
 */
const stopsDrain = (exc: unknown): boolean =>
  exc !== null && (noReply(exc) || (exc instanceof StoreError && exc.code === "write_conflict"));

class WriteQueue {
  queued: QueuedWrite[] = [];
  readonly dirty = new Set<bigint>();
  readonly retiring = new Set<bigint>();
  readonly pendingNodes = new Set<string>();
  failure: unknown = null;
  draining: Promise<void> | null = null;

  constructor(public store: HydraDBStore | undefined) {}
}

const overlap = (a: ReadonlySet<bigint>, b: ReadonlySet<bigint>): boolean => [...a].some((x) => b.has(x));

const LEASE_ID = surrogateKey("", "selfgraph:write-lock");
const INIT_ID = surrogateKey("", "selfgraph:init");

interface Lease {
  fence: number;
  holder: string;
}

export type HydraDBStoreOptions = BoltStoreOptions & {
  tenant?: string | null | undefined;
  sub_tenant?: string | null | undefined;
  read_timeout?: number | null | undefined;
};

const MAX_DATABASE_BYTES = 255;

/**
 * Encode one tenant id as HydraDB spells it in a scoped database name.
 *
 * @param value (string): the tenant or sub-tenant id.
 * @param field (string): the option that holds it, named in the error.
 * @return (string): the id as URL-safe base64 without padding.
 */
function scopeSegment(value: string, field: string): string {
  const control = (ch: string): boolean => {
    const code = ch.codePointAt(0) ?? 0;
    return code < 0x20 || (code >= 0x7f && code <= 0x9f) || (code >= 0xd800 && code <= 0xdfff);
  };
  if (!value || [...value].some(control)) {
    throw new ValidationError(
      `HydraDB ${field} must be a nonempty string with no control characters or lone surrogates`,
      {
        code: "invalid_setting",
        field,
      },
    );
  }
  return Buffer.from(value, "utf8").toString("base64url");
}

/**
 * Check the tenant settings and name the database a HydraDB store connects to, without opening a driver.
 *
 * @param database (string | null | undefined): the base database; null for "default".
 * @param tenant (string | null | undefined): the tenant that scopes it, or null for no scope.
 * @param sub_tenant (string | null | undefined): the sub-tenant within the tenant, or null.
 * @return (string | null | undefined): the scoped database name with a tenant, else the database as given.
 */
export function tenantDatabase(
  database: string | null | undefined,
  tenant: string | null | undefined,
  sub_tenant: string | null | undefined,
): string | null | undefined {
  if (sub_tenant && !tenant)
    throw new ValidationError("HydraDB sub_tenant needs a tenant", { code: "invalid_setting", field: "sub_tenant" });
  return tenant != null ? scopedDatabase(tenant, sub_tenant, database) : database;
}

/**
 * Build the Bolt database name of a HydraDB tenant scope, `{base}.scope1.{tenant}.{sub_tenant}`.
 *
 * @param tenant (string): the tenant id.
 * @param sub_tenant (string | null): the sub-tenant id; null or empty for none.
 * @param base (string | null): the base database; null for "default".
 * @return (string): the scoped database name.
 */
export function scopedDatabase(tenant: string, sub_tenant?: string | null, base?: string | null): string {
  const sub = sub_tenant ? scopeSegment(sub_tenant, "sub_tenant") : "_";
  const name = `${base || "default"}.scope1.${scopeSegment(tenant, "tenant")}.${sub}`;
  const size = utf8(name).length;
  if (size > MAX_DATABASE_BYTES) {
    throw new ValidationError(
      `HydraDB scoped database name is ${size} bytes, over the ${MAX_DATABASE_BYTES}-byte limit; use a shorter tenant or sub_tenant`,
      { code: "invalid_setting", field: "tenant" },
    );
  }
  return name;
}

/**
 * Whether a match_edges list filter can match nothing, so the call skips its query.
 *
 * @param from_in (readonly string[] | undefined): the from_in filter.
 * @param to_in (readonly string[] | undefined): the to_in filter.
 * @return (boolean): true when either filter was given empty.
 */
const emptyEdgeFilter = (from_in?: readonly string[] | null, to_in?: readonly string[] | null): boolean =>
  (from_in != null && from_in.length === 0) || (to_in != null && to_in.length === 0);

/**
 * The end patterns of an edge read, seeking its anchored ends by surrogate id.
 *
 * @param ns (string): namespace.
 * @param options (MatchEdgesOptions): the read's filters.
 * @param params (Props): the parameters to extend.
 * @param where (string[]): the predicates to extend.
 * @return ({ apat: string; bpat: string; unwind: string; split: string | null }): the source and target patterns, the
 *   UNWIND that seeks one of them by a list of ids, and that list's parameter.
 */
function edgeEnds(
  ns: string,
  options: MatchEdgesOptions,
  params: Props,
  where: string[],
): { apat: string; bpat: string; unwind: string; split: string | null } {
  const { from_label, to_label, from_id, to_id, from_in, to_in } = options;
  let apat = `a:${from_label}`;
  let bpat = to_label ? `b:${to_label}` : "b";
  let unwind = "";
  let split: string | null = null;
  if (from_id != null) {
    apat += " {id: $fiid}";
    params.fiid = surrogateKey(ns, from_id);
  }
  if (to_id != null) {
    bpat += " {id: $tiid}";
    params.tiid = surrogateKey(ns, to_id);
  }
  if (from_in != null) {
    params.fiids_in = [...new Set(from_in.map((i) => surrogateKey(ns, i)))];
    if (from_id == null) {
      unwind = "UNWIND $fiids_in AS __a ";
      apat += " {id: __a}";
      split = "fiids_in";
    } else where.push("a.id IN $fiids_in");
  }
  if (to_in != null) {
    params.tiids_in = [...new Set(to_in.map((i) => surrogateKey(ns, i)))];
    if (to_id == null && from_id == null && from_in == null) {
      unwind = "UNWIND $tiids_in AS __b ";
      bpat += " {id: __b}";
      split = "tiids_in";
    } else where.push("b.id IN $tiids_in");
  }
  return { apat, bpat, unwind, split };
}

export class HydraDBStore extends AutoCommitStore implements GraphStore {
  override readonly isolatesProcesses = true;
  readonly parallelReads = 4;
  readonly queryLabels: readonly string[] = [EDGE];
  readonly relationEdge = EDGE;
  readonly typeMatch = "match (n:Entity) and filter on n.type = '{}'";
  readonly typeLabel = LABEL_KEY;
  protected driver: Driver;
  protected uri: SecretStr;
  private readonly database: string;
  private readonly hasAuth: boolean;
  private readonly keyed = new Map<string, boolean>();
  private readonly leaseMs = WRITE_LEASE_MS;
  private leaseSeen: { fence: number; holder: string; since: number } | null = null;

  /**
   * A store for HydraDB over Bolt, using integer surrogate keys and auto-commit writes.
   *
   * @param uri (string): the Bolt URI of the server.
   * @param options (HydraDBStoreOptions): auth as [user, token] or a driver token, the database (default "default"), a tenant and sub_tenant that scope it, read_timeout in seconds a call waits for a reply past its own query timeout (30 by default, null waits for ever), and driver config.
   */
  constructor(uri: string, options: HydraDBStoreOptions = {}) {
    super();
    requireArgStr(new.target.name, "uri", uri);
    checkOptions(new.target.name, options, ["tenant", "sub_tenant", "read_timeout", ...BOLT_KEYS]);
    const { auth, database, tenant, sub_tenant, read_timeout = READ_TIMEOUT, ...config } = options;
    this.readTimeout = checkReadTimeout(read_timeout);
    this.database = tenantDatabase(database, tenant, sub_tenant) || "default";
    this.driver = hiddenDriver(this, uri, auth, config);
    this.uri = new SecretStr(uri);
    this.hasAuth = Boolean(auth);
  }

  private session(): Session {
    return this.driver.session({ database: this.database });
  }

  /**
   * Use one session on a fresh or pooled connection, and close it.
   *
   * @param use ((session: Session) => Promise<T>): the exchange.
   * @return (Promise<T>): the exchange's result.
   */
  private async inSession<T>(use: (session: Session) => Promise<T>): Promise<T> {
    const session = this.session();
    try {
      return await use(session);
    } finally {
      await session.close().catch(() => undefined);
    }
  }

  /**
   * Where to find the server's log, for the read timeout message.
   *
   * @return (string): text that follows "not stalled", or "" when this store does not know.
   */
  protected logHelp(): string {
    return "";
  }

  /**
   * Await one exchange with the server within the read timeout, mapping a driver error to a library error.
   *
   * @param op (() => Promise<T>): the exchange, as withHandshakeRetry takes it.
   * @param timeout (number | null): the query's own timeout in seconds, which adds to the read timeout, or null.
   * @return (Promise<T>): the exchange's result.
   */
  private async answer<T>(op: () => Promise<T>, timeout: number | null = null): Promise<T> {
    const uri = this.uri.getSecretValue();
    let stalled = false;
    const wait = <R>(work: Promise<R>, seconds: number | null): Promise<R> =>
      within(
        work,
        seconds,
        maskUri(uri),
        () => {
          stalled = true;
        },
        this.logHelp(),
      );
    try {
      const work = withHandshakeRetry(async () => {
        if (stalled) throw new Error("the read timeout ran out before a retry");
        return op();
      });
      return await wait(work, this.deadline(timeout));
    } catch (exc) {
      if (exc instanceof SelfGraphError) throw exc;
      throw await wait(confirmLost(this.error(exc), this.driver, uri, this.database), this.deadline());
    }
  }

  /**
   * Run one statement, inside the write transaction once the queued writes it can see have run. Only the transaction that queued the writes runs them, so another task reads what is committed.
   *
   * @param query (string): the Cypher statement.
   * @param params (Record<string, unknown> | null): the query parameters.
   * @param reads (Iterable<bigint> | null): the only ids the statement reads, so it waits only for queued writes to them, or null to wait for every queued write.
   * @return (CypherResult): the rows.
   */
  protected async _run(
    query: string,
    params?: Record<string, unknown> | null,
    reads: Iterable<bigint> | null = null,
  ): Promise<CypherResult> {
    await this.drainFor(reads);
    return this.exec(query, params);
  }

  /**
   * Find this client's queue in the current transaction, skipping completed writes.
   * @return (WriteQueue | undefined): the active queue, if any.
   */
  private queue(): WriteQueue | undefined {
    return queues.getStore()?.findLast((queue) => queue.store === this);
  }

  /**
   * Run the queued writes a statement can see, when this task's write transaction queued them.
   *
   * @param reads (Iterable<bigint> | null): the only ids the statement reads, or null for every id.
   */
  private async drainFor(reads: Iterable<bigint> | null): Promise<void> {
    const queue = this.queue();
    if (!queue) return;
    const visible = reads === null || [...reads].some((id) => queue.dirty.has(id));
    if (queue.draining || (queue.queued.length && visible)) await this.drain(queue);
  }

  /**
   * Run one raw statement; HydraDB is sent no timeout, so timeout only extends the wait for its reply.
   *
   * @param query (string): the statement.
   * @param params (Record<string, JsonValue> | null): its parameters.
   * @param limits (CypherLimits): timeout, in seconds to wait past the read timeout, and max_rows, which the graph checks on the result.
   * @return (CypherResult): the rows.
   */
  override async runCypher(
    query: string,
    params?: Record<string, JsonValue> | null,
    limits: CypherLimits = {},
  ): Promise<CypherResult> {
    await this.drainFor(null);
    return this.exec(query, params, limits.timeout ?? null);
  }

  /**
   * Run one write, or queue it inside a write transaction so it runs concurrently with the writes around it. Every write waits for a WAL flush, and writes in flight together share one, so queued writes run in waves: a write runs in the wave after the last one that writes an id it writes or needs, or needs an id it writes.
   *
   * @param query (string): the statement.
   * @param params (Record<string, unknown>): the parameters.
   * @param writes (Iterable<bigint>): the surrogate ids of the nodes or edges it writes.
   * @param needs (Iterable<bigint>): the surrogate ids of the nodes it reads, such as an edge's endpoints.
   * @param marks (Iterable<bigint>): further keys reads wait on, such as its label.
   * @param afterAll (boolean): run after every write queued before it, for a write that records that they are done (evidence, a merge record, a retirement), so a failure never leaves it without them.
   * @param retires (boolean): the write retires versions, so a current version queued after it runs after it.
   * @param current (boolean): the write holds a current version, so it runs after the retirements queued before it.
   */
  private async write(
    query: string,
    params: Record<string, unknown>,
    writes: Iterable<bigint>,
    needs: Iterable<bigint> = [],
    marks: Iterable<bigint> = [],
    afterAll = false,
    retires = false,
    current = false,
  ): Promise<void> {
    const queue = this.queue();
    if (!queue) {
      await this.exec(query, params);
      return;
    }
    this.requireLease();
    const item = { query, params, writes: new Set(writes), needs: new Set(needs) };
    if (afterAll) for (const queued of queue.queued) for (const id of queued.writes) item.needs.add(id);
    if (current) for (const id of queue.retiring) item.needs.add(id);
    queue.queued.push(item);
    if (retires) for (const id of item.writes) queue.retiring.add(id);
    for (const id of [...item.writes, ...marks]) queue.dirty.add(id);
  }

  /**
   * Empty the write queue and what reads track about it.
   *
   * @param queue (WriteQueue): the queue of this transaction.
   * @return (QueuedWrite[]): the queued writes.
   */
  private takeQueued(queue: WriteQueue): QueuedWrite[] {
    const queued = queue.queued;
    queue.queued = [];
    queue.dirty.clear();
    queue.retiring.clear();
    queue.pendingNodes.clear();
    return queued;
  }

  /**
   * Run the queued writes in waves, up to PARALLEL writes at a time, one wave after another.
   *
   * A failure is also kept for the transaction to throw, so it is never lost to a caller that drops it.
   *
   * @param queue (WriteQueue): the queue of this transaction.
   * @return (void): nothing; stops at the first failing batch. Throw a no-reply timeout first, then a write conflict, otherwise the first error in the batch.
   */
  private async drain(queue: WriteQueue): Promise<void> {
    while (queue.draining) await queue.draining;
    if (stopsDrain(queue.failure)) {
      this.takeQueued(queue);
      throw queue.failure;
    }
    if (!queue.queued.length) return;
    const run = this.runWaves(queue, this.takeQueued(queue));
    const done = run.catch(() => undefined);
    queue.draining = done;
    try {
      await run;
    } finally {
      if (queue.draining === done) queue.draining = null;
    }
  }

  /**
   * Drain pending writes and detach the queue before yielding control.
   *
   * @param queue (WriteQueue): the queue of this transaction.
   * @return (Promise<void>): stops on timeout or lease loss. The transaction reports other errors from queue.failure.
   */
  private async drainAll(queue: WriteQueue): Promise<void> {
    try {
      while (queue.queued.length || queue.draining) {
        try {
          await this.drain(queue);
        } catch (exc) {
          if (stopsDrain(exc)) {
            this.takeQueued(queue);
            throw exc;
          }
        }
      }
    } finally {
      queue.store = undefined;
      closeLease(this.writeScope());
    }
  }

  /**
   * Group queued writes into waves, each after every wave it conflicts with, and run them.
   *
   * @param queue (WriteQueue): the queue of this transaction.
   * @param queued (readonly QueuedWrite[]): the writes, in the order queued.
   * @return (void): nothing; throws the first failure.
   */
  private async runWaves(queue: WriteQueue, queued: readonly QueuedWrite[]): Promise<void> {
    const waves: { statements: QueuedWrite[]; writes: Set<bigint>; needs: Set<bigint> }[] = [];
    for (const item of queued) {
      let after = -1;
      waves.forEach((wave, i) => {
        if (overlap(item.writes, wave.writes) || overlap(item.writes, wave.needs) || overlap(item.needs, wave.writes))
          after = i;
      });
      if (after + 1 === waves.length) waves.push({ statements: [], writes: new Set(), needs: new Set() });
      const wave = waves[after + 1]!;
      wave.statements.push(item);
      for (const id of item.writes) wave.writes.add(id);
      for (const id of item.needs) wave.needs.add(id);
    }
    for (const { statements } of waves) {
      for (const batch of batches(statements, PARALLEL)) {
        const results = await Promise.allSettled(batch.map((s) => this.exec(s.query, s.params)));
        const failures = results.flatMap((res) => (res.status === "rejected" ? [res.reason] : []));
        if (!failures.length) continue;
        const failure = failures.find(noReply) ?? failures.find(stopsDrain) ?? failures[0];
        if (queue.failure === null || (stopsDrain(failure) && !stopsDrain(queue.failure))) queue.failure = failure;
        throw failure;
      }
    }
  }

  /**
   * Read the database's write lease.
   *
   * @return (Lease | null): its fence and holder, or null before any writer took it.
   */
  private async lease(): Promise<Lease | null> {
    const row = (await this.exec(LEASE_READ, { id: LEASE_ID })).rows[0];
    return row ? { fence: Number(row.fence), holder: String(row.holder ?? "") } : null;
  }

  /**
   * Write the lease when fence is newer than the stored one, which HydraDB checks and writes atomically.
   *
   * @param fence (number): the stored fence plus one, so only one of several writers that read the same lease wins.
   * @param holder (string): the new holder's token, or "" to free the lease.
   * @return (boolean): whether the write won, so holder now holds the lease at fence.
   */
  private async setLease(fence: number, holder: string): Promise<boolean> {
    await this.exec(LEASE_WRITE, { rows: [{ id: LEASE_ID, fence, holder }] });
    const lease = await this.lease();
    return lease !== null && lease.fence === fence && lease.holder === holder;
  }

  /**
   * Free the lease with one write past the last fence its write set, which lands only while nobody took it over.
   *
   * @param fence (number): the last fence that write set.
   * @return (Promise<void>): resolves once the write is sent.
   */
  private async freeLease(fence: number): Promise<void> {
    await this.exec(LEASE_WRITE, { rows: [{ id: LEASE_ID, fence: fence + 1, holder: "" }] });
  }

  /**
   * Run one idempotent internal write to check that the node accepts writes.
   *
   * @return (Promise<void>): resolves once the write lands; throws StoreError when the node refuses writes.
   */
  protected async probeWrite(): Promise<void> {
    await this.exec(INIT_WRITE, { rows: [{ id: INIT_ID }] });
  }

  /**
   * Renew or free the lease this write holds, unless another writer has taken it over.
   *
   * @param token (string): this write's token.
   * @param holder (string): the holder to pass it to, token to renew or "" to free it.
   * @return (number | null): the new fence, or null when the lease was not passed on.
   */
  private async passLease(token: string, holder: string): Promise<number | null> {
    const lease = await this.lease();
    if (lease === null || lease.holder !== token) return null;
    return (await this.setLease(lease.fence + 1, holder)) ? lease.fence + 1 : null;
  }

  /**
   * Whether a writer may take the lease: nobody holds it, or its holder has not renewed it for a lease term. Each renewal bumps the fence, so an unchanged fence and holder for a whole term on this store's own monotonic clock means the holder died, whatever the writers' wall clocks say.
   *
   * @param lease (Lease | null): the lease as read.
   * @param now (number): this store's monotonic clock in milliseconds.
   * @return (boolean): whether the lease is free or dead.
   */
  private leaseFree(lease: Lease | null, now: number): boolean {
    if (lease === null || !lease.holder) return true;
    const seen = this.leaseSeen;
    if (seen === null || seen.fence !== lease.fence || seen.holder !== lease.holder) {
      this.leaseSeen = { fence: lease.fence, holder: lease.holder, since: now };
      return false;
    }
    return now - seen.since >= this.leaseMs;
  }

  /**
   * Wait before retrying a lease failure while the server starts, or throw the failure when it is not that.
   *
   * @param exc (unknown): the lease failure.
   * @param _since (number): the monotonic time in milliseconds of this write's first lease failure.
   * @return (Promise<void>): never resolves on this store, which throws exc.
   */
  protected async waitForStart(exc: unknown, _since: number): Promise<void> {
    throw exc;
  }

  /**
   * Hold the database's write lease for one write, so writers in other processes or store objects wait their turn.
   *
   * @param fn (() => Promise<T>): the write.
   * @return (Promise<T>): its result, once the lease is released.
   */
  override async holdWriters<T>(fn: () => Promise<T>): Promise<T> {
    const token = randomBytes(16).toString("hex");
    const deadline = performance.now() + WRITE_WAIT_MS;
    let since: number | null = null;
    let fence: number;
    const state = { until: 0 };
    for (;;) {
      const started = performance.now();
      try {
        const lease = await this.lease();
        fence = (lease?.fence ?? 0) + 1;
        if (this.leaseFree(lease, performance.now()) && (await this.setLease(fence, token))) {
          state.until = started + this.leaseMs;
          break;
        }
      } catch (exc) {
        since ??= performance.now();
        await this.waitForStart(exc, since);
        continue;
      }
      if (performance.now() >= deadline) {
        throw new TransientError(`HydraDB database ${this.database} is locked by another writer`, {
          code: "write_conflict",
        });
      }
      await sleep(20);
    }
    this.leaseSeen = null;
    let held = true;
    let renewing: Promise<unknown> = Promise.resolve();
    const renew = setInterval(() => {
      renewing = renewing
        .then(async () => {
          if (!state.until || !held) return;
          const started = performance.now();
          const kept = await this.passLease(token, token);
          if (!held) return;
          if (kept === null) state.until = 0;
          else [fence, state.until] = [kept, started + this.leaseMs];
        })
        .catch(() => undefined);
    }, this.leaseMs / 3);
    renew.unref();
    try {
      return await withLease(this.writeScope(), state, fn);
    } finally {
      clearInterval(renew);
      const release = renewing.then(() => (held ? this.freeLease(fence) : undefined));
      await within(release, this.leaseMs / 1000, maskUri(this.uri.getSecretValue())).catch(() => undefined);
      held = false;
    }
  }

  /**
   * Run one write at a time on this store, running its queued writes before it ends, even when it fails.
   *
   * @param fn ((tx: GraphPrimitives) => Promise<T>): the writes to run.
   * @return (T): the result of fn.
   */
  override async transaction<T>(fn: (tx: GraphPrimitives) => Promise<T>): Promise<T> {
    return super.transaction((tx) => {
      if (this.queue()) return fn(tx);
      const queue = new WriteQueue(this);
      return queues.run([...(queues.getStore() ?? []), queue], async () => {
        let result: T;
        try {
          result = await fn(tx);
        } catch (exc) {
          if (noReply(exc)) this.takeQueued(queue);
          throw exc;
        } finally {
          await this.drainAll(queue);
        }
        if (queue.failure !== null) throw queue.failure;
        return result;
      });
    });
  }

  /**
   * What a running write must hold for this store's writes to join it: its server graph, which has one lease.
   *
   * @return (unknown): a value every store object on the same server graph shares.
   */
  override writeScope(): unknown {
    return `hydradb ${JSON.stringify([this.uri.getSecretValue(), this.database])}`;
  }

  /** Fail when the write lease this store holds has expired or passed to another writer. */
  override requireLease(): void {
    const state = leaseFor(this.writeScope());
    if (!state || (!state.closed && performance.now() < state.until)) return;
    throw new TransientError(`HydraDB database ${this.database} write lease was taken over by another writer`, {
      code: "write_conflict",
    });
  }

  /**
   * Run one statement now, bypassing the write queue.
   *
   * @param query (string): the Cypher statement.
   * @param params (Record<string, unknown> | null): its parameters.
   * @param timeout (number | null): the query's own timeout in seconds, or null.
   * @return (CypherResult): the rows.
   */
  private async exec(
    query: string,
    params?: Record<string, unknown> | null,
    timeout: number | null = null,
  ): Promise<CypherResult> {
    this.requireOpen();
    if (query !== LEASE_WRITE && WRITES.test(query)) this.requireLease();
    const boltParams = toBoltParams(params);
    return this.answer(
      () =>
        this.inSession(async (session) => {
          const pending = session.run(query, boltParams);
          await pending.keys();
          return recordsToResult(pending).catch((exc: unknown) => {
            if (exc instanceof Object) replied.add(exc);
            throw exc;
          });
        }),
      timeout,
    );
  }

  /**
   * Map a driver error to a library error, saying when a token is missing or the server is another engine.
   *
   * A missing database on HydraDB itself gets no engine hint; only a protocol mismatch or a Neo4j or Memgraph error code does.
   *
   * @param exc (unknown): the driver error.
   * @return (StoreError): the error to throw.
   */
  private error(exc: unknown): StoreError {
    const failure = boltFailure(exc);
    if (failure === "auth" && !this.hasAuth)
      return new StoreError(`HydraDB needs a token: ${TOKEN_HINT}`, { cause: exc, code: "store_auth_failed" });
    const err = queryError(exc, this.uri.getSecretValue(), this.database, "HydraDB", (lowered) =>
      TRANSIENT_MARKERS.some((k) => lowered.includes(k)),
    );
    const lowered = `${errorCode(exc)} ${errorMessage(exc)}`.toLowerCase();
    if (OTHER_ENGINE_MARKERS.some((k) => lowered.includes(k))) {
      return new StoreError(`${err.message}; if this is Neo4j or Memgraph, ${OTHER_ENGINE_HINT}`, {
        cause: exc,
        code: "wrong_engine",
      });
    }
    return err;
  }

  /**
   * Read once and return the name and version the server reports.
   *
   * @return (Promise<string | undefined>): the server agent.
   */
  private serverAgent(): Promise<string | undefined> {
    return this.answer(() =>
      this.inSession(async (session) => {
        const { summary } = await session.run("MATCH (n:_SgInit) RETURN count(*) AS n");
        return summary.server.agent;
      }),
    );
  }

  /**
   * The server's version as HydraDB/<version>, or the name and version it reports when it is another one.
   *
   * @return (Promise<string>): the version.
   */
  async _serverVersion(): Promise<string> {
    const agent = String(await this.serverAgent());
    const version = SERVER_VERSION.exec(agent);
    return version ? `HydraDB/${version[1]}` : agent;
  }

  /**
   * Check connectivity, credentials, and the HydraDB version with one read.
   */
  async initialize(): Promise<void> {
    this.requireOpen();
    await this.answer(() => this.driver.verifyConnectivity({ database: this.database }));
    const agent = await this.serverAgent();
    const version = typeof agent === "string" ? SERVER_VERSION.exec(agent) : null;
    if (version === null) return;
    const numbers = version.slice(2, 5).map(Number);
    const firstDifference = MIN_VERSION.findIndex((minimum, index) => numbers[index] !== minimum);
    if (firstDifference === -1 ? version[5] : numbers[firstDifference]! < MIN_VERSION[firstDifference]!) {
      throw new StoreError(
        `HydraDB ${version[1]} is unsupported; SelfGraph requires HydraDB ${MIN_VERSION.join(".")} or newer`,
        { code: "unsupported_store_version" },
      );
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.driver.close();
  }

  async getNode(ns: string, label: string, id: string): Promise<Props | null> {
    const iid = surrogateKey(ns, id);
    const res = await this._run(
      `MATCH (n:${label} {id: $iid}) RETURN n.doc AS doc, n.sid AS stored_id, n.ns AS stored_ns`,
      { iid },
      [iid],
    );
    return firstDoc(res.rows);
  }

  async nodeExists(ns: string, label: string, id: string): Promise<boolean> {
    const iid = surrogateKey(ns, id);
    const res = await this._run(`MATCH (n:${label} {id: $iid}) RETURN n.sid AS sid`, { iid }, [iid]);
    return res.rows.length > 0;
  }

  /**
   * Report which of some node ids exist under one label, seeking their keys in bounded batches.
   * @param ns (string): the namespace.
   * @param label (string): the node label.
   * @param ids (readonly string[]): the node ids.
   * @return (Set<string>): the ids nodeExists would report present.
   */
  async nodesExist(ns: string, label: string, ids: readonly string[]): Promise<Set<string>> {
    const byKey = new Map<string, string[]>();
    const keys: bigint[] = [];
    for (const id of ids) {
      const iid = surrogateKey(ns, id);
      const same = byKey.get(String(iid));
      if (same) same.push(id);
      else {
        byKey.set(String(iid), [id]);
        keys.push(iid);
      }
    }
    const found = new Set<string>();
    for (const batch of batches(keys.sort(compareKeys), SEEK_BATCH)) {
      const res = await this._run(`${seek("n", label, "iids")} RETURN n.id AS id`, { iids: batch }, batch);
      for (const row of res.rows) for (const id of byKey.get(String(row.id)) ?? []) found.add(id);
    }
    return found;
  }

  /**
   * Reject node upserts that would not fit in one HydraDB Bolt message, before any write.
   *
   * @param ns (string): the namespace.
   * @param label (string): the node label.
   * @param rows (readonly NodeRow[]): (id, encoded properties) pairs, as upsertNodes takes them.
   */
  checkNodeWrites(ns: string, label: string, rows: readonly NodeRow[]): void {
    for (const [id, props] of rows) guardSizes(nodeWriteRow(ns, label, id, props));
  }

  /**
   * Reject edge writes that would not fit in one HydraDB Bolt message, before any write.
   *
   * @param ns (string): the namespace.
   * @param fromLabel (string): the source node label.
   * @param toLabel (string): the destination node label.
   * @param rows (readonly EdgeWrite[]): (type, from id, to id, encoded properties), as createEdges takes them.
   */
  checkEdgeWrites(ns: string, fromLabel: string, toLabel: string, rows: readonly EdgeWrite[]): void {
    for (const [type, fromId, toId, props] of rows) {
      guardSizes(edgeWriteRow(ns, type, fromLabel, fromId, toLabel, toId, props));
    }
  }

  async upsertNode(
    ns: string,
    label: string,
    id: string,
    props: Props,
    options: UpsertNodeOptions = {},
  ): Promise<void> {
    await this.upsertNodes(ns, label, [[id, props]], options);
  }

  override async upsertNodes(
    ns: string,
    label: string,
    rows: readonly NodeRow[],
    options: UpsertNodeOptions = {},
  ): Promise<void> {
    await this.upsertRows(ns, label, rows, options, true);
  }

  /**
   * Upsert nodes with an idempotent extra-label write instead of a label probe.
   * @param ns (string): the namespace.
   * @param label (string): the node label.
   * @param rows (readonly NodeRow[]): (id, encoded properties) pairs, as upsertNodes takes them.
   * @param options (UpsertNodeOptions): an additional label for every node.
   * @return (void): nothing.
   */
  async upsertNewNodes(
    ns: string,
    label: string,
    rows: readonly NodeRow[],
    options: UpsertNodeOptions = {},
  ): Promise<void> {
    await this.upsertRows(ns, label, rows, options, false);
  }

  /**
   * Upsert nodes with their key rows first, then clear the columns their properties unset.
   * @param ns (string): the namespace.
   * @param label (string): the node label.
   * @param rows (readonly NodeRow[]): (id, encoded properties) pairs.
   * @param options (UpsertNodeOptions): an additional label for every node.
   * @param probeLabels (boolean): read which nodes lack the extra label and write it only to those, else write it to every node.
   * @return (void): nothing.
   */
  private async upsertRows(
    ns: string,
    label: string,
    rows: readonly NodeRow[],
    options: UpsertNodeOptions,
    probeLabels: boolean,
  ): Promise<void> {
    if (options.extra_label != null) quoteLabel(options.extra_label);
    for (const [, props] of rows) requireKeys(props);
    const cleared = new Map<string, [string[], bigint[]]>();
    const out = rows.map(([id, props]) => {
      const row = nodeWriteRow(ns, label, id, props);
      guardSizes(row);
      const keys = unset(props);
      if (keys.length) {
        const group = JSON.stringify(keys);
        const entry = cleared.get(group) ?? [keys, []];
        entry[1].push(row.id as bigint);
        cleared.set(group, entry);
      }
      return row;
    });
    const held: [string[], { rows: { id: bigint }[] }][] = [];
    for (const [keys, iids] of cleared.values()) {
      for (const batch of batches([...new Set(iids)], DELETE_BATCH)) {
        const found = await this._run(
          `${seek("n", label, "iids")} WHERE ${keys.map((k) => `n.\`${requireIdentifier(k)}\` IS NOT NULL`).join(" OR ")} RETURN n.sid AS sid`,
          { iids: batch },
          batch,
        );
        const members = new Set(batch);
        if (found.rows.length || out.some((r) => members.has(r.id as bigint) && keys.some((k) => Object.hasOwn(r, k))))
          held.push([keys, { rows: batch.map((id) => ({ id })) }]);
      }
    }
    const indexRows = label === L_ENTITY ? keyRows(ns, rows) : [];
    await this.mergeRows(KEY, indexRows);
    await this.mergeRows(
      label,
      out,
      indexRows.map((r) => r.id as bigint),
      options.extra_label,
      probeLabels,
    );
    for (const [keys, params] of held) {
      await this._run(`UNWIND $rows AS row MATCH (n:${label} {id: row.id}) REMOVE ${removes("n", keys)}`, params);
    }
  }

  /**
   * Upsert node rows by surrogate id with one UNWIND statement per batch of rows sharing a column set.
   * @param label (string): the node label.
   * @param rows (Props[]): the rows, each with its surrogate id and the columns to set.
   * @param needs (readonly bigint[]): ids that must be written first, such as the entities' key rows, so a failed write never leaves an entity stored without them.
   * @param extraLabel (string | null | undefined): an optional secondary label.
   * @param probeLabels (boolean): read which nodes lack the extra label and write it only to those, else write it to every node.
   * @return (void): nothing.
   */
  private async mergeRows(
    label: string,
    rows: Props[],
    needs: readonly bigint[] = [],
    extraLabel?: string | null,
    probeLabels = true,
  ): Promise<void> {
    extraLabel = engineLabel(extraLabel);
    const labels = extraLabel === null ? [label] : [label, extraLabel];
    const marks = labels.map(labelKey);
    const afterAll = label === L_EVIDENCE || label === L_MERGE;
    for (const batch of byColumns(rows)) {
      const ids = batch.map((r) => r.id as bigint);
      let missingLabels: bigint[] = [];
      if (extraLabel !== null && !probeLabels) {
        missingLabels = ids;
      } else if (extraLabel !== null) {
        const found = await this._run(
          `${seek("n", quoteLabel(extraLabel), "iids")} RETURN n.id AS id`,
          { iids: ids },
          ids,
        );
        const labelled = new Set(found.rows.map((row) => String(row.id)));
        missingLabels = ids.filter((id) => !labelled.has(String(id)));
      }
      await this.write(
        `UNWIND $rows AS row MERGE (n {id: row.id}) SET n:${label}, ${sets("n", batch[0]!, ["id"])}`,
        { rows: batch },
        ids,
        needs,
        marks,
        afterAll,
      );
      if (missingLabels.length) {
        await this.write(
          `UNWIND $rows AS row MATCH (n:${label} {id: row.id}) SET n:${quoteLabel(extraLabel!)}`,
          { rows: missingLabels.map((id) => ({ id })) },
          missingLabels,
          missingLabels,
          marks,
          afterAll,
        );
      }
      const queue = this.queue();
      if (queue) {
        for (const name of labels) for (const id of ids) queue.pendingNodes.add(`${name}\x00${id}`);
      }
    }
  }

  /**
   * Read the entities sharing a match key with some keys, through the key index instead of a scan. A key row whose entity is gone or no longer has that key, after an alias or external id was removed, is deleted on the way, so the index never grows stale.
   *
   * @param ns (string): the namespace.
   * @param keys (Iterable<string>): the match keys, as lookupKeys derives them.
   * @return (Props[]): the matching entities' properties.
   */
  async entitiesMatching(ns: string, keys: Iterable<string>): Promise<Props[]> {
    const wanted = new Map([...keys].map((k) => [String(surrogateKey(ns, k)), k]));
    const hits: [bigint, string, string][] = [];
    const iids = new Map<string, unknown>();
    for (const batch of batches([...wanted.keys()].map(BigInt).sort(compareKeys), PROP_IN_BATCH)) {
      const res = await this._run(
        `MATCH (k:${KEY}) WHERE k.key IN $keys RETURN k.id AS id, k.key AS key, k.eid AS eid`,
        {
          keys: batch,
        },
      );
      for (const r of res.rows) {
        hits.push([BigInt(r.id as bigint), wanted.get(String(r.key))!, String(r.eid)]);
        iids.set(String(r.eid), r.eid);
      }
    }
    const found = new Map<string, Props>();
    for (const batch of batches([...iids.values()].sort(compareKeys), SEEK_BATCH)) {
      const res = await this._run(
        `${seek("n", L_ENTITY, "iids")} WHERE ${same("n", "ns", "ns")} RETURN n.id AS iid, n.doc AS doc, n.sid AS stored_id, n.ns AS stored_ns`,
        { iids: batch, ns },
      );
      for (const r of res.rows) {
        const [doc] = docs([r]);
        if (doc !== undefined) found.set(String(r.iid), doc);
      }
    }
    const stale = hits
      .filter(([, key, eid]) => !found.has(eid) || !keysOf(found.get(eid)!).has(key))
      .map(([id]) => id)
      .sort(compareKeys);
    for (const batch of batches(stale, SEEK_BATCH)) {
      await this.write(DELETE_BY_ID, { rows: batch.map((id) => ({ id })) }, batch);
    }
    return [...found.values()];
  }

  /**
   * Delete the key index rows of deleted entities, so the index only holds stored entities' keys.
   *
   * @param label (string): the label of the deleted nodes; only entities have key rows.
   * @param iids (readonly bigint[]): the deleted nodes' surrogate ids.
   * @param ns (string): the namespace the delete is scoped to, when the caller knows it.
   * @return (void): nothing.
   */
  private async dropKeys(label: string, iids: readonly bigint[], ns?: string): Promise<void> {
    if (label !== L_ENTITY) return;
    const where = ns === undefined ? "k.eid IN $iids" : `k.eid IN $iids AND ${same("k", "ns", "ns")}`;
    const params: Props = ns === undefined ? {} : { ns };
    for (const batch of batches([...new Set(iids)], PROP_IN_BATCH)) {
      await this._run(`MATCH (k:${KEY}) WHERE ${where} DETACH DELETE k`, { ...params, iids: batch });
    }
  }

  async removeNodeLabel(ns: string, label: string, id: string, dropLabel: string): Promise<void> {
    const quoted = quoteLabel(dropLabel);
    if (engineLabel(dropLabel) === null) return;
    await this._run(`MATCH (n:${label} {id: $iid}) REMOVE n:${quoted}`, { iid: surrogateKey(ns, id) });
  }

  async matchNodes(ns: string, label: string, options: MatchNodesOptions = {}): Promise<Props[]> {
    const { equals, any_of, skip = 0, limit = DEFAULT_MATCH_LIMIT, id_gt } = options;
    const anyOfEntries = sortedEntries(any_of);
    if (anyOfEntries.some(([, values]) => !(values as readonly unknown[]).length)) return [];
    if (!sortedEntries(equals).length && !anyOfEntries.length) {
      const key = sortKey(ns, label);
      const params: Props = { skip, limit };
      const where = [`n.\`${key}\` STARTS WITH ''`];
      whereAfter(`n.\`${key}\``, id_gt, where, params);
      const res = await this._run(
        `MATCH (n:${label}) WHERE ${where.join(" AND ")} ` +
          `RETURN n.doc AS doc, n.sid AS stored_id, n.ns AS stored_ns ORDER BY n.\`${key}\` SKIP $skip LIMIT $limit`,
        params,
        [labelKey(label)],
      );
      return docs(res.rows);
    }
    const params: Props = { ns, label, skip, limit };
    const ids = any_of?.id;
    let match: string;
    let where: string[];
    if (ids != null) {
      match = seek("n", null, "iids");
      where = [same("n", "label", "label"), same("n", "ns", "ns")];
      params.iids = [...new Set(ids.map((i) => surrogateKey(ns, i as string)))];
      sortedEntries(equals).forEach(([key, value], i) => {
        where.push(same("n", key, `eq${i}`));
        params[`eq${i}`] = value;
      });
    } else {
      match = `MATCH (${keyed("n", label, equals, params)})`;
      where = [same("n", "ns", "ns")];
    }
    const lists = anyOfEntries
      .map(([key, values], i) => ({ name: `in${i}`, key, unique: uniqueValues(values as Iterable<unknown>) }))
      .filter(({ key }) => key !== "id");
    let seeks = lists.filter(({ unique }) => propInCost(unique) <= PROP_IN_KEYS);
    if (!seeks.length && ids == null) seeks = lists.slice(0, 1);
    for (const list of lists) {
      const pred = `n.\`${requireIdentifier(list.key)}\` IN $${list.name}`;
      where.push(seeks.includes(list) ? pred : `NOT (NOT ${pred})`);
      params[list.name] = list.unique;
    }
    const split = seeks[0]?.name ?? null;
    whereAfter("n.sid", id_gt, where, params);
    const query =
      `${match} WHERE ${where.join(" AND ")} ` +
      "RETURN n.doc AS doc, n.sid AS stored_id, n.ns AS stored_ns, n.`sid` AS __ob ORDER BY __ob SKIP $skip LIMIT $limit";
    const reads = (params.iids as bigint[] | undefined) ?? [labelKey(label)];
    return docs(await this.ordered(query, params, split, ["__ob"], reads));
  }

  /**
   * Run an ordered, paged read, split into concurrent chunks of a long list parameter whose rows are merged back in order.
   *
   * A row two chunks both return, such as a node whose value equals both 1 and 1.0, is kept once.
   *
   * @param query (string): the read, ending in ORDER BY the columns, SKIP $skip and LIMIT $limit.
   * @param params (Props): its parameters.
   * @param split (string | null): the list parameter to split, or null to run it whole.
   * @param columns (readonly string[]): the columns it orders by, which order its rows fully.
   * @param reads (bigint[] | null): the only ids the read reads, or null for any.
   * @return (CypherRow[]): the page's rows, in order.
   */
  private async ordered(
    query: string,
    params: Props,
    split: string | null,
    columns: readonly string[],
    reads: bigint[] | null = null,
  ): Promise<CypherRow[]> {
    if (split === null || (params[split] as readonly unknown[]).length <= SEEK_CHUNK) {
      return (await this._run(query, params, reads)).rows;
    }
    const skip = params.skip as number;
    const limit = params.limit as number;
    const rows = await this.chunked(query, { ...params, skip: 0, limit: skip + limit }, split, reads);
    const unique = new Map(
      rows.map((row) => [
        JSON.stringify(columns.map((c) => (row[c] == null ? null : [typeof row[c], String(row[c])]))),
        row,
      ]),
    );
    return inOrder([...unique.values()], columns).slice(skip, skip + limit);
  }

  /**
   * Run a read per chunk of a list parameter, concurrently, since HydraDB probes one list's values in turn.
   *
   * @param query (string): the read.
   * @param params (Props): its parameters.
   * @param key (string): the list parameter to split.
   * @param reads (bigint[] | null): the only ids the read reads, or null for any.
   * @return (CypherRow[]): the rows of every chunk, chunk by chunk.
   */
  private async chunked(
    query: string,
    params: Props,
    key: string,
    reads: bigint[] | null = null,
  ): Promise<CypherRow[]> {
    const chunks = batches(params[key] as readonly unknown[], SEEK_CHUNK).map((chunk) => ({ ...params, [key]: chunk }));
    const rows: CypherRow[] = [];
    for (const wave of batches(chunks, PARALLEL)) {
      for (const res of await Promise.all(wave.map((chunk) => this._run(query, chunk, reads)))) rows.push(...res.rows);
    }
    return rows;
  }

  /**
   * Count the nodes of a label in each namespace with one grouped count.
   *
   * @param label (string): the node label.
   * @return (Map<string, number>): the count per namespace, for namespaces holding any.
   */
  async countNodesByNs(label: string): Promise<Map<string, number>> {
    const res = await this._run(`MATCH (n:${label}) RETURN n.ns AS ns, count(*) AS c`, null, [labelKey(label)]);
    return perNamespace(res.rows);
  }

  /**
   * Count the edges between two node labels in each namespace, walking the edge id index a page at a time.
   *
   * @param fromLabel (string): the source node label.
   * @param toLabel (string): the destination node label.
   * @param options (CountEdgesOptions): current_only counts only current versions.
   * @return (Map<string, number>): the count per namespace, for namespaces holding any.
   */
  async countEdgesByNs(
    fromLabel: string,
    toLabel: string,
    options: CountEdgesOptions = {},
  ): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    let after: unknown = -1;
    while (true) {
      const res = await this._run(
        `MATCH ()-[r:${EDGE}]->() WHERE r.id > $after RETURN r.id AS iid, r.ns AS ns, r.fl AS fl, r.tl AS tl, ` +
          "r.is_current AS active ORDER BY r.id LIMIT $limit",
        { after, limit: COUNT_PAGE },
      );
      for (const { ns, fl, tl, active } of res.rows) {
        if (ns == null || fl !== fromLabel || tl !== toLabel) continue;
        if (!options.current_only || active === true) counts.set(ns as string, (counts.get(ns as string) ?? 0) + 1);
      }
      if (res.rows.length < COUNT_PAGE) return counts;
      after = res.rows.at(-1)!.iid;
    }
  }

  /** Count nodes of one label in a namespace. */
  async countNodesInNs(ns: string, label: string): Promise<number> {
    const res = await this._run(`MATCH (n:${label}) WHERE n.ns = $ns RETURN count(*) AS c`, { ns }, [labelKey(label)]);
    return Number(res.rows[0]?.c ?? 0);
  }

  /** Count edges in a namespace by endpoint labels and current status. */
  async countEdgeVersionsInNs(ns: string): Promise<[string, string, boolean, number][]> {
    const res = await this._run(
      `MATCH (a)-[r:${EDGE} {ns: $ns}]->() WHERE a.ns = $ns RETURN r.fl AS fl, r.tl AS tl, r.is_current AS active, count(*) AS n`,
      { ns },
    );
    return res.rows.map((row) => [String(row.fl), String(row.tl), row.active === true, Number(row.n)]);
  }

  async deleteNode(ns: string, label: string, id: string): Promise<void> {
    await this._run(`MATCH (n:${label} {id: $iid}) DETACH DELETE n`, { iid: surrogateKey(ns, id) });
    await this.dropKeys(label, [surrogateKey(ns, id)]);
  }

  async deleteNodes(ns: string, label: string, ids: readonly string[]): Promise<void> {
    for (const batch of batches([...new Set(ids)], DELETE_BATCH)) {
      const iids = batch.map((id) => surrogateKey(ns, id));
      let keys: bigint[] = [];
      let needDrop = false;
      if (label === L_ENTITY) {
        if (iids.length <= PROP_IN_BATCH) {
          const found = await this._run(
            `MATCH (k:${KEY}) WHERE k.eid IN $iids AND ${same("k", "ns", "ns")} RETURN k.id AS id LIMIT $limit`,
            { iids, ns, limit: DELETE_BATCH },
          );
          keys = found.rows.map((row) => BigInt(row.id as bigint));
          needDrop = keys.length === DELETE_BATCH;
        } else {
          needDrop = true;
        }
      }
      for (const doomed of batches([...iids, ...keys], DELETE_BATCH)) {
        await this._run(DELETE_BY_ID, { rows: doomed.map((id) => ({ id })) });
      }
      if (needDrop) {
        await this.dropKeys(label, iids, ns);
      }
    }
  }

  async deleteNamespaceNodes(ns: string, labels: readonly string[]): Promise<Map<string, number>> {
    const counts = new Map(labels.map((label) => [label, 0]));
    const pending = [...labels, KEY];
    const ids = new Set<bigint>();
    let fullPage = false;
    while (pending.length) {
      const group = pending.slice(0, fullPage ? 1 : DROP_LABEL_BATCH);
      const query = group
        .map(
          (label) =>
            `MATCH (n:${requireIdentifier(label)}) WHERE ${same("n", "ns", "ns")} RETURN n.id AS iid, '${label}' AS kind LIMIT $limit`,
        )
        .join(" UNION ALL ");
      const result = await this._run(query, { ns, limit: DELETE_BATCH });
      const pages = new Map(group.map((label) => [label, [] as bigint[]]));
      for (const row of result.rows) {
        if (typeof row.iid !== "bigint" && !Number.isSafeInteger(row.iid)) {
          throw new StoreError(`Invalid HydraDB node id in namespace ${pyRepr(ns)}`);
        }
        pages.get(String(row.kind))!.push(BigInt(row.iid as bigint));
      }
      for (const [label, page] of pages) {
        const before = ids.size;
        for (const id of page) ids.add(id);
        if (label !== KEY) counts.set(label, counts.get(label)! + ids.size - before);
        fullPage = page.length === DELETE_BATCH;
        if (fullPage) break;
        pending.shift();
      }
      if (fullPage || ids.size >= DELETE_BATCH || !pending.length) {
        for (const batch of batches([...ids], DELETE_BATCH)) {
          await this._run(DELETE_BY_ID, { rows: batch.map((id) => ({ id })) });
        }
        ids.clear();
      }
    }
    return counts;
  }

  async deleteNodesBy(ns: string, label: string, equals: Props): Promise<number> {
    const params: Props = { ns, batch: DELETE_BATCH };
    const pattern = keyed("n", label, equals, params);
    const where = same("n", "ns", "ns");
    let deleted = 0;
    for (;;) {
      const res = await this._run(`MATCH (${pattern}) WHERE ${where} RETURN n.id AS iid LIMIT $batch`, params);
      const ids = res.rows.map((r) => r.iid);
      if (ids.length) {
        await this._run(DELETE_BY_ID, { rows: ids.map((id) => ({ id })) });
        await this.dropKeys(
          label,
          ids.map((id) => BigInt(id as bigint)),
        );
      }
      deleted += ids.length;
      if (ids.length < DELETE_BATCH) return deleted;
    }
  }

  async createEdge(
    ns: string,
    type: string,
    fromLabel: string,
    fromId: string,
    toLabel: string,
    toId: string,
    props: Props,
  ): Promise<boolean> {
    const ends: Record<string, bigint> = {};
    const nodes: Record<string, string> = { f: `(a:${fromLabel} {id: $f})`, t: `(b:${toLabel} {id: $t})` };
    for (const [k, label, iid] of [
      ["f", fromLabel, surrogateKey(ns, fromId)],
      ["t", toLabel, surrogateKey(ns, toId)],
    ] as const) {
      if (!this.queue()?.pendingNodes.has(`${label}\x00${iid}`)) ends[k] = iid;
    }
    if (Object.keys(ends).length) {
      const pattern = Object.keys(ends).map((k) => nodes[k]);
      const found = await this._run(
        `MATCH ${pattern.join(", ")} RETURN ${"f" in ends ? "a" : "b"}.sid AS sid`,
        ends,
        Object.values(ends),
      );
      if (!found.rows.length) return false;
    }
    await this.createEdges(ns, fromLabel, toLabel, [[type, fromId, toId, props]]);
    return true;
  }

  override async createEdges(
    ns: string,
    fromLabel: string,
    toLabel: string,
    rows: readonly EdgeWrite[],
  ): Promise<void> {
    for (const [, , , props] of rows) requireKeys(props);
    const out = rows.map(([type, fromId, toId, props]) => {
      const row = edgeWriteRow(ns, type, fromLabel, fromId, toLabel, toId, props);
      guardSizes(row);
      return row;
    });
    const cleared = new Map<string, Props[]>();
    rows.forEach(([, , , props], i) => {
      const keys = unset(props);
      if (!keys.length) return;
      const row = out[i]!;
      const entry: Props = { f: row.f, t: row.t, id: row.id };
      if ("sid" in row) entry.sid = row.sid;
      if ("revision" in row) entry.revision = row.revision;
      const group = cleared.get(keys.join("\u0000")) ?? [];
      group.push(entry);
      cleared.set(keys.join("\u0000"), group);
    });
    for (const [joined, ends] of cleared) {
      await this.clearUnsetEdgeKeys(ns, fromLabel, toLabel, joined.split("\u0000"), ends);
    }
    const retiring = out.filter((r) => r.is_current === false);
    for (const batch of [...byColumns(retiring), ...byColumns(out.filter((r) => r.is_current !== false))]) {
      const retires = batch.some((r) => r.is_current === false && Boolean(r.invalidated_by));
      await this.write(
        `UNWIND $rows AS row MATCH (a:${fromLabel} {id: row.f}), (b:${toLabel} {id: row.t}) ` +
          `MERGE (a)-[r:${EDGE} {id: row.id}]->(b) SET ${sets("r", batch[0]!, ["f", "t", "id"])}`,
        { rows: batch },
        [
          ...batch.map((r) => r.id as bigint),
          ...batch.filter((r) => r.sid != null).map((r) => sidKey(ns, r.sid as string)),
        ],
        batch.flatMap((r) => [r.f as bigint, r.t as bigint]),
        [],
        retires,
        retires,
        batch.some((r) => r.is_current === true),
      );
    }
  }

  /**
   * Probe for stored copies of the edges about to lose properties, then remove those columns, batched like MERGE.
   *
   * @param ns (string): namespace.
   * @param fromLabel (string): source node label.
   * @param toLabel (string): destination node label.
   * @param keys (readonly string[]): the properties being unset.
   * @param ends (Props[]): the f, t, id, sid, and revision (when known) of each edge being written.
   * @return (Promise<void>): nothing.
   */
  private async clearUnsetEdgeKeys(
    ns: string,
    fromLabel: string,
    toLabel: string,
    keys: readonly string[],
    ends: Props[],
  ): Promise<void> {
    const have = keys.map((key) => `r.\`${requireIdentifier(key)}\` IS NOT NULL`).join(" OR ");
    const remove = removes("r", keys);
    for (const batch of byColumns(ends)) {
      const ids = batch.map((row) => row.id as bigint);
      const sources = [...new Set(batch.map((row) => row.f as bigint))];
      const params: Props = { sources, ns };
      const reads: bigint[] = [...ids, ...sources];
      let scoped = same("r", "ns", "ns");
      if ("sid" in batch[0]!) {
        const sids = [...new Set(batch.map((row) => row.sid as string))];
        scoped += " AND NOT (NOT r.sid IN $sids)";
        params.sids = sids;
        reads.push(...sids.map((sid) => sidKey(ns, sid)));
      }
      if ("revision" in batch[0]!) {
        const revs = [...new Set(batch.map((row) => row.revision as number))];
        scoped += " AND NOT (NOT r.revision IN $revs)";
        params.revs = revs;
      }
      const found = await this._run(
        `${seek("a", fromLabel, "sources")}-[r:${EDGE}]->() WHERE ${scoped} ` +
          `AND (${have}) RETURN r.fa AS fa, r.etype AS etype, r.tb AS tb, r.sid AS sid, r.revision AS revision`,
        params,
        reads,
      );
      const hits = new Set(
        found.rows.map((row) =>
          edgeId(ns, row.fa as string, row.etype as string, row.tb as string, row.sid, row.revision),
        ),
      );
      const removeRows = batch
        .filter((row) => hits.has(row.id as bigint))
        .map((row) => ({ f: row.f, t: row.t, id: row.id }));
      if (!removeRows.length) continue;
      await this._run(
        `UNWIND $rows AS row MATCH (a:${fromLabel} {id: row.f})-[r:${EDGE} {id: row.id}]->` +
          `(b:${toLabel} {id: row.t}) REMOVE ${remove}`,
        { rows: removeRows },
      );
    }
  }

  async getCurrentEdge(ns: string, id: string): Promise<EdgeRow | null> {
    const res = await this._run(
      `${BY_SID} AND NOT r.is_current <> true RETURN r.doc AS doc, r.sid AS stored_id, r.ns AS stored_ns, r.fa AS fa, r.tb AS tb, r.etype AS et`,
      { ns, sid: id },
      [sidKey(ns, id)],
    );
    const row = res.rows[0];
    return row ? edgeRow(row) : null;
  }

  async listEdgeVersions(ns: string, id: string): Promise<EdgeRow[]> {
    const res = await this._run(
      `${BY_SID} RETURN r.doc AS doc, r.sid AS stored_id, r.ns AS stored_ns, r.fa AS fa, r.tb AS tb, r.etype AS et, r.revision AS rev ORDER BY rev`,
      { ns, sid: id },
      [sidKey(ns, id)],
    );
    return res.rows.map(edgeRow);
  }

  /**
   * Read every version after seeking source vertices by a bounded set of edge ids.
   * @param ns (string): the namespace.
   * @param fromLabel (string | null): the source node label the edges must have, or null for any.
   * @param toLabel (string | null): the destination node label the edges must have, or null for any.
   * @param ids (readonly string[]): the edge ids.
   * @return (EdgeRow[] | null): the edge rows, grouped by id in the order given, or null for too many ids.
   */
  async edgeVersions(
    ns: string,
    fromLabel: string | null,
    toLabel: string | null,
    ids: readonly string[],
  ): Promise<EdgeRow[] | null> {
    if (ids.length > SEEK_BATCH) return null;
    if (ids.length === 0) return [];
    const labels: Props = {};
    if (fromLabel !== null) labels.fl = fromLabel;
    if (toLabel !== null) labels.tl = toLabel;
    const where = Object.keys(labels)
      .map((k) => ` AND ${same("r", k, k)}`)
      .join("");
    const rows = await this.chunked(
      `MATCH ()-[r:${EDGE}]->() WHERE r.sid IN $sids AND ${same("r", "ns", "ns")}${where} ` +
        "RETURN r.sid AS sid, r.doc AS doc, r.sid AS stored_id, r.ns AS stored_ns, r.fa AS fa, r.tb AS tb, r.etype AS et",
      { ns, sids: [...new Set(ids)], ...labels },
      "sids",
      ids.map((sid) => sidKey(ns, sid)),
    );
    const byId = new Map<string, EdgeRow[]>();
    for (const row of rows) {
      const sid = row.sid as string;
      const versions = byId.get(sid);
      if (versions) versions.push(edgeRow(row));
      else byId.set(sid, [edgeRow(row)]);
    }
    return ids.flatMap((sid) => byId.get(sid) ?? []);
  }

  async updateCurrentEdge(ns: string, id: string, props: Props): Promise<void> {
    requireKeys(props);
    const merged = await mergedCurrentEdge(this, ns, id, props);
    if (merged === null) return;
    const assignments = ["r.doc = $doc"];
    const params: Props = { ns, sid: id, doc: docOf(merged) };
    for (const [k, v] of Object.entries(scalars(merged))) {
      assignments.push(`r.\`${requireIdentifier(k)}\` = $s_${k}`);
      params[`s_${k}`] = v;
    }
    guardSizes(params);
    params.rows = [{ sid: id }];
    delete params.sid;
    const keys = unset(merged);
    const remove = keys.length ? ` REMOVE ${removes("r", keys)}` : "";
    await this._run(`${SET_BY_SID} AND r.is_current = true${remove} SET ${assignments.join(", ")}`, params);
  }

  async deleteEdges(ns: string, id: string, revisions?: readonly number[]): Promise<number> {
    const only = revisions === undefined ? "" : " AND r.revision IN $revs";
    const res = await this._run(`${BY_SID}${only} DELETE r RETURN count(r) AS n`, {
      ns,
      sid: id,
      ...(revisions === undefined ? {} : { revs: revisions.map(Number) }),
    });
    return toCount(res.rows);
  }

  /**
   * Delete all versions of the given edges by seeking from their source vertices.
   *
   * @param ns (string): the namespace.
   * @param ids (readonly string[]): edge ids.
   * @param sources (readonly string[]): source ids from every version.
   * @return (number): the number of deleted versions.
   */
  async deleteEdgesFrom(ns: string, ids: readonly string[], sources: readonly string[]): Promise<number> {
    if (!ids.length || !sources.length) return 0;
    const res = await this._run(
      `MATCH (a)-[r:${EDGE}]->() WHERE a.id IN $sources AND ${same("r", "ns", "ns")} AND NOT (NOT r.sid IN $sids) DELETE r RETURN count(r) AS n`,
      { ns, sids: [...ids], sources: [...new Set(sources)].map((s) => surrogateKey(ns, s)) },
    );
    return toCount(res.rows);
  }

  async matchEdges(ns: string, options: MatchEdgesOptions): Promise<EdgeRow[]> {
    const {
      from_label,
      to_label,
      type,
      from_id,
      to_id,
      from_in,
      to_in,
      current_only = false,
      equals,
      skip = 0,
      limit = DEFAULT_MATCH_LIMIT,
      id_gt,
    } = options;
    if (emptyEdgeFilter(from_in, to_in)) return [];
    if (walksSortKey(options) && (await this.allKeyed(ns, options.from_label))) {
      return this.walkEdges(ns, options, skip, limit);
    }
    const params: Props = { ns, skip, limit };
    const where: string[] = [];
    let { apat, bpat, unwind, split } = edgeEnds(ns, options, params, where);
    const fromAnchored = from_id != null || from_in != null;
    const toAnchored = to_id != null || to_in != null;
    const filters: Array<[string, unknown]> = [
      ["ns", ns],
      ...(type != null ? ([["etype", type]] as Array<[string, unknown]>) : []),
      ...sortedEntries(equals),
    ];
    if (fromAnchored && !toAnchored) {
      bpat = "";
      if (to_label) filters.push(["tl", to_label]);
    } else if (toAnchored && !fromAnchored) {
      apat = "";
      filters.push(["fl", from_label]);
    } else if (!fromAnchored && !toAnchored) {
      apat += " {ns: $ns}";
    }
    filters.forEach(([key, value], i) => {
      where.push(same("r", key, `eq${i}`));
      params[`eq${i}`] = value;
    });
    if (current_only) where.push("NOT r.is_current <> true");
    if (id_gt != null) {
      where.push("NOT r.sid <= $id_gt");
      params.id_gt = id_gt;
    }
    if (!fromAnchored && !toAnchored) {
      const seek = edgeSeek(from_label, type, equals);
      if (seek) {
        const [key, value] = seek;
        const seeds = await this._run(
          `MATCH (a)-[r:${EDGE} {\`${requireIdentifier(key)}\`: $seek}]->() WHERE ${same("r", "ns", "ns")} RETURN a.id AS source LIMIT $seek_limit`,
          { ns, seek: value, seek_limit: SEEK_BATCH + 1 },
        );
        if (seeds.rows.length <= SEEK_BATCH) {
          const sources = [...new Set(seeds.rows.map((row) => row.source))];
          if (!sources.length) return [];
          unwind = "UNWIND $sources AS __a ";
          apat = `a:${from_label} {id: __a}`;
          params.sources = sources;
          split = "sources";
        }
      }
    }
    const edge = toAnchored && !fromAnchored ? `(${bpat})<-[r:${EDGE}]-(${apat})` : `(${apat})-[r:${EDGE}]->(${bpat})`;
    const query =
      `${unwind}MATCH ${edge} WHERE ${where.join(" AND ")} ` +
      "RETURN r.doc AS doc, r.sid AS stored_id, r.ns AS stored_ns, r.fa AS fa, r.tb AS tb, r.etype AS et, r.`sid` AS __ob, r.revision AS __rev " +
      "ORDER BY __ob, __rev, fa, tb, et SKIP $skip LIMIT $limit";
    return (await this.ordered(query, params, split, ["__ob", "__rev", "fa", "tb", "et"])).map(edgeRow);
  }

  /**
   * Whether every edge from one source label in a namespace has its sort key, so a list may walk it. One read of the namespace's edges answers it for every known source label at once.
   * @param ns (string): the namespace.
   * @param fromLabel (string): the source node label.
   * @return (boolean): false when an edge written before the key existed is stored there.
   */
  private async allKeyed(ns: string, fromLabel: string): Promise<boolean> {
    const slot = (label: string): string => JSON.stringify([ns, label]);
    if (!this.keyed.has(slot(fromLabel))) {
      const labels = [...new Set([...LABELS, fromLabel])].sort(comparePy);
      const params: Props = { ns };
      const lacking = labels.map((label, i) => {
        params[`l${i}`] = label;
        return `(r.fl = $l${i} AND r.\`${edgeSortKey(ns, label)}\` IS NULL)`;
      });
      const res = await this._run(
        `MATCH ()-[r:${EDGE} {ns: $ns}]->() WHERE ${lacking.join(" OR ")} RETURN DISTINCT r.fl AS fl`,
        params,
      );
      const legacy = new Set(res.rows.map((row) => row.fl));
      for (const label of labels) this.keyed.set(slot(label), !legacy.has(label));
    }
    return this.keyed.get(slot(fromLabel))!;
  }

  /**
   * Page a namespace's edges from one source label in id order by walking their sort key's index.
   *
   * @param ns (string): the namespace.
   * @param options (MatchEdgesOptions): the source and destination labels, type, current_only and id_gt filters.
   * @param skip (number): rows to skip.
   * @param limit (number): most rows to return.
   * @return (EdgeRow[]): the edge rows.
   */
  private async walkEdges(ns: string, options: MatchEdgesOptions, skip: number, limit: number): Promise<EdgeRow[]> {
    const key = edgeSortKey(ns, options.from_label);
    const params: Props = { skip, limit };
    let where = [`r.\`${key}\` STARTS WITH ''`];
    if (options.id_gt != null) {
      where = [`r.\`${key}\` > $id_gt`, "NOT r.sid <= $id_gt"];
      params.id_gt = options.id_gt;
    }
    for (const [name, value] of [
      ["tl", options.to_label],
      ["etype", options.type],
    ] as const) {
      if (value == null) continue;
      where.push(same("r", name, name));
      params[name] = value;
    }
    if (options.current_only) where.push("NOT r.is_current <> true");
    const res = await this._run(
      `MATCH ()-[r:${EDGE}]->() WHERE ${where.join(" AND ")} ` +
        "RETURN r.doc AS doc, r.sid AS stored_id, r.ns AS stored_ns, r.fa AS fa, r.tb AS tb, r.etype AS et " +
        `ORDER BY r.\`${key}\` SKIP $skip LIMIT $limit`,
      params,
    );
    return res.rows.map(edgeRow);
  }

  async readPlan(ns: string, plan: StorePlan): Promise<[string, Props, CypherRow[]]> {
    const head = plan.relation ? `(a:${L_ENTITY} {ns: $ns})-[r:${EDGE}]->(b:${L_ENTITY})` : `(a:${L_ENTITY})`;
    const scope = plan.relation ? `${same("r", "ns", "ns")} AND NOT r.is_current <> true` : same("a", "ns", "ns");
    const [where, items, tail, found] = renderPlan(plan, scope, planColumn, PLAN_OPS);
    const query = `MATCH ${head} WHERE ${where} RETURN ${items} ${tail}`;
    const params = { ns, ...found };
    return [query, params, (await this._run(query, params)).rows];
  }

  async childNodes(
    ns: string,
    parentLabel: string,
    parentId: string,
    edgeType: string,
    childLabel: string,
  ): Promise<Props[]> {
    const res = await this._run(
      `MATCH (p:${parentLabel} {id: $iid})-[r:${EDGE}]->(c:${childLabel}) ` +
        `WHERE ${same("r", "ns", "ns")} AND ${same("r", "etype", "et")} RETURN c.doc AS doc, c.sid AS stored_id, c.ns AS stored_ns`,
      { iid: surrogateKey(ns, parentId), ns, et: edgeType },
    );
    return docs(res.rows);
  }

  /**
   * Read the child nodes of many parents along one edge type, a batch of parents per read.
   *
   * @param ns (string): the namespace.
   * @param parentLabel (string): the parents' label.
   * @param parentIds (readonly string[]): the parent ids.
   * @param edgeType (string): the edge type from parent to child.
   * @param childLabel (string): the children's label.
   * @return (Map<string, Props[]>): each parent's children's properties, by parent id, for parents with any.
   */
  async childrenOf(
    ns: string,
    parentLabel: string,
    parentIds: readonly string[],
    edgeType: string,
    childLabel: string,
  ): Promise<Map<string, Props[]>> {
    const out = new Map<string, Props[]>();
    for (const batch of batches(parentIds, SEEK_BATCH)) {
      const res = await this._run(
        `${seek("p", parentLabel, "iids")}-[r:${EDGE}]->(c:${childLabel}) ` +
          `WHERE ${same("r", "ns", "ns")} AND ${same("r", "etype", "et")} RETURN p.sid AS parent, c.doc AS doc, c.sid AS stored_id, c.ns AS stored_ns`,
        { iids: [...new Set(batch.map((i) => surrogateKey(ns, i)))], ns, et: edgeType },
      );
      for (const row of res.rows) {
        const [doc] = docs([row]);
        if (doc === undefined) continue;
        const children = out.get(row.parent as string);
        if (children) children.push(doc);
        else out.set(row.parent as string, [doc]);
      }
    }
    return out;
  }

  async deleteEdgesTouchingByType(ns: string, label: string, id: string, type: string): Promise<void> {
    await this._run(
      `MATCH (t:${label} {id: $iid})-[r:${EDGE}]-(o) WHERE ${same("r", "ns", "ns")} AND ${same("r", "etype", "et")} DELETE r`,
      { iid: surrogateKey(ns, id), ns, et: type },
    );
  }
}
