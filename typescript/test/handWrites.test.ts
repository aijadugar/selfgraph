import { expect, it, vi } from "vitest";
import { relationId, type SelfGraph } from "../src/index.js";
import { L_ENTITY, L_EVIDENCE } from "../src/labels.js";
import { isHand } from "../src/ops.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

const PEOPLE = [
  { type: "Person", name: "Ann" },
  { type: "Company", name: "Acme" },
  { type: "Company", name: "Globex" },
];
const WORKS = { from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:acme" };
const WORKS_ID = relationId(WORKS.from_entity, WORKS.type, WORKS.to_entity);

type Way = "erase" | "retire" | "edit" | "sync";

async function forget(g: SelfGraph, source: string, way: Way): Promise<{ warnings: { code: string }[] }> {
  if (way === "erase") {
    const plan = await g.sources.erase(source, { dry_run: true });
    const done = await g.sources.erase(source);
    expect(plan.erased).toEqual(done.erased);
    return done;
  }
  if (way === "edit") {
    const facts = { entities: PEOPLE.slice(0, 1) };
    return g.insert.text(`${source} says nothing.`, { source_id: source, facts, replace_source: true });
  }
  return way === "retire" ? g.sources.retire(source) : g.insert.sync({ [source]: "" });
}

async function held(g: SelfGraph): Promise<number[]> {
  const current = (await g.relations.list()).items.length;
  const stored = (await g.relations.list({ include_invalidated: true })).items.length;
  return [current, stored, (await g.entities.list()).items.length];
}

async function state(g: SelfGraph, source: string | null, properties: Record<string, string | number> = {}) {
  const facts = { entities: PEOPLE.slice(0, 2), relations: [{ ...WORKS, properties }] };
  if (source === null) await g.insert.facts(facts);
  else await g.insert.text(`${source}: Ann works at Acme.`, { source_id: source, facts });
}

const tick = () => new Promise((done) => setTimeout(done, 5));

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "handwrites");

  const orders = [
    [null, "crm"],
    ["crm", null],
  ];
  it.each(
    (["erase", "retire", "edit", "sync"] as const).flatMap((way) => orders.map((order) => [way, order] as const)),
  )("keeps a relation written by hand when a source that states it goes (%s, %j)", async (way, order) => {
    const g = open();
    for (const source of order) await state(g, source);
    expect((await g.relations.evidence(WORKS_ID)).items.map((e) => e.source_id)).toEqual(["crm"]);
    expect((await g.relations.get(WORKS_ID))!.source_count).toBe(1);
    const { warnings } = await forget(g, "crm", way);
    expect([await held(g), warnings]).toEqual([[1, 1, 2], []]);
    const kept = (await g.relations.get(WORKS_ID))!;
    expect([kept.source_count, kept.revision]).toEqual([0, 1]);
    expect((await g.retrieve(null, { entity_ids: ["person:ann"] })).context).toContain("[unsourced]");

    const sourced = open();
    for (const source of ["crm", "wiki"]) await state(sourced, source);
    await forget(sourced, "crm", way);
    expect(await held(sourced)).toEqual([1, 1, 2]);
    await forget(sourced, "wiki", way);
    expect(await held(sourced)).toEqual(way === "erase" ? [0, 0, 0] : [0, 1, 2]);
  });

  it("a relation written by hand after its source went counts no source", async () => {
    const g = open();
    await state(g, "crm");
    await g.sources.retire("crm");
    await state(g, null);
    expect((await g.relations.get(WORKS_ID))!.source_count).toBe(0);
    await g.sources.erase("crm");
    expect(await held(g)).toEqual([1, 1, 2]);
  });

  it("erase keeps the values written by hand", async () => {
    const g = open();
    await state(g, null, { role: "engineer", level: 1 });
    await state(g, "crm", { role: "manager", level: 1, desk: "4" });
    await g.relations.update(WORKS_ID, { set_properties: { team: "core" } });
    await state(g, "wiki", { team: "core" });
    await g.entities.update("person:ann", { properties: { email: "ann@acme.example" } });
    const ann = { ...PEOPLE[0]!, aliases: ["Annie"], properties: { email: "ann@acme.example", city: "Oslo" } };
    await g.insert.text("Annie lives in Oslo.", { source_id: "hr", facts: { entities: [ann] } });
    for (const source of ["crm", "wiki", "hr"]) await g.sources.erase(source);
    expect((await g.relations.get(WORKS_ID))!.properties).toEqual({ role: "engineer", level: 1, team: "core" });
    const kept = (await g.entities.get("person:ann"))!;
    expect([kept.properties, kept.aliases, kept.source_count]).toEqual([{ email: "ann@acme.example" }, [], 0]);
  });

  it("a relation ended by hand does not come back when a source that restated it goes", async () => {
    const g = open();
    await state(g, null);
    await state(g, "crm");
    await g.relations.end(WORKS_ID);
    await state(g, "wiki");
    expect(await held(g)).toEqual([1, 1, 2]);
    await g.sources.erase("wiki");
    await g.sources.erase("crm");
    expect(await held(g)).toEqual([0, 1, 2]);
  });

  it("erase keeps a preference and decision only when written by hand", async () => {
    for (const hand of [true, false]) {
      const g = open();
      const liked = { subject_entity: "person:ann", key: "company", value_entity: "company:acme" };
      const facts = { entities: PEOPLE.slice(0, 2), preferences: [liked], decisions: [{ title: "Join Acme" }] };
      const kept = async () => [
        (await g.preferences.list()).items.length,
        (await g.decisions.list()).items.map((d) => d.status),
      ];
      if (hand) await g.insert.facts(facts);
      for (const source of ["crm", "wiki", "hr"]) {
        await g.insert.text(`${source}: Ann likes Acme.`, { source_id: source, facts });
      }
      for (const source of ["crm", "wiki"]) {
        await g.sources.erase(source);
        expect(await kept()).toEqual([1, ["completed"]]);
      }
      await g.sources.erase("hr");
      expect(await kept()).toEqual(hand ? [1, ["completed"]] : [0, []]);
    }
  });

  it.each(["erase", "retire", "edit", "sync"] as const)(
    "a preference and decision written by hand after a source outlive it (%s)",
    async (way) => {
      const g = open();
      const liked = { subject_entity: "person:ann", key: "company", value_entity: "company:acme" };
      const facts = { entities: PEOPLE.slice(0, 2), preferences: [liked], decisions: [{ title: "Join Acme" }] };
      await g.insert.text("crm: Ann likes Acme.", { source_id: "crm", facts });
      await g.insert.facts(facts);
      expect((await forget(g, "crm", way)).warnings).toEqual([]);
      expect((await g.preferences.list()).items).toHaveLength(1);
      expect((await g.decisions.list()).items.map((d) => d.status)).toEqual(["completed"]);
    },
  );

  it("a preference created again by hand outlives the source that first stated it", async () => {
    const g = open();
    const liked = { subject_entity: "person:ann", key: "company", value_entity: "company:acme" };
    await g.insert.facts({ entities: PEOPLE.slice(0, 2), preferences: [liked] }, { source_id: "crm" });
    await g.preferences.create("person:ann", "company", "company:acme", { stance: "disinterest" });
    await g.preferences.create("person:ann", "company", "company:acme");
    await g.sources.erase("crm");
    expect((await g.preferences.list()).items.map((p) => p.stance)).toEqual(["preference"]);
  });

  it("erase tells who rewrote a preference after a source retired it", async () => {
    const liked = { subject_entity: "person:ann", key: "company", value_entity: "company:acme" };
    const facts = { entities: PEOPLE.slice(0, 2), preferences: [liked] };
    for (const [writers, kept] of [
      [[], 1],
      [["wiki"], 0],
    ] as const) {
      const g = open();
      await g.insert.facts(facts, { source_id: "crm" });
      await g.sources.retire("crm");
      if (!writers.length) await g.insert.facts(facts);
      for (const source of [...writers, "hr", "ops"]) await g.insert.facts(facts, { source_id: source });
      for (const source of ["crm", ...writers, "hr", "ops"]) await g.sources.erase(source);
      expect((await g.preferences.list()).items).toHaveLength(kept);
    }
  });

  it("a preference a retired source states again goes with that source", async () => {
    const g = open();
    const liked = { subject_entity: "person:ann", key: "company", value_entity: "company:acme" };
    const facts = { entities: PEOPLE.slice(0, 2), preferences: [liked] };
    for (const source of ["crm", "wiki"]) await g.insert.text("Ann likes Acme.", { source_id: source, facts });
    await g.sources.erase("crm");
    await g.sources.retire("wiki");
    await g.insert.text("Ann likes Acme.", { source_id: "wiki", facts, replace_source: true });
    expect((await g.preferences.list()).items).toHaveLength(1);
    await g.sources.retire("wiki");
    expect((await g.preferences.list()).items).toEqual([]);
    const { erased } = await g.sources.erase("wiki");
    expect(erased.filter((id) => id.startsWith("preference:"))).toHaveLength(1);
  });

  it("a preference rewritten by hand outlives the erase of the sources it had", async () => {
    const g = open();
    const liked = { subject_entity: "person:ann", key: "company", value_entity: "company:acme" };
    const facts = { entities: PEOPLE.slice(0, 2), preferences: [liked] };
    for (const source of ["crm", "wiki"]) await g.insert.facts(facts, { source_id: source });
    await g.sources.retire("wiki");
    await g.sources.erase("crm");
    expect((await g.preferences.list()).items).toEqual([]);
    await g.insert.facts(facts);
    await g.sources.erase("wiki");
    expect((await g.preferences.list()).items).toHaveLength(1);
  });

  it.each(["api", "gateway"])(
    "a merge and its unmerge keep apart what a hand and a source wrote (%s)",
    async (hand) => {
      const g = open();
      const sourced = hand === "api" ? "gateway" : "api";
      const uses = (name: string) => ({
        entities: [
          { type: "Service", name },
          { type: "Database", name: "Postgres" },
        ],
        relations: [{ from_entity: `service:${name}`, type: "USES", to_entity: "database:postgres" }],
      });
      const listed = async () =>
        Object.fromEntries((await g.relations.list()).items.map((r) => [r.from_entity, r.source_count]));
      await g.insert.facts(uses(hand));
      await g.insert.text(`The ${sourced} uses Postgres.`, { source_id: "crm", facts: uses(sourced) });
      const [merge] = (await g.entities.merge("service:api", "service:gateway")).merges;
      expect(await listed()).toEqual({ "service:api": 1 });
      await g.entities.unmerge(merge!.id);
      expect(await listed()).toEqual({ [`service:${hand}`]: 0, [`service:${sourced}`]: 1 });
      await g.entities.merge("service:api", "service:gateway");
      await g.sources.erase("crm");
      expect(await listed()).toEqual({ "service:api": 0 });
    },
  );

  it("merge records leave out the record of a hand write and unmerge restores it", async () => {
    const g = open();
    const facts = {
      entities: [
        { type: "Service", name: "api" },
        { type: "Service", name: "gateway" },
      ],
      relations: [{ from_entity: "service:api", type: "CALLS", to_entity: "service:gateway" }],
    };
    await g.insert.facts(facts);
    await g.insert.text("The api calls the gateway.", { source_id: "n", facts });
    const { merges: merged } = await g.entities.merge("service:api", "service:gateway");
    const { items: listed } = await g.entities.merges("service:api");
    const { entities_merged: diffed } = await g.diff("2000-01-01");
    const { merge: undone } = await g.entities.unmerge(merged[0]!.id);
    expect([merged.length, listed.length, diffed.length]).toEqual([1, 1, 1]);
    for (const record of [...merged, ...listed, ...diffed, undone]) {
      const loops = record.rewrites.filter((rw) => rw.dropped);
      expect(loops.map((rw) => rw.evidence.map((e) => e.source_id))).toEqual([["n"]]);
    }
    await g.sources.erase("n");
    const left = (await g.relations.list()).items.map((r) => [r.from_entity, r.source_count]);
    expect(left).toEqual([["service:api", 0]]);
  });

  it("a snapshot keeps the record of a hand write and exported facts leave it out", async () => {
    const g = open();
    await state(g, "crm");
    await state(g, null);
    const { relations } = await g.exportFacts();
    expect(relations!.map((r) => r.evidence!.map((e) => e.source_id))).toEqual([["crm"]]);
    const copy = open();
    await copy.importSnapshot(await g.exportSnapshot({ allow_inconsistent: true }));
    await copy.sources.erase("crm");
    expect(await held(copy)).toEqual([1, 1, 2]);
  });

  it.runIf(spec.name === "kuzu").each([true, false])(
    "an insert cut off before its evidence does not change who wrote the fact (%s)",
    async (hand) => {
      const g = open();
      if (hand) await state(g, null);
      const upsert = g.store.upsertNodes.bind(g.store);
      const cut = vi.spyOn(g.store, "upsertNodes").mockImplementation(async (ns, label, rows, options) => {
        if (label === L_EVIDENCE && rows.some(([, row]) => !isHand(row))) throw new Error("connection lost");
        return upsert(ns, label, rows, options);
      });
      await expect(state(g, "crm")).rejects.toThrow("connection lost");
      cut.mockRestore();
      await state(g, "crm");
      await g.sources.erase("crm");
      expect(await held(g)).toEqual(hand ? [1, 1, 2] : [0, 0, 0]);
    },
  );

  it.each([true, false])("deduplicated relations keep apart what a hand and a source gave (%s)", async (first) => {
    const g = open();
    const hand = { ...WORKS, id: first ? "relation:a" : "relation:b", properties: { level: 1, team: "x" } };
    const sourced = { ...WORKS, id: first ? "relation:b" : "relation:a", properties: { level: 1, desk: "x" } };
    const entities = PEOPLE.slice(0, 2);
    await g.insert.facts({ entities, relations: [hand] });
    await g.insert.facts({ entities, relations: [sourced] }, { source_id: "crm" });
    await g.maintenance.dedupeRelations({ dry_run: false });
    await g.sources.erase("crm");
    expect((await g.relations.list()).items.map((r) => r.properties)).toEqual([{ level: 1, team: "x" }]);
  });

  it.each(["merge", "dedupe"])("a relation ended by hand stays ended through (%s)", async (how) => {
    const g = open();
    await state(g, null);
    await tick();
    await state(g, "crm");
    await g.relations.end(WORKS_ID);
    await tick();
    await state(g, "wiki");
    if (how === "merge") {
      await g.entities.create("Bo", "Person");
      await g.entities.merge("person:bo", "person:ann");
    } else {
      await g.insert.facts({ relations: [{ ...WORKS, id: "relation:0" }] }, { source_id: "wiki" });
      await g.maintenance.dedupeRelations({ dry_run: false });
    }
    for (const source of ["crm", "wiki"]) await g.sources.retire(source);
    expect((await held(g)).slice(0, 2)).toEqual([0, 1]);
    for (const source of ["crm", "wiki"]) await g.sources.erase(source);
    expect((await held(g)).slice(0, 2)).toEqual([0, 1]);
  });

  it.runIf(spec.name === "kuzu")("an unmerge cut off keeps a relation ended by hand", async () => {
    const g = open();
    await state(g, null);
    await g.relations.end(WORKS_ID);
    const facts = {
      entities: [{ type: "Person", name: "Bo" }, PEOPLE[1]!],
      relations: [{ ...WORKS, from_entity: "person:bo" }],
    };
    await g.insert.facts(facts, { source_id: "crm" });
    const [merge] = (await g.entities.merge("person:ann", "person:bo")).merges;
    const create = g.store.createEdges.bind(g.store);
    let writes = 0;
    const cut = vi.spyOn(g.store, "createEdges").mockImplementation(async (ns, label, ...rest) => {
      if (label === L_ENTITY && ++writes === 2) throw new Error("connection lost");
      return create(ns, label, ...rest);
    });
    await expect(g.entities.unmerge(merge!.id)).rejects.toThrow("connection lost");
    cut.mockRestore();
    await g.entities.unmerge(merge!.id);
    await g.sources.erase("crm");
    expect((await held(g)).slice(0, 2)).toEqual([0, 1]);
  });

  it("a renamed attribute written by hand outlives a source that states it", async () => {
    const g = open();
    await g.entities.create("Ann", "Person", { properties: { title: "cto" } });
    await g.insert.facts({ entities: [PEOPLE[0]!] }, { source_id: "crm" });
    const rename = { from_key: "title", to_key: "role", dry_run: false };
    await g.maintenance.migrateAttributes("Person", "rename", rename);
    const stated = { entities: [{ ...PEOPLE[0]!, properties: { role: "cto" } }] };
    await g.insert.facts(stated, { source_id: "wiki" });
    for (const source of ["crm", "wiki"]) await g.sources.erase(source);
    expect((await g.entities.get("person:ann"))!.properties).toEqual({ role: "cto" });
  });

  it.each([null, "hr"])("a renamed attribute goes back to the value each writer gave (%s)", async (first) => {
    const g = open();
    const titled = (source: string | null, properties: Record<string, string>) =>
      g.insert.facts({ entities: [{ ...PEOPLE[0]!, properties }] }, source === null ? {} : { source_id: source });
    await titled(first, { title: "cto", role: "old" });
    await g.entities.update("person:ann", { remove_properties: ["role"] });
    await titled("crm", { title: "ceo" });
    await g.maintenance.migrateAttributes("Person", "rename", { from_key: "title", to_key: "role", dry_run: false });
    await g.sources.erase("crm");
    expect((await g.entities.get("person:ann"))!.properties).toEqual({ role: "cto" });
    expect(JSON.stringify(await g.exportSnapshot({ allow_inconsistent: true }))).not.toContain("ceo");
  });

  it("an entity kept only for a relation is not taken for a hand write", async () => {
    const ann = { entities: [PEOPLE[0]!] };
    const left: string[][] = [];
    for (const hand of [true, false]) {
      const g = open();
      await g.insert.text("Ann.", { source_id: "crm", facts: ann });
      await g.entities.create("Vim", "Tool");
      const uses = await g.relations.create("person:ann", "USES", "tool:vim");
      await g.sources.erase("crm");
      if (hand) await g.insert.facts(ann);
      await g.insert.text("Ann again.", { source_id: "wiki", facts: ann });
      expect((await g.entities.get("person:ann"))!.source_count).toBe(1);
      expect((await g.entities.evidence("person:ann")).items.map((e) => e.source_id)).toEqual(["wiki"]);
      await g.sources.erase("wiki");
      await g.insert.text("Ann once more.", { source_id: "hr", facts: ann });
      await g.relations.delete(uses.id);
      await g.sources.erase("hr");
      left.push((await g.entities.list()).items.map((e) => e.id));
    }
    expect(left).toEqual([["person:ann", "tool:vim"], ["tool:vim"]]);
  });

  it("an erased source gives back the newest value and not an older hand write", async () => {
    const g = open();
    const names = Array.from({ length: 12 }, (_, i) => `n${i}`);
    for (const [source, city] of [
      [null, "Rome"],
      ["crm", "Oslo"],
      ["wiki", "Bonn"],
    ] as const) {
      const entities = names.map((name) => ({ type: "Person", name, properties: { city } }));
      await g.insert.facts({ entities }, source === null ? {} : { source_id: source });
      await new Promise((done) => setTimeout(done, 5));
    }
    const cities = async () => [...new Set((await g.entities.list()).items.map((e) => e.properties.city))];
    await g.sources.erase("wiki");
    expect(await cities()).toEqual(["Oslo"]);
    await g.sources.erase("crm");
    expect(await cities()).toEqual(["Rome"]);
  });

  it.each(
    (["retire", "edit", "sync", "erase"] as const).flatMap((way) => orders.map((order) => [way, order] as const)),
  )("a value written by hand outlives a source that states it (%s, %j)", async (way, order) => {
    const g = open();
    for (const [source, role] of [...order.map((source) => [source, "lead"] as const), ["wiki", "ops"] as const]) {
      const facts = {
        entities: [{ ...PEOPLE[0]!, properties: { role } }, PEOPLE[1]!],
        relations: [{ ...WORKS, properties: { role } }],
      };
      if (source === null) await g.insert.facts(facts);
      else await g.insert.text(source, { source_id: source, facts });
      await tick();
    }
    for (const source of ["wiki", "crm"]) {
      await forget(g, source, way);
      const kept = [await g.relations.get(WORKS_ID), await g.entities.get("person:ann")];
      expect(kept.map((record) => record!.properties)).toEqual([{ role: "lead" }, { role: "lead" }]);
    }
  });

  it("a value that comes back from a source is not taken for a hand write", async () => {
    const g = open();
    for (const [source, role] of [
      [null, {}],
      ["crm", { role: "dev" }],
      ["wiki", { role: "lead" }],
    ] as const) {
      await state(g, source, role);
      await tick();
    }
    for (const [source, left] of [
      ["wiki", { role: "dev" }],
      ["crm", {}],
    ] as const) {
      await g.sources.retire(source);
      expect((await g.relations.get(WORKS_ID))!.properties).toEqual(left);
    }
  });

  const ends = [
    [null, "crm", "end"],
    ["crm", null, "end"],
    [null, "end", "crm"],
  ];
  it.each((["retire", "edit", "sync", "erase"] as const).flatMap((way) => ends.map((order) => [way, order] as const)))(
    "a hand write with an end ahead holds until then (%s, %j)",
    async (way, order) => {
      const g = open();
      const until = new Date("2099-01-01T00:00:00Z");
      for (const step of order) {
        if (step === "end") await g.relations.end(WORKS_ID, { at: until });
        else await state(g, step);
        await tick();
      }
      await forget(g, "crm", way);
      const latest = (await g.relations.versions(WORKS_ID))[0]!;
      expect([latest.invalidated_at, latest.invalidated_by]).toEqual([until, null]);
    },
  );

  it.each([[["crm", "end"]], [["end", "crm"]]])(
    "an end by hand past a scheduled one marks the hand write ended (%j)",
    async (order) => {
      const relations = [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 } }];
      const schema = { entities: [{ name: "Person" }, { name: "Company" }], relations };
      const g = open({ schema, contradiction: "supersede" });
      const facts = { entities: PEOPLE, relations: [{ ...WORKS, event_time: "2020-01-01" }] };
      await g.insert.facts(facts);
      const rival = await g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: "2050-01-01" });
      for (const step of order) {
        await tick();
        if (step === "end") await g.relations.end(WORKS_ID, { at: "2060-01-01" });
        else await g.insert.text("Ann works at Acme.", { source_id: "crm", facts });
      }
      const rows = await g.store.matchNodes(g.namespace, L_EVIDENCE, { equals: { target_id: WORKS_ID } });
      const hand = rows.filter(isHand);
      expect(hand.map((row) => [row.source_version, row.ended_at])).toEqual([[":ended", "2060-01-01T00:00:00+00:00"]]);
      await g.sources.retire("crm");
      const latest = (await g.relations.versions(WORKS_ID))[0]!;
      expect([latest.invalidated_at, latest.invalidated_by]).toEqual([new Date("2050-01-01T00:00:00Z"), rival.id]);
    },
  );

  it.each(["wiki", null])(
    "an unmerge keeps a relation written by hand since the merge (merged from %s)",
    async (merged) => {
      const g = open();
      await state(g, "crm");
      const relations = [{ ...WORKS, from_entity: "person:bo" }];
      const facts = { entities: [{ type: "Person", name: "Bo" }, PEOPLE[1]!], relations };
      await g.insert.facts(facts, { source_id: merged });
      await g.sources.retire("crm");
      await tick();
      const [merge] = (await g.entities.merge("person:ann", "person:bo")).merges;
      await tick();
      await state(g, null);
      await g.entities.unmerge(merge!.id);
      const from = async () => (await g.relations.list()).items.map((r) => r.from_entity).sort();
      expect(await from()).toEqual(["person:ann", "person:bo"]);
      await g.sources.erase(merged ?? "crm");
      expect(await from()).toEqual(merged === null ? ["person:ann", "person:bo"] : ["person:ann"]);
    },
  );
}

await forEachStore("hand writes", suite);
