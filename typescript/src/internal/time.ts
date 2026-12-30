const MICROS = new WeakMap<Date, { time: number; micro: number }>();

const ISO_RE =
  /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:[Tt ](\d{2})(?::(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?)?)?(?:[ \t\n\r\f\v]*(Z|z|[+-]\d{2}(?::?\d{2}(?::?\d{2})?)?))?)?)?$/;

function pad(n: number, width = 2): string {
  return String(n).padStart(width, "0");
}

/**
 * The microsecond-of-second for a Date, preserving digits parsed from ISO text beyond milliseconds.
 *
 * @param d (Date): the date.
 * @return (number): the microseconds within the second, 0 to 999999.
 */
function microOf(d: Date): number {
  const rec = MICROS.get(d);
  if (rec && rec.time === d.getTime()) return rec.micro;
  return d.getUTCMilliseconds() * 1000;
}

/**
 * Microseconds since the Unix epoch, keeping sub-millisecond digits parsed from ISO text.
 *
 * @param d (Date): the date.
 * @return (number): the epoch microseconds.
 */
export function epochMicros(d: Date): number {
  return d.getTime() * 1000 + (microOf(d) % 1000);
}

/**
 * Extend a time with no sub-millisecond digits to the last microsecond of its millisecond, so a Date and its ISO text read alike.
 *
 * @param d (Date | null): the time, or null.
 * @return (Date | null): the time at the end of its millisecond, the time itself when it has finer digits, or null.
 */
export function endOfMilli(d: Date | null): Date | null {
  if (d === null || microOf(d) % 1000 !== 0) return d;
  const out = new Date(d.getTime());
  MICROS.set(out, { time: out.getTime(), micro: microOf(d) + 999 });
  return out;
}

function assertValid(d: Date): void {
  if (Number.isNaN(d.getTime())) throw new RangeError("invalid date");
  if (d.getUTCFullYear() < 1 || d.getUTCFullYear() > 9999) {
    throw new RangeError("date is outside the representable datetime range");
  }
}

function datePart(d: Date): string {
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function timePart(d: Date): string {
  const micro = microOf(d);
  const base = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
  return micro ? `${base}.${pad(micro, 6)}` : base;
}

/**
 * Format a date as UTC ISO 8601 with "+00:00", microseconds, and no fraction when zero.
 *
 * @param d (Date | null | undefined): the date, or null.
 * @return (string | null): the ISO text, or null.
 */
export function toIso(d: Date | null | undefined): string | null {
  if (d === null || d === undefined) return null;
  assertValid(d);
  return `${datePart(d)}T${timePart(d)}+00:00`;
}

/**
 * Format a UTC date for display: a space separator and "+00:00".
 *
 * @param d (Date): the date.
 * @return (string): the text.
 */
export function pyStrDate(d: Date): string {
  assertValid(d);
  return `${datePart(d)} ${timePart(d)}+00:00`;
}

/**
 * Format a UTC date for JSON output: "T", microseconds when present, and "Z".
 *
 * @param d (Date): the date.
 * @return (string): the text.
 */
export function jsonIso(d: Date): string {
  assertValid(d);
  return `${datePart(d)}T${timePart(d)}Z`;
}

/**
 * Parse the ISO 8601 forms SelfGraph reads and writes; offset-less text is UTC.
 *
 * The text is YYYY or YYYY-MM, read as the start of that year or month, or YYYY-MM-DD, then optionally T, t, or a
 * space and HH, HH:MM, or HH:MM:SS with a 1 to 9 digit fraction after '.' or ',', truncated to microseconds. Then
 * optional ASCII whitespace and Z, z, or an offset of +HH, +HHMM, +HH:MM, +HHMMSS, or +HH:MM:SS below 24 hours.
 * Python's parse_time accepts the same grammar.
 *
 * @param text (string): the ISO text.
 * @return (Date): the date, keeping microseconds beyond milliseconds for exact re-encoding.
 */
export function parseIso(text: string): Date {
  const m = ISO_RE.exec(text);
  if (!m) throw new RangeError(`Invalid ISO 8601 string: ${JSON.stringify(text)}`);
  const [, ys, mos, ds, hs, mis, ss, frac, tz] = m;
  const year = Number(ys);
  const month = mos ? Number(mos) : 1;
  const day = ds ? Number(ds) : 1;
  const hour = hs ? Number(hs) : 0;
  const minute = mis ? Number(mis) : 0;
  const second = ss ? Number(ss) : 0;
  const micro = frac ? Number(frac.slice(0, 6).padEnd(6, "0")) : 0;
  if (year < 1 || month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) {
    throw new RangeError(`Invalid ISO 8601 string: ${JSON.stringify(text)}`);
  }
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  d.setUTCHours(hour, minute, second, Math.floor(micro / 1000));
  if (d.getUTCDate() !== day) throw new RangeError(`day is out of range for month: ${JSON.stringify(text)}`);
  let offsetSeconds = 0;
  if (tz && tz !== "Z" && tz !== "z") {
    const sign = tz[0] === "-" ? -1 : 1;
    const digits = tz.slice(1).replace(/:/g, "");
    const [oh, om, os] = [digits.slice(0, 2), digits.slice(2, 4), digits.slice(4, 6)].map((p) => Number(p || 0));
    if (oh! > 23 || om! > 59 || os! > 59) throw new RangeError(`UTC offset out of range: ${JSON.stringify(text)}`);
    offsetSeconds = sign * (oh! * 3600 + om! * 60 + os!);
  }
  const out = new Date(d.getTime() - offsetSeconds * 1000);
  MICROS.set(out, { time: out.getTime(), micro });
  return out;
}

/**
 * Say why text is not a time argument, for the message after "invalid <field>: '<text>'".
 *
 * @param text (string): the text that did not parse.
 * @param relative (boolean): whether the argument also takes a relative time.
 * @return (string): the reason: a day that does not exist, a year out of range, a Unix timestamp, a relative time in units it does not take, or else the forms it reads.
 */
export function timeProblem(text: string, relative: boolean): string {
  const m = ISO_RE.exec(text);
  const year = /^[+-]?([0-9]+)-/.exec(text);
  if (m?.[3] && Number(m[1]) && Number(m[2]) >= 1 && Number(m[2]) <= 12) {
    const last = new Date(0);
    last.setUTCFullYear(Number(m[1]), Number(m[2]), 0);
    const days = last.getUTCDate();
    if (Number(m[3]) > days) return `names a day that does not exist; month ${m[2]} of ${m[1]} has ${days} days`;
  }
  if ((year && (year[1]!.length !== 4 || !Number(year[1]))) || (m && !Number(m[1]))) {
    return "has a year out of range; years run from 0001 to 9999";
  }
  if (/^[+-]?[0-9]{9,}(\.[0-9]+)?$/.test(text)) {
    return "looks like a Unix timestamp, which is not read; pass ISO 8601 text (e.g. 2024-01-02T03:04:05Z)";
  }
  if (
    relative &&
    /^(?:[+-]?[0-9]{1,3} *[A-Za-z]+|[Nn][Oo][Ww]|[Tt][Oo][Dd][Aa][Yy]|[Yy][Ee][Ss][Tt][Ee][Rr][Dd][Aa][Yy]|[Tt][Oo][Mm][Oo][Rr][Rr][Oo][Ww])$/.test(
      text,
    )
  ) {
    return "is not a relative time, which is a positive whole number of m (minutes), h (hours), d (days), or w (weeks) before now, such as 7d";
  }
  return "is not an ISO 8601 date or time (e.g. 2024-01-02T03:04:05Z) or a relative time (e.g. 7d)";
}

/**
 * Coerce a stored time: null stays null, dates pass through, text is parsed.
 *
 * @param value (unknown): the stored value.
 * @return (Date | null): the date, or null.
 */
export function fromIso(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value;
  if (typeof value === "string") return parseIso(value);
  throw new TypeError(`fromIso: argument must be a string, not ${typeof value}`);
}

let lastNow = 0;
const CLOCK_SLACK_MICROS = 1_000_000;

/**
 * The microsecond the next now() will take at least, without taking it.
 *
 * @return (number): microseconds since the epoch.
 */
function nextMicros(): number {
  const wall = Date.now() * 1000;
  const fine = Math.floor((performance.timeOrigin + performance.now()) * 1000);
  const last = wall + CLOCK_SLACK_MICROS < lastNow ? 0 : lastNow;
  return Math.max(Math.min(Math.max(fine, wall + 1), wall + 999), last + 1);
}

/**
 * The current UTC time in microseconds, inside the wall clock's millisecond but past its start, and past the last one taken unless the clock went back more than a second.
 *
 * @return (Date): the time, keeping its microseconds for exact re-encoding.
 */
export function now(): Date {
  lastNow = nextMicros();
  const out = new Date(Math.floor(lastNow / 1000));
  MICROS.set(out, { time: out.getTime(), micro: out.getUTCMilliseconds() * 1000 + (lastNow % 1000) });
  return out;
}

/**
 * Forget the last time now() took, so tests that freeze the clock get the same times whatever ran before.
 */
export function resetClock(): void {
  lastNow = 0;
}

/**
 * The earliest time the next now() can return, without moving the clock, so a write can mark its start.
 *
 * @return (Date): the time, keeping its microseconds.
 */
export function upcoming(): Date {
  const micros = nextMicros();
  const out = new Date(Math.floor(micros / 1000));
  MICROS.set(out, { time: out.getTime(), micro: out.getUTCMilliseconds() * 1000 + (micros % 1000) });
  return out;
}

/**
 * Wait for a number of milliseconds.
 *
 * @param ms (number): the delay.
 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
