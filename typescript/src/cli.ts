import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Command, OptionValues } from "@commander-js/extra-typings";
import { Command as CommanderCommand, CommanderError, Option as CommanderOption } from "commander";
import { CHUNKINGS, type Chunking } from "./chunking.js";
import { checkCitations } from "./citations.js";
import { SelfGraph } from "./client.js";
import { gitDiff } from "./code/changes.js";
import { ignoreRules, SKIPPED_RULES } from "./code/files.js";
import { ignored, parseRules, type Rule } from "./code/ignore.js";
import { inside, remoteName } from "./code/remote.js";
import { CONTEXT_FORMATS, type ContextFormat } from "./context.js";
import { DIAGRAM_FORMATS, type DiagramFormat, neighborsDot, neighborsMermaid } from "./diagram.js";
import { diffTimeline, diffTimelineView } from "./diff.js";
import { internalError, NotFoundError, SelfGraphError, surfaceHint, ValidationError, WARNING_HINTS } from "./errors.js";
import { toOssie } from "./export.js";
import {
  AGENTS,
  applyChanges,
  applyHooks,
  HYDRADB_INSTALL_WARNING,
  hookCommand,
  installLlm,
  llmServerArgs,
  planHooks,
  planInstall,
  SERVER_ARGS,
  SERVER_COMMAND,
} from "./install.js";
import { log, setLogger } from "./internal/log.js";
import { comparePy, isPlainObject, pyJsonDumps, pyRepr } from "./internal/py.js";
import { sleep, toIso } from "./internal/time.js";
import { flushSpans } from "./internal/tracing.js";
import { L_TOMBSTONE } from "./labels.js";
import { summarizeError } from "./llm/index.js";
import { boundedSync, type MaintenanceOptions, runHttp, runStdio } from "./mcp.js";
import {
  CODE_LIMITS,
  type CodeIndexResult,
  DEFAULT_STANCE,
  DEFAULT_STATUS,
  type EvidenceInput,
  type FactsInput,
  type InsertResult,
  type JsonObject,
  type NeighborsResult,
  type PathResult,
  type SourceDiff,
  Stance,
  Status,
  type SyncResult,
  type TimelineEvent,
} from "./models.js";
import { fromNeo4jOntology, toNeo4jOntology } from "./neo4jSchema.js";
import { DECISION_CLEARABLE, missingEntity, PREFERENCE_CLEARABLE, requireChanges, VALID_MODES } from "./ops.js";
import { dumps, toJsonable } from "./output.js";
import type { GraphStore } from "./protocols.js";
import { RESOLVER_MODES, type ResolverMode } from "./resolution.js";
import { DEFAULT_PAGE_LIMIT } from "./resources/common.js";
import type { PruneOptions } from "./resources/maintenance.js";
import {
  type CodeImpactOptions,
  DIRECTIONS,
  IMPACT_DEFAULTS,
  KINDS,
  MAX_DEPTH,
  NEIGHBORS_DEFAULTS,
  PATH_DEFAULTS,
  RETRIEVE_DEFAULTS,
  STRATEGIES,
} from "./retrieval.js";
import {
  bindParams,
  checkedCypher,
  checkSettings,
  currentRelation,
  DEFAULT_SETTINGS,
  defaultStorePath,
  type FolderScan,
  type GraphSettings,
  globPattern,
  ignoredSettings,
  kuzuFile,
  maintain,
  misspeltEnv,
  misspeltEnvText,
  namespaceListing,
  parseJson,
  readJson,
  readText,
  resolvedKind,
  SETTING_KEYS,
  STORES,
  SYNC_GLOBS,
  scanFolder,
  scheduledPrune,
  settingsFromEnv,
  storeKind,
  surfaced,
  switchSetting,
  syncFiles,
  version,
} from "./runtime.js";
import { CONTRADICTION_MODES, type ContradictionMode, SCHEMA_MODES, type Schema } from "./schema.js";
import { generateSchemaTypes } from "./schemaCodegen.js";
import { holdsRows } from "./snapshot.js";
import { parseAuth } from "./stores/bolt.js";
import { databasePath, KuzuStore } from "./stores/kuzu.js";
import { LadybugStore } from "./stores/ladybug.js";
import { LocalHydraDBStore } from "./stores/localHydradb.js";
import { SQLiteStore } from "./stores/sqlite.js";
import { fromTables } from "./tables.js";
import { LEVELS, RERANK_TIERS, SEED_TIERS } from "./tiers.js";
import { didYouMean, parseInterval, parseTime, suggestKey } from "./validate.js";

const Program = CommanderCommand as typeof import("@commander-js/extra-typings").Command;
type Option = import("@commander-js/extra-typings").Option;
const Option = CommanderOption as typeof import("@commander-js/extra-typings").Option;

const JSON_VALUE = "; KEY=VALUE, VALUE parsed as JSON when valid (so 12345 is a number), else kept as text";
const ISO = "ISO 8601 such as 2021, 2021-06, or 2021-06-01T09:00, no offset means UTC, or relative such as 7d";
const AT_COMMIT = "read the code graph as indexed at this git commit, or at its nearest indexed ancestor";
const NO_SCHEMA = "no schema set; pass --schema FILE or SELFGRAPH_SCHEMA";
const USAGE_CODES: ReadonlySet<string> = new Set([
  "invalid_argument",
  "unknown_key",
  "credential_in_project",
  "invalid_setting",
  "store_migration_required",
  "llm_required",
  "embedder_required",
  "schema_required",
  "schema_violation",
  "immutable_identity",
  "unknown_reference",
  "relation_certified",
  "relation_invalidated",
  "preference_invalidated",
  "merge_reverted",
  "merge_order",
  "invalid_cursor",
  "invalid_resolver_decision",
  "read_only_query",
  "cypher_query_limit",
  "invalid_prompt_template",
]);
const NEO4J_KEYS = ["node_types", "relationship_types", "patterns", "constraints", "nodeTypes", "relationshipTypes"];
const LOGGED_WARNINGS = ["basic_extraction", "ner_extraction", "caseless_script"];
const QUERY_EXAMPLES = `
examples, scoped to one namespace (stored property names differ per backend):
  Neo4j, Memgraph, FalkorDB:
    selfgraph query 'MATCH (n:Entity {ns: $ns}) RETURN n.id, n.name LIMIT 5' --param ns=default
  HydraDB (the SelfGraph id is n.sid):
    selfgraph query 'MATCH (n:Entity {ns: $ns}) RETURN n.sid, n.name LIMIT 5' --param ns=default
  Kuzu (one node table N, the record as JSON in doc):
    selfgraph query "MATCH (n:N {label: 'Entity', ns: \\$ns}) RETURN n.id, n.doc LIMIT 5" --param ns=default`;
const contradictionOption = () =>
  new Option(
    "--contradiction <mode>",
    "how to handle a contradicting relation; llm also judges with no max_count (default warn)",
  )
    .choices(CONTRADICTION_MODES)
    .argParser(choiceArg("--contradiction", CONTRADICTION_MODES));
const chunkingOption = () =>
  new Option(
    "--chunking <mode>",
    "how source text is chunked: tokens, or markdown to split on headings and keep each chunk's section",
  )
    .choices(CHUNKINGS)
    .argParser(choiceArg("--chunking", CHUNKINGS))
    .default("tokens" as const);
const directionOption = () =>
  new Option("--direction <d>", "out follows relations the way they point, in against it, both either way")
    .choices(DIRECTIONS)
    .argParser(choiceArg("--direction", DIRECTIONS))
    .default("both" as const);
const validModeOption = () =>
  new Option(
    "--valid-mode <m>",
    "overlaps matches versions valid at some time in the range, starts those that took effect in it",
  )
    .choices(VALID_MODES)
    .argParser(choiceArg("--valid-mode", VALID_MODES))
    .default("overlaps" as const);
const formatOption = () =>
  new Option("--format <f>", "print JSON, or a mermaid or dot diagram")
    .choices(DIAGRAM_FORMATS)
    .argParser(choiceArg("--format", DIAGRAM_FORMATS))
    .default("json" as const);

type GlobalOptions = {
  store?: string;
  uri?: string;
  auth?: string;
  database?: string;
  namespace?: string;
  llmProvider?: string;
  llmModel?: string;
  llmApiKey?: string;
  llmApiKeyEnv?: string;
  llmBaseUrl?: string;
  llmTimeout?: string;
  llmConcurrency?: string;
  schema?: string;
  instructions?: string;
  prompts?: string;
  schemaMode?: string;
  resolver?: string;
  contradiction?: string;
  level?: string;
  maxTier?: string;
  redact?: string;
  startLocal?: boolean;
};

const collect = (value: string, prev: string[]): string[] => [...prev, value];

class Text {
  constructor(readonly text: string) {}
}

/**
 * Render a neighbors or path walk as --format asks: the result as JSON, or a diagram's text.
 *
 * @param result (NeighborsResult | PathResult): the walk.
 * @param format (DiagramFormat): json, mermaid, or dot.
 * @return (NeighborsResult | PathResult | Text): the result, or its diagram.
 */
function drawn(result: NeighborsResult | PathResult, format: DiagramFormat): NeighborsResult | PathResult | Text {
  if (format === "json") return result;
  return new Text(format === "mermaid" ? neighborsMermaid(result) : neighborsDot(result));
}

/**
 * One timeline event as a CLI line: its known time, change kind, record id, and revision when it has one.
 *
 * @param event (TimelineEvent): the event.
 * @return (string): the line.
 */
function timelineLine(event: TimelineEvent): string {
  const tail = "revision" in event.record ? ` revision ${event.record.revision}` : "";
  return `${toIso(event.at)} ${event.change} ${event.record.id}${tail}`;
}

/**
 * A commander parser for an integer flag, naming the flag when the value is not an integer.
 *
 * @param flag (string): the flag, for the error.
 * @return ((value: string) => number): the parser.
 */
const intArg = (flag: string) => (value: string) => {
  if (!/^[+-]?\d+$/.test(value.trim())) {
    throw new ValidationError(`${flag} expects an integer, got ${pyRepr(value)}`, {
      field: flag.replace(/^--/, "").replaceAll("-", "_"),
    });
  }
  return Number.parseInt(value, 10);
};

/**
 * A parser for a fixed-choice flag that raises SelfGraph's own error instead of
 * letting commander print a bare usage message.
 *
 * @param flag (string): the flag, for the message.
 * @param choices (readonly string[]): the accepted values.
 * @return ((value: string) => string): the parser.
 */
const choiceArg =
  <T extends string>(flag: string, choices: readonly T[]) =>
  (value: string): T => {
    if (!choices.includes(value as T)) {
      const setting = SETTING_CHOICES.has(flag);
      throw new ValidationError(`${flag} got ${pyRepr(value)}; choose from ${choices.join(", ")}`, {
        ...(setting ? { code: "invalid_setting" as const } : {}),
        field: flag.replace(/^--/, "").replaceAll("-", "_"),
      });
    }
    return value as T;
  };

const MCP_TRANSPORTS = ["stdio", "http"] as const;
const MIGRATE_STORES = ["ladybug"] as const;

const SETTING_CHOICES = new Set(["--store", "--schema-mode", "--resolver", "--contradiction", "--level", "--max-tier"]);

/**
 * A repeatable --clear option limited to the fields an update can clear.
 *
 * @param fields (readonly string[]): the clearable fields.
 * @return (Option): the option.
 */
function clearOption(fields: readonly string[]) {
  return new Option("--clear <FIELD>", `clear a field (repeatable): ${fields.join(", ")}`)
    .choices(fields)
    .argParser((value: string, prev: string[]) => {
      if (!fields.includes(value)) {
        throw new ValidationError(`--clear got ${pyRepr(value)}; choose from ${fields.join(", ")}`, {
          field: "clear",
        });
      }
      return [...prev, value];
    })
    .default([] as string[]);
}

/**
 * A commander parser that checks an ISO 8601 or relative time flag with the shared parser and keeps its text.
 *
 * @param field (string): the parameter name, for the error.
 * @return ((value: string) => string): the parser, which leaves parsing to the call so its relative times share one now.
 */
const timeArg = (field: string) => (value: string) => {
  parseTime(value, field);
  return value;
};

/**
 * Write to stdout and wait until the text is handed to the OS, so exiting afterwards never truncates a pipe.
 *
 * @param text (string): the text to write.
 */
function writeOut(text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(text, (err) => (err ? reject(err) : resolve()));
  });
}

/**
 * Raise NotFoundError when a get found nothing, so it fails like delete instead of printing null.
 *
 * @param graph (SelfGraph): the graph that was read, for the namespace and an entity id suggestion.
 * @param objectType (string): the type named in the error.
 * @param id (string): the id that was looked up.
 * @return ((found: T | null) => Promise<T>): the check.
 */
const found =
  <T>(graph: SelfGraph, objectType: string, id: string) =>
  async (value: T | null): Promise<T> => {
    if (value !== null) return value;
    if (objectType === "Entity") throw await missingEntity(graph.store, graph.namespace, id);
    throw new NotFoundError(objectType, id, undefined, { namespace: graph.namespace });
  };

/**
 * A commander parser for a number flag, naming the flag when the value is not a number.
 *
 * @param flag (string): the flag, for the error.
 * @return ((value: string) => number): the parser.
 */
const floatArg = (flag: string) => (value: string) => {
  const n = Number(value);
  if (value.trim() === "" || Number.isNaN(n))
    throw new ValidationError(`${flag} expects a number, got ${pyRepr(value)}`, {
      field: flag.replace(/^--/, "").replaceAll("-", "_"),
    });
  return n;
};

/**
 * Parse repeated key=value flags; each value is JSON if it parses, else text.
 *
 * @param pairs (string[]): the key=value strings.
 * @param flag (string): the flag the pairs came from, for the error.
 * @param text (boolean): keep every value as text instead of parsing JSON.
 * @return (JsonObject): the parsed mapping.
 */
export function kv(pairs: string[], flag: string, text: true): Record<string, string>;
export function kv(pairs: string[], flag: string, text?: false): JsonObject;
export function kv(pairs: string[], flag: string, text = false): JsonObject {
  const out: JsonObject = Object.create(null);
  for (const pair of pairs) {
    const i = pair.indexOf("=");
    if (i < 0) throw new ValidationError(`${flag} expects ${text ? "SYSTEM=ID" : "KEY=VALUE"}, got ${pyRepr(pair)}`);
    const value = pair.slice(i + 1);
    if (text) {
      out[pair.slice(0, i)] = value;
      continue;
    }
    try {
      out[pair.slice(0, i)] = JSON.parse(value);
    } catch {
      out[pair.slice(0, i)] = value;
    }
  }
  return out;
}

const kvOrNull = (pairs: string[]): JsonObject | null => (pairs.length ? kv(pairs, "--prop") : null);

/**
 * Parse repeated --metadata values: each a JSON object, or a KEY=VALUE pair, merged in order.
 *
 * @param items (string[]): the flag values.
 * @return (JsonObject | null): the metadata, or null when none was given.
 */
function metadataOf(items: string[]): JsonObject | null {
  if (!items.length) return null;
  const out: JsonObject = Object.create(null);
  for (const item of items) {
    Object.assign(out, item.trimStart().startsWith("{") ? parseJson(item, " in --metadata") : kv([item], "--metadata"));
  }
  return out;
}

/**
 * Parse repeated --evidence values: each a JSON evidence object, or a JSON array of them.
 *
 * @param items (string[]): the flag values.
 * @return (EvidenceInput[] | null): the evidence records, or null when none was given.
 */
function evidenceOf(items: string[]): EvidenceInput[] | null {
  if (!items.length) return null;
  return items.flatMap((item) => {
    const value = parseJson(item, " in --evidence");
    return (Array.isArray(value) ? value : [value]) as EvidenceInput[];
  });
}

const EVIDENCE_HELP =
  "evidence as JSON: {source_id, chunk_id?, quote?, start_offset?, end_offset?, confidence?} or an array of them (repeatable)";

const listOrNull = (items: string[]): string[] | null => (items.length ? items : null);

const checkedSettings = new WeakMap<object, GraphSettings>();

let lastSettings: GraphSettings | null = null;

let checkFailed = false;

/**
 * Pass a check's result through to print, so the CLI exits 1 after printing it when the check did not pass.
 *
 * @param result (T): the check's result.
 * @param passed (boolean): whether the check passed.
 * @return (T): the same result.
 */
function checked<T>(result: T, passed: boolean): T {
  if (!passed) checkFailed = true;
  return result;
}

const flag = (key: string) => key.replace(/_(\w)/g, (_, c: string) => c.toUpperCase());

function settingsOf(cmd: { optsWithGlobals(): GlobalOptions }): GraphSettings {
  const o: Record<string, string | boolean | undefined> = cmd.optsWithGlobals();
  const settings = settingsFromEnv(Object.fromEntries(SETTING_KEYS.map((key) => [key, o[flag(key)]])));
  lastSettings = settings;
  return settings;
}

/**
 * Resolve the command's settings, dropping any the store ignores and warning on stderr about those given as flags.
 *
 * @param cmd (Command): the command being run.
 * @return (GraphSettings): the settings to connect with.
 */
function connectSettings(cmd: { optsWithGlobals(): GlobalOptions }): GraphSettings {
  const settings = checkedSettings.get(cmd) ?? checkSettings(settingsOf(cmd));
  const ignored = ignoredSettings(settings);
  const flags = cmd.optsWithGlobals();
  for (const key of ignored) {
    if (flags[key] !== undefined)
      process.stderr.write(`warning: --${key} is ignored by store ${resolvedKind(settings)}\n`);
  }
  return { ...settings, ...Object.fromEntries(ignored.map((key) => [key, null])) };
}

/**
 * The settings given as flags that the store does not ignore, as the strings typed.
 *
 * @param cmd (Command): the command being run.
 * @param settings (GraphSettings): the effective settings, including inherited environment variables.
 * @return (Record<string, string>): each setting key and its flag value.
 */
function givenSettings(
  cmd: { optsWithGlobals(): GlobalOptions },
  settings = connectSettings(cmd),
): Record<string, string> {
  const given: Record<string, unknown> = cmd.optsWithGlobals();
  const keys = SETTING_KEYS.filter(
    (key) => typeof given[flag(key)] === "string" && settings[key as keyof GraphSettings] !== null,
  );
  return Object.fromEntries(keys.map((key) => [key, given[flag(key)] as string]));
}

/**
 * Word a failed file write the same way the Python CLI does.
 *
 * @param exc (unknown): the error the write threw.
 * @return (string): the reason, such as "permission denied".
 */
function writeError(exc: unknown): string {
  const kinds: Record<string, string> = {
    EEXIST: "file exists",
    ENOTDIR: "not a directory",
    EISDIR: "is a directory",
    EACCES: "permission denied",
    EPERM: "permission denied",
    ENOENT: "no such directory",
  };
  return kinds[(exc as NodeJS.ErrnoException).code ?? ""] ?? (exc as Error).message;
}

const VAULT_MANIFEST = ".selfgraph-export.json";

/**
 * Read the note paths an earlier export recorded in the vault, keeping only Markdown paths inside it.
 *
 * @param directory (string): the vault folder.
 * @return (Set<string>): the recorded paths, or none when the record is missing or unreadable.
 */
function exportedNotes(directory: string): Set<string> {
  let recorded: unknown;
  try {
    recorded = JSON.parse(readFileSync(join(directory, VAULT_MANIFEST), "utf8"));
  } catch {
    return new Set();
  }
  const notes = isPlainObject(recorded) ? recorded.notes : undefined;
  return new Set(
    (Array.isArray(notes) ? notes : []).filter(
      (path): path is string =>
        typeof path === "string" &&
        path.endsWith(".md") &&
        path.split("/").every((part) => !["", ".", ".."].includes(part) && !/[\\:]/.test(part)),
    ),
  );
}

/**
 * Resolve a path through every link it and its folders follow, even when its tail does not exist yet.
 *
 * @param path (string): the path to resolve.
 * @return (string): the real path a write to it would reach.
 */
function realTarget(path: string): string {
  try {
    return realpathSync(path);
  } catch (exc) {
    if ((exc as NodeJS.ErrnoException).code !== "ENOENT") throw exc;
  }
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    return realTarget(resolve(dirname(path), readlinkSync(path)));
  }
  const parent = dirname(path);
  return parent === path ? path : join(realTarget(parent), basename(path));
}

/**
 * Write the namespace as an Obsidian vault, removing the notes an earlier export wrote that this one does not.
 *
 * @param g (SelfGraph): the open graph.
 * @param directory (string): the vault folder.
 * @param force (boolean): whether to write into a non-empty folder.
 * @return (Promise<object>): the directory, the count of notes written, and the count of stale notes removed.
 */
async function exportObsidian(g: SelfGraph, directory: string, force: boolean) {
  const notes = await g.exportObsidian();
  let removed = 0;
  try {
    if (!force && statSync(directory, { throwIfNoEntry: false })?.isDirectory() && readdirSync(directory).length) {
      throw new ValidationError(
        `cannot write the vault to ${pyRepr(directory)}: the directory is not empty; pass --force to write into it`,
        { field: "directory" },
      );
    }
    mkdirSync(directory, { recursive: true });
    const root = realpathSync(directory);
    for (const path of [...Object.keys(notes), VAULT_MANIFEST]) {
      if (!inside(realTarget(join(directory, path)), root)) {
        throw new ValidationError(
          `cannot write the vault to ${pyRepr(directory)}: ${pyRepr(path)} resolves outside it`,
          { field: "directory" },
        );
      }
    }
    for (const path of [...exportedNotes(directory)].filter((p) => !Object.hasOwn(notes, p)).sort(comparePy)) {
      const target = join(directory, path);
      try {
        if (!inside(realpathSync(dirname(target)), root)) continue;
        unlinkSync(target);
        removed++;
      } catch (exc) {
        if ((exc as NodeJS.ErrnoException).code !== "ENOENT") throw exc;
      }
    }
    for (const [path, text] of Object.entries(notes)) {
      const target = join(directory, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, text, "utf8");
    }
    writeFileSync(join(directory, VAULT_MANIFEST), `${dumps({ notes: Object.keys(notes).sort(comparePy) })}\n`, "utf8");
  } catch (exc) {
    if (exc instanceof SelfGraphError) throw exc;
    throw new ValidationError(`cannot write the vault to ${pyRepr(directory)}: ${writeError(exc)}`, {
      field: "directory",
    });
  }
  return {
    directory: normalize(directory).replace(/(.)\/+$/, "$1"),
    notes: Object.keys(notes).length,
    removed,
  };
}

/**
 * Open the graph from the command's settings, run one call, print its JSON, and close the graph.
 *
 * @param cmd (Command): the command being run.
 * @param call ((graph: SelfGraph) => Promise<unknown>): the graph call whose result is printed.
 */
async function emit(cmd: { optsWithGlobals(): GlobalOptions }, call: (graph: SelfGraph) => Promise<unknown>) {
  const graph = SelfGraph.connect(connectSettings(cmd));
  try {
    const result = await call(graph);
    await writeOut(`${result instanceof Text ? result.text : dumps(result)}\n`);
  } finally {
    await graph.close();
  }
}

/**
 * Delete a database file and its WAL sidecars, skipping any that are missing.
 *
 * @param path (string): the database file.
 * @param suffixes (string[]): the suffixes to delete, the main file being "".
 */
function removeFiles(path: string, suffixes = ["", "-wal", "-shm"]): void {
  for (const suffix of suffixes) {
    if (existsSync(path + suffix)) unlinkSync(path + suffix);
  }
}

/**
 * Whether a path is a SQLite database file, by its header.
 *
 * @param path (string): the file or folder.
 * @return (boolean): true for a SQLite file.
 */
function isSqlite(path: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (exc) {
    if ((exc as NodeJS.ErrnoException).code === "EISDIR") return false;
    throw exc;
  }
  try {
    const head = Buffer.alloc(16);
    return (
      fstatSync(fd).isFile() && readSync(fd, head, 0, 16, 0) === 16 && head.toString("latin1") === "SQLite format 3\0"
    );
  } finally {
    closeSync(fd);
  }
}

/**
 * Copy every namespace of one store, history included, into another that holds none, through snapshots.
 *
 * @param source (GraphStore): the store to read.
 * @param target (GraphStore): the store to write; the namespaces this call wrote are dropped when it fails or SIGINT stops it.
 * @param to (string): the target's path or URI, for the error when it already holds data.
 * @param hint (string): how to proceed when the target already holds data.
 * @return (Promise<Record<string, unknown>[]>): the nodes and edges written per namespace.
 */
async function copyGraph(
  source: GraphStore,
  target: GraphStore,
  to: string,
  hint: string,
): Promise<Record<string, unknown>[]> {
  const reader = new SelfGraph(source);
  const writer = new SelfGraph(target);
  let signal: NodeJS.Signals | undefined;
  const stop = (got: NodeJS.Signals) => {
    signal = got;
    process.off("SIGINT", stop);
  };
  const written: string[] = [];
  try {
    await reader.initialize();
    const names = (await reader.namespaces()).map((info) => info.namespace);
    const deleted = [...(await source.countNodesByNs(L_TOMBSTONE)).keys()].filter((ns) => !names.includes(ns));
    for (const ns of deleted.sort(comparePy)) {
      process.stderr.write(`note: namespace ${pyRepr(ns)} holds only deletion records, so migrate skips it\n`);
    }
    const held = new Set((await writer.namespaces()).map((info) => info.namespace));
    for (const ns of names) if (await holdsRows(target, ns)) held.add(ns);
    if (held.size) {
      const listed = [...held]
        .sort(comparePy)
        .map((ns) => pyRepr(ns))
        .join(", ");
      throw new ValidationError(`cannot migrate into ${pyRepr(to)}: it already holds data in ${listed}; ${hint}`, {
        field: "to",
      });
    }
    const undo = async () => {
      for (const ns of written) await new SelfGraph(target, { namespace: ns }).dropNamespace().catch(() => {});
    };
    const copied: Record<string, unknown>[] = [];
    process.on("SIGINT", stop);
    try {
      for (const ns of names) {
        if (signal) break;
        const rows = await new SelfGraph(source, { namespace: ns }).exportSnapshot();
        written.push(ns);
        copied.push({ namespace: ns, ...(await new SelfGraph(target, { namespace: ns }).importSnapshot(rows)) });
      }
    } catch (exc) {
      process.off("SIGINT", stop);
      await undo();
      throw exc;
    }
    process.off("SIGINT", stop);
    if (signal) {
      await undo();
      process.kill(process.pid, signal);
      await new Promise(() => {});
    }
    return copied;
  } finally {
    await reader.close();
    await writer.close();
  }
}

/**
 * Copy every namespace of a Kuzu or SQLite file, history included, into this project's HydraDB node or a new file.
 *
 * @param from (string | undefined): the Kuzu or SQLite file, default this project's SQLite file, else its Kuzu file, else ~/.selfgraph/default.kuzu.
 * @param to (string | undefined): a new or empty SQLite file to copy into instead of this project's HydraDB node, or the LadybugDB file with toStore ladybug (default this project's).
 * @param start (boolean): start the project's node with graph-node or Docker when none runs.
 * @param toStore (string | undefined): ladybug to copy into a LadybugDB file, else undefined.
 * @return (Promise<Record<string, unknown>>): the source path, the target path or URI, and the nodes and edges written per namespace.
 */
async function migrateGraph(
  from: string | undefined,
  to: string | undefined,
  start: boolean,
  toStore?: string,
): Promise<Record<string, unknown>> {
  const sqlite = defaultStorePath("sqlite");
  const source = databasePath(from || (existsSync(sqlite) ? sqlite : kuzuFile()));
  if (!existsSync(source)) {
    throw new ValidationError(`there is no Kuzu or SQLite graph at ${pyRepr(source)}; pass --from with its path`, {
      field: "from",
    });
  }
  const reader = isSqlite(source) ? new SQLiteStore(source) : new KuzuStore(source);
  const ladybug = toStore === "ladybug";
  const open = (path: string): GraphStore => (ladybug ? new LadybugStore(path) : new SQLiteStore(path));
  const sidecars = ladybug ? ["", ".wal"] : ["", "-wal", "-shm"];
  if (ladybug) to ||= defaultStorePath("ladybug");
  if (!to) {
    const local = new LocalHydraDBStore(defaultStorePath("hydradb"), null, start);
    const uri = `bolt://127.0.0.1:${local.port}`;
    const copied = await copyGraph(
      reader,
      local,
      uri,
      "drop each with selfgraph --store hydradb --namespace NAME drop-namespace --yes, or pass --to with a new SQLite file",
    );
    writeFileSync(join(local.folder, "migrated"), `${source}\n`);
    return { from: source, to: `bolt://127.0.0.1:${local.port}`, namespaces: copied };
  }
  const target = databasePath(to);
  if (existsSync(target)) {
    const existing = new SelfGraph(open(target));
    try {
      if ((await existing.namespaces()).length) {
        throw new ValidationError(
          `cannot migrate into ${pyRepr(target)}: it already holds data; pass --to with a new file`,
          { field: "to" },
        );
      }
    } finally {
      await existing.close();
    }
  }
  const work = `${target}.migrating`;
  removeFiles(work, sidecars);
  let copied: Record<string, unknown>[];
  try {
    copied = await copyGraph(reader, open(work), work, "pass --to with a new file");
  } catch (exc) {
    removeFiles(work, sidecars);
    throw exc;
  }
  removeFiles(target, sidecars.slice(1));
  renameSync(work, target);
  return { from: source, to: target, namespaces: copied };
}

/**
 * Print each insert warning to stderr as one "code: message" line, except those the library already logged.
 *
 * @param result (T): the insert or sync result.
 * @return (T): the same result, its warnings worded for the CLI.
 */
function inserted<T extends InsertResult | SyncResult | CodeIndexResult>(result: T): T {
  for (const w of surfaced(result).warnings) {
    if (!LOGGED_WARNINGS.includes(w.code)) log(`${w.code}: ${w.message}`);
  }
  return result;
}

type PruneFlags = {
  minRelevance?: number;
  olderThan?: string;
  type: string[];
  relationType: string[];
  orphaned: boolean;
  retiredBefore?: string;
  includeCertified: boolean;
  maxDelete?: number;
  apply: boolean;
};

type SyncFlags = {
  glob: string[];
  removeMissing?: true;
  force?: true;
  watch?: number | true;
  fullResult?: true;
  resolver?: string;
  contradiction?: string;
  chunking?: Chunking;
};

/**
 * A commander parser for a positive number of seconds.
 *
 * @param value (string): the flag value.
 * @return (number): the seconds.
 */
const secondsArg = (value: string) => {
  const n = Number(value);
  if (value.trim() === "" || !(n > 0) || !Number.isFinite(n)) {
    throw new ValidationError(`--watch expects a positive number of seconds, got ${pyRepr(value)}`, { field: "watch" });
  }
  return n;
};

/**
 * Sync the changed files of a folder, leaving the others as they are, and print each warning on stderr.
 *
 * @param graph (SelfGraph): the open graph.
 * @param folder (string): the synced folder.
 * @param o (SyncFlags): the sync command's flags.
 * @param scan (FolderScan): the folder's scan.
 * @param changed (ReadonlySet<string>): the files to read and sync.
 * @return (SyncResult): the result, with a source_skipped warning per directory or file that could not be read.
 */
async function syncCliFiles(
  graph: SelfGraph,
  folder: string,
  o: SyncFlags,
  scan: FolderScan,
  changed: ReadonlySet<string>,
): Promise<SyncResult> {
  const result = await syncFiles(graph, folder, scan, changed, {
    remove_missing: o.removeMissing === true,
    resolver: (o.resolver as ResolverMode | undefined) ?? null,
    contradiction: o.contradiction as ContradictionMode | undefined,
    chunking: o.chunking,
    force: o.force === true,
  });
  return inserted(result);
}

/**
 * One line for a source a sync or code index changed: its status, id, and relation counts.
 *
 * @param status (string): the source's status.
 * @param name (string): the source id.
 * @param diff (SourceDiff | null): the relations the change added, kept, and retired, or null.
 * @return (string): the line.
 */
function changedLine(status: string, name: string, diff: SourceDiff | null): string {
  const counts =
    diff === null ? "" : ` (${diff.added.length} added, ${diff.kept.length} kept, ${diff.retired.length} retired)`;
  return `${status} ${name}${counts}`;
}

/**
 * Sync a folder, then poll it and sync each file whose mtime or size changed, yielding a line per change.
 *
 * @param graph (SelfGraph): the open graph.
 * @param folder (string): the synced folder.
 * @param o (SyncFlags): the sync command's flags; watch holds the seconds between polls, or true for 2.
 * @return (AsyncGenerator<string>): one line per source each sync added, updated, removed, or failed.
 */
export async function* watchFolder(graph: SelfGraph, folder: string, o: SyncFlags): AsyncGenerator<string> {
  const globs = (o.glob.length ? o.glob : SYNC_GLOBS).map(globPattern);
  const seconds = o.watch === true || o.watch === undefined ? 2 : o.watch;
  let seen: Map<string, string> | null = null;
  for (;;) {
    const scan = scanFolder(folder, globs);
    let found = scan.found;
    const changed = new Set([...found].filter(([path, stamp]) => seen?.get(path) !== stamp).map(([path]) => path));
    const gone = seen !== null && o.removeMissing === true && [...seen.keys()].some((path) => !found.has(path));
    if (seen === null || changed.size || gone) {
      let result: SyncResult;
      try {
        result = await syncCliFiles(graph, folder, o, scan, changed);
      } catch (exc) {
        log(`sync failed: ${summarizeError(exc)}`);
        await sleep(seconds * 1000);
        continue;
      }
      if (seen !== null && result.sources.some((s) => s.status === "failed")) found = new Map([...seen, ...found]);
      for (const source of result.sources) {
        if (source.status !== "unchanged") yield changedLine(source.status, source.source_id, source.source_diff);
      }
    }
    if (seen !== null && scan.unreadable.length) found = new Map([...seen, ...found]);
    seen = found;
    await sleep(seconds * 1000);
  }
}

/**
 * Run the sync command: once, printing the result with each insert result bounded unless --full-result, or with
 * --watch until interrupted, printing a line per change.
 *
 * @param cmd (Command): the command being run.
 * @param directory (string): the folder to sync.
 * @param o (SyncFlags): the sync command's flags.
 */
async function syncCommand(cmd: { optsWithGlobals(): GlobalOptions }, directory: string, o: SyncFlags): Promise<void> {
  let isDirectory = false;
  try {
    isDirectory = statSync(directory).isDirectory();
  } catch {}
  if (!isDirectory) throw new ValidationError(`${pyRepr(directory)} is not a directory`, { field: "directory" });
  if (o.watch === undefined) {
    const globs = (o.glob.length ? o.glob : SYNC_GLOBS).map(globPattern);
    return emit(cmd, async (g) => {
      const scan = scanFolder(directory, globs);
      const result = await syncCliFiles(g, directory, o, scan, new Set(scan.found.keys()));
      const passed = result.sources.every((source) => source.status !== "failed");
      return boundedSync(toJsonable(checked(result, passed)) as Record<string, unknown>, o.fullResult === true);
    });
  }
  const graph = SelfGraph.connect(connectSettings(cmd));
  try {
    for await (const line of watchFolder(graph, directory, o)) await writeOut(`${line}\n`);
  } finally {
    await graph.close();
  }
}

type CodeFlags = {
  ref?: string;
  language: string[];
  ignore: string[];
  keepMissing?: true;
  watch?: number | true;
} & Record<string, unknown>;

/**
 * The graph.code.index options a parsed code index command asks for.
 *
 * @param o (CodeFlags): the command's flags.
 * @return (CodeIndexOptions): the options for graph.code.index.
 */
function codeOptions(o: CodeFlags) {
  const limits = Object.fromEntries(
    Object.keys(CODE_LIMITS)
      .map((key) => [key, o[`limit_${key}`.replace(/_(\w)/g, (_, c: string) => c.toUpperCase())]] as const)
      .filter(([, value]) => value !== undefined),
  );
  return {
    languages: o.language.length ? o.language : null,
    ignore: o.ignore.length ? o.ignore : null,
    limits: Object.keys(limits).length ? limits : null,
    remove_missing: o.keepMissing !== true,
    ref: o.ref,
  };
}

/**
 * The mtime and size of every file under the roots, outside hidden folders and folders the ignore rules skip.
 *
 * @param roots (string[]): the root directories.
 * @param patterns (string[]): extra ignore patterns, applied at each root after its ignore files.
 * @return (Map<string, string>): each file's path and its mtime and size.
 */
export function codeStamps(roots: string[], patterns: string[]): Map<string, string> {
  const found = new Map<string, string>();
  const extra = parseRules(patterns.join("\n"), "");
  const pending: [string, string, Rule[]][] = roots.map((root) => [root, "", [...SKIPPED_RULES]]);
  while (pending.length) {
    const [directory, rel, rules] = pending.pop()!;
    try {
      const entries = readdirSync(directory, { withFileTypes: true });
      const names = entries.map((entry) => entry.name);
      const local = [...rules, ...ignoreRules(directory, rel, names)[0]];
      for (const entry of entries) {
        const path = join(directory, entry.name);
        const child = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (!entry.name.startsWith(".") && !ignored([...local, ...extra], child, true)) {
            pending.push([path, child, local]);
          }
        } else if (entry.isFile()) {
          const info = statSync(path, { bigint: true });
          found.set(path, `${info.mtimeNs}:${info.size}`);
        }
      }
    } catch {}
  }
  return found;
}

/**
 * Index code, then poll its directories and index again when a file changes, yielding a line per changed file.
 *
 * @param graph (SelfGraph): the open graph.
 * @param directories (string[]): the roots.
 * @param o (CodeFlags): the command's flags; watch holds the seconds between polls, or true for 2.
 * @return (AsyncGenerator<string>): one line per file each run added, updated, or removed.
 */
export async function* watchCode(graph: SelfGraph, directories: string[], o: CodeFlags): AsyncGenerator<string> {
  const seconds = o.watch === true || o.watch === undefined ? 2 : o.watch;
  let seen: Map<string, string> | null = null;
  for (;;) {
    const found = codeStamps(directories, o.ignore);
    if (seen === null || seen.size !== found.size || [...found].some(([path, stamp]) => seen!.get(path) !== stamp)) {
      for (const entry of inserted(await graph.code.index(directories, codeOptions(o))).files) {
        if (entry.status !== "unchanged") yield changedLine(entry.status, entry.path, entry.source_diff);
      }
      seen = found;
    }
    await sleep(seconds * 1000);
  }
}

/**
 * Run the code index command: once, printing the result, or with --watch until interrupted, printing a line per change.
 *
 * @param cmd (Command): the command being run.
 * @param directories (string[]): the roots.
 * @param o (CodeFlags): the command's flags.
 */
async function codeCommand(cmd: { optsWithGlobals(): GlobalOptions }, directories: string[], o: CodeFlags) {
  if (o.watch !== undefined && directories.some((root) => remoteName(root) !== null)) {
    throw new ValidationError("watch requires local code roots", { field: "watch" });
  }
  if (o.watch === undefined) return emit(cmd, async (g) => inserted(await g.code.index(directories, codeOptions(o))));
  const graph = SelfGraph.connect(connectSettings(cmd));
  try {
    for await (const line of watchCode(graph, directories, o)) await writeOut(`${line}\n`);
  } finally {
    await graph.close();
  }
}

function paging<A extends unknown[], O extends OptionValues, G extends OptionValues>(cmd: Command<A, O, G>) {
  return cmd
    .option("--cursor <cursor>", "opaque cursor from a previous page's next_cursor")
    .option(
      "--limit <n>",
      "page size; pass the printed next_cursor as --cursor for the next page",
      intArg("--limit"),
      DEFAULT_PAGE_LIMIT,
    );
}

const callResolver = () =>
  new Option("--resolver <mode>", "entity resolution for this insert (default: the global --resolver)")
    .choices(RESOLVER_MODES)
    .argParser(choiceArg("--resolver", RESOLVER_MODES));

function entityCommands(program: Command<[], GlobalOptions>): void {
  const ent = program
    .command("entity")
    .description("create/get/list/find/evidence/merges/merge/unmerge/retype/update/delete entities");
  ent
    .command("create")
    .description("create an entity; fail if its id exists, except a placeholder is filled")
    .requiredOption("--name <name>")
    .requiredOption("--type <type>")
    .option("--id <id>")
    .option("--alias <alias>", "alias (repeatable)", collect, [])
    .option("--external-id <SYSTEM=ID>", "external id (repeatable)", collect, [])
    .option("--prop <KEY=VALUE>", `property (repeatable)${JSON_VALUE}`, collect, [])
    .action((o, cmd) =>
      emit(cmd, (g) =>
        g.entities.create(o.name, o.type, {
          id: o.id,
          aliases: listOrNull(o.alias),
          external_ids: o.externalId.length ? kv(o.externalId, "--external-id", true) : null,
          properties: kvOrNull(o.prop),
        }),
      ),
    );
  ent
    .command("get <id>")
    .description("print one entity")
    .action((id, _o, cmd) => emit(cmd, (g) => g.entities.get(id).then(found(g, "Entity", id))));
  paging(
    ent
      .command("list")
      .description("list entities, filtered by type or name")
      .option("--type <type>")
      .option("--name <name>", "exact, case-sensitive match on the current name")
      .option("--placeholder", "list only placeholders still waiting for their entity"),
  ).action((o, cmd) =>
    emit(cmd, (g) =>
      g.entities.list({
        type: o.type,
        name: o.name,
        cursor: o.cursor,
        limit: o.limit,
        placeholder: o.placeholder ? true : null,
      }),
    ),
  );
  ent
    .command("find [name]")
    .description("look up the entities a name, an alias, or an external id could mean")
    .option("--external-id <SYSTEM=ID>", "match this external id instead", collect, [])
    .option("--type <type>", "keep only this type")
    .option("--fuzzy", "also match similar names, as a fuzzy merge would")
    .option("--limit <n>", "most matches to return (default 10)", intArg("--limit"))
    .action((name, o, cmd) =>
      emit(cmd, (g) =>
        g.entities.find(name ?? null, {
          external_id: o.externalId.length ? kv(o.externalId, "--external-id", true) : null,
          type: o.type,
          fuzzy: Boolean(o.fuzzy),
          limit: o.limit,
        }),
      ),
    );
  paging(ent.command("evidence <id>").description("list the evidence supporting an entity")).action((id, o, cmd) =>
    emit(cmd, (g) => g.entities.evidence(id, { cursor: o.cursor, limit: o.limit })),
  );
  paging(ent.command("merges <id>").description("list the entities merged into an entity")).action((id, o, cmd) =>
    emit(cmd, (g) => g.entities.merges(id, { cursor: o.cursor, limit: o.limit })),
  );
  ent
    .command("merge <survivor> <absorbed>")
    .description("merge ABSORBED into SURVIVOR as entity resolution would")
    .action((survivor, absorbed, _o, cmd) => emit(cmd, (g) => g.entities.merge(survivor, absorbed)));
  ent
    .command("unmerge <id>")
    .description("reverse a merge by merge id")
    .action((id, _o, cmd) => emit(cmd, (g) => g.entities.unmerge(id)));
  ent
    .command("retype <id> <type>")
    .description("give one entity a new type and id, keeping its relations and history")
    .action((id, type, _o, cmd) => emit(cmd, (g) => g.entities.retype(id, type)));
  ent
    .command("update <id>")
    .description("change an entity's name, type, aliases, external ids, or properties")
    .option("--name <name>")
    .option("--type <type>", "change the type's case or spacing only; use entity retype for a new type")
    .option("--alias <alias>", "add an alias (repeatable)", collect, [])
    .option("--external-id <SYSTEM=ID>", "set an external id (repeatable)", collect, [])
    .option("--prop <KEY=VALUE>", `set property (repeatable)${JSON_VALUE}`, collect, [])
    .option("--remove-alias <alias>", "remove an alias (repeatable)", collect, [])
    .option("--remove-prop <KEY>", "remove a property (repeatable)", collect, [])
    .action((id, o, cmd) =>
      emit(cmd, (g) =>
        g.entities.update(id, {
          ...(o.name !== undefined && { name: o.name }),
          ...(o.type !== undefined && { type: o.type }),
          ...(o.alias.length && { aliases: o.alias }),
          ...(o.externalId.length && { external_ids: kv(o.externalId, "--external-id", true) }),
          ...(o.prop.length && { properties: kv(o.prop, "--prop") }),
          ...(o.removeAlias.length && { remove_aliases: o.removeAlias }),
          ...(o.removeProp.length && { remove_properties: o.removeProp }),
        }),
      ),
    );
  ent
    .command("delete <id>")
    .description("delete an entity with its relations, preferences, and decisions")
    .action((id, _o, cmd) => emit(cmd, (g) => g.entities.delete(id)));
}

function relationCommands(program: Command<[], GlobalOptions>): void {
  const rel = program
    .command("relation")
    .description("create/get/list/versions/evidence/update/certify/delete relations");
  rel
    .command("create <FROM> <TYPE> <TO>")
    .description("create a relation; fail if its current id exists, except a retired relation is reasserted")
    .option("--id <id>")
    .option("--prop <KEY=VALUE>", `property (repeatable)${JSON_VALUE}`, collect, [])
    .option("--event-time <iso>", `when the fact became true (${ISO})`, timeArg("event_time"))
    .option("--evidence <JSON>", EVIDENCE_HELP, collect, [])
    .addOption(contradictionOption())
    .action((from, type, to, o, cmd) =>
      emit(cmd, (g) =>
        g.relations.create(from, type, to, {
          id: o.id,
          properties: kvOrNull(o.prop),
          event_time: o.eventTime,
          evidence: evidenceOf(o.evidence) ?? [],
          contradiction: o.contradiction as ContradictionMode | undefined,
        }),
      ),
    );
  rel
    .command("get <id>")
    .description("print the current version of a relation")
    .action((id, _o, cmd) =>
      emit(cmd, (g) =>
        currentRelation(g, id, "use relation versions or relation list --include-invalidated").then(
          found(g, "Relation", id),
        ),
      ),
    );
  paging(
    rel
      .command("list")
      .description("list current relations, filtered by endpoint or type")
      .option("--from <id>")
      .option("--type <type>")
      .option("--to <id>")
      .option("--include-invalidated", "also list relations a contradiction retired")
      .option("--valid-from <iso>", `inclusive start of an event-time range (${ISO})`, timeArg("valid_from"))
      .option("--valid-to <iso>", `exclusive end of the event-time range (${ISO})`, timeArg("valid_to"))
      .addOption(validModeOption()),
  ).action((o, cmd) =>
    emit(cmd, (g) =>
      g.relations.list({
        from_entity: o.from,
        type: o.type,
        to_entity: o.to,
        cursor: o.cursor,
        limit: o.limit,
        include_invalidated: o.includeInvalidated === true,
        valid_from: o.validFrom,
        valid_to: o.validTo,
        valid_mode: o.validMode,
      }),
    ),
  );
  rel
    .command("versions <id>")
    .description("list every version of a relation, newest first")
    .option("--oldest-first", "list the oldest version first")
    .action((id, o, cmd) => emit(cmd, (g) => g.relations.versions(id, { newest_first: !o.oldestFirst })));
  paging(rel.command("evidence <id>").description("list the evidence supporting a relation")).action((id, o, cmd) =>
    emit(cmd, (g) => g.relations.evidence(id, { cursor: o.cursor, limit: o.limit })),
  );
  rel
    .command("update <id>")
    .description("make a new version with changed properties")
    .option("--set <KEY=VALUE>", `set property (repeatable)${JSON_VALUE}`, collect, [])
    .option("--prop <KEY=VALUE>", "alias of --set", collect, [])
    .option("--remove <KEY>", "remove property (repeatable; ignored if absent)", collect, [])
    .option("--remove-prop <KEY>", "alias of --remove", collect, [])
    .option("--event-time <iso>", `when the new version became true (${ISO})`, timeArg("event_time"))
    .option("--evidence <JSON>", `add ${EVIDENCE_HELP}`, collect, [])
    .action((id, o, cmd) =>
      emit(cmd, (g) =>
        g.relations.update(
          id,
          requireChanges({
            ...((o.set.length || o.prop.length) && { set_properties: kv([...o.set, ...o.prop], "--set") }),
            ...((o.remove.length || o.removeProp.length) && { remove_properties: [...o.remove, ...o.removeProp] }),
            ...(o.evidence.length && { evidence: evidenceOf(o.evidence) }),
            event_time: o.eventTime,
          }),
        ),
      ),
    );
  rel
    .command("certify <id>")
    .description("mark a current relation as verified, so nothing retires it automatically")
    .requiredOption("--by <name>", "who verified it")
    .action((id, o, cmd) => emit(cmd, (g) => g.relations.certify(id, { by: o.by })));
  rel
    .command("uncertify <id>")
    .description("remove a relation's certification")
    .action((id, _o, cmd) => emit(cmd, (g) => g.relations.uncertify(id)));
  rel
    .command("delete <id>")
    .description("delete a relation, its versions, and decision traces that use it as a step")
    .action((id, _o, cmd) => emit(cmd, (g) => g.relations.delete(id)));
}

function preferenceCommands(program: Command<[], GlobalOptions>): void {
  const pref = program.command("preference").description("create/get/list/versions/update/delete preferences");
  pref
    .command("create <subject> <key> <value>")
    .description("create a preference; fail if its id exists; retires its opposite stance")
    .option("--id <id>")
    .addOption(
      new Option("--stance <stance>")
        .choices(Stance.options)
        .argParser(choiceArg("--stance", Stance.options))
        .default(DEFAULT_STANCE),
    )
    .option("--about <id>", "entity id the preference is about")
    .option("--strength <x>", "strength", floatArg("--strength"))
    .option("--prop <KEY=VALUE>", `property (repeatable)${JSON_VALUE}`, collect, [])
    .option("--event-time <iso>", `when the preference became true (${ISO})`, timeArg("event_time"))
    .action((subject, key, value, o, cmd) =>
      emit(cmd, (g) =>
        g.preferences.create(subject, key, value, {
          id: o.id,
          stance: o.stance,
          about_entity: o.about,
          strength: o.strength,
          properties: kvOrNull(o.prop),
          event_time: o.eventTime,
        }),
      ),
    );
  pref
    .command("get <id>")
    .description("print the current version of a preference")
    .action((id, _o, cmd) => emit(cmd, (g) => g.preferences.get(id).then(found(g, "Preference", id))));
  paging(
    pref
      .command("list [subject]")
      .description("list current preferences, for one subject or all (omit subject)")
      .option("--key <key>")
      .addOption(
        new Option("--stance <stance>").choices(Stance.options).argParser(choiceArg("--stance", Stance.options)),
      ),
  ).action((subject, o, cmd) =>
    emit(cmd, (g) =>
      g.preferences.list(subject ?? null, { key: o.key, stance: o.stance, cursor: o.cursor, limit: o.limit }),
    ),
  );
  pref
    .command("update <id>")
    .description("make a new version with a changed strength or properties")
    .option("--strength <x>", "strength", floatArg("--strength"))
    .option("--prop <KEY=VALUE>", `set property (repeatable)${JSON_VALUE}`, collect, [])
    .option("--remove-prop <KEY>", "remove a property (repeatable)", collect, [])
    .option("--event-time <iso>", `when the new version became true (${ISO})`, timeArg("event_time"))
    .addOption(clearOption(PREFERENCE_CLEARABLE))
    .action((id, o, cmd) => {
      const changes = {
        ...(o.strength !== undefined && { strength: o.strength }),
        ...(o.prop.length && { properties: kv(o.prop, "--prop") }),
        ...(o.removeProp.length && { remove_properties: o.removeProp }),
        ...(o.eventTime !== undefined && { event_time: o.eventTime }),
        ...(o.clear.length && { clear: o.clear }),
      };
      return emit(cmd, (g) => g.preferences.update(id, requireChanges(changes)));
    });
  pref
    .command("versions <id>")
    .description("list every version of a preference, newest first")
    .option("--oldest-first", "list the oldest version first")
    .action((id, o, cmd) => emit(cmd, (g) => g.preferences.versions(id, { newest_first: !o.oldestFirst })));
  pref
    .command("delete <id>")
    .description("delete a preference and its versions")
    .action((id, _o, cmd) => emit(cmd, (g) => g.preferences.delete(id)));
}

function decisionCommands(program: Command<[], GlobalOptions>): void {
  const dec = program.command("decision").description("create/get/list/update/delete decision traces");
  dec
    .command("create <title>")
    .description("create a decision trace; fail if its id exists")
    .option("--step <relation-id>", "relation id, in order (repeatable; default no steps)", collect, [])
    .option("--id <id>")
    .option("--actor <id>", "actor entity id")
    .option("--summary <text>")
    .option("--rationale <text>")
    .option("--outcome <id>", "outcome entity id")
    .option("--alternative <id>", "alternative entity id (repeatable)", collect, [])
    .addOption(
      new Option("--status <status>")
        .choices(Status.options)
        .argParser(choiceArg("--status", Status.options))
        .default(DEFAULT_STATUS),
    )
    .option("--event-time <iso>", `when the decision was made (${ISO})`, timeArg("event_time"))
    .action((title, o, cmd) =>
      emit(cmd, (g) =>
        g.decisions.create(title, {
          steps: o.step,
          id: o.id,
          actor_entity: o.actor,
          summary: o.summary,
          rationale: o.rationale,
          outcome_entity: o.outcome,
          alternative_entities: o.alternative,
          status: o.status,
          event_time: o.eventTime,
        }),
      ),
    );
  dec
    .command("get <id>")
    .description("print one decision trace")
    .action((id, _o, cmd) => emit(cmd, (g) => g.decisions.get(id).then(found(g, "DecisionTrace", id))));
  paging(
    dec
      .command("list")
      .description("list decision traces, filtered by actor or status")
      .option("--actor <id>", "actor entity id")
      .addOption(
        new Option("--status <status>").choices(Status.options).argParser(choiceArg("--status", Status.options)),
      ),
  ).action((o, cmd) =>
    emit(cmd, (g) => g.decisions.list({ actor_entity: o.actor, status: o.status, cursor: o.cursor, limit: o.limit })),
  );
  dec
    .command("update <id>")
    .description("change a decision trace's fields or steps")
    .option("--title <text>")
    .option("--summary <text>")
    .option("--rationale <text>")
    .addOption(new Option("--status <status>").choices(Status.options).argParser(choiceArg("--status", Status.options)))
    .option("--step <relation-id>", "replace steps (repeatable, ordered; --clear steps empties them)", collect, [])
    .option("--actor <id>", "actor entity id")
    .option("--outcome <id>", "outcome entity id")
    .option("--alternative <id>", "replace alternative entity ids (repeatable)", collect, [])
    .option("--event-time <iso>", `when the decision was made (${ISO})`, timeArg("event_time"))
    .addOption(clearOption(DECISION_CLEARABLE))
    .action((id, o, cmd) => {
      const changes: Record<string, unknown> = {
        ...(o.title !== undefined && { title: o.title }),
        ...(o.summary !== undefined && { summary: o.summary }),
        ...(o.rationale !== undefined && { rationale: o.rationale }),
        ...(o.status !== undefined && { status: o.status }),
        ...(o.actor !== undefined && { actor_entity: o.actor }),
        ...(o.outcome !== undefined && { outcome_entity: o.outcome }),
        ...(o.step.length && { steps: o.step }),
        ...(o.alternative.length && { alternative_entities: o.alternative }),
        ...(o.eventTime !== undefined && { event_time: o.eventTime }),
        ...(o.clear.length && { clear: o.clear }),
      };
      return emit(cmd, (g) => g.decisions.update(id, requireChanges(changes)));
    });
  dec
    .command("delete <id>")
    .description("delete a decision trace")
    .action((id, _o, cmd) => emit(cmd, (g) => g.decisions.delete(id)));
}

/**
 * Add the prune criteria, --max-delete, and --apply to a prune or maintenance run command.
 *
 * @param cmd (Command): the subcommand.
 * @return (Command): the same command with the prune flags.
 */
function pruneFlags<A extends unknown[], O extends OptionValues, G extends OptionValues>(cmd: Command<A, O, G>) {
  return cmd
    .option("--min-relevance <n>", "remove items whose relevance is below this", floatArg("--min-relevance"))
    .option("--older-than <iso>", `remove items last touched before this (${ISO})`, timeArg("older_than"))
    .option("--type <type>", "only consider entities of this type (repeatable)", collect, [] as string[])
    .option("--relation-type <type>", "only consider relations of this type (repeatable)", collect, [] as string[])
    .option("--orphaned", "remove only entities nothing references", false)
    .option(
      "--retired-before <iso>",
      `remove relation versions retired before this (${ISO})`,
      timeArg("retired_before"),
    )
    .option("--include-certified", "also remove certified relations and the entities they connect", false)
    .option(
      "--max-delete <n>",
      "with --apply, fail with delete_limit and remove nothing when the plan lists more than N entities and relations, not counting cascaded preferences, decisions, or evidence (default none)",
      intArg("--max-delete"),
    )
    .option("--apply", "remove what the plan lists", false);
}

/**
 * The graph.maintenance.prune arguments a parsed prune or maintenance run command asks for.
 *
 * @param o (PruneFlags): the command's flags.
 * @return (PruneOptions): the prune arguments.
 */
function pruneArgs(o: PruneFlags): PruneOptions {
  return {
    min_relevance: o.minRelevance,
    older_than: o.olderThan,
    types: listOrNull(o.type),
    relation_types: listOrNull(o.relationType),
    orphaned: o.orphaned,
    retired_before: o.retiredBefore,
    include_certified: o.includeCertified,
    max_delete: o.maxDelete,
    dry_run: !o.apply,
  };
}

/**
 * Run maintenance now and then every interval, yielding a line per run and logging a run that fails.
 *
 * @param graph (SelfGraph): the open graph.
 * @param seconds (number): the seconds between runs.
 * @param options (PruneOptions): the prune flags given, before the scheduled defaults.
 * @return (AsyncGenerator<string>): one line per run that finished.
 */
export async function* maintenanceLoop(
  graph: SelfGraph,
  seconds: number,
  options: PruneOptions,
): AsyncGenerator<string> {
  const prune = scheduledPrune(options);
  for (;;) {
    let line: string | null = null;
    try {
      line = await maintain(graph, prune);
    } catch (exc) {
      log(`maintenance failed: ${summarizeError(exc)}`);
    }
    if (line !== null) yield line;
    await sleep(seconds * 1000);
  }
}

function maintenanceCommands(program: Command<[], GlobalOptions>): void {
  const mt = program.command("maintenance").description("decay (score relevance), prune, or deduplicate relations");
  mt.command("decay")
    .description("score every entity and relation by recency and frequency; prints them unless --apply")
    .option("--half-life-days <days>", "days after which recency halves", floatArg("--half-life-days"), 30)
    .option("--now <iso>", `reference time (${ISO}; default now)`, timeArg("now"))
    .option("--apply", "write the scores", false)
    .action((o, cmd) =>
      emit(cmd, (g) => g.maintenance.decay({ half_life_days: o.halfLifeDays, now: o.now, dry_run: !o.apply })),
    );
  pruneFlags(
    mt
      .command("prune")
      .description("remove low-relevance, old, or orphaned items and retired history; prints the plan unless --apply"),
  ).action((o, cmd) => emit(cmd, async (g) => surfaced(await g.maintenance.prune(pruneArgs(o)))));
  pruneFlags(
    mt
      .command("run")
      .description(
        "prune now and then every INTERVAL until interrupted, printing a line per run; with no prune criterion, " +
          "prunes orphans and history retired over 30d ago; plans only unless --apply",
      )
      .requiredOption(
        "--every <INTERVAL>",
        "time between runs, from 1m to 2w, such as 30m, 6h, or 1d",
        (value: string) => parseInterval(value, "every"),
      ),
  ).action(async (o, cmd) => {
    const graph = SelfGraph.connect(connectSettings(cmd));
    try {
      for await (const line of maintenanceLoop(graph, o.every, pruneArgs(o))) await writeOut(`${line}\n`);
    } finally {
      await graph.close();
    }
  });
  mt.command("dedupe-relations")
    .description("merge duplicate parallel relations; prints the plan unless --apply")
    .option("--apply", "merge the groups the plan lists", false)
    .action((o, cmd) => emit(cmd, (g) => g.maintenance.dedupeRelations({ dry_run: !o.apply })));
  mt.command("migrate-attributes")
    .description("migrate entity properties; prints the plan unless --apply")
    .argument("<type>", "entity type")
    .argument("<action>", "rename, drop, or default")
    .option("--from-key <key>")
    .option("--to-key <key>")
    .option("--key <key>")
    .option("--value <literal>", "literal default, parsed as JSON or text", "null")
    .option("--apply", "apply the migration", false)
    .action((type, action, o, cmd) =>
      emit(cmd, (g) =>
        g.maintenance.migrateAttributes(type, action, {
          from_key: o.fromKey,
          to_key: o.toKey,
          key: o.key,
          value: kv([`value=${o.value}`], "--value").value,
          dry_run: !o.apply,
        }),
      ),
    );
  mt.command("rename-type")
    .description("rename an entity or relation type; prints the plan unless --apply")
    .argument("<old>", "the type to rename")
    .argument("<new>", "the new type")
    .option("--relation", "rename a relation type instead of an entity type", false)
    .option("--apply", "rename what the plan lists", false)
    .action((old, type, o, cmd) =>
      emit(cmd, (g) =>
        g.maintenance.renameType(old, type, { kind: o.relation ? "relation" : "entity", dry_run: !o.apply }),
      ),
    );
  mt.command("duplicate-entities")
    .description("list groups of entities the default resolver would merge")
    .option("--type <type>", "only entities of this type and the types it may merge with")
    .option("--threshold <n>", "name similarity a pair needs (default 0.92)", floatArg("--threshold"))
    .option("--limit <n>", "most groups to return (default 100)", intArg("--limit"))
    .option(
      "--max-comparisons <n>",
      "fail with scan_too_large past this many same-type name and alias pairs (default none)",
      intArg("--max-comparisons"),
    )
    .action((o, cmd) =>
      emit(cmd, (g) =>
        g.maintenance.duplicateEntities({
          type: o.type,
          threshold: o.threshold,
          limit: o.limit,
          max_comparisons: o.maxComparisons,
        }),
      ),
    );
}

/**
 * Build the selfgraph command-line parser.
 *
 * @return (Command): the commander program.
 */
export function buildParser(): Command<[], GlobalOptions> {
  const program = new Program("selfgraph")
    .description(
      "Build and read a SelfGraph knowledge graph. Connection flags may come before or after the subcommand.",
    )
    .version(version, "-V, --version", "print the installed version")
    .addOption(
      new Option(
        "--store <store>",
        "backend: hydradb, neo4j, cypher, memgraph, falkordb, kuzu, ladybug, or sqlite (default $SELFGRAPH_STORE, else hydradb: this project's local node, or the server at --uri)",
      )
        .choices(STORES)
        .argParser(choiceArg("--store", STORES)),
    )
    .option(
      "--uri <uri>",
      "Bolt URI for neo4j/cypher/hydradb, host:port for falkordb, file path for kuzu, ladybug, or sqlite (default: one per project under ~/.selfgraph/projects)",
    )
    .option(
      "--auth <auth>",
      "'user:password', or a bare token (user neo4j); falkordb takes 'user:password' or a bare password for the default user; ignored by kuzu, ladybug, and sqlite",
    )
    .option(
      "--database <db>",
      "Bolt: database name (default: server default); FalkorDB: graph name (default selfgraph); ignored by kuzu, ladybug, and sqlite",
    )
    .option("--namespace <ns>", `graph namespace (default '${DEFAULT_SETTINGS.namespace}')`)
    .option("--llm-provider <provider>", "an AI SDK provider, e.g. anthropic, openai, google, ollama")
    .option("--llm-model <model>", "the model; a provider-prefixed one such as openai/gpt-4o-mini sets the provider")
    .option("--llm-api-key <key>")
    .option("--llm-api-key-env <name>", "environment variable holding the LLM key, which must be set")
    .option("--llm-tasks <path>", "LLM task settings as inline JSON or a JSON file")
    .option("--llm-base-url <url>")
    .option("--llm-timeout <seconds>", "seconds to wait for each LLM call (default 120)")
    .option("--llm-concurrency <n>", "chunks to extract at once, each running the enabled LLM passes (default 4)")
    .option(
      "--schema <path>",
      "schema JSON file applied to every insert and stored for the namespace, or inline JSON when it starts with '{'",
    )
    .option("--instructions <path>", "extraction instructions JSON file, or inline JSON when it starts with '{'")
    .option("--prompts <path>", "extraction prompt templates JSON file, or inline JSON when it starts with '{'")
    .addOption(
      new Option("--schema-mode <mode>", "default warn; strict needs --schema or a stored schema")
        .choices(SCHEMA_MODES)
        .argParser(choiceArg("--schema-mode", SCHEMA_MODES)),
    )
    .addOption(
      new Option("--resolver <mode>", "entity resolution on insert (default: by level)")
        .choices(RESOLVER_MODES)
        .argParser(choiceArg("--resolver", RESOLVER_MODES)),
    )
    .addOption(contradictionOption())
    .addOption(
      new Option("--level <level>", "sets every capability's default tier (default balanced)")
        .choices(LEVELS)
        .argParser(choiceArg("--level", LEVELS)),
    )
    .addOption(
      new Option("--max-tier <level>", "cost cap no capability climbs past (default max)")
        .choices(LEVELS)
        .argParser(choiceArg("--max-tier", LEVELS)),
    )
    .option(
      "--redact <value>",
      "mask private blocks and secrets in inserted text before it is stored or sent to the LLM: true (default), false, or a JSON list of extra regular expressions",
    )
    .option("--start-local", "start this project's local HydraDB node when none runs (default $SELFGRAPH_START_LOCAL)")
    .hook("preAction", (_program, action) => {
      const misspelt = misspeltEnv(settingsOf(action).llm_api_key_env);
      if (action.name() === "drop-namespace" && misspelt.length > 0) {
        const [name, meant] = misspelt[0]!;
        throw new ValidationError(`not dropping a namespace: ${misspeltEnvText(name, meant)}`, {
          code: "invalid_setting",
          field: meant.slice("SELFGRAPH_".length).toLowerCase(),
        });
      }
      for (const [name, meant] of misspelt) process.stderr.write(`warning: ${misspeltEnvText(name, meant)}\n`);
      if (action.name() !== "migrate") checkedSettings.set(action, checkSettings(settingsOf(action)));
    });

  program
    .command("init")
    .description("check the connection and create the store's indexes or constraints where the backend has them")
    .action((_o, cmd) =>
      emit(cmd, async (g) => {
        await g.initialize();
        const s = settingsOf(cmd);
        return { ok: true, store: resolvedKind(s), namespace: s.namespace };
      }),
    );
  program
    .command("version")
    .description("print the installed version")
    .action(() => writeOut(`${dumps({ selfgraph: version })}\n`));
  program
    .command("mcp")
    .description("run the MCP server over stdio or streamable HTTP; it honours the global options listed below")
    .addOption(
      new Option("--transport <transport>", "default stdio")
        .choices(MCP_TRANSPORTS)
        .argParser(choiceArg("--transport", MCP_TRANSPORTS)),
    )
    .option("--host <host>", "HTTP address to bind (default 127.0.0.1)")
    .option("--port <port>", "HTTP port (default 8765)")
    .option(
      "--token <token>",
      "bearer token every HTTP request must send (default $SELFGRAPH_MCP_TOKEN, else a random one printed on stderr)",
    )
    .option(
      "--read-only",
      "serve only the read tools and list_namespaces, plus use_namespace with --no-pin-namespace (default " +
        "$SELFGRAPH_READ_ONLY)",
    )
    .option(
      "--pin-namespace",
      "keep every session in --namespace: list only it and drop use_namespace and run_cypher (default " +
        "$SELFGRAPH_PIN_NAMESPACE, else on with --read-only)",
    )
    .option("--no-pin-namespace", "serve use_namespace and run_cypher even with --read-only")
    .option(
      "--allow-remote-code",
      "let index_code fetch remote git URLs as the server user (default $SELFGRAPH_ALLOW_REMOTE_CODE)",
    )
    .option(
      "--tools <profile>",
      "tool profile to serve: core, write, admin, or all (default $SELFGRAPH_TOOLS, else core)",
    )
    .option(
      "--maintenance-every <INTERVAL>",
      "prune in the background now and then every INTERVAL, from 1m to 2w, such as 6h (default " +
        "$SELFGRAPH_MAINTENANCE_EVERY, else never)",
    )
    .option(
      "--maintenance-prune <JSON>",
      "maintenance_prune arguments for each background run, as a JSON object (default $SELFGRAPH_MAINTENANCE_PRUNE; " +
        "with no criterion, orphans and history retired over 30d ago); plans only unless dry_run is false",
    )
    .configureHelp({ showGlobalOptions: true })
    .action(
      async (o: { transport?: string; host?: string; port?: string; token?: string } & MaintenanceOptions, cmd) => {
        if (o.transport !== "http") return runStdio(connectSettings(cmd), o);
        const server = await runHttp(connectSettings(cmd), o);
        const signal = await interrupted();
        await server.close();
        process.kill(process.pid, signal);
      },
    );
  program
    .command("install")
    .summary("add the MCP server to an agent's config")
    .description(
      "add the MCP server and memory instructions to an agent's config; the global options given here go into its env as SELFGRAPH_* variables",
    )
    .argument("[AGENT...]", `${AGENTS.join(", ")} (default: every agent whose config folder exists)`)
    .option("--global", "write the user-level config")
    .option("--dry-run", "print what would change and write nothing")
    .option(
      "--remove",
      "remove the selfgraph server, the Claude Code skill, and the memory instructions, and each file and skill folder left empty",
    )
    .option(
      "--tools <profile>",
      "tool profile the server serves: core, write, admin, or all (default: the entry's, else core)",
    )
    .option("--read-only", "serve only the read tools; an entry that already is stays read-only")
    .option("--force", "overwrite skill files edited since install wrote them")
    .configureHelp({ showGlobalOptions: true })
    .action(async (agents: string[], o, cmd) => {
      const settings = connectSettings(cmd);
      const { tools: _, ...given } = givenSettings(cmd, settings);
      const changes = planInstall(agents, {
        user: o.global === true,
        remove: o.remove === true,
        command: SERVER_COMMAND,
        args: SERVER_ARGS,
        settings: given,
        cwd: process.cwd(),
        home: homedir(),
        tools: o.tools === undefined ? null : settings.tools,
        readOnly: o.readOnly === true,
        force: o.force === true,
      });
      await writeOut(`${applyChanges(changes, o.dryRun === true).join("\n")}\n`);
      const remote = settings.uri && storeKind(settings) === "hydradb";
      if (changes.length && !o.remove && remote && !parseAuth(settings.auth)?.[1].trim())
        process.stderr.write(`warning: ${HYDRADB_INSTALL_WARNING}\n`);
    });
  program
    .command("llm")
    .description("configure LLM extraction")
    .command("enable <model> [AGENT...]")
    .description("install the LLM extra and merge settings into existing agent entries")
    .option("--api-key-env <name>", "environment variable holding the key", "SELFGRAPH_LLM_KEY")
    .option("--global", "write the user-level config")
    .option("--dry-run", "print what would change and write nothing")
    .action(async (model, agents: string[], o, cmd) => {
      const separator = model.indexOf("/");
      if (separator < 1 || separator === model.length - 1)
        throw new ValidationError("model must be provider/model", { field: "model" });
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(o.apiKeyEnv))
        throw new ValidationError("api_key_env must be an environment variable name", { field: "api_key_env" });
      const settings = {
        ...givenSettings(cmd),
        llm_provider: model.slice(0, separator),
        llm_model: model.slice(separator + 1),
        llm_api_key_env: o.apiKeyEnv,
      };
      const changes = planInstall(agents, {
        user: o.global === true,
        remove: false,
        command: SERVER_COMMAND,
        args: llmServerArgs(settingsFromEnv(settings)),
        settings,
        cwd: process.cwd(),
        home: homedir(),
        existingOnly: true,
      });
      if (!changes.length)
        throw new ValidationError("no existing selfgraph entry; run selfgraph install AGENT first", {
          field: "agents",
        });
      const preview = applyChanges(changes, true);
      await writeOut(`${(o.dryRun ? preview : preview.slice(0, -1)).join("\n")}\n`);
      if (!o.dryRun) {
        installLlm(settingsFromEnv(settings));
        await writeOut(`${applyChanges(changes, false).join("\n")}\n`);
      }
    });
  const schema = program
    .command("schema")
    .summary("print the active schema, or import or export a Neo4j graph schema")
    .description(
      "schema: print the active schema (--schema FILE), or null\n" +
        "schema import [--from neo4j] FILE: convert a Neo4j graph schema\n" +
        "schema codegen FILE: generate TypeScript models from schema JSON\n" +
        "schema from-tables FILE: draft a schema from table metadata without reading rows or opening a connection\n" +
        "schema export [--to neo4j|ossie]: print the active schema as a Neo4j graph schema or an Apache Ossie ontology\n" +
        "schema suggest [--extend] [--min-count N] [--format selfgraph|neo4j]: suggest a schema from the stored types",
    )
    .action((_o, cmd) =>
      emit(cmd, async (g) => {
        if (g.schema === null) await g.initialize();
        if (g.schema === null) process.stderr.write(`note: ${NO_SCHEMA}\n`);
        return g.schema;
      }),
    );
  schema
    .command("codegen <path>")
    .description("generate TypeScript models from schema JSON, or '-' for stdin")
    .action((path, _o, cmd) => {
      connectSettings(cmd);
      return writeOut(generateSchemaTypes(readJson(path) as Schema));
    });
  schema
    .command("from-tables <path>")
    .description("draft a schema from table metadata JSON, or '-' for stdin")
    .action((path, _o, cmd) => {
      connectSettings(cmd);
      return writeOut(`${dumps(fromTables(readJson(path) as object[]))}\n`);
    });
  schema
    .command("import <path>")
    .description("convert a Neo4j graph schema JSON file, or '-' for stdin, and print it")
    .addOption(
      new Option("--from <format>", "the source format")
        .choices(["neo4j"])
        .argParser(choiceArg("--from", ["neo4j"]))
        .default("neo4j"),
    )
    .action((path, _o, cmd) =>
      emit(cmd, async () => {
        const data = readJson(path);
        if (
          isPlainObject(data) &&
          ("entities" in data || "relations" in data) &&
          !NEO4J_KEYS.some((key) => key in data)
        ) {
          throw new ValidationError(
            `${pyRepr(path)} looks like a SelfGraph schema, not a Neo4j one; pass it as --schema instead`,
          );
        }
        return fromNeo4jOntology(data);
      }),
    );
  schema
    .command("export")
    .description("print the active schema (--schema) as a Neo4j graph schema or Ossie ontology")
    .addOption(
      new Option("--to <format>", "the target format")
        .choices(["neo4j", "ossie"])
        .argParser(choiceArg("--to", ["neo4j", "ossie"]))
        .default("neo4j"),
    )
    .action((o, cmd) =>
      emit(cmd, async (g) => {
        if (g.schema === null) await g.initialize();
        if (g.schema === null)
          throw new ValidationError(`no schema to export; ${NO_SCHEMA}`, { code: "schema_required" });
        return o.to === "ossie" ? toOssie(g.schema) : toNeo4jOntology(g.schema);
      }),
    );
  schema
    .command("suggest")
    .description("suggest a schema from the types, properties, and endpoints stored")
    .option("--extend", "print only what the active schema (--schema) lacks")
    .option("--min-count <n>", "fewest items a type or property needs (default 1)", intArg("--min-count"), 1)
    .addOption(
      new Option("--format <format>", "the output format")
        .choices(["selfgraph", "neo4j"])
        .argParser(choiceArg("--format", ["selfgraph", "neo4j"]))
        .default("selfgraph"),
    )
    .action((o, cmd) =>
      emit(cmd, async (g) => {
        const suggested = await g.suggestSchema({ extend: o.extend === true, min_count: o.minCount });
        return o.format === "neo4j" ? toNeo4jOntology(suggested) : suggested;
      }),
    );
  program
    .command("readiness")
    .description(
      "check the store is reachable and the namespace holds data, with counts and lint; exits 1 when not ready",
    )
    .action((_o, cmd) =>
      emit(cmd, async (g) => {
        const report = await g.readiness();
        return checked(report, report.ready);
      }),
    );
  program
    .command("namespaces")
    .description("list the store's namespaces that hold data, with counts, and the active one")
    .action((_o, cmd) => emit(cmd, (g) => namespaceListing(g)));
  program
    .command("drop-namespace")
    .description("delete everything the active namespace stores, history, tombstones, and schema included")
    .requiredOption("--yes", "confirm the drop, which cannot be undone")
    .action((_o, cmd) => emit(cmd, async (g) => ({ namespace: g.namespace, ...(await g.dropNamespace()) })));
  program
    .command("migrate")
    .description(
      "copy every namespace of a Kuzu or SQLite graph file, history included, into this project's HydraDB node; ignores the store settings",
    )
    .option(
      "--from <path>",
      "the Kuzu or SQLite file (default: this project's SQLite file, else its Kuzu file, else ~/.selfgraph/default.kuzu)",
    )
    .option(
      "--to <path>",
      "a new or empty SQLite file to copy into instead of HydraDB, or the LadybugDB file with --to-store ladybug",
    )
    .addOption(
      new Option(
        "--to-store <store>",
        "ladybug copies into a new or empty LadybugDB file (default: this project's) instead",
      )
        .choices(MIGRATE_STORES)
        .argParser(choiceArg("--to-store", MIGRATE_STORES)),
    )
    .action(async (o, cmd) => {
      const start = switchSetting(settingsOf(cmd).start_local, "start_local");
      await writeOut(`${dumps(await migrateGraph(o.from, o.to, start, o.toStore))}\n`);
    });
  program
    .command("check-answerable <question...>")
    .description("judge whether the graph holds what a question asks about; words join into one")
    .option("--term <phrase>", "a key phrase to check instead of the question's words (repeatable)", collect, [])
    .option("--as-of <iso>", `judge the graph as of this time (${ISO})`, timeArg("as_of"))
    .option("--known-at <iso>", `judge only what the graph held at this time (${ISO})`, timeArg("known_at"))
    .option("--depth <n>", "most hops between matched entities", intArg("--depth"), 3)
    .action((words, o, cmd) =>
      emit(cmd, (g) =>
        g.checkAnswerable(words.join(" "), {
          terms: o.term.length ? o.term : null,
          as_of: o.asOf,
          known_at: o.knownAt,
          depth: o.depth,
        }),
      ),
    );
  const exporter = program.command("export").description("export the graph");
  exporter
    .command("obsidian <directory>")
    .description("write the namespace as an Obsidian vault of Markdown notes into DIRECTORY")
    .option(
      "--force",
      "write into a non-empty DIRECTORY, overwriting notes of the same name and removing the notes an earlier export wrote that this one does not",
    )
    .action((directory: string, o, cmd) => emit(cmd, (g) => exportObsidian(g, directory, o.force === true)));
  exporter
    .command("facts [file]")
    .description("write the namespace's current state as insert facts JSON to FILE, or '-' or none for stdout")
    .action((file: string | undefined, _o, cmd) =>
      emit(cmd, async (g) => {
        const facts = await g.exportFacts();
        if (file === undefined || file === "-") return facts;
        try {
          writeFileSync(file, `${dumps(facts)}\n`, "utf8");
        } catch (exc) {
          throw new ValidationError(`cannot write the facts to ${pyRepr(file)}: ${writeError(exc)}`, { field: "file" });
        }
        return { file, ...Object.fromEntries(Object.entries(facts).map(([key, items]) => [key, items.length])) };
      }),
    );
  exporter
    .command("snapshot [file]")
    .description(
      "write every stored row of the namespace, history included, as JSONL to FILE, or '-' or none for stdout",
    )
    .action((file: string | undefined, _o, cmd) =>
      emit(cmd, async (g) => {
        const rows = await g.exportSnapshot();
        const text = rows.map((row) => pyJsonDumps(row, { sortKeys: true, ensureAscii: false })).join("\n");
        if (file === undefined || file === "-") return new Text(text);
        try {
          writeFileSync(file, `${text}\n`, "utf8");
        } catch (exc) {
          throw new ValidationError(`cannot write the snapshot to ${pyRepr(file)}: ${writeError(exc)}`, {
            field: "file",
          });
        }
        const count = (kind: string) => rows.filter((row) => row.kind === kind).length;
        return { file, nodes: count("node"), edges: count("edge") };
      }),
    );
  program
    .command("import")
    .description("restore an export")
    .command("snapshot <file>")
    .description("restore snapshot JSONL from FILE ('-' for stdin) into an empty namespace")
    .action((file: string, _o, cmd) =>
      emit(cmd, async (g) => {
        const rows = readText(file)
          .split("\n")
          .map((line, i) => [line, i + 1] as const)
          .filter(([line]) => line.trim())
          .map(([line, n]) => parseJson(line, ` in ${pyRepr(file)} line ${n}`, "file"));
        return { file, ...(await g.importSnapshot(rows as Record<string, unknown>[])) };
      }),
    );
  maintenanceCommands(program);
  program
    .command("query <cypher>")
    .description("run one raw Cypher statement; it can write and is not scoped to the namespace")
    .addHelpText("after", QUERY_EXAMPLES)
    .option("--param <KEY=VALUE>", `query parameter (repeatable)${JSON_VALUE}`, collect, [])
    .action((cypher, o, cmd) => emit(cmd, (g) => checkedCypher(g, cypher, bindParams(cypher, kv(o.param, "--param")))));
  program
    .command("diff")
    .description("list stored changes by known time, in (since, until]")
    .requiredOption("--since <iso>", `exclusive known-time lower bound (${ISO})`, timeArg("since"))
    .option("--until <iso>", `inclusive known-time upper bound (${ISO}; default now)`, timeArg("until"))
    .option("--entity <id>", "list only the changes that involve this entity id")
    .option("--timeline", "list the changes as one time-ordered list of events")
    .option("--limit <n>", "most changes per page, in timeline order (default: all of them)", intArg("--limit"))
    .option("--cursor <cursor>", "next_cursor of the previous page (same --since and --entity)")
    .option("--json", "print structured changes instead of a summary")
    .action((o, cmd) =>
      emit(cmd, async (g) => {
        const result = await g.diff(o.since, o.until, { entity: o.entity, cursor: o.cursor, limit: o.limit });
        const events = o.timeline ? diffTimeline(result) : null;
        if (o.json && events !== null && (o.limit !== undefined || o.cursor !== undefined)) {
          return diffTimelineView(result);
        }
        if (o.json) return events ?? result;
        const lines = [`Changes (${toIso(result.since)}, ${toIso(result.until)}]`];
        lines.push(...result.limitations.map((limitation) => `Note: ${limitation}`));
        const more = result.next_cursor === null ? [] : [`Next cursor: ${result.next_cursor}`];
        if (events !== null) return new Text([...lines, ...events.map(timelineLine), ...more].join("\n"));
        for (const e of result.entities_created) lines.push(`+ entity ${e.id}`);
        for (const [mark, relations] of [
          ["+", result.relations_added],
          ["~", result.relations_revised],
        ] as const) {
          for (const r of relations)
            lines.push(
              `${mark} relation ${r.id} revision ${r.revision}: ${r.from_entity} -[${r.type}]-> ${r.to_entity}`,
            );
        }
        for (const r of result.relations_retired)
          lines.push(
            `- relation ${r.id}: ${r.from_entity} -[${r.type}]-> ${r.to_entity} invalidated_by=${r.invalidated_by ?? "None"}`,
          );
        for (const [action, relations] of [
          ["certified", result.relations_certified],
          ["uncertified", result.relations_uncertified],
        ] as const) {
          for (const r of relations) lines.push(`* ${action} relation ${r.id} revision ${r.revision}`);
        }
        for (const [mark, preferences] of [
          ["+", result.preferences_added],
          ["~", result.preferences_revised],
        ] as const) {
          for (const p of preferences)
            lines.push(
              `${mark} preference ${p.id} revision ${p.revision}: ${p.subject_entity} ${p.key} -> ${p.value_entity}`,
            );
        }
        for (const p of result.preferences_retired)
          lines.push(
            `- preference ${p.id}: ${p.subject_entity} ${p.key} -> ${p.value_entity} invalidated_by=${p.invalidated_by ?? "None"}`,
          );
        for (const [mark, decisions] of [
          ["+", result.decisions_created],
          ["~", result.decisions_updated],
        ] as const) {
          for (const d of decisions) lines.push(`${mark} decision ${d.id}: ${d.title}`);
        }
        for (const m of result.entities_merged) lines.push(`+ merge ${m.id}: ${m.absorbed_id} into ${m.survivor_id}`);
        for (const m of result.entities_unmerged)
          lines.push(`- merge ${m.id}: ${m.absorbed_id} out of ${m.survivor_id}`);
        for (const v of result.source_versions_added) lines.push(`+ source ${v.source_id} version ${v.id}`);
        for (const t of result.entities_deleted) lines.push(`x entity ${t.id} (${t.cause})`);
        for (const t of result.relations_deleted)
          lines.push(`x relation ${t.id} (${t.cause}): ${t.from_entity} -[${t.type}]-> ${t.to_entity}`);
        lines.push(
          `${result.entities_created.length} entities created, ${result.relations_added.length} relations added, ` +
            `${result.relations_revised.length} revised, ${result.relations_retired.length} retired, ` +
            `${result.relations_certified.length} certified, ${result.relations_uncertified.length} uncertified, ` +
            `${result.preferences_added.length} preferences added, ${result.preferences_revised.length} revised, ` +
            `${result.preferences_retired.length} retired, ` +
            `${result.decisions_created.length} decisions created, ${result.decisions_updated.length} updated, ` +
            `${result.entities_merged.length} merges, ${result.entities_unmerged.length} unmerges, ` +
            `${result.source_versions_added.length} source versions added, ` +
            `${result.entities_deleted.length} entities deleted, ${result.relations_deleted.length} relations deleted`,
        );
        return new Text([...lines, ...more].join("\n"));
      }),
    );
  program
    .command("retrieve [query...]")
    .description("retrieve graph context for a query; unquoted words join into one query")
    .option("--entity <id>", "start from this entity id instead of a query (repeatable)", collect, [])
    .addOption(
      new Option("--strategy <s>", "traversal order, or ppr for PageRank ranking")
        .choices(STRATEGIES)
        .argParser(choiceArg("--strategy", STRATEGIES)),
    )
    .addOption(
      new Option("--seeds <tier>", "seeding tier (default: the level's)")
        .choices(SEED_TIERS)
        .argParser(choiceArg("--seeds", SEED_TIERS)),
    )
    .addOption(
      new Option("--rerank <tier>", "reranking tier (default: the level's)")
        .choices(RERANK_TIERS)
        .argParser(choiceArg("--rerank", RERANK_TIERS)),
    )
    .option("--depth <n>", "traversal hops", intArg("--depth"), RETRIEVE_DEFAULTS.depth)
    .option("--k <n>", "seed count", intArg("--k"), RETRIEVE_DEFAULTS.k)
    .option("--max-nodes <n>", "entity cap", intArg("--max-nodes"), RETRIEVE_DEFAULTS.max_nodes)
    .option("--budget-tokens <n>", "context budget", intArg("--budget-tokens"), RETRIEVE_DEFAULTS.budget_tokens)
    .option("--as-of <iso>", `read the graph as of this time (${ISO})`, timeArg("as_of"))
    .option("--known-at <iso>", `read only what the graph held at this time (${ISO})`, timeArg("known_at"))
    .option("--valid-from <iso>", `inclusive start of an event-time range (${ISO})`, timeArg("valid_from"))
    .option("--valid-to <iso>", `exclusive end of the event-time range (${ISO})`, timeArg("valid_to"))
    .addOption(validModeOption())
    .option("--at-commit <SHA>", AT_COMMIT)
    .option("--skip-hubs", "do not walk through entities with 50 or more relations")
    .option("--context-format <name>", `context format: ${CONTEXT_FORMATS.join(", ")}`, "prompt")
    .option("--context-only", "print only the context text, not the JSON result")
    .option("--numbered", "number each context record and list them in evidence")
    .action((words, o, cmd) =>
      emit(cmd, async (g) => {
        const result = await g.retrieve(words.length ? words.join(" ") : null, {
          entity_ids: listOrNull(o.entity),
          strategy: o.strategy,
          depth: o.depth,
          k: o.k,
          max_nodes: o.maxNodes,
          budget_tokens: o.budgetTokens,
          as_of: o.asOf,
          known_at: o.knownAt,
          valid_from: o.validFrom,
          valid_to: o.validTo,
          valid_mode: o.validMode,
          at_commit: o.atCommit,
          seeds: o.seeds,
          skip_hubs: o.skipHubs === true,
          numbered: o.numbered === true,
          rerank: o.rerank,
          context_format: o.contextFormat as ContextFormat,
        });
        return o.contextOnly ? new Text(result.context) : result;
      }),
    );
  program
    .command("check-citations")
    .description("check an answer's [n] citations against retrieve --numbered evidence; exits 1 when not ok")
    .argument("<ANSWER_FILE>", "the answer text file, or - for stdin")
    .requiredOption("--evidence <file>", "the JSON that retrieve --numbered printed")
    .action((file, o) => {
      const report = checkCitations(readText(file), readJson(o.evidence));
      return writeOut(`${dumps(checked(report, report.ok))}\n`);
    });
  program
    .command("search <query...>")
    .description("rank the entities and passages matching a query; unquoted words join")
    .option("--type <type>", "keep only entities of this type (repeatable)", collect, [])
    .addOption(
      new Option("--kind <kind>", "return only entities or only passages")
        .choices(KINDS)
        .argParser(choiceArg("--kind", KINDS)),
    )
    .option("--k <n>", "most hits", intArg("--k"), RETRIEVE_DEFAULTS.k)
    .addOption(
      new Option("--seeds <tier>", "seeding tier (default: the level's)")
        .choices(SEED_TIERS)
        .argParser(choiceArg("--seeds", SEED_TIERS)),
    )
    .addOption(
      new Option("--rerank <tier>", "reranking tier (default: the level's)")
        .choices(RERANK_TIERS)
        .argParser(choiceArg("--rerank", RERANK_TIERS)),
    )
    .option("--as-of <iso>", `read the graph as of this time (${ISO})`, timeArg("as_of"))
    .option("--known-at <iso>", `read only what the graph held at this time (${ISO})`, timeArg("known_at"))
    .option("--valid-from <iso>", `inclusive start of an event-time range (${ISO})`, timeArg("valid_from"))
    .option("--valid-to <iso>", `exclusive end of the event-time range (${ISO})`, timeArg("valid_to"))
    .addOption(validModeOption())
    .action((words, o, cmd) =>
      emit(cmd, (g) =>
        g.search(words.join(" "), {
          types: listOrNull(o.type),
          kinds: o.kind ? [o.kind] : null,
          k: o.k,
          seeds: o.seeds,
          rerank: o.rerank,
          as_of: o.asOf,
          known_at: o.knownAt,
          valid_from: o.validFrom,
          valid_to: o.validTo,
          valid_mode: o.validMode,
        }),
      ),
    );
  program
    .command("neighbors <id>")
    .description("list the entities within --depth hops of an entity, nearest first")
    .option("--depth <n>", `hops to walk, 1 to ${MAX_DEPTH}`, intArg("--depth"), NEIGHBORS_DEFAULTS.depth)
    .addOption(directionOption())
    .option("--type <type>", "follow only relations of this type (repeatable)", collect, [])
    .option("--as-of <iso>", `walk the graph as of this time (${ISO})`, timeArg("as_of"))
    .option("--known-at <iso>", `walk only what the graph held at this time (${ISO})`, timeArg("known_at"))
    .option("--valid-from <iso>", `inclusive start of an event-time range (${ISO})`, timeArg("valid_from"))
    .option("--valid-to <iso>", `exclusive end of the event-time range (${ISO})`, timeArg("valid_to"))
    .addOption(validModeOption())
    .option("--at-commit <SHA>", AT_COMMIT)
    .option("--limit <n>", "most entities to return", intArg("--limit"), NEIGHBORS_DEFAULTS.limit)
    .addOption(formatOption())
    .action((id, o, cmd) =>
      emit(cmd, async (g) =>
        drawn(
          await g.neighbors(id, {
            depth: o.depth,
            direction: o.direction,
            types: listOrNull(o.type),
            limit: o.limit,
            as_of: o.asOf,
            known_at: o.knownAt,
            valid_from: o.validFrom,
            valid_to: o.validTo,
            valid_mode: o.validMode,
            at_commit: o.atCommit,
          }),
          o.format,
        ),
      ),
    );
  program
    .command("path <FROM> <TO>")
    .description("find one shortest path between two entities")
    .option("--max-depth <n>", `most hops, 1 to ${MAX_DEPTH}`, intArg("--max-depth"), PATH_DEFAULTS.max_depth)
    .addOption(directionOption())
    .option("--type <type>", "follow only relations of this type (repeatable)", collect, [])
    .option("--as-of <iso>", `walk the graph as of this time (${ISO})`, timeArg("as_of"))
    .option("--known-at <iso>", `walk only what the graph held at this time (${ISO})`, timeArg("known_at"))
    .addOption(formatOption())
    .action((fromId, toId, o, cmd) =>
      emit(cmd, async (g) =>
        drawn(
          await g.findPath(fromId, toId, {
            max_depth: o.maxDepth,
            direction: o.direction,
            types: listOrNull(o.type),
            as_of: o.asOf,
            known_at: o.knownAt,
          }),
          o.format,
        ),
      ),
    );

  const insert = program
    .command("upsert")
    .alias("insert")
    .description("upsert text or facts; insert is a compatibility alias");
  insert
    .command("text <text>")
    .description("extract and upsert facts from text (LLM if configured, else regex); text '-' reads stdin")
    .option("--source-id <id>")
    .option("--event-time <iso>", `when the text's facts became true (${ISO})`, timeArg("event_time"))
    .option(
      "--metadata <JSON|KEY=VALUE>",
      `source metadata: a JSON object, or KEY=VALUE pairs (repeatable)${JSON_VALUE}`,
      collect,
      [],
    )
    .option("--replace-source", "the text replaces --source-id's earlier versions: retire relations only they stated")
    .option("--facts <path>", "a facts JSON file to store with the text instead of extracting, or '-' for stdin")
    .addOption(chunkingOption())
    .addOption(callResolver())
    .addOption(contradictionOption())
    .action((text, o, cmd) =>
      emit(cmd, (g) =>
        g.insert
          .text(text === "-" ? readText("-") : text, {
            source_id: o.sourceId,
            event_time: o.eventTime,
            metadata: metadataOf(o.metadata),
            resolver: (o.resolver as ResolverMode | undefined) ?? null,
            contradiction: o.contradiction as ContradictionMode | undefined,
            replace_source: o.replaceSource === true,
            chunking: o.chunking,
            facts: o.facts === undefined ? undefined : (readJson(o.facts, "facts") as FactsInput),
          })
          .then(inserted),
      ),
    );
  insert
    .command("facts")
    .description("idempotently upsert ready facts (JSON file or '-' for stdin)")
    .argument("<path>", "the facts JSON file, or '-' to read it from stdin")
    .option("--source-id <id>")
    .option(
      "--event-time <iso>",
      `default event time for relations, preferences, and decisions without their own (${ISO})`,
      timeArg("event_time"),
    )
    .option("--placeholders", "store a placeholder for an entity reference not yet in the graph instead of failing")
    .addOption(callResolver())
    .addOption(contradictionOption())
    .action((path, o, cmd) =>
      emit(cmd, (g) =>
        g.insert
          .facts(readJson(path) as FactsInput, {
            source_id: o.sourceId,
            event_time: o.eventTime,
            resolver: (o.resolver as ResolverMode | undefined) ?? null,
            contradiction: o.contradiction as ContradictionMode | undefined,
            placeholders: Boolean(o.placeholders),
          })
          .then(inserted),
      ),
    );

  program
    .command("sync <directory>")
    .description(
      "sync a folder of text files into the graph, extracting only the files that changed; exits 1 when a source failed",
    )
    .option(
      "--glob <PATTERN>",
      "files to sync, relative to DIRECTORY (repeatable; default **/*.md and **/*.txt)",
      collect,
      [],
    )
    .option(
      "--remove-missing",
      "retire the sources of files gone since an earlier sync of DIRECTORY, whatever --glob matches: relations only they stated are invalidated",
    )
    .option("--force", "extract every file again, even when its text and extraction settings are unchanged")
    .option(
      "--watch [SECONDS]",
      "keep polling DIRECTORY every SECONDS (default 2) and sync what changed, until interrupted",
      secondsArg,
    )
    .option(
      "--full-result",
      "print each insert result in full instead of the first 50 ids of each list and their counts",
    )
    .addOption(chunkingOption())
    .addOption(callResolver())
    .addOption(contradictionOption())
    .action((directory, o, cmd) => syncCommand(cmd, directory, o));

  const codeGroup = program.command("code").description("index source code into the graph, or follow its calls");
  const code = codeGroup
    .command("index <DIRECTORY...>")
    .description(
      "parse source files into files, declarations, module references, and call sites; unchanged files cost no write",
    )
    .option("--ref <REF>", "branch, tag or commit for remote roots")
    .option("--language <LANGUAGE>", "index only this language id (repeatable)", collect, [])
    .option("--ignore <PATTERN>", "extra ignore pattern in .gitignore syntax (repeatable)", collect, [])
    .option(
      "--keep-missing",
      "keep every file indexed before that this run did not index, not only the ones skipped for their language or grammar",
    );
  for (const [key, value] of Object.entries(CODE_LIMITS)) {
    const flag = `--limit-${key.replaceAll("_", "-")}`;
    code.option(`${flag} <N>`, `${key} limit (default ${value})`, intArg(flag));
  }
  code
    .option(
      "--watch [SECONDS]",
      "keep polling the directories every SECONDS (default 2) and index again when a file changes",
      secondsArg,
    )
    .action((directories: string[], o: CodeFlags, cmd) => codeCommand(cmd, directories, o));
  codeGroup
    .command("impact [id]")
    .description("follow CALLS and CONSTRUCTS, into constructors, from a code entity transitively, nearest first")
    .option("--diff <RANGE>", "start from the declarations that git diff RANGE changes")
    .option("--since <REF>", "start from the declarations changed since REF: --diff REF...HEAD")
    .option("--out", "follow what it reaches instead of what reaches it")
    .option("--depth <n>", "most hops (default: until nothing new is reached)", intArg("--depth"))
    .option("--type <type>", "follow this relation type instead (repeatable)", collect, [])
    .option("--limit <n>", "most entities to return", intArg("--limit"), IMPACT_DEFAULTS.limit)
    .option("--as-of <iso>", `walk the graph as of this time (${ISO})`, timeArg("as_of"))
    .option("--known-at <iso>", `walk only what the graph held at this time (${ISO})`, timeArg("known_at"))
    .option("--at-commit <SHA>", AT_COMMIT)
    .action((id: string | undefined, o, cmd) =>
      emit(cmd, (g) => {
        if ([id, o.diff, o.since].filter((v) => v === undefined).length !== 2) {
          throw new ValidationError("code impact takes an id, --diff, or --since, exactly one of them", {
            field: "id",
          });
        }
        const options: CodeImpactOptions = {
          direction: o.out === true ? "out" : "in",
          types: listOrNull(o.type),
          max_depth: o.depth ?? null,
          limit: o.limit,
          as_of: o.asOf,
          known_at: o.knownAt,
          at_commit: o.atCommit,
        };
        if (id !== undefined) return g.code.impact(id, options);
        const [revisions, field] = o.since === undefined ? [o.diff!, "diff"] : [`${o.since}...HEAD`, "since"];
        return g.code.changeImpact(gitDiff(revisions, field), options);
      }),
    );

  codeGroup
    .command("commits [DIRECTORY...]")
    .description("record the commits of a git folder as sources linked to the code they change")
    .option("--revisions <RANGE>", "revision or range git log takes (default HEAD)", "HEAD")
    .option("--limit <n>", "most commits to read per root, newest first (default 100)", intArg("--limit"), 100)
    .option("--pr-number <n>", "number of a pull request that includes the commits read", intArg("--pr-number"))
    .option("--pr-title <TITLE>", "title of that pull request")
    .option("--pr-body <TEXT>", "description of that pull request", "")
    .action((directories: string[], o, cmd) =>
      emit(cmd, async (g) => {
        const pull =
          o.prNumber === undefined && o.prTitle === undefined && !o.prBody
            ? null
            : { number: o.prNumber ?? null, title: o.prTitle ?? null, body: o.prBody };
        const options = { revisions: o.revisions, limit: o.limit, pull_request: pull };
        const result = inserted(await g.code.commits(directories.length ? directories : ["."], options));
        const passed = result.sources.every((source) => source.status !== "failed");
        return boundedSync(toJsonable(checked(result, passed)) as Record<string, unknown>, false);
      }),
    );

  codeGroup
    .command("hook")
    .description("keep the code graph fresh on commit, merge, and checkout")
    .command("install")
    .summary("add or remove the git hooks")
    .description(
      "write post-commit, post-merge, and post-checkout hooks in this git repository that run code index in the " +
        "background with the global options given here",
    )
    .argument("[DIRECTORY...]", "roots to index (default: this folder)")
    .option("--remove", "remove the selfgraph lines, and each hook left empty")
    .option("--commits", "also record the roots' commits with code commits")
    .configureHelp({ showGlobalOptions: true })
    .action(async (directories: string[], o, cmd) => {
      const changes = planHooks(directories, {
        remove: o.remove === true,
        commits: o.commits === true,
        command: hookCommand(process.argv[1] ?? ""),
        settings: givenSettings(cmd),
      });
      const lines = applyHooks(changes);
      if (lines.length) await writeOut(`${lines.join("\n")}\n`);
    });

  entityCommands(program);
  relationCommands(program);
  preferenceCommands(program);
  decisionCommands(program);
  return program;
}

/**
 * Format an error for stderr: the code and message, the command, the field at fault, the hint, and both links.
 *
 * @param exc (SelfGraphError): the error.
 * @param command (string): the command that failed, such as "selfgraph relation certify".
 * @return (string): the lines.
 */
function errorText(exc: SelfGraphError, command: string): string {
  return [
    `error[${exc.code}]: ${surfaceHint(exc.message).trimEnd()}`,
    `command: ${command}`,
    ...(exc.field === undefined ? [] : [`field: ${exc.field}`]),
    `hint: ${exc.hint}`,
    `docs: ${exc.docs}`,
    `agent guide: ${exc.agentGuide}`,
  ].join("\n");
}

/**
 * Print a library diagnostic on stderr, with a warning code's hint the first time the code appears.
 *
 * @return ((message: string) => void): the logger.
 */
function stderrLogger(): (message: string) => void {
  const hinted = new Set<string>();
  return (message) => {
    const code = message.split(": ")[0]!;
    const hint = hinted.has(code) || WARNING_HINTS[code] === undefined ? "" : `\nhint: ${WARNING_HINTS[code]}`;
    hinted.add(code);
    process.stderr.write(`selfgraph: ${surfaceHint(message)}${hint}\n`);
  };
}

type AnyCommand = Command<unknown[], OptionValues, OptionValues>;

/**
 * The field a flag names in an error, as the Python CLI derives it: "--from-entity" gives "from_entity".
 *
 * @param flag (string | undefined): the flag.
 * @return (string): the field.
 */
function flagField(flag: string | undefined): string {
  return (flag ?? "").replace(/^-+/, "").replaceAll("-", "_");
}

/**
 * The error for a flag given without a value, coded invalid_setting for a setting flag, as in the Python CLI.
 *
 * @param flag (string | undefined): the long flag.
 * @return (ValidationError): the error.
 */
function missingValue(flag: string | undefined): ValidationError {
  const setting = flag !== undefined && SETTING_CHOICES.has(flag);
  return new ValidationError("expected one argument", {
    ...(setting ? { code: "invalid_setting" as const } : {}),
    field: flagField(flag),
  });
}

/**
 * The subcommands typed in some arguments, skipping each flag and the value it takes, as argparse reads them.
 *
 * @param root (AnyCommand): the command the arguments start at.
 * @param args (readonly string[]): the arguments.
 * @return (string[]): the subcommand words, such as ["entity", "list"].
 */
function pathBefore(root: AnyCommand, args: readonly string[]): string[] {
  const names: string[] = [];
  let cur = root;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (/^-./.test(arg)) {
      if (findOption(cur, arg)?.required) i++;
      continue;
    }
    const sub = cur.commands.find((c) => c.name() === arg || c.aliases().includes(arg));
    if (sub === undefined) break;
    names.push(arg);
    cur = sub;
  }
  return names;
}

/**
 * Whether a command needs one of its subcommands, because it has no action of its own.
 *
 * @param cmd (AnyCommand): the command.
 * @return (boolean): true for a group such as entity, false for schema or a leaf.
 */
function needsSubcommand(cmd: AnyCommand): boolean {
  return cmd.commands.length > 0 && !(cmd as unknown as { _actionHandler: unknown })._actionHandler;
}

const FLAG_LIKE = /^-(?!\d+$|\d*\.\d+$)[^ ]+$/;

/**
 * The option a flag names on a command or one of its parents.
 *
 * @param cmd (AnyCommand): the command.
 * @param flag (string): the flag, such as "--limit".
 * @return (Option | undefined): the option, or undefined for an unknown flag.
 */
function findOption(cmd: AnyCommand, flag: string): Option | undefined {
  for (let c: AnyCommand | null = cmd; c !== null; c = c.parent) {
    const found = c.options.find((option) => option.long === flag || option.short === flag);
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * The required arguments and options a command did not get, positional ones first, as the Python CLI names them.
 *
 * @param cmd (AnyCommand): the command.
 * @param args (readonly string[]): the arguments left for the command, flags and their values included.
 * @param given ((option: Option) => boolean): whether a required option was given.
 * @return (string[]): the missing names, such as ["--name", "--type"].
 */
function missingNames(cmd: AnyCommand, args: readonly string[], given: (option: Option) => boolean): string[] {
  let positional = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      positional += args.length - i - 1;
      break;
    }
    if (!/^-./.test(arg)) positional++;
    else if (findOption(cmd, arg)?.required) i++;
  }
  return [
    ...cmd.registeredArguments.filter((arg, i) => arg.required && i >= positional).map((arg) => arg.name()),
    ...cmd.options.filter((option) => option.mandatory && !given(option)).map((option) => option.long ?? option.flags),
  ];
}

/**
 * The required arguments and options a parsed command did not get.
 *
 * @param cmd (AnyCommand): the command commander parsed.
 * @return (string[]): the missing names.
 */
function missingParsed(cmd: AnyCommand): string[] {
  return missingNames(cmd, cmd.args, (option) => cmd.getOptionValue(option.attributeName()) !== undefined);
}

/**
 * The error for a subcommand that is missing or unknown, naming the subcommands that exist.
 *
 * @param cmd (AnyCommand): the command whose subcommand is at fault.
 * @param name (string | undefined): the unknown subcommand, or undefined when none was given.
 * @return (ValidationError): the error.
 */
function commandError(cmd: AnyCommand, name: string | undefined): ValidationError {
  const names = cmd.commands.flatMap((sub) => [sub.name(), ...sub.aliases()]).sort();
  const what = name === undefined ? "missing command" : `unknown command ${pyRepr(name)}`;
  return new ValidationError(`${what}; choose from ${names.join(", ")}`);
}

/**
 * Turn a commander parse failure into the coded error the Python CLI gives for the same command line.
 *
 * @param cmd (AnyCommand): the command that failed to parse.
 * @param err (CommanderError): commander's error.
 * @param words (string[]): the command path, extended in place to the subcommand an unknown flag came before.
 * @param argv (readonly string[]): the arguments, to find the subcommand typed before a bad root flag.
 * @return (Error): the coded error, or commander's own error for help and version.
 */
function usageError(cmd: AnyCommand, err: CommanderError, words: string[], argv: readonly string[]): Error {
  switch (err.code) {
    case "commander.unknownOption": {
      let leaf = cmd;
      let rest = cmd.args;
      for (const [i, token] of cmd.args.entries()) {
        if (token.startsWith("-")) continue;
        if (leaf.commands.length === 0) break;
        const sub = leaf.commands.find((c) => c.name() === token || c.aliases().includes(token));
        if (sub === undefined) return commandError(leaf, token);
        words.push(token);
        leaf = sub;
        rest = cmd.args.slice(i + 1);
      }
      if (needsSubcommand(leaf)) return commandError(leaf, undefined);
      const missing =
        leaf === cmd
          ? missingParsed(cmd)
          : missingNames(leaf, rest, (option) =>
              rest.some((arg) => arg === option.long || arg === option.short || arg.startsWith(`${option.long}=`)),
            );
      if (missing.length > 0) return new ValidationError(`the following arguments are required: ${missing.join(", ")}`);
      const flag = (/^error: unknown option '(.*)'$/m.exec(err.message)?.[1] ?? "").split("=")[0]!;
      const flags = new Set(["--help"]);
      for (let c: AnyCommand | null = leaf; c !== null; c = c.parent) {
        for (const option of c.options) if (option.long) flags.add(option.long);
      }
      return new ValidationError(`unknown option ${pyRepr(flag)}${didYouMean(suggestKey(flag, [...flags].sort()))}`, {
        field: flagField(flag),
      });
    }
    case "commander.excessArguments":
      if (cmd.commands.length > 0) return commandError(cmd, cmd.args[0]);
      return new ValidationError(`unexpected argument ${pyRepr(cmd.args[cmd.registeredArguments.length])}`);
    case "commander.unknownCommand":
      return commandError(cmd, cmd.args[0]);
    case "commander.help":
      return err.exitCode === 0 ? err : commandError(cmd, undefined);
    case "commander.missingArgument":
    case "commander.missingMandatoryOptionValue":
      return new ValidationError(`the following arguments are required: ${missingParsed(cmd).join(", ")}`);
    case "commander.optionMissingArgument": {
      const long = /option '(.*?)' argument missing/.exec(err.message)?.[1]?.match(/--[\w-]+/)?.[0];
      if (cmd.parent === null) words.push(...pathBefore(cmd, argv.slice(0, argv.length - 1)));
      return missingValue(long);
    }
    case "commander.helpDisplayed":
    case "commander.version":
      return err;
    default:
      return new ValidationError(err.message.replace(/^error: /, ""));
  }
}

/**
 * Make a command and its subcommands throw coded errors instead of exiting, and record the subcommand path as it is dispatched.
 *
 * @param cmd (AnyCommand): the command.
 * @param words (string[]): the command path, such as ["selfgraph", "relation", "certify"], extended in place.
 * @param argv (readonly string[]): the arguments, so a flag-like value is allowed only in the --flag=value form, as in Python.
 */
function prepare(cmd: AnyCommand, words: string[], argv: readonly string[]): void {
  cmd.exitOverride((err) => {
    throw usageError(cmd, err, words, argv);
  });
  for (const option of cmd.options) {
    if (!option.required || option.variadic) continue;
    const parse = option.parseArg;
    option.argParser((value: string, previous: unknown) => {
      try {
        if (FLAG_LIKE.test(value) && !argv.includes(`${option.long}=${value}`)) throw missingValue(option.long);
        return parse === undefined ? value : parse(value, previous);
      } catch (exc) {
        if (cmd.parent === null) {
          const at = argv.findIndex(
            (arg, i) =>
              arg === `${option.long}=${value}` ||
              ((option.long === arg || option.short === arg) && argv[i + 1] === value),
          );
          words.push(...pathBefore(cmd, argv.slice(0, at)));
        }
        throw exc;
      }
    });
  }
  cmd.configureOutput({ writeErr: () => {}, outputError: () => {} });
  cmd.hook("preSubcommand", (_cmd, sub) => {
    words.push(_cmd.args[0] ?? sub.name());
  });
  for (const sub of cmd.commands) prepare(sub, words, argv);
}

/**
 * Wait for SIGINT or SIGTERM, then stop handling both so the next one takes its default action.
 *
 * @return (Promise<NodeJS.Signals>): the signal that arrived.
 */
function interrupted(): Promise<NodeJS.Signals> {
  return new Promise((resolve) => {
    const stop = (signal: NodeJS.Signals) => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolve(signal);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });
}

/**
 * Run the CLI.
 *
 * @param argv (string[]): the arguments, without the node binary and script path.
 * @return (number): the process exit code.
 */
export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const program = buildParser();
  const words = ["selfgraph"];
  prepare(program, words, argv);
  const previous = setLogger(stderrLogger());
  checkFailed = false;
  try {
    await program.parseAsync(argv, { from: "user" });
    return checkFailed ? 1 : 0;
  } catch (exc) {
    if (exc instanceof CommanderError) {
      return exc.code === "commander.helpDisplayed" || exc.code === "commander.version" || exc.exitCode === 0 ? 0 : 2;
    }
    if (exc instanceof SelfGraphError) {
      process.stderr.write(`${errorText(exc, words.join(" "))}\n`);
      return exitCodeFor(exc);
    }
    if ((exc as NodeJS.ErrnoException).code === "EPIPE") return 141;
    const settings = lastSettings ?? settingsFromEnv();
    const coded = internalError(exc, settings.uri, settings.llm_base_url);
    process.stderr.write(`${errorText(coded, words.join(" "))}\n`);
    return 1;
  } finally {
    setLogger(previous);
  }
}

/**
 * The exit code a SelfGraph error gives, decided by its code rather than its class.
 *
 * @param exc (SelfGraphError): the error that ended the command.
 * @return (number): 2 for invalid input or settings, 1 for a runtime failure.
 */
export function exitCodeFor(exc: SelfGraphError): number {
  return USAGE_CODES.has(exc.code) ? 2 : 1;
}

function invokedDirectly(): boolean {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(script);
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE") process.exit(141);
    throw err;
  });
  main().then(async (code) => {
    await flushSpans();
    process.stdout.write("", () => process.exit(code));
  });
}
