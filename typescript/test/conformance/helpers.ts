import { execFile, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { KuzuStore, SelfGraph, SQLiteStore } from "../../src/index.js";
import type { Schema } from "../../src/schema.js";
import { reachable, selectedStores, tempKuzu } from "../helpers.js";
import { conformanceStore } from "./ts_side.js";

export const PY = process.env.SELFGRAPH_PY;
const SCRIPT = fileURLToPath(new URL("./py_side.py", import.meta.url));
export const KUZU = tempKuzu("selfgraph-conf-");

export function py(
  cmd:
    | "determinism"
    | "write"
    | "dump"
    | "schema"
    | "supersede"
    | "unmerge"
    | "source_edits"
    | "kuzu_isolation"
    | "exit_codes"
    | "cli_usage_errors"
    | "graph_views"
    | "hydradb_versions"
    | "local_node"
    | "code_hooks"
    | "insert_with_facts"
    | "code_ignore"
    | "sync_globs"
    | "misspelt_env"
    | "code_walk"
    | "code_parse"
    | "code_facts"
    | "code"
    | "code_resolve"
    | "code_remote"
    | "code_endpoints"
    | "code_self"
    | "code_workspace"
    | "code_types"
    | "code_narrow"
    | "code_callbacks"
    | "code_cpp"
    | "code_may_call"
    | "code_ruby_php"
    | "code_go"
    | "code_go_methods"
    | "code_rust"
    | "code_jvm"
    | "code_scala_csharp"
    | "code_scip"
    | "pinned_unicode"
    | "term_folding"
    | "answerable_passages"
    | "unspaced_scripts"
    | "kuzu_statements"
    | "kuzu_tokens"
    | "kuzu_cut_update"
    | "kuzu_cut_delete"
    | "kuzu_cut_source_restore"
    | "kuzu_values"
    | "kuzu_scheme_errors"
    | "kuzu_params"
    | "kuzu_open_errors"
    | "kuzu_versions"
    | "pg_store"
    | "kuzu_read_only"
    | "stored_schema"
    | "token_chunks"
    | "node_port_order"
    | "sqlite_files"
    | "sqlite_busy_timeout",
  store: string,
  ns: string,
): unknown {
  const out = execFileSync(PY!, [SCRIPT, cmd, store, ns, KUZU], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(out);
}

/**
 * Run a Python side command without blocking, so it can overlap TypeScript work on a server store.
 *
 * @param cmd (string): the py_side.py command.
 * @param store (string): the store under test.
 * @param ns (string): the namespace.
 * @return (Promise<unknown>): the command's parsed JSON output.
 */
export async function pyAsync(cmd: Parameters<typeof py>[0], store: string, ns: string): Promise<unknown> {
  const { stdout } = await promisify(execFile)(PY!, [SCRIPT, cmd, store, ns, KUZU], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

export async function ts<T>(
  store: string,
  ns: string,
  fn: (g: SelfGraph) => Promise<T>,
  options: { schema?: Schema; contradiction?: "supersede"; resolver?: "default" } = {},
): Promise<T> {
  const graph = new SelfGraph(conformanceStore(store, KUZU), { namespace: ns, ...options });
  try {
    await graph.initialize();
    return await fn(graph);
  } finally {
    await graph.close();
    if (store === "kuzu") await KuzuStore.closeDatabase(KUZU);
  }
}

/** Round floats so BM25 scores summed in Python's per-process set order compare equal. */
export function roundFloats(value: unknown): unknown {
  if (typeof value === "number" && !Number.isInteger(value)) return Number(value.toFixed(9));
  if (Array.isArray(value)) return value.map(roundFloats);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, roundFloats(v)]));
  }
  return value;
}

const MASKED: Record<string, string> = {
  exported_at: "<ts>",
  created_at: "<ts>",
  updated_at: "<ts>",
  invalidated_known_at: "<ts>",
  reverted_at: "<ts>",
  deleted_at: "<ts>",
  at: "<ts>",
  since: "<ts>",
  until: "<ts>",
  ns: "<ns>",
  sync_folder: "<folder>",
  sync_path: "<path>",
  message: "<message>",
  move_id: "<move>",
  moved_in: "<move>",
};

/** Mask what legitimately differs between two runs: wall-clock timestamps, the namespace, random move ids, and timestamp-hashed source version ids. */
export function mask(value: unknown): unknown {
  if (typeof value === "string") return value.replace(/sv:[0-9a-f]{24}/g, "sv:<sv>");
  if (Array.isArray(value)) return value.map(mask);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => {
        if (k === "invalidated_at" && String((value as Record<string, unknown>).invalidated_by).startsWith("sv:"))
          return [k, "<ts>"];
        if (Object.hasOwn(MASKED, k)) return [k, MASKED[k]];
        if (k === "evidence_json" && typeof v === "string") return [k, mask(v)];
        if (k === "values_json" && typeof v === "string")
          return [k, mask(v.replace(/, "\d{4}-\d\d-\d\dT[^"]*"(?=[,\]])/g, ', "<ts>"'))];
        if (k === "history_json" && typeof v === "string") return [k, mask(JSON.parse(v))];
        return [mask(k) as string, mask(v)];
      }),
    );
  }
  return value;
}

/** Key source versions and their chunks by source id, since sv ids hash the insert time and sort differently per run. */
export function bySource(snapshot: unknown): unknown {
  const s = snapshot as { source_versions: Array<{ id: string; source_id: string }>; chunks: Record<string, unknown> };
  const svToSource = new Map(s.source_versions.map((sv) => [sv.id, sv.source_id]));
  return {
    ...s,
    source_versions: Object.fromEntries(s.source_versions.map((sv) => [sv.source_id, sv])),
    chunks: Object.fromEntries(Object.entries(s.chunks).map(([sv, c]) => [svToSource.get(sv), c])),
  };
}

export const specs = PY ? selectedStores().filter((spec) => !spec.label) : [];
export const live = new Map<string, boolean>();
for (const spec of specs) live.set(spec.name, await reachable(spec));
if (PY)
  live.set("sqlite", await reachable({ name: "sqlite", transactional: true, make: () => new SQLiteStore(":memory:") }));
