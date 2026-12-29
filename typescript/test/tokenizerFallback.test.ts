import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { getEncoding } from "js-tiktoken";
import { beforeAll, expect, it } from "vitest";
import { loadTokenizer } from "../src/chunking.js";
import { buildCli, CLI, tempDir } from "./helpers.js";

const WARNING =
  "selfgraph: js-tiktoken is not installed; token counts and chunks fall back to a length estimate that differs from tiktoken; install js-tiktoken for exact counts";

beforeAll(buildCli);

it("warns once and reports an estimate when js-tiktoken is missing", () => {
  const hooks = pathToFileURL(join(import.meta.dirname, "fixtures/missingPackage.mjs")).href;
  const index = pathToFileURL(join(import.meta.dirname, "../dist/index.js")).href;
  const script = `const { loadTokenizer } = await import(${JSON.stringify(index)});
const first = await loadTokenizer();
await loadTokenizer();
console.log(JSON.stringify([first.exact, first.countTokens("abcdefgh")]));`;
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...process.env, NODE_OPTIONS: `--import ${hooks}`, SG_MISSING_PACKAGE: "js-tiktoken" },
  });
  expect([res.stdout.trim(), res.stderr.trim()]).toEqual(["[false,2]", WARNING]);
});

it("reports exact counts when js-tiktoken loads", async () => {
  expect((await loadTokenizer()).exact).toBe(true);
});

it("prints the missing js-tiktoken warning in the CLI only with -v", () => {
  const hooks = pathToFileURL(join(import.meta.dirname, "fixtures/missingPackage.mjs")).href;
  const file = join(tempDir("sg-tokenizer-cli-"), "graph.kuzu");
  const run = (...flags: string[]) =>
    spawnSync(
      process.execPath,
      [CLI, "--store", "kuzu", "--uri", file, ...flags, "upsert", "text", "Ada works at Acme.", "--force"],
      {
        encoding: "utf8",
        env: { ...process.env, NODE_OPTIONS: `--import ${hooks}`, SG_MISSING_PACKAGE: "js-tiktoken" },
      },
    ).stderr;
  expect(run()).not.toContain(WARNING);
  expect(run("-v")).toContain(WARNING);
});

it("counts a long unbroken word as js-tiktoken does, without quadratic time", async () => {
  const { countTokens } = await loadTokenizer();
  const reference = getEncoding("cl100k_base");
  const words = ["a", "ab", "aB3", "=-", " \n", "中文", "é🚀", "\ud800x"].map((part) => part.repeat(150));
  const mixed = Array.from({ length: 400 }, (_, i) => String.fromCharCode(97 + ((i * i * 7 + i) % 26))).join("");
  for (const text of ["", "It's 3.14 <|endoftext|>\r\n", mixed, ...words]) {
    expect([text, countTokens(text)]).toEqual([text, reference.encode(text, [], []).length]);
  }
  const began = performance.now();
  expect(countTokens("a".repeat(8000))).toBe(1000);
  expect(performance.now() - began).toBeLessThan(2000);
}, 60_000);
