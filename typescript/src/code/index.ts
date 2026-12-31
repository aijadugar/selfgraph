import type { GraphAccess } from "../access.js";
import { ValidationError } from "../errors.js";
import { canonicalEntityId, contentHash, sourceNodeId, sourceVersionId, textDigest } from "../ids.js";
import type { Insert } from "../insert.js";
import { activeGenTrack } from "../internal/execution.js";
import { loadsStored } from "../internal/json.js";
import { comparePy, pyRepr, utf8 } from "../internal/py.js";
import { countMethods } from "../internal/telemetry.js";
import { now } from "../internal/time.js";
import { codeIndexAttributes, traced } from "../internal/tracing.js";
import { L_ENTITY, L_EVIDENCE, L_SOURCE, L_SOURCE_VERSION, R_HAS_VERSION } from "../labels.js";
import {
  type ChangeImpactResult,
  type CodeFile,
  type CodeIndexResult,
  type CodeLimits,
  type CodeNotice,
  type CodeSkip,
  type CodeTotals,
  type EndpointsResult,
  Extraction,
  type Given,
  type ImpactResult,
  type InsertWarning,
  type JsonObject,
  parseOrThrow,
  type SyncedSource,
  type SyncResult,
  type UnusedResult,
} from "../models.js";
import * as ops from "../ops.js";
import type { GraphPrimitives, NodeRow, Props } from "../protocols.js";
import { type Redactor, redactedWarning } from "../redact.js";
import { type CodeImpactOptions, codeChangeImpact, codeImpact, neighbors } from "../retrieval.js";
import { decodeEntity } from "../serde.js";
import {
  checkOptions,
  didYouMean,
  keysOf,
  parseTime,
  requireBool,
  requireInt,
  suggestKey,
  typeName,
} from "../validate.js";
import * as cache from "./cache.js";
import {
  type CommitFacts,
  commitFacts,
  commitTargets,
  mergeCommits,
  pullRequestFacts,
  readCommits,
  readPullRequest,
} from "./commits.js";
import { assignIds, type FileFacts, fileFacts } from "./facts.js";
import { checkRoots, limitsOf, walk } from "./files.js";
import { COMMIT_SOURCE, withUserConfig, workTreeCommit } from "./git.js";
import { ignored, parseRules } from "./ignore.js";
import { LANGUAGES, languageFor } from "./languages.js";
import type { FileModel, ResolvedEdge } from "./model.js";
import * as parse from "./parse.js";
import { withRoots } from "./remote.js";
import { resolve } from "./resolve.js";
import { ReadIndexes, readIndexes, type ScipIndex } from "./scip.js";
import { settle } from "./scipLinks.js";
import { type CodeEndpointsOptions, type CodeUnusedOptions, codeEndpoints, codeUnused } from "./unused.js";

/**
 * Warn when a run retires every file an earlier run indexed, as a subfolder or a file URL of the same code does.
 *
 * @param stored (Map<string, string>): each indexed file id with its path.
 * @param gone (Map<string, string>): each file id this run retires with its path.
 * @param removeMissing (boolean): whether the run retires the files it did not find.
 * @param parsed (number): the files the run parsed.
 * @return (InsertWarning[]): the code_root_changed warning, or nothing.
 */
function rootChanged(
  stored: Map<string, string>,
  gone: Map<string, string>,
  removeMissing: boolean,
  parsed: number,
): InsertWarning[] {
  const earlier = new Set(stored.values());
  const retiring = new Set(gone.values());
  if (!removeMissing || !parsed || !earlier.size || ![...earlier].every((path) => retiring.has(path))) return [];
  const message =
    `every file an earlier run indexed is retired, ${earlier.size} in all, as when a ` +
    "subfolder or a file:// URL of the same code is indexed; index the earlier root to keep them";
  return [{ code: "code_root_changed", message, source_id: null, chunk_id: null, merge_id: null }];
}

/**
 * Replace a file's per-relation fact_retired_by_source warnings with one that counts them.
 *
 * @param path (string): the file's source id.
 * @param warnings (InsertWarning[]): the warnings of the file's write or removal.
 * @param retired (number): how many relations the file retired.
 * @param reason (string): why, after the source id, such as "no longer states them".
 * @return (InsertWarning[]): the other warnings, then the count, if any relation was retired.
 */
export function retiredNotes(
  path: string,
  warnings: InsertWarning[],
  retired: number,
  reason: string,
): InsertWarning[] {
  const kept = warnings.filter((w) => w.code !== "fact_retired_by_source" || !w.message.startsWith("relation "));
  if (retired) {
    const noun = retired === 1 ? "1 relation was" : `${retired} relations were`;
    kept.push({
      code: "fact_retired_by_source",
      message: `${noun} retired: source ${path} ${reason}; its source_diff.retired lists them`,
      source_id: path,
      chunk_id: null,
      merge_id: null,
    });
  }
  return kept;
}

/**
 * Count a code index run: files by status, skipped files by reason, calls, stated entities and relations, and retirements.
 *
 * @param files (readonly CodeFile[]): each file's status.
 * @param skipped (readonly CodeSkip[]): the skipped files.
 * @param calls (Record<string, number>): the resolved and unresolved calls of the indexed files.
 * @return (CodeTotals): the totals.
 */
function totalsOf(files: readonly CodeFile[], skipped: readonly CodeSkip[], calls: Record<string, number>): CodeTotals {
  const statuses: Record<string, number> = { added: 0, updated: 0, unchanged: 0, removed: 0 };
  for (const entry of files) statuses[entry.status]! += 1;
  const reasons = new Map<string, number>();
  for (const s of skipped) reasons.set(s.reason, (reasons.get(s.reason) ?? 0) + 1);
  return {
    files: statuses,
    skipped: skipped.length,
    skipped_by_reason: Object.fromEntries([...reasons].sort(([a], [b]) => comparePy(a, b))),
    calls,
    entities: files.reduce((sum, f) => sum + f.entities, 0),
    relations: files.reduce((sum, f) => sum + f.relations, 0),
    retired: files.reduce((sum, f) => sum + (f.source_diff?.retired.length ?? 0), 0),
  };
}

/**
 * Warn about the files skipped because their grammar is not installed, naming each language and its file count.
 *
 * @param skipped (readonly CodeSkip[]): the skipped files.
 * @return (InsertWarning[]): one grammar_missing warning, or none.
 */
function grammarMissing(skipped: readonly CodeSkip[]): InsertWarning[] {
  const missing = new Map<string, number>();
  const grammars = new Set<string>();
  for (const s of skipped.filter((s) => s.reason === "grammar_missing")) {
    const { name, grammar } = languageFor(s.path.split("/").pop()!)!;
    missing.set(name, (missing.get(name) ?? 0) + 1);
    grammars.add(grammar!.npm);
  }
  if (!missing.size) return [];
  const named = [...missing]
    .sort(([a], [b]) => comparePy(a, b))
    .map(([name, n]) => `${name} (${n} file${n === 1 ? "" : "s"})`)
    .join(", ");
  return [
    {
      code: "grammar_missing",
      message:
        `no grammar is installed for ${named}, so these files were not parsed; install them with ` +
        'pip install "selfgraph[code]" in Python, or npm install web-tree-sitter ' +
        `${[...grammars].sort(comparePy).join(" ")} in TypeScript`,
      source_id: null,
      chunk_id: null,
      merge_id: null,
    },
  ];
}

/**
 * Take the SCIP indexes of a run: read from the files it names, or already read by the MCP server.
 *
 * @param given (unknown): the scip option.
 * @return (ScipIndex[]): the indexes.
 */
function scipIndexes(given: unknown): ScipIndex[] {
  return given instanceof ReadIndexes ? given.indexes : readIndexes(strings("scip", given));
}

export interface CodeIndexOptions {
  ref?: string | null | undefined;
  languages?: readonly string[] | null | undefined;
  ignore?: readonly string[] | null | undefined;
  limits?: Given<CodeLimits> | null | undefined;
  remove_missing?: boolean | undefined;
  scip?: readonly string[] | null | undefined;
}

export interface CodeCommitsOptions {
  revisions?: string | undefined;
  limit?: number | undefined;
  pull_request?: Readonly<Record<string, unknown>> | null | undefined;
}

const COMMITS_KEYS = keysOf<CodeCommitsOptions>({ revisions: true, limit: true, pull_request: true });
const LAPSING: Readonly<Record<string, "unresolved" | "resolution">> = {
  CALL_SITE: "unresolved",
  EXPOSES: "resolution",
};
const KEPT_SKIPS = new Set([
  "not_selected",
  "no_grammar",
  "grammar_missing",
  "unreadable",
  "source_taken",
  "merge_conflict",
]);
const INDEX_KEYS = keysOf<CodeIndexOptions>({
  ref: true,
  languages: true,
  ignore: true,
  limits: true,
  remove_missing: true,
  scip: true,
});

/**
 * Validate an optional list of strings.
 *
 * @param name (string): the argument name, for the error.
 * @param value (unknown): the value.
 * @return (string[] | null): a copy of the list, or null.
 */
function strings(name: string, value: unknown): string[] | null {
  if (value == null) return null;
  if (!Array.isArray(value)) throw new ValidationError(`${name} must be a list of strings, got ${typeName(value)}`);
  for (const item of value) {
    if (typeof item !== "string") {
      throw new ValidationError(`${name} must be a list of strings, got an item of type ${typeName(item)}`);
    }
  }
  return [...value];
}

interface RunOutput {
  files: CodeFile[];
  warnings: InsertWarning[];
  skipped: CodeSkip[];
}

type SourceState = [Map<string, Record<string, unknown>>, Map<string, string[]>];

/**
 * Read the linked versions no other version replaced of many sources at once, oldest first per source, without those a
 * stopped run left unfinished.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace.
 * @param sourceIds (string[]): the source ids.
 * @return (Map<string, string[]>): each source's current version ids, for the sources that have any.
 */
async function currentVersions(
  store: GraphPrimitives,
  ns: string,
  sourceIds: string[],
): Promise<Map<string, string[]>> {
  const linked = new Map<string, string>();
  let rows: Record<string, unknown>[];
  if (sourceIds.length === 1) {
    rows = await ops.versionsOf(store, ns, sourceIds[0]!);
    for (const row of rows) linked.set(String(row.id), sourceIds[0]!);
  } else {
    const sources = new Map(sourceIds.map((source) => [sourceNodeId(source), source]));
    for (const from_in of ops.batches([...sources.keys()])) {
      const links = await ops.allEdges(store, ns, {
        from_label: L_SOURCE,
        to_label: L_SOURCE_VERSION,
        type: R_HAS_VERSION,
        from_in,
      });
      for (const edge of links) linked.set(edge.to_id, sources.get(edge.from_id)!);
    }
    rows = [...(await ops.nodesById(store, ns, L_SOURCE_VERSION, [...linked.keys()])).values()];
  }
  const versions = new Map<string, string[]>();
  rows.sort((a, b) => comparePy(String(a.created_at), String(b.created_at)) || comparePy(String(a.id), String(b.id)));
  for (const row of rows) {
    if (row.replaced_by != null || row.unfinished || linked.get(String(row.id)) !== row.source_id) continue;
    const id = String(row.source_id);
    versions.set(id, [...(versions.get(id) ?? []), String(row.id)]);
  }
  return versions;
}

/**
 * Pick the sources with something to retire: a version no other replaced, linked or left unlinked by a stopped run,
 * or left unfinished by one. A damaged history of any version refuses the write that is about to replace them.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace.
 * @param sourceIds (string[]): the source ids.
 * @return (Set<string>): the ids of the sources that hold such a version.
 */
export async function heldSources(store: GraphPrimitives, ns: string, sourceIds: string[]): Promise<Set<string>> {
  const held = new Set<string>();
  for (const row of await ops.nodesWhere(store, ns, L_SOURCE_VERSION, "source_id", sourceIds)) {
    loadsStored(row, "replacements_json", [], "array");
    if (ops.retirable(row)) held.add(String(row.source_id));
  }
  return held;
}

class SourceTaken extends Error {}

/**
 * Find the sources that hold a current version another insert wrote to, such as a note: one whose mark says so, or one without a mark that no File entity has as evidence.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace.
 * @param paths (string[]): the source ids to check.
 * @param key ("source_id" | "target_id"): the evidence property that finds the File evidence.
 * @param values (string[]): the source ids or File entity ids to read it for.
 * @return (Promise<string[]>): the source ids another insert wrote to.
 */
async function takenSources(
  store: GraphPrimitives,
  ns: string,
  paths: string[],
  key: "source_id" | "target_id",
  values: string[],
): Promise<string[]> {
  const versions = await currentVersions(store, ns, paths);
  const held = await ops.nodesById(store, ns, L_SOURCE_VERSION, [...versions.values()].flat());
  const marks = new Map([...held].map(([id, row]) => [id, row.code_index ?? null]));
  const rows = [...marks.values()].includes(null) ? await ops.nodesWhere(store, ns, L_EVIDENCE, key, values) : [];
  const stated = new Set(rows.filter((r) => String(r.target_id).startsWith("file:")).map((r) => r.source_version));
  const indexed = new Set(
    [...marks].filter(([id, mark]) => mark || (mark === null && stated.has(id))).map(([id]) => id),
  );
  return [...versions].filter(([, current]) => current.some((id) => !indexed.has(id))).map(([path]) => path);
}

/**
 * Find the unchanged files that state an edge into a File entity a delete took it away with, whatever became of that file's source since.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace.
 * @param facts (readonly (readonly [FileModel, FileFacts])[]): each parsed file with the facts it states.
 * @param stored (Map<string, Props>): the stored File entities by id.
 * @param same (Set<string>): the paths of the files whose text and facts are unchanged.
 * @return (Promise<Map<string, Set<string>>>): by path of a file to write again, the ids of the File entities its lost edges reach.
 */
async function lostEdges(
  store: GraphPrimitives,
  ns: string,
  facts: readonly (readonly [FileModel, FileFacts])[],
  stored: Map<string, Props>,
  same: Set<string>,
): Promise<Map<string, Set<string>>> {
  const unwritten = new Set<string>();
  for (const [{ id }] of facts) {
    const props = stored.get(id);
    if (props === undefined || !Object.hasOwn(decodeEntity(props).properties, "digest")) unwritten.add(id);
  }
  const stated = facts
    .filter(([{ source }]) => unwritten.size && same.has(source.source_id))
    .flatMap(([{ source }, fact]) =>
      fact.relations
        .filter((rel) => unwritten.has(String(rel.to_entity)))
        .map((rel) => [source.source_id, String(rel.from_entity), String(rel.to_entity)] as const),
    );
  const held = new Map<string, Set<string>>();
  for (const to_in of ops.batches([...new Set(stated.map(([, , to]) => to))])) {
    const filter = { from_label: L_ENTITY, to_label: L_ENTITY, to_in, current_only: true };
    for (const edge of await ops.allEdges(store, ns, filter)) {
      held.set(edge.to_id, (held.get(edge.to_id) ?? new Set()).add(edge.from_id));
    }
  }
  const lost = new Map<string, Set<string>>();
  for (const [path, from, to] of stated) {
    if (!held.get(to)?.has(from)) lost.set(path, (lost.get(path) ?? new Set()).add(to));
  }
  return lost;
}

/**
 * Pick the versions without the mark of code.index that hold no settings of another insert.
 *
 * @param rows (Map<string, Props>): the version rows by id.
 * @return (NodeRow[]): the id of each with its marked row.
 */
function unmarked(rows: Map<string, Props>): NodeRow[] {
  const others = ["code_index", "replaced_by", "extraction_fingerprint", "applied_json", "facts_state"];
  return [...rows]
    .filter(([, row]) => others.every((key) => (row[key] ?? null) === null))
    .map(([id, row]) => [id, { ...row, code_index: true }]);
}

/**
 * Cancel a write that would replace or retire what another insert stored under a file's path.
 *
 * @param tx (GraphPrimitives): the transaction of the write.
 * @param ns (string): the namespace.
 * @param path (string): the source id.
 * @return (Promise<void>): nothing; throws SourceTaken.
 */
async function requireOwn(tx: GraphPrimitives, ns: string, path: string): Promise<void> {
  if ((await takenSources(tx, ns, [path], "source_id", [path])).length) throw new SourceTaken();
}

/**
 * Finish a write, or skip its file when another insert stored a source under the path.
 *
 * @param path (string): the source id.
 * @param skipped (CodeSkip[]): the run's skipped files, appended to.
 * @param write (Promise<T>): the write, which runs requireOwn.
 * @return (Promise<T | null>): what the write returns, or null when it was skipped.
 */
async function unlessTaken<T>(path: string, skipped: CodeSkip[], write: Promise<T>): Promise<T | null> {
  try {
    return await write;
  } catch (error) {
    if (!(error instanceof SourceTaken)) throw error;
    skipped.push(takenSkip(path));
    return null;
  }
}

/**
 * Skip a file whose path is the id of a source another insert wrote.
 *
 * @param path (string): the source id.
 * @return (CodeSkip): the skip.
 */
function takenSkip(path: string): CodeSkip {
  const message = "another insert stored a source under this path; retire it or store it under another id";
  return { path, reason: "source_taken", message };
}

export class Code {
  constructor(
    private readonly graph: GraphAccess,
    private readonly insert: Insert,
    private readonly redact: Redactor | null = null,
  ) {}

  /**
   * Follow calls from a code entity transitively: what reaches it, or what it reaches, nearest first.
   *
   * @param entityId (string): the declaration or file to start from.
   * @param options (CodeImpactOptions): direction ("in", the default, or "out"), types (null follows CALLS, CONSTRUCTS, and REFERENCES), max_depth (null follows until nothing new is reached), limit (default 500), as_of, known_at, at_commit, and tests, true to list only the entities reached that are in test code, by file path or Rust test module, and count only them toward limit.
   * @return (ImpactResult): the start, each entity reached with its distance and the relation that first reached it, and whether limit cut the list; throws NotFoundError when the entity does not exist.
   */
  async impact(entityId: string, options: CodeImpactOptions = {}): Promise<ImpactResult> {
    return this.graph.tracked(() => codeImpact(this.graph, entityId, options), true);
  }

  /**
   * Find the declarations some changed lines fall in, and follow calls from all of them as impact does.
   *
   * @param changes (string | Readonly<Record<string, ReadonlyArray<readonly number[]>>>): unified diff text, such as git diff prints, or each path's changed [start, end] line ranges.
   * @param options (CodeImpactOptions): the impact options: direction, types, max_depth, limit, as_of, known_at, at_commit, and tests.
   * @return (ChangeImpactResult): the innermost declarations each range overlaps, or the file when none does, each entity reached from them, the ids of the declarations the diff deleted, a notice per unknown path or range in no declaration, and whether limit cut the list.
   */
  async changeImpact(
    changes: string | Readonly<Record<string, ReadonlyArray<readonly number[]>>>,
    options: CodeImpactOptions = {},
  ): Promise<ChangeImpactResult> {
    return this.graph.tracked(() => codeChangeImpact(this.graph, changes, options), true);
  }

  /**
   * List the indexed functions and methods with no incoming CALLS, CONSTRUCTS, or REFERENCES, by id.
   *
   * @param options (CodeUnusedOptions): limit (default 500), skip_handlers, true to leave out route handlers, skip_tests, true to leave out test code, by file path or Rust test module, and skip_exported, true to leave out what code outside its file or package can use by its language's rule, and a program's main.
   * @return (UnusedResult): each function with how many unresolved calls use its name, since it may still be in use, and whether limit cut the list.
   */
  async unused(options: CodeUnusedOptions = {}): Promise<UnusedResult> {
    return codeUnused(this.graph, options);
  }

  /**
   * List the endpoints whose route handler is a code entity or reaches it, nearest first, then by id.
   *
   * @param entityId (string): the declaration or file to start from.
   * @param options (CodeEndpointsOptions): limit, the most endpoints to return (default 500).
   * @return (EndpointsResult): the start, each endpoint with its nearest handler and how many hops, as impact counts them, that handler is from the start, and whether limit cut the list; throws NotFoundError when the entity does not exist.
   */
  async endpoints(entityId: string, options: CodeEndpointsOptions = {}): Promise<EndpointsResult> {
    return codeEndpoints(this.graph, entityId, options);
  }

  /**
   * Record the commits of local git folders as sources, linked to the indexed code they change.
   *
   * Each commit that touches a folder is a source with id "commit:<sha>", its message as text, its commit time as event time, and its author, parents, and changed files as metadata. Its Commit entity links with CHANGES to each indexed file it touches and, when the indexed file is the one the commit left, to the declarations its added lines fall in. The graph's LLM extracts the message too, only when one is configured. A commit whose message and links are unchanged costs no write; a new link is added and none is retired, as commits never change. Messages and the pull request text are masked first when the graph redacts.
   *
   * @param roots (string | readonly string[]): one folder in a git working tree, or up to eight; paths are named as code.index with the same roots names them.
   * @param options (CodeCommitsOptions): revisions, the revision or range git log takes (default HEAD); limit, the most commits to read per folder, newest first (default 100); and pull_request, a pull request the caller read, with number, title, and body, which becomes the source "pullrequest:<number>", replaced on each run, whose PullRequest entity links with INCLUDES to every commit read.
   * @return (SyncResult): each source's status with its insert result, and every warning.
   */
  async commits(roots: string | readonly string[] = ".", options: CodeCommitsOptions = {}): Promise<SyncResult> {
    checkOptions("code.commits", options, COMMITS_KEYS);
    const paths = typeof roots === "string" ? [roots] : roots;
    if (!Array.isArray(paths)) {
      throw new ValidationError(`roots must be a path or a list of paths, got ${typeName(roots)}`);
    }
    const [real, prefixes] = await checkRoots([...paths]);
    const revisions = options.revisions ?? "HEAD";
    if (typeof revisions !== "string") {
      throw new ValidationError(`revisions must be text, got ${typeName(revisions)}`, { field: "revisions" });
    }
    const limit = options.limit ?? 100;
    requireInt("limit", limit);
    if (limit < 1) throw new ValidationError(`limit must be >= 1, got ${limit}`, { field: "limit" });
    const pull = readPullRequest(options.pull_request);
    return this.graph.tracked(async () => {
      await this.graph.ensureReady();
      const folders = real.map((root, i): [string, string] => [root, prefixes[i]!]);
      const [commits, targets] = await withUserConfig(async (config) => {
        const read = folders.map(([root, prefix], i) => readCommits(root, paths[i]!, prefix, revisions, limit, config));
        const commits = mergeCommits(read);
        const found = await this.graph.read((store, ns) =>
          commitTargets(store, ns, folders, commits, config, (nodes) => neighbors(store, ns, nodes)),
        );
        return [commits, found] as const;
      });
      const texts = new Map(commits.map((c) => [`commit:${c.sha}`, this.masked(c.text)]));
      if (pull !== null) {
        texts.set(`pullrequest:${pull.number}`, this.masked(pull.title + (pull.body ? `\n\n${pull.body}` : "")));
      }
      const sourceIds = [...texts.keys()];
      const state = await this.graph.read(
        async (store, ns): Promise<SourceState> => [
          await ops.nodesById(
            store,
            ns,
            L_ENTITY,
            sourceIds.map((id) => canonicalEntityId(id)),
          ),
          await currentVersions(store, ns, sourceIds),
        ],
      );
      const synced: SyncedSource[] = [];
      const warnings: InsertWarning[] = [];
      for (const commit of [...commits].reverse()) {
        const sid = `commit:${commit.sha}`;
        const facts = commitFacts(commit, texts.get(sid)![0], targets.get(commit.sha)!);
        const meta = {
          author: commit.author,
          parents: commit.parents,
          files: [...commit.blobs.keys()].sort(comparePy),
        };
        synced.push(await this.source(sid, texts.get(sid)!, facts, meta, commit.time, state, warnings));
      }
      if (pull !== null) {
        const sid = `pullrequest:${pull.number}`;
        const facts = pullRequestFacts(pull, texts.get(sid)![0], commits);
        synced.push(await this.source(sid, texts.get(sid)!, facts, { number: pull.number }, null, state, warnings));
      }
      return { sources: synced.sort((a, b) => comparePy(a.source_id, b.source_id)), warnings };
    });
  }

  /**
   * Mask a commit or pull request text with the graph's redactor, as insert.text does.
   *
   * @param text (string): the text.
   * @return ([string, number, number, number | null]): the masked text, the secrets masked, the private blocks masked, and the percent of the text those hide, or null without any.
   */
  private masked(text: string): [string, number, number, number | null] {
    if (this.redact === null) return [text, 0, 0, null];
    const [out, secrets, hidden] = this.redact.mask(text);
    return [out, secrets, hidden, hidden ? this.redact.privatePercent(text) : null];
  }

  /**
   * Write a commit or pull request source unless its text and digested facts are unchanged.
   *
   * @param sourceId (string): the source id; a pull request replaces its source, a commit only adds to it.
   * @param masked ([string, number, number, number | null]): the source text, masked when the graph redacts, with the secrets and private blocks masked and the percent of the text the blocks hide.
   * @param facts (CommitFacts): the facts, whose first entity carries their digest.
   * @param metadata (JsonObject): the source metadata.
   * @param eventTime (string | null): the ISO 8601 event time, or null.
   * @param state (SourceState): the stored entities by id and the current versions by source, read once per run.
   * @param warnings (InsertWarning[]): the run's warnings, appended to.
   * @return (SyncedSource): the source's status, with its insert result when written.
   */
  private async source(
    sourceId: string,
    masked: [string, number, number, number | null],
    facts: CommitFacts,
    metadata: JsonObject,
    eventTime: string | null,
    state: SourceState,
    warnings: InsertWarning[],
  ): Promise<SyncedSource> {
    const [text, , , percent] = masked;
    let [, secrets, hidden] = masked;
    const current = state[1].get(sourceId) ?? [];
    const stored = state[0].get(canonicalEntityId(sourceId));
    const version = sourceVersionId(sourceId, contentHash(utf8(text)));
    const entity = facts.entities[0]!;
    const same = current.length === 1 && current[0] === version;
    if (same && stored != null && decodeEntity(stored).properties.digest === entity.properties.digest) {
      return {
        source_id: sourceId,
        status: "unchanged",
        source_version: version,
        source_diff: null,
        result: null,
        moved_from: null,
      };
    }
    const replace = sourceId.startsWith("pullrequest:");
    let extraction = parseOrThrow(Extraction, facts, "facts");
    const extracted = same && !replace ? null : await this.insert.llmFacts(text, sourceId);
    if (extracted !== null) {
      let [more] = extracted;
      if (this.redact !== null) {
        const quoted = this.redact.maskQuotes(more);
        [more, secrets, hidden] = [quoted[0], secrets + quoted[1], hidden + quoted[2]];
      }
      extraction = {
        ...extraction,
        entities: [...extraction.entities, ...more.entities],
        relations: [...extraction.relations, ...more.relations],
        preferences: [...extraction.preferences, ...more.preferences],
        decisions: [...extraction.decisions, ...more.decisions],
      };
    }
    const result = await this.insert.apply(
      extraction,
      {
        source_id: sourceId,
        parsed_text: text,
        media_type: "text/plain",
        metadata,
        default_event_time: parseTime(eventTime, "event_time"),
        warnings: [...(extracted?.[1] ?? []), ...redactedWarning(secrets, hidden, percent)],
        replace_source: replace,
        restated: replace,
        held_facts: extracted?.[2] ?? [],
      },
      null,
      null,
      null,
      null,
      false,
      extracted === null ? null : "llm",
    );
    warnings.push(...result.warnings);
    return {
      source_id: sourceId,
      status: current.length ? "updated" : "added",
      source_version: result.source_version,
      source_diff: result.source_diff,
      result,
      moved_from: null,
    };
  }

  /**
   * Index source code into the graph: files, declarations, module references, and call sites, with evidence.
   *
   * A module reference that names an indexed file links the two files with IMPORTS, or REEXPORTS for a re-export. A call whose target its scopes, imports, and receiver types determine also links the caller to that declaration with CALLS, or CONSTRUCTS for a type. A type links to each indexed type it names as a base with EXTENDS, or IMPLEMENTS for an interface it implements. A route registered with a literal path links its handler to an Endpoint with EXPOSES, and a client call to a literal URL links its caller to the one Endpoint it matches with REQUESTS.
   *
   * Each file is a source whose id is its path relative to its root (prefixed with the root's directory name when there are several roots). A file whose facts and text are unchanged since the last run costs no write. A changed file replaces its source, so what it no longer states is retired. The project is never run, built, or installed.
   *
   * @param roots (string | readonly string[]): up to eight local directories or remote git URLs.
   * @param options (CodeIndexOptions): ref selects a remote branch, tag or commit; the language ids to index (null for every language with an installed grammar), extra ignore patterns in .gitignore syntax applied at each root, bounds on files, bytes, entries, entities, and relations, and remove_missing to retire the files indexed before that this run did not index, except the ones skipped for their language, grammar, or being unreadable, and files under an unreadable directory (default true); and scip, SCIP index files built for the roots beforehand: a call one settles links to that declaration with resolution "scip", and the usual rules decide the others.
   * @return (CodeIndexResult): each file's status, the skipped files with reasons, the notices, and the warnings.
   */
  async index(roots: string | readonly string[], options: CodeIndexOptions = {}): Promise<CodeIndexResult> {
    return traced(
      "selfgraph.code.index",
      { "selfgraph.namespace": this.graph.namespace },
      () => {
        checkOptions("code.index", options, INDEX_KEYS);
        const paths = typeof roots === "string" ? [roots] : roots;
        if (!Array.isArray(paths)) {
          throw new ValidationError(`roots must be a path or a list of paths, got ${typeName(roots)}`);
        }
        return this.graph.tracked(() =>
          withRoots([...paths], options.ref, (local, remote) => this.indexRoots(local, options, remote)),
        );
      },
      codeIndexAttributes,
    );
  }

  /**
   * Walk, parse, resolve, and write the roots, as code.index does inside its span.
   *
   * @param roots (readonly string[]): the prepared directories to index.
   * @param options (CodeIndexOptions): the code.index options.
   * @param remote (Map<string, string>): checkout paths and their stable repository names.
   * @return (CodeIndexResult): each file's status, the skipped files, the notices, and the warnings.
   */
  private async indexRoots(
    roots: readonly string[],
    options: CodeIndexOptions,
    remote: Map<string, string>,
  ): Promise<CodeIndexResult> {
    const selected = strings("languages", options.languages);
    for (const language of selected ?? []) {
      if (!LANGUAGES.has(language)) {
        throw new ValidationError(
          `unknown language ${pyRepr(language)}${didYouMean(suggestKey(language, [...LANGUAGES.keys()]))}` +
            ` (valid languages: ${[...LANGUAGES.keys()].join(", ")})`,
        );
      }
    }
    const patterns = strings("ignore", options.ignore) ?? [];
    const bounds = limitsOf(options.limits);
    const removeMissing = options.remove_missing ?? true;
    requireBool("remove_missing", removeMissing);
    const [real, prefixes] = await checkRoots([...roots]);
    for (const [i, path] of real.entries()) {
      if (remote.has(path)) prefixes[i] = `${remote.get(path)}/`;
    }
    const indexes = scipIndexes(options.scip);
    const indexed = await this.indexedPaths(selected);
    const available = cache.memoAvailable();
    const found = await walk(real, prefixes, { languages: selected, patterns, limits: bounds, available, indexed });
    const commits = withUserConfig((config) => real.map((root) => workTreeCommit(root, config)));
    const outRoots = real.map((path) => remote.get(path) ?? path);
    const meta = {
      roots: outRoots,
      prefixes,
      languages: selected,
      patterns,
      remove_missing: removeMissing,
      scip: indexes.map((i) => [i.path, i.digest]),
    };
    const [digest, genBefore, hit] = await cache.checkCache(this.graph, meta, found, commits, bounds, available);
    if (hit !== null) return hit;
    const stored = await this.indexed();
    const skipped: CodeSkip[] = [...found.skipped];
    const notices: CodeNotice[] = [...found.notices];
    const parsed: FileModel[] = [];
    for (const source of found.files) {
      let model: FileModel;
      try {
        model = await parse.parseFile(source);
      } catch {
        if (!source.context) {
          skipped.push({ path: source.source_id, reason: "unparsable", message: "the parser could not read it" });
        }
        continue;
      }
      parsed.push(model);
    }
    const chosen = parsed.filter((model) => !model.source.context);
    const ids = chosen.map((model) => model.source.source_id);
    const taken = await this.graph.read((store, ns) => takenSources(store, ns, ids, "target_id", [...stored.keys()]));
    skipped.push(...taken.map(takenSkip));
    const foreign = new Set(taken);
    for (const model of chosen) model.source.context = foreign.has(model.source.source_id);
    const project = { roots: real, names: prefixes, files: parsed, configs: found.configs };
    const kept = new Set([...ids, ...skipped.filter((s) => KEPT_SKIPS.has(s.reason)).map((s) => s.path)]);
    const unreadableDirs = [
      ...notices.filter((n) => n.code === "unreadable_directory"),
      ...skipped.filter((s) => s.reason === "unreadable"),
    ].map(({ path }) => (!path || path.endsWith("/") ? path : `${path}/`));
    const gone = new Map(
      [...stored].filter(([, path]) => !kept.has(path) && !unreadableDirs.some((d) => d === "" || path.startsWith(d))),
    );
    const read = new Set(parsed.map((model) => model.source.source_id));
    const held = [...stored].filter(([id, path]) => !gone.has(id) && !read.has(path));
    assignIds(
      project,
      held.map(([id]) => id),
    );
    const edges = new Map<string, ResolvedEdge[]>();
    const [resolved, unused] = settle(project, resolve(project), indexes);
    notices.push(...unused);
    for (const edge of await this.storedEdges(parsed, resolved)) {
      edges.set(edge.source_id, [...(edges.get(edge.source_id) ?? []), edge]);
    }
    const models = parsed.filter((model) => !model.source.context);
    for (const model of models) notices.push(...model.notices);
    const facts = models.map((model) => [model, fileFacts(model, edges.get(model.source.source_id) ?? [])] as const);
    const unresolved = facts
      .flatMap(([, f]) => f.relations)
      .reduce((sum, r) => sum + (r.properties.unresolved ?? 0), 0);
    const calls = { resolved: models.reduce((sum, m) => sum + m.calls.length, 0) - unresolved, unresolved };
    for (const kind of ["entities", "relations"] as const) {
      const bound = bounds[kind];
      if (facts.reduce((sum, [, f]) => sum + f[kind].length, 0) > bound) {
        throw new ValidationError(
          `code index exceeds ${bound} ${kind}; index a narrower folder or raise the ${kind} limit`,
        );
      }
    }
    const files: CodeFile[] = [];
    const warnings: InsertWarning[] = [];
    const out: RunOutput = { files, warnings, skipped };
    warnings.push(...rootChanged(stored, gone, removeMissing, chosen.length));
    const track: [string | null, boolean, boolean, object] = [genBefore, true, false, this.graph];
    await activeGenTrack.run(track, async () => {
      await this.write(facts, gone, out);
      if (removeMissing) await this.remove([...new Set(gone.values())], out);
      await this.mark(chosen, commits, patterns);
    });
    warnings.push(...grammarMissing(skipped));
    const result: CodeIndexResult = {
      roots: outRoots,
      files: files.sort((a, b) => comparePy(a.path, b.path)),
      skipped: skipped.sort((a, b) => comparePy(a.path, b.path)),
      notices: notices.sort((a, b) => comparePy(a.path, b.path) || (a.line ?? 0) - (b.line ?? 0)),
      ignored: found.ignored,
      warnings,
      totals: totalsOf(files, skipped, calls),
    };
    const counts = [found.files.length, facts.length] as const;
    await cache.saveCache(this.graph, [digest, track[0], track[1], track[2]], counts, result);
    return result;
  }

  /** Return stored file paths when filtering languages. @param selected (readonly string[] | null): languages. @return (Promise<Set<string> | undefined>): paths. */
  private async indexedPaths(selected: readonly string[] | null): Promise<Set<string> | undefined> {
    return selected !== null ? new Set((await this.indexed()).values()) : undefined;
  }

  /** Read the paths of the files a stopped run was writing or retiring. */
  private async unfinished(): Promise<string[]> {
    const rows = await this.graph.read((store, ns) =>
      ops.nodesWhere(store, ns, L_SOURCE_VERSION, "unfinished", [true]),
    );
    return [...new Set(rows.map((row) => String(row.source_id)))];
  }

  /**
   * Read the path of every file entity an earlier run wrote, with those a stopped run left without their properties or
   * did not write yet, and those deleted while their source is still current.
   *
   * @return (Map<string, string>): each path by file entity id.
   */
  private async indexed(): Promise<Map<string, string>> {
    const listed = await this.graph.read((store, ns) =>
      ops.scan((skip, limit) => ops.listEntities(store, ns, { type: "File", skip, limit, placeholder: false })),
    );
    const open = await this.unfinished();
    const rows = await this.graph.read((store, ns) => ops.nodesWhere(store, ns, L_EVIDENCE, "source_id", open));
    const paths = new Map([
      ...rows.flatMap((row): [string, string][] => {
        const stated = ops.evidenceValues(row).properties ?? {};
        const path = String(row.source_id);
        return stated.path === path && Object.hasOwn(stated, "digest") ? [[String(row.target_id), path]] : [];
      }),
      ...listed.flatMap(({ id, properties }): [string, string][] =>
        typeof properties.path === "string" && Object.hasOwn(properties, "digest") ? [[id, properties.path]] : [],
      ),
    ]);
    const marked = await this.graph.read((store, ns) =>
      ops.nodesWhere(store, ns, L_SOURCE_VERSION, "code_index", [true]),
    );
    const known = new Set(paths.values());
    for (const path of [...new Set(marked.filter(ops.retirable).map((row) => String(row.source_id)))].sort(comparePy)) {
      if (known.has(path)) continue;
      const id = canonicalEntityId(`file:${path}`);
      paths.set(paths.has(id) ? `source:${path}` : id, path);
    }
    return paths;
  }

  /**
   * Mark versions an earlier release of code.index wrote as its own, leaving those another insert wrote to.
   *
   * @param versions (string[]): the current version ids of files whose stored facts are unchanged.
   * @return (Promise<void>): nothing.
   */
  private async claim(versions: string[]): Promise<void> {
    const found = unmarked(await this.graph.read((store, ns) => ops.nodesById(store, ns, L_SOURCE_VERSION, versions)));
    if (!found.length) return;
    await this.graph.write(async (tx, ns) => {
      await ops.lockKeys(
        tx,
        ns,
        found.map(([, row]) => sourceNodeId(String(row.source_id))),
      );
      const held = await ops.nodesById(
        tx,
        ns,
        L_SOURCE_VERSION,
        found.map(([id]) => id),
      );
      await tx.upsertNodes(ns, L_SOURCE_VERSION, unmarked(held));
    });
  }

  /**
   * Drop the edges into a file this run reads but does not write, unless its stored index states their target.
   *
   * @param models (readonly FileModel[]): the parsed files, with ids assigned.
   * @param edges (ResolvedEdge[]): the resolved edges.
   * @return (Promise<ResolvedEdge[]>): the edges whose target is stored or written by this run.
   */
  private async storedEdges(models: readonly FileModel[], edges: ResolvedEdge[]): Promise<ResolvedEdge[]> {
    const context = models.filter((m) => m.source.context).map((m) => m.source.source_id);
    if (!context.length) return edges;
    const known = new Set(
      models.filter((m) => !m.source.context).flatMap((m) => fileFacts(m, []).entities.map((e) => String(e.id))),
    );
    const away = [...new Set(edges.map((edge) => edge.to_id))].filter((id) => !known.has(id)).sort(comparePy);
    await this.graph.read(async (store, ns) => {
      const current = new Set([...(await currentVersions(store, ns, context)).values()].flat());
      for (const row of await ops.nodesWhere(store, ns, L_EVIDENCE, "target_id", away)) {
        if (current.has(String(row.source_version))) known.add(String(row.target_id));
      }
    });
    return edges.filter((edge) => known.has(edge.to_id));
  }

  /**
   * Write each file whose facts or text changed, as a replacement of its source, and skip the rest.
   *
   * @param facts (readonly (readonly [FileModel, FileFacts])[]): each parsed file with the facts it states.
   * @param gone (Map<string, string>): by file entity id, the paths this run did not find; a file that takes over such an entity, as after a rename that changes only letter case, retires the old path's source.
   * @param out (RunOutput): the run's file statuses, warnings, and skipped files, appended to.
   * @return (Promise<void>): nothing.
   */
  private async write(
    facts: readonly (readonly [FileModel, FileFacts])[],
    gone: Map<string, string>,
    out: RunOutput,
  ): Promise<void> {
    const { files, warnings, skipped } = out;
    const ids = facts.map(([model]) => model.id);
    const stored = await this.graph.read((store, ns) => ops.nodesById(store, ns, L_ENTITY, ids));
    const versions = await this.graph.read((store, ns) =>
      currentVersions(
        store,
        ns,
        facts.map(([model]) => model.source.source_id),
      ),
    );
    const unfinished = new Set(await this.unfinished());
    const same = new Set(
      facts
        .filter(([{ id, source }, fact]) => {
          const props = stored.get(id);
          const current = versions.get(source.source_id) ?? [];
          return (
            !unfinished.has(source.source_id) &&
            current.length === 1 &&
            current[0] === sourceVersionId(source.source_id, textDigest(source.text)) &&
            props !== undefined &&
            decodeEntity(props).properties.digest === fact.entities[0]!.properties.digest
          );
        })
        .map(([model]) => model.source.source_id),
    );
    const lost = await this.graph.read((store, ns) => lostEdges(store, ns, facts, stored, same));
    for (const path of lost.keys()) same.delete(path);
    const returning = new Set([...lost.values()].flatMap((ids) => [...ids]));
    await this.claim([...same].flatMap((path) => versions.get(path)!));
    const changed = facts.map(([model]) => model.source.source_id).filter((path) => !same.has(path));
    await this.graph.read((store, ns) => heldSources(store, ns, changed));
    const restored = facts.filter(([model]) => returning.has(model.id));
    for (const [model, fact] of [...facts.filter(([model]) => !returning.has(model.id)), ...restored]) {
      const source = model.source;
      const path = source.source_id;
      const current = versions.get(path) ?? [];
      const counts = { entities: fact.entities.length, relations: fact.relations.length };
      if (same.has(path)) {
        files.push({
          path,
          status: "unchanged",
          language: source.language,
          source_version: current[0]!,
          ...counts,
          source_diff: null,
        });
        continue;
      }
      for (const rel of fact.relations) {
        const key = LAPSING[rel.type];
        if (key !== undefined) rel.properties[key] ??= null;
      }
      const result = await unlessTaken(
        path,
        skipped,
        this.insert.apply(
          parseOrThrow(Extraction, fact, "facts"),
          {
            source_id: path,
            parsed_text: source.text,
            media_type: "text/plain",
            metadata: { language: source.language },
            default_event_time: null,
            warnings: [],
            replace_source: true,
            restated: true,
            stopped: unfinished.has(path),
          },
          null,
          null,
          null,
          null,
          false,
          null,
          true,
          (tx) => requireOwn(tx, this.graph.namespace, path),
        ),
      );
      if (result === null) continue;
      files.push({
        path,
        status: current.length ? "updated" : "added",
        language: source.language,
        source_version: result.source_version,
        ...counts,
        source_diff: result.source_diff,
      });
      const notes = result.warnings.filter((w) => w.code !== "placeholder_created");
      warnings.push(...retiredNotes(path, notes, result.source_diff?.retired.length ?? 0, "no longer states them"));
      const old = gone.get(model.id);
      if (old !== undefined) {
        gone.delete(model.id);
        await this.remove([old], out);
      }
    }
  }

  /**
   * Record each HEAD commit of the roots, unless a file indexed or indexable under it differs, as a new version.
   *
   * @param models (readonly FileModel[]): the files this run indexed.
   * @param commits (readonly ([string, Set<string>, string[]] | null)[]): per root, its HEAD commit, the paths that match it, and the paths deleted from it, or null outside git.
   * @param patterns (string[]): the run's extra ignore patterns.
   * @return (Promise<void>): nothing; at_commit reads the newest version of a commit's source as the commit's known_at.
   */
  private async mark(
    models: readonly FileModel[],
    commits: readonly ([string, Set<string>, string[]] | null)[],
    patterns: string[],
  ): Promise<void> {
    const dirty = new Set(
      models.flatMap((m) => {
        const stamp = commits[m.source.root];
        return stamp && !stamp[1].has(m.source.path) ? [stamp[0]] : [];
      }),
    );
    const rules = parseRules(patterns.join("\n"), "");
    for (const stamp of commits) {
      for (const path of stamp?.[2] ?? []) {
        const parts = path.split("/");
        const kept = !parts.some((_, i) => ignored(rules, parts.slice(0, i + 1).join("/"), i < parts.length - 1));
        if (stamp && kept && languageFor(parts.at(-1)!) !== null) dirty.add(stamp[0]);
      }
    }
    const shas = new Set(commits.flatMap((stamp) => (stamp && !dirty.has(stamp[0]) ? [stamp[0]] : [])));
    for (const sha of [...shas].sort(comparePy)) {
      await this.insert.apply(
        parseOrThrow(Extraction, {}, "facts"),
        {
          source_id: COMMIT_SOURCE + sha,
          parsed_text: now().toISOString(),
          media_type: "text/plain",
          metadata: { commit: sha },
          default_event_time: null,
          warnings: [],
          replace_source: true,
        },
        null,
        null,
        null,
        null,
      );
    }
  }

  /**
   * Retire the sources of indexed files that are gone, linked or left unlinked by a stopped run, keeping one that another insert wrote to.
   *
   * @param paths (string[]): the source ids.
   * @param out (RunOutput): the run's file statuses, warnings, and skipped files, appended to.
   * @return (Promise<void>): nothing.
   */
  private async remove(paths: string[], { files, warnings, skipped }: RunOutput): Promise<void> {
    const [held, taken] = await this.graph.read(async (store, ns) => {
      const cur = await heldSources(store, ns, paths);
      const ids = [...cur];
      return [cur, new Set(ids.length ? await takenSources(store, ns, ids, "source_id", ids) : [])] as const;
    });
    const { contradiction, caps } = this.graph.contradictionFor(null, this.graph.schema);
    const settle = contradiction === "supersede" ? caps : null;
    for (const path of paths) {
      if (!held.has(path)) continue;
      if (taken.has(path)) {
        skipped.push(takenSkip(path));
        continue;
      }
      const at = now();
      const removed = await unlessTaken(
        path,
        skipped,
        this.graph.write(async (tx, ns) => {
          await ops.lockKeys(tx, ns, [sourceNodeId(path)]);
          await requireOwn(tx, ns, path);
          return ops.removeSource(tx, ns, path, at, at, settle, true, new Set(), true);
        }),
      );
      if (removed === null) continue;
      const [retired, notes] = removed;
      files.push({
        path,
        status: "removed",
        language: null,
        source_version: null,
        entities: 0,
        relations: 0,
        source_diff: { kept: [], added: [], retired },
      });
      const sourced = notes.map((w) => ({ ...w, source_id: path }));
      warnings.push(...retiredNotes(path, sourced, retired.length, "was removed"));
    }
  }
}

countMethods(Code, "code");
