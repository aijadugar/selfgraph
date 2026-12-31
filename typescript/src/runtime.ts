import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  type Dirent,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { isIPv4, isIPv6 } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { SelfGraph } from "./client.js";
import { ignoreRules, outerRules } from "./code/files.js";
import { gitBytes } from "./code/git.js";
import { ignored, type Rule } from "./code/ignore.js";
import { checkedSource, remoteName } from "./code/remote.js";
import { ReadIndexes, readIndexes } from "./code/scip.js";
import {
  ExtractionError,
  escapeControls,
  MALFORMED_USERINFO_ESCAPE,
  maskUri,
  missingStore,
  NotFoundError,
  needsLlm,
  requireEncodedUserinfo,
  SelfGraphError,
  STORE_HYDRADB_HINT,
  STORE_KUZU_HINT,
  STORE_SQLITE_HINT,
  StoreError,
  selfgraphCommand,
  settingHint,
  splitScheme,
  surfaceHint,
  ValidationError,
} from "./errors.js";
import { checkPrompts } from "./extraction/prompts.js";
import { foldName } from "./ids.js";
import type { SyncOptions } from "./insert.js";
import { casefold } from "./internal/casefold.js";
import { referencedParams } from "./internal/cypherGuard.js";
import { descriptorPath, realPath, realTarget } from "./internal/filePath.js";
import { ANY, DIRS, Glob, literal, NAME_STAR, PATH_STAR, type Token } from "./internal/glob.js";
import { log } from "./internal/log.js";
import { isMissing, packageRequire } from "./internal/optional.js";
import { comparePy, PY_WORD_CLASS, PY_WS_CLASS, pyRepr, pySplit, pyStrip } from "./internal/py.js";
import { telemetryEnabled, telemetryUrl } from "./internal/telemetry.js";
import { EDGE_TYPES, LABELS, PREFERENCE_EDGE_TYPES } from "./labels.js";
import { checkLlmTasks, type LLMTasks } from "./llm/tasks.js";
import { scanEntities, scanRelations } from "./maintenance.js";
import {
  asInput,
  type CodeIndexResult,
  type CypherResult,
  conflictingPrefix,
  ExtractionInstructions,
  ExtractionPrompts,
  type Given,
  type InsertResult,
  type InsertWarning,
  insertWarning,
  type JsonValue,
  LLM_DEFAULTS,
  LLMConfig,
  type NamespaceInfo,
  type ParsedLLMConfig,
  type PruneResult,
  type Readiness,
  type Relation,
  type SyncResult,
} from "./models.js";
import { type AsOf, invalidatedNote, readAt } from "./ops.js";
import type { GraphStore } from "./protocols.js";
import { redactor } from "./redact.js";
import { requireResolver } from "./resolution.js";
import type { GetOptions } from "./resources/common.js";
import type { PruneOptions } from "./resources/maintenance.js";
import { fold } from "./retrieval.js";
import { asSchema, type ParsedSchema, requireContradictionMode, requireSchemaMode, type Schema } from "./schema.js";
import { parseAuth } from "./stores/bolt.js";
import { CypherStore, Neo4jStore } from "./stores/cypher.js";
import { FalkorDBStore } from "./stores/falkordb.js";
import { HydraDBStore, tenantDatabase } from "./stores/hydradb.js";
import { CLOUD_URI, HydraDBCloudStore } from "./stores/hydradbCloud.js";
import { databasePath, KuzuStore, openHere } from "./stores/kuzu.js";
import { LadybugStore } from "./stores/ladybug.js";
import { LocalHydraDBStore } from "./stores/localHydradb.js";
import { PgHydraDBStore, requirePostgresUri } from "./stores/pgHydradb.js";
import { holdsNodes, SQLiteStore } from "./stores/sqlite.js";
import { clamp, type Level, PRESETS, requireLevel, requireTier } from "./tiers.js";
import {
  checkOptions,
  didYouMean,
  hasControl,
  isBlank,
  isUnstorable,
  MAX_JSON_DEPTH,
  requireCleanJson,
  requireNamespace,
  suggestKey,
  typeName,
} from "./validate.js";

export { version } from "../package.json";
export { parseTime } from "./validate.js";

export interface GraphSettings {
  store: string | null;
  uri: string | null;
  auth: string | readonly [string, string] | null;
  auth_env?: string | null;
  database: string | null;
  tenant?: string | null | undefined;
  sub_tenant?: string | null | undefined;
  namespace: string;
  namespace_from?: string | null | undefined;
  llm_provider: string | null;
  llm_model: string | null;
  llm_tasks?: LLMTasks | string | null | undefined;
  llm_api_key: string | null;
  llm_api_key_env: string | null;
  llm_base_url: string | null;
  llm_timeout: number | string | null;
  llm_concurrency: number | string | null;
  llm_max_tokens: number | string | null;
  llm_max_retries: number | string | null;
  llm_requests_per_minute: number | string | null;
  schema: string | Schema | ParsedSchema | null;
  instructions: string | ExtractionInstructions | null;
  prompts: string | ExtractionPrompts | null;
  schema_mode: string | null;
  resolver: string | null;
  contradiction: string | null;
  extraction: string | null;
  level: string | null;
  max_tier: string | null;
  read_only: boolean | string | null;
  pin_namespace: boolean | string | null;
  allow_remote_code: boolean | string | null;
  tools: string | null;
  start_local: boolean | string | null;
  redact?: boolean | string | readonly string[] | null | undefined;
  sqlite_busy_timeout: number | string | null;
  kuzu_busy_timeout: number | string | null;
  telemetry: boolean | string | null;
  telemetry_url: string | null;
}

export const DEFAULT_SETTINGS: Readonly<GraphSettings> = Object.freeze({
  store: null,
  uri: null,
  auth: null,
  auth_env: null,
  database: null,
  tenant: null,
  sub_tenant: null,
  namespace: "default",
  namespace_from: null,
  llm_provider: null,
  llm_model: null,
  llm_tasks: null,
  llm_api_key: null,
  llm_api_key_env: null,
  llm_base_url: null,
  llm_timeout: null,
  llm_concurrency: null,
  llm_max_tokens: null,
  llm_max_retries: null,
  llm_requests_per_minute: null,
  schema: null,
  instructions: null,
  prompts: null,
  schema_mode: null,
  resolver: null,
  contradiction: null,
  extraction: null,
  level: null,
  max_tier: null,
  read_only: null,
  pin_namespace: null,
  allow_remote_code: null,
  tools: null,
  start_local: null,
  redact: null,
  sqlite_busy_timeout: null,
  kuzu_busy_timeout: null,
  telemetry: null,
  telemetry_url: null,
});

type IgnorableSetting =
  | "auth"
  | "auth_env"
  | "database"
  | "sqlite_busy_timeout"
  | "kuzu_busy_timeout"
  | "tenant"
  | "sub_tenant";
const TENANT_SETTINGS = ["tenant", "sub_tenant"] as const;
const IGNORED_BY_STORE: Record<string, ReadonlyArray<IgnorableSetting>> = {
  neo4j: TENANT_SETTINGS,
  cypher: TENANT_SETTINGS,
  memgraph: TENANT_SETTINGS,
  "hydradb-cloud": TENANT_SETTINGS,
  falkordb: TENANT_SETTINGS,
  kuzu: ["auth", "auth_env", "database", "sqlite_busy_timeout", ...TENANT_SETTINGS],
  ladybug: ["auth", "auth_env", "database", "sqlite_busy_timeout", ...TENANT_SETTINGS],
  sqlite: ["auth", "auth_env", "database", "kuzu_busy_timeout", ...TENANT_SETTINGS],
  postgres: ["auth", "auth_env", "sqlite_busy_timeout", "kuzu_busy_timeout", ...TENANT_SETTINGS],
};
const FALKOR_SCHEMES = ["redis", "rediss", "falkor", "falkors"];
const FALKOR_ADDRESS = "host:port or a redis://, rediss://, falkor://, or falkors:// URL";

export const NAMESPACE_SOURCES = ["branch", "worktree", "off"];
export const SETTING_KEYS = Object.keys(DEFAULT_SETTINGS);
const ENV_KEYS = [
  ...SETTING_KEYS,
  "mcp_token",
  "mcp_allowed_hosts",
  "maintenance_every",
  "maintenance_prune",
  "output",
  "log_level",
];
const KEY_SETTINGS: ReadonlyArray<ReadonlyArray<keyof GraphSettings>> = [
  ["auth", "auth_env"],
  ["llm_api_key", "llm_api_key_env"],
];

/**
 * The namespaces of the graph's store with their counts, and the one the graph reads and writes.
 *
 * @param graph (SelfGraph): the graph.
 * @param pinned (boolean): list only the graph's own namespace, hiding the others.
 * @return ({ active: string; namespaces: NamespaceInfo[] }): active, the graph's namespace, and namespaces, the store's non-empty ones.
 */
export async function namespaceListing(
  graph: SelfGraph,
  pinned = false,
): Promise<{ active: string; namespaces: NamespaceInfo[] }> {
  const held = (await graph.namespaces()).filter((n) => !pinned || n.namespace === graph.namespace);
  return { active: graph.namespace, namespaces: held };
}

/**
 * Fetch the current version of a relation, failing with who retired it when a contradiction did.
 *
 * @param graph (SelfGraph): the graph.
 * @param id (string): the relation id.
 * @param hint (string): how to read a retired relation on this surface, appended to the error.
 * @param at (GetOptions): as_of and known_at, to fetch the version valid then instead, never failing for a retired one.
 * @return (Relation | null): the version, or null when the id has no version.
 */
export async function currentRelation(
  graph: SelfGraph,
  id: string,
  hint: string,
  at: GetOptions = {},
): Promise<Relation | null> {
  const rel = await graph.relations.get(id, at);
  if (rel !== null || at.as_of != null || at.known_at != null) return rel;
  let latest: Relation;
  try {
    [latest] = (await graph.relations.versions(id)) as [Relation];
  } catch (exc) {
    if (exc instanceof NotFoundError) return null;
    throw exc;
  }
  if (latest.invalidated_at === null) return null;
  throw new ValidationError(`${invalidatedNote(latest)}; ${hint}`, { code: "relation_invalidated" });
}

/**
 * Resolve the directories an MCP index_code or sync_folder call names, keeping them inside the working directory.
 *
 * @param paths (readonly string[] | null | undefined): directories relative to the working directory, or null for the directory itself.
 * @param tool (string): the tool name the error messages start with.
 * @param allowRemote (boolean): whether index_code may fetch network git URLs.
 * @return (string[]): the real paths; throws ValidationError when the working directory is the home or filesystem root, or a path leads outside it.
 */
export function codeRoots(
  paths: readonly string[] | null | undefined,
  tool = "index_code",
  allowRemote = false,
): string[] {
  const base = realPath(process.cwd());
  if (base === realPath(homedir()) || dirname(base) === base) {
    throw new ValidationError(
      `${tool} reads only directories inside the server's working directory, which is the home or ` +
        "filesystem root here; start the server in the project directory",
    );
  }
  return (paths ?? ["."]).map((path) => {
    if (tool === "index_code") {
      path = checkedSource(path);
      if (remoteName(path) !== null) {
        if (!allowRemote && !path.toLowerCase().startsWith("file:")) {
          throw new ValidationError(
            `${tool} fetches remote git URLs only when the server is started with --allow-remote-code; ` +
              `${pyRepr(maskUri(path))} is a remote URL`,
            { code: "remote_code_disabled", field: "paths" },
          );
        }
        return path;
      }
    }
    let real = resolve(base, path);
    try {
      real = realPath(real);
    } catch {}
    if (real !== base && !real.startsWith(base + sep)) {
      throw new ValidationError(
        `${tool} reads only directories inside the server's working directory; ${pyRepr(maskUri(path))} is outside it`,
      );
    }
    return real;
  });
}

/**
 * Read the SCIP files an MCP index_code call names, only when they are inside the working directory.
 *
 * @param paths (readonly string[] | null | undefined): files relative to the working directory, or null for none.
 * @return (Promise<ReadIndexes | null>): the indexes; throws ValidationError when a file is outside the working directory or is no longer the one checked when it is opened.
 */
export async function scipFiles(paths: readonly string[] | null | undefined): Promise<ReadIndexes | null> {
  if (paths == null) return null;
  const base = realPath(process.cwd());
  const files = paths.map((path) => {
    const real = realTarget(resolve(base, path));
    if (!real.startsWith(base + sep)) {
      throw new ValidationError(
        `index_code reads only SCIP files inside the server's working directory; ${pyRepr(maskUri(path))} is outside it`,
        { field: "scip" },
      );
    }
    return real;
  });
  return new ReadIndexes(readIndexes(files, { base, pathOf: await descriptorPath.get() }));
}

/**
 * Shorten a code index result for an agent: counts by status, calls, the files that changed, and every skip and notice.
 *
 * @param result (CodeIndexResult): the result.
 * @return (Record<string, unknown>): the summary.
 */
export function codeSummary(result: CodeIndexResult): Record<string, unknown> {
  return {
    roots: result.roots,
    counts: result.totals.files,
    calls: result.totals.calls,
    changed: result.files
      .filter((f) => f.status !== "unchanged")
      .map((f) => ({ path: f.path, status: f.status, entities: f.entities, relations: f.relations })),
    skipped: result.skipped,
    notices: result.notices,
    ignored: result.ignored,
    warnings: result.warnings,
  };
}

export const SYNC_GLOBS = ["**/*.md", "**/*.txt"];

const SYNC_TOKENS = new Map<string, readonly Token[]>([
  ["**/", DIRS],
  ["**", [PATH_STAR]],
  ["*", [NAME_STAR]],
  ["?", [ANY]],
]);

/**
 * Compile a glob over slash-separated relative paths: ** spans directories, * and ? stay within one name.
 *
 * @param pattern (string): the glob, such as notes/?.txt.
 * @return (Glob): the glob, for test.
 */
export function globPattern(pattern: string): Glob {
  let rest = pattern.replaceAll("\\", "/");
  while (rest.startsWith("./")) rest = rest.slice(2);
  const tokens: Token[] = [];
  let i = 0;
  while (i < rest.length) {
    const part =
      [...SYNC_TOKENS.keys()].find((key) => rest.startsWith(key, i)) ?? String.fromCodePoint(rest.codePointAt(i)!);
    tokens.push(...(SYNC_TOKENS.get(part) ?? [literal(part)]));
    i += part.length;
  }
  return new Glob(tokens);
}

export interface FolderScan {
  found: Map<string, string>;
  kept: Set<string>;
  failed: string[];
  unreadable: Array<[string, string]>;
  named: string[];
}

/**
 * Tell whether an ignored folder entry could hold a file that sync would read.
 *
 * @param name (string): the entry's name.
 * @param path (string): its relative path.
 * @param isDir (boolean): whether it is a directory.
 * @param globs (Glob[]): the compiled globs.
 * @return (boolean): true for a directory that is not hidden or a file that matches a glob.
 */
function couldSync(name: string, path: string, isDir: boolean, globs: Glob[]): boolean {
  return isDir ? !name.startsWith(".") : globs.some((glob) => glob.test(path));
}

/**
 * Record a folder file in a scan as matched, misnamed, unreadable, or kept.
 *
 * @param scan (FolderScan): the scan to add to.
 * @param path (string): the file's relative path.
 * @param full (string): its full path.
 * @param misnamed (boolean): whether its name is not valid UTF-8 or holds a control character.
 * @param globs (Glob[]): the compiled globs.
 */
function scanFile(scan: FolderScan, path: string, full: string, misnamed: boolean, globs: Glob[]): void {
  let stamp: string | null = null;
  if (globs.some((glob) => glob.test(path))) {
    if (misnamed) {
      scan.named.push(path);
      return;
    }
    try {
      const stat = statSync(full, { bigint: true });
      if (stat.isFile()) stamp = `${stat.mtimeNs}:${stat.size}`;
    } catch {
      scan.failed.push(path);
    }
  }
  if (stamp === null) scan.kept.add(path);
  else scan.found.set(path, stamp);
}

/**
 * List the links whose target is a file the scan also found, whatever letter case the link spells it in.
 *
 * @param folder (string): the scanned folder.
 * @param links (string[]): the relative paths of the found links.
 * @param found (string[]): the relative path of every found file.
 * @return (string[]): the links to leave out; none when the folder is gone by now.
 */
function repeats(folder: string, links: string[], found: string[]): string[] {
  const files = new Map<string, string[]>();
  const linked = new Set(links);
  for (const path of found) {
    if (linked.has(path)) continue;
    const key = foldName(path);
    if (!files.has(key)) files.set(key, []);
    files.get(key)!.push(path);
  }
  return links.filter((path) => {
    try {
      const target = realPath(join(folder, path));
      const spelled = files.get(foldName(relative(realPath(folder), target).split(sep).join("/"))) ?? [];
      const { dev, ino } = statSync(target, { bigint: true });
      return spelled.some((file) => {
        const stat = statSync(join(folder, file), { bigint: true });
        return stat.dev === dev && stat.ino === ino;
      });
    } catch {
      return false;
    }
  });
}

/**
 * Find the files under a folder whose relative path matches a glob, skipping hidden, ignored, unreadable, and linked ones whose target it also finds.
 *
 * @param folder (string): the folder.
 * @param globs (Glob[]): the compiled globs.
 * @return (FolderScan): each matched file's relative path, with forward slashes, and its mtime and size; every other entry still on disk outside the ignore rules git applies; each matched entry that could not be read; and each directory skipped because it is ignored from above, ignore rules exclude every file it would sync, or it or an ignore file that applies to it could not be read, with the reason; and each matched file or directory whose name is not valid UTF-8 or holds a control character.
 */
export function scanFolder(folder: string, globs: Glob[]): FolderScan {
  const scan: FolderScan = { found: new Map(), kept: new Set(), failed: [], unreadable: [], named: [] };
  const [lead, outer, excluded, unread] = outerRules(folder);
  scan.unreadable.push(
    ...unread.map((name): [string, string] => [
      "",
      `${name} above it is a link, over ${name.endsWith("config file") ? "4 MiB" : "64 KiB"}, or cannot be read`,
    ]),
  );
  if (excluded && !unread.length) scan.unreadable.push(["", "an ignore rule above it excludes it"]);
  if (excluded || unread.length) return scan;
  const at = lead ? `${lead}/` : "";
  let masked = false;
  const links: string[] = [];
  const pending: Array<[string, string, Rule[]]> = [[folder, "", outer]];
  while (pending.length) {
    const [directory, prefix, outer] = pending.pop()!;
    let entries: Dirent<Buffer>[];
    try {
      entries = readdirSync(directory, { withFileTypes: true, encoding: "buffer" });
    } catch {
      scan.unreadable.push([prefix, "it cannot be read"]);
      continue;
    }
    const names = entries.map((entry) => entry.name.toString());
    const [found, failed] = ignoreRules(directory, (at + prefix).replace(/\/$/, ""), names);
    if (failed.length) {
      scan.unreadable.push(
        ...failed.map((name): [string, string] => [prefix, `its ${name} is a link, over 64 KiB, or cannot be read`]),
      );
      continue;
    }
    const rules = [...outer, ...found];
    for (const [index, entry] of entries.entries()) {
      const name = names[index]!;
      const path = prefix + name;
      const full = join(directory, name);
      const isDir = entry.isDirectory();
      const misnamed = hasControl(name) || !Buffer.from(name).equals(entry.name);
      if (ignored(rules, at + path, isDir)) {
        masked ||= couldSync(name, path, isDir, globs);
        continue;
      }
      if (isDir) {
        if (name.startsWith(".")) continue;
        if (misnamed) scan.named.push(`${path}/`);
        else pending.push([full, `${path}/`, rules]);
        continue;
      }
      scanFile(scan, path, full, misnamed, globs);
      if (entry.isSymbolicLink() && scan.found.has(path)) links.push(path);
    }
  }
  if (links.length) for (const path of repeats(folder, links, [...scan.found.keys()])) scan.found.delete(path);
  if (masked && !scan.found.size && !scan.failed.length && !scan.unreadable.length && !scan.named.length) {
    scan.unreadable.push(["", "an ignore rule excludes every file it would sync"]);
  }
  return scan;
}

/**
 * Get the name of a real directory as its parent lists it, which differs in letter case on some file systems.
 *
 * @param real (string): the real path.
 * @return (string): the name as stored on disk.
 */
function diskName(real: string): string {
  const name = basename(real);
  let names: string[];
  try {
    names = readdirSync(dirname(real));
  } catch {
    return name;
  }
  return names.includes(name) ? name : (names.find((n) => casefold(n) === casefold(name)) ?? name);
}

/**
 * Read a file as UTF-8 text for sync.
 *
 * @param folder (string): the synced folder.
 * @param path (string): the file's relative path.
 * @param inside (string | null): the real directory a linked file must lead into, or null to follow any link.
 * @return (Promise<[string | null, string | null]>): the text, or null with the reason the file is skipped.
 */
async function sourceText(
  folder: string,
  path: string,
  inside: string | null,
): Promise<[string | null, string | null]> {
  const openedPath = inside === null ? null : await descriptorPath.get();
  let data: Buffer;
  let fd: number | undefined;
  try {
    if (inside === null) data = readFileSync(join(folder, path));
    else {
      const resolved = realPath(join(folder, path));
      const prefix = inside.replace(/[\\/]+$/, "") + sep;
      if (!resolved.startsWith(prefix)) return [null, "it leads outside the server's working directory"];
      const flags =
        constants.O_RDONLY |
        (process.platform === "win32" ? 0 : (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
      fd = openSync(resolved, flags);
      const opened = openedPath!(fd);
      if (!opened.startsWith(prefix)) return [null, "it leads outside the server's working directory"];
      if (!fstatSync(fd).isFile()) return [null, "it cannot be read"];
      data = readFileSync(fd);
    }
  } catch {
    return [null, "it cannot be read"];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    return [null, "it is not valid UTF-8 text"];
  }
  if (isUnstorable(text)) return [null, "it holds a NUL character"];
  return [text, null];
}

/**
 * Sync the changed files of a folder as sources named by the folder's name and their relative path.
 *
 * @param graph (SelfGraph): the open graph.
 * @param folder (string): the synced folder, whose name also scopes remove_missing.
 * @param scan (FolderScan): the folder's scan.
 * @param changed (ReadonlySet<string>): the files to read and sync.
 * @param options (SyncOptions): remove_missing, resolver, contradiction, chunking, force, and dry_run for insert.sync; remove_missing retires and moves nothing when a directory was skipped.
 * @param inside (string | null): the real directory a linked file must lead into, or null to follow any link.
 * @return (SyncResult): the result, with a source_skipped warning per directory or file that was skipped.
 */
export async function syncFiles(
  graph: SelfGraph,
  folder: string,
  scan: FolderScan,
  changed: ReadonlySet<string>,
  options: SyncOptions,
  inside: string | null = null,
): Promise<SyncResult> {
  const removeMissing = scan.unreadable.length ? { remove_missing: false } : {};
  const real = realPath(folder);
  const name = diskName(real);
  const prefix = name ? `${name}/` : "";
  const sources: Record<string, string | null> = Object.create(null);
  if (!scan.unreadable.length && options.remove_missing === true) {
    for (const path of scan.kept) if (!isBlank(path) && !hasControl(path)) sources[prefix + path] = null;
  }
  const skipped: InsertWarning[] = [
    ...[...scan.unreadable]
      .sort(([a, x], [b, y]) => comparePy(a, b) || comparePy(x, y))
      .map(([path, reason]) => insertWarning("source_skipped", `${prefix + path || "./"} was skipped: ${reason}`)),
    ...[...scan.failed].sort(comparePy).map((path) => ({
      ...insertWarning("source_skipped", `${prefix}${path} was skipped: it cannot be read`),
      source_id: prefix + path,
    })),
    ...scan.named
      .map(escapeControls)
      .sort(comparePy)
      .map((shown) =>
        insertWarning(
          "source_skipped",
          `${prefix}${shown} was skipped: its name is not valid UTF-8 or holds a control character`,
        ),
      ),
  ];
  for (const path of [...scan.found.keys()].sort(comparePy)) {
    const [text, reason] = changed.has(path) ? await sourceText(folder, path, inside) : [null, null];
    sources[prefix + path] = text;
    if (reason !== null) {
      skipped.push({
        ...insertWarning("source_skipped", `${prefix}${path} was skipped: ${reason}`),
        source_id: prefix + path,
      });
    }
  }
  const result = await graph.insert.sync(sources, { ...options, ...removeMissing, folder: name || real, path: real });
  result.warnings.unshift(...skipped);
  return result;
}

/**
 * Reword an insert, sync, or code index result's warnings, or a prune result's note, for the CLI and MCP server, which take settings from flags or the environment.
 *
 * @param result (InsertResult | SyncResult | CodeIndexResult | PruneResult): the insert, sync, code index, or prune result.
 * @param mcp (boolean): word the SDK calls that have an MCP tool as that tool, for the MCP server.
 * @return (InsertResult | SyncResult | CodeIndexResult | PruneResult): the same result.
 */
export function surfaced<T extends InsertResult | SyncResult | CodeIndexResult | PruneResult>(
  result: T,
  mcp = false,
): T {
  if ("warnings" in result) {
    for (const warning of result.warnings) warning.message = surfaceHint(warning.message, mcp);
  } else if (result.note !== null) {
    result.note = surfaceHint(result.note, mcp);
  }
  return result;
}

const SCHEDULED_PRUNE: Readonly<PruneOptions> = Object.freeze({ orphaned: true, retired_before: "30d" });
const PRUNE_CRITERIA = ["min_relevance", "older_than", "orphaned", "retired_before"] as const;

/**
 * The prune arguments of a scheduled maintenance run: the given ones, or with no criterion set, orphans and the history retired over 30 days ago added to them.
 *
 * @param options (PruneOptions): graph.maintenance.prune arguments.
 * @return (PruneOptions): the arguments each run passes to prune.
 */
export function scheduledPrune(options: PruneOptions): PruneOptions {
  const given = PRUNE_CRITERIA.some(
    (key) => options[key] !== undefined && options[key] !== null && options[key] !== false,
  );
  return given ? { ...options } : { ...options, ...SCHEDULED_PRUNE };
}

/**
 * Run one scheduled maintenance pass, a prune, and describe it in one line.
 *
 * @param graph (SelfGraph): the open graph.
 * @param prune (PruneOptions): the prune arguments, from scheduledPrune.
 * @return (Promise<string>): the counts of entities, relations, and retired versions the prune removed, or would on a dry run.
 */
export async function maintain(graph: SelfGraph, prune: PruneOptions): Promise<string> {
  const result = surfaced(await graph.maintenance.prune(prune));
  const versions = Object.values(result.retired_versions).reduce((sum, n) => sum + n, 0);
  const line =
    `prune dry_run=${result.dry_run} entities=${result.entity_ids.length} ` +
    `relations=${result.relation_ids.length} retired_versions=${versions}`;
  return result.note === null ? line : `${line}; ${result.note}`;
}

const CASELESS_ENV: readonly string[] = [
  "level",
  "max_tier",
  "schema_mode",
  "resolver",
  "contradiction",
  "extraction",
  "namespace_from",
];

/**
 * Read GraphSettings from SELFGRAPH_* environment variables; overrides win when set, a given LLM key skips both key vars, and an empty variable other than SELFGRAPH_URI and SELFGRAPH_NAMESPACE counts as unset.
 *
 * @param overrides (Given<GraphSettings>): field values that take precedence over the environment.
 * @param env (Record<string, string | undefined>): the environment to read, defaulting to process.env.
 * @return (GraphSettings): the resolved settings.
 */
export function settingsFromEnv(
  overrides: Given<GraphSettings> = {},
  env: Record<string, string | undefined> = process.env,
): GraphSettings {
  checkOptions("settingsFromEnv", overrides, SETTING_KEYS);
  const keyed = KEY_SETTINGS.filter((pair) => pair.some((key) => overrides[key] != null)).flat();
  const out: GraphSettings = { ...DEFAULT_SETTINGS };
  for (const key of SETTING_KEYS as Array<keyof GraphSettings>) {
    const fromEnv = overrides[key] == null && !keyed.includes(key);
    const read = fromEnv ? env[`SELFGRAPH_${key.toUpperCase()}`] : overrides[key];
    const value = fromEnv && read === "" && key !== "uri" && key !== "namespace" ? null : read;
    if (value != null) {
      Object.assign(out, { [key]: fromEnv && CASELESS_ENV.includes(key) ? (value as string).toLowerCase() : value });
    }
  }
  return out;
}

/**
 * Find SELFGRAPH_* variables that are not settings but are spelt close to one.
 *
 * @param keyEnv (string | null): the variable llm_api_key_env names, which is never reported.
 * @param env (Record<string, string | undefined>): the environment to read, defaulting to process.env.
 * @param authEnv (string | null): the variable auth_env names, which is never reported.
 * @return (Array<[string, string]>): each misspelt name and the variable it most likely meant, sorted by name.
 */
export function misspeltEnv(
  keyEnv: string | null = null,
  env: Record<string, string | undefined> = process.env,
  authEnv: string | null = null,
): Array<[string, string]> {
  const found: Array<[string, string]> = [];
  for (const name of Object.keys(env).sort(comparePy)) {
    const key = name.slice("SELFGRAPH_".length).toLowerCase();
    if (!name.startsWith("SELFGRAPH_") || name === keyEnv || name === authEnv || ENV_KEYS.includes(key)) continue;
    const guess = suggestKey(key, ENV_KEYS);
    if (guess !== null) found.push([name, `SELFGRAPH_${guess.toUpperCase()}`]);
  }
  return found;
}

/**
 * The warning for a misspelt SELFGRAPH_* variable.
 *
 * @param name (string): the variable as set.
 * @param meant (string): the variable it most likely meant.
 * @return (string): the warning, such as "SELFGRAPH_READONLY is not a selfgraph setting and is ignored; ...".
 */
export function misspeltEnvText(name: string, meant: string): string {
  return `${name} is not a selfgraph setting and is ignored${didYouMean(meant)}`;
}

/**
 * Run a check or use of settings, naming in an error about one the SELFGRAPH_* variable it came from, once.
 *
 * @param given (object): the settings in use, by key.
 * @param run (() => T): the check or use.
 * @param key (string | undefined): the setting every error is about, or undefined for the one the error's field names.
 * @param prefix (string): what the variable has between SELFGRAPH_ and the setting.
 * @return (T): what run returned.
 */
export function namingVariable<T>(given: object, run: () => T, key?: string, prefix = ""): T {
  try {
    return run();
  } catch (exc) {
    if (!(exc instanceof SelfGraphError)) throw exc;
    if (key !== undefined && exc.field === undefined) Object.assign(exc, { field: key });
    const at = key ?? exc.field ?? "";
    const [name, value] = [`SELFGRAPH_${prefix}${at.toUpperCase()}`, (given as Record<string, unknown>)[at]];
    const read = process.env[name];
    if (read !== undefined && (value === read || value === read.toLowerCase()) && !exc.message.includes(name)) {
      exc.message = `${exc.message} (from ${name})`;
    }
    throw exc;
  }
}

/**
 * Parse JSON text, naming where it came from in the error.
 *
 * @param text (string): the JSON text.
 * @param where (string): appended to "invalid JSON" in the error, e.g. " in 'graph.json'".
 * @param field (string | undefined): the argument or key at fault, when one is.
 * @return (unknown): the parsed value.
 */
export function parseJson(text: string, where: string, field?: string): unknown {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (exc) {
    throw new ValidationError(`invalid JSON${where}: ${(exc as Error).message}`, field === undefined ? {} : { field });
  }
  try {
    requireCleanJson("JSON", value, 0, false);
  } catch (exc) {
    if (!(exc instanceof ValidationError) || !exc.message.includes("nested too deeply")) throw exc;
    throw new ValidationError(
      `invalid JSON${where}: nested too deeply; keep it under ${MAX_JSON_DEPTH} levels`,
      field === undefined ? {} : { field },
    );
  }
  return value;
}

const STDIN_WAIT = new Int32Array(new SharedArrayBuffer(4));

/**
 * Read stdin to its end, waiting while a pipe or terminal has no data yet.
 *
 * @return (Buffer): every byte read.
 */
function readStdin(): Buffer {
  const chunks: Buffer[] = [];
  const chunk = Buffer.alloc(1 << 16);
  for (;;) {
    let size: number;
    try {
      size = readSync(0, chunk, 0, chunk.length, null);
    } catch (exc) {
      const code = (exc as NodeJS.ErrnoException).code;
      if (code === "EOF") break;
      if (code !== "EAGAIN") throw exc;
      Atomics.wait(STDIN_WAIT, 0, 0, 10);
      continue;
    }
    if (size === 0) break;
    chunks.push(Buffer.from(chunk.subarray(0, size)));
  }
  return Buffer.concat(chunks);
}

/**
 * Read a UTF-8 text file, or stdin when the path is "-". A leading byte order mark is dropped.
 *
 * @param path (string): the file path, or "-".
 * @param field (string | undefined): the setting that names the file, when one does.
 * @return (string): the text.
 */
export function readText(path: string, field?: string): string {
  try {
    const bytes = path === "-" ? readStdin() : readFileSync(path);
    const text = bytes.toString("utf8");
    if (text.includes("\uFFFD") && !bytes.equals(Buffer.from(text, "utf8"))) {
      throw new ValidationError(`cannot read ${pyRepr(path)}: not valid UTF-8; save the file as UTF-8 and try again`, {
        field: field ?? "path",
      });
    }
    return text.startsWith("\uFEFF") ? text.slice(1) : text;
  } catch (exc) {
    if (exc instanceof ValidationError) throw exc;
    throw new ValidationError(`cannot read ${pyRepr(path)}: ${(exc as Error).message}`, { field });
  }
}

/**
 * Read and parse a JSON file, or stdin when the path is "-".
 *
 * @param path (string): the file path, or "-".
 * @param field (string | undefined): the argument at fault when the JSON is invalid.
 * @return (unknown): the parsed JSON.
 */
export function readJson(path: string, field?: string): unknown {
  return parseJson(readText(path), ` in ${pyRepr(path)}`, field);
}

/**
 * Read a JSON setting such as the schema: inline JSON when it starts with "{", else a file path ("-" for stdin).
 *
 * @param value (string | T | null): the inline JSON or the path, or an already parsed value, returned as is.
 * @param what (string): the setting name, for the error on bad inline JSON.
 * @return (T | null): the parsed value.
 */
function jsonSetting<T>(value: string | T | null, what: string): T | null {
  if (typeof value !== "string") return value;
  const inline = value.trimStart().startsWith("{");
  const where = inline ? ` in the inline ${what}` : ` in ${pyRepr(value)} (the ${what} file must be JSON)`;
  return parseJson(inline ? value : readText(value, what), where, what) as T;
}

const W = `[${PY_WORD_CLASS}]`;
const S = `[${PY_WS_CLASS}]`;
const NAME = `(?:\`[^\`]+\`|${W}+)`;
const PATTERN_NAMES = new RegExp(
  `([(\\[])${S}*(?:[A-Za-z_]${W}*)?${S}*((?::${S}*${NAME}${S}*(?:\\|${S}*:?${S}*${NAME}${S}*)*)+)`,
  "gu",
);
const NAME_PART = new RegExp(`\`([^\`]+)\`|(${W}+)`, "gu");
const NAME_LITERAL = new RegExp(
  `(?:\\.${S}*name${S}*=|(?<!${W})name${S}*:)${S}*(?:'((?:[^'\\\\]|\\\\.)*)'|"((?:[^"\\\\]|\\\\.)*)")`,
  "gu",
);
const QUOTED = `(?:'((?:[^'\\\\]|\\\\.)*)'|"((?:[^"\\\\]|\\\\.)*)")`;
const QUOTED_RAW = `(?:'(?:[^'\\\\]|\\\\.)*'|"(?:[^"\\\\]|\\\\.)*")`;
const ETYPE_FILTER = new RegExp(
  `(?:\\.${S}*etype${S}*=|(?<!${W})etype${S}*:)${S}*${QUOTED}|\\.${S}*etype${S}+[Ii][Nn]${S}*\\[((?:[^\\]'"]|${QUOTED_RAW})*)\\]`,
  "gu",
);
const QUOTED_ITEM = new RegExp(QUOTED, "gu");
const LISTED_NAMES = 20;

/**
 * Read the node labels, relationship types, and entity name literals a Cypher query matches on.
 *
 * Labels come from node patterns, (n:Label), types from relationship patterns, [r:TYPE|OTHER], and names from n.name = 'x' or {name: 'x'}. This is a lexical read for advice, not a parse.
 *
 * @param query (string): the Cypher query.
 * @return ([string[], string[], string[]]): the distinct labels, relationship types, and names, in order.
 */
export function cypherNames(query: string): [string[], string[], string[]] {
  const labels = new Set<string>();
  const types = new Set<string>();
  for (const [, opener, names] of query.matchAll(PATTERN_NAMES)) {
    for (const [, quoted, bare] of names!.matchAll(NAME_PART)) (opener === "(" ? labels : types).add(quoted || bare!);
  }
  const literals = new Set<string>();
  for (const [, single, double] of query.matchAll(NAME_LITERAL)) literals.add(single ?? double ?? "");
  return [[...labels], [...types], [...literals]];
}

/**
 * Read the relation types a Cypher query compares to r.etype, as = 'x', {etype: 'x'}, or IN ['x', 'y'].
 *
 * @param query (string): the Cypher query.
 * @return (string[]): the distinct relation types, in order.
 */
export function cypherEtypes(query: string): string[] {
  const found = new Set<string>();
  for (const [, single, double, items] of query.matchAll(ETYPE_FILTER)) {
    if (items === undefined) found.add(single ?? double ?? "");
    else for (const [, one, two] of items.matchAll(QUOTED_ITEM)) found.add(one ?? two ?? "");
  }
  return [...found];
}

/**
 * Collapse whitespace and casefold, so a literal matches a stored name that differs only in case or spacing.
 *
 * @param text (string): the text.
 * @return (string): the squashed text.
 */
const squash = (text: string): string => casefold(pySplit(text).join(" "));

/**
 * Read only the entity names a name literal could squash-match, through the match-key index.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): namespace.
 * @param literals (string[]): the name literals a query compares against.
 * @return (Promise<Set<string>>): the candidate entity names.
 */
async function candidateNames(store: GraphStore, ns: string, literals: readonly string[]): Promise<Set<string>> {
  if (!store.entitiesMatching) return new Set((await scanEntities(store, ns)).map((e) => e.name));
  const keys = [...new Set(literals.map((literal) => `form:${fold(pySplit(literal).join(" "))}`))].sort(comparePy);
  const rows = await store.entitiesMatching(ns, keys);
  return new Set(rows.flatMap((row) => (typeof row.name === "string" ? [row.name] : [])));
}

/**
 * Read the stored entity types, current relation types, and candidate entity names for cypher notes.
 *
 * @param graph (SelfGraph): the open graph.
 * @param catalog (function | undefined): the store's catalog read, when it has one.
 * @param ns (string): namespace.
 * @param at (AsOf | null): the time the read goes by; a catalog read serves only a default read.
 * @param literals (string[]): the name literals a query compares against.
 * @return (Promise<{ entityTypes: string[]; storedTypes: string[]; names: Set<string> }>): the type sets and candidate names.
 */
async function noteCatalog(
  graph: SelfGraph,
  catalog: ((ns: string) => Promise<[Map<string, number>, Map<string, number>]>) | undefined,
  ns: string,
  at: AsOf | null,
  literals: readonly string[],
): Promise<{ entityTypes: string[]; storedTypes: string[]; names: Set<string> }> {
  if (catalog && at === null) {
    const [types, relations] = await catalog.call(graph.store, ns);
    return {
      entityTypes: [...types.keys()].sort(comparePy),
      storedTypes: [...relations.keys()].sort(comparePy),
      names: await candidateNames(graph.store, ns, literals),
    };
  }
  const entities = await scanEntities(graph.store, ns);
  const relations = await scanRelations(graph.store, ns, at);
  return {
    entityTypes: [...new Set(entities.map((e) => e.type))].sort(comparePy),
    storedTypes: [...new Set(relations.map((r) => r.type))].sort(comparePy),
    names: new Set(entities.map((e) => e.name)),
  };
}

/**
 * Explain likely mistakes in a Cypher query that found nothing; see checkedCypher.
 *
 * @param graph (SelfGraph): the open graph.
 * @param query (string): the Cypher query.
 * @return (string[]): one note per suspect label, relationship type, or name literal.
 */
async function cypherNotes(graph: SelfGraph, query: string): Promise<string[]> {
  const [labels, types, literals] = cypherNames(query);
  const store = graph.store as {
    queryLabels?: readonly string[];
    relationEdge?: string;
    typeMatch?: string;
    typeLabel?: RegExp;
    catalog?: (ns: string) => Promise<[Map<string, number>, Map<string, number>]>;
  };
  const edge = store.relationEdge;
  const etypes = edge ? cypherEtypes(query) : [];
  if (!(labels.length || types.length || literals.length || etypes.length)) return [];
  const ns = graph.namespace;
  const at = await readAt(graph.store, ns);
  const { entityTypes, storedTypes, names } = await noteCatalog(graph, store.catalog, ns, at, literals);
  const advice = `match [r:${edge}] and filter on r.etype`;
  const physical = new Set([...LABELS, ...EDGE_TYPES, ...PREFERENCE_EDGE_TYPES, ...(store.queryLabels ?? [])]);
  const typeMatch = store.typeMatch ?? "";
  const unlabeled = new Set(entityTypes.filter((t) => typeMatch && !physical.has(t) && !store.typeLabel?.test(t)));
  const notes: string[] = [];
  const kinds: Array<[string, string[], string[]]> = [
    ["label", labels, entityTypes],
    ["relationship type", types, storedTypes],
  ];
  for (const [kind, used, stored] of kinds) {
    const listed = stored.slice(0, LISTED_NAMES).join(", ") || "none";
    for (const name of used) {
      const onEdge = kind !== "label" && !!edge && name !== edge;
      if (kind === "label" && unlabeled.has(name)) {
        notes.push(
          `label ${pyRepr(name)} is an entity type, not a label in this store; ${typeMatch.replace("{}", () => name)}`,
        );
        continue;
      }
      if (physical.has(name) || stored.includes(name)) {
        if (onEdge)
          notes.push(`${kind} ${pyRepr(name)} is not an edge type in this store; ${advice} = ${pyRepr(name)}`);
        continue;
      }
      const note = `${kind} ${pyRepr(name)} is not stored in namespace ${pyRepr(ns)}; stored: ${listed}`;
      notes.push(onEdge ? `${note}; ${advice}` : note);
    }
  }
  const listedTypes = storedTypes.slice(0, LISTED_NAMES).join(", ") || "none";
  for (const name of etypes) {
    if (!physical.has(name) && !storedTypes.includes(name) && !types.includes(name))
      notes.push(`relationship type ${pyRepr(name)} is not stored in namespace ${pyRepr(ns)}; stored: ${listedTypes}`);
  }
  const squashed = new Map<string, string>();
  for (const name of [...names].sort(comparePy)) if (!squashed.has(squash(name))) squashed.set(squash(name), name);
  for (const literal of literals) {
    const near = squashed.get(squash(literal));
    if (!names.has(literal) && near !== undefined) {
      notes.push(`no entity in namespace ${pyRepr(ns)} is named ${pyRepr(literal)}, but one is named ${pyRepr(near)}`);
    }
  }
  return notes;
}

/**
 * Run a Cypher query and, when it returns no rows or fails, explain likely mistakes.
 *
 * A note names each label or relationship type the namespace never stored (internal ones and the store's own physical names count as stored) and each name literal no entity has exactly while one differs only by letter case or spacing. On a store that keeps every relation under one edge type, such as HydraDB, a note also says to match that type and filter on r.etype, and on a store that keeps an entity type out of labels, such as Kuzu, a note says how to match that type. A note also names each r.etype value in a filter that the namespace never stored. Notes go in the result's warnings, or are appended to the StoreError of a failed query. On a store with a catalog read the type sets come from it, and name literals are looked up through the match-key index, so the checks stay cheap on a large graph.
 *
 * @param graph (SelfGraph): the open graph.
 * @param query (string): the Cypher query.
 * @param params (Record<string, JsonValue> | null | undefined): the query parameters.
 * @return (CypherResult): the result, with warnings when it is empty.
 */
export async function checkedCypher(
  graph: SelfGraph,
  query: string,
  params?: Record<string, JsonValue> | null,
): Promise<CypherResult> {
  let result: CypherResult;
  try {
    result = await graph.runCypher(query, params);
  } catch (exc) {
    if (!(exc instanceof StoreError) || exc.code === "cypher_run_limit") throw exc;
    const notes = await cypherNotes(graph, query);
    if (notes.length) {
      const Same = exc.constructor as typeof StoreError;
      throw new Same(`${exc.message}; ${notes.join("; ")}`, { cause: exc, code: exc.code });
    }
    throw exc;
  }
  if (!result.rows.length) result.warnings = await cypherNotes(graph, query);
  return result;
}

/**
 * Check a raw query's $name parameters are all supplied and drop the supplied ones it never references; references inside string literals, backtick identifiers, and comments are ignored.
 *
 * @param query (string): the raw Cypher statement.
 * @param params (Record<string, T> | null | undefined): the supplied parameters.
 * @return (Record<string, T>): the supplied parameters the query references.
 */
export function bindParams<T>(query: string, params: Record<string, T> | null | undefined): Record<string, T> {
  const given = params ?? {};
  const referenced = referencedParams(query, given);
  return Object.fromEntries(Object.entries(given).filter(([key]) => referenced.includes(key)));
}

const boltOptions = (settings: GraphSettings) => ({ auth: settings.auth, database: settings.database });

const cypherOptions = (settings: GraphSettings) => ({
  ...boltOptions(settings),
  read_only: switchSetting(settings.read_only),
});

/**
 * Parse a FalkorDB address: host:port, or a redis://, rediss://, falkor://, or falkors:// URL.
 *
 * @param uri (string): the address.
 * @return ({ url: URL; tls: boolean }): the parsed URL and whether it asks for TLS (rediss:// or falkors://).
 */
function falkorAddress(uri: string): { url: URL; tls: boolean } {
  const [rawScheme, rest] = splitScheme(uri);
  const scheme = rawScheme.toLowerCase();
  if (scheme && !FALKOR_SCHEMES.includes(scheme)) {
    throw new ValidationError(
      `invalid FalkorDB address ${pyRepr(maskUri(uri))}: the 'falkordb' store expects ${FALKOR_ADDRESS}`,
      { code: "invalid_setting", field: "uri" },
    );
  }
  let url: URL | null;
  try {
    url = pyRefusesNetloc(rest) ? null : new URL(scheme ? `redis${uri.slice(scheme.length)}` : `redis://${uri}`);
  } catch {
    url = null;
  }
  if (url === null || url.port === "0") {
    throw new ValidationError(
      `invalid FalkorDB address ${pyRepr(maskUri(uri))}: expected host:port with a port from 1 to 65535`,
      { code: "invalid_setting", field: "uri" },
    );
  }
  return { url, tls: scheme === "rediss" || scheme === "falkors" };
}

/**
 * Decode the percent escapes of a URL user or password, rejecting a malformed escape as the Python SDK does.
 *
 * @param text (string): the user or password as written in the URL.
 * @return (string): the decoded text; throws ValidationError for a % not followed by two hex digits or escapes that are not UTF-8, without quoting the text.
 */
function urlUnquote(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    throw new ValidationError(MALFORMED_USERINFO_ESCAPE, { code: "invalid_setting", field: "uri" });
  }
}

/**
 * The user name and password a FalkorDB store logs in with: auth, else the URL's, percent-decoded.
 *
 * @param uri (string): the address.
 * @param auth (GraphSettings["auth"] | undefined): the auth setting.
 * @return ([string | null, string | null]): the user name and password, null when empty.
 */
export function falkorCredentials(
  uri: string,
  auth: GraphSettings["auth"] | undefined,
): [string | null, string | null] {
  const { url } = falkorAddress(uri);
  const [username, password] = parseAuth(auth, "") ?? [urlUnquote(url.username), urlUnquote(url.password)];
  return [username || null, password || null];
}

/**
 * A FalkorDB store from "host:port" or a redis:// style URL; auth, else the URL credentials, logs in.
 *
 * @param uri (string): the address.
 * @param settings (GraphSettings): the resolved auth and database settings.
 * @return (GraphStore): the store.
 */
function falkorStore(uri: string, settings: GraphSettings): GraphStore {
  const { url, tls } = falkorAddress(uri);
  const host = url.hostname.replace(/^\[|\]$/g, "") || "localhost";
  const [username, password] = falkorCredentials(uri, settings.auth);
  return new FalkorDBStore(host, url.port ? Number(url.port) : 6379, {
    graph: settings.database || "selfgraph",
    read_only: switchSetting(settings.read_only),
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
    ...(tls ? { socket: { tls: true } } : {}),
  });
}

/**
 * A hosted HydraDB store, which takes the API key as auth.
 *
 * @param uri (string): the API address.
 * @param settings (GraphSettings): the resolved auth and database settings.
 * @return (GraphStore): the store, not yet connected.
 */
function cloudStore(uri: string, settings: GraphSettings): GraphStore {
  const api_key = typeof settings.auth === "string" ? settings.auth : "";
  return new HydraDBCloudStore(settings.database ?? "", { api_key, uri });
}

const SERVER_STORES: Record<string, { address: string; build: (uri: string, settings: GraphSettings) => GraphStore }> =
  {
    neo4j: { address: "a Bolt URI", build: (uri, s) => new Neo4jStore(uri, cypherOptions(s)) },
    cypher: { address: "a Bolt URI", build: (uri, s) => new CypherStore(uri, cypherOptions(s)) },
    memgraph: { address: "a Bolt URI", build: (uri, s) => new CypherStore(uri, cypherOptions(s)) },
    hydradb: {
      address: "a Bolt URI",
      build: (uri, s) => new HydraDBStore(uri, { ...boltOptions(s), tenant: s.tenant, sub_tenant: s.sub_tenant }),
    },
    "hydradb-cloud": { address: "an https:// URL", build: cloudStore },
    falkordb: { address: FALKOR_ADDRESS, build: falkorStore },
    postgres: {
      address: "a postgresql:// URI",
      build: (uri, s) =>
        new PgHydraDBStore(uri, { graph: s.database!, namespace: s.namespace ?? DEFAULT_SETTINGS.namespace }),
    },
  };

/**
 * Reject a postgres store setting without a postgresql URI or without the pg_hydradb graph name.
 *
 * @param uri (string): the configured URI.
 * @param database (string | null): the configured graph name.
 */
function requirePostgres(uri: string, database: string | null): void {
  requirePostgresUri(uri);
  if (!database) {
    throw new ValidationError(`the 'postgres' store needs the pg_hydradb graph name; pass ${settingHint("database")}`, {
      code: "invalid_setting",
      field: "database",
    });
  }
}

export const FILE_STORES: readonly string[] = ["kuzu", "ladybug", "sqlite"];
export const STORES: readonly string[] = [...Object.keys(SERVER_STORES), ...FILE_STORES];

/**
 * The store name the settings resolve to: the named store, else hydradb.
 *
 * @param settings (GraphSettings): the resolved store configuration.
 * @return (string): the lowercase store name.
 */
export function storeKind(settings: GraphSettings): string {
  if (settings.store != null && typeof settings.store !== "string") {
    throw new ValidationError(
      `store takes a store name such as 'sqlite', got ${typeName(settings.store)}; pass a store object to SelfGraph(...) instead`,
      { code: "invalid_setting", field: "store" },
    );
  }
  return (settings.store || "hydradb").toLowerCase();
}

/**
 * The project's older embedded file: its SQLite file, unless that one is empty beside a Kuzu file.
 *
 * @return (string): the SQLite file or the Kuzu file, which need not exist.
 */
export function olderFile(): string {
  const [sqlite, kuzu] = [defaultStorePath("sqlite"), kuzuFile()];
  return existsSync(sqlite) && (!existsSync(kuzu) || holdsNodes(sqlite)) ? sqlite : kuzu;
}

/**
 * The older embedded store the default opens or refuses instead of this project's node, when not yet migrated.
 *
 * @param settings (GraphSettings): the resolved store configuration.
 * @return (string | null): "sqlite" or "kuzu" for the project's older file, or null when the settings open the node.
 */
export function legacyFile(settings: GraphSettings): string | null {
  if (settings.store || settings.uri || existsSync(join(defaultStorePath("hydradb"), "migrated"))) return null;
  const older = olderFile();
  if (older === defaultStorePath("sqlite")) return "sqlite";
  if (older !== defaultStorePath() && existsSync(defaultStorePath("hydradb"))) return null;
  return existsSync(older) ? "kuzu" : null;
}

/**
 * The store name the settings open here: sqlite for an older SQLite file not yet migrated, else storeKind.
 *
 * @param settings (GraphSettings): the resolved store configuration.
 * @return (string): the lowercase store name.
 */
export function resolvedKind(settings: GraphSettings): string {
  return legacyFile(settings) === "sqlite" ? "sqlite" : storeKind(settings);
}

/**
 * The connection settings that are set but ignored by the store the settings resolve to.
 *
 * @param settings (GraphSettings): the resolved store configuration.
 * @return (string[]): the ignored setting names, such as "database" for kuzu.
 */
export function ignoredSettings(settings: GraphSettings): IgnorableSetting[] {
  return (IGNORED_BY_STORE[resolvedKind(settings)] ?? []).filter((key) => settings[key]);
}

/**
 * Whether a FalkorDB netloc has an unbalanced [ or ], which Python's urlsplit refuses, so both SDKs reject the same
 * addresses.
 *
 * @param rest (string): the URI after its scheme and ://, or the whole URI when it has no scheme.
 * @return (boolean): true when the netloc holds a [ without a ], or a ] without a [.
 */
function pyRefusesNetloc(rest: string): boolean {
  const netloc = rest.split(/[/?#]/, 1)[0] ?? "";
  return netloc.includes("[") !== netloc.includes("]");
}

/**
 * Require a server store's address: set, with encoded userinfo, not a file path, and for FalkorDB a host:port or URL.
 *
 * @param kind (string): the resolved server store name.
 * @param uri (string | null): the configured URI.
 */
function requireStoreUri(kind: string, uri: string | null): void {
  if (!uri) {
    throw new ValidationError(
      `the ${pyRepr(kind)} store needs ${SERVER_STORES[kind]!.address}; pass ${settingHint("uri")}`,
      { code: "invalid_setting", field: "uri" },
    );
  }
  requireEncodedUserinfo(uri);
  if (!splitScheme(uri)[0]) {
    const kuzu = uri.endsWith(".kuzu");
    if (
      kuzu ||
      uri === ":memory:" ||
      (kind !== "falkordb" && (uri.endsWith(".sqlite") || uri.endsWith(".db"))) ||
      uri.includes("/") ||
      uri.includes(sep)
    ) {
      throw new ValidationError(
        `${pyRepr(maskUri(uri))} is not a URI for the ${pyRepr(kind)} store; this looks like a ${kuzu ? "Kuzu" : "SQLite"} path; ${kuzu ? STORE_KUZU_HINT : STORE_SQLITE_HINT}`,
        { code: "invalid_setting", field: "uri" },
      );
    }
  }
  if (kind === "falkordb") falkorAddress(uri);
}

/** The home folder's real path. @return (string): the path, resolved only when the folder exists. */
function realHome(): string {
  return existsSync(homedir()) ? realPath(homedir()) : resolve(homedir());
}

/** The nearest folder below home holding .git, from this one up. @return (string | null): its real path, or null. */
function workTree(): string | null {
  const top = realHome();
  let root = realPath(process.cwd());
  while (!existsSync(join(root, ".git")) && root !== top && dirname(root) !== root) root = dirname(root);
  return root !== top && existsSync(join(root, ".git")) ? root : null;
}

/** Name a folder uniquely. @param root (string): its real path. @return (string): <folder name>-<hash of its path>. */
function folderId(root: string): string {
  return `${basename(root)}-${createHash("sha256").update(root).digest("hex").slice(0, 12)}`;
}

/**
 * The namespace a graph opens: the one set, or with namespace_from the current git branch's or work tree's own.
 *
 * @param settings (GraphSettings): the checked settings.
 * @return (string): <namespace>, <namespace>:branch:<branch>, or <namespace>:worktree:<folder name>-<hash of its path>; a branch name cannot hold ":", so no two branches share one.
 */
export function activeNamespace(settings: GraphSettings): string {
  const base = settings.namespace ?? DEFAULT_SETTINGS.namespace;
  if (!settings.namespace_from || settings.namespace_from === "off") return base;
  let name: string;
  if (settings.namespace_from === "worktree") {
    const root = workTree();
    if (root === null) {
      throw new ValidationError(
        "the current folder is in no git work tree below the home folder to name the namespace after; run inside one, " +
          `or set ${settingHint("namespace_from")} to off`,
        { code: "invalid_setting", field: "namespace_from" },
      );
    }
    name = folderId(root);
  } else {
    const branch = gitBytes(["branch", "--show-current"], "namespace_from");
    try {
      name = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(branch).replace(/\n$/, "");
    } catch (cause) {
      throw new ValidationError(
        "the current branch's name is not valid UTF-8, so the namespace cannot be named after it; rename the branch, " +
          `or set ${settingHint("namespace_from")} to worktree or off`,
        { code: "invalid_setting", field: "namespace_from", cause },
      );
    }
    if (!name) {
      throw new ValidationError(
        "HEAD is detached, so there is no branch to name the namespace after; check out a branch, or set " +
          `${settingHint("namespace_from")} to worktree or off`,
        { code: "invalid_setting", field: "namespace_from" },
      );
    }
  }
  return `${base}:${settings.namespace_from}:${name}`;
}

/**
 * The default store path: one per project, the nearest folder below home holding .git, else this folder.
 *
 * @param kind (string): kuzu, ladybug, or sqlite, which names the file extension, or hydradb for the local node's folder.
 * @return (string): ~/.selfgraph/projects/<folder name>-<hash of its path>.<kind>, or ~/.selfgraph/default.<kind> when the project is the home folder or the filesystem root.
 */
export function defaultStorePath(kind = "kuzu"): string {
  const root = workTree() ?? realPath(process.cwd());
  if (root === realHome() || dirname(root) === root) return join(homedir(), ".selfgraph", `default.${kind}`);
  return join(homedir(), ".selfgraph", "projects", `${folderId(root)}.${kind}`);
}

/**
 * The origin remote URL a work tree's .git/config names.
 *
 * @param root (string): the work tree.
 * @return (string | null): the URL, or null when .git is no folder or names no origin.
 */
function repoOrigin(root: string): string | null {
  let text: string;
  try {
    text = readFileSync(join(root, ".git", "config"), "utf8");
  } catch {
    return null;
  }
  const section = /^\s*\[remote "origin"\]([^\n]*(?:\n(?!\s*\[)[^\n]*)*)/m.exec(text);
  const url = section ? /^\s*url\s*=\s*(.+?)\s*$/m.exec(section[1]!) : null;
  return url ? url[1]! : null;
}

/**
 * Warn when this project's default store was made for another repository at the same path, else record this one.
 *
 * @param store (string): the default store path, for the warning.
 * @param readOnly (boolean): whether the store opens read-only, which records nothing.
 * @param fresh (boolean): whether the store is only now created, so no other repository made it. It takes over a record that no other default store here is left for.
 */
function noteOtherRepo(store: string, readOnly: boolean, fresh: boolean): void {
  const root = workTree();
  const origin = root ? repoOrigin(root) : null;
  if (origin === null) return;
  const marker = defaultStorePath("origin");
  const digest = createHash("sha256").update(origin).digest("hex");
  const kept = [...FILE_STORES, "hydradb"].map(defaultStorePath);
  let recorded: string | null = null;
  try {
    if (!fresh || kept.some((path) => path !== store && existsSync(path))) {
      recorded = pyStrip(readFileSync(marker, "utf8"));
    }
  } catch (exc) {
    if ((exc as NodeJS.ErrnoException).code !== "ENOENT") return;
  }
  if (recorded === null) {
    if (readOnly) return;
    try {
      writeFileSync(marker, `${digest}\n`);
    } catch {}
  } else if (recorded !== digest && !fresh) {
    log(
      `the default store ${pyRepr(store)} was made for another repository at this path; set the uri to a new file to ` +
        `keep the two graphs apart, or delete ${pyRepr(marker)} to keep using it`,
    );
  }
}

/**
 * This project's Kuzu file, else ~/.selfgraph/default.kuzu, which every project shared in earlier releases.
 *
 * @return (string): the project's Kuzu file, or the shared one when only that exists.
 */
export function kuzuFile(): string {
  const path = defaultStorePath();
  const shared = join(homedir(), ".selfgraph", "default.kuzu");
  return !existsSync(path) && existsSync(shared) ? shared : path;
}

/**
 * Refuse a read-only open of an embedded store file that does not exist, since opening it would create it.
 *
 * @param path (string): the store file as configured.
 * @param readOnly (boolean): whether the store opens read-only.
 */
function requireStoreFile(path: string, readOnly: boolean): void {
  if (readOnly && path !== "" && path !== ":memory:" && !splitScheme(path)[0] && !existsSync(databasePath(path))) {
    throw missingStore(`no store exists at ${pyRepr(databasePath(path))}`, "uri");
  }
}

/**
 * Report an embedded store file that does not exist as unreachable, since opening it to read it would create it.
 *
 * @param settings (GraphSettings): the checked settings.
 * @return (Readiness | null): a not ready report whose error names the missing file and whose tiers are left to the caller, or null for a store that has its file, keeps none, or sits below a file, which opening reports.
 */
export function absentStore(settings: GraphSettings): Readiness | null {
  const kind = storeKind(settings);
  if (!FILE_STORES.includes(kind)) return null;
  const path = settings.uri || (kind === "kuzu" ? kuzuFile() : defaultStorePath(kind));
  if (path === ":memory:" || splitScheme(path)[0] || existsSync(databasePath(path))) return null;
  let folder = dirname(databasePath(path));
  while (!existsSync(folder)) folder = dirname(folder);
  if (!statSync(folder).isDirectory()) return null;
  return {
    ready: false,
    store: { kuzu: "KuzuStore", ladybug: "LadybugStore", sqlite: "SQLiteStore" }[kind] ?? kind,
    namespace: activeNamespace(settings),
    reachable: false,
    error: `no store exists at ${pyRepr(databasePath(path))}; the first save creates it, so check the path if it should hold data`,
    error_code: "database_not_found",
    has_schema: settings.schema != null,
    tiers: {},
    counts: null,
    lint: [],
  };
}

/**
 * Whether a host name or address names this machine: localhost, an address in 127.0.0.0/8, or ::1.
 *
 * @param name (string | undefined): the name, with or without IPv6 brackets.
 * @return (boolean): true for a loopback name.
 */
export function isLoopback(name: string | undefined): boolean {
  const host = (name ?? "").toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  if (host === "localhost") return true;
  if (isIPv4(host)) return host.startsWith("127.");
  return isIPv6(host) && !host.includes("%") && new URL(`http://[${host}]`).hostname === "[::1]";
}

/**
 * Create the missing folders from ~/.selfgraph down to a default store 0700, and a new default SQLite file 0600.
 *
 * @param path (string): the default store path, under ~/.selfgraph.
 * @param kind (string): hydradb when the path is the store's folder, else the embedded store kind it names a file for.
 * @return (void): nothing; leaves an existing folder or file as it is, and paths outside ~/.selfgraph alone.
 */
export function privateDefault(path: string, kind: string): void {
  const top = join(homedir(), ".selfgraph");
  const rel = relative(top, kind === "hydradb" ? path : dirname(path));
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return;
  const parts = rel ? rel.split(sep) : [];
  try {
    for (let depth = 0; depth <= parts.length; depth++) {
      const step = join(top, ...parts.slice(0, depth));
      try {
        mkdirSync(step, 0o700);
      } catch (exc) {
        if ((exc as NodeJS.ErrnoException).code !== "EEXIST") throw exc;
      }
    }
    if (kind === "sqlite") closeSync(openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600));
  } catch {
    return;
  }
}

/**
 * Check that a setting naming an environment variable holds a valid name.
 *
 * @param value (unknown): the setting, or null when unset.
 * @param field (string): the setting's name.
 * @return (void): nothing; throws ValidationError when the name is not valid.
 */
function requireEnvName(value: unknown, field: string): void {
  if (value != null && (typeof value !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)))
    throw new ValidationError(`${field} must be an environment variable name`, { code: "invalid_setting", field });
}

/**
 * Fill auth from the variable auth_env names, failing when it is unset, empty or blank.
 *
 * @param settings (GraphSettings): the resolved settings.
 * @return (GraphSettings): the settings, with auth read from the environment when auth_env is set.
 */
function storeLogin(settings: GraphSettings): GraphSettings {
  const name = settings.auth_env;
  if (!name || ignoredSettings(settings).includes("auth_env")) return settings;
  const value = process.env[name] ?? "";
  if (!pyStrip(value))
    throw new StoreError(
      `no store login: ${name}, named by ${settingHint("auth_env")}, is unset, empty or blank; set ${name} to the login`,
      { code: "store_auth_failed", field: "auth_env" },
    );
  return { ...settings, auth: value };
}

/**
 * Create what a default store needs, saying where a new one goes and which stores same-named folders have.
 *
 * @param path (string): the default store path.
 * @param kind (string): the store kind, as privateDefault takes it.
 * @return (void): nothing.
 */
function newDefault(path: string, kind: string): void {
  if (!existsSync(path)) {
    const parent = dirname(path);
    const [, name] = /^(.*)-[0-9a-f]{12}$/s.exec(basename(path, `.${kind}`)) ?? [];
    const others = (
      name !== undefined && statSync(parent, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(parent) : []
    )
      .filter((entry) => /^(.*)-[0-9a-f]{12}\.(?:kuzu|ladybug|sqlite|hydradb)$/s.exec(entry)?.[1] === name)
      .map((entry) => join(parent, entry))
      .sort(comparePy);
    const created = `this folder has no default ${kind} store yet, so SelfGraph creates ${pyRepr(path)}`;
    if (others.length) {
      log(
        `${created}; stores of folders named ${pyRepr(name)} exist: ${others.map((other) => pyRepr(other)).join(", ")}; a moved project ` +
          "or another worktree does not find its earlier graph, so to open one of the files, set the store and the uri to it",
      );
    } else log(created, "info");
  }
  privateDefault(path, kind);
}

/**
 * Construct the store the settings name without connecting; unnamed, HydraDB: the server at the URI, else this project's local node.
 *
 * @param settings (GraphSettings): the resolved store configuration.
 * @return (GraphStore): the store.
 */
export function buildStore(settings: GraphSettings): GraphStore {
  return namingVariable(settings, () => openStore(settings));
}

function openStore(given: GraphSettings): GraphStore {
  const settings = storeLogin(given);
  const kind = storeKind(settings);
  for (const key of ignoredSettings(settings)) log(`${key} is ignored by store ${resolvedKind(settings)}`);
  const readOnly = switchSetting(settings.read_only);
  if (kind === "kuzu" || kind === "ladybug") {
    const Embedded = kind === "ladybug" ? LadybugStore : KuzuStore;
    const path = settings.uri || (kind === "kuzu" ? kuzuFile() : defaultStorePath(kind));
    if (kind === "kuzu" && !settings.uri && path !== defaultStorePath()) {
      log(
        `this project has no Kuzu file, so SelfGraph opens ${pyRepr(path)}, the Kuzu file every project shared in ` +
          "earlier releases; set the uri to a new file to keep this project separate",
      );
    }
    requireStoreFile(path, readOnly);
    const fresh = !existsSync(path);
    if (!settings.uri && !readOnly) newDefault(path, kind);
    if (!settings.uri) noteOtherRepo(path, readOnly, fresh);
    const busy = { busyTimeout: busyTimeout(settings.kuzu_busy_timeout, "kuzu_busy_timeout", 0) };
    return readOnly && path !== ":memory:" && !openHere(path)
      ? new Embedded(path, { read_only: true, ...busy })
      : new Embedded(path, busy);
  }
  if (kind === "sqlite") {
    const path = settings.uri || defaultStorePath(kind);
    requireStoreFile(path, readOnly);
    const fresh = !existsSync(path);
    if (!settings.uri && !readOnly) newDefault(path, kind);
    if (!settings.uri) noteOtherRepo(path, readOnly, fresh);
    return new SQLiteStore(path, { read_only: readOnly, busyTimeout: busyTimeout(settings.sqlite_busy_timeout) });
  }
  if (kind === "hydradb" && !settings.uri) return localStore(settings, readOnly);
  const server = SERVER_STORES[kind];
  if (server === undefined) throw unknownStore(settings);
  if (kind === "hydradb-cloud") return cloudStore(settings.uri || CLOUD_URI, settings);
  requireStoreUri(kind, settings.uri);
  if (kind === "postgres") requirePostgres(settings.uri!, settings.database);
  return server.build(settings.uri!, settings);
}

/**
 * Whether a package resolves from the running selfgraph module.
 *
 * @param name (string): the package name, such as kuzu.
 * @return (boolean): true when require.resolve finds it.
 */
function resolves(name: string): boolean {
  try {
    packageRequire().resolve(name);
    return true;
  } catch (exc) {
    if (isMissing(exc, name)) return false;
    throw exc;
  }
}

/**
 * Where an open store keeps its graph, for init to print.
 *
 * @param store (GraphStore): the initialized store the settings opened.
 * @param settings (GraphSettings): the settings it was built from.
 * @return (Promise<Record<string, string>>): path for an embedded file; else uri, without credentials, and server_version when the server names one over Bolt.
 */
export async function storePlace(store: GraphStore, settings: GraphSettings): Promise<Record<string, string>> {
  const opened = store as unknown as {
    path: string;
    uri?: unknown;
    port: number;
    _serverVersion?(): Promise<string>;
  };
  if (FILE_STORES.includes(resolvedKind(settings))) return { path: opened.path };
  const address = settings.uri || (typeof opened.uri === "string" ? opened.uri : `bolt://127.0.0.1:${opened.port}`);
  const version = await opened._serverVersion?.();
  return { uri: maskUri(address), ...(version ? { server_version: version } : {}) };
}

/**
 * Open this project's local HydraDB node, or with no store set an older SQLite file not yet migrated into it.
 *
 * @param settings (GraphSettings): the resolved store configuration.
 * @param readOnly (boolean): whether the store opens read-only.
 * @return (GraphStore): the store; throws StoreError when only an older Kuzu file holds the project's graph.
 */
function localStore(settings: GraphSettings, readOnly: boolean): GraphStore {
  const legacy = legacyFile(settings);
  if (legacy === "sqlite") {
    const sqlite = defaultStorePath("sqlite");
    log(
      `this project's graph is in the SQLite file ${pyRepr(sqlite)}, so SelfGraph keeps using it; run ` +
        `${selfgraphCommand()} migrate to copy it into HydraDB, the default store`,
    );
    return new SQLiteStore(sqlite, {
      read_only: readOnly,
      busyTimeout: busyTimeout(settings.sqlite_busy_timeout),
    });
  }
  if (legacy === "kuzu") {
    const kuzu = kuzuFile();
    const shared =
      kuzu === defaultStorePath()
        ? ""
        : "; it is the file every project shared in earlier releases, so migrate copies all of it into this project, " +
          `or ${STORE_HYDRADB_HINT} to start this project empty`;
    const steps = [
      ...(resolves("kuzu") ? [] : ["npm install kuzu"]),
      `${selfgraphCommand()} migrate`,
      `${selfgraphCommand()} install again for the agents you set up, such as ${selfgraphCommand()} install claude`,
    ];
    throw new StoreError(
      `no store is set, so SelfGraph now uses HydraDB, but this project's graph is in the Kuzu file ` +
        `${pyRepr(kuzu)}; to copy it into HydraDB run ${steps.join(", then ")}; or ${STORE_KUZU_HINT}${shared}`,
      { code: "store_migration_required", field: "store" },
    );
  }
  const folder = defaultStorePath("hydradb");
  requireStoreFile(folder, readOnly);
  const fresh = !existsSync(folder);
  if (!readOnly) newDefault(folder, "hydradb");
  const start = startLocalSetting(settings.start_local);
  noteOtherRepo(folder, readOnly, fresh);
  const local = new LocalHydraDBStore(
    folder,
    settings.database,
    start,
    settings.tenant,
    settings.sub_tenant,
    !readOnly || start !== false,
  );
  if (!settings.store && !readOnly) {
    const opened = local.initialize.bind(local);
    /** Open the node, then mark the project migrated so the default stays on it. @return (Promise<void>): nothing. */
    local.initialize = async (): Promise<void> => {
      await opened();
      closeSync(openSync(join(folder, "migrated"), "a"));
    };
  }
  return local;
}

const LLM_TIMEOUT_NUMBER = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;
const BUSY_TIMEOUT_NUMBER = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;

/**
 * Parse the LLM timeout setting: seconds as a positive number, default 120.
 *
 * @param value (number | string | null): the setting, or null for the default.
 * @return (number): the timeout in seconds.
 */
export function llmTimeout(value: number | string | null): number {
  if (value === null || value === "") return LLM_DEFAULTS.timeout;
  const text = typeof value === "string" ? pyStrip(value) : value;
  const seconds = typeof text === "string" ? (LLM_TIMEOUT_NUMBER.test(text) ? Number(text) : Number.NaN) : text;
  if (!(seconds > 0) || !Number.isFinite(seconds)) {
    throw new ValidationError(`llm_timeout must be a positive number of seconds, got ${pyRepr(value)}`, {
      code: "invalid_setting",
      field: "llm_timeout",
    });
  }
  return seconds;
}

/**
 * Parse a busy timeout setting: seconds as a non-negative number; 0 waits not at all.
 *
 * @param value (number | string | null): the setting, or null for the default.
 * @param field (string): the setting's name, for the message.
 * @param unset (number): the seconds when it is unset.
 * @return (number): the timeout in seconds.
 */
export function busyTimeout(value: number | string | null, field = "sqlite_busy_timeout", unset = 5): number {
  if (value === null || value === "") return unset;
  const text = typeof value === "string" ? pyStrip(value) : value;
  const seconds = typeof text === "string" ? (BUSY_TIMEOUT_NUMBER.test(text) ? Number(text) : Number.NaN) : text;
  if (!(seconds >= 0) || !Number.isFinite(seconds)) {
    throw new ValidationError(`${field} must be a non-negative number of seconds, got ${pyRepr(value)}`, {
      code: "invalid_setting",
      field,
    });
  }
  return seconds;
}

const READ_ONLY_WORDS = new Map<string, boolean>([
  ...["1", "true", "yes", "on"].map((word) => [word, true] as const),
  ...["", "0", "false", "no", "off"].map((word) => [word, false] as const),
]);

/**
 * Parse the redact setting: on when unset or empty, a switch word, or a JSON list of extra regular expressions.
 *
 * @param value (boolean | string | readonly string[] | null | undefined): the setting.
 * @return (boolean | string[]): true, false, or the extra patterns, checked.
 */
export function redactSetting(value: boolean | string | readonly string[] | null | undefined): boolean | string[] {
  if (value == null || typeof value === "boolean") return value !== false;
  let given: unknown = value;
  if (typeof value === "string") {
    const text = pyStrip(value);
    const word = READ_ONLY_WORDS.get(text.toLowerCase());
    if (text.startsWith("[")) given = parseJson(text, " in the inline redact", "redact");
    else if (word !== undefined) return !text || word;
    else {
      throw new ValidationError(
        `redact must be true, false, or a JSON list of regular expressions, got ${pyRepr(value)}`,
        { code: "invalid_setting", field: "redact" },
      );
    }
  }
  redactor(given, "invalid_setting");
  return [...(given as string[])];
}

/**
 * Parse an MCP switch such as read_only: a boolean, or 1, true, yes, on, 0, false, no, off in any case.
 *
 * @param value (boolean | string | null): the setting, or null or empty for off.
 * @param field (string): the setting's name for the error.
 * @return (boolean): whether the switch is on.
 */
export function switchSetting(value: boolean | string | null, field = "read_only"): boolean {
  if (value == null || typeof value === "boolean") return value === true;
  const parsed = typeof value === "string" ? READ_ONLY_WORDS.get(pyStrip(value).toLowerCase()) : undefined;
  if (parsed === undefined) {
    throw new ValidationError(
      `${field} must be true or false (1, true, yes, on, 0, false, no, off), got ${pyRepr(value)}`,
      { code: "invalid_setting", field },
    );
  }
  return parsed;
}

/**
 * Parse start_local, which is on unless set off, or "volume" to keep a new local store in a Docker volume.
 *
 * @param value (boolean | string | null): the setting, or null for the default.
 * @return (boolean | "volume"): whether SelfGraph may start this project's local node, or "volume".
 */
export function startLocalSetting(value: boolean | string | null): boolean | "volume" {
  if (value == null) return true;
  if (typeof value === "string" && pyStrip(value).toLowerCase() === "volume") return "volume";
  try {
    return switchSetting(value, "start_local");
  } catch {
    throw new ValidationError(
      `start_local must be true, false, or volume (1, true, yes, on, 0, false, no, off, volume), got ${pyRepr(value)}`,
      { code: "invalid_setting", field: "start_local" },
    );
  }
}

/**
 * Whether the MCP server keeps to its starting namespace: pin_namespace when set, else read_only.
 *
 * @param settings (GraphSettings): the settings.
 * @return (boolean): true when the server is pinned.
 */
export function pinnedNamespace(settings: GraphSettings): boolean {
  if (
    settings.pin_namespace == null ||
    (typeof settings.pin_namespace === "string" && pyStrip(settings.pin_namespace) === "")
  )
    return switchSetting(settings.read_only);
  return switchSetting(settings.pin_namespace, "pin_namespace");
}

export const TOOL_PROFILES = ["core", "write", "admin", "all"] as const;

/**
 * Parse the MCP tool profile setting: core, write, admin, or all in any case.
 *
 * @param value (string | null): the setting, or null or empty for core.
 * @return (string): the profile whose tools the MCP server serves.
 */
export function toolsSetting(value: string | null): string {
  const text = typeof value === "string" ? pyStrip(value).toLowerCase() : value;
  if (text == null || text === "") return "core";
  if (!(TOOL_PROFILES as readonly unknown[]).includes(text)) {
    throw new ValidationError(`tools must be one of core, write, admin, all, got ${pyRepr(value)}`, {
      code: "invalid_setting",
      field: "tools",
    });
  }
  return text as string;
}

/**
 * Parse a positive integer setting such as llm_concurrency.
 *
 * @param value (number | string | null): the setting, or null or empty when unset.
 * @param field (string): the setting's name for the error.
 * @return (number | null): the integer, or null when unset.
 */
function positiveInteger(value: number | string | null, field: string, least = 1): number | null {
  if (value === null || value === "") return null;
  const text = typeof value === "string" ? pyStrip(value) : value;
  const n = typeof text === "string" && /^\+?\d+$/.test(text) ? Number(text) : text;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < least) {
    throw new ValidationError(
      `${field} must be a ${least ? "positive" : "non-negative"} integer, got ${pyRepr(value)}`,
      {
        code: "invalid_setting",
        field,
      },
    );
  }
  return n;
}

/**
 * Parse the LLM concurrency setting: how many chunks extract at once, a positive integer, default 4.
 *
 * @param value (number | string | null): the setting, or null for the default.
 * @return (number): the number of chunks.
 */
export function llmConcurrency(value: number | string | null): number {
  return positiveInteger(value, "llm_concurrency") ?? LLM_DEFAULTS.concurrency;
}

/**
 * Parse the LLM max_tokens setting: the most output tokens per call, a positive integer.
 *
 * @param value (number | string | null): the setting, or null when unset.
 * @return (number | null): the limit, or null for the default.
 */
export function llmMaxTokens(value: number | string | null): number | null {
  return positiveInteger(value, "llm_max_tokens");
}

/**
 * Parse the LLM max_retries setting: how many times a failed call is retried, a non-negative integer, default 3.
 *
 * @param value (number | string | null): the setting, or null for the default.
 * @return (number): the number of retries.
 */
export function llmMaxRetries(value: number | string | null): number {
  return positiveInteger(value, "llm_max_retries", 0) ?? LLM_DEFAULTS.max_retries;
}

/**
 * Parse the LLM requests_per_minute setting: the most requests to start in a minute, a positive integer.
 *
 * @param value (number | string | null): the setting, or null when unset.
 * @return (number | null): the limit, or null for no limit.
 */
export function llmRequestsPerMinute(value: number | string | null): number | null {
  return positiveInteger(value, "llm_requests_per_minute");
}

/**
 * The LLM configuration the settings name, or null when none is set.
 *
 * @param settings (GraphSettings): the resolved LLM configuration.
 * @return (ParsedLLMConfig | null): the LLM configuration.
 */
export function buildLlm(settings: GraphSettings): ParsedLLMConfig | null {
  requireEnvName(settings.llm_api_key_env, "llm_api_key_env");
  if (!settings.llm_provider && !settings.llm_model) return null;
  const provider =
    settings.llm_provider || (settings.llm_model?.includes("/") ? settings.llm_model.split("/")[0] : null);
  if (!settings.llm_model) {
    throw new ValidationError(`an LLM needs a model; pass ${settingHint("llm_model")}, e.g. gpt-4o-mini`, {
      code: "invalid_setting",
      field: "llm_model",
    });
  }
  if (!provider) {
    throw new ValidationError(
      `an LLM needs a provider; pass ${settingHint("llm_provider")}, or a provider-prefixed ` +
        "model such as openai/gpt-4o-mini",
      { code: "invalid_setting", field: "llm_provider" },
    );
  }
  const prefix = conflictingPrefix(provider, settings.llm_model, settings.llm_base_url);
  if (prefix !== null) {
    throw new ValidationError(
      `llm_provider ${pyRepr(provider)} conflicts with model prefix ${pyRepr(prefix)}; ` +
        `pass ${settingHint("llm_provider")} matching the model`,
      { code: "invalid_setting", field: "llm_provider" },
    );
  }
  const timeout = llmTimeout(settings.llm_timeout);
  const concurrency = llmConcurrency(settings.llm_concurrency);
  const max_tokens = llmMaxTokens(settings.llm_max_tokens);
  const max_retries = llmMaxRetries(settings.llm_max_retries);
  const requests_per_minute = llmRequestsPerMinute(settings.llm_requests_per_minute);
  try {
    return LLMConfig.parse({
      provider,
      model: settings.llm_model,
      api_key: settings.llm_api_key_env ? (process.env[settings.llm_api_key_env] ?? null) : settings.llm_api_key,
      base_url: settings.llm_base_url,
      timeout,
      concurrency,
      max_tokens,
      max_retries,
      requests_per_minute,
    });
  } catch (exc) {
    if (exc instanceof ValidationError && exc.field) {
      const named = exc.field === "provider" && !settings.llm_provider ? "model" : exc.field;
      Object.assign(exc, { field: `llm_${named}` });
    }
    throw exc;
  }
}

/**
 * Check a graph's LLM config, failing when the key variable that llm_api_key_env names is unset, empty or blank.
 *
 * @param settings (GraphSettings): the resolved settings.
 * @param llm (ParsedLLMConfig | null): the LLM config buildLlm returned.
 * @return (ParsedLLMConfig | null): the LLM config, or null when no LLM is set.
 */
export function keyedLlm(settings: GraphSettings, llm: ParsedLLMConfig | null): ParsedLLMConfig | null {
  const name = settings.llm_api_key_env;
  if (llm !== null && name && !pyStrip(process.env[name] ?? "")) {
    throw new ExtractionError(
      `no API key for LLM provider ${llm.provider}: ${name}, named by ${settingHint("llm_api_key_env")}, ` +
        `is unset, empty or blank; set ${name} to the key`,
      { code: "llm_auth_failed", field: "llm_api_key_env" },
    );
  }
  return llm;
}

const unknownStore = (settings: GraphSettings) =>
  new ValidationError(`unknown store ${pyRepr(settings.store)}; choose one of ${STORES.join(", ")}`, {
    code: "invalid_setting",
    field: "store",
  });

/**
 * Validate every setting without a store or LLM call, so a bad one fails before any command runs. The schema, instructions, and prompts are read (inline JSON, a file, or "-" for stdin) and validated here, prompt placeholders included, so the returned settings carry them parsed and nothing reads them twice.
 *
 * @param settings (GraphSettings): the resolved settings.
 * @return (GraphSettings): the settings with the schema, instructions, and prompts parsed.
 */
export type Reporting = { telemetry?: boolean | null; telemetry_url?: string | null };

/** The telemetry options of a graph built from these settings. @return (Reporting): telemetry and telemetry_url. */
export function reporting(settings: GraphSettings): Reporting {
  const telemetry =
    settings.telemetry == null || settings.telemetry === "" ? null : switchSetting(settings.telemetry, "telemetry");
  return { telemetry, telemetry_url: settings.telemetry_url };
}

/**
 * Copy every namespace of one store, history included, into another store that holds none of those namespaces.
 *
 * Each namespace goes through exportSnapshot and importSnapshot. A failure removes the rows already copied that nothing changed since. Both stores are closed afterwards unless an open SelfGraph still holds them.
 *
 * @param source (GraphStore): the store to copy from.
 * @param target (GraphStore): the store to copy into; a namespace it already holds data in fails before anything is written.
 * @return (Promise<Record<string, unknown>[]>): the namespace, the nodes and edges written, and the entities and relations held, for each namespace copied.
 */
export async function migrate(source: GraphStore, target: GraphStore): Promise<Record<string, unknown>[]> {
  const { copyGraph } = await import("./copyGraph.js");
  return copyGraph(
    source,
    target,
    target.constructor.name,
    "drop each there first, or copy into another store",
    undefined,
    true,
    {},
    false,
  );
}

/**
 * Validate every setting, naming the SELFGRAPH_* variable a bad value came from.
 *
 * @param settings (GraphSettings): the resolved settings.
 * @return (GraphSettings): the settings with the schema, instructions, and prompts parsed.
 */
export function checkSettings(settings: GraphSettings): GraphSettings {
  return namingVariable(settings, () => checkEachSetting(settings));
}

/**
 * Validate the settings that take one of a few values, with code invalid_setting.
 *
 * @param settings (GraphSettings): the resolved settings.
 */
function checkChoices(settings: GraphSettings): void {
  try {
    requireSchemaMode(settings.schema_mode || "warn");
    requireLevel("level", settings.level || "balanced");
    requireLevel("max_tier", settings.max_tier || "max");
    if (settings.contradiction != null) requireContradictionMode(settings.contradiction);
    if (settings.resolver != null) requireResolver(settings.resolver);
    if (settings.extraction != null) requireTier("extraction", settings.extraction);
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
    throw new ValidationError(error.message, {
      code: "invalid_setting",
      ...(error.field ? { field: error.field } : {}),
    });
  }
}

function checkEachSetting(settings: GraphSettings): GraphSettings {
  requireNamespace(settings.namespace ?? DEFAULT_SETTINGS.namespace);
  if (settings.uri != null && !pyStrip(settings.uri)) {
    throw new ValidationError(`uri cannot be empty; omit ${settingHint("uri")} to use the default store`, {
      code: "invalid_setting",
      field: "uri",
    });
  }
  if (settings.namespace_from && !NAMESPACE_SOURCES.includes(settings.namespace_from)) {
    throw new ValidationError(
      `namespace_from must be one of ${NAMESPACE_SOURCES.join(", ")}, got ${pyRepr(settings.namespace_from)}`,
      { code: "invalid_setting", field: "namespace_from" },
    );
  }
  const kind = storeKind(settings);
  if (!STORES.includes(kind)) throw unknownStore(settings);
  requireEnvName(settings.auth_env, "auth_env");
  if (kind === "hydradb-cloud")
    cloudStore(settings.uri || CLOUD_URI, settings.auth_env ? { ...settings, auth: settings.auth_env } : settings);
  else if (!FILE_STORES.includes(kind) && (settings.uri || kind !== "hydradb")) requireStoreUri(kind, settings.uri);
  if (kind === "postgres") requirePostgres(settings.uri!, settings.database);
  if (kind === "hydradb") tenantDatabase(settings.database, settings.tenant, settings.sub_tenant);
  checkChoices(settings);
  llmTimeout(settings.llm_timeout);
  llmConcurrency(settings.llm_concurrency);
  llmMaxTokens(settings.llm_max_tokens);
  llmMaxRetries(settings.llm_max_retries);
  llmRequestsPerMinute(settings.llm_requests_per_minute);
  busyTimeout(settings.sqlite_busy_timeout);
  busyTimeout(settings.kuzu_busy_timeout, "kuzu_busy_timeout");
  const read_only = switchSetting(settings.read_only);
  const pin_namespace = pinnedNamespace(settings);
  const allow_remote_code = switchSetting(settings.allow_remote_code, "allow_remote_code");
  const start_local = startLocalSetting(settings.start_local);
  const tools = toolsSetting(settings.tools);
  const redact = redactSetting(settings.redact ?? null);
  const telemetry = reporting(settings).telemetry ?? null;
  telemetryUrl(telemetryEnabled(telemetry), settings.telemetry_url);
  const tasks = namingVariable(
    settings,
    () => checkLlmTasks(jsonSetting(settings.llm_tasks ?? null, "llm_tasks")),
    "llm_tasks",
  );
  const llm = buildLlm(settings);
  if (llm === null && !Object.keys(tasks).length) {
    const level = (settings.level || "balanced") as Level;
    const cap = (settings.max_tier || "max") as Level;
    if (level === "max" && cap === "max") throw needsLlm("level 'max'");
    const preset = PRESETS[level];
    if (clamp("resolution", settings.resolver || preset.resolution, cap) === "llm") {
      throw needsLlm("resolver 'llm'");
    }
    if (clamp("contradiction", settings.contradiction || preset.contradiction, cap) === "llm") {
      throw needsLlm("contradiction 'llm'");
    }
    if (settings.extraction != null && clamp("extraction", settings.extraction, cap) === "llm") {
      throw needsLlm("extraction 'llm'");
    }
  }
  const schema = namingVariable(
    settings,
    () => asSchema(jsonSetting<Schema | ParsedSchema>(settings.schema, "schema")),
    "schema",
  );
  const instructions = namingVariable(
    settings,
    () => asInput(ExtractionInstructions, jsonSetting(settings.instructions, "instructions"), "instructions"),
    "instructions",
  );
  const prompts = namingVariable(
    settings,
    () => {
      const given = asInput(ExtractionPrompts, jsonSetting(settings.prompts, "prompts"), "prompts");
      checkPrompts(given);
      return given;
    },
    "prompts",
  );
  return {
    ...settings,
    schema,
    instructions,
    prompts,
    read_only,
    pin_namespace,
    allow_remote_code,
    start_local,
    tools,
    llm_tasks: tasks,
    redact,
    telemetry,
  };
}
