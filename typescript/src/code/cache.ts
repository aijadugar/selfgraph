import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { version } from "../../package.json";
import type { GraphAccess } from "../access.js";
import { ValidationError } from "../errors.js";
import { dumps } from "../internal/json.js";
import { log } from "../internal/log.js";
import { packageRequire } from "../internal/optional.js";
import { comparePy, utf8 } from "../internal/py.js";
import { L_CODE_INDEX } from "../labels.js";
import type { CodeFile, CodeIndexResult, CodeLimits } from "../models.js";
import * as ops from "../ops.js";
import type { GraphPrimitives } from "../protocols.js";
import type { Walk } from "./files.js";
import { DATA, LANGUAGES } from "./languages.js";
import * as parse from "./parse.js";

const STATE_VERSION = "v1";
const CHUNK_CHARS = 32_768;

function pkgVer(pkgName: string, target: string): string {
  try {
    for (let dir = dirname(packageRequire().resolve(target)), p = ""; dir !== p; p = dir, dir = dirname(dir)) {
      try {
        const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<string, unknown>;
        if (pkg.name === pkgName && typeof pkg.version === "string") return pkg.version;
      } catch {}
    }
    return "present";
  } catch {
    return "";
  }
}

/** Memoize parser availability per language for one run. @return ((language: string) => boolean): cached checker. */
export function memoAvailable(): (language: string) => boolean {
  const seen = new Map<string, boolean>();
  return (lang: string) => seen.get(lang) ?? seen.set(lang, parse.available(lang)).get(lang)!;
}

/** Fingerprint installed tree-sitter runtime and grammars. @param check ((language: string) => boolean): availability. @return ([string, string][]): versions. */
export function grammarVersions(check: (language: string) => boolean = parse.available): [string, string][] {
  const entries: [string, string][] = [["_runtime", pkgVer(DATA.runtime.npm, DATA.runtime.npm)]];
  for (const langId of [...LANGUAGES.keys()].sort(comparePy)) {
    const spec = LANGUAGES.get(langId)!.grammar;
    if (spec) entries.push([langId, check(langId) ? pkgVer(spec.npm, `${spec.npm}/${spec.wasm}`) || "present" : ""]);
  }
  return entries;
}

/** Hash every input that determines a code.index run. @param meta (Record<string, unknown>): metadata. @param found (Walk): walk. @param commits (ReadonlyArray<readonly [string, Set<string>, string[]] | null>): git state. @return (string): hex SHA-256. */
export function indexHash(
  meta: Record<string, unknown>,
  found: Walk,
  commits: ReadonlyArray<readonly [string, Set<string>, string[]] | null>,
): string {
  const byRoot = new Map<number, string[]>();
  for (const s of found.files) {
    const paths = byRoot.get(s.root) ?? [];
    if (!byRoot.has(s.root)) byRoot.set(s.root, paths);
    paths.push(s.path);
  }
  const envelope = {
    v: STATE_VERSION,
    sdk: "typescript",
    ...meta,
    rules: found.rules.map((r) => [r.base, r.negate, r.dirOnly, r.raw]),
    ignored: found.ignored,
    skipped: found.skipped.map((s) => [s.path, s.reason, s.message]),
    notices: found.notices.map((n) => [n.path, n.line, n.code, n.message]),
    commits: commits.map((s, i) =>
      s === null ? null : [s[0], (byRoot.get(i) ?? []).map((p) => s[1].has(p)), [...s[2]].sort(comparePy)],
    ),
  };
  const hasher = createHash("sha256")
    .update(utf8(JSON.stringify(envelope)))
    .update(`\0${found.files.length}\0`);
  for (const s of found.files) {
    for (const part of [String(s.root), s.path, s.source_id, s.language, s.context ? "1" : "0", s.text]) {
      const data = utf8(part);
      hasher.update(`${data.byteLength}:`).update(data);
    }
  }
  return hasher.digest("hex");
}

function validResult(v: unknown): v is CodeIndexResult {
  const r = v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  const t = r?.totals as Record<string, unknown> | undefined;
  return Boolean(
    r &&
      [r.roots, r.files, r.skipped, r.notices, r.warnings].every(Array.isArray) &&
      [r.ignored, t?.entities, t?.relations].every((x) => typeof x === "number") &&
      [t?.files, t?.skipped_by_reason, t?.calls].every((x) => Boolean(x && typeof x === "object")),
  );
}

async function readState(
  store: GraphPrimitives,
  ns: string,
  expectedHash: string,
  generation: string | null,
): Promise<CodeIndexResult | null> {
  const node = await store.getNode(ns, L_CODE_INDEX, L_CODE_INDEX);
  const chunks = node?.chunks ?? 0;
  const badMeta = !node || node.hash !== expectedHash || node.generation !== (generation ?? "");
  if (badMeta || typeof chunks !== "number" || !Number.isInteger(chunks) || chunks < 0) return null;
  let raw: unknown = node.payload;
  if (chunks > 0) {
    const pub = typeof node.pub === "string" && node.pub ? node.pub : null;
    const ids = pub ? Array.from({ length: chunks }, (_, i) => `${L_CODE_INDEX}:${i}`) : [];
    const rows = pub ? await ops.nodesById(store, ns, L_CODE_INDEX, ids) : new Map();
    const parts = ids.map((cid) => (rows.get(cid)?.pub === pub ? rows.get(cid)?.data : undefined));
    raw = pub && parts.every((p) => typeof p === "string") ? parts.join("") : null;
  }
  try {
    const parsed: unknown = typeof raw === "string" ? JSON.parse(raw) : null;
    return validResult(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Compute the run digest and return a cached result when inputs and graph are unchanged. @param graph (GraphAccess): graph. @param meta (Record<string, unknown>): metadata. @param found (Walk): walk. @param commits (ReadonlyArray<readonly [string, Set<string>, string[]] | null>): git. @param bounds (CodeLimits): limits. @param check ((language: string) => boolean): availability. @return (Promise<[string, string | null, CodeIndexResult | null]>): digest, write generation, and optional hit. */
export async function checkCache(
  graph: GraphAccess,
  meta: Record<string, unknown>,
  found: Walk,
  commits: ReadonlyArray<readonly [string, Set<string>, string[]] | null>,
  bounds: CodeLimits,
  check: (language: string) => boolean,
): Promise<[string, string | null, CodeIndexResult | null]> {
  if (graph.store.seedCandidates) return ["", null, null];
  await graph.ensureReady();
  const langs = Array.isArray(meta.languages) ? [...new Set(meta.languages as string[])].sort(comparePy) : null;
  const configs = found.configs.map((c) => Object.entries(c).sort(([a], [b]) => comparePy(a, b)));
  const schema = [graph.schema === null ? "" : dumps(graph.schema), graph.schemaMode];
  const env = { ...meta, version, languages: langs, configs, grammars: grammarVersions(check), schema };
  const digest = indexHash(env, found, commits);
  const [gen, hit] = await graph.read(async (store, ns) => {
    const token = await ops.writeGeneration(store, ns);
    return [token, await readState(store, ns, digest, token)] as const;
  });
  for (const k of hit ? (["entities", "relations"] as const) : []) {
    if (hit!.totals[k] > bounds[k]) {
      const msg = `code index exceeds ${bounds[k]} ${k}; index a narrower folder or raise the ${k} limit`;
      throw new ValidationError(msg);
    }
  }
  return [digest, gen, hit];
}

/** Persist the unchanged result state in the graph unless another write raced this run. @param graph (GraphAccess): graph. @param token (readonly [string, string | null, boolean, boolean]): digest, expected, ok, wrote. @param counts (readonly [number, number]): fileCount and factCount. @param result (CodeIndexResult): completed result. @return (Promise<void>): nothing. */
export async function saveCache(
  graph: GraphAccess,
  token: readonly [string, string | null, boolean, boolean],
  counts: readonly [number, number],
  result: CodeIndexResult,
): Promise<void> {
  const [digest, expected, continuous, wrote] = token;
  const kept: CodeFile[] = result.files
    .filter((f) => f.status !== "removed")
    .map((f) => ({ ...f, status: "unchanged", source_diff: null }));
  if (!digest || !continuous || (!counts[0] && !wrote) || kept.length !== counts[1]) return;
  try {
    if (!wrote && (await graph.read((store) => graph.schemaPending(store)))) return;
    const files = { added: 0, updated: 0, unchanged: kept.length, removed: 0 };
    const [entities, relations] = [kept.reduce((s, x) => s + x.entities, 0), kept.reduce((s, x) => s + x.relations, 0)];
    const totals = { ...result.totals, files, entities, relations, retired: 0 };
    const warnings = result.warnings.filter((w) => w.code === "grammar_missing");
    const raw = JSON.stringify({ ...result, files: kept, warnings, totals });
    const pts = raw.length > CHUNK_CHARS ? [...raw] : [];
    const n = pts.length > CHUNK_CHARS ? Math.ceil(pts.length / CHUNK_CHARS) : 0;
    const [pub, k] = [randomBytes(16).toString("hex"), L_CODE_INDEX];
    await graph.write(async (tx, ns) => {
      if ((await ops.writeGeneration(tx, ns)) !== expected) return;
      const prev = (await tx.getNode(ns, k, k))?.chunks;
      const old = typeof prev === "number" && Number.isInteger(prev) && prev > 0 ? prev : 0;
      const rows = Array.from({ length: n }, (_, i): [string, Record<string, unknown>] => [
        `${k}:${i}`,
        { id: `${k}:${i}`, pub, data: pts.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS).join("") },
      ]);
      if (rows.length) await tx.upsertNodes(ns, k, rows);
      const doc = { id: k, hash: digest, generation: expected ?? "", pub, chunks: n, payload: n ? "" : raw };
      await tx.upsertNode(ns, k, k, doc);
      const stale = old > n ? Array.from({ length: old - n }, (_, i) => `${k}:${n + i}`) : [];
      if (stale.length) await tx.deleteNodes(ns, k, stale);
    }, false);
  } catch (err) {
    log(`code.index cache save failed; returning index result: ${err instanceof Error ? err.message : String(err)}`);
  }
}
