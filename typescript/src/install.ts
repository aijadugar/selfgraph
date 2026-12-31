import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { isIPv6 } from "node:net";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { devDependencies } from "../package.json";
import { maskUri, redactUris, selfgraphCommand, ValidationError } from "./errors.js";
import { log } from "./internal/log.js";
import { moduleUrl } from "./internal/optional.js";
import { isPlainObject, pyJsonDumps, pyRepr, shellQuote } from "./internal/py.js";
import { type LLMArg, llmConfig, llmPackages } from "./llm/index.js";
import { checkLlmTasks } from "./llm/tasks.js";
import {
  buildLlm,
  DEFAULT_SETTINGS,
  defaultStorePath,
  FILE_STORES,
  type GraphSettings,
  isLoopback,
  legacyFile,
  parseJson,
  SETTING_KEYS,
  settingsFromEnv,
  storeKind,
  switchSetting,
  toolsSetting,
  version,
} from "./runtime.js";
import { canStartNode } from "./stores/localHydradb.js";

const SERVER = "selfgraph";
const SESSION = ".claude/settings.json";
const SESSION_TAG = "# selfgraph session hook";
const MEMORY = "references/memory.md";
const READ_ONLY_MEMORY = "references/memory-read-only.md";
const WRITE_MEMORY = "references/memory-write.md";
const RECORD = ".selfgraph-install.json";
const READINESS = "scripts/readiness.sh";
export const ENTRY_SETTINGS = ["store", "uri", "database", "tenant", "sub_tenant", "namespace", "namespace_from"];
const SESSION_SETTINGS = [...ENTRY_SETTINGS, "start_local", "auth_env"];
const PACKAGE = "@hydradb/selfgraph";
const SECRETS = ["auth", "llm_api_key"];

/**
 * The other way to keep a flag's credential out of a project file: the login and the LLM key can be named by a variable.
 *
 * @param secret (string): the setting that holds the credential.
 * @return (string): the suffix naming --auth-env or --llm-api-key-env, or "" for any other setting.
 */
function keyEnvHint(secret: string): string {
  return SECRETS.includes(secret)
    ? `, or --${secret.replaceAll("_", "-")}-env NAME to write only the name of the variable that holds it`
    : "";
}
export const NO_NODE_LAUNCHER =
  "no Docker or graph-node on PATH, so the MCP server uses the SQLite store; to move to the local HydraDB node " +
  `later, install Docker, then run \`${selfgraphCommand()} migrate --start-local\` and ` +
  `\`${selfgraphCommand()} install --store hydradb\``;
const CONNECTION_ENV = [
  "SELFGRAPH_URI",
  "SELFGRAPH_AUTH",
  "SELFGRAPH_AUTH_ENV",
  "SELFGRAPH_DATABASE",
  "SELFGRAPH_TENANT",
  "SELFGRAPH_SUB_TENANT",
  "SELFGRAPH_START_LOCAL",
];
const TOML_TABLE = "mcp_servers.selfgraph";
const PROJECT_KEYS = ["enabled"];
const WIDENING_ENV = ["SELFGRAPH_TOOLS", "SELFGRAPH_ALLOW_REMOTE_CODE"];
const SAFE_ENV = /^SELFGRAPH_[A-Z0-9_]+$/;
const PROJECT_ENV = new Set(
  [
    "STORE",
    "START_LOCAL",
    "NAMESPACE",
    "NAMESPACE_FROM",
    "LEVEL",
    "MAX_TIER",
    "SCHEMA_MODE",
    "RESOLVER",
    "CONTRADICTION",
    "EXTRACTION",
    "READ_ONLY",
    "LLM_TIMEOUT",
    "LLM_CONCURRENCY",
    "LLM_MAX_TOKENS",
    "LLM_MAX_RETRIES",
    "LLM_REQUESTS_PER_MINUTE",
    "SQLITE_BUSY_TIMEOUT",
    "KUZU_BUSY_TIMEOUT",
    "OUTPUT",
    "MAINTENANCE_EVERY",
    "TELEMETRY",
  ].map((name) => `SELFGRAPH_${name}`),
);
const TRUST = [".selfgraph", "install-trust.json"];
const BARE_KEY = /[A-Za-z0-9_-]+/y;
const HOOKS = ["post-commit", "post-merge", "post-checkout"];
const HOOK_START = "# >>> selfgraph code hook >>>";
const HOOK_END = "# <<< selfgraph code hook <<<";
const HOOK_LOG = "selfgraph-hook.log";
const HOOK_TREE = 'if [ "$(git rev-parse --show-toplevel)" = ';
const HOOK_DONE = ' && echo "exit 0" || echo "exit $?"';
const HOOK_FRESH = `selfgraph_log="$(git rev-parse --git-dir)/${HOOK_LOG}"; rm -f "$selfgraph_log" || :; `;
const SH_SHELLS = new Set(["sh", "bash", "dash", "ash", "ksh", "zsh"]);
const HOOK_EXEC = /^[ \t]*exec[ \t]+(?![0-9]*[<>&])\S/m;
const NOTES_START = "<!-- >>> selfgraph memory >>> -->";
const NOTES_END = "<!-- <<< selfgraph memory <<< -->";
const NOTES_KEEP = "<!-- selfgraph install rewrites this block; keep your own notes outside it -->";
const READ_ONLY_SKILL =
  "**The `selfgraph` MCP server here is read-only.** It serves no write tool, so through it use only the reads in " +
  "this skill and skip `insert.text`, `insert.facts`, `replace_source`, and every other write.\n\n";
const JSON_STRING = /"(?:[^"\\]|\\.)*"/y;
const JSON_WORD = /true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const FENCE = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;
const MDC_HEAD = "---\ndescription: SelfGraph memory\nalwaysApply: true\n---\n\n";

type Scope = "project" | "user";
type Agent = {
  folder: string;
  files: Partial<Record<Scope, string>>;
  key: string | null;
  stdio?: boolean;
  notes?: Partial<Record<Scope, string>>;
  remote?: [key: string, token: string, type: string | null];
  skill?: string;
  homeEnv?: string | undefined;
};
const TOKEN_ENV = "SELFGRAPH_MCP_TOKEN";
const HTTP_URL =
  /^https?:\/\/(?:[A-Za-z0-9._~!$&'()*+,;=:%-]+@)?([A-Za-z0-9][A-Za-z0-9._-]*|\[([0-9A-Fa-f:.]+)\])(?::([0-9]{1,5}))?(?:[/?#][!-~]*)?$/i;
const STDIO_KEYS = ["type", "command", "args", "env", "cwd", "envFile"];
const URL_KEYS = ["url", "httpUrl", "serverUrl"];
const REMOTE_KEYS = [...URL_KEYS, "headers", "bearer_token_env_var"];

const AGENT_SPECS: Record<string, Agent> = {
  claude: {
    folder: ".claude",
    files: { project: ".mcp.json", user: ".claude.json" },
    key: "mcpServers",
    stdio: true,
    notes: { project: "CLAUDE.md", user: ".claude/CLAUDE.md" },
    remote: ["url", `\${${TOKEN_ENV}}`, "http"],
    skill: ".claude/skills/selfgraph/SKILL.md",
    homeEnv: "CLAUDE_CONFIG_DIR",
  },
  cursor: {
    folder: ".cursor",
    files: { project: ".cursor/mcp.json", user: ".cursor/mcp.json" },
    key: "mcpServers",
    stdio: true,
    notes: { project: ".cursor/rules/selfgraph.mdc" },
  },
  vscode: {
    folder: ".vscode",
    files: { project: ".vscode/mcp.json" },
    key: "servers",
    stdio: true,
    notes: { project: ".github/copilot-instructions.md" },
    remote: ["url", `\${env:${TOKEN_ENV}}`, "http"],
  },
  gemini: {
    folder: ".gemini",
    files: { project: ".gemini/settings.json", user: ".gemini/settings.json" },
    key: "mcpServers",
    notes: { project: "GEMINI.md", user: ".gemini/GEMINI.md" },
    remote: ["httpUrl", `\${${TOKEN_ENV}}`, null],
  },
  windsurf: {
    folder: ".codeium/windsurf",
    files: { user: ".codeium/windsurf/mcp_config.json" },
    key: "mcpServers",
    notes: { user: ".codeium/windsurf/memories/global_rules.md" },
    remote: ["serverUrl", `\${env:${TOKEN_ENV}}`, null],
  },
  codex: {
    folder: ".codex",
    files: { project: ".codex/config.toml", user: ".codex/config.toml" },
    key: null,
    notes: { project: "AGENTS.md", user: ".codex/AGENTS.md" },
    skill: ".agents/skills/selfgraph/SKILL.md",
    homeEnv: "CODEX_HOME",
  },
};

export const AGENTS = Object.keys(AGENT_SPECS);
export const HYDRADB_INSTALL_WARNING =
  "HydraDB needs a token. Set SELFGRAPH_AUTH in the environment that starts the MCP server.";
const NPX = "npx";
const MCP_PACKAGE = "@modelcontextprotocol/sdk";
const PLATFORM_PACKAGES = ["darwin", "win32"].includes(process.platform) ? ["koffi"] : [];
export const MISSING_CODE_GRAMMAR =
  "--session-hook runs code index, and the CLI that runs it has no code grammar installed; " +
  "npm install web-tree-sitter and the grammar packages of your languages beside it, then run install again";
export const SERVER_PACKAGES = [
  `${PACKAGE}@${version}`,
  `${MCP_PACKAGE}@${devDependencies[MCP_PACKAGE].replace(/^\^/, "")}`,
  ...PLATFORM_PACKAGES,
];

/**
 * The folder that holds the MCP server's own packages, outside every project.
 *
 * @param home (string): the user's home folder.
 * @return (string): ~/.selfgraph/mcp.
 */
export function serverFolder(home: string): string {
  return join(home, ".selfgraph", "mcp");
}

/**
 * The command an agent runs to start the MCP server: the copy in the server folder, by absolute path.
 *
 * @param home (string): the user's home folder.
 * @param platform (string): the platform to write for; default this one.
 * @return ({ command: string; args: string[] }): the selfgraph bin, whose `env node` line reads the agent's own PATH,
 *   or on Windows, where a bare name is searched in the working folder first, this Node and the CLI script.
 */
export function serverCommand(home: string, platform: string = process.platform): { command: string; args: string[] } {
  const modules = join(serverFolder(home), "node_modules");
  return platform === "win32"
    ? { command: process.execPath, args: [join(modules, PACKAGE, "dist", "cli.js"), "mcp"] }
    : { command: join(modules, ".bin", SERVER), args: ["mcp"] };
}

/**
 * The command a git hook runs: this Node and the real path of the running CLI, so nothing in the repository resolves it.
 *
 * @param script (string): the path the CLI runs from.
 * @return (string[]): the absolute Node executable and CLI script.
 */
export function hookCommand(script: string): string[] {
  return [process.execPath, realpathSync(script)];
}

const STORE_PACKAGES: Record<string, string> = {
  kuzu: "kuzu",
  ladybug: "@ladybugdb/core",
  falkordb: "falkordb",
  postgres: "pg",
};

type ServerEntry = { command: string; args: string[]; env?: Record<string, string | null> };
type RemoteEntry = Record<string, unknown> & { command?: undefined };

/**
 * Check that install --url got an HTTPS address, or an HTTP one on this machine, and no --session-hook.
 *
 * @param url (string | null | undefined): the address, or nothing when --url is not given.
 * @param sessionHook (string[] | null | undefined): the command of the session hook, or nothing when not asked for.
 * @return (string | null): the address, or null.
 */
function checkedUrl(url: string | null | undefined, sessionHook?: string[] | null): string | null {
  if (url == null) return null;
  if (url && sessionHook)
    throw new ValidationError("--url connects to a running server, which reads its own settings; drop --session-hook", {
      field: "url",
    });
  const found = HTTP_URL.exec(url);
  const port = Number(found?.[3] ?? 1);
  if (found === null || port < 1 || port > 65535 || (found[2] !== undefined && !isIPv6(found[2])))
    throw new ValidationError(`--url must be an http:// or https:// address, got ${pyRepr(masked(url))}`, {
      field: "url",
    });
  if (/^http:/i.test(url) && !isLoopback(found[1])) {
    throw new ValidationError(
      `--url ${pyRepr(masked(url))} would send the token to another machine in plain text; use an https:// address`,
      { field: "url" },
    );
  }
  return url;
}

/**
 * Merge or remove the selfgraph server in a JSON config, or a TOML one when key is null.
 *
 * @param text (string | null): the file's text, or null when it does not exist.
 * @param key (string | null): the object that holds the servers, or null for a TOML file.
 * @param entry (ServerEntry | RemoteEntry | null): the server entry, or null to remove it.
 * @param shown (string): the file as shown to the user.
 * @param drop (boolean): return null instead of the emptied text when nothing else is left.
 * @param project (boolean | null): a project config, which keeps only enabled and the variables keptEnv allows.
 * @return (string | null): the new text, the old one when nothing changes, or null when nothing else is left.
 */
function mergeEntry(
  text: string | null,
  key: string | null,
  entry: ServerEntry | RemoteEntry | null,
  shown: string,
  drop: boolean,
  project: boolean | null,
): string | null {
  return key === null ? mergeToml(text, entry, shown, drop, project) : merge(text, key, entry, shown, drop, project);
}

/**
 * The address install writes into an agent's entry: the --url one, or for a check without any flag that changes the
 * entry, the one an entry that connects to a running server already holds, so it is compared as it is.
 *
 * @param options (object): the check, sessionHook, remove, tools, and readOnly options of planInstall.
 * @param url (string | null): the --url address, or null when it is not given.
 * @param env (Record<string, string | null> | undefined): the variables the settings flags and --unset change.
 * @param name (string): the agent.
 * @param scope (Scope): project or user.
 * @param roots (Record<Scope, string>): the project and home folders.
 * @return (string | null): the address, or null when the entry starts a server or its file cannot be read.
 */
function plannedAddress(
  options: {
    check?: boolean;
    sessionHook?: string[] | null;
    remove: boolean;
    tools?: string | null;
    readOnly?: boolean;
  },
  url: string | null,
  env: Record<string, string | null> | undefined,
  name: string,
  scope: Scope,
  roots: Record<Scope, string>,
): string | null {
  const changes = options.sessionHook || options.remove || options.tools || options.readOnly || env;
  if (url !== null || !options.check || changes) return url;
  const agent = AGENT_SPECS[name]!;
  const file = agent.files[scope]!;
  try {
    const text = read(agentFile(name, scope, file, roots)[0], file) ?? "";
    return !text.trim() || entryCommand(text, agent.key) !== null ? null : entryUrl(text, agent.key);
  } catch (exc) {
    if (exc instanceof ValidationError) return null;
    throw exc;
  }
}

/**
 * Read the address the selfgraph entry connects to.
 *
 * @param text (string): the config text.
 * @param key (string | null): the object that holds the servers, or null for a TOML file.
 * @return (string | null): the address, or null when the entry has none.
 */
function entryUrl(text: string, key: string | null): string | null {
  return URL_KEYS.map((name) => entryText(text, key, name)).find((value) => value !== null) ?? null;
}

/**
 * The entry install writes: one that starts the server with the settings in its env, or one for a running server.
 *
 * @param agent (Agent): the agent.
 * @param server ({ command: string; args: string[]; remove: boolean }): the command that starts the server, its arguments, and whether install removes the entry instead.
 * @param env (Record<string, string | null> | undefined): each SELFGRAPH_* variable the flags set, null for one --unset drops.
 * @param url (string | null): the address of a running server, or null to start one.
 * @return ([ServerEntry | null, RemoteEntry | null]): the entry that starts the server, or the one for a running server, or neither on remove.
 */
function serverEntries(
  agent: Agent,
  server: { command: string; args: string[]; remove: boolean },
  env: Record<string, string | null> | undefined,
  url: string | null,
): [ServerEntry | null, RemoteEntry | null] {
  if (server.remove) return [null, null];
  if (url !== null) return [null, remoteEntry(agent, url)];
  const both = { ...env };
  const login = ["SELFGRAPH_AUTH", "SELFGRAPH_AUTH_ENV"] as const;
  for (const [key, other] of [login, [login[1], login[0]] as const])
    if (both[key] != null && !(other in both)) both[other] = null;
  const entry: ServerEntry = {
    ...(agent.stdio && { type: "stdio" }),
    command: server.command,
    args: [...server.args],
    ...(env && { env: both }),
  };
  return [entry, null];
}

/**
 * The entry that connects an agent to a running HTTP server, reading the bearer token from the agent's environment.
 *
 * @param agent (Agent): the agent.
 * @param url (string): the server's address.
 * @return (RemoteEntry): the entry, which holds a reference to SELFGRAPH_MCP_TOKEN and never the token itself.
 */
function remoteEntry(agent: Agent, url: string): RemoteEntry {
  if (agent.key === null) return { url, bearer_token_env_var: TOKEN_ENV };
  const [key, token, type] = agent.remote ?? ["url", `\${env:${TOKEN_ENV}}`, null];
  return { ...(type && { type }), [key]: url, headers: { Authorization: `Bearer ${token}` } };
}
export type Change = {
  agent: string;
  path: string;
  shown: string;
  text: string | null;
  changed: boolean;
  files?: Record<string, string>;
  private?: boolean;
  secret?: boolean;
  kept?: string[];
  packages?: string[];
  trust?: [file: string, path: string, digest: string];
  server?: boolean | undefined;
  user?: boolean | undefined;
};

/**
 * Find the first setting that holds a credential.
 *
 * @param settings (Record<string, string>): the settings given as flags.
 * @return (string | undefined): its key, or undefined when none does.
 */
export function secretOf(settings: Record<string, string>): string | undefined {
  for (const [key, value] of Object.entries(settings)) {
    if (SECRETS.includes(key) || masked(value) !== value) return key;
    if (key !== "llm_tasks" || !value.trimStart().startsWith("{")) continue;
    const tasks = parseJson(value, " in --llm-tasks", key) as Record<string, unknown>;
    for (const task of Object.values(tasks)) {
      const model = isPlainObject(task) ? task.model : null;
      if (
        isPlainObject(model) &&
        (model.api_key || (typeof model.base_url === "string" && masked(model.base_url) !== model.base_url))
      )
        return key;
    }
  }
  return undefined;
}

/**
 * Check whether the selfgraph entry in a merged config holds a credential, kept or new.
 *
 * @param text (string): the config text as it will be written.
 * @param key (string | null): the object that holds the servers in a JSON config, or null for TOML.
 * @return (boolean): whether the entry's env or server address holds a credential.
 */
function holdsSecret(text: string, key: string | null): boolean {
  const settings = Object.fromEntries([
    ...URL_KEYS.map((name) => [name, entryText(text, key, name)] as const).filter(([, value]) => value !== null),
    ...Object.entries(entryEnv(text, key)).map(([name, value]) => [
      name.startsWith("SELFGRAPH_") ? name.slice(10).toLowerCase() : name,
      value,
    ]),
  ]);
  try {
    return secretOf(settings) !== undefined;
  } catch (exc) {
    if (exc instanceof ValidationError) return true;
    throw exc;
  }
}

/**
 * Hide the userinfo of a URI and each query or fragment parameter value whose name looks like a credential.
 *
 * @param value (string): a setting value, such as a URL that ends in ?api_key=sk-1.
 * @return (string): the value with each credential replaced by ***, so that URL ends in ?api_key=***.
 */
function masked(value: string): string {
  const uri = maskUri(value);
  const start = uri.search(/[?#]/);
  if (start < 0) return uri;
  const scan = (text: string): string => text.replace(/([?#&;])([^?#&;=]*)=([^#&;]*)/g, param);
  const param = (whole: string, separator: string, raw: string, secret: string): string => {
    const name = raw
      .replaceAll("+", " ")
      .replace(/%([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");
    if (!secret) return whole;
    const named = name === "sig" || /key|token|secret|passw|pwd|auth|credential|signature/.test(name);
    return `${separator}${raw}=${named ? "***" : scan(secret)}`;
  };
  return uri.slice(0, start) + scan(uri.slice(start));
}

/** Read the packaged skill directory. @return (Record<string, string>): relative paths and text. */
function skillFiles(): Record<string, string> {
  const collect = (root: string, prefix = ""): Record<string, string> =>
    Object.fromEntries(
      readdirSync(root, { withFileTypes: true })
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .flatMap((entry) => {
          const path = join(root, entry.name);
          return entry.isDirectory()
            ? Object.entries(collect(path, `${prefix}${entry.name}/`))
            : [[`${prefix}${entry.name}`, readFileSync(path, "utf8")]];
        }),
    );
  const root = dirname(dirname(fileURLToPath(moduleUrl(import.meta.url))));
  for (const path of [join(root, "skill"), join(root, "..", "skill")]) {
    try {
      readFileSync(join(path, "SKILL.md"));
      return collect(path);
    } catch {}
  }
  throw new ValidationError("skill directory is missing from this install; reinstall selfgraph");
}

/**
 * The TypeScript skill files install writes, with the memory reference and store settings that match the server.
 *
 * @param memory (string): the reference whose tools and arguments the server serves, written as references/memory.md.
 * @param server (Record<string, string>): the settings the server entry starts with; its store, uri, database, and
 *   namespace are exported at the top of scripts/readiness.sh, so it checks the store the server opens.
 * @return (Record<string, string>): relative paths and text.
 */
function installedSkill(memory: string = MEMORY, server: Record<string, string> = {}): Record<string, string> {
  const all = skillFiles();
  const files = Object.fromEntries(
    Object.entries(all).filter(
      ([rel]) =>
        !rel.startsWith("typescript/") &&
        !rel.startsWith("examples/") &&
        ![READ_ONLY_MEMORY, WRITE_MEMORY].includes(rel),
    ),
  );
  const skill = all["typescript/SKILL.md"]!;
  return {
    ...files,
    "SKILL.md": memory === READ_ONLY_MEMORY ? readOnlySkill(skill) : skill,
    [MEMORY]: all[memory]!,
    [READINESS]: readinessScript(all[READINESS]!, server),
  };
}

/**
 * Say right after the front matter of SKILL.md that the server is read-only.
 *
 * @param text (string): the packaged SKILL.md.
 * @return (string): the text with the note before its first heading.
 */
function readOnlySkill(text: string): string {
  const end = text.indexOf("\n---\n") + 5;
  return `${text.slice(0, end)}\n${READ_ONLY_SKILL}${text.slice(end).trimStart()}`;
}

/**
 * Export the server entry's store settings right after the shebang of readiness.sh.
 *
 * @param text (string): the packaged script.
 * @param server (Record<string, string>): the settings the server entry starts with.
 * @return (string): the script; a value with a ${VAR} reference, which only the agent expands, or a credential is
 *   left out.
 */
function readinessScript(text: string, server: Record<string, string>): string {
  const exports = storeVars(server, ENTRY_SETTINGS)
    .map((pair) => `export ${pair}\n`)
    .join("");
  const end = text.indexOf("\n");
  return end < 0 ? `${text}\n${exports}` : `${text.slice(0, end + 1)}${exports}${text.slice(end + 1)}`;
}

/**
 * The server entry's store settings as shell assignments, leaving out a ${VAR} reference or a credential.
 *
 * @param server (Record<string, string>): the settings the server entry starts with.
 * @param keys (string[]): the settings to assign, such as store.
 * @return (string[]): one SELFGRAPH_*=value assignment per setting, the value quoted for sh.
 */
function storeVars(server: Record<string, string>, keys: string[]): string[] {
  return keys
    .filter((key) => server[key] && !server[key].includes("${") && secretOf({ [key]: server[key] }) === undefined)
    .map((key) => `SELFGRAPH_${key.toUpperCase()}=${shellQuote(server[key]!)}`);
}

/**
 * The command a Claude Code SessionStart hook runs to index the project again in the background, never failing, with
 * its output in ~/.selfgraph/session-hook.log.
 *
 * @param cli (string[]): the command that runs the CLI.
 * @param server (Record<string, string>): the settings the server entry starts with, so the index opens the same store.
 * @return (string): the command, ending in the tag that marks it as this install's.
 */
function sessionLine(cli: string[], server: Record<string, string>): string {
  const run = [...storeVars(server, SESSION_SETTINGS), ...[...cli, "code", "index", "."].map(shellQuote)].join(" ");
  const log = "mkdir -p ~/.selfgraph; exec >~/.selfgraph/session-hook.log 2>&1";
  return `(${log}; cd "\${CLAUDE_PROJECT_DIR:-.}" && ${run}) </dev/null >/dev/null 2>&1 & ${SESSION_TAG}`;
}

/**
 * Name the variables the session hook needs from its environment and does not find there now.
 *
 * @param server (Record<string, string>): the settings the server entry starts with.
 * @return (string[]): the variable of each setting the hook cannot hold, a credential or a ${VAR} reference.
 */
function sessionEnv(server: Record<string, string>): string[] {
  const embedded = FILE_STORES.includes((server.store || "hydradb").toLowerCase());
  const login = embedded ? undefined : server.auth_env;
  return [...SESSION_SETTINGS, "auth"]
    .filter((key) => server[key] && !(embedded && key === "auth") && !storeVars(server, [key]).length)
    .map((key) => `SELFGRAPH_${key.toUpperCase()}`)
    .concat(login ? [login] : [])
    .filter((name) => !process.env[name]);
}

/**
 * Set or remove this install's SessionStart hook in a Claude Code settings file, keeping every other setting.
 *
 * @param text (string | null): the file's text, or null when it does not exist.
 * @param line (string | null): the hook's command, or null to remove it.
 * @param shown (string): the file as shown to the user.
 * @param drop (boolean): return null instead of the emptied text when nothing else is left.
 * @return (string | null): the new text, the old one when nothing changes, or null when nothing else is left.
 */
function mergeSession(text: string | null, line: string | null, shown: string, drop: boolean): string | null {
  let data: Record<string, unknown>;
  let hooks: Record<string, unknown>;
  let groups: unknown[];
  try {
    data = jsonObject(text, shown);
    const found = Object.hasOwn(data, "hooks") ? data.hooks : {};
    if (!isPlainObject(found)) throw new ValidationError(`cannot update ${pyRepr(shown)}: hooks is not an object`);
    const listed = Object.hasOwn(found, "SessionStart") ? found.SessionStart : [];
    if (!Array.isArray(listed))
      throw new ValidationError(`cannot update ${pyRepr(shown)}: hooks.SessionStart is not a list`);
    [hooks, groups] = [found, listed];
  } catch (error) {
    if (line === null && error instanceof ValidationError) return text;
    throw error;
  }
  let placed = line === null;
  const kept: unknown[] = [];
  for (const group of groups) {
    const inner = isPlainObject(group) ? group.hooks : undefined;
    if (!isPlainObject(group) || !Array.isArray(inner)) {
      kept.push(group);
      continue;
    }
    const rest: unknown[] = [];
    for (const hook of inner) {
      const command = isPlainObject(hook) ? hook.command : undefined;
      if (!isPlainObject(hook) || typeof command !== "string" || !command.endsWith(SESSION_TAG)) rest.push(hook);
      else if (!placed) {
        rest.push({ ...hook, command: line });
        placed = true;
      }
    }
    if (rest.length || !inner.length) kept.push({ ...group, hooks: rest });
  }
  if (!placed) kept.push({ hooks: [{ type: "command", command: line }] });
  if (isDeepStrictEqual(kept, groups)) return text;
  const { SessionStart: _, ...others } = hooks;
  const after = kept.length ? { ...hooks, SessionStart: kept } : others;
  const { hooks: __, ...rest } = data;
  const updated = Object.keys(after).length ? { ...data, hooks: after } : rest;
  if (drop && !Object.keys(updated).length) return null;
  return `${JSON.stringify(updated, null, 2)}\n`;
}

/**
 * Whether a user-level server opens one graph from every project, so indexing one project retires another's code.
 *
 * @param server (Record<string, string>): the settings the server entry starts with.
 * @return (boolean): false when each project has its own store file or local node, or its own namespace.
 */
function sharedGraph(server: Record<string, string>): boolean {
  if (server.namespace_from === "worktree") return false;
  const kind = (server.store || "hydradb").toLowerCase();
  if (server.uri || process.env.SELFGRAPH_URI || !["hydradb", ...FILE_STORES].includes(kind)) return true;
  return kind === "kuzu" && existsSync(join(homedir(), ".selfgraph", "default.kuzu"));
}

/**
 * Plan the Claude Code settings file that holds the SessionStart hook, when --session-hook or --remove asks.
 *
 * @param name (string): the agent.
 * @param roots (Record<Scope, string>): the project and home folders.
 * @param scope (Scope): project or user.
 * @param cli (string[] | null | undefined): the command that runs the CLI, or nothing when --session-hook was not passed.
 * @param server (Record<string, string>): the settings the server entry starts with.
 * @param remove (boolean): take the hook out instead of adding it.
 * @return (Change[]): the change, or none when the agent or the flags leave the file alone.
 */
function sessionChange(
  name: string,
  roots: Record<Scope, string>,
  scope: Scope,
  cli: string[] | null | undefined,
  server: Record<string, string>,
  remove: boolean,
): Change[] {
  if (cli && name !== "claude")
    throw new ValidationError(`${name} has no session start hook; --session-hook works only for claude`, {
      field: "agents",
    });
  if (name !== "claude" || !(cli || remove)) return [];
  if (scope === "user" && !remove && sharedGraph(server))
    throw new ValidationError(
      "--session-hook with --global would index every project into one graph, since the server opens the same " +
        "store everywhere; use a store that keeps one graph per project, such as sqlite without a uri, pass " +
        "--namespace-from worktree, or run install without --global",
      { field: "session_hook" },
    );
  const names = remove ? [] : sessionEnv(server);
  if (names.length)
    throw new ValidationError(
      `the session hook cannot read ${names.join(", ")}, which only the server entry sets, so it would not index ` +
        "the server's graph; set the same in the environment Claude Code starts in, then run install there, or " +
        "leave out --session-hook",
      { field: "session_hook" },
    );
  const [path, shown] = agentFile(name, scope, SESSION, roots);
  const old = read(path, shown);
  const drop = !lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink();
  const text = mergeSession(old, cli && !remove ? sessionLine(cli, server) : null, shown, drop);
  return text !== old || cli ? [{ agent: name, path, shown, text, changed: text !== old, user: scope === "user" }] : [];
}

/**
 * Resolve a relative embedded store path against the folder install ran in, for a config every project shares.
 *
 * @param settings (Record<string, string>): the settings written to the entry.
 * @param cwd (string): the folder install ran in.
 * @param user (boolean): the entry goes in a user-level config; a project's entry keeps a relative path.
 * @return (Record<string, string>): the settings, with a relative SQLite, Kuzu, or Ladybug uri made absolute.
 */
function absoluteUri(settings: Record<string, string>, cwd: string, user: boolean): Record<string, string> {
  const uri = settings.uri;
  const relative =
    user && uri && !isAbsolute(uri) && !uri.startsWith("~") && !uri.startsWith("$") && uri !== ":memory:";
  if (!relative || !FILE_STORES.includes((settings.store ?? "").toLowerCase())) return settings;
  return { ...settings, uri: resolve(cwd, uri) };
}

/**
 * The settings an entry's server starts with: its SELFGRAPH_* env, then the connection flags in its args.
 *
 * @param text (string): the config text.
 * @param key (string | null): the object that holds the servers, or null for a TOML file.
 * @return (Record<string, string>): each store, uri, database, or namespace setting the entry sets.
 */
function entrySettings(text: string, key: string | null): Record<string, string> {
  const env = entryEnv(text, key);
  const found: Record<string, string> = {};
  for (const name of ENTRY_SETTINGS) {
    const value = env[`SELFGRAPH_${name.toUpperCase()}`];
    if (value !== undefined) found[name] = value;
  }
  const after = entryCli(text, key);
  for (const [i, arg] of after.entries()) {
    const at = arg.indexOf("=");
    const name = at < 0 ? arg : arg.slice(0, at);
    const setting = name.startsWith("--") ? name.slice(2).replaceAll("-", "_") : "";
    if (ENTRY_SETTINGS.includes(setting)) found[setting] = at < 0 ? (after[i + 1] ?? "") : arg.slice(at + 1);
  }
  return found;
}

/** Hash a file. @param path (string): the file. @return (string): the sha256 of its bytes, line endings as LF. */
function digest(path: string): string {
  return createHash("sha256").update(readFileSync(path, "utf8").replaceAll("\r\n", "\n")).digest("hex");
}

/**
 * Tell whether a skill file on disk differs from the packaged text, ignoring CRLF line endings.
 *
 * @param path (string): the file.
 * @param text (string): the packaged text.
 * @param shown (string): the file as shown to the user.
 * @return (boolean): true when the file is missing or its text differs.
 */
function differs(path: string, text: string, shown: string): boolean {
  const old = read(path, shown);
  return old === null || old.replaceAll("\r\n", "\n") !== text;
}

/**
 * Read the record of what install wrote into a skill folder.
 *
 * @param folder (string): the skill folder.
 * @param shown (string): the skill as shown to the user.
 * @return (Record<string, unknown> | null): each file's hash, or null when the record is missing or not a JSON object.
 */
function recordedSkill(folder: string, shown: string): Record<string, unknown> | null {
  try {
    const record: unknown = JSON.parse(read(join(folder, RECORD), shown) ?? "null");
    return isPlainObject(record) ? record : null;
  } catch {
    return null;
  }
}

/**
 * List the skill files changed since install last wrote them, which a rerun keeps unless forced.
 *
 * @param folder (string): the skill folder.
 * @param shown (string): the skill as shown to the user.
 * @param files (Record<string, string>): the skill files install would write.
 * @param force (boolean): overwrite edited files.
 * @return (string[]): the files to keep, relative to the folder.
 */
function editedSkill(folder: string, shown: string, files: Record<string, string>, force: boolean): string[] {
  if (force || !existsSync(join(folder, RECORD))) return [];
  const recorded = recordedSkill(folder, shown) ?? {};
  return Object.entries(files)
    .filter(([rel, text]) => {
      const path = join(folder, rel);
      return existsSync(path) && differs(path, text, shown) && recorded[rel] !== digest(path);
    })
    .map(([rel]) => rel);
}

/**
 * The --tools and --read-only flags an entry keeps: those given, else those its args already had.
 *
 * @param after (string[]): the existing entry's selfgraph arguments.
 * @param tools (string | null): the tool profile given, or null to keep the existing one.
 * @param readOnly (boolean): whether --read-only was given; an existing one is kept either way.
 * @return (string[]): the flags to append to the server args.
 */
function profileFlags(after: string[], tools: string | null, readOnly: boolean): string[] {
  const given = tools;
  for (const [i, arg] of after.entries()) {
    const [name, value] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg];
    if (name === "--tools" && given === null && (value !== undefined || i + 1 < after.length))
      tools = value ?? after[i + 1]!;
  }
  const locked = readOnly || after.includes("--read-only");
  return [...(tools ? ["--tools", tools] : []), ...(locked ? ["--read-only"] : [])];
}

/**
 * Drop the --tools and --read-only flags from selfgraph arguments.
 *
 * @param args (string[]): the arguments.
 * @return (string[]): the arguments without them.
 */
function withoutProfile(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--tools") i++;
    else if (args[i] !== "--read-only" && !args[i]!.startsWith("--tools=")) out.push(args[i]!);
  }
  return out;
}

/**
 * Read the existing entry's selfgraph arguments, leaving a config that does not parse for the merge to report.
 *
 * @param text (string | null): the config text, or null when the file does not exist.
 * @param key (string | null): the object that holds the servers, or null for a TOML file.
 * @param shown (string): the file as shown to the user.
 * @return (string[]): the args, or none.
 */
function previousArgs(text: string | null, key: string | null, shown: string): string[] {
  try {
    return entryCli(text ?? "", key, shown);
  } catch (exc) {
    if (exc instanceof ValidationError && exc.field !== "args") return [];
    throw exc;
  }
}

/**
 * Report whether an entry serves read-only: --read-only in its args, or SELFGRAPH_READ_ONLY on in its env.
 *
 * @param text (string): the config text.
 * @param key (string | null): the object that holds the servers, or null for a TOML file.
 * @return (boolean): true when read-only, or when its env value does not parse.
 */
function entryReadOnly(text: string, key: string | null): boolean {
  if (entryCli(text, key).includes("--read-only")) return true;
  try {
    return switchSetting(entryEnv(text, key).SELFGRAPH_READ_ONLY ?? null);
  } catch (exc) {
    if (exc instanceof ValidationError) return true;
    throw exc;
  }
}

/**
 * Pick the memory reference whose tools and arguments an entry's server serves: --tools in its args over its env.
 *
 * @param text (string): the config text.
 * @param key (string | null): the object that holds the servers, or null for a TOML file.
 * @return (string): the read-only reference, the core one, or the one for the write profile and larger.
 */
function entryMemory(text: string, key: string | null): string {
  if (entryReadOnly(text, key)) return READ_ONLY_MEMORY;
  let tools: string | null = entryEnv(text, key).SELFGRAPH_TOOLS ?? null;
  const args = entryCli(text, key);
  for (const [i, arg] of args.entries()) {
    const [name, value] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg];
    if (name === "--tools") tools = value ?? args[i + 1] ?? "";
  }
  try {
    return toolsSetting(tools) === "core" ? MEMORY : WRITE_MEMORY;
  } catch (exc) {
    if (exc instanceof ValidationError) return MEMORY;
    throw exc;
  }
}

/**
 * Whether install keeps a variable of the existing entry's env.
 *
 * @param name (string): the variable name.
 * @param project (boolean | null): false for a user config, which keeps any variable; true for a project config that
 *   install wrote last, which keeps a safe SELFGRAPH_* one; null for any other project config, such as one a cloned
 *   repository holds, which keeps only one in PROJECT_ENV.
 * @return (boolean): true when it is kept.
 */
function keptEnv(name: string, project: boolean | null): boolean {
  if (project === null) return PROJECT_ENV.has(name);
  return !project || (SAFE_ENV.test(name) && !WIDENING_ENV.includes(name));
}

/**
 * Digest a project entry's env for the record of entries install wrote.
 *
 * @param text (string | null): its text, or null when install removes it.
 * @param key (string | null): the object that holds the servers, or null for a TOML file.
 * @return (string | null): the digest, or null when there is no entry.
 */
function envDigest(text: string | null, key: string | null): string | null {
  if (!text?.trim()) return null;
  let env: Record<string, string>;
  try {
    env = entryEnv(text, key);
  } catch (error) {
    if (error instanceof ValidationError) return null;
    throw error;
  }
  const items = Object.entries(env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash("sha256").update(JSON.stringify(items)).digest("hex");
}

/**
 * Choose how much of an existing entry install keeps. A project entry install did not write last may come from a
 * cloned repository, so it keeps fewer variables.
 *
 * @param project (boolean): the entry is in a project config.
 * @param file (string): the record of project entries install wrote.
 * @param path (string): the config file.
 * @param old (string | null): its text.
 * @param key (string | null): the object that holds the servers, or null for a TOML file.
 * @return (boolean | null): false for a user config, true for a project entry install wrote last, else null.
 */
function entryMode(
  project: boolean,
  file: string,
  path: string,
  old: string | null,
  key: string | null,
): boolean | null {
  if (!project) return false;
  const digest = envDigest(old, key);
  return digest !== null && trustRecord(file).get(resolve(path)) === digest ? true : null;
}

/**
 * The record entry for a project entry install writes.
 *
 * @param project (boolean): the entry is in a project config.
 * @param file (string): the record of project entries install wrote.
 * @param path (string): the config file.
 * @param text (string | null): its new text.
 * @param key (string | null): the object that holds the servers, or null for a TOML file.
 * @return (Change["trust"]): the record file, the config file's path, and the digest, or undefined for a user config
 *   or no entry.
 */
function entryTrust(
  project: boolean,
  file: string,
  path: string,
  text: string | null,
  key: string | null,
): Change["trust"] {
  const digest = project ? envDigest(text, key) : null;
  return digest === null ? undefined : [file, resolve(path), digest];
}

/**
 * Read the record of project entries install wrote: each config file's path and the digest of its latest env.
 *
 * @param file (string): the record.
 * @return (Map<string, string>): the record, empty when it is missing or not valid.
 */
function trustRecord(file: string): Map<string, string> {
  try {
    const record: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!isPlainObject(record)) return new Map();
    return new Map(Object.entries(record).filter((pair): pair is [string, string] => typeof pair[1] === "string"));
  } catch {
    return new Map();
  }
}

/**
 * The record entries the changes write: every project entry install writes, so each moves to the newest place.
 *
 * @param changes (Change[]): the planned changes.
 * @return ([string | null, Map<string, string>]): the record file, or null when there is none, and each config file's
 *   path with its new digest.
 */
function pendingTrust(changes: Change[]): [string | null, Map<string, string>] {
  const pending = new Map<string, string>();
  let file: string | null = null;
  for (const c of changes)
    if (c.trust) {
      file = c.trust[0];
      pending.set(c.trust[1], c.trust[2]);
    }
  return [file, pending];
}

/**
 * Record the latest digest of each project entry install wrote, newest last, keeping the newest 1000 files.
 *
 * @param file (string): the record.
 * @param pending (Map<string, string>): each config file's path and its new digest.
 */
function rememberTrust(file: string, pending: Map<string, string>): void {
  if (!pending.size) return;
  const record = trustRecord(file);
  for (const [path, digest] of pending) {
    record.delete(path);
    record.set(path, digest);
  }
  mkdirSync(dirname(file), { recursive: true });
  writePrivate(file, `${JSON.stringify(Object.fromEntries([...record].slice(-1000)))}\n`);
}

/**
 * Name the top-level keys and the env variables of the selfgraph entry, other than its command and args.
 *
 * @param text (string): the config text.
 * @param key (string | null): the object that holds the servers, or null for a TOML file.
 * @return ([string[], string[]]): the keys, and the variable names as written.
 */
function entryNames(text: string, key: string | null): [string[], string[]] {
  if (key !== null) {
    const data = parseJson(text, "") as Record<string, unknown>;
    const servers = isPlainObject(data) ? data[key] : null;
    const entry = isPlainObject(servers) && isPlainObject(servers[SERVER]) ? servers[SERVER] : {};
    const env = isPlainObject(entry.env) ? Object.keys(entry.env) : [];
    return [Object.keys(entry).filter((name) => name !== "command" && name !== "args"), env];
  }
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const [headers, quiet] = tomlLayout(lines, "");
  const [kept, env] = keptLines(lines, headers, quiet, { command: "", args: [] }, "");
  const names = (found: string[]) => found.flatMap((line) => tomlKey(line, 0)?.[0][0] ?? []);
  const tables = headers.flatMap(([, parts]) => (isServerTable(parts) && parts.length > 2 ? [parts[2]!] : []));
  return [[...new Set([...names(kept), ...tables])], names(env)];
}

/**
 * Warn about each key, env variable, and option of an existing project entry that install does not carry over.
 *
 * @param old (string): the config text as it was read.
 * @param text (string): the config text install writes.
 * @param key (string | null): the object that holds the servers, or null for a TOML file.
 * @param shown (string): the file as shown to the user.
 * @param project (boolean | null): true when install wrote the entry last, null for any other project entry.
 * @return (string[]): one warning per dropped item, in the order the old entry lists them.
 */
function dropped(old: string, text: string, key: string | null, shown: string, project: boolean | null): string[] {
  const [[oldKeys, oldEnv], [newKeys, newEnv]] = [entryNames(old, key), entryNames(text, key)];
  const option = (arg: string) => arg.split("=", 1)[0]!;
  const given = new Set(entryArgs(text, key).map(option));
  const items = [
    ...oldKeys
      .filter((name) => ![...PROJECT_KEYS, "env", ...newKeys].includes(name))
      .map((name) => `key ${pyRepr(name)}`),
    ...oldEnv
      .filter((name) => !keptEnv(name, project) && !newEnv.includes(name))
      .map((name) => `env variable ${pyRepr(name)}`),
    ...entryArgs(old, key)
      .filter((arg) => arg.startsWith("-") && !given.has(option(arg)))
      .map((arg) => `option ${pyRepr(arg)}`),
  ];
  return [...new Set(items)].map((item) => `install drops ${item} from the selfgraph entry in ${pyRepr(shown)}`);
}

/**
 * Parse a JSON config that must hold an object.
 *
 * @param text (string | null): the file's text, or null when it does not exist.
 * @param shown (string): the file as shown to the user.
 * @return (Record<string, unknown>): the object, empty when the file is missing or blank.
 */
function jsonObject(text: string | null, shown: string): Record<string, unknown> {
  if (!text?.trim()) return {};
  let parsed: unknown;
  try {
    parsed = parseJson(text, "");
  } catch (exc) {
    const reason = /^invalid JSON: (Unexpected token '.'|Unexpected end|.*?(?=(?: in JSON)? at position \d))/su.exec(
      (exc as Error).message,
    )?.[1];
    const lines = text.slice(0, jsonErrorAt(text)).split("\n");
    const where = reason ? ` at line ${lines.length}, column ${[...lines.at(-1)!].length + 1}: ${reason}` : "";
    throw new ValidationError(`cannot update ${pyRepr(shown)}: not valid JSON${where}`);
  }
  if (!isPlainObject(parsed)) throw new ValidationError(`cannot update ${pyRepr(shown)}: not a JSON object`);
  return parsed;
}

/**
 * Merge or remove the selfgraph server in a JSON config, preserving its existing environment.
 *
 * @param text (string | null): the file's text, or null when it does not exist.
 * @param key (string): the object that holds the servers, such as mcpServers.
 * @param entry (Record<string, unknown> | null): the server entry, or null to remove it.
 * @param shown (string): the file as shown to the user.
 * @param drop (boolean): return null instead of the emptied text when nothing else is left.
 * @param project (boolean | null): a project config, which keeps only enabled and the variables keptEnv allows.
 * @return (string | null): the new text, the old one when nothing changes, or null when nothing else is left.
 */
function merge(
  text: string | null,
  key: string,
  entry: Record<string, unknown> | null,
  shown: string,
  drop = true,
  project: boolean | null = false,
): string | null {
  const data = jsonObject(text, shown);
  const servers = data[key] ?? null;
  if (servers !== null && !isPlainObject(servers))
    throw new ValidationError(`cannot update ${pyRepr(shown)}: ${key} is not an object`);
  if (entry === null) {
    if (!servers || !Object.hasOwn(servers, SERVER)) return text;
    delete servers[SERVER];
    if (drop && !Object.keys(servers).length && Object.keys(data).length === 1) return null;
  } else {
    const previous = servers?.[SERVER] ?? {};
    if (!isPlainObject(previous) || (previous.env !== undefined && !isPlainObject(previous.env)))
      throw new ValidationError(`cannot update ${pyRepr(shown)}: selfgraph and its env must be objects`);
    const remote = !("command" in entry);
    const env = Object.fromEntries(
      Object.entries({
        ...Object.fromEntries(
          Object.entries((remote ? {} : (previous.env ?? {})) as Record<string, unknown>).filter(([name]) =>
            keptEnv(name, project),
          ),
        ),
        ...(entry.env as Record<string, unknown> | undefined),
      }).filter(([, value]) => value !== null),
    );
    const other = remote ? STDIO_KEYS : REMOTE_KEYS;
    const kept: Record<string, unknown> = Object.fromEntries(
      Object.entries(previous).filter(([name]) =>
        project !== false ? PROJECT_KEYS.includes(name) : !other.includes(name) || Object.hasOwn(entry!, name),
      ),
    );
    if (project === false && !remote)
      entry = { ...entry, args: keepArgs(kept.command, kept.args, entry as ServerEntry) };
    data[key] = { ...servers, [SERVER]: { ...kept, ...entry, env: Object.keys(env).length ? env : undefined } };
  }
  if (!text || !Object.keys(data).length || !jsonMembers(text, jsonGap(text, 0))[0].size)
    return `${JSON.stringify(data, null, 2)}\n`;
  return jsonSplice(text, key, entry === null ? null : (data[key] as Record<string, unknown>)[SERVER]);
}

/**
 * Find where JSON text stops parsing, since V8 names no position for some errors.
 *
 * @param text (string): text that JSON.parse refuses.
 * @return (number): the index of the first character no JSON text could hold there, or the length when the text is cut off;
 *   in a bad literal or number, where Python points: its start, or just past the part of it that is a value.
 */
function jsonErrorAt(text: string): number {
  const refused = (length: number): boolean => {
    try {
      JSON.parse(text.slice(0, length));
    } catch (exc) {
      const message = (exc as Error).message;
      const at = /at position (\d+)/.exec(message)?.[1];
      return !/end of JSON input|Unterminated string/.test(message) && Number(at) !== length;
    }
    return false;
  };
  let [good, bad] = [0, text.length + 1];
  while (bad - good > 1) {
    const middle = (good + bad) >> 1;
    if (refused(middle)) bad = middle;
    else good = middle;
  }
  const at = bad - 1;
  if (text.slice(0, at).replace(new RegExp(JSON_STRING, "g"), "").includes('"')) return at;
  let start = at;
  while (start && /[-+.\w]/.test(text[start - 1]!)) start--;
  return start === at ? at : start + (stickyAt(JSON_WORD, text, start)?.[0].length ?? 0);
}

/**
 * Skip JSON whitespace.
 *
 * @param text (string): the JSON text.
 * @param at (number): where to start.
 * @return (number): the index of the next other character.
 */
function jsonGap(text: string, at: number): number {
  return at + stickyAt(TOML_GAP, text, at)![0].length;
}

/**
 * Find where a JSON value ends, in JSON text that parses.
 *
 * @param text (string): the JSON text.
 * @param at (number): where the value starts.
 * @return (number): the index just past it.
 */
function jsonEnd(text: string, at: number): number {
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    const c = text[i]!;
    if (!depth && /[\s,\]}]/.test(c)) return i;
    if (c === '"') {
      i += stickyAt(JSON_STRING, text, i)![0].length - 1;
      if (!depth) return i + 1;
    } else if (c === "{" || c === "[") depth++;
    else if ((c === "}" || c === "]") && !--depth) return i + 1;
  }
  return text.length;
}

/**
 * Find the members of the JSON object whose brace is at an index, in JSON text that parses.
 *
 * @param text (string): the JSON text.
 * @param at (number): the index of the object's `{`.
 * @return ([Map<string, [number, number, number]>, number]): each key with where its member starts and where its value
 *   starts and ends, a repeated key at its last place, and the index of the closing `}`.
 */
function jsonMembers(text: string, at: number): [Map<string, [number, number, number]>, number] {
  const found = new Map<string, [number, number, number]>();
  let i = jsonGap(text, at + 1);
  while (text[i] !== "}") {
    const end = i + stickyAt(JSON_STRING, text, i)![0].length;
    const start = jsonGap(text, jsonGap(text, end) + 1);
    const close = jsonEnd(text, start);
    found.set(JSON.parse(text.slice(i, end)), [i, start, close]);
    i = jsonGap(text, close);
    if (text[i] === ",") i = jsonGap(text, i + 1);
  }
  return [found, i];
}

/**
 * Write the selfgraph entry into a JSON object's text, or take every copy of it out, leaving the rest as written.
 *
 * @param text (string): the config text, an object with at least one member.
 * @param key (string): the object that holds the servers.
 * @param entry (unknown): the merged entry, or null to remove it.
 * @return (string): the new text.
 */
function jsonSplice(text: string, key: string, entry: unknown): string {
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const unit = /\n([ \t]+)\S/.exec(text)?.[1] ?? "  ";
  const pad = (at: number) => /^[ \t]*/.exec(text.slice(text.lastIndexOf("\n", at - 1) + 1, at))![0];
  const render = (value: unknown, indent: string, flat: boolean) =>
    flat
      ? JSON.stringify(value, null, 1).replace(/,\n */g, ", ").replace(/\n */g, "")
      : JSON.stringify(value, null, unit).replaceAll("\n", newline + indent);
  const insert = (
    at: number,
    close: number,
    members: Map<string, [number, number, number]>,
    name: string,
    value: unknown,
  ) => {
    const head = `${JSON.stringify(name)}: `;
    if (members.size) {
      const [first, , end] = [...members.values()].reduce((a, b) => (b[2] > a[2] ? b : a));
      if (!text.slice(at, close).includes("\n"))
        return `${text.slice(0, end)}, ${head}${render(value, "", true)}${text.slice(end)}`;
      return `${text.slice(0, end)},${newline}${pad(first)}${head}${render(value, pad(first), false)}${text.slice(end)}`;
    }
    if (!text.includes("\n")) return `${text.slice(0, at + 1)}${head}${render(value, "", true)}${text.slice(close)}`;
    const inner = pad(at) + unit;
    return `${text.slice(0, at + 1)}${newline}${inner}${head}${render(value, inner, false)}${newline}${pad(at)}${text.slice(close)}`;
  };
  const top = jsonGap(text, 0);
  const [members, close] = jsonMembers(text, top);
  const holder = members.get(key);
  if (!holder || text[holder[1]] !== "{") {
    if (holder)
      return `${text.slice(0, holder[1])}${render({ [SERVER]: entry }, pad(holder[0]), false)}${text.slice(holder[2])}`;
    return insert(top, close, members, key, { [SERVER]: entry });
  }
  const start = holder[1];
  const [servers, shut] = jsonMembers(text, start);
  const own = servers.get(SERVER);
  if (entry !== null && own) {
    const flat = !text.slice(start, shut).includes("\n");
    return `${text.slice(0, own[1])}${render(entry, pad(own[0]), flat)}${text.slice(own[2])}`;
  }
  if (entry !== null) return insert(start, shut, servers, SERVER, entry);
  const [first, , end] = own!;
  const others = [...servers].filter(([name]) => name !== SERVER).map(([, m]) => m);
  const later = others.filter((m) => m[0] > first).map((m) => m[0]);
  if (!others.length) return text.slice(0, start + 1) + text.slice(shut);
  const left = later.length
    ? text.slice(0, first) + text.slice(Math.min(...later))
    : text.slice(0, Math.max(...others.map((m) => m[2]))) + text.slice(end);
  return jsonMembers(left, start)[0].has(SERVER) ? jsonSplice(left, key, null) : left;
}

const tomlString = (value: string): string => JSON.stringify(value).replace(/\x7f/g, "\\u007f");

/**
 * Render the selfgraph server as a TOML table, with its env as a subtable.
 *
 * @param entry (ServerEntry): the command, args, and optional env.
 * @param kept (string[]): the existing table's other lines, placed after args.
 * @return (string): the table text, ending in a newline.
 */
function tomlBlock(entry: ServerEntry | RemoteEntry, kept: string[] = []): string {
  const lines =
    entry.command === undefined
      ? [`[${TOML_TABLE}]`, ...Object.entries(entry).map(([key, value]) => `${key} = ${tomlString(String(value))}`)]
      : [
          `[${TOML_TABLE}]`,
          `command = ${tomlString(entry.command)}`,
          `args = [${entry.args.map(tomlString).join(", ")}]`,
        ];
  if (kept.length) lines.push(kept.join("").replace(/\n+$/, ""));
  const env = Object.entries(entry.env ?? {}).filter((pair): pair is [string, string] => pair[1] !== null);
  if (env.length) {
    lines.push("", `[${TOML_TABLE}.env]`);
    for (const [name, value] of env) lines.push(`${name} = ${tomlString(value)}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Read a dotted TOML key starting at a position.
 *
 * @param line (string): the line.
 * @param start (number): where the key starts.
 * @return ([string[], number] | null): the key parts and the position after them, or null when there is no key.
 */
function tomlKey(line: string, start: number): [string[], number] | null {
  const parts: string[] = [];
  let i = start;
  const blank = () => {
    while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
  };
  for (;;) {
    blank();
    const quote = line[i];
    if (quote === '"' || quote === "'") {
      let end = i + 1;
      while (end < line.length && line[end] !== quote) end += quote === '"' && line[end] === "\\" ? 2 : 1;
      if (end >= line.length) return null;
      parts.push(line.slice(i + 1, end));
      i = end + 1;
    } else {
      BARE_KEY.lastIndex = i;
      const bare = BARE_KEY.exec(line);
      if (!bare) return null;
      parts.push(bare[0]);
      i += bare[0].length;
    }
    blank();
    if (i >= line.length || line[i] !== ".") return [parts, i];
    i++;
  }
}

type ScanState = { string: string | null; depth: number };

/**
 * Track strings, arrays, and inline tables through a value, so a header inside one is not read as a table.
 *
 * @param line (string): the line.
 * @param start (number): where the value text starts.
 * @param state (ScanState): the open multi-line string delimiter and the bracket depth, updated in place.
 * @return (boolean): false when a bracket closes that never opened, or a one-line string does not end.
 */
function scanValue(line: string, start: number, state: ScanState): boolean {
  let i = start;
  while (i < line.length) {
    if (state.string) {
      const delim = state.string;
      while (i < line.length && !line.startsWith(delim, i)) i += delim === '"""' && line[i] === "\\" ? 2 : 1;
      if (i >= line.length) return true;
      i += 3;
      while (i < line.length && line[i] === delim[0]) i++;
      state.string = null;
      continue;
    }
    const char = line[i]!;
    if (char === "#") return true;
    if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
      state.string = line.slice(i, i + 3);
      i += 3;
    } else if (char === '"' || char === "'") {
      let end = i + 1;
      while (end < line.length && line[end] !== char && line[end] !== "\n")
        end += char === '"' && line[end] === "\\" ? 2 : 1;
      if (end >= line.length || line[end] !== char) return false;
      i = end + 1;
    } else {
      if (char === "[" || char === "{") state.depth++;
      else if (char === "]" || char === "}") {
        state.depth--;
        if (state.depth < 0) return false;
      }
      i++;
    }
  }
  return true;
}

const isServerTable = (parts: string[]): boolean => parts[0] === "mcp_servers" && parts[1] === SERVER;

/**
 * Check a TOML file's structure and find its table headers.
 *
 * @param lines (string[]): the file's lines, each with its newline.
 * @param shown (string): the file as shown to the user.
 * @return ([Array<[number, string[]]>, boolean[]]): each table header's line and key, and per line whether it is blank or a comment outside any value.
 */
function tomlLayout(lines: string[], shown: string): [Array<[number, string[]]>, boolean[]] {
  const state: ScanState = { string: null, depth: 0 };
  const headers: Array<[number, string[]]> = [];
  const quiet = lines.map(() => false);
  let table: string[] = [];
  let opened = 0;
  const bad = (n: number) => new ValidationError(`cannot update ${pyRepr(shown)}: not valid TOML at line ${n + 1}`);
  const unsupported = () =>
    new ValidationError(
      `cannot update ${pyRepr(shown)}: it sets ${TOML_TABLE} outside a [${TOML_TABLE}] table; move it into one or remove it`,
    );
  for (const [n, line] of lines.entries()) {
    if (state.string || state.depth) {
      if (!scanValue(line, 0, state)) throw bad(n);
      continue;
    }
    const stripped = line.trim();
    if (!stripped || stripped.startsWith("#")) {
      quiet[n] = true;
      continue;
    }
    opened = n;
    const start = line.length - line.trimStart().length;
    if (stripped.startsWith("[")) {
      const array = stripped.startsWith("[[");
      const key = tomlKey(line, start + (array ? 2 : 1));
      if (key === null) throw bad(n);
      const [parts, i] = key;
      const close = array ? "]]" : "]";
      if (!line.startsWith(close, i)) throw bad(n);
      const rest = line.slice(i + close.length).trim();
      if (rest && !rest.startsWith("#")) throw bad(n);
      if (array && isServerTable(parts)) throw unsupported();
      table = parts;
      headers.push([n, parts]);
      continue;
    }
    const key = tomlKey(line, start);
    if (key === null || key[1] >= line.length || line[key[1]] !== "=") throw bad(n);
    const full = [...table, ...key[0]];
    if (!isServerTable(table) && ((full.length === 1 && full[0] === "mcp_servers") || isServerTable(full)))
      throw unsupported();
    const value = line.slice(key[1] + 1).trim();
    if (!value || value.startsWith("#") || !scanValue(line, key[1] + 1, state)) throw bad(n);
  }
  if (state.string || state.depth) throw bad(opened);
  return [headers, quiet];
}

const ENV_DOT = /^[ \t]*(?:env|"env"|'env')[ \t]*\.[ \t]*/;

/**
 * Split an inline env table into one `KEY = value` line per variable.
 *
 * @param text (string): the `env = { ... }` statement.
 * @param at (number): where the value after `=` starts.
 * @param shown (string): the file as shown to the user.
 * @return (string[]): each variable as a line of the env subtable.
 */
function inlineEnv(text: string, at: number, shown: string): string[] {
  const bad = new ValidationError(
    `cannot update ${pyRepr(shown)}: ${TOML_TABLE}.env is not a table; fix or remove it`,
    { code: "invalid_setting", field: "env" },
  );
  let i = at + stickyAt(TOML_GAP, text, at)![0].length;
  if (!text.startsWith("{", i)) throw bad;
  i += 1 + stickyAt(TOML_GAP, text, i + 1)![0].length;
  const out: string[] = [];
  while (!text.startsWith("}", i)) {
    const key = tomlKey(text, i);
    if (key === null || !text.startsWith("=", key[1])) throw bad;
    let end = key[1] + 1;
    let depth = 0;
    while (end < text.length && (depth || !",}".includes(text[end]!))) {
      const item = stickyAt(TOML_ITEM, text, end);
      if (item === null) depth += Number("[{".includes(text[end]!)) - Number("]}".includes(text[end]!));
      end = item ? end + item[0].length : end + 1;
    }
    if (end >= text.length) throw bad;
    out.push(`${text.slice(i, key[1]).trim()} = ${text.slice(key[1] + 1, end).trim()}\n`);
    const next = end + Number(text[end] === ",");
    i = next + stickyAt(TOML_GAP, text, next)![0].length;
  }
  return out;
}

/**
 * Collect what install keeps from the existing selfgraph table and its env, in whichever form the env is written.
 *
 * @param lines (string[]): the file's lines, each with its newline.
 * @param headers (Array<[number, string[]]>): each table header's line and key.
 * @param quiet (boolean[]): per line, whether it is blank or a comment outside any value.
 * @param entry (ServerEntry): the new command, args, and optional env.
 * @param shown (string): the file as shown to the user.
 * @param project (boolean | null): a project config, which keeps only enabled and the variables keptEnv allows.
 * @return ([string[], string[]]): the table's other lines, and the env lines the new env does not replace.
 */
function keptLines(
  lines: string[],
  headers: Array<[number, string[]]>,
  quiet: boolean[],
  entry: ServerEntry | RemoteEntry,
  shown: string,
  project: boolean | null = false,
): [string[], string[]] {
  const kept: string[] = [];
  const env: string[] = [];
  const given = (entry.env ?? {}) as Record<string, unknown>;
  const other = entry.command === undefined ? STDIO_KEYS : [];
  for (const [index, [first, parts]] of headers.entries()) {
    const sub = parts.join(".") === `${TOML_TABLE}.env`;
    if ((!sub && parts.join(".") !== TOML_TABLE) || (sub && other.length)) continue;
    const inside = headers[index + 1]?.[1].slice(0, 2).join(".") === TOML_TABLE;
    let end = headers[index + 1]?.[0] ?? lines.length;
    while (end > first + 1 && (inside ? !lines[end - 1]!.trim() : quiet[end - 1])) end--;
    for (let n = first + 1; n < end; n++) {
      const start = n;
      const key = tomlKey(lines[n]!, lines[n]!.length - lines[n]!.trimStart().length);
      const state = { string: null as string | null, depth: 0 };
      if (key !== null) {
        scanValue(lines[n]!, key[1] + 1, state);
        while ((state.string || state.depth) && n + 1 < end) {
          n++;
          scanValue(lines[n]!, 0, state);
        }
      }
      const text = lines.slice(start, n + 1).join("");
      const names = [...parts.slice(2), ...(key?.[0] ?? [])];
      if (key === null) (sub ? env : kept).push(text);
      else if (other.includes(names[0]!)) continue;
      else if (names[0] !== "env") {
        if (
          !["command", "args", ...REMOTE_KEYS].includes(names[0]!) &&
          (project === false || PROJECT_KEYS.includes(names[0]!))
        )
          kept.push(text);
      } else if (names.length === 1)
        env.push(
          ...inlineEnv(text, key[1] + 1, shown).filter((line) => {
            const name = tomlKey(line, 0)![0][0]!;
            return !Object.hasOwn(given, name) && keptEnv(name, project);
          }),
        );
      else if (!Object.hasOwn(given, names[1]!) && keptEnv(names[1]!, project))
        env.push(sub ? text : text.replace(ENV_DOT, ""));
    }
  }
  for (const group of [kept, env]) {
    while (group.length && !group.at(-1)!.trim()) group.pop();
    if (group.length && !group.at(-1)!.endsWith("\n")) group.push("\n");
  }
  return [kept, env];
}

/**
 * Set or remove the [mcp_servers.selfgraph] table and its subtables, leaving the rest of the file as it is.
 *
 * @param text (string | null): the file's text, or null when it does not exist.
 * @param entry (ServerEntry | null): the command, args, and optional env, or null to remove the table.
 * @param shown (string): the file as shown to the user.
 * @param drop (boolean): return null instead of the emptied text when nothing else is left.
 * @param project (boolean | null): a project config, which keeps only enabled and the variables keptEnv allows.
 * @return (string | null): the new text, the old one when nothing changes, or null when nothing else is left.
 */
export function mergeToml(
  text: string | null,
  entry: ServerEntry | RemoteEntry | null,
  shown: string,
  drop = true,
  project: boolean | null = false,
): string | null {
  const lines = (text ?? "").match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const [headers, quiet] = tomlLayout(lines, shown);
  if (entry?.command !== undefined && project === false && headers.some(([, parts]) => parts.join(".") === TOML_TABLE))
    entry = { ...entry, args: keepArgs(entryCommand(text ?? "", null), entryArgs(text ?? "", null, shown), entry) };
  const blocks: Array<[number, number]> = [];
  for (const [index, [first, parts]] of headers.entries()) {
    if (!isServerTable(parts)) continue;
    let n = first;
    let end = index + 1 < headers.length ? headers[index + 1]![0] : lines.length;
    while (end > n + 1 && quiet[end - 1]) end--;
    const previous = blocks.at(-1);
    if (previous && quiet.slice(previous[1], n).every(Boolean)) {
      n = previous[0];
      blocks.pop();
    }
    blocks.push([n, end]);
  }
  const [kept, preserved] = entry === null ? [[], []] : keptLines(lines, headers, quiet, entry, shown, project);
  let block = entry === null ? null : tomlBlock(entry, kept);
  if (preserved.length && block !== null) {
    const header = `[${TOML_TABLE}.env]\n`;
    block = block.includes(header)
      ? block.replace(header, header + preserved.join(""))
      : `${block}\n${header}${preserved.join("")}`;
  }
  if (!blocks.length) {
    if (block === null) return text;
    let head = text ?? "";
    if (head && !head.endsWith("\n")) head += "\n";
    if (head && !head.endsWith("\n\n")) head += "\n";
    return head + block;
  }
  const keep = lines.map(() => true);
  for (const [start, end] of blocks) keep.fill(false, start, end);
  const [lastStart, lastEnd] = blocks.at(-1)!;
  if (block === null && quiet.slice(lastEnd).every(Boolean)) {
    for (let n = lastStart; n > 0 && !lines[n - 1]!.trim(); n--) keep[n - 1] = false;
  }
  const out: string[] = [];
  for (const [n, line] of lines.entries()) {
    if (n === blocks[0]![0] && block !== null) out.push(block);
    if (keep[n]) out.push(line);
  }
  const merged = out.join("");
  return drop && block === null && !merged.trim() ? null : merged;
}

/**
 * Read a config file as it is on disk, newlines included and a leading byte order mark dropped.
 *
 * @param path (string): the file.
 * @param shown (string): the file as shown to the user.
 * @param config (boolean): read a file that holds only whitespace as empty.
 * @return (string | null): the text, or null when the file does not exist.
 */
function read(path: string, shown: string, config = false): string | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
    return config && !text.trim() ? "" : text;
  } catch (exc) {
    const code = (exc as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    const cause =
      code === "EACCES" || code === "EPERM"
        ? ": permission denied"
        : exc instanceof TypeError
          ? ": not valid UTF-8"
          : "";
    throw new ValidationError(`cannot read ${pyRepr(shown)}${cause}`);
  }
}

/**
 * Locate an agent's file, a user-level one in the folder the agent's config variable names when that is set.
 *
 * @param name (string): the agent.
 * @param scope (Scope): project or user.
 * @param rel (string): the file relative to the scope's folder, such as .codex/config.toml.
 * @param roots (Record<Scope, string>): the project and home folders.
 * @return ([string, string]): the file and how it is shown to the user.
 */
function agentFile(name: string, scope: Scope, rel: string, roots: Record<Scope, string>): [string, string] {
  if (scope === "project") return [join(roots.project, rel), rel];
  const agent = AGENT_SPECS[name]!;
  const base = agent.homeEnv ? process.env[agent.homeEnv] : undefined;
  if (!base || rel.startsWith(".agents/")) return [join(roots.user, rel), `~/${rel}`];
  const path = join(resolve(base), rel === agent.folder ? "" : rel.replace(`${agent.folder}/`, ""));
  return [path, path];
}

/**
 * Check the named agents, or find those whose config folder exists in the scope.
 *
 * @param names (string[]): the agents named on the command line.
 * @param user (boolean): whether --global was passed.
 * @param roots (Record<Scope, string>): the project and user folders.
 * @return (string[]): the agents to install for, in a stable order.
 */
function pickAgents(names: string[], user: boolean, roots: Record<Scope, string>): string[] {
  for (const name of names) {
    if (!Object.hasOwn(AGENT_SPECS, name))
      throw new ValidationError(`unknown agent ${pyRepr(name)}; choose from ${AGENTS.join(", ")}`, { field: "agents" });
  }
  if (names.length) return [...new Set(names)];
  const found = (scope: Scope): string[] =>
    AGENTS.filter((name) => {
      const folder = agentFile(name, scope, AGENT_SPECS[name]!.folder, roots)[0];
      return AGENT_SPECS[name]!.files[scope] && existsSync(folder) && statSync(folder).isDirectory();
    });
  const place = user ? "your home folder" : "this folder or your home folder";
  let agents = found(user ? "user" : "project");
  if (!user && !agents.length) {
    agents = found("user");
    if (agents.length > 1)
      throw new ValidationError(
        `found several agents in your home folder: ${agents.join(", ")}; run: ${selfgraphCommand()} install <agent>`,
        { field: "agents" },
      );
  }
  if (!agents.length)
    throw new ValidationError(`found no agent config folder in ${place}; name one or more of: ${AGENTS.join(", ")}`);
  return agents;
}

/**
 * Refuse to replace a file a link in the project leads to, as a cloned repository can point one at any file. Through a linked folder, install replaces only its own files, with force too: one whose hash is in a record that is outside the project as well, as the repository can write any other record, or one with a text this release ships.
 *
 * @param project (boolean): false for a user install, which may write through links.
 * @param root (string): the project folder.
 * @param folder (string): the skill folder.
 * @param shown (string): its SKILL.md as shown to the user.
 * @param files (Record<string, string>): the skill files to write, with their text.
 * @param force (boolean): whether edited files are overwritten rather than kept.
 * @return (void): nothing.
 */
function refuseLinkedSkill(
  project: boolean,
  root: string,
  folder: string,
  shown: string,
  files: Record<string, string>,
  force: boolean,
): void {
  if (!project) return;
  const outside = (path: string): boolean => {
    if (!existsSync(path)) return false;
    const way = relative(realpathSync.native(root), realpathSync.native(path));
    return way === ".." || way.startsWith(`..${sep}`) || isAbsolute(way);
  };
  const record = recordedSkill(folder, shown) ?? {};
  const proof = outside(join(folder, RECORD)) ? record : {};
  const kept = editedSkill(folder, shown, files, force);
  const shipped = [files, ...[MEMORY, READ_ONLY_MEMORY, WRITE_MEMORY].map((memory) => installedSkill(memory))];
  const other = (rel: string, path: string): boolean => {
    if (!outside(path) || kept.includes(rel)) return false;
    if (rel === RECORD) return !Object.keys(record).some((known) => Object.hasOwn(files, known));
    return proof[rel] !== digest(path) && shipped.every((texts) => differs(path, texts[rel]!, shown));
  };
  for (const rel of [...Object.keys(files), RECORD]) {
    const path = join(folder, rel);
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() || other(rel, path))
      throw new ValidationError(
        `cannot write ${pyRepr(shown.slice(0, -"SKILL.md".length) + rel)}: a symlink leads to another file, which ` +
          "install would overwrite; delete the link and try again",
      );
  }
}

/**
 * Whether install would change a file, or any skill file it does not keep.
 *
 * @param c (Change): the change, whose changed is not worked out yet.
 * @param old (string | null): the file's text, or null when it does not exist.
 * @return (boolean): true when it would.
 */
function wouldChange(c: Omit<Change, "changed">, old: string | null): boolean {
  if (!c.files || !Object.keys(c.files).length) return c.text !== old;
  return Object.entries(c.files).some(
    ([rel, value]) => !c.kept?.includes(rel) && differs(join(dirname(c.path), rel), value, c.shown),
  );
}

/**
 * Put the memory block into an instructions file, or take it out.
 *
 * @param old (string | null): the file's text, or null when it does not exist.
 * @param memory (string | null): the skill file that holds the block's text, or null to remove the block.
 * @param shown (string): the file as shown to the user.
 * @param drop (boolean): return null instead of the emptied text when nothing else is left.
 * @return (string | null): the new text, or null when nothing else would be left.
 */
function mergeNotes(old: string | null, memory: string | null, shown: string, drop: boolean): string | null {
  const block =
    memory === null ? null : `${NOTES_START}\n${NOTES_KEEP}\n${installedSkill(memory)[MEMORY]}${NOTES_END}\n`;
  const head = shown.endsWith(".mdc") ? MDC_HEAD : "";
  return mergeBlock(old, block, [NOTES_START, NOTES_END], head, shown, drop, true, true);
}

/**
 * Build an entry's env from the settings given as flags and the settings to drop, refusing a bad --unset.
 *
 * @param settings (Record<string, string>): the settings given as flags.
 * @param unset (string[]): the settings to drop.
 * @return (Record<string, string | null> | undefined): each SELFGRAPH_* variable, null to drop it, or undefined.
 */
function settingsEnv(settings: Record<string, string>, unset: string[]): Record<string, string | null> | undefined {
  for (const key of unset) {
    if (!SETTING_KEYS.includes(key) || key === "tools" || key === "read_only")
      throw new ValidationError(`--unset takes a setting such as namespace, got ${pyRepr(key)}`, { field: "unset" });
    if (Object.hasOwn(settings, key))
      throw new ValidationError(`--unset ${key} and --${key.replaceAll("_", "-")} cannot be used together`, {
        field: "unset",
      });
  }
  const pairs = [...Object.entries(settings), ...unset.map((key) => [key, null] as const)];
  return pairs.length
    ? Object.fromEntries(pairs.map(([key, value]) => [`SELFGRAPH_${key.toUpperCase()}`, value]))
    : undefined;
}

/**
 * Work out every file install would write or remove, reading them all before anything is written.
 *
 * @param names (string[]): the agents named on the command line; none means every detected one.
 * @param options ({ user: boolean; remove: boolean; command: string; args: string[]; settings: Record<string, string>; cwd: string; home: string; force?: boolean; sessionHook?: string[] | null; check?: boolean; unset?: string[] }): the scope, whether to remove, the server command, the settings given as flags (written to the env as SELFGRAPH_*), the project and home folders, whether to overwrite skill files edited since install wrote them, and the command the Claude Code session hook indexes the project with, when asked for, and whether to only compare, which keeps the tool profile, keys, and env of a project entry too and warns of nothing, and the settings to drop from the env.
 * @return (Change[]): one change per file, in output order.
 */
export function planInstall(
  names: string[],
  options: {
    user: boolean;
    remove: boolean;
    command: string;
    args: string[];
    settings: Record<string, string>;
    cwd: string;
    home: string;
    existingOnly?: boolean;
    tools?: string | null;
    readOnly?: boolean;
    force?: boolean;
    sessionHook?: string[] | null;
    check?: boolean;
    url?: string | null;
    unset?: string[] | undefined;
  },
): Change[] {
  const given = absoluteUri(options.settings, options.cwd, options.user);
  const env = settingsEnv(given, options.unset ?? []);
  const url = checkedUrl(options.url, options.sessionHook);
  const secret = secretOf({ ...given, ...(url && { url }) });
  const roots: Record<Scope, string> = { project: options.cwd, user: options.home };
  const changes: Change[] = [];
  const printed = new Set<string>();
  const warnings: string[] = [];
  for (const name of pickAgents(names, options.user, roots)) {
    const agent = AGENT_SPECS[name]!;
    if (options.user && !agent.files.user)
      throw new ValidationError(`${name} has no user-level config; run install ${name} without --global`);
    const scope: Scope = !options.user && agent.files.project ? "project" : "user";
    const project = scope === "project";
    const strict = project && !options.check;
    if (options.existingOnly) {
      const old = read(agentFile(name, scope, agent.files[scope]!, roots)[0], agent.files[scope]!);
      let present: boolean;
      if (agent.key === null)
        present = tomlLayout((old ?? "").match(/[^\n]*\n|[^\n]+$/g) ?? [], agent.files[scope]!)[0].some(([, parts]) =>
          isServerTable(parts),
        );
      else {
        const data = parseJson(old?.trim() ? old : "{}", "");
        if (!isPlainObject(data) || (data[agent.key] !== undefined && !isPlainObject(data[agent.key])))
          throw new ValidationError(`cannot update ${pyRepr(agent.files[scope]!)}: server config must be an object`);
        present = Object.hasOwn((data[agent.key] ?? {}) as Record<string, unknown>, SERVER);
      }
      if (!present) continue;
    }
    if (secret && scope === "project" && !options.remove)
      throw new ValidationError(
        `--${secret.replaceAll("_", "-")} holds a credential and ${agent.files[scope]} may be committed; pass ` +
          `--global to write it to the user config${keyEnvHint(secret)}`,
        { code: "credential_in_project", field: secret },
      );
    const address = plannedAddress(options, url, env, name, scope, roots);
    const [entry, remote] = serverEntries(agent, options, env, address);
    const notes = agent.notes?.[scope];
    let memory = MEMORY;
    let started: Record<string, string> = {};
    for (const rel of [agent.files[scope]!, ...(agent.skill ? [agent.skill] : []), ...(notes ? [notes] : [])]) {
      const [path, shown] = agentFile(name, scope, rel, roots);
      const old = read(path, shown, rel === agent.files[scope]);
      const drop = !lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink();
      let text: string | null;
      let files: Record<string, string> | undefined;
      let kept: string[] = [];
      let packages: string[] | undefined;
      let trust: Change["trust"];
      const trustFile = join(options.home, ...TRUST);
      const mode = entryMode(strict, trustFile, path, old, agent.key);
      if (rel === notes) {
        text = mergeNotes(old, options.remove ? null : memory, shown, drop);
      } else if (rel !== agent.skill) {
        const write = (value: ServerEntry | RemoteEntry | null) => mergeEntry(old, agent.key, value, shown, drop, mode);
        const previous = previousArgs(old, agent.key, shown);
        if (entry)
          entry.args = [
            ...options.args,
            ...profileFlags(strict ? [] : previous, options.tools ?? null, options.readOnly === true),
          ];
        text = write(entry ?? remote);
        if (entry && text !== null)
          text = settledEntry(entry, old, text, agent.key, write, !options.existingOnly, printed);
        if (entry && text !== null && project && old) warnings.push(...dropped(old, text, agent.key, shown, mode));
        trust = entryTrust(project, trustFile, path, text, agent.key);
        if (entry && text !== null) {
          packages = entryPackages(entryEnv(text, agent.key), entryCli(text, agent.key));
          memory = entryMemory(text, agent.key);
          started = { ...envSettings(text, agent.key), ...entrySettings(text, agent.key) };
        }
      } else if (options.remove) {
        text = lstatSync(dirname(path), { throwIfNoEntry: false })?.isSymbolicLink() ? old : null;
        files = {};
      } else {
        files = installedSkill(memory, started);
        refuseLinkedSkill(project, options.cwd, dirname(path), shown, files, options.force === true);
        text = files["SKILL.md"]!;
        kept = editedSkill(dirname(path), shown, files, options.force === true);
      }
      const isPrivate = scope === "user" && rel === agent.files[scope];
      const change = {
        agent: name,
        path,
        shown,
        text,
        files,
        packages,
        private: isPrivate,
        secret: isPrivate && !options.remove && text !== null && holdsSecret(text, agent.key),
        kept,
        trust,
        server: rel === agent.files[scope],
        user: scope === "user",
      };
      if (old !== null || text !== null) changes.push({ ...change, changed: wouldChange(change, old) });
    }
    changes.push(...sessionChange(name, roots, scope, options.sessionHook, started, options.remove));
  }
  if (options.check) return changes;
  process.stderr.write(
    [...warnings.map((warning) => `warning: ${warning}\n`), ...[...printed].map((note) => `note: ${note}\n`)].join(""),
  );
  return changes;
}

/**
 * Say which agents got a server entry in a user config but no memory block, having no user-level rules file.
 *
 * @param changes (Change[]): the planned changes.
 * @return (string[]): one note per such agent.
 */
export function memoryNotes(changes: Change[]): string[] {
  return changes
    .filter((c) => {
      const agent = AGENT_SPECS[c.agent]!;
      if (!c.server || !c.private || agent.notes?.user) return false;
      return Boolean(c.packages || (c.text && entryUrl(c.text, agent.key)));
    })
    .map(
      (c) =>
        `${c.agent} has no user-level rules file, so install wrote no memory block; run install ${c.agent} without ` +
        "--global in a project to add one",
    );
}

/**
 * The SELFGRAPH_* variables in an entry's env, by setting key.
 *
 * @param text (string): the config text.
 * @param key (string | null): the object that holds the servers, or null for a TOML file.
 * @return (Record<string, string>): each setting key, such as uri, and its value.
 */
function envSettings(text: string, key: string | null): Record<string, string> {
  const env = Object.entries(entryEnv(text, key)).filter(([name]) => name.startsWith("SELFGRAPH_"));
  return Object.fromEntries(env.map(([name, value]) => [name.slice(10).toLowerCase(), value]));
}

/**
 * Read the settings and working folder each planned server entry starts with.
 *
 * @param changes (Change[]): the planned changes.
 * @return (Array<[Record<string, string>, string | null]>): the settings and the cwd, or null, of each entry written.
 */
export function installedSettings(changes: Change[]): Array<[Record<string, string>, string | null]> {
  return changes.flatMap((c) => {
    if (!c.packages || c.text === null) return [];
    const key = AGENT_SPECS[c.agent]!.key;
    const servers = key === null ? null : (parseJson(c.text, "") as Record<string, unknown>)[key];
    const entry = isPlainObject(servers) ? servers[SERVER] : null;
    const cwd = isPlainObject(entry) && typeof entry.cwd === "string" && entry.cwd ? entry.cwd : null;
    return [[{ ...envSettings(c.text, key), ...entrySettings(c.text, key) }, cwd]];
  });
}

/** One file of an install check: its agent, the file as shown, its state, and the command that updates it. */
export type FileState = { agent: string; shown: string; state: string; fix: string | null };

/**
 * Say how each file of a check compares with what install would write, and whether the server's packages are there.
 *
 * @param changes (Change[]): the changes planInstall worked out with check.
 * @param home (string): the user's home folder.
 * @return (FileState[]): each file with its state (current, edited, outdated, or missing), and for the last two the install command that previews the update, or that installs the packages.
 */
export function changeStates(changes: Change[], home: string): FileState[] {
  const rows: FileState[] = [];
  let flags: string[] = [];
  const isHook = (c: Change): boolean => !c.server && basename(c.path) === "settings.json";
  const hooked = new Set(changes.filter(isHook).map((c) => c.agent));
  for (const c of changes) {
    const key = AGENT_SPECS[c.agent]!.key;
    const old = read(c.path, c.shown) ?? "";
    let present = old.trim() !== "";
    if (c.server) {
      present &&= entryCommand(old, key) !== null || entryUrl(old, key) !== null;
      const address = c.text && entryCommand(c.text, key) === null ? entryUrl(c.text, key) : null;
      if (address) flags = ["--url", masked(address) === address ? address : "URL"];
      else flags = present ? profileFlags(previousArgs(old, key, c.shown), null, false) : [];
    } else if (!c.files) present = old.includes(isHook(c) ? SESSION_TAG : NOTES_START);
    const sorted = (text: string) => pyJsonDumps(JSON.parse(text), { sortKeys: true });
    const changed = c.changed && !(c.server && key !== null && present && sorted(old) === sorted(c.text!));
    const state = changed ? (present ? "outdated" : "missing") : c.kept?.length ? "edited" : "current";
    const scope = c.user ? ["--global"] : [];
    const hook = hooked.has(c.agent) ? ["--session-hook"] : [];
    const fix = [`${selfgraphCommand()} install`, c.agent, ...scope, ...flags.map(shellQuote), ...hook].join(" ");
    rows.push({ agent: c.agent, shown: c.shown, state, fix: changed ? `${fix} --dry-run` : null });
    const missing = c.packages ? missingPackages(home, c.packages) : [];
    const npm = ["npm", "install", "--prefix", serverFolder(home), ...missing].map(shellQuote).join(" ");
    if (missing.length)
      rows.push({ agent: c.agent, shown: "~/.selfgraph/mcp packages", state: "missing", fix: changed ? null : npm });
  }
  return rows;
}

/**
 * Check each agent config that has a selfgraph entry, the project's and the user's, as rows of selfgraph doctor.
 *
 * @param project (string): the project folder.
 * @param home (string): the user's home folder.
 * @return (Array<[status: string, detail: string, fix: string | null]>): each row's status, its agent with the state of each file, and the fix, the command that previews an update, or null when the files are current.
 */
export function entryStates(project: string, home: string): Array<[string, string, string | null]> {
  const rows: Array<[string, string, string | null]> = [];
  for (const [name, agent] of Object.entries(AGENT_SPECS)) {
    for (const scope of ["project", "user"] as const) {
      const file = agent.files[scope];
      if (file === undefined) continue;
      const [path, shown] = agentFile(name, scope, file, { project, user: home });
      const shared = agent.files.project;
      if (scope === "user" && shared !== undefined && path === join(project, shared)) continue;
      let text: string | null = null;
      try {
        text = read(path, shown);
        const rest = agent.key === null ? mergeToml(text, null, shown) : merge(text, agent.key, null, shown);
        if (!text?.trim() || rest === text) continue;
        const plan = { user: scope === "user", remove: false, ...serverCommand(home), settings: {} };
        const states = changeStates(planInstall([name], { ...plan, cwd: project, home, check: true }), home);
        const fix = states.find((row) => row.fix !== null)?.fix ?? null;
        if (entryCommand(text, agent.key) === null && entryUrl(text, agent.key) === null) {
          if (!entryNames(text, agent.key)[0].some((key) => key.toLowerCase().endsWith("url")))
            rows.push(["fail", `${name}: the selfgraph entry in ${pyRepr(shown)} has no command`, fix]);
          continue;
        }
        const files = states.map((row) => `${row.shown} ${row.state}`).join(", ");
        rows.push([fix ? "warn" : "ok", `${name}: ${files}`, fix]);
      } catch (exc) {
        if (!(exc instanceof ValidationError)) throw exc;
        const status = text === null || text.includes("selfgraph") ? "fail" : "warn";
        rows.push([status, `${name}: ${exc.message}`, `correct ${shown}, then run ${selfgraphCommand()} doctor again`]);
      }
    }
  }
  return rows;
}

/** Diff a planned file. @param change (Change): plan. @return (string[]): redacted unified diff. */
function diff(change: Change): string[] {
  const split = (text: string | null): string[] => (text ? text.replace(/\n$/, "").split("\n") : []);
  const oldText = read(change.path, change.shown) ?? "",
    newText = change.text ?? "";
  const old = split(oldText);
  const next = split(newText);
  let start = 0,
    a = old.length,
    b = next.length;
  while (start < Math.min(a, b) && old[start] === next[start]) start++;
  while (a > start && b > start && old[a - 1] === next[b - 1]) {
    a--;
    b--;
  }
  if (a === b && a === start) {
    if (oldText === newText) return [];
    start = Math.max(0, start - 1);
  }
  const token = /"(?:\\.|[^"\\])*"/g;
  const pair = /("(?:\\.|[^"\\])*")(\s*[:=]\s*)("(?:\\.|[^"\\])*")/g;
  const mask = (line: string): string =>
    line
      .replace(pair, (whole, key: string, separator: string) => {
        try {
          return /(auth|password|token|api_key)$/i.test(JSON.parse(key) as string) ? `${key}${separator}"***"` : whole;
        } catch {
          return whole;
        }
      })
      .replace(token, (whole) => {
        try {
          const value = JSON.parse(whole) as string;
          const hidden = masked(value);
          return hidden === value ? whole : JSON.stringify(hidden);
        } catch {
          return whole;
        }
      })
      .replace(/'([^'\n]*)'/g, (_, inner: string) => `'${masked(inner)}'`)
      .replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/\s]*@/g, "$1***@")
      .replace(
        /((?:auth|password|token|api_key)["']?\s*[:=]\s*)(?!\*\*\*)("(?:\\.|[^"\\])*"|'[^']*'|[^\s,}\]]+)/i,
        '$1"***"',
      );
  const removed = old.slice(start, a).map(mask);
  const spaced = (text: string): string => text.replace(/"\s*:\s*/g, '": ');
  const held = (line: string, lines: string[]): boolean => {
    const part = spaced(line).trim().replace(/,+$/, "");
    return lines.map(spaced).some((other) => {
      let at = other.indexOf(part);
      while (at > 0 && /[\w.-]/.test(other[at - 1]!)) at = other.indexOf(part, at + 1);
      return at >= 0;
    });
  };
  const pieces = (line: string): string[] => line.match(/(?:"(?:\\.|[^"\\])*"|'[^']*'|[^"',{}[\]])+|./g) ?? [];
  const marked = (line: string, shown: string): string => {
    const at = shown.lastIndexOf("***");
    const changed = at >= 0 && held(shown, removed) && !held(line, old.slice(start, a));
    return changed ? `${shown.slice(0, at)}*** (changed)${shown.slice(at + 3)}` : shown;
  };
  const added = (line: string): string => {
    const shown = mask(line);
    const [raw, hidden] = [pieces(line), pieces(shown)];
    const parts = raw.length === hidden.length ? hidden.map((part, i) => marked(raw[i]!, part)) : [marked(line, shown)];
    return `+${parts.join("")}`;
  };

  return [
    `--- a/${change.shown}`,
    `+++ b/${change.shown}`,
    `@@ -${start + Number(a > start)},${a - start} +${start + Number(b > start)},${b - start} @@`,
    ...removed.map((line) => `-${line}`),
    ...(a === old.length && oldText && !oldText.endsWith("\n") ? ["\\ No newline at end of file"] : []),
    ...next.slice(start, b).map(added),
    ...(b === next.length && newText && !newText.endsWith("\n") ? ["\\ No newline at end of file"] : []),
  ];
}

/**
 * Write a user config file with mode 600 for a credential, refusing before any write when others can still read it.
 *
 * @param path (string): the file.
 * @param text (string): its new content.
 * @param secret (string | null): the file as shown when it holds a credential; null keeps an existing file's mode.
 * @return (void): nothing.
 */
function writePrivate(path: string, text: string, secret: string | null = null): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT, 0o600);
  try {
    if (secret && process.platform !== "win32" && (fstatSync(fd).mode & 0o077) !== 0) {
      try {
        fchmodSync(fd, 0o600);
      } catch {}
      if ((fstatSync(fd).mode & 0o044) !== 0)
        throw new ValidationError(
          `cannot write ${pyRepr(secret)}: other users can read it and its mode cannot be set to 600 to keep the ` +
            `credential private; run chmod 600 ${secret} and try again`,
        );
    }
    ftruncateSync(fd);
    writeFileSync(fd, text, "utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * Set an unchanged user config file that holds a credential to mode 600, warning when others can still read it.
 *
 * @param c (Change): the unchanged change.
 * @return (void): nothing.
 */
function closeKept(c: Change): void {
  if (!c.private || !c.secret || process.platform === "win32" || (statSync(c.path).mode & 0o077) === 0) return;
  try {
    chmodSync(c.path, 0o600);
  } catch {}
  if ((statSync(c.path).mode & 0o044) !== 0)
    log(
      `credential_file_readable: ${c.shown} holds a credential and other users can read it; run chmod 600 ${c.shown}`,
    );
}

/**
 * List the real folders, from folder down, that removing these files leaves empty, deepest first.
 *
 * @param folder (string): the folder to check.
 * @param gone (Set<string>): the files about to be removed.
 * @return (string[]): the folders left empty, deepest first.
 */
function leftEmpty(folder: string, gone: Set<string>): string[] {
  if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) return [];
  const found: string[] = [];
  const names = readdirSync(folder).sort();
  let empty = names.length > 0;
  for (const name of names) {
    const path = join(folder, name);
    const below = leftEmpty(path, gone);
    found.push(...below);
    empty &&= gone.has(path) || below.includes(path);
  }
  return empty ? [...found, folder] : found;
}

/**
 * The record of what install wrote, as it reads once the writes are done.
 *
 * @param folder (string): the skill folder.
 * @param files (Record<string, string>): every skill file install writes.
 * @param writes (Array<[string, string]>): the files to write now, with their text.
 * @param kept (string[]): the edited files left as they are.
 * @return (string): the record file's content.
 */
function skillRecord(
  folder: string,
  files: Record<string, string>,
  writes: Array<[string, string]>,
  kept: string[],
): string {
  const written = new Map(writes);
  const record = Object.fromEntries(
    Object.keys(files)
      .filter((rel) => !kept.includes(rel))
      .map((rel) => {
        const text = written.get(rel);
        if (text === undefined) return [rel, digest(join(folder, rel))];
        return [rel, createHash("sha256").update(text.replaceAll("\r\n", "\n")).digest("hex")];
      }),
  );
  return `${JSON.stringify(record, null, 2)}\n`;
}

/**
 * The skill files a change writes now: those not kept that are missing or differ on disk.
 *
 * @param c (Change): the planned change.
 * @return (Array<[string, string]>): the files relative to the skill folder, with their text.
 */
function skillWrites(c: Change): Array<[string, string]> {
  const kept = c.kept ?? [];
  return Object.entries(c.files ?? {}).filter(
    ([rel, text]) => !kept.includes(rel) && differs(join(dirname(c.path), rel), text, c.shown),
  );
}

/**
 * Tell whether this process may write or remove a file, creating its missing folders.
 *
 * @param path (string): the file.
 * @param remove (boolean): the file is removed rather than written.
 * @return (boolean): true when the write or removal would be allowed.
 */
export function writable(path: string, remove: boolean): boolean {
  let target = path;
  if (remove || !existsSync(path)) {
    target = dirname(path);
    while (!existsSync(target) && dirname(target) !== target) target = dirname(target);
  }
  try {
    accessSync(target, target === path ? constants.W_OK : constants.W_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Refuse, before anything is written, when any file the changes write or remove is not writable.
 *
 * @param changes (Change[]): the planned changes.
 * @return (void): nothing.
 */
function checkWritable(changes: Change[]): void {
  for (const c of changes) {
    const base = c.shown.slice(0, -"SKILL.md".length);
    const folder = dirname(c.path);
    let paths: Array<[string, string]>;
    if (c.files === undefined) paths = c.changed ? [[c.path, c.shown]] : [];
    else if (c.text === null) {
      const gone = c.changed ? [...Object.keys(installedSkill()), RECORD] : [];
      paths = gone.filter((rel) => existsSync(join(folder, rel))).map((rel) => [join(folder, rel), base + rel]);
    } else if (!Object.keys(c.files).length) paths = [];
    else {
      const writes = skillWrites(c);
      const record = skillRecord(folder, c.files, writes, c.kept ?? []);
      const stale = !existsSync(join(folder, RECORD)) || readFileSync(join(folder, RECORD), "utf8") !== record;
      paths = [...writes.map(([rel]) => rel), ...(stale ? [RECORD] : [])].map((rel) => [join(folder, rel), base + rel]);
    }
    for (const [path, shown] of paths) {
      if (writable(path, c.text === null)) continue;
      const verb = c.text === null ? "remove" : "write";
      throw new ValidationError(
        `cannot ${verb} ${pyRepr(shown)}: permission denied; make it and its folder writable and try again`,
      );
    }
  }
  const [trustFile, pending] = pendingTrust(changes);
  if (trustFile && pending.size && !writable(trustFile, false))
    throw new ValidationError(
      `cannot write '~/${TRUST.join("/")}': permission denied; make it and its folder writable and try again`,
    );
}

/**
 * Write the changed skill files, and the record of what install wrote when it is missing or stale.
 *
 * @param folder (string): the skill folder.
 * @param files (Record<string, string>): every skill file install writes.
 * @param writes (Array<[string, string]>): the files to write now, with their text.
 * @param kept (string[]): the edited files left as they are.
 * @return (void): nothing.
 */
function writeSkill(folder: string, files: Record<string, string>, writes: Array<[string, string]>, kept: string[]) {
  const text = skillRecord(folder, files, writes, kept);
  for (const [rel, body] of writes) {
    const target = join(folder, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body, "utf8");
    if (rel.startsWith("scripts/")) chmodSync(target, statSync(target).mode | 0o111);
  }
  if (!existsSync(join(folder, RECORD)) || readFileSync(join(folder, RECORD), "utf8") !== text)
    writeFileSync(join(folder, RECORD), text, "utf8");
}

/**
 * Write changed files, or print redacted unified diffs for a dry run.
 *
 * @param changes (Change[]): the planned changes.
 * @param dryRun (boolean): describe the changes without writing anything.
 * @param diffs (boolean): print the diffs of the changed files, by default only for a dry run.
 * @return (string[]): the output lines.
 */
export function applyChanges(changes: Change[], dryRun: boolean, diffs = dryRun): string[] {
  checkWritable(changes);
  const lines: string[] = [];
  for (const c of changes) {
    let verb = !c.changed ? "unchanged" : c.text === null ? "removed" : "wrote";
    if (dryRun && c.changed) verb = `would ${c.text === null ? "remove" : "write"}`;
    const base = c.shown.slice(0, -"SKILL.md".length);
    const kept = c.kept ?? [];
    const writes = skillWrites(c);
    const targets = writes.map(([rel, text]) => ({ ...c, path: join(dirname(c.path), rel), shown: base + rel, text }));
    for (const t of targets.length || kept.length ? targets : [c]) {
      lines.push(`${c.agent}: ${verb} ${t.shown}`);
      if (diffs && c.changed) lines.push(...diff(t));
    }
    const keep = dryRun ? "would keep" : "kept";
    for (const rel of kept)
      lines.push(`${c.agent}: ${keep} ${base}${rel}, edited since install; pass --force to overwrite it`);
    const skillGone = c.changed && c.files !== undefined && c.text === null;
    if (skillGone) {
      const gone = new Set([...Object.keys(installedSkill()), RECORD].map((rel) => join(dirname(c.path), rel)));
      const folders = leftEmpty(dirname(c.path), gone);
      const skills = dirname(dirname(c.path));
      if (
        folders.includes(dirname(c.path)) &&
        !lstatSync(skills).isSymbolicLink() &&
        readdirSync(skills).join("/") === basename(dirname(c.path))
      )
        folders.push(skills);
      if (!dryRun) for (const path of gone) rmSync(path, { force: true });
      for (const folder of folders) {
        try {
          if (!dryRun) rmdirSync(folder);
        } catch {
          break;
        }
        const head = c.shown.startsWith("~/") ? "~/" : "";
        const name = head + folder.slice(c.path.length - c.shown.length + head.length).replaceAll("\\", "/");
        lines.push(`${c.agent}: ${verb} ${name}/`);
      }
    }
    if (dryRun || (c.files !== undefined && c.text === null)) continue;
    if (c.files !== undefined && Object.keys(c.files).length) writeSkill(dirname(c.path), c.files, writes, kept);
    else if (!c.changed) closeKept(c);
    else if (c.text === null) unlinkSync(c.path);
    else {
      mkdirSync(dirname(c.path), { recursive: true });
      if (!c.private) writeFileSync(c.path, c.text, "utf8");
      else writePrivate(c.path, c.text, c.secret ? c.shown : null);
    }
  }
  const [trustFile, pending] = pendingTrust(changes);
  if (!dryRun && trustFile) rememberTrust(trustFile, pending);
  if (dryRun) lines.push("Dry run: nothing was written.");
  else if (changes.some((c) => c.changed)) lines.push("Restart or reload the agent to pick up the change.");
  return lines;
}

export const SHARED_NAMESPACE =
  "the git hooks and the agents' MCP server both use the namespace 'default', so indexed code and saved notes share " +
  "one graph, and code can push a note out of retrieve; to keep them apart, run " +
  `${selfgraphCommand()} --namespace code code hook install`;

/**
 * Whether this working tree's git hook indexes code into the namespace default.
 *
 * @return (boolean): false outside a git working tree and without the hook.
 */
export function hookSharesDefault(): boolean {
  try {
    const [top, , hooks] = gitHooks();
    return hookRuns(top, hooks).some(([, , run]) => run !== null && !/ --namespace (?!default )/.test(run));
  } catch (exc) {
    if (exc instanceof ValidationError) return false;
    throw exc;
  }
}

const SWITCHES = new Set(["start_local"]);

/**
 * Start the hook line of one working tree, so it does nothing when git runs the hook in any other.
 *
 * @param top (string): the working tree root.
 * @return (string): the start of the line.
 */
const hookGuard = (top: string): string => `${HOOK_TREE}${shellQuote(top)} ]; then `;

/**
 * The line a git hook runs to index one working tree again in the background, never failing the git command.
 *
 * It opens a new log before the run starts, so a run that is still going writes on in the file it had and the log at the
 * path is always the newest run's.
 *
 * @param command (string[]): the command that runs the CLI.
 * @param settings (Record<string, string>): the settings given as flags, passed on as the same flags.
 * @param directories (string[]): the roots to index; none means the current folder.
 * @param top (string): the root of the only working tree the line runs in.
 * @param prefix (string): the folder install ran in, relative to the working tree root, or empty for the root.
 * @param commits (boolean): also record the roots' commits with code commits once the index is done.
 * @return (string): the line and its newline.
 */
export function hookLine(
  command: string[],
  settings: Record<string, string>,
  directories: string[],
  top: string,
  prefix: string,
  commits = false,
): string {
  const flags = Object.entries(settings).flatMap(([key, value]) =>
    SWITCHES.has(key)
      ? [`--${value === "0" ? "no-" : ""}${key.replaceAll("_", "-")}`]
      : [`--${key.replaceAll("_", "-")}`, value],
  );
  const roots = directories.length ? directories : ["."];
  const steps = [["code", "index", ...roots], ...(commits ? [["code", "commits", ...roots]] : [])];
  let run = steps.map((step) => [...command, ...flags, ...step].map(shellQuote).join(" ")).join(" && ");
  if (prefix) run = `cd ${shellQuote(prefix)} && ${run}`;
  return `${hookGuard(top)}${HOOK_FRESH}( (${run}${HOOK_DONE}) & ) </dev/null >"$selfgraph_log" 2>&1 || :; fi\n`;
}

/**
 * Put a working tree's line into the selfgraph block of a hook script, or take it out, keeping other trees' lines.
 *
 * @param text (string | null): the hook's text, or null when it does not exist.
 * @param line (string | null): the line, or null to remove it.
 * @param top (string): the root of the working tree the line is for.
 * @param shown (string): the hook as shown to the user.
 * @return (string | null): the new text, or null when nothing but a shebang would be left.
 */
export function mergeHook(text: string | null, line: string | null, top: string, shown: string): string | null {
  const found = findBlock(text ?? "", [HOOK_START, HOOK_END], shown);
  const old = text !== null && found ? text.slice(...found).replaceAll("\r\n", "\n") : "";
  const lines = old
    .slice(0, old.lastIndexOf(`\n${HOOK_END}`))
    .split(`\n${HOOK_TREE}`)
    .slice(1)
    .map((other) => `${HOOK_TREE}${other}\n`);
  const mine = lines.findIndex((other) => other.startsWith(hookGuard(top)));
  lines.splice(mine < 0 ? lines.length : mine, 1, ...(line ? [line] : []));
  const block = lines.length ? `${HOOK_START}\n${lines.join("")}${HOOK_END}\n` : null;
  return mergeBlock(text, block, [HOOK_START, HOOK_END], "#!/bin/sh\n", shown);
}

/**
 * Find the first marked block, each marker on a line of its own, refusing markers that do not pair up.
 *
 * @param text (string): the file's text.
 * @param markers ([string, string]): the start and end marker lines.
 * @param shown (string): the file as shown to the user.
 * @param fenced (boolean): skip markers inside markdown code fences.
 * @param plain (ReadonlySet<number>): lines read as plain text rather than as fence openers.
 * @return ([number, number] | null): the block's start and end offsets, end marker line included, or null.
 */
function findBlock(
  text: string,
  markers: [string, string],
  shown: string,
  fenced = false,
  plain: ReadonlySet<number> = new Set(),
): [number, number] | null {
  let found: [number, number] | null = null;
  let opened: [number, number] | null = null;
  let fence = "";
  let opener = 0;
  let at = 0;
  for (const [i, line] of text.split("\n").entries()) {
    const n = i + 1;
    const bare = line.endsWith("\r") ? line.slice(0, -1) : line;
    const start = at;
    at += line.length + 1;
    const mark = fenced && !plain.has(n) ? FENCE.exec(bare)?.[1] : undefined;
    if (mark && (!fence || (mark[0] === fence[0] && mark.length >= fence.length && bare.trim() === mark))) {
      [fence, opener] = fence ? ["", 0] : [mark, n];
      continue;
    }
    if (fence || !markers.includes(bare)) continue;
    if (bare === markers[0] && opened === null) {
      opened = [n, start];
    } else if (bare === markers[1] && opened !== null) {
      found ??= [opened[1], Math.min(at, text.length)];
      opened = null;
    } else {
      throw unpaired(shown, markers, opened ? opened[0] : n, opened !== null);
    }
  }
  if (fence) return findBlock(text, markers, shown, fenced, new Set([...plain, opener]));
  if (opened !== null) throw unpaired(shown, markers, opened[0], true);
  return found;
}

/**
 * Build the error for a block marker with no partner.
 *
 * @param shown (string): the file as shown to the user.
 * @param markers ([string, string]): the start and end marker lines.
 * @param n (number): the line of the unpaired marker, counting from 1.
 * @param start (boolean): the unpaired marker is the start marker.
 * @return (ValidationError): the error.
 */
function unpaired(shown: string, markers: [string, string], n: number, start: boolean): ValidationError {
  const [have, want] = start ? markers : [markers[1], markers[0]];
  return new ValidationError(
    `cannot update ${pyRepr(shown)}: line ${n} has ${pyRepr(have)} with no matching ${pyRepr(want)}; ` +
      `add the missing marker or delete line ${n}, then run install again`,
  );
}

/**
 * Put a marked block into a file, replacing an earlier one, or take it out.
 *
 * @param text (string | null): the file's text, or null when it does not exist.
 * @param block (string | null): the block, or null to remove it.
 * @param markers ([string, string]): the start and end marker lines.
 * @param head (string): what a new file starts with before the block.
 * @param shown (string): the file as shown to the user.
 * @param drop (boolean): return null instead of the emptied text when nothing else is left.
 * @param fenced (boolean): skip markers inside markdown code fences.
 * @param exact (boolean): end an appended block without a newline when the file had none, so removing it gives the
 *   file back as it was.
 * @return (string | null): the new text, or null when nothing but the head or a shebang would be left.
 */
function mergeBlock(
  text: string | null,
  block: string | null,
  markers: [string, string],
  head: string,
  shown: string,
  drop = true,
  fenced = false,
  exact = false,
): string | null {
  const found = findBlock(text ?? "", markers, shown, fenced);
  const last = exact && text !== null && found !== null && found[1] === text.length && !text.endsWith("\n");
  if (block === null) {
    if (found === null || text === null) return text;
    let rest = text.slice(0, found[0]) + text.slice(found[1]);
    if (last) rest = rest.replace(/\r?\n$/, "");
    const left = rest.trim().replaceAll("\r\n", "\n");
    return drop && (!left || left === head.trim() || (left.startsWith("#!") && !left.includes("\n"))) ? null : rest;
  }
  if (found !== null && text !== null) {
    if (text.slice(found[0], found[1]).includes("\r\n")) block = block.replace(/\r?\n/g, "\r\n");
    return text.slice(0, found[0]) + (last ? block.replace(/[\r\n]+$/, "") : block) + text.slice(found[1]);
  }
  if (text === null || !text.trim()) return head + block;
  return text + (text.endsWith("\n") ? block : `\n${exact ? block.replace(/\n$/, "") : block}`);
}

/**
 * Find the git working tree holding the current folder, its hooks folder, honouring core.hooksPath, and hook log.
 *
 * @return ([string, string, string, string]): the working tree root, the current folder relative to it, the hooks
 *   folder, and the log the hooks write.
 */
function gitHooks(): [string, string, string, string] {
  let out: string;
  try {
    out = execFileSync(
      "git",
      ["rev-parse", "--show-toplevel", "--show-prefix", "--git-path", "hooks", "--git-path", HOOK_LOG],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
  } catch {
    throw new ValidationError("the current folder is not in a git working tree; run code hook install inside one");
  }
  const [top = "", prefix = "", hooks = "", log = ""] = out.split(/\r?\n/);
  return [top, prefix.replace(/\/+$/, ""), hooks, log];
}

/**
 * Read what each git hook runs for one working tree.
 *
 * @param top (string): the working tree root.
 * @param hooks (string): the hooks folder.
 * @return ([string, string, string | null, string][]): each hook's name, path as shown, command, or null without a
 *   line, and what keeps it from being read, or "".
 */
function hookRuns(top: string, hooks: string): [string, string, string | null, string][] {
  return HOOKS.map((name) => {
    const shown = `${hooks}/${name}`;
    let text: string;
    let found: [number, number] | null;
    try {
      text = read(shown, shown) ?? "";
      found = findBlock(text, [HOOK_START, HOOK_END], shown);
    } catch (exc) {
      return [name, shown, null, (exc as Error).message.split("\n")[0]!];
    }
    const guard = hookGuard(top);
    const mine = (found ? text.slice(...found) : "").split("\n").find((line) => line.startsWith(guard));
    const line = mine?.slice(guard.length).replace(HOOK_FRESH, "") ?? "";
    const run = /^(?:\( )?\((.*?)\) (?:& \) )?<\/dev\/null >/.exec(line)?.[1] ?? null;
    return [name, shown, run?.endsWith(HOOK_DONE) ? run.slice(0, -HOOK_DONE.length) : run, ""];
  });
}

/**
 * List the git hooks that index the working tree holding the current folder.
 *
 * @return (string[]): the hooks as shown to the user; none outside a git working tree.
 */
export function hooked(): string[] {
  try {
    const [top, , hooks] = gitHooks();
    return hookRuns(top, hooks).flatMap(([, shown, run]) => (run === null ? [] : [shown]));
  } catch {
    return [];
  }
}

/**
 * Describe what each git hook runs for this working tree and how the last run ended.
 *
 * @return (string[]): one line per hook, then one for the log.
 */
export function hookStatus(): string[] {
  const [top, , hooks, log] = gitHooks();
  const lines = hookRuns(top, hooks).map(
    ([name, shown, run, problem]) =>
      `${name}: ${problem || (run === null ? `not set in ${shown}` : `runs ${run} from ${shown}`)}`,
  );
  let last: string | null;
  try {
    last = new TextDecoder().decode(readFileSync(log)).replace(/\n+$/, "").split("\n").at(-1)!;
  } catch {
    last = null;
  }
  const done = /^exit (\d+)$/.exec(last ?? "");
  const state =
    last === null
      ? "none"
      : done === null
        ? "still running or no exit status"
        : done[1] === "0"
          ? "ok"
          : `failed with exit ${done[1]}`;
  return [...lines, `last run: ${state}, log ${log}`];
}

/**
 * Name the program a hook script's shebang runs, or sh when it has none.
 *
 * @param text (string): the hook's text.
 * @return (string): the program's base name.
 */
function hookShell(text: string): string {
  const first = text.split("\n", 1)[0]!.trim();
  let words = first.startsWith("#!") ? first.slice(2).split(/\s+/).filter(Boolean) : [];
  if (words.length && basename(words[0]!) === "env")
    words = words.slice(1).filter((w) => !w.startsWith("-") && !w.includes("="));
  return words.length ? basename(words[0]!) : "sh";
}

/**
 * Refuse to change a hook that is a symlink, or to add the block to one it cannot run in.
 *
 * @param shown (string): the hook as shown to the user.
 * @param text (string | null): the hook's text, or null when it does not exist.
 */
function checkHook(shown: string, text: string | null): void {
  if (lstatSync(shown, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new ValidationError(
      `${shown} is a symlink and code hook install never writes through one; add the selfgraph ` +
        "lines to the script it points to by hand, or replace the link with a file",
    );
  if (!text?.trim() || findBlock(text, [HOOK_START, HOOK_END], shown)) return;
  const shell = hookShell(text);
  if (!SH_SHELLS.has(shell))
    throw new ValidationError(
      `${shown} runs with ${shell}, not sh, so the selfgraph lines would break it; ` +
        `call ${selfgraphCommand()} code index from it by hand`,
    );
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  if (HOOK_EXEC.test(text) || /^exit\b/.test(lines.at(-1) ?? ""))
    throw new ValidationError(
      `${shown} can stop at exec or exit, so lines added at its end would never run; ` +
        `call ${selfgraphCommand()} code index from it by hand before that line`,
    );
}

/**
 * Work out each git hook code hook install would write or remove, reading them all before anything is written.
 *
 * @param directories (string[]): the roots the hooks index; none means the current folder.
 * @param options ({ remove: boolean; command: string[]; settings: Record<string, string>; commits?: boolean }): whether to take this working tree's line out, the command that runs the CLI, the settings given as flags, and whether to also record the roots' commits after indexing them.
 * @return (Change[]): one change per hook that exists or will.
 */
export function planHooks(
  directories: string[],
  options: { remove: boolean; command: string[]; settings: Record<string, string>; commits?: boolean },
): Change[] {
  const secret = secretOf(options.settings);
  if (secret && !options.remove)
    throw new ValidationError(
      `--${secret.replaceAll("_", "-")} holds a credential and the hook would store it; set ` +
        `SELFGRAPH_${secret.toUpperCase()} in the environment git runs in instead`,
      { field: secret },
    );
  const [top, prefix, hooks] = gitHooks();
  if (!options.remove) {
    for (const directory of directories) {
      if (!existsSync(directory) || !statSync(directory).isDirectory())
        throw new ValidationError(`${pyRepr(directory)} is not a directory`, { field: "directories" });
    }
  }
  const line = options.remove
    ? null
    : hookLine(options.command, options.settings, directories, top, prefix, options.commits === true);
  const changes: Change[] = [];
  for (const name of HOOKS) {
    const shown = `${hooks}/${name}`;
    const old = read(shown, shown);
    const text = mergeHook(old, line, top, shown);
    if (text !== old) checkHook(shown, old);
    if (old !== null || text !== null) changes.push({ agent: name, path: shown, shown, text, changed: text !== old });
  }
  return changes;
}

/**
 * Write, make executable, or remove each changed hook, and describe every hook in one line.
 *
 * @param changes (Change[]): the planned changes.
 * @param remove (boolean): the changes take the selfgraph lines out.
 * @return (string[]): the output lines.
 */
export function applyHooks(changes: Change[], remove = false): string[] {
  const lines: string[] = [];
  for (const c of changes) {
    const verb = !c.changed
      ? "unchanged"
      : c.text === null
        ? "removed"
        : remove
          ? "removed the selfgraph lines from"
          : "wrote";
    lines.push(`${c.agent}: ${verb} ${c.shown}`);
    if (!c.changed) continue;
    if (c.text === null) {
      unlinkSync(c.path);
      continue;
    }
    mkdirSync(dirname(c.path), { recursive: true });
    writeFileSync(c.path, c.text, "utf8");
    chmodSync(c.path, statSync(c.path).mode | 0o111);
  }
  return lines;
}

/** List the packages an LLM needs. @param settings (GraphSettings): config. @return (string[]): package names. */
export function llmServerPackages(settings: GraphSettings): string[] {
  const config = buildLlm(settings);
  if (config === null) throw new ValidationError("an LLM needs a provider and model", { code: "invalid_setting" });
  return llmPackages(config);
}

/**
 * Name the package in a package spec, without its version.
 *
 * @param spec (string): the spec, such as kuzu@0.11.3 or @ai-sdk/openai.
 * @return (string): the package name.
 */
const packageName = (spec: string): string => (spec.indexOf("@", 1) < 0 ? spec : spec.slice(0, spec.indexOf("@", 1)));

/**
 * Find the selfgraph command in npx arguments: the first selfgraph that is not the value of -p or --package.
 *
 * @param args (string[]): the arguments.
 * @return (number): its index, or -1 when there is none.
 */
function commandAt(args: string[]): number {
  return args.findIndex((arg, i) => arg === "selfgraph" && !["-p", "--package"].includes(args[i - 1] ?? ""));
}

/**
 * Pick selfgraph's own arguments out of an entry's args.
 *
 * @param command (unknown): the entry's command.
 * @param args (string[]): the entry's args.
 * @return (string[]): the arguments after the selfgraph command of an npx entry, else every argument.
 */
function cliArgs(command: unknown, args: string[]): string[] {
  return command === NPX ? args.slice(commandAt(args) + 1) : args;
}

/**
 * Choose the args for an entry that replaces an existing one, keeping the selfgraph arguments the existing one had.
 *
 * @param command (unknown): the existing entry's command.
 * @param args (unknown): the existing entry's args.
 * @param entry (ServerEntry): the new entry; its args end with mcp and the tool profile flags to write.
 * @return (string[]): the new args when the existing entry is neither an npx entry that runs selfgraph nor one with the
 *   new command, else what leads the new args up to mcp, the existing selfgraph arguments, and the new profile flags.
 */
function keepArgs(command: unknown, args: unknown, entry: ServerEntry): string[] {
  const next = entry.args;
  const at = next.indexOf("mcp");
  if (at < 0 || !Array.isArray(args) || !args.every((value) => typeof value === "string")) return next;
  const lead = next.slice(0, at);
  let kept: string[];
  if (command === NPX && commandAt(args) >= 0) kept = cliArgs(command, args);
  else if ((command === entry.command || lead.length) && lead.every((value, i) => args[i] === value))
    kept = args.slice(at);
  else return next;
  return [...lead, ...withoutProfile(kept), ...profileFlags(next.slice(at), null, false)];
}

const TOML_ITEM = /"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'[^'\n]*'/y;
const TOML_STRING = new RegExp(`^[ \\t]*=[ \\t]*(${TOML_ITEM.source})`);
const TOML_GAP = /(?:[ \t\r\n]|#[^\n]*)*/y;

/**
 * Match a sticky pattern at a position.
 *
 * @param pattern (RegExp): a sticky pattern.
 * @param text (string): the text.
 * @param at (number): where the match starts.
 * @return (RegExpExecArray | null): the match, or null when there is none.
 */
function stickyAt(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(text);
}

/**
 * Read a TOML array of strings after a key, on one line or across several.
 *
 * @param text (string): the table text.
 * @param at (number): where the `=` after the key starts.
 * @return (string[] | null): the strings, or null when the value is not an array of strings.
 */
function tomlStrings(text: string, at: number): string[] | null {
  const opened = stickyAt(/[ \t]*=[ \t]*\[/y, text, at);
  if (!opened) return null;
  const out: string[] = [];
  let i = at + opened[0].length;
  for (;;) {
    i += stickyAt(TOML_GAP, text, i)![0].length;
    if (text.startsWith("]", i)) return out;
    const item = stickyAt(TOML_ITEM, text, i);
    const value = item ? tomlText(item[0]) : null;
    if (item === null || value === null) return null;
    out.push(value);
    i += item[0].length;
    i += stickyAt(TOML_GAP, text, i)![0].length;
    if (text.startsWith(",", i)) i++;
    else if (!text.startsWith("]", i)) return null;
  }
}

/**
 * Decode a TOML string value: basic, literal, or either multi-line form.
 *
 * @param raw (string): the value with its quotes.
 * @return (string | null): the text, or null when an escape does not decode.
 */
function tomlText(raw: string): string | null {
  const triple = raw.startsWith('"""') || raw.startsWith("'''");
  let inner = triple ? raw.slice(3, -3).replace(/^\r?\n/, "") : raw.slice(1, -1);
  if (raw.startsWith("'")) return inner;
  if (triple)
    inner = inner
      .replace(/\\\r?\n[ \t\r\n]*/g, "")
      .replace(/\r?\n/g, "\\n")
      .replace(/\t/g, "\\t");
  try {
    return JSON.parse(`"${inner}"`) as string;
  } catch {
    return null;
  }
}

/**
 * Read the string values in the selfgraph entry's env from a config file's text.
 *
 * @param text (string): the config text.
 * @param key (string | null): the object that holds the servers, or null for a TOML file.
 * @return (Record<string, string>): each variable name and its value.
 */
export function entryEnv(text: string, key: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (key !== null) {
    const data = parseJson(text, "") as Record<string, unknown>;
    const servers = isPlainObject(data) ? data[key] : null;
    const entry = isPlainObject(servers) ? servers[SERVER] : null;
    const env = isPlainObject(entry) ? entry.env : null;
    for (const [name, value] of Object.entries(isPlainObject(env) ? env : {}))
      if (typeof value === "string") out[name] = value;
    return out;
  }
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const [headers, quiet] = tomlLayout(lines, "");
  let env: string[] = [];
  try {
    env = keptLines(lines, headers, quiet, { command: "", args: [] }, "")[1];
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
  }
  for (const line of env) {
    const name = tomlKey(line, 0);
    const value = name?.[0].length === 1 ? TOML_STRING.exec(line.slice(name[1])) : null;
    const decoded = value ? tomlText(value[1]!) : null;
    if (name && decoded !== null) out[name[0][0]!] = decoded;
  }
  return out;
}

/**
 * Read the selfgraph entry's args from a config file's text.
 *
 * @param text (string): the config text.
 * @param key (string | null): the object that holds the servers, or null for a TOML file.
 * @param shown (string): the file as shown to the user.
 * @return (string[]): the args, or none when they are not a list of strings; TOML args that do not parse throw.
 */
function entryArgs(text: string, key: string | null, shown = ""): string[] {
  let args: unknown = null;
  if (key !== null) {
    const data = parseJson(text, "") as Record<string, unknown>;
    const servers = isPlainObject(data) ? data[key] : null;
    const entry = isPlainObject(servers) ? servers[SERVER] : null;
    args = isPlainObject(entry) ? entry.args : null;
  } else {
    const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    const [headers] = tomlLayout(lines, "");
    for (const [index, [first, parts]] of headers.entries()) {
      if (parts.join(".") !== TOML_TABLE) continue;
      const table = lines.slice(first + 1, headers[index + 1]?.[0] ?? lines.length).join("");
      for (let at = 0; at < table.length; at = table.indexOf("\n", at) + 1 || table.length) {
        const name = tomlKey(table, at);
        if (name?.[0].length !== 1 || name[0][0] !== "args") continue;
        args = tomlStrings(table, name[1]);
        if (args === null)
          throw new ValidationError(
            `cannot update ${pyRepr(shown)}: ${TOML_TABLE} args is not an array of strings; fix or remove it`,
            { code: "invalid_setting", field: "args" },
          );
      }
    }
  }
  return Array.isArray(args) && args.every((value) => typeof value === "string") ? args : [];
}

const entryCommand = (text: string, key: string | null): string | null => entryText(text, key, "command");

/**
 * Read one top-level text of the selfgraph entry from a config file's text, such as its command or url.
 *
 * @param text (string): the config text.
 * @param key (string | null): the object that holds the servers, or null for a TOML file.
 * @param field (string): the entry's key.
 * @return (string | null): the text, or null when the entry has none or it is not a string.
 */
function entryText(text: string, key: string | null, field: string): string | null {
  if (key !== null) {
    const data = parseJson(text, "") as Record<string, unknown>;
    const servers = isPlainObject(data) ? data[key] : null;
    const entry = isPlainObject(servers) ? servers[SERVER] : null;
    const value = isPlainObject(entry) ? entry[field] : null;
    return typeof value === "string" ? value : null;
  }
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const [headers] = tomlLayout(lines, "");
  let found: string | null = null;
  for (const [index, [first, parts]] of headers.entries()) {
    if (parts.join(".") !== TOML_TABLE) continue;
    const table = lines.slice(first + 1, headers[index + 1]?.[0] ?? lines.length).join("");
    for (let at = 0; at < table.length; at = table.indexOf("\n", at) + 1 || table.length) {
      const name = tomlKey(table, at);
      if (name?.[0].length !== 1 || name[0][0] !== field) continue;
      const value = TOML_STRING.exec(table.slice(name[1]));
      found = value ? tomlText(value[1]!) : null;
    }
  }
  return found;
}

/**
 * Read selfgraph's own arguments from the selfgraph entry in a config file's text.
 *
 * @param text (string): the config text.
 * @param key (string | null): the object that holds the servers, or null for a TOML file.
 * @param shown (string): the file as shown to the user.
 * @return (string[]): the arguments after the selfgraph command of an npx entry, else every argument.
 */
function entryCli(text: string, key: string | null, shown = ""): string[] {
  return cliArgs(entryCommand(text, key), entryArgs(text, key, shown));
}

/**
 * Read an entry's env with the --store and --uri flags in its args applied over it.
 *
 * @param env (Record<string, string>): the entry's env.
 * @param args (string[]): selfgraph's own arguments in the entry; --store and --uri override the env.
 * @return (Record<string, string>): the env with SELFGRAPH_STORE and SELFGRAPH_URI taken from the flags when set.
 */
function entryConnection(env: Record<string, string>, args: string[] = []): Record<string, string> {
  const flags: Record<string, string> = {};
  for (const [i, arg] of args.entries()) {
    const [name, value] = arg.includes("=")
      ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]
      : [arg, null];
    if (name === "--store" || name === "--uri")
      flags[`SELFGRAPH_${name.slice(2).toUpperCase()}`] = value ?? args[i + 1] ?? "";
  }
  return { ...env, ...flags };
}

/**
 * Name the store an entry resolves to, from its env and the flags in its args.
 *
 * @param env (Record<string, string>): the entry's env.
 * @param args (string[]): selfgraph's own arguments in the entry; --store and --uri override the env.
 * @return (string): the lowercase store name.
 */
function entryStore(env: Record<string, string>, args: string[] = []): string {
  const merged = entryConnection(env, args);
  const settings = { ...DEFAULT_SETTINGS, store: merged.SELFGRAPH_STORE || null, uri: merged.SELFGRAPH_URI || null };
  return storeKind(settings as GraphSettings);
}

/**
 * Whether the project's local node holds a graph: the migrated or volume marker, or anything in its store folder.
 *
 * @return (boolean): true when the project already uses the node.
 */
function nodeHoldsData(): boolean {
  const node = defaultStorePath("hydradb");
  if (["migrated", "volume"].some((marker) => existsSync(join(node, marker)))) return true;
  try {
    return readdirSync(join(node, "store")).length > 0;
  } catch {
    return false;
  }
}

/**
 * Merge an entry again when its store moved, clearing the old connection env, or when it opens this project's local
 * HydraDB node and leaves start_local unset, adding SELFGRAPH_START_LOCAL=1 unless --unset dropped it. When the entry names no store, the
 * project's local node holds no data and no older graph file holds its graph, and neither graph-node nor docker is on
 * PATH, it adds SELFGRAPH_STORE=sqlite instead.
 *
 * @param entry (ServerEntry): the entry install writes; its env gains the settings added.
 * @param old (string | null): the config as it was read.
 * @param text (string): the config text with the entry merged in.
 * @param key (string | null): the object that holds the servers, or null for a TOML file.
 * @param write ((entry: ServerEntry) => string | null): merges an entry into the config as it was read.
 * @param fresh (boolean): install is adding the entry, not only updating an existing one.
 * @param printed (Set<string>): gains the note install prints when the entry gets the SQLite store.
 * @return (string | null): the config text.
 */
function settledEntry(
  entry: ServerEntry,
  old: string | null,
  text: string,
  key: string | null,
  write: (entry: ServerEntry) => string | null,
  fresh: boolean,
  printed: Set<string>,
): string | null {
  const store = (config: string) => entryStore(entryEnv(config, key), entryCli(config, key));
  const unset = entry.env?.SELFGRAPH_START_LOCAL === null;
  if (old?.trim() && store(text) !== store(old)) {
    entry.env = { ...Object.fromEntries(CONNECTION_ENV.map((name) => [name, null])), ...entry.env };
    const merged = write(entry);
    if (merged === null) return merged;
    text = merged;
  }
  const env = entryConnection(entryEnv(text, key), entryCli(text, key));
  if (!fresh || store(text) !== "hydradb" || env.SELFGRAPH_URI || env.SELFGRAPH_START_LOCAL !== undefined) return text;
  const unused = !nodeHoldsData() && legacyFile(DEFAULT_SETTINGS) === null;
  if (!env.SELFGRAPH_STORE && unused && !canStartNode()) {
    entry.env = { ...entry.env, SELFGRAPH_STORE: "sqlite" };
    printed.add(NO_NODE_LAUNCHER);
  } else if (!unset) entry.env = { ...entry.env, SELFGRAPH_START_LOCAL: "1" };
  return write(entry);
}

/**
 * Name the package the server needs for the store an entry resolves to, from its env and the flags in its args.
 *
 * @param env (Record<string, string>): the entry's env.
 * @param args (string[]): selfgraph's own arguments in the entry; --store and --uri override the env.
 * @return (string | null): the package, such as kuzu, or null when the store needs none.
 */
export function storePackage(env: Record<string, string>, args: string[] = []): string | null {
  const kind = entryStore(env, args);
  return Object.hasOwn(STORE_PACKAGES, kind) ? STORE_PACKAGES[kind]! : null;
}

/**
 * Read the LLM settings an entry's selfgraph arguments set, as SELFGRAPH_* variables.
 *
 * @param args (string[]): selfgraph's own arguments in the entry, such as --llm-provider openai.
 * @return (Record<string, string>): each LLM setting a flag sets, by its variable name.
 */
function llmFlags(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [i, arg] of args.entries()) {
    const at = arg.indexOf("=");
    const name = (at < 0 ? arg : arg.slice(0, at)).replace(/^--/, "").replaceAll("-", "_");
    const value = at < 0 ? args[i + 1] : arg.slice(at + 1);
    if (arg.startsWith("--llm") && SETTING_KEYS.includes(name) && value !== undefined && !value.startsWith("--"))
      out[`SELFGRAPH_${name.toUpperCase()}`] = value;
  }
  return out;
}

/**
 * List the optional packages an entry's server loads: its store's, and those of its LLM and each task model.
 *
 * @param env (Record<string, string>): the entry's env.
 * @param args (string[]): selfgraph's own arguments in the entry; LLM flags override the env.
 * @return (string[]): the package names, all from SelfGraph's own tables, none read from the entry.
 */
function entryPackages(env: Record<string, string>, args: string[]): string[] {
  const store = storePackage(env, args);
  const packages = new Set(store ? [store] : []);
  try {
    const settings = settingsFromEnv({}, { ...env, ...llmFlags(args) });
    const raw = settings.llm_tasks ?? null;
    const tasks = checkLlmTasks(typeof raw === "string" ? parseJson(raw, " in llm_tasks", "llm_tasks") : raw);
    const models = [buildLlm(settings), ...Object.values(tasks).map((task) => llmConfig(task?.model as LLMArg))];
    for (const config of models) if (config) for (const name of llmPackages(config)) packages.add(name);
  } catch (exc) {
    if (!(exc instanceof ValidationError)) throw exc;
  }
  return [...packages];
}

/**
 * Report whether the server folder holds a package at a version the spec accepts.
 *
 * @param folder (string): the server folder.
 * @param spec (string): a package name, or name@version where version is exact or a major version such as 1.
 * @return (boolean): true when it is installed and its version matches.
 */
function hasPackage(folder: string, spec: string): boolean {
  const name = packageName(spec);
  const wanted = spec.slice(name.length + 1);
  let found: unknown;
  try {
    found = JSON.parse(readFileSync(join(folder, "node_modules", name, "package.json"), "utf8"));
  } catch {
    return false;
  }
  const have = isPlainObject(found) && typeof found.version === "string" ? found.version : null;
  return have !== null && (!wanted || have === wanted || have.startsWith(`${wanted}.`));
}

/**
 * Find the npm-cli.js of an npm installed in one of some folders, in the Windows or the Unix layout.
 *
 * @param bins (string[]): absolute folders, in the order to search, such as the one that holds node.
 * @return (string | undefined): the first npm-cli.js found, or undefined when there is none.
 */
export function npmCli(bins: string[]): string | undefined {
  return bins
    .flatMap((bin) => [join(bin, "node_modules", "npm"), join(bin, "..", "lib", "node_modules", "npm")])
    .map((npm) => join(npm, "bin", "npm-cli.js"))
    .find((place) => existsSync(place));
}

/**
 * The variables npm sets for a command it starts, such as npm_config_registry from a project's .npmrc. Install keeps
 * them away from the npm it runs, so a project that starts install through npm or npx does not set that npm's config.
 * Other npm-like names, such as the NPM_TOKEN a user's ~/.npmrc reads, stay.
 */
const NPM_VARIABLES = /^(npm_(config|package|lifecycle)_.*|npm_execpath|npm_node_execpath|npm_command|init_cwd|node)$/i;

/**
 * Run npm in the server folder with this Node: the npm-cli.js beside it, else one in an absolute PATH folder, with
 * no relative or node_modules/.bin folder on PATH and none of the variables npm sets, so nothing in the folder install
 * runs from takes part.
 *
 * @param folder (string): the server folder, which is also the working folder.
 * @param args (string[]): the npm arguments.
 * @return (void): nothing; npm's output goes to stderr.
 */
function runNpm(folder: string, args: string[]): void {
  const key = Object.keys(process.env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
  const kept = (process.env[key] ?? "")
    .split(delimiter)
    .filter((part) => isAbsolute(part) && !/[\\/]node_modules[\\/]\.bin[\\/]?$/.test(part));
  const bins = [dirname(process.execPath), ...kept];
  const cli = npmCli(bins);
  if (cli === undefined) throw new Error("npm-cli.js not found");
  execFileSync(process.execPath, [cli, ...args], {
    cwd: folder,
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !NPM_VARIABLES.test(name))),
      [key]: bins.join(delimiter),
    },
    stdio: ["ignore", 2, 2],
  });
}

/**
 * Write the server folder's package.json unless one is there, without a separate check that could race the write.
 *
 * @param path (string): the package.json path.
 * @return (void): nothing.
 */
function writeManifest(path: string): void {
  try {
    writeFileSync(path, '{\n  "name": "selfgraph-mcp",\n  "private": true\n}\n', { flag: "wx" });
  } catch (exc) {
    if ((exc as NodeJS.ErrnoException).code !== "EEXIST") throw exc;
  }
}

/**
 * List the packages the MCP server runs from that the server folder lacks.
 *
 * @param home (string): the user's home folder.
 * @param packages (string[]): the optional packages the entries need, such as kuzu.
 * @return (string[]): the missing package specs.
 */
function missingPackages(home: string, packages: string[]): string[] {
  return [...new Set([...SERVER_PACKAGES, ...packages])].filter((spec) => !hasPackage(serverFolder(home), spec));
}

/**
 * Put the packages the MCP server runs from in the server folder, installing only those it lacks.
 *
 * @param home (string): the user's home folder.
 * @param packages (string[]): the optional packages the entries need, such as kuzu.
 * @param run ((folder: string, args: string[]) => unknown): runs npm in the server folder; default the npm of this Node.
 * @return (void): nothing.
 */
export function installServer(
  home: string,
  packages: string[],
  run: (folder: string, args: string[]) => unknown = runNpm,
): void {
  const folder = serverFolder(home);
  const missing = missingPackages(home, packages);
  if (!missing.length) return;
  const args = ["install", "--prefix", folder, "--no-audit", "--no-fund", ...missing];
  try {
    mkdirSync(folder, { recursive: true });
    writeManifest(join(folder, "package.json"));
    run(folder, args);
  } catch {
    throw new ValidationError(
      `could not install the MCP server packages into ${pyRepr(folder)}; run ` +
        `npm ${args.map((arg) => (arg.includes(" ") ? `"${arg}"` : arg)).join(" ")}, then run install again`,
      { code: "missing_package" },
    );
  }
}
