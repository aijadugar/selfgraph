import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import { KuzuStore, type LLMClient, SelfGraph, SQLiteStore, setLogger, TransientError } from "../src/index.js";
import { storePackage } from "../src/install.js";
import { pyRepr } from "../src/internal/py.js";
import { sleep } from "../src/internal/time.js";
import { retiredEntities, writeGeneration } from "../src/ops.js";
import { DEFAULT_PAGE_LIMIT } from "../src/resources/common.js";
import { buildStore, checkSettings, DEFAULT_SETTINGS, defaultStorePath } from "../src/runtime.js";
import { LocalHydraDBStore } from "../src/stores/localHydradb.js";
import { tempDir } from "./helpers.js";

const sqlite = process.getBuiltinModule?.("node:sqlite") as typeof import("node:sqlite") | undefined;
const dir = tempDir("selfgraph-sqlite-");

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const SQL_PROCESS = `
const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
const { createInterface } = await import("node:readline");
const db = new DatabaseSync(process.argv[1]);
for await (const line of createInterface({ input: process.stdin })) {
  db.exec(line);
  console.log("ok");
}
`;

/**
 * Open a SQLite file in another process that runs each statement it is sent, as another writer would.
 *
 * @param path (string): the database file.
 * @return ({ sql, end }): sql runs statements there one at a time, end closes that process.
 */
function otherProcess(path: string) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", SQL_PROCESS, path], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return {
    async sql(...statements: string[]): Promise<void> {
      for (const statement of statements) {
        child.stdin.write(`${statement}\n`);
        expect((await lines.next()).value).toBe("ok");
      }
    },
    async end(): Promise<void> {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.stdin.end();
      await exited;
    },
  };
}

type Edge = [type: string, from: string, to: string];

const TOUCHING_A: Edge[] = [
  ["LINKS", "a", "b"],
  ["LINKS", "b", "a"],
  ["LINKS", "a", "a"],
];

async function storeWithEdges(namespaces: string[], edges: Edge[]): Promise<SQLiteStore> {
  const store = new SQLiteStore(":memory:");
  await store.initialize();
  for (const ns of namespaces) {
    await store.upsertNodes(
      ns,
      "Entity",
      ["a", "b", "c"].map((id) => [id, { id, ns }]),
    );
    await store.createEdges(
      ns,
      "Entity",
      "Entity",
      edges.map(([type, a, b]) => [type, a, b, { id: `${a}-${type}-${b}`, ns, revision: 1, is_current: true }]),
    );
  }
  return store;
}

function storedEdges(store: SQLiteStore, ns: string): Set<string> {
  const { db } = store as unknown as { db: { prepare: (sql: string) => { all: (ns: string) => Edge[] } } };
  const rows = db.prepare("SELECT etype, from_id, to_id FROM edges WHERE ns = ?").all(ns);
  return new Set(rows.map((row) => String(Object.values(row))));
}

async function storedEntities(store: SQLiteStore, ns: string): Promise<Set<unknown>> {
  return new Set((await store.matchNodes(ns, "Entity")).map((n) => n.id));
}

async function failSecondEdgeDelete(store: SQLiteStore, work: () => Promise<void>): Promise<void> {
  const raw = store as unknown as RawSqlite;
  const execute = raw.execute;
  let deletes = 0;
  raw.execute = function (sql, params = [], write = false) {
    if (sql.startsWith("DELETE FROM edges ")) deletes += 1;
    if (deletes === 2) throw new Error("boom");
    return execute.call(this, sql, params, write);
  };
  try {
    await expect(work()).rejects.toThrow(/^boom$/);
  } finally {
    raw.execute = execute;
  }
}

it.skipIf(sqlite === undefined)("refuses a read-only open of a missing file with database_not_found", () => {
  const path = join(dir, "none-read-only.sqlite");
  expect(() => new SQLiteStore(path, { read_only: true })).toThrow(
    expect.objectContaining({ code: "database_not_found", field: "uri" }),
  );
  expect(existsSync(path)).toBe(false);
});

it("raises missing_package on a Node older than 22.13", () => {
  vi.stubGlobal("process", { ...process, versions: { ...process.versions, node: "22.12.0" } });
  expect(() => new SQLiteStore(":memory:")).toThrow(
    expect.objectContaining({
      code: "missing_package",
      message:
        "SQLiteStore needs node:sqlite, built into Node 22.13 and later; upgrade Node to use it, " +
        'or use new KuzuStore(path), or pass store: "kuzu" (or SELFGRAPH_STORE=kuzu)',
    }),
  );
});

it("does not tell a Bun user to upgrade Node when node:sqlite is missing", () => {
  vi.stubGlobal("process", { ...process, versions: { ...process.versions, node: "22.12.0", bun: "1.2.0" } });
  expect(() => new SQLiteStore(":memory:")).toThrow(
    expect.objectContaining({
      code: "missing_package",
      message:
        "SQLiteStore needs node:sqlite, which Bun does not provide; " +
        'use new KuzuStore(path), or pass store: "kuzu" (or SELFGRAPH_STORE=kuzu)',
    }),
  );
});

it("does not make a home folder that is a git repo every folder's project", () => {
  const home = join(dir, "dotfiles");
  mkdirSync(join(home, ".git"), { recursive: true });
  mkdirSync(join(home, "notes", "a"), { recursive: true });
  mkdirSync(join(home, "client"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  const cwd = vi.spyOn(process, "cwd");
  const defaultIn = (folder: string) => {
    cwd.mockReturnValue(folder);
    return defaultStorePath("sqlite");
  };
  try {
    const projects = join(home, ".selfgraph", "projects");
    const [notes, client] = [defaultIn(join(home, "notes", "a")), defaultIn(join(home, "client"))];
    expect([dirname(notes), dirname(client)]).toEqual([projects, projects]);
    expect([basename(notes).startsWith("a-"), basename(client).startsWith("client-")]).toEqual([true, true]);
    expect(defaultIn(home)).toBe(join(home, ".selfgraph", "default.sqlite"));
  } finally {
    cwd.mockRestore();
    vi.unstubAllEnvs();
  }
});

describe.skipIf(sqlite === undefined)("SQLiteStore", () => {
  it("reads only the entities whose values hold a term on checkAnswerable", async () => {
    const store = new SQLiteStore(join(dir, "values.sqlite"));
    const graph = new SelfGraph(store, { namespace: "sq" });
    await graph.initialize();
    try {
      const notes = ["Café Noir", "张伟在东京", "thé vert"];
      const entities = notes.map((note, i) => ({ type: "Person", name: `P${i}`, properties: { note } }));
      await graph.insert.facts({ entities });
      const held = async (spellings: string[][]) => (await store.valueCandidates("sq", spellings)).map((e) => e.id);
      expect(await held([["cafe"]])).toEqual(["person:p0"]);
      expect(await held([["absent"], ["张伟"]])).toEqual(["person:p1"]);
      expect(await held([["x"]])).toEqual([]);
      expect((await graph.checkAnswerable("x".repeat(60_000))).verdict).toBe("not_answerable");
      Object.assign(store, { valueCandidates: undefined });
      const report = await graph.checkAnswerable("x", { terms: ["cafe noir"] });
      expect([report.verdict, report.terms[0]!.status]).toEqual(["answerable", "value"]);
    } finally {
      await graph.close();
    }
  });

  it("reuses vocabulary on checkAnswerable until the database changes", async () => {
    const path = join(dir, "vocabulary.sqlite");
    const store = new SQLiteStore(path);
    const graph = new SelfGraph(store, { namespace: "sq" });
    await graph.initialize();
    try {
      await graph.insert.facts({ entities: [{ type: "Person", name: "Ann", properties: { team: "A" } }] });
      const question = "Is region recorded?";
      const terms = ["region"];
      const seen = await recorded(store, async () => {
        const first = await graph.checkAnswerable(question, { terms });
        expect(first.missing).toEqual(["region"]);
        expect(await graph.checkAnswerable(question, { terms })).toEqual(first);
      });
      expect(seen.filter(([sql]) => sql.includes("json_each(CASE"))).toHaveLength(2);

      await graph.insert.facts({ entities: [{ type: "Person", name: "Bob", properties: { role: "B" } }] });
      expect(new Set((await store.answerVocabulary("sq")).keys)).toEqual(new Set(["team", "role"]));

      const writer = new SelfGraph(new SQLiteStore(path), { namespace: "sq" });
      try {
        await writer.insert.facts({ entities: [{ type: "Person", name: "Cam", properties: { region: "C" } }] });
      } finally {
        await writer.close();
      }
      const refreshed = await recorded(store, async () => {
        const updated = await graph.checkAnswerable(question, { terms });
        expect(updated.missing).toEqual([]);
        expect(updated.verdict).toBe("answerable");
        expect(await graph.checkAnswerable(question, { terms })).toEqual(updated);
      });
      expect(refreshed.filter(([sql]) => sql.includes("json_each(CASE"))).toHaveLength(2);
      const expected = new Set(["team", "role", "region"]);
      expect(new Set((await store.answerVocabulary("sq")).keys)).toEqual(expected);

      await expect(
        store.transaction(async (tx) => {
          await tx.upsertNode("sq", "Entity", "person:dev", { type: "Person", properties_json: '{"temporary":true}' });
          expect(new Set((await store.answerVocabulary("sq")).keys)).toEqual(new Set([...expected, "temporary"]));
          throw new Error("rollback");
        }),
      ).rejects.toThrow(/^rollback$/);
      expect(new Set((await store.answerVocabulary("sq")).keys)).toEqual(expected);
      expect((await store.answerVocabulary("other")).keys).toEqual([]);
    } finally {
      await graph.close();
    }
  });

  it("reads the write generation through the label index", async () => {
    const store = new SQLiteStore(":memory:");
    const g = new SelfGraph(store, { namespace: "sq" });
    await g.initialize();
    await g.insert.facts({ entities: [{ name: "Ann", type: "Person" }] });
    const seen = await recorded(store, async () => {
      expect(await writeGeneration(store, "sq")).not.toBeNull();
    });
    const reads = seen.filter(([, params]) => params.includes("WriteGeneration"));
    expect(reads).toHaveLength(1);
    const [sql, params] = reads[0];
    const plan = (store as unknown as RawSqlite).db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...params)
      .map((row) => row.detail)
      .join(" ");
    expect(plan).toContain("INDEX nodes_label");
    await g.close();
  });

  it("reads each new evidence record of a named entity once in search and retrieve", async () => {
    const g = new SelfGraph(new SQLiteStore(join(dir, "hub.sqlite")), { namespace: "hub" });
    const original = g.store.matchNodes.bind(g.store);
    const seen: string[] = [];
    vi.spyOn(g.store, "matchNodes").mockImplementation(async (ns, label, options) => {
      const found = await original(ns, label, options);
      if (label === "Evidence") seen.push(...found.map((row) => row.id as string));
      return found;
    });
    const asked: string[] = [];
    const sources = g.store.evidenceSources!.bind(g.store);
    vi.spyOn(g.store, "evidenceSources").mockImplementation((ns, ids, unlisted) => {
      asked.push(...ids);
      return sources(ns, ids, unlisted);
    });
    const reads = new Map<string, number>();
    let written = 0;
    for (const mentions of [270, 400]) {
      for (; written < mentions; written++) {
        await g.insert.facts(
          {
            entities: [
              { type: "Person", name: `P${written}` },
              { type: "Company", name: "Acme" },
            ],
            relations: [{ from_entity: `person:p${written}`, type: "WORKS_AT", to_entity: "company:acme" }],
          },
          { source_id: `s${written}` },
        );
      }
      for (const [name, call] of [
        ["search", () => g.search("Acme", { kinds: ["entity"] })],
        ["retrieve", () => g.retrieve("Who works at Acme?")],
      ] as const) {
        seen.length = 0;
        asked.length = 0;
        await call();
        expect([seen.length, asked.length]).toEqual([new Set(seen).size, new Set(asked).size]);
        reads.set(`${name} ${mentions}`, seen.length);
      }
      expect(asked).toContain("company:acme");
    }
    expect(reads.get("search 400")).toEqual(reads.get("search 270"));
    expect(reads.get("retrieve 400")).toEqual(reads.get("retrieve 270"));
    await g.close();
  });

  it("reads each chunk behind a named entity once in retrieve", async () => {
    const g = new SelfGraph(new SQLiteStore(join(dir, "chunks.sqlite")), { namespace: "chunks" });
    for (let i = 0; i < 60; i++) {
      await g.insert.text(`Person ${i} Lee works at Acme. Person ${i} Lee likes topic ${i}.`, {
        source_id: `note-${i}`,
      });
    }
    const original = g.store.matchNodes.bind(g.store);
    const seen: string[] = [];
    vi.spyOn(g.store, "matchNodes").mockImplementation(async (ns, label, options) => {
      const found = await original(ns, label, options);
      if (label === "Chunk") seen.push(...found.map((row) => row.id as string));
      return found;
    });
    const result = await g.retrieve("Who works at Acme?");
    expect(result.context).toContain("works at Acme");
    const quoted = result.context_records.filter((r) => r.kind === "passage");
    expect(quoted.length).toBeGreaterThan(20);
    expect(seen.length).toBeGreaterThanOrEqual(quoted.length);
    expect(seen.length).toBeLessThanOrEqual(40);
    expect(seen.length).toBe(new Set(seen).size);
    await g.close();
  });

  it("reads each evidence record once and stops at a live record when judging entities together", async () => {
    const g = new SelfGraph(new SQLiteStore(join(dir, "mixed.sqlite")), { namespace: "mixed" });
    for (let i = 0; i < 300; i++) {
      await g.insert.facts({ entities: [{ type: "Thing", name: "Old" }] }, { source_id: `old${i}` });
      await g.sources.retire(`old${i}`);
      await g.insert.facts({ entities: [{ type: "Thing", name: "Hub" }] }, { source_id: `hub${i}` });
    }
    await g.insert.facts(
      {
        entities: [
          { type: "Thing", name: "Live" },
          { type: "Thing", name: "Kept" },
        ],
      },
      { source_id: "new" },
    );
    const original = g.store.matchNodes.bind(g.store);
    const seen: string[] = [];
    vi.spyOn(g.store, "matchNodes").mockImplementation(async (ns, label, options) => {
      const found = await original(ns, label, options);
      if (label === "Evidence") seen.push(...found.map((row) => row.id as string));
      return found;
    });
    const retired = await retiredEntities(g.store, g.namespace, ["thing:old", "thing:hub", "thing:live", "thing:kept"]);
    expect([...retired]).toEqual(["thing:old"]);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.length).toBeGreaterThanOrEqual(302);
    expect(seen.length).toBeLessThan(302 + 300);
    await g.close();
  });

  it("reads through the endpoint indexes, not the whole namespace", async () => {
    const store = new SQLiteStore(":memory:");
    const g = new SelfGraph(store, { namespace: "sq" });
    await g.initialize();
    await g.insert.facts({
      entities: [
        { name: "A", type: "T", id: "t:a" },
        { name: "B", type: "T", id: "t:b" },
      ],
      relations: [{ id: "relation:ab", from_entity: "t:a", type: "KNOWS", to_entity: "t:b" }],
    });
    const seen = await recorded(store, async () => {
      for (const filters of [{ from_id: "t:a" }, { to_id: "t:b" }, { from_in: ["t:a"] }, { to_in: ["t:b"] }]) {
        expect((await store.matchEdges("sq", { from_label: "Entity", ...filters })).length).toBeGreaterThan(0);
      }
    });
    const reads = seen.filter(([sql]) => sql.includes("FROM edges r JOIN nodes a"));
    expect(reads).toHaveLength(4);
    for (const [sql, params] of reads) {
      const plan = (store as unknown as RawSqlite).db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...params)
        .map((row) => row.detail)
        .join(" ");
      expect([sql, plan]).toEqual([sql, expect.stringMatching(/INDEX edges_(from|to) /)]);
    }
    await g.close();
  });

  it("deletes the edges of a type at each end of an entity through that end's index", async () => {
    const others: Edge[] = [
      ["LINKS", "b", "c"],
      ["LIKES", "a", "b"],
      ["LIKES", "b", "a"],
    ];
    const store = await storeWithEdges(["sq", "other"], [...TOUCHING_A, ...others]);
    const seen = await recorded(store, () => store.deleteEdgesTouchingByType("sq", "Entity", "a", "LINKS"));
    expect(storedEdges(store, "sq")).toEqual(new Set(others.map(String)));
    expect(storedEdges(store, "other")).toEqual(new Set([...TOUCHING_A, ...others].map(String)));
    const plans = seen.flatMap(([sql, params]) =>
      (store as unknown as RawSqlite).db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params),
    );
    expect(plans.map((row) => row.detail.split(" INDEX ")[1]).sort()).toEqual([
      "edges_from (ns=? AND from_id=? AND etype=?)",
      "edges_to (ns=? AND to_id=? AND etype=?)",
    ]);
    await store.close();
  });

  it("keeps every edge of an entity when the delete at its second end fails", async () => {
    const store = await storeWithEdges(["sq"], TOUCHING_A);
    await failSecondEdgeDelete(store, () => store.deleteEdgesTouchingByType("sq", "Entity", "a", "LINKS"));
    expect(storedEdges(store, "sq")).toEqual(new Set(TOUCHING_A.map(String)));
    await store.close();
  });

  it("deletes the edges at each end of several entities through that end's index", async () => {
    const edges: Edge[] = [
      ...TOUCHING_A,
      ["LINKS", "a", "c"],
      ["LINKS", "c", "b"],
      ["LIKES", "c", "a"],
      ["LINKS", "c", "c"],
    ];
    const store = await storeWithEdges(["sq", "other"], edges);
    const seen = await recorded(store, () => store.deleteNodes("sq", "Entity", ["a", "b"]));
    expect(storedEdges(store, "sq")).toEqual(new Set(["LINKS,c,c"]));
    expect(await storedEntities(store, "sq")).toEqual(new Set(["c"]));
    expect(storedEdges(store, "other")).toEqual(new Set(edges.map(String)));
    expect(await storedEntities(store, "other")).toEqual(new Set(["a", "b", "c"]));
    const plans = seen
      .filter(([sql]) => sql.startsWith("DELETE FROM edges "))
      .flatMap(([sql, params]) =>
        (store as unknown as RawSqlite).db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params),
      );
    expect(plans.map((row) => row.detail.split(" INDEX ")[1]).sort()).toEqual([
      "edges_from (ns=? AND from_id=?)",
      "edges_to (ns=? AND to_id=?)",
    ]);
    await store.close();
  });

  it("keeps several entities and their edges when the delete at their second end fails", async () => {
    const edges: Edge[] = [...TOUCHING_A, ["LINKS", "a", "c"], ["LINKS", "c", "b"]];
    const store = await storeWithEdges(["sq"], edges);
    await failSecondEdgeDelete(store, () => store.deleteNodes("sq", "Entity", ["a", "b"]));
    expect(storedEdges(store, "sq")).toEqual(new Set(edges.map(String)));
    expect(await storedEntities(store, "sq")).toEqual(new Set(["a", "b", "c"]));
    await store.close();
  });

  it("warns when another repository takes the default store's folder", async () => {
    const root = tempDir("selfgraph-origin-");
    const app = join(root, "app");
    mkdirSync(join(app, ".git"), { recursive: true });
    vi.stubEnv("HOME", root);
    vi.stubEnv("USERPROFILE", root);
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(app);
    const logged: string[] = [];
    const previous = setLogger((message) => logged.push(message));
    const origin = (url: string) => writeFileSync(join(app, ".git", "config"), `[remote "origin"]\n\turl = ${url}\n`);
    try {
      origin("https://example.com/a.git");
      const settings = checkSettings({ ...DEFAULT_SETTINGS, store: "sqlite" });
      await (buildStore(settings) as SQLiteStore).close();
      const marker = defaultStorePath("origin");
      expect(existsSync(marker)).toBe(true);
      await (buildStore(settings) as SQLiteStore).close();
      expect(logged.join("\n")).not.toContain("another repository");
      origin("https://example.com/b.git");
      await (buildStore(settings) as SQLiteStore).close();
      expect(logged.join("\n")).toContain(
        `was made for another repository at this path; set the uri to a new file to keep the two graphs apart, or delete '${marker}'`,
      );
      logged.length = 0;
      const beside = buildStore(checkSettings({ ...DEFAULT_SETTINGS, store: "kuzu" }));
      await beside.initialize();
      await (beside as KuzuStore).close();
      expect(logged.join("\n")).toContain("stores of folders named 'app' exist");
      for (const kind of ["sqlite", "kuzu"]) rmSync(defaultStorePath(kind));
      for (let i = 0; i < 2; i++) await (buildStore(settings) as SQLiteStore).close();
      expect(logged.join("\n")).not.toContain("another repository");
      origin("ssh://git@[2001:db8::1]/a.git");
      rmSync(marker);
      await (buildStore(settings) as SQLiteStore).close();
      logged.length = 0;
      origin("ssh://git@[2001:db8::2]/a.git");
      await (buildStore(settings) as SQLiteStore).close();
      expect(logged.join("\n")).toContain("was made for another repository");
    } finally {
      setLogger(previous);
      cwd.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it.skipIf(process.platform === "win32")("creates the default folders 0700 and a new default file 0600", async () => {
    const root = tempDir("selfgraph-private-");
    const home = join(root, "home");
    const app = join(root, "work", "app");
    mkdirSync(join(app, ".git"), { recursive: true });
    mkdirSync(home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(app);
    const old = process.umask(0o022);
    const mode = (path: string): string => (statSync(path).mode & 0o777).toString(8);
    try {
      const store = buildStore(checkSettings({ ...DEFAULT_SETTINGS, store: "sqlite" })) as SQLiteStore;
      await store.initialize();
      await store.close();
      const paths = [join(home, ".selfgraph"), join(home, ".selfgraph", "projects"), defaultStorePath("sqlite")];
      expect(paths.map(mode)).toEqual(["700", "700", "600"]);
      const explicit = join(root, "mine", "g.sqlite");
      const mine = buildStore(checkSettings({ ...DEFAULT_SETTINGS, store: "sqlite", uri: explicit })) as SQLiteStore;
      await mine.initialize();
      await mine.close();
      expect([mode(explicit), mode(dirname(explicit))]).toEqual(["644", "755"]);
      rmSync(join(home, ".selfgraph"), { recursive: true });
      mkdirSync(join(home, ".selfgraph"), { mode: 0o755 });
      buildStore(checkSettings({ ...DEFAULT_SETTINGS, store: "kuzu" }));
      expect([mode(join(home, ".selfgraph")), mode(join(home, ".selfgraph", "projects"))]).toEqual(["755", "700"]);
    } finally {
      process.umask(old);
      cwd.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("is a store name with a per-project default file", async () => {
    const app = join(dir, "app");
    mkdirSync(join(app, ".git"), { recursive: true });
    vi.stubEnv("HOME", dir);
    vi.stubEnv("USERPROFILE", dir);
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(app);
    const chunks: Record<"out" | "err", string[]> = { out: [], err: [] };
    const capture =
      (key: "out" | "err") =>
      (chunk: unknown, ...rest: unknown[]) => {
        chunks[key].push(String(chunk));
        (rest.find((r) => typeof r === "function") as (() => void) | undefined)?.();
        return true;
      };
    const out = vi.spyOn(process.stdout, "write").mockImplementation(capture("out"));
    const err = vi.spyOn(process.stderr, "write").mockImplementation(capture("err"));
    try {
      const store = buildStore(checkSettings({ ...DEFAULT_SETTINGS, store: "SQLite" })) as SQLiteStore;
      const digest = createHash("sha256").update(realpathSync(app)).digest("hex").slice(0, 12);
      expect([store instanceof SQLiteStore, store.path]).toEqual([
        true,
        join(dir, ".selfgraph", "projects", `app-${digest}.sqlite`),
      ]);
      await store.close();
      expect(storePackage({ SELFGRAPH_STORE: "sqlite" })).toBeNull();
      vi.stubEnv("SELFGRAPH_STORE", "sqlite");
      vi.stubEnv("SELFGRAPH_URI", join(dir, "cli.sqlite"));
      expect(await main(["--auth", "u:p", "entity", "create", "--name", "Ann", "--type", "Person"])).toBe(0);
      expect(chunks.err.join("")).toContain("warning: --auth is ignored by store sqlite");
      chunks.out.length = 0;
      expect(await main(["--store", "sqlite", "entity", "get", "person:ann"])).toBe(0);
      expect(JSON.parse(chunks.out.join("")).id).toBe("person:ann");
      expect(await main(["query", "MATCH (n) RETURN n"])).toBe(1);
      expect(chunks.err.join("")).toContain("error[unsupported_read]: the sqlite store cannot run Cypher");
    } finally {
      out.mockRestore();
      err.mockRestore();
      cwd.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("keeps the project's SQLite file and refuses while only its Kuzu file exists", async () => {
    const home = join(dir, "left");
    const app = join(home, "app");
    mkdirSync(join(app, ".git"), { recursive: true });
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("SELFGRAPH_STORE", undefined);
    vi.stubEnv("SELFGRAPH_URI", undefined);
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(app);
    const chunks: Record<"out" | "err", string[]> = { out: [], err: [] };
    const capture =
      (key: "out" | "err") =>
      (chunk: unknown, ...rest: unknown[]) => {
        chunks[key].push(String(chunk));
        (rest.find((r) => typeof r === "function") as (() => void) | undefined)?.();
        return true;
      };
    const out = vi.spyOn(process.stdout, "write").mockImplementation(capture("out"));
    const err = vi.spyOn(process.stderr, "write").mockImplementation(capture("err"));
    try {
      const [kuzu, path] = [defaultStorePath(), defaultStorePath("sqlite")];
      expect(await main(["--store", "kuzu", "entity", "create", "--name", "Ann", "--type", "Person"])).toBe(0);
      chunks.err.length = 0;
      expect(await main(["entity", "get", "person:ann"])).toBe(2);
      expect(chunks.err.join("").split("\n")[0]).toBe(
        "error[store_migration_required]: no store is set, so SelfGraph now uses HydraDB, but this project's graph " +
          `is in the Kuzu file '${kuzu}'; to copy it into HydraDB run selfgraph migrate, then selfgraph install again ` +
          "for the agents you set up, such as selfgraph install claude; or pass --store kuzu (or SELFGRAPH_STORE=kuzu)",
      );
      expect([chunks.err.join("").includes("field: store"), existsSync(path)]).toEqual([true, false]);
      expect(await main(["migrate", "--to", path])).toBe(0);
      chunks.out.length = 0;
      chunks.err.length = 0;
      expect(await main(["entity", "get", "person:ann"])).toBe(0);
      expect(JSON.parse(chunks.out.join("")).id).toBe("person:ann");
      expect(chunks.err.join("")).toContain(
        `this project's graph is in the SQLite file '${path}', so SelfGraph keeps using it; run selfgraph migrate ` +
          "to copy it into HydraDB, the default store",
      );
      const store = buildStore(DEFAULT_SETTINGS) as SQLiteStore;
      expect([store instanceof SQLiteStore, store.path]).toEqual([true, path]);
      await store.close();
      mkdirSync(defaultStorePath("hydradb"), { recursive: true });
      writeFileSync(join(defaultStorePath("hydradb"), "migrated"), path);
      const local = buildStore(DEFAULT_SETTINGS) as LocalHydraDBStore;
      expect(local).toBeInstanceOf(LocalHydraDBStore);
      await local.close();
    } finally {
      out.mockRestore();
      err.mockRestore();
      cwd.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("does not let an empty SQLite file hide the Kuzu graph, and names the stores of same-named folders", async () => {
    const home = join(dir, "hidden");
    const [app, moved] = [join(home, "a", "shop"), join(home, "b", "shop")];
    for (const folder of [app, moved]) mkdirSync(join(folder, ".git"), { recursive: true });
    for (const key of ["HOME", "USERPROFILE"]) vi.stubEnv(key, home);
    for (const key of ["SELFGRAPH_STORE", "SELFGRAPH_URI"]) vi.stubEnv(key, undefined);
    const chunks: string[] = [];
    const write = (chunk: unknown, ...rest: unknown[]) => {
      chunks.push(String(chunk));
      (rest.find((r) => typeof r === "function") as (() => void) | undefined)?.();
      return true;
    };
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(app);
    const streams = [process.stdout, process.stderr].map((s) => vi.spyOn(s, "write").mockImplementation(write));
    const run = async (...args: string[]) => {
      chunks.length = 0;
      return [await main(args), chunks.join("")] as const;
    };
    const create = ["entity", "create", "--type", "Person", "--name"];
    try {
      const [kuzu, sqlite] = [defaultStorePath(), defaultStorePath("sqlite")];
      const [, first] = await run("--store", "kuzu", ...create, "Ann");
      expect(first).toContain(`selfgraph: this folder has no default kuzu store yet, so SelfGraph creates '${kuzu}'\n`);
      expect((await run("--store", "sqlite", "entity", "list"))[0]).toBe(0);
      expect(existsSync(sqlite)).toBe(true);
      const [code, refused] = await run("entity", "list");
      expect([code, refused.includes("error[store_migration_required]")]).toEqual([2, true]);
      const [, migrated] = await run("migrate", "--to", join(home, "copy.sqlite"));
      expect(JSON.parse(migrated)).toMatchObject({ from: kuzu, namespaces: [{ namespace: "default" }] });
      vi.stubEnv("SELFGRAPH_KUZU_BUSY_TIMEOUT", "soon");
      const [bad, named] = await run("migrate", "--to", join(home, "late.sqlite"));
      vi.stubEnv("SELFGRAPH_KUZU_BUSY_TIMEOUT", undefined);
      expect(bad).toBe(2);
      expect(named).toContain(
        "kuzu_busy_timeout must be a non-negative number of seconds, got 'soon' (from SELFGRAPH_KUZU_BUSY_TIMEOUT)",
      );
      await run("--store", "sqlite", ...create, "Zed");
      expect((await run("entity", "list"))[1]).toContain('"Zed"');
      cwd.mockReturnValue(moved);
      const [, listed] = await run("--store", "sqlite", "entity", "list");
      expect(listed).toContain(
        `creates '${defaultStorePath("sqlite")}'; stores of folders named 'shop' exist: '${kuzu}', '${sqlite}'; a moved ` +
          "project or another worktree does not find its earlier graph, so to open one of the files, set the store and the uri to it\n",
      );
    } finally {
      for (const stream of [...streams, cwd]) stream.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("finds the shared Kuzu file of earlier releases from any project", async () => {
    const home = join(dir, "shared");
    const app = join(home, "app");
    mkdirSync(join(app, ".git"), { recursive: true });
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("SELFGRAPH_STORE", undefined);
    vi.stubEnv("SELFGRAPH_URI", undefined);
    const shared = join(home, ".selfgraph", "default.kuzu");
    const chunks: Record<"out" | "err", string[]> = { out: [], err: [] };
    const capture =
      (key: "out" | "err") =>
      (chunk: unknown, ...rest: unknown[]) => {
        chunks[key].push(String(chunk));
        (rest.find((r) => typeof r === "function") as (() => void) | undefined)?.();
        return true;
      };
    const out = vi.spyOn(process.stdout, "write").mockImplementation(capture("out"));
    const err = vi.spyOn(process.stderr, "write").mockImplementation(capture("err"));
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(app);
    const reset = () => {
      chunks.out.length = 0;
      chunks.err.length = 0;
    };
    try {
      const create = ["--store", "kuzu", "--uri", shared, "entity", "create", "--name", "Ann", "--type", "Person"];
      expect(await main(create)).toBe(0);
      reset();
      expect(await main(["entity", "get", "person:ann"])).toBe(2);
      expect(chunks.err.join("")).toContain(
        "error[store_migration_required]: no store is set, so SelfGraph now uses HydraDB, but this project's graph " +
          `is in the Kuzu file '${shared}'; to copy it into HydraDB run selfgraph migrate`,
      );
      expect(existsSync(defaultStorePath("hydradb"))).toBe(false);
      reset();
      expect(await main(["--store", "kuzu", "entity", "get", "person:ann"])).toBe(0);
      expect(JSON.parse(chunks.out.join("")).id).toBe("person:ann");
      expect(chunks.err.join("")).toContain(`this project has no Kuzu file, so SelfGraph opens '${shared}'`);
      expect(existsSync(defaultStorePath())).toBe(false);
      reset();
      expect(await main(["migrate", "--to", join(home, "out.sqlite")])).toBe(0);
      expect(JSON.parse(chunks.out.join("")).from).toBe(shared);
    } finally {
      out.mockRestore();
      err.mockRestore();
      cwd.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("keeps a project that started on its node there when its SQLite file appears", async () => {
    const home = join(dir, "node");
    const app = join(home, "app");
    mkdirSync(join(app, ".git"), { recursive: true });
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("SELFGRAPH_STORE", undefined);
    vi.stubEnv("SELFGRAPH_URI", undefined);
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(app);
    const chunks: Record<"out" | "err", string[]> = { out: [], err: [] };
    const capture =
      (key: "out" | "err") =>
      (chunk: unknown, ...rest: unknown[]) => {
        chunks[key].push(String(chunk));
        (rest.find((r) => typeof r === "function") as (() => void) | undefined)?.();
        return true;
      };
    const out = vi.spyOn(process.stdout, "write").mockImplementation(capture("out"));
    const err = vi.spyOn(process.stderr, "write").mockImplementation(capture("err"));
    vi.resetModules();
    vi.doMock("../src/stores/localHydradb.js", async () => {
      const { SQLiteStore: FileStore } = await import("../src/stores/sqlite.js");
      return {
        LocalHydraDBStore: class extends FileStore {
          constructor(folder: string) {
            super(join(folder, "node.sqlite"));
          }
        },
      };
    });
    try {
      const fresh = await import("../src/cli.js");
      expect(await fresh.main(["entity", "create", "--name", "Ann", "--type", "Person"])).toBe(0);
      expect(existsSync(join(defaultStorePath("hydradb"), "migrated"))).toBe(true);
      expect(await fresh.main(["--store", "sqlite", "entity", "create", "--name", "Zed", "--type", "Person"])).toBe(0);
      expect(existsSync(defaultStorePath("sqlite"))).toBe(true);
      chunks.out.length = 0;
      chunks.err.length = 0;
      expect(await fresh.main(["entity", "get", "person:ann"])).toBe(0);
      expect([JSON.parse(chunks.out.join("")).id, chunks.err.join("").includes("keeps using it")]).toEqual([
        "person:ann",
        false,
      ]);
    } finally {
      vi.doUnmock("../src/stores/localHydradb.js");
      vi.resetModules();
      out.mockRestore();
      err.mockRestore();
      cwd.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("opens the node of a project started with --store hydradb beside the shared Kuzu file", async () => {
    const home = join(dir, "beside");
    const shared = join(home, ".selfgraph", "default.kuzu");
    for (const name of ["app", "new"]) mkdirSync(join(home, name, ".git"), { recursive: true });
    mkdirSync(join(home, ".selfgraph"));
    writeFileSync(shared, "");
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("SELFGRAPH_STORE", undefined);
    vi.stubEnv("SELFGRAPH_URI", undefined);
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(join(home, "app"));
    const chunks: Record<"out" | "err", string[]> = { out: [], err: [] };
    const capture =
      (key: "out" | "err") =>
      (chunk: unknown, ...rest: unknown[]) => {
        chunks[key].push(String(chunk));
        (rest.find((r) => typeof r === "function") as (() => void) | undefined)?.();
        return true;
      };
    const out = vi.spyOn(process.stdout, "write").mockImplementation(capture("out"));
    const err = vi.spyOn(process.stderr, "write").mockImplementation(capture("err"));
    const reset = () => {
      chunks.out.length = 0;
      chunks.err.length = 0;
    };
    vi.resetModules();
    vi.doMock("../src/stores/localHydradb.js", async () => {
      const { SQLiteStore: FileStore } = await import("../src/stores/sqlite.js");
      return {
        LocalHydraDBStore: class extends FileStore {
          constructor(folder: string) {
            super(join(folder, "node.sqlite"));
          }
        },
      };
    });
    try {
      const fresh = await import("../src/cli.js");
      expect(await fresh.main(["entity", "get", "person:ann"])).toBe(2);
      expect(chunks.err.join("")).toContain(
        "error[store_migration_required]: no store is set, so SelfGraph now uses HydraDB, but this project's graph " +
          `is in the Kuzu file '${shared}'; to copy it into HydraDB run selfgraph migrate, then selfgraph install ` +
          "again for the agents you set up, such as selfgraph install claude; or pass --store kuzu (or " +
          "SELFGRAPH_STORE=kuzu); it is the file every project shared in earlier releases, so migrate copies all of " +
          "it into this project, or pass --store hydradb (or SELFGRAPH_STORE=hydradb) to start this project empty\n",
      );
      expect(await fresh.main(["--store", "hydradb", "entity", "create", "--name", "Ann", "--type", "Person"])).toBe(0);
      reset();
      expect(await fresh.main(["entity", "get", "person:ann"])).toBe(0);
      expect(JSON.parse(chunks.out.join("")).id).toBe("person:ann");
      cwd.mockReturnValue(join(home, "new"));
      reset();
      expect(await fresh.main(["entity", "get", "person:ann"])).toBe(2);
      expect(chunks.err.join("")).toContain("error[store_migration_required]");
    } finally {
      vi.doUnmock("../src/stores/localHydradb.js");
      vi.resetModules();
      out.mockRestore();
      err.mockRestore();
      cwd.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("init names the project's SQLite file and warns that --database is ignored", async () => {
    const home = join(dir, "init");
    const app = join(home, "app");
    mkdirSync(join(app, ".git"), { recursive: true });
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    for (const key of ["SELFGRAPH_STORE", "SELFGRAPH_URI", "SELFGRAPH_DATABASE", "SELFGRAPH_NAMESPACE"])
      vi.stubEnv(key, undefined);
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(app);
    const chunks: Record<"out" | "err", string[]> = { out: [], err: [] };
    const capture =
      (key: "out" | "err") =>
      (chunk: unknown, ...rest: unknown[]) => {
        chunks[key].push(String(chunk));
        (rest.find((r) => typeof r === "function") as (() => void) | undefined)?.();
        return true;
      };
    const out = vi.spyOn(process.stdout, "write").mockImplementation(capture("out"));
    const err = vi.spyOn(process.stderr, "write").mockImplementation(capture("err"));
    try {
      expect(await main(["--store", "sqlite", "entity", "create", "--name", "Ann", "--type", "Person"])).toBe(0);
      chunks.out.length = 0;
      chunks.err.length = 0;
      expect(await main(["--database", "other", "init"])).toBe(0);
      expect(JSON.parse(chunks.out.join(""))).toEqual({
        ok: true,
        store: "sqlite",
        namespace: "default",
        path: defaultStorePath("sqlite"),
      });
      const warned = chunks.err.join("");
      expect([
        warned.startsWith("warning: --database is ignored by store sqlite\n"),
        warned.includes("so SelfGraph keeps using it"),
      ]).toEqual([true, true]);
    } finally {
      out.mockRestore();
      err.mockRestore();
      cwd.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("persists a graph across reopen", async () => {
    const path = join(dir, "graph.sqlite");
    const g = new SelfGraph(new SQLiteStore(path), { namespace: "sq" });
    await g.initialize();
    await g.insert.facts({
      entities: [
        { name: "A", type: "T", id: "t:a" },
        { name: "B", type: "T", id: "t:b" },
      ],
      relations: [{ id: "relation:ab", from_entity: "t:a", type: "KNOWS", to_entity: "t:b" }],
    });
    await g.close();
    const again = new SelfGraph(new SQLiteStore(path), { namespace: "sq" });
    await again.initialize();
    expect((await again.entities.get("t:a"))?.name).toBe("A");
    expect((await again.relations.get("relation:ab"))?.to_entity).toBe("t:b");
    expect((await again.neighbors("t:a")).relations.map((r) => r.id)).toEqual(["relation:ab"]);
    await again.close();
  });

  it("writes a file with synchronous NORMAL in WAL mode", async () => {
    const store = new SQLiteStore(join(dir, "graph.sqlite"));
    const db = (store as unknown as { db: { prepare(sql: string): { get(): Record<string, unknown> } } }).db;
    expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(db.prepare("PRAGMA synchronous").get()).toEqual({ synchronous: 1 });
    await store.close();
  });

  it("leaves no erased text in the files once the graph is closed", async () => {
    const folder = join(dir, "erase");
    const secret = "PATIENT-HIV-POSITIVE-7731";
    const g = new SelfGraph(new SQLiteStore(join(folder, "graph.sqlite")), { namespace: "sq" });
    await g.initialize();
    await g.insert.text(`Medical note: ${secret}. Keep private. `.repeat(200), { source_id: "note-1" });
    for (let i = 0; i < 50; i++) {
      await g.insert.text(`Public doc ${i} about Paris. `.repeat(40), { source_id: `p${i}` });
    }
    await g.sources.erase("note-1");
    await g.close();
    const holding = readdirSync(folder).filter((name) => readFileSync(join(folder, name)).includes(secret));
    expect(holding).toEqual([]);
  });

  it("reads many edge ids at once like one read per id", async () => {
    let seed = 7;
    const pick = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * n);
    };
    const store = new SQLiteStore(":memory:");
    const g = new SelfGraph(store, { namespace: "ev" });
    await g.initialize();
    await g.insert.facts({ entities: Array.from({ length: 5 }, (_, i) => ({ type: "Person", name: `P${i}` })) });
    for (let round = 0; round < 4; round++) {
      const relations = Array.from({ length: 6 }, () => ({
        from_entity: `person:p${pick(5)}`,
        type: pick(2) ? "KNOWS" : "LIKES",
        to_entity: `person:p${pick(5)}`,
        properties: { round: pick(2) ? round : 0 },
      }));
      await g.insert.facts({ relations });
    }
    const edges = await store.matchEdges("ev", { from_label: "Entity", limit: 10_000 });
    const ids = [...new Set([...edges.map((e) => e.props.id as string), "relation:missing"])];
    for (let i = ids.length - 1; i > 0; i--) {
      const j = pick(i + 1);
      [ids[i], ids[j]] = [ids[j]!, ids[i]!];
    }
    const perId = await Promise.all(ids.map((id) => store.listEdgeVersions("ev", id)));
    expect(perId.some((versions) => versions.length > 1)).toBe(true);
    expect(await store.edgeVersions("ev", "Entity", "Entity", ids)).toEqual(perId.flat());
    expect(await store.edgeVersions("ev", null, null, ids)).toEqual(perId.flat());
    expect(await store.edgeVersions("ev", "Source", "Entity", ids)).toEqual([]);
    expect(await store.edgeVersions("ev", null, null, [])).toEqual([]);
    expect(await store.edgeVersions("ev", null, null, Array.from({ length: 257 }, String))).toBeNull();
    await g.close();
  });

  it("says why a database cannot be opened", () => {
    const folder = tempDir("sg-sqlite-open-");
    writeFileSync(join(folder, "file"), "x");
    const sub = join(folder, "file", "sub");
    for (const [path, reason] of [
      [join(sub, "x.db"), `cannot create directory ${pyRepr(sub)} (ENOTDIR)`],
      [folder, "unable to open database file"],
    ] as const) {
      expect(() => new SQLiteStore(path)).toThrow(
        expect.objectContaining({
          message: `could not open SQLite database ${pyRepr(path)}: ${reason}`,
          code: "store_unreachable",
        }),
      );
    }
  });

  it("rolls back a failed transaction and refuses Cypher and server URIs", async () => {
    const store = new SQLiteStore(":memory:");
    await store.initialize();
    await expect(
      store.transaction(async (tx) => {
        await tx.upsertNode("ns", "Entity", "x:y", { id: "x:y", ns: "ns" });
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await store.getNode("ns", "Entity", "x:y")).toBeNull();
    await expect(store.runCypher("RETURN 1")).rejects.toMatchObject({ code: "unsupported_read" });
    expect(() => new SQLiteStore("bolt://localhost:7687")).toThrow(
      expect.objectContaining({ code: "invalid_setting", field: "uri" }),
    );
    await store.close();
  });

  it("runs two writes started in the same tick without another writer", async () => {
    const store = new SQLiteStore(join(dir, "same-tick.sqlite"));
    await store.initialize();
    const writes = await Promise.allSettled([
      store.upsertNode("ns", "Entity", "a:1", { id: "a:1", ns: "ns" }),
      store.deleteEdges("ns", "r:1"),
    ]);
    expect(writes.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(await store.getNode("ns", "Entity", "a:1")).toMatchObject({ id: "a:1" });
    await store.close();
  });

  it("waits for another writer without blocking the event loop", async () => {
    const path = join(dir, "busy.sqlite");
    const store = new SQLiteStore(path);
    await store.initialize();
    const holder = new sqlite!.DatabaseSync(path);
    holder.exec("BEGIN IMMEDIATE");
    const started = Date.now();
    const writes = Promise.all([
      store.upsertNode("ns", "Entity", "x:y", { id: "x:y", ns: "ns" }),
      store.deleteEdges("ns", "r:1"),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(Date.now() - started).toBeLessThan(1000);
    holder.exec("COMMIT");
    holder.close();
    expect(await writes).toEqual([undefined, 0]);
    expect(await store.getNode("ns", "Entity", "x:y")).toMatchObject({ id: "x:y" });
    await store.close();
  });

  it("opens and reads while another process writes", async () => {
    const path = join(dir, "other-writer.sqlite");
    const g = new SelfGraph(new SQLiteStore(path), { namespace: "sq" });
    await g.insert.facts({ entities: [{ type: "Person", name: "Ann" }] });
    await g.close();
    const other = otherProcess(path);
    await other.sql("BEGIN IMMEDIATE");
    const started = Date.now();
    const again = new SelfGraph(new SQLiteStore(path), { namespace: "sq" });
    expect((await again.entities.list()).items.map((e) => e.name)).toEqual(["Ann"]);
    expect(Date.now() - started).toBeLessThan(2000);
    await again.close();
    await other.end();
  });

  it("opens a new file while another process creates it and keeps writing", async () => {
    const scratch = new SQLiteStore(join(dir, "schema.sqlite"));
    await scratch.initialize();
    await scratch.close();
    const reader = new sqlite!.DatabaseSync(join(dir, "schema.sqlite"));
    const schema = reader
      .prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*'")
      .all()
      .map((row) => String(row.sql));
    reader.close();
    const path = join(dir, "created.sqlite");
    const other = otherProcess(path);
    await other.sql("PRAGMA journal_mode = WAL", "BEGIN IMMEDIATE");
    const g = new SelfGraph(new SQLiteStore(path), { namespace: "sq" });
    const listed = g.entities.list();
    await sleep(300);
    await other.sql(...schema, "COMMIT", "BEGIN IMMEDIATE");
    expect((await listed).items).toEqual([]);
    await g.close();
    await other.end();
  });

  it("writes only the name rows that differ when an entity changes", async () => {
    const at = "2024-01-01T00:00:00+00:00";
    const ann = { id: "person:ann-lee", ns: "sq", type: "Person", name: "Ann Lee", created_at: at, updated_at: at };
    const [store, fresh] = [new SQLiteStore(":memory:"), new SQLiteStore(":memory:")];
    await Promise.all([store.initialize(), fresh.initialize()]);
    const write = (to: SQLiteStore, props: object) =>
      to.upsertNodes("sq", "Entity", [["person:ann-lee", { ...ann, ...props }]]);
    const changes = async (props: object) =>
      (await recorded(store, () => write(store, props)))
        .map(([sql]) => sql)
        .filter((sql) => /^(INSERT INTO|DELETE FROM) entity_/.test(sql) && !sql.includes("_dirty"));
    const rows = (of: SQLiteStore) =>
      ["entity_keys", "entity_terms_v5"].map((table) =>
        (of as unknown as RawSqlite).db.prepare(`SELECT ns, key, id FROM ${table}`).all(),
      );
    await write(store, { aliases: ["Annie Lee", "Bo"] });
    expect(await changes({ aliases: ["Annie Lee", "Bo"], source_count: 2 })).toEqual([]);
    expect(await changes({ aliases: ["Annie Lee", "Nan"] })).toHaveLength(4);
    await write(fresh, { aliases: ["Annie Lee", "Nan"] });
    expect(rows(store)).toEqual(rows(fresh));
    await store.close();
    await fresh.close();
  });

  it("raises a retryable write_conflict once the wait for a writer runs out", async () => {
    const path = join(dir, "locked.sqlite");
    const store = new SQLiteStore(path);
    await store.initialize();
    const holder = new sqlite!.DatabaseSync(path);
    holder.exec("BEGIN IMMEDIATE");
    vi.useFakeTimers();
    let exc: unknown;
    void store.upsertNode("ns", "Entity", "x:y", { id: "x:y", ns: "ns" }).catch((e: unknown) => {
      exc = e;
    });
    await vi.advanceTimersByTimeAsync(4900);
    expect(exc).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    expect(exc).toBeInstanceOf(TransientError);
    expect(exc).toMatchObject({
      code: "write_conflict",
      message: `SQLite database '${path.replaceAll("\\", "\\\\")}' is locked by another writer; wait longer with busy_timeout (currently 5 seconds)`,
    });
    expect((exc as TransientError).hint).toMatch(/^A concurrent write conflicted/);
    holder.exec("ROLLBACK");
    holder.close();
    await store.close();
  });

  it("looks for a free file often while another writer holds it", async () => {
    const path = join(dir, "often.sqlite");
    const store = new SQLiteStore(path, { busyTimeout: 1.5 });
    const g = new SelfGraph(store, { namespace: "sq" });
    await g.initialize();
    const holder = new sqlite!.DatabaseSync(path);
    holder.exec("BEGIN IMMEDIATE");
    const db = (store as unknown as { db: { exec(sql: string): void } }).db;
    const exec = db.exec.bind(db);
    let tries = 0;
    vi.spyOn(db, "exec").mockImplementation((sql) => {
      if (sql === "BEGIN IMMEDIATE" && ++tries === 40) holder.exec("ROLLBACK");
      exec(sql);
    });
    await g.entities.create("Bob", "Person");
    expect(tries).toBeGreaterThanOrEqual(40);
    holder.close();
    await g.close();
  });

  it("names the file in a write_conflict without repeating the wait", async () => {
    const path = join(dir, "conflict.sqlite");
    const store = new SQLiteStore(path);
    const g = new SelfGraph(store, { namespace: "sq" });
    await g.initialize();
    (store as unknown as { db: { exec(sql: string): void } }).db.exec("PRAGMA busy_timeout = 0");
    const holder = new sqlite!.DatabaseSync(path);
    holder.exec("BEGIN IMMEDIATE");
    const tx = vi.spyOn(store, "transaction");
    const exc = await g.entities.create("Bob", "Person").catch((e: unknown) => e);
    expect(tx).toHaveBeenCalledTimes(1);
    expect(exc).toBeInstanceOf(TransientError);
    expect(exc).toMatchObject({
      code: "write_conflict",
      message: `SQLite database '${path.replaceAll("\\", "\\\\")}' is locked by another writer; wait longer with busy_timeout (currently 5 seconds)`,
    });
    holder.exec("ROLLBACK");
    holder.close();
    await g.close();
  });

  it("catalog skips malformed and non-string types", async () => {
    const path = join(dir, "catalog-malformed.sqlite");
    const store = new SQLiteStore(path);
    await store.initialize();
    await store.upsertNode("sq", "Entity", "person:ada", { id: "person:ada", ns: "sq", type: "Person", name: "Ada" });
    await store.upsertNode("sq", "Entity", "person:bo", { id: "person:bo", ns: "sq", type: "Person", name: "Bo" });
    await store.upsertNode("sq", "Entity", "drink:cy", { id: "drink:cy", ns: "sq", type: "Drink", name: "Cy" });
    const raw = new sqlite!.DatabaseSync(path);
    const doc = JSON.parse(raw.prepare("SELECT doc FROM nodes WHERE id = 'person:ada'").get()!.doc as string) as Record<
      string,
      unknown
    >;
    doc.type = 123;
    raw.prepare("UPDATE nodes SET doc = ? WHERE id = 'person:ada'").run(JSON.stringify(doc));
    raw.exec("DROP INDEX IF EXISTS nodes_source_id");
    raw.exec("DROP INDEX IF EXISTS nodes_target_id");
    raw.prepare("UPDATE nodes SET doc = '{' WHERE id = 'person:bo'").run();
    raw.close();
    expect(await store.catalog("sq")).toEqual([new Map([["Drink", 1]]), new Map()]);
    await store.close();
  });

  it("pages snapshot nodes by keyset, not offset", async () => {
    const path = join(dir, `snap-paging-${process.pid}-${Math.random()}.sqlite`);
    const skips: string[] = [];
    const original = SQLiteStore.prototype.matchNodes;
    const spy = vi.spyOn(SQLiteStore.prototype, "matchNodes").mockImplementation(async function (
      this: SQLiteStore,
      ns: string,
      label: string,
      options: Parameters<typeof original>[2] = {},
    ) {
      if (options?.skip) skips.push(label);
      return original.call(this, ns, label, options);
    });
    const store = new SQLiteStore(path);
    const g = new SelfGraph(store, { namespace: "sq" });
    await g.insert.facts({
      entities: Array.from({ length: 600 }, (_, i) => ({ type: "Person", name: `P${i}` })),
    });
    skips.length = 0;
    const rows = await g.exportSnapshot();
    spy.mockRestore();
    expect(skips).toEqual([]);
    expect(rows[rows.length - 1]).toMatchObject({ kind: "end" });
    await g.close();
  });

  it("reads scheduled preferences in batches, not one query each", async () => {
    const path = join(dir, `sched-batch-${process.pid}-${Math.random()}.sqlite`);
    const calls: string[] = [];
    const original = SQLiteStore.prototype.listEdgeVersions;
    const spy = vi.spyOn(SQLiteStore.prototype, "listEdgeVersions").mockImplementation(async function (
      this: SQLiteStore,
      ns: string,
      eid: string,
    ) {
      calls.push(eid);
      return original.call(this, ns, eid);
    });
    const store = new SQLiteStore(path);
    const g = new SelfGraph(store, { namespace: "sq" });
    const ahead = new Date(Date.now() + 30 * 86_400_000);
    await g.entities.create("Ann", "Person");
    for (let i = 0; i < 20; i++) {
      await g.entities.create(`Drink${i}`, "Drink");
      await g.preferences.create("person:ann", `drink${i}`, `drink:drink${i}`, {
        stance: "disinterest",
        event_time: ahead,
      });
    }
    calls.length = 0;
    const got = await g.preferences.list("person:ann");
    spy.mockRestore();
    expect(got.items).toEqual([]);
    expect(calls).toEqual([]);
    await g.close();
  });

  it("batches endpoint probes when inserting relations", async () => {
    const path = join(dir, `edge-batch-${process.pid}-${Math.random()}.sqlite`);
    const store = new SQLiteStore(path);
    const g = new SelfGraph(store, { namespace: "sq" });
    const n = 1000;
    await g.insert.facts({
      entities: [
        ...Array.from({ length: n }, (_, i) => ({ type: "Person", name: `Person ${i}` })),
        ...Array.from({ length: n }, (_, i) => ({ type: "Company", name: `Company ${i}` })),
      ],
    });
    const prepares: string[] = [];
    const sqliteMod = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
    const originalPrepare = sqliteMod.DatabaseSync.prototype.prepare;
    const spy = vi.spyOn(sqliteMod.DatabaseSync.prototype, "prepare").mockImplementation(function (
      this: InstanceType<typeof sqliteMod.DatabaseSync>,
      sql: string,
      ...rest: unknown[]
    ) {
      prepares.push(sql);
      return (originalPrepare as (...args: unknown[]) => ReturnType<typeof originalPrepare>).call(this, sql, ...rest);
    });
    await g.insert.facts({
      relations: Array.from({ length: n }, (_, i) => ({
        from_entity: `person:person-${i}`,
        type: "WORKS_AT",
        to_entity: `company:company-${i}`,
      })),
    });
    spy.mockRestore();
    expect(prepares.length, `prepares=${prepares.length}`).toBeLessThan(3000);
    expect((await g.relations.list({ limit: 1000 })).items).toHaveLength(n);
    await g.close();
  });

  it("fails at once with busyTimeout 0 and names the setting in the write_conflict", async () => {
    const path = join(dir, "busy-zero.sqlite");
    const store = new SQLiteStore(path, { busyTimeout: 0 });
    await store.initialize();
    const holder = new sqlite!.DatabaseSync(path);
    holder.exec("BEGIN IMMEDIATE");
    const started = Date.now();
    const exc = await store.upsertNode("ns", "Entity", "x:y", { id: "x:y", ns: "ns" }).catch((e: unknown) => e);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(exc).toMatchObject({
      code: "write_conflict",
      message: `SQLite database '${path.replaceAll("\\", "\\\\")}' is locked by another writer; wait longer with busy_timeout (currently 0 seconds)`,
    });
    holder.exec("ROLLBACK");
    holder.close();
    await store.close();
  });

  it("waits for a writer that releases the file within busyTimeout", async () => {
    const path = join(dir, "busy-wait.sqlite");
    const store = new SQLiteStore(path, { busyTimeout: 2 });
    expect(store.busyTimeout).toBe(2);
    await store.initialize();
    const holder = new sqlite!.DatabaseSync(path);
    holder.exec("BEGIN IMMEDIATE");
    setTimeout(() => holder.exec("ROLLBACK"), 100);
    await store.upsertNode("ns", "Entity", "x:y", { id: "x:y", ns: "ns" });
    holder.close();
    expect(await store.getNode("ns", "Entity", "x:y")).toMatchObject({ id: "x:y" });
    await store.close();
  });

  it("fails fast opening a locked file when busyTimeout is 0", async () => {
    const path = join(dir, `busy-locked-${process.pid}-${Math.random()}.sqlite`);
    const ready = new SQLiteStore(path);
    await ready.initialize();
    await ready.close();
    const holder = new sqlite!.DatabaseSync(path);
    holder.exec("PRAGMA journal_mode = DELETE");
    holder.exec("BEGIN IMMEDIATE");
    const started = Date.now();
    expect(() => new SQLiteStore(path, { busyTimeout: 0 })).toThrow(
      expect.objectContaining({ code: "store_unreachable" }),
    );
    expect(Date.now() - started).toBeLessThan(2000);
    holder.exec("ROLLBACK");
    holder.close();
  });

  it("rejects a busyTimeout that is not a non-negative number of seconds", () => {
    const cases: Array<[number, string]> = [
      [-1, "-1"],
      [-0.5, "-0.5"],
      [Number.NaN, "nan"],
      [Number.POSITIVE_INFINITY, "inf"],
    ];
    for (const [given, shown] of cases) {
      expect(() => new SQLiteStore(":memory:", { busyTimeout: given })).toThrow(
        expect.objectContaining({
          code: "invalid_setting",
          field: "busy_timeout",
          message: `busy_timeout must be a non-negative number of seconds, got ${shown}`,
        }),
      );
    }
  });

  it("clamps a large busyTimeout to the SQLite maximum", async () => {
    const path = join(dir, "busy-clamp.sqlite");
    const store = new SQLiteStore(path, { busyTimeout: 3000000 });
    await store.initialize();
    const busyMs = (store as unknown as { busyMs: number }).busyMs;
    expect(busyMs).toBe(2147483647);
    const probe = new sqlite!.DatabaseSync(path);
    probe.exec(`PRAGMA busy_timeout = ${busyMs}`);
    expect(probe.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 2147483647 });
    probe.close();
    await store.close();
  });

  it("passes the sqlite_busy_timeout setting to the store", async () => {
    const path = join(dir, "busy-setting.sqlite");
    const store = buildStore({
      ...DEFAULT_SETTINGS,
      store: "sqlite",
      uri: path,
      sqlite_busy_timeout: "30",
    }) as SQLiteStore;
    expect(store).toBeInstanceOf(SQLiteStore);
    expect(store.busyTimeout).toBe(30);
    await store.close();
    expect(() => checkSettings({ ...DEFAULT_SETTINGS, sqlite_busy_timeout: "-1" })).toThrow(
      expect.objectContaining({
        code: "invalid_setting",
        field: "sqlite_busy_timeout",
        message: "sqlite_busy_timeout must be a non-negative number of seconds, got '-1'",
      }),
    );
  });

  it("rewrites changed source counts in batches on replace", async () => {
    const path = join(dir, `srccount-${process.pid}-${Math.random()}.sqlite`);
    const calls: string[] = [];
    const original = SQLiteStore.prototype.upsertNodes;
    const spy = vi.spyOn(SQLiteStore.prototype, "upsertNodes").mockImplementation(async function (
      this: SQLiteStore,
      ...args: Parameters<typeof original>
    ) {
      calls.push("upsertNodes");
      return original.apply(this, args);
    });
    const edgeReads: string[] = [];
    const updates: string[] = [];
    const originalEdge = SQLiteStore.prototype.getCurrentEdge;
    const edgeSpy = vi.spyOn(SQLiteStore.prototype, "getCurrentEdge").mockImplementation(async function (
      this: SQLiteStore,
      ...args: Parameters<typeof originalEdge>
    ) {
      if (new Error().stack?.includes("writeSourceCounts")) edgeReads.push("getCurrentEdge");
      return originalEdge.apply(this, args);
    });
    const originalUpdate = SQLiteStore.prototype.updateCurrentEdge;
    const updateSpy = vi.spyOn(SQLiteStore.prototype, "updateCurrentEdge").mockImplementation(async function (
      this: SQLiteStore,
      ...args: Parameters<typeof originalUpdate>
    ) {
      updates.push("updateCurrentEdge");
      return originalUpdate.apply(this, args);
    });
    const store = new SQLiteStore(path);
    const g = new SelfGraph(store, { namespace: "sq" });
    const n = 200;
    const entities = [
      ...Array.from({ length: n }, (_, i) => ({ type: "Person", name: `Person ${i}` })),
      ...Array.from({ length: n }, (_, i) => ({ type: "Company", name: `Company ${i}` })),
    ];
    const relations = Array.from({ length: n }, (_, i) => ({
      from_entity: `person:person-${i}`,
      type: "WORKS_AT",
      to_entity: `company:company-${i}`,
    }));
    await g.insert.text("seed", { source_id: "doc", facts: { entities, relations } });
    await g.insert.text("seed again", { source_id: "doc2", facts: { entities, relations } });
    calls.length = 0;
    const half = n / 2;
    await g.insert.text("seed v2", {
      source_id: "doc",
      facts: {
        entities: [...entities.slice(0, half), ...entities.slice(n, n + half)],
        relations: relations.slice(0, half),
      },
      replace_source: true,
    });
    spy.mockRestore();
    edgeSpy.mockRestore();
    updateSpy.mockRestore();
    expect(calls.length).toBeLessThanOrEqual(25);
    expect(edgeReads).toEqual([]);
    expect(updates).toEqual([]);
    expect((await g.entities.get("person:person-150"))?.source_count).toBe(1);
    expect((await g.entities.get("person:person-50"))?.source_count).toBe(2);
    const dropped = (await g.relations.list({ from_entity: "person:person-150", type: "WORKS_AT" })).items[0]!;
    const kept = (await g.relations.list({ from_entity: "person:person-50", type: "WORKS_AT" })).items[0]!;
    expect(dropped.source_count).toBe(1);
    expect(kept.source_count).toBe(2);
    await g.close();
  });

  it("pages a filtered entity list by keyset, not offset", async () => {
    const path = join(dir, `list-paging-${process.pid}-${Math.random()}.sqlite`);
    const skips: string[] = [];
    const original = SQLiteStore.prototype.matchNodes;
    const spy = vi.spyOn(SQLiteStore.prototype, "matchNodes").mockImplementation(async function (
      this: SQLiteStore,
      ns: string,
      label: string,
      options: Parameters<typeof original>[2] = {},
    ) {
      if (options?.skip) skips.push(label);
      return original.call(this, ns, label, options);
    });
    const store = new SQLiteStore(path);
    const g = new SelfGraph(store, { namespace: "sq" });
    await g.insert.facts({
      entities: [
        ...Array.from({ length: 1200 }, (_, i) => ({ type: "Person", name: `Person ${i}` })),
        ...Array.from({ length: 3 }, (_, i) => ({ type: "Rare", name: `Rare ${i}` })),
      ],
    });
    skips.length = 0;
    const found = await g.entities.list({ type: "Rare" });
    spy.mockRestore();
    expect(found.items.map((e) => e.id)).toEqual(["rare:rare-0", "rare:rare-1", "rare:rare-2"]);
    expect(skips).toEqual([]);
    await g.close();
  });

  it("reads only the entities near a type for a type filter", async () => {
    const path = join(dir, `type-seek-${process.pid}-${Math.random()}.sqlite`);
    const store = new SQLiteStore(path);
    const g = new SelfGraph(store, { namespace: "sq" });
    const spelled = [
      ["Org", "A"],
      ["Org Team", "B"],
      ["Org", "C"],
      ["Straße", "Ann"],
      ["STRASSE", "Bob"],
      ["Strasse X", "Cy"],
    ];
    await g.insert.facts(
      {
        entities: [
          ...Array.from({ length: 1200 }, (_, i) => ({ type: "Company", name: `C ${i}` })),
          ...spelled.map(([type, name]) => ({ type: type!, name: name! })),
        ],
        relations: [{ from_entity: "company:c-0", type: "OWNS", to_entity: "company:zz-ghost" }],
      },
      { placeholders: true },
    );
    let read = 0;
    let calls = 0;
    const original = SQLiteStore.prototype.matchNodes;
    const spy = vi.spyOn(SQLiteStore.prototype, "matchNodes").mockImplementation(async function (
      this: SQLiteStore,
      ns: string,
      label: string,
      options: Parameters<typeof original>[2] = {},
    ) {
      const rows = await original.call(this, ns, label, options);
      read += rows.length;
      calls++;
      return rows;
    });
    const first = await g.entities.iterate({ type: "org" }).next();
    expect(first.value?.id).toBe("org:a");
    expect(read).toBeLessThanOrEqual(DEFAULT_PAGE_LIMIT + 1);
    calls = 0;
    const page = await g.entities.list({ type: "company", placeholder: true, limit: 2 });
    expect(page.items.map((e) => e.id)).toEqual(["company:zz-ghost"]);
    expect(calls).toBeLessThanOrEqual(20);
    spy.mockRestore();
    const pageIds = async (graph: SelfGraph, type: string): Promise<string[]> => {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const next = await graph.entities.list({ type, limit: 1, cursor });
        seen.push(...next.items.map((e) => e.id));
        cursor = next.next_cursor;
      } while (cursor !== null);
      return seen;
    };
    expect(await pageIds(g, "strasse")).toEqual(["strasse:bob", "straße:ann"]);
    const s = new SelfGraph(store, { namespace: "sq", schema: { entities: [{ name: "Org", aliases: ["Org Team"] }] } });
    expect(await pageIds(s, "org")).toEqual(["org-team:b", "org:a", "org:c"]);
    await g.close();
  });

  it("reads a version's chunks once per retrieve without the word index", async () => {
    const path = join(dir, "collect-once.sqlite");
    const store = new SQLiteStore(path);
    const chunkReads: string[] = [];
    const original = SQLiteStore.prototype.matchNodes;
    const spy = vi.spyOn(SQLiteStore.prototype, "matchNodes").mockImplementation(async function (
      this: SQLiteStore,
      ns: string,
      label: string,
      options: Parameters<typeof original>[2] = {},
    ) {
      if (label === "Chunk") chunkReads.push(label);
      return original.call(this, ns, label, options);
    });
    const g = new SelfGraph(store, { namespace: "sq" });
    const text = Array.from(
      { length: 400 },
      (_, i) =>
        `Paragraph ${i} discusses Person${i} and their work at Company${i} in detail with several words about Topic${i}.`,
    ).join("\n\n");
    await g.insert.text(text, { source_id: "doc" });
    Object.defineProperty(store, "passageIndex", { value: undefined });
    chunkReads.length = 0;
    const found = await g.retrieve("Who discusses words about Person150?", { max_nodes: 50, budget_tokens: 20000 });
    spy.mockRestore();
    expect(chunkReads.length).toBeLessThanOrEqual(3);
    expect(found.context_records.filter((r) => r.kind === "passage").length).toBeGreaterThan(6);
    expect(found.context.length).toBeGreaterThan(0);
    await g.close();
  });

  it("leaves an empty target file empty when a migrate copy fails", async () => {
    const [kuzu, target] = [join(dir, "partial.kuzu"), join(dir, "partial.sqlite")];
    for (const namespace of ["one", "two"]) {
      const g = new SelfGraph(new KuzuStore(kuzu), { namespace });
      await g.insert.facts({ entities: [{ type: "Person", name: "Ann" }] });
      await g.close();
    }
    const ready = new SelfGraph(new SQLiteStore(target));
    await ready.initialize();
    await ready.close();
    const real = SelfGraph.prototype.importSnapshot;
    const copy = vi.spyOn(SelfGraph.prototype, "importSnapshot").mockImplementation(async function (
      this: SelfGraph,
      rows,
    ) {
      if (this.namespace === "two") throw new Error("disk full");
      return real.call(this, rows);
    });
    const quiet = (...rest: unknown[]) => {
      (rest.find((r) => typeof r === "function") as (() => void) | undefined)?.();
      return true;
    };
    const out = vi.spyOn(process.stdout, "write").mockImplementation(quiet);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(quiet);
    try {
      expect(await main(["migrate", "--from", kuzu, "--to", target])).toBe(1);
      copy.mockRestore();
      const empty = new SelfGraph(new SQLiteStore(target));
      expect(await empty.namespaces()).toEqual([]);
      await empty.close();
      expect(readdirSync(dir).filter((f) => f.startsWith("partial.sqlite"))).toEqual(["partial.sqlite"]);
      expect(await main(["migrate", "--from", kuzu, "--to", target])).toBe(0);
    } finally {
      copy.mockRestore();
      out.mockRestore();
      err.mockRestore();
    }
  });

  it("reads evidence and sources through property indexes", async () => {
    const llm: LLMClient = {
      async generate({ output }) {
        const [field] = Object.keys((output as unknown as { shape: object }).shape);
        if (field !== "entities") return { [field as string]: [] } as never;
        return {
          entities: [
            { type: "Company", name: "Acme" },
            { type: "Person", name: "Ann" },
          ],
        } as never;
      },
    };
    const store = new SQLiteStore(":memory:");
    const g = new SelfGraph(store, { namespace: "sq", llm });
    await g.initialize();
    await g.insert.sync({ a: "Ann works at Acme.", b: "Ann joined Acme." });
    const seen = await recorded(store, async () => {
      await g.insert.sync({ c: "Ann likes Acme." });
      await g.insert.sync({ a: "Ann left Acme." });
    });
    expectIndexed(store, seen);
    await g.close();
  });

  it.skipIf(process.getuid?.() === 0)("reads a read-only file made before the property indexes", async () => {
    const llm: LLMClient = {
      async generate({ output }) {
        const [field] = Object.keys((output as unknown as { shape: object }).shape);
        if (field !== "entities") return { [field as string]: [] } as never;
        return {
          entities: [
            { type: "Company", name: "Acme" },
            { type: "Person", name: "Ann" },
          ],
        } as never;
      },
    };
    const path = join(dir, "readonly.sqlite");
    let g = new SelfGraph(new SQLiteStore(path), { namespace: "sq", llm });
    await g.insert.sync({ a: "Ann works at Acme.", b: "Ann joined Acme." });
    const target = (await g.store.matchNodes("sq", "Evidence"))[0]?.target_id;
    const want = await g.store.matchNodes("sq", "Evidence", { equals: { target_id: target } });
    const entities = (await g.entities.list()).items;
    await g.close();
    const conn = new (sqlite as typeof import("node:sqlite")).DatabaseSync(path);
    conn.exec("DROP INDEX nodes_target_id; DROP INDEX nodes_source_id");
    conn.close();
    const raw = new SQLiteStore(path);
    expect(await raw.matchNodes("sq", "Evidence", { equals: { target_id: target } })).toEqual(want);
    await raw.close();
    chmodSync(path, 0o400);
    try {
      g = new SelfGraph(new SQLiteStore(path), { namespace: "sq" });
      expect((await g.entities.list()).items).toEqual(entities);
      expect(await g.store.matchNodes("sq", "Evidence", { equals: { target_id: target } })).toEqual(want);
      expect(await g.store.matchNodes("sq", "Evidence", { any_of: { source_id: [want[0]?.source_id] } })).not.toEqual(
        [],
      );
      await g.close();
    } finally {
      chmodSync(path, 0o600);
    }
  });

  it("finds entities through the entity key table instead of reading every entity", async () => {
    const path = join(dir, "entity-keys.sqlite");
    let g = new SelfGraph(new SQLiteStore(path), { namespace: "sq" });
    const people = Array.from({ length: 30 }, (_, i) => ({ type: "Person", name: `Person ${i}` }));
    await g.insert.facts({ entities: [...people, { type: "Person", name: "José Müller", aliases: ["Pepe"] }] });
    const scans: string[] = [];
    const read = g.store.matchNodes.bind(g.store);
    g.store.matchNodes = (ns, label, options) => {
      scans.push(label);
      return read(ns, label, options);
    };
    for (const name of ["pepe", "Jose Muller", "Person 7"]) expect(await g.entities.find(name)).toHaveLength(1);
    expect(scans).not.toContain("Entity");
    await g.entities.update("person:josé-müller", { remove_aliases: ["Pepe"] });
    expect(await g.entities.find("pepe")).toEqual([]);
    await g.entities.delete("person:person-7");
    await g.close();
    const db = new sqlite!.DatabaseSync(path);
    expect(db.prepare("SELECT 1 FROM entity_keys WHERE id = 'person:person-7'").all()).toEqual([]);
    db.exec("DROP TRIGGER nodes_drop_keys; DROP TABLE entity_keys");
    db.close();
    g = new SelfGraph(new SQLiteStore(path), { namespace: "sq" });
    expect((await g.entities.find("Jose Muller")).map((m) => m.entity.id)).toEqual(["person:josé-müller"]);
    await g.close();
  });

  it("resolves an alias another writer added without key rows", async () => {
    const path = join(dir, "older-writer.sqlite");
    let g = new SelfGraph(new SQLiteStore(path), { namespace: "sq" });
    await g.insert.facts({ entities: [{ name: "Robert Smith", type: "Person" }] });
    await g.close();
    const raw = new sqlite!.DatabaseSync(path);
    raw.exec(`UPDATE nodes SET doc = json_set(doc, '$.aliases', json('["Bobby"]')) WHERE label = 'Entity'`);
    raw.close();
    g = new SelfGraph(new SQLiteStore(path), { namespace: "sq" });
    const res = await g.insert.facts({ entities: [{ name: "Bobby", type: "Person" }] });
    expect(res.entities.map((e) => e.id)).toEqual(["person:robert-smith"]);
    expect((await g.entities.find("Bobby")).map((m) => m.entity.id)).toEqual(["person:robert-smith"]);
    await g.close();
  });

  it("refuses writes and keeps reads under the read_only setting", async () => {
    const path = join(dir, "read-only-setting.sqlite");
    let g = SelfGraph.connect({ store: "sqlite", uri: path, namespace: "sq" });
    await g.insert.facts({ entities: [{ type: "Person", name: "Jane Doe" }] });
    await g.close();
    g = SelfGraph.connect({ store: "sqlite", uri: path, namespace: "sq", read_only: true });
    try {
      expect((await g.entities.get("person:jane-doe"))?.name).toBe("Jane Doe");
      await expect(g.insert.facts({ entities: [{ type: "Person", name: "Bob Roe" }] })).rejects.toMatchObject({
        code: "read_only_store",
        message: "SQLite statement failed: this SQLite database is open read-only and refuses writes",
      });
    } finally {
      await g.close();
    }
    g = SelfGraph.connect({ store: "sqlite", uri: path, namespace: "sq" });
    expect(await g.entities.get("person:bob-roe")).toBeNull();
    await g.close();
  });

  it("filters on indexed properties as a full scan does", async () => {
    let seed = 7;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const choice = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)] as T;
    const sample = <T>(items: readonly T[], n: number): T[] =>
      [...items].sort(() => rand() - 0.5).slice(0, Math.min(n, items.length));
    const store = new SQLiteStore(":memory:");
    await store.initialize();
    const pick = ["t1", "t2", "t3", null, 4, "s1", "s2"];
    const nodes: Record<string, Array<Record<string, unknown>>> = {};
    for (const label of ["Evidence", "SourceVersion"]) {
      nodes[label] = [];
      for (let i = 0; i < 300; i++) {
        const props: Record<string, unknown> = { id: `${label}${String(i).padStart(3, "0")}`, ns: "sq" };
        for (const key of ["target_id", "source_id"]) {
          const value = choice([...pick, "absent"]);
          if (value !== "absent") props[key] = value;
        }
        nodes[label].push(props);
      }
      await store.upsertNodes(
        "sq",
        label,
        nodes[label].map((p) => [p.id as string, p]),
      );
    }
    const scan = (label: string, equals: Record<string, unknown>, anyOf: Record<string, unknown[]>) =>
      (nodes[label] ?? [])
        .filter(
          (n) =>
            Object.entries(equals).every(([k, v]) => n[k] === v) &&
            Object.entries(anyOf).every(([k, vs]) => k in n && vs.includes(n[k])),
        )
        .map((n) => n.id);
    const values = pick.filter((v) => v !== null);
    let doomed: unknown[] = [];
    const seen = await recorded(store, async () => {
      for (let round = 0; round < 200; round++) {
        const label = choice(["Evidence", "SourceVersion"]);
        const keys = sample(["target_id", "source_id"], 1 + Math.floor(rand() * 2));
        const equals: Record<string, unknown> = rand() < 0.5 ? { [keys[0] as string]: choice(values) } : {};
        const anyOf = Object.fromEntries(
          keys.filter((k) => !(k in equals)).map((k) => [k, sample(values, Math.floor(rand() * 4))]),
        );
        const limit = choice([2, 5, 1000]);
        const got: unknown[] = [];
        let after: string | undefined;
        for (;;) {
          const page = await store.matchNodes("sq", label, { equals, any_of: anyOf, limit, id_gt: after });
          got.push(...page.map((n) => n.id));
          if (page.length < limit) break;
          after = page.at(-1)?.id as string;
        }
        expect([label, equals, anyOf, got]).toEqual([label, equals, anyOf, scan(label, equals, anyOf)]);
      }
      doomed = scan("Evidence", { target_id: "t2" }, {});
      expect(await store.deleteNodesBy("sq", "Evidence", { target_id: "t2" })).toBe(doomed.length);
    });
    expect(await store.matchNodes("sq", "Evidence", { any_of: { id: doomed } })).toEqual([]);
    expectIndexed(store, seen);
    await store.close();
  });
});

type RawSqlite = {
  execute: (sql: string, params?: readonly unknown[], write?: boolean) => unknown;
  db: { prepare: (sql: string) => { all: (...values: unknown[]) => Array<{ detail: string }> } };
};

async function recorded(store: SQLiteStore, work: () => Promise<void>): Promise<Array<[string, readonly unknown[]]>> {
  const raw = store as unknown as RawSqlite;
  const seen: Array<[string, readonly unknown[]]> = [];
  const execute = raw.execute;
  raw.execute = function (sql, params = [], write = false) {
    seen.push([sql, params]);
    return execute.call(this, sql, params, write);
  };
  try {
    await work();
  } finally {
    raw.execute = execute;
  }
  return seen;
}

function expectIndexed(store: SQLiteStore, seen: Array<[string, readonly unknown[]]>): void {
  const keys = ["$.target_id", "$.source_id"];
  const parts = (sql: string, params: readonly unknown[]) => [...params, ...sql.split("'")];
  const keyed = seen.filter(
    ([sql, params]) => sql.includes("FROM nodes n") && parts(sql, params).some((p) => keys.includes(p as string)),
  );
  expect(keys.every((k) => keyed.some(([sql, params]) => parts(sql, params).includes(k)))).toBe(true);
  for (const [sql, params] of keyed) {
    const plan = (store as unknown as RawSqlite).db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(...params)
      .map((row) => row.detail)
      .join(" ");
    expect([sql, plan]).toEqual([sql, expect.stringMatching(/INDEX nodes_(target|source)_id /)]);
  }
}
