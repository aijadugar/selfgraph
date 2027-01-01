import { type Chunk, type Chunking, chunkBy, loadTokenizer } from "./chunking.js";
import * as ids from "./ids.js";
import { casefold } from "./internal/casefold.js";
import { dumps, loadsStored } from "./internal/json.js";
import { comparePy, cpLen, deepEqual, PY_WS_CLASS, pyJsonDumps, pyRepr, pyStr, pyStrip, utf8 } from "./internal/py.js";
import { epochMicros, fromIso, now, toIso } from "./internal/time.js";
import { childEdgeId, L_CHUNK, L_EVIDENCE, L_SOURCE, L_SOURCE_VERSION, R_HAS_CHUNK, R_HAS_VERSION } from "./labels.js";
import { evidenceAt } from "./maintenance.js";
import {
  type Evidence,
  type InsertWarning,
  insertWarning,
  type JsonObject,
  type ParsedEvidenceInput,
  type ParsedExtraction,
  type QuoteAlignment,
  type QuoteCheck,
  type QuoteDrift,
} from "./models.js";
import * as ops from "./ops.js";
import { dumps as resultDumps, toJsonable } from "./output.js";
import type { GraphPrimitives, NodeRow, Props } from "./protocols.js";
import { evidenceOf } from "./serde.js";
import { isUnstorable } from "./validate.js";

/**
 * Serialize an insert's event_time and metadata the way a new source version stores them.
 *
 * @param metadata (JsonObject | null): the insert's metadata.
 * @param eventTime (Date | null | undefined): the insert's event time.
 * @return ({ event_time: string | null; metadata_json: string }): the version's event_time and metadata_json properties.
 */
export function versionFields(
  metadata: JsonObject | null,
  eventTime: Date | null | undefined,
): { event_time: string | null; metadata_json: string } {
  return {
    event_time: toIso(eventTime),
    metadata_json: pyJsonDumps(metadata ?? {}, { sortKeys: true, default: pyStr }),
  };
}

/**
 * The version id of an insert: the one of its text, or for insert.facts, which has none, one from its facts.
 *
 * Facts that replace the source get the id of their content, whatever order they come in, so other facts are another version as another text is. Facts added to it share one version, or get one of their own once that was replaced, as evidence of a replaced version does not count.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string): the source id.
 * @param text (string | null): the source text, or null for insert.facts.
 * @param sizes ([number, number] | null): the chunk size and overlap from chunkSizes, or null for the defaults.
 * @param facts (ParsedExtraction): the facts as given.
 * @param replaceSource (boolean): the insert is the new content of the source.
 * @return (string): the version id, the same in both SDKs.
 */
export async function insertVersion(
  runner: GraphPrimitives,
  ns: string,
  sourceId: string,
  text: string | null,
  sizes: [number, number] | null,
  facts: ParsedExtraction,
  replaceSource: boolean,
): Promise<string> {
  if (text !== null) return ids.textVersionId(sourceId, text, sizes);
  const empty = (v: unknown) => v === null || (typeof v === "object" && Object.keys(v).length === 0);
  const texts = (items: readonly object[]) =>
    items
      .map((item) => Object.entries(toJsonable(item) as JsonObject).filter(([, v]) => !empty(v)))
      .map((fields) => resultDumps(Object.fromEntries(fields)))
      .sort(comparePy);
  const { entities, relations, preferences, decisions } = facts;
  const rows = [entities, relations, preferences, decisions].map(texts);
  const digest = ids.contentHash(
    utf8(resultDumps({ entities: rows[0], relations: rows[1], preferences: rows[2], decisions: rows[3] })),
  );
  if (replaceSource) return ids.sourceVersionId(sourceId, digest);
  let version = ids.textVersionId(sourceId, "");
  for (let count = 0; (await runner.getNode(ns, L_SOURCE_VERSION, version))?.replaced_by; count++)
    version = ids.sourceVersionId(sourceId, ids.contentHash(utf8(`${digest}:${count}`)));
  return version;
}

/**
 * Write the source, content-addressed version, and chunks, leaving the version unlinked until linkVersion.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param args ({ source_id: string; parsed_text: string | null; media_type: string; metadata: JsonObject | null; created_at: Date; event_time?: Date | null; chunking?: Chunking; incomplete?: boolean; sizes?: [number, number] | null; version?: string | null; unfinished?: boolean; waits?: boolean; code_index?: boolean }): the source id, parsed text, or null for insert.facts, media type, metadata, insert timestamp (content stored before keeps every field of its first insert), the time the content took effect, "markdown" chunking to split on headings and store each chunk's section, whether a chunk failed extraction, which marks the version incomplete until linkVersion, the chunk size and overlap from chunkSizes, or null for the defaults, the version id from insertVersion, or null for the one of the text, whether to mark the version unfinished until linkVersion, so code.index resumes a stopped write, whether the text is saved without its facts, which marks the version waiting for them, and whether code.index writes the version, which is marked its own unless another insert wrote it too; any other insert takes that mark off until the version is replaced or retired, so the index never replaces or retires what it stored.
 * @return ([string, Evidence[], Props]): the source version id, the base evidence, and the version row as written.
 */
export async function recordSource(
  runner: GraphPrimitives,
  ns: string,
  args: {
    source_id: string;
    parsed_text: string | null;
    media_type: string;
    metadata: JsonObject | null;
    created_at: Date;
    event_time?: Date | null;
    chunking?: Chunking;
    incomplete?: boolean;
    sizes?: [number, number] | null;
    version?: string | null;
    unfinished?: boolean;
    waits?: boolean;
    code_index?: boolean;
  },
): Promise<[string, Evidence[], Props]> {
  const sourceId = args.source_id;
  ids.requireIdSize("source", sourceId);
  const text = args.parsed_text ?? "";
  const sv = args.version ?? ids.textVersionId(sourceId, text, args.sizes ?? null);
  const sourceNode = ids.sourceNodeId(sourceId);

  await runner.upsertNode(ns, L_SOURCE, sourceNode, { id: sourceNode, ns, source_id: sourceId });
  const { chunking = "tokens", sizes = null } = args;
  await loadTokenizer();
  const split = chunkBy(text, chunking, sizes);
  let stored = await runner.getNode(ns, L_SOURCE_VERSION, sv);
  const shared = stored?.code_index === false && (stored.replaced_by ?? null) === null;
  const marks = {
    ...(args.incomplete && { incomplete: true }),
    ...(args.unfinished && { unfinished: true }),
    ...(args.code_index && !shared && { code_index: true }),
  };
  if (stored?.code_index && !args.code_index) {
    stored = { ...stored, code_index: false };
    await runner.upsertNode(ns, L_SOURCE_VERSION, sv, stored);
  }
  const waiting = args.waits
    ? waitingFields(text, split, chunking, sizes, args.created_at, ops.failedInPart(stored))
    : {};
  if (stored === null) {
    stored = {
      id: sv,
      ns,
      source_id: sourceId,
      media_type: args.media_type,
      created_at: toIso(args.created_at),
      ...versionFields(args.metadata, args.event_time),
      ...marks,
      ...waiting,
    };
    await runner.upsertNode(ns, L_SOURCE_VERSION, sv, stored);
  } else if (args.waits) {
    stored = { ...stored, ...waiting, extraction_fingerprint: null };
    await runner.upsertNode(ns, L_SOURCE_VERSION, sv, stored);
  } else if (Object.keys(marks).some((mark) => !stored?.[mark])) {
    stored = { ...stored, ...marks };
    await runner.upsertNode(ns, L_SOURCE_VERSION, sv, stored);
  }

  const chunks: NodeRow[] = split.map((chunk) => {
    const cid = ids.chunkId(sv, chunk.index);
    return [
      cid,
      {
        id: cid,
        ns,
        index: chunk.index,
        text: chunk.text,
        start_offset: chunk.start_offset,
        end_offset: chunk.end_offset,
        ...(chunk.section === undefined ? {} : { section: chunk.section }),
      },
    ];
  });
  await writeChunks(runner, ns, sv, chunks);

  return [sv, [evidenceOf({ source_id: sourceId, source_version: sv, chunk_id: null })], stored];
}

/**
 * Write the chunks of a source version and link them to it.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param version (string): the source version id.
 * @param chunks (NodeRow[]): the chunk ids and properties.
 */
async function writeChunks(runner: GraphPrimitives, ns: string, version: string, chunks: NodeRow[]): Promise<void> {
  await runner.upsertNodes(ns, L_CHUNK, chunks);
  await runner.createEdges(
    ns,
    L_SOURCE_VERSION,
    L_CHUNK,
    chunks.map(([cid]) => [R_HAS_CHUNK, version, cid, { ns, id: childEdgeId(R_HAS_CHUNK, cid), revision: 1 }]),
  );
}

/**
 * Describe a text saved without its facts, with what a later build needs beyond the passages.
 *
 * @param text (string): the text as stored.
 * @param chunks (Chunk[]): its passages, in order.
 * @param chunking (Chunking): how it was split.
 * @param sizes ([number, number] | null): the chunk size and overlap, or null for the defaults.
 * @param since (Date): when it was saved.
 * @param partial (boolean): the version holds the facts of an extraction that failed in part.
 * @return (object): the version properties.
 */
function waitingFields(
  text: string,
  chunks: Chunk[],
  chunking: Chunking,
  sizes: [number, number] | null,
  since: Date,
  partial: boolean,
): { incomplete: true; facts_state: string; facts_since: string | null; facts_json: string } {
  const points = [...text];
  const gaps: [number, string][] = [];
  let end = 0;
  for (const [start, stop] of [
    ...chunks.map((c) => [c.start_offset, c.end_offset] as const),
    [points.length, points.length] as const,
  ]) {
    if (start > end) gaps.push([end, points.slice(end, start).join("")]);
    end = Math.max(end, stop);
  }
  const settings = pyJsonDumps({ chunking, gaps, sizes, ...(partial && { partial }) }, { sortKeys: true });
  return { incomplete: true, facts_state: "waiting", facts_since: toIso(since), facts_json: settings };
}

/**
 * Read the event_time and metadata that the last insert of a stored source version gave.
 *
 * @param stored (Props | null): the source version node, or null when it is not stored.
 * @return ({ event_time: string | null; metadata_json: string | null }): the fields as versionFields writes them.
 */
export function appliedFields(stored: Props | null): { event_time: string | null; metadata_json: string | null } {
  const from = stored?.applied_json ? JSON.parse(stored.applied_json as string) : stored;
  return { event_time: from?.event_time ?? null, metadata_json: from?.metadata_json ?? null };
}

/**
 * Stamp and link a recorded version to its source as the insert's last writes, so a failed insert is retried.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string): the stable id of the source.
 * @param version (string): the source version id recordSource returned.
 * @param fingerprint (string | null): the extraction settings that produced the facts, stored on the version when set.
 * @param incomplete (boolean): a chunk failed extraction; false clears the incomplete mark a failed chunk left.
 * @param fields (object | null): the insert's versionFields, stored apart from the version's own when they differ from the last applied ones, so the same insert is seen as unchanged next time.
 * @param waits (boolean): the text was saved without its facts, so the waiting mark stays.
 * @param recorded (Props | null): the row recordSource wrote, for a held group that cannot read it.
 */
export async function linkVersion(
  runner: GraphPrimitives,
  ns: string,
  sourceId: string,
  version: string,
  fingerprint: string | null = null,
  incomplete = false,
  fields: ReturnType<typeof versionFields> | null = null,
  waits = false,
  recorded: Props | null = null,
): Promise<void> {
  const stored = (await runner.getNode(ns, L_SOURCE_VERSION, version)) ?? recorded;
  let changes: Props = {
    ...(fingerprint === null || stored?.extraction_fingerprint === fingerprint
      ? {}
      : { extraction_fingerprint: fingerprint }),
    ...(stored?.incomplete && !incomplete && !waits ? { incomplete: null } : {}),
    ...(stored?.unfinished && !waits ? { unfinished: null } : {}),
    ...(fields === null || deepEqual(fields, appliedFields(stored))
      ? {}
      : { applied_json: pyJsonDumps(fields, { sortKeys: true }) }),
  };
  if (stored !== null && (stored.facts_state ?? null) !== null && !waits) {
    if (incomplete) changes = { ...changes, facts_state: "failed" };
    else {
      await ops.clearMarks(runner, ns, [{ ...stored, ...changes }]);
      changes = {};
    }
  }
  if (stored !== null && Object.keys(changes).length) {
    await runner.upsertNode(ns, L_SOURCE_VERSION, version, { ...stored, ...changes });
  }
  const props = { ns, id: childEdgeId(R_HAS_VERSION, version), revision: 1 };
  await runner.createEdges(ns, L_SOURCE, L_SOURCE_VERSION, [
    [R_HAS_VERSION, ids.sourceNodeId(sourceId), version, props],
  ]);
}

type Replacement = { at: string; by: string; known_at: string; until: string | null; valid_until?: string };

const replacements = (row: Props | null): Replacement[] =>
  row === null ? [] : [...loadsStored<Replacement[]>(row, "replacements_json", [], "array")];

/**
 * Read every version node of some sources, linked or not.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceIds (readonly string[]): the source ids.
 * @return (Map<string, Props[]>): the version rows of each source that has any.
 */
async function versionsBySource(
  runner: GraphPrimitives,
  ns: string,
  sourceIds: readonly string[],
): Promise<Map<string, Props[]>> {
  const found = new Map<string, Props[]>();
  for (const row of await ops.nodesWhere(runner, ns, L_SOURCE_VERSION, "source_id", sourceIds)) {
    const sourceId = row.source_id as string;
    found.set(sourceId, [...(found.get(sourceId) ?? []), row]);
  }
  return found;
}

/**
 * Whether a source's only unreplaced version can move to a source that has none, or whose move stopped just before the
 * old version was marked replaced: the new version was last held back by the old one, which has no replacement by it
 * from that time.
 *
 * @param old (readonly Props[]): the version rows of the source the text moves from.
 * @param next (readonly Props[]): the version rows of the source it moves to.
 * @param source (string): the version id of the text under the old source.
 * @param target (string): the version id of the text under the new source.
 * @return (boolean): true when the move can start or finish.
 */
function canMove(old: readonly Props[], next: readonly Props[], source: string, target: string): boolean {
  const held = ops.unreplaced(old);
  if (held.length !== 1 || held[0] !== source) return false;
  const live = ops.unreplaced(next);
  if (live.length !== 1 || live[0] !== target) return !live.length;
  const last = replacements(next.find((r) => r.id === target)!).at(-1);
  if (last?.by !== source) return false;
  return replacements(old.find((r) => r.id === source)!).every((r) => r.by !== target || r.known_at !== last.until);
}

/**
 * Match each new source to the one gone source that held its text, when no other source has that text.
 *
 * A gone source with evidence recorded by hand does not match, since that evidence has no version to move with. Nor does
 * a new one that held the text before with other facts or passages, which the move would make current again.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param digests (ReadonlyMap<string, string>): each given source id with its textDigest.
 * @param unread (readonly string[]): the source ids still there whose text was not given.
 * @param gone (readonly string[]): the source ids that are gone.
 * @param fresh ((sourceId: string, version: Props) => boolean): whether a stored version has this run's extraction settings, and the event time and metadata given for the new source id.
 * @return (Map<string, string>): each moved source's new id with its old one.
 */
export async function findMoves(
  runner: GraphPrimitives,
  ns: string,
  digests: ReadonlyMap<string, string>,
  unread: readonly string[],
  gone: readonly string[],
  fresh: (sourceId: string, version: Props) => boolean,
): Promise<Map<string, string>> {
  const moves = new Map<string, string>();
  const old = await versionsBySource(runner, ns, gone);
  const held = [...old].flatMap(([sourceId, rows]) => {
    const live = new Set(ops.unreplaced(rows));
    return live.size ? [[sourceId, live] as const] : [];
  });
  if (!held.length) return moves;
  const next = await versionsBySource(runner, ns, [...digests.keys()]);
  const given = new Map<string, number>();
  for (const digest of digests.values()) given.set(digest, (given.get(digest) ?? 0) + 1);
  for (const [sourceId, digest] of digests) {
    const rows = next.get(sourceId) ?? [];
    if (given.get(digest)! > 1 || rows.some((r) => !r.replaced_by && !r.replacements_json)) continue;
    const found = held.filter(([s, live]) => live.has(ids.sourceVersionId(s, digest))).map(([s]) => s);
    if (found.length !== 1) continue;
    const from = found[0]!;
    const source = ids.sourceVersionId(from, digest);
    const stored = old.get(from)!;
    if (
      fresh(sourceId, stored.find((r) => r.id === source)!) &&
      canMove(stored, rows, source, ids.sourceVersionId(sourceId, digest))
    ) {
      moves.set(sourceId, from);
    }
  }
  const copies = new Map<string, string>();
  for (const moved of moves.keys()) {
    for (const s of unread) copies.set(ids.sourceVersionId(s, digests.get(moved)!), moved);
  }
  for (const [version, row] of await ops.nodesById(runner, ns, L_SOURCE_VERSION, [...copies.keys()])) {
    if (row.replaced_by == null) moves.delete(copies.get(version)!);
  }
  const manual = [...moves.values()].map((sourceId) => `${sourceId}:manual`);
  const rows = await ops.nodesWhere(runner, ns, L_EVIDENCE, "source_version", manual);
  const byHand = new Set(rows.map((r) => r.source_id));
  const out = new Map<string, string>();
  for (const [moved, from] of moves) {
    if (byHand.has(from)) continue;
    const [source, target] = [from, moved].map((s) => ids.sourceVersionId(s, digests.get(moved)!)) as [string, string];
    const row = next.get(moved)?.find((r) => r.id === target) ?? null;
    if (!(await holdsMore(runner, ns, from, source, row))) out.set(moved, from);
  }
  return out;
}

/**
 * Read the evidence rows of one version of a source.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string): the source id.
 * @param version (string): the version id.
 * @return (Props[]): the rows, ordered by id.
 */
async function versionEvidence(
  runner: GraphPrimitives,
  ns: string,
  sourceId: string,
  version: string,
): Promise<Props[]> {
  const equals = { source_id: sourceId, source_version: version };
  return ops.scan(ops.nodeListing(runner, ns, L_EVIDENCE, { equals }));
}

/**
 * Read the passages of one source version.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param version (string): the version id.
 * @return (Map<number, Props>): each passage's properties without its id, by index.
 */
async function versionChunks(runner: GraphPrimitives, ns: string, version: string): Promise<Map<number, Props>> {
  const filter = { from_label: L_SOURCE_VERSION, to_label: L_CHUNK, type: R_HAS_CHUNK };
  const linked = (await ops.edgesAt(runner, ns, filter, "from_in", [version])).map((e) => e.to_id);
  const rows = await ops.nodesById(runner, ns, L_CHUNK, linked);
  return new Map([...rows.values()].map(({ id: _, ...row }) => [Number(row.index), row]));
}

/**
 * Whether a retired version of the text under the new source has evidence or passages the moved one does not.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param old (string): the source id that is gone.
 * @param version (string): its version id.
 * @param target (Props | null): the version stored under the new source id, or null.
 * @return (boolean): false too when the target is current or holds what a stopped run of this move copied.
 */
async function holdsMore(
  runner: GraphPrimitives,
  ns: string,
  old: string,
  version: string,
  target: Props | null,
): Promise<boolean> {
  if (!target?.replaced_by || target.replaced_by === version) return false;
  const [next, id] = [target.source_id as string, target.id as string];
  const copies = new Map(copiesOf(await versionEvidence(runner, ns, old, version), next, id));
  for (const row of await versionEvidence(runner, ns, next, id)) {
    const copy = copies.get(row.id as string);
    if (copy === undefined || (row.values_json ?? null) !== (copy.values_json ?? null)) return true;
  }
  const chunks = await versionChunks(runner, ns, version);
  return [...(await versionChunks(runner, ns, id))].some(([index, chunk]) => !deepEqual(chunks.get(index), chunk));
}

/**
 * Move the only current version of a source that is gone to a new source id, with its passages and evidence.
 *
 * The new version is written as replaced by the old one, so nothing counts it until its passages, evidence, and link
 * are stored. It is then made current, and the old version is marked replaced by it last, from the same time, which is
 * after the last copy was written, so no known_at read finds neither. Stopped at any write, the old version is still current, so running the move again finishes it. The old version keeps its own passages and evidence
 * for as_of and known_at reads.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param old (string): the source id that is gone.
 * @param next (string): the source id that has its text now.
 * @param digest (string): the textDigest of that text.
 * @return (boolean): false, with nothing written, when the stored versions no longer allow the move.
 */
export async function moveSource(
  runner: GraphPrimitives,
  ns: string,
  old: string,
  next: string,
  digest: string,
): Promise<boolean> {
  ids.requireIdSize("source", next);
  await ops.lockKeys(runner, ns, [ids.sourceNodeId(old), ids.sourceNodeId(next)]);
  const sourceId = ids.sourceVersionId(old, digest);
  const targetId = ids.sourceVersionId(next, digest);
  const rows = await versionsBySource(runner, ns, [old, next]);
  const [held, taken] = [old, next].map((id) => (rows.get(id) ?? []).map(ops.finished)) as [Props[], Props[]];
  const source = held.find((r) => r.id === sourceId);
  const target = taken.find((r) => r.id === targetId) ?? null;
  if (source === undefined) return false;
  if (target !== null && !target.replaced_by && source.replaced_by === targetId) return true;
  if (!canMove(held, taken, sourceId, targetId)) return false;
  if (await holdsMore(runner, ns, old, sourceId, target)) return false;
  const evidence = await versionEvidence(runner, ns, old, sourceId);
  const targets = ops.dedupList(evidence.map((row) => row.target_id as string));
  await ops.lockHubs(runner, ns, targets);
  await ops.dropWitnesses(runner, ns, targets);
  const since =
    target === null || target.replaced_by
      ? await copyVersion(runner, ns, source, target, next, targetId, evidence)
      : await makeCurrent(runner, ns, target, await copyEvidence(runner, ns, evidence, next, targetId));
  const history = [...replacements(source), { at: since, by: targetId, known_at: since, until: null }];
  const mark = { ...source, replaced_at: since, replaced_by: targetId, replacements_json: dumps(history) };
  const support = await ops.nodesWhere(runner, ns, L_EVIDENCE, "target_id", targets);
  const live = await ops.liveSources(runner, ns, support, new Map([[sourceId, mark]]));
  await ops.writeSourceCounts(runner, ns, new Map(targets.map((t) => [t, live.get(t)?.size ?? 0])));
  await runner.upsertNode(ns, L_SOURCE_VERSION, sourceId, mark);
  return true;
}

/**
 * Store a version under another source id with its passages and evidence, and make it current as the last write.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param source (Props): the stored version to copy.
 * @param target (Props | null): the replaced version stored under the new source id, or null.
 * @param next (string): the new source id.
 * @param version (string): the version id under the new source id.
 * @param evidence (readonly Props[]): the evidence rows of the stored version.
 */
async function copyVersion(
  runner: GraphPrimitives,
  ns: string,
  source: Props,
  target: Props | null,
  next: string,
  version: string,
  evidence: readonly Props[],
): Promise<string> {
  const from = source.id as string;
  const stamp = toIso(now())!;
  const history = replacements(target);
  if (target?.replaced_by !== from) {
    const start = target !== null ? stamp : ((source.event_time ?? source.created_at) as string);
    if (history.length) Object.assign(history.at(-1)!, { until: stamp, valid_until: stamp });
    history.push({ at: start, by: from, known_at: stamp, until: null });
  }
  const last = history.at(-1)!;
  const applied = appliedFields(source);
  const base: Props = target ?? { ...source, id: version, source_id: next, created_at: stamp };
  const row: Props = {
    ...base,
    extraction_fingerprint: source.extraction_fingerprint,
    ...(base.incomplete ? { incomplete: null } : {}),
    ...(base.code_index ? { code_index: false } : {}),
    ...(deepEqual(applied, appliedFields(base)) ? {} : { applied_json: pyJsonDumps(applied, { sortKeys: true }) }),
    replaced_at: last.at,
    replaced_by: from,
    replacements_json: dumps(history),
  };
  const node = ids.sourceNodeId(next);
  const held = (await runner.getNode(ns, L_SOURCE, ids.sourceNodeId(source.source_id as string))) ?? { ns };
  await runner.upsertNode(ns, L_SOURCE, node, { ...held, id: node, source_id: next });
  await runner.upsertNode(ns, L_SOURCE_VERSION, version, row);

  const chunks = [...(await versionChunks(runner, ns, from))].map(([index, chunk]): NodeRow => {
    const cid = ids.chunkId(version, index);
    return [cid, { ...chunk, id: cid }];
  });
  await writeChunks(runner, ns, version, chunks);

  await copyEvidence(runner, ns, evidence, next, version);
  await linkVersion(runner, ns, next, version);

  return makeCurrent(runner, ns, row, now());
}

/**
 * Make a copied version current from a time, or from later when it already is.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param row (Props): the version as stored, last replaced by the one it was copied from.
 * @param at (Date | null): when its last copied evidence was written, or null when it has none.
 * @return (string): when it became current.
 */
async function makeCurrent(runner: GraphPrimitives, ns: string, row: Props, at: Date | null): Promise<string> {
  const history = replacements(row);
  const last = history.at(-1)!;
  if (last.until && (at === null || epochMicros(at) <= epochMicros(fromIso(last.until)!))) return last.until;
  const until = toIso(at)!;
  Object.assign(last, { until, valid_until: until });
  const current = { ...row, replaced_at: null, replaced_by: null, replacements_json: dumps(history) };
  await runner.upsertNode(ns, L_SOURCE_VERSION, row.id as string, current);
  return until;
}

/**
 * Point the evidence of a stored version at the same text's version of another source.
 *
 * @param evidence (readonly Props[]): the evidence rows of the stored version.
 * @param next (string): the other source id.
 * @param version (string): the version id under the other source.
 * @return (NodeRow[]): the rows to write, each with its id.
 */
function copiesOf(evidence: readonly Props[], next: string, version: string): NodeRow[] {
  return evidence.map((item) => {
    const prefix = `${item.source_version}:`;
    const held = (item.chunk_id as string | null | undefined) ?? null;
    const chunk_id = held?.startsWith(prefix) ? `${version}:${held.slice(prefix.length)}` : held;
    return evidenceAt({ ...item, source_id: next, source_version: version, chunk_id }, item.target_id as string);
  });
}

/**
 * Record the evidence of a stored version under the same text's version of another source.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param evidence (readonly Props[]): the evidence rows of the stored version.
 * @param next (string): the other source id.
 * @param version (string): the version id under the other source.
 * @return (Date | null): when the newest of the rows was written, or null without any.
 */
async function copyEvidence(
  runner: GraphPrimitives,
  ns: string,
  evidence: readonly Props[],
  next: string,
  version: string,
): Promise<Date | null> {
  const copies = copiesOf(evidence, next, version);
  const stored = await ops.nodesById(
    runner,
    ns,
    L_EVIDENCE,
    copies.map(([evid]) => evid),
  );
  const stamp = toIso(now());
  const rows = copies.map(
    ([evid, row]): NodeRow => [evid, { ...row, created_at: stored.get(evid)?.created_at ?? stamp }],
  );
  if (rows.length) await runner.upsertNodes(ns, L_EVIDENCE, rows);
  const written = rows.map(([, row]) => fromIso(row.created_at)!);
  return written.reduce<Date | null>((a, b) => (a !== null && epochMicros(a) >= epochMicros(b) ? a : b), null);
}

const SPACE = new RegExp(`^[${PY_WS_CLASS}]$`, "u");

/**
 * Casefold a text and turn each run of whitespace into one space, keeping where every character came from.
 *
 * @param text (string): the text.
 * @return ([string, number[]]): the folded text, and for each of its UTF-16 units the code-point offset it came from.
 */
function folded(text: string): [string, number[]] {
  let out = "";
  const at: number[] = [];
  let offset = 0;
  for (const ch of text) {
    let piece: string;
    if (SPACE.test(ch)) {
      if (out.endsWith(" ")) {
        offset++;
        continue;
      }
      piece = " ";
    } else {
      piece = casefold(ch);
    }
    out += piece;
    for (let i = 0; i < piece.length; i++) at.push(offset);
    offset++;
  }
  return [out, at];
}

/**
 * Yield every place a folded text holds a quote, ignoring case and runs of whitespace.
 *
 * @param text (string): the folded text.
 * @param at (number[]): the source offset of each folded UTF-16 unit.
 * @param quote (string): the quote as given.
 * @return (Generator<[number, number]>): the start and end code-point offsets in the source text, in order.
 */
function* quoteSpots(text: string, at: number[], quote: string): Generator<[number, number]> {
  const wanted = foldedQuote(quote);
  let pos = wanted ? text.indexOf(wanted) : -1;
  while (pos >= 0) {
    const stop = pos + wanted.length;
    if ((pos === 0 || at[pos - 1] !== at[pos]) && (stop === at.length || at[stop] !== at[stop - 1])) {
      yield [at[pos]!, at[stop - 1]! + 1];
    }
    pos = text.indexOf(wanted, pos + 1);
  }
}

/** Fold a quote and drop the whitespace around it. */
const foldedQuote = (quote: string): string => folded(quote)[0].replace(/^ +| +$/g, "");

/**
 * Find a quote in a folded text, ignoring case and runs of whitespace.
 *
 * @param text (string): the folded text.
 * @param at (number[]): the source offset of each folded UTF-16 unit.
 * @param quote (string): the quote as given.
 * @param start (number | null): the start offset the caller gave; between repeats, the one starting nearest it wins.
 * @param end (number | null): the end offset the caller gave; without a start, the repeat ending nearest it wins.
 * @return ([number, number] | null): the start and end code-point offsets in the source text, or null when it is not there.
 */
function findQuote(
  text: string,
  at: number[],
  quote: string,
  start: number | null,
  end: number | null,
): [number, number] | null {
  const [side, near]: [0 | 1, number | null] = start !== null ? [0, start] : [1, end];
  let best: [number, number] | null = null;
  for (const found of quoteSpots(text, at, quote)) {
    if (best === null || (near !== null && Math.abs(found[side] - near) < Math.abs(best[side] - near))) best = found;
    if (near === null || found[side] >= near) break;
  }
  return best;
}

/**
 * Find a quote in a text, word for word first, then ignoring case and runs of whitespace.
 *
 * @param text (string): the text.
 * @param quote (string): the quote as given.
 * @return ([number, number, QuoteAlignment] | null): the start and end code-point offsets and how it matched, or null when the text does not hold it.
 */
export function locateQuote(text: string, quote: string): [number, number, QuoteAlignment] | null {
  if (isUnstorable(quote)) return null;
  const wanted = pyStrip(quote);
  const at = text.indexOf(wanted);
  if (at >= 0) {
    const start = cpLen(text.slice(0, at));
    return [start, start + cpLen(wanted), "exact"];
  }
  const found = findQuote(...folded(text), wanted, null, null);
  return found === null ? null : [...found, "normalized"];
}

/**
 * Look for a stored quote until its places settle how it drifted.
 *
 * @param text (string): the folded text.
 * @param at (number[]): the source offset of each folded UTF-16 unit.
 * @param quote (string): the quote.
 * @param start (number | null): the stored start offset.
 * @param end (number | null): the stored end offset.
 * @return (Array<[number, number]> | null): up to two places that hold the quote, or null when the stored one does.
 */
function quotePlaces(
  text: string,
  at: number[],
  quote: string,
  start: number | null,
  end: number | null,
): Array<[number, number]> | null {
  const placed = start !== null || end !== null;
  const spots: Array<[number, number]> = [];
  for (const spot of quoteSpots(text, at, quote)) {
    if (placed && (start ?? spot[0]) === spot[0] && (end ?? spot[1]) === spot[1]) return null;
    if (spots.length < 2) spots.push(spot);
    if (spots.length === 2 && (start === null ? spot[1] > (end ?? 0) : spot[0] > start)) break;
  }
  return spots;
}

/**
 * Tell how a stored quote drifted from the current text of its source.
 *
 * @param cps (readonly string[]): the code points of the current text.
 * @param text (string): the folded text.
 * @param at (number[]): the source offset of each folded UTF-16 unit.
 * @param relationId (string): the relation the evidence backs.
 * @param evidence (Evidence): the stored evidence, with a quote.
 * @return (QuoteDrift | null): the drift, or null when the quote is still where it was.
 */
function quoteDrift(
  cps: readonly string[],
  text: string,
  at: number[],
  relationId: string,
  evidence: Evidence,
): QuoteDrift | null {
  const { start_offset: start, end_offset: end } = evidence;
  const quote = evidence.quote ?? "";
  if (start !== null && end !== null && foldedQuote(cps.slice(start, end).join("")) === foldedQuote(quote)) return null;
  const placed = start !== null || end !== null;
  const spots = quotePlaces(text, at, quote, start, end);
  if (spots === null) return null;
  const drift = (status: QuoteDrift["status"], spot: [number, number] | null = null): QuoteDrift => ({
    relation_id: relationId,
    status,
    evidence,
    start_offset: spot === null ? null : spot[0],
    end_offset: spot === null ? null : spot[1],
  });
  if (spots.length === 1) return placed ? drift("moved", spots[0]) : null;
  if (spots.length > 1) return drift("ambiguous");
  const place = start ?? (end ?? 0) - 1;
  return drift(place >= 0 && place < cps.length ? "changed" : "gone");
}

/**
 * Compare the stored quotes of a source with its current text.
 *
 * @param sourceId (string): the source id.
 * @param text (string): the current text, normalized and masked as an insert stores it.
 * @param cited (ReadonlyArray<[string, Evidence]>): each relation id with an evidence record that quotes the source.
 * @return (QuoteCheck): how many quotes are intact, and the ones that drifted in the order given.
 */
export function quoteCheck(sourceId: string, text: string, cited: ReadonlyArray<[string, Evidence]>): QuoteCheck {
  const [foldedText, at] = folded(text);
  const cps = Array.from(text);
  const drifted = cited
    .map(([rid, evidence]) => quoteDrift(cps, foldedText, at, rid, evidence))
    .filter((drift) => drift !== null);
  return { source_id: sourceId, intact: cited.length - drifted.length, drifted };
}

/**
 * Locate every relation evidence quote that cites an inserted text, and drop the ones the text does not hold.
 *
 * @param facts (ParsedExtraction): the facts inserted with the text.
 * @param sourceId (string): the source the text is stored under.
 * @param text (string): the text as stored.
 * @param chunking (Chunking): how the text is chunked.
 * @param sizes ([number, number] | null): the chunk size and overlap from chunkSizes, or null for the defaults.
 * @return (Promise<[ParsedExtraction, InsertWarning[]]>): the facts with each found quote's text, chunk, and offsets
 *   taken from the source, and a "quote_not_in_source" warning per quote that was dropped.
 */
export async function checkQuotes(
  facts: ParsedExtraction,
  sourceId: string,
  text: string,
  chunking: Chunking,
  sizes: [number, number] | null,
): Promise<[ParsedExtraction, InsertWarning[]]> {
  const cited = facts.relations.some((rel) => rel.evidence.some((ev) => ev.source_id === sourceId && ev.quote));
  if (!cited) return [facts, []];
  const [foldedText, at] = folded(text);
  const cps = Array.from(text);
  const version = ids.textVersionId(sourceId, text, sizes);
  await loadTokenizer();
  const chunks = chunkBy(text, chunking, sizes);
  const warnings: InsertWarning[] = [];
  const locate = (ev: ParsedEvidenceInput): ParsedEvidenceInput => {
    if (ev.source_id !== sourceId || !ev.quote) return ev;
    ops.requireCleanEvidence(ev);
    const found = findQuote(foldedText, at, ev.quote, ev.start_offset, ev.end_offset);
    if (found === null) {
      const message = `quote ${pyRepr(ev.quote)} is not in the text of source ${pyRepr(sourceId)}; the relation was stored without it`;
      warnings.push({ ...insertWarning("quote_not_in_source", message), source_id: sourceId });
      return { ...ev, quote: null, chunk_id: null, start_offset: null, end_offset: null, alignment: null };
    }
    const [start, end] = found;
    const chunk = chunks.find((c) => c.start_offset <= start && end <= c.end_offset);
    const quote = cps.slice(start, end).join("");
    return {
      ...ev,
      quote,
      chunk_id: chunk === undefined ? null : ids.chunkId(version, chunk.index),
      start_offset: start,
      end_offset: end,
      alignment: quote === ev.quote ? (ev.alignment ?? "exact") : "normalized",
    };
  };
  const relations = facts.relations.map((rel) => ({ ...rel, evidence: rel.evidence.map(locate) }));
  return [{ ...facts, relations }, warnings];
}
