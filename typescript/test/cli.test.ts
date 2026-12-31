import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { devNull, homedir } from "node:os";
import { join } from "node:path";
import type { Command } from "commander";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { buildParser, jsonlBatches, main } from "../src/cli.js";
import { buildGraph, SelfGraph } from "../src/client.js";
import { surfaceHint, ValidationError, WARNING_HINTS } from "../src/errors.js";
import { setLogger } from "../src/internal/log.js";
import { pyRepr } from "../src/internal/py.js";
import { checkLlmConfig } from "../src/llm/index.js";
import type { Page } from "../src/models.js";
import { summary } from "../src/output.js";
import {
  bindParams,
  buildLlm,
  buildStore,
  checkSettings,
  DEFAULT_SETTINGS,
  type GraphSettings,
  parseTime,
  settingsFromEnv,
  storeKind,
  version,
} from "../src/runtime.js";
import { databasePath, KuzuStore } from "../src/stores/kuzu.js";
import {
  A_KNOWS_B,
  ANN_AT_ACME,
  buildCli,
  CLI,
  captureWarnings,
  cliError,
  runCli,
  SINGLE_EMPLOYER,
  tempDir,
} from "./helpers.js";

const dir = tempDir("sg-cli-");

const sha256 = (content: string | Buffer) => createHash("sha256").update(content).digest("hex");

const ENV = { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined, SELFGRAPH_NAMESPACE: "default" };

function cli(args: string[], options: { input?: string; env?: Record<string, string | undefined> } = {}) {
  return runCli(args, { ...options, env: { ...ENV, ...options.env } });
}

beforeAll(buildCli);

describe("built CLI against Kuzu", () => {
  it("warns that mcp --host and --port need the http transport", () => {
    const done = cli(["--store", "kuzu", "--uri", join(dir, "mcp-warn.kuzu"), "mcp", "--port", "9999"], { input: "" });
    expect(done.err).toContain("warning: --port is ignored without --transport http\n");
  });

  it.skipIf(!existsSync("/dev/full"))("ends with one error line when stdout cannot be written", () => {
    const full = openSync("/dev/full", "w");
    try {
      const done = spawnSync(process.execPath, [CLI, "version"], { stdio: ["ignore", full, "pipe"], encoding: "utf8" });
      expect([done.status, done.stderr]).toEqual([1, "error: cannot write the output to stdout (ENOSPC)\n"]);
    } finally {
      closeSync(full);
    }
  });

  it.each([
    ["--store", "bogus", "entity", "list"],
    ["--store", "kuzu", "--uri", ":memory:", "entity", "list", "--limit", "x"],
    ["--store", "kuzu", "--uri", ":memory:", "retrieve", "Ada", "--k", "1.5"],
    ["--store", "kuzu", "--uri", ":memory:", "diff", "--since", "nope"],
    ["--store", "kuzu", "--uri", ":memory:", "preference", "create", "--stance", "bogus"],
  ])("reports a coded error for %j", (...args) => {
    const result = cli(args as string[]);
    expect(result.code).toBe(2);
    expect(result.err).toMatch(/^error\[(invalid_argument|invalid_setting)\]: /);
    expect(result.err).toContain("field: ");
    expect(result.err).not.toContain("Usage:");
  });

  it("prints a dropped basic extraction item once", () => {
    const text = "The United States Department Of Health And Human Services Office sent Ann a letter.";
    const result = cli(["--store", "kuzu", "--uri", join(dir, "dropped.kuzu"), "insert", "text", text]);
    expect(result.code).toBe(0);
    expect(result.err.split("extraction_partial_failure: dropped an extracted entity")).toHaveLength(2);
  });

  const kuzu = ["--store", "kuzu", "--uri", join(dir, "cli.kuzu")];
  const seed = (ns: string[], ...names: string[]) => {
    for (const name of names) cli([...kuzu, ...ns, "entity", "create", "--name", name, "--type", "T"]);
  };

  it("lists passage sources on stderr with --context-only", () => {
    const store = [...kuzu, "--namespace", "billing"];
    const files = {
      "billing.md": "The billing service moved to Postgres in May.",
      "infra.md": "The billing service runs on Kubernetes in June.",
    };
    const notes = join(tempDir("sg-context-"), "notes");
    mkdirSync(notes);
    for (const [name, text] of Object.entries(files)) writeFileSync(join(notes, name), text);
    expect(cli([...store, "sync", notes]).code).toBe(0);
    const query = [...store, "retrieve", "billing service", "--context-only"];
    const { out, err } = cli(query);
    const lines = String(out).trimEnd().split("\n");
    expect(lines).toHaveLength(Object.keys(files).length);
    for (const [name, text] of Object.entries(files)) {
      const number = lines.indexOf(`SOURCE | ${text}`) + 1;
      expect(number).toBeGreaterThan(0);
      expect(err).toContain(`  #${number} 'notes/${name}'\n`);
    }
    expect(cli(["--quiet", ...query])).toEqual({ code: 0, out, err: "" });
  });

  it("names the namespace and the store in the retrieve note", () => {
    const path = join(dir, "empty-note.kuzu");
    const shown = cli(["--store", "kuzu", "--uri", path, "--namespace", "notes", "retrieve", "acme", "--context-only"]);
    const note = "note: retrieve found no context: empty_graph (namespace 'notes' in store kuzu at ";
    expect([shown.code, shown.err]).toEqual([0, expect.stringContaining(`${note}${pyRepr(path)})\n`)]);
  });

  it("lists, gets, retires, and erases a source with the source commands", () => {
    const ns = [...kuzu, "--namespace", "cli_sources"];
    const out = (...args: string[]) => cli([...ns, ...args]).out as Record<string, unknown>;
    for (const [source, name] of [
      ["crm", "Ann"],
      ["wiki", "Bob"],
    ]) {
      const input = JSON.stringify({ entities: [{ type: "Person", name }] });
      expect(cli([...ns, "insert", "facts", "-", "--source-id", source!], { input }).code).toBe(0);
    }
    const listed = () => (out("source", "list").items as Array<{ source_id: string }>).map((s) => s.source_id);
    expect(listed()).toEqual(["crm", "wiki"]);
    expect(out("source", "get", "crm").entities).toBe(1);
    expect(cli([...ns, "source", "get", "nope"]).err).toMatch(/^error\[not_found\]: Source 'nope' does not exist/);
    expect(cli([...ns, "source", "erase", "crm"]).err).toMatch(/^error\[invalid_argument\]: source erase needs --yes/);
    const plan = out("source", "erase", "crm", "--dry-run");
    expect([plan.dry_run, plan.erased, plan.deleted_entities]).toEqual([true, ["person:ann"], 0]);
    expect(out("source", "retire", "wiki", "--at", "2024-01-01").source_id).toBe("wiki");
    expect(out("source", "erase", "crm", "--yes").deleted_entities).toBe(1);
    expect(listed()).toEqual(["wiki"]);
  });

  it("lists the quotes that drifted from a file with source check", () => {
    const ns = [...kuzu, "--namespace", "cli_source_check"];
    const evidence = [{ source_id: "memo", quote: "at Acme", start_offset: 10, end_offset: 17 }];
    const works = { from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:acme", evidence };
    const entities = [
      { type: "Person", name: "Ann" },
      { type: "Company", name: "Acme" },
    ];
    const input = JSON.stringify({ entities, relations: [works] });
    expect(cli([...ns, "insert", "facts", "-"], { input }).code).toBe(0);
    const memo = join(dir, "memo.txt");
    writeFileSync(memo, "Now Ann works at Acme.");
    const out = cli([...ns, "source", "check", "memo", memo]).out as { intact: number; drifted: { status: string }[] };
    expect([out.intact, out.drifted.map((d) => d.status)]).toEqual([0, ["moved"]]);
  });

  it("reads one entity as of a time with entity get --as-of", () => {
    const ns = ["--namespace", "cli_point_as_of"];
    seed(ns, "A");
    const past = cli([...kuzu, ...ns, "entity", "get", "t:a", "--as-of", "2000-01-01"]);
    expect(past.code).toBe(1);
    expect(past.err).toContain("error[not_found]: Entity 't:a' does not exist");
    const now = new Date().toISOString();
    expect((cli([...kuzu, ...ns, "entity", "get", "t:a", "--known-at", now]).out as { id: string }).id).toBe("t:a");
  });

  it("merges two stored entities with entity merge", () => {
    const ns = ["--namespace", "cli_merge"];
    const facts = JSON.stringify({
      entities: [
        { type: "Company", name: "Acme" },
        { type: "Company", name: "Acme Widgets" },
      ],
    });
    expect(cli([...kuzu, ...ns, "insert", "facts", "-", "--resolver", "exact"], { input: facts }).code).toBe(0);
    const out = cli([...kuzu, ...ns, "entity", "merge", "company:acme", "company:acme-widgets"]).out as {
      merges: Array<{ reason: string }>;
      entities: Array<{ id: string }>;
    };
    expect([out.merges[0]!.reason, out.entities[0]!.id]).toEqual(["manual", "company:acme"]);
  });

  it("previews entity merge and entity retype with --dry-run and keeps a merge note and actor", () => {
    const ns = ["--namespace", "cli_merge_dry"];
    const facts = JSON.stringify({
      entities: [
        { type: "Company", name: "Acme" },
        { type: "Company", name: "Acme Widgets" },
      ],
    });
    expect(cli([...kuzu, ...ns, "insert", "facts", "-", "--resolver", "exact"], { input: facts }).code).toBe(0);
    const merge = [...kuzu, ...ns, "entity", "merge", "company:acme", "company:acme-widgets"];
    const plan = cli([...merge, "--dry-run"]).out as { merges: Array<{ id: string }> };
    const retype = cli([...kuzu, ...ns, "entity", "retype", "company:acme-widgets", "Firm", "--dry-run"]).out as {
      entity: { id: string };
      new_ids: Record<string, string>;
    };
    expect([retype.entity.id, retype.new_ids]).toEqual(["firm:acme-widgets", {}]);
    const done = cli([...merge, "--note", "dup", "--actor", "ops"]).out as {
      merges: Array<{ id: string; note: string; actor: string }>;
    };
    expect([done.merges[0]!.id, done.merges[0]!.note, done.merges[0]!.actor]).toEqual([
      plan.merges[0]!.id,
      "dup",
      "ops",
    ]);
  });

  it("lists the namespaces that hold data, with counts and the active one", () => {
    seed(["--namespace", "cli_ns_a"], "Ann", "Bob");
    seed(["--namespace", "cli_ns_b"], "Cy");
    const listed = cli([...kuzu, "--namespace", "cli_ns_new", "namespaces"]);
    expect(listed.code).toBe(0);
    const out = listed.out as { active: string; namespaces: { namespace: string }[] };
    expect(out.active).toBe("cli_ns_new");
    const none = { relation_history: 0, preferences: 0, preference_history: 0, decisions: 0, sources: 0, passages: 0 };
    expect(out.namespaces.filter((n) => n.namespace.startsWith("cli_ns_"))).toEqual([
      { namespace: "cli_ns_a", entities: 2, relations: 0, ...none },
      { namespace: "cli_ns_b", entities: 1, relations: 0, ...none },
    ]);
  });

  it("inserts facts with placeholders and lists them", () => {
    const ns = ["--namespace", "cli_placeholders"];
    const path = join(dir, "placeholders.json");
    writeFileSync(
      path,
      JSON.stringify({
        entities: [{ type: "Company", name: "Acme" }],
        relations: [{ from_entity: "person:jane-doe", type: "WORKS_AT", to_entity: "company:acme" }],
      }),
    );
    expect(cli([...kuzu, ...ns, "insert", "facts", path]).code).not.toBe(0);
    const inserted = cli([...kuzu, ...ns, "insert", "facts", path, "--placeholders"]);
    expect(inserted.code).toBe(0);
    expect(inserted.err).toContain("selfgraph: placeholder_created: entity 'person:jane-doe' is not in the graph yet");
    const listed = cli([...kuzu, ...ns, "entity", "list", "--placeholder"]);
    expect((listed.out as { items: { id: string; placeholder: boolean }[] }).items).toMatchObject([
      { id: "person:jane-doe", placeholder: true },
    ]);
    expect((cli([...kuzu, ...ns, "entity", "list"]).out as { items: unknown[] }).items).toHaveLength(2);
  });

  it("reads JSONL facts in batches", () => {
    const ns = [...kuzu, "--namespace", "cli_jsonl"];
    const path = join(dir, "facts.jsonl");
    const rel = { from_entity: "person:ann", type: "KNOWS", to_entity: "person:bob" };
    const rows = [
      { entities: [{ type: "Person", name: "Ann" }] },
      { entities: [{ type: "Person", name: "Bob" }] },
      { relations: [rel] },
    ];
    writeFileSync(path, `${JSON.stringify(rows[0])}\n${JSON.stringify(rows[1])}\n\n${JSON.stringify(rows[2])}\n`);
    const out = cli([...ns, "insert", "facts", path, "--jsonl", "--batch-size", "2", "--source-id", "crm"]);
    expect([out.code, (out.out as { status: string }).status]).toEqual([0, "created"]);
    const result = out.out as {
      entities: { id: string }[];
      relations: unknown[];
      outcomes: Record<string, Record<string, number>>;
    };
    expect(result.entities.map((e) => e.id)).toEqual(["person:ann", "person:bob"]);
    expect([result.relations.length, result.outcomes.entities!.created]).toEqual([1, 2]);
    expect(summary(result)).toContain("entities: 2 created\nrelations: 1 created");
    writeFileSync(path, JSON.stringify({ relations: [{ ...rel, to_entity: "person:zed" }] }));
    const failed = cli([...ns, "insert", "facts", path, "--jsonl"]);
    expect(failed.code).toBe(2);
    expect(failed.err).toContain(`no line of ${pyRepr(path)} was written`);
    expect(failed.err).toContain("unknown references");
    const names = ["Cy\u2028D", "Dee", "Eve"].map((name) => JSON.stringify({ entities: [{ type: "Person", name }] }));
    for (const bad of ["{nope", '{"entities": 1}', '{"entities": [{"type": 1}]}', '"\xff"']) {
      writeFileSync(path, Buffer.concat([Buffer.from([...names, ""].join("\n")), Buffer.from(bad, "latin1")]));
      const stopped = cli([...ns, "insert", "facts", path, "--jsonl", "--batch-size", "2"]);
      expect(stopped.code).toBe(2);
      expect(stopped.err).toContain(`lines 1-2 of ${pyRepr(path)} were written, but none after them`);
    }
    const both = cli([...ns, "insert", "facts", path, "--jsonl", "--replace-source", "--source-id", "s"]);
    expect(both.err).toContain("--replace-source cannot be used with --jsonl");
  });

  it.skipIf(process.platform !== "linux")("closes a JSONL file that a failed batch stops reading", async () => {
    const path = join(dir, "large.jsonl");
    writeFileSync(path, `${JSON.stringify({ entities: [{ type: "Person", name: "Ann" }] })}\n`.repeat(20_000));
    const held = () =>
      readdirSync("/proc/self/fd").filter((fd) => {
        try {
          return readlinkSync(`/proc/self/fd/${fd}`) === realpathSync(path);
        } catch {
          return false;
        }
      }).length;
    const batches = jsonlBatches(path, 1);
    await batches.next();
    expect(held()).toBe(1);
    await batches.return(undefined);
    await expect.poll(held).toBe(0);
  });

  it("reports a non-UTF-8 input file with a coded error", () => {
    const bad = join(dir, "bad-schema.json");
    writeFileSync(bad, Buffer.from([0xff, 0xfe, 0x7b]));

    const result = cli(["--schema", bad, ...kuzu, "entity", "list"]);

    expect(result.code).toBe(2);
    expect(result.err).toContain(
      `error[invalid_argument]: cannot read ${pyRepr(bad)}: not valid UTF-8; save the file as UTF-8 and try again`,
    );
    expect(result.err).toContain("field: schema");
    expect(result.err).not.toContain("stack");
  });

  it("rejects proto keys supplied through property and external-id flags", () => {
    for (const flags of [
      ["--prop", "__proto__=1"],
      ["--prop", 'nested={"items":[{"__proto__":"x"}]}'],
      ["--external-id", "__proto__=x"],
    ]) {
      const result = cli([...kuzu, "entity", "create", "--name", "Proto", "--type", "Person", ...flags]);
      expect(result.code).toBe(2);
      expect(result.err).toContain("property and external id keys cannot be '__proto__'");
    }
  });

  it("stores a __proto__ metadata key that Python stores too", () => {
    const proto = cli([
      ...kuzu,
      "insert",
      "text",
      "Ada met Charles.",
      "--source-id",
      "s1",
      "--metadata",
      '{"__proto__":{"x":1},"a":1}',
    ]);
    expect(proto.code).toBe(0);
    const kvForm = cli([
      ...kuzu,
      "insert",
      "text",
      "Ada met Charles.",
      "--source-id",
      "s2",
      "--metadata",
      '__proto__={"x":1}',
      "--metadata",
      "a=1",
    ]);
    expect(kvForm.code).toBe(0);
    expect(proto.out).toMatchObject({ source_id: "s1" });
    expect(kvForm.out).toMatchObject({ source_id: "s2" });
  });

  it("1296 insert text skips a source that already holds the text unless forced", () => {
    const args = [
      ...kuzu,
      "--namespace",
      "cli_same_text",
      "insert",
      "text",
      "Acme Corp hired Jane Doe.",
      "--source-id",
      "note",
    ];
    type Reply = { relations: unknown[]; warnings: { code: string }[] };
    expect((cli(args).out as Reply).relations).not.toEqual([]);
    const again = cli(args).out as Reply;
    expect([again.relations, again.warnings.map((w) => w.code)]).toEqual([[], ["source_unchanged"]]);
    expect((cli([...args, "--force"]).out as Reply).relations).not.toEqual([]);
  });

  it("prints diff summaries and JSON", () => {
    const ns = ["--namespace", "cli_diff"];
    seed(ns, "Ann", "Anvil");
    const rel = cli([...kuzu, ...ns, "relation", "create", "t:ann", "USES", "t:anvil"]).out as { id: string };
    cli([...kuzu, ...ns, "relation", "certify", rel.id, "--by", "alice"]);
    const pref = cli([...kuzu, ...ns, "preference", "create", "t:ann", "tool", "t:anvil"]).out as { id: string };
    const decision = cli([...kuzu, ...ns, "decision", "create", "Pick a tool"]).out as { id: string };
    const args = [...kuzu, ...ns, "diff", "--since", "1900-01-01", "--until", "2100-01-01"];
    const summary = cli(args);
    expect(summary.code).toBe(0);
    expect(summary.out).toContain("+ entity t:ann");
    expect(summary.out).not.toContain("not visible");
    expect(summary.err).toContain(
      "note: Entity edits other than property changes are not visible.\nnote: Event time corrections are not visible.\n",
    );
    expect(summary.out).toContain(`* certified relation ${rel.id} revision 1`);
    expect(summary.out).toContain(`+ preference ${pref.id} revision 1: t:ann tool -> t:anvil`);
    expect(summary.out).toContain(`+ decision ${decision.id}: Pick a tool`);
    expect(summary.out).toContain(
      "2 entities created, 1 relations added, 1 relations certified, 1 preferences added, 1 decisions created",
    );
    const json = cli([...args, "--json"]);
    expect(json.code).toBe(0);
    expect(json.out).toMatchObject({
      entities_created: [{ id: "t:ann" }, { id: "t:anvil" }],
      relations_certified: [{ id: rel.id }],
      preferences_added: [{ id: pref.id }],
      decisions_created: [{ id: decision.id }],
      limitations: [
        "Entity edits other than property changes are not visible.",
        "Event time corrections are not visible.",
      ],
    });
    const anvil = cli([...args, "--entity", "T:Anvil", "--json"]).out as Record<string, Array<{ id: string }>>;
    expect(anvil.entities_created!.map((e) => e.id)).toEqual(["t:anvil"]);
    expect(anvil.relations_added!.map((r) => r.id)).toEqual([rel.id]);
    expect(anvil.decisions_created).toEqual([]);
    const view = cli([...args, "--entity", "t:anvil", "--timeline", "--json"]).out as {
      events: Array<{ change: string }>;
      limitation_codes: string[];
      next_cursor: string | null;
    };
    expect([view.limitation_codes, view.next_cursor]).toEqual([
      ["entity_edits_not_visible", "event_time_corrections_not_visible"],
      null,
    ]);
    expect(view.events.map((e) => e.change)).toEqual([
      "entity_created",
      "relation_added",
      "relation_certified",
      "preference_added",
    ]);
    const lines = (cli([...args, "--entity", "t:anvil", "--timeline"]).out as string).trimEnd().split("\n");
    expect(lines.slice(1).map((line) => line.split(" ").slice(1).join(" "))).toEqual([
      "entity_created t:anvil",
      `relation_added ${rel.id} revision 1: t:ann -[USES]-> t:anvil`,
      `relation_certified ${rel.id} revision 1: t:ann -[USES]-> t:anvil`,
      `preference_added ${pref.id} revision 1`,
    ]);
    expect(lines.slice(1).every((line) => /^\S+Z /.test(line))).toBe(true);
    expect(lines[0]).toMatch(/^Changes \(\S+Z, \S+Z\]$/);
    const bad = cli([...args, "--entity", "anvil"]);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("entity id must be 'type:name'");
  });

  it("says on stderr when a command found or did nothing, and -q hides it", () => {
    const folder = tempDir("sg-cli-notes-");
    const note = join(folder, "doc.md");
    const [empty, code] = [join(folder, "empty"), join(folder, "code")];
    writeFileSync(note, "Ann works at Acme.");
    for (const path of [empty, code]) mkdirSync(path);
    writeFileSync(join(code, "m.py"), "def f():\n    pass\n");
    const ns = [...kuzu, "--namespace", "cli_notes"];
    expect(cli([...ns, "code", "index", code]).err).not.toContain("note: ");
    for (const [args, text] of [
      [["retrieve", "zebra", "--context-only"], "retrieve found no context: no_seeds_matched"],
      [["code", "index", empty, "--keep-missing"], "code index found no file it can index"],
      [["code", "impact", "file:m.py"], "'file:m.py' is a file, and impact found no calls to follow from it"],
      [["insert", "text", note], `${pyRepr(note)} is a file, and only its name is stored as the text`],
      [["--namespace", "cli_nope", "drop-namespace", "--yes"], "namespace 'cli_nope' holds nothing"],
    ] as const) {
      const shown = cli([...ns, ...args]);
      expect([shown.code, shown.err]).toEqual([0, expect.stringContaining(`note: ${text}`)]);
      expect(cli([...ns, "-q", ...args]).err).not.toContain("note: ");
    }
    for (const args of [
      ["code", "impact", "function:m.py:f"],
      ["code", "impact", "file:m.py", "--relation-type", "IMPORTS"],
      ["insert", "text", folder],
    ]) {
      expect(cli([...ns, ...args]).err).not.toContain("note: ");
    }
  });

  it("keeps the result and exit code when stderr cannot take a note", async () => {
    const env = { ...process.env, ...ENV };
    for (const command of ["retrieve zebra", "schema"]) {
      const args = [CLI, ...kuzu, "--namespace", "cli_no_stderr", ...command.split(" ")];
      const shown = spawnSync(process.execPath, args, { encoding: "utf8", env });
      expect([shown.status, shown.stderr]).toEqual([0, expect.stringMatching(/^note: /)]);
      const readOnly = openSync(devNull, "r");
      const refused = spawnSync(process.execPath, args, { encoding: "utf8", env, stdio: ["ignore", "pipe", readOnly] });
      closeSync(readOnly);
      expect([refused.status, refused.stdout]).toEqual([0, shown.stdout]);
      const child = spawn(process.execPath, args, { env });
      child.stderr.destroy();
      let out = "";
      child.stdout.setEncoding("utf8").on("data", (text: string) => {
        out += text;
      });
      expect([await once(child, "close"), out]).toEqual([[0, null], shown.stdout]);
    }
  });

  it("prints property changes, entity edits, and only nonzero counts in the diff summary", () => {
    const ns = ["--namespace", "cli_diff_changes"];
    seed(ns, "Ann", "Anvil");
    const since = new Date().toISOString();
    const rel = cli([...kuzu, ...ns, "relation", "create", "t:ann", "USES", "t:anvil", "--prop", "role=dev"]).out as {
      id: string;
    };
    cli([...kuzu, ...ns, "relation", "update", rel.id, "--set", "role=lead"]);
    cli([...kuzu, ...ns, "entity", "update", "t:anvil", "--prop", "size=10"]);
    const lines = (cli([...kuzu, ...ns, "diff", "--since", since]).out as string).trimEnd().split("\n");
    expect(lines).toContain("~ entity t:anvil: size null -> 10");
    expect(lines).toContain(`~ relation ${rel.id} revision 2: t:ann -[USES]-> t:anvil: role "dev" -> "lead"`);
    expect(lines.at(-1)).toBe("1 entities updated, 1 relations added, 1 relations revised");
  });

  it("prints a preference retired by its opposite stance in the diff summary", () => {
    const ns = ["--namespace", "cli_diff_pref_retired"];
    seed(ns, "Jane", "Postgres");
    const pref = ["preference", "create", "t:jane", "database", "t:postgres"];
    const old = cli([...kuzu, ...ns, ...pref]).out as { id: string };
    const now = cli([...kuzu, ...ns, ...pref, "--stance", "disinterest"]).out as { id: string };
    const summary = cli([...kuzu, ...ns, "diff", "--since", "1900-01-01", "--until", "2100-01-01"]);
    expect(summary.code).toBe(0);
    expect(summary.out).toContain(`- preference ${old.id}: t:jane database -> t:postgres invalidated_by=${now.id}`);
    expect(summary.out).toContain("2 preferences added, 1 preferences retired");
  });

  it("reports an export filesystem error with a code, a field, and no traceback", () => {
    const ns = ["--namespace", "cli_export_error"];
    seed(ns, "Ada");
    const parent = join(dir, "notes");
    writeFileSync(parent, "not a directory");
    const target = join(parent, "nested");

    const result = cli([...kuzu, ...ns, "export", "obsidian", target]);

    expect(result.code).toBe(2);
    expect(result.err).toContain(
      `error[invalid_argument]: cannot write the vault to ${pyRepr(target)}: not a directory`,
    );
    expect(result.err).toContain("field: directory");
  });

  it("refuses a non-empty export directory unless forced and removes only its own stale notes", () => {
    const ns = ["--namespace", "cli_export_force"];
    seed(ns, "Ann", "Bob");
    const vault = join(dir, "vault");
    mkdirSync(vault);
    writeFileSync(join(vault, "Ann.md"), "my notes");
    const manifest = join(vault, ".selfgraph-export.json");

    const refused = cli([...kuzu, ...ns, "export", "obsidian", vault]);

    expect(refused.code).toBe(2);
    expect(refused.err).toContain(
      `error[invalid_argument]: cannot write the vault to ${pyRepr(vault)}: the directory is not empty; pass --force to write into it`,
    );
    expect(refused.err).toContain("field: directory");
    expect(readFileSync(join(vault, "Ann.md"), "utf8")).toBe("my notes");
    const forced = cli([...kuzu, ...ns, "export", "obsidian", vault, "--force"]);
    expect(forced.out).toEqual({ directory: vault, notes: 2, removed: 0, kept: [] });
    const recorded = Object.fromEntries(
      ["Ann.md", "Bob.md"].map((name) => [name, sha256(readFileSync(join(vault, name)))]),
    );
    expect(JSON.parse(readFileSync(manifest, "utf8"))).toEqual({ notes: recorded });
    writeFileSync(join(vault, "Mine.md"), "hand written");
    writeFileSync(join(dir, "outside.md"), "outside");
    const planted = { ...recorded, "Mine2.md": "", "../outside.md": sha256("outside") };
    writeFileSync(manifest, JSON.stringify({ notes: planted }));
    cli([...kuzu, ...ns, "entity", "delete", "t:bob"]);

    expect(cli([...kuzu, ...ns, "export", "obsidian", vault, "--force"]).out).toMatchObject({ removed: 1 });
    expect(readdirSync(vault).sort()).toEqual([".selfgraph-export.json", "Ann.md", "Mine.md"]);
    expect(readFileSync(join(dir, "outside.md"), "utf8")).toBe("outside");
  });

  it("keeps and names an edited note whose entity is gone when forced", () => {
    const ns = ["--namespace", "cli_export_edited"];
    seed(ns, "Ann", "Bob");
    const vault = join(dir, "edited-vault");
    cli([...kuzu, ...ns, "export", "obsidian", vault]);
    appendFileSync(join(vault, "Bob.md"), "my own line\n");
    const edited = readFileSync(join(vault, "Bob.md"), "utf8");
    cli([...kuzu, ...ns, "entity", "delete", "t:ann"]);
    cli([...kuzu, ...ns, "entity", "delete", "t:bob"]);

    const result = { directory: vault, notes: 0, removed: 1, kept: ["Bob.md"] };
    expect(cli([...kuzu, ...ns, "export", "obsidian", vault, "--force"]).out).toEqual(result);
    expect(readdirSync(vault).sort()).toEqual([".selfgraph-export.json", "Bob.md"]);
    expect(readFileSync(join(vault, "Bob.md"), "utf8")).toBe(edited);

    const again = cli([...kuzu, ...ns, "export", "obsidian", vault, "--force"]);
    expect(again.out).toEqual({ ...result, removed: 0, kept: [] });
    expect(readFileSync(join(vault, "Bob.md"), "utf8")).toBe(edited);
  });

  it.skipIf(process.platform === "win32")(
    "keeps a stale note it cannot read or that is now a link or pipe when forced",
    () => {
      const ns = ["--namespace", "cli_export_replaced"];
      const names = ["Ann", "Bob", "Cy", "Dee", "Eve"];
      seed(ns, ...names);
      const vault = join(dir, "replaced-vault");
      cli([...kuzu, ...ns, "export", "obsidian", vault]);
      for (const name of ["Ann", "Cy", "Dee"]) unlinkSync(join(vault, `${name}.md`));
      symlinkSync("Bob.md", join(vault, "Ann.md"));
      symlinkSync("missing.md", join(vault, "Cy.md"));
      spawnSync("mkfifo", [join(vault, "Dee.md")]);
      chmodSync(join(vault, "Eve.md"), 0);
      for (const name of names) cli([...kuzu, ...ns, "entity", "delete", `t:${name.toLowerCase()}`]);

      const kept = ["Ann.md", "Cy.md", "Dee.md", ...(process.geteuid?.() ? ["Eve.md"] : [])];
      const result = { directory: vault, notes: 0, removed: 5 - kept.length, kept };
      expect(cli([...kuzu, ...ns, "export", "obsidian", vault, "--force"]).out).toEqual(result);
      expect(readdirSync(vault).sort()).toEqual([".selfgraph-export.json", ...kept]);
      const again = cli([...kuzu, ...ns, "export", "obsidian", vault, "--force"]);
      expect(again.out).toEqual({ ...result, removed: 0, kept: [] });
    },
  );

  it("creates a missing export directory for an empty namespace", () => {
    const vault = join(dir, "new", "vault");

    const result = cli([...kuzu, "--namespace", "cli_export_empty", "export", "obsidian", vault]);

    expect(result.out).toEqual({ directory: vault, notes: 0, removed: 0, kept: [] });
    expect(JSON.parse(readFileSync(join(vault, ".selfgraph-export.json"), "utf8"))).toEqual({ notes: {} });
  });

  it("skips recorded notes behind a symlinked folder when forced", () => {
    const outside = join(dir, "outside");
    const vault = join(dir, "linked-vault");
    mkdirSync(outside);
    writeFileSync(join(outside, "secret.md"), "secret");
    mkdirSync(vault);
    symlinkSync(outside, join(vault, "link"), "dir");
    writeFileSync(
      join(vault, ".selfgraph-export.json"),
      JSON.stringify({ notes: { "link/secret.md": sha256("secret") } }),
    );

    const result = cli([...kuzu, "--namespace", "cli_export_symlink", "export", "obsidian", vault, "--force"]);

    expect(result.out).toEqual({ directory: vault, notes: 0, removed: 0, kept: [] });
    expect(readFileSync(join(outside, "secret.md"), "utf8")).toBe("secret");
  });

  it.each(["Ann.md", ".selfgraph-export.json", "dangling"])("refuses an export when %s links out", (planted) => {
    const ns = ["--namespace", `cli_export_escape_${planted.replace(/\W/g, "_")}`];
    seed(ns, "Ann");
    const base = join(dir, `escape-${planted}`);
    const outside = join(base, "outside.txt");
    const vault = join(base, "vault");
    mkdirSync(vault, { recursive: true });
    writeFileSync(outside, "precious");
    const name = planted === "dangling" ? "Ann.md" : planted;
    symlinkSync(planted === "dangling" ? join(base, "missing.md") : outside, join(vault, name));

    const result = cli([...kuzu, ...ns, "export", "obsidian", vault, "--force"]);

    expect(result.code).toBe(2);
    expect(result.err).toContain(
      `error[invalid_argument]: cannot write the vault to ${pyRepr(vault)}: ${pyRepr(name)} resolves outside it`,
    );
    expect(result.err).toContain("field: directory");
    expect(readFileSync(outside, "utf8")).toBe("precious");
    expect(existsSync(join(base, "missing.md"))).toBe(false);
  });

  it("follows a link that goes up from another link as the file system does when it exports", () => {
    const ns = ["--namespace", "cli_export_up"];
    seed(ns, "Ann");
    for (const planted of ["existing", "dangling", "stale"]) {
      const outer = join(dir, `up-${planted}`);
      const vault = join(outer, "vault");
      for (const folder of [join(outer, "sub"), join(outer, "notes"), join(vault, "notes")])
        mkdirSync(folder, { recursive: true });
      symlinkSync(join(outer, "sub"), join(vault, "mid"), "dir");
      if (planted !== "dangling") writeFileSync(join(outer, "notes/Ann.md"), "precious");
      if (planted === "stale") {
        symlinkSync("mid/../notes", join(vault, "link"), "dir");
        const notes = { "link/Ann.md": sha256("precious") };
        writeFileSync(join(vault, ".selfgraph-export.json"), JSON.stringify({ notes }));
      } else symlinkSync("mid/../notes/Ann.md", join(vault, "Ann.md"));

      const result = cli([...kuzu, ...ns, "export", "obsidian", vault, "--force"]);

      expect([planted, result.code]).toEqual([planted, planted === "stale" ? 0 : 2]);
      if (planted === "dangling") expect(existsSync(join(outer, "notes/Ann.md"))).toBe(false);
      else expect(readFileSync(join(outer, "notes/Ann.md"), "utf8")).toBe("precious");
    }

    const outer = join(dir, "unmade-export");
    const vault = join(outer, "vault");
    mkdirSync(vault, { recursive: true });
    writeFileSync(join(outer, "victim"), "precious");
    symlinkSync(join(outer, "victim"), join(vault, "trap"));
    for (const [path, target] of [
      [".selfgraph-export.json", "decisions/../trap"],
      ["Ann.md", "decisions/new/../../trap"],
    ] as const) {
      symlinkSync(target, join(vault, path));
      const result = cli([...kuzu, ...ns, "export", "obsidian", vault, "--force"]);
      expect([path, result.code]).toEqual([path, 2]);
      expect(result.err).toContain(`${pyRepr(path)} resolves outside it`);
      expect(readFileSync(join(outer, "victim"), "utf8")).toBe("precious");
      rmSync(join(vault, path));
    }
    symlinkSync("Ann.md", join(vault, "Ann.md"));
    expect(cli([...kuzu, ...ns, "export", "obsidian", vault, "--force"]).code).not.toBe(0);
  });

  it("writes, cleans, and records an export in the folder that a link followed by .. leads to", () => {
    const ns = ["--namespace", "cli_export_alias"];
    seed(ns, "Ann");
    const outer = join(dir, "alias-export");
    mkdirSync(join(outer, "real/sub"), { recursive: true });
    mkdirSync(join(outer, "here"));
    symlinkSync(join(outer, "real/sub"), join(outer, "here/alias"), "dir");
    const vault = `${join(outer, "here/alias")}/../vault`;

    expect(cli([...kuzu, ...ns, "export", "obsidian", vault]).out).toMatchObject({ directory: vault, notes: 1 });
    expect(readdirSync(join(outer, "real/vault")).sort()).toEqual([".selfgraph-export.json", "Ann.md"]);
    const empty = ["--namespace", "cli_export_alias_empty"];
    expect(cli([...kuzu, ...empty, "export", "obsidian", vault, "--force"]).out).toMatchObject({ removed: 1 });
    expect(existsSync(join(outer, "here/vault"))).toBe(false);
  });

  it("keeps proto and nested source metadata keys in diff JSON", async () => {
    const namespace = "cli_diff_proto";
    const text = '{"__proto__":"literal","nested":[{"__proto__":{"kept":true},"sibling":"kept"}]}';
    const g = buildGraph({ ...DEFAULT_SETTINGS, store: "kuzu", uri: kuzu[3]!, namespace });
    try {
      await g.insert.text("Ann works at Acme.", { source_id: "proto", metadata: JSON.parse(text) });
    } finally {
      await g.close();
    }
    const json = cli([...kuzu, "--namespace", namespace, "diff", "--since", "1900-01-01", "--json"]);
    expect(json.code).toBe(0);
    const versions = (json.out as { source_versions_added: { metadata: unknown }[] }).source_versions_added;
    expect(versions.map((v) => JSON.stringify(v.metadata))).toEqual([text]);
  });

  it("prints init, the version, and help, warning only about flags kuzu ignores", () => {
    const ok = cli(["--store", "kuzu", "init"], { env: { HOME: join(dir, "home") } });
    expect(ok.code).toBe(0);
    const path = expect.stringMatching(/\.selfgraph.+\.kuzu$/);
    expect(ok.out).toEqual({ ok: true, store: "kuzu", namespace: "default", path });
    for (const flag of ["--version", "-V"]) {
      const res = cli([flag]);
      expect([res.code, String(res.out).trim()]).toEqual([0, String(version)]);
    }
    const help = cli(["mcp", "--help"]);
    expect(help.out).toContain("--store");
    expect(help.out).toContain("--schema");
    expect(help.out).toContain("--sqlite-busy-timeout");
    expect(help.out).toContain("--kuzu-busy-timeout");
    expect(String(help.out).replaceAll(/\s+/g, " ")).toContain("default: server default");
    expect(cli(["schema", "--help"]).out).toContain("null\nschema import");
    const init = cli([...kuzu, "--database", "x", "--auth", "u:p", "--resolver", "fuzzy", "init"]);
    expect(init.code).toBe(0);
    expect(init.err).toContain("warning: --database is ignored by store kuzu");
    expect(init.err).toContain("warning: --auth is ignored by store kuzu");
    const quiet = cli([...kuzu, "init"], { env: { SELFGRAPH_DATABASE: "x", SELFGRAPH_AUTH: "u:p" } });
    expect([quiet.code, quiet.err]).toEqual([0, ""]);
  });

  it("warns about a misspelt SELFGRAPH_* variable and refuses drop-namespace while one is set", () => {
    const typo = [...kuzu.slice(0, 2), "--uri", join(dir, "typo.kuzu")];
    for (const ns of ["default", "work"]) {
      expect(cli([...typo, "--namespace", ns, "entity", "create", "--name", ns, "--type", "Person"]).code).toBe(0);
    }
    const drop = cli([...typo, "drop-namespace", "--yes"], {
      env: { SELFGRAPH_NAMESPAC: "work", SELFGRAPH_LLM_KEY: "fake" },
    });
    expect(drop.code).toBe(2);
    expect(drop.err).toMatch(
      /^error\[invalid_setting\]: not dropping a namespace: SELFGRAPH_NAMESPAC is not a selfgraph setting and is ignored; did you mean 'SELFGRAPH_NAMESPACE'\?\n/,
    );
    expect(drop.err).toContain("field: namespace");
    const listing = cli([...typo, "namespaces"], {
      env: {
        SELFGRAPH_READONLY: "1",
        SELFGRAPH_LLM_KEY: "fake",
        SELFGRAPH_API_KEY: "fake",
        SELFGRAPH_LLM_API_KEY_ENV: "SELFGRAPH_API_KEY",
      },
    });
    expect(listing.code).toBe(0);
    expect((listing.out as { namespaces: Array<{ namespace: string }> }).namespaces.map((n) => n.namespace)).toEqual([
      "default",
      "work",
    ]);
    expect(listing.err).toBe(
      "warning: SELFGRAPH_READONLY is not a selfgraph setting and is ignored; did you mean 'SELFGRAPH_READ_ONLY'?\n",
    );
  });

  it("warns about host, port, and transport variables on mcp, and takes --no-read-only and --no-allow-remote-code", () => {
    const env = { SELFGRAPH_HOST: "x", SELFGRAPH_PORT: "x", SELFGRAPH_TRANSPORT: "x" };
    expect(cli([...kuzu, "version"], { env })).toMatchObject({ code: 0, err: "" });
    const bad = { SELFGRAPH_READ_ONLY: "maybe", SELFGRAPH_ALLOW_REMOTE_CODE: "maybe", SELFGRAPH_TOOLS: "every" };
    const res = cli([...kuzu, "mcp", "--no-read-only", "--no-allow-remote-code"], { env: { ...env, ...bad } });
    const warnings = ["host", "port", "transport"].map(
      (key) =>
        `warning: SELFGRAPH_${key.toUpperCase()} is not a selfgraph setting and is ignored; did you mean '--${key}'?\n`,
    );
    expect(res.code).toBe(2);
    expect(res.err.startsWith(`${warnings.join("")}error[invalid_setting]: tools must be one of core, write`)).toBe(
      true,
    );
  });

  it("checks every setting and settings file before version and mcp, exiting 2", () => {
    const prompts = (user: string, version?: string) =>
      JSON.stringify({ entities: { system: "s", user, ...(version ? { version } : {}) } });
    const yaml = join(dir, "schema.yaml");
    writeFileSync(yaml, "entities: []\n");
    for (const [args, env, message] of [
      [["--namespace", ""], {}, "namespace cannot be empty"],
      [["--namespace", "  "], {}, "namespace cannot be empty"],
      [[], { SELFGRAPH_NAMESPACE: "" }, "namespace cannot be empty"],
      [["--namespace", " x"], {}, "namespace cannot start or end with whitespace"],
      [["--llm-timeout", "0"], {}, "llm_timeout must be a positive number"],
      [["--llm-concurrency", "0"], {}, "llm_concurrency must be a positive integer, got '0'"],
      [
        ["--llm-concurrency", "++5"],
        {},
        "error[invalid_setting]: llm_concurrency must be a positive integer, got '++5'",
      ],
      [[], { SELFGRAPH_LLM_CONCURRENCY: "++5" }, "llm_concurrency must be a positive integer, got '++5'"],
      [["--llm-max-tokens", "0"], {}, "error[invalid_setting]: llm_max_tokens must be a positive integer, got '0'"],
      [[], { SELFGRAPH_LLM_MAX_TOKENS: "lots" }, "llm_max_tokens must be a positive integer, got 'lots'"],
      [["--llm-concurrency", "\u0665"], {}, "llm_concurrency must be a positive integer"],
      [[], { SELFGRAPH_LLM_CONCURRENCY: "99999999999999999999" }, "llm_concurrency must be a positive integer"],
      [["--llm-timeout", "1_0"], {}, "llm_timeout must be a positive number"],
      [["--llm-timeout", "0x10"], {}, "llm_timeout must be a positive number"],
      [[], { SELFGRAPH_LLM_TIMEOUT: "0b1" }, "llm_timeout must be a positive number"],
      [[], { SELFGRAPH_LLM_TIMEOUT: "\u0665" }, "llm_timeout must be a positive number"],
      [["--llm-provider", "gemini"], {}, "pass --llm-model"],
      [
        ["--llm-provider", "anthropic", "--llm-model", "gemini/x"],
        {},
        "error[invalid_setting]: llm_provider 'anthropic' conflicts with model prefix 'gemini'; " +
          "pass --llm-provider (or SELFGRAPH_LLM_PROVIDER) matching the model\n",
      ],
      [["--llm-provider", "nonesuch", "--llm-model", "m"], {}, "unknown LLM provider 'nonesuch'"],
      [["--llm-provider", "nonesuch"], {}, "an LLM needs a model"],
      [["--uri", ""], {}, "uri cannot be empty"],
      [[], { SELFGRAPH_URI: "" }, "uri cannot be empty"],
      [[], { SELFGRAPH_RESOLVER: "bogus" }, "resolver must be one of"],
      [[], { SELFGRAPH_SCHEMA_MODE: "bogus" }, "schema_mode must be one of"],
      [["--schema", '{"nodes": []}'], {}, "unknown key 'nodes' in schema"],
      [["--schema", yaml], {}, `invalid JSON in ${pyRepr(yaml)} (the schema file must be JSON): `],
      [["--prompts", "/nonexistent/prompts.json"], {}, "cannot read '/nonexistent/prompts.json'"],
      [["--prompts", prompts("x", "1")], {}, "{text}"],
      [["--prompts", prompts("{text} {bogus}", "1")], {}, "unknown variable {bogus}"],
      [
        [],
        { SELFGRAPH_PROMPTS: prompts("{text}") },
        "error[invalid_argument]: invalid prompts: entities.version: field required (from SELFGRAPH_PROMPTS)\n",
      ],
      [["--instructions", "{nope"], {}, "invalid JSON in the inline instructions"],
      [["--instructions", join(dir, "nofile.json")], {}, "cannot read"],
      [["--uri", "graph.kuzu"], {}, "this looks like a Kuzu path; pass --store kuzu (or SELFGRAPH_STORE=kuzu)"],
      [["--uri", "./g.sqlite"], {}, "this looks like a SQLite path; pass --store sqlite (or SELFGRAPH_STORE=sqlite)"],
      [["--uri", "g.db"], {}, "'g.db' is not a URI for the 'hydradb' store; this looks like a SQLite path"],
      [["--uri", ":memory:"], {}, "this looks like a SQLite path; pass --store sqlite (or SELFGRAPH_STORE=sqlite)"],
      [["--store", "falkordb", "--uri", "bolt://h:6379"], {}, "the 'falkordb' store expects host:port or a redis://"],
    ] as Array<[string[], Record<string, string>, string]>) {
      for (const command of ["version", "mcp"]) {
        const res = cli([...args, command], { env });
        expect(res.code, `${args.join(" ")} ${command}`).toBe(2);
        expect(res.err).toContain(message);
      }
    }
  });

  it.each([
    ["30", 30],
    [" 1.5 ", 1.5],
    ["+2", 2],
    [".5", 0.5],
    ["5.", 5],
    ["1e1", 10],
    ["1E+1", 10],
  ])("reads the llm_timeout setting %j as %d seconds", (value, seconds) => {
    const settings = { ...DEFAULT_SETTINGS, llm_model: "openai/m", llm_timeout: value };
    expect(() => checkSettings(settings)).not.toThrow();
    expect(buildLlm(settings)?.timeout).toBe(seconds);
  });

  it("checks max_tokens the same on config, settings and tasks", () => {
    expect(checkLlmConfig({ provider: "openai", model: "m" }).max_tokens).toBeNull();
    expect(buildLlm({ ...DEFAULT_SETTINGS, llm_model: "openai/m", llm_max_tokens: " 300 " })?.max_tokens).toBe(300);
    for (const value of [0, -1, true, "5", 2.5, 2 ** 53]) {
      expect(() => checkLlmConfig({ provider: "openai", model: "m", max_tokens: value as number })).toThrow(
        expect.objectContaining({ code: "invalid_argument", field: "max_tokens" }),
      );
    }
    expect(() => checkSettings({ ...DEFAULT_SETTINGS, llm_max_tokens: "0" })).toThrow(
      "llm_max_tokens must be a positive integer, got '0'",
    );
    expect(checkSettings({ ...DEFAULT_SETTINGS, llm_tasks: '{"entities":{"max_tokens":4000}}' }).llm_tasks).toEqual({
      entities: { max_tokens: 4000 },
    });
    for (const task of [
      '{"entities":{"max_tokens":0}}',
      '{"relations":{"max_tokens":true}}',
      '{"seeds":{"max_tokens":5}}',
    ]) {
      expect(() => checkSettings({ ...DEFAULT_SETTINGS, llm_tasks: task })).toThrow(
        expect.objectContaining({
          code: "invalid_setting",
          message: expect.stringContaining("must be an object with optional enabled"),
        }),
      );
    }
  });

  it.each([
    ["7", 7],
    [" 7 ", 7],
    ["+7", 7],
    ["007", 7],
    ["9007199254740991", 9007199254740991],
  ])("reads the llm_concurrency setting %j as %d chunks", (value, count) => {
    const settings = { ...DEFAULT_SETTINGS, llm_model: "openai/m", llm_concurrency: value };
    expect(() => checkSettings(settings)).not.toThrow();
    expect(buildLlm(settings)?.concurrency).toBe(count);
  });

  it("reads the llm_max_retries and llm_requests_per_minute settings", () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      llm_model: "openai/m",
      llm_max_retries: "0",
      llm_requests_per_minute: " 30 ",
    };
    expect(() => checkSettings(settings)).not.toThrow();
    expect([buildLlm(settings)?.max_retries, buildLlm(settings)?.requests_per_minute]).toEqual([0, 30]);
    expect(buildLlm({ ...DEFAULT_SETTINGS, llm_model: "openai/m" })?.max_retries).toBe(3);
    for (const [name, value, kind] of [
      ["llm_max_retries", "-1", "non-negative"],
      ["llm_requests_per_minute", "0", "positive"],
    ] as const) {
      expect(() => checkSettings({ ...DEFAULT_SETTINGS, [name]: value })).toThrow(
        expect.objectContaining({
          message: `${name} must be a ${kind} integer, got ${pyRepr(value)}`,
          code: "invalid_setting",
          field: name,
        }),
      );
    }
  });

  it.each([
    ...[
      "1_0",
      "\u0665",
      "\uff15",
      "0x10",
      "0b1",
      "0o7",
      "inf",
      "nan",
      "-5",
      "--5",
      "0",
      "1 0",
      "soon",
      "1e400",
      "1e-400",
    ].map((value) => ["llm_timeout", value, `llm_timeout must be a positive number of seconds, got ${pyRepr(value)}`]),
    ...[
      "++5",
      "+",
      "-1",
      "0",
      "\u0665",
      "\uff15",
      "99999999999999999999",
      "9007199254740992",
      "1_0",
      "5.0",
      "1e3",
      "0x10",
      "x",
    ].map((value) => ["llm_concurrency", value, `llm_concurrency must be a positive integer, got ${pyRepr(value)}`]),
  ])("rejects the %s setting %j with invalid_setting from the API and the environment", (setting, value, message) => {
    for (const settings of [
      { ...DEFAULT_SETTINGS, [setting]: value },
      settingsFromEnv({}, { [`SELFGRAPH_${setting.toUpperCase()}`]: value }),
    ]) {
      expect(() => checkSettings(settings)).toThrow(
        expect.objectContaining({ code: "invalid_setting", field: setting, message }),
      );
    }
  });

  it("exits 2 for an invalid_setting raised as a StoreError, and 1 for a missing id", () => {
    const setting = cli(["--store", "hydradb", "--uri", "http://127.0.0.1:1", "entity", "list"]);
    expect(setting.code).toBe(2);
    expect(setting.err).toMatch(/^error\[invalid_setting\]: /);
    const missing = cli([...kuzu, "entity", "get", "person:none"]);
    expect(missing.code).toBe(1);
    expect(missing.err).toMatch(/^error\[not_found\]: /);
  });

  it("keeps NaN and Infinity flag values as text, since they are not JSON", () => {
    const ns = ["--namespace", "nan_flags"];
    const props = ["--prop", "a=NaN", "--prop", "b=Infinity", "--prop", "c=-Infinity"];
    const created = cli([...kuzu, ...ns, "entity", "create", "--name", "A", "--type", "T", ...props]);
    expect(created.code).toBe(0);
    expect(created.out).toMatchObject({ properties: { a: "NaN", b: "Infinity", c: "-Infinity" } });
  });

  it("rejects llm tiers before version and mcp unless the cap or an llm removes them", () => {
    const cleared = {
      SELFGRAPH_LLM_PROVIDER: undefined,
      SELFGRAPH_LLM_MODEL: undefined,
      SELFGRAPH_LEVEL: undefined,
      SELFGRAPH_MAX_TIER: undefined,
      SELFGRAPH_RESOLVER: undefined,
      SELFGRAPH_CONTRADICTION: undefined,
    };
    for (const [args, message] of [
      [["--level", "max"], "level 'max' needs an LLM"],
      [["--resolver", "llm"], "resolver 'llm' needs an LLM"],
      [["--contradiction", "llm"], "contradiction 'llm' needs an LLM"],
    ] as Array<[string[], string]>) {
      const res = cli([...args, "version"], { env: cleared });
      expect(res.code, args.join(" ")).toBe(2);
      expect(res.err).toContain(message);
    }
    expect(cli(["--level", "max", "--max-tier", "light", "version"], { env: cleared }).code).toBe(0);
    const llm = { SELFGRAPH_LLM_PROVIDER: "openai", SELFGRAPH_LLM_MODEL: "gpt-4o-mini" };
    for (const args of [
      ["--level", "max"],
      ["--resolver", "llm"],
      ["--contradiction", "llm"],
    ]) {
      expect(cli([...args, "version"], { env: llm }).code, args.join(" ")).toBe(0);
    }
    const env = { ...process.env };
    for (const key of Object.keys(cleared)) delete env[key];
    const mcp = spawnSync(process.execPath, [CLI, "--level", "max", "mcp"], { encoding: "utf8", timeout: 3000, env });
    expect(mcp.status).toBe(2);
    expect(mcp.stderr).toContain("level 'max' needs an LLM");
  });

  it("exits 2 on bad command input with a message in CLI words", () => {
    const noLlm = { SELFGRAPH_LLM_PROVIDER: "", SELFGRAPH_LLM_MODEL: "", SELFGRAPH_RESOLVER: "" };
    for (const [args, message, env] of [
      [["retrieve", "x", "--depth", "abc"], "--depth expects an integer, got 'abc'"],
      [["retrieve", "x", "--depth", "-1", "--k", "0", "--budget-tokens", "0"], "depth must be >= 0, got -1"],
      [["retrieve", "x", "--k", "0"], "k must be >= 1, got 0"],
      [["insert", "facts", join(dir, "nofile.json")], "cannot read"],
      [["insert", "text", ""], "text cannot be empty or whitespace"],
      [["insert", "text", "  "], "text cannot be empty or whitespace"],
      [["insert", "text", "Ann.", "--metadata", "nope"], "--metadata expects KEY=VALUE, got 'nope'"],
      [["insert", "text", "Ann.", "--metadata", "{notjson"], "invalid JSON in --metadata"],
      [["insert", "text", "Ann.", "--metadata", '{"n": Infinity}'], "invalid JSON in --metadata"],
      [
        ["entity", "create", "--name", "a", "--type", "T", "--prop", '{"x":1}'],
        `--prop expects KEY=VALUE, got '{"x":1}'`,
      ],
      [["entity", "get", "t:a", "--bogus"], "error[invalid_argument]: unknown option '--bogus'"],
      [["relations"], "unknown command 'relations'"],
      [["query", "RETURN $a AS a, '$b' AS b"], "missing parameter $a"],
      [["maintenance", "decay", "--now", "soon"], "invalid now: 'soon' is not an ISO 8601 date or time"],
      [["maintenance", "prune"], "prune needs min_relevance, older_than, orphaned, or retired_before"],
      [["maintenance", "prune", "--older-than", "2999-01-01"], "older_than 2999-01-01T00:00:00Z is in the future"],
      [["schema", "export", "--to", "neo4j"], "no schema set; pass --schema FILE or SELFGRAPH_SCHEMA"],
      [["--schema-mode", "strict", "entity", "list"], "schema_mode 'strict' needs a schema"],
      [["--resolver", "fuzzier", "init"], "--resolver got 'fuzzier'; choose from exact, default, fuzzy, llm"],
      [["--resolver", "llm", "entity", "list"], "pass --llm-provider and --llm-model (or SELFGRAPH_LLM_*)", noLlm],
    ] as Array<[string[], string, Record<string, string>?]>) {
      const res = cli([...kuzu, ...args], { env });
      expect([res.code, res.err], args.join(" ")).toEqual([2, expect.stringContaining(message)]);
      expect(res.err).not.toMatch(/isoformat|SelfGraph options/);
    }
    expect(cli([...kuzu, "retrieve", "x", "--k", "0"]).err).toBe(
      cliError("invalid_argument", "k must be >= 1, got 0", "selfgraph retrieve", "k"),
    );
    const bad = cli([...kuzu, "insert", "facts", "-"], {
      input: JSON.stringify({ entities: [{ type: "P" }, { name: 3, type: "P" }] }),
    });
    expect(bad.err).toBe(
      cliError(
        "invalid_argument",
        "invalid facts:\n  entities[0].name: field required\n  entities[1].name: expected string",
        "selfgraph insert facts",
        "entities[0].name",
      ),
    );
  });

  it("reports unknown flags, missing arguments, and unknown commands with the Python CLI's coded error", () => {
    const actions =
      "create, delete, delete-many, evidence, find, get, list, merge, merges, retype, unmerge, update, update-many";
    for (const [args, message, command, field] of [
      [
        ["relation", "list", "--from-entity", "person:ann"],
        "unknown option '--from-entity'",
        "relation list",
        "from_entity",
      ],
      [["entity", "list", "--limt", "5"], "unknown option '--limt'; did you mean '--limit'?", "entity list", "limt"],
      [["--bogus=1", "entity", "list"], "unknown option '--bogus'", "entity list", "bogus"],
      [["entity", "create"], "the following arguments are required: --name, --type", "entity create"],
      [["entity", "get", "--bogus"], "the following arguments are required: id", "entity get"],
      [["relation", "certify"], "the following arguments are required: id, --by", "relation certify"],
      [["check-answerable"], "question must be a non-empty string", "check-answerable"],
      [["code", "index"], "the following arguments are required: DIRECTORY", "code index"],
      [["entity", "list", "--limit"], "expected one argument", "entity list", "limit"],
      [["entity", "create", "--name", "--type", "T"], "expected one argument", "entity create", "name"],
      [["relation", "list", "--", "extra"], "unexpected argument 'extra'", "relation list"],
      [["schema", "--bogus"], "unknown option '--bogus'", "schema", "bogus"],
      [["--bogus", "entity", "create", "--name", "A"], "the following arguments are required: --type", "entity create"],
      [["relation", "list", "extra"], "unexpected argument 'extra'", "relation list"],
      [["entity", "frobnicate"], `unknown command 'frobnicate'; choose from ${actions}`, "entity"],
      [["entity"], `missing command; choose from ${actions}`, "entity"],
      [["--bogus", "x"], "unknown option '--bogus'", "", "bogus"],
      [["--limt", "--output", "json", "x"], "unknown option '--limt'", "", "limt"],
      [["entity", "--bogus", "x"], "unknown option '--bogus'", "entity", "bogus"],
      [["-vv", "entity", "frobnicate"], `unknown command 'frobnicate'; choose from ${actions}`, "entity"],
    ] as Array<[string[], string, string, string?]>) {
      const res = cli([...kuzu, ...args]);
      expect([res.code, res.out, res.err], args.join(" ")).toEqual([
        2,
        "",
        cliError("invalid_argument", message, `selfgraph ${command}`.trim(), field),
      ]);
    }
    expect(cli(["frobnicate"]).err).toContain(", export, help, import, ");
    expect(cli([...kuzu, "entity", "list", "--store"]).err).toBe(
      cliError("invalid_setting", "expected one argument", "selfgraph entity list", "store"),
    );
    expect(cli(["--help"])).toMatchObject({ code: 0, err: "" });
    expect(cli(["entity", "create", "--help"])).toMatchObject({ code: 0, err: "" });
    expect(cli(["--version"])).toMatchObject({ code: 0, err: "" });
  });

  it("fails get of a missing id like delete", () => {
    for (const resource of ["entity", "relation", "preference", "decision"]) {
      const missing = resource === "entity" ? "x:missing" : `${resource}:missing`;
      const res = cli([...kuzu, resource, "get", missing]);
      expect(res.code).toBe(1);
      expect(res.out).toBe("");
      expect(res.err).toContain(`'${missing}' does not exist`);
      for (const action of resource === "entity" ? [] : ["get", "delete"]) {
        const bad = cli([...kuzu, resource, action, "my-id"]);
        expect(bad.code).toBe(2);
        expect(bad.err).toContain(`${resource} id must start with '${resource}:', got 'my-id'`);
      }
    }
  });

  it("reads the query of search, retrieve, and query from stdin on '-'", () => {
    const ns = ["--namespace", "cli_dash_query"];
    expect(cli([...kuzu, ...ns, "entity", "create", "--name", "Ann Lee", "--type", "Person"]).code).toBe(0);
    for (const command of ["search", "retrieve"]) {
      for (const input of ["Ann Lee\n", "Ann Lee\r\n", "Ann Lee"]) {
        expect(cli([...kuzu, ...ns, command, "-"], { input }).out).toMatchObject({ query: "Ann Lee", reason: null });
      }
    }
    const res = cli([...kuzu, ...ns, "query", "-", "--param", "v=1"], { input: "RETURN $v AS v\n" });
    expect(res.out).toMatchObject({ rows: [{ v: 1 }] });
  });

  it("notes that insert facts '-' reads stdin only when stdin is a terminal", () => {
    const input = JSON.stringify(A_KNOWS_B);
    const args = [...kuzu, "--namespace", "cli_facts_tty", "insert", "facts", "-"];
    const preload = "Object.defineProperty(process.stdin,'isTTY',{value:true})";
    const env = { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(preload)}` };
    const note = "note: reading facts JSON from stdin; end it with Ctrl-D\n";
    expect(cli(args, { input, env })).toMatchObject({ code: 0, err: note });
    expect(cli(["-q", ...args], { input, env })).toMatchObject({ code: 0, err: "" });
    expect(cli(args, { input })).toMatchObject({ code: 0, err: "" });
  });

  it("reads insert text '-' from stdin and dates text and facts inserts with an event time", () => {
    const res = cli([...kuzu, "insert", "text", "-", "--event-time", "2024-01-02T03:04:05+00:00"], {
      input: "Acme Corp hired Jane Doe.",
    });
    expect(res.code).toBe(0);
    const out = res.out as { entities: Array<{ name: string }>; relations: Array<{ event_time: string }> };
    expect(out.entities.map((e) => e.name)).toEqual(expect.arrayContaining(["Acme Corp", "Jane Doe"]));
    expect(out.relations.length).toBeGreaterThan(0);
    for (const r of out.relations) expect(r.event_time).toBe("2024-01-02T03:04:05Z");
    const facts = cli([...kuzu, "--namespace", "cli_dated", "insert", "facts", "-", "--event-time", "2020-05-01"], {
      input: JSON.stringify(A_KNOWS_B),
    }).out as { relations: Array<{ event_time: string }> };
    expect(facts.relations[0]!.event_time).toBe("2020-05-01T00:00:00Z");
    const basic = cli([...kuzu, "--namespace", "cli_dated", "insert", "text", "Acme acquired Globex."], {
      env: { SELFGRAPH_LLM_PROVIDER: "", SELFGRAPH_LLM_MODEL: "" },
    });
    expect(basic.err).toContain("for model-based extraction, pass --llm-provider and --llm-model");
    expect(JSON.stringify(basic.out)).not.toContain("SelfGraph options");
  });

  it("sets, keeps, and clears decision fields, and rejects empty updates", () => {
    const ns = ["--namespace", "cli_update"];
    seed(ns, "a", "b", "c");
    const rel = (cli([...kuzu, ...ns, "relation", "create", "t:a", "KNOWS", "t:b"]).out as { id: string }).id;
    const correct = ["relation", "correct", rel, "--event-time", "2022-01-01", "--revision", "1"];
    const corrected = cli([...kuzu, ...ns, ...correct]);
    expect(corrected.out).toMatchObject({ relation: { event_time: "2022-01-01T00:00:00Z" }, changed: [] });
    const pref = (cli([...kuzu, ...ns, "preference", "create", "t:a", "likes", "t:b"]).out as { id: string }).id;
    const decision = (...args: string[]) => cli([...kuzu, ...ns, "decision", ...args]);
    const update = (...args: string[]) => decision("update", "decision:d", ...args);
    const created = decision(
      ...["create", "D", "--id", "decision:d", "--step", rel, "--summary", "s", "--rationale", "r", "--actor", "t:a"],
      ...["--alternative", "t:c", "--event-time", "2024-05-06T00:00:00+00:00"],
    );
    expect(created.out).toMatchObject({ alternative_entities: ["t:c"], event_time: "2024-05-06T00:00:00Z" });
    const moved = { alternative_entities: ["t:a", "t:b"], event_time: "2023-01-01T00:00:00Z" };
    const event = ["--event-time", "2023-01-01T00:00:00+00:00"];
    expect(update("--alternative", "t:a", "--alternative", "t:b", ...event).out).toMatchObject(moved);
    expect(update("--title", "D2").out).toMatchObject(moved);
    for (const args of [
      ["entity", "update", "t:a"],
      ["relation", "update", rel],
      ["preference", "update", pref],
      ["decision", "update", "decision:d"],
    ]) {
      const res = cli([...kuzu, ...ns, ...args]);
      expect(res.code).toBe(2);
      expect(res.err).toContain("nothing to update");
    }
    expect(update("--summary", "x", "--clear", "summary").err).toContain(
      "decisions.update cannot both set and clear 'summary'",
    );
    const cleared = update("--clear", "summary", "--clear", "actor_entity");
    expect(cleared.out).toMatchObject({ summary: null, actor_entity: null, rationale: "r" });
    expect(update("--clear", "event_time").out).toMatchObject({ event_time: null });
    const noAlternatives = update("--clear", "alternative_entities");
    expect(noAlternatives.out).toMatchObject({ alternative_entities: [], steps: [{ relation_id: rel }] });
    expect(update("--clear", "steps").out).toMatchObject({ steps: [] });
    expect(decision("create", "No steps").out).toMatchObject({ steps: [] });
  });

  it("merges with --resolver and reverses with entity unmerge", () => {
    const ns = ["--namespace", "cli_resolution"];
    const robert = JSON.stringify({ entities: [{ type: "Person", name: "Robert", aliases: ["Bob"] }] });
    expect(cli([...kuzu, ...ns, "insert", "facts", "-"], { input: robert }).code).toBe(0);
    const bob = JSON.stringify({ entities: [{ type: "Person", name: "Bob" }] });
    const res = cli([...kuzu, ...ns, "insert", "facts", "-", "--resolver", "default"], { input: bob });
    const mergeId = (res.out as { merges: Array<{ id: string }> }).merges[0]!.id;
    const listed = cli([...kuzu, ...ns, "entity", "merges", "person:robert"]).out as { items: Array<{ id: string }> };
    expect(listed.items.map((m) => m.id)).toEqual([mergeId]);
    const out = cli([...kuzu, ...ns, "entity", "unmerge", mergeId]).out as { entity: { id: string } };
    expect(out.entity.id).toBe("person:bob");
  });

  it("prints relation and preference versions as one page", () => {
    const ns = ["--namespace", "cli_versions_page"];
    seed(ns, "a", "b");
    const rel = (cli([...kuzu, ...ns, "relation", "create", "t:a", "KNOWS", "t:b"]).out as { id: string }).id;
    const pref = (cli([...kuzu, ...ns, "preference", "create", "t:a", "likes", "t:b"]).out as { id: string }).id;
    for (const [kind, id] of [
      ["relation", rel],
      ["preference", pref],
    ]) {
      const out = cli([...kuzu, ...ns, kind!, "versions", id!]).out as Page<{ id: string }>;
      expect([out.items.map((v) => v.id), out.next_cursor]).toEqual([[id], null]);
    }
  });

  it("finds entities by name or alias with entity find", () => {
    const ns = ["--namespace", "cli_find"];
    cli([...kuzu, ...ns, "entity", "create", "--name", "Ann Lee", "--type", "Person", "--alias", "Ann"]);
    cli([...kuzu, ...ns, "entity", "create", "--name", "Ann", "--type", "Company"]);
    const hits = (args: string[]) =>
      (
        cli([...kuzu, ...ns, "entity", "find", ...args]).out as Page<{ entity: { id: string }; matched: string }>
      ).items.map((m) => [m.entity.id, m.matched]);
    expect(hits(["ANN"])).toEqual([
      ["company:ann", "name"],
      ["person:ann-lee", "alias"],
    ]);
    expect(hits(["ann", "--type", "person", "--limit", "1"])).toEqual([["person:ann-lee", "alias"]]);
    expect(hits(["Anne Lee", "--fuzzy"])).toEqual([["person:ann-lee", "similarity"]]);
    cli([...kuzu, ...ns, "entity", "update", "company:ann", "--external-id", "crm=42"]);
    expect(hits(["--external-id", "crm=42"])).toEqual([["company:ann", "external_id"]]);
    const bad = cli([...kuzu, ...ns, "entity", "find", "ann", "--limit", "0"]);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("limit must be >= 1, got 0");
  });

  it("updates and deletes several entities and relations with update-many and delete-many", () => {
    const ns = [...kuzu, "--namespace", "cli_bulk"];
    cli([...ns, "entity", "create", "--name", "A", "--type", "T"]);
    cli([...ns, "entity", "create", "--name", "B", "--type", "T"]);
    cli([...ns, "relation", "create", "t:a", "KNOWS", "t:b", "--id", "relation:ab"]);
    const updates = JSON.stringify([
      { id: "t:a", aliases: ["Ay"] },
      { id: "t:b", aliases: ["Bee"] },
    ]);
    const updated = cli([...ns, "entity", "update-many", "-"], { input: updates }).out as Array<{ aliases: string[] }>;
    expect(updated.map((e) => e.aliases)).toEqual([["Ay"], ["Bee"]]);
    const rel = JSON.stringify([{ id: "relation:ab", set_properties: { since: 2020 } }]);
    const relations = cli([...ns, "relation", "update-many", "-"], { input: rel }).out as Array<{
      properties: Record<string, unknown>;
    }>;
    expect(relations[0]!.properties.since).toBe(2020);
    const gone = cli([...ns, "relation", "delete-many", "relation:ab", "relation:zz"]).out as Record<string, number>;
    expect(gone.deleted_relation_versions).toBe(2);
    const left = cli([...ns, "entity", "delete-many", "t:a", "t:b", "t:zz"]).out as Record<string, number>;
    expect(left.deleted_entities).toBe(2);
  });

  it("plans maintenance unless --apply, and decays relevance", () => {
    const ns = ["--namespace", "cli_maintenance"];
    const run = (...args: string[]) => cli([...kuzu, ...ns, "maintenance", ...args]);
    for (const action of [["decay"], ["prune", "--min-relevance", "0.1"], ["dedupe-relations"]]) {
      expect(run(...action).code).toBe(0);
    }
    seed(ns, "A");
    const soon = new Date(Date.now() + 40_000).toISOString();
    const plan = run("prune", "--older-than", soon);
    expect(plan.out).toMatchObject({ dry_run: true, entity_ids: ["t:a"] });
    expect(plan.out).not.toHaveProperty("deleted");
    const dedupe = run("dedupe-relations");
    expect(dedupe.out).toMatchObject({ dry_run: true, groups: [] });
    expect(dedupe.out).not.toHaveProperty("deleted");
    const unscored = run("prune", "--min-relevance", "0.5");
    expect(unscored.err).toBe("");
    expect((unscored.out as { note: string }).note).toMatch(/run maintenance decay --apply first$/);
    const decay = run("decay", "--half-life-days", "7", "--apply");
    expect(decay.out).toMatchObject({ dry_run: false, updated_entities: 1 });
    const applied = run("prune", "--older-than", soon, "--apply");
    expect(applied.out).toMatchObject({ dry_run: false, deleted: { deleted_entities: 1 } });
  });

  it("pages evidence and takes the parity flags", () => {
    const ns = [...kuzu, "--namespace", "cli_parity"];
    for (const source of ["s1", "s2"]) {
      expect(
        cli([...ns, "insert", "facts", "-", "--source-id", source], { input: JSON.stringify(A_KNOWS_B) }).code,
      ).toBe(0);
    }
    type EvidencePage = { items: Array<{ source_id: string; quote: string | null }>; next_cursor: string | null };
    const first = cli([...ns, "entity", "evidence", "t:a", "--limit", "1"]).out as EvidencePage;
    const rest = cli([...ns, "entity", "evidence", "t:a", "--cursor", first.next_cursor!]).out as EvidencePage;
    expect([...first.items, ...rest.items].map((e) => e.source_id).sort()).toEqual(["s1", "s2"]);
    const evidence = '{"source_id": "doc-1", "quote": "A knows B"}';
    const id = "relation:ab";
    expect(cli([...ns, "relation", "update", id, "--set", "w=2", "--evidence", evidence]).code).toBe(0);
    const ev = cli([...ns, "relation", "evidence", id]).out as EvidencePage;
    expect(Object.fromEntries(ev.items.map((e) => [e.source_id, e.quote]))).toEqual({
      s1: null,
      s2: null,
      "doc-1": "A knows B",
    });
    const versions = cli([...ns, "relation", "versions", id, "--oldest-first"]).out as Page<{ revision: number }>;
    expect(versions.next_cursor).toBeNull();
    expect(versions.items.map((v) => v.revision)).toEqual([1, 2]);
    const updated = cli([...ns, "relation", "update", id, "--prop", "v=3", "--remove-prop", "w"]);
    expect(updated.out).toMatchObject({ properties: { v: 3 } });
    const note = '{"source_id": "doc-2", "quote": "A no longer knows B"}';
    expect(cli([...ns, "relation", "end", id, "--evidence", note]).out).toMatchObject({
      is_current: false,
      invalidated_by: null,
      source_count: 4,
    });
    const endEv = cli([...ns, "relation", "evidence", id]).out as EvidencePage;
    expect(endEv.items.map((e) => e.quote)).toContain("A no longer knows B");
    const retrieved = cli([...ns, "retrieve", "who", "knows", "B", "--k", "5"]).out as { query: string };
    expect(retrieved.query).toBe("who knows B");
    const context = cli([...ns, "retrieve", "A", "--context-only"]);
    expect(context.code).toBe(0);
    expect(typeof context.out === "string" && context.out.includes("A")).toBe(true);
    const text = cli([...ns, "insert", "text", "Ann met Bob.", "--metadata", "a=1", "--metadata", '{"b": "x"}']);
    expect(text.code).toBe(0);
    expect(cli([...ns, "query", "RETURN $a AS a", "--param", "a=1", "--param", "b=2"]).out).toMatchObject({
      rows: [{ a: 1 }],
    });
  });

  it("imports and exports Neo4j graph schemas and warns about unknown types", () => {
    const neo = {
      node_types: [
        { label: "Person", description: "", properties: [{ name: "name", type: "STRING", description: "" }] },
      ],
      relationship_types: [{ label: "KNOWS", description: "", properties: [] }],
      patterns: [["Person", "KNOWS", "Person"]],
      constraints: [{ type: "EXISTENCE", property_names: ["name"], node_type: "Person" }],
    };
    const imported = cli([...kuzu, "schema", "import", "--from", "neo4j", "-"], { input: JSON.stringify(neo) });
    expect(imported.code).toBe(0);
    expect(imported.out).toMatchObject({ entities: [{ name: "Person" }], relations: [{ type: "KNOWS" }] });
    const path = join(dir, "schema.json");
    writeFileSync(path, JSON.stringify(imported.out));
    expect(cli([...kuzu, "--schema", path, "schema", "export", "--to", "neo4j"]).out).toEqual(neo);
    const none = cli([...kuzu, "schema"]);
    expect(none.out).toBeNull();
    expect(none.err).toContain("no schema set; pass --schema FILE or SELFGRAPH_SCHEMA");
    const bare = cli([...kuzu, "schema", "import", "-"], { input: JSON.stringify(neo) });
    expect(bare.out).toEqual(imported.out);
    expect(cli([...kuzu, "--schema", path, "schema", "export"]).out).toEqual(neo);

    const schema = JSON.stringify({ entities: [{ name: "Person" }] });
    expect(cli([...kuzu, "--schema", schema, "schema"]).out).toMatchObject({ entities: [{ name: "Person" }] });
    expect(cli([...kuzu, "schema", "import", "-"], { input: schema }).err).toContain(
      "looks like a SelfGraph schema, not a Neo4j one",
    );
    const warned = cli([...kuzu, "--namespace", "cli_warn", "--schema", schema, "insert", "facts", "-"], {
      input: JSON.stringify({
        entities: [
          { name: "B", type: "Company" },
          { name: "C", type: "Company" },
        ],
      }),
    });
    expect(warned.err).toBe(
      "selfgraph: unknown_entity_type: entity company:b has unknown type 'Company'\n" +
        `hint: ${WARNING_HINTS.unknown_entity_type}\n` +
        "selfgraph: unknown_entity_type: entity company:c has unknown type 'Company'\n",
    );
    expect(warned.out).toMatchObject({ warnings: [{ code: "unknown_entity_type" }, { code: "unknown_entity_type" }] });
  });

  it("explains a retired relation on get and supersedes from now on create", () => {
    const schema = join(dir, "employer.json");
    writeFileSync(schema, JSON.stringify(SINGLE_EMPLOYER));
    const g = ["--store", "kuzu", "--uri", join(dir, "retired.kuzu"), "--schema", schema];
    const facts = join(dir, "ann.json");
    writeFileSync(facts, JSON.stringify(ANN_AT_ACME));
    expect(cli([...g, "insert", "facts", facts]).code).toBe(0);
    const made = cli([
      ...g,
      "relation",
      "create",
      "person:ann",
      "WORKS_AT",
      "company:globex",
      "--contradiction",
      "supersede",
    ]);
    expect(made.code).toBe(0);
    const acme = (
      cli([...g, "relation", "list", "--include-invalidated"]).out as {
        items: Array<{ id: string; invalidated_by: string | null }>;
      }
    ).items.find((r) => r.invalidated_by !== null);
    expect(acme?.invalidated_by).toBe((made.out as { id: string }).id);
    const res = cli([...g, "relation", "get", acme!.id]);
    expect(res.code).toBe(2);
    expect(res.err).toContain(
      `error[relation_invalidated]: relation ${acme!.id} was invalidated by ${acme!.invalidated_by} at `,
    );
    expect(res.err).toContain("; use relation versions or relation list --include-invalidated");
    const none = cli([...g, "relation", "versions", "relation:ghost"]);
    expect([none.code, none.err]).toEqual([
      1,
      cliError(
        "not_found",
        "Relation 'relation:ghost' does not exist in namespace 'default'",
        "selfgraph relation versions",
      ),
    ]);
  });

  it("takes connection flags after the subcommand and parses time flags", () => {
    const ns = ["--namespace", "cli_late"];
    expect(cli(["entity", "create", "--name", "A", "--type", "T", ...kuzu, ...ns]).code).toBe(0);
    expect(cli([...kuzu, "entity", "get", "t:a", ...ns]).out).toMatchObject({ id: "t:a" });
    expect(cli([...kuzu, ...ns, "entity", "get", "t:a", "--namespace", "other"]).code).toBe(1);
    seed(ns, "b");
    const event = ["--event-time", "2024-01-02T03:04:05Z"];
    const rel = cli([...kuzu, ...ns, "relation", "create", "t:a", "KNOWS", "t:b", ...event]);
    expect(rel.out).toMatchObject({ event_time: "2024-01-02T03:04:05Z" });
    expect(cli([...kuzu, ...ns, "retrieve", "A", "--as-of", "2000-01-01"]).code).toBe(0);
  });

  it("describes every subcommand, words maintenance and entity help, and prints each default once", () => {
    const program = buildParser();
    const sub = (name: string) => program.commands.find((c) => c.name() === name)!;
    for (const group of ["entity", "relation", "preference", "decision"]) {
      for (const c of sub(group).commands) expect(c.description(), `${group} ${c.name()}`).not.toBe("");
    }
    const option = (group: string, action: string, flag: string) =>
      sub(group)
        .commands.find((c) => c.name() === action)!
        .options.find((o) => o.long === flag)!.description;
    expect(sub("maintenance").description()).toBe(
      "score relevance (decay), prune once or on a schedule (run), deduplicate relations, migrate-attributes, rename-type, or list duplicate-entities",
    );
    expect(option("entity", "create", "--prop")).toContain("zip='\"12345\"' keeps text");
    expect(option("entity", "list", "--name")).toBe("exact, case-sensitive match on the current name");
    expect(option("entity", "update", "--type")).toBe(
      "change the type's case or spacing only; use entity retype for a new type",
    );
    expect(option("relation", "update", "--remove")).toContain("ignored if absent");
    expect(option("entity", "create", "--prop")).toContain("KEY=VALUE, VALUE parsed as JSON");
    expect(option("preference", "update", "--clear")).toContain("strength, about_entity");
    const help = sub("retrieve").helpInformation();
    expect(help).toContain("(default: 3)");
    expect(help).not.toMatch(/\(default \d+\)/);
  });

  it("writes a large result through a pipe in full and exits quietly when the reader closes", () => {
    const ns = ["--namespace", "cli_pipe"];
    const entities = Array.from({ length: 600 }, (_, i) => ({
      type: "T",
      name: `Entity number ${i} with a long name`,
    }));
    expect(cli([...kuzu, ...ns, "insert", "facts", "-"], { input: JSON.stringify({ entities }) }).code).toBe(0);
    const args = [CLI, ...kuzu, ...ns, "entity", "list", "--limit", "1000"].map((a) => `'${a}'`).join(" ");
    const env = { ...process.env, ...ENV };
    const full = spawnSync("sh", ["-c", `'${process.execPath}' ${args} | wc -c`], { encoding: "utf8", env });
    expect(Number(full.stdout.trim())).toBeGreaterThan(65536);
    const closed = spawnSync(
      "bash",
      [
        "-c",
        `'${process.execPath}' ${args} | '${process.execPath}' -e 'process.stdin.destroy()'; echo "status=\${PIPESTATUS[0]}"`,
      ],
      {
        encoding: "utf8",
        env,
      },
    );
    expect(closed.stderr).toBe("");
    expect(closed.stdout.trim()).toBe("status=141");
  });

  it("reads '-' from a pipe whose writer sends the rest of its input later", () => {
    const ns = ["--namespace", "cli_slow_stdin"];
    const facts = JSON.stringify(A_KNOWS_B);
    const half = Math.floor(facts.length / 2);
    const writer = `process.stdout.write(${JSON.stringify(facts.slice(0, half))}); setTimeout(() => process.stdout.write(${JSON.stringify(facts.slice(half))}), 2500);`;
    const args = [CLI, ...kuzu, ...ns, "insert", "facts", "-"].map((a) => `'${a}'`).join(" ");
    const res = spawnSync(
      "sh",
      ["-c", `'${process.execPath}' -e '${writer.replaceAll("'", "'\\''")}' | '${process.execPath}' ${args}`],
      { encoding: "utf8", env: { ...process.env, ...ENV } },
    );
    expect(res.stderr).not.toContain("error[");
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout).relations).toHaveLength(1);
  });
});

it("namespace_from keeps one graph per branch or worktree", () => {
  const base = mkdtempSync(join(dir, "branches-"));
  const [root, linked] = [join(base, "repo"), join(base, "linked")];
  mkdirSync(join(root, "docs"), { recursive: true });
  let cwd = join(root, "docs");
  const env: Record<string, string | undefined> = {
    ...ENV,
    HOME: base,
    USERPROFILE: base,
    GIT_CEILING_DIRECTORIES: base,
    SELFGRAPH_NAMESPACE_FROM: "branch",
  };
  for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) env[key] ??= undefined;
  const git = (...args: string[]) => {
    const vars = Object.fromEntries(
      Object.entries({ ...process.env, ...env }).filter(([, value]) => value !== undefined),
    );
    const done = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, env: vars });
    expect(done.status, String(done.stderr)).toBe(0);
  };
  const run = (...args: string[]) => runCli(["--store", "kuzu", "--uri", join(base, "g.kuzu"), ...args], { cwd, env });
  const ok = <T>(...args: string[]) => {
    const done = run(...args);
    expect(done.code, done.err).toBe(0);
    return done.out as T;
  };
  const active = (...args: string[]) => ok<{ namespace: string }>(...args, "init").namespace;
  const stored = () =>
    ok<{ namespaces: { namespace: string }[] }>("namespaces").namespaces.map(({ namespace }) => namespace);
  const refused = (message: string, ...args: string[]) => {
    const done = run(...args);
    expect([done.code, done.err.includes("field: namespace_from")]).toEqual([2, true]);
    expect(done.err).toContain(message);
  };

  ok("version");
  refused("not a git repository", "init");
  git("init", "-q", "-b", "main", root);
  ok("entity", "create", "--name", "Ann", "--type", "Person");
  git("commit", "-q", "--allow-empty", "-m", "one");
  git("switch", "-q", "-c", "fix/a@b");
  const gone = "default:branch:fix/a@b";
  expect(active()).toBe(gone);
  expect(active("--namespace", "team")).toBe("team:branch:fix/a@b");
  expect(ok("entity", "list")).toMatchObject({ items: [] });
  ok("entity", "create", "--name", "Bob", "--type", "Person");
  expect(stored()).toEqual([gone, "default:branch:main"]);

  git("worktree", "add", "-q", "--detach", linked);
  cwd = linked;
  refused("HEAD is detached", "entity", "create", "--name", "Cy", "--type", "Person");
  expect(active("--namespace-from", "worktree")).toMatch(/^default:worktree:linked-[0-9a-f]{12}$/);
  cwd = join(root, "docs");
  expect(active("--namespace-from", "worktree")).toMatch(/^default:worktree:repo-[0-9a-f]{12}$/);

  git("switch", "-q", "main");
  const drop = ["drop-namespace", "--yes", "--confirm", gone];
  expect(ok("--namespace-from", "off", "--namespace", gone, ...drop)).toMatchObject({ entities: 1 });
  expect(stored()).toEqual(["default:branch:main"]);
  expect(ok("entity", "list")).toMatchObject({ items: [{ name: "Ann" }] });
  writeFileSync(join(root, ".git/HEAD"), Buffer.from("ref: refs/heads/a\xff\n", "latin1"));
  refused("branch's name is not valid UTF-8", "init");
  env.SELFGRAPH_NAMESPACE_FROM = "tag";
  refused("error[invalid_setting]: namespace_from must be one of branch, worktree, off, got 'tag'", "version");
});

describe("CLI help, aliases, and completion", () => {
  it("describes every command, argument, and flag, and wraps the help", () => {
    const pages = [buildParser() as unknown as Command];
    for (const page of pages) {
      expect(page.description(), page.name()).not.toBe("");
      for (const arg of page.registeredArguments) expect(arg.description, `${page.name()} ${arg.name()}`).not.toBe("");
      for (const option of page.options) expect(option.description, `${page.name()} ${option.flags}`).not.toBe("");
      pages.push(...page.commands);
    }
    const help = cli(["--help"]).out as string;
    expect(help).toContain("examples:");
    expect(Math.max(...help.split("\n").map((line) => line.length))).toBeLessThanOrEqual(80);
    const sync = cli(["sync", "--help"]).out as string;
    expect(sync).not.toContain("(default: [])");
    expect(sync).toContain(
      "sync notes --extraction off\n\n--extraction off, or SELFGRAPH_EXTRACTION=off, stores the text and extracts\nnothing\n",
    );
  });

  it("suggests a command, takes the flag aliases, and refuses a write with query --read-only", () => {
    const file = join(tempDir("sg-cli-alias-"), "graph.kuzu");
    const kuzu = ["--store", "kuzu", "--uri", file, "--output", "json"];
    expect(cli([...kuzu, "serch", "Ann"]).err.split("\n")[0]).toMatch(/; did you mean 'search'\?$/);
    expect(cli([...kuzu, "upsert", "facts", "-"], { input: JSON.stringify(A_KNOWS_B) }).code).toBe(0);
    expect(
      (cli([...kuzu, "relation", "list", "--relation-type", "KNOWS"]).out as { items: unknown[] }).items,
    ).toHaveLength(1);
    expect((cli([...kuzu, "search", "a", "b", "--limit", "1"]).out as { hits: unknown[] }).hits).toHaveLength(1);
    expect(cli([...kuzu, "diff", "--since", "1d"]).out).toHaveProperty("entities_created");
    const write = cli([...kuzu, "query", "MATCH (n) DETACH DELETE n", "--read-only"]);
    expect([write.code, write.err.split("\n")[0]]).toEqual([
      2,
      "error[read_only_query]: query is read-only and refused DETACH; to write, run it without --read-only " +
        "(or SELFGRAPH_READ_ONLY), and backtick-quote a name that is only an alias. " +
        "https://github.com/hydra-db/selfgraph/blob/main/docs/mcp.md lists every blocked keyword.",
    ]);
    expect(cli([...kuzu, "query", "RETURN 'open", "--read-only"]).err.split("\n")[0]).toBe(
      "error[read_only_query]: query is read-only and refuses a query that engines can read in different ways: " +
        "close the string, backtick name, or block comment that has no end",
    );
    expect(cli([...kuzu, "sync", dir, "--watch-interval", "1m"]).err).toContain("--watch-interval needs --watch");
  });

  it("prints completion scripts that complete commands and flags", () => {
    const script = join(tempDir("sg-cli-completion-"), "c.bash");
    writeFileSync(script, cli(["completion", "bash"]).out as string);
    const lines = [
      "selfgraph ent",
      "selfgraph entity create --na",
      "selfgraph --store sqlite rel",
      "selfgraph --namespace entity rel",
      "selfgraph entity --namespace list cre",
      "selfgraph install --remove --glo",
      "selfgraph --namespace ent",
    ];
    const shell = `source ${script}; for line in ${lines.map((l) => `'${l}'`).join(" ")}; do read -ra COMP_WORDS <<<"$line"; COMP_CWORD=$((\${#COMP_WORDS[@]}-1)); _selfgraph; echo "\${COMPREPLY[*]}"; done`;
    if (process.platform !== "win32") {
      expect(spawnSync("bash", ["-c", shell], { encoding: "utf8" }).stdout.split("\n")).toEqual([
        "entity",
        "--name",
        "relation",
        "relation",
        "create",
        "--global",
        "",
        "",
      ]);
    }
    expect(cli(["completion", "zsh"]).out).toMatch(
      /^autoload -U \+X bashcompinit && bashcompinit\n_selfgraph_words\(\)/,
    );
    expect(cli(["completion", "fish"]).out).toContain("        case 'entity create'\n");
    const message = "shell got 'tcsh'; choose from bash, zsh, fish";
    expect(cli(["completion", "tcsh"]).err).toBe(
      cliError("invalid_argument", message, "selfgraph completion", "shell"),
    );
  });
});

describe("CLI settings", () => {
  it("rejects an empty or blank namespace and defaults an unset one", () => {
    const neo4j: GraphSettings = { ...DEFAULT_SETTINGS, store: "neo4j", uri: "bolt://localhost:7687" };
    for (const namespace of ["", "   "]) {
      expect(() => buildGraph({ ...neo4j, namespace })).toThrow(ValidationError);
    }
    const fromEnv = settingsFromEnv({ store: "neo4j", uri: "bolt://localhost:7687" }, { SELFGRAPH_NAMESPACE: "" });
    expect(() => buildGraph(fromEnv)).toThrow(/namespace cannot be empty/);
    expect(buildGraph({ ...neo4j, namespace: undefined as never }).namespace).toBe("default");
  });

  it("counts an empty variable as unset except the uri and the namespace", () => {
    const keys = ["contradiction", "resolver", "schema", "instructions", "prompts"] as const;
    const env = Object.fromEntries(keys.map((key) => [`SELFGRAPH_${key.toUpperCase()}`, ""]));
    const checked = checkSettings(settingsFromEnv({ store: "kuzu", uri: "x.kuzu" }, env));
    expect(keys.map((key) => checked[key])).toEqual([null, null, null, null, null]);
    for (const key of ["uri", "namespace"]) {
      const settings = settingsFromEnv({ store: "kuzu" }, { [`SELFGRAPH_${key.toUpperCase()}`]: "" });
      expect(() => checkSettings(settings)).toThrow(expect.objectContaining({ field: key }));
    }
  });

  it("names the field of a bad setting and the variable it came from", () => {
    const bad = { level: "huge", max_tier: "huge", schema_mode: "loose", contradiction: "x", resolver: "x" };
    for (const [key, value] of Object.entries({ ...bad, namespace: " team" })) {
      const name = `SELFGRAPH_${key.toUpperCase()}`;
      vi.stubEnv(name, value);
      try {
        expect(() => checkSettings(settingsFromEnv({ store: "kuzu", uri: "x.kuzu" }))).toThrow(
          expect.objectContaining({ field: key, message: expect.stringMatching(new RegExp(` \\(from ${name}\\)$`)) }),
        );
      } finally {
        vi.unstubAllEnvs();
      }
    }
    expect(() => checkSettings({ ...DEFAULT_SETTINGS, store: "kuzu", uri: "x.kuzu", level: "huge" })).toThrow(
      expect.objectContaining({ field: "level", message: "level must be one of light, balanced, max, got 'huge'" }),
    );
  });

  it("names the variable of a setting read from JSON or used later", () => {
    const settings = { store: "kuzu", uri: "x.kuzu" };
    const failure = (name: string, value: string, run: () => unknown) => {
      vi.stubEnv(name, value);
      try {
        run();
      } catch (exc) {
        const { field, message } = exc as ValidationError;
        return [field, message.split(` (from ${name})`).length - 1];
      } finally {
        vi.unstubAllEnvs();
      }
      return null;
    };
    const missing = "missing-settings.json";
    for (const key of ["schema", "instructions", "prompts", "llm_tasks"]) {
      for (const value of [missing, "{"]) {
        const found = failure(`SELFGRAPH_${key.toUpperCase()}`, value, () => checkSettings(settingsFromEnv(settings)));
        expect(found, `${key} ${value}`).toEqual([key, 1]);
      }
    }
    const check = (extra = {}) => checkSettings(settingsFromEnv({ ...settings, ...extra }));
    expect(failure("SELFGRAPH_SCHEMA", '{"x": 1}', check)).toEqual(["x", 1]);
    expect(failure("SELFGRAPH_LLM_MODEL", "bogus/x", check)).toEqual(["llm_model", 1]);
    expect(failure("SELFGRAPH_LLM_PROVIDER", "bogus", () => check({ llm_model: "x" }))).toEqual(["llm_provider", 1]);
    const open = () => buildGraph(settingsFromEnv({ store: "neo4j" }));
    expect(failure("SELFGRAPH_URI", "nonsense", open)).toEqual(["uri", 1]);
    expect(cli(["--store", "kuzu", "--uri", "x.kuzu", "version"], { env: { SELFGRAPH_OUTPUT: "yaml" } }).err).toContain(
      "output must be one of auto, json, text, got 'yaml' (from SELFGRAPH_OUTPUT)\n",
    );
  });

  it("warns about a misspelt variable in fromEnv", async () => {
    const logged: string[] = [];
    const previous = setLogger((message) => logged.push(message));
    vi.stubEnv("SELFGRAPH_NAMESPCE", "team");
    try {
      const graph = SelfGraph.fromEnv({ store: "kuzu", uri: ":memory:" });
      expect(graph.namespace).toBe("default");
      await graph.close();
    } finally {
      vi.unstubAllEnvs();
      setLogger(previous);
    }
    expect(logged).toContain(
      "SELFGRAPH_NAMESPCE is not a selfgraph setting and is ignored; did you mean 'SELFGRAPH_NAMESPACE'?",
    );
  });

  it("ignores letter case in choice settings from the environment", () => {
    const s = settingsFromEnv(
      {},
      {
        SELFGRAPH_LEVEL: "MAX",
        SELFGRAPH_MAX_TIER: "Balanced",
        SELFGRAPH_SCHEMA_MODE: "Strict",
        SELFGRAPH_RESOLVER: "Fuzzy",
        SELFGRAPH_CONTRADICTION: "WARN",
        SELFGRAPH_EXTRACTION: "OFF",
      },
    );
    expect([s.level, s.max_tier, s.schema_mode, s.resolver, s.contradiction, s.extraction]).toEqual([
      "max",
      "balanced",
      "strict",
      "fuzzy",
      "warn",
      "off",
    ]);
    expect(settingsFromEnv({ level: "MAX" as never }, {}).level).toBe("MAX");
    vi.stubEnv("SELFGRAPH_LEVEL", "HUGE");
    try {
      expect(() => checkSettings(settingsFromEnv({ store: "kuzu", uri: "x.kuzu" }))).toThrow(
        /got 'huge' \(from SELFGRAPH_LEVEL\)$/,
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses a ~user store path instead of making a folder named after it", () => {
    expect(() => databasePath("~user/x.sqlite")).toThrow(
      expect.objectContaining({ code: "invalid_setting", field: "uri", message: expect.stringContaining("~user") }),
    );
    expect(databasePath("~/x.sqlite")).toBe(join(homedir(), "x.sqlite"));
  });

  it("refuses new namespace names that hide or split text, and keeps existing ones usable", async () => {
    const store = new KuzuStore(":memory:");
    for (const [ns, reason] of [
      ["te\u200bam", "holds an invisible character"],
      ["cafe\u0301", "is not in Unicode NFC form"],
      ["x".repeat(1100), "namespace is too long (1100 bytes)"],
    ] as const) {
      await expect(new SelfGraph(store, { namespace: ns }).entities.create("Ana", "Person")).rejects.toThrow(
        expect.objectContaining({ field: "namespace", message: expect.stringContaining(reason) }),
      );
    }
    await store.initialize();
    await store.upsertNode("te\u200bam", "Tombstone", "tombstone:x", { id: "tombstone:x" });
    await expect(new SelfGraph(store, { namespace: "te\u200bam" }).initialize()).resolves.toBeUndefined();
    await store.close();
  });

  it("lets a given LLM key ignore both key variables", async () => {
    const env = {
      SELFGRAPH_LLM_API_KEY: "sk-fake-env",
      SELFGRAPH_LLM_API_KEY_ENV: "NOPE_UNSET",
      MY_KEY: "sk-fake-named",
    };
    const pick = (s: GraphSettings) => [s.llm_api_key, s.llm_api_key_env];
    expect(pick(settingsFromEnv({}, env))).toEqual(["sk-fake-env", "NOPE_UNSET"]);
    expect(pick(settingsFromEnv({ llm_api_key: "sk-fake-flag" }, env))).toEqual(["sk-fake-flag", null]);
    expect(pick(settingsFromEnv({ llm_api_key_env: "MY_KEY" }, env))).toEqual([null, "MY_KEY"]);
    expect(pick(settingsFromEnv({ llm_api_key: "sk-fake-flag", llm_api_key_env: "MY_KEY" }, env))).toEqual([
      "sk-fake-flag",
      "MY_KEY",
    ]);
    const llm = { store: "kuzu", uri: join(dir, "key.kuzu"), llm_provider: "openai", llm_model: "gpt-4o-mini" };
    vi.stubEnv("SELFGRAPH_LLM_API_KEY_ENV", "NOPE_UNSET");
    try {
      await SelfGraph.fromEnv({ ...llm, llm_api_key: "sk-fake-flag" }).close();
    } finally {
      vi.unstubAllEnvs();
    }
    const flags = ["--store", "kuzu", "--uri", llm.uri, "--llm-provider", "openai", "--llm-model", "gpt-4o-mini"];
    expect(cli([...flags, "--llm-api-key", "sk-fake-flag", "entity", "list"], { env }).code).toBe(0);
    const res = cli([...flags, "entity", "list"], { env });
    expect(res.code).toBe(1);
    expect(res.err).toContain("NOPE_UNSET, named by --llm-api-key-env (or SELFGRAPH_LLM_API_KEY_ENV)");
  });

  it("reads the store login from the variable auth_env names", () => {
    const env = {
      SELFGRAPH_AUTH: "neo4j:from-env",
      SELFGRAPH_AUTH_ENV: "TEAM_DB_LOGIN",
      TEAM_DB_LOGIN: "neo4j:named",
    };
    const pick = (s: GraphSettings) => [s.auth, s.auth_env];
    expect(pick(settingsFromEnv({}, env))).toEqual(["neo4j:from-env", "TEAM_DB_LOGIN"]);
    expect(pick(settingsFromEnv({ auth: "neo4j:flag" }, env))).toEqual(["neo4j:flag", null]);
    const neo4j = settingsFromEnv({ store: "neo4j", uri: "bolt://127.0.0.1:1" }, env);
    expect(() => checkSettings({ ...neo4j, auth_env: "bad name" })).toThrow(
      expect.objectContaining({ code: "invalid_setting", field: "auth_env" }),
    );
    vi.stubEnv("TEAM_DB_LOGIN", " ");
    try {
      expect(() => buildStore(neo4j)).toThrow(
        expect.objectContaining({ code: "store_auth_failed", field: "auth_env" }),
      );
    } finally {
      vi.unstubAllEnvs();
    }
    const res = cli(["--store", "neo4j", "--uri", "bolt://127.0.0.1:1", "entity", "list"], {
      env: { ...env, TEAM_DB_LOGIN: "" },
    });
    expect(res.code).toBe(1);
    expect(res.err).toContain(
      "no store login: TEAM_DB_LOGIN, named by --auth-env (or SELFGRAPH_AUTH_ENV), is unset, empty or blank",
    );
    expect(res.err).not.toContain("from-env");
    const named = cli(["--store", "neo4j", "--uri", "bolt://127.0.0.1:1", "drop-namespace", "--yes"], {
      env: { SELFGRAPH_AUTH_ENV: "SELFGRAPH_AUT", SELFGRAPH_AUT: " " },
    });
    expect(named.err).toContain("no store login: SELFGRAPH_AUT");
    expect(named.err).not.toContain("SELFGRAPH_AUT is not a selfgraph setting");
  });

  it("resolves the store kind", () => {
    expect(storeKind({ ...DEFAULT_SETTINGS })).toBe("hydradb");
    expect(storeKind({ ...DEFAULT_SETTINGS, uri: "bolt://x:1" })).toBe("hydradb");
    expect(storeKind({ ...DEFAULT_SETTINGS, store: "Neo4j", uri: "bolt://x:1" })).toBe("neo4j");
  });

  it("rejects a malformed escape in FalkorDB URL credentials without quoting them", () => {
    for (const userinfo of ["default:100%", "u:%ff", "u%zz:p", "u:%e2%82"]) {
      let caught: unknown;
      try {
        buildGraph({ ...DEFAULT_SETTINGS, store: "falkordb", uri: `redis://${userinfo}@db:6390` });
      } catch (exc) {
        caught = exc;
      }
      expect(caught, userinfo).toBeInstanceOf(ValidationError);
      const err = caught as ValidationError;
      expect([err.code, err.field]).toEqual(["invalid_setting", "uri"]);
      expect(err.message).toBe(
        "the store URI has a malformed percent escape in its user or password; " +
          "write a literal % as %25 and percent-encode other characters as UTF-8",
      );
    }
  });

  it("passes FalkorDB credentials and the graph name from settings", () => {
    const built = (over: Partial<GraphSettings>) => {
      const store = buildGraph({ ...DEFAULT_SETTINGS, store: "falkordb", ...over }).store as unknown as {
        host: string;
        port: number;
        graphName: string;
        clientOptions: Record<string, unknown>;
        password: { getSecretValue(): string } | null;
      };
      expect(store.clientOptions).not.toHaveProperty("password");
      const password = store.password?.getSecretValue();
      return [
        store.host,
        store.port,
        store.graphName,
        { ...store.clientOptions, ...(password == null ? {} : { password }) },
      ];
    };
    expect(built({ uri: "db:6390" })).toEqual(["db", 6390, "selfgraph", {}]);
    expect(built({ uri: "db:6390", auth: "u:p w", database: "g1" })).toEqual([
      "db",
      6390,
      "g1",
      { username: "u", password: "p w" },
    ]);
    expect(built({ uri: "db", auth: "tok" })).toEqual(["db", 6379, "selfgraph", { password: "tok" }]);
    expect(built({ uri: "cache.db" })).toEqual(["cache.db", 6379, "selfgraph", {}]);
    expect(built({ uri: "redis://u:p%40w@db:6390" })).toEqual([
      "db",
      6390,
      "selfgraph",
      { username: "u", password: "p@w" },
    ]);
    expect(built({ uri: "redis://u:bad@db:6390", auth: "v:ok" })[3]).toEqual({ username: "v", password: "ok" });
    expect(built({ uri: "falkor://db:6390" })).toEqual(["db", 6390, "selfgraph", {}]);
    expect(built({ uri: "rediss://db:6390" })[3]).toEqual({ socket: { tls: true } });
    for (const uri of ["bolt://db:6390", "falkordb://db:6390"]) {
      expect(() => built({ uri })).toThrow("the 'falkordb' store expects host:port or a redis://");
    }
  });

  it("names settings in library errors and flags in CLI errors", () => {
    const cases: Array<[Partial<GraphSettings>, string, string]> = [
      [{ store: "neo4j", uri: "g.kuzu" }, 'pass store: "kuzu"', "pass --store kuzu"],
      [{ store: "neo4j" }, "pass the uri option (or SELFGRAPH_URI)", "pass --uri (or SELFGRAPH_URI)"],
      [{ llm_provider: "gemini" }, "pass the llm_model option (or SELFGRAPH_LLM_MODEL)", "pass --llm-model"],
      [{ uri: " " }, "omit the uri option (or SELFGRAPH_URI)", "omit --uri (or SELFGRAPH_URI)"],
      [
        { llm_provider: "openai", llm_model: "anthropic/claude" },
        "pass the llm_provider option (or SELFGRAPH_LLM_PROVIDER) matching the model",
        "pass --llm-provider (or SELFGRAPH_LLM_PROVIDER) matching the model",
      ],
    ];
    for (const [settings, library, surface] of cases) {
      let message = "";
      try {
        SelfGraph.connect(settings);
      } catch (exc) {
        message = (exc as Error).message;
      }
      expect(message).toContain(library);
      expect(message).not.toContain("--");
      expect(surfaceHint(message)).toContain(surface);
    }
  });

  it("rewords the embedder hint for the CLI", async () => {
    const { seedTier } = await import("../src/access.js");
    let message = "";
    try {
      seedTier("embeddings", null, "max");
    } catch (exc) {
      message = (exc as Error).message;
    }
    expect(message).toBe("seeds 'embeddings' needs an embedder: pass embedder in the SelfGraph options");
    expect(surfaceHint(message)).toBe(
      "seeds 'embeddings' needs an embedder: the CLI cannot take one; use --seeds bm25 or synonyms",
    );
    expect(surfaceHint(message, true)).toBe(
      "seeds 'embeddings' needs an embedder: the MCP server cannot take one; set seeds to bm25 or synonyms",
    );
  });

  it("binds raw query parameters, warns when kuzu ignores a setting, and rejects a kuzu path for a server", async () => {
    expect(bindParams("RETURN $a AS a", { a: 1, b: 2 })).toEqual({ a: 1 });
    expect(bindParams("RETURN '$a' AS a, `$b` AS b /* $c */ // $d", null)).toEqual({});
    expect(() => bindParams("RETURN $a, '$b'", {})).toThrow(/^missing parameter \$a$/);
    expect(() => bindParams("RETURN $a, $c, $a", null)).toThrow(/^missing parameters \$a, \$c$/);
    const { warnings } = await captureWarnings(() =>
      SelfGraph.connect({ store: "kuzu", uri: join(dir, "warn.kuzu"), database: "x" }).close(),
    );
    expect(warnings).toContain("selfgraph: database is ignored by store kuzu");
    for (const [uri, engine, store] of [
      ["graph.kuzu", "Kuzu", "kuzu"],
      [join(dir, "db"), "SQLite", "sqlite"],
      ["g.sqlite", "SQLite", "sqlite"],
      ["g.db", "SQLite", "sqlite"],
      [":memory:", "SQLite", "sqlite"],
    ]) {
      expect(() => SelfGraph.connect({ uri })).toThrow(`this looks like a ${engine} path; pass store: "${store}"`);
    }
  });

  it("wraps an unexpected CLI error as a coded, credential-masked internal error", async () => {
    const uri = "bolt://user:store-secret@db.example:7687";
    const baseUrl = "https://proxy:llm-secret@llm.example/v1";
    const connect = vi.spyOn(SelfGraph, "connect").mockImplementation(() => {
      throw new Error(`driver crashed talking to ${uri} with ${baseUrl}`);
    });
    const chunks: string[] = [];
    const write = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    try {
      const code = await main([
        "--store",
        "neo4j",
        "--uri",
        uri,
        "--llm-provider",
        "openai",
        "--llm-model",
        "m",
        "--llm-base-url",
        baseUrl,
        "entity",
        "list",
      ]);
      expect(code).toBe(1);
    } finally {
      write.mockRestore();
      connect.mockRestore();
    }
    const err = chunks.join("");
    expect(err).toContain("error[internal_error]:");
    expect(err).not.toContain("store-secret");
    expect(err).not.toContain("llm-secret");
    expect(err).toContain("bolt://***@db.example:7687");
    expect(err).toContain("https://***@llm.example/v1");
  });

  it("accepts an auth pair, a provider-prefixed model, and names an unknown setting", () => {
    const neo4j = { store: "neo4j", uri: "bolt://localhost:1" };
    expect(SelfGraph.connect({ ...neo4j, auth: ["neo4j", "pw"] })).toBeInstanceOf(SelfGraph);
    expect(() => SelfGraph.connect({ ...neo4j, namspace: "x" } as never)).toThrow(/did you mean 'namespace'/);
    expect(() => SelfGraph.fromEnv({ stor: "kuzu" } as never)).toThrow(/did you mean 'store'/);
    expect(buildLlm({ ...DEFAULT_SETTINGS, llm_model: "google/gemini-3.7-flash" })?.provider).toBe("google");
    expect(() => buildLlm({ ...DEFAULT_SETTINGS, llm_model: "gpt-4o-mini" })).toThrow(/provider-prefixed model/);
    const llm = (llm_provider: string, llm_model: string, llm_base_url: string | null = null) =>
      buildLlm({ ...DEFAULT_SETTINGS, llm_provider, llm_model, llm_base_url });
    const failure = (fn: () => unknown) => {
      try {
        fn();
      } catch (exc) {
        const { code, field, message } = exc as ValidationError;
        return { code, field, message };
      }
      return null;
    };
    expect(failure(() => llm("anthropic", "gemini/gemini-3.7-flash"))).toEqual({
      code: "invalid_setting",
      field: "llm_provider",
      message:
        "llm_provider 'anthropic' conflicts with model prefix 'gemini'; " +
        "pass the llm_provider option (or SELFGRAPH_LLM_PROVIDER) matching the model",
    });
    expect(failure(() => checkLlmConfig({ provider: "anthropic", model: "gemini/x" }))).toEqual({
      code: "invalid_setting",
      field: "provider",
      message: "provider 'anthropic' conflicts with model prefix 'gemini'",
    });
    expect(llm("gemini", "google/x")?.model).toBe("google/x");
    expect(llm("openrouter", "anthropic/claude")?.provider).toBe("openrouter");
    expect(llm("openai", "anthropic/x", "http://h")?.model).toBe("anthropic/x");
    expect(llm("openai", "meta-llama/x")?.model).toBe("meta-llama/x");
    expect(parseTime("2024-01-02", "now").toISOString()).toBe("2024-01-02T00:00:00.000Z");
    expect(() => parseTime("soon", "now")).toThrow("invalid now: 'soon' is not an ISO 8601 date or time");
    expect(parseTime("2021-03-04T10:15:00+0530", "as_of").toISOString()).toBe("2021-03-04T04:45:00.000Z");
    for (const text of ["2021-03-04T10:15:00+24:00", "2021-03-04T10:15:00+05:60", "2021-03-04T10:15:00\u00a0+05:30"]) {
      expect(() => parseTime(text, "as_of"), text).toThrow("is not an ISO 8601 date or time");
    }
  });
});
