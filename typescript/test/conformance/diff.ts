import { diffTimeline, type SelfGraph } from "../../src/index.js";
import { epochMicros } from "../../src/internal/time.js";
import { encodeCursor } from "../../src/resources/common.js";

/**
 * Page the fixture's diff three changes at a time, whole and for one entity, and reject foreign cursors.
 *
 * @param graph (SelfGraph): the shared graph.
 * @param errorOf ((call: () => Promise<unknown>) => Promise<object | string>): the wire fields of a failing call.
 * @return (unknown): each page's changes and next cursor, and the errors for foreign and malformed cursors.
 */
export async function diffPages(
  graph: SelfGraph,
  errorOf: (call: () => Promise<unknown>) => Promise<object | string>,
): Promise<unknown> {
  const out: Record<string, unknown> = {};
  for (const entity of [null, "person:jane-doe"]) {
    const pages: unknown[] = [];
    let cursor: string | null = null;
    while (!pages.length || cursor !== null) {
      const d = await graph.diff("1900-01-01", cursor ? null : "2100-01-01", { entity, cursor, limit: 3 });
      const events = diffTimeline(d).map((e) => [
        e.change,
        e.record.id,
        "revision" in e.record ? e.record.revision : null,
      ]);
      cursor = d.next_cursor;
      const position = cursor === null ? null : JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
      pages.push([events, position && [...position.slice(0, 3), ...position.slice(4)]]);
    }
    out[entity ?? "all"] = pages;
  }
  const window = ["1900-01-01T00:00:00+00:00", "2100-01-01T00:00:00+00:00", null, "2000-01-01T00:00:00+00:00"];
  const first = encodeCursor(JSON.stringify([...window, "entity_created", "x:y", 0]));
  out.errors = [
    await errorOf(() => graph.diff("1900-01-01", null, { entity: "person:jane-doe", cursor: first })),
    await errorOf(() => graph.diff("1900-01-01", "2099-01-01", { cursor: first })),
    await errorOf(() => graph.diff("1900-01-01", null, { cursor: first.slice(0, -4) })),
    await errorOf(() => graph.diff("1900-01-01", null, { cursor: first, limit: 0 })),
  ];
  const resumed = await graph.diff("1900-01-01", null, { cursor: first, limit: 3 });
  out.resumed = diffTimeline(resumed).map((e) => [e.change, e.record.id]);
  return out;
}

/**
 * Compare five boundary windows over the fixture's stored changes.
 *
 * @param graph (SelfGraph): the shared graph.
 * @return (unknown): compact diff outputs for exact cross-SDK comparison.
 */
export async function diffWindows(graph: SelfGraph): Promise<unknown> {
  const all = await graph.diff("1900-01-01", "2100-01-01");
  const stamps = [
    ...[...all.relations_added, ...all.relations_revised, ...all.relations_retired].flatMap((r) => [
      r.created_at,
      r.invalidated_known_at,
    ]),
    ...[...all.relations_certified, ...all.relations_uncertified].flatMap((r) =>
      r.certifications.flatMap((c) => [c.at, c.until]),
    ),
    ...[...all.preferences_added, ...all.preferences_revised].map((p) => p.created_at),
    ...all.preferences_retired.map((p) => p.invalidated_known_at),
    ...[...all.decisions_created, ...all.decisions_updated].flatMap((t) => [t.created_at, t.updated_at]),
    ...[...all.entities_merged, ...all.entities_unmerged].flatMap((m) => [m.created_at, m.reverted_at]),
    ...all.source_versions_added.map((v) => v.created_at),
  ];
  const times = [
    ...new Map(stamps.filter((at): at is Date => at !== null).map((at) => [epochMicros(at), at])).values(),
  ].sort((a, b) => epochMicros(a) - epochMicros(b));
  if (!times.length) return [];
  const first = times[0];
  const middle = times[Math.floor(times.length / 2)];
  const last = times[times.length - 1];
  const windows: Array<[Date | string, Date | string]> = [
    ["1900-01-01", first],
    [first, first],
    [first, middle],
    [middle, last],
    [last, "2100-01-01"],
  ];
  const out = [];
  for (const [since, until] of windows) {
    const d = await graph.diff(since, until);
    out.push({
      since: d.since,
      until: d.until,
      added: d.relations_added.map((r) => [r.id, r.revision]),
      revised: d.relations_revised.map((r) => [r.id, r.revision]),
      retired: d.relations_retired.map((r) => [r.id, r.revision, r.invalidated_by]),
      entities: d.entities_created.map((e) => e.id),
      certified: d.relations_certified.map((r) => [r.id, r.revision]),
      uncertified: d.relations_uncertified.map((r) => [r.id, r.revision]),
      preferences_added: d.preferences_added.map((p) => [p.id, p.revision]),
      preferences_revised: d.preferences_revised.map((p) => [p.id, p.revision]),
      preferences_retired: d.preferences_retired.map((p) => [p.id, p.revision, p.invalidated_by]),
      decisions_created: d.decisions_created.map((t) => t.id),
      decisions_updated: d.decisions_updated.map((t) => t.id),
      merged: d.entities_merged.map((m) => m.id),
      unmerged: d.entities_unmerged.map((m) => m.id),
      sources: d.source_versions_added.map((v) => [v.source_id, v.id]),
      limitations: d.limitations,
      limitation_codes: d.limitation_codes,
      changes: [...d.relations_revised, ...d.preferences_revised].map((r) => [
        r.id,
        r.revision,
        r.changes && Object.entries(r.changes).map(([k, c]) => [k, c.old, c.new]),
      ]),
      updated: d.entities_updated.map((u) => [u.id, Object.entries(u.changes).map(([k, c]) => [k, c.old, c.new])]),
      reasons: [...d.relations_retired, ...d.preferences_retired].map((r) => [r.id, r.invalidated_reason]),
    });
  }
  return out;
}
