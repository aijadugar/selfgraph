import { expect, it } from "vitest";

import { unsupportedRead } from "../src/errors.js";
import { type GraphStore, markPartial, SelfGraph } from "../src/index.js";
import { PAGE } from "../src/ops.js";
import type { NodeRow } from "../src/protocols.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

const FACTS = {
  entities: [
    { type: "Person", name: "Ann" },
    { type: "Company", name: "Acme" },
    { type: "Company", name: "Acme Labs" },
  ],
  relations: [{ from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:acme" }],
};

/**
 * Wrap a store with a seedCandidates read over some ids, or a matchEdges that marks every read partial.
 *
 * @param store (GraphStore): the store to wrap.
 * @param hooks ({ candidates?: string[]; partial?: boolean }): the candidate ids, and whether reads are partial.
 * @return ({ store: GraphStore; asked: string[][] }): the wrapped store and the terms each seed read got.
 */
function hooked(store: GraphStore, hooks: { candidates?: string[]; partial?: boolean }) {
  const asked: string[][] = [];
  const extra: Record<string, unknown> = {
    matchEdges: async (...args: Parameters<GraphStore["matchEdges"]>) => {
      if (hooks.partial) markPartial();
      return store.matchEdges(...args);
    },
  };
  if (hooks.candidates) {
    extra.seedCandidates = async (ns: string, terms: readonly string[]) => {
      asked.push([...terms]);
      return Promise.all(hooks.candidates!.map(async (id) => (await store.getNode(ns, "Entity", id))!));
    };
  }
  const wrapped = new Proxy(store, {
    get: (target, prop, receiver) => {
      if (typeof prop === "string" && prop in extra) return extra[prop];
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { store: wrapped, asked };
}

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "hooks");
  const fresh = () => {
    const g = open();
    Object.assign(g.store, { iterNodes: undefined, iterEdges: undefined });
    return g;
  };

  async function graph(hooks: { candidates?: string[]; partial?: boolean }) {
    const base = fresh();
    await base.insert.facts(FACTS);
    const { store, asked } = hooked(base.store, hooks);
    return { g: new SelfGraph(store, { namespace: base.namespace }), asked };
  }

  it("a store with seedCandidates seeds only from them", async () => {
    const { g, asked } = await graph({ candidates: ["company:acme-labs"] });
    const result = await g.retrieve("who works at Acme");
    expect(result.seeds.map((s) => s.id)).toEqual(["company:acme-labs"]);
    expect(asked).toEqual([["acme", "works"]]);
    expect((await g.retrieve("nobody here")).reason).toBe("no_seeds_matched");
  });

  it("seedCandidates gets accented query words as written too", async () => {
    const { g, asked } = await graph({ candidates: [] });
    await g.retrieve("José Müller");
    await g.retrieve("Jose Muller");
    expect(asked).toEqual([
      ["jose", "josé", "muller", "müller"],
      ["jose", "muller"],
    ]);
  });

  it("a read a store cut short marks each walk result truncated", async () => {
    const { g } = await graph({ partial: true });
    expect((await g.retrieve(null, { entity_ids: ["person:ann"] })).truncated).toBe(true);
    expect((await g.neighbors("person:ann")).truncated).toBe(true);
    const path = await g.findPath("person:ann", "company:acme");
    expect([path.found, path.truncated]).toEqual([true, true]);
  });

  it("a complete read leaves truncated out of the retrieve and path output", async () => {
    const { g, asked } = await graph({ candidates: ["person:ann"] });
    expect("truncated" in (await g.retrieve("Ann"))).toBe(false);
    expect(asked).toEqual([["ann"]]);
    expect("truncated" in (await g.findPath("person:ann", "company:acme"))).toBe(false);
    expect((await g.neighbors("person:ann")).truncated).toBe(false);
  });

  it("findPath holds when a cut read lets the searches meet early", async () => {
    const base = fresh();
    const people = ["ann", "bob", "carl", "dave"];
    await base.insert.facts({
      entities: [{ type: "Company", name: "Acme" }, ...people.map((p) => ({ type: "Person", name: p }))],
      relations: people.map((p) => ({ from_entity: `person:${p}`, type: "WORKS_AT", to_entity: "company:acme" })),
    });
    const inner = base.store;
    const cut = new Proxy(inner, {
      get: (target, prop, receiver) => {
        if (prop === "matchEdges") {
          return async (...args: Parameters<GraphStore["matchEdges"]>) => {
            const rows = await inner.matchEdges(...args);
            if (!args[1].to_in?.includes("company:acme")) return rows;
            markPartial();
            return rows.filter((r) => r.from_id !== "person:bob");
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const path = await new SelfGraph(cut, { namespace: base.namespace }).findPath("person:ann", "person:bob");
    expect([path.found, path.truncated]).toEqual([true, true]);
    expect(path.steps.map((s) => [s.direction, s.entity.id])).toEqual([
      ["out", "company:acme"],
      ["in", "person:bob"],
    ]);
  });

  it("readiness and an orphan prune resume each page after the last id instead of skipping rows", async () => {
    const base = fresh();
    const names = Array.from({ length: PAGE + 1 }, (_, i) => String(i).padStart(4, "0"));
    await base.insert.facts(
      {
        entities: names.map((i) => ({ type: "Service", name: `s${i}` })),
        relations: names.map((i, at) => ({
          from_entity: `service:s${i}`,
          type: "USES",
          to_entity: `service:s${names[(at + 1) % names.length]}`,
        })),
        decisions: names.map((i) => ({ title: `d${i}` })),
      },
      { source_id: "doc" },
    );
    const raw: Record<string, NodeRow[]> = {
      Source: names.map((i) => [`x${i}`, { id: `x${i}`, source_id: i }]),
      SourceVersion: names.map((i) => [`y${i}`, { id: `y${i}`, source_id: i }]),
      EntityMerge: names.map((i) => [`z${i}`, { id: `z${i}`, survivor_id: i, absorbed_id: i }]),
    };
    for (const [label, rows] of Object.entries(raw)) await base.store.upsertNodes(base.namespace, label, rows);
    const skips: Array<[string, number]> = [];
    const inner = base.store;
    const paged = new Proxy(inner, {
      get: (target, prop, receiver) => {
        if (prop === "matchNodes") {
          return async (...args: Parameters<GraphStore["matchNodes"]>) => {
            skips.push([args[1], args[2]?.skip ?? 0]);
            return inner.matchNodes(...args);
          };
        }
        if (prop === "matchEdges") {
          return async (...args: Parameters<GraphStore["matchEdges"]>) => {
            skips.push([args[1].from_label, args[1].skip ?? 0]);
            return inner.matchEdges(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const g = new SelfGraph(paged, { namespace: base.namespace });
    const ready = await g.readiness();
    const n = names.length;
    expect(ready.counts).toMatchObject({ entities: n, relations: n, decisions: n, sources: n + 1 });
    expect(ready.lint).toEqual([]);
    expect((await g.maintenance.prune({ orphaned: true, dry_run: true })).entity_ids).toEqual([]);
    expect(skips.filter(([, skip]) => skip > 0)).toEqual([]);
  });

  it("readiness lints the name indexes a store reports with or without full scans", async () => {
    const indexes = [6, 5, 4, 3, 2, 1].map(
      (i) => `CREATE INDEX "t${i}_name_trgm" ON "s"."t${i}" USING gin ("name" gin_trgm_ops);`,
    );
    const issue = { code: "missing_trgm_index", severity: "info", count: 6, sample: [...indexes].sort().slice(0, 5) };
    const base = fresh();
    await base.insert.facts(FACTS);
    const inner = base.store;
    for (const scans of [true, false]) {
      const unindexed = new Proxy(inner, {
        get: (target, prop, receiver) => {
          if (prop === "missingNameIndexes") return async () => indexes;
          if (prop === "matchNodes" && !scans) {
            return async (...args: Parameters<GraphStore["matchNodes"]>) => {
              if (!args[2]?.any_of) throw unsupportedRead("list every entity");
              return inner.matchNodes(...args);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const ready = await new SelfGraph(unindexed, { namespace: base.namespace }).readiness();
      expect([ready.ready, ready.reachable, ready.counts !== null]).toEqual([true, true, scans]);
      expect(ready.lint.at(-1)).toEqual(issue);
      expect(ready.lint.slice(0, -1).map((i) => i.code)).toEqual(scans ? ["orphan_entity", "unsupported_fact"] : []);
    }
  });

  it("readiness reports a store that refuses full scans as reachable", async () => {
    const base = fresh();
    const inner = base.store;
    const noScans = new Proxy(inner, {
      get: (target, prop, receiver) => {
        if (prop === "matchNodes") {
          return async (...args: Parameters<GraphStore["matchNodes"]>) => {
            if (!args[2]?.any_of) throw unsupportedRead("list every entity");
            return inner.matchNodes(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const ready = await new SelfGraph(noScans, { namespace: base.namespace }).readiness();
    expect([ready.ready, ready.reachable, ready.counts]).toEqual([true, true, null]);
    expect(ready.tiers).toEqual(base.tiers);
    expect(ready.error?.startsWith("the postgres store cannot list every entity")).toBe(true);
  });
}

await forEachStore("store read hooks", suite);
