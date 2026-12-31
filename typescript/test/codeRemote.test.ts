import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as fsPromises from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { fileUrlPath, withRoots } from "../src/code/remote.js";
import { buildServer, callTool, close, configure } from "../src/mcp.js";
import { codeRoots, DEFAULT_SETTINGS, settingsFromEnv } from "../src/runtime.js";
import {
  buildCli,
  CLI,
  cliError,
  forEachStore,
  freshGraphs,
  runCli,
  type StoreSpec,
  tempDir,
  tempKuzu,
  uniqueNs,
} from "./helpers.js";

vi.mock("node:fs/promises", { spy: true });

function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "remote");
  const root = join(tempDir("sg-remote-"), "sample.git");
  mkdirSync(root);
  git(root, "init", "-b", "main");
  writeFileSync(join(root, "app.py"), "def first():\n    return 1\n");
  git(root, "add", ".");
  git(root, "commit", "-m", "First");
  const sha = git(root, "rev-parse", "HEAD");
  git(root, "tag", "v1");
  git(root, "branch", "old");
  writeFileSync(join(root, "app.py"), "def second():\n    return 2\n");
  git(root, "commit", "-am", "Second");
  const url = pathToFileURL(root).href;

  beforeEach(() => vi.spyOn(process, "cwd").mockReturnValue(realpathSync(dirname(root))));
  afterEach(() => vi.restoreAllMocks());
  const uri = tempKuzu("sg-remote-surfaces-");
  beforeAll(buildCli);

  it("rejects outside MCP file sources before any fetch and allows SDK file sources", async () => {
    const outside = join(dirname(root), "outside.git");
    mkdirSync(outside);
    symlinkSync(outside, join(root, "escape.git"));
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(realpathSync(outside));
    expect((await open().code.index(url)).files).toHaveLength(1);
    cwd.mockReturnValue(realpathSync(root));
    await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace: uniqueNs("remote_boundary") });
    const created = vi.mocked(fsPromises.mkdtemp);
    created.mockClear();
    try {
      for (const source of [
        pathToFileURL(outside).href,
        "file:../outside.git",
        `file:${root}/../outside.git`,
        pathToFileURL(join(root, "escape.git")).href,
      ]) {
        expect(() => codeRoots([url, source])).toThrow(
          "local code repository must resolve inside the working directory",
        );
        const result = await callTool("index_code", { paths: [url, source] });
        expect(result.isError).toBe(true);
        expect(result.result).toMatchObject({
          code: "invalid_argument",
          field: "roots",
          error: "local code repository must resolve inside the working directory",
        });
        expect(created).not.toHaveBeenCalled();
      }
    } finally {
      await close();
    }
  });

  it("rejects a local source whose .git points outside the working directory", () => {
    const work = tempDir("sg-remote-pointer-");
    const outside = join(tempDir("sg-remote-pointer-out-"), "outside.git");
    mkdirSync(outside);
    git(outside, "init");
    const inside = join(work, "inside");
    mkdirSync(inside);
    writeFileSync(join(inside, ".git"), `gitdir: ${outside}/.git\n`);
    vi.spyOn(process, "cwd").mockReturnValue(realpathSync(work));
    expect(() => codeRoots([pathToFileURL(inside).href])).toThrow(
      "local code repository must resolve inside the working directory",
    );
  });

  it("rejects a local source whose .git/commondir points outside the working directory", () => {
    const scratch = tempDir("sg-remote-commondir-");
    const outside = join(scratch, "outside");
    mkdirSync(outside);
    git(outside, "init");
    const decoy = join(scratch, "work", "decoy", ".git");
    mkdirSync(decoy, { recursive: true });
    writeFileSync(join(decoy, "HEAD"), "ref: refs/heads/main\n");
    symlinkSync(join(outside, ".git"), join(decoy, " inner"));
    mkdirSync(join(decoy, "inner"));
    vi.spyOn(process, "cwd").mockReturnValue(realpathSync(join(scratch, "work")));
    for (const commondir of ["../../../outside/.git\n", " inner\n", "inner\nx\n"]) {
      writeFileSync(join(decoy, "commondir"), commondir);
      expect(() => codeRoots([pathToFileURL(dirname(decoy)).href])).toThrow(
        "local code repository must resolve inside the working directory",
      );
    }
  });

  it.each([null, "", "info", "pack", "ab", "ab/cd"])("rejects git objects outside the folder (%s)", (linked) => {
    const scratch = realpathSync(tempDir("sg-remote-objects-"));
    const work = join(scratch, "work");
    const store = (repo: string) => join(repo, ".git", "objects");
    const [outside, shared, dep] = [join(scratch, "outside"), join(work, "shared"), join(work, "dep")] as const;
    for (const repo of [outside, shared, dep]) {
      mkdirSync(repo, { recursive: true });
      git(repo, "init");
      mkdirSync(join(store(repo), "ab"));
      writeFileSync(join(store(repo), "ab", "cd"), "object");
    }
    const source = pathToFileURL(dep).href;
    const rejected = () =>
      expect(() => codeRoots([source])).toThrow(
        expect.objectContaining({
          code: "invalid_argument",
          field: "roots",
          message: "local code repository must resolve inside the working directory",
        }),
      );
    const symlink = (target: string, path: string) =>
      symlinkSync(target, path, statSync(target).isDirectory() ? "dir" : "file");
    vi.spyOn(process, "cwd").mockReturnValue(work);
    if (linked !== null) {
      const link = join(store(dep), linked);
      renameSync(link, join(work, "kept"));
      symlink(join(work, "kept"), link);
      expect(codeRoots([source])).toEqual([source]);
      rmSync(link);
      symlink(join(store(outside), linked), link);
      rejected();
      return;
    }
    const borrowed = join(store(dep), "info", "alternates");
    writeFileSync(borrowed, `# ${store(outside)}\n\n../../../shared/.git/objects\n${store(shared)}`);
    expect(codeRoots([source])).toEqual([source]);
    for (const entry of [store(outside), "../../../../outside/.git/objects", `"${store(outside)}"`, "missing"]) {
      writeFileSync(borrowed, `# borrowed\n${store(shared)}\n${entry}\n`);
      rejected();
    }
    writeFileSync(borrowed, `${store(shared)}\n`);
    writeFileSync(join(store(shared), "info", "alternates"), `${store(outside)}\n`);
    rejected();
  });

  it("never reads an alternates file linked from outside the folder", () => {
    const scratch = realpathSync(tempDir("sg-remote-alternates-"));
    const [dep, outside] = [join(scratch, "work", "dep"), join(scratch, "outside.txt")] as const;
    mkdirSync(dep, { recursive: true });
    git(dep, "init");
    writeFileSync(outside, "# private");
    symlinkSync(outside, join(dep, ".git", "objects", "info", "alternates"), "file");
    vi.spyOn(process, "cwd").mockReturnValue(join(scratch, "work"));
    const decoded = vi.spyOn(TextDecoder.prototype, "decode");
    expect(() => codeRoots([pathToFileURL(dep).href])).toThrow("local code repository must resolve inside");
    expect(decoded).not.toHaveBeenCalled();
  });

  it("ignores external git config and template hooks when fetching", async () => {
    const scratch = tempDir("sg-remote-config-");
    const outside = join(scratch, "outside.git");
    mkdirSync(outside);
    git(outside, "init", "-b", "main");
    writeFileSync(join(outside, "secret.py"), "leaked = 1\n");
    git(outside, "add", ".");
    git(outside, "commit", "-m", "Outside");
    const hooks = join(scratch, "template", "hooks");
    mkdirSync(hooks, { recursive: true });
    const sentinel = join(scratch, "hook-ran");
    writeFileSync(join(hooks, "post-checkout"), `#!/bin/sh\ntouch ${sentinel}\n`);
    chmodSync(join(hooks, "post-checkout"), 0o755);
    const config = join(scratch, "gitconfig");
    writeFileSync(
      config,
      `[url "${pathToFileURL(outside).href}"]\n\tinsteadOf = ${url}\n[init]\n\ttemplateDir = ${dirname(hooks)}\n`,
    );
    vi.stubEnv("GIT_CONFIG_GLOBAL", config);
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "0");
    try {
      await withRoots([url], "v1", async (paths) => {
        expect(existsSync(join(paths[0]!, "app.py"))).toBe(true);
        expect(existsSync(join(paths[0]!, "secret.py"))).toBe(false);
        expect(existsSync(sentinel)).toBe(false);
        return 0;
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("forwards remote refs through CLI and MCP and rejects remote watch", async () => {
    const args = ["--store", "kuzu", "--uri", uri, "--namespace", "remote_cli", "code", "index", url];
    const options = { cwd: dirname(root), env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined } };
    const once = runCli([...args, "--ref", "v1"], options);
    expect(once.code).toBe(0);
    const expected = await open().code.index(url, { ref: "v1" });
    expect(once.out).toMatchObject({
      files: [{ path: "sample/app.py", source_version: expected.files[0]!.source_version }],
    });
    const watch = runCli([...args, "--watch"], options);
    expect(watch.code).toBe(2);
    expect(watch.err).toContain("watch requires local code roots");
    await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace: uniqueNs("remote_mcp") });
    try {
      const result = await callTool("index_code", { paths: [url], ref: "v1" });
      expect(result.isError).not.toBe(true);
      expect(result.result).toMatchObject({ roots: ["sample"], counts: { added: 1 } });
      const entity = await callTool("get_entity", { id: "function:sample/app.py:first" });
      expect(entity.result).toMatchObject({ name: "first" });
    } finally {
      await close();
    }
  });

  it("indexes remote default branches, branches, tags and commits with stable ids", async () => {
    for (const ref of [null, "old", "v1", sha]) {
      const graph = open();
      const first = await graph.code.index(url, { ref });
      const second = await graph.code.index(url, { ref });
      expect(first.roots).toEqual(["sample"]);
      expect(first.files.map((f) => [f.path, f.status])).toEqual([["sample/app.py", "added"]]);
      expect(second.files[0]!.status).toBe("unchanged");
      const name = ref === null ? "second" : "first";
      expect((await graph.entities.get(`function:sample/app.py:${name}`))?.name).toBe(name);
    }
  });

  it("cleans shallow remote checkouts after success and indexing errors", async () => {
    for (const fail of [false, true]) {
      let checkout = "";
      try {
        await withRoots([url], "v1", async (paths, names) => {
          checkout = paths[0]!;
          expect(names.get(checkout)).toBe("sample");
          expect(git(checkout, "rev-list", "--count", "HEAD")).toBe("1");
          expect(git(checkout, "rev-parse", "--is-shallow-repository")).toBe("true");
          if (fail) throw new Error("index failed");
        });
      } catch (error) {
        expect(fail).toBe(true);
        expect((error as Error).message).toBe("index failed");
      }
      expect(checkout).not.toBe("");
      expect(existsSync(checkout)).toBe(false);
    }
  });

  it("codes fetch and missing git failures without leaking credentials", async () => {
    await expect(open().code.index(url, { ref: "missing" })).rejects.toMatchObject({
      code: "invalid_argument",
      field: "roots",
    });
    vi.stubEnv("PATH", "");
    try {
      await expect(open().code.index("https://user:secret@example.test/repo.git")).rejects.toMatchObject({
        code: "invalid_argument",
        field: "roots",
        message: "cannot fetch remote code root; install git and check the repository, ref, and git access",
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("preserves remote MCP roots and keeps local containment", () => {
    expect(codeRoots([url])).toEqual([pathToFileURL(realpathSync(root)).href]);
    expect(() => codeRoots([".."])).toThrow();
    expect(codeRoots([url], "sync_folder")).not.toEqual([url]);
  });

  it("times out a fetch from a host that accepts and never replies", async () => {
    const held: Socket[] = [];
    const server = createServer((socket) => held.push(socket));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as { port: number };
    const started = Date.now();
    try {
      await expect(withRoots([`http://127.0.0.1:${port}/sample.git`], null, async () => 0, 1)).rejects.toMatchObject({
        code: "invalid_argument",
        field: "roots",
        message:
          "cannot fetch remote code root: git did not finish within 1 seconds; check that the host is reachable " +
          "and serves the repository",
      });
      expect(Date.now() - started).toBeLessThan(15_000);
    } finally {
      for (const socket of held) socket.destroy();
      await new Promise((done) => server.close(done));
    }
  });

  it("refuses remote MCP index_code URLs unless the server opts in", async () => {
    const closed = createServer();
    await new Promise<void>((done) => closed.listen(0, "127.0.0.1", done));
    const { port } = closed.address() as { port: number };
    await new Promise((done) => closed.close(done));
    const remote = [`http://127.0.0.1:${port}/sample.git`, "git@127.0.0.1:team/sample.git"];
    const shown = [`'${remote[0]}'`, "'***@127.0.0.1:team/sample.git'"];
    await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace: uniqueNs("remote_optin") });
    const created = vi.mocked(fsPromises.mkdtemp);
    created.mockClear();
    try {
      for (const [index, path] of remote.entries()) {
        const result = await callTool("index_code", { paths: [path] });
        expect(result.isError).toBe(true);
        expect(result.result).toMatchObject({
          code: "remote_code_disabled",
          field: "paths",
          error: `index_code fetches remote git URLs only when the server is started with --allow-remote-code; ${shown[index]} is a remote URL`,
        });
      }
      expect(created).not.toHaveBeenCalled();
    } finally {
      await close();
    }
    for (const allowed of [true, "1"]) {
      await configure({
        ...DEFAULT_SETTINGS,
        store: "kuzu",
        uri,
        namespace: uniqueNs("remote_optin"),
        allow_remote_code: allowed,
        tools: "all",
      });
      try {
        const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
        const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
        const client = new Client({ name: "test", version: "0" });
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
        await (await buildServer()).connect(serverSide);
        await client.connect(clientSide);
        const hints = Object.fromEntries((await client.listTools()).tools.map((t) => [t.name, t.annotations]));
        await client.close();
        expect(hints.index_code).toMatchObject({ openWorldHint: true });
        expect(hints.sync_folder).toMatchObject({ openWorldHint: false });
        const result = await callTool("index_code", { paths: [remote[0]!] });
        expect(result.isError).toBe(true);
        expect(result.result).toMatchObject({ code: "invalid_argument", field: "roots" });
        expect((result.result as { error: string }).error).toContain("cannot fetch remote code root");
      } finally {
        await close();
      }
    }
  });

  it("reads the allow_remote_code setting from the CLI flag and the environment", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    const closed = createServer();
    await new Promise<void>((done) => closed.listen(0, "127.0.0.1", done));
    const { port } = closed.address() as { port: number };
    await new Promise((done) => closed.close(done));
    const codes: unknown[] = [];
    for (const flags of [[], ["--allow-remote-code"]]) {
      const client = new Client({ name: "test", version: "0" });
      const args = [
        CLI,
        "--store",
        "kuzu",
        "--uri",
        tempKuzu("sg-remote-optin-cli-"),
        "mcp",
        "--tools",
        "all",
        ...flags,
      ];
      const env = { ...process.env, SELFGRAPH_ALLOW_REMOTE_CODE: "" } as Record<string, string>;
      await client.connect(new StdioClientTransport({ command: process.execPath, args, cwd: dirname(root), env }));
      try {
        const result = await client.callTool({
          name: "index_code",
          arguments: { paths: [`http://127.0.0.1:${port}/sample.git`] },
        });
        codes.push((result.structuredContent as { code?: string } | undefined)?.code);
      } finally {
        await client.close();
      }
    }
    expect(codes).toEqual(["remote_code_disabled", "invalid_argument"]);
    const bad = runCli(["--store", "kuzu", "--uri", uri, "mcp"], {
      env: { SELFGRAPH_ALLOW_REMOTE_CODE: "maybe" },
    });
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("allow_remote_code must be true or false");
    vi.stubEnv("SELFGRAPH_ALLOW_REMOTE_CODE", "yes");
    try {
      expect(settingsFromEnv().allow_remote_code).toBe("yes");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects refs for local roots and invalid refs", async () => {
    for (const ref of ["main", "", "-bad"]) {
      await expect(open().code.index(root, { ref })).rejects.toMatchObject({ code: "invalid_argument", field: "ref" });
    }
  });
}

it("applies one windows drive rule to file URL paths on any platform", () => {
  expect(fileUrlPath("/C:/repo", true)).toBe("C:\\repo");
  expect(fileUrlPath("/C%3A/repo", true)).toBe("C:\\repo");
  expect(fileUrlPath("/C|/repo", true)).toBe("C:\\repo");
  expect(fileUrlPath("/c:/repo", true)).toBe("c:\\repo");
  expect(fileUrlPath("/C:/repo%20x", true)).toBe("C:\\repo x");
  expect(fileUrlPath("/C%3A", true)).toBe("C:");
  for (const path of ["/home/user/repo", "/C/repo", "/1:/repo", "/CC:/repo", "/C|repo", "/C:/%FF"]) {
    expect(() => fileUrlPath(path, true)).toThrow();
  }
  expect(fileUrlPath("/home/user/repo", false)).toBe("/home/user/repo");
  expect(fileUrlPath("/C:/repo", false)).toBe("/C:/repo");
});

it("reads the words after code index --watch as the directories", () => {
  buildCli();
  const kuzu = ["--store", "kuzu", "--uri", tempKuzu("sg-watch-order-"), "--namespace", uniqueNs("watch_order")];
  const watch = runCli([...kuzu, "code", "index", "--watch", "https://example.com/team/app.git"], {
    env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined },
  });
  expect([watch.code, watch.err]).toEqual([
    2,
    cliError("invalid_argument", "watch requires local code roots", "selfgraph code index", "watch"),
  ]);
});

await forEachStore("remote code", suite);
