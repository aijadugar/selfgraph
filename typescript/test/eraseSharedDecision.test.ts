import { expect, it } from "vitest";
import { relationId, type SelfGraph } from "../src/index.js";
import { forEachStore, freshGraphs } from "./helpers.js";

/** Run one step: who writes, then the decision's summary (its rationale too) and outcome_entity, each - for none. */
async function write(g: SelfGraph, step: string): Promise<void> {
  const [who, summary, outcome_entity] = step.split(" ").map((part) => (part === "-" ? null : part));
  if (who === "edit") {
    const clear = outcome_entity ? [] : (["outcome_entity"] as const);
    const id = (await g.decisions.list()).items[0]!.id;
    await g.decisions.update(id, { summary, rationale: summary, outcome_entity, clear: [...clear] });
    return;
  }
  const named = ["person:ann", "tool:redis", ...(outcome_entity ? [outcome_entity] : [])].map((id) => id.split(":"));
  const decision = { title: "Pick db", actor_entity: "person:ann", summary, rationale: summary, outcome_entity };
  const entities = named.map(([type, name]) => ({ type: type!, name: name! }));
  await g.insert.facts({ entities, decisions: [decision] }, who === "hand" ? {} : { source_id: who! });
}

await forEachStore("erase of a shared decision (#1976)", (store) => {
  const open = freshGraphs(store, "shareddec");

  it.each<[string, string, Array<string | null>]>([
    ["a - -, b SECRET tool:kv", "", [null, null]],
    ["b SECRET tool:kv, a - -", "", [null, null]],
    ["a why tool:pg, b SECRET tool:kv", "", ["why", "tool:pg"]],
    ["b SECRET tool:kv, a why tool:pg", "", ["why", "tool:pg"]],
    ["hand why tool:pg, b SECRET tool:kv", "", ["why", "tool:pg"]],
    ["b SECRET tool:kv, hand why tool:pg", "", ["why", "tool:pg"]],
    ["a SECRET tool:kv, b SECRET tool:kv", "", ["SECRET", "tool:kv"]],
    ["a why tool:pg, b SECRET-0 -, b SECRET tool:kv", "", ["why", "tool:pg"]],
    ["hand h1 tool:pg, a a1 -, edit h2 -, b SECRET tool:kv", "", ["h2", null]],
    ["a why tool:pg, edit mine tool:pg, b SECRET tool:kv", "", ["mine", "tool:pg"]],
    ["a - -, b one -, b SECRET -, edit one -", "", ["one", null]],
    ["a one -, c two -, a one -, b SECRET -", "", ["one", null]],
    ["a one -, edit two -, a three -, b two -", "", ["three", null]],
    ["a - -, b SECRET tool:kv", "tool:kv", [null, null]],
    ["a - -, b SECRET tool:kv", "undo tool:kv", [null, null]],
    ["a - tool:store, b SECRET tool:kv", "undo tool:kv", [null, "tool:store"]],
    ["a - tool:pg, b SECRET tool:kv", "tool:pg", [null, "tool:store"]],
    ["a - tool:pg, b SECRET tool:kv", "rename Tool", [null, "system:pg"]],
    ["a - org:pg, b SECRET tool:kv", "rename Org", [null, "system:pg"]],
  ])("%s, then %s", async (steps, move, expected) => {
    const g = open();
    if (move) await g.entities.create("Store", "Tool");
    for (const step of steps.split(", ")) await write(g, step);
    const [, type] = move.split("rename ");
    if (type) await g.maintenance.renameType(type, "System", { dry_run: false });
    else if (move) {
      const [merge] = (await g.entities.merge("tool:store", move.replace("undo ", ""))).merges;
      if (move.startsWith("undo ")) await g.entities.unmerge(merge!.id);
    }
    const plan = await g.sources.erase("b", { dry_run: true });
    const done = await g.sources.erase("b");
    const [d] = (await g.decisions.list()).items;
    expect([d!.summary, d!.outcome_entity]).toEqual(expected);
    expect(d!.rationale).toBe(d!.summary);
    expect(plan.erased).toEqual(done.erased);
    const left = (await g.entities.list()).items.map((e) => e.id);
    expect(left.includes("tool:kv")).toBe(expected.includes("tool:kv"));
    const { context } = await g.retrieve("why did Ann pick db");
    expect(context.includes("SECRET")).toBe(expected.includes("SECRET"));
  });

  it("takes an outcome it gave back, and one only a deleted decision names", async () => {
    const g = open();
    await g.entities.create("Store", "Tool");
    for (const step of ["a - -", "b - tool:kv", "c - tool:pg"]) await write(g, step);
    await g.entities.merge("tool:store", "tool:kv");
    const outcomes: Array<string | null> = [];
    for (const source of ["c", "b"]) {
      await g.sources.erase(source);
      outcomes.push((await g.decisions.list()).items[0]!.outcome_entity);
    }
    expect(outcomes).toEqual(["tool:store", null]);

    const other = open();
    const entities = [
      { type: "Person", name: "Ann" },
      { type: "Company", name: "Acme" },
    ];
    const relations = [{ from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:acme" }];
    const steps = [relationId("person:ann", "WORKS_AT", "company:acme")];
    const decisions = [{ title: "Pick db", steps, outcome_entity: "tool:kv" }];
    const named = [...entities, { type: "Tool", name: "Kv" }];
    await other.insert.facts({ entities: named, relations, decisions }, { source_id: "b" });
    await other.insert.facts({ entities, decisions }, { source_id: "a" });
    const plan = await other.sources.erase("b", { dry_run: true });
    expect(plan.erased).toContain("tool:kv");
    expect((await other.sources.erase("b")).erased).toEqual(plan.erased);
    expect(await other.entities.get("tool:kv")).toBeNull();
  });

  it("keeps a decision consistent with what stands", async () => {
    const g = open();
    await write(g, "a - tool:pg");
    const entities = [
      { type: "Person", name: "Ann" },
      { type: "Tool", name: "Pg" },
      { type: "Tool", name: "Kv" },
    ];
    const chosen = { outcome_entity: "tool:kv", alternative_entities: ["tool:pg"] };
    const decisions = [{ title: "Pick db", actor_entity: "person:ann", ...chosen }];
    await g.insert.facts({ entities, decisions }, { source_id: "b" });
    await g.sources.erase("b");
    const [d] = (await g.decisions.list()).items;
    expect([d!.outcome_entity, d!.alternative_entities]).toEqual(["tool:pg", []]);

    const other = open();
    await other.entities.create("Ann", "Person");
    await other.decisions.create("Pick db", { actor_entity: "person:ann", summary: "X", rationale: "X" });
    for (const step of ["a Y -", "b X -"]) await write(other, step);
    await other.sources.erase("b");
    expect((await other.decisions.list()).items.map((d) => [d.summary, d.rationale])).toEqual([["X", "X"]]);
  });

  it("takes the last value of a decision an insert repeats", async () => {
    const g = open();
    await write(g, "a - -");
    const pick = { title: "Pick db", actor_entity: "person:ann" };
    const decisions = ["first", "SECRET"].map((summary) => ({ ...pick, summary }));
    await g.insert.facts({ entities: [{ type: "Person", name: "Ann" }], decisions }, { source_id: "b" });
    await g.sources.erase("b");
    expect((await g.decisions.list()).items.map((d) => d.summary)).toEqual([null]);
  });

  it.each<[string, Array<string | null>, Array<string | null>]>([
    ["hand - -, merge, b SECRET tool:kv", [null, null], [null, null]],
    ["hand why tool:pg, merge, b SECRET tool:kv", ["why", "tool:pg"], ["why", "tool:pg"]],
    ["a - -, merge, b SECRET tool:kv", ["SECRET", "tool:kv"], [null, null]],
    ["a why tool:pg, merge, b SECRET tool:kv", ["SECRET", "tool:kv"], ["why", "tool:pg"]],
    ["a why tool:kv, merge, b SECRET tool:kv", ["SECRET", "tool:kv"], ["why", "tool:kv"]],
    ["a - -, merge, b SECRET tool:kv, edit mine tool:pg", ["mine", "tool:kv"], ["mine", "tool:pg"]],
  ])("takes what an unmerge gave back: %s", async (steps, unmerged, erased) => {
    const g = open();
    for (const name of ["Pg", "Kv"]) await g.entities.create(name, "Tool");
    let merge = "";
    for (const step of steps.split(", ")) {
      if (step === "merge") merge = (await g.entities.merge("tool:pg", "tool:kv")).merges[0]!.id;
      else await write(g, step);
    }
    const stored = async () => (await g.decisions.list()).items.map((d) => [d.summary, d.rationale, d.outcome_entity]);
    await g.entities.unmerge(merge);
    expect(await stored()).toEqual([[unmerged[0], ...unmerged]]);
    await g.sources.erase("b");
    expect(await stored()).toEqual([[erased[0], ...erased]]);
  });

  it("lets an unmerge give back a folded alternative and the other person's decision", async () => {
    const g = open();
    const entities = [
      { type: "Person", name: "Ann" },
      { type: "Tool", name: "Pg" },
      { type: "Tool", name: "Kv" },
    ];
    const chosen = { outcome_entity: "tool:pg", alternative_entities: ["tool:kv"] };
    const decisions = [{ title: "Pick db", actor_entity: "person:ann", ...chosen }];
    await g.insert.facts({ entities, decisions }, { source_id: "a" });
    const { merges } = await g.entities.merge("tool:pg", "tool:kv");
    await write(g, "b SECRET -");
    await g.sources.erase("b");
    await g.entities.unmerge(merges[0]!.id);
    const [d] = (await g.decisions.list()).items;
    expect([d!.summary, d!.outcome_entity, d!.alternative_entities]).toEqual([null, "tool:pg", ["tool:kv"]]);

    const other = open();
    await other.entities.create("Ann", "Person");
    await other.decisions.create("Pick", { actor_entity: "person:ann", rationale: "hand" });
    const anne = { type: "Person", name: "Anne", aliases: ["Ann"] };
    const pick = { title: "Pick", actor_entity: "person:anne", rationale: "hers" };
    const stated = await other.insert.facts({ entities: [anne], decisions: [pick] }, { source_id: "a" });
    await other.entities.unmerge(stated.merges[0]!.id);
    const kept = (await other.decisions.list()).items.map((d) => `${d.actor_entity} ${d.rationale}`).sort();
    expect(kept).toEqual(["person:ann hand", "person:anne hers"]);
  });

  it("drops the merge that keeps a summary of a decision", async () => {
    const g = open();
    for (const name of ["Ann", "Anne"]) await g.entities.create(name, "Person");
    const stated = [["a", "anne", null] as const, ["b", "anne", "SECRET"] as const, ["c", "ann", null] as const];
    for (const [source_id, actor, summary] of stated) {
      const pick = { title: "Pick db", actor_entity: `person:${actor}`, summary };
      await g.insert.facts({ decisions: [pick] }, { source_id });
    }
    const { merges } = await g.entities.merge("person:ann", "person:anne");
    await g.sources.erase("b");
    await expect(g.entities.unmerge(merges[0]!.id)).rejects.toThrow(/does not exist/);
    expect((await g.decisions.list()).items.map((d) => [d.actor_entity, d.summary])).toEqual([["person:ann", null]]);
  });

  it("drops a hand edit with the decision whose sources are erased", async () => {
    const g = open();
    for (const step of ["b X -", "edit V1 -"]) await write(g, step);
    await g.sources.erase("b");
    expect((await g.decisions.list()).items).toEqual([]);
    for (const step of ["c - -", "d D -"]) await write(g, step);
    await g.sources.erase("d");
    const [d] = (await g.decisions.list()).items;
    expect([d!.summary, d!.rationale]).toEqual([null, null]);
  });
});
