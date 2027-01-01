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
const led = (i: number, hub: object = {}, relation?: object) => ({
  entities: [{ ...acme, ...hub }, ...(relation ? [{ type: "Person", name: `P${i % 3}` }] : [])],
  relations: relation ? [{ from_entity: HUB, type: "LED_BY", to_entity: `person:p${i % 3}`, ...relation }] : [],
});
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

/**
 * Read what a graph stores but its witnesses, with each time as its place among all of them.
 *
 * @param g (SelfGraph): the graph.
 * @return (Promise<string[]>): the rows, sorted.
 */
async function dump(g: SelfGraph): Promise<string[]> {
  const plain = (row: object, drop: string[]) =>
    Object.fromEntries(Object.entries(row).filter(([k, v]) => !drop.includes(k) && v != null));
  const rows: unknown[] = await g.store.matchEdges(g.namespace, { from_label: "Entity", to_label: "Entity" });
  for (const label of ["Entity", "Evidence", "Source", "SourceVersion", "Chunk", "EntityMerge", "Tombstone"]) {
    const drop = label === "Tombstone" ? ["id", "move_id"] : ["move_id"];
    for (const row of await g.store.matchNodes(g.namespace, label)) rows.push([label, plain(row, drop)]);
  }
  const lines = rows.map((row) => JSON.stringify(row).replaceAll(g.namespace, "ns")).join("\n");
  const stamp = /\d{4}-\d\d-\d\dT[\d:.]+(?:Z|\+00:00)?/g;
  const order = new Map([...new Set(lines.match(stamp))].sort().map((at, i) => [at, `t${i}`]));
  return lines
    .replace(stamp, (at) => order.get(at)!)
    .split("\n")
    .sort();
}

/** Find the class that defines a method of the store, which its transactions share. */
function ownerOf(g: SelfGraph, method: "matchEdges" | "matchNodes" | "upsertNodes"): GraphPrimitives {
  let owner = Object.getPrototypeOf(g.store) as GraphPrimitives;
  while (!Object.hasOwn(owner, method)) owner = Object.getPrototypeOf(owner);
  return owner;
}

/**
 * Erase a source of two equal graphs, the second with every relation read, and count the edge rows each reads.
 *
 * @param quick (SelfGraph): the graph erased as usual.
 * @param full (SelfGraph): the equal graph whose reads skip the ended filter.
 * @param source (string): the source id.
 * @return (Promise<[number, number]>): the edge rows read in each graph.
 */
async function eraseBoth(quick: SelfGraph, full: SelfGraph, source: string): Promise<[number, number]> {
  const owner = ownerOf(quick, "matchEdges");
  const original = owner.matchEdges;
  const reads: [number, number] = [0, 0];
  let at: 0 | 1 = 0;
  const spy = vi.spyOn(owner, "matchEdges").mockImplementation(async function (this: GraphPrimitives, ns, options) {
    const { equals, ...rest } = options;
    const every = at === 1 && JSON.stringify(equals) === '{"is_current":false}';
    const rows = await original.call(this, ns, every ? rest : options);
    reads[at] += rows.length;
    return rows;
  });
  const done = await quick.sources.erase(source);
  at = 1;
  const expected = await full.sources.erase(source);
  spy.mockRestore();
  expect(done).toEqual(expected);
  expect(await dump(quick)).toEqual(await dump(full));
  return reads;
}

/**
 * Give the company many unrelated relations and three leaders, each from its own source and replaced by the next.
 *
 * @param g (SelfGraph): an empty graph.
 * @param mentions (number): how many unrelated relations.
 * @param by (string): "judge" to end the replaced ones by hand, as the LLM judge does, or "limit" when max_count does.
 * @return (Promise<[string, string, string]>): the leader relation ids, oldest first.
 */
async function addLeaders(g: SelfGraph, mentions: number, by: string): Promise<[string, string, string]> {
  for (let i = 0; i < mentions; i++) {
    const has = [{ from_entity: HUB, type: "HAS", to_entity: `ticket:t${i}` }];
    await save(g, i, undefined, { ...note(i), relations: has });
  }
  for (let i = 0; i < 3; i++) await save(g, `led${i}`, undefined, led(i, {}, { event_time: `201${i}-01-01` }));
  const ends = { from_label: "Entity", to_label: "Entity", type: "LED_BY" };
  const rows = new Map((await g.store.matchEdges(g.namespace, ends)).map((e) => [e.to_id, e.props]));
  const leads = [0, 1, 2].map((i) => rows.get(`person:p${i}`)!);
  const ids = leads.map((props) => props.id as string) as [string, string, string];
  for (const i of by === "judge" ? [0, 1] : []) {
    const { id, event_time, created_at } = leads[i + 1]!;
    const at = { invalidated_at: event_time, invalidated_known_at: created_at };
    await g.store.updateCurrentEdge(g.namespace, ids[i]!, { is_current: false, invalidated_by: id, ...at });
  }
  return ids;
}

await forEachStore("shared entity edits", (spec) => {
  const fresh = freshGraphs(spec, "hub");
  const shared = async (mentions: number, options: object = {}) => {
    const g = fresh({ extractor });
    for (let i = 0; i < mentions; i++) await g.insert.text(`T${i} about Acme.`, { source_id: `n${i}`, ...options });
    return g;
  };

  const slow = { timeout: storeTimeout(spec.name) };
  const hubs: { aliases?: string[]; properties?: object }[] = [
    {},
    { aliases: ["ACME Corp"], properties: { tier: "gold" } },
  ];
  const others = ["none", "retired", "current"];
  const ways = ["limit", "judge"];
  const states = ["erased", "replaced"];
  const leaderGraph = (by: string) => {
    const cap = by === "limit" ? { from: { types: ["Company"], max_count: 1 } } : {};
    const relations = [{ type: "LED_BY", ...cap }, { type: "HAS" }];
    const entities = [{ name: "Company" }, { name: "Person" }, { name: "Ticket" }];
    return fresh({ schema: { entities, relations } as never, contradiction: "supersede" });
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

  it.each(hubs)("reads no more to erase a source when more sources state its entity: %o", slow, async (hub) => {
    const about = (i: number | string) => ({ ...note(i), entities: [{ ...acme, ...hub }, ...alone(i).entities] });
    const reads: number[][] = [];
    for (const mentions of [40, 120]) {
      const g = fresh();
      for (let i = 0; i < mentions; i++) await save(g, i, undefined, about(i));
      const found: number[] = [];
      const count = <T extends unknown[]>(rows: T): T => {
        found[found.length - 1]! += rows.length;
        return rows;
      };
      const { matchNodes, matchEdges } = g.store;
      vi.spyOn(g.store, "matchNodes").mockImplementation(async (...a) => count(await matchNodes.apply(g.store, a)));
      vi.spyOn(g.store, "matchEdges").mockImplementation(async (...a) => count(await matchEdges.apply(g.store, a)));
      for (const work of [
        () => g.sources.erase("n1", { dry_run: true }),
        () => g.sources.erase("n1"),
        () => g.sources.erase("n2"),
        () => save(g, "new", undefined, about("new")),
      ]) {
        found.push(0);
        await work();
      }
      vi.restoreAllMocks();
      reads.push(found);
      expect(await state(g)).toEqual([mentions - 1, mentions - 1, true]);
      const { aliases, properties } = (await g.entities.get(HUB))!;
      expect({ aliases, properties }).toEqual({ aliases: [], properties: {}, ...hub });
    }
    const slack = hub.aliases ? 3 : 0;
    for (const [i, few] of reads[0]!.entries()) expect(reads[1]![i]).toBeLessThanOrEqual(few + slack);
  });

  it.each(others)("leaves no value only the erased source stated, another source: %s", slow, async (other) => {
    const g = fresh();
    const gold = { aliases: ["ACME Corp"], properties: { tier: "gold" } };
    for (let i = 0; i < (other === "retired" ? 20 : 80); i++) await save(g, i, undefined, named);
    await save(g, 2, "silver.", led(2, { properties: { tier: "silver" } }));
    if (other !== "none") await save(g, 1, "gold.", led(1, gold));
    await save(g, 0, "gold.", led(0, gold));
    const bronze = led(0, { properties: { tier: "bronze", desk: "9" } });
    if (other === "retired") await g.sources.retire("n1");
    else await save(g, 0, "bronze.", bronze, { replace_source: false });
    await g.sources.erase("n0");
    const node = (await g.store.getNode(g.namespace, "Entity", HUB))!;
    const held = JSON.stringify([node.properties_json, node.history_json]);
    expect(held).not.toMatch(/bronze|desk/);
    expect(held.includes("gold")).toBe(other === "current");
    expect(((node.aliases as string[] | null) ?? []).length > 0).toBe(other !== "none");
    expect((await g.entities.get(HUB))!.properties).toEqual({ tier: other === "current" ? "gold" : "silver" });
    const [count, live, trusted] = await state(g);
    expect([count, trusted]).toEqual([live, true]);
  });

  it.each([1, 2, 3, 4])("stores after random erases what a full read stores: seed %i", slow, async (seed) => {
    let at = seed;
    const below = (n: number) => {
      at = (Math.imul(at, 1103515245) + 12345) & 0x7fffffff;
      return (at >>> 8) % n;
    };
    const stated = (i: number) => {
      const properties: Record<string, string> = {};
      for (const key of ["tier", "desk"]) if (below(5) < 2) properties[key] = ["a", "b", `only ${i}`][below(3)]!;
      const aliases = ["AC", `A${i}`].slice(below(3));
      const relation = below(10) < 3 ? { event_time: `20${10 + below(16)}-01-01` } : undefined;
      return led(i, { properties, aliases }, relation);
    };
    const relations = [{ type: "LED_BY", from: { types: ["Company"], max_count: 1 } }];
    const schema = { entities: [{ name: "Company" }, { name: "Person" }], relations } as never;
    const [quick, full] = [fresh({ schema }), fresh({ schema })];
    const both = async (work: (g: SelfGraph) => Promise<unknown>) => {
      for (const g of [quick, full]) await work(g);
    };
    for (let i = 0; i < 26; i++) {
      const facts = stated(i);
      await both((g) => save(g, i, undefined, facts));
    }
    for (let step = 0; step < 12; step++) {
      const [i, take, kind, facts] = [below(26), `take ${below(3)}.`, below(4), stated(below(26))];
      const tier = "abc"[below(3)]!;
      if (kind === 0) await both((g) => save(g, i, take, facts));
      else if (kind === 1) await both((g) => save(g, i, take, facts, { event_time: OLD }));
      else if (kind === 2) await both((g) => g.entities.update(HUB, { properties: { tier } }));
      else await both((g) => g.sources.retire(`n${i}`));
    }
    if (seed % 2) {
      const globex = { entities: [{ type: "Company", name: "Globex", properties: { desk: "g" } }] };
      await both((g) => g.insert.facts(globex, { source_id: "n3" }));
      await both((g) => g.entities.merge(HUB, "company:globex"));
    }
    await both((g) => save(g, 4));
    const first = below(26);
    for (let k = 0; k < 5; k++) {
      const id = `n${(first + k * 7) % 26}`;
      const trusted = (await state(quick))[2];
      const plan = await quick.sources.erase(id, { dry_run: true });
      await ops.dropWitnesses(full.store, full.namespace, [HUB]);
      const done = await quick.sources.erase(id);
      expect(done).toEqual(await full.sources.erase(id));
      expect([plan.erased, plan.evidence]).toEqual([done.erased, done.evidence]);
      expect(await dump(quick)).toEqual(await dump(full));
      const [count, live, still] = await state(quick);
      expect([count, still]).toEqual([live, trusted && (count as number) >= 16]);
    }
  });

  it("does not bring back a relation that is current again when an erase deletes what retired it", async () => {
    const g = await shared(20, { facts: named });
    for (const [i, who] of ["ann", "bob"].entries()) {
      await save(g, who, undefined, led(i, {}, { event_time: "2020-01-01" }));
    }
    const ids = new Map((await g.relations.list()).items.map((r) => [r.to_entity, r.id]));
    const [ann, bob] = [ids.get("person:p0")!, ids.get("person:p1")!];
    const edges = await g.store.listEdgeVersions(g.namespace, bob);
    const at = edges[0]!.props.created_at;
    const ended = { is_current: false, invalidated_by: bob, invalidated_at: at, invalidated_known_at: at };
    await g.store.updateCurrentEdge(g.namespace, ann, ended);
    const found = async () => (await ops.retiredBy(g.store, g.namespace, edges, new Set([bob]), true)).length;
    expect(await found()).toBe(1);
    await save(g, "again", undefined, led(0, {}, {}));
    const current = async () => (await g.relations.versions(ann)).map((v) => v.is_current);
    expect(await current()).toEqual([true, false]);
    expect(await found()).toBe(0);
    await g.sources.erase("nbob");
    expect(await current()).toEqual([true, false]);
    expect((await state(g))[2]).toBe(true);
  });

  it.each(ways)("reads no more to erase a replaced relation when more touch its entity: %s", slow, async (by) => {
    const reads: number[][] = [];
    for (const mentions of [20, 60]) {
      const [quick, full] = [leaderGraph(by), leaderGraph(by)];
      await addLeaders(quick, mentions, by);
      const ids = await addLeaders(full, mentions, by);
      const [first, second, last] = ids;
      const before = await quick.relations.versions(first);
      expect(before.map((v) => [v.is_current, v.invalidated_by])).toEqual([[false, second]]);
      const one = await eraseBoth(quick, full, "nled1");
      const after = await quick.relations.versions(first);
      expect([after[0]!.is_current, after[0]!.invalidated_by]).toEqual([false, last]);
      if (by === "judge") expect(after).toEqual([{ ...before[0], invalidated_by: last }]);
      else expect(after.slice(1)).toEqual(before);
      const two = await eraseBoth(quick, full, "nled2");
      const again = await quick.relations.versions(first);
      expect(again.map((v) => v.is_current)).toEqual([true, ...after.map(() => false)]);
      expect(again.slice(1)).toEqual(after);
      expect(Math.min(one[1] - one[0], two[1] - two[0])).toBeGreaterThanOrEqual(mentions);
      reads.push([one[0], two[0]]);
    }
    expect(reads[0]).toEqual(reads[1]);
  });

  it.each(states)("reads no more relations when a retired source states one of them: %s", slow, async (which) => {
    const reads: number[] = [];
    for (const mentions of [20, 60]) {
      const [quick, full] = [leaderGraph("limit"), leaderGraph("limit")];
      await addLeaders(quick, mentions, "limit");
      const ids = await addLeaders(full, mentions, "limit");
      for (const g of [quick, full]) {
        if (which === "erased") await save(g, "too", undefined, led(2, {}, { event_time: "2012-01-01" }));
        await g.sources.retire(which === "erased" ? "ntoo" : "nled1");
      }
      const [quickReads, fullReads] = await eraseBoth(quick, full, "nled2");
      const ends = { from_label: "Entity", to_label: "Entity", type: "LED_BY", current_only: true };
      const rows = await quick.store.matchEdges(quick.namespace, ends);
      expect(rows.map((e) => e.props.id)).toEqual([ids[which === "erased" ? 1 : 0]]);
      expect(fullReads - quickReads).toBeGreaterThanOrEqual(mentions);
      reads.push(quickReads);
    }
    expect(reads[0]).toBe(reads[1]);
  });
});
