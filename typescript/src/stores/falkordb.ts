import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";

import type { FalkorDB, FalkorDBOptions, Graph, GraphReply, QueryParams } from "falkordb";

import {
  connectionLost,
  connectionReason,
  errorMessage,
  escapeControls,
  missingStore,
  StoreError,
  selfgraphCommand,
  TransientError,
} from "../errors.js";
import { type CypherLimits, cypherTimeoutError, timeoutMs } from "../internal/cypherGuard.js";
import { Lazy } from "../internal/lazy.js";
import { log } from "../internal/log.js";
import { loadOptional } from "../internal/optional.js";
import { pyRepr } from "../internal/py.js";
import { sleep } from "../internal/time.js";
import { LABELS } from "../labels.js";
import { type CypherResult, checkResultDepth, type JsonValue, SecretStr } from "../models.js";
import type { GraphStore } from "../protocols.js";
import { checkOptions, keysOf } from "../validate.js";
import {
  autoCommit,
  CONNECT_TIMEOUT,
  CypherPrimitives,
  checkLease,
  checkReadTimeout,
  graphProperties,
  LOOKUP_INDEXES,
  READ_TIMEOUT,
  WRITE_COUNTER_NAMES,
  within,
} from "./cypherPrimitives.js";

const TRANSIENT_MARKERS = [
  "max pending queries",
  "too many connections",
  "timeout",
  "timed out",
  "busy",
  "deadlock",
  "try again",
];
const EDGE_CREATE = "CREATE (a)-[";
const WRITE_LEASE_MS = 10_000;
const WRITE_WAIT_MS = 5_000;
const RELEASE = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0";
const RENEW =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) end return 0";
const held = new AsyncLocalStorage<{ store: FalkorDBStore; until: number }>();

/**
 * The SelfGraph error for a failed FalkorDB command: TransientError when the server was busy or the connection dropped.
 *
 * @param exc (unknown): the driver error.
 * @param where (string): host:port, for the message.
 * @return (StoreError): the error to throw.
 */
function failure(exc: unknown, where: string): StoreError {
  if (connectionLost(exc)) {
    return new TransientError(`lost the connection to FalkorDB at ${where}: ${connectionReason(exc)}`, {
      cause: exc,
      code: "connection_lost",
    });
  }
  const message = errorMessage(exc);
  if (TRANSIENT_MARKERS.some((k) => message.toLowerCase().includes(k))) {
    return new TransientError(`FalkorDB transient error: ${message}`, { cause: exc, code: "store_busy" });
  }
  return new StoreError(`FalkorDB query failed: ${escapeControls(message)}`, { cause: exc });
}

interface FalkorConnection {
  client: FalkorDB;
  graph: Graph;
}

export interface FalkorDBSocketOptions {
  host?: string | undefined;
  port?: number | undefined;
  tls?: boolean | undefined;
  connectTimeout?: number | undefined;
  [option: string]: unknown;
}

export interface FalkorDBStoreOptions {
  graph?: string | undefined;
  read_only?: boolean | undefined;
  read_timeout?: number | null | undefined;
  username?: string | undefined;
  password?: string | undefined;
  socket?: FalkorDBSocketOptions | undefined;
  name?: string | undefined;
  pingInterval?: number | undefined;
  disableClientInfo?: boolean | undefined;
  clientInfoTag?: string | undefined;
  retryWritesOnConnectionLoss?: boolean | undefined;
}

const OPTION_KEYS = keysOf<FalkorDBStoreOptions>({
  graph: true,
  read_only: true,
  read_timeout: true,
  username: true,
  password: true,
  socket: true,
  name: true,
  pingInterval: true,
  disableClientInfo: true,
  clientInfoTag: true,
  retryWritesOnConnectionLoss: true,
});

function isGraphEntity(value: Record<string, unknown>): boolean {
  return (
    "properties" in value &&
    typeof value.properties === "object" &&
    ("labels" in value || "relationshipType" in value || "sourceId" in value)
  );
}

/**
 * Convert a FalkorDB reply value to plain JSON, keeping an integer beyond Number.MAX_SAFE_INTEGER as a bigint.
 *
 * @param value (unknown): the reply value; integers arrive as bigint.
 * @return (unknown): the plain value.
 */
function toJson(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  if (typeof value === "bigint")
    return value >= Number.MIN_SAFE_INTEGER && value <= Number.MAX_SAFE_INTEGER ? Number(value) : value;
  if (Array.isArray(value)) return value.map(toJson);
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (isGraphEntity(obj)) return toJson(graphProperties(obj.properties as Record<string, unknown>));
    if ("nodes" in obj && ("edges" in obj || "relationships" in obj) && Array.isArray(obj.nodes)) {
      return {
        nodes: (obj.nodes as unknown[]).map(toJson),
        relationships: ((obj.edges ?? obj.relationships) as unknown[]).map(toJson),
      };
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) out[k] = toJson(v);
    return out;
  }
  return value;
}

export class FalkorDBStore extends autoCommit(CypherPrimitives) implements GraphStore {
  override readonly isolatesProcesses = true;
  private readonly host: string;
  private readonly port: number;
  private readonly graphName: string;
  private readonly readOnly: boolean;
  private readonly clientOptions: Record<string, unknown>;
  private readonly password: SecretStr | null;
  private socketError: unknown = null;
  private capUnknown = false;
  private readonly connection = new Lazy<FalkorConnection>(async () => {
    const mod = await loadOptional<{ FalkorDB?: typeof FalkorDB; default?: { FalkorDB?: typeof FalkorDB } }>(
      "falkordb",
      `the 'falkordb' package is required for FalkorDBStore; npm install falkordb, or rerun ${selfgraphCommand()} install`,
      StoreError,
    );
    const Client = (mod.FalkorDB ?? mod.default?.FalkorDB ?? mod.default) as typeof FalkorDB;
    const given = (this.clientOptions.socket ?? {}) as { connectTimeout?: number };
    const socket = {
      host: this.host,
      port: this.port,
      ...given,
      connectTimeout: given.connectTimeout || CONNECT_TIMEOUT * 1000,
    };
    const password = this.password?.getSecretValue();
    const connecting = Client.connect({
      integers: "bigint",
      ...this.clientOptions,
      ...(password == null ? {} : { password }),
      socket,
    } as FalkorDBOptions);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Timeout connecting to server")), socket.connectTimeout);
    });
    let client: FalkorDB;
    try {
      client = await Promise.race([connecting, deadline]);
    } catch (exc) {
      connecting.then(
        (late) => late.close().catch(() => undefined),
        () => undefined,
      );
      throw exc;
    } finally {
      clearTimeout(timer);
    }
    client.on("error", (exc: unknown) => {
      this.socketError = exc;
    });
    return { client, graph: client.selectGraph(this.graphName) };
  });
  private readonly lease = new Lazy<Awaited<FalkorDB["connection"]>>(async () => {
    const redis = (await (await this.connected()).client.connection).duplicate();
    redis.on("error", (exc: unknown) => {
      this.socketError = exc;
    });
    try {
      return await redis.connect();
    } catch (exc) {
      throw failure(exc, `${this.host}:${this.port}`);
    }
  });

  /**
   * A store for FalkorDB over its Redis protocol, auto-committing with no multi-statement transactions.
   *
   * @param host (string): the FalkorDB host.
   * @param port (number): the FalkorDB port.
   * @param options (FalkorDBStoreOptions): the graph name and any extra FalkorDB.connect options.
   */
  constructor(host = "localhost", port = 6379, options: FalkorDBStoreOptions = {}) {
    super();
    checkOptions("FalkorDBStore", options, OPTION_KEYS);
    const { graph = "selfgraph", read_only = false, read_timeout = READ_TIMEOUT, password, ...clientOptions } = options;
    this.readTimeout = checkReadTimeout(read_timeout);
    this.host = host;
    this.port = port;
    this.graphName = graph;
    this.readOnly = read_only;
    this.clientOptions = clientOptions;
    this.password = password == null ? null : new SecretStr(password);
  }

  /**
   * The open connection, connecting on first use.
   *
   * @return (FalkorConnection): the client and its graph.
   */
  private async connected(): Promise<FalkorConnection> {
    this.requireOpen();
    try {
      return await this.connection.get();
    } catch (exc) {
      if (exc instanceof StoreError) throw exc;
      const reason = connectionReason(exc).replace(/^Failed to connect to FalkorDB: /, "");
      throw new StoreError(`failed connecting to FalkorDB at ${this.host}:${this.port}: ${reason}`, {
        cause: exc,
        code: "store_unreachable",
      });
    }
  }

  /**
   * What a running write must hold for this store's writes to join it: its server graph, which has one lease.
   *
   * @return (unknown): a value every store object on the same server graph shares.
   */
  override writeScope(): unknown {
    return `falkordb ${JSON.stringify([this.host, this.port, this.graphName])}`;
  }

  /** Fail when the write lease this store holds has expired or passed to another writer. */
  override requireLease(): void {
    checkLease(held.getStore(), this, `FalkorDB graph ${this.graphName}`);
  }

  /**
   * Hold a Redis lease on the graph for one write, so writers in other processes or store objects wait their turn.
   *
   * @param fn (() => Promise<T>): the write.
   * @return (Promise<T>): its result, once the lease is released.
   */
  override async holdWriters<T>(fn: () => Promise<T>): Promise<T> {
    this.requireOpen();
    const redis = await this.lease.get();
    const send = async (args: string[]): Promise<unknown> => {
      try {
        return await within(redis.sendCommand(args), this.deadline(), `${this.host}:${this.port}`);
      } catch (exc) {
        if (exc instanceof StoreError) throw exc;
        throw failure(exc, `${this.host}:${this.port}`);
      }
    };
    const key = `selfgraph:write-lock:${this.graphName}`;
    const token = randomBytes(16).toString("hex");
    const deadline = Date.now() + WRITE_WAIT_MS;
    let sent = performance.now();
    while ((await send(["SET", key, token, "NX", "PX", String(WRITE_LEASE_MS)])) === null) {
      if (Date.now() >= deadline) {
        throw new TransientError(`FalkorDB graph ${this.graphName} is locked by another writer`, {
          code: "write_conflict",
        });
      }
      await sleep(20);
      sent = performance.now();
    }
    const state = { store: this, until: sent + WRITE_LEASE_MS };
    let renewing = false;
    let stopped = false;
    let pending: Promise<unknown> = Promise.resolve();
    const renew = setInterval(() => {
      if (stopped || renewing || !state.until) return;
      renewing = true;
      const asked = performance.now();
      pending = send(["EVAL", RENEW, "1", key, token, String(WRITE_LEASE_MS)])
        .then(
          (renewed) => {
            if (stopped || performance.now() >= state.until) state.until = 0;
            else state.until = renewed ? asked + WRITE_LEASE_MS : 0;
          },
          () => undefined,
        )
        .finally(() => {
          renewing = false;
        });
    }, WRITE_LEASE_MS / 3);
    renew.unref();
    try {
      return await held.run(state, fn);
    } finally {
      stopped = true;
      clearInterval(renew);
      await within(pending, WRITE_LEASE_MS / 1000, `${this.host}:${this.port}`).catch(() => undefined);
      await send(["EVAL", RELEASE, "1", key, token]).catch(() => undefined);
    }
  }

  /**
   * Run one of SelfGraph's statements, once more when the connection drops before its reply.
   *
   * The statement can have run before the drop. Every one but a plain edge CREATE has the same effect twice. When the
   * server cannot be reached again yet, the drop is raised, so the caller's retry waits for it.
   *
   * @param query (string): the statement.
   * @param params (Record<string, unknown> | null): its parameters.
   * @return (CypherResult): the rows.
   */
  protected async _run(query: string, params?: Record<string, unknown> | null): Promise<CypherResult> {
    try {
      return await this.send(query, params);
    } catch (exc) {
      if (!(exc instanceof TransientError) || exc.code !== "connection_lost" || query.includes(EDGE_CREATE)) throw exc;
      try {
        return await this.send(query, params);
      } catch (again) {
        throw again instanceof StoreError && again.code === "store_unreachable" ? exc : again;
      }
    }
  }

  /**
   * Send one statement, with FalkorDB's per-query timeout when one is given.
   *
   * @param query (string): the statement.
   * @param params (Record<string, unknown> | null): its parameters.
   * @param timeout (number | null): seconds it may run, or null for the server default.
   * @return (CypherResult): the rows.
   */
  private async send(
    query: string,
    params?: Record<string, unknown> | null,
    timeout: number | null = null,
  ): Promise<CypherResult> {
    this.requireLease();
    const { client, graph } = await this.connected();
    const run = this.readOnly ? graph.roQuery.bind(graph) : graph.query.bind(graph);
    let res: GraphReply<Record<string, unknown>>;
    try {
      const work = run<Record<string, unknown>>(query, {
        params: (params ?? {}) as QueryParams,
        ...(timeout === null ? {} : { TIMEOUT: timeoutMs(timeout) }),
      });
      res = await within(work, this.deadline(timeout), `${this.host}:${this.port}`);
    } catch (exc) {
      if (exc instanceof StoreError) throw exc;
      if (!connectionLost(exc) && this.socketError !== null && !(await client.connection).isReady) {
        throw new StoreError(
          `failed connecting to FalkorDB at ${this.host}:${this.port}: ${connectionReason(this.socketError)}`,
          { cause: this.socketError, code: "store_unreachable" },
        );
      }
      if (timeout !== null && errorMessage(exc).toLowerCase().includes("timed out"))
        throw cypherTimeoutError(timeout, exc);
      throw failure(exc, `${this.host}:${this.port}`);
    }
    this.socketError = null;
    const columns = res.headers ?? [];
    const rows = (res.data ?? []).map((row) => {
      const out: Record<string, JsonValue> = {};
      for (const col of columns) out[col] = toJson(row[col]) as JsonValue;
      return out;
    });
    const counters: Record<string, number> = {};
    for (const [js, py] of WRITE_COUNTER_NAMES) {
      const v = Math.trunc(Number(res.stats?.[js] ?? 0));
      if (v) counters[py] = v;
    }
    checkResultDepth(rows);
    return { columns, rows, counters, warnings: [] };
  }

  /**
   * Run one raw statement with FalkorDB's per-query timeout, throwing when the server's result cap cut it short.
   *
   * @param query (string): the statement.
   * @param params (Record<string, JsonValue> | null): its parameters.
   * @param limits (CypherLimits): the timeout, and the row cap the graph checks on the result.
   * @return (CypherResult): the rows.
   */
  override async runCypher(
    query: string,
    params?: Record<string, JsonValue> | null,
    limits: CypherLimits = {},
  ): Promise<CypherResult> {
    const result = await this.send(query, params, limits.timeout ?? null);
    const rows = result.rows.length;
    if (rows && (limits.max_rows == null || rows <= limits.max_rows)) {
      const cap = await this.resultsetSize();
      if (cap !== null && cap >= 0 && cap <= rows) {
        throw new StoreError(
          `run_cypher stopped the query at the FalkorDB server's RESULTSET_SIZE cap of ${cap} rows, ` +
            "which drops any rows past it",
          { code: "cypher_run_limit" },
        );
      }
    }
    return result;
  }

  /**
   * Read the server's RESULTSET_SIZE, the most rows FalkorDB returns for one query, warning once when it cannot.
   *
   * @return (number | null): the cap, negative when unlimited, or null when the server does not say.
   */
  private async resultsetSize(): Promise<number | null> {
    try {
      const { client } = await this.connection.get();
      const reply = await within(client.configGet("RESULTSET_SIZE"), this.deadline(), `${this.host}:${this.port}`);
      const cap = Number(reply[1]);
      if (!Number.isInteger(cap)) throw new Error("the reply holds no number");
      return cap;
    } catch (exc) {
      if (!this.capUnknown) {
        this.capUnknown = true;
        log(
          `could not read RESULTSET_SIZE from FalkorDB at ${this.host}:${this.port}, so run_cypher cannot tell when ` +
            `the server cuts a result short: ${escapeControls(connectionReason(exc))}`,
        );
      }
      return null;
    }
  }

  /** Create the graph key and the id and evidence target indexes, then backfill missing edge keys; a read-only store only checks that the graph exists. */
  async initialize(): Promise<void> {
    if (this.readOnly) {
      const { client } = await this.connected();
      let graphs: string[];
      try {
        graphs = await client.list();
      } catch (exc) {
        throw failure(exc, `${this.host}:${this.port}`);
      }
      if (!graphs.includes(this.graphName)) {
        throw missingStore(`FalkorDB has no graph ${pyRepr(this.graphName)}`, "database");
      }
      return;
    }
    await this._run("CREATE (n:_SgInit) DELETE n");
    for (const [label, prop] of [...LABELS.map((label) => [label, "id"]), ...LOOKUP_INDEXES]) {
      try {
        await this._run(`CREATE INDEX ON :${label}(${prop})`);
      } catch (exc) {
        if (
          !(exc instanceof StoreError) ||
          exc.message !== `FalkorDB query failed: Attribute '${prop}' is already indexed`
        ) {
          throw exc;
        }
      }
    }
    await this.backfillEdgeKeys();
    await this.backfillEntityKeys();
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.lease.release((redis) => redis.close());
    await this.connection.release((connection) => connection.client.close());
  }
}
