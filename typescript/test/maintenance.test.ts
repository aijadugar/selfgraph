import { describe, expect, it, vi } from "vitest";

import { type SelfGraph, ValidationError } from "../src/index.js";
import { relevanceScore } from "../src/maintenance.js";
import { NO_DELETES } from "../src/ops.js";
import { summary, toJsonable } from "../src/output.js";
import {
  ANN_AT_ACME,
  captureLog,
  captureWarnings,
  countStoreWrites,
  forEachStore,
  freshGraphs,
  SINGLE_EMPLOYER,
  type StoreSpec,
  worksAt,
} from "./helpers.js";

const planner = vi.hoisted(() => ({ missesSteps: false }));

vi.mock("../src/maintenance.js", async (original) => {
  const actual = await original<typeof import("../src/maintenance.js")>();
  return {
    ...actual,
    steppedRelations: (...args: Parameters<typeof actual.steppedRelations>) =>
      planner.missesSteps ? Promise.resolve(new Set<string>()) : actual.steppedRelations(...args),
  };
});

const T0 = new Date("2026-01-01T00:00:00Z");
const days = (n: number, from = T0) => new Date(from.getTime() + n * 86_400_000);
const later = (n: number) => days(n, new Date());

describe("relevance formula", () => {
  it("decays by half-life and rises with frequency", () => {
    expect(relevanceScore([T0], days(10), 7, 2)).toBe(0.309582);
  });

  it("never reaches 1.0", () => {
    expect(relevanceScore([T0], T0, 30, 999_998)).toBe(0.999999);
    expect(relevanceScore([T0], T0, 0.25, 999_999_999)).toBe(0.999999);
  });
});

async function cascading(g: SelfGraph): Promise<void> {
  await g.entities.create("Keep", "Person", { id: "person:keep" });
  for (const name of ["x", "y"]) await g.entities.create(name, "Temp", { id: `temp:${name}` });
  await g.relations.create("person:keep", "USES", "temp:x", { evidence: [{ source_id: "s", quote: "q" }] });
  const link = await g.relations.create("temp:x", "LINKS", "temp:y");
  await g.relations.update(link.id, { set_properties: { v: 2 } });
  await g.preferences.create("person:keep", "tool", "person:keep", { about_entity: "temp:x" });
  await g.preferences.create("temp:y", "tool", "person:keep");
  await g.decisions.create("Keep", {
    steps: [],
    id: "decision:keep",
    alternative_entities: ["temp:x", "temp:y", "person:keep"],
  });
  await g.decisions.create("Gone", { steps: [link.id], id: "decision:gone" });
}

async function cascadeState(g: SelfGraph): Promise<unknown[]> {
  const pref = (await g.preferences.list("person:keep")).items[0]!;
  return [
    (await g.entities.list()).items.map((e) => e.id),
    (await g.relations.list()).items.map((r) => [r.from_entity, r.type, r.to_entity]),
    (await g.decisions.list()).items.map((d) => d.id),
    (await g.decisions.get("decision:keep"))!.alternative_entities,
    [pref.about_entity, pref.revision],
  ];
}

async function prunable(g: SelfGraph) {
  await g.entities.create("Keep", "Person", { id: "person:keep" });
  await g.entities.create("Scratch", "Temp", { id: "temp:x" });
  await g.entities.create("Scratch2", "Temp", { id: "temp:y" });
  const rel = await g.relations.create("person:keep", "USES", "temp:x");
  const other = await g.relations.create("person:keep", "USES", "temp:y");
  await g.preferences.create("temp:x", "tool", "person:keep");
  const dec = await g.decisions.create("Pick", { steps: [rel.id], id: "decision:pick", actor_entity: "person:keep" });
  return { rel, other, dec };
}

const sorted = (ids: string[]) => [...ids].sort();

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "mt");

  it("scores in place, idempotently, and keeps relevance across updates", async () => {
    const g = open();
    await g.entities.create("A", "T", { id: "t:a", properties: { k: 1 } });
    await g.entities.create("B", "T", { id: "t:b" });
    await g.entities.create("C", "T", { id: "t:c" });
    const rel = await g.relations.create("t:a", "KNOWS", "t:b", { evidence: [{ source_id: "s1" }] });
    await g.relations.create("t:a", "LIKES", "t:c");
    const at = later(0);

    const dry = await g.maintenance.decay({ now: at, dry_run: true });
    expect([dry.updated_entities, dry.updated_relations]).toEqual([0, 0]);
    expect((await g.entities.get("t:a"))!.relevance).toBeNull();

    const before = (await g.entities.get("t:a"))!;
    const result = await g.maintenance.decay({ now: at, dry_run: false });
    expect(result.entities).toEqual(dry.entities);
    expect([result.updated_entities, result.updated_relations]).toEqual([3, 2]);
    const expected = relevanceScore([before.created_at, before.updated_at], at, 30, 2);
    expect(result.entities["t:a"]).toBe(expected);

    const a = (await g.entities.get("t:a"))!;
    expect(a.relevance).toBe(expected);
    expect(a.relevance_at!.getTime()).toBe(at.getTime());
    expect(a.updated_at.getTime()).toBe(before.updated_at.getTime());
    expect(a.properties).toEqual({ k: 1 });
    const stored = (await g.relations.get(rel.id))!;
    expect(stored.revision).toBe(1);
    expect(stored.relevance).toBe(relevanceScore([rel.created_at], at, 30, 1));
    expect(await g.relations.versions(rel.id)).toHaveLength(1);

    const again = await g.maintenance.decay({ now: at, dry_run: false });
    expect([again.updated_entities, again.updated_relations]).toEqual([0, 0]);

    await g.entities.update("t:a", { properties: { k: 2 } });
    expect((await g.entities.get("t:a"))!.relevance).toBe(expected);
    for (const bad of [0, -1, Number.POSITIVE_INFINITY, true, "30"]) {
      await expect(g.maintenance.decay({ half_life_days: bad as number })).rejects.toThrow(ValidationError);
    }
  });

  it("counts a self-relation once toward an entity's degree", async () => {
    const g = open();
    await g.entities.create("A", "T", { id: "t:a" });
    await g.entities.create("B", "T", { id: "t:b" });
    await g.relations.create("t:a", "KNOWS", "t:a");
    await g.relations.create("t:a", "KNOWS", "t:b");
    const at = later(0);
    const a = (await g.entities.get("t:a"))!;
    const result = await g.maintenance.decay({ now: at });
    expect(result.entities["t:a"]).toBe(relevanceScore([a.created_at, a.updated_at], at, 30, 2));
  });

  it("breaks seed ties on relevance only after decay", async () => {
    const g = open();
    await g.entities.create("Acme Red", "Org", { id: "org:a" });
    await g.entities.create("Acme Tan", "Org", { id: "org:z" });
    for (const name of ["x", "y", "w"]) {
      await g.entities.create(name.toUpperCase(), "Thing", { id: `thing:${name}` });
      await g.relations.create("org:z", "OWNS", `thing:${name}`);
    }
    const plain = await g.retrieve("acme", { k: 2, depth: 0 });
    expect(plain.seeds.map((s) => s.id)).toEqual(["org:a", "org:z"]);
    expect(plain.seeds[0]!.score).toBe(plain.seeds[1]!.score);
    await g.maintenance.decay({ now: later(0), dry_run: false });
    const decayed = await g.retrieve("acme", { k: 2, depth: 0 });
    expect(decayed.seeds.map((s) => s.id)).toEqual(["org:z", "org:a"]);
  });

  it("prunes by relevance and never matches unscored items", async () => {
    const g = open();
    const { other } = await prunable(g);
    expect((await g.maintenance.prune({ min_relevance: 1 })).entity_ids).toEqual([]);
    await g.maintenance.decay({ now: later(0), half_life_days: 1e-9, dry_run: false });
    await g.entities.create("Fresh", "Person", { id: "person:fresh" });
    const plan = await g.maintenance.prune({ min_relevance: 0.01, relation_types: ["USES"] });
    expect(plan.entity_ids).toEqual([]);
    expect(plan.relation_ids).toEqual([other.id]);
    const { result: done } = await captureWarnings(() => g.maintenance.prune({ min_relevance: 0.01, dry_run: false }));
    expect(done.entity_ids).not.toContain("person:fresh");
    expect(await g.entities.get("person:fresh")).not.toBeNull();
    expect(await g.entities.get("person:keep")).toBeNull();
  });

  it("matches relation type aliases when pruning", async () => {
    const g = open({
      schema: {
        entities: [{ name: "Person" }, { name: "Company" }],
        relations: [{ type: "WORKS_AT", aliases: ["employed_by"] }],
      },
    });
    const person = await g.entities.create("Alice", "Person");
    const company = await g.entities.create("Acme", "Company");
    const relation = await g.relations.create(person.id, "employed_by", company.id);
    await g.maintenance.decay({ now: later(0), half_life_days: 1e-9, dry_run: false });

    const byAlias = await g.maintenance.prune({ min_relevance: 1, relation_types: ["employed_by"] });
    const byCanonical = await g.maintenance.prune({ min_relevance: 1, relation_types: ["WORKS_AT"] });
    expect(byAlias.relation_ids).toEqual([relation.id]);
    expect(byCanonical.relation_ids).toEqual([relation.id]);
  });

  it("dedupes duplicate relations into the lowest id, unioning properties and reporting losses", async () => {
    const g = open();
    await g.entities.create("A", "T", { id: "t:a" });
    await g.entities.create("B", "T", { id: "t:b" });
    await g.relations.create("t:a", "knows", "t:b", {
      id: "relation:x1",
      properties: { w: 1, only1: true },
      evidence: [{ source_id: "s1", quote: "one" }],
    });
    await g.relations.create("t:a", "KNOWS", "t:b", {
      id: "relation:x2",
      properties: { w: 2, only2: "y" },
      event_time: "2021-01-01T00:00:00Z",
      evidence: [
        { source_id: "s2", quote: "two" },
        { source_id: "s1", quote: "one" },
      ],
    });
    await g.relations.update("relation:x2", { set_properties: { v: 2 } });
    await g.relations.create("t:a", "KNOWS", "t:b", {
      id: "relation:x3",
      properties: { only2: "q" },
      event_time: "2020-01-01T00:00:00Z",
    });
    await g.relations.create("t:b", "KNOWS", "t:a", { id: "relation:x4" });
    const dec = await g.decisions.create("D", { steps: ["relation:x2", "relation:x4"], id: "decision:d" });

    const plan = await g.maintenance.dedupeRelations();
    expect(plan.dry_run).toBe(true);
    expect(plan.groups.map((p) => [p.survivor, p.duplicates, p.type, p.conflicts, p.versions_lost])).toEqual([
      [
        "relation:x1",
        ["relation:x2", "relation:x3"],
        "KNOWS",
        { "relation:x2": ["w"], "relation:x3": ["only2"] },
        { "relation:x2": 2, "relation:x3": 1 },
      ],
    ]);
    expect(plan.note).toContain("lowest relation id");
    expect(plan.note).toContain("versions_lost");
    expect(await g.relations.get("relation:x2")).not.toBeNull();

    const { result: done, logged } = await captureLog(() => g.maintenance.dedupeRelations({ dry_run: false }));
    expect(logged).toEqual([expect.stringMatching(/^info: deduplicated 1 relation groups/)]);
    expect(done.groups[0]!.conflicts).toEqual(plan.groups[0]!.conflicts);
    expect([done.deleted?.deleted_relation_versions, done.deleted?.deleted_decisions]).toEqual([3, 0]);
    expect(await g.relations.get("relation:x2")).toBeNull();
    const survivor = (await g.relations.get("relation:x1"))!;
    expect(survivor.properties).toEqual({ w: 1, only1: true, only2: "y", v: 2 });
    expect([survivor.source_count, survivor.event_time]).toEqual([2, new Date("2020-01-01T00:00:00Z")]);
    const evidence = (await g.relations.evidence("relation:x1")).items.map((e) => [e.source_id, e.quote]);
    expect(evidence.sort()).toEqual([
      ["s1", "one"],
      ["s2", "two"],
    ]);
    expect((await g.decisions.get(dec.id))!.steps.map((s) => s.relation_id)).toEqual(["relation:x1", "relation:x4"]);
    const after = await g.maintenance.dedupeRelations();
    expect([after.groups, after.note]).toEqual([[], null]);
  });

  it("keeps a duplicate's constructor property on dedupe instead of reporting a conflict", async () => {
    const g = open();
    await g.entities.create("A", "T", { id: "t:a" });
    await g.entities.create("B", "T", { id: "t:b" });
    await g.relations.create("t:a", "BUILT_BY", "t:b", { id: "relation:c1", properties: { year: 2024 } });
    await g.relations.create("t:a", "BUILT_BY", "t:b", { id: "relation:c2", properties: { constructor: "Ferrari" } });
    const done = await g.maintenance.dedupeRelations({ dry_run: false });
    expect(done.groups.map((p) => [p.survivor, p.conflicts])).toEqual([["relation:c1", {}]]);
    expect((await g.relations.get("relation:c1"))!.properties).toEqual({ year: 2024, constructor: "Ferrari" });
  });

  it("requires a prune criterion, notes an unscored prune, and rejects prune and decay times in the future", async () => {
    const g = open();
    for (const options of [{}, { types: ["Temp"] }, { dry_run: false }, { older_than: later(0.0005), dry_run: "no" }]) {
      await expect(g.maintenance.prune(options as never)).rejects.toThrow(ValidationError);
    }
    await g.entities.create("A", "T", { id: "t:a" });
    const plan = await g.maintenance.prune({ min_relevance: 0.5 });
    expect(plan.entity_ids).toEqual([]);
    expect(plan.note).toBe("no items have a relevance score yet; run maintenance.decay({ dry_run: false }) first");
    expect((await g.maintenance.prune({ older_than: later(0.0005) })).note).toBeNull();
    expect((await g.maintenance.decay({ now: later(0.0005) })).dry_run).toBe(true);
    await expect(g.maintenance.decay({ now: later(1) })).rejects.toThrow(
      /^now \d{4}-\d\d-\d\dT[\d:.]+Z is in the future/,
    );
    await expect(g.maintenance.prune({ older_than: later(1) })).rejects.toThrow(/older_than .* is in the future/);
    await g.maintenance.decay({ dry_run: false });
    expect((await g.maintenance.prune({ min_relevance: 0.5 })).note).toBeNull();
  });

  it("plans a prune, then applies it in batches with the same cascades as deleting one by one", async () => {
    const one = open();
    await cascading(one);
    await one.preferences.create("person:keep", "pick", "temp:y", { about_entity: "temp:x" });
    const counts = { ...NO_DELETES };
    for (const eid of ["temp:x", "temp:y"]) {
      const removed = await one.entities.delete(eid);
      expect(removed.warnings).toEqual([]);
      for (const key of Object.keys(counts) as Array<keyof typeof counts>) {
        if (key !== "warnings") counts[key] += removed[key];
      }
    }
    const batched = open();
    await cascading(batched);
    await batched.preferences.create("person:keep", "pick", "temp:y", { about_entity: "temp:x" });
    const cutoff = later(0.0005);
    const plan = await batched.maintenance.prune({ older_than: cutoff, types: ["Temp"] });
    expect([plan.dry_run, plan.entity_ids, plan.deleted]).toEqual([true, ["temp:x", "temp:y"], undefined]);
    expect(plan.relation_ids).toHaveLength(2);
    expect(await batched.entities.get("temp:x")).not.toBeNull();
    expect((await batched.maintenance.prune({ older_than: T0, types: ["Temp"] })).entity_ids).toEqual([]);
    const { result: done, logged } = await captureLog(() =>
      batched.maintenance.prune({ older_than: cutoff, types: ["Temp"], dry_run: false }),
    );
    expect(logged).toEqual([expect.stringMatching(/^info: pruned 2 entities and 2 relations/)]);
    expect(done.deleted).toEqual(counts);
    expect(counts).toEqual({
      warnings: [],
      deleted_entities: 2,
      deleted_relation_versions: 3,
      deleted_decisions: 1,
      deleted_preference_versions: 2,
      restored_relations: 0,
    });
    const state = await cascadeState(one);
    expect(await cascadeState(batched)).toEqual(state);
    expect(state).toEqual([["person:keep"], [], ["decision:keep"], ["person:keep"], [null, 2]]);
  });

  it("names each item in decay and prune plans and prints them as short text", async () => {
    const g = open({ contradiction: "supersede", schema: SINGLE_EMPLOYER });
    await g.insert.facts({ entities: ANN_AT_ACME.entities });
    const [acme, globex] = [
      await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: "2000-01-01" }),
      await g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: "2001-01-01" }),
    ];
    const decay = await g.maintenance.decay();
    expect(decay.entity_details["person:ann"]).toEqual({ type: "Person", name: "Ann" });
    const ends = { from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:globex" };
    expect(decay.relation_details).toEqual({ [globex!.id]: ends });
    let lines = summary(toJsonable(decay))!.split("\n");
    expect(lines[0]!.endsWith("half life 30 days: 3 entities, 1 relation scored")).toBe(true);
    expect(lines.at(-1)!.endsWith(`  ${globex!.id}  person:ann -[WORKS_AT]-> company:globex`)).toBe(true);
    const retired = await g.maintenance.prune({ retired_before: new Date() });
    expect(retired.relation_details[acme!.id]!.matched).toEqual(["retired_before"]);
    const plan = await g.maintenance.prune({ older_than: new Date() });
    expect(Object.fromEntries(Object.entries(plan.entity_details).map(([k, v]) => [k, v.matched]))).toEqual(
      Object.fromEntries(plan.entity_ids.map((id) => [id, ["older_than"]])),
    );
    expect(plan.entity_details["company:acme"]!.name).toBe("Acme");
    expect(plan.relation_details[globex!.id]).toEqual({ ...ends, matched: ["endpoint"] });
    lines = summary(toJsonable(plan))!.split("\n");
    expect(lines[0]).toBe("prune would remove 3 entities, 2 relations");
    expect(lines).toContain("- company:acme  Acme  (Company)  [older_than]");
    expect(lines).toContain(`- ${globex!.id}  person:ann -[WORKS_AT]-> company:globex  [endpoint]`);
  });

  it("skips relations a contradiction invalidated", async () => {
    const g = open({ contradiction: "supersede", schema: SINGLE_EMPLOYER });
    await g.insert.facts({ entities: ANN_AT_ACME.entities });
    const ids: string[] = [];
    for (const [company, year] of [
      ["acme", 2020],
      ["globex", 2021],
    ] as const) {
      const res = await g.insert.facts({ relations: [worksAt("person:ann", `company:${company}`, year)] });
      ids.push(res.relations[0]!.id);
    }
    const [acme, globex] = ids;
    const decay = await g.maintenance.decay({ now: later(0), dry_run: false });
    expect(Object.keys(decay.relations)).toEqual([globex]);
    expect(decay.updated_relations).toBe(1);
    expect((await g.maintenance.dedupeRelations()).groups).toEqual([]);
    const plan = await g.maintenance.prune({ older_than: later(0.0005), relation_types: ["WORKS_AT"] });
    expect(plan.relation_ids).toEqual([globex]);
    await g.maintenance.prune({ older_than: later(0.0005), relation_types: ["WORKS_AT"], dry_run: false });
    expect((await g.relations.list({ include_invalidated: true })).items.map((r) => r.id)).toEqual([acme]);
  });

  it("keeps current facts when a history prune is cut off at any write, and a retry finishes it", async () => {
    const build = async () => {
      const g = open({ contradiction: "supersede", schema: SINGLE_EMPLOYER });
      await g.insert.facts({ entities: ANN_AT_ACME.entities });
      const ids: string[] = [];
      for (const [company, year] of [
        ["acme", 2020],
        ["globex", 2021],
      ] as const) {
        const res = await g.insert.facts({ relations: [worksAt("person:ann", `company:${company}`, year)] });
        ids.push(res.relations[0]!.id);
      }
      for (const name of ["Bo", "Cy"]) {
        await g.entities.create(name, "Person");
        ids.push((await g.relations.create("person:ann", "KNOWS", `person:${name.toLowerCase()}`)).id);
      }
      for (const rid of ids.slice(1)) for (const v of [1, 2]) await g.relations.update(rid, { set_properties: { v } });
      return g;
    };
    const history = async (g: SelfGraph) =>
      (await g.exportSnapshot({ allow_inconsistent: true }))
        .flatMap((r) => (r.kind === "edge" && ["KNOWS", "WORKS_AT"].includes(r.type) ? [r.props] : []))
        .map((props) => {
          const p = props as { id: string; revision: number; is_current: boolean };
          return [p.id, p.revision, p.is_current] as const;
        })
        .sort((a, b) => (a[0] === b[0] ? a[1] - b[1] : a[0] < b[0] ? -1 : 1));
    const clean = await build();
    const current = (await history(clean)).filter((e) => e[2]);
    const writes = await countStoreWrites(clean, null, async () => {
      await clean.maintenance.prune({ retired_before: later(0.0005), dry_run: false });
    });
    const whole = await history(clean);
    expect(whole).toEqual(current);
    for (let cut = 0; cut < writes.length; cut++) {
      const g = await build();
      await countStoreWrites(g, cut, async () => {
        await expect(g.maintenance.prune({ retired_before: later(0.0005), dry_run: false })).rejects.toThrow(
          "connection lost",
        );
      });
      expect(
        (await history(g)).filter((e) => e[2]),
        `cut at write ${cut}: ${writes[cut]}`,
      ).toEqual(current);
      await g.maintenance.prune({ retired_before: later(0.0005), dry_run: false });
      expect(await history(g), `cut at write ${cut}: ${writes[cut]}`).toEqual(whole);
    }
  });

  it("compacts history retired before a time and prunes orphaned entities", async () => {
    const g = open({ contradiction: "supersede", schema: SINGLE_EMPLOYER });
    await g.insert.facts({ entities: ANN_AT_ACME.entities });
    const ids: string[] = [];
    for (const [company, year] of [
      ["acme", 2020],
      ["globex", 2021],
    ] as const) {
      const res = await g.insert.facts({ relations: [worksAt("person:ann", `company:${company}`, year)] });
      ids.push(res.relations[0]!.id);
    }
    const [acme, globex] = ids as [string, string];
    for (const v of [1, 2]) await g.relations.update(globex, { set_properties: { v } });
    await g.entities.create("Lonely", "Person");
    await g.entities.create("Liked", "Company");
    await g.preferences.create("person:ann", "tool", "company:liked");
    const cutoff = later(0.0005);
    const plan = await g.maintenance.prune({ retired_before: cutoff });
    expect([plan.entity_ids, plan.relation_ids, plan.retired_versions]).toEqual([[], [acme], { [globex]: 2 }]);
    expect((await g.maintenance.prune({ retired_before: T0 })).retired_versions).toEqual({});
    expect((await g.maintenance.prune({ retired_before: cutoff, relation_types: ["KNOWS"] })).relation_ids).toEqual([]);
    const orphans = await g.maintenance.prune({ orphaned: true });
    expect([orphans.entity_ids, orphans.relation_ids]).toEqual([["company:acme", "person:lonely"], [acme]]);
    expect((await g.maintenance.prune({ orphaned: true, older_than: T0 })).entity_ids).toEqual([]);
    const done = await g.maintenance.prune({ retired_before: cutoff, dry_run: false });
    expect([done.relation_ids, done.retired_versions, done.deleted!.deleted_relation_versions]).toEqual([
      [acme],
      { [globex]: 2 },
      3,
    ]);
    expect((await g.relations.list({ include_invalidated: true })).items.map((r) => r.id)).toEqual([globex]);
    expect((await g.relations.versions(globex)).map((v) => [v.revision, v.properties])).toEqual([[3, { v: 2 }]]);
    const pruned = await g.maintenance.prune({ orphaned: true, dry_run: false });
    expect(pruned.entity_ids).toEqual(["company:acme", "person:lonely"]);
    expect(await g.entities.get("company:liked")).not.toBeNull();
    await expect(g.maintenance.prune({ types: ["Person"] })).rejects.toThrow(
      "prune needs min_relevance, older_than, orphaned, or retired_before",
    );
  });

  it("lists retired relations an orphaned endpoint takes with it", async () => {
    const g = open({ contradiction: "supersede", schema: SINGLE_EMPLOYER });
    await g.insert.facts({ entities: ANN_AT_ACME.entities });
    const acme = (await g.insert.facts({ relations: [worksAt("person:ann", "company:acme", 2020)] })).relations[0]!.id;
    await g.insert.facts({ relations: [worksAt("person:ann", "company:globex", 2021)] });
    const cutoff = later(0.0005);
    const plan = await g.maintenance.prune({ retired_before: cutoff, orphaned: true });
    const done = await g.maintenance.prune({ retired_before: cutoff, orphaned: true, dry_run: false });
    for (const result of [plan, done]) {
      expect([result.entity_ids, result.relation_ids, result.retired_versions]).toEqual([["company:acme"], [acme], {}]);
    }
    expect(done.deleted!.deleted_relation_versions).toBe(1);
  });

  it("keeps a retired relation a decision uses as a step in a history prune", async () => {
    const g = open({ contradiction: "supersede", schema: SINGLE_EMPLOYER });
    await g.insert.facts({ entities: ANN_AT_ACME.entities });
    const ids: string[] = [];
    for (const [company, year] of [
      ["acme", 2020],
      ["globex", 2021],
    ] as const) {
      const res = await g.insert.facts({ relations: [worksAt("person:ann", `company:${company}`, year)] });
      ids.push(res.relations[0]!.id);
    }
    const [acme, globex] = ids as [string, string];
    const dec = await g.decisions.create("Move to Globex", { steps: [acme, globex], actor_entity: "person:ann" });
    const cutoff = later(0.0005);
    const plan = await g.maintenance.prune({ retired_before: cutoff, orphaned: true });
    const done = await g.maintenance.prune({ retired_before: cutoff, orphaned: true, max_delete: 0, dry_run: false });
    for (const result of [plan, done]) {
      expect([result.entity_ids, result.relation_ids, result.retired_versions]).toEqual([[], [], {}]);
      expect(result.decision_steps).toEqual([acme]);
    }
    expect(done.deleted!.deleted_decisions).toBe(0);
    expect((await g.decisions.get(dec.id))!.steps.map((s) => s.relation_id)).toEqual([acme, globex]);
    expect((await g.relations.versions(acme)).map((v) => v.is_current)).toEqual([false]);
    await g.decisions.delete(dec.id);
    const after = await g.maintenance.prune({ retired_before: cutoff, orphaned: true, dry_run: false });
    expect([after.entity_ids, after.relation_ids, after.decision_steps]).toEqual([["company:acme"], [acme], []]);
  });

  it("keeps relations a decision uses as steps in a relation prune", async () => {
    const g = open({ schema: SINGLE_EMPLOYER });
    await g.insert.facts({ entities: ANN_AT_ACME.entities });
    await g.entities.create("Bo", "Person");
    const job = (await g.relations.create("person:ann", "WORKS_AT", "company:acme")).id;
    const knows = (await g.relations.create("person:ann", "KNOWS", "person:bo")).id;
    const lone = (await g.relations.create("person:bo", "KNOWS", "person:ann")).id;
    await g.decisions.create("Hire Ann", { steps: [job, knows], actor_entity: "person:bo" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await g.maintenance.decay({ now: later(0), half_life_days: 1e-9, dry_run: false });
    const narrowed = ["WORKS_AT", "KNOWS"];
    const scored = await g.maintenance.prune({ min_relevance: 0.5, relation_types: narrowed });
    expect([scored.relation_ids, scored.decision_steps]).toEqual([[lone], sorted([job, knows])]);
    const plan = await g.maintenance.prune({ older_than: later(0.0005), relation_types: narrowed });
    const done = await g.maintenance.prune({ older_than: later(0.0005), relation_types: narrowed, dry_run: false });
    for (const result of [plan, done]) {
      expect([result.entity_ids, result.relation_ids, result.decision_steps]).toEqual([
        [],
        [lone],
        sorted([job, knows]),
      ]);
    }
    expect(done.deleted!.deleted_decisions).toBe(0);
    expect(sorted((await g.relations.list()).items.map((r) => r.id))).toEqual(sorted([job, knows]));
  });

  const withStepsUnseenByThePlan = async <T>(prune: () => Promise<T>): Promise<T> => {
    planner.missesSteps = true;
    try {
      return await prune();
    } finally {
      planner.missesSteps = false;
    }
  };

  it("keeps a relation a decision took as a step since the scan in an applied prune", async () => {
    const g = open({ schema: SINGLE_EMPLOYER });
    await g.insert.facts({ entities: ANN_AT_ACME.entities });
    const job = (await g.relations.create("person:ann", "WORKS_AT", "company:acme")).id;
    await g.decisions.create("Hire Ann", { steps: [job], actor_entity: "person:ann" });
    const done = await withStepsUnseenByThePlan(() =>
      g.maintenance.prune({ older_than: later(0.0005), relation_types: ["WORKS_AT"], dry_run: false }),
    );
    expect([done.relation_ids, done.decision_steps, done.deleted!.deleted_decisions]).toEqual([[], [job], 0]);
    expect(await g.relations.get(job)).not.toBeNull();
  });

  it("keeps a retired relation a decision took as a step since the scan in an applied history prune", async () => {
    const g = open({ contradiction: "supersede", schema: SINGLE_EMPLOYER });
    await g.insert.facts({ entities: ANN_AT_ACME.entities });
    const ids: string[] = [];
    for (const [company, year] of [
      ["acme", 2020],
      ["globex", 2021],
    ] as const) {
      const res = await g.insert.facts({ relations: [worksAt("person:ann", `company:${company}`, year)] });
      ids.push(res.relations[0]!.id);
    }
    const [acme, globex] = ids as [string, string];
    await g.decisions.create("Move to Globex", { steps: [acme, globex], actor_entity: "person:ann" });
    const done = await withStepsUnseenByThePlan(() =>
      g.maintenance.prune({ retired_before: later(0.0005), orphaned: true, dry_run: false }),
    );
    expect([done.entity_ids, done.relation_ids, done.decision_steps]).toEqual([[], [], [acme]]);
    expect(done.deleted!.deleted_decisions).toBe(0);
    expect((await g.relations.versions(acme)).map((v) => v.is_current)).toEqual([false]);
  });

  it("keeps history an orphan prune finds retired after retired_before", async () => {
    const g = open({ contradiction: "supersede", schema: SINGLE_EMPLOYER });
    await g.insert.facts({ entities: ANN_AT_ACME.entities });
    const acme = (await g.insert.facts({ relations: [worksAt("person:ann", "company:acme", 2020)] })).relations[0]!.id;
    await g.insert.facts({ relations: [worksAt("person:ann", "company:globex", 2021)] });
    await g.entities.create("Lonely", "Person");
    const plan = await g.maintenance.prune({ orphaned: true, retired_before: later(-30) });
    const done = await g.maintenance.prune({ orphaned: true, retired_before: later(-30), dry_run: false });
    for (const result of [plan, done])
      expect([result.entity_ids, result.relation_ids]).toEqual([["person:lonely"], []]);
    expect((await g.relations.versions(acme)).map((v) => v.is_current)).toEqual([false]);
    const found = await g.retrieve("where does Ann work", { as_of: "2020-06-01" });
    expect(found.subgraph.relations.map((r) => r.to_entity)).toEqual(["company:acme"]);
  });

  it("repoints every step on dedupeRelations and never deletes a decision", async () => {
    const g = open();
    for (const n of ["a", "b", "c"]) await g.entities.create(n.toUpperCase(), "T", { id: `t:${n}` });
    for (const id of ["relation:x1", "relation:x2", "relation:x3"])
      await g.relations.create("t:a", "KNOWS", "t:b", { id });
    for (const id of ["relation:y1", "relation:y2"]) await g.relations.create("t:b", "KNOWS", "t:c", { id });
    await g.relations.update("relation:x3", { set_properties: { v: 2 } });
    await g.relations.update("relation:x3", { set_properties: { v: 3 } });
    const steps: Record<string, string[]> = {
      "decision:both": ["relation:x1", "relation:x2"],
      "decision:versions": ["relation:x3"],
      "decision:groups": ["relation:x3", "relation:y2", "relation:x2"],
    };
    for (const [id, rels] of Object.entries(steps)) await g.decisions.create(id, { steps: rels, id });
    const done = await g.maintenance.dedupeRelations({ dry_run: false });
    expect([done.deleted?.deleted_decisions, done.deleted?.deleted_relation_versions]).toEqual([0, 5]);
    const got: Record<string, string[]> = {};
    for (const id of Object.keys(steps)) got[id] = (await g.decisions.get(id))!.steps.map((s) => s.relation_id);
    expect(got).toEqual({
      "decision:both": ["relation:x1", "relation:x1"],
      "decision:versions": ["relation:x1"],
      "decision:groups": ["relation:x1", "relation:y1", "relation:x1"],
    });
    const h = open({ contradiction: "supersede", schema: SINGLE_EMPLOYER });
    await h.insert.facts({ entities: ANN_AT_ACME.entities });
    const old = await h.relations.create("person:ann", "WORKS_AT", "company:acme");
    await h.relations.create("person:ann", "WORKS_AT", "company:globex", { id: "relation:g1" });
    await h.relations.create("person:ann", "WORKS_AT", "company:globex", { id: "relation:g2", contradiction: "off" });
    await h.decisions.create("Move", { steps: [old.id, "relation:g2"], id: "decision:move" });
    const merged = await h.maintenance.dedupeRelations({ dry_run: false });
    expect(merged.groups.map((p) => [p.survivor, p.duplicates])).toEqual([["relation:g1", ["relation:g2"]]]);
    expect(merged.deleted?.deleted_decisions).toBe(0);
    expect((await h.decisions.get("decision:move"))!.steps.map((s) => s.relation_id)).toEqual([old.id, "relation:g1"]);
  });

  it("matches types against entities and relation_types against relations", async () => {
    const g = open();
    await g.entities.create("X", "Thing", { id: "thing:x" });
    await g.entities.create("Y", "Thing", { id: "thing:y" });
    await g.entities.create("Z", "Gadget", { id: "gadget:z" });
    const gadget = await g.relations.create("thing:x", "GADGET", "thing:y");
    const cutoff = later(0.0005);
    const byType = await g.maintenance.prune({ older_than: cutoff, types: ["Gadget"] });
    expect([byType.entity_ids, byType.relation_ids]).toEqual([["gadget:z"], []]);
    const byRel = await g.maintenance.prune({ older_than: cutoff, relation_types: ["gadget"] });
    expect([byRel.entity_ids, byRel.relation_ids]).toEqual([[], [gadget.id]]);
  });

  it("keeps the endpoints of a relation newer than older_than", async () => {
    const g = open();
    const pause = () => new Promise((resolve) => setTimeout(resolve, 10));
    for (const name of ["a", "b", "c"]) await g.entities.create(name, "T", { id: `t:${name}` });
    await pause();
    const cutoff = new Date();
    await pause();
    const fresh = (await g.relations.create("t:a", "KNOWS", "t:b")).id;
    const plan = await g.maintenance.prune({ older_than: cutoff });
    expect([plan.entity_ids, plan.relation_ids]).toEqual([["t:c"], []]);
    const done = await g.maintenance.prune({ older_than: cutoff, dry_run: false });
    expect([done.entity_ids, done.relation_ids]).toEqual([["t:c"], []]);
    expect(await g.relations.get(fresh)).not.toBeNull();
    expect(sorted((await g.entities.list()).items.map((e) => e.id))).toEqual(["t:a", "t:b"]);
  });

  const writeAfterTheScan = (g: SelfGraph, late: () => Promise<unknown>) => {
    const { graph } = g.maintenance as unknown as { graph: { write: (...args: unknown[]) => Promise<unknown> } };
    const spy = vi.spyOn(graph, "write").mockImplementationOnce(async (...args) => {
      spy.mockRestore();
      await late();
      return graph.write(...args);
    });
  };

  it("keeps entities referenced since the scan in an applied orphan prune", async () => {
    const g = open();
    for (const n of ["subject", "value", "about", "actor", "outcome", "option", "survivor", "absorbed", "lonely"])
      await g.entities.create(n, "T", { id: `t:${n}` });
    writeAfterTheScan(g, async () => {
      await g.preferences.create("t:subject", "tool", "t:value", { about_entity: "t:about" });
      await g.decisions.create("Pick", {
        steps: [],
        actor_entity: "t:actor",
        outcome_entity: "t:outcome",
        alternative_entities: ["t:option"],
      });
      await g.entities.merge("t:survivor", "t:absorbed");
    });
    const done = await g.maintenance.prune({ orphaned: true, dry_run: false });
    expect([done.entity_ids, done.merge_ids]).toEqual([["t:lonely"], []]);
    expect([done.deleted!.deleted_preference_versions, done.deleted!.deleted_decisions]).toEqual([0, 0]);
    expect((await g.preferences.list("t:subject")).items[0]!.about_entity).toBe("t:about");
    expect((await g.decisions.list()).items[0]!.alternative_entities).toEqual(["t:option"]);
  });

  it("keeps the entities of a preference scheduled since the scan in an applied prune", async () => {
    const g = open();
    for (const n of ["a", "b", "c"]) await g.entities.create(n, "T", { id: `t:${n}` });
    writeAfterTheScan(g, () => g.preferences.create("t:a", "tool", "t:b", { event_time: later(30) }));
    const done = await g.maintenance.prune({ older_than: later(0.0005), dry_run: false });
    expect([done.entity_ids, done.deleted!.deleted_preference_versions]).toEqual([["t:c"], 0]);
  });

  it("does not read the history of unrelated scheduled relations in an applied prune", async () => {
    const g = open();
    for (const n of ["a", "b", "c", "d", "e", "lonely"]) await g.entities.create(n, "T", { id: `t:${n}` });
    const ahead = await g.relations.create("t:a", "KNOWS", "t:b", { event_time: later(30) });
    await g.preferences.create("t:c", "tool", "t:d", { about_entity: "t:e", event_time: later(30) });
    const store = g.store as { edgeVersions: (...args: unknown[]) => Promise<unknown> };
    const read = vi.spyOn(store, "edgeVersions");
    const done = await g.maintenance.prune({ orphaned: true, dry_run: false });
    const rids = read.mock.calls.flatMap((args) => args[3]);
    read.mockRestore();
    expect(done.entity_ids).toEqual(["t:lonely"]);
    expect(rids).not.toContain(ahead.id);
  });

  it("keeps what was written since decay out of a min_relevance prune", async () => {
    const g = open();
    for (const name of ["a", "b", "c", "d"]) await g.entities.create(name.toUpperCase(), "T", { id: `t:${name}` });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await g.maintenance.decay({ now: later(0), half_life_days: 1e-9, dry_run: false });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await g.insert.facts({ entities: [{ name: "A", type: "T" }] }, { source_id: "again" });
    const fresh = (await g.relations.create("t:b", "KNOWS", "t:c")).id;
    expect((await g.entities.get("t:a"))!.relevance).not.toBeNull();
    const plan = await g.maintenance.prune({ min_relevance: 0.5 });
    expect([plan.entity_ids, plan.relation_ids]).toEqual([["t:d"], []]);
    const done = await g.maintenance.prune({ min_relevance: 0.5, dry_run: false });
    expect([done.entity_ids, done.relation_ids]).toEqual([["t:d"], []]);
    expect(await g.relations.get(fresh)).not.toBeNull();
    expect(sorted((await g.entities.list()).items.map((e) => e.id))).toEqual(["t:a", "t:b", "t:c"]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await g.maintenance.decay({ now: later(0), half_life_days: 1e-9, dry_run: false });
    const again = await g.maintenance.prune({ min_relevance: 0.5 });
    expect([again.entity_ids, again.relation_ids]).toEqual([["t:a", "t:b", "t:c"], [fresh]]);
  });

  it("keeps the endpoints of a retired relation newer than older_than", async () => {
    const g = open({ contradiction: "supersede", schema: SINGLE_EMPLOYER });
    const pause = () => new Promise((resolve) => setTimeout(resolve, 10));
    await g.insert.facts({ entities: ANN_AT_ACME.entities });
    await pause();
    const cutoff = new Date();
    await pause();
    const ids: string[] = [];
    for (const company of ["acme", "globex"]) {
      ids.push((await g.insert.facts({ relations: [worksAt("person:ann", `company:${company}`)] })).relations[0]!.id);
    }
    expect((await g.relations.list()).items.map((r) => r.id)).toEqual([ids[1]]);
    const plan = await g.maintenance.prune({ older_than: cutoff });
    expect([plan.entity_ids, plan.relation_ids]).toEqual([[], []]);
    const done = await g.maintenance.prune({ older_than: cutoff, dry_run: false });
    expect([done.entity_ids, done.relation_ids]).toEqual([[], []]);
    expect(await g.entities.get("company:acme")).not.toBeNull();
    expect(sorted((await g.relations.list({ include_invalidated: true })).items.map((r) => r.id))).toEqual(sorted(ids));
  });

  it("fails an applied prune past max_delete with delete_limit and deletes nothing", async () => {
    const g = open();
    for (const name of ["a", "b", "c"]) await g.entities.create(name, "T", { id: `t:${name}` });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const cutoff = new Date();
    const all = ["t:a", "t:b", "t:c"];
    expect((await g.maintenance.prune({ older_than: cutoff, max_delete: 0 })).entity_ids).toEqual(all);
    const over = await g.maintenance.prune({ older_than: cutoff, max_delete: 2, dry_run: false }).catch((e) => e);
    expect([over.code, over.field, over.message.split("\n")[0]]).toEqual([
      "delete_limit",
      "max_delete",
      `prune would delete 3 entities and 0 relations in namespace '${g.namespace}', 3 in all, more than ` +
        "max_delete 2; nothing was deleted",
    ]);
    expect((await g.entities.list()).items).toHaveLength(3);
    for (const bad of [-1, "2", true]) {
      const invalid = await g.maintenance.prune({ older_than: cutoff, max_delete: bad as never }).catch((e) => e);
      expect([invalid.code, invalid.field]).toEqual(["invalid_argument", "max_delete"]);
    }
    expect((await g.maintenance.prune({ older_than: cutoff, max_delete: 3, dry_run: false })).entity_ids).toEqual(all);
  });

  it("matches types ignoring letter case and through schema aliases", async () => {
    const g = open({ schema: { entities: [{ name: "Company", aliases: ["org"] }, { name: "Person" }] } });
    await g.entities.create("Acme", "Company");
    await g.entities.create("Ann", "Person");
    const cutoff = later(0.0005);
    for (const types of [["Company"], ["company"], ["COMPANY"], ["org"]]) {
      expect((await g.maintenance.prune({ older_than: cutoff, types })).entity_ids).toEqual(["company:acme"]);
    }
  });
}

await forEachStore("maintenance", suite);
