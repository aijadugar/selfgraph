import { AsyncLocalStorage } from "node:async_hooks";
import type { Attributes, Span } from "@opentelemetry/api";
import { SelfGraphError } from "../errors.js";
import type {
  CodeIndexResult,
  InsertResult,
  InsertWarning,
  NeighborsResult,
  PathResult,
  RetrievalResult,
  SearchResult,
  SyncResult,
} from "../models.js";
import { logNamespace } from "./log.js";
import { isMissing, runtimeImport } from "./optional.js";
import { countLlm } from "./telemetry.js";

type Api = typeof import("@opentelemetry/api");

const STATUSES = ["added", "updated", "unchanged", "removed"] as const;

let loading: Promise<Api | null> | null = null;

type Usage = { input_tokens: number; output_tokens: number; reported: boolean };

const usageScope = new AsyncLocalStorage<Usage>();

/**
 * Count the tokens one LLM call reports toward its span and the insert that made it.
 *
 * @param inputTokens (number | undefined): the prompt tokens, or undefined when the provider sent none.
 * @param outputTokens (number | undefined): the reply tokens, or undefined when the provider sent none.
 */
export function addUsage(inputTokens: number | undefined, outputTokens: number | undefined): void {
  const sink = usageScope.getStore();
  if (sink === undefined || (inputTokens === undefined && outputTokens === undefined)) return;
  sink.input_tokens += inputTokens || 0;
  sink.output_tokens += outputTokens || 0;
  sink.reported = true;
}

/**
 * The token counts a span gathered.
 *
 * @param sink (Usage): the counts.
 * @return (Record<string, number> | null): input_tokens and output_tokens, or null when no call reported them.
 */
function used(sink: Usage): Record<string, number> | null {
  return sink.reported ? { input_tokens: sink.input_tokens, output_tokens: sink.output_tokens } : null;
}

/**
 * Import the OpenTelemetry API once, or report that it is not installed.
 *
 * @return (Api | null): the @opentelemetry/api module, or null when the optional peer is absent.
 */
function api(): Promise<Api | null> {
  loading ??= runtimeImport<Api>("@opentelemetry/api").then(
    (mod: Api) => mod,
    (exc: unknown) => {
      if (!isMissing(exc, "@opentelemetry/api")) {
        loading = null;
        throw exc;
      }
      return null;
    },
  );
  return loading;
}

/**
 * Mark a span as failed with the error's SelfGraph code, or internal_error.
 *
 * @param otel (Api): the OpenTelemetry API.
 * @param span (Span): the span.
 * @param exc (unknown): the error.
 */
function fail(otel: Api, span: Span, exc: unknown): void {
  const code = exc instanceof SelfGraphError ? exc.code : "internal_error";
  span.setAttributes({ "selfgraph.error.code": code, "error.type": code });
  span.setStatus({ code: otel.SpanStatusCode.ERROR, message: code });
}

/**
 * Run a call inside a span of the selfgraph tracer, or plainly when OpenTelemetry is not installed.
 *
 * @param name (string): the span name.
 * @param attributes (Attributes): the attributes known before the call; a namespace also names the call's log messages.
 * @param run (() => Promise<T>): the call.
 * @param describe ((result: T) => Attributes): the attributes of its result, counts and tiers only.
 * @return (T): the call's result; an error sets the span status and its code and is thrown unchanged.
 */
export async function traced<T>(
  name: string,
  attributes: Attributes,
  run: () => Promise<T>,
  describe?: (result: T) => Attributes,
): Promise<T> {
  if (name === "selfgraph.llm") {
    const call = run;
    run = () => countLlm(attributes["selfgraph.llm.task"], call);
  }
  const namespace = attributes["selfgraph.namespace"];
  if (typeof namespace === "string") {
    const call = run;
    run = () => logNamespace.run(namespace, call);
  }
  const outer = usageScope.getStore();
  const sink: Usage = { input_tokens: 0, output_tokens: 0, reported: false };
  try {
    const result = await usageScope.run(sink, () => spanned(name, attributes, run, sink, describe));
    const usage = used(sink);
    if (usage !== null && typeof result === "object" && result !== null && "usage" in result) {
      (result as { usage: unknown }).usage = usage;
    }
    return result;
  } finally {
    if (outer !== undefined && sink.reported) {
      outer.input_tokens += sink.input_tokens;
      outer.output_tokens += sink.output_tokens;
      outer.reported = true;
    }
  }
}

/**
 * Run a call inside a span, as traced does, adding the tokens an LLM call reports to its span.
 *
 * @param name (string): the span name.
 * @param attributes (Attributes): the attributes known before the call.
 * @param run (() => Promise<T>): the call.
 * @param sink (Usage): the token counts the call gathers.
 * @param describe ((result: T) => Attributes): the attributes of its result.
 * @return (T): the call's result.
 */
async function spanned<T>(
  name: string,
  attributes: Attributes,
  run: () => Promise<T>,
  sink: Usage,
  describe?: (result: T) => Attributes,
): Promise<T> {
  const otel = await api();
  if (otel === null) return run();
  return otel.trace.getTracer("selfgraph").startActiveSpan(name, { attributes }, async (span) => {
    try {
      const result = await run();
      if (describe) span.setAttributes(describe(result));
      return result;
    } catch (exc) {
      fail(otel, span, exc);
      throw exc;
    } finally {
      const usage = name === "selfgraph.llm" ? used(sink) : null;
      if (usage !== null) {
        span.setAttributes({
          "gen_ai.usage.input_tokens": usage.input_tokens,
          "gen_ai.usage.output_tokens": usage.output_tokens,
        });
      }
      span.end();
    }
  });
}

/**
 * Start a span that has no children, such as a wait, and return the function that ends it.
 *
 * @param name (string): the span name.
 * @return ((exc?: unknown) => void): ends the span, as failed when given an error; later calls do nothing.
 */
export async function openSpan(name: string): Promise<(exc?: unknown) => void> {
  const otel = await api();
  if (otel === null) return () => {};
  const span = otel.trace.getTracer("selfgraph").startSpan(name);
  let open = true;
  return (exc?: unknown) => {
    if (!open) return;
    open = false;
    if (exc !== undefined) fail(otel, span, exc);
    span.end();
  };
}

/**
 * Wrap some async methods of a resource class in spans named selfgraph.<prefix>.<method> in snake case.
 *
 * @param cls ({ prototype: object }): the class whose instances hold the graph as graph.
 * @param prefix (string): the resource, such as entities.
 * @param names (string[]): the methods.
 */
export function traceMethods(cls: { prototype: object }, prefix: string, names: string[]): void {
  const proto = cls.prototype as Record<string, unknown>;
  for (const name of names) {
    const fn = proto[name] as (...args: unknown[]) => Promise<unknown>;
    const span = `selfgraph.${prefix}.${name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)}`;
    const wrapped = function (this: { graph: { namespace: string } }, ...args: unknown[]) {
      return traced(span, { "selfgraph.namespace": this.graph.namespace }, () => fn.apply(this, args));
    };
    Object.defineProperty(wrapped, "name", { value: name });
    proto[name] = wrapped;
  }
}

/**
 * Name the LLM task, and the provider and model when the client has a model_id such as openai/gpt-4o-mini.
 *
 * @param task (string): extraction, resolution, or contradiction.
 * @param client (unknown): the LLM client.
 * @return (Attributes): the attributes.
 */
export function llmAttributes(task: string, client: unknown): Attributes {
  const id = (client as { model_id?: unknown } | null | undefined)?.model_id;
  if (typeof id !== "string" || !id) return { "selfgraph.llm.task": task };
  const at = id.indexOf("/");
  if (at < 0 || at === id.length - 1) return { "selfgraph.llm.task": task, "gen_ai.request.model": id };
  return {
    "selfgraph.llm.task": task,
    "gen_ai.provider.name": id.slice(0, at),
    "gen_ai.request.model": id.slice(at + 1),
  };
}

/** Flush the spans a batching tracer provider still holds before the process exits, waiting at most two seconds. */
export async function flushSpans(): Promise<void> {
  const otel = await loading?.catch(() => null);
  if (!otel) return;
  const proxy = otel.trace.getTracerProvider() as { getDelegate?: () => unknown };
  const provider = (proxy.getDelegate?.() ?? proxy) as { forceFlush?: () => Promise<void> };
  if (typeof provider.forceFlush !== "function") return;
  let timer: NodeJS.Timeout | undefined;
  const capped = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, 2000);
  });
  await Promise.race([provider.forceFlush().catch(() => undefined), capped]);
  clearTimeout(timer);
}

/**
 * Name each tier that ran as a selfgraph.tier attribute.
 *
 * @param tiers (Record<string, string>): the result's tiers.
 * @return (Attributes): the attributes.
 */
function tierAttributes(tiers: Record<string, string>): Attributes {
  return Object.fromEntries(Object.entries(tiers).map(([key, value]) => [`selfgraph.tier.${key}`, value]));
}

/**
 * Count each status in a list of statuses under a prefix.
 *
 * @param prefix (string): the attribute prefix.
 * @param statuses (string[]): the statuses.
 * @return (Attributes): one count per status.
 */
function statusCounts(prefix: string, statuses: string[]): Attributes {
  return Object.fromEntries(STATUSES.map((s) => [`${prefix}.${s}`, statuses.filter((x) => x === s).length]));
}

/**
 * Count the warnings and list their distinct codes.
 *
 * @param warnings (InsertWarning[]): the result's warnings.
 * @return (Attributes): selfgraph.warnings, and selfgraph.warning_codes in sorted order when there are any.
 */
function warningAttributes(warnings: InsertWarning[]): Attributes {
  const codes = [...new Set(warnings.map((w) => w.code))].sort();
  return { "selfgraph.warnings": warnings.length, ...(codes.length ? { "selfgraph.warning_codes": codes } : {}) };
}

/**
 * Name why a read came back empty.
 *
 * @param reason (string | null): the result's reason, such as no_seeds_matched, or null.
 * @return (Attributes): selfgraph.reason, or nothing when the result has no reason.
 */
function reasonAttributes(reason: string | null): Attributes {
  return reason === null ? {} : { "selfgraph.reason": reason };
}

/**
 * Count what an insert wrote, with the tiers that ran.
 *
 * @param result (InsertResult): the insert result.
 * @return (Attributes): the attributes.
 */
export function insertAttributes(result: InsertResult): Attributes {
  return {
    "selfgraph.entities": result.entities.length,
    "selfgraph.relations": result.relations.length,
    "selfgraph.preferences": result.preferences.length,
    "selfgraph.decisions": result.decisions.length,
    "selfgraph.merges": result.merges.length,
    ...warningAttributes(result.warnings),
    ...tierAttributes(result.tiers),
  };
}

/**
 * Count the synced sources by status, with the warnings.
 *
 * @param result (SyncResult): the sync result.
 * @return (Attributes): the attributes.
 */
export function syncAttributes(result: SyncResult): Attributes {
  const statuses = result.sources.map((s) => s.status);
  return {
    "selfgraph.sources": statuses.length,
    ...statusCounts("selfgraph.sources", statuses),
    "selfgraph.sources.moved": statuses.filter((s) => s === "moved").length,
    ...warningAttributes(result.warnings),
  };
}

/**
 * Count what a retrieval collected, with the tiers that ran.
 *
 * @param result (RetrievalResult): the retrieval result.
 * @return (Attributes): the attributes.
 */
export function retrieveAttributes(result: RetrievalResult): Attributes {
  return {
    "selfgraph.seeds": result.seeds.length,
    "selfgraph.entities": result.subgraph.entities.length,
    "selfgraph.relations": result.subgraph.relations.length,
    "selfgraph.hubs": result.hubs.length,
    "selfgraph.truncated": result.truncated === true,
    ...reasonAttributes(result.reason),
    ...tierAttributes(result.tiers),
  };
}

/**
 * Count the hits a search returned by kind, with the tiers that ran.
 *
 * @param result (SearchResult): the search result.
 * @return (Attributes): the attributes.
 */
export function searchAttributes(result: SearchResult): Attributes {
  const entities = result.hits.filter((h) => h.kind === "entity").length;
  return {
    "selfgraph.hits": result.hits.length,
    "selfgraph.entities": entities,
    "selfgraph.passages": result.hits.length - entities,
    ...reasonAttributes(result.reason),
    ...tierAttributes(result.tiers),
  };
}

/**
 * Count the entities and relations a neighbors call reached.
 *
 * @param result (NeighborsResult): the neighbors result.
 * @return (Attributes): the attributes.
 */
export function neighborsAttributes(result: NeighborsResult): Attributes {
  return {
    "selfgraph.entities": result.neighbors.length,
    "selfgraph.relations": result.relations.length,
    "selfgraph.truncated": result.truncated,
  };
}

/**
 * Report whether a path was found and its length.
 *
 * @param result (PathResult): the path result.
 * @return (Attributes): the attributes.
 */
export function pathAttributes(result: PathResult): Attributes {
  return { "selfgraph.found": result.found, "selfgraph.steps": result.steps.length };
}

/**
 * Count the files a code index wrote by status, with the skipped files and the warnings.
 *
 * @param result (CodeIndexResult): the code index result.
 * @return (Attributes): the attributes.
 */
export function codeIndexAttributes(result: CodeIndexResult): Attributes {
  const statuses = result.files.map((f) => f.status);
  return {
    "selfgraph.files": statuses.length,
    ...statusCounts("selfgraph.files", statuses),
    "selfgraph.skipped": result.skipped.length,
    ...warningAttributes(result.warnings),
  };
}
