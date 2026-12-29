import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { parseFile } from "../src/code/parse.js";
import { MAX_POSSIBLE } from "../src/code/possible.js";
import { resolve } from "../src/code/resolve.js";
import type { SelfGraph } from "../src/index.js";
import { callTool, close, configure } from "../src/mcp.js";
import { DEFAULT_SETTINGS } from "../src/runtime.js";
import { buildCli, freshGraphs, KUZU_SPEC, runCli, tempDir, tempKuzu, uniqueNs } from "./helpers.js";

const FIXTURE = fileURLToPath(new URL("../../tests/fixtures/code-may-call", import.meta.url));
const LANGUAGES: Record<string, string> = {
  ".ts": "typescript",
  ".js": "javascript",
  ".c": "c",
  ".h": "c",
  ".cc": "cpp",
};
const LINKS = [
  "bus.ts:fire -> handlers.ts:onHub event",
  "bus.ts:fire -> handlers.ts:onSave event",
  "bus.ts:fire -> handlers.ts:onSaveOnce event",
  "bus.ts:fireLoop -> handlers.ts:onHub event",
  "bus.ts:fireLoop -> handlers.ts:onSave event",
  "bus.ts:fireLoop -> handlers.ts:onSaveOnce event",
  "bus.ts:fireOther -> handlers.ts:onOther event",
  "bus.ts:fireSwitch -> bus.ts:inLoop event",
  "bus.ts:fireSwitch -> handlers.ts:onOther event",
  "bus.ts:fireVarLoop -> bus.ts:inVarLoop event",
  "handlers.ts:fireRemote -> handlers.ts:onRemote event",
  "ops.cc:File.read -> ops.cc:do_read field",
  "ops.cc:File.write -> ops.cc:do_write field",
  "ops.cc:run_lambda -> ops.cc:do_read field",
  "private.c:run_private -> private.c:hidden field",
  "run.c:run -> table.c:add field",
  "run.c:run -> table.c:late field",
  "run.c:run -> table.c:sub field",
  "run.c:run_cast -> table.c:add field",
  "run.c:run_cast -> table.c:late field",
  "run.c:run_cast -> table.c:sub field",
  "run.c:run_other -> run.c:other field",
  "run.c:run_shadowed -> run.c:other field",
  "run.c:run_step -> table.c:first field",
  "run.c:run_step -> table.c:second field",
  "run.c:run_undo -> run.c:swap field",
  "run.c:run_undo -> table.c:undo_add field",
  "service.js:Base.fire -> service.js:Base.onBase event",
  "service.js:Base.fire -> service.js:Job.onDone event",
  "service.js:Job.finish -> service.js:Base.onBase event",
  "service.js:Job.finish -> service.js:Job.onDone event",
  "service.js:Job.finishOwn -> service.js:Job.onOwn event",
  "service.js:ReportJob.finish -> service.js:Base.onBase event",
  "service.js:finishJob -> service.js:Base.onBase event",
  "service.js:finishJob -> service.js:Job.onDone event",
  "table.c:run_guard -> table.c:late field",
  "table.c:run_plugin -> table.c:plug field",
];
const BUS = 'import { EventEmitter } from "node:events";\nexport const bus = new EventEmitter();\n';
const FIRE = 'import { bus } from "./bus";\nexport function fire() {\n  bus.emit("save");\n}\n';
const WIRE = 'import { bus } from "./bus";\nexport function onSave() {}\nbus.on("save", onSave);\n';

/**
 * Resolve a folder without a store.
 *
 * @param root (string): the folder.
 * @return (Promise<[string[], string[]]>): each MAY_CALL edge as "caller -> target resolution", sorted, and the notices about a cut.
 */
async function possible(root: string): Promise<[string[], string[]]> {
  const paths = (readdirSync(root, { recursive: true }) as string[])
    .map((path) => path.replaceAll("\\", "/"))
    .filter((path) => LANGUAGES[extname(path)])
    .sort();
  const files = [];
  for (const path of paths) {
    const text = readFileSync(join(root, path), "utf8");
    const model = await parseFile({ root: 0, path, source_id: path, language: LANGUAGES[extname(path)]!, text });
    model.id = path;
    for (const d of model.declarations) d.id = `${basename(path)}:${d.qualified}`;
    files.push(model);
  }
  const edges = resolve({ roots: [root], names: [""], files }).filter((e) => e.type === "MAY_CALL");
  const notices = files.flatMap((f) => f.notices).filter((n) => n.code === "possible_calls_cut");
  return [edges.map((e) => `${e.from_id} -> ${e.to_id} ${e.resolution}`).sort(), notices.map((n) => n.message)];
}

const BASE = tempDir("sg-code-possible-");

/**
 * Write a small source tree.
 *
 * @param files (Record<string, string>): each file name with its text.
 * @param root (string): the root directory, a new one by default.
 * @return (string): the root.
 */
function write(files: Record<string, string>, root = mkdtempSync(join(BASE, "t-"))): string {
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
  return root;
}

/**
 * List the ends of the stored MAY_CALL relations.
 *
 * @param g (SelfGraph): the graph.
 * @param as_of (Date): the time to read at, now by default.
 * @return (Promise<string[]>): each relation as "caller -> target".
 */
async function stored(g: SelfGraph, as_of?: Date): Promise<string[]> {
  const { items } = await g.relations.list({ type: "MAY_CALL", limit: 100, ...(as_of ? { as_of } : {}) });
  return items.map((r) => `${r.from_entity} -> ${r.to_entity}`).sort();
}

describe("calls through event names and struct fields", () => {
  it("links the trigger to what is registered on the same emitter or struct type", async () => {
    expect(await possible(FIXTURE)).toEqual([LINKS, []]);
  });

  it.each([
    "struct s t = {0, add, 0, 0};",
    "struct s t = {VALUES, add};",
    "struct s t = {CALL(0), add};",
    "struct s t[] = {0, add};",
    "struct s { int other; int (*fn)(int); };\nstruct s t = {0, add};",
    "int (*add)(int);\nstruct s t = {0, add};",
    "void set(struct s *p, int (*add)(int)) { p->fn = add; }",
    "void set(struct s *p) { p->fn += add; }",
    "struct other { int id; int (*fn)(int); };\nstruct other t = {0, add};",
    `struct s t = ${"{".repeat(3000)}add${"}".repeat(3000)};`,
  ])("does not fill a field when the initializer does not settle it: %.60s", async (text) => {
    const head =
      "#define VALUES 1, 2\n#define CALL(x) x, x\nstatic int add(int a) { return a; }\n" +
      "struct s { int id; int (*fn)(int); };\n";
    const trigger = "\nint run(struct s *p) { return p->fn(1); }\n";
    expect((await possible(write({ "a.c": head + text + trigger })))[0]).toEqual([]);
    const settled = `${head}struct s t = {0, add};${trigger}`;
    expect((await possible(write({ "a.c": settled })))[0]).toEqual(["a.c:run -> a.c:add field"]);
  });

  it("bounds the links of one call with a notice", async () => {
    const names = Array.from({ length: MAX_POSSIBLE + 3 }, (_, i) => `h${i}`);
    const table = names.map((name) => `  {${name}}`).join(",\n");
    const functions = names.map((name) => `static void ${name}(void) {}\n`).join("");
    const text = `struct entry { void (*fn)(void); };\n${functions}struct entry table[] = {\n${table}\n};\nvoid run(int i) { table[i].fn(); }\n`;
    const [links, cut] = await possible(write({ "t.c": text }));
    expect(links).toEqual(
      names
        .slice(0, MAX_POSSIBLE)
        .map((name) => `t.c:run -> t.c:${name} field`)
        .sort(),
    );
    const line = text.split("\n").length - 1;
    expect(cut).toEqual([
      `line ${line} may call ${MAX_POSSIBLE + 3} functions; MAY_CALL links the first ${MAX_POSSIBLE}`,
    ]);
  });
});

describe("stored possible calls", () => {
  const open = freshGraphs(KUZU_SPEC, "code_possible");
  const target = "function:wire.ts:onsave";
  const caller = "function:fire.ts:fire";
  beforeAll(buildCli);
  afterAll(close);

  it("quotes the trigger and retires the link when either file changes", async () => {
    const root = write({ "bus.ts": BUS, "fire.ts": FIRE, "wire.ts": WIRE });
    const g = open();
    const link = [`${caller} -> ${target}`];
    await g.code.index(root);
    expect(await stored(g)).toEqual(link);
    const row = (await g.relations.list({ type: "MAY_CALL", limit: 1 })).items[0]!;
    expect(row.properties).toEqual({ lines: [3], resolution: "event" });
    const evidence = (await g.relations.evidence(row.id)).items;
    expect(evidence.map((e) => [e.source_id, e.quote])).toEqual([["fire.ts", 'bus.emit("save")']]);
    expect(new Set((await g.code.index(root)).files.map((f) => f.status))).toEqual(new Set(["unchanged"]));

    write({ "wire.ts": WIRE.replace('"save"', '"load"') }, root);
    const changed = await g.code.index(root);
    expect(changed.files.map((f) => [f.path, f.status])).toEqual([
      ["bus.ts", "unchanged"],
      ["fire.ts", "updated"],
      ["wire.ts", "updated"],
    ]);
    expect(await stored(g)).toEqual([]);
    expect(await stored(g, row.created_at)).toEqual(link);

    write({ "wire.ts": WIRE }, root);
    await g.code.index(root);
    expect(await stored(g)).toEqual(link);
    write({ "fire.ts": FIRE.replace("emit", "listeners") }, root);
    await g.code.index(root);
    expect(await stored(g)).toEqual([]);
  });

  it("follows possible calls in an impact walk only when asked", async () => {
    const root = write({ "bus.ts": BUS, "fire.test.ts": FIRE, "wire.ts": WIRE });
    const g = open();
    await g.code.index(root);
    const reached = (result: { reached: { entity: { id: string } }[] }) => result.reached.map((hit) => hit.entity.id);
    const from = "function:fire.test.ts:fire";
    const types = ["CALLS", "MAY_CALL"];
    const lines: Record<string, [number, number][]> = { "wire.ts": [[2, 2]] };
    expect(reached(await g.code.impact(target))).not.toContain(from);
    expect(reached(await g.code.impact(target, { tests: true }))).not.toContain(from);
    expect(reached(await g.code.changeImpact(lines))).not.toContain(from);
    expect(reached(await g.code.impact(target, { types }))).toEqual([from]);
    expect(reached(await g.code.impact(target, { types, tests: true }))).toEqual([from]);
    expect(reached(await g.code.changeImpact(lines, { types }))).toEqual([from]);
  });

  it("follows possible calls from the CLI and MCP when asked", async () => {
    const root = write({ "bus.ts": BUS, "fire.ts": FIRE, "wire.ts": WIRE });
    const kuzu = ["--store", "kuzu", "--uri", join(tempDir("sg-possible-cli-"), "cli.kuzu"), "--namespace", "may"];
    expect(runCli([...kuzu, "code", "index", root]).code).toBe(0);
    const asked = runCli([...kuzu, "code", "impact", target, "--relation-type", "MAY_CALL"]);
    const ids = (result: unknown) =>
      (result as { reached: { entity: { id: string } }[] }).reached.map((hit) => hit.entity.id);
    expect(ids(asked.out)).toEqual([caller]);

    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    try {
      const uri = tempKuzu("sg-possible-mcp-");
      await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace: uniqueNs("may"), tools: "all" });
      expect((await callTool("index_code", { paths: ["."] })).isError).toBe(false);
      const followed = await callTool("code_impact", { entity_id: target, types: ["MAY_CALL"] });
      expect(ids(followed.result)).toEqual([caller]);
      expect(ids((await callTool("code_impact", { entity_id: target })).result)).not.toContain(caller);
    } finally {
      cwd.mockRestore();
    }
  });
});
