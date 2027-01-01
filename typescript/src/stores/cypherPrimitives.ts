import { AsyncLocalStorage } from "node:async_hooks";
import { inconsistentSnapshot, STORE_CLOSED_MESSAGE, StoreError, TransientError, ValidationError } from "../errors.js";
import { type CypherLimits, checkRunLimits } from "../internal/cypherGuard.js";
import { comparePy, pyFloatRepr, pyRepr, pyStrip } from "../internal/py.js";
import { L_EDGE_KEY, L_ENTITY, L_ENTITY_KEY, L_EVIDENCE, LABELS } from "../labels.js";
import type { CypherResult, CypherRow, JsonValue } from "../models.js";
import { batches } from "../ops.js";
import {
  type CountEdgesOptions,
  DEFAULT_MATCH_LIMIT,
  type EdgeRow,
  type EdgeWrite,
  type GraphPrimitives,
  type MatchEdgesOptions,
  type MatchNodesOptions,
  type NodeRow,
  type Props,
  type StorePlan,
  type UpsertNodeOptions,
} from "../protocols.js";
import { lookupKeys } from "../resolution.js";
import { decodeEntity } from "../serde.js";
import { renderPlan } from "./plans.js";

export type CounterName =
  | "nodesCreated"
  | "nodesDeleted"
  | "relationshipsCreated"
  | "relationshipsDeleted"
  | "propertiesSet"
  | "labelsAdded"
  | "labelsRemoved";

export const WRITE_COUNTER_NAMES: ReadonlyArray<readonly [CounterName, string]> = [
  ["nodesCreated", "nodes_created"],
  ["nodesDeleted", "nodes_deleted"],
  ["relationshipsCreated", "relationships_created"],
  ["relationshipsDeleted", "relationships_deleted"],
  ["propertiesSet", "properties_set"],
];

export const CONNECT_TIMEOUT = 10;
export const READ_TIMEOUT = 30;
const NO_REPLY = "sent no reply within";
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Check a store's read_timeout: seconds a call may wait for the server past its own query timeout, or null.
 *
 * @param value (unknown): the option value.
 * @return (number | null): the seconds, or null for no bound.
 */
export function checkReadTimeout(value: unknown): number | null {
  if (value === null) return null;
  checkRunLimits(value, 1, "read_");
  return value as number;
}

/**
 * Check a store's busyTimeout: seconds to wait for a lock another process holds; 0 waits not at all.
 *
 * @param value (unknown): the option value.
 * @return (number): the seconds.
 */
export function checkBusyTimeout(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  throw new StoreError(`busy_timeout must be a non-negative number of seconds, got ${pyRepr(value)}`, {
    code: "invalid_setting",
    field: "busy_timeout",
  });
}

/**
 * Await one exchange with a server, failing with store_unreachable when no reply comes in time.
 *
 * @param work (Promise<T>): the exchange.
 * @param seconds (number | null): how long to wait, or null to wait for ever, as a wait past the longest timer does.
 * @param server (string): the server for the message, with any credentials masked.
 * @param onStall (() => void): called when the wait runs out, before the error is thrown.
 * @param where (string): text for the message on where to look, such as the server's log, or "".
 * @return (Promise<T>): the exchange's result.
 */
export async function within<T>(
  work: Promise<T>,
  seconds: number | null,
  server: string,
  onStall: () => void = () => undefined,
  where = "",
): Promise<T> {
  if (seconds === null || seconds * 1000 > MAX_TIMER_MS) return work;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onStall();
      reject(
        new StoreError(
          `the server at ${server} ${NO_REPLY} ${pyFloatRepr(seconds)} seconds; check that it is running and not stalled${where}, or raise read_timeout for slow queries`,
          { code: "store_unreachable" },
        ),
      );
    }, seconds * 1000);
  });
  work.catch(() => undefined);
  try {
    return await Promise.race([work, stalled]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether an error is the one within throws when the wait for a server runs out.
 *
 * @param exc (unknown): the thrown value.
 * @return (boolean): true for a read timeout.
 */
export function noReply(exc: unknown): boolean {
  return exc instanceof StoreError && exc.message.includes(NO_REPLY);
}

const WRITE_BATCH = 500;
export const MAX_WRITE_BYTES = 8 * 1024 * 1024;
const INTERNAL_PROPERTIES: ReadonlySet<string> = new Set(["_lock", "_keys"]);
export const LOOKUP_INDEXES: ReadonlyArray<readonly [string, string]> = [
  [L_EVIDENCE, "target_id"],
  [L_ENTITY_KEY, "key"],
  [L_ENTITY_KEY, "eid"],
];
const UNKEYED = "*";
const ENTITY_KEY_SEP = "\n";

/**
 * The properties of a returned node or relationship, without SelfGraph's internal ones such as _lock.
 *
 * @param properties (Record<string, unknown>): the stored properties.
 * @return (Record<string, unknown>): the properties to return.
 */
export function graphProperties(properties: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(properties).filter(([key]) => !INTERNAL_PROPERTIES.has(key)));
}
/**
 * The match keys of a stored entity, none for a document that is not a readable entity.
 *
 * @param props (Props): the entity's encoded properties.
 * @return (Set<string>): its keys, as lookupKeys derives them.
 */
export function entityKeys(props: Props): Set<string> {
  try {
    const ent = decodeEntity(props);
    return lookupKeys(ent.id, ent.name, ent.aliases, ent.external_ids);
  } catch {
    return new Set();
  }
}

/**
 * The properties to write for a node, with an entity's match keys as _keys, or null when they are not known.
 *
 * @param label (string): the node label.
 * @param props (Props): the encoded properties, which may be a partial update.
 * @return (Props): the properties, with _keys on an entity.
 */
function withKeys(label: string, props: Props): Props {
  if (label !== L_ENTITY) return props;
  const whole = "name" in props && "aliases" in props && "external_ids_json" in props;
  const keys = whole ? [...entityKeys(props)].sort(comparePy) : [];
  return { ...props, _keys: keys.length ? keys : null };
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Render a name as a Cypher label, backtick-quoting it when it is not a plain identifier.
 *
 * @param name (string): the label or type name.
 * @return (string): the rendered Cypher label.
 */
export function quoteLabel(name: string): string {
  if (!name || !pyStrip(name)) throw new ValidationError("label / type names cannot be empty");
  if (IDENT.test(name)) return name;
  return `\`${name.replace(/`/g, "``")}\``;
}

/**
 * Validate that a key or column is a plain identifier before it is interpolated into a query.
 *
 * @param name (string): the property key or order_by column to check.
 * @param what (string): the field label used in the error message.
 * @return (string): the validated name, unchanged.
 */
export function requireIdentifier(name: string, what = "property name"): string {
  if (!IDENT.test(name)) {
    throw new ValidationError(`${what} ${pyRepr(name)} must be a plain identifier of letters, digits, and underscores`);
  }
  return name;
}

/**
 * Reject a property map whose keys are not all plain identifiers.
 *
 * @param props (object): the properties about to be written.
 */
export function requireKeys(props: object): void {
  for (const key of Object.keys(props)) requireIdentifier(key);
}

/**
 * Sorted (key, value) pairs of an equality filter, sorted by key code point.
 *
 * @param equals (Props | null | undefined): the property filter.
 * @return (Array<[string, unknown]>): the sorted entries.
 */
export function sortedEntries(equals: Props | null | undefined): Array<[string, unknown]> {
  return Object.entries(equals ?? {}).sort(([a], [b]) => comparePy(a, b));
}

/**
 * The size of a write row as JSON, refusing one larger than a write statement may carry.
 *
 * @param row (unknown): the row about to be written.
 * @param limit (number): the most bytes one statement may carry.
 * @return (number): the row's size in bytes.
 */
export function rowBytes(row: unknown, limit: number): number {
  const json = JSON.stringify(row, (_key, value) => (typeof value === "bigint" ? String(value) : value)) ?? "";
  const size = Buffer.byteLength(json, "utf8");
  if (size > limit) {
    throw new StoreError(
      `a node or edge row of ${size} bytes is over the ${limit} bytes one write statement may carry; split large property values or text`,
      { code: "write_too_large" },
    );
  }
  return size;
}

/**
 * Split keyed write rows into runs of at most WRITE_BATCH, and maxBytes when given, that share a key, in order.
 *
 * @param rows (Iterable<readonly [K, Props]>): [key, row] pairs; a key change (compared as JSON) starts a new batch.
 * @param maxBytes (number | null): the most bytes of JSON rows one batch may carry, or null for no limit.
 * @return (Array<[K, Props[]]>): [key, rows] batches, one UNWIND statement each.
 */
export function writeBatches<K>(
  rows: Iterable<readonly [K, Props]>,
  maxBytes: number | null = null,
): Array<[K, Props[]]> {
  const batches: Array<[K, Props[]]> = [];
  let lastKey: string | undefined;
  let size = 0;
  for (const [key, row] of rows) {
    const json = JSON.stringify(key);
    const last = batches.at(-1);
    const rowSize = maxBytes === null ? 0 : rowBytes(row, maxBytes);
    if (
      last === undefined ||
      json !== lastKey ||
      last[1].length >= WRITE_BATCH ||
      (maxBytes !== null && size + rowSize > maxBytes)
    ) {
      batches.push([key, [row]]);
      size = 0;
    } else last[1].push(row);
    size += rowSize;
    lastKey = json;
  }
  return batches;
}

/**
 * The n column of the first row as an integer, or 0 when there is no row.
 *
 * @param rows (CypherResult["rows"]): the rows of a count query.
 * @return (number): the count.
 */
export function toCount(rows: CypherResult["rows"]): number {
  const row = rows[0];
  return row ? Math.trunc(Number(row.n)) : 0;
}

/**
 * The n column of each row as a number, keyed by its ns column.
 *
 * @param rows (CypherResult["rows"]): the rows of a count query grouped by namespace.
 * @return (Map<string, number>): the count per namespace.
 */
export function countsByNs(rows: CypherResult["rows"]): Map<string, number> {
  return new Map(rows.filter((row) => row.ns != null).map((row) => [row.ns as string, Math.trunc(Number(row.n))]));
}

/**
 * The n column of each row as a number, keyed by its t column, leaving out rows whose t is not a nonempty string.
 *
 * @param rows (Array<Record<string, unknown>>): the rows of a count query grouped by type.
 * @return (Map<string, number>): the count per type.
 */
export function typeCounts(rows: Array<Record<string, unknown>>): Map<string, number> {
  return new Map(
    rows.flatMap((row) => (typeof row.t === "string" && row.t ? [[row.t, Math.trunc(Number(row.n))] as const] : [])),
  );
}

/**
 * Add one `alias.key = $eqN` clause per equality-filter entry, in sorted key order, and bind its parameter.
 *
 * @param alias (string): the node or relationship variable.
 * @param equals (Props | null | undefined): the property filter.
 * @param where (string[]): the clauses to extend.
 * @param params (Props): the parameters to extend.
 */
function whereEquals(alias: string, equals: Props | null | undefined, where: string[], params: Props): void {
  sortedEntries(equals).forEach(([key, value], i) => {
    where.push(`${alias}.${requireIdentifier(key)} = $eq${i}`);
    params[`eq${i}`] = value;
  });
}

/**
 * Add one `alias.key IN $inN` clause per membership-filter entry, in sorted key order, and bind its parameter.
 *
 * @param alias (string): the node or relationship variable.
 * @param anyOf (Record<string, readonly unknown[]> | null | undefined): property name to the accepted values.
 * @param where (string[]): the clauses to extend.
 * @param params (Props): the parameters to extend.
 */
function whereAnyOf(
  alias: string,
  anyOf: Record<string, readonly unknown[]> | null | undefined,
  where: string[],
  params: Props,
): void {
  sortedEntries(anyOf).forEach(([key, values], i) => {
    where.push(`${alias}.${requireIdentifier(key)} IN $in${i}`);
    params[`in${i}`] = [...(values as unknown[])];
  });
}

/**
 * Add a `column > $id_gt` clause for keyset paging when idGt is given, and bind its parameter.
 *
 * @param column (string): the id column, qualified with its variable.
 * @param idGt (string | null | undefined): the id to resume after, or null for no clause.
 * @param where (string[]): the clauses to extend.
 * @param params (Props): the parameters to extend.
 */
export function whereAfter(column: string, idGt: string | null | undefined, where: string[], params: Props): void {
  if (idGt == null) return;
  where.push(`${column} > $id_gt`);
  params.id_gt = idGt;
}

abstract class CypherRunner {
  protected closed = false;
  protected readTimeout: number | null = null;

  /**
   * Seconds a call may wait for the server: the read timeout plus any query timeout, or null with no bound.
   *
   * @param timeout (number | null): the query's own timeout in seconds, or null.
   * @return (number | null): the seconds.
   */
  protected deadline(timeout: number | null = null): number | null {
    return this.readTimeout === null ? null : this.readTimeout + (timeout ?? 0);
  }

  /** Fail with a plain StoreError once the store is closed, instead of a driver error. */
  protected requireOpen(): void {
    if (this.closed) throw new StoreError(STORE_CLOSED_MESSAGE, { code: "store_closed" });
  }

  /**
   * Run one statement against the engine; subclasses implement it and every primitive goes through it.
   *
   * @param query (string): the Cypher statement.
   * @param params (Record<string, unknown> | null): the query parameters.
   * @return (CypherResult): the rows.
   */
  protected abstract _run(query: string, params?: Record<string, unknown> | null): Promise<CypherResult>;

  /**
   * Run one raw Cypher statement (backend-specific escape hatch); a store without a query timeout ignores it, and the graph checks max_rows on the result.
   *
   * @param query (string): the statement.
   * @param params (Record<string, JsonValue> | null): the query parameters.
   * @param _limits (CypherLimits): timeout and max_rows, applied by stores that support them.
   * @return (CypherResult): the rows.
   */
  async runCypher(
    query: string,
    params?: Record<string, JsonValue> | null,
    _limits: CypherLimits = {},
  ): Promise<CypherResult> {
    return this._run(query, params);
  }

  abstract upsertNode(ns: string, label: string, id: string, props: Props, options?: UpsertNodeOptions): Promise<void>;

  abstract createEdge(
    ns: string,
    type: string,
    fromLabel: string,
    fromId: string,
    toLabel: string,
    toId: string,
    props: Props,
  ): Promise<boolean>;

  async upsertNodes(
    ns: string,
    label: string,
    rows: readonly NodeRow[],
    options: UpsertNodeOptions = {},
  ): Promise<void> {
    for (const [id, props] of rows) await this.upsertNode(ns, label, id, props, options);
  }

  async createEdges(ns: string, fromLabel: string, toLabel: string, rows: readonly EdgeWrite[]): Promise<void> {
    for (const [type, fromId, toId, props] of rows)
      await this.createEdge(ns, type, fromLabel, fromId, toLabel, toId, props);
  }
}

// biome-ignore lint/suspicious/noExplicitAny: TypeScript requires an any[] rest parameter on mixin bases.
type AbstractConstructor<T> = abstract new (...args: any[]) => T;

export interface AutoCommit {
  readonly lockRefreshesReads: boolean;
  readonly isolatesProcesses: boolean;
  lockNode(ns: string, label: string, id: string): Promise<void>;
  holdWriters<T>(fn: () => Promise<T>): Promise<T>;
  requireLease(): void;
  readSnapshot<T>(this: GraphPrimitives, fn: (reader: GraphPrimitives) => Promise<T>): Promise<T>;
  transaction<T>(this: GraphPrimitives, fn: (tx: GraphPrimitives) => Promise<T>): Promise<T>;
  writeQueueKey(): object;
  writeScope(): unknown;
}

const NESTED_WAIT_MS = 5_000;
interface Hold {
  readonly scope: unknown;
  open: boolean;
}
const inWrite = new AsyncLocalStorage<readonly Hold[]>();
const writeQueues = new WeakMap<object, Promise<unknown>>();

type LeaseState = { until: number; closed?: boolean };
type HeldLease = { scope: unknown; state?: LeaseState; owner?: boolean };
const leases = new AsyncLocalStorage<readonly HeldLease[]>();

/**
 * Share the lease deadline with clients that join this write.
 * @param scope (unknown): the server graph that owns the lease.
 * @param state (LeaseState): the deadline updated by lease renewals.
 * @param fn (() => Promise<T>): the write to run.
 * @param owner (boolean): only the acquiring transaction closes the lease for all joined writes.
 * @return (Promise<T>): the result of the write.
 */
export async function withLease<T>(scope: unknown, state: LeaseState, fn: () => Promise<T>, owner = true): Promise<T> {
  const held: HeldLease = { scope, state, owner };
  try {
    return await leases.run([...(leases.getStore() ?? []), held], fn);
  } finally {
    if (owner) state.closed = true;
    delete held.state;
  }
}

/**
 * Close the active owner lease and write hold for a scope synchronously before async unwinding.
 * @param scope (unknown): the server graph whose owning write is finishing.
 * @return (void): nothing.
 */
export function closeLease(scope: unknown): void {
  const held = leases.getStore()?.findLast((entry) => entry.scope === scope && entry.state !== undefined);
  if (!held?.owner || !held.state) return;
  held.state.closed = true;
  delete held.state;
  const hold = inWrite.getStore()?.findLast((entry) => entry.open && entry.scope === scope);
  if (hold) hold.open = false;
}

/**
 * Find the active write lease for a server graph.
 * @param scope (unknown): the server graph shared by the clients.
 * @return (LeaseState | undefined): the lease state, if this write holds the graph.
 */
export function leaseFor(scope: unknown): LeaseState | undefined {
  return leases.getStore()?.findLast((held) => held.scope === scope && held.state !== undefined)?.state;
}

/**
 * Refuse the next statement of a write whose lease has expired or passed to another writer.
 * @param scope (unknown): the server graph shared by clients of this write.
 * @param target (string): the leased graph, as the message names it.
 * @return (void): nothing.
 */
export function checkLease(scope: unknown, target: string): void {
  const lease = leaseFor(scope);
  if (lease && (lease.closed || performance.now() >= lease.until)) {
    throw new TransientError(`lost the write lease on ${target}, so another writer may hold it; retry the write`, {
      code: "write_conflict",
    });
  }
}

/**
 * Whether the running write already keeps a store's other writers out.
 *
 * @param store (AutoCommit): the store.
 * @return (boolean): true inside a write on the store or its server graph.
 */
export function joinsWrite(store: AutoCommit): boolean {
  const scope = store.writeScope();
  return leaseFor(scope) !== undefined || (inWrite.getStore() ?? []).some((hold) => hold.open && hold.scope === scope);
}

/**
 * Wait for a store's turn to write and keep other writers out, unless the running write already holds it. A write that holds another store waits a limited time, so two writes that need each other's store end.
 *
 * @param store (AutoCommit): the store.
 * @param fn (() => Promise<T>): what runs in the turn.
 * @return (Promise<T>): its result, or a write_conflict TransientError when that time runs out.
 */
export function takeTurn<T>(store: AutoCommit, fn: () => Promise<T>): Promise<T> {
  const scope = store.writeScope();
  const state = leaseFor(scope);
  if (state) return withLease(scope, state, fn, false);
  if (joinsWrite(store)) return fn();
  const [key, held] = [store.writeQueueKey(), inWrite.getStore() ?? []];
  let [timer, late]: [NodeJS.Timeout | undefined, boolean] = [undefined, false];
  const run = (writeQueues.get(key) ?? Promise.resolve()).then(async () => {
    clearTimeout(timer);
    if (late) return undefined as never;
    return store.holdWriters(async () => {
      const hold: Hold = { scope, open: true };
      try {
        return await inWrite.run([...held, hold], fn);
      } finally {
        hold.open = false;
      }
    });
  });
  writeQueues.set(
    key,
    run.catch(() => undefined),
  );
  if (!held.some((hold) => hold.open)) return run;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      late = true;
      const seconds = NESTED_WAIT_MS / 1000;
      const text = `another write held this store for ${seconds} seconds while this write held another store; retry the write`;
      reject(new TransientError(text, { code: "write_conflict" }));
    }, NESTED_WAIT_MS);
  });
  return Promise.race([run, expired]);
}

/**
 * Make a store auto-commit: a transaction runs its writes directly on the store, one transaction at a time per store,.
 * @param Base (B): the class to extend.
 * @return (B & AbstractConstructor<AutoCommit>): the auto-commit subclass.
 */
export function autoCommit<B extends AbstractConstructor<object>>(Base: B): B & AbstractConstructor<AutoCommit> {
  abstract class AutoCommitted extends Base implements AutoCommit {
    readonly lockRefreshesReads = false;
    readonly isolatesProcesses: boolean = false;

    async lockNode(_ns: string, _label: string, _id: string): Promise<void> {}

    /**
     * Keep writers in other processes out for one write; a store with no shared lock lets them in.
     *
     * @param fn (() => Promise<T>): the write.
     * @return (Promise<T>): its result.
     */
    holdWriters<T>(fn: () => Promise<T>): Promise<T> {
      return fn();
    }

    /**
     * Hold every SelfGraph writer on this database while reading, so every read sees one committed state. Inside a write on it, whose rows are not all written yet, it raises inconsistent_snapshot.
     *
     * @param fn ((reader: GraphPrimitives) => Promise<T>): the reads.
     * @return (Promise<T>): their result.
     */
    readSnapshot<T>(this: GraphPrimitives, fn: (reader: GraphPrimitives) => Promise<T>): Promise<T> {
      const store = this as GraphPrimitives & AutoCommit;
      if (joinsWrite(store)) return Promise.reject(inconsistentSnapshot(store.constructor.name, true));
      return takeTurn(store, async () => {
        const out = await fn(store);
        store.requireLease();
        return out;
      });
    }

    /** Fail when the write lease this store holds has expired or passed to another writer; a store without one passes. */
    requireLease(): void {}

    /**
     * The object whose queue this store's writes join; a store that shares a backend overrides it.
     *
     * @return (object): the key whose write queue this store joins, which is the store itself by default.
     */
    writeQueueKey(): object {
      return this;
    }

    /**
     * What a running write must hold for this store's writes to join it: its queue, or its server graph.
     *
     * @return (unknown): the queue key, or a value every store object on the same server graph shares.
     */
    writeScope(): unknown {
      return this.writeQueueKey();
    }

    async transaction<T>(this: GraphPrimitives, fn: (tx: GraphPrimitives) => Promise<T>): Promise<T> {
      return takeTurn(this as unknown as AutoCommit, () => fn(this));
    }
  }
  return AutoCommitted;
}

export abstract class AutoCommitStore extends autoCommit(CypherRunner) {}

const EDGE_KEYS_DONE = { id: "backfilled", ns: "" };
export const ENTITY_KEYS_DONE = { id: "backfilled", ns: "" };

export abstract class CypherPrimitives extends CypherRunner implements GraphPrimitives {
  protected readonly nodePageMaps: boolean = false;
  protected readonly countedNodeDelete: boolean = false;
  protected readonly maxWriteBytes: number | null = null;
  protected readonly propertyMaps: boolean = false;

  /**
   * Refuse properties larger than one write statement of this store may carry.
   *
   * @param props (Props): the properties about to be written.
   */
  private requireSize(props: Props): void {
    if (this.maxWriteBytes !== null) rowBytes(props, this.maxWriteBytes);
  }

  /**
   * The RETURN item that reads a node or edge, as its property map when the server mixes other fields into it.
   *
   * @param name (string): the node or edge variable.
   * @return (string): the item, named as the variable.
   */
  private returned(name: string): string {
    return this.propertyMaps ? `properties(${name}) AS ${name}` : name;
  }

  async getNode(ns: string, label: string, id: string): Promise<Props | null> {
    const res = await this._run(`MATCH (n:${label} {id:$id, ns:$ns}) RETURN ${this.returned("n")}`, { id, ns });
    const row = res.rows[0];
    return row ? (row.n as Props) : null;
  }

  async nodeExists(ns: string, label: string, id: string): Promise<boolean> {
    const res = await this._run(`MATCH (n:${label} {id:$id, ns:$ns}) RETURN n.id AS id`, { id, ns });
    return res.rows.length > 0;
  }

  async nodesExist(ns: string, label: string, ids: readonly string[]): Promise<Set<string>> {
    const found = new Set<string>();
    for (const batch of batches([...new Set(ids)], 256)) {
      const res = await this._run(`MATCH (n:${label}) WHERE n.ns=$ns AND n.id IN $ids RETURN n.id AS id`, {
        ns,
        ids: batch,
      });
      for (const row of res.rows) found.add(row.id as string);
    }
    return found;
  }

  /**
   * Take a write lock by bumping a counter outside the entity's properties, forcing concurrent updates on the node to serialize or retry.
   *
   * @param ns (string): the namespace.
   * @param label (string): the node label.
   * @param id (string): the node id.
   */
  async lockNode(ns: string, label: string, id: string): Promise<void> {
    await this._run(`MATCH (n:${label} {id:$id, ns:$ns}) SET n._lock = coalesce(n._lock, 0) + 1`, { id, ns });
  }

  async upsertNode(
    ns: string,
    label: string,
    id: string,
    props: Props,
    options: UpsertNodeOptions = {},
  ): Promise<void> {
    const extra = options.extra_label != null ? `, n:${quoteLabel(options.extra_label)}` : "";
    requireKeys(props);
    const written = withKeys(label, props);
    this.requireSize(written);
    await this._run(`MERGE (n:${label} {id:$id, ns:$ns}) SET n += $props${extra}`, { id, ns, props: written });
    if (label === L_ENTITY) await this.writeEntityKeys(ns, new Map([[id, written._keys as string[] | null]]));
  }

  /**
   * Merge many nodes of one label by id, a batch per statement, and set their properties.
   *
   * @param ns (string): namespace.
   * @param label (string): the primary label matched on.
   * @param rows (readonly NodeRow[]): [node id, properties] pairs.
   * @param options (UpsertNodeOptions): an additional label to add to every node.
   */
  override async upsertNodes(
    ns: string,
    label: string,
    rows: readonly NodeRow[],
    options: UpsertNodeOptions = {},
  ): Promise<void> {
    const extra = options.extra_label != null ? `, n:${quoteLabel(options.extra_label)}` : "";
    for (const [, props] of rows) requireKeys(props);
    const written = rows.map(([id, props]) => [id, withKeys(label, props)] as const);
    for (const [, batch] of writeBatches(
      written.map(([id, props]) => [null, { id, props }] as const),
      this.maxWriteBytes,
    )) {
      await this._run(`UNWIND $rows AS row MERGE (n:${label} {id: row.id, ns: $ns}) SET n += row.props${extra}`, {
        rows: batch,
        ns,
      });
    }
    if (label === L_ENTITY) {
      await this.writeEntityKeys(ns, new Map(written.map(([id, props]) => [id, props._keys as string[] | null])));
    }
  }

  /**
   * Replace the EntityKey nodes of some entities, one per match key, or one unkeyed node when keys are not known.
   *
   * @param ns (string): namespace.
   * @param keys (ReadonlyMap<string, string[] | null>): each entity id's match keys, or null when they are not known.
   */
  private async writeEntityKeys(ns: string, keys: ReadonlyMap<string, string[] | null>): Promise<void> {
    const rows = [...keys].map(([id, known]) => [null, { id, keys: known ?? [UNKEYED] }] as const);
    for (const [, batch] of writeBatches(rows)) {
      await this._run(
        `UNWIND $rows AS row MATCH (k:${L_ENTITY_KEY} {ns: $ns, eid: row.id}) WHERE NOT k.key IN row.keys DELETE k`,
        { rows: batch, ns },
      );
      await this._run(
        "UNWIND $rows AS row UNWIND row.keys AS key " +
          `MERGE (k:${L_ENTITY_KEY} {id: row.id + $sep + key, ns: $ns}) ON CREATE SET k.key = key, k.eid = row.id`,
        { rows: batch, ns, sep: ENTITY_KEY_SEP },
      );
    }
  }

  /**
   * Create or update many edges, a batch per statement and edge type, skipping rows with a missing endpoint.
   *
   * @param ns (string): namespace.
   * @param fromLabel (string): source node label.
   * @param toLabel (string): destination node label.
   * @param rows (readonly EdgeWrite[]): [edge type, source id, destination id, properties] rows.
   */
  override async createEdges(
    ns: string,
    fromLabel: string,
    toLabel: string,
    rows: readonly EdgeWrite[],
  ): Promise<void> {
    for (const [, , , props] of rows) requireKeys(props);
    const keyed = rows.map(([type, fromId, toId, props]) => {
      const row = { f: fromId, t: toId, rid: props.id ?? null, rev: props.revision ?? null, props };
      return [[type, "id" in props && "revision" in props], row] as const;
    });
    const match = `UNWIND $rows AS row MATCH (a:${fromLabel} {id: row.f, ns: $ns}), (b:${toLabel} {id: row.t, ns: $ns}) `;
    const batches = writeBatches(keyed, this.maxWriteBytes);
    await this.writeEdgeKeys(
      ns,
      fromLabel,
      rows.map(([, fromId, , props]) => [fromId, props]),
    );
    for (const [[type, versioned], batch] of batches) {
      const rel = quoteLabel(type);
      const write = versioned
        ? `MERGE (a)-[r:${rel} {id: row.rid, ns: $ns, revision: row.rev}]->(b)`
        : `CREATE (a)-[r:${rel}]->(b)`;
      await this._run(`${match}${write} SET r += row.props`, { rows: batch, ns });
    }
  }

  async removeNodeLabel(ns: string, label: string, id: string, dropLabel: string): Promise<void> {
    await this._run(`MATCH (n:${label} {id:$id, ns:$ns}) REMOVE n:${quoteLabel(dropLabel)}`, { id, ns });
  }

  async matchNodes(ns: string, label: string, options: MatchNodesOptions = {}): Promise<Props[]> {
    const { equals, any_of, skip = 0, limit = DEFAULT_MATCH_LIMIT, id_gt } = options;
    const where = ["n.ns = $ns"];
    const params: Props = { ns, skip, limit };
    whereEquals("n", equals, where, params);
    whereAnyOf("n", any_of, where, params);
    whereAfter("n.id", id_gt, where, params);
    const page = this.nodePageMaps ? "WITH n" : "RETURN n";
    const projection = this.nodePageMaps ? " RETURN properties(n) AS n" : "";
    const query = `MATCH (n:${label}) WHERE ${where.join(" AND ")} ${page} ORDER BY n.id SKIP $skip LIMIT $limit${projection}`;
    const res = await this._run(query, params);
    return res.rows.map((r) => (this.nodePageMaps ? graphProperties(r.n as Props) : (r.n as Props)));
  }

  /**
   * Read the entities sharing a match key with some keys, and any entity stored without known keys, by EntityKey.
   *
   * @param ns (string): the namespace.
   * @param keys (Iterable<string>): the match keys, as lookupKeys derives them.
   * @return (Props[]): the matching entities' properties.
   */
  async entitiesMatching(ns: string, keys: Iterable<string>): Promise<Props[]> {
    const project = this.nodePageMaps ? " RETURN properties(n) AS n" : " RETURN n";
    const res = await this._run(
      `MATCH (k:${L_ENTITY_KEY}) WHERE k.ns = $ns AND k.key IN $keys WITH DISTINCT k.eid AS eid ` +
        `MATCH (n:${L_ENTITY} {id: eid, ns: $ns})${project}`,
      { ns, keys: [...new Set([...keys, UNKEYED])].sort(comparePy) },
    );
    return res.rows.map((r) => (this.nodePageMaps ? graphProperties(r.n as Props) : (r.n as Props)));
  }

  async countNodesInNs(ns: string, label: string): Promise<number> {
    const res = await this._run(`MATCH (n:${label}) WHERE n.ns = $ns RETURN count(n) AS n`, { ns });
    return Number(res.rows[0]?.n ?? 0);
  }

  async countEdgeVersionsInNs(ns: string): Promise<[string, string, boolean, number][]> {
    const res = await this._run(
      "MATCH (a)-[r]->(b) WHERE r.ns = $ns UNWIND labels(a) AS fl UNWIND labels(b) AS tl " +
        "WITH fl, tl, r WHERE fl IN $labels AND tl IN $labels RETURN fl, tl, " +
        "coalesce(r.is_current, false) AS active, count(*) AS n",
      { ns, labels: [...LABELS] },
    );
    return res.rows.map((row) => [String(row.fl), String(row.tl), row.active === true, Number(row.n)]);
  }

  /**
   * Count a namespace's entities by stored type and its current relations between entities by type, in the database.
   *
   * @param ns (string): namespace.
   * @return ([Map<string, number>, Map<string, number>]): the count of each entity type, and of each relation type.
   */
  async catalog(ns: string): Promise<[Map<string, number>, Map<string, number>]> {
    const entities = await this._run(`MATCH (n:${L_ENTITY} {ns: $ns}) RETURN n.type AS t, count(*) AS n`, { ns });
    const relations = await this._run(
      `MATCH (a:${L_ENTITY} {ns: $ns})-[r]->(b:${L_ENTITY} {ns: $ns}) WHERE r.is_current = true RETURN type(r) AS t, count(*) AS n`,
      { ns },
    );
    return [typeCounts(entities.rows), typeCounts(relations.rows)];
  }

  async countNodesByNs(label: string): Promise<Map<string, number>> {
    const res = await this._run(`MATCH (n:${label}) WHERE n.ns IS NOT NULL RETURN n.ns AS ns, count(n) AS n`);
    return countsByNs(res.rows);
  }

  /** Write the missing EdgeKey nodes of edges stored before edge keys once, then a marker so later opens skip it. */
  protected async backfillEdgeKeys(): Promise<void> {
    const done = await this._run(`MATCH (k:${L_EDGE_KEY} {id:$id, ns:$ns}) RETURN k.id AS id`, EDGE_KEYS_DONE);
    if (done.rows.length) return;
    for (const label of LABELS) {
      await this._run(
        `MATCH (a:${label})-[r]->() WHERE r.id IS NOT NULL AND r.ns IS NOT NULL ` +
          "WITH DISTINCT r.id AS rid, r.ns AS ns, a.id AS src " +
          `MERGE (k:${L_EDGE_KEY} {id: rid, ns: ns}) ON CREATE SET k.label = $label, k.src = src`,
        { label },
      );
    }
    await this._run(`MERGE (k:${L_EDGE_KEY} {id:$id, ns:$ns})`, EDGE_KEYS_DONE);
  }

  /** Write the EntityKey nodes of entities stored before entity keys once, then a marker so later opens skip it. */
  protected async backfillEntityKeys(): Promise<void> {
    const done = await this._run(`MATCH (k:${L_ENTITY_KEY} {id:$id, ns:$ns}) RETURN k.id AS id`, ENTITY_KEYS_DONE);
    if (done.rows.length) return;
    await this._run(
      `MATCH (n:${L_ENTITY}) WHERE n.id IS NOT NULL AND n.ns IS NOT NULL ` +
        "UNWIND coalesce(n._keys, [$unkeyed]) AS key " +
        `MERGE (k:${L_ENTITY_KEY} {id: n.id + $sep + key, ns: n.ns}) ON CREATE SET k.key = key, k.eid = n.id`,
      { unkeyed: UNKEYED, sep: ENTITY_KEY_SEP },
    );
    await this._run(`MERGE (k:${L_ENTITY_KEY} {id:$id, ns:$ns})`, ENTITY_KEYS_DONE);
  }

  /**
   * Delete the EdgeKey nodes of deleted edges, keeping each one whose source still has an edge with its id.
   *
   * @param ns (string): namespace.
   * @param ids (readonly unknown[]): the deleted edge ids.
   */
  private async dropEdgeKeys(ns: string, ids: readonly unknown[]): Promise<void> {
    if (!ids.length) return;
    const keys = await this._run(
      `MATCH (k:${L_EDGE_KEY}) WHERE k.ns = $ns AND k.id IN $ids RETURN k.id AS id, k.label AS label, k.src AS src`,
      { ns, ids: [...ids] },
    );
    const live = new Set<unknown>();
    for (const label of new Set(keys.rows.map((r) => r.label).filter(Boolean))) {
      const rows = keys.rows.filter((r) => r.label === label).map((r) => ({ id: r.id, src: r.src }));
      const res = await this._run(
        `UNWIND $rows AS row MATCH (a:${quoteLabel(label as string)} {id: row.src, ns: $ns})-[r]->() ` +
          "WHERE r.id = row.id AND r.ns = $ns RETURN DISTINCT row.id AS id",
        { rows, ns },
      );
      for (const r of res.rows) live.add(r.id);
    }
    const doomed = keys.rows.map((r) => r.id).filter((id) => !live.has(id));
    if (doomed.length)
      await this._run(`MATCH (k:${L_EDGE_KEY}) WHERE k.ns = $ns AND k.id IN $ids DELETE k`, { ns, ids: doomed });
  }

  /**
   * Detach-delete the matching nodes, then the EdgeKey nodes of the edges they touched and any EntityKey nodes.
   *
   * @param ns (string): namespace.
   * @param label (string): node label.
   * @param where (string): the condition on n.
   * @param params (Props): the condition's parameters.
   * @param counted (boolean): return the deleted count from the delete statement itself.
   * @return (Promise<number>): the number deleted when counted, else 0.
   */
  private async detachDelete(
    ns: string,
    label: string,
    where: string,
    params: Props,
    counted: boolean,
  ): Promise<number> {
    const edges = await this._run(
      `MATCH (n:${label})-[r]-() WHERE ${where} AND r.id IS NOT NULL RETURN DISTINCT r.id AS id`,
      params,
    );
    const entities =
      label === L_ENTITY
        ? (await this._run(`MATCH (n:${label}) WHERE ${where} RETURN n.id AS id`, params)).rows.map((r) => r.id)
        : [];
    const res = await this._run(
      `MATCH (n:${label}) WHERE ${where} DETACH DELETE n${counted ? " RETURN count(n) AS n" : ""}`,
      params,
    );
    await this.dropEdgeKeys(
      ns,
      edges.rows.map((r) => r.id),
    );
    for (const ids of batches(entities, WRITE_BATCH)) {
      await this._run(`MATCH (k:${L_ENTITY_KEY}) WHERE k.ns = $ns AND k.eid IN $ids DELETE k`, { ns, ids });
    }
    return counted ? toCount(res.rows) : 0;
  }

  async deleteNode(ns: string, label: string, id: string): Promise<void> {
    await this.deleteNodes(ns, label, [id]);
  }

  async deleteNodes(ns: string, label: string, ids: readonly string[]): Promise<void> {
    if (ids.length) await this.detachDelete(ns, label, "n.ns = $ns AND n.id IN $ids", { ns, ids }, false);
  }

  async deleteNodesBy(ns: string, label: string, equals: Props): Promise<number> {
    const where = ["n.ns = $ns"];
    const params: Props = { ns };
    whereEquals("n", equals, where, params);
    if (this.countedNodeDelete) return this.detachDelete(ns, label, where.join(" AND "), params, true);
    const count = await this._run(`MATCH (n:${label}) WHERE ${where.join(" AND ")} RETURN count(n) AS n`, params);
    const n = toCount(count.rows);
    if (n) await this.detachDelete(ns, label, where.join(" AND "), params, false);
    return n;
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
    requireKeys(props);
    this.requireSize(props);
    await this.writeEdgeKeys(ns, fromLabel, [[fromId, props]]);
    const match = `MATCH (a:${fromLabel} {id:$from, ns:$ns}), (b:${toLabel} {id:$to, ns:$ns}) `;
    const params: Record<string, unknown> = { from: fromId, to: toId, ns, props };
    let write: string;
    if ("id" in props && "revision" in props) {
      write =
        `MERGE (a)-[r:${quoteLabel(type)} {id:$rid, ns:$ns, revision:$rev}]->(b) ` +
        "SET r += $props RETURN r.id AS id";
      params.rid = props.id;
      params.rev = props.revision;
    } else {
      write = `CREATE (a)-[r:${quoteLabel(type)}]->(b) SET r += $props RETURN r.id AS id`;
    }
    const res = await this._run(match + write, params);
    return res.rows.length > 0;
  }

  /**
   * Record the source node of each edge id in an EdgeKey node, so a by-id read seeks it instead of a scan.
   *
   * @param ns (string): namespace.
   * @param fromLabel (string): source node label.
   * @param rows (readonly [string, Props][]): [source id, edge properties] pairs; edges without an id are skipped.
   */
  private async writeEdgeKeys(
    ns: string,
    fromLabel: string,
    rows: readonly (readonly [string, Props])[],
  ): Promise<void> {
    const sources = new Map<unknown, string>();
    for (const [fromId, props] of rows) if ((props.id ?? null) !== null) sources.set(props.id, fromId);
    for (const [, batch] of writeBatches([...sources].map(([rid, f]) => [null, { rid, f }] as const))) {
      await this._run(
        `UNWIND $rows AS row MERGE (k:${L_EDGE_KEY} {id: row.rid, ns: $ns}) SET k.label = $fl, k.src = row.f`,
        { rows: batch, ns, fl: fromLabel },
      );
    }
  }

  /**
   * Read an edge id's source node from its EdgeKey node, so a by-id statement expands only that node.
   *
   * @param ns (string): namespace.
   * @param id (string): edge id.
   * @return (Promise<[string, Record<string, unknown>] | null>): the edge pattern and its parameters, or null when no edge has that id.
   */
  private async byId(ns: string, id: string): Promise<[string, Record<string, unknown>] | null> {
    const res = await this._run(`MATCH (k:${L_EDGE_KEY} {id:$id, ns:$ns}) RETURN k.label AS label, k.src AS src`, {
      id,
      ns,
    });
    const row = res.rows[0];
    if (!row) return null;
    return [
      `(a:${quoteLabel(row.label as string)} {id:$src, ns:$ns})-[r {id:$id, ns:$ns}]->(b)`,
      { id, ns, src: row.src },
    ];
  }

  async getCurrentEdge(ns: string, id: string): Promise<EdgeRow | null> {
    const found = await this.byId(ns, id);
    if (found === null) return null;
    const [pattern, params] = found;
    const res = await this._run(
      `MATCH ${pattern} WHERE r.is_current = true RETURN ${this.returned("r")}, a.id AS from_e, b.id AS to_e, type(r) AS t LIMIT 1`,
      params,
    );
    const row = res.rows[0];
    return row ? edgeRow(row) : null;
  }

  async listEdgeVersions(ns: string, id: string): Promise<EdgeRow[]> {
    const found = await this.byId(ns, id);
    if (found === null) return [];
    const [pattern, params] = found;
    const res = await this._run(
      `MATCH ${pattern} RETURN ${this.returned("r")}, a.id AS from_e, b.id AS to_e, type(r) AS t ORDER BY r.revision`,
      params,
    );
    return res.rows.map(edgeRow);
  }

  /**
   * Read edge versions for a bounded list of ids in one query.
   *
   * @param ns (string): namespace.
   * @param fromLabel (string | null): source label, or null for any.
   * @param toLabel (string | null): target label, or null for any.
   * @param ids (readonly string[]): edge ids.
   * @return (Promise<EdgeRow[] | null>): rows grouped by requested id, or null for more than 256 ids.
   */
  async edgeVersions(
    ns: string,
    fromLabel: string | null,
    toLabel: string | null,
    ids: readonly string[],
  ): Promise<EdgeRow[] | null> {
    if (ids.length > 256) return null;
    if (!ids.length) return [];
    const fromPattern = fromLabel === null ? "" : `:${quoteLabel(fromLabel)}`;
    const toPattern = toLabel === null ? "" : `:${quoteLabel(toLabel)}`;
    const result = await this._run(
      `MATCH (a${fromPattern})-[r]->(b${toPattern}) WHERE r.ns = $ns AND r.id IN $ids ` +
        `RETURN ${this.returned("r")}, a.id AS from_e, b.id AS to_e, type(r) AS t`,
      { ns, ids },
    );
    const order = new Map(ids.map((id, i) => [id, i]));
    return result.rows.map(edgeRow).sort((a, b) => order.get(a.props.id as string)! - order.get(b.props.id as string)!);
  }

  async updateCurrentEdge(ns: string, id: string, props: Props): Promise<void> {
    requireKeys(props);
    this.requireSize(props);
    const found = await this.byId(ns, id);
    if (found === null) return;
    const [pattern, params] = found;
    await this._run(`MATCH ${pattern} WHERE r.is_current = true SET r += $props`, { ...params, props });
  }

  async deleteEdges(ns: string, id: string, revisions?: readonly number[]): Promise<number> {
    const found = await this.byId(ns, id);
    if (found === null) return 0;
    const [pattern, params] = found;
    if (revisions !== undefined) {
      const query = `MATCH ${pattern} WHERE r.revision IN $revs DELETE r RETURN count(r) AS n`;
      return toCount((await this._run(query, { ...params, revs: revisions.map(Number) })).rows);
    }
    const res = await this._run(`MATCH ${pattern} DELETE r RETURN count(r) AS n`, params);
    await this._run(`MATCH (k:${L_EDGE_KEY} {id:$id, ns:$ns}) DELETE k`, { id, ns });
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
    const blabel = to_label ? `:${to_label}` : "";
    const where = ["r.ns = $ns"];
    const params: Props = { ns, skip, limit };
    if (current_only) where.push("r.is_current = true");
    if (from_id != null) {
      where.push("a.id = $from_e");
      params.from_e = from_id;
    }
    if (to_id != null) {
      where.push("b.id = $to_e");
      params.to_e = to_id;
    }
    if (from_in != null) {
      where.push("a.id IN $from_in");
      params.from_in = [...from_in];
    }
    if (to_in != null) {
      where.push("b.id IN $to_in");
      params.to_in = [...to_in];
    }
    if (type != null) {
      where.push("type(r) = $etype");
      params.etype = type;
    }
    whereEquals("r", equals, where, params);
    whereAfter("r.id", id_gt, where, params);
    const query =
      `MATCH (a:${from_label})-[r]->(b${blabel}) WHERE ${where.join(" AND ")} ` +
      `RETURN ${this.returned("r")}, a.id AS from_e, b.id AS to_e, type(r) AS t ` +
      "ORDER BY r.id, r.revision, from_e, to_e, t SKIP $skip LIMIT $limit";
    const res = await this._run(query, params);
    return res.rows.map(edgeRow);
  }

  async countEdgesByNs(
    fromLabel: string,
    toLabel: string,
    options: CountEdgesOptions = {},
  ): Promise<Map<string, number>> {
    const current = options.current_only ? " AND r.is_current = true" : "";
    const res = await this._run(
      `MATCH (:${fromLabel})-[r]->(:${toLabel}) WHERE r.ns IS NOT NULL${current} RETURN r.ns AS ns, count(r) AS n`,
    );
    return countsByNs(res.rows);
  }

  async readPlan(ns: string, plan: StorePlan): Promise<[string, Props, CypherRow[]]> {
    const head = `MATCH (a:${L_ENTITY})${plan.relation ? `-[r]->(b:${L_ENTITY})` : ""}`;
    const scope = plan.relation ? "r.ns = $ns AND r.is_current = true" : "a.ns = $ns";
    const [where, items, tail, found] = renderPlan(plan, scope, (alias, field) =>
      alias === "r" && field === "type" ? "type(r)" : `${alias}.${field}`,
    );
    const query = `${head} WHERE ${where} RETURN ${items} ${tail}`;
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
      `MATCH (p:${parentLabel} {id:$id, ns:$ns})-[:${edgeType}]->(c:${childLabel}) RETURN ${this.returned("c")}`,
      { id: parentId, ns },
    );
    return res.rows.map((r) => r.c as Props);
  }

  async deleteEdgesTouchingByType(ns: string, label: string, id: string, type: string): Promise<void> {
    const match = `MATCH (t:${label} {id:$id, ns:$ns}) MATCH (x)-[e:${type}]-(t) `;
    const edges = await this._run(`${match}WHERE e.id IS NOT NULL RETURN DISTINCT e.id AS id`, { id, ns });
    await this._run(`${match}DELETE e`, { id, ns });
    await this.dropEdgeKeys(
      ns,
      edges.rows.map((r) => r.id),
    );
  }
}

/**
 * An edge from an r, from_e (from id), to_e (to id) and t (edge type) row.
 *
 * @param row (CypherRow): the row.
 * @return (EdgeRow): the edge.
 */
function edgeRow(row: CypherRow): EdgeRow {
  return {
    props: row.r as Props,
    from_id: row.from_e as string,
    to_id: row.to_e as string,
    type: row.t as string,
  };
}
