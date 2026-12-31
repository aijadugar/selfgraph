import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import neo4j, { type Driver } from "neo4j-driver";
import { describe, expect, it, vi } from "vitest";

import { type GraphStore, HydraDBStore, SelfGraph, StoreError, TransientError } from "../src/index.js";
import { comparePy, pyStr } from "../src/internal/py.js";
import { independentReads, listEntities, listNamespaces, preferencesAbout } from "../src/ops.js";
import type { GraphPrimitives, Props } from "../src/protocols.js";
import { encodeEntityProps } from "../src/serde.js";
import { surrogateKey } from "../src/stores/hydradb.js";
import {
  ANN_AT_ACME,
  forEachStore,
  HYDRADB_TOKEN,
  HYDRADB_URI,
  SINGLE_EMPLOYER,
  type StoreSpec,
  uniqueNs,
  worksAt,
} from "./helpers.js";

const props = (ns: string, id: string) => ({ id, ns, name: id });

function suite(spec: StoreSpec) {
  it.runIf(spec.name === "hydradb")("pages full drop labels and counts each id once", async () => {
    const store = spec.make() as HydraDBStore;
    const ns = uniqueNs("drop_pages");
    const graph = new SelfGraph(store, { namespace: ns });
    try {
      await graph.initialize();
      const rows = Array.from({ length: 1025 }, (_, i) => [`s:${i}`, props(ns, `s:${i}`)] as const);
      await store.upsertNodes(ns, "Source", rows);
      await store.upsertNode(ns, "Chunk", "s:1", props(ns, "s:1"));
      await store.upsertNode(ns, "Chunk", "c:1", props(ns, "c:1"));
      expect(await graph.dropNamespace({ confirm: ns })).toMatchObject({ nodes: 1026, sources: 1025, passages: 1 });
      expect((await graph.dropNamespace({ confirm: ns })).nodes).toBe(0);
    } finally {
      await store.close();
    }
  });

  it.runIf(spec.name === "hydradb")("batches drop labels and preserves foreign nodes", async () => {
    const store = spec.make() as HydraDBStore;
    const ns = uniqueNs("drop_batch");
    const other = uniqueNs("keep_batch");
    const graph = new SelfGraph(store, { namespace: ns });
    try {
      await graph.entities.create("Ada", "Person");
      for (const label of ["Chunk", "Source", "Archive"]) await store.upsertNode(ns, label, label, props(ns, label));
      await store.upsertNode(other, "Source", "Source", props(other, "Source"));
      const queue = store as unknown as { exec: (query: string, params?: Record<string, unknown>) => Promise<unknown> };
      const execute = queue.exec.bind(store);
      const calls: string[] = [];
      queue.exec = (query, params) => {
        if (!query.includes("_SgWriteLock") && !query.includes("RELATES")) calls.push(query);
        return execute(query, params);
      };
      expect(await graph.dropNamespace({ confirm: ns })).toMatchObject({
        nodes: 3,
        entities: 1,
        sources: 1,
        passages: 1,
      });
      expect(calls.filter((q) => q.includes("DETACH DELETE"))).toHaveLength(1);
      const scans = calls.filter((q) => q.includes(" AS kind "));
      expect(scans.length).toBe(Math.ceil((scans.join(" ").split(" AS kind ").length - 1) / 4));
      expect(calls.length).toBe(scans.length + 1);
      expect(await store.countNodesInNs(ns, "_SgEntityKey")).toBe(0);
      expect(await store.countNodesInNs(ns, "Archive")).toBe(1);
      expect(await store.countNodesInNs(other, "Source")).toBe(1);
    } finally {
      await store.close();
    }
  });

  it.runIf(spec.name === "hydradb")("counts only the requested namespace in one edge read per drop", async () => {
    const store = spec.make() as HydraDBStore;
    const graph = new SelfGraph(store, { namespace: uniqueNs("drop_grouped") });
    const other = new SelfGraph(store, { namespace: uniqueNs("drop_other") });
    try {
      for (const g of [graph, other]) {
        const { relations } = await g.insert.facts(ANN_AT_ACME);
        await g.relations.update(relations[0]!.id, { set_properties: { role: "editor" } });
        const pref = await g.preferences.create("person:ann", "employer", "company:acme");
        await g.preferences.update(pref.id, { strength: 0.5 });
      }
      const queue = store as unknown as { exec: (query: string, params?: Record<string, unknown>) => Promise<unknown> };
      const execute = queue.exec.bind(store);
      const statements: string[] = [];
      queue.exec = (query, params) => {
        if (query.includes("count(*)") && query.includes("MATCH")) {
          statements.push(query);
          expect(query).toContain(".ns = $ns");
          expect(params?.ns).toBe(graph.namespace);
        }
        return execute(query, params);
      };
      const counts = { relations: 1, relation_history: 1, preferences: 1, preference_history: 1 };
      const preview = await graph.dropNamespace({ dry_run: true, confirm: graph.namespace });
      expect(preview).toMatchObject(counts);
      expect(await graph.dropNamespace()).toEqual({ ...preview, dry_run: false });
      expect((await graph.dropNamespace({ dry_run: true, confirm: graph.namespace })).nodes).toBe(0);
      expect(statements.filter((q) => q.includes("RELATES"))).toHaveLength(3);
      queue.exec = execute;
      expect(await other.dropNamespace()).toMatchObject(counts);
    } finally {
      await store.close();
    }
  });
  it.runIf(spec.name === "hydradb")("deletes every version of a batch of edges from each source", async () => {
    const store = spec.make() as HydraDBStore;
    const ns = uniqueNs("batched_delete");
    const sid = "relation:moved";
    const nodes = ["x:a", "x:b", "x:c", "x:d"];
    const edges = [
      [sid, 1, "x:a", "x:b"],
      [sid, 2, "x:a", "x:b"],
      [sid, 3, "x:c", "x:d"],
      ["relation:kept", 1, "x:a", "x:b"],
    ] as const;
    try {
      await store.initialize();
      for (const node of nodes) {
        await store.upsertNode(ns, "Entity", node, {
          ...props(ns, node),
          type: "X",
          aliases: [],
          external_ids_json: "{}",
          properties_json: "{}",
          source_count: 0,
          created_at: "2026-01-01T00:00:00+00:00",
          updated_at: "2026-01-01T00:00:00+00:00",
        });
      }
      for (const [id, revision, source, target] of edges) {
        const edge = { id, ns, revision, is_current: revision !== 1 || id !== sid };
        expect(await store.createEdge(ns, "LINK", "Entity", source, "Entity", target, edge)).toBe(true);
      }
      expect(await store.deleteEdgesFrom(ns, [sid, "relation:missing"], ["x:a", "x:c", "x:a"])).toBe(3);
      expect(await store.listEdgeVersions(ns, sid)).toEqual([]);
      expect(await store.listEdgeVersions(ns, "relation:kept")).toHaveLength(1);
    } finally {
      for (const node of nodes) await store.deleteNode(ns, "Entity", node);
      await store.close();
    }
  });

  it.runIf(spec.name === "hydradb")(
    "counts nodes per namespace reading one row per namespace, and only the asked edges",
    async () => {
      const store = spec.make() as HydraDBStore;
      const [first, second] = [uniqueNs("count"), uniqueNs("count_other")];
      const nodes: Record<string, string[]> = { [first]: ["x:a", "x:b", "x:c"], [second]: ["x:a", "x:b"] };
      const edges: Record<string, Array<[string, string, string, boolean]>> = {
        [first]: [
          ["r1", "x:a", "x:b", true],
          ["r2", "x:a", "x:c", false],
        ],
        [second]: [["r1", "x:a", "x:b", true]],
      };
      const raw = store as unknown as { _run: (...args: unknown[]) => Promise<{ rows: unknown[] }> };
      const runQuery = raw._run;
      const rowsRead: number[] = [];
      try {
        await store.initialize();
        for (const [ns, names] of Object.entries(nodes)) {
          for (const node of names) await store.upsertNode(ns, "Source", node, props(ns, node));
          await store.upsertNode(ns, "Profile", "p:one", props(ns, "p:one"));
        }
        for (const [ns, rows] of Object.entries(edges)) {
          for (const [id, source, target, current] of rows) {
            const edge = { id, ns, revision: 1, is_current: current };
            expect(await store.createEdge(ns, "LINK", "Source", source, "Source", target, edge)).toBe(true);
          }
        }
        const linked = { id: "r3", ns: first, revision: 1, is_current: true };
        expect(await store.createEdge(first, "LINK", "Profile", "p:one", "Source", "x:a", linked)).toBe(true);

        raw._run = async function (...args) {
          const res = await runQuery.apply(this, args);
          rowsRead.push(res.rows.length);
          return res;
        };
        const sources = await store.countNodesByNs("Source");
        raw._run = runQuery;
        const every = await store.countEdgesByNs("Source", "Source");
        expect([sources.get(first), sources.get(second)]).toEqual([3, 2]);
        expect(rowsRead).toEqual([sources.size]);
        expect([every.get(first), every.get(second)]).toEqual([2, 1]);
        const current = await store.countEdgesByNs("Source", "Source", { current_only: true });
        expect([current.get(first), current.get(second)]).toEqual([1, 1]);
        expect((await store.countNodesByNs("Profile")).get(first)).toBe(1);
        expect((await store.countEdgesByNs("Profile", "Source")).get(first)).toBe(1);
      } finally {
        raw._run = runQuery;
        for (const [ns, names] of Object.entries(nodes)) {
          for (const node of names) await store.deleteNode(ns, "Source", node);
          await store.deleteNode(ns, "Profile", "p:one");
        }
        await store.close();
      }
    },
  );

  it.runIf(spec.name === "hydradb")("keeps parallel versions and namespace isolation in point reads", async () => {
    const store = spec.make();
    const namespaces = [uniqueNs("point"), uniqueNs("point_other")];
    const sid = "relation:shared";
    try {
      await store.initialize();
      for (const ns of namespaces) {
        for (const node of ["x:a", "x:b", "x:c", "x:d"]) {
          await store.upsertNode(ns, "Entity", node, {
            ...props(ns, node),
            type: "X",
            aliases: [],
            external_ids_json: "{}",
            properties_json: "{}",
            source_count: 0,
            created_at: "2026-01-01T00:00:00+00:00",
            updated_at: "2026-01-01T00:00:00+00:00",
          });
        }
        for (const [revision, source, target] of [
          [1, "x:a", "x:b"],
          [2, "x:a", "x:b"],
          [3, "x:c", "x:d"],
        ] as const) {
          expect(
            await store.createEdge(ns, "LINK", "Entity", source, "Entity", target, {
              id: sid,
              ns,
              revision,
              is_current: revision === 3,
            }),
          ).toBe(true);
        }
        for (const [id, current] of [
          ["relation:other", true],
          ["relation:retired", false],
        ] as const) {
          expect(
            await store.createEdge(ns, "LINK", "Entity", "x:a", "Entity", "x:b", {
              id,
              ns,
              revision: 1,
              is_current: current,
            }),
          ).toBe(true);
        }
      }
      for (const ns of namespaces) {
        const versions = await store.listEdgeVersions(ns, sid);
        expect(versions.map((v) => v.props.revision)).toEqual([1, 2, 3]);
        expect(versions.every((v) => v.props.ns === ns && v.props.id === sid)).toBe(true);
        const bulk = await store.edgeVersions!(ns, "Entity", "Entity", [sid, "relation:missing"]);
        expect(bulk?.map((v) => v.props.revision).sort()).toEqual([1, 2, 3]);
        expect(bulk?.every((v) => v.props.ns === ns && v.props.id === sid)).toBe(true);
        expect(await store.edgeVersions!(ns, "Source", "Entity", [sid])).toEqual([]);
        const current = await store.getCurrentEdge(ns, sid);
        expect(current?.props.revision).toBe(3);
        expect(current?.props.ns).toBe(ns);
        expect([current?.from_id, current?.to_id]).toEqual(["x:c", "x:d"]);
        expect(await store.getCurrentEdge(ns, "relation:retired")).toBeNull();
        expect(await store.listEdgeVersions(ns, "relation:retired")).toHaveLength(1);
        expect(await store.getCurrentEdge(ns, "relation:missing")).toBeNull();
        expect(await store.listEdgeVersions(ns, "relation:missing")).toEqual([]);
        expect(await store.deleteEdges(ns, sid)).toBe(3);
        expect(await store.listEdgeVersions(ns, sid)).toEqual([]);
        expect(await store.deleteEdges(ns, sid)).toBe(0);
        expect(await store.getCurrentEdge(ns, "relation:other")).not.toBeNull();
      }
    } finally {
      for (const ns of namespaces) {
        for (const node of ["x:a", "x:b", "x:c", "x:d"]) await store.deleteNode(ns, "Entity", node);
      }
      await store.close?.();
    }
  });

  it.each(["node", "edge", "update"])("uses the full HydraDB row budget for JSON blobs: %s", async (operation) => {
    if (spec.name !== "hydradb") return;
    const store = spec.make();
    const ns = uniqueNs("blob");
    const blob = `{"text":"${"x".repeat(1100 * 1024)}"}`;
    try {
      await store.initialize();
      await store.upsertNode(ns, "Source", "x:a", props(ns, "x:a"));
      await store.upsertNode(ns, "Source", "x:b", props(ns, "x:b"));
      const edge = { id: "e:blob", ns, revision: 1, is_current: true, properties_json: blob };
      let query: string;
      if (operation === "node") {
        await store.upsertNode(ns, "Source", "x:a", { ...props(ns, "x:a"), properties_json: blob });
        expect((await store.getNode(ns, "Source", "x:a"))?.properties_json).toBe(blob);
        query = "MATCH (n:Source {ns: $ns, sid: 'x:a'}) RETURN n.properties_json AS duplicate";
      } else {
        const initial = operation === "update" ? { ...edge, properties_json: "{}" } : edge;
        expect(await store.createEdge(ns, "LINK", "Source", "x:a", "Source", "x:b", initial)).toBe(true);
        if (operation === "update") await store.updateCurrentEdge(ns, "e:blob", { properties_json: blob });
        expect((await store.getCurrentEdge(ns, "e:blob"))?.props.properties_json).toBe(blob);
        query = "MATCH (:Source {ns: $ns})-[r:RELATES]->() RETURN r.properties_json AS duplicate";
      }
      expect((await store.runCypher(query, { ns })).rows).toEqual([{ duplicate: null }]);
      await store.deleteNode(ns, "Source", "x:a");
      await store.deleteNode(ns, "Source", "x:b");
    } finally {
      await store.close?.();
    }
  });

  it.runIf(spec.name === "hydradb")("runs a nested transaction's writes on another store", async () => {
    const [outer, inner]: GraphStore[] = [spec.make(), spec.make()];
    const ns = uniqueNs("queue");
    try {
      await outer.transaction(async (a) => {
        await a.upsertNode(ns, "Source", "x:outer", props(ns, "x:outer"));
        await inner.transaction((b) => b.upsertNode(ns, "Source", "x:inner", props(ns, "x:inner")));
      });
      const found = await Promise.all(["x:outer", "x:inner"].map((id) => outer.getNode(ns, "Source", id)));
      expect(found.map((n) => n !== null)).toEqual([true, true]);
    } finally {
      await outer.close?.();
      await inner.close?.();
    }
  });

  it.runIf(spec.name === "hydradb")("checks the label of an edge endpoint that is still queued", async () => {
    const store: GraphStore = spec.make();
    const ns = uniqueNs("queue");
    try {
      const [wrong, right] = await store.transaction(async (tx) => {
        await tx.upsertNode(ns, "Source", "x:a", props(ns, "x:a"));
        await tx.upsertNode(ns, "Profile", "x:b", props(ns, "x:b"));
        return [
          await tx.createEdge(ns, "KNOWS", "Source", "x:a", "Source", "x:b", { id: "e1", ns }),
          await tx.createEdge(ns, "KNOWS", "Source", "x:a", "Profile", "x:b", { id: "e2", ns }),
        ];
      });
      expect([wrong, right]).toEqual([false, true]);
      expect((await store.listEdgeVersions(ns, "e2")).map((e) => e.props.id)).toEqual(["e2"]);
    } finally {
      await store.close?.();
    }
  });

  it.runIf(spec.name === "hydradb")("reads a value list with one IN list per chunk", async () => {
    const store: GraphStore = spec.make();
    const ns = uniqueNs("seek");
    const queue = store as unknown as { exec: (query: string, params?: Record<string, unknown>) => Promise<unknown> };
    const real = queue.exec.bind(store);
    const names = Array.from({ length: 8 }, (_, i) => `n${i}`);
    const ids = Array.from({ length: 16 }, (_, i) => `x:${String(i).padStart(2, "0")}`);
    const lists: number[] = [];
    try {
      await store.upsertNodes(
        ns,
        "Source",
        ids.map((id, i) => [id, { ...props(ns, id), name: names[i % 8]!, kind: "ab"[i % 2]! }]),
      );
      queue.exec = (query, params) => {
        for (const [key, value] of Object.entries(params ?? {})) {
          if (key.startsWith("in")) lists.push((value as unknown[]).length);
        }
        return real(query, params);
      };
      const found = [
        await store.matchNodes(ns, "Source", { any_of: { name: [...names, ...names] } }),
        await store.matchNodes(ns, "Source", { any_of: { name: names }, skip: 5, limit: 4 }),
        await store.matchNodes(ns, "Source", { any_of: { name: names }, id_gt: "x:11" }),
        await store.matchNodes(ns, "Source", { any_of: { name: names.slice(0, 3) }, equals: { kind: "a" } }),
      ];
      expect(found.map((rows) => rows.map((row) => row.id))).toEqual([
        ids,
        ids.slice(5, 9),
        ids.slice(12),
        ["x:00", "x:02", "x:08", "x:10"],
      ]);
      expect(lists).toEqual([8, 8, 8, 3]);
    } finally {
      await store.close?.();
    }
  });

  it.runIf(spec.name === "hydradb")("reads the nodes of 1 and true each once", async () => {
    const store: GraphStore = spec.make();
    const ns = uniqueNs("seek");
    try {
      await store.upsertNodes(
        ns,
        "Source",
        [
          ["x:a", 1],
          ["x:b", true],
          ["x:c", 2],
        ].map(([id, flag]) => [id as string, { ...props(ns, id as string), flag: flag as number | boolean }]),
      );
      const found = await store.matchNodes(ns, "Source", { any_of: { flag: [1, true, 1, true] } });
      expect(found.map((row) => row.id)).toEqual(["x:a", "x:b"]);
    } finally {
      await store.close?.();
    }
  });

  it.runIf(spec.name === "hydradb")("finds the stored rows by an id seek when it clears a column", async () => {
    const store: GraphStore = spec.make();
    const ns = uniqueNs("clear");
    const queue = store as unknown as { exec: (query: string, params?: unknown) => Promise<unknown> };
    const real = queue.exec.bind(store);
    const probes: string[] = [];
    try {
      await store.upsertNode(ns, "Source", "x:a", { ...props(ns, "x:a"), note: "stored" });
      queue.exec = (query, params) => {
        if (query.includes("IS NOT NULL")) probes.push(query);
        return real(query, params);
      };
      await store.upsertNodes(
        ns,
        "Source",
        ["x:a", "x:new"].map((id) => [id, { ...props(ns, id), note: null }]),
      );
      const found = [await store.getNode(ns, "Source", "x:a"), await store.getNode(ns, "Source", "x:new")];
      expect(found.map((row) => [row?.id, row?.note ?? null])).toEqual([
        ["x:a", null],
        ["x:new", null],
      ]);
      expect(probes.length).toBeGreaterThan(0);
      expect(probes.every((query) => query.startsWith("UNWIND $iids AS __n MATCH (n:Source {id: __n})"))).toBe(true);
    } finally {
      await store.close?.();
    }
  });

  it.runIf(spec.name === "hydradb")("leaves evidence unwritten when a write queued before it fails", async () => {
    const store: GraphStore = spec.make();
    const ns = uniqueNs("queue");
    const queue = store as unknown as { exec: (query: string, params?: unknown) => Promise<unknown> };
    const real = queue.exec.bind(store);
    try {
      queue.exec = (query, params) =>
        query.includes("SET n:Source") ? Promise.reject(new StoreError("write failed")) : real(query, params);
      await expect(
        store.transaction(async (tx) => {
          await tx.upsertNode(ns, "Source", "x:s", props(ns, "x:s"));
          await tx.upsertNode(ns, "Evidence", "x:e", { ...props(ns, "x:e"), target_id: "x:s" });
        }),
      ).rejects.toThrow(StoreError);
      queue.exec = real;
      expect(await store.getNode(ns, "Evidence", "x:e")).toBeNull();
    } finally {
      await store.close?.();
    }
  });

  it.runIf(spec.name === "hydradb")(
    "never leaves a relation with two current versions when an update of two relations is cut off between statements",
    async () => {
      const store: GraphStore = spec.make();
      const g = new SelfGraph(store, { namespace: uniqueNs("mixed_update") });
      const queue = store as unknown as {
        exec: (query: string, params?: { rows?: Record<string, unknown>[] }) => Promise<unknown>;
      };
      const real = queue.exec.bind(store);
      const dated = { from_entity: "t:a", type: "KNOWS", to_entity: "t:b", event_time: "2020-01-01T00:00:00+00:00" };
      const undated = { from_entity: "t:a", type: "KNOWS", to_entity: "t:c" };
      try {
        const entities = ["a", "b", "c"].map((n) => ({ type: "T", name: n, id: `t:${n}` }));
        const [a, b] = (await g.insert.facts({ entities, relations: [{ ...dated, properties: { k: 1 } }, undated] }))
          .relations;
        queue.exec = (query, params) =>
          (params?.rows ?? []).some((row) => row.sid === b!.id && row.is_current === false)
            ? Promise.reject(new StoreError("write failed"))
            : real(query, params);
        await expect(
          g.insert.facts({
            relations: [
              { ...dated, properties: { k: 2 } },
              { ...undated, event_time: "2021-01-01T00:00:00+00:00" },
            ],
          }),
        ).rejects.toThrow(StoreError);
        queue.exec = real;
        for (const rel of [a!, b!]) {
          const versions = await store.listEdgeVersions(g.namespace, rel.id);
          expect(versions.filter((v) => v.props.is_current).length, rel.id).toBeLessThanOrEqual(1);
        }
      } finally {
        queue.exec = real;
        await g.close();
      }
    },
  );

  it.runIf(spec.name === "hydradb")(
    "runs a current version after the retirements queued before it and not after other current versions",
    async () => {
      const store: GraphStore = spec.make();
      const g = new SelfGraph(store, {
        namespace: uniqueNs("retire_first"),
        schema: SINGLE_EMPLOYER,
        contradiction: "supersede",
      });
      const queue = store as unknown as {
        exec: (query: string, params?: { rows?: Record<string, unknown>[] }) => Promise<unknown>;
      };
      const real = queue.exec.bind(store);
      try {
        await g.insert.facts(ANN_AT_ACME);
        queue.exec = (query, params) =>
          (params?.rows ?? []).some((row) => row.invalidated_by)
            ? Promise.reject(new StoreError("write failed"))
            : real(query, params);
        await expect(g.insert.facts({ relations: [worksAt("person:ann", "company:globex", 2025)] })).rejects.toThrow(
          StoreError,
        );
        queue.exec = real;
        const current = (await g.relations.list({ from_entity: "person:ann" })).items.map((r) => r.to_entity);
        expect(current).toEqual(["company:acme"]);
      } finally {
        await g.close();
      }
      const other = spec.make();
      const ns = uniqueNs("queue");
      const writes = other as unknown as { exec: (query: string, params?: unknown) => Promise<unknown> };
      const exec = writes.exec.bind(other);
      const seen = { active: 0, peak: 0 };
      try {
        writes.exec = async (query, params) => {
          if (!query.includes("MERGE (a)-[r:")) return exec(query, params);
          seen.active += 1;
          seen.peak = Math.max(seen.peak, seen.active);
          try {
            await new Promise((resolve) => setTimeout(resolve, 50));
            return await exec(query, params);
          } finally {
            seen.active -= 1;
          }
        };
        await other.transaction(async (tx) => {
          for (const node of ["x:a", "x:b"]) await tx.upsertNode(ns, "Source", node, props(ns, node));
          for (let i = 0; i < 3; i++) {
            const edge = { id: `e${i}`, ns, revision: 1, is_current: true };
            await tx.createEdges(ns, "Source", "Source", [["KNOWS", "x:a", "x:b", edge]]);
          }
        });
        expect(seen.peak).toBe(3);
      } finally {
        writes.exec = exec;
        await other.close?.();
      }
    },
  );

  it.runIf(spec.name === "hydradb")("applies extra_label to the node", async () => {
    const store: GraphStore = spec.make();
    const ns = uniqueNs("queue");
    try {
      await store.transaction(async (tx) => {
        await tx.upsertNode(ns, "Source", "x:a", props(ns, "x:a"), { extra_label: "CustomLabel" });
      });
      const byPrimary = await store.getNode(ns, "Source", "x:a");
      const byExtra = await store.getNode(ns, "CustomLabel", "x:a");
      expect(byPrimary).not.toBeNull();
      expect(byExtra).not.toBeNull();
      expect(byExtra?.id).toBe("x:a");
    } finally {
      await store.close?.();
    }
  });

  it.runIf(spec.name === "hydradb")("writes entity types that are not HydraDB labels", async () => {
    const ns = uniqueNs("labels");
    const graph = new SelfGraph(spec.make(), { namespace: ns });
    try {
      await graph.initialize();
      for (const [name, type] of [
        ["Acme", "Big Co"],
        ["Delhi", "शहर"],
        ["Ada", "Person"],
        ["Bot", "Big-Co.v2"],
      ] as const) {
        await graph.entities.create(name, type);
      }
      const types = Object.fromEntries((await graph.entities.list()).items.map((e) => [e.id, e.type]));
      expect(types).toEqual({
        "big-co:acme": "Big Co",
        "शहर:delhi": "शहर",
        "person:ada": "Person",
        "big-co.v2:bot": "Big-Co.v2",
      });
      expect(await graph.store.getNode(ns, "Person", "person:ada")).not.toBeNull();
    } finally {
      await graph.close();
    }
  });
  it.runIf(spec.name === "hydradb")("keeps the lease for a write longer than the lease until it ends", async () => {
    const [first, second] = [spec.make() as HydraDBStore, spec.make() as HydraDBStore];
    for (const store of [first, second]) (store as unknown as { leaseMs: number }).leaseMs = 300;
    try {
      let held!: () => void;
      const holding = new Promise<void>((r) => {
        held = r;
      });
      let ended = 0;
      const holder = first.transaction(async () => {
        held();
        await new Promise((r) => setTimeout(r, 1000));
        ended = performance.now();
      });
      await holding;
      let taken = 0;
      await second.transaction(async () => {
        taken = performance.now();
      });
      await holder;
      expect(taken).toBeGreaterThan(ended);
    } finally {
      await first.close();
      await second.close();
    }
  });

  it.runIf(spec.name === "hydradb")("refuses the remaining writes of a write that lost its lease", async () => {
    const [store, thief] = [spec.make() as HydraDBStore, spec.make() as HydraDBStore];
    (store as unknown as { leaseMs: number }).leaseMs = 300;
    const lease = thief as unknown as {
      lease(): Promise<{ fence: number }>;
      setLease(fence: number, holder: string): Promise<boolean>;
      passLease(token: string, holder: string): Promise<number | null>;
    };
    const ns = uniqueNs("lease");
    try {
      const write = store.transaction(async (tx) => {
        await lease.setLease((await lease.lease()).fence + 1, "thief");
        await new Promise((r) => setTimeout(r, 300));
        await tx.upsertNode(ns, "Source", "x:late", props(ns, "x:late"));
      });
      await expect(write).rejects.toBeInstanceOf(TransientError);
      await expect(write).rejects.toMatchObject({ code: "write_conflict" });
      await lease.passLease("thief", "");
      expect(await store.getNode(ns, "Source", "x:late")).toBeNull();
    } finally {
      await store.close();
      await thief.close();
    }
  });

  it.runIf(spec.name === "hydradb")("fails a snapshot read that lost its lease", async () => {
    const [store, thief] = [spec.make() as HydraDBStore, spec.make() as HydraDBStore];
    (store as unknown as { leaseMs: number }).leaseMs = 300;
    const lease = thief as unknown as {
      lease(): Promise<{ fence: number }>;
      setLease(fence: number, holder: string): Promise<boolean>;
      passLease(token: string, holder: string): Promise<number | null>;
    };
    try {
      const read = store.readSnapshot(async () => {
        await lease.setLease((await lease.lease()).fence + 1, "thief");
        await new Promise((r) => setTimeout(r, 300));
      });
      await expect(read).rejects.toMatchObject({ code: "write_conflict" });
      await lease.passLease("thief", "");
    } finally {
      await store.close();
      await thief.close();
    }
  });

  it.runIf(spec.name === "hydradb")("refuses the writes of a write stalled past its lease", async () => {
    const store = spec.make() as HydraDBStore;
    (store as unknown as { leaseMs: number }).leaseMs = 300;
    const ns = uniqueNs("lease");
    const index = pathToFileURL(join(import.meta.dirname, "../dist/index.js")).href;
    const takeOver = `const { HydraDBStore } = await import(${JSON.stringify(index)});
const other = new HydraDBStore(process.env.SG_HYDRADB_URI, { auth: ["neo4j", process.env.SG_HYDRADB_TOKEN] });
other.leaseMs = 300;
await other.transaction((tx) => tx.upsertNode(${JSON.stringify(ns)}, "Source", "x:other", ${JSON.stringify(props(ns, "x:other"))}));
await other.close();`;
    try {
      const write = store.transaction(async (tx) => {
        const stall = spawnSync(process.execPath, ["--input-type=module", "-e", takeOver], {
          encoding: "utf8",
          env: { ...process.env, SG_HYDRADB_URI: HYDRADB_URI, SG_HYDRADB_TOKEN: HYDRADB_TOKEN },
        });
        expect(stall.stderr).toBe("");
        await tx.upsertNode(ns, "Source", "x:late", props(ns, "x:late"));
      });
      await expect(write).rejects.toMatchObject({ code: "write_conflict" });
      expect(await store.getNode(ns, "Source", "x:other")).not.toBeNull();
      expect(await store.getNode(ns, "Source", "x:late")).toBeNull();
    } finally {
      await store.close();
    }
  });

  it.runIf(spec.name === "hydradb")("handles empty list filters against HydraDB without query_failed", async () => {
    const ns = uniqueNs("empty");
    const g = new SelfGraph(spec.make(), { namespace: ns });
    try {
      await g.initialize();
      await g.entities.create("Ann", "Person");
      const rel = await g.relations.create("person:ann", "LINKS", "person:ann");
      const store = g.store as HydraDBStore;
      expect(await store.matchNodes(ns, "Entity", { any_of: { id: [] } })).toEqual([]);
      expect(await store.matchNodes(ns, "Entity", { any_of: { type: [] } })).toEqual([]);
      expect(await store.matchNodes(ns, "Entity", { any_of: { id: ["person:ann"], type: [] } })).toEqual([]);
      expect(await store.matchEdges(ns, { from_label: "Entity", from_in: [] })).toEqual([]);
      expect(await store.matchEdges(ns, { from_label: "Entity", to_in: [] })).toEqual([]);
      expect(await store.matchEdges(ns, { from_label: "Entity", from_id: "person:ann", to_in: [] })).toEqual([]);
      expect(await store.deleteEdgesFrom(ns, [], ["person:ann"])).toBe(0);
      expect(await store.deleteEdgesFrom(ns, ["r:1"], [])).toBe(0);
      expect((await g.entities.get("person:ann"))?.id).toBe("person:ann");
      expect((await g.relations.get(rel.id))?.id).toBe(rel.id);
    } finally {
      await g.close();
    }
  });

  it.runIf(spec.name === "hydradb")("scopes the unset probe and handles over 1024 relations", async () => {
    const store = spec.make() as HydraDBStore;
    const ns = uniqueNs("unset_batch");
    const removes: number[] = [];
    const driver = store as unknown as {
      exec: (query: string, params?: { rows?: unknown[] }) => Promise<{ rows: unknown[] }>;
    };
    const real = driver.exec.bind(store);
    driver.exec = async (query, params) => {
      if (query.includes(" REMOVE ")) removes.push(params!.rows!.length);
      return real(query, params);
    };
    try {
      await store.initialize();
      await store.upsertNode(ns, "Source", "x:a", props(ns, "x:a"));
      await store.upsertNode(ns, "Source", "x:b", props(ns, "x:b"));
      await store.createEdge(ns, "LINK", "Source", "x:a", "Source", "x:b", {
        id: "r:dated",
        ns,
        revision: 1,
        is_current: true,
        event_time: "2024-01-01T00:00:00+00:00",
      });
      await store.createEdges(ns, "Source", "Source", [
        ["LINK", "x:a", "x:b", { id: "r:plain", ns, revision: 1, is_current: true, event_time: null }],
      ]);
      const scoped = removes.length;
      removes.length = 0;
      await store.createEdges(
        ns,
        "Source",
        "Source",
        Array.from({ length: 1050 }, (_, i): [string, string, string, Props] => [
          "LINK",
          "x:a",
          "x:b",
          { id: `r:${i}`, ns, revision: 1, is_current: true, event_time: "2024-01-01T00:00:00+00:00" },
        ]),
      );
      removes.length = 0;
      await store.createEdges(
        ns,
        "Source",
        "Source",
        Array.from({ length: 1050 }, (_, i): [string, string, string, Props] => [
          "LINK",
          "x:a",
          "x:b",
          { id: `r:${i}`, ns, revision: 1, is_current: true, event_time: null },
        ]),
      );
      const first = (await store.getCurrentEdge(ns, "r:0"))!.props as Props;
      const last = (await store.getCurrentEdge(ns, "r:1049"))!.props as Props;
      const dated = (await store.getCurrentEdge(ns, "r:dated"))!.props as Props;
      expect(scoped).toBe(0);
      expect(removes).toEqual([1000, 50]);
      expect(first.event_time).toBeNull();
      expect(last.event_time).toBeNull();
      expect(dated.event_time).toBe("2024-01-01T00:00:00+00:00");

      removes.length = 0;
      await store.createEdges(ns, "Source", "Source", [
        ["LINK", "x:a", "x:b", { id: "r:dated", ns, revision: 2, is_current: true, event_time: null }],
      ]);
      expect(removes).toEqual([]);
      const revs = (await store.listEdgeVersions(ns, "r:dated")).map((r) => r.props as Props);
      expect(revs.sort((a, b) => (a.revision as number) - (b.revision as number)).map((r) => r.event_time)).toEqual([
        "2024-01-01T00:00:00+00:00",
        null,
      ]);

      removes.length = 0;
      await store.createEdges(ns, "Source", "Source", [
        ["LINK", "x:a", "x:b", { id: "r:dated", ns, revision: 1, is_current: true, event_time: null }],
      ]);
      expect(removes).toEqual([1]);
      const rev1 = (await store.listEdgeVersions(ns, "r:dated"))
        .map((r) => r.props as Props)
        .find((r) => r.revision === 1)!;
      expect(rev1.event_time).toBeNull();
    } finally {
      await store.close();
    }
  });

  it.runIf(spec.name === "hydradb")("walks the sort key in unanchored matches", async () => {
    const store = spec.make() as HydraDBStore;
    const ns = uniqueNs("edge_seek");
    const queries: string[] = [];
    const driver = store as unknown as {
      exec: (query: string, params?: Record<string, unknown>) => Promise<{ rows: unknown[] }>;
    };
    const real = driver.exec.bind(store);
    try {
      await store.initialize();
      for (const eid of ["x:a", "x:b", "x:c"]) {
        await store.upsertNode(ns, "Entity", eid, {
          ...props(ns, eid),
          type: "Entity",
          aliases: [],
          external_ids_json: "{}",
          properties_json: "{}",
          source_count: 1,
          created_at: "2026-01-01T00:00:00+00:00",
          updated_at: "2026-01-01T00:00:00+00:00",
        });
      }
      await store.upsertNode(ns, "Profile", "p:1", props(ns, "p:1"));
      await store.createEdges(ns, "Entity", "Entity", [
        ["RELATED", "x:a", "x:b", { id: "r:1", ns, revision: 1, is_current: true }],
        ["RELATED", "x:b", "x:c", { id: "r:2", ns, revision: 1, is_current: true }],
        ["OWNS", "x:a", "x:c", { id: "r:3", ns, revision: 1, is_current: true }],
      ]);
      await store.createEdge(ns, "PREFERS", "Profile", "p:1", "Entity", "x:a", {
        id: "r:4",
        ns,
        revision: 1,
        is_current: true,
      });
      driver.exec = async (query, params) => {
        queries.push(query);
        return real(query, params);
      };
      const owns = await store.matchEdges(ns, {
        from_label: "Entity",
        to_label: "Entity",
        type: "OWNS",
        current_only: true,
      });
      const ownsQueries = queries.splice(0);
      const missing = await store.matchEdges(ns, {
        from_label: "Entity",
        to_label: "Entity",
        type: "MISSING",
        current_only: true,
      });
      const missingQueries = queries.splice(0);
      const pref = await store.matchEdges(ns, { from_label: "Profile", current_only: true });
      const prefQueries = queries.splice(0);
      const trace = await store.matchEdges(ns, { from_label: "DecisionTrace", current_only: true });
      const traceQueries = queries.splice(0);
      const all = await store.matchEdges(ns, { from_label: "Entity", to_label: "Entity", current_only: true });
      const allQueries = queries.splice(0);
      const walk = (label: string) => `MATCH ()-[r:RELATES]->() WHERE r.\`k_RELATES_${label}_`;
      expect(owns.map((r) => r.props.id)).toEqual(["r:3"]);
      expect(ownsQueries).toHaveLength(2);
      expect(ownsQueries[0]).toContain("IS NULL");
      expect(ownsQueries[1]).toContain(walk("Entity"));
      expect(missing).toEqual([]);
      expect(missingQueries).toHaveLength(1);
      expect(missingQueries[0]).toContain(walk("Entity"));
      expect(pref.map((r) => r.props.id)).toEqual(["r:4"]);
      expect(prefQueries).toHaveLength(1);
      expect(prefQueries[0]).toContain(walk("Profile"));
      expect(trace).toEqual([]);
      expect(traceQueries).toHaveLength(1);
      expect(traceQueries[0]).toContain(walk("DecisionTrace"));
      expect(all.map((r) => r.props.id).sort()).toEqual(["r:1", "r:2", "r:3"]);
      expect(allQueries).toHaveLength(1);
      expect(allQueries[0]).toContain(walk("Entity"));
      for (const q of [...ownsQueries, ...missingQueries, ...prefQueries, ...traceQueries]) {
        expect(q).not.toContain("seek_limit");
      }
    } finally {
      await store.close();
    }
  });
  it.runIf(spec.name === "hydradb")("keeps property IN lists exact past the index alternative limit", async () => {
    const store = spec.make() as HydraDBStore;
    const ns1 = uniqueNs("propin_match");
    const ns2 = uniqueNs("propin_delete");
    const ns3 = uniqueNs("propin_anyof");
    const runner = store as unknown as {
      _run: (query: string, params?: Props) => Promise<{ rows: Record<string, unknown>[] }>;
    };
    const keyCount = async (ns: string) =>
      Number((await runner._run("MATCH (k:_SgEntityKey) WHERE k.ns = $ns RETURN count(*) AS c", { ns })).rows[0]!.c);
    try {
      await store.initialize();
      const keys = Array.from({ length: 256 }, (_, i) => `plain:item${i}`);
      const last = keys.reduce((a, b) => (surrogateKey(ns1, a) > surrogateKey(ns1, b) ? a : b));
      const entityProps = (ns: string, id: string, name: string, extra: Props = {}): Props => ({
        id,
        ns,
        name,
        type: "T",
        aliases: [],
        external_ids_json: "{}",
        properties_json: "{}",
        source_count: 0,
        created_at: "2026-01-01T00:00:00+00:00",
        updated_at: "2026-01-01T00:00:00+00:00",
        ...extra,
      });
      const hit = `thing:${last.slice(6)}`;
      await store.upsertNode(ns1, "Entity", hit, entityProps(ns1, hit, hit.slice(6)));
      const solo = await store.entitiesMatching(ns1, [last]);
      const grouped = await store.entitiesMatching(ns1, keys);
      expect(solo.map((d) => d.id)).toEqual([hit]);
      expect(grouped.map((d) => d.id)).toEqual([hit]);

      const ids = Array.from({ length: 1300 }, (_, i) => `thing:e${i}`);
      const row = (id: string): [string, Props] => [id, entityProps(ns2, id, id.slice(6))];
      await store.upsertNodes(ns2, "Entity", ids.slice(0, 650).map(row));
      await store.upsertNodes(ns2, "Entity", ids.slice(650).map(row));
      expect(await keyCount(ns2)).toBe(2600);
      await store.deleteNodes(ns2, "Entity", ids.slice(0, 1024));
      expect(await keyCount(ns2)).toBe(552);
      await store.deleteNodes(ns2, "Entity", ids.slice(1024));
      expect(await keyCount(ns2)).toBe(0);

      await store.upsertNodes(ns3, "Entity", [
        ["thing:t0", entityProps(ns3, "thing:t0", "t0", { type: "T0", rank: 0 })],
        ["thing:t519", entityProps(ns3, "thing:t519", "t519", { type: "T519", rank: 179 })],
        ["thing:other", entityProps(ns3, "thing:other", "other", { type: "Other", rank: 999 })],
        ["thing:norank", entityProps(ns3, "thing:norank", "norank", { type: "Other" })],
      ]);
      const idsOf = (rows: Props[]) => rows.map((d) => String(d.id)).sort();
      expect(
        idsOf(await store.matchNodes(ns3, "Entity", { any_of: { type: [...Array<string>(512).fill("T0"), "T519"] } })),
      ).toEqual(["thing:t0", "thing:t519"]);
      expect(
        idsOf(
          await store.matchNodes(ns3, "Entity", {
            any_of: { type: Array.from({ length: 520 }, (_, i) => `T${i}`) },
          }),
        ),
      ).toEqual(["thing:t0", "thing:t519"]);
      expect(
        idsOf(await store.matchNodes(ns3, "Entity", { any_of: { rank: Array.from({ length: 180 }, (_, i) => i) } })),
      ).toEqual(["thing:t0", "thing:t519"]);
    } finally {
      for (const ns of [ns1, ns2, ns3]) {
        await store.deleteNodesBy(ns, "Entity", {}).catch(() => 0);
        await store.deleteNodesBy(ns, "_SgEntityKey", {}).catch(() => 0);
      }
      await store.close();
    }
  });
  it.runIf(spec.name === "hydradb")("drops a namespace holding a thousand parallel edge versions", async () => {
    const store = spec.make() as HydraDBStore;
    const g = new SelfGraph(store, { namespace: uniqueNs("drop1005") });
    const rest = new SelfGraph(store, { namespace: uniqueNs("drop1005_other") });
    const entities = [
      { name: "A", type: "T", id: "t:a" },
      { name: "B", type: "T", id: "t:b" },
    ];
    try {
      await g.insert.facts({ entities });
      await rest.insert.facts({
        entities,
        relations: [{ id: "relation:o", from_entity: "t:a", type: "KNOWS", to_entity: "t:b" }],
      });
      await store.createEdges(
        g.namespace,
        "Entity",
        "Entity",
        Array.from({ length: 1005 }, (_, i): [string, string, string, Props] => [
          "KNOWS",
          "t:a",
          "t:b",
          { id: "relation:p", ns: g.namespace, revision: i + 1, is_current: i + 1 === 1005 },
        ]),
      );
      const listed = new Map((await g.namespaces()).map((info) => [info.namespace, info]));
      expect(listed.get(g.namespace)).toMatchObject({ entities: 2, relations: 1 });
      expect((await store.countEdgesByNs("Entity", "Entity")).get(g.namespace)).toBe(1005);
      expect((await store.countEdgesByNs("Entity", "Entity", { current_only: true })).get(g.namespace)).toBe(1);
      const preview = await g.dropNamespace({ dry_run: true, confirm: g.namespace });
      expect(preview).toMatchObject({ entities: 2, relations: 1, relation_history: 1004 });
      expect(await g.dropNamespace()).toMatchObject({ relations: 1, relation_history: 1004 });
      expect(await g.dropNamespace({ dry_run: true, confirm: g.namespace })).toMatchObject({
        nodes: 0,
        entities: 0,
        relations: 0,
        relation_history: 0,
      });
      expect(await rest.dropNamespace({ dry_run: true, confirm: rest.namespace })).toMatchObject({
        entities: 2,
        relations: 1,
        relation_history: 0,
      });
    } finally {
      for (const graph of [g, rest]) {
        await graph.dropNamespace().catch(() => undefined);
      }
      await store.close();
    }
  });

  it.runIf(spec.name === "hydradb")(
    "walks the edge sort key in the same order as the filtered read",
    async () => {
      const store = spec.make() as HydraDBStore;
      const ns = uniqueNs("walk");
      const graph = new SelfGraph(store, { namespace: ns });
      try {
        const names = Array.from({ length: 30 }, (_, i) => `w${i}`);
        const relations = Array.from({ length: 60 }, (_, i) => ({
          from_entity: `person:${names[i % 30]}`,
          type: i % 2 ? "LIKES" : "KNOWS",
          to_entity: `person:${names[(i * 7 + 3) % 30]}`,
        }));
        await graph.insert.facts({ entities: names.map((name) => ({ type: "Person", name })), relations });
        const first = (await graph.relations.list({ limit: 10 })).items;
        for (const relation of first.slice(0, 4)) {
          await graph.relations.update(relation.id, { set_properties: { note: "x" } });
        }
        const cases = [
          {},
          { skip: 25 },
          { current_only: true },
          { type: "KNOWS" },
          { to_label: "Entity", current_only: true, skip: 5 },
          { id_gt: first[2]!.id },
          { id_gt: first[1]!.id, current_only: true, limit: 7 },
        ];
        for (const extra of cases) {
          const options = { from_label: "Entity", limit: 40, ...extra };
          const walked = await store.matchEdges(ns, options);
          expect(walked.length).toBeGreaterThan(0);
          expect(walked).toEqual(await store.matchEdges(ns, { ...options, equals: { ns } }));
        }
        await graph.dropNamespace();
      } finally {
        await store.close();
      }
    },
    120_000,
  );

  it.runIf(spec.name === "hydradb")("lists and exports edges stored without the sort key", async () => {
    const ns = uniqueNs("keyless");
    const writer = new SelfGraph(spec.make(), { namespace: ns });
    const store = spec.make() as HydraDBStore;
    const reader = new SelfGraph(store, { namespace: ns });
    const runner = writer.store as unknown as { _run: (query: string, params?: Props) => Promise<unknown> };
    const key = `k_RELATES_Entity_${surrogateKey(ns, "RELATESEntity")}`;
    try {
      await writer.insert.facts({
        entities: ["Ann", "Bob", "Cy"].map((name) => ({ type: "Person", name })),
        relations: [
          { from_entity: "person:ann", type: "KNOWS", to_entity: "person:bob" },
          { from_entity: "person:bob", type: "KNOWS", to_entity: "person:cy" },
        ],
      });
      await runner._run(`MATCH ()-[r:RELATES]->() WHERE NOT r.ns <> $ns REMOVE r.\`${key}\``, { ns });
      expect((await reader.relations.list()).items).toHaveLength(2);
      expect(
        (await reader.exportSnapshot({ allow_inconsistent: true })).filter((row) => row.kind === "edge"),
      ).toHaveLength(2);
      const walked = await store.matchEdges(ns, { from_label: "Entity" });
      expect(walked).toHaveLength(2);
      expect(walked).toEqual(await store.matchEdges(ns, { from_label: "Entity", equals: { ns } }));
      await reader.dropNamespace();
    } finally {
      await writer.close();
      await reader.close();
    }
  });
}

await forEachStore("HydraDB write queue", suite);

describe("namespace edge counts", () => {
  it("walk edge ids and never use edge property equality", async () => {
    const store = new HydraDBStore("bolt://127.0.0.1:1", { auth: ["neo4j", "unused"] });
    const edges = [
      { iid: 1, ns: "work", fl: "Entity", tl: "Entity", active: true },
      { iid: 2, ns: "work", fl: "Entity", tl: "Entity", active: null },
      { iid: 3, ns: null, fl: "Entity", tl: "Entity", active: true },
      { iid: 4, ns: "work", fl: "Entity", tl: "Source", active: true },
    ];
    const results = [
      { rows: edges },
      { rows: edges },
      {
        rows: [
          { fl: "Entity", tl: "Entity", active: true, n: 1 },
          { fl: "Entity", tl: "Entity", active: null, n: 4 },
        ],
      },
    ];
    const calls: { query: string; params?: Record<string, unknown> }[] = [];
    const driver = store as unknown as {
      exec: (query: string, params?: Record<string, unknown>) => Promise<{ rows: unknown[] }>;
    };
    let next = 0;
    driver.exec = async (query, params) => {
      calls.push({ query, params });
      return results[next++]!;
    };
    try {
      const every = await store.countEdgesByNs("Entity", "Entity");
      const current = await store.countEdgesByNs("Entity", "Entity", { current_only: true });
      const versions = await store.countEdgeVersionsInNs("work");
      expect([...every]).toEqual([["work", 2]]);
      expect([...current]).toEqual([["work", 1]]);
      expect(versions).toEqual([
        ["Entity", "Entity", true, 1],
        ["Entity", "Entity", false, 4],
      ]);
    } finally {
      await store.close();
    }
    const relPropEquality = /\br\.`?[A-Za-z_][A-Za-z0-9_]*`?\s*=/;
    for (const { query } of calls) expect(query).not.toMatch(relPropEquality);
    const [every, current, versions] = calls.map((call) => call.query);
    for (const query of [every, current]) {
      expect(query).toContain("MATCH ()-[r:RELATES]->() WHERE r.id > $after");
      expect(query).toContain("ORDER BY r.id LIMIT $limit");
    }
    expect(calls[0]!.params).toEqual({ after: -1, limit: 4096 });
    expect(calls[1]!.params).toEqual({ after: -1, limit: 4096 });
    expect(versions).toContain("MATCH (a)-[r:RELATES {ns: $ns}]->()");
    expect(versions).toContain("a.ns = $ns");
    expect(calls[2]!.params).toEqual({ ns: "work" });
  });

  it("lists namespaces paging the edge count on a server that times out a full edge read", async () => {
    const store = new HydraDBStore("bolt://127.0.0.1:1", { auth: ["neo4j", "unused"] });
    const budget = 4096;
    const nodes: Record<string, { ns: string; c: number }[]> = {
      Entity: [
        { ns: "a", c: 6000 },
        { ns: "b", c: 3000 },
      ],
      Source: [{ ns: "c", c: 1 }],
      DecisionTrace: [],
      Chunk: [],
    };
    const edges = Array.from({ length: 5000 }, (_, i) => ({
      iid: i * 3 + 2,
      ns: i < 10 ? "b" : i === 20 ? null : "a",
      fl: "Entity",
      tl: i % 50 === 1 ? "Source" : "Entity",
      active: i % 4 !== 3,
    }));
    const driver = store as unknown as {
      exec: (query: string, params?: Record<string, unknown>) => Promise<{ rows: unknown[] }>;
    };
    driver.exec = async (query, params) => {
      if (!query.includes("-[r:RELATES]->")) return { rows: nodes[/MATCH \(n:(\w+)\)/.exec(query)![1]!]! };
      let rows = edges;
      if (query.includes("$after")) {
        const after = Number(params!.after);
        rows = rows.filter((r) => r.iid > after).slice(0, Number(params!.limit));
      }
      if (rows.length > budget) {
        throw new StoreError("HydraDB query failed: cypher_edge_metadata exceeded query timeout after 29999 ms");
      }
      return { rows };
    };
    const wanted = (ns: string, active = true) =>
      edges.filter((e) => e.ns === ns && e.tl === "Entity" && e.active === active).length;
    const none = { preferences: 0, preference_history: 0, decisions: 0, sources: 0, passages: 0 };
    try {
      expect(await listNamespaces(store)).toEqual([
        { namespace: "a", entities: 6000, relations: wanted("a"), relation_history: wanted("a", false), ...none },
        { namespace: "b", entities: 3000, relations: wanted("b"), relation_history: wanted("b", false), ...none },
        { namespace: "c", entities: 0, relations: 0, relation_history: 0, ...none, sources: 1 },
      ]);
    } finally {
      await store.close();
    }
  });
});
describe("property IN lists", () => {
  it("dedupe and batch inside the index alternative limit", async () => {
    const store = new HydraDBStore("bolt://127.0.0.1:1", { auth: ["neo4j", "unused"] });
    const calls: { query: string; params?: Record<string, unknown> }[] = [];
    const driver = store as unknown as {
      exec: (query: string, params?: Record<string, unknown>) => Promise<{ rows: unknown[] }>;
    };
    driver.exec = async (query, params) => {
      calls.push({ query, params });
      return { rows: [] };
    };
    try {
      await store.entitiesMatching(
        "ns",
        Array.from({ length: 256 }, (_, i) => `plain:item${i}`),
      );
      await store.deleteNodes("ns", "Entity", [...Array.from({ length: 1024 }, (_, i) => `e:${i}`), "e:0", "e:1"]);
      await store.deleteNodes("ns", "Entity", ["e:0", "e:1", "e:2", "e:3", "e:4"]);
      await store.matchNodes("ns", "Entity", { any_of: { type: [...Array<string>(512).fill("T0"), "T1"] } });
      await store.matchNodes("ns", "Entity", { any_of: { type: Array.from({ length: 513 }, (_, i) => `T${i}`) } });
      await store.matchNodes("ns", "Entity", { any_of: { rank: Array.from({ length: 170 }, (_, i) => i) } });
      await store.matchNodes("ns", "Entity", { any_of: { rank: Array.from({ length: 171 }, (_, i) => i) } });
      await store.matchNodes("ns", "Entity", { any_of: { flag: [1, true, 1, true] } });
    } finally {
      await store.close();
    }
    const keyLookups = calls.filter((c) => c.query.includes("k.key IN $keys")).map((c) => c.params?.keys as unknown[]);
    expect(keyLookups.map((batch) => batch.length)).toEqual([170, 86]);
    const keyDeletes = calls
      .filter((c) => c.query.includes("k.eid IN $iids") && c.query.includes("DETACH DELETE"))
      .map((c) => c.params?.iids as unknown[]);
    expect(keyDeletes.map((batch) => batch.length)).toEqual([170, 170, 170, 170, 170, 170, 4]);
    const probes = calls.filter((c) => c.query.includes("RETURN k.id AS id LIMIT"));
    expect(probes).toHaveLength(1);
    expect((probes[0]!.params!.iids as unknown[]).length).toBe(5);
    expect(calls.some((c) => c.query.includes("UNWIND $rows"))).toBe(true);
    const matches = calls.filter((c) => c.query.includes("RETURN n.doc"));
    const [dup, ...rest] = matches.map((c) => ({ q: c.query, p: c.params! }));
    const flag = rest.pop()!;
    const over = rest.splice(0, 17);
    const rankOver = rest.splice(6);
    expect(dup.q).toContain("n.`type` IN $in0");
    expect(dup.q).not.toContain("NOT (NOT");
    expect(dup.p.in0).toEqual(["T0", "T1"]);
    for (const { q } of over) expect(q).toContain(" AND n.`type` IN $in0");
    expect(over.flatMap(({ p }) => p.in0 as unknown[])).toEqual(Array.from({ length: 513 }, (_, i) => `T${i}`));
    for (const rank of [...rest, ...rankOver]) {
      expect(rank.q).toContain("n.`rank` IN $in0");
      expect(rank.q).not.toContain("NOT (NOT");
      expect([rank.p.skip, rank.p.limit]).toEqual([0, 1000]);
    }
    expect(rest.map((rank) => (rank.p.in0 as unknown[]).length)).toEqual([...Array<number>(5).fill(32), 10]);
    expect(rest.flatMap((rank) => rank.p.in0 as unknown[])).toEqual(Array.from({ length: 170 }, (_, i) => i));
    expect(rankOver.flatMap((rank) => rank.p.in0 as unknown[])).toEqual(Array.from({ length: 171 }, (_, i) => i));
    expect(flag.p.in0).toEqual([1, true]);
  });

  it("seeks a list past the index limit in chunks and pages in id order", async () => {
    const store = new HydraDBStore("bolt://127.0.0.1:1", { auth: ["neo4j", "unused"] });
    const calls: { query: string; params: Record<string, unknown> }[] = [];
    const driver = store as unknown as {
      exec: (query: string, params: Record<string, unknown>) => Promise<{ rows: unknown[] }>;
    };
    driver.exec = async (query, params) => {
      calls.push({ query, params });
      const [skip, limit] = [params.skip as number, params.limit as number];
      const ids = ((params.in0 ?? []) as string[]).map((t) => `evidence:${t.slice(2)}`).sort();
      const rows = ids.slice(skip, skip + limit);
      return { rows: rows.map((id) => ({ doc: JSON.stringify({ id }), stored_id: id, stored_ns: "ns", __ob: id })) };
    };
    const many = Array.from({ length: 1000 }, (_, i) => `x:${String(999 - i).padStart(4, "0")}`);
    try {
      const page = await store.matchNodes("ns", "Evidence", { any_of: { target_id: many }, skip: 300, limit: 250 });
      expect(page.map((row) => row.id)).toEqual(
        Array.from({ length: 250 }, (_, i) => `evidence:${String(300 + i).padStart(4, "0")}`),
      );
      expect(calls.map(({ params }) => (params.in0 as unknown[]).length)).toEqual([...Array<number>(31).fill(32), 8]);
      for (const { query } of calls) expect(query).not.toContain("NOT (NOT");

      calls.length = 0;
      await store.matchNodes("ns", "Evidence", { any_of: { source_id: many, target_id: ["x:0001"] } });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.query).toContain("NOT (NOT n.`source_id` IN $in0) AND n.`target_id` IN $in1");

      calls.length = 0;
      await store.matchNodes("ns", "Evidence", { any_of: { id: ["evidence:a"], target_id: many } });
      expect(calls).toHaveLength(1);
      expect(calls[0]!.query).toContain("UNWIND $iids");
      expect(calls[0]!.query).toContain("NOT (NOT n.`target_id` IN $in1)");
    } finally {
      await store.close();
    }
  });
});

describe("matchEdges unanchored seek", () => {
  const spyExec = (store: HydraDBStore) =>
    vi.spyOn(
      store as unknown as { exec: (query: string, params?: Record<string, unknown>) => Promise<{ rows: unknown[] }> },
      "exec",
    );

  it("seeks etype before fl and a scalar equals before etype, else scans the namespace", async () => {
    const store = new HydraDBStore("bolt://127.0.0.1:1", { auth: ["neo4j", "unused"] });
    const exec = spyExec(store).mockResolvedValue({ rows: [] });
    vi.spyOn(store as unknown as { allKeyed: () => Promise<boolean> }, "allKeyed").mockResolvedValue(false);
    try {
      expect(
        await store.matchEdges("versions", {
          from_label: "Entity",
          to_label: "Entity",
          type: "OWNS",
          current_only: true,
        }),
      ).toEqual([]);
      const [probe] = exec.mock.calls.slice(-1);
      expect(probe![0]).toContain("{`etype`: $seek}");
      expect(probe![0]).toContain("LIMIT $seek_limit");
      expect(probe![1]!.seek).toBe("OWNS");
      expect(probe![1]!.seek_limit).toBe(257);

      exec.mockClear();
      exec
        .mockResolvedValueOnce({ rows: [{ source: 1 }, { source: 1 }, { source: 2 }] })
        .mockResolvedValueOnce({ rows: [] });
      expect(
        await store.matchEdges("versions", {
          from_label: "Entity",
          to_label: "Entity",
          type: "OWNS",
          current_only: true,
        }),
      ).toEqual([]);
      const seeded = exec.mock.calls[1]!;
      expect(seeded[0]).toContain("UNWIND $sources AS __a MATCH (a:Entity {id: __a})");
      expect(seeded[0]).toContain("NOT r.`etype` <> $eq1");
      expect(seeded[0]).toContain("NOT r.is_current <> true");
      expect(seeded[1]!.sources).toEqual([1, 2]);

      exec.mockClear();
      exec
        .mockResolvedValueOnce({ rows: Array.from({ length: 257 }, (_, i) => ({ source: i })) })
        .mockResolvedValueOnce({ rows: [] });
      expect(
        await store.matchEdges("versions", {
          from_label: "Entity",
          to_label: "Entity",
          type: "OWNS",
          current_only: true,
        }),
      ).toEqual([]);
      const fallback = exec.mock.calls[1]!;
      expect(fallback[0]).toContain("(a:Entity {ns: $ns})");
      expect(fallback[1]).not.toHaveProperty("sources");
      expect(fallback[0]).toContain("NOT r.`etype` <> $eq1");

      for (const equals of [undefined, { value: ["a"] }]) {
        exec.mockClear();
        exec.mockResolvedValueOnce({ rows: [{ source: 7 }] }).mockResolvedValueOnce({ rows: [] });
        expect(await store.matchEdges("versions", { from_label: "Profile", current_only: true, equals })).toEqual([]);
        const [seed, main] = exec.mock.calls;
        expect(seed![0]).toContain("{`fl`: $seek}");
        expect(seed![1]!.seek).toBe("Profile");
        expect(seed![1]!.seek_limit).toBe(257);
        expect(main![0]).toContain("UNWIND $sources AS __a MATCH (a:Profile {id: __a})");
        expect(main![1]!.sources).toEqual([7]);
      }

      exec.mockClear();
      expect(await store.matchEdges("versions", { from_label: "Profile", current_only: true })).toEqual([]);
      expect(exec).toHaveBeenCalledTimes(1);
      const [flSeed] = exec.mock.calls;
      expect(flSeed![0]).toContain("{`fl`: $seek}");
      expect(flSeed![1]!.seek).toBe("Profile");
      expect(flSeed![1]!.seek_limit).toBe(257);

      exec.mockClear();
      exec
        .mockResolvedValueOnce({ rows: Array.from({ length: 257 }, (_, i) => ({ source: i })) })
        .mockResolvedValueOnce({ rows: [] });
      expect(await store.matchEdges("versions", { from_label: "Profile", current_only: true })).toEqual([]);
      const flFallback = exec.mock.calls[1]!;
      expect(flFallback[0]).toContain("(a:Profile {ns: $ns})");
      expect(flFallback[1]).not.toHaveProperty("sources");

      exec.mockClear();
      exec.mockResolvedValue({ rows: [] });
      expect(
        await store.matchEdges("versions", { from_label: "DecisionTrace", to_label: "Entity", type: "CONSIDERED" }),
      ).toEqual([]);
      expect(exec.mock.calls[0]![0]).toContain("{`etype`: $seek}");
      expect(exec.mock.calls[0]![1]!.seek).toBe("CONSIDERED");

      exec.mockClear();
      expect(
        await store.matchEdges("versions", {
          from_label: "Profile",
          to_label: "Entity",
          type: "PREF",
          equals: { about_entity: "x:a" },
        }),
      ).toEqual([]);
      expect(exec.mock.calls[0]![0]).toContain("{`about_entity`: $seek}");
      expect(exec.mock.calls[0]![1]!.seek).toBe("x:a");

      exec.mockClear();
      expect(await store.matchEdges("versions", { from_label: "Entity", to_label: "Entity" })).toEqual([]);
      expect(exec.mock.calls[0]![0]).toContain("(a:Entity {ns: $ns})");
      expect(exec.mock.calls[0]![1]).not.toHaveProperty("seek_limit");
    } finally {
      await store.close();
    }
  });
});

describe("value list seeks", () => {
  const stubbed = (rows: unknown[]) => {
    const store = new HydraDBStore("bolt://127.0.0.1:1", { auth: ["neo4j", "unused"] });
    const calls: { query: string; params?: Record<string, unknown> }[] = [];
    const driver = store as unknown as {
      exec: (query: string, params?: Record<string, unknown>) => Promise<{ rows: unknown[] }>;
    };
    driver.exec = async (query, params) => {
      calls.push({ query, params });
      return { rows };
    };
    return { store, calls };
  };

  it("send each distinct value once and keep 1 and true apart", async () => {
    const { store, calls } = stubbed([]);
    try {
      await store.matchNodes("seek", "Source", { any_of: { flag: [1, true, 1, true] } });
    } finally {
      await store.close();
    }
    expect(calls.flatMap((c) => c.params?.in0 as unknown[])).toEqual([1, true]);
    for (const { query } of calls) expect(query).toContain("n.`flag` IN $in0");
  });

  it("read a node more than one chunk returns once", async () => {
    const row = (id: string) => ({
      doc: JSON.stringify({ id, ns: "seek" }),
      stored_id: id,
      stored_ns: "seek",
      __ob: id,
    });
    const { store, calls } = stubbed([row("x:b"), row("x:a")]);
    try {
      const found = await store.matchNodes("seek", "Source", {
        any_of: { flag: Array.from({ length: 33 }, (_, i) => i) },
      });
      expect(found.map((doc) => doc.id)).toEqual(["x:a", "x:b"]);
      expect(calls.map((c) => c.params?.in0)).toEqual([Array.from({ length: 32 }, (_, i) => i), [32]]);
    } finally {
      await store.close();
    }
  });
});

it("seeks a type filter to its ids instead of reading every entity", async () => {
  const made = new Date("2024-01-01T00:00:00Z");
  const named = [
    ...Array.from({ length: 3000 }, (_, i) => ["Passage", `p${String(i).padStart(4, "0")}`]),
    ...["acme", "zeta"].map((name) => ["Company", name]),
  ];
  const stored = named
    .map(([type, name]) =>
      encodeEntityProps({
        ns: "seek",
        id: `${type!.toLowerCase()}:${name}`,
        type: type!,
        name: name!,
        aliases: [],
        external_ids: {},
        properties: {},
        source_count: 1,
        created_at: made,
        updated_at: made,
      }),
    )
    .sort((a, b) => comparePy(a.id as string, b.id as string));
  const sent: Array<{ query: string; params: Record<string, unknown> }> = [];
  const store = new HydraDBStore("bolt://127.0.0.1:1", { auth: ["neo4j", "unused"] });
  const driver = store as unknown as {
    exec: (query: string, params: Record<string, unknown>) => Promise<{ rows: unknown[] }>;
  };
  driver.exec = async (query, params) => {
    sent.push({ query, params });
    const after = (params.id_gt as string | undefined) ?? "";
    const skip = Number(params.skip);
    const rows = stored
      .filter((doc) => comparePy(doc.id as string, after) > 0)
      .slice(skip, skip + Number(params.limit));
    return { rows: rows.map((doc) => ({ doc: JSON.stringify(doc), stored_id: doc.id, stored_ns: "seek" })) };
  };
  try {
    const found = await listEntities(store, "seek", { type: "COMPANY", skip: 0, limit: 50 });
    expect(found.map((e) => e.id)).toEqual(["company:acme", "company:zeta"]);
  } finally {
    await store.close();
  }
  expect(sent.map(({ params }) => [params.id_gt, Number(params.limit)])).toEqual([["company:", 50]]);
  expect(sent[0]!.query).toContain("STARTS WITH '' AND n.`");
  expect(sent[0]!.query).toContain("` > $id_gt");
});

it("filters version reads after selecting sources", async () => {
  const store = new HydraDBStore("bolt://127.0.0.1:1", { auth: ["neo4j", "unused"] });
  const queries: string[] = [];
  const driver = store as unknown as { exec: (query: string) => Promise<{ rows: unknown[] }> };
  driver.exec = async (query) => {
    queries.push(query);
    return { rows: [] };
  };
  try {
    await store.matchEdges("versions", {
      from_label: "Entity",
      to_label: "Entity",
      type: "KNOWS",
      current_only: true,
    });
    await store.matchEdges("versions", { from_label: "Entity", to_label: "Entity", from_in: ["person:a"] });
    await store.getCurrentEdge("versions", "relation:a");
    await store.listEdgeVersions("versions", "relation:a");
    expect(await store.edgeVersions("versions", "Entity", "Entity", ["relation:b", "relation:a"])).toEqual([]);
  } finally {
    await store.close();
  }
  expect(queries).toHaveLength(6);
  const [keyless, current, history, byId, versions, batch] = queries;
  expect(keyless).toContain("MATCH ()-[r:RELATES {ns: $ns}]->()");
  expect(keyless).toContain("` IS NULL");
  expect(keyless).toContain("RETURN DISTINCT r.fl AS fl");
  expect(current).toContain("MATCH ()-[r:RELATES]->() WHERE r.`k_RELATES_Entity_");
  expect(current).toContain("STARTS WITH ''");
  expect(current).toContain("NOT r.`tl` <> $tl");
  expect(current).toContain("NOT r.`etype` <> $etype");
  expect(current).toContain("NOT r.is_current <> true");
  expect(history).toContain("UNWIND $fiids_in AS __a MATCH (a:Entity {id: __a})");
  expect(history).toContain("NOT r.`ns` <> $eq0");
  expect(history).not.toContain("r.is_current");
  expect(byId).toContain("{sid: $sid}");
  expect(byId).toContain("NOT r.is_current <> true");
  expect(versions).toContain("MATCH ()-[r:RELATES {sid: $sid}]->()");
  expect(versions).toContain("NOT r.`ns` <> $ns");
  expect(versions).toContain("ORDER BY rev");
  expect(versions).not.toContain("r.`sid`");
  expect(batch).toContain("r.sid IN $sids");
  expect(batch).toContain("NOT r.`fl` <> $fl");
  expect(batch).toContain("RETURN r.sid AS sid");
});

it("writes retirements first in one statement per column set", async () => {
  const store = new HydraDBStore("bolt://127.0.0.1:1", { auth: ["neo4j", "unused"] });
  const statements: boolean[][] = [];
  const driver = store as unknown as {
    exec: (query: string, params?: { rows?: Array<{ is_current: boolean }> }) => Promise<{ rows: unknown[] }>;
  };
  driver.exec = async (query, params) => {
    if (query.includes("MERGE (a)-[r:")) statements.push([...new Set(params!.rows!.map((r) => r.is_current))]);
    return { rows: [] };
  };
  const rows: Array<[string, string, string, Record<string, unknown>]> = [false, true].flatMap((current) =>
    Array.from({ length: 200 }, (_, i): [string, string, string, Record<string, unknown>] => [
      "KNOWS",
      "x:a",
      `x:${i}`,
      {
        id: `relation:${i}`,
        ns: "edges",
        revision: 1,
        is_current: current,
        ...(i % 2 ? { role: "dev" } : { since: 2020 }),
        ...(current ? {} : { invalidated_by: `relation:${i}` }),
      },
    ]),
  );
  try {
    await store.createEdges("edges", "Entity", "Entity", rows);
  } finally {
    await store.close();
  }
  expect(statements).toEqual([[false], [false], [true], [true]]);
});

describe("parallel reads", () => {
  it("waits for the whole group before raising a failure", async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let slowDone = false;
    const runner = { parallelReads: 4 } as unknown as GraphPrimitives;
    const task = independentReads(
      runner,
      async () => {
        throw new StoreError("read failed");
      },
      async () => {
        await released;
        slowDone = true;
        return "ok";
      },
    );
    const pending = Symbol("pending");
    const raced = await Promise.race([
      task.then(
        () => "settled",
        () => "settled",
      ),
      new Promise((resolve) => setTimeout(() => resolve(pending), 50)),
    ]);
    expect(raced).toBe(pending);
    expect(slowDone).toBe(false);
    release();
    await expect(task).rejects.toThrow("read failed");
    expect(slowDone).toBe(true);
  });

  it("returns current preference edges in id order", async () => {
    const runner = {
      matchNodes: async () => [{ id: "profile:p1" }],
      matchEdges: async () => [
        {
          from_id: "profile:p1",
          to_id: "person:x",
          type: "VALUES",
          props: { id: "preference:z", about_entity: "person:x" },
        },
        {
          from_id: "profile:p1",
          to_id: "person:x",
          type: "VALUES",
          props: { id: "preference:a", about_entity: "person:x" },
        },
      ],
    } as unknown as GraphPrimitives;
    const got = await preferencesAbout(runner, "ns", new Set(["person:x", "person:y"]));
    expect(got.map((e) => e.props.id)).toEqual(["preference:a", "preference:z"]);
  });
});

describe("HydraDB write queue failure", () => {
  it("rejects the transaction without an unhandled rejection when a queued write fails", async () => {
    const store = new HydraDBStore("bolt://127.0.0.1:1", { auth: ["neo4j", "unused"] });
    const queue = store as unknown as {
      exec: (query: string, params?: unknown) => Promise<unknown>;
      holdWriters: (fn: () => Promise<unknown>) => Promise<unknown>;
    };
    queue.holdWriters = (fn) => fn();
    queue.exec = (query) =>
      query.includes("SET n:Source") ? Promise.reject(new StoreError("write failed")) : Promise.resolve({ rows: [] });
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", record);
    try {
      await expect(store.transaction((tx) => tx.upsertNode("ns", "Source", "x:s", props("ns", "x:s")))).rejects.toThrow(
        "write failed",
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", record);
      await store.close();
    }
  });
});
describe("empty list filters", () => {
  it("returns without running a query when a list filter is empty", async () => {
    const store = new HydraDBStore("bolt://127.0.0.1:1", { auth: ["neo4j", "unused"] });
    const queries: string[] = [];
    const queue = store as unknown as { exec: (query: string, params?: unknown) => Promise<unknown> };
    queue.exec = (query) => {
      queries.push(query);
      return Promise.resolve({ rows: [] });
    };
    try {
      expect(await store.matchNodes("ns", "Entity", { any_of: { id: [] } })).toEqual([]);
      expect(await store.matchNodes("ns", "Entity", { any_of: { type: [] } })).toEqual([]);
      expect(await store.matchNodes("ns", "Entity", { any_of: { id: ["x:a"], type: [] } })).toEqual([]);
      expect(await store.matchEdges("ns", { from_label: "Entity", from_in: [] })).toEqual([]);
      expect(await store.matchEdges("ns", { from_label: "Entity", to_in: [] })).toEqual([]);
      expect(await store.matchEdges("ns", { from_label: "Entity", from_id: "x:a", to_in: [] })).toEqual([]);
      expect(await store.deleteEdgesFrom("ns", [], ["x:a"])).toBe(0);
      expect(await store.deleteEdgesFrom("ns", ["r:1"], [])).toBe(0);
    } finally {
      await store.close();
    }
    expect(queries).toEqual([]);
  });
});
describe("createEdges unset batching", () => {
  it("scopes and batches the unset probes and removes", async () => {
    const store = new HydraDBStore("bolt://127.0.0.1:1", { auth: ["neo4j", "unused"] });
    const calls: [string, Record<string, unknown>][] = [];
    const exec = vi
      .spyOn(store as unknown as { exec: (q: string, p?: unknown) => Promise<unknown> }, "exec")
      .mockImplementation((q, p) => {
        calls.push([q, (p ?? {}) as Record<string, unknown>]);
        return Promise.resolve(
          q.includes("IS NOT NULL")
            ? {
                rows: [
                  ...Array.from({ length: 1050 }, (_, i) => ({
                    fa: "x:a",
                    etype: "LINKS",
                    tb: "x:b",
                    sid: `relation:${i}`,
                    revision: 1,
                  })),
                  { fa: "x:c", etype: "LINKS", tb: "x:d", sid: null, revision: null },
                ],
              }
            : { rows: [] },
        );
      });
    const rows: [string, string, string, Props][] = Array.from({ length: 1050 }, (_, i) => [
      "LINKS",
      "x:a",
      "x:b",
      { id: `relation:${i}`, ns: "edges", revision: 1, event_time: null },
    ]);
    rows.push(["LINKS", "x:c", "x:d", { ns: "edges", event_time: null }]);
    try {
      await store.createEdges("edges", "Entity", "Entity", rows);
    } finally {
      await store.close();
    }
    const probes = calls.filter(([q]) => q.includes("IS NOT NULL"));
    const scoped = probes.filter(([q]) => q.includes("r.sid IN $sids"));
    expect(scoped.map(([, p]) => (p.sids as unknown[]).length)).toEqual([1000, 50]);
    for (const [q, p] of scoped) {
      expect(q).toContain("NOT (NOT r.sid IN $sids)");
      expect(q).toContain("NOT (NOT r.revision IN $revs)");
      expect(p.ns).toBe("edges");
      expect(p.revs).toEqual([1]);
      expect("ids" in p).toBe(false);
    }
    const unscoped = probes.filter(([q]) => !q.includes("r.sid IN $sids"));
    expect(unscoped).toHaveLength(1);
    expect((unscoped[0]![1].sources as unknown[]).length).toBe(1);
    expect(unscoped[0]![1].ns).toBe("edges");
    expect("sids" in unscoped[0]![1]).toBe(false);
    expect("revs" in unscoped[0]![1]).toBe(false);
    const removes = calls.filter(([q]) => q.includes(" REMOVE "));
    expect(removes.map(([, p]) => (p.rows as unknown[]).length)).toEqual([1000, 50, 1]);
    exec.mockRestore();
  });

  it("removes unset keys only for the edges that exist", async () => {
    const store = new HydraDBStore("bolt://127.0.0.1:1", { auth: ["neo4j", "unused"] });
    const stored: Props[] = [];
    const probes: [string, Record<string, unknown>][] = [];
    const removes: Props[][] = [];
    const exec = vi
      .spyOn(store as unknown as { exec: (q: string, p?: unknown) => Promise<unknown> }, "exec")
      .mockImplementation((q, p) => {
        if (q.includes("IS NOT NULL")) {
          probes.push([q, (p ?? {}) as Record<string, unknown>]);
          return Promise.resolve({ rows: [...stored] });
        }
        if (q.includes(" REMOVE ")) removes.push((p as { rows: Props[] }).rows);
        return Promise.resolve({ rows: [] });
      });
    const rel = (id: string, revision: number): [string, string, string, Props] => [
      "LINKS",
      "x:a",
      "x:b",
      { id, ns: "edges", revision, event_time: null },
    ];
    try {
      await store.createEdges("edges", "Entity", "Entity", [rel("rel:1", 2)]);
      const [query, params] = probes.at(-1)!;
      expect(query).toContain("NOT (NOT r.sid IN $sids)");
      expect(query).toContain("NOT (NOT r.revision IN $revs)");
      expect(params.ns).toBe("edges");
      expect(params.sids).toEqual(["rel:1"]);
      expect(params.revs).toEqual([2]);
      expect(removes).toEqual([]);

      stored.push({ fa: "x:a", etype: "LINKS", tb: "x:b", sid: "rel:1", revision: 1 });
      await store.createEdges("edges", "Entity", "Entity", [rel("rel:1", 2), rel("rel:2", 1)]);
      expect(removes).toEqual([]);

      stored.push({ fa: "x:a", etype: "LINKS", tb: "x:b", sid: "rel:2", revision: 1 });
      await store.createEdges("edges", "Entity", "Entity", [rel("rel:1", 2), rel("rel:2", 1), rel("rel:3", 1)]);
      expect(removes).toEqual([
        [
          {
            f: surrogateKey("edges", "x:a"),
            t: surrogateKey("edges", "x:b"),
            id: surrogateKey("edges", `x:a|LINKS|x:b|rel:2|${pyStr(1)}`),
          },
        ],
      ]);
    } finally {
      await store.close();
    }
    exec.mockRestore();
  });
});

it("keeps retrying a split Bolt handshake past 10 s, within the read timeout", async () => {
  const splitUntil = performance.now() + 11_000;
  const handshakeNegotiationV2 = (): RangeError =>
    Object.assign(new RangeError('The value of "offset" is out of range.'), { code: "ERR_OUT_OF_RANGE" });
  const summary = {
    server: { agent: "Neo4j/5.26.0 compatible - SlateDBGraph/0.6.0" },
    counters: { updates: () => ({}) },
  };
  const result = Object.assign(Promise.resolve({ summary, records: [] }), { keys: async () => [] });
  const driver = {
    verifyConnectivity: async () => {
      if (performance.now() < splitUntil) throw handshakeNegotiationV2();
    },
    session: () => ({ run: () => result, close: async () => undefined }),
    close: async () => undefined,
  } as unknown as Driver;
  const open = vi.spyOn(neo4j, "driver").mockReturnValue(driver);
  const store = new HydraDBStore("bolt://127.0.0.1:7687", { auth: ["neo4j", "token"] });
  try {
    await expect(store.initialize()).resolves.toBeUndefined();
  } finally {
    await store.close();
    open.mockRestore();
  }
}, 30_000);

it("stops retrying a split Bolt handshake when the read timeout runs out", async () => {
  const handshakeNegotiationV2 = (): RangeError =>
    Object.assign(new RangeError('The value of "offset" is out of range.'), { code: "ERR_OUT_OF_RANGE" });
  const driver = {
    verifyConnectivity: async () => {
      throw handshakeNegotiationV2();
    },
    close: async () => undefined,
  } as unknown as Driver;
  const open = vi.spyOn(neo4j, "driver").mockReturnValue(driver);
  const store = new HydraDBStore("bolt://127.0.0.1:7687", { auth: ["neo4j", "token"], read_timeout: 1 });
  try {
    await expect(store.initialize()).rejects.toMatchObject({ code: "store_unreachable" });
  } finally {
    await store.close();
    open.mockRestore();
  }
});

it("does not run a statement again once the server replied to it", async () => {
  let runs = 0;
  const handshakeNegotiationV2 = (): RangeError =>
    Object.assign(new RangeError('The value of "offset" is out of range.'), { code: "ERR_OUT_OF_RANGE" });
  const driver = {
    session: () => ({
      run: () => {
        runs++;
        const failure = handshakeNegotiationV2();
        return Object.assign(Promise.reject(failure), { keys: async () => ["n"] });
      },
      close: async () => undefined,
    }),
    close: async () => undefined,
  } as unknown as Driver;
  const open = vi.spyOn(neo4j, "driver").mockReturnValue(driver);
  const store = new HydraDBStore("bolt://127.0.0.1:7687", { auth: ["neo4j", "token"] });
  try {
    await expect(store.runCypher("CREATE (n:T) RETURN n")).rejects.toBeInstanceOf(StoreError);
    expect(runs).toBe(1);
  } finally {
    await store.close();
    open.mockRestore();
  }
});
