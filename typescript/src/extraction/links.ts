import { posix } from "node:path";
import { FENCE, FENCE_END, HEADING, LIST, withoutClosing } from "../chunking.js";
import { maskUri, ValidationError } from "../errors.js";
import { stem as exportStem } from "../export.js";
import { canonicalEntityId, contentHash, entityId, normalizeRelType, normalizeText } from "../ids.js";
import { casefold } from "../internal/casefold.js";
import { loads } from "../internal/json.js";
import { MARK_CLASS } from "../internal/marks.js";
import { comparePy, cpLen, PY_WS_CLASS, pyStrip, utf8 } from "../internal/py.js";
import { ALNUM_CLASS, lower, upper, WORD_CLASS } from "../internal/unicode.js";
import * as m from "../models.js";
import * as ops from "../ops.js";
import { canonicalEntityRef, canonicalEntityType, type ParsedSchema } from "../schema.js";
import { hasControl, isBlank, requireStr } from "../validate.js";

const BREAK =
  /^ {0,3}(?:([-_*])(?: *\1){2,} *|<\/?(?:address|article|aside|base|basefont|blockquote|body|dd|caption|center|col|colgroup|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|pre|script|search|section|style|summary|table|tbody|td|textarea|tfoot|th|thead|title|tr|track|ul)(?=[ />]|$).*)$/is;
const DEEP = new RegExp(`^ {4,}${FENCE.source.slice(1)}`);
const QUOTE = /^ {0,3}> ?/;
const ITEM = new RegExp(`${QUOTE.source}|${LIST.source}(?: {1,4}(?=[^ ])|[ \\t]|$)|^ {0,3}\\[\\^[^\\]]+\\]: *`);
const LINK = /(?<![\\!])\[\[([^[\]\n\0]+)\]\]/g;
const SPAN =
  /(?<!\\)\||`+|<!---?>|<!--|--!?>|%%|<\/(pre|code|script|style|textarea)[ \t\n\v\f\r]*>|<(?:pre|code|script|style|textarea)(?=[ \t\n\v\f\r/>]|$)/gi;
const MARKER = new RegExp(
  LINK.source + /|(?<![\\`])`+|(?<!\\)(?:<!--|%%|<(?:pre|code|script|style|textarea)(?=[ \t\n\v\f\r/>]|$))/.source,
  "gi",
);
const ESCAPED_PAIRS = /(?<!\\)(?:\\\\)+(?=\[\[|`|<!--|%%|<)/g;
const LEAD = new RegExp(`^[${PY_WS_CLASS}]+`, "u");
const TRAIL = new RegExp(`(?<![${PY_WS_CLASS}])[${PY_WS_CLASS}]+$`, "u");
const BOUNDARY = new RegExp(
  `(?<=[.!?])(?<!(?<![${WORD_CLASS}])(?:[Dd][Rr]|[Mm](?:[Rr][Ss]?|[Ss])|[Pp][Rr][Oo][Ff])\\.)[${PY_WS_CLASS}]+`,
  "gu",
);
const TYPED = new RegExp(`^[${PY_WS_CLASS}]*([${ALNUM_CLASS}][${WORD_CLASS}${MARK_CLASS}]*)[${PY_WS_CLASS}]+$`, "u");
const QUOTED = /"(?:\\[^\n]|[^"\\\n])*"|'(?:''|[^'\n])*'/;
const COMMENT = new RegExp(`(?<![${WORD_CLASS}])(?:${QUOTED.source})|(?<![^${PY_WS_CLASS}])#[^\\n]*`, "gu");
const VALUE = new RegExp(`${QUOTED.source}|[^,'"${PY_WS_CLASS}][^,]*`, "gu");
const LIST_VALUE = new RegExp(`^-(?:[${PY_WS_CLASS}]|$)`, "u");
const FIELD = /(?<![^\n])(\w+):([^\n]*(?:\n(?:(?:[ \t\]]|-(?=[ \t]|\n|$))[^\n]*)?)*)/g;
const FRONT_END = new RegExp(`^(?:---|[.]{3})[${PY_WS_CLASS}]*$`, "u");
const EXPORT =
  /^---\nid: ("[^\n]+")\ntype: "([^\n]+)"\n(?:aliases: \[[^\n]*\]\n)?---\n# ([^\n]+)\n(?:\n## (?:Properties|Links|Decisions)\n(?:- [^\n]*\n)+)*$/;

/** Read scalars in a field. @param raw (string): value. @param key (string): field. @return (string[]): items. */
function values(raw: string, key: string): string[] {
  const value = pyStrip(raw);
  if (key === "type" || key === "id") return LIST_VALUE.test(value) ? [""] : [value];
  if (value.startsWith("[")) return value.endsWith("]") ? (value.slice(1, -1).match(VALUE) ?? []) : [""];
  return value.split(/(?<![^\n])[ \t]*-(?=[ \t]|\n|$)/).filter((v, i) => i > 0 || v);
}

/** Read note metadata. @param front (string): front matter. @param schema (ParsedSchema | null): names. @param source (string): path. @return (object): fields and warnings. */
function fields(front: string, schema: ParsedSchema | null, source: string) {
  const clean = front.replace(COMMENT, (token) => (token.startsWith("#") ? "" : token));
  const data = new Map(Array.from(clean.matchAll(FIELD), ([, key, value]) => [key, value]));
  const [warnings, aliases, tags]: [m.InsertWarning[], string[], string[]] = [[], [], []];
  let [type, given] = [canonicalEntityType("Note", schema), ""];
  for (const key of ["type", "id", "aliases", "tags"].filter((k) => data.has(k))) {
    for (const raw of values(data.get(key)!, key)) {
      let value = pyStrip(raw);
      if (value.startsWith('"')) value = loads(value, "");
      else if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1).replaceAll("''", "'");
      try {
        if (key === "type") {
          const candidate = canonicalEntityType(value, schema);
          ops.validateEntityIdentity(entityId(candidate, "note"), candidate, "note");
          type = candidate;
        } else if (key === "id") {
          const id = canonicalEntityId(canonicalEntityRef(value, type, schema));
          ops.placeholderIdentity(id);
          ops.requireIdMatchesType(id, type);
          given = id;
        } else if (key === "tags") {
          ops.validateEntityIdentity(entityId("Tag", value), "Tag", value);
          tags.push(value);
        } else {
          requireStr("entity alias", value);
          aliases.push(value);
        }
      } catch (err) {
        if (!(err instanceof ValidationError)) throw err;
        warnings.push({ ...m.insertWarning("front_matter_ignored", `ignored front matter ${key}`), source_id: source });
      }
    }
  }
  return { aliases, tags, type, given, warnings };
}

/** Inspect the content inside quote and list prefixes. @param row (string): source line. @return (object): block boundaries. */
function container(row: string) {
  let line = pyStrip(row),
    depth = 0,
    item = false;
  for (let prefix = ITEM.exec(line); prefix; prefix = ITEM.exec(line)) {
    if (prefix[0].startsWith(">")) depth++;
    else item = true;
    line = line.slice(prefix[0].length).replace(LEAD, "");
  }
  const separate = !line || HEADING.test(line) || FENCE.test(line) || /^=+$/.test(line);
  return { line, depth, item, separate };
}

/** Identify rows in tables without outer pipes. @param content (array): parsed rows. @return (Set): row numbers. */
function tableRows(content: ReturnType<typeof container>[]) {
  const tables = new Set<number>();
  for (const [i, { line, depth }] of content.entries()) {
    const prev = content[i - 1];
    if (!line.includes("|") || prev?.depth !== depth) continue;
    if (tables.has(i - 1)) tables.add(i);
    else if (prev.line.includes("|") && line.includes("-") && /^[ |:\t-]+$/.test(line)) tables.add(i - 1).add(i);
  }
  return tables;
}

/** Index the next closer in each block. Keep block markup separate from inline spans. @param rows (string[]): lines. @return (Map): source ranges in UTF-16 units. */
function spanEnds(rows: string[]): Map<number, number> {
  const size = rows.reduce((total, row) => total + row.length + 1, 0);
  let offset = size,
    deeper = 0,
    blank = size;
  const block = new Map<string, number>(),
    document = new Map<string, number>(),
    ends = new Map<number, number>();
  /** Record the next matching delimiter. @param token (RegExpExecArray): marker. @param lead (number): first character. @return (void): updates the index. */
  function indexToken(token: RegExpExecArray, lead: number) {
    const at = offset + token.index,
      after = at + token[0].length;
    let key = token[0].toLowerCase();
    if (key.endsWith(">")) {
      if (key.startsWith("<!")) ends.set(at, after);
      key = token[1] ? `<${token[1].toLowerCase()}` : "<!--";
      block.set(key, after);
      document.set(key, after);
      return;
    }
    const startsBlock = token.index === lead && ["<!--", "%%", "<pre", "<script", "<style", "<textarea"].includes(key);
    const close = startsBlock ? (document.get(key) ?? size) : block.get(key);
    if (close !== undefined) ends.set(at, close);
    if (key.startsWith("`") || key === "%%") block.set(key, after);
    if (key === "%%") document.set(key, after);
  }
  const content = rows.map(container);
  const tables = tableRows(content);
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    offset -= row.length + 1;
    const { line, depth, item, separate: boundary } = content[i]!;
    const prev = content[i - 1];
    const table = tables.has(i) || line.startsWith("|");
    const separate = boundary || table;
    if (separate || deeper > depth) block.clear();
    block.delete("%%");
    const lead = row.replace(TRAIL, "").length - line.length;
    if (!line) blank = offset;
    else if (line.toLowerCase() === "<code>") {
      const newBlock = !prev || prev.separate || BREAK.test(prev.line);
      if (item || newBlock || depth > prev.depth) ends.set(offset + lead, blank);
    }
    for (const token of [...row.matchAll(SPAN)].reverse()) {
      if (table && token[0] === "|") block.clear();
      else indexToken(token, lead);
    }
    if (separate || item || (BREAK.test(line) && !line.startsWith("</"))) block.clear();
    deeper = depth;
  }
  return ends;
}

/** Mask spans across lines. @param row (string): line. @param offset (number): start. @param end (number): hidden until. @param mask (string): NUL for code, space otherwise. @param spans (Map): ranges. @return (tuple): line, end and mask. */
function visible(row: string, offset: number, end: number, mask: string, spans: Map<number, number>) {
  row = row.replace(ESCAPED_PAIRS, (s) => "\0".repeat(s.length));
  let pos = Math.max(0, end - offset);
  let output = mask.repeat(cpLen(row.slice(0, pos)));
  MARKER.lastIndex = pos;
  for (let token = MARKER.exec(row); token; token = MARKER.exec(row)) {
    const close = spans.get(offset + token.index);
    if (token[1] || close === undefined) continue;
    [end, mask] = [close, token[0].startsWith("`") ? "\0" : " "];
    output += row.slice(pos, token.index);
    pos = MARKER.lastIndex = Math.min(row.length, end - offset);
    output += mask.repeat(cpLen(row.slice(token.index, pos)));
  }
  return [output + row.slice(pos), end > offset + row.length + 1 ? end : 0, mask] as const;
}

/** Read exported list items literally. @param rows (string[]): lines. @param first (number): body index. @return (Block[]): items. */
function exportBlocks(rows: string[], first: number): Block[] {
  const result: Block[] = [];
  let section = "",
    offset = 0;
  for (const [i, raw] of rows.entries()) {
    const row = raw.replace(/\r$/, "");
    if (i >= first && row.startsWith("## ")) section = row;
    if (section && row.startsWith("- ") && !exportData(row, section))
      result.push([offset, row, section === "## Links"]);
    offset += cpLen(raw) + 1;
  }
  return result;
}

/** Skip serialized values. @param row (string): line. @param section (string): export heading. @return (boolean): data. */
function exportData(row: string, section: string): boolean {
  if (section === "## Properties" && row.startsWith("- "))
    return [...row.matchAll(/: /g)].some((m) => loads(row.slice(m.index + 2), undefined) !== undefined);
  const bare = section === "## Links" && /^- \S+ [^\s[]+:\S+ (\{.*\})$/s.exec(row);
  return !!bare && loads(bare[1], undefined) !== undefined;
}

/** A quote has no padding and a footnote continues at four spaces. @param prefix (string): item marker. @return (string): padding. */
function continuationIndent(prefix: string) {
  if (prefix.trimStart().startsWith(">")) return "";
  if (prefix.includes("[^")) return "    ";
  return " ".repeat(prefix.length + Number(!prefix.endsWith(" ")));
}

/** Only a trailing run of list markers can be a thematic break. @param line (string): row. @return (number): possible break length. */
function thematicTail(line: string) {
  const marker = line.trimEnd().slice(-1);
  if (marker !== "-" && marker !== "*") return 0;
  let i = line.length;
  while (i && (line[i - 1] === " " || line[i - 1] === marker)) i--;
  return BREAK.test(line.slice(i).trimStart()) ? line.length - i : 0;
}

type FenceState = [marker: string, code: boolean, paragraph: boolean, hidden: number];
type Block = [offset: number, text: string, outgoing: boolean];
/** Match outer lists and quotes before opening new ones. @param row (string): line. @param stack (string[]): list padding or empty for quotes. @param next (string): next line. @param open (string): marker. @param prose (boolean): prose open. @param end (number): hidden until. @return (tuple): fence, skip flag, prose and masking state. */
function scanLine(row: string, next: string, stack: string[], open: string, prose: boolean, end: number): FenceState {
  let [depth, line] = [0, row.split("\t").reduce((s, part) => s + " ".repeat(4 - (s.length % 4)) + part)];
  for (const indent of stack) {
    const prefix = indent || QUOTE.exec(line)?.[0];
    if (!prefix || !line.replace(TRAIL, "").padEnd(prefix.length).startsWith(prefix)) break;
    line = line.slice(prefix.length);
    depth++;
  }
  const pad = /^ */.exec(open)![0];
  if (open && depth === stack.length && line.replace(TRAIL, "").padEnd(pad.length).startsWith(pad)) {
    const close = FENCE_END.exec(line.slice(pad.length))?.[1]?.startsWith(open.slice(pad.length) || open);
    return close ? ["", true, Boolean(pad), 0] : [open, true, false, 0];
  }
  if (depth !== stack.length) end = 0;
  if (end) line = "";
  let level = depth;
  const underline = prose && depth === stack.length && /^ {0,3}(?:=+|-+) *$/.test(line);
  const tail = thematicTail(line);
  while (!underline && line.length > tail) {
    const prefix = ITEM.exec(line);
    if (!prefix) break;
    prose = false;
    stack[level++] = continuationIndent(prefix[0]);
    line = line.slice(prefix[0].length);
  }
  if (level > depth && !pyStrip(line) && next.replace(/[ \t]/g, "") === row.replace(/[^>]/g, "")) level--;
  const mark = FENCE.exec(line)?.[1] ?? (prose ? DEEP : /^ {4}/).exec(line.replace(TRAIL, ""))?.[0] ?? "";
  const content = pyStrip(line);
  const codeTag = !prose && content.toLowerCase() === "<code>";
  const stop =
    mark || underline || BREAK.test(line) || HEADING.test(line) || !content || codeTag || /^(?:<!--|%%)/.test(content);
  if (!prose || stop) stack.length = level;
  return [mark, false, !stop, end];
}

/** Group blocks. Deep fences own their padding. Indented code ends only on dedent. @param rows (string[]): lines. @param first (number): body index. @param exported (boolean): sections. @return (array): blocks. */
function blocks(rows: string[], first: number, exported: boolean): Block[] {
  if (exported) return exportBlocks(rows, first);
  let [fence, hidden, mask] = ["", 0, " "];
  const spans = spanEnds(rows);
  let units = rows.slice(0, first).reduce((n, r) => n + r.length + 1, 0);
  const [parents, body, block]: [string[], Block[], [number, string][]] = [[], [], []];
  let [offset, paragraph] = [rows.slice(0, first).reduce((n, r) => n + cpLen(r) + 1, 0), false];
  for (let [i, row] of [...rows.slice(first), ""].entries()) {
    const here = offset,
      at = units;
    units += row.length + 1;
    offset += cpLen(row) + 1;
    const next = (rows[first + i + 1] ?? "").replace(TRAIL, "");
    let code = false;
    if (!hidden || !paragraph || /^[ >\t]*$/.test(row.replace(TRAIL, "")))
      [fence, code, paragraph, hidden] = scanLine(row.replace(/\r$/, ""), next, parents, fence, paragraph, hidden);
    if (code) continue;
    if (!fence) [row, hidden, mask] = visible(row, at, hidden, mask, spans);
    const heading = HEADING.test(row);
    const continuation = parents.length && /^(?: {2}|\t|$)/.test(next);
    const split =
      BREAK.test(row.replace(/\r$/, "")) ||
      (pyStrip(row) ? LIST.test(rows[first + i]!.replace(LEAD, "")) : !continuation);
    if (block.length && (fence || heading || i + first === rows.length || split)) {
      body.push([block[0]![0], block.map(([, text]) => text).join("\n"), false]);
      block.length = 0;
    }
    if (heading) {
      body.push([here, row, false]);
    } else if (!fence && (block.length || pyStrip(row))) block.push([here, row]);
  }
  return body;
}

/** Split prose at sentence boundaries. @param body (array): blocks. @return (Generator): quotes. */
function* quotes(body: Block[]): Generator<Block> {
  for (const [offset, block, outgoing] of body) {
    if (!block.includes("[[")) continue;
    const row = block.replace(LEAD, "");
    let [start, cursor] = [offset + cpLen(block) - cpLen(row), 0];
    if (!LIST.test(row)) {
      const masked = row.replace(LINK, (s) => "x".repeat(s.length));
      for (const boundary of masked.matchAll(BOUNDARY)) {
        yield [start, row.slice(cursor, boundary.index), false];
        const end = boundary.index + boundary[0].length;
        start += cpLen(row.slice(cursor, end));
        cursor = end;
      }
    }
    yield [start, row.slice(cursor).replace(TRAIL, ""), outgoing];
  }
}

type Reference = [kind: string, target: string, quote: string, start: number];
/** Read links. @param body (array): blocks. @param text (string): source. @return (Reference[]): links. */
function references(body: Block[], text: string): Reference[] {
  const [chars, refs]: [string[], Reference[]] = [Array.from(text), []];
  for (const [start, quote, outgoing] of quotes(body)) {
    const [marker, length] = [LIST.exec(quote), cpLen(quote)];
    let [cursor, offset] = [0, 0];
    for (const link of quote.matchAll(LINK)) {
      const target = pyStrip(link[1].split(/\\?\||#/, 1)[0]!);
      const label = marker && !cursor && TYPED.exec(quote.slice(marker[0].length, link.index))?.[1];
      const isType = label && upper(label) === label && (outgoing || lower(label) !== label);
      offset += cpLen(quote.slice(cursor, link.index));
      cursor = link.index;
      const left = length > 160 ? Math.max(0, offset - 32) : 0;
      const right = length > 160 ? Math.min(length, offset + cpLen(link[0]) + 32) : length;
      const evidence = chars.slice(start + left, start + right).join("");
      if (target) refs.push([isType ? label : "LINKS_TO", target, evidence, start + left]);
      const end = link.index + link[0].length;
      if (outgoing && label && quote.startsWith(" {", end) && loads(quote.slice(end + 1), undefined) !== undefined)
        break;
    }
  }
  return refs;
}

export interface Note extends Pick<m.ParsedExtraction["entities"][number], "name" | "type" | "aliases"> {
  id: string;
  tags: string[];
  refs: Reference[];
  warnings: m.InsertWarning[];
  exported?: boolean;
}

/** Join facts. @param note (Note): parsed note. @param source (string): ID. @param prose (m.ParsedExtraction): facts. @return (m.ParsedExtraction): both. */
export function noteFacts(note: Note, source: string, prose?: m.ParsedExtraction): m.ParsedExtraction {
  const { id, name, type, aliases } = note;
  if (id.startsWith("decision:")) return prose ?? m.parseOrThrow(m.Extraction, {}, "facts");
  const entities: m.EntityInput[] = [{ id, name, type, aliases }];
  type Edge = m.RelationInput & { evidence: m.EvidenceInput[] };
  const edges = new Map<string, Edge>();
  for (const tag of note.tags) {
    const eid = entityId("Tag", tag);
    if (edges.has(`TAGGED:${eid}`)) continue;
    entities.push({ id: eid, name: tag, type: "Tag" });
    edges.set(`TAGGED:${eid}`, { from_entity: id, type: "TAGGED", to_entity: eid, evidence: [] });
  }
  for (const [kind, target, quote, start_offset] of note.refs) {
    const key = `${kind}:${target}`;
    const edge: Edge = edges.get(key) ?? { from_entity: id, type: kind, to_entity: target, evidence: [] };
    edge.evidence.push({ source_id: source, quote, start_offset });
    edges.set(key, edge);
  }
  const relations = [...edges.values(), ...(prose?.relations ?? [])];
  const facts = { ...prose, entities: entities.concat(prose?.entities ?? []), relations };
  return m.parseOrThrow(m.Extraction, facts, "facts");
}

/** Read a note. @param text (string): Markdown. @param path (string): relative path. @param schema (ParsedSchema | null): names. @param source (string): path. @return (tuple): note and derived flag. */
function parseNote(text: string, path: string, schema: ParsedSchema | null, source: string): [Note, boolean] {
  const metadata = text.startsWith("---") ? text.replaceAll("\r\n", "\n") : text;
  const [stem, rows] = [path.split("/").at(-1)!, metadata.split("\n")];
  const end = rows[0] === "---" ? rows.findIndex((r, i) => i > 0 && FRONT_END.test(r)) : 0;
  const history = loads(/^---\nid: ("decision:[^\n]+")\nstatus: "[^\n]+"\n---\n# [^\n]+/.exec(metadata)?.[1], "");
  if (history && source.split("/").at(-2) === "decisions")
    return [{ id: history, name: stem, type: "Note", aliases: [], tags: [], refs: [], warnings: [] }, false];
  const { aliases, tags, type, given, warnings } = fields(rows.slice(1, Math.max(end, 0)).join("\n"), schema, source);
  let title = "";
  const match = EXPORT.exec(metadata);
  if (match) {
    const options = [match[3]!, `${match[3]} (${match[2]})`, loads(match[1], "")];
    const stems = options.map((s) => (hasControl(s) ? "" : normalizeText(exportStem(s))));
    const filename = normalizeText(stem);
    if (stems.includes(filename) || filename.replace(/ (?:[2-9]|[1-9][0-9]+)$/, "") === stems[2]) title = match[3]!;
  }
  const rawRows = metadata === text ? rows : text.split("\n");
  const body = blocks(rawRows, title ? end + 2 : end > 0 ? end + 1 : 0, !!title);
  let heading = "";
  for (const [start, row] of body) {
    const match = HEADING.exec(row);
    if (match?.[1] !== "#" || !match[2]) continue;
    heading = match[2];
    if (heading.includes("\0")) {
      const chars = Array.from(text),
        at = start + row.indexOf(heading, 1);
      heading = Array.from(heading, (c, i) => (c === "\0" ? chars[at + i] : c)).join("");
    }
    break;
  }
  let name = pyStrip(title || withoutClosing(heading)) || stem;
  if (isBlank(name) || hasControl(name)) {
    warnings.push({ ...m.insertWarning("heading_ignored", "used filename as note name"), source_id: source });
    name = stem;
  }
  const id = given || entityId(type, path.includes("/") || source.toLowerCase().endsWith(".md") ? path : name);
  return [{ id, name, type, aliases, tags, refs: references(body, text), warnings, exported: !!title }, !given];
}

/** Resolve paths before file names, headings and aliases. @param sources (Map): Markdown by path. @param folder (string | null): root. @param schema (ParsedSchema | null): names. @return (Map): notes by source. */
export function notes(sources: Map<string, string>, folder: string | null, schema: ParsedSchema | null) {
  const [result, noteType] = [new Map<string, Note>(), canonicalEntityType("Note", schema)];
  const index = () => new Map<string, Set<string>>();
  const [exact, files, names, missing] = [index(), index(), index(), index()];
  /** Index a key. @param index (Map): lookup. @param key (string): key. @param id (string): member. @return (Map): updated index. */
  const add = (index: Map<string, Set<string>>, key: string, id: string) =>
    index.set(key, (index.get(key) ?? new Set<string>()).add(id));
  const claimed = new Map<string, { source: string; derived: boolean }>();
  const relativePath = (s: string) => (folder && s.startsWith(`${folder}/`) ? s.slice(folder.length + 1) : s);
  sources.forEach((text, source) => {
    const path = relativePath(source).replace(/\.md$/i, "");
    try {
      const [note, derived] = parseNote(text, path, schema, source);
      const owner = claimed.get(note.id);
      if (owner && (derived || owner.derived))
        throw new ValidationError(
          `conflicting note ID ${maskUri(note.id)} with ${maskUri(owner.source)}. Set a unique id: in the front matter of one file.`,
          { field: "links" },
        );
      claimed.set(note.id, { source, derived });
      result.set(source, note);
      const key = casefold(normalizeText(path));
      add(exact, key, source);
      add(files, key.split("/").at(-1)!, source);
      for (const name of [note.name, ...note.aliases]) add(names, casefold(normalizeText(name)), source);
    } catch (err) {
      if (err instanceof ValidationError) throw new ValidationError(`${maskUri(source)}: ${err.message}`, err);
      throw err;
    }
  });
  /** Find a note. @param target (string): link. @param source (string): path. @param note (Note): owner. @return (tuple): ID and unresolved key. */
  function resolve(target: string, source: string, note: Note): [string, string] {
    const relative = target.startsWith("./") || target.startsWith("../");
    const lookup = relative ? posix.join(posix.dirname(relativePath(source)), target).replace(/\/$/, "") : target;
    const key = casefold(normalizeText(lookup));
    const stem = key.replace(/\.md$/, "") || key;
    for (const index of relative ? [exact] : [exact, files, names]) {
      const matches = index.get(key) ?? index.get(stem);
      if (!matches) continue;
      const id = result.get(matches.values().next().value!)!.id;
      if (matches.size > 1 && [...matches].some((file) => result.get(file)!.id !== id)) {
        const paths = [...matches].sort(comparePy).map(maskUri).join(", ");
        throw new ValidationError(
          `ambiguous wiki link [[${maskUri(target)}]] in ${maskUri(source)} (matches ${paths}), use a path`,
          { field: "links" },
        );
      }
      return [id, ""];
    }
    if (isBlank(stem) || hasControl(stem)) {
      note.warnings.push({ ...m.insertWarning("wiki_link_ignored", "invalid link"), source_id: source });
      return ["", ""];
    }
    const id = entityId(noteType, stem);
    add(missing, id, stem);
    return [id, stem];
  }
  /** Resolve an unclaimed placeholder. @param id (string): generated ID. @param key (string): target. @param note (Note): owner. @param source (string): path. @return (string): ID or empty for an invalid link. */
  function placeholder(id: string, key: string, note: Note, source: string): string {
    if (missing.get(id)!.size > 1 || claimed.has(id)) id += `/${contentHash(utf8(key))}`;
    while (claimed.has(id)) id += "/wiki";
    try {
      ops.placeholderIdentity(id);
      return id;
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
      note.warnings.push({ ...m.insertWarning("wiki_link_ignored", "invalid link"), source_id: source });
      return "";
    }
  }
  const targets = new Map<Reference, [string, string]>();
  for (const [source, note] of result) for (const ref of note.refs) targets.set(ref, resolve(ref[1], source, note));
  result.forEach((note, source) => {
    try {
      if (!note.id.startsWith("decision:")) ops.validateEntityIdentity(note.id, note.type, note.name);
      note.refs = note.refs.flatMap((ref): Reference[] => {
        const [kind, , quote, start] = ref;
        let [id, key] = targets.get(ref)!;
        if (key) {
          if (note.exported && quote.startsWith("- [[decisions/")) return [];
          id = placeholder(id, key, note, source);
        }
        if (!id || id.startsWith("decision:")) return [];
        if (!ops.isRelationType(normalizeRelType(kind))) {
          const warning = m.insertWarning("dropped_reserved_relation", "reserved relation type replaced with LINKS_TO");
          note.warnings.push({ ...warning, source_id: source });
          return [["LINKS_TO", id, quote, start]];
        }
        return [[kind, id, quote, start]];
      });
    } catch (err) {
      if (err instanceof ValidationError) throw new ValidationError(`${maskUri(source)}: ${err.message}`, err);
      throw err;
    }
  });
  return result;
}
