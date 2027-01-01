import { z } from "zod";

import { ConflictError, ExtractionError, NotFoundError, needsLlm, storedDataError, ValidationError } from "./errors.js";
import { FALLBACK_TYPE } from "./extraction/extractor.js";
import * as ids from "./ids.js";
import { casefold } from "./internal/casefold.js";
import { dumps, loads, loadsStored } from "./internal/json.js";
import { contextPayload } from "./internal/payload.js";
import { edgePreview } from "./internal/preview.js";
import { comparePy, cpLen, deepEqual, pyFloatRepr, pyRepr, pySplit, pyStrip } from "./internal/py.js";
import { epochMicros, fromIso, jsonIso, now, sleep, toIso } from "./internal/time.js";
import { llmAttributes, traced } from "./internal/tracing.js";
import { DECIMAL_CLASS, LETTER_CLASS, UPPERCASE_CLASS } from "./internal/unicode.js";
import {
  L_ENTITY,
  L_EVIDENCE,
  L_MERGE,
  L_MERGE_ENTRY,
  L_PROFILE,
  L_SOURCE_VERSION,
  L_TRACE,
  PREFERENCE_EDGE_TYPES,
  R_CONSIDERED,
} from "./labels.js";
import { type LLMArg, resolveLlm } from "./llm/index.js";
import { evidenceAt, moveEvidence, moveRelations, relationIds, scanLiveMerges } from "./maintenance.js";
import {
  DEFAULT_STATUS,
  type DecisionTrace,
  DecisionTraceInput,
  type DuplicateEntityGroup,
  type Entity,
  EntityInput,
  type EntityMatch,
  type Evidence,
  type InsertResult,
  type InsertWarning,
  insertWarning,
  type JsonObject,
  type MergeRecord,
  type MergeRewrite,
  noOutcomes,
  type ParsedDecisionTraceInput,
  type ParsedEntityInput,
  type ParsedExtraction,
  type ParsedPreferenceInput,
  type ParsedRelationInput,
  type Preference,
  PreferenceInput,
  parseOrThrow,
  type Relation,
  RelationInput,
  type UnmergeResult,
} from "./models.js";
import * as ops from "./ops.js";
import type { EdgeRow, EdgeWrite, GraphPrimitives, LLMClient, NodeRow, Props } from "./protocols.js";
import { fold, nameTokens, plain } from "./retrieval.js";
import { canonicalEntityType, entityIndex, lineage, type ParsedSchema, requireMode } from "./schema.js";
import { decodeEntity, decodeEvidence, encodeEvidenceProps } from "./serde.js";
import { clamp, type Level } from "./tiers.js";
import { checkOptions, requireInt, requireStr, typeName } from "./validate.js";

type Runner = GraphPrimitives;

export const RESOLVER_MODES = ["exact", "default", "fuzzy", "llm"] as const;
export type ResolverMode = (typeof RESOLVER_MODES)[number];

const FALLBACK_KEY = ops.entityTypeKey(FALLBACK_TYPE);
const DEFAULT_THRESHOLD = 0.92;
const DEFAULT_BAND: readonly [number, number] = [0.8, 0.92];
const MAX_QUESTIONS = 3;
const ALIAS_CONFIDENCE = 0.95;
const PREFIX_LIMIT = 4;
const PREFIX_SCALE = 0.1;
const SCORE_SLACK = 1e-9;
const DUPLICATE_REASONS = ["external_id", "alias", "similarity"];
const SCORE_SLICE_MS = 10;
const GENERATIONAL = new Set(["jr", "sr"]);
const DETERMINERS = new Set(["the", "a", "an", "this", "that", "these", "those"]);
const ROMAN = /^x{0,3}(?:ix|iv|v?i{0,3})$/;
const SYMBOL_WORDS = new Set([
  ...ids.SYMBOL_WORDS.map(([, word]) => word.trim()),
  ids.DOT_WORD.trim(),
  ids.SIGN_WORD.trim(),
]);
const LLM_SYSTEM =
  "You decide whether two mentions name the same real-world entity. Answer same=true only when you are " +
  "confident they are the same entity; different entities with similar names are not the same.";

export const SameEntity = z.object({ same: z.boolean() });
export type SameEntity = z.output<typeof SameEntity>;

export interface ResolutionDecision {
  target_id?: string | null;
  confidence?: number | null;
  reason?: string | null;
  matched?: string[];
}

export interface EntityResolver {
  /** Whether entities earlier in the same insert are offered as merge targets; true when absent. */
  readonly within_batch?: boolean;
  resolve(candidate: ParsedEntityInput, existing: readonly Entity[]): Promise<ResolutionDecision>;
}

/**
 * Score two strings by Jaro similarity over code points.
 *
 * @param a (string): the first string.
 * @param b (string): the second string.
 * @return (number): the similarity in [0, 1].
 */
function jaroSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const x = Array.from(a);
  const y = Array.from(b);
  const la = x.length;
  const lb = y.length;
  if (!la || !lb) return 0;
  const window = Math.max(Math.floor(Math.max(la, lb) / 2) - 1, 0);
  const aHit = new Array<boolean>(la).fill(false);
  const bHit = new Array<boolean>(lb).fill(false);
  let matches = 0;
  for (let i = 0; i < la; i++) {
    for (let j = Math.max(0, i - window); j < Math.min(lb, i + window + 1); j++) {
      if (!bHit[j] && y[j] === x[i]) {
        aHit[i] = true;
        bHit[j] = true;
        matches++;
        break;
      }
    }
  }
  if (!matches) return 0;
  let transposed = 0;
  let j = 0;
  for (let i = 0; i < la; i++) {
    if (!aHit[i]) continue;
    while (!bHit[j]) j++;
    if (x[i] !== y[j]) transposed++;
    j++;
  }
  return (matches / la + matches / lb + (matches - transposed / 2) / matches) / 3;
}

/**
 * Score two strings by Jaro-Winkler similarity over code points, with the prefix bonus capped at four.
 *
 * @param a (string): the first string.
 * @param b (string): the second string.
 * @return (number): the similarity in [0, 1].
 */
export function jaroWinkler(a: string, b: string): number {
  const jaro = jaroSimilarity(a, b);
  const x = Array.from(a);
  const y = Array.from(b);
  let prefix = 0;
  for (let i = 0; i < Math.min(PREFIX_LIMIT, x.length, y.length); i++) {
    if (x[i] !== y[i]) break;
    prefix++;
  }
  return jaro + prefix * PREFIX_SCALE * (1 - jaro);
}

/**
 * Score two texts by the Jaccard overlap of their casefolded content tokens, with + and # and word-leading dots spelled out as words.
 *
 * @param a (string): the first text.
 * @param b (string): the second text.
 * @return (number): the overlap in [0, 1], 0 when either side has no tokens.
 */
export function tokenJaccard(a: string, b: string): number {
  const ta = surfaceOf(a).words;
  const tb = surfaceOf(b).words;
  if (!ta.size || !tb.size) return 0;
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared++;
  return shared / (ta.size + tb.size - shared);
}

const folded = (s: string): string => fold(ids.cleanName(s));

/**
 * Score two entity names lexically: the higher of folded Jaro-Winkler and token Jaccard.
 *
 * @param a (string): the first name.
 * @param b (string): the second name.
 * @return (number): the similarity in [0, 1].
 */
export function nameSimilarity(a: string, b: string): number {
  return scored(surfaceOf(a), surfaceOf(b), 0);
}

interface Surface {
  folded: string;
  length: number;
  counts: Map<string, number>;
  held: Set<string>;
  words: Set<string>;
}

const surfaceCache = new Map<string, Surface>();

/**
 * The folded form, character counts, and content tokens of a name, cached since similarity compares each often.
 *
 * @param name (string): the name or alias.
 * @return (Surface): the stripped folded form, its length in code points, the count of each of its code points, each code point with its occurrence number, and the casefolded content tokens with + and # spelled out as words.
 */
function surfaceOf(name: string): Surface {
  let hit = surfaceCache.get(name);
  if (hit === undefined) {
    const form = folded(name);
    const counts = new Map<string, number>();
    const held = new Set<string>();
    for (const char of form) {
      const nth = (counts.get(char) ?? 0) + 1;
      counts.set(char, nth);
      held.add(`${char}\u0000${nth}`);
    }
    hit = { folded: form, length: held.size, counts, held, words: nameTokens(ids.spellSymbols(ids.cleanName(name))) };
    if (surfaceCache.size >= FORMS_CACHE_LIMIT) surfaceCache.clear();
    surfaceCache.set(name, hit);
  }
  return hit;
}

/**
 * Score two names as nameSimilarity does, skipping Jaro-Winkler when too few characters are shared to reach floor.
 *
 * @param a (Surface): the first name's surface (see surfaceOf).
 * @param b (Surface): the second name's surface.
 * @param floor (number): the similarity that matters; a pair that cannot reach it may score lower than its similarity.
 * @return (number): the similarity, exact whenever it reaches the floor. Token overlap ignores word order, so for names that do not fold alike it counts at most the default threshold, below an exact match.
 */
function scored(a: Surface, b: Surface, floor: number): number {
  let shared = 0;
  for (const t of a.words) if (b.words.has(t)) shared++;
  let jaccard = a.words.size && b.words.size ? shared / (a.words.size + b.words.size - shared) : 0;
  if (a.folded !== b.folded) jaccard = Math.min(jaccard, DEFAULT_THRESHOLD);
  const need = a.folded === b.folded ? 0 : overlapNeeded(a.length, b.length, floor);
  if (need === null) return jaccard;
  let common = 0;
  for (const h of a.held) if (b.held.has(h)) common++;
  return common < need ? jaccard : Math.max(jaroWinkler(a.folded, b.folded), jaccard);
}

const ALL_DIGITS = new RegExp(`^[${DECIMAL_CLASS}]+$`, "u");
const ACRONYM_MAX = 4;
const HONORIFICS = new Set([
  "mr",
  "mrs",
  "ms",
  "miss",
  "mx",
  "dr",
  "prof",
  "professor",
  "sir",
  "dame",
  "lord",
  "lady",
  "rev",
]);
const NUMBERS = new RegExp(`[${DECIMAL_CLASS}]+[${LETTER_CLASS}]*`, "gu");
const DECIMAL_CHAR = new RegExp(`^[${DECIMAL_CLASS}]$`, "u");
const TRAILING_CAPITAL = new RegExp(
  `(?<=[${LETTER_CLASS}])(?<![${UPPERCASE_CLASS}])[${UPPERCASE_CLASS}](?![${LETTER_CLASS}])`,
  "gu",
);

/**
 * Report whether a folded word is a generational or regnal suffix (Jr, Sr, II to XXXIX) or a spelled symbol.
 *
 * @param word (string): the folded word token.
 * @return (boolean): true when the word must match for two names to merge by similarity.
 */
function isSuffix(word: string): boolean {
  return GENERATIONAL.has(word) || SYMBOL_WORDS.has(word) || (word.length > 1 && ROMAN.test(word));
}

/**
 * Collect the tokens that tell apart otherwise similar names: numbers, single letters, and suffixes.
 *
 * @param name (string): the entity name.
 * @return ([string[], string[], string[]]): the sorted digit runs, each with the letters right after it (4o, 3rd), the sorted single letters (single-letter words and a lone capital ending a word after a letter that is not a capital, as in CompanyA), and the sorted generational suffixes (Jr, Sr, II to XXXIX) and spelled-out symbols (plus for +, sharp for #, dot for a dot that starts a word).
 */
function distinguishers(name: string): [string[], string[], string[]] {
  const tokens = words(name);
  const digits = tokens.flatMap((t) => [...t.matchAll(NUMBERS)].map((m) => m[0])).sort(comparePy);
  const capitals = [...name.matchAll(TRAILING_CAPITAL)].map((m) => fold(m[0]));
  const letters = [...tokens.filter((t) => cpLen(t) === 1 && !DECIMAL_CHAR.test(t)), ...capitals].sort(comparePy);
  const suffixes = tokens.filter(isSuffix).sort(comparePy);
  return [digits, letters, suffixes];
}

/**
 * Split a name into its folded word tokens.
 *
 * @param name (string): the entity name.
 * @return (string[]): the folded letter and digit runs, in order.
 */
function words(name: string): string[] {
  return ids.wordRuns(ids.spellSymbols(folded(name)));
}

const gateCache = new Map<string, [string[], string[], string[]]>();

/**
 * The distinguishing tokens of a name, cached since the shortlist gate compares each name against many.
 *
 * @param name (string): the name or alias.
 * @return ([string[], string[], string[]]): the sorted digit runs, single-letter words, and suffixes (see distinguishers).
 */
function gateOf(name: string): [string[], string[], string[]] {
  let hit = gateCache.get(name);
  if (hit === undefined) {
    hit = distinguishers(name);
    if (gateCache.size >= FORMS_CACHE_LIMIT) gateCache.clear();
    gateCache.set(name, hit);
  }
  return hit;
}

/**
 * Report whether two folded words are close enough to be one word misspelled, not two words that start alike.
 *
 * @param a (string): the first word.
 * @param b (string): the second word.
 * @param threshold (number): the similarity to reach.
 * @return (boolean): true when Jaro similarity reaches the threshold, or Jaro-Winkler does and at most one letter in six of the longer word, or one letter of a shorter word, has no match in the other.
 */
function misspelled(a: string, b: string, threshold: number): boolean {
  if (jaroSimilarity(a, b) >= threshold) return true;
  const longest = Math.max(cpLen(a), cpLen(b));
  const left = Array.from(b);
  let shared = 0;
  for (const char of a) {
    const at = left.indexOf(char);
    if (at < 0) continue;
    left.splice(at, 1);
    shared++;
  }
  return longest - shared <= Math.max(1, Math.floor(longest / 6)) && jaroWinkler(a, b) >= threshold;
}

/**
 * Report whether every word has a counterpart among the other name's words: a word one of the two starts with, or one whose Jaro-Winkler similarity reaches the threshold.
 *
 * @param mine (string[]): the folded words that need a counterpart.
 * @param others (string[]): the other name's folded words.
 * @param threshold (number): the per-word similarity a counterpart needs.
 * @param strict (boolean): also require a similar word to pass misspelled.
 * @return (boolean): true when every word has a counterpart.
 */
function covered(mine: string[], others: string[], threshold: number, strict: boolean): boolean {
  const alike = (w: string, o: string): boolean =>
    strict ? misspelled(w, o, threshold) : jaroWinkler(w, o) >= threshold;
  return mine.every((w) => others.some((o) => w.startsWith(o) || o.startsWith(w) || alike(w, o)));
}

/**
 * Report whether one of two names has a word that the other lacks, read without an organization's legal form.
 *
 * @param a (string): the first name.
 * @param b (string): the second name.
 * @param threshold (number): the per-word similarity a counterpart needs.
 * @return (boolean): true when a word other than a corporate suffix or an initial before another word has no strict counterpart, unless the names only space the same letters differently.
 */
function extraWord(a: string, b: string, threshold: number): boolean {
  const [coreA, coreB] = [words(ids.canonicalName("company", a)), words(ids.canonicalName("company", b))];
  const needed = (core: string[]): string[] =>
    core.filter((w, i) => (cpLen(w) > 1 || i === core.length - 1) && !ids.ENTITY_SUFFIXES.has(w));
  return (
    coreA.join("") !== coreB.join("") &&
    !(covered(needed(coreA), coreB, threshold, true) && covered(needed(coreB), coreA, threshold, true))
  );
}

/**
 * Report whether two similar names carry different distinguishing tokens, so they must not merge by similarity. Names differ when their digit runs, each with the letters right after it, differ as multisets (Employee1 and Employee2, Project 12 and Project 13, GPT-4 and GPT-4o), when their generational suffixes (Jr, Sr, II to XXXIX) differ (Bobby Tables Jr and Bobby Tables, Henry VII and Henry VIII), when their + and # symbols or word-leading dots differ (C, C++, and C#; .NET and NET), when both have single letters and those differ (Model A and Model B, CompanyA and CompanyB), or when both have several words and a word of the shorter name (of either, at equal length) has no counterpart in the other, so Katherine Zorkfuzzy and Katherine Zorkdefault differ while Jon Smithers and Jonathan Smithers do not. A strict check, for a merge no LLM confirms, also tells apart one-word names and words that only start alike, so Austria and Australia differ while Microsoft and Microsft do not, and needs every word of both names but initials before another word and corporate suffixes to have a counterpart, so Windows 10 Pro and Windows 10 differ while John F Kennedy and John Kennedy, or Wal Mart Stores and Walmart Stores, do not.
 *
 * @param a (string): the first name.
 * @param b (string): the second name.
 * @param threshold (number): the per-word Jaro-Winkler similarity that counts as the same word.
 * @param strict (boolean): also require similar words to pass misspelled.
 * @return (boolean): true when a similarity or LLM merge between the names is not allowed.
 */
export function distinctNames(a: string, b: string, threshold: number = DEFAULT_THRESHOLD, strict = false): boolean {
  const wordsA = words(a);
  const wordsB = words(b);
  const [digitsA, lettersA, suffixesA] = distinguishers(a);
  const [digitsB, lettersB, suffixesB] = distinguishers(b);
  const same = (x: string[], y: string[]): boolean => x.length === y.length && x.every((t, i) => t === y[i]);
  if (!same(digitsA, digitsB) || !same(suffixesA, suffixesB)) return true;
  if (lettersA.length > 0 && lettersB.length > 0 && !same(lettersA, lettersB)) return true;
  if (wordsA.length === 1 && wordsB.length === 1) return strict && !misspelled(wordsA[0]!, wordsB[0]!, threshold);
  if (
    Math.min(wordsA.length, wordsB.length) > 1 &&
    ((wordsA.length <= wordsB.length && !covered(wordsA, wordsB, threshold, strict)) ||
      (wordsB.length <= wordsA.length && !covered(wordsB, wordsA, threshold, strict)))
  )
    return true;
  return strict && extraWord(a, b, threshold);
}

const candidateId = (candidate: ParsedEntityInput): string =>
  candidate.id || ids.entityId(ops.cleanText(candidate.type), ops.cleanText(candidate.name));

/**
 * Report whether an alias may merge two entities on its own in the default resolver. An alias that starts with a determiner or is written all in lowercase is kept on the entity for display and lookups, but does not trigger an alias or fuzzy merge by itself.
 *
 * @param alias (string): the cleaned alias.
 * @return (boolean): true when the alias may participate in default resolution.
 */
function mergeableAlias(alias: string): boolean {
  const parts = pySplit(alias);
  if (!parts.length || DETERMINERS.has(fold(parts[0]!))) return false;
  const cased = alias.replace(/[\u10d0-\u10ff]/gu, "");
  return cased !== cased.toLowerCase() || cased === cased.toUpperCase();
}

/**
 * Filter aliases to those allowed to trigger a default-resolver merge.
 *
 * @param aliases (readonly string[]): the entity's aliases.
 * @return (string[]): the mergeable aliases, cleaned, in order.
 */
function mergeableAliases(aliases: readonly string[]): string[] {
  return aliases.map(ids.cleanName).filter(mergeableAlias);
}

/**
 * Report whether any of the candidate's name and mergeable aliases matches the entity's name or one of its mergeable aliases.
 *
 * @param candidate (ParsedEntityInput): the candidate entity.
 * @param ent (Entity): the existing entity.
 * @return (boolean): true on a folded match.
 */
function surfaceMatch(candidate: ParsedEntityInput, ent: Entity): boolean {
  const forms = formsOf(ent.name, mergeableAliases(ent.aliases));
  return [...formsOf(candidate.name, mergeableAliases(candidate.aliases))].some((f) => forms.has(f));
}

/**
 * Join the first letter of each word of a name.
 *
 * @param name (string): the entity name.
 * @return (string): the initialism the name spells, folded.
 */
function initials(name: string): string {
  return words(name)
    .map((w) => [...w][0] ?? "")
    .join("");
}

/**
 * Report whether a name begins with an acronym's letters and then carries more words, as U.S. Steel does for US.
 *
 * @param name (string): the entity name.
 * @param initial (string): the folded acronym.
 * @return (boolean): true when the name's leading words spell the acronym and other words follow, corporate suffixes aside.
 */
function embeds(name: string, initial: string): boolean {
  const core = words(name).filter((w) => !ids.ENTITY_SUFFIXES.has(w));
  let spelled = "";
  for (const [i, word] of core.entries()) {
    spelled += word;
    if (!initial.startsWith(spelled)) return false;
    if (spelled === initial) return i < core.length - 1;
  }
  return false;
}

/**
 * Report whether a shared alias says too little to tie two differently named entities together: a corporate suffix or number, an uppercase acronym of at most four letters that no name spells, that both names spell out as their own initials, or that a longer name carries inside it, or a word or words that only part of a name holds when the names conflict. Honorifics such as Mr. and Dr. count for nothing in any of these.
 *
 * @param raw (string): the alias as written.
 * @param names ([string, string]): the two entities' names.
 * @return (boolean): true when the alias is generic.
 */
function genericAlias(raw: string, names: readonly [string, string]): boolean {
  const parts = words(raw);
  const core = parts.filter((w) => !HONORIFICS.has(w));
  if (core.every((w) => ids.ENTITY_SUFFIXES.has(w) || ALL_DIGITS.test(w))) return true;
  const initial = parts.join("");
  if (raw !== raw.toLowerCase() && raw === raw.toUpperCase() && cpLen(initial) <= ACRONYM_MAX) {
    const spelled = names.map((n) => initials(n) === initial || words(n).join("") === initial);
    const expanded = names.map((n) => initials(n) === initial && words(n).join("") !== initial);
    return !spelled.some(Boolean) || expanded.every(Boolean) || names.some((n) => embeds(n, initial));
  }
  const mine = new Set(core);
  const part = names.some((n) => {
    const theirs = new Set(words(n).filter((w) => !HONORIFICS.has(w)));
    return mine.size < theirs.size && [...mine].every((w) => theirs.has(w));
  });
  return part && distinctNames(names[0], names[1]);
}

/**
 * Report whether the surface forms two entities share are enough to merge them. A shared name always is. When only aliases are shared and the names differ, one alias must be specific to both.
 *
 * @param candidate (ParsedEntityInput): the candidate entity.
 * @param ent (Entity): the existing entity.
 * @return (boolean): true when the shared forms tie the entities together.
 */
function aliasBinds(candidate: ParsedEntityInput, ent: Entity): boolean {
  const theirs = formsOf(ent.name, mergeableAliases(ent.aliases));
  const shared = new Set(
    [...formsOf(candidate.name, mergeableAliases(candidate.aliases))].filter((f) => theirs.has(f)),
  );
  if (shared.size === 0) return false;
  const named = formsOf(candidate.name, [ent.name]);
  if ([...shared].some((f) => named.has(f))) return true;
  const names: [string, string] = [candidate.name, ent.name];
  return [...mergeableAliases(candidate.aliases), ...mergeableAliases(ent.aliases)].some(
    (raw) => shared.has(fold(pySplit(raw).join(" "))) && !genericAlias(raw, names),
  );
}

const FORMS_CACHE_LIMIT = 1 << 16;
const formsCache = new Map<string, ReadonlySet<string>>();

/**
 * The folded name and aliases of an entity, cached since resolution compares each one against many.
 *
 * @param name (string): the name.
 * @param aliases (readonly string[]): the aliases.
 * @param collapse (boolean): collapse internal whitespace for resolution, or preserve it for lookups.
 * @return (ReadonlySet<string>): the stripped, folded forms.
 */
function formsOf(name: string, aliases: readonly string[], collapse = true): ReadonlySet<string> {
  const key = [String(collapse), name, ...aliases].join("\u0000");
  let forms = formsCache.get(key);
  if (forms === undefined) {
    if (formsCache.size >= FORMS_CACHE_LIMIT) formsCache.clear();
    forms = new Set([name, ...aliases].map((f) => (collapse ? fold(pySplit(ids.cleanName(f)).join(" ")) : folded(f))));
    formsCache.set(key, forms);
  }
  return forms;
}

const overlaps = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => [...a].some((f) => b.has(f));

/**
 * The keys an entity is indexed under for the default resolver: its folded name, mergeable aliases, and external ids. Two entities share a key exactly when the default resolver's alias or external id signal can fire between them.
 *
 * @param name (string): the name.
 * @param aliases (readonly string[]): the aliases.
 * @param externalIds (Record<string, string>): the external ids.
 * @return (Set<string>): the keys.
 */
export function matchKeys(name: string, aliases: readonly string[], externalIds: Record<string, string>): Set<string> {
  const mergeable = mergeableAliases(aliases);
  const forms = [...new Set([...formsOf(name, mergeable), ...formsOf(name, mergeable, false)])].map((f) => `form:${f}`);
  return new Set([...forms, ...Object.entries(externalIds).map(([k, v]) => `xid:${dumps([k, v])}`)]);
}

/**
 * The keys a store indexes an entity under: its match keys, all folded forms, and its accent-free forms and id name for lookups.
 *
 * @param eid (string): the entity id.
 * @param name (string): the name.
 * @param aliases (readonly string[]): the aliases.
 * @param externalIds (Record<string, string>): the external ids.
 * @return (Set<string>): the keys.
 */
export function lookupKeys(
  eid: string,
  name: string,
  aliases: readonly string[],
  externalIds: Record<string, string>,
): Set<string> {
  const at = eid.indexOf(":");
  const allForms = [...new Set([...formsOf(name, aliases), ...formsOf(name, aliases, false)])];
  const forms = [...allForms, at < 0 ? "" : eid.slice(at + 1)];
  return new Set([
    ...matchKeys(name, aliases, externalIds),
    ...allForms.map((f) => `form:${f}`),
    ...forms.map((f) => `plain:${plain(f)}`),
  ]);
}

const noMatch = (): ResolutionDecision => ({ target_id: null, confidence: 0, reason: "no_match", matched: [] });

/**
 * Validate a number lies in the unit interval, optionally excluding zero.
 *
 * @param name (string): the parameter name for the message.
 * @param value (unknown): the value.
 * @param openLow (boolean): reject zero when true.
 */
function requireUnit(name: string, value: unknown, openLow: boolean): asserts value is number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ValidationError(`${name} must be a number, got ${typeName(value)}`, { field: name.split(" ")[0] });
  }
  if (value > 1 || value < 0 || (openLow && value === 0)) {
    throw new ValidationError(`${name} must be in ${openLow ? "(0, 1]" : "[0, 1]"}, got ${pyFloatRepr(value)}`, {
      field: name.split(" ")[0],
    });
  }
}

export interface DefaultResolverOptions {
  fuzzy?: boolean | undefined;
  threshold?: number | undefined;
}

export class DefaultResolver implements EntityResolver {
  readonly fuzzy: boolean;
  readonly threshold: number;

  /**
   * An LLM-free resolver: id, external id, and alias matches merge; lexical similarity merges when fuzzy.
   *
   * @param options (DefaultResolverOptions): fuzzy also merges same-type names at or above threshold, and within one batch.
   */
  constructor(options: DefaultResolverOptions = {}) {
    checkOptions("DefaultResolver", options, ["fuzzy", "threshold"]);
    const threshold = options.threshold ?? DEFAULT_THRESHOLD;
    requireUnit("threshold", threshold, true);
    this.fuzzy = Boolean(options.fuzzy);
    this.threshold = threshold;
  }

  get within_batch(): boolean {
    return this.fuzzy;
  }

  async resolve(candidate: ParsedEntityInput, existing: readonly Entity[]): Promise<ResolutionDecision> {
    return this.decide(candidate, existing);
  }

  /**
   * Score one existing entity as the candidate's merge target by the first signal that fires.
   *
   * @param candidate (ParsedEntityInput): the candidate entity.
   * @param ent (Entity): the existing entity.
   * @return ([number, string] | null): the confidence and reason, or null when no signal fires.
   */
  score(candidate: ParsedEntityInput, ent: Entity): [number, string] | null {
    return this.scorer(candidate)(ent);
  }

  /**
   * Score existing entities against one candidate, deriving the candidate's type, id, and forms once.
   *
   * @param candidate (ParsedEntityInput): the candidate entity.
   * @return ((ent: Entity) => [number, string] | null): score for one existing entity.
   */
  private scorer(candidate: ParsedEntityInput): (ent: Entity) => [number, string] | null {
    const ctype = ops.cleanText(candidate.type);
    const ckey = ops.entityTypeKey(ctype);
    const names = [candidate.name, ...mergeableAliases(candidate.aliases)];
    let derived: string | undefined;
    const cid = (): string => {
      derived ??= candidateId(candidate);
      return derived;
    };
    return (ent) => {
      const ekey = ops.entityTypeKey(ent.type);
      if (cid() === ent.id) return [1, "id"];
      if (
        Object.entries(ent.external_ids).some(
          ([key, value]) => Object.hasOwn(candidate.external_ids, key) && candidate.external_ids[key] !== value,
        )
      )
        return null;
      if (ckey === FALLBACK_KEY && ekey !== ckey) {
        return aliasBinds(candidate, ent) ? [ALIAS_CONFIDENCE, "alias"] : null;
      }
      if (Object.entries(ent.external_ids).some(([key, value]) => candidate.external_ids[key] === value)) {
        return [1, "external_id"];
      }
      if (aliasBinds(candidate, ent)) return [ALIAS_CONFIDENCE, "alias"];
      if (this.fuzzy && ekey === ckey) {
        const [similarity] = this.similarity(names, [ent.name, ...mergeableAliases(ent.aliases)]);
        if (similarity >= this.threshold) return [similarity, "similarity"];
      }
      return null;
    };
  }

  /**
   * Score the closest pair of surface forms that no distinguishing token keeps apart.
   *
   * @param names (readonly string[]): the candidate's name and aliases.
   * @param others (readonly string[]): the existing entity's name and aliases.
   * @return ([number, string[]]): the highest similarity of a pair that may merge and that pair, 0 and no pair when none may. Forms that fold alike belong to the alias signal and never score here.
   */
  private similarity(names: readonly string[], others: readonly string[]): [number, string[]] {
    const theirs = others.map((b) => [b, surfaceOf(b)] as const);
    const pair = [names[0]!, others[0]!] as const;
    let best = 0;
    let closest: string[] = [];
    for (const [i, a] of names.entries()) {
      const mine = surfaceOf(a);
      for (const [j, [b, form]] of theirs.entries()) {
        const sim = scored(mine, form, this.threshold);
        if (sim <= best || sim < this.threshold || mine.folded === form.folded) continue;
        if ((i && genericAlias(a, pair)) || (j && genericAlias(b, pair))) continue;
        if (!distinctNames(a, b, this.threshold, true)) [best, closest] = [sim, [a, b]];
      }
    }
    return [best, closest];
  }

  /**
   * The forms behind a match: the id, the external id as system=id, or the candidate's and the entity's form.
   *
   * @param candidate (ParsedEntityInput): the candidate entity.
   * @param ent (Entity): the entity it matched.
   * @param reason (string): the signal that fired.
   * @return (string[]): what matched.
   */
  private matched(candidate: ParsedEntityInput, ent: Entity, reason: string): string[] {
    if (reason === "id") return [ent.id];
    if (reason === "external_id") {
      const [key, value] = Object.entries(ent.external_ids)
        .sort(([a], [b]) => comparePy(a, b))
        .find(([k, v]) => candidate.external_ids[k] === v)!;
      return [`${key}=${value}`];
    }
    const mine = [candidate.name, ...mergeableAliases(candidate.aliases)];
    const theirs = [ent.name, ...mergeableAliases(ent.aliases)];
    if (reason === "similarity") return this.similarity(mine, theirs)[1];
    const formOf = (f: string): string => [...formsOf(f, [])][0]!;
    const own = new Set(mine.map(formOf));
    const shared = new Set(theirs.map(formOf).filter((f) => own.has(f)));
    const names: [string, string] = [candidate.name, ent.name];
    const named = names.filter((f) => shared.has(formOf(f)));
    const picks = named.length
      ? named
      : [...candidate.aliases, ...ent.aliases].filter((raw) => shared.has(formOf(raw)) && !genericAlias(raw, names));
    if (!picks.length) return [];
    const key = formOf(picks[0]!);
    return [mine, theirs].map((side) => side.find((f) => formOf(f) === key)!);
  }

  /**
   * Score every entity a signal ties to the candidate: highest confidence first, ties to the smallest id.
   *
   * @param candidate (ParsedEntityInput): the candidate entity.
   * @param existing (readonly Entity[]): the type-compatible entities it may merge into.
   * @return (Array<[number, string, string]>): the confidence, id, and reason of each match.
   */
  matches(candidate: ParsedEntityInput, existing: readonly Entity[]): Array<[number, string, string]> {
    const score = this.scorer(candidate);
    const found: Array<[number, string, string]> = [];
    for (const ent of existing) {
      const scored = score(ent);
      if (scored !== null) found.push([scored[0], ent.id, scored[1]]);
    }
    return found.sort((a, b) => b[0] - a[0] || comparePy(a[1], b[1]));
  }

  /**
   * Pick the merge target: highest confidence, ties to the lexicographically smallest id.
   *
   * Signal 3 (alias) matches any candidate surface form (name or alias) against any target surface form, so a candidate alias equal to two entities' names or aliases ties at the alias confidence and the smallest id wins. A fuzzy similarity compares every surface form of both sides too.
   *
   * @param candidate (ParsedEntityInput): the candidate entity.
   * @param existing (readonly Entity[]): the type-compatible entities it may merge into.
   * @return (ResolutionDecision): the decision, with target_id null when nothing matches.
   */
  decide(candidate: ParsedEntityInput, existing: readonly Entity[]): ResolutionDecision {
    const best = this.matches(candidate, existing)[0];
    if (best === undefined) return noMatch();
    const matched = this.matched(candidate, existing.find((e) => e.id === best[1])!, best[2]);
    return { target_id: best[1], confidence: best[0], reason: best[2], matched };
  }
}

export interface LLMResolverOptions {
  band?: readonly [number, number] | undefined;
  max_questions?: number | undefined;
}

/**
 * Render the yes/no question for one candidate and one existing entity.
 *
 * @param candidate (ParsedEntityInput): the candidate entity.
 * @param ent (Entity): the existing entity.
 * @return (string): the user prompt.
 */
function question(candidate: ParsedEntityInput, ent: Entity): string {
  const describe = (type: string, name: string, aliases: readonly string[]): string =>
    contextPayload(`${type} ${pyRepr(name)}${aliases.length ? ` (also known as ${aliases.join(", ")})` : ""}`);
  return (
    `Mention A: ${describe(candidate.type, candidate.name, candidate.aliases)}\n` +
    `Mention B: ${describe(ent.type, ent.name, ent.aliases)}\n` +
    "Do A and B name the same entity?"
  );
}

/**
 * Score one entity as a match for a looked up name, by the default resolver's id, alias and similarity signals.
 *
 * @param name (string): the cleaned name looked up.
 * @param form (string): its folded form.
 * @param bare (string): its folded form without accents.
 * @param ent (Entity): the stored entity.
 * @param fuzzy (boolean): also score similar names, as a fuzzy merge would.
 * @return (EntityMatch | null): the match, or null when nothing does.
 */
function lookupMatch(name: string, form: string, bare: string, ent: Entity, fuzzy: boolean): EntityMatch | null {
  const forms = formsOf(ent.name, ent.aliases, false);
  const eid = ids.entityId(ent.type, name);
  if (folded(ent.name) === form || eid === ent.id) return { entity: ent, score: 1, matched: "name" };
  if (forms.has(form)) return { entity: ent, score: 1, matched: "alias" };
  if (plain(ent.name) === bare || plain(eid) === plain(ent.id)) {
    return { entity: ent, score: ALIAS_CONFIDENCE, matched: "name" };
  }
  if ([...forms].some((f) => plain(f) === bare)) return { entity: ent, score: ALIAS_CONFIDENCE, matched: "alias" };
  if (fuzzy && !distinctNames(name, ent.name, DEFAULT_THRESHOLD, true)) {
    const score = nameSimilarity(name, ent.name);
    if (score >= DEFAULT_THRESHOLD) return { entity: ent, score, matched: "similarity" };
  }
  return null;
}

/**
 * The index keys a name lookup reads: the folded and accent-free name, and the id names it derives.
 *
 * @param name (string): the cleaned name looked up.
 * @param types (string[] | null): the types it derives ids under, or null for the plain and organisation rules.
 * @return (string[]): the keys.
 */
function lookupIndex(name: string, types: string[] | null): string[] {
  const slugs = (types ?? ["", "company"]).map((t) => ids.canonicalName(t, name));
  return [...new Set([`form:${fold(name)}`, ...[name, ...slugs].map((s) => `plain:${plain(s)}`)])].sort(comparePy);
}

/**
 * Rank the entities a name or an external id could mean, by the rules entity resolution merges with. An exact lookup reads the store's match key table when it has one; a fuzzy one, or a store without it, reads every entity in id order. An entity only removed or replaced sources state, with no current relation, is left out.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param name (string | null): the cleaned name to look up, or null to look up args.external_id.
 * @param args ({ type, fuzzy, limit, canonical, spellings, external_id }): the type to keep or null for every type, whether to also return names whose similarity reaches the default resolver threshold, the most matches to return, the schema type mapping, every type a stored entity can carry and still match the filter, and the system and id to match exactly when name is null.
 * @return (EntityMatch[]): the matches, highest score first, then declarations before call sites, then by id.
 */
export async function findEntities(
  runner: Runner,
  ns: string,
  name: string | null,
  args: {
    type: string | null;
    fuzzy: boolean;
    limit: number;
    canonical?: (type: string) => string;
    spellings?: (type: string) => string[];
    external_id?: [string, string] | null;
  },
): Promise<EntityMatch[]> {
  const { type, canonical, spellings } = args;
  const types = type === null ? null : (spellings?.(ops.cleanText(type)) ?? [canonical?.(type) ?? type]);
  const external = args.external_id ?? null;
  const form = name === null ? "" : fold(name);
  const bare = name === null ? "" : plain(name);
  const index = external === null ? lookupIndex(name!, types) : [`xid:${dumps(external)}`];
  const score = (ent: Entity): EntityMatch | null => {
    if (external === null) return lookupMatch(name!, form, bare, ent, args.fuzzy);
    const [system, value] = external;
    return Object.hasOwn(ent.external_ids, system) && ent.external_ids[system] === value
      ? { entity: ent, score: 1, matched: "external_id" }
      : null;
  };
  const key = (etype: string): string => ops.entityTypeKey(etype, canonical);
  const wanted = types && new Set(types.map(key));
  async function* candidates(): AsyncGenerator<Props[]> {
    if (runner.entitiesMatching && !args.fuzzy) {
      yield await runner.entitiesMatching(ns, index);
      return;
    }
    yield* ops.scanNodes(runner, ns, L_ENTITY);
  }
  const found: EntityMatch[] = [];
  for await (const rows of candidates()) {
    for (const ent of rows.map(decodeEntity)) {
      const hit = wanted !== null && !wanted.has(key(ent.type)) ? null : score(ent);
      if (hit !== null) found.push(hit);
    }
  }
  found.sort(
    (a, b) =>
      b.score - a.score ||
      Number(a.entity.type === "CallSite") - Number(b.entity.type === "CallSite") ||
      comparePy(a.entity.id, b.entity.id),
  );
  return ops.liveRanked(runner, ns, found, args.limit, (m) => m.entity.id);
}

/**
 * Compare two pair scores for picking a group's strongest pair: higher confidence, then external id, alias, similarity.
 *
 * @param a ([number, string]): the first confidence and reason.
 * @param b ([number, string]): the second confidence and reason.
 * @return (boolean): true when a is stronger than b.
 */
function stronger(a: [number, string], b: [number, string]): boolean {
  return a[0] > b[0] || (a[0] === b[0] && DUPLICATE_REASONS.indexOf(a[1]) < DUPLICATE_REASONS.indexOf(b[1]));
}

/**
 * Follow a union-find parent map to the root of an entity's group.
 *
 * @param parent (Map<string, string>): each joined id's parent.
 * @param eid (string): the entity id.
 * @return (string): the root id.
 */
function root(parent: Map<string, string>, eid: string): string {
  let at = eid;
  while ((parent.get(at) ?? at) !== at) at = parent.get(at)!;
  return at;
}

/**
 * For each entity of one type, the later ones with a name or alias pair that may reach the floor in similarity. A pair can reach it only when its digit runs and suffixes match (see distinctNames) and scored reaches it. Token Jaccard needs a share of the words and Jaro-Winkler a count of the characters (see overlapNeeded); with each name's words and characters ranked rarest first, two names that share that many share one of the first few, so only pairs sharing one of those are scored.
 *
 * @param bucket (Entity[]): the entities of one type, in id order.
 * @param floor (number): the similarity to reach.
 * @return (Generator<Set<number>>): for each entity in turn, the positions after it with a pair that may reach the floor.
 */
function* similarLater(bucket: Entity[], floor: number): Generator<Set<number>> {
  const forms = bucket.map((ent) =>
    [ent.name, ...mergeableAliases(ent.aliases)].map((name) => {
      const [digits, , suffixes] = distinguishers(name);
      return [JSON.stringify([digits, suffixes]), surfaceOf(name)] as const;
    }),
  );
  const lengths = new Set(forms.flatMap((tagged) => tagged.map(([, s]) => s.length)));
  const rarity = new Map<string, number>();
  const tokens = (tag: string, s: Surface): string[][] =>
    [s.words, s.held].map((toks) => [...toks].map((t) => `${tag}\u0001${t}`));
  for (const tagged of forms) {
    for (const [tag, s] of tagged) for (const t of tokens(tag, s).flat()) rarity.set(t, (rarity.get(t) ?? 0) + 1);
  }
  const postings = new Map<string, number[]>();
  const prefixes = forms.map((tagged, i) => {
    const mine = new Set<string>();
    for (const [tag, s] of floor <= 1 ? tagged : []) {
      const needs = [...lengths].map((m) => overlapNeeded(s.length, m, floor)).filter((n) => n !== null);
      const [words, held] = tokens(tag, s) as [string[], string[]];
      const pairs: Array<[string[], number]> = [
        [words, Math.max(1, Math.ceil(floor * words.length - SCORE_SLACK))],
        [held, needs.length ? Math.min(...needs) : 0],
      ];
      for (const [toks, need] of pairs) {
        if (!need) continue;
        toks.sort((a, b) => rarity.get(a)! - rarity.get(b)! || (a < b ? -1 : a > b ? 1 : 0));
        for (const t of toks.slice(0, Math.max(0, toks.length - need + 1))) mine.add(t);
      }
    }
    for (const t of mine) {
      const posting = postings.get(t);
      if (posting === undefined) postings.set(t, [i]);
      else posting.push(i);
    }
    return mine;
  });
  for (const [i, mine] of prefixes.entries()) {
    const near = new Set<number>();
    for (const t of mine) for (const j of postings.get(t)!) if (j > i) near.add(j);
    yield new Set(
      [...near].filter((j) =>
        forms[i]!.some(([ta, a]) => forms[j]!.some(([tb, b]) => ta === tb && scored(a, b, floor) >= floor)),
      ),
    );
  }
}

/**
 * The key of the id a stored entity's name derives under its type.
 *
 * @param ent (Entity): the stored entity.
 * @return (string): the key, shared by entities whose names derive one id.
 */
const derivedKey = (ent: Entity): string => `id:${ids.entityId(ent.type, ent.name)}`;

/**
 * Pair two stored entities whose names derive one id, as an alias match, unless their external ids conflict.
 *
 * @param a (Entity): the first entity.
 * @param b (Entity): the second entity.
 * @return ([number, string] | null): the alias confidence and reason, or null.
 */
function derivedPair(a: Entity, b: Entity): [number, string] | null {
  if (derivedKey(a) !== derivedKey(b)) return null;
  const conflict = Object.entries(a.external_ids).some(
    ([k, v]) => Object.hasOwn(b.external_ids, k) && b.external_ids[k] !== v,
  );
  return conflict ? null : [ALIAS_CONFIDENCE, "alias"];
}

/**
 * Group the stored entities a fuzzy default resolver would merge, reading every entity in id order. Two entities pair when their types are compatible and the resolver scores one against the other; a group is a connected set of pairs and takes the confidence and reason of its strongest pair. Placeholders never pair. The pair loop yields to the event loop every SCORE_SLICE_MS, so other calls keep running.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param resolver (DefaultResolver): the fuzzy resolver that scores each pair.
 * @param args ({ type, limit, schema, max_comparisons }): only entities whose type may merge with this cleaned type (null for every type), the most groups to return, the active schema for type compatibility, the most same-type name and alias pairs the similarity pass may compare (null for no bound), and a signal that stops the scoring at the next yield (null for none).
 * @return (DuplicateEntityGroup[]): the groups, highest confidence first, then by id.
 */
export async function duplicateEntities(
  runner: Runner,
  ns: string,
  resolver: DefaultResolver,
  args: {
    type: string | null;
    limit: number;
    schema: ParsedSchema | null;
    max_comparisons: number | null;
    signal: AbortSignal | null;
  },
): Promise<DuplicateEntityGroup[]> {
  args.signal?.throwIfAborted();
  const wanted = args.type === null ? null : compatibleTypes(args.type, args.schema);
  const buckets = new Map<string, Entity[]>();
  const pages = ops.scanNodes(runner, ns, L_ENTITY);
  for await (const rows of pages) {
    for (const ent of rows.map(decodeEntity)) {
      const tkey = ops.entityTypeKey(ent.type);
      if (ent.placeholder || (wanted !== null && !wanted.has(tkey))) continue;
      for (const key of [`type:${tkey}`, derivedKey(ent), ...matchKeys(ent.name, ent.aliases, ent.external_ids)]) {
        const bucket = buckets.get(key);
        if (bucket === undefined) buckets.set(key, [ent]);
        else bucket.push(ent);
      }
    }
  }
  if (args.max_comparisons !== null) {
    const typed = [...buckets].filter(([key]) => key.startsWith("type:")).map(([, bucket]) => bucket);
    const pairs = typed.reduce((sum, bucket) => {
      const names = bucket.map((ent) => 1 + ent.aliases.length);
      const total = names.reduce((a, n) => a + n, 0);
      return sum + (total * total - names.reduce((a, n) => a + n * n, 0)) / 2;
    }, 0);
    if (pairs > args.max_comparisons) {
      const largest = typed.reduce((most, bucket) => (bucket.length > most.length ? bucket : most));
      throw new ValidationError(
        `duplicate_entities would compare ${pairs} same-type name and alias pairs, more than max_comparisons ` +
          `${args.max_comparisons}; the largest type ${pyRepr(largest[0]!.type)} has ${largest.length} entities`,
        { code: "scan_too_large", field: "max_comparisons" },
      );
    }
  }
  const compatible = new Map<string, Set<string>>();
  const seen = new Set<string>();
  const parent = new Map<string, string>();
  const links: Array<[string, string, [number, string]]> = [];
  let slice = Date.now();
  const breathe = async (): Promise<void> => {
    await sleep(0);
    args.signal?.throwIfAborted();
    slice = Date.now();
  };
  const floor = resolver.fuzzy ? resolver.threshold : Number.POSITIVE_INFINITY;
  for (const [key, bucket] of buckets) {
    const typed = key.startsWith("type:");
    const at = new Map(bucket.map((ent, i) => [ent.id, i]));
    const similar = typed ? similarLater(bucket, floor) : null;
    for (const [i, a] of bucket.entries()) {
      if (!typed && !compatible.has(a.type)) compatible.set(a.type, compatibleTypes(a.type, args.schema));
      let later = bucket.slice(i + 1);
      if (similar !== null) {
        if (Date.now() - slice >= SCORE_SLICE_MS) await breathe();
        const near = similar.next().value as Set<number>;
        for (const k of [derivedKey(a), ...matchKeys(a.name, a.aliases, a.external_ids)]) {
          for (const e of buckets.get(k)!) if ((at.get(e.id) ?? -1) > i) near.add(at.get(e.id)!);
        }
        later = [...near].sort((x, y) => x - y).map((j) => bucket[j]!);
      }
      for (const b of later) {
        if (Date.now() - slice >= SCORE_SLICE_MS) await breathe();
        if (!typed) {
          const bkey = ops.entityTypeKey(b.type);
          const pair = JSON.stringify([a.id, b.id]);
          if (bkey === ops.entityTypeKey(a.type) || !compatible.get(a.type)!.has(bkey) || seen.has(pair)) continue;
          seen.add(pair);
        }
        const hit = resolver.score(a, b) ?? derivedPair(a, b);
        if (hit === null) continue;
        links.push([a.id, b.id, hit]);
        const [ra, rb] = [root(parent, a.id), root(parent, b.id)].sort(comparePy) as [string, string];
        parent.set(rb, ra);
      }
    }
  }
  const members = new Map<string, Set<string>>();
  const best = new Map<string, [number, string]>();
  for (const [aId, bId, hit] of links) {
    const top = root(parent, aId);
    const ids = members.get(top) ?? new Set<string>();
    members.set(top, ids.add(aId).add(bId));
    const held = best.get(top);
    if (held === undefined || stronger(hit, held)) best.set(top, hit);
  }
  const groups = [...members].map(([top, ids]) => ({
    entities: [...ids].sort(comparePy),
    reason: best.get(top)![1] as DuplicateEntityGroup["reason"],
    confidence: best.get(top)![0],
  }));
  groups.sort((a, b) => b.confidence - a.confidence || comparePy(a.entities[0]!, b.entities[0]!));
  return groups.slice(0, args.limit);
}

export class LLMResolver implements EntityResolver {
  readonly within_batch = true;
  readonly band: readonly [number, number];
  readonly max_questions: number;
  private readonly llm: LLMClient;
  private readonly lexical: DefaultResolver;

  /**
   * A resolver that asks the LLM a yes/no question for same-type names in a middle similarity band. Names whose digit runs or single-letter words differ, or whose words have no counterpart within the band's bottom, are never merged by similarity or asked about (see distinctNames).
   *
   * @param llm (LLMArg): the LLM to ask.
   * @param options (LLMResolverOptions): band [low, high), where low <= score < high is asked, and max_questions per candidate.
   */
  constructor(llm: LLMArg, options: LLMResolverOptions = {}) {
    checkOptions("LLMResolver", options, ["band", "max_questions"]);
    const client = resolveLlm(llm);
    if (client === null)
      throw new ValidationError("LLMResolver needs an LLM; pass an LLMConfig or an LLMClient", {
        code: "llm_required",
      });
    const band = options.band ?? DEFAULT_BAND;
    if (!Array.isArray(band) || band.length !== 2) {
      throw new ValidationError(`band must be a (low, high) pair, got ${pyRepr(band)}`);
    }
    const [low, high] = band;
    requireUnit("band low", low, false);
    requireUnit("band high", high, true);
    if (!(low < high)) throw new ValidationError(`band low must be below band high, got ${pyRepr(band)}`);
    const maxQuestions = options.max_questions ?? MAX_QUESTIONS;
    requireInt("max_questions", maxQuestions);
    if (maxQuestions < 1)
      throw new ValidationError(`max_questions must be >= 1, got ${maxQuestions}`, { field: "max_questions" });
    this.llm = client;
    this.band = [low, high];
    this.max_questions = maxQuestions;
    this.lexical = new DefaultResolver({ fuzzy: true, threshold: high });
  }

  /**
   * Decide lexically, then ask the LLM about same-type names in the band, highest similarity first.
   *
   * @param candidate (ParsedEntityInput): the candidate entity.
   * @param existing (readonly Entity[]): the type-compatible entities it may merge into.
   * @return (ResolutionDecision): the decision, with reason "llm" when the LLM confirmed it.
   */
  async resolve(candidate: ParsedEntityInput, existing: readonly Entity[]): Promise<ResolutionDecision> {
    const decision = this.lexical.decide(candidate, existing);
    if (decision.target_id !== null) return decision;
    const [low, high] = this.band;
    const ckey = ops.entityTypeKey(candidate.type);
    const band = existing
      .filter((ent) => ops.entityTypeKey(ent.type) === ckey && !distinctNames(candidate.name, ent.name, low))
      .map((ent) => [nameSimilarity(candidate.name, ent.name), ent] as const)
      .filter(([s]) => low <= s && s < high)
      .sort((p, q) => q[0] - p[0] || comparePy(p[1].id, q[1].id));
    for (const [similarity, ent] of band.slice(0, this.max_questions)) {
      const answer = await traced("selfgraph.llm", llmAttributes("resolution", this.llm), () =>
        this.llm.generate({ system: LLM_SYSTEM, user: question(candidate, ent), output: SameEntity }),
      );
      const parsed = SameEntity.safeParse(answer);
      if (!parsed.success) {
        throw new ExtractionError("LLM client returned an invalid result for the resolver: same must be a boolean", {
          code: "invalid_llm_output",
          field: "same",
        });
      }
      if (parsed.data.same)
        return { target_id: ent.id, confidence: similarity, reason: "llm", matched: [candidate.name, ent.name] };
    }
    return noMatch();
  }
}

/**
 * Reject a resolver argument that is neither a mode name nor an object with a resolve method.
 *
 * @param value (unknown): the resolver argument.
 */
export function requireResolver(value: unknown): void {
  if (typeof value === "string") {
    requireMode("resolver", value, RESOLVER_MODES);
    return;
  }
  if (typeof (value as { resolve?: unknown } | null)?.resolve !== "function") {
    throw new ValidationError(
      `resolver must be 'exact', 'default', 'fuzzy', 'llm', or an EntityResolver, got ${typeName(value)}`,
      { field: "resolver" },
    );
  }
}

/**
 * Turn a resolver argument into a resolver, or null for exact matching.
 *
 * @param value (EntityResolver | ResolverMode): "exact", "default", "fuzzy", "llm", or an EntityResolver.
 * @param llm (LLMClient | null): the graph's LLM, needed for "llm".
 * @return (EntityResolver | null): the resolver, or null for "exact".
 */
function asResolver(value: EntityResolver | ResolverMode, llm: LLMClient | null): EntityResolver | null {
  requireResolver(value);
  if (value === "exact") return null;
  if (value === "default") return new DefaultResolver();
  if (value === "fuzzy") return new DefaultResolver({ fuzzy: true });
  if (value === "llm") {
    if (llm === null) {
      throw needsLlm("resolver 'llm'");
    }
    return new LLMResolver(llm);
  }
  return value;
}

/**
 * Build a resolver from a mode or an object, lowering a mode to the cost cap.
 *
 * @param value (EntityResolver | ResolverMode): the mode name or a resolver object.
 * @param llm (LLMClient | null): the graph's LLM, needed for "llm".
 * @param maxTier (Level): the cost cap.
 * @return ([string, EntityResolver | null]): the tier name, "custom" for an object, and the resolver.
 */
export function resolverFor(
  value: EntityResolver | ResolverMode,
  llm: LLMClient | null,
  maxTier: Level,
): [string, EntityResolver | null] {
  if (typeof value !== "string") return ["custom", asResolver(value, llm)];
  requireResolver(value);
  const tier = clamp("resolution", value, maxTier) as ResolverMode;
  return [tier, asResolver(tier, llm)];
}

/**
 * The case-folded entity type keys a type may merge with: itself, plus schema ancestors, descendants, and aliases.
 *
 * @param etype (string): the cleaned entity type.
 * @param schema (ParsedSchema | null): the active schema.
 * @return (Set<string>): the compatible case-folded type keys.
 */
function compatibleTypes(etype: string, schema: ParsedSchema | null): Set<string> {
  const out = new Set([ops.entityTypeKey(etype)]);
  if (schema === null) return out;
  const index = entityIndex(schema);
  const own = index.get(canonicalEntityType(etype, schema));
  if (own === undefined) return out;
  const related = new Set([...lineage(own, index)].map((t) => t.name));
  for (const ent of schema.entities) {
    if ([...lineage(ent, index)].some((t) => t.name === own.name)) related.add(ent.name);
  }
  for (const ent of schema.entities) {
    if (related.has(ent.name)) {
      for (const name of [ent.name, ...ent.aliases]) out.add(ops.entityTypeKey(name));
    }
  }
  return out;
}

export interface ManualMerge {
  note?: string | null | undefined;
  actor?: string | null | undefined;
  dry_run?: boolean | undefined;
}

type Absorbed = [aliases: string[], externalIds: string[], properties: string[], replaced: string[]];

interface PendingMerge {
  absorbed_id: string;
  survivor_id: string;
  candidate: ParsedEntityInput;
  decision: { confidence: number; reason: string; matched: string[] };
  added_aliases: string[];
  replaced_aliases: string[];
  added_external_ids: string[];
  added_properties: string[];
  rewrites: MergeRewrite[];
}

/**
 * Record the aliases, external id keys, and property keys a fold added to the survivor, and what it respelled.
 *
 * @param merge (PendingMerge): the merge, updated in place.
 * @param added (Absorbed): what absorbInto returned.
 */
function noteAdded(merge: PendingMerge, added: Absorbed): void {
  merge.added_aliases.push(...added[0]);
  merge.replaced_aliases.push(...added[3]);
  merge.added_external_ids.push(...added[1]);
  merge.added_properties.push(...added[2]);
}

export interface Resolution {
  facts: ParsedExtraction;
  merges: PendingMerge[];
  warnings: InsertWarning[];
  /** Each written relation's statements, by statementKey (see statementsOf). */
  via?: Map<string, Set<string>>;
  /** The statements behind each entity's evidence, by entity id: direct, or the ids of the merges that redirected into it. */
  entity_via?: Map<string, Set<string>>;
  /** What the inputs stated of each entity, by entity id, before a merge gave its target's values to them. */
  entity_stated?: Map<string, ops.StatedValues>;
  /** Each dropped rewrite with the evidence its relation stated, which saveMerges completes with the insert's source evidence. */
  held?: Array<[MergeRewrite, ParsedRelationInput["evidence"]]>;
  /** Each fuzzy candidate, its target, another entity it also matched, and that match's confidence and reason, for mergeBridges. */
  bridges?: Array<[string, string, string, number, string]>;
}

const statementKey = (rel: ParsedRelationInput): string =>
  dumps([ridOf(rel), dumpRelation(rel), rel.evidence as unknown as JsonObject[]]);

/**
 * The statements behind one resolved relation, for the evidence it records (see ops.evidenceVia).
 *
 * A relation the merges rewrote is recorded under the ids of those merges, so an unmerge moves exactly that evidence; one stated directly is recorded as direct. Inputs that resolve to the same relation with the same evidence write the same records, so each record lists all of their statements.
 *
 * @param resolution (Resolution): the resolution the insert planned.
 * @param rel (ParsedRelationInput): a relation of its facts.
 * @return (string[]): the statements.
 */
export function statementsOf(resolution: Resolution, rel: ParsedRelationInput): string[] {
  return resolution.via?.size ? [...(resolution.via.get(statementKey(rel)) ?? [ops.DIRECT])] : [ops.DIRECT];
}

/**
 * Report whether resolving merged or rewrote anything.
 *
 * @param resolution (Resolution): the resolution the insert planned.
 * @return (boolean): false when its facts are the insert's own.
 */
export function changedFacts({ merges, via, entity_via, held, bridges }: Resolution): boolean {
  return Boolean(merges.length || via?.size || entity_via?.size || held?.length || bridges?.length);
}

const ridOf = (rel: ParsedRelationInput): string => rel.id || ids.relationId(rel.from_entity, rel.type, rel.to_entity);
const pidOf = (p: ParsedPreferenceInput): string =>
  p.id || ids.preferenceId(p.subject_entity, p.stance, p.key, p.value_entity);
const tidOf = (d: ParsedDecisionTraceInput): string => d.id || ids.decisionId(d.actor_entity, d.title);

/**
 * Whether a decision an unmerge puts back is the stored one it reads, not another that the merge joined to it.
 *
 * @param rw (MergeRewrite): the decision's rewrite.
 * @param original (ParsedDecisionTraceInput): the decision before the merge.
 * @return (boolean): true when the stored values are the decision's own.
 */
function isOwnRewrite(rw: MergeRewrite, original: ParsedDecisionTraceInput): boolean {
  return !rw.existed || tidOf(original) === rw.id;
}

const isoOrNull = (d: Date | null): string | null => (d === null ? null : jsonIso(d));

const dumpEntity = (e: ParsedEntityInput): JsonObject => ({
  id: e.id,
  type: e.type,
  name: e.name,
  aliases: [...e.aliases],
  external_ids: { ...e.external_ids },
  properties: { ...e.properties },
});

/**
 * Fold a repeat of a merged candidate into the input recorded for it, as an upsert of the absorbed id would.
 *
 * @param base (ParsedEntityInput): the absorbed input recorded so far.
 * @param ent (ParsedEntityInput): the repeated candidate.
 * @return (ParsedEntityInput): the input unmerge restores, keeping the recorded name and taking the repeat's aliases, external ids, and properties.
 */
function foldAbsorbed(base: ParsedEntityInput, ent: ParsedEntityInput): ParsedEntityInput {
  return {
    ...base,
    aliases: ops.aliasList(base.name, [...base.aliases, ...ent.aliases, ent.name]),
    external_ids: { ...base.external_ids, ...ent.external_ids },
    properties: ops.mergeProps(base.properties, ent.properties),
  };
}

const dumpRelation = (r: ParsedRelationInput): JsonObject => ({
  id: r.id,
  from_entity: r.from_entity,
  type: r.type,
  to_entity: r.to_entity,
  properties: { ...r.properties },
  event_time: isoOrNull(r.event_time),
});

const dumpPreference = (p: ParsedPreferenceInput): JsonObject => ({
  id: p.id,
  subject_entity: p.subject_entity,
  stance: p.stance,
  key: p.key,
  value_entity: p.value_entity,
  about_entity: p.about_entity,
  strength: p.strength,
  properties: { ...p.properties },
  event_time: isoOrNull(p.event_time),
});

const dumpDecision = (d: ParsedDecisionTraceInput): JsonObject => ({
  id: d.id,
  title: d.title,
  steps: [...d.steps],
  actor_entity: d.actor_entity,
  summary: d.summary,
  rationale: d.rationale,
  outcome_entity: d.outcome_entity,
  alternative_entities: [...d.alternative_entities],
  status: d.status,
  event_time: isoOrNull(d.event_time),
});

/**
 * An in-memory entity for a batch input, so later candidates can match it.
 *
 * @param ent (ParsedEntityInput): the input.
 * @param eid (string): its id.
 * @param etype (string): its cleaned type.
 * @param ename (string): its cleaned name.
 * @param at (Date): the insert time.
 * @return (Entity): the view.
 */
function viewOf(ent: ParsedEntityInput, eid: string, etype: string, ename: string, at: Date): Entity {
  return {
    outcome: null,
    id: eid,
    type: etype,
    name: ename,
    aliases: ops.aliasList(ename, ent.aliases),
    external_ids: { ...ent.external_ids },
    properties: { ...ent.properties },
    warnings: [],
    source_count: 0,
    created_at: at,
    updated_at: at,
    relevance: null,
    relevance_at: null,
    placeholder: false,
  };
}

/**
 * Fold an input into an in-memory view; a merge only fills keys the view lacks, so the survivor's values win.
 *
 * @param view (Entity): the target view, updated in place.
 * @param ent (ParsedEntityInput): the input being folded in.
 * @param ename (string): the input's cleaned name.
 * @param merge (boolean): fold as a merge (fill missing keys only) rather than as an upsert of the same id (input wins).
 * @return (Absorbed): the aliases, external id keys, and property keys the view did not have, and its own aliases that a capitalized spelling replaced.
 */
function absorbInto(view: Entity, ent: ParsedEntityInput, ename: string, merge = true): Absorbed {
  const names = ops.aliasList(view.name, [...view.aliases, ename, ...ent.aliases]);
  const aliases = names.filter((f) => !view.aliases.includes(f));
  const replaced = view.aliases.filter((f) => !names.includes(f));
  const external = Object.keys(ent.external_ids).filter((k) => !Object.hasOwn(view.external_ids, k));
  const given = ops.canonProps(ent.properties);
  const props = Object.keys(given).filter((k) => !Object.hasOwn(view.properties, k) && given[k] !== null);
  view.aliases = names;
  if (merge) {
    view.external_ids = { ...view.external_ids, ...Object.fromEntries(external.map((k) => [k, ent.external_ids[k]!])) };
    view.properties = { ...view.properties, ...Object.fromEntries(props.map((k) => [k, given[k]!])) };
  } else {
    view.external_ids = { ...view.external_ids, ...ent.external_ids };
    view.properties = ops.mergeProps(view.properties, ent.properties);
  }
  return [aliases, external, props, replaced];
}

/**
 * The input that folds a merged candidate into its target through the normal upsert alias path.
 *
 * @param ent (ParsedEntityInput): the candidate, already folded into the target view.
 * @param target (Entity): the target view, whose values win for every key the candidate shares with it.
 * @return (ParsedEntityInput): an input with the target's id, name, and type, the candidate's surface forms as aliases, and the target's values for the candidate's external id and property keys.
 */
function redirect(ent: ParsedEntityInput, target: Entity): ParsedEntityInput {
  return parseOrThrow(
    EntityInput,
    {
      id: target.id,
      type: target.type,
      name: target.name,
      aliases: [...ent.aliases, ent.name],
      external_ids: Object.fromEntries(Object.keys(ent.external_ids).map((k) => [k, target.external_ids[k]!])),
      properties: Object.fromEntries(
        Object.keys(ent.properties)
          .filter((k) => Object.hasOwn(target.properties, k))
          .map((k) => [k, target.properties[k]!]),
      ),
    },
    "entity",
  );
}

/**
 * Find the first external id key the two sides give unequal values for.
 *
 * @param incoming (Record<string, string>): the arriving mention's external ids.
 * @param held (Record<string, string>): the external ids already recorded for the entity.
 * @return ([string, string, string] | null): the clashing key with its held and incoming values, or null when none clash.
 */
function externalIdClash(
  incoming: Record<string, string>,
  held: Record<string, string>,
): [string, string, string] | null {
  for (const [key, value] of Object.entries(incoming)) {
    if (Object.hasOwn(held, key) && held[key] !== value) return [key, held[key]!, value];
  }
  return null;
}

/**
 * Refuse an upsert whose external ids disagree with the entity it would land on.
 *
 * @param eid (string): the entity id the conflicting mention derived.
 * @param index (number): the mention's position in the insert's entity list.
 * @param clash ([string, string, string]): the clashing key with its held and incoming values.
 * @return (never): always throws a ValidationError with code external_id_conflict.
 */
function rejectExternalIdClash(eid: string, index: number, clash: [string, string, string]): never {
  const [key, held, incoming] = clash;
  throw new ValidationError(
    `entity ${pyRepr(eid)} already has external id ${key}=${pyRepr(held)}; this insert sets ${key}=${pyRepr(incoming)}. ` +
      "External ids are stable handles, so these are not the same entity.",
    { code: "external_id_conflict", field: `entities[${index}].external_ids.${key}` },
  );
}

const overlapCache = new Map<string, number | null>();

/**
 * The fewest shared characters two folded names of these lengths need for Jaro-Winkler to reach the floor. The bound takes no transpositions and the longest prefix bonus, so a pair sharing fewer characters scores below it.
 *
 * @param la (number): the first name's length in code points.
 * @param lb (number): the second name's length in code points.
 * @param floor (number): the similarity to reach.
 * @return (number | null): the shared character count, or null when no pair of these lengths can reach the floor.
 */
function overlapNeeded(la: number, lb: number, floor: number): number | null {
  const key = `${la},${lb},${floor}`;
  const hit = overlapCache.get(key);
  if (hit !== undefined) return hit;
  const bonus = Math.min(PREFIX_LIMIT, la, lb) * PREFIX_SCALE;
  let need: number | null = null;
  for (let shared = 1; shared <= Math.min(la, lb); shared++) {
    const jaro = (shared / la + shared / lb + 1) / 3;
    if (jaro + bonus * (1 - jaro) >= floor - SCORE_SLACK) {
      need = shared;
      break;
    }
  }
  if (overlapCache.size >= FORMS_CACHE_LIMIT) overlapCache.clear();
  overlapCache.set(key, need);
  return need;
}

/**
 * The lowest name similarity a built-in resolver acts on, so only entities that can reach it are offered.
 *
 * @param resolver (EntityResolver): the resolver.
 * @return (number | null): the floor, infinity when it never scores similarity, or null for a resolver of the caller's own, which is offered every compatible entity.
 */
function shortlistFloor(resolver: EntityResolver): number | null {
  if (resolver instanceof LLMResolver && resolver.constructor === LLMResolver) return resolver.band[0];
  if (resolver instanceof DefaultResolver && resolver.constructor === DefaultResolver) {
    return resolver.fuzzy ? resolver.threshold : Number.POSITIVE_INFINITY;
  }
  return null;
}

const add = <K, V>(map: Map<K, Set<V>>, key: K, value: V): void => {
  const held = map.get(key);
  if (held === undefined) map.set(key, new Set([value]));
  else held.add(value);
};
const charKey = (tkey: string, length: number, char: string, nth: number): string =>
  [tkey, length, char, nth].join("\u0000");
const GATE_SCAN_LIMIT = 256;

/**
 * Report whether the multiset overlap of two character counts reaches a bound, stopping as soon as it does.
 *
 * @param counts (Map<string, number>): the candidate's character counts.
 * @param other (Map<string, number>): the indexed entity's character counts.
 * @param need (number): the overlap to reach.
 * @return (boolean): true when the overlap is at least need.
 */
function overlapReaches(counts: Map<string, number>, other: Map<string, number>, need: number): boolean {
  let total = 0;
  for (const [char, n] of counts) {
    total += Math.min(n, other.get(char) ?? 0);
    if (total >= need) return true;
  }
  return false;
}

export class Offers {
  readonly entities = new Map<string, Entity>();
  private readonly types = new Map<string, string>();
  private readonly pooled = new Set<string>();
  private readonly order = new Map<string, number>();
  private readonly byType = new Map<string, Set<string>>();
  private readonly byKey = new Map<string, Set<string>>();
  private readonly byWord = new Map<string, Set<string>>();
  private readonly byGate = new Map<string, Set<string>>();
  private readonly gateLetters = new Map<string, string[]>();
  private readonly byChar = new Map<string, Set<string>>();
  private readonly lengths = new Map<string, Set<number>>();
  private readonly counts = new Map<string, [string, Map<string, number>]>();

  /**
   * Index the stored and batch entities a candidate may merge into, by type, match key, word, and character.
   *
   * @param key ((etype: string) => string): the batch's cached entity type key.
   * @param similarNames (boolean): false leaves out the word and character indexes, for a resolver that scores no names.
   */
  constructor(
    private readonly key: (etype: string) => string,
    private readonly similarNames = true,
  ) {}

  /**
   * Index an entity, or index it again under the aliases and external ids a fold added to it.
   *
   * @param ent (Entity): the entity.
   * @param pooled (boolean): it is stored rather than earlier in the batch; read only on its first add.
   */
  add(ent: Entity, pooled = false): void {
    for (const match of matchKeys(ent.name, ent.aliases, ent.external_ids)) add(this.byKey, match, ent.id);
    if (!this.entities.has(ent.id)) {
      this.entities.set(ent.id, ent);
      this.types.set(ent.id, this.key(ent.type));
      this.order.set(ent.id, this.order.size);
      if (pooled) this.pooled.add(ent.id);
      add(this.byType, this.types.get(ent.id)!, ent.id);
    }
    if (!this.similarNames) return;
    const tkey = this.types.get(ent.id)!;
    for (const surface of [ent.name, ...ent.aliases]) {
      const at = `${ent.id}\u0000${surface}`;
      if (this.counts.has(at)) continue;
      const { counts, length, words } = surfaceOf(surface);
      for (const word of words) add(this.byWord, `${tkey}\u0000${word}`, ent.id);
      const [digits, letters, suffixes] = gateOf(surface);
      add(this.byGate, `${tkey}\u0000${JSON.stringify([digits, suffixes])}`, at);
      this.gateLetters.set(at, letters);
      this.counts.set(at, [ent.id, counts]);
      add(this.lengths, tkey, length);
      for (const [char, n] of counts.size ? counts : new Map([["", 1]])) {
        for (let nth = 1; nth <= n; nth++) add(this.byChar, charKey(tkey, length, char, nth), at);
      }
    }
  }

  /**
   * The entities of one type whose name or an alias can reach the floor in similarity to a name. Token Jaccard needs a shared word, and Jaro-Winkler needs enough shared characters (see overlapNeeded), so an entity with neither is left out. With gate set, entities whose distinguishing tokens differ are left out too: the default resolver's distinctNames rejects them before it ever scores similarity.
   *
   * @param name (string): the candidate's name.
   * @param tkey (string): the type key.
   * @param floor (number): the similarity to reach.
   * @param gate (boolean): also require equal distinguishing tokens, as the default fuzzy resolver does.
   * @return (Set<string>): the entity ids, a superset of those that reach the floor.
   */
  similar(name: string, tkey: string, floor: number, gate = false): Set<string> {
    if (floor > 1) return new Set();
    let allowed: Set<string> | null = null;
    if (gate) {
      const [digits, letters, suffixes] = gateOf(name);
      allowed = new Set<string>();
      for (const at of this.byGate.get(`${tkey}\u0000${JSON.stringify([digits, suffixes])}`) ?? []) {
        const theirs = this.gateLetters.get(at)!;
        if (
          !letters.length ||
          !theirs.length ||
          (theirs.length === letters.length && theirs.every((t, i) => letters[i] === t))
        )
          allowed.add(this.counts.get(at)![0]);
      }
      if (!allowed.size) return new Set();
    }
    const { counts, length, words } = surfaceOf(name);
    if (floor <= 0) {
      const out = new Set(this.byType.get(tkey));
      return allowed !== null ? new Set([...out].filter((eid) => allowed.has(eid))) : out;
    }
    if (allowed !== null && allowed.size <= GATE_SCAN_LIMIT) {
      const out = new Set<string>();
      for (const eid of allowed) {
        let sharedWord = false;
        for (const word of words) {
          if (this.byWord.get(`${tkey}\u0000${word}`)?.has(eid)) {
            sharedWord = true;
            break;
          }
        }
        if (sharedWord) {
          out.add(eid);
          continue;
        }
        const ent = this.entities.get(eid)!;
        for (const surface of [ent.name, ...ent.aliases]) {
          const theirs = this.counts.get(`${eid}\u0000${surface}`)?.[1];
          if (theirs === undefined) continue;
          const other = surfaceOf(surface).length;
          if (!other && !length) {
            out.add(eid);
            break;
          }
          const need = other ? overlapNeeded(length, other, floor) : null;
          if (need !== null && overlapReaches(counts, theirs, need)) {
            out.add(eid);
            break;
          }
        }
      }
      return out;
    }
    const out = new Set<string>();
    for (const word of words) {
      for (const eid of this.byWord.get(`${tkey}\u0000${word}`) ?? []) out.add(eid);
    }
    if (!length) {
      for (const at of this.byChar.get(charKey(tkey, 0, "", 1)) ?? []) out.add(this.counts.get(at)![0]);
    } else {
      const held = [...counts].flatMap(([char, n]) => Array.from({ length: n }, (_, i) => [char, i + 1] as const));
      for (const other of this.lengths.get(tkey) ?? []) {
        const need = other ? overlapNeeded(length, other, floor) : null;
        if (need === null) continue;
        const postings = held
          .map(([char, nth]) => this.byChar.get(charKey(tkey, other, char, nth)) ?? new Set<string>())
          .sort((a, b) => a.size - b.size)
          .slice(0, length - need + 1);
        const seen = new Set<string>();
        for (const posting of postings) {
          for (const at of posting) {
            if (seen.has(at)) continue;
            seen.add(at);
            const [eid, theirs] = this.counts.get(at)!;
            if (overlapReaches(counts, theirs, need)) out.add(eid);
          }
        }
      }
    }
    return allowed !== null ? new Set([...out].filter((eid) => allowed.has(eid))) : out;
  }

  /**
   * The entities offered to the resolver for one candidate: stored ones in id order, then batch ones. A built-in resolver gets only the entities that share a match key with the candidate or whose name can reach its similarity floor, the only ones it can choose; a resolver of the caller's own gets every compatible one.
   *
   * @param ent (ParsedEntityInput): the candidate.
   * @param compatible (Set<string>): the type keys it may merge with.
   * @param fallback (boolean): it has the fallback type, so a surface match of any type is offered too.
   * @param within (boolean): batch entities of a compatible type are offered.
   * @param floor (number | null): the resolver's similarity floor, or null to offer every compatible entity.
   * @param gate (boolean): also require equal distinguishing tokens in the similarity shortlist.
   * @return (Entity[]): the offered entities.
   */
  offer(
    ent: ParsedEntityInput,
    compatible: Set<string>,
    fallback: boolean,
    within: boolean,
    floor: number | null,
    gate = false,
  ): Entity[] {
    const found = new Set<string>();
    for (const match of matchKeys(ent.name, ent.aliases, ent.external_ids)) {
      for (const eid of this.byKey.get(match) ?? []) found.add(eid);
    }
    if (floor === null) {
      for (const tkey of compatible) for (const eid of this.byType.get(tkey) ?? []) found.add(eid);
    } else {
      for (const name of [ent.name, ...ent.aliases]) {
        for (const eid of this.similar(name, this.key(ent.type), floor, gate)) found.add(eid);
      }
    }
    const eligible = (eid: string): boolean => {
      const e = this.entities.get(eid)!;
      const tkey = this.types.get(eid)!;
      if (this.pooled.has(eid)) return compatible.has(tkey) || (fallback && surfaceMatch(ent, e));
      return (compatible.has(tkey) && within) || (fallback && !compatible.has(tkey) && surfaceMatch(ent, e));
    };
    const pooled = [...found].filter((eid) => this.pooled.has(eid)).sort(comparePy);
    const batch = [...found]
      .filter((eid) => !this.pooled.has(eid))
      .sort((a, b) => this.order.get(a)! - this.order.get(b)!);
    return [...pooled, ...batch].filter(eligible).map((eid) => this.entities.get(eid)!);
  }
}

/**
 * Resolve each new entity without an explicit id against compatible stored and batch entities, and rewrite refs.
 *
 * A stored placeholder is never a candidate, since its name is read from its id: only an entity with that very id fills it.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param facts (ParsedExtraction): the validated facts.
 * @param resolver (EntityResolver): the resolver.
 * @param schema (ParsedSchema | null): the active schema, for parent-closure type compatibility.
 * @param createdAt (Date): the insert time.
 * @return (Resolution): the rewritten facts, the merges it carries, and merge_self_loop warnings.
 */
export async function planResolution(
  runner: Runner,
  ns: string,
  facts: ParsedExtraction,
  resolver: EntityResolver,
  schema: ParsedSchema | null,
  createdAt: Date,
): Promise<Resolution> {
  if (facts.entities.every((ent) => ent.id && !Object.keys(ent.external_ids).length)) {
    return { facts, merges: [], warnings: [] };
  }
  const typeKeys = new Map<string, string>();
  const key = (etype: string): string => {
    let tkey = typeKeys.get(etype);
    if (tkey === undefined) {
      tkey = ops.entityTypeKey(etype);
      typeKeys.set(etype, tkey);
    }
    return tkey;
  };
  const compatibles = new Map<string, Set<string>>();
  const compatibleOf = (etype: string): Set<string> => {
    let types = compatibles.get(etype);
    if (types === undefined) {
      types = compatibleTypes(etype, schema);
      compatibles.set(etype, types);
    }
    return types;
  };
  const keyed = facts.entities.map((ent) => {
    const etype = ops.cleanText(ent.type);
    const ename = ops.cleanText(ent.name);
    return { ent, eid: ent.id || ids.entityId(etype, ename), etype, ename };
  });
  await ops.lockKeys(
    runner,
    ns,
    keyed.filter(({ ent }) => !ent.id).flatMap(({ ent }) => [...matchKeys(ent.name, ent.aliases, ent.external_ids)]),
  );
  const found = await ops.nodesById(runner, ns, L_ENTITY, ops.dedupList(keyed.map((k) => k.eid)));
  const stored = new Set(found.keys());
  keyed.forEach(({ ent, eid }, index) => {
    const props = found.get(eid);
    if (props !== undefined) {
      const clash = externalIdClash(ent.external_ids, decodeEntity(props).external_ids);
      if (clash !== null) rejectExternalIdClash(eid, index, clash);
    }
  });
  const candidateTypes = new Set(keyed.filter((k) => !k.ent.id && !stored.has(k.eid)).map((k) => k.etype));
  if (!candidateTypes.size) return { facts, merges: [], warnings: [] };
  const wanted = new Set<string>();
  for (const etype of candidateTypes) for (const t of compatibleOf(etype)) wanted.add(t);
  const fallbackForms = new Set(
    keyed
      .filter((k) => key(k.etype) === FALLBACK_KEY && !k.ent.id)
      .flatMap((k) => [...formsOf(k.ent.name, mergeableAliases(k.ent.aliases))]),
  );
  const named = new Set(keyed.map((k) => k.eid));
  const keep = (props: Props): boolean =>
    named.has(props.id as string) ||
    (!props.placeholder &&
      (wanted.has(key(props.type as string)) ||
        overlaps(
          formsOf(props.name as string, mergeableAliases((props.aliases as string[] | null) ?? [])),
          fallbackForms,
        )));
  async function* candidates(): AsyncGenerator<Props[]> {
    if (
      runner.entitiesMatching &&
      resolver instanceof DefaultResolver &&
      resolver.constructor === DefaultResolver &&
      !resolver.fuzzy
    ) {
      const fresh = keyed.filter((k) => !k.ent.id && !stored.has(k.eid));
      const keys = new Set(fresh.flatMap((k) => [...matchKeys(k.ent.name, k.ent.aliases, k.ent.external_ids)]));
      yield [...found.values(), ...(await runner.entitiesMatching(ns, keys))];
      return;
    }
    yield* ops.scanNodes(runner, ns, L_ENTITY);
  }
  const pool = new Map<string, Entity>();
  for await (const rows of candidates()) {
    for (const ent of rows.filter(keep).map(decodeEntity)) pool.set(ent.id, ent);
  }
  const floor = shortlistFloor(resolver);
  const offers = new Offers(key, floor !== Number.POSITIVE_INFINITY);
  for (const ent of pool.values()) offers.add(ent, true);

  const within = resolver.within_batch ?? true;
  const linking = resolver instanceof DefaultResolver && resolver.fuzzy;
  const gate = resolver instanceof DefaultResolver && resolver.constructor === DefaultResolver && resolver.fuzzy;
  const bridges: Array<[string, string, string, number, string]> = [];
  const batch = new Map<string, Entity>();
  const mapping = new Map<string, string>();
  const merges = new Map<string, PendingMerge>();
  const entities: ParsedEntityInput[] = [...facts.entities];
  const redirected = new Map<number, [string, string]>();
  const order = keyed.map((_, i) => i);
  order.sort((a, b) => Number(key(keyed[a]!.etype) === FALLBACK_KEY) - Number(key(keyed[b]!.etype) === FALLBACK_KEY));
  for (const i of order) {
    const { ent, eid, etype, ename } = keyed[i]!;
    const merged = merges.get(eid);
    if (merged !== undefined) {
      const target = pool.get(merged.survivor_id) ?? batch.get(merged.survivor_id)!;
      const clash = externalIdClash(ent.external_ids, target.external_ids);
      if (clash !== null) rejectExternalIdClash(eid, i, clash);
      noteAdded(merged, absorbInto(target, ent, ename));
      offers.add(target);
      merged.candidate = foldAbsorbed(merged.candidate, ent);
      entities[i] = redirect(ent, target);
      redirected.set(i, [target.id, ids.entityMergeId(target.id, eid)]);
      continue;
    }
    if (ent.id || stored.has(eid) || batch.has(eid)) {
      const view = pool.get(eid) ?? batch.get(eid);
      if (view !== undefined) {
        const clash = externalIdClash(ent.external_ids, view.external_ids);
        if (clash !== null) rejectExternalIdClash(eid, i, clash);
        absorbInto(view, ent, ename, false);
        offers.add(view);
      } else if (ent.id && !stored.has(eid)) {
        const view = viewOf(ent, eid, etype, ename, createdAt);
        batch.set(eid, view);
        offers.add(view);
      }
      continue;
    }
    const existing = offers.offer(ent, compatibleOf(etype), key(etype) === FALLBACK_KEY, within, floor, gate);
    const decision = await resolver.resolve(ent, existing);
    if (
      typeof decision !== "object" ||
      decision === null ||
      (decision.target_id != null && typeof decision.target_id !== "string")
    ) {
      throw new ValidationError(`a resolver must return a ResolutionDecision, got ${typeName(decision)}`, {
        code: "invalid_resolver_decision",
      });
    }
    if (decision.target_id == null) {
      const view = viewOf(ent, eid, etype, ename, createdAt);
      batch.set(eid, view);
      offers.add(view);
      continue;
    }
    for (const [name, kind] of [
      ["confidence", "number"],
      ["reason", "string"],
    ] as const) {
      if (decision[name] == null) {
        throw new ValidationError(
          `resolver decision merging ${pyRepr(eid)} into ${pyRepr(decision.target_id)} is missing ${name}; ` +
            "a decision with a target_id needs confidence and reason",
          { code: "invalid_resolver_decision" },
        );
      }
      if (typeof decision[name] !== kind) {
        throw new ValidationError(`resolver decision ${name} must be a ${kind}, got ${typeName(decision[name])}`);
      }
    }
    const target = existing.find((e) => e.id === decision.target_id);
    if (target === undefined) {
      throw new ValidationError(
        `resolver chose ${pyRepr(decision.target_id)} for ${pyRepr(eid)}, ` +
          "which is not one of the compatible entities it was offered",
        { code: "invalid_resolver_decision" },
      );
    }
    if (linking) {
      for (const [confidence, other, reason] of resolver.matches(ent, existing)) {
        if (other !== target.id && key(offers.entities.get(other)!.type) === key(target.type)) {
          bridges.push([eid, target.id, other, confidence, reason]);
        }
      }
    }
    mapping.set(eid, target.id);
    const merge: PendingMerge = {
      absorbed_id: eid,
      survivor_id: target.id,
      candidate: ent,
      decision: {
        confidence: decision.confidence as number,
        reason: decision.reason as string,
        matched: [...(decision.matched ?? [])],
      },
      added_aliases: [],
      replaced_aliases: [],
      added_external_ids: [],
      added_properties: [],
      rewrites: [],
    };
    noteAdded(merge, absorbInto(target, ent, ename));
    offers.add(target);
    merges.set(eid, merge);
    entities[i] = redirect(ent, target);
    redirected.set(i, [target.id, ids.entityMergeId(target.id, eid)]);
  }
  if (!mapping.size) return { facts, merges: [], warnings: [] };
  const entityVia = new Map<string, Set<string>>();
  const entityStated = new Map<string, ops.StatedValues>();
  const merge = facts.exported_at === null ? ops.mergeProps : ops.overlayProps;
  for (const [i, { ent, eid, ename }] of keyed.entries()) {
    const [target, statement] = redirected.get(i) ?? [eid, ops.DIRECT];
    entityVia.set(target, (entityVia.get(target) ?? new Set<string>()).add(statement));
    const stated = merge(null, ent.properties);
    const took = new Map(Object.entries(ops.canonProps(entities[i]!.properties)));
    const refused = Object.entries(stated).filter(([k, v]) => took.has(k) && !deepEqual(took.get(k), v));
    const again = Object.fromEntries(refused.map(([k]) => [k, ""]));
    const said = { properties: stated, aliases: [...ent.aliases, ename], again };
    entityStated.set(target, ops.addValues(entityStated.get(target) ?? {}, said));
  }
  const warnings: InsertWarning[] = [];
  const via = new Map<string, Set<string>>();
  const held: Array<[MergeRewrite, ParsedRelationInput["evidence"]]> = [];
  const rewritten = await rewriteRefs(runner, ns, facts, mapping, merges, warnings, via, held);
  return {
    facts: { ...rewritten, entities },
    merges: [...merges.values()],
    warnings,
    via,
    entity_via: entityVia,
    entity_stated: entityStated,
    held,
    bridges,
  };
}

/**
 * Drop planned merges and rewrites whose survivor or rewritten item was removed by dropOffSchema.
 *
 * @param resolution (Resolution): the planned resolution before schema dropping.
 * @param kept (ParsedExtraction): the facts kept after dropOffSchema.
 * @return (Resolution): the resolution aligned to kept.
 */
export function trimResolution(resolution: Resolution, kept: ParsedExtraction): Resolution {
  const entities = new Set(kept.entities.map((ent) => ent.id || ids.entityId(ent.type, ent.name)));
  const keptByKind = {
    relation: new Set(kept.relations.map(ridOf)),
    preference: new Set(kept.preferences.map(pidOf)),
    decision: new Set(kept.decisions.map(tidOf)),
  };
  const merges: PendingMerge[] = [];
  for (const merge of resolution.merges) {
    if (!entities.has(merge.survivor_id)) continue;
    merges.push({
      ...merge,
      rewrites: merge.rewrites.filter((r) => r.dropped || keptByKind[r.kind].has(r.id)),
    });
  }
  const warnings = resolution.warnings.filter((w) =>
    [...entities].some((eid) => w.message.includes(`join ${eid} to itself`)),
  );
  const candidates = new Set(merges.map((merge) => merge.absorbed_id));
  return {
    facts: kept,
    merges,
    warnings,
    via: resolution.via,
    entity_via: resolution.entity_via,
    entity_stated: resolution.entity_stated,
    held: resolution.held,
    bridges: (resolution.bridges ?? []).filter(([candidate]) => candidates.has(candidate)),
  };
}

/**
 * Point every reference to a merged candidate at its target and record each rewrite on the merges it involves. A relation between two different entities that the merge would join into a self-loop is dropped, with a merge_self_loop warning; its rewrite is still recorded, marked dropped, so unmerging restores it.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param facts (ParsedExtraction): the facts.
 * @param mapping (Map<string, string>): candidate id to target id.
 * @param merges (Map<string, PendingMerge>): the merges by candidate id.
 * @param warnings (InsertWarning[]): receives one merge_self_loop warning per dropped relation.
 * @param via (Map<string, Set<string>>): receives each written relation's statements (see statementsOf).
 * @param held (Array<[MergeRewrite, ParsedRelationInput["evidence"]]>): receives each dropped rewrite with the evidence its relation stated, which saveMerges completes with the insert's source evidence.
 * @param survivorWins (boolean): a moved relation keeps the properties the target's current relation already has, and a moved preference or decision the target already has keeps the target's values.
 * @param gone (ReadonlySet<string>): the relation, preference, and decision ids the merge deletes, read as not stored.
 * @param retired (ReadonlyMap<string, string>): the ids of the retired relations the merge moves, each to its new id, so the decision steps that name them follow.
 * @return (ParsedExtraction): the facts with rewritten relations, preferences, and decisions.
 */
async function rewriteRefs(
  runner: Runner,
  ns: string,
  facts: ParsedExtraction,
  mapping: Map<string, string>,
  merges: Map<string, PendingMerge>,
  warnings: InsertWarning[],
  via: Map<string, Set<string>>,
  held: Array<[MergeRewrite, ParsedRelationInput["evidence"]]>,
  survivorWins = false,
  gone: ReadonlySet<string> = new Set(),
  retired: ReadonlyMap<string, string> = new Map(),
): Promise<ParsedExtraction> {
  const m = <T extends string | null>(eid: T): T => (eid === null ? eid : ((mapping.get(eid) ?? eid) as T));
  const note = (rewrite: MergeRewrite, refs: Set<string>): void => {
    for (const eid of [...refs].filter((r) => mapping.has(r)).sort(comparePy)) merges.get(eid)!.rewrites.push(rewrite);
  };
  const state = (rel: ParsedRelationInput, statement: string): void => {
    const key = statementKey(rel);
    via.set(key, (via.get(key) ?? new Set<string>()).add(statement));
  };
  const touched = facts.relations.map((rel) => mapping.has(rel.from_entity) || mapping.has(rel.to_entity));
  const keptRids = new Set(facts.relations.filter((_, i) => !touched[i]).map(ridOf));
  const relMap = new Map<string, string>(retired);
  const relRefs = new Map<string, Set<string>>([...relMap.keys()].map((rid) => [rid, new Set(mapping.keys())]));
  const dropped = new Set<string>();
  const relations: ParsedRelationInput[] = [];
  for (const [i, rel] of facts.relations.entries()) {
    if (!touched[i]) {
      state(rel, ops.DIRECT);
      relations.push(rel);
      continue;
    }
    let next = { ...rel, from_entity: m(rel.from_entity), to_entity: m(rel.to_entity) };
    const oldId = ridOf(rel);
    const newId = ridOf(next);
    const current = survivorWins && !gone.has(newId) ? await ops.getRelationCurrent(runner, ns, newId) : null;
    if (current !== null) next = { ...next, properties: { ...next.properties, ...current.properties } };
    const refs = new Set([rel.from_entity, rel.to_entity]);
    relRefs.set(oldId, refs);
    const existed = keptRids.has(newId) || (!gone.has(newId) && (await ops.relationExists(runner, ns, newId)));
    const loop = next.from_entity === next.to_entity && rel.from_entity !== rel.to_entity;
    const rewrite: MergeRewrite = {
      kind: "relation",
      id: newId,
      original: dumpRelation(rel),
      rewritten: dumpRelation(next),
      existed,
      dropped: loop,
      evidence: [],
      evidence_via: [],
      retired: false,
      carried: [],
    };
    note(rewrite, refs);
    if (loop) {
      held.push([rewrite, rel.evidence]);
      dropped.add(oldId);
      warnings.push(
        insertWarning(
          "merge_self_loop",
          `relation ${oldId} (${rel.from_entity} -${rel.type}-> ${rel.to_entity}) would join ` +
            `${next.from_entity} to itself after a merge and was dropped; unmerging restores it`,
        ),
      );
      continue;
    }
    relMap.set(oldId, newId);
    state(next, ops.viaOf([...refs].filter((r) => mapping.has(r)).map((r) => ids.entityMergeId(mapping.get(r)!, r))));
    relations.push(next);
  }

  const preferences: ParsedPreferenceInput[] = [];
  for (const pref of facts.preferences) {
    const refs = new Set([pref.subject_entity, pref.value_entity, ...(pref.about_entity ? [pref.about_entity] : [])]);
    if (![...refs].some((r) => mapping.has(r))) {
      preferences.push(pref);
      continue;
    }
    let next = {
      ...pref,
      subject_entity: m(pref.subject_entity),
      value_entity: m(pref.value_entity),
      about_entity: m(pref.about_entity),
    };
    const newId = pidOf(next);
    const kept = survivorWins && !gone.has(newId) ? await ops.getPreference(runner, ns, newId) : null;
    if (kept !== null) {
      const { about_entity, strength, properties, event_time } = kept;
      next = { ...next, about_entity, strength, properties: { ...properties }, event_time };
    }
    const existed = !gone.has(newId) && (await ops.preferenceExists(runner, ns, newId));
    note(
      {
        kind: "preference",
        id: newId,
        original: dumpPreference(pref),
        rewritten: dumpPreference(next),
        existed,
        dropped: false,
        evidence: [],
        evidence_via: [],
        retired: false,
        carried: [],
      },
      refs,
    );
    preferences.push(next);
  }

  const decisions: ParsedDecisionTraceInput[] = [];
  for (const dec of facts.decisions) {
    const refs = new Set(
      [dec.actor_entity, dec.outcome_entity, ...dec.alternative_entities].filter((r): r is string => r !== null),
    );
    for (const step of dec.steps) for (const r of relRefs.get(step) ?? []) refs.add(r);
    if (![...refs].some((r) => mapping.has(r))) {
      decisions.push(dec);
      continue;
    }
    let next = {
      ...dec,
      actor_entity: m(dec.actor_entity),
      outcome_entity: m(dec.outcome_entity),
      alternative_entities: dec.alternative_entities.map(m),
      steps: dec.steps.filter((s) => !dropped.has(s)).map((s) => relMap.get(s) ?? s),
    };
    const newId = tidOf(next);
    const trace = survivorWins && !gone.has(newId) ? await ops.getTrace(runner, ns, newId) : null;
    if (trace !== null) {
      const { summary, rationale, outcome_entity, status, event_time } = trace;
      const alternative_entities = [...trace.alternative_entities];
      const steps = trace.steps.map((s) => s.relation_id);
      next = { ...next, summary, rationale, outcome_entity, alternative_entities, status, event_time, steps };
    }
    const existed = !gone.has(newId) && (await runner.nodeExists(ns, L_TRACE, newId));
    note(
      {
        kind: "decision",
        id: newId,
        original: dumpDecision(dec),
        rewritten: dumpDecision(next),
        existed,
        dropped: false,
        evidence: [],
        evidence_via: [],
        retired: false,
        carried: [],
      },
      refs,
    );
    decisions.push(next);
  }
  return { ...facts, relations, preferences, decisions };
}

/**
 * The merge record node, without its sources and rewrites, which live in EntityMergeEntry rows.
 *
 * @param ns (string): the namespace.
 * @param rec (MergeRecord): the record.
 * @return (Props): the node properties.
 */
function encodeMerge(ns: string, rec: MergeRecord): Props {
  return {
    id: rec.id,
    ns,
    survivor_id: rec.survivor_id,
    absorbed_id: rec.absorbed_id,
    reason: rec.reason,
    confidence: rec.confidence,
    matched_json: dumps(rec.matched),
    note: rec.note,
    actor: rec.actor,
    source_id: rec.source_id,
    absorbed_json: dumps(rec.absorbed),
    added_aliases_json: dumps(rec.added_aliases),
    replaced_aliases_json: dumps(rec.replaced_aliases),
    added_external_ids_json: dumps(rec.added_external_ids),
    added_properties_json: dumps(rec.added_properties),
    source_entries: rec.source_ids.length,
    rewrite_entries: rec.rewrites.length,
    created_at: toIso(rec.created_at),
    reverted_at: toIso(rec.reverted_at),
  };
}

/**
 * One row per source and per rewrite of a merge record, keyed by a position that never moves.
 *
 * @param ns (string): the namespace.
 * @param rec (MergeRecord): the record.
 * @return (Map<string, Props>): the entry node properties by entry id.
 */
function entryRows(ns: string, rec: MergeRecord): Map<string, Props> {
  const rows = new Map<string, Props>();
  const kinds: Array<[string, readonly unknown[]]> = [
    ["source", rec.source_ids],
    ["rewrite", rec.rewrites],
  ];
  for (const [kind, values] of kinds) {
    values.forEach((value, seq) => {
      const id = ids.mergeEntryId(rec.id, kind, seq);
      rows.set(id, { id, ns, merge_id: rec.id, kind, seq, value_json: dumps(value) });
    });
  }
  return rows;
}

/**
 * Read the source and rewrite rows of some stored merge records, by id from the counts each record keeps.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param records (readonly Props[]): the stored merge record nodes.
 * @return (Map<string, Props[]>): each record's entry rows, in no particular order.
 */
async function loadEntries(runner: Runner, ns: string, records: readonly Props[]): Promise<Map<string, Props[]>> {
  const found = new Map<string, Props[]>(records.map((props) => [props.id as string, []]));
  const wanted: string[] = [];
  for (const props of records) {
    for (const kind of ["source", "rewrite"]) {
      const count = Number(props[`${kind}_entries`] ?? 0) || 0;
      for (let seq = 0; seq < count; seq++) wanted.push(ids.mergeEntryId(props.id as string, kind, seq));
    }
  }
  for (const row of (await ops.nodesById(runner, ns, L_MERGE_ENTRY, wanted)).values()) {
    found.get(row.merge_id as string)?.push(row);
  }
  return found;
}

/**
 * Rebuild a merge record from its node and entry rows.
 *
 * @param props (Props): the record node.
 * @param entries (readonly Props[]): its EntityMergeEntry rows.
 * @return (MergeRecord): the record.
 */
function decodeMerge(props: Props, entries: readonly Props[] = []): MergeRecord {
  const listed: Record<string, unknown[]> = { source: [], rewrite: [] };
  for (const row of [...entries].sort((a, b) => Number(a.seq) - Number(b.seq))) {
    const value = loadsStored<unknown>(row, "value_json", null);
    if (row.kind === "source" && typeof value !== "string") throw storedDataError(row, "value_json", "a string");
    if (row.kind === "rewrite" && (value === null || Array.isArray(value) || typeof value !== "object"))
      throw storedDataError(row, "value_json", "a JSON object");
    listed[row.kind as string]!.push(value);
  }
  return {
    id: props.id as string,
    survivor_id: props.survivor_id as string,
    absorbed_id: props.absorbed_id as string,
    absorbed: loadsStored<JsonObject>(props, "absorbed_json", {}, "object"),
    reason: (props.reason as string | null) || "",
    confidence: Number(props.confidence ?? 0) || 0,
    matched: loadsStored<string[]>(props, "matched_json", [], "array"),
    note: (props.note as string | null | undefined) ?? null,
    actor: (props.actor as string | null | undefined) ?? null,
    source_id: (props.source_id as string | null | undefined) ?? null,
    source_ids: listed.source as string[],
    added_aliases: loadsStored<string[]>(props, "added_aliases_json", [], "array"),
    replaced_aliases: loadsStored<string[]>(props, "replaced_aliases_json", [], "array"),
    added_external_ids: loadsStored<string[]>(props, "added_external_ids_json", [], "array"),
    added_properties: loadsStored<string[]>(props, "added_properties_json", [], "array"),
    rewrites: (listed.rewrite as MergeRewrite[]).map((rw) => ({
      kind: rw.kind,
      id: rw.id,
      original: rw.original,
      rewritten: rw.rewritten,
      existed: rw.existed,
      dropped: rw.dropped ?? false,
      evidence: (rw.evidence ?? []).map((ev) => decodeEvidence(ev as unknown as Props)),
      evidence_via: rw.evidence_via ?? [],
      retired: rw.retired ?? false,
      carried: rw.carried ?? [],
    })),
    created_at: fromIso(props.created_at)!,
    reverted_at: fromIso(props.reverted_at),
  };
}

/**
 * Write merge records, rewriting only the entry rows that are new or changed, so a repeat costs its own rows.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param records (readonly MergeRecord[]): the records to store.
 * @param stored (ReadonlyMap<string, Props[]>): each already stored record's entry rows, by id.
 * @param moves (ReadonlyMap<string, unknown>): the move_id of the merge that writes or wrote each record, by id.
 */
async function writeMerges(
  runner: Runner,
  ns: string,
  records: readonly MergeRecord[],
  stored: ReadonlyMap<string, Props[]>,
  moves: ReadonlyMap<string, unknown> = new Map(),
): Promise<void> {
  const nodes: Array<readonly [string, Props]> = [];
  const entries: Array<readonly [string, Props]> = [];
  for (const rec of records) {
    const rows = stored.get(rec.id) ?? [];
    const move_id = moves.get(rec.id);
    nodes.push([rec.id, { ...encodeMerge(ns, rec), ...(move_id ? { move_id } : {}) }]);
    const have = new Map(rows.map((row) => [row.id as string, row.value_json]));
    for (const [id, row] of entryRows(ns, rec)) if (have.get(id) !== row.value_json) entries.push([id, row]);
  }
  ops.precheckNodes(runner, ns, L_MERGE_ENTRY, entries);
  ops.precheckNodes(runner, ns, L_MERGE, nodes);
  if (entries.length) await runner.upsertNodes(ns, L_MERGE_ENTRY, entries);
  await runner.upsertNodes(ns, L_MERGE, nodes);
}

/**
 * Key a rewrite by what it points at and by its original, so a repeated merge keeps each distinct original.
 *
 * Two statements a merge redirects onto one object each need undoing to their own endpoints, while a repeat of the same statement is the same rewrite.
 *
 * @param rw (MergeRewrite): the recorded rewrite.
 * @return (string): its deduplication key.
 */
const rewriteKey = (rw: MergeRewrite): string => dumps([rw.kind, rw.id, originalId(rw)]);

/**
 * The id a rewritten record had before the merge.
 *
 * @param rw (MergeRewrite): the recorded rewrite.
 * @return (string): its own id, or the one its fields give.
 */
function originalId(rw: MergeRewrite): string {
  if (rw.kind === "relation") return ridOf(parseOrThrow(RelationInput, rw.original, "relation"));
  if (rw.kind === "preference") return pidOf(parseOrThrow(PreferenceInput, rw.original, "preference"));
  return tidOf(parseOrThrow(DecisionTraceInput, rw.original, "decision"));
}

/**
 * Add the rewrites a repeat of a merge brings, and the evidence it gives each dropped relation or moved decision already recorded.
 *
 * @param prev (readonly MergeRewrite[]): the rewrites recorded so far.
 * @param fresh (readonly MergeRewrite[]): the repeat's rewrites.
 * @return (MergeRewrite[]): the rewrites to record.
 */
function foldRewrites(prev: readonly MergeRewrite[], fresh: readonly MergeRewrite[]): MergeRewrite[] {
  const where = new Map(prev.map((rw, i) => [rewriteKey(rw), i] as const));
  const out = [...prev];
  for (const rw of fresh) {
    const i = where.get(rewriteKey(rw));
    if (i === undefined) out.push(rw);
    else if (rw.dropped || rw.kind === "decision") {
      const pairs = [...evidenceWithVia(out[i]!), ...evidenceWithVia(rw)];
      const kept = new Map(pairs.map((pair) => [dumps(pair[0]), pair] as const));
      const vias = [...kept.values()].map(([, via]) => via);
      out[i] = {
        ...out[i]!,
        evidence: [...kept.values()].map(([ev]) => ev),
        evidence_via: vias.some((v) => !isDirect(v)) ? vias : [],
      };
    }
  }
  return out;
}

const isDirect = (via: readonly string[]): boolean => via.length === 1 && via[0] === ops.DIRECT;

/**
 * Each evidence record of a dropped rewrite with the via entries it held, direct when none were recorded.
 *
 * @param rw (MergeRewrite): the dropped rewrite.
 * @return (Array<[Evidence, string[]]>): the records with their entries.
 */
function evidenceWithVia(rw: MergeRewrite): Array<[Evidence, string[]]> {
  return rw.evidence.map((ev, i) => [ev, rw.evidence_via[i] ?? [ops.DIRECT]]);
}

/**
 * A merge record as reads return it: without the hidden rows of a write that named no source (see ops.isHand), which stay stored because unmerge restores them.
 *
 * @param rec (MergeRecord): the stored record.
 * @return (MergeRecord): the record to return.
 */
function withoutHand(rec: MergeRecord): MergeRecord {
  const rewrites = rec.rewrites.map((rw) => {
    const kept = evidenceWithVia(rw).filter(([ev]) => !ops.isHand(ev));
    if (kept.length === rw.evidence.length) return rw;
    const vias = kept.some(([, via]) => !isDirect(via)) ? kept.map(([, via]) => via) : [];
    return { ...rw, evidence: kept.map(([ev]) => ev), evidence_via: vias };
  });
  return { ...rec, rewrites };
}

/**
 * The alias marks a sourced insert's merges give: an alias of a merged input is from the source, unless the entity of a merge already in effect had it.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string | null): the inserted source; without one nothing is marked.
 * @param resolution (Resolution | null): the planned merges, or null when none were.
 * @return (Promise<Map<string, ops.AliasMarks>>): the marks (see ops.aliasMarks) by survivor id.
 */
export async function candidateMarks(
  runner: Runner,
  ns: string,
  sourceId: string | null,
  resolution: Resolution | null,
): Promise<Map<string, ops.AliasMarks>> {
  const merges = sourceId === null ? [] : (resolution?.merges ?? []);
  const keyed = new Map(merges.map((m) => [ids.entityMergeId(m.survivor_id, m.absorbed_id), m]));
  if (!keyed.size) return new Map();
  const stored = await ops.nodesById(runner, ns, L_MERGE, [...keyed.keys()]);
  const marks = new Map<string, ops.AliasMarks>();
  for (const [mid, merge] of keyed) {
    const live = stored.get(mid);
    const record = live && live.reverted_at == null ? live : {};
    const had = ops.folded(loadsStored<{ aliases?: string[] }>(record, "absorbed_json", {}, "object").aliases ?? []);
    const own = [...ops.folded(merge.candidate.aliases)].filter((a) => !had.has(a)).sort(comparePy);
    if (own.length)
      marks.set(merge.survivor_id, { merged: { ...marks.get(merge.survivor_id)?.merged, [mid]: { own } } });
  }
  return marks;
}

/**
 * Keep who stated each decision a merge moves onto another id, so unmerge gives the restored decision its evidence.
 *
 * @param resolution (Resolution): the planned merges, whose rewrites receive the evidence.
 * @param stated (ReadonlySet<string>): the ids of the decisions the insert wrote.
 * @param evidence (readonly Evidence[]): the evidence they were stated with.
 */
export function noteDecisionEvidence(
  resolution: Resolution,
  stated: ReadonlySet<string>,
  evidence: readonly Evidence[],
): void {
  for (const rw of resolution.merges.flatMap((merge) => merge.rewrites)) {
    if (rw.kind === "decision" && stated.has(rw.id) && originalId(rw) !== rw.id) rw.evidence = [...evidence];
  }
}

/**
 * Tell whether every one of some relations is stored.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rids (readonly string[]): the relation ids.
 * @return (Promise<boolean>): false at the first one that is not.
 */
async function relationsExist(runner: Runner, ns: string, rids: readonly string[]): Promise<boolean> {
  for (const rid of rids) if (!(await ops.relationExists(runner, ns, rid))) return false;
  return true;
}

/**
 * Give a decision an unmerge restores beside the survivor's the evidence that stated it and is still stored.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rw (MergeRewrite): the decision's rewrite.
 * @param tid (string): the id of the decision restored from it, not stored yet.
 * @param at (Date): the unmerge's timestamp, for the record of a hand write that had none.
 */
async function copyDecisionEvidence(
  runner: Runner,
  ns: string,
  rw: MergeRewrite,
  tid: string,
  at: Date,
): Promise<void> {
  const rows = await ops.nodesWhere(runner, ns, L_EVIDENCE, "target_id", [rw.id]);
  const stored = new Map(rows.map((row) => [row.id as string, row]));
  const said = rw.evidence.map((ev) => encodeEvidenceProps({ ns, id: "", target_id: rw.id, evidence: ev }));
  const found = said
    .map((one) => stored.get(evidenceAt(one, rw.id)[0]))
    .filter((row): row is Props => row !== undefined);
  if (found.every((row) => ops.isHand(row))) return;
  const hand = said.filter((one) => one.source_version === ops.HAND.source_version);
  found.push(...hand.map((one) => ({ ...one, created_at: toIso(at) })));
  const fresh = new Map<string, Props>();
  for (const [evid, row] of found.map((one) => evidenceAt(one, tid))) if (!fresh.has(evid)) fresh.set(evid, row);
  await runner.upsertNodes(ns, L_EVIDENCE, await ops.joinSaid(runner, ns, [...fresh]));
}

/**
 * Write one record per merge, folding a repeat of the same merge into its live record so inserts stay idempotent.
 *
 * A reverted record of the same pair moves to an id of its own first, so the earlier merge and its undo stay listed. A dropped relation has no stored evidence to carry back, so its rewrite keeps the evidence it would have recorded.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param resolution (Resolution): the planned merges.
 * @param sourceId (string | null): the inserted source, if any.
 * @param sourceVersion (string | null): the inserted source's version, if any.
 * @param evidence (readonly Evidence[]): the insert's source-level evidence, empty without a source.
 * @param createdAt (Date): the insert time.
 * @param note (string | null): why a merge by hand was made.
 * @param actor (string | null): who made a merge by hand.
 * @param moveId (string | null): the attempt of a merge of stored entities, or null to keep the one of each record.
 * @return (MergeRecord[]): the stored records, in candidate order.
 */
export async function saveMerges(
  runner: Runner,
  ns: string,
  resolution: Resolution,
  sourceId: string | null,
  sourceVersion: string | null,
  evidence: readonly Evidence[],
  createdAt: Date,
  note: string | null = null,
  actor: string | null = null,
  moveId: string | null = null,
): Promise<MergeRecord[]> {
  if (!resolution.merges.length) return [];
  for (const [rewrite, own] of resolution.held ?? []) {
    rewrite.evidence = ops.relationEvidence(own, [...evidence], sourceId, sourceVersion);
  }
  const keyed = resolution.merges.map((m) => [ids.entityMergeId(m.survivor_id, m.absorbed_id), m] as const);
  const stored = await ops.nodesById(
    runner,
    ns,
    L_MERGE,
    keyed.map(([mid]) => mid),
  );
  const entries = await loadEntries(runner, ns, [...stored.values()]);
  const records: MergeRecord[] = [];
  const archived: MergeRecord[] = [];
  for (const [mid, merge] of keyed) {
    let rec: MergeRecord = {
      id: mid,
      survivor_id: merge.survivor_id,
      absorbed_id: merge.absorbed_id,
      absorbed: { ...dumpEntity(merge.candidate), id: merge.absorbed_id },
      reason: merge.decision.reason,
      confidence: merge.decision.confidence,
      matched: merge.decision.matched,
      note,
      actor,
      source_id: sourceId,
      source_ids: sourceId === null ? [] : [sourceId],
      added_aliases: merge.added_aliases,
      replaced_aliases: merge.replaced_aliases,
      added_external_ids: merge.added_external_ids,
      added_properties: merge.added_properties,
      rewrites: merge.rewrites,
      created_at: createdAt,
      reverted_at: null,
    };
    const prevProps = stored.get(mid);
    const prev = prevProps === undefined ? null : decodeMerge(prevProps, entries.get(mid));
    if (prev !== null && prev.reverted_at === null) {
      rec = {
        ...prev,
        note: note ?? prev.note,
        actor: actor ?? prev.actor,
        source_ids: ops.dedupList([...prev.source_ids, ...rec.source_ids]),
        absorbed: dumpEntity(foldAbsorbed(parseOrThrow(EntityInput, prev.absorbed, "entity"), merge.candidate)),
        added_aliases: ops.dedupList([...prev.added_aliases, ...merge.added_aliases]),
        replaced_aliases: ops.dedupList([...prev.replaced_aliases, ...merge.replaced_aliases]),
        added_external_ids: ops.dedupList([...prev.added_external_ids, ...merge.added_external_ids]),
        added_properties: ops.dedupList([...prev.added_properties, ...merge.added_properties]),
        rewrites: foldRewrites(prev.rewrites, merge.rewrites),
      };
    } else if (prev !== null) {
      archived.push({ ...prev, id: ids.entityMergeId(mid, prevProps!.created_at as string) });
    }
    records.push(rec);
  }
  const moves = new Map(keyed.map(([mid]) => [mid, moveId ?? stored.get(mid)?.move_id] as const));
  await writeMerges(runner, ns, [...archived, ...records], entries, moves);
  return records.map(withoutHand);
}

/**
 * One entity_merged warning per merge, so callers notice that an entity was folded into another.
 *
 * @param records (readonly MergeRecord[]): the merges.
 * @return (InsertWarning[]): the warnings.
 */
export function mergeWarnings(records: readonly MergeRecord[]): InsertWarning[] {
  return records.map((rec) => ({
    code: "entity_merged",
    message:
      `entity ${rec.absorbed_id} merged into ${rec.survivor_id} ` +
      `(${rec.reason}, confidence ${pyFloatRepr(rec.confidence)}, merge id ${rec.id}); undo with unmerge`,
    source_id: rec.source_id,
    chunk_id: null,
    merge_id: rec.id,
  }));
}

const ownId = (oid: string, derived: string): string | null => (oid === derived ? null : oid);
const pick = <T, K extends keyof T>(obj: T, keys: readonly K[]): Pick<T, K> =>
  Object.fromEntries(keys.map((k) => [k, obj[k]])) as Pick<T, K>;

/**
 * Merge one stored entity into another as a resolver merge would, so unmerge reverses it.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param survivorId (string): the entity that keeps its id, name, type, and values.
 * @param absorbedId (string): the entity folded into it.
 * @param schema (ParsedSchema | null): the active schema, for type compatibility.
 * @param decision ([number, string]): the confidence and reason the merge record keeps.
 * @param sourceId (string | null): the insert that made the merge, which its record and warnings name.
 * @return (InsertResult): the survivor, what moved onto it, the merge record, and its warnings.
 */
/**
 * Plan the move of each relation of the absorbed entity with no current version onto the survivor, as retype does.
 *
 * A relation keeps its own id where its derived id is taken, and one that would join the two entities stays behind.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param edges (readonly EdgeRow[]): every version of the absorbed entity's relations.
 * @param live (ReadonlySet<string>): the ids of the relations with a current version, which the merge rewrites.
 * @param absorbedId (string): the absorbed entity.
 * @param survivorId (string): the surviving entity.
 * @param recorded (ReadonlyMap<string, string>): each JSON [kind, original id] a cut-off run of this merge recorded, to the id it recorded.
 * @return (Promise<Array<[MergeRewrite, EdgeRow[]]>>): each move as the merge records it, with the versions it moves.
 */
async function retiredMoves(
  runner: Runner,
  ns: string,
  edges: readonly EdgeRow[],
  live: ReadonlySet<string>,
  absorbedId: string,
  survivorId: string,
  recorded: ReadonlyMap<string, string>,
): Promise<Array<[MergeRewrite, EdgeRow[]]>> {
  const ends = new Map([[absorbedId, survivorId]]);
  const end = (id: string) => ends.get(id) ?? id;
  const versions = new Map<string, Map<number, EdgeRow>>();
  for (const e of edges) {
    const rid = e.props.id as string;
    if (live.has(rid) || end(e.from_id) === end(e.to_id)) continue;
    if (!versions.has(rid)) versions.set(rid, new Map());
    versions.get(rid)!.set(Number(e.props.revision), e);
  }
  const newIds = relationIds(
    [...versions.values()].flatMap((group) => [...group.values()]),
    ends,
    null,
  );
  const taken = new Set(live);
  const moves: Array<[MergeRewrite, EdgeRow[]]> = [];
  for (const rid of [...versions.keys()].sort(comparePy)) {
    const group = [...versions.get(rid)!.values()].sort((a, b) => Number(a.props.revision) - Number(b.props.revision));
    const kept = recorded.get(JSON.stringify(["relation", rid]));
    let next = kept ?? newIds.get(rid)!;
    if (kept === undefined && next !== rid && (taken.has(next) || (await ops.relationExists(runner, ns, next)))) {
      next = rid;
    }
    taken.add(next);
    const e = group[group.length - 1]!;
    const original = { id: rid, from_entity: e.from_id, type: e.type, to_entity: e.to_id };
    const rewritten = { ...original, id: next, from_entity: end(e.from_id), to_entity: end(e.to_id) };
    moves.push([
      {
        kind: "relation",
        id: next,
        original,
        rewritten,
        existed: false,
        dropped: false,
        evidence: [],
        evidence_via: [],
        retired: true,
        carried: group.map((e) => ({ revision: ops.revisionOf(e), created_at: e.props.created_at as string })),
      },
      group,
    ]);
  }
  return moves;
}

/**
 * Plan the move of each preference of the absorbed entity with no current version onto the survivor.
 *
 * A preference keeps its own id where its derived id is taken, and one whose subject and value would both be the survivor stays behind. The rows that name the absorbed entity only find the preferences: each moves with every version, and one whose newest version is current is not retired and stays. A preference a cut-off run of the same merge recorded keeps the id it recorded.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param stances (readonly EdgeRow[]): every version of the preferences the absorbed entity holds or is the value of.
 * @param live (ReadonlySet<string>): the ids of the preferences with a current version, which the merge rewrites.
 * @param absorbedId (string): the absorbed entity.
 * @param survivorId (string): the surviving entity.
 * @param recorded (ReadonlyMap<string, string>): each JSON [kind, original id] a cut-off run of this merge recorded, to the id it recorded.
 * @return (Promise<Array<[MergeRewrite, EdgeRow[]]>>): each move as the merge records it, with the versions it moves.
 */
async function retiredPreferenceMoves(
  runner: Runner,
  ns: string,
  stances: readonly EdgeRow[],
  live: ReadonlySet<string>,
  absorbedId: string,
  survivorId: string,
  recorded: ReadonlyMap<string, string>,
): Promise<Array<[MergeRewrite, EdgeRow[]]>> {
  const swap = (eid: string | null) => (eid === absorbedId ? survivorId : eid);
  const about = await ops.allEdges(runner, ns, { from_label: L_PROFILE, equals: { about_entity: absorbedId } });
  const named = [...stances, ...about].filter((e) => PREFERENCE_EDGE_TYPES.includes(e.type));
  const found = new Set(named.map((e) => e.props.id as string).filter((pid) => !live.has(pid)));
  const taken = new Set(live);
  const moves: Array<[MergeRewrite, EdgeRow[]]> = [];
  const names = (e: EdgeRow) => Number(e.props.subject_entity === absorbedId || e.to_id === absorbedId);
  for (const pid of [...found].sort(comparePy)) {
    const stored = (await runner.listEdgeVersions(ns, pid)).filter((e) => PREFERENCE_EDGE_TYPES.includes(e.type));
    const versions = new Map(stored.sort((a, b) => names(a) - names(b)).map((e) => [Number(e.props.revision), e]));
    const group = [...versions.values()].sort((a, b) => Number(a.props.revision) - Number(b.props.revision));
    const p = ops.preferenceOf(group[group.length - 1]!);
    const [subject, value] = [swap(p.subject_entity)!, swap(p.value_entity)!];
    if (p.is_current || (subject === survivorId && value === survivorId)) continue;
    const derived = pid === ids.preferenceId(p.subject_entity, p.stance, p.key, p.value_entity);
    const held = recorded.get(JSON.stringify(["preference", pid]));
    let next = held ?? (derived ? ids.preferenceId(subject, p.stance, p.key, value) : pid);
    if (held === undefined && next !== pid && (taken.has(next) || (await ops.preferenceExists(runner, ns, next)))) {
      next = pid;
    }
    taken.add(next);
    const fields = [
      "subject_entity",
      "stance",
      "key",
      "value_entity",
      "about_entity",
      "strength",
      "properties",
      "event_time",
    ] as const;
    const original = parseOrThrow(PreferenceInput, { ...pick(p, fields), id: pid }, "preference");
    const rewritten = {
      ...original,
      id: next,
      subject_entity: subject,
      value_entity: value,
      about_entity: swap(original.about_entity ?? null),
    };
    moves.push([
      {
        kind: "preference",
        id: next,
        original: dumpPreference(original),
        rewritten: dumpPreference(rewritten),
        existed: false,
        dropped: false,
        evidence: [],
        evidence_via: [],
        retired: true,
        carried: group.map((e) => ({
          revision: Number(e.props.revision),
          created_at: e.props.created_at as string,
          subject_entity: e.props.subject_entity as string,
          value_entity: e.to_id,
          about_entity: (e.props.about_entity ?? null) as string | null,
        })),
      },
      group,
    ]);
  }
  return moves;
}

/**
 * Write every version of some retired preferences from one entity onto another, with their evidence.
 *
 * Moving back returns only the ends the merge moved in that version, so one that was the survivor before stays. The new rows are written before the old ids are deleted, so a cut-off move loses no version; a preference that keeps its id leaves its old rows to the deletion of the absorbed entity and its profile, or, moving back, is parked under another id while its own is deleted and written again, and a retry reads what a cut-off move parked.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param moves (ReadonlyArray<readonly [MergeRewrite, readonly EdgeRow[]]>): each recorded move with the versions it moves.
 * @param from (string): the entity the preferences leave.
 * @param to (string): the entity they move to.
 * @param createdAt (Date): the creation time of a profile the move has to create.
 * @param back (boolean): true to move each preference from its rewritten id back to its original id.
 * @param refs (ReadonlyMap<string, string>): each other preference id that changes, for the stances that retired these.
 * @return (Promise<void>): nothing.
 */
async function moveRetiredPreferences(
  runner: Runner,
  ns: string,
  moves: ReadonlyArray<readonly [MergeRewrite, readonly EdgeRow[]]>,
  from: string,
  to: string,
  createdAt: Date,
  back = false,
  refs: ReadonlyMap<string, string> = new Map(),
): Promise<void> {
  const pids = new Map(
    moves.map(([rw]) => (back ? [rw.id, rw.original.id as string] : [rw.original.id as string, rw.id])),
  );
  const rows: EdgeWrite[] = [];
  const parked = new Map(
    back ? [...pids].filter(([pid, next]) => next === pid).map(([pid]) => [pid, parkedId(pid)]) : [],
  );
  for (const [rw, moving] of moves) {
    const have = new Set(moving.map((e) => Number(e.props.revision)));
    const left = parked.has(rw.id) ? await runner.listEdgeVersions(ns, parked.get(rw.id)!) : [];
    const group = [
      ...moving,
      ...left
        .filter((e) => PREFERENCE_EDGE_TYPES.includes(e.type) && !have.has(Number(e.props.revision)))
        .map((e): EdgeRow => ({ ...e, props: { ...e.props, id: rw.id } })),
    ];
    const held = new Map(rw.carried.map((v) => [Number(v.revision), v]));
    for (const e of group) {
      const was = held.get(Number(e.props.revision)) ?? rw.carried[rw.carried.length - 1] ?? rw.original;
      const end = (eid: string | null, field: string): string | null =>
        eid === from && (!back || was[field] === to) ? to : eid;
      const by = (e.props.invalidated_by ?? null) as string | null;
      const subject = end(e.props.subject_entity as string, "subject_entity")!;
      const props: Props = {
        ...e.props,
        id: pids.get(e.props.id as string)!,
        subject_entity: subject,
        about_entity: end((e.props.about_entity ?? null) as string | null, "about_entity"),
        ...(by ? { invalidated_by: pids.get(by) ?? refs.get(by) ?? by } : {}),
      };
      rows.push([e.type, ids.profileId(subject), end(e.to_id, "value_entity")!, props]);
    }
  }
  if (rows.length === 0) return;
  const subjects = [...new Set(rows.map(([, , , props]) => props.subject_entity as string))].sort(comparePy);
  await ops.ensureProfiles(runner, ns, subjects, createdAt);
  ops.precheckEdges(runner, ns, L_PROFILE, L_ENTITY, rows);
  await ops.schedule(
    runner,
    ns,
    rows.map(([, , , props]) => props),
  );
  const copies = rows
    .filter(([, , , props]) => parked.has(props.id as string))
    .map(([type, from, to, props]): EdgeWrite => [type, from, to, { ...props, id: parked.get(props.id as string)! }]);
  if (copies.length > 0) await runner.createEdges(ns, L_PROFILE, L_ENTITY, copies);
  for (const pid of parked.keys()) await runner.deleteEdges(ns, pid);
  await runner.createEdges(ns, L_PROFILE, L_ENTITY, rows);
  await moveEvidence(runner, ns, pids);
  for (const [pid, next] of pids) if (next !== pid) await runner.deleteEdges(ns, pid);
  for (const temporary of parked.values()) await runner.deleteEdges(ns, temporary);
}

/**
 * Write every version of some retired relations onto new endpoints, with their evidence, and delete the old ones.
 *
 * The new rows are written before the old ids are deleted, so a cut-off move loses no version. A relation that keeps its id leaves its old rows to the deletion of the absorbed entity, or, moving back, is parked under another id while its own is deleted and written again, and a retry reads what a cut-off move parked.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param moves (ReadonlyArray<readonly [MergeRewrite, readonly EdgeRow[]]>): each recorded move with the versions it moves.
 * @param ends (ReadonlyMap<string, string>): each entity id that changes to its new id.
 * @param back (boolean): true to move each relation from its rewritten id back to its original id.
 * @param refs (ReadonlyMap<string, string>): each other relation id that changes, for the relations that retired these.
 * @return (Promise<void>): nothing.
 */
async function moveRetired(
  runner: Runner,
  ns: string,
  moves: ReadonlyArray<readonly [MergeRewrite, readonly EdgeRow[]]>,
  ends: ReadonlyMap<string, string>,
  back = false,
  refs: ReadonlyMap<string, string> = new Map(),
): Promise<void> {
  const idMap = new Map(
    moves.map(([rw]) => (back ? [rw.id, rw.original.id as string] : [rw.original.id as string, rw.id])),
  );
  const by = new Map([...refs, ...idMap]);
  const rows = moves.flatMap(([, group]) =>
    group.map((e) => {
      const old = (e.props.invalidated_by ?? null) as string | null;
      return old ? { ...e, props: { ...e.props, invalidated_by: by.get(old) ?? old } } : e;
    }),
  );
  const parked = new Map(
    back ? [...idMap].filter(([rid, next]) => next === rid).map(([rid]) => [rid, parkedId(rid)]) : [],
  );
  if (parked.size > 0) {
    const key = (id: unknown, e: EdgeRow) => JSON.stringify([id, Number(e.props.revision)]);
    const held = new Set(rows.map((e) => key(e.props.id, e)));
    const stored = await ops.relationVersions(runner, ns, [...parked.values()]);
    for (const [rid, temporary] of parked) {
      for (const e of stored.get(temporary) ?? []) {
        if (!held.has(key(rid, e))) rows.push({ ...e, props: { ...e.props, id: rid } });
      }
    }
    const end = (eid: string) => ends.get(eid) ?? eid;
    const copies = rows
      .filter((e) => parked.has(e.props.id as string))
      .map(
        (e): EdgeWrite => [e.type, end(e.from_id), end(e.to_id), { ...e.props, id: parked.get(e.props.id as string)! }],
      );
    if (copies.length > 0) await runner.createEdges(ns, L_ENTITY, L_ENTITY, copies);
    for (const rid of parked.keys()) await runner.deleteEdges(ns, rid);
  }
  if (rows.length > 0) await moveRelations(runner, ns, rows, ends, null, idMap);
  for (const [rid, next] of idMap) if (next !== rid) await runner.deleteEdges(ns, rid);
  for (const temporary of parked.values()) await runner.deleteEdges(ns, temporary);
}

/**
 * Merge an entity into a survivor and record its moved facts for unmerge.
 * @param runner (Runner): graph runner.
 * @param ns (string): namespace.
 * @param survivorId (string): entity to keep.
 * @param absorbedId (string): entity to absorb.
 * @param schema (ParsedSchema | null): active schema.
 * @param decision ([number, string]): confidence and reason.
 * @param sourceId (string | null): source of the merge.
 * @param contradiction (string): "supersede" settles contradictions on moved facts, "warn" keeps both and reports them, and "off" skips the check.
 * @param caps (ReadonlyMap<string, ops.RelationCap> | null): relation limits.
 * @param manual (ManualMerge): the note and actor kept on the record, and dry_run to only read: return the survivor as it would be and the unstored record of what would move.
 * @return (Promise<InsertResult>): merged facts, warnings, and merge record.
 */
export async function mergeEntities(
  runner: Runner,
  ns: string,
  survivorId: string,
  absorbedId: string,
  schema: ParsedSchema | null,
  decision: [number, string] = [1.0, "manual"],
  sourceId: string | null = null,
  contradiction = "off",
  caps: ReadonlyMap<string, ops.RelationCap> | null = null,
  manual: ManualMerge = {},
): Promise<InsertResult> {
  const { note = null, actor = null, dry_run: dryRun = false } = manual;
  const pair = [ids.canonicalEntityId(survivorId), ids.canonicalEntityId(absorbedId)] as const;
  [survivorId, absorbedId] = pair;
  if (survivorId === absorbedId) {
    throw new ValidationError(`cannot merge entity ${pyRepr(absorbedId)} into itself`, { field: "absorbed_id" });
  }
  if (dryRun) runner = edgePreview(runner);
  for (const eid of [...pair].sort(comparePy)) await runner.lockNode(ns, L_ENTITY, eid);
  const found = await ops.nodesById(runner, ns, L_ENTITY, [...pair]);
  for (const eid of pair) if (!found.has(eid)) throw await ops.missingEntity(runner, ns, eid);
  const survivor = decodeEntity(found.get(survivorId)!);
  const absorbed = decodeEntity(found.get(absorbedId)!);
  if (survivor.placeholder) {
    throw new ValidationError(`entity ${pyRepr(survivorId)} is a placeholder; merge it into a stored entity instead`, {
      field: "survivor_id",
    });
  }
  if (!compatibleTypes(absorbed.type, schema).has(ops.entityTypeKey(survivor.type))) {
    throw new ValidationError(
      `cannot merge ${absorbed.type} ${pyRepr(absorbedId)} into ${survivor.type} ${pyRepr(survivorId)}: ` +
        "the types are not compatible; declare one type as a parent or alias of the other in the schema",
      { field: "absorbed_id" },
    );
  }
  await ops.requireFinished(runner, ns, found, new Map([[absorbedId, ["merge_to", survivorId]]]));
  const edges: EdgeRow[] = [];
  for (const side of ["from_in", "to_in"] as const) {
    const rows = await ops.edgesAt(runner, ns, { from_label: L_ENTITY, to_label: L_ENTITY }, side, [absorbedId]);
    edges.push(...rows.filter((e) => ops.isRelationType(e.type)));
  }
  const at = now();
  const current = ops.liveVersions(edges, ops.relationOf, at).sort((a, b) => comparePy(a.id, b.id));
  for (const rel of current) {
    if (rel.certified_at !== null) {
      throw new ValidationError(
        `relation ${rel.id} is certified by ${pyRepr(rel.certified_by)}, and merging ${pyRepr(absorbedId)} into ${pyRepr(survivorId)} would change it`,
        { code: "relation_certified" },
      );
    }
  }
  const profile = ids.profileId(absorbedId);
  const prefEdges = [
    ...(await ops.edgesAt(runner, ns, { from_label: L_PROFILE }, "from_in", [profile])),
    ...(await ops.edgesAt(runner, ns, { from_label: L_PROFILE, to_label: L_ENTITY }, "to_in", [absorbedId])),
    ...(await ops.preferencesAbout(runner, ns, new Set([absorbedId]))),
  ];
  const stances = prefEdges.filter((e) => PREFERENCE_EDGE_TYPES.includes(e.type));
  const prefs = new Map(ops.liveVersions(stances, ops.preferenceOf, at).map((p) => [p.id, p]));
  const touching = await ops.tracesTouchingEntities(runner, ns, [absorbedId]);
  const tids = new Set(touching.keys());
  const considered = { from_label: L_TRACE, to_label: L_ENTITY, type: R_CONSIDERED };
  for (const e of await ops.edgesAt(runner, ns, considered, "to_in", [absorbedId])) tids.add(e.from_id);
  const traces = await ops.getTraces(runner, ns, [...tids].sort(comparePy));
  const [finished, recorded] = await finishMoves(runner, ns, survivorId, absorbed);
  const retired = await retiredMoves(
    runner,
    ns,
    edges,
    new Set(current.map((r) => r.id)),
    absorbedId,
    survivorId,
    recorded,
  );
  const stancesRetired = await retiredPreferenceMoves(
    runner,
    ns,
    stances,
    new Set(prefs.keys()),
    absorbedId,
    survivorId,
    recorded,
  );
  const oldSteps = new Map<string, string>();
  for (const [key, id] of recorded) {
    const [kind, rid] = JSON.parse(key) as [string, string];
    if (kind === "relation") oldSteps.set(rid, id);
  }
  for (const [rw] of retired) oldSteps.set(rw.original.id as string, rw.id);
  const moving = new Set([...current.map((r) => r.id), ...finished, ...oldSteps.keys()]);
  const facts: ParsedExtraction = {
    entities: [],
    relations: current.map((r) =>
      parseOrThrow(
        RelationInput,
        {
          ...pick(r, ["from_entity", "type", "to_entity", "properties", "event_time"]),
          id: ownId(r.id, ids.relationId(r.from_entity, r.type, r.to_entity)),
        },
        "relation",
      ),
    ),
    preferences: [...prefs.keys()].sort(comparePy).map((pid) => {
      const p = prefs.get(pid)!;
      const id = ownId(p.id, ids.preferenceId(p.subject_entity, p.stance, p.key, p.value_entity));
      const fields = [
        "subject_entity",
        "stance",
        "key",
        "value_entity",
        "about_entity",
        "strength",
        "properties",
        "event_time",
      ] as const;
      return parseOrThrow(PreferenceInput, { ...pick(p, fields), id }, "preference");
    }),
    decisions: traces.map((d) => {
      const steps = d.steps.filter(
        (s) => moving.has(s.relation_id) || ![s.from_entity, s.to_entity].includes(absorbedId),
      );
      const fields = [
        "title",
        "actor_entity",
        "summary",
        "rationale",
        "outcome_entity",
        "alternative_entities",
        "status",
        "event_time",
      ] as const;
      const id = ownId(d.id, ids.decisionId(d.actor_entity, d.title));
      return parseOrThrow(
        DecisionTraceInput,
        { ...pick(d, fields), id, steps: steps.map((s) => s.relation_id) },
        "decision",
      );
    }),
    extraction_fingerprint: null,
    exported_at: null,
  };
  const rowsOf = (target: string): Promise<Props[]> => ops.nodesWhere(runner, ns, L_EVIDENCE, "target_id", [target]);
  const raw = new Map<string, Props[]>();
  for (const r of current) {
    const rows = await rowsOf(r.id);
    raw.set(r.id, rows.length || r.source_count ? rows : [ops.handRow(r.properties)]);
  }
  const evidence = new Map([...raw].map(([rid, rows]) => [rid, rows.map(decodeEvidence)] as const));
  const own = await rowsOf(absorbedId);
  if (!own.length && !absorbed.source_count && !absorbed.placeholder) {
    own.push(ops.handRow(absorbed.properties, [...absorbed.aliases, absorbed.name]));
  }
  const rids = ops.dedupList(edges.map((e) => e.props.id as string));

  const candidate = parseOrThrow(
    EntityInput,
    pick(absorbed, ["type", "name", "aliases", "external_ids", "properties"]),
    "entity",
  );
  const merge: PendingMerge = {
    absorbed_id: absorbedId,
    survivor_id: survivorId,
    candidate,
    decision: { confidence: decision[0], reason: decision[1], matched: [] },
    added_aliases: [],
    replaced_aliases: [],
    added_external_ids: [],
    added_properties: [],
    rewrites: [],
  };
  noteAdded(merge, absorbInto(survivor, candidate, absorbed.name));
  const resolution: Resolution = { facts, merges: [merge], warnings: [], via: new Map() };
  const held: Array<[MergeRewrite, ParsedRelationInput["evidence"]]> = [];
  const mapping = new Map([[absorbedId, survivorId]]);
  const rewritten = await rewriteRefs(
    runner,
    ns,
    facts,
    mapping,
    new Map([[absorbedId, merge]]),
    resolution.warnings,
    resolution.via!,
    held,
    true,
    new Set([...rids, ...prefs.keys(), ...tids]),
    oldSteps,
  );
  for (const [rw] of held) {
    const rid = ridOf(parseOrThrow(RelationInput, rw.original, "relation"));
    const rows = raw.get(rid)!.filter((row) => "id" in row);
    rw.evidence = rows.map(decodeEvidence);
    const vias = rows.map(ops.evidenceVia);
    rw.evidence_via = vias.some((v) => !isDirect(v)) ? vias : [];
    evidence.delete(rid);
    raw.delete(rid);
  }
  merge.rewrites.push(...[...retired, ...stancesRetired].map(([rw]) => rw));
  const leaving = ops.beginMove(found.get(absorbedId)!, "merge_to", survivorId);
  const saved = await runner.getNode(ns, L_MERGE, ids.entityMergeId(survivorId, absorbedId));
  const bare = saved?.move_id === leaving.move_id ? [] : [ops.HAND];
  const backing = new Map<string, Evidence[]>();
  for (const row of await ops.nodesWhere(
    runner,
    ns,
    L_EVIDENCE,
    "target_id",
    traces.map((d) => d.id),
  )) {
    const did = row.target_id as string;
    const held = backing.get(did) ?? [];
    held.push(decodeEvidence(row));
    backing.set(did, held);
  }
  for (const rw of merge.rewrites.filter((r) => r.kind === "decision")) {
    const did = originalId(rw);
    if (did !== rw.id) rw.evidence = backing.get(did) ?? bare;
  }
  await runner.upsertNodes(ns, L_ENTITY, [[absorbedId, leaving]]);
  const merges = await saveMerges(runner, ns, resolution, sourceId, null, [], at, note, actor, leaving.move_id);
  const liveIds = new Map([...evidence.keys()].map((rid, i) => [rid, ridOf(rewritten.relations[i]!)] as const));
  const livePids = new Map([...prefs.keys()].sort(comparePy).map((pid, i) => [pid, pidOf(rewritten.preferences[i]!)]));
  await tagEvidence(runner, ns, [...retired, ...stancesRetired], merges[0]!.id);
  await moveRetired(runner, ns, retired, new Map([[absorbedId, survivorId]]), false, liveIds);
  await moveRetiredPreferences(runner, ns, stancesRetired, absorbedId, survivorId, at, false, livePids);
  const [entity] = await ops.upsertEntities(
    runner,
    ns,
    [redirect(candidate, survivor)],
    own.map(decodeEvidence),
    at,
    new Set(),
    new Map([[survivorId, own.map((row) => ops.movedVia(row, [merges[0]!.id]))]]),
    new Map([[survivorId, own.map(ops.evidenceValues)]]),
    true,
    new Map([[survivorId, { merged: { [merges[0]!.id]: ops.aliasMarks(found.get(absorbedId)) } }]]),
  );
  if (found.get(absorbedId)!.manual) {
    const kept = (await runner.getNode(ns, L_ENTITY, survivorId))!;
    await runner.upsertNode(ns, L_ENTITY, survivorId, { ...kept, manual: true }, { extra_label: entity!.type });
  }
  const items = [...evidence.values()].map((ev, i) => [rewritten.relations[i]!, ev] as const);
  const oldPids = [...prefs.keys()].sort(comparePy);
  const dids = rewritten.decisions.map(tidOf);
  const olds = [...oldPids, ...traces.map((d) => d.id)];
  const news = [...rewritten.preferences.map(pidOf), ...dids];
  const moved = new Map(olds.map((old, i) => [old, news[i]!]));
  await ops.clearPendingTombstones(runner, ns, "entity", new Map([[absorbedId, absorbed.created_at]]));
  await ops.clearPendingTombstones(runner, ns, "relation", ops.firstCreated(edges));
  for (const [i, rid] of [...evidence.keys()].entries()) {
    if (ridOf(items[i]![0]) === rid) await runner.deleteEdges(ns, rid);
  }
  for (const pid of oldPids) if (moved.get(pid) === pid) await runner.deleteEdges(ns, pid);
  const settle = contradiction === "supersede";
  const settlementWarnings: InsertWarning[] = [];
  const targets = new Set([...rewritten.relations.map(ridOf), ...retired.map(([rw]) => rw.original.id as string)]);
  const left = rids.filter((rid) => !targets.has(rid));
  const started = merges[0]!.created_at.getTime() >= absorbed.created_at.getTime() ? merges[0]!.rewrites : [];
  const begun = started.filter((rw) => rw.kind === "relation");
  const versions = await ops.relationVersions(runner, ns, [
    ...new Set(begun.filter((rw) => rw.existed).map((rw) => rw.id)),
  ]);
  const since = toIso(merges[0]!.created_at)!;
  const wasCurrent = new Set(
    [...versions].flatMap(([rid, edges]) => {
      const before = edges.filter((e) => (e.props.created_at as string) < since);
      before.sort((a, b) => ops.revisionOf(b) - ops.revisionOf(a));
      return before.length && before[0]!.props.invalidated_at == null ? [rid] : [];
    }),
  );
  const fresh = new Set(
    begun
      .filter((rw) => !wasCurrent.has(rw.id))
      .map((rw) => ridOf(parseOrThrow(RelationInput, rw.original, "relation"))),
  );
  const relations = await ops.upsertRelations(runner, ns, items, null, at, {
    contradiction: settle ? "supersede" : "off",
    caps: settle ? caps : null,
    warnings: settlementWarnings,
    via: [...raw.values()].map((rows, i) =>
      rows.map((row) => ops.movedVia(row, statementsOf(resolution, items[i]![0]))),
    ),
    values: [...raw.values()].map((rows) => rows.map(ops.evidenceValues)),
    replaces: new Map(left.map((rid) => [rid, fresh.has(rid) ? undefined : liveIds.get(rid)])),
    moving: true,
  });
  const preferences = await ops.upsertPreferences(
    runner,
    ns,
    rewritten.preferences,
    null,
    at,
    settlementWarnings,
    false,
  );
  const renamed = new Map([...[...evidence.keys()].map((rid, i) => [rid, ridOf(items[i]![0])] as const), ...moved]);
  const ended = [...current, ...prefs.values()].filter((v) => !v.is_current);
  await ops.retireMoved(runner, ns, ended, renamed, at);
  if (settle) {
    for (const pref of preferences) {
      const current = await ops.getPreference(runner, ns, pref.id);
      if (current) {
        const [, warnings] = await ops.settlePreference(runner, ns, current);
        settlementWarnings.push(...warnings);
      }
    }
  }
  const stored: Preference[] = [];
  for (const pref of preferences)
    stored.push(ops.preferenceOf((await ops.preferenceEdges(runner, ns, pref.id)).at(-1)!));
  const decisions: DecisionTrace[] = [];
  for (const [i, d] of dryRun ? [] : rewritten.decisions.entries()) {
    decisions.push(
      await ops.upsertTrace(runner, ns, {
        ...pick(d, ["title", "actor_entity", "summary", "rationale", "outcome_entity", "event_time"]),
        tid: dids[i]!,
        step_rel_ids: [...d.steps],
        alternative_entities: [...d.alternative_entities],
        status: d.status ?? DEFAULT_STATUS,
        created_at: traces[i]!.created_at,
        updated_at: at,
      }),
    );
  }
  await moveEvidence(runner, ns, moved);
  const stated = [...moved.values(), ...stancesRetired.map(([rw]) => rw.id)];
  if (!dryRun) {
    await ops.renameStatedRefs(runner, ns, stated, new Map([[absorbedId, survivorId]]), merges[0]!.id);
  }
  for (const tid of dryRun ? [] : [...tids].sort(comparePy))
    if (moved.get(tid) !== tid) await ops.deleteMovedTrace(runner, ns, tid, touching.get(tid));
  for (const pid of oldPids) if (moved.get(pid) !== pid) await runner.deleteEdges(ns, pid);
  for (const rid of left) {
    await ops.deleteEvidence(runner, ns, rid);
    await runner.deleteEdges(ns, rid);
  }
  await runner.deleteNodes(ns, L_PROFILE, [profile]);
  await ops.deleteEvidence(runner, ns, absorbedId);
  await ops.deleteEntityNodes(runner, ns, [absorbedId]);
  const result: InsertResult = {
    source_id: null,
    source_version: null,
    created_at: at,
    entities: [entity!],
    relations: ops.uniqueById(relations),
    preferences: ops.uniqueById(stored),
    decisions,
    warnings: [
      ...mergeWarnings(merges),
      ...[...settlementWarnings, ...resolution.warnings].map((w) => ({ ...w, source_id: sourceId })),
    ],
    held: [],
    merges,
    tiers: {},
    source_diff: null,
    status: "unchanged",
    outcomes: noOutcomes(),
    usage: null,
  };
  if (contradiction === "warn") await warnConflicts(runner, ns, [result], sourceId, caps);
  return dryRun ? { ...result, entities: [survivor], relations: [], preferences: [] } : result;
}

/**
 * Add to the last of some merges a warning for each conflict the facts they moved are left in once all are done.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param results (readonly InsertResult[]): what each merge returned, in order.
 * @param sourceId (string | null): the insert that made the merges, which the warnings name.
 * @param caps (ReadonlyMap<string, ops.RelationCap> | null): the schema's relation limits.
 * @return (Promise<void>): nothing.
 */
async function warnConflicts(
  runner: Runner,
  ns: string,
  results: readonly InsertResult[],
  sourceId: string | null,
  caps: ReadonlyMap<string, ops.RelationCap> | null,
): Promise<void> {
  const written = (record: Relation | Preference, res: InsertResult) =>
    epochMicros(record.created_at) === epochMicros(res.created_at);
  const relations = results.flatMap((res) => res.relations.filter((r) => written(r, res)));
  const preferences = results.flatMap((res) => {
    const survivor = res.merges[0]!.survivor_id;
    return res.preferences.filter((p) => written(p, res) && [p.subject_entity, p.value_entity].includes(survivor));
  });
  const [moved, stated] = [ops.uniqueById(relations), ops.uniqueById(preferences)];
  const found = await ops.movedConflicts(runner, ns, moved, stated, caps);
  results.at(-1)!.warnings.push(...found.map((w) => ({ ...w, source_id: sourceId })));
}

/**
 * Write again what a cut-off merge of the same pair deleted to move under the same id, from its record.
 *
 * A relation or preference that keeps its id is deleted before it is written on the survivor, since one id holds one pair of ends. The record is written first, so it still names each one; a relation is written again until its evidence carries the merge. A record older than the absorbed entity belongs to an earlier merge, and is left alone.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param survivorId (string): the surviving entity.
 * @param absorbed (Entity): the absorbed entity.
 * @return (Set<string>): the ids of the relations the record moves under their own ids.
 */
async function finishMoves(
  runner: Runner,
  ns: string,
  survivorId: string,
  absorbed: Entity,
): Promise<[Set<string>, Map<string, string>]> {
  const mid = ids.entityMergeId(survivorId, absorbed.id);
  const stored = [...(await ops.nodesById(runner, ns, L_MERGE, [mid])).values()];
  const records = (await decodeMerges(runner, ns, stored)).filter((r) => r.reverted_at === null);
  const kept = new Set<string>();
  if (!records.length || records[0]!.created_at.getTime() < absorbed.created_at.getTime()) return [kept, new Map()];
  const via = ops.viaOf([mid]);
  const recorded = new Map(
    records[0]!.rewrites
      .filter((rw) => rw.retired)
      .map((rw) => [JSON.stringify([rw.kind, rw.original.id as string]), rw.id] as const),
  );
  for (const rw of records[0]!.rewrites) {
    if (rw.dropped || rw.kind === "decision" || rw.retired) continue;
    if (rw.kind === "preference") {
      const pref = parseOrThrow(PreferenceInput, rw.original, "preference");
      if (rw.id === pidOf(pref) && !(await ops.preferenceExists(runner, ns, rw.id))) {
        const rewritten = parseOrThrow(PreferenceInput, rw.rewritten, "preference");
        await ops.upsertPreferences(runner, ns, [rewritten], null, now(), null, false);
      }
      continue;
    }
    if (rw.id !== ridOf(parseOrThrow(RelationInput, rw.original, "relation"))) continue;
    kept.add(rw.id);
    const rows = await ops.nodesWhere(runner, ns, L_EVIDENCE, "target_id", [rw.id]);
    const carried = (r: Props): boolean => ops.evidenceVia(r).some((s) => s.split(" ").includes(mid));
    if ((await ops.relationExists(runner, ns, rw.id)) && rows.every(carried)) continue;
    await runner.deleteEdges(ns, rw.id);
    const rel = parseOrThrow(RelationInput, rw.rewritten, "relation");
    await ops.upsertRelations(runner, ns, [[rel, rows.map(decodeEvidence)]], null, now(), {
      via: [rows.map((r) => ops.movedVia(r, [via]))],
      values: [rows.map(ops.evidenceValues)],
      moving: true,
    });
  }
  return [kept, recorded];
}

/**
 * The id that holds a moved history while its own id is deleted and written again.
 *
 * @param objectId (string): the id that stays the same through the move.
 * @return (string): the temporary id, the same on every retry.
 */
const parkedId = (objectId: string): string => `${objectId}:moving`;

/**
 * Whether a fact written since the merge holds the id a retired move would restore, so unmerge would overwrite it.
 *
 * A move under a new id needs its original id free; one that kept its id needs no version on the absorbed entity. Versions older than the merge are ones it carried, which a cut-off unmerge has already written back.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rw (MergeRewrite): the retired move.
 * @param absorbedId (string): the entity the unmerge restores.
 * @param mergedAt (Date): when the merge was made.
 * @return (Promise<boolean>): true when the original id is taken.
 */
async function restoreTaken(
  runner: Runner,
  ns: string,
  rw: MergeRewrite,
  absorbedId: string,
  mergedAt: Date,
): Promise<boolean> {
  const original = rw.original.id as string;
  const relation = rw.kind === "relation";
  const keep = (type: string) => (relation ? ops.isRelationType(type) : PREFERENCE_EDGE_TYPES.includes(type));
  let versions = (await runner.listEdgeVersions(ns, original)).filter((e) => keep(e.type));
  const ends = [absorbedId, ids.profileId(absorbedId)];
  if (original === rw.id) versions = versions.filter((e) => ends.includes(e.from_id) || ends.includes(e.to_id));
  const decode = relation ? ops.relationOf : ops.preferenceOf;
  return versions.length > 0 && versions.every((e) => decode(e).created_at > mergedAt);
}

interface Parted {
  rw: MergeRewrite;
  back: EdgeRow[];
  stay: EdgeRow[];
  carried: Props[];
  stated: Props[];
  stayId: string;
  taken: boolean;
}

/**
 * Every stored version of one relation or preference.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param kind (string): "relation" or "preference".
 * @param rid (string): its id.
 * @return (Promise<EdgeRow[]>): the edge rows.
 */
async function storedVersions(runner: Runner, ns: string, kind: string, rid: string): Promise<EdgeRow[]> {
  const keep = (type: string) =>
    kind === "relation" ? ops.isRelationType(type) : PREFERENCE_EDGE_TYPES.includes(type);
  return (await runner.listEdgeVersions(ns, rid)).filter((e) => keep(e.type));
}

/**
 * Whether a version written after a merge only continues the one before it, instead of stating the fact again.
 *
 * It does when the version before was not retired, when it only changes what retired that one or when, or when what retired that one was deleted, or was itself retired in the same write by something else, which brings the fact back.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rw (MergeRewrite): the retired move.
 * @param before (EdgeRow): the version before it.
 * @param version (EdgeRow): the version, which no new evidence came with.
 * @return (Promise<boolean>): true when the version belongs with the history the merge carried.
 */
async function broughtBack(
  runner: Runner,
  ns: string,
  rw: MergeRewrite,
  before: EdgeRow,
  version: EdgeRow,
): Promise<boolean> {
  if (!before.props.invalidated_at) return true;
  const [old, now] = [before.props, version.props];
  if (
    now.invalidated_known_at === now.created_at &&
    now.event_time === (old.event_time || old.created_at) &&
    ["properties_json", "strength", "about_entity"].every((key) => now[key] === old[key]) &&
    ["invalidated_by", "invalidated_at"].some((key) => now[key] !== old[key])
  )
    return true;
  const by = before.props.invalidated_by as string | null | undefined;
  if (!by || (await runner.nodeExists(ns, L_SOURCE_VERSION, by))) return false;
  const retirers = await storedVersions(runner, ns, rw.kind, by);
  return (
    retirers.length === 0 ||
    retirers.some((e) => e.props.invalidated_known_at === version.props.created_at && e.props.invalidated_by !== rw.id)
  );
}

/**
 * Split a moved retired relation between what the merge carried and what was stated since.
 *
 * The evidence rows the merge tagged go back, and every other one stays. The versions the merge recorded go back with any later ones that only continue them, and the survivor keeps the versions from the first later statement on, or a copy of the newest one when the later evidence wrote no version. A version is one the merge recorded when its revision and its creation time both match, since a relation deleted and stated again starts at revision 1 again. When none of them is still stored, nothing moves back. The record of hand updates goes to both, and the one that goes back keeps only those made before the versions that stay.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rw (MergeRewrite): the retired move.
 * @param versions (readonly EdgeRow[]): every stored version under the moved id.
 * @param mergeId (string): the merge being reverted.
 * @return (Promise<Parted>): what moves back and what stays, under the id it stays at.
 */
async function partRetired(
  runner: Runner,
  ns: string,
  rw: MergeRewrite,
  versions: readonly EdgeRow[],
  mergeId: string,
): Promise<Parted> {
  const group = [...new Map(versions.map((e) => [ops.revisionOf(e), e])).values()].sort(
    (a, b) => ops.revisionOf(a) - ops.revisionOf(b),
  );
  const out: Parted = { rw, back: group, stay: [], carried: [], stated: [], stayId: rw.id, taken: false };
  const key = (revision: number, createdAt: unknown): string => JSON.stringify([revision, createdAt]);
  const held = new Set(rw.carried.map((v) => key(Number(v.revision), v.created_at)));
  const carried = (e: EdgeRow): boolean => held.has(key(ops.revisionOf(e), e.props.created_at));
  if (held.size && !group.some(carried)) return { ...out, back: [] };
  if (!held.size) return out;
  for (const row of await ops.nodesWhere(runner, ns, L_EVIDENCE, "target_id", [rw.id])) {
    const statements = ops.evidenceVia(row);
    const edited = row.source_version === ops.EDITED.source_version;
    const hit = statements.filter((held) => edited || held.split(" ").includes(mergeId));
    const rest = statements.filter((held) => !hit.includes(held));
    const back = ops.dedupList(hit.map((held) => ops.viaOf(held.split(" ").filter((m) => m !== mergeId))));
    for (const [kept, rows] of [
      [back, out.carried],
      [rest, out.stated],
    ] as const) {
      if (kept.length) rows.push({ ...row, via: deepEqual(kept, [ops.DIRECT]) ? null : kept });
    }
  }
  const stamps = new Set(out.stated.map((row) => row.created_at));
  let cut = -1;
  for (const [i, e] of group.entries()) {
    if (i === 0 || carried(e)) continue;
    if (stamps.has(e.props.created_at) || !(await broughtBack(runner, ns, rw, group[i - 1]!, e))) {
      cut = i;
      break;
    }
  }
  if (cut === -1 && !out.stated.length) return out;
  out.back = cut === -1 ? group : group.slice(0, cut);
  out.stay = cut === -1 ? group.slice(-1) : group.slice(cut);
  out.stated.push(...out.carried.filter((row) => row.source_version === ops.EDITED.source_version));
  if (cut !== -1) out.carried = ops.editsBefore(out.carried, group[cut]!.props.created_at as string);
  const last = out.back[out.back.length - 1]!;
  const newest = out.stay[out.stay.length - 1]!;
  const props: Props = { ...last.props };
  if (!carried(last) && !props.invalidated_at) props.is_current = true;
  if ("source_count" in props) {
    const sources = new Set(out.carried.filter((row) => !ops.isHand(row)).map((row) => row.source_id)).size;
    props.source_count = Math.min(Number(props.source_count), sources);
    const count = (await ops.liveSources(runner, ns, out.stated)).get(rw.id)?.size ?? 0;
    out.stay = [...out.stay.slice(0, -1), { ...newest, props: { ...newest.props, source_count: count } }];
  }
  out.back = [...out.back.slice(0, -1), { ...last, props }];
  if (rw.id === rw.original.id) {
    if (rw.kind === "relation") out.stayId = ids.relationId(newest.from_id, newest.type, newest.to_id);
    else {
      const p = ops.preferenceOf(newest);
      out.stayId = ids.preferenceId(p.subject_entity, p.stance, p.key, p.value_entity);
    }
    out.taken = (await storedVersions(runner, ns, rw.kind, out.stayId)).length > 0;
  }
  if ("source_count" in props)
    await ops.dropWitnesses(runner, ns, [...new Set([rw.id, rw.original.id as string, out.stayId])]);
  return out;
}

/**
 * Save how an unmerge parts its retired relations before it changes any, or read what a cut-off one saved.
 *
 * Moving the rows back rewrites what the plan was worked out from, so a retry follows the saved plan instead of working it out again. What was stated since the plan was saved joins what stays.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param node (Props): the merge record node, which holds the plan until the merge is reverted.
 * @param parts (readonly Parted[]): the moves as parted from the rows stored now.
 * @param at (Date): when the plan is saved.
 * @return (Promise<Parted[]>): the parted moves to carry out.
 */
async function planned(runner: Runner, ns: string, node: Props, parts: readonly Parted[], at: Date): Promise<Parted[]> {
  if (!node.undo_json) {
    const plan = parts
      .filter((part) => part.stay.length || part.carried.length)
      .map(({ rw, back, stay, carried, stated, stayId, taken }) => [
        rw.original.id,
        { back, stay, carried, stated, stay_id: stayId, taken },
      ]);
    if (plan.length) {
      const undo = JSON.stringify({ at: toIso(at), parts: Object.fromEntries(plan) });
      await runner.upsertNodes(ns, L_MERGE, [[node.id as string, { ...node, undo_json: undo }]]);
    }
    return [...parts];
  }
  type Held = Omit<Parted, "rw" | "stayId"> & { stay_id: string };
  const saved = JSON.parse(node.undo_json as string) as { at: string; parts: Record<string, Held> };
  const since = epochMicros(fromIso(saved.at)!);
  const later = (row: Props): boolean => epochMicros(fromIso(row.created_at)!) > since;
  return parts.map((part) => {
    const held = saved.parts[part.rw.original.id as string];
    if (held === undefined) return part;
    const { stay_id: stayId, ...rest } = held;
    return {
      rw: part.rw,
      ...rest,
      stayId,
      stay: [...held.stay, ...[...part.back, ...part.stay].filter((e) => later(e.props))],
      stated: [...held.stated, ...part.stated.filter(later)],
    };
  });
}

/**
 * Put the evidence of some parted moves, all of it moved back, on the original id, the id that stays, or both.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param parts (readonly Parted[]): the parted moves.
 * @return (Promise<void>): nothing.
 */
async function partEvidence(runner: Runner, ns: string, parts: readonly Parted[]): Promise<void> {
  const fresh = parts.flatMap((part) => [
    ...part.carried.map((row) => evidenceAt(row, part.rw.original.id as string)),
    ...part.stated.map((row) => evidenceAt(row, part.stayId)),
  ]);
  if (!fresh.length) return;
  const written = new Set(fresh.map(([evid]) => evid));
  const old = parts.flatMap((part) => part.stated.map((row) => evidenceAt(row, part.rw.original.id as string)[0]));
  await runner.upsertNodes(ns, L_EVIDENCE, fresh);
  await runner.deleteNodes(
    ns,
    L_EVIDENCE,
    old.filter((evid) => !written.has(evid)),
  );
}

/**
 * Write the versions that stay on the survivor as a history of their own, numbered from 1.
 *
 * Where the survivor already has the relation under the id it would take, only the evidence joins it. What they retired since the merge points at the id they stay at.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param parted (readonly Parted[]): the parted moves, already moved back.
 * @param since (Date): when the merge was made.
 * @return (Promise<void>): nothing.
 */
async function keepStated(runner: Runner, ns: string, parted: readonly Parted[], since: Date): Promise<void> {
  const parts = parted.filter((part) => part.stay.length);
  for (const [label, kind] of [
    [L_ENTITY, "relation"],
    [L_PROFILE, "preference"],
  ] as const) {
    const rows = parts
      .filter((part) => part.rw.kind === kind && !part.taken)
      .flatMap((part) =>
        part.stay.map(
          (e, i): EdgeWrite => [e.type, e.from_id, e.to_id, { ...e.props, id: part.stayId, revision: i + 1 }],
        ),
      );
    ops.precheckEdges(runner, ns, label, L_ENTITY, rows);
    if (!rows.length) continue;
    await ops.schedule(
      runner,
      ns,
      rows.map(([, , , props]) => props),
    );
    await runner.createEdges(ns, label, L_ENTITY, rows);
  }
  for (const part of parts) {
    const relation = part.rw.kind === "relation";
    const original = part.rw.original.id as string;
    const edge = relation && part.taken ? await runner.getCurrentEdge(ns, part.stayId) : null;
    if (edge !== null) {
      const stated = await ops.nodesWhere(runner, ns, L_EVIDENCE, "target_id", [part.stayId]);
      const count = (await ops.liveSources(runner, ns, stated)).get(part.stayId)?.size ?? 0;
      if (edge.props.source_count !== count) {
        await runner.updateCurrentEdge(ns, part.stayId, { source_count: count });
      }
    }
    const gone = part.stay.map((s) => ({ ...s, props: { ...s.props, id: original } }));
    const ended = relation
      ? await ops.retiredBy(runner, ns, part.stay, new Set([original]))
      : await ops.staleStances(runner, ns, gone);
    const retired = ended
      .filter((e) => {
        const known = fromIso(e.props.invalidated_known_at);
        return known !== null && epochMicros(known) > epochMicros(since);
      })
      .map((e): EdgeWrite => [e.type, e.from_id, e.to_id, { ...e.props, invalidated_by: part.stayId }]);
    if (retired.length) await runner.createEdges(ns, relation ? L_ENTITY : L_PROFILE, L_ENTITY, retired);
  }
}

/**
 * Mark the evidence of some retired moves as carried by the merge, so unmerge tells it from what comes later.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param moves (ReadonlyArray<readonly [MergeRewrite, readonly EdgeRow[]]>): the moves, before they are written.
 * @param mergeId (string): the merge.
 * @return (Promise<void>): nothing.
 */
async function tagEvidence(
  runner: Runner,
  ns: string,
  moves: ReadonlyArray<readonly [MergeRewrite, readonly EdgeRow[]]>,
  mergeId: string,
): Promise<void> {
  const targets = moves.map(([rw]) => rw.original.id as string);
  const rows = await ops.nodesWhere(runner, ns, L_EVIDENCE, "target_id", targets);
  if (!rows.length) return;
  await runner.upsertNodes(
    ns,
    L_EVIDENCE,
    rows.map((row) => [row.id as string, { ...row, via: ops.movedVia(row, [mergeId]) }] as const),
  );
}

/**
 * Merge the entities a fuzzy candidate also matched into its target, so clusters do not depend on insert order. Each bridge merges the group of the other match into the group of the target as it is joined. A pair whose groups' external ids clash, or whose absorbed group has a certified relation, stays apart.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param bridges (ReadonlyArray<[string, string, string, number, string]>): each candidate, its target, another entity it matched, and that match's confidence and reason.
 * @param schema (ParsedSchema | null): the active schema, for type compatibility.
 * @param sourceId (string | null): the inserted source, if any.
 * @param contradiction (string): "warn" reports the contradictions the merges leave, "off" skips the check.
 * @param caps (ReadonlyMap<string, ops.RelationCap> | null): the schema's relation limits.
 * @return (InsertResult[]): one result per merge made.
 */
export async function mergeBridges(
  runner: Runner,
  ns: string,
  bridges: ReadonlyArray<[string, string, string, number, string]>,
  schema: ParsedSchema | null,
  sourceId: string | null,
  contradiction = "off",
  caps: ReadonlyMap<string, ops.RelationCap> | null = null,
): Promise<InsertResult[]> {
  const parent = new Map<string, string>();
  const results: InsertResult[] = [];
  for (const [, target, other, confidence, reason] of bridges) {
    const survivor = root(parent, target);
    const absorbed = root(parent, other);
    if (survivor === absorbed) continue;
    const found = await ops.nodesById(runner, ns, L_ENTITY, [survivor, absorbed]);
    if (
      found.size < 2 ||
      externalIdClash(decodeEntity(found.get(absorbed)!).external_ids, decodeEntity(found.get(survivor)!).external_ids)
    ) {
      continue;
    }
    try {
      const decision: [number, string] = [confidence, reason];
      results.push(await mergeEntities(runner, ns, survivor, absorbed, schema, decision, sourceId));
    } catch (err) {
      if (!(err instanceof ValidationError) || err.code !== "relation_certified") throw err;
      continue;
    }
    parent.set(absorbed, survivor);
  }
  if (contradiction === "warn" && results.length) await warnConflicts(runner, ns, results, sourceId, caps);
  return results;
}

/**
 * Fold the merges mergeBridges made into an insert's result, dropping what they moved off each absorbed entity.
 *
 * @param result (InsertResult): the insert's result.
 * @param bridged (readonly InsertResult[]): what mergeBridges returned.
 * @return (InsertResult): the result with each merge's survivor, moved objects, record, and warnings.
 */
export function foldBridges(result: InsertResult, bridged: readonly InsertResult[]): InsertResult {
  let out = result;
  for (const res of bridged) {
    const gone = res.merges[0]!.absorbed_id;
    out = {
      ...out,
      entities: ops.uniqueById([...out.entities.filter((e) => e.id !== gone), ...res.entities]),
      relations: ops.uniqueById([
        ...out.relations.filter((r) => r.from_entity !== gone && r.to_entity !== gone),
        ...res.relations,
      ]),
      preferences: ops.uniqueById([
        ...out.preferences.filter((p) => ![p.subject_entity, p.value_entity, p.about_entity].includes(gone)),
        ...res.preferences,
      ]),
      decisions: ops.uniqueById([...out.decisions, ...res.decisions]),
      warnings: [...out.warnings, ...res.warnings],
      merges: [...out.merges, ...res.merges],
    };
  }
  return out;
}

/**
 * List the merge records whose survivor is an entity, ordered by merge id.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param entityId (string): the surviving entity id, or the id of an absorbed entity.
 * @param skip (number): rows to skip.
 * @param limit (number): maximum rows.
 * @return (MergeRecord[]): the records; throws NotFoundError for an unknown entity with no records.
 */
export async function listMerges(
  runner: Runner,
  ns: string,
  given: string,
  skip: number,
  limit: number,
): Promise<MergeRecord[]> {
  const entityId = ids.canonicalEntityId(given);
  const gone = !(await runner.nodeExists(ns, L_ENTITY, entityId));
  const absorbed = gone ? await runner.matchNodes(ns, L_MERGE, { equals: { absorbed_id: entityId }, limit: 1 }) : [];
  const side = absorbed.length ? "absorbed_id" : "survivor_id";
  const rows = await runner.matchNodes(ns, L_MERGE, { equals: { [side]: entityId }, skip, limit });
  if (gone && !rows.length && skip === 0) throw await ops.missingEntity(runner, ns, entityId);
  return decodeMerges(runner, ns, rows);
}

/**
 * Rebuild stored merge records with their source and rewrite entries, in the order given.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rows (readonly Props[]): the stored merge record nodes.
 * @return (MergeRecord[]): the records.
 */
export async function decodeMerges(runner: Runner, ns: string, rows: readonly Props[]): Promise<MergeRecord[]> {
  const entries = await loadEntries(runner, ns, rows);
  return rows.map((r) => withoutHand(decodeMerge(r, entries.get(r.id as string))));
}

type Moved = Array<[MergeRewrite, MergeRewrite]>;

interface Split {
  carried: Array<[Evidence, string[], ops.StatedValues]>;
  changed: Array<[Props, string[]]>;
  emptied: string[];
  sources: Set<string>;
}

/**
 * The via entry of the statement one rewrite redirected: this merge and each other merge still redirecting it.
 *
 * An endpoint whose rewritten id differs from its original is still redirected by the merge of that original into that survivor, so a statement two merges redirect is told apart from one only this merge redirects.
 *
 * @param rw (MergeRewrite): a relation rewrite of the merge being reverted, as forwarded so far.
 * @param mergeId (string): the merge being reverted.
 * @return (string): the entry, as ops.viaOf gives it.
 */
function statementOf(rw: MergeRewrite, mergeId: string): string {
  const ends = (["from_entity", "to_entity"] as const).map((k) => [rw.original[k], rw.rewritten[k]] as const);
  const others = ends
    .filter(([old, next]) => old !== next)
    .map(([old, next]) => ids.entityMergeId(next as string, old as string));
  return ops.viaOf([mergeId, ...others]);
}

/**
 * Whether an evidence via entry is a rewrite's statement, or that statement moved on by earlier live merges.
 *
 * @param entry (string): one via entry of an evidence row.
 * @param statement (string): the rewrite's statement, from statementOf.
 * @param earlier (ReadonlySet<string>): the ids of the live merges made before the merge being reverted.
 * @return (boolean): whether the entry moves with the rewrite.
 */
function carries(entry: string, statement: string, earlier: ReadonlySet<string>): boolean {
  if (entry === statement) return true;
  const have = new Set(entry.split(" ").filter(Boolean));
  const want = statement.split(" ").filter(Boolean);
  const extra = [...have].filter((m) => !want.includes(m));
  return want.every((m) => have.has(m)) && extra.length > 0 && extra.every((m) => earlier.has(m));
}

/**
 * The via entry an evidence row takes back once a merge is reverted: the entry without that merge's id.
 *
 * @param entry (string): the via entry the row holds.
 * @param mergeId (string): the merge being reverted.
 * @return (string): the entry, as ops.viaOf gives it.
 */
const without = (entry: string, mergeId: string): string =>
  ops.viaOf(entry.split(" ").filter((m) => m && m !== mergeId));

/**
 * Split a relation's evidence between the statement one rewrite carried onto it and the ones that stay.
 *
 * Each row lists the statements that wrote it (see ops.evidenceVia). The rewrite's statement moves with the merge, minus that merge's id, so a row another merge also carried keeps that merge on its new relation, and a row an earlier merge moved before this one keeps that merge. Every other statement, stated directly, by another merge, or by another rewrite of this one, stays, so a row both kinds wrote is on both relations. The record of a hand write moves with any statement this merge carried, since a retype since then changes the rewrite's statement.
 *
 * @param rows (Props[]): the relation's stored evidence rows.
 * @param statement (string): the rewrite's statement, from statementOf.
 * @param mergeId (string): the merge being reverted.
 * @param earlier (ReadonlySet<string>): the ids of the live merges made before it.
 * @return (Split): the evidence to carry, each with its statements there; each row that stays with fewer statements; the rows no statement backs any more; and the distinct sources of the rows that stay.
 */
function splitEvidence(rows: Props[], statement: string, mergeId: string, earlier: ReadonlySet<string>): Split {
  const out: Split = { carried: [], changed: [], emptied: [], sources: new Set() };
  for (const row of rows) {
    const statements = ops.evidenceVia(row);
    const hand = ops.isHand(row);
    const hit = statements.filter((s) => carries(s, statement, earlier) || (hand && s.split(" ").includes(mergeId)));
    const rest = statements.filter((s) => !hit.includes(s));
    if (hit.length) {
      out.carried.push([
        decodeEvidence(row),
        ops.dedupList(hit.map((s) => without(s, mergeId))),
        ops.evidenceValues(row),
      ]);
      if (rest.length) out.changed.push([row, rest]);
      else out.emptied.push(row.id as string);
    }
    if (rest.length) out.sources.add(row.source_id as string);
  }
  return out;
}

/**
 * Take a merge's statements off a relation that stays, and recount the distinct sources its evidence keeps.
 *
 * The count is written before any row is changed or deleted, so a write that fails partway leaves the merge's rows in place and a retried unmerge finds them again; the evidence was already carried to the restored relation.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param relationId (string): the relation the merge rewrote onto.
 * @param split (Split): what splitEvidence found on it.
 * @return (Promise<void>): nothing.
 */
async function leaveEvidence(runner: Runner, ns: string, relationId: string, split: Split): Promise<void> {
  await ops.dropWitnesses(runner, ns, [relationId]);
  const edge = await runner.getCurrentEdge(ns, relationId);
  const count = [...split.sources].filter((id) => id !== ops.HAND.source_id).length;
  if (edge !== null && edge.props.source_count !== count) {
    await runner.updateCurrentEdge(ns, relationId, { source_count: count });
  }
  await writeSplit(runner, ns, split);
}

/**
 * Rewrite the evidence rows that keep fewer statements and delete the ones no statement backs.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param split (Split): what splitEvidence found.
 * @return (Promise<void>): nothing.
 */
async function writeSplit(runner: Runner, ns: string, split: Split): Promise<void> {
  if (split.changed.length) {
    const rows = split.changed.map(
      ([row, rest]) =>
        [row.id as string, { ...row, via: rest.length === 1 && rest[0] === ops.DIRECT ? null : rest }] as const,
    );
    await runner.upsertNodes(ns, L_EVIDENCE, rows);
  }
  if (split.emptied.length) await runner.deleteNodes(ns, L_EVIDENCE, split.emptied);
}

/**
 * Take a merge's statement off the survivor's evidence, and recount the distinct sources its evidence keeps.
 *
 * The count is written before any row is changed or deleted, as leaveEvidence does, and the evidence was already carried to the restored entity.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param entityId (string): the surviving entity.
 * @param split (Split): what splitEvidence found on it.
 * @return (Promise<void>): nothing.
 */
async function leaveEntityEvidence(runner: Runner, ns: string, entityId: string, split: Split): Promise<void> {
  await ops.dropWitnesses(runner, ns, [entityId]);
  const props = await runner.getNode(ns, L_ENTITY, entityId);
  const count = [...split.sources].filter((id) => id !== ops.HAND.source_id).length;
  if (props !== null && props.source_count !== count) {
    await runner.upsertNodes(ns, L_ENTITY, [[entityId, { ...props, source_count: count }]], {
      extra_label: props.type as string,
    });
  }
  await writeSplit(runner, ns, split);
}

const ENDING_KEYS = ["is_current", "invalidated_at", "invalidated_by", "invalidated_known_at"];

/**
 * Whether a relation version is what the statements, landing in some order, made of the version before.
 *
 * Each statement writes its event time and its properties over the earlier ones, so the event time and each property of the result come from one of the statements that gave it, and from the version before when none did.
 *
 * @param before (Relation): the version before the statements.
 * @param stated ({ properties: JsonObject; event_time?: Date | null }[]): the statements.
 * @param newest (Relation): the version after them.
 * @return (boolean): true when nothing but the statements shaped it.
 */
function explained(
  before: Relation,
  stated: { properties: JsonObject; event_time?: Date | null }[],
  newest: Relation,
): boolean {
  const times = stated.map((r) => toIso(r.event_time)).filter((time) => time !== null);
  if (!(times.length ? times : [toIso(before.event_time)]).includes(toIso(newest.event_time))) return false;
  const keys = new Set([...Object.keys(before.properties), ...Object.keys(newest.properties)]);
  for (const r of stated) for (const key of Object.keys(r.properties)) keys.add(key);
  for (const key of keys) {
    const said = stated.filter((r) => key in r.properties).map((r) => r.properties[key]);
    const outcomes = said.length
      ? said.map((value) => ops.mergeProps({}, { [key]: value })[key])
      : [before.properties[key]];
    if (!outcomes.some((outcome) => deepEqual(newest.properties[key], outcome))) return false;
  }
  return true;
}

/**
 * Put a relation that existed before the merge back to the version it had, when only the merge wrote after it.
 *
 * The versions the merge insert wrote carry its created_at. They are removed, and the version before them takes the place of the newest one, current or retired as it was, with any certification it had, only when nothing wrote after them, nothing certified their newest version, and the newest one is what the rewrites of every merge of that insert, reverted ones included, would have made of the version before, in some order. A version before them that was already retired stays retired as it was, unless someone wrote the relation by hand since. Otherwise a direct statement or a later write shaped the relation, and it stays as it is.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rec (MergeRecord): the merge being reverted.
 * @param rw (MergeRewrite): one of its rewrites onto the existing relation.
 * @param evidence (readonly Props[]): the relation's stored evidence rows.
 * @return (Promise<EdgeRow | null>): the newest edge row the undo removed, or null when it left the relation as it is.
 */
async function undoRevision(
  runner: Runner,
  ns: string,
  rec: MergeRecord,
  rw: MergeRewrite,
  evidence: readonly Props[],
): Promise<EdgeRow | null> {
  const edges = await ops.relationEdges(runner, ns, rw.id);
  const wrote = edges.map((e) => fromIso(e.props.created_at as string)!.getTime() === rec.created_at.getTime());
  const first = Math.max(0, wrote.indexOf(true));
  if (first === 0 || !wrote.slice(first).every(Boolean)) return null;
  const before = ops.relationOf(edges[first - 1]!);
  const newest = ops.relationOf(edges[edges.length - 1]!);
  const rows = await ops.scan(ops.nodeListing(runner, ns, L_MERGE, { equals: { created_at: toIso(rec.created_at) } }));
  const inserted = [rec, ...(await decodeMerges(runner, ns, rows)).filter((m) => m.id !== rec.id)];
  const stated = inserted
    .flatMap((m) => m.rewrites)
    .filter((r) => r.kind === rw.kind && r.id === rw.id && r.existed && !r.dropped)
    .map((r) => parseOrThrow(RelationInput, r.rewritten, "relation"));
  if (newest.certifications.length > 0 || !explained(before, stated, newest)) return null;
  const hand = evidence.filter((r) => ops.isHand(r) && ops.handStands(r) && ops.evidenceVia(r).includes(ops.DIRECT));
  const since = epochMicros(rec.created_at);
  if (before.invalidated_at && hand.some((r) => epochMicros(fromIso(r.direct_at ?? r.created_at)!) > since))
    return null;
  const kept: EdgeWrite[] = edges.slice(0, first - 1).map((e) => [e.type, e.from_id, e.to_id, e.props]);
  const last = edges[first - 1]!;
  const ended = edges[edges.length - 1]!.props;
  const ends = before.invalidated_at ? [] : ENDING_KEYS;
  const ending: Props = Object.fromEntries(ends.map((key) => [key, ended[key] ?? null]));
  const marks = before.certifications;
  const mark = marks.at(-1);
  if (mark?.until && epochMicros(mark.until) === epochMicros(rec.created_at)) {
    const history = marks.map((c) => ({ by: c.by, at: toIso(c.at), until: toIso(c.until), note: c.note }));
    history.at(-1)!.until = null;
    Object.assign(ending, { certified_at: toIso(mark.at), certified_by: mark.by, certifications_json: dumps(history) });
  }
  kept.push([last.type, last.from_id, last.to_id, { ...last.props, ...ending }]);
  await runner.createEdges(ns, L_ENTITY, L_ENTITY, kept);
  await runner.deleteEdges(ns, rw.id, edges.slice(first).map(ops.revisionOf));
  return edges[edges.length - 1]!;
}

/**
 * Give each preference an insert without a source restated unchanged its own version, when entities.merge wrote the current one over a retired one.
 *
 * Such a statement leaves no evidence, so without a version an unmerge could not tell it from the merge's write. Stating it once more changes nothing, since the current version is no longer the merge's.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param sourceId (string | null): the insert's source, whose evidence already tells when there is one.
 * @param preferences (Preference[]): the stored versions of the preferences the insert stated.
 * @param at (Date): the insert time.
 * @return (Promise<Preference[]>): the preferences, with each revised one in place of the merge's version.
 */
export async function reviseRestated(
  runner: Runner,
  ns: string,
  sourceId: string | null,
  preferences: Preference[],
  at: Date,
): Promise<Preference[]> {
  if (sourceId !== null) return preferences;
  const revised = new Map<string, Preference>();
  const wrote = (pref: Preference) => toIso(pref.created_at)!;
  const kept = preferences.filter((p) => p.revision >= 2 && p.is_current && wrote(p) !== toIso(at));
  const times = ops.dedupList(kept.map(wrote));
  const merges = await ops.nodesWhere(runner, ns, L_MERGE, "created_at", times, { reason: "manual" });
  const merged = new Set(merges.map((row) => row.created_at));
  for (const pref of kept) {
    if (revised.has(pref.id) || !merged.has(wrote(pref))) continue;
    const edge = await runner.getCurrentEdge(ns, pref.id);
    if (edge === null) continue;
    const props = { ...edge.props, revision: pref.revision + 1, created_at: toIso(at) };
    const ends = { value_entity: edge.to_id, profile_id: edge.from_id, stance: pref.stance };
    revised.set(pref.id, await ops.writePreferenceVersion(runner, ns, ends, props, true));
  }
  return preferences.map((p) => revised.get(p.id) ?? p);
}

/**
 * Whether a current source version stated a preference after a time, even when that changed nothing about it.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param targetId (string): the preference id.
 * @param at (string): the time.
 * @return (boolean): true when evidence was recorded, or its source version restored, after the time and still counts.
 */
async function statedSince(runner: Runner, ns: string, targetId: string, at: string): Promise<boolean> {
  const rows = await ops.nodesWhere(runner, ns, L_EVIDENCE, "target_id", [targetId]);
  const versions = ops.dedupList(rows.map((r) => r.source_version as string));
  const stored = await ops.nodesById(runner, ns, L_SOURCE_VERSION, versions);
  return rows.some((row) => {
    const version = stored.get(row.source_version as string);
    if (version?.replaced_by) return false;
    const restored = loads<Array<{ until?: string | null }>>(version?.replacements_json, []).at(-1)?.until;
    return [row.created_at as string | null | undefined, restored].some((time) => time && time > at);
  });
}

/** A source's statement of a relation, from when it was made until its source dropped it, if it did. */
interface Spell {
  readonly row: Props;
  readonly start: string | null;
  readonly since: string;
  readonly until?: string;
  readonly endedAt?: string;
  readonly endedBy?: string;
}

/** One replacement of a source version, as replacements_json keeps it. */
interface Replacement {
  readonly at: string;
  readonly by: string;
  readonly known_at: string;
  readonly until?: string | null;
}

const replacementsOf = (version: Props | undefined): Replacement[] =>
  loads<Replacement[]>(version?.replacements_json, []);

/**
 * List the statements one evidence row records of a relation, each with how its source dropped it.
 *
 * @param row (Props): the stored evidence row.
 * @param version (Props | undefined): its source version.
 * @return (Spell[]): the statements, oldest first.
 */
function spellsOf(row: Props, version: Props | undefined): Spell[] {
  const by = row.source_version as string;
  const ends = [
    ...(ops.evidenceValues(row).dropped ?? []).map((at) => ({ until: at, endedAt: at, endedBy: by })),
    ...replacementsOf(version).map((h) => ({ until: h.known_at, endedAt: h.at, endedBy: h.by })),
  ].sort((a, b) => comparePy(a.until, b.until));
  return ops.statedStarts(row).map(([start, since]) => ({ row, start, since, ...ends.find((e) => e.until > since) }));
}

/**
 * Whether a relation was retired along with a source version that retired itself and did not count until a time.
 *
 * @param edge (Props): the stored retired relation version.
 * @param versions (ReadonlyMap<string, Props>): the stored source versions by id; an erased one is not there.
 * @param at (string): the time.
 * @return (boolean): true when the version was still retired right before it, or its source was erased.
 */
function endedWith(edge: Props, versions: ReadonlyMap<string, Props>, at: string): boolean {
  const by = (edge.invalidated_by ?? "") as string;
  if (!versions.has(by)) return by.startsWith("sv:");
  return replacementsOf(versions.get(by)).some(
    (h) =>
      h.by === by &&
      h.at === edge.invalidated_at &&
      h.known_at === edge.invalidated_known_at &&
      h.known_at < at &&
      at <= (h.until || at),
  );
}

/** A relation whose statements since a merge are to be written again, and its evidence rows. */
type Restated = readonly [id: string, rows: readonly Props[]];

/**
 * Put a relation back with undoRevision, and list it for stateAgain when that retired one the merge had made current.
 *
 * It also did when nothing wrote a relation retired before the merge since, as after an unmerge that stopped.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rec (MergeRecord): the merge being reverted.
 * @param rw (MergeRewrite): one of its rewrites onto the existing relation.
 * @param rows (readonly Props[]): the relation's stored evidence rows.
 * @return (Promise<[EdgeRow[], Restated[]]>): the newest edge row the undo removed, and the relation, each if any.
 */
async function undoRelation(
  runner: Runner,
  ns: string,
  rec: MergeRecord,
  rw: MergeRewrite,
  rows: readonly Props[],
): Promise<[EdgeRow[], Restated[]]> {
  const removed = await undoRevision(runner, ns, rec, rw, rows);
  if (removed !== null) return [[removed], removed.props.is_current ? [[rw.id, rows]] : []];
  const props = (await ops.relationEdges(runner, ns, rw.id)).at(-1)?.props;
  const since = toIso(rec.created_at)!;
  const before = [props?.created_at, props?.invalidated_known_at].every((at) => at && (at as string) < since);
  return [[], before ? [[rw.id, rows]] : []];
}

/**
 * Save the time of a write stateAgain is about to make, so a retry of an unmerge cut off later takes it back.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param mergeId (string): the merge being reverted, whose record keeps the times until then.
 * @return (Promise<Date>): the time to write with.
 */
async function noteWrite(runner: Runner, ns: string, mergeId: string): Promise<Date> {
  const at = now();
  const node = (await runner.getNode(ns, L_MERGE, mergeId))!;
  const plan = { at: toIso(at), parts: {}, ...loads<{ restated?: string[] }>(node.undo_json, {}) };
  const undo = JSON.stringify({ ...plan, restated: [...(plan.restated ?? []), toIso(at)] });
  await runner.upsertNodes(ns, L_MERGE, [[mergeId, { ...node, undo_json: undo }]]);
  return at;
}

/**
 * Delete the versions of some relations that an unmerge cut off later wrote with stateAgain.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param relationIds (readonly string[]): the relations.
 * @param node (Props): the merge record node, which has the times noteWrite saved.
 * @return (Promise<void>): nothing.
 */
async function takeBackWrites(runner: Runner, ns: string, relationIds: readonly string[], node: Props): Promise<void> {
  const times = new Set(loads<{ restated?: string[] }>(node.undo_json, {}).restated ?? []);
  if (!times.size) return;
  for (const rid of new Set(relationIds)) {
    const wrote = (await ops.relationEdges(runner, ns, rid)).filter((e) => times.has(e.props.created_at as string));
    if (wrote.length) await runner.deleteEdges(ns, rid, wrote.map(ops.revisionOf));
  }
}

/**
 * Write what sources stated of a relation since a merge again, once the undo put it back as retired.
 *
 * The merge had made the relation current, so those statements changed nothing. Written over the retired version, in the
 * order they were made and with the same dates, they bring it back only where they would have without the merge, and
 * settle its max_count endpoints as they would have. One its source dropped since is written too when a later one
 * stands, as it can decide whether that one brings the relation back. None is written when none stands.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param mergeId (string): the merge being reverted.
 * @param restated (Restated): the relation, and its evidence rows, read before the undo.
 * @param merged (string): when the merge was made.
 * @param settling (ops.ContradictionOptions): the contradiction mode and the schema's max_count limits.
 * @return (Promise<void>): nothing.
 */
async function stateAgain(
  runner: Runner,
  ns: string,
  mergeId: string,
  [relationId, evidence]: Restated,
  merged: string,
  settling: ops.ContradictionOptions,
): Promise<void> {
  const rows = evidence.filter((r) => !ops.isHand(r) && ops.evidenceVia(r).includes(ops.DIRECT));
  const newest = async (): Promise<EdgeRow | undefined> => (await ops.relationEdges(runner, ns, relationId)).at(-1);
  const before = await newest();
  if (!before || before.props.is_current) return;
  const read = (found: readonly string[]): Promise<Map<string, Props>> =>
    ops.nodesById(runner, ns, L_SOURCE_VERSION, ops.dedupList(found));
  const stating = await read(rows.map((r) => r.source_version as string));
  const spells = rows.flatMap((row) => spellsOf(row, stating.get(row.source_version as string)));
  const made = spells.filter((s) => s.since > merged);
  if (made.every((s) => s.until)) return;
  const ending = [before.props.invalidated_by as string | null, ...made.map((s) => s.endedBy)];
  const versions = new Map([...stating, ...(await read(ending.filter((by) => typeof by === "string")))]);
  const steps = [
    ...made.map((spell) => ({ at: spell.since, ends: 0, spell })),
    ...made.flatMap((spell) => (spell.until ? [{ at: spell.until, ends: 1, spell }] : [])),
  ].sort(
    (a, b) => comparePy(a.at, b.at) || a.ends - b.ends || comparePy(a.spell.row.id as string, b.spell.row.id as string),
  );
  for (const { at: when, ends, spell } of steps) {
    const edge = (await newest())!;
    if (ends) {
      const backed = spells.some((s) => s.since <= when && (!s.until || s.until > when));
      if (!edge.props.is_current || backed) continue;
      const dropped = await noteWrite(runner, ns, mergeId);
      await ops.retireRelations(runner, ns, [[edge, spell.endedBy!, fromIso(spell.endedAt!)!]], dropped);
      if (settling.contradiction === "supersede") {
        await ops.restoreStated(runner, ns, "", [relationId], [], settling.caps, dropped);
      }
      continue;
    }
    const values = ops.evidenceValues(spell.row);
    const stated = {
      id: relationId,
      from_entity: edge.from_id,
      type: edge.type,
      to_entity: edge.to_id,
      properties: values.moved ? {} : (values.properties ?? {}),
      event_time: spell.start,
    };
    const at = await noteWrite(runner, ns, mergeId);
    await ops.upsertRelations(runner, ns, [[parseOrThrow(RelationInput, stated, "relation"), []]], null, at, {
      ...settling,
      warnings: [],
      returned: new Set(values.returned?.includes(when) ? [relationId] : []),
      resaved: endedWith(edge.props, versions, when) ? [relationId] : [],
    });
  }
}

/**
 * Retire again a preference that was retired before entities.merge made it current, when nothing stated it since.
 *
 * Such a merge writes alone, so a version with its created_at is its own. Versions of such merges that were already reverted go as well, so the order of the unmerges does not matter. A merge an insert made is left alone, since the same insert may have stated the preference directly and its evidence does not tell.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rec (MergeRecord): the merge being reverted.
 * @param rw (MergeRewrite): one of its rewrites onto the existing preference.
 * @return (Promise<EdgeRow[]>): the versions it removed while the preference stays retired, else none.
 */
async function undoPreference(runner: Runner, ns: string, rec: MergeRecord, rw: MergeRewrite): Promise<EdgeRow[]> {
  const edges = await ops.preferenceEdges(runner, ns, rw.id);
  const kept = [...edges];
  while (kept.length && !kept.at(-1)!.props.invalidated_at) {
    const equals = { created_at: kept.at(-1)!.props.created_at, reason: "manual" };
    const merges = await ops.scan(ops.nodeListing(runner, ns, L_MERGE, { equals }));
    if (!merges.some((m) => m.id === rec.id || m.reverted_at)) return [];
    kept.pop();
  }
  if (!kept.length || kept.length === edges.length) return [];
  if (await statedSince(runner, ns, rw.id, edges[kept.length]!.props.created_at as string)) return [];
  const last = kept.at(-1)!;
  const invalidator = last.props.invalidated_by as string | null;
  const known = last.props.invalidated_known_at as string | null;
  if (invalidator && known && !(await ops.preferenceExists(runner, ns, invalidator))) {
    const rows = await ops.scan(ops.nodeListing(runner, ns, L_MERGE, { equals: { created_at: known } }));
    const merges = await decodeMerges(runner, ns, rows);
    const reverted = merges.some(
      (m) => m.reverted_at && m.rewrites.some((r) => r.kind === "preference" && r.id === invalidator),
    );
    const current = await ops.allEdges(runner, ns, {
      from_label: L_PROFILE,
      to_label: null,
      current_only: true,
      equals: { subject_entity: last.props.subject_entity, key: last.props.key },
    });
    const rival = current.some(
      (e) =>
        PREFERENCE_EDGE_TYPES.includes(e.type) &&
        e.props.value_entity === last.props.value_entity &&
        e.type !== last.type,
    );
    if (reverted && !rival)
      kept[kept.length - 1] = {
        ...last,
        props: {
          ...last.props,
          is_current: true,
          invalidated_at: null,
          invalidated_by: null,
          invalidated_known_at: null,
        },
      };
  }
  await runner.createEdges(
    ns,
    L_PROFILE,
    L_ENTITY,
    kept.map((e): EdgeWrite => [e.type, e.from_id, e.to_id, e.props]),
  );
  await runner.deleteEdges(ns, rw.id, edges.slice(kept.length).map(ops.revisionOf));
  return kept.at(-1)!.props.is_current ? [] : edges.slice(kept.length);
}

/**
 * The source version that withdrew the last of a relation's evidence, when every record was replaced.
 *
 * Evidence recorded by hand has no stored version and always counts, as in ops.replaceSource.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param given (Props[]): the stored evidence nodes of a relation.
 * @return ([string, Date, string] | undefined): the replacing version, when it replaced, and when the last replacement was stored, or undefined when any record stands.
 */
async function withdrawal(runner: Runner, ns: string, given: Props[]): Promise<[string, Date, string] | undefined> {
  const rows = given.filter((r) => r.source_version !== ops.ENDED.source_version || ops.handStands(r));
  const stored = await ops.nodesById(
    runner,
    ns,
    L_SOURCE_VERSION,
    ops.dedupList(rows.map((r) => r.source_version as string)),
  );
  const marks = rows.map((r) => stored.get(r.source_version as string));
  if (!marks.length || !marks.every((m) => m?.replaced_by)) return undefined;
  const last = marks.reduce((a, b) => (String(b!.replaced_at) > String(a!.replaced_at) ? b : a))!;
  const storedAt = marks.map((m) => {
    const history = loads<Array<{ known_at?: string | null }>>(m!.replacements_json, []);
    return history.at(-1)?.known_at || (m!.replaced_at as string);
  });
  return [last.replaced_by as string, fromIso(last.replaced_at as string)!, storedAt.sort().at(-1)!];
}

/**
 * The last time a relation is known to have been current on its own around a merge.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rid (string): the relation id.
 * @param at (string): when a merge was stored.
 * @return (string | undefined): when its current version was stored if that is after the merge, else at, or undefined when the relation was retired or not stored just before the merge.
 */
async function stoodAt(runner: Runner, ns: string, rid: string, at: string): Promise<string | undefined> {
  const versions = await ops.listRelationVersions(runner, ns, rid, true);
  const newest = versions[0] === undefined ? at : toIso(versions[0].created_at)!;
  if (versions[0]?.is_current && newest > at) return newest;
  const before = versions.find((v) => toIso(v.created_at)! < at);
  return before === undefined || before.invalidated_at != null ? undefined : at;
}

/**
 * List what the other live merges rewrote onto each object, so an unmerge keeps one another merge still backs.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param mergeId (string): the merge being reverted.
 * @return ([Map<string, JsonObject[]>, Props[], Map<string, Props[]>]): the originals each object's live sibling rewrites came from, by JSON.stringify([kind, id]); and the live sibling merges with their entries, for forwardSiblings.
 */
async function siblingRewrites(
  runner: Runner,
  ns: string,
  mergeId: string,
): Promise<[Map<string, JsonObject[]>, Props[], Map<string, Props[]>]> {
  const live = (await scanLiveMerges(runner, ns)).filter((props) => props.id !== mergeId);
  const entries = await loadEntries(runner, ns, live);
  const out = new Map<string, JsonObject[]>();
  for (const props of live) {
    for (const rw of decodeMerge(props, entries.get(props.id as string) ?? []).rewrites) {
      if (rw.dropped) continue;
      const key = JSON.stringify([rw.kind, rw.id]);
      out.set(key, [...(out.get(key) ?? []), rw.original]);
    }
  }
  return [out, live, entries];
}

/**
 * Whether another live merge rewrote a statement this merge did not onto the object this rewrite points at.
 *
 * A sibling with the same original as one of this merge's rewrites onto the object is the same statement seen through its other merged endpoint, which moves with this unmerge, so it does not keep the object.
 *
 * @param rw (MergeRewrite): a rewrite of the merge being reverted.
 * @param rec (MergeRecord): the merge being reverted.
 * @param siblings (Map<string, JsonObject[]>): what siblingRewrites found.
 * @return (boolean): whether the object stays for that merge.
 */
function backedElsewhere(rw: MergeRewrite, rec: MergeRecord, siblings: Map<string, JsonObject[]>): boolean {
  const own = rec.rewrites.filter((r) => r.kind === rw.kind && r.id === rw.id && !r.dropped).map((r) => r.original);
  return (siblings.get(JSON.stringify([rw.kind, rw.id])) ?? []).some(
    (original) => !own.some((mine) => deepEqual(original, mine)),
  );
}

/**
 * Point one rewrite of another merge at where an unmerge put the object it shares with that merge.
 *
 * @param rw (MergeRewrite): a rewrite of a still-live merge.
 * @param moved (Moved): each rewrite the unmerge replayed, with its new location.
 * @param restored (Map<string, string>): the relation ids the unmerge moved, old to new.
 * @return (MergeRewrite): the rewrite to keep on that merge.
 */
function forward(rw: MergeRewrite, moved: Moved, restored: Map<string, string>, handed: Set<string>): MergeRewrite {
  for (const [old, next] of moved) {
    if (rw.kind === old.kind && rw.id === old.id && deepEqual(rw.original, old.original)) return next;
  }
  if (rw.existed && handed.has(JSON.stringify([rw.kind, rw.id]))) return { ...rw, existed: false };
  const steps = rw.rewritten.steps;
  if (rw.kind === "decision" && Array.isArray(steps) && steps.some((s) => restored.has(s as string))) {
    return { ...rw, rewritten: { ...rw.rewritten, steps: steps.map((s) => restored.get(s as string) ?? s) } };
  }
  return rw;
}

/**
 * Update the live merges that share a rewrite with an unmerged one, so unmerging them later replays exactly. Merges from one insert can rewrite the same relation, preference, or decision (both endpoints merged, say); once one is unmerged that object lives somewhere new, so the other merges record that location, whether it existed before, and the restored entity id, and undo from there. An object the unmerged merge created and left in place for another merge is that merge's to undo now, so its rewrite stops saying the object already existed.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param mergeId (string): the merge being reverted.
 * @param moved (Moved): each rewrite the unmerge replayed, with its new location.
 * @param restored (Map<string, string>): the relation ids the unmerge deleted, each to the relation it moved them to.
 * @param handed (Set<string>): JSON.stringify([kind, id]) of each object the unmerged merge created and left in place.
 */
async function forwardSiblings(
  runner: Runner,
  ns: string,
  mergeId: string,
  moved: Moved,
  restored: Map<string, string>,
  handed: Set<string>,
  liveMerges?: Props[] | null,
  liveEntries?: Map<string, Props[]> | null,
): Promise<void> {
  const live = liveMerges ?? (await scanLiveMerges(runner, ns)).filter((props) => props.id !== mergeId);
  const entries = liveEntries ?? (await loadEntries(runner, ns, live));
  for (const props of live) {
    const own = entries.get(props.id as string) ?? [];
    const sib = decodeMerge(props, own);
    const rewrites = sib.rewrites.map((rw) => forward(rw, moved, restored, handed));
    if (rewrites.every((rw, i) => rw === sib.rewrites[i])) continue;
    await runner.lockNode(ns, L_MERGE, sib.id);
    await writeMerges(runner, ns, [{ ...sib, rewrites }], entries, new Map([[sib.id, props.move_id]]));
  }
}

/**
 * The live merges made after one merge that absorbed its survivor or moved an object it rewrote, newest first.
 *
 * @param rec (MergeRecord): the merge being reverted.
 * @param live (Props[]): the other live merge records.
 * @param entries (Map<string, Props[]>): their entry rows.
 * @return (MergeRecord[]): the merges to unmerge before it.
 */
function laterMerges(rec: MergeRecord, live: Props[], entries: Map<string, Props[]>): MergeRecord[] {
  const wrote = new Set(rec.rewrites.filter((rw) => !rw.dropped).map((rw) => JSON.stringify([rw.kind, rw.id])));
  const out: MergeRecord[] = [];
  for (const props of live) {
    const later = decodeMerge(props, entries.get(props.id as string) ?? []);
    if (epochMicros(later.created_at) <= epochMicros(rec.created_at)) continue;
    const moves = later.rewrites.some((rw) => {
      const [kind, , original] = JSON.parse(rewriteKey(rw)) as [string, string, string];
      return wrote.has(JSON.stringify([kind, original]));
    });
    if (later.absorbed_id === rec.survivor_id || moves) out.push(later);
  }
  return out.sort((a, b) => epochMicros(b.created_at) - epochMicros(a.created_at));
}

/**
 * The original id of each relation or preference a merge rewrote under a new one.
 *
 * @param rec (MergeRecord): the merge record.
 * @param kind ("relation" | "preference"): the kind to list.
 * @return (Map<string, string>): each rewritten id to its original id.
 */
function originalIds(rec: MergeRecord, kind: "relation" | "preference"): Map<string, string> {
  const idOf = (rw: MergeRewrite): string =>
    kind === "relation"
      ? ridOf(parseOrThrow(RelationInput, rw.original, "relation"))
      : pidOf(parseOrThrow(PreferenceInput, rw.original, "preference"));
  return new Map(
    rec.rewrites.filter((rw) => rw.kind === kind && !(rw.existed || rw.dropped)).map((rw) => [rw.id, idOf(rw)]),
  );
}

/**
 * Read the latest preference version, including one retired by a later merge.
 * @param runner (Runner): graph runner.
 * @param ns (string): namespace.
 * @param id (string): preference id.
 * @return (Promise<[EdgeRow | undefined, Preference | null]>): newest edge and decoded preference.
 */
async function latestPreference(
  runner: Runner,
  ns: string,
  id: string,
): Promise<[EdgeRow | undefined, Preference | null]> {
  const current = await ops.getPreference(runner, ns, id);
  let latest = (await ops.preferenceEdges(runner, ns, id)).at(-1);
  if (current) latest = (await runner.getCurrentEdge(ns, id)) ?? undefined;
  if (!current && latest) {
    const by = latest.props.invalidated_by as string | null;
    if (!by || !(await ops.preferenceExists(runner, ns, by))) latest = undefined;
  }
  return [latest, current ?? (latest ? ops.preferenceOf(latest) : null)];
}

/**
 * Whether a moved relation goes back retired: relations.end ended it, or a replaced source retired it.
 *
 * @param runner (Runner): graph runner.
 * @param ns (string): namespace.
 * @param latest (Relation): its newest version before the unmerge.
 * @return (boolean): true when it stays retired.
 */
async function staysRetired(runner: Runner, ns: string, latest: Relation): Promise<boolean> {
  return latest.invalidated_by == null || runner.nodeExists(ns, L_SOURCE_VERSION, latest.invalidated_by);
}

/**
 * Plan the survivor's aliases without a merge, and what its other live merges then added and respelled.
 *
 * An alias the merge brought goes and one it respelled comes back, unless it was removed since. Where another live merge brought the same alias in any case, the survivor keeps it as that merge spells it.
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param rec (MergeRecord): the merge being undone.
 * @return ([string[], string[], NodeRow[]]): the aliases to give the survivor, those to take off, and the changed merge rows.
 */
async function undoAliases(runner: Runner, ns: string, rec: MergeRecord): Promise<[string[], string[], NodeRow[]]> {
  const survivor = decodeEntity((await runner.getNode(ns, L_ENTITY, rec.survivor_id))!);
  const [stored, gone] = [new Set(survivor.aliases), new Set(rec.added_aliases)];
  const touched = new Set(rec.added_aliases.filter((a) => stored.has(a)).map(casefold));
  const isTouched = (a: string) => touched.has(casefold(a));
  let aliases = [...survivor.aliases.filter((a) => !gone.has(a)), ...rec.replaced_aliases.filter(isTouched)];
  const rows = await ops.nodesWhere(runner, ns, L_MERGE, "survivor_id", [rec.survivor_id]);
  const key = (row: Props) => `${row.created_at} ${row.id}`;
  const changed: NodeRow[] = [];
  for (const row of rows.sort((a, b) => comparePy(key(a), key(b)))) {
    if (row.id === rec.id || row.reverted_at != null) continue;
    const absorbed = loadsStored<{ name?: string; aliases?: string[] }>(row, "absorbed_json", {}, "object");
    const brought = [absorbed.name ?? "", ...(absorbed.aliases ?? [])].map(ops.cleanText).filter(isTouched);
    const names = ops.aliasList(survivor.name, [...aliases, ...brought]);
    const added = names.filter((a) => !aliases.includes(a));
    const replaced = aliases.filter((a) => !names.includes(a));
    const list = (column: string) => loadsStored<string[]>(row, column, [], "array");
    changed.push([
      row.id as string,
      {
        ...row,
        added_aliases_json: dumps(ops.dedupList([...list("added_aliases_json"), ...added])),
        replaced_aliases_json: dumps(
          ops.dedupList([...list("replaced_aliases_json").filter((a) => !gone.has(a)), ...replaced]),
        ),
      },
    ]);
    aliases = names;
  }
  const kept = new Set(aliases);
  return [aliases.filter((a) => !stored.has(a)), survivor.aliases.filter((a) => !kept.has(a)), changed];
}

/**
 * Reverse one merge: recreate the absorbed entity, drop what it added to the survivor, and move references back.
 *
 * The record is replayed exactly: the absorbed entity gets back the created_at of the merge and the evidence the merge wrote on the survivor, which restores its source_count and leaves the survivor the evidence it had without the merge, a relation the merge dropped as a self-loop is restored with the evidence its rewrite recorded, and a relation the merge created on the survivor is removed with all its
 * versions, and its original is written back as the current relation of the absorbed entity, or retired again when a
 * replaced source retired or relations.end ended its last version, so an unmerge never reasserts a withdrawn fact, while one stated by hand after its source withdrew it stays current; one a contradiction retired comes back current, since the conflict came from the merged identity. Each evidence row records the merges whose
 * rewrite wrote it, so the restored relation takes exactly the rows this merge carried, and a survivor relation that a
 * direct statement or another live merge still backs stays, with its other evidence, its recounted source_count, and
 * its decision steps. A relation that existed before the merge goes back to the revision it had when only the merge wrote after it, and a survivor relation or preference a removed one retired is current again. An object an earlier rewrite of this merge created is this merge's to undo even where a repeat
 * of the merge recorded it as existing. A restored relation that keeps the explicit id of the redirected one takes all
 * of its evidence, and the redirected edge is deleted before the id is written again. Each restored relation is
 * returned once, as stored after the last write. A merge whose moved relation is certified is refused until it is uncertified, since the mark verified other endpoints. A retired relation the merge moved goes back with the versions and evidence the merge carried, and what was stated on the survivor since stays there as a history of its own. A decision step on a moved retired relation follows it back.
 * An endpoint whose own merge is still live keeps pointing at that
 * merge's survivor, and that merge is updated to undo from the new location, so unmerging every merge of an
 * insert, in any order, restores the relations it would have written without them. Restored relations are
 * written with contradiction checks off, so an unmerge never warns about another relation, and supersedes one only
 * when a source stated a relation since that the merge had made current again (see stateAgain).
 *
 * @param runner (Runner): the graph runner.
 * @param ns (string): the namespace.
 * @param mergeId (string): the merge record id.
 * @param caps (ReadonlyMap<string, ops.RelationCap> | null | undefined): the schema's max_count limits, or null without a schema.
 * @param contradiction (string): the mode statements made since the merge are settled under.
 * @return (UnmergeResult): the reverted record, the recreated entity, the survivor, and what was moved back.
 */
export async function unmerge(
  runner: Runner,
  ns: string,
  mergeId: string,
  caps?: ReadonlyMap<string, ops.RelationCap> | null,
  contradiction = "off",
): Promise<UnmergeResult> {
  requireStr("merge id", mergeId, "merge_id");
  await runner.lockNode(ns, L_MERGE, mergeId);
  const props = await runner.getNode(ns, L_MERGE, mergeId);
  if (props === null) {
    throw new NotFoundError(
      "EntityMerge",
      mergeId,
      `EntityMerge ${pyRepr(mergeId)} does not exist in namespace ${pyRepr(ns)}; unmerge takes a merge id (entitymerge:...), which entities.merges lists`,
    );
  }
  const entries = (await loadEntries(runner, ns, [props])).get(mergeId) ?? [];
  const stored = decodeMerge(props, entries);
  if (stored.reverted_at !== null) {
    throw new ValidationError(`merge ${pyRepr(mergeId)} was already reverted at ${jsonIso(stored.reverted_at)}`, {
      code: "merge_reverted",
    });
  }
  const movedBack = stored.rewrites.filter((rw) => rw.retired);
  const live = stored.rewrites.filter((rw) => !rw.retired);
  const created = new Set(
    live.filter((rw) => !(rw.existed || rw.dropped)).map((rw) => JSON.stringify([rw.kind, rw.id])),
  );
  const rec: MergeRecord = {
    ...stored,
    rewrites: live.map((rw) =>
      rw.existed && created.has(JSON.stringify([rw.kind, rw.id])) ? { ...rw, existed: false } : rw,
    ),
  };
  const [siblings, liveMerges, liveEntries] = await siblingRewrites(runner, ns, rec.id);
  const [later] = laterMerges(stored, liveMerges, liveEntries);
  if (later !== undefined) {
    throw new ValidationError(
      `merge ${pyRepr(mergeId)} cannot be undone yet: the later merge ${pyRepr(later.id)} ` +
        `(${later.absorbed_id} into ${later.survivor_id}) moved what it wrote; unmerge ${pyRepr(later.id)} first`,
      { code: "merge_order", field: "merge_id" },
    );
  }
  const earlier = new Set(
    liveMerges
      .filter((m) => epochMicros(fromIso(m.created_at)!) < epochMicros(rec.created_at))
      .map((m) => m.id as string),
  );
  const history = new Map<string, Relation[]>();
  for (const rw of rec.rewrites) {
    if (rw.kind !== "relation" || rw.existed || rw.dropped) continue;
    const versions = await ops.listRelationVersions(runner, ns, rw.id, true);
    history.set(rw.id, versions);
    if (versions[0]?.is_current && versions[0].certified_at !== null) {
      throw new ValidationError(
        `relation ${rw.id} is certified by ${pyRepr(versions[0].certified_by)}, and unmerging ${pyRepr(mergeId)} would change it`,
        {
          code: "relation_certified",
        },
      );
    }
  }
  const absorbedId = rec.absorbed_id;
  const relationsBack = movedBack.filter((rw) => rw.kind === "relation");
  const found = await ops.relationVersions(
    runner,
    ns,
    relationsBack.map((rw) => rw.id),
  );
  for (const rw of relationsBack) {
    const newest = [...(found.get(rw.id) ?? [])].sort((a, b) => Number(b.props.revision) - Number(a.props.revision))[0];
    const rel = newest === undefined ? null : ops.relationOf(newest);
    if (rel?.is_current && rel.certified_at !== null) {
      throw new ValidationError(
        `relation ${rw.id} is certified by ${pyRepr(rel.certified_by)}, and unmerging ${pyRepr(mergeId)} would change it`,
        {
          code: "relation_certified",
        },
      );
    }
  }
  for (const rw of movedBack) {
    if (await restoreTaken(runner, ns, rw, absorbedId, rec.created_at)) {
      throw new ConflictError(rw.kind[0]!.toUpperCase() + rw.kind.slice(1), rw.original.id as string);
    }
  }
  const at = now();
  const parted: Parted[] = [];
  for (const rw of movedBack) {
    const versions = rw.kind === "relation" ? found.get(rw.id) : await storedVersions(runner, ns, rw.kind, rw.id);
    parted.push(await partRetired(runner, ns, rw, versions ?? [], rec.id));
  }
  const plan = (await planned(runner, ns, props, parted, at)).filter((part) => part.back.length);
  const parts = plan.filter((part) => part.rw.kind === "relation");
  const relationsMoved = parts.map((part) => part.rw);
  const owned = splitEvidence(
    await ops.nodesWhere(runner, ns, L_EVIDENCE, "target_id", [rec.survivor_id]),
    rec.id,
    rec.id,
    earlier,
  );
  const exists = (eid: string): Promise<boolean> => runner.nodeExists(ns, L_ENTITY, eid);
  let absorbed = parseOrThrow(EntityInput, { ...rec.absorbed, id: absorbedId }, "entity");
  const held = await ops.getEntity(runner, ns, absorbedId);
  if (held !== null && !held.placeholder) {
    absorbed = {
      ...absorbed,
      external_ids: { ...absorbed.external_ids, ...held.external_ids },
      properties: { ...absorbed.properties, ...held.properties },
    };
  }
  const madeAt = held !== null ? at : rec.created_at;
  const restoring = rec.rewrites.filter((rw) => rw.kind === "relation").map((rw) => rw.original.id as string);
  await ops.dropWitnesses(runner, ns, [absorbedId, ...restoring]);
  const brought = ops.aliasMarks(await runner.getNode(ns, L_ENTITY, rec.survivor_id)).merged?.[rec.id] ?? {};
  const [entity] = await ops.upsertEntities(
    runner,
    ns,
    [absorbed],
    owned.carried.map(([ev]) => ev),
    madeAt,
    new Set(),
    new Map([[absorbedId, owned.carried.map(([, statements]) => statements)]]),
    new Map([[absorbedId, owned.carried.map(([, , values]) => values)]]),
    false,
    new Map([[absorbedId, brought]]),
  );
  await leaveEntityEvidence(runner, ns, rec.survivor_id, owned);
  const refs = originalIds(rec, "relation");
  const returned = new Map(relationsMoved.map((rw) => [rw.id, rw.original.id as string] as const));
  const staying = new Map(parts.filter((part) => part.stay.length).map((part) => [part.rw.id, part.stayId] as const));
  const stepsTo = new Map([...returned].map(([rid, original]) => [rid, staying.get(rid) ?? original] as const));
  const stepping = [...(await ops.tracesTouchingRelations(runner, ns, [...returned.keys()])).keys()];
  const traced = new Set(rec.rewrites.filter((rw) => rw.kind === "decision" && !rw.existed).map((rw) => rw.id));
  await moveRetired(
    runner,
    ns,
    parts.map((part) => [part.rw, part.back] as const),
    new Map([[rec.survivor_id, absorbedId]]),
    true,
    refs,
  );
  await partEvidence(runner, ns, parts);
  await keepStated(runner, ns, parts, rec.created_at);
  await ops.repointSteps(
    runner,
    ns,
    stepping.filter((tid) => traced.has(tid)),
    returned,
  );
  await ops.repointSteps(
    runner,
    ns,
    stepping.filter((tid) => !traced.has(tid)),
    stepsTo,
  );
  const stances = plan.filter((part) => part.rw.kind === "preference");
  const stancesBack = stances.map((part) => [part.rw, part.back] as const);
  const prefIds = originalIds(rec, "preference");
  await moveRetiredPreferences(runner, ns, stancesBack, rec.survivor_id, absorbedId, rec.created_at, true, prefIds);
  await partEvidence(runner, ns, stances);
  await keepStated(runner, ns, stances, rec.created_at);

  const end = async <T extends string | null>(original: T, rewritten: T): Promise<T> => {
    if (original === null || original === absorbedId || original === rewritten) return original;
    return (await exists(original)) ? original : rewritten;
  };

  const restored = new Map<string, string>();
  const deleted = new Map<string, string>([...returned].filter(([rid]) => !staying.has(rid)));
  const origRestored = new Map<string, string>();
  const moved: Moved = [];
  const handed = new Set<string>();
  const gone: EdgeRow[] = [];
  const undone: EdgeRow[] = [];
  const restate: Restated[] = [];
  const superseded: string[] = [];
  const mergedAt = toIso(rec.created_at)!;
  const stood = new Map<string, string>();
  let relations: Relation[] = [];
  for (const rw of rec.rewrites.filter((r) => r.kind === "relation")) {
    const original = parseOrThrow(RelationInput, rw.original, "relation");
    const rewritten = parseOrThrow(RelationInput, rw.rewritten, "relation");
    const source = await end(original.from_entity, rewritten.from_entity);
    const target = await end(original.to_entity, rewritten.to_entity);
    const versions = history.get(rw.id) ?? [];
    const [latest] = versions;
    if (!((await exists(source)) && (await exists(target)))) continue;
    let properties: JsonObject = { ...original.properties };
    let eventTime = original.event_time;
    if (latest !== undefined) {
      properties = latest.properties;
      eventTime = latest.event_time;
    }
    const rows = await ops.nodesWhere(runner, ns, L_EVIDENCE, "target_id", [rw.id]);
    const statement = statementOf(rw, rec.id);
    const split = splitEvidence(rows, statement, rec.id, earlier);
    const stated = ops.statedValues(properties);
    if (rw.dropped && rw.evidence_via.length) {
      split.carried = evidenceWithVia(rw).map(([ev, via]) => [ev, via, stated]);
    } else if (rw.dropped) {
      const left = ops.viaOf(statement.split(" ").filter((m) => m !== rec.id));
      split.carried = rw.evidence.map((ev) => [ev, [left], stated]);
    }
    const back: ParsedRelationInput = {
      ...original,
      from_entity: source,
      to_entity: target,
      properties,
      event_time: eventTime,
      evidence: [],
    };
    const backId = ridOf(back);
    let touching = new Map<string, Set<string>>();
    const reused = backId === rw.id && !rw.dropped;
    const keep = !reused && (rw.existed || split.sources.size > 0 || backedElsewhere(rw, rec, siblings));
    if (keep && !rw.existed) handed.add(JSON.stringify([rw.kind, rw.id]));
    if (reused) {
      split.carried = rows.map((r) => [
        decodeEvidence(r),
        ops.dedupList(ops.evidenceVia(r).map((s) => (carries(s, statement, earlier) ? without(s, rec.id) : s))),
        ops.evidenceValues(r),
      ]);
      touching = await ops.tracesTouchingRelations(runner, ns, [rw.id]);
      gone.push(...(await ops.relationEdges(runner, ns, rw.id)).slice(-1));
      if (versions.length) {
        const earliest = new Date(Math.min(...versions.map((v) => v.created_at.getTime())));
        await ops.clearPendingTombstones(runner, ns, "relation", new Map([[rw.id, earliest]]));
      }
      await runner.deleteEdges(ns, rw.id);
      await ops.deleteEvidence(runner, ns, rw.id);
      deleted.set(rw.id, rw.id);
    }
    await takeBackWrites(runner, ns, [rw.id, backId], props);
    const existed = await ops.relationExists(runner, ns, backId);
    let [rel] = await ops.upsertRelations(runner, ns, [[back, split.carried.map(([ev]) => ev)]], null, at, {
      contradiction: "off",
      via: [split.carried.map(([, statements]) => statements)],
      values: [split.carried.map(([, , values]) => values)],
    });
    if (keep) {
      if (rw.existed && !rec.source_ids.some((id) => split.sources.has(id)) && !backedElsewhere(rw, rec, siblings)) {
        const [removed, again] = await undoRelation(runner, ns, rec, rw, rows);
        undone.push(...removed);
        restate.push(...again);
      }
      await leaveEvidence(runner, ns, rw.id, split);
    } else if (latest !== undefined && !reused) {
      handed.delete(JSON.stringify([rw.kind, rw.id]));
      touching = await ops.tracesTouchingRelations(runner, ns, [rw.id]);
      gone.push(...(await ops.relationEdges(runner, ns, rw.id)).slice(-1));
      const earliest = new Date(Math.min(...versions.map((v) => v.created_at.getTime())));
      await ops.clearPendingTombstones(runner, ns, "relation", new Map([[rw.id, earliest]]));
      await ops.deleteEvidence(runner, ns, rw.id);
      await runner.deleteEdges(ns, rw.id);
      deleted.set(rw.id, rel!.id);
    }
    const withdrawn = latest !== undefined && !latest.is_current && !existed;
    if (withdrawn && (await staysRetired(runner, ns, latest))) {
      const edge = await runner.getCurrentEdge(ns, rel!.id);
      [rel] = await ops.retireRelations(runner, ns, [[edge!, latest!.invalidated_by, latest!.invalidated_at!]], at);
    } else if (withdrawn) superseded.push(rel!.id);
    const rewrote = latest?.is_current && !keep ? toIso(latest.created_at)! : mergedAt;
    stood.set(rel!.id, [rewrote, stood.get(rel!.id) ?? mergedAt].sort().at(-1)!);
    restored.set(rw.id, rel!.id);
    origRestored.set(ridOf(original), rel!.id);
    relations.push(rel!);
    moved.push([rw, { ...rw, id: rel!.id, rewritten: dumpRelation(back), existed, dropped: false }]);
    await ops.repointSteps(runner, ns, touching.keys(), deleted);
  }

  for (const rid of new Set([...restored.values(), ...restored.keys()])) {
    const edge = await runner.getCurrentEdge(ns, rid);
    if (edge === null || (edge.props.certified_at ?? null) !== null) continue;
    const cut = await withdrawal(runner, ns, await ops.nodesWhere(runner, ns, L_EVIDENCE, "target_id", [rid]));
    if (cut === undefined) continue;
    const [by, endedAt, storedAt] = cut;
    const since = stood.get(rid) ?? (await stoodAt(runner, ns, rid, mergedAt));
    if (since !== undefined && storedAt < since) continue;
    const [ended] = await ops.retireRelations(runner, ns, [[edge, by, endedAt]], at);
    relations = relations.map((r) => (r.id === rid ? ended! : r));
  }

  const preferences: Preference[] = [];
  const removed: EdgeRow[] = [];
  const revised: EdgeRow[] = [];
  for (const rw of rec.rewrites.filter((r) => r.kind === "preference")) {
    const original = parseOrThrow(PreferenceInput, rw.original, "preference");
    const rewritten = parseOrThrow(PreferenceInput, rw.rewritten, "preference");
    const subject = await end(original.subject_entity, rewritten.subject_entity);
    const value = await end(original.value_entity, rewritten.value_entity);
    const about = await end(original.about_entity, rewritten.about_entity);
    if (!((await exists(subject)) && (await exists(value)))) continue;
    const [latest, current] = await latestPreference(runner, ns, rw.id);
    const kept = current !== null && !rw.existed ? current : original;
    if (kept === current) {
      if (backedElsewhere(rw, rec, siblings)) handed.add(JSON.stringify([rw.kind, rw.id]));
      else {
        removed.push(latest!);
        await runner.deleteEdges(ns, rw.id);
      }
    } else if (rw.existed && !backedElsewhere(rw, rec, siblings))
      revised.push(...(await undoPreference(runner, ns, rec, rw)));
    const back: ParsedPreferenceInput = {
      ...original,
      subject_entity: subject,
      value_entity: value,
      about_entity: about === null || (await exists(about)) ? about : null,
      strength: kept.strength,
      properties: kept.properties,
      event_time: kept.event_time,
    };
    const existed = await ops.preferenceExists(runner, ns, pidOf(back));
    const pref = (await ops.upsertPreferences(runner, ns, [back], null, at, null, false))[0]!;
    preferences.push(pref);
    moved.push([rw, { ...rw, id: pref.id, rewritten: dumpPreference(back), existed, dropped: false }]);
  }
  await ops.reinstateStances(runner, ns, removed);
  await ops.reinstateStances(runner, ns, revised, true);
  for (const [id, original] of returned) {
    restored.set(id, original);
    origRestored.set(original, original);
  }

  const decisions: DecisionTrace[] = [];
  const leftBehind: [string, Set<string>][] = [];
  const decisionRws = rec.rewrites.filter((r) => r.kind === "decision");
  const droppedSiblingIds = new Set<string>();
  const siblingStepMap = new Map<string, string>();
  if (decisionRws.length > 0) {
    for (const props of liveMerges) {
      const sib = decodeMerge(props, liveEntries.get(props.id as string) ?? []);
      for (const srw of sib.rewrites) {
        if (srw.kind !== "relation") continue;
        const sorigId = ridOf(parseOrThrow(RelationInput, srw.original, "relation"));
        if (srw.dropped) droppedSiblingIds.add(sorigId);
        else siblingStepMap.set(sorigId, restored.get(srw.id) ?? srw.id);
      }
    }
  }

  for (const rw of decisionRws) {
    const original = parseOrThrow(DecisionTraceInput, rw.original, "decision");
    const rewritten = parseOrThrow(DecisionTraceInput, rw.rewritten, "decision");
    const current = await ops.getTrace(runner, ns, rw.id);
    const own = isOwnRewrite(rw, original) ? current : null;
    const actor =
      own !== null && own.actor_entity !== rewritten.actor_entity
        ? own.actor_entity
        : await end(original.actor_entity, rewritten.actor_entity);
    const outcome =
      own !== null && own.outcome_entity !== rewritten.outcome_entity
        ? own.outcome_entity
        : await end(original.outcome_entity, rewritten.outcome_entity);
    if ((actor !== null && !(await exists(actor))) || (outcome !== null && !(await exists(outcome)))) continue;
    const steps = rewritten.steps.map((s) => restored.get(s) ?? s);
    const currentSteps = own !== null ? own.steps.map((s) => restored.get(s.relation_id) ?? s.relation_id) : steps;
    const stepInputs = deepEqual(currentSteps, steps) ? original.steps : currentSteps;
    if (!(await relationsExist(runner, ns, currentSteps))) continue;
    const [kept, madeAt] = own !== null ? [own, own.created_at] : [original, at];
    if (own !== null && !rw.existed && backedElsewhere(rw, rec, siblings)) handed.add(JSON.stringify([rw.kind, rw.id]));
    const alternatives: string[] = [];
    for (const [i, o] of original.alternative_entities.entries()) {
      const alternative = await end(o, rewritten.alternative_entities[i] ?? null);
      if (await exists(alternative)) alternatives.push(alternative);
    }
    const stored = ops.dedupList(rewritten.alternative_entities);
    if (own !== null && !deepEqual(own.alternative_entities, stored)) {
      alternatives.splice(0, alternatives.length, ...own.alternative_entities);
    }
    const restoredSteps: string[] = [];
    for (const s of stepInputs) {
      if (droppedSiblingIds.has(s) && !origRestored.has(s)) continue;
      if (origRestored.has(s)) {
        restoredSteps.push(origRestored.get(s)!);
      } else if (siblingStepMap.has(s)) {
        restoredSteps.push(siblingStepMap.get(s)!);
      } else if (restored.has(s)) {
        restoredSteps.push(restored.get(s)!);
      } else if (await ops.relationExists(runner, ns, s)) {
        restoredSteps.push(s);
      }
    }
    const back: ParsedDecisionTraceInput = {
      ...original,
      title: kept.title,
      summary: kept.summary,
      rationale: kept.rationale,
      status: kept.status,
      event_time: kept.event_time,
      steps: restoredSteps,
      actor_entity: actor,
      outcome_entity: outcome,
      alternative_entities: alternatives,
    };
    const tid = tidOf(back);
    const replaced = !rw.existed && !handed.has(JSON.stringify([rw.kind, rw.id]));
    const existed = !(replaced && current !== null && tid === rw.id) && (await runner.nodeExists(ns, L_TRACE, tid));
    if (!existed && !replaced) await copyDecisionEvidence(runner, ns, rw, tid, at);
    const trace = await ops.upsertTrace(runner, ns, {
      tid: back.id,
      title: back.title,
      step_rel_ids: back.steps,
      actor_entity: back.actor_entity,
      summary: back.summary,
      rationale: back.rationale,
      outcome_entity: back.outcome_entity,
      alternative_entities: back.alternative_entities,
      status: back.status ?? DEFAULT_STATUS,
      event_time: back.event_time,
      created_at: madeAt,
      updated_at: at,
    });
    decisions.push(trace);
    moved.push([rw, { ...rw, id: trace.id, rewritten: dumpDecision(back), existed, dropped: false }]);
    if (replaced && tid !== rw.id) {
      const touched = (await ops.tracesTouchingRelations(runner, ns, back.steps)).get(rw.id);
      if (current !== null || touched?.size) leftBehind.push([rw.id, touched ?? new Set()]);
    }
  }

  const left = moved.filter(([rw]) => rw.kind !== "relation" && !rw.existed);
  const back = left.filter(([rw]) => !handed.has(JSON.stringify([rw.kind, rw.id])));
  await moveEvidence(runner, ns, new Map(back.map(([rw, to]) => [rw.id, to.id])));
  const stated = [
    ...rec.rewrites.filter((rw) => rw.kind !== "relation").map((rw) => rw.id),
    ...moved.map(([, to]) => to.id),
    ...stances.map((part) => part.rw.original.id as string),
  ];
  await ops.renameStatedRefs(runner, ns, stated, new Map([[rec.survivor_id, absorbedId]]), rec.id, true);
  for (const [tid, found] of leftBehind) await ops.deleteMovedTrace(runner, ns, tid, found);
  const judged = await ops.retiredBy(runner, ns, gone, new Set(gone.map((edge) => edge.props.id as string)));
  const freed = await ops.retiredBy(runner, ns, undone, new Set(undone.map((edge) => edge.props.id as string)));
  judged.push(...freed.filter((edge) => edge.props.invalidated_known_at === toIso(rec.created_at)));
  const revived = await Promise.all(superseded.map((rid) => runner.getCurrentEdge(ns, rid)));
  const touched = [...gone, ...undone, ...parts.map((part) => part.back.at(-1)!)];
  judged.push(
    ...revived.filter((edge) => edge !== null),
    ...(await ops.retiredSince(runner, ns, touched, caps, mergedAt)),
  );
  const again = [...new Map(judged.map((edge) => [edge.props.id, edge])).values()];
  await ops.resettleEndpoints(runner, ns, gone, caps, at, true, null, new Set(), false, again);
  for (const relation of restate) await stateAgain(runner, ns, rec.id, relation, mergedAt, { contradiction, caps });
  const recounted = ops.dedupList([absorbedId, rec.survivor_id, ...restored.values(), ...restored.keys()]);
  entity!.source_count = (await ops.recountSources(runner, ns, recounted)).get(absorbedId)!;
  if (moved.length) await forwardSiblings(runner, ns, rec.id, moved, deleted, handed, liveMerges, liveEntries);
  let survivor: Entity | null = null;
  if (await exists(rec.survivor_id)) {
    const [aliases, remove_aliases, respelled] = await undoAliases(runner, ns, rec);
    const fields = { aliases, remove_aliases, remove_properties: rec.added_properties };
    survivor = await ops.updateEntity(runner, ns, rec.survivor_id, fields, undefined, rec.added_external_ids);
    await runner.upsertNodes(ns, L_MERGE, respelled);
  }
  const pair = [absorbedId, rec.survivor_id];
  const trimmed = await ops.dropWithdrawnAliases(runner, ns, pair, at, [], new Set(), rec.id);
  for (const shown of [entity!, survivor]) if (shown) shown.aliases = trimmed.get(shown.id)?.aliases ?? shown.aliases;
  const reverted: MergeRecord = { ...rec, reverted_at: at };
  await writeMerges(runner, ns, [reverted], new Map([[rec.id, entries]]));
  await ops.forgetMergeMarks(runner, ns, rec.survivor_id, rec.id);
  if (restate.length || plan.some((part) => part.stay.length || part.carried.length)) {
    await runner.upsertNodes(ns, L_MERGE, [[rec.id, { ...encodeMerge(ns, reverted), undo_json: null }]]);
  }
  const restoredRelations: Relation[] = [];
  for (const rid of new Set(relations.map((rel) => rel.id))) {
    const [latest] = await ops.listRelationVersions(runner, ns, rid, true);
    if (latest !== undefined) restoredRelations.push(latest);
  }
  if (held === null) entity!.outcome = "created";
  ops.stampOutcomes([entity, survivor, ...restoredRelations, ...preferences, ...decisions], at);
  return {
    merge: withoutHand(reverted),
    entity: entity!,
    survivor,
    relations: restoredRelations,
    preferences,
    decisions,
  };
}
