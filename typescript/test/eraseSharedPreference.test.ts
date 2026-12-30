import { expect, it } from "vitest";
import { preferenceId, type SelfGraph } from "../src/index.js";
import { forEachStore, freshGraphs } from "./helpers.js";

type Values = [number | null, string | null, string | null];

const NOTHING: Values = [null, null, null];
const MINE: Values = [0.2, "tool:pg", "mine"];
const THEIRS: Values = [1, "tool:kv", "SECRET"];
const NAMED: Record<string, Values> = { nothing: NOTHING, mine: MINE, theirs: THEIRS };

interface Given {
  strength?: number | null;
  about_entity?: string | null;
  properties?: Record<string, string | null>;
}

const stating = (values: Given) => {
  const named = ["tool:redis", ...(values.about_entity ? [values.about_entity] : [])].map((id) => id.split(":"));
  return {
    entities: [{ type: "Person", name: "Ann" }, ...named.map(([type, name]) => ({ type: type!, name: name! }))],
    preferences: [{ subject_entity: "person:ann", key: "db", value_entity: "tool:redis", ...values }],
  };
};

/** Run one step: who writes (a source id, hand, or edit for an update by hand) and what, or retire or create it. */
async function write(g: SelfGraph, step: string): Promise<void> {
  if (step === "retire" || step === "create") {
    const stance = step === "retire" ? "disinterest" : "preference";
    await g.preferences.create("person:ann", "db", "tool:redis", { stance });
    return;
  }
  const [who, what] = step.split(" ") as [string, string];
  const [strength, about_entity, note] = NAMED[what] ?? NOTHING;
  let values: Given = { strength: Number(what) };
  if (what in NAMED) values = { strength, about_entity, properties: note ? { note } : {} };
  if (what.startsWith("note:")) values = { properties: { note: what.slice("note:".length) || null } };
  if (who !== "edit") {
    await g.insert.facts(stating(values), who === "hand" ? {} : { source_id: who });
    return;
  }
  const clearing = { clear: ["strength", "about_entity"], remove_properties: ["note"] };
  await g.preferences.update(
    (await g.preferences.list()).items[0]!.id,
    what === "clear" ? clearing : (values as object),
  );
}

await forEachStore("erase of a shared preference (#1976)", (store) => {
  const open = freshGraphs(store, "sharedpref");

  it.each<[string, Values]>([
    ["a nothing, b theirs", NOTHING],
    ["b theirs, a nothing", NOTHING],
    ["a mine, b theirs", MINE],
    ["b theirs, a mine", MINE],
    ["hand mine, b theirs", MINE],
    ["b theirs, hand mine", MINE],
    ["a theirs, b theirs", THEIRS],
    ["a mine, b 0.5, b theirs", MINE],
    ["hand mine, edit 0.4, b theirs", [0.4, "tool:pg", "mine"]],
    ["hand 0.2, a 0.6, edit 0.8, b theirs", [0.8, null, null]],
    ["a 0.1, c 0.2, a 0.1, b theirs", [0.1, null, null]],
    ["a nothing, b note:SECRET-0, b theirs", NOTHING],
    ["hand mine, edit clear, b theirs", NOTHING],
    ["a mine, edit 0.4, b theirs", [0.4, "tool:pg", "mine"]],
    ["a nothing, b 0.3, b 0.6, edit 0.3", [0.3, null, null]],
    ["a mine, edit clear, b theirs", NOTHING],
    ["a mine, edit 0.4, edit 0.5, a 0.6, b theirs", [0.6, "tool:pg", "mine"]],
    ["a 0.2, edit 0.4, a 0.6, b 0.4", [0.6, null, null]],
    ["a 0.2, b 0.4, edit 0.4", [0.4, null, null]],
    ["a 0.4, c 0.2, b 0.4, a 0.4", [0.4, null, null]],
    ["a note:mine, b note:", [null, null, "mine"]],
    ["a note:mine, c note:, b theirs", NOTHING],
    ["hand note:mine, edit note:, b theirs", NOTHING],
    ["a mine, retire, create, b theirs", NOTHING],
    ["a nothing, b 0.30000000000000004", NOTHING],
  ])("%s", async (steps, expected) => {
    const g = open();
    for (const step of steps.split(", ")) await write(g, step);
    const plan = await g.sources.erase("b", { dry_run: true });
    const done = await g.sources.erase("b");
    const p = (await g.preferences.list()).items[0]!;
    expect([p.strength, p.about_entity, p.properties.note ?? null]).toEqual(expected);
    expect(plan.erased).toEqual(done.erased);
    const kept = (await g.entities.list()).items.map((e) => e.id).includes("tool:kv");
    expect(kept).toBe(expected === THEIRS);
    const history = JSON.stringify(await g.preferences.versions(p.id));
    if (expected !== THEIRS) expect(history).not.toContain("SECRET");
  });

  it("does not keep a preference for a hand edit once its sources are erased", async () => {
    const g = open();
    for (const step of ["a mine", "edit 0.4", "b theirs"]) await write(g, step);
    const [p] = (await g.preferences.list()).items;
    await g.sources.erase("b");
    expect((await g.preferences.get(p!.id))!.strength).toBe(0.4);
    expect((await g.sources.erase("a")).erased).toContain(p!.id);
    expect((await g.preferences.list()).items).toEqual([]);
  });

  it("keeps a hand edit of a preference stated again on the survivor after an unmerge", async () => {
    const g = open();
    await g.entities.create("Store", "Tool");
    const state = (source_id: string, name: string, strength: number) => {
      const value_entity = `tool:${name.toLowerCase()}`;
      const preferences = [{ subject_entity: "person:ann", key: "db", value_entity, strength }];
      const entities = [
        { type: "Person", name: "Ann" },
        { type: "Tool", name },
      ];
      return g.insert.facts({ entities, preferences }, { source_id });
    };
    await state("z", "Kv", 0.1);
    const old = preferenceId("person:ann", "preference", "db", "tool:kv");
    const survivor = preferenceId("person:ann", "preference", "db", "tool:store");
    await g.preferences.update(old, { strength: 0.15 });
    await g.preferences.create("person:ann", "db", "tool:kv", { stance: "disinterest" });
    const [merge] = (await g.entities.merge("tool:store", "tool:kv")).merges;
    await state("a", "Store", 0.2);
    await g.preferences.update(survivor, { strength: 0.4 });
    await state("c", "Store", 0.8);
    await g.entities.unmerge(merge!.id);
    await g.sources.erase("c");
    const newest = async (id: string) => (await g.preferences.versions(id, { newest_first: true }))[0]!.strength;
    expect([await newest(survivor), await newest(old)]).toEqual([0.4, 0.15]);
  });

  it.each<[string[]]>([[[]], [["Kv"]]])("takes an entity a merge gave back, each source naming %j", async (known) => {
    const g = open();
    await g.entities.create("Store", "Tool");
    for (const [source_id, about_entity] of Object.entries({ a: null, b: "tool:kv", c: "tool:pg" })) {
      const facts = stating({ about_entity });
      const entities = [...known.map((name) => ({ type: "Tool", name })), ...facts.entities];
      await g.insert.facts({ ...facts, entities }, { source_id });
    }
    await g.entities.merge("tool:store", "tool:kv");
    const about: Array<string | null> = [];
    for (const source of ["c", "b"]) {
      await g.sources.erase(source);
      about.push((await g.preferences.list()).items[0]!.about_entity);
    }
    expect(about).toEqual(["tool:store", null]);
  });

  it.each(["person:anne", "topic:chai"])("takes a value off preferences joined by merging %s", async (joined) => {
    const g = open();
    for (const name of ["Ann", "Anne"]) await g.entities.create(name, "Person");
    for (const name of ["Tea", "Chai"]) await g.entities.create(name, "Topic");
    const tea = { subject_entity: "person:ann", key: "drink", value_entity: "topic:tea" };
    const bySubject = joined === "person:anne";
    const other = { ...tea, [bySubject ? "subject_entity" : "value_entity"]: joined };
    const [noted, bare] = bySubject ? [other, tea] : [tea, other];
    const secret = { ...noted, properties: { note: "SECRET" }, strength: 0.4 };
    await g.insert.facts({ preferences: [noted] }, { source_id: "a" });
    await g.insert.facts({ preferences: [secret] }, { source_id: "b" });
    await g.insert.facts({ preferences: [bare] }, { source_id: bySubject ? "c" : "b" });
    const { merges } = await g.entities.merge(bySubject ? "person:ann" : "topic:tea", joined);
    await g.sources.erase("b");
    if (bySubject) await expect(g.entities.unmerge(merges[0]!.id)).rejects.toThrow(/does not exist/);
    expect((await g.preferences.list()).items.map((p) => [p.strength, p.properties])).toEqual([[null, {}]]);
  });

  it("gives back an entity through two merges", async () => {
    const g = open();
    await g.entities.create("Store", "Tool");
    for (const [source_id, about_entity] of Object.entries({ a: "tool:kv", b: "tool:pg", c: "tool:db" })) {
      await g.insert.facts(stating({ about_entity }), { source_id });
    }
    await g.entities.merge("tool:pg", "tool:kv");
    await g.entities.merge("tool:store", "tool:pg");
    for (const source of ["c", "b"]) {
      await g.sources.erase(source);
      expect((await g.preferences.list()).items.map((p) => p.about_entity)).toEqual(["tool:store"]);
    }
  });

  it.each([
    [false, null],
    [true, "tool:pg"],
  ])("takes a deleted entity off the history, retired %s", async (retired, expected) => {
    const g = open();
    await g.insert.facts(stating({ about_entity: "tool:pg" }), { source_id: "a" });
    await g.insert.facts(stating({ about_entity: "tool:kv" }), { source_id: "b" });
    if (retired) await g.preferences.create("person:ann", "db", "tool:redis", { stance: "disinterest" });
    await g.entities.delete("tool:kv");
    await g.sources.erase("b");
    const versions = await g.preferences.versions(preferenceId("person:ann", "preference", "db", "tool:redis"));
    const named = versions.map((v) => v.about_entity);
    expect(named).not.toContain("tool:kv");
    expect(named[0]).toBe(expected);
  });

  it.each([
    ["tool:kv", null, null],
    ["undo tool:kv", null, null],
    ["undo tool:kv", "tool:store", "tool:store"],
    ["tool:pg", "tool:pg", "tool:store"],
    ["rename Tool", "tool:pg", "system:pg"],
    ["rename Org", "org:pg", "system:pg"],
  ])("gives back the entity named through %s, from %s", async (move, named, expected) => {
    for (const retired of [false, true]) {
      const g = open();
      for (const name of ["Store", "Pg"]) await g.entities.create(name, "Tool");
      await g.insert.facts(stating({ about_entity: named }), { source_id: "a" });
      await g.insert.facts(stating({ about_entity: "tool:kv" }), { source_id: "b" });
      if (retired) await g.preferences.create("person:ann", "db", "tool:redis", { stance: "disinterest" });
      const [, type] = move.split("rename ");
      if (type) await g.maintenance.renameType(type, "System", { dry_run: false });
      else {
        const [merge] = (await g.entities.merge("tool:store", move.replace("undo ", ""))).merges;
        if (move.startsWith("undo ")) await g.entities.unmerge(merge!.id);
      }
      await g.sources.erase("b");
      const value = type === "Tool" ? "system:redis" : "tool:redis";
      const versions = await g.preferences.versions(preferenceId("person:ann", "preference", "db", value));
      const history = versions.map((v) => v.about_entity);
      expect(history[0], `retired ${retired}`).toBe(expected);
      expect(history, `retired ${retired}`).not.toContain(type === "Tool" ? "system:kv" : "tool:kv");
    }
  });
});
