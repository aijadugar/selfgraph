import type { Driver, Session, Transaction } from "neo4j-driver";

import { errorMessage, escapeControls, maskUri, SelfGraphError, StoreError, TransientError } from "../errors.js";
import { contentHash } from "../ids.js";
import { type CypherLimits, cypherTimeoutError, timeoutMs } from "../internal/cypherGuard.js";
import { log } from "../internal/log.js";
import { utf8 } from "../internal/py.js";
import { sleep } from "../internal/time.js";
import { L_EDGE_KEY, LABELS } from "../labels.js";
import { type CypherResult, type JsonValue, SecretStr } from "../models.js";
import type { GraphPrimitives, GraphStore, Props } from "../protocols.js";
import { checkOptions, requireArgStr } from "../validate.js";
import {
  BOLT_KEYS,
  type BoltDriverConfig,
  type BoltStoreOptions,
  boltError,
  confirmLost,
  errorCode,
  hiddenDriver,
  queryError,
  recordsToResult,
  syntaxDetail,
  toBoltParams,
} from "./bolt.js";
import {
  CypherPrimitives,
  checkReadTimeout,
  LOOKUP_INDEXES,
  MAX_WRITE_BYTES,
  READ_TIMEOUT,
  within,
} from "./cypherPrimitives.js";

const INIT_ATTEMPTS = 5;
const INIT_BASE_DELAY_MS = 50;
const SHOW_CONSTRAINTS = ["SHOW CONSTRAINTS", "SHOW CONSTRAINT INFO"];
const NEO4J_INDEXES = [
  "CREATE RANGE INDEX selfgraph_evidence_ns_target_id IF NOT EXISTS FOR (n:Evidence) ON (n.ns, n.target_id)",
  "CREATE RANGE INDEX selfgraph_entitykey_ns_key IF NOT EXISTS FOR (n:EntityKey) ON (n.ns, n.key)",
  "CREATE RANGE INDEX selfgraph_entitykey_ns_eid IF NOT EXISTS FOR (n:EntityKey) ON (n.ns, n.eid)",
];

const SYNTAX_MARKERS = ["syntaxerror", "parsing error"];
const HYDRADB_HINT = "; if this is a HydraDB server use store 'hydradb'";
const CONFLICT_MARKERS = ["constraintvalidationfailed", "unique constraint violation"];
const OWN_KEY_MARKERS = ["(id, ns)", "(ns, id)"];
const OUT_OF_MEMORY = "memorypooloutofmemory";

/**
 * Report whether index DDL failed only because another client created the same index first.
 * Neo4j's IF NOT EXISTS does not cover two clients creating the same rule at the same time.
 *
 * @param exc (unknown): the raw driver error, or a store error that wraps it.
 * @return (boolean): true when the rule now exists.
 */
function lostSchemaRace(exc: unknown): boolean {
  const cause = exc instanceof Error ? exc.cause : undefined;
  return [exc, cause].some((e) => errorCode(e) === "Neo.ClientError.Schema.EquivalentSchemaRuleAlreadyExists");
}

/**
 * Report whether a lowercased uniqueness violation is on SelfGraph's own (id, ns) key in Neo4j or Memgraph words.
 *
 * @param lowered (string): the lowercased error code and message.
 * @return (boolean): true when the violated constraint is the (id, ns) key.
 */
function ownKeyConflict(lowered: string): boolean {
  return (
    OWN_KEY_MARKERS.some((k) => lowered.includes(k)) || (lowered.includes("`id` = ") && lowered.includes("`ns` = "))
  );
}

/**
 * Report whether a lowercased Cypher error is a retryable race. A violation of SelfGraph's own (id, ns) key surfaces only after a managed write has passed its pre-existence check, so it is a lost race; any other constraint, such as one the user added, fails the same way on every attempt, so it is not retried, and neither is a syntax error that lists CONSTRAINT and UNIQUE as expected keywords.
 *
 * @param lowered (string): the lowercased error code and message.
 * @return (boolean): true when the error is a lost race or a transient conflict.
 */
export function cypherTransient(lowered: string): boolean {
  if (SYNTAX_MARKERS.some((k) => lowered.includes(k))) return false;
  if (CONFLICT_MARKERS.some((k) => lowered.includes(k))) return ownKeyConflict(lowered);
  return (
    (lowered.includes("constraint") && lowered.includes("already exists")) ||
    ["transient", "serializ", "conflicting transactions", "cannot get", "entitynotfound"].some((k) =>
      lowered.includes(k),
    )
  );
}

/**
 * Wait for a session or transaction to wind down, ignoring its error, unless the server stalled and it never would.
 *
 * @param closing (Promise<unknown>): the close or rollback.
 * @param stalled (boolean): whether a call on it ran out of time waiting for the server.
 */
async function settle(closing: Promise<unknown>, stalled: boolean): Promise<void> {
  const quiet = closing.catch(() => undefined);
  if (!stalled) await quiet;
}

/**
 * Map a Bolt error as queryError does, and a server out of transaction memory to write_too_large.
 *
 * @param exc (unknown): the driver error.
 * @param uri (string): the Bolt URI, for connection errors.
 * @param database (string | null): the database name, for a missing-database error.
 * @param hasAuth (boolean): whether the store was given a login, for a rejected one.
 * @return (StoreError): the library error to throw.
 */
function translateCypherError(exc: unknown, uri: string, database: string | null, hasAuth = true): StoreError {
  if (errorCode(exc).toLowerCase().includes(OUT_OF_MEMORY)) {
    return new StoreError(
      `the server ran out of transaction memory: ${escapeControls(errorMessage(exc))}; split the write into smaller calls, read less in one query, or raise the server's transaction memory limit`,
      { code: "write_too_large", cause: exc },
    );
  }
  return queryError(exc, uri, database, "Cypher", cypherTransient, hasAuth);
}

/**
 * The error for a refused constraint statement, wrong_engine when the server could not parse it.
 *
 * @param label (string): the label the constraint is on.
 * @param exc (unknown): the driver error.
 * @return (StoreError): the error to throw.
 */
function constraintError(label: string, exc: unknown): StoreError {
  const lowered = `${errorCode(exc)} ${errorMessage(exc)}`.toLowerCase();
  const hint = lowered.includes("syntax") || lowered.includes("parse error") ? HYDRADB_HINT : "";
  return new StoreError(`failed creating constraint on ${label}: ${errorMessage(exc)}${hint}`, {
    cause: exc,
    code: hint ? "wrong_engine" : "query_failed",
  });
}

/**
 * The labels carrying an (id, ns) uniqueness constraint, from Neo4j or Memgraph constraint listing rows.
 *
 * @param rows (Record<string, unknown>[]): the constraint rows.
 * @return (Set<string>): the constrained labels.
 */
export function uniqueLabels(rows: Record<string, unknown>[]): Set<string> {
  const out = new Set<string>();
  for (const row of rows) {
    const kind = String(row.type ?? row["constraint type"] ?? "").toLowerCase();
    const props = Array.isArray(row.properties) ? row.properties.map(String).sort() : [];
    if (!kind.includes("unique") || props.join(",") !== "id,ns") continue;
    const labels = Array.isArray(row.labelsOrTypes) ? row.labelsOrTypes : [row.label];
    for (const label of labels) if (typeof label === "string") out.add(label);
  }
  return out;
}

export interface CypherStoreOptions extends BoltStoreOptions {
  read_only?: boolean | undefined;
  read_timeout?: number | null | undefined;
}

class CypherWriter extends CypherPrimitives {
  protected override readonly nodePageMaps = true;
  protected override readonly countedNodeDelete = true;
  protected override readonly maxWriteBytes = MAX_WRITE_BYTES;
  private readonly keys = new Map<string, Set<string>>();
  constructor(
    private readonly tx: Transaction,
    private readonly uri: SecretStr,
    private readonly database: string | null,
    readTimeout: number | null,
    private readonly onStall: () => void,
  ) {
    super();
    this.readTimeout = readTimeout;
  }

  async lockAndGetNode(ns: string, label: string, id: string): Promise<Props | null> {
    const res = await this._run(`MATCH (n:${label} {id:$id, ns:$ns}) SET n._lock = coalesce(n._lock, 0) + 1 RETURN n`, {
      id,
      ns,
    });
    const row = res.rows[0];
    return row ? (row.n as Props) : null;
  }

  async lockNodes(ns: string, label: string, ids: readonly string[]): Promise<void> {
    for (let start = 0; start < ids.length; start += 256) {
      const rows = ids.slice(start, start + 256).map((id, ordinal) => ({ id, ordinal }));
      await this._run(
        `UNWIND $rows AS row WITH row ORDER BY row.ordinal MATCH (n:${label} {id:row.id, ns:$ns}) SET n._lock = coalesce(n._lock, 0) + 1`,
        { ns, rows },
      );
    }
  }

  /**
   * Hold each key until commit as an EdgeKey row under its uniqueness constraint, so a writer of one waits.
   *
   * @param ns (string): the namespace.
   * @param keys (readonly string[]): the keys to hold.
   */
  async lockKeys(ns: string, keys: readonly string[]): Promise<void> {
    const held = this.keys.get(ns) ?? new Set<string>();
    const fresh = [...new Set(keys.map((key) => `lock:${contentHash(utf8(key))}`))]
      .filter((id) => !held.has(id))
      .sort();
    const query = `UNWIND $ids AS id MERGE (:${L_EDGE_KEY} {id: id, ns: $ns})`;
    for (let start = 0; start < fresh.length; start += 256) {
      await this._run(query, { ns, ids: fresh.slice(start, start + 256) });
    }
    for (const id of fresh) held.add(id);
    this.keys.set(ns, held);
  }

  /** Delete the rows lockKeys wrote, before the commit, so none is ever stored. */
  async releaseKeys(): Promise<void> {
    for (const [ns, held] of this.keys) {
      await this._run(`MATCH (k:${L_EDGE_KEY}) WHERE k.ns = $ns AND k.id IN $ids DELETE k`, {
        ns,
        ids: [...held].sort(),
      });
    }
  }

  protected async _run(query: string, params?: Record<string, unknown> | null): Promise<CypherResult> {
    try {
      const server = maskUri(this.uri.getSecretValue());
      return await within(
        recordsToResult(this.tx.run(query, toBoltParams(params))),
        this.deadline(),
        server,
        this.onStall,
      );
    } catch (exc) {
      if (exc instanceof SelfGraphError) throw exc;
      throw translateCypherError(exc, this.uri.getSecretValue(), this.database);
    }
  }
}

export class CypherStore extends CypherPrimitives implements GraphStore {
  protected override readonly nodePageMaps = true;
  protected override readonly countedNodeDelete = true;
  protected override readonly maxWriteBytes = MAX_WRITE_BYTES;
  protected readonly driver: Driver;
  protected readonly uri: SecretStr;
  protected readonly database: string | null;
  private readonly hasAuth: boolean;
  private readonly readOnly: boolean;
  private memgraph = false;

  /**
   * A store for the Bolt and openCypher family (Neo4j, Memgraph, and compatible engines).
   *
   * @param uri (string): the Bolt URI, e.g. bolt://localhost:7687.
   * @param options (CypherStoreOptions): auth as [user, password] or a driver token, an optional database, read_only to skip schema setup and backfill in initialize, read_timeout in seconds a call waits for a reply past its own query timeout (30 by default, null waits for ever), and any neo4j-driver config.
   */
  constructor(uri: string, options: CypherStoreOptions = {}) {
    super();
    requireArgStr(new.target.name, "uri", uri);
    checkOptions(new.target.name, options, ["read_only", "read_timeout", ...BOLT_KEYS]);
    const { auth, database, read_only = false, read_timeout = READ_TIMEOUT, ...config } = options;
    this.readTimeout = checkReadTimeout(read_timeout);
    const withQuietNotifications: BoltDriverConfig = {
      notificationFilter: { minimumSeverityLevel: "OFF" },
      ...config,
    };
    this.driver = hiddenDriver(this, uri, auth, withQuietNotifications);
    this.uri = new SecretStr(uri);
    this.database = database ?? null;
    this.hasAuth = Boolean(auth);
    this.readOnly = read_only;
  }

  protected session(): Session {
    this.requireOpen();
    return this.database ? this.driver.session({ database: this.database }) : this.driver.session();
  }

  /**
   * Run one statement in an auto-commit transaction, with the Bolt transaction timeout when one is given.
   *
   * @param query (string): the statement.
   * @param params (Record<string, unknown> | null): its parameters.
   * @param timeout (number | null): seconds the transaction may run, or null for the server default.
   * @return (CypherResult): the rows.
   */
  protected async _run(
    query: string,
    params?: Record<string, unknown> | null,
    timeout: number | null = null,
  ): Promise<CypherResult> {
    const session = this.session();
    let stalled = false;
    try {
      const config = timeout === null ? undefined : { timeout: timeoutMs(timeout) };
      const work = recordsToResult(session.run(query, toBoltParams(params), config));
      return await within(work, this.deadline(timeout), maskUri(this.uri.getSecretValue()), () => {
        stalled = true;
      });
    } catch (exc) {
      if (exc instanceof SelfGraphError) throw exc;
      if (
        timeout !== null &&
        (errorCode(exc).includes("TransactionTimedOut") ||
          errorMessage(exc).toLowerCase().includes("transaction timeout"))
      ) {
        throw cypherTimeoutError(timeout, exc);
      }
      throw await confirmLost(
        translateCypherError(exc, this.uri.getSecretValue(), this.database, this.hasAuth),
        this.driver,
        this.uri.getSecretValue(),
        this.database,
      );
    } finally {
      await settle(session.close(), stalled);
    }
  }

  /**
   * The name and version the server reports, such as Neo4j/5.26.0.
   *
   * @return (Promise<string>): the server agent.
   */
  async _serverVersion(): Promise<string> {
    const uri = this.uri.getSecretValue();
    const session = this.session();
    let stalled = false;
    try {
      const { summary } = await within(session.run("RETURN 1").then(), this.deadline(null), maskUri(uri), () => {
        stalled = true;
      });
      return String(summary.server.agent);
    } catch (exc) {
      throw exc instanceof SelfGraphError ? exc : translateCypherError(exc, uri, this.database);
    } finally {
      await settle(session.close(), stalled);
    }
  }

  override async runCypher(
    query: string,
    params?: Record<string, JsonValue> | null,
    limits: CypherLimits = {},
  ): Promise<CypherResult> {
    return this._run(query, params, limits.timeout ?? null);
  }

  /**
   * List the existing constraints in the engine's own dialect, trying each SHOW form the engines accept.
   *
   * @return (Record<string, unknown>[]): the constraint rows, or [] when the engine cannot list them.
   */
  private async listConstraints(): Promise<Record<string, unknown>[]> {
    for (const query of SHOW_CONSTRAINTS) {
      try {
        const result = await this._run(query);
        this.memgraph =
          query === "SHOW CONSTRAINT INFO" ||
          result.columns.includes("constraint type") ||
          result.rows.some((row) => "constraint type" in row);
        return result.rows;
      } catch (exc) {
        if (exc instanceof TransientError || !(exc instanceof StoreError)) throw exc;
        const cause = exc.cause ?? exc;
        if (boltError(cause, this.uri.getSecretValue(), this.database) !== null) throw exc;
        if (syntaxDetail(cause) === null) throw exc;
      }
    }
    return [];
  }

  /**
   * Report whether the uniqueness constraints are already in place, so initialize can skip the DDL. Constraint DDL needs exclusive access on Memgraph, so a check that keeps conflicting with another client's work means the store is in use and is treated as set up.
   *
   * @return (boolean | null): whether every label has its constraint, or null when the store stays busy.
   */
  private async constraintsExist(): Promise<boolean | null> {
    for (let attempt = 0; attempt < INIT_ATTEMPTS; attempt++) {
      try {
        const present = uniqueLabels(await this.listConstraints());
        return LABELS.every((label) => present.has(label));
      } catch (exc) {
        if (!(exc instanceof TransientError)) throw exc;
        if (attempt < INIT_ATTEMPTS - 1) await sleep(INIT_BASE_DELAY_MS * 2 ** attempt);
      }
    }
    log("skipping constraint setup: the store is busy with another client", "debug");
    return null;
  }

  /** Create constraints, indexes, and missing edge keys; a read-only store checks only that the server answers. */
  async initialize(): Promise<void> {
    this.requireOpen();
    this.memgraph = false;
    if (this.readOnly) {
      await this._run("RETURN 1");
      return;
    }
    const constraintsExist = await this.constraintsExist();
    if (constraintsExist === null) return;
    for (const label of constraintsExist ? [] : LABELS) {
      const query =
        `CREATE CONSTRAINT selfgraph_${label.toLowerCase()}_id IF NOT EXISTS ` +
        `FOR (n:${label}) REQUIRE (n.id, n.ns) IS UNIQUE`;
      for (let attempt = 0; ; attempt++) {
        const session = this.session();
        try {
          await session.run(query);
          break;
        } catch (exc) {
          const err = translateCypherError(exc, this.uri.getSecretValue(), this.database, this.hasAuth);
          if (err instanceof TransientError && attempt < INIT_ATTEMPTS - 1) {
            await sleep(INIT_BASE_DELAY_MS * 2 ** attempt);
            continue;
          }
          if (err instanceof TransientError || boltError(exc, this.uri.getSecretValue(), this.database)) throw err;
          throw constraintError(label, exc);
        } finally {
          await session.close().catch(() => undefined);
        }
      }
    }
    if (this.memgraph) await this.initializeIndexes();
    else for (const query of NEO4J_INDEXES) await this.initializeIndex(query);
    for (let attempt = 0; ; attempt++) {
      try {
        await this.backfillEdgeKeys();
        await this.backfillEntityKeys();
        return;
      } catch (exc) {
        if (!(exc instanceof TransientError) || attempt === INIT_ATTEMPTS - 1) throw exc;
        await sleep(INIT_BASE_DELAY_MS * 2 ** attempt);
      }
    }
  }

  /**
   * Create one Neo4j lookup index, retrying transient conflicts.
   * @param query (string): the index statement.
   * @return (Promise<void>): resolves once the index exists, also when another client created it first.
   */
  private async initializeIndex(query: string): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this._run(query);
        return;
      } catch (exc) {
        if (lostSchemaRace(exc)) return;
        if (!(exc instanceof TransientError) || attempt === INIT_ATTEMPTS - 1) throw exc;
        await sleep(INIT_BASE_DELAY_MS * 2 ** attempt);
      }
    }
  }

  /**
   * Create missing Memgraph node id, evidence target and entity key indexes, retrying exclusive-access conflicts.
   * @return (Promise<void>): resolves after every fixed label has a lookup index.
   */
  private async initializeIndexes(): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        const rows = (await this._run("SHOW INDEX INFO")).rows;
        const indexed = new Set(
          rows
            .filter(
              (row) =>
                typeof row.label === "string" &&
                LABELS.some((label) => label === row.label) &&
                row["index type"] === "label+property" &&
                (typeof row.property === "string" || (Array.isArray(row.property) && row.property.length === 1)),
            )
            .map((row) => `${row.label}:${Array.isArray(row.property) ? row.property[0] : row.property}`),
        );
        const labeled = new Set(
          rows
            .filter(
              (row) =>
                row["index type"] === "label" &&
                typeof row.label === "string" &&
                LABELS.some((label) => label === row.label),
            )
            .map((row) => row.label),
        );
        for (const label of LABELS) {
          if (!labeled.has(label)) await this._run(`CREATE INDEX ON :${label}`);
        }
        const indexes = [...LABELS.map((label) => [label, "id"]), ...LOOKUP_INDEXES];
        for (const [label, prop] of indexes) {
          if (!indexed.has(`${label}:${prop}`)) await this._run(`CREATE INDEX ON :${label}(${prop})`);
        }
        const refreshed = (await this._run("SHOW INDEX INFO")).rows;
        const modern = refreshed.some(
          (row) =>
            row["index type"] === "label+property" &&
            typeof row.label === "string" &&
            LABELS.some((label) => label === row.label) &&
            Array.isArray(row.property) &&
            row.property.length === 1 &&
            row.property[0] === "id",
        );
        if (modern) {
          const versions = (await this._run("SHOW VERSION")).rows;
          const version = versions.length === 1 ? versions[0]?.version : null;
          if (
            version === "3.14.0" &&
            !refreshed.some(
              (row) => row["index type"] === "edge-property" && row.label === null && row.property === "id",
            )
          ) {
            await this._run("CREATE GLOBAL EDGE INDEX ON :(id)");
          }
        }
        return;
      } catch (exc) {
        if (!(exc instanceof TransientError) || attempt === INIT_ATTEMPTS - 1) throw exc;
        await sleep(INIT_BASE_DELAY_MS * 2 ** attempt);
      }
    }
  }

  async transaction<T>(fn: (tx: GraphPrimitives) => Promise<T>): Promise<T> {
    const session = this.session();
    const server = maskUri(this.uri.getSecretValue());
    let stalled = false;
    const onStall = () => {
      stalled = true;
    };
    try {
      const tx = session.beginTransaction();
      let result: T;
      try {
        const writer = new CypherWriter(tx, this.uri, this.database, this.deadline(), onStall);
        result = await fn(writer);
        await writer.releaseKeys();
      } catch (exc) {
        await settle(tx.rollback(), stalled);
        throw await confirmLost(exc, this.driver, this.uri.getSecretValue(), this.database);
      }
      try {
        await within(tx.commit(), this.deadline(), server, onStall);
      } catch (exc) {
        if (exc instanceof SelfGraphError) throw exc;
        const err = translateCypherError(exc, this.uri.getSecretValue(), this.database, this.hasAuth);
        if (err instanceof TransientError && err.code === "connection_lost") {
          throw new StoreError(
            `${err.message}; it dropped during the commit, so the write may already be stored: read it back before running it again`,
            { code: "connection_lost", cause: exc },
          );
        }
        throw err;
      }
      return result;
    } finally {
      await settle(session.close(), stalled);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.driver.close();
  }
}

export class Neo4jStore extends CypherStore {}
