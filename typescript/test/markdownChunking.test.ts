import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getEncoding } from "js-tiktoken";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { type Chunking, chunkMarkdown, chunkText, countTokens, loadTokenizer, setTokenizer } from "../src/chunking.js";
import { DEFAULT_SETTINGS, type LLMClient, type SelfGraph, ValidationError } from "../src/index.js";
import { callTool, close, configure } from "../src/mcp.js";
import { buildCli, freshGraphs, KUZU_SPEC, runCli, tempDir, tempKuzu, uniqueNs } from "./helpers.js";

const DOC =
  "Intro about Acme.\n\n# Guide #\nAnn works at Acme.\n\n```sh\n# not a heading\n```\n## Install\r\n" +
  "Ann installs the Widget.\n### \n#### Deep\nrocket text\n# Empty\n\n# Other\nlast";
const SECTIONS = ["", "Guide", "Guide > Install", "Guide > Install > Deep", "Other"];

const graph = freshGraphs(KUZU_SPEC, "md");

/**
 * Read a source version's stored chunk nodes in order.
 *
 * @param g (SelfGraph): the graph.
 * @param sv (string): the source version id.
 * @return (Promise<Record<string, unknown>[]>): the chunk nodes.
 */
async function storedChunks(g: SelfGraph, sv: string): Promise<Record<string, unknown>[]> {
  const rows = await g.store.childNodes(g.namespace, "SourceVersion", sv, "HAS_CHUNK", "Chunk");
  return rows.sort((a, b) => Number(a.index) - Number(b.index));
}

beforeAll(async () => {
  await loadTokenizer();
  buildCli();
});
afterAll(close);

it("repeats table labels in retrieved markdown continuations", async () => {
  const header = "| Region | FY2024 | FY2023 |\n|---|---|---|\n";
  const table =
    header + Array.from({ length: 60 }, (_, i) => `| Unit ${i} | 42 | 31 |\n`).join("") + "| Aurora | 917 | 608 |";
  const g = graph();
  const { source_version: sv } = await g.insert.text(table, { source_id: "sales", chunking: "markdown", facts: {} });
  const chunks = chunkMarkdown(table);
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks.every((c) => c.text.startsWith(`${header}| `))).toBe(true);
  const result = await g.retrieve("Aurora", { numbered: true, budget_tokens: 4096 });
  const passage = result.evidence?.find((e) => e.text.includes("Aurora"));
  expect(passage?.id).toBe(`${sv}:chunk:${chunks.at(-1)!.index}`);
  expect(passage?.text.startsWith(header)).toBe(true);
});

it("markdown table scan stays linear on long tab runs", () => {
  setTokenizer(null);
  try {
    const tabs = "\t".repeat(50_000);
    const header = "| a | b |\n|---|---|\n";
    const rows = Array.from({ length: 60 }, (_, i) => `| ${i} | ${i * 7} |\n`).join("");
    const doc = `#${tabs}Sales\n${header}${rows}| big |${tabs}x |\n#${tabs}|\n`;
    const began = performance.now();
    const chunks = chunkMarkdown(doc, { max_tokens: 64, overlap_tokens: 0 });
    expect(performance.now() - began).toBeLessThan(5000);
    expect(chunks.find((c) => c.text.includes("| 59 | 413 |"))?.text.startsWith(header)).toBe(true);
    const cps = Array.from(doc);
    for (const c of chunks) expect(c.text.includes(cps.slice(c.start_offset, c.end_offset).join(""))).toBe(true);
  } finally {
    setTokenizer(getEncoding("cl100k_base"));
  }
});

it.each([false, true])("keeps table headers local and bounded (fallback %s)", (fallback) => {
  if (fallback) setTokenizer(null);
  try {
    const a = "| West \\| East | Sales |\n|:---|---:|\n";
    const b = "Place | Costs\n--- | ---\n";
    const small = a + "| Paris | 2 |\n";
    expect(chunkMarkdown(small).map((c) => c.text)).toEqual([small]);
    const text = "# Sales 🚀\n" + a + "| Paris | 2 |\n".repeat(40) + "\n" + b + "Rome | 3\n".repeat(40);
    const chunks = chunkMarkdown(text, { max_tokens: 48, overlap_tokens: 0 });
    expect(chunks.every((c) => countTokens(c.text) <= 48)).toBe(true);
    for (const [name, header] of [
      ["Paris", a],
      ["Rome", b],
    ] as const) {
      const pieces = chunks.filter((c) => c.text.includes(name));
      expect(pieces.length).toBeGreaterThan(1);
      expect(pieces.every((c) => c.text.startsWith(header) && c.section === "Sales 🚀")).toBe(true);
      for (const c of pieces.slice(1))
        expect(c.text).toBe(header + Array.from(text).slice(c.start_offset, c.end_offset).join(""));
    }
    const wide = "A | B\r\n---|---\r\n" + "A | 💵\r\n".repeat(10);
    expect(chunkMarkdown(wide, { max_tokens: 8 }).every((c) => countTokens(c.text) <= 8)).toBe(true);
    const fenced = "~~~md\n" + small.repeat(8) + "~~~";
    for (const [doc, size] of [
      [fenced, 48],
      [small, 2],
    ] as const) {
      const parts = chunkMarkdown(doc, { max_tokens: size, overlap_tokens: 0 });
      expect(
        parts.every((c) => c.text === doc.slice(c.start_offset, c.end_offset) && countTokens(c.text) <= size),
      ).toBe(true);
    }
  } finally {
    setTokenizer(getEncoding("cl100k_base"));
  }
});

it("chunkMarkdown splits on headings outside fences and keeps each section", () => {
  const chunks = chunkMarkdown(DOC);
  expect(chunks.map((c) => [c.index, c.section])).toEqual(SECTIONS.map((s, i) => [i, s]));
  const cps = Array.from(DOC);
  for (const c of chunks) expect(cps.slice(c.start_offset, c.end_offset).join("")).toBe(c.text);
  expect(chunks[1]?.text.endsWith("```sh\n# not a heading\n```\n")).toBe(true);
  const small = chunkMarkdown(DOC, { max_tokens: 4, overlap_tokens: 1 });
  expect(small.length).toBeGreaterThan(chunks.length);
  for (const section of SECTIONS) {
    const own = chunks.filter((c) => c.section === section);
    const start = Math.min(...own.map((c) => c.start_offset));
    const end = Math.max(...own.map((c) => c.end_offset));
    for (const c of small.filter((s) => s.section === section)) {
      expect(c.start_offset >= start && c.end_offset <= end).toBe(true);
    }
  }
  expect(chunkText(DOC)[0]?.section).toBeUndefined();
  expect(chunkMarkdown("  \n")).toEqual([]);
  expect(() => chunkMarkdown("", { max_tokens: 0 })).toThrow("max_tokens must be at least 1");
});

it("markdown chunking stores sections and shows them above passages", async () => {
  const g = graph();
  const plain = await g.insert.text(DOC, { source_id: "plain" });
  expect((await storedChunks(g, plain.source_version!))[0]).not.toHaveProperty("section");
  const result = await g.insert.text(DOC, { source_id: "guide", chunking: "markdown" });
  const stored = await storedChunks(g, result.source_version!);
  expect(stored.map((c) => c.section)).toEqual(SECTIONS);
  expect(stored[2]?.id).toBe(`${result.source_version}:chunk:2`);
  const lines = (await g.retrieve("Ann widget install")).context.split("\n");
  const at = lines.indexOf("SOURCE | [section: Guide > Install]");
  expect(lines.slice(at + 1, at + 3)).toEqual(["SOURCE | ## Install", "SOURCE | Ann installs the Widget."]);
});

it("numbered retrieve numbers the section line with its passage", async () => {
  const g = graph();
  const sv = (await g.insert.text(DOC, { source_id: "guide", chunking: "markdown" })).source_version;
  const plain = await g.retrieve("Ann widget install");
  const result = await g.retrieve("Ann widget install", { numbered: true });
  const install = result.evidence?.find((r) => r.id === `${sv}:chunk:2`);
  expect(install?.kind).toBe("passage");
  expect(install?.text).toBe("[section: Guide > Install]\n## Install\nAnn installs the Widget.");
  const n = install?.n;
  const lines = result.context.split("\n");
  const at = lines.indexOf(`SOURCE #${n} | [section: Guide > Install]`);
  expect(lines.slice(at + 1, at + 3)).toEqual([`SOURCE #${n} | ## Install`, `SOURCE #${n} | Ann installs the Widget.`]);
  expect(plain.context).toBe(lines.map((line) => line.replace(/ #[0-9]+ \| /, " | ")).join("\n"));
  expect(new Set(lines.map((line) => line.split(" | ", 1)[0])).size).toBe(result.evidence?.length);
  expect((await g.checkCitations(`Ann installs the Widget [${n}].`, result)).ok).toBe(true);
});

it("markdown chunking reaches the LLM, sync, the CLI, and MCP", async () => {
  const calls: string[] = [];
  const llm: LLMClient = {
    async generate({ output }) {
      const fields = (output as unknown as { shape: Record<string, unknown> }).shape;
      if ("entities" in fields) calls.push("entities");
      const reply =
        "entities" in fields
          ? { entities: ["Ann", "Acme"].map((name) => ({ type: "T", name, aliases: [] })) }
          : "relations" in fields
            ? { relations: [{ from_name: "Ann", type: "WORKS_AT", to_name: "Acme", properties: {}, event_time: null }] }
            : "preferences" in fields
              ? { preferences: [] }
              : { decisions: [] };
      return reply as never;
    },
  };
  const g = graph({ llm, extraction: "llm" });
  const result = await g.insert.text(DOC, { source_id: "guide", chunking: "markdown" });
  expect(calls).toHaveLength(5);
  const ids = new Set((await storedChunks(g, result.source_version!)).map((c) => c.id));
  const cited = (await g.relations.evidence(result.relations[0]!.id)).items.map((e) => e.chunk_id);
  expect(cited.length > 0 && cited.every((id) => ids.has(id))).toBe(true);
  const synced = await g.insert.sync({ other: DOC }, { chunking: "markdown" });
  expect((await storedChunks(g, synced.sources[0]!.source_version!))[4]?.section).toBe("Other");
  for (const call of [
    () => g.insert.text(DOC, { chunking: "words" as Chunking }),
    () => g.insert.sync({}, { chunking: "words" as Chunking }),
  ]) {
    const error = await call().catch((exc: unknown) => exc);
    expect(error).toBeInstanceOf(ValidationError);
    expect(error).toMatchObject({
      message: "chunking must be one of tokens, markdown, got 'words'",
      code: "invalid_argument",
      field: "chunking",
    });
  }

  const kuzu = ["--store", "kuzu", "--uri", join(tempDir("sg-md-cli-"), "cli.kuzu")];
  const inserted = runCli([...kuzu, "insert", "text", DOC, "--source-id", "cli", "--chunking", "markdown"]);
  expect(inserted.code, inserted.err).toBe(0);
  const viaCli = runCli([...kuzu, "retrieve", "Ann", "widget", "install"]).out as { context: string };
  expect(viaCli.context).toContain("SOURCE | [section: Guide > Install]\nSOURCE | ## Install");
  const bad = runCli([...kuzu, "sync", ".", "--chunking", "words"]);
  expect(bad.code).toBe(2);
  expect(bad.err).toContain("--chunking got 'words'; choose from tokens, markdown");
  expect(bad.err).toContain("field: chunking");

  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri: tempKuzu("sg-md-mcp-"), namespace: uniqueNs("md") });
  expect((await callTool("insert_text", { text: DOC, source_id: "mcp", chunking: "markdown" })).isError).toBe(false);
  const viaMcp = (await callTool("retrieve", { query: "Ann widget install" })).result as { context: string };
  expect(viaMcp.context).toContain("SOURCE | [section: Guide > Install]\nSOURCE | ## Install");
  const root = realpathSync(tempDir("sg-md-sync-"));
  mkdirSync(join(root, "notes"));
  writeFileSync(join(root, "notes", "guide.md"), DOC);
  expect((await callTool("use_namespace", { namespace: uniqueNs("md_sync") })).isError).toBe(false);
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
  try {
    expect((await callTool("sync_folder", { directory: "notes", chunking: "markdown" })).isError).toBe(false);
    const viaSync = (await callTool("retrieve", { query: "Ann widget install", numbered: true })).result as {
      context: string;
    };
    expect(viaSync.context).toMatch(/^SOURCE #[0-9]+ \| \[section: Guide > Install\]$/m);
  } finally {
    cwd.mockRestore();
  }
});
it.each([false, true])("markdown keeps fitting blocks whole with fallback %s", (fallback) => {
  if (fallback) setTokenizer(null);
  try {
    const blocks = [
      "Paragraph words. ".repeat(12) + "\n\n",
      "```txt\n" + "sample line\n".repeat(10) + "```\n\n",
      "- first item with detail\n  continuation\n".repeat(6) + "\n",
      "| Name | Value |\n| --- | --- |\n" + "| row | value |\n".repeat(10) + "\n",
    ];
    for (const block of blocks) {
      const text = "# Guide\n" + block.repeat(4);
      const size = countTokens(block) * 2;
      const chunks = chunkMarkdown(text, { max_tokens: size, overlap_tokens: 0 });
      const boundaries = new Set([1, 2, 3, 4].map((i) => "# Guide\n".length + block.length * i));
      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks.every((c) => boundaries.has(c.end_offset))).toBe(true);
      expect(chunks.every((c) => countTokens(c.text) <= size)).toBe(true);
      expect(
        chunks
          .map((c) => c.text)
          .join("")
          .split(/\s+/)
          .filter(Boolean),
      ).toEqual(text.split(/\s+/).filter(Boolean));
    }
  } finally {
    setTokenizer(getEncoding("cl100k_base"));
  }
});

it.each([false, true])("markdown balances tiny tails and bounds long sections with fallback %s", (fallback) => {
  if (fallback) setTokenizer(null);
  try {
    const text = "# Guide\n" + "word ".repeat(130);
    const chunks = chunkMarkdown(text, { max_tokens: 128, overlap_tokens: 0 });
    expect(chunks).toHaveLength(2);
    expect(chunks.every((c) => countTokens(c.text) >= 40 && countTokens(c.text) <= 128)).toBe(true);
    expect(
      chunks
        .map((c) => c.text)
        .join("")
        .split(/\s+/)
        .filter(Boolean),
    ).toEqual(text.split(/\s+/).filter(Boolean));
    const long = "# Guide\n" + "- item with detail\n".repeat(200);
    const many = chunkMarkdown(long, { max_tokens: 64, overlap_tokens: 0 });
    expect(many.every((c) => c.text.endsWith("\n") && countTokens(c.text) <= 64)).toBe(true);
    expect(
      many
        .map((c) => c.text)
        .join("")
        .split(/\s+/)
        .filter(Boolean),
    ).toEqual(long.split(/\s+/).filter(Boolean));
    for (const unit of ["rocket \u{1f680} ", "漢字。", "x".repeat(100), "| row | value |\n"]) {
      const text = `# Guide\n${unit.repeat(20)}`;
      const cps = Array.from(text);
      for (const size of [1, 4, 16]) {
        const chunks = chunkMarkdown(text, { max_tokens: size });
        for (const c of chunks) {
          expect(cps.slice(c.start_offset, c.end_offset).join("")).toBe(c.text);
          expect(countTokens(c.text) <= size || Array.from(c.text).length === 1).toBe(true);
        }
        expect(
          cps.every((char, i) => /\s/.test(char) || chunks.some((c) => c.start_offset <= i && i < c.end_offset)),
        ).toBe(true);
      }
    }
  } finally {
    setTokenizer(getEncoding("cl100k_base"));
  }
});

it.each([false, true])("markdown zero overlap preserves every character with fallback %s", (fallback) => {
  if (fallback) setTokenizer(null);
  try {
    const doc = "```python\ndef f():\n" + "    print(1)\n".repeat(25) + "```\n";
    const chunks = chunkMarkdown(doc, { max_tokens: 32, overlap_tokens: 0 });
    expect(chunks.map((c) => c.text).join("")).toBe(doc);
    const cps = Array.from(doc);
    for (const c of chunks) expect(cps.slice(c.start_offset, c.end_offset).join("")).toBe(c.text);
  } finally {
    setTokenizer(getEncoding("cl100k_base"));
  }
});

it("reads a backtick fence line with a later backtick as text", () => {
  const cases: Array<[string, string[]]> = [
    ["```npm install``` installs it.", ["Setup", "Pricing"]],
    ["  ````a``b````", ["Setup", "Pricing"]],
    ["``` a`", ["Setup", "Pricing"]],
    ["```sh title", ["Setup"]],
    ["~~~ a`b", ["Setup"]],
  ];
  const sections = (line: string) =>
    chunkMarkdown(`# Setup\nRun this:\n${line}\n\n# Pricing\nThe plan costs $5.\n`).map((c) => c.section);
  expect(cases.map(([line]) => [line, sections(line)])).toEqual(cases);
});

it("markdown section drops the inline markup of its headings", () => {
  const text = "# **Setup** [guide](https://x.y/a) `cli`\n## _Run_ `__init__` on snake_case\nAnn runs Postgres.\n";
  expect(chunkMarkdown(text).map((c) => c.section)).toEqual(["Setup guide cli > Run __init__ on snake_case"]);
  const wrapped =
    "# [`run_it`](https://x.y/a) and **the `*cli*` tool** at [docs](https://x.y/`b`) \x000\x00\nAnn runs it.\n";
  expect(chunkMarkdown(wrapped).map((c) => c.section)).toEqual(["run_it and the *cli* tool at docs \x000\x00"]);
});

it("markdown keeps a fenced block whole when its edge fits the budget", () => {
  setTokenizer(null);
  try {
    const doc = "```txt\n" + "sample line\n".repeat(15) + "```\n\n" + "word ".repeat(20);
    const block = "```txt\n" + "sample line\n".repeat(15) + "```\n";
    const chunks = chunkMarkdown(doc, { max_tokens: 64, overlap_tokens: 0 });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.some((c) => c.text.includes(block))).toBe(true);
    const close = doc.indexOf(block) + block.length;
    expect(chunks.some((c) => c.start_offset < close && close < c.end_offset)).toBe(false);
    expect(chunks.map((c) => c.text).join("")).toBe(doc);
  } finally {
    setTokenizer(getEncoding("cl100k_base"));
  }
});

it("markdown keeps a list item whole when its edge fits the budget", () => {
  setTokenizer(null);
  try {
    const doc = "- item\n" + "  detail\n".repeat(21) + "- two\n" + "  tail line\n".repeat(9);
    const item = "- item\n" + "  detail\n".repeat(21);
    const chunks = chunkMarkdown(doc, { max_tokens: 64, overlap_tokens: 0 });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.some((c) => c.text.includes(item))).toBe(true);
    expect(chunks.some((c) => c.start_offset < item.length && item.length < c.end_offset)).toBe(false);
    expect(chunks.map((c) => c.text).join("")).toBe(doc);
  } finally {
    setTokenizer(getEncoding("cl100k_base"));
  }
});

it("markdown overlap starts never land inside a fenced block", () => {
  setTokenizer(null);
  try {
    const doc = ("```txt\n" + "sample line\n".repeat(10) + "```\n\n").repeat(4);
    const chunks = chunkMarkdown(doc, { max_tokens: 64 });
    const cps = Array.from(doc);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.text.startsWith("```txt"))).toBe(true);
    for (const c of chunks) expect(cps.slice(c.start_offset, c.end_offset).join("")).toBe(c.text);
  } finally {
    setTokenizer(getEncoding("cl100k_base"));
  }
});

it("markdown front matter does not pollute nested breadcrumbs", () => {
  const text = "---\r\n# metadata\r\ntitle: Guide\r\n---\r\nIntro\r\n# Root\n## Empty\n#### Deep\nbody\n## Peer\nlast";
  const chunks = chunkMarkdown(text);
  expect(chunks.map((c) => c.section)).toEqual(["", "Root > Empty > Deep", "Root > Peer"]);
  expect(chunks[0]?.text.startsWith("---\r\n# metadata")).toBe(true);
  expect(chunks[1]?.text).toBe("#### Deep\nbody\n");
  for (const c of chunks) expect(Array.from(text).slice(c.start_offset, c.end_offset).join("")).toBe(c.text);
});
