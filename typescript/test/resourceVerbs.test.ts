import { expect, it } from "vitest";
import { forEachStore, freshGraphs } from "./helpers.js";

await forEachStore("list reads", (spec) => {
  const open = freshGraphs(spec, "list-reads");
  const people = {
    entities: [...["Ann", "Bob", "Cid"].map((name) => ({ type: "Person", name })), { type: "Org", name: "Acme" }],
    relations: [
      { from_entity: "person:ann", type: "works at", to_entity: "org:acme" },
      { from_entity: "person:bob", type: "WORKS_AT", to_entity: "org:acme" },
      { from_entity: "person:ann", type: "KNOWS", to_entity: "person:bob" },
    ],
  };

  it("iterates a list page over its items and gives their length", async () => {
    const graph = open();
    await graph.insert.facts(people, { source_id: "notes" });
    const page = await graph.entities.list({ limit: 3 });
    expect([...page].map((e) => e.id)).toEqual(["org:acme", "person:ann", "person:bob"]);
    expect(page.length).toBe(3);
    expect(Object.keys(JSON.parse(JSON.stringify(page)))).toEqual(["items", "next_cursor"]);
  });

  it("counts entities and relations by type as list matches them", async () => {
    const graph = open();
    await graph.insert.facts(people, { source_id: "notes" });
    const entities = [];
    for (const type of [null, "person", "Org", "Place"]) entities.push(await graph.entities.count({ type }));
    const relations = [];
    for (const type of [null, "works at", "KNOWS", "OWNS"]) relations.push(await graph.relations.count({ type }));
    expect(entities).toEqual([4, 3, 1, 0]);
    expect(relations).toEqual([3, 2, 1, 0]);
  });

  it("reads several entities with getMany in the order given", async () => {
    const graph = open();
    await graph.insert.facts(people, { source_id: "notes" });
    const found = await graph.entities.getMany(["person:bob", "person:zed", "Person:Ann", "person:bob"]);
    expect(found.map((e) => e?.id ?? null)).toEqual(["person:bob", null, "person:ann", "person:bob"]);
    expect(await graph.entities.getMany([])).toEqual([]);
  });
});

await forEachStore("resource verbs", (spec) => {
  const open = freshGraphs(spec, "resource-verbs");
  it("uses shared update and clear behavior", async () => {
    const graph = open();
    await graph.entities.create("Ada", "Person");
    await graph.entities.create("Engine", "Machine");
    const relation = await graph.relations.create("person:ada", "WORKED_ON", "machine:engine");
    const pref = await graph.preferences.create("person:ada", "choice", "machine:engine", { strength: 0.5 });
    const decision = await graph.decisions.create("Pick", { summary: "kept" });
    const kept = [
      (await graph.preferences.update(pref.id, { strength: null, properties: { x: 1 } })).strength,
      (await graph.relations.update(relation.id, { event_time: null, set_properties: { x: 1 } })).properties.x,
      (await graph.decisions.update(decision.id, { summary: null, title: "Picked" })).summary,
    ];
    const cleared = [
      (await graph.preferences.update(pref.id, { clear: ["strength"] })).strength,
      (await graph.relations.update(relation.id, { clear: ["x"] })).properties.x ?? null,
      (await graph.decisions.update(decision.id, { clear: ["summary"] })).summary,
    ];
    expect(kept).toEqual([0.5, 1, "kept"]);
    expect(cleared).toEqual([null, null, null]);
    await graph.relations.update(relation.id, { set_properties: { a: 1, b: 2 } });
    const changed = await graph.relations.update(relation.id, { clear: ["a"], remove_properties: ["b"] });
    expect(changed.properties).not.toHaveProperty("a");
    expect(changed.properties).not.toHaveProperty("b");
    const batch = await graph.relations.updateMany([{ id: relation.id, clear: ["x"] }]);
    expect(batch[0]!.properties).not.toHaveProperty("x");
  });
});
