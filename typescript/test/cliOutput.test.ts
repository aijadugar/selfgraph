import { join } from "node:path";

import { describe, expect, it } from "vitest";
import { ValidationError } from "../src/errors.js";
import { colorOn, outputMode, summary } from "../src/output.js";
import { cliError, runCli, tempDir } from "./helpers.js";

const sqlite = process.getBuiltinModule?.("node:sqlite");
const ANN = { id: "person:ann", type: "Person", name: "Ann", created_at: "T2", updated_at: "T2" };
const BOB = { ...ANN, id: "person:bob", name: "Bob", created_at: "T1" };
const CY = { ...ANN, id: "person:cy", name: "Cy", created_at: "T1", updated_at: "T1" };
const KNOWS = {
  id: "relation:1",
  from_entity: "person:ann",
  to_entity: "person:bob",
  type: "KNOWS",
  created_at: "T2",
  revision: 2,
  is_current: false,
};
const SEARCH = {
  query: "Ann",
  reason: null,
  tiers: { seeds: "bm25", rerank: "off" },
  hits: [
    { kind: "entity", id: "person:ann", score: 1.2876, matched: ["ann", "annie"], entity: ANN },
    { kind: "passage", id: "passage:1", score: 0.0625, matched: [], passage: { source_id: "notes.md" } },
  ],
};
const INSERT = {
  source_id: "s1",
  source_version: "sv:1",
  created_at: "T2",
  entities: [ANN, BOB, CY],
  relations: [KNOWS],
  preferences: [],
  decisions: [],
  warnings: [{ code: "basic_extraction", message: "no LLM" }],
  tiers: {},
  source_diff: { added: [], kept: [], retired: ["relation:0"] },
};
const SYNC = {
  sources: [
    {
      source_id: "a.md",
      status: "added",
      source_diff: { added: ["r1"], kept: [], retired: [] },
      counts: { source_diff: { added: 120, kept: 0, retired: 0 } },
    },
    { source_id: "b.md", status: "failed", source_diff: null },
    { source_id: "c.md", status: "unchanged", source_diff: null },
  ],
  warnings: [],
};
const CODE = {
  files: [
    { path: "a.py", status: "updated", source_diff: { added: ["x"], kept: ["y", "z"], retired: [] } },
    { path: "b.py", status: "unchanged", source_diff: null },
  ],
  totals: { files: { updated: 1, unchanged: 1 }, skipped: 2, entities: 5, relations: 1, retired: 0 },
};
const NOT_READY = {
  ready: false,
  reachable: true,
  store: "SQLiteStore",
  namespace: "empty",
  error: null,
  counts: { entities: 0, relations: 0 },
  lint: [{ code: "orphan_entity", count: 2, sample: [] }],
};
const UNREACHABLE = {
  ...NOT_READY,
  reachable: false,
  error: "connection refused",
  error_code: "store_unreachable",
  counts: null,
  lint: [],
};
const PAGE = { items: [ANN, KNOWS], next_cursor: "c1" };
const PREF = { id: "preference:1", subject_entity: "person:ann", key: "editor", value_entity: "tool:x" };
const SOURCE = {
  id: "source:s1",
  source_id: "s1",
  source_version: "sv:1",
  created_at: "T2",
  retired_at: null,
  entities: 2,
  relations: 1,
  preferences: 0,
  decisions: 0,
  versions: [],
};
const DROPPED = {
  namespace: "default",
  dry_run: false,
  entities: 2,
  relations: 1,
  sources: 1,
  source_versions: 1,
};
const DOCTOR = {
  ok: false,
  checks: [
    { name: "settings", status: "ok", detail: "every setting is valid", fix: null },
    { name: "store", status: "fail", detail: "refused", fix: "start it" },
  ],
};
const DELETED = { deleted_entities: 1, deleted_relation_versions: 0, warnings: [] };

describe("CLI text output", () => {
  it.each([
    [SEARCH, {}, "entity   person:ann  1.288  ann, annie\npassage  notes.md  0.063\n2 hits"],
    [SEARCH, { quiet: true }, "person:ann\npassage:1"],
    [
      SEARCH,
      { verbose: 1 },
      "entity   person:ann  1.288  ann, annie\npassage  notes.md  0.063\n2 hits\ntiers: rerank=off, seeds=bm25",
    ],
    [
      INSERT,
      {},
      "source s1 (sv:1)\nentities: 1 created, 1 updated, 1 unchanged\nrelations: 1 updated\nretired: 1 relation",
    ],
    [INSERT, { quiet: true }, "person:ann\nperson:bob\nperson:cy\nrelation:1"],
    [SYNC, {}, "added a.md (120 added, 0 kept, 0 retired)\nfailed b.md\n3 sources: 1 added, 1 failed, 1 unchanged"],
    [SYNC, { quiet: true }, "a.md\nb.md"],
    [
      CODE,
      {},
      "updated a.py (1 added, 2 kept, 0 retired)\n2 files: 1 updated, 1 unchanged, 2 skipped; 5 entities, 1 relation",
    ],
    [NOT_READY, {}, "not ready: namespace empty on SQLiteStore holds no entities\nlint orphan_entity: 2"],
    [UNREACHABLE, { quiet: true }, "not ready: the store is unreachable: connection refused"],
    [PAGE, {}, "person:ann  Ann  (Person)\nrelation:1  person:ann -[KNOWS]-> person:bob  (retired)\nnext cursor: c1"],
    [PAGE, { quiet: true }, "person:ann\nrelation:1"],
    [{ items: [], next_cursor: null }, {}, "0 items"],
    [{ ...INSERT, warnings: [] }, { verbose: 1, quiet: true }, "person:ann\nperson:bob\nperson:cy\nrelation:1"],
    [{ active: "default", namespaces: [] }, {}, null],
    [[], {}, null],
    [PREF, {}, null],
    [PREF, { quiet: true }, "preference:1"],
    [{ items: [PREF], next_cursor: null }, { quiet: true }, "preference:1"],
    [DELETED, { quiet: true }, ""],
    [SOURCE, {}, null],
    [SOURCE, { quiet: true }, "source:s1"],
    [DOCTOR, {}, "ok    settings: every setting is valid\nfail  store: refused\n      fix: start it"],
    [DOCTOR, { quiet: true }, "fail  store: refused\n      fix: start it"],
    [DROPPED, {}, null],
    [DROPPED, { quiet: true }, ""],
  ])("summarizes %j like the Python CLI", (data, options, expected) => {
    expect(summary(data, options)).toBe(expected);
  });

  it("adds warnings when verbose and colors statuses on request", () => {
    expect(summary(INSERT, { verbose: 1 })).toMatch(/\nwarning: basic_extraction: no LLM$/);
    expect(summary(SYNC, { color: true })?.startsWith("\x1b[32madded\x1b[0m a.md (120 added")).toBe(true);
  });

  it.each([
    [undefined, undefined, true, "text"],
    [undefined, undefined, false, "json"],
    [undefined, "text", false, "text"],
    ["json", "text", true, "json"],
  ] as const)("resolves --output %s with SELFGRAPH_OUTPUT %s and tty %s", (flag, env, tty, expected) => {
    expect(outputMode(flag, env, tty)).toBe(expected);
  });

  it.each([
    ["never", { FORCE_COLOR: "1" }, true, false],
    ["always", { NO_COLOR: "1" }, false, true],
    [undefined, { NO_COLOR: "1", FORCE_COLOR: "1" }, true, false],
    [undefined, { FORCE_COLOR: "1" }, false, true],
    [undefined, { FORCE_COLOR: "0" }, true, false],
    [undefined, { NO_COLOR: "" }, true, true],
    [undefined, {}, false, false],
    [undefined, { TERM: "dumb" }, true, false],
    [undefined, { TERM: "dumb", FORCE_COLOR: "1" }, true, true],
    ["always", { TERM: "dumb" }, true, true],
  ] as const)("colors with --color %s and env %j on a tty %s", (flag, env, tty, expected) => {
    expect(colorOn(flag, env, tty)).toBe(expected);
  });

  it("prints text summaries, quiet ids, and colored errors from the built CLI", () => {
    const store = ["--store", "kuzu", "--uri", join(tempDir("sg-cli-output-"), "g.kuzu")];
    const env = { SELFGRAPH_OUTPUT: undefined, NO_COLOR: undefined, SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined };
    const cli = (args: string[], extra: Record<string, string | undefined> = {}) =>
      runCli([...store, ...args], { env: { ...env, ...extra } });
    const create = cli(["-q", "--output", "text", "entity", "create", "--name", "Ann", "--type", "Person"]);
    expect([create.code, create.out, create.err]).toEqual([0, "person:ann\n", ""]);
    const lines = (cli(["search", "Ann", "--output", "text", "-v"]).out as string).split("\n");
    expect(lines[0]).toMatch(/^entity {3}person:ann {2}/);
    expect(lines.slice(1, 3)).toEqual(["1 hit", "tiers: rerank=off, seeds=bm25"]);
    expect([lines[3]!.startsWith("took "), lines.length]).toEqual([true, 5]);
    expect((cli(["search", "Ann"]).out as { hits: { id: string }[] }).hits[0]!.id).toBe("person:ann");
    expect(cli(["entity", "list"], { SELFGRAPH_OUTPUT: "text" }).out).toBe("person:ann  Ann  (Person)\n");
    const bad = cli(["search", "Ann"], { SELFGRAPH_OUTPUT: "pretty" });
    const message = "output must be one of auto, json, text, got 'pretty' (from SELFGRAPH_OUTPUT)";
    expect([bad.code, bad.err]).toEqual([2, cliError("invalid_setting", message, "selfgraph search", "output")]);
    expect(() => outputMode(undefined, "pretty", true)).toThrow(ValidationError);
    const colored = cli(["entity", "get", "nope", "--color", "always"]);
    expect(colored.code).toBe(2);
    expect(colored.err.startsWith("\x1b[1;31merror[invalid_argument]\x1b[0m: entity id must be")).toBe(true);
  });

  it.skipIf(sqlite === undefined)("prints JSON in text mode for a source and a dropped namespace", () => {
    const store = ["--store", "sqlite", "--uri", join(tempDir("sg-cli-output-"), "g.sqlite")];
    const cli = (args: string[]) => runCli([...store, ...args]);
    const insert = () => expect(cli(["upsert", "text", "Ada works at Acme.", "--source-id", "s1"]).code).toBe(0);
    insert();
    for (const args of [
      ["source", "get", "s1"],
      ["drop-namespace", "--dry-run"],
      ["drop-namespace", "--yes"],
    ]) {
      const json = cli(["--output", "json", ...args]);
      if (args[1] === "--yes") insert();
      const text = cli(["--output", "text", ...args]);
      expect([json.code, text.code, text.out]).toEqual([0, 0, json.out]);
    }
  });

  it.each([
    [["--color", "never", "search"], { FORCE_COLOR: "1" }, false],
    [["search", "--color=always"], { NO_COLOR: "1" }, true],
    [["--color", "always", "search", "--bogus"], {}, true],
    [["--color", "always", "--output", "pretty", "search", "Ann"], {}, true],
    [["--", "--color", "always"], {}, false],
  ])("honours --color for an error in the command line %j", (args, env, colored) => {
    const run = runCli(args, { env: { NO_COLOR: undefined, FORCE_COLOR: undefined, ...env } });
    expect([run.code, run.err.startsWith(colored ? "\x1b[1;31merror[" : "error[")]).toEqual([2, true]);
  });
});
