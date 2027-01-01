import { AsyncResource } from "node:async_hooks";
import { expect, it, vi } from "vitest";
import { textDigest } from "../src/ids.js";
import { Extraction, type SelfGraph } from "../src/index.js";
import * as ops from "../src/ops.js";
import type { GraphPrimitives } from "../src/protocols.js";
import { moveSource } from "../src/provenance.js";
import { countStoreWrites, forEachStore, freshGraphs, storeTimeout } from "./helpers.js";

const HUB = "company:acme";
const OLD = "2001-01-01";
const acme = { type: "Company", name: "Acme" };
const named = { entities: [acme] };
const alone = (i: number | string) => ({ entities: [{ type: "Ticket", name: `T${i}` }] });
const note = (i: number | string) => ({
  entities: [acme, ...alone(i).entities],
  relations: [{ from_entity: `ticket:t${i}`, type: "ABOUT", to_entity: HUB }],
});
const save = (g: SelfGraph, i: number | string, text = "about Acme.", facts: object = note(i), options: object = {}) =>
  g.insert.text(`T${i} ${text}`, { source_id: `n${i}`, facts, replace_source: true, ...options });
const extractor = {
  extract: async (document: { text: string }) => Extraction.parse(note(document.text.split(" ")[0]!.slice(1))),
};

/**
 * Read the company's stored count, its count from all its evidence, and whether the next write trusts the first.
 *
 * @param g (SelfGraph): the graph.
 * @return (Promise<[number, number, boolean]>): the three.
 */
async function state(g: SelfGraph): Promise<[number, number, boolean]> {
  const count = (await g.store.getNode(g.namespace, "Entity", HUB))!.source_count as number;
  const rows = await ops.nodesWhere(g.store, g.namespace, "Evidence", "target_id", [HUB]);
  const live = await ops.liveSources(g.store, g.namespace, rows);
  const whole = await ops.witnessed(g.store, g.namespace, new Map([[HUB, count]]));
  return [count, live.get(HUB)?.size ?? 0, whole.has(HUB)];
}
const exact = async (g: SelfGraph) => {
  const [count, live, trusted] = await state(g);
  return count === live || !trusted;
};

/** Find the class that defines a method of the store, which its transactions share. */
function ownerOf(g: SelfGraph, method: "matchNodes" | "upsertNodes"): GraphPrimitives {
  let owner = Object.getPrototypeOf(g.store) as GraphPrimitives;
  while (!Object.hasOwn(owner, method)) owner = Object.getPrototypeOf(owner);
  return owner;
}

await forEachStore("shared entity edits", (spec) => {
  const fresh = freshGraphs(spec, "hub");
  const shared = async (mentions: number, options: object = {}) => {
    const g = fresh({ extractor });
    for (let i = 0; i < mentions; i++) await g.insert.text(`T${i} about Acme.`, { source_id: `n${i}`, ...options });
    return g;
  };

  it(
    "reads the same evidence to edit a source however many sources state its entity",
    async () => {
      const reads: number[][] = [];
      for (const mentions of [20, 60]) {
        const g = await shared(mentions);
        const owner = ownerOf(g, "matchNodes");
        const original = owner.matchNodes;
        const found: number[] = [];
        const spy = vi.spyOn(owner, "matchNodes").mockImplementation(async function (this: GraphPrimitives, ...args) {
          const rows = await original.apply(this, args);
          if (args[1] === "Evidence") found[found.length - 1]! += rows.length;
          return rows;
        });
        for (const work of [
          () => save(g, 1, "edited."),
          () => save(g, 2, "edited."),
          () => save(g, "new", undefined, undefined, { replace_source: false }),
          () => save(g, 1),
          () => save(g, 3, undefined, alone(3)),
          () => save(g, 4, "long ago.", undefined, { event_time: OLD }),
          () => g.sources.retire("n5"),
          () => save(g, 5, undefined, undefined, { replace_source: false }),
          () => save(g, "last", undefined, undefined, { replace_source: false }),
        ]) {
          found.push(0);
          await work();
        }
        spy.mockRestore();
        reads.push(found);
        expect(await state(g)).toEqual([mentions + 2, mentions + 2, true]);
      }
      expect(reads[0]).toEqual(reads[1]);
      expect(Math.min(...reads[0]!)).toBeGreaterThan(0);
    },
    storeTimeout(spec.name),
  );

  it("keeps the count exact around the smallest count that has a witness, and for backfilled text", async () => {
    const g = await shared(17);
    await g.sources.retire("n0");
    expect(await state(g)).toEqual([16, 16, true]);
    await save(g, 1, "alone.", alone(1));
    const saved = await save(g, 1, "long ago.", note(1), { event_time: OLD });
    expect(saved.entities.find((e) => e.id === HUB)?.source_count).toBe(15);
    expect(await state(g)).toEqual([15, 15, false]);
    const again = await save(g, 1);
    expect((await state(g)).slice(0, 2)).toEqual([16, 16]);
    expect(again.entities.find((e) => e.id === HUB)?.source_count).toBe(16);
    await save(g, 0);
    expect(await state(g)).toEqual([17, 17, true]);
  });

  it.each([
    [{}, 21],
    [{ replace_source: false }, 21],
    [{ event_time: OLD }, 20],
  ])("counts a source once when its earlier text now names an entity: %o", async (options, count) => {
    const g = await shared(20);
    await save(g, "new", "first.", alone("new"));
    await save(g, "new", "second.", alone("new"));
    const saved = await save(g, "new", "first.", undefined, options);
    expect(await state(g)).toEqual([count, count, true]);
    expect(saved.entities.find((e) => e.id === HUB)?.source_count).toBe(count);
    await g.sources.retire("nnew");
    expect(await state(g)).toEqual([20, 20, true]);
  });

  it("stops counting one of two current texts that a backfill closes", async () => {
    const g = await shared(20);
    await save(g, "new", "today.", alone("new"));
    await save(g, "new", "long ago.", undefined, { replace_source: false, event_time: OLD });
    expect((await state(g)).slice(0, 2)).toEqual([21, 21]);
    await save(g, "new", "also long ago.", undefined, { event_time: OLD });
    expect(await state(g)).toEqual([20, 20, true]);
  });

  it.each(["n2:manual", "unrecorded"])("never trusts a wrong count with evidence from version %s", async (version) => {
    const g = await shared(20);
    const equals = { target_id: HUB, source_id: "n2" };
    const [row] = await g.store.matchNodes(g.namespace, "Evidence", { equals });
    const extra = { ...row!, id: "evidence:extra", source_version: version };
    await g.store.upsertNode(g.namespace, "Evidence", extra.id, extra);
    await save(g, 2, "alone.", alone(2));
    expect(await exact(g)).toBe(true);
    await g.sources.retire("n2");
    expect(await exact(g)).toBe(true);
    await g.sources.erase("n2");
    await save(g, 1, "edited.");
    expect(await state(g)).toEqual([19, 19, true]);
  });

  const cutWrites: Record<string, (g: SelfGraph, i: number) => Promise<unknown>> = {
    edit: (g, i) => save(g, i, "alone.", alone(i)),
    retire: (g, i) => g.sources.retire(`n${i}`),
    erase: (g, i) => g.sources.erase(`n${i}`),
    move: (g, i) => moveSource(g.store, g.namespace, `n${i}`, `moved${i}`, textDigest(`T${i} about Acme.`)),
  };
  it.runIf(["kuzu", "ladybug", "falkordb", "hydradb"].includes(spec.name)).each(Object.keys(cutWrites))(
    "never trusts a wrong count after a write stopped at any store write: %s",
    async (step) => {
      const g = await shared(28);
      const calls = await countStoreWrites(g, null, async () => void (await cutWrites[step]!(g, 0)));
      for (let cut = Math.max(0, calls.length - 9), i = 1; cut < calls.length; cut++, i++) {
        await countStoreWrites(g, cut, () => expect(cutWrites[step]!(g, i)).rejects.toThrow());
        expect([cut, await exact(g)]).toEqual([cut, true]);
        await save(g, i + 10, "edited.");
        expect([cut, await exact(g)]).toEqual([cut, true]);
        await save(g, i);
        const [count, live, trusted] = await state(g);
        expect([cut, count, trusted]).toEqual([cut, live, true]);
      }
    },
    storeTimeout(spec.name),
  );

  it.each([true, false])("counts both of two writers that change the same entity (witness: %s)", async (witness) => {
    const g = await shared(20, { facts: named });
    const owner = ownerOf(g, "upsertNodes");
    const original = owner.upsertNodes;
    const race = async (first: () => Promise<unknown>, second: () => Promise<unknown>) => {
      const other = AsyncResource.bind(second);
      if (!witness) await g.store.deleteNodes(g.namespace, "SourceCountWitness", [`SourceCountWitness:${HUB}`]);
      let started: Promise<unknown> | undefined;
      const spy = vi.spyOn(owner, "upsertNodes").mockImplementation(async function (this: GraphPrimitives, ...args) {
        if (!started && args[1] === "Entity" && args[2].some(([id]) => id === HUB)) {
          started = other();
          await Promise.race([started, new Promise((resolve) => setTimeout(resolve, 1000))]);
        }
        return original.apply(this, args);
      });
      await first();
      expect(started).toBeDefined();
      await started;
      spy.mockRestore();
      return state(g);
    };
    const dropped = () => save(g, 1, "alone.", alone(1));
    expect(await race(dropped, () => g.sources.retire("n2"))).toEqual([18, 18, true]);
    const added = () => save(g, "new", undefined, named);
    expect(await race(() => g.sources.retire("n0"), added)).toEqual([18, 18, true]);
    const edited = () => save(g, 3, "edited.", named);
    expect((await race(() => g.sources.erase("n4"), edited)).slice(0, 2)).toEqual([17, 17]);
  });
});
