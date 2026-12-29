import { StoreError, ValidationError } from "../errors.js";
import { PY_WORD_CLASS, PY_WS_CLASS, pyFloatRepr, pyRepr } from "./py.js";

// biome-ignore lint/suspicious/noControlCharactersInRegex: engines disagree on whether these end a line comment
const ODD_LINE_END = /[\r\x0b\x0c\x1c\x1d\x1e\x85\u2028\u2029]/u;
const STRING_PREFIX = /(?:@|(?<![A-Za-z0-9_])[sS])$/u;
const REFUSED = "run_cypher is read-only and refuses a query that engines can read in different ways: ";
const UNCLOSED = `${REFUSED}close the string, backtick name, or block comment that has no end`;
const STARRED = `${REFUSED}end the block comment with a single '*' before the '/', not with '**/'`;
const LINE_COMMENT = `${REFUSED}end the // comment with \\n or \\r\\n and take other line break characters out of it`;
const PREFIXED = `${REFUSED}remove the s or @ before the quote and join text with + or pass it as a parameter`;
export const BLANK = "\x00";
const KEYWORD = `(?:CREATE|INSERT|MERGE|DELETE|SET|REMOVE|DROP|COPY|IMPORT)(?![${PY_WORD_CLASS}])`;
const EXPECTS_VALUE =
  `(?:[=<>+\\-/%^(,\\[:]|(?<![${PY_WORD_CLASS}.$])(?:AS|RETURN|WITH|WHERE|AND|OR|XOR|NOT|IN|BY|DISTINCT|UNWIND|YIELD|CASE|WHEN|THEN` +
  `|ELSE|LIMIT|SKIP|CONTAINS)(?![${PY_WORD_CLASS}]))`;
const WRITE = new RegExp(
  `${EXPECTS_VALUE}[${PY_WS_CLASS}]*${KEYWORD}|(?<![${PY_WORD_CLASS}.$])(?<write>${KEYWORD})(?=[${PY_WS_CLASS}${BLANK}]*[${PY_WORD_CLASS}(${BLANK}])`,
  "giu",
);
const MAX_QUERY_BYTES = 65_536;
const MAX_QUERY_DEPTH = 32;
export const CYPHER_TIMEOUT = 30;
export const CYPHER_MAX_ROWS = 10_000;

export interface CypherLimits {
  timeout?: number | null | undefined;
  max_rows?: number | null | undefined;
}
const PARAM_REF = new RegExp(`\\$([${PY_WORD_CLASS}]+)`, "gu");
const OPENERS = new Map([
  ["(", ")"],
  ["[", "]"],
  ["{", "}"],
]);

/**
 * List the $name parameters a raw query references outside literals and comments, and check each is supplied.
 *
 * @param query (string): the raw Cypher statement.
 * @param params (Record<string, unknown> | null | undefined): the supplied parameters.
 * @return (string[]): the referenced names, in order; throws ValidationError naming any that is missing.
 */
export function referencedParams(query: string, params: Record<string, unknown> | null | undefined): string[] {
  const given = params ?? {};
  const referenced = [...new Set(Array.from(blankLexicalTokens(query).matchAll(PARAM_REF), (m) => m[1]!))];
  const missing = referenced.filter((name) => !Object.hasOwn(given, name));
  if (missing.length) {
    const noun = missing.length === 1 ? "parameter" : "parameters";
    throw new ValidationError(`missing ${noun} ${missing.map((name) => `$${name}`).join(", ")}`);
  }
  return referenced;
}

/**
 * Blank strings, quoted identifiers, and comments; leave an unterminated token visible.
 *
 * @param query (string): the raw Cypher statement.
 * @return (string): the query with lexical tokens replaced.
 */
export function blankLexicalTokens(query: string): string {
  return lex(query)[0];
}

/**
 * Find a string, quoted identifier, or comment that the supported engines do not all end at the same place.
 *
 * @param query (string): the raw Cypher statement.
 * @return (string | null): the error message for the last one, or null when every engine reads the same tokens.
 */
export function lexicalProblem(query: string): string | null {
  return lex(query)[1];
}

/**
 * Blank the lexical tokens and note one that engines read differently.
 *
 * @param query (string): the raw Cypher statement.
 * @return ([string, string | null]): the blanked query, and the error message for a token whose end is ambiguous.
 */
function lex(query: string): [string, string | null] {
  const out: string[] = [];
  let problem: string | null = null;
  const n = query.length;
  let i = 0;
  while (i < n) {
    const ch = query[i]!;
    if (ch === "'" || ch === '"') {
      if (STRING_PREFIX.test(query.slice(Math.max(0, i - 2), i))) problem = PREFIXED;
      let j = i + 1;
      let closed = false;
      while (j < n) {
        if (query[j] === "\\") {
          j += 2;
          continue;
        }
        if (query[j] === ch) {
          j += 1;
          closed = true;
          break;
        }
        j += 1;
      }
      if (!closed) break;
      out.push(BLANK);
      i = j;
    } else if (ch === "`") {
      let j = i + 1;
      let closed = false;
      while (j < n) {
        if (query[j] === "`") {
          if (j + 1 < n && query[j + 1] === "`") {
            j += 2;
            continue;
          }
          j += 1;
          closed = true;
          break;
        }
        j += 1;
      }
      if (!closed) break;
      out.push(BLANK);
      i = j;
    } else if (ch === "/" && i + 1 < n && query[i + 1] === "*") {
      const end = query.indexOf("*/", i + 2);
      if (end === -1) break;
      if (query.slice(i + 2, end).endsWith("*")) problem = STARRED;
      out.push(BLANK);
      i = end + 2;
    } else if (ch === "/" && i + 1 < n && query[i + 1] === "/") {
      let j = i + 2;
      while (j < n && query[j] !== "\r" && query[j] !== "\n") j += 1;
      if (ODD_LINE_END.test(query.slice(i, j)) || (query[j] === "\r" && query[j + 1] !== "\n")) problem = LINE_COMMENT;
      out.push(BLANK);
      i = j;
    } else {
      out.push(ch);
      i += 1;
    }
  }
  if (i < n) {
    out.push(query.slice(i));
    problem = UNCLOSED;
  }
  return [out.join(""), problem];
}

/**
 * Tell whether a query names a clause that writes, for backends that report no write counters.
 *
 * A write keyword counts only where it starts a clause: not where a value is expected, as a variable or alias of that name is, and only when its target follows.
 *
 * @param query (string): the raw Cypher statement.
 * @return (boolean): true when a write clause stands outside strings and comments.
 */
export function cypherWrites(query: string): boolean {
  return [...blankLexicalTokens(query).matchAll(WRITE)].some((m) => m.groups?.write !== undefined);
}

/**
 * Reject queries over the raw Cypher size or delimiter nesting limit.
 *
 * @param query (string): the raw Cypher statement.
 * @return (void): returns if the query is within both limits.
 */
export function checkCypherLimits(query: string): void {
  if (query.length > MAX_QUERY_BYTES || Buffer.byteLength(query, "utf8") > MAX_QUERY_BYTES) {
    throw new ValidationError(`query exceeds the maximum length of ${MAX_QUERY_BYTES} UTF-8 bytes`, {
      code: "cypher_query_limit",
      field: "query",
    });
  }
  const closers: string[] = [];
  for (const char of blankLexicalTokens(query)) {
    const closer = OPENERS.get(char);
    if (closer !== undefined) {
      closers.push(closer);
      if (closers.length > MAX_QUERY_DEPTH) {
        throw new ValidationError(`query exceeds the maximum nesting depth of ${MAX_QUERY_DEPTH}`, {
          code: "cypher_query_limit",
          field: "query",
        });
      }
    } else if (char === closers.at(-1)) {
      closers.pop();
    }
  }
}

/**
 * Reject a run_cypher timeout that is not a positive number of seconds or a row cap that is not a positive integer.
 *
 * @param timeout (unknown): the timeout in seconds.
 * @param maxRows (unknown): the most rows the query may return.
 * @param prefix (string): prepended to each name, "cypher_" for the graph options.
 * @return (void): returns if both are valid.
 */
export function checkRunLimits(timeout: unknown, maxRows: unknown, prefix = ""): void {
  if (typeof timeout !== "number" || !(timeout > 0) || !Number.isFinite(timeout)) {
    throw new ValidationError(`${prefix}timeout must be a positive number of seconds, got ${pyRepr(timeout)}`, {
      field: `${prefix}timeout`,
    });
  }
  if (typeof maxRows !== "number" || !Number.isSafeInteger(maxRows) || maxRows < 1) {
    throw new ValidationError(`${prefix}max_rows must be a positive integer, got ${pyRepr(maxRows)}`, {
      field: `${prefix}max_rows`,
    });
  }
}

/**
 * Convert a timeout in seconds to whole milliseconds, at least 1 so it never reads as no timeout.
 *
 * @param timeout (number): the timeout in seconds.
 * @return (number): the timeout in milliseconds.
 */
export function timeoutMs(timeout: number): number {
  return Math.min(Math.max(1, Math.ceil(timeout * 1000)), Number.MAX_SAFE_INTEGER);
}

/**
 * Build the error for a run_cypher query stopped at its timeout.
 *
 * @param timeout (number): the timeout in seconds.
 * @param cause (unknown): the engine's error.
 * @return (StoreError): the error to throw.
 */
export function cypherTimeoutError(timeout: number, cause?: unknown): StoreError {
  return new StoreError(`run_cypher stopped the query at its timeout of ${pyFloatRepr(timeout)} seconds`, {
    cause,
    code: "cypher_run_limit",
    field: "timeout",
  });
}

/**
 * Build the error for a run_cypher query that returns more rows than its cap.
 *
 * @param maxRows (number): the row cap.
 * @return (StoreError): the error to throw.
 */
export function cypherRowsError(maxRows: number): StoreError {
  return new StoreError(`run_cypher stopped the query at its max_rows cap of ${maxRows} rows`, {
    code: "cypher_run_limit",
    field: "max_rows",
  });
}
