import { ValidationError } from "./errors.js";
import { contextPayload, quoteFence } from "./internal/payload.js";
import type { ContextData, ContextLabel, ContextRecord } from "./models.js";

export const CONTEXT_FORMATS = ["prompt", "compact", "markdown", "json"] as const;
export type ContextFormat = (typeof CONTEXT_FORMATS)[number];
export type ContextRenderer = (data: ContextData) => string;

const MARKERS: Record<ContextLabel, string> = {
  certified: " [certified]",
  conflict: " [conflict]",
  unsourced: " [unsourced]",
  via_hub: " (via hub)",
  reversed: " [reversed]",
  superseded: " [superseded]",
};

/** Check the context selector. @param value (unknown): format name or renderer. @return (void): throws on invalid input. */
export function validateContextFormat(value: unknown): void {
  if (typeof value !== "function" && !CONTEXT_FORMATS.some((name) => name === value)) {
    throw new ValidationError(`context_format must be one of ${CONTEXT_FORMATS.join(", ")} or a renderer`, {
      field: "context_format",
    });
  }
}

/** Render a prompt record. @param record (ContextRecord): source or graph record. @param n (number | null): citation number. @param multiline (boolean): retain source line boundaries. @return (string): framed text. */
export function promptLine(record: ContextRecord, n: number | null, multiline = true): string {
  let header = record.kind === "passage" ? "SOURCE" : "GRAPH";
  header += record.labels.map((label) => MARKERS[label]).join("");
  if (n !== null) header += ` #${n}`;
  if (record.kind === "passage" && multiline) return contextPayload(record.text, header);
  return `${header} | ${contextPayload(record.text)}`;
}

function markdownLine(record: ContextRecord): string {
  const text = promptLine(record, record.n, false);
  const fence = quoteFence(text, "`", 1);
  return `- ${fence} ${text} ${fence}`;
}

/** Render admitted context. @param format (ContextFormat | ContextRenderer): chosen renderer. @param data (ContextData): subgraph and admitted records. @param prompt (string): cached budgeted prompt text. @return (string): rendered context. */
function renderContext(format: ContextFormat | ContextRenderer, data: ContextData, prompt: string): string {
  switch (format) {
    case "prompt":
      return prompt;
    case "compact":
      return data.records.map((record) => promptLine(record, record.n, false).replaceAll("||", "\\|\\|")).join(" || ");
    case "markdown":
      return data.records.map(markdownLine).join("\n");
    case "json":
      return JSON.stringify(
        data.records.map(({ metadata: _m, start_offset: _s, end_offset: _e, score: _r, ...rest }) => rest),
      );
    default: {
      const rendered = format(data);
      if (typeof rendered !== "string") {
        throw new ValidationError("context renderer must return a string", { field: "context_format" });
      }
      return rendered;
    }
  }
}

/** Render admitted context, keeping the longest prefix of records whose built-in rendering fits the budget. @param format (ContextFormat | ContextRenderer): chosen renderer. @param data (ContextData): subgraph and admitted records. @param prompt (string): cached budgeted prompt text. @param budget (number): the token budget. @param countTokens ((text: string) => number): the token counter. @return ([string, ContextRecord[]]): the rendered context and the records it holds. */
export function fitContext(
  format: ContextFormat | ContextRenderer,
  data: ContextData,
  prompt: string,
  budget: number,
  countTokens: (text: string) => number,
): [string, ContextRecord[]] {
  const { records } = data;
  const render = (m: number): string =>
    renderContext(format, { subgraph: data.subgraph, records: records.slice(0, m) }, prompt);
  const text = render(records.length);
  if (format === "prompt" || typeof format === "function" || countTokens(text) <= budget) return [text, records];
  let lo = 0;
  let hi = records.length - 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (countTokens(render(mid)) <= budget) lo = mid;
    else hi = mid - 1;
  }
  return [render(lo), records.slice(0, lo)];
}
