import { ValidationError } from "./errors.js";
import { dumps } from "./internal/json.js";
import { FORMAT_CLASS } from "./internal/marks.js";
import { comparePy, cpLen, isPlainObject, pyRepr, pyStrip } from "./internal/py.js";
import { parseIso, timeProblem, toIso } from "./internal/time.js";

const FORMAT = new RegExp(`[${FORMAT_CLASS}]`, "gu");
// biome-ignore lint/suspicious/noControlCharactersInRegex: ids and quotes must not hold control characters
const CONTROL = /[\x00-\x1f\x7f-\x9f\ud800-\udfff]/u;
// biome-ignore lint/suspicious/noControlCharactersInRegex: free text keeps tabs and line breaks only
const LINE_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ud800-\udfff]/u;

export const MAX_JSON_DEPTH = 64;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const KEY_SYNONYMS: Readonly<Record<string, string>> = {
  entity_types: "entities",
  node_types: "entities",
  nodes: "entities",
  relation_types: "relations",
  relationship_types: "relations",
  edge_types: "relations",
  edges: "relations",
  graph_name: "graph",
  graphName: "graph",
  query: "name",
  subject: "from_entity",
  predicate: "type",
  object: "to_entity",
  source: "from_entity",
  target: "to_entity",
};
const KEY_CHOICES: Readonly<Record<string, readonly string[]>> = { limit: ["max_nodes", "k"] };

/**
 * Report whether text holds an unpaired surrogate, which cannot be UTF-8 encoded.
 *
 * @param text (string): the text to inspect.
 * @return (boolean): true when a lone surrogate is present.
 */
export function hasSurrogate(text: string): boolean {
  return !text.isWellFormed();
}

/**
 * Report whether text holds a NUL or an unpaired surrogate, which some backends cannot store or encode.
 *
 * @param text (string): the text to inspect.
 * @return (boolean): true when a NUL or surrogate character is present.
 */
export function isUnstorable(text: string): boolean {
  return text.includes("\x00") || hasSurrogate(text);
}

/**
 * Report whether text holds a C0/C1 control character, DEL, or an unpaired surrogate.
 *
 * @param text (string): the text to inspect.
 * @param lines (boolean): allow tabs, line feeds, and carriage returns, as free text holds.
 * @return (boolean): true when a control or surrogate character is present.
 */
export function hasControl(text: string, lines = false): boolean {
  return (lines ? LINE_CONTROL : CONTROL).test(text);
}

/**
 * Report whether text has no visible character once format characters and whitespace are removed.
 *
 * @param value (string): the text to inspect.
 * @return (boolean): true when nothing but whitespace remains after dropping Unicode format characters.
 */
export function isBlank(value: string): boolean {
  return !pyStrip(value.replace(FORMAT, ""));
}

export const PROTO_KEY_ERROR = "property and external id keys cannot be '__proto__'";

/**
 * Reject __proto__ keys before property or external-id values are parsed.
 *
 * @param value (unknown): the raw input, traversed through plain objects and arrays.
 * @return (void): nothing; raises ValidationError on a __proto__ key.
 */
export function rejectProtoKeys(value: unknown): void {
  const pending = [value];
  const seen = new Set<object>();
  while (pending.length) {
    const item = pending.pop();
    if (!Array.isArray(item) && !isPlainObject(item)) continue;
    if (seen.has(item)) continue;
    seen.add(item);
    if (!Array.isArray(item) && Object.hasOwn(item, "__proto__")) {
      throw new ValidationError(PROTO_KEY_ERROR);
    }
    for (const child of Object.values(item)) pending.push(child);
  }
}

/**
 * Bound the nesting of a raw JSON value without recursing, so it can run before the schema parser walks the value.
 *
 * @param name (string): the field name for error messages.
 * @param value (unknown): the raw input, traversed through arrays and plain objects.
 */
export function requireJsonDepth(name: string, value: unknown): void {
  const pending: Array<[unknown, number]> = [[value, 0]];
  while (pending.length) {
    const [item, depth] = pending.pop()!;
    if (depth > MAX_JSON_DEPTH) {
      throw new ValidationError(`${name} is nested too deeply; keep it under ${MAX_JSON_DEPTH} levels`);
    }
    if (Array.isArray(item) || isPlainObject(item)) {
      for (const child of Object.values(item)) pending.push([child, depth + 1]);
    }
  }
}

/**
 * Validate a stored JSON value: bounded nesting, clean string keys, UTF-8-emittable strings, safe integers, no Dates.
 *
 * @param name (string): the field name for error messages.
 * @param value (unknown): the JSON-shaped value.
 * @param depth (number): the current nesting depth.
 * @param safeInts (boolean): reject a bigint, or an integer-valued number, outside +/-(2^53 - 1), which JSON.parse would round.
 * @param key (string | undefined): the top-level key the value sits under, named by the unsafe integer error.
 */
export function requireCleanJson(name: string, value: unknown, depth = 0, safeInts = true, key?: string): void {
  if (depth > MAX_JSON_DEPTH) {
    throw new ValidationError(`${name} is nested too deeply; keep it under ${MAX_JSON_DEPTH} levels`);
  }
  if (value === null || value === undefined || typeof value === "boolean") return;
  if (typeof value === "string") {
    if (isUnstorable(value)) {
      throw new ValidationError(`${name} values cannot contain NUL or unpaired surrogate characters`);
    }
  } else if (typeof value === "bigint" || typeof value === "number") {
    requireStorableNumber(name, value, safeInts, key);
  } else if (value instanceof Date) {
    throw new ValidationError(`${name} cannot hold Date values; use an ISO 8601 string`);
  } else if (Array.isArray(value)) {
    for (const item of value) requireCleanJson(name, item, depth + 1, safeInts, key);
  } else if (isPlainObject(value)) {
    for (const [k, item] of Object.entries(value)) {
      if (hasControl(k)) throw new ValidationError(`${name} keys cannot contain control or surrogate characters`);
      requireCleanJson(name, item, depth + 1, safeInts, depth ? key : k);
    }
  } else {
    throw new ValidationError(`${name} cannot hold ${typeName(value)} values; use plain JSON`);
  }
}

/**
 * Reject NaN, Infinity, and, when safeInts is set, an integer JSON.parse would round.
 *
 * @param name (string): the field name for the message.
 * @param value (bigint | number): the number.
 * @param safeInts (boolean): reject an integer outside +/-(2^53 - 1).
 * @param key (string | undefined): the top-level key the number sits under.
 */
function requireStorableNumber(name: string, value: bigint | number, safeInts: boolean, key: string | undefined): void {
  if (typeof value === "bigint") {
    if (safeInts && (value > MAX_SAFE_BIGINT || value < -MAX_SAFE_BIGINT)) throw unsafeInteger(name, key);
    return;
  }
  if (!Number.isFinite(value)) {
    throw new ValidationError(`${name} cannot hold NaN or Infinity; use a finite number or a string`);
  }
  if (safeInts && Number.isInteger(value) && !Number.isSafeInteger(value)) throw unsafeInteger(name, key);
}

/**
 * The error for an integer JSON.parse would round, naming the key it sits under.
 *
 * @param name (string): the field name for the message.
 * @param key (string | undefined): the top-level key the integer sits under.
 * @return (ValidationError): the error, with that key as its field when there is one.
 */
function unsafeInteger(name: string, key: string | undefined): ValidationError {
  const target = key === undefined ? "it" : pyRepr(key);
  return new ValidationError(`${name} integer is outside the safe range; store ${target} as a string`, {
    field: key ?? name,
  });
}

/**
 * Validate a value is a non-empty string with no control or surrogate characters.
 *
 * @param label (string): the field name for the error message.
 * @param value (unknown): the value to check.
 * @param field (string | undefined): the argument at fault, for the error's field; undefined takes the label's last word, unless that is id.
 */
export function requireStr(
  label: string,
  value: unknown,
  field: string | undefined = /(?:^| )(?!id$)([^ ]+)$/.exec(label)?.[1],
): asserts value is string {
  if (typeof value !== "string") {
    throw new ValidationError(`${label} must be a string, got ${typeName(value)}`, { field });
  }
  if (isBlank(value)) throw new ValidationError(`${label} cannot be empty`, { field });
  requireNoControl(label, value, field);
}

/**
 * Reject a required constructor argument that is missing or not a string, which plain JavaScript lets through.
 *
 * @param owner (string): the class the argument belongs to, for the message.
 * @param field (string): the argument name.
 * @param value (unknown): the value passed.
 */
export function requireArgStr(owner: string, field: string, value: unknown): asserts value is string {
  if (typeof value !== "string") {
    throw new ValidationError(`${owner} needs a ${field} string, got ${typeName(value)}`, { field });
  }
}

/**
 * Validate a namespace: a non-empty string with no control characters and no leading or trailing whitespace.
 *
 * @param value (unknown): the namespace.
 */
export function requireNamespace(value: unknown): asserts value is string {
  requireStr("namespace", value, "namespace");
  if (value !== pyStrip(value)) {
    throw new ValidationError("namespace cannot start or end with whitespace", { field: "namespace" });
  }
}

/**
 * Reject text holding a control or surrogate character.
 *
 * @param label (string): the field name for the error message.
 * @param value (string): the text to check.
 * @param field (string | undefined): the argument at fault, for the error's field.
 */
export function requireNoControl(label: string, value: string, field?: string): void {
  if (hasControl(value)) {
    throw new ValidationError(`${label} cannot contain control or surrogate characters`, { field });
  }
}

/**
 * The type name error messages use for a value: string, number, boolean, array, object, Date, null, undefined, or a class name.
 *
 * @param value (unknown): the value.
 * @return (string): the type name.
 */
export function typeName(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "number") return "number";
  if (Array.isArray(value)) return "array";
  if (value instanceof Date) return "Date";
  if (typeof value === "object") return isPlainObject(value) ? "object" : (value.constructor?.name ?? "object");
  return typeof value;
}

/**
 * Every key of an options type, as a runtime list; the record literal must name each key exactly once.
 *
 * @param keys (Record<keyof T, true>): one entry per key of T.
 * @return (string[]): the key names.
 */
export function keysOf<T>(keys: Record<keyof T, true>): string[] {
  return Object.keys(keys);
}

/**
 * Count the single-character insertions, deletions, and substitutions that turn one string into another.
 *
 * @param a (string): the first string.
 * @param b (string): the second string.
 * @return (number): the Levenshtein distance.
 */
function editDistance(a: string, b: string): number {
  const bs = Array.from(b);
  let prev = Array.from({ length: bs.length + 1 }, (_, j) => j);
  let i = 0;
  for (const ca of a) {
    i += 1;
    const cur = [i];
    bs.forEach((cb, j) => {
      cur.push(Math.min(prev[j + 1]! + 1, cur[j]! + 1, prev[j]! + (ca === cb ? 0 : 1)));
    });
    prev = cur;
  }
  return prev[bs.length]!;
}

/**
 * Pick the valid key closest to an unknown one: a synonym, a <key>_ prefix, the nearest within maxEdits, or a _<key> end.
 *
 * @param key (string): the unknown key.
 * @param valid (readonly string[]): the accepted keys in declared order.
 * @param maxEdits (number): the most edits a suggestion may be away.
 * @return (string | null): the suggestion, or null when nothing is close.
 */
export function suggestKey(key: string, valid: readonly string[], maxEdits = 2): string | null {
  const synonym = KEY_SYNONYMS[key];
  if (synonym !== undefined && valid.includes(synonym)) return synonym;
  const prefixed = valid.find((candidate) => candidate.startsWith(`${key}_`));
  if (prefixed !== undefined) return prefixed;
  let best: string | null = null;
  const length = cpLen(key);
  let limit = Math.min(maxEdits, length - 1);
  for (const candidate of valid) {
    if (Math.abs(length - cpLen(candidate)) > limit) continue;
    const distance = editDistance(key, candidate);
    if (distance <= limit) {
      best = candidate;
      limit = distance - 1;
    }
  }
  return best ?? valid.find((candidate) => candidate.endsWith(`_${key}`)) ?? null;
}

export const LISTED_KEYS = 8;

/**
 * The suffix that offers a suggested name, or "" without one.
 *
 * @param suggestion (string | null): the suggested name.
 * @return (string): the suffix, such as "; did you mean 'name'?".
 */
export function didYouMean(suggestion: string | null): string {
  return suggestion === null ? "" : `; did you mean ${pyRepr(suggestion)}?`;
}

/**
 * The suffix of an unknown-key error: the closest valid key, and every valid key when there are few.
 *
 * @param key (string): the unknown key.
 * @param valid (readonly string[]): the accepted keys in declared order.
 * @param noun (string): what the keys are called in the list, such as "keys" or "options".
 * @return (string): the suffix, such as "; did you mean 'name'? (valid keys: id, type, name)", or "".
 */
export function keyHint(key: string, valid: readonly string[], noun = "keys"): string {
  const choices = (Object.hasOwn(KEY_CHOICES, key) ? KEY_CHOICES[key]! : []).filter((name) => valid.includes(name));
  let hint = choices.length
    ? `; did you mean ${choices.map((name) => pyRepr(name)).join(" or ")}?`
    : didYouMean(suggestKey(key, valid));
  if (valid.length > 0 && valid.length <= LISTED_KEYS) hint += ` (valid ${noun}: ${valid.join(", ")})`;
  return hint;
}

/**
 * Reject option keys a method does not accept, naming the first unknown key and the closest accepted one.
 *
 * @param method (string): the method the options belong to, for the message.
 * @param options (unknown): the options object; anything that is not a plain object is left to the method.
 * @param allowed (readonly string[]): the accepted keys in declared order.
 */
export function checkOptions(method: string, options: unknown, allowed: readonly string[]): void {
  if (!isPlainObject(options)) return;
  const unknown = Object.entries(options)
    .filter(([k, v]) => v !== undefined && !allowed.includes(k))
    .map(([k]) => k)
    .sort(comparePy);
  if (!unknown.length) return;
  throw new ValidationError(
    `unknown option ${pyRepr(unknown[0])} for ${method}${keyHint(unknown[0]!, allowed, "options")}`,
    { code: "unknown_key", field: unknown[0]! },
  );
}

/**
 * Validate a flag is a real boolean, so a truthy string never flips an option.
 *
 * @param name (string): the argument name for the error message.
 * @param value (unknown): the value to check.
 */
export function requireBool(name: string, value: unknown): asserts value is boolean {
  if (typeof value !== "boolean") {
    throw new ValidationError(`${name} must be a boolean, got ${typeName(value)}`, { field: name });
  }
}

/**
 * Validate a value is an integer.
 *
 * @param field (string): the field name for the error message.
 * @param value (unknown): the value.
 */
export function requireInt(field: string, value: unknown): asserts value is number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new ValidationError(`${field} must be an integer, got ${typeName(value)}`, { field });
  }
}

/**
 * Validate a value is a real number in the unit interval.
 *
 * @param label (string): the field name for the error message.
 * @param value (unknown): the value.
 * @param finite (boolean): reject NaN and infinity with their own message before the range check.
 * @param field (string | undefined): the argument at fault, for the error's field.
 */
export function requireUnit(label: string, value: unknown, finite = false, field?: string): void {
  const fail = (problem: string) => new ValidationError(`${label} must be ${problem}`, { field });
  if (typeof value !== "number") throw fail(`a number, got ${typeName(value)}`);
  if (finite && !Number.isFinite(value)) throw fail("a finite number");
  if (!(value >= 0 && value <= 1)) throw fail(`between 0 and 1, got ${pyRepr(value)}`);
}

/**
 * Validate a value is a string or absent.
 *
 * @param field (string): the field name for the error message.
 * @param value (unknown): the value.
 * @param lines (boolean): allow tabs and line breaks, for free text such as a rationale.
 */
export function requireOptionalText(field: string, value: unknown, lines = false): void {
  if (value === null || value === undefined) return;
  if (typeof value !== "string") throw new ValidationError(`${field} must be a string or null, got ${typeName(value)}`);
  if (hasControl(value, lines)) throw new ValidationError(`${field} cannot contain control or surrogate characters`);
}

/**
 * Validate a value is a Date that ISO formatting can represent, or absent.
 *
 * @param field (string): the field name for the error message.
 * @param value (unknown): the value.
 */
export function requireDatetime(field: string, value: unknown): void {
  if (value === null || value === undefined) return;
  if (!(value instanceof Date)) throw new ValidationError(`${field} must be a datetime, got ${typeName(value)}`);
  if (Number.isNaN(value.getTime())) throw new ValidationError(`${field} is an invalid date`, { field });
  try {
    toIso(value);
  } catch (exc) {
    throw new ValidationError(`${field} is outside the representable datetime range`, { cause: exc });
  }
}

const RELATIVE_TIME = /^(0*[1-9][0-9]*)([mhdw])$/;
const RELATIVE_MS = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 } as const;

/**
 * Report whether a time argument is relative text such as 7d, read against now.
 *
 * @param value (unknown): the time argument.
 * @return (boolean): true for relative text.
 */
export function isRelativeTime(value: unknown): boolean {
  return typeof value === "string" && RELATIVE_TIME.test(value);
}

/**
 * Read an interval written like a relative time, from 1m to 2w, such as 30m, 6h, or 1d, as seconds.
 *
 * @param value (unknown): the interval text.
 * @param field (string): the parameter name, for the error.
 * @return (number): the seconds.
 */
export function parseInterval(value: unknown, field: string): number {
  const match = typeof value === "string" ? RELATIVE_TIME.exec(value) : null;
  const ms = match ? Number(match[1]) * RELATIVE_MS[match[2] as keyof typeof RELATIVE_MS] : 0;
  if (!(ms > 0 && ms <= RELATIVE_MS.w * 2)) {
    throw new ValidationError(
      `invalid ${field}: ${pyRepr(value)} is not an interval from 1m to 2w such as 30m, 6h, or 1d`,
      { field },
    );
  }
  return ms / 1000;
}

export function parseTime(value: string, field: string, at?: Date | null, relative?: boolean): Date;
export function parseTime(value: unknown, field: string, at?: Date | null, relative?: boolean): Date | null;
/**
 * Parse a time option: a Date passes through validated, ISO 8601 text honors a trailing Z or an offset and none means UTC, and a relative time is a positive whole number of minutes (m), hours (h), days (d), or weeks (w) before now, such as 7d.
 *
 * @param value (unknown): a Date, ISO 8601 or relative text, or null or undefined.
 * @param field (string): the parameter name, for the error.
 * @param at (Date | null): the now a relative time counts back from, or null for the current time.
 * @param relative (boolean): accept the relative form; false reads ISO 8601 only.
 * @return (Date | null): the time, or null when absent.
 */
export function parseTime(value: unknown, field: string, at: Date | null = null, relative = true): Date | null {
  if (typeof value !== "string") {
    requireDatetime(field, value);
    return (value as Date | undefined) ?? null;
  }
  const match = relative ? RELATIVE_TIME.exec(value) : null;
  if (match) {
    const parsed = new Date(
      (at ?? new Date()).getTime() - Number(match[1]) * RELATIVE_MS[match[2] as keyof typeof RELATIVE_MS],
    );
    if (Number.isNaN(parsed.getTime()))
      throw new ValidationError(`${field} is outside the representable datetime range`);
    requireDatetime(field, parsed);
    return parsed;
  }
  let parsed: Date;
  try {
    parsed = parseIso(value);
  } catch {
    throw new ValidationError(`invalid ${field}: ${pyRepr(value)} ${timeProblem(value, relative)}`, { field });
  }
  requireDatetime(field, parsed);
  return parsed;
}

/**
 * Validate a value is a list of strings with no control or surrogate characters.
 *
 * @param name (string): the field name for the error message.
 * @param value (unknown): the value.
 */
export function requireList(name: string, value: unknown): asserts value is string[] {
  if (!Array.isArray(value)) throw new ValidationError(`${name} must be a list of strings, got ${typeName(value)}`);
  for (const item of value) {
    if (typeof item !== "string") {
      throw new ValidationError(`${name} must be a list of strings, got a ${typeName(item)} element`);
    }
    if (hasControl(item)) throw new ValidationError(`${name} elements cannot contain control or surrogate characters`);
  }
}

/**
 * Validate a value is a plain object with clean keys and values.
 *
 * @param name (string): the field name for the error message.
 * @param value (unknown): the value.
 * @param safeInts (boolean): reject a bigint, or an integer-valued number, outside +/-(2^53 - 1).
 */
function requireMapping(name: string, value: unknown, safeInts = true): asserts value is Record<string, unknown> {
  if (!isPlainObject(value)) throw new ValidationError(`${name} must be a mapping, got ${typeName(value)}`);
  if (["properties", "set_properties", "external_ids"].includes(name)) rejectProtoKeys(value);
  requireCleanJson(name, value, 0, safeInts);
}

/**
 * Validate an optional mapping has string keys and JSON-serializable values, before any write.
 *
 * @param name (string): the field name for the error message.
 * @param value (unknown): the value, or null.
 * @param safeInts (boolean): reject a bigint, or an integer-valued number, outside +/-(2^53 - 1); stored values must round-trip through JSON.
 */
export function requireJsonMapping(name: string, value: unknown, safeInts = true): void {
  if (value === null || value === undefined) return;
  requireMapping(name, value, safeInts);
  if (Object.keys(value).some((key) => !pyStrip(key))) {
    throw new ValidationError(`${name} keys cannot be empty or whitespace`);
  }
  dumps(value);
}

/**
 * Validate a value is a mapping from nonblank strings to nonblank strings.
 *
 * @param name (string): the field name for the error message.
 * @param value (unknown): the value.
 */
export function requireStrMapping(name: string, value: unknown): asserts value is Record<string, string> {
  requireMapping(name, value);
  for (const [key, item] of Object.entries(value)) {
    if (!pyStrip(key)) throw new ValidationError(`${name} keys cannot be empty or whitespace`, { field: name });
    if (typeof item !== "string") throw new ValidationError(`${name} must map strings to strings`);
    if (!pyStrip(item)) throw new ValidationError(`${name} values cannot be empty or whitespace`, { field: name });
  }
}
