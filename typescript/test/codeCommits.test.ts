import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";

import { beforeAll, describe, expect, it } from "vitest";

import type { JsonObject, LLMClient, SelfGraph, SyncResult } from "../src/index.js";
import { ValidationError } from "../src/index.js";
import { hookLine } from "../src/install.js";
import { buildCli, forEachStore, freshGraphs, runCli, type StoreSpec, tempDir, tempKuzu } from "./helpers.js";

const V1 = "def total(xs):\n    return sum(xs)\n\n\ndef avg(xs):\n    return total(xs) / len(xs)\n";
const V2 = V1.replace("/ len(xs)", "/ max(len(xs), 1)");
const PULL = { number: 7, title: "Stats", body: "Adds stats." };

/**
 * Run git in a folder as Ann, with a fixed author and commit time and no global config.
 *
 * @param root (string): the folder.
 * @param args (string[]): the git arguments.
 * @param date (string): the author and commit time.
 * @return (string): what git printed, trimmed.
 */
function git(root: string, args: string[], date = "2026-01-02T03:04:05+00:00"): string {
  const env = { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, GIT_CONFIG_GLOBAL: devNull };
  const argv = ["-c", "user.name=Ann", "-c", "user.email=ann@example.com", ...args];
  return execFileSync("git", argv, { cwd: root, env, encoding: "utf8" }).trim();
}

/**
 * Make a repository whose first commit adds stats.py and whose second changes the body of avg.
 *
 * @return ([string, string, string]): the working tree, and the first and second commit's sha.
 */
function repo(): [string, string, string] {
  const root = tempDir("sg-commits-");
  git(root, ["init", "-q"]);
  writeFileSync(join(root, "stats.py"), V1);
  git(root, ["add", "."]);
  git(root, ["commit", "-qm", "Add stats\n\nTotals and averages."]);
  writeFileSync(join(root, "stats.py"), V2);
  git(root, ["commit", "-qam", "Guard avg"], "2026-02-03T04:05:06+00:00");
  return [root, git(root, ["rev-parse", "HEAD~1"]), git(root, ["rev-parse", "HEAD"])];
}

/**
 * Give a graph a file as code.index states its File and, for stats.py, its declarations.
 *
 * @param g (SelfGraph): the graph.
 * @param text (string): the file text the index read.
 * @param path (string): the file path, as code.index names it.
 * @param declarations (boolean): also state total and avg.
 * @return (SelfGraph): the same graph.
 */
async function index(g: SelfGraph, text = V2, path = "stats.py", declarations = true): Promise<SelfGraph> {
  const entities: Array<{ id: string; type: string; name: string; properties: JsonObject }> = [
    { id: `file:${path}`, type: "File", name: path, properties: { path, digest: "d" } },
  ];
  for (const [name, line, end] of declarations
    ? ([
        ["total", 1, 2],
        ["avg", 5, 6],
      ] as const)
    : []) {
    const properties = { path, line, end_line: end };
    entities.push({ id: `function:${path}:${name}`, type: "Function", name, properties });
  }
  const relations = entities.slice(1).map((e) => ({ from_entity: `file:${path}`, type: "CONTAINS", to_entity: e.id }));
  await g.insert.text(text, { source_id: path, facts: { entities, relations }, replace_source: true });
  return g;
}

/**
 * Give a graph stats.py at its second version, as code.index states its File and declarations.
 *
 * @param g (SelfGraph): the graph.
 * @return (SelfGraph): the same graph.
 */
const indexed = (g: SelfGraph): Promise<SelfGraph> => index(g);

/**
 * An LLM that counts its calls and reads the concept "averages" from any text.
 *
 * @return (LLMClient & { calls: number }): the client.
 */
function conceptLlm(): LLMClient & { calls: number } {
  const llm = {
    calls: 0,
    async generate({ output }: { output: unknown }) {
      llm.calls += 1;
      const fields = (output as { shape: Record<string, unknown> }).shape;
      if ("entities" in fields) return { entities: [{ type: "Concept", name: "averages", aliases: [] }] } as never;
      if ("relations" in fields) return { relations: [] } as never;
      return ("preferences" in fields ? { preferences: [] } : { decisions: [] }) as never;
    },
  };
  return llm;
}

const KEY = "sk-proj-FAKEfakeFAKEfake0000notreal";
const leaks = (text: string) => text.includes("FAKEfake") || text.includes("Elm Street");

/**
 * An LLM that records every prompt and reads the concept "keys" from any text.
 *
 * @return (LLMClient & { users: string[] }): the client.
 */
function recordingLlm(): LLMClient & { users: string[] } {
  const llm = {
    users: [] as string[],
    async generate({ system, user, output }: { system: string; user: string; output: unknown }) {
      llm.users.push(system + user);
      const fields = (output as { shape: Record<string, unknown> }).shape;
      if ("entities" in fields) return { entities: [{ type: "Concept", name: "keys", aliases: [] }] } as never;
      if ("relations" in fields) return { relations: [] } as never;
      return ("preferences" in fields ? { preferences: [] } : { decisions: [] }) as never;
    },
  };
  return llm;
}

const statuses = (result: SyncResult) => result.sources.map((s) => [s.source_id, s.status]);
const links = async (g: SelfGraph, type: string) =>
  (await g.relations.list({ type })).items.map((r) => [r.from_entity, r.to_entity]).sort();

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "commits");

  it("records commits as sources linked to the files and declarations they change", async () => {
    const [root, first, second] = repo();
    const g = await indexed(open());
    const result = await g.code.commits(root);
    expect(statuses(result)).toEqual([
      [`commit:${first}`, "added"],
      [`commit:${second}`, "added"],
    ]);
    expect(await links(g, "CHANGES")).toEqual([
      [`commit:${first}`, "file:stats.py"],
      [`commit:${second}`, "file:stats.py"],
      [`commit:${second}`, "function:stats.py:avg"],
    ]);
    const commit = (await g.entities.get(`commit:${second}`))!;
    expect([commit.type, commit.name]).toEqual(["Commit", "Guard avg"]);
    expect([commit.properties.sha, commit.properties.author, commit.properties.parents]).toEqual([
      second,
      "Ann",
      [first],
    ]);
    const rel = (await g.relations.list({ from_entity: `commit:${first}`, type: "CHANGES" })).items[0]!;
    expect(rel.event_time?.toISOString()).toBe("2026-01-02T03:04:05.000Z");
    expect(result.sources[0]!.result?.source_version).toBeTruthy();
    expect(statuses(await g.code.commits(root))).toEqual([
      [`commit:${first}`, "unchanged"],
      [`commit:${second}`, "unchanged"],
    ]);
    const narrow = await g.code.commits(root, { revisions: "HEAD~1..HEAD", limit: 5 });
    expect(statuses(narrow)).toEqual([[`commit:${second}`, "unchanged"]]);
  });

  it("links a pull request to the commits read and drops ones it no longer includes", async () => {
    const [root, first, second] = repo();
    const g = await indexed(open());
    expect(statuses(await g.code.commits(root, { pull_request: PULL })).at(-1)).toEqual(["pullrequest:7", "added"]);
    expect(await links(g, "INCLUDES")).toEqual([
      ["pullrequest:7", `commit:${first}`],
      ["pullrequest:7", `commit:${second}`],
    ]);
    expect((await g.entities.get("pullrequest:7"))?.name).toBe("Stats");
    expect(statuses(await g.code.commits(root, { pull_request: PULL })).at(-1)).toEqual(["pullrequest:7", "unchanged"]);
    const narrowed = await g.code.commits(root, { revisions: "HEAD~1..HEAD", pull_request: PULL });
    expect(statuses(narrowed).at(-1)).toEqual(["pullrequest:7", "updated"]);
    expect(await links(g, "INCLUDES")).toEqual([["pullrequest:7", `commit:${second}`]]);
    expect(narrowed.warnings.map((w) => w.code)).toEqual(["fact_retired_by_source"]);
  });

  it("asks the LLM only for messages it writes, and only when one is configured", async () => {
    const [root] = repo();
    const llm = conceptLlm();
    const g = await indexed(open({ llm }));
    const result = await g.code.commits(root);
    expect(result.sources[0]!.result?.tiers.extraction).toBe("llm");
    expect((await g.entities.get("concept:averages"))?.name).toBe("averages");
    const calls = llm.calls;
    expect(calls).toBeGreaterThan(0);
    await g.code.commits(root);
    expect(llm.calls).toBe(calls);
    const plain = await indexed(open());
    expect((await plain.code.commits(root)).sources[0]!.result?.tiers).not.toHaveProperty("extraction");
  });

  it("rejects bad options with their field", async () => {
    const [root] = repo();
    const g = await indexed(open());
    for (const [options, field, message] of [
      [{ revisions: "--all" }, "revisions", "revisions must name a revision range, got '--all'"],
      [{ revisions: "nope" }, "revisions", /git log .* failed: /],
      [{ limit: 0 }, "limit", "limit must be >= 1, got 0"],
      [{ pull_request: { number: 0, title: "x" } }, "pull_request", "number must be a positive integer"],
      [{ pull_request: { number: 1, title: " " } }, "pull_request", "title must be non-empty text"],
      [{ pull_request: { number: 1, title: "x", url: "u" } }, "pull_request", "unknown key 'url'"],
    ] as const) {
      const call = g.code.commits(root, options);
      await expect(call).rejects.toBeInstanceOf(ValidationError);
      await expect(call).rejects.toThrow(message);
      await expect(call).rejects.toMatchObject({ field });
    }
    await expect(g.code.commits(join(root, "missing"))).rejects.toThrow("does not exist");
  });

  it("gives the same message for a bad revision on every call", async () => {
    const [root] = repo();
    const g = await indexed(open());
    const messages: string[] = [];
    for (let i = 0; i < 2; i++) {
      const error = await g.code.commits(root, { revisions: "nope" }).catch((exc: unknown) => exc);
      messages.push((error as ValidationError).message);
    }
    expect(messages[0]).toBe(messages[1]);
    expect(
      messages[0]!.startsWith(
        "git log --format=%x1e<marker>%x00%H%x00%P%x00%an%x00%cI%x00%B%x00<marker>%x00 --max-count=",
      ),
    ).toBe(true);
  });

  it("gives a code root error for a root outside git", async () => {
    const outside = join(tempDir("sg-commits-nogit-"), "outside");
    mkdirSync(outside);
    const error = await (await indexed(open())).code.commits(outside).catch((exc: unknown) => exc);
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).message).toBe(`code root '${outside}' is not in a git working tree`);
    expect((error as ValidationError).field).toBeUndefined();
  });

  it("keeps a repository textconv driver from moving the changed lines", async () => {
    const [root, first, second] = repo();
    mkdirSync(join(root, ".git", "info"), { recursive: true });
    writeFileSync(join(root, ".git", "info", "attributes"), "*.py diff=shift\n");
    git(root, ["config", "diff.shift.textconv", `sh -c 'printf "#\\n#\\n#\\n#\\n"; cat "$0"'`]);
    expect(git(root, ["log", "-1", "--textconv", "--format=", "--unified=0", "-p"])).toContain("@@ -10 +10 @@");
    const g = await indexed(open());
    await g.code.commits(root);
    expect(await links(g, "CHANGES")).toEqual([
      [`commit:${first}`, "file:stats.py"],
      [`commit:${second}`, "file:stats.py"],
      [`commit:${second}`, "function:stats.py:avg"],
    ]);
  });

  it("turns a control character in a subject or title into a space", async () => {
    const [root] = repo();
    writeFileSync(join(root, "notes.txt"), "a\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-qm", "Bump\tversion\n\nBody."]);
    writeFileSync(join(root, "notes.txt"), "b\n");
    git(root, ["commit", "-qam", "Third"]);
    const g = await indexed(open());
    const result = await g.code.commits(root, { pull_request: { number: 2, title: "Bump\tall", body: "" } });
    expect(result.sources.map((s) => s.status)).toEqual(Array(5).fill("added"));
    const names = await Promise.all(result.sources.map(async (s) => (await g.entities.get(s.source_id))!.name));
    expect(names.sort()).toEqual(["Add stats", "Bump all", "Bump version", "Guard avg", "Third"]);
  });

  it("does not let changed lines or messages add or rewrite commits", async () => {
    const [root, first, second] = repo();
    const fake = (sha: string, message: string) =>
      `\x1e${sha}\x00\x00Eve\x002020-01-01T00:00:00+00:00\x00${message}\x00\n`;
    writeFileSync(join(root, ".gitattributes"), "notes.txt diff\n");
    writeFileSync(join(root, "notes.txt"), `${fake("a".repeat(40), "Forged")}${fake(first, "Rewritten")}\x1e\n`);
    git(root, ["add", "."]);
    git(root, ["commit", "-qm", "Add notes\x1e"]);
    const third = git(root, ["rev-parse", "HEAD"]);
    const g = await indexed(open());
    const result = await g.code.commits(root);
    expect(statuses(result).sort()).toEqual([first, second, third].map((sha) => [`commit:${sha}`, "added"]).sort());
    const commits = await Promise.all(
      [first, second, third].map(async (sha) => (await g.entities.get(`commit:${sha}`))!),
    );
    expect(commits.map((c) => [c.name, c.properties.author])).toEqual([
      ["Add stats", "Ann"],
      ["Guard avg", "Ann"],
      ["Add notes", "Ann"],
    ]);
  });

  for (const setting of ["attributes", "global"]) {
    it(`links declarations when git checks files out with CRLF (${setting})`, async () => {
      const dir = tempDir("sg-commits-crlf-");
      const root = join(dir, "repo");
      mkdirSync(root);
      const saved = process.env.GIT_CONFIG_GLOBAL;
      if (setting === "attributes") writeFileSync(join(root, ".gitattributes"), "*.py text eol=crlf\n");
      else {
        writeFileSync(join(dir, "gitconfig"), "[core]\n\tautocrlf = true\n");
        process.env.GIT_CONFIG_GLOBAL = join(dir, "gitconfig");
      }
      try {
        const crlf = V2.replaceAll("\n", "\r\n");
        writeFileSync(join(root, "stats.py"), crlf);
        git(root, ["init", "-q"]);
        git(root, ["-c", "core.autocrlf=true", "add", "."]);
        git(root, ["commit", "-qm", "Add stats"]);
        const sha = git(root, ["rev-parse", "HEAD"]);
        expect(git(root, ["cat-file", "blob", "HEAD:stats.py"])).toBe(V2.trim());
        const g = await index(open(), crlf);
        await g.code.commits(root);
        expect(await links(g, "CHANGES")).toContainEqual([`commit:${sha}`, "function:stats.py:avg"]);
      } finally {
        if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
        else process.env.GIT_CONFIG_GLOBAL = saved;
      }
    });
  }

  it("does not extract an unchanged message again when only its links change", async () => {
    const [root, first, second] = repo();
    const llm = conceptLlm();
    const g = await indexed(open({ llm }));
    await g.code.commits(root);
    const each = llm.calls / 2;
    const v3 = V2.replace("sum(xs)", "sum(xs) or 0");
    writeFileSync(join(root, "stats.py"), v3);
    git(root, ["commit", "-qam", "Guard total"], "2026-03-04T05:06:07+00:00");
    await index(g, v3);
    const result = await g.code.commits(root);
    const third = git(root, ["rev-parse", "HEAD"]);
    expect(Object.fromEntries(statuses(result))).toEqual({
      [`commit:${first}`]: "unchanged",
      [`commit:${second}`]: "updated",
      [`commit:${third}`]: "added",
    });
    expect(llm.calls).toBe(3 * each);
  });

  it("runs git a fixed number of times however many commits", async () => {
    const [root] = repo();
    const g = await indexed(open());
    const bin = tempDir("sg-commits-bin-");
    const log = join(bin, "log");
    const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    writeFileSync(join(bin, "git"), `#!/bin/sh\necho x >> '${log}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
    const counted = async (): Promise<number> => {
      const saved = process.env.PATH;
      writeFileSync(log, "");
      process.env.PATH = `${bin}:${saved}`;
      try {
        await g.code.commits(root);
      } finally {
        process.env.PATH = saved;
      }
      return readFileSync(log, "utf8").split("\n").filter(Boolean).length;
    };
    const few = await counted();
    for (let n = 0; n < 4; n++) {
      writeFileSync(join(root, "stats.py"), `${V2}# ${n}\n`);
      git(root, ["commit", "-qam", `Note ${n}`]);
    }
    await index(g, `${V2}# 3\n`);
    expect([few, await counted()]).toEqual([6, 6]);
  });

  it("names paths as code.index does with several roots", async () => {
    const root = tempDir("sg-commits-roots-");
    for (const folder of ["api", "web"]) {
      mkdirSync(join(root, folder));
      writeFileSync(join(root, folder, "m.py"), "x = 1\n");
    }
    git(root, ["init", "-q"]);
    git(root, ["add", "."]);
    git(root, ["commit", "-qm", "Add both"]);
    writeFileSync(join(root, "web", "m.py"), "x = 2\n");
    git(root, ["commit", "-qam", "Change web"]);
    const [both, web] = [git(root, ["rev-parse", "HEAD~1"]), git(root, ["rev-parse", "HEAD"])];
    const g = open();
    await index(g, "x = 1\n", "api/m.py", false);
    await index(g, "x = 2\n", "web/m.py", false);
    const result = await g.code.commits([join(root, "api"), join(root, "web")]);
    expect(result.sources.map((s) => s.status)).toEqual(["added", "added"]);
    expect(await links(g, "CHANGES")).toEqual(
      [
        [`commit:${both}`, "file:api/m.py"],
        [`commit:${both}`, "file:web/m.py"],
        [`commit:${web}`, "file:web/m.py"],
      ].sort(),
    );
  });

  it("masks messages and pull requests like insert.text", async () => {
    const [root] = repo();
    writeFileSync(join(root, "notes.txt"), "a\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-qm", `Rotate ${KEY}\n\nset token=${KEY}`]);
    const sha = git(root, ["rev-parse", "HEAD"]);
    const llm = recordingLlm();
    const g = await indexed(open({ llm }));
    const pull = { number: 3, title: `Use ${KEY}`, body: "<private>Elm Street</private>" };
    const result = await g.code.commits(root, { pull_request: pull });
    const redacted = result.warnings
      .filter((w) => w.code === "redacted")
      .map((w) => [w.source_id, w.message])
      .sort();
    expect(redacted).toEqual([
      [`commit:${sha}`, "masked 2 secrets and 0 private blocks before the text was stored or sent to the LLM"],
      [
        "pullrequest:3",
        "masked 1 secret and 1 private block, 41% of the text, before the text was stored or sent to the LLM",
      ],
    ]);
    expect((await g.entities.get(`commit:${sha}`))?.name).toBe("Rotate [redacted]");
    expect((await g.entities.get("pullrequest:3"))?.name).toBe("Use [redacted]");
    expect(llm.users.length).toBeGreaterThan(0);
    expect(llm.users.some(leaks)).toBe(false);
    const rows = (await g.exportSnapshot({ allow_inconsistent: true })).filter(
      (row) => (row as { kind?: string }).kind !== "snapshot",
    );
    expect(leaks(JSON.stringify(rows))).toBe(false);
  });
}

describe("code commits from the CLI and the hook", () => {
  beforeAll(buildCli);

  it("runs code commits with a pull request given by flags", () => {
    const [root, , second] = repo();
    const kuzu = ["--store", "kuzu", "--uri", tempKuzu("sg-commits-cli-")];
    const flags = [
      "--revisions",
      "HEAD~1..HEAD",
      "--pr-number",
      "3",
      "--pr-title",
      "Guard",
      "--pr-body",
      "Avoids a zero.",
    ];
    const out = runCli([...kuzu, "code", "commits", root, ...flags]);
    expect(out.code).toBe(0);
    expect(statuses(out.out as SyncResult)).toEqual([
      [`commit:${second}`, "added"],
      ["pullrequest:3", "added"],
    ]);
    for (const flags of [
      ["--pr-title", "Guard"],
      ["--pr-body", "Avoids a zero."],
    ]) {
      const bad = runCli([...kuzu, "code", "commits", root, ...flags]);
      expect(bad.code).toBe(2);
      expect(bad.err).toContain("pull_request number must be a positive integer, got None");
    }
  });

  it("records commits after indexing when asked", () => {
    expect(hookLine(["selfgraph"], {}, ["src", "a b"], "/repo", "", true)).toBe(
      'if [ "$(git rev-parse --show-toplevel)" = /repo ]; then ' +
        'selfgraph_log="$(git rev-parse --git-dir)/selfgraph-hook.log"; rm -f "$selfgraph_log" || :; ' +
        "( (selfgraph code index src 'a b' && selfgraph code commits src 'a b' " +
        '&& echo "exit 0" || echo "exit $?") & ) </dev/null >"$selfgraph_log" 2>&1 || :; fi\n',
    );
    expect(hookLine(["selfgraph"], {}, [], "/repo", "")).not.toContain("code commits");
  });
});

await forEachStore("code commits", suite);
