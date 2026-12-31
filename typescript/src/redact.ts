import { type ErrorCode, ValidationError } from "./errors.js";
import { cpLen, pyRepr } from "./internal/py.js";
import { type InsertWarning, insertWarning, type ParsedExtraction } from "./models.js";
import { typeName } from "./validate.js";

/** True for the shared patterns, false for none, or extra regular expressions masked along with them. */
export type Redact = boolean | readonly string[];

const NAME = String.raw`\b[A-Za-z0-9_.-]{0,40}(?:key|secret|token|password|passwd|pwd)(?![A-Za-z0-9_.-])["']?[ \t]*`;
const QUOTED = String.raw`"[^"\r\n]+"|'[^'\r\n]+'`;
const VALUE = String.raw`[^ \t\r\n"'${"`"},;&()]`;
type Row = readonly [string, string, string];
const JWT: Row = ["", String.raw`\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`, "[redacted]"];
const EQUALS: Row = [
  `${NAME}=[ \\t]*`,
  `${QUOTED}|(?![=>\\[])(?=${VALUE}*[0-9])(?=${VALUE}*[A-Za-z])${VALUE}{6,}(?![^ \\t\\r\\n"'\`,;&)])`,
  "[redacted]",
];
const COLON: Row = [`${NAME}:[ \\t]*`, `${QUOTED}|(?=${VALUE}*[0-9])${VALUE}{8,}`, "[redacted]"];
export const PATTERNS: ReadonlyArray<Row> = [
  ["", String.raw`<private>[\s\S]*?(?:</private>|(?![\s\S]))`, "[private]"],
  [
    "",
    String.raw`-----BEGIN[A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END[A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|(?![\s\S]))`,
    "[redacted]",
  ],
  [String.raw`\b[a-z][a-z0-9+.-]{0,30}://[^ \t\r\n:/?#@]{0,128}:`, String.raw`[^ \t\r\n/?#\[\]]+(?=@)`, "[redacted]"],
  [String.raw`\bBearer[ \t]+`, "(?=[A-Za-z._~+/=-]*[0-9])[A-Za-z0-9._~+/=-]{16,}", "[redacted]"],
  [String.raw`\bAuthorization:[ \t]*Basic[ \t]+`, "[A-Za-z0-9+/]{8,}={0,2}", "[redacted]"],
  ["", String.raw`\bsk-[A-Za-z0-9_-]{20,}`, "[redacted]"],
  ["", String.raw`\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}`, "[redacted]"],
  ["", String.raw`\bgh[oprsu]_[A-Za-z0-9]{20,}`, "[redacted]"],
  ["", String.raw`\bgithub_pat_[A-Za-z0-9_]{20,}`, "[redacted]"],
  ["", String.raw`\bgl(?:pat|rt|dt|ptt)-[A-Za-z0-9_-]{20,}`, "[redacted]"],
  ["", String.raw`\bxox[abepr]-[A-Za-z0-9-]{10,}`, "[redacted]"],
  ["", String.raw`\b(?:AKIA|ASIA)[A-Z0-9]{16}\b`, "[redacted]"],
  ["", String.raw`\bAIza[A-Za-z0-9_-]{35}`, "[redacted]"],
  ["", String.raw`\bwhsec_[A-Za-z0-9]{24,}`, "[redacted]"],
  ["", String.raw`(?<![0-9])[0-9]{8,10}:AA[A-Za-z0-9_-]{33}(?![A-Za-z0-9_-])`, "[redacted]"],
  ["", String.raw`\bxapp-[A-Za-z0-9-]{10,}`, "[redacted]"],
  ["", String.raw`\bhf_[A-Za-z0-9]{30,}`, "[redacted]"],
  ["", String.raw`\bnpm_[A-Za-z0-9]{36,}`, "[redacted]"],
  ["", String.raw`\bpypi-[A-Za-z0-9_-]{50,}`, "[redacted]"],
  JWT,
  ["", String.raw`\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}`, "[redacted]"],
  ["", String.raw`\bya29\.[A-Za-z0-9_-]{20,}`, "[redacted]"],
  ["", String.raw`\bdo[opr]_v1_[a-f0-9]{64}`, "[redacted]"],
  ["", String.raw`\bshp(?:at|ca|pa|ss)_[a-f0-9]{32}`, "[redacted]"],
  ["", String.raw`\bdapi[a-f0-9]{32}`, "[redacted]"],
  ["", String.raw`\bgsk_[A-Za-z0-9]{40,}`, "[redacted]"],
  ["", String.raw`\blin_(?:api|oauth)_[A-Za-z0-9]{32,}`, "[redacted]"],
  ["", String.raw`\bGOCSPX-[A-Za-z0-9_-]{20,}`, "[redacted]"],
  ["", String.raw`\bhv[brs]\.[A-Za-z0-9_-]{24,}`, "[redacted]"],
  ["", String.raw`\bATATT3[A-Za-z0-9_=-]{20,}`, "[redacted]"],
  ["", String.raw`\bntn_[A-Za-z0-9]{40,}`, "[redacted]"],
  ["", String.raw`\bsecret_[A-Za-z0-9]{43}\b`, "[redacted]"],
  ["", String.raw`\bsbp_[a-f0-9]{40}`, "[redacted]"],
  ["", String.raw`\bPMAK-[a-f0-9]{24}-[a-f0-9]{34}`, "[redacted]"],
  ["", String.raw`\br8_[A-Za-z0-9]{30,}`, "[redacted]"],
  ["", String.raw`\bSK[a-f0-9]{32}\b`, "[redacted]"],
  ["", String.raw`\bsk\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`, "[redacted]"],
  ["", String.raw`\b[MNO][DTJZ][A-Z][W-Z0-5][A-Za-z0-9_-]{19,24}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}`, "[redacted]"],
  ["", String.raw`\bAGE-SECRET-KEY-1[A-Z0-9]{50,}`, "[redacted]"],
  ["", String.raw`\bdp\.(?:st|pt|ct|sa|scim|audit)\.(?:[a-z0-9_-]{2,35}\.)?[A-Za-z0-9]{40,}`, "[redacted]"],
  ["", "(?<![A-Za-z0-9_-])key-(?=[A-Za-z]*[0-9])[A-Za-z0-9]{32}(?![A-Za-z0-9_-])", "[redacted]"],
  [String.raw`\bhttps?://hooks\.slack\.com/services/`, "[A-Za-z0-9_/-]{20,}", "[redacted]"],
  [String.raw`\bhttps?://(?:[a-z]+\.)?discord(?:app)?\.com/api/webhooks/`, "[0-9]+/[A-Za-z0-9_-]{20,}", "[redacted]"],
  [
    String.raw`\bAuthorization["']?:[ \t]*["']?Token[ \t]+`,
    "(?=[A-Za-z._~+/=-]*[0-9])[A-Za-z0-9._~+/=-]{16,}",
    "[redacted]",
  ],
  [
    String.raw`["']auth["'][ \t\r\n]*:[ \t\r\n]*["']`,
    String.raw`(?=[A-Za-z]*[0-9+/=]|[A-Za-z]{24})(?=(?:[A-Za-z0-9+/]{4})*?(?:O[g-v]|[A-Za-z0-9+/][DTjz][o-r]|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]6))(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{4}|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{2}==)(?=["'])`,
    "[redacted]",
  ],
  ["[?&;]sig=", "(?=[A-Za-z%+/_-]*[0-9])[A-Za-z0-9%+/_-]{20,}={0,2}|[A-Za-z0-9+/]{43}=", "[redacted]"],
  EQUALS,
  COLON,
];

/**
 * Join each run of prefix patterns under one word boundary, so a scan tests the boundary once per position.
 *
 * @return (Array<readonly [string, string, string]>): the shared patterns to compile in one scan, in the same order of preference.
 */
function branches(): Array<readonly [string, string, string]> {
  const out: Array<readonly [string, string, string]> = [];
  let run: string[] = [];
  const flush = () => {
    if (run.length) out.push(["", String.raw`\b(?:${run.join("|")})`, "[redacted]"]);
    run = [];
  };
  for (const row of PATTERNS) {
    if (row === JWT || row === EQUALS || row === COLON) continue;
    if (!row[0] && row[1].startsWith(String.raw`\b`)) {
      run.push(row[1].slice(2));
    } else {
      flush();
      out.push(row);
    }
  }
  flush();
  return out;
}

const BRANCHES = branches();
const RUNS = (
  [
    [JWT, String.raw`\beyJ`, "[A-Za-z0-9_-]*"],
    [EQUALS, EQUALS[0], `(?![=>\\[])${VALUE}*`],
    [COLON, COLON[0], `${VALUE}*`],
  ] as const
).map(([[before, secret], start, run]) => ({
  start: new RegExp(start, "iy"),
  run: new RegExp(run, "iy"),
  rule: new RegExp(`(${before})(${secret})`, "iy"),
}));
const STARTS = [String.raw`\beyJ`, EQUALS[0], COLON[0]].join("|");
const SHARED = new RegExp(
  `${BRANCHES.map(([before, secret]) => `(${before})(${secret})`).join("|")}|(?=${STARTS})`,
  "gi",
);

/**
 * Find the first non-empty match of a pattern at or after a position.
 *
 * @param pattern (RegExp): the compiled pattern, with the g flag.
 * @param text (string): the text.
 * @param from (number): the position to search from.
 * @return (RegExpExecArray | null): the match, or null when there is none.
 */
function nextMatch(pattern: RegExp, text: string, from: number): RegExpExecArray | null {
  for (let at = from; at <= text.length; ) {
    pattern.lastIndex = at;
    const match = pattern.exec(text);
    if (!match || match[0]) return match;
    at = match.index + 1;
  }
  return null;
}

/**
 * Match a sticky pattern at one position.
 *
 * @param pattern (RegExp): the compiled pattern, with the y flag.
 * @param text (string): the text.
 * @param at (number): the position.
 * @return (RegExpExecArray | null): the match, or null when there is none there.
 */
function matchAt(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(text);
}

/**
 * Find the first match of the shared patterns at or after a position, reading each run of characters once.
 *
 * The scan stops where a run rule may start, and only then reads that run. So no match is found and then dropped for
 * an earlier one. A rule that fails in a run also fails at every later start in it, so those starts are skipped.
 *
 * @param text (string): the text.
 * @param failed (number[]): for each run rule, the end of the last run it failed in, updated in place.
 * @param from (number): the position to search from.
 * @return ([number, RegExpExecArray] | null): 0 for a joined pattern or the place of a run rule from 1, and the match.
 */
function nextShared(text: string, failed: number[], from: number): [number, RegExpExecArray] | null {
  for (let pos = from; ; ) {
    SHARED.lastIndex = pos;
    const found = SHARED.exec(text);
    if (!found) return null;
    if (found[0]) return [0, found];
    for (const [index, { start, run, rule }] of RUNS.entries()) {
      const begin = matchAt(start, text, found.index);
      if (!begin || found.index + begin[0].length < failed[index]!) continue;
      const match = matchAt(rule, text, found.index);
      if (match) return [index + 1, match];
      const ruledOut = matchAt(run, text, found.index + begin[0].length);
      if (ruledOut) failed[index] = ruledOut.index + ruledOut[0].length;
    }
    pos = found.index + 1;
  }
}

/**
 * Build the mask for one match and count it as a secret or a private block.
 *
 * @param text (string): the text the match is in.
 * @param match (RegExpExecArray): the match.
 * @param index (number): 0 for the joined patterns, then the place of a run rule or an extra pattern.
 * @param counts (number[]): the secrets and private blocks masked so far, updated in place.
 * @return (string): the text that replaces the match.
 */
function replacement(text: string, match: RegExpExecArray, index: number, counts: number[]): string {
  if (index === 0) {
    for (const [group, [, , mask]] of BRANCHES.entries()) {
      if (match[2 * group + 2] !== undefined) {
        counts[group === 0 ? 1 : 0]! += 1;
        return text.slice(match.index, match.index + match[2 * group + 1]!.length) + mask;
      }
    }
  }
  counts[0]! += 1;
  const kept = index > 0 && index <= RUNS.length ? match[1]!.length : 0;
  return `${text.slice(match.index, match.index + kept)}[redacted]`;
}

const TAG = /<\/?private>/gi;
const TICKS = /(?<!\\)(?:\\\\)*(\\?)(`+)|(?:\r\n|\n|\r)(?=([ \t]*[\r\n])?)/g;
const FENCE = /[ \t>]*(?:(?:[-*+]|[0-9]+[.)])[ \t]+)*(`{3,}|~{3,})([^\r\n]*)/y;

/**
 * Find the places that stand in fenced code, where backticks make no inline code span.
 *
 * @param text (string): the text.
 * @param places (readonly number[]): positions in it, in ascending order.
 * @return (Set<number>): those on a line of a fenced block, one that is never closed included.
 */
function inFence(text: string, places: readonly number[]): Set<number> {
  const found = new Set<number>();
  let fence = "";
  let at = 0;
  for (let start = 0; at < places.length; ) {
    const stop = text.indexOf("\n", start) + 1 || text.length + 1;
    FENCE.lastIndex = start;
    const match = FENCE.exec(text);
    const [mark, rest] = match && match.index + match[0].length < stop ? [match[1]!, match[2]!] : ["", ""];
    const opens = !fence && mark !== "" && !(mark[0] === "`" && rest.includes("`"));
    for (; at < places.length && places[at]! < stop; at++) if (fence || opens) found.add(places[at]!);
    if (opens) fence = mark;
    else if (fence && mark.startsWith(fence) && !rest.trim()) fence = "";
    start = stop;
  }
  return found;
}

/**
 * Find the places where an inline code span starts that no earlier span can overlap.
 *
 * Backticks pair from the start of a Markdown block. A block starts after a blank line or, as a list item or a quote
 * does, on any line. A place counts only when its span is the same from every line of the paragraph before it.
 *
 * @param text (string): the text.
 * @return (Set<number>): the place after the opening backticks of each such span with nothing but one run after it.
 */
function aloneInSpan(text: string): Set<number> {
  const found = new Set<number>();
  let runs: Array<[start: number, end: number, opens: number]> = [];
  let reached = new Set([0]);
  const pair = () => {
    const closers: Array<number | undefined> = [];
    const after = new Map<number, number>();
    for (let i = runs.length - 1; i >= 0; i--) {
      const [start, end, opens] = runs[i]!;
      closers[i] = after.get(opens);
      after.set(end - start, i);
    }
    let far = -1;
    for (const [i, [, end]] of runs.entries()) {
      if (!reached.has(i)) continue;
      const closer = closers[i];
      if (closer === i + 1 && far < i) found.add(end);
      reached.add((closer ?? i) + 1);
      far = Math.max(far, closer ?? -1);
    }
    runs = [];
    reached = new Set();
  };
  for (const match of text.matchAll(TICKS)) {
    if (match[2]) {
      const end = match.index + match[0].length;
      runs.push([end - match[2].length, end, match[2].length - match[1]!.length]);
      continue;
    }
    if (match[3] !== undefined) pair();
    reached.add(runs.length);
  }
  pair();
  return found;
}

/**
 * Blank the private tags that a text only names, so that no block starts there.
 *
 * An opening tag is a mention when it is all there is in an inline code span and no closing tag follows it before the
 * next opening one.
 *
 * @param text (string): the text.
 * @return (string): the text at the same length, with the first character of each such tag replaced.
 */
function withoutMentions(text: string): string {
  const tags = [...text.matchAll(TAG)];
  let named = tags
    .filter((tag, i) => tag[0][1] !== "/" && tags[i + 1]?.[0][1] !== "/")
    .filter((tag) => text[tag.index - 1] === "`" && text[tag.index + tag[0].length] === "`")
    .map((tag) => tag.index);
  if (named.length) {
    const spans = aloneInSpan(text);
    const fenced = inFence(text, named);
    named = named.filter((place) => spans.has(place) && !fenced.has(place));
  }
  const out: string[] = [];
  let pos = 0;
  for (const place of named) {
    out.push(text.slice(pos, place), "\0");
    pos = place + 1;
  }
  return [...out, text.slice(pos)].join("");
}

export class Redactor {
  private readonly extra: RegExp[];

  /**
   * Compile each extra pattern on its own, so its groups stay local.
   *
   * @param extra (readonly string[]): extra regular expressions whose matches are masked as secrets.
   */
  constructor(extra: readonly string[] = []) {
    this.extra = extra.map((p) => new RegExp(`(?:${p})`, "gi"));
  }

  /**
   * Find every private block and secret in a text, taking the leftmost match and the earliest pattern on a tie.
   *
   * @param text (string): the text.
   * @return (Generator<[number, RegExpExecArray]>): the place of the pattern and the match, in text order.
   */
  private *matches(text: string): Generator<[number, RegExpExecArray]> {
    const given = withoutMentions(text);
    const failed = RUNS.map(() => 0);
    let shared = nextShared(given, failed, 0);
    const extra = this.extra.map((pattern) => nextMatch(pattern, text, 0));
    let pos = 0;
    for (;;) {
      if (shared && shared[1].index < pos) shared = nextShared(given, failed, pos);
      let best = shared;
      for (const [index, pattern] of this.extra.entries()) {
        let match = extra[index] ?? null;
        if (match && match.index < pos) {
          match = nextMatch(pattern, text, pos);
          extra[index] = match;
        }
        if (match && (!best || match.index < best[1].index)) best = [RUNS.length + 1 + index, match];
      }
      if (!best) return;
      yield best;
      pos = best[1].index + best[1][0].length;
    }
  }

  /**
   * Mask every private block and secret in a text.
   *
   * @param text (string): the text.
   * @return ([string, number, number]): the masked text, the secrets masked, and the private blocks masked.
   */
  mask(text: string): [string, number, number] {
    const counts = [0, 0];
    const out: string[] = [];
    let pos = 0;
    for (const [index, match] of this.matches(text)) {
      out.push(text.slice(pos, match.index), replacement(text, match, index, counts));
      pos = match.index + match[0].length;
    }
    out.push(text.slice(pos));
    return [out.join(""), counts[0]!, counts[1]!];
  }

  /**
   * Measure how much of a text its private blocks hide.
   *
   * @param text (string): the text before it was masked.
   * @return (number): the whole percent of its characters inside private blocks, rounded down.
   */
  privatePercent(text: string): number {
    let hidden = 0;
    for (const [index, match] of this.matches(text))
      if (index === 0 && match[2] !== undefined) hidden += cpLen(match[0]);
    return Math.floor((hidden * 100) / Math.max(cpLen(text), 1));
  }

  /**
   * Mask the quote of every evidence record.
   *
   * @param evidence (readonly T[]): the evidence.
   * @return ([T[], number, number]): the evidence with masked quotes, the secrets masked, and the private blocks masked.
   */
  maskEvidence<T extends { quote?: string | null }>(evidence: readonly T[]): [T[], number, number] {
    let secrets = 0;
    let hidden = 0;
    const out = evidence.map((ev) => {
      if (!ev.quote) return ev;
      const [quote, found, held] = this.mask(ev.quote);
      secrets += found;
      hidden += held;
      return { ...ev, quote };
    });
    return [out, secrets, hidden];
  }

  /**
   * Mask every relation evidence quote of a set of facts.
   *
   * @param facts (ParsedExtraction): the facts.
   * @return ([ParsedExtraction, number, number]): the facts with masked quotes, the secrets masked, and the private blocks masked.
   */
  maskQuotes(facts: ParsedExtraction): [ParsedExtraction, number, number] {
    let secrets = 0;
    let hidden = 0;
    const relations = facts.relations.map((rel) => {
      const [evidence, found, held] = this.maskEvidence(rel.evidence);
      secrets += found;
      hidden += held;
      return { ...rel, evidence };
    });
    return [{ ...facts, relations }, secrets, hidden];
  }
}

let shared: Redactor | null = null;

/**
 * Check a redact option and build its redactor: true for the shared patterns, false for none, or extra patterns.
 *
 * @param value (unknown): true, false, or a list of extra regular expressions masked along with the shared ones.
 * @param code (ErrorCode | undefined): the error code for a bad value, or undefined for the ValidationError default.
 * @return (Redactor | null): the redactor, or null when redaction is off.
 */
export function redactor(value: unknown, code?: ErrorCode): Redactor | null {
  if (value === false) return null;
  if (value === true || (Array.isArray(value) && value.length === 0)) {
    shared ??= new Redactor();
    return shared;
  }
  if (!Array.isArray(value) || !value.every((p) => typeof p === "string" && p)) {
    throw new ValidationError(`redact must be true, false, or a list of regular expressions, got ${typeName(value)}`, {
      code,
      field: "redact",
    });
  }
  for (const pattern of value as string[]) {
    try {
      new RegExp(`(?:${pattern})`, "gi");
    } catch (exc) {
      throw new ValidationError(`redact pattern ${pyRepr(pattern)} is not a valid regular expression`, {
        code,
        field: "redact",
        cause: exc,
      });
    }
  }
  return new Redactor(value as string[]);
}

/**
 * Report how many secrets and private blocks an insert masked, without their values.
 *
 * @param secrets (number): the secrets masked.
 * @param hidden (number): the private blocks masked.
 * @param percent (number | null): the percent of the text the private blocks hide, or null when they are not in it.
 * @return (InsertWarning[]): the redacted warning, or nothing when nothing was masked.
 */
export function redactedWarning(secrets: number, hidden: number, percent: number | null = null): InsertWarning[] {
  if (!secrets && !hidden) return [];
  const share = percent === null ? "" : `, ${percent || "less than 1"}% of the text,`;
  const message =
    `masked ${secrets} secret${secrets === 1 ? "" : "s"} and ${hidden} private ` +
    `block${hidden === 1 ? "" : "s"}${share} before the text was stored or sent to the LLM`;
  return [insertWarning("redacted", message)];
}
