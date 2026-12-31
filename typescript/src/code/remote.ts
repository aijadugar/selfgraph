import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { ValidationError } from "../errors.js";
import { MAX_ROOTS } from "./files.js";

export const HARDENING = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "log.showSignature=false",
  "-c",
  "init.templateDir=",
];
const LOW_SPEED = ["-c", "http.lowSpeedLimit=1000", "-c", "http.lowSpeedTime=60"];
export const GIT_TIMEOUT = 300;

class GitTimeout extends Error {}

/** Build a git environment that ignores external config and transport rewrites. @return (NodeJS.ProcessEnv): the process environment with system and global config disabled. */
export function gitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
}

/** Kill a git process on Windows together with the helpers it started, since killing only the parent leaves them running. @param child (ChildProcess): the git process that outlived its timeout. */
function killWindowsTree(child: ChildProcess): void {
  if (child.pid) {
    try {
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } catch {}
  }
  child.kill("SIGKILL");
}

/** Run one git command with no terminal, killing it and every helper it started when it outlives the timeout. @param args (string[]): the git arguments. @param timeout (number): the seconds git may run. @return (Promise<void>): resolves when git exits with status 0. */
function runGit(args: string[], timeout: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const group = process.platform !== "win32";
    const child = spawn("git", args, { env: gitEnv(), stdio: "ignore", detached: group, windowsHide: true });
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      try {
        if (group && child.pid) process.kill(-child.pid, "SIGKILL");
        else killWindowsTree(child);
      } catch {
        child.kill("SIGKILL");
      }
    }, timeout * 1000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (expired) reject(new GitTimeout());
      else if (code === 0) resolve();
      else reject(new Error(`git exited with status ${code}`));
    });
  });
}

/** Report whether a real path is the working directory or sits under it. @param path (string): a real path. @param base (string): the real working directory. @return (boolean): true when path is base or a descendant of base. */
export function inside(path: string, base: string): boolean {
  return path === base || path.startsWith(base.replace(/[\\/]+$/, "") + sep);
}

/** Resolve the git directory a fetch from a local repository directory would use. @param source (string): the real path of a local repository directory. @return (string): the real git directory, following a .git gitfile or symlink. */
function localGitDir(source: string): string {
  const marker = join(source, ".git");
  let fd: number;
  try {
    fd = openSync(marker, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (exc) {
    if ((exc as NodeJS.ErrnoException).code === "ELOOP") return realpathSync(marker);
    return source;
  }
  let text: string;
  try {
    if (!fstatSync(fd).isFile()) return realpathSync(marker);
    text = readFileSync(fd, "utf8").replace(/[\r\n]+$/, "");
  } finally {
    closeSync(fd);
  }
  if (text.startsWith("gitdir: ")) {
    let target = text.slice("gitdir: ".length);
    if (!isAbsolute(target)) target = join(source, target);
    return realpathSync(target);
  }
  return realpathSync(marker);
}

/** Resolve the common directory a git directory shares objects and refs with. @param gitDir (string): the real git directory. @return (string): the real directory its commondir file names, or gitDir when it has none. */
function commonDir(gitDir: string): string {
  const marker = join(gitDir, "commondir");
  let target: string;
  try {
    target = readFileSync(marker, "utf8").replace(/[\r\n]+$/, "");
  } catch (exc) {
    if ((exc as NodeJS.ErrnoException).code === "ENOENT") return gitDir;
    throw exc;
  }
  return realpathSync(resolve(gitDir, target));
}

/**
 * Read the info/alternates file of an objects directory, once its real path is known to be inside the working directory.
 *
 * @param objects (string): the objects directory.
 * @param base (string): the real working directory.
 * @return (string | null): its text, "" when there is no such file, or null when it is outside base.
 */
function alternatesText(objects: string, base: string): string | null {
  let fd: number;
  try {
    const path = realpathSync(join(objects, "info", "alternates"));
    if (!inside(path, base)) return null;
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (exc) {
    if (["ENOENT", "ENOTDIR"].includes((exc as NodeJS.ErrnoException).code ?? "")) return "";
    throw exc;
  }
  try {
    if (!fstatSync(fd).isFile()) return "";
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(fd));
  } finally {
    closeSync(fd);
  }
}

/**
 * Report whether every object git can read from an objects directory is under the working directory.
 *
 * This follows each link in the directory and each line of its info/alternates file, which names another objects
 * directory to read from. Git resolves ".." in a line before it follows links. A quoted line counts as outside.
 *
 * @param objects (string): the objects directory.
 * @param base (string): the real working directory.
 * @return (boolean): true when none of them leads outside base.
 */
function objectsInside(objects: string, base: string): boolean {
  const pending = [objects];
  const seen = new Set<string>();
  while (pending.length) {
    const path = realpathSync(pending.pop()!);
    if (!inside(path, base)) return false;
    if (seen.has(path) || !statSync(path).isDirectory()) continue;
    seen.add(path);
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || entry.isDirectory()) pending.push(join(path, entry.name));
    }
    const text = alternatesText(path, base);
    if (text === null) return false;
    for (const line of text.split("\n")) {
      if (line.startsWith('"')) return false;
      if (line && !line.startsWith("#")) pending.push(resolve(path, line));
    }
  }
  return true;
}

/** Convert a file URL pathname to a local path, decoding percent escapes first. @param pathname (string): the still-encoded pathname from the URL. @param windows (boolean): apply the Windows drive-letter rule. @return (string): the local path. */
export function fileUrlPath(pathname: string, windows: boolean = process.platform === "win32"): string {
  const decoded = decodeURIComponent(pathname);
  if (!windows) return decoded;
  const match = /^\/([A-Za-z])[:|](?=\/|$)/.exec(decoded);
  if (!match) throw new Error("windows file URL path has no drive letter");
  return `${match[1]}:${decoded.slice(3).replace(/\//g, "\\")}`;
}

/** Resolve local repository URLs before any fetch. @param root (string): a source URL or path. @return (string): a checked canonical URL or the unchanged remote URL or local path. */
export function checkedSource(root: string): string {
  if (typeof root !== "string" || !root.toLowerCase().startsWith("file:")) return root;
  try {
    const match = /^file:(?:[/]{2}([^/]*))?([^?#]*)(.*)$/i.exec(root)!;
    if (!match || !["", "localhost"].includes(match[1] ?? "") || !match[2] || match[3]) throw new Error();
    const source = realpathSync(resolve(fileUrlPath(match[2]!)));
    const base = realpathSync(process.cwd());
    if (source !== base && !inside(source, base)) throw new Error();
    const gitDir = localGitDir(source);
    const common = commonDir(gitDir);
    if (!inside(gitDir, base) || !inside(common, base)) throw new Error();
    const objects = join(common, "objects");
    if (lstatSync(objects, { throwIfNoEntry: false }) && !objectsInside(objects, base)) throw new Error();
    return pathToFileURL(source).href;
  } catch {
    throw new ValidationError("local code repository must resolve inside the working directory", { field: "roots" });
  }
}

/** Recognize a git URL and derive its repository name. @param root (string): a root. @return (string | null): its name or null for a local path. */
export function remoteName(root: string): string | null {
  if (typeof root !== "string") return null;
  let path: string;
  if (root.toLowerCase().startsWith("file:")) {
    path = /^file:(?:[/]{2}[^/]*)?(.*)$/i.exec(root)![1]!;
  } else if (/^(?:https?|ssh|git):[/]{2}/i.test(root)) {
    const rest = root.slice(root.indexOf("://") + 3);
    path = (rest.includes("/") ? rest.slice(rest.indexOf("/") + 1) : "").split(/[?#]/)[0]!;
  } else if (/^[^/\s:]+@[^/\s:]+:.+/.test(root)) {
    path = root.slice(root.indexOf(":") + 1);
  } else return null;
  const name = path
    .replace(/\/+$/, "")
    .split("/")
    .at(-1)!
    .replace(/\.git$/, "");
  if (!name || name === "." || name === ".." || name.includes("\\")) {
    throw new ValidationError("remote code root must name a repository", { field: "roots" });
  }
  return name;
}

/** Fetch remote roots for one run and always remove them. @param roots (string[]): local paths or git URLs. @param ref (string | null): branch, tag or commit. @param run (function): indexing callback. @param timeout (number): the seconds each git command may run. @return (Promise<T>): the callback result. */
export async function withRoots<T>(
  roots: string[],
  ref: string | null | undefined,
  run: (paths: string[], remote: Map<string, string>) => Promise<T>,
  timeout: number = GIT_TIMEOUT,
): Promise<T> {
  if (!roots.length || roots.length > MAX_ROOTS) {
    throw new ValidationError(`code index takes between 1 and ${MAX_ROOTS} root directories, got ${roots.length}`);
  }
  if (ref != null && (typeof ref !== "string" || !ref || ref.startsWith("-") || ref.includes("\0"))) {
    throw new ValidationError("ref must be a non-empty git ref that does not start with '-'", { field: "ref" });
  }
  const names = roots.map(remoteName);
  if (ref != null && !names.some(Boolean)) {
    throw new ValidationError("ref requires a remote code root", { field: "ref" });
  }
  const temps: string[] = [];
  const paths = [...roots];
  const remote = new Map<string, string>();
  try {
    for (const [index, name] of names.entries()) {
      if (name === null) continue;
      const temp = await mkdtemp(join(tmpdir(), "selfgraph-code-"));
      temps.push(temp);
      const path = join(await realpath(temp), name);
      const transport = roots[index]!.toLowerCase().startsWith("file:")
        ? ["-c", "protocol.file.allow=always"]
        : ["-c", "protocol.file.allow=never", "-c", "protocol.ext.allow=never"];
      try {
        for (const [opts, args] of [
          [HARDENING, ["init", "--quiet", path]],
          [
            [...HARDENING, ...transport, ...LOW_SPEED],
            ["-C", path, "fetch", "--quiet", "--depth", "1", "--", roots[index]!, ref ?? "HEAD"],
          ],
          [HARDENING, ["-C", path, "checkout", "--quiet", "--detach", "FETCH_HEAD"]],
        ] as [string[], string[]][])
          await runGit([...opts, ...args], timeout);
      } catch (error) {
        if (error instanceof GitTimeout) {
          throw new ValidationError(
            `cannot fetch remote code root: git did not finish within ${timeout} seconds; check that the host is ` +
              "reachable and serves the repository",
            { field: "roots" },
          );
        }
        throw new ValidationError(
          "cannot fetch remote code root; install git and check the repository, ref, and git access",
          { field: "roots" },
        );
      }
      paths[index] = path;
      remote.set(path, name);
    }
    return await run(paths, remote);
  } finally {
    for (const temp of temps) await rm(temp, { recursive: true, force: true }).catch(() => undefined);
  }
}
