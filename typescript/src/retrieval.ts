import { AsyncLocalStorage } from "node:async_hooks";
import { type GraphAccess, rerankTier, seedTier } from "./access.js";
import { loadTokenizer } from "./chunking.js";
import { locate, readChanges } from "./code/changes.js";
import { CALL_EDGES } from "./code/facts.js";
import { readAtCommit } from "./code/git.js";
import { type Bridge, CONSTRUCTION, DATA, inTests } from "./code/languages.js";
import { plainName, unresolved } from "./code/unused.js";
import { type ContextFormat, type ContextRenderer, fitContext, promptLine, validateContextFormat } from "./context.js";
import { errorMessage, StoreError, ValidationError } from "./errors.js";
import {
  canonicalEntityId,
  contentHash,
  embeddingKey,
  FORMAT,
  foldName,
  normalizeText,
  profileId,
  TRADE_MARKS,
  wordRuns,
} from "./ids.js";
import { loads, loadsStored } from "./internal/json.js";
import { log } from "./internal/log.js";
import { MARK_CLASS } from "./internal/marks.js";
import { comparePy, cpLen, NON_ASCII, pyFloatRepr, pyRepr, pyStrip } from "./internal/py.js";
import { epochMicros, fromIso, toIso } from "./internal/time.js";
import { DECIMAL_CLASS, LETTER_CLASS, lower, WORD_CLASS } from "./internal/unicode.js";
import {
  L_CHUNK,
  L_ENTITY,
  L_EVIDENCE,
  L_PROFILE,
  L_SOURCE,
  L_SOURCE_VERSION,
  L_TRACE,
  preferenceEdgeType,
  R_HAS_CHUNK,
} from "./labels.js";
import { taskCap } from "./llm/tasks.js";
import { scanEntities, scanRelations } from "./maintenance.js";
import type {
  AnswerabilityReport,
  ChangeImpactResult,
  CodeNotice,
  ContextLabel,
  ContextRecord,
  DateTimeInput,
  DecisionTrace,
  Entity,
  ImpactResult,
  JsonObject,
  JsonValue,
  MatchedValue,
  MissingInformation,
  NeighborsResult,
  PathResult,
  Preference,
  Relation,
  RelationConflict,
  RetrievalReason,
  RetrievalResult,
  ScoreParts,
  SearchHit,
  SearchLink,
  SearchPassage,
  SearchResult,
  Subgraph,
  TermAmbiguity,
  TermCoverage,
} from "./models.js";
import * as ops from "./ops.js";
import {
  type AnswerVocabulary,
  type EdgeRow,
  type Embedder,
  type GraphPrimitives,
  type PassageCorpus,
  type PassageIndex,
  type PassageRow,
  PassageRows,
  type PassageSource,
  type PassageStems,
  type Props,
} from "./protocols.js";
import { canonicalEntityType, entityTypeSpellings, type ParsedSchema, relationTypeForms } from "./schema.js";
import { lookupSeeds, typeKeep } from "./seedScan.js";
import { decodeEntity } from "./serde.js";
import {
  definitionIndex,
  expandTokens,
  groundedTerms,
  relationPhrases,
  schemaForms,
  spells,
  stem,
  stemParts,
} from "./terms.js";
import type { RerankTier, SeedTier } from "./tiers.js";
import { checkOptions, keysOf, requireBool, requireInt, requireList, requireUnit, typeName } from "./validate.js";

const PARTIAL = new AsyncLocalStorage<boolean[]>();

/**
 * Record that a store cut an edge read short, so the retrieve, neighbors, impact, or findPath running it says so.
 *
 * @return (void): nothing.
 */
export function markPartial(): void {
  PARTIAL.getStore()?.push(true);
}

/**
 * Run a read with a fresh partial flag, and set truncated on its result when a store marked one of its reads partial.
 *
 * @param read (() => Promise<T>): the read, returning a result with a truncated field.
 * @return (Promise<T>): the result.
 */
export async function flagsPartial<T extends { truncated?: boolean }>(read: () => Promise<T>): Promise<T> {
  const flags: boolean[] = [];
  const result = await PARTIAL.run(flags, read);
  if (flags.length) result.truncated = true;
  return result;
}

/** Explain an empty read. @param store (GraphPrimitives): reader. @param ns (string): namespace. @param fallback (string): populated reason. @return (Promise<string>): reason. */
async function emptyReason<T extends string>(
  store: GraphPrimitives,
  ns: string,
  fallback: T,
): Promise<T | "empty_graph"> {
  if (store.seedCandidates) return fallback;
  const counts = await Promise.all(
    [L_ENTITY, L_SOURCE, L_TRACE].map((label) => store.matchNodes(ns, label, { limit: 1 })),
  );
  return counts.some((rows) => rows.length > 0) ? fallback : "empty_graph";
}

export const STOPWORDS = new Set(
  (
    "a an and are as at be by did do does for from had has have how in is it its of on or that the their " +
    "them they to was were what when which who why will with"
  ).split(" "),
);

export const IRREGULAR = new RegExp(`(?<![${WORD_CLASS}])(?:won|can)['’ʼ]t(?![${WORD_CLASS}])`, "gu");
export const CLITIC = new RegExp(
  `(?<=[${WORD_CLASS}])n['’ʼ]t(?![${WORD_CLASS}])|(?<=[${WORD_CLASS}])['’ʼ](?:s|ll|re|ve|d|m)(?![${WORD_CLASS}])`,
  "gu",
);
export const FILLER = new Set(
  (
    "about all any can could describe does explain find give i know list many me much my our please should show " +
    "tell there we where whom whose would you your"
  ).split(" "),
);
export const FUNCTION = new Set(
  (
    "also am been being both but each he her here him his if may might must no nor not only she so than then these " +
    "this those too us very yes yet"
  ).split(" "),
);
export const FOREIGN_WORDS = new Set(
  (
    "le la les un une des du de au aux et ou en dans sur est sont été être ce cet cette ces qui que ne pas se sa ses " +
    "leur leurs il elle ils elles nous vous je y avec sans sous entre aussi mais donc dont où lui ont el los las una " +
    "unos unas del al es fue ser su sus lo por para como más pero este esta estos estas gli di della dei degli delle " +
    "dello alla agli alle nel nella nei negli ed è sono che da dal dalla sul sulla tra fra non anche più os um uma " +
    "umas do dos das na nas em ao aos é são foi seu sua com não pelo pela der dem ein eine einer eines und oder ist " +
    "sind wird werden wurde zu zum zur im vom bei aus von sich nicht auch auf nach wie dass sie à par pour notre nos " +
    "votre vos per für mit einen einem durch über unter aber er wir ihr ihre vor bis"
  ).split(" "),
);
const ASKING = new Set(
  (
    "ever else still now before wer wen wem wessen wo wohin woher wann warum welche welcher welches welchen quoi " +
    "quand comment pourquoi quel quelle quels quelles combien quién quiénes dónde qué cuándo cómo cuál cuáles cuánto " +
    "chi dove cosa quale quali perché quanto quem onde qual quais"
  ).split(" "),
);

const ACCENT = /([a-z\u00df-\u024f\u1e00-\u1eff])[\u0300-\u036f]+/gu;
const CJK =
  "\\u{1100}-\\u{11ff}\\u{3005}\\u{3007}\\u{3021}-\\u{3029}\\u{3038}-\\u{303b}\\u{3041}-\\u{30ff}\\u{3131}-\\u{318e}\\u{31f0}-\\u{31ff}" +
  "\\u{3400}-\\u{4dbf}\\u{4e00}-\\u{9fff}\\u{ac00}-\\u{d7a3}\\u{f900}-\\u{faff}\\u{ff66}-\\u{ff9f}\\u{20000}-\\u{323af}";
const SEA =
  "\\u{0e01}-\\u{0e4e}\\u{0e81}-\\u{0ece}\\u{0edc}-\\u{0edf}\\u{1000}-\\u{103f}\\u{1050}-\\u{108f}\\u{109a}-\\u{109d}\\u{1780}-\\u{17d3}\\u{17d7}" +
  "\\u{17dc}-\\u{17dd}\\u{a9e0}-\\u{a9ef}\\u{a9fa}-\\u{a9fe}\\u{aa60}-\\u{aa7f}";
const ARTICLE = /^(?:[\u0648\u0641]?[\u0628\u0643]?\u0627\u0644|[\u0648\u0641]?\u0644\u0644)?([\u0621-\u064a]{2,})$/u;
const PAIRED_PART = new RegExp(`([${CJK}${SEA}]+)|[^${CJK}${SEA}]+`, "gu");
const LONE_NUMBER = /^[0-9]+$/;
const NAMING = /[^\p{P}\p{Z}\p{Cc}\p{Cf}]/u;
const SEA_CHAR = new RegExp(`^[${SEA}]$`, "u");
export const MARK = new RegExp(`^[${MARK_CLASS}]$`, "u");
export const UNSPACED = new RegExp(
  "[\\u{3005}\\u{3007}\\u{3021}-\\u{3029}\\u{3038}-\\u{303b}\\u{3041}-\\u{30ff}\\u{31f0}-\\u{31ff}\\u{3400}-\\u{4dbf}\\u{4e00}-\\u{9fff}\\u{f900}-\\u{faff}" +
    `\\u{ff66}-\\u{ff9f}\\u{20000}-\\u{323af}${SEA}]`,
  "u",
);
const FIGURE = new RegExp(
  `(?:(?<![${WORD_CLASS}${MARK_CLASS}])|(?<=${UNSPACED.source}))` +
    `[${DECIMAL_CLASS}]+(?:[.,][${DECIMAL_CLASS}]+)+` +
    `(?:(?![${WORD_CLASS}${MARK_CLASS}])|(?=${UNSPACED.source}))`,
  "gu",
);
const CURRENCY =
  "$\\u{a2}-\\u{a5}\\u{58f}\\u{60b}\\u{7fe}\\u{7ff}\\u{9f2}\\u{9f3}\\u{9fb}\\u{af1}\\u{bf9}\\u{e3f}\\u{17db}\\u{20a0}-\\u{20c0}\\u{a838}\\u{fdfc}" +
  "\\u{fe69}\\u{ff04}\\u{ffe0}\\u{ffe1}\\u{ffe5}\\u{ffe6}";
const NUMBER = new RegExp(
  `(?:(?<![${WORD_CLASS}${MARK_CLASS}])|(?<=${UNSPACED.source}))(?<![${DECIMAL_CLASS}][.,/:])` +
    `(-?)((?:(?:us\\$|usd|eur|gbp|[${CURRENCY}]) ?)?)` +
    `([${DECIMAL_CLASS}]+(?:[-/:][${DECIMAL_CLASS}]+)+|[${DECIMAL_CLASS}]+(?:[.,][${DECIMAL_CLASS}]+)*)` +
    `(?:( ?(?:%|percent|usd|eur|gbp)| ?[${CURRENCY}])(?:(?![${WORD_CLASS}])|(?=${UNSPACED.source})))?`,
  "gu",
);
const WORD_TAIL = new RegExp(`[${WORD_CLASS}${MARK_CLASS}]*`, "uy");
const MARK_FOLDS: Record<string, string> = { $: "usd", us$: "usd", "€": "eur", "£": "gbp", percent: "%" };
const HIRAGANA = /[\u{3041}-\u{309f}]+/u;
const ALL_HIRAGANA = /^[\u{3041}-\u{309f}]+$/u;
const HAN = "\\u{3005}\\u{3400}-\\u{4dbf}\\u{4e00}-\\u{9fff}\\u{f900}-\\u{faff}\\u{20000}-\\u{323af}";
const HAN_RUN = new RegExp(`[${HAN}]+`, "gu");
const LONE_HAN = new RegExp(`^[${HAN}]$`, "u");
const UNSPACED_FILLER = new Set([
  ...["哪里", "哪儿", "什么", "什么时候", "为什么", "怎么", "怎样", "怎么样", "多少"],
  ...["どこ", "だれ", "なに", "いつ"],
  ...["ที่ไหน", "ไหน", "อะไร", "ใคร", "เมื่อไร", "เมื่อไหร่", "อย่างไร", "ยังไง", "ทำไม", "เท่าไร", "เท่าไหร่", "ไหม"],
  ...["ครับ", "ค่ะ", "ຢູ່ໃສ", "ໃສ", "ຫຍັງ", "ໃຜ", "ເມື່ອໃດ", "ແນວໃດ", "ເປັນຫຍັງ", "ບໍ"],
  ...["នៅណា", "ណា", "អ្វី", "នរណា", "ពេលណា", "យ៉ាងម៉េច", "ហេតុអ្វី", "ប៉ុន្មាន", "ទេ"],
  ...["ဘယ်မှာ", "ဘယ်သူ", "ဘယ်တော့", "ဘယ်လို", "ဘာကြောင့်", "ဘယ်လောက်", "ဘယ်", "ဘာ", "သလဲ", "လဲ"],
]);
const EDGE_FILLER = /^[在是的了吗呢哪谁誰]+|[在是的了吗呢哪谁誰]+$/gu;
const LONE_FILLER = new Set(["几", "何"]);
const FILLER_LONGEST = Math.max(...[...UNSPACED_FILLER].map(cpLen));
const YEAR = /^[12][0-9]{3}$/u;
const ORDINAL = /^[0-9]{1,2}(?:st|nd|rd|th)$/u;
const SHORT = /^[0-9]{1,2}$/u;
const DATE_BRIDGE = new Set(["of", "the"]);
const DATE_PARTNERS: Record<string, string[]> = {
  name: ["ordinal", "number", "year"],
  ordinal: ["name", "year"],
  number: ["name", "ordinal"],
};
const DAY_NAME = new RegExp(
  "^(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?" +
    "|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|mon(?:day)?|tue(?:s(?:day)?)?" +
    "|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)$",
  "u",
);
const PAGE = 500;
const MAX_POOL = 5000;
const SEED_PAGE = 5000;
const SEED_DOC_UNITS = 1 << 20;
const SEED_ENTRY_UNITS = 256;
const SEED_INDEX_MAX = 200_000;
export const SEED_LIMITS = { historyBytes: 16 << 20 };
const NEIGHBOR_PARTS = 8;
const MAX_PASSAGES = 40;
const PASSAGE_POOL = 40;
const LINK_KEEP = 3;
const MEANING_RRF = 10;
const LINK_FROM = 8;
const LINK_NAMES = 30;
const LINK_SHARED = 60;
const LINK_PATHS = 80;
const LINK_REPEAT = 0.5;
const LINK_STEP = 0.8;
const LINK_START = 0.5;
const LINK_TURNS = 2;
const LINK_SCORE = 0.7;
const WHOLE_PERCENT = 30;
const CUT_TOKENS = 80;
const FILLER_WEIGHT = 0.25;
const LINK_WEIGHT = 0.3;
const PASSAGE_BUDGET_PERCENT = 60;
const BARE_RELATION = "RELATED_TO";
const MAX_DIVERSE = 200;
const BM25_K1 = 0.5;
const BM25_B = 0.65;
const PASSAGE_BM25 = [1.6, 0.8] as const;
const SCORE_DIGITS = 9;
const ROUGH_ERROR = 1e-6;
const GREP_WEIGHT = 1.0;
const GREP_MIN_ASCII = 3;
const POOL_FACTOR = 4;
const WEAK_RESTART = 1e-6;
const RELATION_SEEDS = 10;
const WRITTEN_TYPE = /[A-Za-z0-9_]+/g;
const RELATION_ASKING = new Set(["where", "whom", "whose"]);
const PPR_DAMPING = 0.5;
const PPR_MAX_ITERATIONS = 50;
const PPR_TOLERANCE = 1e-6;
const EMBED_BATCH = 64;
export const PASSAGE_CACHE = 40_000;
type CountedDoc = [length: number, counts: Map<string, number>];
type PassageDoc = [length: number, counts: Map<string, number>, seq: Uint32Array];
const SPAN_END = 0xffffffff;
const SPAN_MARK = "A";
export type SeedDoc = [
  entity: Entity,
  folded: string,
  length: number,
  counts: Map<string, number>,
  name: string,
  history: ops.PropertyVersion[] | null,
];
export type AnswerIndex = [owners: Map<string, Map<string, Entity>>, vocabulary: AnswerVocabulary];
type AnswerReads = [
  candidates: (keys: string[], every: boolean) => Promise<Entity[]>,
  vocabulary: () => Promise<AnswerVocabulary>,
  holders: (spellings: string[][]) => Promise<Entity[]>,
];
export const passageDocs = new Map<string, PassageDoc>();
const passageStems = new Map<string, Set<string>>();
const RRF_K = 60;
const PHRASE_BREAK = /[.!?;](?=[ \t\r\n]|$)|[\n\u3002\uff01\uff1f\uff1b]/;
const SENTENCE_BREAK =
  /[.!?;](?=[ \t\r\n]|$)|[\u3002\uff01\uff1f\uff1b]|(?<![^\n]{40})\n|\n(?![ \t]*(?:[a-z(]|`(?!``)))/gu;
const CASE_BREAK = /(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])|(?<=[A-Za-z])(?=[0-9])|(?<=[0-9])(?=[a-z])/g;
export const KINDS = ["entity", "passage"] as const;
export const HUB_DEGREE = 50;
const MAX_MATCHES = 10;
const VALUE_POOL = 200;
const MAX_VALUE_CHARS = 200;
const DECISION_TERMS = new Set(["decide", "decided", "decision"]);
const LETTER = new RegExp(`^[${LETTER_CLASS}]$`, "u");
const TYPE_PLURALS = new Map([["people", "person"]]);

export const STRATEGIES = ["bfs", "dfs", "ppr"] as const;

export const RETRIEVE_DEFAULTS = {
  strategy: "bfs",
  depth: 3,
  k: 20,
  max_nodes: 200,
  budget_tokens: 3000,
  max_passages: MAX_PASSAGES,
} as const;

/**
 * Fold text as entity ids fold names, without trademark marks, so query and stored text compare in one form.
 *
 * @param text (string): the text to fold.
 * @return (string): the NFKC-normalized, casefolded text.
 */
export function fold(text: string): string {
  return foldName(text.replace(TRADE_MARKS, ""));
}

/**
 * Fold text like fold and drop the accents U+0300 to U+036F on Latin letters, so cafe and café compare equal.
 *
 * @param text (string): the text to fold.
 * @return (string): the folded text without accents on its Latin letters.
 */
export function plain(text: string): string {
  return normalizeText(fold(text).normalize("NFD").replace(ACCENT, "$1"));
}

const SOFT = new Set([...FUNCTION, ...FOREIGN_WORDS, ...ASKING].map(plain));

/**
 * Split folded text into its letter and digit runs in order, dropping stopwords and endings other than n't.
 *
 * @param folded (string): the folded text.
 * @return (string[]): the content runs, repeats kept.
 */
function runs(folded: string): string[] {
  return wordRuns(folded.replace(CLITIC, (ending) => (ending.startsWith("n") ? ending : ""))).filter(
    (t) => !STOPWORDS.has(t),
  );
}

/**
 * Split folded text into content runs like runs, then drop their accents, so a stopword is judged as written.
 *
 * @param folded (string): the folded text.
 * @return (string[]): the accent-free content runs, repeats kept.
 */
function plainRuns(folded: string): string[] {
  return runs(folded).map((t) => (NON_ASCII.test(t) ? plain(t) : t));
}

/**
 * Split text into its runs of letters and digits like wordRuns, but keep a number with . or , between digits whole.
 *
 * @param text (string): the text to split.
 * @return (string[]): the runs, in order.
 */
export function figureRuns(text: string): string[] {
  const runs: string[] = [];
  let last = 0;
  for (const m of text.matchAll(FIGURE)) {
    runs.push(...wordRuns(text.slice(last, m.index)));
    runs.push(m[0]);
    last = m.index + m[0].length;
  }
  return runs.concat(wordRuns(text.slice(last)));
}

/**
 * The numbers of a text that have . or , between digits, each as written.
 *
 * @param text (string): the text to read.
 * @return (Set<string>): the distinct numbers.
 */
function figures(text: string): Set<string> {
  return new Set(text.match(FIGURE) ?? []);
}

const NO_FIGURES: ReadonlySet<string> = new Set();

/**
 * Split a run so each stretch of CJK, Thai, Lao, Khmer, or Burmese becomes its overlapping character pairs.
 *
 * @param run (string): one content run.
 * @return (string[]): the run's tokens, in order, a lone character of those scripts kept whole.
 */
function grams(run: string): string[] {
  const out: string[] = [];
  for (const m of run.matchAll(PAIRED_PART)) {
    const chars = Array.from(m[0]);
    if (m[1] === undefined || chars.length === 1) out.push(m[0]);
    else for (let i = 0; i < chars.length - 1; i++) out.push(chars[i] + chars[i + 1]);
  }
  return out;
}

/**
 * Split text into accent-free casefolded letter and digit tokens in order, unspaced scripts as pairs, no stopwords.
 *
 * @param text (string): the text to tokenize.
 * @return (string[]): the content tokens, repeats kept.
 */
export function tokenList(text: string): string[] {
  return plainRuns(fold(text)).flatMap(grams);
}

/**
 * Split text into search tokens like tokenList.
 *
 * @param text (string): the text to tokenize.
 * @return (Set<string>): the distinct content tokens.
 */
export function tokens(text: string): Set<string> {
  return new Set(tokenList(text));
}

/**
 * Split a query into search tokens like tokens, adding each Arabic word both with and without the article.
 *
 * @param text (string): the query.
 * @return (Set<string>): the distinct content tokens, and for each Arabic word its bare form and its form with the article al, which is also taken off after the prefix wa, fa, bi, or ka, and from lil.
 */
function searchTokens(text: string): Set<string> {
  const found = tokens(text);
  for (const token of [...found]) {
    const word = bareArabic(token);
    if (word !== null) found.add(word).add(`\u0627\u0644${word}`);
  }
  return found;
}

/**
 * Take the article, and a prefix before it, off an Arabic word.
 *
 * @param token (string): a search token.
 * @return (string | null): the bare word, the token itself when it has no article, or null when it is not Arabic.
 */
export function bareArabic(token: string): string | null {
  return ARTICLE.exec(token)?.[1] ?? null;
}

/**
 * Split text into casefolded letter and digit runs, keeping accents and CJK runs whole, for name similarity.
 *
 * @param text (string): the text to tokenize.
 * @return (Set<string>): the distinct content runs.
 */
export function nameTokens(text: string): Set<string> {
  return new Set(runs(fold(text)));
}

/**
 * Reduce tokens to their singular stems, so a plural word and its singular compare equal.
 *
 * @param words (Iterable<string>): casefolded content tokens.
 * @return (Set<string>): the distinct stems.
 */
function stemSet(words: Iterable<string>): Set<string> {
  return new Set([...words].map(stem));
}

/**
 * Whether the query names a relation type, as use names USES.
 *
 * @param relType (string): the relation type.
 * @param terms (ReadonlySet<string>): the query's stems.
 * @return (boolean): true when a stem of the type is among the terms.
 */
function named(relType: string, terms: ReadonlySet<string>): boolean {
  return [...stemSet(tokens(relType))].some((t) => terms.has(t));
}

/**
 * The content runs of a text that carry accents, as written but casefolded, for stores that match names as stored.
 *
 * @param text (string): the text to tokenize.
 * @return (Set<string>): the distinct runs whose accent-free form differs.
 */
function accentedRuns(text: string): Set<string> {
  return new Set(runs(fold(text)).filter((t) => plain(t) !== t));
}

/**
 * The single-character tokens of a text, stopwords included, or a text of symbols only, for exact name matches.
 *
 * @param text (string): the text to tokenize.
 * @return (Set<string>): the distinct casefolded one-character tokens, or the whole stripped text when it has no letter or digit, such as an emoji name.
 */
function shortTokens(text: string): Set<string> {
  const folded = plain(text);
  const runs = wordRuns(folded.replace(CLITIC, ""));
  if (!runs.length) return new Set([pyStrip(folded)].filter(Boolean));
  return new Set(runs.filter((t) => cpLen(t) === 1));
}

/**
 * Append the parts of each camelCase or PascalCase word, so chargeCard also matches charge card.
 *
 * @param text (string): the text to read.
 * @return (string): the text, then the parts of every word with an inner case change.
 */
function codeWords(text: string): string {
  const parts = wordRuns(text).filter((w) => w.search(CASE_BREAK) >= 0);
  return [text, ...parts.map((w) => w.replace(CASE_BREAK, " "))].join(" ");
}

function entityText(e: Entity): string {
  const parts = [e.name, e.type, ...e.aliases];
  for (const [, v] of Object.entries(e.properties).sort(([a], [b]) => comparePy(a, b))) {
    if (typeof v === "string") parts.push(v);
  }
  return parts.join(" ");
}

type EntityDoc = [folded: string, tokens: string[]];

/**
 * Fold an entity's searchable text once and split it as tokenList does, for the corpus statistics and the score.
 * @param e (Entity): the entity to describe.
 * @return (EntityDoc): the folded searchable text and its content tokens, repeats kept.
 */
function entityDoc(e: Entity): EntityDoc {
  const text = entityText(e);
  return [plain(text), tokenList(text)];
}

/**
 * List the query tokens a seed holds.
 *
 * @param entity (Entity): the seed.
 * @param found (Set<string>): the query tokens the seeds were matched on.
 * @param exact (Set<string>): short query tokens that seed an entity whose whole name equals one.
 * @return (string[]): the tokens, sorted.
 */
function seedMatched(entity: Entity, found: Set<string>, exact: Set<string>): string[] {
  const [folded, doc] = entityDoc(entity);
  const name = plain(entity.name);
  const hits = matched(found, folded, stemSet(doc));
  return exact.has(name) && !hits.includes(name) ? [...hits, name].sort(comparePy) : hits;
}

/**
 * Whether a seed holds a query token other than as a number standing alone in a property.
 *
 * @param entity (Entity): the seed.
 * @param found (Set<string>): the query tokens the seeds were matched on.
 * @param exact (Set<string>): short query tokens that seed an entity whose whole name equals one.
 * @return (boolean): true when it does.
 */
function holdsWord(entity: Entity, found: Set<string>, exact: Set<string>): boolean {
  const words = tokenList([entity.name, entity.type, ...entity.aliases].join(" "));
  for (const [, v] of Object.entries(entity.properties).sort(([a], [b]) => comparePy(a, b))) {
    if (typeof v === "string") words.push(...tokenList(v).filter((t) => !LONE_NUMBER.test(t)));
  }
  return exact.has(plain(entity.name)) || matched(found, words.join(" "), stemSet(words)).length > 0;
}

type Kept = [candidates: Array<[Entity, EntityDoc]>, units: number];

/**
 * Retain positive-score candidates within the document and full-record budget.
 * @param entities (Iterable<Entity>): the entity page.
 * @param docs (EntityDoc[] | null): its documents retained by the corpus pass.
 * @param queryTokens (Set<string>): query tokens.
 * @param exact (Set<string>): exact-name query tokens.
 * @param kept (Kept | null): candidates and units used, or null after overflow.
 * @param queryStems (Set<string>): query stems shared across candidate pages.
 * @return (Kept | null): bounded candidates and units, or null after overflow.
 */
function keepSeedCandidates(
  entities: Iterable<Entity>,
  docs: EntityDoc[] | null,
  queryTokens: Set<string>,
  exact: Set<string>,
  kept: Kept | null,
  queryStems: Set<string>,
): Kept | null {
  if (kept === null) return null;
  const candidates = kept[0];
  let units = kept[1];
  let index = 0;
  for (const entity of entities) {
    const doc = docs === null ? entityDoc(entity) : docs[index]!;
    index += 1;
    if (
      !doc[1].some((token) => queryStems.has(stem(token))) &&
      grepScore(queryTokens, doc[0]) === 0 &&
      (exact.size === 0 || !exact.has(plain(entity.name)))
    )
      continue;
    units += doc[0].length + 16 * doc[1].length + SEED_ENTRY_UNITS + Math.ceil(cpLen(JSON.stringify(entity)) / 8);
    if (units > SEED_DOC_UNITS) return null;
    candidates.push([entity, doc]);
  }
  return [candidates, units];
}

/**
 * Collect corpus statistics while retaining documents within the call's text and token budget.
 * @param entities (Iterable<Entity>): the page to tokenize.
 * @param queryTokens (Set<string>): query tokens for the corpus statistics.
 * @param stats (CorpusStats | null): previous pages' statistics, or null to start.
 * @param retain (boolean): whether this page can be reused for scoring.
 * @return ([CorpusStats, EntityDoc[] | null]): the corpus statistics and retained documents, or null after overflow.
 */
function seedCorpus(
  entities: Iterable<Entity>,
  queryTokens: Set<string>,
  stats: CorpusStats | null = null,
  retain = true,
): [CorpusStats, EntityDoc[] | null] {
  let docs: EntityDoc[] | null = retain ? [] : null;
  let units = 0;
  function* tokenized() {
    for (const entity of entities) {
      const doc = entityDoc(entity);
      if (docs !== null) {
        units += doc[0].length + 16 * doc[1].length + 32;
        if (units > SEED_DOC_UNITS) docs = null;
        else docs.push(doc);
      }
      yield doc[1];
    }
  }
  const corpus = corpusStats(queryTokens, tokenized(), stats);
  return [corpus, docs];
}

/**
 * Render a property value for a context line, cut to MAX_VALUE_CHARS characters and marked "..." when longer.
 *
 * @param value (JsonValue): the property value.
 * @return (string): the rendered value, by pyStr.
 */
function clip(value: JsonValue): string {
  const text = typeof value === "string" ? value : pyRepr(value, true);
  const chars = [...text];
  return chars.length > MAX_VALUE_CHARS ? `${chars.slice(0, MAX_VALUE_CHARS).join("")}...` : text;
}

/**
 * Render entity or relation properties as a compact brace-wrapped string, each long value cut by clip.
 *
 * @param props (JsonObject): the properties.
 * @return (string): the rendered text, or empty when there are none.
 */
export function formatProps(props: JsonObject): string {
  const entries = Object.entries(props).sort(([a], [b]) => comparePy(a, b));
  if (!entries.length) return "";
  return `{${entries.map(([k, v]) => `${k}=${clip(v)}`).join(", ")}}`;
}

/**
 * Render an entity context line with its type, aliases, and properties.
 *
 * @param entity (Entity): the entity to render.
 * @param typed (boolean): show the type after the name.
 * @return (string): the line, as in "Ann [Person] (aka Annie) {title=CTO}".
 */
function entityLine(entity: Entity, typed = true): string {
  let line = typed ? `${entity.name} [${entity.type}]` : entity.name;
  if (entity.aliases.length) line += ` (aka ${entity.aliases.join(", ")})`;
  const props = formatProps(entity.properties);
  return props ? `${line} ${props}` : line;
}

/**
 * Count each query stem's occurrences among a document's stemmed tokens, in first-occurrence order.
 *
 * @param query (Set<string>): the query stems.
 * @param doc (string[]): the document's tokens.
 * @return (Map<string, number>): the count of each query stem the document holds.
 */
function termCounts(query: Set<string>, doc: string[]): Map<string, number> {
  const tf = new Map<string, number>();
  for (const word of doc) {
    const token = stem(word);
    if (query.has(token)) tf.set(token, (tf.get(token) ?? 0) + 1);
  }
  return tf;
}

interface CorpusStats {
  n: number;
  total: number;
  df: Map<string, number>;
}

/**
 * Accumulate the BM25 corpus statistics of some documents onto earlier ones, so a corpus streams in pages.
 *
 * @param query (Set<string>): the query content tokens.
 * @param docs (Iterable<string[]>): the token list for each document.
 * @param stats (CorpusStats | null): the statistics so far, or null to start.
 * @return (CorpusStats): the document count, total length, and each query stem's document frequency.
 */
function corpusStats(query: Set<string>, docs: Iterable<string[]>, stats: CorpusStats | null = null): CorpusStats {
  const terms = stemSet(query);
  function* counted(): Generator<CountedDoc> {
    for (const doc of docs) yield [doc.length, termCounts(terms, doc)];
  }
  return countStats(terms, counted(), stats);
}

/**
 * Accumulate corpus statistics like corpusStats from documents already counted by stem.
 *
 * @param terms (Set<string>): the query stems.
 * @param docs (Iterable<CountedDoc | PassageDoc>): each document's token count and stem counts, then anything else it carries.
 * @param stats (CorpusStats | null): the statistics so far, or null to start.
 * @return (CorpusStats): the document count, total length, and each query stem's document frequency.
 */
function countStats(
  terms: Set<string>,
  docs: Iterable<CountedDoc | PassageDoc>,
  stats: CorpusStats | null = null,
): CorpusStats {
  const out = stats ?? { n: 0, total: 0, df: new Map([...terms].map((t) => [t, 0])) };
  for (const [length, counts] of docs) {
    out.n += 1;
    out.total += length;
    for (const token of terms) if (counts.has(token)) out.df.set(token, (out.df.get(token) ?? 0) + 1);
  }
  return out;
}

/** Compute matching logs. @param value (number): a weight >= 1. @return (number): the natural logarithm. */
function naturalLog(value: number): number {
  let exponent = 0;
  while (value >= 2) {
    value /= 2;
    exponent += 1;
  }
  const ratio = (value - 1) / (value + 1);
  let term = ratio;
  let total = 0;
  for (let denominator = 1; denominator < 40; denominator += 2) {
    total += term / denominator;
    term *= ratio * ratio;
  }
  return exponent * Math.LN2 + 2 * total;
}

/**
 * The BM25 weight of each query stem and the average document length, from corpus statistics.
 *
 * @param stats (CorpusStats): the corpus statistics, from corpusStats.
 * @return ([Map<string, number>, number]): each query stem's inverse document frequency, and the average length.
 */
function weights(stats: CorpusStats): [Map<string, number>, number] {
  const { n, total, df } = stats;
  const idf = new Map([...df].map(([t, d]) => [t, naturalLog(1 + (n - d + 0.5) / (d + 0.5))]));
  return [idf, (n ? total / n : 0) || 1.0];
}

/**
 * The weights of weights with a question's filler words, such as i, my, or find, counted for less.
 *
 * @param stats (CorpusStats): the corpus statistics, from corpusStats.
 * @return ([Map<string, number>, number]): each query stem's weight, and the average length.
 */
function passageWeights(stats: CorpusStats): [Map<string, number>, number] {
  const [idf, avgdl] = weights(stats);
  const filler = stemSet(FILLER);
  return [new Map([...idf].map(([t, w]) => [t, filler.has(t) ? w * FILLER_WEIGHT : w])), avgdl];
}

/**
 * Round a score to the shared precision so Python and TypeScript select and report identical values.
 *
 * @param score (number): the raw score.
 * @return (number): the score rounded to SCORE_DIGITS decimal places, matching Python's round.
 */
function roundScore(score: number): number {
  return Number(score.toFixed(SCORE_DIGITS));
}

/**
 * Score one document's tokens by Okapi BM25 for the query stems.
 *
 * @param terms (Set<string>): the query stems.
 * @param idf (Map<string, number>): each query stem's weight, from weights.
 * @param doc (string[]): the document's tokens.
 * @param avgdl (number): the corpus's average document length.
 * @return (number): the score.
 */
function bm25(terms: Set<string>, idf: Map<string, number>, doc: string[], avgdl: number): number {
  return bm25Counts(terms, idf, [doc.length, termCounts(terms, doc)], avgdl);
}

/**
 * Score one document by Okapi BM25 like bm25, from its token count and stem counts in first-occurrence order.
 *
 * @param terms (Set<string>): the query stems.
 * @param idf (Map<string, number>): each query stem's weight, from weights.
 * @param doc (CountedDoc): the document's token count and stem counts.
 * @param avgdl (number): the corpus's average document length.
 * @param constants (readonly [number, number]): k1, how much a repeated stem adds, and b, how much a long document loses; PASSAGE_BM25 for passages.
 * @return (number): the score.
 */
function bm25Counts(
  terms: Set<string>,
  idf: Map<string, number>,
  doc: CountedDoc,
  avgdl: number,
  [k1, b]: readonly [number, number] = [BM25_K1, BM25_B],
): number {
  const [length, counts] = doc;
  const norm = k1 * (1 - b + (b * length) / avgdl);
  let score = 0;
  for (const [t, f] of counts) if (terms.has(t)) score += ((idf.get(t) ?? 0) * f * (k1 + 1)) / (f + norm);
  return roundScore(score);
}

/**
 * List the distinct pairs of different stems that stand next to each other, in first-occurrence order.
 *
 * @param stems (string[]): the stems in text order.
 * @return (Array<[string, string]>): each adjacent pair, first stem first.
 */
function stemPairs(stems: string[]): Array<[string, string]> {
  const seen = new Map<string, [string, string]>();
  for (let i = 1; i < stems.length; i++) {
    const [a, b] = [stems[i - 1]!, stems[i]!];
    if (a !== b && !seen.has(`${a} ${b}`)) seen.set(`${a} ${b}`, [a, b]);
  }
  return [...seen.values()];
}

/**
 * List the adjacent stem pairs of a text within each sentence or line, camelCase words split where they stand.
 *
 * @param text (string): the text to read.
 * @return (Array<[string, string]>): each adjacent pair of different stems, in first-occurrence order.
 */
function textPairs(text: string): Array<[string, string]> {
  const pairs = new Map<string, [string, string]>();
  for (const span of text.split(PHRASE_BREAK)) {
    for (const pair of stemPairs(tokenList(span.replace(CASE_BREAK, " ")).map(stem))) {
      if (!pairs.has(`${pair[0]} ${pair[1]}`)) pairs.set(`${pair[0]} ${pair[1]}`, pair);
    }
  }
  return [...pairs.values()];
}

/**
 * List the adjacent query stem pairs that earn a passage the phrase bonus.
 *
 * @param query (string): the query.
 * @param terms (Set<string>): the query stems BM25 weighs; a pair needs both of its stems among them.
 * @return (Array<[string, string]>): each adjacent pair of different stems, in query order.
 */
function queryPairs(query: string, terms: Set<string>): Array<[string, string]> {
  return textPairs(query).filter(([a, b]) => terms.has(a) && terms.has(b));
}

/**
 * Score a passage by BM25 plus, for each query stem pair it holds next to each other, the mean weight of the two.
 *
 * @param terms (Set<string>): the query stems.
 * @param pairs (Array<[string, string]>): the query's adjacent stem pairs, from queryPairs.
 * @param idf (Map<string, number>): each query stem's weight, from weights.
 * @param doc (PassageDoc): the passage's passageDoc.
 * @param avgdl (number): the corpus's average document length.
 * @return ([number, number, number]): the score, its BM25 part, and its phrase bonus.
 */
function passageScore(
  terms: Set<string>,
  pairs: Array<[string, string]>,
  idf: Map<string, number>,
  doc: PassageDoc,
  avgdl: number,
): [number, number, number] {
  const counts = doc[1];
  const score = bm25Counts(terms, idf, [doc[0], counts], avgdl, PASSAGE_BM25);
  let bonus = 0;
  let held = false;
  let ids: Map<string, number> | null = null;
  for (const [a, b] of pairs) {
    if (!counts.has(a) || !counts.has(b)) continue;
    ids ??= new Map([...counts.keys()].map((s, i) => [s, i]));
    if (!follows(doc[2], ids.get(a)!, ids.get(b)!)) continue;
    bonus += ((idf.get(a) ?? 0) + (idf.get(b) ?? 0)) / 2;
    held = true;
  }
  return [held ? roundScore(score + bonus) : score, score, bonus];
}

/**
 * Tell whether two stem ids stand next to each other, in that order, in a passage's stem id sequence.
 *
 * @param seq (Uint32Array): the passage's stem ids, from passageDoc.
 * @param first (number): the id of the first stem.
 * @param second (number): the id of the second stem.
 * @return (boolean): whether the second id directly follows the first one.
 */
function follows(seq: Uint32Array, first: number, second: number): boolean {
  for (let i = 1; i < seq.length; i++) if (seq[i - 1] === first && seq[i] === second) return true;
  return false;
}

/**
 * Keep a value in a passage cache, dropping every eighth entry first when it is full.
 *
 * A search reads every passage in the same order, so emptying the cache or dropping the oldest entries would leave the next search nothing to reuse.
 *
 * @param cache (Map<string, T>): the cache.
 * @param key (string): the entry's key.
 * @param value (T): the entry's value.
 */
export function remember<T>(cache: Map<string, T>, key: string, value: T): void {
  if (cache.size >= PASSAGE_CACHE) {
    let at = 0;
    for (const old of cache.keys()) if (at++ % 8 === 0) cache.delete(old);
  }
  cache.set(key, value);
}

/**
 * Tokenize a chunk once per process, camelCase split in place, SPAN_MARK at each sentence or line break.
 *
 * @param section (string): the chunk's section, or "".
 * @param text (string): the chunk's stripped text.
 * @return (PassageDoc): the chunk's token count and stem counts in first-occurrence order, each camelCase word also counted whole as codeWords gives it, and the stem ids (positions in the counts) in text order, SPAN_END between sentences, lines, and the section and the text.
 */
function passageDoc(section: string, text: string): PassageDoc {
  const key = contentHash(new TextEncoder().encode(`${section}\n${text}`));
  let doc = passageDocs.get(key);
  if (doc === undefined) {
    doc = countPassage(section, text);
    remember(passageDocs, key, doc);
  }
  return doc;
}

/**
 * Tokenize a chunk for passageDoc.
 *
 * @param section (string): the chunk's section, or "".
 * @param text (string): the chunk's stripped text.
 * @return (PassageDoc): the chunk's token count, stem counts, and stem ids.
 */
function countPassage(section: string, text: string): PassageDoc {
  const identity = `${section}\n${text}`;
  const plain = identity.replaceAll("\u200b", " ").replace(FORMAT, "");
  const split = plain.replace(CASE_BREAK, " ");
  const marked = fold(split).split(PHRASE_BREAK).join(` ${SPAN_MARK} `);
  const counts = new Map<string, number>();
  const ids = new Map<string, number>();
  const stems = new Map<string, string>();
  const seq: number[] = [];
  let length = 0;
  for (const word of plainRuns(marked).flatMap(grams)) {
    if (word === SPAN_MARK) {
      seq.push(SPAN_END);
      continue;
    }
    const token = stems.get(word) ?? stem(word);
    stems.set(word, token);
    counts.set(token, (counts.get(token) ?? 0) + 1);
    if (!ids.has(token)) ids.set(token, ids.size);
    seq.push(ids.get(token)!);
    length += 1;
  }
  const wholes = new Map<string, number>();
  for (const whole of split !== plain ? wordRuns(identity).filter((w) => w.search(CASE_BREAK) >= 0) : []) {
    wholes.set(whole, (wholes.get(whole) ?? 0) + 1);
  }
  for (const [whole, times] of wholes) {
    for (const word of tokenList(whole)) {
      const token = stem(word);
      counts.set(token, (counts.get(token) ?? 0) + times);
      length += times;
    }
  }
  return [length, counts, Uint32Array.from(seq)];
}

/**
 * Count a chunk's words for a store that keeps them in an index, as passageIndex reads them back.
 *
 * @param section (string): the chunk's section, or "".
 * @param text (string): the chunk's stripped text, not empty.
 * @return ([number, Map<string, number>, Uint32Array, string[]]): the token count, stem counts, and stem ids of passageDoc, and the digests of the section with the text, of the passage as quoted, and of the text.
 */
export function passageWords(section: string, text: string): [...PassageDoc, digests: string[]] {
  return [...countPassage(section, text), passageDigests(section, text)];
}

/**
 * Digest a chunk for PassageRow.
 *
 * @param section (string): the chunk's section, or "".
 * @param text (string): the chunk's stripped text.
 * @return (string[]): the digests of the section with the text, of the passage as quoted, and of the text.
 */
function passageDigests(section: string, text: string): string[] {
  return [`${section}\n${text}`, quoted(section, text), text].map((t) => contentHash(new TextEncoder().encode(t)));
}

/**
 * Score entities by Okapi BM25 over the corpus statistics plus a substring boost and an exact-name boost, divided by the log of their source count.
 * @param entities (Iterable<Entity>): the entities to score.
 * @param queryTokens (Set<string>): the content tokens from the query.
 * @param exact (Set<string>): short query tokens that seed an entity whose whole name equals one.
 * @param stats (CorpusStats): the corpus statistics, from corpusStats.
 * @param docs (EntityDoc[] | null): each entity's entityDoc in the same order, or null to build them.
 * @return (Array<[Entity, number]>): the entities with a positive score, with it.
 */
function seedScores(
  entities: Iterable<Entity>,
  queryTokens: Set<string>,
  exact: Set<string>,
  stats: CorpusStats,
  docs: EntityDoc[] | null = null,
): Array<[Entity, number]> {
  const [idf, avgdl] = weights(stats);
  const terms = stemSet(queryTokens);
  const scored: Array<[Entity, number]> = [];
  let i = 0;
  for (const entity of entities) {
    let folded: string;
    let doc: string[];
    if (docs === null) {
      const text = entityText(entity);
      folded = plain(text);
      doc = queryTokens.size ? tokenList(text) : [];
    } else {
      [folded, doc] = docs[i];
    }
    i += 1;
    const lexical = terms.size ? bm25(terms, idf, doc, avgdl) : 0;
    const named = exact.size > 0 && exact.has(plain(entity.name)) ? 1 : 0;
    const score = lexical + GREP_WEIGHT * (grepScore(queryTokens, folded) + named);
    if (score > 0) scored.push([entity, score / naturalLog(Math.E + entity.source_count)]);
  }
  return scored;
}

type SeedTies = "relevance" | "id";

/**
 * Keep the best k seeds by score, breaking ties by id after any stored relevance preference.
 *
 * @param scored (Array<[Entity, number]>): entities with their seed scores.
 * @param k (number): the maximum number of seeds.
 * @param favored (((e: Entity) => boolean) | null): keep the entities it accepts before the others, or null.
 * @param ties (SeedTies): whether to prefer higher relevance before comparing ids.
 * @return (Array<[Entity, number]>): the best k, best first.
 */
function bestSeeds(
  scored: Array<[Entity, number]>,
  k: number,
  favored: ((e: Entity) => boolean) | null = null,
  ties: SeedTies = "relevance",
): Array<[Entity, number]> {
  const last = favored === null ? null : new Map(scored.map(([e]) => [e.id, favored(e) ? 0 : 1]));
  const lastOf = ([e]: [Entity, number]): number => last?.get(e.id) ?? 0;
  scored.sort(
    (a, b) =>
      lastOf(a) - lastOf(b) ||
      b[1] - a[1] ||
      (ties === "relevance" && (b[0].relevance ?? 0) - (a[0].relevance ?? 0)) ||
      comparePy(a[0].id, b[0].id),
  );
  return scored.slice(0, k);
}

/**
 * Count query terms occurring as a substring of the text, skipping short ASCII terms but counting non-ASCII terms at any length.
 *
 * @param terms (Set<string>): the query content tokens.
 * @param text (string): the folded searchable text.
 * @return (number): the number of terms found.
 */
export function grepScore(terms: Set<string>, text: string): number {
  let n = 0;
  for (const t of terms) if (grepTerm(t) && text.includes(t)) n++;
  return n;
}

/** Check whether a term can score a substring match. @param term (string): query token. @return (boolean): eligible. */
function grepTerm(term: string): boolean {
  return cpLen(term) >= GREP_MIN_ASCII || NON_ASCII.test(term);
}

/**
 * Rank entities against the query by BM25 plus a substring boost, divided by the log of distinct mentioning sources so generic entities do not crowd out specific ones; a tie goes to the higher stored relevance, then the lower id.
 *
 * @param entities (Entity[]): the candidate entities.
 * @param queryTokens (Set<string>): the content tokens from the query.
 * @param k (number): the maximum number of seeds.
 * @return (Array<[Entity, number]>): seed entities with their scores, best first.
 */
export function selectSeeds(entities: Entity[], queryTokens: Set<string>, k: number): Array<[Entity, number]> {
  const [stats, docs] = seedCorpus(entities, queryTokens);
  return bestSeeds(seedScores(entities, queryTokens, new Set(), stats, docs), k);
}

/**
 * Rank every entity as a seed, as selectSeeds does, streaming id-ordered pages.
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace.
 * @param queryTokens (Set<string>): the content tokens from the query.
 * @param k (number): the maximum number of seeds.
 * @param exact (Set<string>): short query tokens that seed an entity whose whole name equals one.
 * @param asOf (AsOf | null): score only the entities visible at this time, or null for all.
 * @param valid (Preference[] | null): the preference versions valid at asOf.
 * @param keep (((e: Entity) => boolean) | null): score only the entities it accepts, or null for all.
 * @param index (Map | null): the graph's seed index cache by namespace, or null to stream every page.
 * @param accented (Set<string>): the query's accented runs as written, also sent to seedCandidates.
 * @param favored (((e: Entity) => boolean) | null): keep the entities it accepts before the others, or null.
 * @param ties (SeedTies): how to break ties before applying k.
 * @return (Array<[Entity, number]>): seed entities with their scores, best first.
 */
async function scanSeeds(
  store: GraphPrimitives,
  ns: string,
  queryTokens: Set<string>,
  k: number,
  exact: Set<string>,
  asOf: ops.AsOf | null,
  valid: Preference[] | null,
  keep: ((e: Entity) => boolean) | null = null,
  index: Map<string, readonly [string | null, SeedDoc[] | null]> | null = null,
  accented: Set<string> = new Set(),
  favored: ((e: Entity) => boolean) | null = null,
  ties: SeedTies = "relevance",
): Promise<Array<[Entity, number]>> {
  let entries = index === null ? null : await seedIndex(store, ns, index);
  if (entries !== null && (asOf === null || entries[0]?.[5] !== null)) {
    if (asOf !== null) {
      entries = await indexAt(store, ns, entries, asOf, valid, keep, queryTokens, exact);
      keep = null;
    }
    const found = await live(store, ns, indexScores(entries, queryTokens, exact, keep), asOf, k, favored, ties);
    return bestSeeds(found, k, null, ties).map(([e, s]) => [
      Object.fromEntries(
        Object.entries(e).map(([key, v]) => [key, v instanceof Date ? v : structuredClone(v)]),
      ) as Entity,
      s,
    ]);
  }
  let stats: CorpusStats | null = null;
  let kept: Kept | null = [[], 0];
  let first: Entity[] = [];
  let firstDocs: EntityDoc[] | null = null;
  let pagesRead = 0;
  let queryStems: Set<string> = new Set();
  const terms = new Set([...queryTokens, ...exact, ...accented]);
  for await (const page of entityPages(store, ns, asOf, valid, keep, terms)) {
    let docs: EntityDoc[] | null;
    [stats, docs] = seedCorpus(page, queryTokens, stats, kept !== null);
    pagesRead += 1;
    if (pagesRead === 1) [first, firstDocs] = [page, docs];
    else {
      if (pagesRead === 2) {
        queryStems = stemSet(queryTokens);
        kept = keepSeedCandidates(first, firstDocs, queryTokens, exact, kept, queryStems);
        [first, firstDocs] = [[], null];
      }
      kept = keepSeedCandidates(page, docs, queryTokens, exact, kept, queryStems);
    }
  }
  const retained = kept;
  async function* scored(): AsyncGenerator<[Entity[], EntityDoc[] | null]> {
    if (pagesRead === 1) yield [first, firstDocs];
    else if (retained === null)
      for await (const page of entityPages(store, ns, asOf, valid, keep, terms)) yield [page, null];
    else if (retained[0].length) yield [retained[0].map(([entity]) => entity), retained[0].map(([, doc]) => doc)];
  }
  let best: Array<[Entity, number]> = [];
  for await (const [page, docs] of scored()) {
    const found = await live(store, ns, seedScores(page, queryTokens, exact, stats!, docs), asOf, k, favored, ties);
    best = bestSeeds([...best, ...found], k, favored, ties);
  }
  return bestSeeds(best, k, null, ties);
}

/**
 * Read every entity's seeding document once, kept on the graph until the namespace's write token changes.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param index (Map): the graph's seed index cache by namespace.
 * @return (SeedDoc[] | null): each entity with its folded text, token count, stem counts in first-occurrence order, folded name, and property history, in id order, or null for a store that reads seed candidates, a namespace no write token covers, or one over SEED_INDEX_MAX. Every history is null once the namespace's stored histories pass SEED_LIMITS.historyBytes.
 */
async function seedIndex(
  store: GraphPrimitives,
  ns: string,
  index: Map<string, readonly [string | null, SeedDoc[] | null]>,
): Promise<SeedDoc[] | null> {
  if (store.seedCandidates) return null;
  const token = await ops.writeGeneration(store, ns);
  if (token === null) return null;
  const held = index.get(ns);
  if (held !== undefined && held[0] === token) return held[1];
  let entries: SeedDoc[] | null = [];
  let historyBytes = 0;
  for await (const rows of ops.scanNodes(store, ns, L_ENTITY, SEED_PAGE)) {
    for (const row of rows) {
      const stored = (row.history_json as string | null | undefined) ?? "";
      if (historyBytes <= SEED_LIMITS.historyBytes) {
        historyBytes += Buffer.byteLength(stored);
        if (historyBytes > SEED_LIMITS.historyBytes) for (const entry of entries) entry[5] = null;
      }
      const history = historyBytes <= SEED_LIMITS.historyBytes ? loads<ops.PropertyVersion[]>(stored, []) : null;
      entries.push(seedDocument(decodeEntity(row), history));
    }
    if (entries.length > SEED_INDEX_MAX) {
      entries = null;
      break;
    }
  }
  index.set(ns, [token, entries]);
  return entries;
}

/**
 * Build an entity's seeding document for the seed index.
 *
 * @param entity (Entity): the entity.
 * @param history (PropertyVersion[] | null): its decoded property history, for reads at an earlier time, or null when the index does not keep it.
 * @return (SeedDoc): the entity, its folded text, token count, stem counts in first-occurrence order, folded name, and history.
 */
export function seedDocument(entity: Entity, history: ops.PropertyVersion[] | null = []): SeedDoc {
  const [folded, words] = entityDoc(entity);
  const counts = new Map<string, number>();
  for (const word of words) {
    const token = stem(word);
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  return [entity, folded, words.length, counts, plain(entity.name), history];
}

/**
 * Give the seeding documents of the entities visible at asOf as they stood then, as entityPages reads them.
 *
 * Only an entity that can score gets the source count known at asOf.known, since the corpus statistics do not use it.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace.
 * @param entries (SeedDoc[]): the namespace's seeding documents, from seedIndex.
 * @param asOf (AsOf): the valid time, and the time the graph knew it by.
 * @param valid (Preference[] | null): the preference versions valid at asOf.
 * @param keep (((e: Entity) => boolean) | null): keep only the entities it accepts, or null for all.
 * @param queryTokens (Set<string>): the content tokens from the query.
 * @param exact (Set<string>): short query tokens that seed an entity whose whole name equals one.
 * @return (SeedDoc[]): the documents of the visible entities as they stood at asOf, in id order.
 */
async function indexAt(
  store: GraphPrimitives,
  ns: string,
  entries: SeedDoc[],
  asOf: ops.AsOf,
  valid: Preference[] | null,
  keep: ((e: Entity) => boolean) | null,
  queryTokens: Set<string>,
  exact: Set<string>,
): Promise<SeedDoc[]> {
  const kept = keep === null ? entries : entries.filter(([entity]) => keep(entity));
  if (valid === null) return kept;
  const visible = await visibleAt(
    store,
    ns,
    kept.map(([entity]) => entity),
    asOf,
    valid,
  );
  const out: SeedDoc[] = [];
  for (const entry of kept) {
    const [entity, , , , , history] = entry;
    if (!visible.has(entity.id)) continue;
    const then = ops.entityAt(entity, history ?? [], asOf);
    out.push(then === entity ? entry : seedDocument(then, history));
  }
  if (asOf.known === null) return out;
  const terms = stemSet(queryTokens);
  const hits = out.flatMap(([, folded, , counts, name], i) =>
    [...terms].some((t) => counts.has(t)) || exact.has(name) || grepScore(queryTokens, folded) > 0 ? [i] : [],
  );
  const counted = await ops.withKnownSources(
    store,
    ns,
    hits.map((i) => out[i]![0]),
    asOf.known,
  );
  hits.forEach((i, j) => {
    out[i] = [counted[j]!, ...out[i]!.slice(1)] as SeedDoc;
  });
  return out;
}

/**
 * Score the indexed entities as seedScores does over the corpus of those keep accepts.
 *
 * @param entries (SeedDoc[]): the namespace's seeding documents, from seedIndex.
 * @param queryTokens (Set<string>): the content tokens from the query.
 * @param exact (Set<string>): short query tokens that seed an entity whose whole name equals one.
 * @param keep (((e: Entity) => boolean) | null): score only the entities it accepts, or null for all.
 * @return (Array<[Entity, number]>): the entities with a positive score, with it.
 */
export function indexScores(
  entries: SeedDoc[],
  queryTokens: Set<string>,
  exact: Set<string>,
  keep: ((e: Entity) => boolean) | null,
): Array<[Entity, number]> {
  const terms = stemSet(queryTokens);
  const { stats, hits } =
    lookupSeeds(entries, terms, exact, [...queryTokens].filter(grepTerm), keep) ??
    scanEntries(entries, terms, exact, queryTokens, keep);
  const [idf, avgdl] = weights(stats);
  const scored: Array<[Entity, number]> = [];
  for (const [entity, folded, length, counts, name] of hits) {
    const lexical = terms.size ? bm25Counts(terms, idf, [length, counts], avgdl) : 0;
    const score = lexical + GREP_WEIGHT * (grepScore(queryTokens, folded) + (exact.has(name) ? 1 : 0));
    if (score > 0) scored.push([entity, score / naturalLog(Math.E + entity.source_count)]);
  }
  return scored;
}

/**
 * Collect seed candidates directly when folded texts cannot share a string.
 *
 * @param entries (SeedDoc[]): the namespace's seeding documents.
 * @param terms (Set<string>): query stems.
 * @param exact (Set<string>): query tokens matching whole names.
 * @param queryTokens (Set<string>): query tokens for substring matches.
 * @param keep (function | null): optional entity filter.
 * @return (object): corpus statistics and candidate documents in index order.
 */
function scanEntries(
  entries: SeedDoc[],
  terms: Set<string>,
  exact: Set<string>,
  queryTokens: Set<string>,
  keep: ((e: Entity) => boolean) | null,
): { stats: CorpusStats; hits: SeedDoc[] } {
  const stats: CorpusStats = { n: 0, total: 0, df: new Map([...terms].map((t) => [t, 0])) };
  const hits: SeedDoc[] = [];
  for (const entry of entries) {
    const [entity, folded, length, counts, name] = entry;
    if (keep !== null && !keep(entity)) continue;
    stats.n += 1;
    stats.total += length;
    let held = false;
    for (const t of terms) {
      if (counts.has(t)) {
        stats.df.set(t, (stats.df.get(t) ?? 0) + 1);
        held = true;
      }
    }
    if (held || exact.has(name) || grepScore(queryTokens, folded) > 0) hits.push(entry);
  }
  return { stats, hits };
}

/**
 * Keep the best k scored entities, judging retirement by removed sources only until k survive, unless at asOf.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param scored (Array<[Entity, number]>): entities with their scores.
 * @param asOf (AsOf | null): the time of the read, or null for now.
 * @param k (number): the maximum number of entities to keep.
 * @param favored (((e: Entity) => boolean) | null): keep the entities it accepts before the others, or null.
 * @param ties (SeedTies): how to break ties before applying k.
 * @return (Array<[Entity, number]>): up to k pairs whose entity is not retired, best first.
 */
export async function live(
  store: GraphPrimitives,
  ns: string,
  scored: Array<[Entity, number]>,
  asOf: ops.AsOf | null,
  k: number,
  favored: ((e: Entity) => boolean) | null = null,
  ties: SeedTies = "relevance",
): Promise<Array<[Entity, number]>> {
  const ranked = bestSeeds(scored, scored.length, favored, ties);
  if (asOf !== null) return ranked.slice(0, k);
  return ops.liveRanked(store, ns, ranked, k, ([e]) => e.id);
}

/**
 * Stream every entity in id-ordered pages, keeping only those visible at asOf, as they stood then, when it is set.
 *
 * A store with a seedCandidates(ns, terms) read gives the one page of entities whose names hold a query word.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param asOf (AsOf | null): keep only the entities visible at this time, or null for all.
 * @param valid (Preference[] | null): the preference versions valid at asOf.
 * @param keep (((e: Entity) => boolean) | null): keep only the entities it accepts, or null for all.
 * @param terms (Set<string> | null): the query words, for a store that reads seed candidates by name.
 * @return (AsyncGenerator<Entity[]>): the pages.
 */
async function* entityPages(
  store: GraphPrimitives,
  ns: string,
  asOf: ops.AsOf | null,
  valid: Preference[] | null,
  keep: ((e: Entity) => boolean) | null = null,
  terms: Set<string> | null = null,
): AsyncGenerator<Entity[]> {
  const pages = store.seedCandidates
    ? onePage(
        (await store.seedCandidates(ns, [...(terms ?? [])].sort(comparePy)))
          .map(decodeEntity)
          .sort((a, b) => comparePy(a.id, b.id)),
      )
    : decodedPages(ops.scanNodes(store, ns, L_ENTITY, SEED_PAGE));
  for await (let page of pages) {
    if (keep !== null) page = page.filter(keep);
    if (asOf === null || valid === null) {
      yield page;
      continue;
    }
    const visible = await visibleAt(store, ns, page, asOf, valid);
    yield await ops.entitiesAsOf(
      store,
      ns,
      page.filter((e) => visible.has(e.id)),
      asOf,
    );
  }
}

/**
 * Yield one page when it holds anything.
 *
 * @param page (Entity[]): the page.
 * @return (AsyncGenerator<Entity[]>): the page, or nothing.
 */
async function* onePage(page: Entity[]): AsyncGenerator<Entity[]> {
  if (page.length) yield page;
}

/**
 * Decode each page of stored entity properties.
 *
 * @param pages (AsyncIterable<Props[]>): the pages of entity properties.
 * @return (AsyncGenerator<Entity[]>): the decoded pages.
 */
async function* decodedPages(pages: AsyncIterable<Props[]>): AsyncGenerator<Entity[]> {
  for await (const rows of pages) yield rows.map(decodeEntity);
}

/**
 * The cosine similarity of two vectors, 0 when either has no length.
 *
 * @param a (ArrayLike<number>): one vector.
 * @param b (ArrayLike<number>): the other vector.
 * @return (number): the similarity.
 */
function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length) throw new ValidationError("embedding vectors must have the same dimensions");
  const dot = (x: ArrayLike<number>, y: ArrayLike<number>): number => {
    let sum = 0;
    for (let i = 0; i < x.length; i++) sum += x[i]! * y[i]!;
    return sum;
  };
  const norm = Math.sqrt(dot(a, a)) * Math.sqrt(dot(b, b));
  return norm ? dot(a, b) / norm : 0;
}

/**
 * Embed texts, checking that the embedder returned one vector per text.
 *
 * @param embedder (Embedder): the graph's embedder.
 * @param texts (string[]): the texts to embed.
 * @return (number[][]): the vectors, in order.
 */
async function embed(embedder: Embedder, texts: string[]): Promise<number[][]> {
  const vectors = await embedder.embed(texts);
  if (!Array.isArray(vectors) || vectors.length !== texts.length) {
    const count = Array.isArray(vectors) ? vectors.length : 0;
    throw new ValidationError(`embedder returned ${count} vectors for ${texts.length} texts`);
  }
  return vectors;
}

/**
 * Rank every entity by the embedder's similarity between its text and the query, best first.
 *
 * Reuse stored or cached vectors that match the entity's text, model and query vector width.
 *
 * @param graph (GraphAccess): the graph, with an embedder.
 * @param store (GraphPrimitives): the graph reader.
 * @param query (string): the query text.
 * @param k (number): the maximum number of seeds to keep.
 * @param asOf (AsOf | null): score only the entities visible at this time, or null for all.
 * @param valid (Preference[] | null): the preference versions valid at asOf.
 * @param keep (((e: Entity) => boolean) | null): score only the entities it accepts, or null for all.
 * @param ties (SeedTies): how to break ties before applying k.
 * @return (Array<[Entity, number]>): the entities with a positive similarity, with it.
 */
async function embeddingSeeds(
  graph: GraphAccess,
  store: GraphPrimitives,
  query: string,
  k: number,
  asOf: ops.AsOf | null,
  valid: Preference[] | null,
  keep: ((e: Entity) => boolean) | null = null,
  ties: SeedTies = "relevance",
): Promise<Array<[Entity, number]>> {
  const ns = graph.namespace;
  const { embeddings: cache } = graph.tiers;
  const embedder = graph.tiers.embedder!;
  const [target] = await embed(embedder, [query]);
  const model = typeof embedder.model === "string" ? embedder.model : null;
  let best: Array<[Entity, number]> = [];
  const terms = new Set([...tokens(query), ...shortTokens(query), ...accentedRuns(query)]);
  for await (const page of entityPages(store, ns, asOf, valid, keep, terms)) {
    const texts = new Map(page.map((e) => [e.id, entityText(e)]));
    const keys = new Map(page.map((e) => [e.id, embeddingKey(model, texts.get(e.id)!)]));
    const found = new Map<string, ArrayLike<number>>();
    const missing = new Map<string, string>();
    for (const [eid, key] of keys) {
      const kept = cache.get(ns, eid, key, target!.length);
      if (kept !== undefined) found.set(eid, kept);
      else missing.set(eid, key);
    }
    for (const [eid, vector] of await ops.storedEmbeddings(store, ns, missing, target!.length)) found.set(eid, vector);
    const stale = [...missing.keys()].filter((eid) => !found.has(eid));
    const fresh = new Map<string, number[]>();
    for (let start = 0; start < stale.length; start += EMBED_BATCH) {
      const chunk = stale.slice(start, start + EMBED_BATCH);
      const vectors = await embed(
        embedder,
        chunk.map((eid) => texts.get(eid)!),
      );
      chunk.forEach((eid, i) => {
        fresh.set(eid, [...vectors[i]!]);
      });
    }
    for (const [eid, vector] of fresh) found.set(eid, vector);
    const scored: Array<[Entity, number]> = [];
    for (const e of page) {
      const score = cosine(target!, found.get(e.id)!);
      if (score > 0) scored.push([e, score]);
    }
    await ops.storeEmbeddings(store, ns, new Map([...fresh].map(([eid, vector]) => [eid, [keys.get(eid)!, vector]])));
    for (const [eid, key] of missing) cache.put(ns, eid, key, found.get(eid)!, fresh.has(eid));
    best = bestSeeds([...best, ...(await live(store, ns, scored, asOf, k, null, ties))], k, null, ties);
  }
  return best;
}

/**
 * Merge seed rankings by reciprocal rank fusion, so an entity high in either list ranks high.
 *
 * @param rankings (ReadonlyArray<ReadonlyArray<[Entity, number]>>): the rankings, each best first.
 * @param k (number): the maximum number of seeds to keep.
 * @param ties (SeedTies): how to break ties before applying k.
 * @return (Array<[Entity, number]>): the fused seeds with their fused scores, best first.
 */
function fuse(
  rankings: ReadonlyArray<ReadonlyArray<[Entity, number]>>,
  k: number,
  ties: SeedTies,
): Array<[Entity, number]> {
  const entities = new Map<string, Entity>();
  const scores = new Map<string, number>();
  for (const ranking of rankings) {
    for (const [rank, [entity]] of ranking.entries()) {
      entities.set(entity.id, entity);
      scores.set(entity.id, (scores.get(entity.id) ?? 0) + 1 / (RRF_K + rank + 1));
    }
  }
  return bestSeeds(
    [...scores].map(([eid, score]) => [entities.get(eid)!, score] as [Entity, number]),
    k,
    null,
    ties,
  );
}

/**
 * Rank entities for a query on the seeding ladder: BM25, schema synonyms, then the embedder fused in.
 *
 * @param graph (GraphAccess): the graph, for its schema and embedder.
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace.
 * @param query (string): the query text.
 * @param k (number): the maximum number of entities to keep.
 * @param seeds (SeedTier): the seeding tier.
 * @param asOf (AsOf | null): score only the entities visible at this time, or null for all.
 * @param valid (Preference[] | null): the preference versions valid at asOf.
 * @param keep (((e: Entity) => boolean) | null): score only the entities it accepts, or null for all.
 * @param forSearch (boolean): split camelCase words and break score ties by id for search.
 * @param ranked (Map<string, Map<string, number>> | null): filled with the lexical score of each entity the BM25 ranking kept, under "words", and its embedder similarity, under "embedding", for seedParts.
 * @param lead (boolean): leave out the entities the lexical ranking matched only on a number standing alone in a property when it matched another on a word, as retrieve does.
 * @return ([Array<[Entity, number]>, string, Set<string>]): the entities with their scores, best first, the tier that ran, and the query tokens they were matched on.
 */
async function seed(
  graph: GraphAccess,
  store: GraphPrimitives,
  ns: string,
  query: string,
  k: number,
  seeds: SeedTier,
  asOf: ops.AsOf | null,
  valid: Preference[] | null,
  keep: ((e: Entity) => boolean) | null = null,
  forSearch = false,
  ranked: Map<string, Map<string, number>> | null = null,
  lead = false,
): Promise<[Array<[Entity, number]>, string, Set<string>]> {
  const ties = forSearch ? "id" : "relevance";
  let found = searchTokens(forSearch ? codeWords(query) : query);
  const exact = shortTokens(query);
  let tier = "bm25";
  if (seeds !== "bm25" && graph.schema !== null) {
    found = expandTokens(found, graph.schema, tokens);
    tier = "synonyms";
  }
  const scan = (favored: ((e: Entity) => boolean) | null): Promise<Array<[Entity, number]>> =>
    scanSeeds(store, ns, found, k, exact, asOf, valid, keep, graph.seedIndex, accentedRuns(query), favored, ties);
  let scored = found.size || exact.size ? await scan(null) : [];
  if (lead && [...found].some((t) => LONE_NUMBER.test(t))) {
    const worded = (e: Entity): boolean => holdsWord(e, found, exact);
    if (scored.length === k && !scored.every(([e]) => worded(e))) scored = await scan(worded);
    const kept = scored.filter(([e]) => worded(e));
    if (kept.length) scored = kept;
  }
  ranked?.set("words", new Map(scored.map(([e, score]) => [e.id, score])));
  if (seeds === "embeddings" && graph.tiers.embedder !== null) {
    const embedded = await embeddingSeeds(graph, store, query, k, asOf, valid, keep, ties);
    ranked?.set("embedding", new Map(embedded.map(([e, score]) => [e.id, score])));
    scored = fuse([scored, embedded], k, ties);
    tier = "embeddings";
  }
  return [scored, tier, found];
}

/**
 * Split an entity's seed score into its BM25 and substring parts, and add its embedder similarity.
 *
 * @param entity (Entity): the seed entity.
 * @param ranked (ReadonlyMap<string, ReadonlyMap<string, number>>): the rankings seed filled.
 * @param found (Set<string>): the query tokens the entity was matched on.
 * @param exact (Set<string>): short query tokens that seed an entity whose whole name equals one.
 * @return (ScoreParts): the parts; those of a ranking that did not hold the entity are null.
 */
function seedParts(
  entity: Entity,
  ranked: ReadonlyMap<string, ReadonlyMap<string, number>>,
  found: Set<string>,
  exact: Set<string>,
): ScoreParts {
  const parts: ScoreParts = {
    words: null,
    substring: null,
    phrase: null,
    link: null,
    embedding: ranked.get("embedding")?.get(entity.id) ?? null,
    rerank: null,
  };
  const lexical = ranked.get("words")?.get(entity.id);
  if (lexical !== undefined) {
    const named = exact.size > 0 && exact.has(plain(entity.name)) ? 1 : 0;
    const hits = grepScore(found, entityDoc(entity)[0]) + named;
    const boost = (GREP_WEIGHT * hits) / naturalLog(Math.E + entity.source_count);
    parts.words = roundScore(lexical - boost);
    parts.substring = roundScore(boost);
    parts.phrase = 0;
  }
  return parts;
}

/**
 * Whether a query holds a word or a symbol name to search for, not only stopwords, question words, and punctuation.
 *
 * @param query (string): the query.
 * @return (boolean): true when it has a search token that is not a question word, or matches a name exactly.
 */
function searchable(query: string): boolean {
  if ([...searchTokens(codeWords(query))].some((t) => !FILLER.has(t))) return true;
  return [...shortTokens(query)].some((t) => !STOPWORDS.has(t) && !FILLER.has(t) && NAMING.test(t));
}

/**
 * Say why a query found nothing: it has no searchable word, it matches only what was stored after asOf, or none.
 *
 * @param graph (GraphAccess): the graph.
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace.
 * @param query (string): the query.
 * @param seeds (SeedTier): the seeding tier that ran.
 * @param asOf (ops.AsOf | null): the time the read was made at, or null for now.
 * @return (Promise<RetrievalReason>): "no_terms", "stored_later", or "no_seeds_matched".
 */
async function unseeded(
  graph: GraphAccess,
  store: GraphPrimitives,
  ns: string,
  query: string,
  seeds: SeedTier,
  asOf: ops.AsOf | null,
): Promise<RetrievalReason> {
  if (asOf !== null) {
    const words = searchTokens(codeWords(query));
    if (
      (await seed(graph, store, ns, query, 1, seeds, null, null))[0].length ||
      (await recordSeeds(store, ns, words, [], 1, null, null, null)).slice(0, 2).some((found) => found.length) ||
      (await passageHits(store, ns, words, 1, null)).length
    ) {
      return "stored_later";
    }
  }
  return searchable(query) ? "no_seeds_matched" : "no_terms";
}

/**
 * List the entities visible at a point in time on the valid-time axis. An entity is visible when it was stored by then (and by asOf.known when set), or when a relation, preference, or decision names it and is valid then.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param entities (Iterable<Entity>): the entities to judge.
 * @param asOf (AsOf): the valid time, and the time the graph knew it by.
 * @param preferences (Preference[]): the preference versions valid at asOf.
 * @return (Set<string>): the ids of the visible entities.
 */
async function visibleAt(
  store: GraphPrimitives,
  ns: string,
  entities: Iterable<Entity>,
  asOf: ops.AsOf,
  preferences: Preference[],
): Promise<Set<string>> {
  const referenced = new Set<string>();
  for (const p of preferences) {
    for (const r of [p.subject_entity, p.value_entity, p.about_entity]) if (r) referenced.add(r);
  }
  const visible = new Set<string>();
  const late: string[] = [];
  const byId = new Map<string, Entity>();
  for (const entity of entities) byId.set(entity.id, entity);
  for (const entity of byId.values()) {
    const stored =
      epochMicros(entity.created_at) <= epochMicros(asOf.valid) && ops.knownBy(entity.created_at, asOf.known);
    if (stored || referenced.has(entity.id)) visible.add(entity.id);
    else late.push(entity.id);
  }
  for (let start = 0; start < late.length; start += PAGE) {
    const chunk = late.slice(start, start + PAGE);
    for (const r of await ops.relationsAsOf(store, ns, asOf, { from_in: chunk })) visible.add(r.from_entity);
    for (const r of await ops.relationsAsOf(store, ns, asOf, { to_in: chunk })) visible.add(r.to_entity);
    const traces = await ops.getTraces(
      store,
      ns,
      [...(await ops.tracesNamingEntities(store, ns, chunk))].sort(comparePy),
    );
    for (const trace of traces) {
      if (
        epochMicros(ops.effectiveTime(trace)) > epochMicros(asOf.valid) ||
        !ops.knownBy(trace.created_at, asOf.known)
      ) {
        continue;
      }
      for (const eid of [trace.actor_entity, trace.outcome_entity, ...trace.alternative_entities]) {
        if (!eid) continue;
        const entity = byId.get(eid);
        if (entity && chunk.includes(eid) && ops.knownBy(entity.created_at, asOf.known)) visible.add(eid);
      }
    }
  }
  return visible;
}

/**
 * Fetch the requested relations, reading both directions concurrently when needed. With asOf, each relation is read as the version valid then; its other entity is visible through it, so only one whose other entity is gone is dropped.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param nodes (string[]): the entity ids to expand.
 * @param asOf (AsOf | null): read the relations valid at this time instead of the current ones.
 * @param direction (Direction): read outgoing, incoming or both sides.
 * @return ([Relation[], Relation[]]): the outgoing and the incoming relations.
 */
async function adjacent(
  store: GraphPrimitives,
  ns: string,
  nodes: string[],
  asOf: ops.AsOf | null,
  direction: Direction = "both",
): Promise<[Relation[], Relation[]]> {
  if (asOf === null) {
    const page = (filter: { from_in?: string[]; to_in?: string[] }) => (skip: number, limit: number) =>
      ops.listRelations(store, ns, { skip, limit, ...filter });
    if (direction === "out") return [await ops.scan(page({ from_in: nodes })), []];
    if (direction === "in") return [[], await ops.scan(page({ to_in: nodes }))];
    return Promise.all([ops.scan(page({ from_in: nodes })), ops.scan(page({ to_in: nodes }))]);
  }
  const [out, inc] = await Promise.all([
    direction === "in" ? [] : ops.relationsAsOf(store, ns, asOf, { from_in: nodes }, true),
    direction === "out" ? [] : ops.relationsAsOf(store, ns, asOf, { to_in: nodes }, true),
  ]);
  if (ops.explicit(asOf) === null) return [out, inc];
  const others = [...new Set([...out.map((r) => r.to_entity), ...inc.map((r) => r.from_entity)])];
  const alive = new Set((await ops.nodesById(store, ns, L_ENTITY, others)).keys());
  return [out.filter((r) => alive.has(r.to_entity)), inc.filter((r) => alive.has(r.from_entity))];
}

/**
 * Fetch each entity's requested relations; one-sided queries, as OR scans every edge. Each page of entities is read as a few smaller id batches in parallel, which engines that serve one query per session run on separate cores.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param nodes (string[]): the entity ids to expand.
 * @param asOf (AsOf | null): read the relations valid at this time instead of the current ones.
 * @param direction (Direction): read outgoing, incoming or both sides.
 * @return (Map<string, Relation[]>): each entity's adjacent relations.
 */
export async function neighbors(
  store: GraphPrimitives,
  ns: string,
  nodes: string[],
  asOf: ops.AsOf | null = null,
  direction: Direction = "both",
): Promise<Map<string, Relation[]>> {
  const outgoing = new Map<string, Relation[]>(nodes.map((n) => [n, []]));
  const incoming = new Map<string, Relation[]>(nodes.map((n) => [n, []]));
  for (let start = 0; start < nodes.length; start += PAGE) {
    const chunk = nodes.slice(start, start + PAGE);
    const parts: string[][] = [];
    const size = Math.ceil(PAGE / NEIGHBOR_PARTS);
    for (let i = 0; i < chunk.length; i += size) parts.push(chunk.slice(i, i + size));
    for (const [out, inc] of await Promise.all(parts.map((part) => adjacent(store, ns, part, asOf, direction)))) {
      for (const rel of out) outgoing.get(rel.from_entity)?.push(rel);
      for (const rel of inc) {
        if (direction === "in" || rel.from_entity !== rel.to_entity) incoming.get(rel.to_entity)?.push(rel);
      }
    }
  }
  return new Map(nodes.map((n) => [n, [...(outgoing.get(n) ?? []), ...(incoming.get(n) ?? [])]]));
}

/**
 * Find the endpoints of some relations that hold more relations of a type than the schema's max_count allows.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param caps (ReadonlyMap<string, ops.RelationCap>): the schema's max_count limits by relation type.
 * @param relations (readonly Relation[]): the relations whose constrained endpoints are checked.
 * @param asOf (AsOf | null): count the relations valid at this time instead of the current ones.
 * @return (RelationConflict[]): each over-cap endpoint with its relation ids, by endpoint, type, then side.
 */
async function conflictsAt(
  store: GraphPrimitives,
  ns: string,
  caps: ReadonlyMap<string, ops.RelationCap>,
  relations: readonly Relation[],
  asOf: ops.AsOf | null,
): Promise<RelationConflict[]> {
  const slots = new Map<string, [string, "from" | "to", string, number]>();
  for (const r of relations) {
    for (const [[canonical, side, endpoint], limit] of ops.capSlots(caps, r.type, r.from_entity, r.to_entity)) {
      slots.set(JSON.stringify([canonical, side, endpoint]), [canonical, side as "from" | "to", endpoint, limit]);
    }
  }
  if (!slots.size) return [];
  const endpoints = [...new Set([...slots.values()].map(([, , endpoint]) => endpoint))].sort(comparePy);
  const adjacency = await neighbors(store, ns, endpoints, asOf);
  const found: RelationConflict[] = [];
  for (const [canonical, side, endpoint, limit] of slots.values()) {
    const held = (adjacency.get(endpoint) ?? [])
      .filter(
        (r) =>
          caps.get(r.type)?.canonical === canonical && (side === "from" ? r.from_entity : r.to_entity) === endpoint,
      )
      .map((r) => r.id)
      .sort(comparePy);
    if (held.length > limit) found.push({ endpoint, side, type: canonical, relations: held });
  }
  return found.sort(byEndpoint);
}

/**
 * Order conflicts by endpoint, type, then side.
 *
 * @param a (RelationConflict): one conflict.
 * @param b (RelationConflict): the other.
 * @return (number): the comparison.
 */
function byEndpoint(a: RelationConflict, b: RelationConflict): number {
  return comparePy(a.endpoint, b.endpoint) || comparePy(a.type, b.type) || comparePy(a.side, b.side);
}

/**
 * Find the subjects whose key holds more than one value with the same stance among some preferences.
 *
 * @param preferences (readonly Preference[]): the collected preferences, valid at the read's time.
 * @return (RelationConflict[]): each such subject on the from side, typed by stance edge and key, with the ids of the preferences in effect at the same time as one with another value, by subject then type.
 */
function preferenceConflicts(preferences: readonly Preference[]): RelationConflict[] {
  const groups = new Map<string, Preference[]>();
  for (const p of preferences) {
    const key = JSON.stringify([p.subject_entity, `${preferenceEdgeType(p.stance)}:${p.key}`]);
    const held = groups.get(key);
    if (held === undefined) groups.set(key, [p]);
    else held.push(p);
  }
  const before = (x: Preference, y: Preference): boolean =>
    x.invalidated_at === null || epochMicros(ops.effectiveTime(y)) < epochMicros(x.invalidated_at);
  const overlap = (a: Preference, b: Preference): boolean =>
    a.value_entity !== b.value_entity && before(a, b) && before(b, a);
  const found: RelationConflict[] = [];
  for (const [key, held] of groups) {
    const [endpoint, type] = JSON.parse(key) as [string, string];
    const ids = held.filter((p) => held.some((q) => overlap(p, q))).map((p) => p.id);
    if (ids.length) found.push({ endpoint, side: "from", type, relations: ids.sort(comparePy) });
  }
  return found.sort(byEndpoint);
}

/**
 * Load the adjacency of entities within depth - 1 hops of the seeds, one batched query per hop, leaving anything past the limit to lazy traversal.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param seedIds (string[]): entity ids to start from.
 * @param depth (number): the maximum number of hops from a seed.
 * @param limit (number): the most entities to prefetch.
 * @param asOf (AsOf | null): load the relations valid at this time instead of the current ones.
 * @return (Map<string, Relation[]>): each prefetched entity's adjacent relations.
 */
async function prefetch(
  store: GraphPrimitives,
  ns: string,
  seedIds: string[],
  depth: number,
  limit: number,
  asOf: ops.AsOf | null = null,
): Promise<Map<string, Relation[]>> {
  const adjacency = new Map<string, Relation[]>();
  let level = [...new Set(seedIds)];
  const seen = new Set(level);
  for (let hop = 0; hop < depth; hop++) {
    level = level.slice(0, Math.max(0, limit - adjacency.size));
    if (!level.length) break;
    for (const [n, rels] of await neighbors(store, ns, level, asOf)) adjacency.set(n, rels);
    const following: string[] = [];
    for (const node of level) {
      for (const rel of adjacency.get(node) ?? []) {
        const other = otherEnd(rel, node);
        if (!seen.has(other)) {
          seen.add(other);
          following.push(other);
        }
      }
    }
    level = following;
  }
  return adjacency;
}

function within(relations: Iterable<Relation>, nodes: { has(id: string): boolean }): Relation[] {
  return [...relations].filter((r) => nodes.has(r.from_entity) && nodes.has(r.to_entity));
}

const otherEnd = (rel: Relation, node: string): string => (rel.from_entity === node ? rel.to_entity : rel.from_entity);

const distanceIn = (dist: Map<string, number>): ((id: string) => number) => {
  const far = dist.size + 1;
  return (id) => dist.get(id) ?? far;
};

/**
 * Pick the seeds whose whole name or alias the query spells.
 *
 * @param scored ([Entity, number][]): the entities the query matched, with their scores.
 * @param queryTokens (Set<string>): the content tokens from the query.
 * @param short (Set<string>): the query's one-character tokens, which name an entity whose whole name equals one.
 * @return (Set<string>): the ids of the named seeds.
 */
function namedSeeds(scored: [Entity, number][], queryTokens: Set<string>, short: Set<string>): Set<string> {
  const stems = stemSet(queryTokens);
  return new Set(
    scored
      .filter(([e]) => short.has(plain(e.name)) || [e.name, ...e.aliases].some((n) => spells(n, stems, tokens)))
      .map(([e]) => e.id),
  );
}

/**
 * Pick the seeds matched only on their own type, when another seed holds a query word in its name or content.
 *
 * Both are judged by whole words: every query token such a seed holds is a word of its type, and none is a word of its name, aliases, or string properties, camelCase split.
 *
 * @param scored ([Entity, number][]): the entities the query matched, with their scores.
 * @param found (Set<string>): the query tokens the entities were matched on.
 * @return (Set<string>): the ids of those seeds, empty when no other seed holds such a word.
 */
function typeOnlySeeds(scored: [Entity, number][], found: Set<string>): Set<string> {
  const asked = stemSet(found);
  const typed = new Set<string>();
  let other = false;
  for (const [e] of scored) {
    const content = stemSet(tokenList(codeWords(entityText({ ...e, type: "" }))));
    const [folded, doc] = entityDoc(e);
    const own = stemSet(tokenList(e.type));
    if ([...asked].some((t) => content.has(t))) other = true;
    else if (matched(found, folded, stemSet(doc)).every((t) => own.has(stem(t)))) typed.add(e.id);
  }
  return other ? typed : new Set();
}

/**
 * Pick the seeds the query does not name that score below the best, when it names another seed, else those matched only on their type, when another matches on its name or content (see typeOnlySeeds).
 *
 * Embedding seeds are matched by meaning rather than by name, so none of them is weak.
 *
 * @param scored ([Entity, number][]): the entities the query matched, with their scores, best first.
 * @param tier (string): the seeding tier that ran.
 * @param named (Set<string>): the ids of the seeds the query names (see namedSeeds).
 * @param found (Set<string>): the query tokens the entities were matched on.
 * @return (Set<string>): the weak seed ids.
 */
function weakSeeds(scored: [Entity, number][], tier: string, named: Set<string>, found: Set<string>): Set<string> {
  if (tier === "embeddings") return new Set();
  if (!named.size) return typeOnlySeeds(scored, found);
  return new Set(scored.filter(([e, score]) => score < scored[0]![1] && !named.has(e.id)).map(([e]) => e.id));
}

/**
 * Walk the current-relation graph out from the seeds in BFS or DFS order over a per-hop prefetched adjacency cache.
 *
 * A hub is an entity with at least HUB_DEGREE relations. With skipHubs, a hub reached from a seed is kept but not expanded, so the walk never passes through one. An entity's relations whose type the query names are followed first, so maxNodes never cuts them for a hub's other relations. The weak seeds are walked after the others, into the room maxNodes leaves, and what only they reach is placed past depth.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to traverse.
 * @param seedIds (string[]): entity ids to start from, best first.
 * @param strategy (string): "bfs" or "dfs" traversal order.
 * @param depth (number): the maximum number of hops from a seed.
 * @param maxNodes (number): the maximum number of entities to collect.
 * @param prefetchLimit (number): the most entities whose adjacency to load up front; DFS needs more than it keeps.
 * @param asOf (AsOf | null): walk the relations valid at this time instead of the current ones.
 * @param skipHubs (boolean): do not expand hubs other than the seeds.
 * @param detectHubs (boolean): probe the degree of boundary entities whose adjacency was never loaded.
 * @param terms (ReadonlySet<string>): the query's stems.
 * @param weak (ReadonlySet<string>): the seed ids to walk from after the others.
 * @return ([Map<string, number>, Relation[], Set<string>]): visited entity ids with distance, the relations among them, and the visited hubs.
 */
async function traverse(
  store: GraphPrimitives,
  ns: string,
  seedIds: string[],
  strategy: string,
  depth: number,
  maxNodes: number,
  prefetchLimit: number,
  asOf: ops.AsOf | null = null,
  skipHubs = false,
  detectHubs = true,
  terms: ReadonlySet<string> = new Set(),
  weak: ReadonlySet<string> = new Set(),
  follow: ReadonlySet<string> | null = null,
): Promise<[Map<string, number>, Relation[], Set<string>, boolean]> {
  const bfs = strategy === "bfs";
  if (asOf === null && bfs)
    return walkCurrent(store, ns, seedIds, depth, maxNodes, skipHubs, detectHubs, terms, weak, follow);
  const walks = (r: Relation): boolean => follow === null || follow.has(r.type);
  const strong = seedIds.filter((sid) => !weak.has(sid));
  const adjacency = await prefetch(store, ns, strong, depth, prefetchLimit, asOf);
  const dist = new Map<string, number>();
  const relations = new Map<string, Relation>();
  const phases: Array<[number, string[]]> = [
    [0, strong],
    [depth + 1, seedIds.filter((sid) => weak.has(sid))],
  ];
  let cut = false;
  for (const [base, starts] of phases) {
    const start: Array<[string, number]> = starts.map((sid) => [sid, 0]);
    const frontier: Array<[string, number]> = bfs ? start : start.reverse();
    let head = 0;
    const hops = new Map<string, number>();
    while (frontier.length > head && dist.size < maxNodes) {
      const next = bfs ? frontier[head++] : frontier.pop();
      if (next === undefined) break;
      const [node, d] = next;
      if ((hops.get(node) ?? depth + 1) <= d) continue;
      hops.set(node, d);
      dist.set(node, Math.min(base + d, dist.get(node) ?? base + d));
      if (d >= depth) continue;
      if (!adjacency.has(node)) {
        const rest = frontier.slice(head);
        const upcoming = bfs ? rest : rest.reverse();
        const pending = upcoming.filter(([n, nd]) => nd < depth && !adjacency.has(n)).map(([n]) => n);
        const batch = [...new Set([node, ...pending])].slice(0, PAGE);
        for (const [n, rels] of await neighbors(store, ns, batch, asOf)) adjacency.set(n, rels);
      }
      if (skipHubs && d > 0 && (adjacency.get(node)?.length ?? 0) >= HUB_DEGREE) continue;
      let adjacent = (adjacency.get(node) ?? []).filter(walks);
      if (terms.size) {
        const late = (r: Relation): number => (named(r.type, terms) !== bfs ? 1 : 0);
        adjacent = [...adjacent].sort((x, y) => late(x) - late(y));
      }
      for (const rel of adjacent) {
        relations.set(rel.id, rel);
        const other = otherEnd(rel, node);
        if ((hops.get(other) ?? depth + 1) > d + 1) frontier.push([other, d + 1]);
      }
    }
    cut ||= (bfs ? frontier.slice(head) : frontier).some(([n]) => !dist.has(n));
  }
  const missing = [...dist.keys()].filter((n) => !adjacency.has(n));
  for (const node of dist.keys()) {
    for (const rel of adjacency.get(node) ?? []) relations.set(rel.id, rel);
  }
  if (missing.length) {
    for (const rel of await inducedEdges(store, ns, missing, asOf)) relations.set(rel.id, rel);
  }
  const hubs = new Set(
    [...dist.keys()].filter((n) => adjacency.has(n) && (adjacency.get(n)?.length ?? 0) >= HUB_DEGREE),
  );
  if (detectHubs && missing.length) {
    for (const n of await probeHubs(store, ns, missing, relations, asOf)) hubs.add(n);
  }
  return [dist, inWalkOrder(within([...relations.values()].filter(walks), dist), dist, terms), hubs, cut];
}

/**
 * Walk the current relations breadth-first as traverse does, reading only what decides which entities it visits.
 *
 * Once more entities wait than maxNodes has room for, they are the rest of the walk, so none is expanded any more. The relations among the entities it did not expand are then read at once.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to traverse.
 * @param seedIds (string[]): entity ids to start from, best first.
 * @param depth (number): the maximum number of hops from a seed.
 * @param maxNodes (number): the maximum number of entities to collect.
 * @param skipHubs (boolean): do not expand hubs other than the seeds.
 * @param detectHubs (boolean): probe the degree of the visited entities whose relations were not all read.
 * @param terms (ReadonlySet<string>): the query's stems.
 * @param weak (ReadonlySet<string>): the seed ids to walk from after the others.
 * @param follow (ReadonlySet<string> | null): the relation types to walk and keep, or null for every type.
 * @return ([Map<string, number>, Relation[], Set<string>, boolean]): what traverse returns.
 */
async function walkCurrent(
  store: GraphPrimitives,
  ns: string,
  seedIds: string[],
  depth: number,
  maxNodes: number,
  skipHubs: boolean,
  detectHubs: boolean,
  terms: ReadonlySet<string>,
  weak: ReadonlySet<string>,
  follow: ReadonlySet<string> | null,
): Promise<[Map<string, number>, Relation[], Set<string>, boolean]> {
  const walks = (r: Relation): boolean => follow === null || follow.has(r.type);
  const adjacency = new Map<string, Relation[]>();
  const dist = new Map<string, number>();
  const phases: Array<[number, string[]]> = [
    [0, seedIds.filter((sid) => !weak.has(sid))],
    [depth + 1, seedIds.filter((sid) => weak.has(sid))],
  ];
  let cut = false;
  let wave = 1;
  for (const [base, starts] of phases) {
    const frontier: Array<[string, number]> = starts.map((sid) => [sid, 0]);
    const waiting = new Set(starts.filter((sid) => !dist.has(sid)));
    const hops = new Map<string, number>();
    let head = 0;
    while (frontier.length > head && dist.size < maxNodes) {
      const [node, d] = frontier[head++]!;
      if ((hops.get(node) ?? depth + 1) <= d) continue;
      hops.set(node, d);
      dist.set(node, Math.min(base + d, dist.get(node) ?? base + d));
      waiting.delete(node);
      if (d >= depth || dist.size + waiting.size > maxNodes) continue;
      if (!adjacency.has(node)) {
        const pending = frontier.slice(head).filter(([n, nd]) => nd < depth && !adjacency.has(n));
        const batch = [...new Set([node, ...pending.map(([n]) => n)])].slice(0, d === 0 ? PAGE : wave);
        for (const [n, rels] of await neighbors(store, ns, batch)) adjacency.set(n, rels);
        wave = Math.min(wave * 2, PAGE);
      }
      const held = adjacency.get(node) ?? [];
      if (skipHubs && d > 0 && held.length >= HUB_DEGREE) continue;
      const kept = held.filter(walks);
      const steps = terms.size
        ? [...kept.filter((r) => named(r.type, terms)), ...kept.filter((r) => !named(r.type, terms))]
        : kept;
      for (const rel of steps) {
        const other = otherEnd(rel, node);
        if ((hops.get(other) ?? depth + 1) <= d + 1) continue;
        frontier.push([other, d + 1]);
        if (!dist.has(other)) waiting.add(other);
      }
    }
    cut ||= frontier.slice(head).some(([n]) => !dist.has(n));
  }
  const visited = [...dist.keys()];
  const unread = visited.filter((n) => !adjacency.has(n));
  const known = within(
    visited.flatMap((n) => adjacency.get(n) ?? []),
    dist,
  );
  const among = new Map(known.map((r) => [r.id, r]));
  if (unread.length) for (const r of await inducedEdges(store, ns, unread)) among.set(r.id, r);
  const hubs = new Set(visited.filter((n) => (adjacency.get(n)?.length ?? 0) >= HUB_DEGREE));
  if (unread.length && detectHubs) for (const n of await probeHubs(store, ns, unread, among, null)) hubs.add(n);
  return [dist, inWalkOrder([...among.values()].filter(walks), dist, terms), hubs, cut];
}

/**
 * Order relations by the walk alone: entity by entity as visited, whichever way the relations were read.
 *
 * An entity lists those of its relations that no earlier one listed: the ones whose type the query names first, then the outgoing ones, then by id.
 *
 * @param relations (readonly Relation[]): the relations among the visited entities, each once.
 * @param dist (ReadonlyMap<string, number>): the visited entity ids, in the order visited.
 * @param terms (ReadonlySet<string>): the query's stems.
 * @return (Relation[]): the relations in that order.
 */
function inWalkOrder(
  relations: readonly Relation[],
  dist: ReadonlyMap<string, number>,
  terms: ReadonlySet<string>,
): Relation[] {
  const place = new Map([...dist.keys()].map((node, at) => [node, at]));
  const ranked = relations.map((r) => {
    const from = place.get(r.from_entity)!;
    const first = Math.min(from, place.get(r.to_entity)!);
    return { r, rank: [first, named(r.type, terms) ? 0 : 1, from === first ? 0 : 1] as const };
  });
  ranked.sort(
    (a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.rank[2] - b.rank[2] || comparePy(a.r.id, b.r.id),
  );
  return ranked.map(({ r }) => r);
}

/**
 * Yield consecutive slices of a list, each at most size items long.
 *
 * @param items (readonly T[]): the items to slice.
 * @param size (number): the most items per slice.
 * @return (T[][]): the slices, in order.
 */
function waves<T>(items: readonly T[], size = NEIGHBOR_PARTS): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Collect the relations whose endpoints both lie among some entities, pairwise paged reads.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param nodes (string[]): the entity ids to match on both ends.
 * @param asOf (AsOf | null): read the relations valid at this time instead of the current ones.
 * @return (Promise<Relation[]>): the induced relations, deduplicated by id.
 */
async function inducedEdges(
  store: GraphPrimitives,
  ns: string,
  nodes: string[],
  asOf: ops.AsOf | null = null,
): Promise<Relation[]> {
  const found = new Map<string, Relation>();
  for (const src of waves(nodes, PAGE)) {
    for (const dst of waves(nodes, PAGE)) {
      const rows =
        asOf === null
          ? await ops.scan((skip, limit) => ops.listRelations(store, ns, { skip, limit, from_in: src, to_in: dst }))
          : await ops.relationsAsOf(store, ns, asOf, { from_in: src, to_in: dst }, true);
      for (const rel of rows) found.set(rel.id, rel);
    }
  }
  return [...found.values()];
}

/**
 * Mark depth-boundary entities that are hubs without reading every relation they have.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param nodes (string[]): the boundary entity ids whose adjacency was never loaded.
 * @param known (ReadonlyMap<string, Relation>): the relations already collected among the visited entities.
 * @param asOf (AsOf | null): count the relations valid at this time instead of the current ones.
 * @return (Promise<Set<string>>): the boundary entities with at least HUB_DEGREE incident relations.
 */
async function probeHubs(
  store: GraphPrimitives,
  ns: string,
  nodes: string[],
  known: ReadonlyMap<string, Relation>,
  asOf: ops.AsOf | null,
): Promise<Set<string>> {
  const knownDeg = new Map<string, number>();
  for (const rel of known.values()) {
    knownDeg.set(rel.from_entity, (knownDeg.get(rel.from_entity) ?? 0) + 1);
    if (rel.to_entity !== rel.from_entity) {
      knownDeg.set(rel.to_entity, (knownDeg.get(rel.to_entity) ?? 0) + 1);
    }
  }
  const found = new Set(nodes.filter((n) => (knownDeg.get(n) ?? 0) >= HUB_DEGREE));
  const remaining = nodes.filter((n) => !found.has(n));
  if (!remaining.length) return found;
  if (asOf === null && store.relationCounts) {
    const counted = await store.relationCounts(ns, remaining, HUB_DEGREE);
    for (const n of remaining) if (counted.get(n)! >= HUB_DEGREE) found.add(n);
  } else if (asOf === null) {
    for (const n of await probeHubsCurrent(store, ns, remaining)) found.add(n);
  } else if (!asOf.scheduled) {
    for (const n of await probeHubsAsOf(store, ns, remaining, asOf)) found.add(n);
  } else {
    const adjacency = await neighbors(store, ns, remaining, asOf);
    for (const n of remaining) if ((adjacency.get(n)?.length ?? 0) >= HUB_DEGREE) found.add(n);
  }
  return found;
}

/**
 * Probe current outgoing adjacency in HUB_DEGREE-bounded reads to tell which nodes are hubs.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param nodes (string[]): the entity ids to probe.
 * @return (Promise<Set<string>>): the nodes with at least HUB_DEGREE incident current relations.
 */
async function probeHubsCurrent(store: GraphPrimitives, ns: string, nodes: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  const out = new Map<string, Relation[]>(nodes.map((n) => [n, []]));
  for (const chunk of waves(nodes, HUB_DEGREE)) {
    if (chunk.length === 1) {
      out.set(chunk[0]!, await ops.listRelations(store, ns, { from_entity: chunk[0], skip: 0, limit: HUB_DEGREE }));
      continue;
    }
    const page = HUB_DEGREE * chunk.length;
    const rows = await ops.listRelations(store, ns, { skip: 0, limit: page, from_in: chunk });
    const grouped = new Map<string, Relation[]>(chunk.map((n) => [n, []]));
    for (const rel of rows) grouped.get(rel.from_entity)?.push(rel);
    if (rows.length < page) {
      for (const [n, rels] of grouped) out.set(n, rels);
      continue;
    }
    const uncertain: string[] = [];
    for (const n of chunk) {
      const rels = grouped.get(n) ?? [];
      if (rels.length >= HUB_DEGREE) {
        found.add(n);
        out.set(n, rels);
      } else {
        uncertain.push(n);
      }
    }
    for (const wave of waves(uncertain)) {
      const probed = await Promise.all(
        wave.map((n) => ops.listRelations(store, ns, { from_entity: n, skip: 0, limit: HUB_DEGREE })),
      );
      wave.forEach((n, i) => {
        out.set(n, probed[i] ?? []);
      });
    }
  }
  for (const n of nodes) if ((out.get(n)?.length ?? 0) >= HUB_DEGREE) found.add(n);
  for (const n of await probeIncomingCurrent(
    store,
    ns,
    nodes.filter((n) => !found.has(n)),
    out,
  ))
    found.add(n);
  return found;
}

/**
 * The most incoming relations to read for a node, counting its self-loops already seen outgoing once.
 *
 * @param out (readonly Relation[]): the node's outgoing relations, complete up to HUB_DEGREE.
 * @param node (string): the entity id.
 * @return (number): the page limit for its incoming probe, never over HUB_DEGREE.
 */
function incomingLimit(out: readonly Relation[], node: string): number {
  const loops = out.filter((r) => r.to_entity === node).length;
  return Math.max(1, HUB_DEGREE - out.length + loops);
}

/**
 * Count a node's non-self-loop relations in an incoming page.
 *
 * @param node (string): the entity id.
 * @param inc (readonly Relation[]): the incoming relations.
 * @return (number): how many are not self-loops.
 */
function incomingExtra(node: string, inc: readonly Relation[]): number {
  return inc.filter((r) => r.from_entity !== node).length;
}

/**
 * Probe incoming current relations for the nodes the outgoing probe left under the hub bar.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param nodes (string[]): the entity ids still under the bar.
 * @param out (ReadonlyMap<string, Relation[]>): each node's outgoing relations, complete up to HUB_DEGREE.
 * @return (Promise<Set<string>>): the nodes whose incoming side lifts them to HUB_DEGREE distinct incident relations.
 */
async function probeIncomingCurrent(
  store: GraphPrimitives,
  ns: string,
  nodes: string[],
  out: ReadonlyMap<string, Relation[]>,
): Promise<Set<string>> {
  const found = new Set<string>();
  const degree = (n: string, inc: readonly Relation[]) => (out.get(n)?.length ?? 0) + incomingExtra(n, inc);
  for (const chunk of waves(nodes, HUB_DEGREE)) {
    if (chunk.length === 1) {
      const n = chunk[0]!;
      const inc = await ops.listRelations(store, ns, {
        to_entity: n,
        skip: 0,
        limit: incomingLimit(out.get(n) ?? [], n),
      });
      if (degree(n, inc) >= HUB_DEGREE) found.add(n);
      continue;
    }
    const page = HUB_DEGREE * chunk.length;
    const rows = await ops.listRelations(store, ns, { skip: 0, limit: page, to_in: chunk });
    const grouped = new Map<string, Relation[]>(chunk.map((n) => [n, []]));
    for (const rel of rows) grouped.get(rel.to_entity)?.push(rel);
    const uncertain: string[] = [];
    for (const n of chunk) {
      if (degree(n, grouped.get(n) ?? []) >= HUB_DEGREE) found.add(n);
      else if (rows.length === page) uncertain.push(n);
    }
    for (const wave of waves(uncertain)) {
      const probed = await Promise.all(
        wave.map((n) =>
          ops.listRelations(store, ns, { to_entity: n, skip: 0, limit: incomingLimit(out.get(n) ?? [], n) }),
        ),
      );
      wave.forEach((n, i) => {
        if (degree(n, probed[i] ?? []) >= HUB_DEGREE) found.add(n);
      });
    }
  }
  return found;
}

/**
 * Probe the nodes under the hub bar, each in bounded pages of versions valid at asOf.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param nodes (string[]): the entity ids to probe.
 * @param asOf (AsOf): the time the counted versions must be valid at.
 * @return (Promise<Set<string>>): the nodes with at least HUB_DEGREE incident relations valid at asOf.
 */
async function probeHubsAsOf(
  store: GraphPrimitives,
  ns: string,
  nodes: string[],
  asOf: ops.AsOf,
): Promise<Set<string>> {
  const found = new Set<string>();
  for (const wave of waves(nodes)) {
    const flags = await Promise.all(wave.map((n) => degreeAsOf(store, ns, n, asOf)));
    wave.forEach((n, i) => {
      if (flags[i]) found.add(n);
    });
  }
  return found;
}

/**
 * Stream one boundary node's incident relation versions in bounded pages until HUB_DEGREE distinct ids.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param node (string): the entity id to probe.
 * @param asOf (AsOf): the time the counted versions must be valid at.
 * @return (Promise<boolean>): true when the node reaches HUB_DEGREE distinct incident relation ids at asOf.
 */
async function degreeAsOf(store: GraphPrimitives, ns: string, node: string, asOf: ops.AsOf): Promise<boolean> {
  const seen = new Set<string>();
  for (const side of ["from_id", "to_id"] as const) {
    let skip = 0;
    let carry: EdgeRow[] = [];
    for (;;) {
      const raw = await store.matchEdges(ns, {
        from_label: L_ENTITY,
        to_label: L_ENTITY,
        skip,
        limit: HUB_DEGREE,
        [side]: node,
      });
      skip += raw.length;
      let rows = [...carry, ...raw];
      carry = [];
      if (raw.length === HUB_DEGREE && rows.length) {
        const last = rows.at(-1)!.props.id as string;
        let cut = rows.length;
        while (cut > 0 && (rows[cut - 1]!.props.id as string) === last) cut--;
        carry = rows.slice(cut);
        rows = rows.slice(0, cut);
      }
      if (!(await countAsOf(store, ns, side, rows, asOf, seen))) return true;
      if (raw.length < HUB_DEGREE) break;
    }
  }
  return seen.size >= HUB_DEGREE;
}

/**
 * Add one page's relation ids valid at asOf and alive to a degree set, short of HUB_DEGREE.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param side (string): "from_id" or "to_id", the end the node is on.
 * @param rows (readonly EdgeRow[]): the completed edge version rows of one page.
 * @param asOf (AsOf): the time the counted versions must be valid at.
 * @param seen (Set<string>): the distinct relation ids counted so far.
 * @return (Promise<boolean>): false when seen reached HUB_DEGREE ids, true to keep reading.
 */
async function countAsOf(
  store: GraphPrimitives,
  ns: string,
  side: string,
  rows: readonly EdgeRow[],
  asOf: ops.AsOf,
  seen: Set<string>,
): Promise<boolean> {
  const picked = ops.pickAsOf(
    rows.filter((e) => ops.isRelationType(e.type)),
    ops.relationOf,
    asOf,
  );
  if (ops.explicit(asOf) === null) {
    for (const rel of picked) seen.add(rel.id);
    return seen.size < HUB_DEGREE;
  }
  const others = picked.map((r) => (side === "from_id" ? r.to_entity : r.from_entity));
  const alive = others.length
    ? new Set((await ops.nodesById(store, ns, L_ENTITY, [...new Set(others)])).keys())
    : new Set<string>();
  picked.forEach((rel, i) => {
    if (alive.has(others[i]!)) seen.add(rel.id);
  });
  return seen.size < HUB_DEGREE;
}

/**
 * Rank collected entities by personalized PageRank mass teleporting to the scored seeds, edges undirected and weighted by distinct source count.
 *
 * A blocked entity takes mass but passes none on: its mass restarts at the seeds, as from a dead end.
 *
 * @param seeds (Array<[Entity, number]>): seed entities with their scores.
 * @param nodes (Iterable<string>): the entity ids collected by traversal.
 * @param relations (Relation[]): the relations collected by traversal.
 * @param blocked (ReadonlySet<string>): entities the walk may reach but not pass through, such as skipped hubs.
 * @return (Map<string, number>): each entity's rank by mass, 0 for the highest.
 */
export function pprRank(
  seeds: Array<[Entity, number]>,
  nodes: Iterable<string>,
  relations: Relation[],
  blocked: ReadonlySet<string> = new Set(),
): Map<string, number> {
  const nodeSet = new Set(nodes);
  const nodeList = [...nodeSet];
  const total = seeds.reduce((acc, [e, score]) => (nodeSet.has(e.id) ? acc + score : acc), 0);
  if (!nodeList.length || total <= 0) {
    return new Map(nodeList.sort(comparePy).map((n, i) => [n, i]));
  }
  const teleport = new Map<string, number>();
  for (const [e, score] of seeds) if (nodeSet.has(e.id)) teleport.set(e.id, score / total);
  const edges = new Map<string, Map<string, number>>(nodeList.map((n) => [n, new Map()]));
  for (const r of relations) {
    if (nodeSet.has(r.from_entity) && nodeSet.has(r.to_entity) && r.from_entity !== r.to_entity) {
      const weight = Math.max(1, r.source_count);
      const a = edges.get(r.from_entity);
      const b = edges.get(r.to_entity);
      a?.set(r.to_entity, (a.get(r.to_entity) ?? 0) + weight);
      b?.set(r.from_entity, (b.get(r.from_entity) ?? 0) + weight);
    }
  }
  let mass = new Map<string, number>(nodeList.map((n) => [n, teleport.get(n) ?? 0]));
  for (let iteration = 0; iteration < PPR_MAX_ITERATIONS; iteration++) {
    const next = new Map<string, number>(nodeList.map((n) => [n, (1 - PPR_DAMPING) * (teleport.get(n) ?? 0)]));
    for (const [n, m] of mass) {
      const out = blocked.has(n) ? new Map<string, number>() : (edges.get(n) ?? new Map<string, number>());
      if (out.size) {
        let sum = 0;
        for (const w of out.values()) sum += w;
        const norm = (PPR_DAMPING * m) / sum;
        for (const [other, weight] of out) next.set(other, (next.get(other) ?? 0) + norm * weight);
      } else {
        for (const [s, w] of teleport) next.set(s, (next.get(s) ?? 0) + PPR_DAMPING * m * w);
      }
    }
    let delta = 0;
    for (const n of nodeList) delta += Math.abs((next.get(n) ?? 0) - (mass.get(n) ?? 0));
    mass = next;
    if (delta < PPR_TOLERANCE) break;
  }
  const massOf = (n: string): number => mass.get(n) ?? 0;
  const ranked = nodeList.sort((a, b) => massOf(b) - massOf(a) || comparePy(a, b));
  return new Map(ranked.map((n, i) => [n, i]));
}

/**
 * Read the entities not loaded yet into known, a batch of ids per query; a deleted one stays absent.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace.
 * @param known (Map<string, Entity>): the entities loaded so far, by id, updated in place.
 * @param eids (Iterable<string>): the entity ids needed.
 */
export async function load(
  store: GraphPrimitives,
  ns: string,
  known: Map<string, Entity>,
  eids: Iterable<string>,
): Promise<void> {
  const missing = [...new Set(eids)].filter((eid) => !known.has(eid));
  for (const [eid, props] of await ops.nodesById(store, ns, L_ENTITY, missing)) known.set(eid, decodeEntity(props));
}

/**
 * Return the entity ids a decision names: actor, outcome, alternatives, and step endpoints.
 *
 * @param d (DecisionTrace): the decision trace.
 * @return (string[]): the named entity ids.
 */
const decisionRefs = (d: DecisionTrace): string[] =>
  [
    d.actor_entity,
    d.outcome_entity,
    ...d.alternative_entities,
    ...d.steps.flatMap((step) => [step.from_entity, step.to_entity]),
  ].filter((r): r is string => Boolean(r));

/**
 * Rank a decision by its nearest named entity.
 *
 * @param d (DecisionTrace): the decision trace.
 * @param dist (Map<string, number>): entity id to closeness rank to the query, lower first.
 * @return (number): the lowest rank among the entities it names, or one past the last rank when none was reached.
 */
const nearest = (d: DecisionTrace, dist: Map<string, number>): number =>
  Math.min(dist.size + 1, ...decisionRefs(d).map(distanceIn(dist)));

async function collectDecisions(
  store: GraphPrimitives,
  ns: string,
  relationIds: Set<string>,
  dist: Map<string, number>,
  asOf: ops.AsOf | null = null,
): Promise<[DecisionTrace[], Set<string>]> {
  if (!relationIds.size && !dist.size) return [[], new Set()];
  const [stepped, named] = await Promise.all([
    ops.tracesTouchingRelations(store, ns, [...relationIds].sort(comparePy)),
    ops.tracesNamingEntities(store, ns, [...dist.keys()].sort(comparePy)),
  ]);
  const found = await ops.getTraces(store, ns, [...new Set([...stepped.keys(), ...named])].sort(comparePy));
  const reversed = (t: DecisionTrace): number => (t.status === "reversed" ? 1 : 0);
  const traces = tracesAt(found, asOf).sort(
    (a, b) => nearest(a, dist) - nearest(b, dist) || reversed(a) - reversed(b) || comparePy(a.id, b.id),
  );
  return [traces, new Set(stepped.keys())];
}

/**
 * Keep the decisions effective by a time and written by its known time, each with the status it had then.
 *
 * @param traces (DecisionTrace[]): the decisions as stored now.
 * @param asOf (AsOf | null): the time of the read, or null for now.
 * @return (DecisionTrace[]): the decisions kept, in order.
 */
function tracesAt(traces: DecisionTrace[], asOf: ops.AsOf | null): DecisionTrace[] {
  if (asOf === null) return traces;
  return traces
    .filter(
      (t) => epochMicros(ops.effectiveTime(t)) <= epochMicros(asOf.valid) && ops.knownBy(t.created_at, asOf.known),
    )
    .map((t) => ops.traceAsOf(t, asOf));
}

/**
 * Read every decision of a namespace as it stood at a time (see tracesAt).
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param asOf (AsOf | null): the time of the read, or null for now.
 * @return (DecisionTrace[]): the decisions, by id.
 */
async function decisionsAt(store: GraphPrimitives, ns: string, asOf: ops.AsOf | null): Promise<DecisionTrace[]> {
  const rows: Props[] = [];
  for await (const page of ops.scanNodes(store, ns, L_TRACE)) rows.push(...page);
  return tracesAt(await ops.decodeTraces(store, ns, rows), asOf);
}

/**
 * Join the words of a decision: its title, summary, and rationale.
 *
 * @param d (DecisionTrace): the decision.
 * @return (string): the text.
 */
function decisionText(d: DecisionTrace): string {
  return [d.title, d.summary, d.rationale].filter((part) => part).join(" ");
}

/**
 * Add seeds from the preferences whose key, or the decisions whose title, summary, or rationale, holds a query stem.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param queryTokens (Set<string>): the content tokens from the query.
 * @param scored ([Entity, number][]): the entity seeds, best first.
 * @param k (number): the maximum number of seeds.
 * @param asOf (AsOf | null): the time of the read, a default read's scheduled time included, or null for now.
 * @param asked (AsOf | null): the time the caller asked for, or null for a default read.
 * @param valid (Preference[] | null): the preference versions valid at asked, or null for a default read.
 * @return ([[Entity, number][], DecisionTrace[]]): the entity seeds, then up to k in all of the subjects and values of those preferences and the actors, outcomes, and alternatives of those decisions, scored by the query stems their record holds, most first, then by record id; and those decisions, in that order. A stem that more than k records hold is too common to pick records and is not counted while another stem matches a record, and only the first k less the entity seeds records are used.
 */
async function recordSeeds(
  store: GraphPrimitives,
  ns: string,
  queryTokens: Set<string>,
  scored: [Entity, number][],
  k: number,
  asOf: ops.AsOf | null,
  asked: ops.AsOf | null,
  valid: Preference[] | null,
): Promise<[[Entity, number][], DecisionTrace[]]> {
  const terms = stemSet(queryTokens);
  if (!terms.size || scored.length >= k) return [scored, []];
  const holds = (text: string): Set<string> => new Set([...stemSet(tokens(text))].filter((t) => terms.has(t)));
  const prefs = valid ?? (await ops.preferencesAsOf(store, ns, asOf));
  const held: [Set<string>, string, string[], DecisionTrace | null][] = prefs.map((p) => [
    holds(p.key),
    p.id,
    [p.subject_entity, p.value_entity],
    null,
  ]);
  for (const d of await decisionsAt(store, ns, asOf)) held.push([holds(decisionText(d)), d.id, decisionRefs(d), d]);
  let common = new Set([...terms].filter((t) => held.filter(([h]) => h.has(t)).length > k));
  if (!held.some(([h]) => [...h].some((t) => !common.has(t)))) common = new Set();
  const records = held
    .map(([h, id, refs, d]): [number, string, string[], DecisionTrace | null] => [
      [...h].filter((t) => !common.has(t)).length,
      id,
      refs,
      d,
    ])
    .filter(([hits]) => hits)
    .sort((a, b) => b[0] - a[0] || comparePy(a[1], b[1]))
    .slice(0, k - scored.length);
  const have = new Set(scored.map(([e]) => e.id));
  const ranked = new Map<string, number>();
  for (const [hits, , refs] of records) {
    for (const eid of refs) if (!have.has(eid) && !ranked.has(eid)) ranked.set(eid, hits);
  }
  const known = new Map<string, Entity>();
  await load(store, ns, known, ranked.keys());
  let found = [...ranked.keys()].flatMap((eid) => known.get(eid) ?? []);
  if (asked !== null) {
    const visible = await visibleAt(store, ns, found, asked, valid ?? []);
    found = found.filter((e) => visible.has(e.id));
  }
  const matched = records.flatMap(([, , , d]) => (d === null ? [] : [d]));
  return [
    [...scored, ...found.slice(0, k - scored.length).map((e): [Entity, number] => [e, ranked.get(e.id)!])],
    matched,
  ];
}

/**
 * Pick the relation types a query names, by the type, a schema alias, or a schema synonym.
 *
 * @param stored (Iterable<string>): the stored relation types.
 * @param schema (ParsedSchema | null): the active schema.
 * @param query (string): the query text; a synonym of several words must stand in it side by side.
 * @param stems (Set<string>): the query's stems.
 * @param synonyms (boolean): also match the schema's synonyms.
 * @param partial (boolean): when the query spells no type, take those whose name holds every query stem.
 * @return ([string[], Set<string>]): the matching types, sorted, and the stems of the names that matched. A name of a type with no stored relation gives neither.
 */
function queriedTypes(
  stored: Iterable<string>,
  schema: ParsedSchema | null,
  query: string,
  stems: Set<string>,
  synonyms: boolean,
  partial: boolean,
): [string[], Set<string>] {
  const forms = [...new Set(stored)]
    .sort(comparePy)
    .map((type): [string, string[]] => [type, [...relationTypeForms(type, schema)]]);
  const held = new Set(forms.flatMap(([, names]) => names));
  const named = new Set<string>();
  const words = new Set<string>();
  if (synonyms) {
    const phrases = relationPhrases(schema, phrase);
    const said = [phrase(query)];
    for (const [form, terms] of schemaForms(schema).relation) {
      if (!spells(form, stems, tokens) || !says(form, phrases, said)) continue;
      const names = terms.flatMap(([term]) => [...relationTypeForms(term, schema)]).filter((n) => held.has(n));
      if (!names.length) continue;
      for (const name of names) named.add(name);
      for (const word of stemSet(tokens(form))) words.add(word);
    }
  }
  const spelled = new Set([...held].filter((n) => spells(n, stems, tokens)));
  const found = forms.filter(([, names]) => names.some((n) => named.has(n) || spelled.has(n)));
  if (found.length || !partial) {
    for (const name of spelled) for (const word of stemSet(tokens(name))) words.add(word);
    return [found.map(([type]) => type), words];
  }
  const holds = (name: string): boolean => {
    const words = stemSet(tokens(name));
    return [...stems].every((s) => words.has(s));
  };
  return [forms.filter(([, names]) => names.some(holds)).map(([type]) => type), stems];
}

/**
 * List the relation types a read may find, kept on the graph until the namespace's write token changes.
 *
 * @param graph (GraphAccess): the open graph.
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param asked (AsOf | null): the time the caller asked for, or null for a default read.
 * @return (Iterable<string> | null): the current types, or with asked the types of every relation version, or null for a namespace with no index.
 */
async function storedRelationTypes(
  graph: GraphAccess,
  store: GraphPrimitives,
  ns: string,
  asked: ops.AsOf | null,
): Promise<Iterable<string> | null> {
  if (asked === null) {
    const index = await answerIndex(graph, store, ns);
    return index === null ? null : (await index[1]()).relation_types;
  }
  if ((await seedIndex(store, ns, graph.seedIndex)) === null) return null;
  const token = graph.seedIndex.get(ns)![0];
  let held = graph.relationTypes.get(ns);
  if (held === undefined || held[0] !== token) {
    held = [token, await ops.relationTypesEver(store, ns)];
    graph.relationTypes.set(ns, held);
  }
  return held[1];
}

/**
 * Seed the entities at both ends of the relations whose type the query names.
 *
 * A store that reads seed candidates and a namespace with no seed index give no seeds, since listing their relation types would read every relation. Nor does a query whose other words match a seed: `who owns payments` asks about the payments entity, not about every OWNS relation. When its other words match nothing, the query gives seeds only if it writes a type it names as stored, as `What WORKS_AT relationships are recorded?` does. A type with no relation at the time of the read is ignored.
 *
 * @param graph (GraphAccess): the open graph.
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param query (string): the query text.
 * @param queryTokens (Set<string>): the content tokens from the query.
 * @param scored ([Entity, number][]): the other seeds; with none, a type matches on part of its name too.
 * @param k (number): the maximum number of seeds, the others included.
 * @param synonyms (boolean): also match the schema's synonyms.
 * @param asOf (AsOf | null): the time of the read, a default read's scheduled time included, or null for now.
 * @param asked (AsOf | null): the time the caller asked for, or null for a default read.
 * @param valid (Preference[] | null): the preference versions valid at asked, or null for a default read.
 * @param follow (ReadonlySet<string> | null): the relation types the walk keeps, the only ones that seed, or null for all.
 * @return ([Entity, number][]): up to RELATION_SEEDS more seeds at score 1, taking one relation of each type in turn, in id order.
 */
async function relationSeeds(
  graph: GraphAccess,
  store: GraphPrimitives,
  ns: string,
  query: string,
  queryTokens: Set<string>,
  scored: [Entity, number][],
  k: number,
  synonyms: boolean,
  asOf: ops.AsOf | null,
  asked: ops.AsOf | null,
  valid: Preference[] | null,
  follow: ReadonlySet<string> | null = null,
): Promise<[Entity, number][]> {
  const stems = stemSet(queryTokens);
  const room = Math.min(RELATION_SEEDS, k - scored.length);
  if (!stems.size || room <= 0 || store.seedCandidates !== undefined) return [];
  const stored = await storedRelationTypes(graph, store, ns, asked);
  if (stored === null) return [];
  const docs = scored.map(([entity]) => entityDoc(entity));
  const written = new Set(query.match(WRITTEN_TYPE) ?? []);
  const read = new Map<string, Relation[]>();
  let types: string[];
  while (true) {
    const live = [...stored].filter((t) => read.get(t)?.length !== 0);
    const [found, words] = queriedTypes(live, graph.schema, query, stems, synonyms, !scored.length);
    const named = found.filter((t) => follow === null || follow.has(t));
    const others = new Set([...queryTokens].filter((t) => !words.has(stem(t)) && !RELATION_ASKING.has(t)));
    if (
      others.size &&
      (!named.some((t) => written.has(t)) || docs.some(([folded, doc]) => matched(others, folded, stemSet(doc)).length))
    )
      return [];
    types = named.slice(0, RELATION_SEEDS);
    const unread = types.filter((t) => !read.has(t));
    if (!unread.length) break;
    for (const type of unread) {
      read.set(type, await ops.listRelations(store, ns, { type, skip: 0, limit: RELATION_SEEDS, at: asOf }));
    }
  }
  const listed = types.map((t) => read.get(t)!);
  const have = new Set(scored.map(([e]) => e.id));
  const ids = new Set<string>();
  for (let i = 0; i < RELATION_SEEDS; i++) {
    for (const rel of listed.flatMap((rels) => rels[i] ?? [])) {
      for (const eid of [rel.from_entity, rel.to_entity]) if (!have.has(eid)) ids.add(eid);
    }
  }
  const known = new Map<string, Entity>();
  await load(store, ns, known, ids);
  let found = [...ids].flatMap((eid) => known.get(eid) ?? []);
  if (asked !== null) {
    const visible = await visibleAt(store, ns, found, asked, valid ?? []);
    found = found.filter((e) => visible.has(e.id));
  }
  return found.slice(0, room).map((e): [Entity, number] => [e, 1.0]);
}

/**
 * Keep the decisions whose every named entity is visible at a time the caller asked for.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param known (Map<string, Entity>): the entities loaded so far, by id, updated in place.
 * @param decisions (DecisionTrace[]): the decisions.
 * @param asked (AsOf): the time the caller asked for.
 * @param valid (Preference[]): the preference versions valid then.
 * @return (DecisionTrace[]): the decisions kept, in order.
 */
async function visibleDecisions(
  store: GraphPrimitives,
  ns: string,
  known: Map<string, Entity>,
  decisions: DecisionTrace[],
  asked: ops.AsOf,
  valid: Preference[],
): Promise<DecisionTrace[]> {
  const refs = [...new Set(decisions.flatMap(decisionRefs))].sort(comparePy);
  await load(store, ns, known, refs);
  const visible = await visibleAt(
    store,
    ns,
    refs.flatMap((eid) => known.get(eid) ?? []),
    asked,
    valid,
  );
  return decisions.filter((d) => decisionRefs(d).every((r) => visible.has(r)));
}

/**
 * List the entities visible at a point in time, reading the preferences only when one was stored later.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param entities (Entity[]): the entities to judge.
 * @param asOf (AsOf): the valid time, and the time the graph knew it by.
 * @return (Set<string>): the ids of the visible entities.
 */
async function visibleIds(
  store: GraphPrimitives,
  ns: string,
  entities: Entity[],
  asOf: ops.AsOf,
): Promise<Set<string>> {
  const late = entities.some(
    (e) => epochMicros(e.created_at) > epochMicros(asOf.valid) || !ops.knownBy(e.created_at, asOf.known),
  );
  return visibleAt(store, ns, entities, asOf, late ? await ops.preferencesAsOf(store, ns, asOf) : []);
}

/**
 * Return an entity as it stood at a point in time, by the rules retrieve reads entities with.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param entity (Entity): the entity as stored now.
 * @param asOf (AsOf): the valid time, and the time the graph knew it by.
 * @return (Entity | null): the entity with the properties it held then, or null when it was not visible then.
 */
export async function entityAt(
  store: GraphPrimitives,
  ns: string,
  entity: Entity,
  asOf: ops.AsOf,
): Promise<Entity | null> {
  if (!(await visibleIds(store, ns, [entity], asOf)).has(entity.id)) return null;
  const [held] = await ops.entitiesAsOf(store, ns, [entity], asOf);
  return held!;
}

/**
 * Return a decision trace when retrieve would show it at a point in time.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param trace (DecisionTrace): the trace.
 * @param asOf (AsOf): the valid time, and the time the graph knew it by.
 * @return (DecisionTrace | null): the trace with the status it had then, or null when it took effect later or names
 *   an entity not visible then.
 */
export async function decisionAt(
  store: GraphPrimitives,
  ns: string,
  trace: DecisionTrace,
  asOf: ops.AsOf,
): Promise<DecisionTrace | null> {
  if (epochMicros(ops.effectiveTime(trace)) > epochMicros(asOf.valid) || !ops.knownBy(trace.created_at, asOf.known)) {
    return null;
  }
  const known = new Map<string, Entity>();
  await load(store, ns, known, decisionRefs(trace));
  const visible = await visibleIds(store, ns, [...known.values()], asOf);
  return decisionRefs(trace).every((r) => visible.has(r)) ? ops.traceAsOf(trace, asOf) : null;
}

/**
 * Report whether a source version can supply passages: it exists, took effect by asOf, and was not replaced by a newer version of its source by then. With asOf.known, a version or replacement written later does not count.
 *
 * @param version (Props | undefined): the stored source version, or undefined when it is gone.
 * @param asOf (AsOf | null): the point in time read, or null for now.
 * @return (boolean): true when its chunks may be quoted.
 */
function quotable(version: Props | undefined, asOf: ops.AsOf | null): boolean {
  if (version === undefined) return false;
  if (
    asOf !== null &&
    (epochMicros(fromIso(version.event_time ?? version.created_at)!) > epochMicros(asOf.valid) ||
      !ops.knownBy(fromIso(version.created_at), asOf.known))
  ) {
    return false;
  }
  if (asOf === null) return version.replaced_at == null;
  const valid = epochMicros(asOf.valid);
  return !loadsStored<Array<Record<string, string | null>>>(version, "replacements_json", [], "array").some(
    (r) =>
      epochMicros(fromIso(r.at)!) <= valid &&
      ops.knownBy(fromIso(r.known_at), asOf.known) &&
      (!r.until || !ops.knownBy(fromIso(r.until), asOf.known) || epochMicros(fromIso(r.valid_until)!) > valid),
  );
}

/**
 * Read the stripped, non-empty chunk texts of source versions in chunk order, a batch per query.
 *
 * @param store (GraphPrimitives): the graph store.
 * @param ns (string): the namespace.
 * @param versions (string[]): the source version ids.
 * @param read (Map<string, Props> | null): filled with each chunk read, by id.
 * @return (Map<string, Array<[string, string, string]>>): each source version's chunk sections, texts, and chunk ids, in chunk order.
 */
async function chunkTexts(
  store: GraphPrimitives,
  ns: string,
  versions: string[],
  read: Map<string, Props> | null = null,
): Promise<Map<string, Array<[string, string, string]>>> {
  const edges = await ops.edgesAt(
    store,
    ns,
    { from_label: L_SOURCE_VERSION, to_label: L_CHUNK, type: R_HAS_CHUNK },
    "from_in",
    versions,
  );
  const chunks = await ops.nodesById(
    store,
    ns,
    L_CHUNK,
    edges.map((edge) => edge.to_id),
  );
  const ordered = new Map<string, Array<[number, string, string, string]>>(versions.map((sv) => [sv, []]));
  for (const edge of edges) {
    const chunk = chunks.get(edge.to_id)!;
    const text = typeof chunk.text === "string" ? pyStrip(chunk.text) : "";
    const section = typeof chunk.section === "string" ? chunk.section : "";
    read?.set(edge.to_id, chunk);
    if (text) ordered.get(edge.from_id)!.push([Math.trunc(Number(chunk.index)), section, text, edge.to_id]);
  }
  const triples = (found: Array<[number, string, string, string]>) =>
    found.sort((a, b) => a[0] - b[0]).map(([, ...p]) => p);
  return new Map(versions.map((sv) => [sv, triples(ordered.get(sv)!)]));
}

/**
 * Read the query's words from the store's index of current passages, when it keeps one.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param terms (Set<string>): the query stems.
 * @param asOf (ops.AsOf | null): the point in time read, which only a scan can serve, or null for now.
 * @return (PassageIndex | null): the current chunks and the query stems each holds, or null to scan the passages.
 */
async function passageIndex(
  store: GraphPrimitives,
  ns: string,
  terms: Set<string>,
  asOf: ops.AsOf | null,
): Promise<PassageIndex | null> {
  if (store.passageIndex == null || asOf !== null) return null;
  return store.passageIndex(ns, [...terms].sort(comparePy));
}

/** The quotable passages of a store that keeps no word index, read and counted for one retrieve. */
export class PassageScan implements PassageSource {
  private readonly nos = new Map<string, number>();
  private readonly docs = new Map<number, PassageDoc>();
  private readonly orders = new Map<number, Uint32Array>();

  constructor(
    private readonly store: GraphPrimitives,
    private readonly ns: string,
    private readonly asOf: ops.AsOf | null,
    private readonly sources: ReadonlySet<string> | null,
  ) {}

  /**
   * Read every quotable chunk, or those of the wanted sources, a page of versions at a time.
   *
   * @return (AsyncGenerator<[string, string, string, string]>): each chunk's source version id, section, text, and id.
   */
  private async *read(): AsyncGenerator<[string, string, string, string]> {
    for await (const versions of this.pages()) {
      for (const [version, chunks] of await chunkTexts(this.store, this.ns, versions)) {
        for (const chunk of chunks) yield [version, ...chunk];
      }
    }
  }

  /**
   * List the source versions to read, a page at a time.
   *
   * @return (AsyncGenerator<string[]>): each page of source version ids.
   */
  private async *pages(): AsyncGenerator<string[]> {
    const wanted = (v: Props): boolean => this.sources === null || this.sources.has(v.source_id as string);
    for await (const page of ops.scanNodes(this.store, this.ns, L_SOURCE_VERSION)) {
      yield page.filter((v) => quotable(v, this.asOf) && wanted(v)).map((v) => v.id as string);
    }
  }

  /**
   * Read the chunks and where some word stems stand in them, as a store's word index does. The words of at most PASSAGE_CACHE chunks are kept for passageHolders, which reads a larger corpus again.
   *
   * @param _ns (string): the namespace, the one this scan is for.
   * @param words (readonly string[]): the word stems.
   * @return (Promise<PassageIndex>): the chunks and the counts.
   */
  async passageIndex(_ns: string, words: readonly string[]): Promise<PassageIndex> {
    const wanted = new Set(words);
    const lone = loneTerms(words);
    const rows = new PassageRows();
    const held: PassageStems = new Map();
    for await (const [version, section, text, id] of this.read()) {
      const no = rows.size;
      const doc = loneDoc(lone, section, text);
      const [identity, quotedAs, body] = passageDigests(section, text) as [string, string, string];
      this.nos.set(id, no);
      rows.set(no, { no, id, version, identity, quoted: quotedAs, body, length: doc[0] });
      if (rows.size <= PASSAGE_CACHE) this.docs.set(no, doc);
      else this.docs.clear();
      let first = 0;
      for (const [word, n] of doc[1]) {
        if (wanted.has(word)) {
          if (!held.has(word)) held.set(word, new Map());
          held.get(word)!.set(no, [first, n]);
          this.orders.set(no, doc[2]);
        }
        first += 1;
      }
    }
    return [rows, held];
  }

  async passageOrders(chunks: readonly number[]): Promise<Map<number, Uint32Array>> {
    return new Map(chunks.map((no) => [no, this.orders.get(no)!]));
  }

  async passageHolders(_ns: string, names: readonly string[][], _most: number): Promise<Array<Set<number>>> {
    const holding = new Map(names.flat().map((word) => [word, new Set<number>()]));
    const add = (no: number, counts: Map<string, number>): void => {
      for (const [word, nos] of holding) if (counts.has(word)) nos.add(no);
    };
    if (this.docs.size || !this.nos.size) for (const [no, [, counts]] of this.docs) add(no, counts);
    else {
      for await (const [, section, text, id] of this.read()) {
        const no = this.nos.get(id);
        if (no !== undefined) add(no, passageDoc(section, text)[1]);
      }
    }
    return names.map(([first, ...others]) => {
      const rest = others.map((word) => holding.get(word)!);
      return new Set([...holding.get(first!)!].filter((no) => rest.every((nos) => nos.has(no))));
    });
  }
}

/**
 * Look passages up, and once more when a newer release removes the word index of the file in the middle.
 *
 * @param look (() => Promise<T>): the whole lookup, whose second run finds no index and reads in full.
 * @return (Promise<T>): what it found.
 */
async function lookAgain<T>(look: () => Promise<T>): Promise<T> {
  try {
    return await look();
  } catch (exc) {
    if (!errorMessage(exc).includes("no such table: passage_")) throw exc;
  }
  return look();
}

/**
 * Read the quotable passages and the query stems they hold, from the store's index or by reading every chunk.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param terms (Set<string>): the query stems.
 * @param asOf (ops.AsOf | null): the point in time read, or null for now.
 * @param sources (ReadonlySet<string> | null): read just the versions of these sources, or null for all.
 * @return ([PassageSource, PassageIndex]): where to read more words, and the index for the query stems.
 */
async function passageSource(
  store: GraphPrimitives,
  ns: string,
  terms: Set<string>,
  asOf: ops.AsOf | null,
  sources: ReadonlySet<string> | null,
): Promise<[PassageSource, PassageIndex]> {
  const index = sources === null && !loneTerms(terms).length ? await passageIndex(store, ns, terms, asOf) : null;
  if (index !== null) return [store as PassageSource, index];
  const scan = new PassageScan(store, ns, asOf, sources);
  return [scan, await scan.passageIndex(ns, [...terms])];
}

/**
 * List the query stems a chunk holds.
 *
 * @param held (PassageStems): where each query stem stands, from a passage index.
 * @param no (number): the chunk number.
 * @return (Map<string, [number, number]>): each stem's place and count, in first-occurrence order.
 */
function wordsIn(held: PassageStems, no: number): Map<string, [number, number]> {
  const found: Array<[string, [number, number]]> = [];
  for (const [word, chunks] of held) if (chunks.has(no)) found.push([word, chunks.get(no)!]);
  return new Map(found.sort((a, b) => a[1][0] - b[1][0]));
}

/**
 * Measure the passages of an index, once for each read of its rows.
 *
 * @param rows (PassageRows): the chunks by number.
 * @param same ((row: PassageRow) => string): the digest that chunks counted once in the corpus share, always the same one for the same rows.
 * @return (PassageCorpus): the measures.
 */
function passageCorpus(rows: PassageRows, same: (row: PassageRow) => string): PassageCorpus {
  if (rows.corpus) return rows.corpus;
  const lengths = new Map<string, number>();
  const texts = new Map<string, number[]>();
  const repeats = new Set<number>();
  for (const [no, row] of rows) {
    const group = texts.get(row.body);
    if (group) group.push(no);
    else texts.set(row.body, [no]);
    if (lengths.has(same(row))) repeats.add(no);
    lengths.set(same(row), row.length);
  }
  let total = 0;
  for (const length of lengths.values()) total += length;
  const twins = new Map<number, number[]>();
  for (const group of texts.values()) if (group.length > 1) for (const no of group) twins.set(no, group);
  rows.corpus = { n: lengths.size, total, repeats, twins };
  return rows.corpus;
}

/**
 * List the groups of chunks with the same text that some chunks belong to, each group once.
 *
 * @param nos (Iterable<number>): the chunk numbers.
 * @param twins (Map<number, number[]>): the chunks that share their text, from passageCorpus.
 * @return (Set<number[]>): the groups, a chunk whose text no other has in one of its own.
 */
function twinGroups(nos: Iterable<number>, twins: Map<number, number[]>): Set<number[]> {
  return new Set(Array.from(new Set(nos), (no) => twins.get(no) ?? [no]));
}

/**
 * Drop the chunks that cannot be among the best k, by their BM25 score and the most a phrase bonus can add to it.
 *
 * @param index (PassageIndex): the chunks and where each query stem stands.
 * @param idf (Map<string, number>): each query stem's weight.
 * @param avgdl (number): the average length.
 * @param twins (Map<number, number[]>): the chunks that share their text, which rank as one, from passageCorpus.
 * @param pairs (Array<[string, string]>): the query's adjacent stem pairs, whose bonus only a chunk with both earns.
 * @param k (number): how many distinct texts the caller keeps.
 * @return (Iterable<number>): the chunks to score exactly, a chunk's twins with it.
 */
function contenders(
  [rows, held]: PassageIndex,
  idf: Map<string, number>,
  avgdl: number,
  twins: Map<number, number[]>,
  pairs: Array<[string, string]>,
  k: number,
): Iterable<number> {
  const [k1, b] = PASSAGE_BM25;
  const [base, slope] = [k1 * (1 - b), (k1 * b) / avgdl];
  const rough = new Map<number, number>();
  for (const [word, chunks] of held) {
    const weight = idf.get(word)! * (k1 + 1);
    for (const [no, [, n]] of chunks) {
      rough.set(no, (rough.get(no) ?? 0) + (weight * n) / (n + base + slope * rows.get(no)!.length));
    }
  }
  const alone = Float64Array.from([...rough].filter(([no]) => !twins.has(no)).map(([, score]) => score)).sort();
  if (alone.length < k) return rough.keys();
  const floor = alone[alone.length - k]! - ROUGH_ERROR;
  for (const [one, other] of pairs) {
    const [first, second] = [held.get(one), held.get(other)];
    if (!first || !second) continue;
    const bonus = (idf.get(one)! + idf.get(other)!) / 2;
    for (const no of first.keys()) if (second.has(no)) rough.set(no, rough.get(no)! + bonus);
  }
  const kept = new Set<number>();
  for (const [no, score] of rough) if (score >= floor) kept.add(no);
  for (const group of twinGroups([...kept], twins)) for (const no of group) if (rough.has(no)) kept.add(no);
  return kept;
}

type IndexScores = [scores: Map<number, number>, idf: Map<string, number>, avgdl: number];

/**
 * Score some chunks of a passage index in full, as passageScore scores their text.
 *
 * @param source (PassageSource): what the index was read from.
 * @param index (PassageIndex): the chunks and the query stems each holds.
 * @param terms (Set<string>): the query stems.
 * @param pairs (Array<[string, string]>): the query's adjacent stem pairs, from queryPairs.
 * @param idf (Map<string, number>): each query stem's weight.
 * @param avgdl (number): the average length.
 * @param wanted (Iterable<number>): the chunk numbers.
 * @param parts (Map<number, ScoreParts> | null): filled with the BM25 and phrase parts of each score, by chunk number.
 * @return (Promise<Map<number, number>>): the scores, by chunk number, of those that hold a query stem.
 */
async function scoreRows(
  source: Pick<PassageSource, "passageOrders">,
  [rows, held]: PassageIndex,
  terms: Set<string>,
  pairs: Array<[string, string]>,
  idf: Map<string, number>,
  avgdl: number,
  wanted: Iterable<number>,
  parts: Map<number, ScoreParts> | null = null,
): Promise<Map<number, number>> {
  const chosen = new Set(wanted);
  const places = new Map<number, Array<[string, [number, number]]>>();
  for (const [word, chunks] of held) {
    const [fewer, more] = chunks.size < chosen.size ? [chunks, chosen] : [chosen, chunks];
    for (const no of fewer.keys()) {
      if (!more.has(no)) continue;
      if (!places.has(no)) places.set(no, []);
      places.get(no)!.push([word, chunks.get(no)!]);
    }
  }
  const counted = new Map(Array.from(places, ([no, found]) => [no, new Map(found.sort((a, b) => a[1][0] - b[1][0]))]));
  const paired = [...counted].filter(([, found]) => pairs.some(([a, b]) => found.has(a) && found.has(b)));
  const orders = paired.length ? await source.passageOrders(paired.map(([no]) => no)) : new Map<number, Uint32Array>();
  const scores = new Map<number, number>();
  for (const [no, found] of counted) {
    const counts = new Map(Array.from(found, ([word, [, count]]) => [word, count]));
    const score = bm25Counts(terms, idf, [rows.get(no)!.length, counts], avgdl, PASSAGE_BM25);
    const order = orders.get(no);
    let bonus = 0;
    let next = false;
    for (const [a, b] of order ? pairs : []) {
      if (!counts.has(a) || !counts.has(b) || !follows(order!, found.get(a)![0], found.get(b)![0])) continue;
      bonus += ((idf.get(a) ?? 0) + (idf.get(b) ?? 0)) / 2;
      next = true;
    }
    scores.set(no, next ? roundScore(score + bonus) : score);
    parts?.set(no, { words: score, substring: 0, phrase: bonus, link: 0, embedding: null, rerank: null });
  }
  return scores;
}

/**
 * Score the chunks of a passage index that hold a query stem, as passageScore scores their text.
 *
 * @param source (PassageSource): what the index was read from.
 * @param index (PassageIndex): the chunks that make up the corpus and the query stems each holds.
 * @param terms (Set<string>): the query stems.
 * @param pairs (Array<[string, string]>): the query's adjacent stem pairs, from queryPairs.
 * @param same ((row: PassageRow) => string): the digest that chunks counted once in the corpus share.
 * @param parts (Map<number, ScoreParts> | null): filled with the BM25 and phrase parts of each score, by chunk number.
 * @param k (number | null): score only the chunks that can be among the best k texts, or null to score all.
 * @return (IndexScores): each such chunk's score by its number, each query stem's weight, and the average length.
 */
export async function indexedScores(
  source: Pick<PassageSource, "passageOrders">,
  [rows, held]: PassageIndex,
  terms: Set<string>,
  pairs: Array<[string, string]>,
  same: (row: PassageRow) => string,
  parts: Map<number, ScoreParts> | null = null,
  k: number | null = null,
): Promise<IndexScores> {
  const { n, total, repeats, twins } = passageCorpus(rows, same);
  const df = new Map<string, number>();
  for (const t of terms) {
    let count = 0;
    for (const no of held.get(t)?.keys() ?? []) if (!repeats.has(no)) count += 1;
    df.set(t, count);
  }
  const [idf, avgdl] = passageWeights({ n, total, df });
  const wanted =
    k === null
      ? new Set([...held.values()].flatMap((chunks) => [...chunks.keys()]))
      : contenders([rows, held], idf, avgdl, twins, pairs, k);
  return [await scoreRows(source, [rows, held], terms, pairs, idf, avgdl, wanted, parts), idf, avgdl];
}

/**
 * Rank the scored chunks, one per text at its lowest chunk id.
 *
 * @param index (PassageIndex): the chunks and the query stems each holds.
 * @param scores (Map<number, number>): their scores.
 * @param k (number): the most chunks to keep.
 * @return (number[]): the chunk numbers, best first, ties by chunk id.
 */
export function bestRows([rows]: PassageIndex, scores: Map<number, number>, k: number): number[] {
  const first = new Map<string, PassageRow>();
  for (const no of scores.keys()) {
    const row = rows.get(no)!;
    const kept = first.get(row.body);
    if (!kept || comparePy(row.id, kept.id) < 0) first.set(row.body, row);
  }
  return [...first.values()]
    .sort((a, b) => scores.get(b.no)! - scores.get(a.no)! || comparePy(a.id, b.id))
    .slice(0, k)
    .map((row) => row.no);
}

/**
 * Rank the scored chunks, one per text at the section it scores best under.
 *
 * @param index (PassageIndex): the chunks and the query stems each holds.
 * @param scores (Map<number, number>): their scores.
 * @param k (number): the most chunks to keep.
 * @param by ("body" | "quoted"): "body" for one per text, "quoted" for one per section and text.
 * @return (number[]): the chunk numbers, best first, ties by chunk id.
 */
function bestSections([rows]: PassageIndex, scores: Map<number, number>, k: number, by: "body" | "quoted"): number[] {
  const ranked = (a: PassageRow, b: PassageRow) => scores.get(b.no)! - scores.get(a.no)! || comparePy(a.id, b.id);
  const best = new Map<string, PassageRow>();
  for (const no of scores.keys()) {
    const row = rows.get(no)!;
    const kept = best.get(row[by]);
    if (!kept || ranked(row, kept) < 0) best.set(row[by], row);
  }
  return [...best.values()]
    .sort(ranked)
    .slice(0, k)
    .map((row) => row.no);
}

/**
 * Follow the names in the best passages to the other passages that hold them.
 *
 * A name counts when at least two and at most LINK_SHARED chunks hold all of its stems, and counts more the fewer do. A passage reached this way is ranked by the passage it was reached from, its names, and the query stems it holds, those the first passage already covers counting less.
 *
 * @param source (PassageSource): what the index was read from.
 * @param ns (string): the namespace.
 * @param index (PassageIndex): the namespace's chunks and the query stems each holds.
 * @param names (Map<number, PassageName[]>): the chunks to start from and the names in them.
 * @param terms (Set<string>): the query stems.
 * @param scored (IndexScores): what indexedScores returned for the index.
 * @return (Array<[number, PassageRow, PassageRow, string]>): the best links, best first: the value, the chunk it starts from, the one it leads to, and the rarest name both hold.
 */
async function passageLinks(
  source: PassageSource,
  ns: string,
  [rows, held]: PassageIndex,
  names: Map<number, PassageName[]>,
  terms: Set<string>,
  [scores, idf, avgdl]: IndexScores,
): Promise<Array<[number, PassageRow, PassageRow, string]>> {
  const distinct = [...new Map([...names.values()].flat().map(({ stems }) => [stems.join(" "), stems])).entries()];
  if (!distinct.length) return [];
  const holders = await source.passageHolders(
    ns,
    distinct.map(([, name]) => name),
    LINK_SHARED,
  );
  const holding = new Map(distinct.map(([key], i) => [key, holders[i]!]));
  let best = 0;
  for (const score of scores.values()) best = Math.max(best, score);
  best ||= 1;
  const links: Array<[number, PassageRow, PassageRow, string]> = [];
  for (const [start, found] of names) {
    const covered = wordsIn(held, start);
    const rest = new Map([...idf].map(([t, weight]) => [t, weight * (covered.has(t) ? LINK_REPEAT : 1)]));
    const shared = new Map<number, number>();
    const rarest = new Map<number, [number, string]>();
    for (const { stems, name } of found) {
      const both = [...holding.get(stems.join(" "))!].filter((no) => rows.has(no));
      if (both.length < 2 || both.length > LINK_SHARED) continue;
      const rarity = naturalLog(1 + rows.size / both.length) / naturalLog(1 + rows.size / 2);
      for (const other of both) {
        if (other === start) continue;
        const had = shared.get(other) ?? 0;
        shared.set(other, Math.max(had, rarity) + 0.15 * Math.min(had, rarity));
        if (rarity > (rarest.get(other)?.[0] ?? 0)) rarest.set(other, [rarity, name]);
      }
    }
    for (const [other, weight] of shared) {
      const row = rows.get(other)!;
      const counts = new Map(Array.from(wordsIn(held, other), ([word, [, n]]) => [word, n]));
      const own = bm25Counts(terms, rest, [row.length, counts], avgdl, PASSAGE_BM25) / best;
      const score = (LINK_START * (scores.get(start) ?? 0)) / best + LINK_STEP * (own + LINK_WEIGHT * weight);
      links.push([roundScore(score), rows.get(start)!, row, rarest.get(other)![1]]);
    }
  }
  links.sort((a, b) => b[0] - a[0] || comparePy(a[1].id, b[1].id) || comparePy(a[2].id, b[2].id));
  return links.slice(0, LINK_PATHS);
}

/** A name in a passage: its stems, sorted, and its text. */
interface PassageName {
  stems: string[];
  name: string;
}

/**
 * List the names in some passages that say more than the query.
 *
 * @param chunks (ReadonlyMap<string, Props>): the chunks read, by id.
 * @param starts (PassageRow[]): the passages; one that is not read is left out.
 * @param terms (Set<string>): the query stems.
 * @return (Promise<Map<number, PassageName[]>>): the first LINK_NAMES names of each by chunk number, in text order, each as the passage first writes it.
 */
async function namesIn(
  chunks: ReadonlyMap<string, Props>,
  starts: PassageRow[],
  terms: Set<string>,
): Promise<Map<number, PassageName[]>> {
  const { capitalizedNames } = await import("./extraction/basic.js");
  const found = new Map<number, PassageName[]>();
  for (const { no, id } of starts) {
    const chunk = chunks.get(id);
    if (!chunk) continue;
    const names = new Map<string, PassageName>();
    for (const name of capitalizedNames((chunk.text as string) ?? "")) {
      const stems = [...stemSet(tokens(name))].sort(comparePy);
      const key = stems.join(" ");
      if (!names.has(key) && stems.some((t) => !terms.has(t))) names.set(key, { stems, name });
    }
    found.set(no, [...names.values()].slice(0, LINK_NAMES));
  }
  return found;
}

/**
 * Raise the score of the passages a name links to the best ones, never lowering any.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace.
 * @param source (PassageSource): what the index was read from.
 * @param index (PassageIndex): the chunks and the query stems each holds.
 * @param terms (Set<string>): the query stems.
 * @param pairs (Array<[string, string]>): the query's adjacent stem pairs, from queryPairs.
 * @param scored (IndexScores): what indexedScores returned; the scores of the linked chunks are added and raised here.
 * @param parts (Map<number, ScoreParts>): the parts of each score, updated with them.
 * @return (Promise<Map<number, SearchLink>>): the link behind each raised score, by chunk number.
 */
async function raiseLinked(
  store: GraphPrimitives,
  ns: string,
  source: PassageSource,
  index: PassageIndex,
  terms: Set<string>,
  pairs: Array<[string, string]>,
  scored: IndexScores,
  parts: Map<number, ScoreParts>,
): Promise<Map<number, SearchLink>> {
  const [rows] = index;
  const [scores, idf, avgdl] = scored;
  const via = new Map<number, SearchLink>();
  const starts = bestRows(index, scores, LINK_KEEP).map((no) => rows.get(no)!);
  if (!starts.length) return via;
  const best = scores.get(starts[0]!.no)!;
  const ids = starts.map((row) => row.id);
  const names = await namesIn(await ops.nodesById(store, ns, L_CHUNK, ids), starts, terms);
  const found = await passageLinks(source, ns, index, names, terms, scored);
  const links = found.filter(([, start, other]) => start.body !== other.body);
  const { twins } = passageCorpus(rows, (row) => row.identity);
  const fresh = links
    .map(([, , other]) => twins.get(other.no) ?? [other.no])
    .filter((group) => !group.some((no) => scores.has(no)));
  const plainScores = await scoreRows(source, index, terms, pairs, idf, avgdl, [...new Set(fresh.flat())], parts);
  for (const group of fresh) {
    const holding = group.filter((no) => plainScores.has(no));
    for (const no of holding.length ? holding : group) {
      scores.set(no, plainScores.get(no) ?? 0);
      if (!parts.has(no)) parts.set(no, { words: 0, substring: 0, phrase: 0, link: 0, embedding: null, rerank: null });
    }
  }
  const shown = new Map(bestRows(index, scores, scores.size).map((no) => [rows.get(no)!.body, no]));
  for (const [value, start, other, name] of links) {
    const no = shown.get(other.body)!;
    const plain = scores.get(no)!;
    const score = roundScore(LINK_SCORE * best * value);
    if (score <= plain) continue;
    parts.set(no, { ...parts.get(no)!, link: roundScore(score - plain) });
    scores.set(no, score);
    via.set(no, { id: start.id, name });
  }
  return via;
}

/**
 * Keep the best LINK_KEEP passages first, then put a source's first passage before any source's second.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param rows (Map<number, PassageRow>): the namespace's chunks by number.
 * @param order (number[]): the chosen chunks, best first.
 * @param read (EvidenceRead): the source versions already read by id, filled with the ones read here.
 * @return (number[]): the same chunks in that order.
 */
async function spreadSources(
  store: GraphPrimitives,
  ns: string,
  rows: Map<number, PassageRow>,
  order: number[],
  read: EvidenceRead,
): Promise<number[]> {
  const unread = [...new Set(order.map((no) => rows.get(no)!.version))].filter((sv) => !read.versions.has(sv));
  for (const [sv, version] of await ops.nodesById(store, ns, L_SOURCE_VERSION, unread)) read.versions.set(sv, version);
  const seen = new Set<unknown>();
  const leading: number[] = [];
  const repeated: number[] = [];
  for (const [i, no] of order.entries()) {
    const version = rows.get(no)!.version;
    const source = read.versions.get(version)?.source_id ?? version;
    (i >= LINK_KEEP && seen.has(source) ? repeated : leading).push(no);
    seen.add(source);
  }
  return [...leading, ...repeated];
}

/**
 * Choose the source passages to quote for a query: the best for it and those a name links to them.
 *
 * The best LINK_KEEP stay first. After them, LINK_TURNS passages that share a rare name with one of the best take turns with one of the next best, and a source already quoted gets another only after every other chosen source has one. With meaning, those after the best LINK_KEEP are ordered by that order and by their similarity to the query together. Superseded passages come after all of these.
 *
 * @param store (GraphPrimitives): the open graph store to read.
 * @param ns (string): the namespace to read.
 * @param query (string): the query.
 * @param queryTokens (Set<string>): the content tokens from the query.
 * @param asOf (ops.AsOf | null): the point in time read, or null for now.
 * @param sources (ReadonlySet<string> | null): quote only the versions of these sources, or null for all.
 * @param read (EvidenceRead): filled with the source versions and the chunks read, by id, so supersededPassages and attachSources read them once.
 * @param pick ((found: Copies[], more: () => Promise<Copies[]>) => Promise<Map<string, string>>): currentFirst, which keeps the best passages from the copies of each and reads on down the ranking when too few of them are current. A passage's copies come before those of the same text under another section, which stand in for a superseded one.
 * @param meaning (Meaning | null): set when embeddings help to choose, filled with the query's vector when there are passages to score and with the similarity of each, else null.
 * @param idf (Map<string, number>): filled with each query stem's weight, so assemble can cut passages.
 * @return (Map<string, string>): passage texts and their chunk ids, in the order to quote them.
 */
async function choosePassages(
  store: GraphPrimitives,
  ns: string,
  query: string,
  queryTokens: Set<string>,
  asOf: ops.AsOf | null,
  sources: ReadonlySet<string> | null,
  read: EvidenceRead,
  pick: (found: Copies[], more: () => Promise<Copies[]>) => Promise<Map<string, string>>,
  meaning: Meaning | null,
  idf: Map<string, number>,
): Promise<Map<string, string>> {
  const terms = stemSet(queryTokens);
  if (!terms.size) return new Map();
  const [source, index] = await passageSource(store, ns, terms, asOf, sources);
  const [rows] = index;
  const idOf = (no: number): string => rows.get(no)!.id;
  const { chunks } = read;
  const pairs = queryPairs(query, terms);
  const scored = await indexedScores(source, index, terms, pairs, (row) => row.identity, null, PASSAGE_POOL);
  for (const [t, weight] of scored[1]) idf.set(t, weight);
  let order = bestSections(index, scored[0], PASSAGE_POOL, "body");
  const starts = order.slice(0, LINK_FROM);
  for (const [cid, chunk] of await ops.nodesById(store, ns, L_CHUNK, starts.map(idOf))) chunks.set(cid, chunk);
  const startRows = starts.map((no) => rows.get(no)!);
  const links = await passageLinks(source, ns, index, await namesIn(chunks, startRows, terms), terms, scored);
  const linked = [...new Set(links.flatMap(([, start, other]) => [start.no, other.no]))];
  const kept = new Map<string, number>();
  const keep = (nos: number[]): void => {
    for (const no of nos) if (!kept.has(rows.get(no)!.body)) kept.set(rows.get(no)!.body, no);
  };
  keep(order.slice(0, LINK_KEEP));
  for (let i = 0; i < Math.max(linked.length, order.length); i++) {
    keep(linked.slice(LINK_TURNS * i, LINK_TURNS * (i + 1)));
    keep(order.slice(i, i + 1));
  }
  order = [...kept.values()];
  const score = async (nos: Iterable<number>): Promise<void> => {
    const rest = [...nos].filter((no) => !scored[0].has(no));
    for (const [no, value] of await scoreRows(source, index, terms, pairs, scored[1], scored[2], rest)) {
      scored[0].set(no, value);
    }
  };
  const copiesOf = async (nos: number[]): Promise<Map<number, string[]>> => {
    const groups = [...twinGroups(nos, passageCorpus(rows, (row) => row.identity).twins)];
    await score(groups.filter((group) => group.length > 1).flat());
    const scoreOf = (row: PassageRow) => scored[0].get(row.no) ?? 0;
    const ranked = (a: PassageRow, b: PassageRow) => scoreOf(b) - scoreOf(a) || comparePy(a.id, b.id);
    const best = new Map<string, string[]>();
    const own = new Map<string, string[]>();
    for (const group of groups) {
      const same = group.map((no) => rows.get(no)!);
      for (const row of same) {
        if (!own.has(row.quoted)) own.set(row.quoted, []);
        own.get(row.quoted)!.push(row.id);
      }
      const first = same.sort(ranked).slice(0, PASSAGE_POOL);
      best.set(
        first[0]!.body,
        first.map((row) => row.id),
      );
    }
    const all = (row: PassageRow): string[] => [...own.get(row.quoted)!.sort(comparePy), ...best.get(row.body)!];
    return new Map(nos.map((no) => [no, [...new Set(all(rows.get(no)!))]]));
  };
  const more = async (): Promise<Copies[]> => {
    const quoted = new Set([...kept.values()].map((no) => rows.get(no)!.quoted));
    const seen = new Set(kept.keys());
    const fresh: number[] = [];
    const repeats: number[] = [];
    await score([...index[1].values()].flatMap((found) => [...found.keys()]));
    for (const no of bestSections(index, scored[0], rows.size, "quoted")) {
      const row = rows.get(no)!;
      if (quoted.has(row.quoted)) continue;
      (seen.has(row.body) ? repeats : fresh).push(no);
      seen.add(row.body);
    }
    const copies = await copiesOf([...fresh, ...repeats]);
    return [...copies.values()].map((cids) => cids.map((cid): [string, string] => [cid, cid]));
  };
  const copies = await copiesOf([...kept.values()]);
  const readTexts = async (cids: string[]): Promise<void> => {
    const unread = cids.filter((cid) => !chunks.has(cid));
    for (const [cid, chunk] of await ops.nodesById(store, ns, L_CHUNK, unread)) chunks.set(cid, chunk);
  };
  if (meaning !== null) {
    await readTexts(order.map(idOf));
    order = order.filter((no) => chunks.has(idOf(no)));
    if (order.length) meaning.target = (await embed(meaning.embedder, [query]))[0]!;
    const scores = await similarities(
      meaning,
      order.map((no) => passageText(chunks.get(idOf(no))!)),
    );
    for (const [i, no] of order.entries()) meaning.near.set(idOf(no), scores[i]!);
    order = [...order.slice(0, LINK_KEEP), ...blend(order.slice(LINK_KEEP), scores.slice(LINK_KEEP))];
  }
  order = await spreadSources(store, ns, rows, order, read);
  const found = order.map((no) => copies.get(no)!.map((cid): [string, string] => [cid, cid]));
  const chosen = [...(await pick(found, more)).keys()];
  await readTexts(chosen);
  if (meaning?.target.length) {
    const same = new Map([...meaning.near].map(([cid, score]) => [passageText(chunks.get(cid)!), score]));
    const textOf = new Map(chosen.filter((cid) => chunks.has(cid)).map((cid) => [cid, passageText(chunks.get(cid)!)]));
    for (const [cid, text] of textOf) if (same.has(text)) meaning.near.set(cid, same.get(text)!);
    const unscored = [...textOf.keys()].filter((cid) => !meaning.near.has(cid));
    const scores = await similarities(
      meaning,
      unscored.map((cid) => textOf.get(cid)!),
    );
    for (const [i, cid] of unscored.entries()) meaning.near.set(cid, scores[i]!);
  }
  const passages = new Map<string, string>();
  for (const cid of chosen) {
    const chunk = chunks.get(cid);
    if (chunk) passages.set(passageText(chunk), cid);
  }
  return passages;
}

/**
 * Render a stored chunk as the passage text to quote.
 *
 * @param chunk (Props): the chunk node.
 * @return (string): its text, under its section.
 */
function passageText(chunk: Props): string {
  return quoted((chunk.section as string) || "", pyStrip(chunk.text as string));
}

/**
 * Order passages by their given rank and their rank by similarity together, with reciprocal rank fusion.
 *
 * @param order (number[]): the passages, best first.
 * @param scores (number[]): the similarity of each to the query.
 * @return (number[]): the passages, best first, ties in their given order.
 */
function blend(order: number[], scores: number[]): number[] {
  const fused = order.map((_, i) => 1 / (MEANING_RRF + i + 1));
  const nearest = order.map((_, i) => i).sort((a, b) => scores[b]! - scores[a]!);
  for (const [rank, i] of nearest.entries()) fused[i]! += 1 / (MEANING_RRF + rank + 1);
  const rounded = fused.map(roundScore);
  return order
    .map((_, i) => i)
    .sort((a, b) => rounded[b]! - rounded[a]!)
    .map((i) => order[i]!);
}

/**
 * Cut a passage to the run of whole sentences that holds the most query weight in CUT_TOKENS, the first such run.
 *
 * A line break ends a sentence, unless a line of 40 characters or more goes on with a lowercase letter, a bracket, or inline code. Only a run that starts at a sentence with a query word can weigh the most, or one just before it that weighs the same, so the tokens of other sentences are not counted.
 *
 * @param chunk (Props): the stored chunk.
 * @param idf (ReadonlyMap<string, number>): each query stem's weight, from choosePassages.
 * @param countTokens ((text: string) => number): the token counter.
 * @return ([string, number, number] | null): the cut passage under its section or its own title, and where the run starts and ends in the chunk's text, in characters, or null when the passage is short enough whole.
 */
export function cutPassage(
  chunk: Props,
  idf: ReadonlyMap<string, number>,
  countTokens: (text: string) => number,
): [string, number, number] | null {
  if (countTokens(passageText(chunk)) <= Math.floor((CUT_TOKENS * 5) / 4)) return null;
  const body = pyStrip(chunk.text as string);
  const title = !chunk.section && body.startsWith("# ") ? body.indexOf("\n") + 1 : 0;
  const section = (chunk.section as string) || pyStrip(body.slice(2, title));
  const parts = [...idf.keys()].flatMap(stemParts);
  const lone = loneTerms(idf.keys());
  const spans: Array<{ start: number; end: number; size?: number; stems: string[] }> = [];
  let start = title;
  for (const m of [...body.slice(title).matchAll(SENTENCE_BREAK), null]) {
    const end = m === null ? body.length : title + m.index + m[0].length;
    const text = body.slice(start, end);
    if (pyStrip(text)) {
      const lower = text.toLowerCase();
      const stems: string[] = [];
      if (NON_ASCII.test(text) || parts.some((part) => lower.includes(part))) {
        const said = stemSet(tokens(codeWords(text)));
        stems.push(...[...said].filter((t) => idf.has(t)));
        if (lone.length) stems.push(...loneCounts(lone, said, text, text).map(([t]) => t));
      }
      spans.push({ start, end, stems });
    }
    start = end;
  }
  const reach = (i: number): [weight: number, end: number] => {
    const held = new Set<string>();
    let used = 0;
    let j = i;
    for (; j < spans.length; j++) {
      const span = spans[j]!;
      span.size ??= countTokens(body.slice(span.start, span.end));
      if (j > i && used + span.size > CUT_TOKENS) break;
      used += span.size;
      for (const t of span.stems) held.add(t);
    }
    return [roundScore([...held].sort(comparePy).reduce((sum, t) => sum + idf.get(t)!, 0)), j];
  };
  let first = 0;
  let [best, last] = [-1, 0];
  for (const [i, { stems }] of spans.entries()) {
    if (!stems.length) continue;
    const [weight, end] = reach(i);
    if (weight > best) [first, best, last] = [i, weight, end];
  }
  if (best < 0) [best, last] = reach(0);
  while (first && !spans[first - 1]!.stems.length) {
    const [weight, end] = reach(first - 1);
    if (weight !== best) break;
    [first, last] = [first - 1, end];
  }
  const at = spans[first]!.start;
  const run = body.slice(at, spans[last - 1]!.end);
  const quote = pyStrip(run);
  const raw = chunk.text as string;
  const from = cpLen(raw.slice(0, raw.indexOf(body) + at + run.indexOf(quote)));
  return [quoted(section, quote), from, from + cpLen(quote)];
}

/**
 * Rank the namespace's passages through a passage index, as passageHits does by reading every chunk.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace.
 * @param index (PassageIndex): the namespace's current chunks and the query stems each holds.
 * @param queryTokens (Set<string>): the query tokens.
 * @param k (number): the most passages to keep.
 * @param pairs (Array<[string, string]>): the query's adjacent stem pairs, from queryPairs, for the phrase bonus.
 * @param explain (boolean): give each hit the parts of its score.
 * @param linked (PassageSource | null): what the index was read from, to raise the passages that names link to the best ones, or null to rank by the query alone.
 * @return (SearchHit[]): the best k passage hits, ties by chunk id.
 */
async function indexedHits(
  store: GraphPrimitives,
  ns: string,
  index: PassageIndex,
  queryTokens: Set<string>,
  k: number,
  pairs: Array<[string, string]>,
  explain: boolean,
  linked: PassageSource | null = null,
): Promise<SearchHit[]> {
  const [rows, held] = index;
  const parts = new Map<number, ScoreParts>();
  const source = linked ?? (store as PassageSource);
  const terms = stemSet(queryTokens);
  const wanted = linked ? Math.max(k, LINK_KEEP) : k;
  const scored = await indexedScores(source, index, terms, pairs, (row) => row.identity, parts, wanted);
  const [scores] = scored;
  const via = linked ? await raiseLinked(store, ns, source, index, terms, pairs, scored, parts) : null;
  const top = bestRows(index, scores, k).map((no) => rows.get(no)!);
  const read = await ops.nodesById(
    store,
    ns,
    L_CHUNK,
    top.map((row) => row.id),
  );
  const versions = await ops.nodesById(store, ns, L_SOURCE_VERSION, [...new Set(top.map((row) => row.version))]);
  return top.flatMap((row): SearchHit[] => {
    const chunk = read.get(row.id);
    const version = versions.get(row.version);
    if (!chunk || !version) return [];
    const passage: SearchPassage = {
      source_id: version.source_id as string,
      source_version: row.version,
      section: (chunk.section as string) || "",
      text: pyStrip(chunk.text as string),
    };
    const stems = new Set(wordsIn(held, row.no).keys());
    const score = scores.get(row.no)!;
    const hit: SearchHit = {
      kind: "passage",
      id: row.id,
      score,
      matched: matched(queryTokens, "", stems),
      entity: null,
      passage,
    };
    if (explain) hit.parts = parts.get(row.no)!;
    const link = via?.get(row.no);
    if (link) hit.via = link;
    return [hit];
  });
}

/** The evidence records by target, the source versions by id (null for one not stored), and the chunks by id that one retrieve read. */
interface EvidenceRead {
  chunks: Map<string, Props>;
  rows: Map<string, Props[]>;
  versions: Map<string, Props | null>;
}

/**
 * An empty record of what one retrieve read.
 *
 * @return (EvidenceRead): no rows, versions, or chunks.
 */
function newEvidenceRead(): EvidenceRead {
  return { chunks: new Map(), rows: new Map(), versions: new Map() };
}

const versionOfChunk = (cid: string): string => cid.slice(0, cid.lastIndexOf(":chunk:"));

/**
 * Take the stored source versions a retrieve already read from the wanted ids.
 *
 * @param read (EvidenceRead): what the retrieve read.
 * @param wanted (string[]): the source version ids.
 * @return (Map<string, Props>): each wanted version that is held and stored.
 */
function heldVersions(read: EvidenceRead, wanted: string[]): Map<string, Props> {
  const versions = new Map<string, Props>();
  for (const sv of wanted) {
    const held = read.versions.get(sv);
    if (held) versions.set(sv, held);
  }
  return versions;
}

type Copies = Array<[text: string, cid: string]>;

/**
 * Rank each collected fact by its nearest entity.
 *
 * @param subgraph (Omit<Subgraph, "entities">): the collected relations, preferences, and decisions.
 * @param dist (Map<string, number>): each entity's closeness rank to the query, lower first.
 * @return (Map<string, number>): the rank of each fact by id.
 */
function factRanks(
  { relations, preferences, decisions }: Omit<Subgraph, "entities">,
  dist: Map<string, number>,
): Map<string, number> {
  const distOf = distanceIn(dist);
  return new Map([
    ...relations.map((r): [string, number] => [r.id, Math.min(distOf(r.from_entity), distOf(r.to_entity))]),
    ...preferences.map((p): [string, number] => [p.id, distOf(p.subject_entity)]),
    ...decisions.map((d): [string, number] => [d.id, nearest(d, dist)]),
  ]);
}

/**
 * Rank the source passages behind the entities and facts an entity_ids read collected.
 *
 * @param store (GraphPrimitives): the open graph store to read.
 * @param ns (string): the namespace to read.
 * @param entities (Entity[]): the collected entities.
 * @param dist (Map<string, number>): each entity's closeness rank to the query, lower first (hops, or PageRank rank).
 * @param queryTokens (Set<string>): the content tokens of the entities' names and aliases.
 * @param asOf (ops.AsOf | null): skip source versions that took effect after its valid time or were written after its known time.
 * @param read (EvidenceRead): filled with the evidence records read by target, the source versions read by id (null for one not stored), and the chunks read, so evidenceSources and attachSources read them once.
 * @param textsRead (Map<string, Array<[string, string, string]>>): filled with the chunk texts read by source version, so supersededPassages reads them once.
 * @param sources (ReadonlySet<string> | null): quote only the versions of these sources, or null for all.
 * @param facts (ReadonlyMap<string, number>): the closeness rank of each collected fact: the passages behind those count too, and those that hold no query term are kept after the ones that do.
 * @return (Copies[]): each distinct passage text with the chunk id of every copy, nearest copy first, most query-relevant passage first; a version replaced by a newer one of its source (insert.text with replace_source) by then is skipped.
 */
async function collectPassages(
  store: GraphPrimitives,
  ns: string,
  entities: Entity[],
  dist: Map<string, number>,
  queryTokens: Set<string>,
  asOf: ops.AsOf | null,
  read: EvidenceRead,
  textsRead: Map<string, Array<[string, string, string]>>,
  sources: ReadonlySet<string> | null,
  facts: ReadonlyMap<string, number>,
): Promise<Copies[]> {
  const distOf = distanceIn(dist);
  const terms = stemSet(queryTokens);
  const near = new Map(entities.filter((e) => !e.placeholder).map((e) => [e.id, distOf(e.id)]));
  for (const [id, rank] of facts) near.set(id, rank);
  const ordered = [...near.keys()].sort((a, b) => near.get(a)! - near.get(b)!);
  const ordinal = new Map<string, number>(ordered.map((id, i) => [id, i]));
  const rank = ordered.map((id) => near.get(id)!);
  const usable = new Map<string, boolean>();
  const earliest = new Map<string, [number, number]>();
  const seen = new Map<string, number>();
  for (const batch of ops.batches(ordered)) {
    const fetch = ops.nodeListing(store, ns, L_EVIDENCE, { any_of: { target_id: batch } });
    for (const eid of batch) read.rows.set(eid, []);
    for await (const rows of ops.pages(fetch)) {
      const unseen = [...new Set(rows.map((r) => r.source_version as string).filter((sv) => !usable.has(sv)))];
      const versions = await ops.nodesById(store, ns, L_SOURCE_VERSION, unseen);
      for (const sv of unseen) {
        read.versions.set(sv, versions.get(sv) ?? null);
        const version = versions.get(sv);
        usable.set(sv, quotable(version, asOf) && (sources === null || sources.has(version!.source_id as string)));
      }
      for (const row of rows) {
        const target = row.target_id as string;
        read.rows.get(target)!.push(row);
        const pos = seen.get(target) ?? 0;
        seen.set(target, pos + 1);
        const sv = row.source_version as string;
        if (!usable.get(sv)) continue;
        if (asOf !== null && !ops.knownBy(fromIso(row.created_at), asOf.known)) continue;
        const key: [number, number] = [ordinal.get(target)!, pos];
        const prev = earliest.get(sv);
        if (prev === undefined || key[0] < prev[0] || (key[0] === prev[0] && key[1] < prev[1])) earliest.set(sv, key);
      }
    }
  }
  const svDist = new Map<string, number>();
  for (const [sv, [o]] of [...earliest].sort((a, b) => a[1][0] - b[1][0] || a[1][1] - b[1][1])) svDist.set(sv, rank[o]);

  let stats: CorpusStats | null = null;
  const seenTexts = new Set<string>();
  const retained: Array<Map<string, Array<[string, string, string]>>> = [];
  for (const batch of ops.batches([...svDist.keys()])) {
    const textsByVersion = await chunkTexts(store, ns, batch, read.chunks);
    retained.push(textsByVersion);
    for (const [sv, texts] of textsByVersion) textsRead.set(sv, texts);
    const docs: PassageDoc[] = [];
    for (const texts of textsByVersion.values()) {
      for (const [section, text] of texts) {
        const passage = quoted(section, text);
        const digest = contentHash(new TextEncoder().encode(passage));
        if (!seenTexts.has(digest)) {
          docs.push(passageDoc(section, text));
          seenTexts.add(digest);
        }
      }
    }
    stats = countStats(terms, docs, stats);
  }
  const [idf, avgdl] = weights(stats ?? { n: 0, total: 0, df: new Map() });
  seenTexts.clear();
  type Key = [number, number, string];
  const byKey = (a: Key, b: Key): number => a[0] - b[0] || a[1] - b[1] || comparePy(a[2], b[2]);
  const copies = new Map<string, Key[]>();
  for (const textsByVersion of retained) {
    for (const [sv, texts] of textsByVersion) {
      for (const [section, text, cid] of texts) {
        const [score] = passageScore(terms, [], idf, passageDoc(section, text), avgdl);
        const passage = quoted(section, text);
        const keys = copies.get(passage) ?? [];
        keys.push([-score, svDist.get(sv)!, cid]);
        copies.set(passage, keys);
      }
    }
  }
  for (const keys of copies.values()) keys.sort(byKey);
  return [...copies]
    .sort((a, b) => byKey(a[1][0]!, b[1][0]!))
    .map(([text, keys]) => keys.map(([, , cid]): [string, string] => [text, cid]));
}

/**
 * Stem the content runs of a quoted passage once per process, kept by its text, so a later check reuses them.
 *
 * @param passage (string): the passage as quoted renders it.
 * @return (Set<string>): the stems of its search tokens.
 */
function quotedStems(passage: string): Set<string> {
  let stems = passageStems.get(passage);
  if (stems === undefined) {
    stems = stemSet(tokenList(passage));
    remember(passageStems, passage, stems);
  }
  return stems;
}

/**
 * Render a chunk as retrieve quotes it, its section above its text.
 *
 * @param section (string): the chunk's section, or "".
 * @param text (string): the chunk's stripped text.
 * @return (string): the passage.
 */
function quoted(section: string, text: string): string {
  return section ? `[section: ${section}]\n${text}` : text;
}

/**
 * Pick the chunks that back at least one relation or preference and only ones no longer valid at a time.
 *
 * Evidence that names no chunk of its source version may come from any of them, so a fact it backs keeps every chunk out while valid, and counts against a chunk only when the version has no other. A decision is never superseded. One current fact clears a chunk, so its facts are judged a few at a time, more only while all of them are superseded.
 *
 * @param store (GraphPrimitives): the graph to read.
 * @param ns (string): the namespace to read.
 * @param cids (string[]): the chunk ids to judge.
 * @param asOf (AsOf | null): the time of the read, or null for now.
 * @param backing (Map<string, Map<string, Set<string>>>): by source version, the facts each chunk id backs, those of evidence that names no chunk under the version id; filled with the versions read here.
 * @param retired (Map<string, boolean>): whether each relation or preference judged so far is no longer valid; filled with the ones judged here.
 * @param read (EvidenceRead): the source versions already read by id, filled with the ones read here.
 * @param held (Map<string, Array<[string, string, string]>>): chunk texts already read by version, filled with the ones read here.
 * @return (Promise<Set<string>>): the superseded chunk ids.
 */
async function supersededPassages(
  store: GraphPrimitives,
  ns: string,
  cids: string[],
  asOf: ops.AsOf | null,
  backing: Map<string, Map<string, Set<string>>>,
  retired: Map<string, boolean>,
  read: EvidenceRead,
  held: Map<string, Array<[string, string, string]>>,
): Promise<Set<string>> {
  const versions = [...new Set(cids.map(versionOfChunk))];
  const unread = versions.filter((sv) => !backing.has(sv));
  if (unread.length) {
    for (const sv of unread) backing.set(sv, new Map());
    const missing = unread.filter((sv) => !read.versions.has(sv));
    for (const [sv, version] of await ops.nodesById(store, ns, L_SOURCE_VERSION, missing))
      read.versions.set(sv, version);
    const sources = [...new Set([...heldVersions(read, unread).values()].map((v) => v.source_id as string))];
    const fetch = ops.nodeListing(store, ns, L_EVIDENCE, { any_of: { source_id: sources, source_version: unread } });
    for (const row of await ops.scan(fetch)) {
      const target = row.target_id as string;
      if (!["relation", "preference", "decision"].includes(lower(target.split(":", 1)[0]!))) continue;
      if (asOf !== null && !ops.knownBy(fromIso(row.created_at), asOf.known)) continue;
      const sv = row.source_version as string;
      const cid = (row.chunk_id as string | null) ?? "";
      const key = cid.startsWith(`${sv}:chunk:`) ? cid : sv;
      const backed = backing.get(sv)!;
      backed.set(key, (backed.get(key) ?? new Set()).add(target));
    }
  }
  const facts = new Map(
    cids.map((cid) => {
      const backed = backing.get(versionOfChunk(cid))!;
      const targets = new Set([...(backed.get(cid) ?? []), ...(backed.get(versionOfChunk(cid)) ?? [])]);
      return [cid, [...targets].sort(comparePy)];
    }),
  );
  const maybe = (f: string): boolean => retired.get(f) ?? !lower(f).startsWith("decision:");
  let late = cids.filter((cid) => facts.get(cid)!.length);
  for (let size = 1; ; size *= 8) {
    late = late.filter((cid) => facts.get(cid)!.every(maybe));
    const next = late.flatMap((cid) =>
      facts
        .get(cid)!
        .filter((f) => !retired.has(f))
        .slice(0, size),
    );
    if (!next.length) break;
    const unknown = [...new Set(next)].sort(comparePy);
    const gone = await ops.supersededFacts(store, ns, unknown, asOf);
    for (const f of unknown) retired.set(f, gone.has(f));
  }
  const placed = (cid: string): boolean => backing.get(versionOfChunk(cid))!.has(cid);
  const missing = [...new Set(late.filter((cid) => !placed(cid)).map(versionOfChunk))].filter((sv) => !held.has(sv));
  if (missing.length) for (const [sv, texts] of await chunkTexts(store, ns, missing)) held.set(sv, texts);
  return new Set(late.filter((cid) => placed(cid) || held.get(versionOfChunk(cid))!.length === 1));
}

/**
 * Keep the best limit passages, taking superseded ones only into the room the others leave.
 *
 * @param passages (Copies[]): the copies of each passage as text and chunk id, best first; a passage is superseded when every copy is, else its first copy that is not stands for it.
 * @param judge ((cids: string[]) => Promise<Set<string>>): picks the superseded ones among some chunk ids.
 * @param judged (Map<string, boolean>): whether each chunk id is superseded, filled with the ones judged here.
 * @param limit (number): the most passages to keep.
 * @param more ((() => Promise<Copies[]>) | null): gives the next passages when too few are current.
 * @return (Promise<Map<string, string>>): the passage texts kept and their chunk ids, the superseded ones last.
 */
async function currentFirst(
  passages: readonly Copies[],
  judge: (cids: string[]) => Promise<Set<string>>,
  judged: Map<string, boolean>,
  limit: number,
  more: (() => Promise<Copies[]>) | null = null,
): Promise<Map<string, string>> {
  const settle = async (cids: string[]): Promise<void> => {
    const unknown = cids.filter((cid) => !judged.has(cid));
    if (!unknown.length) return;
    const superseded = await judge(unknown);
    for (const cid of unknown) judged.set(cid, superseded.has(cid));
  };
  const kept = new Map<string, string>();
  const late: Copies = [];
  let found = passages;
  let rest = more;
  let size = limit;
  for (let start = 0; kept.size < limit && (start < found.length || rest !== null); ) {
    if (start >= found.length && rest !== null) {
      found = [...found, ...(await rest())];
      rest = null;
    }
    const page = found.slice(start, start + size);
    await settle(page.map((copies) => copies[0]![1]));
    const behind = page.filter((copies) => judged.get(copies[0]![1]));
    await settle(behind.flatMap((copies) => copies.slice(1).map(([, cid]) => cid)));
    for (const copies of page) {
      const current = copies.find(([, cid]) => !judged.get(cid));
      if (current === undefined) late.push(copies[0]!);
      else if (!kept.has(current[0])) kept.set(...current);
    }
    start += page.length;
    size = Math.min(size * 4, PAGE);
  }
  return new Map([...kept, ...late].slice(0, limit));
}

async function collectPreferences(
  store: GraphPrimitives,
  ns: string,
  entityIds: Iterable<string>,
  valid: Preference[] | null,
  asOf: ops.AsOf | null = null,
): Promise<Preference[]> {
  const order = new Map<string, number>();
  for (const eid of entityIds) order.set(eid, order.size);
  if (!order.size) return [];
  const prefs =
    valid ??
    ops.withScheduled(
      (
        await ops.edgesAt(
          store,
          ns,
          { from_label: L_PROFILE, current_only: true },
          "from_in",
          [...order.keys()].map(profileId),
        )
      ).map(ops.preferenceOf),
      asOf,
      "preference",
    );
  return prefs
    .filter((p) => order.has(p.subject_entity))
    .sort((a, b) => (order.get(a.subject_entity) ?? 0) - (order.get(b.subject_entity) ?? 0));
}

/**
 * Name an entity in the context: by its name, or by its id when it is a placeholder, whose name no source gave.
 *
 * @param e (Entity): the entity.
 * @return (string): the text the context shows for it.
 */
function displayName(e: Entity): string {
  return e.placeholder ? e.id : e.name;
}

/** The query's vector while embeddings rerank a retrieve, empty until a passage is scored, and the similarity to it of each passage scored, by chunk id. */
interface Meaning {
  embedder: Embedder;
  target: number[];
  near: Map<string, number>;
}

/**
 * Score texts by cosine similarity to a query vector, embedding them in batches.
 *
 * @param meaning (Pick<Meaning, "embedder" | "target">): the embedder and the query's vector.
 * @param texts (string[]): the texts to score.
 * @return (number[]): one score per text, higher first.
 */
async function similarities(
  { embedder, target }: Pick<Meaning, "embedder" | "target">,
  texts: string[],
): Promise<number[]> {
  const vectors: number[][] = [];
  for (let start = 0; start < texts.length; start += EMBED_BATCH) {
    vectors.push(...(await embed(embedder, texts.slice(start, start + EMBED_BATCH))));
  }
  return vectors.map((v) => cosine(target, v));
}

/**
 * Score texts by relevance to the query with a reranking tier.
 *
 * @param graph (GraphAccess): the graph, with its embedder or reranker.
 * @param tier (string): "lexical", "embeddings", or "custom".
 * @param query (string): the query.
 * @param texts (string[]): the texts to score.
 * @return (number[]): one score per text, higher first.
 */
async function rerankScores(graph: GraphAccess, tier: string, query: string, texts: string[]): Promise<number[]> {
  let scores: number[];
  if (tier === "lexical") {
    const queryTokens = searchTokens(codeWords(query));
    const docs = texts.map((text) => tokenList(codeWords(text)));
    const [idf, avgdl] = weights(corpusStats(queryTokens, docs));
    const terms = stemSet(queryTokens);
    scores = docs.map((doc) => bm25(terms, idf, doc, avgdl));
  } else if (tier === "embeddings") {
    const embedder = graph.tiers.rerank_embedder!;
    const [target] = await embed(embedder, [query]);
    scores = await similarities({ embedder, target: target! }, texts);
  } else {
    const given = await graph.tiers.reranker!.score(query, texts);
    scores = Array.isArray(given) ? [...given] : [];
    if (scores.length !== texts.length) {
      throw new ValidationError(`reranker returned ${scores.length} scores for ${texts.length} records`);
    }
    if (!scores.every((x) => typeof x === "number" && Number.isFinite(x))) {
      throw new ValidationError("reranker scores must be finite numbers");
    }
  }
  return scores;
}

/**
 * Report whether a record states something no longer current: a superseded passage or a reversed decision.
 *
 * @param record (ContextRecord): the record.
 * @return (boolean): true when it is marked superseded or reversed.
 */
const isLate = (record: ContextRecord): boolean =>
  record.labels.includes("superseded") || record.labels.includes("reversed");

/**
 * Move superseded passages behind the other passages, and reversed decisions behind the others equally near.
 *
 * @param records (ContextRecord[]): the records in order.
 * @param nearness (ReadonlyMap<string, number>): each decision's rank by its nearest entity.
 * @return (ContextRecord[]): the records, the rest in their given order.
 */
function holdLate(records: ContextRecord[], nearness: ReadonlyMap<string, number>): ContextRecord[] {
  const groups = records.map((r) => (r.kind === "passage" ? r.kind : nearness.get(r.id)));
  const late = records.map(isLate);
  const last = new Map(groups.flatMap((group, i) => (late[i] ? [] : [[group, i] as const])));
  const place = records.map((_, i) => (late[i] ? Math.max(i, last.get(groups[i]) ?? i) : i));
  return records
    .map((_, i) => i)
    .sort((a, b) => place[a]! - place[b]! || Number(late[a]) - Number(late[b]))
    .map((i) => records[i]!);
}

/**
 * Order texts by maximal marginal relevance, so one that repeats the words of a higher one moves down.
 *
 * @param texts (string[]): the texts, best first.
 * @param scores (number[]): the relevance of each text, scaled to 0 to 1 over the list.
 * @param diversity (number): the weight of word overlap against relevance, from 0 to 1.
 * @param late (readonly boolean[]): the texts no longer current, which never move another one down.
 * @return (number[]): the positions, best first; those past the first MAX_DIVERSE keep their given order.
 */
function diversify(texts: string[], scores: number[], diversity: number, late: readonly boolean[]): number[] {
  const words = texts.map((text) => stemSet(tokens(codeWords(text))));
  const halves = scores.map((score) => score / 2);
  const least = halves[halves.length - 1]!;
  const span = halves.length ? halves[0]! - least : 0;
  const relevance = halves.map((half) => (span ? (half - least) / span : 1));
  const overlap = texts.map(() => 0);
  const left = texts.map((_, i) => i);
  const picked: number[] = [];
  const value = (i: number): number => (1 - diversity) * relevance[i]! - diversity * overlap[i]!;
  while (left.length && picked.length < MAX_DIVERSE) {
    let at = 0;
    for (let j = 1; j < left.length; j++) if (value(left[j]!) > value(left[at]!)) at = j;
    const [best] = left.splice(at, 1) as [number];
    picked.push(best);
    if (late[best]) continue;
    for (const i of left) {
      let shared = 0;
      for (const word of words[best]!) if (words[i]!.has(word)) shared++;
      if (shared) overlap[i] = Math.max(overlap[i]!, shared / (words[best]!.size + words[i]!.size - shared));
    }
  }
  return [...picked, ...left];
}

/**
 * Reorder the passages among themselves and the graph records among themselves by relevance to the query. With meaning, choosePassages already ordered the passages by similarity too, so they keep their order.
 *
 * @param graph (GraphAccess): the graph, with its embedder or reranker.
 * @param tier (string): "off" to score by the given order, "lexical", "embeddings", or "custom".
 * @param diversity (number): the weight of word overlap between records, or 0 to order by relevance alone.
 * @param query (string): the query, or the seed entities' names and aliases.
 * @param meaning (Meaning | null): the query's vector and the passages' similarity to it when embeddings chose them, else null.
 * @param records (ContextRecord[]): the candidate context records, passages first.
 * @return (ContextRecord[]): the records, passages still first, best first, ties in their given order, each carrying its score when a tier ran. A passage that repeats the text of an earlier one under another section comes after the other passages.
 */
async function rerankRecords(
  graph: GraphAccess,
  tier: string,
  diversity: number,
  query: string,
  untyped: ReadonlyMap<string, string>,
  meaning: Meaning | null,
  records: ContextRecord[],
): Promise<ContextRecord[]> {
  const texts = records.map((record) => record.text);
  const scored = records.map((r) =>
    tier === "lexical" && r.kind === "entity" ? (untyped.get(r.id) ?? r.text) : r.text,
  );
  let scores: number[];
  if (tier === "off") scores = texts.map((_, i) => -i);
  else if (!meaning?.target.length) scores = await rerankScores(graph, tier, query, scored);
  else {
    const passages = records.filter((record) => record.kind === "passage");
    scores = passages.map((record) => meaning.near.get(record.id)!);
    scores.push(...(await similarities(meaning, texts.slice(passages.length))));
  }
  if (tier !== "off") for (const [i, record] of records.entries()) record.score = scores[i]!;
  if (meaning?.target.length) scores = scores.map((score, i) => (records[i]!.kind === "passage" ? -i : score));
  const section = (i: number): number => (records[i]!.kind === "passage" ? 0 : 1);
  const order = records.map((_, i) => i).sort((a, b) => section(a) - section(b) || scores[b]! - scores[a]!);
  if (!diversity) return repeatsLast(order.map((i) => records[i]!));
  const split = records.filter((record) => record.kind === "passage").length;
  return repeatsLast(
    [order.slice(0, split), order.slice(split)].flatMap((group) =>
      diversify(
        group.map((i) => texts[i]!),
        group.map((i) => scores[i]!),
        diversity,
        group.map((i) => isLate(records[i]!)),
      ).map((i) => records[group[i]!]!),
    ),
  );
}

/**
 * Move each passage that repeats the text of an earlier one under another section behind the other passages.
 *
 * @param records (ContextRecord[]): the records in order, passages first.
 * @return (ContextRecord[]): the records, the rest in their given order.
 */
function repeatsLast(records: ContextRecord[]): ContextRecord[] {
  const seen = new Set<string>();
  const leading: ContextRecord[] = [];
  const repeats: ContextRecord[] = [];
  for (const record of records.filter((r) => r.kind === "passage")) {
    const text = record.text.replace(/^\[section: .*\]\n/, "");
    (seen.has(text) ? repeats : leading).push(record);
    seen.add(text);
  }
  return [...leading, ...repeats, ...records.filter((r) => r.kind !== "passage")];
}

/**
 * Work out the tokens passages may take: their share, and what the facts do not need of the rest. Each fact is counted with a separator and the highest citation number, so it never needs more than is kept for it. With a rerank the entity lines are counted too, because it can move one ahead of a fact.
 *
 * @param facts (ContextRecord[]): the graph records to keep space for.
 * @param number (number | null): the highest citation number a fact can get, or null when records are not numbered.
 * @param budgetTokens (number): the context's token budget.
 * @param countTokens ((text: string) => number): the token counter.
 * @param read (Set<string>): filled with the ids of the records counted.
 * @return (number): the most tokens for passages.
 */
function passageCap(
  facts: ContextRecord[],
  number: number | null,
  budgetTokens: number,
  countTokens: (text: string) => number,
  read: Set<string>,
): number {
  const share = budgetTokens - Math.floor((budgetTokens * PASSAGE_BUDGET_PERCENT) / 100);
  let wanted = 0;
  for (const fact of facts) {
    if (wanted >= share) break;
    read.add(fact.id);
    const line = promptLine(fact, number);
    wanted += Math.max(countTokens(line) + 1, countTokens(`${line}\n`));
  }
  return budgetTokens - Math.min(share, wanted);
}

/**
 * Cut a passage record in place with cutPassage and move its chunk's offsets to the text it still quotes.
 *
 * A chunk that continues a split table repeats the header row before its own text, which its offsets leave out.
 *
 * @param record (ContextRecord): the passage.
 * @param idf (ReadonlyMap<string, number>): each query stem's weight.
 * @param chunks (Map<string, Props>): the chunks read, by id; the cut one is replaced by a copy with its new offsets.
 * @param countTokens ((text: string) => number): the token counter.
 */
function shorten(
  record: ContextRecord,
  idf: ReadonlyMap<string, number>,
  chunks: Map<string, Props>,
  countTokens: (text: string) => number,
): void {
  const chunk = chunks.get(record.id)!;
  const found = cutPassage(chunk, idf, countTokens);
  if (found === null) return;
  const [text, first, last] = found;
  record.text = text;
  const start = offset(chunk.start_offset);
  const end = offset(chunk.end_offset);
  if (start === null || end === null) return;
  const base = end - cpLen(chunk.text as string);
  chunks.set(record.id, {
    ...chunk,
    start_offset: Math.max(start, base + first),
    end_offset: Math.max(start, base + last),
  });
}

/**
 * Select ordered context records under the prompt token budget.
 *
 * @param passages (Iterable<string>): the ranked source passages.
 * @param subgraph (Subgraph): the collected entities, relations, preferences, and decisions.
 * @param names (Map<string, string>): entity id to display name.
 * @param dist (Map<string, number>): entity id to hop distance from the seeds.
 * @param budgetTokens (number): the token budget; the first line that does not fit ends the context, and a first line that does not fit is cut to the budget.
 * @param countTokens ((text: string) => number): the token counter.
 * @param hubs (ReadonlySet<string>): non-seed hub entity ids to mark on relations.
 * @param start (number): the first citation number, or 0 to leave the records unnumbered.
 * @param rerank (((records: ContextRecord[]) => Promise<ContextRecord[]>) | null): reorders the records before the budget and numbering.
 * @param seedIds (readonly string[]): the seed entity ids, best first; they break ties between equally close relations.
 * @param conflicted (ReadonlySet<string>): the relation ids at an endpoint over a schema max_count, and the preference ids whose subject and key hold another value with the same stance, to mark; marked preferences of a subject come first, newest first, and show when they took effect.
 * @param unsourced (ReadonlySet<string>): the relation, preference, and decision ids with no evidence, to mark and to put after the records they tie with.
 * @param terms (ReadonlySet<string>): the query's stems; relations whose type they name come before the newer relations they tie with.
 * @param late (ReadonlySet<string>): the entity ids only weak seeds reach; the relations that touch one, its preferences, and the decisions that name no other reached entity come after the others of all three kinds.
 * @param superseded (ReadonlySet<string>): the chunk ids of the passages to mark superseded.
 * @param passagesOnly (boolean): number only the passages, from start, and leave the graph records unnumbered.
 * @param spare (Set<string>): filled with the ids of the graph records that leave their space to passages, for fitContext.
 * @param idf (ReadonlyMap<string, number>): each query stem's weight; unless empty, passages after the first WHOLE_PERCENT of the budget are cut by cutPassage, so more sources fit.
 * @param chunks (Map<string, Props>): the chunks read, by id; a cut one gets the offsets of what is quoted.
 * @param read (Set<string>): filled with the ids of the records that decided what fits.
 * @return ([string, ContextRecord[]]): the budgeted prompt and its complete records.
 */
async function assemble(
  passages: ReadonlyMap<string, string>,
  subgraph: Subgraph,
  names: Map<string, string>,
  dist: Map<string, number>,
  budgetTokens: number,
  countTokens: (text: string) => number,
  hubs: ReadonlySet<string>,
  start: number,
  rerank: ((records: ContextRecord[]) => Promise<ContextRecord[]>) | null,
  seedIds: readonly string[],
  conflicted: ReadonlySet<string>,
  unsourced: ReadonlySet<string>,
  terms: ReadonlySet<string>,
  late: ReadonlySet<string>,
  superseded: ReadonlySet<string>,
  passagesOnly: boolean,
  spare: Set<string>,
  idf: ReadonlyMap<string, number>,
  chunks: Map<string, Props>,
  read: Set<string>,
): Promise<[string, ContextRecord[]]> {
  const { entities, relations, preferences, decisions } = subgraph;
  const nameOf = (id: string): string => names.get(id) ?? id;
  const lines: string[] = [];
  const selected: ContextRecord[] = [];
  let cited = 0;
  let first: string | null = null;
  let used = 0;
  let rounding = 0;
  let boundary = 0;
  let full = false;
  const add = (record: ContextRecord, cap: number): boolean => {
    const n = start && (record.kind === "passage" || !passagesOnly) ? start + cited : null;
    const line = promptLine(record, n);
    if (first === null) {
      first = line;
      rounding = countTokens("");
    }
    if (full) return false;
    const plain = countTokens(line);
    const cost = plain + boundary;
    if (used + cost > cap) {
      full = record.kind !== "passage";
      return false;
    }
    lines.push(line);
    record.n = n;
    selected.push(record);
    if (n !== null) cited++;
    used += cost;
    const delta = countTokens(`${line}\n`) - plain;
    boundary = rounding ? Math.max(rounding, delta) : delta;
    return true;
  };

  const record = (
    kind: ContextRecord["kind"],
    id: string,
    text: string,
    labels: ContextLabel[] = [],
  ): ContextRecord => ({
    kind,
    id,
    text,
    labels,
    n: null,
    source_id: null,
    source_version: null,
    source_ids: [],
    metadata: null,
    start_offset: null,
    end_offset: null,
    score: null,
  });
  let records = Array.from(passages, ([text, id]) =>
    record("passage", id, text, superseded.has(id) ? ["superseded"] : []),
  );
  const last: ContextRecord[] = [];
  const bare: ContextRecord[] = [];

  const distOf = distanceIn(dist);
  const seedRank = new Map(seedIds.map((id, i) => [id, i]));
  const rankOf = (id: string): number => seedRank.get(id) ?? seedRank.size;
  const lacking = (id: string): number => (unsourced.has(id) ? 1 : 0);
  const relRank = (r: Relation): [number, number, number, number, number, number, number] => {
    const a = distOf(r.from_entity);
    const b = distOf(r.to_entity);
    const seed = Math.min(rankOf(r.from_entity), rankOf(r.to_entity));
    const uncertified = r.certified_at === null ? 1 : 0;
    const unnamed = named(r.type, terms) ? 0 : 1;
    return [Math.min(a, b), Math.max(a, b), seed, uncertified, lacking(r.id), unnamed, -epochMicros(r.created_at)];
  };
  const ordered = [...relations].sort((x, y) => {
    const [a0, a1, a2, a3, a4, a5, a6] = relRank(x);
    const [b0, b1, b2, b3, b4, b5, b6] = relRank(y);
    return a0 - b0 || a1 - b1 || a2 - b2 || a3 - b3 || a4 - b4 || a5 - b5 || a6 - b6;
  });
  for (const r of ordered) {
    let line = `${nameOf(r.from_entity)} -[${r.type}]-> ${nameOf(r.to_entity)}`;
    const props = formatProps(r.properties);
    if (props) line += ` ${props}`;
    const labels: ContextLabel[] = [];
    if (r.certified_at !== null) labels.push("certified");
    if (conflicted.has(r.id)) labels.push("conflict");
    if (unsourced.has(r.id)) labels.push("unsourced");
    if (hubs.has(r.from_entity) || hubs.has(r.to_entity)) labels.push("via_hub");
    let group = late.has(r.from_entity) || late.has(r.to_entity) ? last : records;
    if (r.type === BARE_RELATION && !props && r.certified_at === null && !conflicted.has(r.id)) group = bare;
    group.push(record("relation", r.id, line, labels));
  }

  const unmarked = (p: Preference): number => (conflicted.has(p.id) ? 0 : 1);
  const newest = (p: Preference): number => (conflicted.has(p.id) ? -epochMicros(ops.effectiveTime(p)) : 0);
  const prefRank = (a: Preference, b: Preference): number =>
    distOf(a.subject_entity) - distOf(b.subject_entity) ||
    unmarked(a) - unmarked(b) ||
    newest(a) - newest(b) ||
    lacking(a.id) - lacking(b.id);
  for (const p of [...preferences].sort(prefRank)) {
    const verb = preferenceEdgeType(p.stance).toLowerCase();
    const since = conflicted.has(p.id) ? `, since ${toIso(ops.effectiveTime(p))?.slice(0, 10)}` : "";
    const about = p.about_entity !== null && names.has(p.about_entity) ? `, about ${names.get(p.about_entity)}` : "";
    let line = `${nameOf(p.subject_entity)} ${verb} ${nameOf(p.value_entity)} (${p.key}${about}${since})`;
    if (p.strength !== null) line += ` [strength ${pyFloatRepr(p.strength)}]`;
    const labels: ContextLabel[] = [];
    if (conflicted.has(p.id)) labels.push("conflict");
    if (unsourced.has(p.id)) labels.push("unsourced");
    (late.has(p.subject_entity) ? last : records).push(record("preference", p.id, line, labels));
  }

  const byDecision = (a: DecisionTrace, b: DecisionTrace): number =>
    nearest(a, dist) - nearest(b, dist) || lacking(a.id) - lacking(b.id);
  for (const d of [...decisions].sort(byDecision)) {
    const parts = [`Decision: ${d.title}`];
    if (d.summary) parts.push(`summary ${d.summary}`);
    if (d.outcome_entity) parts.push(`outcome ${nameOf(d.outcome_entity)}`);
    const passed = d.alternative_entities.filter((a) => a !== d.outcome_entity);
    if (passed.length) parts.push(`alternatives ${passed.map(nameOf).join(", ")}`);
    if (d.rationale) parts.push(`rationale ${d.rationale}`);
    const labels: ContextLabel[] = d.status === "reversed" ? ["reversed"] : [];
    if (unsourced.has(d.id)) labels.push("unsourced");
    const reached = decisionRefs(d).filter((id) => dist.has(id));
    const group = reached.length && reached.every((id) => late.has(id)) ? last : records;
    group.push(record("decision", d.id, parts.join("; "), labels));
  }

  const shown = entities.filter((e) => !e.placeholder).sort((a, b) => distOf(a.id) - distOf(b.id));
  const nodes = shown.map((e) => record("entity", e.id, entityLine(e)));
  const told = nodes.filter((r, i) => r.text !== `${shown[i]!.name} [${shown[i]!.type}]`);
  const best = (r: ContextRecord): boolean => r.id === seedIds[0];
  const facts = [...told.filter(best), ...records.slice(passages.size), ...last, ...told.filter((r) => !best(r))];
  const rest = nodes.filter((r) => !told.includes(r));
  const keep = rerank === null ? facts : [...facts, ...rest];
  for (const r of rerank === null ? [...bare, ...rest] : bare) spare.add(r.id);
  const number = start && !passagesOnly ? start + passages.size + keep.length - 1 : null;
  const cap = passageCap(keep, number, budgetTokens, countTokens, read);
  records = [...records.slice(0, passages.size), ...facts, ...bare, ...rest];
  if (rerank !== null && records.length) {
    const loose = new Set(bare);
    const ranked = await rerank(records);
    records = [...ranked.filter((r) => !loose.has(r)), ...ranked.filter((r) => loose.has(r))];
  }
  records = holdLate(records, new Map(decisions.map((d) => [d.id, nearest(d, dist)])));
  const whole = Math.floor((budgetTokens * WHOLE_PERCENT) / 100);
  let cut = false;
  for (const item of records) {
    read.add(item.id);
    if (item.kind === "passage") {
      if (!cut && idf.size && used >= whole) shorten(item, idf, chunks, countTokens);
      cut = cut || !add(item, cap);
    } else if (!add(item, budgetTokens)) break;
  }

  const prompt = lines.length || first === null ? lines.join("\n") : truncate(first, budgetTokens, countTokens);
  return [prompt, selected];
}

/**
 * Map each id to the sources of its evidence quotable at asOf and recorded by its known time.
 *
 * @param store (GraphPrimitives): the graph to read.
 * @param ns (string): the namespace to read.
 * @param ids (string[]): the entity, relation, preference, and decision ids.
 * @param asOf (AsOf | null): the point in time read, or null for now.
 * @param read (EvidenceRead): the evidence records and source versions this read already holds (see collectPassages); only the rest are read.
 * @return (Promise<Map<string, Set<string>>>): the source ids of each id that has such evidence.
 */
async function evidenceSources(
  store: GraphPrimitives,
  ns: string,
  ids: string[],
  asOf: ops.AsOf | null,
  read: EvidenceRead = newEvidenceRead(),
): Promise<Map<string, Set<string>>> {
  const unread = ids.filter((id) => !read.rows.has(id));
  if (store.evidenceSources && asOf === null && unread.length && unread.length === ids.length)
    return store.evidenceSources(ns, unread, ops.UNLISTED);
  const stored = ids.flatMap((id) => read.rows.get(id) ?? []);
  if (unread.length) stored.push(...(await ops.nodesWhere(store, ns, L_EVIDENCE, "target_id", unread)));
  const rows = stored.filter((row) => !ops.isHand(row));
  const wanted = [...new Set(rows.map((row) => row.source_version as string))];
  const versions = heldVersions(read, wanted);
  const missing = wanted.filter((sv) => !read.versions.has(sv));
  for (const [sv, version] of await ops.nodesById(store, ns, L_SOURCE_VERSION, missing)) versions.set(sv, version);
  const sources = new Map<string, Set<string>>();
  for (const row of rows) {
    if (counts(row, versions.get(row.source_version as string), asOf)) {
      const found = sources.get(row.target_id as string) ?? new Set<string>();
      sources.set(row.target_id as string, found.add(row.source_id as string));
    }
  }
  return sources;
}

/**
 * Report whether an evidence record counts at asOf: its source version is quotable or gone, and it was known.
 *
 * @param row (Props): the evidence record.
 * @param version (Props | undefined): its stored source version, or undefined when it is gone.
 * @param asOf (AsOf | null): the point in time read, or null for now.
 * @return (boolean): true when it counts.
 */
function counts(row: Props, version: Props | undefined, asOf: ops.AsOf | null): boolean {
  return (
    (version === undefined || quotable(version, asOf)) &&
    (asOf === null || ops.knownBy(fromIso(row.created_at), asOf.known))
  );
}

/**
 * Build the filter that accepts entities of some types, as search and retrieve take them.
 *
 * @param graph (GraphAccess): the graph, for its schema.
 * @param types (readonly string[] | null): the entity types; a schema alias matches its type, and a type its subtypes.
 * @return (((e: Entity) => boolean) | null): the filter, or null to keep every type.
 */
function typeFilter(graph: GraphAccess, types: readonly string[] | null): ((e: Entity) => boolean) | null {
  if (types === null) return null;
  const key = (etype: string): string => ops.entityTypeKey(etype, (t) => canonicalEntityType(t, graph.schema));
  const spelled = types.flatMap((t) => entityTypeSpellings(ops.cleanText(t), graph.schema));
  return typeKeep(key, new Set(spelled.map(key)));
}

/**
 * Join a type filter and a set of ids with evidence from some sources into one seeding filter.
 *
 * @param typed (((e: Entity) => boolean) | null): the type filter, or null.
 * @param sourced (ReadonlySet<string> | null): the ids to accept, or null for all.
 * @return (((e: Entity) => boolean) | null): the filter, or null when neither is set.
 */
function joinKeep(
  typed: ((e: Entity) => boolean) | null,
  sourced: ReadonlySet<string> | null,
): ((e: Entity) => boolean) | null {
  if (sourced === null) return typed;
  return (e) => sourced.has(e.id) && (typed === null || typed(e));
}

/**
 * Apply retrieve's type and source filters to what the walk collected.
 *
 * @param subgraph (Subgraph): the collected entities, relations, preferences, and decisions.
 * @param pinned (ReadonlySet<string>): the entity_ids, always kept.
 * @param typed (((e: Entity) => boolean) | null): the type filter, or null for all types.
 * @param sourced (ReadonlySet<string> | null): the ids with evidence from the kept sources, or null for all.
 * @return (Subgraph): the entities of a kept type with evidence or named by a kept fact, the relations among them and the preferences of them with evidence, and the decisions with evidence.
 */
function kept(
  subgraph: Subgraph,
  pinned: ReadonlySet<string>,
  typed: ((e: Entity) => boolean) | null,
  sourced: ReadonlySet<string> | null,
): Subgraph {
  const allowed = new Set(
    subgraph.entities.filter((e) => pinned.has(e.id) || typed === null || typed(e)).map((e) => e.id),
  );
  const has = (x: { id: string }): boolean => sourced === null || sourced.has(x.id);
  const relations = subgraph.relations.filter((r) => has(r) && allowed.has(r.from_entity) && allowed.has(r.to_entity));
  const preferences = subgraph.preferences.filter((p) => has(p) && allowed.has(p.subject_entity));
  const decisions = subgraph.decisions.filter(has);
  const named = new Set([
    ...relations.flatMap((r) => [r.from_entity, r.to_entity]),
    ...preferences.flatMap((p) => [p.subject_entity, p.value_entity, p.about_entity]),
    ...decisions.flatMap(decisionRefs),
  ]);
  const entities = subgraph.entities.filter(
    (e) => allowed.has(e.id) && (pinned.has(e.id) || named.has(e.id) || has(e)),
  );
  return { entities, relations, preferences, decisions };
}

/**
 * Read the ids of the entities and facts with evidence from some sources, as evidenceSources counts it.
 *
 * @param store (GraphPrimitives): the graph to read.
 * @param ns (string): the namespace to read.
 * @param sourceIds (readonly string[]): the source ids.
 * @param asOf (AsOf | null): the point in time read, or null for now.
 * @return (Promise<Set<string>>): the target ids of that evidence.
 */
async function sourcedIds(
  store: GraphPrimitives,
  ns: string,
  sourceIds: readonly string[],
  asOf: ops.AsOf | null,
): Promise<Set<string>> {
  const rows = await ops.nodesWhere(store, ns, L_EVIDENCE, "source_id", [...sourceIds]);
  const wanted = [...new Set(rows.map((row) => row.source_version as string))];
  const versions = await ops.nodesById(store, ns, L_SOURCE_VERSION, wanted);
  return new Set(
    rows
      .filter((row) => counts(row, versions.get(row.source_version as string), asOf))
      .map((r) => r.target_id as string),
  );
}

/**
 * Set each record's sources: a passage's source, version, its metadata, and the chunk's offsets in the source text, else the sources of its evidence.
 *
 * @param store (GraphPrimitives): the graph to read.
 * @param ns (string): the namespace to read.
 * @param records (ContextRecord[]): the admitted records, updated in place.
 * @param sources (ReadonlyMap<string, ReadonlySet<string>>): the source ids of each fact with evidence, from evidenceSources.
 * @param read (EvidenceRead): the source versions and chunks this read already holds (see collectPassages and choosePassages); only the rest are read.
 * @return (Promise<void>): the records carry source_id, source_version, and source_ids, and passages metadata and offsets.
 */
async function attachSources(
  store: GraphPrimitives,
  ns: string,
  records: ContextRecord[],
  sources: ReadonlyMap<string, ReadonlySet<string>>,
  read: EvidenceRead = newEvidenceRead(),
): Promise<void> {
  const passages = records.filter((r) => r.kind === "passage").map((r) => r.id);
  const chunked = [...new Set(passages.map(versionOfChunk))];
  const versions = heldVersions(read, chunked);
  const missing = chunked.filter((sv) => !read.versions.has(sv));
  for (const [sv, version] of await ops.nodesById(store, ns, L_SOURCE_VERSION, missing)) versions.set(sv, version);
  const unread = passages.filter((id) => !read.chunks.has(id));
  const placed = new Map([...read.chunks, ...(await ops.nodesById(store, ns, L_CHUNK, unread))]);
  for (const record of records) {
    if (record.kind === "passage") {
      record.source_version = versionOfChunk(record.id);
      const version = versions.get(record.source_version);
      record.source_ids = version ? [version.source_id as string] : [];
      const chunk = placed.get(record.id);
      record.metadata = passageMetadata(version);
      record.start_offset = offset(chunk?.start_offset);
      record.end_offset = offset(chunk?.end_offset);
    } else {
      record.source_ids = [...(sources.get(record.id) ?? [])].sort(comparePy);
    }
    record.source_id = record.source_ids[0] ?? null;
  }
}

/**
 * Read a passage's source version metadata, null when it is not stored.
 *
 * @param version (Props | undefined): the stored source version, or undefined when it is gone.
 * @return (JsonObject | null): the metadata.
 */
function passageMetadata(version: Props | undefined): JsonObject | null {
  try {
    return version ? loadsStored<JsonObject>(version, "metadata_json", {}, "object") : null;
  } catch (exc) {
    if (!(exc instanceof StoreError)) throw exc;
    return null;
  }
}

/**
 * Read a stored offset, null when it is not a whole number.
 *
 * @param value (unknown): the stored value.
 * @return (number | null): the offset.
 */
function offset(value: unknown): number | null {
  return Number.isInteger(value) ? (value as number) : null;
}

/**
 * Cut text to its longest prefix, in characters, whose token count fits the budget.
 *
 * @param text (string): the text to cut.
 * @param budget (number): the token budget.
 * @param countTokens ((text: string) => number): the token counter.
 * @return (string): the longest fitting prefix.
 */
function truncate(text: string, budget: number, countTokens: (text: string) => number): string {
  const chars = Array.from(text);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (countTokens(chars.slice(0, mid).join("")) <= budget) lo = mid;
    else hi = mid - 1;
  }
  return chars.slice(0, lo).join("");
}

export type Strategy = (typeof STRATEGIES)[number];

export interface RetrieveOptions {
  /** Entity ids to start from when the query is null. */
  entity_ids?: readonly string[] | null | undefined;
  /** Breadth first, depth first, or personalized PageRank. Defaults to the graph's preset. */
  strategy?: Strategy | null | undefined;
  /** Maximum hops from a seed. */
  depth?: number | undefined;
  /** Maximum seed count when starting from a query. */
  k?: number | undefined;
  /** Maximum number of entities to collect. */
  max_nodes?: number | undefined;
  /** Token budget for the assembled context. */
  budget_tokens?: number | undefined;
  /** Valid time to read. Defaults to the present, or to known_at when supplied. */
  as_of?: DateTimeInput | null | undefined;
  /** Write-time cutoff. Changes recorded after this time are excluded. */
  known_at?: DateTimeInput | null | undefined;
  /** Inclusive start of an event-time range to read instead of as_of. */
  valid_from?: DateTimeInput | null | undefined;
  /** Exclusive end of the event-time range. */
  valid_to?: DateTimeInput | null | undefined;
  /** "overlaps" matches a version valid at some time in the range, "starts" one that took effect in it. */
  valid_mode?: ops.ValidMode | undefined;
  /** A git commit whose indexed code sets known_at, or its nearest indexed ancestor's. */
  at_commit?: string | null | undefined;
  /** Seeding tier. Defaults to the graph's tier. */
  seeds?: SeedTier | null | undefined;
  /** Stop traversal at entities with at least 50 relations, except seeds. */
  skip_hubs?: boolean | undefined;
  /** Include numbered evidence. Pass an integer to set the starting number. */
  numbered?: boolean | number | undefined;
  /** With numbered, number and list only the source passages, so an answer cites source text. */
  number_passages_only?: boolean | undefined;
  /** Context reranking tier. Defaults to the graph's tier. */
  rerank?: RerankTier | null | undefined;
  /** How far a context record that repeats the words of a higher one moves down before the budget, from 0 to 1. */
  diversity?: number | undefined;
  context_format?: ContextFormat | ContextRenderer | undefined;
  /** Give each seed the parts of its score: words (BM25), substring, phrase, and embedding. */
  explain?: boolean | undefined;
  /** The most source passages to quote, 0 for graph records only. */
  max_passages?: number | undefined;
  /** Keep only entities of these types and the relations among them; the walk still passes through others, and entity_ids are always kept. */
  types?: readonly string[] | null | undefined;
  /** Walk and keep only relations of these types. */
  relation_types?: readonly string[] | null | undefined;
  /** Keep only the passages of these sources, and the facts and entities with evidence from them or that a kept fact names. */
  source_ids?: readonly string[] | null | undefined;
}

const RETRIEVE_KEYS = keysOf<RetrieveOptions>({
  entity_ids: true,
  strategy: true,
  depth: true,
  k: true,
  max_nodes: true,
  budget_tokens: true,
  as_of: true,
  known_at: true,
  valid_from: true,
  valid_to: true,
  valid_mode: true,
  at_commit: true,
  seeds: true,
  skip_hubs: true,
  numbered: true,
  number_passages_only: true,
  rerank: true,
  diversity: true,
  context_format: true,
  explain: true,
  max_passages: true,
  types: true,
  relation_types: true,
  source_ids: true,
});

/**
 * Retrieve graph context for a query via keyword seeds, or from given entities, and bounded traversal, optionally ranked by PageRank. Seeding climbs a ladder: "bm25" scores entities lexically, and every chunk in the namespace by BM25, so a fact held only in passage text is quoted; "synonyms" first adds the name of each schema entity type the query names by alias or synonym; "embeddings" also ranks entities by the graph embedder and fuses the two rankings. While fewer than k entities seed, the preferences whose key and the decisions whose title, summary, or rationale holds a query stem seed the entities they name, and those decisions are collected (see recordSeeds). When the query names a seed, the other matched entities that score below the best are weak; when it names none, those matched only on their type are, if another matches on its name or content. The walk and the context take them last (see weakSeeds). When it names no entity, the ends of relations whose type it names, and options.relation_types allows, fill free seed places, up to RELATION_SEEDS (see relationSeeds). Beside any other seed they are weak and do not break ties between equally close relations. With entity_ids, those entities are the seeds at score 1, all of them whatever k is, and their names and aliases rank the passages. With as_of, the graph is read on the valid-time axis: each relation and preference at its version valid then, and an entity when it was stored by then or is named by one of those versions or a decision effective then. Decisions effective by then are kept unless they name an entity not visible then, and passages come from source versions stored by then. With known_at, only what was written by that time counts: later versions, invalidations, certifications, entities, decisions, and source versions are left out, so the read shows what the graph held then.
 *
 * @param graph (GraphAccess): the graph to read.
 * @param query (string | null): the natural-language query to seed from, or null to seed from options.entity_ids.
 * Entities with at least HUB_DEGREE relations reached by the walk are listed in hubs, and a context line through one that is not a seed is marked "(via hub)": a link through a hub is weak evidence of a real connection.
 *
 * @param options (RetrieveOptions): entity_ids, the entities to start from in place of a query (canonicalized as neighbors does; a missing one throws NotFoundError), the strategy and seeding tier (the graph's defaults when null), hop depth, seed count, entity cap, token budget, and as_of, the point in time to read the graph at (no offset means UTC; null for now), known_at, to read only what the graph held at that time (alone, it also sets as_of), valid_from (inclusive) and valid_to (exclusive), to read instead the relation and preference versions valid at some time in that event-time range with passages and decisions as as_of valid_to reads them, valid_mode, "overlaps" or "starts" to keep only the versions that took effect in the range, at_commit, to read the code graph as of a git commit (known_at becomes the end of the last index run with a clean work tree at it, or at its nearest indexed ancestor), skip_hubs, to not walk through hubs other than the seeds, rerank, the tier that reorders the context records before the budget (the graph's when null), and diversity, how far a record that repeats the words of a higher one moves down, from 0 to 1, and explain, to give each seed the parts of its score (see seedParts).
 * @return (RetrievalResult): the seeds, the collected subgraph, the assembled context, and the hubs reached, with context_tokens, omitted_records, and max_nodes_reached.
 */
export async function retrieve(
  graph: GraphAccess,
  query: string | null = null,
  options: RetrieveOptions = {},
): Promise<RetrievalResult> {
  checkOptions("retrieve", options, RETRIEVE_KEYS);
  let entityIds = options.entity_ids ?? null;
  if (query === null && entityIds === null) throw new ValidationError("pass a query or entity_ids", { field: "query" });
  if (query !== null && entityIds !== null) {
    throw new ValidationError("pass a query or entity_ids, not both", { field: "entity_ids" });
  }
  if (entityIds !== null) {
    requireList("entity_ids", entityIds);
    if (!entityIds.length) {
      throw new ValidationError("entity_ids must name at least one entity", { field: "entity_ids" });
    }
    entityIds = [...new Set(entityIds.map(canonicalEntityId))];
  } else if (typeof query !== "string") {
    throw new ValidationError(`query must be a string, got ${typeName(query)}`);
  } else if (!pyStrip(query)) {
    throw new ValidationError("query cannot be empty");
  }
  const { embedder, rerank_embedder, llm_tasks, max_tier: maxTier } = graph.tiers;
  const seeds =
    options.seeds == null ? graph.tiers.seeds : seedTier(options.seeds, embedder, taskCap(llm_tasks.seeds, maxTier));
  const rerank =
    options.rerank == null
      ? graph.tiers.rerank
      : rerankTier(options.rerank, rerank_embedder, taskCap(llm_tasks.rerank, maxTier));
  if (options.strategy != null && typeof options.strategy !== "string") {
    throw new ValidationError(`strategy must be a string, got ${typeName(options.strategy)}`, { field: "strategy" });
  }
  for (const key of ["depth", "k", "max_nodes", "budget_tokens", "max_passages"] as const) {
    if (options[key] !== undefined) requireInt(key, options[key]);
  }
  const filters = {
    types: options.types ?? null,
    relation_types: options.relation_types ?? null,
    source_ids: options.source_ids ?? null,
  };
  requireFilters(filters);
  const skipHubs = options.skip_hubs ?? false;
  requireBool("skip_hubs", skipHubs);
  const explain = options.explain ?? false;
  requireBool("explain", explain);
  const diversity = options.diversity ?? 0;
  requireUnit("diversity", diversity, true, "diversity");
  const numbered = firstNumber(options.numbered ?? false);
  const numberPassagesOnly = options.number_passages_only ?? false;
  requireBool("number_passages_only", numberPassagesOnly);
  const asOf = ops.parseAsOf(options.as_of, options.known_at, options.valid_from, options.valid_to, options.valid_mode);
  const {
    depth = RETRIEVE_DEFAULTS.depth,
    k = RETRIEVE_DEFAULTS.k,
    max_nodes: maxNodes = RETRIEVE_DEFAULTS.max_nodes,
    budget_tokens: budgetTokens = RETRIEVE_DEFAULTS.budget_tokens,
    max_passages: maxPassages = RETRIEVE_DEFAULTS.max_passages,
  } = options;
  const strategy = (options.strategy ?? graph.tiers.strategy).toLowerCase();
  if (!(STRATEGIES as readonly string[]).includes(strategy)) {
    throw new ValidationError(`strategy must be one of ${STRATEGIES.join(", ")}, got ${pyRepr(strategy)}`, {
      field: "strategy",
    });
  }
  const bounds = [
    ["depth", depth, 0],
    ["k", k, 1],
    ["max_nodes", maxNodes, 1],
    ["budget_tokens", budgetTokens, 1],
    ["max_passages", maxPassages, 0],
  ] as const;
  for (const [name, value, least] of bounds) {
    if (value < least) throw new ValidationError(`${name} must be >= ${least}, got ${value}`, { field: name });
  }
  const ranking = {
    numbered,
    numberPassagesOnly,
    rerank,
    diversity,
    explain,
    maxPassages,
    types: filters.types,
    sourceIds: filters.source_ids,
  };
  const follow =
    filters.relation_types && new Set(filters.relation_types.flatMap((t) => [...relationTypeForms(t, graph.schema)]));
  const opts = { entityIds, strategy, depth, k, maxNodes, budgetTokens, asOf, seeds, skipHubs, follow, ...ranking };
  const { context_format: format = "prompt" } = options;
  validateContextFormat(format);
  return flagsPartial(() =>
    graph.read(async (store, ns) =>
      run(graph, store, ns, query, {
        ...opts,
        asOf: await readAtCommit(store, ns, asOf, options, graph.heldSchedule()),
        format,
      }),
    ),
  );
}

interface RunOptions {
  entityIds: readonly string[] | null;
  strategy: string;
  depth: number;
  k: number;
  maxNodes: number;
  budgetTokens: number;
  asOf: ops.AsOf | null;
  seeds: SeedTier;
  skipHubs: boolean;
  numbered: number;
  numberPassagesOnly: boolean;
  rerank: string;
  diversity: number;
  explain: boolean;
  format: ContextFormat | ContextRenderer;
  maxPassages: number;
  types: readonly string[] | null;
  follow: Set<string> | null;
  sourceIds: readonly string[] | null;
}

/**
 * Validate each filter list given to search or retrieve: a list of strings that names at least one.
 *
 * @param filters (Record<string, readonly string[] | null>): each filter by its option name, null when not given.
 */
function requireFilters(filters: Record<string, readonly string[] | null>): void {
  for (const [name, given] of Object.entries(filters)) {
    if (given === null) continue;
    requireList(name, given);
    if (!given.length) {
      throw new ValidationError(`${name} must name at least one ${name.slice(0, -1).replace("_", " ")}`, {
        field: name,
      });
    }
  }
}

/**
 * Read retrieve's numbered option as the number of the first context record.
 *
 * @param numbered (unknown): true to number from 1, false for no numbers, or a whole number to start from.
 * @return (number): the first number, or 0 for no numbering.
 */
function firstNumber(numbered: unknown): number {
  if (typeof numbered === "boolean") return numbered ? 1 : 0;
  requireInt("numbered", numbered);
  if (numbered < 1) throw new ValidationError(`numbered must be >= 1, got ${numbered}`, { field: "numbered" });
  return numbered;
}

/**
 * Read the entities a retrieve starts from by id, each a seed at full score.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param entityIds (string[]): the canonical entity ids, in the order to keep them.
 * @param asked (ops.AsOf | null): the requested time, or null for a default read.
 * @param valid (Preference[] | null): the preference versions valid at asked.
 * @return ([Entity, number][]): each visible entity with score 1; throws NotFoundError for the first missing id.
 */
async function idSeeds(
  store: GraphPrimitives,
  ns: string,
  entityIds: readonly string[],
  asked: ops.AsOf | null,
  valid: Preference[] | null,
): Promise<[Entity, number][]> {
  const known = new Map<string, Entity>();
  await load(store, ns, known, entityIds);
  const missing = entityIds.find((eid) => !known.has(eid));
  if (missing !== undefined) throw await ops.missingEntity(store, ns, missing);
  if (asked !== null) {
    const visible = await visibleAt(store, ns, known.values(), asked, valid ?? []);
    entityIds = entityIds.filter((eid) => visible.has(eid));
  }
  return entityIds.map((eid) => [known.get(eid) as Entity, 1]);
}

/**
 * Seed, traverse, collect, and assemble the context, with validated options.
 *
 * @param graph (GraphAccess): the graph, for its schema and embedder.
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace.
 * @param query (string | null): the query, or null to seed from opts.entityIds.
 * @param opts (RunOptions): the validated options.
 * @return (RetrievalResult): the retrieval result.
 */
async function run(
  graph: GraphAccess,
  store: GraphPrimitives,
  ns: string,
  query: string | null,
  opts: RunOptions,
): Promise<RetrievalResult> {
  const { entityIds, strategy, depth, k, maxNodes, budgetTokens, asOf, seeds, skipHubs } = opts;
  const { numbered, numberPassagesOnly, rerank, diversity, explain, format, maxPassages, follow, sourceIds } = opts;
  const { contextTokens: countTokens } = await loadTokenizer();
  const asked = ops.explicit(asOf);
  const valid = asked === null ? null : await ops.preferencesAsOf(store, ns, asked);
  const typed = typeFilter(graph, opts.types);
  const sourced = sourceIds === null ? null : await sourcedIds(store, ns, sourceIds, asOf);
  let seedsScored: [Entity, number][];
  let matched: DecisionTrace[] = [];
  let weak = new Set<string>();
  let first: string[] = [];
  let heldWords = new Set<string>();
  let queryTokens: Set<string>;
  let seeded: string;
  let topic = query ?? "";
  const ranked = new Map<string, Map<string, number>>();
  let seedTokens = new Set<string>();
  if (query === null) {
    seedsScored = await idSeeds(store, ns, entityIds ?? [], asked, valid);
    topic = seedsScored.flatMap(([e]) => [e.name, ...e.aliases]).join(" ");
    queryTokens = tokens(topic);
    seeded = "entity_ids";
  } else {
    queryTokens = searchTokens(codeWords(query));
    [seedsScored, seeded, seedTokens] = await seed(
      graph,
      store,
      ns,
      query,
      k,
      seeds,
      asked,
      valid,
      null,
      false,
      ranked,
      true,
    );
    heldWords = new Set(seedsScored.map(([e]) => e.id));
    const named = namedSeeds(seedsScored, queryTokens, shortTokens(query));
    weak = weakSeeds(seedsScored, seeded, named, seedTokens);
    [seedsScored, matched] = await recordSeeds(store, ns, queryTokens, seedsScored, k, asOf, asked, valid);
    if (!named.size) {
      const ends = await relationSeeds(
        graph,
        store,
        ns,
        query,
        queryTokens,
        seedsScored,
        k,
        seeds !== "bm25",
        asOf,
        asked,
        valid,
        follow,
      );
      if (seedsScored.length) {
        weak = new Set([...weak, ...ends.map(([e]) => e.id)]);
        first = seedsScored.map(([e]) => e.id);
      }
      seedsScored = [...seedsScored, ...ends];
    }
  }
  const seedIds = seedsScored.map(([e]) => e.id);
  if (!first.length) first = seedIds;
  const known = new Map(seedsScored.map(([e]) => [e.id, e]));

  const walk = strategy === "dfs" ? "dfs" : "bfs";
  const pool = Math.max(maxNodes, Math.min(MAX_POOL, maxNodes * POOL_FACTOR));
  const cap = strategy === "ppr" ? pool : maxNodes;
  const prefetchLimit = walk === "bfs" ? cap : pool;
  const terms = stemSet(queryTokens);
  let [dist, relations, hubs, reached] = await traverse(
    store,
    ns,
    seedIds,
    walk,
    depth,
    cap,
    prefetchLimit,
    asOf,
    skipHubs,
    true,
    terms,
    weak,
    follow,
  );
  const late = new Set([...dist].filter(([, d]) => d > depth).map(([id]) => id));
  if (strategy === "ppr") {
    const seedSet = new Set(seedIds);
    const blocked = new Set(skipHubs ? [...hubs].filter((h) => !seedSet.has(h)) : []);
    const restarts = seedsScored.map(([e, score]): [Entity, number] => [
      e,
      weak.has(e.id) ? score * WEAK_RESTART : score,
    ]);
    const ranked = pprRank(restarts, dist.keys(), relations, blocked);
    reached ||= ranked.size > maxNodes;
    dist = new Map([...ranked].filter(([, rank]) => rank < maxNodes));
    relations = within(relations, dist);
  }

  let [, [decisions, stepped], preferences] = await Promise.all([
    load(store, ns, known, dist.keys()),
    collectDecisions(store, ns, new Set(relations.map((r) => r.id)), dist, asOf),
    collectPreferences(store, ns, dist.keys(), valid, asOf),
  ]);
  let entities = [...dist.keys()].flatMap((eid) => known.get(eid) ?? []);
  if (asked !== null) entities = await ops.entitiesAsOf(store, ns, entities, asked);

  const collected = new Set(decisions.map((d) => d.id));
  decisions = [...decisions, ...matched.filter((d) => !collected.has(d.id))];
  if (asked !== null && valid !== null && decisions.length) {
    decisions = await visibleDecisions(store, ns, known, decisions, asked, valid);
  }
  const named = decisions.filter((d) => !stepped.has(d.id)).slice(0, maxNodes);
  const capped = new Set([...stepped, ...named.map((d) => d.id)]);
  decisions = decisions.filter((d) => capped.has(d.id));
  if (typed !== null || sourced !== null) {
    ({ entities, relations, preferences, decisions } = kept(
      { entities, relations, preferences, decisions },
      new Set(entityIds ?? []),
      typed,
      sourced,
    ));
    dist = new Map(entities.map((e) => [e.id, dist.get(e.id)!]));
  }
  const shown = new Map(entities.map((e) => [e.id, e]));
  const read = newEvidenceRead();
  const textsRead = new Map<string, Array<[string, string, string]>>();
  const quotedFrom = sourceIds && new Set(sourceIds);
  let meaning: Meaning | null = null;
  if (rerank === "embeddings" && query !== null) {
    meaning = { embedder: graph.tiers.rerank_embedder!, target: [], near: new Map() };
  }
  const idf = new Map<string, number>();
  let passages = new Map<string, string>();
  const judged = new Map<string, boolean>();
  const superseded = (): Set<string> => new Set([...judged].filter(([, late]) => late).map(([cid]) => cid));
  if (maxPassages) {
    const backing = new Map<string, Map<string, Set<string>>>();
    const retired = new Map([...relations, ...preferences].map((x) => [x.id, false]));
    const judge = (cids: string[]): Promise<Set<string>> =>
      supersededPassages(store, ns, cids, asOf, backing, retired, read, textsRead);
    if (query === null) {
      const facts = factRanks({ relations, preferences, decisions }, dist);
      const args = [read, textsRead, quotedFrom, facts] as const;
      const behind = await collectPassages(store, ns, entities, dist, queryTokens, asOf, ...args);
      passages = await currentFirst(behind, judge, judged, maxPassages);
    } else {
      const pick = (found: Copies[], more: () => Promise<Copies[]>) =>
        currentFirst(found, judge, judged, maxPassages, more);
      passages = await lookAgain(() =>
        choosePassages(store, ns, query, queryTokens, asOf, quotedFrom, read, pick, meaning, idf),
      );
    }
  }
  const names = new Map(entities.map((e) => [e.id, displayName(e)]));
  const mentioned = new Set<string>();
  for (const p of preferences)
    for (const x of [p.subject_entity, p.value_entity, p.about_entity]) if (x) mentioned.add(x);
  for (const d of decisions) for (const x of [d.outcome_entity, ...d.alternative_entities]) if (x) mentioned.add(x);
  await load(
    store,
    ns,
    known,
    [...mentioned].filter((eid) => !names.has(eid)),
  );
  for (const eid of mentioned) {
    const entity = known.get(eid);
    if (!names.has(eid) && entity !== undefined) names.set(eid, displayName(entity));
  }
  if (asked !== null) preferences = preferences.filter((p) => names.has(p.subject_entity) && names.has(p.value_entity));
  const subgraph = { entities, relations, preferences, decisions };
  hubs = new Set([...hubs].filter((h) => dist.has(h)));
  const seedSet = new Set(seedIds);
  const marked = new Set([...hubs].filter((h) => !seedSet.has(h)));
  const untyped = new Map(entities.map((e) => [e.id, entityLine(e, false)]));
  const order =
    rerank === "off" && !diversity
      ? null
      : (records: ContextRecord[]) => rerankRecords(graph, rerank, diversity, topic, untyped, meaning, records);
  let checked = [...preferences, ...decisions, ...(order === null ? [] : relations)].map((x) => x.id);
  const unread = new Set(order === null ? relations.map((r) => r.id) : []);
  const [stored, sources] = await Promise.all([
    conflictsAt(store, ns, graph.caps(), relations, asOf),
    evidenceSources(store, ns, checked, asOf, read),
  ]);
  const unsourced = new Set(checked.filter((id) => !sources.has(id)));
  const conflicts = [...stored, ...preferenceConflicts(preferences)].sort(byEndpoint);
  let spare: Set<string>;
  let prompt: string;
  let admitted: ContextRecord[];
  let cuts: Map<string, Props>;
  for (let tries = 0; ; tries++) {
    spare = new Set();
    cuts = new Map(read.chunks);
    const decided = new Set<string>();
    [prompt, admitted] = await assemble(
      passages,
      subgraph,
      names,
      dist,
      budgetTokens,
      countTokens,
      marked,
      numbered,
      order,
      weak.has(first[0] ?? "") ? [...first].sort((a, b) => Number(weak.has(a)) - Number(weak.has(b))) : first,
      new Set(conflicts.flatMap((c) => c.relations)),
      unsourced,
      terms,
      late,
      superseded(),
      numberPassagesOnly,
      spare,
      idf,
      cuts,
      decided,
    );
    checked = [...unread].filter((id) => tries === 2 || decided.has(id));
    const found = checked.length ? await evidenceSources(store, ns, checked, asOf, read) : new Map();
    for (const id of checked) {
      unread.delete(id);
      if (found.has(id)) sources.set(id, found.get(id)!);
      else unsourced.add(id);
    }
    if (found.size === checked.length) break;
  }
  read.chunks = cuts;
  const shownEntities = admitted.filter((r) => r.kind === "entity").map((r) => r.id);
  for (const [id, found] of await evidenceSources(store, ns, shownEntities, asOf, read)) sources.set(id, found);
  await attachSources(store, ns, admitted, sources, read);
  const [context, records] = fitContext(
    format,
    { subgraph, records: admitted },
    prompt,
    budgetTokens,
    Math.floor((budgetTokens * PASSAGE_BUDGET_PERCENT) / 100),
    spare,
    countTokens,
  );
  const evidence = records.flatMap(({ score: _, n, ...rest }) => (n === null ? [] : [{ n, ...rest }]));

  log(
    `retrieve: ${seedIds.length} seeds, ${entities.length} entities, ${relations.length} relations, ${passages.size} passages`,
    "debug",
  );
  const reason: RetrievalReason | null = records.length
    ? null
    : seedsScored.length
      ? "no_visible_context"
      : query === null
        ? "stored_later"
        : await emptyReason(store, ns, await unseeded(graph, store, ns, query, seeds, asked));
  const similar = reason === "empty_graph" ? ops.similarNamespaces(ns, await ops.listNamespaces(store)) : [];
  return {
    reason,
    query: query ?? "",
    strategy,
    seeds: seedsScored.map(([e, score]) => ({
      id: e.id,
      score,
      matched: heldWords.has(e.id) ? seedMatched(e, seedTokens, shortTokens(query ?? "")) : [],
      entity: shown.get(e.id) ?? e,
      ...(explain ? { parts: seedParts(e, ranked, seedTokens, shortTokens(query ?? "")) } : {}),
    })),
    subgraph,
    context,
    tiers: { seeds: seeded, traversal: strategy, rerank },
    hubs: [...hubs].sort(comparePy),
    context_records: records,
    conflicts,
    ...(numbered ? { evidence } : {}),
    ...(similar.length ? { similar } : {}),
    context_tokens: context ? countTokens(context) : 0,
    omitted_records:
      passages.size +
      relations.length +
      preferences.length +
      decisions.length +
      entities.filter((e) => !e.placeholder).length -
      records.length,
    ...(reached ? { max_nodes_reached: true } : {}),
  };
}

export type SearchKind = (typeof KINDS)[number];

export interface SearchOptions {
  types?: readonly string[] | null | undefined;
  kinds?: readonly SearchKind[] | null | undefined;
  k?: number | undefined;
  seeds?: SeedTier | null | undefined;
  rerank?: RerankTier | null | undefined;
  as_of?: DateTimeInput | null | undefined;
  known_at?: DateTimeInput | null | undefined;
  valid_from?: DateTimeInput | null | undefined;
  valid_to?: DateTimeInput | null | undefined;
  valid_mode?: ops.ValidMode | undefined;
  /** Give each hit the parts of its score: words (BM25), substring, phrase, embedding, and rerank. */
  explain?: boolean | undefined;
  source_ids?: readonly string[] | null | undefined;
}

const SEARCH_KEYS = keysOf<SearchOptions>({
  types: true,
  kinds: true,
  k: true,
  seeds: true,
  rerank: true,
  as_of: true,
  known_at: true,
  valid_from: true,
  valid_to: true,
  valid_mode: true,
  explain: true,
  source_ids: true,
});

/**
 * List the query tokens a hit holds: by stem among its tokens, or as a substring as the grep boost counts.
 *
 * @param found (Set<string>): the query tokens.
 * @param folded (string): the hit's folded text, or "" to skip substrings.
 * @param stems (Set<string> | Map<string, number>): the stems of the hit's tokens.
 * @return (string[]): the matched tokens, sorted.
 */
function matched(found: Set<string>, folded: string, stems: Set<string> | Map<string, number>): string[] {
  return [...found].filter((t) => stems.has(stem(t)) || grepScore(new Set([t]), folded)).sort(comparePy);
}

/**
 * Count each lone unspaced-script character a chunk holds, inside longer runs too, in the form its tokens have.
 *
 * @param lone (string[]): the characters to count.
 * @param said (ReadonlySet<string> | ReadonlyMap<string, number>): the chunk's stems.
 * @param text (string): the chunk's text.
 * @param identity (string): the chunk's section and text.
 * @return (Array<[string, number]>): the count of each one held; a kanji in a chunk with kana counts only where it stands alone between non-kanji characters.
 */
function loneCounts(
  lone: string[],
  said: ReadonlySet<string> | ReadonlyMap<string, number>,
  text: string,
  identity: string,
): Array<[string, number]> {
  const [folded, body] = [plain(identity), plain(text)];
  const kana = HIRAGANA.test(body);
  return lone
    .filter((t) => holds([t], said, body))
    .map((t) => {
      const alone = kana && LONE_HAN.test(t);
      const count = alone
        ? (folded.match(HAN_RUN) ?? []).filter((run) => run === t).length
        : folded.split(t).length - 1;
      return [t, Math.max(count, 1)];
    });
}

/**
 * List the query stems that are one unspaced-script character, which a word index cannot find inside longer runs.
 *
 * @param terms (Iterable<string>): the query stems.
 * @return (string[]): the characters.
 */
function loneTerms(terms: Iterable<string>): string[] {
  return [...terms].filter((t) => cpLen(t) === 1 && UNSPACED.test(t));
}

/**
 * Tokenize a chunk as passageDoc does, with loneCounts of the query's lone characters.
 *
 * @param lone (string[]): the characters, from loneTerms.
 * @param section (string): the chunk's section, or "".
 * @param text (string): the chunk's stripped text.
 * @return (PassageDoc): the chunk's token count, stem counts, and stem ids in text order.
 */
function loneDoc(lone: string[], section: string, text: string): PassageDoc {
  const doc = passageDoc(section, text);
  const extra = lone.length ? loneCounts(lone, doc[1], text, `${section}\n${text}`) : [];
  return extra.length ? [doc[0], new Map([...doc[1], ...extra]), doc[2]] : doc;
}

/**
 * Score every quotable chunk in the namespace by BM25 against the query, one hit per text at its lowest chunk id.
 *
 * A lone unspaced-script query character counts once for each time a chunk holds it, as holds finds it.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace.
 * @param queryTokens (Set<string>): the query tokens.
 * @param k (number): the most passages to keep.
 * @param asOf (AsOf | null): read only the source versions quotable at this time, as retrieve does.
 * @param pairs (Array<[string, string]>): the query's adjacent stem pairs, from queryPairs, for the phrase bonus.
 * @param explain (boolean): give each hit the BM25 and phrase parts of its score.
 * @param sources (ReadonlySet<string> | null): read only the versions of these sources, or null for all.
 * @param link (boolean): raise the passages that names link to the best ones.
 * @return (SearchHit[]): the best k passage hits, ties by chunk id.
 */
async function passageHits(
  store: GraphPrimitives,
  ns: string,
  queryTokens: Set<string>,
  k: number,
  asOf: ops.AsOf | null,
  pairs: Array<[string, string]> = [],
  explain = false,
  sources: ReadonlySet<string> | null = null,
  link = false,
): Promise<SearchHit[]> {
  const terms = stemSet(queryTokens);
  if (link) {
    return lookAgain(async () => {
      const [source, index] = await passageSource(store, ns, terms, asOf, sources);
      return indexedHits(store, ns, index, queryTokens, k, pairs, explain, source);
    });
  }
  const lone = loneTerms(terms);
  const ranked = await lookAgain(async () => {
    const index = lone.length || sources !== null ? null : await passageIndex(store, ns, terms, asOf);
    return index && indexedHits(store, ns, index, queryTokens, k, pairs, explain);
  });
  if (ranked !== null) return ranked;
  let stats: CorpusStats | null = null;
  const found = new Map<string, [string, SearchPassage, PassageDoc]>();
  const seenTexts = new Set<string>();
  for await (const page of ops.scanNodes(store, ns, L_SOURCE_VERSION)) {
    const kept = page.filter((v) => quotable(v, asOf) && (sources === null || sources.has(v.source_id as string)));
    const versions = new Map(kept.map((v) => [v.id as string, v]));
    const docs: PassageDoc[] = [];
    for (const [sv, chunks] of await chunkTexts(store, ns, [...versions.keys()])) {
      for (const [section, text, cid] of chunks) {
        const doc = loneDoc(lone, section, text);
        const identity = `${section}\n${text}`;
        if (!seenTexts.has(identity)) {
          docs.push(doc);
          seenTexts.add(identity);
        }
        if (![...terms].some((t) => doc[1].has(t))) continue;
        const kept = found.get(text);
        if (!kept || comparePy(cid, kept[0]) < 0) {
          const source = versions.get(sv)!.source_id as string;
          found.set(text, [cid, { source_id: source, source_version: sv, section, text }, doc]);
        }
      }
    }
    stats = countStats(terms, docs, stats);
  }
  if (stats === null) return [];
  const [idf, avgdl] = passageWeights(stats);
  const hits = [...found.values()].map(([id, passage, doc]): SearchHit => {
    const [score, words, phrase] = passageScore(terms, pairs, idf, doc, avgdl);
    const hit: SearchHit = {
      kind: "passage",
      id,
      score,
      matched: matched(queryTokens, "", doc[1]),
      entity: null,
      passage,
    };
    if (explain) hit.parts = { words, substring: 0, phrase, link: 0, embedding: null, rerank: null };
    return hit;
  });
  return hits.sort((a, b) => b.score - a.score || comparePy(a.id, b.id)).slice(0, k);
}

/**
 * Rank the entities and source passages that match a query, without walking the graph or building context: the seeding ladder recalls entities, BM25 over chunk text recalls passages, and the rerank tier reorders the hits.
 *
 * @param graph (GraphAccess): the graph to read.
 * @param query (string): the query.
 * @param options (SearchOptions): types (keep only these entity types; a schema alias matches its type, and a type its subtypes), kinds ("entity", "passage", or both by default), k (the most hits, 20 by default), seeds and rerank (the graph's tiers when null), as_of, known_at, valid_from, valid_to, and valid_mode, read as retrieve reads them, and explain, to give each hit the parts of its score, the rerank score among them.
 * @return (SearchResult): the hits as {kind, id, score, matched, entity, passage}, with via on a passage raised by a linked name, best first, ties by id, and the tiers that ran.
 */
export async function search(graph: GraphAccess, query: string, options: SearchOptions = {}): Promise<SearchResult> {
  checkOptions("search", options, SEARCH_KEYS);
  if (typeof query !== "string") throw new ValidationError(`query must be a string, got ${typeName(query)}`);
  if (!pyStrip(query)) throw new ValidationError("query cannot be empty");
  const types = options.types ?? null;
  const kinds = options.kinds ?? null;
  const sourceIds = options.source_ids ?? null;
  requireFilters({ types, kinds, source_ids: sourceIds });
  const wrong = (kinds ?? []).find((kind) => !(KINDS as readonly string[]).includes(kind));
  if (wrong !== undefined) {
    throw new ValidationError(`kinds must be entity or passage, got ${pyRepr(wrong)}`, { field: "kinds" });
  }
  const k = options.k ?? RETRIEVE_DEFAULTS.k;
  requireInt("k", k);
  if (k < 1) throw new ValidationError(`k must be >= 1, got ${k}`, { field: "k" });
  const explain = options.explain ?? false;
  requireBool("explain", explain);
  const { embedder, rerank_embedder, llm_tasks, max_tier: maxTier } = graph.tiers;
  const seeds =
    options.seeds == null ? graph.tiers.seeds : seedTier(options.seeds, embedder, taskCap(llm_tasks.seeds, maxTier));
  const rerank =
    options.rerank == null
      ? graph.tiers.rerank
      : rerankTier(options.rerank, rerank_embedder, taskCap(llm_tasks.rerank, maxTier));
  const given = ops.parseAsOf(
    options.as_of,
    options.known_at,
    options.valid_from,
    options.valid_to,
    options.valid_mode,
  );
  const wanted = kinds ?? KINDS;
  return graph.read(async (store, ns) => {
    const asOf = await ops.readAtHeld(store, ns, given, graph.heldSchedule());
    let hits: SearchHit[] = [];
    let tier = "bm25";
    if (wanted.includes("entity")) {
      const asked = ops.explicit(asOf);
      const valid = asked === null ? null : await ops.preferencesAsOf(store, ns, asked);
      const sourced = sourceIds === null ? null : await sourcedIds(store, ns, sourceIds, asOf);
      const keep = joinKeep(typeFilter(graph, types), sourced);
      const ranked = new Map<string, Map<string, number>>();
      const [scored, ran, found] = await seed(graph, store, ns, query, k, seeds, asked, valid, keep, true, ranked);
      tier = ran;
      for (const [entity, score] of scored) {
        const [folded, doc] = entityDoc(entity);
        const hit: SearchHit = {
          kind: "entity",
          id: entity.id,
          score,
          matched: matched(found, folded, stemSet(doc)),
          entity,
          passage: null,
        };
        if (explain) hit.parts = seedParts(entity, ranked, found, shortTokens(query));
        hits.push(hit);
      }
    }
    if (wanted.includes("passage")) {
      const words = searchTokens(codeWords(query));
      const pairs = queryPairs(query, stemSet(words));
      const quotedFrom = sourceIds && new Set(sourceIds);
      const alone = !wanted.includes("entity");
      hits.push(...(await passageHits(store, ns, words, k, asOf, pairs, explain, quotedFrom, alone)));
    }
    if (rerank !== "off" && hits.length) {
      const texts = hits.map((h) => (h.entity ? entityText(h.entity) : h.passage!.text));
      const scores = await rerankScores(graph, rerank, query, texts);
      hits = hits.map((h, i) => ({
        ...h,
        score: scores[i]!,
        ...(h.parts ? { parts: { ...h.parts, rerank: scores[i]! } } : {}),
      }));
    }
    hits.sort((a, b) => b.score - a.score || comparePy(a.id, b.id));
    return {
      query,
      hits: hits.slice(0, k),
      tiers: { seeds: tier, rerank },
      reason: hits.length ? null : await emptyReason(store, ns, searchable(query) ? "no_matches" : "no_terms"),
    };
  });
}

export const DIRECTIONS = ["out", "in", "both"] as const;

export type Direction = (typeof DIRECTIONS)[number];

export const MAX_DEPTH = 4;

export const MAX_TERMS = 1000;

export const MAX_TERM_CHARS = 500;

export const NEIGHBORS_DEFAULTS = { depth: 1, direction: "both", limit: 100 } as const;

export const PATH_DEFAULTS = { max_depth: MAX_DEPTH, direction: "both" } as const;

export interface NeighborsOptions {
  depth?: number | undefined;
  direction?: Direction | null | undefined;
  types?: readonly string[] | null | undefined;
  limit?: number | undefined;
  as_of?: DateTimeInput | null | undefined;
  known_at?: DateTimeInput | null | undefined;
  valid_from?: DateTimeInput | null | undefined;
  valid_to?: DateTimeInput | null | undefined;
  valid_mode?: ops.ValidMode | undefined;
  at_commit?: string | null | undefined;
}

const NEIGHBORS_KEYS = keysOf<NeighborsOptions>({
  depth: true,
  direction: true,
  types: true,
  limit: true,
  as_of: true,
  known_at: true,
  valid_from: true,
  valid_to: true,
  valid_mode: true,
  at_commit: true,
});

export interface FindPathOptions {
  max_depth?: number | undefined;
  direction?: Direction | null | undefined;
  types?: readonly string[] | null | undefined;
  as_of?: DateTimeInput | null | undefined;
  known_at?: DateTimeInput | null | undefined;
}

const PATH_KEYS = keysOf<FindPathOptions>({
  max_depth: true,
  direction: true,
  types: true,
  as_of: true,
  known_at: true,
});

type Step = [Relation, "out" | "in", string];

/**
 * Validate the hop bound of neighbors or findPath.
 *
 * @param name (string): the argument name, for the message.
 * @param value (unknown): the hop bound.
 */
export function requireHops(name: string, value: unknown): asserts value is number {
  requireInt(name, value);
  if (value < 1 || value > MAX_DEPTH) {
    throw new ValidationError(`${name} must be between 1 and ${MAX_DEPTH}, got ${value}`, { field: name });
  }
}

/**
 * Validate a walk's direction and turn the relation types it follows into stored type names.
 *
 * @param direction (unknown): "out", "in", or "both".
 * @param types (readonly string[] | null): the relation types to follow, or null for every type.
 * @param schema (ParsedSchema | null): the active schema; a type or alias follows its type and every alias of it.
 * @return (Set<string> | null): the normalized relation types, or null for every type.
 */
export function followed(
  direction: unknown,
  types: readonly string[] | null,
  schema: ParsedSchema | null,
): Set<string> | null {
  if (!(DIRECTIONS as readonly unknown[]).includes(direction)) {
    throw new ValidationError(`direction must be one of ${DIRECTIONS.join(", ")}, got ${pyRepr(direction)}`, {
      field: "direction",
    });
  }
  if (types === null) return null;
  requireList("types", types);
  if (!types.length) throw new ValidationError("types must name at least one relation type", { field: "types" });
  return new Set(types.flatMap((t) => [...relationTypeForms(t, schema)]));
}

/**
 * Yield the relations a walk may follow from one entity, with the entity each leads to and the way it is walked.
 *
 * @param relations (Relation[]): the entity's adjacent relations.
 * @param node (string): the entity id.
 * @param direction (Direction): "out" follows relations from the entity, "in" relations to it, "both" either.
 * @param types (Set<string> | null): the relation types to follow, or null for every type.
 * @return (Generator<[Relation, string, "out" | "in"]>): each relation, the other entity id, and "out" or "in".
 */
function* steps(
  relations: Relation[],
  node: string,
  direction: Direction,
  types: Set<string> | null,
): Generator<[Relation, string, "out" | "in"]> {
  for (const rel of relations) {
    if (types !== null && !types.has(rel.type)) continue;
    if (rel.from_entity === node && direction !== "in") yield [rel, rel.to_entity, "out"];
    else if (rel.to_entity === node && direction !== "out") yield [rel, rel.from_entity, "in"];
  }
}

/**
 * Read the entity a walk starts or ends at.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param eid (string): the canonical entity id.
 * @param asOf (AsOf | null): when explicit, require the entity to be visible at that point in time.
 * @return (Entity): the entity; throws NotFoundError when it does not exist or is not visible at asOf.
 */
export async function endpoint(
  store: GraphPrimitives,
  ns: string,
  eid: string,
  asOf: ops.AsOf | null = null,
): Promise<Entity> {
  const entity = await ops.getEntity(store, ns, eid);
  if (entity === null) throw await ops.missingEntity(store, ns, eid);
  const asked = ops.explicit(asOf);
  const hidden =
    asked !== null &&
    (asked.window
      ? !ops.knownBy(entity.created_at, asked.known)
      : !(await visibleIds(store, ns, [entity], asked)).has(eid));
  if (hidden) {
    throw await ops.missingEntity(store, ns, eid);
  }
  return entity;
}

/**
 * Load entities in order until count of them are found, skipping any that were deleted.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param known (Map<string, Entity>): the entities loaded so far, by id, updated in place.
 * @param eids (string[]): the candidate entity ids, in the order to keep them.
 * @param count (number): the most entities to keep.
 * @return (string[]): up to count stored entity ids, in that order.
 */
async function firstStored(
  store: GraphPrimitives,
  ns: string,
  known: Map<string, Entity>,
  eids: string[],
  count: number,
): Promise<string[]> {
  const stored: string[] = [];
  let position = 0;
  while (stored.length < count && position < eids.length) {
    const batch = eids.slice(position, position + count - stored.length);
    position += batch.length;
    await load(store, ns, known, batch);
    for (const eid of batch) if (known.has(eid)) stored.push(eid);
  }
  return stored;
}

interface Walk {
  entities: Entity[];
  dist: Map<string, number>;
  walked: Map<string, Relation>;
  via: Map<string, Relation>;
  truncated: boolean;
}

/**
 * Find the steps between a type and its constructor, and between a type with none of its own and its base.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param level (string[]): the entity ids to step from.
 * @param adjacency (Map<string, Relation[]>): their adjacent relations, read in the walk's direction.
 * @param known (Map<string, Entity>): the entities loaded so far, by id, updated in place.
 * @param dist (Map<string, number>): the entities already reached, which are skipped.
 * @param direction (Direction): "in" or "out".
 * @param asOf (AsOf | null): the time to read the graph at, or null for now.
 * @param bridge (Bridge): the relations to step over.
 * @return (Array<[Relation, string]>): each relation to follow and the entity it leads to.
 */
async function bridged(
  store: GraphPrimitives,
  ns: string,
  level: string[],
  adjacency: Map<string, Relation[]>,
  known: Map<string, Entity>,
  dist: Map<string, number>,
  direction: Direction,
  asOf: ops.AsOf | null,
  bridge: Bridge,
): Promise<Array<[Relation, string]>> {
  const [holds, builds, extend, passes] = bridge;
  const holdsFor = (check: Bridge[1], rel: Relation) => {
    const [from, to] = [known.get(rel.from_entity), known.get(rel.to_entity)];
    return from !== undefined && to !== undefined && check(from, to);
  };
  const near = level.flatMap((node) =>
    [...steps(adjacency.get(node) ?? [], node, direction, new Set([holds, extend]))]
      .filter(([, other]) => !dist.has(other))
      .map(([rel, other]): [Relation, string] => [rel, other]),
  );
  await load(
    store,
    ns,
    known,
    near.map(([, other]) => other),
  );
  const links = near.filter(([rel]) => holdsFor(rel.type === holds ? builds : passes, rel));
  const subs = [...new Set(links.filter(([rel]) => rel.type === extend).map(([rel]) => rel.from_entity))];
  const members = direction === "out" ? adjacency : await neighbors(store, ns, subs, asOf, "out");
  const held = subs.flatMap((sub) => (members.get(sub) ?? []).filter((rel) => rel.type === holds));
  await load(
    store,
    ns,
    known,
    held.map((rel) => rel.to_entity),
  );
  const own = new Set(held.filter((rel) => holdsFor(builds, rel)).map((rel) => rel.from_entity));
  return links.filter(([rel]) => rel.type === holds || !own.has(rel.from_entity));
}

/**
 * Walk breadth first from some entities with one batched adjacency read per hop, keeping the nearest, then by id.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param starts (Entity[]): the distinct entities to start from.
 * @param depth (number | null): the most hops, or null to walk until nothing new is reached.
 * @param direction (Direction): "out", "in", or "both".
 * @param types (Set<string> | null): the relation types to follow, or null for every type.
 * @param limit (number): the most entities to reach, not counting the starts.
 * @param asOf (AsOf | null): the valid time to read the graph at, and the time it knew it by, or null for now.
 * @param bridge (Bridge | null): the relations that lead through a constructor, also followed, or null for none.
 * @param keep (((entity: Entity) => boolean) | null): return, and count toward limit, only the entities reached that pass this check, while still walking through the others, or null for all.
 * @return (Walk): the starts and the entities reached in order, each one's distance, every relation walked by id, the lowest id relation that first reached each entity, and whether limit cut the walk.
 */
export async function walk(
  store: GraphPrimitives,
  ns: string,
  starts: Entity[],
  depth: number | null,
  direction: Direction,
  types: Set<string> | null,
  limit: number,
  asOf: ops.AsOf | null,
  bridge: Bridge | null = null,
  keep: ((entity: Entity) => boolean) | null = null,
): Promise<Walk> {
  const known = new Map(starts.map((start) => [start.id, start]));
  const dist = new Map([...known.keys()].map((id) => [id, 0]));
  const walked = new Map<string, Relation>();
  const via = new Map<string, Relation>();
  let level = [...known.keys()];
  const reached: string[] = [];
  let truncated = false;
  for (let hop = 1; (depth === null || hop <= depth) && level.length; hop++) {
    const adjacency = await neighbors(store, ns, level, asOf, direction);
    const first = new Map<string, Relation>();
    for (const node of level) {
      for (const [rel, other] of steps(adjacency.get(node) ?? [], node, direction, types)) {
        walked.set(rel.id, rel);
        const seen = first.get(other);
        if (!dist.has(other) && (seen === undefined || comparePy(rel.id, seen.id) < 0)) first.set(other, rel);
      }
    }
    if (bridge !== null) {
      for (const [rel, other] of await bridged(store, ns, level, adjacency, known, dist, direction, asOf, bridge)) {
        walked.set(rel.id, rel);
        const seen = first.get(other);
        if (seen === undefined || comparePy(rel.id, seen.id) < 0) first.set(other, rel);
      }
    }
    const room = limit - reached.length;
    const count = keep === null ? room + 1 : first.size;
    level = await firstStored(store, ns, known, [...first.keys()].sort(comparePy), count);
    const kept = keep === null ? level : level.filter((id) => keep(known.get(id)!));
    truncated = kept.length > room;
    for (const id of kept.slice(0, room)) reached.push(id);
    if (truncated) level = kept.slice(0, room);
    for (const id of level) {
      dist.set(id, hop);
      via.set(id, first.get(id)!);
    }
    if (truncated) break;
  }
  let entities = [...starts, ...reached.map((id) => known.get(id)!)];
  const asked = ops.explicit(asOf);
  if (asked !== null) entities = await ops.entitiesAsOf(store, ns, entities, asked);
  return { entities, dist, walked, via, truncated };
}

/**
 * List the entities within depth hops of one entity, with one batched adjacency read per hop. The walk follows current relations, or with as_of the versions valid then, as retrieve does. Entities are ordered by distance, then id; the first limit of them are kept, and the walk stops once more were reached.
 *
 * @param graph (GraphAccess): the graph to read.
 * @param entityId (string): the entity to start from.
 * @param options (NeighborsOptions): depth (1 to 4, default 1), direction ("out", "in", or "both", the default), types (the relation types to follow; with a schema, an alias matches its type), limit (default 100), as_of, known_at, valid_from, valid_to, valid_mode, and at_commit.
 * @return (NeighborsResult): the start, each entity reached with its distance, the relations walked among them, and whether limit cut the list; throws NotFoundError when the start does not exist.
 */
export async function listNeighbors(
  graph: GraphAccess,
  entityId: string,
  options: NeighborsOptions = {},
): Promise<NeighborsResult> {
  checkOptions("neighbors", options, NEIGHBORS_KEYS);
  const eid = canonicalEntityId(entityId);
  const depth = options.depth ?? NEIGHBORS_DEFAULTS.depth;
  requireHops("depth", depth);
  const direction = options.direction ?? NEIGHBORS_DEFAULTS.direction;
  await graph.ensureReady();
  const types = followed(direction, options.types ?? null, graph.schema);
  const limit = options.limit ?? NEIGHBORS_DEFAULTS.limit;
  requireInt("limit", limit);
  if (limit < 1) throw new ValidationError(`limit must be >= 1, got ${limit}`, { field: "limit" });
  const given = ops.parseAsOf(
    options.as_of,
    options.known_at,
    options.valid_from,
    options.valid_to,
    options.valid_mode,
  );
  return flagsPartial(() =>
    graph.read(async (store, ns) => {
      const asOf = await readAtCommit(store, ns, given, options, graph.heldSchedule());
      const start = await endpoint(store, ns, eid, asOf);
      const { entities, dist, walked, truncated } = await walk(
        store,
        ns,
        [start],
        depth,
        direction,
        types,
        limit,
        asOf,
      );
      const [first, ...rest] = entities;
      return {
        start: first!,
        neighbors: rest.map((entity) => ({ entity, distance: dist.get(entity.id)! })),
        relations: within(walked.values(), dist).sort((a, b) => comparePy(a.id, b.id)),
        truncated,
      };
    }),
  );
}

export const IMPACT_TYPES = ["CALLS", "CONSTRUCTS", "REFERENCES"] as const;

export const IMPACT_DEFAULTS = { direction: "in", limit: 500 } as const;

export interface CodeImpactOptions {
  direction?: "in" | "out" | null | undefined;
  types?: readonly string[] | null | undefined;
  max_depth?: number | null | undefined;
  limit?: number | undefined;
  as_of?: DateTimeInput | null | undefined;
  known_at?: DateTimeInput | null | undefined;
  at_commit?: string | null | undefined;
  tests?: boolean | undefined;
}

const IMPACT_KEYS = keysOf<CodeImpactOptions>({
  direction: true,
  types: true,
  max_depth: true,
  limit: true,
  as_of: true,
  known_at: true,
  at_commit: true,
  tests: true,
});

/**
 * Follow calls from a code entity transitively: what reaches it, or what it reaches, nearest first.
 *
 * @param graph (GraphAccess): the graph to read.
 * @param entityId (string): the declaration or file to start from.
 * @param options (CodeImpactOptions): direction ("in", the default, for the callers that reach it, or "out" for what it reaches), types (the relation types to follow; null follows CALLS, CONSTRUCTS, and REFERENCES), max_depth (the most hops, or null to follow until nothing new is reached), limit (default 500), as_of, known_at, at_commit, a git commit whose indexed code sets known_at, or its nearest indexed ancestor's, and tests, true to list only the entities reached that are in test code, by file path or Rust test module, and count only them toward limit.
 * @return (ImpactResult): the start, each entity reached with its distance and the relation that first reached it, and whether limit cut the list; throws NotFoundError when the entity does not exist.
 */
export async function codeImpact(
  graph: GraphAccess,
  entityId: string,
  options: CodeImpactOptions = {},
): Promise<ImpactResult> {
  checkOptions("code.impact", options, IMPACT_KEYS);
  const eid = canonicalEntityId(entityId);
  const walkOptions = await impactWalk(graph, options);
  return flagsPartial(() =>
    graph.read(async (store, ns) => {
      const asOf = await readAtCommit(store, ns, walkOptions.given, options, graph.heldSchedule());
      const start = await endpoint(store, ns, eid);
      const { entities, dist, via, truncated } = await impactFrom(store, ns, [start], walkOptions, asOf);
      const [first, ...rest] = entities;
      const reached = rest.map((entity) => ({ entity, distance: dist.get(entity.id)!, via: via.get(entity.id)! }));
      const notices = await impactNotices(store, ns, first!, reached.length > 0, walkOptions, asOf);
      return { start: first!, reached, notices, truncated };
    }),
  );
}

const DECLARATIONS = new Set(Object.values(DATA.types));

/**
 * Say why an impact may miss callers: its start is a file or not code, or left the code, or calls named like it were not resolved.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param start (Entity): the start.
 * @param reached (boolean): whether the walk reached anything.
 * @param options (ImpactWalk): the checked walk options.
 * @param asOf (AsOf | null): the time the graph was read at.
 * @return (Promise<CodeNotice[]>): the notices.
 */
async function impactNotices(
  store: GraphPrimitives,
  ns: string,
  start: Entity,
  reached: boolean,
  options: ImpactWalk,
  asOf: ops.AsOf | null,
): Promise<CodeNotice[]> {
  let path = typeof start.properties.path === "string" ? start.properties.path : "";
  const shown = pyRepr(start.id);
  const notice = (code: string, message: string): CodeNotice[] => [{ path, line: null, code, message }];
  if (start.type === "File") {
    if (reached || options.types.has("IMPORTS") || options.tests) return [];
    return notice(
      "file_start",
      `${shown} is a file, and impact found no calls to follow from it; add IMPORTS to the relation types, or start from a declaration in it`,
    );
  }
  if (!DECLARATIONS.has(start.type)) {
    const message = `${shown} is a ${start.type}, not a declaration or a file, so impact found no calls to follow from it`;
    return reached ? [] : notice("not_code", message);
  }
  if (!path) {
    const parts = start.id.split(":").slice(1);
    const files = parts.slice(1).map((_, i) => `file:${parts.slice(0, i + 1).join(":")}`);
    const held = await ops.nodesById(store, ns, L_ENTITY, files);
    const file = files.findLast((id) => held.has(id));
    if (file === undefined) return [];
    path = held.get(file)!.name as string;
  }
  if (!(await neighbors(store, ns, [start.id], asOf, "in")).get(start.id)!.some((r) => r.type === "CONTAINS")) {
    return notice("not_in_code", `${shown} is no longer in the code: the last index of ${path} does not declare it`);
  }
  if (options.direction !== "in" || ![...CALL_EDGES].some((type) => options.types.has(type))) return [];
  const tail = plainName(start);
  const count = (await unresolved(store, ns, new Set([tail]), asOf)).get(tail) ?? 0;
  if (!count) return [];
  return notice(
    "unresolved_calls",
    `${count === 1 ? "1 call" : `${count} calls`} named ${pyRepr(tail)} could not be resolved, so ${count === 1 ? "it" : "they"} may also reach ${shown}; impact does not follow them`,
  );
}

/**
 * Find the declarations some changed lines fall in, and follow calls from all of them as codeImpact does.
 *
 * @param graph (GraphAccess): the graph to read.
 * @param changes (string | Readonly<Record<string, ReadonlyArray<readonly number[]>>>): unified diff text, such as git diff prints, or each path's changed [start, end] line ranges.
 * @param options (CodeImpactOptions): the codeImpact options.
 * @return (ChangeImpactResult): the innermost declarations each range overlaps, or the file when none does, each entity reached from them, the ids of the declarations the diff deleted, a notice per unknown path or range in no declaration, and whether limit cut the list.
 */
export async function codeChangeImpact(
  graph: GraphAccess,
  changes: string | Readonly<Record<string, ReadonlyArray<readonly number[]>>>,
  options: CodeImpactOptions = {},
): Promise<ChangeImpactResult> {
  checkOptions("code.change_impact", options, IMPACT_KEYS);
  const parsed = readChanges(changes);
  const walkOptions = await impactWalk(graph, options);
  return flagsPartial(() =>
    graph.read(async (store, ns) => {
      const asOf = await readAtCommit(store, ns, walkOptions.given, options, graph.heldSchedule());
      const adjacency = (nodes: string[]) => neighbors(store, ns, nodes, asOf);
      const { changed, deleted, notices } = await locate(store, ns, parsed, asOf, adjacency);
      const { entities, dist, via, truncated } = await impactFrom(store, ns, changed, walkOptions, asOf);
      return {
        changed: entities.slice(0, changed.length),
        reached: entities
          .slice(changed.length)
          .map((entity) => ({ entity, distance: dist.get(entity.id)!, via: via.get(entity.id)! })),
        deleted,
        notices,
        truncated,
      };
    }),
  );
}

interface ImpactWalk {
  direction: "in" | "out";
  types: Set<string>;
  maxDepth: number | null;
  limit: number;
  tests: boolean;
  given: ops.AsOf | null;
}

/**
 * Check the options of an impact walk and resolve the relation types it follows.
 *
 * @param graph (GraphAccess): the graph to read.
 * @param options (CodeImpactOptions): the codeImpact options.
 * @return (ImpactWalk): the direction, relation types, most hops, limit, whether to list only test code, and the time asked for; throws ValidationError for a bad option.
 */
async function impactWalk(graph: GraphAccess, options: CodeImpactOptions): Promise<ImpactWalk> {
  const direction = options.direction ?? IMPACT_DEFAULTS.direction;
  if (direction !== "in" && direction !== "out") {
    throw new ValidationError(`direction must be one of in, out, got ${pyRepr(direction)}`, { field: "direction" });
  }
  await graph.ensureReady();
  const types = followed(direction, options.types ?? IMPACT_TYPES, graph.schema)!;
  const maxDepth = options.max_depth ?? null;
  if (maxDepth !== null) {
    requireInt("max_depth", maxDepth);
    if (maxDepth < 1) throw new ValidationError(`max_depth must be >= 1, got ${maxDepth}`, { field: "max_depth" });
  }
  const limit = options.limit ?? IMPACT_DEFAULTS.limit;
  requireInt("limit", limit);
  if (limit < 1) throw new ValidationError(`limit must be >= 1, got ${limit}`, { field: "limit" });
  const tests = options.tests ?? false;
  requireBool("tests", tests);
  return { direction, types, maxDepth, limit, tests, given: ops.parseAsOf(options.as_of, options.known_at) };
}

/**
 * Walk an impact from some entities, taking a constructed class into its constructor while CONSTRUCTS is followed.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param starts (Entity[]): the distinct entities to start from.
 * @param options (ImpactWalk): the checked walk options.
 * @param asOf (AsOf | null): the time to read the graph at.
 * @return (Walk): the starts and the entities reached in order, with their distances and first relations.
 */
function impactFrom(
  store: GraphPrimitives,
  ns: string,
  starts: Entity[],
  options: ImpactWalk,
  asOf: ops.AsOf | null,
): Promise<Walk> {
  const { direction, types, maxDepth, limit, tests } = options;
  const bridge = types.has("CONSTRUCTS") ? CONSTRUCTION : null;
  return walk(store, ns, starts, maxDepth, direction, types, limit, asOf, bridge, tests ? inTests : null);
}

/**
 * Pick the shortest path two meeting searches found, taking the lowest entity id, then relation id, at each step.
 *
 * The path runs through the entities both searches reached with the least total distance, so it holds even when a
 * store cut one side's read short and the two searches met before their last levels.
 *
 * @param source (string): the start entity id.
 * @param reached ([Map<string, number>, Map<string, number>]): each entity's distance from the start and from the end.
 * @param relations (Map<string, Relation>): every relation the searches followed, by id.
 * @param direction (Direction): the way the path travels: "out", "in", or "both".
 * @return (Step[]): each step's relation, "out" or "in", and the entity it reaches.
 */
function trace(
  source: string,
  reached: [Map<string, number>, Map<string, number>],
  relations: Map<string, Relation>,
  direction: Direction,
): Step[] {
  const [forward, backward] = reached;
  let [length, middle] = [Number.POSITIVE_INFINITY, 0];
  for (const [n, d] of forward) {
    const total = d + (backward.get(n) ?? Number.POSITIVE_INFINITY);
    if (total < length || (total === length && d > middle)) [length, middle] = [total, d];
  }
  const travel = new Map<string, Array<[string, Relation, "out" | "in"]>>();
  const add = (from: string, to: string, rel: Relation, way: "out" | "in") => {
    const list = travel.get(from) ?? [];
    list.push([to, rel, way]);
    travel.set(from, list);
  };
  for (const rel of relations.values()) {
    if (direction !== "in") add(rel.from_entity, rel.to_entity, rel, "out");
    if (direction !== "out") add(rel.to_entity, rel.from_entity, rel, "in");
  }
  const atLevel = (d: number) => [...forward].filter(([, x]) => x === d).map(([n]) => n);
  const onPath = new Map([[middle, new Set(atLevel(middle).filter((n) => backward.get(n) === length - middle))]]);
  for (let i = middle - 1; i >= 0; i--) {
    const after = onPath.get(i + 1) ?? new Set<string>();
    onPath.set(i, new Set(atLevel(i).filter((n) => (travel.get(n) ?? []).some(([o]) => after.has(o)))));
  }
  const fits = (node: string, position: number): boolean =>
    position <= middle ? (onPath.get(position)?.has(node) ?? false) : backward.get(node) === length - position;
  const path: Step[] = [];
  let node = source;
  for (let position = 1; position <= length; position++) {
    let best: [string, Relation, "out" | "in"] | undefined;
    for (const choice of travel.get(node) ?? []) {
      if (!fits(choice[0], position)) continue;
      const order = best === undefined ? -1 : comparePy(choice[0], best[0]) || comparePy(choice[1].id, best[1].id);
      if (order < 0) best = choice;
    }
    const [next, rel, way] = best!;
    path.push([rel, way, next]);
    node = next;
  }
  return path;
}

/**
 * Find a shortest path by searching from both ends a whole level at a time, growing the smaller frontier.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace to read.
 * @param source (string): the start entity id.
 * @param target (string): the end entity id.
 * @param maxDepth (number): the most hops.
 * @param direction (Direction): the way the path travels: "out", "in", or "both".
 * @param types (Set<string> | null): the relation types to follow, or null for every type.
 * @param asOf (AsOf | null): read the relations valid at this time instead of the current ones.
 * @return (Step[] | null): the steps, or null when no path is that short.
 */
async function shortest(
  store: GraphPrimitives,
  ns: string,
  source: string,
  target: string,
  maxDepth: number,
  direction: Direction,
  types: Set<string> | null,
  asOf: ops.AsOf | null,
): Promise<Step[] | null> {
  if (source === target) return [];
  const reached: [Map<string, number>, Map<string, number>] = [new Map([[source, 0]]), new Map([[target, 0]])];
  const frontier: [string[], string[]] = [[source], [target]];
  const back: Direction = direction === "out" ? "in" : direction === "in" ? "out" : direction;
  const hops: [number, number] = [0, 0];
  const relations = new Map<string, Relation>();
  while (hops[0] + hops[1] < maxDepth && frontier[0].length && frontier[1].length) {
    const side = frontier[0].length <= frontier[1].length ? 0 : 1;
    const seen = reached[side];
    const other = reached[side === 0 ? 1 : 0];
    hops[side] += 1;
    const adjacency = await neighbors(store, ns, frontier[side], asOf);
    const following: string[] = [];
    for (const node of frontier[side]) {
      for (const [rel, next] of steps(adjacency.get(node) ?? [], node, side === 0 ? direction : back, types)) {
        relations.set(rel.id, rel);
        if (!seen.has(next)) {
          seen.set(next, hops[side]);
          following.push(next);
        }
      }
    }
    frontier[side] = following;
    if (following.some((n) => other.has(n))) return trace(source, reached, relations, direction);
  }
  return null;
}

/**
 * Find one shortest path between two entities over current relations, or the versions valid at as_of. Among paths of the same length, the one with the lowest entity id, then relation id, at each step wins.
 *
 * @param graph (GraphAccess): the graph to read.
 * @param fromId (string): the entity the path starts at.
 * @param toId (string): the entity it ends at.
 * @param options (FindPathOptions): max_depth (1 to 4, default 4), direction ("both", the default, walks relations either way, "out" only the way they point, "in" only against), types (the relation types to follow), as_of, and known_at.
 * @return (PathResult): the ends, whether a path was found, and its steps; throws NotFoundError when an end does not exist.
 */
export async function findPath(
  graph: GraphAccess,
  fromId: string,
  toId: string,
  options: FindPathOptions = {},
): Promise<PathResult> {
  checkOptions("find_path", options, PATH_KEYS);
  const source = canonicalEntityId(fromId);
  const target = canonicalEntityId(toId);
  const maxDepth = options.max_depth ?? PATH_DEFAULTS.max_depth;
  requireHops("max_depth", maxDepth);
  const direction = options.direction ?? PATH_DEFAULTS.direction;
  await graph.ensureReady();
  const types = followed(direction, options.types ?? null, graph.schema);
  const given = ops.parseAsOf(options.as_of, options.known_at);
  return flagsPartial<PathResult>(() =>
    graph.read(async (store, ns) => {
      const asOf = await ops.readAtHeld(store, ns, given, graph.heldSchedule());
      const start = await endpoint(store, ns, source, asOf);
      const end = await endpoint(store, ns, target, asOf);
      const path = await shortest(store, ns, start.id, end.id, maxDepth, direction, types, asOf);
      const known = new Map([
        [start.id, start],
        [end.id, end],
      ]);
      await load(
        store,
        ns,
        known,
        (path ?? []).map(([, , eid]) => eid),
      );
      let entities = [...known.values()];
      const asked = ops.explicit(asOf);
      if (asked !== null) entities = await ops.entitiesAsOf(store, ns, entities, asked);
      const found = new Map(entities.map((e) => [e.id, e]));
      return {
        start: found.get(start.id)!,
        end: found.get(end.id)!,
        found: path !== null,
        steps: (path ?? []).map(([relation, way, eid]) => ({ relation, direction: way, entity: found.get(eid)! })),
      };
    }),
  );
}

/**
 * Split text into accent-free content runs, dropping possessive and contraction endings but "won't"/"can't".
 *
 * @param text (string): the question, name, or synonym.
 * @return (string[]): the content tokens, repeats kept.
 */
/**
 * Split text into content runs like termWords, but keep a number with . or , between digits whole, and a number with a sign, currency mark, or percent mark whole with the rest of the word it starts.
 *
 * @param text (string): the question, name, or synonym.
 * @return (string[]): the content tokens, repeats kept.
 */
function figureWords(text: string): string[] {
  const words: string[] = [];
  let last = 0;
  for (const [start, end, [sign, mark, , percent]] of numberSpans(text)) {
    if (start >= last && (sign || mark || percent)) {
      words.push(...unsignedWords(text.slice(last, start)));
      WORD_TAIL.lastIndex = end;
      last = end + WORD_TAIL.exec(text)![0].length;
      words.push(plain(fold(text.slice(start, last))));
    }
  }
  return words.concat(unsignedWords(text.slice(last)));
}

/**
 * Split text into content runs like termWords, but keep a number with . or , between digits whole.
 *
 * @param text (string): the question, name, or synonym.
 * @return (string[]): the content tokens, repeats kept.
 */
function unsignedWords(text: string): string[] {
  const words: string[] = [];
  let last = 0;
  for (const m of text.matchAll(FIGURE)) {
    words.push(...termWords(text.slice(last, m.index)));
    words.push(plain(fold(m[0])));
    last = m.index + m[0].length;
  }
  return words.concat(termWords(text.slice(last)));
}

function termWords(text: string): string[] {
  const folded = fold(text);
  const words: string[] = [];
  let last = 0;
  for (const m of folded.matchAll(IRREGULAR)) {
    words.push(...plainRuns(folded.slice(last, m.index).replace(CLITIC, "")));
    words.push(m[0].replace(/[’ʼ]/g, "'"));
    last = m.index + m[0].length;
  }
  return [...words, ...plainRuns(folded.slice(last).replace(CLITIC, ""))];
}

/**
 * Split an unspaced CJK, Thai, Lao, Khmer, or Burmese word at the names it holds and at its question words.
 *
 * @param word (string): one accent-free content word.
 * @param inside (Set<string>): the names to find in it, each written without spaces.
 * @param longest (number): the length of the longest name or question word.
 * @return (string[]): the names and the stretches between them, without question words, edge particles, or kana.
 */
function segments(word: string, inside: Set<string>, longest: number): string[] {
  if (!NON_ASCII.test(word) || !UNSPACED.test(word)) return [word];
  const chars = Array.from(word);
  const tail = trailing(chars);
  const cuts = (i: number, n: number): boolean => {
    const part = chars.slice(i, i + n).join("");
    if (!inside.has(part) && !UNSPACED_FILLER.has(part)) return false;
    if (MARK.test(chars[i]!) || MARK.test(chars[i + n] ?? "")) return false;
    return inside.has(part) || tail[i + n]! || !SEA_CHAR.test(chars[i]!);
  };
  const out: string[] = [];
  let start = 0;
  let i = 0;
  while (i < chars.length) {
    let size = Math.min(longest, chars.length - i);
    while (size > 1 && !cuts(i, size)) size--;
    if (size < 2) {
      i++;
      continue;
    }
    out.push(...leftover(chars.slice(start, i).join(""), word));
    const found = chars.slice(i, i + size).join("");
    if (inside.has(found)) out.push(found);
    i += size;
    start = i;
  }
  return [...out, ...leftover(chars.slice(start).join(""), word)];
}

/**
 * Split a stretch between names at its kana, unless the whole word is kana, and trim particles from its ends.
 *
 * @param piece (string): the stretch.
 * @param word (string): the word holding it.
 * @return (string[]): its content parts.
 */
function leftover(piece: string, word: string): string[] {
  const parts = ALL_HIRAGANA.test(word) ? [piece] : piece.split(HIRAGANA);
  const out: string[] = [];
  for (const part of parts) {
    const cut = part.replace(EDGE_FILLER, "");
    if (cut && !LONE_FILLER.has(part) && !(cpLen(part) === 1 && ALL_HIRAGANA.test(part)))
      out.push(cpLen(cut) > 1 ? cut : part);
  }
  return out;
}

/**
 * Mark each position of a word that only question words follow, none of them cut before a combining mark.
 *
 * @param chars (string[]): the word's code points.
 * @return (boolean[]): for each position up to the word's length, whether the rest is question words.
 */
function trailing(chars: string[]): boolean[] {
  const ends = new Array<boolean>(chars.length + 1).fill(false);
  ends[chars.length] = true;
  for (let j = chars.length - 1; j >= 0; j--) {
    for (let n = 2; n <= Math.min(FILLER_LONGEST, chars.length - j); n++) {
      if (ends[j + n] && UNSPACED_FILLER.has(chars.slice(j, j + n).join("")) && !MARK.test(chars[j + n] ?? "")) {
        ends[j] = true;
        break;
      }
    }
  }
  return ends;
}

/**
 * Tell whether a passage's stems hold every needed stem, a lone unspaced-script character in any pair, but a lone
 * kanji in a passage with kana only where it stands alone between non-kanji characters.
 *
 * @param need (Iterable<string>): the stems to find.
 * @param said (ReadonlySet<string> | ReadonlyMap<string, number>): the passage's stems.
 * @param text (string): the passage.
 * @return (boolean): whether each one is there.
 */
function holds(need: Iterable<string>, said: ReadonlySet<string> | ReadonlyMap<string, number>, text: string): boolean {
  const kana = HIRAGANA.test(text);
  for (const s of need) {
    if (said.has(s)) continue;
    if (cpLen(s) !== 1 || !UNSPACED.test(s)) return false;
    let found = false;
    for (const p of said.keys()) {
      if (p.includes(s)) {
        found = true;
        break;
      }
    }
    if (!found) return false;
    if (kana && LONE_HAN.test(s) && !text.match(HAN_RUN)?.includes(s)) return false;
  }
  return true;
}

/**
 * Split a question into its content words, each unspaced-script word split at the names it holds, filler left out.
 *
 * @param question (string): the question.
 * @param names (Iterable<string>): the entity names, aliases, and schema term forms to split unspaced words at.
 * @param figures (boolean): keep a number with . or , between digits as one word.
 * @return (string[]): the words, in question order.
 */
function questionWords(question: string, names: Iterable<string>, figures = false): string[] {
  const inside = new Set([...names].map((n) => termWords(n).join("")).filter((joined) => UNSPACED.test(joined)));
  let reach = FILLER_LONGEST;
  for (const n of inside) reach = Math.max(reach, cpLen(n));
  return (figures ? figureWords : termWords)(question)
    .flatMap((w) => segments(w, inside, reach))
    .filter((w) => !FILLER.has(w));
}

/**
 * Find the function words of a question, which count as terms only when they spell a stored name.
 *
 * A word counts in lowercase, or capitalized as the first word, so May and US in mid-sentence stay terms, also when the question holds the word in lowercase too.
 *
 * @param question (string): the question.
 * @return (Set<string>): the accent-free function words.
 */
function softWords(question: string): Set<string> {
  const runs = wordRuns(normalizeText(question));
  const isLower = (w: string): boolean => w === w.toLowerCase();
  const named = new Set(runs.filter((w, i) => !isLower(w) && (i > 0 || !isLower(w.slice(1)))).map(plain));
  return new Set(runs.map(plain).filter((w) => SOFT.has(w) && !named.has(w)));
}

/**
 * List the character pairs an unspaced-script name inside a word can start with, the start of every name of two or more characters that segments can find there.
 *
 * @param word (string): one accent-free word, or a name's words joined.
 * @return (string[]): the word's character pairs, none when it has no unspaced-script character.
 */
function heads(word: string): string[] {
  if (!UNSPACED.test(word)) return [];
  const chars = Array.from(word);
  return chars.slice(0, -1).map((c, i) => c + chars[i + 1]);
}

/**
 * Split a question into terms: each longest run of its content tokens that spells a multi-word name or alias, and every other content token on its own, except filler words such as "where", "tell", and "me".
 *
 * @param question (string): the question.
 * @param names (Iterable<string>): the entity names, aliases, and schema term forms a run may spell, ignoring a plain plural ending.
 * @return (string[]): the distinct terms, in question order.
 */
function questionTerms(question: string, names: Iterable<string>): string[] {
  const listed = [...names];
  const words = questionWords(question, listed, true);
  const stems = words.map(stem);
  const spelled = new Set<string>();
  let longest = 1;
  for (const name of listed) {
    const phrase = figureWords(name).map(stem);
    if (phrase.length > 1) {
      spelled.add(JSON.stringify(phrase));
      longest = Math.max(longest, phrase.length);
    }
  }
  const terms: string[] = [];
  for (let i = 0; i < words.length; ) {
    let size = Math.min(longest, words.length - i);
    while (size > 1 && !spelled.has(JSON.stringify(stems.slice(i, i + size)))) size--;
    terms.push(words.slice(i, i + size).join(" "));
    i += size;
  }
  return [...new Set(terms)];
}

/**
 * Split a question into terms by the names and aliases of some entities, placeholders left out, and term forms.
 *
 * @param question (string): the question.
 * @param entities (Iterable<Entity>): the entities whose names a run may spell.
 * @param forms (Record<string, Map<string, unknown>>): the schema term forms by kind.
 * @return (string[]): the distinct terms, in question order.
 */
function graphTerms(
  question: string,
  entities: Iterable<Entity>,
  forms: Record<string, Map<string, unknown>>,
): string[] {
  const terms = questionTerms(question, graphNames(entities, forms));
  return [...terms, ...new Set(digitGroups(fold(question)).filter((g) => !terms.includes(g)))];
}

/**
 * List the names and aliases of some entities, placeholders left out, and the schema term forms.
 *
 * @param entities (Iterable<Entity>): the entities.
 * @param forms (Record<string, Map<string, unknown>>): the schema term forms by kind.
 * @return (string[]): the names, then the forms.
 */
function graphNames(entities: Iterable<Entity>, forms: Record<string, Map<string, unknown>>): string[] {
  const names = [...entities].filter((e) => !e.placeholder).flatMap((e) => [e.name, ...e.aliases]);
  return [...names, ...Object.values(forms).flatMap((named) => [...named.keys()])];
}

/**
 * Split a term into the words an entity name must cover, whether it must match a name exactly, and its folded text.
 *
 * @param term (string): the term.
 * @param explicit (boolean): the caller gave the terms, so stopwords are dropped and a lone letter matches exactly.
 * @return ([string[], boolean, string]): the words, the exact flag, and the folded term.
 */
function termParts(term: string, explicit: boolean): [string[], boolean, string] {
  const folded = pyStrip(plain(term));
  const runs = wordRuns(fold(unmarked(term)));
  const words = runs.filter((t) => !explicit || !STOPWORDS.has(t)).map(plain);
  return [words, explicit && (cpLen(folded) === 1 || (runs.length > 0 && !words.length)), folded];
}

/**
 * Report whether an entity's name or an alias matches a term split by termParts.
 *
 * @param entity (Entity): the entity.
 * @param words (string[]): the term's words.
 * @param exact (boolean): match the folded name exactly instead of by its words.
 * @param folded (string): the folded term.
 * @param aliases (boolean): also match the aliases.
 * @return (boolean): true when a name matches.
 */
function namesMatch(entity: Entity, words: string[], exact: boolean, folded: string, aliases = true): boolean {
  const names = aliases ? [entity.name, ...entity.aliases] : [entity.name];
  if (exact) return names.some((n) => pyStrip(plain(n)) === folded);
  const figs = figures(folded);
  const groups = digitGroups(folded);
  const wanted = numbers(folded);
  return words.length > 0 && names.some((n) => covers(words, n, false, figs, groups, wanted));
}

/**
 * The index keys an entity must all hold to match a term split by termParts; see answerKeys.
 *
 * @param words (string[]): the term's words.
 * @param exact (boolean): the term matches a name exactly.
 * @param folded (string): the folded term.
 * @return (string[]): the keys, none when no entity can match.
 */
function termKeys(words: string[], exact: boolean, folded: string): string[] {
  if (exact) return [`name:${folded}`];
  return [...new Set(words.map((w) => `word:${stem(w)}`))].sort(comparePy);
}

/**
 * The index keys of an entity's names, which find every entity a checkAnswerable term or phrase can match.
 *
 * @param names (Iterable<string>): the entity's name and aliases.
 * @return (Set<string>): its folded names, the stems of their words, their multi-word phrases, and the first character pair of each name in an unspaced script.
 */
export function answerKeys(names: Iterable<string>): Set<string> {
  const keys = new Set<string>();
  for (const n of names) {
    const words = termWords(n);
    const phrase = words.map(stem);
    keys.add(`name:${pyStrip(plain(n))}`);
    for (const t of plainRuns(fold(n))) keys.add(`word:${stem(t)}`);
    for (const pair of heads(words.join("")).slice(0, 1)) keys.add(`head:${pair}`);
    if (phrase.length > 1) keys.add(`phrase:${phrase.join(" ")}`);
  }
  return keys;
}

/**
 * Classify a folded word as a year, a month or weekday name, an ordinal, a short number, or none of them.
 *
 * @param word (string): the folded word.
 * @return (string): "year", "name", "ordinal", "number", or "".
 */
function dateKind(word: string): string {
  for (const [kind, pattern] of [
    ["year", YEAR],
    ["name", DAY_NAME],
    ["ordinal", ORDINAL],
    ["number", SHORT],
  ] as const) {
    if (pattern.test(word)) return kind;
  }
  return "";
}

/**
 * Find the question words that read as a date: a year, or a day or month beside one, maybe across of or the.
 *
 * @param question (string): the question.
 * @return (Set<string>): the date words.
 */
function dateWords(question: string): Set<string> {
  const words = wordRuns(fold(question).replace(CLITIC, ""));
  const kinds = words.map(dateKind);
  const size = words.length;
  const before: string[] = new Array(size).fill("");
  const after: string[] = new Array(size).fill("");
  for (let i = 1; i < size; i++) {
    before[i] = DATE_BRIDGE.has(words[i - 1]) ? before[i - 1] : kinds[i - 1];
    const j = size - 1 - i;
    after[j] = DATE_BRIDGE.has(words[j + 1]) ? after[j + 1] : kinds[j + 1];
  }
  const dated = kinds.map(
    (kind, i) =>
      kind === "year" || (DATE_PARTNERS[kind] ?? []).some((partner) => partner === before[i] || partner === after[i]),
  );
  for (let i = 0; i < size; i++) {
    dated[i] ||= kinds[i] === "name" && [i - 1, i + 1].some((j) => kinds[j] === "name" && dated[j] === true);
  }
  return new Set(words.filter((_, i) => dated[i]));
}

export const DASHES = /[\u2010-\u2015\u2212]/gu;
export const DIGIT_GROUP = new RegExp(`(?<![${DECIMAL_CLASS}])[${DECIMAL_CLASS}]+(?:[-/:][${DECIMAL_CLASS}]+)+`, "gu");
const GROUP_SEARCHES = new Map<string, RegExp>();

export type NumberMarks = readonly [sign: string, mark: string, digits: string, percent: boolean];

/**
 * Find the numbers of a text with their sign, currency mark, and percent mark. A - or minus sign counts only right before a digit or a currency mark and not after a letter or digit. A mark is folded so $ and US$ read as usd, euro as eur, pound as gbp, and percent as %.
 *
 * @param text (string): the text.
 * @return (Array<[number, number, NumberMarks]>): each number's start, end, and its sign, currency mark, digits as written, and whether a percent mark follows.
 */
export function numberSpans(text: string): Array<[number, number, NumberMarks]> {
  const lowered = text.replace(DASHES, "-").replace(/[A-Z]/g, (c) => c.toLowerCase());
  return [...lowered.matchAll(NUMBER)].map((m) => {
    const before = m[2]!.trim();
    const suffix = (m[4] ?? "").trim();
    const after = MARK_FOLDS[suffix] ?? suffix;
    const mark = (MARK_FOLDS[before] ?? before) || (after === "%" ? "" : after);
    return [m.index, m.index + m[0].length, [m[1]!, mark, m[3]!, after === "%"]];
  });
}

/**
 * List the numbers of a text with their sign and marks; see numberSpans.
 *
 * @param text (string): the text.
 * @return (NumberMarks[]): each number's sign, currency mark, digits, and percent flag.
 */
export function numbers(text: string): NumberMarks[] {
  return numberSpans(text).map(([, , number]) => number);
}

/**
 * Blank the currency codes and percent words that numbers carry, so they are not checked as words.
 *
 * @param text (string): the text.
 * @return (string): the text with those words replaced by spaces.
 */
export function unmarked(text: string): string {
  for (const [start, end] of numberSpans(text).reverse()) {
    text = text.slice(0, start) + text.slice(start, end).replace(/[A-Za-z]/g, " ") + text.slice(end);
  }
  return text;
}

const DIGITS_SEARCHES = new Map<string, RegExp>();

/**
 * Build the search for a number's digits on piece boundaries, not inside a number with . or , between digits.
 *
 * @param digits (string): the digits as written.
 * @return (RegExp): the compiled search.
 */
function digitsSearch(digits: string): RegExp {
  let found = DIGITS_SEARCHES.get(digits);
  if (!found) {
    const d = DECIMAL_CLASS;
    found = new RegExp(
      `(?<![${d}])(?<![${d}][.,])${digits.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![${d}])(?![.,][${d}])`,
      "u",
    );
    if (DIGITS_SEARCHES.size >= 256) DIGITS_SEARCHES.clear();
    DIGITS_SEARCHES.set(digits, found);
  }
  return found;
}

/**
 * Tell whether a text's numbers hold every number of a term with the same sign, and its marks when it has them.
 *
 * @param held (readonly NumberMarks[]): the text's numbers, from numbers.
 * @param wanted (Iterable<NumberMarks>): the term's numbers.
 * @return (boolean): true when each one is held.
 */
export function holdsNumbers(held: readonly NumberMarks[], wanted: Iterable<NumberMarks>): boolean {
  for (const [sign, mark, digits, percent] of wanted) {
    const search = digitsSearch(digits);
    if (!held.some(([s, m, d, p]) => s === sign && (!mark || m === mark) && (p || !percent) && search.test(d))) {
      return false;
    }
  }
  return true;
}

/**
 * Find the digit groups joined by -, / or : in folded text, such as a date, a time, or a phone number.
 *
 * @param text (string): the folded text.
 * @return (string[]): the groups as written, in order.
 */
export function digitGroups(text: string): string[] {
  return [...text.replace(DASHES, "-").matchAll(DIGIT_GROUP)].map((m) => m[0]);
}

/**
 * Build the search for a digit group that starts and ends on a piece boundary, so 10:30 is in 10:30-11:30.
 *
 * @param group (string): the digit group, or a folded number with a superscript, subscript, or fraction.
 * @return (RegExp): the compiled search.
 */
export function groupSearch(group: string): RegExp {
  let found = GROUP_SEARCHES.get(group);
  if (!found) {
    const escaped = group.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    found = new RegExp(`(?<![${DECIMAL_CLASS}])${escaped}(?![${DECIMAL_CLASS}])`, "u");
    if (GROUP_SEARCHES.size >= 256) GROUP_SEARCHES.clear();
    GROUP_SEARCHES.set(group, found);
  }
  return found;
}

/**
 * Tell whether folded text holds every digit group as written, on piece boundaries.
 *
 * @param text (string): the folded text.
 * @param groups (string[]): the digit groups.
 * @return (boolean): true when each one occurs.
 */
function holdsGroups(text: string, groups: string[]): boolean {
  const dashed = text.replace(DASHES, "-");
  return groups.every((g) => groupSearch(g).test(dashed));
}

/**
 * Report whether every term token appears in a text as a token, ignoring a plain plural ending, or, when long enough and substring is set, as a substring, every number with . or , between digits appears whole, and every number has its sign and marks there.
 *
 * @param words (string[]): the term's content tokens.
 * @param text (string): the name, type, or key to match.
 * @param substring (boolean): also accept a token found inside a longer word.
 * @param figs (ReadonlySet<string>): the term's numbers with . or , between digits.
 * @param groups (string[]): the term's digit groups, each of which the text must also hold as written.
 * @param wanted (readonly NumberMarks[]): the term's numbers with their sign and marks.
 * @return (boolean): true when the text covers the term.
 */
function covers(
  words: string[],
  text: string,
  substring = true,
  figs: ReadonlySet<string> = NO_FIGURES,
  groups: string[] = [],
  wanted: readonly NumberMarks[] = [],
): boolean {
  const folded = plain(text);
  const stems = new Set(plainRuns(fold(text)).map(stem));
  const written = figures(folded);
  return (
    [...figs].every((f) => written.has(f)) &&
    holdsGroups(folded, groups) &&
    holdsNumbers(numbers(folded), wanted) &&
    words.every((t) => stems.has(stem(t)) || (substring && grepScore(new Set([t]), folded) > 0))
  );
}

/** Split text into its accent-free words in order, each without a plain plural ending, stopwords kept. */
function phrase(text: string): string[] {
  return wordRuns(fold(text).replace(CLITIC, "")).map((w) => stem(plain(w)));
}

/** Report whether a form is no multi-word synonym, or one of the word lists holds all its words side by side. */
function says(form: string, phrases: ReadonlyMap<string, string[]>, said: readonly string[][]): boolean {
  const words = phrases.get(form);
  if (words === undefined) return true;
  return said.some((heard) =>
    heard.some((_, i) => i + words.length <= heard.length && words.every((w, j) => heard[i + j] === w)),
  );
}

/**
 * Collect the entities at most hops away from a set of entities.
 *
 * @param start (Set<string>): the entities to walk from.
 * @param adjacency (Map<string, Set<string>>): the undirected neighbours of each entity.
 * @param hops (number): the most hops.
 * @return (Set<string>): the start entities and every entity reached.
 */
function near(start: Set<string>, adjacency: Map<string, Set<string>>, hops: number): Set<string> {
  const seen = new Set(start);
  let level = [...start];
  for (let hop = 0; hop < hops; hop++) {
    if (!level.length) break;
    const following: string[] = [];
    for (const node of level) {
      for (const other of adjacency.get(node) ?? []) {
        if (!seen.has(other)) {
          seen.add(other);
          following.push(other);
        }
      }
    }
    level = following;
  }
  return seen;
}

/**
 * Report whether a path of at most depth hops joins two entity sets without passing through a hub.
 *
 * @param start (Set<string>): the entities to walk from.
 * @param goal (Set<string>): the entities to reach.
 * @param adjacency (Map<string, Set<string>>): the undirected neighbours of each entity.
 * @param depth (number): the most hops.
 * @param hubs (ReadonlySet<string>): entities the path may end at but not pass through.
 * @return (boolean): true when goal is reachable.
 */
function reaches(
  start: Set<string>,
  goal: Set<string>,
  adjacency: Map<string, Set<string>>,
  depth: number,
  hubs: ReadonlySet<string>,
): boolean {
  for (const node of start) if (goal.has(node)) return true;
  const seen = new Set(start);
  let level = [...start];
  for (let hop = 0; hop < depth; hop++) {
    if (!level.length) break;
    const following: string[] = [];
    for (const node of level) {
      if (hubs.has(node) && !start.has(node)) continue;
      for (const other of adjacency.get(node) ?? []) {
        if (goal.has(other)) return true;
        if (!seen.has(other)) {
          seen.add(other);
          following.push(other);
        }
      }
    }
    level = following;
  }
  return false;
}

/**
 * Collect the entities at most depth hops from a set of entities, without passing through a hub.
 *
 * @param start (Set<string>): the entities to walk from.
 * @param adjacency (Map<string, Set<string>>): the undirected neighbours of each entity.
 * @param depth (number): the most hops.
 * @param hubs (ReadonlySet<string>): entities the walk may end at but not pass through.
 * @return (Map<string, number>): the start entities and every entity reached, each with its fewest hops.
 */
function reachSet(
  start: Set<string>,
  adjacency: Map<string, Set<string>>,
  depth: number,
  hubs: ReadonlySet<string>,
): Map<string, number> {
  const seen = new Map([...start].map((eid) => [eid, 0]));
  let level = [...start];
  for (let hop = 1; hop <= depth; hop++) {
    if (!level.length) break;
    const following: string[] = [];
    for (const node of level) {
      if (hubs.has(node) && !start.has(node)) continue;
      for (const other of adjacency.get(node) ?? []) {
        if (!seen.has(other)) {
          seen.set(other, hop);
          following.push(other);
        }
      }
    }
    level = following;
  }
  return seen;
}

/**
 * List the pairs of terms whose entities do not connect within depth hops, and the pairs only a hub joins.
 *
 * @param linked (Map<string, Set<string>>): each term's matched entities.
 * @param adjacency (Map<string, Set<string>>): the undirected neighbours of each entity.
 * @param depth (number): the most hops.
 * @param hubs (ReadonlySet<string>): entities a path may end at but not pass through.
 * @return ({ apart: [string, string][], hubOnly: [string, string][], hops: number | null }): the pairs not joined, the pairs joined only through a hub, and the most hops between the entities of two joined terms, or null when no two terms join.
 */
function termLinks(
  linked: Map<string, Set<string>>,
  adjacency: Map<string, Set<string>>,
  depth: number,
  hubs: ReadonlySet<string>,
): { apart: [string, string][]; hubOnly: [string, string][]; hops: number | null } {
  const named = [...linked.keys()];
  if (named.length < 2) return { apart: [], hubOnly: [], hops: null };
  const none = new Set<string>();
  const reached = new Map<string, Map<string, number>>();
  const withinCached = (ids: Set<string>, useHubs: boolean): Map<string, number> => {
    const key = `${useHubs ? "h" : "f"}:${JSON.stringify([...ids].sort(comparePy))}`;
    let set = reached.get(key);
    if (!set) {
      set = reachSet(ids, adjacency, depth, useHubs ? hubs : none);
      reached.set(key, set);
    }
    return set;
  };
  const free = new Map(named.map((term) => [term, withinCached(linked.get(term)!, false)]));
  const guarded = hubs.size ? new Map(named.map((term) => [term, withinCached(linked.get(term)!, true)])) : free;
  const hubOnly: [string, string][] = [];
  const apart: [string, string][] = [];
  let hops: number | null = null;
  named.forEach((a, i) => {
    for (const b of named.slice(i + 1)) {
      const goal = linked.get(b)!;
      const reach = free.get(a)!;
      if ([...goal].some((id) => reach.has(id))) {
        hops = Math.max(hops ?? 0, Math.min(...[...goal].flatMap((id) => reach.get(id) ?? [])));
        if (hubs.size && ![...goal].some((id) => guarded.get(a)!.has(id))) hubOnly.push([a, b]);
      } else {
        apart.push([a, b]);
      }
    }
  });
  return { apart, hubOnly, hops };
}

/**
 * Find the string property values that hold every word of a term.
 *
 * @param terms (string[]): the terms.
 * @param explicit (boolean): the caller gave the terms; see termParts.
 * @param entities (Entity[]): the entities whose properties to read, placeholders left out.
 * @return (Map<string, MatchedValue[]>): each held term's first VALUE_POOL values, by entity id then property.
 */
function storedValues(terms: string[], explicit: boolean, entities: Entity[]): Map<string, MatchedValue[]> {
  const stored = entities
    .filter((e) => !e.placeholder)
    .sort((a, b) => comparePy(a.id, b.id))
    .flatMap((e) =>
      Object.keys(e.properties)
        .sort(comparePy)
        .flatMap((key): [string, string, string, string][] => {
          const value = e.properties[key];
          return typeof value === "string" ? [[e.id, key, value, plain(value)]] : [];
        }),
    );
  const found = new Map<string, MatchedValue[]>();
  for (const term of terms) {
    const [words, exact, folded] = termParts(term, explicit);
    if (!words.length || exact) continue;
    const [figs, groups, wanted] = [figures(folded), digitGroups(folded), numbers(folded)];
    const starts = words.map(wordStart);
    const held = stored
      .filter(([, , , folded]) => starts.every((s) => folded.includes(s)))
      .filter(([, , value]) => covers(words, value, false, figs, groups, wanted))
      .slice(0, VALUE_POOL)
      .map(([entity_id, property, value]) => ({
        term,
        entity_id,
        property,
        value: [...value].slice(0, MAX_VALUE_CHARS).join(""),
      }));
    if (held.length) found.set(term, held);
  }
  return found;
}

/**
 * Give the start that a word's singular and plural share, so folded text holding either form contains it.
 *
 * @param word (string): the folded word.
 * @return (string): the shared start.
 */
function wordStart(word: string): string {
  return stem(word).replace(/(?:is|y)$/, "");
}

/**
 * Give the word starts of some terms, all of which any text holding the term contains.
 *
 * @param terms (string[]): the terms.
 * @param explicit (boolean): the caller gave the terms; see termParts.
 * @return (string[][]): the starts of each term's words, terms that match only whole names left out.
 */
function spellingsOf(terms: string[], explicit: boolean): string[][] {
  return terms
    .map((t) => termParts(t, explicit))
    .filter(([words, exact]) => words.length && !exact)
    .map(([words]) => words.map(wordStart));
}

/**
 * Report whether an entity's stored properties hold every spelling of some list.
 *
 * @param spellings (string[][]): the word starts of each term, from spellingsOf.
 * @param held (string): the properties as stored JSON.
 * @return (boolean): true when they may hold a term, or do not parse; the caller checks the words.
 */
export function holdsSpelling(spellings: string[][], held: string): boolean {
  try {
    const text = held.includes("\\u") ? plain(JSON.stringify(JSON.parse(held))) : held.toLowerCase();
    return spellings.some((words) => words.every((s) => text.includes(s)));
  } catch {
    return true;
  }
}

/**
 * List the entities a term could mean, when no single one bears it as its whole name or alias.
 *
 * @param term (string): the term.
 * @param folded (string): the folded term.
 * @param entities (Entity[]): the entities the term matches.
 * @return (TermAmbiguity | null): the entities sharing the whole name, else all of them, or null for fewer than two.
 */
function ambiguityOf(term: string, folded: string, entities: Entity[]): TermAmbiguity | null {
  const exact = entities.filter((e) => [e.name, ...e.aliases].some((n) => pyStrip(plain(n)) === folded));
  const rivals = [...(exact.length ? exact : entities)].sort((a, b) => comparePy(a.id, b.id));
  if (rivals.length < 2) return null;
  const shown = rivals.slice(0, MAX_MATCHES).map(({ id, name, type }) => ({ id, name, type }));
  return { term, count: rivals.length, entities: shown };
}

/**
 * Say what keeps a question from being answerable: one entry per term, pair, or set of terms at fault.
 *
 * @param coverage (TermCoverage[]): the coverage of each term.
 * @param apart ([string, string][]): the pairs of terms whose entities do not connect.
 * @param hubOnly ([string, string][]): the pairs joined only through a hub.
 * @param shared (boolean): one passage covers every term passages cover.
 * @param later (ReadonlySet<string>): the missing terms that name an entity stored after the time read.
 * @return (MissingInformation[]): the entries, none when the verdict is answerable.
 */
function missingInformation(
  coverage: TermCoverage[],
  apart: [string, string][],
  hubOnly: [string, string][],
  shared: boolean,
  later: ReadonlySet<string> = new Set(),
): MissingInformation[] {
  if (!coverage.length) return [{ reason: "no_terms", terms: [], suggestion: null }];
  const out: MissingInformation[] = [];
  for (const { status, term } of coverage) {
    if (status === "missing")
      out.push({ reason: later.has(term) ? "stored_later" : "not_stored", terms: [term], suggestion: null });
    if (status === "schema_only") out.push({ reason: "schema_only", terms: [term], suggestion: null });
  }
  for (const terms of apart) out.push({ reason: "not_connected", terms, suggestion: null });
  for (const terms of hubOnly) out.push({ reason: "hub_only", terms, suggestion: null });
  if (!shared) {
    const terms = coverage.filter((c) => c.status === "passage").map((c) => c.term);
    out.push({ reason: "no_shared_passage", terms, suggestion: null });
  }
  return out;
}

/**
 * Index the relations both ways between their endpoints, and find the hubs among them.
 *
 * @param relations (Relation[]): the relations.
 * @return ([Map<string, Set<string>>, Set<string>]): each entity's neighbours, and the ids with HUB_DEGREE relations or more.
 */
function relationGraph(relations: Relation[]): [Map<string, Set<string>>, Set<string>] {
  const adjacency = new Map<string, Set<string>>();
  const degree = new Map<string, number>();
  const link = (a: string, b: string) => adjacency.set(a, (adjacency.get(a) ?? new Set<string>()).add(b));
  for (const r of relations) {
    link(r.from_entity, r.to_entity);
    link(r.to_entity, r.from_entity);
    for (const eid of new Set([r.from_entity, r.to_entity])) degree.set(eid, (degree.get(eid) ?? 0) + 1);
  }
  return [adjacency, new Set([...degree].filter(([, n]) => n >= HUB_DEGREE).map(([eid]) => eid))];
}

/**
 * The verdict for a question's coverage.
 *
 * @param missing (number): how many terms nothing stored covers.
 * @param total (number): how many terms were checked.
 * @param joined (boolean): whether the covered terms connect without a hub.
 * @return (AnswerabilityReport["verdict"]): the verdict.
 */
function verdictOf(missing: number, total: number, joined: boolean): AnswerabilityReport["verdict"] {
  if (missing === total) return "not_answerable";
  if (missing) return "partial";
  return joined ? "answerable" : "uncertain";
}

/**
 * Judge whether a graph holds what a question asks about, by lexical matching only.
 *
 * @param question (string): the question.
 * @param terms (string[] | null): the terms to check, or null to take them from the question.
 * @param given (Entity[]): the entities to match; a placeholder never matches, since no source gave its name or type.
 * @param relations (Relation[]): the relations to match and walk.
 * @param keys (Iterable<string>): the property and preference keys to match.
 * @param schema (ParsedSchema | null): its entity types, definitions, and relation types match too.
 * @param depth (number): the most hops between matched entities.
 * @param passages (Map<string, string>): quotable passage texts and their chunk ids; a term no graph record covers is covered when one passage holds all its words, and the terms so covered connect when one passage covers them all.
 * @param types ([Iterable<string>, Iterable<string>] | null): every stored entity type, placeholders left out, and every current relation type, or null to take them from given and relations; given them, given need only hold every entity a term can match, and relations every one within depth - 1 hops of those.
 * @param hasDecisions (boolean): whether the namespace has a decision visible at the requested time.
 * @param values (Map<string, MatchedValue[]>): the stored values holding each term, from storedValues; they cover a term nothing else does, and the entities that hold them must connect as matched entities do.
 * @param storedLater (Entity[]): the entities stored after the time read; their names still make one term, which is missing as stored_later.
 * @return (AnswerabilityReport): the coverage of each term, the connectivity, what is missing, and the verdict.
 */
export function answerability(
  question: string,
  terms: string[] | null,
  given: Entity[],
  relations: Relation[],
  keys: Iterable<string>,
  schema: ParsedSchema | null,
  depth: number,
  passages: Map<string, string> = new Map(),
  types: [Iterable<string>, Iterable<string>] | null = null,
  hasDecisions = false,
  values: Map<string, MatchedValue[]> = new Map(),
  storedLater: Entity[] = [],
): AnswerabilityReport {
  const entities = given.filter((e) => !e.placeholder);
  const later = storedLater.filter((e) => !e.placeholder);
  const definitions = definitionIndex(schema);
  const found = schemaForms(schema, definitions);
  const phrases = relationPhrases(schema, phrase);
  const spoken = phrase(question);
  const explicit = terms !== null;
  const asked = terms ?? graphTerms(question, [...entities, ...later], found);
  const dates = explicit ? new Set<string>() : dateWords(question);
  const soft = explicit ? new Set<string>() : softWords(question);
  const entityTypes = new Set(types?.[0] ?? entities.map((e) => e.type));
  const relationTypes = new Set(types?.[1] ?? relations.map((r) => r.type));
  const held = groundedTerms(schema, entityTypes, relationTypes);
  const typeNames = new Set([...entityTypes, ...(schema?.entities ?? []).map((e) => e.name)]);
  const isHeld = (kind: TermCoverage["status"], term: string): boolean =>
    !(kind in held) || held[kind as keyof typeof held].has(term);
  const own = (names: Iterable<string>) =>
    new Map<string, Array<readonly [string, boolean]>>([...names].map((n) => [n, [[n, false] as const]]));
  const kinds: Array<[TermCoverage["status"], Map<string, Array<readonly [string, boolean]>>]> = [
    ["type", new Map([...own(entityTypes), ...found.type])],
    ["definition", found.definition],
    ["relation", new Map([...own(relationTypes), ...found.relation])],
    ["property", own(keys)],
  ];
  const matches = new Map<string, readonly [string[], boolean, string[]]>();
  const linked = new Map<string, Set<string>>();
  const byName = new Map<string, boolean>();
  const ambiguities: TermAmbiguity[] = [];
  for (const term of asked) {
    const [words, exact, folded] = termParts(term, explicit);
    const namedBy = entities.filter((e) => namesMatch(e, words, exact, folded));
    const matched = namedBy.map((e) => e.id);
    byName.set(
      term,
      namedBy.some((e) => namesMatch(e, words, exact, folded, false)),
    );
    const ambiguity = ambiguityOf(term, folded, namedBy);
    if (ambiguity !== null) ambiguities.push(ambiguity);
    matches.set(term, [words, exact, matched]);
    if (matched.length) linked.set(term, new Set(matched));
  }
  const anchors = [...linked.keys()].map((t) => stemSet(matches.get(t)![0].flatMap(grams)));
  const said = new Map(
    [...passages.keys()]
      .map((text) => [text, quotedStems(text)] as const)
      .filter(([text, stems]) => !anchors.length || anchors.some((a) => holds(a, stems, text))),
  );
  kinds.push(["passage", new Map([...said.keys()].map((text) => [text, [[passages.get(text)!, false] as const]]))]);
  const [adjacency, hubs] = relationGraph(relations);
  const stored = held.relation;
  if (linked.size) {
    const around = near(new Set([...linked.values()].flatMap((ids) => [...ids])), adjacency, depth - 1);
    const close = relations.filter((r) => around.has(r.from_entity) || around.has(r.to_entity)).map((r) => r.type);
    held.relation = groundedTerms(schema, [], close).relation;
  }
  const coverage: TermCoverage[] = [];
  const quoted: Array<Set<string>> = [];
  const joining = new Map<string, Set<string>>();
  for (const term of asked) {
    const [words, exact, entityIds] = matches.get(term)!;
    if (!entityIds.length && soft.has(term)) continue;
    const groups = digitGroups(plain(term));
    let matched = entityIds;
    let status: TermCoverage["status"] = matched.length ? "entity" : "missing";
    let certified = false;
    if (!matched.length && !exact) {
      let declared: Array<readonly [string, boolean]> = [];
      const figs = figures(plain(term));
      const wanted = numbers(plain(term));
      const stems = stemSet([...tokens(question), ...tokens(term)]);
      const need = stemSet(words.flatMap(grams));
      const heard = [spoken, phrase(term)];
      const typed = words.map((w) => TYPE_PLURALS.get(w) ?? w);
      const coversAs = (kind: TermCoverage["status"], form: string, substring: boolean): boolean =>
        covers(words, form, substring, figs, groups, wanted) ||
        (kind === "type" && covers(typed, form, substring, figs, groups, wanted));
      const names = (kind: TermCoverage["status"], form: string): boolean =>
        kind === "passage"
          ? holds(need, said.get(form)!, form) &&
            [...figs].every((f) => figures(plain(form)).has(f)) &&
            holdsGroups(plain(form), groups) &&
            holdsNumbers(numbers(plain(form)), wanted)
          : kind !== "type" || typeNames.has(form)
            ? coversAs(kind, form, true) && (kind !== "relation" || says(form, phrases, heard))
            : coversAs(kind, form, false) && spells(form, stems, tokens);
      for (const [kind, named] of kinds) {
        if (kind === "passage" && hasDecisions && words.length === 1 && DECISION_TERMS.has(stem(words[0]!))) {
          status = "type";
          matched = ["Decision"];
          break;
        }
        const covered = words.length ? [...named.keys()].filter((form) => names(kind, form)) : [];
        const hits = covered.flatMap((form) => named.get(form)!);
        let live: Array<readonly [string, boolean]> = [];
        if (kind === "definition") {
          for (const form of covered) {
            for (const [name, owners] of definitions.owners.get(form)!) {
              if (owners.some((owner) => held.type.has(owner))) live.push([name, definitions.certified.get(name)!]);
            }
          }
        } else {
          live = hits.filter(([t]) => isHeld(kind, t));
        }
        if (live.length) {
          status = kind;
          matched = live.map(([t]) => t);
          certified = live.some(([, c]) => c);
          break;
        }
        if (!declared.length) declared = hits.filter(([t]) => kind !== "relation" || !stored.has(t));
      }
      if (status === "missing" && values.has(term)) {
        status = "value";
        matched = values.get(term)!.map((v) => v.entity_id);
      }
      if (status === "missing" && declared.length) {
        status = "schema_only";
        matched = declared.map(([t]) => t);
        certified = declared.some(([, c]) => c);
      }
    }
    if (status === "missing" && dates.has(term)) continue;
    if (status === "passage") quoted.push(new Set(matched));
    if (status === "entity" || status === "value") joining.set(term, new Set(matched));
    coverage.push({
      term,
      status,
      matches: [...new Set(matched)].sort(comparePy).slice(0, MAX_MATCHES),
      certified,
      matched: status === "entity" ? (byName.get(term) ? "name" : "alias") : null,
    });
  }
  const { apart, hubOnly, hops } = termLinks(joining, adjacency, depth, hubs);
  const missing = coverage.filter((c) => c.status === "schema_only" || c.status === "missing").map((c) => c.term);
  const shared = !quoted.length || [...quoted[0]!].some((cid) => quoted.every((cids) => cids.has(cid)));
  const connected = !apart.length && shared;
  const hidden = new Set(missing.filter((t) => later.some((e) => namesMatch(e, ...termParts(t, explicit)))));
  return {
    question,
    verdict: verdictOf(missing.length, coverage.length, connected && !hubOnly.length),
    terms: coverage,
    missing,
    connected,
    hops,
    hub_only: hubOnly,
    matched_values: asked.flatMap((term) => (values.get(term) ?? []).slice(0, MAX_MATCHES)),
    missing_information: missingInformation(coverage, apart, hubOnly, shared, hidden),
    ambiguities,
    note: null,
  };
}

/**
 * Read the current relations within depth - 1 hops of some entities.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace.
 * @param start (Iterable<string>): the entity ids to start from.
 * @param depth (number): the most hops between matched entities.
 * @return (Map<string, Relation>): the relations by id.
 */
async function answerWalk(
  store: GraphPrimitives,
  ns: string,
  start: Iterable<string>,
  depth: number,
): Promise<Map<string, Relation>> {
  let level = [...new Set(start)].sort(comparePy);
  const seen = new Set(level);
  const walked = new Map<string, Relation>();
  for (let hop = 0; hop < depth; hop++) {
    const next = new Set<string>();
    for (const rels of (await neighbors(store, ns, level)).values()) {
      for (const r of rels) {
        walked.set(r.id, r);
        for (const eid of [r.from_entity, r.to_entity]) if (!seen.has(eid)) next.add(eid);
      }
    }
    level = [...next].sort(comparePy);
    for (const eid of level) seen.add(eid);
  }
  return walked;
}

/**
 * Read only what answerability needs through an answerKeys index, for the same report as a full scan.
 *
 * @param graph (GraphAccess): the graph, for its schema.
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace.
 * @param question (string): the question.
 * @param terms (string[] | null): the terms to check, or null to take them from the question.
 * @param depth (number): the most hops between matched entities.
 * @param index (AnswerReads): the entities holding any, or every, of some keys, and the namespace's vocabulary.
 * @return ([Entity[], Relation[], [Set<string>, Set<string>], string[]]): the entities a term can match, the current relations within depth - 1 hops of the matched ones, the stored entity and relation types, and the property keys.
 */
async function answerReads(
  graph: GraphAccess,
  store: GraphPrimitives,
  ns: string,
  question: string,
  terms: string[] | null,
  depth: number,
  index: AnswerReads,
): Promise<[Entity[], Relation[], [Set<string>, Set<string>], string[]]> {
  const [candidates, readVocabulary] = index;
  const found = new Map<string, Entity>();
  const fetch = async (keys: string[], every: boolean): Promise<void> => {
    for (const e of await candidates(keys, every)) found.set(e.id, e);
  };
  const explicit = terms !== null;
  let asked = terms;
  if (asked === null) {
    const forms = schemaForms(graph.schema);
    const pairs = new Set(termWords(question).flatMap((w) => heads(w).map((pair) => `head:${pair}`)));
    if (pairs.size) await fetch([...pairs].sort(comparePy), false);
    const stems = questionWords(question, graphNames(found.values(), forms)).map(stem);
    const runs = new Set<string>();
    for (let i = 0; i < stems.length; i++) {
      for (let j = i + 2; j <= stems.length; j++) runs.add(`phrase:${stems.slice(i, j).join(" ")}`);
    }
    await fetch([...runs].sort(comparePy), false);
    asked = graphTerms(question, found.values(), forms);
  }
  const parts = asked.map((t) => termParts(t, explicit));
  for (const keys of new Set(parts.map((part) => termKeys(...part).join("\n")))) {
    if (keys) await fetch(keys.split("\n"), true);
  }
  const entities = [...found.keys()].sort(comparePy).map((eid) => found.get(eid)!);
  const matched = entities.filter((e) => !e.placeholder && parts.some((part) => namesMatch(e, ...part)));
  const walked = await answerWalk(
    store,
    ns,
    matched.map((e) => e.id),
    depth,
  );
  const vocabulary = await readVocabulary();
  const types = new Set(vocabulary.types.filter(([, placeholder]) => !placeholder).map(([type]) => type));
  const relations = [...walked.keys()].sort(comparePy).map((rid) => walked.get(rid)!);
  return [entities, relations, [types, new Set(vocabulary.relation_types)], vocabulary.keys];
}

/**
 * The answer-key reads of a namespace: the store's own, or an in-process index kept until its write token changes.
 *
 * The in-process index is built from the seed index's entities and one read of the current relations.
 *
 * @param graph (GraphAccess): the graph, for its seed and answer index caches.
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace.
 * @return (AnswerReads | null): the candidate, vocabulary, and property value reads, or null when neither the store nor the seed index has them.
 */
async function answerIndex(graph: GraphAccess, store: GraphPrimitives, ns: string): Promise<AnswerReads | null> {
  if (store.answerCandidates != null) {
    const candidates = store.answerCandidates.bind(store);
    const vocabulary = store.answerVocabulary!.bind(store);
    const holders = store.valueCandidates?.bind(store);
    return [
      async (keys, every) => (await candidates(ns, keys, every)).map(decodeEntity),
      () => vocabulary(ns),
      async (spellings) => (holders ? (await holders(ns, spellings)).map(decodeEntity) : await scanEntities(store, ns)),
    ];
  }
  const entries = await seedIndex(store, ns, graph.seedIndex);
  if (entries === null) return null;
  const token = graph.seedIndex.get(ns)![0];
  let held = graph.answerIndex.get(ns);
  if (held === undefined || held[0] !== token) {
    held = [
      token,
      await answerKeysOf(
        store,
        ns,
        entries.map(([entity]) => entity),
      ),
    ];
    graph.answerIndex.set(ns, held);
  }
  const [owners, vocabulary] = held[1];
  const candidates = async (keys: string[], every: boolean): Promise<Entity[]> => {
    const found = [...new Set(keys)].map((key) => owners.get(key) ?? new Map<string, Entity>());
    if (!found.length) return [];
    const merged = new Map<string, Entity>();
    for (const owned of found) for (const [eid, e] of owned) merged.set(eid, e);
    const ids = [...merged.keys()].filter((eid) => !every || found.every((owned) => owned.has(eid)));
    return ids.sort(comparePy).map((eid) => merged.get(eid)!);
  };
  const holders = async (spellings: string[][]): Promise<Entity[]> =>
    entries
      .filter(([, folded]) => spellings.some((words) => words.every((s) => folded.includes(s))))
      .map(([entity]) => entity);
  return [candidates, async () => vocabulary, holders];
}

/**
 * Index some entities by their answer keys, and read the vocabulary answerVocabulary gives, with the relations.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace.
 * @param entities (Entity[]): every entity in the namespace.
 * @return (AnswerIndex): the entities holding each key by id, and the entity types with their placeholder flag, the current relation types, and the property keys.
 */
async function answerKeysOf(store: GraphPrimitives, ns: string, entities: Entity[]): Promise<AnswerIndex> {
  const owners = new Map<string, Map<string, Entity>>();
  for (const e of entities) {
    for (const key of answerKeys([e.name, ...e.aliases])) {
      if (!owners.has(key)) owners.set(key, new Map());
      owners.get(key)!.set(e.id, e);
    }
  }
  const relations = await scanRelations(store, ns);
  const types = new Map<string, [string, boolean]>();
  for (const e of entities) types.set(`${e.type}\0${e.placeholder}`, [e.type, e.placeholder]);
  const vocabulary: AnswerVocabulary = {
    types: [...types.values()],
    relation_types: [...new Set(relations.map((r) => r.type))],
    keys: [...new Set([...entities, ...relations].flatMap((item) => Object.keys(item.properties)))],
  };
  return [owners, vocabulary];
}

const MAX_TYPO_WORD = 40;

/**
 * The stems of the words one deleted, swapped, changed, or added letter away from a word, trying the letters of its own alphabet.
 *
 * @param word (string): the folded word.
 * @return (Set<string>): the stems, the word's own left out.
 */
function edits(word: string): Set<string> {
  const chars = [...word];
  const letters = new Set([..."abcdefghijklmnopqrstuvwxyz", ...chars]);
  for (const c of chars) {
    const start = c.codePointAt(0)! & ~127;
    if (start === 0 || UNSPACED.test(c)) continue;
    for (let at = start; at < start + 128; at++) {
      const other = String.fromCodePoint(at);
      if (LETTER.test(other) && plain(other) === other) letters.add(other);
    }
  }
  const words = new Set<string>();
  for (let i = 0; i <= chars.length; i++) {
    const [a, b] = [chars.slice(0, i).join(""), chars.slice(i)];
    if (b.length) words.add(a + b.slice(1).join(""));
    if (b.length > 1) words.add(a + b[1] + b[0] + b.slice(2).join(""));
    for (const c of letters) {
      if (b.length) words.add(a + c + b.slice(1).join(""));
      words.add(a + c + b.join(""));
    }
  }
  const out = new Set([...words].map(stem));
  out.delete(stem(word));
  return out;
}

/**
 * Read the namespace and judge whether it holds what a question asks about; see answerability. A store with a seedCandidates read is judged, when asOf is null, over the entities the question names and those within depth hops of them, and the report has truncated set to true. Any other store is judged, when asOf is null, from what answerReads reads through answerIndex, for the same report as a full read. A term no graph record covers is then looked for in the quotable source passages, as retrieve quotes them, and in the title, summary, and rationale of each decision retrieve can show, which counts as a passage with the decision's id, and last in the string property values of the entities: all of them, or those already read on a store with a seedCandidates read.
 *
 * @param graph (GraphAccess): the graph, for its schema.
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace.
 * @param question (string): the question.
 * @param terms (string[] | null): the terms to check, or null to take them from the question.
 * @param asOf (AsOf | null): judge the graph as it stood at this time, or null for now.
 * @param depth (number): the most hops between matched entities.
 * @return (AnswerabilityReport): the coverage of each term, the connectivity, and the verdict.
 */
export async function checkAnswerable(
  graph: GraphAccess,
  store: GraphPrimitives,
  ns: string,
  question: string,
  terms: string[] | null,
  asOf: ops.AsOf | null,
  depth: number,
): Promise<AnswerabilityReport> {
  const asked = ops.explicit(asOf);
  const seeded = asked === null && store.seedCandidates !== undefined;
  const index = asOf === null && !seeded ? await answerIndex(graph, store, ns) : null;
  const indexed = index !== null;
  let entities: Entity[];
  let relations: Relation[] = [];
  let keys: string[] = [];
  let types: [Set<string>, Set<string>] | null = null;
  let later: Entity[] = [];
  if (seeded) {
    const [found] = await seed(graph, store, ns, [question, ...(terms ?? [])].join(" "), MAX_POOL, "bm25", null, null);
    const seedIds = found.map(([e]) => e.id);
    const [dist, walked] = await traverse(store, ns, seedIds, "bfs", depth, MAX_POOL, MAX_POOL, asOf, false, false);
    relations = walked;
    const known = new Map(found.map(([e]) => [e.id, e]));
    await load(store, ns, known, dist.keys());
    entities = [...dist.keys()].flatMap((eid) => known.get(eid) ?? []);
  } else if (index !== null) {
    [entities, relations, types, keys] = await answerReads(graph, store, ns, question, terms, depth, index);
  } else {
    entities = await scanEntities(store, ns);
  }
  const preferences = await ops.preferencesAsOf(store, ns, asOf);
  if (asked === null) {
    if (!seeded && !indexed) relations = await scanRelations(store, ns, asOf);
  } else {
    relations = await ops.relationsAsOf(store, ns, asked, {});
    const visible = await visibleAt(store, ns, entities, asked, preferences);
    later = entities.filter((e) => !visible.has(e.id));
    entities = await ops.entitiesAsOf(
      store,
      ns,
      entities.filter((e) => visible.has(e.id)),
      asked,
    );
  }
  if (!indexed) keys = [...entities, ...relations].flatMap((item) => Object.keys(item.properties));
  keys = [...keys, ...preferences.map((p) => p.key)];
  let report = answerability(
    question,
    terms,
    entities,
    relations,
    keys,
    graph.schema,
    depth,
    new Map(),
    types,
    false,
    new Map(),
    later,
  );
  if (report.missing.length) {
    const hits = await passageHits(store, ns, tokens(report.missing.join(" ")), Number.MAX_SAFE_INTEGER, asOf);
    const passages = new Map(hits.map((h) => [quoted(h.passage!.section, h.passage!.text), h.id]));
    let decisions = await decisionsAt(store, ns, asOf);
    if (asked !== null) decisions = await visibleDecisions(store, ns, new Map(), decisions, asked, preferences);
    for (const d of decisions) passages.set(decisionText(d), d.id);
    const holders = index === null ? entities : await index[2](spellingsOf(report.missing, terms !== null));
    const values = storedValues(report.missing, terms !== null, holders);
    if (indexed && values.size > 1) {
      const owners = [...values.values()].flatMap((held) => held.map((v) => v.entity_id));
      const walked = new Map([
        ...relations.map((r) => [r.id, r] as const),
        ...(await answerWalk(store, ns, owners, depth)),
      ]);
      relations = [...walked.keys()].sort(comparePy).map((rid) => walked.get(rid)!);
    }
    report = answerability(
      question,
      terms,
      entities,
      relations,
      keys,
      graph.schema,
      depth,
      passages,
      types,
      decisions.length > 0,
      values,
      later,
    );
  }
  if (
    report.verdict === "not_answerable" &&
    report.missing.length &&
    (await emptyReason(store, ns, "")) === "empty_graph"
  ) {
    report.missing_information = [{ reason: "empty_graph", terms: report.missing, suggestion: null }];
  }
  const close = new Map<string, Set<string>>();
  for (const { reason, terms: held } of report.missing_information) {
    const word = held[0] ?? "";
    if (reason !== "not_stored" || seeded || cpLen(word) < 3 || cpLen(word) > MAX_TYPO_WORD) continue;
    if ([...word].every((c) => LETTER.test(c))) close.set(word, edits(plain(word)));
  }
  if (close.size) {
    const near = [...new Set([...close.values()].flatMap((words) => [...words]))].sort(comparePy);
    const keys = near.map((w) => `word:${w}`);
    const held = index === null ? entities : await index[0](keys, false);
    const named = new Map<string, Entity>();
    for (const e of [...held].sort((a, b) => comparePy(a.id, b.id))) {
      if (e.placeholder) continue;
      for (const w of plainRuns(fold(e.name)).map(stem)) if (!named.has(w)) named.set(w, e);
    }
    for (const info of report.missing_information) {
      const words = info.reason === "not_stored" ? close.get(info.terms[0]!) : undefined;
      if (words === undefined) continue;
      const found = [...words].flatMap((w) => named.get(w) ?? []);
      info.suggestion = found.sort((a, b) => comparePy(a.id, b.id))[0]?.name ?? null;
    }
  }
  if (seeded) report.truncated = true;
  return report;
}
