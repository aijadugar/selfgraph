import { expect, it } from "vitest";
import { assignIds, type FileFacts, fileFacts, MAX_ID_BYTES } from "../src/code/facts.js";
import type { ProjectModel } from "../src/code/model.js";
import { parseFile } from "../src/code/parse.js";
import { contentHash } from "../src/ids.js";
import { cpLen, utf8 } from "../src/internal/py.js";

/**
 * Parse inline sources into a project with ids assigned.
 *
 * @param files ([string, string, string][]): the language, path, and text of each file.
 * @return (Promise<ProjectModel>): the project.
 */
async function project(...files: [string, string, string][]): Promise<ProjectModel> {
  const models = [];
  for (const [language, path, text] of files)
    models.push(await parseFile({ root: 0, path, source_id: path, language, text }));
  const out: ProjectModel = { roots: ["/r"], names: ["r"], files: models };
  assignIds(out);
  return out;
}

/**
 * List a file's relations as tuples.
 *
 * @param facts (FileFacts): the file's facts.
 * @return (unknown[][]): the from id, type, to id, and properties of each relation.
 */
function relations(facts: FileFacts): unknown[][] {
  return facts.relations.map((r) => [r.from_entity, r.type, r.to_entity, r.properties]);
}

it("lowercases ids and numbers names that collide by case", async () => {
  const out = await project(
    ["python", "a.py", "x = 1\n"],
    ["python", "A.py", "class Run:\n    pass\ndef run(): pass\n"],
  );
  expect(out.files.map((f) => f.id)).toEqual(["file:a.py#2", "file:a.py"]);
  expect(out.files[1]!.declarations.map((d) => d.id)).toEqual(["class:a.py:run", "function:a.py:run"]);
  const twin = (await project(["python", "m.py", "def Go(): pass\ndef go(): pass\ndef GO(): pass\n"])).files[0]!;
  expect(twin.declarations.map((d) => d.id)).toEqual(["function:m.py:go", "function:m.py:go#2", "function:m.py:go#3"]);
});

it("passes the number of a file told apart by case to its declarations and call sites", async () => {
  const out = await project(
    ["python", "Util.py", "def run(): pass\n"],
    ["python", "util.py", "def run(): pass\nrun()\n"],
  );
  expect(out.files.map((f) => f.id)).toEqual(["file:util.py", "file:util.py#2"]);
  expect(out.files.flatMap((f) => f.declarations.map((d) => d.id))).toEqual([
    "function:util.py:run",
    "function:util.py#2:run",
  ]);
  expect(out.files[1]!.calls.map((c) => c.id)).toEqual(["callsite:util.py#2:run"]);
  const long = "d/".repeat(600);
  const deep = await project(
    ["python", `${long}Util.py`, "def run(): pass\n"],
    ["python", `${long}util.py`, "def run(): pass\n"],
  );
  expect(new Set(deep.files.flatMap((f) => f.declarations.map((d) => d.id))).size).toBe(2);
});

it("shortens ids over the size limit and ends them in a digest of the whole", async () => {
  const path = `${"\u00e9".repeat(600)}.py`;
  const model = (await project(["python", path, "def f(): pass\n"])).files[0]!;
  const raw = utf8(`file:${path}`);
  expect(raw.length).toBeGreaterThan(MAX_ID_BYTES);
  expect(model.id).toBe(`file:${"\u00e9".repeat(484)}~${contentHash(raw)}`);
  expect(utf8(model.id).length).toBeLessThanOrEqual(MAX_ID_BYTES);
  expect(model.declarations[0]!.id.endsWith(`~${contentHash(utf8(`function:${path}:f`))}`)).toBe(true);
});

it("scopes module ids by language, with TypeScript sharing JavaScript modules", async () => {
  const out = await project(
    ["python", "a.py", "import lib\n"],
    ["typescript", "b.ts", 'import x from "lib";\n'],
    ["javascript", "c.js", 'const y = require("lib");\n'],
  );
  expect(out.files.map((f) => f.modules.map((m) => m.id))).toEqual([
    ["module:python:lib"],
    ["module:javascript:lib"],
    ["module:javascript:lib"],
  ]);
  expect(fileFacts(out.files[1]!, []).entities[1]).toEqual({
    id: "module:javascript:lib",
    type: "Module",
    name: "lib",
    properties: { language: "javascript", relative: false },
  });
});

it("deduplicates call sites and keeps line or lines on relations", async () => {
  const text = "import os\nimport os\nclass K:\n    def m(self):\n        go()\n        go(); go()\ngo()\n";
  const facts = fileFacts((await project(["python", "m.py", text])).files[0]!, []);
  expect(facts.entities.filter((e) => e.type === "CallSite").map((e) => e.id)).toEqual(["callsite:m.py:go"]);
  expect(relations(facts)).toEqual([
    ["file:m.py", "CONTAINS", "class:m.py:k", { line: 3 }],
    ["class:m.py:k", "CONTAINS", "method:m.py:k.m", { line: 4 }],
    ["file:m.py", "USES_MODULE", "module:python:os", { lines: [1, 2] }],
    ["method:m.py:k.m", "CALL_SITE", "callsite:m.py:go", { lines: [5, 6], unresolved: 3 }],
    ["file:m.py", "CALL_SITE", "callsite:m.py:go", { lines: [7], unresolved: 1 }],
  ]);
  expect(facts.relations[3]!.evidence).toHaveLength(3);
  expect(facts.entities[2]!.aliases).toEqual(["m"]);
});

it("quotes evidence that slices back out of the file text", async () => {
  const text = "s = '\u{1f600}'\nclass \u00c9t\u00e9:\n    def m(self):\n        f('\u{1f600}')\nimport os\n";
  const facts = fileFacts((await project(["python", "m.py", text])).files[0]!, []);
  const evidence = facts.relations.flatMap((r) => r.evidence);
  expect(evidence).toHaveLength(4);
  const points = [...text];
  for (const item of evidence) {
    expect(points.slice(item.start_offset, item.end_offset).join("")).toBe(item.quote);
    expect(item.end_offset - item.start_offset).toBe(cpLen(item.quote));
  }
});

it("gives resolved edges their resolution and changes the digest with the text or the facts", async () => {
  const model = (await project(["python", "m.py", "def f():\n    g()\n    g()\n"])).files[0]!;
  const edges = model.calls.map((c) => ({
    source_id: "m.py",
    from_id: "function:m.py:f",
    type: "CALLS",
    to_id: "function:m.py:g",
    span: c.span,
    excerpt: c.excerpt,
    resolution: "scope",
  }));
  const facts = fileFacts(model, edges);
  expect(relations(facts).at(-1)).toEqual([
    "function:m.py:f",
    "CALLS",
    "function:m.py:g",
    { lines: [2, 3], resolution: "scope" },
  ]);
  const plain = fileFacts(model, []).entities[0]!.properties.digest;
  expect(plain).not.toBe(facts.entities[0]!.properties.digest);
  expect(fileFacts(model, []).entities[0]!.properties.digest).toBe(plain);
  const [one, two] = await Promise.all(
    ["x = 1\n", "x = 2\n"].map(async (text) => fileFacts((await project(["python", "m.py", text])).files[0]!, [])),
  );
  const digests = [one!, two!].map((f) => {
    const { digest, ...rest } = f.entities[0]!.properties;
    f.entities[0]!.properties = rest;
    return digest;
  });
  expect(one).toEqual(two);
  expect(digests[0]).not.toBe(digests[1]);
});
