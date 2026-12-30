import { ANY, charClass, DIRS, Glob, literal, NAME_STAR, PATH_STAR, type Token } from "../internal/glob.js";

export interface Rule {
  base: string;
  pattern: Glob;
  negate: boolean;
  dirOnly: boolean;
  raw: string;
}

const CLASSES: ReadonlyMap<string, Array<[number, number]>> = new Map(
  Object.entries({
    alnum: ["09", "AZ", "az"],
    alpha: ["AZ", "az"],
    blank: ["  ", "\t\t"],
    cntrl: ["\x00\x1f", "\x7f\x7f"],
    digit: ["09"],
    graph: ["!~"],
    lower: ["az"],
    print: [" ~"],
    punct: ["!/", ":@", "[`", "{~"],
    space: ["  ", "\t\n", "\r\r"],
    upper: ["AZ"],
    xdigit: ["09", "AF", "af"],
  }).map(([name, spans]) => [name, spans.map((span) => [span.charCodeAt(0), span.charCodeAt(1)])]),
);

/**
 * Read a POSIX class such as [:digit:] inside a bracket expression.
 *
 * @param body (string[]): the pattern's code points.
 * @param i (number): the index of a character inside the bracket.
 * @return ([string, number] | null): the class name and the index past its "]", or null when no class starts there.
 */
function named(body: string[], i: number): [string, number] | null {
  if (body[i] !== "[" || body[i + 1] !== ":") return null;
  const end = body.indexOf("]", i + 2);
  return end > i + 2 && body[end - 1] === ":" ? [body.slice(i + 2, end - 1).join(""), end + 1] : null;
}

/**
 * Translate a bracket expression starting after its "[" into a one-character token, as git reads it.
 *
 * @param body (string[]): the pattern's code points.
 * @param start (number): the index just past "[".
 * @return ([Token, number] | null): the token and the index past "]", or null when the bracket never closes; throws for a range that runs backwards or an unknown class.
 */
function bracket(body: string[], start: number): [Token, number] | null {
  const negate = body[start] === "!" || body[start] === "^";
  const first = negate ? start + 1 : start;
  const ranges: Array<[number, number]> = [];
  let low: number | null = null;
  let bad = "";
  let i = first;
  while (i < body.length) {
    if (body[i] === "]" && i > first) {
      if (bad) throw new RangeError(bad);
      return [charClass(ranges, negate), i + 1];
    }
    const found = named(body, i);
    if (found) {
      const spans = CLASSES.get(found[0]);
      if (spans) ranges.push(...spans);
      else bad ||= `unknown character class ${found[0]}`;
      low = null;
      i = found[1];
      continue;
    }
    const from: number | null = body[i] === "-" && i + 1 < body.length && body[i + 1] !== "]" ? low : null;
    if (from !== null) i++;
    if (body[i] === "\\" && i + 1 < body.length) i++;
    const high = body[i]!.codePointAt(0)!;
    if (from !== null && high < from) {
      bad ||= `bad character range ${String.fromCodePoint(from)}-${String.fromCodePoint(high)}`;
    }
    ranges.push([from ?? high, high]);
    low = from === null ? high : null;
    i++;
  }
  return null;
}

/**
 * Translate the body of an ignore pattern into matcher tokens over a slash-separated path.
 *
 * @param pattern (string): the pattern without its negation, leading slash, or trailing slash.
 * @return (Token[]): the tokens, matched against the whole path.
 */
export function translate(pattern: string): Token[] {
  const body = Array.from(pattern);
  const at = (i: number, text: string) => body.slice(i, i + text.length).join("") === text;
  const out: Token[] = [];
  let i = 0;
  while (i < body.length) {
    if (at(i, "**/") && (i === 0 || body[i - 1] === "/")) {
      out.push(...DIRS);
      i += 3;
    } else if (at(i, "**") && i + 2 === body.length && (i === 0 || body[i - 1] === "/")) {
      out.push(PATH_STAR);
      i += 2;
    } else if (body[i] === "*") {
      while (i < body.length && body[i] === "*") i++;
      out.push(NAME_STAR);
    } else if (body[i] === "?") {
      out.push(ANY);
      i++;
    } else if (body[i] === "[") {
      const found = bracket(body, i + 1);
      if (found === null) {
        out.push(literal("["));
        i++;
      } else {
        out.push(found[0]);
        i = found[1];
      }
    } else if (body[i] === "\\" && i + 1 < body.length) {
      out.push(literal(body[i + 1]!));
      i += 2;
    } else {
      out.push(literal(body[i]!));
      i++;
    }
  }
  return out;
}

/**
 * Parse ignore-file text with gitignore syntax into rules, skipping patterns that never compile.
 *
 * @param text (string): the file content, one pattern per line.
 * @param base (string): the directory the file sits in, relative to the root, "" for the root.
 * @return (Rule[]): the rules in file order.
 */
export function parseRules(text: string, base: string): Rule[] {
  const rules: Rule[] = [];
  for (const raw of text.replace(/^\uFEFF/, "").split("\n")) {
    let line = raw.replace(/\r+$/, "");
    while (line.endsWith(" ") && !line.endsWith("\\ ")) line = line.slice(0, -1);
    if (!line || line.startsWith("#")) continue;
    const source = line;
    const negate = line.startsWith("!");
    if (negate || line.startsWith("\\!") || line.startsWith("\\#")) line = line.slice(1);
    const dirOnly = line.endsWith("/");
    line = line.replace(/\/+$/, "");
    if (!line) continue;
    const anchored = line.includes("/");
    line = line.replace(/^\/+/, "");
    if (!line) continue;
    let pattern: Glob;
    try {
      pattern = new Glob([...(anchored ? [] : DIRS), ...translate(line)]);
    } catch {
      continue;
    }
    rules.push({ base, pattern, negate, dirOnly, raw: source });
  }
  return rules;
}

/**
 * Decide whether a path is ignored: the last rule that matches it wins, and a negated rule keeps it.
 *
 * @param rules (Rule[]): the rules in effect, outermost file first.
 * @param path (string): the path relative to the root, with forward slashes.
 * @param isDir (boolean): whether the path is a directory.
 * @return (boolean): true when the path is ignored.
 */
export function ignored(rules: readonly Rule[], path: string, isDir: boolean): boolean {
  let verdict = false;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    let local = path;
    if (rule.base) {
      if (!path.startsWith(`${rule.base}/`)) continue;
      local = path.slice(rule.base.length + 1);
    }
    if (rule.pattern.test(local)) verdict = !rule.negate;
  }
  return verdict;
}
