import { errorMessage, isSelfGraphError, ValidationError } from "./errors.js";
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
      let rendered: unknown;
      try {
        rendered = format(data);
      } catch (exc) {
        if (isSelfGraphError(exc)) throw exc;
        throw new ValidationError(`context renderer failed: ${errorMessage(exc)}`, {
          cause: exc,
          field: "context_format",
        });
      }
      if (typeof rendered !== "string") {
        throw new ValidationError("context renderer must return a string", { field: "context_format" });
      }
      return rendered;
    }
  }
}

/** Find the largest count that fits, when every smaller one does too. @param limit (number): the largest count to try. @param fits ((count: number) => boolean): whether a count fits; zero is taken to. @return (number): the count. */
function most(limit: number, fits: (count: number) => boolean): number {
  let lo = 0;
  let hi = limit;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (fits(mid)) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Render admitted context, cutting records until its built-in rendering fits the budget. The last passages go first, until the facts fit or the passages are within their own share. Then the last records go. Numbered records are numbered again without a gap. @param format (ContextFormat | ContextRenderer): chosen renderer. @param data (ContextData): subgraph and admitted records, passages first. @param prompt (string): cached budgeted prompt text. @param budget (number): the token budget. @param passageBudget (number): the tokens passages may take when the graph records need the rest. @param spare (ReadonlySet<string>): the ids of the graph records that leave their space to passages. @param countTokens ((text: string) => number): the token counter. @return ([string, ContextRecord[]]): the rendered context and the records it holds. */
export function fitContext(
  format: ContextFormat | ContextRenderer,
  data: ContextData,
  prompt: string,
  budget: number,
  passageBudget: number,
  spare: ReadonlySet<string>,
  countTokens: (text: string) => number,
): [string, ContextRecord[]] {
  const { subgraph, records } = data;
  const render = (kept: ContextRecord[]): string => renderContext(format, { subgraph, records: kept }, prompt);
  const fits = (kept: ContextRecord[], tokens = budget): boolean => countTokens(render(kept)) <= tokens;
  const text = render(records);
  if (format === "prompt" || typeof format === "function" || countTokens(text) <= budget) return [text, records];
  const passages = records.filter((record) => record.kind === "passage").length;
  const start = records[0]!.n;
  const facts = records.slice(passages).filter((record) => !spare.has(record.id));
  const keep = (count: number, graph: ContextRecord[]): ContextRecord[] => {
    const kept = [...records.slice(0, count), ...graph];
    return start === null ? kept : kept.map((record, i) => (record.n === null ? record : { ...record, n: start + i }));
  };
  const count = most(passages, (n) => fits(keep(n, facts)) || fits(records.slice(0, n), passageBudget));
  const kept = keep(count, records.slice(passages));
  const admitted = kept.slice(
    0,
    most(kept.length, (n) => fits(kept.slice(0, n))),
  );
  return [render(admitted), admitted];
}
