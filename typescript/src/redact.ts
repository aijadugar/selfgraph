import { type ErrorCode, ValidationError } from "./errors.js";
import { pyRepr } from "./internal/py.js";
import { type InsertWarning, insertWarning, type ParsedExtraction } from "./models.js";
import { typeName } from "./validate.js";

/** True for the shared patterns, false for none, or extra regular expressions masked along with them. */
export type Redact = boolean | readonly string[];

const NAME = String.raw`\b[A-Za-z0-9_.-]{0,40}(?:key|secret|token|password|passwd|pwd)(?![A-Za-z0-9_.-])["']?[ \t]*`;
const QUOTED = String.raw`"[^"\r\n]+"|'[^'\r\n]+'`;
const VALUE = String.raw`[^ \t\r\n"'${"`"},;&()]`;
export const PATTERNS: ReadonlyArray<readonly [string, string, string]> = [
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
  ["", String.raw`\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`, "[redacted]"],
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
  [
    `${NAME}=[ \\t]*`,
    `${QUOTED}|(?![=>\\[])(?=${VALUE}*[0-9])(?=${VALUE}*[A-Za-z])${VALUE}{6,}(?![^ \\t\\r\\n"'\`,;&)])`,
    "[redacted]",
  ],
  [`${NAME}:[ \\t]*`, `${QUOTED}|(?=${VALUE}*[0-9])${VALUE}{8,}`, "[redacted]"],
];

/**
 * Join each run of prefix patterns under one word boundary, so a scan tests the boundary once per position.
 *
 * @return (Array<readonly [string, string, string]>): the shared patterns to compile, in the same order of preference.
 */
function branches(): Array<readonly [string, string, string]> {
  const out: Array<readonly [string, string, string]> = [];
  let run: string[] = [];
  const flush = () => {
    if (run.length) out.push(["", String.raw`\b(?:${run.join("|")})`, "[redacted]"]);
    run = [];
  };
  for (const row of PATTERNS) {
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
 * Build the mask for one match and count it as a secret or a private block.
 *
 * @param match (RegExpExecArray): the match.
 * @param index (number): 0 for the shared patterns, or the extra pattern's place after them.
 * @param counts (number[]): the secrets and private blocks masked so far, updated in place.
 * @return (string): the text that replaces the match.
 */
function replacement(match: RegExpExecArray, index: number, counts: number[]): string {
  if (index === 0) {
    for (const [group, [, , mask]] of BRANCHES.entries()) {
      if (match[2 * group + 2] !== undefined) {
        counts[group === 0 ? 1 : 0]! += 1;
        return `${match[2 * group + 1]}${mask}`;
      }
    }
  }
  counts[0]! += 1;
  return "[redacted]";
}

export class Redactor {
  private readonly patterns: RegExp[];

  /**
   * Compile the shared patterns into one scan and each extra pattern on its own, so its groups stay local.
   *
   * @param extra (readonly string[]): extra regular expressions whose matches are masked as secrets.
   */
  constructor(extra: readonly string[] = []) {
    const shared = new RegExp(BRANCHES.map(([before, secret]) => `(${before})(${secret})`).join("|"), "gi");
    this.patterns = [shared, ...extra.map((p) => new RegExp(`(?:${p})`, "gi"))];
  }

  /**
   * Mask every private block and secret in a text, taking the leftmost match and the earliest pattern on a tie.
   *
   * @param text (string): the text.
   * @return ([string, number, number]): the masked text, the secrets masked, and the private blocks masked.
   */
  mask(text: string): [string, number, number] {
    const counts = [0, 0];
    const found = this.patterns.map((pattern) => nextMatch(pattern, text, 0));
    const out: string[] = [];
    let pos = 0;
    for (;;) {
      let best = -1;
      for (const [index, pattern] of this.patterns.entries()) {
        let match = found[index] ?? null;
        if (match && match.index < pos) {
          match = nextMatch(pattern, text, pos);
          found[index] = match;
        }
        if (match && (best < 0 || match.index < found[best]!.index)) best = index;
      }
      if (best < 0) break;
      const match = found[best]!;
      out.push(text.slice(pos, match.index), replacement(match, best, counts));
      pos = match.index + match[0].length;
    }
    out.push(text.slice(pos));
    return [out.join(""), counts[0]!, counts[1]!];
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
 * @return (InsertWarning[]): the redacted warning, or nothing when nothing was masked.
 */
export function redactedWarning(secrets: number, hidden: number): InsertWarning[] {
  if (!secrets && !hidden) return [];
  const message =
    `masked ${secrets} secret${secrets === 1 ? "" : "s"} and ${hidden} private ` +
    `block${hidden === 1 ? "" : "s"} before the text was stored or sent to the LLM`;
  return [insertWarning("redacted", message)];
}
