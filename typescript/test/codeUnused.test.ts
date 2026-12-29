import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { LANGUAGES } from "../src/code/languages.js";
import { available } from "../src/code/parse.js";
import {
  DEFAULT_SETTINGS,
  type EndpointsResult,
  NotFoundError,
  type SelfGraph,
  type UnusedResult,
  ValidationError,
} from "../src/index.js";
import { callTool, close, configure } from "../src/mcp.js";
import { buildCli, forEachStore, freshGraphs, runCli, type StoreSpec, tempDir, tempKuzu, uniqueNs } from "./helpers.js";

const APP = fileURLToPath(new URL("../../tests/fixtures/code-unused", import.meta.url));
const EXPORTS = fileURLToPath(new URL("../../tests/fixtures/code-exports", import.meta.url));
const DEAD = "function:app.py:_dead";
const ADD = "function:app.py:add_user";
const GET = "function:app.py:get_user";
const TEST = "function:tests/app_checks.py:test_load";
const FLUSH = "method:store.py:cache.flush";
const DROP = "method:store.py:store._drop";
const SAVE = "method:store.py:store.save";
const LOAD = "function:store.py:load";
const ENDPOINTS = [
  ["endpoint:get-/users/{id}", GET, 1],
  ["endpoint:post-/users", ADD, 2],
];
const PYTHON = available("python");

const ids = (result: UnusedResult) => result.unused.map((u) => u.entity.id);
const reached = (result: EndpointsResult) => result.endpoints.map((e) => [e.endpoint.id, e.handler.id, e.distance]);

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "unused");
  const indexed = async (): Promise<SelfGraph> => {
    const g = open();
    await g.code.index(APP, { languages: ["python"] });
    return g;
  };

  it.runIf(PYTHON)("lists what nothing uses and counts the unresolved calls of its name", async () => {
    const g = await indexed();
    const result = await g.code.unused();
    expect(ids(result)).toEqual([DEAD, ADD, GET, TEST, FLUSH, DROP, SAVE]);
    expect(result.unused.map((u) => u.unresolved_calls)).toEqual([0, 0, 0, 0, 0, 0, 1]);
    expect(result.truncated).toBe(false);
    const cut = await g.code.unused({ limit: 2 });
    expect([ids(cut), cut.truncated]).toEqual([[DEAD, ADD], true]);
    expect((await g.code.unused({ limit: 7 })).truncated).toBe(false);
  });

  it.runIf(PYTHON)("leaves out handlers, tests, and exported functions", async () => {
    const g = await indexed();
    expect(ids(await g.code.unused({ skip_handlers: true }))).toEqual([DEAD, TEST, FLUSH, DROP, SAVE]);
    expect(ids(await g.code.unused({ skip_tests: true }))).toEqual([DEAD, ADD, GET, FLUSH, DROP, SAVE]);
    expect(ids(await g.code.unused({ skip_exported: true }))).toEqual([DEAD, DROP]);
  });

  it.runIf(PYTHON)("hides no unresolved call behind a resolved one of another name on its line", async () => {
    const root = tempDir("sg-unused-alias-");
    writeFileSync(join(root, "a.py"), "from b import save as alias\n\n\ndef go(o):\n    alias(); o.save(); o.save()\n");
    writeFileSync(join(root, "b.py"), "def save():\n    pass\n\n\nclass Store:\n    def save(self):\n        pass\n");
    const g = open();
    await g.code.index(root);
    expect((await g.code.unused()).unused.map((u) => [u.entity.id, u.unresolved_calls])).toEqual([
      ["function:a.py:go", 0],
      ["method:b.py:store.save", 2],
    ]);
    writeFileSync(join(root, "a.py"), "from b import Store\n\n\ndef go(o: Store):\n    o.save(); o.save()\n");
    await g.code.index(root);
    expect((await g.code.unused()).unused.map((u) => [u.entity.id, u.unresolved_calls])).toEqual([
      ["function:a.py:go", 0],
      ["function:b.py:save", 0],
    ]);
  });

  it.runIf(PYTHON)("follows an edit", async () => {
    const root = tempDir("sg-unused-");
    const source = join(root, "m.py");
    writeFileSync(
      source,
      '__all__ = ["a"]\n\n\ndef a():\n    b()\n\n\ndef b():\n    pass\n\n\ndef gone():\n    pass\n',
    );
    const g = open();
    await g.code.index(root);
    expect(ids(await g.code.unused({ skip_exported: true }))).toEqual(["function:m.py:gone"]);
    writeFileSync(source, "__all__ = []\n\n\ndef a():\n    pass\n\n\ndef b():\n    pass\n");
    await g.code.index(root);
    expect(ids(await g.code.unused({ skip_exported: true }))).toEqual(["function:m.py:a", "function:m.py:b"]);
  });

  it.runIf(PYTHON)("lists the routes whose handlers reach a symbol", async () => {
    const g = await indexed();
    const result = await g.code.endpoints(LOAD);
    expect([result.start.id, reached(result), result.truncated]).toEqual([LOAD, ENDPOINTS, false]);
    const cut = await g.code.endpoints("Function:store.py:load", { limit: 1 });
    expect([reached(cut), cut.truncated]).toEqual([ENDPOINTS.slice(0, 1), true]);
    expect(reached(await g.code.endpoints(GET))).toEqual([["endpoint:get-/users/{id}", GET, 0]]);
    expect(reached(await g.code.endpoints(DEAD))).toEqual([]);
  });

  it("rejects bad arguments", async () => {
    const g = open();
    expect((await g.code.unused()).unused).toEqual([]);
    await expect(g.code.endpoints("function:zed")).rejects.toBeInstanceOf(NotFoundError);
    for (const [call, message] of [
      [g.code.unused({ limit: 0 }), "limit must be >= 1, got 0"],
      [g.code.unused({ skip_tests: "yes" as never }), "skip_tests must be a boolean, got string"],
      [g.code.endpoints("function:zed", { limit: 0 }), "limit must be >= 1, got 0"],
    ] as const) {
      await expect(call).rejects.toThrow(ValidationError);
      await expect(call).rejects.toThrow(message);
    }
  });

  it("marks what each language exports", async () => {
    const expected = JSON.parse(readFileSync(join(EXPORTS, "expected.json"), "utf8")) as Record<string, string[]>;
    const g = open();
    const languages = [...LANGUAGES.values()].filter((x) => x.grammar !== null && available(x.id)).map((x) => x.id);
    const paths = new Set((await g.code.index(EXPORTS, { languages })).files.map((f) => f.path));
    const marked: Record<string, string[]> = {};
    for (const entity of (await g.entities.list({ limit: 500 })).items) {
      if (entity.properties.exported === true) {
        const path = String(entity.properties.path);
        marked[path] = [...(marked[path] ?? []), entity.name].sort();
      }
    }
    expect(paths.size).toBeGreaterThan(0);
    expect(marked).toEqual(Object.fromEntries(Object.entries(expected).filter(([path]) => paths.has(path))));
  });
}

describe.runIf(PYTHON)("code unused and endpoints from the CLI and MCP", () => {
  beforeAll(buildCli);
  afterAll(close);

  it("prints both as JSON", () => {
    const kuzu = ["--store", "kuzu", "--uri", join(tempDir("sg-unused-"), "cli.kuzu"), "--namespace", "unused"];
    const cli = (...args: string[]) => runCli([...kuzu, "code", ...args]).out;
    cli("index", APP, "--language", "python");
    const unused = cli("unused", "--skip-handlers", "--skip-tests", "--skip-exported", "--limit", "1") as UnusedResult;
    expect([ids(unused), unused.truncated]).toEqual([[DEAD], true]);
    const found = cli("endpoints", LOAD, "--limit", "1") as EndpointsResult;
    expect([reached(found), found.truncated]).toEqual([ENDPOINTS.slice(0, 1), true]);
  });

  it("serves both tools", async () => {
    const uri = tempKuzu("sg-unused-mcp-");
    const namespace = uniqueNs("u");
    runCli(["--store", "kuzu", "--uri", uri, "--namespace", namespace, "code", "index", APP, "--language", "python"]);
    await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace, tools: "all" });
    const unused = await callTool("code_unused", { skip_exported: true });
    expect(ids(unused.result as UnusedResult)).toEqual([DEAD, DROP]);
    const found = await callTool("code_endpoints", { entity_id: GET });
    expect(reached(found.result as EndpointsResult)).toEqual([["endpoint:get-/users/{id}", GET, 0]]);
  });
});

await forEachStore("code unused", suite);
