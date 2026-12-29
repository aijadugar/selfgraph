import { chmodSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { beforeAll, expect, it, vi } from "vitest";

import { main, watchFolder } from "../src/cli.js";
import { SelfGraph, type SyncResult } from "../src/index.js";
import { globPattern } from "../src/runtime.js";
import { buildCli, captureLog, cliError, freshGraphs, KUZU_SPEC, runCli, tempDir } from "./helpers.js";

const dir = tempDir("sg-sync-cli-");
const kuzu = ["--store", "kuzu", "--uri", join(dir, "cli.kuzu"), "--namespace", "cli_sync"];
const cli = (args: string[]) => runCli([...kuzu, ...args], { env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined } });

const open = freshGraphs(KUZU_SPEC, "sync_watch");
const ROOT_OR_WINDOWS = process.getuid?.() === 0 || process.platform === "win32";

beforeAll(buildCli);

it("prints a warning many files gave once, with the file count, and so does each watch pass", async () => {
  const folder = join(dir, "warn-once");
  mkdirSync(folder);
  const secret = "ghp_0123456789abcdefABCDEF0123456789abcd";
  for (const i of [0, 1, 2])
    writeFileSync(join(folder, `n${i}.md`), `${i < 2 ? secret : ""}\nAlice Brown met Bob Stone.`);
  const first = cli(["sync", folder]);
  const warned = first.err
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith("selfgraph: syncing") && !line.startsWith("hint: "));
  expect(warned.map((line) => line.split(": ").slice(1, 3))).toEqual([
    ["basic_extraction", "3 files"],
    ["redacted", "2 files"],
  ]);
  expect(first.err).toContain("selfgraph: redacted: 2 files: masked 1 secret and 0 private blocks before the text");
  const out = first.out as { sources: Array<{ result: { warnings: Array<{ code: string }> } }> };
  expect(out.sources.map((s) => s.result.warnings.map((w) => w.code))).toEqual([
    ["basic_extraction", "redacted"],
    ["basic_extraction", "redacted"],
    ["basic_extraction"],
  ]);
  const lines = watchFolder(open({ extraction: "regex" }), folder, { glob: [], watch: true, watchInterval: 0.01 });
  try {
    await lines.next();
    const { logged } = await captureLog(() => lines.next());
    expect(logged.filter((line) => line.startsWith("warning: basic_extraction: 3 files: "))).toHaveLength(1);
  } finally {
    await lines.return(undefined);
  }
});

it("counts the files that gave a warning, not its copies", async () => {
  const folder = join(dir, "warn-files");
  mkdirSync(folder);
  writeFileSync(join(folder, "a.md"), "Ann Lee works at Acme.");
  const g = open({ extraction: "regex" });
  const warning = (message: string, source_id: string | null = null) =>
    ({ code: "unknown_type", message, source_id, chunk_id: null, merge_id: null }) as SyncResult["warnings"][number];
  const given = [
    ["twice", "warn-files/a.md"],
    ["twice", "warn-files/a.md"],
    ["shared", "warn-files/a.md"],
    ["shared", "warn-files/b.md"],
  ] as const;
  g.insert.sync = async () =>
    ({
      sources: [
        { source_id: "warn-files/a.md", status: "added", source_version: null, source_diff: null, result: null },
      ],
      warnings: [...given.map(([m, s]) => warning(m, s)), warning("once"), warning("once")],
    }) as SyncResult;
  const lines = watchFolder(g, folder, { glob: [], watch: true, watchInterval: 0.01 });
  try {
    expect((await lines.next()).value).toMatch(/^watching /);
    const { result, logged } = await captureLog(() => lines.next());
    expect(result.value).toBe("added warn-files/a.md");
    expect(logged.filter((line) => line.startsWith("warning: unknown_type: "))).toEqual([
      "warning: unknown_type: twice",
      "warning: unknown_type: 2 files: shared",
      "warning: unknown_type: once",
    ]);
  } finally {
    await lines.return(undefined);
  }
});

it("moves a renamed file, and only lists it with --dry-run", async () => {
  const folder = join(dir, "renamed");
  mkdirSync(folder);
  writeFileSync(join(folder, "a.md"), "Alice works at Acme.");
  writeFileSync(join(folder, "b.md"), "Bob knows Carol.");
  expect(cli(["sync", folder]).code).toBe(0);
  renameSync(join(folder, "b.md"), join(folder, "moved.md"));
  rmSync(join(folder, "a.md"));
  for (const flags of [["--dry-run"], []]) {
    const out = cli(["sync", folder, "--remove-missing", ...flags]).out as SyncResult;
    expect(out.sources.map((s) => [s.source_id, s.status, s.moved_from])).toEqual([
      ["renamed/a.md", "removed", null],
      ["renamed/moved.md", "moved", "renamed/b.md"],
    ]);
  }
  const g = open({ extraction: "regex" });
  const lines = watchFolder(g, folder, { glob: [], watch: true, watchInterval: 0.01, removeMissing: true });
  try {
    expect((await lines.next()).value).toMatch(/^watching /);
    expect((await lines.next()).value).toBe("added renamed/moved.md (1 added, 0 kept, 0 retired)");
    renameSync(join(folder, "moved.md"), join(folder, "again.md"));
    expect((await lines.next()).value).toBe("moved renamed/again.md from renamed/moved.md");
  } finally {
    await lines.return(undefined);
  }
});

it("compiles globs where only ** spans directories", () => {
  const [deep, top] = [globPattern("**/*.md"), globPattern("*.md")];
  expect(["a.md", "x/y/a.md", "a.mdx", "a.txt"].map((p) => deep.test(p))).toEqual([true, true, false, false]);
  expect(["a.md", "x/a.md"].map((p) => top.test(p))).toEqual([true, false]);
  expect([globPattern("notes/?.txt").test("notes/a.txt"), globPattern("notes/?.txt").test("notes/ab.txt")]).toEqual([
    true,
    false,
  ]);
});

it("syncs a folder of text files, skipping hidden folders and files that are not UTF-8", () => {
  const folder = join(dir, "notes");
  for (const sub of ["deep", ".hidden"]) mkdirSync(join(folder, sub), { recursive: true });
  writeFileSync(join(folder, "a.md"), "Alice works at Acme.");
  writeFileSync(join(folder, "deep", "b.txt"), "Bob knows Carol.");
  writeFileSync(join(folder, ".hidden", "c.md"), "Dan met Erin.");
  writeFileSync(join(folder, "d.json"), "Dan met Erin.");
  writeFileSync(join(folder, "bad.md"), Buffer.from([0x43, 0x61, 0x66, 0xe9]));
  writeFileSync(join(folder, "empty.md"), " \n");
  const first = cli(["sync", folder]);
  expect(first.code).toBe(0);
  const out = first.out as SyncResult;
  expect(out.sources.map((s) => [s.source_id, s.status])).toEqual([
    ["notes/a.md", "added"],
    ["notes/deep/b.txt", "added"],
  ]);
  expect(out.warnings.slice(0, 1).map((w) => [w.code, w.source_id, w.message])).toEqual([
    ["source_skipped", "notes/bad.md", "notes/bad.md was skipped: it is not valid UTF-8 text"],
  ]);
  expect(out.warnings.map((w) => [w.code, w.message])).toContainEqual([
    "source_skipped",
    "notes/empty.md was skipped: it is empty",
  ]);
  expect(first.err).toContain("selfgraph: source_skipped: notes/bad.md was skipped: it is not valid UTF-8 text\n");
  rmSync(join(folder, "a.md"));
  const again = cli(["sync", folder, "--glob", "*.md", "--remove-missing"]);
  expect((again.out as SyncResult).sources.map((s) => [s.source_id, s.status])).toEqual([["notes/a.md", "removed"]]);
  expect((cli(["sync", folder, "--glob", "**/*.zz", "--remove-missing"]).out as SyncResult).sources).toEqual([]);
});

it("prints ids and counts unless --full-result, and logs each file it extracts", () => {
  const folder = join(dir, "bounded");
  mkdirSync(folder);
  const names = [..."ABCDEFGHIJKL"].flatMap((a) => [..."aeiou"].map((b) => `${a}${b}n Lee works at Acme Corp.`));
  writeFileSync(join(folder, "a.md"), names.join("\n"));
  writeFileSync(join(folder, "b.md"), "Bob knows Carol.");
  type Diff = { added: string[] };
  type Result = { counts?: Record<string, unknown>; entities: unknown[]; truncated: boolean; source_diff?: Diff };
  type Source = { status: string; counts?: Record<string, unknown>; source_diff: Diff; result: Result };
  type Out = { counts?: Record<string, unknown>; truncated: boolean; warnings: unknown[]; sources: Source[] };
  const progress = (err: string) => err.split("\n").filter((line) => line.startsWith("selfgraph: syncing"));
  const first = cli(["sync", folder]);
  let out = first.out as Out;
  const [big, small] = out.sources;
  expect(progress(first.err)).toEqual([
    "selfgraph: syncing bounded/a.md (1/2)",
    "selfgraph: syncing bounded/b.md (2/2)",
  ]);
  expect([big!.result.counts!.entities, big!.result.counts!.relations]).toEqual([61, 60]);
  expect([big!.result.entities.length, big!.result.truncated, out.truncated]).toEqual([50, true, true]);
  expect(big!.counts).toEqual({ source_diff: { kept: 0, added: 60, retired: 0 } });
  expect([big!.source_diff.added.length, "source_diff" in big!.result]).toEqual([50, false]);
  expect([small!.result.entities, small!.result.truncated]).toEqual([["thing:bob", "thing:carol"], false]);
  writeFileSync(join(folder, "a.md"), "Ann Lee works at Acme Corp.");
  const second = cli(["sync", folder]);
  out = second.out as Out;
  expect(progress(second.err)).toEqual(["selfgraph: syncing bounded/a.md (1/2)"]);
  expect([out.counts, out.warnings.length, out.sources.length]).toEqual([{ unchanged: 1, warnings: 2 }, 2, 1]);
  writeFileSync(join(folder, "a.md"), names.join("\n"));
  out = cli(["sync", folder, "--full-result"]).out as Out;
  const whole = out.sources[0]!;
  expect([out.counts, whole.counts, (whole.result.entities[0] as { id: string }).id]).toEqual([
    undefined,
    undefined,
    "thing:aan-lee",
  ]);
  expect([whole.result.entities.length, whole.source_diff.added.length, out.warnings.length]).toEqual([61, 60, 2]);
});

it.skipIf(ROOT_OR_WINDOWS)("skips an unreadable directory and retires nothing", () => {
  const folder = join(dir, "locked-notes");
  mkdirSync(join(folder, "locked"), { recursive: true });
  writeFileSync(join(folder, "a.md"), "Alice works at Acme.");
  writeFileSync(join(folder, "b.md"), "Bob knows Carol.");
  writeFileSync(join(folder, "locked", "c.md"), "Dan met Erin.");
  const scoped = ["--namespace", "cli_sync_locked"];
  cli([...scoped, "sync", folder]);
  rmSync(join(folder, "b.md"));
  chmodSync(join(folder, "locked"), 0);
  let out: SyncResult;
  try {
    out = cli([...scoped, "sync", folder, "--remove-missing"]).out as SyncResult;
  } finally {
    chmodSync(join(folder, "locked"), 0o755);
  }
  expect(out.sources.map((s) => [s.source_id, s.status])).toEqual([]);
  expect(out.warnings.map((w) => [w.code, w.source_id, w.message])).toEqual([
    ["source_skipped", null, "locked-notes/locked/ was skipped: it cannot be read"],
  ]);
  const again = cli([...scoped, "sync", folder, "--remove-missing"]).out as SyncResult;
  expect(again.sources.map((s) => [s.source_id, s.status])).toEqual([["locked-notes/b.md", "removed"]]);
});

it.skipIf(process.platform === "win32")("passes over an odd name it does not match when removing missing files", () => {
  const folder = join(dir, "odd-notes");
  mkdirSync(folder);
  writeFileSync(join(folder, "a.md"), "Alice works at Acme.");
  writeFileSync(join(folder, "b.md"), "Bob knows Carol.");
  writeFileSync(join(folder, "c.txt"), "Dan met Erin.");
  writeFileSync(join(folder, "pic\nx.png"), "png");
  const scoped = ["--namespace", "cli_sync_odd"];
  cli([...scoped, "sync", folder]);
  rmSync(join(folder, "b.md"));
  const out = cli([...scoped, "sync", folder, "--glob", "*.md", "--remove-missing"]).out as SyncResult;
  expect(out.sources.map((s) => [s.source_id, s.status])).toEqual([["odd-notes/b.md", "removed"]]);
});

it.skipIf(process.platform !== "linux")("skips a file or folder whose name is not UTF-8 or holds a newline", () => {
  const folder = join(dir, "misnamed-notes");
  const raw = (name: number[]) => Buffer.concat([Buffer.from(`${folder}/`), Buffer.from(name)]);
  mkdirSync(folder);
  writeFileSync(join(folder, "a.md"), "Alice works at Acme.");
  writeFileSync(join(folder, "b.md"), "Bob knows Carol.");
  writeFileSync(join(folder, "new\nline.md"), "Dan met Erin.");
  writeFileSync(raw([0xff, 0xfe, ...Buffer.from("bad.md")]), "Erin met Frank.");
  mkdirSync(raw([0x64, 0xff, 0x69, 0x72]));
  writeFileSync(raw([0x64, 0xff, 0x69, 0x72, ...Buffer.from("/c.md")]), "Gus met Hal.");
  const scoped = ["--namespace", "cli_sync_misnamed"];
  const first = cli([...scoped, "sync", folder]);
  let out = first.out as SyncResult;
  expect(out.sources.map((s) => [s.source_id, s.status])).toEqual([
    ["misnamed-notes/a.md", "added"],
    ["misnamed-notes/b.md", "added"],
  ]);
  const reason = "was skipped: its name is not valid UTF-8 or holds a control character";
  expect(out.warnings.slice(0, 3).map((w) => [w.code, w.source_id, w.message])).toEqual([
    ["source_skipped", null, `misnamed-notes/d\ufffdir/ ${reason}`],
    ["source_skipped", null, `misnamed-notes/new\\nline.md ${reason}`],
    ["source_skipped", null, `misnamed-notes/\ufffd\ufffdbad.md ${reason}`],
  ]);
  expect(first.err).toContain(`selfgraph: source_skipped: misnamed-notes/new\\nline.md ${reason}\n`);
  rmSync(join(folder, "b.md"));
  out = cli([...scoped, "sync", folder, "--remove-missing"]).out as SyncResult;
  expect(out.sources.map((s) => [s.source_id, s.status])).toEqual([["misnamed-notes/b.md", "removed"]]);
});

it.skipIf(ROOT_OR_WINDOWS)("warns on a matched file it cannot stat and keeps it", () => {
  const folder = join(dir, "shut-notes");
  mkdirSync(join(folder, "shut"), { recursive: true });
  writeFileSync(join(folder, "a.md"), "Alice works at Acme.");
  writeFileSync(join(folder, "b.md"), "Bob knows Carol.");
  writeFileSync(join(folder, "shut", "c.md"), "Dan met Erin.");
  const scoped = ["--namespace", "cli_sync_shut"];
  cli([...scoped, "sync", folder]);
  rmSync(join(folder, "b.md"));
  chmodSync(join(folder, "shut"), 0o644);
  let out: SyncResult;
  try {
    out = cli([...scoped, "sync", folder, "--remove-missing"]).out as SyncResult;
  } finally {
    chmodSync(join(folder, "shut"), 0o755);
  }
  expect(out.sources.map((s) => [s.source_id, s.status])).toEqual([["shut-notes/b.md", "removed"]]);
  expect(out.warnings.filter((w) => w.code === "source_skipped").map((w) => [w.source_id, w.message])).toEqual([
    ["shut-notes/shut/c.md", "shut-notes/shut/c.md was skipped: it cannot be read"],
  ]);
});

it("retires an emptied file and leaves sources the folder did not sync", () => {
  const [notes, other] = [join(dir, "scoped"), join(dir, "other")];
  mkdirSync(notes);
  mkdirSync(other);
  writeFileSync(join(notes, "a.md"), "Ann Lee works at Acme Corp.");
  writeFileSync(join(other, "b.md"), "Cy Fox works at Initech.");
  const scoped = ["--namespace", "cli_sync_scope"];
  cli([...scoped, "insert", "text", "Bob Ray works at Globex Inc.", "--source-id", "elsewhere/manual.txt"]);
  cli([...scoped, "sync", notes]);
  cli([...scoped, "sync", other]);
  writeFileSync(join(notes, "a.md"), "");
  const out = cli([...scoped, "sync", notes, "--remove-missing"]).out as SyncResult;
  expect(out.sources.map((s) => [s.source_id, s.status])).toEqual([["scoped/a.md", "removed"]]);
  const listed = cli([...scoped, "relation", "list"]).out as { items: Array<{ from_entity: string }> };
  expect(listed.items.map((r) => r.from_entity).sort()).toEqual(["thing:bob-ray", "thing:cy-fox"]);
});

it("writes nothing on a dry run and names the old sources that stay current", () => {
  const folder = join(dir, "dry");
  mkdirSync(folder);
  writeFileSync(join(folder, "a.md"), "Alice works at Acme.");
  writeFileSync(join(folder, "b.md"), "Bob knows Carol.");
  cli(["sync", folder]);
  renameSync(join(folder, "b.md"), join(folder, "c.md"));
  writeFileSync(join(folder, ".gitignore"), "a.md\n");
  const note =
    "selfgraph: sources of files gone or now ignored stay current: dry/a.md, dry/b.md; --remove-missing retires them\n";
  const plan = cli(["sync", folder, "--dry-run"]);
  expect((plan.out as SyncResult).sources.map((s) => [s.source_id, s.status])).toEqual([["dry/c.md", "added"]]);
  expect(plan.err).toContain(note);
  const removing = cli(["sync", folder, "--dry-run", "--remove-missing"]);
  expect((removing.out as SyncResult).sources.map((s) => [s.source_id, s.status])).toEqual([
    ["dry/a.md", "removed"],
    ["dry/c.md", "moved"],
  ]);
  expect(removing.err).not.toContain(note);
  const done = cli(["sync", folder, "--remove-missing"]).out as SyncResult;
  expect(done.sources.map((s) => s.status)).toEqual(["removed", "moved"]);
});

it("exits 1 after printing when a source failed", async () => {
  const folder = join(dir, "exit");
  mkdirSync(folder);
  writeFileSync(join(folder, "a.md"), "Alice works at Acme.");
  writeFileSync(join(folder, "b.md"), "Bob knows Carol.");
  writeFileSync(join(folder, "bad.md"), Buffer.from([0x43, 0x61, 0x66, 0xe9]));
  let down = false;
  const connect = SelfGraph.connect.bind(SelfGraph);
  const spy = vi.spyOn(SelfGraph, "connect").mockImplementation((settings) => {
    const g = connect(settings);
    const insert = g.insert as unknown as { tracedText(body: string, ...rest: unknown[]): unknown };
    const text = insert.tracedText.bind(insert);
    insert.tracedText = async (body, ...rest) => {
      if (down || body.includes("BOOM")) throw new Error("provider 500");
      return text(body, ...rest);
    };
    return g;
  });
  const printed: string[] = [];
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown, done?: unknown) => {
    printed.push(String(chunk));
    if (typeof done === "function") done();
    return true;
  });
  const sync = async () => {
    printed.length = 0;
    const args = ["--store", "kuzu", "--uri", join(dir, "exit.kuzu"), "sync", folder];
    const code = await main(args);
    const out = JSON.parse(printed.join("")) as SyncResult;
    return [code, out.sources.map((s) => [s.source_id, s.status])];
  };
  try {
    expect(await sync()).toEqual([
      0,
      [
        ["exit/a.md", "added"],
        ["exit/b.md", "added"],
      ],
    ]);
    writeFileSync(join(folder, "a.md"), "BOOM");
    expect(await sync()).toEqual([1, [["exit/a.md", "failed"]]]);
    writeFileSync(join(folder, "b.md"), "Bob knows Dan.");
    down = true;
    expect(await sync()).toEqual([
      1,
      [
        ["exit/a.md", "failed"],
        ["exit/b.md", "failed"],
      ],
    ]);
  } finally {
    write.mockRestore();
    spy.mockRestore();
  }
});

it("rejects a missing directory and a bad interval", () => {
  const nope = join(dir, "nope");
  const missing = cli(["sync", nope]);
  expect([missing.code, missing.err]).toEqual([
    2,
    cliError("invalid_argument", `'${nope}' is not a directory`, "selfgraph sync", "directory"),
  ]);
  const watch = cli(["sync", dir, "--watch", "--watch-interval", "0"]);
  expect([watch.code, watch.err]).toEqual([
    2,
    cliError(
      "invalid_argument",
      "--watch-interval expects a positive number of seconds, or one with a unit such as 5s or 1m, got '0'",
      "selfgraph sync",
      "watch_interval",
    ),
  ]);
  const alone = cli(["sync", dir, "--watch-interval", "1"]);
  expect([alone.code, alone.err]).toEqual([
    2,
    cliError("invalid_argument", "--watch-interval needs --watch", "selfgraph sync", "watch_interval"),
  ]);
});

it("reads the word after --watch as the directory", () => {
  const nope = join(dir, "nope");
  const watch = cli(["sync", "--watch", nope]);
  expect([watch.code, watch.err]).toEqual([
    2,
    cliError("invalid_argument", `'${nope}' is not a directory`, "selfgraph sync", "directory"),
  ]);
});

it.skipIf(process.platform === "win32")("keeps watching a folder that is removed for a while", async () => {
  const folder = join(dir, "watch-away");
  mkdirSync(folder);
  writeFileSync(join(folder, "a.md"), "Alice works at Acme.");
  const lines = watchFolder(open({ extraction: "regex" }), folder, { glob: [], watch: true, watchInterval: 0.01 });
  try {
    expect((await lines.next()).value).toMatch(/^watching /);
    expect((await lines.next()).value).toMatch(/^added watch-away\/a\.md/);
    rmSync(folder, { recursive: true });
    const next = lines.next();
    await new Promise((done) => setTimeout(done, 60));
    mkdirSync(folder);
    writeFileSync(join(folder, "b.md"), "Bob knows Carol.");
    expect((await next).value).toMatch(/^added watch-away\/b\.md/);
  } finally {
    await lines.return(undefined);
  }
});

it("logs a failed sync while watching and keeps going", async () => {
  const folder = join(dir, "watch-fail");
  mkdirSync(folder);
  writeFileSync(join(folder, "a.md"), "Alice works at Acme.");
  const g = open({ extraction: "regex" });
  const sync = g.insert.sync.bind(g.insert);
  let calls = 0;
  g.insert.sync = async (sources, options) => {
    calls += 1;
    if (calls === 1) throw new Error("store hiccup");
    return sync(sources, options);
  };
  const lines = watchFolder(g, folder, { glob: [], watch: true, watchInterval: 0.01 });
  try {
    expect((await lines.next()).value).toMatch(/^watching /);
    const { result, logged } = await captureLog(() => lines.next());
    expect(result.value).toBe("added watch-fail/a.md (1 added, 0 kept, 0 retired)");
    expect(logged).toContain("warning: sync failed: Error: store hiccup");
  } finally {
    await lines.return(undefined);
  }
});

it("retires a file deleted while another failed", async () => {
  const folder = join(dir, "watch-gone");
  mkdirSync(folder);
  writeFileSync(join(folder, "a.md"), "Alice works at Acme.");
  writeFileSync(join(folder, "b.md"), "Bob knows Carol.");
  const g = open({ extraction: "regex" });
  const insert = g.insert as unknown as { tracedText(body: string, ...rest: unknown[]): unknown };
  const text = insert.tracedText.bind(insert);
  insert.tracedText = async (body, ...rest) => {
    if (body.includes("BOOM")) throw new Error("provider 500");
    return text(body, ...rest);
  };
  const lines = watchFolder(g, folder, { glob: [], watch: true, watchInterval: 0.01, removeMissing: true });
  try {
    expect((await lines.next()).value).toMatch(/^watching /);
    expect([(await lines.next()).value, (await lines.next()).value]).toEqual([
      "added watch-gone/a.md (1 added, 0 kept, 0 retired)",
      "added watch-gone/b.md (1 added, 0 kept, 0 retired)",
    ]);
    rmSync(join(folder, "b.md"));
    writeFileSync(join(folder, "a.md"), "BOOM");
    expect((await lines.next()).value).toBe("failed watch-gone/a.md");
    expect((await lines.next()).value).toMatch(/^removed watch-gone\/b\.md/);
  } finally {
    await lines.return(undefined);
  }
});

it.skipIf(ROOT_OR_WINDOWS)("retires a file deleted while its directory was locked", async () => {
  const folder = join(dir, "watch-locked");
  const locked = join(folder, "locked");
  mkdirSync(locked, { recursive: true });
  writeFileSync(join(folder, "a.md"), "Alice works at Acme.");
  writeFileSync(join(locked, "c.md"), "Bob knows Carol.");
  const g = open({ extraction: "regex" });
  const sync = g.insert.sync.bind(g.insert);
  let calls = 0;
  g.insert.sync = async (sources, options) => {
    calls += 1;
    if (calls === 2) {
      chmodSync(locked, 0o755);
      rmSync(join(locked, "c.md"));
    }
    return sync(sources, options);
  };
  const lines = watchFolder(g, folder, { glob: [], watch: true, watchInterval: 0.01, removeMissing: true });
  try {
    expect((await lines.next()).value).toMatch(/^watching /);
    expect([(await lines.next()).value, (await lines.next()).value]).toEqual([
      "added watch-locked/a.md (1 added, 0 kept, 0 retired)",
      "added watch-locked/locked/c.md (1 added, 0 kept, 0 retired)",
    ]);
    chmodSync(locked, 0);
    const late = new Promise((resolve) => setTimeout(() => resolve({ value: "timed out" }), 3000));
    const next = (await Promise.race([lines.next(), late])) as { value: string };
    expect(next.value).toMatch(/^removed watch-locked\/locked\/c\.md/);
  } finally {
    chmodSync(locked, 0o755);
    await lines.return(undefined);
  }
});

it("watches a folder and syncs a changed file", async () => {
  const folder = join(dir, "watch");
  mkdirSync(folder);
  writeFileSync(join(folder, "a.md"), "Alice works at Acme.");
  writeFileSync(join(folder, "b.md"), "Bob knows Carol.");
  const lines = watchFolder(open({ extraction: "regex" }), folder, { glob: [], watch: true, watchInterval: 0.01 });
  try {
    expect((await lines.next()).value).toBe(`watching ${folder}: 2 files, every 0.01s`);
    expect([(await lines.next()).value, (await lines.next()).value]).toEqual([
      "added watch/a.md (1 added, 0 kept, 0 retired)",
      "added watch/b.md (1 added, 0 kept, 0 retired)",
    ]);
    writeFileSync(join(folder, "a.md"), "Alice works at Globex.");
    expect((await lines.next()).value).toBe("updated watch/a.md (1 added, 0 kept, 1 retired)");
  } finally {
    await lines.return(undefined);
  }
});

it("keeps the same-named files of two folders apart", () => {
  const ns = ["--namespace", "cli_sync_two"];
  for (const [folder, text] of [
    ["team-a", "Ann Lee works at Acme Corp."],
    ["team-b", "Bob Ray works at Globex Inc."],
  ] as const) {
    mkdirSync(join(dir, "two", folder), { recursive: true });
    writeFileSync(join(dir, "two", folder, "README.md"), text);
  }
  cli([...ns, "sync", join(dir, "two", "team-a")]);
  const b = cli([...ns, "sync", join(dir, "two", "team-b"), "--remove-missing"]).out as SyncResult;
  expect(b.sources.map((s) => [s.source_id, s.status])).toEqual([["team-b/README.md", "added"]]);
  const a = cli([...ns, "sync", join(dir, "two", "team-a")]).out as SyncResult;
  expect(a.sources.map((s) => [s.source_id, s.status])).toEqual([]);
  const listed = cli([...ns, "relation", "list"]).out as { items: Array<{ from_entity: string }> };
  expect(listed.items.map((r) => r.from_entity).sort()).toEqual(["thing:ann-lee", "thing:bob-ray"]);
});

it("retires a file deleted after its folder moved", () => {
  const ns = ["--namespace", "cli_sync_moved"];
  mkdirSync(join(dir, "old", "notes"), { recursive: true });
  writeFileSync(join(dir, "old", "notes", "a.md"), "Ann Lee works at Acme Corp.");
  writeFileSync(join(dir, "old", "notes", "b.md"), "Bob Ray works at Globex Inc.");
  cli([...ns, "sync", join(dir, "old", "notes")]);
  renameSync(join(dir, "old"), join(dir, "new"));
  rmSync(join(dir, "new", "notes", "b.md"));
  const out = cli([...ns, "sync", join(dir, "new", "notes"), "--remove-missing"]).out as SyncResult;
  expect(out.sources.map((s) => [s.source_id, s.status])).toEqual([["notes/b.md", "removed"]]);
  const listed = cli([...ns, "relation", "list"]).out as { items: Array<{ from_entity: string }> };
  expect(listed.items.map((r) => r.from_entity)).toEqual(["thing:ann-lee"]);
});

it("keeps the notes of another folder with the same name when removing missing files", () => {
  const ns = ["--namespace", "cli_sync_same_name"];
  const [first, second] = [join(dir, "same", "notes"), join(dir, "same", "other", "notes")];
  mkdirSync(first, { recursive: true });
  mkdirSync(second, { recursive: true });
  writeFileSync(join(first, "a.md"), "Ann Lee works at Acme Corp.");
  writeFileSync(join(second, "z.md"), "Zed Ray works at Globex Inc.");
  cli([...ns, "sync", first]);
  const out = cli([...ns, "sync", second, "--remove-missing"]).out as SyncResult;
  expect(out.sources.map((s) => [s.source_id, s.status])).toEqual([["notes/z.md", "added"]]);
  expect(out.warnings.filter((w) => w.code === "folder_conflict").map((w) => w.message)).toEqual([
    `remove_missing retired nothing: folder 'notes' was synced from ${realpathSync(first)}, which still exists, not from ${realpathSync(second)}`,
  ]);
  const listed = cli([...ns, "relation", "list"]).out as { items: Array<{ from_entity: string }> };
  expect(listed.items.map((r) => r.from_entity).sort()).toEqual(["thing:ann-lee", "thing:zed-ray"]);
});
