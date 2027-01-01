import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";

import {
  connectionReason,
  type ErrorCode,
  escapeControls,
  maskUri,
  StoreError,
  settingHint,
  TransientError,
  ValidationError,
} from "../errors.js";
import type { CypherLimits } from "../internal/cypherGuard.js";
import { pyRepr } from "../internal/py.js";
import { sleep } from "../internal/time.js";
import { L_ENTITY_KEY, LABELS } from "../labels.js";
import { type CypherResult, checkResultDepth, type JsonValue, SecretStr } from "../models.js";
import type { GraphStore } from "../protocols.js";
import { checkOptions, keysOf } from "../validate.js";
import {
  autoCommit,
  CypherPrimitives,
  checkLease,
  ENTITY_KEYS_DONE,
  graphProperties,
  LOOKUP_INDEXES,
  within,
} from "./cypherPrimitives.js";

export const CLOUD_URI = "https://api.hydradb.com";
const MAX_BODY_BYTES = 256 * 1024;
const SPLIT_PARAMS = ["rows", "ids", "keys"];
const REPLY_SECONDS = 60;
const LOST_CODES = ["UND_ERR_SOCKET", "ECONNRESET", "EPIPE"];
const WRITE_LEASE_MS = 30_000;
const WRITE_WAIT_MS = 10_000;
const LEASE_TAKE =
  "MERGE (l:_SgLease {id: 'write'}) WITH l WHERE coalesce(l.until, 0) < timestamp() " +
  "SET l.holder = $holder, l.until = timestamp() + $term RETURN l.holder AS holder";
const LEASE_HELD = "MATCH (l:_SgLease {id: 'write'}) WHERE l.holder = $holder SET ";
const LEASE_RENEW = `${LEASE_HELD}l.until = timestamp() + $term RETURN l.holder AS holder`;
const LEASE_FREE = `${LEASE_HELD}l.holder = '', l.until = 0`;
const ERROR_CODES: Record<number, ErrorCode> = {
  401: "store_auth_failed",
  402: "plan_limit",
  403: "store_auth_failed",
  404: "database_not_found",
  413: "write_too_large",
};
const held = new AsyncLocalStorage<{ store: HydraDBCloudStore; until: number }>();

export interface HydraDBCloudStoreOptions {
  api_key: string;
  collection?: string | undefined;
  uri?: string | undefined;
}

const OPTION_KEYS = keysOf<HydraDBCloudStoreOptions>({ api_key: true, collection: true, uri: true });

/**
 * The query endpoint of an API address, which carries an API key and so must be https unless it is this machine.
 *
 * @param uri (string): the address.
 * @return (string): the endpoint URL.
 */
function endpoint(uri: string): string {
  const [scheme, rest = ""] = uri.split("://", 2);
  const local = scheme === "http" && ["localhost", "127.0.0.1"].includes(rest.split(/[:/]/)[0]!);
  if (/^$|^\/|[@?#\\\s]/.test(rest) || !(scheme === "https" || local)) {
    throw new ValidationError(
      `invalid HydraDB address ${pyRepr(maskUri(uri))}: the 'hydradb-cloud' store expects an https:// URL with no ` +
        "credentials or query, or http:// on localhost",
      { code: "invalid_setting", field: "uri" },
    );
  }
  while (uri.endsWith("/")) uri = uri.slice(0, -1);
  return `${uri}/byog/query`;
}

export class HydraDBCloudStore extends autoCommit(CypherPrimitives) implements GraphStore {
  override readonly isolatesProcesses = true;
  readonly parallelReads = 4;
  protected override readonly nodePageMaps = true;
  protected override readonly propertyMaps = true;
  readonly uri: string;
  private readonly url: string;
  private readonly apiKey: SecretStr;
  private readonly target: { database: string; collection: string };

  /**
   * A store for a hosted HydraDB database, which takes Cypher over HTTPS.
   *
   * @param database (string): the HydraDB database, which must exist.
   * @param options (HydraDBCloudStoreOptions): the API key, and the collection and API address to use.
   */
  constructor(database: string, options: HydraDBCloudStoreOptions) {
    super();
    checkOptions("HydraDBCloudStore", options, OPTION_KEYS);
    const { api_key, collection = "selfgraph", uri = CLOUD_URI } = options;
    for (const [name, key, value] of [
      ["database name", "database", database ?? ""],
      ["API key", "auth", api_key ?? ""],
    ] as const) {
      if (!/^[ -~]+$/.test(value)) {
        throw new ValidationError(`the 'hydradb-cloud' store needs a HydraDB ${name}; pass ${settingHint(key)}`, {
          code: "invalid_setting",
          field: key,
        });
      }
    }
    this.url = endpoint(uri);
    this.uri = uri;
    this.apiKey = new SecretStr(api_key);
    this.target = { database, collection };
  }

  /**
   * Send one query request and read its reply.
   *
   * @param body (Buffer): the JSON body.
   * @return ({ status: number; text: string }): the HTTP status and the reply body.
   */
  private async post(body: Buffer): Promise<{ status: number; text: string }> {
    try {
      const response = await fetch(this.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey.getSecretValue()}`,
          "Content-Type": "application/json",
          "User-Agent": "selfgraph",
        },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(REPLY_SECONDS * 1000),
      });
      return { status: response.status, text: await response.text() };
    } catch (exc) {
      const { name, cause } = exc as Error & { cause?: { code?: string } };
      if (name === "TimeoutError") {
        throw new StoreError(`HydraDB at ${this.uri} sent no reply within ${REPLY_SECONDS} seconds`, {
          cause: exc,
          code: "store_unreachable",
        });
      }
      const reason = connectionReason(cause ?? exc);
      if (LOST_CODES.includes(cause?.code ?? "")) {
        throw new TransientError(`lost the connection to HydraDB at ${this.uri}: ${reason}`, {
          cause: exc,
          code: "connection_lost",
        });
      }
      throw new StoreError(`failed connecting to HydraDB at ${this.uri}: ${reason}`, {
        cause: exc,
        code: "store_unreachable",
      });
    }
  }

  /**
   * Encode one query request.
   *
   * @param query (string): the statement.
   * @param params (Record<string, unknown> | null | undefined): its parameters.
   * @return (Buffer): the JSON body.
   */
  private encode(query: string, params?: Record<string, unknown> | null): Buffer {
    return Buffer.from(JSON.stringify({ ...this.target, query, params: params ?? {} }));
  }

  /**
   * Send one encoded request and map its reply or its error.
   *
   * @param body (Buffer): the JSON body.
   * @param managed (boolean): true for SelfGraph's own statements, whose node and edge maps drop internal properties.
   * @return (CypherResult): the rows; the API reports no write counters and no column order.
   */
  private async send(body: Buffer, managed = true): Promise<CypherResult> {
    this.requireOpen();
    const { status, text } = await this.post(body);
    let reply: { data?: unknown; detail?: unknown } | null = null;
    try {
      reply = JSON.parse(text);
    } catch {}
    if (status === 200 && Array.isArray(reply?.data)) {
      let rows = reply.data as Record<string, JsonValue>[];
      checkResultDepth(rows);
      if (managed) {
        const plain = (v: JsonValue) =>
          v && typeof v === "object" && !Array.isArray(v)
            ? (graphProperties(v as Record<string, unknown>) as JsonValue)
            : v;
        rows = rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, plain(v)])));
      }
      return { columns: Object.keys(rows[0] ?? {}), rows, counters: {}, warnings: [] };
    }
    const detail = reply?.detail as { message?: unknown } | string | null | undefined;
    const message = typeof detail === "object" ? detail?.message : detail;
    const shown = typeof message === "string" ? message.replaceAll(this.apiKey.getSecretValue(), "***") : message;
    const reason = typeof shown === "string" ? escapeControls(shown) : "no reason given";
    const said = `HydraDB at ${this.uri} answered HTTP ${status}: ${reason}`;
    if (status === 429 || status >= 500) throw new TransientError(said, { code: "store_busy" });
    const over = status === 400 && reason.includes("execution time budget");
    throw new StoreError(said, { code: over ? "cypher_run_limit" : (ERROR_CODES[status] ?? "query_failed") });
  }

  /**
   * Run one of SelfGraph's statements, splitting its rows or ids over several requests when they do not fit one.
   *
   * @param query (string): the statement.
   * @param params (Record<string, unknown> | null): its parameters.
   * @return (CypherResult): the rows of every request.
   */
  protected async _run(query: string, params?: Record<string, unknown> | null): Promise<CypherResult> {
    this.requireLease();
    const body = this.encode(query, params);
    const key = SPLIT_PARAMS.find((name) => ((params?.[name] as unknown[] | undefined)?.length ?? 0) > 1);
    if (body.length <= MAX_BODY_BYTES || key === undefined) return this.send(body);
    const items = params![key] as unknown[];
    const half = Math.floor(items.length / 2);
    const first = await this._run(query, { ...params, [key]: items.slice(0, half) });
    const second = await this._run(query, { ...params, [key]: items.slice(half) });
    return { ...first, rows: [...first.rows, ...second.rows] };
  }

  /**
   * Run one raw statement in one request, never split, under the time budget the API sets.
   *
   * @param query (string): the statement.
   * @param params (Record<string, JsonValue> | null): its parameters.
   * @param _limits (CypherLimits): the timeout, which the API does not take, and the row cap the graph checks.
   * @return (CypherResult): the rows.
   */
  override async runCypher(
    query: string,
    params?: Record<string, JsonValue> | null,
    _limits: CypherLimits = {},
  ): Promise<CypherResult> {
    this.requireLease();
    return this.send(this.encode(query, params), false);
  }

  /**
   * What a running write must hold for this store's writes to join it: its server graph, which has one lease.
   *
   * @return (unknown): a value every store object on the same server graph shares.
   */
  override writeScope(): unknown {
    return `hydradb-cloud ${JSON.stringify([this.uri, this.target])}`;
  }

  /** Fail when the write lease this store holds has expired or passed to another writer. */
  override requireLease(): void {
    checkLease(held.getStore(), this, `HydraDB database ${this.target.database}`);
  }

  /**
   * Hold the collection's write lease for one write, so writers on other machines or stores wait their turn.
   *
   * @param fn (() => Promise<T>): the write.
   * @return (Promise<T>): its result, once the lease is released.
   */
  override async holdWriters<T>(fn: () => Promise<T>): Promise<T> {
    const lease = { holder: randomBytes(16).toString("hex"), term: WRITE_LEASE_MS };
    const deadline = Date.now() + WRITE_WAIT_MS;
    let sent = performance.now();
    for (let pause = 100; !(await this._run(LEASE_TAKE, lease)).rows.length; pause = Math.min(pause * 2, 1000)) {
      if (Date.now() >= deadline) {
        throw new TransientError(`HydraDB database ${this.target.database} is locked by another writer`, {
          code: "write_conflict",
        });
      }
      await sleep(pause);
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
      pending = this.send(this.encode(LEASE_RENEW, lease))
        .then(
          (res) => {
            if (stopped || !res.rows.length || performance.now() >= state.until) state.until = 0;
            else state.until = asked + WRITE_LEASE_MS;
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
      await within(pending, WRITE_LEASE_MS / 1000, maskUri(this.uri)).catch(() => undefined);
      await this.send(this.encode(LEASE_FREE, lease)).catch(() => undefined);
    }
  }

  /**
   * Create the id, evidence target and entity key indexes and backfill missing keys once; later opens only read the
   * marker the last backfill writes.
   */
  async initialize(): Promise<void> {
    if (await this.nodeExists(ENTITY_KEYS_DONE.ns, L_ENTITY_KEY, ENTITY_KEYS_DONE.id)) return;
    for (const [label, prop] of [...LABELS.map((label) => [label, "id"] as const), ...LOOKUP_INDEXES]) {
      try {
        await this._run(`CREATE INDEX FOR (n:${label}) ON (n.${prop})`);
      } catch (exc) {
        if (!(exc instanceof StoreError) || !exc.message.includes("already indexed")) throw exc;
      }
    }
    await this.backfillEdgeKeys();
    await this.backfillEntityKeys();
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}
