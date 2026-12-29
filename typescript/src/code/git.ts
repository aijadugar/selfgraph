import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NotFoundError, ValidationError } from "../errors.js";
import { comparePy, pyRepr } from "../internal/py.js";
import { epochMicros } from "../internal/time.js";
import { L_SOURCE_VERSION } from "../labels.js";
import * as ops from "../ops.js";
import type { GraphPrimitives } from "../protocols.js";
import { decodeSourceVersion } from "../serde.js";
import { GIT_TIMEOUT, gitEnv, HARDENING } from "./remote.js";

export const COMMIT_SOURCE = "git-commit:";
const SHA = /^[0-9a-f]{4,64}$/;
const PASSED = "^(safe\\.directory|core\\.autocrlf|core\\.eol)$";

/**
 * Quote a value for a git config file.
 *
 * @param value (string): the value.
 * @return (string): the value in double quotes, with backslashes, quotes, and control characters escaped.
 */
function quoted(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n").replaceAll("\t", "\\t")}"`;
}

/**
 * Copy the user's system and global safe.directory and line ending entries into a private global config file.
 *
 * @param run ((config: string) => T): gets the file's path, for GIT_CONFIG_GLOBAL, so repository config still wins.
 * @return (T): what run returns; the file is removed once run returns, or once the promise it returns settles.
 */
export function withUserConfig<T>(run: (config: string) => T): T {
  const lines: string[] = [];
  for (const scope of ["--system", "--global"]) {
    let printed = "";
    try {
      printed = execFileSync("git", ["config", scope, "--get-regexp", PASSED], {
        stdio: ["ignore", "pipe", "ignore"],
        timeout: GIT_TIMEOUT * 1000,
        windowsHide: true,
      }).toString("utf8");
    } catch {}
    for (const line of printed.split(/\r?\n/).filter(Boolean)) {
      const space = line.indexOf(" ");
      const key = space < 0 ? line : line.slice(0, space);
      const dot = key.indexOf(".");
      const entry = space < 0 ? "" : ` = ${quoted(line.slice(space + 1))}`;
      lines.push(`[${key.slice(0, dot)}]\n\t${key.slice(dot + 1)}${entry}\n`);
    }
  }
  const folder = mkdtempSync(join(tmpdir(), "selfgraph-git-"));
  const clean = () => rmSync(folder, { recursive: true, force: true });
  let result: T;
  try {
    const path = join(folder, "config");
    writeFileSync(path, lines.join(""), { mode: 0o600, flag: "wx" });
    result = run(path);
  } catch (exc) {
    clean();
    throw exc;
  }
  if (result instanceof Promise) return result.finally(clean) as T;
  clean();
  return result;
}

/**
 * Build git config entries that turn off every filter driver the repository's own config names.
 *
 * @param cwd (string | undefined): the working directory, or undefined for the current one.
 * @param env (NodeJS.ProcessEnv): the environment the git command runs in.
 * @param field (string): the argument or flag at fault when the config cannot be read safely.
 * @return (Record<string, string>): GIT_CONFIG_COUNT, KEY, and VALUE variables that empty each driver's clean, smudge, and process commands and make it optional; the variables take any driver name as is, where -c splits at "=". Throws ValidationError when a driver name is not UTF-8, since no variable can then name it.
 */
function noFilters(cwd: string | undefined, env: NodeJS.ProcessEnv, field: string): Record<string, string> {
  let printed: Buffer;
  try {
    printed = execFileSync("git", ["config", "--name-only", "-z", "--get-regexp", "^filter\\."], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: GIT_TIMEOUT * 1000,
      maxBuffer: Number.POSITIVE_INFINITY,
      windowsHide: true,
    });
  } catch (exc) {
    const error = exc as NodeJS.ErrnoException & { status?: number | null; stdout?: Buffer };
    if (error.status == null) throw exc;
    printed = error.stdout ?? Buffer.alloc(0);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(printed);
  } catch {
    throw new ValidationError("the repository's git config names a filter driver that is not UTF-8", { field });
  }
  const keys = text.split("\0").filter(Boolean);
  const drivers = [...new Set(keys.map((key) => key.slice("filter.".length, key.lastIndexOf("."))))].sort();
  const options = [
    ["clean", ""],
    ["smudge", ""],
    ["process", ""],
    ["required", "false"],
  ];
  const entries = drivers.flatMap((driver) => options.map(([name, value]) => [`filter.${driver}.${name}`, value!]));
  const out: Record<string, string> = { GIT_CONFIG_COUNT: String(entries.length) };
  entries.forEach(([key, value], i) => {
    out[`GIT_CONFIG_KEY_${i}`] = key!;
    out[`GIT_CONFIG_VALUE_${i}`] = value!;
  });
  return out;
}

/**
 * Run one read-only git command in a working tree and return the bytes it prints.
 *
 * @param args (string[]): the git arguments.
 * @param field (string): the argument or flag at fault when git fails.
 * @param cwd (string | undefined): the working directory, or undefined for the current one.
 * @param input (Uint8Array | undefined): what git reads on standard input, or undefined for nothing.
 * @param config (string | undefined): the file withUserConfig wrote, or undefined to write one now.
 * @return (Buffer): git's standard output; throws ValidationError naming git's own message when git fails.
 */
export function gitBytes(args: string[], field: string, cwd?: string, input?: Uint8Array, config?: string): Buffer {
  if (config === undefined) return withUserConfig((path) => gitBytes(args, field, cwd, input, path));
  const env = { ...gitEnv(), GIT_CONFIG_GLOBAL: config, GIT_ALLOW_PROTOCOL: "" };
  try {
    return execFileSync("git", [...HARDENING, "-c", "core.quotePath=false", ...args], {
      cwd,
      env: { ...env, ...noFilters(cwd, env, field) },
      input: input ?? new Uint8Array(),
      stdio: ["pipe", "pipe", "pipe"],
      timeout: GIT_TIMEOUT * 1000,
      maxBuffer: Number.POSITIVE_INFINITY,
      windowsHide: true,
    });
  } catch (exc) {
    if (exc instanceof ValidationError) throw exc;
    const error = exc as NodeJS.ErrnoException & { stderr?: Buffer };
    if (error.code === "ENOENT") throw new ValidationError("git is not installed or not on PATH", { field });
    if (error.code === "ETIMEDOUT") {
      throw new ValidationError(`git ${args.join(" ")} failed: no answer in ${GIT_TIMEOUT} seconds`, { field });
    }
    const reason = (error.stderr?.toString("utf8") ?? "").trim().split(/\r\n|\n|\r/)[0];
    const detail = reason ? `: ${reason}` : "";
    throw new ValidationError(`git ${args.join(" ")} failed${detail}`, { field });
  }
}

/**
 * Run one read-only git command in a working tree and return what it prints.
 *
 * @param args (string[]): the git arguments.
 * @param field (string): the argument or flag at fault when git fails.
 * @param cwd (string | undefined): the working directory, or undefined for the current one.
 * @param config (string | undefined): the file withUserConfig wrote, or undefined to write one now.
 * @return (string): git's standard output; throws ValidationError naming git's own message when git fails.
 */
export function gitOutput(args: string[], field: string, cwd?: string, config?: string): string {
  return gitBytes(args, field, cwd, undefined, config).toString("utf8");
}

/**
 * Read the HEAD commit of the git work tree a root sits in, the files under it that match it, and those deleted.
 *
 * @param root (string): the real root directory.
 * @param config (string): the file withUserConfig wrote once per run.
 * @return ([string, Set<string>, string[]] | null): the commit SHA, the root-relative paths whose content is the commit's, and the root-relative paths of the commit missing from the work tree, or null when the root is in no git work tree with a commit.
 */
export function workTreeCommit(root: string, config: string): [string, Set<string>, string[]] | null {
  const git = (args: string[]) => gitOutput(args, "roots", root, config);
  try {
    const commit = git(["rev-parse", "--verify", "HEAD^{commit}"]).trim();
    const tracked = new Set(git(["ls-tree", "-r", "-z", "--name-only", "HEAD"]).split("\0"));
    const diff = ["diff", "--ignore-submodules=dirty", "--name-only", "-z", "--relative"];
    for (const path of git([...diff, "HEAD"]).split("\0")) tracked.delete(path);
    const deleted = git([...diff, "--diff-filter=D", "HEAD"]);
    return [commit, tracked, deleted.split("\0").filter(Boolean)];
  } catch (exc) {
    if (exc instanceof ValidationError) return null;
    throw exc;
  }
}

/**
 * Map a git commit, or its nearest indexed ancestor, to the end of the last clean index run at it.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace.
 * @param atCommit (unknown): a full or unique short commit SHA.
 * @param knownAt (unknown): the known_at also given, which must be null.
 * @return (Promise<Date>): the knowledge time to read at; throws ValidationError for a bad or ambiguous SHA, and NotFoundError when neither the commit nor an ancestor of it was indexed.
 */
export async function commitKnownAt(
  store: GraphPrimitives,
  ns: string,
  atCommit: unknown,
  knownAt: unknown,
): Promise<Date> {
  if (typeof atCommit !== "string" || !SHA.test(atCommit.toLowerCase())) {
    throw new ValidationError(`at_commit must be a commit SHA of 4 to 64 hex digits, got ${pyRepr(atCommit)}`, {
      field: "at_commit",
    });
  }
  if (knownAt != null) throw new ValidationError("pass at_commit or known_at, not both", { field: "at_commit" });
  const sha = atCommit.toLowerCase();
  const stamped = new Map<string, Date>();
  for await (const rows of ops.scanNodes(store, ns, L_SOURCE_VERSION)) {
    for (const version of rows.map(decodeSourceVersion)) {
      const commit = version.metadata.commit;
      if (typeof commit !== "string" || !version.source_id.startsWith(COMMIT_SOURCE)) continue;
      const seen = stamped.get(commit);
      if (seen === undefined || epochMicros(version.created_at) > epochMicros(seen)) {
        stamped.set(commit, version.created_at);
      }
    }
  }
  const matches = [...stamped.keys()].filter((commit) => commit.startsWith(sha)).sort(comparePy);
  if (matches.length > 1) {
    throw new ValidationError(
      `at_commit ${pyRepr(sha)} matches ${matches.length} indexed commits, ${matches.slice(0, 3).join(", ")}; give more digits`,
      { field: "at_commit" },
    );
  }
  if (matches.length) return stamped.get(matches[0]!)!;
  let ancestors: string[] = [];
  try {
    ancestors = gitOutput(["rev-list", sha, "--"], "at_commit").split(/\s+/).filter(Boolean);
  } catch (exc) {
    if (!(exc instanceof ValidationError)) throw exc;
  }
  const found = ancestors.find((commit) => stamped.has(commit));
  if (found === undefined) {
    throw new NotFoundError(
      "Commit",
      sha,
      `no code index run with a clean work tree at commit ${pyRepr(sha)} or an ancestor of it in namespace ${pyRepr(ns)}; ` +
        "index the repository at that commit with no uncommitted changes, or run from inside the repository so git " +
        "rev-list can find an indexed ancestor",
    );
  }
  return stamped.get(found)!;
}

interface CommitReadOptions {
  as_of?: unknown;
  known_at?: unknown;
  valid_from?: unknown;
  valid_to?: unknown;
  valid_mode?: unknown;
  at_commit?: unknown;
}

/**
 * Resolve the time a read goes by, with at_commit setting known_at to the time the graph held that commit's code.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace.
 * @param given (ops.AsOf | null): as_of, known_at, and any valid_from to valid_to range as parsed.
 * @param options (CommitReadOptions): the read's time options.
 * @param held (ops.ScheduleHeld | null): the graph's kept schedules by namespace, or null.
 * @return (Promise<ops.AsOf | null>): the time to read at, as readAt returns it.
 */
export async function readAtCommit(
  store: GraphPrimitives,
  ns: string,
  given: ops.AsOf | null,
  options: CommitReadOptions,
  held: ops.ScheduleHeld | null = null,
): Promise<ops.AsOf | null> {
  if (options.at_commit == null) return ops.readAtHeld(store, ns, given, held);
  const known = await commitKnownAt(store, ns, options.at_commit, options.known_at);
  const { as_of, valid_from, valid_to, valid_mode } = options;
  return ops.readAtHeld(store, ns, ops.parseAsOf(as_of, known, valid_from, valid_to, valid_mode, true), held);
}
