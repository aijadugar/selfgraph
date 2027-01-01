import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  errorMessage,
  maskUri,
  missingStore,
  STORE_KUZU_HINT,
  StoreError,
  splitScheme,
  storedDataError,
  TransientError,
} from "../errors.js";
import { comparePy, pyFloatRepr, pyJsonDumps, pyRepr, pyStr, pyStrip } from "../internal/py.js";
import { sleep } from "../internal/time.js";
import { L_CHUNK, L_ENTITY, L_EVIDENCE, L_SOURCE_VERSION, R_HAS_CHUNK } from "../labels.js";
import type { CypherResult, CypherRow } from "../models.js";
import { batches } from "../ops.js";
import {
  type AnswerVocabulary,
  type CountEdgesOptions,
  DEFAULT_MATCH_LIMIT,
  type EdgeRow,
  type EdgeWrite,
  type GraphPrimitives,
  type GraphStore,
  type MatchEdgesOptions,
  type MatchNodesOptions,
  type NodeRow,
  type PassageIndex,
  PassageRows,
  type PassageStems,
  type Props,
  type StorePlan,
  type UpsertNodeOptions,
} from "../protocols.js";
import { answerKeys, holdsSpelling, PASSAGE_CACHE, passageWords } from "../retrieval.js";
import { checkOptions } from "../validate.js";
import {
  AutoCommitStore,
  checkBusyTimeout,
  entityKeys,
  joinsWrite,
  quoteLabel,
  requireIdentifier,
  requireKeys,
  sortedEntries,
  typeCounts,
} from "./cypherPrimitives.js";
import { docs, edgeRow, firstDoc, mergedCurrentEdge, parseDoc } from "./docRows.js";
import { databasePath } from "./kuzu.js";
import { type PlanOps, renderPlan } from "./plans.js";

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS nodes(ns TEXT NOT NULL, id TEXT NOT NULL, label TEXT NOT NULL, doc TEXT NOT NULL, " +
    "PRIMARY KEY(ns, id))",
  "CREATE INDEX IF NOT EXISTS nodes_label ON nodes(label, ns, id)",
  "CREATE TABLE IF NOT EXISTS edges(seq INTEGER PRIMARY KEY, ns TEXT NOT NULL, sid TEXT, etype TEXT NOT NULL, " +
    "from_id TEXT NOT NULL, to_id TEXT NOT NULL, is_current INTEGER, revision INTEGER, doc TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS edges_sid ON edges(ns, sid, revision)",
  "CREATE INDEX IF NOT EXISTS edges_from ON edges(ns, from_id, etype)",
  "CREATE INDEX IF NOT EXISTS edges_to ON edges(ns, to_id, etype)",
];
const KEY_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS entity_keys(ns TEXT NOT NULL, key TEXT NOT NULL, id TEXT NOT NULL, " +
    "PRIMARY KEY(ns, key, id)) WITHOUT ROWID",
  "CREATE INDEX IF NOT EXISTS entity_keys_id ON entity_keys(ns, id)",
  "CREATE TRIGGER IF NOT EXISTS nodes_drop_keys AFTER DELETE ON nodes " +
    "BEGIN DELETE FROM entity_keys WHERE ns = old.ns AND id = old.id; END",
];
const dirty = (row: string): string =>
  `INSERT INTO entity_terms_v5_dirty(ns, id) SELECT ${row}.ns, ${row}.id WHERE NOT EXISTS ` +
  `(SELECT 1 FROM entity_terms_v5_dirty WHERE ns = ${row}.ns AND id = ${row}.id);`;
const TERMS = [
  ...["entity_terms", "entity_terms_v2", "entity_terms_v3", "entity_terms_v4", "entity_terms_v5"].flatMap((name) => [
    ...["", "_dirty"].map((part) => `DROP TABLE IF EXISTS ${name}${part}`),
    ...["insert", "update", "delete"].map((event) => `DROP TRIGGER IF EXISTS ${name}_${event}`),
  ]),
  "CREATE TABLE entity_terms_v5(ns TEXT NOT NULL, key TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(ns, key, id)) " +
    "WITHOUT ROWID",
  "CREATE INDEX entity_terms_v5_id ON entity_terms_v5(ns, id)",
  "CREATE TABLE entity_terms_v5_dirty(ns TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(ns, id)) WITHOUT ROWID",
  `CREATE TRIGGER entity_terms_v5_insert AFTER INSERT ON nodes WHEN NEW.label = '${L_ENTITY}' ` +
    `BEGIN ${dirty("NEW")} END`,
  `CREATE TRIGGER entity_terms_v5_update AFTER UPDATE ON nodes WHEN OLD.label = '${L_ENTITY}' OR NEW.label = ` +
    `'${L_ENTITY}' BEGIN ${dirty("OLD")} ${dirty("NEW")} END`,
  `CREATE TRIGGER entity_terms_v5_delete AFTER DELETE ON nodes WHEN OLD.label = '${L_ENTITY}' ` +
    `BEGIN ${dirty("OLD")} END`,
];
const TERM_NAMES = [
  "entity_terms_v5",
  "entity_terms_v5_dirty",
  "entity_terms_v5_insert",
  "entity_terms_v5_update",
  "entity_terms_v5_delete",
];
const changed = (row: string, id = "id"): string =>
  `INSERT INTO passage_chunks_v3_dirty(ns, id) SELECT ${row}.ns, ${row}.${id} WHERE NOT EXISTS ` +
  `(SELECT 1 FROM passage_chunks_v3_dirty WHERE ns = ${row}.ns AND id = ${row}.${id});`;
const wordsOf = (listed: string): string =>
  "(SELECT sum(w.value) OVER (PARTITION BY o.chunk ORDER BY w.key) AS no, o.chunk AS chunk FROM passage_orders_v3 o, " +
  `json_each('[' || o.words || ']') w WHERE o.chunk IN (SELECT no FROM passage_chunks_v3 WHERE ${listed}))`;
const PART = 1024;
const PARTS = "IN (SELECT no FROM passage_parts_v3)";
const wordDrops = (listed: string): string[] => [
  `DELETE FROM passage_words_v3 WHERE (part, word, chunk) IN (SELECT chunk / ${PART}, no, chunk FROM ${wordsOf(listed)})`,
  `DELETE FROM passage_parts_v3 WHERE no IN (SELECT no / ${PART} FROM passage_chunks_v3 WHERE ${listed}) ` +
    "AND NOT EXISTS (SELECT 1 FROM passage_words_v3 w WHERE w.part = passage_parts_v3.no)",
  `DELETE FROM passage_vocabulary_v3 WHERE no IN (SELECT no FROM ${wordsOf(listed)}) ` +
    `AND NOT EXISTS (SELECT 1 FROM passage_words_v3 w WHERE w.part ${PARTS} AND w.word = passage_vocabulary_v3.no)`,
  `DELETE FROM passage_orders_v3 WHERE chunk IN (SELECT no FROM passage_chunks_v3 WHERE ${listed})`,
  `DELETE FROM passage_chunks_v3 WHERE ${listed}`,
  `DELETE FROM passage_chunks_v3_dirty WHERE ${listed}`,
];
const LIVE_VERSION = `label = '${L_SOURCE_VERSION}' AND json_extract(doc, '$.replaced_at') IS NULL`;
const CURRENT =
  "FROM passage_chunks_v3 WHERE ns = ? AND version IN " +
  `(SELECT id FROM nodes INDEXED BY passage_versions_v3 WHERE ns = ? AND ${LIVE_VERSION})`;
const WORDS = [
  `CREATE INDEX passage_versions_v3 ON nodes(ns, id) WHERE ${LIVE_VERSION}`,
  "CREATE TABLE passage_chunks_v3(no INTEGER PRIMARY KEY AUTOINCREMENT, ns TEXT NOT NULL, id TEXT NOT NULL, " +
    "version TEXT, identity BLOB NOT NULL, quoted BLOB NOT NULL, body BLOB NOT NULL, " +
    "length INTEGER NOT NULL, UNIQUE(ns, id))",
  "CREATE TABLE passage_salt_v3(salt BLOB NOT NULL)",
  "INSERT INTO passage_salt_v3 VALUES (randomblob(16))",
  "CREATE TABLE passage_parts_v3(no INTEGER PRIMARY KEY)",
  "CREATE TABLE passage_words_v3(part INTEGER NOT NULL, word INTEGER NOT NULL, chunk INTEGER NOT NULL, " +
    "n INTEGER NOT NULL, first INTEGER NOT NULL, PRIMARY KEY(part, word, chunk)) WITHOUT ROWID",
  "CREATE TABLE passage_vocabulary_v3(no INTEGER PRIMARY KEY AUTOINCREMENT, word INTEGER NOT NULL UNIQUE)",
  "CREATE TABLE passage_orders_v3(chunk INTEGER PRIMARY KEY, words TEXT NOT NULL, stems BLOB NOT NULL)",
  "CREATE TABLE passage_chunks_v3_dirty(ns TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(ns, id)) WITHOUT ROWID",
  `CREATE TRIGGER passage_chunks_v3_insert AFTER INSERT ON nodes WHEN NEW.label = '${L_CHUNK}' ` +
    `BEGIN ${changed("NEW")} END`,
  `CREATE TRIGGER passage_chunks_v3_update AFTER UPDATE ON nodes WHEN '${L_CHUNK}' IN (OLD.label, NEW.label) AND ` +
    "(OLD.ns, OLD.id, OLD.label, OLD.doc) <> (NEW.ns, NEW.id, NEW.label, NEW.doc) " +
    `BEGIN ${changed("OLD")} ${changed("NEW")} END`,
  `CREATE TRIGGER passage_chunks_v3_delete AFTER DELETE ON nodes WHEN OLD.label = '${L_CHUNK}' ` +
    `BEGIN ${wordDrops("ns = OLD.ns AND id = OLD.id").join("; ")}; END`,
  `CREATE TRIGGER passage_chunks_v3_link AFTER INSERT ON edges WHEN NEW.etype = '${R_HAS_CHUNK}' ` +
    `BEGIN ${changed("NEW", "to_id")} END`,
  `CREATE TRIGGER passage_chunks_v3_unlink AFTER DELETE ON edges WHEN OLD.etype = '${R_HAS_CHUNK}' ` +
    `BEGIN ${changed("OLD", "to_id")} END`,
  "CREATE TRIGGER passage_chunks_v3_relink AFTER UPDATE OF ns, etype, from_id, to_id ON edges " +
    `WHEN '${R_HAS_CHUNK}' IN (OLD.etype, NEW.etype) ` +
    `BEGIN ${changed("OLD", "to_id")} ${changed("NEW", "to_id")} END`,
  `INSERT INTO passage_chunks_v3_dirty(ns, id) SELECT ns, id FROM nodes WHERE label = '${L_CHUNK}'`,
];
const WORD_NAMES = Array.from(
  WORDS.join(" ").matchAll(/CREATE (TABLE|INDEX|TRIGGER) (\w+)/g),
  (m) => [m[1]!, m[2]!] as const,
);
export const WORD_INDEX = Number(WORDS.join(" ").match(/passage_words_v(\d+)/)![1]);
const keysOf = (columns: string, from: string): string =>
  `SELECT DISTINCT ${columns} j.key AS key FROM (${from}) s LEFT JOIN json_each(CASE WHEN s.p <> '{}' AND json_valid(s.p) ` +
  "AND json_type(s.p) = 'object' THEN s.p ELSE '{}' END) j ON 1";
const EDGES =
  "SELECT r.doc AS doc, r.sid AS stored_id, r.ns AS stored_ns, r.from_id AS fa, r.to_id AS tb, r.etype AS et";
const NODES = "SELECT n.doc AS doc, n.id AS stored_id, n.ns AS stored_ns";
const JOIN = "edges r JOIN nodes a ON a.ns = r.ns AND a.id = r.from_id JOIN nodes b ON b.ns = r.ns AND b.id = r.to_id";
const INDEXED = ["source_id", "target_id"];
const PROPERTY_INDEXES = INDEXED.map(
  (key) => `CREATE INDEX IF NOT EXISTS nodes_${key} ON nodes(label, json_extract(doc, '$.${key}'))`,
);
const SCHEMA_NAMES = Array.from(
  [...SCHEMA, ...PROPERTY_INDEXES, ...KEY_SCHEMA].join(" ").matchAll(/EXISTS (\w+)/g),
  (m) => m[1],
);
const READONLY = "attempt to write a readonly database";
const BATCH = 500;
const LOAD_BATCH = 125;
const ROWS = 200;
const BUSY_MS = 5000;
const MAX_PAUSE_MS = 20;
const NO_CYPHER = "the sqlite store cannot run Cypher; it has no Cypher engine, so read through the typed calls";
const KUZU_INSTEAD = `use new KuzuStore(path), or ${STORE_KUZU_HINT}`;
const NO_SQLITE = `SQLiteStore needs node:sqlite, built into Node 22.13 and later; upgrade Node to use it, or ${KUZU_INSTEAD}`;
const BUN_SQLITE = `SQLiteStore needs node:sqlite, which Bun does not provide; ${KUZU_INSTEAD}`;

const jv = (value: unknown): string => pyJsonDumps(value, { ensureAscii: false, default: pyStr });
const path = (key: string): string => `$.${requireIdentifier(key)}`;
const prop = (alias: string, key: string): string => `json_extract(${alias}.doc, '${path(key)}')`;
const planColumn = (alias: string, field: string): string => {
  if (field === "id") return alias === "r" ? "r.sid" : `${alias}.id`;
  return alias === "r" && field === "type" ? "r.etype" : prop(alias, field);
};
const PLAN_OPS: PlanOps = {
  in: (column, param) => `${column} IN (SELECT value FROM json_each(${param}))`,
  starts_with: (column, param) => `instr(${column}, ${param}) = 1`,
};
const byKey = (a: unknown[], b: unknown[]): number => ((a[1] as string) < (b[1] as string) ? -1 : 1);
const marks = (values: readonly unknown[]): string => values.map(() => "?").join(", ");
const flag = (value: unknown): number | null => (value == null ? null : value ? 1 : 0);
const bind = (value: unknown): SQLInputValue =>
  (typeof value === "boolean" ? flag(value) : (value ?? null)) as SQLInputValue;

/**
 * Write numbers in ascending order as the first one and the differences, which wordsOf adds up again.
 *
 * @param numbers (Iterable<number>): different positive numbers.
 * @return (string): the first number and the differences, with commas between them.
 */
function gaps(numbers: Iterable<number>): string {
  return [...numbers]
    .sort((a, b) => a - b)
    .map((n, i, all) => n - (all[i - 1] ?? 0))
    .join(",");
}

/**
 * Pack a chunk's stem ids into 16 bits each when they fit; wider ones get one more byte, so the length is odd.
 *
 * @param order (Uint32Array): the stem ids, from passageWords.
 * @param words (number): how many different stems the chunk has.
 * @return (Uint8Array): the packed ids, with 0xFFFF between sentences.
 */
export function narrow(order: Uint32Array, words: number): Uint8Array {
  if (words < 0xffff) return new Uint8Array(Uint16Array.from(order).buffer);
  const packed = new Uint8Array(order.byteLength + 1);
  packed.set(new Uint8Array(order.buffer, order.byteOffset, order.byteLength));
  return packed;
}

/**
 * Undo narrow.
 *
 * @param packed (Uint8Array): the stored stem ids.
 * @return (Uint32Array): them as passageWords gives them.
 */
export function widen(packed: Uint8Array): Uint32Array {
  const bytes = Uint8Array.from(packed);
  if (bytes.length % 2) return new Uint32Array(bytes.slice(0, -1).buffer);
  return Uint32Array.from(new Uint16Array(bytes.buffer), (id) => (id === 0xffff ? 0xffffffff : id));
}

/**
 * Load Node's built-in SQLite module, or raise missing_package on a Node without it.
 *
 * @return (typeof import("node:sqlite")): the module.
 */
export function loadSqlite(): typeof import("node:sqlite") {
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  let sqlite: typeof import("node:sqlite") | undefined;
  try {
    if (major > 22 || (major === 22 && minor >= 13))
      sqlite = process.getBuiltinModule?.("node:sqlite") as typeof import("node:sqlite") | undefined;
  } catch {
    sqlite = undefined;
  }
  if (sqlite === undefined) {
    throw new StoreError(process.versions.bun ? BUN_SQLITE : NO_SQLITE, { code: "missing_package" });
  }
  return sqlite;
}

/**
 * Whether a SQLite file holds a graph; one that cannot be read counts as holding one.
 *
 * @param file (string): the existing file.
 * @return (boolean): false when it has no nodes table or no node.
 */
export function holdsNodes(file: string): boolean {
  let db: DatabaseSync | undefined;
  try {
    db = new (loadSqlite().DatabaseSync)(file);
    return Object.values(db.prepare("SELECT EXISTS(SELECT 1 FROM nodes)").get() ?? {})[0] !== 0;
  } catch (exc) {
    return !errorMessage(exc).includes("no such table");
  } finally {
    db?.close();
  }
}

/**
 * Add one JSON equality clause per filter entry, in sorted key order.
 *
 * @param alias (string): the table alias whose doc column is filtered.
 * @param equals (Props | null | undefined): the property filter.
 * @param where (string[]): the clauses to extend.
 * @param params (unknown[]): the parameters to extend.
 */
function whereEquals(alias: string, equals: Props | null | undefined, where: string[], params: unknown[]): void {
  for (const [key, value] of sortedEntries(equals)) {
    if (value == null) {
      where.push(`json_type(${alias}.doc, ?) = 'null'`);
      params.push(path(key));
    } else if (typeof value === "object") {
      where.push(`${prop(alias, key)} = json(?)`);
      params.push(jv(value));
    } else {
      where.push(`${prop(alias, key)} = ?`);
      params.push(value);
    }
  }
}

/**
 * Prefer a matching property index, then the label index unless the read filters on ids.
 *
 * @param indexed (ReadonlySet<string>): the keys whose property index exists in the file.
 * @param equals (Props | null | undefined): property name to required value.
 * @param anyOf (MatchNodesOptions["any_of"]): property name to accepted values.
 * @return (string): the clause.
 */
function nodesFrom(
  indexed: ReadonlySet<string>,
  equals: Props | null | undefined,
  anyOf?: MatchNodesOptions["any_of"],
): string {
  const filtered = new Set(
    sortedEntries(equals)
      .filter(([, value]) => value != null && typeof value !== "object")
      .map(([key]) => key),
  );
  for (const [key, values] of Object.entries(anyOf ?? {})) if (values.length) filtered.add(key);
  const key = INDEXED.find((k) => filtered.has(k) && indexed.has(k));
  if (key !== undefined) return `nodes n INDEXED BY nodes_${key}`;
  return filtered.has("id") ? "nodes n" : "nodes n INDEXED BY nodes_label";
}

/**
 * Render a seconds value for error messages: Python's float text without a trailing .0.
 *
 * @param seconds (number): the value in seconds.
 * @return (string): its text.
 */
function secondsText(seconds: number): string {
  const text = pyFloatRepr(seconds);
  return text.endsWith(".0") ? text.slice(0, -2) : text;
}

/**
 * Run a call, retrying it after a short random pause while the file is locked, until the busy timeout runs out.
 *
 * @param call (() => T): the work, which may raise a locked error at once instead of waiting.
 * @param timeoutMs (number): how long to keep retrying, in milliseconds.
 * @return (T): its result.
 */
function whileLocked<T>(call: () => T, timeoutMs: number = BUSY_MS): T {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return call();
    } catch (exc) {
      if (!errorMessage(exc).includes("database is locked") || Date.now() >= deadline) throw exc;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1 + Math.random() * (MAX_PAUSE_MS - 1));
  }
}

const WRITE_QUEUES = new Map<string, object>();

export interface SQLiteStoreOptions {
  /** Open an existing file read-only, so every write raises read_only_store. */
  read_only?: boolean | undefined;
  /** Seconds a statement waits for another writer's lock before write_conflict; 0 waits not at all. Default 5. */
  busyTimeout?: number | undefined;
}

export class SQLiteStore extends AutoCommitStore implements GraphStore {
  readonly queryLabels: readonly string[] = [];
  override readonly isolatesProcesses = true;
  readonly waitsForWriters = true;
  readonly path: string;
  readonly busyTimeout: number;
  private readonly busyMs: number;
  private readonly db: DatabaseSync;
  private inTransaction = false;
  private indexed: ReadonlySet<string> = new Set();
  private keyed = false;
  private termed = false;
  private worded = false;
  private readonly chunked = new Map<string, number>();
  private readonly unindexed = new Map<string, number>();
  private vocabulary?: { state: string; rows: [CypherRow[], CypherRow[]] };
  private passages?: { state: string; rows: PassageRows };

  /**
   * Open a SQLite store on a file path, or ":memory:" for a database that lives only in this store.
   *
   * @param file (string): the database file, created with its folder when missing unless read_only is set.
   * @param options (SQLiteStoreOptions): read_only opens an existing file read-only, so every write raises read_only_store;
   * busyTimeout is the seconds a statement waits for another writer's lock before write_conflict, 0 for none.
   */
  constructor(file = "selfgraph.sqlite", options: SQLiteStoreOptions = {}) {
    super();
    checkOptions("SQLiteStore", options, ["read_only", "busyTimeout"]);
    this.busyTimeout = checkBusyTimeout(options.busyTimeout === undefined ? 5 : options.busyTimeout);
    this.busyMs = Math.min(Math.round(this.busyTimeout * 1000), 2_147_483_647);
    if (splitScheme(file)[0]) {
      throw new StoreError(
        `SQLiteStore takes a local path, not the server URI ${pyRepr(maskUri(file))}; pass a file path for SQLite`,
        { code: "invalid_setting", field: "uri" },
      );
    }
    const sqlite = loadSqlite();
    this.path = databasePath(file) || ":memory:";
    const readOnly = options.read_only === true && this.path !== ":memory:";
    if (readOnly && !existsSync(this.path)) throw missingStore(`no store exists at ${pyRepr(this.path)}`, "uri");
    try {
      if (this.path !== ":memory:" && !readOnly) mkdirSync(dirname(this.path), { recursive: true });
      this.db = new sqlite.DatabaseSync(this.path, { readOnly });
      this.db.exec(`PRAGMA busy_timeout = ${this.busyMs}`);
      if (this.path !== ":memory:" && !readOnly) {
        this.db.exec("PRAGMA page_size = 4096");
        whileLocked(() => this.db.exec("PRAGMA journal_mode = WAL"), this.busyMs);
        this.db.exec("PRAGMA synchronous = NORMAL");
        this.checkpointEvery(32);
        this.db.exec("PRAGMA cache_size = -16384");
        this.db.exec("PRAGMA secure_delete = ON");
      }
      this.db.exec("PRAGMA busy_timeout = 0");
    } catch (exc) {
      const { code, message, syscall } = exc as NodeJS.ErrnoException;
      const reason =
        syscall === undefined ? message : `cannot create directory ${pyRepr(dirname(this.path))} (${code})`;
      throw new StoreError(`could not open SQLite database ${pyRepr(this.path)}: ${reason}`, {
        code: "store_unreachable",
        cause: exc,
      });
    }
  }

  /**
   * Share one write queue with every store object on this file, so they take turns instead of waiting on its lock.
   *
   * @return (object): the key of the file's write queue, or this store for an in-memory database.
   */
  override writeQueueKey(): object {
    if (this.path === ":memory:") return this;
    let key = WRITE_QUEUES.get(this.path);
    if (key === undefined) {
      key = {};
      WRITE_QUEUES.set(this.path, key);
    }
    return key;
  }

  protected async _run(): Promise<CypherResult> {
    throw new StoreError(NO_CYPHER, { code: "unsupported_read" });
  }

  /**
   * Run one SQLite call, raising TransientError for a locked database and StoreError for any other failure.
   *
   * @param call (() => T): the call.
   * @return (T): its result.
   */
  private sqlite<T>(call: () => T): T {
    try {
      return call();
    } catch (exc) {
      if (exc instanceof StoreError) throw exc;
      const message = errorMessage(exc);
      if (message.includes("database is locked")) {
        throw new TransientError(
          `SQLite database ${pyRepr(this.path)} is locked by another writer; wait longer with busy_timeout ` +
            `(currently ${secondsText(this.busyTimeout)} seconds)`,
          { code: "write_conflict" },
        );
      }
      if (message.includes(READONLY)) {
        throw new StoreError("SQLite statement failed: this SQLite database is open read-only and refuses writes", {
          code: "read_only_store",
        });
      }
      throw new StoreError(`SQLite statement failed: ${message}`);
    }
  }

  /**
   * Run one SQLite call, retrying a locked database after a short random pause off the event loop until the busy timeout runs out. A writer that saves many texts frees the file only for a few milliseconds between two, which a longer pause misses.
   *
   * @param call (() => T): the call.
   * @return (Promise<T>): its result, or a write_conflict TransientError once the wait runs out.
   */
  private async retry<T>(call: () => T): Promise<T> {
    const deadline = Date.now() + this.busyMs;
    for (;;) {
      try {
        return this.sqlite(call);
      } catch (exc) {
        const left = deadline - Date.now();
        if (!(exc instanceof TransientError) || left <= 0) throw exc;
        await sleep(Math.min(1 + Math.random() * (MAX_PAUSE_MS - 1), left));
      }
      this.requireOpen();
    }
  }

  /**
   * Run one statement, turning a SQLite failure into a StoreError.
   *
   * @param sql (string): the statement.
   * @param params (readonly unknown[] | Props): positional or named parameters.
   * @param write (boolean): return the changed row count instead of the rows.
   * @return (CypherRow[] | number): the rows, or the changed row count for a write.
   */
  private execute(sql: string, params: readonly unknown[] | Props = [], write = false): CypherRow[] | number {
    this.requireOpen();
    return this.sqlite(() => {
      const statement = this.db.prepare(sql);
      if (!Array.isArray(params)) return statement.all(params as Record<string, SQLInputValue>) as CypherRow[];
      const values = params.map(bind);
      return write ? Number(statement.run(...values).changes) : (statement.all(...values) as CypherRow[]);
    });
  }

  private rows(sql: string, params: readonly unknown[] | Props = []): CypherRow[] {
    return this.execute(sql, params) as CypherRow[];
  }

  /**
   * Set how large the log grows before SQLite copies it into the file, whatever page size the file has.
   *
   * @param megabytes (number): the log size.
   */
  private checkpointEvery(megabytes: number): void {
    const { page_size } = this.db.prepare("PRAGMA page_size").get() as { page_size: number };
    this.db.exec(`PRAGMA wal_autocheckpoint = ${Math.floor((megabytes * 2 ** 20) / page_size)}`);
  }

  private read(sql: string, params: readonly unknown[] | Props = []): Promise<CypherRow[]> {
    return this.retry(() => this.rows(sql, params));
  }

  private write(sql: string, params: readonly unknown[] = []): number {
    return this.execute(sql, params, true) as number;
  }

  private has(ns: string, label: string, id: string): boolean {
    return this.rows("SELECT 1 AS x FROM nodes WHERE ns = ? AND id = ? AND label = ?", [ns, id, label]).length > 0;
  }

  /**
   * Run the statements inside as one SQLite transaction in the file's write queue, joining the caller's own transaction. Another caller's open transaction is waited for, not joined.
   *
   * @param fn (() => Promise<T> | T): the statements.
   * @return (Promise<T>): their result, committed on success and rolled back on error.
   */
  private atomic<T>(fn: () => Promise<T> | T): Promise<T> {
    return super.transaction(async () => {
      this.requireOpen();
      if (this.inTransaction) return fn();
      const began = await this.retry(() => {
        if (this.inTransaction) return false;
        this.db.exec("BEGIN IMMEDIATE");
        this.inTransaction = true;
        return true;
      });
      if (!began) return fn();
      try {
        const out = await fn();
        if (!this.closed) await this.retry(() => this.db.exec("COMMIT"));
        return out;
      } catch (exc) {
        if (!this.closed) this.sqlite(() => this.db.exec("ROLLBACK"));
        throw exc;
      } finally {
        this.inTransaction = false;
      }
    });
  }

  /**
   * Run one write group at a time as a SQLite transaction, so an insert is all-or-nothing. Once it is saved, the word index gets one batch for each full batch of chunks this store wrote since the last one, so a long document pays for its own words and a short one after it does not.
   *
   * @param fn ((tx: GraphPrimitives) => Promise<T>): the writes.
   * @return (Promise<T>): their result, committed on success and rolled back on error.
   */
  override async transaction<T>(fn: (tx: GraphPrimitives) => Promise<T>): Promise<T> {
    if (joinsWrite(this)) return this.atomic(() => fn(this));
    let written: Array<[ns: string, count: number]> = [];
    const out = await this.atomic(async () => {
      try {
        const result = await fn(this);
        written = [...this.chunked];
        return result;
      } finally {
        this.chunked.clear();
      }
    });
    for (const [ns, count] of written) await this.indexWritten(ns, count);
    return out;
  }

  /**
   * Read the file on a connection of its own, in one read transaction, so every read sees one committed state. Writers go on meanwhile. An in-memory database has one connection, so its writers wait instead.
   *
   * @param fn ((reader: GraphPrimitives) => Promise<T>): the reads.
   * @return (Promise<T>): their result.
   */
  override async readSnapshot<T>(fn: (reader: GraphPrimitives) => Promise<T>): Promise<T> {
    if (this.path === ":memory:") return super.readSnapshot(fn);
    const reader = new SQLiteStore(this.path, { read_only: true, busyTimeout: this.busyTimeout });
    try {
      reader.db.exec("BEGIN");
      reader.inTransaction = true;
      await reader.read("SELECT 1 FROM sqlite_master LIMIT 1");
      return await fn(reader);
    } finally {
      await reader.close();
    }
  }

  private schemaNames(): Set<unknown> {
    return new Set(this.rows("SELECT name FROM sqlite_master").map((r) => r.name));
  }

  /**
   * Run an optional schema write, which a read-only file goes without.
   *
   * @param write (() => unknown): the write.
   */
  private unlessReadOnly(write: () => unknown): void {
    try {
      write();
    } catch (exc) {
      if (!(exc instanceof StoreError && exc.code === "read_only_store")) throw exc;
    }
  }

  /**
   * Create any missing tables and indexes, skipping optional ones on a read-only file, and key earlier entities.
   *
   * @return (Set<unknown>): the table and index names, read without the write lock when none is missing.
   */
  private ensureSchema(): Set<unknown> {
    const names = this.schemaNames();
    if ([...SCHEMA_NAMES, ...TERM_NAMES, ...WORD_NAMES.map(([, name]) => name)].every((name) => names.has(name))) {
      return names;
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const stmt of SCHEMA) this.write(stmt);
      for (const stmt of [...PROPERTY_INDEXES, ...KEY_SCHEMA]) {
        this.unlessReadOnly(() => this.write(stmt));
      }
      if (!names.has("entity_keys") && this.schemaNames().has("nodes_drop_keys")) {
        for (const row of this.rows("SELECT ns, id, doc FROM nodes WHERE label = ?", [L_ENTITY])) {
          let props: Props;
          try {
            props = JSON.parse(row.doc as string) as Props;
          } catch {
            continue;
          }
          this.writeKeys(row.ns as string, new Map([[row.id as string, props]]));
        }
      }
      if (!TERM_NAMES.every((name) => this.schemaNames().has(name))) {
        this.unlessReadOnly(() => this.createTerms());
      }
      if (!WORD_NAMES.every(([, name]) => this.schemaNames().has(name))) {
        this.unlessReadOnly(() => {
          for (let version = 1; version <= WORD_INDEX; version++) {
            for (const [kind, name] of WORD_NAMES) {
              this.write(`DROP ${kind} IF EXISTS ${name.replace(`_v${WORD_INDEX}`, `_v${version}`)}`);
            }
          }
          for (const stmt of WORDS) this.write(stmt);
        });
      }
      this.db.exec("COMMIT");
    } catch (exc) {
      this.db.exec("ROLLBACK");
      throw exc;
    }
    return this.schemaNames();
  }

  /**
   * Insert rows a block per statement, since a statement per row costs more than the row.
   *
   * @param into (string): the table and its columns.
   * @param rows (readonly unknown[][]): one value per column.
   * @param conflict (string): the ON CONFLICT clause, or "" for none.
   */
  private insert(into: string, rows: readonly unknown[][], conflict = ""): void {
    for (const block of batches(rows, ROWS)) {
      const values = Array(block.length)
        .fill(`(${marks(block[0]!)})`)
        .join(", ");
      this.write(`INSERT INTO ${into} VALUES ${values}${conflict}`, block.flat());
    }
  }

  /**
   * Replace the lookup-key and answer-key rows of some entities, so neither table needs a scan to be read.
   *
   * @param ns (string): namespace.
   * @param entities (ReadonlyMap<string, Props>): the encoded entity properties by id, at most one batch.
   */
  private indexEntities(ns: string, entities: ReadonlyMap<string, Props>): void {
    if (this.keyed) this.writeKeys(ns, entities);
    if (this.termed) this.writeTerms(ns, entities);
  }

  /**
   * Replace the key rows of some entities, one per lookup key, so entitiesMatching reads them without a scan.
   *
   * @param ns (string): namespace.
   * @param entities (ReadonlyMap<string, Props>): the encoded entity properties by id, at most one batch.
   */
  private writeKeys(ns: string, entities: ReadonlyMap<string, Props>): void {
    this.replaceRows("entity_keys", ns, new Map([...entities].map(([id, props]) => [id, entityKeys(props)])));
  }

  /**
   * Give some entities new rows in a key table, touching only the rows that differ.
   *
   * @param table (string): the key table, with the columns ns, key, and id.
   * @param ns (string): namespace.
   * @param keys (ReadonlyMap<string, Iterable<string>>): the keys each entity has now, by entity id.
   */
  private replaceRows(table: string, ns: string, keys: ReadonlyMap<string, Iterable<string>>): void {
    const ids = [...keys.keys()];
    const wanted = new Map([...keys].map(([id, own]) => [id, new Set(own)]));
    const gone: unknown[][] = [];
    for (const row of this.rows(`SELECT key, id FROM ${table} WHERE ns = ? AND id IN (${marks(ids)})`, [ns, ...ids]))
      if (!wanted.get(row.id as string)!.delete(row.key as string)) gone.push([ns, row.key, row.id]);
    for (const block of batches(gone.sort(byKey), ROWS)) {
      const values = block.map(() => "(?, ?, ?)").join(", ");
      this.write(`DELETE FROM ${table} WHERE (ns, key, id) IN (VALUES ${values})`, block.flat());
    }
    const rows = [...wanted].flatMap(([id, own]) => [...own].map((key) => [ns, key, id]));
    this.insert(`${table}(ns, key, id)`, rows.sort(byKey));
  }

  /**
   * Set up the schema, rechecking it between lock attempts so processes opening a new file at once pass.
   */
  async initialize(): Promise<void> {
    const names = await this.retry(() => this.ensureSchema());
    this.indexed = new Set(INDEXED.filter((key) => names.has(`nodes_${key}`)));
    this.keyed = names.has("nodes_drop_keys");
    this.termed = TERM_NAMES.every((name) => names.has(name));
    this.worded = WORD_NAMES.every(([, name]) => names.has(name));
  }

  /**
   * Create the answer-key table, filled from the stored entities, and the triggers that mark changed entities.
   */
  private createTerms(): void {
    for (const stmt of TERMS) this.write(stmt);
    for (const row of this.rows("SELECT ns, id, doc FROM nodes WHERE label = ?", [L_ENTITY])) {
      this.writeTerms(row.ns as string, new Map([[row.id as string, JSON.parse(row.doc as string) as Props]]));
    }
  }

  /**
   * Replace some entities' rows in the answer-key table with the keys of their names.
   *
   * @param ns (string): namespace.
   * @param entities (ReadonlyMap<string, Props>): the encoded entity properties by id, at most one batch.
   */
  private writeTerms(ns: string, entities: ReadonlyMap<string, Props>): void {
    const keys = [...entities].map(([id, props]): [string, Iterable<string>] => {
      const names = [props.name, ...((props.aliases as unknown[] | undefined) ?? [])];
      return [id, answerKeys(names.filter((n) => typeof n === "string"))];
    });
    this.replaceRows("entity_terms_v5", ns, new Map(keys));
    const ids = [...entities.keys()];
    this.write(`DELETE FROM entity_terms_v5_dirty WHERE ns = ? AND id IN (${marks(ids)})`, [ns, ...ids]);
  }

  /**
   * Delete some entities' rows from the answer-key table and its table of changed entities.
   *
   * @param ns (string): namespace.
   * @param ids (string[]): entity ids, at most one batch.
   */
  private dropTerms(ns: string, ids: string[]): void {
    for (const table of ["entity_terms_v5", "entity_terms_v5_dirty"]) {
      this.write(`DELETE FROM ${table} WHERE ns = ? AND id IN (${marks(ids)})`, [ns, ...ids]);
    }
  }

  /**
   * Re-key the entities of a namespace that a writer changed without updating the answer-key and key tables.
   *
   * @param ns (string): namespace.
   * @return (Promise<boolean>): false when changed entities remain because the file is read-only or locked.
   */
  private async refreshTerms(ns: string): Promise<boolean> {
    if (!(await this.read("SELECT 1 AS x FROM entity_terms_v5_dirty WHERE ns = ? LIMIT 1", [ns])).length) return true;
    try {
      await this.atomic(() => {
        for (const row of this.rows(
          "SELECT d.id AS id, n.doc AS doc FROM entity_terms_v5_dirty d LEFT JOIN nodes n " +
            "ON n.ns = d.ns AND n.id = d.id AND n.label = ? WHERE d.ns = ?",
          [L_ENTITY, ns],
        )) {
          const id = row.id as string;
          let props: Props;
          if (row.doc == null) props = {};
          else {
            try {
              props = JSON.parse(row.doc as string) as Props;
            } catch {
              throw storedDataError({ id, ns });
            }
            if (typeof props !== "object" || props === null) throw storedDataError({ id, ns });
          }
          if (this.keyed) this.writeKeys(ns, new Map([[id, props]]));
          if (row.doc == null) this.dropTerms(ns, [id]);
          else this.writeTerms(ns, new Map([[id, props]]));
        }
      });
    } catch (exc) {
      if (exc instanceof TransientError || (exc instanceof StoreError && exc.code === "read_only_store")) return false;
      throw exc;
    }
    return true;
  }

  /**
   * Take some chunks and their words out of the word index and its table of changed chunks.
   *
   * @param ns (string): namespace.
   * @param ids (string[]): chunk ids, at most one batch.
   */
  private dropWords(ns: string, ids: string[]): void {
    for (const stmt of wordDrops(`ns = ? AND id IN (${marks(ids)})`)) this.write(stmt, [ns, ...ids]);
  }

  /**
   * Number word stems for the word index, so the file never holds a readable word there.
   *
   * @return ((word: string) => number): gives a stem's 48-bit digest, salted per file; the same in both SDKs.
   */
  private wordKeys(): (word: string) => number {
    const salted = createHash("sha256").update(
      this.rows("SELECT salt FROM passage_salt_v3")[0]!.salt as unknown as Uint8Array,
    );
    const keys = new Map<string, number>();
    return (word) => {
      let key = keys.get(word);
      if (key === undefined) {
        key = salted.copy().update(word).digest().readUIntBE(0, 6);
        keys.set(word, key);
      }
      return key;
    };
  }

  /**
   * Look up the short numbers of some word stems in the word index.
   *
   * @param words (Iterable<string>): the word stems.
   * @return (Map<string, number>): the number of each stem the index holds.
   */
  private wordNumbers(words: Iterable<string>): Map<string, number> {
    const key = this.wordKeys();
    const keys = [...new Set(words)].map((word) => [word, key(word)] as const);
    const found = new Map<number, number>();
    for (let i = 0; i < keys.length; i += BATCH) {
      const batch = keys.slice(i, i + BATCH).map(([, k]) => k);
      const sql = `SELECT word, no FROM passage_vocabulary_v3 WHERE word IN (${marks(batch)})`;
      for (const r of this.rows(sql, batch)) found.set(r.word as number, r.no as number);
    }
    return new Map(keys.flatMap(([word, k]) => (found.has(k) ? [[word, found.get(k)!]] : [])));
  }

  /**
   * Give each word stem a short number, adding the stems the word index does not hold yet.
   *
   * @param words (ReadonlySet<string>): the word stems.
   * @return (Map<string, number>): each stem's number.
   */
  private numberWords(words: ReadonlySet<string>): Map<string, number> {
    const found = this.wordNumbers(words);
    const added = [...words].filter((word) => !found.has(word));
    const add = this.db.prepare("INSERT INTO passage_vocabulary_v3(word) VALUES (?)");
    for (const key of [...new Set(added.map(this.wordKeys()))].sort((a, b) => a - b)) add.run(key);
    return new Map([...found, ...this.wordNumbers(added)]);
  }

  /**
   * Count a namespace's chunks that the word index does not hold yet.
   *
   * @param ns (string): namespace.
   * @return (number): the new and changed chunks.
   */
  private wordsWaiting(ns: string): number {
    return Number(this.rows("SELECT count(*) AS n FROM passage_chunks_v3_dirty WHERE ns = ?", [ns])[0]!.n);
  }

  /**
   * Index one batch of a namespace's new and changed chunks for each full batch this store wrote, without counting those that wait. A failure is left to the next read, because the write before it is already saved.
   *
   * @param ns (string): namespace.
   * @param count (number): the chunks just written.
   */
  private async indexWritten(ns: string, count: number): Promise<void> {
    this.unindexed.set(ns, (this.unindexed.get(ns) ?? 0) + count);
    try {
      for (let left = this.unindexed.get(ns)!; left >= LOAD_BATCH; left = this.unindexed.get(ns) ?? 0) {
        this.unindexed.set(ns, left - LOAD_BATCH);
        await super.transaction(async () => {
          if (this.worded) await this.indexBatch(ns, LOAD_BATCH);
        });
      }
    } catch {
      this.unindexed.delete(ns);
    }
  }

  /**
   * Index the words of one batch of a namespace's new and changed chunks, in one transaction. The word table is kept in parts of consecutive chunks, so a batch rewrites pages of the last part only and not all over the table. SQLite copies its log back to the file less often meanwhile. It lets the event loop turn at the end, because a writer that never pauses would otherwise hold the loop.
   *
   * @param ns (string): namespace.
   * @param size (number): the most chunks to index.
   */
  private async indexBatch(ns: string, size: number): Promise<void> {
    const sql =
      "SELECT d.id AS id, n.doc AS doc, (SELECT e.from_id FROM edges e WHERE e.ns = d.ns AND e.to_id = d.id AND " +
      "e.etype = ? LIMIT 1) AS version FROM (SELECT ns, id FROM passage_chunks_v3_dirty WHERE ns = ? LIMIT ?) d " +
      "LEFT JOIN nodes n ON n.ns = d.ns AND n.id = d.id AND n.label = ?";
    try {
      await this.atomic(() => {
        this.checkpointEvery(64);
        const rows = this.rows(sql, [R_HAS_CHUNK, ns, size, L_CHUNK]);
        this.dropWords(
          ns,
          rows.map((r) => r.id as string),
        );
        this.writeWords(
          ns,
          rows.filter((r) => r.doc != null),
        );
      });
    } finally {
      if (!this.closed) this.checkpointEvery(32);
    }
    await new Promise((resolve) => setImmediate(resolve));
  }

  /**
   * Index the words of a namespace's new and changed chunks, a batch per transaction. Writes run between the batches of the chunks that waited at the start. One last turn in the write queue indexes what those writes added, so a busy writer cannot keep a search waiting. The last turn holds only the queue, so each batch still commits on its own and another process can write in between.
   *
   * @param ns (string): namespace.
   * @param read (() => PassageIndex | null): reads the index in the last turn, before another write can run.
   * @return (Promise<PassageIndex | null>): what it read, or null when the file is read-only or locked.
   */
  private async refreshWords(ns: string, read: () => PassageIndex | null): Promise<PassageIndex | null> {
    const batches = (): Promise<number> => this.retry(() => Math.ceil(this.wordsWaiting(ns) / BATCH));
    const index = async (count: number): Promise<void> => {
      for (let i = 0; i < count; i++) await super.transaction(() => this.indexBatch(ns, BATCH));
    };
    try {
      await index((await batches()) - 1);
      return await super.transaction(async () => {
        await index(await batches());
        this.unindexed.delete(ns);
        return this.retry(read);
      });
    } catch (exc) {
      if (exc instanceof TransientError || (exc instanceof StoreError && exc.code === "read_only_store")) return null;
      throw exc;
    }
  }

  /**
   * Add chunks to the word index.
   *
   * @param ns (string): namespace.
   * @param rows (CypherRow[]): each chunk's id, source version id, and stored document.
   */
  private writeWords(ns: string, rows: CypherRow[]): void {
    const counted: Array<[no: number, counts: Map<string, number>, order: Uint32Array]> = [];
    this.sqlite(() => {
      const addChunk = this.db.prepare(
        "INSERT INTO passage_chunks_v3(ns, id, version, identity, quoted, body, length) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      const addOrder = this.db.prepare("INSERT INTO passage_orders_v3 VALUES (?, ?, ?)");
      const addPart = this.db.prepare("INSERT OR IGNORE INTO passage_parts_v3 VALUES (?)");
      const addWord = this.db.prepare("INSERT INTO passage_words_v3 VALUES (?, ?, ?, ?, ?)");
      for (const row of rows) {
        const props = parseDoc({ doc: row.doc, stored_id: row.id, stored_ns: ns });
        const text = typeof props.text === "string" ? pyStrip(props.text) : "";
        if (!text) continue;
        const section = typeof props.section === "string" ? props.section : "";
        const [length, counts, order, digests] = passageWords(section, text);
        const id = [ns, row.id, row.version].map(bind);
        const no = Number(addChunk.run(...id, ...digests.map((d) => Buffer.from(d, "hex")), length).lastInsertRowid);
        counted.push([no, counts, order]);
      }
      const numbers = this.numberWords(new Set(counted.flatMap(([, counts]) => [...counts.keys()])));
      const words: Array<[word: number, no: number, n: number, first: number]> = [];
      for (const [no, counts, order] of counted) {
        const own = Array.from(counts.keys(), (word) => numbers.get(word)!);
        let first = 0;
        for (const n of counts.values()) words.push([own[first]!, no, n, first++]);
        addOrder.run(no, gaps(own), narrow(order, counts.size));
        if (own.length) addPart.run(Math.floor(no / PART));
      }
      const part = (no: number): number => Math.floor(no / PART);
      words.sort((a, b) => part(a[1]) - part(b[1]) || a[0] - b[0] || a[1] - b[1]);
      for (const word of words) addWord.run(part(word[1]), ...word);
    });
  }

  /**
   * Let the reads inside see the file as it is at the first one, whatever another process commits meanwhile.
   *
   * @param read ((settled: boolean) => T): the reads, told whether no transaction was open, so nothing they read can be rolled back.
   * @return (T): their result.
   */
  private snapshot<T>(read: (settled: boolean) => T): T {
    if (this.inTransaction) return read(false);
    this.db.exec("BEGIN");
    try {
      return read(true);
    } finally {
      this.db.exec("COMMIT");
    }
  }

  /**
   * Name the state of the file for a namespace's cached reads.
   *
   * @param ns (string): namespace.
   * @return (string): the namespace and two counters; this connection's writes move one of them and the commits of every other connection, in this process or another, move the other.
   */
  private state(ns: string): string {
    const [now] = this.rows("SELECT data_version, total_changes() AS changes FROM pragma_data_version");
    return JSON.stringify([ns, now!.data_version, now!.changes]);
  }

  /**
   * Read the chunks of the source versions no newer one replaced, or reuse the last read until a write.
   *
   * @param ns (string): namespace.
   * @param settled (boolean): from snapshot; rows read inside an open transaction are not kept, as it may roll back.
   * @return (PassageRows): the chunks by number; at most PASSAGE_CACHE of one namespace are kept.
   */
  private currentPassages(ns: string, settled: boolean): PassageRows {
    const state = this.state(ns);
    if (this.passages?.state === state) return this.passages.rows;
    this.passages = undefined;
    const hex = (value: unknown): string => Buffer.from(value as Uint8Array).toString("hex");
    const rows = new PassageRows();
    for (const r of this.rows(`SELECT no, id, version, identity, quoted, body, length ${CURRENT}`, [ns, ns])) {
      const no = r.no as number;
      rows.set(no, {
        no,
        id: r.id as string,
        version: r.version as string,
        identity: hex(r.identity),
        quoted: hex(r.quoted),
        body: hex(r.body),
        length: r.length as number,
      });
    }
    rows.others = this.rows("SELECT 1 FROM passage_chunks_v3 LIMIT 1 OFFSET ?", [2 * rows.size]).length > 0;
    if (settled && rows.size <= PASSAGE_CACHE) this.passages = { state, rows };
    return rows;
  }

  /**
   * Read the word index, or give null for good once a newer release removed it to build its own.
   *
   * @param ns (string): namespace.
   * @param words (readonly string[]): the word stems.
   * @return (Promise<PassageIndex | null>): the chunks and the counts, or null to read every chunk instead.
   */
  async passageIndex(ns: string, words: readonly string[]): Promise<PassageIndex | null> {
    try {
      return this.worded ? await this.readIndex(ns, words) : null;
    } catch (exc) {
      if (!errorMessage(exc).includes("no such table: passage_")) throw exc;
      this.worded = false;
      return null;
    }
  }

  /**
   * Read the chunks of the source versions no newer one replaced, and where some word stems stand in them. The check for waiting chunks and the read run without a pause between them, so no write of this process falls in the middle.
   *
   * @param ns (string): namespace.
   * @param words (readonly string[]): the word stems.
   * @return (Promise<PassageIndex | null>): the chunks and the counts, or null when the word index is missing or stale.
   */
  private async readIndex(ns: string, words: readonly string[]): Promise<PassageIndex | null> {
    const read = (): PassageIndex | null =>
      this.snapshot((settled) => {
        if (this.wordsWaiting(ns)) return null;
        const chunks = this.currentPassages(ns, settled);
        return [chunks, this.heldWords(ns, words, chunks)];
      });
    return (await this.retry(read)) ?? (await this.refreshWords(ns, read));
  }

  /**
   * Read where some word stems stand in the current chunks.
   *
   * @param ns (string): namespace.
   * @param words (readonly string[]): the word stems.
   * @param chunks (PassageRows): the current chunks; SQLite filters by them too when most indexed chunks are others.
   * @return (PassageStems): each stem's chunks, places, and counts.
   */
  private heldWords(ns: string, words: readonly string[], chunks: PassageRows): PassageStems {
    const own = chunks.others ? ` AND +chunk IN (SELECT no ${CURRENT})` : "";
    const held: PassageStems = new Map();
    for (const [word, number] of this.wordNumbers(words)) {
      const found = new Map<number, [number, number]>();
      const sql = `SELECT chunk, first, n FROM passage_words_v3 WHERE part ${PARTS} AND word = ?${own}`;
      for (const r of this.rows(sql, chunks.others ? [number, ns, ns] : [number])) {
        if (chunks.has(r.chunk as number)) found.set(r.chunk as number, [r.first as number, r.n as number]);
      }
      if (found.size) held.set(word, found);
    }
    return held;
  }

  /**
   * Find the current chunks of the word index that hold every word of a name, from its rarest word's rows.
   *
   * @param ns (string): namespace.
   * @param names (readonly string[][]): each name's word stems, at least one.
   * @param most (number): stop reading a name's chunks after one more than this.
   * @return (Promise<Set<number>[]>): the chunk numbers per name.
   */
  async passageHolders(ns: string, names: readonly string[][], most: number): Promise<Array<Set<number>>> {
    const counted = `SELECT count(*) AS n FROM (SELECT 1 FROM passage_words_v3 WHERE part ${PARTS} AND word = ? LIMIT 1000)`;
    const read = (): Array<Set<number>> => {
      const kept = this.passages?.state === this.state(ns) ? this.passages.rows : null;
      const numbers = this.wordNumbers(names.flat());
      const paired = new Set(names.filter((name) => name.length > 1).flat());
      const held = new Map(
        Array.from(paired, (word) => {
          const no = numbers.get(word);
          return [word, no === undefined ? 0 : (this.rows(counted, [no])[0]!.n as number)];
        }),
      );
      return names.map((name) => {
        if (!name.every((word) => numbers.has(word))) return new Set();
        const words = [...name].sort((a, b) => (held.get(a) ?? 0) - (held.get(b) ?? 0) || comparePy(a, b));
        const wanted = words.map((word) => numbers.get(word)!);
        return this.holding(ns, wanted, most, kept);
      });
    };
    return this.retry(() => this.snapshot(read));
  }

  /**
   * Read the current chunks that hold every one of some words.
   *
   * @param ns (string): namespace.
   * @param words (readonly number[]): the words' numbers, the rarest first.
   * @param most (number): stop after one more chunk than this.
   * @param kept (PassageRows | null): the namespace's current chunks, or null to look each one up.
   * @return (Set<number>): the chunk numbers.
   */
  private holding(ns: string, words: readonly number[], most: number, kept: PassageRows | null): Set<number> {
    const also =
      " AND EXISTS (SELECT 1 FROM passage_words_v3 o WHERE o.part = w.part AND o.word = ? AND o.chunk = w.chunk)";
    const current =
      " AND EXISTS (SELECT 1 FROM passage_chunks_v3 c JOIN nodes n INDEXED BY passage_versions_v3 " +
      `ON n.ns = c.ns AND n.id = c.version AND ${LIVE_VERSION} WHERE c.no = w.chunk AND c.ns = ?)`;
    const sql = `SELECT w.chunk AS chunk FROM passage_words_v3 w WHERE w.part ${PARTS} AND w.word = ?${also.repeat(words.length - 1)}`;
    const rows = kept ? this.db.prepare(sql).iterate(...words) : this.db.prepare(sql + current).iterate(...words, ns);
    const chunks = new Set<number>();
    for (const { chunk } of rows) {
      if (kept && !kept.has(chunk as number)) continue;
      chunks.add(chunk as number);
      if (chunks.size > most) break;
    }
    return chunks;
  }

  /**
   * List the sources of some facts and entities whose evidence is current or outlived its source version.
   *
   * @param ns (string): the namespace.
   * @param ids (readonly string[]): the entity, relation, preference, and decision ids.
   * @param unlisted (readonly string[]): the source versions that mark evidence without a source.
   * @return (Promise<Map<string, Set<string>>>): the source ids of each id that has such evidence.
   */
  async evidenceSources(
    ns: string,
    ids: readonly string[],
    unlisted: readonly string[],
  ): Promise<Map<string, Set<string>>> {
    const index = this.indexed.has("target_id") ? "INDEXED BY nodes_target_id " : "";
    const found = new Map<string, Set<string>>();
    for (let i = 0; i < ids.length; i += BATCH) {
      const batch = ids.slice(i, i + BATCH);
      const sql =
        "SELECT DISTINCT e.target AS target, e.source AS source FROM (SELECT DISTINCT " +
        "json_extract(doc, '$.target_id') AS target, json_extract(doc, '$.source_id') AS source, " +
        `json_extract(doc, '$.source_version') AS version FROM nodes ${index}` +
        `WHERE label = ? AND json_extract(doc, '$.target_id') IN (${marks(batch)}) AND ns = ?) e ` +
        `WHERE coalesce(e.version, '') NOT IN (${marks(unlisted)}) AND NOT EXISTS (SELECT 1 FROM nodes v ` +
        "WHERE v.ns = ? AND v.id = e.version AND v.label = ? " +
        "AND json_extract(v.doc, '$.replaced_at') IS NOT NULL)";
      for (const row of await this.read(sql, [L_EVIDENCE, ...batch, ns, ...unlisted, ns, L_SOURCE_VERSION])) {
        const target = row.target as string;
        found.set(target, (found.get(target) ?? new Set<string>()).add(row.source as string));
      }
    }
    return found;
  }

  /**
   * Count the current relations of some entities, one between an entity and itself once.
   *
   * @param ns (string): the namespace.
   * @param ids (readonly string[]): the entity ids.
   * @param most (number): stop counting an entity's outgoing or incoming relations here.
   * @return (Promise<Map<string, number>>): the count of each entity, exact when it is below most.
   */
  async relationCounts(ns: string, ids: readonly string[], most: number): Promise<Map<string, number>> {
    const side = (end: string, more: string) =>
      `(SELECT count(*) FROM (SELECT 1 FROM ${JOIN} WHERE r.ns = ? AND ${end} = wanted.id AND r.is_current = 1 ` +
      `AND a.label = '${L_ENTITY}' AND b.label = '${L_ENTITY}' ${more} LIMIT ?))`;
    const both = `${side("r.from_id", "")} + ${side("r.to_id", "AND r.from_id != r.to_id")}`;
    const counts = new Map<string, number>();
    for (let i = 0; i < ids.length; i += BATCH) {
      const batch = ids.slice(i, i + BATCH);
      const wanted = batch.map(() => "(?)").join(", ");
      const sql = `WITH wanted(id) AS (VALUES ${wanted}) SELECT id, ${both} AS n FROM wanted`;
      for (const row of await this.read(sql, [...batch, ns, most, ns, most]))
        counts.set(row.id as string, row.n as number);
    }
    return counts;
  }

  /**
   * Read the stem order of some chunks of the word index.
   *
   * @param chunks (readonly number[]): the chunk numbers, from passageIndex.
   * @return (Promise<Map<number, Uint32Array>>): each chunk's stem ids in text order, as passageWords gives them.
   */
  async passageOrders(chunks: readonly number[]): Promise<Map<number, Uint32Array>> {
    const found = new Map<number, Uint32Array>();
    for (let i = 0; i < chunks.length; i += BATCH) {
      const batch = chunks.slice(i, i + BATCH);
      const sql = `SELECT chunk, stems FROM passage_orders_v3 WHERE chunk IN (${marks(batch)})`;
      for (const r of await this.read(sql, batch)) {
        found.set(r.chunk as number, widen(r.stems as unknown as Uint8Array));
      }
    }
    return found;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  async getNode(ns: string, label: string, id: string): Promise<Props | null> {
    return firstDoc(await this.read(`${NODES} FROM nodes n WHERE ns = ? AND id = ? AND label = ?`, [ns, id, label]));
  }

  async nodeExists(ns: string, label: string, id: string): Promise<boolean> {
    return this.retry(() => this.has(ns, label, id));
  }

  async nodesExist(ns: string, label: string, ids: readonly string[]): Promise<Set<string>> {
    const unique = [...new Set(ids)];
    const found = new Set<string>();
    for (let i = 0; i < unique.length; i += BATCH) {
      const batch = unique.slice(i, i + BATCH);
      const sql = `SELECT id FROM nodes WHERE ns = ? AND label = ? AND id IN (${marks(batch)})`;
      for (const row of await this.read(sql, [ns, label, ...batch])) found.add(row.id as string);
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
   * Merge the nodes of several types in one call, since the node table has no second label to group them by.
   *
   * @param ns (string): namespace.
   * @param label (string): node label.
   * @param byType (ReadonlyMap<string, readonly NodeRow[]>): [node id, properties] pairs by type.
   */
  async upsertTypedNodes(ns: string, label: string, byType: ReadonlyMap<string, readonly NodeRow[]>): Promise<void> {
    for (const type of byType.keys()) quoteLabel(type);
    await this.upsertNodes(ns, label, [...byType.values()].flat());
  }

  override async upsertNodes(
    ns: string,
    label: string,
    rows: readonly NodeRow[],
    options: UpsertNodeOptions = {},
  ): Promise<void> {
    if (options.extra_label != null) quoteLabel(options.extra_label);
    for (const [, props] of rows) requireKeys(props);
    await this.atomic(() => {
      for (const batch of batches(rows, ROWS)) {
        this.insert(
          "nodes(ns, id, label, doc)",
          batch.map(([id, props]) => [ns, id, label, jv(props)]),
          " ON CONFLICT(ns, id) DO UPDATE SET label = excluded.label, doc = excluded.doc",
        );
        if (label === L_ENTITY) this.indexEntities(ns, new Map(batch));
      }
      if (label === L_CHUNK) this.chunked.set(ns, (this.chunked.get(ns) ?? 0) + rows.length);
    });
  }

  /**
   * Write edges between existing nodes; a row with an id and a revision replaces that version in place.
   *
   * @param ns (string): namespace.
   * @param fromLabel (string): source node label.
   * @param toLabel (string): destination node label.
   * @param rows (readonly EdgeWrite[]): (edge type, source id, destination id, properties) rows.
   */
  override async createEdges(
    ns: string,
    fromLabel: string,
    toLabel: string,
    rows: readonly EdgeWrite[],
  ): Promise<void> {
    for (const [, , , props] of rows) requireKeys(props);
    await this.atomic(() => {
      const existing = (label: string, ids: readonly string[]): Set<string> => {
        const found = new Set<string>();
        for (let i = 0; i < ids.length; i += BATCH) {
          const batch = [...new Set(ids.slice(i, i + BATCH))];
          for (const row of this.rows(`SELECT id FROM nodes WHERE ns = ? AND label = ? AND id IN (${marks(batch)})`, [
            ns,
            label,
            ...batch,
          ]))
            found.add(row.id as string);
        }
        return found;
      };
      const fromOk = existing(
        fromLabel,
        rows.map(([, fromId]) => fromId),
      );
      const toOk = existing(
        toLabel,
        rows.map(([, , toId]) => toId),
      );
      const versionKey = (sid: unknown, rev: unknown, fromId: string, toId: string): string =>
        JSON.stringify([sid, typeof rev === "string" && /^-?\d+$/.test(rev) ? Number(rev) : rev, fromId, toId]);
      const held = new Set<string>();
      const pairs = [
        ...new Map(
          rows
            .flatMap(([, fromId, toId, props]) =>
              props.id != null && props.revision != null && fromOk.has(fromId) && toOk.has(toId)
                ? [[props.id, props.revision, fromId, toId] as const]
                : [],
            )
            .map((pair) => [versionKey(pair[0], pair[1], pair[2], pair[3]), pair]),
        ).values(),
      ];
      for (let i = 0; i < pairs.length; i += 200) {
        const batch = pairs.slice(i, i + 200);
        const values = batch.map(() => "(?, ?, ?, ?)").join(", ");
        for (const row of this.rows(
          `SELECT sid, revision, from_id, to_id FROM edges WHERE ns = ? AND (sid, revision, from_id, to_id) IN (VALUES ${values})`,
          [ns, ...batch.flat()],
        ))
          held.add(versionKey(row.sid, row.revision, row.from_id as string, row.to_id as string));
      }
      const seen = new Set<string>();
      for (const [type, fromId, toId, props] of rows) {
        if (!fromOk.has(fromId) || !toOk.has(toId)) continue;
        const [sid, rev, isc, doc] = [props.id ?? null, props.revision ?? null, flag(props.is_current), jv(props)];
        const key = versionKey(sid, rev, fromId, toId);
        if (sid !== null && rev !== null && (held.has(key) || seen.has(key))) {
          this.write(
            "UPDATE edges SET etype = ?, is_current = ?, doc = ? " +
              "WHERE ns = ? AND sid = ? AND revision = ? AND from_id = ? AND to_id = ?",
            [type, isc, doc, ns, sid, rev, fromId, toId],
          );
          continue;
        }
        if (sid !== null && rev !== null) seen.add(key);
        this.write(
          "INSERT INTO edges(ns, sid, etype, from_id, to_id, is_current, revision, doc) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          [ns, sid, type, fromId, toId, isc, rev, doc],
        );
      }
    });
  }

  async removeNodeLabel(): Promise<void> {}

  async matchNodes(ns: string, label: string, options: MatchNodesOptions = {}): Promise<Props[]> {
    const where = ["n.ns = ?", "n.label = ?"];
    const params: unknown[] = [ns, label];
    whereEquals("n", options.equals, where, params);
    for (const [key, values] of sortedEntries(options.any_of) as Array<[string, unknown[]]>) {
      if (!values.length) {
        where.push("0");
      } else if (requireIdentifier(key) === "id") {
        where.push(`n.id IN (${marks(values)})`);
        params.push(...values);
      } else {
        where.push(`${prop("n", key)} IN (${marks(values)})`);
        params.push(...values);
      }
    }
    if (options.id_gt != null) {
      where.push("n.id > ?");
      params.push(options.id_gt);
    }
    const from = nodesFrom(this.indexed, options.equals, options.any_of);
    const sql = `${NODES} FROM ${from} WHERE ${where.join(" AND ")} ORDER BY n.id LIMIT ? OFFSET ?`;
    return docs(await this.read(sql, [...params, options.limit ?? DEFAULT_MATCH_LIMIT, options.skip ?? 0]));
  }

  /**
   * Read the entities sharing a lookup key with some keys, through the key table instead of a scan.
   *
   * @param ns (string): namespace.
   * @param keys (Iterable<string>): the keys, as lookupKeys derives them.
   * @return (Promise<Props[]>): the matching entities' properties, or every entity when the key table is missing or stale.
   */
  async entitiesMatching(ns: string, keys: Iterable<string>): Promise<Props[]> {
    if (!this.keyed || (this.termed && !(await this.refreshTerms(ns))))
      return docs(await this.read(`${NODES} FROM nodes n WHERE n.ns = ? AND n.label = ?`, [ns, L_ENTITY]));
    const unique = [...new Set(keys)].sort();
    const found = new Map<string, Props>();
    for (let i = 0; i < unique.length; i += BATCH) {
      const batch = unique.slice(i, i + BATCH);
      const sql =
        `${NODES} FROM nodes n WHERE n.ns = ? AND n.label = ? AND n.id IN ` +
        `(SELECT k.id FROM entity_keys k WHERE k.ns = ? AND k.key IN (${marks(batch)}))`;
      for (const props of docs(await this.read(sql, [ns, L_ENTITY, ns, ...batch])))
        found.set(props.id as string, props);
    }
    return [...found.values()];
  }

  /**
   * Read the entities holding any, or every, of some answerKeys keys, through the answer-key table.
   *
   * @param ns (string): namespace.
   * @param keys (string[]): the keys.
   * @param every (boolean): keep only the entities holding every key, which then fit in one batch.
   * @return (Promise<Props[]>): the entities' properties, every entity when the answer-key table is missing or stale.
   */
  async answerCandidates(ns: string, keys: string[], every: boolean): Promise<Props[]> {
    if (!this.termed || !(await this.refreshTerms(ns))) return this.matchNodes(ns, L_ENTITY, { limit: -1 });
    const found: Props[] = [];
    for (let i = 0; i < keys.length; i += BATCH) {
      const batch = keys.slice(i, i + BATCH);
      const held = every ? ` GROUP BY t.id HAVING count(DISTINCT t.key) = ${new Set(batch).size}` : "";
      const sql =
        `${NODES} FROM nodes n WHERE n.ns = ? AND n.label = ? AND n.id IN ` +
        `(SELECT t.id FROM entity_terms_v5 t WHERE t.ns = ? AND t.key IN (${marks(batch)})${held})`;
      found.push(...docs(await this.read(sql, [ns, L_ENTITY, ns, ...batch])));
    }
    return found;
  }

  /**
   * Read the entities whose properties hold every spelling of some list, folding each row's text inside SQLite.
   *
   * @param ns (string): namespace.
   * @param spellings (string[][]): lists of folded word starts.
   * @return (Promise<Props[]>): the entities' properties.
   */
  async valueCandidates(ns: string, spellings: string[][]): Promise<Props[]> {
    const held = "json_extract(n.doc, '$.properties_json')";
    const sql = `${NODES} FROM nodes n WHERE n.ns = ? AND n.label = ? AND ${held} <> '{}' AND holds_spelling(${held})`;
    const found = await this.retry(() => {
      this.db.function("holds_spelling", (text) => Number(holdsSpelling(spellings, String(text))));
      return this.rows(sql, [ns, L_ENTITY]);
    });
    return docs(found);
  }

  /**
   * Read the distinct entity types, current relation types, and property keys of a namespace in SQL.
   *
   * @param ns (string): namespace.
   * @return (Promise<AnswerVocabulary>): types as [type, placeholder] pairs, relation_types between entities, and the property keys of every entity and current relation between entities.
   */
  async answerVocabulary(ns: string): Promise<AnswerVocabulary> {
    const [nodes, edges] = await this.retry(() => this.vocabularyRows(ns));
    return {
      types: nodes.map((r) => [r.type as string, r.placeholder]),
      relation_types: [...new Set(edges.map((r) => r.type as string))],
      keys: [...new Set([...nodes, ...edges].flatMap((r) => (r.key == null ? [] : [r.key as string])))],
    };
  }

  /**
   * Reuse the last namespace's vocabulary until this or another connection writes.
   *
   * @param ns (string): namespace.
   * @return ([CypherRow[], CypherRow[]]): the entity and relation vocabulary rows.
   */
  private vocabularyRows(ns: string): [CypherRow[], CypherRow[]] {
    const state = this.inTransaction ? null : this.state(ns);
    if (state !== null && this.vocabulary?.state === state) return this.vocabulary.rows;
    const nodes = this.rows(
      keysOf(
        "s.type AS type, s.placeholder AS placeholder,",
        "SELECT json_extract(doc, '$.type') AS type, json_extract(doc, '$.placeholder') AS placeholder, " +
          "json_extract(doc, '$.properties_json') AS p FROM nodes WHERE ns = ? AND label = ?",
      ),
      [ns, L_ENTITY],
    );
    const edges = this.rows(
      keysOf(
        "s.type AS type,",
        `SELECT r.etype AS type, json_extract(r.doc, '$.properties_json') AS p FROM ${JOIN} ` +
          "WHERE r.ns = ? AND a.label = ? AND b.label = ? AND r.is_current = 1",
      ),
      [ns, L_ENTITY, L_ENTITY],
    );
    const rows: [CypherRow[], CypherRow[]] = [nodes, edges];
    if (state !== null) this.vocabulary = { state, rows };
    return rows;
  }

  async countNodesInNs(ns: string, label: string): Promise<number> {
    const rows = await this.read("SELECT count(*) AS n FROM nodes WHERE ns = ? AND label = ?", [ns, label]);
    return Number(rows[0]?.n ?? 0);
  }

  async countEdgeVersionsInNs(ns: string): Promise<[string, string, boolean, number][]> {
    const rows = await this.read(
      `SELECT a.label AS fl, b.label AS tl, r.is_current IS 1 AS active, count(*) AS n FROM ${JOIN} ` +
        "WHERE r.ns = ? GROUP BY a.label, b.label, active",
      [ns],
    );
    return rows.map((row) => [String(row.fl), String(row.tl), Number(row.active) === 1, Number(row.n)]);
  }

  /**
   * Count a namespace's entities by stored type and its current relations between entities by type, in the database.
   *
   * @param ns (string): namespace.
   * @return ([Map<string, number>, Map<string, number>]): the count of each entity type, and of each relation type.
   */
  async catalog(ns: string): Promise<[Map<string, number>, Map<string, number>]> {
    const entities = await this.read(
      "SELECT CASE WHEN json_valid(doc) THEN json_extract(doc, '$.type') END AS t, count(*) AS n FROM nodes WHERE ns = ? AND label = ? GROUP BY t",
      [ns, L_ENTITY],
    );
    const relations = await this.read(
      `SELECT r.etype AS t, count(*) AS n FROM ${JOIN} WHERE r.ns = ? AND a.label = ? AND b.label = ? AND r.is_current = 1 GROUP BY r.etype`,
      [ns, L_ENTITY, L_ENTITY],
    );
    return [typeCounts(entities), typeCounts(relations)];
  }

  async countNodesByNs(label: string): Promise<Map<string, number>> {
    const rows = await this.read("SELECT ns, count(*) AS n FROM nodes WHERE label = ? GROUP BY ns", [label]);
    return new Map(rows.map((r) => [r.ns as string, Number(r.n)]));
  }

  async countEdgesByNs(
    fromLabel: string,
    toLabel: string,
    options: CountEdgesOptions = {},
  ): Promise<Map<string, number>> {
    const current = options.current_only ? " AND r.is_current = 1" : "";
    const rows = await this.read(
      `SELECT r.ns AS ns, count(*) AS n FROM ${JOIN} WHERE a.label = ? AND b.label = ?${current} GROUP BY r.ns`,
      [fromLabel, toLabel],
    );
    return new Map(rows.map((r) => [r.ns as string, Number(r.n)]));
  }

  async deleteNode(ns: string, label: string, id: string): Promise<void> {
    await this.deleteNodes(ns, label, [id]);
  }

  async deleteNodes(ns: string, _label: string, ids: readonly string[]): Promise<void> {
    await this.atomic(() => {
      for (let i = 0; i < ids.length; i += BATCH) {
        const batch = ids.slice(i, i + BATCH);
        const m = marks(batch);
        for (const end of ["from_id", "to_id"])
          this.write(`DELETE FROM edges WHERE ns = ? AND ${end} IN (${m})`, [ns, ...batch]);
        this.write(`DELETE FROM nodes WHERE ns = ? AND id IN (${m})`, [ns, ...batch]);
        if (this.termed) this.dropTerms(ns, batch);
      }
    });
  }

  async deleteNodesBy(ns: string, label: string, equals: Props): Promise<number> {
    const where = ["n.ns = ?", "n.label = ?"];
    const params: unknown[] = [ns, label];
    whereEquals("n", equals, where, params);
    const ids = (
      await this.read(`SELECT n.id AS id FROM ${nodesFrom(this.indexed, equals)} WHERE ${where.join(" AND ")}`, params)
    ).map((r) => r.id as string);
    await this.deleteNodes(ns, label, ids);
    return ids.length;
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
    if (!(await this.retry(() => this.has(ns, fromLabel, fromId) && this.has(ns, toLabel, toId)))) return false;
    await this.createEdges(ns, fromLabel, toLabel, [[type, fromId, toId, props]]);
    return true;
  }

  async getCurrentEdge(ns: string, id: string): Promise<EdgeRow | null> {
    const sql = `${EDGES} FROM edges r WHERE r.ns = ? AND r.sid = ? AND r.is_current = 1 LIMIT 1`;
    const row = (await this.read(sql, [ns, id]))[0];
    return row ? edgeRow(row) : null;
  }

  async listEdgeVersions(ns: string, id: string): Promise<EdgeRow[]> {
    const sql = `${EDGES} FROM edges r WHERE r.ns = ? AND r.sid = ? ORDER BY r.revision, r.seq`;
    return (await this.read(sql, [ns, id])).map(edgeRow);
  }

  /**
   * Read edge versions for a bounded list of ids in one query.
   *
   * @param ns (string): namespace.
   * @param fromLabel (string | null): source label, or null for any.
   * @param toLabel (string | null): target label, or null for any.
   * @param ids (readonly string[]): edge ids.
   * @return (Promise<EdgeRow[] | null>): rows grouped by requested id in revision order, or null for more than 256 ids.
   */
  async edgeVersions(
    ns: string,
    fromLabel: string | null,
    toLabel: string | null,
    ids: readonly string[],
  ): Promise<EdgeRow[] | null> {
    if (ids.length > 256) return null;
    if (!ids.length) return [];
    const where = [`r.ns = ? AND r.sid IN (${marks(ids)})`];
    const params: unknown[] = [ns, ...ids];
    for (const [clause, label] of [
      ["a.label = ?", fromLabel],
      ["b.label = ?", toLabel],
    ] as const) {
      if (label !== null) {
        where.push(clause);
        params.push(label);
      }
    }
    const sql = `${EDGES} FROM ${JOIN} WHERE ${where.join(" AND ")} ORDER BY r.revision, r.seq`;
    const order = new Map(ids.map((id, i) => [id, i]));
    const rows = (await this.read(sql, params)).map(edgeRow);
    return rows.sort((a, b) => order.get(a.props.id as string)! - order.get(b.props.id as string)!);
  }

  async updateCurrentEdge(ns: string, id: string, props: Props): Promise<void> {
    requireKeys(props);
    const merged = await mergedCurrentEdge(this, ns, id, props);
    if (merged === null) return;
    const sets = ["doc = ?"];
    const params: unknown[] = [jv(merged)];
    for (const [field, value] of [
      ["is_current", flag(merged.is_current)],
      ["revision", merged.revision],
    ] as const) {
      if (field in props) {
        sets.push(`${field} = ?`);
        params.push(value);
      }
    }
    await this.atomic(() =>
      this.write(`UPDATE edges SET ${sets.join(", ")} WHERE ns = ? AND sid = ? AND is_current = 1`, [
        ...params,
        ns,
        id,
      ]),
    );
  }

  async deleteEdges(ns: string, id: string, revisions?: readonly number[]): Promise<number> {
    if (revisions === undefined)
      return this.atomic(() => this.write("DELETE FROM edges WHERE ns = ? AND sid = ?", [ns, id]));
    const marks = revisions.map(() => "?").join(", ");
    return this.atomic(() =>
      this.write(`DELETE FROM edges WHERE ns = ? AND sid = ? AND revision IN (${marks})`, [
        ns,
        id,
        ...revisions.map(Number),
      ]),
    );
  }

  async matchEdges(ns: string, options: MatchEdgesOptions): Promise<EdgeRow[]> {
    const where = ["r.ns = ?", "a.label = ?"];
    const params: unknown[] = [ns, options.from_label];
    for (const [clause, value] of [
      ["b.label = ?", options.to_label],
      ["r.etype = ?", options.type],
      ["r.from_id = ?", options.from_id],
      ["r.to_id = ?", options.to_id],
      ["r.sid > ?", options.id_gt],
    ] as const) {
      if (value != null) {
        where.push(clause);
        params.push(value);
      }
    }
    for (const [column, values] of [
      ["r.from_id", options.from_in],
      ["r.to_id", options.to_in],
    ] as const) {
      if (values != null) {
        where.push(values.length ? `${column} IN (${marks(values)})` : "0");
        params.push(...values);
      }
    }
    if (options.current_only) where.push("r.is_current = 1");
    whereEquals("r", options.equals, where, params);
    const anchored = [options.from_id, options.to_id, options.from_in, options.to_in].some((v) => v != null);
    const sql =
      `${EDGES} FROM ${JOIN} WHERE ${where.join(" AND ")} ` +
      `ORDER BY ${anchored ? "+r.sid" : "r.sid"}, r.revision, r.from_id, r.to_id, r.etype, r.seq LIMIT ? OFFSET ?`;
    return (await this.read(sql, [...params, options.limit ?? DEFAULT_MATCH_LIMIT, options.skip ?? 0])).map(edgeRow);
  }

  async readPlan(ns: string, plan: StorePlan): Promise<[string, Props, CypherRow[]]> {
    const scope = plan.relation
      ? `r.ns = $ns AND r.is_current = 1 AND a.label = '${L_ENTITY}' AND b.label = '${L_ENTITY}'`
      : `a.ns = $ns AND a.label = '${L_ENTITY}'`;
    const [where, items, tail, found] = renderPlan(plan, scope, planColumn, PLAN_OPS);
    const query = `SELECT ${items} FROM ${plan.relation ? JOIN : "nodes a"} WHERE ${where} ${tail}`;
    const params = {
      ns,
      ...Object.fromEntries(Object.entries(found).map(([k, v]) => [k, Array.isArray(v) ? jv(v) : v])),
    };
    return [query, params, await this.read(query, params)];
  }

  async childNodes(
    ns: string,
    _parentLabel: string,
    parentId: string,
    edgeType: string,
    childLabel: string,
  ): Promise<Props[]> {
    const sql =
      `${NODES} FROM edges r JOIN nodes n ON n.ns = r.ns AND n.id = r.to_id ` +
      "WHERE r.ns = ? AND r.from_id = ? AND r.etype = ? AND n.label = ?";
    return docs(await this.read(sql, [ns, parentId, edgeType, childLabel]));
  }

  async deleteEdgesTouchingByType(ns: string, _label: string, id: string, type: string): Promise<void> {
    await this.atomic(() => {
      for (const end of ["from_id", "to_id"])
        this.write(`DELETE FROM edges WHERE ns = ? AND etype = ? AND ${end} = ?`, [ns, type, id]);
    });
  }
}
