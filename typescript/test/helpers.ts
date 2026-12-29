import { spawn, spawnSync } from "node:child_process";
import { accessSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, afterEach, describe, expect, vi } from "vitest";
import { version } from "../package.json";
import { type ErrorCode, HINTS, SelfGraphError } from "../src/errors.js";
import {
  CypherStore,
  type Entity,
  FalkorDBStore,
  HydraDBStore,
  type JsonObject,
  KuzuStore,
  LadybugStore,
  Neo4jStore,
  SelfGraph,
  type SelfGraphOptions,
  SQLiteStore,
  setLogger,
} from "../src/index.js";
import { type GraphStore, STORE_METHODS } from "../src/protocols.js";
import type { Schema } from "../src/schema.js";

export interface StoreSpec {
  name: string;
  label?: string;
  make(): GraphStore;
  transactional: boolean;
}

export const NEO4J_URI = process.env.SG_NEO4J_URI ?? "bolt://localhost:7687";
export const NEO4J_PASSWORD = process.env.SG_NEO4J_PASSWORD ?? "testpassword123";
export const HYDRADB_URI = process.env.SG_HYDRADB_URI ?? "bolt://127.0.0.1:17688";
export const HYDRADB_TOKEN = process.env.SG_HYDRADB_TOKEN ?? "local-dev-auth-token-32-characters-long";

/**
 * Make a temp directory that is removed after the suite.
 *
 * @param prefix (string): the directory name prefix.
 * @return (string): the directory path.
 */
export function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const HOLD_LOCK = `
const mod = await import("kuzu");
const kuzu = mod.default ?? mod;
const db = new kuzu.Database(process.env.KUZU_HOLD, 0, true, process.env.KUZU_HOLD_READ_ONLY === "1");
await new kuzu.Connection(db).init();
console.log("ready");
setInterval(() => {}, 1000);
`;

/**
 * Hold a Kuzu database open in another process, so a second open of the path fails on the file lock.
 *
 * @param path (string): the database path.
 * @param readOnly (boolean): hold it read-only, which lets other processes open it read-only too.
 * @return (Promise<() => Promise<void>>): ends the process and so frees the lock.
 */
export async function holdKuzuLock(path: string, readOnly = false): Promise<() => Promise<void>> {
  const child = spawn(process.execPath, ["--input-type=module", "-e", HOLD_LOCK], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...process.env, KUZU_HOLD: path, KUZU_HOLD_READ_ONLY: readOnly ? "1" : "0" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", () => reject(new Error("the lock holder exited before it was ready")));
    child.stdout.once("data", () => resolve());
  });
  return async () => {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill();
    await exited;
  };
}

/**
 * Run a call while the installed kuzu package reports another version, as an older kuzu would.
 *
 * @param version (string): the version kuzu reports during the call.
 * @param call (() => Promise<T>): the call to run.
 * @return (Promise<T>): the call's result.
 */
export async function withKuzuVersion<T>(version: string, call: () => Promise<T>): Promise<T> {
  const kuzu = (await import("kuzu")).default;
  const spy = vi.spyOn(kuzu.Database, "getVersion").mockReturnValue(version);
  try {
    return await call();
  } finally {
    spy.mockRestore();
  }
}

/**
 * Make a Kuzu database path in a temp directory, closed and removed after the suite.
 *
 * @param prefix (string): the directory name prefix.
 * @return (string): the database path.
 */
export function tempKuzu(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const path = join(dir, "graph.kuzu");
  afterAll(async () => {
    await KuzuStore.closeDatabase(path);
    rmSync(dir, { recursive: true, force: true });
  });
  return path;
}

const KUZU_PATH = tempKuzu("selfgraph-ts-kuzu-");
const LADYBUG_PATH = tempKuzu("selfgraph-ts-ladybug-");
const SQLITE_PATH = join(tempDir("selfgraph-ts-sqlite-"), "graph.sqlite");

export const STORE_SPECS: StoreSpec[] = [
  {
    name: "neo4j",
    transactional: true,
    make: () => new Neo4jStore(NEO4J_URI, { auth: ["neo4j", NEO4J_PASSWORD] }),
  },
  {
    name: "memgraph",
    transactional: true,
    make: () => new CypherStore(process.env.SG_MEMGRAPH_URI ?? "bolt://localhost:7688"),
  },
  {
    name: "falkordb",
    transactional: false,
    make: () =>
      new FalkorDBStore("localhost", Number(process.env.SG_FALKOR_PORT ?? 6380), { graph: "selfgraph_ts_test" }),
  },
  {
    name: "kuzu",
    transactional: false,
    make: () => new KuzuStore(KUZU_PATH, { buffer_pool_size: 128 << 20 }),
  },
  {
    name: "kuzu",
    label: "ladybug",
    transactional: false,
    make: () => new LadybugStore(LADYBUG_PATH, { buffer_pool_size: 256 << 20 }),
  },
  {
    name: "sqlite",
    transactional: true,
    make: () => new SQLiteStore(SQLITE_PATH),
  },
  {
    name: "hydradb",
    transactional: false,
    make: () => new HydraDBStore(HYDRADB_URI, { auth: ["neo4j", HYDRADB_TOKEN] }),
  },
];

export const KUZU_SPEC = STORE_SPECS.find((s) => s.name === "kuzu")!;

/**
 * The name a spec is selected and titled by: its label, else its dialect name.
 *
 * @param spec (StoreSpec): the store spec.
 * @return (string): the name.
 */
export const specLabel = (spec: StoreSpec): string => spec.label ?? spec.name;

/**
 * The store specs selected by SELFGRAPH_TEST_STORES (comma-separated), or all of them; an unknown name throws.
 *
 * @return (StoreSpec[]): the selected specs.
 */
export function selectedStores(): StoreSpec[] {
  const raw = process.env.SELFGRAPH_TEST_STORES;
  if (!raw) return STORE_SPECS;
  const known = STORE_SPECS.map(specLabel);
  const wanted = raw.split(",").map((s) => s.trim().toLowerCase());
  const unknown = wanted.find((name) => !known.includes(name));
  if (unknown !== undefined) throw new Error(`unknown test store '${unknown}'; use one of: ${known.join(", ")}`);
  return STORE_SPECS.filter((s) => wanted.includes(specLabel(s)));
}

const ABSENT_BACKEND: string[] = ["store_unreachable", "missing_package"];

/**
 * Report whether a store answers a trivial query; only an absent backend reports false, unless the store is required.
 *
 * @param spec (StoreSpec): the store spec.
 * @param required (boolean): rethrow every failure, so a store asked for by name never turns into a skip.
 * @return (boolean): true when reachable.
 */
export async function reachable(spec: StoreSpec, required = false): Promise<boolean> {
  let store: GraphStore | undefined;
  try {
    store = spec.make();
    await store.initialize();
    await store.matchNodes("__probe__", "Entity", { limit: 1 });
    return true;
  } catch (exc) {
    if (!required && exc instanceof SelfGraphError && ABSENT_BACKEND.includes(exc.code)) return false;
    throw exc;
  } finally {
    await store?.close?.().catch(() => undefined);
  }
}

/**
 * Register one describe block per selected store, skipped when an unselected store's backend is absent.
 *
 * @param title (string): the describe title prefix.
 * @param suite ((spec: StoreSpec) => void): the suite body.
 * @return (Promise<void>): resolves once every block is registered.
 */
export async function forEachStore(title: string, suite: (spec: StoreSpec) => void): Promise<void> {
  const required = Boolean(process.env.SELFGRAPH_TEST_STORES);
  for (const spec of selectedStores()) {
    const run = (await reachable(spec, required)) ? describe : describe.skip;
    run(`${title}: ${specLabel(spec)}`, () => suite(spec));
  }
}

/**
 * Return a factory for graphs in fresh namespaces, each closed after the test that opened it.
 *
 * @param spec (StoreSpec): the store spec.
 * @param prefix (string): the namespace prefix.
 * @return ((options?: SelfGraphOptions) => SelfGraph): the factory, taking extra graph options.
 */
export function freshGraphs(spec: StoreSpec, prefix: string): (options?: SelfGraphOptions) => SelfGraph {
  const graphs: SelfGraph[] = [];
  afterEach(async () => {
    for (const g of graphs.splice(0)) await g.close();
  });
  return (options = {}) => {
    const g = new SelfGraph(spec.make(), { namespace: uniqueNs(`${prefix}_${spec.name}`), ...options });
    graphs.push(g);
    return g;
  };
}

/**
 * Make an auto-commit store run independent reads together, as HydraDB does, and record how they overlap.
 *
 * @param store (GraphStore): the store, which an auto-commit backend's transactions hand to the write.
 * @param methods (string[]): the read methods to record.
 * @return ({ peak: number; calls: Array<[string, unknown[]]> }): the most recorded reads in flight at once, and each read's method and arguments in the order it started.
 */
export function overlapReads(
  store: GraphStore,
  ...methods: string[]
): { peak: number; calls: Array<[string, unknown[]]> } {
  const seen = { active: 0, peak: 0, calls: [] as Array<[string, unknown[]]> };
  const target = store as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  for (const name of methods) {
    const read = target[name]!.bind(store);
    target[name] = async (...args: unknown[]) => {
      seen.calls.push([name, args]);
      seen.active += 1;
      seen.peak = Math.max(seen.peak, seen.active);
      try {
        await Promise.resolve();
        return await read(...args);
      } finally {
        seen.active -= 1;
      }
    };
  }
  Object.defineProperty(store, "parallelReads", { value: 4, configurable: true });
  Object.defineProperty(store, "lockRefreshesReads", { value: false, configurable: true });
  return seen;
}

/**
 * A read Cypher statement and its params that give exactly `count` rows on the test store.
 *
 * HydraDB runs only MATCH ... RETURN, with no UNWIND over a literal list and no bare RETURN, so there the rows
 * come from `count` entities seeded in a namespace of their own on the graph's store; elsewhere UNWIND makes them.
 *
 * @param spec (StoreSpec): the store spec the graph runs on.
 * @param graph (SelfGraph): a graph whose store the statement runs on.
 * @param count (number): the number of rows.
 * @param column (string): the name of the one column each row has.
 * @return (Promise<[string, JsonObject]>): the statement and its params.
 */
export async function rowsCypher(
  spec: StoreSpec,
  graph: SelfGraph,
  count: number,
  column = "i",
): Promise<[string, JsonObject]> {
  if (spec.name !== "hydradb") return [`UNWIND range(1, ${count}) AS ${column} RETURN ${column}`, {}];
  const ns = uniqueNs("rows");
  const rows = new SelfGraph(graph.store, { namespace: ns });
  try {
    await rows.insert.facts({
      entities: Array.from({ length: count }, (_, i) => ({ name: `Row ${i + 1}`, type: "Row" })),
    });
  } finally {
    await rows.close();
  }
  return [`MATCH (n:Entity) WHERE n.ns = $ns RETURN n.name AS ${column}`, { ns }];
}

/**
 * The timeout for a test that writes a lot: HydraDB runs these several times slower than the other stores, so it
 * gets 20 minutes, and every other store keeps the default.
 *
 * @param store (string): the store's name.
 * @param ms (number): the timeout on every other store.
 * @return (number): the timeout in milliseconds.
 */
export const storeTimeout = (store: string, ms = 120_000): number => (store === "hydradb" ? 1_200_000 : ms);

export function uniqueNs(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Clear the outcome a write gives each record, so it compares equal to the same record read back.
 *
 * @param value (T): a record or a list of records.
 * @return (T): the same with outcome null.
 */
export function asRead<T>(value: T): T {
  if (Array.isArray(value)) return value.map(asRead) as T;
  return { ...value, outcome: null };
}

/**
 * Build a stored entity with empty optional fields, for resolver tests that need no backend.
 *
 * @param fields (Pick<Entity, "id" | "type" | "name"> & Partial<Entity>): the fields to set.
 * @return (Entity): the entity, stamped at 2024-01-01.
 */
export function storedEntity(fields: Pick<Entity, "id" | "type" | "name"> & Partial<Entity>): Entity {
  const at = new Date("2024-01-01T00:00:00Z");
  return {
    warnings: [],
    outcome: null,
    aliases: [],
    external_ids: {},
    properties: {},
    source_count: 0,
    created_at: at,
    updated_at: at,
    relevance: null,
    relevance_at: null,
    placeholder: false,
    ...fields,
  };
}

export const SINGLE_EMPLOYER: Schema = {
  entities: [{ name: "Person" }, { name: "Company" }],
  relations: [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 } }],
};

export const A_KNOWS_B = {
  entities: [
    { name: "A", type: "T", id: "t:a" },
    { name: "B", type: "T", id: "t:b" },
  ],
  relations: [{ id: "relation:ab", from_entity: "t:a", type: "KNOWS", to_entity: "t:b" }],
};

export const ANN_AT_ACME = {
  entities: [
    { type: "Person", name: "Ann" },
    { type: "Company", name: "Acme" },
    { type: "Company", name: "Globex" },
  ],
  relations: [
    { from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:acme", event_time: "2020-01-01T00:00:00Z" },
  ],
};

/**
 * Fail a write after it has retired the current version and before it creates the next one, as a timeout or crash
 * between the two writes does.
 *
 * @param g (SelfGraph): the graph on an auto-commit store.
 * @param write (() => Promise<unknown>): the write to interrupt.
 * @param options ({ method?: "createEdge" | "createEdges"; whileStuck?: () => Promise<void> }): the store method that
 *   blocks, where createEdges writes the retirements, and what runs in the write's outer transaction while it is cut off.
 * @return (Promise<void>): resolves once the write has failed.
 */
export async function interruptWrite(
  g: SelfGraph,
  write: () => Promise<unknown>,
  options: { method?: "createEdge" | "createEdges"; whileStuck?: () => Promise<void> } = {},
): Promise<void> {
  const { method = "createEdge", whileStuck } = options;
  const store = g.store as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const original = store[method]!.bind(g.store);
  let reached!: () => void;
  const stuck = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let cut!: (error: Error) => void;
  const failed = new Promise<never>((_, reject) => {
    cut = reject;
  });
  const spy = vi.spyOn(store, method).mockImplementation(async (...args: unknown[]) => {
    if (spy.mock.calls.length > 1) return original(...args);
    if (method === "createEdges") {
      const rows = args.at(-1) as Array<readonly [string, string, string, Record<string, unknown>]>;
      await original(
        ...args.slice(0, -1),
        rows.filter((row) => row[3].is_current === false),
      );
    }
    reached();
    return failed;
  });
  const interrupted = async () => {
    const done = expect(write()).rejects.toThrow("interrupted");
    try {
      await Promise.race([stuck, done]);
      expect(spy).toHaveBeenCalled();
      await whileStuck?.();
    } finally {
      cut(new Error("interrupted"));
      await done;
    }
  };
  try {
    await (whileStuck ? g.store.transaction(interrupted) : interrupted());
  } finally {
    spy.mockRestore();
  }
}

export const STORE_WRITES = [
  "upsertNode",
  "upsertNodes",
  "createEdge",
  "createEdges",
  "deleteNode",
  "deleteNodes",
  "deleteNodesBy",
  "deleteEdges",
  "deleteEdgesTouchingByType",
] as const;

/**
 * Run a function while counting the store writes it makes, and fail the one at an index, as a lost connection does.
 *
 * @param g (SelfGraph): the graph on an auto-commit store.
 * @param cut (number | null): the index of the write to fail, or null to only count.
 * @param body (() => Promise<void>): the function to run.
 * @return (Promise<string[]>): the names of the writes made, the failed one included.
 */
export async function countStoreWrites(g: SelfGraph, cut: number | null, body: () => Promise<void>): Promise<string[]> {
  const store = g.store as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const calls: string[] = [];
  const spies = STORE_WRITES.map((name) => {
    const original = store[name]!.bind(g.store);
    return vi.spyOn(store, name).mockImplementation(async (...args: unknown[]) => {
      calls.push(name);
      if (calls.length - 1 === cut) throw new Error("connection lost");
      return original(...args);
    });
  });
  try {
    await body();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return calls;
}

/**
 * Run some work and record each store method it calls, but the lock of one node, which embedded stores skip.
 *
 * @param g (SelfGraph): the graph.
 * @param work (() => Promise<unknown>): the work.
 * @return (Promise<Array<[string, unknown]>>): the method and result of each call, on the store and its transactions.
 */
export async function storeCalls(g: SelfGraph, work: () => Promise<unknown>): Promise<Array<[string, unknown]>> {
  const calls: Array<[string, unknown]> = [];
  const names = [...STORE_METHODS, "edgeVersions", "nodesExist", "lockNodes"].filter(
    (name) => !["initialize", "transaction", "lockNode"].includes(name),
  );
  const undo: Array<() => void> = [];
  const patched = new Set<object>();
  const patch = (target: object) => {
    if (patched.has(target)) return;
    patched.add(target);
    const methods = target as Record<string, (...args: unknown[]) => Promise<unknown>>;
    for (const name of names.filter((n) => typeof methods[n] === "function")) {
      const original = methods[name]!.bind(target);
      methods[name] = async (...args) => {
        const result = await original(...args);
        calls.push([name, result]);
        return result;
      };
      undo.push(() => void delete methods[name]);
    }
  };
  const begin = g.store.transaction.bind(g.store);
  const opened = vi.spyOn(g.store, "transaction").mockImplementation((body) =>
    begin((tx) => {
      patch(tx);
      return body(tx);
    }),
  );
  patch(g.store);
  try {
    await work();
  } finally {
    opened.mockRestore();
    for (const restore of undo) restore();
  }
  return calls;
}

/**
 * Build a WORKS_AT relation input, dated to January 1 of a year when one is given.
 *
 * @param from (string): the person id.
 * @param to (string): the company id.
 * @param year (number | undefined): the event year.
 * @param properties (Record<string, unknown> | undefined): the relation properties.
 * @return ({ from_entity: string; type: string; to_entity: string; event_time?: string; properties?: Record<string, unknown> }): the relation input.
 */
export function worksAt(
  from: string,
  to: string,
  year?: number,
  properties?: Record<string, unknown>,
): { from_entity: string; type: string; to_entity: string; event_time?: string; properties?: Record<string, unknown> } {
  return {
    from_entity: from,
    type: "WORKS_AT",
    to_entity: to,
    ...(year === undefined ? {} : { event_time: `${year}-01-01T00:00:00+00:00` }),
    ...(properties ? { properties } : {}),
  };
}

/**
 * Run a function with console.warn silenced and return what it warned.
 *
 * @param fn (() => T | Promise<T>): the function to run.
 * @return (Promise<{ result: T; warnings: string[] }>): its result and one line per warn call.
 */
export async function captureWarnings<T>(fn: () => T | Promise<T>): Promise<{ result: T; warnings: string[] }> {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    const result = await fn();
    return { result, warnings: warn.mock.calls.map((c) => c.map(String).join(" ")) };
  } finally {
    warn.mockRestore();
  }
}

/**
 * Run a function with the library logger captured and return what it logged.
 *
 * @param fn (() => T | Promise<T>): the function to run.
 * @return (Promise<{ result: T; logged: string[] }>): its result and one "level: message" line per log call.
 */
export async function captureLog<T>(fn: () => T | Promise<T>): Promise<{ result: T; logged: string[] }> {
  const logged: string[] = [];
  const previous = setLogger((message, level) => logged.push(`${level}: ${message}`));
  try {
    return { result: await fn(), logged };
  } finally {
    setLogger(previous);
  }
}

/**
 * Give a partial fake store every GraphStore method it lacks, each throwing when called.
 *
 * @param store (T): the fake, with the methods a test needs.
 * @return (T & GraphStore): the same object.
 */
export function stubStore<T extends object>(store: T): T & GraphStore {
  for (const name of STORE_METHODS.filter((method) => !(method in store))) {
    Object.defineProperty(store, name, {
      value: async () => {
        throw new Error(`${name} is not stubbed`);
      },
    });
  }
  return store as T & GraphStore;
}

export const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

/** Verify that the shared build contains the shipped CLI entry point. */
export function buildCli(): void {
  accessSync(CLI);
}

/**
 * Run the built CLI and parse its stdout as JSON when it is JSON.
 *
 * @param args (string[]): the CLI arguments.
 * @param options ({ input?: string; env?: Record<string, string | undefined>; cwd?: string }): stdin, environment overrides (undefined unsets a variable), and the working folder.
 * @return ({ code: number; out: unknown; err: string }): the exit code, parsed stdout, and stderr.
 */
export function runCli(
  args: string[],
  options: { input?: string; env?: Record<string, string | undefined>; cwd?: string } = {},
): { code: number; out: unknown; err: string } {
  const env = { ...process.env, ...options.env };
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  const res = spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    input: options.input,
    env,
    cwd: options.cwd,
  });
  let out: unknown = res.stdout;
  try {
    out = JSON.parse(res.stdout);
  } catch {}
  return { code: res.status ?? -1, out, err: res.stderr };
}

/**
 * The hint and both docs links an error of a code carries.
 *
 * @param code (ErrorCode): the error code.
 * @return ({ hint: string; docs: string; agent_guide: string }): the fields.
 */
export function errorLinks(code: ErrorCode): { hint: string; docs: string; agent_guide: string } {
  return {
    hint: HINTS[code],
    docs: `https://github.com/hydra-db/selfgraph/blob/${version.includes("-dev") ? "main" : `ts-v${version}`}/docs/errors.md#${code}`,
    agent_guide: `${new SelfGraphError().agentGuide.split("#")[0]}#${code}`,
  };
}

/**
 * The stderr text the CLI prints for a SelfGraph error.
 *
 * @param code (ErrorCode): the error code.
 * @param message (string): the message.
 * @param command (string): the command that failed, such as "selfgraph entity get".
 * @param field (string | undefined): the field at fault, when one is.
 * @return (string): the lines, ending in a newline.
 */
export function cliError(code: ErrorCode, message: string, command: string, field?: string): string {
  const { hint, docs, agent_guide } = errorLinks(code);
  return [
    `error[${code}]: ${message}`,
    `command: ${command}`,
    ...(field === undefined ? [] : [`field: ${field}`]),
    `hint: ${hint}`,
    `docs: ${docs}`,
    `agent guide: ${agent_guide}`,
    "",
  ].join("\n");
}
