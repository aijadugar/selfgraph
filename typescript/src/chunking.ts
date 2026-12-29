import { ValidationError } from "./errors.js";
import { log } from "./internal/log.js";
import { isMissing, runtimeImport } from "./internal/optional.js";
import { cpLen, PY_WS_CLASS, pyRepr, pyStrip } from "./internal/py.js";
import { requireInt } from "./validate.js";

export interface Chunk {
  index: number;
  text: string;
  start_offset: number;
  end_offset: number;
  section?: string;
}

export const CHUNKINGS = ["tokens", "markdown"] as const;
const DEFAULT_CHUNK_SIZE = 512;
export type Chunking = (typeof CHUNKINGS)[number];

export interface Encoder {
  encode(text: string, allowedSpecial?: string[] | "all", disallowedSpecial?: string[] | "all"): number[];
  decode(tokens: number[]): string;
}

const CHARS_PER_TOKEN = 4;
const PAIR_SPAN = 2 ** 32;
const WS_CHAR = new RegExp(`^[${PY_WS_CLASS}]$`, "u");
const AS_SPACE = /[\u0085\ufeff]/g;
const REPLACED = /^(?:\ufffd|[\ud800-\udfff])$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/s;
const FENCE = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;
const FENCE_END = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const LIST = /^( {0,3})(?:[-*+]|\d{1,9}[.)])(?=[ \t]|$)/;
const CODE_SPAN = /\0|(`+)(.+?)\1/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: a heading holds no NUL of its own once its code is hidden
const CODE_MARK = /\0([0-9]+)\0/g;
const LINK = /!?\[([^\]]*)\]\([^)]*\)/g;
const STARS = /(\*{1,3})(?=\S)(.+?)(?<=\S)\1/g;
const UNDERSCORES = /(?<![A-Za-z0-9])(_{1,3})(?=\S)(.+?)(?<=\S)\1(?![A-Za-z0-9])/g;
const RUN = /([A-Za-z]+)|([0-9]+)|([\x80-\u{10ffff}]+)|(\n)|[!-/:-@[-`{-~]+/gu;

let encoder: Encoder | null | undefined;
let loading: Promise<void> | null = null;

export interface Tokenizer {
  countTokens: typeof countTokens;
  contextTokens: typeof contextTokens;
  chunkText: typeof chunkText;
  /** False when counts and chunks use the character estimate in place of a tokenizer. */
  exact: boolean;
}

interface RankTable {
  pat_str: string;
  bpe_ranks: string;
}

/**
 * Build an encoder of ordinary text from a rank table, with the tokens js-tiktoken gives in time that does not grow with the square of a long word.
 *
 * @param table (RankTable): the split pattern, and lines of "! first-rank token token" with base64 tokens.
 * @return (Encoder): the encoder.
 */
function rankEncoder(table: RankTable): Encoder {
  const ranks = new Map<string, number>();
  const bytes: Buffer[] = [];
  for (const line of table.bpe_ranks.split("\n")) {
    const [, first, ...tokens] = line.split(" ");
    tokens.forEach((token, i) => {
      const rank = Number(first) + i;
      bytes[rank] = Buffer.from(token, "base64");
      ranks.set(bytes[rank].toString("latin1"), rank);
    });
  }
  const pattern = new RegExp(table.pat_str, "gu");
  return {
    encode: (text) => {
      const out: number[] = [];
      for (const [word] of text.matchAll(pattern)) {
        const piece = Buffer.from(word).toString("latin1");
        const rank = ranks.get(piece);
        if (rank !== undefined) out.push(rank);
        else for (const token of mergePairs(piece, ranks)) out.push(token);
      }
      return out;
    },
    decode: (tokens) => new TextDecoder().decode(Buffer.concat(tokens.map((token) => bytes[token]!))),
  };
}

/**
 * Join the bytes of a word into tokens, always the adjacent pair of lowest rank first and the leftmost on a tie.
 *
 * @param piece (string): the word, one character per byte.
 * @param ranks (ReadonlyMap<string, number>): the rank of each token.
 * @return (number[]): the tokens.
 */
function mergePairs(piece: string, ranks: ReadonlyMap<string, number>): number[] {
  const size = piece.length;
  const next = Int32Array.from({ length: size }, (_, i) => i + 1);
  const prev = Int32Array.from({ length: size }, (_, i) => i - 1);
  const pairs = new Int32Array(size).fill(-1);
  const heap: number[] = [];
  const rankPair = (at: number): void => {
    const after = next[at]!;
    const rank = after < size ? ranks.get(piece.slice(at, next[after])) : undefined;
    pairs[at] = rank ?? -1;
    if (rank !== undefined) heapPush(heap, rank * PAIR_SPAN + at);
  };
  for (let i = 0; i < size; i++) rankPair(i);
  while (heap.length) {
    const lowest = heapPop(heap);
    const at = lowest % PAIR_SPAN;
    if (pairs[at] !== Math.floor(lowest / PAIR_SPAN)) continue;
    const gone = next[at]!;
    next[at] = next[gone]!;
    if (next[at]! < size) prev[next[at]!] = at;
    pairs[gone] = -1;
    rankPair(at);
    if (at > 0) rankPair(prev[at]!);
  }
  const out: number[] = [];
  for (let i = 0; i < size; i = next[i]!) out.push(ranks.get(piece.slice(i, next[i]))!);
  return out;
}

/**
 * Add a value to a binary min-heap.
 *
 * @param heap (number[]): the heap, changed in place.
 * @param value (number): the value.
 */
function heapPush(heap: number[], value: number): void {
  let at = heap.length;
  while (at > 0) {
    const parent = (at - 1) >> 1;
    if (heap[parent]! <= value) break;
    heap[at] = heap[parent]!;
    at = parent;
  }
  heap[at] = value;
}

/**
 * Remove the smallest value of a binary min-heap.
 *
 * @param heap (number[]): a heap with at least one value, changed in place.
 * @return (number): the smallest value.
 */
function heapPop(heap: number[]): number {
  const top = heap[0]!;
  const last = heap.pop()!;
  const size = heap.length;
  let at = 0;
  while (2 * at + 1 < size) {
    let child = 2 * at + 1;
    if (child + 1 < size && heap[child + 1]! < heap[child]!) child++;
    if (heap[child]! >= last) break;
    heap[at] = heap[child]!;
    at = child;
  }
  if (size) heap[at] = last;
  return top;
}

export const TOKENIZER_MISSING =
  "js-tiktoken is not installed; token counts and chunks fall back to a length estimate that differs from tiktoken; install js-tiktoken for exact counts";

/**
 * The token counter and chunker, after loading the cl100k_base tokenizer from js-tiktoken once; both estimate when it is absent, with one warning.
 *
 * @return (Tokenizer): countTokens and chunkText bound to the loaded tokenizer or the character fallback, and whether they are exact.
 */
export async function loadTokenizer(): Promise<Tokenizer> {
  if (encoder === undefined) {
    loading ??= runtimeImport<{ default: RankTable }>("js-tiktoken/ranks/cl100k_base").then(
      (mod: { default: RankTable }) => {
        encoder = rankEncoder(mod.default);
      },
      (exc: unknown) => {
        if (!isMissing(exc, "js-tiktoken")) {
          loading = null;
          throw exc;
        }
        encoder = null;
        log(TOKENIZER_MISSING);
      },
    );
    await loading;
  }
  return { countTokens, contextTokens, chunkText, exact: Boolean(encoder) };
}

/**
 * Use a specific tokenizer, or null to force the character fallback.
 *
 * @param custom (Encoder | null): an encoder with encode and decode, or null.
 */
export function setTokenizer(custom: Encoder | null): void {
  encoder = custom;
  loading = Promise.resolve();
}

/**
 * Encode text as ordinary text, with U+0085 and U+FEFF as spaces, since the regex engines of the two SDKs disagree on whether they are whitespace.
 *
 * @param enc (Encoder): the tokenizer.
 * @param text (string): the text to encode.
 * @return (number[]): the tokens.
 */
function encode(enc: Encoder, text: string): number[] {
  return enc.encode(text.replace(AS_SPACE, " "), [], []);
}

/**
 * Count tokens with the tokenizer when loaded, falling back to a length estimate.
 *
 * @param text (string): the text to measure.
 * @return (number): the token count.
 */
export function countTokens(text: string): number {
  if (!encoder) return Math.max(1, Math.floor(cpLen(text) / CHARS_PER_TOKEN));
  return encode(encoder, text).length;
}

/**
 * Count tokens with the tokenizer when loaded, else by estimateTokens, as retrieve's budget counts them.
 *
 * @param text (string): the text to measure.
 * @return (number): the token count, 0 for empty text.
 */
export function contextTokens(text: string): number {
  return encoder ? encode(encoder, text).length : estimateTokens(text);
}

/**
 * Estimate tokens per run of text so the count stays above the tokenizer's on most text: a run of ASCII letters counts one token per 4 letters, digits one per 3, punctuation one per 2, a newline one, and other characters one per 2 UTF-8 bytes, an emoji 3.
 *
 * @param text (string): the text to measure.
 * @return (number): the estimate, 0 for empty text.
 */
export function estimateTokens(text: string): number {
  let total = 0;
  for (const [run, letters, digits, wide, newline] of text.matchAll(RUN)) {
    if (letters) total += Math.ceil(letters.length / 4);
    else if (digits) total += Math.ceil(digits.length / 3);
    else if (wide) {
      let units = 0;
      for (const c of wide) {
        const cp = c.codePointAt(0)!;
        units += cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 6;
      }
      total += Math.ceil(units / 2);
    } else total += newline ? 1 : Math.ceil(run.length / 2);
  }
  return total;
}

/**
 * Validate a chunking size is an integer no smaller than the minimum.
 *
 * @param field (string): the parameter name, for the message.
 * @param value (unknown): the value to check.
 * @param minimum (number): the smallest accepted value.
 */
function requireCount(field: string, value: unknown, minimum: number, named = false): asserts value is number {
  requireInt(field, value);
  if (value < minimum) {
    throw new ValidationError(`${field} must be at least ${minimum}, got ${value}`, named ? { field } : {});
  }
}

type ChunkSizes = { max_tokens?: number | undefined; overlap_tokens?: number | undefined };

/**
 * Validate the chunk size and overlap, defaulting the overlap to min(64, max_tokens / 4) rounded down.
 *
 * @param options (ChunkSizes): the maximum tokens per chunk and the token overlap.
 * @param names ([string, string] | null): the option names to report and set as the error field, or null for
 *   max_tokens and overlap_tokens with no field.
 * @return ([number, number]): the size and the overlap.
 */
function sizes(options: ChunkSizes, names: [string, string] | null = null): [number, number] {
  const [sizeName, overlapName] = names ?? ["max_tokens", "overlap_tokens"];
  const maxTokens = options.max_tokens ?? DEFAULT_CHUNK_SIZE;
  requireCount(sizeName, maxTokens, 1, names !== null);
  const overlapTokens = options.overlap_tokens ?? Math.min(64, Math.floor(maxTokens / 4));
  requireCount(overlapName, overlapTokens, 0, names !== null);
  if (overlapTokens >= maxTokens) {
    throw new ValidationError(
      `${overlapName} (${overlapTokens}) must be smaller than ${sizeName} (${maxTokens})`,
      names !== null ? { field: overlapName } : {},
    );
  }
  return [maxTokens, overlapTokens];
}

/**
 * Validate the chunk_size and chunk_overlap options of a call that stores source text.
 *
 * @param chunkSize (unknown): the maximum tokens per chunk, or null for 512.
 * @param chunkOverlap (unknown): the token overlap, or null for min(64, chunk_size / 4) rounded down.
 * @return ([number, number] | null): the size and the overlap, or null when they are the defaults.
 */
export function chunkSizes(chunkSize?: unknown, chunkOverlap?: unknown): [number, number] | null {
  if (chunkSize == null && chunkOverlap == null) return null;
  const given = sizes(
    {
      max_tokens: (chunkSize ?? undefined) as number | undefined,
      overlap_tokens: (chunkOverlap ?? undefined) as number | undefined,
    },
    ["chunk_size", "chunk_overlap"],
  );
  const [size, overlap] = sizes({});
  return given[0] === size && given[1] === overlap ? null : given;
}

/**
 * Validate a chunking mode.
 *
 * @param chunking (unknown): the mode to check.
 */
export function requireChunking(chunking: unknown): asserts chunking is Chunking {
  if (!(CHUNKINGS as readonly unknown[]).includes(chunking)) {
    throw new ValidationError(`chunking must be one of ${CHUNKINGS.join(", ")}, got ${pyRepr(chunking)}`, {
      field: "chunking",
    });
  }
}

/**
 * Split text with a chunking mode, at the given sizes or the mode's defaults.
 *
 * @param text (string): the text to split.
 * @param chunking (Chunking): "tokens" for chunkText, or "markdown" for chunkMarkdown.
 * @param given ([number, number] | null): the chunk size and overlap from chunkSizes, or null for the defaults.
 * @return (Chunk[]): the chunks, in order.
 */
export function chunkBy(text: string, chunking: Chunking, given: [number, number] | null = null): Chunk[] {
  const options = given === null ? {} : { max_tokens: given[0], overlap_tokens: given[1] };
  return chunking === "markdown" ? chunkMarkdown(text, options) : chunkText(text, options);
}

/**
 * Drop the closing `#` marks of a heading, which count only alone or after a space or tab.
 *
 * @param title (string): the heading text.
 * @return (string): the text without them.
 */
function withoutClosing(title: string): string {
  let end = title.length;
  while (title[end - 1] === "#") end--;
  return end === 0 || " \t".includes(title[end - 1]!) ? title.slice(0, end) : title;
}

const MAX_PLAIN_TITLE = 1000;

/**
 * Drop the inline markup of a heading: emphasis keeps its words, a link or image its text, a code span its code.
 *
 * @param title (string): the heading text.
 * @return (string): the text without markup, or the text unchanged when it is over 1000 characters.
 */
function plainTitle(title: string): string {
  if (cpLen(title) > MAX_PLAIN_TITLE) return title;
  const code: string[] = [];
  const hidden = title.replace(CODE_SPAN, (span: string, _marks, inner?: string) => {
    code.push(inner ?? span);
    return `\0${code.length - 1}\0`;
  });
  let text = hidden.replace(LINK, "$1");
  for (let plain = ""; ; text = plain) {
    plain = text.replace(STARS, "$2").replace(UNDERSCORES, "$2");
    if (plain === text) break;
  }
  return text.replace(CODE_MARK, (_mark, at: string) => code[Number(at)]!);
}

/**
 * Split markdown on ATX headings outside front matter and fenced code into bounded section windows, with code-point offsets.
 *
 * @param text (string): the markdown to split.
 * @param options (ChunkSizes): the maximum tokens per chunk and the token overlap within a section, as chunkText takes them.
 * @return (Chunk[]): the chunks, in order, none spanning two sections, each with its heading path joined with " > " as section ("" before the first heading); a section with nothing under its heading has none.
 */
export function chunkMarkdown(text: string, options: ChunkSizes = {}): Chunk[] {
  const [maxTokens, overlapTokens] = sizes(options);
  const sections: Array<[number, number, string]> = [[0, 0, ""]];
  const tables = new Map<number, TableSpan[]>();
  let path: Array<[number, string]> = [];
  let fence = "";
  let offset = 0;
  const rows = text.split("\n");
  const frontEnd =
    rows[0]?.replace(/\r$/, "") === "---" ? rows.findIndex((row, i) => i > 0 && /^(---|\.\.\.)\r?$/.test(row)) : 0;
  for (const [number, line] of rows.entries()) {
    const row = line.endsWith("\r") ? line.slice(0, -1) : line;
    const length = cpLen(line) + 1;
    const heading = HEADING.exec(row);
    const mark = FENCE.exec(row);
    if (frontEnd > 0 && number <= frontEnd) {
    } else if (fence) {
      const close = FENCE_END.exec(row);
      if (close?.[1]?.startsWith(fence)) fence = "";
    } else if (mark) {
      fence = mark[1] as string;
    } else if (heading) {
      const level = (heading[1] as string).length;
      path = path.filter(([depth]) => depth < level);
      path.push([level, plainTitle(pyStrip(withoutClosing(heading[2] ?? ""), " \t"))]);
      const names = path.map(([, title]) => title).filter((title) => title);
      sections.push([offset, offset + length, names.join(" > ")]);
    } else if (number && row.includes("|") && row.includes("-")) {
      const span = pipeTable(rows, number, offset);
      if (span) {
        const start = sections[sections.length - 1]![0];
        const list = tables.get(start) ?? [];
        list.push(span);
        tables.set(start, list);
      }
    }
    offset += length;
  }
  const cps = Array.from(text);
  const chunks: Chunk[] = [];
  sections.forEach(([start, body, section], i) => {
    const end = sections[i + 1]?.[0] ?? cps.length;
    if (!pyStrip(cps.slice(body, end).join(""))) return;
    const part = cps.slice(start, end).join("");
    let pieces = markdownWindows(part, maxTokens, overlapTokens);
    const spans = tables.get(start);
    if (
      spans &&
      pieces.length > 1 &&
      spans.some(
        ([first, , stop]) => !pieces.some((c) => start + c.start_offset <= first && start + c.end_offset >= stop),
      )
    )
      pieces = tableWindows(cps, start, end, spans, maxTokens, overlapTokens);
    for (const piece of pieces) {
      chunks.push({
        index: chunks.length,
        text: piece.text,
        start_offset: start + piece.start_offset,
        end_offset: start + piece.end_offset,
        section,
      });
    }
  });
  return chunks;
}

type TableSpan = [number, number, number];

/** Split a pipe row on unescaped delimiters. @param row (string): one markdown line. @return (string[]): cells without optional outer pipes. */
function pipeCells(row: string): string[] {
  const cells = pyStrip(row).replace(/\\./gu, "x").split("|");
  if (cells.length < 2) return [];
  return cells.slice(Number(!cells[0]), cells.length - Number(!cells[cells.length - 1]));
}

/** Tell whether a line opens an ATX heading without a backtracking regex. @param row (string): one markdown line. @return (boolean): whether the line is a heading. */
function isHeading(row: string): boolean {
  let i = 0;
  while (row[i] === " ") i++;
  let j = i;
  while (row[j] === "#") j++;
  return i <= 3 && j - i >= 1 && j - i <= 6 && (j === row.length || row[j] === " " || row[j] === "\t");
}

/**
 * Find the source span of a table at a possible delimiter row.
 *
 * @param rows (string[]): document lines.
 * @param i (number): delimiter line index.
 * @param offset (number): delimiter start.
 * @return (TableSpan | undefined): header start, body start and table end.
 */
function pipeTable(rows: string[], i: number, offset: number): TableSpan | undefined {
  const cells = pipeCells(rows[i]!);
  if (!cells.length || !cells.every((cell) => /^:?-+:?$/.test(pyStrip(cell)))) return;
  if (pipeCells(rows[i - 1]!).length !== cells.length || isHeading(rows[i - 1]!)) return;
  const body = offset + cpLen(rows[i]!) + 1;
  let end = body;
  for (let j = i + 1; j < rows.length; j++) {
    const row = rows[j]!;
    if (FENCE.test(row) || isHeading(row) || !pipeCells(row).length) break;
    const next = rows[j + 1];
    if (next && /^[ \t:|\-\r]+$/.test(next) && next.includes("|") && next.includes("-")) break;
    end += cpLen(row) + Number(j + 1 < rows.length);
  }
  return end > body ? [offset - cpLen(rows[i - 1]!) - 1, body, end] : undefined;
}

/**
 * Reserve header space in split tables and keep offsets relative to the original section.
 *
 * @param cps (string[]): source code points.
 * @param start (number): section start.
 * @param end (number): section end.
 * @param tables (TableSpan[]): table spans.
 * @param size (number): token budget.
 * @param overlap (number): overlap within windows.
 * @return (Chunk[]): section windows with labels on each continuation.
 */
function tableWindows(
  cps: string[],
  start: number,
  end: number,
  tables: TableSpan[],
  size: number,
  overlap: number,
): Chunk[] {
  const chunks: Chunk[] = [];
  let cursor = start;
  const prose = (until: number) => {
    for (const c of markdownWindows(cps.slice(cursor, until).join(""), size, overlap)) {
      chunks.push({
        index: chunks.length,
        text: c.text,
        start_offset: cursor - start + c.start_offset,
        end_offset: cursor - start + c.end_offset,
      });
    }
  };
  for (const [first, body, stop] of tables) {
    const header = cps.slice(first, body).join("");
    const room = size - (encoder ? countTokens(header) : Math.ceil((body - first) / CHARS_PER_TOKEN));
    if (room < 1) continue;
    const pieces = markdownWindows(cps.slice(body, stop).join(""), room, Math.min(overlap, room - 1), true);
    if (pieces.some((c) => countTokens(header + c.text) > size)) continue;
    prose(first);
    for (const c of pieces) {
      const begin = c.index === 0 ? first : body + c.start_offset;
      chunks.push({
        index: chunks.length,
        text: header + c.text,
        start_offset: begin - start,
        end_offset: body - start + c.end_offset,
      });
    }
    cursor = stop;
  }
  prose(end);
  return chunks;
}

/** Pack section blocks into balanced bounded windows. @param text (string): section. @param size (number): limit. @param overlap (number): overlap. @return (Chunk[]): windows. */
interface MarkdownMarks {
  blocks: number[];
  lines: number[];
  items: number[];
  ranges: [number, number][];
}

/**
 * Scan markdown lines for the offsets that bound a clean chunk cut.
 *
 * @param text (string): the section text.
 * @return (MarkdownMarks): block edges (fence closes and blank lines), every non-heading line end, list-item closes, and the protected (open, close) ranges of fenced blocks and list items sorted by open.
 */
function markdownMarks(text: string): MarkdownMarks {
  const blocks: number[] = [];
  const lines: number[] = [];
  const items: number[] = [];
  const ranges: [number, number][] = [];
  let fence = "";
  let fenceOpen = 0;
  let itemOpen: number | null = null;
  let itemIndent = 0;
  let itemEnd = 0;
  let offset = 0;
  const closeItem = (): void => {
    if (itemOpen !== null) {
      items.push(itemEnd);
      ranges.push([itemOpen, itemEnd]);
      itemOpen = null;
    }
  };
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const row = line.replace(/[\r\n]+$/, "");
    const start = offset;
    offset += cpLen(line);
    if (fence) {
      const close = FENCE_END.exec(row);
      if (close?.[1]?.startsWith(fence)) {
        fence = "";
        blocks.push(offset);
        ranges.push([fenceOpen, offset]);
      }
    } else {
      const mark = FENCE.exec(row);
      if (mark) {
        closeItem();
        fence = mark[1] as string;
        fenceOpen = start;
      } else if (!pyStrip(row)) {
        blocks.push(offset);
        closeItem();
      } else if (itemOpen !== null && row.length - row.replace(/^ +/, "").length > itemIndent) {
        itemEnd = offset;
      } else {
        const marker = LIST.exec(row);
        if (marker) {
          closeItem();
          itemOpen = start;
          itemIndent = marker[1]!.length;
          itemEnd = offset;
        } else {
          closeItem();
        }
      }
    }
    if (!HEADING.test(row)) lines.push(offset);
  }
  closeItem();
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return { blocks, lines, items, ranges };
}

/** Return whichever of best and value sits closer to the target, preferring the smaller on a tie. @param best (number | null): the current best, or null. @param value (number): a candidate. @param target (number): the balanced target. @return (number): the nearer offset. */
function nearer(best: number | null, value: number, target: number): number {
  if (best === null) return value;
  const dv = Math.abs(value - target);
  const db = Math.abs(best - target);
  return dv < db || (dv === db && value < best) ? value : best;
}

/**
 * Choose a chunk end on a clean markdown edge within the budget, before falling back to an interior cut.
 *
 * A block edge at or below the balanced target wins; otherwise the nearest fenced-block or list-item edge in the whole budget wins, so a protected edge beyond the balanced target is taken rather than a cut inside the block.
 *
 * @param cps (string[]): the section code points.
 * @param blocks (number[]): fence-close and blank-line edges.
 * @param items (number[]): list-item close edges.
 * @param lines (number[]): every non-heading line end.
 * @param low (number): the earliest acceptable end.
 * @param end (number): the balanced target end.
 * @param cap (number): the hard budget end.
 * @return (number): the chosen end offset.
 */
function chooseBoundary(
  cps: string[],
  blocks: number[],
  items: number[],
  lines: number[],
  low: number,
  end: number,
  cap: number,
): number {
  const block = lowerBound(blocks, end + 1) - 1;
  if (block >= 0 && blocks[block]! >= low) return blocks[block]!;
  let best: number | null = null;
  for (const cands of [blocks, items]) {
    const below = lowerBound(cands, end + 1) - 1;
    if (below >= 0 && cands[below]! >= low) best = nearer(best, cands[below]!, end);
    const above = lowerBound(cands, end + 1);
    if (above < cands.length && cands[above]! <= cap) best = nearer(best, cands[above]!, end);
  }
  if (best !== null) return best;
  const line = lowerBound(lines, end + 1) - 1;
  if (line >= 0 && lines[line]! >= low) return lines[line]!;
  let cut = end;
  while (cut > low && !WS_CHAR.test(cps[cut - 1]!)) cut--;
  return cut > low ? cut : end;
}

/** Advance an overlap start out of any protected range it lands inside, while it keeps progress toward the end. @param begin (number): the proposed start. @param end (number): the chunk end. @param ranges ([number, number][]): protected pairs sorted by open. @param opens (number[]): the open offsets. @return (number): the adjusted start. */
function overlapBegin(begin: number, end: number, ranges: [number, number][], opens: number[]): number {
  for (;;) {
    const at = upperBound(opens, begin) - 1;
    if (at >= 0 && ranges[at]![0] < begin && begin < ranges[at]![1] && ranges[at]![1] < end) {
      begin = ranges[at]![1];
    } else {
      return begin;
    }
  }
}

/**
 * Advance the overlap start to a row boundary in a table or a word boundary in prose.
 *
 * @param cps (string[]): section code points.
 * @param begin (number): proposed start.
 * @param end (number): previous window end.
 * @param rows (number[] | undefined): table line ends.
 * @return (number): next start.
 */
function windowStart(cps: string[], begin: number, end: number, rows?: number[]): number {
  if (rows) return Math.min(end, rows[lowerBound(rows, begin)] ?? end);
  while (begin < end && begin > 0 && !WS_CHAR.test(cps[begin - 1]!)) begin++;
  while (begin < end && WS_CHAR.test(cps[begin]!)) begin++;
  return begin;
}

function markdownWindows(text: string, size: number, overlap: number, table = false): Chunk[] {
  const cps = Array.from(text);
  const bounds = encoder
    ? charBounds(encoder, encode(encoder, text), cps)
    : Array.from({ length: cps.length + 1 }, (_, i) => i);
  const limit = encoder ? size : size * 4;
  const shared = encoder ? overlap : overlap * 4;
  const { blocks, lines, items, ranges } = markdownMarks(text);
  const rowEnds = table ? lines : undefined;
  const opens = ranges.map((r) => r[0]);
  const chunks: Chunk[] = [];
  let start = 0;
  let begin = 0;
  const n = bounds.length - 1;
  while (begin < cps.length) {
    const remaining = n - start;
    const windows = Math.max(1, Math.ceil((remaining - shared) / (limit - shared)));
    const target = Math.min(limit, Math.ceil((remaining + (windows - 1) * shared) / windows));
    let end = Math.max(begin + 1, bounds[Math.min(start + target, n)]!);
    if (remaining > limit) {
      const low = bounds[start + Math.max(1, Math.floor(target / 2))]!;
      const cap = bounds[Math.min(start + limit, n)]!;
      const edge = rowEnds?.[upperBound(lines, cap) - 1];
      end = edge !== undefined && edge > begin ? edge : chooseBoundary(cps, blocks, items, lines, low, end, cap);
    }
    while (encoder && end > begin + 1 && encode(encoder, cps.slice(begin, end).join("")).length > size) {
      end = Math.max(begin + 1, bounds[lowerBound(bounds, end) - 1]!);
    }
    const piece = cps.slice(begin, end).join("");
    if (pyStrip(piece)) chunks.push({ index: chunks.length, text: piece, start_offset: begin, end_offset: end });
    if (end >= cps.length) break;
    const stop = lowerBound(bounds, end);
    begin = !shared ? end : Math.max(begin + 1, bounds[Math.min(n, Math.max(start + 1, stop - shared))]!);
    if (shared && ranges.length) begin = overlapBegin(begin, end, ranges, opens);
    begin = windowStart(cps, begin, end, rowEnds);
    start = lowerBound(bounds, begin);
  }
  return chunks;
}

/** Find the first boundary at or beyond an offset. @param values (number[]): boundaries. @param target (number): offset. @return (number): index. */
export function lowerBound(values: number[], target: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (values[mid]! < target) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** Find the first boundary strictly beyond an offset. @param values (number[]): boundaries. @param target (number): offset. @return (number): index. */
export function upperBound(values: number[], target: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (values[mid]! <= target) low = mid + 1;
    else high = mid;
  }
  return low;
}

/**
 * Split text into overlapping chunks sized by tokens, falling back to characters cut on whitespace, with code-point offsets.
 *
 * @param text (string): the text to split.
 * @param options (ChunkSizes): the maximum tokens per chunk (at least 1) and the token overlap (0 to max_tokens - 1, default min(64, max_tokens / 4) rounded down).
 * @return (Chunk[]): the chunks, in order.
 */
export function chunkText(text: string, options: ChunkSizes = {}): Chunk[] {
  const [maxTokens, overlapTokens] = sizes(options);
  if (!pyStrip(text)) return [];

  if (!encoder) return chunkByChars(text, maxTokens * CHARS_PER_TOKEN, overlapTokens * CHARS_PER_TOKEN);

  const tokens = encode(encoder, text);
  const cps = Array.from(text);
  const bounds = charBounds(encoder, tokens, cps);
  const step = maxTokens - overlapTokens;
  const chunks: Chunk[] = [];
  let index = 0;
  const n = tokens.length;
  for (let i = 0; i < n; i += step) {
    const start = bounds[i] as number;
    const end = bounds[Math.min(i + maxTokens, n)] as number;
    const piece = cps.slice(start, end).join("");
    if (pyStrip(piece)) {
      chunks.push({ index, text: piece, start_offset: start, end_offset: end });
      index++;
    }
    if (i + maxTokens >= n) break;
  }
  return chunks;
}

/**
 * Map each token boundary to a code-point offset in the text, moving a boundary inside a character to its start.
 *
 * @param enc (Encoder): the tokenizer.
 * @param tokens (number[]): the tokens of the text.
 * @param cps (string[]): the text's code points.
 * @return (number[]): tokens.length + 1 code-point offsets, the first 0 and the last cps.length.
 */
function charBounds(enc: Encoder, tokens: number[], cps: string[]): number[] {
  const bounds = [0];
  let run = 0;
  let offset = 0;
  for (let end = 1; end <= tokens.length; end++) {
    const piece = enc.decode(tokens.slice(run, end));
    const length = cpLen(piece);
    if (end < tokens.length && piece.endsWith("\ufffd")) {
      const source = cps[offset + length - 1] ?? "";
      if (!REPLACED.test(source)) continue;
      const next = tokens[end] as number;
      if (enc.decode(tokens.slice(run, end + 1)) !== piece + enc.decode([next])) continue;
    }
    for (let cut = run + 1; cut < end; cut++) {
      bounds.push(offset + Math.max(0, cpLen(enc.decode(tokens.slice(run, cut))) - 1));
    }
    offset += length;
    bounds.push(offset);
    run = end;
  }
  bounds[bounds.length - 1] = cps.length;
  return bounds;
}

/**
 * Split text into overlapping chunks sized by characters, starting and ending each on a word boundary.
 *
 * @param text (string): the text to split.
 * @param sizeIn (number): the maximum characters per chunk.
 * @param overlapIn (number): the character overlap between consecutive chunks.
 * @return (Chunk[]): the chunks, in order.
 */
export function chunkByChars(text: string, sizeIn: number, overlapIn: number): Chunk[] {
  const cps = Array.from(text);
  const space = cps.map((ch) => WS_CHAR.test(ch));
  const size = Math.max(1, sizeIn);
  const overlap = Math.max(0, Math.min(overlapIn, size - 1));
  const chunks: Chunk[] = [];
  const n = cps.length;
  let start = 0;
  while (start < n && space[start]) start++;
  let index = 0;
  while (start < n) {
    let end = Math.min(start + size, n);
    if (end < n) {
      let cut = end;
      while (cut > start && !space[cut]) cut--;
      if (cut > start) end = cut;
    }
    const piece = cps.slice(start, end).join("");
    if (pyStrip(piece)) {
      chunks.push({ index, text: piece, start_offset: start, end_offset: end });
      index++;
    }
    if (end >= n) break;
    let next = Math.max(end - overlap, start + 1);
    while (next < end && !space[next - 1]) next++;
    while (next < n && space[next]) next++;
    start = next;
  }
  return chunks;
}
