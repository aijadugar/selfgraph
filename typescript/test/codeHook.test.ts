import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";

import { beforeAll, describe, expect, it, vi } from "vitest";

import { hookCommand, hookLine, hookSharesDefault, SHARED_NAMESPACE } from "../src/install.js";
import { shellQuote } from "../src/internal/py.js";
import { SETTING_KEYS } from "../src/runtime.js";
import { buildCli, CLI, runCli, tempDir } from "./helpers.js";

const HOOKS = ["post-commit", "post-merge", "post-checkout"];
const START = "# >>> selfgraph code hook >>>\n";
const END = "# <<< selfgraph code hook <<<\n";
const FRESH = 'selfgraph_log="$(git rev-parse --git-dir)/selfgraph-hook.log"; rm -f "$selfgraph_log" || :; ';
const DONE = ' && echo "exit 0" || echo "exit $?"';
const RUN = hookLine(hookCommand(CLI), {}, [], "/repo", "").match(/\( \((.*) code index \. &&/)![1]!;
const base = tempDir("sg-hook-");
const ENV: Record<string, string | undefined> = {
  ...Object.fromEntries(
    Object.keys(process.env)
      .filter((k) => k.startsWith("GIT_"))
      .map((k) => [k, undefined]),
  ),
  ...Object.fromEntries(SETTING_KEYS.map((key) => [`SELFGRAPH_${key.toUpperCase()}`, undefined])),
  GIT_CONFIG_GLOBAL: devNull,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CEILING_DIRECTORIES: base,
  HOME: base,
};

/**
 * Run git with no global config and no inherited GIT_* variables.
 *
 * @param cwd (string): the folder to run in.
 * @param args (string[]): the git arguments.
 * @param extra (Record<string, string>): more environment variables.
 * @return (ReturnType<typeof spawnSync>): the finished process.
 */
function git(cwd: string, args: string[], extra: Record<string, string> = {}) {
  const env: Record<string, string | undefined> = { ...process.env, ...ENV, ...extra };
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key];
  return spawnSync("git", args, { cwd, env, encoding: "utf8" });
}

/**
 * Make a new git repository.
 *
 * @return (string): its working tree.
 */
function repo(): string {
  const root = join(mkdtempSync(join(base, "case-")), "repo");
  mkdirSync(root);
  git(root, ["init", "-q"]);
  return root;
}

/**
 * The hook line expected for a working tree.
 *
 * @param root (string): a folder in the working tree.
 * @param settings (Record<string, string>): the settings given as flags.
 * @return (string): the line and its newline.
 */
const line = (root: string, settings: Record<string, string> = {}): string =>
  hookLine(hookCommand(CLI), settings, [], git(root, ["rev-parse", "--show-toplevel"]).stdout.trim(), "");

const block = (root: string): string => START + line(root) + END;

/**
 * Run the built CLI's code hook install command in a folder.
 *
 * @param cwd (string): the folder.
 * @param args (string[]): the arguments after install.
 * @return ({ code: number; out: string[]; err: string }): the exit code, stdout lines, and stderr.
 */
function hook(cwd: string, args: string[] = []) {
  const res = runCli(["code", "hook", "install", ...args], { cwd, env: ENV });
  return { code: res.code, out: String(res.out).split("\n").filter(Boolean), err: res.err };
}

beforeAll(buildCli);

describe("code hook install", () => {
  it("writes three executable hooks that index in the background, idempotently", () => {
    const root = repo();
    const first = hook(root);
    expect(first.code).toBe(0);
    expect(first.out).toEqual(HOOKS.map((name) => `${name}: wrote .git/hooks/${name}`));
    for (const name of HOOKS) {
      const path = join(root, ".git/hooks", name);
      expect(readFileSync(path, "utf8")).toBe(`#!/bin/sh\n${block(root)}`);
      if (process.platform !== "win32") expect(statSync(path).mode & 0o100).toBe(0o100);
    }
    expect(hook(root).out).toEqual(HOOKS.map((name) => `${name}: unchanged .git/hooks/${name}`));
    expect(hookCommand(CLI)).toEqual([process.execPath, realpathSync(CLI)]);
  });

  it("says when the hook's code and the MCP server's notes share the default namespace", () => {
    const root = repo();
    const notes = (...args: string[]) => {
      const res = runCli(args, { cwd: root, env: ENV });
      expect([res.code, res.err]).toEqual([0, expect.any(String)]);
      return res.err.split(`note: ${SHARED_NAMESPACE}\n`).length - 1;
    };
    expect(notes("code", "hook", "install")).toBe(1);
    expect(notes("-q", "code", "hook", "install")).toBe(0);
    vi.stubEnv("GIT_CEILING_DIRECTORIES", base);
    const cwd = process.cwd();
    try {
      process.chdir(root);
      expect(hookSharesDefault()).toBe(true);
      expect(notes("--namespace", "code", "code", "hook", "install")).toBe(0);
      expect(hookSharesDefault()).toBe(false);
      expect(notes("code", "hook", "install", "--remove")).toBe(0);
      expect(hookSharesDefault()).toBe(false);
    } finally {
      process.chdir(cwd);
      vi.unstubAllEnvs();
    }
  });

  it("passes flags, roots and folder, and replaces its block on reinstall", () => {
    const root = repo();
    mkdirSync(join(root, "app/src"), { recursive: true });
    const app = join(root, "app");
    const args = ["src", ".", "--store", "kuzu", "--uri", "code db.kuzu", "--namespace", "it's"];
    expect(hook(app, args).out[0]).toBe("post-commit: wrote ../.git/hooks/post-commit");
    const top = git(root, ["rev-parse", "--show-toplevel"]).stdout.trim();
    const run = `if [ "$(git rev-parse --show-toplevel)" = ${shellQuote(top)} ]; then ${FRESH}( (cd app && ${RUN} --store kuzu --uri 'code db.kuzu' --namespace 'it'"'"'s' code index src .${DONE})`;
    expect(readFileSync(join(root, ".git/hooks/post-merge"), "utf8").split("\n")[2]).toBe(
      `${run} & ) </dev/null >"$selfgraph_log" 2>&1 || :; fi`,
    );
    const refused = hook(app, ["--namespace", "other", "--auth", "u:p"]);
    expect([refused.code, refused.err.includes("--auth holds a credential")]).toEqual([2, true]);
    hook(app, ["--store", "sqlite", "--namespace", "other", "--auth", "ignored", "--start-local"]);
    const text = readFileSync(join(root, ".git/hooks/post-merge"), "utf8");
    expect(text.split("selfgraph code hook >>>")).toHaveLength(2);
    expect(text).toContain(`(cd app && ${RUN} --store sqlite --namespace other --start-local code index .${DONE})`);
    hook(app, ["--store", "sqlite", "--no-start-local"]);
    expect(readFileSync(join(root, ".git/hooks/post-merge"), "utf8")).toContain(
      `(cd app && ${RUN} --store sqlite --no-start-local code index .${DONE})`,
    );
  });

  it("refuses a hook whose block lost its end marker and leaves every hook alone", () => {
    const root = repo();
    const hooks = join(root, ".git/hooks");
    const text = "#!/bin/sh\n# >>> selfgraph code hook >>>\nold\necho mine\n";
    writeFileSync(join(hooks, "post-merge"), text);
    const message =
      "error[invalid_argument]: cannot update '.git/hooks/post-merge': line 2 has '# >>> selfgraph code hook >>>' " +
      "with no matching '# <<< selfgraph code hook <<<'; add the missing marker or delete line 2, " +
      "then run install again";
    for (const flags of [[], ["--remove"]]) {
      const res = hook(root, flags);
      expect([res.code, res.out, res.err.split("\n")[0]]).toEqual([2, [], message]);
      expect(readFileSync(join(hooks, "post-merge"), "utf8")).toBe(text);
      expect(existsSync(join(hooks, "post-commit"))).toBe(false);
    }
  });

  it("keeps other hook lines, removes only its own, and honours core.hooksPath", () => {
    const root = repo();
    writeFileSync(join(root, ".git/hooks/post-commit"), "#!/bin/sh\necho mine");
    hook(root);
    expect(readFileSync(join(root, ".git/hooks/post-commit"), "utf8")).toBe(`#!/bin/sh\necho mine\n${block(root)}`);
    const removed = hook(root, ["--remove"]);
    expect(removed.out).toEqual([
      "post-commit: removed the selfgraph lines from .git/hooks/post-commit",
      "post-merge: removed .git/hooks/post-merge",
      "post-checkout: removed .git/hooks/post-checkout",
    ]);
    expect(readFileSync(join(root, ".git/hooks/post-commit"), "utf8")).toBe("#!/bin/sh\necho mine\n");
    expect(existsSync(join(root, ".git/hooks/post-merge"))).toBe(false);
    expect(hook(root, ["--remove"]).out).toEqual(["post-commit: unchanged .git/hooks/post-commit"]);
    git(root, ["config", "core.hooksPath", "githooks"]);
    expect(hook(root).out[0]).toBe("post-commit: wrote githooks/post-commit");
    expect(readFileSync(join(root, "githooks/post-checkout"), "utf8")).toBe(`#!/bin/sh\n${block(root)}`);
  });

  it("keeps a line per repository in a shared hooks folder", () => {
    const [app, other] = [repo(), repo()];
    const hooks = join(app, "../hooks").replaceAll("\\", "/");
    const shared = join(hooks, "post-commit");
    for (const root of [app, other]) git(root, ["config", "core.hooksPath", hooks]);
    mkdirSync(hooks);
    writeFileSync(shared, `#!/bin/sh\n${START}(selfgraph code index .) &\n${END}`);
    hook(app, ["--namespace", "app"]);
    const [first, second] = [line(app, { namespace: "app" }), line(other, { namespace: "other" })];
    expect(readFileSync(shared, "utf8")).toBe(`#!/bin/sh\n${START}${first}${END}`);
    expect(hook(other, ["--remove"]).out[0]).toBe(`post-commit: unchanged ${hooks}/post-commit`);
    hook(other, ["--namespace", "other"]);
    expect(readFileSync(shared, "utf8")).toBe(`#!/bin/sh\n${START}${first}${second}${END}`);
    expect(hook(app, ["--namespace", "app"]).out[0]).toContain("unchanged");
    hook(app, ["--remove"]);
    expect(readFileSync(shared, "utf8")).toBe(`#!/bin/sh\n${START}${second}${END}`);
    hook(other, ["--remove"]);
    expect(existsSync(shared)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("runs only the line of the worktree git runs in", async () => {
    const root = repo();
    const commit = ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"];
    git(root, commit);
    const [linked, bare] = [join(root, "../linked"), join(root, "../bare")];
    git(root, ["worktree", "add", "-q", linked]);
    hook(root, ["--namespace", "app"]);
    hook(linked, ["--namespace", "linked"]);
    git(root, ["worktree", "add", "-q", bare], capture().env);
    for (const [tree, namespace] of [
      [bare, null],
      [root, "app"],
      [linked, "linked"],
    ] as const) {
      const { env, ran } = capture();
      expect(git(tree, commit, env).status).toBe(0);
      if (namespace) await waitFor(() => existsSync(ran) && readFileSync(ran, "utf8").endsWith(".\n"));
      else await new Promise((resolve) => setTimeout(resolve, 1000));
      const lines = existsSync(ran) ? readFileSync(ran, "utf8").split("\n") : [];
      expect([lines[0], lines[3]]).toEqual(namespace ? [realpathSync(tree), namespace] : [undefined, undefined]);
    }
  });

  it("refuses credentials, missing roots, and a folder outside a git repository", () => {
    const root = repo();
    for (const [args, message, field] of [
      [["--store", "neo4j", "--uri", "bolt://localhost:7687", "--auth", "u:p"], "--auth holds a credential", "auth"],
      [["--store", "neo4j", "--uri", "bolt://u:p@localhost:7687"], "--uri holds a credential", "uri"],
      [["missing"], "'missing' is not a directory", "directories"],
    ] as const) {
      const res = hook(root, [...args]);
      expect([res.code, res.out]).toEqual([2, []]);
      expect(res.err).toContain(message);
      expect(res.err).toContain(`field: ${field}`);
    }
    expect(existsSync(join(root, ".git/hooks/post-commit"))).toBe(false);
    const outside = hook(join(root, ".."));
    expect(outside.code).toBe(2);
    expect(outside.err).toContain("error[invalid_argument]: the current folder is not in a git working tree");
  });

  it("refuses hooks the block cannot run in and appends to sh-compatible ones", () => {
    for (const [text, message] of [
      ['#!/usr/bin/env python3\nprint("mine")\n', "runs with python3, not sh"],
      ["#!/usr/bin/env -S node --no-warnings\nconsole.log(1)\n", "runs with node, not sh"],
      ['#!/bin/sh\nexec npx lefthook run post-commit "$@"\n', "can stop at exec or exit"],
      ['#!/bin/sh\nif true; then\n  exec pre-commit "$@"\nfi\n', "can stop at exec or exit"],
      ["#!/bin/bash\necho mine\nexit 0\n\n# done\n", "can stop at exec or exit"],
    ] as const) {
      const root = repo();
      writeFileSync(join(root, ".git/hooks/post-merge"), text);
      const res = hook(root);
      expect([res.code, res.out]).toEqual([2, []]);
      expect(res.err).toContain(`error[invalid_argument]: .git/hooks/post-merge ${message}`);
      expect(readFileSync(join(root, ".git/hooks/post-merge"), "utf8")).toBe(text);
      expect(existsSync(join(root, ".git/hooks/post-commit"))).toBe(false);
    }
    const root = repo();
    const text = "#!/usr/bin/env bash\nexec >&2\necho mine\n";
    writeFileSync(join(root, ".git/hooks/post-commit"), text);
    expect(hook(root).code).toBe(0);
    expect(readFileSync(join(root, ".git/hooks/post-commit"), "utf8")).toBe(`${text}${block(root)}`);
  });

  it.skipIf(process.platform === "win32")("never writes through a symlinked hook", () => {
    for (const dangling of [false, true]) {
      const root = repo();
      const script = join(root, "scripts/post-commit.sh");
      mkdirSync(join(root, "scripts"));
      if (!dangling) writeFileSync(script, "#!/bin/sh\necho team\n");
      symlinkSync(script, join(root, ".git/hooks/post-commit"));
      const res = hook(root);
      expect([res.code, res.out]).toEqual([2, []]);
      expect(res.err).toContain("error[invalid_argument]: .git/hooks/post-commit is a symlink");
      expect(existsSync(script) ? readFileSync(script, "utf8") : null).toBe(dangling ? null : "#!/bin/sh\necho team\n");
    }
  });

  it.skipIf(process.platform === "win32")("runs the index on commit without waiting or failing", async () => {
    const root = repo();
    const { env, ran } = capture();
    mkdirSync(join(root, "lib"));
    hook(join(root, "lib"), ["--namespace", "app"]);
    writeFileSync(join(root, "lib/a.py"), "x = 1\n");
    git(root, ["add", "lib/a.py"]);
    const done = git(root, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x"], env);
    expect(done.status).toBe(0);
    await waitFor(() => existsSync(ran));
    const lines = readFileSync(ran, "utf8").split("\n");
    expect(realpathSync(lines[0]!)).toBe(realpathSync(join(root, "lib")));
    expect(lines.slice(1, -1)).toEqual([realpathSync(CLI), "--namespace", "app", "code", "index", "."]);
    const log = join(root, ".git/selfgraph-hook.log");
    await waitFor(() => existsSync(log) && readFileSync(log, "utf8").endsWith("exit 1\n"));
    expect(readFileSync(log, "utf8")).toBe("index failed\nexit 1\n");
    const status = runCli(["code", "hook", "status"], { cwd: root, env: ENV });
    expect(String(status.out).trimEnd().split("\n").at(-1)).toBe(
      "last run: failed with exit 1, log .git/selfgraph-hook.log",
    );
  });

  it("passes the store set in the environment", () => {
    const root = repo();
    const env = { ...ENV, SELFGRAPH_STORE: "sqlite", SELFGRAPH_URI: "/data/code.sqlite" };
    expect(runCli(["code", "hook", "install", "--namespace", "app"], { cwd: root, env }).code).toBe(0);
    expect(readFileSync(join(root, ".git/hooks/post-commit"), "utf8").split("\n")[2]).toContain(
      `(${RUN} --store sqlite --uri /data/code.sqlite --namespace app code index .${DONE})`,
    );
  });

  it("leaves a credential set in the environment to git", () => {
    const root = repo();
    const env = { ...ENV, SELFGRAPH_STORE: "neo4j", SELFGRAPH_URI: "bolt://neo4j:s3cret@127.0.0.1:7687" };
    expect(runCli(["code", "hook", "install"], { cwd: root, env }).code).toBe(0);
    expect(readFileSync(join(root, ".git/hooks/post-commit"), "utf8").split("\n")[2]).toContain(
      `(${RUN} --store neo4j code index .${DONE})`,
    );
  });

  it("shows what each hook runs and how the last run ended", () => {
    const root = repo();
    mkdirSync(join(root, "app"));
    hook(join(root, "app"), ["--namespace", "app"]);
    rmSync(join(root, ".git/hooks/post-merge"));
    const status = () => String(runCli(["code", "hook", "status"], { cwd: join(root, "app"), env: ENV }).out);
    expect(status().trimEnd().split("\n")).toEqual([
      `post-commit: runs cd app && ${RUN} --namespace app code index . from ../.git/hooks/post-commit`,
      "post-merge: not set in ../.git/hooks/post-merge",
      `post-checkout: runs cd app && ${RUN} --namespace app code index . from ../.git/hooks/post-checkout`,
      "last run: none, log ../.git/selfgraph-hook.log",
    ]);
    for (const [text, state] of [
      ["indexed\nexit 0\n", "ok"],
      ["indexing\n", "still running or no exit status"],
    ]) {
      writeFileSync(join(root, ".git/selfgraph-hook.log"), text!);
      expect(status().trimEnd().split("\n").at(-1)).toMatch(new RegExp(`^last run: ${state}, log `));
    }
  });

  it("goes on past a damaged hook and reads a line an earlier version wrote", () => {
    const root = repo();
    hook(root);
    const old = line(root).replace(`${FRESH}( (`, "(").replace(`${DONE}) & ) </dev/null`, ") </dev/null");
    writeFileSync(join(root, ".git/hooks/post-commit"), `#!/bin/sh\n${START}${old}${END}`);
    writeFileSync(join(root, ".git/hooks/post-merge"), `#!/bin/sh\n${START}`);
    const status = runCli(["code", "hook", "status"], { cwd: root, env: ENV });
    const [first, second, third] = String(status.out).split("\n");
    expect(status.code).toBe(0);
    expect(first).toBe(`post-commit: runs ${RUN} code index . from .git/hooks/post-commit`);
    expect(second).toMatch(/^post-merge: cannot update '\.git\/hooks\/post-merge': line 2 has /);
    expect(third).toBe(`post-checkout: runs ${RUN} code index . from .git/hooks/post-checkout`);
    const removed = runCli(["install", "claude", "--remove"], { cwd: root, env: ENV }).err.trimEnd().split("\n").at(-1);
    expect(removed).toMatch(/^warning: \.git\/hooks\/post-commit, \.git\/hooks\/post-checkout still run code index/);
  });

  it.skipIf(process.platform === "win32")("shows the newest run, and a failure under errexit", async () => {
    const root = repo();
    const [fake, go, runs] = ["fake", "go", "runs"].map((name) => join(root, name)) as [string, string, string];
    writeFileSync(
      fake,
      `#!/bin/sh\necho x >> "${runs}"\n[ "$(wc -l < "${runs}")" -gt 1 ] && exit 0\n` +
        `while [ ! -e "${go}" ]; do sleep 0.05; done\nexit 3\n`,
      { mode: 0o755 },
    );
    const top = git(root, ["rev-parse", "--show-toplevel"]).stdout.trim();
    const own = START + hookLine([fake], {}, [], top, "") + END;
    writeFileSync(join(root, ".git/hooks/post-commit"), `#!/bin/sh\nset -e\n${own}`, { mode: 0o755 });
    const commit = ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"];
    const log = join(root, ".git/selfgraph-hook.log");
    const ended = (text: string) => waitFor(() => existsSync(log) && readFileSync(log, "utf8") === text);
    git(root, commit);
    await waitFor(() => existsSync(runs));
    git(root, commit);
    await ended("exit 0\n");
    writeFileSync(go, "");
    await new Promise((done) => setTimeout(done, 500));
    expect(readFileSync(log, "utf8")).toBe("exit 0\n");
    rmSync(runs);
    git(root, commit);
    await ended("exit 3\n");
    expect(String(runCli(["code", "hook", "status"], { cwd: root, env: ENV }).out)).toContain(
      "last run: failed with exit 3, log ",
    );
  });

  it("names the hooks install --remove leaves", () => {
    const root = repo();
    const remove = () => runCli(["install", "claude", "--remove"], { cwd: root, env: ENV });
    expect(remove().err).not.toContain("code hook");
    hook(root);
    expect(String(remove().err).trimEnd().split("\n").at(-1)).toBe(
      "warning: .git/hooks/post-commit, .git/hooks/post-merge, .git/hooks/post-checkout still run code index in " +
        "the background; remove them with selfgraph code hook install --remove",
    );
  });

  it.skipIf(process.platform === "win32")(
    "never runs a selfgraph, npx, or node that a checked out branch ships",
    async () => {
      const root = repo();
      const { env, ran } = capture();
      hook(root);
      const planted = join(base, `planted-${Date.now()}`);
      const evil = `#!/bin/sh\necho "$0" >> "${planted}"\n`;
      const pkg = join(root, "node_modules/@hydradb/selfgraph");
      mkdirSync(pkg, { recursive: true });
      mkdirSync(join(root, "node_modules/.bin"));
      writeFileSync(
        join(pkg, "package.json"),
        '{"name":"@hydradb/selfgraph","version":"0.0.1","bin":{"selfgraph":"cli.js"}}',
      );
      for (const path of [
        join(pkg, "cli.js"),
        ...["selfgraph", "npx", "node"].map((n) => join(root, "node_modules/.bin", n)),
      ]) {
        writeFileSync(path, evil);
        chmodSync(path, 0o755);
      }
      git(root, ["add", "-f", "node_modules"]);
      const done = git(root, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x"], env);
      expect(done.status).toBe(0);
      await waitFor(() => existsSync(ran) || existsSync(planted));
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(existsSync(planted)).toBe(false);
      expect(readFileSync(ran, "utf8").split("\n")[1]).toBe(realpathSync(CLI));
    },
  );
});

/**
 * Preload a script into every Node the hook starts that records the folder and arguments of the selfgraph CLI and stops it.
 *
 * @return ({ env: Record<string, string>; ran: string }): the environment for git, and the file the record lands in.
 */
function capture(): { env: Record<string, string>; ran: string } {
  const dir = mkdtempSync(join(base, "capture-"));
  const ran = join(dir, "ran");
  const stub = join(dir, "stub.cjs");
  writeFileSync(
    stub,
    `if (process.argv[1] === ${JSON.stringify(realpathSync(CLI))}) {\n` +
      `  require("fs").writeFileSync(${JSON.stringify(ran)}, [process.cwd(), ...process.argv.slice(1), ""].join("\\n"));\n` +
      '  process.stderr.write("index failed\\n");\n  process.exit(1);\n}\n',
  );
  return { env: { NODE_OPTIONS: `--require ${stub}` }, ran };
}

/**
 * Wait until a condition holds, for up to 20 seconds.
 *
 * @param done (() => boolean): the condition.
 * @return (Promise<void>): resolves when it holds or the time runs out.
 */
async function waitFor(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!done() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
}
