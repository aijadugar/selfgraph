import { type Chunking, chunkBy, loadTokenizer } from "./chunking.js";
import * as ids from "./ids.js";
import { casefold } from "./internal/casefold.js";
import { comparePy, cpLen, deepEqual, PY_WS_CLASS, pyJsonDumps, pyRepr, pyStr, pyStrip, utf8 } from "./internal/py.js";
import { toIso } from "./internal/time.js";
import { childEdgeId, L_CHUNK, L_SOURCE, L_SOURCE_VERSION, R_HAS_CHUNK, R_HAS_VERSION } from "./labels.js";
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
import { requireCleanEvidence } from "./ops.js";
import { dumps, toJsonable } from "./output.js";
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
      .map((fields) => dumps(Object.fromEntries(fields)))
      .sort(comparePy);
  const { entities, relations, preferences, decisions } = facts;
  const rows = [entities, relations, preferences, decisions].map(texts);
  const digest = ids.contentHash(
    utf8(dumps({ entities: rows[0], relations: rows[1], preferences: rows[2], decisions: rows[3] })),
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
 * @param args ({ source_id: string; parsed_text: string | null; media_type: string; metadata: JsonObject | null; created_at: Date; event_time?: Date | null; chunking?: Chunking; incomplete?: boolean; sizes?: [number, number] | null; version?: string | null }): the source id, parsed text, or null for insert.facts, media type, metadata, insert timestamp (content stored before keeps every field of its first insert), the time the content took effect, "markdown" chunking to split on headings and store each chunk's section, whether a chunk failed extraction, which marks the version incomplete until linkVersion, the chunk size and overlap from chunkSizes, or null for the defaults, and the version id from insertVersion, or null for the one of the text.
 * @return ([string, Evidence[]]): the source version id and the base evidence.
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
  },
): Promise<[string, Evidence[]]> {
  const sourceId = args.source_id;
  const text = args.parsed_text ?? "";
  const sv = args.version ?? ids.textVersionId(sourceId, text, args.sizes ?? null);
  const sourceNode = ids.sourceNodeId(sourceId);

  await runner.upsertNode(ns, L_SOURCE, sourceNode, { id: sourceNode, ns, source_id: sourceId });
  const incomplete = args.incomplete ?? false;
  const stored = await runner.getNode(ns, L_SOURCE_VERSION, sv);
  if (stored === null) {
    await runner.upsertNode(ns, L_SOURCE_VERSION, sv, {
      id: sv,
      ns,
      source_id: sourceId,
      media_type: args.media_type,
      created_at: toIso(args.created_at),
      ...versionFields(args.metadata, args.event_time),
      ...(incomplete ? { incomplete: true } : {}),
    });
  } else if (incomplete && !stored.incomplete) {
    await runner.upsertNode(ns, L_SOURCE_VERSION, sv, { ...stored, incomplete: true });
  }

  await loadTokenizer();
  const chunks: NodeRow[] = chunkBy(text, args.chunking ?? "tokens", args.sizes ?? null).map((chunk) => {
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
  await runner.upsertNodes(ns, L_CHUNK, chunks);
  await runner.createEdges(
    ns,
    L_SOURCE_VERSION,
    L_CHUNK,
    chunks.map(([cid]) => [R_HAS_CHUNK, sv, cid, { ns, id: childEdgeId(R_HAS_CHUNK, cid), revision: 1 }]),
  );

  return [sv, [evidenceOf({ source_id: sourceId, source_version: sv, chunk_id: null })]];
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
 */
export async function linkVersion(
  runner: GraphPrimitives,
  ns: string,
  sourceId: string,
  version: string,
  fingerprint: string | null = null,
  incomplete = false,
  fields: ReturnType<typeof versionFields> | null = null,
): Promise<void> {
  const stored = await runner.getNode(ns, L_SOURCE_VERSION, version);
  const changes = {
    ...(fingerprint === null || stored?.extraction_fingerprint === fingerprint
      ? {}
      : { extraction_fingerprint: fingerprint }),
    ...(stored?.incomplete && !incomplete ? { incomplete: null } : {}),
    ...(fields === null || deepEqual(fields, appliedFields(stored))
      ? {}
      : { applied_json: pyJsonDumps(fields, { sortKeys: true }) }),
  };
  if (stored !== null && Object.keys(changes).length) {
    await runner.upsertNode(ns, L_SOURCE_VERSION, version, { ...stored, ...changes });
  }
  await runner.createEdge(ns, R_HAS_VERSION, L_SOURCE, ids.sourceNodeId(sourceId), L_SOURCE_VERSION, version, {
    ns,
    id: childEdgeId(R_HAS_VERSION, version),
    revision: 1,
  });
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
    requireCleanEvidence(ev);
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
