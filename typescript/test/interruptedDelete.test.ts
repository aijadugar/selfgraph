import { expect, it, vi } from "vitest";
import { NotFoundError, type SelfGraph } from "../src/index.js";
import { L_ENTITY, L_STEP } from "../src/labels.js";
import { bury, nodesById, relationVersions } from "../src/ops.js";
import { countStoreWrites, forEachStore, freshGraphs, storeCalls } from "./helpers.js";

const OPERATIONS: Record<string, (g: SelfGraph) => Promise<unknown>> = {
  entities_delete: (g) => g.entities.delete("person:ann"),
  relations_delete: (g) => g.relations.delete("relation:knows"),
  prune_orphaned: (g) => g.maintenance.prune({ orphaned: true, dry_run: false }),
  dedupe_relations: (g) => g.maintenance.dedupeRelations({ dry_run: false }),
};

async function instant(): Promise<Date> {
  await new Promise((resolve) => setTimeout(resolve, 10));
  const stamp = new Date();
  await new Promise((resolve) => setTimeout(resolve, 10));
  return stamp;
}

await forEachStore("interrupted delete (#1569)", (spec) => {
  const open = freshGraphs(spec, "interrupted-delete");

  const seed = async () => {
    const g = open();
    for (const [name, type] of [
      ["Ann", "Person"],
      ["Bob", "Person"],
      ["Acme", "Company"],
      ["Old", "Temp"],
      ["Older", "Temp"],
    ] as const) {
      await g.entities.create(name, type);
    }
    await g.relations.create("person:ann", "WORKS_AT", "company:acme", { id: "relation:works" });
    await g.relations.create("person:ann", "KNOWS", "person:bob", { id: "relation:knows" });
    for (const id of ["relation:x1", "relation:x2"]) {
      await g.relations.create("person:bob", "KNOWS", "company:acme", { id });
    }
    return g;
  };

  const outcome = async (g: SelfGraph, since: Date) => {
    const d = await g.diff(since, await instant());
    return [
      d.entities_deleted.map((t) => t.id).sort(),
      d.relations_deleted.map((t) => t.id).sort(),
      d.relations_added.map((r) => [r.id, r.revision]).sort(),
    ];
  };

  it.runIf(!spec.transactional)(
    "records a delete cut off at any write once after a retry",
    async () => {
      for (const [name, operation] of Object.entries(OPERATIONS)) {
        const clean = await seed();
        const since = await instant();
        const writes = await countStoreWrites(clean, null, async () => void (await operation(clean)));
        const whole = await outcome(clean, since);
        expect(whole[0]!.length + whole[1]!.length).toBeGreaterThan(0);
        for (let cut = 0; cut < writes.length; cut++) {
          const g = await seed();
          const start = await instant();
          await countStoreWrites(g, cut, async () => {
            await expect(operation(g)).rejects.toThrow("connection lost");
          });
          await operation(g).catch((err: unknown) => {
            if (!(err instanceof NotFoundError)) throw err;
          });
          expect(await outcome(g, start), `${name} cut at write ${cut}: ${writes[cut]}`).toEqual(whole);
        }
      }
    },
    120_000,
  );
  it("retains updates and certifications after a pending deletion", async () => {
    const g = await seed();
    const since = await instant();
    const entity = (await nodesById(g.store, g.namespace, L_ENTITY, ["person:ann"])).get("person:ann")!;
    await bury(g.store, g.namespace, "delete", [entity], []);
    await g.entities.update("person:ann", { properties: { note: "updated" } });
    expect((await g.diff(since, await instant())).entities_deleted).toHaveLength(0);
    await g.entities.delete("person:ann");
    expect((await g.diff(since, await instant())).entities_deleted.map((t) => t.id)).toEqual(["person:ann"]);

    const h = await seed();
    const start = await instant();
    const history = (await relationVersions(h.store, h.namespace, ["relation:knows"])).get("relation:knows")!;
    await bury(h.store, h.namespace, "delete", [], [history[history.length - 1]!], undefined, history);
    await h.relations.update("relation:knows", { set_properties: { note: "updated" } });
    await h.relations.certify("relation:knows", { by: "reviewer" });
    const before = await h.diff(start, await instant());
    expect(before.relations_deleted).toHaveLength(0);
    expect(before.relations_certified.some((r) => r.certifications.length > 0)).toBe(true);
    await h.relations.delete("relation:knows");
    const after = await h.diff(start, await instant());
    expect(after.relations_deleted.map((t) => t.id)).toEqual(["relation:knows"]);
    expect(after.relations_certified.some((r) => r.certifications.length > 0)).toBe(true);
    expect(after.relations_revised.filter((r) => r.id === "relation:knows")).toHaveLength(1);
  });

  it.runIf(!spec.transactional)("cut delete then merge clears pending tombstones", async () => {
    const g = await seed();
    const since = await instant();
    const original = g.store.upsertNodes.bind(g.store);
    const spy = vi.spyOn(g.store, "upsertNodes").mockImplementation(async (ns, label, rows, options) => {
      await original(ns, label, rows, options);
      if (label === "Tombstone") throw new Error("connection lost");
    });
    try {
      await expect(g.entities.delete("person:ann")).rejects.toThrow("connection lost");
    } finally {
      spy.mockRestore();
    }
    const tombstones = await g.store.matchNodes(g.namespace, "Tombstone");
    expect(tombstones.map((row) => row.target_id)).toEqual(expect.arrayContaining(["person:ann", "relation:works"]));
    await g.entities.merge("person:bob", "person:ann");
    const d = await g.diff(since, await instant());
    expect(d.entities_deleted).toHaveLength(0);
    expect(d.relations_deleted).toHaveLength(0);
    expect((await g.relations.get("relation:works"))?.from_entity).toBe("person:bob");
  });

  it("deletes a hub entity in as many store calls with many relations and decisions", async () => {
    const counts: number[] = [];
    for (const size of [4, 16]) {
      const g = open();
      const range = Array.from({ length: size }, (_, i) => i);
      const entities = ["hub", ...range.map((i) => `p${i}`)].map((name) => ({ type: "Person", name }));
      const relations = range.map((i) => {
        return { id: `relation:l${i}`, from_entity: "person:hub", type: "KNOWS", to_entity: `person:p${i}` };
      });
      const decisions = range.flatMap((i) => [
        { id: `decision:s${i}`, title: `S${i}`, actor_entity: `person:p${i}`, steps: [`relation:l${i}`] },
        { id: `decision:a${i}`, title: `A${i}`, actor_entity: "person:hub" },
        { id: `decision:k${i}`, title: `K${i}`, alternative_entities: ["person:hub", `person:p${i}`] },
      ]);
      await g.insert.facts({ entities, relations, decisions });
      const calls = await storeCalls(g, async () => {
        const gone = await g.entities.delete("person:hub");
        expect([gone.deleted_relation_versions, gone.deleted_decisions]).toEqual([size, 2 * size]);
      });
      counts.push(calls.length);
      const left = (await g.decisions.list({ limit: 100 })).items.map((d) => [d.id, d.alternative_entities]);
      expect(left.sort()).toEqual(range.map((i) => [`decision:k${i}`, [`person:p${i}`]]).sort());
      expect(await g.store.matchNodes(g.namespace, L_STEP)).toEqual([]);
    }
    expect(counts[0]).toBe(counts[1]);
  });

  it("operations that drop ids without burying clear pending tombstones", async () => {
    const buryTarget = async (g: SelfGraph, eid: string, rids: string[]) => {
      const entity = (await nodesById(g.store, g.namespace, L_ENTITY, [eid])).get(eid)!;
      const versions = await relationVersions(g.store, g.namespace, rids);
      const newest = [...versions.values()].map((edges) => edges[edges.length - 1]!);
      const history = [...versions.values()].flat();
      await bury(g.store, g.namespace, "delete", [entity], newest, undefined, history);
    };

    const g1 = await seed();
    const s1 = await instant();
    await buryTarget(g1, "person:ann", ["relation:works", "relation:knows"]);
    await g1.entities.merge("person:bob", "person:ann");
    const d1 = await g1.diff(s1, await instant());
    expect(d1.entities_deleted).toHaveLength(0);
    expect(d1.relations_deleted).toHaveLength(0);
    expect((await g1.relations.get("relation:works"))?.from_entity).toBe("person:bob");

    const g2 = await seed();
    const derived2 = await g2.relations.create("person:ann", "FOLLOWS", "company:acme");
    const s2 = await instant();
    await buryTarget(g2, "person:ann", [derived2.id]);
    await g2.entities.retype("person:ann", "Member");
    const d2 = await g2.diff(s2, await instant());
    expect(d2.entities_deleted).toHaveLength(0);
    expect(d2.relations_deleted).toHaveLength(0);

    const g3 = await seed();
    const derived3 = await g3.relations.create("person:ann", "FOLLOWS", "company:acme");
    const s3 = await instant();
    const hist3 = (await relationVersions(g3.store, g3.namespace, [derived3.id])).get(derived3.id)!;
    await bury(g3.store, g3.namespace, "delete", [], [hist3[hist3.length - 1]!], undefined, hist3);
    await g3.maintenance.renameType("FOLLOWS", "TRACKS", { kind: "relation", dry_run: false });
    expect((await g3.diff(s3, await instant())).relations_deleted).toHaveLength(0);

    const g4 = await seed();
    const merged = await g4.entities.merge("person:bob", "person:ann");
    const s4 = await instant();
    const hist4 = (await relationVersions(g4.store, g4.namespace, ["relation:works"])).get("relation:works")!;
    await bury(g4.store, g4.namespace, "delete", [], [hist4[hist4.length - 1]!], undefined, hist4);
    await g4.entities.unmerge(merged.merges[0]!.id);
    expect((await g4.diff(s4, await instant())).relations_deleted).toHaveLength(0);
  });
});
