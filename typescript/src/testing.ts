import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { z } from "zod";
import { StoreError } from "./errors.js";
import { isPlainObject } from "./internal/py.js";
import { toJsonable } from "./output.js";
import type { GraphStore, LLMClient, MatchEdgesOptions, Props } from "./protocols.js";

export { resetClock } from "./internal/time.js";

export type StoreFactory = () => GraphStore | Promise<GraphStore>;

type ContractCase = (store: GraphStore, ns: string) => Promise<void>;

/**
 * Build node properties keyed by their id.
 *
 * @param id (string): the node id.
 * @param props (Props): the other properties.
 * @return (Props): the properties.
 */
const node = (id: string, props: Props = {}): Props => ({ id, ...props });

/**
 * Build the properties of one current edge version.
 *
 * @param id (string): the edge id.
 * @param revision (number): the version number.
 * @param props (Props): the other properties.
 * @return (Props): the properties.
 */
const edge = (id: string, revision = 1, props: Props = {}): Props => ({ id, revision, is_current: true, ...props });

/**
 * Drop the namespace key a store may keep on a node or edge.
 *
 * @param props (Props | null | undefined): the stored properties.
 * @return (Props | null): the properties without ns.
 */
const own = (props: Props | null | undefined): Props | null => {
  if (!props) return null;
  const { ns: _ns, ...rest } = props;
  return rest;
};

/**
 * Read the sorted ids of node rows.
 *
 * @param rows (Promise<Props[]>): the pending read.
 * @return (Promise<string[]>): the ids.
 */
const ids = async (rows: Promise<Props[]>): Promise<string[]> => (await rows).map((row) => String(row.id)).sort();

/**
 * Read the sorted ids of the edges a filter matches.
 *
 * @param store (GraphStore): the store under test.
 * @param ns (string): the namespace.
 * @param filters (Partial<MatchEdgesOptions>): the filters.
 * @return (Promise<string[]>): the edge ids.
 */
const edgeIds = async (store: GraphStore, ns: string, filters: Partial<MatchEdgesOptions> = {}): Promise<string[]> =>
  (await store.matchEdges(ns, { from_label: "Item", ...filters })).map((e) => String(e.props.id)).sort();

/**
 * Write nodes a, b and c with edges a-KNOWS->b, a-LIKES->c and b-KNOWS->c.
 *
 * @param store (GraphStore): the store under test.
 * @param ns (string): the namespace.
 * @return (Promise<void>): resolves once written.
 */
const triangle = async (store: GraphStore, ns: string): Promise<void> => {
  await store.upsertNodes(
    ns,
    "Item",
    ["a", "b", "c"].map((id) => [id, node(id)] as const),
  );
  await store.createEdges(ns, "Item", "Item", [
    ["KNOWS", "a", "b", edge("ab", 1, { w: 1 })],
    ["LIKES", "a", "c", edge("ac", 1, { w: 2 })],
    ["KNOWS", "b", "c", edge("bc", 1, { w: 1 })],
  ]);
};

/**
 * Write five nodes n0 to n4 whose kind alternates between a and b.
 *
 * @param store (GraphStore): the store under test.
 * @param ns (string): the namespace.
 * @return (Promise<void>): resolves once written.
 */
const five = (store: GraphStore, ns: string): Promise<void> =>
  store.upsertNodes(
    ns,
    "Item",
    [0, 1, 2, 3, 4].map((i) => [`n${i}`, node(`n${i}`, { kind: "ab"[i % 2] })] as const),
  );

const CASES: Record<string, ContractCase> = {
  nodes_round_trip: async (store, ns) => {
    strictEqual(await store.getNode(ns, "Item", "a"), null);
    strictEqual(await store.nodeExists(ns, "Item", "a"), false);
    await store.upsertNode(ns, "Item", "a", node("a", { name: "A", n: 1 }));
    await store.upsertNode(ns, "Item", "a", node("a", { name: "A", n: 2 }));
    deepStrictEqual(own(await store.getNode(ns, "Item", "a")), node("a", { name: "A", n: 2 }));
    strictEqual(await store.nodeExists(ns, "Item", "a"), true);
    strictEqual(await store.getNode(ns, "Other", "a"), null);
  },
  namespaces_are_isolated: async (store, ns) => {
    const other = `${ns}_other`;
    await store.upsertNode(ns, "Item", "a", node("a", { name: "mine" }));
    await store.upsertNode(other, "Item", "a", node("a", { name: "theirs" }));
    strictEqual((await store.getNode(ns, "Item", "a"))?.name, "mine");
    const counts = await store.countNodesByNs("Item");
    deepStrictEqual([counts.get(ns), counts.get(other)], [1, 1]);
  },
  match_nodes_filters_and_pages: async (store, ns) => {
    await five(store, ns);
    deepStrictEqual(await ids(store.matchNodes(ns, "Item", { equals: { kind: "a" } })), ["n0", "n2", "n4"]);
    deepStrictEqual(await ids(store.matchNodes(ns, "Item", { any_of: { kind: ["b"] } })), ["n1", "n3"]);
    const page = await store.matchNodes(ns, "Item", { skip: 1, limit: 2 });
    deepStrictEqual(
      page.map((row) => row.id),
      ["n1", "n2"],
    );
    deepStrictEqual(await ids(store.matchNodes(ns, "Item", { id_gt: "n2" })), ["n3", "n4"]);
  },
  deletes_remove_only_the_named_nodes: async (store, ns) => {
    await five(store, ns);
    await store.deleteNode(ns, "Item", "n0");
    await store.deleteNodes(ns, "Item", ["n1", "missing"]);
    strictEqual(await store.deleteNodesBy(ns, "Item", { kind: "b" }), 1);
    deepStrictEqual(await ids(store.matchNodes(ns, "Item")), ["n2", "n4"]);
  },
  extra_labels_keep_the_node: async (store, ns) => {
    await store.upsertNode(ns, "Item", "a", node("a"), { extra_label: "Person" });
    await store.removeNodeLabel(ns, "Item", "a", "Person");
    deepStrictEqual(own(await store.getNode(ns, "Item", "a")), node("a"));
  },
  edges_need_both_endpoints: async (store, ns) => {
    await store.upsertNodes(ns, "Item", [
      ["a", node("a")],
      ["b", node("b")],
    ]);
    strictEqual(await store.createEdge(ns, "KNOWS", "Item", "a", "Item", "zz", edge("az")), false);
    strictEqual(await store.createEdge(ns, "KNOWS", "Item", "a", "Item", "b", edge("ab", 1, { w: 1 })), true);
    const rows = await store.matchEdges(ns, { from_label: "Item" });
    deepStrictEqual(
      rows.map((e) => [own(e.props), e.from_id, e.to_id, e.type]),
      [[edge("ab", 1, { w: 1 }), "a", "b", "KNOWS"]],
    );
    await store.createEdges(ns, "Item", "Item", [
      ["KNOWS", "b", "a", edge("ba")],
      ["KNOWS", "b", "zz", edge("bz")],
    ]);
    deepStrictEqual(await edgeIds(store, ns), ["ab", "ba"]);
  },
  match_edges_filters: async (store, ns) => {
    await triangle(store, ns);
    deepStrictEqual(await edgeIds(store, ns, { type: "KNOWS" }), ["ab", "bc"]);
    deepStrictEqual(await edgeIds(store, ns, { from_id: "a" }), ["ab", "ac"]);
    deepStrictEqual(await edgeIds(store, ns, { to_id: "c" }), ["ac", "bc"]);
    deepStrictEqual(await edgeIds(store, ns, { from_in: ["b", "c"] }), ["bc"]);
    deepStrictEqual(await edgeIds(store, ns, { to_in: ["b"] }), ["ab"]);
    deepStrictEqual(await edgeIds(store, ns, { equals: { w: 2 } }), ["ac"]);
    deepStrictEqual(await edgeIds(store, ns, { to_label: "Item", id_gt: "ab" }), ["ac", "bc"]);
  },
  edge_versions: async (store, ns) => {
    await store.upsertNodes(ns, "Item", [
      ["a", node("a")],
      ["b", node("b")],
    ]);
    await store.createEdge(ns, "KNOWS", "Item", "a", "Item", "b", edge("ab", 1, { w: 1 }));
    await store.updateCurrentEdge(ns, "ab", { is_current: false });
    await store.createEdge(ns, "KNOWS", "Item", "a", "Item", "b", edge("ab", 2, { w: 2 }));
    deepStrictEqual(own((await store.getCurrentEdge(ns, "ab"))?.props), edge("ab", 2, { w: 2 }));
    const revisions = async (): Promise<unknown[]> =>
      (await store.listEdgeVersions(ns, "ab")).map((e) => e.props.revision);
    deepStrictEqual(await revisions(), [1, 2]);
    const current = await store.matchEdges(ns, { from_label: "Item", current_only: true });
    deepStrictEqual(
      current.map((e) => e.props.revision),
      [2],
    );
    strictEqual((await store.countEdgesByNs("Item", "Item")).get(ns), 2);
    strictEqual((await store.countEdgesByNs("Item", "Item", { current_only: true })).get(ns), 1);
    strictEqual(await store.deleteEdges(ns, "ab", [1]), 1);
    deepStrictEqual(await revisions(), [2]);
    strictEqual(await store.deleteEdges(ns, "ab"), 1);
    strictEqual(await store.getCurrentEdge(ns, "ab"), null);
  },
  children_and_touching_edges: async (store, ns) => {
    await triangle(store, ns);
    deepStrictEqual(await ids(store.childNodes(ns, "Item", "a", "KNOWS", "Item")), ["b"]);
    await store.deleteEdgesTouchingByType(ns, "Item", "b", "KNOWS");
    deepStrictEqual(await edgeIds(store, ns), ["ac"]);
    deepStrictEqual(await ids(store.matchNodes(ns, "Item")), ["a", "b", "c"]);
  },
  deleting_a_node_drops_its_edges: async (store, ns) => {
    await triangle(store, ns);
    await store.deleteNode(ns, "Item", "b");
    deepStrictEqual(await edgeIds(store, ns), ["ac"]);
  },
  transactions_commit_on_exit: async (store, ns) => {
    await store.transaction(async (tx) => {
      await tx.upsertNode(ns, "Item", "a", node("a"));
      await tx.lockNode(ns, "Item", "a");
    });
    deepStrictEqual(own(await store.getNode(ns, "Item", "a")), node("a"));
  },
  a_closed_store_refuses_calls: async (store, ns) => {
    if (!store.close) return;
    await store.close();
    for (const call of [() => store.getNode(ns, "Item", "a"), () => store.upsertNode(ns, "Item", "a", node("a"))]) {
      const error = await call().then(
        () => null,
        (e: unknown) => e,
      );
      ok(error instanceof StoreError, "a closed store must throw StoreError with code store_closed");
      strictEqual(error.code, "store_closed");
    }
  },
};

/**
 * Open a store from the factory, run one case in a fresh namespace, and close the store.
 *
 * @param factory (StoreFactory): makes the store under test.
 * @param check (ContractCase): the contract case.
 * @return (Promise<void>): resolves when the case passes.
 */
async function runCase(factory: StoreFactory, check: ContractCase): Promise<void> {
  const store = await factory();
  try {
    await store.initialize();
    await check(store, `contract_${randomUUID().replaceAll("-", "").slice(0, 12)}`);
  } finally {
    await store.close?.();
  }
}

/**
 * Bind the GraphStore contract cases to a store factory, for a test runner to call one by one. Every built-in store passes these cases; a failed check throws an AssertionError.
 *
 * @param factory (StoreFactory): makes a fresh store, or a promise of one; each case opens and closes its own.
 * @return (Record<string, () => Promise<void>>): the cases by name, each a function that runs one case.
 */
export function storeContract(factory: StoreFactory): Record<string, () => Promise<void>> {
  return Object.fromEntries(Object.entries(CASES).map(([name, check]) => [name, () => runCase(factory, check)]));
}

export const WALL_CLOCK_FIELDS: ReadonlySet<string> = new Set([
  "at",
  "certified_at",
  "created_at",
  "deleted_at",
  "exported_at",
  "invalidated_at",
  "invalidated_known_at",
  "now",
  "relevance_at",
  "retired_at",
  "reverted_at",
  "until",
  "updated_at",
]);
const USER_FIELDS: ReadonlySet<string> = new Set(["properties", "metadata", "external_ids"]);

/**
 * An LLMClient for tests that returns prepared replies instead of calling a model. Each output schema SelfGraph asks for has one field, such as `entities` for the entities pass or `same` for entity resolution; the reply fills that field from `replies`, or with an empty array when it has none.
 */
export class FakeLLM implements LLMClient {
  readonly calls: { system: string; user: string }[] = [];

  /**
   * @param replies (Record<string, unknown>): the value of each output field, such as { entities: [{ type: "Person", name: "Ann" }] }.
   */
  constructor(readonly replies: Record<string, unknown> = {}) {}

  /**
   * Record the prompt and return the prepared reply for the output's fields.
   *
   * @param args ({ system: string; user: string; output: z.ZodType<T> }): the prompts and the schema the reply must parse with.
   * @return (Promise<T>): the reply.
   */
  async generate<T>({ system, user, output }: { system: string; user: string; output: z.ZodType<T> }): Promise<T> {
    this.calls.push({ system, user });
    const fields = Object.keys((output as unknown as { shape?: object }).shape ?? {});
    return output.parse(
      Object.fromEntries(fields.map((k) => [k, Object.hasOwn(this.replies, k) ? this.replies[k] : []])),
    );
  }
}

/**
 * Turn a result into JSON with every wall-clock field that has a value replaced by "<time>", for snapshot tests.
 *
 * @param value (unknown): a result, or arrays and objects of them.
 * @return (unknown): the JSON form of the value, with each key in WALL_CLOCK_FIELDS that is not null set to "<time>"; what you stored in properties, metadata, and external_ids stays as it is.
 */
export function scrubTimes(value: unknown): unknown {
  const json = toJsonable(value);
  if (Array.isArray(json)) return json.map(scrubTimes);
  if (!isPlainObject(json)) return json;
  return Object.fromEntries(
    Object.entries(json).map(([k, v]) => {
      if (WALL_CLOCK_FIELDS.has(k) && v !== null) return [k, "<time>"];
      return [k, USER_FIELDS.has(k) ? v : scrubTimes(v)];
    }),
  );
}
