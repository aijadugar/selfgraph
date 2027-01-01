import { contradictionTier, GraphAccess, rerankTier, seedTier } from "./access.js";
import { checkCitations } from "./citations.js";
import { Code } from "./code/index.js";
import { aboutEntity, decodeDiffCursor, graphDiff, pageDiff } from "./diff.js";
import { needsLlm, StoreError, ValidationError } from "./errors.js";
import { factsDocument, obsidianVault } from "./export.js";
import { checkPrompts } from "./extraction/prompts.js";
import { canonicalEntityId } from "./ids.js";
import { Insert } from "./insert.js";
import {
  CYPHER_MAX_ROWS,
  CYPHER_TIMEOUT,
  type CypherLimits,
  checkCypherLimits,
  checkRunLimits,
  cypherRowsError,
  cypherWrites,
} from "./internal/cypherGuard.js";
import { EmbeddingCache } from "./internal/embeddingCache.js";
import { log } from "./internal/log.js";
import { cpLen, isPlainObject, pyRepr, pyStrip } from "./internal/py.js";
import { countMethods, telemetryOwners, usageReporter } from "./internal/telemetry.js";
import { epochMicros, jsonIso, now } from "./internal/time.js";
import {
  neighborsAttributes,
  pathAttributes,
  retrieveAttributes,
  searchAttributes,
  traced,
} from "./internal/tracing.js";
import { L_EVIDENCE } from "./labels.js";
import { buildEmbedder, type EmbedderArg, type LLMArg, resolveLlm } from "./llm/index.js";
import {
  checkLlmTasks,
  type LLMTasks,
  PASSES,
  resolvedPasses,
  taskCap,
  taskClient,
  taskDefault,
  taskLlm,
  taskModel,
} from "./llm/tasks.js";
import { indexLint, inspect, namespaceLint, scanEntities, scanRelations } from "./maintenance.js";
import {
  type AnswerabilityReport,
  asInput,
  type CitationEvidence,
  type CitationReport,
  type CypherResult,
  type DateTimeInput,
  type DropNamespaceResult,
  type Evidence,
  type ExportFacts,
  ExtractionInstructions,
  ExtractionPrompts,
  type Given,
  type GraphDiff,
  type JsonValue,
  type LintIssue,
  type NamespaceInfo,
  type NeighborsResult,
  type PathResult,
  QueryPlan,
  type QueryResult,
  type Readiness,
  type ReadinessCounts,
  type RetrievalResult,
  type SearchResult,
} from "./models.js";
import * as ops from "./ops.js";
import { resolvePlan } from "./plan.js";
import {
  type Embedder,
  type Extractor,
  type GraphStore,
  type Provider,
  type Reranker,
  STORE_METHODS,
} from "./protocols.js";
import { type Redact, redactor } from "./redact.js";
import { type EntityResolver, type ResolverMode, resolverFor } from "./resolution.js";
import { pageLimit } from "./resources/common.js";
import { Decisions, Entities, Maintenance, Preferences, Relations, Sources } from "./resources/index.js";
import {
  checkAnswerable,
  type FindPathOptions,
  findPath,
  listNeighbors,
  MAX_TERM_CHARS,
  MAX_TERMS,
  type NeighborsOptions,
  type RetrieveOptions,
  requireHops,
  retrieve,
  type SearchOptions,
  search,
} from "./retrieval.js";
import {
  activeNamespace,
  buildLlm,
  buildStore,
  checkSettings,
  DEFAULT_SETTINGS,
  type GraphSettings,
  keyedLlm,
  misspeltEnv,
  misspeltEnvText,
  redactSetting,
  SETTING_KEYS,
  settingsFromEnv,
} from "./runtime.js";
import {
  asSchema,
  type ContradictionMode,
  type ParsedSchema,
  requireSchemaMode,
  type Schema,
  type SchemaMode,
  type SchemaSuggestion,
  suggestFromGraph,
} from "./schema.js";
import { decodeEvidence } from "./serde.js";
import {
  checkSnapshot,
  dropRows,
  exportRows,
  restoreRows,
  type SnapshotImport,
  type SnapshotRow,
  snapshotSchema,
} from "./snapshot.js";
import {
  clamp,
  type ExtractionTier,
  type Level,
  PRESETS,
  type RerankTier,
  requireLevel,
  requireTier,
  type SeedTier,
} from "./tiers.js";
import {
  checkOptions,
  isRelativeTime,
  keysOf,
  parseTime,
  requireBool,
  requireInt,
  requireJsonMapping,
  requireList,
  requireNamespace,
  typeName,
} from "./validate.js";

export interface CheckAnswerableOptions {
  terms?: readonly string[] | null | undefined;
  as_of?: DateTimeInput | null | undefined;
  known_at?: DateTimeInput | null | undefined;
  depth?: number | undefined;
}

const LEXICAL_NOTE = "the check is lexical; embedding seeds may still find what the missing terms ask about";
export interface DiffOptions {
  entity?: string | null | undefined;
  cursor?: string | null | undefined;
  limit?: number | null | undefined;
}

const DIFF_KEYS = keysOf<DiffOptions>({ entity: true, cursor: true, limit: true });
const ANSWERABLE_KEYS = keysOf<CheckAnswerableOptions>({ terms: true, as_of: true, known_at: true, depth: true });

export interface SuggestSchemaOptions {
  extend?: boolean | undefined;
  min_count?: number | undefined;
  counts?: false | undefined;
}

export type SuggestSchemaCountsOptions = Omit<SuggestSchemaOptions, "counts"> & { counts: true };

const SUGGEST_KEYS = keysOf<SuggestSchemaOptions>({ extend: true, min_count: true, counts: true });

export interface DropNamespaceOptions {
  dry_run?: boolean | undefined;
  confirm?: string | null | undefined;
}

const DROP_KEYS = keysOf<DropNamespaceOptions>({ dry_run: true, confirm: true });

export interface ExportSnapshotOptions {
  /** Export from any store without waiting for or holding writers, so a write during the export can leave an old row beside a new one. */
  allow_inconsistent?: boolean | undefined;
}

export interface ImportSnapshotOptions {
  replace?: boolean | undefined;
}

export interface SelfGraphOptions {
  telemetry?: boolean | null | undefined;
  telemetry_url?: string | null | undefined;
  llm?: LLMArg | undefined;
  llm_tasks?: LLMTasks | null | undefined;
  instructions?: ExtractionInstructions | null | undefined;
  prompts?: ExtractionPrompts | null | undefined;
  extractor?: Extractor | null | undefined;
  namespace?: string | undefined;
  schema?: Schema | ParsedSchema | null | undefined;
  schema_mode?: SchemaMode | undefined;
  resolver?: EntityResolver | ResolverMode | null | undefined;
  contradiction?: ContradictionMode | null | undefined;
  level?: Level | undefined;
  max_tier?: Level | undefined;
  extraction?: ExtractionTier | null | undefined;
  seeds?: SeedTier | null | undefined;
  embedder?: EmbedderArg | null | undefined;
  rerank?: RerankTier | null | undefined;
  reranker?: Reranker | null | undefined;
  provider?: Provider | null | undefined;
  cypher_timeout?: number | undefined;
  cypher_max_rows?: number | undefined;
  /** Mask private blocks and secrets in inserted text and evidence quotes before they are stored or sent to the LLM: true for the shared patterns (the default), false for none, or extra regular expressions. */
  redact?: Redact | undefined;
}

const OPTION_KEYS = keysOf<SelfGraphOptions>({
  telemetry: true,
  telemetry_url: true,
  llm: true,
  llm_tasks: true,
  instructions: true,
  prompts: true,
  extractor: true,
  namespace: true,
  schema: true,
  schema_mode: true,
  resolver: true,
  contradiction: true,
  level: true,
  max_tier: true,
  extraction: true,
  seeds: true,
  embedder: true,
  rerank: true,
  reranker: true,
  provider: true,
  cypher_timeout: true,
  cypher_max_rows: true,
  redact: true,
});
const CYPHER_KEYS = keysOf<CypherLimits>({ timeout: true, max_rows: true });

/** An AbortSignal that stops a read: the read rejects with the signal's reason once it fires. */
interface Abortable {
  signal?: AbortSignal | undefined;
}

/**
 * Run a read with the options left after its signal, rejecting with the signal's reason as soon as the signal fires.
 *
 * @param options (T & Abortable): the read's options, which may hold a signal.
 * @param run ((options: T) => Promise<R>): the read, given the other options.
 * @return (R): the read's result.
 */
async function abortable<T, R>(options: T & Abortable, run: (options: T) => Promise<R>): Promise<R> {
  if (!isPlainObject(options) || !("signal" in options)) return run(options);
  const { signal, ...rest } = options;
  if (signal === undefined) return run(rest as T);
  if (!(signal instanceof AbortSignal)) {
    throw new ValidationError(`signal must be an AbortSignal, got ${typeName(signal)}`, { field: "signal" });
  }
  signal.throwIfAborted();
  const work = run(rest as T);
  let stop = () => {};
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", stop);
    work.catch(() => undefined);
  }
}

const asyncDispose: typeof Symbol.asyncDispose =
  (Symbol as { asyncDispose?: typeof Symbol.asyncDispose }).asyncDispose ??
  (Symbol.for("Symbol.asyncDispose") as typeof Symbol.asyncDispose);

/**
 * Build and query a knowledge graph in one namespace.
 *
 * Supply a store to choose where the graph lives. Insert structured facts or
 * extract facts from text with `insert`. Use `entities` and `relations` for
 * direct lookups, or `retrieve` for context assembled around a question.
 * Call `close` when finished with the graph.
 */
export class SelfGraph {
  readonly store: GraphStore;
  readonly namespace: string;
  readonly entities: Entities;
  readonly relations: Relations;
  readonly preferences: Preferences;
  readonly decisions: Decisions;
  readonly sources: Sources;
  readonly maintenance: Maintenance;
  readonly insert: Insert;
  readonly content: Insert;
  readonly code: Code;
  private readonly graph: GraphAccess;
  private readonly level: Level;
  private readonly extraction: string | null;
  private readonly resolution: string;
  private readonly cypherLimits: readonly [number, number];

  /**
   * A knowledge graph over any GraphStore, initialized lazily on first use.
   *
   * @param store (GraphStore): the graph store.
   * @param options (SelfGraphOptions): the LLM, extraction instructions and prompts, a custom extractor, the namespace, an optional schema, the schema mode, the level that sets every capability's default tier, the max_tier cost cap, per-capability overrides (resolver, contradiction, extraction, seeds, rerank), an embedder for embedding seeds and reranking, and a reranker object that scores context records.
   */
  constructor(store: GraphStore, options: SelfGraphOptions = {}) {
    checkOptions("SelfGraph", options, OPTION_KEYS);
    const namespace = options.namespace ?? DEFAULT_SETTINGS.namespace;
    requireNamespace(namespace);
    const schemaMode = options.schema_mode ?? "warn";
    requireSchemaMode(schemaMode);
    const level = options.level ?? "balanced";
    const maxTier = options.max_tier ?? "max";
    requireLevel("level", level);
    requireLevel("max_tier", maxTier);
    const cypherLimits = [
      options.cypher_timeout ?? CYPHER_TIMEOUT,
      options.cypher_max_rows ?? CYPHER_MAX_ROWS,
    ] as const;
    checkRunLimits(...cypherLimits, "cypher_");
    if (store == null) {
      throw new ValidationError("SelfGraph needs a store; use SelfGraph.fromEnv() to open the project's local graph", {
        field: "store",
      });
    }
    const missing = STORE_METHODS.find((name) => typeof (store as Partial<GraphStore> | null)?.[name] !== "function");
    if (missing !== undefined) {
      throw new ValidationError(`store must have a ${missing} method, got ${typeName(store)}`, { field: "store" });
    }
    const redact = redactor(options.redact ?? true);
    const provider = options.provider ?? null;
    if (
      provider !== null &&
      ![provider.generate, provider.embed, provider.rerank].every((method) => typeof method === "function")
    ) {
      throw new ValidationError("provider must have generate, embed, and rerank methods", { field: "provider" });
    }
    const tasks = checkLlmTasks(options.llm_tasks);
    const llm = resolveLlm(options.llm ?? provider);
    if (level === "max" && maxTier === "max" && llm === null && !Object.keys(tasks).length)
      throw needsLlm("level 'max'");
    const embedderArg = options.embedder ?? provider;
    const sharedEmbedder = embedderArg != null && maxTier === "max" ? buildEmbedder(embedderArg) : null;
    const embedder = taskModel(tasks.seeds, maxTier, buildEmbedder, sharedEmbedder);
    const rerankEmbedder = taskModel(tasks.rerank, maxTier, buildEmbedder, sharedEmbedder);
    const judgeLlm = taskClient(
      tasks,
      "contradiction",
      taskModel(tasks.contradiction, maxTier, (model) => taskLlm(model, options.llm), llm),
      llm,
    );
    const resolverLlm = taskClient(
      tasks,
      "resolution",
      taskModel(tasks.resolution, maxTier, (model) => taskLlm(model, options.llm), llm),
      llm,
    );
    const reranker = options.reranker ?? null;
    if (reranker !== null && typeof (reranker as { score?: unknown }).score !== "function") {
      throw new ValidationError(`reranker must have a score method, got ${typeName(reranker)}`);
    }
    const preset = PRESETS[level];
    const extractor = options.extractor ?? null;
    let extraction: string | null = options.extraction ?? null;
    if (extraction !== null) requireTier("extraction", extraction);
    else if (extractor === null) {
      extraction = llm !== null || PASSES.some((name) => tasks[name]?.enabled === true) ? "llm" : preset.extraction;
    }
    if (extraction !== null) extraction = clamp("extraction", extraction, maxTier);
    const models = extraction === "llm" && extractor === null ? resolvedPasses(tasks, llm, options.llm) : undefined;
    if (extraction === "llm" && extractor !== null && llm === null && !Object.keys(tasks).length) {
      throw needsLlm("extraction 'llm'");
    }

    const seedsDefault = embedder === null && preset.seeds === "embeddings" ? "synonyms" : preset.seeds;
    const rerankDefault = rerankEmbedder === null && preset.rerank === "embeddings" ? "lexical" : preset.rerank;
    const seeding = seedTier(
      options.seeds ?? taskDefault(tasks, "seeds", seedsDefault),
      embedder,
      taskCap(tasks.seeds, maxTier),
    );
    const rerank =
      options.rerank == null &&
      (reranker !== null ||
        (provider !== null && rerankEmbedder !== null && taskDefault(tasks, "rerank", preset.rerank) === "embeddings"))
        ? "custom"
        : rerankTier(
            options.rerank ?? taskDefault(tasks, "rerank", rerankDefault),
            rerankEmbedder,
            taskCap(tasks.rerank, maxTier),
          );
    const [resolution, resolver] = resolverFor(
      options.resolver ?? (taskDefault(tasks, "resolution", preset.resolution) as ResolverMode),
      resolverLlm,
      taskCap(tasks.resolution, maxTier),
    );
    const contradiction = contradictionTier(
      options.contradiction ?? taskDefault(tasks, "contradiction", preset.contradiction),
      judgeLlm,
      taskCap(tasks.contradiction, maxTier),
    );
    this.extraction = extractor !== null ? null : extraction === "spacy" ? "regex" : extraction;
    const instructions = asInput(ExtractionInstructions, options.instructions, "instructions");
    const prompts = asInput(ExtractionPrompts, options.prompts, "prompts");
    checkPrompts(prompts);
    this.level = level;
    this.cypherLimits = cypherLimits;
    this.resolution = resolution;
    this.store = store;
    this.namespace = namespace;
    const schema = asSchema(options.schema);
    this.graph = new GraphAccess(store, namespace, schema, schemaMode, contradiction, {
      llm: judgeLlm,
      llm_tasks: tasks,
      max_tier: maxTier,
      seeds: seeding,
      strategy: preset.traversal,
      embedder,
      rerank_embedder: rerankEmbedder,
      embeddings: new EmbeddingCache(),
      rerank,
      reranker: reranker ?? (provider === null ? null : { score: provider.rerank.bind(provider) }),
    });
    this.graph.telemetry = usageReporter(options.telemetry, options.telemetry_url);
    telemetryOwners.set(this, this.graph);
    this.entities = new Entities(this.graph);
    this.relations = new Relations(this.graph, redact);
    this.preferences = new Preferences(this.graph);
    this.decisions = new Decisions(this.graph);
    this.sources = new Sources(this.graph, redact);
    this.maintenance = new Maintenance(this.graph);
    this.insert = new Insert(this.graph, {
      llm,
      passes: models,
      llm_passes: () => resolvedPasses(tasks, llm, options.llm),
      resolver_llm: resolverLlm,
      resolver,
      resolver_tier: resolution,
      extraction: this.extraction,
      instructions,
      prompts,
      extractor,
      redact,
      stored: (names) => this.storedNames(names),
    });
    this.content = this.insert;
    this.code = new Code(this.graph, this.insert, redact);
  }

  /**
   * The graph-level schema: the one passed, else the namespace's stored schema once the graph has touched the store.
   *
   * @return (ParsedSchema | null): the schema, or null when none is set.
   */
  get schema(): ParsedSchema | null {
    return this.graph.schema;
  }

  /**
   * The level and the tier each capability runs at by default, after the max_tier cap.
   *
   * @return (Record<string, string>): the level, the cap, and each capability's default tier.
   */
  get tiers(): Record<string, string> {
    return {
      level: this.level,
      max_tier: this.graph.tiers.max_tier,
      extraction: this.extraction ?? "custom",
      resolution: this.resolution,
      contradiction: this.graph.contradiction,
      seeds: this.graph.tiers.seeds === "synonyms" && this.graph.schema === null ? "bm25" : this.graph.tiers.seeds,
      traversal: this.graph.tiers.strategy,
      rerank: this.graph.tiers.rerank,
    };
  }

  /**
   * Build a graph from SELFGRAPH_* environment variables.
   *
   * @param overrides (Given<GraphSettings>): settings that take precedence over the environment.
   * @return (SelfGraph): the constructed graph.
   */
  static fromEnv(overrides: Given<GraphSettings> = {}): SelfGraph {
    const settings = settingsFromEnv(overrides);
    for (const [name, meant] of misspeltEnv(settings.llm_api_key_env, process.env, settings.auth_env ?? null))
      log(misspeltEnvText(name, meant));
    return buildGraph(settings);
  }

  /**
   * Build a graph from store and LLM settings without importing a store class.
   *
   * @param settings (Given<GraphSettings>): store, uri, auth, database, namespace, llm_*, schema, and schema_mode settings.
   * @return (SelfGraph): the constructed graph.
   */
  static connect(settings: Given<GraphSettings> = {}): SelfGraph {
    checkOptions("connect", settings, SETTING_KEYS);
    return buildGraph(settingsFromEnv(settings, {}));
  }

  /**
   * Keep the names a stored entity has as its name or an alias, folded the way a Thing merges into it.
   *
   * @param names (string[]): the names to look up.
   * @return (Promise<string[]>): the names some stored entity matches.
   */
  private async storedNames(names: string[]): Promise<string[]> {
    const found: string[] = [];
    for (const name of names) {
      try {
        if ((await this.entities.find(name, { limit: 1 })).some((m) => m.score === 1)) found.push(name);
      } catch (error) {
        if (!(error instanceof ValidationError)) throw error;
      }
    }
    return found;
  }

  /**
   * Create the store's id constraints and indexes; safe to call more than once.
   */
  async initialize(): Promise<void> {
    await this.graph.initialize();
  }

  /**
   * Wait for running reads and writes, then close the store unless another open SelfGraph uses it; later calls fail with StoreError.
   *
   * A call that starts while a shutdown is already running waits for that shutdown and receives its error if the
   * shutdown fails; a call from inside the shutdown, from a write that shutdown still waits for, or after the
   * shutdown finished returns at once.
   */
  async close(): Promise<void> {
    await this.graph.close();
  }

  async [asyncDispose](): Promise<void> {
    await this.close();
  }

  /**
   * Run one raw Cypher statement subject to size, nesting, time, and row limits, without restricting writes or namespaces; a query that runs past timeout or returns more than max_rows rows throws StoreError with code cypher_run_limit. A query that writes stores a new write token for this graph's namespace, so other graphs on the store drop what they cached.
   *
   * @param query (string): the Cypher statement.
   * @param params (Record<string, JsonValue> | null): the query parameters.
   * @param options (CypherLimits & Abortable): timeout, the seconds the query may run, and max_rows, the most rows it may return; each defaults to the graph's cypher_timeout or cypher_max_rows; signal, an AbortSignal that rejects the call with its reason when it fires.
   * @return (CypherResult): the rows and counters.
   */
  async runCypher(
    query: string,
    params?: Record<string, JsonValue> | null,
    options: CypherLimits & Abortable = {},
  ): Promise<CypherResult> {
    return abortable(options, (limits) => this.graph.tracked(() => this.cypher(query, params, limits), true));
  }

  /**
   * Run one raw Cypher statement for runCypher, once its signal is split off.
   *
   * @param query (string): the Cypher statement.
   * @param params (Record<string, JsonValue> | null | undefined): the query parameters.
   * @param options (CypherLimits): timeout and max_rows.
   * @return (CypherResult): the rows and counters.
   */
  private async cypher(
    query: string,
    params: Record<string, JsonValue> | null | undefined,
    options: CypherLimits,
  ): Promise<CypherResult> {
    if (typeof query !== "string") throw new ValidationError(`query must be a string, got ${typeName(query)}`);
    checkCypherLimits(query);
    if (!pyStrip(query)) throw new ValidationError("query cannot be empty");
    requireJsonMapping("params", params, false);
    checkOptions("run_cypher", options, CYPHER_KEYS);
    const timeout = options.timeout ?? this.cypherLimits[0];
    const max_rows = options.max_rows ?? this.cypherLimits[1];
    checkRunLimits(timeout, max_rows);
    let result: CypherResult;
    let writes = cypherWrites(query);
    try {
      result = await this.graph.read((store) => {
        const run = () => store.runCypher(query, params, { timeout, max_rows });
        return writes && store.lockRefreshesReads === false ? (store as GraphStore).transaction(run) : run();
      });
      writes ||= Object.keys(result.counters).length > 0;
    } finally {
      this.graph.seedIndex.clear();
      this.graph.answerIndex.clear();
      this.graph.relationTypes.clear();
      this.graph.schedule.clear();
      if (writes) await this.graph.write(async () => undefined);
    }
    if (result.rows.length > max_rows) throw cypherRowsError(max_rows);
    return result;
  }

  /**
   * Read rows with a typed plan instead of a Cypher string, on this graph's namespace only. The plan names one node, or one relation between two nodes, and the fields to filter, return, and sort on. The same plan runs on every store but Postgres, and cannot write. A relation is read in its current version.
   *
   * @param plan (QueryPlan): nodes, relations, where, select, order_by, and limit (1 to 1000).
   * @return (QueryResult): the rows, keyed by the selected fields, with the query and parameters the store ran.
   */
  async query(plan: QueryPlan): Promise<QueryResult> {
    const given = asInput(QueryPlan, plan, "query plan");
    if (given === null) throw new ValidationError("query plan cannot be null", { field: "plan" });
    return this.graph.read(async (store, ns) => {
      const wanted = resolvePlan(given, this.graph.schema);
      if (!store.readPlan) {
        throw new StoreError(`${store.constructor.name} cannot run a query plan`, { code: "unsupported_read" });
      }
      const [query, params, rows] = await store.readPlan(ns, wanted);
      const columns = [...new Set(given.select)];
      return {
        columns,
        rows: rows.map((row) => Object.fromEntries(columns.map((name, i) => [name, row[`c${i}`]!]))),
        query,
        params,
      };
    });
  }

  /**
   * List the history stored in the known-time window (since, until], defaulting until to now.
   *
   * @param since (DateTimeInput): exclusive lower bound, with no offset read as UTC.
   * @param until (DateTimeInput | DiffOptions | null): inclusive upper bound, or now; the options may come here instead.
   * @param options (DiffOptions): entity, to keep only the changes that involve this entity id; limit, the most changes in one page (1 to 1000) in timeline order; cursor, the next_cursor of a previous page of the same window and entity, whose until applies when until is null, and whose since and until replace a relative since or until so every page keeps one window.
   * @return (GraphDiff): entities created; relations added, revised, retired, certified, and uncertified; preferences added, revised, and retired; decisions created and updated; merges and unmerges; source versions added; entities and relations deleted; next_cursor when a later page holds more.
   */
  async diff(
    since: DateTimeInput,
    until?: DateTimeInput | DiffOptions | null,
    options: DiffOptions = {},
  ): Promise<GraphDiff> {
    if (isPlainObject(until)) [until, options] = [null, { ...until, ...options }];
    checkOptions("diff", options, DIFF_KEYS);
    const at = now();
    const start = parseTime(since, "since", at);
    const given = options.cursor != null && isRelativeTime(until) ? null : parseTime(until, "until", at);
    if (start === null) throw new ValidationError("since is required");
    const eid = options.entity == null ? null : canonicalEntityId(options.entity);
    const size = options.limit == null ? null : pageLimit({ limit: options.limit });
    const cursor = decodeDiffCursor(options.cursor, isRelativeTime(since) ? null : start, given, eid);
    const from = cursor?.since ?? start;
    const end = cursor?.until ?? given ?? at;
    if (epochMicros(end) < epochMicros(from) && until == null && cursor === null) {
      throw new ValidationError(`since ${jsonIso(from)} is in the future; pass a time before now`, { field: "since" });
    }
    if (epochMicros(end) < epochMicros(from)) throw new ValidationError("until must be at or after since");
    const result = await this.graph.read((runner, ns) => graphDiff(runner, ns, from, end));
    if (eid !== null) aboutEntity(result, eid);
    return size === null && cursor === null ? result : pageDiff(result, eid, cursor?.after ?? null, size);
  }

  /**
   * Retrieve graph context for a query via keyword seeds, or from given entities, and bounded traversal.
   * See also search for ranked hits without context, and neighbors for a filtered walk from one entity.
   *
   * @param query - Supply exactly one of query and `options.entity_ids`. Pass null for query when using ids.
   * @param options - Traversal, time filters, ranking, context budget, `context_format`, a named or caller-supplied renderer, and `signal`, an AbortSignal that rejects the call with its reason when it fires.
   * @returns Ranked seeds, the collected subgraph, assembled context, and hubs reached.
   */
  async retrieve(query: string | null = null, options: RetrieveOptions & Abortable = {}): Promise<RetrievalResult> {
    return traced(
      "selfgraph.retrieve",
      { "selfgraph.namespace": this.graph.namespace },
      () => abortable(options ?? {}, (rest) => this.graph.tracked(() => retrieve(this.graph, query, rest), true)),
      retrieveAttributes,
    );
  }

  /**
   * Check an answer's [n] citations against numbered retrieve evidence, without an LLM.
   *
   * @param answer - The answer, citing context records as [n], [n, m], [n-m], [^n], or 【n】.
   * @param evidence - A numbered retrieval result, its JSON, or a list of numbered evidence records.
   * @returns Unknown numbers, uncited sentences, unsupported cited sentences, and whether the checks passed.
   */
  async checkCitations(answer: string, evidence: CitationEvidence): Promise<CitationReport> {
    return checkCitations(answer, evidence);
  }

  /**
   * Judge, without an LLM, whether the graph holds what a question asks about, before answering from it.
   * See also search for ranked relevance; this checks term coverage and connectivity rather than ranking hits.
   *
   * Each term of the question (or each given term) is matched against entity names and aliases, then entity types, definitions, relation types, and property and preference keys, then the quotable source passages, then the string property values of entities; a schema term covers a word only when the graph holds something of it, and once a term matches an entity only a passage that names a matched entity covers a term. Entities that different terms match, or whose values hold them, must connect within depth hops, and not only through a hub, and the terms passages cover must share one passage. The verdict is answerable, partial (some terms missing), uncertain (all covered but not connected, only through a hub, or over passages that share none), or not_answerable (no term covered by the graph or a passage). With embedding seeds, a report with missing terms carries a note that the check is lexical.
   *
   * @param question (string): the question.
   * @param options (CheckAnswerableOptions): terms, the phrases to check (else each run of question words that spells a stored name, and every other content word); as_of, judge the graph as it stood then (no offset means UTC); known_at, judge only what the graph held at that time (alone, it also sets as_of); depth, the most hops between matched entities (default 3).
   * @return (AnswerabilityReport): the verdict, each term's coverage, the missing terms, the hops between joined terms, the hub-only pairs, the matched stored values, what is missing and why with a close stored name, and the terms several entities match.
   */
  async checkAnswerable(question: string, options: CheckAnswerableOptions = {}): Promise<AnswerabilityReport> {
    checkOptions("check_answerable", options, ANSWERABLE_KEYS);
    if (typeof question !== "string" || !pyStrip(question)) {
      throw new ValidationError("question must be a non-empty string");
    }
    let terms: string[] | null = null;
    if (options.terms != null) {
      requireList("terms", options.terms);
      if (!options.terms.length || !options.terms.every((t) => typeof t === "string" && pyStrip(t))) {
        throw new ValidationError("terms must be a non-empty list of non-empty strings");
      }
      terms = [...new Set(options.terms.map((t) => pyStrip(t)))];
      if (terms.length > MAX_TERMS) {
        throw new ValidationError(`terms must name at most ${MAX_TERMS} phrases, got ${terms.length}`, {
          field: "terms",
        });
      }
      const long = terms.find((t) => cpLen(t) > MAX_TERM_CHARS);
      if (long !== undefined) {
        throw new ValidationError(
          `a term is too long (${cpLen(long)} characters); keep terms at most ${MAX_TERM_CHARS} characters`,
          { field: "terms" },
        );
      }
    }
    const depth = options.depth ?? 3;
    requireHops("depth", depth);
    const asOf = ops.parseAsOf(options.as_of, options.known_at);
    const report = await this.graph.read(async (store, ns) =>
      checkAnswerable(
        this.graph,
        store,
        ns,
        question,
        terms,
        await ops.readAtHeld(store, ns, asOf, this.graph.heldSchedule()),
        depth,
      ),
    );
    if (report.missing.length && this.graph.tiers.seeds === "embeddings") report.note = LEXICAL_NOTE;
    return report;
  }

  /**
   * Rank the entities and source passages that match a query, without walking the graph or building context.
   * Decisions, preferences, and relations are not hits; retrieve returns them.
   * See also entities.find for identity lookup, retrieve for context, and checkAnswerable for coverage rather than ranked relevance.
   *
   * @param query (string): the query.
   * @param options (SearchOptions): types (keep only these entity types; a schema alias matches its type, and a type its subtypes), kinds ("entity", "passage", or both by default), k (the most hits, 20 by default), seeds and rerank (the graph's tiers when null), and as_of, known_at, valid_from, valid_to, and valid_mode, read as retrieve reads them; signal, an AbortSignal that rejects the call with its reason when it fires.
   * @return (SearchResult): the hits as {kind, id, score, matched, entity, passage}, with via on a passage raised by a linked name, best first, ties by id, and the tiers that ran.
   */
  async search(query: string, options: SearchOptions & Abortable = {}): Promise<SearchResult> {
    return traced(
      "selfgraph.search",
      { "selfgraph.namespace": this.graph.namespace },
      () => abortable(options ?? {}, (rest) => this.graph.tracked(() => search(this.graph, query, rest), true)),
      searchAttributes,
    );
  }

  /**
   * List the entities within depth hops of one entity, nearest first, with the relations walked to them.
   * The types filter takes relation names like FILED, even when the entity it reaches is a Filing.
   * See also retrieve(null, { entity_ids }) for budgeted context; this walks from a known entity with direction and relation filters.
   *
   * @param entityId (string): the entity to start from.
   * @param options (NeighborsOptions): depth (1 to 4, default 1), direction ("out" for what it points at, "in" for what points at it, or "both", the default), types (follow only relations of these types; with a schema, an alias matches its type), limit (the most entities to return, nearest first, then by id; default 100), as_of (walk the relations valid then, as retrieve does), known_at (walk only what the graph held at that time; alone, it also sets as_of), valid_from, valid_to, and valid_mode (walk the relations valid over a range of event time, as retrieve does), and at_commit (walk the code graph as of a git commit, as retrieve reads it).
   * @return (NeighborsResult): the start, each entity reached with its distance, the relations walked, and whether limit cut the list; throws NotFoundError when the entity does not exist.
   */
  async neighbors(entityId: string, options: NeighborsOptions = {}): Promise<NeighborsResult> {
    const run = () => this.graph.tracked(() => listNeighbors(this.graph, entityId, options ?? {}), true);
    return traced("selfgraph.neighbors", { "selfgraph.namespace": this.graph.namespace }, run, neighborsAttributes);
  }

  /**
   * Find one shortest path between two entities; among equal paths, the lowest ids at each step win.
   *
   * @param fromId (string): the entity the path starts at.
   * @param toId (string): the entity it ends at.
   * @param options (FindPathOptions): max_depth (1 to 4, default 4), direction ("both", the default, walks relations either way, "out" only the way they point, "in" only against), types (follow only relations of these types), as_of, and known_at.
   * @return (PathResult): the ends, found, and the steps, each a relation, the way it was walked, and the entity it reaches; found is false with no steps when no path fits. Throws NotFoundError when an end does not exist.
   */
  async findPath(fromId: string, toId: string, options: FindPathOptions = {}): Promise<PathResult> {
    return traced(
      "selfgraph.find_path",
      { "selfgraph.namespace": this.graph.namespace },
      () => this.graph.tracked(() => findPath(this.graph, fromId, toId, options), true),
      pathAttributes,
    );
  }

  /**
   * Report whether the graph can answer: the store is reachable and the namespace holds entities, with counts and lint (orphan entities, relations without evidence, decisions with a retired step, off-schema types, unresolved placeholders, display columns a Postgres store finds names in without a pg_trgm index, and for an empty namespace the namespaces holding data whose names differ from it only by case or separators).
   *
   * An unreachable store is reported, not thrown. This reads every item in the namespace and writes nothing. A store that refuses to read every item (unsupported_read) is reported ready and reachable, with no counts and only the index lint.
   *
   * @return (Readiness): ready, reachable, any connection error, the graph's tiers, the counts, and the lint issues.
   */
  async readiness(): Promise<Readiness> {
    const base = { store: this.store.constructor.name, namespace: this.namespace };
    let hasSchema = this.schema !== null;
    let counts: ReadinessCounts;
    let lint: LintIssue[];
    let indexes: LintIssue[] = [];
    let similar: LintIssue[] = [];
    try {
      [counts, lint] = await this.graph.read(async (store, ns) => {
        hasSchema = this.schema !== null;
        indexes = await indexLint(store);
        const inspected = await inspect(store, ns, this.schema);
        if (!inspected[0].entities) similar = await namespaceLint(store, ns);
        return inspected;
      });
    } catch (exc) {
      if (!(exc instanceof StoreError)) throw exc;
      const scans = exc.code === "unsupported_read";
      return {
        ready: scans,
        ...base,
        reachable: scans,
        error: exc.message,
        error_code: exc.code,
        has_schema: hasSchema,
        tiers: this.tiers,
        counts: null,
        lint: indexes,
      };
    }
    return {
      ready: counts.entities > 0,
      ...base,
      reachable: true,
      error: null,
      error_code: null,
      has_schema: hasSchema,
      tiers: this.tiers,
      counts,
      lint: [...lint, ...indexes, ...similar],
    };
  }

  /**
   * Suggest a schema from what the namespace stores, reading every entity and current relation a page at a time.
   *
   * Each entity type gets its property names, each typed integer, float, boolean, datetime, string, or json as its values need, and required when every entity of the type holds it. Each relation type gets the from and to types seen. Placeholders are left out. Nothing is written.
   *
   * @param options (SuggestSchemaOptions | SuggestSchemaCountsOptions): extend returns only what the graph schema does not declare yet (new types, relation types, endpoint types, and properties) and needs a graph schema; min_count, at least 1, is the fewest entities, relations, or values a type or property needs; counts also counts the stored items behind each type, property, and endpoint type suggested.
   * @return (ParsedSchema | SchemaSuggestion): the suggested schema, every list in name order; with counts, that schema as draft beside its counts.
   */
  async suggestSchema(options: SuggestSchemaCountsOptions): Promise<SchemaSuggestion>;
  async suggestSchema(options?: SuggestSchemaOptions): Promise<ParsedSchema>;
  async suggestSchema(
    options: SuggestSchemaOptions | SuggestSchemaCountsOptions,
  ): Promise<ParsedSchema | SchemaSuggestion>;
  async suggestSchema(
    options: SuggestSchemaOptions | SuggestSchemaCountsOptions = {},
  ): Promise<ParsedSchema | SchemaSuggestion> {
    return this.graph.tracked(() => this.readSuggestions(options), true);
  }

  /**
   * The body of suggestSchema, which close waits for as a whole.
   *
   * @param options (SuggestSchemaOptions | SuggestSchemaCountsOptions): as for suggestSchema.
   * @return (ParsedSchema | SchemaSuggestion): as for suggestSchema.
   */
  private async readSuggestions(
    options: SuggestSchemaOptions | SuggestSchemaCountsOptions,
  ): Promise<ParsedSchema | SchemaSuggestion> {
    checkOptions("suggest_schema", options, SUGGEST_KEYS);
    const extend = options.extend ?? false;
    const minCount = options.min_count ?? 1;
    const counts = options.counts === undefined ? false : options.counts;
    requireBool("extend", extend);
    requireBool("counts", counts);
    requireInt("min_count", minCount);
    if (minCount < 1) throw new ValidationError(`min_count must be >= 1, got ${minCount}`, { field: "min_count" });
    await this.graph.ensureReady();
    if (extend && this.schema === null) {
      throw new ValidationError("extend needs a graph schema to compare against", { code: "schema_required" });
    }
    const found = await this.graph.read(async (store, ns) =>
      suggestFromGraph(
        await scanEntities(store, ns),
        await scanRelations(store, ns, await ops.readAtHeld(store, ns, null, this.graph.heldSchedule())),
        this.schema,
        extend,
        minCount,
      ),
    );
    return counts ? found : found.draft;
  }

  /**
   * List every namespace in the store that holds entities, sources, or decisions, not only this graph's.
   *
   * Each one carries its counts of entities, current relations and preferences, their retired versions, decisions, sources, and passages, read with a few count queries rather than a read of every item. A namespace with nothing stored is not listed.
   *
   * @return (NamespaceInfo[]): the namespaces in name order.
   */
  async namespaces(): Promise<NamespaceInfo[]> {
    return this.graph.read((store) => ops.listNamespaces(store));
  }

  /**
   * Export the namespace's current state as facts that insert.facts reads back, each list ordered by id.
   *
   * Entities come with aliases, external ids, and properties; current relations with properties, evidence, and certifications; then current preferences, and decisions with their steps. Ids are kept, and retired versions and source history are left out, so inserting the export into an empty namespace and exporting again gives the same JSON.
   *
   * @return (ExportFacts): the facts, as JSON-ready data.
   */
  async exportFacts(): Promise<ExportFacts> {
    const exportedAt = now();
    return this.graph.read(async (store, ns) => {
      const evidence = new Map<string, Evidence[]>();
      for (const row of await ops.scan(ops.nodeListing(store, ns, L_EVIDENCE, {}))) {
        if (ops.isHand(row)) continue;
        const records = evidence.get(row.target_id as string) ?? [];
        records.push(decodeEvidence(row));
        evidence.set(row.target_id as string, records);
      }
      return factsDocument(
        await scanEntities(store, ns),
        await scanRelations(store, ns),
        evidence,
        await ops.scan((skip, limit) => ops.listPreferences(store, ns, { skip, limit })),
        await ops.scan((skip, limit) => ops.listTraces(store, ns, { skip, limit })),
        exportedAt,
      );
    });
  }

  /**
   * Export every stored row of the namespace, for a backup that importSnapshot restores in full.
   *
   * Unlike exportFacts, the snapshot keeps retired relation versions, sources with their versions and passages, evidence, merge records, profiles, and decisions, each with its stored timestamps, so a restored graph answers as_of, known_at, and passage search as the original did. Every row comes from one committed state: SQLite reads in one transaction, and Kuzu, LadybugDB, HydraDB, and FalkorDB keep SelfGraph's writers waiting until the rows are read. Any other store throws StoreError with code inconsistent_snapshot before it reads.
   *
   * @param options (ExportSnapshotOptions): allow_inconsistent exports from any store without waiting or holding writers, so a write during the export can leave an old row beside a new one.
   * @return (SnapshotRow[]): the header row, node and edge rows, then the end row with their counts.
   */
  async exportSnapshot(options: ExportSnapshotOptions = {}): Promise<SnapshotRow[]> {
    checkOptions("export_snapshot", options, ["allow_inconsistent"]);
    const allow = options.allow_inconsistent ?? false;
    requireBool("allow_inconsistent", allow);
    return this.graph.read((store, ns) => exportRows(store, ns, allow));
  }

  /**
   * Restore an exportSnapshot into this graph's namespace, which must hold no data unless replace is passed.
   *
   * Rows are written as stored, with their ids, versions, and timestamps; nothing is extracted, merged, or validated against the schema. The namespace may differ from the one the snapshot was exported from. The snapshot's stored schema is restored and adopted only when this graph has none. Rows cut off before the end row, whose end row counts differ, or that a read would reject as malformed throw ValidationError before anything is written.
   *
   * @param rows (readonly (SnapshotRow | Record<string, unknown>)[]): the rows exportSnapshot returned, or their JSON objects.
   * @param options (ImportSnapshotOptions): replace drops what the namespace holds and restores the snapshot in its place, in one transaction on transactional stores; on an auto-commit store a failed restore leaves the namespace dropped.
   * @return (SnapshotImport): the nodes and edges written.
   */
  async importSnapshot(
    rows: readonly (SnapshotRow | Record<string, unknown>)[],
    options: ImportSnapshotOptions = {},
  ): Promise<SnapshotImport> {
    if (!isPlainObject(options)) {
      throw new ValidationError(`import_snapshot options must be an object, got ${typeName(options)}`, {
        field: "options",
      });
    }
    checkOptions("import_snapshot", options, ["replace"]);
    const replace = options.replace ?? false;
    requireBool("replace", replace);
    const checked = checkSnapshot(rows);
    return this.graph.restore((tx, ns) => restoreRows(tx, ns, checked), snapshotSchema(checked), replace);
  }

  /**
   * Delete all rows of the namespace, tombstones and schema included, in one transaction on transactional stores.
   *
   * @param options (DropNamespaceOptions): dry_run counts what the drop would delete and writes nothing; confirm, when given, must equal this graph's namespace.
   * @return (DropNamespaceResult): the nodes deleted, or that would be, with the counts by kind.
   */
  async dropNamespace(options: DropNamespaceOptions = {}): Promise<DropNamespaceResult> {
    if (!isPlainObject(options)) {
      throw new ValidationError(`drop_namespace options must be an object, got ${typeName(options)}`, {
        field: "options",
      });
    }
    checkOptions("drop_namespace", options, DROP_KEYS);
    const dryRun = options.dry_run === undefined ? false : options.dry_run;
    const confirm = options.confirm ?? null;
    requireBool("dry_run", dryRun);
    if (confirm !== null && typeof confirm !== "string") {
      throw new ValidationError(`confirm must be a string, got ${typeName(confirm)}`, { field: "confirm" });
    }
    if (confirm !== null && confirm !== this.namespace) {
      throw new ValidationError(
        `confirm ${pyRepr(confirm)} does not match the active namespace ${pyRepr(this.namespace)}; nothing was dropped`,
        { field: "confirm" },
      );
    }
    const counts = dryRun
      ? await this.graph.read((store, ns) => dropRows(store, ns, true))
      : await this.graph.write((tx, ns) => dropRows(tx, ns), false);
    return { namespace: this.namespace, ...counts };
  }

  /**
   * Render the namespace as an Obsidian vault: a note per entity with its links, and a note per decision.
   *
   * Only current relations and preferences are written. Nothing is written to disk; the CLI's export obsidian command writes the notes to a folder.
   *
   * @return (Record<string, string>): each note's path relative to the vault, with its Markdown.
   */
  async exportObsidian(): Promise<Record<string, string>> {
    return this.graph.read(async (store, ns) =>
      obsidianVault(
        await scanEntities(store, ns),
        await scanRelations(store, ns),
        await ops.scan((skip, limit) => ops.listPreferences(store, ns, { skip, limit })),
        await ops.scan((skip, limit) => ops.listTraces(store, ns, { skip, limit })),
      ),
    );
  }
}

/**
 * Construct a SelfGraph from settings, closing a store it opened when a later step fails; does not initialize the store.
 *
 * @param value (GraphSettings): the resolved store, LLM, and schema configuration.
 * @param reuse (GraphStore | null): an open store to reuse instead of opening one from the settings.
 * @return (SelfGraph): the constructed graph.
 */
export function buildGraph(value: GraphSettings, reuse: GraphStore | null = null): SelfGraph {
  const checked = checkSettings(value);
  const settings = { ...checked, namespace: activeNamespace(checked), namespace_from: null };
  const store = reuse ?? buildStore(settings);
  try {
    return new SelfGraph(store, {
      llm: keyedLlm(settings, buildLlm(settings)),
      llm_tasks: settings.llm_tasks as LLMTasks,
      instructions: settings.instructions as ExtractionInstructions | null,
      prompts: settings.prompts as ExtractionPrompts | null,
      namespace: settings.namespace,
      schema: settings.schema as ParsedSchema | null,
      schema_mode: (settings.schema_mode || "warn") as SchemaMode,
      resolver: (settings.resolver || null) as ResolverMode | null,
      contradiction: (settings.contradiction || null) as ContradictionMode | null,
      extraction: (settings.extraction || null) as ExtractionTier | null,
      level: (settings.level || "balanced") as Level,
      max_tier: (settings.max_tier || "max") as Level,
      redact: redactSetting(settings.redact),
      telemetry: settings.telemetry == null ? null : Boolean(settings.telemetry),
      telemetry_url: settings.telemetry_url,
    });
  } catch (error) {
    if (reuse === null) store.close?.().catch(() => undefined);
    throw error;
  }
}

countMethods(SelfGraph, "");
