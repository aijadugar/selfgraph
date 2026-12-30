import { existsSync, type Stats, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { SelfGraph } from "./client.js";
import {
  internalError,
  maskUri,
  SelfGraphError,
  StoreError,
  selfgraphCommand,
  splitScheme,
  surfaceHint,
} from "./errors.js";
import { entryStates, llmServerPackages, writable } from "./install.js";
import { packageRequire } from "./internal/optional.js";
import { pyRepr } from "./internal/py.js";
import { listNamespaces } from "./ops.js";
import {
  checkSettings,
  DEFAULT_SETTINGS,
  defaultStorePath,
  FILE_STORES,
  type GraphSettings,
  ignoredSettings,
  kuzuFile,
  legacyFile,
  misspeltEnv,
  misspeltEnvText,
  storeKind,
  version,
} from "./runtime.js";
import { databasePath } from "./stores/kuzu.js";
import { canStartNode, listening, nodePort } from "./stores/localHydradb.js";
import { loadSqlite } from "./stores/sqlite.js";

type Check = { name: string; status: string; detail: string; fix: string | null };

const EXTRAS: Record<string, string> = {
  code: "web-tree-sitter",
  falkordb: "falkordb",
  kuzu: "kuzu",
  ladybug: "@ladybugdb/core",
  llm: "ai",
  mcp: "@modelcontextprotocol/sdk",
  postgres: "pg",
};
const INIT = `${selfgraphCommand()} init, with the same flags`;

/**
 * Name the store the settings open and where its data is.
 *
 * @param settings (GraphSettings): the resolved store configuration.
 * @return ([string, string | null]): the store name, and its file, local node folder, or URI as given, or null.
 */
function storePlace(settings: GraphSettings): [string, string | null] {
  const kind = legacyFile(settings) ?? storeKind(settings);
  if (settings.uri !== null) {
    const file = FILE_STORES.includes(kind) && !splitScheme(settings.uri)[0];
    return [kind, file ? databasePath(settings.uri) : settings.uri];
  }
  if (kind === "kuzu") return [kind, kuzuFile()];
  return [kind, FILE_STORES.includes(kind) || kind === "hydradb" ? defaultStorePath(kind) : null];
}

/** One doctor row. @return (Check): name, status (ok, warn, or fail), detail, and fix. */
function check(name: string, status: string, detail: string, fix: string | null = null): Check {
  return { name, status, detail, fix };
}

/**
 * The row for a check that raised, worded as the CLI prints the error.
 *
 * @param name (string): the check.
 * @param exc (unknown): the error.
 * @param settings (GraphSettings): the settings whose URIs are masked in an unexpected error.
 * @param status (string): the row's status.
 * @return (Check): the row, with the error's hint as its fix.
 */
function failed(name: string, exc: unknown, settings: GraphSettings, status = "fail"): Check {
  const coded = exc instanceof SelfGraphError ? exc : internalError(exc, settings.uri, settings.llm_base_url);
  return check(name, status, `${coded.code}: ${surfaceHint(coded.message).trimEnd()}`, coded.hint);
}

/**
 * Say whether this project's local HydraDB node can be used, without starting it.
 *
 * @param settings (GraphSettings): the validated settings.
 * @param folder (string): the node's folder.
 * @return (Promise<Check | null>): the store row, or null when the node runs and can be opened.
 */
async function nodeCheck(settings: GraphSettings, folder: string): Promise<Check | null> {
  const fresh = !existsSync(join(folder, "auth-token"));
  try {
    if (!fresh && (await listening(nodePort(folder), folder))) return null;
  } catch (exc) {
    if (!(exc instanceof StoreError)) throw exc;
    return failed("store", exc, settings);
  }
  const state = `the local HydraDB node in ${folder} is not ${fresh ? "set up yet" : "running"}`;
  if (!settings.start_local) {
    const fix = "pass --start-local, or start the node yourself (docs/backends.md, The local HydraDB node)";
    return check("store", "fail", `${state}, and start_local is off`, fix);
  }
  if (!canStartNode()) {
    const detail = `${state}, and no Docker or graph-node is on PATH to start it`;
    return check("store", "fail", detail, "install Docker, or pass --store sqlite");
  }
  return check("store", "warn", `${state}; the next command starts it`, INIT);
}

/**
 * Open the store read-only and read it once.
 *
 * @param settings (GraphSettings): the validated settings.
 * @param where (string): the store and its place, as shown.
 * @return (Promise<Check>): the store row.
 */
async function openCheck(settings: GraphSettings, where: string): Promise<Check> {
  const { store, uri, auth, auth_env, database, tenant, sub_tenant, namespace, sqlite_busy_timeout } = settings;
  const kept = { store, uri, auth, auth_env, database, tenant, sub_tenant, namespace, sqlite_busy_timeout };
  try {
    const graph = SelfGraph.connect({
      ...DEFAULT_SETTINGS,
      ...kept,
      read_only: true,
      start_local: false,
      telemetry: false,
    });
    try {
      await (storeKind(settings) === "hydradb-cloud" ? listNamespaces(graph.store) : graph.namespaces());
    } finally {
      await graph.close();
    }
  } catch (exc) {
    const code = exc instanceof SelfGraphError ? exc.code : null;
    if (code === "database_not_found" && storeKind(settings) === "falkordb")
      return check("store", "warn", `${where} has no graph yet; the first write creates it`, INIT);
    if (code !== "unsupported_read") return failed("store", exc, settings, code === "store_locked" ? "warn" : "fail");
  }
  return check("store", "ok", `${where} opens and reads`);
}

/**
 * Check that a store whose file does not exist yet can be created here.
 *
 * @param settings (GraphSettings): the validated settings.
 * @param kind (string): the store name.
 * @param where (string): the store and its place, as shown.
 * @return (Check): a warning, or a failure when the package or Node version the store needs is missing.
 */
function absentCheck(settings: GraphSettings, kind: string, where: string): Check {
  const name = EXTRAS[kind];
  if (name && !installed(name)) {
    const detail = `the ${kind} store needs the ${name} package, which is not installed`;
    return check("store", "fail", detail, `npm install ${name}`);
  }
  try {
    if (kind === "sqlite") loadSqlite();
  } catch (exc) {
    return failed("store", exc, settings);
  }
  return check("store", "warn", `${where} does not exist yet; the first write creates it`, INIT);
}

/**
 * Check that the store opens and that its file may be written; nothing is written or started.
 *
 * @param settings (GraphSettings): the validated settings.
 * @return (Promise<Check[]>): the store row, and the writable row where it can be told without a write.
 */
async function storeChecks(settings: GraphSettings): Promise<Check[]> {
  const [kind, place] = storePlace(settings);
  const where = place ? `${kind} at ${maskUri(place)}` : kind;
  const file = place && FILE_STORES.includes(kind) && isAbsolute(place) ? place : null;
  const node = kind === "hydradb" && place && settings.uri === null ? await nodeCheck(settings, place) : null;
  if (node) return [node];
  let found: Stats | undefined;
  try {
    found = file ? statSync(file, { throwIfNoEntry: false }) : undefined;
  } catch {
    const fix = `make ${pyRepr(file)} and its folder readable, or pass another --uri`;
    return [check("store", "fail", `cannot read ${pyRepr(file)}`, fix)];
  }
  const rows =
    file && (!found || (found.isFile() && !found.size))
      ? [absentCheck(settings, kind, where)]
      : [await openCheck(settings, where)];
  if (settings.read_only) {
    const fix = "unset SELFGRAPH_READ_ONLY to write";
    rows.push(check("writable", "warn", "SELFGRAPH_READ_ONLY is on, so every write fails", fix));
  } else if (file) {
    const ok = writable(file, false) && (!found || writable(file, true));
    const fix = ok ? null : `make ${pyRepr(file)} and its folder writable, or pass another --uri`;
    const detail = ok ? "the store file and its folder are writable" : `cannot write ${pyRepr(file)}`;
    rows.push(check("writable", ok ? "ok" : "fail", detail, fix));
  }
  return rows;
}

/**
 * Whether a package is installed where the running selfgraph would load it from.
 *
 * @param name (string): the package name.
 * @return (boolean): true when a node_modules folder on its lookup path holds it.
 */
function installed(name: string): boolean {
  const folders = packageRequire().resolve.paths(name) ?? [];
  return folders.some((folder) => existsSync(join(folder, name, "package.json")));
}

/**
 * List the optional packages installed, warning when the configured LLM lacks its own.
 *
 * @param settings (GraphSettings | null): the validated settings, or null when they are not valid.
 * @return (Check): the row.
 */
function packageCheck(settings: GraphSettings | null): Check {
  const have = Object.keys(EXTRAS).filter((extra) => installed(EXTRAS[extra]!));
  const lack = Object.keys(EXTRAS).filter((extra) => !have.includes(extra));
  const llm = settings?.llm_model || settings?.llm_provider ? llmServerPackages(settings) : [];
  const needed = llm.filter((name) => !installed(name));
  const detail = `installed: ${have.join(", ") || "none"}; not installed: ${lack.join(", ") || "none"}`;
  const fix = needed.length ? `npm install ${needed.join(" ")}` : null;
  return check("extras", fix ? "warn" : "ok", detail, fix);
}

/**
 * Check the install, the settings, the store, and each agent's config, writing nothing.
 *
 * @param given (GraphSettings): the resolved settings, not yet validated.
 * @return (Promise<{ ok: boolean; checks: Check[] }>): ok, false when a check failed, and checks, each with a name, status, detail, and fix.
 */
export async function doctorReport(given: GraphSettings): Promise<{ ok: boolean; checks: Check[] }> {
  const rows = [check("version", "ok", `selfgraph ${version} on Node ${process.versions.node}`)];
  const settings = { ...given, ...Object.fromEntries(ignoredSettings(given).map((key) => [key, null])) };
  for (const [name, meant] of misspeltEnv(settings.llm_api_key_env, process.env, settings.auth_env ?? null))
    rows.push(check("settings", "warn", misspeltEnvText(name, meant), `rename ${name} to ${meant}`));
  let valid: GraphSettings | null = null;
  try {
    valid = checkSettings(settings);
    rows.push(check("settings", "ok", "every setting is valid"));
  } catch (exc) {
    rows.push(failed("settings", exc, settings));
  }
  rows.push(packageCheck(valid));
  if (valid) rows.push(...(await storeChecks(valid)));
  const agents = entryStates(process.cwd(), homedir());
  rows.push(...agents.map((row) => check("agents", ...row)));
  if (!agents.length)
    rows.push(
      check("agents", "ok", `no agent config here starts selfgraph; ${selfgraphCommand()} install AGENT adds it`),
    );
  return { ok: rows.every((row) => row.status !== "fail"), checks: rows };
}
