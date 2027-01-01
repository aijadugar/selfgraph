import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

import neo4j, { type Driver } from "neo4j-driver";
import { afterAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";

import { main } from "../src/cli.js";
import { buildGraph } from "../src/client.js";
import {
  connectionReason,
  escapeControls,
  graphUnavailable,
  HINTS,
  inconsistentSnapshot,
  internalError,
  readOnlyStore,
  SelfGraphError,
  unsupportedRead,
  WARNING_HINTS,
} from "../src/errors.js";
import {
  type ErrorCode,
  Extraction,
  FalkorDBStore,
  HydraDBCloudStore,
  HydraDBStore,
  KuzuStore,
  Neo4jStore,
  NotFoundError,
  SelfGraph,
  StoreError,
  setLogger,
  TransientError,
} from "../src/index.js";
import { entryStates, planInstall } from "../src/install.js";
import { Lazy } from "../src/internal/lazy.js";
import { buildLlmClient } from "../src/llm/index.js";
import { callTool, configure, TOOLS, unknownTool } from "../src/mcp.js";
import { parseOrThrow } from "../src/models.js";
import type { GraphPrimitives } from "../src/protocols.js";
import { buildStore, checkSettings, DEFAULT_SETTINGS, defaultStorePath, settingsFromEnv } from "../src/runtime.js";
import { decodeEntity } from "../src/serde.js";
import { queryError } from "../src/stores/bolt.js";
import { cypherTransient } from "../src/stores/cypher.js";
import { kuzuError } from "../src/stores/kuzu.js";
import { errorLinks, freshGraphs, holdKuzuLock, KUZU_SPEC, uniqueNs, withKuzuVersion } from "./helpers.js";
import { callProviderMessage } from "./llmServer.js";

const DOCS = readFileSync(new URL("../../docs/errors.md", import.meta.url), "utf8");
const drainFailures = ["query_failed", "write_conflict", "no_reply"] as const;
const drainOutcomes = ["ok", ...drainFailures, "mixed_write_conflict", "mixed_no_reply"] as const;
const drainError = (kind: (typeof drainFailures)[number]) =>
  ({
    query_failed: new StoreError("boom", { code: "query_failed" }),
    write_conflict: new TransientError("lost", { code: "write_conflict" }),
    no_reply: new StoreError("the server sent no reply within 1 seconds", { code: "store_unreachable" }),
  })[kind];

function leaseClient(leaseMs?: number) {
  const store = new HydraDBStore(CLOSED_PORT);
  const setLease = vi.fn(async () => true);
  const freeLease = vi.fn(async () => {});
  const send = vi.fn(async () => ({ rows: [] }));
  const sentIds: string[] = [];
  const empty = Object.assign(Promise.resolve({ summary: { counters: { updates: () => ({}) } }, records: [] }), {
    keys: async () => [],
  });
  const inSession = async (fn: (s: { run: (q: string, p: Record<string, unknown>) => unknown }) => unknown) => {
    await fn({
      run: (_q, p) => {
        for (const r of (p.rows as { sid?: string }[] | undefined) ?? []) if (r.sid) sentIds.push(r.sid);
        return empty;
      },
    });
    return send();
  };
  if (leaseMs !== undefined) Object.assign(store, { leaseMs });
  Object.assign(store, { lease: async () => null, setLease, freeLease, inSession });
  onTestFinished(() => store.close());
  return { store, setLease, freeLease, send, sentIds };
}

const CLOSED_PORT = "bolt://127.0.0.1:1";
const PEOPLE = {
  entities: [
    { name: "Ada", type: "Person" },
    { name: "Acme", type: "Company" },
    { name: "Globex", type: "Company" },
  ],
};
const WORKS_AT = { from_entity: "person:ada", type: "WORKS_AT" };

const lockDir = mkdtempSync(join(tmpdir(), "selfgraph-ts-lock-"));
afterAll(() => rmSync(lockDir, { recursive: true, force: true }));

/**
 * The code of the SelfGraphError a call throws.
 *
 * @param call (() => unknown): the call.
 * @return (Promise<string | null>): the code, or null when nothing was thrown.
 */
async function codeOf(call: () => unknown): Promise<string | null> {
  try {
    await call();
  } catch (exc) {
    if (exc instanceof SelfGraphError) return exc.code;
    throw exc;
  }
  return null;
}

/**
 * Throw the error a mapping function returned.
 *
 * @param exc (unknown): the error.
 */
function raise(exc: unknown): never {
  throw exc;
}

async function callProvider(status: number): Promise<void> {
  const { error } = await callProviderMessage(status);
  raise(error);
}

/**
 * The first paragraph of each code section between two second-level headings of docs/errors.md.
 *
 * @param start (string): the heading the sections follow.
 * @param end (string): the heading after them.
 * @return (Record<string, string>): the paragraph by code, as one line of text.
 */
function sections(start: string, end: string): Record<string, string> {
  const part = DOCS.slice(DOCS.indexOf(`\n## ${start}\n`), DOCS.indexOf(`\n## ${end}\n`));
  const found = part.matchAll(/^#### `(\w+)`\n\n([\s\S]*?)(?=\n\n|\n#|$(?![\s\S]))/gm);
  return Object.fromEntries([...found].map((m) => [m[1]!, m[2]!.split(/\s+/).join(" ").trim()]));
}

function stubHydraDB(server: { agent: string }) {
  const summary = { server, counters: { updates: () => ({}) } };
  const result = Object.assign(Promise.resolve({ summary, records: [] }), { keys: async () => [] });
  const driver = {
    verifyConnectivity: async () => undefined,
    session: () => ({ run: () => result, close: async () => undefined }),
    close: async () => undefined,
  } as unknown as Driver;
  return vi.spyOn(neo4j, "driver").mockReturnValue(driver);
}

const HYDRA_SETTINGS = { store: "hydradb", uri: CLOSED_PORT, auth: "local-test-token" };

it("surfaces an unsupported HydraDB version through the API, CLI, and MCP", async () => {
  const driver = stubHydraDB({ agent: "Neo4j/5.26.0 compatible - SlateDBGraph/0.5.0" });
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const message = "HydraDB 0.5.0 is unsupported; SelfGraph requires HydraDB 0.6.0 or newer";
  const code = "unsupported_store_version";
  try {
    const graph = SelfGraph.connect(HYDRA_SETTINGS);
    await expect(graph.initialize()).rejects.toMatchObject({ code, message });
    await graph.close();
    const flags = ["--store", "hydradb", "--uri", CLOSED_PORT, "--auth", HYDRA_SETTINGS.auth];
    expect(await main([...flags, "entity", "list"])).toBe(1);
    const diagnostic = stderr.mock.calls.flat().join("");
    expect(diagnostic).toContain(`error[${code}]: ${message}`);
    expect(diagnostic).toContain(errorLinks(code).hint);
    await configure(settingsFromEnv(HYDRA_SETTINGS));
    expect(await callTool("get_schema", {})).toEqual({
      isError: true,
      result: expect.objectContaining({
        ...errorLinks(code),
        error: message,
        code,
        tool: "get_schema",
        retryable: false,
      }),
    });
  } finally {
    await configure();
    stderr.mockRestore();
    driver.mockRestore();
  }
});

it("prints a server's masked address and version on init", async () => {
  const driver = stubHydraDB({ agent: "Neo4j/5.26.0 compatible - SlateDBGraph/0.6.1" });
  const chunks: string[] = [];
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown, ...rest: unknown[]) => {
    chunks.push(String(chunk));
    (rest.find((r) => typeof r === "function") as (() => void) | undefined)?.();
    return true;
  });
  try {
    const uri = "bolt://neo4j:s3cret@127.0.0.1:1";
    expect(await main(["--store", "hydradb", "--uri", uri, "--auth", HYDRA_SETTINGS.auth, "init"])).toBe(0);
    expect(JSON.parse(chunks.join(""))).toMatchObject({
      uri: "bolt://***@127.0.0.1:1",
      server_version: "HydraDB/0.6.1",
    });
  } finally {
    stdout.mockRestore();
    driver.mockRestore();
  }
});

it("runs the HydraDB quickstart TypeScript snippet", async () => {
  const quickstart = readFileSync(new URL("../../docs/quickstart.md", import.meta.url), "utf8");
  const snippet = quickstart.split("## Run HydraDB locally")[1]!.split("```javascript\n")[1]!.split("```")[0]!;
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  const run = new AsyncFunction("SelfGraph", snippet.replace('import { SelfGraph } from "@hydradb/selfgraph";', ""));
  vi.stubEnv("SELFGRAPH_STORE", "hydradb");
  vi.stubEnv("SELFGRAPH_URI", CLOSED_PORT);
  vi.stubEnv("SELFGRAPH_AUTH", HYDRA_SETTINGS.auth);
  const server = { agent: "Neo4j/5.26.0" };
  const driver = stubHydraDB(server);
  try {
    await run(SelfGraph);
    for (const version of ["0.6.0", "0.10.0", "0.6.0+build", "unknown"]) {
      server.agent = `Neo4j/5.26.0 compatible - SlateDBGraph/${version}`;
      await run(SelfGraph);
    }
    expect(log).toHaveBeenCalledTimes(5);
    expect(log).toHaveBeenLastCalledWith("Connected to HydraDB");
    server.agent = "Neo4j/5.26.0 compatible - SlateDBGraph/0.6.0-rc.1";
    await expect(run(SelfGraph)).rejects.toMatchObject({ code: "unsupported_store_version" });
  } finally {
    driver.mockRestore();
    log.mockRestore();
    vi.unstubAllEnvs();
  }
});

it.each(["list", "map"])("reports result depth as a coded error for %s", async (kind) => {
  const { checkResultDepth } = await import("../src/models.js");
  let value: unknown = 1;
  for (let depth = 0; depth < 254; depth++) value = kind === "list" ? [value] : { a: value };
  checkResultDepth([{ x: value }]);
  value = kind === "list" ? [value] : { a: value };
  expect(() => checkResultDepth([{ x: value }])).toThrowError(
    expect.objectContaining({
      code: "invalid_argument",
      field: "rows",
      message: "run_cypher result exceeds the maximum nesting depth of 254",
    }),
  );
});

describe("error text", () => {
  const open = freshGraphs(KUZU_SPEC, "text");
  const failure = async (call: () => unknown): Promise<SelfGraphError> => {
    try {
      await call();
    } catch (error) {
      return error as SelfGraphError;
    }
    throw new Error("no error");
  };

  it("names retype and merge in the identity hints", async () => {
    const g = open();
    await g.insert.facts({
      entities: [
        { name: "Ann", type: "Person" },
        { name: "Ann", type: "Tool" },
      ],
    });
    const changed = await failure(() => g.entities.update("person:ann", { type: "Tool" }));
    expect(changed.hint).toContain("Change an entity's type with `entities.retype`");
    const taken = await failure(() => g.entities.retype("person:ann", "Tool"));
    expect(taken.code).toBe("already_exists");
    expect(taken.hint).toContain("merge the two entities, or pick another type or name");
  });

  it("names the fix each surface has", async () => {
    const { EMBEDDER_HINT, RERANK_EMBEDDER_HINT, RETYPE_HINT, selfgraphCommand, surfaceHint } = await import(
      "../src/errors.js"
    );
    expect(surfaceHint(`seeds 'embeddings' needs an embedder: ${EMBEDDER_HINT}`, true)).toMatch(
      /the MCP server cannot take one; set seeds to bm25 or synonyms$/,
    );
    expect(surfaceHint(`rerank 'embeddings' needs an embedder: ${RERANK_EMBEDDER_HINT}`, true)).toMatch(
      /the MCP server cannot take one; set rerank to lexical$/,
    );
    expect(surfaceHint(RETYPE_HINT)).toBe("run selfgraph entity retype ID TYPE to change its type");
    const bad = await failure(() => open().entities.get("Acme"));
    expect(bad.message).toMatch(/; to look one up by name, use entities\.find$/);
    expect(surfaceHint(bad.message, true)).toMatch(/call find_entities$/);
    const script = process.argv[1];
    vi.stubEnv("npm_command", "exec");
    try {
      expect(selfgraphCommand()).toBe("selfgraph");
      process.argv[1] = "/home/u/.npm/_npx/0a1b/node_modules/.bin/selfgraph";
      expect(selfgraphCommand()).toBe("npx @hydradb/selfgraph");
      const project = mkdtempSync(join(tmpdir(), "sg-npx-"));
      writeFileSync(join(project, ".mcp.json"), "{selfgraph");
      expect(entryStates(project, project)[0]![2]).toBe(
        "correct .mcp.json, then run npx @hydradb/selfgraph doctor again",
      );
      const hint = new StoreError("", { code: "store_migration_required" }).hint;
      expect(hint).toContain("run `npx @hydradb/selfgraph migrate`");
      expect(hint).toContain("run `npx @hydradb/selfgraph install` again");
      for (const code of Object.keys(HINTS) as ErrorCode[])
        expect(new StoreError("", { code }).hint).not.toContain("`selfgraph ");
      vi.resetModules();
      const { SHARED_NAMESPACE } = await import("../src/install.js");
      expect(SHARED_NAMESPACE).toMatch(/run npx @hydradb\/selfgraph --namespace code code hook install$/);
      const { TOOLS } = await import("../src/mcp.js");
      expect(TOOLS.find((t) => t.name === "sync_folder")!.description).toContain("npx @hydradb/selfgraph sync");
      const { main } = await import("../src/cli.js");
      const out: string[] = [];
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation((text) => out.push(String(text)) > 0);
      try {
        for (const command of ["install", "retrieve", "query"]) await main([command, "--help"]);
      } finally {
        stdout.mockRestore();
      }
      const help = out.join("").replace(/\s+/g, " ");
      expect(help).toContain("runs npx @hydradb/selfgraph code index");
      expect(help).toContain("examples: npx @hydradb/selfgraph retrieve who");
      expect(help).toContain("npx @hydradb/selfgraph query");
    } finally {
      process.argv[1] = script!;
      vi.unstubAllEnvs();
    }
  });

  it("says what reads the LLM variables and that a store is needed", async () => {
    const g = open();
    expect((await failure(() => new SelfGraph(g.store, { level: "max" }))).message).toMatch(
      /and use SelfGraph\.fromEnv\)$/,
    );
    const none = await failure(() => new SelfGraph(undefined as never));
    expect([none.field, none.message]).toEqual([
      "store",
      "SelfGraph needs a store; use SelfGraph.fromEnv() to open the project's local graph",
    ]);
  });

  it("suggests the meant key and lists every unknown one", async () => {
    const g = open();
    expect((await failure(() => g.retrieve("Ann", { limit: 5 } as never))).message).toMatch(
      /did you mean 'max_nodes' or 'k'\?$/,
    );
    const relations = [{ source: "person:ann", type: "KNOWS", target: "tool:ann" }];
    const facts = { relations, entities: [{ kind: "x", type: "P", name: "q" }] };
    const error = await failure(() => g.insert.facts(facts as never));
    expect(error.message).toMatch(/^unknown key 'kind' in facts\.entities\[0\]/);
    expect(error.message).toMatch(/; also unknown: relations\[0\]\.source, relations\[0\]\.target$/);
    expect(error.field).toBe("entities[0].kind");
    const wide = Object.fromEntries(Array.from({ length: 200_000 }, (_, i) => [`x${i}`, 1]));
    const many = await failure(() => g.insert.facts({ entities: [{ type: "P", name: "q", ...wide }] } as never));
    expect([many.code, many.field]).toEqual(["unknown_key", "entities[0].x0"]);
    expect(many.message).toMatch(/ and 199991 more$/);
    expect((await failure(() => g.insert.facts({ relations } as never))).message).toContain(
      "did you mean 'from_entity'",
    );
  });

  it("gives the input path and the fix for bad facts", async () => {
    const g = open();
    const properties = { e: [1, { dict: new Date(0) }] };
    const dated = await failure(() => g.insert.facts({ entities: [{ type: "P", name: "q", properties }] } as never));
    expect([dated.message, dated.field]).toEqual([
      "invalid facts: entities[0].properties.e[1].dict: cannot hold Date values; use an ISO 8601 string",
      "entities[0].properties.e[1].dict",
    ]);
    const day = new Date(0);
    for (const [given, paths] of [
      [{ dict: { a: day }, a: 1 }, ["dict.a"]],
      [{ dict: { dict: { list: day } } }, ["dict.dict.list"]],
      [{ list: [day, [day]] }, ["list[0]", "list[1][0]"]],
    ] as const) {
      const entity = { type: "P", name: "q", properties: given };
      const error = await failure(() => g.insert.facts({ entities: [entity] } as never));
      const found = Array.from(error.message.matchAll(/entities\[0\]\.properties\.(\S+):/g), (match) => match[1]);
      expect(found).toEqual(paths);
      expect(error.field).toBe(`entities[0].properties.${paths[0]}`);
    }
    expect((await failure(() => g.insert.facts('{"entities": []}' as never))).message).toBe(
      "invalid facts: expected object, got a string; parse the JSON first",
    );
  });

  it("names every unknown entity of a preference", async () => {
    const error = await failure(() =>
      open().preferences.create("person:ann", "editor", "tool:vim", { about_entity: "project:x" }),
    );
    expect([error.message, error.code, error.field]).toEqual([
      "preference references unknown entity 'tool:vim'; preference about_entity references unknown entity 'project:x'",
      "unknown_reference",
      "value_entity",
    ]);
    const preference = { subject_entity: "person:ann", key: "editor", value_entity: "tool:vim" };
    const facts = await failure(() => open().insert.facts({ preferences: [preference] }));
    expect([facts.code, facts.field]).toEqual(["unknown_reference", "preferences[0].subject_entity"]);
    const g = open();
    await g.entities.create("Vim", "Tool");
    const unknown = await failure(() => g.preferences.create("person:ann", "editor", "tool:vim"));
    expect(unknown.message).toContain("unknown subject entity 'person:ann'");
    expect([unknown.code, unknown.field]).toEqual(["unknown_reference", "subject_entity"]);
  });

  it("names the argument at fault for a bad choice", async () => {
    const { DefaultResolver } = await import("../src/index.js");
    const g = open();
    await g.entities.create("Ann", "Person");
    const calls: [string, () => unknown][] = [
      ["seeds", () => new SelfGraph(g.store, { seeds: "foo" as never })],
      ["extraction", () => new SelfGraph(g.store, { extraction: "foo" as never })],
      ["rerank", () => g.retrieve("Ann", { rerank: "foo" as never })],
      ["strategy", () => g.retrieve("Ann", { strategy: "foo" as never })],
      ["stance", () => g.preferences.create("person:ann", "k", "person:ann", { stance: "love" as never })],
      ["threshold", () => new DefaultResolver({ threshold: 2 })],
    ];
    for (const [field, call] of calls) expect([field, (await failure(call)).field]).toEqual([field, field]);
  });

  it("names the argument at fault for an empty text", async () => {
    const { entityId } = await import("../src/index.js");
    const g = open();
    await g.entities.create("Ann", "Person");
    const ann = "person:ann";
    const calls: [string, () => unknown][] = [
      ["name", () => g.entities.create("", "Person")],
      ["type", () => g.entities.create("x", " ")],
      ["name", () => g.entities.update(ann, { name: "" })],
      ["type", () => g.entities.retype(ann, " ")],
      ["name", () => g.entities.find("")],
      ["type", () => entityId("", "x")],
      ["from_entity", () => g.relations.create("", "KNOWS", ann)],
      ["type", () => g.relations.create(ann, "", ann)],
      ["type", () => g.relations.create(ann, "--", ann)],
      ["id", () => g.relations.get("")],
      ["key", () => g.preferences.create(ann, "", ann)],
      ["value_entity", () => g.preferences.create(ann, "editor", "")],
      ["title", () => g.decisions.create("")],
      ["actor_entity", () => g.decisions.create("Ship", { actor_entity: "" })],
      ["merge_id", () => g.entities.unmerge("")],
      ["old", () => g.maintenance.renameType("", "Tool")],
    ];
    for (const [field, call] of calls) {
      const error = await failure(call);
      expect([error.field, error.message]).toEqual([field, expect.stringContaining("cannot be empty")]);
    }
  });

  it("raises invalid_setting for a bad level or schema mode variable", () => {
    for (const name of ["SELFGRAPH_LEVEL", "SELFGRAPH_SCHEMA_MODE", "SELFGRAPH_EXTRACTION"]) {
      expect(() => checkSettings(settingsFromEnv({}, { [name]: "foo" }))).toThrow(
        expect.objectContaining({ code: "invalid_setting" }),
      );
    }
  });

  it("says when an entity's name and type look swapped", async () => {
    const g = open({ schema: { entities: [{ name: "Person" }] } });
    const created = await g.entities.create("Person", "Bob Smith");
    expect(created.warnings.filter((w) => w.code === "unknown_entity_type").map((w) => w.message)).toEqual([
      "entity bob-smith:person has unknown type 'Bob Smith'; its name 'Person' is a schema type, so name and type look swapped",
    ]);
  });
});

describe("error codes", () => {
  const open = freshGraphs(KUZU_SPEC, "codes");

  it("documents every code, with its hint as the first paragraph of its section", () => {
    expect(sections("Codes", "Messages")).toEqual(HINTS);
    expect(sections("Warning codes", "Warnings and logging")).toEqual(WARNING_HINTS);
  });

  it("covers both cases in inconsistent_snapshot hint and scopes export permissions to replacement", () => {
    const hint = HINTS.inconsistent_snapshot;
    expect(hint).toContain("inside a write on the same store");
    expect(hint).toContain("wait for the write on the same store to finish");
    expect(hint).toContain("Stop every writer first, then set `allow_inconsistent`");
    expect(hint).toContain("Ask the user before you set `allow_inconsistent` while anything writes.");
    const exports = readFileSync(new URL("../../docs/exports.md", import.meta.url), "utf8").replace(/\s+/g, " ");
    expect(exports).toContain(
      "When the export replaces an old file and the group cannot be kept, the old file has such a list, or the folder gives new files one, only the owner can read it.",
    );
    expect(exports).not.toContain("When the group cannot be kept, the old file has such a list");
  });

  it("raises every code from a real call", async () => {
    const driver = stubHydraDB({ agent: "Neo4j/5.26.0 compatible - SlateDBGraph/0.5.0" });
    const hydra = SelfGraph.connect(HYDRA_SETTINGS);
    let unsupported: string | null;
    try {
      unsupported = await codeOf(() => hydra.initialize());
    } finally {
      await hydra.close();
      driver.mockRestore();
    }
    const g = open();
    const gs = open({
      schema: { relations: [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 } }] },
      contradiction: "supersede",
    });
    const closedGraph = new SelfGraph(new HydraDBStore(CLOSED_PORT, { auth: "token" }));
    const closedStore = new HydraDBStore(CLOSED_PORT, { auth: "token" });
    await g.insert.facts(PEOPLE);
    await g.entities.create("Augusta", "Person", { aliases: ["Augusta Ada"] });
    const merged = await g.insert.facts({
      entities: [{ name: "Augusta Ada", type: "Person" }],
      relations: [{ ...WORKS_AT, from_entity: "person:augusta-ada", to_entity: "company:acme" }],
    });
    const mergeId = merged.merges[0]!.id;
    const moved = merged.relations[0]!.id;
    await g.relations.certify(moved, { by: "test" });
    const codes: Record<string, string | null> = {
      relation_certified: await codeOf(() => g.entities.unmerge(mergeId)),
      unsupported_store_version: unsupported,
    };
    await g.relations.uncertify(moved);
    await g.entities.unmerge(mergeId);
    const chained = (await g.entities.merge("company:acme", "company:globex")).merges[0]!.id;
    await g.entities.create("Initech", "Company");
    await g.entities.merge("company:initech", "company:acme");
    await g.entities.create("Bo", "Person");
    const bo = (await g.store.getNode(g.namespace, "Entity", "person:bo"))!;
    await g.store.upsertNode(g.namespace, "Entity", "person:bo", { ...bo, retype_to: "person:ada" });
    await gs.insert.facts({
      ...PEOPLE,
      relations: [{ ...WORKS_AT, to_entity: "company:acme", event_time: "2024-01-01" }],
    });
    const retired = (await gs.relations.list()).items[0]!.id;
    await gs.insert.facts({ relations: [{ ...WORKS_AT, to_entity: "company:globex", event_time: "2025-01-01" }] });
    const liked = (await gs.preferences.create("person:ada", "employer", "company:acme")).id;
    await gs.preferences.create("person:ada", "employer", "company:acme", { stance: "disinterest" });
    await closedGraph.close();
    await closedStore.close();
    const hydradb = new HydraDBStore(CLOSED_PORT, { auth: "token" });
    const noToken = new HydraDBStore(CLOSED_PORT);
    const mapError = (store: HydraDBStore, code: string, message: string) =>
      raise(
        (store as unknown as { error(exc: unknown): StoreError }).error(Object.assign(new Error(message), { code })),
      );
    const busy = new FalkorDBStore();
    Object.assign(busy, {
      connection: new Lazy(async () => ({ graph: { query: () => Promise.reject(new Error("Query timed out")) } })),
    });
    const dropped = new FalkorDBStore();
    Object.assign(dropped, {
      connection: new Lazy(async () => ({
        graph: { query: () => Promise.reject(new Error("Socket closed unexpectedly")) },
      })),
    });
    const strict = { schema: { entities: [{ name: "Person" }] }, schema_mode: "strict" as const };
    const bare = new SelfGraph(g.store, { namespace: uniqueNs("bare"), schema_mode: "strict" });
    const versioned = uniqueNs("versioned");
    await new SelfGraph(g.store, { namespace: versioned, schema: { version: "2" } }).entities.create("Ann", "Person");
    const outdated = new SelfGraph(g.store, { namespace: versioned, schema: { version: "1" } });
    const failing = { generate: () => Promise.reject(new Error("boom")) };
    const limited = { generate: () => Promise.reject(Object.assign(new Error("slow down"), { statusCode: 429 })) };
    const resolver = { resolve: async () => ({ target_id: "person:nobody", confidence: 1, reason: "test" }) };
    const triggers: Record<string, () => unknown> = {
      credential_in_project: () =>
        planInstall(["cursor"], {
          user: false,
          remove: false,
          command: "selfgraph",
          args: ["mcp"],
          settings: { llm_api_key: "private-key" },
          cwd: lockDir,
          home: lockDir,
        }),
      invalid_argument: () => g.entities.list({ limit: 0 }),
      unknown_key: () => parseOrThrow(Extraction, { entities: [{ name: "A", type: "Person", bogus: 1 }] }, "facts"),
      invalid_setting: () => checkSettings(settingsFromEnv({ store: "bogus" }, {})),
      llm_required: () => checkSettings(settingsFromEnv({ level: "max" }, {})),
      embedder_required: () => new SelfGraph(g.store, { seeds: "embeddings" }),
      schema_required: () => bare.entities.list(),
      schema_violation: () => g.insert.facts({ entities: [{ name: "Bo", type: "Robot" }] }, strict),
      schema_outdated: () => outdated.entities.create("Bo", "Person"),
      immutable_identity: () => g.entities.update("person:ada", { type: "Robot" }),
      unknown_reference: () => g.relations.create("person:ada", "KNOWS", "person:nobody"),
      external_id_conflict: () =>
        g.insert.facts({
          entities: [
            { name: "Crm Clash", type: "Person", external_ids: { crm: "A" } },
            { name: "Crm Clash", type: "Person", external_ids: { crm: "B" } },
          ],
        }),
      relation_invalidated: () => gs.relations.certify(retired, { by: "test" }),
      preference_invalidated: () => gs.preferences.update(liked, { strength: 0.5 }),
      merge_reverted: () => g.entities.unmerge(mergeId),
      merge_order: () => g.entities.unmerge(chained),
      unfinished_move: () => g.entities.retype("person:bo", "Robot"),
      invalid_cursor: () => g.entities.list({ cursor: "bogus" }),
      invalid_resolver_decision: () =>
        g.insert.facts({ entities: [{ name: "Cy", type: "Person" }] }, { resolver: resolver as never }),
      read_only_query: () => TOOLS.find((t) => t.name === "run_cypher")!.run(g, { query: "CREATE (n)" } as never),
      remote_code_disabled: () =>
        TOOLS.find((t) => t.name === "index_code")!.run(g, { paths: ["https://example.test/team/app.git"] } as never),
      profile_required: async () => {
        await configure(settingsFromEnv({ tools: "core" }));
        try {
          return await TOOLS.find((t) => t.name === "insert_text")!.run(g, {
            text: "x",
            source_id: "s",
            replace_source: true,
          } as never);
        } finally {
          await configure();
        }
      },
      unbound_variable: () => g.query({ nodes: [{ var: "n" }], select: ["m.id"] }),
      unsupported_plan: () => g.query({ nodes: [], select: ["n.id"] }),
      tool_not_served: () => raise(unknownTool("insert_text", true, "core", true)),
      cypher_query_limit: () => g.runCypher(`RETURN 1 // ${" ".repeat(65_536)}`),
      cypher_run_limit: () => g.runCypher("UNWIND [1, 2] AS i RETURN i", null, { max_rows: 1 }),
      scan_too_large: () => g.maintenance.duplicateEntities({ max_comparisons: 1 }),
      delete_limit: () => g.maintenance.prune({ older_than: new Date(), max_delete: 0, dry_run: false }),
      missing_package: () =>
        buildLlmClient({ provider: "cerebras", model: "m", api_key: "k" }).generate({
          system: "",
          user: "x",
          output: z.object({ ok: z.boolean() }),
        }),
      outdated_package: () => withKuzuVersion("0.11.2", () => new KuzuStore(join(lockDir, "old")).initialize()),
      not_found: () => g.entities.delete("person:nobody"),
      already_exists: () => g.entities.create("Ada", "Person"),
      extraction_failed: () => new SelfGraph(g.store, { llm: failing }).insert.text("Ada."),
      llm_rate_limited: () => new SelfGraph(g.store, { llm: limited }).insert.text("Ada."),
      llm_auth_failed: () => callProvider(401),
      llm_model_not_found: () => callProvider(404),
      invalid_llm_output: () =>
        new SelfGraph(g.store, { llm: { generate: async () => ({ nothing: 1 }) } as never }).insert.text("Ada."),
      invalid_prompt_template: () =>
        new SelfGraph(g.store, { prompts: { entities: { version: "v1", system: "s", user: "no placeholder" } } }),
      invalid_stored_data: () => decodeEntity({ id: "person:broken", ns: "codes" }),
      query_failed: () => g.runCypher("RETURN ("),
      inexact_value: () => g.runCypher("RETURN cast('-0.05' AS DECIMAL(5,2))"),
      graph_closed: () => closedGraph.entities.list(),
      store_closed: () => new SelfGraph(closedStore).entities.list(),
      store_unreachable: () => new SelfGraph(new Neo4jStore(CLOSED_PORT, { auth: ["neo4j", "pw"] })).entities.list(),
      store_locked: async () => {
        const path = join(lockDir, "g.kuzu");
        const release = await holdKuzuLock(path);
        try {
          await new SelfGraph(new KuzuStore(path)).entities.list();
        } finally {
          await release();
        }
      },
      store_migration_required: () => {
        const home = join(lockDir, "left");
        vi.stubEnv("HOME", home);
        vi.stubEnv("USERPROFILE", home);
        const cwd = vi.spyOn(process, "cwd").mockReturnValue(home);
        try {
          mkdirSync(join(home, ".selfgraph"), { recursive: true });
          writeFileSync(defaultStorePath(), "");
          return buildStore(DEFAULT_SETTINGS);
        } finally {
          cwd.mockRestore();
          vi.unstubAllEnvs();
        }
      },
      store_not_started: async () => {
        const home = join(lockDir, "nonode");
        mkdirSync(home, { recursive: true });
        for (const key of ["HOME", "USERPROFILE", "PATH"]) vi.stubEnv(key, home);
        const cwd = vi.spyOn(process, "cwd").mockReturnValue(home);
        const graph = buildGraph({ ...DEFAULT_SETTINGS, store: "hydradb" });
        try {
          await graph.initialize();
        } finally {
          await graph.close();
          cwd.mockRestore();
          vi.unstubAllEnvs();
        }
      },
      store_auth_failed: () => mapError(noToken, "Neo.ClientError.Security.Unauthorized", ""),
      database_not_found: () => mapError(hydradb, "", "database does not exist"),
      plan_limit: () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("{}", { status: 402 }));
        return new HydraDBCloudStore("acme", { api_key: "key" }).runCypher("RETURN 1");
      },
      wrong_engine: () => mapError(hydradb, "", "unsupported protocol version"),
      read_only_store: () => raise(readOnlyStore("upsertNode")),
      unsupported_read: () => raise(unsupportedRead("count every row")),
      inconsistent_snapshot: () => raise(inconsistentSnapshot("Neo4jStore")),
      graph_unavailable: () => raise(graphUnavailable("work", "cannot be read by this login")),
      write_too_large: () => hydradb.upsertNode("n", "Entity", "x", { id: "x", blob: "x".repeat(3_000_000) }),
      write_conflict: () => mapError(hydradb, "", "transaction conflict"),
      store_busy: () => busy.runCypher("RETURN 1"),
      connection_lost: () => dropped.runCypher("RETURN 1"),
      internal_error: () => raise(internalError(new Error("boom"))),
    };
    for (const [code, call] of Object.entries(triggers)) codes[code] = await codeOf(call);
    expect(codes).toEqual(Object.fromEntries(Object.keys(HINTS).map((code) => [code, code])));
  }, 60_000);

  it("reports a dropped connection as retryable and a failed connect as unreachable", () => {
    const uri = "bolt://127.0.0.1:7687";
    const dropped = [
      "Failed to read from defunct connection IPv4Address(('127.0.0.1', 7687))",
      "Failed to connect to server. Caused by: read ECONNRESET",
      "Connection was closed by server",
    ];
    const failed = [
      "Couldn't connect to 127.0.0.1:7687:\nConnection to 127.0.0.1:7687 closed with incomplete handshake",
      "Failed to connect to server. Caused by: connect ECONNREFUSED 127.0.0.1:7687",
    ];
    const mapped = [...dropped, ...failed].map((message) =>
      queryError(Object.assign(new Error(message), { code: "ServiceUnavailable" }), uri, null, "Cypher", () => false),
    );
    expect(mapped.map((e) => [e.constructor.name, e.code, e.retryable])).toEqual([
      ...Array(3).fill(["TransientError", "connection_lost", true]),
      ...Array(2).fill(["StoreError", "store_unreachable", false]),
    ]);
    expect(mapped[2]?.message).toBe("lost the connection to bolt://127.0.0.1:7687: Connection was closed by server");
  });

  it("retries a uniqueness violation only on SelfGraph's own key", () => {
    const neo4jConstraint = "Neo.ClientError.Schema.ConstraintValidationFailed";
    const memgraph = "Memgraph.ClientError.MemgraphError.MemgraphError";
    const cases: [string, string, boolean][] = [
      [neo4jConstraint, "Node(7) already exists with label `Employee` and property `name` = 'Jane Doe'", false],
      [neo4jConstraint, "Node(7) already exists with label `Entity` and properties `id` = 'p:j', `ns` = 'x'", true],
      [memgraph, "Unable to commit due to unique constraint violation on :Employee(name)", false],
      [memgraph, "Unable to commit due to unique constraint violation on :Entity(id, ns)", true],
    ];
    const mapped = cases.map(([code, message]) =>
      queryError(Object.assign(new Error(message), { code }), "bolt://h:1", null, "Cypher", cypherTransient),
    );
    expect(mapped.map((e) => [e.retryable, e.code])).toEqual(
      cases.map(([, , retryable]) => [retryable, retryable ? "write_conflict" : "query_failed"]),
    );
  });

  it("does not retry a lost commit reply or an out of memory error, and retries a node deleted under a write", async () => {
    const bolt = (fail: { error?: Error; commit?: Error; down?: boolean }) => {
      const reply = () => {
        const summary = { counters: { updates: () => ({}) } };
        return Object.assign(Promise.resolve({ records: [], summary }), { keys: async () => [] });
      };
      const tx = {
        run: () => {
          if (fail.error) throw fail.error;
          return reply();
        },
        commit: async () => {
          if (fail.commit) throw fail.commit;
        },
        rollback: async () => undefined,
      };
      const session = { beginTransaction: () => tx, run: tx.run, close: async () => undefined };
      const store = new Neo4jStore("bolt://127.0.0.1:1");
      Object.assign(store, {
        driver: {
          session: () => session,
          close: async () => undefined,
          getServerInfo: async () => {
            if (fail.down) throw fail.commit;
            return {};
          },
        },
      });
      return store;
    };
    const failed = async (store: Neo4jStore) =>
      (await store
        .transaction((tx: GraphPrimitives) => tx.upsertNode("ns", "Source", "s", { id: "s", ns: "ns" }))
        .catch((e: unknown) => e)) as StoreError;
    const drop = Object.assign(new Error("read ECONNRESET"), { code: "SessionExpired" });
    for (const down of [false, true]) {
      const lost = await failed(bolt({ commit: drop, down }));
      expect([lost.code, lost.retryable]).toEqual(["connection_lost", false]);
      expect(lost.message).toContain("the write may already be stored");
    }
    expect(HINTS.connection_lost).toContain("read it back first");
    const limit = "dbms.memory.transaction.total.max threshold reached";
    const oom = Object.assign(new Error(limit), { code: "Neo.TransientError.General.MemoryPoolOutOfMemoryError" });
    const memory = await failed(bolt({ error: oom }));
    expect([memory.code, memory.retryable]).toEqual(["write_too_large", false]);
    expect(memory.message).toContain(limit);
    expect(memory.message).toContain("split the write");
    const gone = Object.assign(new Error("Unable to load NODE 4:abc:12."), {
      code: "Neo.ClientError.Statement.EntityNotFound",
    });
    const deleted = await failed(bolt({ error: gone }));
    expect([deleted.code, deleted.retryable]).toEqual(["write_conflict", true]);
  });

  it("splits Bolt writes by size, refuses a row too large, and names the store a server refuses", async () => {
    const sent: [string, { rows?: unknown[] }][] = [];
    const summary = { counters: { updates: () => ({}) } };
    let error: Error | null = null;
    const run = (query: string, params: { rows?: unknown[] }) => {
      sent.push([query, params]);
      if (error) throw error;
      return Object.assign(Promise.resolve({ records: [], summary }), { keys: async () => [] });
    };
    const tx = { run, commit: async () => undefined, rollback: async () => undefined };
    const session = { beginTransaction: () => tx, run, close: async () => undefined };
    const store = new Neo4jStore("bolt://127.0.0.1:1");
    Object.assign(store, {
      driver: { session: () => session, close: async () => undefined, getServerInfo: async () => ({}) },
    });
    const rows = Array.from({ length: 5 }, (_, i) => [`s${i}`, { id: `s${i}`, ns: "ns", text: "x".repeat(3_000_000) }]);
    await store.transaction((t) => t.upsertNodes("ns", "Source", rows as [string, Record<string, unknown>][]));
    expect(sent.filter(([query]) => query.includes("UNWIND")).map(([, params]) => params.rows?.length)).toEqual([
      2, 2, 1,
    ]);
    const big = { id: "s", ns: "ns", text: "x".repeat(9_000_000) };
    for (const huge of [
      (t: GraphPrimitives) => t.upsertNode("ns", "Source", "s", big),
      (t: GraphPrimitives) => t.upsertNodes("ns", "Source", [["s", big]]),
      (t: GraphPrimitives) => t.createEdge("ns", "KNOWS", "Entity", "a", "Entity", "b", big),
      (t: GraphPrimitives) => t.createEdges("ns", "Entity", "Entity", [["KNOWS", "a", "b", big]]),
      (t: GraphPrimitives) => t.updateCurrentEdge("ns", "s", big),
    ]) {
      sent.length = 0;
      const refusal = await store.transaction<unknown>(huge).catch((e: unknown) => e);
      expect([(refusal as StoreError).code, sent.length]).toEqual(["write_too_large", 0]);
    }
    error = Object.assign(new Error("Invalid input 'CONSTRAINT'"), { code: "Neo.ClientError.Statement.SyntaxError" });
    const refused = (await store.initialize().catch((e: unknown) => e)) as StoreError;
    expect(refused.code).toBe("wrong_engine");
    expect(refused.message).toContain("use store 'hydradb'");
  });

  it("reads a failed connection in plain words", () => {
    const bolt = (cause: string) => new Error(`Failed to connect to server. Caused by: ${cause}`);
    expect([
      connectionReason(bolt("getaddrinfo ENOTFOUND nohost.invalid")),
      connectionReason(bolt("connect ECONNREFUSED 127.0.0.1:1")),
    ]).toEqual(["host not found", "connection refused"]);
  });

  it("escapes control characters in a failed query", async () => {
    expect(escapeControls("a\x1b[2Jb\nc\td\x00\x7f\x85e")).toBe("a\\x1b[2Jb\\nc\\td\\x00\\x7f\\x85e");
    expect(escapeControls("a\u202eb")).toBe("a\\u202eb");
    expect(escapeControls("a\u200bb\u200cc\u200dd\ufeffe")).toBe("a\\u200bb\\u200cc\\u200dd\\ufeffe");
    expect(escapeControls("a\u2066b\u2069c")).toBe("a\\u2066b\\u2069c");
    expect(escapeControls("hello world")).toBe("hello world");
    const detail = kuzuError(new Error("a\tb  c\x85d\u202ee"), "Kuzu query failed");
    expect(detail.message).toBe("Kuzu query failed: a\\tb c\\x85d\\u202ee");
    expect(detail.message).not.toContain("\t");
    expect(detail.message).not.toContain("\x85");
    expect(detail.message).not.toContain("\u202e");
    const g = open();
    try {
      await g.runCypher("RETURN (\x1b[2J");
      expect.unreachable();
    } catch (exc) {
      const err = exc as SelfGraphError;
      expect(err.code).toBe("query_failed");
      expect(err.message).not.toContain("\x1b");
      expect(err.message).toContain("\\x1b");
    }
  });

  it("carries the code, hint, retryability, and both docs links", () => {
    expect(new NotFoundError("Entity", "person:nobody").toJSON()).toEqual({
      error: "Entity 'person:nobody' does not exist",
      error_type: "NotFoundError",
      code: "not_found",
      retryable: false,
      ...errorLinks("not_found"),
    });
    expect([new TransientError().retryable, new StoreError().retryable]).toEqual([true, false]);
    const [guide, section] = new NotFoundError("Entity", "person:nobody").agentGuide.split("#");
    expect([isAbsolute(guide!), section]).toEqual([true, "not_found"]);
    expect(readFileSync(guide!, "utf8")).toContain("#### `not_found`");
  });

  it("reports a value JSON cannot hold with a documented message", async () => {
    const g = open();
    class Foo {}
    const part = DOCS.slice(DOCS.indexOf("\n## Messages\n"));
    const documented = new Set([...part.matchAll(/^\|.*\| `([^`]+)` \|$/gm)].map((m) => m[1]));
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, new Foo()]) {
      const error = await g.entities
        .create("Ada", "Person", { properties: { score: value as never } })
        .catch((e: Error) => e);
      expect(documented).toContain((error as Error).message.replace("properties", "<field>"));
    }
  });

  it("names the namespace and the closest id of the type for a missing entity", async () => {
    const g = open();
    await g.insert.facts({
      entities: [
        { name: "Ada", type: "Person" },
        { name: "Acme", type: "Company" },
      ],
    });
    await expect(g.entities.update("person:ad", { name: "Ad" })).rejects.toThrow(
      `Entity 'person:ad' does not exist in namespace '${g.namespace}'; did you mean 'person:ada'?`,
    );
    await expect(g.entities.delete("person:zzzz")).rejects.toThrow(
      new RegExp(`^Entity 'person:zzzz' does not exist in namespace '${g.namespace}'$`),
    );
    await g.insert.facts({
      entities: [
        { name: "Belxy", type: "Person" },
        { name: "Kelvo", type: "Person" },
      ],
    });
    await expect(g.entities.delete("person:belvo")).rejects.toThrow(/; did you mean 'person:kelvo'\?$/);
    const filler = Array.from({ length: 500 }, (_, i) => ({
      name: `A${String(i).padStart(3, "0")}`,
      type: "Person",
    }));
    await g.insert.facts({ entities: filler });
    await g.insert.facts({ entities: [{ name: "Zelda", type: "Person" }] });
    for (const typo of ["person:zeld", "person:zalda"]) {
      await expect(g.entities.delete(typo)).rejects.toThrow(/; did you mean 'person:zelda'\?$/);
    }
  });

  it("names the namespace and the closest id of a missing entity on reads", async () => {
    const g = open();
    await g.insert.facts({
      entities: [
        { name: "Ada Lovelace", type: "Person" },
        { name: "Acme", type: "Company" },
      ],
    });
    const message = `Entity 'person:ada-lovelac' does not exist in namespace '${g.namespace}'; did you mean 'person:ada-lovelace'?`;
    for (const read of [
      () => g.neighbors("person:ada-lovelac"),
      () => g.findPath("person:ada-lovelac", "company:acme"),
      () => g.findPath("company:acme", "person:ada-lovelac"),
      () => g.retrieve(null, { entity_ids: ["company:acme", "person:ada-lovelac"] }),
    ]) {
      await expect(read()).rejects.toMatchObject({ code: "not_found", message });
    }
  });

  it.each([
    [{ entities: [{ name: "Ada", type: "Person", bogus: 1 }] }, "unknown_key", "entities[0].bogus"],
    [{ entities: [{ type: "Person" }] }, "invalid_argument", "entities[0].name"],
  ] as const)("names the field at fault in %o", (facts, code, field) => {
    expect(() => parseOrThrow(Extraction, facts, "facts")).toThrow(expect.objectContaining({ code, field }));
  });

  it.each([
    [{ store: "bogus" }, "invalid_setting", "store"],
    [{ level: "max" }, "llm_required", undefined],
    [{ llm_timeout: "-1" }, "invalid_setting", "llm_timeout"],
  ] as const)("fails settings %o with %s", (overrides, code, field) => {
    expect(() => checkSettings(settingsFromEnv(overrides, {}))).toThrow(expect.objectContaining({ code, field }));
  });
});
it("raises cypher_run_limit when a FalkorDB result reaches the server RESULTSET_SIZE", async () => {
  const threeRows = (cap: number | Error): FalkorDBStore => {
    const query = async () => ({ headers: ["x"], data: [{ x: 1 }, { x: 2 }, { x: 3 }] });
    const configGet = async () => {
      if (cap instanceof Error) throw cap;
      return ["RESULTSET_SIZE", cap];
    };
    const connection = new Lazy(async () => ({ graph: { query }, client: { configGet } }));
    return Object.assign(new FalkorDBStore(), { connection });
  };
  await expect(threeRows(3).runCypher("RETURN 1", null, { max_rows: 10 })).rejects.toMatchObject({
    code: "cypher_run_limit",
    field: undefined,
    message:
      "run_cypher stopped the query at the FalkorDB server's RESULTSET_SIZE cap of 3 rows, which drops any rows past it",
  });
  const under: Array<[number | Error, number | null]> = [
    [-1, null],
    [4, null],
    [new Error("denied"), null],
    [3, 2],
  ];
  for (const [cap, max_rows] of under) {
    expect((await threeRows(cap).runCypher("RETURN 1", null, { max_rows })).rows).toHaveLength(3);
  }
});

it("warns once when it cannot read the FalkorDB RESULTSET_SIZE", async () => {
  for (const [reply, reason] of [
    [new Error("no permissions"), "no permissions"],
    [["RESULTSET_SIZE"], "the reply holds no number"],
  ] as const) {
    const query = async () => ({ headers: ["x"], data: [{ x: 1 }] });
    const configGet = async () => {
      if (reply instanceof Error) throw reply;
      return reply;
    };
    const connection = new Lazy(async () => ({ graph: { query }, client: { configGet } }));
    const store: FalkorDBStore = Object.assign(new FalkorDBStore(), { connection });
    const logged: string[][] = [];
    const previous = setLogger((message, level) => logged.push([level, message]));
    try {
      for (let i = 0; i < 2; i++) expect((await store.runCypher("RETURN 1")).rows).toHaveLength(1);
    } finally {
      setLogger(previous);
    }
    expect(logged).toEqual([
      [
        "warning",
        "could not read RESULTSET_SIZE from FalkorDB at localhost:6379, so run_cypher cannot tell when the server " +
          `cuts a result short: ${reason}`,
      ],
    ]);
  }
});

it("logs a failed batch endpoint lookup at debug", async () => {
  const store = new KuzuStore(":memory:", { max_db_size: 1 << 30, buffer_pool_size: 64 << 20 });
  const graph = new SelfGraph(store);
  await graph.insert.facts(PEOPLE);
  Object.assign(store, {
    nodesExist: async () => {
      throw new StoreError("batch refused");
    },
  });
  const logged: string[][] = [];
  const previous = setLogger((message, level) => logged.push([level, message]));
  try {
    await graph.insert.facts({ relations: [{ ...WORKS_AT, to_entity: "company:acme" }] });
  } finally {
    setLogger(previous);
    await graph.close();
  }
  expect(logged.filter(([, message]) => message.startsWith("batch"))).toEqual([
    ["debug", "batch endpoint lookup failed, so endpoints are checked one at a time: batch refused"],
  ]);
});

it("handles joined writes and failures during the final HydraDB drain", async () => {
  for (const outcome of drainOutcomes) {
    const mixed = outcome.startsWith("mixed_");
    const kind = outcome.replace(/^mixed_/, "") as "ok" | "query_failed" | "write_conflict" | "no_reply";
    const { store, send, sentIds } = leaseClient();
    const events = new EventEmitter();
    let task!: Promise<void>;
    if (mixed) send.mockRejectedValueOnce(drainError("query_failed"));
    send.mockImplementationOnce(async () => {
      events.emit("draining");
      await task;
      if (kind !== "ok") throw drainError(kind);
      return { rows: [] };
    });
    const write = store.transaction(async (tx) => {
      await tx.upsertNode("ns", "Source", "first", { id: "first" });
      if (mixed) await tx.upsertNode("ns", "Source", "second", { id: "second" });
      task = store.transaction(async (child) => {
        await once(events, "draining");
        await child.upsertNode("ns", "Source", "late", { id: "late" });
      });
    });
    if (kind === "ok") await write;
    else await expect(write).rejects.toMatchObject({ code: drainError(kind).code });
    await task;
    await store.transaction(async () => {});
    expect(sentIds, outcome).toEqual(
      mixed ? ["first", "second"] : kind === "ok" || kind === "query_failed" ? ["first", "late"] : ["first"],
    );
  }
});

it("only terminal read drain errors stop later HydraDB writes", async () => {
  for (const outcome of drainFailures) {
    const { store, send, sentIds } = leaseClient();
    const events = new EventEmitter();
    send.mockImplementationOnce(async () => {
      events.emit("draining");
      await once(events, "queued");
      throw drainError(outcome);
    });
    const write = store.transaction(async (tx) => {
      await tx.upsertNode("ns", "Source", "first", { id: "first" });
      const draining = once(events, "draining");
      const reader = store.nodeExists("ns", "Source", "first");
      await draining;
      await tx.upsertNode("ns", "Source", "second", { id: "second" });
      events.emit("queued");
      await expect(reader).rejects.toMatchObject({ code: drainError(outcome).code });
    });
    await expect(write).rejects.toMatchObject({ code: drainError(outcome).code });
    expect(sentIds, outcome).toEqual(outcome === "query_failed" ? ["first", "second"] : ["first"]);
  }
});

it("never loses a joined HydraDB write across finalization microtasks", async () => {
  const defer = async (ticks: number, fn: () => void) => {
    for (let i = 0; i < ticks; i++) await Promise.resolve();
    fn();
  };
  for (const hasOwnerWrite of [false, true]) {
    for (let ticks = 0; ticks <= 4; ticks++) {
      const { store, send, sentIds } = leaseClient();
      const events = new EventEmitter();
      const wake = () => events.emit("go");
      let [joined, bg] = [Promise.resolve(), Promise.resolve()];
      if (hasOwnerWrite) {
        send.mockImplementationOnce(async () => {
          void defer(ticks, wake);
          return { rows: [] };
        });
      }
      await store.transaction(async (tx) => {
        if (hasOwnerWrite) await tx.upsertNode("ns", "Source", "first", { id: "first" });
        const ready = once(events, "go");
        joined = store.transaction((c) => ready.then(() => c.upsertNode("ns", "Source", "second", { id: "second" })));
        bg = ready.then(() => store.transaction((n) => n.upsertNode("ns", "Source", "fresh", { id: "fresh" })));
        if (!hasOwnerWrite) void defer(ticks, wake);
      });
      const res = await joined.then(
        () => "ok",
        (e: unknown) => (e instanceof StoreError ? e.code : e),
      );
      await bg;
      if (hasOwnerWrite) expect(sentIds).toContain("first");
      expect(res === "ok" ? sentIds.includes("second") : res === "write_conflict" && !sentIds.includes("second")).toBe(
        true,
      );
      expect(sentIds).toContain("fresh");
    }
  }
});

it.each(["same client", "second client", "queued before release"])(
  "keeps a joined HydraDB write on its lease (%s)",
  async (scenario) => {
    const owner = leaseClient();
    const { store, setLease, send, sentIds } = scenario === "same client" ? owner : leaseClient();
    const queuedBefore = scenario === "queued before release";
    const events = new EventEmitter();
    let [task, bg] = [Promise.resolve(), Promise.resolve()];
    await owner.store.transaction(async () => {
      const ready = once(events, "joined");
      task = store.transaction(async (tx) => {
        if (queuedBefore) await tx.upsertNode("ns", "Source", "x", { id: "x" });
        events.emit("joined");
        await once(events, "released");
        await expect(store.readSnapshot((r) => r.runCypher("MATCH (n) RETURN n"))).rejects.toMatchObject({
          code: "inconsistent_snapshot",
        });
        if (!queuedBefore) await tx.upsertNode("ns", "Source", "x", { id: "x" });
      });
      bg = once(events, "released").then(() =>
        store.transaction((tx) => tx.upsertNode("ns", "Source", "fresh", { id: "fresh" })),
      );
      await ready;
    });
    if (queuedBefore) await store.transaction(async () => {});
    events.emit("released");
    await expect(task).rejects.toMatchObject({ code: "write_conflict" });
    await bg;
    expect(sentIds).toEqual(["fresh"]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(setLease).toHaveBeenCalledTimes(scenario === "second client" ? 1 : 2);
  },
);

it("stops a second HydraDB client when the write lease expires", async () => {
  const { store: first } = leaseClient(0);
  const { store: second, send } = leaseClient();
  const write = first.transaction(() => second.transaction((tx) => tx.runCypher("CREATE (:Late)")));
  await expect(write).rejects.toMatchObject({ code: "write_conflict" });
  expect(send).not.toHaveBeenCalled();
});

it("stops a FalkorDB write once its lease is not renewed", async () => {
  for (const renewal of [0, new Error("down"), 1]) {
    const sent: string[] = [];
    const query = async (text: string) => {
      sent.push(text);
      return { headers: [], data: [] };
    };
    const sendCommand = async ([command, script]: string[]) => {
      if (command !== "EVAL") return "OK";
      if (script!.includes("pexpire") && renewal instanceof Error) throw renewal;
      return renewal;
    };
    const store: FalkorDBStore = Object.assign(new FalkorDBStore(), {
      connection: new Lazy(async () => ({ graph: { query }, client: {} })),
      lease: new Lazy(async () => ({ sendCommand })),
    });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    const wait = async () => {
      for (let i = 0; i < 4; i++) await vi.advanceTimersByTimeAsync(3_000);
    };
    try {
      const write = store.transaction(async (tx) => {
        await tx.runCypher("CREATE (:First)");
        await wait();
        const second = new FalkorDBStore();
        Object.assign(second, { connection: new Lazy(async () => ({ graph: { query }, client: {} })) });
        const joined = second.transaction((next) => next.runCypher("CREATE (:Joined)"));
        if (renewal === 1) await joined;
        else await expect(joined).rejects.toMatchObject({ code: "write_conflict" });
        await tx.runCypher("CREATE (:Late)");
      });
      if (renewal === 1) {
        await write;
        await store.readSnapshot(wait);
        expect(sent).toEqual(["CREATE (:First)", "CREATE (:Joined)", "CREATE (:Late)"]);
        continue;
      }
      await expect(write).rejects.toMatchObject({
        code: "write_conflict",
        message: "lost the write lease on FalkorDB graph selfgraph, so another writer may hold it; retry the write",
      });
      await expect(store.readSnapshot(wait)).rejects.toMatchObject({ code: "write_conflict" });
    } finally {
      vi.useRealTimers();
    }
    await store.runCypher("CREATE (:After)");
    expect(sent).toEqual(["CREATE (:First)", "CREATE (:After)"]);
  }
});

describe("small error and message fixes", () => {
  const open = freshGraphs(KUZU_SPEC, "small");
  const failure = async (call: Promise<unknown>) =>
    (await call.then(
      () => null,
      (e: unknown) => e,
    )) as { message: string; code: string; field?: string; cause?: unknown } | null;

  it("says a deleted id was deleted and suggests nothing", async () => {
    const g = open();
    await g.insert.facts({ entities: ["Ann", "Ana"].map((name) => ({ type: "Person", name })) });
    await g.entities.delete("person:ana");
    expect((await failure(g.neighbors("person:ana")))?.message).toBe(
      `Entity 'person:ana' does not exist in namespace '${g.namespace}'; it was deleted`,
    );
  });

  it("names the stored entity when a create shares its id", async () => {
    const g = open();
    await g.entities.create("C++", "Language");
    expect((await failure(g.entities.create("C plus plus", "Language")))?.message).toBe(
      "Entity 'language:c-plus-plus' already exists as 'C++', which has the same id as 'C plus plus'",
    );
  });

  it("wraps a failing context renderer with its field and cause", async () => {
    const g = open();
    await g.insert.facts({ entities: [{ type: "Person", name: "Ann" }] });
    const exc = await failure(
      g.retrieve("Ann", {
        context_format: () => {
          throw new RangeError("boom");
        },
      }),
    );
    expect([exc?.message, exc?.field, exc?.cause instanceof RangeError]).toEqual([
      "context renderer failed: boom",
      "context_format",
      true,
    ]);
  });

  it("keeps an SDK error a context renderer throws, one of the other package build included", async () => {
    const g = open();
    await g.insert.facts({ entities: [{ type: "Person", name: "Ann" }] });
    vi.resetModules();
    const other = await import("../src/errors.js");
    expect(other.TransientError).not.toBe(TransientError);
    for (const thrown of [new TransientError("busy"), new other.TransientError("busy")]) {
      const context_format = () => {
        throw thrown;
      };
      expect(await failure(g.retrieve("Ann", { context_format }))).toBe(thrown);
    }
    const foreign = Object.assign(new Error("gone"), { code: "not_found" });
    const exc = await failure(
      g.retrieve("Ann", {
        context_format: () => {
          throw foreign;
        },
      }),
    );
    expect([exc?.code, exc?.cause]).toEqual(["invalid_argument", foreign]);
  });

  it("treats null options as no options", async () => {
    const g = open();
    await g.insert.facts({ entities: [{ type: "Person", name: "Ann" }] });
    expect((await g.retrieve("Ann", null as never)).seeds[0]?.id).toBe("person:ann");
    expect((await g.search("Ann", null as never)).hits[0]?.id).toBe("person:ann");
    expect((await g.neighbors("person:ann", null as never)).start.id).toBe("person:ann");
  });

  it("says what a row event_time takes and stores a BigInt property as entities.update does", async () => {
    const g = open();
    const relations = [{ from_entity: "person:ann", type: "KNOWS", to_entity: "person:bob", event_time: 5 as never }];
    const entities = ["Ann", "Bob"].map((name) => ({ type: "Person", name }));
    expect((await failure(g.insert.facts({ entities, relations })))?.message).toBe(
      "invalid facts: relations[0].event_time: expected an ISO 8601 string or a datetime, got number",
    );
    await g.insert.facts({
      entities: [{ type: "Person", name: "Cy", properties: { n: 5n, deep: [{ n: 6n }] } as never }],
    });
    expect((await g.entities.get("person:cy"))?.properties).toEqual({ n: 5, deep: [{ n: 6 }] });
  });

  it("names the property of an unsafe integer and prints no rounded value", async () => {
    const g = open();
    const exc = await failure(
      g.insert.facts({ entities: [{ type: "Person", name: "Cy", properties: { big: 2 ** 53 + 1 } }] }),
    );
    expect([exc?.message, exc?.field]).toEqual([
      "entity property and external id integer is outside the safe range; store 'big' as a string",
      "big",
    ]);
  });

  it("says null keeps the value in an update, and names clear where it applies", async () => {
    const g = open();
    await g.insert.facts({
      entities: [
        { type: "Person", name: "Ann" },
        { type: "Company", name: "Acme" },
      ],
    });
    const rel = await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    expect((await failure(g.relations.update(rel.id, { event_time: null })))?.message).toBe(
      "nothing to update; null keeps the stored value of event_time",
    );
    expect((await failure(g.relations.updateMany([{ id: rel.id, set_properties: null }])))?.message).toBe(
      "nothing to update; null keeps the stored value of set_properties",
    );
    const pref = await g.preferences.create("person:ann", "employer", "company:acme");
    expect((await failure(g.preferences.update(pref.id, { event_time: null })))?.message).toBe(
      "nothing to update; null keeps the stored value of event_time; list event_time in clear to remove the value",
    );
  });

  it("takes the diff options in second place", async () => {
    const g = open();
    await g.insert.facts({
      entities: [
        { type: "Person", name: "Ann" },
        { type: "Person", name: "Bob" },
      ],
    });
    const diff = await g.diff(new Date(0), { entity: "person:ann" });
    expect(diff.entities_created.map((e) => e.id)).toEqual(["person:ann"]);
  });

  it("says store takes a name when fromEnv gets a store object", () => {
    let exc: { message: string; field?: string } | null = null;
    try {
      SelfGraph.fromEnv({ store: new KuzuStore(":memory:") as never });
    } catch (e) {
      exc = e as { message: string; field?: string };
    }
    expect([exc?.message, exc?.field]).toEqual([
      "store takes a store name such as 'sqlite', got KuzuStore; pass a store object to SelfGraph(...) instead",
      "store",
    ]);
  });
});

it("gives actionable repair guidance for common coded errors", () => {
  for (const [code, hint] of [
    [
      "invalid_argument",
      "An argument, input field, or option has an invalid value. Use the message and `field` to locate it and supply the required type, format, or range.",
    ],
    [
      "unknown_key",
      "The call does not accept the key or option named in the message. Rename it to the `did you mean` suggestion when present; otherwise check the accepted keys for that call. Preserve the intended value.",
    ],
    [
      "invalid_setting",
      "A graph setting is missing or invalid. Correct the setting named by the message or `field` in the graph options, CLI flag, or corresponding `SELFGRAPH_*` environment variable, then reconnect.",
    ],
    [
      "schema_violation",
      "The write contains facts that do not match the strict schema. Correct the types, properties, endpoints, or relation counts identified in the message and retry the write. Ask the user before changing the schema or its mode.",
    ],
    [
      "unknown_reference",
      "An entity or relation id in the input does not exist in the active namespace. Correct the referenced id or namespace, or create the referenced object first when supported by the facts.",
    ],
    [
      "invalid_cursor",
      "The cursor is malformed or does not match this listing. Restart the listing without a cursor, then pass its returned `next_cursor` unchanged with the same filters.",
    ],
    [
      "not_found",
      "The requested object id was not found in the active namespace. Check the id and namespace in the message; use the `did you mean` id when present, or list objects in that namespace to find the correct id. Do not create a placeholder to bypass the error.",
    ],
    [
      "graph_closed",
      "This graph instance has been closed and cannot be reused. Create a new store and graph instance before making another call.",
    ],
    [
      "store_closed",
      "This store instance has been closed because the last SelfGraph using it closed or close() was called on the store. Open a new store for the next graph; do not reuse the closed store.",
    ],
    [
      "store_unreachable",
      "The connection to the backend failed. Check the host, port, and reason in the message, verify the server is running and reachable from this process, and correct the address or network access before retrying.",
    ],
    [
      "store_locked",
      "Another process has the embedded database open. On Linux and macOS, `lsof` with the file's path lists that process's id. Stop it, set `kuzu_busy_timeout` to wait for it, or use a different database path, then open the store again. Do not delete database files to release the lock.",
    ],
    [
      "store_auth_failed",
      "The backend credentials are missing or were rejected. Supply valid credentials with `auth`, `--auth`, or `SELFGRAPH_AUTH`, then reconnect. Keep credentials out of source code and error reports.",
    ],
    [
      "database_not_found",
      "The database named in the connection settings does not exist: the server has no database of that name, or read-only mode found no store file or graph to open. Correct the database name or path, or ask the user to create that database, then reconnect.",
    ],
    [
      "wrong_engine",
      "The server does not match the configured store backend. Check which engine is running at the configured host and port, then correct the `store` setting or server address before reconnecting.",
    ],
  ] as const) {
    const exc = new SelfGraphError("invalid input", { code });
    expect(exc.hint).toBe(hint);
    expect(exc.toJSON().hint).toBe(hint);
    expect(hint).not.toContain("\n");
  }
});
