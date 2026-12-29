import { Glob } from "../internal/glob.js";
import { cpLen, isPlainObject, pyStrip } from "../internal/py.js";
import { translate } from "./ignore.js";

const SCRIPT = ["typescript", "tsx", "javascript"];
export const CONFIG_FILES: ReadonlyMap<string, readonly string[]> = new Map([
  ["tsconfig.json", SCRIPT],
  ["jsconfig.json", SCRIPT],
  ["package.json", SCRIPT],
  ["pnpm-workspace.yaml", SCRIPT],
  ["go.mod", ["go"]],
  ["Cargo.toml", ["rust"]],
]);
const WS = "[ \\t\\n\\r\\f\\v]";
const TSCONFIGS = ["tsconfig.json", "jsconfig.json"];
const MODULE_LINE = new RegExp(`^${WS}*module${WS}+([^ \\t\\n\\r\\f\\v]+)`);
const MAX_PATTERNS = 500;
const MAX_PATTERN = 256;
const MAX_ENTRY = 256;
const OUTPUT =
  /^[._]?(?:dist|build|built|out|output|lib|es\d{0,4}|esm|esnext|mjs|module|cjs|commonjs|umd|bundle|compiled|release|types|typings)(?:[-_.].*)?$/;
const BUILT = /(?:\/index)?(?:\.d)?\.[cm]?[jt]sx?$/;
const MAX_EXTENDS = 32;
const BLANK = " \t\r";

type Find = (root: number, full: string) => string | null;
type Options = { base?: string | null; paths?: [Record<string, unknown>, string] };
type Workspace = [Glob[], Glob[]];

interface Package {
  root: number;
  dir: string;
  data: Record<string, unknown>;
  lib: string;
  scopes: string[] | null;
}

/**
 * Collapse "." and ".." segments of a slash-separated path.
 *
 * @param path (string): the path.
 * @return (string): the normalized path, "" for the root itself.
 */
export function norm(path: string): string {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === ".." && parts.length && parts[parts.length - 1] !== "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/");
}

/**
 * The directory part of a slash-separated path.
 *
 * @param path (string): the path.
 * @return (string): everything before the last slash, or "".
 */
export function dirname(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

/**
 * A path without its last extension.
 *
 * @param path (string): the path.
 * @return (string): the path without the extension of its last segment.
 */
export function stem(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || /^\.+$/.test(base.slice(0, dot))) return path;
  return path.slice(0, path.length - base.length + dot);
}

/**
 * Read the names a Cargo.toml gives its library crate and the file that is the crate's root.
 *
 * @param text (string): the Cargo.toml text.
 * @return ([string, string][]): (crate name as code writes it, root file) pairs, the package name first.
 */
function crates(text: string): [string, string][] {
  let section = "";
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    const head = new RegExp(`^${WS}*\\[([^\\]]*)\\]`).exec(line);
    const found = new RegExp(`^${WS}*(name|path)${WS}*=${WS}*"([^"]+)"`).exec(line);
    if (head) section = pyStrip(head[1]!);
    else if (found && (section === "package" || section === "lib")) {
      const key = `${section}.${found[1]}`;
      if (!values.has(key)) values.set(key, found[2]!);
    }
  }
  const lib = values.get("lib.path") ?? "src/lib.rs";
  const names = [values.get("package.name"), values.get("lib.name")].filter((n): n is string => !!n);
  return [...new Set(names)].map((name) => [name.replaceAll("-", "_"), lib]);
}

/**
 * Split text at the first or last occurrence of a separator.
 *
 * @param text (string): the text.
 * @param sep (string): the separator.
 * @param last (boolean): split at the last occurrence.
 * @return ([string, string, string]): the part before, the separator or "", and the part after.
 */
export function partition(text: string, sep: string, last = false): [string, string, string] {
  const at = last ? text.lastIndexOf(sep) : text.indexOf(sep);
  if (at < 0) return last ? ["", "", text] : [text, "", ""];
  return [text.slice(0, at), sep, text.slice(at + sep.length)];
}

/**
 * Parse a JSON file that may hold comments and trailing commas, as tsconfig.json does.
 *
 * @param text (string): the file text.
 * @return (unknown): the parsed value, or null.
 */
function parseJson(text: string): unknown {
  const out: string[] = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    if (text[i] === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out.push(text.slice(i, j + 1));
      i = j + 1;
    } else if (text.startsWith("//", i)) {
      i = text.indexOf("\n", i) < 0 ? n : text.indexOf("\n", i);
    } else if (text.startsWith("/*", i)) {
      i = text.indexOf("*/", i) < 0 ? n : text.indexOf("*/", i) + 2;
    } else {
      out.push(text[i]!);
      i += 1;
    }
  }
  try {
    return JSON.parse(out.join("").replace(new RegExp(`,(${WS}*[}\\]])`, "g"), "$1"));
  } catch {
    return null;
  }
}

/**
 * Join a folder and a name, where the root's folder is "".
 *
 * @param folder (string): the folder.
 * @param name (string): the name.
 * @return (string): the path.
 */
function join(folder: string, name: string): string {
  return folder ? `${folder}/${name}` : name;
}

/**
 * Parse a JSON file that should hold an object.
 *
 * @param text (string): the file text.
 * @return (Record<string, unknown>): the object, empty when the file holds anything else.
 */
function parseObject(text: string): Record<string, unknown> {
  const data = parseJson(text);
  return isPlainObject(data) ? data : {};
}

/**
 * Read an own field of an object.
 *
 * @param data (Record<string, unknown>): the object.
 * @param name (string): the field.
 * @return (unknown): its value, or undefined.
 */
function own(data: Record<string, unknown>, name: string): unknown {
  return Object.hasOwn(data, name) ? data[name] : undefined;
}

/**
 * Read the module path a go.mod declares.
 *
 * @param text (string): the go.mod text.
 * @return (string): the module path, or "" when it declares none.
 */
function modulePath(text: string): string {
  for (const line of text.split("\n")) {
    const found = MODULE_LINE.exec(line);
    if (found) return pyStrip(found[1]!, '"`');
  }
  return "";
}

/**
 * Tell whether a go.mod or Cargo.toml names something imports can go through, or is a workspace that need not.
 *
 * @param name (string): the file name.
 * @param text (string): the file text.
 * @return (boolean): true for a module path, a crate name, or a Cargo workspace, and for every other project file.
 */
export function namesCode(name: string, text: string): boolean {
  if (name === "go.mod") return modulePath(text) !== "";
  return name !== "Cargo.toml" || crates(text).length > 0 || /(?:^|\n)[ \t]*\[workspace\]/.test(text);
}

/**
 * Read one scalar of a YAML list: plain, or quoted without escapes.
 *
 * @param text (string): the text after the dash.
 * @return (string | null): the value, or null when it is anything else.
 */
function listed(text: string): string | null {
  const raw = pyStrip(text, BLANK);
  if (raw.startsWith("'") || raw.startsWith('"')) {
    const end = raw.indexOf(raw[0]!, 1);
    const rest = raw.slice(end + 1);
    const value = raw.slice(1, end);
    const plain = end > 0 && !value.includes("\\") && (!rest || /^[ \t\r]+#/.test(rest));
    return plain ? value : null;
  }
  const value = pyStrip(raw.replaceAll("\t", " ").split(" #", 1)[0]!, BLANK);
  if (!value || "#&|>%@`[]{},".includes(value[0]!)) return null;
  return value.startsWith("- ") || value.endsWith(":") || value.includes(": ") ? null : value;
}

/**
 * Read the packages list of a pnpm-workspace.yaml written one "- pattern" to a line.
 *
 * @param text (string): the file text.
 * @return (string[]): the patterns, empty when any part of the list is written another way.
 */
function pnpm(text: string): string[] {
  const out: string[] = [];
  let inside = false;
  for (const raw of text.split("\n")) {
    const line = pyStrip(raw, BLANK);
    if (!line || line.startsWith("#")) continue;
    if (!inside) {
      const [key, , rest] = partition(raw, ":");
      const value = pyStrip(rest, BLANK);
      inside = ["packages", '"packages"', "'packages'"].includes(key) && (!value || value.startsWith("#"));
    } else if (line.startsWith("- ") || line.startsWith("-\t")) {
      const value = listed(line.slice(1));
      if (value === null) return [];
      out.push(value);
    } else if (BLANK.includes(raw[0]!) || line === "-") return [];
    else break;
  }
  return out;
}

/**
 * Read the packages a package.json or pnpm-workspace.yaml names as matchers of package.json paths below it.
 *
 * @param name (string): the file name.
 * @param text (string): the file text.
 * @return (Workspace): the patterns that add packages and the ones that exclude them; both empty past the bounds on their number and length.
 */
function workspace(name: string, text: string): Workspace {
  let patterns: string[];
  if (name === "package.json") {
    let held = own(parseObject(text), "workspaces");
    if (isPlainObject(held)) held = own(held, "packages");
    patterns = Array.isArray(held) ? held.filter((p): p is string => typeof p === "string") : [];
  } else patterns = pnpm(text);
  if (patterns.length > MAX_PATTERNS || patterns.some((p) => cpLen(p) > MAX_PATTERN)) return [[], []];
  const keep: Glob[] = [];
  const drop: Glob[] = [];
  for (const pattern of patterns) {
    const out = pattern.startsWith("!");
    try {
      (out ? drop : keep).push(new Glob(translate(norm(`${out ? pattern.slice(1) : pattern}/package.json`))));
    } catch {
      return [[], []];
    }
  }
  return [keep, drop];
}

/**
 * The files inside the root that a tsconfig.json extends by a relative path.
 *
 * @param path (string): the file's path relative to the root.
 * @param text (string): the file text.
 * @return (string[]): their paths relative to the root, in the order they apply.
 */
export function extended(path: string, text: string): string[] {
  const held = own(parseObject(text), "extends");
  const out: string[] = [];
  for (const value of Array.isArray(held) ? held : [held]) {
    if (typeof value !== "string" || !(value.startsWith("./") || value.startsWith("../"))) continue;
    const full = norm(`${dirname(path)}/${value}`);
    if (!full.startsWith("..")) out.push(full.endsWith(".json") ? full : `${full}.json`);
  }
  return out;
}

/**
 * The paths an exports entry spells out, through any nesting of conditions and lists.
 *
 * @param value (unknown): the entry.
 * @param types (boolean): whether to list the paths under a "types" condition instead of the others.
 * @return (string[]): the paths, in document order.
 */
function literals(value: unknown, types: boolean): string[] {
  const out: string[] = [];
  const stack: [unknown, boolean][] = [[value, false]];
  while (stack.length) {
    const [held, typed] = stack.pop()!;
    if (isPlainObject(held)) {
      for (const [k, v] of Object.entries(held).reverse()) stack.push([v, typed || k === "types"]);
    } else if (Array.isArray(held)) {
      for (const v of [...held].reverse()) stack.push([v, typed]);
    } else if (typeof held === "string" && typed === types) out.push(held);
  }
  return out;
}

/**
 * Tell whether a "*" key of an exports mapping matches a path.
 *
 * @param exports (Record<string, unknown>): the mapping.
 * @param name (string): the path, such as "./button".
 * @return (boolean): true when one does.
 */
function covered(exports: Record<string, unknown>, name: string): boolean {
  return Object.keys(exports).some((key) => {
    const [head, star, tail] = partition(key, "*");
    return star !== "" && name.startsWith(head) && name.endsWith(tail);
  });
}

/**
 * The folders whose files a Go module serves: every one, or only its own when Go ignores it as test data.
 *
 * @param dir (string): the module's folder.
 * @return (string[] | null): the folders, or null for every one.
 */
function goScopes(dir: string): string[] | null {
  return dir.split("/").includes("testdata") ? [dir] : null;
}

/**
 * The files a path of a package stands for, or else the ones it may be built from: what follows its output folder, such
 * as dist or dist/esm, at the top of the package or in src, as a file or a folder's index.
 *
 * A folder that the import itself names is not an output folder, so its file is never taken for another's.
 *
 * @param path (string): the path, relative to the package.
 * @param rest (string): the path below the package that is imported, or "".
 * @param at ((paths: string[]) => string[]): the distinct indexed files some paths of the package stand for.
 * @return (string[]): the files, relative to the root.
 */
function sourceOf(path: string, rest: string, at: (paths: string[]) => string[]): string[] {
  const parts = cpLen(path) > MAX_ENTRY || norm(path).startsWith("..") ? [] : norm(path).split("/");
  let found = at([path]);
  while (!found.length && parts.length > 1 && OUTPUT.test(parts[0]!) && parts[0] !== rest.split("/", 1)[0]) {
    parts.shift();
    const tail = parts.join("/");
    const stem = tail.replace(BUILT, "");
    found = at([tail, `src/${tail}`]);
    if (!found.length) found = at([stem, `src/${stem}`]);
  }
  return found;
}

export class Projects {
  private readonly near = new Map<string, string | null>();
  private readonly options = new Map<string, Options>();
  private readonly entries = new Map<string, string[]>();
  private readonly names = new Map<string, Map<string, Package[]>>([
    ["package.json", new Map()],
    ["go.mod", new Map()],
    ["Cargo.toml", new Map()],
  ]);
  private readonly sizes = new Map<string, number[]>();

  constructor(private readonly configs: Record<string, string>[]) {
    configs.forEach((held, root) => {
      const spaces = new Map<string, Workspace>();
      for (const [path, text] of Object.entries(held)) {
        const name = path.slice(path.lastIndexOf("/") + 1);
        if (name === "package.json" || name === "pnpm-workspace.yaml") spaces.set(path, workspace(name, text));
      }
      for (const [path, text] of Object.entries(held)) {
        const dir = dirname(path);
        const name = path.slice(path.lastIndexOf("/") + 1);
        if (name === "package.json") {
          const data = parseObject(text);
          const scopes = dir ? this.scopes(path, spaces) : null;
          this.enter(name, own(data, "name"), { root, dir, data, lib: "", scopes });
        } else if (name === "go.mod") {
          this.enter(name, modulePath(text), { root, dir, data: {}, lib: "", scopes: goScopes(dir) });
        } else if (name === "Cargo.toml") {
          for (const [crate, lib] of crates(text)) this.enter(name, crate, { root, dir, data: {}, lib, scopes: null });
        }
      }
    });
    for (const [kind, held] of this.names) {
      this.sizes.set(
        kind,
        [...new Set([...held.keys()].map((name) => name.length))].sort((a, b) => b - a),
      );
    }
  }

  /**
   * Enter a package under the name its project file gives it.
   *
   * @param kind (string): the project file's name.
   * @param name (unknown): the package name; anything but a non-empty string is left out.
   * @param held (Package): the package.
   * @return (void): nothing.
   */
  private enter(kind: string, name: unknown, held: Package): void {
    if (typeof name !== "string" || !name) return;
    const names = this.names.get(kind)!;
    if (!names.has(name)) names.set(name, []);
    names.get(name)!.push(held);
  }

  /**
   * The folders whose workspace names a package.
   *
   * @param path (string): the package.json path relative to the root.
   * @param spaces (ReadonlyMap<string, Workspace>): each workspace file's patterns, by path.
   * @return (string[]): the folders, relative to the root.
   */
  private scopes(path: string, spaces: ReadonlyMap<string, Workspace>): string[] {
    const out: string[] = [];
    let base = dirname(path);
    while (base) {
      base = dirname(base);
      const rel = base ? path.slice(base.length + 1) : path;
      for (const name of ["package.json", "pnpm-workspace.yaml"]) {
        const [keep, drop] = spaces.get(join(base, name)) ?? [[], []];
        if (keep.some((g) => g.test(rel)) && !drop.some((g) => g.test(rel))) out.push(base);
      }
    }
    return out;
  }

  /**
   * The closest folder at or above one that holds a project file.
   *
   * @param root (number): the root's position.
   * @param folder (string): the folder, relative to the root.
   * @param names (readonly string[]): the project file names to look for.
   * @return (string | null): the folder that holds one, or null.
   */
  private nearest(root: number, folder: string, names: readonly string[]): string | null {
    const key = (dir: string) => `${root}\0${names[0]}\0${dir}`;
    const trail: string[] = [];
    let here: string | null = folder;
    while (here !== null && !this.near.has(key(here))) {
      trail.push(here);
      const dir: string = here;
      if (names.some((name) => Object.hasOwn(this.configs[root]!, join(dir, name)))) break;
      here = dir ? dirname(dir) : null;
    }
    const found = here !== null && this.near.has(key(here)) ? this.near.get(key(here))! : here;
    for (const step of trail) this.near.set(key(step), found);
    return found;
  }

  /**
   * The paths a module name maps to through one kind of project file.
   *
   * @param kind (string): "tsconfig", "package.json", "go.mod", or "Cargo.toml".
   * @param root (number): the importing file's root.
   * @param folder (string): the importing file's folder, relative to its root.
   * @param text (string): the module name.
   * @param sep (string): the language's module separator.
   * @param find (Find): the indexed file a path in a root stands for, or null.
   * @return ([number, string][]): (root index, path) pairs to try.
   */
  candidates(kind: string, root: number, folder: string, text: string, sep: string, find: Find): [number, string][] {
    if (kind === "tsconfig") return this.aliases(root, folder, text).map((path) => [root, path]);
    const out: [number, string][] = [];
    for (const [held, rest] of this.named(kind, root, folder, text, sep)) {
      if (kind === "package.json") {
        for (const path of this.entry(held, rest, find)) out.push([held.root, path]);
      } else if (kind === "go.mod") {
        const full = norm(`${held.dir}/${rest}`);
        if (find(held.root, full) !== null && this.nearest(held.root, full, ["go.mod"]) === held.dir) {
          out.push([held.root, full]);
        }
      } else {
        const inner = rest ? `${dirname(held.lib)}/${rest.replaceAll("::", "/")}` : stem(held.lib);
        out.push([held.root, norm(`${held.dir}/${inner}`)]);
      }
    }
    return out;
  }

  /**
   * The packages whose name starts a module name, the longest name first. A file's own package wins over others of its
   * name, and a name that several other packages share stands for none.
   *
   * @param kind (string): the project file's name.
   * @param root (number): the importing file's root.
   * @param folder (string): the importing file's folder.
   * @param text (string): the module name.
   * @param sep (string): the module separator.
   * @return ([Package, string][]): each package with the rest of the module name.
   */
  private named(kind: string, root: number, folder: string, text: string, sep: string): [Package, string][] {
    const out: [Package, string][] = [];
    const near = this.nearest(root, folder, [kind]);
    for (const size of this.sizes.get(kind)!) {
      if (text.length < size || !["", sep].includes(text.slice(size, size + sep.length))) continue;
      const held = this.names.get(kind)!.get(text.slice(0, size)) ?? [];
      let seen = held.filter((p) => p.root === root && p.dir === near);
      if (!seen.length) {
        seen = held.filter(
          (p) => p.scopes === null || p.scopes.some((s) => p.root !== root || !s || `${folder}/`.startsWith(`${s}/`)),
        );
      }
      if (seen.some((p) => p.root !== seen[0]!.root || p.dir !== seen[0]!.dir)) break;
      if (seen.length) out.push([seen[0]!, text.slice(size + sep.length)]);
    }
    return out;
  }

  /**
   * The paths a module name maps to through paths and baseUrl of the nearest tsconfig.json or jsconfig.json.
   *
   * @param root (number): the root's position.
   * @param folder (string): the importing file's folder.
   * @param text (string): the module name.
   * @return (string[]): the paths, relative to the root.
   */
  private aliases(root: number, folder: string, text: string): string[] {
    const near = this.nearest(root, folder, TSCONFIGS);
    if (near === null) return [];
    const held = TSCONFIGS.map((name) => join(near, name)).find((path) => Object.hasOwn(this.configs[root]!, path))!;
    const { base = null, paths: [paths, where] = [{}, ""] } = this.optionsOf(root, held, 0);
    const out: string[] = [];
    for (const [pattern, targets] of Object.entries(paths)) {
      const [head, star, tail] = partition(pattern, "*");
      if (text !== pattern && !(star && text.startsWith(head) && text.endsWith(tail))) continue;
      const middle = star ? text.slice(head.length, text.length - tail.length) : "";
      for (const target of Array.isArray(targets) ? targets : []) {
        if (typeof target !== "string") continue;
        const [front, mark, back] = partition(target, "*");
        out.push(norm(`${base ?? where}/${front}${mark && middle}${back}`));
      }
    }
    return base === null ? out : [...out, norm(`${base}/${text}`)];
  }

  /**
   * The module options of a tsconfig.json, over the ones it takes from the files it extends, the last one winning.
   *
   * An option a file states wins also when it is empty, and null takes back what an earlier file stated.
   *
   * @param root (number): the root's position.
   * @param path (string): the file, relative to the root.
   * @param depth (number): how many files extend it on the way here.
   * @return (Options): of the stated options, base, the baseUrl folder or null, and paths, the paths and the folder of the file that states them.
   */
  private optionsOf(root: number, path: string, depth: number): Options {
    const key = `${root}\0${path}`;
    const known = this.options.get(key);
    if (known !== undefined) return known;
    const folder = dirname(path);
    this.options.set(key, {});
    const text = this.configs[root]![path]!;
    const out: Options = {};
    for (const target of depth < MAX_EXTENDS ? extended(path, text) : []) {
      if (Object.hasOwn(this.configs[root]!, target)) Object.assign(out, this.optionsOf(root, target, depth + 1));
    }
    const options = own(parseObject(text), "compilerOptions");
    if (isPlainObject(options)) {
      const [url, paths] = [own(options, "baseUrl"), own(options, "paths")];
      if (url === null || typeof url === "string") out.base = url === null ? null : norm(`${folder}/${url}`);
      if (paths === null || isPlainObject(paths)) out.paths = [paths ?? {}, folder];
    }
    this.options.set(key, out);
    return out;
  }

  /**
   * The file a package, or a path below it, stands for: the one its package.json names, or, when that is a built file
   * outside the index, the one source file of the same name.
   *
   * @param held (Package): the package.
   * @param rest (string): the path below the package, or "".
   * @param find (Find): the indexed file a path in a root stands for, or null.
   * @return (string[]): the paths to try, relative to the package's root.
   */
  private entry(held: Package, rest: string, find: Find): string[] {
    const key = `${held.root}\0${held.dir}\0${rest}`;
    if (!this.entries.has(key)) this.entries.set(key, this.resolveEntry(held, rest, find));
    return this.entries.get(key)!;
  }

  /**
   * Compute what entry returns.
   *
   * @param held (Package): the package.
   * @param rest (string): the path below the package, or "".
   * @param find (Find): the indexed file a path in a root stands for, or null.
   * @return (string[]): the paths to try, relative to the package's root.
   */
  private resolveEntry(held: Package, rest: string, find: Find): string[] {
    const at = (paths: string[]) => {
      const files = paths.map((path) => find(held.root, norm(`${held.dir}/${path}`)));
      return [...new Set(files.filter((path) => path !== null))];
    };
    const or = (first: string, second: string) => {
      const found = at([first]);
      return found.length ? found : at([second]);
    };
    const written = own(held.data, "exports");
    const split = isPlainObject(written) && Object.keys(written).some((key) => key.startsWith("."));
    const exports: Record<string, unknown> = split ? written : written == null ? {} : { ".": written };
    const name = rest ? `./${rest}` : ".";
    if (rest && !Object.hasOwn(exports, name)) {
      return covered(exports, name) ? [] : or(rest, `src/${rest}`);
    }
    const target = own(exports, name);
    const shown = [literals(target, false), literals(target, true)];
    if (Object.hasOwn(exports, name) && !shown.flat().length) return [];
    const field = (key: string) => (rest ? [] : [own(held.data, key)]);
    const groups = [field("source"), ...shown, field("module"), field("main")];
    const named = groups.map((group) => group.filter((p): p is string => typeof p === "string" && p !== ""));
    for (const group of named) {
      const found = new Set(group.flatMap((path) => sourceOf(path, rest, at)));
      if (found.size) return found.size === 1 ? [...found] : [];
    }
    return rest || named.some((group) => group.length) ? [] : or("index", "src/index");
  }
}
