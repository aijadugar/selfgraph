import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { expect, it, vi } from "vitest";
import { codeStamps } from "../src/cli.js";
import { checkRoots, limitsOf, MAX_ROOTS, type Walk, type WalkOptions, walk } from "../src/code/files.js";
import { ValidationError } from "../src/index.js";
import { CODE_LIMITS } from "../src/models.js";
import { tempDir } from "./helpers.js";

const base = tempDir("sg-code-files-");

/**
 * Write files under a root, then walk it.
 *
 * @param root (string): the root directory.
 * @param files (Record<string, string | Uint8Array>): file content by path relative to the root.
 * @param limits (unknown): the bounds to change.
 * @param options (Partial<WalkOptions>): languages, patterns and available, each optional.
 * @return (Promise<Walk>): the walk.
 */
async function scan(
  root: string,
  files: Record<string, string | Uint8Array>,
  limits: unknown = null,
  options: Partial<WalkOptions> = {},
): Promise<Walk> {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  const [real, prefixes] = await checkRoots([root]);
  return walk(real, prefixes, {
    languages: options.languages ?? null,
    patterns: options.patterns ?? [],
    limits: limitsOf(limits),
    available: options.available ?? (() => true),
  });
}

const fresh = () => mkdtempSync(join(base, "t-"));

/**
 * Build a repository whose ignore rules above apps/web exclude most of its files.
 *
 * @param dir (string): the test folder.
 * @return (Promise<[string, string]>): the repository root and the apps/web subfolder.
 */
async function repo(dir: string): Promise<[string, string]> {
  const home = join(dir, "home");
  mkdirSync(join(home, "xdg"), { recursive: true });
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("XDG_CONFIG_HOME", join(home, "xdg"));
  writeFileSync(join(home, ".gitconfig"), "[core]\n\texcludesFile = ~/global-ignore\n");
  writeFileSync(join(home, "global-ignore"), "*.draft.py\n");
  const root = join(dir, "repo");
  mkdirSync(join(root, ".git", "info"), { recursive: true });
  writeFileSync(join(root, ".git", "info", "exclude"), "local_only.py\n");
  writeFileSync(join(root, ".gitignore"), "*.gen.py\ngenerated/\napps/web/anchored.py\n");
  writeFileSync(join(root, ".selfgraphignore"), "secret.py\n");
  mkdirSync(join(root, "apps"), { recursive: true });
  writeFileSync(join(root, "apps", ".gitignore"), "mid.py\n");
  const sub = join(root, "apps", "web");
  await scan(sub, {
    "main.py": "",
    "keep.py": "",
    "app.gen.py": "",
    "generated/g.py": "",
    "local_only.py": "",
    "secret.py": "",
    "mid.py": "",
    "anchored.py": "",
    "x.draft.py": "",
  });
  return [root, sub];
}

it("applies the ignore rules above a subfolder root", async () => {
  const [root, sub] = await repo(fresh());
  try {
    const out = await scan(sub, {});
    expect(out.files.map((f) => f.path)).toEqual(["keep.py", "main.py"]);
    expect([out.ignored, out.notices]).toEqual([7, []]);
    expect((await scan(root, {})).files.map((f) => f.path)).toEqual(["apps/web/keep.py", "apps/web/main.py"]);
    expect((await scan(sub, {}, null, { patterns: ["/keep.py"] })).files.map((f) => f.path)).toEqual(["main.py"]);
    const stamped = [...codeStamps([sub], []).keys()]
      .filter((path) => !relative(sub, path).startsWith(".."))
      .map((path) => relative(sub, path).split(sep).join("/"));
    expect(stamped).not.toContain("generated/g.py");
    expect(stamped).toContain("main.py");
  } finally {
    vi.unstubAllEnvs();
  }
});

it("indexes nothing under a root an ignore rule above it excludes", async () => {
  const [root, sub] = await repo(fresh());
  try {
    writeFileSync(join(root, ".gitignore"), "/apps/\n");
    const out = await scan(sub, {});
    expect([out.files, out.ignored]).toEqual([[], 1]);
    expect(out.notices.map((n) => [n.path, n.code])).toEqual([["", "ignored_root"]]);
    const stamps = codeStamps([sub], []);
    expect([...stamps.keys()].filter((path) => !relative(sub, path).startsWith(".."))).toEqual([]);
    expect(stamps.has(realpathSync(join(root, ".gitignore")))).toBe(true);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("sees ignore rule edits above the root when polling for watch", async () => {
  const dir = fresh();
  const [root, sub] = await repo(dir);
  const home = join(dir, "home");
  try {
    let seen = codeStamps([sub], []);
    const edits = [
      () => writeFileSync(join(root, ".gitignore"), "*.gen.py\ngenerated/\napps/web/main.py\n"),
      () => writeFileSync(join(root, "apps", ".selfgraphignore"), "keep.py\n"),
      () => rmSync(join(root, "apps", ".selfgraphignore")),
      () => writeFileSync(join(root, ".git", "info", "exclude"), "local_only.py\nmain.py\n"),
      () => writeFileSync(join(home, "global-ignore"), "*.draft.py\nkeep.py\n"),
      () => rmSync(join(root, ".selfgraphignore")),
      () => writeFileSync(join(home, ".gitconfig"), "[core]\n\texcludesFile = ~/other-ignore\n"),
    ];
    for (const edit of edits) {
      edit();
      const found = codeStamps([sub], []);
      expect(found).not.toEqual(seen);
      seen = found;
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

it.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
  "reports a .git link into an unreadable folder instead of throwing",
  async () => {
    const dir = fresh();
    const [root, sub] = await repo(dir);
    mkdirSync(join(dir, "shut"));
    renameSync(join(root, ".git"), join(dir, "shut", "git"));
    symlinkSync(join(dir, "shut", "git"), join(root, ".git"));
    chmodSync(join(dir, "shut"), 0);
    let out: Walk;
    try {
      out = await scan(sub, {});
    } finally {
      chmodSync(join(dir, "shut"), 0o755);
      vi.unstubAllEnvs();
    }
    expect(out.files.map((f) => f.path)).toEqual(["keep.py", "local_only.py", "main.py"]);
    const unread = ["the .git file", "the .git/commondir file", "the .git/config file", ".git/info/exclude"];
    expect(out.notices.map((n) => [n.path, n.code, n.message])).toEqual(
      unread.map((name) => ["", "unreadable_ignore_file", `${name} cannot be read; its rules are not applied`]),
    );
  },
);

it.skipIf(process.platform === "win32")(
  "reports a named pipe in place of an ignore file without waiting",
  async () => {
    const [root, sub] = await repo(fresh());
    const pipes = [join(root, ".git", "info", "exclude"), join(sub, ".gitignore")];
    rmSync(pipes[0]!);
    execFileSync("mkfifo", pipes);
    const writers = pipes.map((pipe) => spawn("sh", ["-c", 'sleep 8; : > "$0"', pipe]));
    try {
      const began = performance.now();
      const out = await scan(sub, {});
      expect(performance.now() - began).toBeLessThan(5000);
      expect(out.files.map((f) => f.path)).toEqual(["keep.py", "local_only.py", "main.py"]);
      expect(out.notices.map((n) => [n.path, n.code, n.message])).toEqual([
        ["", "unreadable_ignore_file", ".git/info/exclude cannot be read; its rules are not applied"],
        [".gitignore", "unreadable_ignore_file", "the ignore file cannot be read; its rules are not applied"],
      ]);
    } finally {
      for (const writer of writers) writer.kill();
      vi.unstubAllEnvs();
    }
  },
  30_000,
);

it("keeps a readable exclude file when the other cannot be read", async () => {
  const dir = fresh();
  const [root, sub] = await repo(dir);
  const home = join(dir, "home");
  try {
    writeFileSync(join(root, ".git", "info", "exclude"), `${"#".repeat(70_000)}\n`);
    let out = await scan(sub, {});
    expect(out.files.map((f) => f.path)).toEqual(["keep.py", "local_only.py", "main.py"]);
    expect(out.notices.map((n) => [n.path, n.code, n.message])).toEqual([
      ["", "unreadable_ignore_file", ".git/info/exclude cannot be read; its rules are not applied"],
    ]);
    writeFileSync(join(root, ".git", "info", "exclude"), "local_only.py\n");
    writeFileSync(join(home, "global-ignore"), `${"#".repeat(70_000)}\n`);
    out = await scan(sub, {});
    expect(out.files.map((f) => f.path)).toEqual(["keep.py", "main.py", "x.draft.py"]);
    expect(out.notices.map((n) => [n.path, n.code, n.message])).toEqual([
      ["", "unreadable_ignore_file", "the global excludes file cannot be read; its rules are not applied"],
    ]);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("keeps a source folder named like a build folder when a not rule says so", async () => {
  const root = fresh();
  const files = { "build/out.py": "", "src/build/a.py": "", "src/release/b.py": "", "web/node_modules/c.py": "" };
  const out = await scan(root, files);
  expect([out.files.map((f) => f.path), out.ignored]).toEqual([[], 4]);
  writeFileSync(join(root, ".selfgraphignore"), "!src/build/\n");
  expect((await scan(root, {})).files.map((f) => f.path)).toEqual(["src/build/a.py"]);
  const kept = await scan(root, {}, null, { patterns: ["!release/", "!node_modules/"] });
  expect(kept.files.map((f) => f.path)).toEqual(["src/build/a.py", "src/release/b.py", "web/node_modules/c.py"]);
});

it("sees edits in a folder a not rule keeps when polling for watch", async () => {
  const root = fresh();
  await scan(root, {
    "build/out.py": "",
    "src/build/a.py": "x = 1\n",
    "vendor/v.py": "",
    ".selfgraphignore": "!src/build/\n",
  });
  const before = codeStamps([root], ["!vendor/"]);
  expect([...before.keys()].map((path) => relative(root, path).split(sep).join("/")).sort()).toEqual([
    ".selfgraphignore",
    "src/build/a.py",
    "vendor/v.py",
  ]);
  writeFileSync(join(root, "src", "build", "a.py"), "x = 22\n");
  expect(codeStamps([root], ["!vendor/"])).not.toEqual(before);
});

it("selects TSX files along with TypeScript", async () => {
  const root = fresh();
  const out = await scan(root, { "a.ts": "", "b.tsx": "", "c.js": "" }, null, { languages: ["typescript"] });
  expect(out.files.map((f) => f.path)).toEqual(["a.ts", "b.tsx"]);
  expect(out.skipped.map((s) => [s.path, s.reason])).toEqual([["c.js", "not_selected"]]);
  expect((await scan(root, {}, null, { languages: ["tsx"] })).files.map((f) => f.path)).toEqual(["b.tsx"]);
});

it.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
  "reports unreadable files and directories",
  async () => {
    const root = fresh();
    await scan(root, { "a.py": "", "locked.py": "", "shut/c.py": "" });
    chmodSync(join(root, "locked.py"), 0);
    chmodSync(join(root, "shut"), 0);
    let out: Walk;
    try {
      out = await scan(root, {});
    } finally {
      chmodSync(join(root, "locked.py"), 0o644);
      chmodSync(join(root, "shut"), 0o755);
    }
    expect(out.files.map((f) => f.path)).toEqual(["a.py"]);
    expect(out.skipped.map((s) => [s.path, s.reason])).toEqual([["locked.py", "unreadable"]]);
    expect(out.notices.map((n) => [n.path, n.code])).toEqual([["shut", "unreadable_directory"]]);
  },
);

it("raises when a limit is exceeded and rejects bad limits", async () => {
  const root = fresh();
  const files = Object.fromEntries([0, 1, 2, 3].map((i) => [`m${i}.py`, "x = 1\n"]));
  expect((await scan(root, files, { files: 4, entries: 4, total_bytes: 24 })).files).toHaveLength(4);
  for (const [limits, message] of [
    [{ files: 3 }, "code index exceeds 3 source files; index a narrower folder"],
    [{ entries: 3 }, "code index exceeds 3 directory entries"],
    [{ total_bytes: 23 }, "code index exceeds 23 bytes of source"],
    [{ files: true }, "limits.files must be an integer, got boolean"],
  ] as Array<[unknown, string]>) {
    await expect(scan(root, {}, limits)).rejects.toThrow(ValidationError);
    await expect(scan(root, {}, limits)).rejects.toThrow(message);
  }
  expect([limitsOf(null), limitsOf({ files: 3 })]).toEqual([CODE_LIMITS, { ...CODE_LIMITS, files: 3 }]);
});

it("gives a notice for a nested go.mod or Cargo.toml the walk cannot use", async () => {
  const root = fresh();
  const files = { "go.mod": "", "go/go.mod": "", "rust/Cargo.toml": "", "web/package.json": "", "main.py": "" };
  const out = await scan(root, files);
  expect(out.notices.map((n) => [n.path, n.code])).toEqual([
    ["go/go.mod", "nested_project_file"],
    ["rust/Cargo.toml", "nested_project_file"],
  ]);
  expect(out.notices[0]!.message).toBe(
    "go.mod cannot be read, is over 262144 bytes, or names no package, so imports through it are not resolved",
  );
  expect((await scan(root, {}, null, { languages: ["rust"] })).notices.map((n) => n.path)).toEqual(["rust/Cargo.toml"]);
  const used = { "go/go.mod": "module example.com/go\n", "rust/Cargo.toml": '[package]\nname = "rust"\n' };
  expect((await scan(root, { ...used, "all/Cargo.toml": "[workspace]\n" })).notices).toEqual([]);
  writeFileSync(join(root, "web/package.json"), " ".repeat(262_145));
  expect((await scan(root, {})).notices.map((n) => n.path)).toEqual(["web/package.json"]);
  writeFileSync(join(root, "web/package.json"), "");
  expect((await scan(root, {}, null, { languages: ["python"] })).notices).toEqual([]);
});

it("checks and prefixes roots", async () => {
  const dir = fresh();
  const [one, two, twin] = [join(dir, "one"), join(dir, "x", "two"), join(dir, "y", "one")];
  for (const path of [join(one, "a.py"), join(two, "b.py"), join(twin, "c.py")]) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
  }
  const [real, prefixes] = await checkRoots([one, two]);
  expect([real, prefixes]).toEqual([
    [realpathSync(one), realpathSync(two)],
    ["one/", "two/"],
  ]);
  const out = await walk(real, prefixes, { languages: null, patterns: [], limits: CODE_LIMITS, available: () => true });
  expect(out.files.map((f) => [f.root, f.source_id])).toEqual([
    [0, "one/a.py"],
    [1, "two/b.py"],
  ]);
  expect((await checkRoots([one]))[1]).toEqual([""]);
  symlinkSync(one, join(dir, "ln"), "dir");
  for (const [roots, message] of [
    [[], "between 1 and 8 root directories, got 0"],
    [Array(MAX_ROOTS + 1).fill(one), "between 1 and 8 root directories, got 9"],
    [[""], "each code root must be a non-empty path"],
    [[join(dir, "missing")], "does not exist"],
    [[join(one, "a.py")], "must be a directory, not a file or a symbolic link"],
    [[join(dir, "ln")], "must be a directory, not a file or a symbolic link"],
    [[one, one], "code roots must not overlap"],
    [[dir, one], "code roots must not overlap"],
    [[one, twin], "code roots must have different directory names"],
  ] as Array<[string[], string]>) {
    await expect(checkRoots(roots)).rejects.toThrow(message);
  }
});

it("reads a file with LF line endings and no BOM", async () => {
  const out = await scan(fresh(), { "a.py": "\uFEFFx = 1\r\ny = 2\rz = 3\n" });
  expect(out.files.map((f) => f.text)).toEqual(["x = 1\ny = 2\nz = 3\n"]);
});
