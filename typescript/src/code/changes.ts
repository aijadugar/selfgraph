import { readFileSync } from "node:fs";

import type { SelfGraph } from "../client.js";
import { ValidationError } from "../errors.js";
import { contentHash, normalizeSourceText, sourceVersionId } from "../ids.js";
import { loadsStored } from "../internal/json.js";
import { comparePy, pyRepr, utf8 } from "../internal/py.js";
import { epochMicros, fromIso } from "../internal/time.js";
import { L_ENTITY, L_EVIDENCE } from "../labels.js";
import type { CodeNotice, Entity, Relation } from "../models.js";
import * as ops from "../ops.js";
import type { GraphPrimitives, Props } from "../protocols.js";
import { decodeEntity } from "../serde.js";
import { typeName } from "../validate.js";
import { gitOutput } from "./git.js";

export interface Changes {
  lines: Map<string, Array<[number, number]>>;
  gaps: Map<string, number[]>;
  removed: Map<string, Array<[number, number]>>;
  renamed?: Set<string>;
}

const HUNK = /^@@ -([0-9]+)(?:,([0-9]+))? \+([0-9]+)(?:,([0-9]+))? @@/;

const ESCAPES: Record<string, string> = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r" };

/**
 * Group line numbers into runs of consecutive lines.
 *
 * @param numbers (number[]): ascending line numbers.
 * @return (Array<[number, number]>): each run's first and last line.
 */
function runs(numbers: number[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const n of numbers) {
    const last = out.at(-1);
    if (last && last[1] === n - 1) last[1] = n;
    else out.push([n, n]);
  }
  return out;
}

/**
 * Decode a path git prints in double quotes, with backslash escapes and octal UTF-8 bytes.
 *
 * @param path (string): the path as the diff has it.
 * @return (string): the decoded path, or the path unchanged when it is not quoted.
 */
function unquote(path: string): string {
  const quoted = /^"((?:[^"\\]|\\.)*)"$/.exec(path);
  if (quoted === null) return path;
  const raw = Buffer.from(quoted[1]!, "utf8")
    .toString("latin1")
    .replace(/\\([0-7]{3}|.)/gs, (_, code: string) =>
      code.length === 3 ? String.fromCharCode(Number.parseInt(code, 8) & 0xff) : (ESCAPES[code] ?? code),
    );
  return Buffer.from(raw, "latin1").toString("utf8");
}

/**
 * Read the path of a "---" or "+++" line, without git's a/ or b/ prefix.
 *
 * @param header (string): the line after its marker.
 * @param prefix (string): "a/" for the old side, "b/" for the new.
 * @return (string | null): the path, or null for /dev/null.
 */
function diffPath(header: string, prefix: string): string | null {
  const path = unquote(header.split("\t", 1)[0]!);
  if (path === "/dev/null") return null;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

/**
 * Append a value to the list a map holds under a key, unless the key is null.
 *
 * @param map (Map<string, T[]>): the map.
 * @param key (string | null): the key, or null for a side the diff does not have.
 * @param value (T): the value.
 * @return (void): nothing.
 */
function push<T>(map: Map<string, T[]>, key: string | null, value: T): void {
  if (key === null) return;
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

interface Lines {
  added: Map<string, number[]>;
  gaps: Map<string, number[]>;
  removed: Map<string, number[]>;
}

/**
 * Read the body of one hunk: the lines it adds, the line after which it only deletes, and the lines it removes.
 *
 * @param lines (string[]): the diff's lines.
 * @param at (number): the index of the hunk's first body line.
 * @param match (RegExpExecArray): the hunk header's numbers.
 * @param paths ([string | null, string | null]): the old and new path, or null for /dev/null.
 * @param out (Lines): the line numbers read so far, by path, updated in place.
 * @return (number): the index of the first line after the hunk.
 */
function readHunk(
  lines: string[],
  at: number,
  match: RegExpExecArray,
  paths: [string | null, string | null],
  out: Lines,
): number {
  const [oldPath, newPath] = paths;
  let oldCount = match[2] === undefined ? 1 : Number(match[2]);
  let newCount = match[4] === undefined ? 1 : Number(match[4]);
  let oldLine = Number(match[1]) + (oldCount === 0 ? 1 : 0);
  let newLine = Number(match[3]) + (newCount === 0 ? 1 : 0);
  let pending = false;
  let i = at;
  while ((oldCount > 0 || newCount > 0) && i < lines.length) {
    const mark = lines[i++]!.slice(0, 1);
    if (mark === "\\") continue;
    if (mark !== "+" && mark !== "-" && pending) push(out.gaps, newPath, newLine - 1);
    pending = mark === "-";
    if (mark !== "+") {
      if (mark === "-") push(out.removed, oldPath, oldLine);
      oldLine++;
      oldCount--;
    }
    if (mark !== "-") {
      if (mark === "+") push(out.added, newPath, newLine);
      newLine++;
      newCount--;
    }
  }
  if (pending) push(out.gaps, newPath, newLine - 1);
  return i;
}

/**
 * Read the lines a unified diff adds, the places where it only deletes, and the old lines it removes.
 *
 * A renamed file counts as changed in full, and every line of its old path as removed.
 *
 * @param text (string): unified diff text, such as git diff prints.
 * @return (Changes): new-side line runs and deletion points by new path, removed line runs by old path, and the new paths of renamed files.
 */
export function diffChanges(text: string): Changes {
  const out: Lines = { added: new Map(), gaps: new Map(), removed: new Map() };
  const paths: [string | null, string | null] = [null, null];
  const oldNames = new Set<string>();
  const newNames = new Set<string>();
  let header = false;
  const lines = text.split(/\r\n|\n|\r/);
  if (lines.at(-1) === "") lines.pop();
  let i = 0;
  while (i < lines.length) {
    const line = lines[i++]!;
    const match = HUNK.exec(line);
    if (line.startsWith("diff --git ")) header = true;
    else if (header && line.startsWith("rename from ")) oldNames.add(diffPath(line.slice(12), "") ?? "");
    else if (header && line.startsWith("rename to ")) newNames.add(diffPath(line.slice(10), "") ?? "");
    else if (line.startsWith("--- ")) {
      header = false;
      paths[0] = diffPath(line.slice(4), "a/");
    } else if (line.startsWith("+++ ")) paths[1] = diffPath(line.slice(4), "b/");
    else if (match !== null) i = readHunk(lines, i, match, paths, out);
  }
  const removed = new Map([...out.removed].map(([path, numbers]) => [path, runs(numbers)]));
  for (const path of oldNames) removed.set(path, [[1, Number.MAX_SAFE_INTEGER]]);
  return {
    lines: new Map([...out.added].map(([path, numbers]) => [path, runs(numbers)])),
    gaps: out.gaps,
    removed,
    renamed: newNames,
  };
}

/**
 * Read the changes code.changeImpact takes: unified diff text, or line ranges by path.
 *
 * @param changes (unknown): a unified diff, or an object mapping each path to [start, end] line ranges.
 * @return (Changes): the changes; throws ValidationError when they are neither.
 */
export function readChanges(changes: unknown): Changes {
  if (typeof changes === "string") return diffChanges(changes);
  if (typeof changes !== "object" || changes === null || Array.isArray(changes) || changes instanceof Date) {
    throw new ValidationError(
      `changes must be unified diff text or a mapping of path to line ranges, got ${typeName(changes)}`,
      { field: "changes" },
    );
  }
  const out: Changes = { lines: new Map(), gaps: new Map(), removed: new Map() };
  for (const [path, ranges] of Object.entries(changes)) {
    if (!path) {
      throw new ValidationError(`changes keys must be non-empty paths, got ${pyRepr(path)}`, { field: "changes" });
    }
    if (!Array.isArray(ranges)) {
      throw new ValidationError(
        `changes[${pyRepr(path)}] must be a list of [start, end] line ranges, got ${typeName(ranges)}`,
        { field: "changes" },
      );
    }
    for (const span of ranges as unknown[]) {
      const ok =
        Array.isArray(span) && span.length === 2 && span.every((n) => typeof n === "number" && Number.isInteger(n));
      if (!ok || !(1 <= span[0] && span[0] <= span[1])) {
        throw new ValidationError(
          `changes[${pyRepr(path)}] has ${pyRepr(span)}; a range is [start, end] with 1 <= start <= end`,
          { field: "changes" },
        );
      }
      push(out.lines, path, [span[0], span[1]] as [number, number]);
    }
  }
  return out;
}

/**
 * Print the changes of a git range, such as main...HEAD, with paths relative to the working directory.
 *
 * @param revisions (string): the revision range git diff takes.
 * @param field (string): the flag that named the range, for errors.
 * @param cwd (string | undefined): the working directory, or undefined for the current one.
 * @return (string): the unified diff with no context lines; throws ValidationError when git fails.
 */
export function gitDiff(revisions: string, field: string, cwd?: string): string {
  if (!revisions || revisions.startsWith("-")) {
    throw new ValidationError(`${field} must name a revision range, got ${pyRepr(revisions)}`, { field });
  }
  const args = [
    "diff",
    "--no-ext-diff",
    "--ignore-submodules=dirty",
    "--no-textconv",
    "--no-color",
    "--no-renames",
    "--relative",
    "--unified=0",
    revisions,
    "--",
  ];
  return gitOutput(args, field, cwd);
}

/**
 * Read the version id code.index gives a file's present text.
 *
 * @param name (string): the file to read.
 * @param path (string): its indexed path.
 * @return (string | null): the version id, or null when the file cannot be read.
 */
export function fileVersion(name: string, path: string): string | null {
  let data: Buffer;
  try {
    data = readFileSync(name);
  } catch {
    return null;
  }
  return sourceVersionId(path, contentHash(utf8(normalizeSourceText(data.toString("utf8")))));
}

/**
 * List the indexed files a work tree diff changes whose present text is not the indexed one.
 *
 * @param graph (SelfGraph): the open graph.
 * @param diff (string): what gitDiff printed for the current directory.
 * @return (CodeNotice[]): a stale_index notice per file, by path.
 */
export async function staleFiles(graph: SelfGraph, diff: string): Promise<CodeNotice[]> {
  const { lines, gaps, removed } = diffChanges(diff);
  const notices: CodeNotice[] = [];
  for (const path of [...new Set([...lines.keys(), ...gaps.keys(), ...removed.keys()])].sort(comparePy)) {
    const version = (await graph.sources.get(path))?.source_version ?? null;
    if (version === null || version === fileVersion(`./${path}`, path)) continue;
    const message = "the index does not have this file's present text, so lines may map wrong; run code index first";
    notices.push({ path, line: null, code: "stale_index", message });
  }
  return notices;
}

type Declaration = [Entity, [number, number]];

/**
 * Read the first and last line of a declaration.
 *
 * @param entity (Entity): an entity of an indexed file.
 * @return ([number, number] | null): its line and end_line, or null when it is not a declaration.
 */
function span(entity: Entity): [number, number] | null {
  const { line, end_line: end } = entity.properties;
  return Number.isInteger(line) && Number.isInteger(end) ? [line as number, end as number] : null;
}

/**
 * Pick the declarations that own a line of a range that no declaration nested in them also covers.
 *
 * @param decls (Declaration[]): the file's declarations with their spans.
 * @param start (number): the range's first line.
 * @param end (number): the range's last line.
 * @return (Entity[]): the innermost declarations the range touches.
 */
function innermost(decls: Declaration[], start: number, end: number): Entity[] {
  const hit = decls.filter(([, s]) => s[0] <= end && s[1] >= start);
  const kept: Entity[] = [];
  for (const [entity, [first, last]] of hit) {
    let low = Math.max(start, first);
    const high = Math.min(end, last);
    const inner = hit
      .filter(([e, s]) => e !== entity && first <= s[0] && s[1] <= last && !(s[0] === first && s[1] === last))
      .map(([, s]): [number, number] => [Math.max(low, s[0]), s[1]])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    for (const [a, b] of inner) {
      if (a > low) break;
      low = Math.max(low, b + 1);
    }
    if (low <= high) kept.push(entity);
  }
  return kept;
}

/**
 * Map one file's changed lines to the innermost current declarations they touch, or to the file when none does.
 *
 * @param path (string): the file's path.
 * @param changes (Changes): the changed lines by path.
 * @param current (Declaration[]): the file's current declarations with their spans.
 * @param file (Entity | undefined): the file's File entity, or undefined when the graph has none.
 * @param notices (CodeNotice[]): the notices so far, appended to for an unknown path or a range in no declaration.
 * @return (Entity[]): the entities the changed lines touch.
 */
function touched(
  path: string,
  changes: Changes,
  current: Declaration[],
  file: Entity | undefined,
  notices: CodeNotice[],
): Entity[] {
  let ranges: Array<[number, number, boolean]> = [
    ...(changes.lines.get(path) ?? []).map(([s, e]): [number, number, boolean] => [s, e, false]),
    ...(changes.gaps.get(path) ?? []).map((c): [number, number, boolean] => [c, c + 1, true]),
  ];
  if (changes.renamed?.has(path)) {
    const total = file?.properties.lines;
    const ends = [Number.isInteger(total) ? (total as number) : 1, ...current.map(([, s]) => s[1])];
    ranges = [[1, Math.max(...ends), false]];
  }
  if (!ranges.length) return [];
  if (file === undefined) {
    notices.push({ path, line: null, code: "unknown_path", message: "no indexed file has this path" });
    return [];
  }
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1] || Number(a[2]) - Number(b[2]));
  const out: Entity[] = [];
  for (const [start, end, gap] of ranges) {
    const pool = gap ? current.filter(([, s]) => s[0] <= start && s[1] >= end) : current;
    const hit = innermost(pool, start, end);
    if (!hit.length) {
      const where = gap ? `the lines deleted after line ${start} were` : `lines ${start} to ${end} are`;
      const message = `${where} in no declaration, so the file stands for them`;
      notices.push({ path, line: start, code: "no_declaration", message });
      hit.push(file);
    }
    out.push(...hit);
  }
  return out;
}

/**
 * Give a declaration whose file does not state its place at a time the last properties before then that did.
 *
 * @param entity (Entity): an entity of an indexed file.
 * @param row (Props): the entity as stored.
 * @param at (AsOf | null): the time the graph is read at, or null for now.
 * @return (Entity): the entity, with its last properties that have a path when it has none now.
 */
function placed(entity: Entity, row: Props, at: ops.AsOf | null): Entity {
  if ("path" in entity.properties) return entity;
  const history = loadsStored<ops.PropertyVersion[]>(row, "history_json", [], "array");
  const limits = at === null ? [] : [at.valid, at.known ?? at.valid].map(epochMicros);
  const ended = history.filter((h) => limits.every((limit) => epochMicros(fromIso(h.until)!) <= limit));
  const last = ended.reverse().find((h) => "path" in h.properties);
  return last === undefined ? entity : { ...entity, properties: last.properties };
}

/**
 * Map changed lines to the innermost current declarations, or the file, and removed lines to retired ones.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param changes (Changes): the changed lines by path.
 * @param asOf (AsOf | null): the time to read the graph at, or null for now.
 * @param adjacency ((nodes: string[]) => Promise<Map<string, Relation[]>>): reads each entity's relations at that time.
 * @return (Promise<{ changed: Entity[]; deleted: string[]; notices: CodeNotice[] }>): the changed entities by id, the ids of the deleted declarations, and a notice per unknown path or range in no declaration.
 */
export async function locate(
  store: GraphPrimitives,
  ns: string,
  changes: Changes,
  asOf: ops.AsOf | null,
  adjacency: (nodes: string[]) => Promise<Map<string, Relation[]>>,
): Promise<{ changed: Entity[]; deleted: string[]; notices: CodeNotice[] }> {
  const { lines, gaps, removed, renamed = [] } = changes;
  const paths = [...new Set([...lines.keys(), ...gaps.keys(), ...removed.keys(), ...renamed])].sort(comparePy);
  const rows = await ops.nodesWhere(store, ns, L_EVIDENCE, "source_id", paths);
  const targets = [...new Set(rows.map((r) => r.target_id as string))];
  const stored = await ops.nodesById(store, ns, L_ENTITY, targets);
  let found = [...stored.values()].map(decodeEntity).sort((a, b) => comparePy(a.id, b.id));
  const asked = ops.explicit(asOf);
  if (asked !== null) found = await ops.entitiesAsOf(store, ns, found, asked);
  found = found
    .map((e) => placed(e, stored.get(e.id)!, asked))
    .filter((e) => paths.includes(e.properties.path as string));
  const decls = found.flatMap((e): Declaration[] => {
    const s = span(e);
    return s === null ? [] : [[e, s]];
  });
  const near = await adjacency(decls.map(([e]) => e.id));
  const live = new Set(
    decls
      .filter(([e]) => (near.get(e.id) ?? []).some((r) => r.type === "CONTAINS" && r.to_entity === e.id))
      .map(([e]) => e.id),
  );
  const files = new Map<string, Entity>();
  for (const e of found) {
    const path = e.properties.path as string;
    if (e.type === "File" && !files.has(path)) files.set(path, e);
  }
  const changed = new Map<string, Entity>();
  const deleted = new Set<string>();
  const notices: CodeNotice[] = [];
  for (const path of paths) {
    const mine = decls.filter(([e]) => e.properties.path === path);
    const current = mine.filter(([e]) => live.has(e.id));
    for (const e of touched(path, changes, current, files.get(path), notices)) changed.set(e.id, e);
    for (const [start, end] of changes.removed.get(path) ?? []) {
      for (const [e, s] of mine) {
        if (!live.has(e.id) && s[0] <= end && s[1] >= start) deleted.add(e.id);
      }
    }
  }
  return {
    changed: [...changed.keys()].sort(comparePy).map((id) => changed.get(id)!),
    deleted: [...deleted].sort(comparePy),
    notices,
  };
}
