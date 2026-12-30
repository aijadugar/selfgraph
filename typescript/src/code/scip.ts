import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { maskUri, ValidationError } from "../errors.js";
import { pyRepr } from "../internal/py.js";
import { type Inside, readBounded } from "./files.js";

export const DEFINITION = 1;
export const SCIP_LIMITS = { bytes: 128 * 1024 * 1024, documents: 100_000, occurrences: 2_000_000 };
const CONSTRUCTORS = new Set(["<init>", ".ctor", "__construct", "constructor", "<constructor>", "initialize"]);
const INT32 = 2 ** 31 - 1;
const SPECIAL = new Set(" \t\n\r`#./:!()[]");
const SUFFIXES: Record<string, string> = {
  "/": "namespace",
  "#": "type",
  ".": "term",
  ":": "meta",
  "!": "macro",
  ")": "parameter",
  "]": "parameter",
};
const RANGE_SIZE = "an occurrence range does not hold 3 or 4 numbers";
const DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface Occurrence {
  range: number[];
  symbol: string;
  roles: number;
}

export interface ScipDocument {
  path: string;
  encoding: number;
  occurrences: Occurrence[];
  text: string | null;
}

export interface ScipIndex {
  path: string;
  root: string;
  documents: ScipDocument[];
  digest: string;
}

export class ReadIndexes {
  constructor(readonly indexes: ScipIndex[]) {}
}

class Damaged extends Error {
  constructor(
    readonly at: number,
    why: string,
  ) {
    super(why);
  }
}

class Counts {
  bytes = SCIP_LIMITS.bytes;
  documents = 0;
  occurrences = 0;
  symbols = new Map<string, string>();
}

/**
 * Decode one protobuf varint.
 *
 * @param buf (Uint8Array): the file.
 * @param pos (number): where the varint starts.
 * @param end (number): where the message holding it ends.
 * @return ([number, number]): the value and the position after it; throws Damaged when it is cut short or too long.
 */
function varint(buf: Uint8Array, pos: number, end: number): [number, number] {
  let value = 0;
  for (let i = 0; i < 10; i++) {
    if (pos + i >= end) throw new Damaged(pos, "a number is cut short");
    const byte = buf[pos + i]!;
    value += (byte & 0x7f) * 2 ** (7 * i);
    if (byte < 0x80) return [value, pos + i + 1];
  }
  throw new Damaged(pos, "a number is longer than 10 bytes");
}

/**
 * Check a number SCIP defines as a non-negative int32.
 *
 * @param value (number): the number.
 * @param at (number): where it was read, for the error.
 * @return (number): the number; throws Damaged when it is out of range.
 */
function small(value: number, at: number): number {
  if (value > INT32) throw new Damaged(at, "a number is out of range");
  return value;
}

/**
 * Walk the fields of one protobuf message, without entering the messages it holds.
 *
 * @param buf (Uint8Array): the file.
 * @param start (number): where the message starts.
 * @param end (number): where it ends.
 * @return (Generator<[number, number, number, number]>): per field its number, its wire type, and for a varint its value and position, for any other type the start and end of its bytes; throws Damaged for bytes that are not a message.
 */
function* fields(buf: Uint8Array, start: number, end: number): Generator<[number, number, number, number]> {
  let pos = start;
  while (pos < end) {
    const at = pos;
    const [key, first] = varint(buf, pos, end);
    pos = first;
    const number = Math.floor(key / 8);
    const wire = key % 8;
    if (key > 0xffffffff || !number) throw new Damaged(at, "a field number is out of range");
    if (wire === 0) {
      const [value, after] = varint(buf, pos, end);
      yield [number, wire, value, pos];
      pos = after;
      continue;
    }
    let size = wire === 1 ? 8 : 4;
    if (wire === 2) [size, pos] = varint(buf, pos, end);
    else if (wire !== 1 && wire !== 5) throw new Damaged(at, `wire type ${wire} is not used by SCIP`);
    if (size > end - pos) throw new Damaged(at, "a length runs past the end of the data");
    yield [number, wire, pos, pos + size];
    pos += size;
  }
}

/**
 * Decode a string field.
 *
 * @param buf (Uint8Array): the file.
 * @param start (number): where the string starts.
 * @param end (number): where it ends.
 * @return (string): the string; throws Damaged when it is not UTF-8.
 */
function textOf(buf: Uint8Array, start: number, end: number): string {
  try {
    return DECODER.decode(buf.subarray(start, end));
  } catch {
    throw new Damaged(start, "a string is not valid UTF-8");
  }
}

/**
 * Decode one Occurrence: its range, symbol, and roles.
 *
 * @param buf (Uint8Array): the file.
 * @param start (number): where the message starts.
 * @param end (number): where it ends.
 * @param counts (Counts): the run's counts, which share each symbol's text.
 * @return (Occurrence): the range as [start line, start column, end line, end column], 0-based, or [] when it has none; the symbol; and the role bits.
 */
function occurrenceOf(buf: Uint8Array, start: number, end: number, counts: Counts): Occurrence {
  let range: number[] = [];
  let typed: number[] | null = null;
  let symbol = "";
  let roles = 0;
  for (const [number, wire, a, b] of fields(buf, start, end)) {
    if (number === 1) {
      readRange(buf, [wire, a, b], range, start);
    } else if ((number === 8 || number === 9) && wire === 2) {
      typed = typedRange(buf, a, b, number === 9 ? 4 : 3);
    } else if (number === 2 && wire === 2) {
      const text = textOf(buf, a, b);
      symbol = counts.symbols.get(text) ?? text;
      counts.symbols.set(text, symbol);
    } else if (number === 3 && wire === 0) {
      roles = small(a, b);
    }
  }
  range = typed ?? range;
  if (![0, 3, 4].includes(range.length)) throw new Damaged(start, RANGE_SIZE);
  if (range.length === 3) range.splice(2, 0, range[0]!);
  return { range, symbol, roles };
}

/**
 * Add a number to a range, which holds four at most.
 *
 * @param range (number[]): the numbers read so far, appended to.
 * @param value (number): the number.
 * @param at (number): where the occurrence starts, for the error.
 */
function addPart(range: number[], value: number, at: number): void {
  if (range.length === 4) throw new Damaged(at, RANGE_SIZE);
  range.push(value);
}

/**
 * Decode one field of a range, which holds one number or several packed ones.
 *
 * @param buf (Uint8Array): the file.
 * @param field ([number, number, number]): its wire type, and what fields gives with it.
 * @param range (number[]): the numbers read so far, appended to.
 * @param at (number): where the occurrence starts, for the error.
 */
function readRange(buf: Uint8Array, field: [number, number, number], range: number[], at: number): void {
  const [wire, start, end] = field;
  if (wire === 0) addPart(range, small(start, end), at);
  if (wire !== 2) return;
  for (let pos = start; pos < end; ) {
    const [value, after] = varint(buf, pos, end);
    addPart(range, small(value, pos), at);
    pos = after;
  }
}

/**
 * Decode a SingleLineRange or MultiLineRange.
 *
 * @param buf (Uint8Array): the file.
 * @param start (number): where the message starts.
 * @param end (number): where it ends.
 * @param size (number): how many numbers it holds.
 * @return (number[]): the numbers.
 */
function typedRange(buf: Uint8Array, start: number, end: number, size: number): number[] {
  const out = new Array<number>(size).fill(0);
  for (const [part, wire, value, at] of fields(buf, start, end)) {
    if (wire === 0 && part <= size) out[part - 1] = small(value, at);
  }
  return out;
}

/**
 * Decode one Document: its path, position encoding, text, and the occurrences that name a symbol.
 *
 * @param buf (Uint8Array): the file.
 * @param start (number): where the message starts.
 * @param end (number): where it ends.
 * @param counts (Counts): the run's counts.
 * @return (ScipDocument): the document; throws ValidationError past the occurrence limit.
 */
function documentOf(buf: Uint8Array, start: number, end: number, counts: Counts): ScipDocument {
  const doc: ScipDocument = { path: "", encoding: 0, occurrences: [], text: null };
  for (const [number, wire, a, b] of fields(buf, start, end)) {
    if (number === 1 && wire === 2) {
      doc.path = textOf(buf, a, b);
    } else if (number === 2 && wire === 2) {
      counts.occurrences += 1;
      if (counts.occurrences > SCIP_LIMITS.occurrences) {
        throw new ValidationError(
          `the SCIP files hold more than ${SCIP_LIMITS.occurrences} occurrences; pass an index of a smaller project`,
          { field: "scip" },
        );
      }
      const found = occurrenceOf(buf, a, b, counts);
      if (found.range.length && found.symbol) doc.occurrences.push(found);
    } else if (number === 5 && wire === 2) {
      doc.text = textOf(buf, a, b) || null;
    } else if (number === 6 && wire === 0) {
      doc.encoding = small(a, b);
    }
  }
  return doc;
}

/**
 * Read the project root of an index's Metadata, checking the tool it names too.
 *
 * @param buf (Uint8Array): the file.
 * @param start (number): where the message starts.
 * @param end (number): where it ends.
 * @param index (ScipIndex): the index, changed in place.
 */
function metadata(buf: Uint8Array, start: number, end: number, index: ScipIndex): void {
  for (const [number, wire, a, b] of fields(buf, start, end)) {
    if (number === 3 && wire === 2) index.root = textOf(buf, a, b);
    else if (number === 2 && wire === 2) {
      for (const [part, partWire, c, d] of fields(buf, a, b)) {
        if ((part === 1 || part === 2) && partWire === 2) textOf(buf, c, d);
      }
    }
  }
}

/**
 * Decode the parts of a SCIP index that locate symbols, checking every length and number first.
 *
 * @param buf (Uint8Array): the file.
 * @param counts (Counts): the run's counts.
 * @param path (string): the path it was read from, for the notices.
 * @return (ScipIndex): the index; throws Damaged for bytes that are not one.
 */
function decode(buf: Uint8Array, counts: Counts, path: string): ScipIndex {
  const index: ScipIndex = { path, root: "", documents: [], digest: createHash("sha256").update(buf).digest("hex") };
  let known = false;
  for (const [number, wire, a, b] of fields(buf, 0, buf.length)) {
    if (wire !== 2 || (number !== 1 && number !== 2)) continue;
    known = true;
    if (number === 1) {
      metadata(buf, a, b, index);
      continue;
    }
    counts.documents += 1;
    if (counts.documents > SCIP_LIMITS.documents) {
      throw new ValidationError(
        `the SCIP files hold more than ${SCIP_LIMITS.documents} documents; pass an index of a smaller project`,
        { field: "scip" },
      );
    }
    index.documents.push(documentOf(buf, a, b, counts));
  }
  if (!known) throw new Damaged(0, "it holds no metadata and no document");
  return index;
}

/**
 * Read SCIP index files with no protobuf library, trusting nothing they hold.
 *
 * @param paths (readonly string[] | null): the files, or null for none.
 * @param inside (Inside | null): the directory the files must be in when they are opened, or null for any.
 * @return (ScipIndex[]): one index per file; throws ValidationError for a file that is missing, damaged, or not a regular file, or when the files together pass the byte, document, or occurrence limit.
 */
export function readIndexes(paths: readonly string[] | null, inside: Inside | null = null): ScipIndex[] {
  const counts = new Counts();
  return (paths ?? []).map((path) => {
    const name = `SCIP file ${pyRepr(maskUri(path))}`;
    let data: Uint8Array | null;
    try {
      data = readBounded(realpathSync(resolve(path)), counts.bytes, inside);
    } catch (error) {
      const missing = ["ENOENT", "ENOTDIR", "ERR_INVALID_ARG_VALUE"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      );
      throw new ValidationError(`${name} ${missing ? "does not exist" : "cannot be read as a regular file"}`, {
        field: "scip",
      });
    }
    if (data === null) {
      throw new ValidationError(
        `${name} takes the SCIP files over ${SCIP_LIMITS.bytes} bytes; pass an index of a smaller project`,
        { field: "scip" },
      );
    }
    counts.bytes -= data.length;
    try {
      return decode(data, counts, path);
    } catch (error) {
      if (!(error instanceof Damaged)) throw error;
      throw new ValidationError(`${name} is damaged at byte ${error.at}: ${error.message}`, { field: "scip" });
    }
  });
}

/**
 * Read the last descriptor of a SCIP symbol, from its end and in one pass.
 *
 * @param symbol (string): the symbol.
 * @return ([string, string, number] | null): its kind (namespace, type, term, method, meta, macro, or parameter), its unescaped name, and where it starts, or null for a local symbol or one with no descriptor.
 */
export function descriptor(symbol: string): [string, string, number] | null {
  let kind = SUFFIXES[symbol.slice(-1)];
  if (kind === undefined || symbol.startsWith("local ")) return null;
  let stop = symbol.length - 1;
  if (kind === "term" && symbol[stop - 1] === ")") {
    kind = "method";
    stop = symbol.lastIndexOf("(", stop - 1);
  }
  if (stop < 1) return null;
  if (symbol[stop - 1] !== "`") {
    let begin = stop;
    while (begin && !SPECIAL.has(symbol[begin - 1]!)) begin -= 1;
    return begin < stop ? [kind, symbol.slice(begin, stop), begin] : null;
  }
  let begin = stop - 2;
  while (begin >= 0) {
    if (symbol[begin] !== "`") begin -= 1;
    else if (begin && symbol[begin - 1] === "`") begin -= 2;
    else return [kind, symbol.slice(begin + 1, stop - 1).replaceAll("``", "`"), begin];
  }
  return null;
}

/**
 * Name the type a constructor symbol builds.
 *
 * @param symbol (string): a SCIP symbol.
 * @return (string): the owning type's symbol for a constructor, else the symbol unchanged.
 */
export function constructed(symbol: string): string {
  const method = descriptor(symbol);
  if (method === null || method[0] !== "method") return symbol;
  const owner = symbol.slice(0, method[2]);
  const kind = descriptor(owner);
  return kind?.[0] === "type" && (CONSTRUCTORS.has(method[1]) || method[1] === kind[1]) ? owner : symbol;
}

/**
 * The name a SCIP symbol's last descriptor declares.
 *
 * @param symbol (string): a SCIP symbol.
 * @return (string | null): the name, unescaped, or null for a local symbol, a parameter, or a type parameter.
 */
export function symbolName(symbol: string): string | null {
  const found = descriptor(symbol);
  return found !== null && found[0] !== "parameter" ? found[1] : null;
}

/**
 * The package a global SCIP symbol belongs to, without its version.
 *
 * @param symbol (string): a SCIP symbol.
 * @return (string): its scheme, manager, and package name, or "" when it names no package.
 */
export function packageOf(symbol: string): string {
  let start = 0;
  let at = 0;
  let name = "";
  for (let count = 0; count < 3; ) {
    at = symbol.indexOf(" ", at);
    if (at < 0) return "";
    if (symbol[at + 1] === " ") {
      at += 2;
      continue;
    }
    name = symbol.slice(start, at);
    at += 1;
    start = at;
    count += 1;
  }
  return name === "" || name === "." ? "" : symbol.slice(0, start - 1);
}
