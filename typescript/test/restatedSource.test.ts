import { expect, it } from "vitest";

import type { InsertResult, SelfGraph } from "../src/index.js";
import { Extraction, parseOrThrow } from "../src/models.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

type Row = [string, string, string];

const utc = (year: number, month = 1) => new Date(Date.UTC(year, month - 1, 1));

/**
 * Build facts with one Thing per name and one relation per row.
 *
 * @param rows (Row[]): each relation as [from name, type, to name].
 * @return (object): the facts.
 */
function facts(rows: Row[]) {
  const names = [...new Set(rows.flatMap(([a, , b]) => [a, b]))].sort();
  return {
    entities: names.map((name) => ({ type: "Thing", name })),
    relations: rows.map(([a, type, b]) => ({ from_entity: `thing:${a}`, type, to_entity: `thing:${b}` })),
  };
}

/**
 * Write facts as the whole of source "file" with its text unchanged, through the internal write path.
 *
 * @param g (SelfGraph): the graph.
 * @param rows (Row[]): the relations.
 * @param restated (boolean): whether the write restates the whole source.
 * @param eventTime (Date): the default event time.
 * @return (InsertResult): the insert result.
 */
function write(g: SelfGraph, rows: Row[], restated: boolean, eventTime: Date): Promise<InsertResult> {
  return g.insert.apply(
    parseOrThrow(Extraction, facts(rows), "facts"),
    {
      source_id: "file",
      parsed_text: "ann's file",
      media_type: "text/plain",
      metadata: null,
      default_event_time: eventTime,
      warnings: [],
      replace_source: true,
      restated,
    },
    null,
    null,
    null,
    null,
  );
}

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "restated");

  it("retires what a restated source no longer produces", async () => {
    const g = open();
    const first = await write(
      g,
      [
        ["ann", "CALLS", "bob"],
        ["ann", "CALLS", "cy"],
      ],
      true,
      utc(2024),
    );
    const [bob, cy] = first.relations.map((r) => r.id) as [string, string];
    const kept = await write(g, [["ann", "CALLS", "bob"]], false, utc(2025));
    expect(kept.source_version).toBe(first.source_version);
    expect(kept.source_diff).toEqual({ kept: [bob], added: [], retired: [] });
    expect((await g.relations.get(cy))!.is_current).toBe(true);
    const second = await write(g, [["ann", "CALLS", "bob"]], true, utc(2025));
    expect(second.source_version).toBe(first.source_version);
    expect(second.source_diff).toEqual({ kept: [bob], added: [], retired: [cy] });
    expect(second.warnings.map((w) => [w.code, w.message])).toEqual([
      ["fact_retired_by_source", `relation ${cy} was retired: source file no longer states it`],
    ]);
    const versions = await g.relations.versions(cy);
    expect(versions.map((v) => [v.is_current, v.invalidated_at, v.invalidated_by])).toEqual([
      [false, utc(2025), second.source_version],
    ]);
    expect((await g.relations.get(bob))!.is_current).toBe(true);
    expect((await g.retrieve("ann cy")).context).not.toContain("ann -[CALLS]-> cy");
    expect((await g.retrieve("ann cy", { as_of: utc(2024, 6) })).context).toContain("ann -[CALLS]-> cy");
  });

  it("1605 brings back a fact a source states again over another source's rival", async () => {
    const schema = { relations: [{ type: "WORKS_AT", from: { max_count: 1 } }] };
    const g = open({ schema, contradiction: "supersede" });
    const names = ["Globex", "Initech"];
    const entities = [{ type: "Person", name: "Ann" }, ...names.map((name) => ({ type: "Company", name }))];
    const stated = (company: string, stance: string, weight: number | null) => ({
      entities,
      relations: [
        {
          from_entity: "person:ann",
          type: "WORKS_AT",
          to_entity: `company:${company}`,
          properties: weight === null ? {} : { weight },
        },
      ],
      preferences: [
        { subject_entity: "person:ann", stance, key: "vendor", value_entity: "company:globex", strength: weight },
      ],
    });
    const seen: string[][] = [];
    for (const [source_id, text, given] of [
      ["hr", "list", stated("globex", "disinterest", 0.5)],
      ["note", "v1", stated("initech", "preference", null)],
      ["note", "v2", stated("globex", "disinterest", 0.9)],
      ["note", "v3", stated("initech", "preference", null)],
      ["log", "entry", stated("globex", "disinterest", null)],
    ] as const) {
      await g.insert.text(text, { source_id, facts: given as never, replace_source: true });
      const relations = (await g.relations.list()).items.map((r) => r.to_entity);
      seen.push([...relations, ...(await g.preferences.list()).items.map((p) => p.stance)]);
    }
    const [globex, initech] = [
      ["company:globex", "disinterest"],
      ["company:initech", "preference"],
    ];
    expect(seen).toEqual([globex, initech, globex, initech, ["company:initech", "disinterest"]]);
  });

  it("1605 starts a returned fact again when its stored start is too early", async () => {
    const schema = { relations: [{ type: "CALLS", from: { max_count: 1 } }] };
    const cases: Record<string, string[]> = {
      "other:bob note:cy note: note:bob note:cy third:cy note:bob": ["thing:bob"],
      "note:bob@2020 note:cy third:cy note:bob": ["thing:bob"],
      "note:bob@2020 note:cy note:bob": ["thing:bob"],
      "note:bob note:cy late:bob": ["thing:cy"],
    };
    const seen: Record<string, string[]> = {};
    for (const steps of Object.keys(cases)) {
      const g = open({ schema, contradiction: "supersede" });
      for (const [i, step] of steps.split(" ").entries()) {
        const [source_id, rest] = step.split(":") as [string, string];
        const [name, year] = rest.split("@") as [string, string | undefined];
        const given = facts(name ? [["ann", "CALLS", name]] : []);
        const event_time = year ? utc(Number(year)) : null;
        await g.insert.text(`text ${i}`, { source_id, facts: given, event_time, replace_source: true });
      }
      seen[steps] = (await g.relations.list()).items.map((r) => r.to_entity);
    }
    expect(seen).toEqual(cases);
  });

  it("keeps what other support keeps current when a source is restated", async () => {
    const g = open();
    const rows: Row[] = ["bob", "cy", "dan", "eve", "fay"].map((name) => ["ann", "CALLS", name]);
    const ids = (await write(g, rows, true, utc(2024))).relations.map((r) => r.id);
    const [bob, cy, dan, eve, fay] = ids as [string, string, string, string, string];
    await g.insert.facts(facts([["ann", "CALLS", "cy"]]), { source_id: "other" });
    await g.relations.update(dan, { evidence: [{ source_id: "file" }] });
    await g.relations.certify(eve, { by: "lead" });
    const result = await write(g, rows.slice(0, 1), true, utc(2025));
    expect(result.source_diff).toEqual({ kept: [bob], added: [], retired: [fay] });
    expect(result.warnings.map((w) => w.code).sort()).toEqual(["certified_kept", "fact_retired_by_source"]);
    const current = await Promise.all([cy, dan, eve].map(async (rid) => (await g.relations.get(rid))!.is_current));
    expect(current).toEqual([true, true, true]);
    expect((await g.relations.versions(fay))[0]!.invalidated_by).toBe(result.source_version);
  });

  it("returns the source count of a replaced source that was retired and came back", async () => {
    const g = open();
    const source = { source_id: "crm", facts: facts([["ann", "KNOWS", "bob"]]) };
    await g.insert.text("Ann knows Bob.", source);
    await g.sources.retire("crm");
    await g.insert.text("Ann knows Bob.", source);
    const relations = source.facts.relations.map((r) => ({ ...r, properties: { since: "May" } }));
    const changed = { source_id: "crm", facts: { ...source.facts, relations }, replace_source: true };
    const result = await g.insert.text("Ann knows Bob.", changed);
    expect(result.relations.map((r) => r.source_count)).toEqual([1]);
    expect((await g.relations.list()).items.map((r) => r.source_count)).toEqual([1]);
  });
}

await forEachStore("restated source", suite);
