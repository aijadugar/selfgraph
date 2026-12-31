import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { GraphAccess } from "../src/access.js";
import { watchCode } from "../src/cli.js";
import * as files from "../src/code/files.js";
import { available } from "../src/code/parse.js";
import {
  type CodeFile,
  type CodeIndexResult,
  type FactsInput,
  KuzuStore,
  type LLMClient,
  SelfGraph,
} from "../src/index.js";
import { epochMicros } from "../src/internal/time.js";
import { boundedCodeIndex, callTool, close, configure } from "../src/mcp.js";
import { currentVersions, retiredEntities } from "../src/ops.js";
import * as provenance from "../src/provenance.js";
import { DEFAULT_SETTINGS } from "../src/runtime.js";
import { buildCli, cliError, freshGraphs, KUZU_SPEC, runCli, tempDir, tempKuzu, uniqueNs } from "./helpers.js";

const FIXTURE = fileURLToPath(new URL("../../tests/fixtures/code", import.meta.url));

/**
 * Write a small source tree.
 *
 * @param root (string): the root directory.
 * @param files (Record<string, string>): each relative path with its text.
 * @return (string): the root.
 */
function tree(root: string, files: Record<string, string>): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/**
 * Map each file a code index changed to its status.
 *
 * @param result (CodeIndexResult): the result.
 * @return (Record<string, string>): each path that is not unchanged, with its status.
 */
function statuses(result: CodeIndexResult): Record<string, string> {
  return Object.fromEntries(result.files.filter((f) => f.status !== "unchanged").map((f) => [f.path, f.status]));
}

/**
 * List the endpoints of the current relations of a type.
 *
 * @param g (SelfGraph): the graph.
 * @param type (string): the relation type.
 * @return (Promise<string[]>): each relation as "from -> to", sorted.
 */
async function current(g: SelfGraph, type: string): Promise<string[]> {
  const { items } = await g.relations.list({ type, limit: 100 });
  return items.map((r) => `${r.from_entity} -> ${r.to_entity}`).sort();
}

/**
 * Read the stored source versions, oldest first.
 *
 * @param g (SelfGraph): the graph.
 * @return (Promise<Record<string, unknown>[]>): the version rows.
 */
async function versionRows(g: SelfGraph): Promise<Record<string, unknown>[]> {
  const rows = await g.store.matchNodes(g.namespace, "SourceVersion", { limit: 1000 });
  return rows.sort((a, b) => (String(a.created_at) < String(b.created_at) ? -1 : 1));
}

/**
 * Read who wrote each stored version of the code files.
 *
 * @param g (SelfGraph): the graph.
 * @return (Promise<Record<string, unknown[]>>): the code_index mark of each version by source id, oldest first.
 */
async function marks(g: SelfGraph): Promise<Record<string, unknown[]>> {
  const found: Record<string, unknown[]> = {};
  for (const row of await versionRows(g)) {
    const id = String(row.source_id);
    if (!id.startsWith("commit:")) found[id] = [...(found[id] ?? []), row.code_index ?? null];
  }
  return found;
}

const skips = (result: CodeIndexResult) => result.skipped.map((s) => [s.path, s.reason]);
const placeholders = async (g: SelfGraph) => (await g.entities.list({ placeholder: true })).items;
const DEF = (name: string) => `def ${name}():\n    pass\n`;
const importer = (name: string) => `from ${name} import one\n\n\ndef run():\n    one()\n`;
const OWNS_NOTE: FactsInput = {
  entities: [
    { type: "Person", name: "Ann" },
    { type: "Service", name: "App" },
  ],
  relations: [{ from_entity: "person:ann", type: "OWNS", to_entity: "service:app" }],
};

describe.skipIf(!available("python"))("incremental code index", () => {
  const open = freshGraphs(KUZU_SPEC, "code_incremental");
  const dir = tempDir("sg-code-incremental-");
  const uri = tempKuzu("sg-code-mcp-");
  afterAll(close);
  beforeAll(buildCli);

  for (const point of ["recordSource", "linkVersion"] as const) {
    const path = tempKuzu("sg-code-retry-");
    it(`retries an unlinked version after interruption at ${point}`, async () => {
      const root = tree(join(dir, point), { "a.py": "def twice(x):\n    return x * 2\n" });
      const error = new Error("interrupted index");
      const record = provenance.recordSource;
      const spy =
        point === "recordSource"
          ? vi.spyOn(provenance, point).mockImplementationOnce(async (...args) => {
              await record(...args);
              throw error;
            })
          : vi.spyOn(provenance, point).mockRejectedValueOnce(error);
      try {
        await using graph = new SelfGraph(new KuzuStore(path));
        await expect(graph.code.index(root)).rejects.toThrow("interrupted index");
      } finally {
        spy.mockRestore();
      }

      await using graph = new SelfGraph(new KuzuStore(path));
      const { graph: access } = graph.code as unknown as { graph: GraphAccess };
      const linked = () => access.read((store, ns) => currentVersions(store, ns, "a.py"));
      expect(await linked()).toEqual([]);
      tree(root, { "b.py": "def other():\n    pass\n" });
      const retry = await graph.code.index(root);
      expect(statuses(retry)).toEqual({ "a.py": "added", "b.py": "added" });
      expect(await linked()).toEqual([retry.files[0]!.source_version]);
      const source = await graph.sources.get("a.py");
      expect([source?.versions.length, source?.entities, source?.relations]).toEqual([1, 2, 1]);
      expect((await graph.code.index(root)).files.map((f) => f.status)).toEqual(["unchanged", "unchanged"]);
    });
  }

  const interrupted = tempKuzu("sg-code-deleted-");
  it("retires a file deleted after an interrupted index", async () => {
    const root = tree(join(dir, "interrupted"), { "b.py": "def other():\n    pass\n" });
    const error = new Error("interrupted index");
    const record = provenance.recordSource;
    {
      await using graph = new SelfGraph(new KuzuStore(interrupted));
      await graph.code.index(root);
    }

    for (const name of ["b.py", "a.py"]) {
      tree(root, { [name]: "def twice(x):\n    return x * 2\n" });
      const spy =
        name === "b.py"
          ? vi.spyOn(provenance, "recordSource").mockImplementationOnce(async (...args) => {
              await record(...args);
              throw error;
            })
          : vi.spyOn(provenance, "linkVersion").mockRejectedValueOnce(error);
      const hold = vi.spyOn(KuzuStore.prototype, "holdWrites").mockImplementation(() => {});
      try {
        await using graph = new SelfGraph(new KuzuStore(interrupted));
        await expect(graph.code.index(root)).rejects.toThrow("interrupted index");
      } finally {
        spy.mockRestore();
        hold.mockRestore();
      }

      rmSync(join(root, name));
      await using graph = new SelfGraph(new KuzuStore(interrupted));
      const relations = async () => (await graph.relations.list({ from_entity: `file:${name}` })).items;
      expect(await relations()).toHaveLength(1);
      expect(statuses(await graph.code.index(root))).toEqual({ [name]: "removed" });
      expect(await relations()).toEqual([]);
      expect(statuses(await graph.code.index(root))).toEqual({});
    }

    await using graph = new SelfGraph(new KuzuStore(interrupted));
    const spy = vi.spyOn(provenance, "linkVersion").mockRejectedValueOnce(error);
    try {
      const stopped = await graph.insert.sync({ "note.md": "Ann works at Acme." });
      expect(stopped.sources.map((s) => s.status)).toEqual(["failed"]);
    } finally {
      spy.mockRestore();
    }
    const emptied = await graph.insert.sync({ "note.md": "" });
    expect(emptied.sources.map((s) => [s.source_id, s.status])).toEqual([["note.md", "removed"]]);
  });

  const one = "import os\n\n\ndef one():\n    return os.getcwd()\n\n\ndef keep():\n    return one()\n";
  const two = "import sys\n\n\ndef two():\n    return sys.argv\n\n\ndef keep():\n    return two()\n";
  type Text = string | null;
  for (const [name, earlier, stopped, stop, then] of [
    ["an edit stopped at the entity evidence, reverted", [one], two, "entity evidence", one],
    ["an edit stopped at the entities, deleted", [one], two, "entities", null],
    ["an edit stopped at the relations, deleted", [one], two, "relations", null],
    ["an edit stopped at the relations, reverted", [one], two, "relations", one],
    ["an edit stopped at the relations, emptied", [one], two, "relations", ""],
    ["an edit stopped at the relation evidence, deleted", [one], two, "evidence", null],
    ["an edit stopped at the relation evidence, edited again", [one], two, "evidence", `${two}\n`],
    ["an earlier text stopped at the relations, deleted", [one, two], one, "relations", null],
    ["a removal stopped at the relations, restored", [one], null, "relations", one],
    ["a removal stopped at the version marks, restored", [one], null, "marks", one],
    ["a removal stopped at the version marks, still gone", [one], null, "marks", null],
  ] as ReadonlyArray<
    readonly [string, string[], Text, "entity evidence" | "entities" | "evidence" | "relations" | "marks", Text]
  >) {
    const paths = [tempKuzu("sg-code-whole-"), tempKuzu("sg-code-stopped-")] as const;
    it(`holds only what the sources state after ${name}`, async () => {
      const root = tree(join(dir, name), { "b.py": "def other():\n    pass\n" });
      const index = async (graph: SelfGraph, text: Text) => {
        if (text === null) rmSync(join(root, "a.py"), { force: true });
        else tree(root, { "a.py": text });
        return statuses(await graph.code.index(root));
      };
      const held = async (graph: SelfGraph) => {
        const { graph: access } = graph.code as unknown as { graph: GraphAccess };
        const ids = ["callsite:a.py:one", "callsite:a.py:two"];
        const { items } = await graph.relations.list({ limit: 100 });
        return {
          relations: items.map((r) => [r.from_entity, r.type, r.to_entity, r.source_count].join(" ")).sort(),
          retired: await access.read((store, ns) => retiredEntities(store, ns, ids)),
        };
      };
      const note = async (graph: SelfGraph) => {
        const [from_entity, to_entity] = ["function:a.py:keep", "function:a.py:two"];
        const entities = [from_entity, to_entity].map((id) => ({ id, type: "Function", name: id.split(":")[2]! }));
        await graph.insert.facts(
          { entities, relations: [{ from_entity, type: "CALLS", to_entity }] },
          { source_id: "note.md" },
        );
      };
      let whole: Awaited<ReturnType<typeof held>>;
      {
        await using graph = new SelfGraph(new KuzuStore(paths[0]));
        for (const text of [...earlier, stopped]) await index(graph, text);
        await note(graph);
        await index(graph, then);
        whole = await held(graph);
      }
      {
        const store = new KuzuStore(paths[1]);
        await using graph = new SelfGraph(store);
        for (const text of earlier) await index(graph, text);
        const error = new Error("interrupted index");
        const nodes = store.upsertNodes.bind(store);
        const edges = store.createEdges.bind(store);
        store.upsertNodes = async (ns, label, rows, options) => {
          if (stop === "marks" && label === "SourceVersion" && rows.some(([, props]) => props.replaced_by)) throw error;
          await nodes(ns, label, rows, options);
          const of = rows.map(([, props]) => String(props.target_id));
          if (stop === "entity evidence" && label === "Evidence") throw error;
          if (stop === "evidence" && label === "Evidence" && of.some((id) => id.startsWith("relation:"))) throw error;
          if (stop === "entities" && rows.some(([id]) => id === "function:a.py:two")) throw error;
        };
        store.createEdges = async (ns, from, to, rows) => {
          await edges(ns, from, to, rows);
          if (stop === "relations" && from === "Entity") throw error;
        };
        await expect(index(graph, stopped)).rejects.toThrow("interrupted index");
      }
      await using graph = new SelfGraph(new KuzuStore(paths[1]));
      await note(graph);
      expect(await index(graph, then)).not.toEqual({});
      expect(await held(graph)).toEqual(whole);
      expect(await index(graph, then)).toEqual({});
    });
  }

  for (const [stop, text] of [
    ["upsertNodes", null],
    ["createEdges", null],
    ["upsertNodes", "Ann knows Bob."],
    ["createEdges", "Ann knows Bob."],
  ] as const) {
    const path = tempKuzu("sg-add-stopped-");
    it(`counts the source of an insert into a linked version on a retry: ${stop}, ${text}`, async () => {
      const store = new KuzuStore(path);
      await using g = new SelfGraph(store);
      const [ann, bob] = ["Ann", "Bob"].map((name) => ({ type: "Person", name }));
      const knows = { from_entity: "person:ann", type: "KNOWS", to_entity: "person:bob" };
      const whole = { entities: [ann!, bob!], relations: [knows] };
      const insert = (facts: FactsInput, source_id: string) =>
        text === null ? g.insert.facts(facts, { source_id }) : g.insert.text(text, { source_id, facts });
      await insert(whole, "crm");
      await insert({ entities: [ann!] }, "wiki");
      const real = store[stop].bind(store) as (...args: unknown[]) => Promise<void>;
      const spy = vi.spyOn(store, stop).mockImplementation(async (...args: unknown[]) => {
        if (args[1] === "Entity") throw new Error("stopped insert");
        await real(...args);
      });
      await expect(insert(whole, "wiki")).rejects.toThrow("stopped insert");
      spy.mockRestore();
      await insert(whole, "wiki");
      expect((await g.relations.list()).items.map((r) => r.source_count)).toEqual([2]);
      expect((await g.entities.get("person:bob"))!.source_count).toBe(2);
    });
  }

  it("does not take a note whose extraction failed for an indexed file", async () => {
    const name = "University of Texas MD Anderson Cancer Center";
    const entities = [
      { type: "File", name: "setup.py" },
      { type: "Tool", name: "Ruff" },
    ];
    const uses = { from_entity: "setup.py", type: "USES", to_entity: "Ruff" };
    let reply: Record<string, unknown[]> = {
      entities,
      relations: [uses, { from_entity: "Ruff", type: "USES", to_entity: name }],
    };
    const llm: LLMClient = {
      generate: async ({ output }) => {
        const [field] = Object.keys((output as unknown as { shape: object }).shape);
        return { [field!]: reply[field!] ?? [] } as never;
      },
    };
    const g = open({ llm });
    const note = { "note.md": `setup.py uses Ruff, which ${name} uses.` };
    const first = await g.insert.sync(note);
    expect(first.warnings.map((w) => w.code)).toContain("extraction_partial_failure");
    const held = (await g.relations.list()).items.map((r) => r.id);
    const root = tree(join(dir, "note-failed"), { "b.py": "def other():\n    pass\n" });
    expect(statuses(await g.code.index(root))).toEqual({ "b.py": "added" });
    expect((await g.sources.get("note.md"))!.source_version).toBe(first.sources[0]!.source_version);
    expect(held).not.toEqual([]);
    expect((await g.relations.list()).items.map((r) => r.id)).toEqual(expect.arrayContaining(held));
    const again = async () => (await g.insert.sync(note)).sources.map((s) => s.status);
    expect(await again()).toEqual(["updated"]);
    reply = { entities, relations: [uses] };
    expect([await again(), await again()]).toEqual([["updated"], ["unchanged"]]);
  });

  it.each([
    ["deleted", null, true],
    ["earlier text", one, true],
    ["new text", one + two, true],
    ["deleted, unlinked", null, false],
    ["earlier text, unlinked", one, false],
    ["new text, unlinked", one + two, false],
  ])("changes nothing when a damaged version refuses the index: %s", async (name, text, linked) => {
    const g = open();
    const root = tree(join(dir, `damaged ${name}`), { "a.py": one, "b.py": "def other():\n    pass\n" });
    const damaged = (await g.code.index(root)).files.find((f) => f.path === "a.py")!.source_version!;
    tree(root, { "a.py": two });
    await g.code.index(root);
    const stored = async () => {
      const rows: unknown[] = [];
      for (const label of ["Entity", "SourceVersion", "Evidence"])
        rows.push(await g.store.matchNodes(g.namespace, label, { limit: 500 }));
      return [rows, (await g.relations.list()).items.map((r) => r.id)];
    };
    const row = await g.store.getNode(g.namespace, "SourceVersion", damaged);
    const id = linked ? damaged : "sv:unlinked";
    await g.store.upsertNode(g.namespace, "SourceVersion", id, { ...row, id, replacements_json: "[" });
    const before = await stored();
    if (text === null) rmSync(join(root, "a.py"));
    else tree(root, { "a.py": text });
    await expect(g.code.index(root)).rejects.toThrow("replacements_json");
    expect(await stored()).toEqual(before);
  });

  it.skipIf(!available("go"))("follows the methods in other files for a Go interface link", async () => {
    const saved = "package p\n\nfunc (d *Disk) Save() error { return nil }\n";
    const types = "package p\n\ntype Store interface{ Save() error }\n\ntype Disk struct{}\n";
    const root = tree(join(dir, "go-methods"), { "a.go": types, "b.go": saved });
    const g = open();
    await g.code.index(root);
    const link = "struct:a.go:disk -> interface:a.go:store";
    const [rel] = (await g.relations.list({ type: "IMPLEMENTS" })).items;
    const quoted = (await g.relations.evidence(rel!.id)).items;
    expect(rel!.properties).toEqual({ lines: [5], resolution: "methods" });
    expect(quoted.map((e) => [e.source_id, e.quote])).toEqual([["a.go", "Disk struct{}"]]);
    expect(types.slice(quoted[0]!.start_offset!, quoted[0]!.end_offset!)).toBe("Disk struct{}");
    expect(await current(g, "IMPLEMENTS")).toEqual([link]);
    expect(statuses(await g.code.index(root))).toEqual({});
    const before = new Date().toISOString();
    await new Promise((done) => setTimeout(done, 5));
    writeFileSync(join(root, "b.go"), saved.replace("Save()", "Save(all bool)"));
    expect(statuses(await g.code.index(root))).toEqual({ "a.go": "updated", "b.go": "updated" });
    expect(await current(g, "IMPLEMENTS")).toEqual([]);
    const then = (await g.relations.list({ type: "IMPLEMENTS", as_of: before })).items;
    expect(then.map((r) => `${r.from_entity} -> ${r.to_entity}`)).toEqual([link]);
    writeFileSync(join(root, "b.go"), saved);
    await g.code.index(root);
    expect(await current(g, "IMPLEMENTS")).toEqual([link]);
    rmSync(join(root, "b.go"));
    await g.code.index(root);
    expect(await current(g, "IMPLEMENTS")).toEqual([]);
  });

  it("writes nothing on a second run over unchanged files", async () => {
    const g = open();
    await g.code.index(FIXTURE);
    const since = (await g.relations.list({ limit: 1000 })).items
      .map((r) => r.created_at)
      .reduce((a, b) => (epochMicros(b) > epochMicros(a) ? b : a));
    const again = await g.code.index(FIXTURE);
    expect([statuses(again), again.files.length > 0]).toEqual([{}, true]);
    const diff = await g.diff(since);
    expect([diff.entities_created, diff.relations_added, diff.relations_retired, diff.relations_revised]).toEqual([
      [],
      [],
      [],
      [],
    ]);
  });

  it.each([true, false])("retires the old path of a case-only rename with remove_missing %s", async (removeMissing) => {
    const root = tree(join(dir, `case-${removeMissing}`), {
      "Util.py": "def audit():\n    pass\n\n\ndef helper():\n    audit()\n",
    });
    const g = open();
    await g.code.index(root);
    expect(await current(g, "CALLS")).toEqual(["function:util.py:helper -> function:util.py:audit"]);
    renameSync(join(root, "Util.py"), join(root, "util.py"));
    writeFileSync(join(root, "util.py"), "def audit():\n    pass\n\n\ndef helper():\n    pass\n");
    const renamed = await g.code.index(root, { remove_missing: removeMissing });
    expect(statuses(renamed)).toEqual({ "Util.py": "removed", "util.py": "added" });
    expect(await current(g, "CALLS")).toEqual([]);
    expect(await current(g, "CONTAINS")).toHaveLength(2);
    expect(statuses(await g.code.index(root))).toEqual({});
  });

  it("skips a file with merge conflict markers and keeps its last index", async () => {
    const root = tree(join(dir, "conflict"), { "a.py": "def f():\n    return 1\n" });
    const g = open();
    await g.code.index(root);
    const conflict = "<<<<<<< HEAD\ndef f():\n    return 1\n=======\ndef f():\n    return 2\n>>>>>>> other\n";
    writeFileSync(join(root, "a.py"), `x = 1\n${conflict}`);
    const result = await g.code.index(root);
    const skip = ["a.py", "merge_conflict", "line 2 starts a merge conflict; resolve it and index again"];
    expect([result.skipped.map((s) => [s.path, s.reason, s.message]), statuses(result), result.notices]).toEqual([
      [skip],
      {},
      [],
    ]);
    expect(await current(g, "CONTAINS")).toEqual(["file:a.py -> function:a.py:f"]);
  });

  it("keeps the ids of a conflicted file from a path that differs only in case", async (ctx) => {
    const root = tree(join(dir, "twin"), { "Util.py": "def f():\n    return 1\n" });
    if (existsSync(join(root, "util.py"))) ctx.skip();
    writeFileSync(join(root, "util.py"), "def f():\n    return 2\n");
    const g = open();
    await g.code.index(root);
    const held = ["file:util.py -> function:util.py:f", "file:util.py#2 -> function:util.py#2:f"];
    expect(await current(g, "CONTAINS")).toEqual(held);
    writeFileSync(join(root, "Util.py"), "<<<<<<< HEAD\n=======\n>>>>>>> other\n");
    writeFileSync(join(root, "util.py"), "\n\ndef f():\n    return 3\n");
    expect(statuses(await g.code.index(root))).toEqual({ "util.py": "updated" });
    expect(await current(g, "CONTAINS")).toEqual(held);
    const places = await Promise.all(["util.py", "util.py#2"].map((path) => g.entities.get(`function:${path}:f`)));
    expect(places.map((e) => [e!.properties.path, e!.properties.line])).toEqual([
      ["Util.py", 1],
      ["util.py", 3],
    ]);
  });

  it("warns when a run retires every file an earlier root indexed", async () => {
    const root = tree(join(dir, "app"), { "a.py": "x = 1\n", "src/b.py": "y = 2\n" });
    const g = open();
    expect((await g.code.index(root)).warnings.map((w) => w.code)).not.toContain("code_root_changed");
    const narrowed = await g.code.index(join(root, "src"));
    expect(statuses(narrowed)).toEqual({ "a.py": "removed", "b.py": "added", "src/b.py": "removed" });
    expect(narrowed.warnings.filter((w) => w.code === "code_root_changed").map((w) => w.message)).toEqual([
      "every file an earlier run indexed is retired, 2 in all, as when a subfolder or a file:// URL of the same " +
        "code is indexed; index the earlier root to keep them",
    ]);
    expect((await g.code.index(join(root, "src"))).warnings.map((w) => w.code)).not.toContain("code_root_changed");
  });

  it("never retires a source another insert stored under a code path", async () => {
    const root = tree(join(dir, "taken"), {
      "app.py": "def main():\n    pass\n",
      "b.py": "def b():\n    pass\n",
    });
    const g = open();
    const note = {
      entities: [
        { type: "Person", name: "Ann" },
        { type: "Service", name: "App" },
      ],
      relations: [{ from_entity: "person:ann", type: "OWNS", to_entity: "service:app" }],
    };
    await g.insert.facts(note, { source_id: "app.py" });
    const first = await g.code.index(root);
    const message = "another insert stored a source under this path; retire it or store it under another id";
    expect(first.skipped).toEqual([{ path: "app.py", reason: "source_taken", message }]);
    expect(statuses(first)).toEqual({ "b.py": "added" });
    await g.insert.facts(note, { source_id: "b.py" });
    rmSync(join(root, "b.py"));
    const second = await g.code.index(root);
    expect(second.skipped.map((s) => [s.path, s.reason])).toEqual([
      ["app.py", "source_taken"],
      ["b.py", "source_taken"],
    ]);
    expect([statuses(second), second.totals.retired]).toEqual([{}, 0]);
    expect(await current(g, "OWNS")).toEqual(["person:ann -> service:app"]);
    await g.sources.retire("app.py");
    await g.insert.text(readFileSync(join(root, "app.py"), "utf8"), { source_id: "app.py", facts: note });
    await g.sources.retire("app.py");
    expect(statuses(await g.code.index(root))).toEqual({ "app.py": "added" });
    writeFileSync(join(root, "app.py"), "def start():\n    pass\n");
    expect(statuses(await g.code.index(root))).toEqual({ "app.py": "updated" });
  });

  it("keeps edges to files of other languages an earlier run indexed when languages narrows a run", async () => {
    const root = tree(join(dir, "languages"), {
      "a.ts": 'import { help } from "./b.js";\n\nexport function run() {\n  help();\n}\n',
      "b.js": "export function help() {}\n",
    });
    const g = open();
    await g.code.index(root, { languages: ["typescript"] });
    expect(await current(g, "CALLS")).toEqual([]);
    await g.code.index(root);
    const calls = ["function:a.ts:run -> function:b.js:help"];
    expect(await current(g, "CALLS")).toEqual(calls);
    const again = await g.code.index(root, { languages: ["typescript"], limits: { files: 1 } });
    expect(again.files.map((f) => [f.path, f.status])).toEqual([["a.ts", "unchanged"]]);
    expect(again.skipped.map((s) => [s.path, s.reason])).toEqual([["b.js", "not_selected"]]);
    expect([await current(g, "CALLS"), await current(g, "IMPORTS")]).toEqual([calls, ["file:a.ts -> file:b.js"]]);
    rmSync(join(root, "b.js"));
    const deleted = await g.code.index(root, { languages: ["typescript"] });
    expect(statuses(deleted)).toEqual({ "a.ts": "updated", "b.js": "removed" });
    expect(await current(g, "CALLS")).toEqual([]);
  });

  it("gives a file whose path a note took no edges or placeholders", async () => {
    const root = tree(join(dir, "taken-edges"), {
      "app.py": "def main():\n    pass\n",
      "b.py": "from app import main\n\n\ndef run():\n    main()\n",
    });
    const g = open();
    await g.insert.text("Ann owns the app.", { source_id: "app.py", facts: {}, metadata: { language: "python" } });
    const result = await g.code.index(root);
    expect(result.skipped.map((s) => [s.path, s.reason])).toEqual([["app.py", "source_taken"]]);
    expect(statuses(result)).toEqual({ "b.py": "added" });
    expect([await current(g, "CALLS"), await current(g, "IMPORTS")]).toEqual([[], []]);
    expect((await g.entities.list({ placeholder: true })).items).toEqual([]);
  });

  it("links a narrowed run only to declarations the index holds", async () => {
    const root = tree(join(dir, "narrow"), {
      "a.ts": 'import { help } from "./b.js";\n\nexport function run() {\n  help();\n}\n',
      "b.js": "export function help() {}\n",
      "c.js": "export function declaredInAnotherFile() {}\n",
    });
    const g = open();
    await g.code.index(root);
    const calls = ["function:a.ts:run -> function:b.js:help"];
    expect(await current(g, "CALLS")).toEqual(calls);
    const text = 'import { fresh, help } from "./b.js";\n\nexport function run() {\n  help();\n  fresh();\n}\n';
    writeFileSync(join(root, "a.ts"), text);
    writeFileSync(join(root, "b.js"), "export function help() {}\nexport function fresh() {}\n");
    expect(statuses(await g.code.index(root, { languages: ["typescript"] }))).toEqual({ "a.ts": "updated" });
    expect(await current(g, "CALLS")).toEqual(calls);
    expect((await g.entities.list({ placeholder: true })).items).toEqual([]);
    for (const [limits, name] of [
      [{ files: 1 }, "files limit of 1"],
      [{ total_bytes: 90 }, "total_bytes limit of 90"],
    ] as const) {
      await expect(g.code.index(root, { languages: ["typescript"], limits })).rejects.toThrow(
        `languages not selected exceed the ${name}`,
      );
    }
    await g.code.index(root);
    expect(await current(g, "CALLS")).toEqual(["function:a.ts:run -> function:b.js:fresh", ...calls]);
  });

  it.each([false, true])("keeps a note stored while the index runs, with the file deleted %s", async (gone) => {
    const root = tree(join(dir, `race-${gone}`), { "app.py": "def main():\n    pass\n" });
    const g = open();
    await g.code.index(root);
    if (gone) rmSync(join(root, "app.py"));
    else writeFileSync(join(root, "app.py"), "def start():\n    pass\n");
    const note = {
      entities: [
        { type: "Person", name: "Ann" },
        { type: "Service", name: "App" },
      ],
      relations: [{ from_entity: "person:ann", type: "OWNS", to_entity: "service:app" }],
    };
    if (gone) {
      const { graph } = g.code as unknown as { graph: GraphAccess };
      vi.spyOn(graph, "write").mockImplementationOnce(async (write) => {
        await g.insert.facts(note, { source_id: "app.py" });
        return graph.write(write);
      });
    } else {
      vi.spyOn(g.insert, "apply").mockImplementationOnce(async (...args) => {
        await g.insert.facts(note, { source_id: "app.py" });
        return g.insert.apply(...args);
      });
    }
    const result = await g.code.index(root);
    expect(result.skipped.map((s) => [s.path, s.reason])).toEqual([["app.py", "source_taken"]]);
    expect([statuses(result), await current(g, "OWNS")]).toEqual([{}, ["person:ann -> service:app"]]);
  });

  it("indexes or retires each of several files whose File entities were deleted together", async () => {
    const root = tree(join(dir, "files-deleted"), { "a.py": DEF("a"), "b.py": DEF("b"), "c.py": DEF("c") });
    const g = open();
    await g.code.index(root);
    await g.entities.deleteMany(["file:a.py", "file:b.py"]);
    rmSync(join(root, "b.py"));
    const kept = await g.code.index(root, { remove_missing: false });
    expect([kept.skipped, statuses(kept)]).toEqual([[], { "a.py": "updated" }]);
    expect(statuses(await g.code.index(root))).toEqual({ "b.py": "removed" });
  });

  it.each([
    ["declares", DEF("one"), "unchanged"],
    ["declares", DEF("one"), "edited"],
    ["declares", DEF("one"), "gone"],
    ["declares nothing", "x = 1\n", "unchanged"],
    ["declares nothing", "x = 1\n", "edited"],
    ["declares nothing", "x = 1\n", "gone"],
  ])("indexes or retires a file again after its File entity was deleted: %s, %s, %s", async (name, text, then) => {
    const root = tree(join(dir, `file-deleted-${name}-${then}`), { "a.py": text, "b.py": DEF("b") });
    const g = open();
    await g.code.index(root);
    await g.entities.delete("file:a.py");
    if (then === "edited") tree(root, { "a.py": DEF("two") });
    else if (then === "gone") rmSync(join(root, "a.py"));
    const result = await g.code.index(root);
    expect([result.skipped, statuses(result)]).toEqual([[], { "a.py": then === "gone" ? "removed" : "updated" }]);
    const held = { unchanged: text === DEF("one") ? ["one"] : [], edited: ["two"], gone: [] }[then];
    const contains = (await current(g, "CONTAINS")).filter((r) => r.startsWith("file:a.py"));
    expect(contains).toEqual(held!.map((n) => `file:a.py -> function:a.py:${n}`));
    expect((await g.sources.get("a.py"))!.retired_at === null).toBe(then !== "gone");
    expect(Object.hasOwn((await g.entities.get("file:a.py"))?.properties ?? {}, "digest")).toBe(then !== "gone");
    const again = await g.code.index(root);
    expect([again.skipped, statuses(again)]).toEqual([[], {}]);
  });

  const returns = [
    ["a", "current"],
    ["z", "current"],
    ["a", "retired"],
    ["z", "retired"],
  ] as const;
  it.each(returns)("gives a returning file %s.py the edges of its importers back, source %s", async (name, state) => {
    const files = { [`${name}.py`]: DEF("one"), "m.py": importer(name), "other.py": "x = 1\n" };
    const root = tree(join(dir, `importer-${name}-${state}`), files);
    const g = open();
    await g.code.index(root);
    const imports = [`file:m.py -> file:${name}.py`];
    expect(await current(g, "IMPORTS")).toEqual(imports);
    await g.entities.delete(`file:${name}.py`);
    expect(await current(g, "IMPORTS")).toEqual([]);
    if (state === "retired") await g.sources.retire(`${name}.py`);
    const status = state === "retired" ? "added" : "updated";
    expect(statuses(await g.code.index(root))).toEqual({ [`${name}.py`]: status, "m.py": "updated" });
    expect(await current(g, "IMPORTS")).toEqual(imports);
    expect(await placeholders(g)).toEqual([]);
    expect(statuses(await g.code.index(root))).toEqual({});
  });

  it.each(returns)(
    "restores every importer after a run stopped while %s.py returned, source %s",
    async (name, state) => {
      const files = { [`${name}.py`]: DEF("one"), "m.py": importer(name), "n.py": importer(name) };
      const root = tree(join(dir, `importer-stopped-${name}-${state}`), files);
      const g = open();
      await g.code.index(root);
      const imports = await current(g, "IMPORTS");
      const { insert } = g.code as unknown as { insert: { apply: (...args: unknown[]) => Promise<unknown> } };
      const apply = insert.apply.bind(insert);
      for (const allowed of [1, 2]) {
        await g.entities.delete(`file:${name}.py`);
        if (state === "retired") await g.sources.retire(`${name}.py`);
        let calls = 0;
        const spy = vi.spyOn(insert, "apply").mockImplementation(async (...args) => {
          if (calls++ === allowed) throw new Error("stopped");
          return apply(...args);
        });
        try {
          await expect(g.code.index(root)).rejects.toThrow("stopped");
        } finally {
          spy.mockRestore();
        }
        await g.code.index(root);
        expect(await current(g, "IMPORTS")).toEqual(imports);
        expect(await placeholders(g)).toEqual([]);
        expect(statuses(await g.code.index(root))).toEqual({});
      }
    },
  );

  it.each([
    ["facts, same text, replaces", OWNS_NOTE, DEF("one"), true],
    ["facts, same text, adds", OWNS_NOTE, DEF("one"), false],
    ["facts, other text, replaces", OWNS_NOTE, "Ann owns the app.", true],
    ["facts, other text, adds", OWNS_NOTE, "Ann owns the app.", false],
    ["later, same text, replaces", "later" as const, DEF("one"), true],
    ["later, same text, adds", "later" as const, DEF("one"), false],
    ["later, other text, replaces", "later" as const, "Ann owns the app.", true],
    ["later, other text, adds", "later" as const, "Ann owns the app.", false],
  ])("keeps a note stored after the File entity was deleted: %s", async (name, facts, text, replace_source) => {
    const root = tree(join(dir, `note after ${name}`), { "a.py": DEF("one"), "b.py": DEF("b") });
    const g = open();
    await g.code.index(root);
    await g.entities.delete("file:a.py");
    await g.insert.text(text, { source_id: "a.py", facts, replace_source });
    const held = async () => [(await marks(g))["a.py"], await current(g, "OWNS")];
    const before = await held();
    expect(before[0]).toEqual(text === DEF("one") ? [false] : [true, null]);
    for (const code of [DEF("one"), DEF("two")]) {
      tree(root, { "a.py": code });
      const result = await g.code.index(root);
      expect([statuses(result), skips(result)]).toEqual([{}, [["a.py", "source_taken"]]]);
      expect(await held()).toEqual(before);
    }
    rmSync(join(root, "a.py"));
    expect(statuses(await g.code.index(root))).toEqual({});
    expect(await held()).toEqual(before);
  });

  it.each(["edited", "gone"])("keeps facts added to an indexed file until its source is retired: %s", async (then) => {
    const root = tree(join(dir, `note-shared-${then}`), { "a.py": DEF("one"), "b.py": DEF("b") });
    const g = open();
    await g.code.index(root);
    await g.insert.text(DEF("one"), { source_id: "a.py", facts: OWNS_NOTE });
    if (then === "edited") tree(root, { "a.py": DEF("two") });
    else rmSync(join(root, "a.py"));
    const result = await g.code.index(root);
    expect([statuses(result), skips(result)]).toEqual([{}, [["a.py", "source_taken"]]]);
    expect([(await marks(g))["a.py"], await current(g, "OWNS")]).toEqual([[false], ["person:ann -> service:app"]]);
    await g.sources.retire("a.py");
    tree(root, { "a.py": DEF("one") });
    expect(statuses(await g.code.index(root))).toEqual({ "a.py": "added" });
    expect([(await marks(g))["a.py"], await current(g, "OWNS")]).toEqual([[true], []]);
    tree(root, { "a.py": DEF("two") });
    const edited = await g.code.index(root);
    expect([edited.skipped, statuses(edited)]).toEqual([[], { "a.py": "updated" }]);
  });

  it("never marks a replacing note as an indexed file", async () => {
    const root = tree(join(dir, "note-mark"), { "a.py": DEF("one"), "b.py": DEF("b") });
    const g = open();
    await g.insert.text("Ann owns the app.", { source_id: "gone.py", facts: OWNS_NOTE, replace_source: true });
    expect(statuses(await g.code.index(root))).toEqual({ "a.py": "added", "b.py": "added" });
    expect(await marks(g)).toEqual({ "a.py": [true], "b.py": [true], "gone.py": [null] });
    expect(await current(g, "OWNS")).toEqual(["person:ann -> service:app"]);
    await g.insert.text(DEF("one"), { source_id: "a.py", facts: OWNS_NOTE });
    expect((await marks(g))["a.py"]).toEqual([false]);
    await g.code.index(root);
    expect((await marks(g))["a.py"]).toEqual([false]);
  });

  it("marks a graph an earlier release indexed on its next run", async () => {
    const root = tree(join(dir, "backfill"), { "a.py": DEF("one"), "b.py": DEF("b"), "c.py": "x = 1\n" });
    const g = open();
    await g.code.index(root);
    await g.insert.text(DEF("b"), { source_id: "b.py", facts: OWNS_NOTE });
    for (const row of await versionRows(g))
      await g.store.upsertNode(g.namespace, "SourceVersion", String(row.id), { ...row, code_index: null });
    await g.entities.create("Ping", "Thing");
    expect(statuses(await g.code.index(root))).toEqual({});
    expect(await marks(g)).toEqual({ "a.py": [true], "b.py": [null], "c.py": [true] });
    await g.entities.deleteMany(["file:a.py", "file:b.py", "file:c.py"]);
    rmSync(join(root, "c.py"));
    const result = await g.code.index(root);
    expect(statuses(result)).toEqual({ "a.py": "updated", "c.py": "removed" });
    expect(skips(result)).toEqual([["b.py", "source_taken"]]);
  });

  it("keeps a retired file retired after its File entity was deleted", async () => {
    const root = tree(join(dir, "retired-deleted"), { "a.py": DEF("one"), "b.py": DEF("b") });
    const g = open();
    await g.code.index(root);
    rmSync(join(root, "a.py"));
    expect(statuses(await g.code.index(root))).toEqual({ "a.py": "removed" });
    expect((await marks(g))["a.py"]).toEqual([true]);
    await g.entities.delete("file:a.py");
    expect(statuses(await g.code.index(root))).toEqual({});
    tree(root, { "a.py": DEF("one") });
    expect(statuses(await g.code.index(root))).toEqual({ "a.py": "added" });
  });

  it("retires the old path of a case-only rename after the File entity was deleted", async () => {
    const root = tree(join(dir, "case-deleted"), { "Util.py": DEF("audit") });
    const g = open();
    await g.code.index(root);
    await g.entities.delete("file:util.py");
    renameSync(join(root, "Util.py"), join(root, "util.py"));
    const renamed = await g.code.index(root);
    expect([renamed.skipped, statuses(renamed)]).toEqual([[], { "Util.py": "removed", "util.py": "added" }]);
    expect(statuses(await g.code.index(root))).toEqual({});
  });

  it("finds both paths that differ only in case after their File entities were deleted", async () => {
    const root = tree(join(dir, "case-pair"), { "a.py": DEF("one"), "b.py": DEF("b") });
    const g = open();
    await g.code.index(root);
    const row = (await versionRows(g)).find((r) => r.source_id === "a.py")!;
    const upper = { ...row, id: "srcver:upper", source_id: "A.py" };
    await g.store.upsertNode(g.namespace, "SourceVersion", "srcver:upper", upper);
    await g.entities.delete("file:a.py");
    const { indexed } = g.code as unknown as { indexed: () => Promise<Map<string, string>> };
    expect([...(await indexed.call(g.code)).values()].sort()).toEqual(["A.py", "a.py", "b.py"]);
  });

  it("keeps a file languages leaves out after its File entity was deleted", async () => {
    const root = tree(join(dir, "languages-deleted"), { "a.py": DEF("one"), "b.js": "export function b() {}\n" });
    const g = open();
    await g.code.index(root);
    await g.entities.delete("file:a.py");
    const narrowed = await g.code.index(root, { languages: ["javascript"] });
    expect([statuses(narrowed), skips(narrowed)]).toEqual([{}, [["a.py", "not_selected"]]]);
    expect((await g.sources.get("a.py"))!.retired_at).toBeNull();
    expect(statuses(await g.code.index(root))).toEqual({ "a.py": "updated" });
  });

  const stoppedPath = tempKuzu("sg-code-stopped-deleted-");
  it("retires a file gone after a stopped edit whose File entity was deleted", async () => {
    const root = tree(join(dir, "stopped-deleted"), { "a.py": DEF("one"), "b.py": DEF("b") });
    {
      await using graph = new SelfGraph(new KuzuStore(stoppedPath));
      await graph.code.index(root);
    }
    tree(root, { "a.py": DEF("two") });
    const spy = vi.spyOn(provenance, "linkVersion").mockRejectedValueOnce(new Error("interrupted index"));
    const hold = vi.spyOn(KuzuStore.prototype, "holdWrites").mockImplementation(() => {});
    try {
      await using graph = new SelfGraph(new KuzuStore(stoppedPath));
      await expect(graph.code.index(root)).rejects.toThrow("interrupted index");
    } finally {
      spy.mockRestore();
      hold.mockRestore();
    }
    rmSync(join(root, "a.py"));
    await using graph = new SelfGraph(new KuzuStore(stoppedPath));
    await graph.entities.delete("file:a.py");
    const result = await graph.code.index(root);
    expect([result.skipped, statuses(result)]).toEqual([[], { "a.py": "removed" }]);
    expect(await current(graph, "CONTAINS")).toEqual(["file:b.py -> function:b.py:b"]);
    expect(statuses(await graph.code.index(root))).toEqual({});
  });

  it("retires what an edited, renamed, or deleted file no longer contains", async () => {
    const root = tree(join(dir, "edit"), {
      "a.py": "def old():\n    pass\n",
      "b.py": "def keep():\n    pass\n",
      "c.py": "X = 1\n",
    });
    const g = open();
    await g.code.index(root);
    writeFileSync(join(root, "a.py"), "def new():\n    pass\n");
    renameSync(join(root, "b.py"), join(root, "d.py"));
    rmSync(join(root, "c.py"));
    const result = await g.code.index(root);
    expect(statuses(result)).toEqual({ "a.py": "updated", "b.py": "removed", "c.py": "removed", "d.py": "added" });
    const removed = Object.fromEntries(
      result.files.filter((f) => f.status === "removed").map((f) => [f.path, f.source_diff?.retired.length]),
    );
    expect(removed).toEqual({ "b.py": 1, "c.py": 0 });
    const contains = (await g.relations.list({ type: "CONTAINS", limit: 100 })).items.map((r) => r.to_entity);
    expect(contains.sort()).toEqual(["function:a.py:new", "function:d.py:keep"]);
    const old = (await g.relations.list({ to_entity: "function:a.py:old", include_invalidated: true })).items;
    expect(old.map((r) => r.invalidated_at !== null)).toEqual([true]);
    const hits = (await g.search("old keep", { kinds: ["entity"] })).hits.map((h) => h.id);
    expect(hits).toEqual(["function:d.py:keep"]);
    rmSync(join(root, "d.py"));
    const kept = await g.code.index(root, { remove_missing: false });
    expect(statuses(kept)).toEqual({});
    expect((await g.relations.list({ to_entity: "function:d.py:keep" })).items).toHaveLength(1);
    await expect(g.code.index(root, { remove_missing: "no" as never })).rejects.toThrow(
      "remove_missing must be a boolean",
    );
  });

  it("counts a conflict marker only after a newline", async () => {
    const marks = "x = 'a\u2028<<<<<<< HEAD'\ny = '\u2028=======\u2028'\nz = '\u2029>>>>>>> feat'\n";
    const result = await open().code.index(tree(join(dir, "separators"), { "a.py": marks }));
    expect([result.skipped, statuses(result)]).toEqual([[], { "a.py": "added" }]);
  });

  it("warns once per file that retired relations and totals the run", async () => {
    const root = tree(join(dir, "retired"), {
      "a.py": "def f():\n    pass\n\n\ndef g():\n    f()\n\n\ndef h():\n    g()\n",
      "b.py": "def b():\n    pass\n",
    });
    const g = open();
    await g.code.index(root);
    writeFileSync(join(root, "a.py"), "def h():\n    pass\n");
    rmSync(join(root, "b.py"));
    writeFileSync(join(root, "c.py"), "def c():\n    pass\n");
    const result = await g.code.index(root);
    expect(result.warnings.map((w) => [w.code, w.source_id, w.message])).toEqual([
      [
        "fact_retired_by_source",
        "a.py",
        "6 relations were retired: source a.py no longer states them; its source_diff.retired lists them",
      ],
      [
        "fact_retired_by_source",
        "b.py",
        "1 relation was retired: source b.py was removed; its source_diff.retired lists them",
      ],
    ]);
    expect(result.totals).toEqual({
      files: { added: 1, updated: 1, unchanged: 0, removed: 1 },
      skipped: 0,
      skipped_by_reason: {},
      calls: { resolved: 0, unresolved: 0 },
      entities: 4,
      relations: 2,
      retired: 7,
    });
  });

  it("totals skips by reason and resolved calls", async () => {
    const a = "def used():\n    pass\n\n\ndef go(service):\n    used()\n    service.save()\n";
    const root = tree(join(dir, "totals"), { "a.py": a, "Page.vue": "<template/>\n", "big.py": "x = 1\n".repeat(50) });
    const result = await open().code.index(root, { limits: { file_bytes: 100 } });
    expect([result.totals.skipped_by_reason, result.totals.calls]).toEqual([
      { too_large: 1, unsupported: 1 },
      { resolved: 1, unresolved: 1 },
    ]);
  });

  it("clears a property that no longer applies on the next run", async () => {
    const app = "def go():\n    save()\n";
    const root = tree(join(dir, "lapsed"), {
      "a.py": app,
      "b.py": "class Store:\n    def save(self):\n        pass\n",
      "r.js": 'export function setup(app) {\n  app.get("/x", setup);\n}\n',
    });
    const g = open();
    await g.code.index(root);
    const stated = async (type: string) =>
      (await g.relations.list({ type, limit: 10 })).items
        .filter((rel) => ["callsite:a.py:save", "endpoint:get-/x"].includes(rel.to_entity))
        .map((rel) => rel.properties);
    const codes = async () => (await g.code.impact("method:b.py:store.save")).notices.map((n) => n.code);
    expect(await stated("CALL_SITE")).toEqual([{ lines: [2], unresolved: 1 }]);
    expect([await stated("EXPOSES"), await codes()]).toEqual([
      [{ lines: [2], resolution: "scope" }],
      ["unresolved_calls"],
    ]);
    writeFileSync(join(root, "a.py"), `${app}\n\ndef save():\n    pass\n`);
    writeFileSync(join(root, "r.js"), 'export function setup(app) {\n  app.get("/x", () => 1);\n}\n');
    await g.code.index(root);
    expect(await stated("CALL_SITE")).toEqual([{ lines: [2] }]);
    expect([await stated("EXPOSES"), await codes()]).toEqual([[{ lines: [2] }], []]);
    expect((await g.code.index(root)).totals.files.unchanged).toBe(3);
  });

  it("notes each file's notices and the unparsed source files, once and on every watched run", async () => {
    const root = tree(join(dir, "notes"), {
      "a.py": "def broken(:\n",
      "b.ipynb": "{}\n",
      "c.swift": "func c() {}\n",
      "d.png": "",
    });
    const kuzu = ["--store", "kuzu", "--uri", join(dir, "notes.kuzu"), "--namespace", "cli_notes", "--output", "text"];
    const once = runCli([...kuzu, "code", "index", root], { env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined } });
    expect((once.out as string).trimEnd().split("\n").pop()).toMatch(
      /^1 file: 1 added, 3 skipped \(2 unsupported, 1 no_grammar\);/,
    );
    const notes = once.err.split("\n").filter((line) => line.startsWith("note: "));
    expect([notes[0]!.split(": line")[0], ...notes.slice(1)]).toEqual([
      "note: a.py: 1 notice",
      "note: 2 source files not indexed, as no parser reads them: .ipynb 1, .swift 1",
    ]);
    const runs: CodeIndexResult[] = [];
    const lines = watchCode(open(), [root], { language: [], ignore: [], watch: true }, (r) => {
      runs.push(r);
      return r;
    });
    try {
      expect((await lines.next()).value).toMatch(/^added a\.py/);
    } finally {
      await lines.return(undefined);
    }
    expect(runs.map((r) => r.notices.map((n) => n.path))).toEqual([["a.py"]]);
  });

  it("rejects a linked watch root before reading its ignore rules", async () => {
    const target = tree(join(dir, "target"), { "outside.py": "x = 1\n" });
    const link = join(dir, "link");
    symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    const rules = vi.spyOn(files, "ignoreRules");
    try {
      const lines = watchCode(open(), [link], { language: [], ignore: [], watch: true });
      await expect(lines.next()).rejects.toThrow("must be a directory, not a file or a symbolic link");
      expect(rules).not.toHaveBeenCalled();
    } finally {
      rules.mockRestore();
    }
  });

  it("runs the code index command once, watches, and rejects a bad limit", async () => {
    const root = tree(join(dir, "cli"), { "a.py": "def a():\n    pass\n", "b.py": "def b():\n    pass\n" });
    const kuzu = ["--store", "kuzu", "--uri", join(dir, "cli.kuzu"), "--namespace", "cli_code"];
    const env = { env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined } };
    const once = runCli([...kuzu, "code", "index", root, "--language", "python"], env);
    expect([once.code, (once.out as CodeIndexResult).files.map((f) => f.status)]).toEqual([0, ["added", "added"]]);
    expect((once.out as { truncated: boolean }).truncated).toBe(false);
    const lines = watchCode(open(), [root], { language: [], ignore: [], watch: true, watchInterval: 0.01 });
    try {
      expect([(await lines.next()).value, (await lines.next()).value]).toEqual([
        "added a.py (1 added, 0 kept, 0 retired)",
        "added b.py (1 added, 0 kept, 0 retired)",
      ]);
      writeFileSync(join(root, "a.py"), "def a():\n    pass\n\n\ndef c():\n    pass\n");
      expect((await lines.next()).value).toBe("updated a.py (1 added, 1 kept, 0 retired)");
    } finally {
      await lines.return(undefined);
    }
    const bad = runCli([...kuzu, "code", "index", root, "--limit-files", "x"], env);
    expect([bad.code, bad.err]).toEqual([
      2,
      cliError("invalid_argument", "--limit-files expects an integer, got 'x'", "selfgraph code index", "limit_files"),
    ]);
  });
  it("bounds a code index result to one page, changed files first, unless full", () => {
    const file = (i: number, status: string) => ({
      path: `m${String(i).padStart(2, "0")}.py`,
      status,
      source_diff: null,
    });
    const result = () => ({
      files: [...Array.from({ length: 60 }, (_, i) => file(i, "unchanged")), file(60, "updated")],
      skipped: [],
      notices: [],
      warnings: [],
    });
    const out = boundedCodeIndex(result()) as { files: CodeFile[]; counts: { files: number }; truncated: boolean };
    expect([out.files.length, out.files[0]!.path, out.counts.files, out.truncated]).toEqual([50, "m60.py", 61, true]);
    expect(boundedCodeIndex(result(), true)).toEqual(result());
  });

  it("cuts only the JSON and lists every changed file in text output", () => {
    const paths = Array.from({ length: 60 }, (_, i) => `m${String(i).padStart(2, "0")}.py`);
    const root = tree(join(dir, "text"), Object.fromEntries(paths.map((path) => [path, "x = 1\n"])));
    for (const flags of [[], ["-q"]]) {
      const db = ["--store", "kuzu", "--uri", join(dir, `text${flags.length}.kuzu`), "--output", "text", ...flags];
      const lines = (runCli([...db, "code", "index", root]).out as string).trimEnd().split("\n");
      expect(lines.slice(0, 60).map((line) => line.replace(/^added /, "").split(" (")[0])).toEqual(paths);
      expect(lines.slice(60)).toEqual(flags.length ? [] : ["60 files: 60 added; 60 entities, 0 relations"]);
    }
    const json = runCli(["--store", "kuzu", "--uri", join(dir, "json.kuzu"), "code", "index", root]);
    expect((json.out as CodeIndexResult).files.map((f) => f.path)).toEqual(paths.slice(0, 50));
  });

  it("reads only inside the MCP server's working directory", async () => {
    const root = realpathSync(tree(join(dir, "project"), { "src/a.py": "def a():\n    pass\n" }));
    await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace: uniqueNs("mcp_code") });
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    try {
      const { result } = await callTool("index_code", { paths: ["src"] });
      expect(result).toMatchObject({
        roots: [join(root, "src")],
        counts: { added: 1, updated: 0, unchanged: 0, removed: 0 },
        changed: [{ path: "a.py", status: "added", entities: 2, relations: 1 }],
      });
      expect(((await callTool("index_code", {})).result as { counts: { removed: number } }).counts.removed).toBe(1);
      for (const outside of ["..", dir, "src/../.."]) {
        const { result: refused, isError } = await callTool("index_code", { paths: [outside] });
        expect([isError, (refused as { error: string }).error]).toEqual([
          true,
          `index_code reads only directories inside the server's working directory; '${outside}' is outside it`,
        ]);
      }
      for (const base of [homedir(), sep]) {
        cwd.mockReturnValue(base);
        const { result: refused } = await callTool("index_code", {});
        expect((refused as { error: string }).error).toContain("which is the home or filesystem root here");
      }
    } finally {
      cwd.mockRestore();
    }
  });
});
