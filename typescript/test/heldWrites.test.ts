import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { available } from "../src/code/parse.js";
import { KuzuStore, SelfGraph } from "../src/index.js";
import { HELD } from "../src/stores/kuzu.js";
import { tempDir, tempKuzu } from "./helpers.js";

describe("held Kuzu writes", () => {
  const limits = { ...HELD };
  afterEach(() => {
    Object.assign(HELD, limits);
  });
  const path = tempKuzu("sg-held-");
  const node = (id: string) => [id, { id, ns: "n" }] as const;

  it("commit together or not at all, and are not held inside another write group", async () => {
    const store = new KuzuStore(path);
    await store.initialize();
    const write = (ids: string[], fail = false) =>
      store.transaction(async (tx) => {
        tx.holdWrites?.();
        await tx.upsertNodes("n", "Chunk", ids.map(node));
        const rows = ids.slice(1).map((id) => ["NEXT", ids[0]!, id, { id: `e${id}`, ns: "n", revision: 1 }] as const);
        await tx.createEdges("n", "Chunk", "Chunk", rows);
        await tx.createEdges("n", "Chunk", "Chunk", rows.slice(0, 1));
        expect(await tx.nodeExists("n", "Chunk", ids[0]!)).toBe(false);
        if (fail) throw new Error("stopped");
      });
    await expect(write(["a", "b"], true)).rejects.toThrow("stopped");
    expect(await store.nodesExist("n", "Chunk", ["a", "b"])).toEqual(new Set());

    await expect(
      store.transaction(async (tx) => {
        tx.holdWrites?.();
        await tx.upsertNodes("n", "Chunk", [node("a")]);
        await tx.createEdges("n", "Chunk", "Chunk", [["X", "a", "a", { id: "x", ns: "n", revision: "one" }]]);
      }),
    ).rejects.toThrow("Kuzu query failed");
    expect(await store.nodeExists("n", "Chunk", "a")).toBe(false);

    await write(["a", "b", "c"]);
    expect(await store.nodesExist("n", "Chunk", ["a", "b", "c"])).toEqual(new Set(["a", "b", "c"]));
    expect(await store.matchEdges("n", { from_label: "Chunk", type: "NEXT" })).toHaveLength(2);

    await store.transaction(async (outer) => {
      await store.transaction(async (tx) => {
        tx.holdWrites?.();
        await tx.upsertNodes("n", "Chunk", [node("inner")]);
      });
      expect(await outer.nodeExists("n", "Chunk", "inner")).toBe(true);
    });
    await store.close();
  });

  const seeded = async () => {
    const store = new KuzuStore(tempKuzu("sg-held-seeded-"));
    await store.initialize();
    await store.upsertNodes("n", "Chunk", ["a", "b", "c"].map(node));
    const props = { id: "e", ns: "n", revision: 1, is_current: true, text: "stored" };
    await store.createEdges("n", "Chunk", "Chunk", [["NEXT", "a", "b", props]]);
    return store;
  };

  it("delete and change nothing when the group fails", async () => {
    const store = await seeded();
    const change = (fail: boolean) =>
      store.transaction(async (tx) => {
        tx.holdWrites!();
        await tx.updateCurrentEdge("n", "e", { text: "changed" });
        await tx.createEdge("n", "NEXT", "Chunk", "b", "Chunk", "a", { id: "new", ns: "n", revision: 1 });
        await tx.deleteNodes("n", "Chunk", ["c"]);
        await tx.upsertNodes("n", "Chunk", [node("d")]);
        await tx.deleteEdges("n", "e");
        if (fail) throw new Error("stopped");
      });
    const stored = async () => {
      const edges = await store.matchEdges("n", { from_label: "Chunk" });
      const nodes = await store.nodesExist("n", "Chunk", ["a", "b", "c", "d"]);
      return [[...nodes].sort(), Object.fromEntries(edges.map(({ props }) => [props.id, props.text ?? null]))];
    };
    await expect(change(true)).rejects.toThrow("stopped");
    expect(await stored()).toEqual([["a", "b", "c"], { e: "stored" }]);
    await change(false);
    expect(await stored()).toEqual([["a", "b", "d"], { new: null }]);
    await store.close();
  });

  it("run deletes and writes of one record in order, and an ordinary group finds an edge it just created", async () => {
    const store = await seeded();
    const props = { id: "x", ns: "n", revision: 1 };
    await store.transaction(async (tx) => {
      tx.holdWrites!();
      await tx.deleteNodes("n", "Chunk", ["c"]);
      await tx.upsertNodes("n", "Chunk", ["c", "d"].map(node));
      await tx.createEdge("n", "NEXT", "Chunk", "a", "Chunk", "b", props);
      await tx.createEdges("n", "Chunk", "Chunk", [["NEXT", "a", "b", { ...props, text: "again" }]]);
    });
    expect(await store.nodesExist("n", "Chunk", ["c", "d"])).toEqual(new Set(["c", "d"]));
    const edges = await store.matchEdges("n", { from_label: "Chunk", equals: { id: "x" } });
    expect(edges.map((edge) => edge.props.text)).toEqual(["again"]);
    await store.transaction(async (tx) => {
      tx.holdWrites!();
      for (const is_current of [true, null, false]) {
        const update = { id: "e", ns: "n", revision: 1, is_current, text: `text ${is_current}` };
        await tx.createEdges("n", "Chunk", "Chunk", [["NEXT", "a", "b", update]]);
      }
      for (const i of [0, 1, 2, 3, 4, 5, 6, 7]) {
        const nulls = { id: i & 4 ? "y" : null, revision: i & 2 ? 1 : null, is_current: i & 1 ? true : null };
        await tx.createEdges("n", "Chunk", "Chunk", [["NULLS", "a", "b", { ...nulls, ns: "n" }]]);
      }
    });
    expect(await store.matchEdges("n", { from_label: "Chunk", type: "NULLS" })).toHaveLength(7);
    const [last] = await store.matchEdges("n", { from_label: "Chunk", equals: { id: "e" } });
    expect(last!.props.text).toBe("text false");
    await store.transaction(async (tx) => {
      expect(await tx.edgeVersions?.("n", null, null, ["late"])).toEqual([]);
      await tx.createEdge("n", "NEXT", "Chunk", "a", "Chunk", "b", { ...props, id: "late" });
      expect(await tx.edgeVersions?.("n", null, null, ["late"])).toHaveLength(1);
    });
    await store.close();
  });

  it("lose and double nothing when writers of one group run together", async () => {
    const store = await seeded();
    const numbers = Array.from({ length: 60 }, (_, i) => i);
    HELD.bytes = 2000;
    await store.transaction(async (tx) => {
      tx.holdWrites!();
      const write = async (i: number) => {
        await tx.upsertNodes("n", "Chunk", [node(`x${i}`), node(`y${i}`)]);
        const shared = { id: `s${i % 5}`, ns: "n", revision: 1 };
        await tx.createEdges("n", "Chunk", "Chunk", [
          ["NEXT", `x${i}`, `y${i}`, { id: `e${i}`, ns: "n", revision: 1 }],
          ["NEXT", "a", "b", shared],
        ]);
        await tx.createEdge("n", "NEXT", "Chunk", "b", "Chunk", "c", { ...shared, id: `t${i % 5}` });
      };
      await Promise.all(numbers.map(write));
    });
    const ids = numbers.flatMap((i) => [`x${i}`, `y${i}`]);
    expect(await store.nodesExist("n", "Chunk", ids)).toEqual(new Set(ids));
    const edges = await store.matchEdges("n", { from_label: "Chunk", limit: 1000 });
    const shared = [0, 1, 2, 3, 4].flatMap((i) => [`s${i}`, `t${i}`]);
    expect(edges.map((edge) => edge.props.id).sort()).toEqual(["e", ...numbers.map((i) => `e${i}`), ...shared].sort());
    await store.close();
  });

  it("read by a property named like a write, and see what raw Cypher wrote", async () => {
    const store = await seeded();
    await store.upsertNodes("n", "Entity", [["t:a", { id: "t:a", ns: "n", type: "T", name: "a", SET: "one" }]]);
    await store.transaction(async (tx) => {
      tx.holdWrites!();
      for (const field of ["SET", "DELETE", "CREATE", "MERGE"]) {
        const plan = { relation: false, where: [], limit: 5 };
        const [, , rows] = await store.readPlan("n", {
          ...plan,
          select: [["a", field]],
          order_by: [["a", field, false]],
        });
        expect(rows).toHaveLength(1);
      }
      expect(await tx.edgeVersions?.("n", null, null, ["raw"])).toEqual([]);
      await tx.runCypher(
        "MATCH (a:N {pk: $a}), (b:N {pk: $b}) CREATE (a)-[:R {sid: 'raw', ns: 'n', etype: 'NEXT', revision: 1, doc: '{}'}]->(b) " +
          "CREATE (:E {pk: $k, src: $a})",
        { a: "n\x00a", b: "n\x00b", k: "n\x00raw" },
      );
      await tx.createEdges("n", "Chunk", "Chunk", [["NEXT", "a", "b", { id: "raw", ns: "n", revision: 1 }]]);
    });
    expect(await store.matchEdges("n", { from_label: "Chunk" })).toHaveLength(2);
    await store.close();
  });

  it.skipIf(!available("python"))("repair a file stopped between two parts when what it uses is gone", async () => {
    const root = tempDir("sg-held-code-");
    writeFileSync(join(root, "a.py"), "from b import two\n\ndef one():\n    return two()\n");
    writeFileSync(join(root, "b.py"), "def two():\n    return 2\n");
    const store = new KuzuStore(tempKuzu("sg-held-parts-"));
    await using graph = new SelfGraph(store);
    HELD.bytes = 1;
    const write = store.createEdges.bind(store);
    const stop = vi.spyOn(store, "createEdges").mockImplementation(async (ns, label, ...rest) => {
      await write(ns, label, ...rest);
      if (label === "Entity") throw new Error("stopped");
    });
    await expect(graph.code.index(root)).rejects.toThrow("stopped");
    stop.mockRestore();
    rmSync(join(root, "b.py"));
    for (const status of ["added", "unchanged"]) {
      expect((await graph.code.index(root)).files.map((file) => file.status)).toEqual([status]);
    }
    const ends = (await graph.relations.list({ limit: 100 })).items.map((relation) => relation.to_entity);
    expect(ends).toContain("function:a.py:one");
    expect(ends.filter((id) => id === "file:b.py" || id === "function:b.py:two")).toEqual([]);
  });
});
