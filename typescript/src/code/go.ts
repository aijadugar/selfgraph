import { posix } from "node:path";
import type { Node } from "web-tree-sitter";
import { tables } from "./languages.js";
import type { FileModel, ResolvedEdge } from "./model.js";

const NEST = 32;
const REACH = 64;
const TRIES = 1_000_000;
const BLOCKED = -1;
const NAMED = ["type_identifier", "qualified_type", "generic_type"];
const SPECS = ["type_spec", "type_alias"];
const [BASIC, SYSTEMS, MACHINES] = (["basic", "systems", "machines"] as const).map(
  (key) => new Set(tables("go").resolve!.structural![key].split(" ")),
) as [Set<string>, Set<string>, Set<string>];
const SAME = new Map([
  ["byte", "uint8"],
  ["rune", "int32"],
]);
const LENGTH = /^(?:0|[1-9][0-9]*)$/;
const WORDS = /[^A-Za-z0-9_]+/;
const VERSION = /^v[0-9]+$/;
const IGNORED = /\bignore\b/;
const EXPORTED = /^\p{Lu}/u;

type Read = (node: Node) => string;

interface GoExpr {
  kind: string;
  text: string;
  parts: GoExpr[];
}

interface GoType {
  at: number;
  name: string;
  form: string;
  hidden: Set<string>;
  local: boolean;
  generic: boolean;
  target: GoExpr | null;
  fields: string[];
  embeds: (GoExpr | null)[];
  methods: [string, GoExpr | null][];
}

interface GoMethod {
  name: string;
  owner: string;
  hidden: Set<string>;
  signature: GoExpr | null;
}

export interface GoFile {
  package: string;
  condition: string;
  broken: boolean;
  dotted: boolean;
  imports: [string, string][];
  types: GoType[];
  methods: GoMethod[];
}

const expression = (kind: string, text = "", parts: GoExpr[] = []): GoExpr => ({ kind, text, parts });

/**
 * The named children of a node, without comments.
 *
 * @param node (Node | null): the node.
 * @return (Node[]): the children.
 */
function items(node: Node | null): Node[] {
  return (node?.namedChildren ?? []).filter((c): c is Node => c !== null && c.type !== "comment");
}

/**
 * The children of a node held by a field.
 *
 * @param node (Node): the node.
 * @param name (string): the field.
 * @return (Node[]): the children.
 */
function fielded(node: Node, name: string): Node[] {
  return node.childrenForFieldName(name).filter((c): c is Node => c !== null);
}

/**
 * Read a written type into the parts that decide whether two types are identical.
 *
 * @param node (Node | null): the type node.
 * @param text (Read): returns a node's text.
 * @param depth (number): how deep the type is nested in another.
 * @return (GoExpr | null): the type, or null for one that is not compared, such as a struct with fields.
 */
function readExpr(node: Node | null, text: Read, depth = 0): GoExpr | null {
  if (node === null || depth > NEST || node.hasError) return null;
  const kind = node.type;
  if (kind === "type_identifier") return expression("name", text(node));
  if (kind === "qualified_type") {
    const names = [node.childForFieldName("package"), node.childForFieldName("name")];
    return expression("qual", names.flatMap((n) => (n !== null ? [text(n)] : [])).join("."));
  }
  if (kind === "interface_type" || kind === "struct_type") {
    const held = kind === "interface_type" ? items(node) : items(node).flatMap(items);
    return held.length ? null : expression("empty", kind);
  }
  if (kind === "function_type") return readSignature(node, text, depth + 1);
  if (kind === "parenthesized_type" || kind === "type_elem") {
    const held = items(node);
    return held.length === 1 ? readExpr(held[0]!, text, depth + 1) : null;
  }
  const found = partsOf(node, text);
  const parts = found?.[1].map((n) => readExpr(n, text, depth + 1)) ?? [null];
  const known = parts.filter((p) => p !== null);
  return known.length === parts.length ? expression(kind, found![0], known) : null;
}

/**
 * The types a composite type is made of.
 *
 * @param node (Node): the type node.
 * @param text (Read): returns a node's text.
 * @return ([string, (Node | null)[]] | null): the length or direction that is part of the type, and the type nodes, or
 *     null for a type that is not compared.
 */
function partsOf(node: Node, text: Read): [string, (Node | null)[]] | null {
  const held = (name: string) => node.childForFieldName(name);
  switch (node.type) {
    case "generic_type":
      return ["", [held("type"), ...items(held("type_arguments"))]];
    case "pointer_type":
      return ["", items(node)];
    case "slice_type":
      return ["", [held("element")]];
    case "map_type":
      return ["", [held("key"), held("value")]];
    case "channel_type":
      return [node.children.map((c) => (c === null || c.isNamed ? "" : c.type)).join(""), [held("value")]];
    case "array_type": {
      const length = held("length");
      const mark = length !== null ? text(length) : "";
      return LENGTH.test(mark) ? [mark, [held("element")]] : null;
    }
    default:
      return null;
  }
}

/**
 * Read the parameter and result types of a function type, a method, or an interface's method.
 *
 * @param node (Node): the node that holds the parameters and the result.
 * @param text (Read): returns a node's text.
 * @param depth (number): how deep the type is nested in another.
 * @return (GoExpr | null): the function type, or null when one of its types is not compared.
 */
function readSignature(node: Node, text: Read, depth = 0): GoExpr | null {
  const taken = readSide(node.childForFieldName("parameters"), text, depth);
  const given = readSide(node.childForFieldName("result"), text, depth);
  if (taken === null || given === null) return null;
  return expression("function", "", [expression("parameters", "", taken), expression("result", "", given)]);
}

/**
 * Read the types of a parameter list, one per parameter, or of a single result.
 *
 * @param listed (Node | null): the list or the type.
 * @param text (Read): returns a node's text.
 * @param depth (number): how deep the function type is nested in another.
 * @return (GoExpr[] | null): the types, or null when one of them is not compared.
 */
function readSide(listed: Node | null, text: Read, depth: number): GoExpr[] | null {
  if (listed === null) return [];
  if (listed.hasError) return null;
  const parts: GoExpr[] = [];
  for (const item of listed.type === "parameter_list" ? items(listed) : [listed]) {
    const variadic = item.type === "variadic_parameter_declaration";
    const declared = variadic || item.type === "parameter_declaration";
    const held = readExpr(declared ? item.childForFieldName("type") : item, text, depth + 1);
    if (held === null) return null;
    const count = declared ? Math.max(1, fielded(item, "name").length) : 1;
    const part = variadic ? expression("variadic", "", [held]) : held;
    for (let i = 0; i < count; i++) parts.push(part);
  }
  return parts;
}

/**
 * The names of the type parameters a type, function, or generic receiver declares.
 *
 * @param node (Node): the declaration node.
 * @param text (Read): returns a node's text.
 * @return (string[]): the names.
 */
function parameters(node: Node, text: Read): string[] {
  const out = items(node.childForFieldName("type_parameters")).flatMap((item) => fielded(item, "name").map(text));
  const kind = receiver(node);
  return kind?.type === "generic_type" ? out.concat(items(kind.childForFieldName("type_arguments")).map(text)) : out;
}

/**
 * The type a method's receiver names, without its pointer and parentheses.
 *
 * @param node (Node): the method node.
 * @return (Node | null): the type node, or null when the node has no receiver.
 */
function receiver(node: Node): Node | null {
  let kind = items(node.childForFieldName("receiver"))[0]?.childForFieldName("type") ?? null;
  for (let i = 0; i < NEST; i++) {
    if (kind === null || (kind.type !== "pointer_type" && kind.type !== "parenthesized_type")) break;
    kind = items(kind)[0] ?? null;
  }
  return kind;
}

/**
 * Describe the build a file belongs to: the system and machine in its name, whether it is a test, and its build
 * constraint.
 *
 * @param path (string): the file's path.
 * @param comments (string[]): the comments above its package clause.
 * @return (string): the description, "" for a file that is in every build.
 */
function buildOf(path: string, comments: string[]): string {
  const words = posix.basename(path).split(".", 1)[0]!.split("_").slice(1);
  const parts: string[] = [];
  if (words[words.length - 1] === "test") {
    parts.push("test");
    words.pop();
  }
  const last = words[words.length - 1] ?? "";
  if (words.length > 1 && SYSTEMS.has(words[words.length - 2]!) && MACHINES.has(last)) {
    parts.push(words.slice(-2).join("_"));
  } else if (SYSTEMS.has(last) || MACHINES.has(last)) parts.push(last);
  const marked = comments.filter((c) => c.startsWith("//go:build ") || c.startsWith("// +build "));
  return [...parts, ...marked.map((c) => c.trim())].join(";");
}

/**
 * Read a type declaration: what it embeds, its field names, and the methods an interface lists.
 *
 * @param node (Node): the type_spec or type_alias node.
 * @param at (number): the index of its declaration.
 * @param text (Read): returns a node's text.
 * @param hidden (Set<string> | null): the names a type declared in a function cannot settle, null at the top level.
 * @return (GoType): the type.
 */
function readType(node: Node, at: number, text: Read, hidden: Set<string> | null): GoType {
  const params = parameters(node, text);
  const name = node.childForFieldName("name");
  let held = node.childForFieldName("type");
  for (let i = 0; i < NEST && held?.type === "parenthesized_type"; i++) held = items(held)[0] ?? null;
  const written = held?.type === "struct_type" ? "struct" : held?.type === "interface_type" ? "interface" : "other";
  const form = node.type === "type_alias" ? "alias" : written;
  const out: GoType = {
    at,
    name: name !== null ? text(name) : "",
    form,
    hidden: new Set([...params, ...(hidden ?? [])]),
    local: hidden !== null,
    generic: params.length > 0,
    target: null,
    fields: [],
    embeds: [],
    methods: [],
  };
  if (held === null || form === "alias" || form === "other") {
    out.target = readExpr(held, text);
    if (form === "other" && out.target === null && (held === null || NAMED.includes(held.type))) {
      out.form = "struct";
      out.embeds = [null];
    }
    return out;
  }
  if (held.hasError) out.embeds.push(null);
  for (const item of form === "interface" ? items(held) : items(held).flatMap(items)) readItem(item, text, out);
  return out;
}

/**
 * Read one line of a struct or an interface into its type: fields, an embedded type, or a method.
 *
 * @param item (Node): the field_declaration, type_elem, or method_elem node.
 * @param text (Read): returns a node's text.
 * @param out (GoType): the type, added to.
 * @return (void): nothing.
 */
function readItem(item: Node, text: Read, out: GoType): void {
  const named = fielded(item, "name").map(text);
  if (item.type === "method_elem") {
    for (const name of named) out.methods.push([name, readSignature(item, text)]);
  } else if (item.type === "type_elem") {
    const inner = items(item);
    out.embeds.push(inner.length === 1 && NAMED.includes(inner[0]!.type) ? readExpr(inner[0]!, text) : null);
  } else if (item.type === "field_declaration") {
    for (const name of named) out.fields.push(name);
    if (named.length) return;
    const whole = readExpr(item.childForFieldName("type"), text);
    out.embeds.push(whole);
    const base = whole?.parts[0] ?? whole;
    if (base !== null) out.fields.push(base.text.slice(base.text.lastIndexOf(".") + 1));
  }
}

/**
 * Read what decides which interfaces a Go file's types satisfy: its types, methods, imports, and build.
 *
 * @param root (Node): the root node.
 * @param specs ([Node, number][]): the file's declarations with their nodes, in document order.
 * @param path (string): the file's path.
 * @param text (Read): returns a node's text.
 * @return (GoFile): the file's types and methods.
 */
export function readTypes(root: Node, specs: [Node, number][], path: string, text: Read): GoFile {
  const out: GoFile = {
    package: "",
    condition: "",
    broken: root.hasError,
    dotted: false,
    imports: [],
    types: [],
    methods: [],
  };
  const top = readHeader(root, path, text, out);
  const types = specs.filter(([node]) => SPECS.includes(node.type));
  const local = new Set<string>();
  for (const [node] of types) {
    if (!top.has(node.startIndex)) for (const n of fielded(node, "name")) local.add(text(n));
  }
  for (const [node] of specs) {
    if (SPECS.includes(node.type)) continue;
    const params = parameters(node, text);
    for (const name of params) local.add(name);
    const kind = receiver(node);
    const base = kind?.type === "generic_type" ? kind.childForFieldName("type") : kind;
    const name = node.childForFieldName("name");
    if (base === null || name === null) continue;
    const signature = readSignature(node, text);
    out.methods.push({ name: text(name), owner: text(base), hidden: new Set(params), signature });
  }
  for (const [node, at] of types) out.types.push(readType(node, at, text, top.has(node.startIndex) ? null : local));
  return out;
}

/**
 * Read a file's package, build, and imports.
 *
 * @param root (Node): the root node.
 * @param path (string): the file's path.
 * @param text (Read): returns a node's text.
 * @param out (GoFile): the file, added to.
 * @return (Set<number>): where each type declared at the top level starts.
 */
function readHeader(root: Node, path: string, text: Read, out: GoFile): Set<number> {
  const comments: string[] = [];
  const top = new Set<number>();
  for (const node of root.namedChildren) {
    if (node?.type === "comment" && !out.package) comments.push(text(node));
    else if (node?.type === "package_clause") out.package = items(node).map(text).join("");
    else if (node?.type === "type_declaration") for (const spec of items(node)) top.add(spec.startIndex);
    else if (node?.type === "import_declaration") {
      for (const item of items(node).flatMap((c) => (c.type === "import_spec_list" ? items(c) : [c]))) {
        const name = item.childForFieldName("name");
        const held = item.childForFieldName("path");
        if (held !== null) out.imports.push([name !== null ? text(name) : "", text(held).slice(1, -1)]);
      }
    }
  }
  out.dotted = out.imports.some(([name]) => name === ".");
  out.condition = buildOf(path, comments);
  return top;
}

interface Source {
  model: FileModel;
  go: GoFile;
  package: string;
  imports: Map<string, string | null> | null;
}

interface Decl {
  order: number;
  package: string;
  file: Source | null;
  type: GoType;
  condition: string;
}

type Level = [Decl | null, boolean][];
type Count = [number, string] | null;

const ERROR = expression("function", "", [
  expression("parameters"),
  expression("result", "", [expression("basic", "string")]),
]);

/**
 * Make the stand-in declaration of a predeclared type.
 *
 * @param name (string): the type's name.
 * @param form (string): "interface" or "other".
 * @param methods ([string, GoExpr | null][]): the methods it lists.
 * @return (Decl): the declaration.
 */
function predeclared(name: string, form: string, methods: [string, GoExpr | null][] = []): Decl {
  const type = { at: -1, name, form, hidden: new Set<string>(), local: false, generic: false, target: null };
  return { order: -1, package: "", file: null, type: { ...type, fields: [], embeds: [], methods }, condition: "" };
}

const push = <K, V>(table: Map<K, V[]>, key: K, value: V): void => {
  const held = table.get(key);
  if (held === undefined) table.set(key, [value]);
  else held.push(value);
};

/**
 * The name a method is matched by, which holds its package when it is not exported.
 *
 * @param pkg (string): the package.
 * @param name (string): the method name.
 * @return (string): the key.
 */
const keyOf = (pkg: string, name: string): string => (EXPORTED.test(name) ? name : `${pkg} ${name}`);

/**
 * The package a file belongs to: its folder and package name, and the file itself when builds ignore it.
 *
 * @param model (FileModel): the file.
 * @param go (GoFile): its types.
 * @return (string): the package.
 */
function packageOf(model: FileModel, go: GoFile): string {
  const alone = IGNORED.test(go.condition) ? model.source.path : "";
  return `${model.source.root}:${posix.dirname(model.source.path)}:${go.package}:${alone}`;
}

const fewer = (a: Count, b: Count): Count => (a === null || (b !== null && b[0] < a[0]) ? b : a);

const repeated = (held: Decl[]): boolean => new Set(held.map((d) => d.condition)).size < held.length;

/**
 * Take what a type names out of its type arguments and, for a type that a struct embeds, its pointer.
 *
 * @param expr (GoExpr | null): the type as written.
 * @param embedded (boolean): whether a struct embeds it.
 * @return (GoExpr | null): the type it names.
 */
function unwrapped(expr: GoExpr | null, embedded: boolean): GoExpr | null {
  const held = embedded && expr?.kind === "pointer_type" ? (expr.parts[0] ?? null) : expr;
  return held?.kind === "generic_type" ? (held.parts[0] ?? null) : held;
}

class Types {
  readonly sources: Source[] = [];
  readonly decls = new Map<string, Decl[]>();
  readonly types: Decl[] = [];
  readonly methods = new Map<string, Map<string, [string, number][]>>();
  readonly broken = new Set<string>();
  readonly ids = new Map<string, number>();
  readonly aliases = new Map<string, number>();
  readonly owned = new Map<Decl, Map<string, number>>();
  readonly spread = new Map<Decl, Decl[] | null>();
  readonly reached = new Map<Decl, Level[]>();
  readonly checked = new Map<Decl, Map<Decl, boolean>>();
  readonly error = predeclared("error", "interface", [["Error", ERROR]]);
  readonly any = predeclared("any", "interface");
  readonly basic = predeclared("", "other");

  constructor(
    files: FileModel[],
    readonly locate: (model: FileModel, path: string) => FileModel[] | null,
  ) {
    for (const model of files) {
      const go = model.go;
      if (go === undefined) continue;
      const source: Source = { model, go, package: packageOf(model, go), imports: null };
      this.sources.push(source);
      if (go.broken) this.broken.add(source.package);
      for (const type of go.types) {
        const decl = { order: this.types.length, package: source.package, file: source, type, condition: go.condition };
        this.types.push(decl);
        if (!type.local) push(this.decls, `${source.package}\0${type.name}`, decl);
      }
    }
    for (const source of this.sources) {
      for (const method of source.go.methods) {
        const sig = this.identity(method.signature, source, method.hidden);
        const owner = this.base(source.package, method.owner);
        if (!this.methods.has(owner)) this.methods.set(owner, new Map());
        push(this.methods.get(owner)!, keyOf(source.package, method.name), [source.go.condition, sig ?? BLOCKED]);
      }
    }
  }

  /**
   * The type a method's receiver names, through aliases of a type in the same package.
   *
   * @param pkg (string): the package.
   * @param name (string): the receiver's type name.
   * @return (string): the package and name of the type.
   */
  base(pkg: string, name: string): string {
    let found = name;
    for (let i = 0; i < REACH; i++) {
      const held = this.decls.get(`${pkg}\0${found}`) ?? [];
      let target = held.length === 1 && held[0]!.type.form === "alias" ? held[0]!.type.target : null;
      if (target?.kind === "pointer_type") target = target.parts[0]!;
      if (target === null || target.kind !== "name") break;
      found = target.text;
    }
    return `${pkg}\0${found}`;
  }

  /**
   * The package a qualifier names in a file: an indexed one, or the import path of one outside the roots.
   *
   * @param source (Source): the file.
   * @param name (string): the qualifier as written.
   * @return (string | null): the package, or null when the imports do not settle it.
   */
  imported(source: Source, name: string): string | null {
    if (source.imports === null) source.imports = this.importsOf(source);
    return source.imports.get(name) ?? null;
  }

  /**
   * Name the packages a file imports, by the names the file uses for them: the one an import gives, the one an indexed
   * package declares, else the last part of the path, or a word of it as in "go-redis" or "yaml.v3".
   *
   * @param source (Source): the file.
   * @return (Map<string, string | null>): each name's package, or null when it is not settled.
   */
  importsOf(source: Source): Map<string, string | null> {
    const settled = new Map<string, string | null>();
    const guessed = new Map<string, string | null>();
    const loose = new Map<string, string | null>();
    for (const [local, path] of source.go.imports) {
      const [pkg, known] = this.located(source, path);
      if (local || known) settled.set(local || known, pkg);
      if (local || known || pkg === null) continue;
      const parts = path.split("/");
      const versioned = parts.length > 1 && VERSION.test(parts[parts.length - 1]!);
      const last = parts[parts.length - (versioned ? 2 : 1)]!;
      const words = last.split(WORDS);
      const table = words.length === 1 ? guessed : loose;
      for (const w of words) table.set(w, table.has(w) && table.get(w) !== pkg ? null : pkg);
    }
    return new Map([...loose, ...guessed, ...settled]);
  }

  /**
   * Find the package an import path names.
   *
   * @param source (Source): the importing file.
   * @param path (string): the import path.
   * @return ([string | null, string]): the package, or null when it is not settled, and its name when it is known.
   */
  located(source: Source, path: string): [string | null, string] {
    if (path === "C") return [null, path];
    const files = this.locate(source.model, path);
    if (files === null || (!files.length && path.startsWith("."))) return [null, ""];
    if (!files.length) return [`path ${path}`, ""];
    const found = new Map<string, string>();
    for (const m of files) {
      if (m.go === undefined || m.source.path.endsWith("_test.go") || IGNORED.test(m.go.condition)) continue;
      found.set(packageOf(m, m.go), m.go.package);
    }
    const named = [...found].filter(([, name]) => name !== "main");
    const held = named.length ? named : [...found];
    return held.length === 1 ? held[0]! : [null, ""];
  }

  /**
   * Number a type so that two written types get one number only when they are identical.
   *
   * @param expr (GoExpr | null): the type as written.
   * @param source (Source): the file it is written in.
   * @param hidden (Set<string>): the names it cannot settle there, such as type parameters.
   * @param depth (number): how deep the type is nested, aliases included.
   * @return (number | null): the number, or null when the source does not settle the type.
   */
  identity(expr: GoExpr | null, source: Source, hidden: Set<string>, depth = 0): number | null {
    if (expr === null || depth > REACH) return null;
    if (expr.kind === "name") {
      return hidden.has(expr.text) ? null : this.named(source, source.package, expr.text, depth);
    }
    if (expr.kind === "qual") {
      const dot = expr.text.indexOf(".");
      const found = this.imported(source, expr.text.slice(0, dot));
      return found !== null ? this.named(null, found, expr.text.slice(dot + 1), depth) : null;
    }
    const parts: (number | null)[] = [];
    let last: GoExpr | null = null;
    for (const part of expr.parts) {
      parts.push(part === last ? parts[parts.length - 1]! : this.identity(part, source, hidden, depth + 1));
      last = part;
    }
    return parts.includes(null) ? null : this.number(`${expr.kind} ${expr.text} ${parts.join(",")}`);
  }

  number(text: string): number {
    let id = this.ids.get(text);
    if (id === undefined) {
      id = this.ids.size;
      this.ids.set(text, id);
    }
    return id;
  }

  /**
   * Number a named type: the one its package declares, through aliases, or a predeclared one.
   *
   * @param source (Source | null): the file that names it without a qualifier, or null for a qualified name.
   * @param pkg (string): the package.
   * @param name (string): the type name.
   * @param depth (number): how deep the type is nested, aliases included.
   * @return (number | null): the number, or null when the source does not settle the type.
   */
  named(source: Source | null, pkg: string, name: string, depth: number): number | null {
    const key = `${pkg}\0${name}`;
    const held = this.decls.get(key) ?? [];
    if (!held.length && source !== null) {
      if (name === "any") return this.number("empty interface_type ");
      if (BASIC.has(name) || SAME.has(name)) return this.number(`basic ${SAME.get(name) ?? name} `);
      if (name === "comparable" || (source.go.dotted && EXPORTED.test(name))) return null;
    }
    if (repeated(held)) return null;
    const own = this.number(`named ${pkg} ${name}`);
    const origin = held[0];
    if (held.length !== 1 || origin === undefined || origin.type.form !== "alias" || origin.file === null) return own;
    if (origin.type.generic) return null;
    if (!this.aliases.has(key)) {
      this.aliases.set(key, own);
      this.aliases.set(key, this.identity(origin.type.target, origin.file, origin.type.hidden, depth + 1) ?? own);
    }
    return this.aliases.get(key)!;
  }

  /**
   * Find the declaration an embedded type or a defined type's source names, through aliases.
   *
   * @param written (GoExpr | null): the type as written in a declaration.
   * @param from (Decl): the declaration.
   * @param embedded (boolean): whether a struct embeds it, so that an alias of a pointer names what it points to.
   * @return (Decl | null): the declaration, a stand-in for a predeclared type, or null when it is not indexed or not
   *     settled.
   */
  find(written: GoExpr | null, from: Decl, embedded = false): Decl | null {
    let expr = written;
    let at = from;
    for (let i = 0; i < REACH; i++) {
      expr = unwrapped(expr, embedded);
      if (expr === null || at.file === null) return null;
      if (expr.kind === "empty" && expr.text === "interface_type") return this.any;
      if (expr.kind !== "name" && expr.kind !== "qual") return this.basic;
      const place = this.place(expr, at);
      if (place === null) return null;
      const held = this.decls.get(place) ?? [];
      if (!held.length && expr.kind === "name") return this.stand(expr.text);
      const fits = held.filter((d) => d.condition === "" || d.condition === from.condition);
      if (fits.length !== 1) return null;
      if (fits[0]!.type.form !== "alias") return fits[0]!;
      at = fits[0]!;
      expr = at.type.target;
    }
    return null;
  }

  /**
   * The package and name a type written in a declaration refers to.
   *
   * @param expr (GoExpr): the type, a plain or qualified name.
   * @param at (Decl): the declaration.
   * @return (string | null): the package and name, or null when they are not settled.
   */
  place(expr: GoExpr, at: Decl): string | null {
    if (at.file === null) return null;
    if (expr.kind === "name") return at.type.hidden.has(expr.text) ? null : `${at.file.package}\0${expr.text}`;
    const dot = expr.text.indexOf(".");
    const found = this.imported(at.file, expr.text.slice(0, dot));
    return found !== null ? `${found}\0${expr.text.slice(dot + 1)}` : null;
  }

  /**
   * The stand-in for a predeclared type.
   *
   * @param name (string): the type's name.
   * @return (Decl | null): the stand-in, or null when the name is not predeclared.
   */
  stand(name: string): Decl | null {
    if (name === "error") return this.error;
    if (name === "any") return this.any;
    return BASIC.has(name) || SAME.has(name) ? this.basic : null;
  }

  /**
   * The declaration that spells out a type's structure, following types defined from other types.
   *
   * @param decl (Decl): the type.
   * @return (Decl | null): the declaration, or null when it is not indexed or not settled.
   */
  under(decl: Decl): Decl | null {
    let current = decl;
    for (let i = 0; i < REACH; i++) {
      const target = current.type.target;
      if (current.type.form !== "other" || target === null || !["name", "qual", "generic_type"].includes(target.kind)) {
        return current;
      }
      const found = this.find(target, current);
      if (found === null) return null;
      current = found;
    }
    return null;
  }

  /**
   * The interfaces whose listed methods make up an interface: itself and those it embeds.
   *
   * @param decl (Decl): the interface, or a type defined from one.
   * @return (Decl[] | null): the interfaces, or null for a constraint or one that embeds a type that is not indexed.
   */
  members(decl: Decl): Decl[] | null {
    const known = this.spread.get(decl);
    if (known !== undefined) return known;
    this.spread.set(decl, null);
    const out: Decl[] = [];
    const pending: (Decl | null)[] = [decl];
    while (pending.length) {
      const found = pending.pop()!;
      const held = found !== null ? this.under(found) : null;
      if (held === null || held.type.form !== "interface" || out.length >= REACH) return null;
      if (out.includes(held)) continue;
      out.push(held);
      for (const e of held.type.embeds) pending.push(this.find(e, held));
    }
    this.spread.set(decl, out);
    return out;
  }

  /**
   * The methods an interface lists itself, with their numbered signatures.
   *
   * @param decl (Decl): the interface.
   * @return (Map<string, number>): each method's signature, -1 when it is not settled.
   */
  listed(decl: Decl): Map<string, number> {
    let out = this.owned.get(decl);
    if (out === undefined) {
      out = new Map();
      for (const [name, sig] of decl.type.methods) {
        const found = this.identity(sig, decl.file ?? this.sources[0]!, decl.type.hidden);
        const key = keyOf(decl.package, name);
        out.set(key, found === null || (out.get(key) ?? found) !== found ? BLOCKED : found);
      }
      this.owned.set(decl, out);
    }
    return out;
  }

  /**
   * The types a type's methods come from, by embedding depth: itself, what it embeds, what those embed.
   *
   * @param decl (Decl): the type.
   * @return (Level[]): per depth, each type once and whether it is embedded there more than once; null stands for a
   *     type that is not indexed or not settled, and ends the list.
   */
  levels(decl: Decl): Level[] {
    const known = this.reached.get(decl);
    if (known !== undefined) return known;
    const out: Level[] = [[[decl, false]]];
    const seen = new Set<Decl | null>([decl]);
    while (!seen.has(null)) {
      const found = this.below(out[out.length - 1]!, seen);
      if (!found.size) break;
      for (const base of seen.size + found.size <= REACH ? found.keys() : [null]) seen.add(base);
      out.push(seen.has(null) ? [...found, [null, false]] : [...found]);
    }
    this.reached.set(decl, out);
    return out;
  }

  /**
   * The types embedded one level deeper.
   *
   * @param level (Level): the types of a level.
   * @param seen (Set<Decl | null>): the types of every level so far.
   * @return (Map<Decl | null, boolean>): each new type, and whether it is embedded there more than once.
   */
  below(level: Level, seen: Set<Decl | null>): Map<Decl | null, boolean> {
    const found = new Map<Decl | null, boolean>();
    for (const [held, several] of level) {
      const under = held !== null ? this.under(held) : null;
      if (under?.type.form !== "struct") continue;
      for (const expr of under.type.embeds) {
        const base = this.find(expr, under, true);
        if (!seen.has(base) && base !== this.basic && base !== this.any) found.set(base, several || found.has(base));
      }
    }
    return found;
  }

  /**
   * What a type itself holds under a method name, not counting what it embeds in a struct.
   *
   * @param decl (Decl | null): the type, or null for one that is not known.
   * @param key (string): the method name, with its package when it is not exported.
   * @param condition (string): the build of the type whose methods are collected.
   * @return ([number | null, boolean]): the method's signature, -1 for a field or a method that is not settled, or
   *     null when it holds nothing of that name; and whether it is in that build.
   */
  provided(decl: Decl | null, key: string, condition: string): [number | null, boolean] {
    if (decl === null) return [BLOCKED, true];
    const under = this.under(decl);
    if (under?.type.form === "interface") {
      const members = this.members(decl);
      if (members === null) return [BLOCKED, true];
      for (const m of members) {
        const sig = this.listed(m).get(key);
        if (sig !== undefined) return [sig, true];
      }
      return [null, true];
    }
    const held = decl.type.local ? [] : (this.methods.get(`${decl.package}\0${decl.type.name}`)?.get(key) ?? []);
    const fits = held.filter(([where]) => where === "" || where === condition);
    if (!fits.length) {
      if (under === null || this.broken.has(decl.package)) return [BLOCKED, true];
      if (under.type.fields.some((name) => keyOf(under.package, name) === key)) return [BLOCKED, true];
    }
    const found = new Set((fits.length ? fits : held).map(([, sig]) => sig));
    return [found.size > 1 ? BLOCKED : ([...found][0] ?? null), fits.length > 0];
  }

  /**
   * Find a method of a type as a selector does: at the shallowest depth that holds the name, when only one type there
   * does. A method of another build may hide it there, so it has to have the same signature.
   *
   * @param decl (Decl): the type.
   * @param key (string): the method name, with its package when it is not exported.
   * @return (number | null): the method's signature, or null when it has none or the source does not settle it.
   */
  lookup(decl: Decl, key: string): number | null {
    const nearer = new Set<number>();
    for (const level of this.levels(decl)) {
      const hits: number[] = [];
      let settled = false;
      for (const [held, several] of level) {
        const [found, here] = this.provided(held, key, decl.condition);
        if (found === null) continue;
        hits.push(...(several ? [found, found] : [found]));
        settled ||= here;
      }
      for (const sig of hits) nearer.add(sig);
      if (hits.length > 1 || nearer.size > 1 || nearer.has(BLOCKED)) return null;
      if (settled) return hits[0]!;
    }
    return null;
  }

  /**
   * Whether a type has every method an interface lists itself.
   *
   * @param decl (Decl): the type.
   * @param member (Decl): the interface.
   * @return (boolean): true when each one is there with the same signature.
   */
  holds(decl: Decl, member: Decl): boolean {
    let known = this.checked.get(decl);
    if (known === undefined) {
      known = new Map();
      this.checked.set(decl, known);
    }
    let found = known.get(member);
    if (found === undefined) {
      found = [...this.listed(member)].every(([key, sig]) => this.lookup(decl, key) === sig);
      known.set(member, found);
    }
    return found;
  }

  /**
   * The types that can satisfy an interface: not an alias, an interface, or a type one build declares twice.
   *
   * @return (Decl[]): the types, in order.
   */
  concrete(): Decl[] {
    return this.types.filter((decl) => {
      if (decl.type.form === "alias" || decl.type.form === "interface") return false;
      if (!decl.type.local && repeated(this.decls.get(`${decl.package}\0${decl.type.name}`)!)) return false;
      return this.under(decl)?.type.form !== "interface";
    });
  }

  /**
   * Index the types by the methods they declare or list, and by the types they embed.
   *
   * @param concrete (Decl[]): the types that can satisfy an interface.
   * @return ([Map<string, Decl[]>, Map<Decl, Decl[]>]): the types per method name and signature, and the types that
   *     embed each type.
   */
  indexed(concrete: Decl[]): [Map<string, Decl[]>, Map<Decl, Decl[]>] {
    const holders = new Map<string, Decl[]>();
    const above = new Map<Decl, Decl[]>();
    const faces = this.types.filter((d) => d.type.form === "interface" || d.type.form === "other");
    for (const decl of [...faces, this.error]) {
      for (const member of this.members(decl) ?? []) if (member !== decl) push(above, member, decl);
      for (const [key, sig] of this.listed(decl)) push(holders, `${key}\0${sig}`, decl);
    }
    for (const decl of concrete) {
      const under = this.under(decl);
      for (const expr of under?.type.embeds ?? []) {
        const base = this.find(expr, under!, true);
        if (base !== null) push(above, base, decl);
      }
      if (decl.type.local) continue;
      for (const [key, entries] of this.methods.get(`${decl.package}\0${decl.type.name}`) ?? []) {
        for (const sig of new Set(entries.map((e) => e[1]))) push(holders, `${key}\0${sig}`, decl);
      }
    }
    return [holders, above];
  }

  /**
   * The method an interface lists itself that the fewest types can have.
   *
   * @param member (Decl): the interface.
   * @param counts (Map<string, number>): how many types can have each method, by its name and signature.
   * @return (Count): the count and the method, or null when the interface lists none.
   */
  rarest(member: Decl, counts: Map<string, number>): Count {
    let least: Count = null;
    for (const [key, sig] of this.listed(member)) {
      const entry = `${key}\0${sig}`;
      least = fewer(least, [sig === BLOCKED ? 0 : counts.get(entry)!, entry]);
    }
    return least;
  }

  /**
   * Pair each type with the interfaces it satisfies, trying only the types that hold an interface's rarest method.
   *
   * @return ([Decl, Decl][]): each type and interface, in the order of the types, then the interfaces.
   */
  pairs(): [Decl, Decl][] {
    const concrete = this.concrete();
    const [holders, above] = this.indexed(concrete);
    const allowed = new Set(concrete);
    const tops = new Map<Decl, Decl[]>();
    const counts = new Map<string, number>();
    for (const [entry, held] of holders) {
      let count = 0;
      for (const decl of held) {
        const found = tops.get(decl) ?? aboveAll(decl, above).filter((d) => allowed.has(d));
        tops.set(decl, found);
        count += found.length;
      }
      counts.set(entry, count);
    }
    const rarest = new Map<Decl, Count>();
    const out: [Decl, Decl][] = [];
    let tries = 0;
    for (const face of this.types) {
      if (!["interface", "other"].includes(face.type.form) || face.type.generic) continue;
      const members = this.members(face) ?? [];
      for (const m of members) if (!rarest.has(m)) rarest.set(m, this.rarest(m, counts));
      const best = members.map((m) => rarest.get(m)!).reduce(fewer, null);
      tries += best?.[0] ?? 0;
      if (best === null || best[0] === 0 || tries > TRIES) continue;
      for (const decl of new Set(holders.get(best[1])!.flatMap((d) => tops.get(d)!))) {
        const apart = decl.condition && face.condition && decl.condition !== face.condition;
        if (!apart && members.every((m) => this.holds(decl, m))) out.push([decl, face]);
      }
    }
    return out.sort(([a, x], [b, y]) => a.order - b.order || x.order - y.order);
  }
}

/**
 * List a type and every type that embeds it, directly or through others.
 *
 * @param start (Decl): the type.
 * @param above (Map<Decl, Decl[]>): the types that embed each type.
 * @return (Decl[]): the types, nearest first.
 */
function aboveAll(start: Decl, above: Map<Decl, Decl[]>): Decl[] {
  const seen = new Set([start]);
  let level = [start];
  for (let i = 0; i < REACH && level.length; i++) {
    const next = new Set<Decl>();
    for (const held of level) for (const up of above.get(held) ?? []) if (!seen.has(up)) next.add(up);
    for (const up of next) seen.add(up);
    level = [...next];
  }
  return [...seen];
}

/**
 * Link each Go type to the interfaces its methods satisfy, quoting the line that declares the type.
 *
 * @param files (FileModel[]): the parsed files, in path order, with ids assigned.
 * @param locate ((model: FileModel, path: string) => FileModel[] | null): returns the indexed files an import path
 *     names from a file, or null when it could name more than one package.
 * @return (ResolvedEdge[]): the IMPLEMENTS edges, in the order of the types.
 */
export function satisfied(
  files: FileModel[],
  locate: (model: FileModel, path: string) => FileModel[] | null,
): ResolvedEdge[] {
  if (files.every((f) => f.go === undefined)) return [];
  return new Types(files, locate).pairs().flatMap(([decl, face]) => {
    if (decl.file === null || face.file === null) return [];
    const held = decl.file.model.declarations[decl.type.at]!;
    return {
      source_id: decl.file.model.source.source_id,
      from_id: held.id,
      type: "IMPLEMENTS",
      to_id: face.file.model.declarations[face.type.at]!.id,
      span: held.span,
      excerpt: held.signature,
      resolution: "methods",
    };
  });
}
