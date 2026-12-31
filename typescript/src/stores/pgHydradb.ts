import type { Client, ClientConfig, Pool, PoolConfig } from "pg";

import {
  connectionReason,
  errorMessage,
  errorReason,
  escapeControls,
  graphUnavailable,
  maskUri,
  readOnlyStore,
  redactUri,
  requireEncodedUserinfo,
  SetupError,
  STORE_CLOSED_MESSAGE,
  StoreError,
  selfgraphCommand,
  splitScheme,
  TransientError,
  unsupportedRead,
  ValidationError,
} from "../errors.js";
import { normalizeRelType, slug } from "../ids.js";
import { casefold } from "../internal/casefold.js";
import { loadOptional } from "../internal/optional.js";
import { comparePy, pyRepr } from "../internal/py.js";
import { EDGE_TYPES, L_ENTITY } from "../labels.js";
import { type CypherResult, SecretStr } from "../models.js";
import type {
  EdgeRow,
  GraphPrimitives,
  GraphStore,
  MatchEdgesOptions,
  MatchNodesOptions,
  Props,
} from "../protocols.js";
import { bareArabic, markPartial } from "../retrieval.js";
import { asSchema, type ParsedSchema } from "../schema.js";
import { encodeEntityProps, encodeRelationProps } from "../serde.js";
import { draftTables, words } from "../tables.js";
import { checkOptions, keysOf, requireArgStr } from "../validate.js";

const EPOCH = new Date(Date.UTC(1970, 0, 1));
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const NAME_COLUMNS = ["name", "full_name", "display_name", "title", "label", "login", "username"];
const CASTS: Record<string, string> = { smallint: "bigint", integer: "bigint", bigint: "bigint", uuid: "uuid" };
const SEEDS_PER_WALK = 128;
const MAX_EDGES = 5000;
const SEED_TERMS = 16;
const CACHED_PAGES = 8;
const CACHED_HUBS = 4096;
const ID_SAFE = /^[a-z0-9._~-]$/;
const CHANGED = ["3F000", "42P01", "42703", "42883"];
const UTF8 = new TextEncoder();
const READS = "getNode matchNodes seedCandidates entitiesMatching matchEdges getCurrentEdge listEdgeVersions";
const WRITES =
  "lockNode upsertNode upsertNodes createEdge createEdges updateCurrentEdge removeNodeLabel deleteNode deleteNodes deleteNodesBy deleteEdges deleteEdgesTouchingByType";
const GRAPH = "SELECT needs_refresh FROM hydradb.graphs WHERE name = $1";
const tables = (registry: string, extra: string): string =>
  `SELECT t.label, n.nspname, c.relname, t.key_column::text AS key, format_type(k.atttypid, NULL) AS key_type,
has_table_privilege(c.oid, 'SELECT') AS readable, ${extra}
FROM hydradb.${registry} t JOIN pg_class c ON c.oid = t.relation JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_attribute k ON k.attrelid = c.oid AND k.attname = t.key_column WHERE t.graph = $1 ORDER BY t.label`;
const VERTEX_TABLES = tables(
  "graph_vertex_tables",
  "ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 " +
    "AND NOT a.attisdropped AND a.atttypid IN ('text'::regtype, 'varchar'::regtype, 'bpchar'::regtype) " +
    "ORDER BY a.attnum) AS text_columns",
);
const EDGE_TABLES = tables(
  "graph_edge_tables",
  "t.source_column::text AS source, t.source_label, t.target_column::text AS target, t.target_label, " +
    "t.kind_column::text AS kind",
);
const TRIGRAM_TABLES = tables(
  "graph_vertex_tables",
  "ARRAY(SELECT a.attname::text FROM pg_index i " +
    "CROSS JOIN LATERAL unnest(i.indkey::int2[], i.indclass::oid[]) AS x(attnum, opclass) " +
    "JOIN pg_opclass o ON o.oid = x.opclass JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = x.attnum " +
    "WHERE i.indrelid = c.oid AND i.indisvalid AND i.indpred IS NULL " +
    "AND o.opcname IN ('gin_trgm_ops', 'gist_trgm_ops')) AS trigram_columns",
);
const WALK =
  "SELECT w->'truncated' AS truncated, (SELECT coalesce(jsonb_agg(jsonb_build_array(i->>'label', i->>'key')), " +
  "'[]') FROM jsonb_array_elements(w->'items') i) AS items FROM hydradb.reachable_edges($1, $2::jsonb, $3::jsonb) w";

export interface PgHydraDBStoreOptions {
  graph: string;
  names?: Record<string, string> | undefined;
  statementTimeout?: number | undefined;
  seedLimit?: number | undefined;
  poolSize?: number | undefined;
  namespace?: string | undefined;
  connectTimeout?: number | undefined;
}

const POOL_WAIT_MS = 60_000;
const CONNECT_TIMEOUT = /^timeout expired$|due to connection timeout/;

const OPTION_KEYS = keysOf<PgHydraDBStoreOptions>({
  graph: true,
  names: true,
  statementTimeout: true,
  seedLimit: true,
  poolSize: true,
  namespace: true,
  connectTimeout: true,
});

type Row = Record<string, unknown>;

interface Table {
  label: string;
  prefix: string;
  ref: string;
  type: string;
  key: string;
  cast: string;
  name?: string | null;
  source?: string;
  sourceLabel?: string;
  target?: string;
  targetLabel?: string;
  kind?: string | null;
}

/**
 * Quote a Postgres identifier read from the pg_hydradb registry.
 * @param name (string): the raw identifier.
 * @return (string): the identifier in double quotes, inner quotes doubled.
 */
function ident(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * Write a row key as the part of an id after the colon, percent-escaped when the SDK would change it.
 * @param key (string): the row key as text.
 * @return (string): the key itself when it is already in id form and holds no %, else every byte outside a-z, 0-9, and -._~ as %xx.
 */
function idKey(key: string): string {
  if (!key.includes("%") && slug(key) === key) return key;
  let out = "";
  for (const c of key) {
    out += ID_SAFE.test(c) ? c : [...UTF8.encode(c)].map((b) => `%${b.toString(16).padStart(2, "0")}`).join("");
  }
  return out;
}

/**
 * Read a row key back from the part of an id after the colon, as idKey wrote it.
 * @param text (string): the text after the colon.
 * @return (string | null): the row key, or null when the text is not a key that idKey writes.
 */
function rowKey(text: string): string | null {
  if (!text.includes("%")) return text;
  if (!/^(?:[^%]|%[0-9a-f]{2})*$/.test(text)) return null;
  const bytes: number[] = [];
  for (const part of text.match(/%[0-9a-f]{2}|[^%]+/g) ?? []) {
    if (part.startsWith("%")) bytes.push(Number.parseInt(part.slice(1), 16));
    else bytes.push(...UTF8.encode(part));
  }
  let key: string;
  try {
    key = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(bytes));
  } catch {
    return null;
  }
  return idKey(key) === text ? key : null;
}

/**
 * Read the relation type an edge row's kind gives it.
 * @param kind (string): the kind column's value.
 * @return (string | null): the type, or null when the kind gives no valid type or a type Self Graph reserves.
 */
function kindType(kind: string): string | null {
  let type: string;
  try {
    type = normalizeRelType(kind);
  } catch (exc) {
    if (exc instanceof ValidationError) return null;
    throw exc;
  }
  return EDGE_TYPES.has(type) ? null : type;
}

/**
 * Take the URI's own session options out of it, so the store's settings come last and win.
 * @param uri (string): the postgresql URI.
 * @param settings (string): the store's -c settings.
 * @return ({ connectionString: string; options: string }): the URI without options and statement_timeout, and the URI's options followed by the settings.
 */
function sessionConfig(uri: string, settings: string): { connectionString: string; options: string } {
  const at = uri.indexOf("?");
  if (at < 0) return { connectionString: uri, options: settings };
  const params = new URLSearchParams(uri.slice(at + 1));
  const own = params.getAll("options").filter(Boolean);
  params.delete("options");
  params.delete("statement_timeout");
  const rest = params.toString();
  return {
    connectionString: rest ? `${uri.slice(0, at)}?${rest}` : uri.slice(0, at),
    options: [...own, settings].join(" "),
  };
}

/**
 * Decode the %xx escapes of a URI part as Python's unquote does, keeping a malformed escape as it is.
 * @param text (string): the encoded text.
 * @return (string): the decoded text, with U+FFFD for bytes that are not UTF-8.
 */
function unquote(text: string): string {
  const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });
  return text.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) =>
    utf8.decode(Uint8Array.from(run.slice(1).split("%"), (hex) => Number.parseInt(hex, 16))),
  );
}

/**
 * Escape the LIKE wildcards and the escape character in text.
 * @param text (string): the literal text.
 * @return (string): the text, matched literally by ILIKE.
 */
function like(text: string): string {
  return text.replace(/([\\%_])/g, "\\$1");
}

/**
 * Read one key from the text after an id's colon, typed as the key column is.
 * @param table (Table): the table.
 * @param text (string): the key text.
 * @return (string | bigint | null): an integer, a uuid string, or the text with its escapes read; null when the text cannot be a key of this table.
 */
function keyOf(table: Table, text: string): string | bigint | null {
  if (table.cast === "bigint") {
    const key = /^-?[0-9]{1,19}$/.test(text) ? BigInt(text) : null;
    return key !== null && key >= -(2n ** 63n) && key < 2n ** 63n ? key : null;
  }
  if (table.cast === "uuid") return /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(text) ? text : null;
  return rowKey(text);
}

/**
 * The key a row is remembered under once a walk in one direction cut its edges short.
 * @param direction (string): "outgoing" or "incoming".
 * @param seed ([string, string | bigint]): the vertex label and key.
 * @return (string): the key.
 */
function hubKey(direction: string, seed: [string, string | bigint]): string {
  return JSON.stringify([direction, seed[0], `${seed[1]}`]);
}

/**
 * Build the fixed read of some columns of a table's rows.
 * @param table (Table): the table.
 * @param columns (string): the quoted columns, each cast to text.
 * @param where (string): the condition, over bound parameters only.
 * @return (string): the statement.
 */
function lookup(table: Table, columns: string, where: string): string {
  return `SELECT ${table.key}::text AS k, ${columns} FROM ${table.ref} WHERE ${where}`;
}

/**
 * The condition that keeps the rows whose key is in the JSON array bound as $1.
 * @param table (Table): the table.
 * @return (string): the condition; one JSON parameter needs no driver array type.
 */
function byKeys(table: Table): string {
  return `${table.key} = ANY(ARRAY(SELECT jsonb_array_elements_text($1::jsonb)::${table.cast}))`;
}

/**
 * Describe one registered table from its registry row.
 * @param row (Row): the registry row.
 * @param type (string): the entity or relation type its rows get.
 * @param columns (Partial<Table>): the display, endpoint, and kind columns.
 * @return (Table): the table.
 */
function describe(row: Row, type: string, columns: Partial<Table>): Table {
  return {
    label: row.label as string,
    prefix: slug(row.label as string),
    ref: `${ident(row.nspname as string)}.${ident(row.relname as string)}`,
    type,
    key: ident(row.key as string),
    cast: CASTS[row.key_type as string] ?? "text",
    ...columns,
  };
}

/**
 * Report whether a node or edge passes an equality filter and a keyset bound.
 * @param props (Props): its properties.
 * @param equals (Props | null | undefined): property name to required value.
 * @param idGt (string | null | undefined): the id it must sort after, or null.
 * @return (boolean): true when it passes.
 */
function keeps(props: Props, equals: Props | null | undefined, idGt: string | null | undefined): boolean {
  if (idGt != null && comparePy(props.id as string, idGt) <= 0) return false;
  return Object.entries(equals ?? {}).every(([k, v]) => props[k] === v);
}

/**
 * Combine a required id and an id list into the ids to keep, or null for no restriction.
 * @param one (string | null | undefined): the one id required, or null.
 * @param many (readonly string[] | null | undefined): the ids accepted, or null.
 * @return (Set<string> | null): the ids to keep.
 */
function wanted(one: string | null | undefined, many: readonly string[] | null | undefined): Set<string> | null {
  if (one == null) return many == null ? null : new Set(many);
  return many == null || many.includes(one) ? new Set([one]) : new Set();
}

/**
 * Reject a store URI whose scheme is not postgres or postgresql.
 *
 * @param uri (unknown): the URI.
 */
export function requirePostgresUri(uri: unknown): void {
  if (typeof uri !== "string" || !["postgres", "postgresql"].includes(splitScheme(uri)[0].toLowerCase())) {
    throw new ValidationError("invalid Postgres address: the 'postgres' store expects a postgresql:// URI", {
      code: "invalid_setting",
      field: "uri",
    });
  }
}

export class PgHydraDBStore implements GraphStore {
  private readonly uri: SecretStr;
  private readonly graph: string;
  private readonly names: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly connectTimeout: number;
  private readonly seedLimit: number;
  private readonly poolSize: number;
  private readonly namespace: string;
  private pool: Pool | null = null;
  private closed = false;
  private starting: Promise<void> | null = null;
  private reloading: Promise<void> | null = null;
  private ready = false;
  private changed = false;
  private loading = false;
  private pages = new Map<string, { edges: EdgeRow[]; partial: boolean }>();
  private hubs = new Set<string>();
  private vertices = new Map<string, Table>();
  private edges = new Map<string, Table>();
  private draft: Record<string, unknown> = {};

  /**
   * A read-only store over tables a pg_hydradb graph registers: rows are entities, edge rows relations.
   * @param uri (string): the postgresql URI of a login with SELECT on the graph's tables.
   * @param options (PgHydraDBStoreOptions): graph, the pg_hydradb graph name; names, the display-name column per vertex label (a label left out uses its first text column called name, full_name, display_name, title, label, login, or username, else its first text column); statementTimeout, seconds each statement may run (default 10, at most Postgres's cap of 2**31 - 1 milliseconds); seedLimit, the most rows one name lookup returns per table and query word (default 200); poolSize, the most connections (default 4); namespace, the one namespace the rows are read under (default "default"); connectTimeout, seconds a connection attempt waits for the server (default 60).
   */
  constructor(uri: string, options: PgHydraDBStoreOptions) {
    checkOptions("PgHydraDBStore", options, OPTION_KEYS);
    requireArgStr("PgHydraDBStore", "uri", uri);
    requirePostgresUri(uri);
    requireArgStr("PgHydraDBStore", "graph", options?.graph);
    requireEncodedUserinfo(uri);
    this.uri = new SecretStr(uri);
    this.graph = options.graph;
    this.names = { ...(options.names ?? {}) };
    this.seedLimit = options.seedLimit ?? 200;
    if (!Number.isInteger(this.seedLimit) || this.seedLimit < 1) {
      throw new ValidationError(`seed_limit must be an integer >= 1, got ${pyRepr(this.seedLimit)}`, {
        field: "seed_limit",
      });
    }
    this.poolSize = options.poolSize ?? 4;
    if (!Number.isInteger(this.poolSize) || this.poolSize < 1) {
      throw new ValidationError(`pool_size must be an integer >= 1, got ${pyRepr(this.poolSize)}`, {
        field: "pool_size",
      });
    }
    const timeout = options.statementTimeout ?? 10;
    this.connectTimeout = options.connectTimeout ?? 60;
    for (const [name, seconds] of [
      ["statement_timeout", timeout],
      ["connect_timeout", this.connectTimeout],
    ] as const) {
      if (typeof seconds !== "number" || !(seconds > 0) || !Number.isFinite(seconds)) {
        throw new ValidationError(`${name} must be a positive number of seconds, got ${pyRepr(seconds)}`, {
          field: name,
        });
      }
    }
    this.timeoutMs = Math.max(1, Math.trunc(Math.min(timeout * 1000, MAX_TIMEOUT_MS)));
    this.namespace = options.namespace ?? "default";
  }

  /** Connect and read the graph's registration, failing when it is missing, paused, or unreadable. */
  async initialize(): Promise<void> {
    if (this.closed) throw new StoreError(STORE_CLOSED_MESSAGE, { code: "store_closed" });
    this.starting ??= this.start().catch((exc) => {
      this.starting = null;
      throw exc;
    });
    await this.starting;
  }

  /** Open the pool and read the registry, releasing the pool when that fails so a later call can retry. */
  private async start(): Promise<void> {
    type Driver = { Client: typeof Client; Pool: typeof Pool };
    const pg = await loadOptional<Partial<Driver> & { default?: Driver }>(
      "pg",
      `the postgres store needs pg: npm install pg, or rerun ${selfgraphCommand()} install`,
      SetupError,
    );
    if (this.closed) throw new StoreError(STORE_CLOSED_MESSAGE, { code: "store_closed" });
    const driver = pg.default ?? (pg as Driver);
    const connectionTimeoutMillis = Math.min(this.connectTimeout * 1000, MAX_TIMEOUT_MS);
    class Connection extends driver.Client {
      constructor(config?: ClientConfig) {
        super({ ...config, connectionTimeoutMillis });
      }
    }
    const session = sessionConfig(
      this.uri.getSecretValue(),
      `-c default_transaction_read_only=on -c statement_timeout=${this.timeoutMs}`,
    );
    const pool = new driver.Pool({
      ...session,
      max: this.poolSize,
      connectionTimeoutMillis: Math.max(connectionTimeoutMillis, POOL_WAIT_MS),
      Client: Connection,
    } as PoolConfig);
    pool.on("error", () => {});
    this.pool = pool;
    try {
      await this.loadRegistry();
    } catch (exc) {
      this.pool = null;
      await pool.end();
      throw exc;
    }
    this.ready = true;
  }

  /** Read the registry again after a read found a registered table, column, or function gone. */
  // biome-ignore lint/correctness/noUnusedPrivateClassMembers: the read wrapper after the class calls it
  private async reload(): Promise<void> {
    this.reloading ??= (async () => {
      if (!this.changed || this.pool === null) return;
      this.changed = false;
      this.loading = true;
      try {
        await this.loadRegistry();
      } finally {
        this.loading = false;
      }
    })().finally(() => {
      this.reloading = null;
    });
    await this.reloading;
  }

  /**
   * Check that a read is for the store's namespace, then connect once.
   * @param ns (string): the namespace the caller reads.
   */
  private async open(ns: string): Promise<void> {
    if (ns !== this.namespace) {
      throw new ValidationError(`this postgres store serves namespace ${pyRepr(this.namespace)}, not ${pyRepr(ns)}`, {
        field: "namespace",
      });
    }
    await this.initialize();
  }

  /** Read the graph's vertex and edge tables, checking that this login can read each one. */
  private async loadRegistry(): Promise<void> {
    const vertices = new Map<string, Table>();
    const edges = new Map<string, Table>();
    const found = await this.query(GRAPH, this.graph);
    if (!found.length) {
      throw graphUnavailable(this.graph, "is not registered; ask the owner to run hydradb.create_graph");
    }
    if (found[0]!.needs_refresh != null) {
      const reason = escapeControls(found[0]!.needs_refresh as string);
      throw graphUnavailable(this.graph, `is paused (${reason}); ask the owner to run hydradb.refresh_graph`);
    }
    const vertexRows = await this.query(VERTEX_TABLES, this.graph);
    const edgeRows = await this.query(EDGE_TABLES, this.graph);
    for (const row of [...vertexRows, ...edgeRows]) {
      if (!row.readable) {
        const table = `${row.nspname}.${row.relname}`;
        throw graphUnavailable(this.graph, `cannot be read by this login: grant SELECT on ${table}`);
      }
    }
    const labels = new Set(vertexRows.map((row) => row.label as string));
    const unknown = Object.keys(this.names)
      .filter((label) => !labels.has(label))
      .sort(comparePy);
    if (unknown.length) {
      throw new ValidationError(`names: ${pyRepr(unknown[0])} is not a vertex label of ${pyRepr(this.graph)}`, {
        field: "names",
      });
    }
    const draft = draftTables(
      vertexRows.map((row) => ({ name: row.label })),
      { name: this.graph },
    );
    const plain = vertexRows.map((row) => words(row.relname as string).join(" "));
    const drafted = draft.entities.map((e) => [e.name, ...e.synonyms].map(casefold));
    const chosen = new Set<string>();
    const entities = draft.entities.map((entity, i) => {
      const row = vertexRows[i]!;
      const texts = row.text_columns as string[];
      const name =
        (Object.hasOwn(this.names, row.label as string) && this.names[row.label as string]) ||
        NAME_COLUMNS.find((c) => texts.includes(c)) ||
        texts[0] ||
        null;
      if (name !== null && !texts.includes(name)) {
        throw new ValidationError(`names: ${pyRepr(name)} is not a text column of ${pyRepr(row.relname)}`, {
          field: "names",
        });
      }
      const table = describe(row, entity.name, { name });
      vertices.set(table.prefix, table);
      const others = new Set([...chosen, ...drafted.filter((_, j) => j !== i).flat()]);
      const shared = new Set([...others, ...plain.filter((_, j) => j !== i).map(casefold)]);
      const qualified = words(`${row.nspname}_${row.relname}`).join(" ");
      const phrase = shared.has(casefold(plain[i]!)) ? qualified : plain[i]!;
      const fresh = !others.has(casefold(phrase));
      if (fresh) chosen.add(casefold(phrase));
      const synonyms = [...new Set([...entity.synonyms, ...(fresh ? [phrase] : [])])];
      return { name: entity.name, synonyms, mappings: [{ table: `${row.nspname}.${row.relname}` }] };
    });
    const relations = new Map<string, { type: string; from: { types: string[] }; to: { types: string[] } }>();
    for (const row of edgeRows) {
      const kind = row.kind == null ? null : ident(row.kind as string);
      const table = describe(row, normalizeRelType(row.label as string), {
        source: ident(row.source as string),
        target: ident(row.target as string),
        sourceLabel: row.source_label as string,
        targetLabel: row.target_label as string,
        kind,
      });
      edges.set(table.prefix, table);
      this.allowed(table.type);
      if (kind !== null) continue;
      const relation = relations.get(table.type) ?? { type: table.type, from: { types: [] }, to: { types: [] } };
      relations.set(table.type, relation);
      for (const [side, label] of [
        ["from", table.sourceLabel],
        ["to", table.targetLabel],
      ] as const) {
        const type = vertices.get(slug(label!))!.type;
        if (!relation[side].types.includes(type)) relation[side].types.push(type);
      }
    }
    [this.vertices, this.edges] = [vertices, edges];
    this.draft = { name: this.graph, entities, relations: [...relations.values()] };
    this.pages.clear();
  }

  /**
   * Draft a schema from the graph's registration: an entity type per vertex label, a relation per edge label.
   *
   * Types are named from the labels as fromTables names tables, with the table as a synonym and a mapping. A table
   * name another type also uses is qualified by its schema, as in hr people, and left out when that clashes too. An
   * edge table with a kind column adds no relation type, since its types are values in its rows.
   * @return (ParsedSchema): the draft schema.
   */
  async draftSchema(): Promise<ParsedSchema> {
    await this.initialize();
    return asSchema(this.draft as never)!;
  }

  /**
   * Refuse an edge type that Self Graph keeps for its own edges, since reads would hide such relations.
   * @param type (string): the relation type of an edge label or kind.
   * @return (string): the type; throws StoreError with code graph_unavailable when it is reserved.
   */
  private allowed(type: string): string {
    if (EDGE_TYPES.has(type)) {
      throw graphUnavailable(this.graph, `has edges of type ${pyRepr(type)}, which Self Graph reserves; rename it`);
    }
    return type;
  }

  /** Close the connection pool once any first connect has finished; later calls throw StoreError. */
  async close(): Promise<void> {
    this.closed = true;
    await this.starting?.catch(() => {});
    this.starting = null;
    this.ready = false;
    const pool = this.pool;
    this.pool = null;
    if (pool !== null) await pool.end();
  }

  /**
   * Run one fixed, parameterised read and return its rows, mapping a driver error to a coded one.
   * @param query (string): the statement.
   * @param args (unknown[]): its parameters.
   * @return (Row[]): the rows.
   */
  private async fetch(query: string, ...args: unknown[]): Promise<Row[]> {
    await this.initialize();
    return this.query(query, ...args);
  }

  /**
   * Run one statement on the pool, mapping a driver error to a coded one.
   * @param query (string): the statement.
   * @param args (unknown[]): its parameters.
   * @return (Row[]): the rows.
   */
  private async query(query: string, ...args: unknown[]): Promise<Row[]> {
    if (this.pool === null) throw new StoreError(STORE_CLOSED_MESSAGE, { code: "store_closed" });
    try {
      return (await this.pool.query(query, args)).rows;
    } catch (exc) {
      throw this.error(exc);
    }
  }

  /**
   * Map a driver error to a coded error that never shows the URI's password.
   * @param exc (unknown): the driver error.
   * @return (StoreError): the error to throw.
   */
  error(exc: unknown): StoreError {
    const err = exc as { code?: string; severity?: string };
    const state = err?.severity === undefined ? null : (err.code ?? null);
    const reason = this.redact(errorReason(exc));
    if (state === null) {
      const failure = CONNECT_TIMEOUT.test(errorMessage(exc))
        ? `no answer in ${this.connectTimeout} seconds`
        : this.redact(connectionReason(exc));
      const where = maskUri(this.uri.getSecretValue().split("?")[0]!);
      return new StoreError(`cannot reach Postgres at ${pyRepr(where)}: ${failure}`, { code: "store_unreachable" });
    }
    if (state === "57014") {
      return new TransientError(`Postgres cancelled a query at the statement timeout: ${reason}`, {
        code: "store_busy",
      });
    }
    if (state === "28000" || state === "28P01") {
      return new StoreError(`Postgres rejected the login: ${reason}`, { code: "store_auth_failed" });
    }
    if (state === "3D000")
      return new StoreError(`Postgres has no such database: ${reason}`, { code: "database_not_found" });
    if (state === "42501") return graphUnavailable(this.graph, `cannot be read by this login: ${reason}`);
    if (CHANGED.includes(state) && this.ready && !this.loading) {
      this.changed = true;
      return graphUnavailable(
        this.graph,
        `changed after the store read its registration (${reason}); reconnect the store`,
      );
    }
    if (["3F000", "42P01", "42883"].includes(state)) {
      return graphUnavailable(this.graph, "is unavailable: pg_hydradb is not installed in this database");
    }
    if (reason.includes("unknown graph")) {
      return graphUnavailable(this.graph, "is not registered; ask the owner to run hydradb.create_graph");
    }
    if (reason.includes("refresh_graph") || reason.includes("row-level security")) {
      return graphUnavailable(this.graph, `cannot be queried: ${reason}`);
    }
    return new StoreError(`Postgres rejected a query: ${reason}`, { code: "query_failed" });
  }

  /**
   * Hide the URI's user, password, and any password query parameter in a driver message.
   * @param text (string): the message.
   * @return (string): the message with control characters escaped and credentials replaced by ***.
   */
  private redact(text: string): string {
    const uri = this.uri.getSecretValue();
    let out = redactUri(text, uri);
    for (const [, secret] of uri.matchAll(/[?&]password=([^&#]+)/g)) {
      out = out.replaceAll(secret!, "***").replaceAll(unquote(secret!), "***");
    }
    return escapeControls(out);
  }

  /**
   * Group ids by the registered table their prefix names, as typed keys, dropping ids of no table.
   * @param tablesBy (Map<string, Table>): the vertex or edge tables by id prefix.
   * @param ids (Iterable<string>): the ids, without the "relation:" prefix of a relation id.
   * @return (Map<string, Array<string | bigint>>): each table prefix with its keys, in first-seen order.
   */
  private keys(tablesBy: Map<string, Table>, ids: Iterable<string>): Map<string, Array<string | bigint>> {
    const keys = new Map<string, Array<string | bigint>>();
    for (const id of new Set(ids)) {
      const at = id.indexOf(":");
      const prefix = at < 0 ? id : id.slice(0, at);
      const table = tablesBy.get(prefix);
      const key = table === undefined || at < 0 ? null : keyOf(table, id.slice(at + 1));
      if (key === null) continue;
      const group = keys.get(prefix) ?? [];
      if (!group.length) keys.set(prefix, group);
      group.push(key);
    }
    return keys;
  }

  /**
   * Encode one vertex row as an entity's stored properties.
   * @param ns (string): namespace.
   * @param table (Table): the vertex table.
   * @param key (string): the row key as text.
   * @param name (string | null): the display name, or null to show the key.
   * @return (Props): the entity properties.
   */
  private entity(ns: string, table: Table, key: string, name: string | null): Props {
    return encodeEntityProps({
      ns,
      id: `${table.prefix}:${idKey(key)}`,
      type: table.type,
      name: name?.trim() ? name : key,
      aliases: [],
      external_ids: {},
      properties: {},
      source_count: 1,
      created_at: EPOCH,
      updated_at: EPOCH,
    });
  }

  /**
   * Read vertex rows by id, one key lookup per table.
   * @param ns (string): namespace.
   * @param ids (Iterable<string>): entity ids.
   * @return (Props[]): the entities found, as stored properties.
   */
  private async nodes(ns: string, ids: Iterable<string>): Promise<Props[]> {
    await this.open(ns);
    const found: Props[] = [];
    for (const [prefix, keys] of this.keys(this.vertices, ids)) {
      const t = this.vertices.get(prefix)!;
      const query = lookup(t, t.name == null ? "NULL AS n" : `${ident(t.name)}::text AS n`, byKeys(t));
      for (const row of await this.fetch(query, JSON.stringify(keys.map(String)))) {
        found.push(this.entity(ns, t, row.k as string, row.n as string | null));
      }
    }
    return found;
  }

  /**
   * Read the rows whose display name holds a query word, a bounded lookup per table and word.
   * @param ns (string): namespace.
   * @param terms (readonly string[]): the query words; an Arabic one is dropped when its bare form is there.
   * @return (Props[]): the matching entities, as stored properties.
   */
  async seedCandidates(ns: string, terms: readonly string[]): Promise<Props[]> {
    const words = new Set(terms);
    const sorted = [...words].filter((t) => bareArabic(t) === t || !words.has(bareArabic(t) ?? "")).sort(comparePy);
    return this.named(
      ns,
      sorted.slice(0, SEED_TERMS).map((t) => `%${like(t)}%`),
    );
  }

  /**
   * Read the rows whose display name holds the words of a folded-name match key, for entity lookups.
   * @param ns (string): namespace.
   * @param keys (Iterable<string>): match keys; only "form:" keys apply, as rows have no aliases or external ids.
   * @return (Props[]): the candidate entities, as stored properties.
   */
  async entitiesMatching(ns: string, keys: Iterable<string>): Promise<Props[]> {
    const forms = [
      ...new Set([...keys].filter((k) => k.startsWith("form:") && k.slice(5).trim()).map((k) => k.slice(5))),
    ];
    forms.sort(comparePy);
    const patterns = [
      ...forms.map(like),
      ...forms.map((f) => `%${f.split(/\s+/).filter(Boolean).map(like).join("%")}%`),
    ];
    return this.named(ns, patterns);
  }

  /**
   * Run the fixed ILIKE lookup on each table's display column, one pattern per statement, as many at once as the pool has connections.
   * @param ns (string): namespace.
   * @param patterns (string[]): ILIKE patterns with literal text escaped.
   * @return (Props[]): the matching entities, as stored properties, each once.
   */
  private async named(ns: string, patterns: string[]): Promise<Props[]> {
    await this.open(ns);
    const lookups = [...this.vertices.values()]
      .filter((t) => t.name != null)
      .flatMap((t) => {
        const column = ident(t.name!);
        const query = lookup(t, `${column}::text AS n`, `${column} ILIKE $1 LIMIT $2`);
        return patterns.map((pattern) => ({ t, query, pattern }));
      });
    const results: Array<Row[] | { failed: unknown }> = [];
    let next = 0;
    const worker = async (): Promise<void> => {
      for (let i = next++; i < lookups.length; i = next++) {
        const { query, pattern } = lookups[i]!;
        results[i] = await this.fetch(query, pattern, this.seedLimit).catch((failed: unknown) => ({ failed }));
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.poolSize, lookups.length) }, worker));
    const found = new Map<string, Props>();
    for (const [i, rows] of results.entries()) {
      if (!Array.isArray(rows)) throw rows.failed;
      for (const row of rows) {
        const props = this.entity(ns, lookups[i]!.t, row.k as string, row.n as string | null);
        found.set(props.id as string, props);
      }
    }
    return [...found.values()];
  }

  /**
   * List the CREATE INDEX that each display column without a pg_trgm index needs, since its name lookups scan.
   * @return (string[]): one statement per such column, in label order.
   */
  async missingNameIndexes(): Promise<string[]> {
    const missing: string[] = [];
    for (const row of await this.fetch(TRIGRAM_TABLES, this.graph)) {
      const t = this.vertices.get(slug(row.label as string));
      if (t?.name == null || (row.trigram_columns as string[]).includes(t.name)) continue;
      const index = ident(`${row.relname}_${t.name}_trgm`);
      const table = `${ident(row.nspname as string)}.${ident(row.relname as string)}`;
      missing.push(`CREATE INDEX ${index} ON ${table} USING gin (${ident(t.name)} gin_trgm_ops);`);
    }
    return missing;
  }

  /**
   * Fetch one row as an entity by id.
   * @param ns (string): namespace.
   * @param label (string): node label; only Entity has rows.
   * @param id (string): entity id, "<vertex label>:<key>".
   * @return (Props | null): the entity properties, or null.
   */
  async getNode(ns: string, label: string, id: string): Promise<Props | null> {
    const found = label === L_ENTITY ? await this.nodes(ns, [id]) : [];
    return found[0] ?? null;
  }

  async nodeExists(ns: string, label: string, id: string): Promise<boolean> {
    return (await this.getNode(ns, label, id)) !== null;
  }

  /**
   * Return the rows with the given ids as entities; a read with no id list is refused.
   * @param ns (string): namespace.
   * @param label (string): node label; only Entity has rows.
   * @param options (MatchNodesOptions): any_of must hold only "id"; equals, skip, limit, and id_gt filter and page.
   * @return (Props[]): entity properties, in id order.
   */
  async matchNodes(ns: string, label: string, options: MatchNodesOptions = {}): Promise<Props[]> {
    if (label !== L_ENTITY) return [];
    const anyOf = options.any_of ?? {};
    if (Object.keys(anyOf).length !== 1 || !("id" in anyOf)) throw unsupportedRead("list every entity");
    const rows = (await this.nodes(ns, anyOf.id as string[])).filter((p) => keeps(p, options.equals, options.id_gt));
    rows.sort((a, b) => comparePy(a.id as string, b.id as string));
    const skip = options.skip ?? 0;
    return rows.slice(skip, skip + (options.limit ?? 1000));
  }

  /**
   * List the edges one hop from the seeds with reachable_edges, halving the seeds when a walk is cut short.
   * @param seeds (Array<[string, string | bigint]>): (vertex label, key) pairs, at most SEEDS_PER_WALK.
   * @param direction (string): "outgoing" or "incoming".
   * @param flags (boolean[]): gets an entry when one seed alone is cut.
   * @return (string[][]): the reached edges as [label, key text]; marks the read partial when one seed alone is cut.
   */
  private async walk(
    seeds: Array<[string, string | bigint]>,
    direction: string,
    flags: boolean[],
  ): Promise<string[][]> {
    const grouped = new Map<string, string[]>();
    for (const [label, key] of seeds) {
      grouped.set(label, [...(grouped.get(label) ?? []), typeof key === "bigint" ? `${key}` : JSON.stringify(key)]);
    }
    const json = `{${[...grouped].map(([label, keys]) => `${JSON.stringify(label)}: [${keys.join(", ")}]`).join(", ")}}`;
    const options = { max_depth: 1, direction, max_edges: MAX_EDGES, max_sources: SEEDS_PER_WALK };
    const [result] = await this.fetch(WALK, this.graph, json, JSON.stringify(options));
    const cut = (result!.truncated as string[]).some((reason) => reason !== "depth");
    if (cut && seeds.length > 1) {
      const half = Math.floor(seeds.length / 2);
      return [
        ...(await this.walk(seeds.slice(0, half), direction, flags)),
        ...(await this.walk(seeds.slice(half), direction, flags)),
      ];
    }
    const hub = seeds.length === 1 ? hubKey(direction, seeds[0]!) : "";
    if (seeds.length === 1) this.hubs.delete(hub);
    if (cut) {
      if (this.hubs.size >= CACHED_HUBS) this.hubs.clear();
      this.hubs.add(hub);
      flags.push(true);
      markPartial();
    }
    return result!.items as string[][];
  }

  /**
   * Read every edge one hop from some entities, reusing the last read of the same entities for a later page.
   *
   * A row whose edges a walk once cut short is walked on its own after that, so it does not cut the others.
   * @param ns (string): namespace.
   * @param ids (string[]): the entity ids, sorted.
   * @param direction (string): "outgoing" or "incoming".
   * @param more (boolean): whether the caller is reading a later page of the same edges.
   * @return (EdgeRow[]): the edges.
   */
  private async adjacent(ns: string, ids: string[], direction: string, more: boolean): Promise<EdgeRow[]> {
    await this.open(ns);
    const key = JSON.stringify([ns, direction, ids]);
    const cached = this.pages.get(key);
    if (more && cached !== undefined) {
      if (cached.partial) markPartial();
      return cached.edges;
    }
    const seeds: Array<[string, string | bigint]> = [];
    for (const [prefix, keys] of this.keys(this.vertices, ids)) {
      for (const k of keys) seeds.push([this.vertices.get(prefix)!.label, k]);
    }
    const hubs = seeds.filter((seed) => this.hubs.has(hubKey(direction, seed)));
    const rest = seeds.filter((seed) => !this.hubs.has(hubKey(direction, seed)));
    const batches = hubs.map((hub) => [hub]);
    for (let at = 0; at < rest.length; at += SEEDS_PER_WALK) batches.push(rest.slice(at, at + SEEDS_PER_WALK));
    const items: string[][] = [];
    const flags: boolean[] = [];
    for (const batch of batches) items.push(...(await this.walk(batch, direction, flags)));
    const prefixes = new Map([...this.edges.values()].map((t) => [t.label, t.prefix]));
    const edges = await this.edgeRows(
      ns,
      items.map(([label, k]) => `relation:${prefixes.get(label)}:${idKey(k!)}`),
      flags,
    );
    this.pages.delete(key);
    this.pages.set(key, { edges, partial: flags.length > 0 });
    while (this.pages.size > CACHED_PAGES) this.pages.delete(this.pages.keys().next().value!);
    return edges;
  }

  /**
   * Read edge rows by relation id, one key lookup per table, leaving out a row whose kind is not a type it can have.
   * @param ns (string): namespace.
   * @param ids (Iterable<string>): relation ids, "relation:<edge label>:<key>".
   * @param flags (boolean[] | null): gets an entry when a row is left out.
   * @return (EdgeRow[]): the edges; marks the read partial when a row is left out.
   */
  private async edgeRows(ns: string, ids: Iterable<string>, flags: boolean[] | null = null): Promise<EdgeRow[]> {
    await this.open(ns);
    const found: EdgeRow[] = [];
    for (const [prefix, keys] of this.keys(
      this.edges,
      [...ids].map((id) => (id.startsWith("relation:") ? id.slice(9) : id)),
    )) {
      const t = this.edges.get(prefix)!;
      const kind = t.kind === null ? "NULL" : `${t.kind}::text`;
      const query = lookup(t, `${t.source}::text AS s, ${t.target}::text AS t, ${kind} AS kind`, byKeys(t));
      for (const row of await this.fetch(query, JSON.stringify(keys.map(String)))) {
        const type = row.kind == null ? t.type : kindType(row.kind as string);
        if (type === null) {
          markPartial();
          flags?.push(true);
          continue;
        }
        const props = encodeRelationProps({
          ns,
          id: `relation:${t.prefix}:${idKey(row.k as string)}`,
          revision: 1,
          properties: {},
          event_time: null,
          created_at: EPOCH,
          is_current: true,
          source_count: 1,
        });
        found.push({
          props,
          from_id: `${slug(t.sourceLabel!)}:${idKey(row.s as string)}`,
          to_id: `${slug(t.targetLabel!)}:${idKey(row.t as string)}`,
          type,
        });
      }
    }
    return found;
  }

  /**
   * Return the edges out of or into given entities, walked in pg_hydradb; a read with no endpoint is refused.
   * @param ns (string): namespace.
   * @param options (MatchEdgesOptions): from_label (only Entity has edges), to_label, type, from_id, to_id, from_in, to_in, equals, skip, limit, and id_gt; every edge row is current.
   * @return (EdgeRow[]): the edges, in id order.
   */
  async matchEdges(ns: string, options: MatchEdgesOptions): Promise<EdgeRow[]> {
    if (options.from_label !== L_ENTITY || (options.to_label != null && options.to_label !== L_ENTITY)) return [];
    const froms = wanted(options.from_id, options.from_in);
    const tos = wanted(options.to_id, options.to_in);
    if (froms === null && tos === null) throw unsupportedRead("list every relation");
    const [start, direction] = froms !== null ? [froms, "outgoing"] : [tos!, "incoming"];
    const rows = (
      await this.adjacent(ns, [...start].sort(comparePy), direction, options.id_gt != null || (options.skip ?? 0) > 0)
    ).filter(
      (e) =>
        (froms === null || froms.has(e.from_id)) &&
        (tos === null || tos.has(e.to_id)) &&
        (options.type == null || e.type === options.type) &&
        keeps(e.props, options.equals, options.id_gt),
    );
    const order = (e: EdgeRow): string[] => [e.props.id as string, e.from_id, e.to_id];
    rows.sort((a, b) => {
      const [x, y] = [order(a), order(b)];
      return comparePy(x[0]!, y[0]!) || comparePy(x[1]!, y[1]!) || comparePy(x[2]!, y[2]!);
    });
    const skip = options.skip ?? 0;
    return rows.slice(skip, skip + (options.limit ?? 1000));
  }

  /**
   * Fetch one edge row by relation id.
   * @param ns (string): namespace.
   * @param id (string): relation id, "relation:<edge label>:<key>".
   * @return (EdgeRow | null): the edge, or null.
   */
  async getCurrentEdge(ns: string, id: string): Promise<EdgeRow | null> {
    return (await this.edgeRows(ns, [id]))[0] ?? null;
  }

  async listEdgeVersions(ns: string, id: string): Promise<EdgeRow[]> {
    return this.edgeRows(ns, [id]);
  }

  async childNodes(): Promise<Props[]> {
    return [];
  }

  async countNodesInNs(_ns: string, _label: string): Promise<number> {
    throw unsupportedRead("count every row");
  }

  async countEdgeVersionsInNs(_ns: string): Promise<[string, string, boolean, number][]> {
    throw unsupportedRead("count every row");
  }

  async countNodesByNs(): Promise<Map<string, number>> {
    throw unsupportedRead("count every row");
  }

  async countEdgesByNs(): Promise<Map<string, number>> {
    throw unsupportedRead("count every row");
  }

  async runCypher(): Promise<CypherResult> {
    throw unsupportedRead("run Cypher");
  }

  async readSnapshot<T>(_fn: (reader: GraphPrimitives) => Promise<T>): Promise<T> {
    throw unsupportedRead("export a snapshot");
  }

  async transaction<T>(_fn: (tx: GraphPrimitives) => Promise<T>): Promise<T> {
    throw readOnlyStore("a write transaction");
  }

  declare lockNode: GraphPrimitives["lockNode"];
  declare upsertNode: GraphPrimitives["upsertNode"];
  declare upsertNodes: GraphPrimitives["upsertNodes"];
  declare createEdge: GraphPrimitives["createEdge"];
  declare createEdges: GraphPrimitives["createEdges"];
  declare updateCurrentEdge: GraphPrimitives["updateCurrentEdge"];
  declare removeNodeLabel: GraphPrimitives["removeNodeLabel"];
  declare deleteNode: GraphPrimitives["deleteNode"];
  declare deleteNodes: GraphPrimitives["deleteNodes"];
  declare deleteNodesBy: GraphPrimitives["deleteNodesBy"];
  declare deleteEdges: GraphPrimitives["deleteEdges"];
  declare deleteEdgesTouchingByType: GraphPrimitives["deleteEdgesTouchingByType"];
}

/**
 * Turn a one-pass iterable, alone or as an object value, into an array, so a retried read gets the same input.
 * @param value (unknown): a read argument.
 * @return (unknown): the argument, with one-pass iterables read into arrays.
 */
function reusable(value: unknown): unknown {
  const once = (v: unknown): unknown =>
    v !== null &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    !(v instanceof Set) &&
    !(v instanceof Map) &&
    typeof (v as Iterator<unknown>).next === "function" &&
    typeof (v as Iterable<unknown>)[Symbol.iterator] === "function"
      ? [...(v as Iterable<unknown>)]
      : v;
  if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, once(v)]));
  }
  return once(value);
}

for (const method of READS.split(" ")) {
  const read = (PgHydraDBStore.prototype as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[
    method
  ]!;
  Object.defineProperty(PgHydraDBStore.prototype, method, {
    writable: true,
    configurable: true,
    value: async function reloading(this: PgHydraDBStore, ...args: unknown[]): Promise<unknown> {
      const store = this as unknown as {
        changed: boolean;
        reloading: Promise<void> | null;
        reload: () => Promise<void>;
      };
      const input = args.map(reusable);
      try {
        return await read.apply(this, input);
      } catch (exc) {
        if (!(exc instanceof StoreError) || (!store.changed && store.reloading === null)) throw exc;
      }
      await store.reload();
      return read.apply(this, input);
    },
  });
}

for (const method of WRITES.split(" ")) {
  const primitive = method.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
  Object.defineProperty(PgHydraDBStore.prototype, method, {
    value: async () => {
      throw readOnlyStore(primitive);
    },
  });
}
