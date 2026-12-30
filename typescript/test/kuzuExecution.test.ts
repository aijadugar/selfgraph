import { expect, it, vi } from "vitest";
import { KuzuStore, SelfGraph } from "../src/index.js";
import type { Props } from "../src/protocols.js";

it("adjacent writes share execution", async () => {
  const store = new KuzuStore(":memory:", { max_db_size: 1 << 30, buffer_pool_size: 64 << 20 });
  const graph = new SelfGraph(store, { resolver: "exact" });
  try {
    await graph.initialize();
    const internal = store as unknown as { exec: (query: string, params?: Props) => Promise<unknown> };
    const execute = vi.spyOn(internal, "exec");
    const result = await graph.insert.facts(
      {
        entities: ["c", "a", "b"].map((name) => ({ type: "T", name })),
        relations: [{ from_entity: "t:a", type: "LINK", to_entity: "t:b" }],
      },
      { source_id: "source" },
    );
    expect(result.entities.map((entity) => entity.id)).toEqual(["t:c", "t:a", "t:b"]);
    expect(execute.mock.calls.filter(([query]) => query.includes("MERGE "))).toHaveLength(6);
    expect((await graph.entities.get("t:a"))!.source_count).toBe(1);
    const rows = await store.matchNodes("default", "Entity", {
      any_of: { id: ["t:c", "t:a", "t:a", "t:b"] },
      skip: 1,
      limit: 1,
    });
    expect(rows.map((row) => row.id)).toEqual(["t:b"]);
    await store.transaction(async () => {
      await store.createEdges("default", "Entity", "Entity", [["LINK", "t:missing", "t:b", {}]]);
      await store.upsertNodes("default", "Evidence", [["e:test", { id: "e:test", ns: "default" }]]);
    });
    expect(await store.nodeExists("default", "Evidence", "e:test")).toBe(true);
  } finally {
    await graph.close();
  }
});

it("read reuses connection at rotation boundary", async () => {
  const store = new KuzuStore(":memory:", { max_db_size: 1 << 30, buffer_pool_size: 64 << 20 });
  const graph = new SelfGraph(store, { resolver: "exact" });
  try {
    await graph.insert.facts({ entities: [{ type: "T", name: "a" }] });
    const internal = store as unknown as { statements: number; connect: () => unknown };
    const connect = vi.spyOn(internal, "connect");
    internal.statements = 499;
    await graph.neighbors("t:a");
    expect(connect).not.toHaveBeenCalled();
    await store.getNode("default", "Entity", "t:a");
    expect(connect).toHaveBeenCalledTimes(1);
  } finally {
    await graph.close();
  }
});

it("multi-statement read keeps one connection", async () => {
  const store = new KuzuStore(":memory:", { max_db_size: 1 << 30, buffer_pool_size: 64 << 20 });
  const graph = new SelfGraph(store, { resolver: "exact" });
  try {
    await graph.insert.facts({
      entities: [
        { type: "T", name: "a" },
        { type: "T", name: "b" },
      ],
      relations: [{ from_entity: "t:a", type: "LINK", to_entity: "t:b" }],
    });
    const internal = store as unknown as { statements: number; connect: () => unknown };
    const connect = vi.spyOn(internal, "connect");
    internal.statements = 499;
    const facts = await graph.exportFacts();
    expect(connect).not.toHaveBeenCalled();
    expect((facts.entities ?? []).map((entity) => entity.id)).toEqual(["t:a", "t:b"]);
  } finally {
    await graph.close();
  }
});

it("an independent read does not rotate the connection during an active pinned read", async () => {
  const store = new KuzuStore(":memory:", { max_db_size: 1 << 30, buffer_pool_size: 64 << 20 });
  const graph = new SelfGraph(store, { resolver: "exact" });
  try {
    await graph.insert.facts({
      entities: [
        { type: "T", name: "a" },
        { type: "T", name: "b" },
      ],
    });
    const internal = store as unknown as {
      statements: number;
      connect: () => unknown;
      executeQuery: (query: string, params?: Props | null, raw?: boolean) => Promise<unknown>;
    };
    const connect = vi.spyOn(internal, "connect");
    internal.statements = 499;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const paused = new Promise<void>((resolve) => (reached = resolve));
    const original = internal.executeQuery.bind(internal);
    let gated = false;
    vi.spyOn(internal, "executeQuery").mockImplementation(async (query, params, raw) => {
      const result = await original(query, params, raw);
      if (!gated && internal.statements >= 500) {
        gated = true;
        reached();
        await gate;
      }
      return result;
    });
    const walk = graph.neighbors("t:a");
    await paused;
    await store.getNode("default", "Entity", "t:b");
    expect(connect).not.toHaveBeenCalled();
    release();
    expect((await walk).start.id).toBe("t:a");
    expect(connect).not.toHaveBeenCalled();
  } finally {
    await graph.close();
  }
});
