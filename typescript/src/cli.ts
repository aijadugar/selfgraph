import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  chownSync,
  closeSync,
  constants,
  createReadStream,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, join, normalize, parse, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import type { Command, OptionValues } from "@commander-js/extra-typings";
import {
  Argument as CommanderArgument,
  Command as CommanderCommand,
  CommanderError,
  Option as CommanderOption,
  Help,
} from "commander";
import { CHUNKINGS, type Chunking, TOKENIZER_MISSING } from "./chunking.js";
import { checkCitations } from "./citations.js";
import { buildGraph, SelfGraph } from "./client.js";
import { gitDiff, staleFiles } from "./code/changes.js";
import { checkRoots, ignoreRules, outerRules, SKIPPED_RULES } from "./code/files.js";
import { ignored, parseRules, type Rule } from "./code/ignore.js";
import { LANGUAGES } from "./code/languages.js";
import { available } from "./code/parse.js";
import { inside, remoteName } from "./code/remote.js";
import { CONTEXT_FORMATS, type ContextFormat } from "./context.js";
import { copyGraph, writeNote } from "./copyGraph.js";
import {
  DIAGRAM_FORMATS,
  type DiagramFormat,
  type GraphHtmlData,
  graphHtml,
  neighborsDot,
  neighborsMermaid,
  subgraphDot,
  subgraphMermaid,
} from "./diagram.js";
import { field as diffField, diffTimeline, diffTimelineView } from "./diff.js";
import { doctorReport } from "./doctor.js";
import {
  internalError,
  maskUri,
  NotFoundError,
  SelfGraphError,
  StoreError,
  selfgraphCommand,
  splitScheme,
  surfaceHint,
  ValidationError,
  WARNING_HINTS,
} from "./errors.js";
import { toOssie } from "./export.js";
import {
  AGENTS,
  applyChanges,
  applyHooks,
  type Change,
  changeStates,
  ENTRY_SETTINGS,
  HYDRADB_INSTALL_WARNING,
  hookCommand,
  hooked,
  hookSharesDefault,
  hookStatus,
  installedSettings,
  installServer,
  llmServerPackages,
  MISSING_CODE_GRAMMAR,
  memoryNotes,
  planHooks,
  planInstall,
  SHARED_NAMESPACE,
  secretOf,
  serverCommand,
} from "./install.js";
import { dumps as jsonText } from "./internal/json.js";
import { type LogLevel, log, setLogger } from "./internal/log.js";
import { comparePy, isPlainObject, pyJsonDumps, pyRepr, pyStrip, shellQuote } from "./internal/py.js";
import { setEntrypoint } from "./internal/telemetry.js";
import { jsonIso, sleep } from "./internal/time.js";
import { flushSpans, traced } from "./internal/tracing.js";
import { L_SCHEMA } from "./labels.js";
import { summarizeError } from "./llm/index.js";
import {
  boundedCodeIndex,
  boundedImpact,
  boundedSync,
  type MaintenanceOptions,
  requireRead,
  runHttp,
  runStdio,
} from "./mcp.js";
import {
  CODE_LIMITS,
  type CodeIndexResult,
  DEFAULT_STANCE,
  DEFAULT_STATUS,
  type DropNamespaceResult,
  type Evidence,
  type EvidenceInput,
  type FactsInput,
  type GraphDiff,
  type InsertResult,
  type JsonObject,
  type NeighborsResult,
  type Outcome,
  type Page,
  type PathResult,
  type PropertyChange,
  type RetrievalResult,
  type SourceDiff,
  type SourceEraseResult,
  Stance,
  Status,
  type Subgraph,
  type SyncResult,
  TIMELINE_CHANGES,
  type TimelineEvent,
  type Tombstone,
} from "./models.js";
import { fromNeo4jOntology, toNeo4jOntology } from "./neo4jSchema.js";
import { fromOgs, toOgs } from "./ogs.js";
import { DECISION_CLEARABLE, missingEntity, PREFERENCE_CLEARABLE, requireChanges, VALID_MODES } from "./ops.js";
import {
  COLORS,
  colorOn,
  count,
  dumps,
  logLevel,
  movedName,
  OUTPUTS,
  outputMode,
  paint,
  summary,
  toJsonable,
} from "./output.js";
import { type GraphStore, STORE_METHODS } from "./protocols.js";
import { RESOLVER_MODES, type ResolverMode } from "./resolution.js";
import { DEFAULT_PAGE_LIMIT, type GetOptions, MAX_PAGE_LIMIT, pageOf } from "./resources/common.js";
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
  absentStore,
  bindParams,
  buildStore,
  busyTimeout,
  checkedCypher,
  checkSettings,
  currentRelation,
  DEFAULT_SETTINGS,
  defaultStorePath,
  FILE_STORES,
  type FolderScan,
  type GraphSettings,
  globPattern,
  ignoredSettings,
  kuzuFile,
  maintain,
  misspeltEnv,
  misspeltEnvText,
  NAMESPACE_SOURCES,
  namespaceListing,
  namingVariable,
  olderFile,
  parseJson,
  privateDefault,
  readJson,
  readText,
  reporting,
  resolvedKind,
  SETTING_KEYS,
  STORES,
  SYNC_GLOBS,
  scanFolder,
  scheduledPrune,
  settingsFromEnv,
  startLocalSetting,
  storeKind,
  storePlace,
  surfaced,
  switchSetting,
  syncFiles,
  version,
} from "./runtime.js";
import { CONTRADICTION_MODES, type ContradictionMode, SCHEMA_MODES, type Schema } from "./schema.js";
import { generateSchemaTypes } from "./schemaCodegen.js";
import { fromOssie } from "./schemaImport.js";
import { parseAuth } from "./stores/bolt.js";
import { databasePath, KuzuStore } from "./stores/kuzu.js";
import { LadybugStore } from "./stores/ladybug.js";
import { LocalHydraDBStore } from "./stores/localHydradb.js";
import { SQLiteStore } from "./stores/sqlite.js";
import { fromTables } from "./tables.js";
import { EXTRACTION_TIERS, LEVELS, RERANK_TIERS, SEED_TIERS } from "./tiers.js";
import { didYouMean, parseInterval, parseTime, suggestKey } from "./validate.js";

const Program = CommanderCommand as typeof import("@commander-js/extra-typings").Command;
type Option = import("@commander-js/extra-typings").Option;
const Option = CommanderOption as typeof import("@commander-js/extra-typings").Option;
const Argument = CommanderArgument as typeof import("@commander-js/extra-typings").Argument;

const JSON_VALUE =
  "; KEY=VALUE, VALUE parsed as JSON when valid (so 12345 is a number and zip='\"12345\"' keeps text), else kept as text";
const ISO = "ISO 8601 such as 2021, 2021-06, or 2021-06-01T09:00, no offset means UTC, or relative such as 7d";
const EXPLAIN = "give each score its parts: word match, substring, phrase, embedding, and rerank";
const AT_COMMIT = "read the code graph as indexed at this git commit, or at its nearest indexed ancestor";
const MERMAID_EDGES = 500;
const NO_SCHEMA = "no schema set; pass --schema FILE or SELFGRAPH_SCHEMA";
const STDIO_NOTE =
  `selfgraph mcp: serving MCP over stdio, waiting for a client on stdin; run \`${selfgraphCommand()} install\` to set ` +
  "up an agent that starts it";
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
  "schema_outdated",
  "immutable_identity",
  "unknown_reference",
  "relation_certified",
  "relation_invalidated",
  "preference_invalidated",
  "merge_reverted",
  "merge_order",
  "unfinished_move",
  "invalid_cursor",
  "invalid_resolver_decision",
  "read_only_query",
  "cypher_query_limit",
  "invalid_prompt_template",
]);
const NEO4J_KEYS = ["node_types", "relationship_types", "patterns", "constraints", "nodeTypes", "relationshipTypes"];
const SOURCE_EXTENSIONS = new Set([
  ".astro",
  ".clj",
  ".erl",
  ".groovy",
  ".hs",
  ".ipynb",
  ".ml",
  ".svelte",
  ".vue",
  ".zig",
]);
const LOGGED_WARNINGS = ["basic_extraction", "ner_extraction", "caseless_script", "extraction_partial_failure"];
let holdLogged = false;
const QUERY_EXAMPLES = `
examples, scoped to one namespace (stored property names differ per backend):
  Neo4j, Memgraph, FalkorDB:
    ${selfgraphCommand()} query 'MATCH (n:Entity {ns: $ns}) RETURN n.id, n.name LIMIT 5' --param ns=default
  HydraDB (the SelfGraph id is n.sid):
    ${selfgraphCommand()} query 'MATCH (n:Entity {ns: $ns}) RETURN n.sid, n.name LIMIT 5' --param ns=default
  Kuzu (one node table N, the record as JSON in doc):
    ${selfgraphCommand()} query "MATCH (n:N {label: 'Entity', ns: \\$ns}) RETURN n.id, n.doc LIMIT 5" --param ns=default`;
const EXAMPLES = `
examples:
  ${selfgraphCommand()} --store sqlite --uri graph.db init
  ${selfgraphCommand()} upsert text "Ada Lovelace works at Acme." --source-id notes
  ${selfgraphCommand()} retrieve who works at Acme --context-only
  ${selfgraphCommand()} entity list --type Person`;
const TEXT_EXAMPLES = `
examples:
  ${selfgraphCommand()} upsert text "Ada Lovelace joined Acme in 2021." --source-id ada.md
  cat notes.md | ${selfgraphCommand()} upsert text - --source-id notes.md`;
const FACTS_EXAMPLES = `
examples:
  ${selfgraphCommand()} upsert facts graph.json --source-id crm
  echo '{"entities": [{"name": "Ada", "type": "Person"}]}' | ${selfgraphCommand()} upsert facts -`;
const SYNC_EXAMPLES = `
examples:
  ${selfgraphCommand()} sync notes --remove-missing
  ${selfgraphCommand()} sync notes --extraction off

--extraction off, or SELFGRAPH_EXTRACTION=off, stores the text and extracts
nothing`;
const RETRIEVE_EXAMPLES = `
examples:
  ${selfgraphCommand()} retrieve who works at Acme
  ${selfgraphCommand()} retrieve --entity person:ada --depth 2 --context-only
  ${selfgraphCommand()} retrieve billing outage --as-of 2026-01-01 --context-format markdown`;
const SECOND_UNITS: Record<string, number> = { s: 1, m: 60, h: 3600 };
const SHELLS = ["bash", "zsh", "fish"] as const;
const BASH_COMPLETION = (cases: string) => `_selfgraph_words() {
  case "$1" in
${cases}
  esac
}
_selfgraph() {
  local at="" value="" word names
  COMPREPLY=()
  for word in "\${COMP_WORDS[@]:1:COMP_CWORD-1}"; do
    if [[ -n $value ]]; then
      [[ $word == "=" ]] || value=""
      continue
    fi
    names=" $(_selfgraph_words "$at") "
    case "$names$(_selfgraph_words "") " in *" $word= "*) value=1 ;; esac
    case "$names" in *" $word "*) [[ $word == -* ]] || at="\${at:+$at }$word" ;; esac
  done
  names="$(_selfgraph_words "$at")"
  [[ -n $value ]] || COMPREPLY=($(compgen -W "\${names//=/}" -- "\${COMP_WORDS[COMP_CWORD]}"))
}
complete -F _selfgraph selfgraph`;
const FISH_COMPLETION = (cases: string) => `function __selfgraph_words
    switch "$argv"
${cases}
    end
end
function __selfgraph_complete
    set -l at ''
    set -l value ''
    for word in (commandline -opc)[2..-1]
        set -l names (string split -- ' ' (__selfgraph_words $at))
        if test -n "$value"
            set value ''
        else if contains -- "$word=" $names (string split -- ' ' (__selfgraph_words ''))
            set value 1
        else if not string match -q -- '-*' $word; and contains -- $word $names
            set at (string trim "$at $word")
        end
    end
    test -n "$value"; or string replace -- '=' '' (string split -- ' ' (__selfgraph_words $at))
end
complete -c selfgraph -f -a '(__selfgraph_complete)'`;
const WATCH_INTERVAL_HELP = "time between --watch polls, in seconds or with a unit such as 5s or 1m (default 2)";
const STDOUT_FILE = "the file to write, or '-' or none for stdout";
let verbosity = 0;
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

const ANALYZE_HELP = "index this folder's code and docs, set up an agent to read the graph, and print a first query";
type GlobalOptions = {
  store?: string;
  uri?: string;
  auth?: string;
  authEnv?: string;
  database?: string;
  tenant?: string;
  subTenant?: string;
  namespace?: string;
  namespaceFrom?: string;
  llmProvider?: string;
  llmModel?: string;
  llmApiKey?: string;
  llmApiKeyEnv?: string;
  llmBaseUrl?: string;
  llmTimeout?: string;
  llmConcurrency?: string;
  llmMaxTokens?: string;
  llmMaxRetries?: string;
  llmRequestsPerMinute?: string;
  schema?: string;
  instructions?: string;
  prompts?: string;
  schemaMode?: string;
  resolver?: string;
  contradiction?: string;
  extraction?: string;
  level?: string;
  maxTier?: string;
  redact?: string;
  startLocal?: boolean;
  output?: string;
  color?: string;
  quiet?: true;
  verbose?: number | true;
  sqliteBusyTimeout?: string;
  kuzuBusyTimeout?: string;
  telemetry?: string;
  telemetryUrl?: string;
};

const collect = (value: string, prev: string[] = []): string[] => [...prev, value];

class Text {
  constructor(
    readonly text: string,
    readonly sources = "",
  ) {}
}

/**
 * Note on stderr when a Mermaid diagram holds more edges than Mermaid draws by default.
 *
 * @param cmd (Command): the command being run.
 * @param text (string): the flowchart text.
 * @param flag (string): the flag that bounds the diagram.
 * @return (string): the text.
 */
function mermaidNote(cmd: { optsWithGlobals(): GlobalOptions }, text: string, flag: string): string {
  const edges = text.split(" -->|").length - 1;
  if (edges > MERMAID_EDGES) {
    note(
      cmd,
      `the diagram has ${edges} edges and Mermaid draws at most ${MERMAID_EDGES} by default; ` +
        `use --format dot or a lower ${flag}`,
    );
  }
  return text;
}

/**
 * Render a neighbors or path walk as --format asks: the result as JSON, or a diagram's text.
 *
 * @param result (NeighborsResult | PathResult): the walk.
 * @param format (DiagramFormat): json, mermaid, or dot.
 * @param cmd (Command): the command being run.
 * @return (NeighborsResult | PathResult | Text): the result, or its diagram.
 */
function drawn(
  result: NeighborsResult | PathResult,
  format: DiagramFormat,
  cmd: { optsWithGlobals(): GlobalOptions },
): NeighborsResult | PathResult | Text {
  if (format === "json") return result;
  if (format === "mermaid") return new Text(mermaidNote(cmd, neighborsMermaid(result), "--limit"));
  return new Text(neighborsDot(result));
}

/**
 * A list result as one page with no next page, the shape every CLI list prints.
 *
 * @param call (Promise<T[]>): the library call that returns the list.
 * @return (Promise<Page<T>>): the list as items, with next_cursor null.
 */
async function listed<T>(call: Promise<T[]>): Promise<Page<T>> {
  return pageOf(await call, null);
}

/**
 * One timeline event as a CLI line: its known time, change kind, record id, revision when it has one, and a relation's endpoints and type.
 *
 * @param event (TimelineEvent): the event.
 * @return (string): the line.
 */
function timelineLine(event: TimelineEvent): string {
  const revision = "revision" in event.record ? ` revision ${event.record.revision}` : "";
  const { from_entity, type, to_entity } = event.record as Partial<Tombstone>;
  const ends = event.change.startsWith("relation_") ? `: ${from_entity} -[${type}]-> ${to_entity}` : "";
  return `${jsonIso(event.at)} ${event.change} ${event.record.id}${revision}${ends}`;
}

/**
 * The changes of a diff as summary lines, one per change, then the nonzero counts of each kind.
 *
 * @param result (GraphDiff): the diff or one page of it.
 * @return (string[]): the lines.
 */
function diffLines(result: GraphDiff): string[] {
  const lines: string[] = [];
  for (const e of result.entities_created) lines.push(`+ entity ${e.id}`);
  for (const u of result.entities_updated) lines.push(`~ entity ${u.id}${changesText(u.changes)}`);
  for (const r of result.relations_added)
    lines.push(`+ relation ${r.id} revision ${r.revision}: ${r.from_entity} -[${r.type}]-> ${r.to_entity}`);
  for (const r of result.relations_revised)
    lines.push(
      `~ relation ${r.id} revision ${r.revision}: ${r.from_entity} -[${r.type}]-> ${r.to_entity}${changesText(r.changes)}`,
    );
  for (const r of result.relations_retired)
    lines.push(
      `- relation ${r.id}: ${r.from_entity} -[${r.type}]-> ${r.to_entity} invalidated_by=${r.invalidated_by ?? "None"} reason=${r.invalidated_reason ?? "None"}`,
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
        `${mark} preference ${p.id} revision ${p.revision}: ${p.subject_entity} ${p.key} -> ${p.value_entity}${changesText("changes" in p ? p.changes : null)}`,
      );
  }
  for (const p of result.preferences_retired)
    lines.push(
      `- preference ${p.id}: ${p.subject_entity} ${p.key} -> ${p.value_entity} invalidated_by=${p.invalidated_by ?? "None"} reason=${p.invalidated_reason ?? "None"}`,
    );
  for (const [mark, decisions] of [
    ["+", result.decisions_created],
    ["~", result.decisions_updated],
  ] as const) {
    for (const d of decisions) lines.push(`${mark} decision ${d.id}: ${d.title}`);
  }
  for (const m of result.entities_merged) lines.push(`+ merge ${m.id}: ${m.absorbed_id} into ${m.survivor_id}`);
  for (const m of result.entities_unmerged) lines.push(`- merge ${m.id}: ${m.absorbed_id} out of ${m.survivor_id}`);
  for (const v of result.source_versions_added) lines.push(`+ source ${v.source_id} version ${v.id}`);
  for (const t of result.entities_deleted) lines.push(`x entity ${t.id} (${t.cause})`);
  for (const t of result.relations_deleted)
    lines.push(`x relation ${t.id} (${t.cause}): ${t.from_entity} -[${t.type}]-> ${t.to_entity}`);
  const counts = TIMELINE_CHANGES.map((c) => [result[diffField(c)].length, diffField(c).replaceAll("_", " ")]);
  lines.push(
    counts
      .filter(([n]) => n)
      .map(([n, label]) => `${n} ${label}`)
      .join(", ") || "No changes",
  );
  return lines;
}

/**
 * The property changes of a diff entry as text, such as ': role "dev" -> "lead"', or nothing without changes.
 *
 * @param changes (Record<string, PropertyChange> | null): the changes by key, or null when they are not known.
 * @return (string): the text to append to the entry's line.
 */
function changesText(changes: Record<string, PropertyChange> | null): string {
  const keys = Object.keys(changes ?? {});
  if (!keys.length) return "";
  return `: ${keys.map((k) => `${k} ${jsonText(changes![k]!.old)} -> ${jsonText(changes![k]!.new)}`).join("; ")}`;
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

function checkDiagramBounds(depth: number, maxNodes: number): void {
  if (depth < 0) throw new ValidationError(`depth must be >= 0, got ${depth}`, { field: "depth" });
  if (maxNodes < 1) throw new ValidationError(`--max-nodes must be >= 1, got ${maxNodes}`, { field: "max_nodes" });
}

function writeCliFile(path: string, content: string, label: string, field: string): void {
  try {
    writeFileSync(path, content, "utf8");
  } catch (exc) {
    throw new ValidationError(`cannot write the ${label} to ${pyRepr(path)}: ${writeError(exc)}`, { field });
  }
}

/**
 * Give a file the owner and group of an older one, or only its group when the owner cannot be changed.
 *
 * @param path (string): the file.
 * @param old (Stats): the older file's stats.
 * @return (boolean): whether it has the older file's group.
 */
function keepOwner(path: string, old: Stats): boolean {
  const made = statSync(path);
  if (made.uid === old.uid && made.gid === old.gid) return true;
  for (const owner of [old.uid, made.uid]) {
    try {
      chownSync(path, owner, old.gid);
      return true;
    } catch {}
  }
  return false;
}

/**
 * Whether a file has an access control list, which its mode does not show, read from ls as in both SDKs.
 *
 * @param path (string): the file's absolute path.
 * @return (boolean): true when it has one, or when ls cannot tell.
 */
function hasAccessList(path: string): boolean {
  const { status, stdout } = spawnSync("ls", [process.platform === "darwin" ? "-lde" : "-ld", path], {
    encoding: "utf8",
  });
  return status !== 0 || stdout[10] === "+" || stdout.split("\n").length > 2;
}

/**
 * Write a file beside its target and move it over once complete, so a failed write leaves the old file whole. A link is written through, and an old file keeps its owner, group, and permissions; when its group cannot be kept or a file has an access control list, only the owner can read the new file. A device or pipe is written directly.
 *
 * @param path (string): the file.
 * @param content (string): its new content.
 */
function replaceFile(path: string, content: string): void {
  let kept: Stats | undefined;
  try {
    const old = openSync(path, constants.O_WRONLY);
    try {
      const found = fstatSync(old);
      if (!found.isFile()) {
        writeFileSync(old, content, "utf8");
        return;
      }
      kept = found;
    } finally {
      closeSync(old);
    }
  } catch (exc) {
    if ((exc as NodeJS.ErrnoException).code !== "ENOENT") throw exc;
  }
  const target = realTarget(resolve(path));
  const draft = join(dirname(target), `.selfgraph-${randomBytes(8).toString("hex")}.partial`);
  const fd = openSync(draft, "wx", kept && 0o600);
  try {
    try {
      writeFileSync(fd, content, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (kept) {
      const owned = keepOwner(draft, kept);
      const open = (kept.mode & 0o077) === 0 || (owned && ![target, draft].some(hasAccessList));
      chmodSync(draft, kept.mode & (open ? 0o7777 : 0o700));
    }
    renameSync(draft, target);
  } catch (exc) {
    rmSync(draft, { force: true });
    throw exc;
  }
}

async function selectDiagramEntities(
  graph: SelfGraph,
  maxNodes: number,
  options: { type?: string; as_of?: string; known_at?: string } = {},
): Promise<string[]> {
  const historical = options.as_of !== undefined || options.known_at !== undefined;
  const selected: string[] = [];
  let cursor: string | undefined;
  while (selected.length < maxNodes) {
    const limit = historical ? MAX_PAGE_LIMIT : Math.min(MAX_PAGE_LIMIT, maxNodes - selected.length);
    const page = await graph.entities.list({ type: options.type, cursor, limit });
    if (!historical) selected.push(...page.items.map((entity) => entity.id));
    else {
      const checks = await Promise.all(
        page.items.map((e) => graph.entities.get(e.id, { as_of: options.as_of, known_at: options.known_at })),
      );
      selected.push(...checks.filter((v): v is NonNullable<typeof v> => v !== null).map((v) => v.id));
    }
    if (!page.next_cursor || page.items.length === 0) break;
    cursor = page.next_cursor;
  }
  return selected.slice(0, maxNodes);
}

async function collectViewEvidence(
  graph: SelfGraph,
  result: RetrievalResult,
  historical: boolean,
): Promise<Record<string, Evidence[]>> {
  const allowed = new Map<string, Set<string>>();
  if (historical) {
    for (const rec of result.context_records) {
      const held = allowed.get(rec.id) ?? new Set<string>();
      for (const s of [rec.source_id, ...rec.source_ids]) if (s) held.add(s);
      allowed.set(rec.id, held);
    }
  }
  const kept = (rec: { id: string; source_count: number }): boolean =>
    rec.source_count > 0 && (!historical || (allowed.get(rec.id)?.size ?? 0) > 0);
  const targets: [kind: "entity" | "relation", id: string][] = [
    ...result.subgraph.entities.filter(kept).map((e): ["entity", string] => ["entity", e.id]),
    ...result.subgraph.relations.filter(kept).map((r): ["relation", string] => ["relation", r.id]),
  ];
  const out: Record<string, Evidence[]> = {};
  for (let start = 0; start < targets.length; start += 16) {
    const batch = targets.slice(start, start + 16);
    const pages = await Promise.all(
      batch.map(([k, id]) =>
        k === "entity" ? graph.entities.evidence(id, { limit: 20 }) : graph.relations.evidence(id, { limit: 20 }),
      ),
    );
    for (let i = 0; i < batch.length; i++) {
      const tid = batch[i]![1];
      const items = pages[i]!.items.filter((ev) => !historical || allowed.get(tid)!.has(ev.source_id));
      if (items.length > 0) out[tid] = items;
    }
  }
  return out;
}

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

const SETTING_CHOICES = new Set([
  "--store",
  "--schema-mode",
  "--resolver",
  "--contradiction",
  "--extraction",
  "--level",
  "--max-tier",
]);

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
/** Return the --relation-type values and those of its deprecated --type alias, warning when --type was given. */
const relationTypes = (o: { relationType: string[]; type: string[] }, command: string): string[] | null => {
  if (o.type.length) {
    process.stderr.write(`warning: ${command} --type filters relation types and is deprecated; use --relation-type\n`);
  }
  return listOrNull([...o.relationType, ...o.type]);
};

const UNCHECKED = new Set(["migrate", "doctor"]);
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

/**
 * Print a note on stderr about a command that succeeded, unless -q is given.
 *
 * @param cmd (Command): the command being run.
 * @param text (string): the note.
 */
function note(cmd: { optsWithGlobals(): GlobalOptions }, text: string): void {
  if (cmd.optsWithGlobals().quiet !== true) writeNote(text);
}

/**
 * The query a command was given, or stdin without its last line break when it is "-".
 *
 * @param text (string): the query, or "-".
 * @return (string): the query to run.
 */
function queryText(text: string): string {
  return text === "-" ? readText("-").replace(/\r?\n$/, "") : text;
}

const flag = (key: string) => key.replace(/_(\w)/g, (_, c: string) => c.toUpperCase());

/**
 * Name the namespace a command read and the store, its URI without credentials.
 *
 * @param cmd (Command): the command being run.
 * @param graph (SelfGraph): the open graph.
 * @return (string): such as namespace 'default' in store sqlite at 'graph.sqlite'.
 */
function location(cmd: { optsWithGlobals(): GlobalOptions }, graph: SelfGraph): string {
  const settings = checkedSettings.get(cmd) ?? settingsOf(cmd);
  const where = `namespace ${pyRepr(graph.namespace)} in store ${resolvedKind(settings)}`;
  return settings.uri ? `${where} at ${pyRepr(maskUri(settings.uri))}` : where;
}

function settingsOf(cmd: { optsWithGlobals(): GlobalOptions }): GraphSettings {
  const o: Record<string, string | number | boolean | undefined> = cmd.optsWithGlobals();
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
    if (flags[flag(key) as keyof GlobalOptions] !== undefined)
      process.stderr.write(`warning: --${key.replaceAll("_", "-")} is ignored by store ${resolvedKind(settings)}\n`);
  }
  return { ...settings, ...Object.fromEntries(ignored.map((key) => [key, null])) };
}

/**
 * The settings given as flags that the store does not ignore, as the strings typed and "1" for a switch.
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
  const value = (key: string) => {
    const raw = given[flag(key)];
    return typeof raw === "boolean" ? (raw ? "1" : "0") : raw;
  };
  const keys = SETTING_KEYS.filter(
    (key) => typeof value(key) === "string" && settings[key as keyof GraphSettings] !== null,
  );
  return Object.fromEntries(keys.map((key) => [key, value(key) as string]));
}

/**
 * The store settings set as SELFGRAPH_* variables and not as flags, which install writes as it writes flags.
 *
 * @param given (Record<string, string>): the settings given as flags that the store does not ignore.
 * @param settings (GraphSettings): the effective settings, with the ignored ones unset.
 * @return (Record<string, string>): each store, uri, database, or namespace setting the environment sets, as typed; one
 *   that holds a credential is left for the environment to supply.
 */
function envStore(given: Record<string, string>, settings: GraphSettings): Record<string, string> {
  const found: Record<string, string> = {};
  for (const key of ENTRY_SETTINGS) {
    const value = process.env[`SELFGRAPH_${key.toUpperCase()}`];
    if (
      !(key in given) &&
      settings[key as keyof GraphSettings] !== null &&
      value &&
      secretOf({ [key]: value }) === undefined
    )
      found[key] = value;
  }
  return found;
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
 * Read the notes an earlier export recorded in the vault, keeping only Markdown paths inside it.
 *
 * @param directory (string): the vault folder.
 * @return (Map<string, unknown>): the sha256 of each recorded path, or none when the record is missing or unreadable.
 */
function exportedNotes(directory: string): Map<string, unknown> {
  let recorded: unknown;
  try {
    recorded = JSON.parse(readFileSync(join(directory, VAULT_MANIFEST), "utf8"));
  } catch {
    return new Map();
  }
  const notes = isPlainObject(recorded) ? recorded.notes : undefined;
  return new Map(
    Object.entries(isPlainObject(notes) ? notes : {}).filter(
      ([path]) =>
        path.endsWith(".md") && path.split("/").every((part) => !["", ".", ".."].includes(part) && !/[\\:]/.test(part)),
    ),
  );
}

/**
 * Resolve a path one part at a time, as the file system does: follow each link, take ".." from the real folder before it, and go on past a part that does not exist yet.
 *
 * @param path (string): the absolute path to resolve.
 * @return (string): the real path a write to it would reach once its missing folders exist.
 */
function realTarget(path: string): string {
  let real = "";
  let left: string[] = [];
  const enter = (to: string) => {
    if (isAbsolute(to)) real = parse(to).root;
    left = [...(isAbsolute(to) ? to.slice(real.length) : to).split(sep === "/" ? "/" : /[\\/]/), ...left];
  };
  enter(path);
  for (let links = 0; left.length; ) {
    const part = left.shift()!;
    const next = part === ".." ? dirname(real) : join(real, part);
    if (part === ".." || !lstatSync(next, { throwIfNoEntry: false })?.isSymbolicLink()) real = next;
    else if (++links > 40) return realpathSync.native(path);
    else enter(readlinkSync(next));
  }
  return real;
}

const sha256 = (content: Buffer) => createHash("sha256").update(content).digest("hex");

/**
 * Hash a note, without following a link or opening a device or pipe put in its place.
 *
 * @param path (string): the note's path.
 * @return (string | null): the sha256 of its bytes, or null when it is not a regular file or cannot be read.
 */
function noteDigest(path: string): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    return lstatSync(path).isFile() && fstatSync(fd).isFile() ? sha256(readFileSync(fd)) : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/**
 * Write the namespace as an Obsidian vault, removing the unedited notes only an earlier export wrote.
 *
 * @param g (SelfGraph): the open graph.
 * @param directory (string): the vault folder.
 * @param force (boolean): whether to write into a non-empty folder.
 * @return (Promise<object>): the directory, the counts of notes written and stale notes removed, and the edited stale notes kept.
 */
async function exportObsidian(g: SelfGraph, directory: string, force: boolean) {
  const notes = new Map(Object.entries(await g.exportObsidian()).map(([path, text]) => [path, Buffer.from(text)]));
  let removed = 0;
  let kept: string[] = [];
  try {
    if (!force && statSync(directory, { throwIfNoEntry: false })?.isDirectory() && readdirSync(directory).length) {
      throw new ValidationError(
        `cannot write the vault to ${pyRepr(directory)}: the directory is not empty; pass --force to write into it`,
        { field: "directory" },
      );
    }
    mkdirSync(directory, { recursive: true });
    const root = realpathSync.native(directory);
    for (const path of [...notes.keys(), VAULT_MANIFEST]) {
      if (!inside(realTarget(join(root, path)), root)) {
        throw new ValidationError(
          `cannot write the vault to ${pyRepr(directory)}: ${pyRepr(path)} resolves outside it`,
          { field: "directory" },
        );
      }
    }
    const recorded = exportedNotes(root);
    const edited = new Map<string, string | null>();
    for (const path of [...recorded.keys()].filter((p) => !notes.has(p)).sort(comparePy)) {
      const target = join(root, path);
      try {
        if (!inside(realpathSync.native(dirname(target)), root) || !lstatSync(target, { throwIfNoEntry: false }))
          continue;
        const digest = noteDigest(target);
        if (digest === null || digest !== recorded.get(path)) {
          edited.set(path, digest);
          continue;
        }
        unlinkSync(target);
        removed++;
      } catch (exc) {
        if ((exc as NodeJS.ErrnoException).code !== "ENOENT") throw exc;
      }
    }
    for (const [path, content] of notes) {
      const target = join(root, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    const digests = Object.fromEntries(
      [...notes].sort(([a], [b]) => comparePy(a, b)).map(([path, content]) => [path, sha256(content)]),
    );
    writeFileSync(join(root, VAULT_MANIFEST), `${dumps({ notes: digests })}\n`, "utf8");
    kept = [...edited].filter(([path, digest]) => noteDigest(join(root, path)) === digest).map(([path]) => path);
  } catch (exc) {
    if (exc instanceof SelfGraphError) throw exc;
    throw new ValidationError(`cannot write the vault to ${pyRepr(directory)}: ${writeError(exc)}`, {
      field: "directory",
    });
  }
  return {
    directory: (directory.split(/[\\/]/).includes("..") ? directory : normalize(directory)).replace(/(.)\/+$/, "$1"),
    notes: notes.size,
    removed,
    kept,
  };
}

/** Whether a command prints text rather than JSON. */
function inText(cmd: { optsWithGlobals(): GlobalOptions }): boolean {
  return (
    outputMode(cmd.optsWithGlobals().output, process.env.SELFGRAPH_OUTPUT, process.stdout.isTTY === true) === "text"
  );
}

/** Print a command's result: its JSON, or in text mode its summary, falling back to JSON when it has none. */
async function printResult(cmd: { optsWithGlobals(): GlobalOptions }, result: unknown, started: number): Promise<void> {
  const o = cmd.optsWithGlobals();
  if (result instanceof Text) {
    await writeOut(`${result.text}\n`);
    if (result.sources) note(cmd, `Sources:\n${result.sources}`);
    return;
  }
  if (!inText(cmd)) return writeOut(`${dumps(result)}\n`);
  const verbose = Number(o.verbose ?? 0);
  const quiet = o.quiet === true;
  const color = colorOn(o.color, process.env, process.stdout.isTTY === true);
  let text = summary(toJsonable(result), { verbose, quiet, color }) ?? dumps(result);
  if (verbose && !quiet) text += `\ntook ${((performance.now() - started) / 1000).toFixed(2)}s`;
  return text ? writeOut(`${text}\n`) : Promise.resolve();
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
    const started = performance.now();
    await printResult(cmd, await call(graph), started);
  } finally {
    await graph.close();
  }
}

/**
 * Drop the active namespace, or count what it holds with --dry-run, asking for its name on a terminal.
 *
 * @param cmd (Command): the command being run.
 * @param graph (SelfGraph): the open graph.
 * @param opts ({ yes?: true; dryRun?: true; confirm?: string }): the command's options.
 * @return (Promise<DropNamespaceResult>): the namespace and what was deleted, or would be.
 */
async function dropNamespace(
  cmd: { optsWithGlobals(): GlobalOptions },
  graph: SelfGraph,
  opts: { yes?: true; dryRun?: true; confirm?: string },
): Promise<DropNamespaceResult> {
  const dryRun = opts.dryRun ?? false;
  let confirm = opts.confirm ?? null;
  if (!dryRun && !opts.yes) {
    throw new ValidationError("drop-namespace needs --yes to drop the namespace, or --dry-run to count what it holds", {
      field: "yes",
    });
  }
  if (!dryRun && confirm === null && process.stdin.isTTY) {
    const prompt = createInterface({ input: process.stdin, output: process.stderr });
    try {
      confirm = (await prompt.question(`type the namespace name to drop ${pyRepr(graph.namespace)}: `)).trim();
    } catch {
      confirm = "";
    } finally {
      prompt.close();
    }
  }
  const result = await graph.dropNamespace({ dry_run: dryRun, confirm });
  if (result.nodes === 0) {
    note(
      cmd,
      `namespace ${pyRepr(result.namespace)} holds nothing; ${selfgraphCommand()} namespaces lists the ones that hold data`,
    );
  }
  return result;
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

const NOT_READABLE = new Set(["EISDIR", "EACCES", "EPERM", "EBUSY"]);

/**
 * Whether a path is a SQLite database file, by its header.
 *
 * @param path (string): the file or folder.
 * @return (boolean): true for a SQLite file.
 */
export function isSqlite(path: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (exc) {
    if (NOT_READABLE.has((exc as NodeJS.ErrnoException).code ?? "")) return false;
    throw exc;
  }
  try {
    const head = Buffer.alloc(16);
    return (
      fstatSync(fd).isFile() && readSync(fd, head, 0, 16, 0) === 16 && head.toString("latin1") === "SQLite format 3\0"
    );
  } catch (exc) {
    if (NOT_READABLE.has((exc as NodeJS.ErrnoException).code ?? "")) return false;
    throw exc;
  } finally {
    closeSync(fd);
  }
}

/**
 * Copy every namespace of a Kuzu or SQLite file, history included, into this project's HydraDB node or a new file.
 *
 * @param from (string | undefined): the Kuzu or SQLite file, default this project's SQLite file, else its Kuzu file, else ~/.selfgraph/default.kuzu.
 * @param to (string | undefined): a new or empty SQLite file to copy into instead of this project's HydraDB node, or the LadybugDB file with toStore ladybug (default this project's).
 * @param start (boolean | "volume"): start the project's node with graph-node or Docker when none runs.
 * @param toStore (string | undefined): ladybug to copy into a LadybugDB file, else undefined.
 * @param into (GraphSettings | undefined): the store settings to copy into instead, its namespaces kept apart from the target's others; no migrated marker is written.
 * @param only (string | undefined): with into, the one namespace to copy, else every one.
 * @param scope (GraphSettings | undefined): the settings whose database, tenant, and sub_tenant scope this project's HydraDB node, so the copy lands where later commands read, whose telemetry settings the copying graphs follow, and whose kuzu_busy_timeout the read of a Kuzu source waits; undefined for the node's default database.
 * @return (Promise<Record<string, unknown>>): the source path, the target path or URI, and the nodes and edges written per namespace.
 */
async function migrateGraph(
  from: string | undefined,
  to: string | undefined,
  start: boolean | "volume",
  toStore?: string,
  into?: GraphSettings,
  only?: string,
  scope?: GraphSettings,
): Promise<Record<string, unknown>> {
  if (into && (to !== undefined || toStore !== undefined)) {
    const flag = to !== undefined ? "--to" : "--to-store";
    throw new ValidationError(
      `cannot pass both --store and ${flag} to migrate; --store copies into the store it names and ${flag} into a file, so drop one`,
      { field: "store" },
    );
  }
  const source = databasePath(from || olderFile());
  if (!existsSync(source)) {
    throw new ValidationError(`there is no Kuzu or SQLite graph at ${pyRepr(source)}; pass --from with its path`, {
      field: "from",
    });
  }
  const settings = into && checkSettings({ ...into, namespace: only || into.namespace });
  const kind = settings ? storeKind(settings) : "";
  const file =
    settings && FILE_STORES.includes(kind)
      ? databasePath(settings.uri || (kind === "kuzu" ? kuzuFile() : defaultStorePath(kind)))
      : "";
  if (file && existsSync(file) && realpathSync(file) === realpathSync(source)) {
    throw new ValidationError(
      `cannot migrate ${pyRepr(source)} into itself; pass --uri with another store, or --from with the file to copy`,
      { field: "uri" },
    );
  }
  const options = scope ? reporting(scope) : {};
  const wait = namingVariable(scope ?? {}, () => busyTimeout(scope?.kuzu_busy_timeout ?? null, "kuzu_busy_timeout", 0));
  const reader = isSqlite(source) ? new SQLiteStore(source) : new KuzuStore(source, { busyTimeout: wait });
  if (settings) {
    const store = buildStore(
      kind === "kuzu" || kind === "ladybug" ? settings : { ...settings, kuzu_busy_timeout: null },
    );
    const address = settings.uri ?? (store as { uri?: string }).uri;
    const uri = file || (address ? maskUri(address) : `bolt://127.0.0.1:${(store as LocalHydraDBStore).port}`);
    const hint =
      `drop each there with ${selfgraphCommand()} drop-namespace --yes and the same --store and --namespace, copy into ` +
      `another store, or copy one into a new namespace with ${selfgraphCommand()} export snapshot and import snapshot`;
    return { from: source, to: uri, namespaces: await copyGraph(reader, store, uri, hint, only, true, options) };
  }
  const ladybug = toStore === "ladybug";
  const open = (path: string): GraphStore => (ladybug ? new LadybugStore(path) : new SQLiteStore(path));
  const sidecars = ladybug ? ["", ".wal"] : ["", "-wal", "-shm"];
  if (ladybug && !to) {
    to = defaultStorePath("ladybug");
    privateDefault(to, "ladybug");
  }
  if (!to) {
    privateDefault(defaultStorePath("hydradb"), "hydradb");
    const local = new LocalHydraDBStore(
      defaultStorePath("hydradb"),
      scope?.database ?? null,
      start,
      scope?.tenant ?? null,
      scope?.sub_tenant ?? null,
    );
    const uri = `bolt://127.0.0.1:${local.port}`;
    const copied = await copyGraph(
      reader,
      local,
      uri,
      `drop each with ${selfgraphCommand()} --store hydradb --namespace NAME drop-namespace --yes, or pass --to with a new SQLite file`,
      undefined,
      false,
      options,
    );
    writeFileSync(join(local.folder, "migrated"), `${source}\n`);
    return { from: source, to: `bolt://127.0.0.1:${local.port}`, namespaces: copied };
  }
  const target = databasePath(to);
  const suffix = extname(target).toLowerCase();
  if ((suffix === ".kuzu" || suffix === ".ladybug") && suffix !== `.${toStore}`) {
    throw new ValidationError(
      `cannot migrate into ${pyRepr(target)}: migrate writes a SQLite file, or a LadybugDB file with --to-store ladybug, not Kuzu; pass --to with a .sqlite file, or add --to-store ladybug for a .ladybug file`,
      { field: "to" },
    );
  }
  if (existsSync(target)) {
    const existing = new SelfGraph(open(target), options);
    try {
      if ((await existing.namespaces()).length || (await existing.store.countNodesByNs(L_SCHEMA)).size) {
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
    copied = await copyGraph(reader, open(work), work, "pass --to with a new file", undefined, false, options);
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
    if (!LOGGED_WARNINGS.includes(w.code)) log(`${w.code}: ${w.message}`, "warning", w.code);
  }
  return result;
}

/**
 * Split UTF-8 bytes into lines at each LF, CR, or CRLF, as Python reads a file, and no other separator.
 *
 * @param input (AsyncIterable<Buffer | string>): the UTF-8 bytes; a line with invalid ones throws when it is reached.
 * @return (AsyncGenerator<string>): the lines without their ends.
 */
async function* textLines(input: AsyncIterable<Buffer | string>): AsyncGenerator<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let first = true;
  const decode = (bytes: string) => {
    const text = decoder.decode(Buffer.from(bytes, "latin1"));
    const line = first ? text.replace(/^\uFEFF/, "") : text;
    first = false;
    return line;
  };
  let held: string[] = [];
  let cr = false;
  for await (const chunk of input) {
    const text = (chunk as Buffer).toString("latin1");
    if (!text) continue;
    const parts = (cr && text.startsWith("\n") ? text.slice(1) : text).split(/\r\n|\n|\r/);
    cr = text.endsWith("\r");
    const tail = parts.pop()!;
    for (const part of parts) {
      yield decode(held.join("") + part);
      held = [];
    }
    held.push(tail);
  }
  const rest = decode(held.join(""));
  if (rest) yield rest;
}

/**
 * Read a JSONL file of facts objects, or stdin for "-", a line at a time, and join each size lines into one.
 *
 * @param path (string): the file path, or "-".
 * @param size (number): the most lines to join.
 * @return (AsyncGenerator<[number, Record<string, unknown[]>]>): the last line number of each batch and its joined facts; the file is closed when the caller stops early too.
 */
export async function* jsonlBatches(path: string, size: number): AsyncGenerator<[number, Record<string, unknown[]>]> {
  const input = path === "-" ? process.stdin : createReadStream(path);
  let batch: Record<string, unknown[]> = Object.create(null);
  let [last, count] = [0, 0];
  try {
    for await (const line of textLines(input)) {
      last += 1;
      if (!pyStrip(line)) continue;
      const facts = parseJson(line, ` on line ${last} of ${pyRepr(path)}`, "path");
      if (!isPlainObject(facts) || !Object.values(facts).every(Array.isArray)) {
        throw new ValidationError(`line ${last} of ${pyRepr(path)} is not a facts object of lists`, { field: "path" });
      }
      for (const [key, items] of Object.entries(facts)) {
        batch[key] ??= [];
        for (const item of items as unknown[]) batch[key].push(item);
      }
      count += 1;
      if (count === size) {
        yield [last, { ...batch }];
        [batch, count] = [Object.create(null), 0];
      }
    }
  } catch (exc) {
    if (exc instanceof SelfGraphError) throw exc;
    if ((exc as { code?: string }).code === "ERR_ENCODING_INVALID_ENCODED_DATA") {
      throw new ValidationError(`cannot read ${pyRepr(path)}: not valid UTF-8; save the file as UTF-8 and try again`, {
        field: "path",
      });
    }
    throw new ValidationError(`cannot read ${pyRepr(path)}: ${(exc as Error).message}`);
  } finally {
    if (input !== process.stdin) input.destroy();
  }
  if (count) yield [last, { ...batch }];
}

/**
 * Join the results of several insert.facts calls into one, with each list and count added up.
 *
 * @param results (InsertResult[]): the results, at least one.
 * @return (InsertResult): the last result with the records, warnings, and outcomes of all of them.
 */
function joined(results: InsertResult[]): InsertResult {
  const last = results.at(-1) as InsertResult;
  const added = results[0]!.source_id !== null && results[0]!.status === "created";
  const lists = ["entities", "relations", "preferences", "decisions", "warnings", "held", "merges"] as const;
  const outcomes = Object.fromEntries(
    Object.entries(last.outcomes).map(([kind, counts]) => [
      kind,
      Object.fromEntries(
        Object.keys(counts).map((name) => [
          name,
          results.reduce((n, r) => n + (r.outcomes[kind]?.[name as Outcome] ?? 0), 0),
        ]),
      ),
    ]),
  );
  return {
    ...last,
    ...Object.fromEntries(lists.map((name) => [name, results.flatMap((r) => r[name] as unknown[])])),
    status: new Set(results.map((r) => r.status)).size === 1 ? last.status : added ? "created" : "updated",
    outcomes,
  } as InsertResult;
}

/**
 * Log a code index run's warnings, then note on stderr each file's notices and the source files no parser reads.
 *
 * @param cmd (Command): the command being run.
 * @param result (CodeIndexResult): the run's result.
 * @return (CodeIndexResult): the same result, its warnings worded for the CLI.
 */
function codeReported(cmd: { optsWithGlobals(): GlobalOptions }, result: CodeIndexResult): CodeIndexResult {
  inserted(result);
  const found = new Map<string, string[]>();
  for (const n of result.notices) found.set(n.path, [...(found.get(n.path) ?? []), n.message]);
  for (const [path, messages] of found) {
    const more = messages.length > 1 ? `, and ${messages.length - 1} more` : "";
    note(cmd, `${path || "./"}: ${count(messages.length, "notice")}: ${messages[0]}${more}`);
  }
  const extensions = new Map<string, number>();
  for (const s of result.skipped) {
    const ext = extname(s.path).toLowerCase();
    if (ext && (s.reason === "no_grammar" || (s.reason === "unsupported" && SOURCE_EXTENSIONS.has(ext)))) {
      extensions.set(ext, (extensions.get(ext) ?? 0) + 1);
    }
  }
  if (extensions.size) {
    const counts = [...extensions]
      .sort(([a], [b]) => comparePy(a, b))
      .map(([ext, n]) => `${ext} ${n}`)
      .join(", ");
    const total = count(
      [...extensions.values()].reduce((a, b) => a + b, 0),
      "source file",
    );
    note(cmd, `${total} not indexed, as no parser reads them: ${counts}`);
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
  dryRun?: true;
  force?: true;
  watch?: true;
  watchInterval?: number;
  fullResult?: true;
  resolver?: string;
  contradiction?: string;
  chunking?: Chunking;
  chunkSize?: number;
  chunkOverlap?: number;
};

/**
 * A commander parser for a positive number of seconds.
 *
 * @param value (string): the flag value.
 * @return (number): the seconds.
 */
const secondsArg = (value: string) => {
  const unit = value.slice(-1);
  const scale = Object.hasOwn(SECOND_UNITS, unit) ? SECOND_UNITS[unit] : undefined;
  const number = scale === undefined ? value : value.slice(0, -1);
  const n = Number(number) * (scale ?? 1);
  if (number.trim() === "" || !(n > 0) || !Number.isFinite(n)) {
    throw new ValidationError(
      `--watch-interval expects a positive number of seconds, or one with a unit such as 5s or 1m, got ${pyRepr(value)}`,
      { field: "watch_interval" },
    );
  }
  return n;
};

/**
 * Refuse --watch-interval without --watch.
 *
 * @param o (SyncFlags | CodeFlags): the sync or code index command's flags.
 */
function checkWatch(o: { watch?: true; watchInterval?: number }): void {
  if (o.watchInterval !== undefined && o.watch === undefined) {
    throw new ValidationError("--watch-interval needs --watch", { field: "watch_interval" });
  }
}

/**
 * Sync the changed files of a folder, leaving the others as they are, and print each distinct warning on stderr
 * once, with the number of files that gave it when more than one did.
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
  holdLogged = true;
  let result: SyncResult;
  try {
    result = await syncFiles(graph, folder, scan, changed, {
      remove_missing: o.removeMissing === true,
      resolver: (o.resolver as ResolverMode | undefined) ?? null,
      contradiction: o.contradiction as ContradictionMode | undefined,
      chunking: o.chunking,
      chunk_size: o.chunkSize ?? null,
      chunk_overlap: o.chunkOverlap ?? null,
      force: o.force === true,
      dry_run: o.dryRun === true,
    });
  } finally {
    holdLogged = false;
  }
  const seen = new Map<string, { code: string; message: string; sources: Set<string | null> }>();
  for (const w of surfaced(result).warnings) {
    const key = `${w.code}\0${w.message}`;
    const entry = seen.get(key) ?? { code: w.code, message: w.message, sources: new Set<string | null>() };
    entry.sources.add(w.source_id ?? null);
    seen.set(key, entry);
  }
  for (const { code, message, sources } of seen.values()) {
    const files = [...sources].filter((source) => source !== null).length;
    log(`${code}: ${files > 1 ? `${files} files: ${message}` : message}`, "warning", code);
  }
  return result;
}

/**
 * Without --remove-missing, warn on stderr about the synced files that are gone or now ignored.
 *
 * @param graph (SelfGraph): the open graph.
 * @param folder (string): the synced folder.
 * @param o (SyncFlags): the sync command's flags.
 * @param scan (FolderScan): the folder's scan.
 */
async function stillCurrent(graph: SelfGraph, folder: string, o: SyncFlags, scan: FolderScan): Promise<void> {
  if (o.removeMissing) return;
  const plan = await syncFiles(graph, folder, scan, new Set(), { remove_missing: true, dry_run: true });
  const gone = plan.sources.filter((s) => s.status === "removed").map((s) => s.source_id);
  if (gone.length) {
    const more = gone.length > 5 ? ` and ${gone.length - 5} more` : "";
    log(
      `sources of files gone or now ignored stay current: ${gone.slice(0, 5).join(", ")}${more}; --remove-missing retires them`,
    );
  }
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
 * @param o (SyncFlags): the sync command's flags; watchInterval holds the seconds between polls, or undefined for 2.
 * @return (AsyncGenerator<string>): a line with the folder, its file count, and the poll seconds, then one line per source each sync added, updated, moved, removed, or failed.
 */
export async function* watchFolder(graph: SelfGraph, folder: string, o: SyncFlags): AsyncGenerator<string> {
  const globs = (o.glob.length ? o.glob : SYNC_GLOBS).map(globPattern);
  const seconds = o.watchInterval ?? 2;
  let seen: Map<string, string> | null = null;
  const files = scanFolder(folder, globs).found.size;
  yield `watching ${folder}: ${files} file${files === 1 ? "" : "s"}, every ${seconds}s`;
  for (;;) {
    const scan = scanFolder(folder, globs);
    let found = scan.found;
    const changed = new Set([...found].filter(([path, stamp]) => seen?.get(path) !== stamp).map(([path]) => path));
    const gone = seen !== null && o.removeMissing === true && [...seen.keys()].some((path) => !found.has(path));
    if (seen === null || changed.size || gone) {
      let result: SyncResult;
      try {
        result = await syncCliFiles(graph, folder, o, scan, changed);
        if (seen === null) await stillCurrent(graph, folder, o, scan);
      } catch (exc) {
        log(`sync failed: ${summarizeError(exc)}`);
        await sleep(seconds * 1000);
        continue;
      }
      if (seen !== null && result.sources.some((s) => s.status === "failed")) found = new Map([...seen, ...found]);
      for (const source of result.sources) {
        if (source.status !== "unchanged") {
          yield changedLine(source.status, movedName(source.source_id, source.moved_from), source.source_diff);
        }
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
  checkWatch(o);
  if (o.watch === undefined) {
    const globs = (o.glob.length ? o.glob : SYNC_GLOBS).map(globPattern);
    return emit(cmd, async (g) => {
      const scan = scanFolder(directory, globs);
      const result = await syncCliFiles(g, directory, o, scan, new Set(scan.found.keys()));
      await stillCurrent(g, directory, o, scan);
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

const ANALYZE_KEYS = [
  ...ENTRY_SETTINGS,
  "auth",
  "auth_env",
  "start_local",
  "schema",
  "schema_mode",
  "redact",
  "sqlite_busy_timeout",
  "kuzu_busy_timeout",
  "telemetry",
  "telemetry_url",
];

type InstallFlags = {
  global?: true;
  dryRun?: true;
  remove?: true;
  tools?: string;
  readOnly?: true;
  force?: true;
  sessionHook?: true;
  check?: true;
  url?: string;
  unset?: string[] | undefined;
};

/**
 * Plan the MCP server's files for each agent, and install the packages the server needs, writing no config.
 *
 * @param cmd (Command): the install or analyze command.
 * @param agents (string[]): the agents named on the command line.
 * @param o (InstallFlags): the command's flags.
 * @return (Change[]): the planned changes.
 */
function plannedInstall(cmd: { optsWithGlobals(): GlobalOptions }, agents: string[], o: InstallFlags): Change[] {
  const settings = o.url === undefined ? connectSettings(cmd) : settingsOf(cmd);
  const all = givenSettings(cmd, settings);
  const { tools: _, read_only: __, ...given } = all;
  const url = o.url ?? null;
  const first = Object.keys(all)[0];
  const refused = first ?? (o.unset?.length ? "unset" : undefined);
  if (url !== null && refused !== undefined)
    throw new ValidationError(
      `--url connects to a running server, which reads its own settings; drop --${refused.replaceAll("_", "-")}`,
      { field: "url" },
    );
  const changes = planInstall(agents, {
    user: o.global === true,
    remove: o.remove === true,
    ...serverCommand(homedir()),
    settings:
      url === null
        ? {
            ...Object.fromEntries(Object.entries(envStore(given, settings)).filter(([key]) => !o.unset?.includes(key))),
            ...given,
          }
        : {},
    url,
    cwd: process.cwd(),
    home: homedir(),
    tools: o.tools === undefined ? null : settings.tools,
    readOnly: o.readOnly === true,
    force: o.force === true,
    sessionHook: o.sessionHook ? hookCommand(process.argv[1] ?? "") : null,
    check: o.check === true,
    unset: o.unset ?? [],
  });
  if (o.sessionHook && !o.remove && !o.check && ![...LANGUAGES.keys()].some(available))
    throw new ValidationError(MISSING_CODE_GRAMMAR, { code: "missing_package" });
  const packages = changes.flatMap((change) => change.packages ?? []);
  if (!o.dryRun && !o.remove && !o.check && changes.some((change) => change.packages))
    installServer(homedir(), packages);
  return changes;
}

/**
 * Write the planned files and print one line per file.
 *
 * @param cmd (Command): the install or analyze command.
 * @param changes (Change[]): the planned changes.
 * @param o (InstallFlags): the command's flags.
 */
async function applyInstall(
  cmd: { optsWithGlobals(): GlobalOptions },
  changes: Change[],
  o: InstallFlags,
): Promise<void> {
  const settings = settingsOf(cmd);
  await writeOut(`${applyChanges(changes, o.dryRun === true).join("\n")}\n`);
  process.stderr.write(
    memoryNotes(changes)
      .map((note) => `note: ${note}\n`)
      .join(""),
  );
  const remote = settings.uri && storeKind(settings) === "hydradb";
  if (changes.length && !o.remove && remote && !o.url && !settings.auth_env && !parseAuth(settings.auth)?.[1].trim())
    process.stderr.write(`warning: ${HYDRADB_INSTALL_WARNING}\n`);
  const left = o.remove ? hooked() : [];
  if (left.length)
    process.stderr.write(
      `warning: ${left.join(", ")} still run code index in the background; ` +
        `remove them with ${selfgraphCommand()} code hook install --remove\n`,
    );
}

/**
 * Index the current folder's code, sync its docs folder when it has one, and find who calls its most called code.
 *
 * @param settings (GraphSettings): the store settings.
 * @param cwd (string | null): the working folder the agent's entry sets, where its store opens.
 * @return ([string[], string | null]): the lines to print, and the id queried or null when no call resolved.
 */
async function buildFirstGraph(settings: GraphSettings, cwd: string | null): Promise<[string[], string | null]> {
  const graph = inEntryFolder(cwd, storeKind(settings), () => SelfGraph.connect(settings));
  try {
    const { totals } = inserted(await graph.code.index(["."], { remove_missing: false }));
    const count = Object.entries(totals.files).reduce((sum, [status, n]) => sum + (status === "removed" ? 0 : n), 0);
    const lines = [`code: ${count} files, ${totals.entities} entities, ${totals.relations} relations`];
    if (statSync("docs", { throwIfNoEntry: false })?.isDirectory()) {
      const scan = scanFolder("docs", SYNC_GLOBS.map(globPattern));
      const { sources } = await syncCliFiles(graph, "docs", { glob: [] }, scan, new Set(scan.found.keys()));
      checkFailed ||= sources.some((source) => source.status === "failed");
      lines.push(`docs: ${sources.length} files`);
    }
    const calls = await graph.relations.list({ type: "CALLS", limit: MAX_PAGE_LIMIT });
    const counts = new Map<string, number>();
    for (const { from_entity, to_entity } of calls.items)
      if (to_entity !== from_entity) counts.set(to_entity, (counts.get(to_entity) ?? 0) + 1);
    const top = [...counts].sort(([a, m], [b, n]) => n - m || comparePy(a, b))[0]?.[0] ?? null;
    if (top !== null) {
      const impact = await graph.code.impact(top, { max_depth: 1, limit: 5 });
      lines.push(`what calls ${impact.start.name}:`);
      lines.push(...impact.reached.map((hit) => `  ${hit.entity.name} (${hit.entity.id})`));
    }
    return [lines, top];
  } finally {
    await graph.close();
  }
}

/**
 * Run a function in the working folder an agent's entry sets, where its server resolves its store.
 *
 * @param cwd (string | null): the folder, or null to stay in this one.
 * @param kind (string): the store kind an error names.
 * @param run (() => T): the function.
 * @return (T): what the function returns; throws StoreError when the folder does not open.
 */
function inEntryFolder<T>(cwd: string | null, kind: string, run: () => T): T {
  const here = process.cwd();
  if (cwd !== null)
    try {
      process.chdir(databasePath(cwd));
    } catch (cause) {
      throw new StoreError(
        `nothing was installed: the MCP server cannot open its ${kind} store: its cwd ${pyRepr(cwd)} is not a folder`,
        { code: "store_unreachable", field: "cwd", cause },
      );
    }
  try {
    return run();
  } finally {
    process.chdir(here);
  }
}

/**
 * Resolve an agent entry's store file in the folder its server starts in.
 *
 * @param settings (GraphSettings): the settings the entry's server starts with.
 * @param cwd (string | null): the working folder the entry sets.
 * @return ([GraphSettings, string]): the settings to open, and what names their graph, equal for entries that open the same one.
 */
function openedBy(settings: GraphSettings, cwd: string | null): [GraphSettings, string] {
  const kind = storeKind(settings);
  const embedded = FILE_STORES.includes(kind);
  if (embedded && settings.uri === ":memory:")
    throw new ValidationError(
      "analyze cannot build an in-memory graph, which is gone when the command ends; pass a file path as --uri",
      { field: "uri" },
    );
  return inEntryFolder(cwd, kind, () => {
    const uri = embedded && settings.uri && !splitScheme(settings.uri)[0] ? databasePath(settings.uri) : settings.uri;
    const { database, tenant, sub_tenant, namespace } = settings;
    const names = [database ?? null, tenant ?? null, sub_tenant ?? null, namespace || "default"];
    return [{ ...settings, uri }, JSON.stringify([kind, uri || defaultStorePath(kind), ...names])];
  });
}

/**
 * Build a first graph of the current folder in the store the agents' MCP server opens, then set the agents up.
 *
 * @param cmd (Command): the analyze command.
 * @param agents (string[]): the agents named on the command line.
 * @param o (InstallFlags): the command's flags.
 */
async function analyze(cmd: { optsWithGlobals(): GlobalOptions }, agents: string[], o: InstallFlags): Promise<void> {
  const settings = connectSettings(cmd);
  const changes = plannedInstall(cmd, agents, o);
  const entries = installedSettings(changes);
  const servers = entries.map(([entry, cwd]) =>
    openedBy(
      {
        ...DEFAULT_SETTINGS,
        read_only: settings.read_only,
        ...Object.fromEntries(ANALYZE_KEYS.map((key) => [key, entry[key] || settings[key as keyof GraphSettings]])),
      },
      cwd,
    ),
  );
  if (new Set(servers.map(([, graph]) => graph)).size > 1)
    throw new ValidationError(
      "the agents' selfgraph entries open different stores or namespaces; name one agent, or pass --store, " +
        "--uri, and --namespace",
      { field: "agents" },
    );
  const [shown, cwd] = entries[0]!;
  const [lines, top] = await buildFirstGraph(servers[0]![0], cwd);
  await applyInstall(cmd, changes, o);
  const flags = ENTRY_SETTINGS.flatMap((key) =>
    shown[key] && secretOf({ [key]: shown[key] }) === undefined ? [`--${key.replaceAll("_", "-")}`, shown[key]] : [],
  );
  const query = top === null ? ["namespaces"] : ["code", "impact", top, "--depth", "1"];
  const folder = cwd === null ? "" : `cd ${shellQuote(databasePath(cwd))} && `;
  lines.push(`next: ${folder}${[selfgraphCommand(), ...[...flags, ...query].map(shellQuote)].join(" ")}`);
  await writeOut(`${lines.join("\n")}\n`);
}

type CodeFlags = {
  ref?: string;
  language: string[];
  ignore: string[];
  keepMissing?: true;
  scip?: string[];
  watch?: true;
  watchInterval?: number;
  fullResult?: true;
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
    scip: o.scip?.length ? o.scip : null,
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
  const pending: [string, string, Rule[], string, Rule[]][] = [];
  for (const root of roots) {
    let lead = "";
    let outer: Rule[] = [];
    let excluded = false;
    let depends: string[] = [];
    try {
      [lead, outer, excluded, , depends] = outerRules(root);
    } catch {}
    for (const path of depends) {
      try {
        const info = statSync(path, { bigint: true });
        found.set(resolve(path), `${info.mtimeNs}:${info.size}`);
      } catch {
        found.set(resolve(path), "-1:-1");
      }
    }
    if (!excluded) {
      const extra = parseRules(patterns.join("\n"), lead);
      pending.push([root, "", [...SKIPPED_RULES, ...outer], lead ? `${lead}/` : "", extra]);
    }
  }
  while (pending.length) {
    const [directory, rel, rules, at, extra] = pending.pop()!;
    try {
      const entries = readdirSync(directory, { withFileTypes: true });
      const names = entries.map((entry) => entry.name);
      const local = [...rules, ...ignoreRules(directory, (at + rel).replace(/\/$/, ""), names)[0]];
      for (const entry of entries) {
        const path = join(directory, entry.name);
        const child = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (!entry.name.startsWith(".") && !ignored([...local, ...extra], at + child, true)) {
            pending.push([path, child, local, at, extra]);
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
 * @param o (CodeFlags): the command's flags; watchInterval holds the seconds between polls, or undefined for 2.
 * @param report ((result: CodeIndexResult) => CodeIndexResult): prints each run's warnings and notes.
 * @return (AsyncGenerator<string>): one line per file each run added, updated, or removed.
 */
export async function* watchCode(
  graph: SelfGraph,
  directories: string[],
  o: CodeFlags,
  report: (result: CodeIndexResult) => CodeIndexResult = inserted,
): AsyncGenerator<string> {
  const seconds = o.watchInterval ?? 2;
  let seen: Map<string, string> | null = null;
  for (;;) {
    const [real] = await checkRoots(directories);
    const found = codeStamps(real, o.ignore);
    if (seen === null || seen.size !== found.size || [...found].some(([path, stamp]) => seen!.get(path) !== stamp)) {
      for (const entry of report(await graph.code.index(directories, codeOptions(o))).files) {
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
  checkWatch(o);
  if (o.watch !== undefined && directories.some((root) => remoteName(root) !== null)) {
    throw new ValidationError("watch requires local code roots", { field: "watch" });
  }
  if (o.watch === undefined) {
    return emit(cmd, async (g) => {
      const result = codeReported(cmd, await g.code.index(directories, codeOptions(o)));
      if (!result.files.length) note(cmd, "code index found no file it can index");
      return boundedCodeIndex(toJsonable(result) as Record<string, unknown>, o.fullResult === true || inText(cmd));
    });
  }
  const graph = SelfGraph.connect(connectSettings(cmd));
  try {
    for await (const line of watchCode(graph, directories, o, (r) => codeReported(cmd, r))) await writeOut(`${line}\n`);
  } finally {
    await graph.close();
  }
}

function paging<A extends unknown[], O extends OptionValues, G extends OptionValues>(cmd: Command<A, O, G>) {
  return cmd
    .option("--cursor <cursor>", "opaque cursor from a previous page's next_cursor")
    .option(
      "--limit <n>",
      `page size, 1 to ${MAX_PAGE_LIMIT}; pass the printed next_cursor as --cursor for the next page`,
      intArg("--limit"),
      DEFAULT_PAGE_LIMIT,
    );
}

/**
 * Add the --as-of and --known-at flags of a point read.
 *
 * @param cmd (Command): the get command.
 * @return (Command): the command with the flags.
 */
function pointInTime<A extends unknown[], O extends OptionValues, G extends OptionValues>(cmd: Command<A, O, G>) {
  return cmd
    .option("--as-of <iso>", `read it as of this time (${ISO})`, timeArg("as_of"))
    .option("--known-at <iso>", `read only what the graph held at this time (${ISO})`, timeArg("known_at"));
}

/**
 * The as_of and known_at options of a point read, from the flags pointInTime added.
 *
 * @param o ({ asOf?: string; knownAt?: string }): the parsed flags.
 * @return (GetOptions): the read options.
 */
const at = (o: { asOf?: string; knownAt?: string }): GetOptions => ({ as_of: o.asOf, known_at: o.knownAt });

const callResolver = () =>
  new Option("--resolver <mode>", "entity resolution for this insert (default: the global --resolver)")
    .choices(RESOLVER_MODES)
    .argParser(choiceArg("--resolver", RESOLVER_MODES));

function entityCommands(program: Command<[], GlobalOptions>): void {
  const ent = program
    .command("entity")
    .description("create, get, list, find, evidence, merges, merge, unmerge, retype, update, or delete entities");
  ent
    .command("create")
    .description("create an entity; fail if its id exists, except a placeholder is filled")
    .requiredOption("--name <name>", "the entity name")
    .requiredOption("--type <type>", "the entity type, such as Person")
    .option("--id <id>", "the id to store it under (default: TYPE:NAME in id form)")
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
  pointInTime(ent.command("get").description("print one entity").argument("<id>", "the entity id")).action(
    (id, o, cmd) => emit(cmd, (g) => g.entities.get(id, at(o)).then(found(g, "Entity", id))),
  );
  paging(
    ent
      .command("list")
      .description("list entities, filtered by type or name")
      .option("--type <type>", "only entities of this type")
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
    .command("find")
    .description("look up the entities a name, an alias, or an external id could mean")
    .argument("[name]", "a name or alias, or none with --external-id")
    .option("--external-id <SYSTEM=ID>", "match this external id instead", collect, [])
    .option("--type <type>", "keep only this type and its subtypes")
    .option("--fuzzy", "also match similar names, as a fuzzy merge would")
    .option("--limit <n>", "most matches to return (default 10)", intArg("--limit"))
    .action((name, o, cmd) =>
      emit(cmd, (g) =>
        listed(
          g.entities.find(name ?? null, {
            external_id: o.externalId.length ? kv(o.externalId, "--external-id", true) : null,
            type: o.type,
            fuzzy: Boolean(o.fuzzy),
            limit: o.limit,
          }),
        ),
      ),
    );
  paging(
    ent.command("evidence").description("list the evidence supporting an entity").argument("<id>", "the entity id"),
  ).action((id, o, cmd) => emit(cmd, (g) => g.entities.evidence(id, { cursor: o.cursor, limit: o.limit })));
  paging(
    ent.command("merges").description("list the entities merged into an entity").argument("<id>", "the entity id"),
  ).action((id, o, cmd) => emit(cmd, (g) => g.entities.merges(id, { cursor: o.cursor, limit: o.limit })));
  ent
    .command("merge")
    .description("merge ABSORBED into SURVIVOR as entity resolution would")
    .option("--dry-run", "print what would move and write nothing")
    .option("--note <text>", "why the entities are merged, kept on the merge record")
    .option("--actor <name>", "who merges them, kept on the merge record")
    .argument("<survivor>", "the entity id that stays")
    .argument("<absorbed>", "the entity id merged into it")
    .action((survivor, absorbed, o, cmd) =>
      emit(cmd, (g) =>
        g.entities.merge(survivor, absorbed, {
          dry_run: Boolean(o.dryRun),
          note: o.note ?? null,
          actor: o.actor ?? null,
        }),
      ),
    );
  ent
    .command("unmerge")
    .description("reverse a merge by merge id")
    .argument("<id>", "the merge id")
    .action((id, _o, cmd) => emit(cmd, (g) => g.entities.unmerge(id)));
  ent
    .command("retype")
    .description("give one entity a new type and id, keeping its relations and history")
    .option("--dry-run", "print what would move and write nothing")
    .argument("<id>", "the entity id")
    .argument("<type>", "the new type")
    .action((id, type, o, cmd) => emit(cmd, (g) => g.entities.retype(id, type, { dry_run: Boolean(o.dryRun) })));
  ent
    .command("update")
    .description("change an entity's name, type, aliases, external ids, or properties")
    .argument("<id>", "the entity id")
    .option("--name <name>", "the new name")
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
    .command("delete")
    .description("delete an entity with its relations, preferences, and decisions")
    .argument("<id>", "the entity id")
    .action((id, _o, cmd) => emit(cmd, (g) => g.entities.delete(id)));
  bulkCommands(ent, "entities");
}

/**
 * Add update-many and delete-many, which call graph.<resource>.updateMany and deleteMany.
 *
 * @param sub (Command): the resource's command.
 * @param resource ("entities" | "relations"): the graph attribute.
 * @return (void): nothing.
 */
function bulkCommands(sub: Command, resource: "entities" | "relations"): void {
  sub
    .command("update-many")
    .argument("<path>", "the JSON file, or '-' to read it from stdin")
    .description(`update many ${resource} in one write from a JSON list of {id, fields} ('-' for stdin)`)
    .action((path, _o, cmd) =>
      emit(cmd, (g) => g[resource].updateMany(readJson(path, "path") as Array<{ id: string }>)),
    );
  sub
    .command("delete-many")
    .argument("<ids...>", "the ids to delete")
    .description(`delete many ${resource} in one write; ids not stored are skipped`)
    .action((ids, _o, cmd) => emit(cmd, (g) => g[resource].deleteMany(ids)));
}

function relationCommands(program: Command<[], GlobalOptions>): void {
  const rel = program
    .command("relation")
    .description(
      "create, get, list, versions, evidence, update, correct, end, certify, uncertify, or delete relations",
    );
  rel
    .command("create")
    .description("create a relation; fail if its current id exists, except a retired relation is reasserted")
    .argument("<FROM>", "the entity id the relation starts at")
    .argument("<TYPE>", "the relation type, such as WORKS_AT")
    .argument("<TO>", "the entity id the relation points to")
    .option("--id <id>", "the id to store it under (default: derived from FROM, TYPE, and TO)")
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
  pointInTime(
    rel.command("get").description("print the current version of a relation").argument("<id>", "the relation id"),
  ).action((id, o, cmd) =>
    emit(cmd, (g) =>
      currentRelation(g, id, "use relation versions or relation list --include-invalidated", at(o)).then(
        found(g, "Relation", id),
      ),
    ),
  );
  paging(
    rel
      .command("list")
      .description("list current relations, filtered by endpoint or type")
      .option("--from <id>", "only relations from this entity id")
      .option("--relation-type <type>", "only relations of this type")
      .option("--type <type>", "alias of --relation-type")
      .option("--to <id>", "only relations to this entity id")
      .option("--certified", "list only certified relations")
      .option("--no-certified", "list only relations that are not certified")
      .option("--include-invalidated", "also list relations a contradiction retired")
      .option("--as-of <iso>", `list the relations valid at this time (${ISO})`, timeArg("as_of"))
      .option("--known-at <iso>", `list only what the graph held at this time (${ISO})`, timeArg("known_at"))
      .option("--valid-from <iso>", `inclusive start of an event-time range (${ISO})`, timeArg("valid_from"))
      .option("--valid-to <iso>", `exclusive end of the event-time range (${ISO})`, timeArg("valid_to"))
      .addOption(validModeOption()),
  ).action((o, cmd) =>
    emit(cmd, (g) =>
      g.relations.list({
        from_entity: o.from,
        type: o.relationType ?? o.type,
        to_entity: o.to,
        cursor: o.cursor,
        limit: o.limit,
        certified: o.certified,
        include_invalidated: o.includeInvalidated === true,
        as_of: o.asOf,
        known_at: o.knownAt,
        valid_from: o.validFrom,
        valid_to: o.validTo,
        valid_mode: o.validMode,
      }),
    ),
  );
  rel
    .command("versions")
    .description("list every version of a relation, newest first")
    .argument("<id>", "the relation id")
    .option("--oldest-first", "list the oldest version first")
    .action((id, o, cmd) => emit(cmd, (g) => listed(g.relations.versions(id, { newest_first: !o.oldestFirst }))));
  paging(
    rel.command("evidence").description("list the evidence supporting a relation").argument("<id>", "the relation id"),
  ).action((id, o, cmd) => emit(cmd, (g) => g.relations.evidence(id, { cursor: o.cursor, limit: o.limit })));
  rel
    .command("update")
    .description("make a new version with changed properties")
    .argument("<id>", "the relation id")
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
    .command("correct")
    .description("fix when a relation version took effect, in place, instead of adding one")
    .argument("<id>", "the relation id")
    .requiredOption("--event-time <iso>", `when the version really took effect (${ISO})`, timeArg("event_time"))
    .option("--revision <n>", "the revision to correct (default: the current one)", intArg("--revision"))
    .action((id, o, cmd) =>
      emit(cmd, (g) => g.relations.correct(id, { event_time: o.eventTime, revision: o.revision ?? null })),
    );
  rel
    .command("end")
    .description("end a relation at a time with nothing replacing it, keeping its history")
    .argument("<id>", "the relation id")
    .option("--at <iso>", `when it stopped being true (default: now; ${ISO})`, timeArg("at"))
    .option("--evidence <JSON>", `add ${EVIDENCE_HELP}`, collect, [])
    .action((id, o, cmd) =>
      emit(cmd, (g) => g.relations.end(id, { at: o.at ?? null, evidence: evidenceOf(o.evidence) })),
    );
  rel
    .command("certify")
    .description("mark a current relation as verified, so nothing retires it automatically")
    .argument("<id>", "the relation id")
    .requiredOption("--by <name>", "who verified it")
    .option("--note <text>", "why, kept with the certification")
    .action((id, o, cmd) => emit(cmd, (g) => g.relations.certify(id, { by: o.by, note: o.note })));
  rel
    .command("uncertify")
    .description(
      "remove a relation's certification; under supersede this retires it when newer facts fill its max_count",
    )
    .argument("<id>", "the relation id")
    .action((id, _o, cmd) => emit(cmd, (g) => g.relations.uncertify(id)));
  rel
    .command("delete")
    .description("delete a relation, its versions, and decision traces that use it as a step")
    .argument("<id>", "the relation id")
    .action((id, _o, cmd) => emit(cmd, (g) => g.relations.delete(id)));
  bulkCommands(rel, "relations");
}

function preferenceCommands(program: Command<[], GlobalOptions>): void {
  const pref = program.command("preference").description("create, get, list, versions, update, or delete preferences");
  pref
    .command("create")
    .description("create a preference; fail if its id exists; retires its opposite stance")
    .argument("<subject>", "subject entity id")
    .argument("<key>", "what the preference is for, such as database")
    .argument("<value>", "value entity id (an existing entity, e.g. tool:hydradb)")
    .option("--id <id>", "the id to store it under (default: derived from SUBJECT, --stance, KEY, and VALUE)")
    .addOption(
      new Option("--stance <stance>", "preference, or disinterest to record a dislike")
        .choices(Stance.options)
        .argParser(choiceArg("--stance", Stance.options))
        .default(DEFAULT_STANCE),
    )
    .option("--about <id>", "entity id the preference is about")
    .option("--strength <x>", "how strong the preference is, from 0 to 1", floatArg("--strength"))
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
  pointInTime(
    pref.command("get").description("print the current version of a preference").argument("<id>", "the preference id"),
  ).action((id, o, cmd) => emit(cmd, (g) => g.preferences.get(id, at(o)).then(found(g, "Preference", id))));
  paging(
    pref
      .command("list")
      .description("list current preferences, for one subject or all (omit subject)")
      .argument("[subject]", "subject entity id (omit to list every subject)")
      .option("--key <key>", "only preferences with this key")
      .addOption(
        new Option("--stance <stance>", "only preferences with this stance")
          .choices(Stance.options)
          .argParser(choiceArg("--stance", Stance.options)),
      ),
  ).action((subject, o, cmd) =>
    emit(cmd, (g) =>
      g.preferences.list(subject ?? null, { key: o.key, stance: o.stance, cursor: o.cursor, limit: o.limit }),
    ),
  );
  pref
    .command("update")
    .description("make a new version with a changed strength or properties")
    .argument("<id>", "the preference id")
    .option("--strength <x>", "the new strength, from 0 to 1", floatArg("--strength"))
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
    .command("versions")
    .description("list every version of a preference, newest first")
    .argument("<id>", "the preference id")
    .option("--oldest-first", "list the oldest version first")
    .action((id, o, cmd) => emit(cmd, (g) => listed(g.preferences.versions(id, { newest_first: !o.oldestFirst }))));
  pref
    .command("delete")
    .description("delete a preference and its versions")
    .argument("<id>", "the preference id")
    .action((id, _o, cmd) => emit(cmd, (g) => g.preferences.delete(id)));
}

/**
 * Erase a source for good, or list what would go with --dry-run.
 *
 * @param graph (SelfGraph): the open graph.
 * @param id (string): the source id.
 * @param opts ({ yes?: true; dryRun?: true }): the command's options.
 * @return (Promise<SourceEraseResult>): what was erased, or would be.
 */
function eraseSource(graph: SelfGraph, id: string, opts: { yes?: true; dryRun?: true }): Promise<SourceEraseResult> {
  if (!opts.dryRun && !opts.yes) {
    throw new ValidationError(
      "source erase needs --yes to erase the source, or --dry-run to list what it would delete",
      {
        field: "yes",
      },
    );
  }
  return graph.sources.erase(id, { dry_run: opts.dryRun ?? false });
}

function sourceCommands(program: Command<[], GlobalOptions>): void {
  const src = program.command("source").description("list, get, check, retire, or erase what one source wrote");
  paging(
    src.command("list").description("list stored sources with their versions and counts of what each backs"),
  ).action((o, cmd) => emit(cmd, (g) => g.sources.list({ cursor: o.cursor, limit: o.limit })));
  src
    .command("get")
    .description("print one source")
    .argument("<id>", "the source id")
    .action((id, _o, cmd) => emit(cmd, (g) => g.sources.get(id).then(found(g, "Source", id))));
  src
    .command("check")
    .description("list the evidence quotes that drifted from a source's current text; - reads stdin")
    .argument("<id>", "the source id")
    .argument("<file>", "the source's current text, or - for stdin")
    .action((id, file, _o, cmd) => emit(cmd, (g) => g.sources.checkQuotes(id, readText(file))));
  src
    .command("retire")
    .description("retire a source: what only it states stops counting, history is kept")
    .argument("<id>", "the source id")
    .option("--at <iso>", `when the source stopped stating its facts (default now; ${ISO})`, timeArg("at"))
    .action((id, o, cmd) => emit(cmd, (g) => g.sources.retire(id, { at: o.at })));
  src
    .command("erase")
    .description("erase a source, its passages, and the facts only it wrote, for good")
    .argument("<id>", "the source id")
    .option("--yes", "confirm the erase, which cannot be undone")
    .option("--dry-run", "list what the erase would delete and write nothing")
    .action((id, o, cmd) => emit(cmd, (g) => eraseSource(g, id, o)));
}

function decisionCommands(program: Command<[], GlobalOptions>): void {
  const dec = program.command("decision").description("create, get, list, update, or delete decision traces");
  dec
    .command("create")
    .description("create a decision trace; fail if its id exists")
    .argument("<title>", "what was decided, in a few words")
    .option("--step <relation-id>", "relation id, in order (repeatable; default no steps)", collect, [])
    .option("--id <id>", "the id to store it under (default: derived from --actor and the title)")
    .option("--actor <id>", "actor entity id")
    .option("--summary <text>", "a short account of the decision")
    .option("--rationale <text>", "why it was made")
    .option("--outcome <id>", "outcome entity id")
    .option("--alternative <id>", "alternative entity id (repeatable)", collect, [])
    .addOption(
      new Option("--status <status>", "its status")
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
  pointInTime(dec.command("get").description("print one decision trace").argument("<id>", "the decision id")).action(
    (id, o, cmd) => emit(cmd, (g) => g.decisions.get(id, at(o)).then(found(g, "DecisionTrace", id))),
  );
  paging(
    dec
      .command("list")
      .description("list decision traces, filtered by actor or status")
      .option("--actor <id>", "actor entity id")
      .addOption(
        new Option("--status <status>", "only decisions with this status")
          .choices(Status.options)
          .argParser(choiceArg("--status", Status.options)),
      ),
  ).action((o, cmd) =>
    emit(cmd, (g) => g.decisions.list({ actor_entity: o.actor, status: o.status, cursor: o.cursor, limit: o.limit })),
  );
  dec
    .command("update")
    .description("change a decision trace's fields or steps")
    .argument("<id>", "the decision id")
    .option("--title <text>", "the new title")
    .option("--summary <text>", "the new summary")
    .option("--rationale <text>", "the new rationale")
    .addOption(
      new Option("--status <status>", "the new status")
        .choices(Status.options)
        .argParser(choiceArg("--status", Status.options)),
    )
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
    .command("delete")
    .description("delete a decision trace")
    .argument("<id>", "the decision id")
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
  const mt = program
    .command("maintenance")
    .description(
      "score relevance (decay), prune once or on a schedule (run), deduplicate relations, migrate-attributes, rename-type, or list duplicate-entities",
    );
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
    .option("--from-key <key>", "with rename: the property to rename")
    .option("--to-key <key>", "with rename: its new name")
    .option("--key <key>", "with drop or default: the property")
    .option("--value <literal>", "literal default, parsed as JSON or text", "null")
    .option("--apply", "apply the migration", false)
    .action((type, action, o, cmd) =>
      emit(cmd, (g) =>
        g.maintenance.migrateAttributes(type, action as "rename" | "drop" | "default", {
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
        listed(
          g.maintenance.duplicateEntities({
            type: o.type,
            threshold: o.threshold,
            limit: o.limit,
            max_comparisons: o.maxComparisons,
          }),
        ),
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
        "backend: hydradb, hydradb-cloud, neo4j, cypher, memgraph, falkordb, postgres, kuzu, ladybug, or sqlite (default $SELFGRAPH_STORE, else hydradb: this project's local node, or the server at --uri)",
      )
        .choices(STORES)
        .argParser(choiceArg("--store", STORES)),
    )
    .option(
      "--uri <uri>",
      "Bolt URI for neo4j/cypher/hydradb, host:port for falkordb, file path for kuzu, ladybug, or sqlite, API address for hydradb-cloud (default: one per project under ~/.selfgraph/projects)",
    )
    .option(
      "--auth <auth>",
      "'user:password', or a bare token (user neo4j); falkordb takes 'user:password' or a bare password for the default user; hydradb-cloud takes the API key; ignored by kuzu, ladybug, and sqlite",
    )
    .option("--auth-env <name>", "environment variable holding the --auth value, which must be set")
    .option(
      "--database <db>",
      "Bolt: database name (default: server default); FalkorDB: graph name (default selfgraph); hydradb-cloud: database name, required; ignored by kuzu, ladybug, and sqlite",
    )
    .option("--tenant <tenant>", "HydraDB tenant that scopes the database; ignored by every other store")
    .option("--sub-tenant <subTenant>", "HydraDB sub-tenant within --tenant; ignored by every other store")
    .option("--namespace <ns>", `graph namespace (default '${DEFAULT_SETTINGS.namespace}')`)
    .addOption(
      new Option(
        "--namespace-from <source>",
        "keep a graph per git branch or work tree, in the namespace NAMESPACE:branch:NAME or NAMESPACE:worktree:FOLDER-HASH (default off)",
      )
        .choices(NAMESPACE_SOURCES)
        .argParser(choiceArg("--namespace-from", NAMESPACE_SOURCES)),
    )
    .option(
      "--telemetry <boolean>",
      "send anonymous usage counts (on by default; false turns them off); see docs/telemetry.md",
    )
    .option("--telemetry-url <url>", "usage receiver URL; see docs/telemetry.md")
    .option("--llm-provider <provider>", "an AI SDK provider, e.g. anthropic, openai, google, ollama")
    .option("--llm-model <model>", "the model; a provider-prefixed one such as openai/gpt-4o-mini sets the provider")
    .option("--llm-api-key <key>", "the LLM key; SELFGRAPH_LLM_API_KEY keeps it out of the process list")
    .option("--llm-api-key-env <name>", "environment variable holding the LLM key, which must be set")
    .option("--llm-tasks <path>", "LLM task settings as inline JSON or a JSON file")
    .option("--llm-base-url <url>", "the LLM API address, for a proxy or a self-hosted model")
    .option("--llm-timeout <seconds>", "seconds to wait for each LLM call (default 120)")
    .option("--llm-concurrency <n>", "chunks to extract at once, each running the enabled LLM passes (default 4)")
    .option("--llm-max-tokens <n>", "most output tokens per LLM call (default 8192)")
    .option("--llm-max-retries <n>", "times to retry a failed LLM call (default 3)")
    .option("--llm-requests-per-minute <n>", "most LLM requests to start in a minute (default no limit)")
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
      new Option("--extraction <tier>", "text extraction tier (default: by level)")
        .choices(EXTRACTION_TIERS)
        .argParser(choiceArg("--extraction", EXTRACTION_TIERS)),
    )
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
    .option(
      "--start-local",
      "start this project's local HydraDB node when none runs (default $SELFGRAPH_START_LOCAL, else on)",
    )
    .option("--no-start-local", "never start this project's local HydraDB node")
    .addOption(
      new Option("--output <mode>", "auto: text on a terminal, else JSON (default $SELFGRAPH_OUTPUT, else auto)")
        .choices(OUTPUTS)
        .argParser(choiceArg("--output", OUTPUTS)),
    )
    .addOption(
      new Option("--color <when>", "color text and errors (default auto, honouring NO_COLOR, FORCE_COLOR)")
        .choices(COLORS)
        .argParser(choiceArg("--color", COLORS)),
    )
    .option("-q, --quiet", "print only ids, or nothing, on success; keep errors")
    .option(
      "-v, --verbose",
      "add warnings, tiers, and timings to text; -vv adds debug logs",
      (_v: string, n: number) => n + 1,
      0,
    )
    .option(
      "--sqlite-busy-timeout <seconds>",
      "seconds a SQLite statement waits for another writer's lock before write_conflict (default 5; 0 waits not at all)",
    )
    .option(
      "--kuzu-busy-timeout <seconds>",
      "seconds to wait for another process to close a Kuzu or LadybugDB file before store_locked (default 0; 0 waits not at all)",
    )
    .hook("preAction", (_program, action) => {
      const { llm_api_key_env, auth_env } = settingsOf(action);
      const misspelt = misspeltEnv(llm_api_key_env, process.env, auth_env ?? null);
      if (action.name() === "drop-namespace" && misspelt.length > 0) {
        const [name, meant] = misspelt[0]!;
        throw new ValidationError(`not dropping a namespace: ${misspeltEnvText(name, meant)}`, {
          code: "invalid_setting",
          field: meant.slice("SELFGRAPH_".length).toLowerCase(),
        });
      }
      const flagged = ["host", "port", "transport"]
        .map((key) => [`SELFGRAPH_${key.toUpperCase()}`, `--${key}`] as [string, string])
        .filter(([name]) => action.name() === "mcp" && process.env[name] !== undefined);
      for (const [name, meant] of action.name() === "doctor" ? [] : [...misspelt, ...flagged]) {
        process.stderr.write(`warning: ${misspeltEnvText(name, meant)}\n`);
      }
      const remote = action.name() === "install" && action.opts().url !== undefined;
      if (!UNCHECKED.has(action.name()) && !remote) checkedSettings.set(action, checkSettings(settingsOf(action)));
      const o: GlobalOptions = action.optsWithGlobals();
      const output = process.env.SELFGRAPH_OUTPUT;
      namingVariable({ output: o.output || output }, () => outputMode(o.output, output, process.stdout.isTTY === true));
      verbosity = Number(o.verbose ?? 0);
      const level = process.env.SELFGRAPH_LOG_LEVEL;
      const given = namingVariable({ log_level: level }, () => logLevel(level)) ?? "info";
      setLogger(o.quiet ? null : stderrLogger(Number(o.verbose ?? 0) > 1 ? "debug" : given));
    });

  program
    .command("init")
    .description("check the connection and create the store's indexes or constraints where the backend has them")
    .action((_o, cmd) =>
      emit(cmd, async (g) => {
        await g.initialize();
        const s = settingsOf(cmd);
        return { ok: true, store: resolvedKind(s), namespace: g.namespace, ...(await storePlace(g.store, s)) };
      }),
    );
  program
    .command("version")
    .description("print the installed version")
    .action((_o, cmd) => printResult(cmd, { selfgraph: version }, performance.now()));
  program
    .command("doctor")
    .description(
      "check the version, settings, extras, store, and agent configs, each with a fix; writes nothing and exits 1 when a check fails",
    )
    .action(async (_o, cmd) => {
      const started = performance.now();
      const report = await doctorReport(settingsOf(cmd));
      await printResult(cmd, checked(report, report.ok), started);
    });
  program
    .command("completion")
    .description("print a shell completion script for selfgraph")
    .addArgument(
      new Argument("<shell>", "the shell: bash, zsh, or fish").choices(SHELLS).argParser(choiceArg("shell", SHELLS)),
    )
    .action((shell) => writeOut(`${completionScript(program, shell)}\n`));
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
    .option("--token-file <PATH>", "read the bearer token from this file instead of --token")
    .option(
      "--allowed-host <host>",
      "on a loopback host, also accept this Host or Origin name, such as a reverse proxy's public name " +
        "(repeatable; default $SELFGRAPH_MCP_ALLOWED_HOSTS, comma-separated)",
      collect,
    )
    .option("--access-log", "log each served HTTP request on stderr")
    .option(
      "--read-only",
      "serve only the read tools and list_namespaces, plus use_namespace with --no-pin-namespace (default " +
        "$SELFGRAPH_READ_ONLY)",
    )
    .option("--no-read-only", "serve the write tools even with SELFGRAPH_READ_ONLY on")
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
    .option("--no-allow-remote-code", "refuse remote git URLs even with SELFGRAPH_ALLOW_REMOTE_CODE on")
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
      async (
        o: {
          transport?: string;
          host?: string;
          port?: string;
          token?: string;
          tokenFile?: string;
          allowedHost?: string[];
          accessLog?: boolean;
        } & MaintenanceOptions,
        cmd,
      ) => {
        const unused = (["host", "port"] as const).filter((key) => o[key] !== undefined).map((key) => `--${key}`);
        if (o.transport !== "http" && unused.length) {
          const verb = unused.length === 1 ? "is" : "are";
          process.stderr.write(`warning: ${unused.join(" and ")} ${verb} ignored without --transport http\n`);
        }
        if (o.transport !== "http") {
          if (process.stdin.isTTY) process.stderr.write(`${STDIO_NOTE}\n`);
          return runStdio(connectSettings(cmd), o);
        }
        const server = await runHttp(connectSettings(cmd), { ...o, allowedHosts: o.allowedHost });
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
    .option("--check", "print whether each file is what this version writes, write nothing, and exit 1 when one is not")
    .option(
      "--remove",
      "remove the selfgraph server, the skill, and the memory instructions, and each file and skill folder left empty",
    )
    .option(
      "--tools <profile>",
      "tool profile the server serves: core, write, admin, or all (default: a global entry's or core)",
    )
    .option("--read-only", "serve only the read tools; a global entry that already is stays read-only")
    .option(
      "--pin-namespace",
      "keep every session in --namespace, or with --no-pin-namespace let a read-only server switch; written to the " +
        "entry's env as SELFGRAPH_PIN_NAMESPACE",
    )
    .option("--no-pin-namespace", "let a read-only server switch namespaces")
    .option("--force", "overwrite skill files edited since install wrote them")
    .option(
      "--session-hook",
      `claude only: add a SessionStart hook to .claude/settings.json that runs ${selfgraphCommand()} code index in the background`,
    )
    .option(
      "--url <url>",
      "connect to a running HTTP server at this address instead of starting one; the agent sends the bearer token from SELFGRAPH_MCP_TOKEN in its own environment",
    )
    .option(
      "--unset <SETTING>",
      "drop a setting an earlier install wrote to the entry, such as namespace (repeatable)",
      collect,
      [],
    )
    .configureHelp({ showGlobalOptions: true })
    .action(async (agents: string[], o, cmd) => {
      if (o.check && (o.dryRun || o.remove))
        throw new ValidationError("--check cannot be combined with --dry-run or --remove", { field: "check" });
      const changes = plannedInstall(cmd, agents, o);
      if (!o.check) {
        await applyInstall(cmd, changes, o);
        if (o.remove || o.dryRun) return;
        const shared = installedSettings(changes).some(([entry]) => (entry.namespace ?? "default") === "default");
        if (shared && hookSharesDefault()) note(cmd, SHARED_NAMESPACE);
        return;
      }
      const states = changeStates(changes, homedir());
      const fixes = new Set(states.flatMap((row) => row.fix ?? []));
      checked(states, !fixes.size);
      const lines = states.map((row) => `${row.agent}: ${row.state} ${row.shown}`);
      return writeOut(`${[...lines, ...[...fixes].map((fix) => `next: ${fix}`)].join("\n")}\n`);
    });
  program
    .command("analyze")
    .summary(ANALYZE_HELP)
    .description(`${ANALYZE_HELP}; it calls no LLM and uses the store install writes to the agent's config`)
    .argument("[AGENT...]", `${AGENTS.join(", ")} (default: every agent whose config folder exists)`)
    .configureHelp({ showGlobalOptions: true })
    .action((agents: string[], o, cmd) => analyze(cmd, agents, o));
  program
    .command("llm")
    .description("configure LLM extraction")
    .command("enable")
    .description("install the LLM packages and merge settings into existing agent entries")
    .argument("<model>", "provider/model")
    .argument("[AGENT...]", "agents to update (default: each one with a selfgraph entry)")
    .option(
      "--api-key-env <name>",
      "environment variable holding the key (default: the provider's own, such as OPENAI_API_KEY)",
    )
    .option("--global", "update the user-level config")
    .option("--dry-run", "print what would change and install or write nothing")
    .action(async (model, agents: string[], o, cmd) => {
      const separator = model.indexOf("/");
      if (separator < 1 || separator === model.length - 1)
        throw new ValidationError("model must be provider/model", { field: "model" });
      if (o.apiKeyEnv !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(o.apiKeyEnv))
        throw new ValidationError("api_key_env must be an environment variable name", { field: "api_key_env" });
      const settings = {
        ...givenSettings(cmd),
        llm_provider: model.slice(0, separator),
        llm_model: model.slice(separator + 1),
        ...(o.apiKeyEnv === undefined ? {} : { llm_api_key_env: o.apiKeyEnv }),
      };
      const packages = llmServerPackages(settingsFromEnv(settings));
      const changes = planInstall(agents, {
        user: o.global === true,
        remove: false,
        ...serverCommand(homedir()),
        settings,
        cwd: process.cwd(),
        home: homedir(),
        existingOnly: true,
      });
      if (!changes.length)
        throw new ValidationError(`no existing selfgraph entry; run ${selfgraphCommand()} install AGENT first`, {
          field: "agents",
        });
      if (!o.dryRun) installServer(homedir(), [...packages, ...changes.flatMap((change) => change.packages ?? [])]);
      await writeOut(`${applyChanges(changes, o.dryRun === true, true).join("\n")}\n`);
    });
  const schema = program
    .command("schema")
    .summary("print the active schema, or import or export a Neo4j, Ossie, or OGS one")
    .description(
      "schema: print the active schema (--schema FILE, else the one stored in the namespace), or null\n" +
        "schema import [--from neo4j|ossie|ogs] FILE: convert a Neo4j graph schema, an Apache Ossie ontology, or an OGS document\n" +
        "schema codegen FILE [--check FILE]: generate TypeScript models from schema JSON, or check a generated file\n" +
        "schema from-tables FILE: draft a schema from table metadata without reading rows or opening a connection\n" +
        "schema export [--to neo4j|ossie|ogs]: print the active schema as a Neo4j, Apache Ossie, or OGS document\n" +
        "schema suggest [--extend] [--min-count N] [--format selfgraph|neo4j]: suggest a schema from the stored types",
    )
    .action((_o, cmd) =>
      emit(cmd, async (g) => {
        if (g.schema === null) await g.initialize();
        if (g.schema === null) writeNote(NO_SCHEMA);
        return g.schema;
      }),
    );
  schema
    .command("codegen")
    .description("generate TypeScript models from schema JSON, or '-' for stdin")
    .option("--check <file>", "fail when FILE is not what codegen writes for this schema")
    .argument("<path>", "the schema JSON file, or '-' for stdin")
    .action((path, o, cmd) => {
      connectSettings(cmd);
      const source = generateSchemaTypes(readJson(path) as Schema);
      if (o.check === undefined) return writeOut(source);
      if (readText(o.check) !== source) {
        throw new ValidationError(`${pyRepr(o.check)} is out of date; run schema codegen again`, { field: "check" });
      }
    });
  schema
    .command("from-tables")
    .description("draft a schema from table metadata JSON, or '-' for stdin")
    .argument("<path>", "the table metadata JSON file, or '-' for stdin")
    .action((path, _o, cmd) => {
      connectSettings(cmd);
      return printResult(cmd, fromTables(readJson(path) as object[]), performance.now());
    });
  schema
    .command("import")
    .description("convert a Neo4j graph schema, Ossie ontology, or OGS JSON file, or '-' for stdin, and print it")
    .argument("<path>", "the Neo4j graph schema, Ossie ontology, or OGS JSON file, or '-' for stdin")
    .addOption(
      new Option("--from <format>", "the source format")
        .choices(["neo4j", "ossie", "ogs"])
        .argParser(choiceArg("--from", ["neo4j", "ossie", "ogs"]))
        .default("neo4j"),
    )
    .action((path, o, cmd) =>
      emit(cmd, async () => {
        const data = readJson(path);
        if (o.from !== "neo4j") {
          const { schema: converted, warnings } = o.from === "ossie" ? fromOssie(data) : fromOgs(data);
          for (const warning of warnings) log(`schema import: ${warning}`);
          return converted;
        }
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
    .description("print the active schema (--schema) as a Neo4j graph schema, Ossie ontology, or OGS document")
    .addOption(
      new Option("--to <format>", "the target format")
        .choices(["neo4j", "ossie", "ogs"])
        .argParser(choiceArg("--to", ["neo4j", "ossie", "ogs"]))
        .default("neo4j"),
    )
    .action((o, cmd) =>
      emit(cmd, async (g) => {
        if (g.schema === null) await g.initialize();
        if (g.schema === null)
          throw new ValidationError(`no schema to export; ${NO_SCHEMA}`, { code: "schema_required" });
        if (o.to === "ogs") return toOgs(g.schema);
        return o.to === "ossie" ? toOssie(g.schema) : toNeo4jOntology(g.schema);
      }),
    );
  schema
    .command("suggest")
    .description("suggest a schema from the types, properties, and endpoints stored")
    .option("--extend", "print only what the active schema (--schema) lacks")
    .option("--min-count <n>", "fewest items a type or property needs (default 1)", intArg("--min-count"), 1)
    .option("--counts", "also print how many stored items back each suggestion")
    .addOption(
      new Option("--format <format>", "the output format")
        .choices(["selfgraph", "neo4j"])
        .argParser(choiceArg("--format", ["selfgraph", "neo4j"]))
        .default("selfgraph"),
    )
    .action((o, cmd) =>
      emit(cmd, async (g) => {
        const found = await g.suggestSchema({ extend: o.extend === true, min_count: o.minCount, counts: true });
        const draft = o.format === "neo4j" ? toNeo4jOntology(found.draft) : found.draft;
        return o.counts === true ? { draft, counts: found.counts } : draft;
      }),
    );
  program
    .command("readiness")
    .description(
      "check the store is reachable and the namespace holds data, with counts and lint; exits 1 when not ready",
    )
    .action((_o, cmd) => {
      const settings = checkedSettings.get(cmd) ?? settingsOf(cmd);
      const absent = absentStore(settings);
      if (absent) {
        const unopened = Object.fromEntries(STORE_METHODS.map((name) => [name, () => undefined]));
        const { tiers } = buildGraph(settings, unopened as unknown as GraphStore);
        return printResult(cmd, checked({ ...absent, tiers }, false), performance.now());
      }
      return emit(cmd, async (g) => {
        const report = await g.readiness();
        return checked(report, report.ready);
      });
    });
  program
    .command("namespaces")
    .description("list the store's namespaces that hold data, with counts, and the active one")
    .action((_o, cmd) => emit(cmd, (g) => namespaceListing(g)));
  program
    .command("drop-namespace")
    .description("delete everything the active namespace stores, history, tombstones, and schema included")
    .option("--yes", "confirm the drop, which cannot be undone")
    .option("--dry-run", "count what the drop would delete and write nothing")
    .option("--confirm <NAME>", "the namespace name, which must match the active one (asked on a terminal)")
    .action((o, cmd) => emit(cmd, (g) => dropNamespace(cmd, g, o)));
  program
    .command("migrate")
    .description(
      "copy every namespace of a Kuzu or SQLite graph file, history included, into the store --store names (only --namespace when given), else this project's HydraDB node",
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
      const started = performance.now();
      const settings = settingsOf(cmd);
      const start = startLocalSetting(settings.start_local);
      const only = cmd.optsWithGlobals().namespace || process.env.SELFGRAPH_NAMESPACE;
      const into = settings.store ? settings : undefined;
      await printResult(cmd, await migrateGraph(o.from, o.to, start, o.toStore, into, only, settings), started);
    });
  program
    .command("check-answerable")
    .description("judge whether the graph holds what a question asks about; words join into one")
    .argument("[question...]", "the question; unquoted words join into one")
    .option("--term <phrase>", "a key phrase to check instead of the question's words (repeatable)", collect, [])
    .option("--as-of <iso>", `judge the graph as of this time (${ISO})`, timeArg("as_of"))
    .option("--known-at <iso>", `judge only what the graph held at this time (${ISO})`, timeArg("known_at"))
    .option("--depth <n>", "most hops between matched entities", intArg("--depth"), 3)
    .action((words, o, cmd) =>
      emit(cmd, (g) =>
        g.checkAnswerable((words.length ? words : o.term).join(" "), {
          terms: o.term.length ? o.term : null,
          as_of: o.asOf,
          known_at: o.knownAt,
          depth: o.depth,
        }),
      ),
    );
  const exporter = program.command("export").description("export the graph");
  for (const format of ["mermaid", "dot"] as const) {
    exporter
      .command(format)
      .description(`write a namespace or subgraph as ${format}`)
      .argument("[file]", STDOUT_FILE)
      .option("--type <type>", "include entities of this type and its subtypes, and their depth-hop neighbors")
      .option("--query <query>", "retrieve a subgraph for this question")
      .option("--depth <n>", "hops from each selected entity", intArg("--depth"), 1)
      .option("--max-nodes <n>", "most nodes (default 200)", intArg("--max-nodes"), 200)
      .action((file: string | undefined, o, cmd) =>
        emit(cmd, async (g) => {
          checkDiagramBounds(o.depth, o.maxNodes);
          const ids = o.query !== undefined ? undefined : await selectDiagramEntities(g, o.maxNodes, { type: o.type });
          const subgraph: Subgraph =
            ids?.length === 0
              ? { entities: [], relations: [], preferences: [], decisions: [] }
              : (
                  await g.retrieve(o.query ?? null, {
                    entity_ids: ids,
                    depth: o.depth,
                    k: o.maxNodes,
                    max_nodes: o.maxNodes,
                  })
                ).subgraph;
          const text =
            format === "mermaid" ? mermaidNote(cmd, subgraphMermaid(subgraph), "--max-nodes") : subgraphDot(subgraph);
          if (file === undefined || file === "-") return new Text(text);
          writeCliFile(file, `${text}\n`, "diagram", "file");
          return { file, entities: subgraph.entities.length, relations: subgraph.relations.length };
        }),
      );
  }
  exporter
    .command("obsidian")
    .description("write the namespace as an Obsidian vault of Markdown notes into DIRECTORY")
    .argument("<directory>", "the vault folder to write")
    .option(
      "--force",
      "write into a non-empty DIRECTORY, overwriting notes of the same name and removing the notes an earlier export wrote that this one does not",
    )
    .action((directory: string, o, cmd) => emit(cmd, (g) => exportObsidian(g, directory, o.force === true)));
  exporter
    .command("facts")
    .description("write the namespace's current state as insert facts JSON to FILE, or '-' or none for stdout")
    .argument("[file]", STDOUT_FILE)
    .action((file: string | undefined, _o, cmd) =>
      emit(cmd, async (g) => {
        const facts = await g.exportFacts();
        if (file === undefined || file === "-") return facts;
        try {
          writeFileSync(file, `${dumps(facts)}\n`, "utf8");
        } catch (exc) {
          throw new ValidationError(`cannot write the facts to ${pyRepr(file)}: ${writeError(exc)}`, { field: "file" });
        }
        return {
          file,
          ...Object.fromEntries(
            Object.entries(facts).flatMap(([key, items]) => (Array.isArray(items) ? [[key, items.length]] : [])),
          ),
        };
      }),
    );
  program
    .command("view")
    .description("write a self-contained interactive HTML graph view")
    .option("--out <file>", "the HTML file to write", "graph.html")
    .option("--query <query>", "retrieve a subgraph for this question")
    .option("--entity <id>", "start from this entity id")
    .option("--depth <n>", "hops from each start entity", intArg("--depth"), 2)
    .option("--max-nodes <n>", "most nodes (default 200)", intArg("--max-nodes"), 200)
    .option("--as-of <iso>", `read the graph as of this time (${ISO})`, timeArg("as_of"))
    .option("--known-at <iso>", `read only what the graph held at this time (${ISO})`, timeArg("known_at"))
    .action((o, cmd) =>
      emit(cmd, async (g) => {
        checkDiagramBounds(o.depth, o.maxNodes);
        const historical = o.asOf !== undefined || o.knownAt !== undefined;
        let ids: string[] | undefined;
        if (o.query === undefined) {
          if (o.entity !== undefined) {
            const found = historical ? await g.entities.get(o.entity, { as_of: o.asOf, known_at: o.knownAt }) : null;
            ids = historical ? (found !== null ? [found.id] : []) : [o.entity];
          } else {
            ids = await selectDiagramEntities(g, o.maxNodes, { as_of: o.asOf, known_at: o.knownAt });
          }
        }
        const retrieval =
          ids?.length === 0
            ? null
            : await g.retrieve(o.query ?? null, {
                entity_ids: ids,
                depth: o.depth,
                max_nodes: o.maxNodes,
                as_of: o.asOf,
                known_at: o.knownAt,
                numbered: true,
              });
        const payload: GraphHtmlData = {
          ...(retrieval?.subgraph ?? { entities: [], relations: [], preferences: [], decisions: [] }),
          context_records: retrieval?.context_records ?? [],
          evidence: retrieval?.evidence ?? [],
          record_evidence: retrieval ? await collectViewEvidence(g, retrieval, historical) : {},
          hubs: retrieval?.hubs ?? [],
          conflicts: retrieval?.conflicts ?? [],
        };
        writeCliFile(o.out, graphHtml(payload), "graph view", "out");
        return { file: o.out, entities: payload.entities.length, relations: payload.relations.length };
      }),
    );
  exporter
    .command("snapshot")
    .description(
      "write every stored row of the namespace, history included, as JSONL to FILE, or '-' or none for stdout",
    )
    .option("--force", "replace FILE even when the namespace holds nothing to export")
    .option("--allow-inconsistent", "export from any store without waiting for or holding writers, so stop them first")
    .argument("[file]", STDOUT_FILE)
    .action((file: string | undefined, o, cmd) =>
      emit(cmd, async (g) => {
        const rows = await g.exportSnapshot({ allow_inconsistent: o.allowInconsistent === true });
        const text = rows.map((row) => pyJsonDumps(row, { sortKeys: true, ensureAscii: false })).join("\n");
        if (file === undefined || file === "-") return new Text(text);
        const empty = o.force !== true && !rows.some((row) => row.kind === "node");
        try {
          if (empty && lstatSync(file, { throwIfNoEntry: false })) {
            throw new ValidationError(
              `cannot write the snapshot to ${pyRepr(file)}: namespace ${pyRepr(g.namespace)} holds nothing to export and the ` +
                "file exists; pass --namespace with the namespace to export, or --force to replace the file",
              { field: "file" },
            );
          }
          replaceFile(file, `${text}\n`);
        } catch (exc) {
          if (exc instanceof ValidationError) throw exc;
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
    .command("snapshot")
    .description("restore snapshot JSONL from FILE ('-' for stdin) into an empty namespace")
    .option(
      "--replace",
      "check FILE, then drop what the namespace holds and restore FILE in its place, in one transaction where the store has them",
    )
    .argument("<file>", "the snapshot JSONL file, or '-' for stdin")
    .action((file: string, o, cmd) =>
      emit(cmd, async (g) => {
        const lines = readText(file)
          .split("\n")
          .map((line, i) => [line, i + 1] as const)
          .filter(([line]) => line.trim());
        const rows = lines.map(([line, n]) => parseJson(line, ` in ${pyRepr(file)} line ${n}`, "file"));
        let counts: Awaited<ReturnType<typeof g.importSnapshot>>;
        try {
          counts = await g.importSnapshot(rows as Record<string, unknown>[], { replace: o.replace === true });
        } catch (exc) {
          const row = exc instanceof ValidationError ? /^snapshot row ([0-9]+) /.exec(exc.message) : null;
          if (row === null || Number(row[1]) >= lines.length) throw exc;
          const line = lines[Number(row[1])]![1];
          const error = exc as ValidationError;
          throw new ValidationError(`${error.message} (line ${line} of ${pyRepr(file)})`, {
            code: error.code,
            field: error.field ?? undefined,
          });
        }
        const head = rows[0] as Record<string, unknown> | undefined;
        if (typeof head?.namespace === "string" && head.namespace !== g.namespace) {
          note(
            cmd,
            `the snapshot was exported from namespace ${pyRepr(head.namespace)} and is now in ${pyRepr(g.namespace)}`,
          );
        }
        return { file, namespace: g.namespace, ...counts };
      }),
    );
  maintenanceCommands(program);
  program
    .command("query")
    .description("run one raw Cypher statement; it can write and is not scoped to the namespace")
    .addHelpText("after", QUERY_EXAMPLES)
    .argument("<cypher>", "the statement, in the backend's own Cypher dialect")
    .option("--param <KEY=VALUE>", `query parameter (repeatable)${JSON_VALUE}`, collect, [])
    .option("--read-only", "run only a single read, with the store opened read-only (default $SELFGRAPH_READ_ONLY)")
    .action((cypher, o, cmd) =>
      emit(cmd, (g) => {
        const query = queryText(cypher);
        if (switchSetting(settingsOf(cmd).read_only)) requireRead(query, "query");
        return checkedCypher(g, query, bindParams(query, kv(o.param, "--param")));
      }),
    );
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
        if (o.json || (cmd.optsWithGlobals().output ?? process.env.SELFGRAPH_OUTPUT) === "json") {
          return o.timeline ? diffTimelineView(result) : result;
        }
        const events = o.timeline ? diffTimeline(result) : null;
        for (const limitation of result.limitations) note(cmd, limitation);
        const lines = [`Changes (${jsonIso(result.since)}, ${jsonIso(result.until)}]`];
        const more = result.next_cursor === null ? [] : [`Next cursor: ${result.next_cursor}`];
        if (events !== null) return new Text([...lines, ...events.map(timelineLine), ...more].join("\n"));
        lines.push(...diffLines(result));
        return new Text([...lines, ...more].join("\n"));
      }),
    );
  program
    .command("retrieve")
    .description("retrieve graph context for a query; unquoted words join into one query")
    .addHelpText("after", RETRIEVE_EXAMPLES)
    .argument("[query...]", "the query; unquoted words join into one (none with --entity)")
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
    .option("--diversity <n>", "move repeated records down, 0 to 1", floatArg("--diversity"), 0)
    .option("--depth <n>", "traversal hops", intArg("--depth"), RETRIEVE_DEFAULTS.depth)
    .option("--k <n>", "seed count", intArg("--k"), RETRIEVE_DEFAULTS.k)
    .option("--max-nodes <n>", "entity cap", intArg("--max-nodes"), RETRIEVE_DEFAULTS.max_nodes)
    .option("--budget-tokens <n>", "context budget", intArg("--budget-tokens"), RETRIEVE_DEFAULTS.budget_tokens)
    .option(
      "--max-passages <n>",
      "most source passages, 0 for none",
      intArg("--max-passages"),
      RETRIEVE_DEFAULTS.max_passages,
    )
    .option("--type <type>", "keep only entities of this type and its subtypes (repeatable)", collect, [])
    .option("--relation-type <type>", "walk and keep only this relation type (repeatable)", collect, [])
    .option("--source-id <id>", "keep only what this source supports (repeatable)", collect, [])
    .option("--as-of <iso>", `read the graph as of this time (${ISO})`, timeArg("as_of"))
    .option("--known-at <iso>", `read only what the graph held at this time (${ISO})`, timeArg("known_at"))
    .option("--valid-from <iso>", `inclusive start of an event-time range (${ISO})`, timeArg("valid_from"))
    .option("--valid-to <iso>", `exclusive end of the event-time range (${ISO})`, timeArg("valid_to"))
    .addOption(validModeOption())
    .option("--at-commit <SHA>", AT_COMMIT)
    .option("--skip-hubs", "do not walk through entities with 50 or more relations")
    .addOption(
      new Option("--context-format <name>", "how the context text is laid out")
        .choices(CONTEXT_FORMATS)
        .argParser(choiceArg("--context-format", CONTEXT_FORMATS))
        .default("prompt"),
    )
    .option("--context-only", "print context to stdout and passage sources to stderr")
    .option("--numbered", "number each context record and list them in evidence")
    .option("--number-passages-only", "with --numbered, number only the source passages")
    .option("--explain", EXPLAIN)
    .action((words, o, cmd) =>
      emit(cmd, async (g) => {
        const result = await g.retrieve(words.length ? queryText(words.join(" ")) : null, {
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
          number_passages_only: o.numberPassagesOnly === true,
          rerank: o.rerank,
          diversity: o.diversity,
          context_format: o.contextFormat as ContextFormat,
          explain: o.explain === true,
          max_passages: o.maxPassages,
          types: listOrNull(o.type),
          relation_types: listOrNull(o.relationType),
          source_ids: listOrNull(o.sourceId),
        });
        if (result.reason != null) note(cmd, `retrieve found no context: ${result.reason} (${location(cmd, g)})`);
        if (!o.contextOnly) return result;
        const sources = result.context_records
          .filter((r) => r.kind === "passage")
          .flatMap((r, i) => (r.source_id ? [`  #${r.n ?? i + 1} ${pyRepr(r.source_id)}`] : []));
        return new Text(result.context, sources.join("\n"));
      }),
    );
  program
    .command("check-citations")
    .description("check an answer's [n] citations against retrieve --numbered evidence; exits 1 when not ok")
    .argument("<ANSWER_FILE>", "the answer text file, or - for stdin")
    .requiredOption("--evidence <file>", "the JSON that retrieve --numbered printed, or a list of its evidence records")
    .action((file, o, cmd) => {
      const started = performance.now();
      const report = checkCitations(readText(file), readJson(o.evidence));
      return printResult(cmd, checked(report, report.ok), started);
    });
  program
    .command("search")
    .description("rank the entities and passages matching a query; unquoted words join")
    .argument("<query...>", "the query; unquoted words join into one")
    .option(
      "--type <type>",
      "keep only entities of this type and its subtypes, passages stay unless --kind entity (repeatable)",
      collect,
      [],
    )
    .addOption(
      new Option("--kind <kind>", "return only entities or only passages")
        .choices(KINDS)
        .argParser(choiceArg("--kind", KINDS)),
    )
    .option("--source-id <id>", "keep only what this source supports (repeatable)", collect, [])
    .option("--k <n>", "most hits", intArg("--k"), RETRIEVE_DEFAULTS.k)
    .option("--limit <n>", "alias of --k", intArg("--limit"))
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
    .option("--explain", EXPLAIN)
    .action((words, o, cmd) =>
      emit(cmd, (g) =>
        g.search(queryText(words.join(" ")), {
          types: listOrNull(o.type),
          kinds: o.kind ? [o.kind] : null,
          k: o.limit ?? o.k,
          seeds: o.seeds,
          rerank: o.rerank,
          as_of: o.asOf,
          known_at: o.knownAt,
          valid_from: o.validFrom,
          valid_to: o.validTo,
          valid_mode: o.validMode,
          explain: o.explain === true,
          source_ids: listOrNull(o.sourceId),
        }),
      ),
    );
  program
    .command("neighbors")
    .description("list the entities within --depth hops of an entity, nearest first")
    .argument("<id>", "the entity id to start from")
    .option("--depth <n>", `hops to walk, 1 to ${MAX_DEPTH}`, intArg("--depth"), NEIGHBORS_DEFAULTS.depth)
    .addOption(directionOption())
    .option("--relation-type <type>", "follow only relations of this type (repeatable)", collect, [])
    .option("--type <type>", "deprecated alias of --relation-type", collect, [])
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
            types: relationTypes(o, "neighbors"),
            limit: o.limit,
            as_of: o.asOf,
            known_at: o.knownAt,
            valid_from: o.validFrom,
            valid_to: o.validTo,
            valid_mode: o.validMode,
            at_commit: o.atCommit,
          }),
          o.format,
          cmd,
        ),
      ),
    );
  program
    .command("path")
    .description("find one shortest path between two entities")
    .argument("<FROM>", "the entity id to start from")
    .argument("<TO>", "the entity id to reach")
    .option("--max-depth <n>", `most hops, 1 to ${MAX_DEPTH}`, intArg("--max-depth"), PATH_DEFAULTS.max_depth)
    .option("--depth <n>", "alias of --max-depth", intArg("--depth"))
    .addOption(directionOption())
    .option("--relation-type <type>", "follow only relations of this type (repeatable)", collect, [])
    .option("--type <type>", "deprecated alias of --relation-type", collect, [])
    .option("--as-of <iso>", `walk the graph as of this time (${ISO})`, timeArg("as_of"))
    .option("--known-at <iso>", `walk only what the graph held at this time (${ISO})`, timeArg("known_at"))
    .addOption(formatOption())
    .action((fromId, toId, o, cmd) =>
      emit(cmd, async (g) =>
        drawn(
          await g.findPath(fromId, toId, {
            max_depth: o.depth ?? o.maxDepth,
            direction: o.direction,
            types: relationTypes(o, "path"),
            as_of: o.asOf,
            known_at: o.knownAt,
          }),
          o.format,
          cmd,
        ),
      ),
    );

  const insert = program
    .command("upsert")
    .alias("insert")
    .description("upsert text or facts; insert is a compatibility alias");
  insert
    .command("text")
    .description("extract and upsert facts from text (LLM if configured, else regex); text '-' reads stdin")
    .addHelpText("after", TEXT_EXAMPLES)
    .argument("<text>", "the text, or '-' for stdin")
    .option("--source-id <id>", "the stable id of the source the text comes from (default text:<digest>)")
    .option("--event-time <iso>", `when the text's facts became true (${ISO})`, timeArg("event_time"))
    .option(
      "--metadata <JSON|KEY=VALUE>",
      `source metadata: a JSON object, or KEY=VALUE pairs (repeatable)${JSON_VALUE}`,
      collect,
      [],
    )
    .option("--replace-source", "the text replaces --source-id's earlier versions: retire relations only they stated")
    .option("--facts <path>", "a facts JSON file to store with the text instead of extracting, or '-' for stdin")
    .option(
      "--no-restate",
      "with --replace-source and --facts, finish a version written over several calls: keep what they wrote",
    )
    .option(
      "--force",
      "extract the text again, even when --source-id already holds it with the same event time, metadata, and extraction settings",
    )
    .addOption(chunkingOption())
    .option(
      "--chunk-size <n>",
      "most tokens per chunk (default 512); another size stores the text as a version of its own",
      intArg("--chunk-size"),
    )
    .option(
      "--chunk-overlap <n>",
      "tokens consecutive chunks share (default min(64, chunk size / 4))",
      intArg("--chunk-overlap"),
    )
    .addOption(callResolver())
    .addOption(contradictionOption())
    .action((text, o, cmd) =>
      emit(cmd, (g) => {
        if (text !== "-" && existsSync(text) && statSync(text).isFile()) {
          note(
            cmd,
            `${pyRepr(text)} is a file, and only its name is stored as the text; to store what the file holds, pass '-' and send it on stdin`,
          );
        }
        return g.insert
          .text(text === "-" ? readText("-") : text, {
            source_id: o.sourceId,
            event_time: o.eventTime,
            metadata: metadataOf(o.metadata),
            resolver: (o.resolver as ResolverMode | undefined) ?? null,
            contradiction: o.contradiction as ContradictionMode | undefined,
            replace_source: o.replaceSource === true,
            chunking: o.chunking,
            chunk_size: o.chunkSize ?? null,
            chunk_overlap: o.chunkOverlap ?? null,
            facts: o.facts === undefined ? undefined : (readJson(o.facts, "facts") as FactsInput),
            force: o.force === true,
            restate: o.restate !== false,
          })
          .then(inserted);
      }),
    );
  insert
    .command("facts")
    .description("idempotently upsert ready facts (JSON file or '-' for stdin)")
    .addHelpText("after", FACTS_EXAMPLES)
    .argument("<path>", "the facts JSON or JSONL file, or '-' to read it from stdin")
    .option("--source-id <id>", "the source the facts cite; evidence without a source_id cites it")
    .option(
      "--event-time <iso>",
      `default event time for relations, preferences, and decisions without their own (${ISO})`,
      timeArg("event_time"),
    )
    .option("--placeholders", "store a placeholder for an entity reference not yet in the graph instead of failing")
    .option(
      "--replace-source",
      "the facts replace what --source-id stated before: retire relations only earlier inserts stated",
    )
    .option(
      "--jsonl",
      "read one facts object per line and write --batch-size lines per insert; a failed batch stops the run, and the batches before it stay written",
    )
    .option("--batch-size <n>", "with --jsonl, lines per insert (default 100)", intArg("--batch-size"), 100)
    .addOption(callResolver())
    .addOption(contradictionOption())
    .action((path, o, cmd) =>
      emit(cmd, async (g) => {
        if (path === "-" && process.stdin.isTTY) note(cmd, "reading facts JSON from stdin; end it with Ctrl-D");
        const options = {
          source_id: o.sourceId,
          event_time: o.eventTime,
          resolver: (o.resolver as ResolverMode | undefined) ?? null,
          contradiction: o.contradiction as ContradictionMode | undefined,
          placeholders: Boolean(o.placeholders),
          replace_source: Boolean(o.replaceSource),
        };
        if (!o.jsonl) return inserted(await g.insert.facts(readJson(path) as FactsInput, options));
        if (o.replaceSource) {
          throw new ValidationError(
            "--replace-source cannot be used with --jsonl: each batch would retire what the batches before it wrote",
            { field: "replace_source" },
          );
        }
        if (o.batchSize < 1) throw new ValidationError("--batch-size must be at least 1", { field: "batch_size" });
        const results: InsertResult[] = [];
        let done = 0;
        try {
          for await (const [last, batch] of jsonlBatches(path, o.batchSize)) {
            results.push(inserted(await g.insert.facts(batch as FactsInput, options)));
            done = last;
          }
        } catch (exc) {
          const kept = `lines 1-${done} of ${pyRepr(path)} were written, but none after them`;
          writeNote(done ? kept : `no line of ${pyRepr(path)} was written`);
          throw exc;
        }
        if (!results.length) throw new ValidationError(`${pyRepr(path)} holds no facts lines`, { field: "path" });
        return joined(results);
      }),
    );

  program
    .command("sync")
    .description(
      "sync a folder of text files into the graph, extracting only the files that changed; exits 1 when a source failed",
    )
    .argument("<directory>", "the folder to sync")
    .option(
      "--glob <PATTERN>",
      "files to sync, relative to DIRECTORY (repeatable; default **/*.md and **/*.txt)",
      collect,
      [],
    )
    .option(
      "--remove-missing",
      "retire the sources of files gone or now ignored since an earlier sync of DIRECTORY, whatever --glob matches: relations only they stated are invalidated; a file moved or renamed since keeps its facts under its new path",
    )
    .option(
      "--dry-run",
      "list the sources that would be added, updated, moved, and removed, with no LLM call and no write",
    )
    .option("--force", "extract every file again, even when its text and extraction settings are unchanged")
    .option("--watch", "keep polling DIRECTORY and sync what changed, until interrupted")
    .option("--watch-interval <SECONDS>", WATCH_INTERVAL_HELP, secondsArg)
    .option(
      "--full-result",
      "print each insert result in full instead of the first 50 ids of each list and their counts",
    )
    .addOption(chunkingOption())
    .option(
      "--chunk-size <n>",
      "most tokens per chunk (default 512); another size stores the text as a version of its own",
      intArg("--chunk-size"),
    )
    .option(
      "--chunk-overlap <n>",
      "tokens consecutive chunks share (default min(64, chunk size / 4))",
      intArg("--chunk-overlap"),
    )
    .addOption(callResolver())
    .addOption(contradictionOption())
    .addHelpText("after", SYNC_EXAMPLES)
    .action((directory, o, cmd) => syncCommand(cmd, directory, o));

  const codeGroup = program.command("code").description("index source code into the graph, or follow its calls");
  const code = codeGroup
    .command("index")
    .description(
      "parse source files into files, declarations, module references, and call sites; unchanged files cost no write",
    )
    .argument("<DIRECTORY...>", "one root, or up to eight that form one graph")
    .option("--ref <REF>", "branch, tag or commit for remote roots")
    .option("--language <LANGUAGE>", "index only this language id (repeatable)", collect, [])
    .option("--ignore <PATTERN>", "extra ignore pattern in .gitignore syntax (repeatable)", collect, [])
    .option(
      "--keep-missing",
      "keep every file indexed before that this run did not index, not only the ones skipped for their language or grammar",
    )
    .option(
      "--scip <FILE>",
      "SCIP index file of the project; the calls it settles are linked as it says (repeatable)",
      collect,
      [],
    );
  for (const [key, value] of Object.entries(CODE_LIMITS)) {
    const flag = `--limit-${key.replaceAll("_", "-")}`;
    code.option(`${flag} <N>`, `${key} limit (default ${value})`, intArg(flag));
  }
  code
    .option("--watch", "keep polling the directories and index again when a file changes, until interrupted")
    .option("--watch-interval <SECONDS>", WATCH_INTERVAL_HELP, secondsArg)
    .option(
      "--full-result",
      "print every file and source diff in the JSON instead of the first 50 of each list and their counts",
    )
    .action((directories: string[], o: CodeFlags, cmd) => codeCommand(cmd, directories, o));
  codeGroup
    .command("impact")
    .description(
      "follow CALLS, CONSTRUCTS, and REFERENCES, into constructors, from a code entity transitively, nearest first",
    )
    .argument("[id]", "the code entity id to start from, such as function:src/db.py:connect")
    .option(
      "--diff [RANGE]",
      "start from the declarations git diff RANGE changes, such as main...HEAD (default HEAD: what is not committed yet; run code index first)",
    )
    .option("--since <REF>", "start from the declarations changed since REF: --diff REF...HEAD")
    .option("--out", "follow what it reaches instead of what reaches it")
    .option("--tests", "list only what is in test code")
    .option("--depth <n>", "most hops (default: until nothing new is reached)", intArg("--depth"))
    .option("--relation-type <type>", "follow this relation type instead (repeatable)", collect, [])
    .option("--type <type>", "deprecated alias of --relation-type", collect, [])
    .option("--limit <n>", "most entities to return", intArg("--limit"), IMPACT_DEFAULTS.limit)
    .option("--as-of <iso>", `walk the graph as of this time (${ISO})`, timeArg("as_of"))
    .option("--known-at <iso>", `walk only what the graph held at this time (${ISO})`, timeArg("known_at"))
    .option("--at-commit <SHA>", AT_COMMIT)
    .option(
      "--full-result",
      "print every entity and relation in full; without it, each list is cut to its first 50 entries and each entity to its id, name, type, path, and line",
    )
    .action((id: string | undefined, o, cmd) =>
      emit(cmd, async (g) => {
        if ([id, o.diff, o.since].filter((v) => v === undefined).length !== 2) {
          throw new ValidationError("code impact takes an id, --diff, or --since, exactly one of them", {
            field: "id",
          });
        }
        const options: CodeImpactOptions = {
          direction: o.out === true ? "out" : "in",
          types: relationTypes(o, "code impact"),
          max_depth: o.depth ?? null,
          limit: o.limit,
          as_of: o.asOf,
          known_at: o.knownAt,
          at_commit: o.atCommit,
          tests: o.tests === true,
        };
        if (id !== undefined) {
          const result = await g.code.impact(id, options);
          for (const n of result.notices) note(cmd, n.message);
          return boundedImpact(toJsonable(result) as Record<string, unknown>, o.fullResult === true);
        }
        const range = o.diff === true ? "HEAD" : o.diff!;
        const [revisions, field] = o.since === undefined ? [range, "diff"] : [`${o.since}...HEAD`, "since"];
        const diff = gitDiff(revisions, field);
        const result = await g.code.changeImpact(diff, options);
        if (!revisions.includes("..")) result.notices.unshift(...(await staleFiles(g, diff)));
        return boundedImpact(toJsonable(result) as Record<string, unknown>, o.fullResult === true);
      }),
    );

  codeGroup
    .command("unused")
    .description("list the functions and methods nothing calls, constructs, or references")
    .option("--skip-handlers", "leave out route handlers")
    .option("--skip-tests", "leave out test code")
    .option("--skip-exported", "leave out what code outside its file or package can use")
    .option("--limit <n>", "most functions to return", intArg("--limit"), IMPACT_DEFAULTS.limit)
    .action((o, cmd) =>
      emit(cmd, (g) =>
        g.code.unused({
          limit: o.limit,
          skip_handlers: o.skipHandlers === true,
          skip_tests: o.skipTests === true,
          skip_exported: o.skipExported === true,
        }),
      ),
    );

  codeGroup
    .command("endpoints")
    .description("list the endpoints whose handlers reach a code entity, nearest first")
    .argument("<id>", "the code entity id")
    .option("--limit <n>", "most endpoints to return", intArg("--limit"), IMPACT_DEFAULTS.limit)
    .action((id, o, cmd) => emit(cmd, (g) => g.code.endpoints(id, { limit: o.limit })));

  codeGroup
    .command("commits")
    .description("record the commits of a git folder as sources linked to the code they change")
    .argument("[DIRECTORY...]", "roots in a git working tree (default: .)")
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

  const hookGroup = codeGroup.command("hook").description("keep the code graph fresh on commit, merge, and checkout");
  hookGroup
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
      const settings = connectSettings(cmd);
      const given = givenSettings(cmd, settings);
      const changes = planHooks(directories, {
        remove: o.remove === true,
        commits: o.commits === true,
        command: hookCommand(process.argv[1] ?? ""),
        settings: { ...envStore(given, settings), ...given },
      });
      const lines = applyHooks(changes, o.remove === true);
      if (lines.length) await writeOut(`${lines.join("\n")}\n`);
      if (!o.remove && settings.namespace === "default") note(cmd, SHARED_NAMESPACE);
    });
  hookGroup
    .command("status")
    .summary("show what the git hooks run in this working tree and how the last run ended")
    .description("show what each git hook runs in this working tree and how the last run ended")
    .action(async () => {
      await writeOut(`${hookStatus().join("\n")}\n`);
    });

  entityCommands(program);
  relationCommands(program);
  preferenceCommands(program);
  sourceCommands(program);
  decisionCommands(program);
  program.addHelpText("after", EXAMPLES);
  finishHelp(program);
  return program;
}

/**
 * Map each command path to the subcommands and long flags that may follow it, with = after a flag that takes a value.
 *
 * @param cmd (AnyCommand): the command at this path.
 * @param path (string): the subcommand words so far, such as "entity create".
 * @param table (Map<string, string[]>): the map to fill.
 * @return (Map<string, string[]>): the words for this path and every path below it.
 */
function completionWords(cmd: AnyCommand, path = "", table = new Map<string, string[]>()): Map<string, string[]> {
  const names = cmd.commands.flatMap((sub) => [sub.name(), ...sub.aliases()]).sort(comparePy);
  const flags = new Map([["--help", ""]]);
  for (const o of cmd.options) if (!o.hidden && o.long) flags.set(o.long, o.required ? "=" : "");
  table.set(path, [...names, ...[...flags.keys()].sort(comparePy).map((name) => name + flags.get(name))]);
  for (const sub of cmd.commands) {
    for (const name of [sub.name(), ...sub.aliases()]) completionWords(sub, `${path} ${name}`.trim(), table);
  }
  return table;
}

/**
 * A script that completes selfgraph's subcommands and flags in bash, zsh, or fish.
 *
 * @param program (AnyCommand): the CLI program.
 * @param shell (string): bash, zsh, or fish.
 * @return (string): the script.
 */
function completionScript(program: AnyCommand, shell: string): string {
  const table = [...completionWords(program)];
  if (shell === "fish") {
    return FISH_COMPLETION(
      table.map(([path, words]) => `        case '${path}'\n            echo ${words.join(" ")}`).join("\n"),
    );
  }
  const script = BASH_COMPLETION(
    table.map(([path, words]) => `    "${path}") echo "${words.join(" ")}" ;;`).join("\n"),
  );
  return shell === "zsh" ? `autoload -U +X bashcompinit && bashcompinit\n${script}` : script;
}

/**
 * Wrap every help page to the terminal, and leave out the empty default that commander prints for a repeatable flag.
 *
 * @param cmd (AnyCommand): the command whose help, and its subcommands' help, to set up.
 */
function finishHelp(cmd: AnyCommand): void {
  cmd.configureHelp({
    ...cmd.configureHelp(),
    minWidthToWrap: 20,
    optionDescription(option) {
      return Help.prototype.optionDescription.call(this, option).replace(/ ?\(default: \[\]\)$/, "");
    },
  });
  for (const sub of cmd.commands) finishHelp(sub);
}

/**
 * Format an error for stderr: the code and message, the command, the field at fault, the hint, and both links.
 *
 * @param exc (SelfGraphError): the error.
 * @param command (string): the command that failed, such as "selfgraph relation certify".
 * @param color (boolean): color the first line.
 * @return (string): the lines.
 */
function errorText(exc: SelfGraphError, command: string, color = false): string {
  return [
    `${paint(`error[${exc.code}]`, "error", color)}: ${surfaceHint(exc.message).trimEnd()}`,
    `command: ${command}`,
    ...(exc.field === undefined ? [] : [`field: ${exc.field}`]),
    `hint: ${exc.hint}`,
    `docs: ${exc.docs}`,
    `agent guide: ${exc.agentGuide}`,
  ].join("\n");
}

/**
 * Print a library diagnostic on stderr, with a warning code's hint the first time the code appears, holding back the
 * warnings the library logs per file while a sync runs, since the sync prints them once.
 *
 * @param shown (LogLevel | "error"): the lowest level to print; error prints none, as the library logs no errors.
 * @return ((message: string, level: LogLevel) => void): the logger.
 */
function stderrLogger(shown: LogLevel | "error" = "info"): (message: string, level: LogLevel) => void {
  const hinted = new Set<string>();
  const ranks = ["debug", "info", "warning", "error"];
  return (message, level) => {
    if (ranks.indexOf(level) < ranks.indexOf(shown)) return;
    const code = message.split(": ")[0]!;
    if ((holdLogged && LOGGED_WARNINGS.includes(code)) || (message === TOKENIZER_MISSING && verbosity === 0)) return;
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
  const names = cmd.commands.flatMap((sub) => [sub.name(), ...sub.aliases()]);
  if (cmd.parent === null) names.push("help");
  names.sort();
  const what = name === undefined ? "missing command" : `unknown command ${pyRepr(name)}`;
  const hint = name === undefined ? "" : didYouMean(suggestKey(name, names));
  return new ValidationError(`${what}; choose from ${names.join(", ")}${hint}`);
}

/**
 * The error for a flag a command does not have, with the closest flag it or a parent has.
 *
 * @param cmd (AnyCommand): the command.
 * @param arg (string): the unknown flag as typed, such as "--limt" or "--limt=5".
 * @return (ValidationError): the coded error.
 */
function unknownOption(cmd: AnyCommand, arg: string): ValidationError {
  const flag = arg.split("=")[0]!;
  const flags = new Set(["--help"]);
  for (let c: AnyCommand | null = cmd; c !== null; c = c.parent) {
    for (const option of c.options) if (option.long) flags.add(option.long);
  }
  return new ValidationError(`unknown option ${pyRepr(flag)}${didYouMean(suggestKey(flag, [...flags].sort()))}`, {
    field: flagField(flag),
  });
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
        if (FLAG_LIKE.test(token)) continue;
        if (leaf.commands.length === 0) break;
        const sub = leaf.commands.find((c) => c.name() === token || c.aliases().includes(token));
        if (sub === undefined) {
          const before = cmd.args.slice(cmd.args.length - rest.length, i);
          return before.length > 0 ? unknownOption(leaf, before[0]!) : commandError(leaf, token);
        }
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
      return unknownOption(leaf, /^error: unknown option '(.*)'$/m.exec(err.message)?.[1] ?? "");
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
  setEntrypoint("cli");
  const program = buildParser();
  const words = ["selfgraph"];
  prepare(program, words, argv);
  if (topCommand(program, argv) === "mcp") return run(program, words, argv);
  return traced(
    "selfgraph.cli",
    {},
    () => run(program, words, argv),
    (code) => ({ "selfgraph.command": words.join(" "), "selfgraph.exit_code": code }),
  );
}

/**
 * The first argument that names a command, skipping the program's own options and their values.
 *
 * @param program (AnyCommand): the CLI parser.
 * @param argv (readonly string[]): the arguments.
 * @return (string | undefined): the command, or undefined when there is none.
 */
function topCommand(program: AnyCommand, argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("-")) return arg;
    if (program.options.some((o) => o.required && (o.long === arg || o.short === arg))) i++;
  }
  return undefined;
}

/**
 * Run the parsed command and report what failed on stderr.
 *
 * @param program (Command<[], GlobalOptions>): the CLI parser.
 * @param words (string[]): the command path, which parsing fills in.
 * @param argv (string[]): the arguments.
 * @return (number): the process exit code.
 */
async function run(program: Command<[], GlobalOptions>, words: string[], argv: string[]): Promise<number> {
  const previous = setLogger(stderrLogger());
  checkFailed = false;
  try {
    await program.parseAsync(argv, { from: "user" });
    return checkFailed ? 1 : 0;
  } catch (exc) {
    if (exc instanceof CommanderError) {
      return exc.code === "commander.helpDisplayed" || exc.code === "commander.version" || exc.exitCode === 0 ? 0 : 2;
    }
    const color = colorOn(program.opts().color, process.env, process.stderr.isTTY === true);
    if (exc instanceof SelfGraphError) {
      process.stderr.write(`${errorText(exc, words.join(" "), color)}\n`);
      return exitCodeFor(exc);
    }
    if ((exc as NodeJS.ErrnoException).code === "EPIPE") return 141;
    const settings = lastSettings ?? settingsFromEnv();
    const coded = internalError(exc, settings.uri, settings.llm_base_url);
    process.stderr.write(`${errorText(coded, words.join(" "), color)}\n`);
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
  process.stderr.on("error", () => {});
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE") process.exit(141);
    process.stderr.write(`error: cannot write the output to stdout (${err.code ?? err.message})\n`);
    process.exit(1);
  });
  main().then(async (code) => {
    await flushSpans();
    process.stdout.write("", () => process.exit(code));
  });
}
