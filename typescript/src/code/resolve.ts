import { basename, normalize } from "node:path";
import { comparePy, cpLen, isPlainObject, PY_WS_CLASS, pyStrip } from "../internal/py.js";
import type { CodeNotice } from "../models.js";
import { type ModuleSpec, type ResolveSpec, tables } from "./languages.js";
import type { Binding, Declaration, FileModel, ModuleRef, ProjectModel, Request, ResolvedEdge } from "./model.js";

export const CONFIG_FILES = ["tsconfig.json", "jsconfig.json", "package.json", "go.mod", "Cargo.toml"] as const;
const TYPE_KINDS = new Set(["class", "struct", "interface", "enum", "type"]);
const FUNC_KINDS = new Set(["function", "method"]);
const DEPTH = 6;
export const PLACES: Record<string, string> = { root: "", lib: "lib", src: "src" };
const WS = "[ \\t\\n\\r\\f\\v]";
const IDENT = /^[$@#]?[A-Za-z_][A-Za-z0-9_$]*$/;
const TYPE = /^\\?[A-Za-z_$][A-Za-z0-9_$]*(?:(?:\.|::|\\)[A-Za-z_$][A-Za-z0-9_$]*)*$/;
const WRAPPERS = new RegExp(
  `^(?:typing\\.)?(?:Optional|Final|ClassVar|Box|Rc|Arc|RefCell|Option|Promise)${WS}*[[<]([\\s\\S]*)[\\]>]$`,
);
const ELEMS = new RegExp(
  "^(?:typing\\.)?(?:list|List|Sequence|Iterable|Iterator|set|Set|frozenset|Array|ReadonlyArray|Vec|" +
    `ArrayList|IEnumerable|IList|MutableList|Collection)${WS}*[[<]([\\s\\S]*)[\\]>]$`,
);
const SPACES = new RegExp(`${WS}+`, "g");
const TRAILING = new RegExp(`[${PY_WS_CLASS}]+$`, "u");
const NULLS = new Set(["None", "null", "undefined", "nil"]);
const SLOT = /^\{\w+\}$/;
const NEW = new RegExp(`^new${WS}`);
const CLASS = new RegExp(
  `^(?:typeof${WS}+([A-Za-z0-9_$.]+)|(?:typing\\.)?(?:type|Type)${WS}*\\[${WS}*([A-Za-z0-9_$.]+)${WS}*\\])$`,
);
const TUPLE = new RegExp(`^(?:typing\\.)?(?:tuple|Tuple)${WS}*\\[([\\s\\S]*)\\]$`);
const MEMBER = new RegExp(`^(?:readonly${WS}+)?([A-Za-z_$][A-Za-z0-9_$]*)\\??${WS}*:([\\s\\S]*)$`);
const CALLABLE = new RegExp(
  `^(?:typing\\.|collections\\.abc\\.)?Callable${WS}*\\[${WS}*\\[([\\s\\S]*)\\]${WS}*,[\\s\\S]*\\]$`,
);
const REFERENCE = new RegExp(`^([A-Za-z_$][A-Za-z0-9_$.]*)${WS}*(?:<([\\s\\S]*)>)?$`);
const NEW_TYPE = new RegExp(`^(?:abstract${WS}+)?new${WS}+`);
const ARROW = "\x01\x02";
const LIFETIME = new RegExp(`^'\\w+${WS}+`);
const LEAD_PATH = new RegExp(`^\\w+${WS}*::`);
const UNBOUNDED = 1 << 30;
const VARIADIC = new RegExp(`^(?:@[^ \\t\\n\\r\\f\\v]+${WS}+)*(?:vararg|params)${WS}`);
const RECEIVER = new RegExp(`^\\(${WS}*(?:\\[[^\\]]*\\]${WS}*)*this${WS}`);
const MODIFIERS = new RegExp(
  `@[\\w.]+(?:\\([^()]*\\))?|\\[[^\\]]*\\]|\\b(?:final|vararg|params|this|ref|out|in|implicit)${WS}`,
  "g",
);
const LAST_WORD = new RegExp(`[\\w$]+${WS}*$`);
const INDEXED = /^[\w$.]+\[[^[\]]*\]\??\.([A-Za-z_$][\w$]*)$/;

type Mod = [File, string, File[]];
type Held = [File, Binding[]];
type Value =
  | ["sym", Sym]
  | ["mod", Mod]
  | ["var", Held]
  | ["obj", Sym]
  | ["elems", Sym]
  | ["type", Sym]
  | ["super", Sym]
  | ["shape", Sym];
type Names = Map<string, [string, File, number, Names] | null>;
type Found = ["sym", Sym, string] | ["mod", Mod, string] | ["var", Held, string];
type Entry = ["sym", Sym] | ["import", Binding] | ["var", Binding] | ["using", Binding] | ["bound", Binding];

/**
 * Split on a one-character separator that is not nested in brackets.
 *
 * @param text (string): the text.
 * @param sep (string): the separator.
 * @return (string[]): the stripped parts.
 */
function splitTop(text: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if ("[<({".includes(ch)) depth += 1;
    else if ("]>)}".includes(ch)) depth -= 1;
    else if (ch === sep && depth === 0) {
      parts.push(pyStrip(text.slice(start, i)));
      start = i + 1;
    }
  }
  parts.push(pyStrip(text.slice(start)));
  return parts;
}

/**
 * Drop a prefix when the text starts with it.
 *
 * @param text (string): the text.
 * @param prefix (string): the prefix.
 * @return (string): the text without it.
 */
function dropPrefix(text: string, prefix: string): string {
  return text.startsWith(prefix) ? text.slice(prefix.length) : text;
}

/**
 * Reduce a written type to the class it names: "type:Name", or "elems:Name" for a collection of it.
 *
 * @param text (string): the type as written, with an optional leading ":" or "->".
 * @return (string): the descriptor, "class:Name" for the class object itself, or "" when the text names no single
 *   type.
 */
export function cleanType(text: string): string {
  let t = pyStrip(text);
  for (let round = 0; round < 8; round++) {
    const before = t;
    t = pyStrip(dropPrefix(pyStrip(pyStrip(dropPrefix(dropPrefix(t, "->"), ":")), "&*?! "), "mut "));
    t = pyStrip(dropPrefix(dropPrefix(t, "impl "), "dyn ").replace(LIFETIME, ""));
    if (t.length >= 2 && `"'`.includes(t[0]!) && t[t.length - 1] === t[0]) t = t.slice(1, -1);
    const parts = splitTop(t, "|").filter((p) => !NULLS.has(p));
    t = parts.length === 1 ? parts[0]! : t;
    const found = WRAPPERS.exec(t);
    t = found ? pyStrip(found[1]!) : t;
    if (t === before) break;
  }
  const named = CLASS.exec(t);
  if (named) return `class:${named[1] ?? named[2]}`;
  let kind = "type";
  const found = ELEMS.exec(t);
  if (found) {
    kind = "elems";
    t = splitTop(found[1]!, ",")[0]!;
  } else if (t.endsWith("[]") || t.startsWith("[]")) {
    kind = "elems";
    t = pyStrip(t, "[]");
  }
  if (t.length >= 2 && `"'`.includes(t[0]!) && t[t.length - 1] === t[0]) t = t.slice(1, -1);
  for (;;) {
    const stripped = t.replace(/<[^<>]*>|\[[^[\]]*\]/g, "");
    if (stripped === t) break;
    t = stripped;
  }
  t = pyStrip(t, "&* ");
  if (!TYPE.test(t) || ["var", "auto", "dynamic", "_", "Final", "typing.Final", "ClassVar"].includes(t)) return "";
  return `${kind}:${t}`;
}

/**
 * Find the bracket that closes the one at an index.
 *
 * @param text (string): the text, with arrows hidden.
 * @param start (number): the index of the opening bracket.
 * @return (number): the index of the closing bracket, or -1.
 */
function closeOf(text: string, start: number): number {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    depth += "[<({".includes(text[i]!) ? 1 : "]>)}".includes(text[i]!) ? -1 : 0;
    if (depth === 0) return i;
  }
  return -1;
}

/**
 * Split a written parameter or type parameter list into names, types or bounds, markers, and defaults.
 *
 * @param text (string): the list, with or without its parentheses or angle brackets.
 * @param sep (string): ":" for parameters, " extends " for type parameters.
 * @return ([string, string, string, string][]): each name, type, marker ("?" optional, "..." rest), and default.
 */
function paramsOf(text: string, sep = ":"): [string, string, string, string][] {
  let inner = pyStrip(text).replaceAll("=>", ARROW);
  inner = inner && "(<".includes(inner[0]!) && closeOf(inner, 0) === inner.length - 1 ? inner.slice(1, -1) : inner;
  const out: [string, string, string, string][] = [];
  for (const part of splitTop(inner, ",")) {
    const head = splitTop(part, "=").map((p) => p.replaceAll(ARROW, "=>"));
    const [rawName, , kind] = partition(head[0]!, sep);
    const name = pyStrip(rawName);
    const mark =
      name.startsWith("...") || name.startsWith("*") ? "..." : name.endsWith("?") || head.length > 1 ? "?" : "";
    if (part && name !== "/" && name !== "this") {
      out.push([pyStrip(name, ".*?"), pyStrip(kind), mark, head.length > 1 ? head[1]! : ""]);
    }
  }
  return out;
}

/**
 * The parameters of a written function type, such as "(c: Context) => R" or "Callable[[Context], R]".
 *
 * @param text (string): the type.
 * @return ([string, string, string, string][] | null): the parameters, or null when it is not a function type.
 */
function signatureOf(text: string): [string, string, string, string][] | null {
  const found = CALLABLE.exec(text);
  if (found)
    return splitTop(found[1]!, ",")
      .filter((p) => p)
      .map((p) => ["", p, "", ""]);
  let t = text.replaceAll("=>", ARROW).replace(NEW_TYPE, "");
  if (t.startsWith("<")) t = pyStrip(t.slice(closeOf(t, 0) + 1));
  const close = t.startsWith("(") ? closeOf(t, 0) : -1;
  if (close < 0 || !pyStrip(t.slice(close + 1)).startsWith(ARROW)) return null;
  return paramsOf(t.slice(0, close + 1).replaceAll(ARROW, "=>"));
}

/**
 * Read the fields an object or tuple type spells out: each property's or position's type descriptor.
 *
 * @param text (string): the type as written, with an optional leading ":" or "->".
 * @return ([string, string][]): (property name or position, descriptor) pairs for the fields that name a type.
 */
export function shapeType(text: string): [string, string][] {
  let t = pyStrip(dropPrefix(dropPrefix(pyStrip(text), "->"), ":"));
  let parts = splitTop(t, "|").filter((p) => !NULLS.has(p));
  const wrapped = parts.length === 1 ? WRAPPERS.exec(parts[0]!) : null;
  if (wrapped) parts = splitTop(pyStrip(wrapped[1]!), "|").filter((p) => !NULLS.has(p));
  if (parts.length !== 1) return [];
  t = parts[0]!;
  const found = TUPLE.exec(t);
  if (closeOf(t.replaceAll("=>", ARROW), found ? t.indexOf("[") : 0) !== t.length - 1) return [];
  let pairs: [string, string][];
  if (found || (t.startsWith("[") && t.endsWith("]"))) {
    const items = splitTop(found ? found[1]! : t.slice(1, -1), ",");
    pairs = items.includes("...") ? [] : items.map((item, i) => [String(i), item]);
  } else if (t.startsWith("{") && t.endsWith("}")) {
    const pieces = splitTop(t.slice(1, -1).replaceAll("=>", ARROW), ";").flatMap((member) => splitTop(member, ","));
    pairs = pieces
      .map((p) => MEMBER.exec(p))
      .filter((m) => m !== null)
      .map((m) => [m[1]!, m[2]!.replaceAll(ARROW, "=>")]);
  } else {
    return [];
  }
  return pairs.map(([key, kind]): [string, string] => [key, cleanType(kind)]).filter(([, desc]) => desc);
}

/**
 * Collapse "." and ".." segments of a slash-separated path.
 *
 * @param path (string): the path.
 * @return (string): the normalized path, "" for the root itself.
 */
function norm(path: string): string {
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
function stem(path: string): string {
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
function partition(text: string, sep: string, last = false): [string, string, string] {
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
 * Count the arguments a written parameter list accepts: the fewest and the most, a variadic one unbounded.
 *
 * @param text (string): the parameter list, with its parentheses.
 * @return ([number, number]): the fewest and the most arguments.
 */
function counts(text: string): [number, number] {
  let inner = pyStrip(text).replaceAll("->", ARROW).replaceAll("=>", ARROW);
  inner = inner.startsWith("(") && inner.endsWith(")") ? inner.slice(1, -1) : inner;
  let low = 0;
  let high = 0;
  for (const part of splitTop(inner, ",").filter((p) => p)) {
    if (part.includes("...") || part.endsWith("*") || VARIADIC.test(part)) high = UNBOUNDED;
    else {
      high += high < UNBOUNDED ? 1 : 0;
      low += splitTop(part, "=").length === 1 ? 1 : 0;
    }
  }
  return [low, high];
}

/**
 * Count the type arguments or parameters written after the first occurrence of a type's name.
 *
 * @param text (string): the text, such as a declaration's first line or a base as written.
 * @param name (string): the type's name.
 * @return (number): the count, 0 when the name is not generic there.
 */
function typeArgs(text: string, name: string): number {
  const found = new RegExp(`(?<![\\w$])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w$])${WS}*`).exec(text);
  const rest = found !== null ? text.slice(found.index + found[0].length) : "";
  const close = rest.startsWith("<") ? closeOf(rest, 0) : -1;
  return close > 0 ? splitTop(rest.slice(1, close), ",").length : 0;
}

/**
 * Whether a written parameter list opens with a receiver parameter, as a C# extension method's "this" does.
 *
 * @param text (string): the parameter list, with its parentheses.
 * @return (boolean): true when its first parameter is marked "this".
 */
function extendsThis(text: string): boolean {
  return RECEIVER.test(pyStrip(text));
}

/**
 * The parameter types a declaration's first parameter list writes, without names, defaults, or modifiers.
 *
 * @param sym (Sym): the declaration.
 * @return (string): the types, joined with commas.
 */
function paramTypes(sym: Sym): string {
  let inner = pyStrip(sym.sigs[0]?.value ?? "")
    .replaceAll("->", ARROW)
    .replaceAll("=>", ARROW);
  inner = inner.startsWith("(") && inner.endsWith(")") ? inner.slice(1, -1) : inner;
  return splitTop(inner, ",")
    .filter((p) => p)
    .map((p) => paramType(p).replace(SPACES, ""))
    .join(",");
}

/**
 * The type one written parameter declares, without its name, default, annotations, or modifiers.
 *
 * @param part (string): the parameter as written.
 * @return (string): the type.
 */
function paramType(part: string): string {
  const head = splitTop(part, "=")[0]!.replace(MODIFIERS, " ");
  const named = splitTop(head, ":");
  return pyStrip(named.length > 1 ? named[1]! : head.replace(LAST_WORD, ""));
}

/**
 * Report whether a client call can reach an endpoint: the methods agree and each path segment matches the template's
 * literal segment or fills its "{name}" parameter.
 *
 * @param request (Request): the client call, whose method is "" when unknown.
 * @param method (string): the endpoint's method, or "ANY".
 * @param template (string[]): the endpoint's path segments.
 * @return (boolean): true when the call matches the endpoint.
 */
function fits(request: Request, method: string, template: string[]): boolean {
  const segs = request.path.split("/");
  if ((request.method && method !== request.method && method !== "ANY") || segs.length !== template.length)
    return false;
  return template.every((t, i) => t === segs[i] || (segs[i] !== "" && SLOT.test(t)));
}

/**
 * Pick the best settled of the ways a caller's client calls reached one endpoint.
 *
 * @param kinds (Set<string>): the resolution kinds, at least one.
 * @return (string): the kind to record.
 */
function strongest(kinds: Set<string>): string {
  return ["route", "host", "method", "name"].find((kind) => kinds.has(kind))!;
}

/**
 * Write a qualified name with dots between its segments.
 *
 * @param name (string): the name, with ".", "::", or a backslash between segments.
 * @return (string): the dotted name.
 */
function dotted(name: string): string {
  return name.split("::").join(".").split("\\").join(".");
}

/**
 * Make a declaration a member of a type, marking the name ambiguous when another file already defines it there.
 *
 * @param cls (Sym): the type.
 * @param sym (Sym): the member.
 * @return (void): nothing.
 */
function joinMember(cls: Sym, sym: Sym): void {
  const held = cls.members.get(sym.name);
  if (held !== undefined && (held.file !== sym.file || cls.clashes.has(sym.name)))
    cls.clashes.set(sym.name, [...(cls.clashes.get(sym.name) ?? [held]), sym]);
  cls.members.set(sym.name, sym);
  cls.overloads.set(sym.name, [...(cls.overloads.get(sym.name) ?? []), sym]);
}

/**
 * The declaration a scope binds under a name: the type in a type position, else the value, so a function or
 * constant wins over an interface or type alias of the same name.
 *
 * @param entries (Entry[]): what the scope binds under the name.
 * @param types (boolean): whether the name is in a type position.
 * @return (Sym | null): the declaration, or null when there is none or a value position finds only a type beside a
 *   variable or an import of the same name.
 */
function pick(entries: Entry[], types: boolean): Sym | null {
  const syms = entries.filter((entry) => entry[0] === "sym").map(([, value]) => value as Sym);
  const wanted = syms.find((sym) =>
    types ? TYPE_KINDS.has(sym.kind) : sym.kind !== "interface" && sym.kind !== "type",
  );
  if (wanted !== undefined) return wanted;
  return syms.length && (types || entries.every(([kind]) => kind === "sym")) ? syms[0]! : null;
}

class Sym {
  readonly id: string;
  readonly kind: string;
  readonly name: string;
  parent: Sym | null = null;
  owner: Sym | null = null;
  readonly members = new Map<string, Sym>();
  readonly overloads = new Map<string, Sym[]>();
  readonly clashes = new Map<string, Sym[]>();
  readonly fields = new Map<string, [File, Binding][]>();
  readonly bases: [File, Binding][] = [];
  returns = "";
  readonly results: Binding[] = [];
  readonly sigs: Binding[] = [];
  alias: Binding | null = null;
  readonly shape = new Map<string, string>();
  readonly mixed = new Map<string, Sym>();
  home: Scope | null = null;
  key = "";
  local = false;

  constructor(
    readonly file: File,
    readonly decl: Declaration,
  ) {
    this.id = decl.id;
    this.kind = decl.kind;
    this.name = decl.name;
  }
}

class Scope {
  parent: Scope | null = null;
  decl: Sym | null = null;
  readonly names = new Map<string, Entry[]>();
  readonly stars: Binding[] = [];

  constructor(
    readonly start: number,
    readonly end: number,
  ) {}
}

class File {
  readonly sid: string;
  readonly root: number;
  readonly path: string;
  readonly dir: string;
  readonly r: ResolveSpec;
  readonly m: ModuleSpec;
  readonly split: RegExp;
  readonly selfs: string[];
  readonly supers: string[];
  readonly syms: Sym[];
  readonly order: Sym[];
  readonly starts: number[];
  readonly arities: Map<string, number>;
  readonly narrows: Binding[] = [];
  readonly typing: Binding[] = [];
  readonly spaces = new Map<string, Sym>();
  readonly exports = new Map<string, Sym[]>();
  readonly scopes: Scope[];
  readonly scopeStarts: number[];
  readonly comprehensions: Set<string>;
  readonly top: Scope;

  constructor(readonly model: FileModel) {
    const source = model.source;
    this.sid = source.source_id;
    this.root = source.root;
    this.path = source.path;
    this.dir = dirname(source.path);
    this.r = tables(source.language).resolve ?? {};
    this.m = this.r.modules ?? {};
    this.split = new RegExp(this.r.split ?? "\\.");
    this.selfs = this.r.self ?? [];
    this.supers = this.r.super ?? [];
    this.syms = model.declarations.map((decl) => new Sym(this, decl));
    for (const sym of this.syms) {
      if (sym.decl.exported) this.exports.set(sym.name, [...(this.exports.get(sym.name) ?? []), sym]);
    }
    this.order = [...this.syms].sort(
      (a, b) => a.decl.span.start - b.decl.span.start || b.decl.span.end - a.decl.span.end,
    );
    this.starts = this.order.map((s) => s.decl.span.start);
    this.arities = new Map(model.calls.map((c) => [`${c.span.start}\0${c.callee}`, c.args]));
    const whole = cpLen(source.text.replace(TRAILING, ""));
    const spans = new Map<string, [number, number]>([["0", [0, cpLen(source.text) + 1]]]);
    for (const [a, b] of model.scopes) if (a > 0 || b < whole) spans.set(`${a}:${b}`, [a, b]);
    this.scopes = [...spans.values()].sort((x, y) => x[0] - y[0] || y[1] - x[1]).map(([a, b]) => new Scope(a, b));
    this.scopeStarts = this.scopes.map((s) => s.start);
    this.comprehensions = new Set((model.comprehensions ?? []).map(([a, b]) => `${a}:${b}`));
    const stack: Scope[] = [];
    for (const scope of this.scopes) {
      while (stack.length && stack[stack.length - 1]!.end < scope.end) stack.pop();
      scope.parent = stack.length ? stack[stack.length - 1]! : null;
      stack.push(scope);
    }
    this.top = this.scopes[0]!;
  }

  /**
   * Slice the file text by code point offsets.
   *
   * @param start (number): the first code point.
   * @param end (number): the code point after the last.
   * @return (string): the text between them.
   */
  slice(start: number, end: number): string {
    const text = this.model.source.text;
    return cpLen(text) === text.length ? text.slice(start, end) : Array.from(text).slice(start, end).join("");
  }
}

/**
 * The innermost of nested spans that holds an offset.
 *
 * @param starts (number[]): the span starts, sorted.
 * @param items (T[]): the spans, in the same order.
 * @param offset (number): the offset.
 * @param up ((item: T) => [number, T | null]): returns a span's end and its enclosing span.
 * @return (T | null): the span, or null.
 */
function innermost<T>(starts: number[], items: T[], offset: number, up: (item: T) => [number, T | null]): T | null {
  let lo = 0;
  let hi = starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid]! <= offset) lo = mid + 1;
    else hi = mid;
  }
  let current: T | null = lo > 0 ? (items[lo - 1] as T) : null;
  while (current !== null) {
    const [end, parent] = up(current);
    if (offset < end) return current;
    current = parent;
  }
  return null;
}

/**
 * Report whether two resolved values are the same, the way the Python port compares its tuples.
 *
 * @param a (Value): one value.
 * @param b (Value): the other.
 * @return (boolean): true when they hold the same thing.
 */
function same(a: Value, b: Value): boolean {
  if (a[0] !== b[0]) return false;
  if (a[0] === "mod") {
    const [x, y] = [a[1], b[1] as Mod];
    return x[0] === y[0] && x[1] === y[1] && x[2].length === y[2].length && x[2].every((f, i) => f === y[2][i]);
  }
  if (a[0] === "var") {
    const [x, y] = [a[1], b[1] as Held];
    return x[0] === y[0] && x[1].length === y[1].length && x[1].every((v, i) => v === y[1][i]);
  }
  return a[1] === b[1];
}

class Resolver {
  readonly roots: string[];
  readonly configs: Record<string, string>[];
  readonly files: File[];
  readonly byPath = new Map<string, File>();
  readonly cache = new Map<string, unknown>();
  readonly active = new Set<string>();
  readonly starred = new Map<string, [boolean, Value | null]>();
  readonly packages = new Map<string, Map<string, Sym[]>>();
  readonly packageFiles = new Map<string, File[]>();
  readonly extensions = new Map<string, Map<string, Sym[]>>();
  readonly globals = new Map<string, [File, Binding][]>();
  deep = false;
  cut = false;

  constructor(project: ProjectModel) {
    this.roots = project.roots;
    this.configs = project.configs?.length ? project.configs : project.roots.map(() => ({}));
    this.files = [...project.files]
      .sort((a, b) => comparePy(a.source.source_id, b.source.source_id))
      .map((m) => new File(m));
    for (const f of this.files) this.byPath.set(`${f.root}\0${f.path}`, f);
    for (const f of this.files) {
      this.index(f);
      if (f.r.namespaces) this.spaced(f);
      if (f.r.package === "declared") this.packaged(f);
    }
    for (const f of this.files) {
      for (const sym of f.syms) {
        if (!sym.decl.owner_type) continue;
        const found = this.type(f, sym.decl.span.start, sym.decl.owner_type);
        if (found !== null && found[0] !== this.bound(f, sym.decl.span.start, sym.decl.owner_type)) {
          sym.owner = found[0];
          joinMember(found[0], sym);
        }
      }
    }
    for (const f of this.files) {
      for (const b of f.model.bindings) {
        if (b.kind === "field") {
          const cls = this.classAt(f, b.span.start);
          const name = dropPrefix(b.name, f.r.field_prefix ?? "\0");
          if (cls !== null) cls.fields.set(name, [...(cls.fields.get(name) ?? []), [f, b]]);
        } else if (b.kind === "mixin") {
          const cls = this.classAt(f, b.span.start);
          if (cls !== null) cls.bases.splice(cls.bases.filter(([, held]) => held.kind === "mixin").length, 0, [f, b]);
        } else if (b.kind === "base") {
          let cls = b.owner !== null ? f.syms[b.owner]! : null;
          if (cls === null && b.value) cls = this.type(f, b.span.start, b.value)?.[0] ?? null;
          cls = cls ?? this.classAt(f, b.span.start);
          if (cls !== null) cls.bases.push([f, b]);
        }
      }
    }
  }

  /**
   * Read a cached type-flow result, unless the depth limit cut it short at a depth deeper than a request's.
   *
   * @param key (string): the cache key.
   * @param depth (number): the type-flow depth of the request.
   * @return ([boolean, Value | null]): whether the cache holds a result for the depth, and the result.
   */
  hit(key: string, depth: number): [boolean, Value | null] {
    const held = this.cache.get(key) as [Value | null, number | null] | undefined;
    if (held === undefined || (held[1] !== null && depth < held[1])) return [false, null];
    this.deep = this.deep || held[1] !== null;
    return [true, held[0]];
  }

  /**
   * Start computing a type-flow result: guard it against cycles and watch for the depth limit below it.
   *
   * @param key (string): the cache key.
   * @return (boolean): whether the depth limit already cut the computations that enclose it.
   */
  begin(key: string): boolean {
    this.active.add(key);
    const outer = this.deep;
    this.deep = false;
    return outer;
  }

  /**
   * Cache a type-flow result, marked with its depth when the depth limit cut it short.
   *
   * @param key (string): the cache key.
   * @param outer (boolean): whether the depth limit cut the enclosing computations.
   * @param depth (number): the type-flow depth it was computed at.
   * @param result (Value | null): the result.
   * @return (Value | null): the result.
   */
  finish(key: string, outer: boolean, depth: number, result: Value | null): Value | null {
    this.active.delete(key);
    this.cache.set(key, [result, this.deep ? depth : null]);
    this.deep = this.deep || outer;
    return result;
  }

  /**
   * Bind a file's declarations and bindings in the scopes that hold them.
   *
   * @param f (File): the file.
   * @return (void): nothing.
   */
  index(f: File): void {
    const spans = new Map(f.scopes.map((s) => [`${s.start}:${s.end}`, s]));
    const add = (scope: Scope, name: string, entry: Entry) =>
      scope.names.set(name, [...(scope.names.get(name) ?? []), entry]);
    const loose = f.r.lexical_members === true;
    for (const sym of f.syms) {
      const decl = sym.decl;
      sym.parent = decl.parent !== null ? f.syms[decl.parent]! : null;
      if (sym.parent !== null && (TYPE_KINDS.has(sym.parent.kind) || (loose && sym.parent.kind === "namespace"))) {
        joinMember(sym.parent, sym);
      }
      const own = spans.get(`${decl.span.start}:${decl.span.end}`);
      if (own !== undefined) own.decl = sym;
      const parted = sym.parent !== null && TYPE_KINDS.has(sym.parent.kind);
      if (decl.exported || decl.owner_type || (sym.kind === "method" && !parted && !loose) || (parted && f.r.traits))
        continue;
      if (parted && f.r.package === "declared" && sym.kind === "method" && sym.name === sym.parent!.name) continue;
      let scope = this.scopeAt(f, decl.span.start);
      while (scope.parent !== null && scope.start >= decl.span.start && scope.end <= decl.span.end) {
        scope = scope.parent;
      }
      add(scope, sym.name, ["sym", sym]);
      scope.names.get(sym.name)!.sort(([, a], [, b]) => Number((a as Sym).decl.stub) - Number((b as Sym).decl.stub));
      sym.home = scope;
    }
    for (const b of [...f.model.bindings].sort((a, b) => Number(a.kind === "write") - Number(b.kind === "write"))) {
      let scope = this.scopeAt(f, b.span.start);
      if (b.kind === "write") {
        while (scope.parent !== null && !scope.names.has(b.name)) scope = scope.parent;
      } else if (b.kind === "walrus") {
        while (scope.parent !== null && f.comprehensions.has(`${scope.start}:${scope.end}`)) scope = scope.parent;
      }
      if (["var", "loop", "enter", "write", "walrus"].includes(b.kind)) add(scope, b.name, ["var", b]);
      else if (b.kind === "using" || b.kind === "bound") add(scope, b.name, [b.kind, b]);
      else if (b.kind === "import") add(scope, this.local(f, b), ["import", b]);
      else if (b.kind === "star" && b.name === "global") {
        const key = `${f.root}\0${f.model.source.language}`;
        this.globals.set(key, [...(this.globals.get(key) ?? []), [f, b]]);
      } else if (b.kind === "star") scope.stars.push(b);
      else if (b.kind === "narrow" || b.kind === "typing") (b.kind === "narrow" ? f.narrows : f.typing).push(b);
      else if (b.kind === "return" && b.owner !== null) f.syms[b.owner]!.returns = b.value;
      else if (b.kind === "sig" && b.owner !== null) f.syms[b.owner]!.sigs.push(b);
      else if (b.kind === "alias" && b.owner !== null) f.syms[b.owner]!.alias = b;
      else if (b.kind === "shape" && b.owner !== null) f.syms[b.owner]!.shape.set(b.name, b.value);
      else if (b.kind === "result") {
        let sym = this.declAt(f, b.span.start);
        while (sym !== null && !FUNC_KINDS.has(sym.kind)) sym = sym.parent;
        if (sym !== null) sym.results.push(b);
      }
    }
  }

  /**
   * Key a file's declarations that only namespaces enclose by their dotted namespace path and name.
   *
   * @param f (File): the file.
   * @return (void): nothing; fills the file's spaces.
   */
  spaced(f: File): void {
    for (const sym of f.syms) {
      let up = sym.parent;
      while (up !== null && (up.kind === "namespace" || (f.r.lexical_members && TYPE_KINDS.has(up.kind))))
        up = up.parent;
      if (up === null && sym.home !== null && !sym.decl.owner_type) {
        sym.local = sym.home !== f.top && (sym.home.decl === null || sym.home.decl !== sym.parent);
        const statement = sym.parent === null && sym.kind !== "namespace" && f.r.namespaces === "statement";
        const held = statement ? this.namespaces(f, sym.decl.span.start) : [];
        sym.key = [...held.slice(0, 1), dotted(sym.decl.qualified)].join(".");
        if (!f.spaces.has(sym.key)) f.spaces.set(sym.key, sym);
      }
    }
  }

  /**
   * Enter a file's declarations that no type or function encloses in the package or namespace they belong to.
   *
   * @param f (File): the file.
   * @return (void): nothing; fills the package tables.
   */
  packaged(f: File): void {
    const lang = f.model.source.language;
    const held = this.visible(f, cpLen(f.model.source.text)).slice(0, 1);
    const enter = (table: Map<string, Map<string, Sym[]>>, pkg: string, sym: Sym) => {
      const key = `${lang}\0${pkg}`;
      const names = table.get(key) ?? new Map<string, Sym[]>();
      names.set(sym.name, [...(names.get(sym.name) ?? []), sym]);
      table.set(key, names);
    };
    for (const sym of f.syms) {
      let up = sym.parent;
      while (up !== null && up.kind === "namespace") up = up.parent;
      const pkg = this.visible(f, sym.decl.span.start)[0]!;
      if (
        up !== null &&
        up === sym.parent &&
        TYPE_KINDS.has(up.kind) &&
        sym.sigs.length &&
        extendsThis(sym.sigs[0]!.value)
      )
        enter(this.extensions, pkg, sym);
      if (up !== null || sym.kind === "namespace") continue;
      if (sym.decl.owner_type) enter(this.extensions, pkg, sym);
      held.push(pkg);
      enter(this.packages, pkg, sym);
    }
    for (const pkg of new Set(held)) {
      const key = `${lang}\0${pkg}`;
      this.packageFiles.set(key, [...(this.packageFiles.get(key) ?? []), f]);
    }
  }

  /**
   * The packages whose members a plain name sees at an offset, innermost first: the declared package, each package a
   * chained clause opens, and in languages whose namespaces nest, every enclosing namespace.
   *
   * @param f (File): the file.
   * @param offset (number): the character offset.
   * @return (string[]): the dotted package names, "" for the unnamed one.
   */
  visible(f: File, offset: number): string[] {
    const heads = f.model.bindings.filter((b) => b.kind === "package" && b.span.start <= offset).map((b) => b.value);
    let space = this.declAt(f, offset);
    while (space !== null && space.kind !== "namespace") space = space.parent;
    const inner = space !== null ? dotted(space.decl.qualified) : "";
    const full = [...heads, inner]
      .filter((p) => p)
      .join(".")
      .split(".");
    if (f.r.enclosing) {
      const out = full[0] ? full.map((_, i) => full.slice(0, full.length - i).join(".")) : [];
      return [...out, ""];
    }
    const out = heads.map((_, i) => heads.slice(0, heads.length - i).join("."));
    return full[0] ? [full.join("."), ...out.slice(1)] : [""];
  }

  /**
   * The declarations a package holds under a name, a companion pair declared together counting once.
   *
   * @param f (File): a file of the package's language.
   * @param pkg (string): the dotted package name.
   * @param name (string): the name.
   * @return (Sym[]): the declarations, one per file that declares the name.
   */
  inPackage(f: File, pkg: string, name: string): Sym[] {
    const out: Sym[] = [];
    for (const sym of this.packages.get(`${f.model.source.language}\0${pkg}`)?.get(name) ?? []) {
      if (out.every((o) => o.file !== sym.file)) out.push(sym);
    }
    const clean = out.filter((s) => !s.file.model.notices.some((n) => n.code === "syntax_error"));
    return out.length > 1 && clean.length === 1 ? clean : out;
  }

  /**
   * The dotted namespaces that hold an offset, innermost first, or the namespace a statement opened before it.
   *
   * @param f (File): the file.
   * @param offset (number): the character offset.
   * @return (string[]): the namespace paths.
   */
  namespaces(f: File, offset: number): string[] {
    let out: string[] = [];
    let sym = this.declAt(f, offset);
    while (sym !== null) {
      if (sym.kind === "namespace" || (f.r.lexical_members && TYPE_KINDS.has(sym.kind)))
        out.push(dotted(sym.decl.qualified));
      sym = sym.parent;
    }
    if (!out.length && f.r.namespaces === "statement") {
      const heads = f.syms.filter((s) => s.kind === "namespace" && s.parent === null && s.decl.span.start <= offset);
      out = heads.length ? [dotted(heads[heads.length - 1]!.decl.qualified)] : [];
    }
    return out;
  }

  /**
   * Resolve a fully qualified name from the global namespace: its longest declared prefix, then its members.
   *
   * @param f (File): the file it is written in.
   * @param segs (string[]): the segments.
   * @return (["sym", Sym] | null): ["sym", declaration], or null.
   */
  absolute(f: File, segs: string[]): ["sym", Sym] | null {
    for (let k = segs.length; k > 0; k--) {
      const hit = this.space(f, segs.slice(0, k).join("."));
      if (hit !== null) {
        let current: Value | null = ["sym", hit];
        for (const seg of segs.slice(k)) current = current !== null ? this.step(current, seg, false, f) : null;
        return current !== null && current[0] === "sym" ? ["sym", current[1]] : null;
      }
    }
    return null;
  }

  /**
   * Whether only the files that include a declaration's file can name it: static, or bound inside a block or an
   * anonymous namespace.
   *
   * @param sym (Sym): the declaration.
   * @return (boolean): true when it is not visible across the whole root.
   */
  hidden(sym: Sym): boolean {
    return sym.local || sym.decl.signature.startsWith("static ");
  }

  /**
   * The other declarations that reopen a class or module, in languages whose classes and modules are open.
   *
   * @param sym (Sym): the class or module.
   * @return (Sym[]): the declarations of the same name in the other files of its root.
   */
  reopened(sym: Sym): Sym[] {
    const f = sym.file;
    if (f.r.companions && TYPE_KINDS.has(sym.kind)) {
      return f.syms.filter(
        (o) => o !== sym && o.name === sym.name && o.parent === sym.parent && TYPE_KINDS.has(o.kind),
      );
    }
    if (!sym.key || !f.r.lexical_members) return [];
    const key = `reopened\0${f.root}\0${sym.key}`;
    if (!this.cache.has(key)) {
      this.cache.set(
        key,
        this.files
          .filter((o) => o.root === f.root && o.r === f.r && o.spaces.has(sym.key))
          .map((o) => o.spaces.get(sym.key)!),
      );
    }
    return (this.cache.get(key) as Sym[]).filter((o) => o !== sym);
  }

  /**
   * Find a namespace member by its dotted path in a file or the files it includes, a global in a C header too.
   *
   * @param f (File): the file the name is used in.
   * @param key (string): the dotted namespace path and name.
   * @return (Sym | null): the declaration, or null.
   */
  near(f: File, key: string): Sym | null {
    for (const other of [f, ...this.reachable(f)]) {
      const hit = other.r.namespaces
        ? (other.spaces.get(key) ?? null)
        : key.includes(".")
          ? null
          : this.topSym(other, key);
      if (hit !== null) return hit;
    }
    return null;
  }

  /**
   * Find a namespace member by its dotted path: in the file, the files it includes, then the one other file that
   * declares it visibly.
   *
   * @param f (File): the file the name is used in.
   * @param key (string): the dotted namespace path and name.
   * @return (Sym | null): the declaration, or null when none or several other files declare it.
   */
  space(f: File, key: string): Sym | null {
    const hit = this.near(f, key);
    if (hit !== null) return hit;
    const found = this.files
      .filter(
        (o) => o !== f && o.root === f.root && o.r === f.r && o.spaces.has(key) && !this.hidden(o.spaces.get(key)!),
      )
      .map((o) => o.spaces.get(key)!);
    return found.length === 1 || (found.length && found.every((s) => s.kind === "namespace")) ? found[0]! : null;
  }

  /**
   * The innermost scope of a file that holds an offset.
   *
   * @param f (File): the file.
   * @param offset (number): the character offset.
   * @return (Scope): the scope.
   */
  scopeAt(f: File, offset: number): Scope {
    return innermost(f.scopeStarts, f.scopes, offset, (s) => [s.end, s.parent]) ?? f.top;
  }

  /**
   * The innermost declaration of a file whose span holds an offset.
   *
   * @param f (File): the file.
   * @param offset (number): the character offset.
   * @return (Sym | null): the declaration, or null.
   */
  declAt(f: File, offset: number): Sym | null {
    return innermost(f.starts, f.order, offset, (s) => [s.decl.span.end, s.parent]);
  }

  /**
   * The class self or this names at an offset: the nearest enclosing type, or the type a method belongs to.
   *
   * @param f (File): the file.
   * @param offset (number): the character offset.
   * @return (Sym | null): the class, or null.
   */
  classAt(f: File, offset: number): Sym | null {
    let sym = this.declAt(f, offset);
    while (sym !== null) {
      if (TYPE_KINDS.has(sym.kind)) return sym;
      if (sym.owner !== null) return sym.owner;
      sym = sym.parent;
    }
    return null;
  }

  /**
   * The name an import binds when the query names none: its member, or the first or last module segment before any
   * major version suffix.
   *
   * @param f (File): the file.
   * @param b (Binding): the import binding.
   * @return (string): the local name.
   */
  local(f: File, b: Binding): string {
    if (b.name) return b.name;
    const [module, , member] = partition(b.value, "#");
    if (member) return member;
    const parts = module.split(f.m.separator ?? "/").filter((p) => p !== "" && p !== "." && p !== "..");
    const version = f.m.version ? new RegExp(f.m.version) : null;
    while (version !== null && parts.length > 1 && version.test(parts[parts.length - 1]!)) parts.pop();
    if (!parts.length) return "";
    return f.m.local === "first" ? parts[0]! : parts[parts.length - 1]!;
  }

  /**
   * Find what a plain name means at an offset, innermost scope first, through the imports that bind it, then the
   * package scope.
   *
   * @param f (File): the file.
   * @param offset (number): where the name is used.
   * @param name (string): the name.
   * @param types (boolean): skip variables, for names in type positions.
   * @return (Found | null): the kind, what it names, and how it was bound ("scope" or "import").
   */
  lookup(f: File, offset: number, name: string, types = false): Found | null {
    let scope: Scope | null = this.scopeAt(f, offset);
    const start = scope;
    const declared = f.r.package === "declared";
    const deferred: [File, Binding][] = [];
    while (scope !== null) {
      const hidden = scope !== start && scope.decl !== null && TYPE_KINDS.has(scope.decl.kind);
      const entries = hidden && f.r.private_class_scope ? [] : (scope.names.get(name) ?? []);
      const sym = pick(entries, types);
      if (sym !== null) return ["sym", sym, "scope"];
      const used = this.agree(
        entries.filter(([kind]) => kind === "using").map(([, b]) => this.using(f, b as Binding, types)),
      );
      if (used !== null) return [...used, "import"] as Found;
      const found = this.imports(f, entries, types);
      if (found !== null && !(types && found[0] === "var")) return [...found, "import"] as Found;
      if (declared && entries.some(([kind]) => kind === "import")) return null;
      const held = entries.filter((entry) => entry[0] === "var").map(([, value]) => value as Binding);
      const before = f.r.shadows ? held.filter((b) => f.slice(b.span.end, offset).includes(";")) : [];
      if (held.length && !types) return ["var", [f, before.length ? before.slice(-1) : held], "scope"];
      if (entries.some(([kind]) => kind === "import")) return null;
      const stars: [File, Binding][] = scope.stars.map((star) => [f, star]);
      if (scope.parent === null) stars.push(...(this.globals.get(`${f.root}\0${f.model.source.language}`) ?? []));
      if (declared) deferred.push(...stars);
      for (const [owner, star] of declared ? [] : stars) {
        const found = this.member(this.importOf(owner, star), name, types);
        if (found !== null && found[0] !== "mod") return [...found, "import"] as Found;
      }
      scope = scope.parent;
    }
    const cls = f.r.namespaces === "open" || declared ? this.classAt(f, offset) : null;
    const member = cls !== null ? this.find(cls, name) : null;
    if (member !== null && TYPE_KINDS.has(member.kind)) return ["sym", member, "member"];
    for (const pkg of f.r.enclosing && deferred.length ? this.visible(f, offset) : []) {
      if (this.inPackage(f, pkg, name).length) break;
      const held = deferred
        .filter(([owner, star]) => this.visible(owner, star.span.start)[0] === pkg)
        .map(([owner, star]) => this.member(this.importOf(owner, star), name, types));
      const used = this.agree(held.filter((hit) => hit === null || hit[0] !== "mod"));
      if (used !== null) return [...used, "import"] as Found;
    }
    const found = this.packageOf(f, name, offset);
    if (found === null && declared && !types) {
      const held = this.packageVar(f, name, this.visible(f, offset)[0]!);
      if (held !== null) return ["var", held, "scope"];
    }
    if (found === null && deferred.length) {
      const held = deferred.map(([owner, star]) => this.member(this.importOf(owner, star), name, types));
      const used = this.agree(held.filter((hit) => hit === null || hit[0] !== "mod"));
      return used !== null ? ([...used, "import"] as Found) : null;
    }
    if (found === null && f.r.package_vars) {
      const held = this.packageVar(f, name);
      return held !== null ? ["var", held, "scope"] : null;
    }
    return found !== null ? ["sym", found, "scope"] : null;
  }

  /**
   * Resolve a using-declaration to the declaration its qualified name names.
   *
   * @param f (File): the file.
   * @param b (Binding): the using binding, whose value is "path:" and the qualified name.
   * @param types (boolean): whether the name is in a type position.
   * @return (Value | null): ["sym", declaration], or null.
   */
  using(f: File, b: Binding, types: boolean): Value | null {
    const key = `using\0${f.sid}\0${b.span.start}\0${types}`;
    if (this.active.has(key)) return null;
    this.active.add(key);
    const found = this.path(f, b.span.start, this.segments(f, b.value.slice(5)), types);
    this.active.delete(key);
    return found !== null && found[0][0] === "sym" ? found[0] : null;
  }

  /**
   * Resolve the imports one scope binds to a name: the target they agree on, TYPE_CHECKING ones in types.
   *
   * @param f (File): the file.
   * @param entries (Entry[]): what the scope binds under the name.
   * @param types (boolean): whether the name is in a type position.
   * @return (Value | null): the target, or null when none resolves or they differ.
   */
  imports(f: File, entries: Entry[], types: boolean): Value | null {
    let imports = entries.filter(([kind]) => kind === "import").map(([, value]) => value as Binding);
    const typed = imports.filter((b) =>
      f.typing.some((r) => r.span.start <= b.span.start && b.span.start < r.span.end),
    );
    if (typed.length && (types || typed.length === entries.length)) imports = typed;
    else if (typed.length) imports = imports.filter((b) => !typed.includes(b));
    return this.agree(imports.map((b) => this.importOf(f, b, types)));
  }

  /**
   * Find a top-level declaration in the files a file includes, or that share its package.
   *
   * @param f (File): the file.
   * @param name (string): the name.
   * @param offset (number): where the name is used, which sets the namespaces searched first.
   * @return (Sym | null): the declaration when exactly one file of the package declares it, else null.
   */
  packageOf(f: File, name: string, offset: number): Sym | null {
    if (f.r.namespaces) {
      const held = this.namespaces(f, offset);
      const keys = [...held.map((space) => `${space}.${name}`), name];
      for (const look of [(key: string) => this.near(f, key), (key: string) => this.space(f, key)]) {
        for (const key of keys) {
          const hit = look(key);
          if (hit !== null && (key !== name || !held.length || f.r.namespaces === "open" || hit.kind === "function")) {
            return hit;
          }
        }
      }
      return null;
    }
    if (f.m.transitive) {
      for (const other of this.reachable(f)) {
        const hit = this.topSym(other, name);
        if (hit !== null) return hit;
      }
    }
    const kind = f.r.package;
    if (kind === "declared") {
      for (const pkg of this.visible(f, offset)) {
        const found = this.inPackage(f, pkg, name);
        if (found.length) return found.length === 1 ? found[0]! : null;
      }
      return null;
    }
    if (kind !== "directory" && kind !== "global") return null;
    const found: Sym[] = [];
    for (const other of this.files) {
      if (other === f || other.root !== f.root || other.r !== f.r || (kind === "directory" && other.dir !== f.dir)) {
        continue;
      }
      const hit = this.topSym(other, name);
      if (hit !== null && !hit.decl.signature.startsWith("static ")) found.push(hit);
    }
    return found.length === 1 ? found[0]! : null;
  }

  /**
   * Find a variable that another file of a file's package binds at its top level.
   *
   * @param f (File): the file.
   * @param name (string): the name.
   * @param pkg (string | null): the declared package to search, null for the file's directory.
   * @return (Held | null): the file and its bindings of the name, or null when no one other file binds it.
   */
  packageVar(f: File, name: string, pkg: string | null = null): Held | null {
    const found: Held[] = [];
    const lang = f.model.source.language;
    for (const other of pkg === null ? this.files : (this.packageFiles.get(`${lang}\0${pkg}`) ?? [])) {
      if (other === f || (pkg === null && (other.root !== f.root || other.r !== f.r || other.dir !== f.dir))) continue;
      const held = (other.top.names.get(name) ?? []).filter(([kind]) => kind === "var").map(([, b]) => b as Binding);
      if (held.length) found.push([other, held]);
    }
    return found.length === 1 ? found[0]! : null;
  }

  /**
   * The declaration a file binds at its top level under a name.
   *
   * @param f (File): the file.
   * @param name (string): the name.
   * @return (Sym | null): the declaration, or null.
   */
  topSym(f: File, name: string): Sym | null {
    for (const [kind, value] of f.top.names.get(name) ?? []) if (kind === "sym") return value as Sym;
    return null;
  }

  /**
   * The files a file includes, requires, or imports, directly or through others, nearest first.
   *
   * @param f (File): the file.
   * @return (File[]): the files.
   */
  reachable(f: File): File[] {
    const key = `reach\0${f.sid}`;
    if (!this.cache.has(key)) {
      const out: File[] = [];
      let frontier = [f];
      for (let round = 0; round < DEPTH; round++) {
        const following: File[] = [];
        for (const current of frontier) {
          for (const ref of current.model.modules) {
            for (const target of this.filesOf(current, ref.specifier, ref.relative)) {
              if (target !== f && !out.includes(target)) {
                out.push(target);
                following.push(target);
              }
            }
          }
        }
        frontier = following;
      }
      this.cache.set(key, out);
    }
    return this.cache.get(key) as File[];
  }

  /**
   * Resolve an import binding to the declaration, variable, or module it names.
   *
   * @param f (File): the importing file.
   * @param b (Binding): the binding.
   * @param types (boolean): whether the name is in a type position.
   * @return (Value | null): what it names, or null.
   */
  importOf(f: File, b: Binding, types = false): Value | null {
    const key = `import\0${f.sid}\0${b.span.start}\0${b.value}\0${types}`;
    if (this.cache.has(key)) return this.cache.get(key) as Value | null;
    if (this.active.has(key)) return null;
    this.active.add(key);
    const [written, , member] = partition(b.value, "#");
    const sep = f.m.separator ?? "/";
    const lifted = this.inline(f, b.span.start, written);
    if (lifted === null) {
      this.active.delete(key);
      this.cache.set(key, null);
      return null;
    }
    let module = lifted;
    if (!member && !b.name && b.kind !== "star" && f.m.local === "first") module = module.split(sep)[0]!;
    let result = this.module(f, module);
    if (member) {
      result = this.member(result, member, types) ?? this.module(f, this.join(f, module, member));
    } else if (result === null && pyStrip(module, sep).includes(sep)) {
      const [parent, , last] = partition(module, sep, true);
      result = this.member(this.module(f, parent), last);
    }
    if (!member && f.r.namespaces) {
      result =
        this.absolute(
          f,
          module.split(sep).filter((s) => s),
        ) ?? result;
    }
    if (result === null && f.r.package === "declared") {
      const segs = [...module.split(sep), ...(member ? [member] : [])];
      for (const pkg of ["", ...this.visible(f, b.span.start).filter((p) => p)]) {
        result ??= this.qualified(f, [...(pkg ? pkg.split(".") : []), ...segs]);
        if (!member && result === null && pkg) result = this.module(f, pkg + sep + module);
      }
    }
    this.active.delete(key);
    if (!this.cut) this.cache.set(key, result);
    return result;
  }

  /**
   * Resolve a fully qualified name through its longest package prefix, then the types and members it names.
   *
   * @param f (File): the file it is written in.
   * @param segs (string[]): the segments.
   * @return (Value | null): ["sym", declaration], or null.
   */
  qualified(f: File, segs: string[]): Value | null {
    for (let k = segs.length - 1; k > 0; k--) {
      let current = this.module(f, segs.slice(0, k).join("."));
      if (current !== null) {
        for (const seg of segs.slice(k)) current = current !== null ? this.step(current, seg, false, f) : null;
        return current !== null && current[0] === "sym" ? current : null;
      }
    }
    return null;
  }

  /**
   * Read a path that starts at the current or parent module from inside a module declared inline in a file.
   *
   * @param f (File): the file.
   * @param offset (number): where the path is written.
   * @param module (string): the path.
   * @return (string | null): the path from the file's own module, or null when it names an inline module's items.
   */
  inline(f: File, offset: number, module: string): string | null {
    const anchors = f.m.anchors ?? {};
    const [head, ...rest] = module.split(f.m.separator ?? "/");
    const inline = f.syms.filter(
      (s) => s.kind === "namespace" && s.decl.span.start < offset && offset < s.decl.span.end,
    ).length;
    const kind = Object.hasOwn(anchors, head!) ? anchors[head!] : undefined;
    if (!inline || (kind !== "module" && kind !== "parent")) return module;
    const lead = Object.keys(anchors).filter((k) => anchors[k] === "module");
    return kind === "parent" && inline === 1 ? [lead[0]!, ...rest].join(f.m.separator ?? "/") : null;
  }

  /**
   * The name of a submodule.
   *
   * @param f (File): the file the module name is written in.
   * @param module (string): the module name.
   * @param name (string): the submodule's name.
   * @return (string): the joined name.
   */
  join(f: File, module: string, name: string): string {
    return module.endsWith(".") ? module + name : module + (f.m.separator ?? "/") + name;
  }

  /**
   * A module, as the files a module name or path stands for from a file.
   *
   * @param f (File): the file the name is written in.
   * @param text (string): the module name or path.
   * @return (Value | null): ["mod", [file, text, files]], or null when it is outside the roots.
   */
  module(f: File, text: string): Value | null {
    const files = this.filesOf(f, text, false);
    return files.length ? ["mod", [f, text, files]] : null;
  }

  /**
   * Find a name inside a module: what its top level binds, or a submodule.
   *
   * @param target (Value | null): the module, or null.
   * @param name (string): the name.
   * @param types (boolean): whether the name is in a type position.
   * @return (Value | null): what it names, or null when absent or ambiguous.
   */
  member(target: Value | null, name: string, types = false): Value | null {
    if (target !== null && target[0] === "sym" && target[1].file.r.package === "declared") {
      const sym = target[1];
      const hit = TYPE_KINDS.has(sym.kind) ? this.find(sym, name) : null;
      return hit !== null ? ["sym", hit] : null;
    }
    if (target === null || target[0] !== "mod") return null;
    const [origin, text, files] = target[1];
    if (origin.r.package === "declared") {
      const held = this.inPackage(origin, text, name);
      if (!held.length) {
        const found = this.packageVar(origin, name, text);
        return found !== null ? ["var", found] : this.module(origin, this.join(origin, text, name));
      }
      return held.length === 1 ? ["sym", held[0]!] : null;
    }
    const found: Value[] = [];
    for (const m of files) {
      let hit: Value | null;
      if (name === "default") {
        const exported = m.model.bindings.filter((b) => b.kind === "default").map((b) => b.name);
        const held = exported[0] ?? (m.top.names.has(name) || m.exports.has(name) ? name : null);
        hit = held !== null ? this.top(m, held, types) : null;
      } else {
        hit = this.top(m, name, types);
      }
      if (hit !== null && !found.some((other) => same(other, hit))) found.push(hit);
    }
    if (!found.length) return this.module(origin, this.join(origin, text, name));
    return found.length === 1 ? found[0]! : null;
  }

  /**
   * What a file gives another under a name: a function assigned to its CommonJS exports, else what its top level binds, including what it imports or re-exports and a returned table's fields.
   *
   * @param m (File): the file.
   * @param name (string): the name.
   * @param types (boolean): whether the name is in a type position.
   * @return (Value | null): the binding, or null.
   */
  top(m: File, name: string, types = false): Value | null {
    const exported = types ? undefined : m.exports.get(name);
    if (exported !== undefined) return exported.length === 1 ? ["sym", exported[0]!] : null;
    const entries = m.top.names.get(name) ?? [];
    const sym = pick(entries, types);
    if (sym !== null) return ["sym", sym];
    if (entries.some(([kind]) => kind === "import")) return this.imports(m, entries, types);
    const held = entries.filter(([kind]) => kind === "var").map(([, value]) => value as Binding);
    if (held.length) return ["var", [m, held]];
    for (const b of m.model.bindings) {
      if (b.kind !== "table") continue;
      for (const sep of [".", ":"]) {
        const hit = this.topSym(m, b.name + sep + name);
        if (hit !== null) return ["sym", hit];
      }
    }
    return m.top.stars.length ? this.throughStars(m, name, types) : null;
  }

  /**
   * Look a name up through a file's star imports, reading each file once per search so a cycle of them ends.
   *
   * @param m (File): the file.
   * @param name (string): the name.
   * @param types (boolean): whether the name is in a type position.
   * @return (Value | null): the binding, or null.
   */
  throughStars(m: File, name: string, types: boolean): Value | null {
    const key = `${m.sid}\0${name}\0${types}`;
    const held = this.starred.get(key);
    if (held !== undefined) {
      this.cut = this.cut || !held[0];
      return held[1];
    }
    const outermost = !this.starred.size;
    this.starred.set(key, [false, null]);
    let found: Value | null = null;
    for (const star of m.top.stars) {
      const hit = this.member(this.importOf(m, star), name, types);
      if (hit !== null && hit[0] !== "mod") {
        found = hit;
        break;
      }
    }
    this.starred.set(key, [true, found]);
    if (outermost) {
      this.starred.clear();
      this.cut = false;
    }
    return found;
  }

  /**
   * The indexed files a module name or path stands for, through the language's module table.
   *
   * @param f (File): the file it is written in.
   * @param text (string): the module name or path.
   * @param relative (boolean): whether the parser marked it relative to the file.
   * @return (File[]): the files, empty when it names nothing inside the roots.
   */
  filesOf(f: File, text: string, relative: boolean): File[] {
    const key = `files\0${f.sid}\0${text}\0${relative}`;
    if (this.cache.has(key)) return this.cache.get(key) as File[];
    if (f.r.package === "declared") {
      this.cache.set(key, [...(this.packageFiles.get(`${f.model.source.language}\0${text}`) ?? [])]);
      return this.cache.get(key) as File[];
    }
    const m = f.m;
    const sep = m.separator ?? "/";
    const search = m.search ?? [];
    let bases: [number, string][] = [];
    let path = text;
    if (m.relative === "dots" && text.startsWith(".")) {
      const dots = text.length - text.replace(/^\.+/, "").length;
      const parts = f.dir ? f.dir.split("/") : [];
      if (dots > parts.length + 1) {
        this.cache.set(key, []);
        return [];
      }
      bases = [[f.root, parts.slice(0, parts.length - dots + 1).join("/")]];
      path = text.slice(dots).split(sep).join("/");
    } else if (
      (relative && !m.includes) ||
      text.startsWith("./") ||
      text.startsWith("../") ||
      text === "." ||
      text === ".."
    ) {
      bases = [[f.root, f.dir]];
    } else if (Object.keys(m).length) {
      let segs = sep !== "/" ? text.split(sep).filter((s) => s) : [text];
      const anchors = m.anchors ?? {};
      const anchor = segs.length && Object.hasOwn(anchors, segs[0]!) ? anchors[segs[0]!]! : null;
      if (anchor !== null) {
        bases = [[f.root, this.anchor(f, anchor)]];
        segs = segs.slice(1);
        const base = bases[0]![1];
        const marks = (m.markers ?? []).filter((k) => this.byPath.has(`${f.root}\0${base ? `${base}/${k}` : k}`));
        const own = marks.filter((k) => f.dir === base && basename(f.path) === k);
        const roots = own.length ? own : marks;
        if (!segs.length) segs = roots.length === 1 ? roots.map((k) => stem(k)) : [];
      }
      path = segs.join("/");
      for (const where of anchor === null ? search : []) {
        if (where === "ancestors" && segs.length && (m.stdlib ?? []).includes(segs[0]!)) continue;
        if (where === "ancestors") {
          const parts = f.dir ? f.dir.split("/") : [];
          for (let i = parts.length; i >= 0; i--) bases.push([f.root, parts.slice(0, i).join("/")]);
        } else {
          const places: Record<string, string> = { file: f.dir, ...PLACES };
          bases.push([f.root, Object.hasOwn(places, where) ? places[where]! : this.anchor(f, where)]);
        }
      }
      if (search.includes("root")) {
        for (let i = 0; i < this.roots.length; i++) if (i !== f.root) bases.push([i, ""]);
      }
    }
    const candidates: [number, string][] = [
      ...bases.map(([root, base]): [number, string] => [root, norm(`${base}/${path}`)]),
      ...this.configured(f, text),
      ...this.own(f, text),
    ];
    let out: File[] = [];
    for (const [root, full] of candidates) {
      if (full.startsWith("..")) continue;
      if (m.directory) {
        out = this.files.filter((o) => o.root === root && o.dir === full && o.r === f.r);
      } else {
        let suffixes = m.suffixes ?? [""];
        if (text === "." || text === "..") suffixes = suffixes.filter((s) => s.startsWith("/"));
        let names = suffixes.map((s) => (full + s).replace(/^[/]/, ""));
        if (m.compiled && new RegExp(m.compiled).test(full)) {
          const base = full.replace(new RegExp(m.compiled), "");
          names = [...suffixes.filter((s) => s && !s.includes("/")).map((s) => base + s), ...names];
        }
        out = names
          .filter((n) => this.byPath.has(`${root}\0${n}`))
          .slice(0, 1)
          .map((n) => this.byPath.get(`${root}\0${n}`)!);
      }
      if (out.length) break;
    }
    this.cache.set(key, out);
    return out;
  }

  /**
   * The paths a module name maps to when its first segment names a root that is itself a package.
   *
   * @param f (File): the file.
   * @param text (string): the module name.
   * @return ([number, string][]): (root index, path) pairs to try.
   */
  own(f: File, text: string): [number, string][] {
    const sep = f.m.separator ?? "/";
    const [head, , rest] = partition(text, sep);
    const out: [number, string][] = [];
    this.roots.forEach((root, index) => {
      if (head !== basename(normalize(root))) return;
      if ((f.m.packages ?? []).some((marker) => this.byPath.has(`${index}\0${marker}`))) {
        out.push([index, rest.split(sep).join("/")]);
      }
    });
    return out;
  }

  /**
   * The directory a leading path segment such as crate, self, or super stands for.
   *
   * @param f (File): the file.
   * @param anchor (string): "crate", "module", or "parent".
   * @return (string): the directory relative to the root.
   */
  anchor(f: File, anchor: string): string {
    const base = f.path.slice(f.path.lastIndexOf("/") + 1);
    const module = (f.m.index ?? []).includes(base) ? f.dir : stem(f.path);
    if (anchor === "module") return module;
    if (anchor === "parent") return dirname(module);
    const parts = f.dir ? f.dir.split("/") : [];
    for (let i = parts.length; i >= 0; i--) {
      const dir = parts.slice(0, i).join("/");
      if ((f.m.markers ?? []).some((marker) => this.byPath.has(`${f.root}\0${dir ? `${dir}/${marker}` : marker}`))) {
        return dir;
      }
    }
    return "";
  }

  /**
   * The paths a module name maps to through the project files the language reads: tsconfig paths and baseUrl,
   * package.json names, the go.mod module path, and the Cargo package name.
   *
   * @param f (File): the file.
   * @param text (string): the module name.
   * @return ([number, string][]): (root index, path) pairs to try.
   */
  configured(f: File, text: string): [number, string][] {
    const out: [number, string][] = [];
    for (const kind of f.m.configs ?? []) {
      if (kind === "tsconfig") {
        const config = this.configs[f.root]!;
        const data = parseJson(config["tsconfig.json"] || config["jsconfig.json"] || "");
        const options = isPlainObject(data) ? data.compilerOptions : null;
        if (!isPlainObject(options)) continue;
        const base = typeof options.baseUrl === "string" ? options.baseUrl : ".";
        const paths = isPlainObject(options.paths) ? options.paths : {};
        for (const [pattern, targets] of Object.entries(paths)) {
          const [head, star, tail] = partition(pattern, "*");
          if (text === pattern || (star && text.startsWith(head) && text.endsWith(tail))) {
            const middle = star ? text.slice(head.length, text.length - tail.length) : "";
            for (const target of Array.isArray(targets) ? targets : []) {
              if (typeof target === "string") out.push([f.root, norm(`${base}/${target.replaceAll("*", middle)}`)]);
            }
          }
        }
        if (Object.hasOwn(options, "baseUrl")) out.push([f.root, norm(`${base}/${text}`)]);
        continue;
      }
      this.configs.forEach((config, index) => {
        if (kind === "package.json") {
          const data = parseJson(config["package.json"] ?? "");
          const name = isPlainObject(data) ? data.name : null;
          if (typeof name === "string" && name && (text === name || text.startsWith(`${name}/`))) {
            const sub = text.slice(name.length + 1);
            const entries = sub
              ? [sub, `src/${sub}`]
              : ["source", "module", "main"].map((k) => (data as Record<string, unknown>)[k]);
            for (const e of [...entries, "index", "src/index"]) if (typeof e === "string") out.push([index, norm(e)]);
          }
        } else if (kind === "go.mod") {
          const found = new RegExp(`^${WS}*module${WS}+([^ \\t\\n\\r\\f\\v]+)`, "m").exec(config["go.mod"] ?? "");
          if (found && (text === found[1] || text.startsWith(`${found[1]}/`)))
            out.push([index, text.slice(found[1]!.length + 1)]);
        } else if (kind === "Cargo.toml") {
          const [head, , rest] = partition(text, "::");
          for (const [crate, lib] of crates(config["Cargo.toml"] ?? "")) {
            if (crate !== head) continue;
            const where = [dirname(lib), rest.replaceAll("::", "/")].filter((part) => part).join("/");
            out.push([index, norm(rest ? where : stem(lib))]);
          }
        }
      });
    }
    return out;
  }

  /**
   * Resolve a type name, plain or qualified, written at an offset.
   *
   * @param f (File): the file.
   * @param offset (number): where it is written.
   * @param text (string): the type name.
   * @return ([Sym, string] | null): the type and how it was found, or null.
   */
  type(f: File, offset: number, text: string): [Sym, string] | null {
    const key = `type\0${f.sid}\0${offset}\0${text}`;
    if (this.cache.has(key)) return this.cache.get(key) as [Sym, string] | null;
    if (this.active.has(key)) return null;
    this.active.add(key);
    const segs = text.split(/::|\.|\\/).filter((s) => s);
    let result: [Sym, string] | null = null;
    const mark = f.r.absolute;
    if (mark && text.startsWith(mark)) {
      const found = this.absolute(f, segs);
      result = found !== null && TYPE_KINDS.has(found[1].kind) ? [found[1], "scope"] : null;
    } else if (segs.length === 1 && segs[0] === "Self") {
      const cls = this.classAt(f, offset);
      result = cls !== null ? [cls, "member"] : null;
    } else {
      const found = this.path(f, offset, segs, true);
      if (found !== null && found[0][0] === "sym" && TYPE_KINDS.has(found[0][1].kind)) {
        const sym = found[0][1];
        const alias = sym.kind === "type" ? this.type(sym.file, sym.decl.span.start, sym.returns.slice(5)) : null;
        result = [alias !== null && sym.returns.startsWith("type:") ? alias[0] : sym, found[1]];
      } else if (found === null && segs.length === 1 && f.r.traits) {
        const bound = this.bound(f, offset, segs[0]!);
        result = bound !== null ? [bound, "scope"] : null;
      }
    }
    this.active.delete(key);
    this.cache.set(key, result);
    return result;
  }

  /**
   * The trait a generic type parameter is bounded by: the one bound of its innermost declaration that names a trait
   * inside the roots.
   *
   * @param f (File): the file.
   * @param offset (number): where the parameter is used.
   * @param name (string): the parameter.
   * @param local (boolean): whether a parameter a function declares itself counts, not only one it bounds.
   * @return (Sym | null): the trait, or null when no bound or several bounds name one.
   */
  bound(f: File, offset: number, name: string, local = true): Sym | null {
    let scope: Scope | null = this.scopeAt(f, offset);
    while (scope !== null) {
      const held = (scope.names.get(name) ?? []).filter(([kind]) => kind === "bound").map(([, b]) => b as Binding);
      const own = scope.decl !== null && FUNC_KINDS.has(scope.decl.kind) && held.some((b) => !b.value);
      if (own && !local) return null;
      if (held.length) {
        const found = held.filter((b) => b.value).map((b) => this.type(f, b.span.start, b.value.slice(5)));
        const traits = [...new Set(found.filter((t) => t !== null && t[0].kind === "interface").map((t) => t![0]))];
        return traits.length === 1 ? traits[0]! : null;
      }
      scope = scope.parent;
    }
    return null;
  }

  /**
   * What a field typed by one of its struct's generic parameters holds where it is used: the trait that names the
   * parameter's bound there.
   *
   * @param f (File): the file the field is used in.
   * @param offset (number): where it is used.
   * @param cls (Sym): the struct.
   * @param name (string): the field.
   * @return (Value | null): ["obj", trait], or null.
   */
  generic(f: File, offset: number, cls: Sym, name: string): Value | null {
    const held = cls.fields.get(name) ?? [];
    const param = held.length === 1 && held[0]![1].value.startsWith("type:") ? held[0]![1].value.slice(5) : "";
    if (!IDENT.test(param) || this.type(held[0]![0], held[0]![1].span.start, param) !== null) return null;
    const bound = this.bound(f, offset, param, false);
    return bound !== null ? ["obj", bound] : null;
  }

  /**
   * Resolve a qualified name whose head is bound in scope or is a module name.
   *
   * @param f (File): the file.
   * @param offset (number): where it is written.
   * @param segs (string[]): the segments.
   * @param types (boolean): skip variables for the head.
   * @return ([Value, string] | null): what it names and how, or null.
   */
  path(f: File, offset: number, segs: string[], types = false): [Value, string] | null {
    if (!segs.length) return null;
    const found = this.lookup(f, offset, segs[0]!, types);
    let current: Value | null = found !== null && found[0] !== "var" ? ([found[0], found[1]] as Value) : null;
    const how = found !== null ? found[2] : "import";
    let rest = segs.slice(1);
    const anchored = Object.hasOwn(f.m.anchors ?? {}, segs[0]!);
    if (current === null && Object.keys(f.m).length && (segs.length > 1 || anchored || f.r.traits)) {
      for (let k = Math.max(segs.length - 1, 1); k > 0; k--) {
        current = this.module(f, segs.slice(0, k).join(f.m.separator ?? "/"));
        if (current !== null) {
          rest = segs.slice(k);
          break;
        }
      }
    }
    for (const seg of rest) current = current !== null ? this.step(current, seg, types, f) : null;
    return current !== null ? [current, how] : null;
  }

  /**
   * Follow one segment of a qualified name from a module, a namespace, or a type.
   *
   * @param current (Value): ["sym", declaration] or ["mod", module].
   * @param seg (string): the segment.
   * @param types (boolean): whether the name is in a type position.
   * @param f (File | null): the file the name is written in, whose includes an open namespace is searched through.
   * @param args (number): the argument count when the segment is called, -1 otherwise.
   * @return (Value | null): what it names, or null.
   */
  step(current: Value, seg: string, types = false, f: File | null = null, args = -1): Value | null {
    if (current[0] === "mod") return this.member(current, seg, types);
    if (current[0] !== "sym") return null;
    const sym = current[1] as Sym;
    if (TYPE_KINDS.has(sym.kind) || (sym.kind === "namespace" && sym.file.r.lexical_members)) {
      const found = this.find(sym, seg, null, args);
      return found !== null ? ["sym", found] : null;
    }
    if (sym.kind === "namespace" && sym.file.r.namespaces) {
      const found = this.space(f ?? sym.file, `${dotted(sym.decl.qualified)}.${seg}`);
      return found !== null ? ["sym", found] : null;
    }
    for (const child of sym.file.syms) if (child.parent === sym && child.name === seg) return ["sym", child];
    const anchors = sym.file.m.anchors ?? {};
    const held = Object.keys(anchors).filter((k) => anchors[k] === "module");
    if (sym.kind === "namespace" && held.length && sym.parent === null)
      return this.member(this.module(sym.file, held[0]! + (sym.file.m.separator ?? "/") + sym.name), seg, types);
    return null;
  }

  /**
   * Resolve the bases a type names.
   *
   * @param cls (Sym): the type.
   * @return ([Sym, File, Binding, string][]): each base, the file and binding that name it, and how it was found.
   */
  basesOf(cls: Sym): [Sym, File, Binding, string][] {
    const key = `bases\0${cls.id}`;
    if (this.cache.has(key)) return this.cache.get(key) as [Sym, File, Binding, string][];
    if (this.active.has(key)) return [];
    this.active.add(key);
    const out: [Sym, File, Binding, string][] = [];
    for (const [f, b] of cls.bases) {
      let found =
        b.kind === "mixin"
          ? this.mixin(f, b)
          : b.value.startsWith("call:")
            ? this.factory(cls, f, b)
            : this.type(f, b.span.start, b.name);
      if (found !== null && b.kind === "base") {
        const name = b.name.split(/::|\.|\\/).pop()!;
        found = [this.twin(found[0], typeArgs(f.slice(b.span.start, b.span.end), name)), found[1]];
      }
      if (found !== null && found[0] !== cls && out.every((o) => o[0] !== found![0]))
        out.push([found[0], f, b, found[1]]);
    }
    this.active.delete(key);
    this.cache.set(key, cls.file.r.linearized ? out.reverse() : out);
    return this.cache.get(key) as [Sym, File, Binding, string][];
  }

  /**
   * The declaration of a type's name that takes a number of type parameters, for a generic and a plain type declared
   * under one name.
   *
   * @param sym (Sym): the type a name resolved to.
   * @param count (number): the number of type arguments written with the name.
   * @return (Sym): the declaration of the same name and scope with that many type parameters, else the type.
   */
  twin(sym: Sym, count: number): Sym {
    if (typeArgs(sym.decl.signature, sym.name) === count) return sym;
    for (const other of sym.file.syms) {
      if (other.name === sym.name && other.parent === sym.parent && TYPE_KINDS.has(other.kind)) {
        if (typeArgs(other.decl.signature, other.name) === count) return other;
      }
    }
    return sym;
  }

  /**
   * Resolve a mixin a type uses, such as a PHP trait or a Ruby module, to its declaration.
   *
   * @param f (File): the file the mixin is named in.
   * @param b (Binding): the mixin binding, whose name is the type or module.
   * @return ([Sym, string] | null): the mixin and how it was found, or null.
   */
  mixin(f: File, b: Binding): [Sym, string] | null {
    const found = this.type(f, b.span.start, b.name);
    if (found !== null) return found;
    const path = this.path(f, b.span.start, this.segments(f, b.name), true);
    const sym = path !== null && path[0][0] === "sym" ? path[0][1] : null;
    return sym !== null && sym.kind === "namespace" && path !== null ? [sym, path[1]] : null;
  }

  /**
   * Resolve a base written as a factory call to the class it returns or the argument its class extends.
   *
   * @param cls (Sym): the type that names the base.
   * @param f (File): the file the base is written in.
   * @param b (Binding): the base, whose value is "call:<callee>" and whose name lists the plain-name arguments.
   * @return ([Sym, string] | null): the base class and how the factory was found, or null.
   */
  factory(cls: Sym, f: File, b: Binding): [Sym, string] | null {
    const target = this.resolveCall(f, b.span.start, b.value.slice(5));
    const fn = target !== null && FUNC_KINDS.has(target[0].kind) ? target[0] : null;
    if (fn === null || fn.returns.startsWith("class:")) {
      const found = fn !== null ? this.type(fn.file, fn.decl.span.start, fn.returns.slice(6)) : null;
      return found !== null && target !== null ? [found[0], target[1]] : null;
    }
    const made = fn.results.length === 1 && fn.results[0]!.value.startsWith("extends:") ? fn.results[0]! : null;
    const names = made !== null && fn.sigs.length ? paramsOf(fn.sigs[0]!.value).map((p) => p[0]) : [];
    const args = b.name.split(",");
    const at = made !== null && names.includes(made.value.slice(8)) ? names.indexOf(made.value.slice(8)) : args.length;
    const found = at < args.length && args[at] ? this.type(f, b.span.start, args[at]!) : null;
    if (found === null || made === null || target === null) return null;
    for (const sym of fn.file.syms) {
      const inside = made.span.start <= sym.decl.span.start && sym.decl.span.start < made.span.end;
      if (sym.parent === fn && sym.kind === "method" && inside) cls.mixed.set(sym.name, sym);
    }
    return [found[0], target[1]];
  }

  /**
   * List the bases a super call in a type reaches: every base for an interface, else its non-interface bases.
   *
   * @param cls (Sym): the type.
   * @return (Sym[]): the bases, in the order the type names them.
   */
  supersOf(cls: Sym): Sym[] {
    return this.basesOf(cls)
      .map((b) => b[0])
      .filter((base) => cls.kind === "interface" || base.kind !== "interface");
  }

  /**
   * List the overloads of one type a call with a number of arguments can reach.
   *
   * @param current (Sym): the type.
   * @param name (string): the member name.
   * @param args (number): the argument count, or -1 when it is not known.
   * @return ([Sym[], Sym[]]): the overloads that accept the count, in declaration order, and every overload of the name
   *   the type declares.
   */
  fitting(current: Sym, name: string, args: number): [Sym[], Sym[]] {
    const member = current.members.get(name) ?? current.mixed.get(name);
    if (member === undefined || args < 0 || !current.file.r.overloads)
      return member !== undefined ? [[member], [member]] : [[], []];
    const group = current.overloads.get(name) ?? [member];
    return [group.filter((s) => this.accepts(s, args)), group];
  }

  /**
   * Whether the nearest type declares more than one overload the argument count fits, or a farther type declares one
   * with other parameter types, so the count alone cannot tell which one a call reaches.
   *
   * @param pending (Sym[]): the types still to visit.
   * @param seen (Sym[]): the types visited.
   * @param name (string): the member name.
   * @param args (number): the argument count.
   * @param fits (Sym[]): the overloads the nearest type declares that fit the count.
   * @return (boolean): true when the call is ambiguous.
   */
  rival(pending: Sym[], seen: Sym[], name: string, args: number, fits: Sym[]): boolean {
    if (args < 0 || !fits[0]!.file.r.overloads) return false;
    const mine = new Set(fits.map(paramTypes));
    if (mine.size > 1) return true;
    const queue = [...pending];
    const visited = [...seen];
    while (queue.length && visited.length < 64) {
      const current = queue.shift()!;
      if (visited.includes(current)) continue;
      visited.push(current);
      if (this.fitting(current, name, args)[0].some((s) => !mine.has(paramTypes(s)))) return true;
      queue.push(...this.basesOf(current).map((base) => base[0]), ...this.reopened(current));
    }
    return false;
  }

  /**
   * Whether a declaration's first parameter list accepts a number of arguments, when both are known.
   *
   * @param sym (Sym): the function, method, or class.
   * @param args (number): the argument count, -1 when it is not known.
   * @return (boolean): false only when the declaration's parameters are known and do not accept the count.
   */
  accepts(sym: Sym, args: number): boolean {
    if (args < 0 || !sym.sigs.length || !sym.file.r.overloads) return true;
    const [low, high] = counts(sym.sigs[0]!.value);
    return low <= args && args <= high;
  }

  /**
   * Find a member of a type, through its bases when it does not declare it, nearest first.
   *
   * @param cls (Sym): the type.
   * @param name (string): the member name.
   * @param wantStatic (boolean | null): keep only static members when true, only instance members when false, either
   *   when null.
   * @param args (number): the argument count of a call, which picks among overloads; -1 when it is not known.
   * @return (Sym | null): the member, the nearest type's only declaration of the name when no overload accepts the
   *   count, or null.
   */
  find(cls: Sym, name: string, wantStatic: boolean | null = null, args = -1): Sym | null {
    const seen: Sym[] = [];
    const pending = [cls];
    let nearest: Sym[] = [];
    while (pending.length && seen.length < 64) {
      const current = pending.shift()!;
      if (seen.includes(current)) continue;
      seen.push(current);
      const bases = this.basesOf(current);
      if (current.clashes.has(name)) return null;
      const [all, group] = this.fitting(current, name, args);
      const fits = all.filter((s) => wantStatic === null || s.decl.signature.startsWith("static ") === wantStatic);
      pending.push(...bases.map((base) => base[0]), ...this.reopened(current));
      if (fits.length) return this.rival(pending, seen, name, args, fits) ? null : fits[0]!;
      if (!nearest.length) nearest = group;
    }
    return nearest.length === 1 && wantStatic === null ? nearest[0]! : null;
  }

  /**
   * Find what calling an instance's member runs: the nearest method, or the function the nearest attribute holds.
   *
   * @param cls (Sym): the instance's class.
   * @param name (string): the member name.
   * @param args (number): the argument count of the call, which picks among overloads; -1 when it is not known.
   * @return (Sym | null): the member or function, or null when the attribute holds no one function.
   */
  method(cls: Sym, name: string, args = -1): Sym | null {
    const seen: Sym[] = [];
    const pending = [cls];
    let nearest: Sym[] = [];
    while (pending.length && seen.length < 64) {
      const current = pending.shift()!;
      if (seen.includes(current)) continue;
      seen.push(current);
      const bases = this.basesOf(current);
      if (current.clashes.has(name)) return null;
      const [fits, group] = this.fitting(current, name, args);
      if (fits.length) {
        const later = [...pending, ...bases.map((base) => base[0]), ...this.reopened(current)];
        return this.rival(later, seen, name, args, fits) ? null : fits[0]!;
      }
      if (group.length) {
        if (!nearest.length) nearest = group;
        pending.push(...bases.map((base) => base[0]), ...this.reopened(current));
        continue;
      }
      const held = current.fields.get(name);
      if (held?.length) {
        const key = `method\0${current.id}\0${name}`;
        if (this.active.has(key)) return null;
        this.active.add(key);
        const outcomes = held.map(([f, b]) => this.evaluate(f, b.span.start, b.value, 1));
        this.active.delete(key);
        const found =
          this.declared(
            held.map(([, b]) => b),
            outcomes,
          ) ?? this.agree(outcomes);
        return found !== null && found[0] === "sym" && FUNC_KINDS.has(found[1].kind) ? found[1] : null;
      }
      pending.push(...bases.map((base) => base[0]), ...this.reopened(current));
    }
    return nearest.length === 1 ? nearest[0]! : null;
  }

  /**
   * Whether a type or one of its bases defines a member name in more than one file, so a call is ambiguous.
   *
   * @param cls (Sym): the type.
   * @param name (string): the member name.
   * @return (boolean): true when the name is ambiguous on the type.
   */
  clashed(cls: Sym, name: string): boolean {
    const seen: Sym[] = [];
    const pending = [cls];
    while (pending.length && seen.length < 64) {
      const current = pending.shift()!;
      if (seen.includes(current)) continue;
      seen.push(current);
      if (current.clashes.has(name)) return true;
      pending.push(...this.basesOf(current).map((base) => base[0]));
    }
    return false;
  }

  /**
   * Whether a type or one of its bases assigns the attribute, overriding a declared table access.
   *
   * @param cls (Sym): the type.
   * @param name (string): the attribute name.
   * @return (boolean): whether the attribute is assigned on the type or a base.
   */
  assigned(cls: Sym, name: string): boolean {
    const seen: Sym[] = [];
    const pending = [cls];
    while (pending.length && seen.length < 64) {
      const current = pending.shift()!;
      if (seen.includes(current)) continue;
      seen.push(current);
      if (current.fields.has(name)) return true;
      pending.push(...this.basesOf(current).map((base) => base[0]));
    }
    return false;
  }

  /**
   * The type an attribute of a class holds, through its bases.
   *
   * @param cls (Sym): the class.
   * @param name (string): the attribute.
   * @param depth (number): the type-flow depth so far.
   * @return (Value | null): ["obj", class] or ["elems", class], or null.
   */
  field(cls: Sym, name: string, depth: number): Value | null {
    const seen: Sym[] = [];
    const pending = [cls];
    while (pending.length && seen.length < 64) {
      const current = pending.shift()!;
      if (seen.includes(current)) continue;
      seen.push(current);
      const held = current.fields.get(name) ?? [];
      const getter = current.members.get(name);
      const outcomes = held.map(([f, b]) =>
        b.value || getter === undefined || !FUNC_KINDS.has(getter.kind)
          ? this.evaluate(f, b.span.start, b.value, depth + 1)
          : this.returnsOf(getter, depth + 1),
      );
      const found =
        this.declared(
          held.map(([, b]) => b),
          outcomes,
        ) ?? this.agree(outcomes);
      if (held.length) return found !== null && (found[0] === "obj" || found[0] === "elems") ? found : null;
      pending.push(...this.basesOf(current).map((base) => base[0]));
    }
    return null;
  }

  /**
   * The one type the annotated bindings of a variable or attribute agree on, which every assignment keeps.
   *
   * @param held (Binding[]): its bindings.
   * @param outcomes ((Value | null)[]): what each binding holds.
   * @return (Value | null): the shared type, or null.
   */
  declared(held: Binding[], outcomes: (Value | null)[]): Value | null {
    return this.agree(
      outcomes.filter((_, i) => held[i]!.value.startsWith("type:") || held[i]!.value.startsWith("elems:")),
    );
  }

  /**
   * The one value a set of bindings agrees on, ignoring those that resolve to nothing.
   *
   * @param outcomes ((Value | null)[]): what each binding holds.
   * @return (Value | null): the shared value, or null when there is none or they disagree.
   */
  agree(outcomes: (Value | null)[]): Value | null {
    const found: Value[] = [];
    for (const outcome of outcomes) if (outcome !== null && !found.some((f) => same(f, outcome))) found.push(outcome);
    return found.length === 1 ? found[0]! : null;
  }

  /**
   * What a variable holds: the one value all of its bindings in the scope that binds it agree on.
   *
   * @param f (File): the file.
   * @param held (Binding[]): its bindings.
   * @param depth (number): the type-flow depth so far.
   * @return (Value | null): what it holds, or null.
   */
  variable(f: File, held: Binding[], depth: number): Value | null {
    const key = `var\0${f.sid}\0${held[0]!.span.start}`;
    const [cached, value] = this.hit(key, depth);
    if (cached) return value;
    this.deep = this.deep || depth > DEPTH;
    if (this.active.has(key) || depth > DEPTH) return null;
    const outer = this.begin(key);
    const outcomes: (Value | null)[] = [];
    for (const b of held) {
      let found = this.evaluate(f, b.span.start, b.value, depth + 1);
      if (b.kind === "loop") found = found !== null && found[0] === "elems" ? ["obj", found[1]] : null;
      else if (b.kind === "enter") {
        const method = found !== null && found[0] === "obj" ? this.find(found[1], "__enter__") : null;
        found = method !== null ? this.returnsOf(method, depth + 1) : null;
      }
      outcomes.push(found);
    }
    const declared = this.declared(held, outcomes);
    let result = declared ?? this.agree(outcomes);
    if (
      declared === null &&
      result !== null &&
      (result[0] === "sym" || held.some((b) => b.kind === "write" || !b.value))
    ) {
      const known = new Set(held.filter((_, i) => outcomes[i] !== null).map((b) => b.span.start));
      if (
        outcomes.some(
          (outcome, i) =>
            outcome === null && !known.has(held[i]!.span.start) && held[i]!.value !== `copy:${held[i]!.name}`,
        )
      )
        result = null;
    }
    return this.finish(key, outer, depth, result);
  }

  /**
   * Find the class an isinstance or instanceof check narrows a variable to at a use it guards.
   *
   * @param f (File): the file.
   * @param offset (number): where the variable is used.
   * @param name (string): the variable.
   * @param held (Binding[]): the bindings the use resolves to.
   * @return (Value | null): ["obj", class], or null when no check narrows it there.
   */
  narrowed(f: File, offset: number, name: string, held: Binding[]): Value | null {
    const guards = f.narrows.filter((b) => b.name === name && b.span.start <= offset && offset < b.span.end);
    if (!guards.length) return null;
    const guard = guards.reduce((best, b) => (b.span.start > best.span.start ? b : best));
    const at = guard.span.start - 1;
    const found = this.lookup(f, at, name);
    if (found === null || found[0] !== "var" || found[1][1][0] !== held[0]) return null;
    if (held.some((b) => guard.span.start <= b.span.start && b.span.start < guard.span.end)) return null;
    let scope: Scope | null = this.scopeAt(f, offset);
    const outer = this.scopeAt(f, at);
    while (scope !== outer) {
      if (scope === null || f.slice(scope.start, scope.start + 1) !== "{") return null;
      scope = scope.parent;
    }
    const cls = this.type(f, at, guard.value.slice(5));
    return cls !== null && cls[0].kind === "class" ? ["obj", cls[0]] : null;
  }

  /**
   * Evaluate a value descriptor written at an offset to what it holds.
   *
   * @param f (File): the file.
   * @param offset (number): where it is written.
   * @param desc (string): "type:", "elems:", "class:", "call:", "copy:", "path:", "part:", or "arg:" with its text.
   * @param depth (number): the type-flow depth so far.
   * @return (Value | null): what it holds, or null.
   */
  evaluate(f: File, offset: number, desc: string, depth: number): Value | null {
    if (depth > DEPTH || !desc) {
      this.deep = this.deep || !!desc;
      return null;
    }
    const [kind, , text] = partition(desc, ":");
    if (kind === "type" || kind === "elems" || kind === "class") {
      const found = this.type(f, offset, text);
      return found !== null ? [kind === "type" ? "obj" : kind === "elems" ? "elems" : "type", found[0]] : null;
    }
    if (kind === "part") {
      const [key, , source] = partition(text, ":");
      return this.part(this.evaluate(f, offset, source, depth + 1), key, depth + 1);
    }
    if (kind === "arg") {
      const parts = text.split(":");
      const slot: [number, number, number] = [Number(parts[0]), Number(parts[1]), Number(parts[2])];
      return this.contextual(f, Number(parts[3]), parts.slice(4).join(":"), slot);
    }
    if (kind === "call") {
      const target = this.resolveCall(f, offset, text, depth + 1, f.arities.get(`${offset}\0${text}`) ?? -1);
      if (target === null) return f.r.traits ? this.overloaded(f, offset, text, depth + 1) : null;
      if (TYPE_KINDS.has(target[0].kind)) return ["obj", target[0]];
      return FUNC_KINDS.has(target[0].kind) ? this.returnsOf(target[0], depth + 1) : null;
    }
    if (kind === "copy" && f.selfs.includes(text)) {
      const cls = this.classAt(f, offset);
      return cls !== null ? ["obj", cls] : null;
    }
    const segs = kind === "copy" || kind === "path" ? this.segments(f, text) : [];
    if (!segs.length) return null;
    if (kind === "copy") {
      const found = this.lookup(f, offset, segs[0]!);
      if (found === null) return null;
      if (found[0] !== "var") return [found[0], found[1]] as Value;
      return this.narrowed(f, offset, segs[0]!, found[1][1]) ?? this.variable(found[1][0], found[1][1], depth + 1);
    }
    const receiver = this.receiver(f, offset, segs.slice(0, -1), depth + 1);
    if (receiver !== null && receiver[0] === "obj") {
      if (this.assigned(receiver[1], segs[segs.length - 1]!))
        return this.field(receiver[1], segs[segs.length - 1]!, depth + 1);
      const found = this.find(receiver[1], segs[segs.length - 1]!);
      return found !== null ? ["sym", found] : null;
    }
    if (receiver !== null && receiver[0] === "type") {
      if (f.r.static) {
        const found = this.find(receiver[1], segs[segs.length - 1]!, true);
        return found !== null ? ["sym", found] : null;
      }
      if (this.assigned(receiver[1], segs[segs.length - 1]!)) return null;
    }
    return receiver !== null
      ? this.step(receiver[0] === "type" ? ["sym", receiver[1]] : receiver, segs[segs.length - 1]!)
      : null;
  }

  /**
   * What a call returns when its member is defined in several files, such as one trait method per impl: the one type
   * all of the definitions return.
   *
   * @param f (File): the file.
   * @param offset (number): where the call is.
   * @param callee (string): the callee as written.
   * @param depth (number): the type-flow depth so far.
   * @return (Value | null): ["obj", class] or another value every definition returns, or null.
   */
  overloaded(f: File, offset: number, callee: string, depth: number): Value | null {
    const segs = this.segments(f, callee);
    const receiver = segs.length > 1 ? this.receiver(f, offset, segs.slice(0, -1), depth) : null;
    const name = segs[segs.length - 1]!;
    const seen: Sym[] = [];
    const pending = receiver !== null && (receiver[0] === "obj" || receiver[0] === "type") ? [receiver[1]] : [];
    while (pending.length && seen.length < 64) {
      const current = pending.shift()!;
      if (seen.includes(current)) continue;
      seen.push(current);
      const clashed = current.clashes.get(name);
      if (clashed !== undefined) {
        const outcomes = clashed.map((sym) => this.returnsOf(sym, depth));
        return outcomes.includes(null) ? null : this.agree(outcomes);
      }
      if (current.members.has(name)) return null;
      pending.push(...this.basesOf(current).map((base) => base[0]));
    }
    return null;
  }

  /**
   * Find what one property or position of a value holds, through a spelled-out type or a class attribute.
   *
   * @param source (Value | null): the value.
   * @param key (string): the property name, or the position as digits.
   * @param depth (number): the type-flow depth so far.
   * @return (Value | null): ["obj", class] or ["elems", class], or null.
   */
  part(source: Value | null, key: string, depth: number): Value | null {
    if (source === null || !["obj", "elems", "shape"].includes(source[0])) return null;
    const sym = source[1] as Sym;
    const digits = /^[0-9]+$/.test(key);
    if (source[0] === "elems") return digits ? ["obj", sym] : null;
    const desc = sym.shape.get(key);
    if (desc !== undefined) {
      const found = this.evaluate(sym.file, sym.decl.span.start, desc, depth);
      return found !== null && (found[0] === "obj" || found[0] === "elems") ? found : null;
    }
    return source[0] === "obj" && !digits ? this.field(sym, key, depth) : null;
  }

  /**
   * List the parameter lists a call reaches: each overload it names, or its attribute's call signatures.
   *
   * @param f (File): the file.
   * @param at (number): where the call is.
   * @param callee (string): the callee as written.
   * @return ([File, number, string, string][]): (file, offset, parameter list, type parameter list) for each.
   */
  signatures(f: File, at: number, callee: string): [File, number, string, string][] {
    const target = this.resolveCall(f, at, callee);
    let sym = target !== null ? target[0] : null;
    if (sym !== null && TYPE_KINDS.has(sym.kind)) sym = this.find(sym, "__init__") ?? this.find(sym, "constructor");
    if (sym === null) {
      const held = this.segments(f, callee).length > 1 ? this.evaluate(f, at, `path:${callee}`, 0) : null;
      const owner = held !== null && held[0] === "obj" && held[1].kind === "interface" ? held[1] : null;
      return owner !== null ? owner.sigs.map((b) => [owner.file, b.span.start, b.value, b.name]) : [];
    }
    const one = sym;
    const group = one.file.syms.filter((s) => s.name === one.name && s.parent === one.parent && s.kind === one.kind);
    return group
      .filter((s) => FUNC_KINDS.has(s.kind))
      .flatMap((s) => s.sigs.map((b): [File, number, string, string] => [s.file, b.span.start, b.value, b.name]));
  }

  /**
   * Type a callback's parameter by the function type every fitting overload of the callee declares for it.
   *
   * @param f (File): the file.
   * @param at (number): where the call is.
   * @param callee (string): the callee as written.
   * @param slot ([number, number, number]): the callback's argument index, the argument count, and the parameter index.
   * @return (Value | null): ["obj", class], or null.
   */
  contextual(f: File, at: number, callee: string, slot: [number, number, number]): Value | null {
    const [index, count, position] = slot;
    const outcomes: (Value | null)[] = [];
    for (const [owner, offset, listed, generics] of this.signatures(f, at, callee)) {
      let params = paramsOf(listed);
      if (params.length && owner.selfs.includes(params[0]![0])) params = params.slice(1);
      const cut = params.findIndex((p) => p[2] === "...");
      if (cut >= 0) params = params.slice(0, cut + 1);
      const rest = params.length && params[params.length - 1]![2] === "..." ? params[params.length - 1]![1] : null;
      const fixed = rest !== null ? params.slice(0, -1) : params;
      const kind = index < fixed.length ? fixed[index]![1] : rest?.endsWith("[]") ? rest.slice(0, -2) : "";
      if (kind && fixed.filter((p) => p[2] === "").length <= count && (count <= fixed.length || rest !== null)) {
        const names: Names = new Map(paramsOf(generics, " extends ").map(([name]) => [name, null]));
        const found = this.hook(owner, offset, kind, position, names, 0);
        outcomes.push(found !== null ? ["obj", found] : null);
      }
    }
    return outcomes.length && !outcomes.includes(null) ? this.agree(outcomes) : null;
  }

  /**
   * Find the class a function type gives one of its parameters, through unions and type aliases.
   *
   * @param f (File): the file the type is written in.
   * @param offset (number): where it is written.
   * @param kind (string): the type as written.
   * @param position (number): the parameter index, or -1 for the class the type itself names.
   * @param names (Names): the type parameters in scope, each mapped to [text, file, offset, names] for the argument or
   *   default it stands for, or null when that is not known.
   * @param depth (number): the type-flow depth so far.
   * @return (Sym | null): the class, or null when the type gives the parameter no one known class.
   */
  hook(f: File, offset: number, kind: string, position: number, names: Names, depth: number): Sym | null {
    if (position < 0) {
      const desc = cleanType(kind);
      const name = desc.startsWith("type:") && depth <= DEPTH ? desc.slice(5) : "";
      const mapped = names.get(name) ?? null;
      if (names.has(name) || !name) {
        return mapped !== null ? this.hook(mapped[1], mapped[2], mapped[0], -1, mapped[3], depth + 1) : null;
      }
      const found = this.type(f, offset, name);
      return found !== null ? found[0] : null;
    }
    let t = pyStrip(kind);
    while (t.startsWith("(") && closeOf(t.replaceAll("=>", ARROW), 0) === t.length - 1) t = pyStrip(t.slice(1, -1));
    const params = signatureOf(t);
    if (depth > DEPTH || params !== null) {
      const held = params && position < params.length && params[position]![2] !== "..." ? params[position]! : null;
      return held !== null ? this.hook(f, offset, held[1], -1, names, depth + 1) : null;
    }
    const parts = splitTop(t.replaceAll("=>", ARROW), "|")
      .filter((p) => !NULLS.has(p))
      .map((p) => p.replaceAll(ARROW, "=>"));
    if (parts.length !== 1 || parts[0] !== t) {
      const outcomes = parts.map((p) => this.hook(f, offset, p, position, names, depth + 1));
      return outcomes.length && outcomes[0] !== null && outcomes.every((o) => o === outcomes[0]) ? outcomes[0]! : null;
    }
    const found = REFERENCE.exec(t);
    const mapped = found !== null ? (names.get(found[1]!) ?? null) : null;
    if (found === null || names.has(found[1]!)) {
      return mapped !== null ? this.hook(mapped[1], mapped[2], mapped[0], position, mapped[3], depth + 1) : null;
    }
    const path = this.path(f, offset, found[1]!.split("."), true);
    const sym = path !== null && path[0][0] === "sym" ? path[0][1] : null;
    if (sym === null || sym.alias === null) return null;
    const alias = sym.alias;
    const given = found[2] ? splitTop(found[2], ",") : [];
    const inner: Names = new Map();
    paramsOf(alias.name, " extends ").forEach(([name, , , fallback], i) => {
      inner.set(name, i < given.length ? [given[i]!, f, offset, names] : null);
      if (i >= given.length && fallback) inner.set(name, [fallback, sym.file, alias.span.start, inner]);
    });
    return this.hook(sym.file, alias.span.start, alias.value, position, inner, depth + 1);
  }

  /**
   * What a function returns: its declared return type, or the one type its return statements agree on.
   *
   * @param sym (Sym): the function.
   * @param depth (number): the type-flow depth so far.
   * @return (Value | null): ["obj", class], ["elems", class], ["type", class], or ["shape", function] for an object or
   *   tuple type it spells out, or null.
   */
  returnsOf(sym: Sym, depth: number): Value | null {
    const key = `returns\0${sym.id}`;
    const [cached, value] = this.hit(key, depth);
    if (cached) return value;
    this.deep = this.deep || depth > DEPTH;
    if (this.active.has(key) || depth > DEPTH) return null;
    const outer = this.begin(key);
    const f = sym.file;
    let result: Value | null = sym.returns
      ? this.evaluate(f, sym.decl.span.start, sym.returns, depth + 1)
      : sym.shape.size
        ? ["shape", sym]
        : this.agree(sym.results.map((b) => this.evaluate(f, b.span.start, b.value, depth + 1)));
    result = result !== null && ["obj", "elems", "type", "shape"].includes(result[0]) ? result : null;
    return this.finish(key, outer, depth, result);
  }

  /**
   * Split a callee or a path into names, reading a field prefix such as Ruby's @ as self.
   *
   * @param f (File): the file.
   * @param text (string): the text.
   * @return (string[]): the segments, or [] when one of them is not a plain name.
   */
  segments(f: File, text: string): string[] {
    let segs = text
      .replace(SPACES, "")
      .split(f.split)
      .filter((s) => s);
    const prefix = f.r.field_prefix;
    if (prefix && segs.length && segs[0]!.startsWith(prefix) && f.selfs.length) {
      segs = [f.selfs[0]!, segs[0]!.slice(prefix.length), ...segs.slice(1)];
    }
    const marks = f.r.suffixes ?? "";
    return segs.every((s) => IDENT.test(marks.includes(s[s.length - 1]!) ? s.slice(0, -1) : s)) ? segs : [];
  }

  /**
   * Evaluate the receiver of a member access: everything before its last segment.
   *
   * @param f (File): the file.
   * @param offset (number): where it is written.
   * @param segs (string[]): the receiver segments.
   * @param depth (number): the type-flow depth so far.
   * @param types (boolean): skip variables for the head, for a path whose head names a type or module.
   * @return (Value | null): ["obj" | "type" | "super", class], ["sym", namespace], or ["mod", module].
   */
  receiver(f: File, offset: number, segs: string[], depth: number, types = false): Value | null {
    const head = segs[0]!;
    let current: Value | null;
    const cls = f.selfs.includes(head) || f.supers.includes(head) ? this.classAt(f, offset) : null;
    if (cls !== null) {
      current = [f.supers.includes(head) ? "super" : head === "Self" ? "type" : "obj", cls];
    } else {
      let found = this.lookup(f, offset, head, types);
      const called = found !== null && found[0] === "sym" && FUNC_KINDS.has(found[1].kind);
      const owner = (found === null || called) && f.r.implicit_fields ? this.classAt(f, offset) : null;
      const implied = owner !== null && this.assigned(owner, head);
      if (implied) segs = [f.selfs[0]!, ...segs];
      const bound = found === null && !implied && f.r.traits ? this.bound(f, offset, head) : null;
      if (bound !== null) found = ["sym", bound, "scope"];
      if (found === null && !implied && Object.keys(f.m).length) {
        const path = this.path(f, offset, segs);
        found = path !== null ? ([path[0][0], path[0][1], path[1]] as Found) : null;
        segs = segs.slice(0, 1);
      }
      if (implied) current = ["obj", owner!];
      else if (found === null) return null;
      else {
        current =
          found[0] === "var"
            ? (this.narrowed(f, offset, head, found[1][1]) ?? this.variable(found[1][0], found[1][1], depth + 1))
            : ([found[0], found[1]] as Value);
      }
    }
    for (const seg of segs.slice(1)) {
      if (current === null || !["obj", "mod", "sym"].includes(current[0])) return null;
      if (current[0] === "obj") {
        const holder: Sym = current[1];
        current = this.part(current, seg, depth + 1) ?? (f.r.traits ? this.generic(f, offset, holder, seg) : null);
        continue;
      }
      current = this.step(current, seg, false, f);
      if (current !== null && current[0] === "var") current = this.variable(current[1][0], current[1][1], depth + 1);
    }
    if (current !== null && current[0] === "sym" && TYPE_KINDS.has(current[1].kind)) return ["type", current[1]];
    return current !== null && current[0] !== "elems" && current[0] !== "shape" ? current : null;
  }

  /**
   * Resolve a callee whose receiver is another call's result, such as make().render.
   *
   * @param f (File): the file.
   * @param offset (number): where the call is.
   * @param callee (string): the callee as written, with a ")" before its last segments.
   * @param depth (number): the type-flow depth so far.
   * @param args (number): the argument count of the call, -1 when it is not known.
   * @return ([Sym, string] | null): the member and "member", or null.
   */
  chain(f: File, offset: number, callee: string, depth: number, args = -1): [Sym, string] | null {
    const stripped = pyStrip(callee);
    const text = (NEW.test(stripped) ? pyStrip(stripped.slice(3)) : stripped).replace(SPACES, "");
    const close = text.lastIndexOf(")");
    const found = /^(?:\?\.|\.|->|::)(.+)$/.exec(text.slice(close + 1));
    if (!found || found[1]!.includes("(")) return null;
    let level = 0;
    let start = -1;
    for (let i = close; i >= 0; i--) {
      level += text[i] === ")" ? 1 : text[i] === "(" ? -1 : 0;
      if (level === 0) {
        start = i;
        break;
      }
    }
    let inner = start > 0 ? text.slice(0, start) : "";
    if (inner.endsWith("?.")) inner = inner.slice(0, -2);
    inner = inner.replace(/<[^()]*>$/, "");
    const segs = this.segments(f, found[1]!);
    if (!inner || !segs.length) return null;
    let receiver: Value | null;
    if (f.supers.includes(inner) || inner === "super") {
      const cls = this.classAt(f, offset);
      receiver = cls !== null ? ["super", cls] : null;
    } else {
      receiver = this.evaluate(f, offset, `call:${inner}`, depth + 1);
    }
    for (const seg of segs.slice(0, -1)) {
      receiver = receiver !== null && receiver[0] === "obj" ? this.field(receiver[1], seg, depth + 1) : null;
    }
    const last = segs[segs.length - 1]!;
    return (
      this.final(f, receiver, last, "member", args) ??
      this.extension(f, offset, receiver, last, args, receiver === null || receiver[0] === "obj")
    );
  }

  /**
   * Find the extension function a call on a value reaches: the one the file sees under the name whose receiver type is
   * the value's class or one of its bases, or names the value's declared type outside the roots, or when nothing is
   * known of the value's type and no type declares a member of the name, the only one.
   *
   * @param f (File): the file.
   * @param offset (number): where the call is.
   * @param receiver (Value | null): the evaluated receiver, null when its type is not known.
   * @param name (string): the member name.
   * @param args (number): the argument count, -1 when it is not known.
   * @param valued (boolean): whether the receiver is a value rather than a type, module, or unknown name.
   * @param hint (string): the type the value is declared with when that type is outside the roots, else "".
   * @return ([Sym, string] | null): the extension and "import", or null.
   */
  extension(
    f: File,
    offset: number,
    receiver: Value | null,
    name: string,
    args: number,
    valued: boolean,
    hint = "",
  ): [Sym, string] | null {
    if (!f.r.extensions || !valued) return null;
    const lang = f.model.source.language;
    const spaces = [...this.visible(f, offset)];
    let scope: Scope | null = this.scopeAt(f, offset);
    while (scope !== null) {
      spaces.push(...scope.stars.map((b) => b.value));
      scope = scope.parent;
    }
    spaces.push(...(this.globals.get(`${f.root}\0${lang}`) ?? []).map(([, b]) => b.value));
    const found = [...new Set(spaces)].flatMap((space) => this.extensions.get(`${lang}\0${space}`)?.get(name) ?? []);
    const held = this.lookup(f, offset, name);
    if (held !== null && held[0] === "sym" && held[1].decl.owner_type) found.push(held[1]);
    const chain: Sym[] = [];
    const pending = receiver !== null ? [receiver[1] as Sym] : [];
    while (pending.length && chain.length < 64) {
      const current = pending.shift()!;
      if (!chain.includes(current)) {
        chain.push(current);
        pending.push(...this.basesOf(current).map((base) => base[0]));
      }
    }
    const out: Sym[] = [];
    for (const sym of new Set(found)) {
      const [low, high] = sym.sigs.length ? counts(sym.sigs[0]!.value) : [0, UNBOUNDED];
      const shift = sym.decl.owner_type ? 0 : 1;
      if (args >= 0 && !(low <= args + shift && args + shift <= high)) continue;
      const written =
        sym.decl.owner_type || cleanType(paramType(splitTop(pyStrip(sym.sigs[0]!.value).slice(1, -1), ",")[0]!));
      const kind = this.type(sym.file, sym.decl.span.start, dropPrefix(written, "type:"));
      const last = dropPrefix(written, "type:").split(".").pop()!;
      if (receiver === null && hint) {
        if (kind === null && last === hint.split(".").pop()) out.push(sym);
      } else if ((receiver === null && !this.members(lang).has(name)) || (kind !== null && chain.includes(kind[0]))) {
        out.push(sym);
      }
    }
    return out.length === 1 ? [out[0]!, "import"] : null;
  }

  /**
   * The names a language's types declare as members, which a call on a value of unknown type could reach.
   *
   * @param lang (string): the language id.
   * @return (Set<string>): the member names.
   */
  members(lang: string): Set<string> {
    const key = `members\0${lang}`;
    if (!this.cache.has(key)) {
      const names = new Set<string>();
      for (const f of this.files) {
        if (f.model.source.language !== lang) continue;
        for (const sym of f.syms) {
          if (sym.parent === null || !TYPE_KINDS.has(sym.parent.kind)) continue;
          if (!(sym.sigs.length && extendsThis(sym.sigs[0]!.value))) names.add(sym.name);
        }
      }
      this.cache.set(key, names);
    }
    return this.cache.get(key) as Set<string>;
  }

  /**
   * Find the member a call names on its evaluated receiver.
   *
   * @param f (File): the file.
   * @param receiver (Value | null): the receiver.
   * @param member (string): the last segment of the callee.
   * @param how (string): how the receiver was bound.
   * @param args (number): the argument count of the call, -1 when it is not known.
   * @return ([Sym, string] | null): the target and how it was found, or null.
   */
  final(f: File, receiver: Value | null, member: string, how: string, args = -1): [Sym, string] | null {
    if (receiver === null) return null;
    const [kind, value] = receiver;
    if (kind === "obj") {
      const found = this.method(value, member, args);
      return found !== null ? [found, "member"] : null;
    }
    if (kind === "super") {
      for (const base of this.supersOf(value)) {
        const hit = this.find(base, member, null, args);
        if (hit !== null) return [hit, "member"];
      }
      return null;
    }
    if (kind === "type" && (f.r.constructors ?? []).includes(member)) return [value, how];
    if (kind === "type" && f.r.static) {
      const found = this.find(value, member, true, args);
      return found !== null ? [found, how] : null;
    }
    const step = this.step([kind === "type" ? "sym" : kind, value] as Value, member, false, f, args);
    return step !== null && step[0] === "sym" ? [step[1], how] : null;
  }

  /**
   * Resolve a callee to the declaration it calls, or refuse when scopes, imports, and types do not determine it.
   *
   * @param f (File): the file.
   * @param offset (number): where the call is.
   * @param callee (string): the callee as written.
   * @param depth (number): the type-flow depth so far.
   * @param args (number): the argument count of the call, -1 when it is not known.
   * @return ([Sym, string] | null): the target and how it was found ("scope", "import", or "member").
   */
  resolveCall(f: File, offset: number, callee: string, depth = 0, args = -1): [Sym, string] | null {
    if (depth > DEPTH) {
      this.deep = true;
      return null;
    }
    if (callee.includes(")")) return this.chain(f, offset, callee, depth, args);
    const mark = f.r.absolute;
    if (mark && callee.startsWith(mark)) {
      const segs = this.segments(f, callee);
      if (segs.length < 2) {
        const hit = segs.length ? this.space(f, segs[0]!) : null;
        return hit !== null ? [hit, "scope"] : null;
      }
      const found: Value | null = this.absolute(f, segs.slice(0, -1));
      const receiver: Value | null = found !== null && TYPE_KINDS.has(found[1].kind) ? ["type", found[1]] : found;
      return this.final(f, receiver, segs[segs.length - 1]!, "scope", args);
    }
    const top = !IDENT.test(callee) ? this.topSym(f, callee) : null;
    if (top !== null) return [top, "scope"];
    const segs = this.segments(f, callee);
    if (!segs.length) {
      const found = INDEXED.exec(callee.replace(SPACES, ""));
      return found ? this.extension(f, offset, null, found[1]!, args, true) : null;
    }
    const cls = this.classAt(f, offset);
    if (segs.length === 1) {
      const name = segs[0]!;
      if (cls !== null && f.supers.includes(name)) {
        const bases = this.supersOf(cls);
        return bases.length ? [bases[0]!, "member"] : null;
      }
      if (cls !== null && f.selfs.includes(name) && f.r.private_class_scope) return [cls, "member"];
      const local = cls !== null && f.r.implicit ? this.lookup(f, offset, name) : null;
      if (local !== null && local[0] === "sym" && local[1].parent !== null) {
        const nested = FUNC_KINDS.has(local[1].parent.kind) && FUNC_KINDS.has(local[1].kind);
        if (nested && local[1].decl.span.start <= offset && this.accepts(local[1], args)) return [local[1], "scope"];
      }
      if (cls !== null && f.r.implicit && !f.r.lexical_members) {
        const member = this.find(cls, name, null, args);
        const fitted = member === null || this.accepts(member, args);
        const outer = fitted ? null : (this.topSym(f, name) ?? this.packageOf(f, name, offset));
        if (outer !== null && !outer.decl.owner_type && this.accepts(outer, args)) return [outer, "scope"];
        if (member !== null) return [member, "member"];
        if (this.clashed(cls, name)) return null;
      }
      let held = f.r.lexical_members ? this.declAt(f, offset) : null;
      while (held !== null) {
        const member = TYPE_KINDS.has(held.kind) || held.kind === "namespace" ? this.find(held, name) : null;
        if (member !== null) return [member, "member"];
        held = TYPE_KINDS.has(held.kind) || held.kind === "namespace" ? null : (held.owner ?? held.parent);
      }
      if ((f.r.builtins ?? []).includes(name)) return null;
      const found = this.lookup(f, offset, name);
      if (found !== null && found[0] === "var") {
        const held = this.variable(found[1][0], found[1][1], depth + 1);
        return held !== null && held[0] === "sym" ? [held[1], "scope"] : null;
      }
      if (found !== null && f.r.lexical_members && found[0] === "sym" && found[1].parent !== null) return null;
      if (found !== null && found[0] === "sym" && found[1].home !== null && f.r.overloads) {
        const group = (found[1].home.names.get(name) ?? []).filter(([kind]) => kind === "sym").map(([, v]) => v as Sym);
        let fits = group.filter((s) => this.accepts(s, args));
        if (!fits.length) fits = group.length === 1 ? group : [];
        const first = fits[0];
        const same = fits.every(
          (s) =>
            s.parent === first!.parent &&
            TYPE_KINDS.has(s.kind) === TYPE_KINDS.has(first!.kind) &&
            paramTypes(s) === paramTypes(first!),
        );
        return first !== undefined && same ? [first, found[2]] : null;
      }
      return found !== null && found[0] === "sym" ? [found[1], found[2]] : null;
    }
    const head = segs[0]!;
    let how = "member";
    const types = !!f.r.traits && LEAD_PATH.test(callee);
    if (!f.selfs.includes(head) && !f.supers.includes(head)) {
      const found = this.lookup(f, offset, head, types);
      how = found !== null && found[0] === "var" ? "member" : found !== null ? found[2] : "import";
    }
    const receiver = this.receiver(f, offset, segs.slice(0, -1), depth + 1, types);
    let valued = receiver !== null && receiver[0] === "obj";
    let hint = "";
    if (receiver === null && f.r.extensions) {
      const known: Found | null = !f.selfs.includes(head) ? this.lookup(f, offset, head) : ["var", [f, []], ""];
      const owner = known === null ? this.classAt(f, offset) : null;
      const held = owner !== null ? (owner.fields.get(head) ?? []) : [];
      valued = (known !== null && known[0] === "var") || held.length > 0;
      const written = new Set(
        (valued && known !== null ? (known[1] as Held)[1] : held.map(([, b]) => b)).map((b) => b.value),
      );
      const only = [...written][0] ?? "";
      hint = segs.length === 2 && written.size === 1 && only.startsWith("type:") ? only.slice(5) : "";
    }
    const last = segs[segs.length - 1]!;
    return this.final(f, receiver, last, how, args) ?? this.extension(f, offset, receiver, last, args, valued, hint);
  }

  /**
   * Add a notice for an import that names a top-level runtime package of the index but no indexed file.
   *
   * @param f (File): the importing file.
   * @param ref (ModuleRef): the import, which resolved to no file.
   */
  unresolved(f: File, ref: ModuleRef): void {
    const head = ref.specifier.split(f.m.separator ?? "/")[0]!;
    if (f.m.packages === undefined || (f.m.stdlib ?? []).includes(head)) return;
    if (!this.cache.has("packages")) {
      const dirs = new Set(
        this.files
          .filter((o) => (o.m.packages ?? []).slice(0, 1).includes(basename(o.path)))
          .map((o) => `${o.root}\0${o.dir}`),
      );
      const tops = this.files.filter(
        (o) => o.dir && dirs.has(`${o.root}\0${o.dir}`) && !dirs.has(`${o.root}\0${dirname(o.dir)}`),
      );
      this.cache.set("packages", new Set(tops.map((o) => basename(o.dir))));
    }
    if (!(this.cache.get("packages") as Set<string>).has(head)) return;
    const line = ref.span.line;
    const message = `line ${line} imports ${ref.specifier}, which names the package ${head} in the index but no indexed file; calls through it are not linked`;
    const notice: CodeNotice = { path: f.sid, line, code: "unresolved_import", message };
    f.model.notices.push(notice);
  }

  /**
   * Link the code around each function a file passes or assigns by name to that function with REFERENCES.
   *
   * @param f (File): the file.
   * @return (ResolvedEdge[]): the edges, in document order.
   */
  references(f: File): ResolvedEdge[] {
    const out: ResolvedEdge[] = [];
    for (const ref of f.model.references ?? []) {
      const found = this.resolveCall(f, ref.at, ref.name);
      if (found === null || !FUNC_KINDS.has(found[0].kind)) continue;
      const holder = this.declAt(f, ref.at);
      out.push({
        source_id: f.sid,
        from_id: holder !== null ? holder.id : f.model.id,
        type: "REFERENCES",
        to_id: found[0].id,
        span: ref.span,
        excerpt: ref.excerpt,
        resolution: found[1],
      });
    }
    return out;
  }

  /**
   * Say how well a client call settles the endpoint it matches, by the weakest thing it leaves open.
   *
   * @param f (File): the file.
   * @param request (Request): the client call.
   * @return (string): "name" when the client is a parameter, variable, or indexed declaration that only shares the
   *   library's name, "method" when the method is unknown, "host" when the URL names a host, or "route".
   */
  requested(f: File, request: Request): string {
    let scope: Scope | null = this.scopeAt(f, request.at);
    while (
      scope !== null &&
      (!scope.names.has(request.client) || (scope.decl !== null && TYPE_KINDS.has(scope.decl.kind)))
    )
      scope = scope.parent;
    const entries = request.client && scope !== null ? scope.names.get(request.client)! : [];
    if (entries.length && !entries.some(([kind, b]) => kind === "import" && this.importOf(f, b as Binding) === null))
      return "name";
    return !request.method ? "method" : request.host ? "host" : "route";
  }

  /**
   * Resolve every import, base, call, function reference, route handler, and client call of the project.
   *
   * @return (ResolvedEdge[]): the edges, file by file in path order, each in document order.
   */
  edges(): ResolvedEdge[] {
    const heritage = new Map<string, ResolvedEdge[]>();
    for (const owner of this.files) {
      for (const sym of owner.syms) {
        for (const [base, f, b, how] of sym.bases.length ? this.basesOf(sym) : []) {
          const type = base.kind === "interface" && sym.kind !== "interface" ? "IMPLEMENTS" : "EXTENDS";
          const edge = {
            source_id: f.sid,
            from_id: sym.id,
            type,
            to_id: base.id,
            span: b.span,
            excerpt: f.slice(b.span.start, b.span.end),
            resolution: how,
          };
          heritage.set(f.sid, [...(heritage.get(f.sid) ?? []), edge]);
        }
      }
    }
    const mappings = new Map<Sym, Binding>();
    for (const f of this.files)
      for (const b of f.model.bindings) if (b.kind === "mapping" && b.owner !== null) mappings.set(f.syms[b.owner]!, b);
    const out: ResolvedEdge[] = [];
    const endpoints = new Map<string, [string, string, string[]]>();
    for (const f of this.files) {
      for (const r of f.model.routes) endpoints.set(`${r.id}\u0000${r.method}`, [r.id, r.method, r.path.split("/")]);
    }
    for (const [sym, b] of mappings)
      out.push({
        source_id: sym.file.sid,
        from_id: sym.id,
        type: "MAPS",
        to_id: `table:${sym.id.slice(sym.id.indexOf(":") + 1)}`,
        span: b.span,
        excerpt: sym.file.slice(b.span.start, b.span.end),
        resolution: "declaration",
      });
    for (const f of this.files) {
      const model = f.model;
      const reexports = new Set(model.bindings.filter((b) => b.kind === "reexport").map((b) => b.span.start));
      for (const ref of model.modules) {
        const targets = [...this.filesOf(f, ref.specifier, ref.relative)];
        const direct = targets.length > 0;
        for (const b of model.bindings) {
          if (b.kind !== "import" || b.span.start < ref.span.start || b.span.start >= ref.span.end) continue;
          const found = this.importOf(f, b);
          const named = !direct && found !== null && found[0] === "sym" && (found[1] as Sym).kind !== "namespace";
          const prop = !direct && found !== null && found[0] === "var";
          const files =
            found !== null && found[0] === "mod"
              ? (found[1][2] as File[])
              : named
                ? [(found[1] as Sym).file]
                : prop
                  ? [(found[1] as Held)[0]]
                  : [];
          for (const target of files) {
            if (!targets.includes(target)) targets.push(target);
          }
        }
        if (!targets.length) this.unresolved(f, ref);
        const type = reexports.has(ref.span.start) ? "REEXPORTS" : "IMPORTS";
        for (const target of targets) {
          if (target === f) continue;
          out.push({
            source_id: f.sid,
            from_id: model.id,
            type,
            to_id: target.model.id,
            span: ref.span,
            excerpt: ref.excerpt,
            resolution: "path",
          });
        }
      }
      out.push(...(heritage.get(f.sid) ?? []));
      for (const call of model.calls) {
        const segs = mappings.size ? this.segments(f, call.callee) : [];
        if (segs.length >= 2 && call.caller !== null && FUNC_KINDS.has(model.declarations[call.caller]!.kind)) {
          const manager = segs.length >= 3 && ["objects", "query"].includes(segs.at(-2)!) ? segs.at(-2)! : "";
          const receiver = this.receiver(f, call.span.start, manager ? segs.slice(0, -2) : segs.slice(0, -1), 0);
          const sym = receiver !== null && ["obj", "type"].includes(receiver[0]) ? (receiver[1] as Sym) : null;
          const mapping = sym === null ? undefined : mappings.get(sym);
          const attr = manager || segs.at(-1)!;
          if (mapping !== undefined && sym !== null && this.find(sym, attr) === null && !this.assigned(sym, attr)) {
            const mode = mapping.value;
            const reads: Record<string, string[]> = {
              query: ["all", "first", "get", "filter", "filter_by", "count"],
              objects: ["all", "get", "filter", "exclude", "count", "first"],
              static: ["findAll", "findOne", "findByPk", "count"],
              record: ["find", "find_by", "where", "all", "count"],
            };
            const writes: Record<string, string[]> = {
              query: ["update", "delete"],
              objects: ["create", "update", "get_or_create", "update_or_create"],
              static: ["create", "update", "destroy"],
              record: ["create", "update", "destroy", "delete"],
            };
            const allowed = ["objects", "query"].includes(mode)
              ? manager === mode && (mode !== "objects" || receiver![0] === "type")
              : !manager && receiver![0] === "type";
            let type =
              allowed && reads[mode]?.includes(segs.at(-1)!)
                ? "READS"
                : allowed && writes[mode]?.includes(segs.at(-1)!)
                  ? "WRITES"
                  : "";
            if (
              !manager &&
              receiver![0] === "obj" &&
              ["objects", "record"].includes(mode) &&
              (mode === "objects" ? ["save", "delete"] : ["save", "delete", "destroy"]).includes(segs.at(-1)!)
            )
              type = "WRITES";
            if (type)
              out.push({
                source_id: f.sid,
                from_id: model.declarations[call.caller]!.id,
                type,
                to_id: `table:${sym.id.slice(sym.id.indexOf(":") + 1)}`,
                span: call.span,
                excerpt: call.excerpt,
                resolution: "member",
              });
          }
        }
        let found = this.resolveCall(f, call.span.start, call.callee, 0, call.args);
        if (found === null && NEW.test(call.excerpt)) found = this.type(f, call.span.start, call.callee);
        if (found === null || found[0].kind === "namespace" || (found[0].kind === "type" && f.r.traits)) continue;
        const [target, how] = found;
        out.push({
          source_id: f.sid,
          from_id: call.caller !== null ? model.declarations[call.caller]!.id : model.id,
          type: TYPE_KINDS.has(target.kind) ? "CONSTRUCTS" : "CALLS",
          to_id: target.id,
          span: call.span,
          excerpt: call.excerpt,
          resolution: how,
        });
      }
      out.push(...this.references(f));
      for (const route of model.routes) {
        const found = route.handler ? this.resolveCall(f, route.at, route.handler) : null;
        const how = found !== null && FUNC_KINDS.has(found[0].kind) ? found[1] : "";
        const handler = found !== null && how ? found[0] : this.declAt(f, route.at);
        out.push({
          source_id: f.sid,
          from_id: handler !== null ? handler.id : model.id,
          type: "EXPOSES",
          to_id: route.id,
          span: route.span,
          excerpt: route.excerpt,
          resolution: how,
        });
      }
      const settled = new Map<string, Set<string>>();
      const requested: [string, string, Request][] = [];
      for (const request of model.requests) {
        const reached = new Set(
          [...endpoints.values()].filter(([, m, segs]) => fits(request, m, segs)).map(([id]) => id),
        );
        if (reached.size !== 1) continue;
        const source = this.declAt(f, request.at)?.id ?? model.id;
        const target = [...reached][0]!;
        const key = `${source}\0${target}`;
        settled.set(key, (settled.get(key) ?? new Set<string>()).add(this.requested(f, request)));
        requested.push([source, target, request]);
      }
      for (const [source, target, request] of requested) {
        out.push({
          source_id: f.sid,
          from_id: source,
          type: "REQUESTS",
          to_id: target,
          span: request.span,
          excerpt: request.excerpt,
          resolution: strongest(settled.get(`${source}\0${target}`)!),
        });
      }
    }
    return out;
  }
}

/**
 * Resolve calls, imports, and inheritance across a parsed project into edges between its entities.
 *
 * A module reference is linked to the indexed files it names, and a call only when lexical scopes, imports, and
 * declared or inferred types determine its target; any other call stays a call site. Nothing is matched by a name's
 * spelling alone.
 *
 * @param project (ProjectModel): the parsed project, with entity ids assigned.
 * @return (ResolvedEdge[]): the resolved edges, each attributed to the file whose text states it.
 */
export function resolve(project: ProjectModel): ResolvedEdge[] {
  return new Resolver(project).edges();
}
