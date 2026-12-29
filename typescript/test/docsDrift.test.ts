import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../src/index.js";
import { servedTools, TOOLS } from "../src/mcp.js";
import { pinnedNamespace } from "../src/runtime.js";

const ROOT = new URL("../../", import.meta.url);
const DOC_DIRS: Array<[string, boolean]> = [
  ["", false],
  ["docs", true],
  ["examples", false],
  ["skill", true],
  ["typescript", false],
];
const COUNT_CLAIM = /\b\d+ (?:\[?MCP\]?(?:\([^)]*\))? )?tools\b|\btool count\b|\b\d+ of the \d+\b/gi;
const FENCE = /^( *)```.*?^\1```/gms;
const DOC_LINK = /\]\(([^)\s#]*)(?:#([^)\s]+))?\)/g;
const REPO = "https://github.com/hydra-db/selfgraph/blob/main/";
const SQLITE = process.getBuiltinModule?.("node:sqlite");
const EMBEDDED_DEFAULT =
  /\bdefault:? (?:embedded )?`?(?:sqlite|kuzu)`? (?:store|at)\b|\b(?:sqlite|kuzu)`?,? \(?the default\b/gi;
const STATED_COUNTS =
  /Both servers register the same (\d+) tools with `--tools all`\. Read-only mode serves (\d+) of them\./;

/**
 * Read a repository file as text.
 *
 * @param path (string): path from the repository root.
 * @return (string): the text.
 */
const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

/**
 * Cut the "Tools" section out of the MCP docs.
 *
 * @param doc (string): the text of docs/mcp.md.
 * @return (string): the section text, up to the next heading.
 */
const toolsSection = (doc: string): string => doc.split("\n## Tools\n")[1].split("\n#")[0];

/**
 * List the tool names in the first column of the MCP docs tool table.
 *
 * @param doc (string): the text of docs/mcp.md.
 * @return (string[]): every backticked name in the first column, in table order.
 */
function toolsTable(doc: string): string[] {
  const rows = toolsSection(doc)
    .split("\n")
    .filter((line) => line.startsWith("| `"));
  return rows.flatMap((line) => [...line.split("|")[1].matchAll(/`([^`]+)`/g)].map((m) => m[1]));
}

it("states the registered tools in the MCP docs", () => {
  const doc = read("docs/mcp.md");
  const stated = STATED_COUNTS.exec(toolsSection(doc));
  const pinned = pinnedNamespace({ ...DEFAULT_SETTINGS, read_only: true });
  expect([Number(stated?.[1]), Number(stated?.[2])]).toEqual([TOOLS.length, servedTools(true, "all", pinned).length]);
  expect(toolsTable(doc).sort()).toEqual(TOOLS.map((t) => t.name).sort());
});

/**
 * List the Markdown files the docs drift checks read.
 *
 * @return (string[]): paths from the repository root, sorted.
 */
const docFiles = (): string[] =>
  DOC_DIRS.flatMap(([dir, recursive]) =>
    readdirSync(new URL(dir ? `${dir}/` : "", ROOT), { recursive })
      .map(String)
      .filter((f) => f.endsWith(".md"))
      .map((f) => (dir ? `${dir}/${f}` : f)),
  ).sort();

/**
 * List the anchors GitHub derives from the headings of a Markdown page.
 *
 * @param text (string): the page text.
 * @return (Set<string>): each heading's slug, suffixed `-1`, `-2`, ... when repeated.
 */
function anchors(text: string): Set<string> {
  const counts = new Map<string, number>();
  const found = new Set<string>();
  for (const [, heading] of text.replace(FENCE, "").matchAll(/^#+ (.+?)\s*$/gm)) {
    const slug = heading
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_\- ]/gu, "")
      .replaceAll(" ", "-");
    const n = (counts.get(slug) ?? -1) + 1;
    counts.set(slug, n);
    found.add(n ? `${slug}-${n}` : slug);
  }
  return found;
}

it("states tool counts only in the MCP tools section", () => {
  const files = docFiles();
  const strip = (file: string, text: string): string => {
    if (file !== "docs/mcp.md") return text;
    const section = toolsSection(text);
    return text.replace(section, section.replace(STATED_COUNTS, ""));
  };
  const claims = files.flatMap((file) =>
    [...strip(file, read(file)).matchAll(COUNT_CLAIM)].map((m) => `${file}: ${m[0]}`),
  );
  expect(claims).toEqual([]);
});

it("does not call an embedded store the default in the docs", () => {
  const claims = docFiles().flatMap((file) =>
    [...read(file).matchAll(EMBEDDED_DEFAULT)].map((m) => `${file}: ${m[0]}`),
  );
  expect(claims).toEqual([]);
});

it("names every registered tool in the MCP docs", () => {
  const doc = read("docs/mcp.md");
  expect(TOOLS.map((t) => t.name).filter((name) => !doc.includes(`\`${name}\``))).toEqual([]);
});

it("lists every example in the examples README", () => {
  const readme = read("examples/README.md");
  const files = [
    ...readdirSync(new URL("../../examples", import.meta.url)).filter((f) => f.endsWith(".py")),
    ...readdirSync(new URL("../examples", import.meta.url)).filter((f) => /\.(mjs|ts)$/.test(f)),
  ];
  expect(files.some((f) => f.endsWith(".ts"))).toBe(true);
  expect(files.filter((f) => !readme.includes(`\`${f}\``)).sort()).toEqual([]);
});

it("keeps the examples, tutorial and skill on a store that needs no extra package", () => {
  const files = [
    "docs/tutorial/index.md",
    "skill/SKILL.md",
    "skill/typescript/SKILL.md",
    ...readdirSync(new URL("../examples", import.meta.url)).map((f) => `typescript/examples/${f}`),
  ];
  expect(files.filter((file) => /KuzuStore|\[kuzu\]/.test(read(file)))).toEqual([]);
});

/**
 * List relative links whose page is missing or whose anchor names no heading of it.
 *
 * @param pages (Array<[string, string]>): page path from the repository root and its text.
 * @return (string[]): `page: target#anchor` for each broken link.
 */
const brokenLinks = (pages: Array<[string, string]>): string[] =>
  pages.flatMap(([file, text]) =>
    [...text.replace(FENCE, "").matchAll(DOC_LINK)]
      .filter(([, target]) => !target.includes(":") || target.startsWith(REPO))
      .filter(([, target, anchor]) => {
        const page = target.startsWith(REPO) ? target.slice(REPO.length) : target ? join(dirname(file), target) : file;
        const url = new URL(page, ROOT);
        if (!anchor) return !existsSync(url);
        return !existsSync(url) || !statSync(url).isFile() || !anchors(read(page)).has(anchor);
      })
      .map(([, target, anchor]) => (anchor ? `${file}: ${target}#${anchor}` : `${file}: ${target}`)),
  );

it("links docs only to headings that exist", () => {
  expect(brokenLinks(docFiles().map((file) => [file, read(file)]))).toEqual([]);
});

it("flags doc links to missing pages and headings", () => {
  const page = "[a](setup.md) [b](../index.md) [c](../gone.md) [d](../index.md#nope) [e](../../examples)";
  expect(brokenLinks([["docs/tutorial/page.md", page]])).toEqual([
    "docs/tutorial/page.md: setup.md",
    "docs/tutorial/page.md: ../gone.md",
    "docs/tutorial/page.md: ../index.md#nope",
  ]);
});

it("reads the nested docs folders in the drift checks", () => {
  expect(docFiles()).toEqual(
    expect.arrayContaining(["docs/tutorial/index.md", "docs/reference/index.md", "docs/maintainers/retrieval.md"]),
  );
});

it("names every export of the package on a docs page", () => {
  const index = ts.createSourceFile("index.ts", read("typescript/src/index.ts"), ts.ScriptTarget.Latest);
  const exported = index.statements.filter(ts.isExportDeclaration).flatMap((node) => {
    const clause = node.exportClause;
    if (clause === undefined) return [];
    return ts.isNamespaceExport(clause) ? [clause.name.text] : clause.elements.map((e) => e.name.text);
  });
  const pages = [...docFiles().filter((f) => f.startsWith("docs/")), "README.md", "typescript/README.md"];
  const shown = new Set(pages.flatMap((page) => read(page).match(/\w+/g) ?? []));
  expect(exported.length).toBeGreaterThan(100);
  expect(exported.filter((name) => !shown.has(name)).sort()).toEqual([]);
  const rows = read("docs/reference/exports.md").matchAll(/^\| (`.+?`)(?: \((Python|TypeScript)\))? \|/gm);
  const names = Array.from(rows).flatMap(([, cell, mark]) =>
    Array.from(cell!.matchAll(/`(\w+)`/g), (match) => [match[1]!, mark] as const),
  );
  expect(names.filter(([name, mark]) => exported.includes(name) === (mark === "Python"))).toEqual([]);
});

it("keeps the README examples plain JavaScript that every supported Node parses", () => {
  const failed = [...read("typescript/README.md").matchAll(/^```ts\n(.*?)^```/gms)]
    .map(([, code]) =>
      spawnSync(process.execPath, ["--input-type=module", "--check"], { input: code, encoding: "utf8" }),
    )
    .flatMap((run, i) =>
      run.status === 0 ? [] : [`block ${i}: ${run.stderr.split("\n").find((l) => l.startsWith("SyntaxError"))}`],
    );
  expect(failed).toEqual([]);
});

it.skipIf(SQLITE === undefined)("runs the tutorial's TypeScript steps and prints the output the page shows", () => {
  const tutorial = read("docs/tutorial/index.md");
  const steps = [...tutorial.matchAll(/^```ts\n(.*?)^```/gms)].map(([, code]) => code).join("");
  expect(steps).toContain("new SelfGraph(");
  const run = spawnSync(process.execPath, ["--input-type=module", "--no-warnings"], {
    input: steps,
    cwd: new URL("..", import.meta.url),
    encoding: "utf8",
  });
  expect(run.stderr).toBe("");
  expect(run.stdout).toBe([...tutorial.matchAll(/^```text\n(.*?)^```/gms)].map(([, out]) => out).join(""));
});

it.skipIf(SQLITE === undefined)("runs every TypeScript example that needs no LLM", () => {
  const dir = new URL("../examples/", import.meta.url);
  const failed = readdirSync(dir)
    .filter((f) => f.endsWith(".mjs") && !/\bllm:/.test(readFileSync(new URL(f, dir), "utf8")))
    .flatMap((f) => {
      const cwd = mkdtempSync(join(tmpdir(), "selfgraph-example-"));
      try {
        const run = spawnSync(process.execPath, ["--no-warnings", fileURLToPath(new URL(f, dir))], {
          cwd,
          encoding: "utf8",
        });
        return run.status === 0 ? [] : [`${f}: ${run.stderr}`];
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    });
  expect(failed).toEqual([]);
});
