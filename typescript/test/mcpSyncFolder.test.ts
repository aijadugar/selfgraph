import { chmodSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { afterAll, expect, it, vi } from "vitest";

import { boundedSync, callTool, close, configure } from "../src/mcp.js";
import { toJsonable } from "../src/output.js";
import { DEFAULT_SETTINGS, globPattern, scanFolder, surfaced, syncFiles } from "../src/runtime.js";
import { freshGraphs, KUZU_SPEC, tempDir, tempKuzu, uniqueNs } from "./helpers.js";

const SHUT_FOLDERS = process.getuid?.() !== 0 && process.platform !== "win32";

const dir = realpathSync(tempDir("sg-mcp-sync-"));
const uri = tempKuzu("sg-mcp-sync-");
const open = freshGraphs(KUZU_SPEC, "mcp_sync_failed");
afterAll(close);

type Synced = {
  sources: Array<{
    source_id: string;
    status: string;
    source_diff: { retired: string[] } | null;
    moved_from: string | null;
  }>;
  warnings: Array<{ code: string; source_id: string; message: string }>;
};

it("refuses an empty globs list", async () => {
  const root = join(dir, "no-globs");
  mkdirSync(join(root, "notes"), { recursive: true });
  writeFileSync(join(root, "notes", "a.md"), "Alice works at Acme.");
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace: uniqueNs("mcp_sync_globs") });
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
  try {
    const { result, isError } = await callTool("sync_folder", { directory: "notes", globs: [] });
    const failure = result as { error: string; field: string };
    expect([isError, failure.error, failure.field]).toEqual([
      true,
      "globs cannot be empty; leave it out to use the default patterns",
      "globs",
    ]);
    expect(((await callTool("list_sources", {})).result as { items?: unknown[] }).items ?? []).toEqual([]);
  } finally {
    cwd.mockRestore();
  }
});

it("sends each synced insert result as ids and counts unless full_result", async () => {
  const root = join(dir, "ids");
  mkdirSync(join(root, "notes"), { recursive: true });
  writeFileSync(join(root, "notes", "a.md"), "Alice works at Acme.");
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace: uniqueNs("mcp_sync_ids") });
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
  type Reply = {
    counts?: { unchanged: number; warnings: number };
    truncated?: boolean;
    sources: Array<{
      status: string;
      counts?: { source_diff: { added: number } };
      result: { entities: unknown[]; counts?: { entities: number }; truncated?: boolean } | null;
    }>;
  };
  try {
    const out = (await callTool("sync_folder", { directory: "notes" })).result as Reply;
    expect([out.counts, out.truncated, out.sources[0]!.counts!.source_diff.added]).toEqual([
      { unchanged: 0, warnings: 1 },
      false,
      1,
    ]);
    const lean = out.sources[0]!.result!;
    expect("source_diff" in lean).toBe(false);
    expect(lean.entities.length > 0 && lean.entities.every((e) => typeof e === "string")).toBe(true);
    expect([lean.counts!.entities, lean.truncated]).toEqual([lean.entities.length, false]);
    writeFileSync(join(root, "notes", "a.md"), "Bob works at Acme.");
    const plan = (await callTool("sync_folder", { directory: "notes", dry_run: true })).result as Reply;
    expect(plan.sources.map((s) => [s.status, s.result])).toEqual([["updated", null]]);
    const args = { directory: "notes", full_result: true };
    const whole = (await callTool("sync_folder", args)).result as Reply;
    expect(whole.sources[0]!.status).toBe("updated");
    const full = whole.sources[0]!.result!;
    expect(full.entities.length > 0 && full.entities.every((e) => typeof e === "object")).toBe(true);
    expect(["counts" in full, "counts" in whole, "counts" in whole.sources[0]!]).toEqual([false, false, false]);
  } finally {
    cwd.mockRestore();
  }
});

it("moves a renamed file, and only lists it with dry_run", async () => {
  const root = join(dir, "renamed");
  mkdirSync(join(root, "notes"), { recursive: true });
  writeFileSync(join(root, "notes", "b.md"), "Alice works at Acme.");
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace: uniqueNs("mcp_sync_move") });
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
  try {
    await callTool("sync_folder", { directory: "notes" });
    renameSync(join(root, "notes", "b.md"), join(root, "notes", "moved.md"));
    for (const dry_run of [true, false]) {
      const args = { directory: "notes", remove_missing: true, dry_run };
      const out = (await callTool("sync_folder", args)).result as Synced;
      expect([out.sources.map((s) => [s.source_id, s.status, s.moved_from]), out.warnings]).toEqual([
        [["notes/moved.md", "moved", "notes/b.md"]],
        [],
      ]);
    }
  } finally {
    cwd.mockRestore();
  }
});

it("keeps every failed source's warning", async () => {
  const folder = join(dir, "failed");
  mkdirSync(folder);
  for (let i = 0; i < 55; i++) writeFileSync(join(folder, `bad${i}.md`), Buffer.from([0xff, 0xfe]));
  for (const name of ["y.md", "z.md"]) writeFileSync(join(folder, name), "BOOM");
  const g = open({
    extractor: {
      extract: async () => {
        throw new Error("provider 500");
      },
    },
  });
  const scan = scanFolder(folder, [globPattern("**/*.md")]);
  const result = await syncFiles(g, folder, scan, new Set(scan.found.keys()), {});
  const out = boundedSync(toJsonable(surfaced(result)) as Record<string, unknown>) as Synced & {
    counts: { unchanged: number; warnings: number };
    truncated: boolean;
  };
  expect(out.sources.filter((s) => s.status === "failed").map((s) => s.source_id)).toEqual([
    "failed/y.md",
    "failed/z.md",
  ]);
  expect(out.warnings.filter((w) => w.code === "source_failed").map((w) => w.source_id)).toEqual([
    "failed/y.md",
    "failed/z.md",
  ]);
  expect([out.counts, out.warnings.length, out.truncated]).toEqual([{ unchanged: 0, warnings: 57 }, 50, true]);
});

it("syncs a folder inside the MCP server's working directory", async () => {
  const root = join(dir, "project");
  mkdirSync(join(root, "notes"), { recursive: true });
  writeFileSync(join(root, "notes", "a.md"), "Alice works at Acme.");
  writeFileSync(join(root, "notes", "b.txt"), "Bob knows Carol.");
  writeFileSync(join(root, "notes", "empty.md"), " \n");
  writeFileSync(join(root, "kept.md"), "Carol knows Dan.");
  writeFileSync(join(dir, "secret.md"), "Dan met Erin.");
  symlinkSync(join(root, "kept.md"), join(root, "notes", "inner.md"));
  symlinkSync(join(dir, "secret.md"), join(root, "notes", "outer.md"));
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace: uniqueNs("mcp_sync") });
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
  try {
    const first = (await callTool("sync_folder", { directory: "notes" })).result as Synced;
    expect(first.sources.map((s) => [s.source_id, s.status])).toEqual([
      ["notes/a.md", "added"],
      ["notes/b.txt", "added"],
      ["notes/inner.md", "added"],
    ]);
    expect(first.warnings.slice(0, 1).map((w) => [w.code, w.source_id, w.message])).toEqual([
      [
        "source_skipped",
        "notes/outer.md",
        "notes/outer.md was skipped: it leads outside the server's working directory",
      ],
    ]);
    const args = { directory: "notes", globs: ["*.md"], remove_missing: true };
    const narrowed = (await callTool("sync_folder", args)).result as Synced;
    expect(narrowed.sources).toEqual([]);
    rmSync(join(root, "notes", "b.txt"));
    const second = (await callTool("sync_folder", args)).result as Synced;
    expect(second.sources.map((s) => [s.source_id, s.status])).toEqual([["notes/b.txt", "removed"]]);
    expect([second.sources[0]!.source_diff!.retired.length > 0, second.warnings.at(-1)!.code]).toEqual([
      true,
      "fact_retired_by_source",
    ]);
    for (const outside of ["..", dir, "notes/../.."]) {
      const { result, isError } = await callTool("sync_folder", { directory: outside });
      expect([isError, (result as { error: string }).error]).toEqual([
        true,
        `sync_folder reads only directories inside the server's working directory; '${outside}' is outside it`,
      ]);
    }
    const missing = (await callTool("sync_folder", { directory: "nope" })).result;
    expect(missing).toMatchObject({ error: "'nope' is not a directory", code: "invalid_argument", field: "directory" });
    cwd.mockReturnValue(homedir());
    const home = (await callTool("sync_folder", { directory: "." })).result as { error: string };
    expect(home.error).toMatch(/^sync_folder reads only .* the home or filesystem root here/);
  } finally {
    cwd.mockRestore();
  }
});

it("skips what .gitignore and .selfgraphignore exclude", async () => {
  const root = join(dir, "ignored");
  for (const sub of ["private", "drafts", "linked"]) mkdirSync(join(root, sub), { recursive: true });
  writeFileSync(join(root, ".gitignore"), "private/\n*.local.md\n");
  writeFileSync(join(root, "drafts", ".selfgraphignore"), "*.md\n!keep.md\n");
  writeFileSync(join(root, "rules"), "*.md\n");
  symlinkSync(join(root, "rules"), join(root, "linked", ".gitignore"));
  for (const name of [
    "meeting.md",
    "private/a.txt",
    "config.local.md",
    "drafts/plan.md",
    "drafts/keep.md",
    "linked/a.md",
  ]) {
    writeFileSync(join(root, name), "Alice met Bob at Acme.");
  }
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace: uniqueNs("mcp_sync_ignore") });
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
  try {
    const out = (await callTool("sync_folder", { directory: "." })).result as Synced;
    expect(out.sources.map((s) => s.source_id)).toEqual(["ignored/drafts/keep.md", "ignored/meeting.md"]);
    expect(out.warnings[0]!.message).toBe(
      "ignored/linked/ was skipped: its .gitignore is a link, over 64 KiB, or cannot be read",
    );
  } finally {
    cwd.mockRestore();
  }
});

it("retires a file deleted after the project folder moved", async () => {
  const [before, after] = [join(dir, "proj-a"), join(dir, "proj-b")];
  mkdirSync(join(before, "notes"), { recursive: true });
  writeFileSync(join(before, "notes", "a.md"), "Ann Lee works at Acme Corp.");
  writeFileSync(join(before, "notes", "b.md"), "Bob Ray works at Globex Inc.");
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace: uniqueNs("mcp_sync_moved") });
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(before);
  try {
    await callTool("sync_folder", { directory: "notes" });
    renameSync(before, after);
    rmSync(join(after, "notes", "b.md"));
    cwd.mockReturnValue(after);
    const out = (await callTool("sync_folder", { directory: "notes", remove_missing: true })).result as Synced;
    expect(out.sources.map((s) => [s.source_id, s.status])).toEqual([["notes/b.md", "removed"]]);
  } finally {
    cwd.mockRestore();
  }
});

/**
 * Build a repository whose ignore rules sit above its notes folder, with a fake home for git's global files.
 *
 * @param name (string): the test directory name.
 * @return ([string, string]): the fake home and the repository root.
 */
function outerRepo(name: string): [string, string] {
  const home = join(dir, name, "home");
  const repo = join(dir, name, "repo");
  mkdirSync(join(home, "xdg", "git"), { recursive: true });
  mkdirSync(join(repo, ".git", "info"), { recursive: true });
  mkdirSync(join(repo, "notes", "private"), { recursive: true });
  for (const file of ["a.md", "db.secret.md", "excluded.md", "plan.draft.md", "private/p.md"]) {
    writeFileSync(join(repo, "notes", file), "Alice met Bob at Acme.");
  }
  writeFileSync(join(repo, ".gitignore"), "notes/private/\n*.secret.md\n");
  writeFileSync(join(repo, ".git", "info", "exclude"), "notes/excluded.md\n");
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", join(home, "xdg"));
  return [home, repo];
}

it("applies the repository ignore rules above the synced folder", async () => {
  const [home, repo] = outerRepo("outer");
  writeFileSync(join(home, ".gitconfig"), '[user]\n\tname = x\n[core]\n\texcludesFile = "~/global-ignore"\n');
  writeFileSync(join(home, "global-ignore"), "*.draft.md\n");
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace: uniqueNs("mcp_sync_outer") });
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(repo);
  try {
    const out = (await callTool("sync_folder", { directory: "notes" })).result as Synced;
    expect(out.sources.map((s) => s.source_id)).toEqual(["notes/a.md"]);
  } finally {
    cwd.mockRestore();
    vi.unstubAllEnvs();
  }
});

it("reads the default global excludes file and skips a folder under an ignored directory", () => {
  const [home, repo] = outerRepo("outer-default");
  writeFileSync(join(home, "xdg", "git", "ignore"), "*.draft.md\n");
  try {
    expect([...scanFolder(join(repo, "notes"), [globPattern("**/*.md")]).found.keys()].sort()).toEqual(["a.md"]);
    writeFileSync(join(repo, ".gitignore"), "/notes/\n");
    expect([...scanFolder(join(repo, "notes", "private"), [globPattern("**/*.md")]).found.keys()]).toEqual([]);
    expect([...scanFolder(repo, [globPattern("**/*.md")]).found.keys()]).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("stays strict when one exclude file cannot be read", () => {
  const [home, repo] = outerRepo("outer-strict");
  writeFileSync(join(home, ".gitconfig"), "[core]\n\texcludesFile = ~/global-ignore\n");
  writeFileSync(join(home, "global-ignore"), "*.draft.md\n");
  writeFileSync(join(repo, ".git", "info", "exclude"), `${"#".repeat(70_000)}\n`);
  try {
    const scan = scanFolder(join(repo, "notes"), [globPattern("**/*.md")]);
    expect(scan.found.size).toBe(0);
    expect(scan.unreadable).toEqual([["", ".git/info/exclude above it is a link, over 64 KiB, or cannot be read"]]);
  } finally {
    vi.unstubAllEnvs();
  }
});

it.skipIf(!SHUT_FOLDERS)("reports a .git link into an unreadable folder instead of throwing", () => {
  const [home, repo] = outerRepo("outer-shut-git");
  writeFileSync(join(home, ".gitconfig"), "[core]\n\texcludesFile = ~/global-ignore\n");
  writeFileSync(join(home, "global-ignore"), "*.draft.md\n");
  mkdirSync(join(dir, "outer-shut-git", "shut"));
  renameSync(join(repo, ".git"), join(dir, "outer-shut-git", "shut", "git"));
  symlinkSync(join(dir, "outer-shut-git", "shut", "git"), join(repo, ".git"));
  chmodSync(join(dir, "outer-shut-git", "shut"), 0);
  let scan: ReturnType<typeof scanFolder>;
  try {
    scan = scanFolder(join(repo, "notes"), [globPattern("**/*.md")]);
  } finally {
    chmodSync(join(dir, "outer-shut-git", "shut"), 0o755);
    vi.unstubAllEnvs();
  }
  expect(scan.found.size).toBe(0);
  const unread = ["the .git file", "the .git/commondir file", "the .git/config file", ".git/info/exclude"];
  expect(scan.unreadable).toEqual(
    unread.map((name) => [
      "",
      `${name} above it is a link, over ${name.includes("config") ? "4 MiB" : "64 KiB"}, or cannot be read`,
    ]),
  );
});

it("treats a dangling global excludes link as absent", () => {
  const [home, repo] = outerRepo("outer-dangling");
  symlinkSync(join(dir, "outer-dangling", "nowhere"), join(home, "xdg", "git", "ignore"));
  try {
    const scan = scanFolder(join(repo, "notes"), [globPattern("**/*.md")]);
    expect([...scan.found.keys()].sort()).toEqual(["a.md", "plan.draft.md"]);
    expect(scan.unreadable).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("reads a git config over 64 KiB and fails closed over 4 MiB", () => {
  const [home, repo] = outerRepo("outer-big-config");
  let branches = "";
  for (let i = 0; i < 2000; i++) branches += `[branch "f${i}"]\n\tremote = origin\n\tmerge = refs/heads/f${i}\n`;
  writeFileSync(join(repo, ".git", "config"), `${branches}[core]\n\texcludesFile = ~/global-ignore\n`);
  writeFileSync(join(home, "global-ignore"), "*.draft.md\n");
  try {
    const scan = scanFolder(join(repo, "notes"), [globPattern("**/*.md")]);
    expect([[...scan.found.keys()].sort(), scan.unreadable]).toEqual([["a.md"], []]);
    writeFileSync(join(home, ".gitconfig"), `${"#".repeat(4 << 20)}\n`);
    const big = scanFolder(join(repo, "notes"), [globPattern("**/*.md")]);
    expect([big.found.size, big.unreadable]).toEqual([
      0,
      [["", "the ~/.gitconfig file above it is a link, over 4 MiB, or cannot be read"]],
    ]);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("skips a link to a file the scan also finds", () => {
  const notes = join(dir, "linked-notes");
  mkdirSync(join(notes, "sub"), { recursive: true });
  writeFileSync(join(notes, "a.md"), "Ann works at Acme.");
  symlinkSync("a.md", join(notes, "alias.md"));
  symlinkSync("../alias.md", join(notes, "sub", "deep.md"));
  expect([...scanFolder(notes, [globPattern("**/*.md")]).found.keys()].sort()).toEqual(["a.md"]);
  expect([...scanFolder(notes, [globPattern("alias.md")]).found.keys()]).toEqual(["alias.md"]);
});

it("warns and retires nothing when the synced folder is ignored", async () => {
  const [, repo] = outerRepo("outer-ignored-dir");
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace: uniqueNs("mcp_sync_ignored_dir") });
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(repo);
  try {
    await callTool("sync_folder", { directory: "notes" });
    writeFileSync(join(repo, ".gitignore"), "/notes/\n");
    const out = (await callTool("sync_folder", { directory: "notes", remove_missing: true })).result as Synced;
    writeFileSync(join(repo, ".gitignore"), "notes/private/\n*.secret.md\n");
    const again = (await callTool("sync_folder", { directory: "notes" })).result as Synced;
    expect(out.sources).toEqual([]);
    expect(out.warnings.map((w) => [w.code, w.message])).toEqual([
      ["source_skipped", "notes/ was skipped: an ignore rule above it excludes it"],
    ]);
    expect(again.sources).toEqual([]);
  } finally {
    cwd.mockRestore();
    vi.unstubAllEnvs();
  }
});

it("warns and retires nothing when ignore rules exclude every file in the synced folder", async () => {
  const [, repo] = outerRepo("outer-ignored-files");
  writeFileSync(join(repo, "notes", ".gitkeep"), "");
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace: uniqueNs("mcp_sync_ignored_files") });
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(repo);
  const sync = async (directory: string, remove_missing = false) =>
    (await callTool("sync_folder", { directory, remove_missing })).result as Synced;
  try {
    await sync("notes");
    const outs: Synced[] = [];
    for (const rules of ["notes/*\n!notes/.gitkeep\n", "notes/**\n"]) {
      writeFileSync(join(repo, ".gitignore"), rules);
      outs.push(await sync("notes", true));
    }
    writeFileSync(join(repo, ".gitignore"), "notes/private/\n*.secret.md\n");
    writeFileSync(join(repo, "notes", ".gitignore"), "*\n");
    outs.push(await sync("notes", true));
    rmSync(join(repo, "notes", ".gitignore"));
    const again = await sync("notes");
    mkdirSync(join(repo, "logs"));
    writeFileSync(join(repo, "logs", "a.md"), "Alice met Bob at Acme.");
    await sync("logs");
    rmSync(join(repo, "logs", "a.md"));
    writeFileSync(join(repo, "logs", "run.tmp"), "x");
    writeFileSync(join(repo, "logs", ".gitignore"), "*.tmp\n");
    const gone = await sync("logs", true);
    for (const out of outs) {
      expect(out.sources).toEqual([]);
      expect(out.warnings.map((w) => [w.code, w.message])).toEqual([
        ["source_skipped", "notes/ was skipped: an ignore rule excludes every file it would sync"],
      ]);
    }
    expect(again.sources).toEqual([]);
    expect(gone.sources.map((s) => [s.source_id, s.status])).toEqual([["logs/a.md", "removed"]]);
  } finally {
    cwd.mockRestore();
    vi.unstubAllEnvs();
  }
});
