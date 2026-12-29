import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";

import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PgHydraDBStore, SelfGraph, StoreError, type ValidationError } from "../src/index.js";
import { loadOptional } from "../src/internal/optional.js";
import { callTool, close, configure } from "../src/mcp.js";
import { buildStore, checkSettings, settingsFromEnv } from "../src/runtime.js";

const OWNER_URI = process.env.SG_PG_HYDRADB_URI ?? process.env.PG_HYDRADB_URI;
const PROJECT = "3f2b8c1e-8f5c-4c2a-9d7e-1a2b3c4d5e6f";
const SETUP = readFileSync(new URL("../../tests/fixtures/pg_hydradb_work.sql", import.meta.url), "utf8");
const setup = (s: string): string => SETUP.replaceAll("__SCHEMA__", s).replaceAll("__PROJECT__", PROJECT);

async function owner(sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
  const client = new pg.Client({ connectionString: OWNER_URI });
  await client.connect();
  try {
    const result = await client.query(sql, params.length ? params : undefined);
    return (Array.isArray(result) ? result.at(-1) : result).rows;
  } finally {
    await client.end();
  }
}

async function codeOf(call: () => Promise<unknown>): Promise<string> {
  try {
    await call();
  } catch (exc) {
    if (exc instanceof StoreError) return exc.code;
    throw exc;
  }
  throw new Error("no error");
}

it("refuses a uri that is not postgresql:// as connect does", () => {
  expect(() => new PgHydraDBStore("http://h/db", { graph: "g" })).toThrow(
    expect.objectContaining({
      message: "invalid Postgres address: the 'postgres' store expects a postgresql:// URI",
      code: "invalid_setting",
      field: "uri",
    }),
  );
});

it("a password in the uri query stays out of errors", () => {
  const store = new PgHydraDBStore("postgresql://127.0.0.1:1/app?user=reader&password=s3cr%23et", { graph: "work" });
  const refused = store.error(Object.assign(new Error("refused"), { code: "ECONNREFUSED", errno: -111 }));
  const rejected = store.error(
    Object.assign(new Error("password s3cr#et and s3cr%23et"), { code: "28P01", severity: "FATAL" }),
  );
  expect(refused.message).toBe("cannot reach Postgres at 'postgresql://127.0.0.1:1/app': connection refused");
  expect(() => new PgHydraDBStore("postgresql://reader:sec/ret@db/app", { graph: "work" })).toThrow(
    "unencoded character",
  );
  expect([rejected.code, rejected.message]).toEqual([
    "store_auth_failed",
    "Postgres rejected the login: password *** and ***",
  ]);
});

it("a malformed escape in a uri password keeps errors coded", () => {
  const store = new PgHydraDBStore("postgresql://127.0.0.1:1/app?user=reader&password=50%zz", { graph: "work" });
  const rejected = store.error(Object.assign(new Error("password 50%zz"), { code: "28P01", severity: "FATAL" }));
  expect([rejected.code, rejected.message]).toEqual(["store_auth_failed", "Postgres rejected the login: password ***"]);
});

it("seedCandidates reads an Arabic word once with and without the article", async () => {
  const store = new PgHydraDBStore("postgresql://h/db", { graph: "work" });
  const asked: string[] = [];
  Object.assign(store, {
    named: async (_ns: string, patterns: string[]) => {
      asked.push(...patterns);
      return [];
    },
  });
  const words = Array.from({ length: 12 }, (_, i) => `\u0645\u062f\u0631${String.fromCharCode(0x628 + i)}`);
  const prefixes = ["", "\u0627\u0644", "\u0628\u0627\u0644", "\u0648\u0627\u0644", "\u0644\u0644"];
  await store.seedCandidates(
    "default",
    prefixes.flatMap((p) => words.map((w) => p + w)),
  );
  expect(asked).toEqual(words.map((w) => `%${w}%`));
});

it("a seed limit below one is refused with its field", () => {
  for (const seedLimit of [0, -1, 1.5]) {
    expect(() => new PgHydraDBStore("postgresql://reader:pw@h/db", { graph: "work", seedLimit })).toThrow(
      expect.objectContaining({ field: "seed_limit", message: `seed_limit must be an integer >= 1, got ${seedLimit}` }),
    );
  }
});

it("a pool size below one is refused with its field", () => {
  for (const poolSize of [0, -1, 1.5]) {
    expect(() => new PgHydraDBStore("postgresql://reader:pw@h/db", { graph: "work", poolSize })).toThrow(
      expect.objectContaining({ field: "pool_size", message: `pool_size must be an integer >= 1, got ${poolSize}` }),
    );
  }
});

it("a statement timeout that is not a positive number of seconds is refused with its field", () => {
  const cases: [unknown, string][] = [
    [0, "0"],
    [-5, "-5"],
    [true, "True"],
    ["10", "'10'"],
    [Number.POSITIVE_INFINITY, "inf"],
    [Number.NaN, "nan"],
  ];
  for (const [statementTimeout, shown] of cases) {
    const options = { graph: "work", statementTimeout: statementTimeout as number };
    expect(() => new PgHydraDBStore("postgresql://reader:pw@h/db", options)).toThrow(
      expect.objectContaining({
        field: "statement_timeout",
        message: `statement_timeout must be a positive number of seconds, got ${shown}`,
      }),
    );
  }
});

it("a statement timeout past the Postgres cap is clamped to it", () => {
  const stored = [0.0001, 2.5, 3e6, 1e306].map((statementTimeout) => {
    const store = new PgHydraDBStore("postgresql://reader:pw@h/db", { graph: "work", statementTimeout });
    return (store as unknown as { timeoutMs: number }).timeoutMs;
  });
  expect(stored).toEqual([1, 2500, 2147483647, 2147483647]);
});

it("a host that accepts the connection but never answers fails initialize at the connect timeout", async () => {
  const silent = createServer(() => {});
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const port = (silent.address() as { port: number }).port;
  await loadOptional("pg", "pg is a dev dependency", StoreError);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const store = new PgHydraDBStore(`postgresql://reader:pw@127.0.0.1:${port}/db`, { graph: "work" });
    const started = store.initialize().catch((exc: StoreError) => exc);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(await Promise.race([started, "waiting"])).toBe("waiting");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(((await started) as StoreError).code).toBe("store_unreachable");
  } finally {
    vi.useRealTimers();
    silent.close();
  }
});

it("a connect timeout option sets how long initialize waits and the error says so", async () => {
  const silent = createServer(() => {});
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const port = (silent.address() as { port: number }).port;
  await loadOptional("pg", "pg is a dev dependency", StoreError);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const where = `postgresql://reader:pw@127.0.0.1:${port}/db`;
    const store = new PgHydraDBStore(where, { graph: "work", connectTimeout: 2.5 });
    const started = store.initialize().catch((exc: StoreError) => exc);
    await vi.advanceTimersByTimeAsync(3_000);
    const failed = (await started) as StoreError;
    expect([failed.code, failed.message]).toEqual([
      "store_unreachable",
      `cannot reach Postgres at 'postgresql://***@127.0.0.1:${port}/db': no answer in 2.5 seconds`,
    ]);
  } finally {
    vi.useRealTimers();
    silent.close();
  }
  expect(() => new PgHydraDBStore("postgresql://reader:pw@h/db", { graph: "work", connectTimeout: 0 })).toThrow(
    expect.objectContaining({ field: "connect_timeout" }),
  );
});

it("a connect timeout past the timer limit keeps waiting", async () => {
  const silent = createServer(() => {});
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const port = (silent.address() as { port: number }).port;
  await loadOptional("pg", "pg is a dev dependency", StoreError);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const where = `postgresql://reader:pw@127.0.0.1:${port}/db`;
    const started = new PgHydraDBStore(where, { graph: "work", connectTimeout: 3e6 }).initialize().catch((exc) => exc);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await Promise.race([started, "waiting"])).toBe("waiting");
    await vi.advanceTimersByTimeAsync(2 ** 31);
    expect(((await started) as StoreError).code).toBe("store_unreachable");
  } finally {
    vi.useRealTimers();
    silent.close();
  }
});

it("a connect timeout does not bound the wait for a busy connection", async () => {
  const sockets: Socket[] = [];
  let queried = () => {};
  const busy = new Promise<void>((resolve) => {
    queried = resolve;
  });
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.once("data", () => {
      socket.write(Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0, 0x5a, 0, 0, 0, 5, 0x49]));
      socket.once("data", queried);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await loadOptional("pg", "pg is a dev dependency", StoreError);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const options = { graph: "work", poolSize: 1, connectTimeout: 2.5 };
    const store = new PgHydraDBStore(`postgresql://reader:pw@127.0.0.1:${port}/db`, options);
    const started = store.initialize().catch((exc) => exc);
    await busy;
    const read = (store as unknown as { query(sql: string): Promise<unknown> }).query("SELECT 1").catch((exc) => exc);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await Promise.race([read, "waiting"])).toBe("waiting");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await read).toBeInstanceOf(StoreError);
    for (const socket of sockets) socket.destroy();
    expect(await started).toBeInstanceOf(StoreError);
  } finally {
    vi.useRealTimers();
    server.close();
  }
});

it("the postgres store needs a postgresql uri and a graph name", () => {
  const fail = (settings: Record<string, string>): ValidationError => {
    try {
      checkSettings(settingsFromEnv({ store: "postgres", ...settings }, {}));
    } catch (exc) {
      return exc as ValidationError;
    }
    throw new Error("accepted");
  };
  const badUri = fail({ uri: "bolt://reader:pw@h/db", database: "work" });
  const noGraph = fail({ uri: "postgresql://reader:pw@h/db" });
  expect([badUri.field, noGraph.field]).toEqual(["uri", "database"]);
  expect(badUri.message).toContain("expects a postgresql:// URI");
  expect(badUri.message).not.toContain("pw");
  expect(noGraph.message).toContain("needs the pg_hydradb graph name");
  const store = buildStore(
    settingsFromEnv({ store: "postgres", uri: "postgresql://reader:pw@h/db", database: "work" }, {}),
  );
  expect(store).toBeInstanceOf(PgHydraDBStore);
});

it("readiness lints each display column without a trigram index with the index to create", async () => {
  const vertices = [
    { label: "company", relname: "companies", key: "slug", key_type: "text", text_columns: ["slug", "name"] },
    { label: "odd", relname: 'Odd "T"', key: "id", key_type: "bigint", text_columns: ['say "hi"'] },
    { label: "person", relname: "people", key: "id", key_type: "bigint", text_columns: ["full_name"] },
    { label: "project", relname: "projects", key: "id", key_type: "uuid", text_columns: [] },
  ];
  const indexed: Record<string, string[]> = { company: ["slug", "name"], person: ["id"] };
  const answer = (query: string): Record<string, unknown>[] => {
    if (query.includes("FROM hydradb.graphs")) return [{ needs_refresh: null }];
    if (query.includes("gin_trgm_ops")) {
      return vertices.map((r) => ({ nspname: "s", trigram_columns: indexed[r.label] ?? [], ...r }));
    }
    if (query.includes("graph_vertex_tables")) return vertices.map((r) => ({ nspname: "s", readable: true, ...r }));
    return [];
  };
  const store = new PgHydraDBStore("postgresql://reader:secret@127.0.0.1:1/app", { graph: "work" });
  const internals = store as unknown as {
    pool: unknown;
    ready: boolean;
    starting: Promise<void>;
    loadRegistry: () => Promise<void>;
  };
  internals.pool = { query: async (query: string) => ({ rows: answer(query) }), end: async () => {} };
  await internals.loadRegistry();
  internals.ready = true;
  internals.starting = Promise.resolve();
  const ready = await new SelfGraph(store).readiness();
  expect([ready.ready, ready.reachable, ready.counts]).toEqual([true, true, null]);
  expect(ready.lint).toEqual([
    {
      code: "missing_trgm_index",
      severity: "info",
      count: 2,
      sample: [
        'CREATE INDEX "Odd ""T""_say ""hi""_trgm" ON "s"."Odd ""T""" USING gin ("say ""hi""" gin_trgm_ops);',
        'CREATE INDEX "people_full_name_trgm" ON "s"."people" USING gin ("full_name" gin_trgm_ops);',
      ],
    },
  ]);
  await store.close();
});

it("a table name two schemas share is a synonym only with its schema", async () => {
  const vertices = [
    { label: "employee", nspname: "hr", relname: "people", key: "id", key_type: "bigint", text_columns: [] },
    { label: "customer", nspname: "sales", relname: "people", key: "id", key_type: "bigint", text_columns: [] },
    { label: "project", relname: "projects", key: "id", key_type: "uuid", text_columns: [] },
    { label: "x", nspname: "public", relname: "hr_people", key: "id", key_type: "bigint", text_columns: [] },
  ];
  const answer = (query: string): Record<string, unknown>[] => {
    if (query.includes("FROM hydradb.graphs")) return [{ needs_refresh: null }];
    if (query.includes("graph_vertex_tables")) return vertices.map((r) => ({ nspname: "s", readable: true, ...r }));
    return [];
  };
  const store = new PgHydraDBStore("postgresql://reader:secret@127.0.0.1:1/app", { graph: "work" });
  const internals = store as unknown as {
    pool: unknown;
    ready: boolean;
    starting: Promise<void>;
    loadRegistry: () => Promise<void>;
  };
  internals.pool = { query: async (query: string) => ({ rows: answer(query) }), end: async () => {} };
  await internals.loadRegistry();
  internals.ready = true;
  internals.starting = Promise.resolve();
  const schema = await store.draftSchema();
  expect(schema.entities.map((e) => [e.name, e.synonyms])).toEqual([
    ["Employee", ["employee", "hr people"]],
    ["Customer", ["customer", "sales people"]],
    ["Project", ["project", "projects"]],
    ["X", ["x", "public hr people"]],
  ]);
  await store.close();
});

describe.skipIf(!OWNER_URI)("PgHydraDBStore", () => {
  let name = "";
  let reader = "";
  const graphs: SelfGraph[] = [];
  const open = (options = {}): SelfGraph => {
    const g = new SelfGraph(new PgHydraDBStore(reader, { graph: name, ...options }));
    graphs.push(g);
    return g;
  };

  beforeEach(async () => {
    name = `sg_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    await owner(setup(name));
    const url = new URL(OWNER_URI!);
    url.username = name;
    url.password = `pw-${name}`;
    reader = url.toString();
  });

  afterEach(async () => {
    for (const g of graphs.splice(0)) await g.close();
    await owner(`SELECT hydradb.drop_graph('${name}'); DROP SCHEMA ${name} CASCADE; DROP ROLE ${name};`);
  });

  it("retrieve from a question finds the rows that answer it", async () => {
    const result = await open().retrieve("who works at Acme");
    expect(result.seeds[0]!.id).toBe("company:acme");
    expect(result.context).toContain("GRAPH [unsourced] | Ann Lee -[WORKS_AT]-> Acme");
    expect(result.context).toContain("GRAPH [unsourced] | Chloé Durand -[WORKS_AT]-> Acme");
    expect(result.seeds.map((s) => s.id)).not.toContain("company:globex");
    expect("truncated" in result).toBe(false);
  });

  it("entity ids, neighbors, paths, and the schema draft read the tables", async () => {
    const g = open();
    expect((await g.entities.get("person:4"))!.name).toBe("4");
    expect((await g.entities.get(`project:${PROJECT}`))!.type).toBe("Project");
    const seeded = await g.retrieve(null, { entity_ids: ["person:1"], depth: 1 });
    expect(new Set(seeded.subgraph.entities.map((e) => e.id))).toEqual(
      new Set(["person:1", "person:2", "company:acme", `project:${PROJECT}`]),
    );
    const near = await g.neighbors("person:3");
    expect(near.neighbors.map((n) => [n.entity.id, n.distance])).toEqual([["company:acme", 1]]);
    expect(new Set(near.relations.map((r) => r.id))).toEqual(new Set(["relation:works_at:12", "relation:mentors:21"]));
    const path = await g.findPath("person:2", "company:acme", { direction: "both" });
    expect(path.steps.map((s) => [s.relation.type, s.entity.id])).toEqual([
      ["MENTORS", "person:1"],
      ["WORKS_AT", "company:acme"],
    ]);
    expect((await g.relations.get("relation:works_at:10"))!.to_entity).toBe("company:acme");
    const schema = await (g.store as PgHydraDBStore).draftSchema();
    expect(schema.entities.map((e) => e.name)).toEqual(["Company", "Person", "Project"]);
    const worksAt = schema.relations.find((r) => r.type === "WORKS_AT")!;
    expect([worksAt.from.types, worksAt.to.types]).toEqual([["Person"], ["Company"]]);
  });

  it("a row the application writes shows up on the next read", async () => {
    const g = open();
    expect((await g.retrieve("who works at Globex")).context).not.toContain("Dana");
    await owner(
      `INSERT INTO ${name}.people VALUES (5, 'Dana Wu'); INSERT INTO ${name}.employment VALUES (13, 5, 'globex')`,
    );
    expect((await g.retrieve("who works at Globex")).context).toContain(
      "GRAPH [unsourced] | Dana Wu -[WORKS_AT]-> Globex",
    );
  });

  it("check answerable judges the rows a question names and their walk", async () => {
    const g = open();
    const report = await g.checkAnswerable("does Ann Lee work at Acme");
    expect(report.verdict).toBe("answerable");
    expect(report.terms.find((t) => t.term === "acme")!.matches).toEqual(["company:acme"]);
    expect(report.truncated).toBe(true);
    const terms = ["Bob Stone", "Graph Engine"];
    const near = await g.checkAnswerable("Bob and the engine", { terms, depth: 1 });
    expect([near.verdict, near.connected, near.truncated]).toEqual(["uncertain", false, true]);
    expect((await g.checkAnswerable("Bob and the engine", { terms, depth: 2 })).connected).toBe(true);
    expect(await codeOf(() => g.checkAnswerable("does Ann Lee work at Acme", { as_of: "2024-01-01" }))).toBe(
      "unsupported_read",
    );
  });

  it("writes and full scans are refused with a code", async () => {
    const g = open();
    expect(await codeOf(() => g.entities.create("Eve", "Person"))).toBe("read_only_store");
    expect(await codeOf(() => g.insert.facts({ entities: [{ type: "Person", name: "Eve" }] }))).toBe("read_only_store");
    expect(await codeOf(() => g.store.upsertNode("default", "Entity", "person:9", {}))).toBe("read_only_store");
    expect(await codeOf(() => g.dropNamespace())).toBe("read_only_store");
    expect(await codeOf(() => g.store.countNodesInNs("default", "Entity"))).toBe("unsupported_read");
    expect(await codeOf(() => g.store.countEdgeVersionsInNs("default"))).toBe("unsupported_read");
    expect(await codeOf(() => g.entities.list())).toBe("unsupported_read");
    expect(await codeOf(() => g.runCypher("MATCH (n) RETURN n"))).toBe("unsupported_read");
    const grants = await owner(
      "SELECT DISTINCT privilege_type FROM information_schema.role_table_grants WHERE grantee = $1",
      [name],
    );
    expect(grants.map((row) => row.privilege_type)).toEqual(["SELECT"]);
  });

  it("readiness lints each display column without a trigram index", async () => {
    const g = open();
    const statements = [
      ["companies", "name"],
      ["people", "full_name"],
      ["projects", "title"],
    ].map(
      ([table, column]) =>
        `CREATE INDEX "${table}_${column}_trgm" ON "${name}"."${table}" USING gin ("${column}" gin_trgm_ops);`,
    );
    const ready = await g.readiness();
    expect([ready.ready, ready.reachable]).toEqual([true, true]);
    expect(ready.lint).toEqual([{ code: "missing_trgm_index", severity: "info", count: 3, sample: statements }]);
    await owner(`CREATE EXTENSION IF NOT EXISTS pg_trgm; ${statements[1]}`);
    expect((await g.readiness()).lint[0]!.sample).toEqual([statements[0], statements[2]]);
  });

  it("a missing, paused, or unreadable graph fails to connect", async () => {
    expect(await codeOf(() => new PgHydraDBStore(reader, { graph: "no_such_graph" }).initialize())).toBe(
      "graph_unavailable",
    );
    await owner(`REVOKE SELECT ON ${name}.projects FROM ${name}`);
    const denied = await open()
      .store.initialize()
      .catch((exc: StoreError) => exc);
    expect([(denied as StoreError).code, (denied as StoreError).message]).toEqual([
      "graph_unavailable",
      `pg_hydradb graph '${name}' cannot be read by this login: grant SELECT on ${name}.projects`,
    ]);
    await owner(
      `GRANT SELECT ON ${name}.projects TO ${name}; ALTER TABLE ${name}.people ALTER COLUMN full_name TYPE text USING upper(full_name)`,
    );
    const paused = await open()
      .store.initialize()
      .catch((exc: StoreError) => exc);
    expect((paused as StoreError).code).toBe("graph_unavailable");
    expect((paused as StoreError).message).toContain("is paused");
  });

  it("edge cases of keys, labels, names, and first use", async () => {
    const [top, low] = [2n ** 63n - 1n, -(2n ** 63n)];
    await owner(
      `CREATE TABLE ${name}.big (id bigint PRIMARY KEY, name text); CREATE TABLE ${name}.relation (id bigint PRIMARY KEY, name text);
      CREATE TABLE ${name}.link (id bigint PRIMARY KEY, a bigint NOT NULL REFERENCES ${name}.big, b bigint NOT NULL REFERENCES ${name}.relation);
      INSERT INTO ${name}.big VALUES (${top}, 'Top'), (${low}, 'Low'); INSERT INTO ${name}.relation VALUES (1, 'Rel');
      INSERT INTO ${name}.link VALUES (${top}, ${top}, 1); INSERT INTO ${name}.people SELECT g, 'Annabelle ' || g FROM generate_series(50, 52) g;
      INSERT INTO ${name}.people VALUES (53, 'Ann'); GRANT SELECT ON ALL TABLES IN SCHEMA ${name} TO ${name};
      SELECT hydradb.create_graph('${name}_x', '[{"label": "big", "table": "${name}.big", "key": "id"},
        {"label": "relation", "table": "${name}.relation", "key": "id"}]', '[{"label": "relation", "table": "${name}.link",
        "key": "id", "source": "a", "source_label": "big", "target": "b", "target_label": "relation"}]')`,
    );
    const g = new SelfGraph(new PgHydraDBStore(reader, { graph: `${name}_x` }));
    graphs.push(g);
    expect((await g.entities.get(`big:${low}`))!.name).toBe("Low");
    expect((await g.neighbors(`big:${top}`)).neighbors.map((n) => n.entity.id)).toEqual(["relation:1"]);
    expect((await g.relations.get(`relation:relation:${top}`))!.to_entity).toBe("relation:1");
    expect(await g.entities.get(`big:${top + 1n}`)).toBeNull();
    await expect(new SelfGraph(g.store, { namespace: "tenant-b" }).entities.get(`big:${low}`)).rejects.toThrow(
      "serves namespace 'default', not 'tenant-b'",
    );
    const people = open({ seedLimit: 2 });
    expect((await people.entities.find("Ann")).map((m) => m.entity.id)).toEqual(["person:53"]);
    const later = new PgHydraDBStore(reader, { graph: `${name}_y` });
    expect(await codeOf(() => later.initialize())).toBe("graph_unavailable");
    await owner(
      `SELECT hydradb.create_graph('${name}_y', '[{"label": "person", "table": "${name}.people", "key": "id"}]',
        '[{"label": "prefers", "table": "${name}.mentorships", "key": "id", "source": "mentor_id",
        "source_label": "person", "target": "mentee_id", "target_label": "person"}]')`,
    );
    await expect(later.initialize()).rejects.toThrow("'PREFERS', which Self Graph reserves");
    const fresh = new PgHydraDBStore(reader, { graph: name });
    const found = await Promise.all([1, 2, 3, 53].map((i) => fresh.getNode("default", "Entity", `person:${i}`)));
    expect(found.map((p) => p!.name)).toEqual(["Ann Lee", "Bob Stone", "Chloé Durand", "Ann"]);
    await fresh.close();
    for (const g of graphs.splice(0)) await g.close();
    await owner(`SELECT hydradb.drop_graph('${name}_x'); SELECT hydradb.drop_graph('${name}_y')`);
  });

  it("a row a walk cut is walked alone after that", async () => {
    await owner(`INSERT INTO ${name}.people SELECT g, 'P' || g FROM generate_series(100, 5200) g`);
    await owner(`INSERT INTO ${name}.employment SELECT g, g, 'globex' FROM generate_series(100, 5200) g`);
    const g = open();
    await g.store.initialize();
    const walks: string[] = [];
    const store = g.store as unknown as { query: (sql: string, ...args: unknown[]) => Promise<unknown> };
    const query = store.query.bind(store);
    store.query = async (sql, ...args) => {
      if (sql.includes("reachable_edges")) walks.push(args[1] as string);
      return query(sql, ...args);
    };
    const first = await g.retrieve(null, { entity_ids: ["company:acme", "company:globex"], depth: 1 });
    const cold = walks.splice(0);
    const second = await g.retrieve(null, { entity_ids: ["company:acme", "company:globex"], depth: 1 });
    expect([first.truncated, second.truncated]).toEqual([true, true]);
    expect(walks).toContain('{"company": ["globex"]}');
    expect(walks.length).toBeLessThan(cold.length);
    walks.splice(0);
    expect((await g.neighbors("company:globex", { limit: 10_000 })).neighbors.length).toBeGreaterThanOrEqual(5000);
    expect(walks.filter((w) => w === '{"company": ["globex"]}')).toHaveLength(2);
    await g.store.close!();
    const laterPage = () =>
      g.store.matchEdges("default", { from_label: "Entity", to_in: ["company:globex"], skip: 500 });
    expect(await codeOf(laterPage)).toBe("store_closed");
  });

  it("the mcp server reads the graph from settings", async () => {
    await configure(settingsFromEnv({ store: "postgres", uri: reader, database: name, read_only: "true" }, {}));
    try {
      const found = await callTool("retrieve", { query: "who works at Acme" });
      expect((found.result as { context: string }).context).toContain("GRAPH [unsourced] | Ann Lee -[WORKS_AT]-> Acme");
    } finally {
      await close();
    }
  });

  const extraGraph = async (suffix: string, vertices: string, edges = "[]"): Promise<void> => {
    await owner(
      `GRANT SELECT ON ALL TABLES IN SCHEMA ${name} TO ${name}; SELECT hydradb.create_graph('${name}_${suffix}', '${vertices}', '${edges}')`,
    );
  };

  it("an edge row whose kind gives no type is left out and marks the read partial", async () => {
    await owner(
      `CREATE TABLE ${name}.ties (id bigint PRIMARY KEY, a bigint NOT NULL REFERENCES ${name}.people,
        b text NOT NULL REFERENCES ${name}.companies, kind text NOT NULL);
      INSERT INTO ${name}.ties VALUES (1, 1, 'acme', 'advises'), (2, 2, 'acme', 'prefers'), (3, 3, 'acme', '---'), (4, 4, 'acme', '')`,
    );
    await extraGraph(
      "t",
      `[{"label": "person", "table": "${name}.people", "key": "id"}, {"label": "company", "table": "${name}.companies", "key": "slug"}]`,
      `[{"label": "ties", "table": "${name}.ties", "key": "id", "source": "a", "source_label": "person", "target": "b", "target_label": "company", "kind": "kind"}]`,
    );
    const g = new SelfGraph(new PgHydraDBStore(reader, { graph: `${name}_t` }));
    try {
      const result = await g.retrieve("who advises Acme");
      expect(result.truncated).toBe(true);
      expect(result.context).toContain("GRAPH [unsourced] | Ann Lee -[ADVISES]-> Acme");
      const near = await g.neighbors("company:acme");
      expect([near.truncated, near.neighbors.map((n) => n.entity.id)]).toEqual([true, ["person:1"]]);
      expect(await g.relations.get("relation:ties:2")).toBeNull();
      expect(await g.relations.get("relation:ties:4")).toBeNull();
    } finally {
      await g.close();
      await owner(`SELECT hydradb.drop_graph('${name}_t')`);
    }
  });

  it("a text key with capitals or spaces works as an id", async () => {
    await owner(
      `INSERT INTO ${name}.companies VALUES ('ACME Corp', 'ACME Corp'); INSERT INTO ${name}.employment VALUES (14, 2, 'ACME Corp')`,
    );
    const g = open();
    const firm = "company:%41%43%4d%45%20%43orp";
    expect((await g.entities.find("ACME Corp")).map((m) => m.entity.id)).toContain(firm);
    expect((await g.entities.get(firm))!.name).toBe("ACME Corp");
    expect((await g.neighbors(firm)).neighbors.map((n) => n.entity.id)).toEqual(["person:2"]);
    expect((await g.relations.get("relation:works_at:14"))!.to_entity).toBe(firm);
    expect((await g.retrieve(null, { entity_ids: [firm], depth: 1 })).context).toContain(
      "GRAPH [unsourced] | Bob Stone -[WORKS_AT]-> ACME Corp",
    );
  });

  it("a renamed table or column is read again from the registry", async () => {
    const g = open();
    expect((await g.entities.get("company:acme"))!.name).toBe("Acme");
    await owner(`ALTER TABLE ${name}.companies RENAME TO firms`);
    expect((await g.entities.get("company:acme"))!.name).toBe("Acme");
    await owner(`ALTER TABLE ${name}.firms RENAME COLUMN name TO title`);
    expect((await g.entities.find("Acme")).map((m) => m.entity.id)).toEqual(["company:acme"]);
    await owner(`ALTER TABLE ${name}.firms RENAME TO companies_v2`);
    const store = g.store as unknown as {
      entitiesMatching: (ns: string, keys: Iterable<string>) => Promise<Record<string, unknown>[]>;
    };
    const keys = (function* () {
      yield "form:acme";
    })();
    expect((await store.entitiesMatching("default", keys)).map((p) => p.id)).toEqual(["company:acme"]);
  });

  it("reads in parallel after an edge table rename all read the registry again", async () => {
    const g = open();
    expect((await g.neighbors("company:acme")).neighbors.length).toBeGreaterThan(0);
    const store = g.store as unknown as { loadRegistry: () => Promise<void> };
    const load = store.loadRegistry.bind(store);
    store.loadRegistry = async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      await load();
    };
    await owner(`ALTER TABLE ${name}.employment RENAME TO jobs`);
    const [a, b, c] = await Promise.all([
      g.neighbors("company:acme"),
      g.neighbors("person:1"),
      g.retrieve(null, { entity_ids: ["company:acme"], depth: 1 }),
    ]);
    expect(a.neighbors.map((n) => n.entity.id)).toContain("person:1");
    expect(b.neighbors.map((n) => n.entity.id)).toContain("company:acme");
    expect(c.context).toContain("-[WORKS_AT]-> Acme");
  });

  it("name lookups run at once on the pool", async () => {
    const g = open();
    await g.store.initialize();
    const store = g.store as unknown as { query: (sql: string, ...args: unknown[]) => Promise<unknown> };
    const query = store.query.bind(store);
    let [live, most] = [0, 0];
    store.query = async (sql, ...args) => {
      most = Math.max(most, ++live);
      try {
        return await query(sql, ...args);
      } finally {
        live--;
      }
    };
    const found = await (g.store as PgHydraDBStore).seedCandidates("default", ["ann", "bob", "acme", "graph"]);
    expect(most).toBeGreaterThan(1);
    expect(found.map((p) => p.id)).toEqual(expect.arrayContaining(["person:1", "person:2", "company:acme"]));
  });

  it("the uri cannot turn off read only or the timeout", async () => {
    const settings =
      "SELECT current_setting('default_transaction_read_only') r, current_setting('statement_timeout') t";
    for (const tail of [
      "",
      "?options=-c%20search_path%3Dpublic",
      "?statement_timeout=0",
      "?options=-c%20default_transaction_read_only%3Doff",
    ]) {
      const store = new PgHydraDBStore(reader + tail, { graph: name });
      await store.initialize();
      const [row] = await (store as unknown as { query: (sql: string) => Promise<Record<string, string>[]> }).query(
        settings,
      );
      expect([tail, row!.r, row!.t]).toEqual([tail, "on", "10s"]);
      await store.close();
    }
  });

  it("two labels with one type read and fail only the schema draft", async () => {
    await extraGraph(
      "d",
      `[{"label": "user", "table": "${name}.people", "key": "id"}, {"label": "users", "table": "${name}.companies", "key": "slug"}]`,
    );
    const g = new SelfGraph(new PgHydraDBStore(reader, { graph: `${name}_d` }));
    try {
      expect([(await g.entities.get("user:1"))!.name, (await g.entities.get("users:acme"))!.name]).toEqual([
        "Ann Lee",
        "Acme",
      ]);
      await expect((g.store as PgHydraDBStore).draftSchema()).rejects.toThrow("duplicate entity type 'User'");
    } finally {
      await g.close();
      await owner(`SELECT hydradb.drop_graph('${name}_d')`);
    }
  });

  it("close during the first connect waits for it and gives no raw error", async () => {
    const store = new PgHydraDBStore(reader, { graph: name });
    const raw = store as unknown as { query: (sql: string, ...args: unknown[]) => Promise<unknown> };
    const query = raw.query.bind(store);
    let closing: Promise<void> | undefined;
    raw.query = async (sql, ...args) => {
      closing ??= store.close();
      return query(sql, ...args);
    };
    const started = await store.initialize().then(
      () => "ok",
      (exc: unknown) => (exc instanceof StoreError ? exc.code : String(exc)),
    );
    await closing;
    expect(started).toBe("ok");
    expect(await codeOf(() => store.getNode("default", "Entity", "person:1"))).toBe("store_closed");
  });

  it("a walk cut by pg_hydradb marks the result truncated", async () => {
    await owner(`INSERT INTO ${name}.people SELECT g, 'P' || g FROM generate_series(100, 5200) g`);
    await owner(`INSERT INTO ${name}.employment SELECT g, g, 'globex' FROM generate_series(100, 5200) g`);
    const g = open();
    const near = await g.neighbors("company:globex", { limit: 10_000 });
    expect(near.truncated).toBe(true);
    expect(near.neighbors.length).toBeGreaterThanOrEqual(5000);
    expect((await g.neighbors("company:acme")).truncated).toBe(false);
  });
});
