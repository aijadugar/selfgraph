import { readFileSync } from "node:fs";
import type { Language, Node, Parser, Query } from "web-tree-sitter";
import { lowerBound } from "../chunking.js";
import { packageRequire, runtimeImport } from "../internal/optional.js";
import { comparePy, cpLen, PY_WS_CLASS, pyCollapseWs, pyStrip } from "../internal/py.js";
import type { CodeNotice } from "../models.js";
import { hasControl } from "../validate.js";
import { readTypes } from "./go.js";
import {
  type CallSpec,
  DATA,
  type DeclarationSpec,
  type HeadRule,
  type ImportRule,
  LANGUAGES,
  type LanguageSpec,
  tables,
} from "./languages.js";
import type { Binding, Declaration, FileModel, Request, Route, SourceFile, Span } from "./model.js";
import { readEmitters, readPointers } from "./possible.js";
import { QUERIES } from "./queries.js";
import { ARROW, cleanType, closeOf, ELEMS, NULLS, shapeType, splitTop } from "./resolve.js";

type TreeSitter = typeof import("web-tree-sitter");

const EXITS = ["return_statement", "raise_statement", "throw_statement", "continue_statement", "break_statement"];
const BLOCKS = ["block", "statement_block"];
const WS = "[ \\t\\n\\r\\f\\v]";
const SPREADS = ["spread_element", "list_splat", "dictionary_splat", "keyword_argument"];
const EXTENDS = new RegExp(
  `^class(?:${WS}+[A-Za-z_$][A-Za-z0-9_$]*)?${WS}+extends${WS}+([A-Za-z_$][A-Za-z0-9_$]*)${WS}*\\{`,
);
const LIMITS = DATA.excerpts;
const METHOD_OWNERS = new Set(DATA.method_owners);
const EXPORTS = /^(?:module\.)?exports(?=$|[.[])/;
const NAME_TYPES = ["identifier", "simple_identifier", "type_identifier", "word", "object_reference"];
const DECLARATOR_NAMES = ["identifier", "field_identifier", "operator_name"];
const DOTS = / ?(\?\.|\.|::|->) ?/g;
const GENERICS = /<[^<>]*>/g;
const TRAILING_WS = new RegExp(`[${PY_WS_CLASS}]+$`, "u");
const QUOTES: Record<string, string> = { '"': '"', "'": "'", "`": "`", "<": ">" };
const FILE_NOTICES = 20;
const RUNTIME = DATA.runtime.npm;
const NAME = /^[$@]?[A-Za-z_][A-Za-z0-9_$]*$/;
const PATH = /^[$@]?[A-Za-z_][A-Za-z0-9_$]*(?:(?:\.|->|::|\?\.)[A-Za-z_$#][A-Za-z0-9_$]*)*$/;
const BASES = ["reference.class", "reference.implementation", "reference.interface"];
const HTTP = DATA.http;
const PARAM = /^(?::(\w+)|<(?:\w+:)?(\w+)>|\{(\w+):[^/]+\})$/;
const VERB_PATH = /^([A-Z]+) +(\/.*)$/s;
const ORIGIN = /^(?:[A-Za-z][A-Za-z0-9+.-]*:)?\/\/[^/?#]*/;
const UNTIL_QUERY = /^[^?#]*/;
const CLOSER = /(?<=[^\s{;])(?<!->)(?<!\*\/)[ \t](?=\})/g;
const HOLDERS: Record<string, string> = { pair: "key", variable_declarator: "name", assignment_expression: "left" };
const DIRECTIVE = /^[ \t]*#[ \t]*(if|ifdef|ifndef|elif|elifdef|elifndef|else|endif)(?![A-Za-z0-9_])/;
const USING = /^using[ \t\r\n]+((?:[A-Za-z_][A-Za-z0-9_]*[ \t\r\n]*::[ \t\r\n]*)+([A-Za-z_][A-Za-z0-9_]*))[ \t\r\n]*;$/;
const WS_RUN = new RegExp(`[${PY_WS_CLASS}]+`, "u");

let runtime: Promise<TreeSitter> | null = null;
const grammars = new Map<string, Promise<[Language, Query]>>();
const resolutionQueries = new Map<string, Promise<Query | null>>();

/**
 * Read a key that a language table defines itself, never one inherited from Object.prototype.
 *
 * @param table (Record<string, T> | undefined): the table.
 * @param key (string): the key.
 * @return (T | undefined): the value, or undefined when the table does not define the key.
 */
function own<T>(table: Record<string, T> | undefined, key: string): T | undefined {
  return table !== undefined && Object.hasOwn(table, key) ? table[key] : undefined;
}

/**
 * Report whether a language's grammar is installed: the tree-sitter runtime and the grammar's wasm file resolve.
 *
 * @param language (string): the language id.
 * @return (boolean): true when both resolve.
 */
export function available(language: string): boolean {
  const spec = LANGUAGES.get(language)?.grammar;
  if (!spec) return false;
  try {
    const require = packageRequire();
    require.resolve(RUNTIME);
    require.resolve(`${spec.npm}/${spec.wasm}`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Load a language's tree-sitter grammar and its capture query once.
 *
 * @param language (string): the language id.
 * @return (Promise<[Language, Query]>): the grammar and the query that captures its declarations, calls, and imports.
 */
function grammar(language: string): Promise<[Language, Query]> {
  let loading = grammars.get(language);
  if (loading === undefined) {
    loading = (async () => {
      runtime ??= runtimeImport<TreeSitter>(RUNTIME).then(async (mod: TreeSitter) => {
        await mod.Parser.init();
        return mod;
      });
      const { Language, Query } = await runtime;
      const spec = LANGUAGES.get(language)!.grammar!;
      const lang = await Language.load(packageRequire().resolve(`${spec.npm}/${spec.wasm}`));
      const t = tables(language);
      const parts: string[] = [];
      for (const [name, types] of [
        ["decl", t.declarations],
        ["call", t.calls],
        ["import", t.imports],
      ] as const) {
        const specs: Record<string, DeclarationSpec | CallSpec | ImportRule | null> = types ?? {};
        const keys = Object.keys(specs).filter((node) => lang.idForNodeType(node, true));
        const patterned = (node: string): string[] | undefined =>
          (specs[node] as { patterns?: string[] } | null)?.patterns;
        const plain = keys.filter((node) => patterned(node) === undefined);
        if (plain.length) parts.push(`[${plain.map((node) => `(${node})`).join(" ")}] @${name}`);
        for (const node of keys) parts.push(...(patterned(node) ?? []));
      }
      return [lang, new Query(lang, parts.join("\n"))] as [Language, Query];
    })();
    grammars.set(language, loading);
  }
  return loading;
}

/**
 * Load the queries call resolution reads for a language: the grammar packages' own query files it names, and the
 * repository's.
 *
 * @param language (string): the language id.
 * @param key ("queries" | "possible"): the resolution table's entry that lists them.
 * @return (Promise<Query | null>): the compiled query, or null when the language names none.
 */
function resolutionQuery(language: string, key: "queries" | "possible" = "queries"): Promise<Query | null> {
  let loading = resolutionQueries.get(`${key}:${language}`);
  if (loading === undefined) {
    loading = (async () => {
      const [lang] = await grammar(language);
      const { Query } = await runtime!;
      const sources: string[] = [];
      for (const name of tables(language).resolve?.[key] ?? []) {
        const slash = name.indexOf("/");
        if (slash < 0) {
          sources.push(QUERIES[name]!);
          continue;
        }
        try {
          const npm = LANGUAGES.get(name.slice(0, slash))!.grammar!.npm;
          sources.push(readFileSync(packageRequire().resolve(`${npm}/queries/${name.slice(slash + 1)}`), "utf8"));
        } catch {}
      }
      return sources.length ? new Query(lang, sources.join("\n")) : null;
    })();
    resolutionQueries.set(`${key}:${language}`, loading);
  }
  return loading;
}
const WRAPPING = new Set(["typescript", "tsx", "javascript"]);
const WRAP_DEPTH = 64;
const WRAPPERS = new Set([
  "parenthesized_expression",
  "non_null_expression",
  "as_expression",
  "satisfies_expression",
  "type_assertion",
]);
const LINKS = new Set(["identifier", "this", "super", "member_expression", "subscript_expression", "call_expression"]);
const CALLED_FIELD = new Map([
  ["call_expression", "function"],
  ["new_expression", "constructor"],
]);

class Text {
  readonly lows: number[] | null;
  readonly lineStarts: number[];

  constructor(readonly text: string) {
    const lows: number[] = [];
    const starts: number[] = [0];
    for (let i = 0; i < text.length; i++) {
      const unit = text.charCodeAt(i);
      if (unit >= 0xdc00 && unit <= 0xdfff) lows.push(i);
      else if (unit === 10) starts.push(i + 1);
    }
    this.lows = lows.length ? lows : null;
    this.lineStarts = starts.map((index) => this.offset(index));
  }

  /**
   * Turn a UTF-16 index into a code point offset.
   *
   * @param index (number): the UTF-16 index.
   * @return (number): the code point offset.
   */
  offset(index: number): number {
    if (this.lows === null) return index;
    let lo = 0;
    let hi = this.lows.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.lows[mid]! < index) lo = mid + 1;
      else hi = mid;
    }
    return index - lo;
  }

  /**
   * The text a syntax node covers.
   *
   * @param node (Node): the node.
   * @return (string): its text.
   */
  node(node: Node): string {
    return this.text.slice(node.startIndex, node.endIndex);
  }

  /**
   * Where a syntax node sits, or the run from it to the end of another, in code points and 1-based lines and columns.
   *
   * @param node (Node): the node.
   * @param last (Node): the node the span ends with, the node itself by default.
   * @return (Span): its span.
   */
  span(node: Node, last: Node = node): Span {
    const start = this.offset(node.startIndex);
    const end = this.offset(last.endIndex);
    const row = node.startPosition.row;
    const endRow = last.endPosition.row;
    return {
      start,
      end,
      line: row + 1,
      column: start - this.lineStarts[row]! + 1,
      end_line: endRow + 1,
      end_column: end - this.lineStarts[endRow]! + 1,
    };
  }
}

/**
 * The first n code points of a string.
 *
 * @param s (string): the string.
 * @param n (number): the most code points to keep.
 * @return (string): the leading code points.
 */
function head(s: string, n: number): string {
  if (s.length <= n) return s;
  let i = 0;
  for (let count = 0; i < s.length && count < n; count++) i += s.codePointAt(i)! > 0xffff ? 2 : 1;
  return s.slice(0, i);
}

/**
 * Collapse whitespace runs to one space, trim, and cut to a length in code points.
 *
 * @param text (string): the text.
 * @param limit (number): the most code points to keep.
 * @return (string): the cleaned text.
 */
function clean(text: string, limit: number): string {
  return head(pyStrip(pyCollapseWs(text, " ")), limit);
}

/**
 * The children of a node, without the null slots web-tree-sitter may report.
 *
 * @param node (Node): the parent node.
 * @return (Node[]): its children.
 */
function children(node: Node): Node[] {
  return node.children.filter((child): child is Node => child !== null);
}

/**
 * The named children of a node, without the null slots web-tree-sitter may report.
 *
 * @param node (Node): the parent node.
 * @return (Node[]): its named children.
 */
function namedChildren(node: Node): Node[] {
  return node.namedChildren.filter((child): child is Node => child !== null);
}

/**
 * The first named child of one of the given types.
 *
 * @param node (Node): the parent node.
 * @param types (readonly string[]): the node types.
 * @return (Node | null): the child, or null.
 */
function firstOf(node: Node, types: readonly string[]): Node | null {
  return namedChildren(node).find((child) => types.includes(child.type)) ?? null;
}

/**
 * The first node of one of the given types at or below a node, depth first, at most six levels down.
 *
 * @param node (Node | null): the node to search from.
 * @param types (readonly string[]): the node types.
 * @param depth (number): the current depth.
 * @return (Node | null): the node found, or null.
 */
function descendant(node: Node | null, types: readonly string[], depth = 0): Node | null {
  if (node === null || depth > 6) return null;
  if (types.includes(node.type)) return node;
  for (const child of namedChildren(node)) {
    const found = descendant(child, types, depth + 1);
    if (found !== null) return found;
  }
  return null;
}

/**
 * The declarator a C or C++ declarator wraps: its declarator field, or a reference declarator's operand.
 *
 * @param declarator (Node): the declarator node.
 * @return (Node | null): the wrapped declarator, or null.
 */
function inner(declarator: Node): Node | null {
  const found = declarator.childForFieldName("declarator");
  if (found === null && declarator.type === "reference_declarator") {
    const named = namedChildren(declarator);
    return named[named.length - 1] ?? null;
  }
  return found;
}

/**
 * Find the node that names a declaration: its name field, its declarator chain, or a leading identifier.
 *
 * @param node (Node): the declaration node.
 * @return (Node | null): the name node, or null.
 */
function identifier(node: Node): Node | null {
  let name = node.childForFieldName("name");
  while (name !== null && name.type === "qualified_identifier" && name.childForFieldName("name") !== null) {
    name = name.childForFieldName("name");
  }
  if (name !== null) return name;
  let declarator = node.childForFieldName("declarator");
  while (declarator !== null) {
    if (DECLARATOR_NAMES.includes(declarator.type)) return declarator;
    if (declarator.type === "qualified_identifier") {
      let qualified = declarator.childForFieldName("name");
      while (qualified !== null && qualified.type === "qualified_identifier") {
        const inner = qualified.childForFieldName("name");
        if (inner === null) break;
        qualified = inner;
      }
      if (qualified !== null) return qualified;
    }
    declarator = inner(declarator);
  }
  return firstOf(node, NAME_TYPES);
}

/**
 * The last name of a dotted or "::" path, without type arguments, pointers, or references.
 *
 * @param text (string): the path, such as "std::vector<T>" or "pkg.Type".
 * @return (string): the last name, or "".
 */
function lastSegment(text: string): string {
  for (;;) {
    const stripped = text.replace(GENERICS, "");
    if (stripped === text) break;
    text = stripped;
  }
  const parts = pyStrip(text)
    .split(/::|\./)
    .filter((part) => part);
  return parts.length ? pyStrip(parts[parts.length - 1]!, "*& ") : "";
}

/**
 * The type a function belongs to without being nested in it: a Go receiver, a Rust impl, a C++ qualified name.
 *
 * @param language (string): the language id.
 * @param node (Node): the function declaration node.
 * @param text (Text): the file text.
 * @return (string | null): the type name, or null.
 */
function ownerType(language: string, node: Node, text: Text): string | null {
  let found = "";
  if (language === "go" && node.type === "method_declaration") {
    const receiver = node.childForFieldName("receiver");
    const param = receiver !== null ? firstOf(receiver, ["parameter_declaration"]) : null;
    const named = descendant(param !== null ? param.childForFieldName("type") : null, ["type_identifier"]);
    found = named !== null ? text.node(named) : "";
  } else if (language === "rust") {
    const parent = node.parent;
    const impl = parent !== null && parent.type === "declaration_list" ? parent.parent : null;
    let kind = impl !== null && impl.type === "impl_item" ? impl.childForFieldName("type") : null;
    while (kind !== null && ["reference_type", "pointer_type"].includes(kind.type))
      kind = kind.childForFieldName("type");
    found = kind !== null ? lastSegment(text.node(kind)) : "";
  } else if (language === "c" || language === "cpp") {
    let qualified = node.childForFieldName("name") ?? node.childForFieldName("declarator");
    while (qualified !== null && qualified.type !== "qualified_identifier") qualified = inner(qualified);
    if (qualified !== null) {
      const words = pyStrip(text.node(qualified).replace(GENERICS, "")).split(WS_RUN);
      found = words[words.length - 1]!.split("::")
        .slice(0, -1)
        .filter((part) => part)
        .join(".");
    }
  } else if (language === "kotlin" && node.type === "function_declaration") {
    const all = node.children;
    for (let i = 0; i < all.length; i++) {
      if (node.fieldNameForChild(i) === "name") break;
      if (all[i]?.type === "user_type") {
        found = lastSegment(text.node(all[i]!));
        break;
      }
    }
  }
  return found || null;
}

/**
 * The text of a name on one line, without its comments and the space around its dots.
 *
 * @param node (Node): the name's node, such as a member expression.
 * @param text (Text): the file text.
 * @return (string): the name.
 */
function spelled(node: Node, text: Text): string {
  let name = text.node(node);
  const comments = node.descendantsOfType("comment").filter((found) => found !== null);
  for (const found of comments.reverse()) {
    const start = found.startIndex - node.startIndex;
    name = `${name.slice(0, start)} ${name.slice(start + found.endIndex - found.startIndex)}`;
  }
  return name.replace(/[ \t\r\n\f\v]*(\??\.)[ \t\r\n\f\v]*/g, "$1").replace(/[ \t\r\n\f\v]+/g, " ");
}

/**
 * The dotted name of the variable, assignment, or keys that hold the object literal a method is written in.
 *
 * @param node (Node): the method node.
 * @param text (Text): the file text.
 * @return (string): the name, such as "a" for const a = { act() {} }, or "" when nothing names the object.
 */
function holder(node: Node, text: Text): string {
  const parts: string[] = [];
  let current = node.parent;
  while (current !== null && current.type === "object" && current.parent !== null) {
    const held = current.parent;
    const field = HOLDERS[held.type];
    const key = field !== undefined ? held.childForFieldName(field) : null;
    if (key === null) return "";
    parts.push(spelled(key, text));
    if (held.type !== "pair") return parts.reverse().join(".");
    current = held.parent;
  }
  return "";
}

/**
 * Follow a definition's head, such as Julia's f(x) in f(x) = x, through its wrappers to the node that names it.
 *
 * @param t (LanguageSpec): the language tables.
 * @param rule (HeadRule): the head rule: the wrapper types to go "through", the name types it accepts as "names", and whether a "call" must hold the name.
 * @param node (Node): the declaration node.
 * @return ([Node | null, Node | null] | null): the name node (null when the head names nothing) and the call that holds it (null when there is none), or null when the node declares nothing.
 */
function definitionHead(t: LanguageSpec, rule: HeadRule, node: Node): [Node | null, Node | null] | null {
  let current = node.namedChild(0);
  while (current !== null && rule.through.includes(current.type)) current = current.namedChild(0);
  const call = current !== null && isCall(t, current) ? current : null;
  if (call !== null) current = call.namedChild(0);
  else if (rule.call) return null;
  return [current !== null && rule.names.includes(current.type) ? current : null, call];
}

/**
 * Decide whether a node declares something, returning its kind, its name, and the call that names it.
 *
 * @param t (LanguageSpec): the language tables.
 * @param node (Node): a captured node.
 * @param text (Text): the file text.
 * @return ([string, string, Node | null] | null): the kind, the name as written ("" when nothing names it), and the head call that is part of the declaration rather than a call (or null), or null when the node declares nothing.
 */
function declaration(t: LanguageSpec, node: Node, text: Text): [string, string, Node | null] | null {
  const elixir = t.elixir;
  if (elixir !== undefined) {
    if (node.type !== elixir.call) return null;
    const target = node.childForFieldName("target");
    const args = firstOf(node, ["arguments"]);
    const headNode = args !== null ? (namedChildren(args)[0] ?? null) : null;
    const word = target !== null ? target.text : "";
    if (headNode === null) return null;
    if (elixir.modules.includes(word)) return ["namespace", text.node(headNode), null];
    if (elixir.functions.includes(word)) {
      return ["function", text.node(headNode.childForFieldName("target") ?? headNode), headNode];
    }
    return null;
  }
  const found: DeclarationSpec | undefined = own(t.declarations, node.type);
  if (found === undefined) return null;
  const spec = typeof found === "string" ? { kind: found } : found;
  let outer: Node | null = node;
  for (const within of spec.within ?? []) {
    outer = outer.parent;
    if (outer === null || outer.type !== within) return null;
  }
  if (spec.requires !== undefined && node.childForFieldName(spec.requires) === null) return null;
  let kind: string | undefined = spec.kind;
  if (spec.field !== undefined) {
    const child = node.childForFieldName(spec.field);
    kind = own(spec.kinds, child !== null ? child.type : "") ?? kind;
  }
  for (const child of children(node)) {
    const token = child.isNamed ? undefined : own(spec.tokens, child.type);
    if (token !== undefined) {
      kind = token;
      break;
    }
  }
  if (kind === undefined) return null;
  let name: Node | null;
  let call: Node | null = null;
  if (spec.head !== undefined) {
    const headed = definitionHead(t, spec.head, node);
    if (headed === null) return null;
    [name, call] = headed;
  } else if (spec.name !== undefined) {
    name = node;
    for (const field of spec.name.split(".")) name = name?.childForFieldName(field) ?? null;
    if (name?.type === "string") name = namedChildren(name)[0]!;
  } else if (spec.name_types !== undefined) name = firstOf(node, spec.name_types);
  else name = identifier(node);
  return [kind, name !== null ? (spec.prefix ?? "") + text.node(name) : "", call];
}

/**
 * Read the names a Python file lists in __all__.
 *
 * @param list (string): the pattern of the list's name.
 * @param root (Node): the file's root node.
 * @param text (Text): the file text.
 * @return (Set<string> | null): the names, or null when the file has no list or one that is not all string literals.
 */
function listedNames(list: string, root: Node, text: Text): Set<string> | null {
  const matcher = new RegExp(`^${list}`);
  let names: Set<string> | null = null;
  for (const statement of namedChildren(root)) {
    if (statement.type !== "expression_statement" || !matcher.test(text.node(statement))) continue;
    const change = namedChildren(statement)[0]!;
    const held = change.childForFieldName("right");
    const items = held === null ? [] : namedChildren(held).filter((c) => c.type !== "comment");
    if (held === null || !["list", "tuple"].includes(held.type) || items.some((c) => c.type !== "string")) return null;
    if (names === null || change.type === "assignment") names = new Set();
    for (const item of items)
      names.add(
        text
          .node(item)
          .replace(/^["']+/, "")
          .replace(/["']+$/, ""),
      );
  }
  return names;
}

/**
 * Read the names a file exports away from their declarations: Python's __all__, or export {a} and module.exports.
 *
 * @param t (LanguageSpec): the language tables, whose "exports" entry says what the language lists.
 * @param root (Node): the file's root node.
 * @param text (Text): the file text.
 * @return (Set<string> | null): the names, or null when the file lists none.
 */
function listedExports(t: LanguageSpec, root: Node, text: Text): Set<string> | null {
  if (t.exports?.list !== undefined) return listedNames(t.exports.list, root, text);
  const names = new Set<string>();
  for (const statement of t.exports?.statements ? namedChildren(root) : []) {
    if (statement.type === "export_statement" && statement.childForFieldName("source") === null) {
      for (const child of namedChildren(statement)) {
        if (child.type === "identifier") names.add(text.node(child));
        for (const spec of child.type === "export_clause" ? namedChildren(child) : []) {
          const local = spec.childForFieldName("name");
          if (local !== null) names.add(text.node(local));
        }
      }
    } else if (statement.type === "expression_statement") {
      let held: Node | null = namedChildren(statement)[0] ?? null;
      let shared = false;
      while (held?.type === "assignment_expression") {
        shared ||= toExports(held, text);
        held = held.childForFieldName("right");
      }
      if (!shared || held === null) continue;
      const values = namedChildren(held).map((c) => c.childForFieldName("value") ?? c);
      for (const c of held.type === "identifier" ? [held] : held.type === "object" ? values : []) {
        if (["identifier", "shorthand_property_identifier"].includes(c.type)) names.add(text.node(c));
      }
    }
  }
  return names.size ? names : null;
}

/**
 * Tell whether an assignment sets a CommonJS module's exports.
 *
 * @param node (Node): the assignment.
 * @param text (Text): the file text.
 * @return (boolean): true for module.exports, exports, or a member of either.
 */
function toExports(node: Node, text: Text): boolean {
  const left = node.childForFieldName("left");
  return left !== null && EXPORTS.test(text.node(left));
}

/**
 * Tell whether a JavaScript declaration sits in an export statement or in a value assigned to module.exports.
 *
 * @param node (Node): the declaration node.
 * @param text (Text): the file text.
 * @return (boolean): true when the innermost block or the file exports it where it stands.
 */
function inExport(node: Node, text: Text): boolean {
  let held: Node | null = node;
  while (held !== null && held.type !== "statement_block") {
    if (held.type === "export_statement") return true;
    if (held.type === "assignment_expression" && toExports(held, text)) return true;
    held = held.parent;
  }
  return false;
}

/**
 * Tell whether code outside a declaration's file or package can use it by its language's rule, or it is a main.
 *
 * @param t (LanguageSpec): the language tables, whose "exports" entry holds the rule.
 * @param node (Node): the declaration node.
 * @param text (Text): the file text.
 * @param named ([string, string]): the declaration's kind and plain name.
 * @param owner (Declaration | null): the declaration it is nested in, or null.
 * @param listed (Set<string> | null): the names the file exports in a list, from listedExports.
 * @return (boolean): true when it is exported.
 */
function isExported(
  t: LanguageSpec,
  node: Node,
  text: Text,
  named: [string, string],
  owner: Declaration | null,
  listed: Set<string> | null,
): boolean {
  const rule = t.exports ?? {};
  const [kind, name] = named;
  if (owner?.kind === "function" || owner?.kind === "method") return false;
  if (rule.entry !== undefined && new RegExp(rule.entry).test(name)) return true;
  const member = owner !== null && METHOD_OWNERS.has(owner.kind);
  if (member && !owner.visible) return false;
  const parts = children(node).flatMap((child) => [child, ...(child.type === "modifiers" ? children(child) : [])]);
  const words = parts.map((p) => text.text.slice(p.startIndex, Math.min(p.endIndex, p.startIndex + 32)));
  const has = (pattern: string | undefined) => {
    const matcher = pattern === undefined ? null : new RegExp(pattern);
    return matcher !== null && words.some((word) => matcher.test(word));
  };
  if (has(rule.hides) || (kind === "function" && has(rule.local))) return false;
  if (rule.statements) return member || inExport(node, text) || (owner === null && listed?.has(name) === true);
  if (!member && rule.list !== undefined && listed !== null) return listed.has(name);
  if (rule.upper) return /^\p{Lu}/u.test(name);
  if (rule.names !== undefined) return new RegExp(rule.names).test(name);
  return rule.needs === undefined || owner?.kind === "interface" || has(rule.needs);
}

/**
 * Whether a declaration carries a decorator that marks it a stub, such as Python's @overload.
 *
 * @param t (LanguageSpec): the language tables.
 * @param node (Node): the declaration node.
 * @param text (Text): the file text.
 * @return (boolean): true when one of its decorators names a stub marker.
 */
function isStub(t: LanguageSpec, node: Node, text: Text): boolean {
  const spec = t.stubs;
  if (spec === undefined || node.parent === null) return false;
  return node.parent.children.some((child) => {
    const expr = child?.type === spec.decorator ? child.namedChildren[0] : null;
    return expr !== null && expr !== undefined && spec.names.includes(text.node(expr).split(".").pop()!);
  });
}

/**
 * The child of a call node that names what it calls; what follows it in the call is arguments.
 *
 * @param spec (CallSpec | null): the call table entry, null for the general rule.
 * @param node (Node): the call node.
 * @return (Node | null): the child, or null when the node has none.
 */
function calledPart(spec: CallSpec | null, node: Node): Node | null {
  if (spec?.field !== undefined) return node.childForFieldName(spec.field);
  for (const field of ["function", "method", "target", "name"]) {
    const target = node.childForFieldName(field);
    if (target !== null) return target;
  }
  return namedChildren(node)[0] ?? null;
}

/** Reads a call's label: its callee without the arguments and comments of the calls it is chained on. */
class Labels {
  private readonly cuts = new Map<number, [number, string]>();
  private readonly starts: number[];
  private readonly ends = new Map<number, number>();
  private readonly calls: number[];
  private chained = false;

  /**
   * Collect where the file's calls are and what the label of a chained call leaves out: each call's arguments, and the
   * comments before them.
   *
   * @param t (LanguageSpec): the language tables.
   * @param calls (Iterable<Node>): the file's call nodes.
   * @param text (Text): the file text.
   */
  constructor(
    t: LanguageSpec,
    calls: Iterable<Node>,
    private readonly text: Text,
  ) {
    for (const call of calls) {
      this.ends.set(call.startIndex, Math.min(call.endIndex, this.ends.get(call.startIndex) ?? call.endIndex));
      const part = calledPart(own(t.calls, call.type) ?? null, call);
      if (part === null) continue;
      if (part.endIndex < call.endIndex) this.cuts.set(part.endIndex, [call.endIndex, "()"]);
      const head = text.text.slice(call.startIndex, part.endIndex);
      if (!["//", "/*", "#", "--"].some((mark) => head.includes(mark))) continue;
      const stack = children(call).filter((c) => c.startIndex < part.endIndex);
      for (let child = stack.pop(); child !== undefined; child = stack.pop()) {
        if (child.type.endsWith("comment")) this.cuts.set(child.startIndex, [child.endIndex, ""]);
        else if (own(t.calls, child.type) === undefined) for (const c of children(child)) stack.push(c);
      }
    }
    this.starts = [...this.cuts.keys()].sort((a, b) => a - b);
    this.calls = [...this.ends.keys()].sort((a, b) => a - b);
  }

  /**
   * The start of the text a node covers, long enough for a label, with each cut left out.
   *
   * @param node (Node): the node.
   * @return (string): the text, "()" in place of a call's arguments; chained is set when it holds a call.
   */
  private readonly read = (node: Node): string => {
    let out = "";
    let at = node.startIndex;
    let i = lowerBound(this.starts, at);
    const first = lowerBound(this.calls, at);
    const held = this.calls.slice(first, first + 2);
    if (held.some((start) => start < node.endIndex && this.ends.get(start)! <= node.endIndex)) this.chained = true;
    while (at < node.endIndex && out.length <= 4 * LIMITS.callee) {
      while (i < this.starts.length && this.starts[i]! < at) i += 1;
      const cut = Math.min(this.starts[i] ?? node.endIndex, node.endIndex);
      const [end, shown] = cut < node.endIndex ? this.cuts.get(cut)! : [node.endIndex, ""];
      out += pyCollapseWs(this.text.text.slice(at, cut), " ") + shown;
      at = end;
    }
    return out;
  };

  /**
   * The label of a call: its callee, without the arguments and comments of the calls it is chained on.
   *
   * @param spec (CallSpec | null): the call table entry, null for the general rule.
   * @param node (Node): the call node.
   * @return (string): the label, or "" when the callee holds no other call.
   */
  of(spec: CallSpec | null, node: Node): string {
    this.chained = false;
    const label = pyStrip(pyCollapseWs(callee(spec, node, this.text, this.read), " ")).replace(DOTS, "$1");
    return this.chained ? head(label, LIMITS.callee) : "";
  }
}

/**
 * The callee expression of a call node as written, or "" when the node is not a call to report.
 *
 * @param spec (CallSpec | null): the call table entry, null for the general rule.
 * @param node (Node): the call node.
 * @param text (Text): the file text.
 * @param read ((node: Node) => string): reads the text of a node for the result, text.node by default.
 * @return (string): the callee text.
 */
function callee(spec: CallSpec | null, node: Node, text: Text, read = (n: Node): string => text.node(n)): string {
  if (spec !== null && spec.field !== undefined) {
    const target = node.childForFieldName(spec.field);
    if (target === null || (spec.types !== undefined && !spec.types.includes(target.type))) return "";
    const name = text.node(target);
    const capitalized = spec.capitalized || (spec.element && target.type === "identifier");
    return capitalized && !/^[A-Z]/.test(lastSegment(name)) ? "" : read(target);
  }
  if (spec !== null && spec.until !== undefined) {
    const mark = firstOf(node, [spec.until]);
    return mark !== null ? text.text.slice(node.startIndex, mark.endIndex) : "";
  }
  let target = calledPart(null, node);
  if (target === null || (spec?.types !== undefined && !spec.types.includes(target.type))) return "";
  if (spec?.prefix?.includes(target.type)) target = target.childForFieldName("argument") ?? target;
  let name = read(target);
  const receiver =
    node.childForFieldName("receiver") ?? node.childForFieldName("object") ?? node.childForFieldName("scope");
  const method = node.childForFieldName("method") ?? node.childForFieldName("name");
  if (receiver !== null && method !== null && target.startIndex === method.startIndex) {
    const owner = text.node(receiver);
    if (owner && (!owner.includes("\n") || spec?.chains)) name = `${read(receiver)}.${read(method)}`;
  }
  if (spec?.prefix?.length) name = name.replace(/^[!+\-~]+/, "");
  const parent = node.parent;
  if (spec?.setters && parent !== null && ["assignment", "left_assignment_list"].includes(parent.type)) {
    const left = parent.type === "assignment" ? parent.childForFieldName("left") : node;
    if (left !== null && left.id === node.id && receiver !== null) name += "=";
  }
  return name;
}

/**
 * Whether an expression can be read as part of a callee once the parentheses around it are gone.
 *
 * @param node (Node): the expression.
 * @return (boolean): true for a name, a member, a call, or another wrapper; false for new without arguments.
 */
function links(node: Node): boolean {
  if (node.type === "new_expression") return node.childForFieldName("arguments") !== null;
  return WRAPPERS.has(node.type) || LINKS.has(node.type);
}

/**
 * The type an assertion names, by its outer name when it is generic: Box for Box<Item>.
 *
 * @param written (string): the type as written.
 * @return (string): the descriptor (see cleanType), or "" when the text names no single type.
 */
function assertedType(written: string): string {
  const parts = splitTop(written, "|").filter((part) => !NULLS.has(part));
  const kept = parts.length === 1 ? parts[0]! : written;
  const start = kept.indexOf("<");
  if (start < 0 || ELEMS.test(kept) || closeOf(kept.replaceAll("=>", ARROW), start) !== kept.length - 1) {
    return cleanType(written);
  }
  return cleanType(kept.slice(0, start));
}

/**
 * The callee without the parentheses, "!", and type assertions around it and around what it is called on.
 *
 * A receiver that is asserted to be of a type gives "|<type>|<members after it>|<callee without wrappers>". The last
 * part is "" when the assertion replaces another one, so the declared type says nothing about the value.
 *
 * @param target (Node | null): the callee expression of a TypeScript or JavaScript call.
 * @param text (Text): the file text.
 * @return (string): the callee, or "" when nothing wraps it or a call it is chained on asserts its own receiver's type.
 */
function plainCallee(target: Node | null, text: Text): string {
  const cuts: [number, number][] = [];
  let asserted: [string, number] | null = null;
  let member = -1;
  let plain = true;
  let chained = false;
  let recast = false;
  let node = target;
  for (let i = 0; i < WRAP_DEPTH && node !== null; i++) {
    if (WRAPPERS.has(node.type)) {
      const parts: Node[] = namedChildren(node).filter((c) => c.type !== "comment");
      if (!parts.length || (node.type === "parenthesized_expression" && !(parts.length === 1 && links(parts[0]!)))) {
        break;
      }
      const angled = node.type === "type_assertion";
      const core: Node = angled ? parts[parts.length - 1]! : parts[0]!;
      if (parts.length === 2 && node.type !== "satisfies_expression" && member >= 0) {
        const named = assertedType(angled ? text.node(parts[0]!).slice(1, -1) : text.node(parts[1]!));
        if (recast) plain = false;
        else if (named !== "type:any" && named !== "type:unknown") {
          if (chained && named) return "";
          recast = true;
          asserted = named ? [named, member] : null;
        }
      }
      cuts.push([node.startIndex, core.startIndex], [core.endIndex, node.endIndex]);
      if (!links(core)) {
        plain = false;
        break;
      }
      node = core;
    } else if (node.type === "member_expression" || node.type === "subscript_expression") {
      node = node.childForFieldName("object");
      member = node?.endIndex ?? -1;
    } else if (CALLED_FIELD.has(node.type)) {
      node = node.childForFieldName(CALLED_FIELD.get(node.type)!);
      chained = true;
    } else break;
  }
  if (target === null || !cuts.length) return "";
  cuts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const left = (from: number): string => {
    let out = "";
    let at = from;
    for (const [start, end] of cuts) {
      out += text.text.slice(at, Math.max(at, start));
      at = Math.max(at, end);
    }
    return clean(out + text.text.slice(at, target.endIndex), LIMITS.callee);
  };
  const whole = plain ? left(target.startIndex) : "";
  return asserted !== null ? `|${asserted[0]}|${left(asserted[1])}|${whole}` : whole;
}

/**
 * The callee of a call without what wraps it, for a language that can wrap one.
 *
 * @param t (LanguageSpec): the language tables.
 * @param node (Node): the call node.
 * @param text (Text): the file text.
 * @return (string): the callee, or "" when nothing wraps it (see plainCallee).
 */
function unwrapped(t: LanguageSpec, node: Node, text: Text): string {
  const field = WRAPPING.has(t.id) ? CALLED_FIELD.get(node.type) : undefined;
  return field !== undefined ? plainCallee(node.childForFieldName(field), text) : "";
}

/**
 * Count the arguments a call passes, trailing lambdas included.
 *
 * @param t (LanguageSpec): the language tables, whose "arguments" entry names the argument list and lambda types.
 * @param node (Node): the call node.
 * @return (number): the count, or -1 when the language does not count arguments.
 */
function arity(t: LanguageSpec, node: Node): number {
  const spec = t.arguments;
  if (spec === undefined) return -1;
  const count = (held: Node): number =>
    spec.lists.includes(held.type) ? namedChildren(held).filter((c) => !c.type.endsWith("comment")).length : 1;
  const held = node.childForFieldName("arguments") ?? firstOf(node, spec.lists);
  let total = held !== null ? count(held) : 0;
  total += namedChildren(node).filter((c) => spec.lambdas.includes(c.type)).length;
  const parent = node.parent;
  if (parent !== null && parent.type === node.type && namedChildren(parent)[0]?.id === node.id) {
    const outer = parent.childForFieldName("arguments");
    total += namedChildren(parent).filter((c) => spec.lambdas.includes(c.type)).length;
    total += outer !== null && !spec.lists.includes(outer.type) ? 1 : 0;
  }
  return total;
}

/**
 * List the paths of the grouped imports a module name is nested in, such as a in Rust's use a::{b::c}.
 *
 * @param node (Node): the module name.
 * @return (Node[]): each enclosing group's path, outermost first.
 */
function groupPaths(node: Node): Node[] {
  const paths: Node[] = [];
  for (let group = node.parent; group !== null; group = group.parent) {
    const path = group.type === "scoped_use_list" ? group.childForFieldName("path") : null;
    if (path !== null && path.endIndex <= node.startIndex) paths.unshift(path);
  }
  return paths;
}

/**
 * Read a module specifier out of its source text, dropping matching quotes or angle brackets.
 *
 * @param raw (string): the specifier as written.
 * @return (string): the specifier.
 */
function specifier(raw: string): string {
  let spec = clean(raw, 10_000);
  if (spec.length >= 2 && Object.hasOwn(QUOTES, spec[0]!) && spec[spec.length - 1] === QUOTES[spec[0]!]) {
    spec = pyStrip(spec.slice(1, -1));
  }
  return spec;
}

/**
 * Collapse "." and ".." segments of a relative slash-separated path.
 *
 * @param path (string): the path.
 * @return (string): the normalized path, "." when nothing is left.
 */
function normpath(path: string): string {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === ".." && parts.length && parts[parts.length - 1] !== "..") parts.pop();
    else parts.push(part);
  }
  return parts.join("/") || ".";
}

/**
 * Name the module an import refers to: the specifier, or for a relative one the path it leads to from the file.
 *
 * @param directory (string): the importing file's directory, relative to its root.
 * @param spec (string): the module specifier as written.
 * @param relative (boolean): whether the specifier is relative to the importing file.
 * @return (string): the module name.
 */
function moduleName(directory: string, spec: string, relative: boolean): string {
  if (!relative) return spec;
  if (spec.startsWith("./") || spec.startsWith("../")) return normpath(`${directory}/${spec}`);
  if (spec.startsWith(".")) {
    const dots = spec.length - spec.replace(/^\.+/, "").length;
    const rest = spec.slice(dots).replaceAll(".", "/");
    return normpath(`${directory}/${"../".repeat(dots - 1)}${rest}`);
  }
  return normpath(`${directory}/${spec}`);
}

/**
 * Spell out each path a grouped import names, such as a::b and a::c for Rust's use a::{b, c}.
 *
 * @param node (Node): the specifier node.
 * @param text (Text): the file text.
 * @param head (string): the paths of the groups it is nested in, each followed by "::".
 * @return (string[]): the paths, in order.
 */
function listed(node: Node, text: Text, head = ""): string[] {
  const named = node.type === "use_as_clause" ? (node.childForFieldName("path") ?? node) : node;
  if (named.type === "self" && head) return [head.slice(0, -2)];
  if (named.type === "scoped_use_list" || named.type === "use_list") {
    const path = named.childForFieldName("path");
    const group = named.type === "scoped_use_list" ? named.childForFieldName("list") : named;
    const inner = head + (path !== null ? `${text.node(path)}::` : "");
    if (group !== null) {
      const items = namedChildren(group).filter((child) => !child.type.endsWith("comment"));
      return items.flatMap((child) => listed(child, text, inner));
    }
  }
  return [head + text.node(named)];
}

/**
 * Follow an import rule's steps (a field, named children of some types, or descendants) to its specifier nodes.
 *
 * @param rule (ImportRule): the import table entry.
 * @param node (Node): the import node.
 * @return (Node[]): the specifier nodes, in order.
 */
function importNodes(rule: ImportRule, node: Node): Node[] {
  let current = [node];
  for (const step of rule.steps ?? []) {
    const found: Node[] = [];
    for (const cur of current) {
      if (step.field !== undefined) {
        found.push(...cur.childrenForFieldName(step.field).filter((child): child is Node => child !== null));
      } else if (step.types !== undefined) {
        const all = cur.children;
        for (let i = 0; i < all.length; i++) {
          const child = all[i];
          const fielded = step.fieldless === true && cur.fieldNameForChild(i) !== null;
          if (child?.isNamed && step.types.includes(child.type) && !fielded) found.push(child);
        }
      } else {
        const pending = namedChildren(cur).reverse();
        while (pending.length) {
          const child = pending.pop()!;
          if (step.descendants!.includes(child.type)) found.push(child);
          else pending.push(...namedChildren(child).reverse());
        }
      }
    }
    current = found;
  }
  return current.map((n) => {
    const field = own(rule.unwrap, n.type);
    if (field === undefined) return n;
    return (field !== null ? n.childForFieldName(field) : n.namedChild(0)) ?? n;
  });
}

/**
 * List the lines that hold a syntax error or a missing node, at most twenty per file.
 *
 * @param root (Node): the root node of a tree that has errors.
 * @param path (string): the file's source id.
 * @return (CodeNotice[]): one notice per line, in line order.
 */
function syntaxErrors(root: Node, path: string): CodeNotice[] {
  const notices: CodeNotice[] = [];
  const lines = new Set<number>();
  const pending = [root];
  while (pending.length && notices.length < FILE_NOTICES) {
    const node = pending.pop()!;
    if (node.isError || node.isMissing) {
      const line = node.startPosition.row + 1;
      if (!lines.has(line)) {
        lines.add(line);
        const what = node.isError ? "a syntax error" : `a missing ${node.type}`;
        notices.push({ path, line, code: "syntax_error", message: `line ${line} has ${what}` });
      }
      continue;
    }
    pending.push(
      ...children(node)
        .filter((child) => child.hasError || child.isMissing)
        .reverse(),
    );
  }
  return notices.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
}

/**
 * The directory part of a slash-separated path, "" for a bare file name.
 *
 * @param path (string): the path.
 * @return (string): the directory.
 */
function dirname(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

/**
 * Report whether a node is one of a language's call nodes.
 *
 * @param t (LanguageSpec): the language tables.
 * @param node (Node): the node.
 * @return (boolean): true when the calls table names its type.
 */
function isCall(t: LanguageSpec, node: Node): boolean {
  return t.calls !== undefined && Object.hasOwn(t.calls, node.type);
}

/**
 * Bind a callback argument's untyped parameters as "arg:<arg>:<args>:<param>:<call offset>:<callee>".
 *
 * @param t (LanguageSpec): the language tables.
 * @param node (Node): the arrow function, function expression, or lambda.
 * @param text (Text): the file text.
 * @return (Binding[]): the parameter bindings, empty when the call spreads or names its arguments.
 */
function callbacks(t: LanguageSpec, node: Node, text: Text): Binding[] {
  const call = node.parent!.parent;
  const items = namedChildren(node.parent!).filter((c) => c.type !== "comment");
  const called = call !== null && isCall(t, call) ? describe(t, call, text) : "";
  const params = node.childForFieldName("parameters") ?? node.childForFieldName("parameter");
  if (!called || params === null || items.some((c) => SPREADS.includes(c.type))) return [];
  const head = `arg:${items.findIndex((c) => c.id === node.id)}:${items.length}:`;
  const out: Binding[] = [];
  const listed = params.type === "identifier" ? [params] : namedChildren(params).filter((c) => c.type !== "comment");
  for (const [k, param] of listed.entries()) {
    const name = param.childForFieldName("pattern") ?? param.childForFieldName("name") ?? param;
    if (["rest_pattern", "list_splat_pattern", "dictionary_splat_pattern"].includes(name.type)) break;
    if (name.type === "identifier" && param.childForFieldName("type") === null) {
      const desc = `${head}${k}:${text.span(call!).start}:${called.slice(5)}`;
      out.push({ kind: "var", name: text.node(name), value: desc, span: text.span(name), owner: null });
    }
  }
  return out;
}

/**
 * Bind the names a pattern takes apart as "part:<property or position>:<source>".
 *
 * @param t (LanguageSpec): the language tables.
 * @param node (Node): the pattern.
 * @param value (Node): the expression it takes apart.
 * @param text (Text): the file text.
 * @return (Binding[]): the bindings, empty when nothing is known about the source.
 */
function destructured(t: LanguageSpec, node: Node, value: Node, text: Text): Binding[] {
  const source = describe(t, value, text);
  const out: Binding[] = [];
  let index = 0;
  for (const child of source ? node.children : []) {
    if (child === null) continue;
    let key = "";
    let name: Node | null = null;
    if (child.type === ",") {
      index += 1;
    } else if (["rest_pattern", "list_splat_pattern"].includes(child.type)) {
      break;
    } else if (child.type === "identifier") {
      [key, name] = [String(index), child];
    } else if (child.type === "shorthand_property_identifier_pattern") {
      [key, name] = [text.node(child), child];
    } else if (child.type === "object_assignment_pattern") {
      const left = child.childForFieldName("left")!;
      [key, name] = [text.node(left), left.type === "shorthand_property_identifier_pattern" ? left : null];
    } else if (child.type === "pair_pattern") {
      const label = child.childForFieldName("key")!;
      const held = child.childForFieldName("value")!;
      if (label.type === "property_identifier" && held.type === "identifier") [key, name] = [text.node(label), held];
    }
    if (name !== null) {
      out.push({
        kind: "var",
        name: text.node(name),
        value: `part:${key}:${source}`,
        span: text.span(name),
        owner: null,
      });
    }
  }
  return out;
}

/**
 * Find where a type check holds: the block an if guards with it, or the rest of the block after an exit.
 *
 * @param check (Node): the isinstance call or instanceof expression.
 * @param text (Text): the file text.
 * @return (Span | null): the region, or null when the check guards no block.
 */
function guarded(check: Node, text: Text): Span | null {
  let node = check;
  let negated = false;
  while (node.parent !== null) {
    const parent = node.parent;
    const operator = parent.childForFieldName("operator");
    if (
      parent.type === "parenthesized_expression" ||
      (operator !== null && (negated ? ["or", "||"] : ["and", "&&"]).includes(text.node(operator)))
    ) {
      node = parent;
    } else if (
      ["not_operator", "unary_expression"].includes(parent.type) &&
      ["not", "!"].includes(parent.child(0)!.type)
    ) {
      node = parent;
      negated = !negated;
    } else {
      break;
    }
  }
  const parent = node.parent;
  if (parent === null || parent.type === "elif_clause") return null;
  if (parent.type !== "assert_statement" || negated) {
    const condition = parent.childForFieldName("condition");
    const body = parent.childForFieldName("consequence");
    if (condition === null || body === null || condition.id !== node.id) return null;
    if (!negated) return text.span(body);
    const tail = BLOCKS.includes(body.type) ? namedChildren(body).filter((c) => c.type !== "comment") : [body];
    if (parent.type !== "if_statement" || parent.childForFieldName("alternative") !== null) return null;
    if (!tail.length || !EXITS.includes(tail[tail.length - 1]!.type)) return null;
  }
  if (parent.nextNamedSibling === null) return null;
  const after = text.span(parent.nextNamedSibling);
  const block = text.span(parent.parent!);
  return {
    start: after.start,
    end: block.end,
    line: after.line,
    column: after.column,
    end_line: block.end_line,
    end_column: block.end_column,
  };
}

/**
 * Describe what a bound expression holds, for type flow: a call, a copied name, or an attribute path.
 *
 * @param t (LanguageSpec): the language tables.
 * @param node (Node): the expression node.
 * @param text (Text): the file text.
 * @return (string): "call:<callee>", "copy:<name>", "path:<a.b>", "extends:<name>" for a class expression, or ""
 *   when nothing is known.
 */
function describe(t: LanguageSpec, node: Node, text: Text): string {
  if (isCall(t, node)) {
    const spec = own(t.calls, node.type) ?? null;
    const called = spec?.element ? "" : unwrapped(t, node, text) || clean(callee(spec, node, text), LIMITS.callee);
    return called ? `call:${called}` : "";
  }
  if (node.type === "class") {
    const found = EXTENDS.exec(text.node(node));
    return found ? `extends:${found[1]}` : "";
  }
  const value = clean(text.node(node), LIMITS.callee);
  if (NAME.test(value)) return `copy:${value}`;
  return PATH.test(value) ? `path:${value}` : "";
}

/**
 * The value of a plain string literal, or null for anything else, such as interpolation, escapes, or prefixes.
 *
 * @param raw (string): the literal as written.
 * @return (string | null): the text between its quotes, or null.
 */
function literal(raw: string): string | null {
  if (
    raw.length < 2 ||
    !"\"'`".includes(raw[0]!) ||
    raw.at(-1) !== raw[0] ||
    raw.includes("\\") ||
    raw.includes("${")
  ) {
    return null;
  }
  const inner = raw.slice(1, -1);
  return inner.includes(raw[0]!) ? null : inner;
}

/**
 * Read the HTTP methods a route lists, as string literals or method constants, in a bracketed list or alone.
 *
 * @param raw (string): the methods argument as written, such as '["GET", "POST"]', "RequestMethod.PUT", or
 *   "http.MethodPut".
 * @return (string[] | null): the methods in upper case, or null when one of them is not a literal method.
 */
function methods(raw: string): string[] | null {
  let inner = pyStrip(raw);
  if ("[({".includes(inner.slice(0, 1) || "-") && "])}".includes(inner.slice(-1) || "-")) inner = inner.slice(1, -1);
  const out: string[] = [];
  for (const item of inner.split(",").map((part) => pyStrip(part))) {
    let value = item ? literal(item) : "";
    const name = value === null ? HTTP.constants.find((c) => item.startsWith(c)) : undefined;
    if (name !== undefined) value = item.slice(name.length);
    if (value === null || (value && !HTTP.methods.includes(value.toUpperCase()))) return null;
    if (value && !out.includes(value.toUpperCase())) out.push(value.toUpperCase());
  }
  return out.length ? out : null;
}

/**
 * Write a route path's parameters, ":name", "<name>", "<converter:name>", and "{name:pattern}", as "{name}".
 *
 * @param path (string): the route path.
 * @return (string): the path template.
 */
function template(path: string): string {
  return path
    .split("/")
    .map((seg) => {
      const found = PARAM.exec(seg);
      return found ? `{${found[1] ?? found[2] ?? found[3]}}` : seg;
    })
    .join("/");
}

/**
 * The line a node starts on, without its indentation and trailing spaces, as a span and its bounded quote.
 *
 * @param text (Text): the file text.
 * @param node (Node): the node.
 * @return ([Span, string]): the span and the quote.
 */
function lineOf(text: Text, node: Node): [Span, string] {
  const from = text.text.lastIndexOf("\n", node.startIndex - 1) + 1;
  const to = text.text.indexOf("\n", node.startIndex);
  const line = text.text.slice(from, to < 0 ? text.text.length : to);
  const lead = line.length - line.replace(/^[ \t]+/, "").length;
  const quote = head(line.slice(lead).replace(/[ \t\r]+$/, ""), LIMITS.call);
  const begin = text.offset(from) + lead;
  const row = node.startPosition.row + 1;
  const size = cpLen(quote);
  return [
    { start: begin, end: begin + size, line: row, column: lead + 1, end_line: row, end_column: lead + size + 1 },
    quote,
  ];
}

const CHAIN_VERBS = ["get", "post", "put", "patch", "delete"];

/**
 * Tell whether two syntax nodes cover the same text with the same type.
 *
 * @param a (Node | null): a syntax node, or null.
 * @param b (Node): a syntax node.
 * @return (boolean): true when both are present and match.
 */
const same = (a: Node | null, b: Node): boolean =>
  a !== null && a.type === b.type && a.startIndex === b.startIndex && a.endIndex === b.endIndex;

/**
 * Find the verb calls chained onto a call, such as the get and post in app.route(path).get(h).post(h).
 *
 * @param call (Node): the call the chain starts from.
 * @return ([Node, Node][]): each verb name and the last argument of its call, in order.
 */
function chained(call: Node): [Node, Node][] {
  const out: [Node, Node][] = [];
  let node = call;
  while (node.parent !== null && node.parent.type === "member_expression") {
    const member = node.parent;
    if (!same(member.childForFieldName("object"), node)) break;
    const verbCall = member.parent;
    if (verbCall === null || verbCall.type !== "call_expression") break;
    if (!same(verbCall.childForFieldName("function"), member)) break;
    const args = namedChildren(verbCall.childForFieldName("arguments")!).filter((c) => c.type !== "comment");
    const property = member.childForFieldName("property");
    if (args.length > 0 && property !== null) out.push([property, args[args.length - 1]!]);
    node = verbCall;
  }
  return out;
}

/**
 * Tell whether an expression can only be a path, so Express could not read it as middleware.
 *
 * A string, a template, a regular expression, or a sum such as `base + "/v1"` is one. A choice, as in
 * `flag ? "/a" : "/b"` or `BASE || "/api"`, is one when a side it can give is, so `auth || noop` is not.
 *
 * @param node (Node): the expression.
 * @return (boolean): true when the expression is a path.
 */
function pathLike(node: Node): boolean {
  let sides: (Node | null)[];
  if (node.type === "binary_expression") {
    const operator = node.childForFieldName("operator");
    if (operator === null || !["&&", "||", "??"].includes(operator.type)) return true;
    sides = [node.childForFieldName("left"), node.childForFieldName("right")];
  } else if (node.type === "ternary_expression") {
    sides = [node.childForFieldName("consequence"), node.childForFieldName("alternative")];
  } else if (node.type === "parenthesized_expression") {
    sides = namedChildren(node);
  } else {
    return ["string", "template_string", "regex"].includes(node.type);
  }
  return sides.some((side) => side !== null && pathLike(side));
}

/**
 * Read the prefixes a use call mounts its last argument at, the way Express reads its first argument.
 *
 * A first argument that can only be a path, or a list that starts with one, is read as the path, and only a plain
 * string or template literal gives a prefix. Anything else first, such as a name, a call, `new`, or `await`, is
 * middleware, and the router is mounted at the root.
 *
 * @param args (Node[]): the call's arguments, with the mounted router last.
 * @param text (Text): the file text.
 * @return ((string | null)[]): "" for the root, each literal path, and null for a path that is not literal.
 */
function mountPrefixes(args: Node[], text: Text): (string | null)[] {
  const first = args[0]!;
  let head = first;
  for (;;) {
    const items = head.type === "array" ? namedChildren(head).filter((c) => c.type !== "comment") : [];
    if (items.length === 0) break;
    head = items[0]!;
  }
  const paths = ["string", "template_string"];
  if (args.length === 1 || !pathLike(head)) return [""];
  const items = first.type === "array" ? namedChildren(first).filter((c) => c.type !== "comment") : [first];
  return items.map((c) => (paths.includes(c.type) ? literal(text.node(c)) : null));
}

/**
 * Record what a use call mounts: its last argument, when that is a name, on the receiver at each prefix it reads.
 *
 * @param uses (Map<string, [string, string | null][]>): what each Express router is mounted on, and at which prefix.
 * @param receiver (string): the app or router the use call is on.
 * @param use (Node): the call's arguments.
 * @param text (Text): the file text.
 */
function addUse(uses: Map<string, [string, string | null][]>, receiver: string, use: Node, text: Text): void {
  const args = namedChildren(use).filter((c) => c.type !== "comment");
  const last = args[args.length - 1];
  if (last === undefined || last.type !== "identifier") return;
  const list = uses.get(text.node(last)) ?? [];
  for (const prefix of mountPrefixes(args, text)) list.push([receiver, prefix]);
  uses.set(text.node(last), list);
}

/**
 * Join the prefix a router is mounted at to a route path, as Express serves them.
 *
 * @param base (string): the mount prefix, "" for a router mounted at the root.
 * @param path (string): the route path, starting with "/".
 * @return (string): the path the router serves the route at.
 */
function prefixed(base: string, path: string): string {
  if (base === "") return path;
  const prefix = base === "/" ? "" : base.startsWith("/") ? base : `/${base}`;
  return prefix.replace(/\/+$/, "") + path;
}

/**
 * Find the paths a route on an app or router is served at, through every chain of mounts in its file.
 *
 * @param name (string): the app or router the route is registered on.
 * @param path (string): the route path, starting with "/".
 * @param uses (Map<string, [string, string | null][]>): what each Express router is mounted on, and at which prefix.
 * @param receivers (Set<string>): the names the file binds to an app or router.
 * @return (string[]): the paths, without repeats; empty when every chain has a prefix that is not literal.
 */
function served(
  name: string,
  path: string,
  uses: Map<string, [string, string | null][]>,
  receivers: Set<string>,
): string[] {
  const out: string[] = [];
  const pending: [string, string, Set<string>][] = [[name, path, new Set([name])]];
  while (pending.length > 0) {
    const [current, at, seen] = pending.shift()!;
    const parents = (uses.get(current) ?? []).filter(
      ([parent]) => !seen.has(parent) && (receivers.has(parent) || parent === "app" || parent === "router"),
    );
    if (parents.length === 0 && !out.includes(at)) out.push(at);
    for (const [parent, prefix] of parents) {
      if (prefix !== null) pending.push([parent, prefixed(prefix, at), new Set([...seen, parent])]);
    }
  }
  return out;
}

/**
 * Read the prefix of the router a route is registered on, from the call the nearest assignment before it makes.
 *
 * @param router (Node): the node of the route's receiver.
 * @param mounts (Map<number, [string, Node]>): the prefix keyword and arguments of each router call, by the start of the name it is assigned to.
 * @param bindings (Binding[]): the names the file binds.
 * @param scopes ([number, number][]): the file's scopes.
 * @param classes (Set<string>): the scopes that are class bodies, whose names only the body itself sees.
 * @param text (Text): the file text.
 * @return (string | null): the prefix, "" when the router has none or is not created in the file, or null when it is not a literal.
 */
function mountedPrefix(
  router: Node,
  mounts: Map<number, [string, Node]>,
  bindings: Binding[],
  scopes: [number, number][],
  classes: Set<string>,
  text: Text,
): string | null {
  const name = text.node(router);
  const at = text.span(router).start;
  const innermost = (offset: number) =>
    scopes
      .filter(([start, end]) => start <= offset && offset < end)
      .reduce((a, b) => (b[0] > a[0] || (b[0] === a[0] && b[1] < a[1]) ? b : a));
  const here = innermost(at);
  const starts = bindings
    .filter((b) => {
      const bound = b.kind === "import" ? b.name || (b.value.split("#")[1] ?? b.value.split(".")[0]) : b.name;
      return ["var", "walrus", "loop", "enter", "import"].includes(b.kind) && bound === name && b.span.start < at;
    })
    .map((b) => b.span.start)
    .filter((begin) => {
      const scope = innermost(begin);
      return scope === here || (scope[0] <= at && at < scope[1] && !classes.has(scope.join(":")));
    });
  const mount = mounts.get(starts.reduce((a, b) => Math.max(a, b), -1));
  if (mount === undefined) return "";
  for (const argument of namedChildren(mount[1])) {
    if (argument.type !== "keyword_argument") continue;
    if (text.node(argument.childForFieldName("name")!) !== mount[0]) continue;
    const value = text.node(argument.childForFieldName("value")!);
    return value === "None" ? "" : literal(value);
  }
  return namedChildren(mount[1]).some((a) => a.type === "list_splat" || a.type === "dictionary_splat") ? null : "";
}

/**
 * Read the paths of a route or of the class that holds it: the string literal captured under a name, or each
 * literal of a Java array once, [""] when its Java mapping sets no path, or [null] when a path is not a literal.
 *
 * @param text (Text): the file text.
 * @param caps (Map<string, Node>): the captures of the route or class.
 * @param name (string): the capture of the literal path, "route.path" or "route.prefix".
 * @return ((string | null)[]): the paths, [""] for no path or an empty array, or [null] when one is not a literal.
 */
function mapped(text: Text, caps: Map<string, Node>, name: string): (string | null)[] {
  const isComment = (c: Node) => c.type === "line_comment" || c.type === "block_comment";
  const node = caps.get(name);
  if (node !== undefined && node.type === "element_value_array_initializer") {
    const items = namedChildren(node)
      .filter((c) => !isComment(c))
      .map((c) => literal(text.node(c)));
    if (items.includes(null)) return [null];
    return items.length ? [...new Set(items)] : [""];
  }
  if (node !== undefined) return [literal(text.node(node))];
  const mapping = caps.get("route.mapping");
  for (const child of mapping !== undefined ? namedChildren(mapping) : []) {
    if (isComment(child)) continue;
    if (child.type === "element_value_pair") {
      if (["value", "path"].includes(text.node(child.childForFieldName("key")!))) return [null];
      continue;
    }
    return mapped(text, new Map([["route.path", child]]), "route.path");
  }
  return [""];
}

/**
 * Turn the route captures of a file into routes, one per method, skipping any whose path or methods are not literal
 * or whose receiver is not a known app or router.
 *
 * @param language (string): the language id.
 * @param found (Map<number, Map<string, Node>>): the route captures, by the start of their verb.
 * @param owners (Map<string, Node>[]): the captures of the classes whose mapping prefixes the routes inside them.
 * @param text (Text): the file text.
 * @param decls (Map<string, number>): the declarations, by span.
 * @param receivers (Set<string>): the names the file binds to an app or router.
 * @param mounted ((router: Node) => string | null): reads the prefix of the router a route is registered on.
 * @param uses (Map<string, [string, string | null][]>): what each Express router is mounted on, and at which prefix.
 * @return (Route[]): the routes, in document order.
 */
function routesOf(
  language: string,
  found: Map<number, Map<string, Node>>,
  owners: Map<string, Node>[],
  text: Text,
  decls: Map<string, number>,
  receivers: Set<string>,
  mounted: (router: Node) => string | null,
  uses: Map<string, [string, string | null][]>,
): Route[] {
  const out: Route[] = [];
  for (const [, caps] of [...found.entries()].sort(([a], [b]) => a - b)) {
    const handler = caps.get("route.handler");
    const receiver = caps.get("route.receiver");
    if (handler === undefined) continue;
    if (!caps.has("route.named") && receiver !== undefined && !receivers.has(text.node(receiver))) continue;
    const paths = mapped(text, caps, "route.path");
    const verb = HTTP.verbs[text.node(caps.get("route.verb")!)]!;
    const listed = caps.has("route.methods") ? methods(text.node(caps.get("route.methods")!)) : [verb];
    const held = owners.filter(
      (o) =>
        o.get("route.owner")!.startIndex <= handler.startIndex && handler.startIndex < o.get("route.owner")!.endIndex,
    );
    const router = caps.get("route.router");
    let prefixes: (string | null)[] = [router !== undefined ? mounted(router) : ""];
    if (held.length) {
      const owner = held[held.length - 1]!;
      prefixes = mapped(text, owner, "route.prefix");
    }
    const span = text.span(handler);
    const target = text.node(handler);
    const handled = decls.has(`${span.start}:${span.end}`) || !PATH.test(target) ? "" : target;
    const [line, quote] = lineOf(text, caps.get("route.verb")!);
    const seen = new Set<string>();
    for (const prefix of prefixes) {
      for (let path of paths) {
        let methodsHere = listed;
        const explicit = VERB_PATH.exec(path ?? "");
        if (explicit && HTTP.methods.includes(explicit[1]!) && verb === "ANY")
          [methodsHere, path] = [[explicit[1]!], explicit[2]!];
        if (held.length || prefix !== "") {
          if (prefix === null || path === null) continue;
          path = path ? `${prefix.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}` : prefix;
        }
        if (path === null || methodsHere === null) continue;
        if (HTTP.slash.includes(language) && !path.startsWith("/")) path = `/${path}`;
        if (!path.startsWith("/")) continue;
        const named = caps.get("route.named") ?? receiver;
        const fulls = held.length > 0 || named === undefined ? [path] : served(text.node(named), path, uses, receivers);
        for (const full of fulls) {
          for (const method of methodsHere) {
            const key = `${method} ${template(full)}`;
            if (seen.has(key)) continue;
            seen.add(key);
            out.push({
              method,
              path: template(full),
              handler: handled,
              at: span.start,
              span: line,
              excerpt: quote,
              id: "",
            });
          }
        }
      }
    }
  }
  return out;
}

/**
 * Whether a client call's options, captured as not readable, are an object literal or absent after all.
 *
 * @param name (string): the capture name.
 * @param node (Node): the captured node.
 * @return (boolean): true when the capture says nothing about the call.
 */
function isPlain(name: string, node: Node): boolean {
  const opened = ["request.unknown", "request.dynamic", "request.opaque"].includes(name);
  return opened && ["object", "null", "undefined"].includes(node.type);
}

/**
 * Turn the client call captures of a file into requests, keeping those whose URL is a literal with a path that nothing else in
 * the call can change.
 *
 * @param found (Map<number, Map<string, Node>>): the client call captures, by the start of their verb.
 * @param text (Text): the file text.
 * @return (Request[]): the requests, in document order, with the method "" when the call does not fix it.
 */
function requestsOf(found: Map<number, Map<string, Node>>, text: Text): Request[] {
  const out: Request[] = [];
  for (const [, caps] of [...found.entries()].sort(([a], [b]) => a - b)) {
    const url = caps.has("request.url") ? literal(text.node(caps.get("request.url")!)) : null;
    const origin = ORIGIN.exec(url ?? "");
    let path = UNTIL_QUERY.exec(origin && url !== null ? url.slice(origin[0].length) : (url ?? ""))![0];
    if (origin && !path) path = "/";
    if (url === null || !path.startsWith("/") || caps.has("request.dynamic")) continue;
    const verb = caps.get("request.verb")!;
    let method = HTTP.verbs[text.node(verb)]!;
    if (caps.has("request.method")) {
      const listed = methods(text.node(caps.get("request.method")!));
      method = listed !== null && listed.length === 1 ? listed[0]! : "";
    }
    const [line, quote] = lineOf(text, verb);
    const at = text.span(verb).start;
    out.push({
      method: caps.has("request.unknown") ? "" : method,
      path,
      client: caps.has("request.client") ? text.node(caps.get("request.client")!) : "",
      host: origin !== null || caps.has("request.opaque"),
      at,
      span: line,
      excerpt: quote,
    });
  }
  return out;
}

/**
 * Run a language's resolution queries over a file and keep its scopes, bindings, imports, and bases.
 *
 * @param language (string): the language id.
 * @param t (LanguageSpec): the language tables.
 * @param root (Node): the root node.
 * @param text (Text): the file text.
 * @param model (FileModel): the parsed file, which receives the scopes and bindings.
 * @return (Promise<void>): resolves once the model holds them.
 */
async function resolution(language: string, t: LanguageSpec, root: Node, text: Text, model: FileModel): Promise<void> {
  const query = await resolutionQuery(language);
  if (query === null) return;
  const decls = new Map(model.declarations.map((d, i) => [`${d.span.start}:${d.span.end}`, i]));
  const scopes = new Map<string, [number, number]>();
  const comprehensions = new Map<string, [number, number]>();
  const out: Binding[] = [];
  const routes = new Map<number, Map<string, Node>>();
  const owners = new Map<number, Map<string, Node>>();
  const requests = new Map<number, Map<string, Node>>();
  const apps: [string, string][] = [];
  const mounts = new Map<number, [string, Node]>();
  const classes = new Set<string>();
  const uses = new Map<string, [string, string | null][]>();
  const bind = (kind: string, name: string, value: string, span: Span, owner: number | null = null) =>
    out.push({ kind, name, value, span, owner });
  for (const match of query.matches(root)) {
    const caps = new Map<string, Node[]>();
    for (const capture of match.captures) caps.set(capture.name, [...(caps.get(capture.name) ?? []), capture.node]);
    const one = (name: string): Node | null => caps.get(name)?.[0] ?? null;
    for (const node of caps.get("local.scope") ?? []) {
      const span = text.span(node);
      scopes.set(`${span.start}:${span.end}`, [span.start, span.end]);
    }
    for (const node of caps.get("local.scope.comprehension") ?? []) {
      const span = text.span(node);
      comprehensions.set(`${span.start}:${span.end}`, [span.start, span.end]);
    }
    const ref = one("reference");
    if (ref !== null) {
      const [line, quote] = lineOf(text, ref);
      model.references?.push({ name: text.node(ref), at: text.span(ref).start, span: line, excerpt: quote });
      continue;
    }
    const body = one("route.class");
    if (body !== null) {
      classes.add(`${text.span(body).start}:${text.span(body).end}`);
      continue;
    }
    const app = one("route.app");
    if (app !== null) {
      apps.push([text.node(app), text.node(one("route.factory")!)]);
      continue;
    }
    const mount = one("route.mount");
    if (mount !== null) {
      const keyword = HTTP.prefixes[text.node(one("route.factory")!)]!;
      mounts.set(text.span(mount).start, [keyword, one("route.arguments")!]);
      continue;
    }
    const chain = one("route.chain");
    if (chain !== null) {
      const chainedOn = one("route.receiver")!;
      for (const [verb, handler] of chained(chain)) {
        if (!CHAIN_VERBS.includes(text.node(verb))) continue;
        const entry = routes.get(verb.startIndex) ?? new Map<string, Node>();
        entry.set("route.receiver", chainedOn);
        entry.set("route.path", one("route.path")!);
        entry.set("route.verb", verb);
        entry.set("route.handler", handler);
        if (["app", "router"].includes(text.node(chainedOn))) entry.set("route.named", chainedOn);
        routes.set(verb.startIndex, entry);
      }
      continue;
    }
    const use = one("mount.args");
    if (use !== null) {
      addUse(uses, text.node(one("mount.receiver")!), use, text);
      continue;
    }
    const anchor = one("route.owner") ?? one("route.verb");
    if (anchor !== null) {
      const bucket = caps.has("route.owner") ? owners : routes;
      const entry = bucket.get(anchor.startIndex) ?? new Map<string, Node>();
      for (const [key, nodes] of caps) if (key.startsWith("route.")) entry.set(key, nodes[0]!);
      bucket.set(anchor.startIndex, entry);
      continue;
    }
    const verb = one("request.verb");
    if (verb !== null) {
      const entry = requests.get(verb.startIndex) ?? new Map<string, Node>();
      for (const [key, nodes] of caps)
        if (key.startsWith("request.") && !isPlain(key, nodes[0]!)) entry.set(key, nodes[0]!);
      requests.set(verb.startIndex, entry);
      continue;
    }
    const module = one("import.module") ?? one("import.path");
    if (module !== null) {
      const local = one("local.definition.import") ?? one("import.default");
      const name = one("import.name");
      const member = one("import.default") !== null ? "default" : name !== null ? text.node(name) : "";
      const sep = t.resolve!.modules!.separator ?? "/";
      const head = groupPaths(module)
        .map((path) => text.node(path) + sep)
        .join("");
      const written = caps.has("import.module")
        ? specifier(text.node(module))
        : module
            .childrenForFieldName("path")
            .filter((c): c is Node => c?.isNamed === true)
            .map((c) => text.node(c))
            .join(sep);
      const spec = head + written + (member ? `#${member}` : "");
      bind(
        caps.has("import.star") ? "star" : "import",
        local !== null ? text.node(local) : caps.has("import.global") ? "global" : "",
        spec,
        text.span(module),
      );
      const statement = one("import.reexport");
      if (statement !== null) bind("reexport", "", "", text.span(statement));
      continue;
    }
    for (const [key, nodes] of caps) {
      if (!key.startsWith("local.definition") || key === "local.definition.import") continue;
      const suffix = key === "local.definition" ? "var" : key.slice("local.definition.".length);
      const kind = ["field", "loop", "enter", "write", "walrus"].includes(suffix) ? suffix : "var";
      const declared = one("local.type") ?? one("local.elems");
      const value = one("local.value");
      let desc = declared !== null ? cleanType(text.node(declared)) : "";
      if (desc.startsWith("type:") && caps.has("local.elems")) desc = `elems:${desc.slice(5)}`;
      if (!desc && value !== null) desc = describe(t, value, text);
      bind(kind, text.node(nodes[0]!), desc, text.span(nodes[0]!));
    }
    const narrow = one("local.narrow");
    const named = narrow !== null ? cleanType(text.node(one("local.type")!)) : "";
    const region = named.startsWith("type:") ? guarded(one("local.check")!, text) : null;
    if (region !== null) bind("narrow", text.node(narrow!), named, region);
    const pkg = one("local.package");
    if (pkg !== null) bind("package", "", pyCollapseWs(text.node(pkg), ""), text.span(pkg));
    const bound = one("local.bound");
    const limiter = bound !== null ? one("local.type") : null;
    const limit = limiter !== null ? cleanType(text.node(limiter)) : "";
    if (bound !== null && (limit.startsWith("type:") || limiter === null))
      bind("bound", text.node(bound), limit, text.span(bound));
    const mixin = one("local.mixin");
    const mixed = mixin !== null ? cleanType(text.node(mixin)) : "";
    if (mixed.startsWith("type:")) bind("mixin", mixed.slice(5), "", text.span(mixin!));
    const using = one("local.using");
    const used = using !== null ? USING.exec(text.node(using)) : null;
    if (used !== null) bind("using", used[2]!, `path:${pyCollapseWs(used[1]!, "")}`, text.span(using!));
    const typing = one("local.typing");
    if (typing !== null) bind("typing", "", "", text.span(typing));
    const owner = one("local.owner");
    const ownerSpan = owner !== null ? text.span(owner) : null;
    const index = ownerSpan !== null ? (decls.get(`${ownerSpan.start}:${ownerSpan.end}`) ?? null) : null;
    const returned = one("local.return");
    const returns = returned !== null ? cleanType(text.node(returned)) : "";
    const shape = returned !== null && index !== null ? shapeType(text.node(returned)) : [];
    for (const [key, desc] of shape) bind("shape", key, desc, text.span(returned!), index);
    if (returns && index !== null && !shape.length) bind("return", "", returns, text.span(returned!), index);
    const generics = one("local.generics");
    for (const [key, kind] of [
      ["local.params", "sig"],
      ["local.alias", "alias"],
    ] as const) {
      const node = one(key);
      if (node !== null && index !== null) {
        bind(kind, generics !== null ? text.node(generics) : "", text.node(node), text.span(node), index);
      }
    }
    const callback = one("local.callback");
    if (callback !== null) out.push(...callbacks(t, callback, text));
    const pattern = one("local.destructure");
    if (pattern !== null) out.push(...destructured(t, pattern, one("local.value")!, text));
    let base = one("local.base");
    if (base === null && caps.has("name") && BASES.some((key) => caps.has(key) && !isCall(t, caps.get(key)![0]!))) {
      base = one("name");
    }
    if (base !== null) {
      const named = cleanType(text.node(base));
      const held = owner !== null && index === null ? cleanType(text.node(owner)) : "";
      const args = base.childForFieldName("arguments");
      if (named.startsWith("type:")) {
        bind("base", named.slice(5), held.slice(5), text.span(base), index);
      } else if (isCall(t, base) && args !== null) {
        const names = namedChildren(args)
          .filter((c) => c.type !== "comment")
          .map((c) => (c.type === "identifier" ? text.node(c) : ""));
        bind("base", names.join(","), describe(t, base, text), text.span(base), index);
      }
    }
    const result = one("local.result");
    if (result !== null) bind("result", "", describe(t, result, text), text.span(result));
    const alias = one("export.alias");
    if (alias !== null) {
      const file = model.source.path.slice(model.source.path.lastIndexOf("/") + 1);
      bind("import", text.node(alias), `./${file}#${text.node(one("export.local")!)}`, text.span(alias));
    }
    for (const key of ["export.default", "export.table"]) {
      const node = one(key);
      if (node !== null) bind(key.slice(7), text.node(node), "", text.span(node));
    }
  }
  const ordered = (spans: Map<string, [number, number]>) =>
    [...spans.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  model.scopes = ordered(new Map([...scopes, ...comprehensions]));
  model.comprehensions = ordered(comprehensions);
  const express = new Set(
    out
      .filter((b) => b.kind === "import" && b.value.split("#")[0] === "express")
      .map((b) => b.name || (b.value.split("#")[1] ?? "")),
  );
  model.routes = routesOf(
    language,
    routes,
    [...owners.entries()].sort(([a], [b]) => a - b).map(([, entry]) => entry),
    text,
    decls,
    new Set(apps.filter(([, factory]) => express.has(factory)).map(([name]) => name)),
    (router) => mountedPrefix(router, mounts, out, [...scopes.values()], classes, text),
    uses,
  );
  model.requests = requestsOf(requests, text);
  model.bindings = [...model.bindings, ...out].sort(
    (a, b) =>
      a.span.start - b.span.start ||
      a.span.end - b.span.end ||
      comparePy(a.kind, b.kind) ||
      comparePy(a.name, b.name) ||
      comparePy(a.value, b.value),
  );
}

/** Read a literal table declaration on a class. @param language (string): language. @param node (Node): class. @param text (Text): source. @param name (string): class name. @param owner (number): declaration index. @return (Binding | null): mapping. */
function tableMapping(language: string, node: Node, text: Text, name: string, owner: number): Binding | null {
  const literal = `(["'])([A-Za-z_][A-Za-z0-9_.]*)\\1`;
  const body = node.childForFieldName("body");
  const candidates: [Node, string, string][] = [];
  for (const child of body === null ? [] : namedChildren(body)) {
    if (language === "python" && child.type === "expression_statement") {
      candidates.push([child, `__tablename__\\s*=\\s*${literal}`, "query"]);
    } else if (language === "python" && child.type === "class_definition") {
      const named = child.childForFieldName("name");
      const inner = child.childForFieldName("body");
      if (named !== null && text.node(named) === "Meta" && inner !== null) {
        for (const c of namedChildren(inner)) candidates.push([c, `db_table\\s*=\\s*${literal}`, "objects"]);
      }
    } else if (
      ["typescript", "tsx", "javascript"].includes(language) &&
      ["public_field_definition", "field_definition"].includes(child.type)
    ) {
      candidates.push([child, `static\\s+tableName\\s*=\\s*${literal};?`, "static"]);
    } else if (language === "ruby" && child.type === "assignment") {
      candidates.push([child, `self\\.table_name\\s*=\\s*${literal}`, "record"]);
    }
  }
  const annotations = namedChildren(node).filter((c) => ["modifiers", "attribute_list"].includes(c.type));
  let fallback = false;
  let entity: Node | null = null;
  for (const group of annotations) {
    for (const child of namedChildren(group)) {
      const raw = text.node(child);
      if (language === "java") {
        candidates.push([child, `@Table\\s*\\(\\s*name\\s*=\\s*${literal}\\s*\\)`, "mapped"]);
        if (["@Entity", "@Entity()"].includes(raw)) {
          fallback = true;
          entity = child;
        }
      } else if (language === "c_sharp") {
        candidates.push([child, `Table\\s*\\(\\s*${literal}\\s*\\)`, "mapped"]);
      }
    }
  }
  const found: [string, string, Node][] = [];
  for (const [c, pattern, mode] of candidates) {
    const match = new RegExp(`^${pattern}$`).exec(text.node(c).trim());
    if (match !== null) found.push([match[2]!, mode, c]);
  }
  const declared = candidates.filter(([c]) =>
    /^(?:__tablename__|db_table|static\s+tableName|self\.table_name|@Table|Table)(?![\p{L}\p{N}_])/u.test(
      text.node(c).trim(),
    ),
  ).length;
  if (found.length === 1 && declared === 1)
    return { kind: "mapping", name: found[0]![0], value: found[0]![1], span: text.span(found[0]![2]), owner };
  if (fallback && found.length === 0 && !candidates.some(([c]) => /^@(?:\w+\.)*Table\b/.test(text.node(c)))) {
    return { kind: "mapping", name, value: "mapped", span: text.span(entity ?? node), owner };
  }
  return null;
}

/**
 * Blank the macro names a grammar cannot parse, such as an export macro before a class name, keeping offsets.
 *
 * @param t (LanguageSpec): the language tables, whose "macros" patterns capture the names to blank.
 * @param text (string): the file text.
 * @return (string): the text with each captured name replaced by spaces.
 */
function masked(t: LanguageSpec, text: string): string {
  for (const pattern of t.macros ?? []) {
    const spans = [...text.matchAll(new RegExp(pattern, "gd"))]
      .filter((m) => [...m[1]!].every((ch) => ch.charCodeAt(0) < 128))
      .map((m) => m.indices![1]!);
    for (const [start, end] of spans.reverse()) text = text.slice(0, start) + " ".repeat(end - start) + text.slice(end);
  }
  if (t.branches) return firstBranch(text);
  return t.preprocessor ? unguarded(text) : text;
}

/**
 * Put a ";" in place of the space before each brace that closes a one-line body, for a grammar that needs it.
 *
 * @param t (LanguageSpec): the language tables, whose "closers" patterns match the lines with such bodies.
 * @param text (string): the file text.
 * @return (string): the text, with the same offsets.
 */
function closed(t: LanguageSpec, text: string): string {
  for (const pattern of t.closers ?? []) {
    text = text.replace(new RegExp(pattern, "g"), (line) => line.replace(CLOSER, ";"));
  }
  return text;
}

/**
 * Keep only the first branch of each conditional directive block, blanking the directives and the other branches.
 *
 * @param text (string): the file text.
 * @return (string): the text with those lines replaced by spaces, keeping offsets.
 */
function firstBranch(text: string): string {
  const lines = text.split("\n");
  const stack: boolean[] = [];
  lines.forEach((line, k) => {
    const word = DIRECTIVE.exec(line)?.[1] ?? "";
    const dropped = stack.some((b) => b);
    if (word.startsWith("if")) stack.push(false);
    else if (word === "endif" && stack.length) stack.pop();
    else if (word && stack.length) stack[stack.length - 1] = true;
    const body = line.replace(/\r+$/, "");
    if ((word || dropped) && [...line].every((ch) => ch.charCodeAt(0) < 128))
      lines[k] = " ".repeat(body.length) + line.slice(body.length);
  });
  return lines.join("\n");
}

/**
 * Blank the directives of each conditional block that has no else branch, so its body parses as plain code.
 *
 * @param text (string): the file text.
 * @return (string): the text with those directive lines, up to any comment, replaced by spaces.
 */
function unguarded(text: string): string {
  const lines = text.split("\n");
  const stack: [number[], boolean][] = [];
  const blank: number[] = [];
  let i = 0;
  while (i < lines.length) {
    const span = [i];
    while (
      lines[span[span.length - 1]!]!.replace(/\r+$/, "").endsWith("\\") &&
      span[span.length - 1]! + 1 < lines.length
    ) {
      span.push(span[span.length - 1]! + 1);
    }
    const word = DIRECTIVE.exec(lines[i]!)?.[1] ?? "";
    if (word.startsWith("if")) stack.push([span, false]);
    else if (word === "endif" && stack.length) {
      const [opened, other] = stack.pop()!;
      if (!other) blank.push(...opened, ...span);
    } else if (word && stack.length) stack[stack.length - 1]![1] = true;
    i = span[span.length - 1]! + 1;
  }
  for (const k of blank) {
    const line = lines[k]!;
    const marks = [line.indexOf("//"), line.indexOf("/*")].filter((at) => at >= 0);
    const cut = marks.length ? Math.min(...marks) : line.replace(/\r+$/, "").length;
    if ([...line.slice(0, cut)].every((ch) => ch.charCodeAt(0) < 128)) lines[k] = " ".repeat(cut) + line.slice(cut);
  }
  return lines.join("\n");
}

/**
 * Parse one source file into its declarations, module references, call sites, bindings, and syntax notices.
 *
 * @param source (SourceFile): the file, with its language and text.
 * @return (Promise<FileModel>): the parsed file; throws when the parser returns no tree.
 */
export async function parseFile(source: SourceFile): Promise<FileModel> {
  const [lang, query] = await grammar(source.language);
  const { Parser: ParserClass } = await runtime!;
  const t = tables(source.language);
  const text = new Text(source.text);
  const parser: Parser = new ParserClass();
  parser.setLanguage(lang);
  const readable = masked(t, source.text);
  const tree = parser.parse(readable);
  let retried: typeof tree = null;
  try {
    if (tree === null) throw new Error("the parser returned no tree");
    const model: FileModel = {
      source,
      lines: text.lineStarts.length,
      declarations: [],
      modules: [],
      calls: [],
      bindings: [],
      scopes: [],
      comprehensions: [],
      routes: [],
      requests: [],
      references: [],
      notices: [],
      id: "",
    };
    let root = tree.rootNode;
    if (root.hasError) {
      model.notices = syntaxErrors(root, source.source_id);
      const text = closed(t, readable);
      retried = text !== readable ? parser.parse(text) : null;
      const left = retried !== null ? syntaxErrors(retried.rootNode, source.source_id) : model.notices;
      if (retried !== null && left.length < model.notices.length) {
        root = retried.rootNode;
        model.notices = left;
      }
    }
    const roles = new Map<number, [Node, Set<string>]>();
    for (const capture of query.captures(root)) {
      let entry = roles.get(capture.node.id);
      if (entry === undefined) {
        entry = [capture.node, new Set()];
        roles.set(capture.node.id, entry);
      }
      entry[1].add(capture.name);
    }
    const ordered = [...roles.values()].sort(
      ([a], [b]) => a.startIndex - b.startIndex || b.endIndex - a.endIndex || comparePy(a.type, b.type),
    );
    const directory = dirname(source.path);
    const relative = t.relative !== undefined ? new RegExp(t.relative, "u") : null;
    const require = t.require;
    const labels = new Labels(
      t,
      ordered.filter(([, kinds]) => kinds.has("call")).map(([node]) => node),
      text,
    );
    const module = (raw: string, rel: boolean, node: Node): boolean => {
      const spec = specifier(raw);
      if (spec) {
        model.modules.push({
          specifier: spec,
          module: moduleName(directory, spec, rel),
          relative: rel,
          span: text.span(node),
          excerpt: head(text.node(node), LIMITS.import),
          id: "",
        });
      }
      return spec !== "";
    };
    const exportList = listedExports(t, root, text);
    const stack: [number, number][] = [];
    const heads = new Set<number>();
    const specs: [Node, number][] = [];
    for (const [node, kinds] of ordered) {
      while (stack.length && stack[stack.length - 1]![1] <= node.startIndex) stack.pop();
      const parent = stack.length ? stack[stack.length - 1]![0] : null;
      const declared = kinds.has("decl") || kinds.has("call") ? declaration(t, node, text) : null;
      if (declared !== null) {
        let kind = declared[0];
        if (declared[2] !== null) heads.add(declared[2].id);
        const name = clean(declared[1], LIMITS.callee);
        const owner = parent !== null && name ? model.declarations[parent]! : null;
        const typed = kind === "function" || kind === "method" || ["c", "cpp", "rust"].includes(source.language);
        const owned = name && typed ? ownerType(source.language, node, text) : null;
        const held = name && node.type === "method_definition" ? holder(node, text) : "";
        const prefix = [owner !== null ? owner.qualified : "", held, owned ?? ""].filter((part) => part).join(".");
        if (name && hasControl(prefix + name)) {
          const line = node.startPosition.row + 1;
          const message = `line ${line} declares a name with a control character; the declaration is skipped`;
          model.notices.push({ path: source.source_id, line, code: "invalid_name", message });
        } else if (name) {
          if (kind === "function" && (owned || (owner !== null && METHOD_OWNERS.has(owner.kind)))) kind = "method";
          const spec = t.declarations?.[node.type];
          const last = typeof spec === "object" && spec.rest && node.parent !== null ? node.parent : node;
          const body = text.node(node);
          model.declarations.push({
            kind,
            name,
            qualified: prefix ? `${prefix}.${name}` : name,
            parent,
            owner_type: owned,
            span: text.span(node, last),
            signature: head(body.split("\n", 1)[0]!.replace(TRAILING_WS, ""), LIMITS.signature),
            excerpt: head(body, LIMITS.declaration),
            stub: isStub(t, node, text),
            exported: typeof spec === "object" && spec.patterns !== undefined,
            visible: isExported(t, node, text, [kind, name], owner, exportList),
            bodyless: node.type.endsWith("_signature"),
            id: "",
          });
          specs.push([node, model.declarations.length - 1]);
          if (kind === "class") {
            const mapping = tableMapping(source.language, node, text, name, model.declarations.length - 1);
            if (mapping !== null) model.bindings.push(mapping);
          }
          stack.push([model.declarations.length - 1, last.endIndex]);
          continue;
        }
      }
      if (declared !== null && t.elixir !== undefined) continue;
      if (kinds.has("call") && !heads.has(node.id)) {
        const called = clean(callee(own(t.calls, node.type) ?? null, node, text), LIMITS.callee);
        if (!called) continue;
        const forced = require !== undefined ? own(require.callees, called) : undefined;
        if (require !== undefined && forced !== undefined) {
          let arg = node.childForFieldName(require.argument) ?? firstOf(node, [require.argument]);
          if (arg !== null && !require.types.includes(arg.type)) arg = namedChildren(arg)[0] ?? null;
          if (arg !== null && require.types.includes(arg.type)) {
            const raw = text.node(arg);
            if (module(raw, forced || relative?.test(raw) === true, node)) continue;
          }
        }
        model.calls.push({
          callee: called,
          caller: parent,
          span: text.span(node),
          excerpt: head(text.node(node), LIMITS.call),
          id: "",
          args: arity(t, node),
          label: labels.of(own(t.calls, node.type) ?? null, node),
          plain: unwrapped(t, node, text),
        });
      }
      if (kinds.has("import")) {
        const rule = own(t.imports, node.type)!;
        const raws = rule.rest
          ? [text.text.slice(children(node)[0]!.endIndex, node.endIndex).replace(/;+$/, "")]
          : importNodes(rule, node).flatMap((named) => listed(named, text));
        for (const raw of raws) module(raw, relative?.test(pyStrip(raw)) === true, node);
      }
    }
    await resolution(source.language, t, root, text, model);
    if (source.language === "go") model.go = readTypes(root, specs, source.path, (node) => text.node(node));
    const possible = await resolutionQuery(source.language, "possible");
    if (possible !== null) {
      model.possible = t.preprocessor
        ? readPointers(possible, root, text, t.id === "cpp")
        : readEmitters(possible, root, text, literal);
    }
    return model;
  } finally {
    tree?.delete();
    retried?.delete();
    parser.delete();
  }
}
