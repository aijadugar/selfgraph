import { normalizeSourceText } from "../ids.js";
import { cpLen } from "../internal/py.js";
import type { CodeNotice } from "../models.js";
import { DATA, tables } from "./languages.js";
import type { Declaration, FileModel, ProjectModel, ResolvedEdge } from "./model.js";
import { FUNC_KINDS, TYPE_KINDS } from "./resolve.js";
import {
  constructed,
  DEFINITION,
  descriptor,
  packageOf,
  type ScipDocument,
  type ScipIndex,
  symbolName,
} from "./scip.js";

const [UTF8, UTF16, UTF32] = [1, 2, 3];
const NAME_CHARS = 1000;
const CALLEE_CHARS: number = DATA.excerpts.callee;
const CALLEE_SPAN = 4096;
const ALIGN_PARTS = 8;
const SPACES = new Set(" \t\n\r\f\v");
const BREAKS = new Set(" \t()[]{},;");
const JOINS = ["?->", "->", "&.", "?.", "::", "."];
const STANDINS = new Set("this self Self super base static parent cls new var it $this constructor default".split(" "));
const INITIALIZERS = new Set(["__init__", "__new__"]);

type CallSite = FileModel["calls"][number];
type Place = [model: FileModel, declaration: number];

interface Found {
  start: number;
  end: number;
  symbol: string;
  defines: boolean;
}

interface Side {
  index: number;
  calls: Map<number, [number, string][]>;
  locals: Map<string, Place[]>;
}

type Covering = Map<number, Side[]>;

interface Links {
  defined: Map<string, Place[]>[];
  named: Map<string, Set<string>>[];
  torn: Set<string>;
}

/**
 * Add a value to the list a map holds under a key.
 *
 * @param map (Map<K, V[]>): the map.
 * @param key (K): the key.
 * @param value (V): the value.
 */
function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const held = map.get(key);
  if (held) held.push(value);
  else map.set(key, [value]);
}

/**
 * Find the first number in a sorted list that is not below another.
 *
 * @param values (readonly number[]): the sorted numbers.
 * @param value (number): the number to place.
 * @return (number): the position, the list's length when every number is below it.
 */
function lowerBound(values: readonly number[], value: number): number {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (values[mid]! < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Tell whether a character can be part of a name.
 *
 * @param char (string | undefined): one character, or undefined past the end of the text.
 * @return (boolean): true for an ASCII letter, digit, "_", or "$", and for any character outside ASCII.
 */
function isWord(char: string | undefined): boolean {
  return char !== undefined && char !== "" && (char > "\x7f" || /^[A-Za-z0-9_$]/.test(char));
}

class Lines {
  readonly chars: string | string[];
  readonly starts: number[] = [0];
  readonly ascii: boolean;
  readonly text: string;
  readonly aliases = new Map<string, string[]>();
  readonly named = new Map<string, number[]>();
  private readonly units = new Map<number, number[]>();

  /**
   * Prepare what every document of a file is checked against, so that a second document costs only its own size.
   *
   * @param model (FileModel): the file.
   */
  constructor(model: FileModel) {
    const { text } = model.source;
    this.text = text;
    for (const b of model.bindings) if (b.kind === "import" && b.name) push(this.aliases, b.name, b.value);
    for (const [i, decl] of model.declarations.entries()) push(this.named, decl.name, i);
    this.chars = cpLen(text) === text.length ? text : Array.from(text);
    let ascii = true;
    for (let i = 0; i < this.chars.length; i++) {
      const char = this.chars[i]!;
      if (char === "\n") this.starts.push(i + 1);
      else if (char > "\x7f") ascii = false;
    }
    this.ascii = ascii;
  }

  /**
   * The text between two character offsets.
   *
   * @param start (number): the first character.
   * @param end (number): the one after the last.
   * @return (string): the text.
   */
  slice(start: number, end: number): string {
    const part = this.chars.slice(start, end);
    return typeof part === "string" ? part : part.join("");
  }

  /**
   * Turn a SCIP position into a character offset.
   *
   * @param line (number): the 0-based line.
   * @param column (number): the column, in the units of the encoding.
   * @param encoding (number): 1 for UTF-8 bytes, 2 for UTF-16 code units, 3 for characters.
   * @return (number | null): the offset, or null outside the line or inside a character.
   */
  offset(line: number, column: number, encoding: number): number | null {
    if (line >= this.starts.length) return null;
    const last = line + 1 < this.starts.length ? this.starts[line + 1]! - 1 : this.chars.length;
    const at = this.starts[line]!;
    if (this.ascii || encoding === UTF32) return at + column <= last ? at + column : null;
    let units = this.units.get(encoding);
    if (units === undefined) {
      units = [0];
      let total = 0;
      for (const char of this.chars) {
        const code = char.codePointAt(0)!;
        const extra = encoding === UTF16 ? 0 : Number(code > 0x7f) + Number(code > 0x7ff);
        total += 1 + extra + Number(code > 0xffff);
        units.push(total);
      }
      this.units.set(encoding, units);
    }
    const unit = units[at]! + column;
    const found = lowerBound(units, unit);
    return found <= last && units[found] === unit ? found : null;
  }
}

/**
 * The folder a SCIP project_root names, read as text and never opened.
 *
 * @param uri (string): the project_root, a file URI.
 * @return (string): the folder with "/" separators and no trailing one, or "" when it names none.
 */
function rootPath(uri: string): string {
  let path = uri;
  if (/^file:[/]{2}/i.test(uri)) {
    const rest = uri.slice(7);
    path = rest.slice(Math.max(rest.indexOf("/"), 0)).replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run;
      }
    });
  }
  path = path.replaceAll("\\", "/");
  return trimSlashes(/^\/[A-Za-z]:/.test(path) ? path.slice(1) : path);
}

/**
 * Drop the "/" characters a path ends with.
 *
 * @param path (string): the path.
 * @return (string): the path without them.
 */
function trimSlashes(path: string): string {
  let end = path.length;
  while (end && path[end - 1] === "/") end -= 1;
  return path.slice(0, end);
}

/**
 * The ways a document path can become a path under a root: a folder to take off its front, and one to put there.
 *
 * @param root (string): the real root path.
 * @param base (string): the folder the index says it was built in, or "".
 * @return ([string, string][][]): the way the two folders' paths give, when one holds the other, then the ways left when the index was built in a copy at another place, by the names of the folders around each.
 */
function moves(root: string, base: string): [string, string][][] {
  const real = trimSlashes(root.replaceAll("\\", "/"));
  let exact: [string, string][] = [];
  if (base && real === base) exact = [["", ""]];
  else if (base && real.startsWith(`${base}/`)) exact = [[`${real.slice(base.length + 1)}/`, ""]];
  else if (base?.startsWith(`${real}/`)) exact = [["", `${base.slice(real.length + 1)}/`]];
  const [inner, outer] = [real, base].map((path) => {
    const parts = path.split("/");
    return parts.slice(Math.max(1, parts.length - ALIGN_PARTS));
  }) as [string[], string[]];
  const moved: [string, string][] = [["", ""]];
  for (let n = 1; n <= inner.length; n++) moved.push([`${inner.slice(-n).join("/")}/`, ""]);
  for (let n = 1; n <= outer.length; n++) moved.push(["", `${outer.slice(-n).join("/")}/`]);
  return [exact, moved];
}

/**
 * Find the files of one root the documents of an index name, by the way that finds the most.
 *
 * @param index (ScipIndex): the index.
 * @param files (Map<string, FileModel>): the root's files by path.
 * @param ways ([string, string][]): the ways to try, as moves gives them.
 * @return ([number, FileModel][]): each document's number and its file.
 */
function aligned(index: ScipIndex, files: Map<string, FileModel>, ways: [string, string][]): [number, FileModel][] {
  let best: [number, FileModel][] = [];
  for (const [cut, add] of ways) {
    const hits: [number, FileModel][] = [];
    for (const [i, doc] of index.documents.entries()) {
      const model = doc.path.startsWith(cut) ? files.get(add + doc.path.slice(cut.length)) : undefined;
      if (model) hits.push([i, model]);
    }
    if (hits.length > best.length) best = hits;
  }
  return best;
}

/**
 * Pair the documents of an index with the parsed files they describe, comparing paths as text only.
 *
 * @param project (ProjectModel): the parsed project.
 * @param index (ScipIndex): the index.
 * @return ([ScipDocument, FileModel][]): the pairs, without a document that fits files of two roots.
 */
function matchFiles(project: ProjectModel, index: ScipIndex): [ScipDocument, FileModel][] {
  const files = project.roots.map(() => new Map<string, FileModel>());
  for (const model of project.files) files[model.source.root]!.set(model.source.path, model);
  const base = rootPath(index.root);
  for (const step of [0, 1]) {
    const found = new Map<number, FileModel[]>();
    for (const [r, root] of project.roots.entries()) {
      for (const [i, model] of aligned(index, files[r]!, moves(root, base)[step]!)) push(found, i, model);
    }
    if (found.size) {
      return [...found]
        .filter(([, models]) => models.length === 1)
        .sort((a, b) => a[0] - b[0])
        .map(([i, models]) => [index.documents[i]!, models[0]!]);
    }
  }
  return [];
}

/**
 * Tell whether a text is a name or holds it as a whole word.
 *
 * @param text (string): the text.
 * @param name (string): the name.
 * @return (boolean): true when it does.
 */
function holds(text: string, name: string): boolean {
  if (text === name) return true;
  let at = name ? text.indexOf(name) : -1;
  while (at >= 0) {
    if (!isWord(text[at - 1]) && !isWord(text[at + name.length])) return true;
    at = text.indexOf(name, at + 1);
  }
  return false;
}

/**
 * What a global symbol can be spelled as in source.
 *
 * @param symbol (string): the symbol.
 * @return ([string, string[]]): the kind of its last descriptor and its name; for a constructor also the name of its type; for a module, whose dotted name an import may write in part, the parts of its name and of the one before it; no names when it has no descriptor.
 */
function namesOf(symbol: string): [string, string[]] {
  const last = descriptor(symbol);
  if (last === null) return ["", []];
  const owner = descriptor(symbol.slice(0, last[2]));
  const module = last[0] === "namespace" || last[0] === "meta";
  const owned = module || constructed(symbol) !== symbol || INITIALIZERS.has(last[1]);
  const names = owner && owned ? [last[1], owner[1]] : [last[1]];
  if (!module) return [last[0], names];
  const parts = new Set([...names, ...names.flatMap((name) => name.split("."))]);
  return [last[0], [...parts].filter((name) => name !== "" && name !== "__init__")];
}

/**
 * Collect what each symbol of a document can be spelled as, and where macros are used.
 *
 * @param doc (ScipDocument): the document.
 * @param places ([number, number][]): the start and end offset of each occurrence.
 * @param lines (Lines): the file's lines.
 * @return ([Map<string, [string, string[]]>, Set<number>]): by symbol its kind and names, a local symbol's being the text it is defined at, and the offsets of macro names.
 */
function spellings(
  doc: ScipDocument,
  places: [number, number][],
  lines: Lines,
): [Map<string, [string, string[]]>, Set<number>] {
  const names = new Map<string, [string, string[]]>();
  const macros = new Set<number>();
  for (const defining of [true, false]) {
    for (const [i, { symbol, roles }] of doc.occurrences.entries()) {
      const [start, end] = places[i]!;
      const local = symbol.startsWith("local ");
      if (!names.has(symbol) && (Boolean(roles & DEFINITION) === defining || !local)) {
        const text = local ? lines.slice(start, Math.min(end, start + NAME_CHARS)) : "";
        names.set(symbol, local ? ["local", [text]] : namesOf(symbol));
      }
      if (names.get(symbol)?.[0] === "macro") macros.add(start);
    }
  }
  return [names, macros];
}

/**
 * Check that the text under each occurrence is still the one the indexer saw, as far as its symbol tells.
 *
 * A range as long as the name must spell it, or an import alias of it or a word such as "this". A range of another length never held the name, so it must only be a whole token. The ranges of a local symbol must all agree.
 *
 * @param doc (ScipDocument): the document.
 * @param places ([number, number][]): the start and end offset of each occurrence.
 * @param lines (Lines): the file's lines.
 * @return (boolean): false when a range shows that the file changed.
 */
function spelled(doc: ScipDocument, places: [number, number][], lines: Lines): boolean {
  const [names, macros] = spellings(doc, places, lines);
  const { chars } = lines;
  for (const [i, { range, symbol }] of doc.occurrences.entries()) {
    const [start, end] = places[i]!;
    const [kind, wanted] = names.get(symbol)!;
    if (start === end || range[0] !== range[2] || macros.has(start) || !wanted.length) continue;
    if (end - start > NAME_CHARS) return false;
    const shown = lines.slice(start, end);
    if ((kind !== "local" && STANDINS.has(shown)) || wanted.some((name) => holds(shown, name))) continue;
    const values = lines.aliases.get(shown) ?? [];
    if (values.some((value) => value.endsWith("#default") || wanted.some((name) => holds(value, name)))) continue;
    if (wanted.some((name) => cpLen(name) === end - start)) return false;
    const cut =
      (isWord(chars[start - 1]) && isWord(chars[start])) ||
      (isWord(chars[end - 1]) && isWord(chars[end])) ||
      [...shown].some((char) => BREAKS.has(char));
    if (cut && kind !== "namespace" && kind !== "meta") return false;
  }
  return true;
}

/**
 * Turn a document's occurrences into character offsets, unless it does not match the file's text.
 *
 * An index that does not say how it counts columns is read each way that fits the text, and an occurrence those ways place differently is left out.
 *
 * @param doc (ScipDocument): the document.
 * @param lines (Lines): the file's lines.
 * @return (Found[] | null): each occurrence's start, end, symbol, and whether it defines it, or null for a document of another text.
 */
function placeAll(doc: ScipDocument, lines: Lines): Found[] | null {
  if (doc.text !== null && normalizeSourceText(doc.text) !== lines.text) return null;
  const all = [UTF8!, UTF16!, UTF32!];
  const ways = all.includes(doc.encoding) ? [doc.encoding] : all;
  const fits: [number, number][][] = [];
  for (const encoding of lines.ascii ? ways.slice(0, 1) : ways) {
    const places: [number, number][] = [];
    for (const { range } of doc.occurrences) {
      const start = lines.offset(range[0]!, range[1]!, encoding);
      const end = lines.offset(range[2]!, range[3]!, encoding);
      if (start === null || end === null || start > end) break;
      places.push([start, end]);
    }
    if (places.length === doc.occurrences.length && (doc.text !== null || spelled(doc, places, lines))) {
      fits.push(places);
    }
  }
  if (!fits.length) return null;
  const [first] = fits as [[number, number][]];
  return doc.occurrences.flatMap(({ symbol, roles }, i) => {
    const [start, end] = first[i]!;
    const agreed = fits.every((places) => places[i]![0] === start && places[i]![1] === end);
    return agreed ? [{ start, end, symbol, defines: Boolean(roles & DEFINITION) }] : [];
  });
}

/**
 * Find the symbols each declaration of a file is defined as.
 *
 * @param model (FileModel): the file.
 * @param lines (Lines): the file's lines.
 * @param found (readonly Found[]): the occurrences of its document.
 * @return (Map<number, string[]>): by declaration number, the symbols defined at the first place inside it that defines its name, a function or type before a variable or local symbol.
 */
function declared(model: FileModel, lines: Lines, found: readonly Found[]): Map<number, string[]> {
  const at = new Map<string, string[]>();
  const spots = [new Map<string, Set<number>>(), new Map<string, Set<number>>()];
  for (const { start, end, symbol, defines } of found) {
    if (!defines || start === end || end - start > NAME_CHARS) continue;
    const kind = symbol.startsWith("local ") ? "local" : (descriptor(symbol)?.[0] ?? "");
    if (!["method", "type", "term", "local"].includes(kind)) continue;
    const tier = kind === "method" || kind === "type" ? 0 : 1;
    const text = lines.slice(start, end);
    spots[tier]!.set(text, (spots[tier]!.get(text) ?? new Set()).add(start));
    push(at, `${tier}:${start}`, symbol);
  }
  const ordered = spots.map(
    (tier) => new Map([...tier].map(([name, starts]) => [name, [...starts].sort((a, b) => a - b)])),
  );
  const claims = new Map<string, number>();
  const listed = new Set(ordered.flatMap((tier) => [...tier.keys()].flatMap((name) => lines.named.get(name) ?? [])));
  for (const i of [...listed].sort((a, b) => a - b)) {
    const decl = model.declarations[i]!;
    for (const tier of [0, 1]) {
      const starts = ordered[tier]!.get(decl.name) ?? [];
      const j = lowerBound(starts, decl.span.start);
      if (j >= starts.length || starts[j]! >= decl.span.end) continue;
      const key = `${tier}:${starts[j]}`;
      const held = claims.get(key);
      if (held === undefined || model.declarations[held]!.span.start <= decl.span.start) claims.set(key, i);
      break;
    }
  }
  return new Map([...claims].map(([key, i]) => [i, at.get(key)!]));
}

/**
 * Where a callee ends without the type arguments or the operator after its name.
 *
 * @param callee (readonly string[]): the characters of the callee as written.
 * @param language (string): the language id; only a Ruby name ends in "?" or "!".
 * @return (number): the end of its last name.
 */
function nameEnd(callee: readonly string[], language: string): number {
  let size = callee.length;
  while (language !== "ruby" && ["?", "!"].includes(callee[size - 1] ?? "")) size -= 1;
  const [opens, closes] = language === "scala" ? "[]" : "<>";
  if (callee[size - 1] === closes) {
    let depth = 0;
    while (size) {
      size -= 1;
      depth += Number(callee[size] === closes) - Number(callee[size] === opens);
      if (!depth) break;
    }
    while (size && [":", " "].includes(callee[size - 1]!)) size -= 1;
  }
  return size;
}

/**
 * Read a callee's characters off a call's text, passing over spaces.
 *
 * @param lines (Lines): the file's lines.
 * @param callee (readonly string[]): the characters of the callee as stored, its members joined with ".".
 * @param from (number): where to start.
 * @param end (number): where the call ends.
 * @return (number[] | null): the offset after each character, or null when the text is not the callee.
 */
function readOff(lines: Lines, callee: readonly string[], from: number, end: number): number[] | null {
  const last = Math.min(end, from + CALLEE_SPAN);
  const ends: number[] = [];
  let at = from;
  for (const char of callee) {
    if (char !== " ") {
      while (at < last && SPACES.has(lines.chars[at]!)) at += 1;
      let step = at < last && lines.chars[at] === char ? 1 : 0;
      if (char === ".") {
        const next = lines.slice(at, at + 3);
        step = JOINS.find((join) => next.startsWith(join))?.length ?? 0;
      }
      if (!step) return null;
      at += step;
    }
    ends.push(at);
  }
  return ends;
}

/**
 * Find the name a call calls: the last name of its callee, by reading the callee's text off the call.
 *
 * @param lines (Lines): the file's lines.
 * @param call (CallSite): the call.
 * @param language (string): the file's language id.
 * @return ([number, number] | null): the start and end offset of the name, or null when the callee was cut, ends in no name, or is not written the way it is stored.
 */
function called(lines: Lines, call: CallSite, language: string): [number, number] | null {
  const callee = Array.from(call.callee);
  const { start, end: stop } = call.span;
  if (!callee.length || callee.length >= CALLEE_CHARS) return null;
  const lead = /^(?:new[ \t\n\r\f\v]+|@[ \t\n\r\f\v]*)/.exec(lines.slice(start, Math.min(stop, start + CALLEE_SPAN)));
  const ends =
    readOff(lines, callee, start, stop) ?? (lead ? readOff(lines, callee, start + lead[0].length, stop) : null);
  if (ends === null) return null;
  const size = nameEnd(callee, language);
  let begin = size - (["?", "!"].includes(callee[size - 1] ?? "") ? 1 : 0);
  while (begin && isWord(callee[begin - 1])) begin -= 1;
  if (begin >= size || !isWord(callee[begin])) return null;
  return [ends[size - 1]! - (size - begin), ends[size - 1]!];
}

/**
 * The type a symbol builds when it is written with the type's name, else the symbol.
 *
 * @param symbol (string): the symbol at a call's name.
 * @param name (string): the name as written.
 * @return (string): the type's symbol, or the symbol unchanged.
 */
function builtBy(symbol: string, name: string): string {
  const built = constructed(symbol);
  const last = descriptor(symbol);
  if (built !== symbol || last === null || last[0] !== "method" || last[1] === name) return built;
  const owner = descriptor(symbol.slice(0, last[2]));
  return owner?.[0] === "type" && owner[1] === name ? symbol.slice(0, last[2]) : symbol;
}

/**
 * The symbols an index records at a call's name.
 *
 * @param side (Side): the document's links.
 * @param start (number): where the name starts.
 * @param end (number): where it ends.
 * @param name (string): the name.
 * @return (string[]): the symbols, those of the same name when there are any, or none for a macro.
 */
function symbolsAt(side: Side, start: number, end: number, name: string): string[] {
  let found = (side.calls.get(end) ?? []).filter(([at]) => at <= start).map(([, symbol]) => symbol);
  if (found.some((symbol) => descriptor(symbol)?.[0] === "macro")) return [];
  if (name === "new" && found.some((symbol) => constructed(symbol) !== symbol)) {
    found = (side.calls.get(start - 1) ?? []).map(([, s]) => s).filter((s) => descriptor(s)?.[0] === "type");
  }
  const built = [...new Set(found.map((symbol) => builtBy(symbol, name)))];
  const named = built.filter((symbol) => symbolName(symbol) === name);
  return named.length ? named : built;
}

/**
 * Find the declarations a call's symbols are defined at.
 *
 * @param links (Links): the definitions of every index.
 * @param side (Side): the document's links.
 * @param symbols (readonly string[]): the symbols at the call's name.
 * @param name (string): the name.
 * @param traits (boolean): the language is one whose calls never reach a type alias.
 * @return (Place[]): the functions and types, those of the document's own index before those of another.
 */
function reachedBy(links: Links, side: Side, symbols: readonly string[], name: string, traits: boolean): Place[] {
  const out: Place[] = [];
  for (const symbol of symbols) {
    if (symbol.startsWith("local ")) {
      out.push(...(side.locals.get(symbol) ?? []).filter(([m, i]) => m.declarations[i]!.name === name));
    } else {
      out.push(...(links.defined[side.index]!.get(symbol) ?? links.defined.flatMap((held) => held.get(symbol) ?? [])));
    }
  }
  return out.filter(([m, i]) => {
    const { kind } = m.declarations[i]!;
    return FUNC_KINDS.has(kind) || (TYPE_KINDS.has(kind) && !(traits && kind === "type"));
  });
}

/**
 * Tell whether an index names a function or type of another package than the one a call was resolved to.
 *
 * @param links (Links): the definitions of every index.
 * @param side (Side): the document's links.
 * @param symbols (readonly string[]): the symbols at the call's name, which no declaration is defined as.
 * @param target (Declaration | undefined): the declaration the resolver linked, if any.
 * @return (boolean): true when the call cannot reach it.
 */
function elsewhere(links: Links, side: Side, symbols: readonly string[], target: Declaration | undefined): boolean {
  if (target === undefined || !symbols.length) return false;
  let held = new Set([...(links.named[side.index]!.get(target.id) ?? [])].map(packageOf));
  if (!held.size) {
    const tools = new Set(symbols.map((symbol) => symbol.split(" ", 1)[0]!));
    const named = links.named.flatMap((other) => [...(other.get(target.id) ?? [])].map(packageOf));
    held = new Set(named.filter((name) => tools.has(name.split(" ", 1)[0]!)));
  }
  return (
    held.size > 0 &&
    symbols.every(
      (symbol) =>
        ["method", "type"].includes(descriptor(symbol)?.[0] ?? "") &&
        symbolName(symbol) === target.name &&
        packageOf(symbol) !== "" &&
        !held.has(packageOf(symbol)) &&
        !links.torn.has(symbol),
    )
  );
}

/**
 * Choose the one declaration a call reaches.
 *
 * @param places (readonly Place[]): the declarations its symbols are defined at.
 * @param held (string | undefined): the id the resolver linked, which settles which of several overloads it is.
 * @return (Declaration | null): the declaration, or null when several are left.
 */
function single(places: readonly Place[], held: string | undefined): Declaration | null {
  const found = new Map(places.map(([m, i]) => [m.declarations[i]!.id, m.declarations[i]!]));
  const same = held === undefined ? undefined : found.get(held);
  if (same) return same;
  const left =
    found.size > 1 ? [...found.values()].filter((decl) => !decl.stub && !decl.bodyless) : [...found.values()];
  return left.length === 1 ? left[0]! : null;
}

/**
 * Collect what one matching document defines and references.
 *
 * @param links (Links): the definitions of every index, added to.
 * @param number (number): the number of the document's index.
 * @param model (FileModel): the file.
 * @param lines (Lines): the file's lines.
 * @param found (readonly Found[]): the document's occurrences.
 * @return (Side): the document's links.
 */
function sideOf(links: Links, number: number, model: FileModel, lines: Lines, found: readonly Found[]): Side {
  const side: Side = { index: number, calls: new Map(), locals: new Map() };
  for (const { start, end, symbol, defines } of found) {
    if (!defines && start < end) push(side.calls, end, [start, symbol]);
  }
  const named = links.named[number]!;
  for (const [i, symbols] of declared(model, lines, found)) {
    const { id } = model.declarations[i]!;
    const known = named.get(id) ?? new Set<string>();
    named.set(id, known);
    for (const symbol of symbols) {
      if (symbol.startsWith("local ")) push(side.locals, symbol, [model, i]);
      else if (!known.has(symbol)) push(links.defined[number]!, symbol, [model, i]);
      known.add(symbol);
    }
  }
  return side;
}

/**
 * Check every document of the indexes against its file and collect what the matching ones define and reference.
 *
 * @param project (ProjectModel): the parsed project, with ids assigned.
 * @param indexes (readonly ScipIndex[]): the SCIP indexes.
 * @param linesOf ((model: FileModel) => Lines): reads a file's lines, once per file.
 * @return ([Links, Map<string, Covering>, CodeNotice[]]): the definitions, by source id each covered file's documents by the offsets they record a call's name to end at, and a notice per file whose documents were left out and per index that describes no file.
 */
function collect(
  project: ProjectModel,
  indexes: readonly ScipIndex[],
  linesOf: (model: FileModel) => Lines,
): [Links, Map<string, Covering>, CodeNotice[]] {
  const links: Links = { defined: [], named: [], torn: new Set() };
  const sides = new Map<string, Covering>();
  const stale = new Map<string, boolean>();
  const notices: CodeNotice[] = [];
  for (const [number, index] of indexes.entries()) {
    links.defined.push(new Map());
    links.named.push(new Map());
    const pairs = matchFiles(project, index);
    if (!pairs.length) {
      const message = "no document of this SCIP index names an indexed file; build it in the folder you index";
      notices.push({ path: index.path, line: null, code: "scip_unmatched", message });
    }
    for (const [doc, model] of pairs) {
      const sid = model.source.source_id;
      const lines = linesOf(model);
      const found = placeAll(doc, lines);
      if (found === null) {
        stale.set(sid, !model.source.context);
        for (const { symbol, roles } of doc.occurrences) if (roles & DEFINITION) links.torn.add(symbol);
        continue;
      }
      const side = sideOf(links, number, model, lines, found);
      const covering: Covering = sides.get(sid) ?? new Map();
      sides.set(sid, covering);
      for (const end of side.calls.keys()) push(covering, end, side);
    }
  }
  const message = "the SCIP index does not match the text of this file, so its calls are resolved without it";
  for (const [path, shown] of stale) {
    if (shown && !sides.has(path)) notices.push({ path, line: null, code: "scip_stale", message });
  }
  return [links, sides, notices];
}

/**
 * Find what the documents of a file say one call reaches.
 *
 * @param links (Links): the definitions of every index.
 * @param covering (Covering): the documents that match the file, by the offsets where a call's name ends.
 * @param lines (Lines): the file's lines.
 * @param call (CallSite): the call.
 * @param language (string): the file's language id.
 * @param held (Declaration | undefined): the declaration the resolver linked, if any.
 * @return ([Declaration | null, boolean]): the one declaration, or null, and whether the documents settle the call.
 */
function answer(
  links: Links,
  covering: Covering,
  lines: Lines,
  call: CallSite,
  language: string,
  held: Declaration | undefined,
): [Declaration | null, boolean] {
  const at = called(lines, call, language);
  if (at === null) return [null, false];
  const name = lines.slice(...at);
  const traits = Boolean(tables(language).resolve?.traits);
  const places: Place[] = [];
  let away = false;
  for (const side of covering.get(at[1]) ?? []) {
    const symbols = symbolsAt(side, ...at, name);
    const reached = reachedBy(links, side, symbols, name, traits);
    places.push(...reached);
    away ||= !reached.length && elsewhere(links, side, symbols, held);
  }
  return [single(places, held?.id), places.length > 0 || away];
}

/**
 * Replace the resolver's call links with those SCIP indexes settle, and keep it where they have no answer.
 *
 * @param project (ProjectModel): the parsed project, with ids assigned.
 * @param edges (ResolvedEdge[]): the resolver's edges.
 * @param indexes (readonly ScipIndex[]): the SCIP indexes.
 * @return ([ResolvedEdge[], CodeNotice[]]): the edges, a file's calls in document order, and the notices.
 */
export function settle(
  project: ProjectModel,
  edges: ResolvedEdge[],
  indexes: readonly ScipIndex[],
): [ResolvedEdge[], CodeNotice[]] {
  if (!indexes.length) return [edges, []];
  const texts = new Map<FileModel, Lines>();
  const linesOf = (model: FileModel) => {
    const lines = texts.get(model) ?? new Lines(model);
    texts.set(model, lines);
    return lines;
  };
  const [links, sides, notices] = collect(project, indexes, linesOf);
  const declarations = new Map(project.files.flatMap((model) => model.declarations.map((decl) => [decl.id, decl])));
  const isCall = (edge: ResolvedEdge) => edge.type === "CALLS" || edge.type === "CONSTRUCTS";
  const resolved = new Map(edges.filter(isCall).map((edge) => [edge.span, edge]));
  const changed = new Map<string, ResolvedEdge[]>();
  for (const model of project.files) {
    const { source_id: sid, language } = model.source;
    const covering = sides.get(sid);
    if (covering === undefined) continue;
    const lines = linesOf(model);
    const calls: ResolvedEdge[] = [];
    let any = false;
    for (const call of model.calls) {
      const edge = resolved.get(call.span);
      const [target, settled] = answer(links, covering, lines, call, language, edge && declarations.get(edge.to_id));
      any ||= settled;
      if (!settled && edge) calls.push(edge);
      if (target === null) continue;
      calls.push({
        source_id: sid,
        from_id: call.caller !== null ? model.declarations[call.caller]!.id : model.id,
        type: TYPE_KINDS.has(target.kind) ? "CONSTRUCTS" : "CALLS",
        to_id: target.id,
        span: call.span,
        excerpt: call.excerpt,
        resolution: "scip",
      });
    }
    if (any) changed.set(sid, calls);
  }
  const kept = edges.filter((edge) => !changed.has(edge.source_id) || !isCall(edge));
  return [[...kept, ...[...changed.values()].flat()], notices];
}
