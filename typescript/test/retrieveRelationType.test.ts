import { expect, it, vi } from "vitest";

import type { SelfGraph } from "../src/index.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

const SCHEMA = {
  relations: [
    {
      type: "WORKS_AT",
      aliases: ["EMPLOYED_AT"],
      synonyms: ["on the payroll of"],
      from: { types: ["Person"] },
      to: { types: ["Company"] },
    },
  ],
};
const FACT = "Ann -[WORKS_AT]-> Acme";
const BOTH = ["person:ann", "company:acme"];

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "by_type");
  const link = async (g: SelfGraph, type = "WORKS_AT", others: Array<[string, string]> = []): Promise<SelfGraph> => {
    for (const [name, kind] of [["Ann", "Person"], ["Acme", "Company"], ...others] as Array<[string, string]>)
      await g.entities.create(name, kind);
    await g.relations.create("person:ann", type, "company:acme");
    return g;
  };
  const seeds = async (g: SelfGraph, query: string, options: Parameters<SelfGraph["retrieve"]>[1] = {}) =>
    (await g.retrieve(query, options)).seeds.map((s) => s.id);

  it.each(["bfs", "dfs", "ppr"] as const)("retrieves a relation with no source from its type alone: %s", async (s) => {
    const g = await link(open());
    for (const query of ["WORKS_AT", "works at", "What WORKS_AT relationships are recorded?"]) {
      const result = await g.retrieve(query, { strategy: s });
      expect(
        result.seeds.map((x) => [x.id, x.score]),
        query,
      ).toEqual(BOTH.map((id) => [id, 1]));
      expect(result.reason, query).toBeNull();
      expect(result.context, query).toContain(FACT);
    }
    expect((await g.checkAnswerable("WORKS_AT")).verdict).toBe("answerable");
    expect((await g.retrieve("OWNS")).reason).toBe("no_seeds_matched");
  });

  it("finds the relation type beside a weak entity match", async () => {
    const g = await link(open(), "WORKS_AT", [["Water Works Museum", "Place"]]);
    const result = await g.retrieve("WORKS_AT");
    expect(result.seeds.map((s) => s.id)).toEqual(["place:water-works-museum", ...BOTH]);
    expect(result.context).toContain(FACT);
    expect(result.context).toContain("Water Works Museum");
    expect(await seeds(g, "WORKS_AT", { k: 1 })).toEqual(["place:water-works-museum"]);
  });

  it("does not reorder what other seeds reach", async () => {
    const others: Array<[string, string]> = [
      ["Water Works Museum", "Place"],
      ["Bob", "Person"],
      ["Cy", "Person"],
      ["Dee", "Person"],
    ];
    const g = await link(open(), "WORKS_AT", others);
    for (const [from, type, to] of [
      ["place:water-works-museum", "GUIDED_BY", "person:bob"],
      ["place:water-works-museum", "GUIDED_BY", "person:dee"],
      ["person:dee", "LIKES", "company:acme"],
      ["person:bob", "KNOWS", "person:cy"],
    ] as const)
      await g.relations.create(from, type, to);
    const { context, seeds: found } = await g.retrieve("WORKS_AT");
    expect(found.map((s) => s.id)).toEqual(["place:water-works-museum", ...BOTH]);
    const at = ["Bob -[KNOWS]-> Cy", "Dee -[LIKES]-> Acme", FACT].map((line) => context.indexOf(line));
    expect(at[0]).toBeGreaterThan(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });

  it("adds no relation type seeds when the query names or asks about an entity", async () => {
    const g = await link(open(), "WORKS_AT", [["Bob", "Person"]]);
    await g.relations.create("person:bob", "WORKS_AT", "company:acme");
    expect((await seeds(g, "who works where")).sort()).toEqual(["company:acme", "person:ann", "person:bob"]);
    expect(await seeds(g, "where does Ann work")).toEqual(["person:ann"]);
    await g.entities.create("Payment API", "Service");
    expect(await seeds(g, "who works on payments")).toEqual(["service:payment-api"]);
  });

  it("gains no relation type seeds for a query about a missing entity", async () => {
    const g = open();
    const people = ["Ann", "Bob", "Cy", "Dee"];
    const boats = ["Skiff", "Sloop", "Yawl", "Ketch"];
    for (const name of people) await g.entities.create(name, "Person");
    for (const name of boats) await g.entities.create(name, "Boat");
    for (const [i, person] of people.entries())
      await g.relations.create(`person:${person.toLowerCase()}`, "OWNS", `boat:${boats[i].toLowerCase()}`);
    const result = await g.retrieve("who owns payments");
    expect(result.seeds).toEqual([]);
    expect(result.reason).toBe("no_seeds_matched");
    expect(await seeds(g, "who OWNS payments")).toHaveLength(8);
    expect(await seeds(g, "who owns")).toHaveLength(8);
  });

  it("matches part of a relation type only when nothing else seeds", async () => {
    const g = await link(open(), "HAS_BILLING_OWNER");
    expect(await seeds(g, "owner")).toEqual(BOTH);
    expect((await g.checkAnswerable("owner")).verdict).toBe("answerable");
    expect(await seeds(g, "owner invoices")).toEqual([]);
    await g.entities.create("Owner Manual", "Book");
    expect(await seeds(g, "owner")).toEqual(["book:owner-manual"]);
  });

  it("matches an alias at every tier and a synonym from the synonyms tier", async () => {
    const g = await link(open({ schema: SCHEMA }));
    for (const [tier, found] of [
      ["bm25", []],
      ["synonyms", BOTH],
    ] as const) {
      expect(await seeds(g, "employed at", { seeds: tier })).toEqual(BOTH);
      expect(await seeds(g, "on the payroll of", { seeds: tier })).toEqual(found);
    }
  });

  it("caps relation type seeds and shares them between types", async () => {
    const g = open();
    const people = Array.from({ length: 30 }, (_, i) => i);
    await g.insert.facts({
      entities: [
        ...["Acme", "Globex"].map((name) => ({ type: "Company", name })),
        ...people.map((i) => ({ type: "Person", name: `P${i}` })),
      ],
      relations: people.flatMap((i) => [
        { from_entity: `person:p${i}`, type: "LEADS", to_entity: "company:acme" },
        { from_entity: `person:p${i}`, type: "OWNS", to_entity: "company:globex" },
      ]),
    });
    const found = await seeds(g, "who owns or leads");
    expect(found).toHaveLength(10);
    expect(found).toEqual(expect.arrayContaining(["company:acme", "company:globex"]));
    expect(await seeds(g, "who owns or leads", { k: 3 })).toHaveLength(3);
  });

  it("follows as_of", async () => {
    const g = await link(open());
    const [rel] = (await g.relations.list()).items;
    await g.relations.correct(rel!.id, { event_time: "2020-01-01" });
    await g.relations.end(rel!.id, { at: "2021-01-01" });
    expect(await seeds(g, "WORKS_AT", { as_of: "2020-06-01" })).toEqual(BOTH);
    expect(await seeds(g, "WORKS_AT", { as_of: "2019-06-01" })).toEqual([]);
    expect(await seeds(g, "WORKS_AT")).toEqual([]);
  });

  it.each([{ synonyms: ["payments"] }, { aliases: ["PAYMENTS"] }])(
    "guards an entity from a schema term until its relation type is stored: %j",
    async (unused) => {
      const settles = { type: "SETTLES", from: { types: ["Person"] }, to: { types: ["Item"] }, ...unused };
      const g = open({ schema: { relations: [settles] } });
      for (const [name, kind] of [
        ["Payment API", "Service"],
        ["Ann", "Person"],
        ["Boat", "Item"],
      ] as const)
        await g.entities.create(name, kind);
      await g.relations.create("person:ann", "OWNS", "item:boat");
      const query = "who owns payments";
      const reads = [{}, { as_of: "2100-01-01" }];
      for (const options of reads) expect(await seeds(g, query, options)).toEqual(["service:payment-api"]);
      await g.relations.create("person:ann", "SETTLES", "item:boat");
      for (const options of reads)
        expect(await seeds(g, query, options)).toEqual(["service:payment-api", "person:ann", "item:boat"]);
    },
  );

  it("does not let a relation type that ended stand in for one that holds", async () => {
    const g = await link(open(), "HAS_OWNER", [
      ["Bob", "Person"],
      ["Globex", "Company"],
    ]);
    await g.relations.create("person:bob", "OWNER", "company:globex", { event_time: "2020-01-01" });
    const ended = (await g.relations.list()).items.find((r) => r.type === "OWNER")!;
    await g.relations.end(ended.id, { at: "2021-01-01" });
    expect(await seeds(g, "owner", { as_of: "2020-06-01" })).toEqual(["person:bob", "company:globex"]);
    expect(await seeds(g, "owner", { as_of: "2100-01-01" })).toEqual(BOTH);
    expect(await seeds(g, "owner")).toEqual(BOTH);
  });

  it("does not seed from a relation type the walk leaves out", async () => {
    const g = await link(open());
    await g.entities.create("Bob", "Person");
    await g.entities.create("Boat", "Item");
    await g.relations.create("person:bob", "OWNS", "item:boat");
    expect(await seeds(g, "WORKS_AT", { relation_types: ["OWNS"] })).toEqual([]);
    expect(await seeds(g, "WORKS_AT", { relation_types: ["WORKS_AT"] })).toEqual(BOTH);
    expect(await seeds(g, "who owns or works at", { relation_types: ["WORKS_AT"] })).toEqual(BOTH);
  });

  it("lists the relation types of as_of reads once until a write", async () => {
    const g = await link(open());
    const spy = vi.spyOn(g.store, "matchEdges");
    const scans = () =>
      spy.mock.calls.filter(
        ([, o = {}]) =>
          o.from_label === "Entity" &&
          o.to_label === "Entity" &&
          !(o.type || o.from_id || o.to_id || o.from_in?.length || o.to_in?.length),
      ).length;
    const later = { as_of: "2100-01-01" };
    expect(await seeds(g, "WORKS_AT", later)).toEqual(BOTH);
    const first = scans();
    expect(first).toBeGreaterThan(0);
    expect(await seeds(g, "zebra crossing", later)).toEqual([]);
    expect(await seeds(g, "LEADS", later)).toEqual([]);
    expect(scans()).toBe(first);
    spy.mockRestore();
    await g.relations.create("person:ann", "LEADS", "company:acme");
    expect(await seeds(g, "LEADS", later)).toEqual(BOTH);
  });
}

await forEachStore("relation type seeds", suite);
