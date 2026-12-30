import { ValidationError } from "./errors.js";
import { comparePy, isPlainObject, pyJsonDumps, pyRepr, pyStr } from "./internal/py.js";
import { jsonIso } from "./internal/time.js";

/**
 * Turn an SDK return value into JSON-ready data, with dates in "Z" ISO form.
 *
 * @param obj (unknown): the SDK return value.
 * @return (unknown): JSON-ready data.
 */
export function toJsonable(obj: unknown): unknown {
  if (obj === null || obj === undefined) return null;
  if (typeof obj === "number" && !Number.isFinite(obj)) return null;
  if (obj instanceof Date) return jsonIso(obj);
  if (typeof obj === "bigint") return Number.isSafeInteger(Number(obj)) ? Number(obj) : obj.toString();
  if (Array.isArray(obj)) return obj.map(toJsonable);
  if (isPlainObject(obj)) {
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = toJsonable(v);
    return out;
  }
  return obj;
}

/**
 * Pretty JSON for any SDK return value, as the CLI prints it.
 *
 * @param obj (unknown): the SDK return value.
 * @return (string): the JSON text.
 */
export function dumps(obj: unknown): string {
  return pyJsonDumps(toJsonable(obj), { sortKeys: true, indent: 2, ensureAscii: false, default: pyStr });
}

export const OUTPUTS = ["auto", "json", "text"] as const;
export const COLORS = ["auto", "always", "never"] as const;
const STYLES: Record<string, string> = {
  bold: "1",
  dim: "2",
  red: "31",
  green: "32",
  yellow: "33",
  cyan: "36",
  error: "1;31",
};
const STATUS_STYLES: Record<string, string> = {
  added: "green",
  created: "green",
  ready: "green",
  updated: "yellow",
  moved: "yellow",
  removed: "red",
  failed: "red",
  "not ready": "red",
};
const STATUSES = ["added", "updated", "moved", "removed", "failed", "unchanged"];
const CHANGES = ["created", "updated", "unchanged"];
const RECORDS = ["entities", "relations", "preferences", "decisions"];
const LOWEST = 10;

// biome-ignore lint/suspicious/noExplicitAny: the summaries read the untyped JSON result of every command.
type Json = Record<string, any>;

/** Resolve --output, else SELFGRAPH_OUTPUT, else auto, to json or text. */
export function outputMode(flag: string | undefined, env: string | undefined, tty: boolean): "json" | "text" {
  const mode = flag || env || "auto";
  if (!(OUTPUTS as readonly string[]).includes(mode)) {
    throw new ValidationError(`output must be one of ${OUTPUTS.join(", ")}, got ${pyRepr(mode)}`, {
      code: "invalid_setting",
      field: "output",
    });
  }
  return mode === "auto" ? (tty ? "text" : "json") : (mode as "json" | "text");
}

const LOG_LEVELS = ["debug", "info", "warning", "error"] as const;

/** Resolve SELFGRAPH_LOG_LEVEL (debug, info, warning, or error, in any case) to a level, null when unset. */
export function logLevel(env: string | undefined): (typeof LOG_LEVELS)[number] | null {
  if (!env) return null;
  const level = LOG_LEVELS.find((l) => l === env.toLowerCase());
  if (level === undefined) {
    throw new ValidationError(`log_level must be one of ${LOG_LEVELS.join(", ")}, got ${pyRepr(env)}`, {
      code: "invalid_setting",
      field: "log_level",
    });
  }
  return level;
}

/** Whether to color a stream: --color, else NO_COLOR, else FORCE_COLOR, else a terminal whose TERM is not dumb. */
export function colorOn(flag: string | undefined, env: Record<string, string | undefined>, tty: boolean): boolean {
  if (flag === "always" || flag === "never") return flag === "always";
  if (env.NO_COLOR) return false;
  if (env.FORCE_COLOR) return env.FORCE_COLOR !== "0";
  return tty && env.TERM !== "dumb";
}

/** Wrap text in an ANSI style when color is on. */
export function paint(text: string, style: string | undefined, color: boolean): string {
  return color && style ? `\x1b[${STYLES[style]}m${text}\x1b[0m` : text;
}

/** Count a noun, such as "1 hit" or "2 entities". */
export function count(n: number, noun: string): string {
  const plural = noun.endsWith("y") ? `${noun.slice(0, -1)}ies` : `${noun}s`;
  return `${n} ${n === 1 ? noun : plural}`;
}

/** List the nonzero counts in a fixed order, such as "2 added, 1 unchanged". */
function tally(counts: Record<string, number>, order: string[], color: boolean): string {
  return order
    .filter((k) => counts[k])
    .map((k) => `${counts[k]} ${paint(k, STATUS_STYLES[k], color)}`)
    .join(", ");
}

/** One line for an entity, a relation, or an evidence record, or null for anything else. */
function recordLine(item: unknown, color: boolean): string | null {
  if (isPlainObject(item) && "source_version" in item && "quote" in item && !("id" in item)) {
    const quote = item.quote === null ? "" : `  "${item.quote}"`;
    return `${paint(String(item.source_id ?? ""), "cyan", color)}  ${item.source_version ?? ""}${quote}`;
  }
  if (!isPlainObject(item) || typeof item.id !== "string" || !("type" in item)) return null;
  const r = item as Json;
  if ("from_entity" in r && "to_entity" in r) {
    const retired = (r.is_current ?? true) ? "" : `  ${paint("(retired)", "dim", color)}`;
    return `${paint(r.id, "cyan", color)}  ${r.from_entity} -[${r.type}]-> ${r.to_entity}${retired}`;
  }
  return "name" in r ? `${paint(r.id, "cyan", color)}  ${r.name}  (${r.type})` : null;
}

/** Render a search result: one line per hit with kind, id or source, score, and matched terms or linking name. */
function searchLines(data: Json, quiet: boolean, color: boolean): string[] {
  const hits: Json[] = data.hits;
  if (quiet) return hits.map((hit) => hit.id);
  const lines = hits.map((hit) => {
    const label = hit.passage ? hit.passage.source_id : hit.id;
    const parts = [paint(hit.kind.padEnd(7), "dim", color), paint(label, "cyan", color), (hit.score + 0).toFixed(3)];
    const why = hit.matched?.join(", ") || (hit.via ? `via ${hit.via.name}` : "");
    return (why ? [...parts, why] : parts).join("  ");
  });
  lines.push(count(hits.length, "hit"));
  return data.reason ? [...lines, `reason: ${data.reason}`] : lines;
}

/** The added, kept, and retired relation counts of a source or file, or null when it has no diff. */
function diffCounts(entry: Json): Record<string, number> | null {
  const diff = entry.source_diff;
  if (diff === null || diff === undefined) return null;
  return (
    entry.counts?.source_diff ?? { added: diff.added.length, kept: diff.kept.length, retired: diff.retired.length }
  );
}

/** The name a line gives a source, such as "b.md from a.md" for a moved one. */
export const movedName = (sourceId: string, movedFrom: string | null): string =>
  movedFrom ? `${sourceId} from ${movedFrom}` : sourceId;

/** One line for a changed source or file, such as "added a.md (2 added, 0 kept, 0 retired)". */
function changedText(status: string, name: string, counts: Record<string, number> | null, color: boolean): string {
  const tail = counts === null ? "" : ` (${counts.added} added, ${counts.kept} kept, ${counts.retired} retired)`;
  return `${paint(status, STATUS_STYLES[status], color)} ${name}${tail}`;
}

/** Render a sync result: one line per changed source and a total line. */
function syncLines(data: Json, quiet: boolean, color: boolean): string[] {
  const sources: Json[] = data.sources;
  const changed = sources.filter((s) => s.status !== "unchanged");
  if (quiet) return changed.map((s) => s.source_id);
  const statuses = Object.fromEntries(STATUSES.map((k) => [k, sources.filter((s) => s.status === k).length]));
  statuses.unchanged += data.counts?.unchanged ?? 0;
  const n = Object.values(statuses).reduce((a, b) => a + b, 0);
  const lines = changed.map((s) => changedText(s.status, movedName(s.source_id, s.moved_from), diffCounts(s), color));
  return [...lines, n ? `${count(n, "source")}: ${tally(statuses, STATUSES, color)}` : count(0, "source")];
}

/** Render a code index result: one line per changed file and a total line. */
function codeLines(data: Json, quiet: boolean, color: boolean): string[] {
  const changed = (data.files as Json[]).filter((f) => f.status !== "unchanged");
  if (quiet) return changed.map((f) => f.path);
  const totals = data.totals;
  const head = count(
    (Object.values(totals.files) as number[]).reduce((a, b) => a + b, 0),
    "file",
  );
  const counted = tally(totals.files, STATUSES, color);
  const reasons = (Object.entries(totals.skipped_by_reason) as [string, number][]).sort(
    ([a, x], [b, y]) => y - x || comparePy(a, b),
  );
  const because = reasons.map(([reason, n]) => `${n} ${reason}`).join(", ");
  const skipped = totals.skipped ? `, ${totals.skipped} skipped (${because})` : "";
  const made = `${count(totals.entities, "entity")}, ${count(totals.relations, "relation")}`;
  const lines = changed.map((f) => changedText(f.status, f.path, diffCounts(f), color));
  return [...lines, `${head}${counted ? `: ${counted}` : ""}${skipped}; ${made}`];
}

/** Render a readiness report: ready or not and why, the counts, and one line per lint issue. */
function readinessLines(data: Json, quiet: boolean, color: boolean): string[] {
  const where = `namespace ${data.namespace} on ${data.store}`;
  const counts = data.counts ?? {};
  const nouns: [string, string][] = [
    ["entities", "entity"],
    ["relations", "relation"],
  ];
  const held = nouns.filter(([k]) => k in counts).map(([k, noun]) => count(counts[k], noun));
  let head: string;
  if (data.ready) head = `${paint("ready", "green", color)}: ${[where, ...held].join(", ")}`;
  else if (!data.reachable) head = `${paint("not ready", "red", color)}: the store is unreachable: ${data.error}`;
  else head = `${paint("not ready", "red", color)}: ${where} holds no entities`;
  if (quiet) return [head];
  return [head, ...((data.lint ?? []) as Json[]).map((issue) => `lint ${issue.code}: ${issue.count}`)];
}

/** The suffix that says a read was cut short, or "" for a complete one. */
const cut = (data: Json): string => (data.truncated ? ", truncated" : "");

/** Render a neighbors result: one line per entity with its distance, then the count and whether it was cut. */
function neighborsLines(data: Json, quiet: boolean, color: boolean): string[] {
  const found: Json[] = data.neighbors;
  if (quiet) return found.map((n) => n.entity.id);
  const lines = found.map((n) => `${n.distance}  ${recordLine(n.entity, color)}`);
  return [...lines, count(found.length, "entity") + cut(data)];
}

/** Render a path result: the start, then one line per hop with the relation it follows, then the hop count. */
function pathLines(data: Json, quiet: boolean, color: boolean): string[] {
  const steps: Json[] = data.steps;
  if (!data.found) return quiet ? [] : [`no path from ${data.start.id} to ${data.end.id}${cut(data)}`];
  if (quiet) return [data.start.id, ...steps.map((step) => step.entity.id)];
  const lines = [recordLine(data.start, color) ?? data.start.id];
  for (const step of steps) {
    const kind = step.relation.type;
    const arrow = step.direction === "out" ? `-[${kind}]->` : `<-[${kind}]-`;
    lines.push(`  ${arrow} ${recordLine(step.entity, color)}`);
  }
  return [...lines, count(steps.length, "hop") + cut(data)];
}

/** Render a retrieve result: its context text, then how many entities and relations it holds. */
function retrievedLines(data: Json, quiet: boolean): string[] {
  const held = data.subgraph;
  const entities: Json[] = held.entities ?? [];
  const relations: Json[] = held.relations ?? [];
  if (quiet) return [...entities, ...relations].map((item) => item.id);
  const counts = `${count(entities.length, "entity")}, ${count(relations.length, "relation")}${cut(data)}`;
  return data.context ? [data.context, counts] : [counts];
}

/** Render a namespace listing: one line per namespace with its counts, marking the active one. */
function namespaceLines(data: Json, quiet: boolean, color: boolean): string[] {
  const listed: Json[] = data.namespaces;
  if (quiet) return listed.map((n) => n.namespace);
  const lines = listed.map((n) => {
    const active = n.namespace === data.active ? `  ${paint("(active)", "green", color)}` : "";
    const counts = `${count(n.entities, "entity")}, ${count(n.relations, "relation")}`;
    return `${paint(n.namespace, "cyan", color)}  ${counts}${active}`;
  });
  return lines.length ? lines : [`no namespace holds data; active: ${data.active}`];
}

/** Render a neighbors, path, retrieve, or namespaces result, else undefined. */
function readLines(d: Json, quiet: boolean, color: boolean): string[] | undefined {
  if ("neighbors" in d && "truncated" in d) return neighborsLines(d, quiet, color);
  if ("steps" in d && "found" in d) return pathLines(d, quiet, color);
  if ("context" in d && "subgraph" in d) return retrievedLines(d, quiet);
  if ("namespaces" in d && "active" in d) return namespaceLines(d, quiet, color);
  return undefined;
}

/** Count the records created, updated, and left unchanged, from their timestamps when a merge set no outcome. */
function changes(items: Json[], at: string): Record<string, number> {
  const counts: Record<string, number> = { created: 0, updated: 0, unchanged: 0 };
  for (const item of items) {
    const fresh = item.created_at === at;
    const edited = fresh || item.updated_at === at;
    const stamped = fresh && (item.revision ?? 1) === 1 ? "created" : edited ? "updated" : "unchanged";
    counts[item.outcome ?? stamped]! += 1;
  }
  return counts;
}

/** Render an insert result: the source, and how many records it created, updated, and left unchanged. */
function insertLines(data: Json, quiet: boolean, color: boolean): string[] {
  if (quiet) return RECORDS.flatMap((key) => ((data[key] ?? []) as Json[]).map((item) => item.id));
  const lines = data.source_id ? [`source ${data.source_id} (${data.source_version})`] : [];
  for (const key of RECORDS) {
    const items: Json[] = data[key] ?? [];
    if (items.length || key === "entities" || key === "relations") {
      lines.push(`${key}: ${tally(changes(items, data.created_at), CHANGES, color) || "none"}`);
    }
  }
  if (data.held?.length) lines.push(`held: ${count(data.held.length, "fact")} whose quote failed the check`);
  const retired: unknown[] = data.source_diff?.retired ?? [];
  return retired.length ? [...lines, `retired: ${count(retired.length, "relation")}`] : lines;
}

/** One entity or relation of a maintenance plan: its id, then its name and type or its endpoints and type. */
function planItem(id: string, detail: Json | undefined, color: boolean): string {
  if (detail === undefined) return paint(id, "cyan", color);
  if ("from_entity" in detail) {
    return `${paint(id, "cyan", color)}  ${detail.from_entity} -[${detail.type}]-> ${detail.to_entity}`;
  }
  return `${paint(id, "cyan", color)}  ${detail.name}  (${detail.type})`;
}

/** Render a decay result: the counts scored and written, then the lowest scored entities and relations. */
function decayLines(data: Json, quiet: boolean, color: boolean): string[] {
  const entities: Record<string, number> = data.entities;
  const relations: Record<string, number> = data.relations;
  let head = `decay as of ${data.now}, half life ${data.half_life_days} days: `;
  head += `${count(Object.keys(entities).length, "entity")}, ${count(Object.keys(relations).length, "relation")} scored`;
  if (!data.dry_run) {
    head += `, ${data.updated_entities} entity and ${data.updated_relations} relation scores written`;
  }
  const lines = [head];
  if (quiet) return lines;
  for (const [key, noun] of [
    ["entities", "entity"],
    ["relations", "relation"],
  ]) {
    const scores: Record<string, number> = data[key!];
    const details: Record<string, Json> = data[`${noun}_details`] ?? {};
    const lowest = Object.keys(scores)
      .sort((a, b) => scores[a]! - scores[b]! || comparePy(a, b))
      .slice(0, LOWEST);
    if (lowest.length) lines.push(`lowest ${key}:`);
    for (const i of lowest) lines.push(`  ${(scores[i]! + 0).toFixed(3)}  ${planItem(i, details[i], color)}`);
  }
  return lines;
}

/** Render a prune result: what it removes or would remove and why, then what it keeps and trims. */
function pruneLines(data: Json, quiet: boolean, color: boolean): string[] {
  const entities: string[] = data.entity_ids;
  const relations: string[] = data.relation_ids;
  if (quiet) return [...entities, ...relations];
  const verb = data.dry_run ? "would remove" : "removed";
  const lines = [`prune ${verb} ${count(entities.length, "entity")}, ${count(relations.length, "relation")}`];
  for (const [key, ids] of [
    ["entity_details", entities],
    ["relation_details", relations],
  ] as const) {
    const details: Record<string, Json> = data[key] ?? {};
    for (const i of ids) {
      const matched: string[] | undefined = details[i]?.matched;
      const tail = matched?.length ? `  [${matched.join(", ")}]` : "";
      lines.push(`- ${planItem(i, details[i], color)}${tail}`);
    }
  }
  const kept: Array<[number, string, string]> = [
    [data.certified.length, "certified relation", "kept"],
    [data.decision_steps.length, "decision step relation", "kept"],
    [data.merge_ids.length, "merge record", "lost"],
    [Object.keys(data.retired_versions).length, "relation", "trimmed"],
  ];
  for (const [n, noun, done] of kept) if (n) lines.push(`${count(n, noun)} ${done}`);
  return data.note ? [...lines, `note: ${data.note}`] : lines;
}

/** Render an entity, a relation, a list or page of them, one line each, else null; quiet lists any result's ids. */
function recordLines(data: unknown, quiet: boolean, color: boolean): string[] | null {
  const keys = isPlainObject(data) ? Object.keys(data).sort() : [];
  const paged = keys.length === 2 && keys[0] === "items" && keys[1] === "next_cursor";
  const items = (paged ? (data as Json).items : Array.isArray(data) ? data : [data]) as Json[];
  if (quiet) return items.filter((item) => isPlainObject(item) && typeof item.id === "string").map((item) => item.id);
  const lines = items.map((item) => recordLine(item, color));
  if (lines.some((line) => line === null) || (!paged && !lines.length)) return null;
  const rows = lines.length ? (lines as string[]) : [count(0, "item")];
  const cursor = paged ? (data as Json).next_cursor : null;
  return cursor ? [...rows, `next cursor: ${cursor}`] : rows;
}

/** Render a doctor report: one line per check with its fix below; quiet lists only the checks that failed. */
function doctorLines(data: Json, quiet: boolean, color: boolean): string[] {
  const styles: Record<string, string> = { ok: "green", warn: "yellow", fail: "red" };
  return (data.checks as Json[])
    .filter((row) => !quiet || row.status === "fail")
    .flatMap((row) => [
      `${paint(row.status.padEnd(4), styles[row.status], color)}  ${row.name}: ${row.detail}`,
      ...(row.fix ? [`      fix: ${row.fix}`] : []),
    ]);
}

/** Render a maintenance decay or prune result, else undefined. */
function maintenanceLines(d: Json, quiet: boolean, color: boolean): string[] | undefined {
  if ("half_life_days" in d && isPlainObject(d.entities)) return decayLines(d, quiet, color);
  if ("entity_ids" in d && "retired_versions" in d) return pruneLines(d, quiet, color);
  return undefined;
}

/** Render a command's JSON result as a short text summary, or null when the result has no summary. */
export function summary(
  data: unknown,
  { verbose = 0, quiet = false, color = false }: { verbose?: number; quiet?: boolean; color?: boolean } = {},
): string | null {
  const d = (isPlainObject(data) ? data : {}) as Json;
  const has = (...keys: string[]) => isPlainObject(data) && keys.every((k) => k in d);
  let lines: string[] | null;
  const logged =
    Array.isArray(d.sources) || has("files", "totals") || (has("source_version") && Array.isArray(d.entities));
  if (has("hits", "query")) lines = searchLines(d, quiet, color);
  else if (Array.isArray(d.sources)) lines = syncLines(d, quiet, color);
  else if (has("files", "totals")) lines = codeLines(d, quiet, color);
  else if (has("ready", "reachable")) lines = readinessLines(d, quiet, color);
  else if (has("ok", "checks") && Object.keys(d).length === 2) lines = doctorLines(d, quiet, color);
  else if (has("source_version") && Array.isArray(d.entities)) lines = insertLines(d, quiet, color);
  else lines = maintenanceLines(d, quiet, color) ?? readLines(d, quiet, color) ?? recordLines(data, quiet, color);
  if (lines === null) return null;
  if (verbose && !quiet && isPlainObject(data)) {
    for (const w of (logged ? [] : (d.warnings ?? [])) as Json[])
      lines.push(`${paint("warning", "yellow", color)}: ${w.code}: ${w.message}`);
    const tiers: Record<string, string> = d.tiers ?? {};
    const names = Object.keys(tiers).sort(comparePy);
    if (names.length) lines.push(`tiers: ${names.map((k) => `${k}=${tiers[k]}`).join(", ")}`);
  }
  return lines.join("\n");
}
