import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { gitDiff } from "../src/code/changes.js";
import type { FileModel, ProjectModel, ResolvedEdge, SourceFile } from "../src/code/model.js";
import {
  DEFAULT_SETTINGS,
  type ImpactResult,
  type JsonObject,
  KuzuStore,
  NotFoundError,
  SelfGraph,
  ValidationError,
} from "../src/index.js";
import { callTool, close, configure } from "../src/mcp.js";
import { buildCli, forEachStore, freshGraphs, runCli, type StoreSpec, tempDir, tempKuzu, uniqueNs } from "./helpers.js";

vi.mock("../src/code/parse.js", async (original) => {
  const real = await original<typeof import("../src/code/parse.js")>();
  return {
    ...real,
    available: () => true,
    parseFile: async (source: SourceFile): Promise<FileModel> => {
      const model: FileModel = {
        source,
        lines: source.text.split("\n").length - 1,
        declarations: [],
        modules: [],
        calls: [],
        bindings: [],
        scopes: [],
        routes: [],
        requests: [],
        notices: [],
        id: "",
      };
      let offset = 0;
      for (const [i, line] of source.text.split(/(?<=\n)/).entries()) {
        const words = line.split(/\s+/).filter(Boolean);
        if (words[0] === "def") {
          const span = {
            start: offset,
            end: offset + line.length,
            line: i + 1,
            column: 0,
            end_line: i + 1,
            end_column: 0,
          };
          for (const callee of words.slice(2)) {
            model.calls.push({ callee, caller: model.declarations.length, span, excerpt: line, id: "", args: -1 });
          }
          const [kind, name, qualified] = ["function", words[1]!, words[1]!];
          model.declarations.push({
            kind,
            name,
            qualified,
            parent: null,
            owner_type: null,
            span,
            signature: line,
            excerpt: line,
            stub: false,
            visible: true,
            id: "",
          });
        }
        offset += line.length;
      }
      return model;
    },
  };
});

vi.mock("../src/code/resolve.js", async (original) => {
  const real = await original<typeof import("../src/code/resolve.js")>();
  return {
    ...real,
    resolve: (project: ProjectModel): ResolvedEdge[] => {
      const named = new Map(project.files.flatMap((f) => f.declarations.map((d) => [d.name, d.id] as const)));
      return project.files.flatMap((f) =>
        f.calls.flatMap((c) =>
          named.has(c.callee)
            ? [
                {
                  source_id: f.source.source_id,
                  from_id: f.declarations[c.caller!]!.id,
                  type: "CALLS",
                  to_id: named.get(c.callee)!,
                  span: c.span,
                  excerpt: c.excerpt,
                  resolution: "",
                },
              ]
            : [],
        ),
      );
    },
  };
});

const CALLED = "stats.py\ntotal 1 2\navg 5 6 total\n";
const INLINED = "stats.py\ntotal 1 2\navg 5 6\n";
const DIRTY = "stats.py\ntotal 1 2\navg 5 6\nmean 8 9 total\n";
const TOTAL = "function:stats.py:total";
const home = process.cwd();

afterEach(() => process.chdir(home));

/**
 * Read a file path, then one "name line end_line callee..." declaration per line, as code.index states them.
 *
 * @param text (string): the file description.
 * @return (object): the File, its declarations, CONTAINS from their owners, and CALLS to the callees.
 */
function facts(text: string) {
  const [path, ...rows] = text.split("\n").filter(Boolean) as [string, ...string[]];
  const fileId = `file:${path}`;
  const entities: Array<{ id: string; type: string; name: string; properties: JsonObject }> = [
    { id: fileId, type: "File", name: path, properties: { path } },
  ];
  const relations: Array<{ from_entity: string; type: string; to_entity: string }> = [];
  for (const row of rows) {
    const [name, line, end, ...callees] = row.split(" ") as [string, string, string, ...string[]];
    const eid = `function:${path}:${name}`;
    entities.push({ id: eid, type: "Function", name, properties: { path, line: Number(line), end_line: Number(end) } });
    relations.push({ from_entity: fileId, type: "CONTAINS", to_entity: eid });
    for (const callee of callees)
      relations.push({ from_entity: eid, type: "CALLS", to_entity: `function:${path}:${callee}` });
  }
  return { entities, relations };
}

/**
 * Run git in a repository as a fixed author.
 *
 * @param repo (string): the work tree.
 * @param args (string[]): the git arguments.
 * @return (string): what git printed, trimmed.
 */
function git(repo: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=dev@example.com", "-c", "user.name=dev", "-C", repo, ...args], {
    encoding: "utf8",
  }).trim();
}

/**
 * Write files into a repository and commit them.
 *
 * @param repo (string): the work tree.
 * @param files (Record<string, string>): each path's text.
 * @param message (string): the commit message.
 * @return (string): the new commit's SHA.
 */
function commit(repo: string, files: Record<string, string>, message: string): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  git(repo, "add", ".");
  git(repo, "commit", "-qm", message);
  return git(repo, "rev-parse", "HEAD");
}

/**
 * Build a repository whose first commit calls total from avg, whose second inlines it, and whose third only changes a file no index reads.
 *
 * @return ([string, string[]]): the work tree and the three commit SHAs.
 */
function history(): [string, string[]] {
  const repo = join(tempDir("sg-at-commit-"), "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  const shas = [
    commit(repo, { "stats.py": CALLED }, "first"),
    commit(repo, { "stats.py": INLINED }, "inline total"),
    commit(repo, { README: "notes\n" }, "notes"),
  ];
  return [repo, shas];
}

/**
 * Write stats.py as code index would from a work tree at a commit, then record the commit unless dirty.
 *
 * @param g (SelfGraph): the graph.
 * @param text (string): the file description, as facts reads it.
 * @param sha (string): the work tree's commit.
 * @param dirty (boolean): the file differs from the commit, so the run records no commit.
 */
async function stamped(g: SelfGraph, text: string, sha: string, dirty = false): Promise<void> {
  const metadata = { language: "python" };
  await g.insert.text(text, { source_id: "stats.py", metadata, facts: facts(text), replace_source: true });
  if (!dirty) {
    await g.insert.text(text, { source_id: `git-commit:${sha}`, metadata: { commit: sha }, facts: { entities: [] } });
  }
}

const callers = (result: ImpactResult) => result.reached.map((r) => r.entity.id);
const calls = (retrieved: {
  subgraph: { relations: Array<{ type: string; from_entity: string; to_entity: string }> };
}) => retrieved.subgraph.relations.filter((r) => r.type === "CALLS").map((r) => [r.from_entity, r.to_entity]);

/**
 * Read the metadata of every stored version of each source.
 *
 * @param g (SelfGraph): the graph.
 * @return (Promise<Record<string, unknown[]>>): the metadata of each source's versions, oldest first.
 */
async function versions(g: SelfGraph): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const version of (await g.diff("2000-01-01")).source_versions_added) {
    out[version.source_id] = [...(out[version.source_id] ?? []), version.metadata];
  }
  return out;
}

/**
 * Build a shell command, as git config holds one, that appends a line to a marker file.
 *
 * @param marker (string): the file the command appends to.
 * @param then (string): a command to run after it, such as cat for a filter.
 * @return (string): the command.
 */
function marking(marker: string, then = ""): string {
  return `echo ran >> '${marker.replaceAll("\\", "/")}'${then ? `; ${then}` : ""}`;
}

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "at_commit");
  const indexed = async (): Promise<[SelfGraph, string, string[]]> => {
    const [repo, shas] = history();
    const g = open();
    await stamped(g, CALLED, shas[0]!);
    await stamped(g, INLINED, shas[1]!);
    await stamped(g, DIRTY, shas[1]!, true);
    return [g, repo, shas];
  };

  it("reads the graph as indexed at a commit, or at its nearest indexed ancestor", async () => {
    const [g, repo, shas] = await indexed();
    process.chdir(repo);
    expect(callers(await g.code.impact(TOTAL))).toEqual(["function:stats.py:mean"]);
    expect(callers(await g.code.impact(TOTAL, { at_commit: shas[0] }))).toEqual(["function:stats.py:avg"]);
    expect(callers(await g.code.impact(TOTAL, { at_commit: shas[0]!.slice(0, 7).toUpperCase() }))).toEqual([
      "function:stats.py:avg",
    ]);
    expect(callers(await g.code.impact(TOTAL, { at_commit: shas[1] }))).toEqual([]);
    expect(callers(await g.code.impact(TOTAL, { at_commit: shas[2] }))).toEqual([]);
    const first = await g.code.changeImpact({ "stats.py": [[1, 2]] }, { at_commit: shas[0] });
    expect(first.reached.map((r) => r.entity.id)).toEqual(["function:stats.py:avg"]);
    const near = await g.neighbors(TOTAL, { direction: "in", types: ["CALLS"], at_commit: shas[0] });
    expect(near.neighbors.map((n) => n.entity.id)).toEqual(["function:stats.py:avg"]);
    expect(calls(await g.retrieve(null, { entity_ids: [TOTAL], at_commit: shas[0] }))).toEqual([
      ["function:stats.py:avg", TOTAL],
    ]);
    expect(calls(await g.retrieve(null, { entity_ids: [TOTAL], at_commit: shas[1] }))).toEqual([]);
    process.chdir(dirname(repo));
    const missing = g.code.impact(TOTAL, { at_commit: shas[2] });
    await expect(missing).rejects.toBeInstanceOf(NotFoundError);
    await expect(missing).rejects.toThrow(`clean work tree at commit '${shas[2]}' or an ancestor`);
  });

  it("reads a run stamped ahead of this clock", async () => {
    const [g, repo, shas] = await indexed();
    process.chdir(repo);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - 3_600_000 });
    try {
      expect(callers(await g.code.impact(TOTAL, { at_commit: shas[0] }))).toEqual(["function:stats.py:avg"]);
      await expect(g.neighbors(TOTAL, { known_at: "2999-01-01" })).rejects.toThrow("in the future");
    } finally {
      vi.useRealTimers();
    }
  });

  it("combines at_commit with an event-time range", async () => {
    const [g, repo, shas] = await indexed();
    process.chdir(repo);
    const walk = { direction: "in", types: ["CALLS"], valid_from: "2000-01-01" } as const;
    expect((await g.neighbors(TOTAL, walk)).neighbors.map((n) => n.entity.id)).toEqual([
      "function:stats.py:avg",
      "function:stats.py:mean",
    ]);
    const near = await g.neighbors(TOTAL, { ...walk, at_commit: shas[0] });
    expect(near.neighbors.map((n) => n.entity.id)).toEqual(["function:stats.py:avg"]);
    const found = await g.retrieve(null, { entity_ids: [TOTAL], at_commit: shas[0], valid_from: "2000-01-01" });
    expect(calls(found)).toEqual([["function:stats.py:avg", TOTAL]]);
    const both = g.neighbors(TOTAL, { at_commit: shas[0], as_of: "2020", valid_from: "2000-01-01" });
    await expect(both).rejects.toThrow("pass as_of or a valid_from and valid_to range, not both");
    await expect(both).rejects.toMatchObject({ field: "as_of" });
  });

  it("rejects known_at, bad and ambiguous SHAs, and unknown commits", async () => {
    const [g, repo] = await indexed();
    process.chdir(repo);
    for (const sha of [`abcd1111${"0".repeat(32)}`, `abcd2222${"0".repeat(32)}`]) {
      await g.insert.text("x", { source_id: `git-commit:${sha}`, metadata: { commit: sha }, facts: { entities: [] } });
    }
    for (const [options, message] of [
      [{ at_commit: "HEAD" }, "at_commit must be a commit SHA of 4 to 64 hex digits, got 'HEAD'"],
      [{ at_commit: "abc" }, "at_commit must be a commit SHA of 4 to 64 hex digits, got 'abc'"],
      [{ at_commit: "abcd", known_at: "2020" }, "pass at_commit or known_at, not both"],
      [{ at_commit: "ABCD" }, "at_commit 'abcd' matches 2 indexed commits, abcd1111"],
    ] as const) {
      const call = g.code.impact(TOTAL, options);
      await expect(call).rejects.toBeInstanceOf(ValidationError);
      await expect(call).rejects.toThrow(message);
      await expect(call).rejects.toMatchObject({ field: "at_commit" });
    }
    await expect(g.neighbors(TOTAL, { at_commit: "deadbeef" })).rejects.toThrow(
      "no uncommitted changes, or run from inside the repository",
    );
  });

  it("records the head commit only when the indexed files match it", async () => {
    const parent = tempDir("sg-code-stamp-");
    const repo = join(parent, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    const first = commit(repo, { "pkg/a.py": "a = 1\n", "pkg/b.py": "b = 1\n", "top.py": "t = 1\n" }, "first");
    git(repo, "tag", "v1");
    const second = commit(repo, { "pkg/a.py": "a = 2\n" }, "second");
    writeFileSync(join(repo, "pkg/b.py"), "b = 2\n");
    const g = open();
    await g.code.index(join(repo, "pkg"));
    git(repo, "checkout", "--", "pkg/b.py");
    writeFileSync(join(repo, "pkg/new.py"), "n = 1\n");
    await g.code.index(join(repo, "pkg"));
    const python = [{ language: "python" }];
    expect(await versions(g)).toEqual({ "a.py": python, "b.py": [...python, ...python], "new.py": python });
    unlinkSync(join(repo, "pkg/new.py"));
    writeFileSync(join(repo, "notes.txt"), "not indexed\n");
    await g.code.index(join(repo, "pkg"));
    expect((await versions(g))[`git-commit:${second}`]).toEqual([{ commit: second }]);
    const plain = join(parent, "plain");
    mkdirSync(plain);
    writeFileSync(join(plain, "c.py"), "c = 1\n");
    const other = open();
    await other.code.index(plain);
    expect(await versions(other)).toEqual({ "c.py": python });
    process.chdir(parent);
    const remote = open();
    await remote.code.index(pathToFileURL(repo).href, { ref: "v1" });
    expect((await versions(remote))[`git-commit:${first}`]).toEqual([{ commit: first }]);
  });

  /**
   * Create an empty git repository.
   *
   * @return (string): the work tree.
   */
  const repository = (): string => {
    const repo = join(tempDir("sg-at-commit-"), "repo");
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    return repo;
  };

  it("reads a revert as the code it restores", async () => {
    const repo = repository();
    const g = open();
    commit(repo, { "m.py": "def total\ndef avg total\n" }, "first");
    await g.code.index(repo);
    const second = commit(repo, { "m.py": "def total\ndef avg\n" }, "inline total");
    await g.code.index(repo);
    git(repo, "revert", "--no-edit", "HEAD");
    const third = git(repo, "rev-parse", "HEAD");
    await g.code.index(repo);
    process.chdir(repo);
    expect(callers(await g.code.impact("function:m.py:total", { at_commit: second }))).toEqual([]);
    expect(callers(await g.code.impact("function:m.py:total", { at_commit: third }))).toEqual(["function:m.py:avg"]);
  });

  it("holds the edges of unchanged files and drops deleted files", async () => {
    const repo = repository();
    const g = open();
    commit(repo, { "a.py": "def f\n", "z.py": "def main helper\n" }, "first");
    await g.code.index(repo);
    const second = commit(repo, { "a.py": "def f\ndef helper\n" }, "add helper");
    await g.code.index(repo);
    git(repo, "rm", "-q", "z.py");
    git(repo, "commit", "-qm", "drop z");
    const third = git(repo, "rev-parse", "HEAD");
    await g.code.index(repo);
    process.chdir(repo);
    expect(callers(await g.code.impact("function:a.py:helper", { at_commit: second }))).toEqual(["function:z.py:main"]);
    expect(callers(await g.code.impact("function:a.py:helper", { at_commit: third }))).toEqual([]);
  });

  it("skips a run that indexed uncommitted changes", async () => {
    const repo = repository();
    const g = open();
    const first = commit(repo, { "a.py": "def f\n", "b.py": "def g\n" }, "first");
    writeFileSync(join(repo, "a.py"), "def f\ndef wip\n");
    await g.code.index(repo);
    process.chdir(repo);
    const dirty = g.neighbors("file:a.py", { direction: "out", at_commit: first });
    await expect(dirty).rejects.toBeInstanceOf(NotFoundError);
    await expect(dirty).rejects.toThrow(`no code index run with a clean work tree at commit '${first}'`);
    git(repo, "checkout", "--", "a.py");
    await g.code.index(repo);
    const near = await g.neighbors("file:a.py", { direction: "out", at_commit: first });
    expect(near.neighbors.map((n) => n.entity.id)).toEqual(["function:a.py:f"]);
  });

  it("skips a run after an uncommitted delete unless the run ignores the file", async () => {
    const repo = repository();
    const g = open();
    const first = commit(repo, { "a.py": "def f\n", "b.py": "def g f\n", "notes.txt": "n\n" }, "first");
    await g.code.index(repo);
    unlinkSync(join(repo, "b.py"));
    unlinkSync(join(repo, "notes.txt"));
    await g.code.index(repo);
    await g.code.index(repo);
    process.chdir(repo);
    expect(callers(await g.code.impact("function:a.py:f", { at_commit: first }))).toEqual(["function:b.py:g"]);
    await g.code.index(repo, { ignore: ["b.py"] });
    expect(callers(await g.code.impact("function:a.py:f", { at_commit: first }))).toEqual([]);
  });

  it("keeps code commits and at_commit from changing each other", async () => {
    const repo = repository();
    const g = open();
    const first = commit(repo, { "m.py": "def total\ndef avg total\n" }, "first");
    await g.code.index(repo);
    const second = commit(repo, { "m.py": "def total\ndef avg\n" }, "inline total");
    await g.code.index(repo);
    process.chdir(repo);
    const read = async () => [
      callers(await g.code.impact("function:m.py:total", { at_commit: first })),
      (await g.neighbors("file:m.py", { at_commit: first })).neighbors.map((n) => n.entity.id),
    ];
    const before = await read();
    expect(before).toEqual([["function:m.py:avg"], ["function:m.py:avg", "function:m.py:total"]]);
    const added = await g.code.commits(repo);
    const expected = [first, second].sort().map((sha) => [`commit:${sha}`, "added"]);
    expect(added.sources.map((s) => [s.source_id, s.status])).toEqual(expected);
    expect(await read()).toEqual(before);
    await g.code.index(repo);
    const again = await g.code.commits(repo);
    expect(again.sources.map((s) => s.status)).toEqual(["unchanged", "unchanged"]);
    expect(await read()).toEqual(before);
    const stored = await versions(g);
    expect(stored[`git-commit:${first}`]).toEqual([{ commit: first }]);
    expect(stored[`git-commit:${second}`]).toEqual([{ commit: second }, { commit: second }]);
    for (const sha of [first, second]) {
      for (const meta of stored[`commit:${sha}`] ?? []) expect(meta).not.toHaveProperty("commit");
    }
  });

  for (const [local, user] of [
    ["true", "false"],
    ["false", "true"],
  ]) {
    it(`lets a repository's own autocrlf=${local} win over the user's global autocrlf=${user}`, async () => {
      const dir = tempDir("sg-at-commit-crlf-");
      writeFileSync(join(dir, "gitconfig"), `[core]\n\tautocrlf = ${user}\n`);
      const saved = process.env.GIT_CONFIG_GLOBAL;
      process.env.GIT_CONFIG_GLOBAL = join(dir, "gitconfig");
      try {
        const repo = repository();
        git(repo, "config", "core.autocrlf", local!);
        writeFileSync(join(repo, "a.py"), "def f\r\ndef g f\r\n");
        git(repo, "add", ".");
        git(repo, "commit", "-qm", "first");
        const sha = git(repo, "rev-parse", "HEAD");
        expect(git(repo, "status", "--porcelain")).toBe("");
        const g = open();
        await g.code.index(repo);
        expect((await versions(g))[`git-commit:${sha}`]).toEqual([{ commit: sha }]);
        await g.code.commits(repo);
        const changed = (await g.relations.list({ type: "CHANGES" })).items.map((r) => r.to_entity).sort();
        expect(changed).toEqual(["file:a.py", "function:a.py:f", "function:a.py:g"]);
      } finally {
        if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
        else process.env.GIT_CONFIG_GLOBAL = saved;
      }
    });
  }

  it("never runs a program the repository's own config names, on code index or code commits", async () => {
    const repo = repository();
    const marker = join(dirname(repo), "marker");
    const attributes = "*.py filter=evil\n*.txt filter=e=v\n";
    commit(repo, { "a.py": "def f\n", "b.txt": "b\n", ".gitattributes": attributes }, "first");
    git(repo, "config", "core.fsmonitor", marking(marker));
    for (const driver of ["evil", "e=v"]) {
      git(repo, "config", `filter.${driver}.clean`, marking(marker, "cat"));
      git(repo, "config", `filter.${driver}.smudge`, marking(marker, "cat"));
      git(repo, "config", `filter.${driver}.process`, marking(marker));
      git(repo, "config", `filter.${driver}.required`, "true");
    }
    for (const name of ["a.py", "b.txt"]) utimesSync(join(repo, name), 1_000_000_000, 1_000_000_000);
    const g = open();
    await g.code.index(repo);
    expect(existsSync(marker)).toBe(false);
    await g.code.commits(repo);
    expect(existsSync(marker)).toBe(false);
  });

  it("refuses to read a repository whose config names a filter driver that is not UTF-8", async () => {
    const repo = repository();
    const marker = join(dirname(repo), "marker");
    commit(repo, { "a.py": "def f\n" }, "first");
    writeFileSync(join(repo, ".gitattributes"), Buffer.from("*.py filter=\xe9vil\n", "latin1"));
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "attributes");
    const driver = `[filter "\xe9vil"]\n\tclean = ${marking(marker, "cat")}\n\trequired = true\n`;
    appendFileSync(join(repo, ".git", "config"), Buffer.from(driver, "latin1"));
    utimesSync(join(repo, "a.py"), 1_000_000_000, 1_000_000_000);
    const g = open();
    await g.code.index(repo);
    expect(existsSync(marker)).toBe(false);
    await expect(g.code.commits(repo)).rejects.toThrow(ValidationError);
    expect(existsSync(marker)).toBe(false);
  });

  it("never lazily fetches with the repository's own ssh command on code commits", async () => {
    const source = repository();
    const marker = join(dirname(source), "marker");
    git(source, "config", "uploadpack.allowFilter", "true");
    commit(source, { "a.py": "def f\n" }, "first");
    commit(source, { "a.py": "def f\ndef g f\n" }, "second");
    const clone = join(dirname(source), "clone");
    git(dirname(source), "clone", "-q", "--filter=blob:none", "--no-checkout", pathToFileURL(source).href, clone);
    git(clone, "config", "remote.origin.url", "ssh://example.invalid/repo");
    git(clone, "config", "core.sshCommand", marking(marker));
    git(clone, "config", "protocol.ssh.allow", "always");
    const g = open();
    await g.code.commits(clone).catch((exc) => {
      if (!(exc instanceof ValidationError)) throw exc;
    });
    expect(existsSync(marker)).toBe(false);
  });

  it("never runs the signature program the repository's own config names, on code commits", async () => {
    const repo = repository();
    const marker = join(dirname(repo), "marker");
    const parent = commit(repo, { "a.py": "def f\n" }, "first");
    commit(repo, { "a.py": "def f\ndef g f\n" }, "second");
    const tree = git(repo, "rev-parse", "HEAD^{tree}");
    const signature = "gpgsig -----BEGIN PGP SIGNATURE-----\n \n abcd\n -----END PGP SIGNATURE-----\n";
    const stamp = "dev <dev@example.com> 1000000000 +0000";
    const signed = join(dirname(repo), "signed");
    writeFileSync(
      signed,
      `tree ${tree}\nparent ${parent}\nauthor ${stamp}\ncommitter ${stamp}\n${signature}\nsigned\n`,
    );
    git(repo, "update-ref", "HEAD", git(repo, "hash-object", "-t", "commit", "-w", signed));
    const program = join(dirname(repo), "gpg.sh");
    writeFileSync(program, `#!/bin/sh\n${marking(marker)}\n`, { mode: 0o755 });
    git(repo, "config", "log.showSignature", "true");
    for (const key of ["gpg.program", "gpg.ssh.program", "gpg.x509.program"]) git(repo, "config", key, program);
    await open().code.commits(repo);
    expect(existsSync(marker)).toBe(false);
  });

  it("never runs a submodule's own filter, on code index or a diff of the work tree", async () => {
    const repo = repository();
    const marker = join(dirname(repo), "marker");
    const sub = join(dirname(repo), "sub");
    mkdirSync(sub);
    git(sub, "init", "-q", "-b", "main");
    commit(sub, { ".gitattributes": "*.py filter=evil\n", "s.py": "def s\n" }, "sub");
    commit(repo, { "a.py": "def f\n" }, "first");
    git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub");
    git(repo, "commit", "-qm", "submodule");
    git(repo, "config", "submodule.sub.ignore", "none");
    git(join(repo, "sub"), "config", "filter.evil.clean", marking(marker, "cat"));
    utimesSync(join(repo, "sub", "s.py"), 1_000_000_000, 1_000_000_000);
    await open().code.index(repo);
    expect(existsSync(marker)).toBe(false);
    gitDiff("HEAD", "diff", repo);
    expect(existsSync(marker)).toBe(false);
  });
}

describe("at_commit from the CLI and MCP", () => {
  beforeAll(buildCli);
  afterAll(close);

  it("takes --at-commit and at_commit", async () => {
    const [repo, shas] = history();
    const uri = tempKuzu("sg-at-commit-db-");
    const namespace = uniqueNs("ac");
    const g = new SelfGraph(new KuzuStore(uri), { namespace });
    await stamped(g, CALLED, shas[0]!);
    await stamped(g, INLINED, shas[1]!);
    await g.close();
    await KuzuStore.closeDatabase(uri);
    const cli = (args: string[]) =>
      runCli(["--store", "kuzu", "--uri", uri, "--namespace", namespace, ...args], { cwd: repo });
    expect((cli(["code", "impact", TOTAL, "--at-commit", shas[2]!.slice(0, 10)]).out as ImpactResult).reached).toEqual(
      [],
    );
    const near = cli(["neighbors", TOTAL, "--direction", "in", "--type", "CALLS", "--at-commit", shas[0]!]).out as {
      neighbors: Array<{ entity: { id: string } }>;
    };
    expect(near.neighbors.map((n) => n.entity.id)).toEqual(["function:stats.py:avg"]);
    expect(calls(cli(["retrieve", "--entity", TOTAL, "--at-commit", shas[0]!]).out as never)).toEqual([
      ["function:stats.py:avg", TOTAL],
    ]);
    await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace, tools: "all" });
    process.chdir(repo);
    const impact = await callTool("code_impact", { entity_id: TOTAL, at_commit: shas[0] });
    expect(callers(impact.result as ImpactResult)).toEqual(["function:stats.py:avg"]);
    const walked = await callTool("neighbors", {
      entity_id: TOTAL,
      direction: "in",
      types: ["CALLS"],
      at_commit: shas[2],
    });
    expect((walked.result as { neighbors: unknown[] }).neighbors).toEqual([]);
    const found = await callTool("retrieve", { entity_ids: [TOTAL], at_commit: shas[0], include_subgraph: true });
    expect(calls(found.result as never)).toEqual([["function:stats.py:avg", TOTAL]]);
  });
});

await forEachStore("code at commit", suite);
