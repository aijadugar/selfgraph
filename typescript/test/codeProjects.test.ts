import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkRoots, walk } from "../src/code/files.js";
import { available } from "../src/code/parse.js";
import { Projects } from "../src/code/projects.js";
import type { SelfGraph } from "../src/index.js";
import { CODE_LIMITS } from "../src/models.js";
import { freshGraphs, KUZU_SPEC, tempDir } from "./helpers.js";

const FIXTURE = fileURLToPath(new URL("../../tests/fixtures/code-workspace", import.meta.url));
const START = "function:packages/app/main.ts:start";
const BUTTON = "function:packages/ui/index.ts:button";
const CALLS = [
  [START, BUTTON],
  [START, "function:packages/ui/panel.ts:panel"],
  [START, "function:packages/built/src/index.ts:built"],
  [START, "function:packages/mapped/lib/main.ts:mapped"],
  [START, "function:packages/mapped/lib/inner/deep.ts:deep"],
  ["function:web/apps/site/index.ts:site", "function:web/libs/kit/index.ts:kit"],
  ["function:go/api/main.go:main", "function:go/api/store/store.go:open"],
  ["function:go/api/main.go:main", "function:go/lib/text/text.go:clean"],
  ["function:go/api/main.go:main", "function:go/lib/plugin/plugin.go:load"],
  ["function:rust/cli/src/main.rs:main", "function:rust/core-lib/src/lib.rs:run"],
  ["function:rust/cli/src/main.rs:main", "function:rust/core-lib/src/area.rs:size"],
  ["function:rust/core-lib/tests/run.rs:check", "function:rust/core-lib/src/lib.rs:run"],
];
const SHOP = {
  "package.json": '{"workspaces": ["packages/*"]}',
  "packages/ui/package.json": '{"name": "@s/ui", "main": "index.ts"}',
  "packages/ui/index.ts": "export function button() {\n  return 1;\n}\n",
  "packages/app/package.json": '{"name": "@s/app"}',
  "packages/app/main.ts": 'import { button } from "@s/ui";\n\nexport function start() {\n  return button();\n}\n',
};
const base = tempDir("sg-code-projects-");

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
 * List the ends of a graph's current relations of a type.
 *
 * @param g (SelfGraph): the graph.
 * @param type (string): the relation type.
 * @return (Promise<string[]>): each relation as "from -> to", sorted.
 */
async function links(g: SelfGraph, type = "CALLS"): Promise<string[]> {
  return (await g.relations.list({ type, limit: 200 })).items.map((r) => `${r.from_entity} -> ${r.to_entity}`).sort();
}

/**
 * Resolve a module name from app/main.ts through project files.
 *
 * @param files (Record<string, string>): the project files of one root.
 * @param text (string): the module name.
 * @param indexed (string[]): the indexed files.
 * @param kind (string): the kind of project file.
 * @return (string[]): the paths it maps to.
 */
function entry(files: Record<string, string>, text: string, indexed: string[], kind = "package.json"): string[] {
  const find = (_: number, path: string) => (indexed.includes(path) ? path : null);
  return new Projects([files]).candidates(kind, 0, "app", text, "/", find).map(([, path]) => path);
}

describe.skipIf(!available("typescript"))("project files below the top of a root", () => {
  const open = freshGraphs(KUZU_SPEC, "code_projects");

  it.skipIf(!available("go") || !available("rust"))("resolves imports between the packages of one root", async () => {
    const g = open();
    const result = await g.code.index(FIXTURE);
    expect(await links(g)).toEqual(CALLS.map((pair) => pair.join(" -> ")).sort());
    expect(result.notices.filter((n) => n.code === "nested_project_file")).toEqual([]);
    const imports = (await links(g, "IMPORTS")).filter((line) => line.startsWith("file:packages/app/main.ts "));
    expect(imports.map((line) => line.split(" -> ")[1])).toEqual([
      "file:packages/built/src/index.ts",
      "file:packages/mapped/lib/inner/deep.ts",
      "file:packages/mapped/lib/main.ts",
      "file:packages/ui/index.ts",
      "file:packages/ui/panel.ts",
    ]);
    await new Promise((done) => setTimeout(done, 10));
    const since = new Date().toISOString();
    const again = await g.code.index(FIXTURE);
    expect(new Set(again.files.map((f) => f.status))).toEqual(new Set(["unchanged"]));
    expect(await g.diff(since)).toMatchObject({ relations_added: [], relations_retired: [], relations_revised: [] });
  });

  it("moves the links and keeps their history when only a project file changes", async () => {
    const root = tree(join(base, "edit"), SHOP);
    const g = open();
    await g.code.index(root);
    const [held] = (await g.relations.list({ type: "CALLS", limit: 10 })).items;
    expect([held!.from_entity, held!.to_entity]).toEqual([START, BUTTON]);
    expect((await g.relations.evidence(held!.id)).items.map((e) => e.quote)).toEqual(["button()"]);
    const before = new Date().toISOString();
    await new Promise((done) => setTimeout(done, 10));
    tree(root, { "packages/ui/package.json": '{"name": "@s/kit", "main": "index.ts"}' });
    const changed = (await g.code.index(root)).files.filter((f) => f.status !== "unchanged");
    expect(changed.map((f) => [f.path, f.status])).toEqual([["packages/app/main.ts", "updated"]]);
    expect([await links(g), await links(g, "IMPORTS")]).toEqual([[], []]);
    expect((await g.code.impact(BUTTON)).reached).toEqual([]);
    expect((await g.code.impact(BUTTON, { as_of: before })).reached.map((hit) => hit.entity.id)).toEqual([START]);
    tree(root, {
      "package.json": "{}",
      "pnpm-workspace.yaml": "packages:\n- packages/*\n",
      "packages/ui/package.json": SHOP["packages/ui/package.json"],
    });
    await g.code.index(root);
    expect(await links(g)).toEqual([`${START} -> ${BUTTON}`]);
    expect(new Set((await g.code.index(root)).files.map((f) => f.status))).toEqual(new Set(["unchanged"]));
  });
});

it("reads project files only inside the root and past the ignore rules", async () => {
  const dir = tree(join(base, "bounds"), {
    "base.json": '{"compilerOptions": {"baseUrl": "."}}',
    "lib/package.json": '{"name": "lib"}',
  });
  const root = tree(join(dir, "root"), {
    ".gitignore": "/made/\nlocal.json\n",
    "package.json": '{"workspaces": ["../*", "packages/../../lib", "/lib", "**"]}',
    "tsconfig.json": '{"extends": ["../base.json", "./local", "./shared", "./linked.json"]}',
    "local.json": "{}",
    "shared.json": "{}",
    "made/package.json": '{"name": "made"}',
    "node_modules/dep/package.json": '{"name": "dep"}',
    "app/package.json": '{"name": "app"}',
  });
  symlinkSync(join(dir, "base.json"), join(root, "linked.json"));
  symlinkSync(join(dir, "lib"), join(root, "away"), "dir");
  mkdirSync(join(root, "copy"));
  symlinkSync(join(dir, "lib", "package.json"), join(root, "copy", "package.json"));
  const [real, prefixes] = await checkRoots([root]);
  const found = await walk(real, prefixes, {
    languages: null,
    patterns: [],
    limits: CODE_LIMITS,
    available: () => true,
  });
  expect(Object.keys(found.configs[0]!).sort()).toEqual([
    "app/package.json",
    "package.json",
    "shared.json",
    "tsconfig.json",
  ]);
});

it.each([
  ["packages:\n  - libs/*\n", true],
  ["packages:\r\n- 'libs/*' # all\r\n# end\r\nother: 1\r\n", true],
  ['# top\n"packages": # list\n\n    -   "libs/**"\n', true],
  ["packages:\n  - ./libs/ui/\n", true],
  ["packages:\n  - '!libs/ui'\n  - libs/*\n", false],
  ["packages:\n  - libs/*\n  - '!**/ui'\n", false],
  ["packages: ['libs/*']\n", false],
  ["packages:\n  - libs/*\n  - [a]\n", false],
  ["packages:\n  - libs/*\n  - &x a\n", false],
  ["packages:\n  - 'libs/*\n", false],
  ["other:\n  - libs/*\n", false],
  [`packages:\n  - libs/*\n${"  - a\n".repeat(500)}`, false],
  [`packages:\n  - libs/*\n  - ${"a".repeat(257)}\n`, false],
  ["packages:\n  - lib\n  - libs\n", false],
])("reads the plain packages list of pnpm-workspace.yaml: %j", (text, found) => {
  const files = { "pnpm-workspace.yaml": text, "libs/ui/package.json": '{"name": "ui"}' };
  expect(entry(files, "ui", ["libs/ui/index"])).toEqual(found ? ["libs/ui/index"] : []);
});

it.each([
  ['"main": "dist/server.js"', "ui", ["ui/src/index"], null],
  ['"main": "dist/server.js"', "ui", ["ui/src/index", "ui/src/server.js"], "ui/src/server.js"],
  ['"main": "dist/a.js"', "ui", ["ui/a.js", "ui/src/a.js"], null],
  ['"exports": "./lib/a.ts", "main": "b.ts"', "ui", ["ui/lib/a.ts", "ui/b.ts"], "ui/lib/a.ts"],
  ['"exports": {"import": "./a.ts", "types": "./b.ts"}', "ui", ["ui/a.ts", "ui/b.ts"], "ui/a.ts"],
  ['"exports": {"import": "./no.js", "types": "./b.ts"}', "ui", ["ui/b.ts"], "ui/b.ts"],
  ['"exports": {"./x": null}', "ui/x", ["ui/x"], null],
  ['"exports": {"./x*": "./y*.ts"}', "ui/xa", ["ui/xa", "ui/ya.ts"], null],
  ['"exports": {"./x": "../../out.ts"}', "ui/x", ["out.ts", "ui/x"], null],
  ['"main": 3', "ui/x", ["ui/src/x"], "ui/src/x"],
  ['"exports": {"import": "./dist/a.js", "default": "./src/b.ts"}', "ui", ["ui/src/a.js", "ui/src/b.ts"], null],
  ['"exports": {"import": "./dist/a.js", "types": "./b.ts"}', "ui", ["ui/src/a.js", "ui/b.ts"], "ui/src/a.js"],
  ['"exports": "./dist/a.js", "main": "b.ts"', "ui", ["ui/src/a.js", "ui/b.ts"], "ui/src/a.js"],
  ['"exports": ["./a.ts", "./b.ts"]', "ui", ["ui/a.ts", "ui/b.ts", "ui/index"], null],
  ['"exports": {".": null}, "main": "index"', "ui", ["ui/index"], null],
  ['"exports": {".": {"import": null}}', "ui", ["ui/index"], null],
  ['"exports": {}', "ui", ["ui/index"], null],
  ['"exports": null', "ui", ["ui/index"], "ui/index"],
  [`"main": "${"a/".repeat(600)}b"`, "ui", ["ui/index", "ui/b"], null],
  ['"main": "index", "size": NaN', "ui", ["ui/index"], null],
  ['"main": "dist/commands/index.js"', "ui", ["ui/src/index", "ui/src/index.js"], null],
  ['"main": "dist/commands/index.js"', "ui", ["ui/src/index.js", "ui/src/commands"], "ui/src/commands"],
  [
    '"exports": {"./react": "./dist/react/index.js"}',
    "ui/react",
    ["ui/src/index.js", "ui/src/index", "ui/src/react"],
    "ui/src/react",
  ],
  ['"exports": {"./react": "./dist/react/index.js"}', "ui/react", ["ui/src/index.js", "ui/src/index"], null],
  ['"exports": {"./types": "./dist/types/index.js"}', "ui/types", ["ui/src/index.js", "ui/src/index"], null],
  ['"module": "dist/esm/index.mjs"', "ui", ["ui/src/index"], "ui/src/index"],
  ['"main": "dist-cjs/a.js"', "ui", ["ui/src/a"], "ui/src/a"],
  ['"types": "x", "main": "own/index.js"', "ui", ["ui/src/index.js", "ui/index.js"], null],
])("takes the entry a package.json settles: %s", (fields, text, indexed, path) => {
  const files = { "package.json": '{"workspaces": ["ui"]}', "ui/package.json": `{"name": "ui", ${fields}}` };
  expect(entry(files, text, indexed)).toEqual(path === null ? [] : [path]);
});

it("lets a Go module under testdata serve only its own files", () => {
  const files = { "lib/go.mod": "module ex.com/lib\n", "lib/testdata/go.mod": "module ex.com/lib\n" };
  const find = (_: number, path: string) => (["lib/text", "lib/testdata/text"].includes(path) ? path : null);
  const projects = new Projects([files]);
  const found = ["app", "lib/testdata/x"].map((dir) =>
    projects.candidates("go.mod", 0, dir, "ex.com/lib/text", "/", find),
  );
  expect(found).toEqual([[[0, "lib/text"]], [[0, "lib/testdata/text"]]]);
});

it.each([
  ["{}", ["base/src/x", "base/@/x"]],
  ['{"paths": {}}', ["base/@/x"]],
  ['{"paths": null}', ["base/@/x"]],
  ['{"baseUrl": null}', ["src/x"]],
  ['{"baseUrl": ""}', ["src/x", "@/x"]],
  ['{"baseUrl": null, "paths": {}}', []],
  ['{"baseUrl": 3, "paths": []}', ["base/src/x", "base/@/x"]],
])("lets a later tsconfig clear an earlier option: %s", (options, expected) => {
  const first = '{"compilerOptions": {"baseUrl": "base", "paths": {"@/*": ["src/*"]}}}';
  const later = { "a.json": first, "b.json": `{"compilerOptions": ${options}}` };
  const extending = { ...later, "tsconfig.json": '{"extends": ["./a.json", "./b.json"]}' };
  expect(entry(extending, "@/x", [], "tsconfig")).toEqual(expected);
  const own = { "a.json": first, "tsconfig.json": `{"extends": "./a.json", "compilerOptions": ${options}}` };
  expect(entry(own, "@/x", [], "tsconfig")).toEqual(expected);
});

it("takes paths of the nearest tsconfig.json from the files it extends", () => {
  const files: Record<string, string> = {
    "tsconfig.json": '{"compilerOptions": {"baseUrl": "top"}}',
    "app/tsconfig.json": '{"extends": ["../a.json", "../b"], "compilerOptions": {"paths": {"@/*": ["src/*"]}}}',
    "a.json": '{"extends": "./app/tsconfig.json", "compilerOptions": {"paths": {"#/*": ["lost/*"]}}}',
    "b.json": '{"compilerOptions": {"baseUrl": "base"}}',
  };
  expect(entry(files, "@/x", [], "tsconfig")).toEqual(["base/src/x", "base/@/x"]);
  expect(entry(files, "#/x", [], "tsconfig")).toEqual(["base/#/x"]);
  delete files["app/tsconfig.json"];
  expect(entry(files, "y", [], "tsconfig")).toEqual(["top/y"]);
});

it("reads hostile project files in linear time", () => {
  const files: Record<string, string> = {
    "package.json": JSON.stringify({
      workspaces: Array.from({ length: 100 }, (_, i) => `${"**/".repeat(60)}${"*a".repeat(30)}${i}`),
    }),
    "go.mod": `${"\n".repeat(200_000)}module x`,
    "app/package.json": `{"exports": ${'{"a": '.repeat(20_000)}1${"}".repeat(20_001)}`,
  };
  for (let i = 0; i < 200; i++) files[`c${i}/tsconfig.json`] = `{"extends": "../c${(i + 1) % 200}/tsconfig.json"}`;
  for (let i = 0; i < 300; i++) files[`p${i}/${"a/".repeat(40)}package.json`] = '{"name": "p"}';
  const start = performance.now();
  expect(entry(files, "p", [])).toEqual([]);
  expect(entry(files, `x${"/a".repeat(100_000)}`, [], "go.mod")).toEqual([]);
  expect(new Projects([files]).candidates("tsconfig", 0, "c0", "x", "/", () => null)).toEqual([]);
  expect(performance.now() - start).toBeLessThan(20_000);
});
