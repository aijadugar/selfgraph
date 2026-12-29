import { expect, it, vi } from "vitest";
import { diffTimeline, HydraDBStore, KuzuStore, StoreError, ValidationError } from "../src/index.js";
import { epochMicros } from "../src/internal/time.js";
import { encodeRelationProps } from "../src/serde.js";
import { CypherPrimitives } from "../src/stores/cypherPrimitives.js";
import { ANN_AT_ACME, forEachStore, freshGraphs, SINGLE_EMPLOYER, type StoreSpec } from "./helpers.js";

async function instant(): Promise<Date> {
  await new Promise((r) => setTimeout(r, 10));
  const stamp = new Date();
  await new Promise((r) => setTimeout(r, 10));
  return stamp;
}

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "diff");
  it("lists every change once in time order as a timeline", async () => {
    const g = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
    await g.insert.facts({ entities: ANN_AT_ACME.entities });
    await g.insert.facts({ entities: [{ type: "Person", name: "Mergia Robert", aliases: ["Mergia Bob"] }] });
    const start = await instant();
    await g.insert.facts({ entities: [{ type: "Tool", name: "Anvil" }] }, { source_id: "doc" });
    const acme = await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    const certified = await g.relations.certify(acme.id, { by: "alice" });
    await g.relations.uncertify(acme.id);
    const globex = await g.relations.create("person:ann", "WORKS_AT", "company:globex");
    const pref = await g.preferences.create("person:ann", "tool", "tool:anvil");
    const decision = await g.decisions.create("Pick a tool", { actor_entity: "person:ann" });
    await g.decisions.update(decision.id, { summary: "the anvil" });
    const merged = await g.insert.facts(
      { entities: [{ type: "Person", name: "Mergia Bob" }] },
      { resolver: "default" },
    );
    const record = merged.merges[0]!;
    await g.entities.unmerge(record.id);
    const end = await instant();
    const d = await g.diff(start, end);
    const events = diffTimeline(d);
    const { since: _s, until: _u, limitations, limitation_codes, next_cursor: more, ...lists } = d;
    expect([more, limitation_codes.length]).toEqual([null, limitations.length]);
    expect(events).toHaveLength(Object.values(lists).reduce((n, items) => n + items.length, 0));
    const times = events.map((e) => epochMicros(e.at));
    expect(times).toEqual([...times].sort((a, b) => a - b));
    const changes = events.map((e) => `${e.change} ${e.record.id}`);
    expect(changes.indexOf(`relation_added ${acme.id}`)).toBeLessThan(changes.indexOf(`relation_certified ${acme.id}`));
    expect(changes.indexOf(`relation_uncertified ${acme.id}`)).toBeLessThan(
      changes.indexOf(`relation_added ${globex.id}`),
    );
    expect(events.filter((e) => epochMicros(e.at) === times[0]).map((e) => e.change)).toEqual([
      "entity_created",
      "source_version_added",
    ]);
    const at = (change: string, id: string) => events.find((e) => e.change === change && e.record.id === id)!.at;
    expect(at("relation_certified", acme.id)).toEqual(certified.certifications[0]!.at);
    expect(at("relation_retired", acme.id)).toEqual(
      d.relations_retired.find((r) => r.id === acme.id)!.invalidated_known_at,
    );
    expect(at("preference_added", pref.id)).toEqual(pref.created_at);
    expect(epochMicros(at("decision_updated", decision.id))).toBeGreaterThan(
      epochMicros(at("decision_created", decision.id)),
    );
    expect(epochMicros(at("entity_unmerged", record.id))).toBeGreaterThan(epochMicros(at("entity_merged", record.id)));
    const ann = diffTimeline(await g.diff(start, end, { entity: "person:ann" }));
    expect(ann.some((e) => e.change === "relation_retired")).toBe(true);
    expect(ann.some((e) => e.change === "source_version_added")).toBe(false);
    expect(diffTimeline(await g.diff(end))).toEqual([]);
  });

  it("shows property changes and entity edits", async () => {
    const g = open();
    await g.insert.facts({
      entities: [
        { type: "Person", name: "Ann" },
        { type: "Tool", name: "Anvil" },
      ],
    });
    const start = await instant();
    const rel = await g.relations.create("person:ann", "USES", "tool:anvil", {
      properties: { role: "dev", team: "a" },
    });
    await g.relations.update(rel.id, { set_properties: { role: "lead" }, remove_properties: ["team"] });
    const pref = await g.preferences.create("person:ann", "tool", "tool:anvil", { properties: { why: "fast" } });
    await g.preferences.update(pref.id, { properties: { why: "cheap" } });
    await g.entities.update("tool:anvil", { properties: { size: 10 } });
    await g.entities.update("person:ann", { properties: { constructor: 1, toString: "x" } });
    const end = await instant();
    const d = await g.diff(start, end);
    expect(d.relations_revised[0]!.changes).toEqual({
      role: { old: "dev", new: "lead" },
      team: { old: "a", new: null },
    });
    expect(d.preferences_revised[0]!.changes).toEqual({ why: { old: "fast", new: "cheap" } });
    expect(d.entities_updated.map(({ id, name, type, changes }) => ({ id, name, type, changes }))).toEqual<unknown[]>([
      {
        id: "person:ann",
        name: "Ann",
        type: "Person",
        changes: { constructor: { old: null, new: 1 }, toString: { old: null, new: "x" } },
      },
      { id: "tool:anvil", name: "Anvil", type: "Tool", changes: { size: { old: null, new: 10 } } },
    ]);
    expect(diffTimeline(d).map((e) => `${e.change} ${e.record.id}`)).toContain("entity_updated tool:anvil");
    expect((await g.diff(start, end, { entity: "person:zed" })).entities_updated).toEqual([]);
  });

  it("keeps only the changes that name one entity", async () => {
    const g = open();
    const start = await instant();
    for (const [name, type] of [
      ["Ann", "Person"],
      ["Bob", "Person"],
      ["Anvil", "Tool"],
      ["Hammer", "Tool"],
    ]) {
      await g.entities.create(name!, type!);
    }
    const uses = await g.relations.create("person:ann", "USES", "tool:anvil");
    await g.relations.create("person:bob", "USES", "tool:hammer");
    await g.relations.certify(uses.id, { by: "alice" });
    const about = await g.preferences.create("person:bob", "tool", "tool:hammer", { about_entity: "person:ann" });
    const anvil = await g.preferences.create("person:bob", "tool", "tool:anvil");
    const stepped = await g.decisions.create("Ann's tool", { steps: [uses.id] });
    const weighed = await g.decisions.create("Bob's pick", {
      actor_entity: "person:bob",
      alternative_entities: ["person:ann"],
    });
    await g.decisions.create("Bob alone", { actor_entity: "person:bob" });
    await g.insert.facts({ entities: [{ type: "Tool", name: "Saw" }] }, { source_id: "doc" });
    const end = await instant();
    const full = await g.diff(start, end);
    const ann = await g.diff(start, end, { entity: "Person:Ann" });
    expect(ann.entities_created.map((e) => e.id)).toEqual(["person:ann"]);
    expect(ann.relations_added.map((r) => r.id)).toEqual([uses.id]);
    expect(ann.relations_certified.map((r) => r.id)).toEqual([uses.id]);
    expect(ann.preferences_added.map((p) => p.id)).toEqual([about.id]);
    expect(ann.decisions_created.map((t) => t.id)).toEqual(
      full.decisions_created.map((t) => t.id).filter((id) => [stepped.id, weighed.id].includes(id)),
    );
    expect(full.source_versions_added).not.toEqual([]);
    expect(ann.source_versions_added).toEqual([]);
    expect(ann.limitations).toEqual(full.limitations);
    expect((await g.diff(start, end, { entity: "tool:anvil" })).preferences_added.map((p) => p.id)).toEqual([anvil.id]);
    const nobody = await g.diff(start, end, { entity: "thing:nobody" });
    expect([nobody.entities_created, nobody.relations_added, nobody.decisions_created]).toEqual([[], [], []]);
    await expect(g.diff(start, end, { entity: "nobody" })).rejects.toThrow("entity id must be 'type:name'");
    await expect(g.diff(start, end, { who: "x" } as never)).rejects.toThrow(ValidationError);
  });

  it("lists one entity's retirements and merges", async () => {
    const g = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
    await g.insert.facts({ entities: ANN_AT_ACME.entities });
    await g.insert.facts({ entities: [{ type: "Person", name: "Mergia Robert", aliases: ["Mergia Bob"] }] });
    const start = await instant();
    const acme = await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    const globex = await g.relations.create("person:ann", "WORKS_AT", "company:globex");
    const merged = await g.insert.facts(
      { entities: [{ type: "Person", name: "Mergia Bob" }] },
      { resolver: "default" },
    );
    const record = merged.merges[0]!;
    await g.entities.unmerge(record.id);
    const end = await instant();
    const left = await g.diff(start, end, { entity: "company:acme" });
    expect(left.relations_added.map((r) => r.id)).toEqual([acme.id]);
    expect(left.relations_retired.map((r) => r.id)).toEqual([acme.id]);
    const joined = await g.diff(start, end, { entity: "company:globex" });
    expect([joined.relations_added.map((r) => r.id), joined.relations_retired]).toEqual([[globex.id], []]);
    const bob = await g.diff(start, end, { entity: "person:mergia-bob" });
    expect(bob.entities_merged.map((m) => m.id)).toEqual([record.id]);
    expect(bob.entities_unmerged.map((m) => m.id)).toEqual([record.id]);
    expect((await g.diff(start, end, { entity: "person:ann" })).entities_merged).toEqual([]);
  });

  it("lists preference, decision, merge, unmerge, and source history", async () => {
    const g = open();
    await g.entities.create("Ann", "Person");
    await g.entities.create("Anvil", "Tool");
    await g.insert.facts({ entities: [{ type: "Person", name: "Mergia Robert", aliases: ["Mergia Bob"] }] });
    const start = await instant();
    const pref = await g.preferences.create("person:ann", "tool", "tool:anvil");
    await g.preferences.update(pref.id, { strength: 0.5 });
    const decision = await g.decisions.create("Pick a tool");
    const written = await instant();
    await g.decisions.update(decision.id, { summary: "the anvil" });
    const merged = await g.insert.facts(
      { entities: [{ type: "Person", name: "Mergia Bob" }] },
      { source_id: "doc", resolver: "default" },
    );
    const [record] = merged.merges;
    const middle = await instant();
    await g.entities.unmerge(record!.id);
    const end = await instant();
    const d = await g.diff(start, end);
    expect(d.preferences_added.map((p) => [p.id, p.revision])).toEqual([[pref.id, 1]]);
    expect(d.preferences_revised.map((p) => [p.id, p.revision, p.strength])).toEqual([[pref.id, 2, 0.5]]);
    expect(d.decisions_created.map((t) => t.id)).toEqual([decision.id]);
    expect(d.decisions_updated.map((t) => [t.id, t.summary])).toEqual([[decision.id, "the anvil"]]);
    expect(d.entities_merged.map((m) => [m.id, m.absorbed_id, m.survivor_id])).toEqual([
      [record!.id, record!.absorbed_id, record!.survivor_id],
    ]);
    expect(d.entities_unmerged.map((m) => [m.id, m.reverted_at !== null])).toEqual([[record!.id, true]]);
    expect(d.source_versions_added.map((v) => [v.source_id, v.id, v.media_type])).toEqual([
      ["doc", merged.source_version, "application/octet-stream"],
    ]);
    const early = await g.diff(start, written);
    expect(early.decisions_created.map((t) => t.id)).toEqual([decision.id]);
    expect([early.decisions_updated, early.entities_merged, early.source_versions_added]).toEqual([[], [], []]);
    const late = await g.diff(middle, end);
    expect([late.entities_merged, late.preferences_added, late.decisions_created]).toEqual([[], [], []]);
    expect(late.entities_unmerged.map((m) => m.id)).toEqual([record!.id]);
    const { since: _s, until: _u, limitations: _l, limitation_codes, next_cursor: more, ...after } = await g.diff(end);
    expect([more, limitation_codes]).toEqual([
      null,
      ["entity_edits_not_visible", "event_time_corrections_not_visible"],
    ]);
    expect(Object.values(after).every((list) => list.length === 0)).toBe(true);
  });

  it("lists certify and uncertify by their own times", async () => {
    const g = open();
    await g.entities.create("Ann", "Person");
    await g.entities.create("Bob", "Person");
    const rel = await g.relations.create("person:ann", "KNOWS", "person:bob");
    const start = await instant();
    await g.relations.certify(rel.id, { by: "alice" });
    const certified = await instant();
    await g.relations.certify(rel.id, { by: "bob" });
    const switched = await instant();
    await g.relations.uncertify(rel.id);
    const end = await instant();
    const first = await g.diff(start, certified);
    expect(first.relations_certified.map((r) => [r.id, r.revision])).toEqual([[rel.id, 1]]);
    expect([first.relations_uncertified, first.relations_added, first.relations_revised]).toEqual([[], [], []]);
    const second = await g.diff(certified, switched);
    expect(second.relations_certified.map((r) => r.id)).toEqual([rel.id]);
    expect(second.relations_uncertified.map((r) => r.id)).toEqual([rel.id]);
    const third = await g.diff(switched, end);
    expect(third.relations_certified).toEqual([]);
    expect(third.relations_uncertified.flatMap((r) => r.certifications.map((c) => [c.by, c.until !== null]))).toEqual([
      ["alice", true],
      ["bob", true],
    ]);
  });

  it("reads certifications from every version", async () => {
    const g = open();
    await g.entities.create("Ann", "Person");
    await g.entities.create("Bob", "Person");
    const rel = await g.relations.create("person:ann", "KNOWS", "person:bob");
    const start = await instant();
    await g.relations.certify(rel.id, { by: "alice" });
    await g.relations.update(rel.id, { set_properties: { n: 2 } });
    const d = await g.diff(start);
    expect(d.relations_certified.map((r) => [r.id, r.revision, r.is_current])).toEqual([[rel.id, 1, false]]);
    expect(d.relations_revised.map((r) => [r.id, r.revision])).toEqual([[rel.id, 2]]);
  });

  it("certify, update, uncertify ends the certification at the update", async () => {
    const g = open();
    await g.entities.create("Ann", "Person");
    await g.entities.create("Bob", "Person");
    const rel = await g.relations.create("person:ann", "KNOWS", "person:bob");
    const start = await instant();
    await g.relations.certify(rel.id, { by: "alice" });
    const revised = await g.relations.update(rel.id, { set_properties: { n: 2 } });
    await g.relations.uncertify(rel.id);
    const d = await g.diff(start);
    expect(d.relations_certified.map((r) => [r.id, r.revision])).toEqual([[rel.id, 1]]);
    expect(d.relations_uncertified.map((r) => [r.id, r.revision])).toEqual([[rel.id, 1]]);
    expect(d.relations_uncertified[0]!.certifications[0]!.until).toEqual(revised.created_at);
  });

  it("reports a certification once after a delete copies it to a new revision", async () => {
    const g = open({
      schema: {
        entities: [{ name: "Person" }, { name: "Company" }],
        relations: [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 } }],
      },
      contradiction: "supersede",
    });
    for (const name of ["Acme", "Globex", "Initech"]) await g.entities.create(name, "Company");
    await g.entities.create("Ann", "Person");
    const start = await instant();
    const acme = await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: "2020-01-01" });
    await g.relations.certify(acme.id, { by: "alice" });
    const globex = await g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: "2021-01-01" });
    await g.relations.uncertify(acme.id);
    await g.relations.create("person:ann", "WORKS_AT", "company:initech", { event_time: "2022-01-01" });
    const deleting = await instant();
    await g.relations.delete(globex.id);
    const end = await instant();
    const d = await g.diff(start, end);
    expect(d.relations_certified.map((r) => [r.id, r.revision])).toEqual([[acme.id, 1]]);
    expect(d.relations_uncertified.map((r) => [r.id, r.revision])).toEqual([[acme.id, 1]]);
    const later = await g.diff(deleting, end);
    expect([later.relations_certified, later.relations_uncertified]).toEqual([[], []]);
  });

  it("reports known-time revisions and exact boundaries without writes", async () => {
    const g = open();
    await g.entities.create("Ann", "Person");
    await g.entities.create("Acme", "Company");
    const first = await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: "2000-01-01" });
    const second = await g.relations.update(first.id, { set_properties: { role: "cto" } });
    const diff = await g.diff("1999-01-01", second.created_at);
    expect(diff.relations_added.map((r) => [r.id, r.revision])).toEqual([[first.id, 1]]);
    expect(diff.relations_revised.map((r) => [r.id, r.revision])).toEqual([[first.id, 2]]);
    expect(diff.entities_created.map((e) => e.id)).toEqual(["company:acme", "person:ann"]);
    expect(diff.limitations).toEqual([
      "Entity edits other than property changes are not visible.",
      "Event time corrections are not visible.",
    ]);
    expect(diff.limitation_codes).toEqual(["entity_edits_not_visible", "event_time_corrections_not_visible"]);
    const boundary = await g.diff(first.created_at, second.created_at);
    expect(boundary.relations_added).toEqual([]);
    expect(boundary.relations_revised.map((r) => r.revision)).toEqual([2]);
    expect((await g.diff(second.created_at, second.created_at)).relations_revised).toEqual([]);
    expect(await open().diff("1999-01-01", "2100-01-01")).toMatchObject({ entities_created: [], relations_added: [] });
    await expect(g.diff("bad")).rejects.toThrow(ValidationError);
    await expect(g.diff("2026-01-02", "2026-01-01")).rejects.toThrow("until must be at or after since");
    await expect(g.diff("2999-01-01")).rejects.toThrow(
      expect.objectContaining({
        field: "since",
        message: "since 2999-01-01T00:00:00Z is in the future; pass a time before now",
      }),
    );
    await g.close();
    await expect(g.diff("1999-01-01")).rejects.toThrow(StoreError);
  });
  it("normalizes offsets, preserves microsecond boundaries, and counts updates as revisions", async () => {
    const g = open();
    await g.entities.create("Ann", "Person");
    await g.entities.create("Acme", "Company");
    const first = await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    const again = await g.relations.update(first.id, { set_properties: { role: "cto" } });
    const result = await g.diff("1900-01-01T05:30:00+05:30", "2100-01-01");
    expect(result.since.toISOString()).toBe("1900-01-01T00:00:00.000Z");
    expect(result.relations_added.map((r) => r.revision)).toEqual([1]);
    expect(result.relations_revised.map((r) => r.revision)).toEqual([again.revision]);
    const empty = await g.diff("2100-01-01T00:00:00.000001Z", "2100-01-01T00:00:00.000002Z");
    expect(empty.relations_added).toEqual([]);
    await expect(g.diff("2100-01-01T00:00:00.000002Z", "2100-01-01T00:00:00.000001Z")).rejects.toThrow(
      "until must be at or after since",
    );
    expect((await g.diff(first.created_at)).relations_added).toEqual([]);
  });

  it("pages records and performs no writes after initialization", async () => {
    const g = open();
    const entities = Array.from({ length: 505 }, (_, i) => ({ type: "T", name: String(i) }));
    await g.insert.facts({
      entities,
      relations: entities.map((_, i) => ({
        id: `relation:page-${i}`,
        from_entity: "t:0",
        type: "KNOWS",
        to_entity: "t:1",
      })),
    });
    const edges = vi.spyOn(g.store, "matchEdges");
    const nodes = vi.spyOn(g.store, "matchNodes");
    const streamed = g.store instanceof KuzuStore ? vi.spyOn(g.store, "iterNodes") : null;
    const writes = vi.spyOn(g.store, "upsertNode").mockImplementation(async () => {
      throw new Error("diff wrote");
    });
    try {
      const result = await g.diff("1900-01-01", "2100-01-01");
      expect(result.entities_created).toHaveLength(505);
      expect(new Set(result.relations_added.map((r) => r.id)).size).toBe(505);
      expect(edges.mock.calls.every(([, o]) => Array.isArray(o?.from_in))).toBe(true);
      if (streamed) {
        expect(streamed).toHaveBeenCalled();
        expect(nodes.mock.calls.some(([, , o]) => typeof o?.id_gt === "string")).toBe(false);
      } else expect(nodes.mock.calls.some(([, , o]) => typeof o?.id_gt === "string")).toBe(true);
      expect(writes).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("reads every decision of the diff and the decision list in one batch", async () => {
    const g = open();
    await g.entities.create("Ann", "Person");
    await g.entities.create("Anvil", "Tool");
    const rel = await g.relations.create("person:ann", "USES", "tool:anvil");
    const start = await instant();
    const decisions = [];
    for (let i = 0; i < 20; i++) decisions.push(await g.decisions.create(`Pick ${i}`, { steps: [rel.id, rel.id] }));
    const reads = ["getNode", "childNodes", "matchNodes", "matchEdges"].map((name) =>
      vi.spyOn(g.store, name as "getNode"),
    );
    const count = (): number => reads.reduce((total, spy) => total + spy.mock.calls.length, 0);
    try {
      const d = await g.diff(start);
      expect(d.decisions_created.map((t) => t.id).sort()).toEqual(decisions.map((t) => t.id).sort());
      expect(d.decisions_created.every((t) => t.steps.map((s) => s.relation_id).join() === `${rel.id},${rel.id}`)).toBe(
        true,
      );
      expect([reads[0]!.mock.calls.length, reads[1]!.mock.calls.length]).toEqual([0, 0]);
      expect(count()).toBeLessThanOrEqual(12);
      for (const spy of reads) spy.mockClear();
      const listed = (await g.decisions.list()).items;
      expect(listed.map((t) => t.steps.length)).toEqual(Array(20).fill(2));
      expect(count()).toBeLessThanOrEqual(3);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.each([
    ["company:acme", "company:globex"],
    ["company:globex", "company:acme"],
  ])("orders writes within one clock tick by when they ran (%s then %s)", async (first, second) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const g = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
      await g.insert.facts({ entities: ANN_AT_ACME.entities });
      const { until } = await g.diff("1900-01-01");
      const older = await g.relations.create("person:ann", "WORKS_AT", first);
      const newer = await g.relations.create("person:ann", "WORKS_AT", second);
      expect((await g.relations.versions(older.id)).map((v) => [v.is_current, v.invalidated_by])).toEqual([
        [false, newer.id],
      ]);
      expect((await g.diff(until)).relations_added.map((r) => r.id).sort()).toEqual([older.id, newer.id].sort());
    } finally {
      vi.useRealTimers();
    }
  });

  it("stamps a write after a Date taken just before it in the same millisecond", async () => {
    const g = open();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 5);
      const before = new Date();
      await g.entities.create("Ann", "Person");
      expect((await g.diff(before)).entities_created.map((e) => e.id)).toEqual(["person:ann"]);
      expect((await g.search("Ann", { known_at: before })).hits.map((h) => h.id)).toEqual(["person:ann"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stamps real time in a graph opened after time was frozen in the future", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2090-01-01T00:00:00Z") });
    try {
      await open().entities.create("Ann", "Person");
    } finally {
      vi.useRealTimers();
    }
    const g = open();
    await g.entities.create("Bob", "Person");
    await new Promise((resolve) => setTimeout(resolve, 10));
    const known = new Date();
    expect((await g.entities.get("person:bob"))?.created_at.getTime()).toBeLessThanOrEqual(known.getTime());
    expect((await g.retrieve("Bob", { known_at: known })).seeds.map((s) => s.id)).toEqual(["person:bob"]);
  });

  it.each([499, 500, 501, 505, 1005])("pages every revision of one relation with %i revisions", async (count) => {
    const g = open();
    await g.entities.create("A", "T");
    await g.entities.create("B", "T");
    const stamp = new Date();
    await g.store.createEdges(
      g.namespace,
      "Entity",
      "Entity",
      Array.from({ length: count }, (_, i) => [
        "KNOWS",
        "t:a",
        "t:b",
        encodeRelationProps({
          ns: g.namespace,
          id: "relation:many",
          revision: count - i,
          properties: {},
          event_time: null,
          created_at: stamp,
          is_current: i === 0,
          source_count: 0,
        }),
      ]),
    );
    const result = await g.diff("1900-01-01", "2100-01-01");
    expect(result.relations_added.map((r) => [r.id, r.revision])).toEqual([["relation:many", 1]]);
    expect(result.relations_revised.map((r) => [r.id, r.revision])).toEqual(
      Array.from({ length: count - 1 }, (_, i) => ["relation:many", i + 2]),
    );
    expect(result.relations_retired).toEqual([]);
  });

  it("reports delete restorations, late corrections, and quiet restatements", async () => {
    const g = open({
      schema: {
        entities: [{ name: "Person" }, { name: "Company" }],
        relations: [{ type: "WORKS_AT", from: { max_count: 1 } }],
      },
      contradiction: "supersede",
    });
    await g.insert.facts({
      entities: [
        { type: "Person", name: "Ann" },
        ...["Acme", "Globex", "Initech"].map((name) => ({ type: "Company", name })),
      ],
    });
    const a = await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: "2000-01-01" });
    const c = await g.relations.create("person:ann", "WORKS_AT", "company:initech", { event_time: "2004-01-01" });
    const { until: before } = await g.diff(c.created_at);
    const b = await g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: "2002-01-01" });
    const d = await g.diff(before);
    expect(d.relations_added.map((r) => r.id)).toEqual([b.id]);
    expect(d.relations_revised.map((r) => [r.id, r.revision])).toEqual([[a.id, 2]]);
    expect(Object.fromEntries(d.relations_retired.map((r) => [r.id, r.invalidated_by]))).toEqual({
      [a.id]: b.id,
      [b.id]: c.id,
    });
    const quietStart = new Date();
    await g.insert.facts({
      relations: [{ from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:initech" }],
    });
    const quiet = await g.diff(quietStart);
    expect([quiet.relations_added, quiet.relations_revised, quiet.relations_retired]).toEqual([[], [], []]);
    expect((await g.relations.get(c.id))?.event_time).toEqual(c.event_time);
    await g.relations.delete(c.id);
    const deleted = await g.diff(quiet.until);
    expect(deleted.relations_added).toEqual([]);
    expect(deleted.relations_retired).toEqual([]);
    expect(deleted.relations_revised.map((r) => [r.id, r.revision])).toEqual([[b.id, 2]]);
    expect(await g.relations.get(c.id)).toBeNull();
  });

  it("reports supersede and source-replacement retirements", async () => {
    const g = open({
      schema: {
        entities: [{ name: "Person" }, { name: "Company" }],
        relations: [{ type: "WORKS_AT", from: { max_count: 1 } }],
      },
      contradiction: "supersede",
    });
    await g.insert.facts({
      entities: [
        { type: "Person", name: "Ann" },
        { type: "Company", name: "Acme" },
        { type: "Company", name: "Globex" },
      ],
    });
    const a = await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: "2000-01-01" });
    const b = await g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: "2001-01-01" });
    const diff = await g.diff("1900-01-01", "2100-01-01");
    expect(diff.relations_retired.map((r) => [r.id, r.invalidated_by])).toEqual([[a.id, b.id]]);
    const ended = diff.relations_retired[0]!.invalidated_known_at!;
    expect((await g.diff(ended, ended)).relations_retired).toEqual([]);
    const revived = await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    const later = await g.diff(ended, revived.created_at);
    expect(later.relations_revised.map((r) => [r.id, r.revision])).toEqual([[a.id, 2]]);
    expect(later.relations_retired.map((r) => r.id)).toEqual([b.id]);
    await g.insert.facts({
      relations: [
        {
          id: b.id,
          from_entity: "person:ann",
          type: "WORKS_AT",
          to_entity: "company:globex",
          properties: { note: "still retired" },
          event_time: "1900-01-01",
        },
      ],
    });
    const copied = await g.diff(revived.created_at, "2100-01-01");
    expect(copied.relations_retired).toEqual([]);
    expect(copied.relations_revised.map((r) => [r.id, r.revision])).toEqual([[b.id, 2]]);
    await g.insert.text("Ann works at Acme in Paris.", { source_id: "note" });
    await g.insert.text("Ann works at Globex in Berlin.", { source_id: "note", replace_source: true });
    expect((await g.diff("1900-01-01", "2100-01-01")).relations_retired.length).toBeGreaterThan(1);
    await g.relations.delete(b.id);
    const deleted = await g.diff("1900-01-01", "2100-01-01");
    expect(deleted.relations_added.some((r) => r.id === b.id)).toBe(true);
    expect(deleted.relations_deleted.map((t) => t.id)).toEqual([b.id]);
  });

  it("keeps the history of a deleted relation", async () => {
    const g = open();
    for (const [name, type] of [
      ["Ann", "Person"],
      ["Bo", "Person"],
      ["Acme", "Company"],
    ]) {
      await g.entities.create(name!, type!);
    }
    const start = await instant();
    const knows = await g.relations.create("person:ann", "KNOWS", "person:bo");
    await g.relations.update(knows.id, { set_properties: { since: "2019" } });
    const works = await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    const edited = await instant();
    await g.relations.delete(knows.id);
    await g.entities.delete("company:acme");
    const end = await instant();
    const d = await g.diff(start, end);
    const pairs = (rs: { id: string; revision: number }[]) => rs.map((r) => [r.id, r.revision]);
    expect(pairs(d.relations_added)).toEqual(
      [
        [knows.id, 1],
        [works.id, 1],
      ].sort(),
    );
    expect(d.relations_revised.map((r) => [r.id, r.revision, r.properties])).toEqual([
      [knows.id, 2, { since: "2019" }],
    ]);
    expect(d.relations_deleted.map((t) => t.id).sort()).toEqual([knows.id, works.id].sort());
    expect(diffTimeline(d).map((e) => e.change)).toEqual([
      "relation_added",
      "relation_revised",
      "relation_added",
      "relation_deleted",
      "entity_deleted",
      "relation_deleted",
    ]);
    const before = await g.diff(start, edited);
    expect(pairs(before.relations_revised)).toEqual([[knows.id, 2]]);
    expect(before.relations_deleted).toEqual([]);
    const after = await g.diff(edited, end);
    expect([after.relations_added, after.relations_revised]).toEqual([[], []]);
    const bo = await g.diff(start, end, { entity: "person:bo" });
    expect(pairs([...bo.relations_added, ...bo.relations_revised])).toEqual([
      [knows.id, 1],
      [knows.id, 2],
    ]);
    const again = await g.relations.create("person:ann", "KNOWS", "person:bo", { properties: { since: "2025" } });
    expect(again.id).toBe(knows.id);
    await g.relations.update(again.id, { set_properties: { since: "2026" } });
    expect((await g.diff(start)).relations_revised.map((r) => r.changes)).toEqual([
      { since: { old: "2025", new: "2026" } },
      { since: { old: null, new: "2019" } },
    ]);
    const all = await g.diff(start);
    expect(all.relations_added.filter((r) => r.id === knows.id).map((r) => r.revision)).toEqual([1, 1]);
  });
  it("reports a preference retired by its opposite stance", async () => {
    const g = open();
    await g.entities.create("Jane", "Person");
    await g.entities.create("Postgres", "Tool");
    const old = await g.preferences.create("person:jane", "database", "tool:postgres");
    const start = await instant();
    const now = await g.preferences.create("person:jane", "database", "tool:postgres", { stance: "disinterest" });
    const end = await instant();
    const d = await g.diff(start, end);
    expect(d.preferences_retired.map((p) => [p.id, p.revision, p.invalidated_by])).toEqual([[old.id, 1, now.id]]);
    expect(d.preferences_added.map((p) => p.id)).toEqual([now.id]);
    const ended = d.preferences_retired[0]!.invalidated_known_at!;
    expect(diffTimeline(d).map((e) => [e.change, e.record.id, epochMicros(e.at)])).toEqual([
      ["preference_added", now.id, epochMicros(now.created_at)],
      ["preference_retired", old.id, epochMicros(ended)],
    ]);
    const postgres = await g.diff(start, end, { entity: "tool:postgres" });
    expect(postgres.preferences_retired.map((p) => p.id)).toEqual([old.id]);
    expect((await g.diff(start, end, { entity: "person:nobody" })).preferences_retired).toEqual([]);
    const first = await g.diff(start, end, { limit: 1 });
    const second = await g.diff(start, end, { cursor: first.next_cursor, limit: 1 });
    expect(second.preferences_retired.map((p) => p.id)).toEqual([old.id]);
    expect((await g.diff(end)).preferences_retired).toEqual([]);
    await g.preferences.create("person:jane", "database", "tool:postgres");
    const later = await g.diff(end);
    expect(later.preferences_retired.map((p) => p.id)).toEqual([now.id]);
    expect(later.preferences_revised.map((p) => [p.id, p.revision])).toEqual([[old.id, 2]]);
  });

  it("reports deleted, pruned, and deduped entities and relations", async () => {
    const g = open();
    for (const [name, type] of [
      ["Ann", "Person"],
      ["Bob", "Person"],
      ["Acme", "Company"],
      ["Old", "Temp"],
    ]) {
      await g.entities.create(name!, type!);
    }
    const works = await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    const knows = await g.relations.create("person:ann", "KNOWS", "person:bob");
    const likes = await g.relations.create("person:bob", "LIKES", "company:acme");
    for (const id of ["relation:x1", "relation:x2"]) {
      await g.relations.create("person:bob", "KNOWS", "company:acme", { id });
    }
    const start = await instant();
    await g.relations.delete(knows.id);
    await g.entities.delete("person:ann");
    await g.maintenance.prune({ older_than: start, types: ["Temp"], dry_run: false });
    await g.maintenance.prune({ older_than: start, relation_types: ["LIKES"], dry_run: false });
    await g.maintenance.dedupeRelations({ dry_run: false });
    const end = await instant();
    const d = await g.diff(start, end);
    expect(d.entities_deleted.map((t) => [t.id, t.kind, t.type, t.cause])).toEqual([
      ["person:ann", "entity", "Person", "delete"],
      ["temp:old", "entity", "Temp", "prune"],
    ]);
    expect(
      Object.fromEntries(d.relations_deleted.map((t) => [t.id, [t.cause, t.from_entity, t.type, t.to_entity]])),
    ).toEqual({
      [knows.id]: ["delete", "person:ann", "KNOWS", "person:bob"],
      [works.id]: ["delete", "person:ann", "WORKS_AT", "company:acme"],
      [likes.id]: ["prune", "person:bob", "LIKES", "company:acme"],
      "relation:x2": ["dedupe", "person:bob", "KNOWS", "company:acme"],
    });
    expect(d.limitations).toEqual([
      "Entity edits other than property changes are not visible.",
      "Event time corrections are not visible.",
    ]);
    const changes = diffTimeline(d).map((e) => e.change);
    expect([
      changes.filter((c) => c === "entity_deleted").length,
      changes.filter((c) => c === "relation_deleted").length,
    ]).toEqual([2, 4]);
    const bob = await g.diff(start, end, { entity: "person:bob" });
    expect(bob.entities_deleted).toEqual([]);
    expect(bob.relations_deleted.map((t) => t.id).sort()).toEqual([knows.id, likes.id, "relation:x2"].sort());
    const before = await g.diff(new Date(start.getTime() - 60_000), start);
    expect([before.entities_deleted, before.relations_deleted]).toEqual([[], []]);
  });
}
await forEachStore("graph diff", suite);

it("orders Bolt edge pages by relation id and revision", async () => {
  class Capture extends CypherPrimitives {
    query = "";
    protected async _run(query: string) {
      this.query = query;
      return { columns: [], rows: [], counters: {}, warnings: [] };
    }
  }
  const store = new Capture();
  await store.matchEdges("test", { from_label: "Entity", current_only: false, skip: 500, limit: 500 });
  expect(store.query).toContain("ORDER BY r.id, r.revision, from_e, to_e, t SKIP $skip LIMIT $limit");
});

it("orders document-backed edge pages by id and revision", async () => {
  const stores = [new KuzuStore(":memory:"), new HydraDBStore("bolt://localhost:17687", { auth: ["neo4j", "test"] })];
  for (const store of stores) {
    const capture = vi.spyOn(store as unknown as { _run: (query: string) => Promise<unknown> }, "_run");
    capture.mockResolvedValue({ columns: [], rows: [], counters: {}, warnings: [] });
    try {
      await store.matchEdges("test", { from_label: "Entity", skip: 500, limit: 500 });
      const query = capture.mock.calls.at(-1)![0];
      if (store instanceof KuzuStore) {
        expect(query).toContain("ORDER BY r.sid, r.revision, a.id, b.id, r.etype SKIP 500 LIMIT 500");
      } else {
        expect(query).toContain("ORDER BY r.`k_RELATES_Entity_");
        expect(query).toContain("SKIP $skip LIMIT $limit");
      }
    } finally {
      capture.mockRestore();
      await store.close();
    }
  }
});
