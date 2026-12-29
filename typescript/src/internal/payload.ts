import { FORMAT_CLASS } from "./marks.js";
import { IGNORABLE_CLASS, PICTOGRAPHIC_CLASS } from "./unicode.js";

const ESCAPED = new RegExp(
  `((?:[${PICTOGRAPHIC_CLASS}][\\ufe0f\\u{1f3fb}-\\u{1f3ff}]?\\u200d)+[${PICTOGRAPHIC_CLASS}][\\ufe0e\\ufe0f]?` +
    `|[${PICTOGRAPHIC_CLASS}][\\ufe0e\\ufe0f]|[0-9#*]\\ufe0f(?=\\u20e3))` +
    `|[\\x00-\\x08\\x0a-\\x1f\\x7f-\\x9f${FORMAT_CLASS}${IGNORABLE_CLASS}]`,
  "gu",
);

/**
 * Write each control, format, and invisible character as a code, keeping emoji sequences whole.
 *
 * @param text (string): the text.
 * @param code ((point: number) => string): renders a code point, such as "\\u202e".
 * @return (string): the text with those characters written as codes.
 */
export function escapeHidden(text: string, code: (point: number) => string): string {
  return text.replace(ESCAPED, (c, emoji?: string) => emoji ?? code(c.codePointAt(0)!));
}

/**
 * Contain stored content before admitting it to an LLM prompt's SDK-owned structure.
 *
 * @param text (string): a source passage or assembled graph record, never its trust header.
 * @param header (string | null): preserve passage lines and label each with this source header, such as "SOURCE".
 * @return (string): display-safe content with no unlabelled physical lines.
 */
export function contextPayload(text: string, header: string | null = null): string {
  const rows: string[] = [""];
  for (const c of text.replaceAll("\r\n", "\n")) {
    if ([10, 13, 11, 12, 28, 29, 30, 133, 8232, 8233].includes(c.codePointAt(0)!)) rows.push("");
    else rows[rows.length - 1] += c;
  }
  const rendered = rows.map((row) => escapeHidden(row, (point) => `\\u${point.toString(16).padStart(4, "0")}`));
  return header ? rendered.map((row) => `${header} | ${row}`).join("\n") : rendered.join("\\n");
}

/**
 * A fence of the mark repeated past the longest run of it in the text, so the text cannot close it.
 *
 * @param text (string): the content the fence wraps.
 * @param mark (string): the single fence character.
 * @param minimum (number): the shortest fence.
 * @return (string): the fence.
 */
export function quoteFence(text: string, mark: string, minimum: number): string {
  let width = minimum;
  let run = 0;
  for (const c of text) {
    run = c === mark ? run + 1 : 0;
    width = Math.max(width, run + 1);
  }
  return mark.repeat(width);
}
