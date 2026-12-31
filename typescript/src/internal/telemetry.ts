import { AsyncLocalStorage } from "node:async_hooks";
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { version } from "../../package.json";
import { HINTS, SelfGraphError, ValidationError } from "../errors.js";
import { KNOWN_PROVIDERS } from "../models.js";

export const SCHEMA_VERSION = 2;
export const DEFAULT_URL = "https://telemetry.hydradb.com/v1/selfgraph-usage";
export const NOTICE =
  "SelfGraph sends anonymous usage counts to HydraDB: which operations run, how long they take, and error codes, " +
  "never graph data, queries or text. Turn it off with SELFGRAPH_TELEMETRY=false or DO_NOT_TRACK=1. " +
  "Details: https://github.com/hydra-db/selfgraph/blob/main/docs/telemetry.md";
const SENDER = `
const [url, body] = process.argv.slice(-2);
const { request } = require(url.startsWith("https:") ? "node:https" : "node:http");
const send = (left) => {
  const retry = () => left > 1 && send(left - 1);
  const req = request(url, {
    method: "POST",
    agent: false,
    signal: AbortSignal.timeout(3000),
    headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
  }, (res) => {
    res.destroy();
    const status = res.statusCode ?? 0;
    if (!((status >= 200 && status < 300) || (status !== 0 && status !== 429 && status < 500))) retry();
  });
  req.on("error", retry);
  req.end(body);
};
send(2);
`;
export const OPERATIONS = new Set([
  "check_answerable",
  "check_citations",
  "code.change_impact",
  "code.commits",
  "code.endpoints",
  "code.impact",
  "code.index",
  "code.unused",
  "decisions.correct",
  "decisions.create",
  "decisions.delete",
  "decisions.get",
  "decisions.list",
  "decisions.update",
  "diff",
  "drop_namespace",
  "entities.count",
  "entities.create",
  "entities.delete",
  "entities.delete_many",
  "entities.evidence",
  "entities.find",
  "entities.get",
  "entities.get_many",
  "entities.list",
  "entities.merge",
  "entities.merges",
  "entities.retype",
  "entities.unmerge",
  "entities.update",
  "entities.update_many",
  "export_facts",
  "export_obsidian",
  "export_snapshot",
  "find_path",
  "import_snapshot",
  "insert.extract",
  "insert.facts",
  "insert.sync",
  "insert.text",
  "insert.waiting",
  "maintenance.decay",
  "maintenance.dedupe_relations",
  "maintenance.duplicate_entities",
  "maintenance.migrate_attributes",
  "maintenance.prune",
  "maintenance.rename_type",
  "namespaces",
  "neighbors",
  "preferences.correct",
  "preferences.create",
  "preferences.delete",
  "preferences.get",
  "preferences.list",
  "preferences.update",
  "preferences.versions",
  "query",
  "readiness",
  "relations.certify",
  "relations.correct",
  "relations.count",
  "relations.create",
  "relations.delete",
  "relations.delete_many",
  "relations.end",
  "relations.evidence",
  "relations.get",
  "relations.list",
  "relations.uncertify",
  "relations.update",
  "relations.update_many",
  "relations.versions",
  "retrieve",
  "run_cypher",
  "search",
  "sources.check_quotes",
  "sources.erase",
  "sources.get",
  "sources.list",
  "sources.retire",
  "suggest_schema",
]);
export const RESULTS: Record<string, string> = {
  retrieve: "subgraph.entities",
  search: "hits",
  neighbors: "neighbors",
  find_path: "steps",
  query: "rows",
  run_cypher: "rows",
  namespaces: "",
  "entities.find": "",
  "entities.list": "items",
  "relations.list": "items",
  "preferences.list": "items",
  "decisions.list": "items",
  "sources.list": "items",
};
export const STORES: Record<string, string> = {
  Neo4jStore: "neo4j",
  CypherStore: "cypher",
  FalkorDBStore: "falkordb",
  LocalHydraDBStore: "hydradb_local",
  HydraDBStore: "hydradb",
  LadybugStore: "ladybug",
  KuzuStore: "kuzu",
  SQLiteStore: "sqlite",
  PgHydraDBStore: "pg_hydradb",
};
export const LLM_PROVIDERS = new Set(KNOWN_PROVIDERS);
export const LLM_TASKS = new Set(["extraction", "resolution", "contradiction"]);
export const ENTRYPOINTS = new Set(["api", "cli", "mcp"]);
export const MAX_ERRORS = 64;
export const MAX_TOOLS = 128;
const OFF = new Set(["", "0", "false", "no", "off"]);
const ON = new Set(["1", "true", "yes", "on"]);
const STARTED_MS = Date.now();
const STARTED = performance.now();
const RUN_ID = randomBytes(16).toString("hex");
const active = new AsyncLocalStorage<UsageReporter>();
export const state: { entrypoint: string; identity: string | null } = { entrypoint: "api", identity: null };

export interface MeasuredGraph {
  readonly namespace: string;
  readonly store: unknown;
  readonly schema: { entities: unknown[]; relations: unknown[] } | null;
  readonly tiers: { llm: unknown };
  telemetry: UsageReporter | null;
}

/** Record whether the SDK runs under the API, the CLI or the MCP server. @param name (string): one of ENTRYPOINTS. */
export function setEntrypoint(name: string): void {
  if (ENTRYPOINTS.has(name)) state.entrypoint = name;
}

/**
 * Decide whether usage reports are sent: on unless turned off by the setting or the environment.
 *
 * @param setting (boolean | null | undefined): the telemetry option, null to follow SELFGRAPH_TELEMETRY.
 * @return (boolean): false when DO_NOT_TRACK is set, the setting is off, or SELFGRAPH_TELEMETRY is not a yes word.
 */
export function telemetryEnabled(setting: boolean | null | undefined): boolean {
  if (!OFF.has((process.env.DO_NOT_TRACK ?? "").trim().toLowerCase())) return false;
  if (setting == null) {
    const env = process.env.SELFGRAPH_TELEMETRY;
    return env === undefined || ON.has(env.trim().toLowerCase());
  }
  if (typeof setting !== "boolean")
    throw new ValidationError("telemetry must be true or false", { field: "telemetry" });
  return setting;
}

/** Check telemetry consent and destination, which defaults to HydraDB. @return (string | null): destination. */
export function telemetryUrl(enabled: boolean, given: string | null | undefined): string | null {
  if (typeof enabled !== "boolean")
    throw new ValidationError("telemetry must be true or false", { field: "telemetry" });
  if (!enabled) return null;
  const url = given ?? DEFAULT_URL;
  try {
    const parsed = new URL(url ?? "");
    if (
      typeof url === "string" &&
      /^[!-~]+$/.test(url) &&
      !parsed.hostname.endsWith(".invalid") &&
      parsed.port !== "0" &&
      !(parsed.username || parsed.password || parsed.search || parsed.hash) &&
      (parsed.protocol === "https:" ||
        (parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)))
    )
      return url;
  } catch {}
  throw new ValidationError(
    "telemetry_url must be an HTTPS receiver URL without credentials, query or fragment (HTTP is allowed on loopback)",
    { field: "telemetry_url" },
  );
}

/**
 * Read or create the install id in ~/.selfgraph/telemetry.json, printing the notice on first use.
 *
 * @return (string): 32 hex digits, persisted when the file is writable, else random for this process.
 */
function identity(): string {
  if (state.identity !== null) return state.identity;
  let home = "";
  try {
    home = homedir();
  } catch {}
  const path = join(home, ".selfgraph", "telemetry.json");
  let stored: Record<string, unknown> = {};
  try {
    if (!isAbsolute(path)) throw new Error("no home directory");
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) stored = parsed as typeof stored;
  } catch {}
  const known = typeof stored.install_id === "string" && /^[0-9a-f]{32}$/.test(stored.install_id);
  const installId = known ? (stored.install_id as string) : randomBytes(16).toString("hex");
  const noticed = stored.notice_shown === true;
  if (!noticed) process.stderr.write(`${NOTICE}\n`);
  if (isAbsolute(path) && (!noticed || !known)) {
    try {
      mkdirSync(dirname(path), { recursive: true });
      const partial = `${path.slice(0, -".json".length)}.${process.pid}.tmp`;
      writeFileSync(partial, JSON.stringify({ install_id: installId, notice_shown: true }));
      renameSync(partial, path);
    } catch {}
  }
  state.identity = installId;
  return installId;
}

/** Index of the bucket a value falls in. @return (number): how many bounds the value reaches. */
function bucket(value: number, bounds: number[]): number {
  return bounds.filter((bound) => value >= bound).length;
}

/** Count the list at a dotted property path of a result. @return (number | null): its length, or null. */
function size(result: unknown, path: string): number | null {
  let value = result;
  for (const part of path.split(".").filter(Boolean))
    value = value !== null && typeof value === "object" ? (value as Record<string, unknown>)[part] : undefined;
  return Array.isArray(value) ? value.length : null;
}

/** Whether an environment variable is set to a yes value. @return (boolean): set and not 0, false, no or off. */
function flag(name: string): boolean {
  return !OFF.has((process.env[name] ?? "").trim().toLowerCase());
}

/**
 * Run an operation, counting it in its graph's usage report when the graph reports.
 *
 * @param graph (MeasuredGraph): the graph it runs on.
 * @param name (string): the operation, one of OPERATIONS.
 * @param run (() => Promise<T>): the call.
 * @return (T): the call's result.
 */
export function measured<T>(graph: MeasuredGraph, name: string, run: () => Promise<T>): Promise<T> {
  return graph.telemetry ? graph.telemetry.measure(name, graph, run) : run();
}

/**
 * Count each operation method of a class in its graph's usage report, by prefix.method in snake case.
 *
 * @param cls ({ prototype: object }): the class whose instances hold the graph as graph.
 * @param prefix (string): the namespace of its operations, or empty for the graph itself.
 */
export function countMethods(cls: { prototype: object }, prefix: string): void {
  const proto = cls.prototype as Record<string, unknown>;
  for (const name of Object.getOwnPropertyNames(proto)) {
    const op = `${prefix ? `${prefix}.` : ""}${name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)}`;
    const fn = Object.getOwnPropertyDescriptor(proto, name)?.value;
    if (!OPERATIONS.has(op) || typeof fn !== "function") continue;
    const wrapped = function (this: { graph: MeasuredGraph }, ...args: unknown[]) {
      return measured(this.graph, op, () => fn.apply(this, args));
    };
    Object.defineProperty(wrapped, "name", { value: name });
    proto[name] = wrapped;
  }
}

/**
 * Count one LLM call and whether it failed against the operation running it.
 *
 * @param task (unknown): the LLM task, one of LLM_TASKS.
 * @param run (() => Promise<T>): the call.
 * @return (T): the call's result.
 */
export async function countLlm<T>(task: unknown, run: () => Promise<T>): Promise<T> {
  const reporter = active.getStore();
  if (reporter === undefined || typeof task !== "string" || !LLM_TASKS.has(task)) return run();
  try {
    const result = await run();
    reporter.countLlm(task, false);
    return result;
  } catch (exc) {
    reporter.countLlm(task, true);
    throw exc;
  }
}

export class UsageReporter {
  graph: MeasuredGraph | null = null;
  operations: Record<string, number[]> = {};
  results: Record<string, number[]> = {};
  errors: Record<string, Record<string, number>> = {};
  mcpTools: Record<string, number> = {};
  llm: Record<string, number[]> = {};
  namespaces = new Set<string>();
  private periodStart = Date.now();
  private readonly first: { success: number | null; failure: number | null } = { success: null, failure: null };
  private timer: ReturnType<typeof setInterval> | null = null;
  private sending: Promise<void> | null = null;
  private closed = false;

  constructor(private readonly url: string) {}

  /** Start a new period's counters. */
  private reset(): void {
    this.operations = {};
    this.results = {};
    this.errors = {};
    this.mcpTools = {};
    this.llm = {};
    this.namespaces = new Set();
  }

  /** Load the install id and start the periodic sender on first use. */
  private start(): void {
    if (this.timer !== null) return;
    identity();
    this.timer = setInterval(() => {
      void this.flush("interval");
    }, 60_000).unref();
  }

  /**
   * Count an operation's latency, result size and error code, never its input or result.
   *
   * @param name (string): the operation.
   * @param graph (MeasuredGraph): the graph it runs on, for the namespace and setup fields.
   * @param run (() => Promise<T>): the call.
   * @return (T): the call's result, unchanged.
   */
  async measure<T>(name: string, graph: MeasuredGraph, run: () => Promise<T>): Promise<T> {
    if (this.closed || !OPERATIONS.has(name) || active.getStore() !== undefined) return run();
    this.start();
    this.graph = graph;
    const started = performance.now();
    let outcome: "success" | "failure" = "failure";
    try {
      const result = await active.run(this, run);
      outcome = "success";
      const counted = name in RESULTS ? size(result, RESULTS[name]!) : null;
      if (counted !== null && !this.closed) {
        this.results[name] ??= [0, 0, 0, 0];
        this.results[name]![bucket(counted, [1, 10, 100])]! += 1;
      }
      return result;
    } catch (exc) {
      const code =
        exc instanceof SelfGraphError && typeof exc.code === "string" && Object.hasOwn(HINTS, exc.code)
          ? exc.code
          : "internal_error";
      const codes = this.errors[name] ?? {};
      const total = Object.values(this.errors).reduce((sum, item) => sum + Object.keys(item).length, 0);
      if (code in codes || total < MAX_ERRORS) {
        codes[code] = (codes[code] ?? 0) + 1;
        this.errors[name] = codes;
      }
      throw exc;
    } finally {
      if (!this.closed) {
        this.operations[name] ??= [0, 0, 0, 0];
        this.operations[name]![bucket(performance.now() - started, [10, 100, 1000])]! += 1;
        if (this.namespaces.size < 10_000) this.namespaces.add(graph.namespace);
        this.first[outcome] ??= Math.floor(performance.now() - STARTED);
      }
    }
  }

  /** Count one MCP tool call by its fixed tool name. @param name (string): the tool. */
  countTool(name: string): void {
    if (this.closed) return;
    this.start();
    if (name in this.mcpTools || Object.keys(this.mcpTools).length < MAX_TOOLS)
      this.mcpTools[name] = (this.mcpTools[name] ?? 0) + 1;
  }

  /** Add a finished LLM call to the current period. @param task (string): the task. @param failed (boolean): whether it threw. */
  countLlm(task: string, failed: boolean): void {
    this.llm[task] ??= [0, 0];
    this.llm[task]![0]! += 1;
    this.llm[task]![1]! += Number(failed);
  }

  /** Describe the graph's setup with fixed vocabularies only. @return (Record<string, unknown>): the setup fields. */
  setup(): Record<string, unknown> {
    const graph = this.graph;
    let store = "other";
    for (
      let proto = graph?.store ? Object.getPrototypeOf(graph.store) : null;
      proto;
      proto = Object.getPrototypeOf(proto)
    ) {
      const name = (proto as { constructor?: { name?: string } }).constructor?.name ?? "";
      if (Object.hasOwn(STORES, name)) {
        store = STORES[name]!;
        break;
      }
    }
    const llm = graph?.tiers.llm ?? null;
    const given = (llm as { source?: { config?: { provider?: unknown } } } | null)?.source?.config?.provider;
    const provider = typeof given === "string" ? given.toLowerCase() : null;
    const schema = graph?.schema ?? null;
    return {
      store,
      llm_provider: llm === null ? "none" : provider !== null && LLM_PROVIDERS.has(provider) ? provider : "other",
      has_schema: schema !== null,
      entity_types: schema === null ? 0 : schema.entities.length,
      relation_types: schema === null ? 0 : schema.relations.length,
    };
  }

  /**
   * Take this period's counters as one report.
   *
   * @param reason (string): interval or shutdown.
   * @return (string | null): the JSON report, or null without activity.
   */
  payload(reason: string): string | null {
    if (!Object.keys(this.operations).length && !Object.keys(this.mcpTools).length) return null;
    const sent = Date.now();
    const [major, minor] = process.versions.node.split(".");
    const report = JSON.stringify({
      schema_version: SCHEMA_VERSION,
      report_id: randomBytes(16).toString("hex"),
      install_id: identity(),
      run_id: RUN_ID,
      reason,
      sent_at_unix_ms: sent,
      period_start_unix_ms: this.periodStart,
      process_started_unix_ms: STARTED_MS,
      sdk: "typescript",
      version,
      os: ["linux", "darwin", "win32"].includes(process.platform) ? process.platform : "other",
      arch: ["x64", "arm64"].includes(process.arch) ? process.arch : "other",
      runtime: `${major}.${minor}`,
      entrypoint: state.entrypoint,
      ci: flag("CI"),
      ...this.setup(),
      namespaces: this.namespaces.size,
      operations: this.operations,
      results: this.results,
      errors: this.errors,
      mcp_tools: this.mcpTools,
      llm: this.llm,
      first_success_after_start_ms: this.first.success,
      first_failure_after_start_ms: this.first.failure,
    });
    this.reset();
    this.periodStart = sent;
    return report;
  }

  /** POST without redirects and stop after 3 s. @return (number): status or zero on failure. */
  private post(payload: string): Promise<number> {
    return new Promise((resolve) => {
      const request = new URL(this.url).protocol === "https:" ? httpsRequest : httpRequest;
      const req = request(
        this.url,
        {
          method: "POST",
          agent: false,
          signal: AbortSignal.timeout(3000),
          headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) },
        },
        (res) => {
          res.destroy();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", () => resolve(0));
      req.end(payload);
    });
  }

  /** Deliver one report with at most two attempts. @return (void): best-effort delivery. */
  private async deliver(payload: string): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const status = await this.post(payload);
      if ((status >= 200 && status < 300) || (status !== 0 && status !== 429 && status < 500)) return;
    }
  }

  /** Send this period's report while keeping at most one request in flight. @return (void): delivery complete. */
  private async flush(reason: string): Promise<void> {
    if (this.sending !== null) return this.sending;
    const payload = this.payload(reason);
    if (payload === null) return;
    this.sending = this.deliver(payload).catch(() => {});
    await this.sending;
    this.sending = null;
  }

  /** Stop collection and hand the final report to a detached sender. @return (void): reporter stopped. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.timer !== null) clearInterval(this.timer);
    const payload = this.payload("shutdown");
    if (payload === null || (await this.handOff(payload)) !== null) return;
    const flushed = (async () => {
      await this.sending;
      await this.deliver(payload).catch(() => {});
    })();
    await Promise.race([flushed, new Promise((resolve) => setTimeout(resolve, 3000).unref())]);
  }

  /**
   * Send the final report from a detached process so close does not wait on the network.
   *
   * @param payload (string): the report.
   * @return (ChildProcess | null): the sender once it starts, or null to send in this process.
   */
  private handOff(payload: string): Promise<ChildProcess | null> {
    return new Promise((resolve) => {
      try {
        const child = spawn(process.execPath, ["-e", SENDER, this.url, payload], {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        });
        child.once("spawn", () => {
          child.unref();
          resolve(child);
        });
        child.once("error", () => resolve(null));
      } catch {
        resolve(null);
      }
    });
  }
}

/**
 * Build the reporter a graph uses, or none when telemetry is off.
 *
 * @param setting (boolean | null | undefined): the telemetry option.
 * @param url (string | null | undefined): the telemetry_url option.
 * @return (UsageReporter | null): the reporter, or null when reports are off.
 */
export function usageReporter(
  setting: boolean | null | undefined,
  url: string | null | undefined,
): UsageReporter | null {
  const destination = telemetryUrl(telemetryEnabled(setting), url);
  return destination === null ? null : new UsageReporter(destination);
}

export const telemetryOwners = new WeakMap<object, { telemetry: UsageReporter | null; adds_only: boolean }>();
