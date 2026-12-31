import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  errorMessage,
  escapeControls,
  maskUri,
  SelfGraphError,
  StoreError,
  selfgraphCommand,
  splitScheme,
  ValidationError,
} from "../errors.js";
import {
  BLANK,
  blankLexicalTokens,
  type CypherLimits,
  cypherRowsError,
  cypherTimeoutError,
  referencedParams,
  timeoutMs,
} from "../internal/cypherGuard.js";
import { activeStores } from "../internal/execution.js";
import { realTarget } from "../internal/filePath.js";
import { Lazy } from "../internal/lazy.js";
import { log } from "../internal/log.js";
import { isMissing, loadOptional, packageRequire } from "../internal/optional.js";
import { comparePy, pyJsonDumps, pyRepr, pyStr } from "../internal/py.js";
import { L_ENTITY, L_WRITE_GENERATION } from "../labels.js";
import { type CypherResult, type CypherRow, checkResultDepth, type JsonValue } from "../models.js";
import { batches, PAGE } from "../ops.js";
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
import { checkOptions, keysOf } from "../validate.js";
import {
  AutoCommitStore,
  checkBusyTimeout,
  countsByNs,
  entityKeys,
  quoteLabel,
  requireIdentifier,
  requireKeys,
  sortedEntries,
  toCount,
  typeCounts,
  whereAfter,
  writeBatches,
} from "./cypherPrimitives.js";
import { docs, edgeRow, firstDoc, mergedCurrentEdge, parseDoc } from "./docRows.js";
import { normalizeRow, readTables } from "./kuzuValues.js";
import { renderPlan } from "./plans.js";

const SCHEMA = [
  "CREATE NODE TABLE IF NOT EXISTS N(pk STRING, id STRING, ns STRING, label STRING, doc STRING, PRIMARY KEY(pk))",
  "CREATE REL TABLE IF NOT EXISTS R(FROM N TO N, sid STRING, ns STRING, etype STRING, " +
    "is_current BOOLEAN, revision INT64, doc STRING)",
  "CREATE NODE TABLE IF NOT EXISTS K(pk STRING, ns STRING, key STRING, eid STRING, PRIMARY KEY(pk))",
  "CREATE NODE TABLE IF NOT EXISTS E(pk STRING, src STRING, PRIMARY KEY(pk))",
  "CREATE NODE TABLE IF NOT EXISTS WriteGeneration(pk STRING, id STRING, ns STRING, label STRING, token UUID, PRIMARY KEY(pk))",
];
const EDGE_KEYS_DONE = "";
const BACKFILL_EDGE_KEYS =
  "MATCH (a:N)-[r:R]->(:N) WHERE r.sid IS NOT NULL AND r.ns IS NOT NULL " +
  "WITH DISTINCT concat(r.ns, $sep, r.sid) AS k, a.pk AS src MERGE (e:E {pk: k}) ON CREATE SET e.src = src";
const MOVE_TOKENS =
  "MATCH (n:N) WHERE n.label = $label MERGE (w:WriteGeneration {pk: n.pk}) " +
  "ON CREATE SET w.id = n.id, w.ns = n.ns, w.label = n.label SET w.token = gen_random_uuid() DELETE n";
const TOKEN_DOC = `concat('{"id": "', n.id, '", "token": "', regexp_replace(CAST(n.token AS STRING), '-', '', 'g'), '"}')`;
const SEEK_BATCH = 256;
/** The most held bytes before a write group commits what it has, and the most rows per held statement. */
export const HELD = { bytes: 64 * 1024 ** 2, rows: 4096 };

interface KuzuQueryResult {
  getAll(): Promise<Array<Record<string, unknown>>>;
  getColumnNames(): Promise<string[]> | string[];
  getColumnDataTypes(): Promise<string[]> | string[];
  getNumTuples(): number;
  close?(): void;
}

interface KuzuPreparedStatement {
  isSuccess(): boolean;
}

export interface KuzuConnection {
  init(): Promise<void>;
  query(statement: string): Promise<KuzuQueryResult | KuzuQueryResult[]>;
  prepare(statement: string): Promise<KuzuPreparedStatement>;
  execute(
    prepared: KuzuPreparedStatement,
    params: Record<string, unknown>,
  ): Promise<KuzuQueryResult | KuzuQueryResult[]>;
  close?(): Promise<void> | void;
  setQueryTimeout(timeoutInMs: number): void;
  _connection?: { setQueryTimeout(timeoutInMs: number): void };
}

export interface KuzuStoreOptions {
  /** Buffer pool size in bytes; 0 lets Kuzu pick. */
  buffer_pool_size?: number | undefined;
  /** Largest size the database may grow to in bytes; set it to open many databases at once, since each reserves this much virtual memory (8 TB by default). */
  max_db_size?: number | undefined;
  compression?: boolean | undefined;
  read_only?: boolean | undefined;
  /** Seconds to wait for another process to close the file before store_locked; 0 waits not at all. Default 0. A file others only read opens read-only once the wait ends. */
  busyTimeout?: number | undefined;
}

const OPTION_KEYS = keysOf<KuzuStoreOptions>({
  buffer_pool_size: true,
  max_db_size: true,
  compression: true,
  read_only: true,
  busyTimeout: true,
});

interface KuzuDatabase {
  init(): Promise<void>;
  close?(): Promise<void> | void;
}

interface KuzuModule {
  Database: new (
    path: string,
    bufferManagerSize?: number,
    enableCompression?: boolean,
    readOnly?: boolean,
    maxDBSize?: number,
    autoCheckpoint?: boolean,
    checkpointThreshold?: number,
  ) => KuzuDatabase;
  Connection: new (db: KuzuDatabase) => KuzuConnection;
  readonly VERSION?: unknown;
}

/** A guard that refuses reads once another process wrote a database opened read-only. */
export interface FileHold {
  check(): void;
}

interface KuzuDatabaseOptions {
  buffer_pool_size: number;
  compression: boolean;
  read_only: boolean;
  max_db_size: number;
}

const DATABASES = new Map<string | symbol, KuzuDatabase>();
const DATABASE_OPTIONS = new Map<string | symbol, KuzuDatabaseOptions>();
const HOLDS = new Map<string | symbol, FileHold>();
const SAVERS = new Map<string | symbol, Saver>();
const OPEN_STORES = new Map<string | symbol, Set<KuzuStore>>();
const WRITE_QUEUES = new Map<string | symbol, object>();
const PATH_QUEUES = new Map<string | symbol, Promise<unknown>>();
const OPENING = new Map<string | symbol, Promise<unknown>>();
const MAX_SKIP = 10_000_000;
const RECONNECT_EVERY = 500;
const DEFAULT_CHECKPOINT_THRESHOLD = 16 * 1024 ** 2;
const CHECKPOINT_POOL_DIVISOR = 512;
const REOPEN_WAIT_MS = 5000;
const MAX_DB_SIZE_DEFAULT = 8_796_093_022_208;
const NOW = "RETURN current_timestamp() AS now";
const CHECKPOINT = /(?<!\w)CHECKPOINT(?!\w)/i;
const KEEP_LOG_ON_CLOSE = "CALL force_checkpoint_on_close=false";
const CLOCK_TICK_MS = 20;
const KUZU_VERSION = /^([0-9]+)\.([0-9]+)(?:\.([0-9]+))?/;
const MULTI_STATEMENT = (engine: string) =>
  `${engine} runs one statement per query; pass one statement, not several joined by ';'`;

/** The package an embedded store loads, and how its messages name the engine and the install. */
export interface EnginePackage {
  readonly store: string;
  readonly engine: string;
  readonly module: string;
  readonly minimum: readonly number[];
  readonly missing: string;
  readonly upgrade: string;
  readonly checkpointsSafely?: boolean;
}

/** The queued writes of one write group, and whether the group ended while a promise it started still runs. */
type Row = Record<string, unknown>;

class Writes extends Array<readonly [string, Record<string, unknown>]> {
  ended = false;
  held = false;
  nested = 0;
  size = 0;

  /**
   * Take the queued statements, so what is queued during their commit waits for the next one.
   *
   * @return (Array<[string, Row]>): the statements and their parameters, in order.
   */
  take(): Array<readonly [string, Row]> {
    const taken = Array.from(this);
    this.length = 0;
    this.size = 0;
    return taken;
  }
}

/**
 * Join the held statements between two that must keep their place: a deletion, an update, or one written alone, and a merge of an edge that an earlier merge wrote with is_current null where this one has a value, or the reverse.
 *
 * @param writes (Array<[string, Row]>): the statements and their parameters, in order.
 * @return (Array<[string, Record<string, unknown>]>): fewer statements that leave the same graph, except for an edge joined keeps.
 */
function grouped(writes: ReadonlyArray<readonly [string, Row]>): Array<[string, Row]> {
  const done: Array<[string, Row]> = [];
  let run: Array<[string, Row]> = [];
  let merged = new Map<unknown, boolean>();
  for (const [query, params] of writes) {
    const alone = !WRITES.has(query);
    const rows = !alone && query.includes(MERGE_EDGES) ? (params.rows as Row[]) : [];
    const isNull = rows[0]?.isc == null;
    if (alone || rows.some((row) => (merged.get(row.k) ?? isNull) !== isNull)) {
      done.push(...joined(run));
      run = [];
      merged = new Map();
    }
    for (const row of rows) merged.set(row.k, isNull);
    (alone ? done : run).push([query, params]);
  }
  return [...done, ...joined(run)];
}

/**
 * Join the held statements that differ only in their rows or labels, since every edge statement scans the node table once for its endpoints. Rows with nulls in other columns stay apart, so every statement binds one type per column.
 *
 * Nodes go first and merged edges last, so an edge finds its endpoints and a merge finds an edge created before it. An edge written before its endpoints may so be kept, where a group that holds nothing drops it.
 *
 * @param writes (Array<[string, Record<string, unknown>]>): the statements and their parameters, in order.
 * @return (Array<[string, Record<string, unknown>]>): fewer statements that leave the same graph, except for an edge joined keeps.
 */
function joined(writes: Array<[string, Row]>): Array<[string, Row]> {
  const groups = new Map<string, [string, Row, Row[]]>();
  for (const [given, { rows: list, ...shared }] of writes) {
    let query = given;
    let rows = list as Row[];
    if (query.startsWith(EDGE_ROWS)) {
      const { fl, tl } = shared;
      delete shared.fl;
      delete shared.tl;
      query = query.replace("$fl", "row.fl").replace("$tl", "row.tl");
      rows = rows.map((row) => ({ ...row, fl, tl }));
    } else if (query === UPSERT_NODES) {
      const { label } = shared;
      delete shared.label;
      query = query.replace("$label", "row.label");
      rows = rows.map((row) => ({ ...row, label }));
    }
    const key = JSON.stringify([query, shared, Object.values(rows[0] ?? {}).map((value) => value == null)]);
    const group = groups.get(key) ?? [query, shared, []];
    for (const row of rows) group[2].push(row);
    groups.set(key, group);
  }
  const ranked: Array<[number, string, Row]> = [];
  for (const [query, shared, all] of groups.values()) {
    const node = "pk" in all[0]!;
    const rank = node ? 0 : query.includes(MERGE_EDGES) ? 2 : 1;
    const rows = node ? [...new Map(all.map((row) => [row.pk, row])).values()] : all;
    for (const batch of batches(rows, HELD.rows)) ranked.push([rank, query, { ...shared, rows: batch }]);
  }
  return ranked.sort((a, b) => a[0] - b[0]).map(([, query, params]) => [query, params]);
}

class Saver {
  readonly writing = new Set<object>();
  closed = false;
  seen = 0;
  skipped = -1;
  private dueAt = 0;
  private checkpointed = false;
  private readonly log: string;

  /**
   * Track the write-ahead log of one open Kuzu file, which SelfGraph saves by closing and reopening the database, since a Kuzu checkpoint inside an open session can leave a stale relation index that crashes the next read.
   *
   * @param path (string): the database path.
   * @param limit (number): the log size in bytes above which the database is saved.
   * @param reopen ((pool?: number) => Promise<void>): opens the database again, with another buffer pool size when given.
   */
  constructor(
    path: string,
    private readonly limit: number,
    readonly reopen: (pool?: number) => Promise<void>,
  ) {
    this.log = `${path}.wal`;
    this.reset();
    this.dueAt = limit;
  }

  /**
   * Read the size of the log.
   *
   * @return (number): its bytes, 0 when there is none.
   */
  size(): number {
    return statSync(this.log, { throwIfNoEntry: false })?.size ?? 0;
  }

  /**
   * Start from a database that was just saved and opened, whose log is empty unless Kuzu could not write it.
   *
   * @return (void): nothing.
   */
  reset(): void {
    this.closed = false;
    this.seen = this.size();
    this.dueAt = this.seen + this.limit;
    this.checkpointed = false;
    this.skipped = -1;
  }

  /**
   * Keep the log when the database closes, and save on a new database before the next statement. A second checkpoint on a database whose last one failed empties documents, and a close makes one by default.
   *
   * @param conn (KuzuConnection): a connection to the database.
   * @return (Promise<void>): resolves once the setting is on.
   */
  async checkpointFailed(conn: KuzuConnection): Promise<void> {
    ((await conn.query(KEEP_LOG_ON_CLOSE)) as KuzuQueryResult).close?.();
    this.checkpointed = true;
  }

  /**
   * Tell whether the log is over its limit, or shrank because a raw statement made Kuzu checkpoint.
   *
   * @return (boolean): true when the database should be saved before the next statement.
   */
  due(): boolean {
    const size = this.size();
    this.checkpointed ||= size < this.seen;
    this.seen = size;
    return (this.checkpointed || size > this.dueAt) && size !== this.skipped;
  }
}

/**
 * Count the ';'-separated statements in a query, ignoring semicolons inside string literals and comments.
 *
 * @param query (string): the raw Cypher query.
 * @return (number): the number of statements that hold a non-whitespace token outside literals and comments.
 */
function nonEmptyStatements(query: string): number {
  return blankLexicalTokens(query)
    .split(";")
    .filter((part) => part.replaceAll(BLANK, "").trim().length > 0).length;
}

/**
 * Find the first empty list or map in a parameter value, depth first.
 *
 * Map keys are sorted before the walk so both SDKs report the same first empty
 * container: a JS object puts integer-like keys first, while the Python SDK
 * keeps insertion order.
 *
 * @param value (unknown): the parameter value or a nested value.
 * @param path (string): where the value sits in the parameter.
 * @return ([string, string] | null): the kind, "list" or "map", and its path, or null when every container has a value.
 */
function emptyContainer(value: unknown, path: string): [string, string] | null {
  if (Array.isArray(value)) {
    if (!value.length) return ["list", path];
    for (const [i, item] of value.entries()) {
      const found = emptyContainer(item, `${path}[${i}]`);
      if (found) return found;
    }
  } else if (value && typeof value === "object" && !(value instanceof Date)) {
    const keys = Object.keys(value as Record<string, unknown>).sort(comparePy);
    if (!keys.length) return ["map", path];
    for (const key of keys) {
      const found = emptyContainer((value as Record<string, unknown>)[key], `${path}.${key}`);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Reject empty lists and maps in Kuzu parameters, which it cannot give a type.
 *
 * @param params (Record<string, unknown> | null | undefined): the query parameters.
 * @param engine (string): the engine name for the message, Kuzu or LadybugDB.
 */
function requireTypedParams(params: Record<string, unknown> | null | undefined, engine: string): void {
  for (const [name, value] of Object.entries(params ?? {})) {
    const found = emptyContainer(value, name);
    if (found) {
      const [kind, path] = found;
      throw new ValidationError(
        `parameter ${pyRepr(path)} is an empty ${kind}, which ${engine} cannot type; pass a non-empty ${kind}`,
        { field: name },
      );
    }
  }
}

/**
 * Resolve a file path against the current directory and keep Kuzu's in-memory paths.
 *
 * @param path (string): the path.
 * @return (string): the absolute database path.
 */
export function databasePath(path: string): string {
  if (path === "" || path === ":memory:") return path;
  const home = path === "~" || path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"));
  if (!home && path.startsWith("~")) {
    throw new ValidationError(
      `cannot open ${pyRepr(path)}: a path starting with ~user is not expanded, so it would make a folder named after it here; write the full path`,
      { code: "invalid_setting", field: "uri" },
    );
  }
  return resolve(home ? join(homedir(), path.slice(1)) : path);
}

/**
 * Resolve a database path through its symlinks, so every spelling shares one database and one log file.
 *
 * @param path (string): the path.
 * @return (string): the path of the file itself, which need not exist yet, or an in-memory path as it is.
 */
function realDatabasePath(path: string): string {
  const file = databasePath(path);
  return file === "" || file === ":memory:" ? file : realTarget(file);
}

/**
 * Report whether this process already holds the Kuzu database at a path.
 *
 * @param path (string): the database path.
 * @return (boolean): true when a store in this process has it open.
 */
export function openHere(path: string): boolean {
  return DATABASES.has(realDatabasePath(path));
}

/**
 * The store that owns each server scheme, so a wrong-scheme URI points at the store
 * that would work instead of at Kuzu.
 */
const SCHEME_STORES: Record<string, string> = {
  bolt: "Neo4jStore",
  neo4j: "Neo4jStore",
  memgraph: "Neo4jStore",
  redis: "FalkorDBStore",
  falkor: "FalkorDBStore",
  falkors: "FalkorDBStore",
  hydradb: "HydraDBStore",
};

/**
 * Create the directory a Kuzu database path sits in.
 *
 * @param path (string): the database path.
 * @param engine (string): the engine name for the message, Kuzu or LadybugDB.
 * @return (void): nothing; throws StoreError with code invalid_setting when the directory cannot be created.
 */
function makeParent(path: string, engine: string): void {
  const parent = dirname(path);
  try {
    mkdirSync(parent, { recursive: true });
  } catch (exc) {
    const reason = (exc as NodeJS.ErrnoException).code ?? (exc as Error).name;
    throw new StoreError(
      `could not open ${engine} database ${pyRepr(path)}: cannot create directory ${pyRepr(parent)} (${reason})`,
      { code: "invalid_setting", field: "uri", cause: exc },
    );
  }
}

const DENIED_ERRNO: Record<string, string> = { "Permission denied": "EACCES", "Read-only file system": "EROFS" };

/**
 * Map a Kuzu error to a StoreError, adding what to do for the lock, file access and mmap failures.
 *
 * @param exc (unknown): the Kuzu error.
 * @param prefix (string): what failed, for the message.
 * @param path (string): the database path; a denied file maps to invalid_setting only when it is this path or path.*.
 * @param readOnly (boolean): whether the database is opened read-only, which changes the file access hint.
 * @param engine (string): the engine name for the message, Kuzu or LadybugDB.
 * @return (StoreError): the error to throw.
 */
export function kuzuError(exc: unknown, prefix: string, path = "", readOnly = false, engine = "Kuzu"): StoreError {
  const detail = errorDetail(exc);
  if (detail.includes("Could not set lock on file")) {
    return new StoreError(
      `${prefix}: another process (an MCP server or script) has this ${engine} database open; ${engine} allows one process at a time`,
      { cause: exc, code: "store_locked" },
    );
  }
  if (detail.includes("Cannot execute write operations in a read-only database")) {
    return new StoreError(`${prefix}: this ${engine} database is open read-only and refuses writes`, {
      cause: exc,
      code: "read_only_store",
    });
  }
  const denied = /Cannot open file (.+?): (Permission denied|Read-only file system)/.exec(errorMessage(exc));
  const file = denied?.[1] ?? "";
  if (denied && path && (file === path || file.startsWith(`${path}.`))) {
    const fix = readOnly
      ? "make the file readable by this process"
      : "make the file and its directory writable by this process, pass a path it can write, or set read_only to read an existing database";
    return new StoreError(
      `${prefix}: cannot open file ${pyRepr(file)} (${DENIED_ERRNO[denied[2] as string]}); ${fix}`,
      { cause: exc, code: "invalid_setting", field: "uri" },
    );
  }
  let message = `${prefix}: ${detail}`;
  if (detail.includes("Buffer manager exception: Mmap for size")) {
    message += `; too many ${engine} databases open in this process or max_db_size too large; pass a smaller max_db_size`;
  }
  return new StoreError(message, { cause: exc });
}

/**
 * The text of a driver error on one line, with control characters escaped.
 *
 * @param exc (unknown): the error.
 * @return (string): the text.
 */
export function errorDetail(exc: unknown): string {
  return escapeControls(errorMessage(exc))
    .replace(/[ \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+/g, " ")
    .trim();
}

/**
 * Refuse a package older than a store needs, kuzu 0.11.3 being the first whose JSON functions are built in.
 *
 * @param version (unknown): the package's VERSION, or undefined when it has none.
 * @param pkg (EnginePackage): the package and the oldest version the store takes.
 * @return (void): nothing; throws StoreError with code outdated_package for an older package.
 */
export function checkKuzuVersion(version: unknown, pkg: EnginePackage = KUZU_PACKAGE): void {
  const match = typeof version === "string" ? KUZU_VERSION.exec(version) : null;
  if (match === null) return;
  const found = match.slice(1).map((part) => Number(part ?? 0));
  const diff = found.findIndex((part, i) => part !== pkg.minimum[i]);
  if (diff === -1 || found[diff]! > pkg.minimum[diff]!) return;
  throw new StoreError(
    `${pkg.store} needs ${pkg.module} ${pkg.minimum.join(".")} or later, found ${escapeControls(version as string)}; ${pkg.upgrade}`,
    { code: "outdated_package" },
  );
}

/**
 * Read the VERSION of a loaded kuzu module, which older packages compute in native code.
 *
 * @param kuzu (KuzuModule): the loaded kuzu module.
 * @return (unknown): the version string, or undefined when the module cannot report one.
 */
function kuzuVersion(kuzu: KuzuModule): unknown {
  try {
    return kuzu.VERSION;
  } catch {
    return undefined;
  }
}

const KUZU_PACKAGE: EnginePackage = {
  store: "KuzuStore",
  engine: "Kuzu",
  module: "kuzu",
  minimum: [0, 11, 3],
  missing:
    `the 'kuzu' package is required for KuzuStore; npm install kuzu, or rerun ${selfgraphCommand()} install. Bun and ` +
    "pnpm block its install script by default: allow it with bun pm trust kuzu, or pnpm approve-builds",
  upgrade: "npm install kuzu@^0.11.3",
};

/**
 * Load a store's package now and refuse a missing or old one, as the Python store does when it is constructed.
 *
 * @param pkg (EnginePackage): the package.
 * @return (void): nothing; throws StoreError with code missing_package or outdated_package.
 */
function checkKuzuPackage(pkg: EnginePackage): void {
  let kuzu: KuzuModule;
  try {
    kuzu = packageRequire()(pkg.module) as KuzuModule;
  } catch (exc) {
    if (isMissing(exc, pkg.module)) throw new StoreError(pkg.missing, { code: "missing_package", cause: exc });
    throw exc;
  }
  checkKuzuVersion(kuzuVersion(kuzu), pkg);
}

const UNESCAPE = { escaped: "\\\\(.)", char: "\\1" };

/**
 * A field's text, unescaped from the JSON by a pattern that UNESCAPE binds.
 *
 * @return (string): the expression.
 */
function planColumn(alias: string, field: string): string {
  if (field === "id" || field === "pk") return alias === "r" ? "r.sid" : `${alias}.${field}`;
  if (alias === "r" && field === "type") return "r.etype";
  const text = `CAST(json_extract(${alias}.doc, '${field}') AS STRING)`;
  return `regexp_replace(substring(${text}, 2, size(${text}) - 2), $escaped, $char, 'g')`;
}

const pk = (ns: string, id: string): string => `${ns}\x00${id}`;

/**
 * The [id, properties] pairs of stored rows whose document is valid JSON, so a corrupt row never blocks a backfill.
 *
 * @param rows (CypherRow[]): the rows, each with doc, stored_id, and stored_ns columns.
 * @return (NodeRow[]): the readable entities.
 */
function readable(rows: CypherRow[]): NodeRow[] {
  const out: NodeRow[] = [];
  for (const row of rows) {
    try {
      out.push([row.stored_id as string, parseDoc(row)]);
    } catch {}
  }
  return out;
}

const jv = (value: unknown): string => pyJsonDumps(value, { ensureAscii: false, default: pyStr });

const BY_SID = "MATCH (a:N {pk:$src})-[r:R]->(b:N) WHERE r.ns = $ns AND r.sid = $sid";
const MERGE_EDGE_KEY = " WITH a, row, row.k AS k MERGE (e:E {pk: k}) SET e.src = a.pk";
const STORED_EDGE_KEYS = "UNWIND $pks AS seek MATCH (e:E {pk:seek}) RETURN e.pk AS pk";
const UPSERT_NODES =
  "UNWIND $rows AS row WITH row, row.pk AS k MERGE (n:N {pk: k}) " +
  "SET n.id = row.id, n.ns = $ns, n.label = $label, n.doc = row.doc";
const MERGE_KEYS =
  "UNWIND $rows AS row WITH row, row.pk AS k MERGE (n:K {pk: k}) SET n.ns = $ns, n.key = row.key, n.eid = row.eid";
const MERGE_TOKENS =
  "UNWIND $rows AS row WITH row, row.pk AS k MERGE (n:WriteGeneration {pk: k}) " +
  "ON CREATE SET n.id = row.id, n.ns = $ns, n.label = $label SET n.token = CAST(row.token AS UUID)";
const UPSERT_NEW_NODES =
  "UNWIND $keys AS key WITH key, key.pk AS kp MERGE (k:K {pk: kp}) " +
  "SET k.ns = $ns, k.key = key.key, k.eid = key.eid " +
  "WITH count(*) AS key_count " +
  UPSERT_NODES;
const EDGE_ROWS =
  "UNWIND $rows AS row WITH row, row.f AS f MATCH (a:N {pk: f}) WITH a, row, row.t AS t MATCH (b:N {pk: t}) " +
  "WHERE a.label = $fl AND b.label = $tl ";
const MERGE_EDGES =
  "MERGE (a)-[r:R {sid: row.sid, ns: $ns, revision: CAST(row.rev AS INT64)}]->(b) " +
  "SET r.etype = row.et, r.is_current = CAST(row.isc AS BOOL), r.doc = row.doc";
const CREATE_EDGES =
  "CREATE (a)-[r:R {sid: CAST(row.sid AS STRING), ns: $ns, etype: row.et, is_current: CAST(row.isc AS BOOL), " +
  "revision: CAST(row.rev AS INT64), doc: row.doc}]->(b)";
const WRITES = new Set([
  UPSERT_NODES,
  UPSERT_NEW_NODES,
  MERGE_KEYS,
  MERGE_TOKENS,
  EDGE_ROWS + MERGE_EDGES + MERGE_EDGE_KEY,
  EDGE_ROWS + CREATE_EDGES + MERGE_EDGE_KEY,
  EDGE_ROWS + CREATE_EDGES,
]);
const BOTH_WAYS = ["(x:N {pk:$pk})-[r:R]->(o:N)", "(o:N)-[r:R]->(x:N {pk:$pk})"];

function intLiteral(n: number): number {
  if (!Number.isFinite(n)) throw new StoreError(`expected an integer, got ${n}`);
  return Math.trunc(n);
}

/**
 * Add one json_extract equality clause per filter entry, in sorted key order, binding the key and JSON value.
 *
 * @param alias (string): the node or relationship variable.
 * @param equals (Props | null | undefined): the property filter.
 * @param where (string[]): the clauses to extend.
 * @param params (Props): the parameters to extend.
 */
function whereDocEquals(alias: string, equals: Props | null | undefined, where: string[], params: Props): void {
  sortedEntries(equals).forEach(([key, value], i) => {
    where.push(`json_extract(${alias}.doc, $k${i}) = json($v${i})`);
    params[`k${i}`] = requireIdentifier(key);
    params[`v${i}`] = jv(value);
  });
}

/**
 * Add one membership clause per any_of entry, matching the id on the primary key and other keys inside the document.
 *
 * @param ns (string): the namespace the primary keys are scoped to.
 * @param anyOf (Record<string, readonly unknown[]> | null | undefined): property name to the accepted values.
 * @param where (string[]): the clauses to extend.
 * @param params (Props): the parameters to extend.
 */
function whereDocAnyOf(
  ns: string,
  anyOf: Record<string, readonly unknown[]> | null | undefined,
  where: string[],
  params: Props,
): void {
  sortedEntries(anyOf).forEach(([key, values], i) => {
    requireIdentifier(key);
    const list = values as unknown[];
    if (list.length === 0) {
      where.push("false");
    } else if (key === "id") {
      where.push(`n.pk IN $in${i}`);
      params[`in${i}`] = list.map((v) => pk(ns, v as string));
    } else {
      where.push(`CAST(json_extract(n.doc, $ik${i}) AS STRING) IN list_transform($in${i}, x -> json(x))`);
      params[`ik${i}`] = key;
      params[`in${i}`] = list.map(jv);
    }
  });
}

export class KuzuStore extends AutoCommitStore implements GraphStore {
  readonly queryLabels: readonly string[] = ["N", "R"];
  readonly relationEdge = "R";
  readonly typeMatch = `match (n:N) and filter on json_extract(n.doc, 'type') = '"{}"'`;
  override readonly isolatesProcesses = true;
  private readonly path: string;
  private readonly cacheKey: string | symbol;
  private readonly busyMs: number;
  private readonly conn = new Lazy<KuzuConnection>(async () => {
    const deadline = performance.now() + this.busyMs;
    for (;;) {
      const last = this.closed || performance.now() >= deadline;
      try {
        return await this.open(last);
      } catch (exc) {
        if (last || (exc as StoreError).code !== "store_locked") throw exc;
      }
      await new Promise((resolve) => setTimeout(resolve, CLOCK_TICK_MS));
    }
  });
  private readonly open = async (fallback: boolean): Promise<KuzuConnection> => {
    const pkg = this.package;
    const mod = await loadOptional<KuzuModule & { default?: KuzuModule }>(pkg.module, pkg.missing, StoreError);
    const kuzu = mod.default ?? mod;
    checkKuzuVersion(kuzuVersion(kuzu), pkg);
    const o = this.options;
    const opening = `could not open ${pkg.engine} database ${pyRepr(this.path)}`;
    const options: KuzuDatabaseOptions = {
      buffer_pool_size: o.buffer_pool_size ?? 0,
      compression: o.compression ?? true,
      read_only: o.read_only ?? false,
      max_db_size: o.max_db_size ?? MAX_DB_SIZE_DEFAULT,
    };
    const saves = !pkg.checkpointsSafely && typeof this.cacheKey === "string";
    const checkpointThreshold =
      typeof this.cacheKey === "string" && options.buffer_pool_size > 0
        ? Math.min(
            DEFAULT_CHECKPOINT_THRESHOLD,
            Math.max(1, Math.floor(options.buffer_pool_size / CHECKPOINT_POOL_DIVISOR)),
          )
        : -1;
    const newDatabase = (pool = options.buffer_pool_size): KuzuDatabase =>
      new kuzu.Database(
        this.path,
        pool,
        options.compression,
        options.read_only,
        options.max_db_size,
        !saves,
        checkpointThreshold,
      );
    const reopen = async (pool?: number): Promise<void> => {
      let fresh: KuzuDatabase;
      try {
        fresh = newDatabase(pool);
        await fresh.init();
      } catch (exc) {
        throw kuzuError(exc, opening, this.path, false, pkg.engine);
      }
      DATABASES.set(this.cacheKey, fresh);
    };
    const openDatabase = (): KuzuDatabase => {
      const hold = typeof this.cacheKey === "string" ? this.hold(this.path) : undefined;
      let opened: KuzuDatabase;
      try {
        opened = newDatabase();
      } catch (exc) {
        throw kuzuError(exc, opening, this.path, options.read_only, pkg.engine);
      }
      DATABASES.set(this.cacheKey, opened);
      DATABASE_OPTIONS.set(this.cacheKey, options);
      if (hold && options.read_only) HOLDS.set(this.cacheKey, hold);
      else HOLDS.delete(this.cacheKey);
      if (saves && !options.read_only) {
        const limit = checkpointThreshold < 0 ? DEFAULT_CHECKPOINT_THRESHOLD : checkpointThreshold;
        SAVERS.set(this.cacheKey, new Saver(this.path, limit, reopen));
      }
      return opened;
    };
    let db = DATABASES.get(this.cacheKey);
    const created = db === undefined;
    if (db === undefined) {
      makeParent(this.path, pkg.engine);
      db = openDatabase();
    } else {
      const open = DATABASE_OPTIONS.get(this.cacheKey);
      const diffs = (Object.keys(options) as (keyof KuzuDatabaseOptions)[])
        .filter((k) => o[k] !== undefined && o[k] !== open?.[k])
        .sort()
        .map((k) => `${k} ${pyRepr(open?.[k])} vs ${pyRepr(o[k])}`)
        .join(", ");
      if (diffs) {
        throw new ValidationError(
          `${pkg.store}(${pyRepr(this.path)}) is already open with different options: ${diffs}`,
        );
      }
    }
    OPEN_STORES.set(this.cacheKey, (OPEN_STORES.get(this.cacheKey) ?? new Set()).add(this));
    this.connect = () => new kuzu.Connection(DATABASES.get(this.cacheKey) as KuzuDatabase);
    const init = async (): Promise<KuzuConnection> => {
      const conn = this.connect();
      await conn.init().catch((exc) => {
        throw kuzuError(exc, opening, this.path, DATABASE_OPTIONS.get(this.cacheKey)?.read_only, pkg.engine);
      });
      await this.loadExtensions(conn);
      return conn;
    };
    const connected = init().catch(async (exc: StoreError) => {
      if (!fallback || o.read_only !== undefined || exc.code !== "store_locked") throw exc;
      if (created) {
        await KuzuStore.closeCachedDatabase(this.cacheKey, true).catch(() => undefined);
        options.read_only = true;
        db = openDatabase();
      } else {
        await OPENING.get(this.cacheKey);
        const current = DATABASES.get(this.cacheKey);
        if (current === undefined || current === db) throw exc;
        db = current;
      }
      return init();
    });
    const settled = connected.catch(() => undefined);
    if (created) OPENING.set(this.cacheKey, settled);
    try {
      return await connected;
    } catch (exc) {
      await this.releaseStore(true).catch(() => undefined);
      throw exc;
    } finally {
      if (OPENING.get(this.cacheKey) === settled) OPENING.delete(this.cacheKey);
    }
  };
  private connect!: () => KuzuConnection;

  /** The package this store loads. */
  protected get package(): EnginePackage {
    return KUZU_PACKAGE;
  }

  /**
   * Load the extensions the store's queries need on a new connection; Kuzu builds its JSON functions in.
   *
   * @param _conn (KuzuConnection): the connection.
   * @return (Promise<void>): resolves once loaded.
   */
  protected async loadExtensions(_conn: KuzuConnection): Promise<void> {}

  /**
   * Start guarding a database about to open against writes from other processes; Kuzu's file lock does that.
   *
   * @param _path (string): the database file.
   * @return (FileHold | undefined): the guard to keep once it opened read-only, or undefined.
   */
  protected hold(_path: string): FileHold | undefined {
    return undefined;
  }
  private readonly pendingWrites = new AsyncLocalStorage<Writes>();
  private statements = 0;
  private leases = 0;
  private raw = false;
  private edgeKeys = true;
  private tokenTable = true;

  /**
   * Release the connection lease a read scope took when its first statement pinned the connection.
   *
   * @return (void): nothing.
   */
  releaseRead(): void {
    this.leases -= 1;
  }

  /**
   * Share one write queue with every store holding this cache key, since they share one database.
   *
   * @return (object): the key this store holds in the shared write-queue map, one per open database.
   */
  override writeQueueKey(): object {
    let key = WRITE_QUEUES.get(this.cacheKey);
    if (key === undefined) {
      key = {};
      WRITE_QUEUES.set(this.cacheKey, key);
    }
    return key;
  }

  /**
   * An embedded, in-process Kuzu graph over a generic single-table schema.
   *
   * @param path (string): the database directory or file.
   * @param options (KuzuStoreOptions): Kuzu database settings, applied when this process first opens the path;
   *     a second store on the path must not pass different values.
   */
  constructor(
    path = "selfgraph_kuzu",
    private readonly options: KuzuStoreOptions = {},
  ) {
    super();
    const pkg = this.package;
    checkOptions(pkg.store, options, OPTION_KEYS);
    this.busyMs = checkBusyTimeout(options.busyTimeout === undefined ? 0 : options.busyTimeout) * 1000;
    const size = options.max_db_size;
    if (size !== undefined && (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1)) {
      throw new ValidationError(`max_db_size must be a positive integer of bytes, got ${pyRepr(size)}`);
    }
    const [scheme] = splitScheme(path);
    if (scheme) {
      const store = SCHEME_STORES[scheme.toLowerCase()] ?? "a server store";
      throw new StoreError(
        `${pkg.store} takes a local path, not the server URI ${pyRepr(maskUri(path))}; ` +
          `use ${store} for that scheme, or pass a file path for ${pkg.engine}`,
        { code: "invalid_setting", field: "uri" },
      );
    }
    this.path = realDatabasePath(path);
    this.cacheKey = this.path === "" || this.path === ":memory:" ? Symbol() : this.path;
    checkKuzuPackage(pkg);
    if (!DATABASES.has(this.cacheKey)) makeParent(this.path, pkg.engine);
  }

  /**
   * Save the database when its log is due, and return a live connection for the next statement. A write saves only before its first statement, so a database that fails to open again never splits it.
   *
   * @return (Promise<KuzuConnection>): the connection.
   */
  private async ready(): Promise<KuzuConnection> {
    const due = SAVERS.get(this.cacheKey);
    if (due && ((due.due() && !due.writing.size) || due.closed)) await this.save(due);
    const conn = await this.conn.get();
    const saver = SAVERS.get(this.cacheKey);
    const writes = this.pendingWrites.getStore();
    if (writes && !writes.ended) saver?.writing.add(writes);
    if (++this.statements <= RECONNECT_EVERY || this.closed || this.leases > 0) return conn;
    this.statements = 1;
    if ((this.raw && (await this.inTransaction(conn))) || this.closed) return conn;
    const fresh = this.connect();
    this.conn.set(fresh);
    this.raw = false;
    await conn.close?.();
    return fresh;
  }

  /**
   * Write the log to the database file by closing the database, then open it again for every store on the path. Runs in the path queue, so no statement is running. A pinned read scope or an open raw transaction on any store leaves the save to a later statement. A close that finds too little buffer memory leaves the log as it is, so the save is made once more with Kuzu's default pool. When another process takes the file between the close and the open, the database stays closed and the next statement tries to open it again.
   *
   * @param saver (Saver): the log tracker of the path.
   * @return (Promise<void>): resolves once saved or left for later; throws StoreError when the database cannot be opened again.
   */
  private async save(saver: Saver): Promise<void> {
    const stores = [...(OPEN_STORES.get(this.cacheKey) ?? [])];
    if (!saver.closed) {
      if (stores.some((store) => store.leases > 0)) return;
      for (const store of stores) {
        if (store.raw && (await store.inTransaction(await store.conn.get()))) {
          saver.skipped = saver.seen;
          return;
        }
      }
      saver.closed = true;
      for (const store of stores) await (await store.conn.get()).close?.();
      await DATABASES.get(this.cacheKey)?.close?.();
    }
    const deadline = Date.now() + REOPEN_WAIT_MS;
    for (;;) {
      try {
        if (saver.size()) {
          await saver.reopen(0);
          await DATABASES.get(this.cacheKey)?.close?.();
        }
        await saver.reopen();
        break;
      } catch (exc) {
        if ((exc as StoreError).code !== "store_locked" || Date.now() > deadline) throw exc;
      }
      await new Promise((resolve) => setTimeout(resolve, CLOCK_TICK_MS));
    }
    saver.reset();
    for (const store of stores) {
      store.conn.set(store.connect());
      store.raw = false;
      store.statements = 0;
    }
  }

  /**
   * Run one statement on the shared connection, setting the query timeout for it alone and checking the row cap before any row is read.
   *
   * @param query (string): the statement.
   * @param params (Record<string, unknown> | null): its parameters.
   * @param raw (boolean): the statement is a caller's raw Cypher.
   * @param limits (CypherLimits): timeout, the seconds it may run, and max_rows, the most rows it may return.
   * @return (CypherResult): the rows.
   */
  private async exec(
    query: string,
    params?: Record<string, unknown> | null,
    raw = false,
    limits: CypherLimits = {},
  ): Promise<CypherResult> {
    const { timeout, max_rows } = limits;
    const conn = await this.ready();
    const box = activeStores.getStore()?.get(this);
    if (box && !box.started) {
      box.started = true;
      this.leases += 1;
    }
    this.raw ||= raw;
    let res: KuzuQueryResult | KuzuQueryResult[];
    if (timeout != null) {
      await conn.init();
      conn.setQueryTimeout(timeoutMs(timeout));
    }
    try {
      res =
        params && Object.keys(params).length
          ? await conn.execute(await conn.prepare(query), params)
          : await conn.query(query);
    } catch (exc) {
      if (raw && CHECKPOINT.test(blankLexicalTokens(query))) await SAVERS.get(this.cacheKey)?.checkpointFailed(conn);
      if (timeout != null && errorMessage(exc) === "Interrupted.") throw cypherTimeoutError(timeout, exc);
      throw exc;
    } finally {
      if (timeout != null) conn._connection?.setQueryTimeout(0);
    }
    if (Array.isArray(res)) {
      for (const r of res) r.close?.();
      throw new StoreError(MULTI_STATEMENT(this.package.engine));
    }
    try {
      if (max_rows != null && res.getNumTuples() > max_rows) throw cypherRowsError(max_rows);
      const columns = await res.getColumnNames();
      const types = await res.getColumnDataTypes();
      const all = await res.getAll();
      const tables = await readTables(all, columns, types, (statement) => this.rowsOf(conn, statement));
      const rows = all.map((row) => normalizeRow(row, columns, types, tables) as Record<string, JsonValue>);
      checkResultDepth(rows);
      return { columns, rows, counters: {}, warnings: [] };
    } finally {
      res.close?.();
    }
  }

  /**
   * Run a read statement and return its rows.
   *
   * @param conn (KuzuConnection): the connection.
   * @param statement (string): the statement.
   * @return (Promise<Array<Record<string, unknown>>>): the rows.
   */
  private async rowsOf(conn: KuzuConnection, statement: string): Promise<Array<Record<string, unknown>>> {
    const res = (await conn.query(statement)) as KuzuQueryResult;
    try {
      return await res.getAll();
    } finally {
      res.close?.();
    }
  }

  /**
   * Report whether a raw statement left a transaction open, as two current_timestamp() reads a tick apart match.
   *
   * @param conn (KuzuConnection): the connection.
   * @return (boolean): true when a transaction is open.
   */
  private async inTransaction(conn: KuzuConnection): Promise<boolean> {
    const now = async () => JSON.stringify(await this.rowsOf(conn, NOW));
    const first = await now();
    await new Promise((resolve) => setTimeout(resolve, CLOCK_TICK_MS));
    return (await now()) === first;
  }

  override async runCypher(
    query: string,
    params?: Record<string, JsonValue> | null,
    limits: CypherLimits = {},
  ): Promise<CypherResult> {
    if (nonEmptyStatements(query) > 1) throw new StoreError(MULTI_STATEMENT(this.package.engine));
    referencedParams(query, params);
    requireTypedParams(params, this.package.engine);
    await this.flushWrites();
    return this.executeQuery(query, params, true, limits);
  }

  /**
   * Run a body in the per-database statement queue shared by every store on the database.
   *
   * @param fn (() => Promise<T>): the body.
   * @return (Promise<T>): the body's result, once every statement ahead of it on the database has run.
   */
  private async onPath<T>(fn: () => Promise<T>): Promise<T> {
    const key = this.cacheKey;
    const run = (PATH_QUEUES.get(key) ?? Promise.resolve()).then(fn);
    PATH_QUEUES.set(
      key,
      run.catch(() => undefined),
    );
    return run;
  }

  private async executeQuery(
    query: string,
    params?: Record<string, unknown> | null,
    raw = false,
    limits: CypherLimits = {},
  ): Promise<CypherResult> {
    return this.statement(() => this.exec(query, params, raw, limits));
  }

  /**
   * Run engine work in the path's statement queue, turning what it throws into a StoreError.
   *
   * @param work (() => Promise<T>): the work.
   * @return (Promise<T>): its result.
   */
  private async statement<T>(work: () => Promise<T>): Promise<T> {
    this.requireOpen();
    HOLDS.get(this.cacheKey)?.check();
    try {
      const result = await this.onPath(work);
      HOLDS.get(this.cacheKey)?.check();
      return result;
    } catch (exc) {
      HOLDS.get(this.cacheKey)?.check();
      if (exc instanceof SelfGraphError) throw exc;
      throw kuzuError(
        exc,
        `${this.package.engine} query failed`,
        this.path,
        DATABASE_OPTIONS.get(this.cacheKey)?.read_only,
        this.package.engine,
      );
    }
  }

  /** Coalesce adjacent writes while retaining read barriers and write serialization. */
  override async transaction<T>(fn: (tx: GraphPrimitives) => Promise<T>): Promise<T> {
    return super.transaction(async () => {
      const outer = this.pendingWrites.getStore();
      if (outer) {
        outer.nested++;
        try {
          return await fn(this);
        } finally {
          outer.nested--;
        }
      }
      const writes = new Writes();
      return this.pendingWrites.run(writes, async () => {
        try {
          const out = await fn(this);
          await this.commitHeld(writes);
          return out;
        } finally {
          try {
            if (!writes.held) await this.flushWrites();
          } finally {
            writes.ended = true;
            SAVERS.get(this.cacheKey)?.writing.delete(writes);
          }
        }
      });
    });
  }

  /**
   * Keep the writes of the running write group until it ends, then commit them as one Kuzu transaction, so the file holds all of them or none.
   *
   * Reads in the group see the graph as it was before the held writes, so only a write that reads nothing it wrote may ask for this. A group that fails writes nothing, except what its raw statements wrote, which run at once. Writes past HELD.bytes are committed as the group goes, to bound its memory. A group inside another one, which may read what this one writes, holds nothing.
   */
  holdWrites(): void {
    const writes = this.pendingWrites.getStore();
    if (writes && !writes.nested && !writes.length) writes.held = true;
  }

  /**
   * Commit the held writes of a write group as one Kuzu transaction, or as part of the one a raw statement left open.
   *
   * @param writes (Writes): the group's writes.
   */
  private async commitHeld(writes: Writes): Promise<void> {
    if (!writes.held || !writes.length) return;
    const held = grouped(writes.take());
    await this.statement(async () => {
      const conn = await this.ready();
      this.statements += held.length - 1;
      const run = async (query: string, params?: Row): Promise<void> => {
        const res = params ? await conn.execute(await conn.prepare(query), params) : await conn.query(query);
        for (const r of Array.isArray(res) ? res : [res]) r.close?.();
      };
      const own = !(this.raw && (await this.inTransaction(conn)));
      if (own) await run("BEGIN TRANSACTION");
      try {
        for (const [query, params] of held) await run(query, params);
        if (own) await run("COMMIT");
      } catch (exc) {
        if (own) {
          try {
            await run("ROLLBACK");
          } catch (ended) {
            log(`kuzu had already ended a failed transaction: ${errorMessage(ended)}`, "info");
          }
        }
        throw exc;
      }
    });
  }

  /** Drain the current write group as ordered clauses separated by aggregate barriers. */
  private async flushWrites(): Promise<void> {
    const pending = this.pendingWrites.getStore();
    if (!pending?.length || pending.held) return;
    const writes = Array.from(pending);
    pending.length = 0;
    pending.size = 0;
    const params: Record<string, unknown> = {};
    const parts = writes.map(([query, values], i) => {
      for (const [key, value] of Object.entries(values)) params[`w${i}_${key}`] = value;
      return query.replace(/\$(\w+)/g, (_, key) => `$w${i}_${key}`);
    });
    await this.executeQuery(parts.join(" WITH count(*) AS barrier "), params);
  }

  /**
   * Queue bounded internal writes and flush them before any result-bearing statement.
   *
   * @param query (string): the statement.
   * @param params (Record<string, unknown> | null): its parameters.
   * @param options ({ writes?: boolean }): writes when the statement changes the graph and is not one of WRITES, so a held write group keeps it.
   * @return (Promise<CypherResult>): the rows, or none for a queued statement.
   */
  protected async _run(
    query: string,
    params?: Record<string, unknown> | null,
    { writes = false }: { writes?: boolean } = {},
  ): Promise<CypherResult> {
    const pending = this.pendingWrites.getStore();
    if (pending && (WRITES.has(query) || (writes && pending.held))) {
      this.requireOpen();
      pending.push([query, params ?? {}]);
      pending.size += Buffer.byteLength(jv(params ?? {}), "utf8");
      if (pending.held) {
        if (pending.size >= HELD.bytes) await this.commitHeld(pending);
      } else if (pending.length >= 16 || pending.size >= 65536) {
        await this.flushWrites();
      }
      return { columns: [], rows: [], counters: {}, warnings: [] };
    }
    await this.flushWrites();
    return this.executeQuery(query, params);
  }

  /** Create the node, relationship, key, and write token tables if they do not exist, index entities stored before the key table, and move write tokens stored as nodes; a read-only store writes nothing, so it only checks whether its edge keys and token table are there. */
  async initialize(): Promise<void> {
    await this.onPath(() => this.ready());
    if (DATABASE_OPTIONS.get(this.cacheKey)?.read_only) {
      this.edgeKeys = await this.edgeKeysDone();
      this.tokenTable = await this.hasTable(L_WRITE_GENERATION);
      return;
    }
    for (const stmt of SCHEMA) await this._run(stmt);
    const label = L_WRITE_GENERATION;
    const held = await this._run("MATCH (n:N) WHERE n.label = $label RETURN count(*) AS n", { label });
    if (toCount(held.rows)) await this._run(MOVE_TOKENS, { label });
    await this.backfillEdgeKeys();
    if (toCount((await this._run("MATCH (k:K) RETURN count(*) AS n")).rows)) return;
    let after = "";
    for (;;) {
      const page = await this._run(
        "MATCH (n:N) WHERE n.label = $label AND n.pk > $after RETURN n.pk AS pk, n.ns AS ns, n.id AS stored_id, " +
          "n.ns AS stored_ns, n.doc AS doc ORDER BY n.pk LIMIT 1000",
        { label: L_ENTITY, after },
      );
      if (!page.rows.length) return;
      after = page.rows[page.rows.length - 1].pk as string;
      for (const ns of [...new Set(page.rows.map((r) => r.ns as string))].sort(comparePy)) {
        await this.mergeKeys(ns, readable(page.rows.filter((r) => r.ns === ns)));
      }
    }
  }

  /**
   * Tell whether the database holds a table.
   *
   * @param name (string): the table name.
   * @return (Promise<boolean>): true when it exists.
   */
  private async hasTable(name: string): Promise<boolean> {
    return (await this._run("CALL show_tables() RETURN name")).rows.some((r) => r.name === name);
  }

  /**
   * Point a query over nodes n of one label at the table that stores them, the token table for write tokens.
   *
   * Tokens sit apart because Kuzu rewrites every document of the node table after an update of one row, and as UUIDs because it never frees a replaced string.
   *
   * @param label (string): the node label.
   * @param query (string): the query, matching (n:N) and reading n.doc.
   * @return (string): the query for that table.
   */
  private on(label: string, query: string): string {
    if (label !== L_WRITE_GENERATION || !this.tokenTable) return query;
    return query.replaceAll("(n:N", "(n:WriteGeneration").replaceAll("n.doc", () => TOKEN_DOC);
  }

  /** Tell whether the edge key table exists and holds the marker that every stored edge has its key. */
  private async edgeKeysDone(): Promise<boolean> {
    if (!(await this.hasTable("E"))) return false;
    return (await this._run("MATCH (e:E {pk:$pk}) RETURN e.pk AS pk", { pk: EDGE_KEYS_DONE })).rows.length > 0;
  }

  /** Write the missing edge keys of edges stored before the key table once, then a marker so later opens skip it. */
  private async backfillEdgeKeys(): Promise<void> {
    if (await this.edgeKeysDone()) return;
    await this._run(BACKFILL_EDGE_KEYS, { sep: "\x00" });
    await this._run("MERGE (e:E {pk:$pk}) SET e.src = $pk", { pk: EDGE_KEYS_DONE });
  }

  /**
   * Write the key rows of some entities, one per entity and match key, so a rewrite merges in place.
   *
   * @param ns (string): namespace.
   * @param rows (readonly NodeRow[]): [entity id, encoded entity properties] pairs.
   */
  private async mergeKeys(ns: string, rows: readonly NodeRow[]): Promise<void> {
    const keyed = rows.flatMap(([id, props]) =>
      [...entityKeys(props)]
        .sort(comparePy)
        .map((key) => [null, { pk: `${ns}\x00${key}\x00${id}`, key, eid: id }] as const),
    );
    for (const [, batch] of writeBatches(keyed)) await this._run(MERGE_KEYS, { rows: batch, ns });
  }

  /**
   * Delete the key rows of deleted entities, so the index only holds stored entities' keys.
   *
   * @param ns (string): namespace.
   * @param ids (readonly string[]): the deleted entity ids.
   */
  private async dropKeys(ns: string, ids: readonly string[]): Promise<void> {
    for (const batch of batches(ids, SEEK_BATCH)) {
      await this._run("MATCH (k:K) WHERE k.ns = $ns AND k.eid IN $ids DELETE k", { ns, ids: batch }, { writes: true });
    }
  }

  /**
   * Read the entities sharing a match key with some keys, through the key table instead of a scan. A key row whose entity is gone or no longer has that key, after an alias or external id was removed, is deleted on the way, so the index never grows stale.
   *
   * @param ns (string): the namespace.
   * @param keys (Iterable<string>): the match keys, as lookupKeys derives them.
   * A read-only store deletes nothing, and scans when its database has no key table.
   *
   * @return (Props[]): the matching entities' properties.
   */
  async entitiesMatching(ns: string, keys: Iterable<string>): Promise<Props[]> {
    const readOnly = DATABASE_OPTIONS.get(this.cacheKey)?.read_only ?? false;
    if (readOnly && !(await this.hasTable("K"))) {
      const res = await this._run(
        "MATCH (n:N) WHERE n.ns = $ns AND n.label = $label RETURN n.doc AS doc, n.id AS stored_id, n.ns AS stored_ns",
        { ns, label: L_ENTITY },
      );
      return docs(res.rows);
    }
    const hits: [string, string, string][] = [];
    for (const batch of batches([...new Set(keys)].sort(comparePy), SEEK_BATCH)) {
      const res = await this._run(
        "MATCH (k:K) WHERE k.ns = $ns AND k.key IN $keys RETURN k.pk AS pk, k.key AS key, k.eid AS eid",
        { ns, keys: batch },
      );
      for (const r of res.rows) hits.push([r.pk as string, r.key as string, r.eid as string]);
    }
    const found = new Map<string, Props>();
    for (const batch of batches([...new Set(hits.map(([, , eid]) => eid))].sort(comparePy), SEEK_BATCH)) {
      const res = await this._run(
        "MATCH (n:N) WHERE n.pk IN $pks AND n.label = $label RETURN n.doc AS doc, n.id AS stored_id, n.ns AS stored_ns",
        { pks: batch.map((eid) => pk(ns, eid)), label: L_ENTITY },
      );
      for (const props of docs(res.rows)) found.set(props.id as string, props);
    }
    const held = new Map([...found].map(([eid, props]) => [eid, entityKeys(props)]));
    const stale = hits.filter(([, key, eid]) => !held.get(eid)?.has(key)).map(([id]) => id);
    if (!readOnly) {
      for (const batch of batches(stale, SEEK_BATCH)) {
        await this._run("MATCH (k:K) WHERE k.pk IN $pks DELETE k", { pks: batch }, { writes: true });
      }
    }
    return [...found.values()];
  }

  /**
   * Close the cached database for a path, after closing every store on the path, so another process can open it.
   *
   * @param path (string): the database path.
   */
  static async closeDatabase(path: string): Promise<void> {
    await KuzuStore.closeCachedDatabase(realDatabasePath(path));
  }

  /**
   * Close the cached database for a key and forget it.
   *
   * @param key (string | symbol): the cache key.
   * @param queued (boolean): keep the queues, since the caller failed to open the database while others wait in them.
   * @return (Promise<void>): resolves once closed.
   */
  private static async closeCachedDatabase(key: string | symbol, queued = false): Promise<void> {
    const db = DATABASES.get(key);
    DATABASES.delete(key);
    DATABASE_OPTIONS.delete(key);
    HOLDS.delete(key);
    SAVERS.delete(key);
    if (!queued) {
      WRITE_QUEUES.delete(key);
      PATH_QUEUES.delete(key);
    }
    await db?.close?.();
  }

  /**
   * Drop this store from its database, and close the database once no other store holds it.
   *
   * @param queued (boolean): keep the queues, as for closeCachedDatabase.
   * @return (Promise<void>): resolves once released.
   */
  private async releaseStore(queued = false): Promise<void> {
    const open = OPEN_STORES.get(this.cacheKey);
    open?.delete(this);
    if (open?.size) return;
    OPEN_STORES.delete(this.cacheKey);
    await KuzuStore.closeCachedDatabase(this.cacheKey, queued);
  }

  /** Close the connection, and the database once no other store in this process holds it. */
  async close(): Promise<void> {
    this.closed = true;
    await this.onPath(() =>
      this.conn.release(async (conn) => {
        await conn.close?.();
        await this.releaseStore();
      }),
    );
  }

  async getNode(ns: string, label: string, id: string): Promise<Props | null> {
    const res = await this._run(
      this.on(
        label,
        "MATCH (n:N {pk:$pk}) WHERE n.label = $label RETURN n.doc AS doc, n.id AS stored_id, n.ns AS stored_ns",
      ),
      {
        pk: pk(ns, id),
        label,
      },
    );
    return firstDoc(res.rows);
  }

  async nodeExists(ns: string, label: string, id: string): Promise<boolean> {
    const res = await this._run(this.on(label, "MATCH (n:N {pk:$pk}) WHERE n.label = $label RETURN n.pk AS pk"), {
      pk: pk(ns, id),
      label,
    });
    return res.rows.length > 0;
  }

  /**
   * Return which of the given ids exist as nodes with this label, in batches to bound each query.
   *
   * @param ns (string): namespace.
   * @param label (string): the node label.
   * @param ids (readonly string[]): the candidate node ids.
   * @return (Promise<Set<string>>): the ids that exist.
   */
  async nodesExist(ns: string, label: string, ids: readonly string[]): Promise<Set<string>> {
    const found = new Set<string>();
    for (const batch of batches([...new Set(ids)], SEEK_BATCH)) {
      const res = await this._run(
        this.on(label, "UNWIND $pks AS seek MATCH (n:N {pk:seek}) WHERE n.label = $label RETURN n.pk AS pk"),
        {
          pks: batch.map((id) => pk(ns, id)),
          label,
        },
      );
      const hits = new Set(res.rows.map((row) => row.pk as string));
      for (const id of batch) if (hits.has(pk(ns, id))) found.add(id);
    }
    return found;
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

  /**
   * Merge the nodes of several types, in one call when the writes are held, which needs no small atomic groups.
   *
   * @param ns (string): namespace.
   * @param label (string): the node label.
   * @param byType (ReadonlyMap<string, readonly NodeRow[]>): [node id, properties] pairs by type.
   */
  async upsertTypedNodes(ns: string, label: string, byType: ReadonlyMap<string, readonly NodeRow[]>): Promise<void> {
    for (const type of byType.keys()) quoteLabel(type);
    const held = this.pendingWrites.getStore()?.held;
    for (const rows of held ? [[...byType.values()].flat()] : byType.values()) await this.upsertNodes(ns, label, rows);
  }

  /**
   * Merge many nodes by id, a batch per statement, since each Kuzu statement commits on its own.
   *
   * @param ns (string): namespace.
   * @param label (string): the node label.
   * @param rows (readonly NodeRow[]): [node id, properties] pairs.
   * @param options (UpsertNodeOptions): the extra label, validated only; the generic node table has no second label.
   */
  override async upsertNodes(
    ns: string,
    label: string,
    rows: readonly NodeRow[],
    options: UpsertNodeOptions = {},
  ): Promise<void> {
    if (options.extra_label != null) quoteLabel(options.extra_label);
    for (const [, props] of rows) requireKeys(props);
    if (label === L_WRITE_GENERATION) {
      const tokens = rows.map(([id, props]) => ({ pk: pk(ns, id), id, token: props.token }));
      await this._run(MERGE_TOKENS, { rows: tokens, ns, label });
      return;
    }
    if (!this.pendingWrites.getStore()?.held && (await this.upsertBoundedEntities(ns, label, rows))) return;
    if (label === L_ENTITY) await this.mergeKeys(ns, rows);
    for (const [, batch] of writeBatches(
      rows.map(([id, props]) => [null, { pk: pk(ns, id), id, doc: jv(props) }] as const),
    )) {
      await this._run(UPSERT_NODES, { rows: batch, ns, label });
    }
  }

  private async upsertBoundedEntities(ns: string, label: string, rows: readonly NodeRow[]): Promise<boolean> {
    if (label !== L_ENTITY || !rows.length || rows.length > 50) return false;
    const keys: Array<{ pk: string; key: string; eid: string }> = [];
    for (const [id, props] of rows) {
      const derived = entityKeys(props);
      if (keys.length + derived.size > 256) return false;
      for (const key of [...derived].sort(comparePy)) keys.push({ pk: `${ns}\x00${key}\x00${id}`, key, eid: id });
    }
    if (!keys.length) return false;
    const params = {
      keys,
      rows: rows.map(([id, props]) => ({ pk: pk(ns, id), id, doc: jv(props) })),
      ns,
      label,
    };
    if (Buffer.byteLength(jv(params), "utf8") > 64 * 1024) return false;
    await this._run(UPSERT_NEW_NODES, params);
    return true;
  }

  /**
   * Create or update many edges, a batch per statement, skipping rows with a missing endpoint.
   *
   * Rows are batched in order by which of id, revision, and is_current are null, so every batch binds one type per column; rows with an id and a revision merge on them, the rest are created.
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
      const row = {
        f: pk(ns, fromId),
        t: pk(ns, toId),
        sid: props.id ?? null,
        k: (props.id ?? null) === null ? null : pk(ns, String(props.id)),
        et: type,
        isc: props.is_current ?? null,
        rev: props.revision ?? null,
        doc: jv(props),
      };
      return [[row.sid === null, row.rev === null, row.isc === null], row] as const;
    });
    for (const [[noSid, noRev], batch] of writeBatches(keyed)) {
      const write = (noSid || noRev ? CREATE_EDGES : MERGE_EDGES) + (noSid ? "" : MERGE_EDGE_KEY);
      await this._run(EDGE_ROWS + write, { rows: batch, ns, fl: fromLabel, tl: toLabel });
    }
  }

  /**
   * Find which edge keys are stored.
   *
   * @param keys (readonly string[]): the edge keys.
   * @return (Promise<Set<string>>): the stored ones.
   */
  private async storedEdgeKeys(keys: readonly string[]): Promise<Set<string>> {
    const found = new Set<string>();
    for (const batch of batches(keys, SEEK_BATCH)) {
      for (const row of (await this._run(STORED_EDGE_KEYS, { pks: batch })).rows) found.add(row.pk as string);
    }
    return found;
  }

  async removeNodeLabel(): Promise<void> {}

  async matchNodes(ns: string, label: string, options: MatchNodesOptions = {}): Promise<Props[]> {
    const { equals, any_of, skip = 0, limit = DEFAULT_MATCH_LIMIT, id_gt } = options;
    if (skip > MAX_SKIP) return [];
    const where = ["n.ns = $ns", "n.label = $label"];
    const params: Props = { ns, label };
    const { id: ids, ...others } = any_of ?? {};
    let match = "MATCH (n:N)";
    let filters: Record<string, readonly unknown[]> | null | undefined = any_of;
    if (typeof equals?.id === "string") {
      params.seek = pk(ns, equals.id);
      match = "MATCH (n:N {pk:$seek})";
    } else if (ids?.length) {
      params.seek = [...new Set(ids)].map((id) => pk(ns, id as string));
      match = "UNWIND $seek AS seek MATCH (n:N {pk:seek})";
      filters = others;
    }
    whereDocEquals("n", equals, where, params);
    whereDocAnyOf(ns, filters, where, params);
    whereAfter("n.id", id_gt, where, params);
    const res = await this._run(
      this.on(
        label,
        `${match} WHERE ${where.join(" AND ")} ` +
          `RETURN n.doc AS doc, n.id AS stored_id, n.ns AS stored_ns ORDER BY n.id SKIP ${intLiteral(skip)} LIMIT ${intLiteral(limit)}`,
      ),
      params,
    );
    return docs(res.rows);
  }

  /**
   * Yield every node of one label in id order, read by one query instead of one query per page.
   *
   * @param ns (string): the namespace.
   * @param label (string): the node label.
   * @param page (number): the most rows per page.
   * @return (AsyncGenerator<Props[]>): each non-empty page of node properties.
   */
  async *iterNodes(ns: string, label: string, page = PAGE): AsyncGenerator<Props[]> {
    const res = await this._run(
      this.on(
        label,
        "MATCH (n:N) WHERE n.ns = $ns AND n.label = $label " +
          "RETURN n.doc AS doc, n.id AS stored_id, n.ns AS stored_ns ORDER BY n.id",
      ),
      { ns, label },
    );
    yield* batches(docs(res.rows), page);
  }

  /**
   * Yield every edge between two labels in id order, read by one query instead of one query per page.
   *
   * @param ns (string): the namespace.
   * @param options (Pick<MatchEdgesOptions, "from_label" | "to_label" | "current_only">): the labels, and true for current versions only.
   * @param page (number): the most rows per page.
   * @return (AsyncGenerator<EdgeRow[]>): each non-empty page of edge rows, ordered as matchEdges orders them.
   */
  async *iterEdges(
    ns: string,
    options: Pick<MatchEdgesOptions, "from_label" | "to_label" | "current_only">,
    page = PAGE,
  ): AsyncGenerator<EdgeRow[]> {
    const where = ["r.ns = $ns", "a.label = $fl"];
    const params: Props = { ns, fl: options.from_label };
    if (options.to_label != null) {
      where.push("b.label = $tl");
      params.tl = options.to_label;
    }
    if (options.current_only) where.push("r.is_current = true");
    const res = await this._run(
      `MATCH (a:N)-[r:R]->(b:N) WHERE ${where.join(" AND ")} ` +
        "RETURN r.doc AS doc, r.sid AS stored_id, r.ns AS stored_ns, a.id AS fa, b.id AS tb, r.etype AS et " +
        "ORDER BY r.sid, r.revision, a.id, b.id, r.etype",
      params,
    );
    yield* batches(res.rows.map(edgeRow), page);
  }

  async countNodesInNs(ns: string, label: string): Promise<number> {
    const res = await this._run(
      this.on(label, "MATCH (n:N) WHERE n.ns = $ns AND n.label = $label RETURN count(*) AS n"),
      {
        ns,
        label,
      },
    );
    return Number(res.rows[0]?.n ?? 0);
  }

  async countEdgeVersionsInNs(ns: string): Promise<[string, string, boolean, number][]> {
    const res = await this._run(
      "MATCH (a:N)-[r:R]->(b:N) WHERE r.ns = $ns " +
        "RETURN a.label AS fl, b.label AS tl, " +
        "coalesce(r.is_current, false) AS active, count(*) AS n",
      { ns },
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
    const entities = await this._run(
      "MATCH (n:N) WHERE n.ns = $ns AND n.label = $label AND json_valid(n.doc) " +
        "RETURN CAST(json_extract(n.doc, 'type') AS STRING) AS t, count(*) AS n",
      { ns, label: L_ENTITY },
    );
    const relations = await this._run(
      "MATCH (a:N)-[r:R]->(b:N) WHERE a.ns = $ns AND b.ns = $ns AND a.label = $label AND b.label = $label " +
        "AND r.is_current = true RETURN r.etype AS t, count(*) AS n",
      { ns, label: L_ENTITY },
    );
    const types = typeCounts(
      entities.rows.flatMap((row) => {
        const value = row.t;
        return typeof value === "string" && value.startsWith('"') ? [{ t: value.slice(1, -1), n: row.n }] : [];
      }),
    );
    return [types, typeCounts(relations.rows)];
  }

  async countNodesByNs(label: string): Promise<Map<string, number>> {
    const res = await this._run(this.on(label, "MATCH (n:N) WHERE n.label = $label RETURN n.ns AS ns, count(*) AS n"), {
      label,
    });
    return countsByNs(res.rows);
  }

  async countEdgesByNs(
    fromLabel: string,
    toLabel: string,
    options: CountEdgesOptions = {},
  ): Promise<Map<string, number>> {
    const current = options.current_only ? " AND r.is_current = true" : "";
    const res = await this._run(
      `MATCH (a:N)-[r:R]->(b:N) WHERE a.label = $fl AND b.label = $tl${current} RETURN r.ns AS ns, count(*) AS n`,
      { fl: fromLabel, tl: toLabel },
    );
    return countsByNs(res.rows);
  }

  async deleteNode(ns: string, label: string, id: string): Promise<void> {
    await this.deleteNodes(ns, label, [id]);
  }

  async deleteNodes(ns: string, label: string, ids: readonly string[]): Promise<void> {
    if (!ids.length) return;
    const pks = ids.map((id) => pk(ns, id));
    const edges = await this._run(
      this.on(label, "MATCH (n:N)-[r:R]-(:N) WHERE n.pk IN $pks AND r.sid IS NOT NULL RETURN DISTINCT r.sid AS sid"),
      { pks },
    );
    await this._run(this.on(label, "MATCH (n:N) WHERE n.pk IN $pks DETACH DELETE n"), { pks }, { writes: true });
    await this.dropEdgeKeys(
      ns,
      edges.rows.map((r) => r.sid as string),
    );
    if (label === L_ENTITY) await this.dropKeys(ns, ids);
  }

  async deleteNodesBy(ns: string, label: string, equals: Props): Promise<number> {
    const where = ["n.ns = $ns", "n.label = $label"];
    const params: Props = { ns, label };
    whereDocEquals("n", equals, where, params);
    const res = await this._run(this.on(label, `MATCH (n:N) WHERE ${where.join(" AND ")} RETURN n.id AS id`), params);
    await this.deleteNodes(
      ns,
      label,
      res.rows.map((r) => r.id as string),
    );
    return res.rows.length;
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
    if (!(await this.nodeExists(ns, fromLabel, fromId))) return false;
    if (!(await this.nodeExists(ns, toLabel, toId))) return false;
    requireKeys(props);
    const sid = props.id ?? null;
    const rev = props.revision ?? null;
    const params: Props = {
      f: pk(ns, fromId),
      t: pk(ns, toId),
      sid,
      ns,
      et: type,
      isc: props.is_current ?? null,
      rev,
      doc: jv(props),
    };
    let write =
      sid !== null && rev !== null
        ? "MERGE (a)-[r:R {sid:$sid, ns:$ns, revision:$rev}]->(b) SET r.etype=$et, r.is_current=$isc, r.doc=$doc"
        : "CREATE (a)-[r:R {sid:$sid, ns:$ns, etype:$et, is_current:$isc, revision:$rev, doc:$doc}]->(b)";
    if (sid !== null) {
      write += " WITH a MERGE (e:E {pk:$k}) SET e.src = a.pk";
      params.k = pk(ns, String(sid));
    }
    await this._run(`MATCH (a:N {pk:$f}), (b:N {pk:$t}) ${write}`, params, { writes: true });
    return true;
  }

  /**
   * Read an edge id's source node from the edge key table, or by a scan on a read-only file stored before it.
   *
   * @param ns (string): namespace.
   * @param id (string): edge id.
   * @return (Promise<Props | null>): the parameters of a BY_SID statement, or null when no edge has that id.
   */
  private async bySid(ns: string, id: string): Promise<Props | null> {
    const res = this.edgeKeys
      ? await this._run("MATCH (e:E {pk:$pk}) RETURN e.src AS src", { pk: pk(ns, id) })
      : await this._run("MATCH (a:N)-[r:R]->(:N) WHERE r.ns = $ns AND r.sid = $sid RETURN a.pk AS src LIMIT 1", {
          ns,
          sid: id,
        });
    const row = res.rows[0];
    return row ? { ns, sid: id, src: row.src } : null;
  }

  async getCurrentEdge(ns: string, id: string): Promise<EdgeRow | null> {
    const params = await this.bySid(ns, id);
    if (params === null) return null;
    const res = await this._run(
      `${BY_SID} AND r.is_current = true RETURN r.doc AS doc, r.sid AS stored_id, r.ns AS stored_ns, a.id AS fa, b.id AS tb, r.etype AS et`,
      params,
    );
    const row = res.rows[0];
    return row ? edgeRow(row) : null;
  }

  async listEdgeVersions(ns: string, id: string): Promise<EdgeRow[]> {
    const params = await this.bySid(ns, id);
    if (params === null) return [];
    const res = await this._run(
      `${BY_SID} RETURN r.doc AS doc, r.sid AS stored_id, r.ns AS stored_ns, a.id AS fa, b.id AS tb, r.etype AS et, r.revision AS rev ORDER BY rev`,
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
    let stored = ids;
    if (this.edgeKeys && ids.length) {
      const keys = new Map(ids.map((id) => [pk(ns, id), id]));
      stored = [...(await this.storedEdgeKeys([...keys.keys()]))].map((key) => keys.get(key)!);
    }
    if (!stored.length) return [];
    const where = ["r.ns = $ns", "r.sid IN $ids"];
    const params: Props = { ns, ids: stored };
    for (const [alias, label] of [
      ["a", fromLabel],
      ["b", toLabel],
    ] as const) {
      if (label !== null) {
        where.push(`${alias}.label = $${alias}_label`);
        params[`${alias}_label`] = label;
      }
    }
    const result = await this._run(
      `MATCH (a:N)-[r:R]->(b:N) WHERE ${where.join(" AND ")} ` +
        "RETURN r.doc AS doc, r.sid AS stored_id, r.ns AS stored_ns, a.id AS fa, b.id AS tb, r.etype AS et",
      params,
    );
    const order = new Map(ids.map((id, i) => [id, i]));
    return result.rows.map(edgeRow).sort((a, b) => order.get(a.props.id as string)! - order.get(b.props.id as string)!);
  }

  async updateCurrentEdge(ns: string, id: string, props: Props): Promise<void> {
    requireKeys(props);
    const merged = await mergedCurrentEdge(this, ns, id, props);
    const params = await this.bySid(ns, id);
    if (merged === null || params === null) return;
    const assignments = ["r.doc = $doc"];
    params.doc = jv(merged);
    for (const field of ["is_current", "revision"]) {
      if (Object.hasOwn(props, field)) {
        assignments.push(`r.${field} = $${field}`);
        params[field] = merged[field] ?? null;
      }
    }
    await this._run(`${BY_SID} AND r.is_current = true SET ${assignments.join(", ")}`, params, { writes: true });
  }

  async deleteEdges(ns: string, id: string, revisions?: readonly number[]): Promise<number> {
    const params = await this.bySid(ns, id);
    if (params === null) return 0;
    const match = revisions === undefined ? BY_SID : `${BY_SID} AND r.revision IN CAST($revs AS INT64[])`;
    if (revisions !== undefined) params.revs = revisions.map(Number);
    const n = toCount((await this._run(`${match} RETURN count(*) AS n`, params)).rows);
    if (n) await this._run(`${match} DELETE r`, params, { writes: true });
    if (revisions === undefined) await this._run("MATCH (e:E {pk:$pk}) DELETE e", { pk: pk(ns, id) }, { writes: true });
    return n;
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
    if (skip > MAX_SKIP) return [];
    const where = ["r.ns = $ns", "a.label = $fl"];
    const params: Props = { ns, fl: from_label };
    if (to_label != null) {
      where.push("b.label = $tl");
      params.tl = to_label;
    }
    if (current_only) where.push("r.is_current = true");
    if (type != null) {
      where.push("r.etype = $etype");
      params.etype = type;
    }
    if (from_id != null) {
      where.push("a.pk = $fpk");
      params.fpk = pk(ns, from_id);
    }
    if (to_id != null) {
      where.push("b.pk = $tpk");
      params.tpk = pk(ns, to_id);
    }
    if (from_in != null) {
      where.push("a.pk IN $fpks");
      params.fpks = from_in.map((i) => pk(ns, i));
    }
    if (to_in != null) {
      where.push("b.pk IN $tpks");
      params.tpks = to_in.map((i) => pk(ns, i));
    }
    whereDocEquals("r", equals, where, params);
    whereAfter("r.sid", id_gt, where, params);
    let match = "MATCH (a:N)-[r:R]->(b:N)";
    if (from_id != null) {
      match = "MATCH (a:N {pk:$fpk})-[r:R]->(b:N)";
    } else if (to_id != null) {
      match = "MATCH (a:N)-[r:R]->(b:N {pk:$tpk})";
    } else if (from_in?.length && to_in == null && new Set(from_in).size === 1) {
      params.seek = (params.fpks as string[])[0];
      match = "MATCH (a:N {pk:$seek})-[r:R]->(b:N)";
    } else if (to_in?.length && from_in == null && new Set(to_in).size === 1) {
      params.seek = (params.tpks as string[])[0];
      match = "MATCH (a:N)-[r:R]->(b:N {pk:$seek})";
    }
    const res = await this._run(
      `${match} WHERE ${where.join(" AND ")} ` +
        `RETURN r.doc AS doc, r.sid AS stored_id, r.ns AS stored_ns, a.id AS fa, b.id AS tb, r.etype AS et ` +
        `ORDER BY r.sid, r.revision, a.id, b.id, r.etype SKIP ${intLiteral(skip)} LIMIT ${intLiteral(limit)}`,
      params,
    );
    return res.rows.map(edgeRow);
  }

  async readPlan(ns: string, plan: StorePlan): Promise<[string, Props, CypherRow[]]> {
    const scope = plan.relation
      ? "r.ns = $ns AND r.is_current = true AND a.label = $label AND b.label = $label"
      : "a.ns = $ns AND a.label = $label";
    const keyed = plan.where.map((filter): StorePlan["where"][number] => {
      const [alias, field, op, value] = filter;
      return alias !== "r" && field === "id" && op === "eq" ? [alias, "pk", op, pk(ns, value as string)] : filter;
    });
    const [where, items, tail, found] = renderPlan({ ...plan, where: keyed }, scope, planColumn);
    const query = `MATCH (a:N)${plan.relation ? "-[r:R]->(b:N)" : ""} WHERE ${where} RETURN ${items} ${tail}`;
    const params = { ns, label: L_ENTITY, ...found, ...(query.includes("$escaped") ? UNESCAPE : {}) };
    return [query, params, (await this._run(query, params)).rows];
  }

  async childNodes(
    ns: string,
    _parentLabel: string,
    parentId: string,
    edgeType: string,
    childLabel: string,
  ): Promise<Props[]> {
    const res = await this._run(
      "MATCH (p:N {pk:$pk})-[r:R]->(c:N) WHERE r.ns = $ns AND r.etype = $et AND c.label = $cl RETURN c.doc AS doc, c.id AS stored_id, c.ns AS stored_ns",
      { pk: pk(ns, parentId), ns, et: edgeType, cl: childLabel },
    );
    return docs(res.rows);
  }

  /**
   * Delete the edge keys of deleted edges, keeping each one whose source still has an edge with its id.
   *
   * @param ns (string): namespace.
   * @param sids (readonly string[]): the deleted edge ids.
   */
  private async dropEdgeKeys(ns: string, sids: readonly string[]): Promise<void> {
    const rows = [...new Set(sids)].sort(comparePy).map((sid) => ({ pk: pk(ns, sid), sid }));
    if (!rows.length) return;
    const live = await this._run(
      "UNWIND $rows AS row MATCH (e:E {pk: row.pk}) WITH row, e.src AS src MATCH (a:N {pk: src})-[r:R]->(:N) " +
        "WHERE r.ns = $ns AND r.sid = row.sid RETURN DISTINCT row.pk AS pk",
      { rows, ns },
    );
    const kept = new Set(live.rows.map((r) => r.pk));
    const pks = rows.map((r) => r.pk).filter((key) => !kept.has(key));
    if (pks.length) await this._run("MATCH (e:E) WHERE e.pk IN $pks DELETE e", { pks }, { writes: true });
  }

  async deleteEdgesTouchingByType(ns: string, _label: string, id: string, type: string): Promise<void> {
    const params = { pk: pk(ns, id), ns, et: type };
    const sids: string[] = [];
    for (const pattern of BOTH_WAYS) {
      const res = await this._run(
        `MATCH ${pattern} WHERE r.ns = $ns AND r.etype = $et AND r.sid IS NOT NULL RETURN DISTINCT r.sid AS sid`,
        params,
      );
      sids.push(...res.rows.map((r) => r.sid as string));
      await this._run(`MATCH ${pattern} WHERE r.ns = $ns AND r.etype = $et DELETE r`, params, { writes: true });
    }
    await this.dropEdgeKeys(ns, sids);
  }
}
