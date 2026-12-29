import type { GraphAccess } from "../access.js";
import { ValidationError } from "../errors.js";
import { normalizeSourceText } from "../ids.js";
import { countMethods } from "../internal/telemetry.js";
import { now } from "../internal/time.js";
import type { DateTimeInput, Page, QuoteCheck, SourceEraseResult, SourceInfo, SourceRetireResult } from "../models.js";
import * as ops from "../ops.js";
import { quoteCheck } from "../provenance.js";
import { type Redact, type Redactor, redactor } from "../redact.js";
import { checkOptions, keysOf, parseTime, requireBool, requireStr, typeName } from "../validate.js";
import { Resource } from "./common.js";

export interface SourceListOptions {
  cursor?: string | null | undefined;
  limit?: number | undefined;
}

export interface SourceCheckQuotesOptions {
  redact?: Redact | null | undefined;
}

export interface SourceRetireOptions {
  at?: DateTimeInput | null | undefined;
}

export interface SourceEraseOptions {
  dry_run?: boolean | undefined;
}

const LIST_KEYS = keysOf<SourceListOptions>({ cursor: true, limit: true });
const CHECK_QUOTES_KEYS = keysOf<SourceCheckQuotesOptions>({ redact: true });
const RETIRE_KEYS = keysOf<SourceRetireOptions>({ at: true });
const ERASE_KEYS = keysOf<SourceEraseOptions>({ dry_run: true });

export class Sources extends Resource {
  /**
   * Bind the source resource to a graph and the redactor a checked text goes through.
   *
   * @param graph (GraphAccess): the graph.
   * @param redact (Redactor | null): masks the text, or null when redaction is off.
   */
  constructor(
    graph: GraphAccess,
    private readonly redact: Redactor | null,
  ) {
    super(graph);
  }

  /**
   * List the stored sources in id order, with their versions and counts of what each backs.
   *
   * @param options (SourceListOptions): the cursor and page size.
   * @return (Page<SourceInfo>): the sources.
   */
  async list(options: SourceListOptions = {}): Promise<Page<SourceInfo>> {
    checkOptions("sources.list", options, LIST_KEYS);
    return this.pageById("source", options, [], (store, ns, window) => ops.listSources(store, ns, window));
  }

  /**
   * Look up a stored source by its id.
   *
   * @param sourceId (string): the source id.
   * @return (SourceInfo | null): the source, or null when the namespace never stored it.
   */
  async get(sourceId: string): Promise<SourceInfo | null> {
    requireStr("source_id", sourceId);
    return this.graph.read((store, ns) => ops.getSource(store, ns, sourceId));
  }

  /**
   * Compare the evidence quotes stored for a source with its current text, writing nothing.
   *
   * @param sourceId (string): the source id.
   * @param text (string): the source's text as it reads now.
   * @param options (SourceCheckQuotesOptions): redact, how the text is masked before it is compared, default the graph's.
   * @return (QuoteCheck): how many quotes are intact, and each one that moved, is ambiguous, changed, or is gone.
   */
  async checkQuotes(sourceId: string, text: string, options: SourceCheckQuotesOptions = {}): Promise<QuoteCheck> {
    checkOptions("sources.check_quotes", options, CHECK_QUOTES_KEYS);
    requireStr("source_id", sourceId);
    if (typeof text !== "string") throw new ValidationError(`text must be a string, got ${typeName(text)}`);
    const rules = options.redact == null ? this.redact : redactor(options.redact);
    const normalized = normalizeSourceText(text);
    const current = rules === null ? normalized : rules.mask(normalized)[0];
    const cited = await this.graph.read(async (store, ns) =>
      ops.sourceQuotes(store, ns, sourceId, await ops.readAtHeld(store, ns, null, this.graph.heldSchedule())),
    );
    return quoteCheck(sourceId, current, cited);
  }

  /**
   * Retire a source as sync retires a removed file: what only it states stops counting, history is kept.
   *
   * @param sourceId (string): the source id.
   * @param options (SourceRetireOptions): at, when the source stopped stating its facts, default now.
   * @return (SourceRetireResult): the retired relations and one warning per retired fact; empty when the source was retired before.
   */
  async retire(sourceId: string, options: SourceRetireOptions = {}): Promise<SourceRetireResult> {
    checkOptions("sources.retire", options, RETIRE_KEYS);
    requireStr("source_id", sourceId);
    const known = now();
    const at = parseTime(options.at, "at") ?? known;
    ops.requireNotFuture("at", at, "retire a source at");
    const { contradiction: mode, caps } = this.graph.contradictionFor(null, this.graph.schema);
    const settle = mode === "supersede" ? caps : null;
    const removed = await this.graph.write((tx, ns) => ops.retireSource(tx, ns, sourceId, at, known, settle));
    const [retired, notes] = removed ?? [[], []];
    const warnings = notes.map((w) => ({ ...w, source_id: sourceId }));
    return { source_id: sourceId, source_diff: { kept: [], added: [], retired }, warnings };
  }

  /**
   * Erase a source for good: its versions, passages, and evidence, and the facts no other source backs.
   *
   * @param sourceId (string): the source id.
   * @param options (SourceEraseOptions): dry_run, to only count what would go and write nothing.
   * @return (SourceEraseResult): the delete counts, the erased fact ids, and the versions, passages, and evidence records removed, or that would be with dry_run.
   */
  async erase(sourceId: string, options: SourceEraseOptions = {}): Promise<SourceEraseResult> {
    checkOptions("sources.erase", options, ERASE_KEYS);
    requireStr("source_id", sourceId);
    const dryRun = options.dry_run === undefined ? false : options.dry_run;
    requireBool("dry_run", dryRun);
    const caps = this.graph.caps();
    const found = dryRun
      ? await this.graph.read((store, ns) => ops.eraseSource(store, ns, sourceId, caps, true))
      : await this.graph.write((tx, ns) => ops.eraseSource(tx, ns, sourceId, caps));
    const { erased, source_versions, passages, evidence, ...deleted } = found;
    return { ...deleted, source_id: sourceId, dry_run: dryRun, erased, source_versions, passages, evidence };
  }
}

countMethods(Sources, "sources");
