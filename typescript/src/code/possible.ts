import { basename } from "node:path";
import type { Node, Query } from "web-tree-sitter";
import { comparePy, pyStrip } from "../internal/py.js";
import type { Binding, CallSite, FileModel, ResolvedEdge } from "./model.js";
import type { File, Held, Resolver, Sym } from "./resolve.js";

export const MAX_POSSIBLE = 64;
const DEPTH = 16;
const HANDLERS = ["identifier", "member_expression"];
const THIS = /^this(?![A-Za-z0-9_$])/;
const RECORDS = ["struct_specifier", "union_specifier", "class_specifier"];
const SCALARS = ["primitive_type", "sized_type_specifier", "enum_specifier"];
const PARAMETERS = ["parameter_declaration", "optional_parameter_declaration"];
const WRAPPED = new Map([
  ["array_declarator", "["],
  ["pointer_declarator", "*"],
  ["function_declarator", "("],
  ["reference_declarator", "&"],
]);
const PLAIN_MEMBERS = new Set([
  "comment",
  "access_specifier",
  "alias_declaration",
  "using_declaration",
  "type_definition",
  "template_declaration",
  "friend_declaration",
  "static_assert_declaration",
  "preproc_def",
  "preproc_function_def",
]);
const VALUES = new Map([
  ["compound_literal_expression", "whole"],
  ["string_literal", "string"],
  ["concatenated_string", "string"],
]);
const CONDITIONAL = /(?<![^\n])[ \t]*#[ \t]*(?:if|el|endif)/g;
const SCALAR = "scalar";

interface SourceText {
  readonly text: string;
  offset(index: number): number;
  node(node: Node): string;
}

interface Signal {
  verb: string;
  emitter: string;
  event: string;
  handler: string;
  start: number;
  end: number;
}

export interface Emitters {
  kind: "emitters";
  calls: Signal[];
  until: Map<number, number>;
  hoisted: Map<string, Map<number, number>>;
}

interface TypeRef {
  kind: string;
  name: string;
  at: number;
  dims: number;
  direct: boolean;
}

interface StructType {
  fields: [string, TypeRef][];
  ordered: boolean;
  union: boolean;
  index: Map<string, number>;
}

interface Item {
  kind: string;
  text: string;
  at: number;
  path: string[] | null;
  items: Item[];
  split: boolean;
}

interface Place {
  base: TypeRef | null;
  name: string;
  at: number;
  fields: string[];
}

export interface Pointers {
  kind: "pointers";
  types: Map<number, StructType | TypeRef>;
  tags: Map<string, number[]>;
  names: Map<string, number[]>;
  variables: Map<string, TypeRef[]>;
  macros: Map<string, string[]>;
  stores: [TypeRef | Place, Item][];
  calls: [Place, number, number][];
}

type StructKey = [File, number];
type Shape = [StructKey | "scalar" | null, number, boolean];
type Slot = [File, number, string];
type Stored = [Slot, Sym][];
type Table = "tags" | "names" | "variables" | "macros";

const UNKNOWN: TypeRef = { kind: "", name: "", at: 0, dims: 0, direct: true };

/**
 * Make an initializer.
 *
 * @param kind (string): its kind.
 * @param path (string[] | null): its designators.
 * @param more (Partial<Item>): its other parts.
 * @return (Item): the initializer.
 */
function made(kind: string, path: string[] | null = null, more: Partial<Item> = {}): Item {
  return { kind, text: "", at: 0, path, items: [], split: false, ...more };
}

const BARE = new Map(["value", "whole", "string"].map((kind) => [kind, made(kind)]));

/**
 * Append a value to the list a map holds under a key.
 *
 * @param map (Map<K, V[]>): the map.
 * @param key (K): the key.
 * @param value (V): the value.
 * @return (void): nothing.
 */
function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const held = map.get(key);
  if (held === undefined) map.set(key, [value]);
  else held.push(value);
}

/**
 * The named children of a node, without the null slots web-tree-sitter may report.
 *
 * @param node (Node): the node.
 * @return (Node[]): its named children.
 */
function named(node: Node): Node[] {
  return node.namedChildren.filter((child): child is Node => child !== null);
}

/**
 * The children a node holds in a field.
 *
 * @param node (Node): the node.
 * @param name (string): the field.
 * @return (Node[]): the children.
 */
function fielded(node: Node, name: string): Node[] {
  return node.childrenForFieldName(name).filter((child): child is Node => child !== null);
}

/**
 * List the nodes a query captures with their roles, in document order, an outer node before the ones inside it.
 *
 * @param query (Query): the compiled query.
 * @param root (Node): the root node.
 * @return ([Node, string][]): each node and its capture name.
 */
function events(query: Query, root: Node): [Node, string][] {
  return query
    .captures(root)
    .filter((capture) => !capture.name.startsWith("_"))
    .map((capture): [Node, string] => [capture.node, capture.name])
    .sort(([a, x], [b, y]) => a.startIndex - b.startIndex || b.endIndex - a.endIndex || comparePy(x, y));
}

/**
 * List the names a loop header or a switch case binds for the whole statement only.
 *
 * @param node (Node): a for statement or a switch body.
 * @return (Node[]): the name nodes.
 */
function loopNames(node: Node): Node[] {
  let pending: (Node | null)[];
  if (node.type === "for_in_statement") {
    const kind = node.childForFieldName("kind");
    pending = kind !== null && kind.type !== "var" ? [node.childForFieldName("left")] : [];
  } else {
    const held = node.type === "for_statement" ? [node] : named(node);
    const lists = held.flatMap((part) => named(part).filter((child) => child.type === "lexical_declaration"));
    pending = lists.flatMap((part) => named(part).map((d) => d.childForFieldName("name")));
  }
  return boundNames(pending);
}

/**
 * List the names some patterns bind.
 *
 * @param pending ((Node | null)[]): the pattern nodes.
 * @return (Node[]): the name nodes.
 */
function boundNames(pending: (Node | null)[]): Node[] {
  const out: Node[] = [];
  while (pending.length) {
    const name = pending.pop()!;
    if (name === null) continue;
    if (name.type === "identifier" || name.type === "shorthand_property_identifier_pattern") out.push(name);
    else pending.push(...named(name));
  }
  return out;
}

/**
 * Read one call that may register a named handler for a literal event name, or emit one.
 *
 * @param node (Node): the call.
 * @param text (SourceText): the file text.
 * @param literal ((raw: string) => string | null): reads a plain string literal, or gives null.
 * @return (Signal | null): the call, or null when it does neither.
 */
function signal(node: Node, text: SourceText, literal: (raw: string) => string | null): Signal | null {
  const callee = node.childForFieldName("function")!;
  const listed = node.childForFieldName("arguments")!;
  const args = listed.type === "arguments" ? named(listed).filter((c) => c.type !== "comment") : [];
  const verb = text.node(callee.childForFieldName("property")!);
  const quoted = args.length > 0 && ["string", "template_string"].includes(args[0]!.type);
  const event = quoted ? literal(text.node(args[0]!)) : null;
  const handler = verb !== "emit" && args.length > 1 ? args[1]! : null;
  if (event === null || (verb !== "emit" && (handler === null || !HANDLERS.includes(handler.type)))) return null;
  const emitter = text.node(callee.childForFieldName("object")!);
  const [start, end] = [text.offset(node.startIndex), text.offset(node.endIndex)];
  return { verb, emitter, event, handler: handler !== null ? text.node(handler) : "", start, end };
}

/**
 * Record the function that a var statement binds its names in.
 *
 * @param out (Emitters): the file's emitters, which receive the names.
 * @param node (Node): the statement, or a loop whose header has it.
 * @param text (SourceText): the file text.
 * @param start (number): where the function starts.
 * @param end (number): where it ends.
 * @return (void): nothing.
 */
function hoist(out: Emitters, node: Node, text: SourceText, start: number, end: number): void {
  const bound =
    node.type === "for_in_statement"
      ? [node.childForFieldName("left")]
      : named(node).map((d) => d.childForFieldName("name"));
  for (const name of boundNames(bound)) {
    const word = text.node(name);
    if (!out.hoisted.has(word)) out.hoisted.set(word, new Map());
    out.hoisted.get(word)!.set(text.offset(start), text.offset(end));
  }
}

/**
 * Read the calls that register a named handler for a literal event name, or emit one.
 *
 * @param query (Query): the compiled "emitters" query.
 * @param root (Node): the root node.
 * @param text (SourceText): the file text.
 * @param literal ((raw: string) => string | null): reads a plain string literal, or gives null.
 * @return (Emitters): each call, and where the names that loop headers and switch cases bind go out of scope and which
 *   function each name bound with var belongs to.
 */
export function readEmitters(
  query: Query,
  root: Node,
  text: SourceText,
  literal: (raw: string) => string | null,
): Emitters {
  const out: Emitters = { kind: "emitters", calls: [], until: new Map(), hoisted: new Map() };
  const held: [number, boolean, number][] = [];
  for (const [node, role] of events(query, root)) {
    while (held.length && held.at(-1)![0] <= node.startIndex) held.pop();
    if (role === "block") {
      for (const name of loopNames(node)) out.until.set(text.offset(name.startIndex), text.offset(node.endIndex));
      continue;
    }
    const around = held.at(-1);
    if (role === "hoisted") {
      if (around) hoist(out, node, text, around[2], around[0]);
      continue;
    }
    if (role !== "call") {
      held.push([node.endIndex, role === "arrow" ? around?.[1] === true : role !== "function", node.startIndex]);
      continue;
    }
    const call = signal(node, text, literal);
    if (call === null) continue;
    if ((THIS.test(call.emitter) || THIS.test(call.handler)) && !around?.[1]) continue;
    out.calls.push(call);
  }
  return out;
}

/**
 * The declarator that a C or C++ declarator wraps.
 *
 * @param node (Node): the declarator.
 * @return (Node | null): the wrapped declarator or name, or null.
 */
function inner(node: Node): Node | null {
  const held = node.childForFieldName("declarator");
  if (held !== null) return held;
  return named(node).find((c) => c.type.endsWith("declarator") || c.type.endsWith("identifier")) ?? null;
}

/**
 * Read a declarator: the name it declares, and what wraps the name from the nearest outward.
 *
 * @param node (Node | null): the declarator.
 * @return ([Node | null, string[]]): the name node or null, and "[" for an array, "*" for a pointer, "(" for a
 *   function, and "&" for a reference.
 */
function declared(node: Node | null): [Node | null, string[]] {
  const wraps: string[] = [];
  while (node !== null && !node.type.endsWith("identifier")) {
    const mark = WRAPPED.get(node.type.replace(/^abstract_/, ""));
    if (mark !== undefined) wraps.push(mark);
    node = inner(node);
  }
  return [node, wraps.reverse()];
}

/**
 * The type a declarator makes of its base type.
 *
 * @param base (TypeRef): the base type.
 * @param wraps (string[]): what wraps the declared name, from the nearest outward.
 * @return (TypeRef): the type: how many arrays hold the base type, and whether they hold it rather than a pointer.
 */
function shaped(base: TypeRef, wraps: string[]): TypeRef {
  const other = wraps.findIndex((mark) => mark !== "[");
  const dims = other < 0 ? wraps.length : other;
  return { ...base, dims, direct: dims === wraps.length };
}

/**
 * Look through the parentheses, casts, and "&" around a value.
 *
 * @param node (Node | null): the value node.
 * @return (Node | null): the value inside them.
 */
function unwrapped(node: Node | null): Node | null {
  while (node !== null) {
    if (node.type === "parenthesized_expression") node = node.namedChild(0);
    else if (node.type === "cast_expression") node = node.childForFieldName("value");
    else if (node.type === "pointer_expression" && node.child(0)?.type === "&")
      node = node.childForFieldName("argument");
    else break;
  }
  return node;
}

class PointerReader {
  readonly out: Pointers = {
    kind: "pointers",
    types: new Map(),
    tags: new Map(),
    names: new Map(),
    variables: new Map(),
    macros: new Map(),
    stores: [],
    calls: [],
  };
  private readonly scopes: [number, string[]][] = [];
  private readonly bound = new Map<string, TypeRef[]>();
  private readonly conditions: number[];

  constructor(
    private readonly text: SourceText,
    private readonly cpp: boolean,
  ) {
    this.conditions = [...text.text.matchAll(CONDITIONAL)].map((m) => m.index);
  }

  /**
   * Whether a conditional directive sits inside a node, so its parts depend on the build.
   *
   * @param node (Node): the node.
   * @return (boolean): true when one does.
   */
  private split(node: Node): boolean {
    let lo = 0;
    let hi = this.conditions.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.conditions[mid]! < node.startIndex) lo = mid + 1;
      else hi = mid;
    }
    return lo < this.conditions.length && this.conditions[lo]! < node.endIndex;
  }

  /**
   * Bind a name in the innermost open scope.
   *
   * @param key (string): "v", "n", or "t" for a variable, a typedef, or a tag, then the name.
   * @param ref (TypeRef): its type.
   * @return (boolean): false at the top level of the file, where nothing is bound.
   */
  private bind(key: string, ref: TypeRef): boolean {
    if (!this.scopes.length) return false;
    push(this.bound, key, ref);
    this.scopes.at(-1)![1].push(key);
    return true;
  }

  /**
   * What the open scopes bind under a key.
   *
   * @param key (string): the key, as bind takes it.
   * @return (TypeRef | null): the innermost binding, or null.
   */
  private local(key: string): TypeRef | null {
    return this.bound.get(key)?.at(-1) ?? null;
  }

  /**
   * Read a written type without its declarator.
   *
   * @param node (Node | null): the type node.
   * @return (TypeRef): the type, unknown when it names no struct, typedef, or plain type.
   */
  private base(node: Node | null): TypeRef {
    if (node === null) return UNKNOWN;
    const at = this.text.offset(node.startIndex);
    if (node.type === "type_descriptor") {
      return shaped(this.base(node.childForFieldName("type")), declared(node.childForFieldName("declarator"))[1]);
    }
    if (SCALARS.includes(node.type)) return { ...UNKNOWN, kind: SCALAR };
    if (RECORDS.includes(node.type)) {
      const name = node.childForFieldName("name");
      if (node.childForFieldName("body") !== null) return { ...UNKNOWN, kind: "at", at };
      if (name?.type !== "type_identifier") return UNKNOWN;
      const tag = this.text.node(name);
      return this.local(`t${tag}`) ?? { ...UNKNOWN, kind: "tag", name: tag, at };
    }
    if (node.type === "type_identifier" || node.type === "qualified_identifier") {
      const name = this.text.node(node);
      return (this.cpp ? null : this.local(`n${name}`)) ?? { ...UNKNOWN, kind: "name", name, at };
    }
    return UNKNOWN;
  }

  /**
   * Bind the variables of a declaration, a parameter, or a loop header, and keep their brace initializers.
   *
   * @param node (Node): the node, with a type and declarators.
   * @return (void): nothing.
   */
  private variables(node: Node): void {
    const base = this.base(node.childForFieldName("type"));
    for (const declarator of fielded(node, "declarator")) {
      const [name, held] = declared(declarator);
      if (held[0] === "(" && !PARAMETERS.includes(node.type)) continue;
      const wraps = held[0] === "(" ? ["*", ...held] : held;
      const ref = shaped(base, wraps);
      if (name?.type === "identifier") {
        const word = this.text.node(name);
        if (!this.bind(`v${word}`, ref)) push(this.out.variables, word, ref);
      }
      this.initialized(ref, declarator.childForFieldName("value"));
    }
  }

  /**
   * Keep a brace initializer that names something, with the type it builds.
   *
   * @param ref (TypeRef): the type.
   * @param value (Node | null): the initializer.
   * @return (void): nothing.
   */
  private initialized(ref: TypeRef, value: Node | null): void {
    if (value?.type !== "initializer_list" || ref.kind === "" || ref.kind === SCALAR) return;
    const item = this.item(value);
    if (item.items.length) this.out.stores.push([ref, item]);
  }

  /**
   * Read one initializer or assigned value.
   *
   * @param value (Node | null): the value node.
   * @param path (string[] | null): the designators written before it, "[" for an array index.
   * @param depth (number): how many braces are around it.
   * @return (Item): a "name", a "list", a "string", a "whole" struct, another single "value", or a "macro" that may
   *   stand for any number of values. A list that names nothing has no items.
   */
  private item(value: Node | null, path: string[] | null = null, depth = 0): Item {
    const node = unwrapped(value);
    const kind = node?.type ?? "ERROR";
    if (node === null || node.isMissing || kind === "ERROR" || kind === "call_expression" || /^preproc/.test(kind)) {
      return made("macro", path);
    }
    if (kind === "identifier" || kind === "qualified_identifier") {
      const text = this.text.node(node);
      const known = this.local(`v${text}`) !== null;
      return made(known ? "value" : "name", path, { text, at: this.text.offset(node.startIndex) });
    }
    if (kind !== "initializer_list") {
      const plain = VALUES.get(kind) ?? "value";
      return path !== null ? made(plain, path) : BARE.get(plain)!;
    }
    if (depth >= DEPTH) return made("macro", path);
    const items: Item[] = [];
    for (const child of named(node)) {
      if (child.type === "comment") continue;
      if (child.type !== "initializer_pair") {
        items.push(this.item(child, null, depth + 1));
        continue;
      }
      const steps = fielded(child, "designator").map((m) =>
        m.type.startsWith("subscript") ? "[" : this.text.node(m).replace(/^[. \t\r\n]+/, ""),
      );
      items.push(this.item(child.childForFieldName("value"), steps, depth + 1));
    }
    const some = items.some((i) => i.kind === "name" || i.items.length > 0);
    return made("list", path, { items: some ? items : [], split: this.split(node) });
  }

  /**
   * Read the field an expression names, looking through dereferences and indexes.
   *
   * @param node (Node | null): the expression.
   * @return (Place | null): the field, or null when it is no field of a variable, a cast, or this.
   */
  private place(node: Node | null): Place | null {
    const fields: string[] = [];
    while (node !== null) {
      if (node.type === "field_expression") {
        const name = node.childForFieldName("field");
        if (name?.type !== "field_identifier") return null;
        fields.push(this.text.node(name));
        node = node.childForFieldName("argument");
      } else if (node.type === "subscript_expression" || node.type === "pointer_expression") {
        node = node.childForFieldName("argument");
      } else if (node.type === "parenthesized_expression") node = node.namedChild(0);
      else break;
    }
    if (node === null || !fields.length || !["identifier", "this", "cast_expression"].includes(node.type)) return null;
    let name = "";
    let base: TypeRef | null = null;
    if (node.type === "cast_expression") base = this.base(node.childForFieldName("type"));
    else if (node.type === "identifier") {
      name = this.text.node(node);
      base = this.local(`v${name}`);
    }
    if (base !== null && !base.kind) return null;
    return { base, name, at: this.text.offset(node.startIndex), fields: fields.reverse() };
  }

  /**
   * Open the scope a node holds and bind the parameters or the loop variable it declares.
   *
   * @param node (Node): the node.
   * @return (void): nothing.
   */
  private scope(node: Node): void {
    this.scopes.push([node.endIndex, []]);
    if (node.type === "for_range_loop") this.variables(node);
    let own = node.type === "catch_clause" ? node : null;
    if (node.type === "function_definition" || node.type === "lambda_expression") {
      for (let held = node.childForFieldName("declarator"); held !== null; held = inner(held)) {
        if (held.type.endsWith("function_declarator")) own = held;
      }
    }
    const listed = own?.childForFieldName("parameters") ?? null;
    for (const param of listed !== null ? named(listed) : []) {
      if (PARAMETERS.includes(param.type)) this.variables(param);
    }
  }

  /**
   * Keep the names a typedef declares.
   *
   * @param node (Node): the type definition.
   * @return (void): nothing.
   */
  private typedef(node: Node): void {
    const base = this.base(node.childForFieldName("type"));
    fielded(node, "declarator").forEach((declarator, i) => {
      const [name, wraps] = declared(declarator);
      if (name === null) return;
      const word = this.text.node(name);
      const at = this.text.offset(i ? name.startIndex : node.startIndex);
      this.out.types.set(at, shaped(base, wraps));
      if (!this.bind(`n${word}`, { ...UNKNOWN, kind: "at", at })) push(this.out.names, word, at);
    });
  }

  /**
   * Keep the fields of a struct, union, or class body, and whether an initializer can fill them by position.
   *
   * @param node (Node): the specifier.
   * @return (void): nothing.
   */
  private record(node: Node): void {
    const at = this.text.offset(node.startIndex);
    const tag = node.childForFieldName("name");
    const body = node.childForFieldName("body")!;
    const word = tag !== null ? this.text.node(tag) : "";
    let ordered = !this.split(body) && named(node).every((c) => c.type !== "base_class_clause");
    const fields: [string, TypeRef][] = [];
    const pending = named(body).reverse();
    while (pending.length) {
      const child = pending.pop()!;
      const plain = PLAIN_MEMBERS.has(child.type);
      if (child.type.startsWith("preproc_") && !plain) pending.push(...named(child).reverse());
      if (child.type === "declaration" || child.type === "function_definition") {
        const name = declared(child.childForFieldName("declarator"))[0];
        if (name !== null && this.text.node(name) === word) ordered = false;
      } else if (child.type !== "field_declaration") {
        ordered = ordered && plain;
      } else {
        ordered = ordered && !child.hasError;
        fields.push(...this.members(child));
      }
    }
    const index = new Map<string, number>();
    fields.forEach(([name], i) => {
      if (!index.has(name)) index.set(name, i);
    });
    this.out.types.set(at, { fields, ordered, union: node.type === "union_specifier", index });
    if (tag?.type === "type_identifier" && !this.bind(`t${word}`, { ...UNKNOWN, kind: "at", at })) {
      push(this.out.tags, word, at);
    }
  }

  /**
   * List the data members one field declaration adds, an unnamed struct or union under the name "".
   *
   * @param node (Node): the field declaration.
   * @return ([string, TypeRef][]): each member's name and type, without methods and static members.
   */
  private members(node: Node): [string, TypeRef][] {
    const written = node.childForFieldName("type");
    const base = this.base(written);
    if (named(node).some((c) => c.type === "storage_class_specifier" && this.text.node(c) === "static")) return [];
    const declarators = fielded(node, "declarator");
    if (!declarators.length) return base.kind === "at" && !written?.childForFieldName("name") ? [["", base]] : [];
    const out: [string, TypeRef][] = [];
    for (const declarator of declarators) {
      const [name, wraps] = declared(declarator);
      if (name !== null && !name.isMissing && wraps[0] !== "(") out.push([this.text.node(name), shaped(base, wraps)]);
    }
    return out;
  }

  /**
   * Keep what one captured node says.
   *
   * @param node (Node): the node.
   * @param role (string): its capture name.
   * @return (void): nothing.
   */
  read(node: Node, role: string): void {
    while (this.scopes.length && this.scopes.at(-1)![0] <= node.startIndex) {
      for (const key of this.scopes.pop()![1]) this.bound.get(key)!.pop();
    }
    if (role === "scope") this.scope(node);
    else if (role === "variable") this.variables(node);
    else if (role === "typedef") this.typedef(node);
    else if (role === "record") this.record(node);
    else if (role === "literal") {
      this.initialized(this.base(node.childForFieldName("type")), node.childForFieldName("value"));
    } else if (role === "macro") {
      const body = node.childForFieldName("value");
      const text = body !== null ? pyStrip(this.text.node(body)) : "";
      push(this.out.macros, this.text.node(node.childForFieldName("name")!), text);
    } else if (role === "call") {
      const place = this.place(node.childForFieldName("function"));
      const [start, end] = [this.text.offset(node.startIndex), this.text.offset(node.endIndex)];
      if (place !== null) this.out.calls.push([place, start, end]);
    } else if (node.childForFieldName("operator")?.type === "=") {
      const value = this.item(node.childForFieldName("right"));
      const place = value.kind === "name" ? this.place(node.childForFieldName("left")) : null;
      if (place !== null) this.out.stores.push([place, value]);
    }
  }
}

/**
 * Read the struct types of a C or C++ file, the values stored in their fields, and the calls through a field.
 *
 * @param query (Query): the compiled "pointers" query.
 * @param root (Node): the root node.
 * @param text (SourceText): the file text.
 * @param cpp (boolean): whether the file is C++.
 * @return (Pointers): what the file says, with local names already bound to their types.
 */
export function readPointers(query: Query, root: Node, text: SourceText, cpp: boolean): Pointers {
  const reader = new PointerReader(text, cpp);
  for (const [node, role] of events(query, root)) reader.read(node, role);
  return reader.out;
}

/**
 * Whether a definition is a struct rather than a typedef.
 *
 * @param entry (StructType | TypeRef | undefined): the definition.
 * @return (boolean): true for a struct.
 */
function isStruct(entry: StructType | TypeRef | undefined): entry is StructType {
  return entry !== undefined && "fields" in entry;
}

/**
 * Key a struct field.
 *
 * @param slot (Slot): the field.
 * @return (string): a key that ends with a null character and the field's name.
 */
function slotKey(slot: Slot): string {
  return `${slot[0].sid}\0${slot[1]}\0${slot[2]}`;
}

/**
 * Whether an object of a type is an array or a struct, so several initializers can fill it.
 *
 * @param shape (Shape): the type.
 * @return (boolean): true when it is.
 */
function isWhole([record, dims, direct]: Shape): boolean {
  return dims > 0 || (direct && Array.isArray(record));
}

class Linker {
  private readonly pointers = new Map<File, Pointers>();
  private readonly emitters = new Map<File, Emitters>();
  private readonly byBase = new Map<string, File[]>();
  private readonly holders = new Map<string, File[]>();
  private readonly seen = new Map<File, Set<File>>();
  private readonly direct = new Map<File, File[]>();
  private readonly above = new Map<Sym, Set<Sym>>();
  private readonly bindings = new Map<string, string | null>();
  private readonly overloads = new Map<File, Map<string, number>>();

  constructor(private readonly r: Resolver) {
    for (const f of r.files) {
      const held = f.model.possible;
      if (held?.kind === "emitters") this.emitters.set(f, held);
      if (held?.kind !== "pointers") continue;
      this.pointers.set(f, held);
      push(this.byBase, `${f.root}\0${basename(f.path)}`, f);
      for (const kind of ["tags", "names", "variables", "macros"] as const) {
        for (const name of held[kind].keys()) push(this.holders, `${kind}\0${name}`, f);
      }
    }
  }

  /**
   * Link the code around each triggering call to the functions it may run, up to MAX_POSSIBLE for one call.
   *
   * @param f (File): the file.
   * @param how (string): the resolution, "event" or "field".
   * @param found ([number, number, Set<string>][]): each call's start and end, and the ids of its targets.
   * @return (ResolvedEdge[]): the edges; a call with more targets adds a notice to the file.
   */
  private edges(f: File, how: string, found: [number, number, Set<string>][]): ResolvedEdge[] {
    const model: FileModel = f.model;
    const calls = new Map<string, CallSite>(model.calls.map((c) => [`${c.span.start}:${c.span.end}`, c]));
    const out: ResolvedEdge[] = [];
    for (const [start, end, targets] of found) {
      const call = calls.get(`${start}:${end}`);
      if (call === undefined) continue;
      const caller = call.caller !== null ? model.declarations[call.caller]!.id : model.id;
      for (const target of [...targets].slice(0, MAX_POSSIBLE)) {
        out.push({
          source_id: f.sid,
          from_id: caller,
          type: "MAY_CALL",
          to_id: target,
          span: call.span,
          excerpt: call.excerpt,
          resolution: how,
        });
      }
      if (targets.size > MAX_POSSIBLE) {
        const line = call.span.line;
        const message = `line ${line} may call ${targets.size} functions; MAY_CALL links the first ${MAX_POSSIBLE}`;
        model.notices.push({ path: f.sid, line, code: "possible_calls_cut", message });
      }
    }
    return out;
  }

  /**
   * The one named function a name written as a value stands for.
   *
   * @param f (File): the file.
   * @param at (number): where it is written.
   * @param name (string): the name or path.
   * @return (Sym | null): the function, or null, also when a C++ name is overloaded.
   */
  private target(f: File, at: number, name: string): Sym | null {
    const sym = this.r.resolveCall(f, at, name)?.[0] ?? null;
    if (sym === null || (sym.kind !== "function" && sym.kind !== "method")) return null;
    if (!sym.file.r.implicit) return sym;
    const group = (s: Sym) => `${s.parent?.id ?? ""}\0${s.owner?.id ?? ""}\0${s.name}`;
    let counts = this.overloads.get(sym.file);
    if (counts === undefined) {
      counts = new Map();
      for (const s of sym.file.syms) counts.set(group(s), (counts.get(group(s)) ?? 0) + 1);
      this.overloads.set(sym.file, counts);
    }
    return counts.get(group(sym)) === 1 ? sym : null;
  }

  /**
   * Tell a variable from every other by where it is declared.
   *
   * @param held (Held): the file and what binds the name there.
   * @return ([string, string, number] | null): the kind, file, and offset, or null when it is not declared once.
   */
  private declared([owner, bindings]: Held): [string, string, number] | null {
    const until = this.emitters.get(owner)?.until;
    const where = `${owner.sid}\0${bindings[0]!.span.start}`;
    let key = this.bindings.get(where);
    if (key === undefined) {
      const starts = new Set(bindings.map((b) => (b.kind === "write" || until?.has(b.span.start) ? -1 : b.span.start)));
      starts.delete(-1);
      key = starts.size === 1 ? String([...starts][0]) : null;
      this.bindings.set(where, key);
    }
    return key !== null ? ["var", owner.sid, Number(key)] : null;
  }

  /**
   * Settle which variable a name stands for: the scope that binds it, through the imports of an exported one.
   *
   * @param f (File): the file.
   * @param at (number): where it is used.
   * @param name (string): the name.
   * @return (string | null): a key that only the same variable has, or null.
   */
  private variable(f: File, at: number, name: string): string | null {
    const key = this.bound(f, at, name);
    if (key === null) return null;
    for (const [a, b] of this.emitters.get(f)!.hoisted.get(name) ?? []) {
      if (a <= at && at < b && !(key[1] === f.sid && a <= key[2] && key[2] < b)) return null;
    }
    return key.join("\0");
  }

  /**
   * Find what binds a name in the nearest scope, past the loop headers and switch cases that ended before it.
   *
   * @param f (File): the file.
   * @param at (number): where it is used.
   * @param name (string): the name.
   * @return ([string, string, number] | null): the kind, file, and offset of its one declaration, or null.
   */
  private bound(f: File, at: number, name: string): [string, string, number] | null {
    const until = this.emitters.get(f)!.until;
    let scope: ReturnType<Resolver["scopeAt"]> | null = this.r.scopeAt(f, at);
    for (; scope !== null; scope = scope.parent) {
      const entries = (scope.names.get(name) ?? []).filter(([k, v]) => k !== "sym" || (v as Sym).kind !== "method");
      const held = entries.filter(([kind]) => kind === "var").map(([, v]) => v as Binding);
      const within = held.map((b) => b.span.start).filter((start) => start <= at && at < (until.get(start) ?? 0));
      if (within.length) return ["var", f.sid, Math.max(...within)];
      const left = held.filter((b) => !until.has(b.span.start));
      const others = held.length < entries.length;
      if (!others && !left.some((b) => b.kind !== "write" || left.length === held.length)) continue;
      const named = entries.some(([kind]) => kind === "sym");
      const found = named ? null : this.r.imports(f, entries, false);
      if (named || found !== null) return found?.[0] === "var" ? this.declared(found[1]) : null;
      if (left.length) return this.declared([f, left]);
      return entries.length === 1 ? ["import", f.sid, (entries[0]![1] as Binding).span.start] : null;
    }
    return null;
  }

  /**
   * The classes a class is built from.
   *
   * @param cls (Sym): the class.
   * @return (Set<Sym>): the class and its base classes, up to 64 in all.
   */
  private ancestors(cls: Sym): Set<Sym> {
    const known = this.above.get(cls);
    if (known !== undefined) return known;
    const seen = new Set<Sym>();
    const pending = [cls];
    while (pending.length && seen.size < 64) {
      const current = pending.shift()!;
      if (seen.has(current)) continue;
      seen.add(current);
      pending.push(...this.r.supersOf(current));
    }
    this.above.set(cls, seen);
    return seen;
  }

  /**
   * Settle which emitter an expression names: a variable, or a field of a class.
   *
   * @param f (File): the file.
   * @param at (number): where it is written.
   * @param text (string): the expression.
   * @return ([string | null, Sym | null]): a key that only the same variable or field has, or null, and the class of the object whose field it is, or null for a variable.
   */
  private emitter(f: File, at: number, text: string): [string | null, Sym | null] {
    const segs = this.r.segments(f, text);
    const last = segs.at(-1);
    if (last === undefined) return [null, null];
    if (segs.length < 2) return [f.selfs.includes(last) ? null : this.variable(f, at, last), null];
    const receiver = this.r.receiver(f, at, segs.slice(0, -1), 0);
    if (receiver?.[0] === "mod") {
      const found = this.r.step(receiver, last, false, f);
      const key = found?.[0] === "var" ? this.declared(found[1]) : null;
      return [key !== null ? key.join("\0") : null, null];
    }
    if (receiver?.[0] !== "obj") return [null, null];
    if (last.startsWith("#")) {
      const owner = this.r.classAt(f, at);
      return [owner !== null ? `field\0${owner.id}\0${last}` : null, owner];
    }
    const held = [...this.ancestors(receiver[1])].some((cls) => cls.fields.has(last));
    return [held ? `field\0\0${last}` : null, receiver[1]];
  }

  /**
   * Tell whether one object can be of both classes, so that they share its emitter field: one extends the other.
   *
   * @param cls (Sym | null): one class.
   * @param other (Sym | null): the other class.
   * @return (boolean): true when they can.
   */
  private inLine(cls: Sym | null, other: Sym | null): boolean {
    if (cls === null || other === null) return false;
    return this.ancestors(other).has(cls) || this.ancestors(cls).has(other);
  }

  /**
   * Link each emit call to the named functions registered for its event on the same emitter.
   *
   * @return (ResolvedEdge[]): the edges, file by file.
   */
  events(): ResolvedEdge[] {
    const emitted = new Set<string>();
    for (const held of this.emitters.values()) {
      for (const call of held.calls) if (call.verb === "emit") emitted.add(call.event);
    }
    const handlers = new Map<string, [Sym | null, string][]>();
    for (const [f, held] of this.emitters) {
      for (const call of held.calls) {
        if (call.verb === "emit" || !emitted.has(call.event)) continue;
        const [key, cls] = this.emitter(f, call.start, call.emitter);
        const target = key !== null ? this.target(f, call.start, call.handler) : null;
        if (target === null) continue;
        const slot = `${key}\0${call.event}`;
        push(handlers, slot, [cls, target.id]);
      }
    }
    const reached = new Map<string, Map<Sym | null, Set<string>>>();
    const reach = ([key, cls]: [string | null, Sym | null], event: string): Set<string> => {
      const slot = `${key}\0${event}`;
      const byClass = reached.get(slot) ?? new Map<Sym | null, Set<string>>();
      reached.set(slot, byClass);
      let found = byClass.get(cls);
      if (found === undefined) {
        const held = handlers.get(slot) ?? [];
        found = new Set(held.filter(([other]) => cls === other || this.inLine(cls, other)).map(([, id]) => id));
        byClass.set(cls, found);
      }
      return found;
    };
    const out: ResolvedEdge[] = [];
    for (const [f, held] of this.emitters) {
      const fired = held.calls
        .filter((call) => call.verb === "emit")
        .map((call): [number, number, Set<string>] => [
          call.start,
          call.end,
          reach(this.emitter(f, call.start, call.emitter), call.event),
        ]);
      for (const edge of this.edges(f, "event", fired)) out.push(edge);
    }
    return out;
  }

  /**
   * The C and C++ files a file includes, directly or through others. An include that no folder settles names the one
   * file of the root whose path ends with it.
   *
   * @param f (File): the file.
   * @return (Set<File>): the files, with the file itself.
   */
  private visible(f: File): Set<File> {
    const known = this.seen.get(f);
    if (known !== undefined) return known;
    const seen = new Set([f]);
    const pending = [f];
    while (pending.length) {
      for (const other of this.included(pending.pop()!)) {
        if (seen.has(other)) continue;
        seen.add(other);
        pending.push(other);
      }
    }
    this.seen.set(f, seen);
    return seen;
  }

  /**
   * The C and C++ files a file includes directly.
   *
   * @param f (File): the file.
   * @return (File[]): the files, each once.
   */
  private included(f: File): File[] {
    const known = this.direct.get(f);
    if (known !== undefined) return known;
    const out = new Set<File>();
    for (const ref of f.model.modules) {
      const spec = ref.specifier;
      let found = this.r.filesOf(f, spec, ref.relative);
      if (!found.length && !spec.startsWith(".") && (ref.relative || spec.includes("/"))) {
        const held = this.byBase.get(`${f.root}\0${basename(spec)}`) ?? [];
        found = held.filter((o) => `/${o.path}`.endsWith(`/${spec}`));
      }
      if (found.length === 1 && this.pointers.has(found[0]!)) out.add(found[0]!);
    }
    this.direct.set(f, [...out]);
    return this.direct.get(f)!;
  }

  /**
   * The files that define a name a file can see: the file itself, else the ones it or the origin includes.
   *
   * @param origin (File): the file whose code needs the name.
   * @param f (File): the file the name is written in.
   * @param kind (Table): "tags", "names", "variables", or "macros".
   * @param name (string): the name.
   * @return (File[]): the files.
   */
  private holding(origin: File, f: File, kind: Table, name: string): File[] {
    if (this.pointers.get(f)![kind].has(name)) return [f];
    const held = this.holders.get(`${kind}\0${name}`) ?? [];
    return held.filter((o) => this.visible(f).has(o) || this.visible(origin).has(o));
  }

  /**
   * Find the one struct or typedef a written type names.
   *
   * @param origin (File): the file whose code needs the type.
   * @param f (File): the file the type is written in.
   * @param ref (TypeRef): the type.
   * @return (StructKey | null): the file and offset of its definition, or null.
   */
  private definition(origin: File, f: File, ref: TypeRef): StructKey | null {
    if (ref.kind === "at") return [f, ref.at];
    if (ref.kind === "name" && f.r.implicit) {
      const sym = this.r.type(f, ref.at, ref.name)?.[0];
      if (sym === undefined) return null;
      const seen = this.visible(f).has(sym.file) || this.visible(origin).has(sym.file);
      return seen ? [sym.file, sym.decl.span.start] : null;
    }
    const kind = ref.kind === "tag" ? "tags" : "names";
    const found = this.holding(origin, f, kind, ref.name).flatMap((o) =>
      this.pointers
        .get(o)!
        [kind].get(ref.name)!
        .map((at): StructKey => [o, at]),
    );
    if (found.length < 2) return found[0] ?? null;
    const entries = found.map(([o, at]) => this.pointers.get(o)!.types.get(at));
    const first = entries[0];
    if (first === undefined || isStruct(first) || first.kind !== "tag") return null;
    const alike = entries.every(
      (e) =>
        e !== undefined &&
        !isStruct(e) &&
        e.kind === first.kind &&
        e.name === first.name &&
        e.dims === first.dims &&
        e.direct === first.direct,
    );
    return alike ? found[0]! : null;
  }

  /**
   * Follow a written type through typedefs.
   *
   * @param origin (File): the file whose code needs the type.
   * @param f (File): the file the type is written in.
   * @param ref (TypeRef): the type.
   * @return (Shape): the struct as its file and offset, "scalar", or null when unknown; how many arrays hold it; and
   *   whether they hold it rather than a pointer to it.
   */
  private shape(origin: File, f: File, ref: TypeRef): Shape {
    let dims = 0;
    let direct = true;
    for (let hop = 0; hop < DEPTH; hop++) {
      if (direct) {
        dims += ref.dims;
        direct = ref.direct;
      }
      if (ref.kind === "" || ref.kind === SCALAR) return [ref.kind === "" ? null : SCALAR, dims, direct];
      const found = this.definition(origin, f, ref);
      const entry = found !== null ? this.pointers.get(found[0])?.types.get(found[1]) : undefined;
      if (found === null || entry === undefined) break;
      if (isStruct(entry)) return [found, dims, direct];
      f = found[0];
      ref = entry;
    }
    return [null, dims, direct];
  }

  /**
   * Find a field of a struct, also inside its unnamed structs and unions.
   *
   * @param record (Shape[0]): the struct, or anything else for no field.
   * @param name (string): the field name.
   * @return ([StructKey, number, TypeRef] | null): the struct that declares it, its position in the outer struct or -1
   *   inside an unnamed one, and its type.
   */
  private member(record: Shape[0], name: string): [StructKey, number, TypeRef] | null {
    const pending: StructKey[] = Array.isArray(record) ? [record] : [];
    for (const current of pending) {
      const held = this.pointers.get(current[0])!.types.get(current[1]);
      if (!isStruct(held)) continue;
      const at = held.index.get(name);
      if (name && at !== undefined) return [current, current === record ? at : -1, held.fields[at]![1]];
      for (const [other, ref] of held.fields) if (!other) pending.push([current[0], ref.at]);
    }
    return null;
  }

  /**
   * Settle the struct a field expression starts from: a declared local, a member of the C++ class around it, or a
   * variable at the top level of this file or one it includes.
   *
   * @param f (File): the file.
   * @param place (Place): the expression.
   * @return ([Shape[0], string[]]): the struct, and the fields to follow from it.
   */
  private root(f: File, place: Place): [Shape[0], string[]] {
    if (place.base !== null) return [this.shape(f, f, place.base)[0], place.fields];
    const cls = f.r.implicit ? this.r.classAt(f, place.at) : null;
    const known = cls !== null && this.pointers.get(cls.file)?.types.has(cls.decl.span.start);
    const here: StructKey | null = known ? [cls.file, cls.decl.span.start] : null;
    if (!place.name) return [here, place.fields];
    if (this.member(here, place.name) !== null) return [here, [place.name, ...place.fields]];
    if (cls?.bases.length) return [null, place.fields];
    const kinds = new Map<string, Shape[0]>();
    for (const o of this.holding(f, f, "variables", place.name)) {
      for (const ref of this.pointers.get(o)!.variables.get(place.name)!) {
        const kind = this.shape(f, o, ref)[0];
        kinds.set(Array.isArray(kind) ? `${kind[0].sid}\0${kind[1]}` : String(kind), kind);
      }
    }
    return [kinds.size === 1 ? [...kinds.values()][0]! : null, place.fields];
  }

  /**
   * Settle which field of which struct type an expression names, from declared types.
   *
   * @param f (File): the file.
   * @param place (Place): the expression.
   * @return (Slot | null): the struct's file and offset and the field, or null.
   */
  private slot(f: File, place: Place): Slot | null {
    const [start, names] = this.root(f, place);
    let record = start;
    for (const [i, name] of names.entries()) {
      const found = this.member(record, name);
      if (found === null) return null;
      if (i === names.length - 1) return [...found[0], name];
      record = this.shape(f, found[0][0], found[2])[0];
    }
    return null;
  }

  /**
   * Tell whether a name is a macro, and one that may stand for several values.
   *
   * @param f (File): the file.
   * @param name (string): the name.
   * @return (boolean | null): null for no macro, else whether a comma is in what it stands for.
   */
  private expands(f: File, name: string): boolean | null {
    let found: boolean | null = null;
    for (let hop = 0; hop < DEPTH; hop++) {
      const bodies = new Set(
        this.holding(f, f, "macros", name).flatMap((o) => this.pointers.get(o)!.macros.get(name)!),
      );
      if (!bodies.size) return found;
      found = [...bodies].some((body) => body.includes(","));
      if (found || bodies.size > 1) return found;
      name = [...bodies][0]!;
    }
    return true;
  }

  /**
   * Store one initializer in an object of a type.
   *
   * @param f (File): the file.
   * @param shape (Shape): the object's type.
   * @param slot (Slot | null): the struct field the object is.
   * @param item (Item): the initializer.
   * @param out (Stored): the functions stored in fields, appended to.
   * @return (boolean): whether the initializer surely fills this object and nothing else.
   */
  private give(f: File, shape: Shape, slot: Slot | null, item: Item, out: Stored): boolean {
    const [record, dims, direct] = shape;
    const whole = isWhole(shape);
    if (item.kind === "list") {
      const first = item.items[0];
      if (dims) this.elements(f, [record, dims - 1, direct], slot, item, out);
      else if (whole) this.fill(f, record as StructKey, item, out);
      else if (first !== undefined && first.path === null && first.kind !== "list")
        this.give(f, shape, slot, first, out);
      return true;
    }
    if (item.kind === "name") {
      const several = this.expands(f, item.text);
      const plain = several === null && !this.pointers.get(f)!.variables.has(item.text);
      const target = plain ? this.target(f, item.at, item.text) : null;
      if (target !== null && !whole) {
        if (slot !== null) out.push([slot, target]);
        return true;
      }
      if (several || target !== null) return false;
    }
    const known = record !== null || !direct;
    const text = item.kind === "string" && dims === 1 && direct && record === SCALAR;
    return item.kind === "whole" || text || (item.kind !== "macro" && known && !whole);
  }

  /**
   * Store an initializer in the part of an object its designators name.
   *
   * @param f (File): the file.
   * @param shape (Shape): the object's type.
   * @param path (string[]): the designators.
   * @param slot (Slot | null): the struct field the object is.
   * @param item (Item): the initializer.
   * @param out (Stored): the functions stored in fields, appended to.
   * @return (void): nothing.
   */
  private reach(f: File, shape: Shape, path: string[], slot: Slot | null, item: Item, out: Stored): void {
    for (const step of path) {
      const [record, dims, direct] = shape;
      if (step === "[" && dims) {
        shape = [record, dims - 1, direct];
        continue;
      }
      const found = !dims && direct ? this.member(record, step) : null;
      if (found === null) return;
      shape = this.shape(f, found[0][0], found[2]);
      slot = [...found[0], step];
    }
    this.give(f, shape, slot, item, out);
  }

  /**
   * Store the initializers of an array, up to one that leaves out the braces of its element.
   *
   * @param f (File): the file.
   * @param shape (Shape): the element type.
   * @param slot (Slot | null): the struct field the array is.
   * @param listed (Item): the brace list.
   * @param out (Stored): the functions stored in fields, appended to.
   * @return (void): nothing.
   */
  private elements(f: File, shape: Shape, slot: Slot | null, listed: Item, out: Stored): void {
    const whole = isWhole(shape);
    for (const item of listed.items) {
      const path = item.path?.length ? item.path : ["["];
      if (path[0] !== "[") return;
      const bare =
        item.kind === "value" ||
        item.kind === "string" ||
        (item.kind === "name" && this.expands(f, item.text) === null);
      if (whole && bare && path.length === 1) return;
      this.reach(f, shape, path.slice(1), slot, item, out);
    }
  }

  /**
   * Store the initializers of a struct, by designator, or by position while each one surely fills one field.
   *
   * @param f (File): the file.
   * @param record (StructKey): the struct.
   * @param listed (Item): the brace list.
   * @param out (Stored): the functions stored in fields, appended to.
   * @return (void): nothing.
   */
  private fill(f: File, record: StructKey, listed: Item, out: Stored): void {
    const held = this.pointers.get(record[0])!.types.get(record[1]);
    if (!isStruct(held)) return;
    const fields = held.union ? held.fields.slice(0, 1) : held.fields;
    let placed: Stored = [];
    let at: number | null = 0;
    for (const item of listed.items) {
      if (item.path !== null) {
        const found = item.path.length ? this.member(record, item.path[0]!) : null;
        this.reach(f, [record, 0, true], item.path, null, item, out);
        at = found !== null && found[1] >= 0 && item.path.length === 1 ? found[1] + 1 : null;
      } else if (at !== null && held.ordered && !listed.split) {
        if (at >= fields.length) {
          placed = [];
          at = null;
          continue;
        }
        const [name, ref]: [string, TypeRef] = fields[at]!;
        const slot: Slot | null = name ? [...record, name] : null;
        at = this.give(f, this.shape(f, record[0], ref), slot, item, placed) ? at + 1 : null;
      }
    }
    for (const entry of placed) out.push(entry);
  }

  /**
   * Collect the functions the project stores in struct fields.
   *
   * @return (Map<string, Set<string>>): the ids of the functions by field, in file and document order.
   */
  private stored(): Map<string, Set<string>> {
    const stored = new Map<string, Set<string>>();
    for (const [f, held] of this.pointers) {
      const found: Stored = [];
      for (const [target, item] of held.stores) {
        if (!("fields" in target)) {
          this.give(f, this.shape(f, f, target), null, item, found);
          continue;
        }
        const slot = this.slot(f, target);
        if (slot !== null) this.give(f, [SCALAR, 0, true], slot, item, found);
      }
      for (const [slot, sym] of found) {
        const key = slotKey(slot);
        if (!stored.has(key)) stored.set(key, new Set());
        stored.get(key)!.add(sym.id);
      }
    }
    return stored;
  }

  /**
   * Link each call through a struct field to the functions stored in that field of that struct type.
   *
   * @return (ResolvedEdge[]): the edges, file by file.
   */
  fields(): ResolvedEdge[] {
    const stored = this.stored();
    const names = new Set([...stored.keys()].map((key) => key.slice(key.lastIndexOf("\0") + 1)));
    const out: ResolvedEdge[] = [];
    for (const [f, held] of this.pointers) {
      const calls: [number, number, Set<string>][] = [];
      for (const [place, start, end] of held.calls) {
        const slot = names.has(place.fields.at(-1)!) ? this.slot(f, place) : null;
        if (slot !== null) calls.push([start, end, stored.get(slotKey(slot)) ?? new Set()]);
      }
      for (const edge of this.edges(f, "field", calls)) out.push(edge);
    }
    return out;
  }
}

/**
 * Link calls whose target depends on what ran before, through event names and struct fields, with MAY_CALL.
 *
 * @param resolver (Resolver): the resolver, which has linked every settled call.
 * @return (ResolvedEdge[]): the edges, each attributed to the file that holds the triggering call.
 */
export function possibleCalls(resolver: Resolver): ResolvedEdge[] {
  const linker = new Linker(resolver);
  return [...linker.events(), ...linker.fields()];
}
