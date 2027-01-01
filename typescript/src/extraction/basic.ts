import { LLM_HINT } from "../errors.js";
import { log } from "../internal/log.js";
import { MARK_CLASS } from "../internal/marks.js";
import { PY_WS_CLASS, pySplit, pySplitLines } from "../internal/py.js";
import {
  CASELESS_LETTER,
  DECIMAL_CLASS,
  LETTER_CLASS,
  lower,
  UPPERCASE_CLASS,
  WORD_CLASS,
} from "../internal/unicode.js";
import { type InsertWarning, insertWarning, type ParsedDocument, type ParsedExtraction } from "../models.js";
import type { Extractor } from "../protocols.js";
import {
  assembleExtraction,
  FALLBACK_TYPE,
  logPartialFailures,
  type RawEntity,
  type RawRelation,
  WarningSink,
} from "./extractor.js";

const DOT = ".\u2024\ufe52\uff0e";
const ENDS_IN_DOT = `${DOT}\u2025\u2026\u33c2\u33c7\u33d8\ufe19\ufe30`;

/**
 * Build the pattern of a run of capitalized words, from the classes of characters a text can hold.
 *
 * @param of ((cls: string) => string): the characters of a class to look for.
 * @return (RegExp): the pattern.
 */
function capPattern(of: (cls: string) => string): RegExp {
  const word = `[${of(`${WORD_CLASS}${MARK_CLASS}`)}&.'\\-]`;
  const start = `(?<![${of(`${WORD_CLASS}${MARK_CLASS}${ENDS_IN_DOT}`)}])[${of(DOT)}]`;
  const name = `(?:${start})?[${of(UPPERCASE_CLASS)}]${word}*(?:[+#]+(?![${of(LETTER_CLASS)}+#])${word}*)?`;
  const space = `[${of(PY_WS_CLASS)}]+`;
  return new RegExp(`(${name}(?:${space}(?:of${space})?${name})*)(?:${space}[${of(DECIMAL_CLASS)}]${word}*)*`, "gu");
}

/**
 * List the ASCII characters of a class, since a small class matches much faster than one with every script.
 *
 * @param cls (string): the class, without its brackets.
 * @return (string): its ASCII characters, escaped.
 */
function asciiOf(cls: string): string {
  const held = new RegExp(`[${cls}]`, "u");
  const codes = Array.from({ length: 128 }, (_, code) => code).filter((code) => held.test(String.fromCharCode(code)));
  return codes.map((code) => `\\u{${code.toString(16)}}`).join("");
}

const CAP = capPattern((cls) => cls);
const ASCII_CAP = capPattern(asciiOf);
const ITEM = new RegExp(
  `^[${PY_WS_CLASS}]*(?:[-*+\u2022][${PY_WS_CLASS}]|[0-9]+[.)][${PY_WS_CLASS}]|[^${PY_WS_CLASS}:]+:(?:[${PY_WS_CLASS}]|$))`,
  "u",
);
const ROW = new RegExp(`\\||[^${PY_WS_CLASS}]\\t+[^${PY_WS_CLASS}]|[,;]["']?[${LETTER_CLASS}]`, "u");
const HAS_WORD = new RegExp(`[${WORD_CLASS}]`, "u");
const LOWER_START = new RegExp(`^[${PY_WS_CLASS}]*(?![${UPPERCASE_CLASS}])[${LETTER_CLASS}]`, "u");
const LOWER_END = new RegExp(
  `(?:^|[${PY_WS_CLASS}])(?![${UPPERCASE_CLASS}])[${LETTER_CLASS}][^${PY_WS_CLASS}]*[${PY_WS_CLASS}]*$`,
  "u",
);
const ARTICLES = new Set(["the", "la", "le", "les", "el", "los", "las", "die", "der", "das"]);
const BEFORE_OF = new Set(
  "all any both either few half many more most much neither none one part several some that these this those three two".split(
    " ",
  ),
);
const CASELESS = new RegExp(CASELESS_LETTER, "u");
const NON_ASCII = /\P{ASCII}/u;
const SENT = new RegExp(`(?<=[.!?])[${PY_WS_CLASS}]+`, "u");
const OPENERS = new Set(
  [
    "about across action actions after afterwards again agenda agreed already also although always and anyway",
    "apparently as asked at attendees basically because before besides but by called consequently currently decided",
    "despite discussed during each earlier emailed eventually every finally for fortunately from furthermore hello",
    "hence hi honestly how however if in initially instead into joined later luckily maybe meanwhile met moreover",
    "never nevertheless next nonetheless note notes now often on once or otherwise overall participants perhaps please",
    "previously recently reviewed sent since so sometimes soon spoke still subject summary talked then therefore",
    "though through throughout thus today todo told tomorrow tonight unfortunately unless until upon usually via what",
    "when whenever where whereas which while why with within without yes yesterday yet",
  ]
    .join(" ")
    .split(" "),
);
const ALONE = new Set(
  [
    "the a an he she it they we you i this that these those there here his her their our your its monday",
    "tuesday wednesday thursday friday saturday sunday january february march april may june july august",
    "september october november december",
  ]
    .join(" ")
    .split(" "),
);

/**
 * Collapse the whitespace in a matched name and strip the sentence punctuation after it, keeping a leading dot.
 *
 * @param name (string): the matched text.
 * @return (string): the cleaned name.
 */
function clean(name: string): string {
  const joined = pySplit(name).join(" ");
  let end = joined.length;
  while (end > 0 && ".,;:!?".includes(joined[end - 1]!)) end--;
  return joined.slice(0, end);
}

/**
 * Tell whether a word at the start of a capitalised run is dropped: an opener, or the "of" one leaves behind.
 *
 * @param word (string): the cleaned word.
 * @param beforeOf (boolean): "of" follows, so a word such as one, most, or those is dropped too.
 * @return (boolean): true when the name starts after the word.
 */
function skipped(word: string, beforeOf: boolean): boolean {
  if (word === "of" || (beforeOf && BEFORE_OF.has(lower(word)))) return true;
  const tail = Array.from(word).slice(1).join("");
  return OPENERS.has(lower(word)) && tail === lower(tail);
}

/**
 * Return the cleaned name in a capitalised run without leading sentence openers or a possessive 's that ends it.
 *
 * @param match (RegExpMatchArray): a match of the capitalised-run pattern.
 * @return (string): the name, or "" when the run is only openers, a pronoun, a weekday, or a month.
 */
function nameOf(match: RegExpMatchArray): string {
  const lead = pySplit(match[1]!).map(clean);
  const words = pySplit(match[0]);
  const last = lead.length - 1;
  if (lead[last]!.endsWith("'s")) {
    lead[last] = lead[last]!.slice(0, -2);
    words[last] = lead[last]!;
  }
  let skip = 0;
  while (skip < lead.length && skipped(lead[skip]!, lead[skip + 1] === "of")) skip++;
  const rest = lead.slice(skip);
  if (rest.length === 0 || (rest.length === 1 && ALONE.has(lower(rest[0]!)))) return "";
  return clean(words.slice(skip).join(" "));
}

/**
 * Tell whether a line goes on with the sentence of the line before it, as wrapped prose does.
 *
 * @param prev (string): the line before.
 * @param line (string): the line.
 * @return (boolean): true when both hold a word, the line is no list item or key: value field, neither is a table row, and one of them ends or starts with a lowercase word.
 */
function goesOn(prev: string, line: string): boolean {
  if ([prev, line].some((one) => !HAS_WORD.test(one) || ROW.test(one)) || ITEM.test(line)) return false;
  return LOWER_END.test(prev) || LOWER_START.test(line);
}

/**
 * Split text into sentences, ending one also at a line break that wrapped prose would not have.
 *
 * @param text (string): the text.
 * @return (string[][]): the lines of each sentence.
 */
function units(text: string): string[][] {
  const found: string[][] = [];
  for (const sentence of text.split(SENT)) {
    let prev = "";
    for (const line of pySplitLines(sentence)) {
      if (!found.length || !goesOn(prev, line)) found.push([]);
      found[found.length - 1]!.push(line);
      prev = line;
    }
  }
  return found;
}

/**
 * Drop a leading article from a name when the text also has the name without it.
 *
 * @param name (string): the name.
 * @param names (Set<string>): every name in the text.
 * @return (string): the name without the article, or the name as it is.
 */
function bare(name: string, names: Set<string>): string {
  const space = name.indexOf(" ");
  const rest = space < 0 ? "" : name.slice(space + 1);
  return space >= 0 && ARTICLES.has(lower(name.slice(0, space))) && names.has(rest) ? rest : name;
}

/**
 * List the distinct names in a text that capital letters mark, in text order; none runs over a sentence end.
 *
 * A name such as University of Oxford is listed as its parts, so another text that says only Oxford shares one.
 *
 * @param text (string): the text.
 * @return (string[]): the names.
 */
export function capitalizedNames(text: string): string[] {
  const lines = text.split(SENT).flatMap((part) => pySplitLines(part));
  const found = lines.flatMap((line) => Array.from(line.matchAll(NON_ASCII.test(line) ? CAP : ASCII_CAP)));
  return [...new Set(found.flatMap((match) => nameOf(match).split(" of ")).filter((n) => n))];
}

/**
 * Heuristic, LLM-free extraction: capitalised runs, with the numbers after them, become entities and neighbours in a sentence are related.
 *
 * @param text (string): the text to extract from.
 * @return ({ entities: RawEntity[]; relations: RawRelation[] }): the raw entities and relations.
 */
function regexExtract(text: string): { entities: RawEntity[]; relations: RawRelation[] } {
  const entities: RawEntity[] = [];
  const relations: RawRelation[] = [];
  const found = units(text).map((unit) =>
    unit.flatMap((line) => Array.from(line.matchAll(NON_ASCII.test(line) ? CAP : ASCII_CAP), nameOf)).filter((n) => n),
  );
  const every = new Set(found.flat());
  for (const unit of found) {
    const names = [...new Set(unit.map((n) => bare(n, every)))];
    entities.push(...names.map((name) => ({ type: FALLBACK_TYPE, name })));
    for (let i = 0; i + 1 < names.length; i++) {
      relations.push({ from_name: names[i]!, type: "RELATED_TO", to_name: names[i + 1]! });
    }
  }
  return { entities, relations };
}

/**
 * Build the warning that the regex pass skipped text in a script without capital letters.
 *
 * @return (InsertWarning): the caseless_script warning.
 */
function caselessWarning(): InsertWarning {
  const message =
    "the heuristic regex finds names by their capital letters, so it skipped text in a script without them, " +
    `such as Chinese, Japanese, Arabic, or Hindi; for model-based extraction, ${LLM_HINT}`;
  return insertWarning("caseless_script", message);
}

/** The extractor of extraction "off": a text is stored with its source and passages only. */
export class NoExtractor implements Extractor {
  readonly tier = "off";

  async extract(_document: ParsedDocument): Promise<ParsedExtraction> {
    return assembleExtraction([], [], [], [], []);
  }
}

export class NERExtractor extends WarningSink implements Extractor {
  readonly tier = "regex";

  /**
   * An LLM-free extractor that uses the heuristic regex pass.
   *
   * @param logged (Set<string>): warning codes already logged, shared across a graph's inserts so each is logged once.
   */
  constructor(private readonly logged: Set<string> = new Set()) {
    super();
  }

  async extract(document: ParsedDocument): Promise<ParsedExtraction> {
    const { entities, relations } = regexExtract(document.text);
    const message = `extracted without an LLM using heuristic regex; for model-based extraction, ${LLM_HINT}`;
    this.warnings = [insertWarning("basic_extraction", message)];
    if (NON_ASCII.test(document.text) && CASELESS.test(document.text)) this.warnings.push(caselessWarning());
    for (const warning of this.warnings) {
      if (this.logged.has(warning.code)) continue;
      this.logged.add(warning.code);
      log(`${warning.code}: ${warning.message}`, "warning", warning.code);
    }
    const facts = assembleExtraction(entities, relations, [], [], this.warnings);
    logPartialFailures(this.warnings);
    return facts;
  }
}
