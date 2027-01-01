import { expect, it, vi } from "vitest";

import {
  ConflictError,
  type InsertWarning,
  type Preference,
  preferenceId,
  type SelfGraph,
  ValidationError,
} from "../src/index.js";
import { recheckValueChanges } from "../src/ops.js";
import { forEachStore, freshGraphs, type StoreSpec, storeCalls } from "./helpers.js";

const codes = (pref: { warnings: { code: string }[] }) => pref.warnings.map((w) => w.code);

async function seed(g: SelfGraph): Promise<void> {
  await g.entities.create("Soham", "Person");
  await g.entities.create("HydraDB", "Company");
  await g.entities.create("Neo4j", "Company");
}

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "ps");
  const stateStance = async (
    g: SelfGraph,
    source_id: string,
    stance: "preference" | "disinterest" = "preference",
    fields: { id?: string; key?: string; event_time?: string } = {},
  ) => {
    const pref = { subject_entity: "person:soham", key: "database", value_entity: "company:neo4j", stance, ...fields };
    const result = await g.insert.facts({ preferences: [pref] }, { source_id });
    return { pref: result.preferences[0]!, codes: codes(result) };
  };
  const currentIds = async (g: SelfGraph) => (await g.preferences.list("person:soham")).items.map((p) => p.id);

  const pref = { subject_entity: "person:soham", key: "database", value_entity: "company:neo4j" };
  const liked = { ...pref, stance: "preference" as const, event_time: "2020-01-01" };
  const avoided = { ...pref, stance: "disinterest" as const, event_time: "2024-06-01" };

  const mixed = [
    { date: "2024-06-01", stored: false },
    { date: "2099-01-01", stored: false },
    { date: "2022-01-01", stored: true },
  ].flatMap((row) => [false, true].map((reverse) => ({ ...row, reverse })));

  const moves = [
    { liked: 2010, avoided: 2014, shown: { 2012: "preference", 2016: "disinterest" } },
    { liked: 2020, avoided: 2014, shown: { 2014: "disinterest", 2016: "preference", 2021: "preference" } },
    { liked: 2020, avoided: 2017, shown: { 2016: "preference", 2018: "disinterest", 2021: "preference" } },
  ].flatMap((row) => [false, true].map((reverse) => ({ ...row, reverse })));

  it("supersedes a preference with its opposite stance and reasserts it when created again", async () => {
    const g = open();
    await seed(g);
    const liked = await g.preferences.create("person:soham", "database", "company:neo4j", {
      event_time: "2025-01-01",
    });
    const avoided = await g.preferences.create("person:soham", "database", "company:neo4j", { stance: "disinterest" });
    expect(codes(avoided)).toEqual(["preference_superseded"]);
    expect(avoided.warnings[0]!.message).toContain(liked.id);
    expect((await g.preferences.list("person:soham")).items.map((p) => p.id)).toEqual([avoided.id]);
    expect(await g.preferences.get(liked.id)).toBeNull();
    expect((await g.preferences.versions(liked.id))[0]!.invalidated_by).toBe(avoided.id);
    const now = (await g.retrieve("Soham")).context;
    expect(now).toContain("avoids Neo4j");
    expect(now).not.toContain("prefers Neo4j");
    expect((await g.retrieve("Soham", { as_of: "2025-06-01" })).context).toContain("prefers Neo4j");
    const update = g.preferences.update(liked.id, { strength: 0.5 });
    await expect(update).rejects.toBeInstanceOf(ValidationError);
    await expect(update).rejects.toMatchObject({ code: "preference_invalidated" });
    const again = await g.preferences.create("person:soham", "database", "company:neo4j");
    expect(again.revision).toBe(2);
    expect(codes(again)).toEqual(["preference_superseded"]);
    expect((await g.preferences.list("person:soham")).items.map((p) => p.id)).toEqual([liked.id]);
    await expect(g.preferences.create("person:soham", "database", "company:neo4j")).rejects.toBeInstanceOf(
      ConflictError,
    );
  });

  it("warns when a preference key gets a new value and keeps both current", async () => {
    const g = open();
    await seed(g);
    const first = await g.preferences.create("person:soham", "database", "company:neo4j");
    const second = await g.preferences.create("person:soham", "database", "company:hydradb");
    expect(codes(second)).toEqual(["preference_value_changed"]);
    expect(second.warnings[0]!.message).toContain(first.id);
    const ids = (await g.preferences.list("person:soham")).items.map((p) => p.id);
    expect(new Set(ids)).toEqual(new Set([first.id, second.id]));
    const other = await g.preferences.create("person:soham", "ide", "company:hydradb");
    const avoided = await g.preferences.create("person:soham", "database", "company:hydradb", {
      stance: "disinterest",
    });
    expect(other.warnings).toEqual([]);
    expect(codes(avoided)).toEqual(["preference_superseded"]);
  });

  it("warns only of values still current when a replaced source changes a preference value", async () => {
    const g = open();
    await seed(g);
    await g.entities.create("Kuzu", "Company");
    const old = { subject_entity: "person:soham", key: "database", value_entity: "company:neo4j" };
    const update = (text: string, value: string) =>
      g.insert.text(text, {
        source_id: "note:soham",
        facts: { preferences: [{ ...old, value_entity: value }] },
        replace_source: true,
      });
    await g.insert.text("note one", { source_id: "note:soham", facts: { preferences: [old] } });
    const changed = await update("note two", "company:hydradb");
    expect(changed.warnings.map((w) => w.code)).toEqual(["fact_retired_by_source"]);
    expect((await g.preferences.list("person:soham")).items.map((p) => p.value_entity)).toEqual(["company:hydradb"]);
    const kept = await g.preferences.create("person:soham", "database", "company:kuzu");
    const again = await update("note three", "company:neo4j");
    expect(again.warnings.map((w) => w.code).sort()).toEqual(["fact_retired_by_source", "preference_value_changed"]);
    const warning = again.warnings.find((w) => w.code === "preference_value_changed")!;
    expect(warning.message).toContain(kept.id);
    expect(warning.message).not.toContain(changed.preferences[0]!.id);
  });

  it("marks the current values of a changed preference as a conflict, newest first", async () => {
    const g = open();
    await seed(g);
    const newer = await g.preferences.create("person:soham", "database", "company:hydradb", {
      event_time: "2026-12-01",
    });
    const older = await g.preferences.create("person:soham", "database", "company:neo4j", { event_time: "2026-11-01" });
    await g.preferences.create("person:soham", "editor", "company:neo4j");
    const result = await g.retrieve("Soham");
    const marked = result.context_records.filter((r) => r.labels.includes("conflict")).map((r) => [r.id, r.text]);
    expect(marked).toEqual([
      [newer.id, "Soham prefers HydraDB (database, since 2026-12-01)"],
      [older.id, "Soham prefers Neo4j (database, since 2026-11-01)"],
    ]);
    expect(result.context).toContain(
      "GRAPH [conflict] [unsourced] | Soham prefers HydraDB (database, since 2026-12-01)",
    );
    expect(result.conflicts).toEqual([
      { endpoint: "person:soham", side: "from", type: "PREFERS:database", relations: [newer.id, older.id].sort() },
    ]);
    const past = await g.retrieve("Soham", { as_of: "2026-11-15" });
    expect(past.conflicts).toEqual([]);
    expect(past.context).toContain("Soham prefers Neo4j (database)");
    await g.preferences.create("person:soham", "ide", "company:hydradb", { event_time: "1960-01-01" });
    await g.preferences.create("person:soham", "ide", "company:neo4j", { event_time: "1965-01-01" });
    const lines = (await g.retrieve("Soham")).context_records.filter((r) => r.kind === "preference").map((r) => r.text);
    expect(lines.slice(0, 4).map((t) => t.split(" (")[1]!.slice(0, 3))).toEqual(["dat", "dat", "ide", "ide"]);
    expect(lines[2]).toContain("since 1965-01-01");
    expect(lines[3]).toContain("since 1960-01-01");
  });

  it("names the entity a preference is about in retrieve", async () => {
    const g = open();
    await g.entities.create("Ana", "Person");
    await g.entities.create("bun", "Tool");
    await g.entities.create("Atlas", "Project");
    await g.preferences.create("person:ana", "manager", "tool:bun", { about_entity: "project:atlas" });
    expect((await g.retrieve("Ana")).context).toContain("Ana prefers bun (manager, about Atlas)");
  });

  it("seeds retrieve from decision text and preference keys written as facts", async () => {
    const g = open();
    for (const [name, type] of [
      ["Postgres", "Tool"],
      ["MySQL", "Tool"],
      ["Ana", "Person"],
      ["bun", "Tool"],
    ] as const)
      await g.entities.create(name, type);
    await g.insert.facts({
      decisions: [
        {
          title: "Use Postgres for billing",
          rationale: "The billing team already runs it.",
          outcome_entity: "tool:postgres",
          alternative_entities: ["tool:mysql"],
        },
      ],
      preferences: [{ subject_entity: "person:ana", key: "package_manager", value_entity: "tool:bun" }],
    });
    const billing = await g.retrieve("what did we decide for billing");
    expect(billing.reason).toBeNull();
    expect(billing.context).toContain("Decision: Use Postgres for billing");
    const manager = await g.retrieve("what package manager");
    expect(manager.reason).toBeNull();
    expect(manager.context).toContain("Ana prefers bun (package_manager)");
    const report = await g.checkAnswerable("what did we decide for billing");
    expect(report.missing).not.toContain("billing");
    expect(report.verdict).not.toBe("not_answerable");
  });

  it("matches decision terms only for visible decisions in checkAnswerable", async () => {
    const g = open();
    const question = "What did we decide about billing?";
    await g.decisions.create("Use Postgres for billing", { event_time: "2099-01-01" });
    expect((await g.checkAnswerable(question)).missing).toEqual(["decide", "billing"]);
    expect((await g.checkAnswerable(question, { as_of: "2099-01-01" })).verdict).toBe("answerable");

    const current = await g.decisions.create("Pick a database", { rationale: "Postgres runs billing reliably" });
    for (const text of [question, "What is the billing decision?", "What was decided about billing?"]) {
      const report = await g.checkAnswerable(text);
      expect([report.verdict, report.missing]).toEqual(["answerable", []]);
      expect(report.terms.filter((t) => t.status === "type").map((t) => t.matches)).toEqual([["Decision"]]);
    }
    const terms = ["DECIDED", "decisions", "indecision", "shipping decision"];
    expect((await g.checkAnswerable("x", { terms })).missing).toEqual(["indecision", "shipping decision"]);
    expect((await g.checkAnswerable("What did we decide about shipping?")).missing).toEqual(["shipping"]);
    await g.decisions.delete(current.id);
    expect((await g.checkAnswerable(question)).missing).toEqual(["decide", "billing"]);
  });

  it("collects unlinked decisions and skips records not yet in effect when seeding from records", async () => {
    const g = open();
    await g.entities.create("Ana", "Person");
    await g.entities.create("bun", "Tool");
    await g.insert.facts({ decisions: [{ title: "Deploy on Fridays" }] });
    expect((await g.retrieve("deploy fridays")).context).toContain("Decision: Deploy on Fridays");
    const later = { subject_entity: "person:ana", key: "package_manager", value_entity: "tool:bun" };
    await g.insert.facts({ preferences: [{ ...later, event_time: "2099-01-01" }] });
    await g.insert.facts({ decisions: [{ title: "Move billing", event_time: "2099-01-01" }] });
    expect((await g.retrieve("what package manager")).reason).toBe("no_seeds_matched");
    expect((await g.checkAnswerable("what about billing")).missing).toContain("billing");
  });

  it("reads a decision summary when seeding from records and in checkAnswerable", async () => {
    const g = open();
    await g.insert.facts({ decisions: [{ title: "Pick a DB", summary: "Postgres runs billing" }] });
    expect((await g.retrieve("billing")).context).toContain("Decision: Pick a DB; summary Postgres runs billing");
    expect((await g.checkAnswerable("billing")).verdict).toBe("answerable");
  });

  it("skips a stem most decisions hold and stops at k when seeding from records", async () => {
    const g = open();
    await g.entities.create("Postgres", "Tool");
    const common = Array.from({ length: 40 }, (_, i) => ({
      title: `Topic ${i}`,
      rationale: "We decided this in the weekly sync.",
    }));
    await g.insert.facts({
      decisions: [...common, { title: "Use Postgres for billing", outcome_entity: "tool:postgres" }],
    });
    const result = await g.retrieve("what did we decide about Postgres");
    expect(result.context_records.filter((r) => r.kind === "decision").map((r) => r.text)).toEqual([
      "Decision: Use Postgres for billing; outcome Postgres",
    ]);
    const sync = await g.retrieve("weekly sync", { k: 3 });
    expect(sync.context_records.filter((r) => r.kind === "decision")).toHaveLength(3);
  });

  it("sorts a newer value from insert facts above an older value from a note", async () => {
    const g = open();
    await seed(g);
    const noted = { subject_entity: "person:soham", key: "database", value_entity: "company:neo4j" };
    await g.insert.text("note", { source_id: "note:soham", facts: { preferences: [noted] }, event_time: "2026-11-01" });
    await g.insert.facts({ preferences: [{ ...noted, value_entity: "company:hydradb", event_time: "2026-12-01" }] });
    const lines = (await g.retrieve("Soham")).context_records
      .filter((r) => r.kind === "preference")
      .map((r) => [r.text, r.labels]);
    expect(lines).toEqual([
      ["Soham prefers HydraDB (database, since 2026-12-01)", ["conflict", "unsourced"]],
      ["Soham prefers Neo4j (database, since 2026-11-01)", ["conflict"]],
    ]);
  });

  it("does not mark a value that replaced another as a conflict over a range", async () => {
    const g = open();
    await seed(g);
    const old = { subject_entity: "person:soham", key: "database", value_entity: "company:neo4j" };
    await g.insert.text("v1", { source_id: "note:s", facts: { preferences: [old] }, event_time: "2026-01-01" });
    const changed = await g.insert.text("v2", {
      source_id: "note:s",
      facts: { preferences: [{ ...old, value_entity: "company:hydradb", id: "preference:soham db choice" }] },
      event_time: "2026-02-01",
      replace_source: true,
    });
    expect(changed.warnings.map((w) => w.code)).toEqual(["fact_retired_by_source"]);
    const ranged = await g.retrieve("Soham", { valid_from: "2026-01-01", valid_to: "2026-03-01" });
    expect(ranged.context).toContain("Soham prefers Neo4j (database)");
    expect(ranged.conflicts).toEqual([]);
  });

  it("supersedes an opposite stance on insert and warns once", async () => {
    const g = open();
    await seed(g);
    const pref = { subject_entity: "person:soham", key: "database", value_entity: "company:neo4j" };
    const liked = (await g.insert.facts({ preferences: [pref] })).preferences[0]!;
    const flipped = { preferences: [{ ...pref, stance: "disinterest" as const }] };
    const result = await g.insert.facts(flipped);
    expect(codes(result)).toEqual(["preference_superseded"]);
    expect((await g.preferences.list("person:soham")).items.map((p) => p.id)).toEqual([result.preferences[0]!.id]);
    expect(await g.preferences.get(liked.id)).toBeNull();
    expect((await g.insert.facts(flipped)).warnings).toEqual([]);
  });

  it("makes a retired stance current when a new source states it, and not when an old one does", async () => {
    const g = open();
    await seed(g);
    const liked = (await stateStance(g, "mon")).pref;
    const avoided = (await stateStance(g, "tue", "disinterest")).pref;
    const replayed = await stateStance(g, "mon");
    expect([replayed.codes, replayed.pref.is_current]).toEqual([[], false]);
    const again = await stateStance(g, "wed");
    expect(again.codes).toEqual(["preference_superseded"]);
    expect([again.pref.id, again.pref.revision]).toEqual([liked.id, 2]);
    for (const [source, stance] of [
      ["mon", "preference"],
      ["tue", "disinterest"],
      ["wed", "preference"],
    ] as const) {
      expect((await stateStance(g, source, stance)).codes).toEqual([]);
    }
    expect(await currentIds(g)).toEqual([liked.id]);
    expect((await g.preferences.versions(liked.id)).map((p) => p.revision)).toEqual([2, 1]);
    expect((await g.preferences.versions(avoided.id)).map((p) => p.revision)).toEqual([1]);
    const later = (await stateStance(g, "mon", "preference", { key: "ide" })).pref;
    await stateStance(g, "tue", "disinterest", { key: "ide", event_time: "2999-01-01" });
    expect((await stateStance(g, "wed", "preference", { key: "ide" })).codes).toEqual([]);
    expect(await g.preferences.versions(later.id)).toHaveLength(1);
  });

  it("brings back the opposite stance still stated, from its own start, when a preference is deleted", async () => {
    const g = open();
    await seed(g);
    const liked = (await stateStance(g, "a", "preference", { event_time: "2020-01-01" })).pref;
    const avoided = (await stateStance(g, "b", "disinterest", { event_time: "2022-01-01" })).pref;
    expect((await g.preferences.delete(avoided.id)).deleted_preference_versions).toBe(1);
    const [back] = (await g.preferences.list("person:soham")).items;
    expect([back!.id, back!.revision, back!.event_time]).toEqual([liked.id, 2, liked.event_time]);
    expect((await g.retrieve("Soham", { as_of: "2023-01-01" })).context).toContain("prefers Neo4j");
    const first = (await stateStance(g, "b", "disinterest", { event_time: "2022-01-01" })).pref;
    const other = { id: "preference:other", event_time: "2023-01-01" };
    const second = (await stateStance(g, "c", "disinterest", other)).pref;
    await g.preferences.delete(first.id);
    expect(await currentIds(g)).toEqual([second.id]);
    await g.preferences.delete(second.id);
    expect(await currentIds(g)).toEqual([liked.id]);
    const made = await g.preferences.create("person:soham", "ide", "company:neo4j");
    const flipped = await g.preferences.create("person:soham", "ide", "company:neo4j", { stance: "disinterest" });
    await g.preferences.delete(flipped.id);
    expect((await g.preferences.get(made.id))!.is_current).toBe(true);
  });

  it.each([undefined, "2021-01-01"])(
    "makes a stance whose rival was deleted current once a note states it (event_time %s)",
    async (event_time) => {
      const g = open();
      await seed(g);
      const liked = (await stateStance(g, "a")).pref;
      const avoided = (await stateStance(g, "b", "disinterest")).pref;
      await g.sources.retire("a");
      await g.preferences.delete(avoided.id);
      expect(await currentIds(g)).toEqual([]);
      const stated = await stateStance(g, "c", "preference", event_time ? { event_time } : {});
      expect([stated.pref.id, stated.codes]).toEqual([liked.id, []]);
      expect(await currentIds(g)).toEqual([liked.id]);
    },
  );

  it("reasserts a superseded preference on a changed insert from now, not its old event time", async () => {
    const g = open();
    await seed(g);
    const pref = { subject_entity: "person:soham", key: "database", value_entity: "company:neo4j" };
    await g.insert.facts({ preferences: [{ ...pref, event_time: "2025-01-01" }] });
    await g.insert.facts({ preferences: [{ ...pref, stance: "disinterest" as const, event_time: "2025-06-01" }] });
    const again = await g.insert.facts({ preferences: [{ ...pref, strength: 0.9 }] });
    expect(codes(again)).toEqual(["preference_superseded"]);
    expect(again.preferences[0]!.is_current).toBe(true);
    const context = (await g.retrieve("Soham", { as_of: "2025-09-01" })).context;
    expect(context).toContain("avoids Neo4j");
    expect(context).not.toContain("prefers Neo4j");
  });

  it("writes no revisions or warnings on replayed preference inserts and keeps both stances on a merge", async () => {
    const g = open();
    await seed(g);
    const pref = { subject_entity: "person:soham", key: "database", value_entity: "company:neo4j" };
    const liked = { preferences: [{ ...pref, event_time: "2025-01-01" }] };
    const avoided = { preferences: [{ ...pref, stance: "disinterest" as const, event_time: "2025-06-01" }] };
    await g.insert.facts(liked);
    const newest = (await g.insert.facts(avoided)).preferences[0]!;
    for (let i = 0; i < 2; i++) {
      const stale = await g.insert.facts(liked);
      expect(stale.warnings).toEqual([]);
      expect(stale.preferences[0]!.is_current).toBe(false);
      expect((await g.insert.facts(avoided)).warnings).toEqual([]);
    }
    expect((await g.preferences.list("person:soham")).items.map((p) => p.id)).toEqual([newest.id]);
    const both = {
      preferences: [
        { ...pref, key: "ide" },
        { ...pref, key: "ide", stance: "disinterest" as const },
      ],
    };
    for (let i = 0; i < 3; i++) {
      const result = await g.insert.facts(both);
      expect(result.warnings).toEqual([]);
      expect(result.preferences.map((p) => [p.stance, p.revision, p.is_current])).toEqual([["disinterest", 1, true]]);
    }
    const aura = (await g.entities.create("Neo4j Aura", "Company")).id;
    const chosen = await g.preferences.create("person:soham", "editor", "company:neo4j");
    const refused = await g.preferences.create("person:soham", "editor", aura, { stance: "disinterest" });
    const merged = await g.entities.merge("company:neo4j", aura);
    expect(codes(merged)).toEqual(["entity_merged", "contradiction"]);
    const editor = async () => (await g.preferences.list("person:soham")).items.filter((p) => p.key === "editor");
    expect(new Set((await editor()).map((p) => p.stance))).toEqual(new Set(["preference", "disinterest"]));
    await g.entities.unmerge(merged.merges[0]!.id);
    expect(new Set((await editor()).map((p) => p.id))).toEqual(new Set([chosen.id, refused.id]));
  });

  it.each([false, true])("one insert keeps both dated stances in input order, reversed %s", async (reverse) => {
    const g = open();
    await seed(g);
    await g.preferences.create("person:soham", "database", "company:hydradb");
    const other = { ...avoided, key: "Database" };
    const preferences = reverse ? [other, liked] : [liked, other];
    const result = await g.insert.facts({ preferences });
    expect(result.preferences.map((p) => p.stance)).toEqual(preferences.map((p) => p.stance));
    expect(codes(result)).toEqual(["preference_superseded"]);
    const old = result.preferences[reverse ? 1 : 0]!;
    const current = result.preferences[reverse ? 0 : 1]!;
    expect(current.is_current).toBe(true);
    expect(old).toMatchObject({ is_current: false, invalidated_by: current.id, invalidated_at: current.event_time });
    expect(await g.preferences.versions(old.id)).toMatchObject([
      { is_current: false, invalidated_by: current.id, invalidated_at: current.event_time },
    ]);
    for (const [as_of, visible, hidden] of [
      ["2021-01-01", old, current],
      ["2025-01-01", current, old],
    ] as const) {
      expect(await g.preferences.get(visible.id, { as_of })).not.toBeNull();
      expect(await g.preferences.get(hidden.id, { as_of })).toBeNull();
    }
    const replay = await g.insert.facts({ preferences });
    expect(replay.warnings).toEqual([]);
    expect(replay.preferences.map((p) => p.revision)).toEqual([1, 1]);
  });

  it.each(mixed)("one insert settles an undated stance with %j", async ({ date, stored, reverse }) => {
    const g = open();
    await seed(g);
    if (stored) await g.insert.facts({ preferences: [liked] });
    const dated = { ...avoided, event_time: date };
    const preferences = reverse ? [dated, pref] : [pref, dated];
    const result = await g.insert.facts({ preferences });
    expect(codes(result)).toEqual(["preference_superseded"]);
    expect((await g.preferences.list("person:soham")).items.map((p) => p.stance)).toEqual([
      stored ? "disinterest" : "preference",
    ]);
    if (stored || date === "2099-01-01") {
      const avoidedId = result.preferences[reverse ? 0 : 1]!.id;
      expect(await g.preferences.get(avoidedId, { as_of: date })).not.toBeNull();
    } else {
      expect(result.preferences.filter((p) => p.is_current).map((p) => p.stance)).toEqual(["preference"]);
    }
    const replay = await g.insert.facts({ preferences });
    expect(replay.warnings).toEqual([]);
    expect(replay.preferences.map((p) => p.revision)).toEqual([1, 1]);
  });

  it("one insert breaks only folded time ties by last position", async () => {
    const g = open();
    await seed(g);
    const undated = { ...pref, stance: "disinterest" as const };
    for (const [key, batch, event_time, expected] of [
      ["same", [{ ...pref, event_time: avoided.event_time }, avoided], undefined, "disinterest"],
      ["default", [pref, avoided], "2024-05-31T20:00:00-04:00", "disinterest"],
      ["none", [pref, undated], undefined, "disinterest"],
      ["last", [pref, undated, pref], undefined, "preference"],
      ["folded", [liked, avoided, pref], undefined, "disinterest"],
    ] as const) {
      const preferences = batch.map((p) => ({ ...p, key }));
      const result = await g.insert.facts({ preferences }, { event_time });
      expect((await g.preferences.list("person:soham", { key })).items.map((p) => p.stance)).toEqual([expected]);
      expect(codes(result)).toEqual(key === "folded" ? ["preference_superseded"] : []);
      if (key !== "folded") expect(result.preferences.map((p) => p.stance)).toEqual([expected]);
      const replay = await g.insert.facts({ preferences }, { event_time });
      expect(replay.warnings).toEqual([]);
      expect(replay.preferences.every((p) => p.revision === 1)).toBe(true);
    }
  });

  it.each(moves)("one insert ranks a stored stance by the time it moves to, %j", async (move) => {
    const g = open();
    await seed(g);
    await g.insert.facts({ preferences: [{ ...pref, event_time: "2015-01-01" }] });
    const batch = [
      { ...liked, event_time: `${move.liked}-01-01` },
      { ...avoided, event_time: `${move.avoided}-01-01` },
    ];
    const preferences = move.reverse ? batch.reverse() : batch;
    const result = await g.insert.facts({ preferences });
    const current = result.preferences.filter((p) => p.is_current);
    expect(current.map((p) => p.stance)).toEqual([move.liked > move.avoided ? "preference" : "disinterest"]);
    expect(await currentIds(g)).toEqual(current.map((p) => p.id));
    for (const [year, stance] of Object.entries(move.shown)) {
      const seen = [];
      for (const p of result.preferences)
        if (await g.preferences.get(p.id, { as_of: `${year}-06-01` })) seen.push(p.stance);
      expect(seen).toEqual([stance]);
    }
    const replay = await g.insert.facts({ preferences });
    expect(replay.warnings).toEqual([]);
    expect(replay.preferences.map((p) => p.revision)).toEqual(result.preferences.map((p) => p.revision));
  });

  it("one insert gives a tie to the last stance when it moves a stored one back", async () => {
    const g = open();
    await seed(g);
    for (const [key, reverse] of [
      ["listed", false],
      ["reversed", true],
    ] as const) {
      await g.insert.facts({ preferences: [{ ...pref, key, event_time: "2015-01-01" }] });
      const batch = [liked, avoided].map((p) => ({ ...p, key, event_time: "2014-01-01" }));
      const preferences = reverse ? batch.reverse() : batch;
      const last = (await g.insert.facts({ preferences })).preferences.at(-1)!;
      expect(last).toMatchObject({ is_current: true, stance: preferences.at(-1)!.stance });
      const listed = (await g.preferences.list("person:soham", { key })).items;
      expect(listed.map((p) => [p.id, p.revision])).toEqual([[last.id, last.revision]]);
      expect((await g.insert.facts({ preferences })).warnings).toEqual([]);
    }
  });

  it("one insert rechecks value warnings with one look and the same reads for any number", async () => {
    const reads: number[] = [];
    let found: InsertWarning[] = [];
    let g = open();
    for (const size of [8, 24]) {
      g = open();
      const tools = Array.from({ length: size + 1 }, (_, i) => ({ type: "Tool", name: `T${i}` }));
      await g.insert.facts({ entities: [{ type: "Person", name: "Ann" }, ...tools] });
      const slots = Array.from({ length: size }, (_, i) => ({ subject_entity: "person:ann", key: `k${i}` }));
      await g.insert.facts({ preferences: slots.map((slot) => ({ ...slot, value_entity: `tool:t${size}` })) });
      const preferences = slots.flatMap((slot, i) => [
        { ...slot, value_entity: `tool:t${i}`, stance: "disinterest" as const, event_time: "2020-01-01" },
        { ...slot, value_entity: `tool:t${i}`, stance: "preference" as const, event_time: "2024-01-01" },
      ]);
      const calls = await storeCalls(g, async () => {
        found = (await g.insert.facts({ preferences })).warnings;
      });
      reads.push(calls.filter(([name]) => name === "matchEdges").length);
      for (const code of ["preference_superseded", "preference_value_changed"])
        expect(found.filter((w) => w.code === code)).toHaveLength(size);
    }
    expect(reads[0]).toBeGreaterThan(0);
    expect(reads[0]).toBe(reads[1]);
    const look = vi.fn(() => "preference:seen");
    const seen = Object.defineProperty({}, "id", { get: look }) as Preference;
    const superseded = found.filter((w) => w.code === "preference_superseded");
    expect(await recheckValueChanges(g.store, "ns", [seen], superseded)).toEqual(superseded);
    expect(look).toHaveBeenCalledTimes(1);
  });

  it("one insert replacing a source keeps the older stance for delete", async () => {
    const g = open();
    await seed(g);
    const old = await g.insert.text("old", { source_id: "note", facts: { preferences: [liked] } });
    const replace = () =>
      g.insert.text("new", { source_id: "note", replace_source: true, facts: { preferences: [avoided, liked] } });
    const result = await replace();
    expect(result.preferences.filter((p) => p.is_current).map((p) => p.stance)).toEqual(["disinterest"]);
    expect((await replace()).warnings).toEqual([]);
    for (const p of result.preferences) expect(await g.preferences.versions(p.id)).toHaveLength(1);
    await g.preferences.delete(result.preferences[0]!.id);
    expect(await currentIds(g)).toEqual([old.preferences[0]!.id]);
  });

  it("writes an older opposite stance that arrives late as history and keeps the newer one current", async () => {
    const g = open();
    await seed(g);
    const pref = { subject_entity: "person:soham", key: "database", value_entity: "company:neo4j" };
    const avoided = await g.insert.facts({
      preferences: [{ ...pref, stance: "disinterest" as const, event_time: "2026-06-01" }],
    });
    const late = await g.insert.facts({ preferences: [{ ...pref, event_time: "2025-01-01" }] });
    const newest = avoided.preferences[0]!;
    const liked = late.preferences[0]!;
    expect(codes(late)).toEqual(["preference_superseded"]);
    expect(late.warnings[0]!.message.startsWith(`preference ${liked.id} was superseded by ${newest.id}`)).toBe(true);
    expect(liked.is_current).toBe(false);
    expect(liked.invalidated_by).toBe(newest.id);
    expect(liked.invalidated_at).toEqual(newest.event_time);
    expect((await g.preferences.list("person:soham")).items.map((p) => p.id)).toEqual([newest.id]);
    expect((await g.retrieve("Soham", { as_of: "2026-09-01" })).context).toContain("avoids Neo4j");
    const early = (await g.retrieve("Soham", { as_of: "2025-06-01" })).context;
    expect(early).toContain("prefers Neo4j");
    expect(early).not.toContain("avoids Neo4j");
    const created = await g.preferences.create("person:soham", "ide", "company:neo4j", { event_time: "2026-06-01" });
    const older = await g.preferences.create("person:soham", "ide", "company:neo4j", {
      stance: "disinterest",
      event_time: "2025-01-01",
    });
    expect(older.is_current).toBe(false);
    expect(older.invalidated_by).toBe(created.id);
    expect(codes(older)).toEqual(["preference_superseded"]);
  });

  it("treats preference keys that differ only in case as one key", async () => {
    const g = open();
    await seed(g);
    const liked = await g.preferences.create("person:soham", "Database", "company:neo4j");
    const avoided = await g.preferences.create("person:soham", "DATABASE", "company:neo4j", { stance: "disinterest" });
    expect([liked.key, avoided.key]).toEqual(["database", "database"]);
    expect(codes(avoided)).toEqual(["preference_superseded"]);
    for (const key of ["database", "Database", "DATABASE"]) {
      expect((await g.preferences.list("person:soham", { key })).items.map((p) => p.id)).toEqual([avoided.id]);
    }
    const flipped = { subject_entity: "person:soham", key: "dataBase", value_entity: "company:neo4j", strength: 0.9 };
    const result = await g.insert.facts({ preferences: [flipped] });
    expect(result.preferences[0]!.id).toBe(liked.id);
    expect(result.warnings.map((w) => w.code)).toEqual(["preference_superseded"]);
    expect(preferenceId("person:soham", "preference", "DATABASE", "company:neo4j")).toBe(liked.id);
  });

  it("correct moves a preference start and resettles the opposite stance", async () => {
    const g = open();
    await seed(g);
    const liked = await g.preferences.create("person:soham", "database", "company:neo4j", {
      event_time: "2020-01-01",
    });
    const avoided = await g.preferences.create("person:soham", "database", "company:neo4j", {
      stance: "disinterest",
      event_time: "2022-01-01",
    });
    const context = async (as_of: string) => (await g.retrieve("Soham", { as_of })).context;
    const fixed = await g.preferences.correct(avoided.id, { event_time: "2025-01-01" });
    expect([fixed.preference.is_current, fixed.changed, fixed.preference.corrections.length]).toEqual([
      true,
      [liked.id],
      1,
    ]);
    expect(await context("2023-06-01")).toContain("prefers Neo4j");
    expect(await context("2026-06-01")).toContain("avoids Neo4j");
    const early = await g.preferences.correct(avoided.id, { event_time: "2019-01-01" });
    expect([early.preference.is_current, early.changed]).toEqual([false, [liked.id, avoided.id].sort()]);
    expect((await g.preferences.get(liked.id))!.is_current).toBe(true);
    expect(await context("2021-06-01")).toContain("prefers Neo4j");
    await expect(g.preferences.correct(avoided.id, { event_time: "2018-01-01" })).rejects.toMatchObject({
      code: "preference_invalidated",
    });
  });

  it("correct resettles an opposite stance with custom ids", async () => {
    const g = open();
    await seed(g);
    const args = ["person:soham", "database", "company:neo4j"] as const;
    const liked = await g.preferences.create(...args, { id: "preference:survey", event_time: "2020-01-01" });
    const avoided = await g.preferences.create(...args, {
      id: "preference:review",
      stance: "disinterest",
      event_time: "2022-01-01",
    });
    const later = await g.preferences.correct(avoided.id, { event_time: "2025-01-01" });
    expect(later.changed).toEqual([liked.id]);
    const repeated = await g.preferences.correct(avoided.id, { event_time: "2025-01-01" });
    expect([repeated.changed, repeated.preference]).toEqual([[], later.preference]);
    expect((await g.retrieve("Soham", { as_of: "2023-06-01" })).context).toContain("prefers Neo4j");
    const early = await g.preferences.correct(avoided.id, { event_time: "2019-01-01" });
    expect(early.changed).toEqual([liked.id, avoided.id].sort());
    expect(early.preference.invalidated_by).toBe(liked.id);
    expect(early.preference.invalidated_at!.getUTCFullYear()).toBe(2020);
    expect((await g.preferences.get(liked.id))!.is_current).toBe(true);
    expect(await g.preferences.get(avoided.id)).toBeNull();
  });

  it("correct resettles all matching rivals without reviving other preferences", async () => {
    const g = open();
    await seed(g);
    const args = ["person:soham", "database", "company:neo4j"] as const;
    const sourced = {
      id: "preference:withdrawn",
      subject_entity: args[0],
      key: args[1],
      value_entity: args[2],
      event_time: "2018-01-01",
    };
    await g.insert.facts({ preferences: [sourced] }, { source_id: "old-survey" });
    await g.sources.retire("old-survey", { at: "2019-01-01" });
    const withdrawn = (await g.preferences.versions(sourced.id))[0]!;
    const first = await g.preferences.create(...args, { id: "preference:z-first", event_time: "2020-01-01" });
    const second = await g.preferences.create(...args, { event_time: "2021-01-01" });
    const third = await g.preferences.create(...args, { id: "preference:a-later", event_time: "2021-06-01" });
    const otherKey = await g.preferences.create(args[0], "editor", args[2], { event_time: "2020-01-01" });
    const otherValue = await g.preferences.create(args[0], args[1], "company:hydradb", { event_time: "2020-01-01" });
    await g.entities.create("Ann", "Person");
    const otherSubject = await g.preferences.create("person:ann", args[1], args[2], { event_time: "2020-01-01" });
    const avoided = await g.preferences.create(...args, { stance: "disinterest", event_time: "2022-01-01" });

    const fixed = await g.preferences.correct(avoided.id, { event_time: "2019-06-01" });
    expect(fixed.changed).toEqual([first.id, second.id, third.id, avoided.id].sort());
    expect([fixed.preference.invalidated_by, fixed.preference.invalidated_at!.getUTCFullYear()]).toEqual([
      first.id,
      2020,
    ]);
    expect(await g.preferences.get(avoided.id)).toBeNull();
    for (const item of [first, second, third, otherKey, otherValue, otherSubject]) {
      expect((await g.preferences.get(item.id))!.is_current).toBe(true);
    }
    expect((await g.preferences.versions(withdrawn.id))[0]).toEqual(withdrawn);
    const context = (await g.retrieve("Soham", { as_of: "2023-01-01" })).context;
    expect(context).toContain("prefers Neo4j");
    expect(context).not.toContain("avoids Neo4j");
  });

  it("an insert that restates a corrected preference start keeps the correction", async () => {
    const g = open();
    await seed(g);
    const state = async (start: string, fields = {}) => {
      const row = { subject_entity: "person:soham", key: "database", value_entity: "company:neo4j", ...fields };
      return (await g.insert.facts({ preferences: [{ ...row, event_time: start }] })).preferences[0]!;
    };
    const liked = await state("2022-01-01");
    const fixed = (await g.preferences.correct(liked.id, { event_time: "2025-01-01" })).preference.event_time;
    const again = await state("2022-01-01");
    expect([again.revision, again.event_time, again.outcome]).toEqual([1, fixed, "unchanged"]);
    const stronger = await state("2022-01-01", { strength: 0.9 });
    expect([stronger.revision, stronger.event_time]).toEqual([2, fixed]);
    expect((await state("2022-01-01")).revision).toBe(2);
    expect((await state("2023-01-01")).event_time!.getUTCFullYear()).toBe(2023);
  });

  it.runIf(!spec.transactional)(
    "correct again with the same time finishes a preference cut after retiring it before its rival",
    async () => {
      const g = open();
      await seed(g);
      const liked = await g.preferences.create("person:soham", "database", "company:neo4j", {
        event_time: "2020-01-01",
      });
      const avoided = await g.preferences.create("person:soham", "database", "company:neo4j", {
        stance: "disinterest",
        event_time: "2022-01-01",
      });
      const original = g.store.createEdges.bind(g.store);
      let calls = 0;
      const spy = vi.spyOn(g.store, "createEdges").mockImplementation(async (ns, from, to, rows) => {
        calls += 1;
        if (calls !== 2) return original(ns, from, to, rows);
        await original(
          ns,
          from,
          to,
          rows.filter((r) => r[3].is_current === false),
        );
        throw new Error("dropped");
      });
      await expect(g.preferences.correct(avoided.id, { event_time: "2019-01-01" })).rejects.toThrow("dropped");
      spy.mockRestore();
      expect([await g.preferences.get(liked.id), await g.preferences.get(avoided.id)]).toEqual([null, null]);
      const retry = await g.preferences.correct(avoided.id, { event_time: "2019-01-01" });
      expect([retry.preference.is_current, retry.changed]).toEqual([false, [liked.id, avoided.id].sort()]);
      expect((await g.preferences.get(liked.id))!.is_current).toBe(true);
      expect((await g.retrieve("Soham", { as_of: "2023-06-01" })).context).toContain("prefers Neo4j");
    },
  );

  it.runIf(!spec.transactional)("correct same time finishes an interrupted multi-rival correction", async () => {
    const g = open();
    await seed(g);
    const args = ["person:soham", "database", "company:neo4j"] as const;
    const first = await g.preferences.create(...args, { id: "preference:first", event_time: "2020-01-01" });
    const second = await g.preferences.create(...args, { id: "preference:second", event_time: "2021-01-01" });
    const avoided = await g.preferences.create(...args, { stance: "disinterest", event_time: "2022-01-01" });
    const original = g.store.createEdges.bind(g.store);
    let calls = 0;
    const spy = vi.spyOn(g.store, "createEdges").mockImplementation(async (ns, from, to, rows) => {
      calls += 1;
      if (calls !== 2) return original(ns, from, to, rows);
      await original(
        ns,
        from,
        to,
        rows.filter((r) => r[3].is_current === false || r[3].id === first.id),
      );
      throw new Error("dropped");
    });
    await expect(g.preferences.correct(avoided.id, { event_time: "2019-01-01" })).rejects.toThrow("dropped");
    spy.mockRestore();
    expect((await g.preferences.get(first.id))!.is_current).toBe(true);
    expect(await g.preferences.get(second.id)).toBeNull();
    await expect(g.preferences.correct(avoided.id, { event_time: "2018-01-01" })).rejects.toMatchObject({
      code: "preference_invalidated",
    });
    const retry = await g.preferences.correct(avoided.id, { event_time: "2019-01-01" });
    expect(retry.changed).toEqual([second.id]);
    expect(retry.preference.invalidated_by).toBe(first.id);
    expect((await g.preferences.get(second.id))!.is_current).toBe(true);
    expect(await g.preferences.versions(first.id)).toHaveLength(2);
  });

  it("correct sets a decision time and needs one", async () => {
    const g = open();
    await seed(g);
    const trace = await g.decisions.create("Pick a database", { event_time: "2022-01-01" });
    const fixed = await g.decisions.correct(trace.id, { event_time: "2021-01-01" });
    expect(fixed.event_time!.getUTCFullYear()).toBe(2021);
    await expect(g.decisions.correct(trace.id, { event_time: null as never })).rejects.toMatchObject({
      message: expect.stringContaining("needs event_time"),
      field: "event_time",
    });
  });

  it("writes many preferences together as it writes them one at a time", async () => {
    const wants = (i: number, key: string, value: number, fields: object = {}) => {
      const ends = { subject_entity: `person:p${i}`, key, value_entity: `person:p${value}` };
      return { ...ends, stance: "preference" as "preference" | "disinterest", ...fields };
    };
    const range = (size: number) => Array.from({ length: size }, (_, i) => i);
    const graph = async (size: number) => {
      const g = open();
      await g.insert.facts({ entities: range(size + 6).map((i) => ({ type: "Person", name: `P${i}` })) });
      const against = [1, 3].map((i) => wants(i, "peer", 5, { stance: "disinterest", event_time: `202${i}-01-01` }));
      await g.insert.facts({ preferences: [...range(size).map((i) => wants(i, "lead", i + 1)), ...against] });
      return g;
    };
    const batch = (size: number) => [
      ...range(size).map((i) => wants(i, "lead", i + 1, { strength: 0.5 })),
      ...range(size).map((i) => wants(i, "lead", i + 2, { about_entity: "person:p0" })),
      ...range(size).map((i) => wants(i, `topic${i}`, i + 3, { properties: { i } })),
    ];
    const peers = [1, 3].flatMap((i) => [4, 5].map((value) => wants(i, "peer", value, { event_time: "2022-01-01" })));
    const facts = [...batch(6), ...peers];
    const written = async (parts: (typeof facts)[]) => {
      const g = await graph(6);
      const warnings: string[] = [];
      for (const preferences of parts) {
        warnings.push(...(await g.insert.facts({ preferences })).warnings.map((w) => `${w.code} ${w.message}`));
      }
      const versions = [];
      for (const p of facts) {
        for (const v of await g.preferences.versions(preferenceId(p.subject_entity, p.stance, p.key, p.value_entity))) {
          const { id, revision, is_current, strength, about_entity, properties, invalidated_by } = v;
          versions.push({ id, revision, is_current, strength, about_entity, properties, invalidated_by });
        }
      }
      return { versions, warnings };
    };
    const together = await written([facts]);
    expect(together).toEqual(await written(facts.map((fact) => [fact])));
    expect(together.warnings.filter((w) => w.startsWith("preference_superseded"))).toHaveLength(2);
    const counts: number[] = [];
    for (const size of [8, 24]) {
      const g = await graph(size);
      counts.push((await storeCalls(g, () => g.insert.facts({ preferences: batch(size) }))).length);
    }
    expect(counts[0]).toBe(counts[1]);
  });

  it("ends an opposite stance where the restated one starts", async () => {
    const entities = [
      { type: "Team", name: "Core" },
      { type: "Tool", name: "Slack" },
    ];
    const [liked, avoided] = (["preference", "disinterest"] as const).map((s) =>
      preferenceId("team:core", s, "chat", "tool:slack"),
    ) as [string, string];
    const state = (g: SelfGraph, stance: "preference" | "disinterest", year: number) => {
      const pref = { subject_entity: "team:core", key: "chat", value_entity: "tool:slack", stance };
      const facts = { preferences: [{ ...pref, event_time: `${year}-01-01` }] };
      return g.insert.facts(facts, { source_id: `note-${stance}-${year}` });
    };
    const ids = async (g: SelfGraph) => (await g.preferences.list()).items.map((p) => p.id);

    for (const order of [
      [2018, 2022, 2020],
      [2020, 2022, 2018],
      [2022, 2018, 2020],
      [2018, 2022, 2018],
    ]) {
      const g = open();
      await g.insert.facts({ entities });
      const written = [];
      for (const [index, year] of order.entries()) {
        const stance = year === 2018 && order.indexOf(year) === index ? "preference" : "disinterest";
        written.push((await state(g, stance, year)).created_at);
      }

      const read = { as_of: "2021-01-01" };
      const { context } = await g.retrieve("what does Core think of Slack", read);
      expect(context).toContain("Core avoids Slack");
      expect(context).not.toContain("Core prefers Slack");
      expect(await g.preferences.get(avoided, read)).not.toBeNull();
      expect(await g.preferences.get(liked, read)).toBeNull();
      if (order.join() === "2018,2022,2020") {
        expect(await g.preferences.get(liked, { ...read, known_at: written[1] })).not.toBeNull();
      }
    }

    const g = open();
    await g.insert.facts({ entities });
    const last: Array<["preference" | "disinterest", number]> = [
      ["disinterest", 2022],
      ["preference", 2018],
      ["disinterest", 2019],
      ["preference", 2021],
    ];
    for (const [stance, year] of last) await state(g, stance, year);
    expect(await ids(g)).toEqual([avoided]);
    expect(await g.preferences.get(liked, { as_of: "2020-01-01" })).toBeNull();
  });

  it("holds one of two opposite stances at a time when they are restated across revisions", async () => {
    const [liked, avoided] = (["preference", "disinterest"] as const).map((s) =>
      preferenceId("team:core", s, "chat", "tool:slack"),
    ) as [string, string];
    const g = open();
    const entities = [
      { type: "Team", name: "Core" },
      { type: "Tool", name: "Slack" },
    ];
    await g.insert.facts({ entities });
    const stated = [
      ["preference", 2018, null],
      ["disinterest", 2022, null],
      ["preference", 2024, null],
      ["disinterest", 2020, 0.5],
    ] as const;
    for (const [stance, year, strength] of stated) {
      const pref = { subject_entity: "team:core", key: "chat", value_entity: "tool:slack", stance, strength };
      const facts = { preferences: [{ ...pref, event_time: `${year}-01-01` }] };
      await g.insert.facts(facts, { source_id: `note-${stance}-${year}` });
    }

    const held = [];
    for (const year of [2019, 2021, 2023, 2025]) {
      for (const id of [liked, avoided]) {
        if ((await g.preferences.get(id, { as_of: `${year}-06-01` })) !== null) held.push([year, id]);
      }
    }
    expect(held).toEqual([
      [2019, liked],
      [2021, avoided],
      [2023, avoided],
      [2025, liked],
    ]);

    const said = async (valid_from: string, valid_to: string) => {
      const { context } = await g.retrieve("what does Core think of Slack", { valid_from, valid_to });
      return ["prefers", "avoids"].filter((word) => context.includes(`Core ${word} Slack`));
    };
    expect(await said("2021-01-01", "2022-01-01")).toEqual(["avoids"]);
    expect(await said("2019-01-01", "2021-01-01")).toEqual(["prefers", "avoids"]);
    expect(await said("2023-01-01", "2025-01-01")).toEqual(["prefers", "avoids"]);
  });

  it("matches chronological order when a dated stance is restated out of order", async () => {
    const entities = [
      { type: "Team", name: "Core" },
      { type: "Tool", name: "Slack" },
    ];
    const notes: Array<["preference" | "disinterest", number]> = [
      ["preference", 2021],
      ["disinterest", 2012],
      ["disinterest", 2017],
      ["preference", 2015],
    ];
    const orders = [
      notes,
      [...notes].sort((a, b) => a[1] - b[1]),
      [
        ["preference", 2021],
        ["disinterest", 2012],
        ["preference", 2015],
        ["disinterest", 2017],
      ] as Array<["preference" | "disinterest", number]>,
    ];
    for (const order of orders) {
      const g = open();
      await g.insert.facts({ entities });
      for (const [stance, year] of order) {
        const pref = { subject_entity: "team:core", key: "chat", value_entity: "tool:slack", stance };
        const facts = { preferences: [{ ...pref, event_time: `${year}-01-01` }] };
        await g.insert.facts(facts, { source_id: `note-${stance}-${year}` });
      }
      const at2018 = (await g.retrieve("what does Core think of Slack", { as_of: "2018-06-01" })).context;
      expect(at2018).toContain("Core avoids Slack (chat)");
      expect(at2018).not.toContain("Core prefers Slack (chat)");

      const seen = [];
      for (const year of [2013, 2016, 2018, 2022]) {
        const context = (await g.retrieve("what does Core think of Slack", { as_of: `${year}-06-01` })).context;
        seen.push(["prefers", "avoids"].filter((word) => context.includes(`Core ${word} Slack (chat)`)));
      }
      expect(seen).toEqual([["avoids"], ["prefers"], ["avoids"], ["prefers"]]);
    }
  });

  it("preserves payloads, custom IDs, corrections, undated restatements, and source retirements", async () => {
    const entities = [
      { type: "Team", name: "Core" },
      { type: "Tool", name: "Slack" },
    ];
    const [liked, avoided] = (["preference", "disinterest"] as const).map((s) =>
      preferenceId("team:core", s, "chat", "tool:slack"),
    ) as [string, string];
    const notes: Array<["preference" | "disinterest", number]> = [
      ["preference", 2021],
      ["disinterest", 2012],
      ["disinterest", 2017],
      ["preference", 2015],
    ];
    const put = (
      g: SelfGraph,
      source_id: string,
      stance: "preference" | "disinterest",
      year?: number,
      extra: { id?: string; strength?: number } = {},
    ) => {
      const pref = {
        subject_entity: "team:core",
        key: "chat",
        value_entity: "tool:slack",
        stance,
        ...extra,
        ...(year !== undefined ? { event_time: `${year}-01-01` } : {}),
      };
      return g.insert.facts({ preferences: [pref] }, { source_id });
    };

    const g1 = open();
    await g1.insert.facts({ entities });
    await put(g1, "p15", "preference", 2015, { strength: 0.2 });
    await put(g1, "p21", "preference", 2021, { strength: 0.9 });
    await put(g1, "d12", "disinterest", 2012);
    await put(g1, "d17", "disinterest", 2017);
    expect((await g1.preferences.get(liked, { as_of: "2016-06-01" }))!.strength).toBe(0.2);
    expect((await g1.preferences.get(liked, { as_of: "2022-06-01" }))!.strength).toBe(0.9);

    const g2 = open();
    await g2.insert.facts({ entities });
    for (const [id, years] of [
      ["preference:a", [2012, 2017]],
      ["preference:b", [2015, 2021]],
    ] as const) {
      for (const year of years) await put(g2, `${id}-${year}`, "preference", year, { id });
    }
    expect(new Set((await g2.preferences.list("team:core")).items.map((p) => p.id))).toEqual(
      new Set(["preference:a", "preference:b"]),
    );

    const g3 = open();
    await g3.insert.facts({ entities });
    for (const [stance, year] of notes) await put(g3, `note-${stance}-${year}`, stance, year);
    await g3.sources.retire("note-preference-2015");
    await g3.sources.retire("note-preference-2021");
    await put(g3, "note-disinterest-2014", "disinterest", 2014);
    expect(await g3.preferences.get(liked)).toBeNull();

    const g4 = open();
    await g4.insert.facts({ entities });
    for (const [stance, year] of notes) await put(g4, `note-${stance}-${year}`, stance, year);
    await put(g4, "fresh-undated", "disinterest");
    await put(g4, "note-preference-2014", "preference", 2014);
    expect((await g4.preferences.list("team:core")).items.map((p) => p.id)).toEqual([avoided]);

    const g5 = open();
    await g5.insert.facts({ entities });
    for (const [stance, year] of notes) await put(g5, `note-${stance}-${year}`, stance, year);
    await g5.preferences.correct(liked, { event_time: "2023-01-01" });
    await put(g5, "note-disinterest-2022", "disinterest", 2022);
    const ctx2021 = (await g5.retrieve("what does Core think of Slack", { as_of: "2021-06-01" })).context;
    expect(ctx2021).toContain("Core avoids Slack (chat)");
    expect(ctx2021).not.toContain("Core prefers Slack (chat)");

    const g6 = open();
    await g6.insert.facts({ entities });
    const dup: Array<["preference" | "disinterest", number, number]> = [
      ["disinterest", 2018, 0.5],
      ["disinterest", 2019, 0.1],
      ["preference", 2013, 0.5],
      ["preference", 2014, 0.5],
    ];
    for (const [i, [stance, year, strength]] of dup.entries()) {
      await put(g6, `dup-${i}`, stance, year, { strength });
    }
    const listed = (await g6.preferences.list("team:core")).items;
    expect(listed.map((p) => [p.stance, p.event_time?.getUTCFullYear(), p.strength])).toEqual([
      ["disinterest", 2019, 0.1],
    ]);
  });

  it.each([1, 2])(
    "correct revision %i keeps the opposite stance retired from the preference start",
    async (revision) => {
      const g = open();
      await seed(g);
      const liked = await g.preferences.create("person:soham", "database", "company:neo4j", {
        event_time: "2020-01-01",
      });
      const avoided = await g.preferences.create("person:soham", "database", "company:neo4j", {
        stance: "disinterest",
        event_time: "2022-01-01",
      });
      await g.preferences.update(avoided.id, { properties: { why: "cost" }, event_time: "2023-01-01" });
      const moved = revision === 1 ? "2021-01-01" : "2024-01-01";
      const fixed = await g.preferences.correct(avoided.id, { event_time: moved, revision });
      expect(fixed.changed).toEqual(revision === 1 ? [liked.id] : []);
      const stances = async (year: number) => {
        const context = (await g.retrieve("Soham", { as_of: `${year}-06-01` })).context;
        return [context.includes("prefers Neo4j"), context.includes("avoids Neo4j")];
      };
      const start = revision === 1 ? 2021 : 2022;
      const seen = [];
      for (const year of [2020, start, 2023, 2025]) seen.push(await stances(year));
      expect(seen).toEqual([[true, false], ...Array(3).fill([false, true])]);
    },
  );
}

await forEachStore("preference stance", suite);
