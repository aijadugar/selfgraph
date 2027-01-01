import type { z } from "zod";
import type { CypherLimits } from "./internal/cypherGuard.js";
import type { CypherResult, CypherRow, Extraction, InsertWarning, JsonValue, ParsedDocument } from "./models.js";

export type Props = Record<string, unknown>;

export interface EdgeRow {
  props: Props;
  from_id: string;
  to_id: string;
  type: string;
}

export const DEFAULT_MATCH_LIMIT = 1000;

export interface MatchNodesOptions {
  equals?: Props | null;
  any_of?: Record<string, readonly unknown[]> | null;
  skip?: number;
  limit?: number;
  id_gt?: string | null;
}

export interface StorePlan {
  relation: boolean;
  where: [alias: string, field: string, op: string, value: string | string[]][];
  select: [alias: string, field: string][];
  order_by: [alias: string, field: string, descending: boolean][];
  limit: number;
}

export type NodeRow = readonly [id: string, props: Props];

export type EdgeWrite = readonly [type: string, fromId: string, toId: string, props: Props];

export interface UpsertNodeOptions {
  extra_label?: string | null;
}

export interface MatchEdgesOptions {
  from_label: string;
  to_label?: string | null;
  type?: string | null;
  from_id?: string | null;
  to_id?: string | null;
  from_in?: readonly string[] | null;
  to_in?: readonly string[] | null;
  current_only?: boolean;
  equals?: Props | null;
  skip?: number;
  limit?: number;
  id_gt?: string | null;
}

export interface CountEdgesOptions {
  current_only?: boolean;
}

export interface LLMClient {
  /**
   * Return structured output for one prompt. Extraction calls this once per pass for each chunk (entities, relations, preferences, decisions), each with a different output schema, so the reply must match the schema it is given; a mismatch throws ExtractionError naming the pass.
   *
   * See also the public EntitiesOut, RelationsOut, PreferencesOut, and DecisionsOut extraction models, SameEntity for entity resolution, and Verdict for contradiction judging.
   *
   * @param args ({ system: string; user: string; output: z.ZodType<T> }): the system prompt, the user prompt, and the zod schema the reply must parse with, such as one with a "relations" array.
   * @return (T): a value the output schema accepts.
   */
  generate<T>(args: { system: string; user: string; output: z.ZodType<T> }): Promise<T>;
}

export interface Extractor {
  extract(document: ParsedDocument): Promise<Extraction>;
  tier?: string;
  /**
   * Return and clear warnings from the last extract call.
   *
   * @return (InsertWarning[]): the warnings.
   */
  popWarnings?(): InsertWarning[];
}

export type EmbeddingVectors = number[][];
export type RerankScores = number[];

export interface Embedder {
  model?: string;
  /**
   * Return one vector per text, in order, all of one length.
   *
   * @param texts (string[]): the texts to embed.
   * @return (number[][]): the vectors.
   */
  embed(texts: string[]): Promise<EmbeddingVectors>;
}

export interface Reranker {
  /**
   * Return one relevance score per context record text, in order, higher first.
   *
   * @param query (string): the retrieve query.
   * @param texts (string[]): the context records' texts.
   * @return (number[]): the scores.
   */
  score(query: string, texts: string[]): Promise<RerankScores>;
}

export interface Provider extends LLMClient, Embedder {
  /**
   * Return one finite score per text in input order, with higher scores ranked first.
   *
   * @param query (string): the query.
   * @param texts (string[]): the candidate texts.
   * @return (Promise<RerankScores>): the scores.
   */
  rerank(query: string, texts: string[]): Promise<RerankScores>;
}

/** One chunk of a store's word index: its number, id, and source version, the digests of its section with its text, of the passage as quoted, and of its text, and its token count. */
export interface PassageRow {
  no: number;
  id: string;
  version: string;
  identity: string;
  quoted: string;
  body: string;
  length: number;
}

/** The indexed chunks by number, with the measures retrieval takes of them once for each read of the rows. */
export class PassageRows extends Map<number, PassageRow> {
  corpus?: PassageCorpus;
  /** Whether most chunks the index held then are of other namespaces or replaced versions. */
  others = false;
}

/** How many distinct passages there are and their total length, the chunks that repeat an earlier one, and for each chunk whose text another one has, all chunks with that text. */
export interface PassageCorpus {
  n: number;
  total: number;
  repeats: Set<number>;
  twins: Map<number, number[]>;
}

/** Where each query stem stands: by stem, the chunks that hold it, with its first position and its count there. */
export type PassageStems = Map<string, Map<number, [first: number, count: number]>>;

export type PassageIndex = [rows: PassageRows, held: PassageStems];

/** Where the words of a namespace's passages are read from: a store that keeps a word index, or a scan. */
export interface PassageSource {
  passageIndex(ns: string, words: readonly string[]): Promise<PassageIndex | null>;
  passageOrders(chunks: readonly number[]): Promise<Map<number, Uint32Array>>;
  passageHolders(ns: string, names: readonly string[][], most: number): Promise<Array<Set<number>>>;
}

export interface AnswerVocabulary {
  types: Array<[string, unknown]>;
  relation_types: string[];
  keys: string[];
}

export interface GraphPrimitives {
  readonly parallelReads?: number;
  /**
   * Run a single Cypher statement and return its rows, stopping it at the timeout or row cap the store supports.
   *
   * @param query (string): the Cypher statement.
   * @param params (Record<string, JsonValue> | null): the query parameters.
   * @param limits (CypherLimits): timeout, the seconds it may run, and max_rows, the most rows it may return.
   * @return (Promise<CypherResult>): the rows.
   */
  runCypher(query: string, params?: Record<string, JsonValue> | null, limits?: CypherLimits): Promise<CypherResult>;
  getNode(ns: string, label: string, id: string): Promise<Props | null>;
  nodeExists(ns: string, label: string, id: string): Promise<boolean>;
  /**
   * Take a write lock on a node so concurrent read-modify-write updates serialize; a no-op on auto-commit stores.
   *
   * @param ns (string): the namespace.
   * @param label (string): the node label.
   * @param id (string): the node id.
   */
  lockNode(ns: string, label: string, id: string): Promise<void>;
  lockAndGetNode?(ns: string, label: string, id: string): Promise<Props | null>;
  lockNodes?(ns: string, label: string, ids: readonly string[]): Promise<void>;
  lockKeys?(ns: string, keys: readonly string[]): Promise<void>;
  readonly lockRefreshesReads?: boolean;
  readonly isolatesProcesses?: boolean;
  readonly waitsForWriters?: boolean;
  upsertNode(ns: string, label: string, id: string, props: Props, options?: UpsertNodeOptions): Promise<void>;
  /**
   * Merge many nodes of one label by id and set their properties, optionally adding a second label to each.
   *
   * @param ns (string): the namespace.
   * @param label (string): the primary label matched on.
   * @param rows (readonly NodeRow[]): (node id, properties) pairs.
   * @param options (UpsertNodeOptions): an additional label for every node.
   */
  upsertNodes(ns: string, label: string, rows: readonly NodeRow[], options?: UpsertNodeOptions): Promise<void>;
  /**
   * Upsert nodes the caller read as absent, for a store that can skip work for absent nodes.
   * @param ns (string): the namespace.
   * @param label (string): the primary label matched on.
   * @param rows (readonly NodeRow[]): (node id, properties) pairs.
   * @param options (UpsertNodeOptions): an additional label for every node.
   */
  upsertNewNodes?(ns: string, label: string, rows: readonly NodeRow[], options?: UpsertNodeOptions): Promise<void>;
  /**
   * Merge many nodes of one label in one call, given by the second label each takes, for a store that keeps no second label.
   * @param ns (string): the namespace.
   * @param label (string): the primary label matched on.
   * @param byType (ReadonlyMap<string, readonly NodeRow[]>): (node id, properties) pairs by second label.
   */
  upsertTypedNodes?(ns: string, label: string, byType: ReadonlyMap<string, readonly NodeRow[]>): Promise<void>;
  /**
   * Keep the running transaction's writes until it ends and commit them together, for a store that commits each statement on its own. Reads until then see the graph as it was, so only a write that reads nothing it wrote may ask for this.
   */
  holdWrites?(): void;
  /**
   * Run reads that all see one committed state, with writers held or isolated until they end. exportSnapshot refuses a store without it.
   *
   * @param fn ((reader: GraphPrimitives) => Promise<T>): the reads, on the store to read from.
   * @return (T): their result.
   */
  readSnapshot?<T>(fn: (reader: GraphPrimitives) => Promise<T>): Promise<T>;
  removeNodeLabel(ns: string, label: string, id: string, dropLabel: string): Promise<void>;
  matchNodes(ns: string, label: string, options?: MatchNodesOptions): Promise<Props[]>;
  countNodesInNs(ns: string, label: string): Promise<number>;
  countEdgeVersionsInNs(ns: string): Promise<[string, string, boolean, number][]>;
  /**
   * Count the nodes of a label in each namespace.
   *
   * @param label (string): the node label.
   * @return (Map<string, number>): the count per namespace, for namespaces holding any.
   */
  countNodesByNs(label: string): Promise<Map<string, number>>;
  deleteNode(ns: string, label: string, id: string): Promise<void>;
  /**
   * Detach-delete many nodes of a label by id; unknown ids are skipped.
   *
   * @param ns (string): the namespace.
   * @param label (string): the node label.
   * @param ids (readonly string[]): the node ids.
   */
  deleteNodes(ns: string, label: string, ids: readonly string[]): Promise<void>;
  /**
   * Detach-delete the nodes of a label matching exact property values.
   *
   * @param ns (string): the namespace.
   * @param label (string): the node label.
   * @param equals (Props): property name to required value.
   * @return (number): the number of nodes deleted.
   */
  deleteNodesBy(ns: string, label: string, equals: Props): Promise<number>;
  deleteNamespaceNodes?(ns: string, labels: readonly string[]): Promise<Map<string, number>>;
  createEdge(
    ns: string,
    type: string,
    fromLabel: string,
    fromId: string,
    toLabel: string,
    toId: string,
    props: Props,
  ): Promise<boolean>;
  /**
   * Create or update many directed typed edges between existing nodes, skipping rows with a missing endpoint.
   *
   * @param ns (string): the namespace.
   * @param fromLabel (string): the source node label.
   * @param toLabel (string): the destination node label.
   * @param rows (readonly EdgeWrite[]): (edge type, source id, destination id, properties) rows.
   */
  createEdges(ns: string, fromLabel: string, toLabel: string, rows: readonly EdgeWrite[]): Promise<void>;
  getCurrentEdge(ns: string, id: string): Promise<EdgeRow | null>;
  listEdgeVersions(ns: string, id: string): Promise<EdgeRow[]>;
  updateCurrentEdge(ns: string, id: string, props: Props): Promise<void>;
  /** Delete every version of an edge by id, or only the given revisions, which keeps its key. */
  deleteEdges(ns: string, id: string, revisions?: readonly number[]): Promise<number>;
  deleteEdgesFrom?(ns: string, ids: readonly string[], sources: readonly string[]): Promise<number>;
  matchEdges(ns: string, options: MatchEdgesOptions): Promise<EdgeRow[]>;
  /**
   * Yield every node of one label in id order, for a store that reads them in one query instead of one per page.
   *
   * @param ns (string): the namespace.
   * @param label (string): the node label.
   * @param page (number): the most rows per page.
   * @return (AsyncIterable<Props[]>): each non-empty page of node properties.
   */
  iterNodes?(ns: string, label: string, page?: number): AsyncIterable<Props[]>;
  /**
   * Yield every edge between two labels in matchEdges id order, for a store that reads them in one query.
   *
   * @param ns (string): the namespace.
   * @param options (Pick<MatchEdgesOptions, "from_label" | "to_label" | "current_only">): the labels, and true for current versions only.
   * @param page (number): the most rows per page.
   * @return (AsyncIterable<EdgeRow[]>): each non-empty page of edge rows.
   */
  iterEdges?(
    ns: string,
    options: Pick<MatchEdgesOptions, "from_label" | "to_label" | "current_only">,
    page?: number,
  ): AsyncIterable<EdgeRow[]>;
  /**
   * Count the edges between two node labels in each namespace.
   *
   * @param fromLabel (string): the source node label.
   * @param toLabel (string): the destination node label.
   * @param options (CountEdgesOptions): current_only counts only current versions.
   * @return (Map<string, number>): the count per namespace, for namespaces holding any.
   */
  countEdgesByNs(fromLabel: string, toLabel: string, options?: CountEdgesOptions): Promise<Map<string, number>>;
  childNodes(ns: string, parentLabel: string, parentId: string, edgeType: string, childLabel: string): Promise<Props[]>;
  deleteEdgesTouchingByType(ns: string, label: string, id: string, type: string): Promise<void>;
  /**
   * Reject node upserts that exceed a store size limit, before any prior state is mutated.
   *
   * @param ns (string): the namespace.
   * @param label (string): the node label.
   * @param rows (readonly NodeRow[]): the rows, as upsertNodes takes them.
   */
  checkNodeWrites?(ns: string, label: string, rows: readonly NodeRow[]): void;
  /**
   * Reject edge writes that exceed a store size limit, before any prior state is mutated.
   *
   * @param ns (string): the namespace.
   * @param fromLabel (string): the source node label.
   * @param toLabel (string): the destination node label.
   * @param rows (readonly EdgeWrite[]): the rows, as createEdges takes them.
   */
  checkEdgeWrites?(ns: string, fromLabel: string, toLabel: string, rows: readonly EdgeWrite[]): void;
  /**
   * Read the entities sharing a match key with some keys from a key index, for a store that keeps one.
   *
   * @param ns (string): the namespace.
   * @param keys (Iterable<string>): the match keys, as lookupKeys derives them.
   * @return (Props[]): the matching entities' properties.
   */
  entitiesMatching?(ns: string, keys: Iterable<string>): Promise<Props[]>;
  /**
   * Render a resolved query plan in the store's dialect and run it, for a store that can serve graph.query.
   *
   * @param ns (string): the namespace.
   * @param plan (StorePlan): the plan.
   * @return ([string, Props, CypherRow[]]): the query, its parameters, and the rows, keyed c0, c1, ... as selected.
   */
  readPlan?(ns: string, plan: StorePlan): Promise<[string, Props, CypherRow[]]>;
  /**
   * Read the entities whose names hold one of some query words, for a store that cannot list every entity.
   *
   * @param ns (string): the namespace.
   * @param terms (readonly string[]): the query words, sorted.
   * @return (Props[]): the candidate entities' properties, which retrieve and search rank with BM25.
   */
  seedCandidates?(ns: string, terms: readonly string[]): Promise<Props[]>;
  /**
   * Read the entities holding any, or every, of some answerKeys keys from an answer-key index, for a store that keeps one.
   *
   * @param ns (string): the namespace.
   * @param keys (string[]): the keys.
   * @param every (boolean): keep only the entities holding every key.
   * @return (Props[]): the entities' properties.
   */
  answerCandidates?(ns: string, keys: string[], every: boolean): Promise<Props[]>;
  /**
   * Read the chunks of the source versions no newer one replaced, and where some word stems stand in them, for a store that keeps a word index.
   *
   * @param ns (string): the namespace.
   * @param words (readonly string[]): the word stems.
   * @return (PassageIndex | null): the chunks and the counts, or null when the index is missing or stale.
   */
  passageIndex?(ns: string, words: readonly string[]): Promise<PassageIndex | null>;
  /**
   * List the sources of some facts and entities whose evidence is current or outlived its source version, for a store that can answer without returning the evidence.
   *
   * @param ns (string): the namespace.
   * @param ids (readonly string[]): the entity, relation, preference, and decision ids.
   * @param unlisted (readonly string[]): the source versions that mark evidence without a source.
   * @return (Map<string, Set<string>>): the source ids of each id that has such evidence.
   */
  evidenceSources?(ns: string, ids: readonly string[], unlisted: readonly string[]): Promise<Map<string, Set<string>>>;
  /**
   * Count the current relations of some entities, for a store that can stop at a limit.
   *
   * @param ns (string): the namespace.
   * @param ids (readonly string[]): the entity ids.
   * @param most (number): stop counting an entity's outgoing or incoming relations here.
   * @return (Map<string, number>): the count of each entity, exact when it is below most.
   */
  relationCounts?(ns: string, ids: readonly string[], most: number): Promise<Map<string, number>>;
  /**
   * Read the stem order of some chunks, for a store that has passageIndex.
   *
   * @param chunks (readonly number[]): the chunk numbers, from passageIndex.
   * @return (Map<number, Uint32Array>): each chunk's stem ids in text order, as passageWords gives them.
   */
  passageOrders?(chunks: readonly number[]): Promise<Map<number, Uint32Array>>;
  /**
   * Find the chunks that hold every word of a name, for a store that has passageIndex.
   *
   * @param ns (string): the namespace.
   * @param names (readonly string[][]): each name's word stems, at least one.
   * @param most (number): a name's chunks may be cut after one more than this.
   * @return (Set<number>[]): the current chunk numbers per name.
   */
  passageHolders?(ns: string, names: readonly string[][], most: number): Promise<Array<Set<number>>>;
  /**
   * Read the distinct entity types, current relation types, and property keys of a namespace, for a store that has answerCandidates.
   *
   * @param ns (string): the namespace.
   * @return (AnswerVocabulary): the types with their placeholder flag, the relation types, and the property keys.
   */
  answerVocabulary?(ns: string): Promise<AnswerVocabulary>;
  /**
   * Read the entities whose properties may hold every spelling of some list, for a store that has
   * answerCandidates. Without it every entity is read.
   *
   * @param ns (string): the namespace.
   * @param spellings (string[][]): lists of folded word starts.
   * @return (Props[]): the entities' properties.
   */
  valueCandidates?(ns: string, spellings: string[][]): Promise<Props[]>;
  /**
   * List the CREATE INDEX that each display column a name lookup reads needs, for a store whose lookups scan without one.
   *
   * @return (string[]): one statement per column that lacks the index.
   */
  missingNameIndexes?(): Promise<string[]>;
  /**
   * Report which of some node ids exist under one label, for a store that seeks many ids in one read.
   * @param ns (string): the namespace.
   * @param label (string): the node label.
   * @param ids (readonly string[]): the node ids.
   * @return (Set<string>): the ids nodeExists would report present.
   */
  nodesExist?(ns: string, label: string, ids: readonly string[]): Promise<Set<string>>;
  /**
   * Read every version of some edges by edge id, for a store that seeks edges by id cheaply; null asks the caller to read them another way.
   *
   * @param ns (string): the namespace.
   * @param fromLabel (string | null): the source node label the edges must have, or null for any.
   * @param toLabel (string | null): the destination node label the edges must have, or null for any.
   * @param ids (readonly string[]): the edge ids.
   * @return (EdgeRow[] | null): the edge rows, grouped by id in the order given, or null.
   */
  edgeVersions?(
    ns: string,
    fromLabel: string | null,
    toLabel: string | null,
    ids: readonly string[],
  ): Promise<EdgeRow[] | null>;
  /**
   * Read the child nodes of many parents along one edge type, for a store that reads them in batches.
   *
   * @param ns (string): the namespace.
   * @param parentLabel (string): the parents' label.
   * @param parentIds (readonly string[]): the parent ids.
   * @param edgeType (string): the edge type from parent to child.
   * @param childLabel (string): the children's label.
   * @return (Map<string, Props[]>): each parent's children's properties, by parent id, for parents with any.
   */
  childrenOf?(
    ns: string,
    parentLabel: string,
    parentIds: readonly string[],
    edgeType: string,
    childLabel: string,
  ): Promise<Map<string, Props[]>>;
}

export interface GraphStore extends GraphPrimitives {
  /** Create the id constraints and any indexes the store needs. */
  initialize(): Promise<void>;
  /**
   * Group writes all-or-nothing, committing on success and rolling back on throw; auto-commit stores apply each write as it runs.
   *
   * @param fn ((tx: GraphPrimitives) => Promise<T>): the writes to run.
   * @return (T): the result of fn.
   */
  transaction<T>(fn: (tx: GraphPrimitives) => Promise<T>): Promise<T>;
  /** Release the connection lease a read scope took when its first statement pinned the connection. */
  releaseRead?(): void;
  close?(): Promise<void>;
}

type RequiredStoreMethod = {
  [K in keyof GraphStore]-?: Record<string, never> extends Pick<GraphStore, K> ? never : K;
}[keyof GraphStore];

export const STORE_METHODS = Object.keys({
  runCypher: true,
  getNode: true,
  nodeExists: true,
  lockNode: true,
  upsertNode: true,
  upsertNodes: true,
  removeNodeLabel: true,
  matchNodes: true,
  countNodesInNs: true,
  countEdgeVersionsInNs: true,
  countNodesByNs: true,
  deleteNode: true,
  deleteNodes: true,
  deleteNodesBy: true,
  createEdge: true,
  createEdges: true,
  getCurrentEdge: true,
  listEdgeVersions: true,
  updateCurrentEdge: true,
  deleteEdges: true,
  matchEdges: true,
  countEdgesByNs: true,
  childNodes: true,
  deleteEdgesTouchingByType: true,
  initialize: true,
  transaction: true,
} satisfies Record<RequiredStoreMethod, true>) as RequiredStoreMethod[];
