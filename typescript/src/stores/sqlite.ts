import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  errorMessage,
  maskUri,
  STORE_KUZU_HINT,
  StoreError,
  splitScheme,
  storedDataError,
  TransientError,
} from "../errors.js";
import { comparePy, pyFloatRepr, pyJsonDumps, pyRepr, pyStr } from "../internal/py.js";
import { sleep } from "../internal/time.js";
import { L_ENTITY } from "../labels.js";
import type { CypherResult, CypherRow } from "../models.js";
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
  type Props,
  type StorePlan,
  type UpsertNodeOptions,
} from "../protocols.js";
import { answerKeys, holdsSpelling } from "../retrieval.js";
import { checkOptions } from "../validate.js";
import {
  AutoCommitStore,
  entityKeys,
  quoteLabel,
  requireIdentifier,
  requireKeys,
  sortedEntries,
  typeCounts,
} from "./cypherPrimitives.js";
import { docs, edgeRow, firstDoc, mergedCurrentEdge } from "./docRows.js";
import { databasePath } from "./kuzu.js";
import { type PlanOps, renderPlan } from "./plans.js";

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS nodes(ns TEXT NOT NULL, id TEXT NOT NULL, label TEXT NOT NULL, doc TEXT NOT NULL, " +
    "PRIMARY KEY(ns, id)) WITHOUT ROWID",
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
const BUSY_MS = 5000;
const MAX_BACKOFF_MS = 100;
const NO_CYPHER = "the sqlite store cannot run Cypher; it has no Cypher engine, so read through the typed calls";
const NO_SQLITE = `SQLiteStore needs node:sqlite, built into Node 22.13 and later; upgrade Node to use it, or ${STORE_KUZU_HINT}`;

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
const marks = (values: readonly unknown[]): string => values.map(() => "?").join(", ");
const flag = (value: unknown): number | null => (value == null ? null : value ? 1 : 0);
const bind = (value: unknown): SQLInputValue =>
  (typeof value === "boolean" ? flag(value) : (value ?? null)) as SQLInputValue;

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
  if (sqlite === undefined) throw new StoreError(NO_SQLITE, { code: "missing_package" });
  return sqlite;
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
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1 + Math.random() * 19);
  }
}

const WRITE_QUEUES = new Map<string, object>();

export interface SQLiteStoreOptions {
  /** Open an existing file read-only, so every write raises read_only_store. */
  read_only?: boolean;
  /** Seconds a statement waits for another writer's lock before write_conflict; 0 waits not at all. Default 5. */
  busyTimeout?: number;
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
  private vocabulary?: { namespace: string; revision: CypherRow; rows: [CypherRow[], CypherRow[]] };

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
    const busyGiven = options.busyTimeout === undefined ? 5 : options.busyTimeout;
    if (typeof busyGiven !== "number" || !Number.isFinite(busyGiven) || busyGiven < 0) {
      throw new StoreError(`busy_timeout must be a non-negative number of seconds, got ${pyRepr(busyGiven)}`, {
        code: "invalid_setting",
        field: "busy_timeout",
      });
    }
    this.busyTimeout = busyGiven;
    this.busyMs = busyGiven > 2_147_483.647 ? 2_147_483_647 : Math.round(busyGiven * 1000);
    if (splitScheme(file)[0]) {
      throw new StoreError(
        `SQLiteStore takes a local path, not the server URI ${pyRepr(maskUri(file))}; pass a file path for SQLite`,
        { code: "invalid_setting", field: "uri" },
      );
    }
    const sqlite = loadSqlite();
    this.path = databasePath(file) || ":memory:";
    const readOnly = options.read_only === true && this.path !== ":memory:";
    try {
      if (this.path !== ":memory:" && !readOnly) mkdirSync(dirname(this.path), { recursive: true });
      this.db = new sqlite.DatabaseSync(this.path, { readOnly });
      this.db.exec(`PRAGMA busy_timeout = ${this.busyMs}`);
      if (this.path !== ":memory:" && !readOnly) {
        whileLocked(() => this.db.exec("PRAGMA journal_mode = WAL"), this.busyMs);
        this.db.exec("PRAGMA synchronous = NORMAL");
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
   * Run one SQLite call, retrying a locked database with backoff off the event loop until the busy timeout runs out.
   *
   * @param call (() => T): the call.
   * @return (Promise<T>): its result, or a write_conflict TransientError once the wait runs out.
   */
  private async retry<T>(call: () => T): Promise<T> {
    const deadline = Date.now() + this.busyMs;
    for (let wait = 1; ; wait = Math.min(wait * 2, MAX_BACKOFF_MS)) {
      try {
        return this.sqlite(call);
      } catch (exc) {
        const left = deadline - Date.now();
        if (!(exc instanceof TransientError) || left <= 0) throw exc;
        await sleep(Math.min(wait, left));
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
   * Run the statements inside as one SQLite transaction, joining one that is already open.
   *
   * @param fn (() => Promise<T> | T): the statements.
   * @return (Promise<T>): their result, committed on success and rolled back on error.
   */
  private async atomic<T>(fn: () => Promise<T> | T): Promise<T> {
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
  }

  /**
   * Run one write group at a time as a SQLite transaction, so an insert is all-or-nothing.
   *
   * @param fn ((tx: GraphPrimitives) => Promise<T>): the writes.
   * @return (Promise<T>): their result, committed on success and rolled back on error.
   */
  override async transaction<T>(fn: (tx: GraphPrimitives) => Promise<T>): Promise<T> {
    return super.transaction(() => this.atomic(() => fn(this)));
  }

  private schemaNames(): Set<unknown> {
    return new Set(this.rows("SELECT name FROM sqlite_master").map((r) => r.name));
  }

  /**
   * Create any missing tables and indexes, skipping optional ones on a read-only file, and key earlier entities.
   *
   * @return (Set<unknown>): the table and index names, read without the write lock when none is missing.
   */
  private ensureSchema(): Set<unknown> {
    const names = this.schemaNames();
    if ([...SCHEMA_NAMES, ...TERM_NAMES].every((name) => names.has(name))) return names;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const stmt of SCHEMA) this.write(stmt);
      for (const stmt of [...PROPERTY_INDEXES, ...KEY_SCHEMA]) {
        try {
          this.write(stmt);
        } catch (exc) {
          if (!(exc instanceof StoreError && exc.code === "read_only_store")) throw exc;
        }
      }
      if (!names.has("entity_keys") && this.schemaNames().has("nodes_drop_keys")) {
        for (const row of this.rows("SELECT ns, id, doc FROM nodes WHERE label = ?", [L_ENTITY])) {
          let props: Props;
          try {
            props = JSON.parse(row.doc as string) as Props;
          } catch {
            continue;
          }
          this.writeKeys(row.ns as string, row.id as string, props);
        }
      }
      if (!TERM_NAMES.every((name) => this.schemaNames().has(name))) {
        try {
          this.createTerms();
        } catch (exc) {
          if (!(exc instanceof StoreError && exc.code === "read_only_store")) throw exc;
        }
      }
      this.db.exec("COMMIT");
    } catch (exc) {
      this.db.exec("ROLLBACK");
      throw exc;
    }
    return this.schemaNames();
  }

  /**
   * Replace the key rows of one entity, one per lookup key, so entitiesMatching reads it without a scan.
   *
   * @param ns (string): namespace.
   * @param id (string): the entity id.
   * @param props (Props): the encoded entity properties.
   */
  private writeKeys(ns: string, id: string, props: Props): void {
    this.write("DELETE FROM entity_keys WHERE ns = ? AND id = ?", [ns, id]);
    for (const key of [...entityKeys(props)].sort()) {
      this.write("INSERT INTO entity_keys(ns, key, id) VALUES (?, ?, ?)", [ns, key, id]);
    }
  }

  /**
   * Set up the schema, rechecking it between lock attempts so processes opening a new file at once pass.
   */
  async initialize(): Promise<void> {
    const names = await this.retry(() => this.ensureSchema());
    this.indexed = new Set(INDEXED.filter((key) => names.has(`nodes_${key}`)));
    this.keyed = names.has("nodes_drop_keys");
    this.termed = TERM_NAMES.every((name) => names.has(name));
  }

  /**
   * Create the answer-key table, filled from the stored entities, and the triggers that mark changed entities.
   */
  private createTerms(): void {
    for (const stmt of TERMS) this.write(stmt);
    for (const row of this.rows("SELECT ns, id, doc FROM nodes WHERE label = ?", [L_ENTITY])) {
      this.writeTerms(row.ns as string, row.id as string, JSON.parse(row.doc as string) as Props);
    }
  }

  /**
   * Replace an entity's rows in the answer-key table with the keys of its names.
   *
   * @param ns (string): namespace.
   * @param id (string): entity id.
   * @param props (Props): the entity's encoded properties.
   */
  private writeTerms(ns: string, id: string, props: Props): void {
    this.dropTerms(ns, [id]);
    const names = [props.name, ...((props.aliases as unknown[] | undefined) ?? [])];
    for (const key of [...answerKeys(names.filter((n) => typeof n === "string"))].sort(comparePy)) {
      this.write("INSERT INTO entity_terms_v5(ns, key, id) VALUES (?, ?, ?)", [ns, key, id]);
    }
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
          if (this.keyed) this.writeKeys(ns, id, props);
          if (row.doc == null) this.dropTerms(ns, [id]);
          else this.writeTerms(ns, id, props);
        }
      });
    } catch (exc) {
      if (exc instanceof TransientError || (exc instanceof StoreError && exc.code === "read_only_store")) return false;
      throw exc;
    }
    return true;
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

  override async upsertNodes(
    ns: string,
    label: string,
    rows: readonly NodeRow[],
    options: UpsertNodeOptions = {},
  ): Promise<void> {
    if (options.extra_label != null) quoteLabel(options.extra_label);
    for (const [, props] of rows) requireKeys(props);
    await this.atomic(() => {
      for (const [id, props] of rows) {
        this.write(
          "INSERT INTO nodes(ns, id, label, doc) VALUES (?, ?, ?, ?) " +
            "ON CONFLICT(ns, id) DO UPDATE SET label = excluded.label, doc = excluded.doc",
          [ns, id, label, jv(props)],
        );
        if (this.keyed && label === L_ENTITY) this.writeKeys(ns, id, props);
        if (label === L_ENTITY && this.termed) this.writeTerms(ns, id, props);
      }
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
    const revision = this.inTransaction
      ? undefined
      : this.rows("SELECT data_version, total_changes() AS changes FROM pragma_data_version")[0];
    const cached = this.vocabulary;
    if (
      revision &&
      cached?.namespace === ns &&
      cached.revision.data_version === revision.data_version &&
      cached.revision.changes === revision.changes
    ) {
      return cached.rows;
    }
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
    if (revision) this.vocabulary = { namespace: ns, revision, rows };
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
        this.write(`DELETE FROM edges WHERE ns = ? AND (from_id IN (${m}) OR to_id IN (${m}))`, [
          ns,
          ...batch,
          ...batch,
        ]);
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
    await this.atomic(() =>
      this.write("DELETE FROM edges WHERE ns = ? AND etype = ? AND (from_id = ? OR to_id = ?)", [ns, type, id, id]),
    );
  }
}
