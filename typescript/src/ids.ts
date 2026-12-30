import { blake2b } from "@noble/hashes/blake2.js";
import { bytesToHex, concatBytes } from "@noble/hashes/utils.js";

import { FIND_HINT, ValidationError } from "./errors.js";
import { casefold } from "./internal/casefold.js";
import { FORMAT_CLASS, MARK_CLASS } from "./internal/marks.js";
import { cpLen, PY_WS_CLASS, pyCollapseWs, pyRepr, pySplit, pyStrip, utf8 } from "./internal/py.js";
import { ALNUM_CLASS, DECIMAL_CLASS, lower, SYMBOL_CLASS, upper, WORD_CLASS } from "./internal/unicode.js";
import type { Evidence } from "./models.js";
import { requireStr } from "./validate.js";

const ID_PREFIXES = [
  "relation",
  "preference",
  "decision",
  "decisionstep",
  "profile",
  "source",
  "sv",
  "evidence",
  "entitymerge",
  "tombstone",
  "entityembedding",
] as const;

export const RESERVED_ID_PREFIXES: ReadonlySet<string> = new Set(ID_PREFIXES);

const tagged = (prefix: (typeof ID_PREFIXES)[number], rest: string): string => `${prefix}:${rest}`;

const ID_CACHE_SIZE = 1 << 16;
const ENTITY_IDS = new Map<string, string>();
const CANONICAL_IDS = new Map<string, string>();
const REL_TYPES = new Map<string, string>();
const RELATION_IDS = new Map<string, string>();

/**
 * Derive a pure id once per set of string arguments, deriving it directly for any other argument.
 *
 * @param cache (Map<string, string>): the bounded cache for this derivation; a thrown error is never cached.
 * @param args (readonly unknown[]): the arguments the id derives from.
 * @param derive (() => string): computes the id.
 * @return (string): the derived id.
 */
function memo(cache: Map<string, string>, args: readonly unknown[], derive: () => string): string {
  if (!args.every((arg) => typeof arg === "string")) return derive();
  const key = JSON.stringify(args);
  let id = cache.get(key);
  if (id === undefined) {
    id = derive();
    if (cache.size >= ID_CACHE_SIZE) cache.delete(cache.keys().next().value!);
    cache.set(key, id);
  }
  return id;
}

const MARK = new RegExp(`^[${MARK_CLASS}]$`, "u");
export const FORMAT = new RegExp(`[${FORMAT_CLASS}]`, "gu");
const PUNCT = new RegExp(`[^${WORD_CLASS}${PY_WS_CLASS}${MARK_CLASS}${SYMBOL_CLASS}]+`, "gu");
const SYMBOL = new RegExp(`[${SYMBOL_CLASS}]+`, "gu");
const LEGAL_SPA = new RegExp(`(?<![^${PY_WS_CLASS},])(?:SpA|S\\.[Pp]\\.A)\\.?$`, "u");
const ALNUM = new RegExp(`[${ALNUM_CLASS}]`, "u");
const APOSTROPHE = new RegExp(`(?<=[${WORD_CLASS}${MARK_CLASS}])['\u2019](?=[${WORD_CLASS}])`, "gu");
const HIDDEN = /[\u00ad\u200b\u2060\u3164\ufeff\uffa0]|\u17b4|\u17b5/gu;
export const TRADE_MARKS = /[\u00a9\u00ae\u2120\u2122]/gu;
const HAN_KANA =
  "\u3005\u3007\u3021-\u3029\u3038-\u303b\u3041-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u{20000}-\u{323af}";
const HAN_KANA_GAP = new RegExp(`(?<=[${HAN_KANA}])[${PY_WS_CLASS}]+(?=[${HAN_KANA}])`, "gu");
const NON_IDENT = new RegExp(`[^${WORD_CLASS}${MARK_CLASS}]+`, "gu");
const DOTTED = new RegExp(
  `(?:(?<![${WORD_CLASS}${MARK_CLASS}])(?<![a-z]\\.)|(?<=[${WORD_CLASS}${MARK_CLASS}][a-z]\\.))(?:[a-z]\\.)+[a-z]\\.?$`,
  "gu",
);
export const SYMBOL_WORDS: readonly (readonly [string, string])[] = [
  ["+", " plus "],
  ["#", " sharp "],
  ["%", " percent "],
  ["!", " bang "],
];
const SIGN = new RegExp(`(?<![^${PY_WS_CLASS}])[-\u2212](?=[${DECIMAL_CLASS}])`, "gu");
export const SIGN_WORD = " minus ";
const LEADING_DOT = new RegExp(`(?<![${WORD_CLASS}${MARK_CLASS}.])\\.(?=[${ALNUM_CLASS}])`, "gu");
export const DOT_WORD = " dot ";
const CAMEL = /(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/g;
const DIGIT_LETTER = /(?<=[0-9])(?=[A-Z])/g;
export const ENTITY_SUFFIXES = new Set([
  "inc",
  "incorporated",
  "corp",
  "corporation",
  "co",
  "company",
  "ltd",
  "limited",
  "llc",
  "llp",
  "lp",
  "plc",
  "group",
  "holdings",
  "gmbh",
  "ag",
  "sa",
  "nv",
  "sas",
  "pty",
  "kk",
  "bv",
  "ab",
  "oy",
  "srl",
  "pvt",
  "the",
]);
const ORG_TYPES = new Set([
  "company",
  "organization",
  "organisation",
  "org",
  "corporation",
  "corp",
  "business",
  "firm",
  "institution",
  "agency",
  "employer",
  "vendor",
  "bank",
]);

/**
 * A stable 24-hex-char digest of the parts, order-sensitive, over a tagged length-prefixed encoding.
 *
 * @param parts (Array<string | null | undefined>): the parts to hash; null is distinct from the empty string.
 * @return (string): a 24-hex-char digest.
 */
function hashParts(...parts: Array<string | null | undefined>): string {
  const chunks: Uint8Array[] = [];
  for (const part of parts) {
    if (part === null || part === undefined) {
      chunks.push(utf8("N\x00"));
      continue;
    }
    chunks.push(utf8(`S${cpLen(part)}\x00`), utf8(part), utf8("\x00"));
  }
  return bytesToHex(blake2b(concatBytes(...chunks), { dkLen: 12 }));
}

/**
 * Report whether a character is a Unicode 15.0 combining mark that is part of the word it follows.
 *
 * @param ch (string): one character.
 * @return (boolean): true for a nonspacing or spacing mark other than a variation selector.
 */
export function isMark(ch: string): boolean {
  return MARK.test(ch);
}

/**
 * Split text into its runs of letters and digits, each with the combining marks written on them.
 *
 * Invisible format characters, such as a soft hyphen or a word joiner, are dropped first, so a word they sit inside stays one run. A zero-width space separates runs, as it does words in Thai, Lao, Khmer, and Burmese.
 *
 * @param text (string): the text to split.
 * @return (string[]): the runs, in order; underscore, whitespace, punctuation, and symbols separate them.
 */
export function wordRuns(text: string): string[] {
  return text
    .replaceAll("\u200b", " ")
    .replace(FORMAT, "")
    .replace(NON_IDENT, "_")
    .split("_")
    .filter((run) => run.length > 0);
}

/**
 * NFC-normalize text so an id, its stored field, and a filter argument share one byte form.
 *
 * @param value (string): the text.
 * @return (string): the NFC-normalized text.
 */
export function normalizeText(value: string): string {
  return value.normalize("NFC");
}

const MAX_ID_BYTES = 1024;

/**
 * Reject an id whose UTF-8 encoding exceeds the storable id size.
 *
 * @param kind (string): the object kind, for the message.
 * @param oid (string): the id.
 */
export function requireIdSize(kind: string, oid: string): void {
  const size = utf8(oid).length;
  if (size > MAX_ID_BYTES) {
    throw new ValidationError(`${kind} id is too long (${size} bytes); keep ids under ${MAX_ID_BYTES} bytes`);
  }
}

/**
 * Check the rules a new namespace follows: no invisible character, NFC form, and at most 1024 bytes.
 *
 * @param value (string): a namespace that passed requireNamespace.
 * @return (string | null): why a new namespace cannot have this name, or null when it can.
 */
export function namespaceProblem(value: string): string | null {
  if (value.search(FORMAT) >= 0 || value.search(HIDDEN) >= 0) {
    return `namespace ${pyRepr(value)} holds an invisible character; remove it`;
  }
  if (normalizeText(value) !== value) {
    return `namespace ${pyRepr(value)} is not in Unicode NFC form, so it would differ from the same text in NFC; use NFC`;
  }
  const size = utf8(value).length;
  if (size > MAX_ID_BYTES) return `namespace is too long (${size} bytes); keep namespaces under ${MAX_ID_BYTES} bytes`;
  return null;
}

/**
 * Drop the invisible characters that never change how a name reads, then NFC-normalize and strip it.
 *
 * @param value (string): the name, alias, or type as given.
 * @return (string): the text as stored; joiners, direction marks, and variation selectors stay, since they shape text.
 */
export function cleanName(value: string): string {
  return pyStrip(normalizeText(value.replace(HIDDEN, "")));
}

/**
 * Turn CRLF and lone CR into LF and drop one leading U+FEFF, so line endings and a BOM never make a new version.
 *
 * @param text (string): the source text.
 * @return (string): the text as it is hashed and stored.
 */
export function normalizeSourceText(text: string): string {
  return (text.startsWith("\uFEFF") ? text.slice(1) : text).replace(/\r\n?/g, "\n");
}

/**
 * NFKC-normalize and casefold text, folding the Turkic dotted capital I to i, so name variants share one form.
 *
 * @param value (string): the text to fold.
 * @return (string): the NFKC-normalized, casefolded text.
 */
export function foldName(value: string): string {
  return casefold(value.normalize("NFKC").replaceAll("\u0130", "i")).normalize("NFKC");
}

/**
 * Fold a preference key like a name, so case and width variants of one key match.
 *
 * @param key (string): the preference key.
 * @return (string): the NFKC-normalized, casefolded key.
 */
export function preferenceKey(key: string): string {
  return foldName(key);
}

/**
 * Fold a name with foldName, strip it, and turn runs of whitespace into single hyphens.
 *
 * @param text (string): the name to slugify.
 * @return (string): the folded, hyphenated name.
 */
function nameSlug(text: string): string {
  return pyCollapseWs(pyStrip(foldName(text)), "-");
}

/**
 * Lowercase text, turn runs of whitespace into single hyphens, and NFC-normalize the result.
 *
 * @param text (string): the text to slugify.
 * @return (string): the slugified text.
 */
export function slug(text: string): string {
  return normalizeText(pyCollapseWs(lower(pyStrip(text)), "-"));
}

/**
 * Report whether an entity type gets organisation-style name canonicalisation.
 *
 * @param type (string): the entity type.
 * @return (boolean): true when the type is organisation-like.
 */
export function isOrgType(type: string): boolean {
  return ORG_TYPES.has(slug(normalizeText(type)));
}

/**
 * Spell out the symbols a derived id keeps as words, so C++, C#, and C stay three names, and .NET and NET two.
 *
 * @param text (string): the text to spell out.
 * @return (string): the text without trademark marks and NFKC-normalized, with +, #, %, !, a minus sign that starts a word before a digit, and a dot that starts a word, replaced by a word set apart by spaces, so the resolver sees the same dots and words as the id rule.
 */
export function spellSymbols(text: string): string {
  return SYMBOL_WORDS.reduce(
    (out, [symbol, word]) => out.replaceAll(symbol, word),
    text.replace(TRADE_MARKS, "").normalize("NFKC").replace(LEADING_DOT, DOT_WORD).replace(SIGN, SIGN_WORD),
  );
}

/**
 * Join a dotted abbreviation that ends a name and spells a corporate suffix, so S.A. folds like SA.
 *
 * @param run (string): a run of single letters, each followed by a dot, at the end of the name.
 * @return (string): the joined suffix, or the run unchanged when it spells no suffix.
 */
function undotSuffix(run: string): string {
  const joined = run.replaceAll(".", "");
  return ENTITY_SUFFIXES.has(joined) ? joined : run;
}

/**
 * Cut the Italian legal form from the end of a name, only as written SpA, S.p.A., or S.P.A., so Day Spa keeps spa.
 *
 * @param name (string): the stripped name, before folding.
 * @return (string): the name without the legal form, or unchanged when it has none or nothing else is left.
 */
function cutLegalSpa(name: string): string {
  const match = LEGAL_SPA.exec(name);
  return match !== null && ALNUM.test(name.slice(0, match.index)) ? name.slice(0, match.index) : name;
}

/**
 * Canonicalise an entity name so cross-document surface variants collapse.
 *
 * @param type (string): the entity type, which scopes suffix and article stripping.
 * @param rawName (string): the raw entity name.
 * @return (string): the canonical hyphenated form; an apostrophe inside a word is dropped, so O'Reilly is oreilly, and a spelled word-leading dot stays one word with the word after it, so suffix stripping keeps .Co as dot-co. The Arabic tatweel, which only stretches a word, and spaces between Han or kana characters are dropped, so Japanese and Chinese names written with and without one share an id.
 */
export function canonicalName(type: string, rawName: string): string {
  const name = rawName.replace(FORMAT, "");
  const org = isOrgType(type);
  const stripped = pyStrip(name.replace(TRADE_MARKS, "").replaceAll("\u0640", ""));
  let folded = foldName(org ? cutLegalSpa(stripped) : stripped)
    .replace(APOSTROPHE, "")
    .replace(HAN_KANA_GAP, "");
  if (org) folded = folded.replace(DOTTED, undotSuffix);
  let words: string[] = [];
  folded.split(LEADING_DOT).forEach((part, i) => {
    const partWords = pySplit(spellSymbols(part).replace(SYMBOL, " $& ").replace(PUNCT, " "));
    if (i > 0 && partWords.length > 0) partWords[0] = `${DOT_WORD.trim()}-${partWords[0]}`;
    words.push(...partWords);
  });
  if (org) {
    if (words.length > 0 && words[0] === "the") words = words.slice(1);
    while (words.length > 1 && ENTITY_SUFFIXES.has(words[words.length - 1]!)) words = words.slice(0, -1);
  }
  return words.length > 0 ? words.join("-") : nameSlug(name);
}

/** Reject the id separator in a type. @param type (string): entity type. @return (void): nothing. */
export function rejectTypeColon(type: string): void {
  if (type.includes(":")) {
    throw new ValidationError(
      `entity type ${pyRepr(type)} cannot contain ':', which separates an entity id's type and name`,
      { field: "type" },
    );
  }
}

/**
 * Derive an entity id "<type>:<canonical-name>", NFKC-normalizing and casefolding the name, dropping punctuation but spelling out + and # and a dot that starts a word, keeping combining marks and symbol runs, and, for organisation-like types, dropping a leading article and trailing corporate suffixes.
 *
 * @param type (string): the entity type.
 * @param name (string): the entity name.
 * @return (string): the derived entity id.
 */
export function entityId(type: string, name: string): string {
  return memo(ENTITY_IDS, [type, name], () => {
    requireStr("entity type", type);
    requireStr("entity name", name);
    rejectTypeColon(type);
    const t = cleanName(type);
    return `${slug(t)}:${canonicalName(t, name)}`;
  });
}

/**
 * Canonicalise an entity id without validating it.
 *
 * @param eid (T): the entity id as given; text without a colon, or a non-string, is returned as is.
 * @return (T): the slugified type prefix and the NFKC-normalized, casefolded, hyphenated name part.
 */
export function canonicalId<T>(eid: T): T {
  if (typeof eid !== "string" || !eid.includes(":")) return eid;
  const at = eid.indexOf(":");
  return memo(CANONICAL_IDS, [eid], () => `${slug(eid.slice(0, at))}:${nameSlug(eid.slice(at + 1))}`) as T;
}

/**
 * Reject an entity id that is not "type:name" with a non-empty type and name.
 *
 * @param eid (string): the entity id.
 * @return (void): nothing; throws ValidationError on a malformed id.
 */
export function requireEntityShape(eid: string): void {
  const sep = eid.indexOf(":");
  if (sep < 0) {
    throw new ValidationError(`entity id must be 'type:name', e.g. 'person:jane', got ${pyRepr(eid)}; ${FIND_HINT}`);
  }
  if (!pyStrip(eid.slice(0, sep)) || !pyStrip(eid.slice(sep + 1))) {
    throw new ValidationError(`entity id must be 'type:name' with a non-empty prefix and name, got ${pyRepr(eid)}`);
  }
}

/**
 * Canonicalise an explicit entity id the way entityId shapes a derived one, so case and spacing variants match.
 *
 * @param eid (unknown): the entity id as given.
 * @return (string): the slugified type prefix and the NFKC-normalized, casefolded, hyphenated name part; throws
 *   ValidationError when it is not a "type:name" string with a non-empty type and name.
 */
export function canonicalEntityId(eid: unknown): string {
  requireStr("entity id", eid);
  const canonical = canonicalId(eid);
  requireEntityShape(canonical);
  return canonical;
}

/**
 * Canonicalise a relation type to UPPER_SNAKE so case, spacing, camelCase, and digit-letter variants collapse.
 *
 * @param type (string): the raw relation type.
 * @return (string): the canonical relation type.
 */
export function normalizeRelType(type: string): string {
  return memo(REL_TYPES, [type], () => {
    requireStr("relation type", type);
    const split = pyStrip(normalizeText(type)).replace(CAMEL, "_");
    const normalized = normalizeText(
      upper(pyStrip(lower(split).replace(NON_IDENT, "_"), "_")).replace(DIGIT_LETTER, "_"),
    );
    if (!normalized) {
      throw new ValidationError("relation type cannot be empty; use a verb phrase, e.g. 'works at' or 'WORKS_AT'", {
        field: "type",
      });
    }
    return normalized;
  });
}

/**
 * A hash of the canonical entity ids and normalized relationship type.
 *
 * @param fromEntity (string): the source entity id.
 * @param type (string): the relationship type.
 * @param toEntity (string): the target entity id.
 * @return (string): the derived relation id.
 */
export function relationId(fromEntity: string, type: string, toEntity: string): string {
  return memo(RELATION_IDS, [fromEntity, type, toEntity], () => {
    requireStr("from_entity", fromEntity);
    requireStr("to_entity", toEntity);
    return tagged("relation", hashParts(canonicalId(fromEntity), normalizeRelType(type), canonicalId(toEntity)));
  });
}

/**
 * A hash of the canonical entity ids, stance, and folded key.
 *
 * @param subjectEntity (string): the subject entity id.
 * @param stance (string): the preference stance.
 * @param key (string): the preference dimension key.
 * @param valueEntity (string): the value entity id.
 * @return (string): the derived preference id.
 */
export function preferenceId(subjectEntity: string, stance: string, key: string, valueEntity: string): string {
  requireStr("subject_entity", subjectEntity);
  requireStr("preference stance", stance);
  requireStr("preference key", key);
  requireStr("value_entity", valueEntity);
  return tagged(
    "preference",
    hashParts(canonicalId(subjectEntity), stance, preferenceKey(key), canonicalId(valueEntity)),
  );
}

/**
 * A hash of the canonical actor entity id and NFC-normalized title.
 *
 * @param actorEntity (string | null | undefined): the actor entity id, if any.
 * @param title (string): the decision title.
 * @return (string): the derived decision id.
 */
export function decisionId(actorEntity: string | null | undefined, title: string): string {
  if (actorEntity != null) requireStr("actor_entity", actorEntity);
  requireStr("decision title", title);
  return tagged("decision", hashParts(canonicalId(actorEntity ?? null), normalizeText(title)));
}

/**
 * The profile node id for the canonical subject entity id; one profile per entity.
 *
 * @param subjectEntity (string): the subject entity id.
 * @return (string): the profile node id.
 */
export function profileId(subjectEntity: string): string {
  requireStr("subject_entity", subjectEntity);
  return tagged("profile", canonicalId(subjectEntity));
}

/**
 * The internal source node id, namespaced so it never collides with an entity id.
 *
 * @param sourceId (string): the caller's source id.
 * @return (string): the source node id.
 */
export function sourceNodeId(sourceId: string): string {
  requireStr("source_id", sourceId);
  return tagged("source", sourceId);
}

/**
 * A content-addressed id for a version of a source, so re-inserting the same content reuses one version.
 *
 * @param sourceId (string): the source id.
 * @param contentHashHex (string): a digest of the source content.
 * @return (string): the source version id.
 */
export function sourceVersionId(sourceId: string, contentHashHex: string): string {
  requireStr("source_id", sourceId);
  return tagged("sv", hashParts(sourceId, contentHashHex));
}

let lastDigest: readonly [string, string] | null = null;

/**
 * The digest of a source text, kept for the last text, since an insert asks for one text's digest several times.
 *
 * @param text (string): the source text.
 * @return (string): contentHash of its UTF-8 bytes.
 */
function lastTextDigest(text: string): string {
  if (lastDigest?.[0] !== text) lastDigest = [text, contentHash(utf8(text))];
  return lastDigest[1];
}

/**
 * The version id of a source text, the one helper every text insert, check, and extractor builds it with. Text
 * chunked at the default sizes keeps the id of its text alone; other sizes add the size and overlap to the digest,
 * so the same text chunked another way is a version of its own.
 *
 * @param sourceId (string): the source id.
 * @param text (string): the source text.
 * @param sizes ([number, number] | null): the chunk size and overlap from chunkSizes, or null for the defaults.
 * @return (string): the source version id.
 */
export function textVersionId(sourceId: string, text: string, sizes: [number, number] | null = null): string {
  return sourceVersionId(sourceId, textDigest(text, sizes));
}

/**
 * The digest of a source text that textVersionId builds a version id from, the same for every source.
 *
 * @param text (string): the source text.
 * @param sizes ([number, number] | null): the chunk size and overlap from chunkSizes, or null for the defaults.
 * @return (string): the digest.
 */
export function textDigest(text: string, sizes: [number, number] | null = null): string {
  const digest = lastTextDigest(text);
  return sizes === null ? digest : contentHash(utf8(`${digest}:${sizes[0]}:${sizes[1]}`));
}

/**
 * A stable digest of raw source content.
 *
 * @param content (Uint8Array): the raw source content.
 * @return (string): a 24-hex-char digest.
 */
export function contentHash(content: Uint8Array): string {
  return bytesToHex(blake2b(content, { dkLen: 12 }));
}

/**
 * The id of chunk `index` within a source version.
 *
 * @param sourceVersion (string): the source version id.
 * @param index (number): the chunk index.
 * @return (string): the chunk id.
 */
export function chunkId(sourceVersion: string, index: number): string {
  return `${sourceVersion}:chunk:${index}`;
}

/**
 * The id of one evidence record: a hash of the fact it supports and where in which source it was seen.
 *
 * @param targetId (string): the id of the entity or relation the evidence supports.
 * @param ev (Evidence): the evidence.
 * @return (string): the evidence id.
 */
export function evidenceId(targetId: string, ev: Evidence): string {
  const offset = (o: number | null): string | null => (o === null ? null : String(o));
  return tagged(
    "evidence",
    hashParts(
      targetId,
      ev.source_id,
      ev.source_version,
      ev.chunk_id,
      ev.quote,
      offset(ev.start_offset),
      offset(ev.end_offset),
    ),
  );
}

/**
 * The id of the record of one entity merge: a hash of the surviving and the absorbed entity ids.
 *
 * @param survivorId (string): the id of the entity that absorbed the other.
 * @param absorbedId (string): the id the absorbed entity would have had.
 * @return (string): the derived merge record id.
 */
export function entityMergeId(survivorId: string, absorbedId: string): string {
  requireStr("survivor_id", survivorId);
  requireStr("absorbed_id", absorbedId);
  return tagged("entitymerge", hashParts(survivorId, absorbedId));
}

/**
 * The id of the record of one delete: a hash of the deleted kind and id and the time it was deleted.
 *
 * @param kind (string): "entity" or "relation".
 * @param targetId (string): the deleted id.
 * @param deletedAt (string): the delete time as stored ISO text.
 * @return (string): the derived tombstone id.
 */
export function tombstoneId(kind: string, targetId: string, deletedAt: string): string {
  return tagged("tombstone", hashParts(kind, targetId, deletedAt));
}

/**
 * The id of the node that stores an entity's embedding vector.
 *
 * @param entityId (string): the entity id.
 * @return (string): the embedding node id.
 */
export function embeddingId(entityId: string): string {
  return tagged("entityembedding", entityId);
}

/**
 * A digest of the embedder model and the embedded text, so a stored vector is reused only for both unchanged.
 *
 * @param model (string | null): the embedder's model name, or null when it names none.
 * @param text (string): the embedded text.
 * @return (string): the digest.
 */
export function embeddingKey(model: string | null, text: string): string {
  return hashParts(model, text);
}

/**
 * The id of one source or rewrite row of a merge record: the merge id, the kind, and its position.
 *
 * @param mergeId (string): the merge record id.
 * @param kind (string): "source" or "rewrite".
 * @param seq (number): the row's position among the record's rows of that kind.
 * @return (string): the entry node id.
 */
export function mergeEntryId(mergeId: string, kind: string, seq: number): string {
  return `${mergeId}:${kind}:${seq}`;
}

/**
 * The id of a decision step node: the trace id, then ":step:" and the step's order.
 *
 * @param traceId (string): the decision trace id.
 * @param order (number): the step's position in the trace.
 * @return (string): the step node id.
 */
export function stepId(traceId: string, order: number): string {
  return tagged("decisionstep", `${traceId}:step:${order}`);
}

/**
 * The decision trace id a step node id belongs to.
 *
 * @param id (string): the step node id.
 * @return (string): the trace id.
 */
export function traceOfStep(id: string): string {
  const trace = id.slice("decisionstep:".length);
  const end = trace.lastIndexOf(":step:");
  return end < 0 ? trace : trace.slice(0, end);
}
