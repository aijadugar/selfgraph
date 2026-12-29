import { execFileSync } from "node:child_process";
import { realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { diffChanges, gitDiff } from "../src/code/changes.js";
import { available } from "../src/code/parse.js";
import {
  type ChangeImpactResult,
  DEFAULT_SETTINGS,
  type Entity,
  type Extractor,
  type JsonObject,
  type SelfGraph,
  ValidationError,
} from "../src/index.js";
import { boundedImpact, callTool, close, configure } from "../src/mcp.js";
import { buildCli, forEachStore, freshGraphs, runCli, type StoreSpec, tempDir, tempKuzu, uniqueNs } from "./helpers.js";

const STATS = "stats.py\ntotal 1 2\navg 5 6 total\nhelper 8 12\nhelper.inner 9 10 total\n";
const APP = "app.py\nreport 4 5 function:stats.py:avg\n";
const DIFF =
  "diff --git a/stats.py b/stats.py\n--- a/stats.py\n+++ b/stats.py\n@@ -2 +2 @@ def total(xs):\n" +
  "-    return sum(xs)\n+    return sum(x for x in xs if x is not None)\n";
const RENAMED =
  "diff --git a/old.py b/stats.py\nsimilarity index 100%\nrename from old.py\nrename to stats.py\n" +
  "diff --git a/app.py b/app.py\n--- a/app.py\n+++ b/app.py\n@@ -1 +1 @@\n-from old import avg\n+from stats import avg\n";

/**
 * Read a file path, then one "name line end_line callee..." declaration per line, as code.index states them.
 *
 * @param text (string): the file description.
 * @return (object): the File, its declarations, CONTAINS from their owners, and CALLS to the callees.
 */
function facts(text: string) {
  const [path, ...rows] = text.split("\n").filter(Boolean) as [string, ...string[]];
  const fileId = `file:${path}`;
  const entities: Array<{ id: string; type: string; name: string; properties: JsonObject }> = [
    { id: fileId, type: "File", name: path, properties: { path } },
  ];
  const relations: Array<{ from_entity: string; type: string; to_entity: string }> = [];
  for (const row of rows) {
    const [name, line, end, ...callees] = row.split(" ") as [string, string, string, ...string[]];
    const eid = `function:${path}:${name}`;
    const properties = { path, line: Number(line), end_line: Number(end) };
    entities.push({ id: eid, type: "Function", name, properties });
    const owner = name.includes(".") ? `function:${path}:${name.slice(0, name.lastIndexOf("."))}` : fileId;
    relations.push({ from_entity: owner, type: "CONTAINS", to_entity: eid });
    for (const callee of callees) {
      const target = callee.includes(":") ? callee : `function:${path}:${callee}`;
      relations.push({ from_entity: eid, type: "CALLS", to_entity: target });
    }
  }
  return { entities, relations };
}

const declarations: Extractor = { extract: async (document: { text: string }) => facts(document.text) };
const ids = (entities: Entity[]) => entities.map((e) => e.id);
const reached = (result: ChangeImpactResult) => result.reached.map((r) => [r.entity.id, r.distance]);
const notices = (result: ChangeImpactResult) => result.notices.map((n) => [n.path, n.line, n.code]);

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "change_impact");
  const graph = async (): Promise<SelfGraph> => {
    const g = open({ extractor: declarations });
    await g.insert.text(STATS, { source_id: "stats.py", replace_source: true });
    await g.insert.text(APP, { source_id: "app.py", replace_source: true });
    return g;
  };

  it("maps a diff's lines to the declaration they fall in and follows its callers", async () => {
    const g = await graph();
    const result = await g.code.changeImpact(DIFF);
    expect(ids(result.changed)).toEqual(["function:stats.py:total"]);
    expect(reached(result)).toEqual([
      ["function:stats.py:avg", 1],
      ["function:stats.py:helper.inner", 1],
      ["function:app.py:report", 2],
    ]);
    expect([result.deleted, result.notices, result.truncated]).toEqual([[], [], false]);
    expect(await g.code.changeImpact({ "stats.py": [[2, 2]] })).toEqual(result);
  });

  it("takes the innermost declaration of a range, and the file outside any", async () => {
    const g = await graph();
    const result = await g.code.changeImpact({
      "stats.py": [
        [9, 9],
        [11, 11],
        [3, 4],
      ],
      "app.py": [[1, 1]],
    });
    expect(ids(result.changed)).toEqual([
      "file:app.py",
      "file:stats.py",
      "function:stats.py:helper",
      "function:stats.py:helper.inner",
    ]);
    expect(notices(result)).toEqual([
      ["app.py", 1, "no_declaration"],
      ["stats.py", 3, "no_declaration"],
    ]);
    expect(result.notices[1]!.message).toBe("lines 3 to 4 are in no declaration, so the file stands for them");
    const cut = await g.code.changeImpact({ "stats.py": [[1, 6]] }, { max_depth: 1, limit: 1 });
    expect(ids(cut.changed)).toEqual(["function:stats.py:avg", "function:stats.py:total"]);
    expect([reached(cut), cut.truncated]).toEqual([[["function:app.py:report", 1]], true]);
    const out = await g.code.changeImpact({ "app.py": [[4, 4]] }, { direction: "out" });
    expect(reached(out)).toEqual([
      ["function:stats.py:avg", 1],
      ["function:stats.py:total", 2],
    ]);
  });

  it("reports unknown paths and lists deleted declarations", async () => {
    const g = await graph();
    await g.insert.text("stats.py\ntotal 1 2\navg 4 5 total\n", { source_id: "stats.py", replace_source: true });
    const diff =
      "--- a/stats.py\n+++ b/stats.py\n@@ -3 +2,0 @@\n-\n@@ -8,5 +5,0 @@\n-def helper():\n-a\n-b\n-c\n-d\n" +
      "--- a/gone.py\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-x\n-y\n" +
      "--- /dev/null\n+++ b/new.py\n@@ -0,0 +1 @@\n+z\n";
    const result = await g.code.changeImpact(diff);
    expect(ids(result.changed)).toEqual(["file:stats.py"]);
    expect(result.deleted).toEqual(["function:stats.py:helper", "function:stats.py:helper.inner"]);
    expect(notices(result)).toEqual([
      ["new.py", null, "unknown_path"],
      ["stats.py", 2, "no_declaration"],
      ["stats.py", 5, "no_declaration"],
    ]);
    expect(result.notices[0]!.message).toBe("no indexed file has this path");
    expect(result.notices[1]!.message).toBe(
      "the lines deleted after line 2 were in no declaration, so the file stands for them",
    );
  });

  it("places a deleted declaration in a past read where it was by then", async () => {
    const g = await graph();
    const index = (rows: string) =>
      g.insert.text(`stats.py\ntotal 1 2\n${rows}`, { source_id: "stats.py", replace_source: true });
    const { created_at: gone } = await index("");
    expect((await g.entities.get("function:stats.py:helper"))!.properties).toEqual({});
    await new Promise((done) => setTimeout(done, 5));
    await index("helper 20 24\n");
    await index("avg 5 6\n");
    const cut = (at: number) => `--- a/stats.py\n+++ b/stats.py\n@@ -${at},5 +3,0 @@\n${"-x\n".repeat(5)}`;
    const deleted = async (at: number, as_of: Date | null) => (await g.code.changeImpact(cut(at), { as_of })).deleted;
    expect(await deleted(8, gone)).toEqual(["function:stats.py:helper", "function:stats.py:helper.inner"]);
    expect(await deleted(20, gone)).toEqual([]);
    expect(await deleted(20, null)).toEqual(["function:stats.py:helper"]);
  });

  it("counts a renamed file as changed and its old declarations as deleted", async () => {
    const g = open({ extractor: declarations });
    for (const [source_id, text] of [
      ["old.py", "old.py\ntotal 1 2\n"],
      ["old.py", "old.py\n"],
      ["stats.py", STATS],
      ["app.py", APP],
    ] as const) {
      await g.insert.text(text, { source_id, replace_source: true });
    }
    const result = await g.code.changeImpact(RENAMED);
    const declared = ["avg", "helper", "helper.inner", "total"];
    expect(ids(result.changed)).toEqual(["file:app.py", ...declared.map((name) => `function:stats.py:${name}`)]);
    expect(reached(result)).toEqual([["function:app.py:report", 1]]);
    expect(result.deleted).toEqual(["function:old.py:total"]);
    expect(notices(result)).toEqual([["app.py", 1, "no_declaration"]]);
  });

  it("rejects bad changes", async () => {
    const g = await graph();
    for (const [changes, message] of [
      [3, "changes must be unified diff text or a mapping of path to line ranges, got number"],
      [{ "a.py": "1-2" }, "changes['a.py'] must be a list of [start, end] line ranges, got string"],
      [{ "a.py": [[2, 1]] }, "changes['a.py'] has [2, 1]; a range is [start, end] with 1 <= start <= end"],
      [{ "a.py": [[0, 1, 2]] }, "changes['a.py'] has [0, 1, 2]"],
    ] as const) {
      const call = g.code.changeImpact(changes as never);
      await expect(call).rejects.toBeInstanceOf(ValidationError);
      await expect(call).rejects.toThrow(message);
      await expect(call).rejects.toMatchObject({ field: "changes" });
    }
    await expect(g.code.changeImpact(DIFF, { limit: 0 })).rejects.toThrow("limit must be >= 1, got 0");
  });
}

it("decodes a quoted path as git wrote it", () => {
  const paths = (before: string, after: string) => {
    const read = diffChanges(`--- ${before}\n+++ ${after}\n@@ -1 +1 @@\n-a\n+b\n`);
    return [...read.removed.keys(), ...read.lines.keys()];
  };
  expect(paths(String.raw`"a/caf\303\251.py"`, String.raw`"b/caf\303\251.py"`)).toEqual(["café.py", "café.py"]);
  expect(paths(String.raw`"a/\"q\"\\\t.py"`, String.raw`"b/\346\227\245 x.py"`)).toEqual(['"q"\\\t.py', "日 x.py"]);
  expect(paths('a/"half.py', "b/a b.py\t")).toEqual(['"half.py', "a b.py"]);
});

it("reads added lines, deletion points, and removed lines from a unified diff", () => {
  const changes = diffChanges(
    "--- a/x.py\n+++ b/x.py\n@@ -3,5 +3,3 @@ ctx\n a\n-b\n--- not a header\n+c\n d\n-e\n\\ No newline at end of file\n" +
      "@@ -20,0 +20,2 @@\n+f\n+g\n",
  );
  expect(changes.lines).toEqual(
    new Map([
      [
        "x.py",
        [
          [4, 4],
          [20, 21],
        ],
      ],
    ]),
  );
  expect(changes.gaps).toEqual(new Map([["x.py", [5]]]));
  expect(changes.removed).toEqual(
    new Map([
      [
        "x.py",
        [
          [4, 5],
          [7, 7],
        ],
      ],
    ]),
  );
});

it("honours the user's global safe.directory when it runs git diff", () => {
  const repo = tempDir("sg-change-impact-owner-");
  const home = tempDir("sg-change-impact-home-");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.email=dev@example.com", "-c", "user.name=dev", ...args], { cwd: repo });
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "stats.py"), "def total(xs):\n    return sum(xs)\n");
  git("add", ".");
  git("commit", "-qm", "init");
  writeFileSync(join(repo, "stats.py"), "def total(xs):\n    return sum(x for x in xs if x)\n");
  git("commit", "-qam", "skip None");
  writeFileSync(join(home, ".gitconfig"), `[safe]\n\tdirectory = ${realpathSync(repo).replaceAll("\\", "/")}\n`);
  const names = [
    "HOME",
    "GIT_TEST_ASSUME_DIFFERENT_OWNER",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_NOSYSTEM",
    "XDG_CONFIG_HOME",
  ];
  const saved = names.map((name) => process.env[name]);
  for (const name of names.slice(2)) delete process.env[name];
  process.env.HOME = home;
  process.env.GIT_TEST_ASSUME_DIFFERENT_OWNER = "1";
  try {
    expect(gitDiff("HEAD~1...HEAD", "diff", repo)).toContain("+    return sum(x for x in xs if x)");
  } finally {
    names.forEach((name, i) => {
      const value = saved[i];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    });
  }
});

describe("change impact from the CLI and MCP", () => {
  beforeAll(buildCli);
  afterAll(close);

  it("reads a rename only from a git header", () => {
    const read = diffChanges(`rename to prose.py\n${RENAMED}rename to prose.py\n`);
    expect([...read.renamed!]).toEqual(["stats.py"]);
    expect([...read.removed.keys()]).toEqual(["app.py", "old.py"]);
  });

  it("runs git diff for --diff and --since", () => {
    const repo = tempDir("sg-change-impact-");
    const kuzu = ["--store", "kuzu", "--uri", join(tempDir("sg-change-impact-db-"), "cli.kuzu")];
    const cli = (args: string[], input?: string) => runCli([...kuzu, ...args], { input, cwd: repo });
    expect(cli(["insert", "facts", "-", "--source-id", "stats.py"], JSON.stringify(facts(STATS))).code).toBe(0);
    expect(cli(["insert", "facts", "-", "--source-id", "app.py"], JSON.stringify(facts(APP))).code).toBe(0);
    for (const args of [
      ["code", "impact"],
      ["code", "impact", "function:stats.py:avg", "--since", "main"],
    ]) {
      const bad = cli(args);
      expect(bad.code).toBe(2);
      expect(bad.err).toContain("code impact takes an id, --diff, or --since, exactly one of them");
    }
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.email=dev@example.com", "-c", "user.name=dev", ...args], { cwd: repo });
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "stats.py"), "def total(xs):\n    return sum(xs)\n");
    git("add", ".");
    git("commit", "-qm", "init");
    git("switch", "-qc", "feature");
    writeFileSync(join(repo, "stats.py"), "def total(xs):\n    return sum(x for x in xs if x)\n");
    git("commit", "-qam", "skip None");
    for (const flags of [
      ["--diff", "main...HEAD"],
      ["--since", "main"],
    ]) {
      const out = cli(["code", "impact", ...flags]).out as ChangeImpactResult;
      expect(ids(out.changed)).toEqual(["function:stats.py:total"]);
      expect(out.reached.at(-1)?.entity.id).toBe("function:app.py:report");
    }
    expect((cli(["code", "impact", "--diff"]).out as ChangeImpactResult).changed).toEqual([]);
    writeFileSync(join(repo, "stats.py"), "def total(xs):\n    return sum(xs) or 0\n");
    const edited = cli(["code", "impact", "--diff", "--tests"]).out as ChangeImpactResult;
    expect([ids(edited.changed), edited.reached]).toEqual([["function:stats.py:total"], []]);
    const bad = cli(["code", "impact", "--since", "nope"]);
    expect(bad.code).toBe(2);
    expect(bad.err).toMatch(/git diff .* failed: /);
  });

  it("prints one page of deleted ids and notices unless --full-result", () => {
    const deleted = Array.from({ length: 60 }, (_, i) => `function:stats.py:f${i}`);
    const notices = deleted.map((message) => ({ code: "unknown_path", message }));
    const result = () => ({ changed: [], reached: [], deleted, notices, truncated: false });
    expect(boundedImpact(result())).toEqual({
      changed: [],
      reached: [],
      deleted: deleted.slice(0, 50),
      notices: notices.slice(0, 50),
      counts: { changed: 0, reached: 0, deleted: 60, notices: 60 },
      truncated: true,
    });
    expect(boundedImpact(result(), true)).toEqual(result());
  });

  it.runIf(available("python"))("names the files whose present text is not indexed on a work tree diff", () => {
    const repo = tempDir("sg-change-stale-");
    const kuzu = ["--store", "kuzu", "--uri", join(tempDir("sg-change-stale-db-"), "cli.kuzu")];
    const cli = (...args: string[]) => runCli([...kuzu, "code", ...args], { cwd: repo }).out as ChangeImpactResult;
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.email=dev@example.com", "-c", "user.name=dev", ...args], { cwd: repo });
    const text = "def beta():\n    return 2\n\n\ndef gamma():\n    return 3\n";
    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "m.py"), text);
    writeFileSync(join(repo, "gone.py"), "def old():\n    pass\n");
    git("add", ".");
    git("commit", "-qm", "init");
    cli("index", ".");
    writeFileSync(join(repo, "m.py"), `def new():\n    pass\n\n\n${text.replace("3", "30")}`);
    unlinkSync(join(repo, "gone.py"));
    const stale = cli("impact", "--diff");
    expect(notices(stale).slice(0, 2)).toEqual([
      ["gone.py", null, "stale_index"],
      ["m.py", null, "stale_index"],
    ]);
    expect(stale.notices[0]?.message).toBe(
      "the index does not have this file's present text, so lines may map wrong; run code index first",
    );
    expect(notices(cli("impact", "--since", "HEAD")).map((n) => n[2])).not.toContain("stale_index");
    cli("index", ".");
    const fresh = cli("impact", "--diff");
    expect(ids(fresh.changed)).toEqual(["function:m.py:gamma", "function:m.py:new"]);
    expect(notices(fresh).map((n) => n[2])).not.toContain("stale_index");
  });

  it("takes changes on code_impact", async () => {
    await configure({
      ...DEFAULT_SETTINGS,
      store: "kuzu",
      uri: tempKuzu("sg-change-impact-mcp-"),
      namespace: uniqueNs("ci"),
      tools: "all",
    });
    expect((await callTool("insert_facts", { facts: facts(STATS), source_id: "stats.py" })).isError).toBe(false);
    const { result, isError } = await callTool("code_impact", { changes: { "stats.py": [[2, 2]] }, max_depth: 1 });
    expect(isError).toBe(false);
    const found = result as ChangeImpactResult;
    expect(ids(found.changed)).toEqual(["function:stats.py:total"]);
    expect(found.reached.map((r) => r.entity.id)).toEqual(["function:stats.py:avg", "function:stats.py:helper.inner"]);
    const check = facts("test_stats.py\ncheck 1 2 function:stats.py:avg\n");
    expect((await callTool("insert_facts", { facts: check, source_id: "test_stats.py" })).isError).toBe(false);
    for (const asked of [{ changes: { "stats.py": [[2, 2]] } }, { entity_id: "function:stats.py:total" }]) {
      const tests = (await callTool("code_impact", { ...asked, tests: true })).result as ChangeImpactResult;
      expect(reached(tests)).toEqual([["function:test_stats.py:check", 2]]);
    }
    for (const args of [{ entity_id: "function:stats.py:avg", changes: DIFF }, {}]) {
      const both = await callTool("code_impact", args);
      expect(both.isError).toBe(true);
      expect(JSON.stringify(both.result)).toContain("code_impact takes entity_id or changes, exactly one of them");
    }
  });
});

await forEachStore("code change impact", suite);
