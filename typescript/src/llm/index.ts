import { AsyncLocalStorage } from "node:async_hooks";
import type { z } from "zod";

import {
  connectionFailure,
  ExtractionError,
  errorReason,
  KEY_SOURCES,
  maskUri,
  redactUri,
  redactUrls,
  SetupError,
  settingHint,
  ValidationError,
} from "../errors.js";
import { Lazy } from "../internal/lazy.js";
import { log } from "../internal/log.js";
import { isMissing, loadOptional, packageRequire } from "../internal/optional.js";
import { pyRepr } from "../internal/py.js";
import { sleep } from "../internal/time.js";
import { addUsage } from "../internal/tracing.js";
import { LLM_DEFAULTS, LLMConfig, type ParsedLLMConfig, parseOrThrow } from "../models.js";
import type { Embedder, LLMClient, Provider, Reranker } from "../protocols.js";
import { typeName } from "../validate.js";

type Factory = (settings: Record<string, unknown>) => (modelId: string) => unknown;

type ProviderEntry = readonly [pkg: string, factory: string];

type ErrorContext = {
  provider: string;
  model: string;
  base_url?: string | null;
  max_tokens?: number | null;
  prebuilt?: boolean;
};

const PROVIDERS: Record<string, ProviderEntry> = {
  anthropic: ["@ai-sdk/anthropic", "createAnthropic"],
  openai: ["@ai-sdk/openai", "createOpenAI"],
  azure: ["@ai-sdk/azure", "createAzure"],
  google: ["@ai-sdk/google", "createGoogleGenerativeAI"],
  gemini: ["@ai-sdk/google", "createGoogleGenerativeAI"],
  vertex: ["@ai-sdk/google-vertex", "createVertex"],
  vertex_ai: ["@ai-sdk/google-vertex", "createVertex"],
  bedrock: ["@ai-sdk/amazon-bedrock", "createAmazonBedrock"],
  mistral: ["@ai-sdk/mistral", "createMistral"],
  groq: ["@ai-sdk/groq", "createGroq"],
  xai: ["@ai-sdk/xai", "createXai"],
  deepseek: ["@ai-sdk/deepseek", "createDeepSeek"],
  cohere: ["@ai-sdk/cohere", "createCohere"],
  cerebras: ["@ai-sdk/cerebras", "createCerebras"],
  perplexity: ["@ai-sdk/perplexity", "createPerplexity"],
  togetherai: ["@ai-sdk/togetherai", "createTogetherAI"],
  together_ai: ["@ai-sdk/togetherai", "createTogetherAI"],
  fireworks: ["@ai-sdk/fireworks", "createFireworks"],
  fireworks_ai: ["@ai-sdk/fireworks", "createFireworks"],
  openrouter: ["@openrouter/ai-sdk-provider", "createOpenRouter"],
  gateway: ["@ai-sdk/gateway", "createGateway"],
};

const COMPATIBLE: ProviderEntry = ["@ai-sdk/openai-compatible", "createOpenAICompatible"];
const VERSIONED_URL_PROVIDERS = new Set(["anthropic", "ollama"]);
const QUIET_FEATURES = new Set(["temperature", "maxOutputTokens", "responseFormat", "toolChoice"]);
const BUSY = new Set([429, 503, 529]);
const OLLAMA_BASE_URL = "http://localhost:11434/v1";
const GOOGLE_KEY_ENV = ["GOOGLE_GENERATIVE_AI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"];
const PROVIDER_KEYS: Record<string, string[]> = {
  anthropic: ["ANTHROPIC_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEY"],
  gemini: GOOGLE_KEY_ENV,
  google: GOOGLE_KEY_ENV,
  groq: ["GROQ_API_KEY"],
  mistral: ["MISTRAL_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  xai: ["XAI_API_KEY"],
};
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI escape codes start with the ESC control character.
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const KEY_HINT = `check the API key, set by ${KEY_SOURCES}`;
const MISSING_KEY = /missing .*api key|api_key client option must be set|missing credentials/i;
const KEY_VAR = /\b(?!SELFGRAPH_)[A-Z][A-Z0-9_]*_API_KEY\b/;
const SUMMARY_LIMIT = 300;
const RETRYABLE_OUTPUT_ERRORS = [
  "NoObjectGeneratedError",
  "NoOutputGeneratedError",
  "TypeValidationError",
  "JSONParseError",
];

function isOutputError(exc: unknown): boolean {
  const name = String((exc as { name?: unknown } | null)?.name ?? "");
  return name === "ZodError" || RETRYABLE_OUTPUT_ERRORS.some((n) => name.includes(n));
}

/**
 * Report whether a value is an AI SDK language model object.
 *
 * @param value (unknown): the value to test.
 * @return (boolean): true for a model object.
 */
function isLanguageModel(value: unknown): boolean {
  return (
    typeof value === "object" && value !== null && typeof (value as { doGenerate?: unknown }).doGenerate === "function"
  );
}

const isLlmClient = (value: object): value is LLMClient => typeof (value as Partial<LLMClient>).generate === "function";

/**
 * Report whether to send a temperature; Gemini models get none, since their sampling parameters are deprecated.
 *
 * @param modelId (string): the model id.
 * @return (boolean): false for any Gemini model.
 */
const sendsTemperature = (modelId: string): boolean => !modelId.toLowerCase().includes("gemini");

/**
 * Unwrap the AI SDK retry wrapper to the error of its last attempt.
 *
 * @param exc (unknown): the thrown value.
 * @return (unknown): the underlying error.
 */
function lastAttempt(exc: unknown): unknown {
  const wrapper = exc as { name?: unknown; lastError?: unknown } | null;
  return wrapper?.name === "AI_RetryError" && wrapper.lastError !== undefined ? wrapper.lastError : exc;
}

/**
 * Count the calls a failed generateText made: each attempt the AI SDK retry wrapper holds, or one.
 *
 * @param exc (unknown): the thrown value.
 * @return (number): the number of calls.
 */
function callsIn(exc: unknown): number {
  const retried = exc as { name?: unknown; errors?: unknown } | null;
  return retried?.name === "AI_RetryError" && Array.isArray(retried.errors) ? retried.errors.length || 1 : 1;
}

/**
 * Report whether the provider rate limited the call or was overloaded: a 429, 503 or 529 reply.
 *
 * @param exc (unknown): the thrown value.
 * @return (boolean): true for such a reply in the error, its last attempt, or their causes.
 */
export function rateLimited(exc: unknown): boolean {
  const seen = new Set<unknown>();
  let err = lastAttempt(exc);
  while (typeof err === "object" && err !== null && !seen.has(err)) {
    seen.add(err);
    const { statusCode, status_code, cause } = err as { statusCode?: unknown; status_code?: unknown; cause?: unknown };
    if (BUSY.has(Number(statusCode ?? status_code))) return true;
    err = lastAttempt(cause);
  }
  return false;
}

/**
 * Summarize an error as "ErrorType: first line", unwrapping retry wrappers, stripping ANSI codes, masking a base_url, and capping the length; a connection error anywhere in the chain reads as its root cause, such as "connection refused 127.0.0.1:11434".
 *
 * @param exc (unknown): the thrown value.
 * @param baseUrl (string | null | undefined): the LLM base_url, whose credentials are masked wherever the provider quotes it.
 * @return (string): the one-line summary.
 */
export function summarizeError(exc: unknown, baseUrl?: string | null): string {
  const tries = (exc as { llm_tries?: unknown } | null)?.llm_tries;
  const text = summary(exc, baseUrl);
  return Number.isInteger(tries) ? `${text} (after ${tries} ${tries === 1 ? "try" : "tries"})` : text;
}

/**
 * Summarize an error as "ErrorType: first line", without the number of tries.
 *
 * @param exc (unknown): the thrown value.
 * @param baseUrl (string | null | undefined): the LLM base_url, whose credentials are masked wherever the provider quotes it.
 * @return (string): the one-line summary.
 */
function summary(exc: unknown, baseUrl?: string | null): string {
  const err = lastAttempt(exc);
  const failure = connectionFailure(err);
  if (failure) return redactUri(failure, baseUrl);
  const name = err instanceof Error ? err.name : typeof err;
  const message = err instanceof Error ? err.message : String(err);
  const first =
    message
      .replace(ANSI, "")
      .split("\n")
      .map((l) => l.trim())
      .find(Boolean) ?? "";
  const line = !first || /:[\s.]*$/.test(first) ? errorReason(err).replace(ANSI, "") : first;
  const text = redactUrls(redactUri(`${name}: ${line}`, baseUrl));
  return text.length <= SUMMARY_LIMIT ? text : `${text.slice(0, SUMMARY_LIMIT - 3)}...`;
}

/**
 * Map an error no retry can fix (missing or bad key, denied access, unknown model) to one clear error.
 *
 * @param exc (unknown): the thrown value.
 * @param config ({ provider: string; model: string; base_url?: string | null }): the LLM settings, for the message.
 * @return (ExtractionError | null): the error to throw, or null when the call may succeed on retry or another chunk.
 */
export function fatalError(exc: unknown, config: ErrorContext): ExtractionError | null {
  const err = lastAttempt(exc) as {
    name?: unknown;
    statusCode?: unknown;
    message?: unknown;
    responseBody?: unknown;
  } | null;
  const name = String(err?.name ?? "");
  const status = err?.statusCode;
  const message = `${String(err?.message ?? "")} ${String(err?.responseBody ?? "")}`;
  const provider = config.provider;
  if ((err as { finishReason?: unknown } | null)?.finishReason === "length") {
    return new ExtractionError(
      `LLM model ${pyRepr(config.model)} stopped at max_tokens ${config.max_tokens ?? LLM_DEFAULTS.max_tokens} before ` +
        `finishing its reply; raise max_tokens in the LLM config or llm_tasks, or pass ${settingHint("llm_max_tokens")}`,
      { cause: exc, code: "invalid_llm_output" },
    );
  }
  if (name === "AI_LoadAPIKeyError" || MISSING_KEY.test(message)) {
    const envVar = KEY_VAR.exec(message)?.[0];
    if (config.prebuilt) {
      const set = envVar ? `set ${envVar}` : "set the provider package's key variable";
      return new ExtractionError(
        `no API key for LLM provider ${provider}: SelfGraph cannot pass a key to a prebuilt AI SDK model; ` +
          `${set}, or pass apiKey when you create the provider`,
        { cause: exc, code: "llm_auth_failed" },
      );
    }
    return noKey(provider, PROVIDER_KEYS[provider.toLowerCase()] ?? (envVar ? [envVar] : []), exc);
  }
  if (name === "GatewayAuthenticationError" || status === 401) {
    return new ExtractionError(`LLM authentication failed for provider ${provider}: ${KEY_HINT}`, {
      cause: exc,
      code: "llm_auth_failed",
    });
  }
  if (name === "GatewayForbiddenError" || status === 403) {
    return new ExtractionError(
      `LLM access denied for provider ${provider} and model ${pyRepr(config.model)}: ${KEY_HINT}`,
      { cause: exc, code: "llm_auth_failed" },
    );
  }
  if (["AI_NoSuchModelError", "GatewayModelNotFoundError", "GatewayNotFoundError"].includes(name) || status === 404) {
    const where = config.base_url ? ` at ${maskUri(config.base_url)}` : "";
    return new ExtractionError(
      `LLM model ${pyRepr(config.model)} was not found for provider ${provider}${where}: ` +
        `check ${settingHint("llm_model")} and the provider`,
      { cause: exc, code: "llm_model_not_found" },
    );
  }
  return null;
}

/**
 * Build the error for a provider that got no API key.
 *
 * @param provider (string): the configured provider.
 * @param names (string[]): the provider's own key variables, or none when unknown.
 * @param cause (unknown): the error behind it, if any.
 * @return (ExtractionError): the llm_auth_failed error.
 */
function noKey(provider: string, names: string[], cause?: unknown): ExtractionError {
  const list = names.length > 2 ? `${names.slice(0, -1).join(", ")}, or ${names.at(-1)}` : names.join(" or ");
  const own = list ? `the provider's ${list} variable` : "the provider's own key variable";
  return new ExtractionError(`no API key for LLM provider ${provider}: pass ${KEY_SOURCES}, or set ${own}`, {
    cause,
    code: "llm_auth_failed",
  });
}

/**
 * Warn when a provider that needs a key has none passed or set in its own variables; a base_url is not checked.
 *
 * @param config (ParsedLLMConfig): the parsed LLM settings.
 * @return (void): nothing; logs the llm_auth_failed text the first call would throw.
 */
function warnMissingKey(config: ParsedLLMConfig): void {
  const names = PROVIDER_KEYS[config.provider.toLowerCase()];
  if (!names || config.api_key != null || config.base_url != null) return;
  if (!names.some((name) => process.env[name]?.trim())) log(noKey(config.provider, names).message);
}

/**
 * The AI SDK package and factory that serve a configured provider: its own package, else the OpenAI-compatible one for ollama or a base_url.
 *
 * @param config (ParsedLLMConfig): the parsed LLM settings.
 * @return (ProviderEntry): the package name and factory export.
 */
function providerEntry(config: ParsedLLMConfig): ProviderEntry {
  return usesCompatible(config) ? COMPATIBLE : PROVIDERS[config.provider.toLowerCase()]!;
}

const usesCompatible = (config: ParsedLLMConfig): boolean =>
  config.provider.toLowerCase() === "ollama" ||
  (PROVIDERS[config.provider.toLowerCase()] === undefined && config.base_url != null);

const deadlineScope = new AsyncLocalStorage<Deadline>();

class Deadline {
  private readonly controller = new AbortController();
  private timer: NodeJS.Timeout | undefined;
  private since = 0;

  /**
   * An abort signal that fires after a time, not counting the time it is paused.
   *
   * @param left (number): the milliseconds to wait.
   */
  constructor(private left: number) {
    this.resume();
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  pause(): void {
    clearTimeout(this.timer);
    this.left -= Date.now() - this.since;
  }

  resume(): void {
    this.since = Date.now();
    const reason = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    this.timer = setTimeout(() => this.controller.abort(reason), Math.min(Math.max(this.left, 0), 2 ** 31 - 1));
  }
}

/**
 * Wrap fetch to report each call's connection failure, or null on a response, so an error the AI SDK replaces (an abort during a retry delay) can still name its root cause; with LLM settings, it also starts at most requests_per_minute requests a minute and adds extra_body to each JSON body.
 *
 * @param record ((error: unknown) => void): receives the connection error of a failed call, or null.
 * @param config (ParsedLLMConfig | null): the LLM settings, or null for an embedding model.
 * @return (typeof fetch): the wrapped fetch.
 */
function recordingFetch(record: (error: unknown) => void, config: ParsedLLMConfig | null): typeof fetch {
  const gap = config?.requests_per_minute ? 60_000 / config.requests_per_minute : 0;
  const extra = config?.extra_body;
  let turn = 0;
  return async (input, init) => {
    if (gap) {
      const now = Date.now();
      const start = Math.max(now, turn);
      turn = start + gap;
      if (start > now) {
        const deadline = deadlineScope.getStore();
        deadline?.pause();
        await sleep(start - now);
        deadline?.resume();
      }
    }
    if (extra && typeof init?.body === "string") {
      init = { ...init, body: JSON.stringify({ ...JSON.parse(init.body), ...extra }) };
    }
    try {
      const response = await fetch(input, init);
      record(null);
      return response;
    } catch (error) {
      if (connectionFailure(error)) record(error);
      throw error;
    }
  };
}

/**
 * Create the AI SDK model a config names, its provider calling through a fetch that records connection failures.
 *
 * @param config (ParsedLLMConfig): the parsed LLM settings.
 * @param record ((error: unknown) => void): receives each call's connection error, or null.
 * @return (Promise<unknown>): the language model.
 */
async function resolveModel(
  config: ParsedLLMConfig,
  record: (error: unknown) => void,
  embedding = false,
): Promise<unknown> {
  const provider = config.provider.toLowerCase();
  const prefix = `${config.provider}/`;
  const modelId = config.model.startsWith(prefix) ? config.model.slice(prefix.length) : config.model;
  const settings: Record<string, unknown> = { fetch: recordingFetch(record, embedding ? null : config) };
  if (!embedding && config.extra_headers) {
    const headers = Object.entries(config.extra_headers).map(([k, v]) => [k, v.getSecretValue()]);
    settings.headers = Object.fromEntries(headers);
  }
  if (config.api_key != null) settings.apiKey = config.api_key.getSecretValue();
  else if (provider === "google" || provider === "gemini") {
    const fallback = GOOGLE_KEY_ENV.map((name) => process.env[name]).find(Boolean);
    if (fallback) settings.apiKey = fallback;
  }

  const [pkg, factoryName] = providerEntry(config);
  const baseUrl = versionedBaseUrl(provider, config.base_url);
  if (usesCompatible(config)) {
    settings.name = provider;
    settings.baseURL = baseUrl ?? OLLAMA_BASE_URL;
    settings.supportsStructuredOutputs = true;
  } else if (baseUrl != null) {
    settings.baseURL = baseUrl;
  }
  const mod = await loadOptional<Record<string, unknown>>(
    pkg,
    `the ${config.provider} provider needs 'ai' and '${pkg}'; npm install ai ${pkg}`,
    SetupError,
  );
  const factory = mod[factoryName] as Factory | undefined;
  if (typeof factory !== "function") throw new ExtractionError(`${pkg} does not export ${factoryName}`);
  const instance = factory(settings) as ((modelId: string) => unknown) & {
    chat?: (modelId: string) => unknown;
    embeddingModel?: (modelId: string) => unknown;
  };
  if (embedding) {
    if (typeof instance.embeddingModel !== "function") {
      throw new ExtractionError("the configured provider does not expose embedding models");
    }
    return instance.embeddingModel(modelId);
  }
  const model =
    provider === "openai" && config.base_url != null && typeof instance.chat === "function"
      ? instance.chat(modelId)
      : instance(modelId);
  return withoutRejectedParams(model, provider === "anthropic" ? modelId : null);
}

/**
 * The base_url the AI SDK takes: for Anthropic and Ollama, whose AI SDK paths start after /v1, the server root gets /v1 added, so one base_url reaches the same address as in Python.
 *
 * @param provider (string): the provider, in lower case.
 * @param baseUrl (string | null): the configured base_url.
 * @return (string | null): the base_url to use.
 */
function versionedBaseUrl(provider: string, baseUrl: string | null): string | null {
  if (baseUrl == null || !VERSIONED_URL_PROVIDERS.has(provider)) return baseUrl;
  let end = baseUrl.length;
  while (baseUrl[end - 1] === "/") end -= 1;
  const root = baseUrl.slice(0, end);
  return root.endsWith("/v1") ? root : `${root}/v1`;
}

type TokenUsage = { inputTokens?: number; outputTokens?: number };

type AnthropicCapabilities = { rejectsSamplingParameters: boolean };

type ModelWarning = { type: string; feature?: string };

/**
 * Report whether a provider warning is about a setting SelfGraph sends on every call or the output schema it asks for.
 *
 * @param warning (ModelWarning): the warning.
 * @return (boolean): true for such a warning.
 */
const isQuiet = ({ type, feature = "" }: ModelWarning): boolean =>
  (type === "unsupported" && QUIET_FEATURES.has(feature)) ||
  (type === "compatibility" && feature.startsWith("JSON Schema"));

/**
 * Wrap a model so that it is not sent what it rejects and warns about none of the settings SelfGraph sends on every call (temperature, maxOutputTokens, the output schema, a forced tool), which the provider drops or adjusts; an Anthropic model that takes no sampling parameters gets no temperature.
 *
 * @param model (unknown): the AI SDK language model.
 * @param anthropicId (string | null): the Anthropic model id, or null for another provider.
 * @return (Promise<unknown>): the wrapped model, or the same model when this AI SDK cannot wrap it.
 */
async function withoutRejectedParams(model: unknown, anthropicId: string | null): Promise<unknown> {
  let rejectsSamplingParameters = false;
  let wrapLanguageModel: (options: { model: unknown; middleware: object }) => unknown;
  try {
    const ai = await loadOptional<{ wrapLanguageModel?: typeof wrapLanguageModel }>("ai", "", SetupError);
    if (typeof ai.wrapLanguageModel !== "function") return model;
    wrapLanguageModel = ai.wrapLanguageModel;
    if (anthropicId !== null) {
      const internal = await loadOptional<{ getModelCapabilities?: (id: string) => AnthropicCapabilities }>(
        "@ai-sdk/anthropic/internal",
        "",
        SetupError,
      );
      rejectsSamplingParameters = internal.getModelCapabilities?.(anthropicId).rejectsSamplingParameters === true;
    }
  } catch {
    return model;
  }
  return wrapLanguageModel({
    model,
    middleware: {
      transformParams: async ({ params }: { params: Record<string, unknown> }) => {
        if (!rejectsSamplingParameters) return params;
        const { temperature: _, ...rest } = params;
        return rest;
      },
      wrapGenerate: async ({ doGenerate }: { doGenerate: () => Promise<{ warnings?: ModelWarning[] }> }) => {
        const result = await doGenerate();
        if (result.warnings === undefined) return result;
        const kept = result.warnings.filter((w) => !isQuiet(w));
        return { ...result, warnings: kept };
      },
    },
  });
}

class AISDKClient implements LLMClient {
  private connectionError: unknown = null;
  private readonly model = new Lazy(() =>
    "model" in this.source
      ? Promise.resolve(this.source.model)
      : resolveModel(this.source.config, (error) => {
          this.connectionError = error;
        }),
  );

  /** Check required packages before constructing a client. @param source (object): a config or prebuilt model. @param temperature (number): sampling temperature. @param maxRetries (number): retry limit. @param timeout (number | null): call timeout. @param concurrency (number): chunk concurrency. @param max_tokens (number | null): output token limit, or null for the default. */
  constructor(
    private readonly source: { config: ParsedLLMConfig } | { model: unknown; provider: string; modelId: string },
    private readonly temperature: number,
    private readonly maxRetries: number,
    private readonly timeout: number | null,
    readonly concurrency: number = LLM_DEFAULTS.concurrency,
    readonly max_tokens: number | null = null,
  ) {
    const packages = "config" in this.source ? ["ai", providerEntry(this.source.config)[0]] : ["ai"];
    const require = packageRequire();
    for (const name of packages) {
      try {
        require.resolve(name);
      } catch (cause) {
        if (!isMissing(cause, name)) throw cause;
        throw new SetupError(`LLM setup needs '${name}'; npm install ${packages.join(" ")}`, { cause });
      }
    }
  }

  /**
   * A copy of this client with another output token limit.
   *
   * @param limit (number): the output token limit.
   * @return (AISDKClient): the copy.
   */
  withMaxTokens(limit: number): AISDKClient {
    return new AISDKClient(this.source, this.temperature, this.maxRetries, this.timeout, this.concurrency, limit);
  }

  /**
   * The provider and model this client calls, which the extraction fingerprint records.
   *
   * @return (string): the provider/model id.
   */
  get model_id(): string {
    if (!("config" in this.source)) return `${this.source.provider}/${this.source.modelId}`;
    const { provider, model } = this.source.config;
    return model.toLowerCase().startsWith(`${provider.toLowerCase()}/`) ? model : `${provider}/${model}`;
  }

  /**
   * The configured base_url, for masking it out of a provider's error text.
   *
   * @return (string | null): the base_url, or null when none is set or the client wraps a prebuilt model.
   */
  get base_url(): string | null {
    return "config" in this.source ? (this.source.config.base_url ?? null) : null;
  }

  /**
   * The error to report for a failed call: an abort (the timeout firing, often during a retry delay, which hides the attempt's error) becomes the last connection failure, else a timeout naming its length.
   *
   * @param exc (unknown): the thrown value.
   * @return (unknown): the error to report.
   */
  private rootCause(exc: unknown): unknown {
    if ((exc as { name?: unknown } | null)?.name !== "AbortError") return exc;
    if (this.connectionError !== null) return this.connectionError;
    if (this.timeout === null) return exc;
    const timeout = new Error(`LLM call timed out after ${this.timeout}s`, { cause: exc });
    timeout.name = "TimeoutError";
    return timeout;
  }

  /**
   * Call the model and parse its reply into the requested schema, re-asking when the reply does not validate.
   *
   * @param args ({ system: string; user: string; output: z.ZodType<T> }): the system prompt, the user prompt, and the zod schema of the output.
   * @return (T): the parsed structured output.
   */
  async generate<T>(args: { system: string; user: string; output: z.ZodType<T> }): Promise<T> {
    if (typeof (args.output as { safeParse?: unknown } | null)?.safeParse !== "function") {
      throw new ValidationError("output must be a zod schema");
    }
    const ai = await loadOptional<{
      generateText: (options: Record<string, unknown>) => Promise<{ output: unknown; usage?: TokenUsage }>;
      Output: { object: (options: { schema: unknown }) => unknown };
    }>(
      "ai",
      `LLM extraction needs the 'ai' package (AI SDK 6 or newer); npm install ai${
        "config" in this.source ? ` ${providerEntry(this.source.config)[0]}` : ""
      }`,
      SetupError,
    );
    const model = await this.model.get();
    const config: ErrorContext =
      "config" in this.source
        ? { ...this.source.config, max_tokens: this.max_tokens }
        : { provider: this.source.provider, model: this.source.modelId, max_tokens: this.max_tokens, prebuilt: true };
    let tries = 0;
    for (let attempt = 0; ; attempt++) {
      const deadline = this.timeout === null ? undefined : new Deadline(this.timeout * 1000);
      try {
        const call = () =>
          ai.generateText({
            model,
            system: args.system || undefined,
            prompt: args.user,
            output: ai.Output.object({ schema: args.output }),
            temperature: sendsTemperature(config.model) ? this.temperature : undefined,
            maxOutputTokens: this.max_tokens ?? LLM_DEFAULTS.max_tokens,
            maxRetries: this.maxRetries,
            abortSignal: deadline?.signal,
          });
        const result = await (deadline ? deadlineScope.run(deadline, call) : call()).catch((exc: unknown) => {
          const usage = (exc as { usage?: TokenUsage } | null)?.usage;
          addUsage(usage?.inputTokens, usage?.outputTokens);
          throw exc;
        });
        addUsage(result.usage?.inputTokens, result.usage?.outputTokens);
        return args.output.parse(result.output);
      } catch (exc) {
        tries += callsIn(exc);
        const cause = this.rootCause(exc);
        const fatal = fatalError(cause, config);
        if (fatal === null && attempt < this.maxRetries && isOutputError(exc)) continue;
        const thrown = fatal ?? cause;
        if ((fatal !== null || cause === exc) && thrown instanceof Error) Object.assign(thrown, { llm_tries: tries });
        throw thrown;
      } finally {
        deadline?.pause();
      }
    }
  }
}

/**
 * Parse and validate the provider, model prefix, and config fields.
 *
 * @param config (LLMConfig): the provider, model, and connection settings.
 * @return (ParsedLLMConfig): the parsed settings.
 */
export function checkLlmConfig(config: LLMConfig): ParsedLLMConfig {
  const parsed = parseOrThrow(LLMConfig, config, "llm config");
  return parsed;
}

/** Parse a model shorthand. @param value (string) The shorthand. @return (LLMConfig) The model settings. */
export function modelShorthand(value: string): LLMConfig {
  const slash = value.indexOf("/");
  if (slash < 1 || slash === value.length - 1 || /\s/.test(value) || value.includes("://")) {
    throw new ValidationError("model shorthand must look like provider/model", {
      code: "invalid_setting",
      field: "model",
    });
  }
  return { provider: value.slice(0, slash), model: value };
}

export type EmbedderArg = Embedder | LLMConfig | string;

/** Build an embedder. @param model (EmbedderArg) The model or embedder. @return (Embedder) The embedder. */
export function buildEmbedder(model: EmbedderArg): Embedder {
  if (typeof model === "object" && typeof (model as Embedder)?.embed === "function") return model as Embedder;
  if (
    typeof model !== "string" &&
    (model == null || typeof model !== "object" || !("provider" in model || "model" in model))
  ) {
    throw new ValidationError(`embedder must have an embed method, got ${typeName(model)}`);
  }
  const config = checkLlmConfig(typeof model === "string" ? modelShorthand(model) : (model as LLMConfig));
  const embedding = new Lazy(() => resolveModel(config, () => undefined, true));
  return {
    model: config.model,
    async embed(texts: string[]): Promise<number[][]> {
      const { embedMany } = await loadOptional<{
        embedMany: (options: Record<string, unknown>) => Promise<{ embeddings: number[][] }>;
      }>("ai", "embeddings need the optional 'ai' package; npm install ai", ExtractionError);
      const model = await embedding.get();
      try {
        const result = await embedMany({
          model,
          values: texts,
          maxRetries: config.max_retries,
          abortSignal: config.timeout === null ? undefined : AbortSignal.timeout(config.timeout * 1000),
        });
        return result.embeddings;
      } catch (exc) {
        throw (
          fatalError(exc, config) ?? new ExtractionError(`embedding failed: ${summarizeError(exc, config.base_url)}`)
        );
      }
    },
  };
}

/**
 * Build an LLM client that routes to any provider through the matching AI SDK package.
 *
 * @param config (LLMConfig | string): the provider, model, and connection settings.
 * @return (LLMClient): the client.
 */
export function buildLlmClient(config: LLMConfig | string): LLMClient {
  const parsed = checkLlmConfig(typeof config === "string" ? modelShorthand(config) : config);
  const client = new AISDKClient(
    { config: parsed },
    parsed.temperature,
    parsed.max_retries,
    parsed.timeout,
    parsed.concurrency,
    parsed.max_tokens,
  );
  warnMissingKey(parsed);
  return client;
}

/**
 * Give a client built from LLM settings another max_tokens.
 *
 * @param client (LLMClient): the client.
 * @param limit (number | undefined): the output token limit, or undefined to keep the client's own.
 * @param field (string): the setting that asks for the limit, for the error.
 * @return (LLMClient): the client with that limit; throws ValidationError for a client object SelfGraph did not build.
 */
export function withMaxTokens(client: LLMClient, limit: number | undefined, field: string): LLMClient {
  if (limit === undefined || (client as { max_tokens?: unknown }).max_tokens === limit) return client;
  if (!(client instanceof AISDKClient)) {
    throw new ValidationError(`${field} needs a model given as provider/model or LLM settings, not a client object`, {
      code: "invalid_setting",
      field,
    });
  }
  return client.withMaxTokens(limit);
}

/**
 * Adapt a configured generation client and existing retrieval clients into one provider.
 *
 * @param llm (LLMConfig | LLMClient): the generation settings or client.
 * @param embedder (Embedder): the embedding client.
 * @param reranker (Reranker): the relevance scorer.
 * @return (Provider): the provider that delegates each capability.
 */
export function buildProvider(llm: LLMConfig | LLMClient, embedder: Embedder, reranker: Reranker): Provider {
  const client = isLlmClient(llm) ? llm : buildLlmClient(llm);
  const { base_url, concurrency } = client as LLMClient & { base_url?: string | null; concurrency?: number };
  const provider = {
    base_url,
    concurrency,
    generate: client.generate.bind(client),
    embed: embedder.embed.bind(embedder),
    rerank: reranker.score.bind(reranker),
  };
  return provider;
}

export type LLMArg = LLMConfig | LLMClient | { doGenerate(...args: never[]): unknown } | string | null | undefined;

/**
 * Normalise the llm argument: an LLMConfig, an LLMClient, or an AI SDK model object.
 *
 * @param llm (LLMArg): the llm argument.
 * @return (LLMClient | null): the client, or null.
 */
export function resolveLlm(llm: LLMArg): LLMClient | null {
  if (llm == null) return null;
  if (typeof llm === "string") return buildLlmClient(llm);
  if (typeof llm === "object" && isLlmClient(llm)) return llm;
  if (isLanguageModel(llm)) {
    const { provider, modelId } = llm as { provider?: unknown; modelId?: unknown };
    return new AISDKClient(
      { model: llm, provider: String(provider ?? "ai-sdk"), modelId: String(modelId ?? "") },
      LLM_DEFAULTS.temperature,
      LLM_DEFAULTS.max_retries,
      LLM_DEFAULTS.timeout,
    );
  }
  if (typeof llm === "object" && ("provider" in llm || "model" in llm)) return buildLlmClient(llm as LLMConfig);
  throw new ValidationError(
    "llm must be an LLMConfig ({ provider, model, api_key?, base_url?, timeout? }), an AI SDK language model, or an " +
      `LLMClient with a generate({ system, user, output }) function; got ${typeName(llm)}`,
  );
}

/** Read an llm argument as settings. @param llm (LLMArg) The argument. @return (LLMConfig | null) Its settings, or null for a client, model object or no LLM. */
export function llmConfig(llm: LLMArg): LLMConfig | null {
  if (typeof llm === "string") return modelShorthand(llm);
  if (llm == null || typeof llm !== "object" || isLlmClient(llm) || isLanguageModel(llm)) return null;
  return "provider" in llm || "model" in llm ? (llm as LLMConfig) : null;
}

/** List LLM dependencies. @param config (LLMConfig): settings. @return (string[]): packages to install. */
export function llmPackages(config: LLMConfig): string[] {
  return ["ai", providerEntry(checkLlmConfig(config))[0]];
}
