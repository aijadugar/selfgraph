import {
  EMBEDDER_HINT,
  needsLlm,
  RERANK_EMBEDDER_HINT,
  StoreError,
  TransientError,
  ValidationError,
} from "./errors.js";
import { namespaceProblem } from "./ids.js";
import { EmbeddingCache } from "./internal/embeddingCache.js";
import {
  activeClosing,
  activeGenTrack,
  activeStores,
  activeWrites,
  activeWriteWarnings,
  warnSchema,
} from "./internal/execution.js";
import { Lazy } from "./internal/lazy.js";
import { log } from "./internal/log.js";
import { deepEqual, pyRepr } from "./internal/py.js";
import type { UsageReporter } from "./internal/telemetry.js";
import { sleep, upcoming } from "./internal/time.js";
import { openSpan, traced } from "./internal/tracing.js";
import { type LLMTasks, taskCap } from "./llm/tasks.js";
import type { InsertWarning } from "./models.js";
import {
  applyGen,
  bumpWriteGeneration,
  type RelationCap,
  type ScheduleHeld,
  type SchemaCheck,
  stampOutcomes,
  storedSchema,
  storeSchema,
  withClaims,
  writeGeneration,
} from "./ops.js";
import type { Embedder, GraphPrimitives, GraphStore, LLMClient, Reranker } from "./protocols.js";
import type { AnswerIndex, SeedDoc } from "./retrieval.js";
import {
  asSchema,
  type ContradictionMode,
  contradictionCaps,
  enforceSchema,
  outdatedSchema,
  type ParsedSchema,
  requireContradictionMode,
  requireSchemaForMode,
  requireSchemaNotOlder,
  type SchemaMode,
  schemaChanges,
} from "./schema.js";
import { dropRows, holdsRows, migrationReceipt } from "./snapshot.js";
import { clamp, type Level, type RerankTier, requireTier, type SeedTier } from "./tiers.js";

const MAX_TX_RETRIES = 12;
const TX_RETRY_BASE_DELAY_MS = 20;
const TX_RETRY_MAX_DELAY_MS = 1000;
const unisolatedWarned = new WeakSet<GraphStore>();

/**
 * Warn once per store object whose writes other processes or store objects on its graph can interleave.
 *
 * @param store (GraphStore): the graph store.
 */
function warnUnisolated(store: GraphStore): void {
  if (store.isolatesProcesses !== false || unisolatedWarned.has(store)) return;
  unisolatedWarned.add(store);
  log(
    `${store.constructor.name} isolates writes only within one store object in one process; writers in other processes or ` +
      "on other store objects for the same graph can exceed max_count and lose merges, so route writes " +
      "through one store object (docs/backends.md#concurrency)",
  );
}

/** Bump a generation slot and update the tracked generation when continuity holds. @param tx (GraphPrimitives): tx. @param ns (string): ns. @param tracked (boolean): whether tracking. @param cur ([string | null, boolean]): generation and continuity. @param check (boolean): re-read generation before bumping. @return (Promise<[string | null, boolean]>): updated state. */
async function stepGen(
  tx: GraphPrimitives,
  ns: string,
  tracked: boolean,
  [expected, ok]: [string | null, boolean],
  check = true,
): Promise<[string | null, boolean]> {
  const stillOk = check && tracked && ok ? (await writeGeneration(tx, ns)) === expected : ok;
  const [slot, tok] = await bumpWriteGeneration(tx, ns);
  return [tracked ? applyGen(expected, slot, tok) : expected, stillOk];
}

const CLOSED_MESSAGE = "this SelfGraph is closed; create a new SelfGraph to keep using the store";
const CLOSED_WRITE_MESSAGE =
  "this SelfGraph was closed while a write was running and the write did not finish; " +
  "run it again on a new SelfGraph";
const CLOSED_READ_MESSAGE =
  "this SelfGraph was closed while a read was running and the read did not finish; " +
  "run it again on a new SelfGraph";
const CLOSE_WAIT_MS = 30_000;
const storeHolds = new WeakMap<GraphStore, number>();

/** Drop one open graph's hold on a store, or every hold when its owner shuts down, closing the store once none is left. */
export async function releaseStore(store: GraphStore, every = false): Promise<void> {
  const held = storeHolds.get(store) ?? 0;
  storeHolds.delete(store);
  if (held > 1 && !every) {
    storeHolds.set(store, held - 1);
    return;
  }
  if (held > 0 || !every) await store.close?.();
}

export interface TierSetup {
  llm: LLMClient | null;
  llm_tasks: LLMTasks;
  max_tier: Level;
  seeds: SeedTier;
  strategy: string;
  embedder: Embedder | null;
  rerank_embedder: Embedder | null;
  embeddings: EmbeddingCache;
  rerank: RerankTier | "custom";
  reranker: Reranker | null;
}

/**
 * Validate a contradiction mode and lower it to the cost cap.
 *
 * @param mode (unknown): "off", "warn", "supersede", or "llm".
 * @param llm (LLMClient | null): the graph's LLM, needed for "llm".
 * @param maxTier (Level): the cost cap.
 * @return (ContradictionMode): the mode to apply; throws ValidationError for llm without an LLM.
 */
export function contradictionTier(mode: unknown, llm: LLMClient | null, maxTier: Level): ContradictionMode {
  requireContradictionMode(mode);
  const tier = clamp("contradiction", mode as string, maxTier) as ContradictionMode;
  if (tier === "llm" && llm === null) throw needsLlm("contradiction 'llm'");
  return tier;
}

/**
 * Validate a seeding tier and lower it to the cost cap.
 *
 * @param seeds (unknown): "bm25", "synonyms", or "embeddings".
 * @param embedder (Embedder | null): the graph's embedder, needed for "embeddings".
 * @param maxTier (Level): the cost cap.
 * @return (SeedTier): the tier to seed with; throws ValidationError for embeddings without an embedder.
 */
export function seedTier(seeds: unknown, embedder: Embedder | null, maxTier: Level): SeedTier {
  requireTier("seeds", seeds);
  const tier = clamp("seeds", seeds, maxTier) as SeedTier;
  if (tier === "embeddings" && embedder === null) {
    throw new ValidationError(`seeds 'embeddings' needs an embedder: ${EMBEDDER_HINT}`, {
      code: "embedder_required",
    });
  }
  return tier;
}

/**
 * Validate a reranking tier and lower it to the cost cap.
 *
 * @param rerank (unknown): "off", "lexical", or "embeddings".
 * @param embedder (Embedder | null): the graph's embedder, needed for "embeddings".
 * @param maxTier (Level): the cost cap.
 * @return (RerankTier): the tier to rerank with; throws ValidationError for embeddings without an embedder.
 */
export function rerankTier(rerank: unknown, embedder: Embedder | null, maxTier: Level): RerankTier {
  requireTier("rerank", rerank);
  const tier = clamp("rerank", rerank, maxTier) as RerankTier;
  if (tier === "embeddings" && embedder === null) {
    throw new ValidationError(`rerank 'embeddings' needs an embedder: ${RERANK_EMBEDDER_HINT}`, {
      code: "embedder_required",
    });
  }
  return tier;
}

export type GraphOp<T> = (store: GraphPrimitives, ns: string) => Promise<T>;

/**
 * Whether two warnings say the same about the same records.
 *
 * @param a (InsertWarning): one warning.
 * @param b (InsertWarning): the other.
 * @return (boolean): true when every field matches.
 */
function sameWarning(a: InsertWarning, b: InsertWarning): boolean {
  return (["code", "message", "source_id", "chunk_id", "merge_id"] as const).every((key) => a[key] === b[key]);
}

export class GraphAccess {
  private readonly ready: Lazy<void>;
  private closed = false;
  private closing: Promise<void> | null = null;
  private closeDone = false;
  private readonly writes = new Set<Promise<void>>();
  private abandoned = false;
  schemaUnsaved: boolean;
  readonly seedIndex = new Map<string, readonly [string | null, SeedDoc[] | null]>();
  readonly answerIndex = new Map<string, readonly [string | null, AnswerIndex]>();
  readonly relationTypes = new Map<string, readonly [string | null, Set<string>]>();
  readonly schedule: ScheduleHeld = new Map();
  telemetry: UsageReporter | null = null;
  adds_only = false;

  /**
   * One namespace of a store, initialized on first use, with reads and retried transactional writes.
   *
   * @param store (GraphStore): the graph store.
   * @param namespace (string): the namespace every read and write is scoped to.
   * @param schema (ParsedSchema | null): the graph-level schema every write is checked against; with none, the namespace's stored schema is loaded on first use.
   * @param schemaMode (SchemaMode): how schema violations are handled: off, warn, or strict.
   * @param contradiction (ContradictionMode): how a contradicting relation is handled: off, warn, supersede, or llm.
   * @param tiers (TierSetup): the LLM, the cost cap, the default seeding tier and traversal, and the embedder with its vector cache.
   */
  constructor(
    readonly store: GraphStore,
    readonly namespace: string,
    public schema: ParsedSchema | null = null,
    readonly schemaMode: SchemaMode = "warn",
    readonly contradiction: ContradictionMode = "warn",
    readonly tiers: TierSetup = {
      llm: null,
      llm_tasks: {},
      max_tier: "max",
      seeds: "bm25",
      strategy: "bfs",
      embedder: null,
      rerank_embedder: null,
      embeddings: new EmbeddingCache(),
      rerank: "off",
      reranker: null,
    },
  ) {
    this.schemaUnsaved = schema !== null;
    this.ready = new Lazy(() => this.prepare());
    storeHolds.set(store, (storeHolds.get(store) ?? 0) + 1);
  }

  /**
   * Create the store's id constraints and indexes now instead of on first use.
   */
  async initialize(): Promise<void> {
    await this.tracked(async () => {
      await this.prepare();
      this.ready.set(undefined);
    });
  }

  /**
   * Initialize the store once on first use, so the stored schema is loaded before anything reads it.
   */
  async ensureReady(): Promise<void> {
    await this.tracked(() => this.ready.get());
  }

  /**
   * Run fn as a running call that close waits for; a call nested in another counts once.
   *
   * @param fn (() => Promise<T>): the call.
   * @param read (boolean): true for a read, which fails with the read message when close stops waiting for it.
   * @param checks (boolean): true for a call that checks its arguments first, as every read does; on a closed graph it runs uncounted, so a bad argument is reported as such and its first use of the store as graph_closed.
   * @return (T): the call's result.
   */
  async tracked<T>(fn: () => Promise<T>, read = false, checks = read): Promise<T> {
    const outer = activeWrites.getStore();
    const nested = outer?.has(this) ?? false;
    if (nested && read) return fn();
    if (!nested && this.closed) {
      if (checks) return fn();
      throw new StoreError(CLOSED_MESSAGE, { code: "graph_closed" });
    }
    let finished!: () => void;
    const done = nested
      ? undefined
      : new Promise<void>((resolve) => {
          finished = resolve;
        });
    if (done !== undefined) this.writes.add(done);
    try {
      const running = done === undefined ? fn() : activeWrites.run(new Map(outer).set(this, done), fn);
      return await running;
    } catch (exc) {
      if (this.abandoned && !(exc instanceof StoreError && exc.code === "graph_closed")) {
        throw new StoreError(read ? CLOSED_READ_MESSAGE : CLOSED_WRITE_MESSAGE, { code: "graph_closed", cause: exc });
      }
      throw exc;
    } finally {
      if (done !== undefined) {
        this.writes.delete(done);
        finished();
      }
    }
  }

  /**
   * Initialize the store and load the namespace's stored schema.
   *
   * @param incoming (unknown): the schema the coming write stores, which strict mode accepts, or null.
   */
  private async prepare(incoming: unknown = null): Promise<void> {
    await traced("selfgraph.open", { "selfgraph.namespace": this.namespace }, async () => {
      await this.store.initialize();
      warnUnisolated(this.store);
      const problem = namespaceProblem(this.namespace);
      if (
        problem !== null &&
        !migrationReceipt.getStore() &&
        !(await this.readNow((store, ns) => holdsRows(store, ns)))
      ) {
        if ((await this.readNow((store, ns) => storedSchema(store, ns))) === null) {
          throw new ValidationError(problem, { field: "namespace" });
        }
      }
      await this.loadSchema();
      requireSchemaForMode(this.schemaMode, this.schema ?? incoming);
    });
  }

  /**
   * Adopt the namespace's stored schema when none was passed, warning when the passed one differs.
   *
   * A stored schema that no longer validates fails only when none was passed; the next write replaces it.
   */
  async loadSchema(): Promise<void> {
    const document = await this.readNow((store, ns) => storedSchema(store, ns));
    let stored: ParsedSchema | null = null;
    try {
      stored = asSchema(document);
    } catch (exc) {
      if (!(exc instanceof ValidationError) || this.schema === null) throw exc;
    }
    const outdated = this.schema === null ? null : outdatedSchema(this.namespace, this.schema, document);
    if (this.schema === null) {
      this.schema = stored;
    } else if (outdated !== null) {
      log(`${outdated}; this graph's writes fail with schema_outdated`);
    } else if (document !== null && !deepEqual(stored, this.schema)) {
      const changes = stored === null ? "" : schemaChanges(stored, this.schema);
      log(
        `namespace ${pyRepr(this.namespace)} stores a different schema${changes ? ` (${changes})` : ""}; this graph uses the one passed and stores it on its next write`,
      );
    }
    this.schemaUnsaved = !deepEqual(stored, this.schema);
  }

  /**
   * Wait up to 30 seconds for running reads and writes, then close the store unless another open SelfGraph uses it; every later call fails with StoreError.
   *
   * A call that starts while a shutdown is already running waits for that shutdown and receives its error if the
   * shutdown fails; a call from inside the shutdown, from a write that shutdown still waits for, or after the
   * shutdown finished returns at once.
   */
  async close(): Promise<void> {
    const existing = this.closing;
    if (existing !== null) {
      if (this.closeDone || activeClosing.getStore()?.has(existing)) return;
      const write = activeWrites.getStore()?.get(this);
      if (write !== undefined && this.writes.has(write)) return;
      return existing;
    }
    this.closed = true;
    let finish!: () => void;
    let fail!: (err: unknown) => void;
    const closing = new Promise<void>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    this.closing = closing;
    const run = async (): Promise<void> => {
      try {
        if (this.writes.size > 0) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const waited = new Promise((resolve) => {
            timer = setTimeout(resolve, CLOSE_WAIT_MS);
          });
          await Promise.race([Promise.allSettled([...this.writes]), waited]);
          clearTimeout(timer);
          this.abandoned = this.writes.size > 0;
        }
        try {
          await releaseStore(this.store);
        } finally {
          await this.telemetry?.close();
        }
      } finally {
        this.closeDone = true;
      }
    };
    void activeClosing.run(new Set(activeClosing.getStore()).add(closing), run).then(finish, fail);
    return closing;
  }

  /**
   * Check a single entity or relation write against the graph schema, warning on stderr in warn mode; for an update, the stored state before it is given so only new violations count.
   */
  readonly schemaCheck: SchemaCheck = async (runner, subject, before) => {
    warnSchema(
      await enforceSchema(runner, this.namespace, subject, this.schema, this.schemaMode, false, true, before ?? null),
    );
  };

  /**
   * Resolve a per-call contradiction mode against the graph's, lowered to the cost cap, and collect the schema's max_count limits.
   *
   * @param contradiction (ContradictionMode | null | undefined): the per-call mode, or null for the graph's.
   * @param schema (ParsedSchema | null): the schema the write is checked against.
   * @return ({ contradiction: ContradictionMode; caps: Map<string, RelationCap>; judged: boolean }): the mode the cardinality rules run at (supersede under llm), the limits by relation type, and whether the LLM then judges older rivals.
   */
  contradictionFor(
    contradiction: ContradictionMode | null | undefined,
    schema: ParsedSchema | null,
  ): { contradiction: ContradictionMode; caps: Map<string, RelationCap>; judged: boolean } {
    const mode =
      contradiction == null
        ? this.contradiction
        : contradictionTier(
            contradiction,
            this.tiers.llm,
            taskCap(this.tiers.llm_tasks.contradiction, this.tiers.max_tier),
          );
    const judged = mode === "llm";
    return { contradiction: judged ? "supersede" : mode, caps: contradictionCaps(schema), judged };
  }

  caps(): Map<string, RelationCap> {
    return contradictionCaps(this.schema);
  }

  /**
   * The kept schedules a default read reuses while the write token holds, or null for a store that writes no token.
   *
   * @return (ScheduleHeld | null): the graph's kept schedules by namespace, or null.
   */
  heldSchedule(): ScheduleHeld | null {
    return this.store.seedCandidates ? null : this.schedule;
  }

  /**
   * Run a read against the initialized store, scoped to the namespace.
   *
   * @param op (GraphOp<T>): the read.
   * @return (T): the read's result.
   */
  async read<T>(op: GraphOp<T>): Promise<T> {
    return this.tracked(async () => {
      await this.ensureReady();
      return this.readNow(op);
    }, true);
  }

  /**
   * Run a read against the store as it is, scoped to the namespace.
   *
   * @param op (GraphOp<T>): the read.
   * @return (T): the read's result.
   */
  private async readNow<T>(op: GraphOp<T>): Promise<T> {
    const current = activeStores.getStore();
    const outer = !current?.has(this.store);
    const active = new Map(current);
    if (outer) active.set(this.store, { started: false });
    const box = active.get(this.store)!;
    try {
      return await activeStores.run(active, () => op(this.store, this.namespace));
    } finally {
      if (outer && box.started) this.store.releaseRead?.();
    }
  }

  /**
   * Tell whether the next write stores the graph's schema.
   *
   * @param runner (GraphPrimitives): the graph runner.
   * @return (boolean): true when the schema differs from the stored one or none is stored.
   */
  async schemaPending(runner: GraphPrimitives): Promise<boolean> {
    if (this.schema === null) return false;
    return this.schemaUnsaved || (await storedSchema(runner, this.namespace)) === null;
  }

  /**
   * Store the graph's schema when it differs from the stored one, refusing to replace a higher version.
   *
   * @param tx (GraphPrimitives): the write's transaction.
   */
  private async saveSchema(tx: GraphPrimitives): Promise<void> {
    if (this.schema === null) return;
    const stored = await storedSchema(tx, this.namespace);
    if (this.schemaUnsaved || stored === null) {
      requireSchemaNotOlder(this.namespace, this.schema, stored);
      await storeSchema(tx, this.namespace, this.schema);
    }
  }

  /**
   * Run a write as one of the graph's running writes, which close waits for.
   *
   * @param op (GraphOp<T>): the write, given the transaction and the namespace.
   * @param bump (boolean): store a new write token for the namespace, false for a write that deletes it.
   * @return (T): the write's result.
   */
  async write<T>(op: GraphOp<T>, bump = true): Promise<T> {
    return this.tracked(async () => {
      await this.ensureReady();
      return this.runWrite(op, bump);
    });
  }

  /**
   * Run a write that restores a snapshot, then adopt the schema it stored when the graph has none.
   *
   * @param op (GraphOp<T>): the write, given the transaction and the namespace.
   * @param incoming (unknown): the schema the snapshot carries, or null.
   * @param replace (boolean): drop the namespace first in the same transaction, storing this graph's schema again when it has one.
   * @return (T): the write's result.
   */
  async restore<T>(op: GraphOp<T>, incoming: unknown, replace = false): Promise<T> {
    return this.tracked(async () => {
      if (incoming === null || this.schemaMode !== "strict" || this.schema !== null) await this.ensureReady();
      else await this.prepare(incoming);
      const written = await this.runWrite(async (tx, ns) => {
        if (replace) {
          await dropRows(tx, ns);
          await this.saveSchema(tx);
        }
        return op(tx, ns);
      }, true);
      if (this.schema === null) await this.loadSchema();
      this.ready.set(undefined);
      return written;
    });
  }

  /**
   * Run a write, or the plan of one, and add the warnings it raised to the records it returns.
   *
   * @param runner (GraphPrimitives): the transaction, or a reader for a plan.
   * @param op (GraphOp<T>): the operation, given the runner and the namespace.
   * @param found (InsertWarning[]): the warnings raised so far, added to as the operation runs.
   * @return (T): its result.
   */
  async noted<T>(runner: GraphPrimitives, op: GraphOp<T>, found: InsertWarning[] = []): Promise<T> {
    const since = upcoming();
    const result = await activeWriteWarnings.run(found, () => op(runner, this.namespace));
    const records: unknown[] = Array.isArray(result) ? result : [result];
    stampOutcomes(records, since);
    for (const record of records) {
      if (!record || typeof record !== "object" || !("warnings" in record) || !Array.isArray(record.warnings)) continue;
      const warnings: InsertWarning[] = [...record.warnings];
      for (const w of found) if (!warnings.some((old) => sameWarning(old, w))) warnings.push(w);
      record.warnings = warnings;
    }
    return result;
  }

  /**
   * Run a write in a transaction, retrying a TransientError with jittered exponential backoff.
   *
   * @param op (GraphOp<T>): the write, given the transaction and the namespace.
   * @param bump (boolean): store a new write token for the namespace, false for a write that deletes it.
   * @return (T): the write's result.
   */
  private async runWrite<T>(op: GraphOp<T>, bump: boolean): Promise<T> {
    const bumps = bump && !this.store.seedCandidates;
    const held = bumps ? activeGenTrack.getStore() : undefined;
    const track = held && held[3] === this ? held : undefined;
    for (let attempt = 0; ; attempt++) {
      const locked = await openSpan("selfgraph.write.lock");
      try {
        let expected: string | null = null;
        let ok = false;
        const written = await this.store.transaction((tx) =>
          withClaims(() => {
            locked();
            const found: InsertWarning[] = [];
            return activeWriteWarnings.run(found, async () => {
              expected = track ? track[0] : null;
              ok = Boolean(track?.[1] && (await writeGeneration(tx, this.namespace)) === expected);
              if (bumps && this.store.lockRefreshesReads === false) {
                [expected, ok] = await stepGen(tx, this.namespace, Boolean(track), [expected, ok], false);
              }
              await this.saveSchema(tx);
              const result = await this.noted(tx, op, found);
              if (bumps) [expected, ok] = await stepGen(tx, this.namespace, Boolean(track), [expected, ok]);
              return result;
            });
          }),
        );
        if (track) {
          track[0] = expected;
          track[1] = ok;
          track[2] = true;
        }
        this.schemaUnsaved = false;
        return written;
      } catch (exc) {
        locked(exc);
        if (!(exc instanceof TransientError) || this.store.waitsForWriters) throw exc;
        if (attempt === MAX_TX_RETRIES - 1) {
          throw new TransientError(
            `write contention: could not commit after ${MAX_TX_RETRIES} retries; ` +
              "retry the write or serialize concurrent writers to this edge",
            { cause: exc, code: exc.code },
          );
        }
        const backoff = Math.min(TX_RETRY_BASE_DELAY_MS * 2 ** attempt, TX_RETRY_MAX_DELAY_MS);
        const retry = { "selfgraph.attempt": attempt + 1, "selfgraph.retry.code": exc.code };
        await traced("selfgraph.write.retry", retry, () => sleep(Math.random() * backoff));
      } finally {
        this.seedIndex.clear();
        this.answerIndex.clear();
        this.relationTypes.clear();
        this.schedule.clear();
      }
    }
  }
}
