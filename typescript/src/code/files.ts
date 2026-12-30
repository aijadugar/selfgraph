import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type Stats,
  statSync,
} from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { maskUri, ValidationError } from "../errors.js";
import { normalizeSourceText } from "../ids.js";
import { realTarget } from "../internal/filePath.js";
import { comparePy, isPlainObject, pyRepr } from "../internal/py.js";
import { CODE_LIMITS, type CodeLimits, type CodeNotice, type CodeSkip } from "../models.js";
import { checkOptions, requireInt, typeName } from "../validate.js";
import { ignored, parseRules, type Rule } from "./ignore.js";
import { DATA, languageFor } from "./languages.js";
import type { SourceFile } from "./model.js";
import { CONFIG_FILES, extended, namesCode } from "./projects.js";

export const MAX_ROOTS = 8;
const READ_BYTES = 1024 * 1024;
export const SKIPPED_NAMES: ReadonlySet<string> = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "vendor",
  "dist",
  "build",
  "coverage",
  ".next",
  ".nuxt",
  ".cache",
  ".venv",
  "venv",
  "target",
  "release",
  ".turbo",
  "__pycache__",
]);
const IGNORE_FILES = [".gitignore", ".selfgraphignore"] as const;
export const SKIPPED_RULES = parseRules([...SKIPPED_NAMES].join("\n"), "");
const GENERATED = /(?:\.min\.[cm]?js|\.d\.[cm]?ts|\.generated\.[jt]sx?)$/i;
const CONFLICT = [/(?<![^\n])<{7}(?![^ \n])/g, /(?<![^\n])={7}(?![^\n])/g, /(?<![^\n])>{7}(?![^ \n])/g];
const IGNORE_FILE_BYTES = 65_536;
const GIT_CONFIG_BYTES = 4 << 20;
const CONFIG_BYTES = 262_144;
const LIMIT_KEYS = Object.keys(CODE_LIMITS);
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const LENIENT = new TextDecoder("utf-8", { ignoreBOM: true });

export interface Walk {
  files: SourceFile[];
  skipped: CodeSkip[];
  notices: CodeNotice[];
  rules: Rule[];
  ignored: number;
  entries: number;
  bytes: number;
  context: number;
  context_bytes: number;
  configs: Record<string, string>[];
}

/**
 * Validate the roots of one code graph and return their real paths and the prefix of each root's paths.
 *
 * @param roots (string[]): one to eight directories.
 * @return (Promise<[string[], string[]]>): the real paths, and per root the prefix its source ids take: "" for a single root, else the root's directory name. Throws ValidationError for a missing, linked, overlapping, or duplicate root.
 */
export async function checkRoots(roots: string[]): Promise<[string[], string[]]> {
  if (!roots.length || roots.length > MAX_ROOTS) {
    throw new ValidationError(`code index takes between 1 and ${MAX_ROOTS} root directories, got ${roots.length}`);
  }
  const real: string[] = [];
  for (const root of roots) {
    if (typeof root !== "string" || !root) throw new ValidationError("each code root must be a non-empty path");
    let info: Stats;
    try {
      info = await lstat(root);
    } catch {
      throw new ValidationError(`code root ${pyRepr(maskUri(root))} does not exist`);
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new ValidationError(
        `code root ${pyRepr(maskUri(root))} must be a directory, not a file or a symbolic link`,
      );
    }
    real.push(await realpath(root));
  }
  for (let i = 0; i < real.length; i++) {
    for (let j = 0; j < real.length; j++) {
      const a = real[i]!;
      const b = real[j]!;
      if (i !== j && (a === b || a.startsWith(b.replace(/[\\/]+$/, "") + sep))) {
        throw new ValidationError(
          `code roots must not overlap: ${pyRepr(maskUri(roots[i]!))} and ${pyRepr(maskUri(roots[j]!))}`,
        );
      }
    }
  }
  const names = real.map((path) => basename(path));
  if (real.length > 1 && new Set(names).size < names.length) {
    throw new ValidationError("code roots must have different directory names, since each one prefixes its paths");
  }
  return [real, names.map((name) => (real.length > 1 ? `${name}/` : ""))];
}

/**
 * Validate code index bounds, filling the ones not given with their defaults.
 *
 * @param value (unknown): the bounds to change, or null for the defaults.
 * @return (CodeLimits): the bounds; throws ValidationError for an unknown name or a value that is not a positive integer.
 */
export function limitsOf(value: unknown): CodeLimits {
  if (value == null) return { ...CODE_LIMITS };
  if (!isPlainObject(value)) {
    throw new ValidationError(`limits must be a mapping of limit name to count, got ${typeName(value)}`);
  }
  checkOptions("code.index limits", value, LIMIT_KEYS);
  const out: CodeLimits = { ...CODE_LIMITS };
  for (const [key, count] of Object.entries(value)) {
    if (count === undefined) continue;
    requireInt(`limits.${key}`, count);
    if (count < 1) throw new ValidationError(`limits.${key} must be at least 1, got ${count}`);
    out[key as keyof CodeLimits] = count;
  }
  return out;
}

/** A directory's real path, and how to get the real path of an open descriptor. */
export interface Inside {
  base: string;
  pathOf: (fd: number) => string;
}

/**
 * Find the merge conflict markers git leaves in a file: <<<<<<<, then =======, then >>>>>>>, each at a line start.
 *
 * @param text (string): the file text, with LF line endings.
 * @return (number | null): the line of the first <<<<<<< marker, or null when the file holds no conflict.
 */
function conflictLine(text: string): number | null {
  let at = 0;
  let first: number | null = null;
  for (const marker of CONFLICT) {
    marker.lastIndex = at;
    const found = marker.exec(text);
    if (found === null) return null;
    at = found.index + found[0].length;
    first ??= found.index;
  }
  return text.slice(0, first!).split("\n").length;
}

/**
 * Read a regular file without following a link or waiting on a pipe, or null when it is larger than the limit.
 *
 * @param path (string): the file path.
 * @param limit (number): the most bytes to read.
 * @param inside (Inside | null): the directory the opened file must be in, or null for any.
 * @return (Uint8Array | null): the content, or null when the file holds more than limit bytes.
 */
export function readBounded(path: string, limit: number, inside: Inside | null = null): Uint8Array | null {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error("not a regular file");
    if (inside !== null && !inside.pathOf(fd).startsWith(inside.base.replace(/[\\/]+$/, "") + sep)) {
      throw new Error("outside the directory");
    }
    if (info.size > limit) return null;
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (size <= limit) {
      const chunk = Buffer.alloc(Math.min(limit + 1 - size, READ_BYTES));
      const bytesRead = readSync(fd, chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      chunks.push(chunk.subarray(0, bytesRead));
      size += bytesRead;
    }
    return size > limit ? null : Buffer.concat(chunks, size);
  } finally {
    closeSync(fd);
  }
}

/**
 * Read the .gitignore and .selfgraphignore files a directory holds into rules, naming each one that cannot be read.
 *
 * @param directory (string): the directory path.
 * @param rel (string): the directory's path relative to the root, "" for the root.
 * @param names (Iterable<string>): the names in the directory.
 * @return ([Rule[], string[]]): the rules in file order, and the ignore files that could not be read.
 */
export function ignoreRules(directory: string, rel: string, names: Iterable<string>): [Rule[], string[]] {
  const present = new Set(names);
  const rules: Rule[] = [];
  const failed: string[] = [];
  for (const name of IGNORE_FILES) {
    if (!present.has(name)) continue;
    try {
      const data = readBounded(join(directory, name), IGNORE_FILE_BYTES);
      if (data === null) throw new Error("too large");
      rules.push(...parseRules(LENIENT.decode(data), rel));
    } catch {
      failed.push(name);
    }
  }
  return [rules, failed];
}

/**
 * Tell whether a path exists, without following a link.
 *
 * @param path (string): the path.
 * @return (boolean): true when an entry, even a dangling link, is there.
 */
function lexists(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

/**
 * Tell whether a path is a directory, following a link, and false when it cannot be inspected.
 *
 * @param path (string): the path.
 * @return (boolean): true for a directory or a link to one.
 */
function isDir(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch {
    return false;
  }
}

/**
 * Read a file git reads, following a link, or null when it or its link target does not exist.
 *
 * @param path (string): the file path.
 * @param limit (number): the most bytes to read, 64 KiB unless given.
 * @return (string | null): the text; throws when it exists but cannot be read or is over the limit.
 */
function gitFile(path: string, limit: number = IGNORE_FILE_BYTES): string | null {
  let data: Uint8Array | null;
  try {
    data = readBounded(realpathSync(path), limit);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw err;
  }
  if (data === null) throw new Error("too large");
  return LENIENT.decode(data);
}

const GIT_FAILED = new Set([
  "the .git file",
  "the .git/commondir file",
  "the XDG git config file",
  "the ~/.gitconfig file",
  "the .git/config file",
  "the global excludes file",
  ".git/info/exclude",
]);

/**
 * Read a repository's global excludes file (core.excludesFile, else git's default) and info/exclude into rules.
 *
 * @param root (string): the repository root.
 * @return ([Rule[], string[], string[]]): the rules that could be read, the global ones first; the name of each
 * file git reads that could not be read, whose rules alone are dropped; and the path of each file the rules
 * depend on, whether it exists or not.
 */
function gitRules(root: string): [Rule[], string[], string[]] {
  const failed: string[] = [];
  const depends: string[] = [];
  let gitdir = join(root, ".git");
  if (!isDir(gitdir)) {
    depends.push(gitdir);
    try {
      gitdir = resolve(
        root,
        (gitFile(gitdir) ?? "")
          .trim()
          .replace(/^gitdir:/, "")
          .trim(),
      );
    } catch {
      failed.push("the .git file");
      gitdir = join(root, ".git");
    }
  }
  depends.push(join(gitdir, "commondir"));
  let common = gitdir;
  try {
    common = resolve(gitdir, (gitFile(join(gitdir, "commondir")) ?? ".").trim());
  } catch {
    failed.push("the .git/commondir file");
  }
  const home = homedir();
  const xdg = process.env.XDG_CONFIG_HOME || join(home, ".config");
  let excludes = join(xdg, "git", "ignore");
  const configs: [string, string][] = [
    [join(xdg, "git", "config"), "the XDG git config file"],
    [join(home, ".gitconfig"), "the ~/.gitconfig file"],
    [join(common, "config"), "the .git/config file"],
  ];
  for (const [config, name] of configs) {
    depends.push(config);
    let text: string;
    try {
      text = gitFile(config, GIT_CONFIG_BYTES) ?? "";
    } catch {
      failed.push(name);
      continue;
    }
    let section = "";
    for (const raw of text.split("\n")) {
      const line = raw.trim();
      if (line.startsWith("[")) section = line.slice(1, line.indexOf("]")).trim().toLowerCase();
      const eq = line.indexOf("=");
      if (section !== "core" || eq < 0 || line.slice(0, eq).trim().toLowerCase() !== "excludesfile") continue;
      let value = line.slice(eq + 1).trim();
      value = value.startsWith('"') ? value.slice(1).split('"')[0]! : value.split(/[#;]/)[0]!.trim();
      value = value.startsWith("~/") ? join(home, value.slice(2)) : value;
      excludes = value || excludes;
    }
  }
  const rules: Rule[] = [];
  const files: [string, string][] = [
    [excludes, "the global excludes file"],
    [join(common, "info", "exclude"), ".git/info/exclude"],
  ];
  for (const [path, name] of files) {
    depends.push(path);
    try {
      rules.push(...parseRules(gitFile(path) ?? "", ""));
    } catch {
      failed.push(name);
    }
  }
  return [rules, failed, depends];
}

/**
 * Read the ignore rules git applies to a folder from above it, up to its repository root and git's own files.
 *
 * @param folder (string): the folder.
 * @return ([string, Rule[], boolean, string[], string[]]): the folder's path relative to the repository root ("" outside a repository or at its root); the global excludes, info/exclude, and ancestor ignore file rules with bases relative to that root; whether the folder or a directory above it is ignored; the ignore files that could not be read; and the path of each file the rules depend on, whether it exists or not.
 */
export function outerRules(folder: string): [string, Rule[], boolean, string[], string[]] {
  const real = realTarget(resolve(folder));
  let root = real;
  while (!lexists(join(root, ".git"))) {
    if (dirname(root) === root) return ["", [], false, [], []];
    root = dirname(root);
  }
  const lead = real === root ? "" : relative(root, real).split(sep).join("/");
  const [rules, failed, depends] = gitRules(root);
  const parts = lead ? lead.split("/") : [];
  for (let depth = 0; depth < parts.length; depth++) {
    const directory = join(root, ...parts.slice(0, depth));
    for (const name of IGNORE_FILES) depends.push(join(directory, name));
  }
  let rel = "";
  for (const part of parts) {
    const directory = join(root, rel);
    const [found, bad] = ignoreRules(
      directory,
      rel,
      IGNORE_FILES.filter((name) => lexists(join(directory, name))),
    );
    rules.push(...found);
    failed.push(...bad.map((name) => (rel ? `${rel}/${name}` : name)));
    rel = rel ? `${rel}/${part}` : part;
    if (ignored(rules, rel, true)) return [lead, rules, true, failed, depends];
  }
  return [lead, rules, false, failed, depends];
}

export interface WalkOptions {
  languages: readonly string[] | null;
  patterns: string[];
  limits: CodeLimits;
  available: (language: string) => boolean;
  indexed?: ReadonlySet<string>;
}

/**
 * Read a wanted file that only resolves the edges of others into a walk, unless it is not readable source text.
 *
 * @param out (Walk): the walk.
 * @param path (string): the file path.
 * @param source (SourceFile): the file, without its text.
 * @param limits (CodeLimits): the bounds.
 * @param wanted (boolean): an earlier run indexed the file and its grammar is installed.
 * @return (void): nothing; throws ValidationError past the files or total_bytes limit, counted for these files alone.
 */
function addContext(out: Walk, path: string, source: SourceFile, limits: CodeLimits, wanted: boolean): void {
  if (!wanted) return;
  let data: Uint8Array | null;
  try {
    data = readBounded(path, limits.file_bytes);
    if (data === null || data.includes(0)) return;
    source.text = normalizeSourceText(UTF8.decode(data));
  } catch {
    return;
  }
  out.context++;
  out.context_bytes += data.length;
  for (const [name, count] of [
    ["files", out.context],
    ["total_bytes", out.context_bytes],
  ] as const) {
    if (count > limits[name]) {
      throw new ValidationError(
        `the indexed files of languages not selected exceed the ${name} limit of ${limits[name]}; ` +
          "index a narrower folder, add .selfgraphignore rules, or raise the limit",
      );
    }
  }
  out.files.push({ ...source, context: true });
}

/**
 * Count the bytes of a file read into a walk.
 *
 * @param out (Walk): the walk.
 * @param size (number): the file's bytes.
 * @param limits (CodeLimits): the bounds.
 * @return (void): nothing; throws ValidationError past the total_bytes limit.
 */
function addBytes(out: Walk, size: number, limits: CodeLimits): void {
  out.bytes += size;
  if (out.bytes > limits.total_bytes) {
    throw new ValidationError(
      `code index exceeds ${limits.total_bytes} bytes of source; index a narrower folder, ` +
        "add .selfgraphignore rules, or raise the total_bytes limit",
    );
  }
}

/**
 * Read a project file into the last root of a walk, as empty text when it cannot be read.
 *
 * @param out (Walk): the walk.
 * @param path (string): the file path.
 * @param sourceId (string): the source id the file would have.
 * @param child (string): the file's path relative to its root.
 * @param limits (CodeLimits): the bounds.
 * @param languages (readonly string[] | null): the languages, or null for all, that get a notice when nothing can be imported through the file.
 * @return (void): nothing; throws ValidationError past the total_bytes limit.
 */
function addConfig(
  out: Walk,
  path: string,
  sourceId: string,
  child: string,
  limits: CodeLimits,
  languages: readonly string[] | null,
): void {
  const name = basename(path);
  let data: Uint8Array | null = null;
  let text: string | null = null;
  try {
    data = readBounded(path, CONFIG_BYTES);
    text = data === null ? null : UTF8.decode(data).replace(/^\ufeff/, "");
  } catch {
    data = null;
  }
  addBytes(out, data?.length ?? 0, limits);
  out.configs.at(-1)![child] = text ?? "";
  const wanted = languages === null || CONFIG_FILES.get(name)?.some((reader) => languages.includes(reader));
  if (wanted && (text === null || !namesCode(name, text))) {
    out.notices.push({
      path: sourceId,
      line: null,
      code: "nested_project_file",
      message:
        `${name} cannot be read, is over ${CONFIG_BYTES} bytes, or names no package, so imports ` +
        "through it are not resolved",
    });
  }
}

/**
 * Read the files that the tsconfig.json files of a walk's last root extend, directly or through others.
 *
 * @param out (Walk): the walk.
 * @param root (string): the real root path.
 * @param plain (ReadonlySet<string>): the files the walk found and no rule ignores, relative to the root.
 * @param limits (CodeLimits): the bounds.
 * @return (void): nothing; throws ValidationError past the total_bytes limit.
 */
function addExtended(out: Walk, root: string, plain: ReadonlySet<string>, limits: CodeLimits): void {
  const configs = out.configs.at(-1)!;
  const pending = Object.keys(configs).filter((path) => /(?:ts|js)config\.json$/.test(path));
  for (const path of pending) {
    for (const target of extended(path, configs[path]!)) {
      if (!plain.has(target) || Object.hasOwn(configs, target)) continue;
      addConfig(out, join(root, target), "", target, limits, []);
      pending.push(target);
    }
  }
}

/**
 * Find and read the source files under each root, skipping what the ignore rules, bounds, and languages exclude.
 *
 * @param roots (string[]): the real root paths.
 * @param prefixes (string[]): the source id prefix of each root.
 * @param options (WalkOptions): the language ids to index (null for all), extra ignore patterns applied at each root after its ignore files, the bounds, a check that a language's grammar is installed, and the source ids an earlier run indexed; one of a language not selected is read as context, which the files and total_bytes limits count apart.
 * @return (Promise<Walk>): the files in path order, the skipped files with reasons, the notices, the ignored count, and each root's project files by path.
 */
export async function walk(roots: string[], prefixes: string[], options: WalkOptions): Promise<Walk> {
  const { languages, limits, available } = options;
  const out: Walk = {
    files: [],
    skipped: [],
    notices: [],
    rules: [],
    ignored: 0,
    entries: 0,
    bytes: 0,
    context: 0,
    context_bytes: 0,
    configs: [],
  };
  const skip = (path: string, reason: string, message: string) => out.skipped.push({ path, reason, message });
  const notice = (path: string, code: string, message: string) => out.notices.push({ path, line: null, code, message });
  let plain = new Set<string>();
  const visit = async (
    index: number,
    directory: string,
    rel: string,
    rules: Rule[],
    at: string,
    extra: Rule[],
  ): Promise<void> => {
    const prefix = prefixes[index]!;
    let names: string[];
    try {
      names = (await readdir(directory)).sort(comparePy);
    } catch {
      notice(prefix + rel, "unreadable_directory", "the directory cannot be read");
      return;
    }
    const [found, failed] = ignoreRules(directory, (at + rel).replace(/\/$/, ""), names);
    out.rules.push(...found);
    const local = [...rules.slice(0, rules.length - extra.length), ...found, ...extra];
    for (const name of failed) {
      const path = prefix + (rel ? `${rel}/` : "") + name;
      notice(path, "unreadable_ignore_file", "the ignore file cannot be read; its rules are not applied");
    }
    for (const name of names) {
      out.entries++;
      if (out.entries > limits.entries) {
        throw new ValidationError(
          `code index exceeds ${limits.entries} directory entries; index a narrower folder, ` +
            "add .selfgraphignore rules, or raise the entries limit",
        );
      }
      const path = join(directory, name);
      const child = rel ? `${rel}/${name}` : name;
      let info: Stats;
      try {
        info = await lstat(path);
      } catch {
        skip(prefix + child, "unreadable", "the entry cannot be inspected");
        continue;
      }
      const isDir = info.isDirectory();
      if (!rel && CONFIG_FILES.has(name) && info.isFile()) addConfig(out, path, name, name, limits, []);
      if (info.isSymbolicLink() || name.startsWith(".") || ignored(local, at + child, isDir)) {
        out.ignored++;
        continue;
      }
      if (isDir) {
        await visit(index, path, child, local, at, extra);
        continue;
      }
      if (!info.isFile()) continue;
      const sourceId = prefix + child;
      plain.add(child);
      if (rel && CONFIG_FILES.has(name)) addConfig(out, path, sourceId, child, limits, languages);
      const lang = languageFor(name);
      if (lang === null) {
        skip(sourceId, "unsupported", "no language is indexed for this file type");
        continue;
      }
      if (GENERATED.test(name)) {
        skip(sourceId, "generated", "minified, generated, or declaration file");
        continue;
      }
      if (languages !== null && !languages.includes(lang.id) && !languages.includes(lang.tables ?? "")) {
        skip(sourceId, "not_selected", `${lang.name} is not among the selected languages`);
        const wanted = options.indexed?.has(sourceId) === true && available(lang.id);
        const source = { root: index, path: child, source_id: sourceId, language: lang.id, text: "" };
        addContext(out, path, source, limits, wanted);
        continue;
      }
      if (lang.grammar === null) {
        skip(
          sourceId,
          "no_grammar",
          `${lang.name} is recognized but not parsed: no grammar is published at one version for both SDKs`,
        );
        continue;
      }
      if (!available(lang.id)) {
        skip(sourceId, "grammar_missing", `the ${lang.name} grammar is not installed`);
        continue;
      }
      if (out.files.length - out.context >= limits.files) {
        throw new ValidationError(
          `code index exceeds ${limits.files} source files; index a narrower folder, ` +
            "add .selfgraphignore rules, or raise the files limit",
        );
      }
      let data: Uint8Array | null;
      try {
        data = readBounded(path, limits.file_bytes);
      } catch {
        skip(sourceId, "unreadable", "the file cannot be read");
        continue;
      }
      if (data === null) {
        skip(sourceId, "too_large", `the file is larger than ${limits.file_bytes} bytes`);
        continue;
      }
      if (data.includes(0)) {
        skip(sourceId, "binary", "binary file");
        continue;
      }
      let text: string;
      try {
        text = normalizeSourceText(UTF8.decode(data));
      } catch {
        skip(sourceId, "not_utf8", "the file is not valid UTF-8 text");
        continue;
      }
      const line = conflictLine(text);
      if (line !== null) {
        skip(sourceId, "merge_conflict", `line ${line} starts a merge conflict; resolve it and index again`);
        continue;
      }
      addBytes(out, data.length, limits);
      out.files.push({ root: index, path: child, source_id: sourceId, language: lang.id, text });
    }
  };
  for (let index = 0; index < roots.length; index++) {
    plain = new Set();
    out.configs.push({});
    const [lead, outer, excluded, unread] = outerRules(roots[index]!);
    out.rules.push(...outer);
    const prefix = prefixes[index]!;
    for (const name of unread) {
      notice(
        GIT_FAILED.has(name) ? prefix.replace(/\/$/, "") : prefix + name,
        "unreadable_ignore_file",
        GIT_FAILED.has(name)
          ? `${name} cannot be read; its rules are not applied`
          : "the ignore file above this root cannot be read; its rules are not applied",
      );
    }
    if (excluded) {
      out.ignored++;
      notice(
        prefix.replace(/\/$/, ""),
        "ignored_root",
        "an ignore rule above this root excludes it; nothing under it is indexed",
      );
      continue;
    }
    const extra = parseRules(options.patterns.join("\n"), lead);
    await visit(index, roots[index]!, "", [...SKIPPED_RULES, ...outer, ...extra], lead ? `${lead}/` : "", extra);
    addExtended(out, roots[index]!, plain, limits);
  }
  headers(out.files, available);
  return out;
}

/**
 * Read a header as the language that claims it when its root holds that language's sources and it uses its syntax.
 *
 * @param files (SourceFile[]): the files found, whose language is changed in place.
 * @param available ((language: string) => boolean): reports whether a language's grammar is installed.
 * @return (void): nothing.
 */
function headers(files: SourceFile[], available: (language: string) => boolean): void {
  for (const lang of DATA.languages) {
    const rule = lang.headers;
    if (rule === undefined || !available(lang.id)) continue;
    const syntax = new RegExp(rule.syntax);
    const roots = new Set(files.filter((f) => f.language === lang.id).map((f) => f.root));
    for (const f of files) {
      const ext = f.path.slice(f.path.lastIndexOf(".")).toLowerCase();
      if (roots.has(f.root) && f.language === rule.from && rule.extensions.includes(ext) && syntax.test(f.text)) {
        f.language = lang.id;
      }
    }
  }
}
