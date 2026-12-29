import { expect, it, vi } from "vitest";

import {
  ConflictError,
  type EvidenceInput,
  type Extractor,
  type GraphPrimitives,
  ids,
  type JsonObject,
  type LLMClient,
  NotFoundError,
  SelfGraph,
  StoreError,
  ValidationError,
} from "../src/index.js";
import { jsonIso } from "../src/internal/time.js";
import { L_SCHEDULE } from "../src/labels.js";
import { missingEntity } from "../src/ops.js";
import type { ContradictionMode, Schema, SchemaMode } from "../src/schema.js";
import { asRead, captureWarnings, forEachStore, freshGraphs, type StoreSpec, storeCalls, worksAt } from "./helpers.js";

const SPEC: Schema = {
  entities: [{ name: "Person" }, { name: "Company" }],
  relations: [
    { type: "WORKS_AT", aliases: ["employed by"], from: { types: ["Person"], max_count: 1 } },
    { type: "CEO_OF", to: { max_count: 1 } },
  ],
};
const PEOPLE = [
  { type: "Person", name: "Ann" },
  { type: "Person", name: "Bob" },
  { type: "Company", name: "Acme" },
  { type: "Company", name: "Globex" },
  { type: "Company", name: "Initech" },
];
const ACME = ids.relationId("person:ann", "WORKS_AT", "company:acme");
const GLOBEX = ids.relationId("person:ann", "WORKS_AT", "company:globex");

const annAt = (company: string, year?: number, properties?: JsonObject) =>
  worksAt("person:ann", `company:${company}`, year, properties);

const at = (year: number): Date => new Date(Date.UTC(year, 0, 1));

async function instant(): Promise<Date> {
  await new Promise((r) => setTimeout(r, 10));
  const stamp = new Date();
  await new Promise((r) => setTimeout(r, 10));
  return stamp;
}

/**
 * Replace source "note" with text stating one WORKS_AT relation of Ann, or none.
 *
 * @param g (SelfGraph): the graph.
 * @param company (string | null): the company Ann works at, or null for no relation.
 * @param version (number): a number that makes each text a new version.
 * @param eventTime (Date | undefined): the insert's event time.
 * @return (InsertResult): the insert result.
 */
const note = (g: SelfGraph, company: string | null, version: number, eventTime?: Date) =>
  g.insert.text(`Ann works at ${company} v${version}.`, {
    source_id: "note",
    replace_source: true,
    facts: { entities: PEOPLE, relations: company ? [annAt(company)] : [] },
    ...(eventTime ? { event_time: eventTime } : {}),
  });

const employerLines: Extractor = {
  extract: async (doc) => ({
    entities: PEOPLE,
    relations: doc.text.split("\n").map((line) => {
      const [company, since] = line.replace("Ann works at ", "").split(" since ");
      return { ...annAt(company!.toLowerCase()), event_time: since };
    }),
  }),
};

const employer = (company: string, year: number) => `Ann works at ${company} since ${year}-01-01`;

const currentIds = async (g: SelfGraph) => (await g.relations.list()).items.map((r) => r.id);

/**
 * Replace source "note" with Acme, then Globex, then Acme again, and check Acme ends current.
 *
 * @param g (SelfGraph): a graph with contradiction "supersede".
 * @return (void): nothing.
 */
async function restatesEarlier(g: SelfGraph): Promise<void> {
  await note(g, "acme", 0);
  await note(g, "globex", 1);
  const res = await note(g, "acme", 2);
  expect(res.source_diff!.added).toEqual([ACME]);
  expect(res.relations.map((r) => [r.id, r.is_current])).toEqual([[ACME, true]]);
  expect(await currentIds(g)).toEqual([ACME]);
}

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "temporal");

  const cappedGraph = async (fromMax: number, toMax: number) => {
    const spec: Schema = {
      entities: [{ name: "Person" }, { name: "Company" }],
      relations: [
        {
          type: "WORKS_AT",
          from: { types: ["Person"], max_count: fromMax },
          to: { types: ["Company"], max_count: toMax },
        },
      ],
    };
    const g = open({ schema: spec, contradiction: "supersede" });
    await g.insert.facts({ entities: PEOPLE });
    return g;
  };

  const retirements = async (g: SelfGraph) =>
    Object.fromEntries(
      (await g.relations.list({ include_invalidated: true, limit: 100 })).items.map((r) => [
        r.id,
        [r.is_current, r.invalidated_by, r.invalidated_at],
      ]),
    );

  const PARALLEL_ARRIVALS: Record<string, [number, number, Array<[string, string, string, number]>]> = {
    "three-parallel": [
      1,
      2,
      [
        ["f4", "ann", "acme", 10],
        ["f0", "ann", "acme", 11],
        ["f1", "ann", "acme", 12],
      ],
    ],
    "other-end-unread": [
      2,
      2,
      [
        ["f0", "ann", "initech", 3],
        ["f1", "ann", "acme", 4],
        ["f3", "ann", "initech", 11],
        ["f2", "bob", "initech", 12],
      ],
    ],
    "pair-at-third-relation": [
      2,
      2,
      [
        ["f0", "bob", "acme", 6],
        ["f2", "bob", "initech", 3],
        ["f4", "bob", "acme", 1],
        ["f5", "ann", "acme", 9],
      ],
    ],
    "limit-two-from": [
      2,
      1,
      [
        ["f0", "ann", "acme", 7],
        ["f1", "ann", "acme", 3],
        ["f2", "ann", "acme", 4],
        ["f4", "ann", "initech", 2],
      ],
    ],
    "mixed-ends": [
      2,
      1,
      [
        ["f1", "ann", "acme", 7],
        ["f2", "ann", "acme", 5],
        ["f3", "ann", "initech", 8],
      ],
    ],
  };

  it("requires visible endpoints for decision steps", async () => {
    const g = open();
    await g.insert.facts({ entities: ["Ada", "Bob", "Cy", "Dee"].map((name) => ({ type: "Person", name })) });
    const old = await g.relations.create("person:ada", "KNOWS", "person:bob", { event_time: at(2020) });
    const future = await g.relations.create("person:cy", "KNOWS", "person:dee", { event_time: at(2030) });
    const decision = await g.decisions.create("Choose supplier", {
      steps: [old.id, future.id],
      event_time: at(2020),
    });
    const result = await g.retrieve("Ada", { k: 1, as_of: at(2025) });
    expect(result.subgraph.entities.map((e) => e.id).sort()).toEqual(["person:ada", "person:bob"]);
    expect(result.subgraph.relations.map((r) => r.id)).toEqual([old.id]);
    expect(result.subgraph.decisions).toEqual([]);
    expect((await g.retrieve("Ada", { k: 1 })).subgraph.decisions.map((d) => d.id)).toEqual([decision.id]);
    await g.relations.update(future.id, { event_time: at(2022) });
    expect((await g.retrieve("Ada", { k: 1, as_of: at(2025) })).subgraph.decisions.map((d) => d.id)).toEqual([
      decision.id,
    ]);
  });

  it("makes entities named by a backdated decision visible at its event time", async () => {
    const g = open();
    const learned = await instant();
    const eventTime = at(2026);
    await g.insert.facts({
      entities: ["Ana", "Postgres", "MySQL"].map((name, i) => ({
        type: i === 0 ? "Person" : "Tool",
        name,
      })),
      decisions: [
        {
          title: "Use Postgres for billing",
          actor_entity: "person:ana",
          outcome_entity: "tool:postgres",
          alternative_entities: ["tool:mysql"],
          event_time: eventTime,
        },
      ],
    });

    const historical = await g.retrieve("Ana Postgres", { as_of: new Date(Date.UTC(2026, 10, 15)) });
    expect(historical.subgraph.entities.map((e) => e.id).sort()).toEqual(["person:ana", "tool:mysql", "tool:postgres"]);
    expect(await g.entities.get("tool:mysql", { as_of: new Date(Date.UTC(2026, 10, 15)) })).not.toBeNull();
    expect(
      await g.entities.get("tool:mysql", { as_of: new Date(Date.UTC(2026, 10, 15)), known_at: learned }),
    ).toBeNull();
    expect(historical.subgraph.decisions.map((d) => d.title)).toEqual(["Use Postgres for billing"]);
    expect(historical.context).toContain("GRAPH [unsourced] | Decision: Use Postgres for billing");
    expect(
      (await g.retrieve("Ana Postgres", { as_of: new Date(Date.UTC(2026, 10, 15)), known_at: learned })).subgraph
        .decisions,
    ).toEqual([]);
  });

  it("does not make future step endpoints visible through a backdated decision", async () => {
    const g = open();
    await g.insert.facts({ entities: ["Ada", "Cy", "Dee"].map((name) => ({ type: "Person", name })) });
    const future = await g.relations.create("person:cy", "KNOWS", "person:dee", { event_time: at(2030) });
    await g.decisions.create("Choose supplier", {
      actor_entity: "person:ada",
      steps: [future.id],
      event_time: at(2020),
    });

    const result = await g.retrieve("Ada", { as_of: at(2025) });
    expect(result.subgraph.entities.map((entity) => entity.id)).toEqual(["person:ada"]);
    expect(await g.entities.get("person:cy", { as_of: at(2025) })).toBeNull();
    expect(await g.entities.get("person:dee", { as_of: at(2025) })).toBeNull();
    expect(result.subgraph.decisions).toEqual([]);
  });

  it("does not expose an entity added to a backdated decision after known_at", async () => {
    const g = open();
    await g.insert.facts({ entities: [{ type: "Person", name: "Ada" }] });
    const decision = await g.decisions.create("Choose supplier", {
      actor_entity: "person:ada",
      event_time: at(2020),
    });
    const learned = await instant();
    await g.insert.facts({ entities: [{ type: "Company", name: "Acme" }] });
    await g.decisions.update(decision.id, { outcome_entity: "company:acme" });

    const historical = await g.retrieve("Ada Acme", { as_of: at(2025), known_at: learned });
    expect(historical.subgraph.entities.map((entity) => entity.id)).not.toContain("company:acme");
    expect(historical.subgraph.decisions).toEqual([]);
    expect(await g.entities.get("company:acme", { as_of: at(2025), known_at: learned })).toBeNull();
    expect(await g.entities.get("company:acme", { as_of: at(2025), known_at: await instant() })).not.toBeNull();
  });

  for (const side of ["from", "to"] as const) {
    for (const defaultTime of [false, true]) {
      it(`strict retired historical replay at ${side}, default time ${defaultTime}`, async () => {
        const schema: Schema = {
          entities: [{ name: "Person" }, { name: "Company" }],
          relations: [{ type: "WORKS_AT", [side]: { max_count: 1 } }],
        };
        const g = open({ schema, schema_mode: "strict" });
        const fact = (company: string, year: number) => {
          const rel = annAt(company, year);
          return side === "from" ? rel : { ...rel, from_entity: rel.to_entity, to_entity: rel.from_entity };
        };
        const old = fact("acme", 2020);
        await g.insert.facts({ entities: PEOPLE, relations: [old] });
        await g.insert.facts({ relations: [fact("globex", 2023)] }, { contradiction: "supersede" });
        const rid = ids.relationId(old.from_entity, old.type, old.to_entity);
        const before = await g.relations.versions(rid);
        const { event_time: _time, ...undated } = old;
        const replay = defaultTime ? undated : old;
        const result = await g.insert.facts(
          { relations: [replay, replay] },
          defaultTime ? { event_time: "2020-01-01" } : {},
        );
        expect(result.warnings).toEqual([]);
        expect(asRead(result.relations)).toEqual(before);
        expect(await g.relations.versions(rid)).toEqual(before);
        expect(await g.relations.get(rid)).toBeNull();
        expect((await g.relations.list()).items).toHaveLength(1);
        for (const year of [2023, 2024]) {
          for (const batch of [[fact("acme", year)], [old, fact("acme", year)], [fact("acme", year), old]]) {
            await expect(g.insert.facts({ relations: batch })).rejects.toThrow(/would exceed max_count/);
            expect(await g.relations.versions(rid)).toEqual(before);
          }
        }
      });
    }
  }

  it.each([
    "0001-01-01T00:00:00+01:00",
    "9999-12-31T23:00:00-02:00",
    new Date("0000-01-01T00:00:00Z"),
    new Date("+010000-01-01T00:00:00Z"),
  ])("rejects %s before a relation is stored", async (value) => {
    const g = open();
    await g.entities.create("Ann", "Person");
    await g.entities.create("Acme", "Company");
    await expect(
      g.relations.create("person:ann", "WORKS_AT", "company:acme", {
        id: "relation:invalid",
        event_time: value,
      }),
    ).rejects.toThrow(new ValidationError("event_time is outside the representable datetime range"));
    expect((await g.relations.list()).items).toEqual([]);
  });

  async function graph(contradiction: ContradictionMode = "warn", schemaMode: SchemaMode = "warn") {
    const g = open({ schema: SPEC, schema_mode: schemaMode, contradiction });
    await g.insert.facts({ entities: PEOPLE });
    return g;
  }

  const insert = (g: SelfGraph, relations: object[], contradiction?: ContradictionMode) =>
    g.insert.facts({ relations } as never, { contradiction });

  it("warn keeps both and replaces the in-batch cardinality warning, off skips it, schema_mode off keeps it", async () => {
    const g = await graph();
    await insert(g, [annAt("acme", 2020)]);
    const result = await insert(g, [annAt("globex", 2023)]);
    expect(result.warnings.map((w) => [w.code, w.message])).toEqual([
      [
        "contradiction",
        `relation ${GLOBEX} contradicts current WORKS_AT relation(s) ${ACME} at from entity person:ann (max_count 1)`,
      ],
    ]);
    expect((await g.relations.list()).items).toHaveLength(2);
    const fresh = open({ schema: SPEC });
    const both = await fresh.insert.facts({ entities: PEOPLE, relations: [annAt("acme"), annAt("globex")] });
    expect(both.warnings.map((w) => w.code)).toEqual(["contradiction"]);
    expect((await fresh.relations.list()).items).toHaveLength(2);
    const quiet = await graph("off");
    await insert(quiet, [annAt("acme", 2020)]);
    expect((await insert(quiet, [annAt("globex", 2023)])).warnings).toEqual([]);
    expect((await insert(quiet, [annAt("acme"), annAt("globex", 2024)])).warnings).toEqual([]);
    const off = await graph("warn", "off");
    expect((await insert(off, [annAt("acme"), annAt("globex")])).warnings.map((w) => w.code)).toEqual([
      "contradiction",
    ]);
  });

  it("supersede retires the older relation in place through aliases and the to side, and lists it on request", async () => {
    const g = await graph("supersede");
    await insert(g, [annAt("acme", 2020)]);
    const employed = { ...annAt("globex", 2023), type: "employed by" };
    expect((await insert(g, [employed])).warnings.map((w) => [w.code, w.message])).toEqual([
      [
        "relation_superseded",
        `relation ${ACME} was superseded by ${GLOBEX}, a newer WORKS_AT relation at from entity person:ann (max_count 1)`,
      ],
    ]);
    expect(await g.relations.get(ACME)).toBeNull();
    const [old] = await g.relations.versions(ACME);
    expect([old?.revision, old?.is_current, old?.invalidated_at, old?.invalidated_by]).toEqual([
      1,
      false,
      at(2023),
      GLOBEX,
    ]);
    expect((await g.relations.list()).items.map((r) => r.id)).toEqual([GLOBEX]);
    const listed = (await g.relations.list({ include_invalidated: true })).items;
    expect(listed.map((r) => [r.id, r.is_current]).sort()).toEqual(
      [
        [ACME, false],
        [GLOBEX, true],
      ].sort(),
    );
    await insert(g, [{ from_entity: "person:ann", type: "CEO_OF", to_entity: "company:acme" }]);
    await insert(g, [{ from_entity: "person:bob", type: "CEO_OF", to_entity: "company:acme" }]);
    expect(await g.relations.get(ids.relationId("person:ann", "CEO_OF", "company:acme"))).toBeNull();
  });

  it("supersede resolves a batch in input order and writes an older fact as already invalidated", async () => {
    const g = await graph("supersede");
    const result = await insert(g, [annAt("acme", 2020), annAt("globex", 2023)]);
    expect(result.relations.map((r) => [r.id, r.is_current, r.invalidated_by])).toEqual([
      [ACME, false, GLOBEX],
      [GLOBEX, true, null],
    ]);
    expect(result.warnings.map((w) => w.code)).toEqual(["relation_superseded"]);
    const h = await graph("supersede");
    await insert(h, [annAt("globex", 2023)]);
    const late = await insert(h, [annAt("acme", 2020)]);
    expect(late.warnings.map((w) => [w.code, w.message])).toEqual([
      [
        "contradiction_out_of_order",
        `relation ${ACME} is older than current WORKS_AT relation ${GLOBEX} at from entity person:ann, so ${GLOBEX} stays current`,
      ],
    ]);
    expect(late.relations.map((r) => [r.is_current, r.invalidated_at, r.invalidated_by])).toEqual([
      [false, at(2023), GLOBEX],
    ]);
    expect((await h.relations.list()).items.map((r) => r.id)).toEqual([GLOBEX]);
    expect((await h.relations.list({ include_invalidated: true })).items.map((r) => r.id)).toEqual(
      [ACME, GLOBEX].sort(),
    );
    expect((await insert(h, [annAt("acme", 2020)])).relations.map((r) => [r.id, r.is_current])).toEqual([
      [ACME, false],
    ]);
    const valid = async (year: number) =>
      new Set((await h.retrieve("Ann", { as_of: at(year) })).subgraph.relations.map((r) => r.id));
    expect([await valid(2019), await valid(2021), await valid(2024)]).toEqual([
      new Set(),
      new Set([ACME]),
      new Set([GLOBEX]),
    ]);
    const older = await h.relations.create("person:ann", "WORKS_AT", "company:initech", { event_time: at(2022) });
    expect([older.is_current, older.invalidated_by]).toEqual([false, GLOBEX]);
  });

  it("decision steps may name a retired relation and versions of an unknown id throw", async () => {
    const g = await graph("supersede");
    await insert(g, [annAt("acme", 2020), annAt("globex", 2023)]);
    const decision = { title: "Joined Acme", actor_entity: "person:ann", steps: [ACME] };
    const [dec] = (await g.insert.facts({ decisions: [decision] } as never, { contradiction: "off" })).decisions;
    expect(dec?.steps.map((s) => [s.relation_id, s.to_entity])).toEqual([[ACME, "company:acme"]]);
    const created = await g.decisions.create("Left Acme", { steps: [ACME, GLOBEX], actor_entity: "person:ann" });
    expect(created.steps.map((s) => s.relation_id)).toEqual([ACME, GLOBEX]);
    const ghost = "decision step references unknown relation 'relation:ghost'";
    await expect(g.insert.facts({ decisions: [{ ...decision, steps: ["relation:ghost"] }] } as never)).rejects.toThrow(
      /^unknown references \(decisions\[0\]\.steps\[0\]='relation:ghost'\)/,
    );
    await expect(
      g.decisions.create("Joined Acme", { steps: ["relation:ghost"], actor_entity: "person:ann" }),
    ).rejects.toThrow(ghost);
    await expect(g.relations.versions("relation:ghost")).rejects.toThrow(NotFoundError);
    await expect(g.preferences.versions("preference:ghost")).rejects.toThrow("'preference:ghost' does not exist");
  });

  it("reasserts as the next revision, restates history idempotently, and conflicts on a current create", async () => {
    const g = await graph("supersede");
    await insert(g, [annAt("acme", 2020)]);
    await insert(g, [annAt("globex", 2023)]);
    for (let i = 0; i < 2; i++) {
      const [same] = (await insert(g, [annAt("acme", 2020)])).relations;
      expect([same?.revision, same?.is_current]).toEqual([1, false]);
    }
    const [back] = (await insert(g, [annAt("acme", 2024, { role: "cto" })])).relations;
    expect([back?.revision, back?.is_current, back?.invalidated_at]).toEqual([2, true, null]);
    expect((await g.relations.versions(ACME)).map((v) => v.revision)).toEqual([2, 1]);
    expect((await g.relations.versions(GLOBEX))[0]?.invalidated_by).toBe(ACME);
    await expect(g.relations.create("person:ann", "WORKS_AT", "company:acme")).rejects.toThrow(ConflictError);
    const again = await g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: at(2025) });
    expect([again.revision, again.is_current]).toEqual([2, true]);
    expect((await g.relations.versions(ACME))[0]?.invalidated_at).toEqual(at(2025));
    const { result, warnings } = await captureWarnings(() =>
      g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: "2026-01-01" }),
    );
    expect([result.revision, result.properties, result.event_time]).toEqual([3, {}, at(2026)]);
    expect(warnings).toContain(
      `selfgraph: schema warning [relation_reasserted]: relation ${ACME} was invalidated by ${GLOBEX} at 2025-01-01T00:00:00Z (revision 2); reasserted as revision 3 with exactly the given properties`,
    );
  });

  it("create warns on stderr and update of an invalidated relation explains how to reassert", async () => {
    const g = await graph();
    await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: at(2020) });
    const { warnings } = await captureWarnings(() =>
      g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: at(2023) }),
    );
    expect(warnings).toEqual([
      `selfgraph: schema warning [contradiction]: relation ${GLOBEX} contradicts current WORKS_AT relation(s) ${ACME} at from entity person:ann (max_count 1)`,
    ]);
    await g.relations.delete(GLOBEX);
    await g.relations.create("person:ann", "WORKS_AT", "company:globex", {
      event_time: at(2023),
      contradiction: "supersede",
    });
    await expect(g.relations.update(ACME, { set_properties: { x: 1 } })).rejects.toThrow(
      `relation ${ACME} was invalidated by ${GLOBEX} at 2023-01-01T00:00:00Z; create it again to reassert it`,
    );
    expect((await g.relations.delete(ACME)).deleted_relation_versions).toBe(1);
  });

  it("strict schema rejects an over-max batch, and a stored conflict unless superseding or off, and validates modes", async () => {
    const batch = await graph("supersede", "strict");
    await expect(insert(batch, [annAt("acme"), annAt("globex")])).rejects.toThrow(/above max 1/);
    expect((await batch.relations.list()).items).toEqual([]);
    await expect(insert(batch, [annAt("acme")], "yes" as never)).rejects.toThrow(/contradiction must be one of/);
    expect(() => new SelfGraph(spec.make(), { contradiction: "newest" as never })).toThrow(
      "contradiction must be one of off, warn, supersede, llm, got 'newest'",
    );
    const strict = await graph("warn", "strict");
    await strict.relations.create("person:ann", "WORKS_AT", "company:acme");
    await expect(strict.relations.create("person:ann", "WORKS_AT", "company:globex")).rejects.toThrow(
      "would exceed max_count 1 for WORKS_AT at from entity person:ann",
    );
    await expect(insert(strict, [annAt("globex")])).rejects.toThrow(`relation ${GLOBEX} would exceed max_count 1`);
    expect((await strict.relations.list()).items.map((r) => r.id)).toEqual([ACME]);
    const off = await graph("off", "strict");
    await off.relations.create("person:ann", "WORKS_AT", "company:acme");
    await off.relations.create("person:ann", "WORKS_AT", "company:globex");
    expect((await insert(off, [annAt("acme"), annAt("initech")])).warnings).toEqual([]);
    expect((await off.relations.list()).items).toHaveLength(3);
    const g = await graph("supersede", "strict");
    await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    expect((await g.relations.create("person:ann", "WORKS_AT", "company:globex")).is_current).toBe(true);
    await insert(g, [annAt("initech")]);
    expect((await g.relations.list()).items.map((r) => r.to_entity)).toEqual(["company:initech"]);
  });

  it("flags a within-batch conflict through aliases, letter case, and extraction", async () => {
    const schema: Schema = { ...SPEC, entities: [{ name: "Person", aliases: ["Human"] }, { name: "Company" }] };
    const variants: Array<[[string, string], [string, string]]> = [
      [
        ["Person", "WORKS_AT"],
        ["Person", "employed by"],
      ],
      [
        ["Human", "WORKS_AT"],
        ["Person", "WORKS_AT"],
      ],
      [
        ["person", "works at"],
        ["PERSON", "WORKS_AT"],
      ],
    ];
    const companies = [
      { type: "Company", name: "Acme" },
      { type: "Company", name: "Globex" },
    ];
    for (const [[t1, r1], [t2, r2]] of variants) {
      const g = open({ schema });
      const result = await g.insert.facts({
        entities: [{ type: t1, name: "Ann" }, { type: t2, name: "Ann" }, ...companies],
        relations: [
          { from_entity: ids.entityId(t1, "Ann"), type: r1, to_entity: "company:acme" },
          { from_entity: ids.entityId(t2, "Ann"), type: r2, to_entity: "company:globex" },
        ],
      });
      expect(
        result.warnings.map((w) => w.code),
        `${t1} / ${t2}`,
      ).toEqual(["contradiction"]);
    }
    const extracted = {
      entities: [
        { type: "person", name: "Ann", aliases: null },
        { type: "company", name: "Acme", aliases: null },
        { type: "company", name: "Globex", aliases: null },
      ],
      relations: [
        { from_name: "Ann", type: "works at", to_name: "Acme", event_time: null },
        { from_name: "Ann", type: "WORKS_AT", to_name: "Globex", event_time: null },
      ],
      preferences: [],
      decisions: [],
    };
    const llm: LLMClient = { generate: async ({ output }) => output.parse(extracted) };
    const result = await open({ schema, llm }).insert.text("Ann works at Acme and at Globex.");
    expect(result.warnings.map((w) => w.code)).toEqual(["contradiction"]);
  });

  it("keeps surface variants that share an id as one relation and a same-named child type apart", async () => {
    const g = open({ schema: SPEC });
    const variants = [
      { type: "Person", name: "Ann" },
      { type: "Company", name: "Acme Corp" },
      { type: "Company", name: "Acme Inc" },
    ];
    const result = await g.insert.facts({ entities: variants, relations: [annAt("acme"), annAt("acme")] });
    expect(result.warnings.map((w) => w.code)).toEqual(["rows_folded"]);
    expect(new Set(result.relations.map((r) => r.id))).toEqual(new Set([ACME]));
    const schema: Schema = { ...SPEC, entities: [...SPEC.entities!, { name: "Manager", parent: "Person" }] };
    const rels = [annAt("acme"), { ...annAt("globex"), from_entity: "manager:ann" }];
    const exact = await open({ schema }).insert.facts({
      entities: [...PEOPLE, { type: "Manager", name: "Ann" }],
      relations: rels,
    });
    expect(exact.warnings).toEqual([]);
    const h = open({ schema, resolver: "default" });
    await h.insert.facts({ entities: PEOPLE, relations: [annAt("acme")] });
    const merged = await h.insert.facts({ entities: [{ type: "Manager", name: "Ann" }], relations: rels.slice(1) });
    expect(merged.warnings.map((w) => w.code)).toEqual(["entity_merged", "contradiction"]);
  });

  it("undated restatement keeps event_time and supersede order", async () => {
    const g = await graph("supersede");
    await g.insert.facts({ relations: [annAt("acme", 2020)] }, { source_id: "a" });
    await g.insert.facts({ relations: [annAt("acme")] }, { source_id: "b" });
    const current = (await g.relations.get(ACME))!;
    expect([current.event_time, current.revision, current.source_count]).toEqual([at(2020), 1, 2]);
    const res = await g.insert.facts({ relations: [annAt("globex", 2022)] }, { source_id: "c" });
    expect(res.warnings.map((w) => w.code)).toEqual(["relation_superseded"]);
    expect((await g.relations.list()).items.map((r) => r.id)).toEqual([GLOBEX]);
    const asOf = new Set((await g.retrieve("Ann", { as_of: at(2023) })).subgraph.relations.map((r) => r.id));
    expect(asOf).toEqual(new Set([GLOBEX]));
  });

  it("does not treat equal effective times as out of order, and a create without event_time supersedes from now", async () => {
    const g = await graph("supersede");
    await insert(g, [annAt("acme", 2024)]);
    const result = await insert(g, [annAt("globex", 2024)]);
    expect(result.warnings.map((w) => w.code)).toEqual(["relation_superseded"]);
    expect(result.relations[0]!.is_current).toBe(true);
    const h = await graph("supersede");
    await h.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: at(2024) });
    expect(
      (await h.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: at(2024) })).is_current,
    ).toBe(true);
    const k = await graph("supersede");
    const first = await k.relations.create("person:ann", "WORKS_AT", "company:acme");
    const later = await k.relations.create("person:ann", "WORKS_AT", "company:globex", {
      event_time: first.created_at,
    });
    expect(later.is_current).toBe(true);
    expect(await k.relations.get(ACME)).toBeNull();
    const now = await graph("supersede");
    await insert(now, [annAt("acme", 2020)]);
    const rel = await now.relations.create("person:ann", "WORKS_AT", "company:globex");
    expect([rel.event_time, rel.is_current]).toEqual([null, true]);
    expect((await now.relations.versions(ACME))[0]?.invalidated_at).toEqual(rel.created_at);
  });

  it("breaks equal effective times by input order, then by write order", async () => {
    for (const year of [undefined, 2024]) {
      for (const companies of [
        ["acme", "globex"],
        ["globex", "acme"],
      ]) {
        const [first, last] = companies.map((c) => ids.relationId("person:ann", "WORKS_AT", `company:${c}`));
        const g = await graph("supersede");
        const result = await insert(
          g,
          companies.map((c) => annAt(c!, year)),
        );
        expect(result.relations.map((r) => [r.id, r.is_current])).toEqual([
          [first, false],
          [last, true],
        ]);
        await insert(g, [annAt("initech", 2000)]);
        await insert(
          g,
          companies.map((c) => annAt(c!, year)),
        );
        expect(await currentIds(g)).toEqual([last]);
        const h = await graph("supersede");
        await insert(h, [annAt(companies[0]!, 2024)]);
        expect((await insert(h, [annAt(companies[1]!, 2024)])).relations[0]!.is_current).toBe(true);
        await insert(h, [annAt(companies[0]!, 2024), annAt(companies[1]!, 2024)]);
        expect(await currentIds(h)).toEqual([last]);
        const d = await graph("supersede");
        await insert(d, [annAt(companies[0]!, 2024), annAt(companies[1]!, 2024), annAt(companies[0]!, 2024)]);
        expect(await currentIds(d)).toEqual([first]);
        const k = await graph("supersede");
        await insert(k, [annAt(companies[0]!, 2024)]);
        const res = await insert(k, [annAt(companies[1]!, 2024), annAt(companies[0]!, 2024)]);
        expect(res.warnings.map((w) => [w.code, w.message])).toEqual([
          [
            "contradiction_out_of_order",
            `relation ${first} has the same effective time as, and was written before, current WORKS_AT relation ` +
              `${last} at from entity person:ann, so ${last} stays current`,
          ],
        ]);
      }
    }
  });

  it("keeps retired equal-time history across a no-op write", async () => {
    const orders = [
      ["acme", "globex", "initech"],
      ["acme", "initech", "globex"],
      ["globex", "acme", "initech"],
      ["globex", "initech", "acme"],
      ["initech", "acme", "globex"],
      ["initech", "globex", "acme"],
    ];
    for (const companies of orders) {
      const g = await graph("supersede");
      for (const c of companies) await insert(g, [annAt(c, 2024)]);
      const rids = companies.map((c) => ids.relationId("person:ann", "WORKS_AT", `company:${c}`));
      const history = () => Promise.all(rids.map((rid) => g.relations.versions(rid)));
      expect(await currentIds(g)).toEqual([rids[2]]);
      const before = await history();
      await insert(g, [annAt(companies[2]!, 2024)]);
      expect(await history()).toEqual(before);
      await g.insert.facts({ entities: [{ type: "Company", name: "Hooli" }], relations: [annAt("hooli", 2000)] });
      expect(await history()).toEqual(before);
    }
  });

  it("retrieve as_of reads revisions, invalidation, and entity existence", async () => {
    const g = await graph("supersede");
    const unchanged = await g.retrieve("Ann");
    expect(await g.retrieve("Ann", { as_of: null })).toEqual(unchanged);
    const rel = await g.relations.create("person:ann", "WORKS_AT", "company:acme", { properties: { role: "dev" } });
    const first = await instant();
    await g.relations.update(rel.id, { set_properties: { role: "cto" } });
    expect((await g.retrieve("Ann", { as_of: first })).context).toContain(
      "GRAPH [unsourced] | Ann -[WORKS_AT]-> Acme {role=dev}",
    );
    expect((await g.retrieve("Ann", { as_of: await instant() })).context).toContain("{role=cto}");
    await g.relations.create("person:ann", "WORKS_AT", "company:globex");
    const between = await instant();
    await g.insert.facts({ entities: [{ type: "Person", name: "Zed" }] });
    const ids = async (asOf: Date | string) =>
      (await g.retrieve("Ann Zed", { as_of: asOf })).subgraph.relations.map((r) => r.id);
    expect(await ids(first)).toEqual([ACME]);
    expect(await ids(between)).toEqual([GLOBEX]);
    expect((await g.retrieve("Zed", { as_of: between })).seeds).toEqual([]);
    expect((await g.retrieve("Zed", { as_of: between.toISOString() })).seeds).toEqual([]);
  });

  it("retrieve as_of reads backdated facts and passages on the valid-time axis, picking the highest revision in effect", async () => {
    const g = open();
    const base = { from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:acme" };
    await g.insert.facts({
      entities: PEOPLE,
      relations: [{ ...base, properties: { role: "dev" }, event_time: "2020-01-01T00:00:00Z" }],
    });
    await g.relations.update(ACME, { set_properties: { role: "cto" }, event_time: "2022-01-01T00:00:00Z" });
    const asOf = async (year: number) => g.retrieve("Ann Acme", { as_of: new Date(Date.UTC(year, 5, 1)) });
    expect((await asOf(2021)).context.split("\n")).toContain("GRAPH [unsourced] | Ann -[WORKS_AT]-> Acme {role=dev}");
    expect((await asOf(2021)).subgraph.entities.map((e) => e.id).sort()).toEqual(["company:acme", "person:ann"]);
    expect((await asOf(2023)).context.split("\n")).toContain("GRAPH [unsourced] | Ann -[WORKS_AT]-> Acme {role=cto}");
    const early = await asOf(2019);
    expect([early.seeds, early.subgraph.entities, early.subgraph.relations, early.context]).toEqual([[], [], [], ""]);

    const h = open();
    const t2020 = "2020-01-01T00:00:00Z";
    await h.entities.create("Jane Q Doe", "Person");
    await h.entities.create("Acme", "Company");
    const rel = await h.relations.create("person:jane-q-doe", "WORKS_AT", "company:acme", { event_time: t2020 });
    await h.entities.create("Python", "Tool");
    await h.entities.create("Rust", "Tool");
    await h.preferences.create("person:jane-q-doe", "tool", "tool:python", { event_time: t2020 });
    await h.decisions.create("Pick Rust", { steps: [rel.id], outcome_entity: "tool:rust", event_time: t2020 });
    const past = await h.retrieve("Jane", { as_of: "2021-01-01T00:00:00Z" });
    expect(past.context.split("\n")).toContain("GRAPH [unsourced] | Jane Q Doe prefers Python (tool)");
    expect(past.context).not.toContain("tool:python");
    expect(past.subgraph.decisions.map((d) => d.title)).toEqual(["Pick Rust"]);
    expect((await h.retrieve("Jane")).subgraph.decisions.map((d) => d.title)).toEqual(["Pick Rust"]);

    const k = open();
    await k.insert.facts({ entities: PEOPLE });
    const titled = await k.relations.create("person:ann", "WORKS_AT", "company:acme");
    await k.relations.update(titled.id, { set_properties: { title: "Dev" }, event_time: at(2025) });
    for (const when of [await instant(), at(2099), new Date(Date.UTC(2025, 5, 1))]) {
      expect((await k.retrieve("Ann Acme", { as_of: when })).context.split("\n")).toContain(
        "GRAPH [unsourced] | Ann -[WORKS_AT]-> Acme {title=Dev}",
      );
    }
    expect((await k.retrieve("Ann", { as_of: at(2024) })).subgraph.relations).toEqual([]);

    const p = open();
    await p.insert.facts({ entities: PEOPLE });
    await p.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: at(2020) });
    await p.insert.text("Ann works at Acme.", { source_id: "note", event_time: at(2020) });
    expect((await p.retrieve("Ann Acme", { as_of: at(2021) })).context.split("\n")).toContain(
      "SOURCE | Ann works at Acme.",
    );
    expect((await p.retrieve("Ann Acme", { as_of: at(2019) })).context).not.toContain("Ann works at Acme.");
  });

  it("known_at reads what the graph held before a backdated correction", async () => {
    const g = await graph("supersede");
    const acme = await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: at(2024) });
    const learned = await instant();
    const globex = await g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: at(2025) });
    const held = async (options: object) => (await g.retrieve("Ann", options)).subgraph.relations;
    const mid2025 = new Date(Date.UTC(2025, 5, 1));
    expect((await held({ as_of: mid2025 })).map((r) => r.id)).toEqual([globex.id]);
    const [then] = await held({ as_of: mid2025, known_at: learned });
    expect([then!.id, then!.is_current, then!.invalidated_at, then!.invalidated_known_at]).toEqual([
      acme.id,
      true,
      null,
      null,
    ]);
    expect((await held({ known_at: learned })).map((r) => r.id)).toEqual([acme.id]);
    expect((await held({ known_at: await instant() })).map((r) => r.id)).toEqual([globex.id]);
    const [old] = await held({ as_of: new Date(Date.UTC(2024, 5, 1)) });
    expect([old!.id, old!.is_current, old!.invalidated_by]).toEqual([acme.id, false, globex.id]);
    expect(old!.invalidated_known_at!.getTime()).toBeGreaterThan(learned.getTime());
    const report = await g.checkAnswerable("Ann Globex", { as_of: mid2025, known_at: learned });
    expect([report.verdict, report.missing]).toEqual(["partial", ["globex"]]);
    await expect(g.retrieve("Ann", { known_at: "soon" })).rejects.toThrow(/invalid known_at/);
  });

  it("known_at reads a returned timestamp the same as its ISO text or a Date copy", async () => {
    const g = await graph();
    const rel = await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    const stamp = rel.created_at;
    for (const known_at of [stamp, stamp.toISOString(), new Date(stamp.getTime()), jsonIso(stamp)]) {
      expect((await g.neighbors("person:ann", { known_at })).relations.map((r) => r.id)).toEqual([rel.id]);
    }
  });

  it("known_at leaves out entities, decisions, certifications, revisions, and passages written later", async () => {
    const g = open();
    await g.insert.facts({ entities: PEOPLE });
    const rel = await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    await g.insert.text("Ann works at Acme in Berlin.", { source_id: "note" });
    const learned = await instant();
    await g.relations.certify(rel.id, { by: "ops" });
    await g.entities.create("Zed", "Person");
    await g.decisions.create("Join Acme", { steps: [rel.id], actor_entity: "person:ann", event_time: at(2020) });
    await g.relations.update(rel.id, { set_properties: { role: "cto" }, event_time: at(2020) });
    await g.insert.text("Ann works at Acme in Paris.", { source_id: "note", replace_source: true });
    const then = await g.retrieve("Ann Acme Zed Berlin Paris", { as_of: at(2099), known_at: learned });
    expect(then.subgraph.entities.map((e) => e.id)).not.toContain("person:zed");
    expect(then.subgraph.decisions).toEqual([]);
    const [held] = then.subgraph.relations.filter((r) => r.id === rel.id);
    expect([held!.revision, held!.is_current, held!.certified_at]).toEqual([1, true, null]);
    expect(then.context).not.toContain("[certified]");
    expect(then.context.split("\n")).toContain("SOURCE | Ann works at Acme in Berlin.");
    expect(then.context).not.toContain("Ann works at Acme in Paris.");
    const later = await g.retrieve("Ann Acme Zed Berlin Paris", { as_of: at(2099) });
    expect(later.subgraph.entities.map((e) => e.id)).toContain("person:zed");
    expect(later.subgraph.decisions.map((d) => d.title)).toEqual(["Join Acme"]);
    expect(later.context.split("\n")).toContain("SOURCE | Ann works at Acme in Paris.");
    expect(later.context).not.toContain("Ann works at Acme in Berlin.");
    expect((await g.checkAnswerable("Zed", { known_at: learned })).verdict).toBe("not_answerable");
    expect((await g.checkAnswerable("Zed", { known_at: await instant() })).verdict).toBe("answerable");
  });

  it("known_at keeps passages through reinserts and replacement history", async () => {
    const g = open();
    await g.insert.facts({ entities: PEOPLE });
    const berlin = "Ann works at Acme in Berlin.";
    const paris = "Ann works at Acme in Paris.";
    await g.insert.text(berlin, { source_id: "note" });
    const first = await instant();
    await g.insert.text(berlin, { source_id: "note" });
    await g.insert.text(paris, { source_id: "note", replace_source: true });
    const replaced = await instant();
    await g.insert.text(berlin, { source_id: "note", replace_source: true });
    const quoted = async (known: Date) => {
      const lines = (await g.retrieve("Ann Acme Berlin Paris", { as_of: at(2099), known_at: known })).context.split(
        "\n",
      );
      return [berlin, paris].filter((line) => lines.includes(`SOURCE | ${line}`));
    };
    expect(await quoted(first)).toEqual([berlin]);
    expect(await quoted(replaced)).toEqual([paris]);
    expect(await quoted(await instant())).toEqual([berlin]);
  });

  it("source backfill preserves newer versions", async () => {
    const g = open();
    const versions = ["Ann lives in Paris.", "Ann lives in Rome.", "Ann lives in Berlin."] as const;
    const insert = (text: string, year: number) =>
      g.insert.text(text, { source_id: "note", event_time: at(year), replace_source: true });
    await insert(versions[0], 2000);
    await insert(versions[2], 2004);
    const before = await instant();
    await insert(versions[1], 2002);

    const quoted = async (options: { as_of?: Date; known_at?: Date } = {}) =>
      (await g.search("Ann lives", { kinds: ["passage"], ...options })).hits.map((hit) => hit.passage?.text);

    expect(await quoted({ as_of: at(2001) })).toEqual([versions[0]]);
    expect(await quoted({ as_of: at(2002) })).toEqual([versions[1]]);
    expect(await quoted({ as_of: at(2003), known_at: before })).toEqual([versions[0]]);
    expect(await quoted({ as_of: at(2004) })).toEqual([versions[2]]);
    expect(await quoted()).toEqual([versions[2]]);

    await insert(versions[1], 2002);
    expect(await quoted({ as_of: at(2003) })).toEqual([versions[1]]);
    expect(await quoted({ as_of: at(2004) })).toEqual([versions[2]]);
    expect(await quoted()).toEqual([versions[2]]);
  });

  it("a backfilled source version keeps its relations in event-time order", async () => {
    const g = open();
    const insert = (company: string, year: number) =>
      g.insert.text(`Ann works at ${company}.`, {
        source_id: "hr",
        event_time: at(year),
        replace_source: true,
        facts: { entities: PEOPLE, relations: [annAt(company.toLowerCase())] },
      });
    await insert("Initech", 1990);
    await insert("Globex", 2004);
    expect((await insert("Acme", 2000)).warnings).toEqual([]);
    const employers = async (as_of?: Date) =>
      (await g.neighbors("person:ann", as_of ? { as_of } : {})).relations.map((r) => r.to_entity);
    expect([
      await employers(at(1995)),
      await employers(at(2001)),
      await employers(at(2005)),
      await employers(),
    ]).toEqual([["company:initech"], ["company:acme"], ["company:globex"], ["company:globex"]]);
  });

  it("restoring an older source version keeps the newer version visible", async () => {
    const g = open();
    const acme = "Ann works at Acme.";
    const globex = "Ann works at Globex.";
    for (const [text, year] of [
      [acme, 2000],
      [globex, 2004],
      [acme, 2002],
    ] as const) {
      await g.insert.text(text, { source_id: "note", event_time: at(year), replace_source: true });
    }
    for (const [year, expected] of [
      [2001, acme],
      [2003, acme],
      [2005, globex],
    ] as const) {
      expect((await g.retrieve("Ann Acme Globex", { as_of: at(year) })).context.split("\n")).toContain(
        "SOURCE | " + expected,
      );
    }
    expect((await g.retrieve("Ann Acme Globex")).context.split("\n")).toContain("SOURCE | " + globex);
  });

  it("source backfill ends at the next restored version start", async () => {
    const g = open();
    const paris = "Ann lives in Paris.";
    const rome = "Ann lives in Rome.";
    const berlin = "Ann lives in Berlin.";
    for (const [text, year] of [
      [paris, 2000],
      [rome, 2004],
      [paris, 2008],
      [paris, 2008],
    ] as const) {
      await g.insert.text(text, { source_id: "note", event_time: at(year), replace_source: true });
    }
    expect((await g.retrieve("Ann Paris Rome")).context.split("\n")).toContain("SOURCE | " + paris);
    const before = await instant();
    await g.insert.text(berlin, { source_id: "note", event_time: at(2006), replace_source: true });
    const old = await g.search("Ann lives", { kinds: ["passage"], as_of: at(2007), known_at: before });
    expect(old.hits.map((hit) => hit.passage?.text)).toEqual([rome]);
    for (const [year, expected] of [
      [2001, paris],
      [2005, rome],
      [2007, berlin],
      [2009, paris],
    ] as const) {
      const result = await g.search("Ann lives", { kinds: ["passage"], as_of: at(year) });
      expect(result.hits.map((hit) => hit.passage?.text)).toEqual([expected]);
    }
  });

  it("a restored source version stays replaced before its restore", async () => {
    const g = open();
    await g.insert.facts({ entities: PEOPLE });
    const berlin = "Ann works at Acme in Berlin.";
    const paris = "Ann works at Acme in Paris.";
    await g.insert.text(berlin, { source_id: "note", event_time: at(2020) });
    await g.insert.text(paris, { source_id: "note", event_time: at(2021), replace_source: true });
    const before = await instant();
    await g.insert.text(berlin, { source_id: "note", replace_source: true });
    const quoted = async (options: { as_of: Date; known_at?: Date }) => {
      const lines = (await g.retrieve("Ann Acme Berlin Paris", options)).context.split("\n");
      return [berlin, paris].filter((line) => lines.includes(`SOURCE | ${line}`));
    };
    expect(await quoted({ as_of: new Date(Date.UTC(2020, 5, 1)) })).toEqual([berlin]);
    expect(await quoted({ as_of: at(2022) })).toEqual([paris]);
    expect(await quoted({ as_of: at(2022), known_at: before })).toEqual([paris]);
    expect(await quoted({ as_of: at(2022), known_at: await instant() })).toEqual([paris]);
    expect(await quoted({ as_of: at(2099) })).toEqual([berlin]);
  });

  it("uncertify in warn mode names only the other relation it contradicts", async () => {
    const g = open({ schema: SPEC, contradiction: "warn" });
    await g.insert.facts({ entities: PEOPLE });
    const acme = await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    await g.relations.certify(acme.id, { by: "reviewer" });
    const globex = await g.relations.create("person:ann", "WORKS_AT", "company:globex");
    const result = await g.relations.uncertify(acme.id);
    expect(result.warnings.map((w) => [w.code, w.message])).toEqual([
      [
        "contradiction",
        `relation ${acme.id} contradicts current WORKS_AT relation(s) ${globex.id} at from entity person:ann (max_count 1)`,
      ],
    ]);
  });

  it("known_at shows the certification in force then", async () => {
    const g = open();
    await g.insert.facts({ entities: PEOPLE });
    const rel = await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    const first = await g.relations.certify(rel.id, { by: "alice" });
    expect((await g.relations.certify(rel.id, { by: "alice" })).certified_at).toEqual(first.certified_at);
    const alice = await instant();
    await g.relations.certify(rel.id, { by: "bob" });
    const bob = await instant();
    await g.relations.uncertify(rel.id);
    const held = async (known: Date) => {
      const [r] = (await g.retrieve("Ann", { known_at: known })).subgraph.relations;
      return [r!.certified_by, r!.certifications.map((c) => [c.by, c.until === null])];
    };
    expect(await held(alice)).toEqual(["alice", [["alice", true]]]);
    expect(await held(bob)).toEqual([
      "bob",
      [
        ["alice", false],
        ["bob", true],
      ],
    ]);
    expect(await held(await instant())).toEqual([
      null,
      [
        ["alice", false],
        ["bob", false],
      ],
    ]);
  });

  it("an insert that changes a certified relation ends its certification", async () => {
    const g = open();
    await g.insert.facts({ entities: PEOPLE });
    const [rel] = (await g.insert.facts({ relations: [annAt("acme")] })).relations;
    await g.relations.certify(rel!.id, { by: "alice" });
    await g.insert.facts({ relations: [annAt("acme", undefined, { role: "cto" })] });
    const [current, old] = await g.relations.versions(rel!.id);
    expect([current!.certified_by, current!.certifications]).toEqual([null, []]);
    expect([old!.certified_at, old!.certified_by]).toEqual([null, null]);
    expect(old!.certifications.map((c) => [c.by, c.until])).toEqual([["alice", current!.created_at]]);
  });

  it("a failed update keeps the certification until one succeeds", async () => {
    const g = open();
    await g.insert.facts({ entities: PEOPLE });
    const rel = await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    const certified = await g.relations.certify(rel.id, { by: "alice" });
    const real = g.store.transaction.bind(g.store);
    const tooLarge = (tx: GraphPrimitives): GraphPrimitives =>
      new Proxy(tx, {
        get: (target, key) => {
          if (key === "checkEdgeWrites") {
            return () => {
              throw new StoreError("value too large");
            };
          }
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    const spy = vi
      .spyOn(g.store, "transaction")
      .mockImplementation(<T>(fn: (tx: GraphPrimitives) => Promise<T>) => real((tx) => fn(tooLarge(tx))));
    await expect(g.relations.update(rel.id, { set_properties: { role: "senior" } })).rejects.toThrow("value too large");
    spy.mockRestore();
    expect(await g.relations.versions(rel.id)).toEqual([asRead(certified)]);
    await g.relations.update(rel.id, { set_properties: { role: "senior" } });
    const [current, old] = await g.relations.versions(rel.id);
    expect(old!.certifications.map((c) => [c.by, c.until])).toEqual([["alice", current!.created_at]]);
  });

  it("known_at counts only the sources recorded by then", async () => {
    const g = open();
    await g.insert.facts({ entities: PEOPLE });
    await g.insert.facts({ relations: [annAt("acme")] } as never, { source_id: "one" });
    const [written] = (await g.relations.list()).items;
    expect(
      (await g.retrieve("Ann", { known_at: written!.created_at })).subgraph.relations.map((r) => r.source_count),
    ).toEqual([1]);
    const learned = await instant();
    await g.insert.facts({ relations: [annAt("acme")] } as never, { source_id: "two" });
    const counts = async (options: object) =>
      (await g.retrieve("Ann", options)).subgraph.relations.map((r) => r.source_count);
    expect(await counts({})).toEqual([2]);
    expect(await counts({ known_at: learned })).toEqual([1]);
  });

  it("relations.get and list count sources at known_at", async () => {
    const g = open();
    await g.insert.facts({ entities: PEOPLE });
    const facts = { relations: [annAt("acme")] } as never;
    const id = (await g.insert.facts(facts, { source_id: "one" })).relations[0]!.id;
    const counts = async (options: object = {}) => {
      const near = (await g.neighbors("person:ann", options)).relations.find((r) => r.id === id);
      const [listed] = (await g.relations.list(options)).items;
      return [(await g.relations.get(id, options))!.source_count, listed!.source_count, near!.source_count];
    };
    const withOne = await instant();
    await g.insert.facts(facts, { source_id: "two" });
    expect(await counts({ known_at: withOne })).toEqual([1, 1, 1]);
    expect(await counts()).toEqual([2, 2, 2]);
    const withTwo = await instant();
    await g.sources.retire("two");
    expect(await counts({ known_at: withOne })).toEqual([1, 1, 1]);
    expect(await counts({ known_at: withTwo })).toEqual([2, 2, 2]);
    expect(await counts()).toEqual([1, 1, 1]);
  });

  it("known_at uses historical entity source counts for scoring and results", async () => {
    const g = open();
    const east = { type: "Project", name: "Orchid East" };
    const west = { type: "Project", name: "Orchid West" };
    await g.insert.facts({ entities: [east, west] }, { source_id: "initial" });
    await g.relations.create("project:orchid-east", "NEIGHBOR", "project:orchid-west");
    const cutoff = await instant();
    const before = await g.retrieve("Orchid", { known_at: cutoff, k: 1 });
    expect(before.seeds.map((seed) => seed.id)).toEqual(["project:orchid-east"]);
    await g.insert.facts({ entities: [east, west] }, { source_id: "second" });
    await g.insert.facts({ entities: [east] }, { source_id: "third" });

    expect((await g.retrieve("Orchid", { k: 1 })).seeds[0]!.id).toBe("project:orchid-west");
    const replay = await g.retrieve("Orchid", { known_at: cutoff, k: 1 });
    expect(replay.seeds.map((s) => [s.id, s.score])).toEqual(before.seeds.map((s) => [s.id, s.score]));
    expect(replay.seeds.map((s) => s.entity!.source_count)).toEqual([1]);
    expect(Object.fromEntries(replay.subgraph.entities.map((e) => [e.id, e.source_count]))).toEqual({
      "project:orchid-east": 1,
      "project:orchid-west": 1,
    });
  });

  it("reinserting the same text keeps the version as first stored", async () => {
    const g = open();
    await g.insert.facts({ entities: PEOPLE });
    await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: at(2020) });
    await g.insert.text("Ann joined Acme.", { source_id: "dated", event_time: at(2020) });
    await g.insert.text("Ann joined Acme.", { source_id: "dated", event_time: at(2024) });
    const lines = (await g.retrieve("Ann Acme", { as_of: at(2021) })).context.split("\n");
    expect(lines).toContain("SOURCE | Ann joined Acme.");
  });

  it("known_at quotes an entity passage once its evidence was recorded and a text match once stored", async () => {
    let names = ["Ann"];
    const extractor: Extractor = {
      extract: async () => ({ entities: names.map((name) => ({ type: "Person", name })) }),
    };
    const g = open({ extractor });
    const bob = (await g.entities.create("Bob", "Person")).id;
    await g.insert.text("Ann met Bob.", { source_id: "note" });
    const learned = await instant();
    names = ["Ann", "Bob"];
    await g.insert.text("Ann met Bob.", { source_id: "note", force: true });
    expect((await g.retrieve(null, { entity_ids: [bob] })).context).toContain("Ann met Bob.");
    expect((await g.retrieve(null, { entity_ids: [bob], known_at: learned })).context).not.toContain("Ann met Bob.");
    expect((await g.retrieve("Bob", { known_at: learned })).context).toContain("Ann met Bob.");
  });

  it("a supersede rerun enforces the cap, keeps the newest fact, and warns once per retired relation", async () => {
    for (const order of [1, -1]) {
      const g = await graph();
      const rels = [annAt("acme", 2020), annAt("globex", 2021)];
      if (order < 0) rels.reverse();
      await insert(g, rels);
      const res = await insert(g, rels, "supersede");
      expect(res.warnings.map((w) => w.code)).toEqual([
        order > 0 ? "relation_superseded" : "contradiction_out_of_order",
      ]);
      expect((await g.relations.list()).items.map((r) => r.id)).toEqual([GLOBEX]);
      const [old] = await g.relations.versions(ACME);
      expect([old!.is_current, old!.invalidated_by, old!.invalidated_at]).toEqual([false, GLOBEX, at(2021)]);
    }
    const h = await graph();
    await insert(h, [annAt("acme")]);
    await insert(h, [annAt("globex")]);
    const changed = await insert(h, [annAt("acme", undefined, { r: 1 })], "supersede");
    expect(changed.warnings.map((w) => w.code)).toEqual(["relation_superseded"]);
    expect((await h.relations.list()).items.map((r) => r.id)).toEqual([ACME]);
  });

  it("a retired fact is invalidated by the next newer one", async () => {
    const rels = [annAt("acme", 2019), annAt("initech", 2020), annAt("globex", 2022)];
    const initech = ids.relationId("person:ann", "WORKS_AT", "company:initech");
    const warned = await graph();
    await insert(warned, rels);
    await insert(warned, rels, "supersede");
    const late = await graph("supersede");
    for (const rel of [rels[1]!, rels[2]!, rels[0]!]) await insert(late, [rel]);
    for (const g of [warned, late]) {
      const [acme] = await g.relations.versions(ACME);
      const [mid] = await g.relations.versions(initech);
      expect([acme!.invalidated_by, acme!.invalidated_at]).toEqual([initech, at(2020)]);
      expect([mid!.invalidated_by, mid!.invalidated_at]).toEqual([GLOBEX, at(2022)]);
      const valid = async (when: Date) =>
        new Set((await g.retrieve("Ann", { as_of: when })).subgraph.relations.map((r) => r.id));
      expect(await valid(new Date(Date.UTC(2019, 5, 1)))).toEqual(new Set([ACME]));
      expect(await valid(new Date(Date.UTC(2020, 5, 1)))).toEqual(new Set([initech]));
      expect(await valid(at(2023))).toEqual(new Set([GLOBEX]));
    }
  });

  it("known_at keeps the retirement a late middle fact corrected", async () => {
    const g = await graph("supersede");
    await g.insert.facts({ entities: [{ type: "Company", name: "Initech" }] });
    const acme = await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: at(2020) });
    const initech = await g.relations.create("person:ann", "WORKS_AT", "company:initech", { event_time: at(2024) });
    const learned = await instant();
    const globex = await g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: at(2022) });
    const held = async (year: number, options: object = {}) =>
      new Set(
        (await g.retrieve("Ann", { as_of: new Date(Date.UTC(year, 5, 1)), ...options })).subgraph.relations.map(
          (r) => r.id,
        ),
      );
    expect([await held(2021), await held(2023), await held(2025)]).toEqual([
      new Set([acme.id]),
      new Set([globex.id]),
      new Set([initech.id]),
    ]);
    const known = { known_at: learned };
    expect([await held(2021, known), await held(2023, known), await held(2025, known)]).toEqual([
      new Set([acme.id]),
      new Set([acme.id]),
      new Set([initech.id]),
    ]);
    const [fresh, old] = await g.relations.versions(acme.id);
    expect([old!.invalidated_by, fresh!.invalidated_by, fresh!.revision]).toEqual([
      initech.id,
      globex.id,
      old!.revision + 1,
    ]);
  });

  it("correcting an undated relation keeps its effective time", async () => {
    const g = await graph("supersede");
    const start = await instant();
    const acme = await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    await g.relations.create("person:ann", "WORKS_AT", "company:initech", {
      event_time: new Date(start.getTime() + 86_400_000),
    });
    const point = await instant();
    const before = await instant();
    const globex = await g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: point });
    const after = await instant();

    const held = async (options: object = {}) =>
      new Set((await g.retrieve("Ann", { as_of: point, ...options })).subgraph.relations.map((r) => r.id));
    expect(await held()).toEqual(new Set([globex.id]));
    expect(await held({ known_at: after })).toEqual(new Set([globex.id]));
    expect(await held({ known_at: before })).toEqual(new Set([acme.id]));
    const [fresh, old] = await g.relations.versions(acme.id);
    expect(fresh!.event_time).toEqual(old!.created_at);
    expect(fresh!.created_at).toEqual(fresh!.invalidated_known_at);
    expect([fresh!.invalidated_by, fresh!.invalidated_at]).toEqual([globex.id, point]);
  });

  it("resettling a corrected undated relation keeps its effective time", async () => {
    const g = await graph("supersede");
    const start = await instant();
    const acme = await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    const initech = await g.relations.create("person:ann", "WORKS_AT", "company:initech", {
      event_time: new Date(start.getTime() + 172_800_000),
    });
    const point = await instant();
    const globex = await g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: point });
    const before = await instant();
    const prior = new Set(
      (await g.retrieve("Ann", { as_of: point, known_at: before })).subgraph.relations.map((r) => r.id),
    );
    expect(prior).toEqual(new Set([globex.id]));
    await g.relations.delete(globex.id);

    const held = new Set((await g.retrieve("Ann", { as_of: point })).subgraph.relations.map((r) => r.id));
    expect(held).toEqual(new Set([acme.id]));
    const versions = await g.relations.versions(acme.id);
    expect(versions[0]!.invalidated_by).toEqual(initech.id);
    expect(versions[0]!.event_time).toEqual(versions[versions.length - 1]!.created_at);
    expect(versions[0]!.created_at).toEqual(versions[0]!.invalidated_known_at);
  });

  it("a late middle fact corrects the retired history it lands in", async () => {
    const [acme, globex, initech] = [annAt("acme", 2020), annAt("globex", 2022), annAt("initech", 2024)];
    const initechId = ids.relationId("person:ann", "WORKS_AT", "company:initech");
    for (const order of [
      [acme, globex, initech],
      [acme, initech, globex],
      [initech, acme, globex],
    ]) {
      const g = await graph("supersede");
      for (const rel of order) await insert(g, [rel!]);
      const [first] = await g.relations.versions(ACME);
      const [mid] = await g.relations.versions(GLOBEX);
      expect([first!.invalidated_by, first!.invalidated_at]).toEqual([GLOBEX, at(2022)]);
      expect([mid!.invalidated_by, mid!.invalidated_at]).toEqual([initechId, at(2024)]);
      const valid = async (when: Date) =>
        new Set((await g.retrieve("Ann", { as_of: when })).subgraph.relations.map((r) => r.id));
      expect(await valid(new Date(Date.UTC(2021, 5, 1)))).toEqual(new Set([ACME]));
      expect(await valid(at(2023))).toEqual(new Set([GLOBEX]));
      expect(await valid(at(2025))).toEqual(new Set([initechId]));
    }
  });

  it("a relation ends at the earliest endpoint that displaces it in any order", async () => {
    const spec: Schema = {
      entities: [{ name: "Person" }, { name: "Company" }],
      relations: [
        { type: "WORKS_AT", from: { types: ["Person"], max_count: 1 }, to: { types: ["Company"], max_count: 1 } },
      ],
    };
    const entities = [
      { type: "Person", name: "Ann" },
      { type: "Person", name: "Bob" },
      ...["Acme", "Globex", "Initech"].map((name) => ({ type: "Company", name })),
    ];
    const link = (person: string, company: string, year: number) => ({
      from_entity: `person:${person}`,
      type: "WORKS_AT",
      to_entity: `company:${company}`,
      event_time: at(year),
    });
    const rels = [
      link("ann", "acme", 2020),
      link("ann", "globex", 2024),
      link("bob", "acme", 2022),
      link("ann", "initech", 2026),
    ];
    const annAcme = ids.relationId("person:ann", "WORKS_AT", "company:acme");
    const bobAcme = ids.relationId("person:bob", "WORKS_AT", "company:acme");
    for (const batches of [[[0], [1], [2]], [[2], [1], [0]], [[0], [3], [1, 2]], [[0, 1, 2, 3]]]) {
      const g = open({ schema: spec, contradiction: "supersede" });
      await g.insert.facts({ entities });
      for (const batch of batches) await g.insert.facts({ relations: batch.map((i) => rels[i]!) });
      const [ended] = await g.relations.versions(annAcme);
      expect([ended!.invalidated_by, ended!.invalidated_at], JSON.stringify(batches)).toEqual([bobAcme, at(2022)]);
      expect((await g.relations.get(bobAcme))?.is_current).toBe(true);
    }

    const subms = open({ schema: spec, contradiction: "supersede" });
    await subms.insert.facts({
      entities,
      relations: [
        {
          from_entity: "person:ann",
          type: "WORKS_AT",
          to_entity: "company:acme",
          event_time: "2024-01-01T00:00:00.000100Z",
        },
        {
          from_entity: "person:ann",
          type: "WORKS_AT",
          to_entity: "company:globex",
          event_time: "2024-01-01T00:00:00.000300Z",
        },
        {
          from_entity: "person:bob",
          type: "WORKS_AT",
          to_entity: "company:acme",
          event_time: "2024-01-01T00:00:00.000200Z",
        },
      ],
    });
    const [subEnded] = await subms.relations.versions(annAcme);
    expect([subEnded!.invalidated_by, jsonIso(subEnded!.invalidated_at!)]).toEqual([
      bobAcme,
      "2024-01-01T00:00:00.000200Z",
    ]);

    const lateSubms = open({ schema: spec, contradiction: "supersede" });
    await lateSubms.insert.facts({
      entities,
      relations: [
        {
          from_entity: "person:ann",
          type: "WORKS_AT",
          to_entity: "company:acme",
          event_time: "2024-01-01T00:00:00.000100Z",
        },
        {
          from_entity: "person:bob",
          type: "WORKS_AT",
          to_entity: "company:acme",
          event_time: "2024-01-01T00:00:00.000300Z",
        },
      ],
    });
    await lateSubms.insert.facts({
      relations: [
        {
          from_entity: "person:ann",
          type: "WORKS_AT",
          to_entity: "company:initech",
          event_time: "2024-01-01T00:00:00.000200Z",
        },
      ],
    });
    const annInitech = ids.relationId("person:ann", "WORKS_AT", "company:initech");
    const [corrected] = await lateSubms.relations.versions(annAcme);
    expect([corrected!.revision, corrected!.invalidated_by, jsonIso(corrected!.invalidated_at!)]).toEqual([
      2,
      annInitech,
      "2024-01-01T00:00:00.000200Z",
    ]);
  });

  it("source-withdrawn relations stay out of supersede history", async () => {
    let g = await graph("supersede");
    await g.insert.facts({ relations: [annAt("acme", 2020)] }, { source_id: "src-acme" });
    await g.insert.text("nothing happened.", { source_id: "src-acme", replace_source: true });
    const older = await g.insert.facts({ relations: [annAt("globex", 2019)] }, { source_id: "src-globex" });
    expect(older.warnings).toEqual([]);
    expect((await g.relations.list({ from_entity: "person:ann" })).items.map((r) => r.id)).toEqual([GLOBEX]);
    let [acme] = await g.relations.versions(ACME);
    expect([acme!.revision, acme!.is_current]).toEqual([1, false]);
    expect(acme!.invalidated_by?.startsWith("sv:")).toBe(true);

    g = open({ schema: SPEC, contradiction: "supersede", resolver: "default" });
    const annSmith = "person:ann-smith";
    const smithAcme = ids.relationId(annSmith, "WORKS_AT", "company:acme");
    await g.insert.facts(
      {
        entities: [...PEOPLE, { type: "Person", name: "Ann Smith", aliases: ["Annie"] }],
        relations: [{ from_entity: annSmith, type: "WORKS_AT", to_entity: "company:acme", event_time: at(2020) }],
      },
      { source_id: "src-withdrawn" },
    );
    await g.insert.text("nothing happened.", { source_id: "src-withdrawn", replace_source: true });
    await g.entities.update(annSmith, { aliases: ["Annie"] });
    await g.insert.facts(
      { relations: [{ from_entity: annSmith, type: "WORKS_AT", to_entity: "company:globex", event_time: at(2024) }] },
      { source_id: "src-globex" },
    );
    const merged = await g.insert.facts(
      {
        entities: [{ type: "Person", name: "Annie" }],
        relations: [
          { from_entity: "person:annie", type: "WORKS_AT", to_entity: "company:initech", event_time: at(2022) },
        ],
      },
      { source_id: "src-initech" },
    );
    [acme] = await g.relations.versions(smithAcme);
    expect([acme!.revision, acme!.is_current]).toEqual([1, false]);
    expect(acme!.invalidated_by?.startsWith("sv:")).toBe(true);
    await g.entities.unmerge(merged.merges[0]!.id);
    const [after] = await g.relations.versions(smithAcme);
    expect([after!.revision, after!.is_current, after!.invalidated_by]).toEqual([1, false, acme!.invalidated_by]);

    const judge: LLMClient = {
      generate: async ({ output }) => output.parse({ retired: [1] }),
    };
    const llmSpec: Schema = { ...SPEC, relations: [...(SPEC.relations ?? []), { type: "LEFT" }] };
    g = open({ schema: llmSpec, contradiction: "llm", llm: judge });
    await g.insert.facts({ entities: PEOPLE, relations: [annAt("acme", 2020)] });
    await g.relations.create("person:ann", "LEFT", "company:acme", { event_time: at(2022) });
    const late = await g.insert.facts({ relations: [annAt("globex", 2019)] });
    expect(late.warnings.map((w) => w.code)).toEqual(["contradiction_out_of_order"]);
    expect((await g.relations.list({ from_entity: "person:ann", type: "WORKS_AT" })).items).toEqual([]);
  });

  const current = async (g: SelfGraph) =>
    (await g.relations.list({ from_entity: "person:ann" })).items.map((r) => r.id);

  it("deleting the relation that superseded another restores it", async () => {
    const removals = [
      (g: SelfGraph) => g.relations.delete(GLOBEX),
      (g: SelfGraph) => g.entities.delete("company:globex"),
    ];
    for (const remove of removals) {
      const g = await graph("supersede");
      await insert(g, [annAt("acme", 2020)]);
      await insert(g, [annAt("globex", 2023)]);
      expect((await remove(g)).restored_relations).toBe(1);
      expect(await current(g)).toEqual([ACME]);
      const [newest, retired] = await g.relations.versions(ACME);
      expect([newest!.revision, newest!.is_current, newest!.invalidated_by]).toEqual([2, true, null]);
      expect([newest!.event_time, retired!.invalidated_by]).toEqual([at(2020), GLOBEX]);
      const tombstone = (await g.diff("1900-01-01")).relations_deleted.find((t) => t.id === GLOBEX);
      expect(tombstone!.deleted_at).toEqual(newest!.created_at);
      const valid = (await g.retrieve("Ann", { as_of: at(2024) })).subgraph.relations.map((r) => r.id);
      expect(valid).toEqual([ACME]);
      expect((await g.relations.delete(ACME)).restored_relations).toBe(0);
    }
  });

  it("deleting the newest equal-time relation restores the later write", async () => {
    const orders = [
      ["acme", "globex", "initech"],
      ["acme", "initech", "globex"],
      ["globex", "acme", "initech"],
      ["globex", "initech", "acme"],
      ["initech", "acme", "globex"],
      ["initech", "globex", "acme"],
    ];
    for (const companies of orders) {
      const g = await graph("supersede");
      const rids = companies.map((company) => ids.relationId("person:ann", "WORKS_AT", `company:${company}`));
      for (const company of companies) await insert(g, [annAt(company, 2023)]);
      expect((await g.relations.delete(rids[2]!)).restored_relations).toBe(1);
      expect(await current(g)).toEqual([rids[1]]);
      const [first] = await g.relations.versions(rids[0]!);
      expect([first!.is_current, first!.invalidated_by, first!.invalidated_at]).toEqual([false, rids[1], at(2023)]);
      const restored = (await g.relations.versions(rids[1]!))[0]!;
      expect([restored.revision, restored.is_current, restored.event_time]).toEqual([2, true, at(2023)]);
      expect((await g.relations.delete(rids[1]!)).restored_relations).toBe(1);
      expect(await current(g)).toEqual([rids[0]]);
    }
  });

  it("deleting an intermediate equal-time relation preserves the original write order", async () => {
    const permutations = (items: string[]): string[][] =>
      items.length <= 1
        ? [items]
        : items.flatMap((item, i) =>
            permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]),
          );
    for (const companies of permutations(["acme", "globex", "initech", "hooli"])) {
      const g = await graph("supersede");
      await g.insert.facts({ entities: [{ type: "Company", name: "Hooli" }] });
      const rids = companies.map((company) => ids.relationId("person:ann", "WORKS_AT", `company:${company}`));
      for (const company of companies) await insert(g, [annAt(company, 2023)]);
      expect((await g.relations.delete(rids[1]!)).restored_relations).toBe(0);
      expect((await g.relations.delete(rids[3]!)).restored_relations).toBe(1);
      expect(await current(g)).toEqual([rids[2]]);
    }
  });

  it("a retired relation that still does not fit is re-pointed to what displaces it", async () => {
    const initech = ids.relationId("person:ann", "WORKS_AT", "company:initech");
    const jobs = async () => {
      const g = await graph("supersede");
      for (const [company, year] of [
        ["acme", 2019],
        ["globex", 2020],
        ["initech", 2022],
      ] as const) {
        await insert(g, [annAt(company, year)]);
      }
      return g;
    };
    let g = await jobs();
    expect((await g.relations.delete(GLOBEX)).restored_relations).toBe(0);
    expect(await current(g)).toEqual([initech]);
    let [acme] = await g.relations.versions(ACME);
    expect([acme!.is_current, acme!.invalidated_by, acme!.invalidated_at]).toEqual([false, initech, at(2022)]);
    const valid = await g.retrieve("Ann", { as_of: new Date(Date.UTC(2021, 0, 1)) });
    expect(valid.subgraph.relations.map((r) => r.id)).toEqual([ACME]);

    g = await jobs();
    expect((await g.relations.delete(initech)).restored_relations).toBe(1);
    expect(await current(g)).toEqual([GLOBEX]);
    [acme] = await g.relations.versions(ACME);
    expect([acme!.is_current, acme!.invalidated_by, acme!.invalidated_at]).toEqual([false, GLOBEX, at(2020)]);
  });

  it("dedupe re-points what a folded duplicate retired to the survivor", async () => {
    const g = await graph("supersede");
    const bob = await g.relations.create("person:bob", "CEO_OF", "company:acme", { event_time: at(2020) });
    await g.relations.create("person:ann", "CEO_OF", "company:acme", { id: "relation:c2", event_time: at(2022) });
    expect((await g.relations.versions(bob.id))[0]!.invalidated_by).toBe("relation:c2");
    await g.relations.create("person:ann", "CEO_OF", "company:acme", { id: "relation:c1", contradiction: "warn" });
    await g.maintenance.dedupeRelations({ dry_run: false });
    expect((await g.relations.versions(bob.id))[0]!.invalidated_by).toBe("relation:c1");
  });

  it("a delete settles the whole endpoint again, newest first", async () => {
    const usesSpec: Schema = {
      entities: [{ name: "Person" }, { name: "Tool" }],
      relations: [{ type: "USES", from: { types: ["Person"], max_count: 2 } }],
    };
    const uses = (tool: string) => ids.relationId("person:ann", "USES", `tool:${tool}`);
    const tools = async (...names: string[]) => {
      const g = open({ schema: usesSpec, contradiction: "supersede" });
      const entities = [
        { type: "Person", name: "Ann" },
        ...["a", "b", "c", "d"].map((name) => ({ type: "Tool", name })),
      ];
      await g.insert.facts({ entities });
      for (const [i, name] of names.entries()) {
        await g.relations.create("person:ann", "USES", `tool:${name}`, { event_time: at(2020 + i) });
      }
      return g;
    };
    let g = await tools("a", "b", "c", "d");
    expect((await g.relations.delete(uses("c"))).restored_relations).toBe(1);
    expect((await current(g)).sort()).toEqual([uses("b"), uses("d")].sort());
    const [a] = await g.relations.versions(uses("a"));
    expect([a!.is_current, a!.invalidated_by, a!.invalidated_at]).toEqual([false, uses("d"), at(2023)]);

    g = await tools("a", "b", "c");
    expect((await g.relations.delete(uses("b"))).restored_relations).toBe(1);
    expect((await current(g)).sort()).toEqual([uses("a"), uses("c")].sort());
  });

  it("a delete counts retired history at the other endpoint", async () => {
    const spec: Schema = {
      entities: [{ name: "Person" }, { name: "Company" }],
      relations: [
        { type: "WORKS_AT", from: { types: ["Person"], max_count: 1 }, to: { types: ["Company"], max_count: 1 } },
      ],
    };
    const g = open({ schema: spec, contradiction: "supersede" });
    await g.insert.facts({
      entities: [
        ...["Ann", "Bob"].map((name) => ({ type: "Person", name })),
        ...["Acme", "Globex", "Initech"].map((name) => ({ type: "Company", name })),
      ],
    });
    for (const [person, company, year] of [
      ["ann", "acme", 2020],
      ["ann", "globex", 2021],
      ["bob", "acme", 2022],
      ["bob", "initech", 2023],
    ] as const) {
      await insert(g, [
        { from_entity: `person:${person}`, type: "WORKS_AT", to_entity: `company:${company}`, event_time: at(year) },
      ]);
    }
    const bobAcme = ids.relationId("person:bob", "WORKS_AT", "company:acme");
    expect((await g.relations.delete(GLOBEX)).restored_relations).toBe(0);
    const [newest, first] = await g.relations.versions(ACME);
    expect([newest!.is_current, newest!.invalidated_by, newest!.invalidated_at]).toEqual([false, bobAcme, at(2022)]);
    expect([newest!.revision, first!.invalidated_by]).toEqual([first!.revision + 1, GLOBEX]);
    const valid = await g.retrieve("Ann", { as_of: new Date(Date.UTC(2021, 5, 1)) });
    expect(valid.subgraph.relations.map((r) => r.id)).toEqual([ACME]);
  });

  for (const how of ["insert", "update"] as const) {
    const backdate = (g: SelfGraph, rid: string, rel: { event_time?: string }) =>
      how === "insert" ? insert(g, [rel]) : g.relations.update(rid, { event_time: rel.event_time });

    it(`moving the superseding fact earlier by ${how} reinstates the relation it retired`, async () => {
      const g = await graph("supersede");
      await insert(g, [annAt("acme", 2020)]);
      await insert(g, [annAt("globex", 2022)]);
      const learned = await instant();
      const moved = await backdate(g, GLOBEX, annAt("globex", 2019));
      if ("id" in moved) {
        expect([moved.id, moved.is_current, moved.invalidated_by]).toEqual([GLOBEX, false, ACME]);
        expect(moved.warnings).toEqual([]);
      }
      const [acme, old] = await g.relations.versions(ACME);
      const [globex] = await g.relations.versions(GLOBEX);
      expect([acme!.is_current, acme!.revision, acme!.event_time, acme!.invalidated_by]).toEqual([
        true,
        2,
        at(2020),
        null,
      ]);
      expect([old!.is_current, old!.invalidated_by, old!.invalidated_at]).toEqual([false, GLOBEX, at(2022)]);
      expect([globex!.is_current, globex!.invalidated_by, globex!.invalidated_at]).toEqual([false, ACME, at(2020)]);
      expect((await g.relations.list()).items.map((r) => r.id)).toEqual([ACME]);
      const valid = async (when: Date, options: object = {}) =>
        (await g.retrieve("Ann", { as_of: when, ...options })).subgraph.relations.map((r) => r.id);
      expect(await valid(new Date(Date.UTC(2019, 5, 1)))).toEqual([GLOBEX]);
      expect([await valid(at(2021)), await valid(at(2023))]).toEqual([[ACME], [ACME]]);
      expect(await valid(at(2023), { known_at: learned })).toEqual([GLOBEX]);
    });

    for (const successor of [false, true]) {
      const name = successor
        ? "stays retired when the other end displaces it"
        : "is reinstated when no end displaces it";
      it(`a relation capped at both ends ${name}, moved by ${how}`, async () => {
        const spec: Schema = {
          entities: [{ name: "Person" }, { name: "Company" }],
          relations: [
            { type: "WORKS_AT", from: { types: ["Person"], max_count: 1 }, to: { types: ["Company"], max_count: 1 } },
          ],
        };
        const link = (person: string, company: string, year: number) =>
          worksAt(`person:${person}`, `company:${company}`, year);
        const [annAcme, bobAcme, annGlobex] = [
          ["ann", "acme"],
          ["bob", "acme"],
          ["ann", "globex"],
        ].map(([person, company]) => ids.relationId(`person:${person}`, "WORKS_AT", `company:${company}`));
        const g = open({ schema: spec, contradiction: "supersede" });
        await g.insert.facts({ entities: PEOPLE });
        await insert(g, [link("ann", "acme", 2020)]);
        await insert(g, [link("ann", "globex", 2022)]);
        if (successor) await insert(g, [link("bob", "acme", 2024)]);
        await backdate(g, annGlobex!, link("ann", "globex", 2018));
        const [held] = await g.relations.versions(annAcme!);
        const [moved] = await g.relations.versions(annGlobex!);
        expect([moved!.invalidated_by, moved!.invalidated_at]).toEqual([annAcme, at(2020)]);
        expect([held!.is_current, held!.invalidated_by, held!.invalidated_at]).toEqual(
          successor ? [false, bobAcme, at(2024)] : [true, null, null],
        );
        const valid = async (when: Date) =>
          (await g.retrieve("Ann", { as_of: when })).subgraph.relations.map((r) => r.id);
        expect([await valid(at(2019)), await valid(at(2023))]).toEqual([[annGlobex], [annAcme]]);
      });
    }
  }

  it("restating a retired relation earlier by create settles the other end it sat at", async () => {
    const spec: Schema = {
      entities: [{ name: "Person" }, { name: "Company" }],
      relations: [
        { type: "WORKS_AT", from: { types: ["Person"], max_count: 1 }, to: { types: ["Company"], max_count: 1 } },
      ],
    };
    const day = (month: number, date: number): Date => new Date(Date.UTC(2020, month - 1, date));
    const settled = async (how: "insert" | "create") => {
      const g = open({ schema: spec, contradiction: "supersede" });
      await g.insert.facts({
        entities: [
          ...["Ann", "Bob", "Cy"].map((name) => ({ type: "Person", name })),
          ...["Globex", "Initech"].map((name) => ({ type: "Company", name })),
        ],
      });
      for (const [rid, person, company, when] of [
        ["y", "cy", "initech", day(8, 28)],
        ["b", "bob", "globex", day(5, 30)],
        ["z", "ann", "globex", day(9, 27)],
        ["x", "cy", "globex", day(4, 30)],
      ] as const) {
        await g.relations.create(`person:${person}`, "WORKS_AT", `company:${company}`, {
          id: `relation:${rid}`,
          event_time: when,
        });
      }
      if (how === "insert") {
        await insert(g, [
          { id: "relation:b", ...worksAt("person:bob", "company:globex"), event_time: day(3, 1).toISOString() },
        ]);
      } else {
        await g.relations.create("person:bob", "WORKS_AT", "company:globex", {
          id: "relation:b",
          event_time: day(3, 1),
        });
      }
      const [x] = await g.relations.versions("relation:x");
      const valid = await g.retrieve("Cy", { as_of: day(9, 1) });
      return [
        [x!.is_current, x!.invalidated_by, x!.invalidated_at],
        valid.subgraph.relations.map((r) => r.id),
        (await g.relations.list()).items.map((r) => r.id).sort(),
      ];
    };
    const created = await settled("create");
    expect(created).toEqual(await settled("insert"));
    expect(created).toEqual([[false, "relation:y", day(8, 28)], ["relation:y"], ["relation:y", "relation:z"]]);
  });

  it("an insert that moves a fact reports what it stored", async () => {
    const g = await graph("supersede");
    await insert(g, [annAt("acme", 2020)]);
    await insert(g, [annAt("globex", 2022)]);
    const result = await insert(g, [annAt("acme", 2020), annAt("globex", 2019)]);
    const stored = [(await g.relations.versions(ACME))[0]!, (await g.relations.versions(GLOBEX))[0]!];
    expect(asRead(result.relations)).toEqual(stored);
    expect(stored.map((r) => [r.is_current, r.invalidated_by])).toEqual([
      [true, null],
      [false, ACME],
    ]);
  });

  it("a later displacement at one end keeps a parallel relation's earlier retirement", async () => {
    for (const how of ["insert", "create"] as const) {
      const g = await cappedGraph(2, 1);
      for (const [rid, company, month] of [
        ["old", "initech", 0],
        ["new", "initech", 1],
        ["other", "acme", 11],
      ] as const) {
        const when = new Date(Date.UTC(2020, month, 15));
        if (how === "insert") {
          await insert(g, [{ id: `relation:${rid}`, ...annAt(company), event_time: when.toISOString() }]);
        } else {
          await g.relations.create("person:ann", "WORKS_AT", `company:${company}`, {
            id: `relation:${rid}`,
            event_time: when,
          });
        }
      }
      const [old] = await g.relations.versions("relation:old");
      expect([how, old!.is_current, old!.invalidated_by, old!.invalidated_at]).toEqual([
        how,
        false,
        "relation:new",
        new Date(Date.UTC(2020, 1, 15)),
      ]);
      const valid = await g.retrieve("Ann", { as_of: new Date(Date.UTC(2020, 2, 1)) });
      expect(valid.subgraph.relations.map((r) => r.id)).toEqual(["relation:new"]);
    }
  });

  it("parallel relations retire at the earliest end whatever the arrival order", async () => {
    for (const [name, [fromMax, toMax, facts]] of Object.entries(PARALLEL_ARRIVALS)) {
      const rels = facts.map(([rid, person, company, month]) => ({
        id: `relation:${rid}`,
        ...worksAt(`person:${person}`, `company:${company}`),
        event_time: new Date(Date.UTC(2020, month - 1, 15)).toISOString(),
      }));
      const arrived = await cappedGraph(fromMax, toMax);
      for (const rel of rels) await insert(arrived, [rel]);
      const batch = await cappedGraph(fromMax, toMax);
      await insert(batch, rels);
      expect([name, await retirements(arrived)]).toEqual([name, await retirements(batch)]);
    }
  });

  for (const how of ["insert", "update"] as const) {
    for (const start of [2022, 2020]) {
      it(`moving the superseding fact later by ${how} keeps the retirement it caused (start ${start})`, async () => {
        const g = await graph("supersede");
        await insert(g, [annAt("acme", 2020)]);
        await insert(g, [annAt("globex", start)]);
        if (how === "insert") await insert(g, [annAt("globex", 2025)]);
        else await g.relations.update(GLOBEX, { event_time: at(2025) });
        expect((await g.relations.get(GLOBEX))?.is_current).toBe(true);
        const versions = await g.relations.versions(ACME);
        expect(versions.map((v) => [v.is_current, v.invalidated_by, v.invalidated_at])).toEqual([
          [false, GLOBEX, at(start)],
        ]);
        const valid = async (when: Date) =>
          (await g.retrieve("Ann", { as_of: when })).subgraph.relations.map((r) => r.id);
        expect([await valid(at(2021)), await valid(at(2023)), await valid(at(2026))]).toEqual([
          [start > 2020 ? ACME : GLOBEX],
          [GLOBEX],
          [GLOBEX],
        ]);
      });
    }
  }

  for (const how of ["insert", "update"] as const) {
    it(`moving a fact later by ${how} keeps older facts until max_count newer ones have started`, async () => {
      const relations = [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 2 } }];
      const g = open({ schema: { ...SPEC, relations }, contradiction: "supersede" });
      await g.insert.facts({ entities: PEOPLE });
      const initech = ids.relationId("person:ann", "WORKS_AT", "company:initech");
      await insert(g, [annAt("acme", 2014)]);
      await insert(g, [annAt("globex", 2015)]);
      if (how === "insert") await insert(g, [annAt("globex", 2018)]);
      else await g.relations.update(GLOBEX, { event_time: at(2018) });
      await insert(g, [annAt("initech", 2018)]);
      const versions = await g.relations.versions(ACME);
      expect(versions.map((v) => [v.is_current, v.invalidated_at])).toEqual([[false, at(2018)]]);
      const valid = async (when: Date) =>
        (await g.retrieve("Ann", { as_of: when })).subgraph.relations.map((r) => r.id).sort();
      expect([await valid(at(2016)), await valid(at(2019))]).toEqual([[ACME, GLOBEX].sort(), [GLOBEX, initech].sort()]);
    });
  }

  for (const howMove of ["insert", "update"] as const) {
    for (const howFact of ["insert", "update"] as const) {
      it(`fact inside earlier stretch of moved relation is retired at arrival (move ${howMove}, fact ${howFact})`, async () => {
        const g = open({ schema: SPEC, contradiction: "supersede" });
        await g.insert.facts({ entities: PEOPLE });
        await insert(g, [annAt("acme", 2012)]);
        if (howMove === "insert") await insert(g, [annAt("acme", 2016)]);
        else await g.relations.update(ACME, { event_time: at(2016) });
        if (howFact === "insert") await insert(g, [annAt("globex", 2014)]);
        else await g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: at(2014) });
        const [globex] = await g.relations.versions(GLOBEX);
        expect([globex!.is_current, globex!.invalidated_by, globex!.invalidated_at]).toEqual([false, ACME, at(2014)]);
        const valid = async (year: number) =>
          (await g.retrieve("Ann", { as_of: at(year) })).subgraph.relations.map((r) => r.id);
        expect([await valid(2013), await valid(2015), await valid(2017)]).toEqual([[ACME], [ACME], [ACME]]);
      });
    }
  }

  it("fact dated before multiple higher ranked relations retires at earliest max_count valid", async () => {
    const relations = [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 2 } }];
    const g = open({ schema: { ...SPEC, relations }, contradiction: "supersede" });
    const companies = Array.from({ length: 5 }, (_, i) => ({ type: "Company", name: `Co${i}` }));
    await g.insert.facts({ entities: [...PEOPLE, ...companies] });
    const co = Array.from({ length: 5 }, (_, i) => ids.relationId("person:ann", "WORKS_AT", `company:co${i}`));
    await g.relations.create("person:ann", "WORKS_AT", "company:co0", { event_time: at(2016) });
    await g.insert.facts({
      relations: [{ from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:co1", event_time: at(2017) }],
    });
    await g.insert.facts({
      relations: [{ from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:co2", event_time: at(2013) }],
    });
    await g.relations.create("person:ann", "WORKS_AT", "company:co3", { event_time: at(2015) });
    await g.relations.update(co[1]!, { set_properties: { p: 1 } });
    await g.insert.facts({
      relations: [{ from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:co2", event_time: at(2019) }],
    });
    await g.relations.create("person:ann", "WORKS_AT", "company:co4", { event_time: at(2012) });
    const [co4] = await g.relations.versions(co[4]!);
    expect([co4!.is_current, co4!.invalidated_at]).toEqual([false, at(2015)]);
    const res = await g.retrieve("Ann", { as_of: new Date(Date.UTC(2015, 6, 1)) });
    expect(res.subgraph.relations.map((r) => r.id).sort()).toEqual([co[2]!, co[3]!].sort());
  });

  it("a source restating an earlier relation brings it back under supersede", () =>
    restatesEarlier(open({ contradiction: "supersede" })));

  it("a source restating an earlier capped relation brings it back under supersede", () =>
    restatesEarlier(open({ contradiction: "supersede", schema: SPEC })));

  for (const schema of [undefined, SPEC])
    it(`a source restating a relation before its retirement leaves it retired (schema ${!!schema})`, async () => {
      const g = open({ contradiction: "supersede", ...(schema ? { schema } : {}) });
      await note(g, "acme", 0, new Date(Date.UTC(2020, 0, 1)));
      await note(g, "globex", 1, new Date(Date.UTC(2020, 5, 1)));
      const res = await note(g, "acme", 2, new Date(Date.UTC(2019, 0, 1)));
      expect(res.relations.map((r) => [r.id, r.is_current])).toEqual([[ACME, false]]);
      expect(await currentIds(g)).toEqual([GLOBEX]);
    });

  it("a replaced source brings back only the displaced relations it states", async () => {
    let g = open({ contradiction: "supersede", schema: SPEC });
    await note(g, "acme", 0, new Date(Date.UTC(2020, 2, 1)));
    const res = await note(g, "globex", 1, at(2020));
    expect(res.relations.map((r) => [r.id, r.is_current])).toEqual([[GLOBEX, false]]);
    expect(await currentIds(g)).toEqual([ACME]);

    g = open({ contradiction: "supersede", schema: SPEC });
    await note(g, "acme", 0);
    await note(g, "globex", 1);
    await note(g, null, 2);
    expect(await currentIds(g)).toEqual([]);
  });

  it("a removed source settles under the call schema and mode", async () => {
    const acme = employer("Acme", 2020);
    const cases = [
      [null, { schema: SPEC }, [ACME]],
      [SPEC, { contradiction: "warn" as const }, []],
    ] as const;
    for (const [schema, options, expected] of cases) {
      const g = open({ contradiction: "supersede", schema, extractor: employerLines });
      await g.insert.sync({ "acme.md": acme, "globex.md": employer("Globex", 2022) }, { schema: SPEC });
      expect(await currentIds(g)).toEqual([GLOBEX]);
      await g.insert.sync({ "acme.md": acme }, { remove_missing: true, ...options });
      expect(await currentIds(g)).toEqual(expected);
    }
  });

  it("a removed source brings back the relation another source still states", async () => {
    let g = open({ contradiction: "supersede", schema: SPEC, extractor: employerLines });
    await g.insert.sync(
      { "acme.md": employer("Acme", 2020), "globex.md": employer("Globex", 2022) },
      { remove_missing: true },
    );
    expect(await currentIds(g)).toEqual([GLOBEX]);
    const res = await g.insert.sync({ "acme.md": employer("Acme", 2020) }, { remove_missing: true });
    expect(res.sources.map((s) => [s.source_id, s.status])).toEqual([
      ["acme.md", "unchanged"],
      ["globex.md", "removed"],
    ]);
    expect(await currentIds(g)).toEqual([ACME]);

    g = open({ contradiction: "supersede", schema: SPEC, extractor: employerLines });
    await g.insert.sync({ "note.md": employer("Acme", 2020) }, { remove_missing: true });
    await g.insert.sync({ "note.md": employer("Globex", 2022) }, { remove_missing: true });
    await g.insert.sync({}, { remove_missing: true });
    expect(await currentIds(g)).toEqual([]);
  });

  it("a removed source restores the displaced relation after the removed one ends", async () => {
    const g = open({ contradiction: "supersede", schema: SPEC, extractor: employerLines });
    const acme = employer("Acme", 2020);
    await g.insert.sync({ "acme.md": acme, "globex.md": employer("Globex", 2022) }, { remove_missing: true });
    await g.insert.sync({ "acme.md": acme }, { remove_missing: true });
    expect(await currentIds(g)).toEqual([ACME]);
    const employers = await g.neighbors("person:ann", { types: ["WORKS_AT"], direction: "out", as_of: "2023-06-01" });
    expect(employers.neighbors.map((n) => n.entity.id)).toEqual(["company:globex"]);
    const [ended] = await g.relations.versions(GLOBEX);
    expect((await g.relations.get(ACME))!.event_time).toEqual(ended!.invalidated_at);
  });

  it.each([
    {
      name: "together",
      years: { Globex: 2015, Acme: 2021, Initech: 2023 },
      removals: [["Acme", "Initech"]],
      employers: [
        ["2022-06-01", "acme"],
        [undefined, "globex"],
      ],
    },
    {
      name: "one by one",
      years: { Acme: 2017, Globex: 2019, Initech: 2020 },
      removals: [["Globex"], ["Initech"]],
      employers: [
        ["2019-06-01", "globex"],
        ["2021-06-01", "initech"],
        [undefined, "acme"],
      ],
    },
  ])(
    "removed sources restore the displaced relation after every removed one ends ($name)",
    async ({ years, removals, employers }) => {
      const g = open({ contradiction: "supersede", schema: SPEC, extractor: employerLines });
      const files: Record<string, string> = {};
      for (const [company, year] of Object.entries(years)) {
        files[`${company.toLowerCase()}.md`] = employer(company, year);
        await g.insert.sync({ ...files });
      }
      for (const gone of removals) {
        for (const company of gone) delete files[`${company.toLowerCase()}.md`];
        await g.insert.sync({ ...files }, { remove_missing: true });
      }
      for (const [asOf, company] of employers) {
        const found = await g.neighbors("person:ann", { types: ["WORKS_AT"], direction: "out", as_of: asOf });
        expect(found.neighbors.map((n) => n.entity.id)).toEqual([`company:${company}`]);
      }
    },
  );

  it("a source edit brings back the relation another source still states", async () => {
    const g = open({ contradiction: "supersede", schema: SPEC });
    await g.insert.text("Ann works at Acme.", {
      source_id: "acme",
      facts: { entities: PEOPLE, relations: [annAt("acme", 2020)] },
    });
    await note(g, "globex", 0);
    expect(await currentIds(g)).toEqual([GLOBEX]);
    await note(g, null, 1);
    expect(await currentIds(g)).toEqual([ACME]);
  });

  it("reads entity property edits as of a time and known at a time", async () => {
    const g = open();
    const ann = (title: string) => ({ entities: [{ type: "Person", name: "Ann", properties: { title } }] });
    await g.insert.facts(ann("Engineer"));
    const first = await instant();
    await g.entities.update("person:ann", { properties: { title: "CTO" } });
    const second = await instant();
    await g.insert.facts(ann("CEO"));
    const third = await instant();
    await g.maintenance.migrateAttributes("Person", "rename", { from_key: "title", to_key: "role", dry_run: false });
    await g.maintenance.decay({ dry_run: false });
    await g.maintenance.renameType("Person", "Human", { dry_run: false });
    const props = async (at: { as_of?: Date; known_at?: Date } = {}) => {
      const result = await g.retrieve("Ann", at);
      expect(result.seeds[0]!.entity!.properties).toEqual(result.subgraph.entities[0]!.properties);
      return result.subgraph.entities[0]!.properties;
    };
    expect(await props({ as_of: first })).toEqual({ title: "Engineer" });
    expect(await props({ as_of: second })).toEqual({ title: "CTO" });
    expect((await g.retrieve("Ann", { as_of: second })).context).toContain("Ann [Human] {title=CTO}");
    expect(await props({ as_of: third })).toEqual({ title: "CEO" });
    expect(await props()).toEqual({ role: "CEO" });
    expect(await props({ as_of: third, known_at: first })).toEqual({ title: "Engineer" });
    expect((await g.neighbors("human:ann", { as_of: first })).start.properties).toEqual({ title: "Engineer" });
    expect((await g.search("Ann", { as_of: second })).hits[0]!.entity!.properties).toEqual({ title: "CTO" });
  });

  it("reads entity property edits on checkAnswerable as of and known at a time", async () => {
    const g = open();
    await g.insert.facts({ entities: [{ type: "Person", name: "Ann", properties: { title: "Engineer" } }] });
    const first = await instant();
    await g.entities.update("person:ann", { properties: { salary: 100 }, remove_properties: ["title"] });
    const second = await instant();
    await g.maintenance.migrateAttributes("Person", "rename", {
      from_key: "salary",
      to_key: "compensation",
      dry_run: false,
    });
    const judge = async (question: string, at: { as_of?: Date; known_at?: Date } = {}) => {
      const report = await g.checkAnswerable(question, at);
      return [report.verdict, report.missing] as const;
    };
    expect(await judge("what is Ann's title", { as_of: first })).toEqual(["answerable", []]);
    expect(await judge("what is Ann's salary", { as_of: first })).toEqual(["partial", ["salary"]]);
    expect(await judge("what is Ann's title", { known_at: first })).toEqual(["answerable", []]);
    expect(await judge("what is Ann's salary", { known_at: first })).toEqual(["partial", ["salary"]]);
    expect(await judge("what is Ann's title", { as_of: second, known_at: first })).toEqual(["answerable", []]);
    expect(await judge("what is Ann's salary", { as_of: second, known_at: first })).toEqual(["partial", ["salary"]]);
    expect(await judge("what is Ann's salary", { as_of: second })).toEqual(["answerable", []]);
    expect(await judge("what is Ann's title", { as_of: second })).toEqual(["partial", ["title"]]);
    expect(await judge("what is Ann's compensation", { as_of: second })).toEqual(["partial", ["compensation"]]);
    expect(await judge("what is Ann's compensation")).toEqual(["answerable", []]);
    expect(await judge("what is Ann's salary")).toEqual(["partial", ["salary"]]);
  });

  it("takes as_of and known_at on point reads like retrieve", async () => {
    const g = open();
    await g.insert.facts({ entities: [{ type: "Person", name: "Ann", properties: { title: "Engineer" } }] });
    const first = await instant();
    await g.entities.update("person:ann", { properties: { title: "CTO" } });
    const second = await instant();
    await g.entities.create("Zed", "Person");
    await g.entities.create("Acme", "Company");
    const rel = await g.relations.create("person:zed", "KNOWS", "company:acme", { event_time: at(2020) });
    const pref = await g.preferences.create("person:ann", "likes", "company:acme", { event_time: at(2022) });
    const zed = await g.decisions.create("Hire", {
      actor_entity: "person:zed",
      outcome_entity: "company:acme",
      event_time: at(2020),
    });
    const ann = await g.decisions.create("Join", { actor_entity: "person:ann", event_time: at(2020) });

    expect((await g.entities.get("person:ann", { as_of: first }))!.properties).toEqual({ title: "Engineer" });
    expect((await g.entities.get("person:ann", { as_of: second }))!.properties).toEqual({ title: "CTO" });
    expect((await g.entities.get("person:ann", { known_at: first }))!.properties).toEqual({ title: "Engineer" });
    expect(await g.entities.get("person:ann", { as_of: at(2021) })).not.toBeNull();
    expect((await g.entities.get("person:ann", { as_of: at(2023) }))!.properties).toEqual({ title: "Engineer" });
    expect((await g.entities.get("person:zed", { as_of: at(2021) }))!.id).toBe("person:zed");
    expect(await g.entities.get("person:zed", { as_of: at(2019) })).toBeNull();
    expect(await g.relations.get(rel.id, { as_of: at(2019) })).toBeNull();
    expect((await g.relations.get(rel.id, { as_of: at(2021) }))!.id).toBe(rel.id);
    expect(await g.relations.get(rel.id, { known_at: first })).toBeNull();
    expect(await g.preferences.get(pref.id, { as_of: at(2021) })).toBeNull();
    expect((await g.preferences.get(pref.id, { as_of: at(2023) }))!.id).toBe(pref.id);
    expect((await g.decisions.get(zed.id, { as_of: at(2021) }))!.id).toBe(zed.id);
    expect(await g.decisions.get(zed.id, { as_of: at(2019) })).toBeNull();
    expect((await g.decisions.get(ann.id, { as_of: at(2021) }))!.id).toBe(ann.id);
    expect((await g.decisions.get(ann.id, { as_of: at(2023) }))!.id).toBe(ann.id);
    expect((await g.decisions.get(ann.id))!.id).toBe(ann.id);
    await expect(g.entities.get("person:ann", { as_of: "yesterday" })).rejects.toThrow(/invalid as_of/);
    await expect(g.entities.get("person:ann", { valid_from: "2020" } as never)).rejects.toThrow(
      "unknown option 'valid_from' for entities.get (valid options: as_of, known_at)",
    );
  });

  it("a decision reads with the status stored at known_at", async () => {
    const g = open();
    await g.entities.create("Ann", "Person");
    const hire = { decisions: [{ title: "Hire", actor_entity: "person:ann", status: "active" as const }] };
    const [dec] = (await g.insert.facts(hire, { source_id: "note" })).decisions;
    const times = [await instant()];
    await g.sources.retire("note");
    times.push(await instant());
    await g.decisions.update(dec!.id, { status: "completed" });
    times.push(await instant());
    await g.decisions.update(dec!.id, { status: "reversed" });
    const history = (await g.decisions.get(dec!.id))!.status_history;
    expect(history.map((c) => c.status)).toEqual(["active", "reversed", "completed"]);
    const held = await Promise.all(times.map((t) => g.decisions.get(dec!.id, { known_at: t })));
    expect(held.map((d) => d!.status)).toEqual(["active", "reversed", "completed"]);
    expect((await g.decisions.get(dec!.id, { as_of: times[0] }))!.status).toBe("active");
    const old = await g.retrieve("Ann Hire", { known_at: times[0] });
    expect(old.subgraph.decisions.map((d) => [d.id, d.status])).toEqual([[dec!.id, "active"]]);
    expect(old.context).not.toContain("[reversed]");
    expect((await g.retrieve("Ann Hire", { known_at: times[1] })).context).toContain("[reversed]");
  });

  it("reads an entity or decision without times without the scheduled versions", async () => {
    const g = open();
    await g.entities.create("Ann", "Person");
    await g.entities.create("Acme", "Company");
    const rel = await g.relations.create("person:ann", "KNOWS", "company:acme", { event_time: at(2090) });
    const trace = await g.decisions.create("Join", { actor_entity: "person:ann" });
    const getNode = vi.spyOn(g.store, "getNode");
    const scheduleReads = () => getNode.mock.calls.filter(([, label]) => label === L_SCHEDULE).length;
    expect((await g.entities.get("person:ann"))!.id).toBe("person:ann");
    expect((await g.decisions.get(trace.id))!.id).toBe(trace.id);
    expect(scheduleReads()).toBe(0);
    expect(await g.relations.get(rel.id)).toBeNull();
    expect(scheduleReads()).toBe(1);
    getNode.mockRestore();
  });

  it("does not suggest an entity's own id when it was not visible at a time", async () => {
    const g = open();
    await g.entities.create("Ann", "Person");
    await g.entities.create("Anne", "Person");
    expect(await g.entities.get("person:ann", { as_of: at(2000) })).toBeNull();
    expect((await missingEntity(g.store, g.namespace, "person:ann")).message).toMatch(
      /; did you mean 'person:anne'\?$/,
    );
    expect((await missingEntity(g.store, g.namespace, "person:anne")).message).toMatch(
      /; did you mean 'person:ann'\?$/,
    );
  });

  it("rejects an invalid as_of and a closed graph", async () => {
    const g = await graph();
    await expect(g.retrieve("Ann", { as_of: 5 as never })).rejects.toThrow("as_of must be a datetime, got number");
    await expect(g.retrieve("Ann", { as_of: "2024-01-01T00:00:00" })).resolves.toBeTruthy();
    await expect(g.retrieve("Ann", { as_of: "yesterday" })).rejects.toThrow(/invalid as_of/);
    await expect(g.retrieve("Ann", { as_of: "2024-01-01T00:00:00Z" })).resolves.toBeTruthy();
    await g.close();
    await expect(g.retrieve("Ann", { as_of: new Date() })).rejects.toMatchObject({ code: "graph_closed" });
    await expect(g.retrieve("Ann", { as_of: "nope" })).rejects.toThrow(ValidationError);
  });

  const employers = async (g: SelfGraph, when: string, knownAt?: Date) =>
    (await g.neighbors("person:ann", { as_of: when, ...(knownAt ? { known_at: knownAt } : {}) })).relations.map(
      (r) => r.to_entity,
    );

  it("correct moves a start and retires the rival from the new time", async () => {
    const g = await graph("supersede");
    await insert(g, [annAt("acme", 2020)]);
    await insert(g, [annAt("globex", 2022)]);
    const before = await instant();
    const fixed = await g.relations.correct(GLOBEX, { event_time: "2025-01-01" });
    expect([fixed.relation.event_time, fixed.relation.is_current, fixed.changed]).toEqual([at(2025), true, [ACME]]);
    expect(fixed.relation.corrections.map((c) => [c.event_time, c.at > before])).toEqual([[at(2022), true]]);
    expect([await employers(g, "2021-06-01"), await employers(g, "2023-06-01")]).toEqual([
      ["company:acme"],
      ["company:acme"],
    ]);
    expect(await employers(g, "2026-06-01")).toEqual(["company:globex"]);
    expect(await employers(g, "2023-06-01", before)).toEqual(["company:globex"]);
    expect(await g.relations.versions(GLOBEX)).toHaveLength(1);
    const back = await g.relations.correct(GLOBEX, { event_time: "2022-01-01" });
    expect([back.changed, back.relation.corrections.length]).toEqual([[ACME], 2]);
    expect(await employers(g, "2023-06-01")).toEqual(["company:globex"]);
    const early = await g.relations.correct(GLOBEX, { event_time: "2019-01-01" });
    expect([[...early.changed].sort(), early.relation.is_current]).toEqual([[ACME, GLOBEX].sort(), false]);
    expect([await employers(g, "2019-06-01"), await employers(g, "2021-06-01")]).toEqual([
      ["company:globex"],
      ["company:acme"],
    ]);
    expect((await g.relations.get(ACME))!.is_current).toBe(true);
  });

  it("versions say why a version ended", async () => {
    const g = await graph("supersede");
    await insert(g, [annAt("acme", 2000), annAt("globex", 2001)]);
    const knows = await g.relations.create("person:ann", "KNOWS", "company:acme");
    await g.relations.end(knows.id);
    const advises = { from_entity: "person:ann", type: "ADVISES", to_entity: "company:globex" };
    await g.insert.facts({ relations: [advises] }, { source_id: "crm" });
    await g.sources.retire("crm");
    const adviseId = ids.relationId("person:ann", "ADVISES", "company:globex");
    const reasons: Record<string, string | null> = {};
    for (const rid of [ACME, GLOBEX, knows.id, adviseId]) {
      reasons[rid] = (await g.relations.versions(rid))[0]!.invalidated_reason;
    }
    expect(reasons).toEqual({ [ACME]: "superseded", [GLOBEX]: null, [knows.id]: "ended", [adviseId]: "source" });
    const listed = await g.relations.list({ as_of: "2100-01-01", include_invalidated: true });
    expect(Object.fromEntries(listed.items.map((r) => [r.id, r.invalidated_reason]))).toEqual(reasons);
  });

  it("refuses a known_at more than a minute ahead", async () => {
    const g = await graph();
    await insert(g, [annAt("acme", 2050)]);
    const later = new Date(Date.now() + 86_400_000);
    for (const read of [
      () => g.relations.list({ known_at: later }),
      () => g.entities.get("person:ann", { known_at: later }),
      () => g.retrieve("Ann", { known_at: later }),
    ]) {
      const error = await read().then(
        () => null,
        (exc: unknown) => exc as ValidationError,
      );
      expect(error).toBeInstanceOf(ValidationError);
      expect(error!.message).toMatch(/^known_at \S+ is in the future/);
      expect(error!.field).toBe("known_at");
    }
    expect((await g.relations.list({ known_at: new Date(Date.now() + 30_000) })).items).toEqual([]);
  });

  it("end retires a relation with no successor and reads after the end skip it", async () => {
    const g = await graph("supersede");
    await insert(g, [annAt("acme", 2020)]);
    const ended = await g.relations.end(ACME, { at: "2022-01-01" });
    expect([ended.revision, ended.is_current, ended.invalidated_at, ended.invalidated_by]).toEqual([
      1,
      false,
      at(2022),
      null,
    ]);
    const asOf = async (year: number) =>
      (await g.relations.list({ as_of: `${year}-06-01` })).items.map((r) => r.to_entity);
    expect([await asOf(2021), await asOf(2023)]).toEqual([["company:acme"], []]);
    for (const [start, rows] of [
      ["2021-01-01", ["company:acme"]],
      ["2023-01-01", []],
    ] as const) {
      const page = await g.relations.list({
        from_entity: "person:ann",
        valid_from: start,
        valid_to: `${start.slice(0, 4)}-12-31`,
      });
      expect(page.items.map((r) => r.to_entity)).toEqual(rows);
    }
    expect((await g.retrieve("where does Ann work", { as_of: "2023-06-01" })).subgraph.relations).toEqual([]);
    await insert(g, [annAt("globex", 2024)]);
    expect((await g.relations.get(GLOBEX))!.is_current).toBe(true);
    expect((await g.relations.versions(ACME)).map((v) => [v.revision, v.invalidated_at])).toEqual([[1, at(2022)]]);
    const [back] = (await insert(g, [annAt("acme", 2025)])).relations;
    expect([back!.revision, back!.is_current]).toEqual([2, true]);
    expect((await g.relations.versions(GLOBEX))[0]!.invalidated_by).toBe(ACME);
  });

  it("supersede shortens a scheduled end without changing earlier knowledge", async () => {
    const g = await graph("supersede");
    await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: at(2020) });
    const ended = await g.relations.end(ACME, { at: at(2099) });
    await g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: at(2030) });

    const jobs = async (year: number, known_at?: Date) => {
      const result = await g.retrieve(null, { entity_ids: ["person:ann"], as_of: at(year), known_at });
      return result.subgraph.relations.map((r) => r.id);
    };
    expect(await jobs(2029)).toEqual([ACME]);
    expect(await jobs(2030)).toEqual([GLOBEX]);
    expect(await jobs(2031)).toEqual([GLOBEX]);
    expect(await jobs(2031, ended.invalidated_known_at!)).toEqual([ACME]);
    expect(await jobs(2099, ended.invalidated_known_at!)).toEqual([]);
    expect((await g.relations.versions(ACME)).map((r) => [r.invalidated_at, r.invalidated_by])).toEqual([
      [at(2030), GLOBEX],
      [at(2099), null],
    ]);
  });

  it.each(["delete", "move"])("restoring a replaced relation keeps its explicit end (%s)", async (remove) => {
    const g = await graph("supersede");
    await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: at(2020) });
    const ended = await g.relations.end(ACME, { at: at(2099) });
    await g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: at(2030) });
    const before = await instant();
    if (remove === "delete") await g.relations.delete(GLOBEX);
    else await g.relations.correct(GLOBEX, { event_time: at(2100) });
    expect(await employers(g, "2031-01-01")).toEqual(["company:acme"]);
    expect(await employers(g, "2098-01-01")).toEqual(["company:acme"]);
    expect(await employers(g, "2099-01-01")).toEqual([]);
    expect(await employers(g, "2100-01-01")).toEqual(remove === "delete" ? [] : ["company:globex"]);
    expect(await employers(g, "2031-01-01", ended.invalidated_known_at!)).toEqual(["company:acme"]);
    expect(await employers(g, "2031-01-01", before)).not.toContain("company:acme");
    const latest = (await g.relations.versions(ACME))[0]!;
    expect([latest.invalidated_at, latest.invalidated_by]).toEqual([at(2099), null]);
  });

  it("newest statement ranks the same with or without a scheduled end", async () => {
    for (const scheduled of [false, true]) {
      const g = await graph("supersede");
      await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: at(2020) });
      await insert(g, [annAt("acme", 2035, { role: "cto" })]);
      if (scheduled) await g.relations.end(ACME, { at: at(2099) });
      await g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: at(2030) });
      const before = await instant();
      expect(await employers(g, "2031-01-01")).toEqual(["company:acme"]);
      expect(await employers(g, "2041-01-01")).toEqual(["company:acme"]);
      expect((await g.relations.versions(ACME))[0]!.invalidated_at).toEqual(scheduled ? at(2099) : null);
      await insert(g, [annAt("globex", 2040)]);
      expect(await employers(g, "2031-01-01")).toEqual(["company:acme"]);
      expect(await employers(g, "2041-01-01")).toEqual(["company:globex"]);
      expect(await employers(g, "2041-01-01", before)).toEqual(["company:acme"]);
      expect((await g.relations.versions(ACME))[0]!.invalidated_at).toEqual(at(2040));
      await g.relations.delete(GLOBEX);
      expect(await employers(g, "2041-01-01")).toEqual(["company:acme"]);
      expect(await employers(g, "2099-01-01")).toEqual(scheduled ? [] : ["company:acme"]);
      await g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: at(2050) });
      expect(await employers(g, "2051-01-01")).toEqual(["company:globex"]);
      expect((await g.relations.versions(ACME))[0]!.invalidated_by).toEqual(GLOBEX);
    }
  });

  it("a scheduled relation restated before its end keeps its latest rank", async () => {
    const g = await graph("supersede");
    await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: at(2020) });
    await g.relations.end(ACME, { at: at(2090) });
    await insert(g, [annAt("acme", 2041)]);
    await g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: at(2025) });
    expect(await employers(g, "2026-01-01")).toEqual(["company:acme"]);
    expect(await employers(g, "2035-01-01")).toEqual(["company:acme"]);
    expect((await g.relations.versions(ACME))[0]!.invalidated_at).toEqual(at(2090));
    await g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: at(2050) });
    expect(await employers(g, "2051-01-01")).toEqual(["company:globex"]);
    expect((await g.relations.versions(ACME))[0]!.invalidated_at).toEqual(at(2050));
  });

  it.each([false, true])("scheduled superseding preserves certification and warns (%s)", async (certified) => {
    const g = await graph("supersede");
    await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: at(2020) });
    if (certified) await g.relations.certify(ACME, { by: "reviewer" });
    await g.relations.end(ACME, { at: at(2099) });
    const result = await insert(g, [annAt("globex", 2030)]);
    expect((await g.relations.versions(ACME))[0]!.invalidated_at).toEqual(at(certified ? 2099 : 2030));
    expect(result.warnings.map((w) => w.code)).toEqual([certified ? "certified_kept" : "relation_superseded"]);
    expect((await employers(g, "2031-01-01")).sort()).toEqual(
      certified ? ["company:acme", "company:globex"] : ["company:globex"],
    );
  });

  it("recording an explicit end after replacement preserves the shorter retirement", async () => {
    const g = await graph("supersede");
    await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: at(2020) });
    await g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: at(2030) });
    const before = await instant();
    expect(await employers(g, "2031-01-01")).toEqual(["company:globex"]);
    const ended = await g.relations.end(ACME, { at: at(2099) });
    expect([ended.invalidated_at, ended.invalidated_by]).toEqual([at(2030), GLOBEX]);
    expect(await employers(g, "2031-01-01")).toEqual(["company:globex"]);
    expect(await employers(g, "2031-01-01", before)).toEqual(["company:globex"]);
    await g.relations.delete(GLOBEX);
    expect(await employers(g, "2031-01-01")).toEqual(["company:acme"]);
    expect(await employers(g, "2099-01-01")).toEqual([]);
  });

  it("a scheduled end only moves when enough newer relations overlap", async () => {
    const relations = [{ type: "WORKS_AT", from: { max_count: 2 } }];
    const g = open({ schema: { ...SPEC, relations }, contradiction: "supersede" });
    await g.insert.facts({ entities: [...PEOPLE, { type: "Company", name: "Hooli" }] });
    await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: at(2020) });
    await g.relations.end(ACME, { at: at(2099) });
    await g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: at(2030) });
    await g.relations.end(GLOBEX, { at: at(2040) });
    await insert(g, [annAt("initech", 2040)]);
    expect((await employers(g, "2040-01-01")).sort()).toEqual(["company:acme", "company:initech"]);
    const [hooli] = (await insert(g, [annAt("hooli", 2050)])).relations;
    expect((await employers(g, "2050-01-01")).sort()).toEqual(["company:hooli", "company:initech"]);
    const [latest, old] = await g.relations.versions(ACME);
    expect([latest!.invalidated_at, latest!.invalidated_by, old!.invalidated_at]).toEqual([
      at(2050),
      hooli!.id,
      at(2099),
    ]);
  });

  it("reassertion keeps the earlier retirement in historical lists", async () => {
    const g = await graph();
    await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: at(2020) });
    await g.relations.end(ACME, { at: at(2021) });
    const listed = async (year: number) => {
      const page = await g.relations.list({ as_of: at(year), include_invalidated: true });
      return page.items.map((r) => [r.revision, r.invalidated_at]);
    };

    expect(await listed(2022)).toEqual([[1, at(2021)]]);
    await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: at(2023) });
    expect(await listed(2022)).toEqual([[1, at(2021)]]);
    expect((await g.relations.list({ as_of: at(2022) })).items).toEqual([]);
    expect(await listed(2023)).toEqual([[2, null]]);
  });

  it("historical lists find retirement on a future-effective revision", async () => {
    const g = await graph();
    for (const [source, year] of [
      ["one", 2020],
      ["two", 2035],
    ] as const) {
      await g.insert.facts({ relations: [annAt("acme", year, { role: source })] }, { source_id: source });
    }
    await g.sources.retire("one", { at: at(2024) });
    const before = await instant();
    await g.sources.retire("two", { at: at(2024) });
    const [latest, earlier] = await g.relations.versions(ACME);
    expect([latest!.revision, latest!.invalidated_at, earlier!.invalidated_at]).toEqual([2, at(2024), null]);

    const listed = async (year: number, knownAt?: Date) => {
      const page = await g.relations.list({
        as_of: at(year),
        include_invalidated: true,
        ...(knownAt ? { known_at: knownAt } : {}),
      });
      return page.items.map((r) => [r.revision, r.properties, r.invalidated_at, r.invalidated_known_at, r.is_current]);
    };

    expect(await listed(2030, before)).toEqual([[1, { role: "one" }, null, null, false]]);
    expect(await listed(2030)).toEqual([[1, { role: "one" }, at(2024), latest!.invalidated_known_at, false]]);
    expect(await listed(2030, await instant())).toEqual(await listed(2030));
    expect(await listed(2023)).toEqual([[1, { role: "one" }, null, null, false]]);
    expect(await listed(2019)).toEqual([]);
    expect(await listed(2035)).toEqual([[2, { role: "two" }, at(2024), latest!.invalidated_known_at, false]]);
    expect((await g.relations.list({ as_of: at(2030) })).items).toEqual([]);

    const futureGraph = await graph();
    await futureGraph.insert.facts({ relations: [annAt("acme", 2090)] }, { source_id: "hr" });
    const futureBefore = await instant();
    expect((await futureGraph.relations.list({ include_invalidated: true })).items).toEqual([]);
    await futureGraph.sources.retire("hr", { at: at(2024) });
    const [stored] = await futureGraph.relations.versions(ACME);

    const listedFuture = async (asOf?: Date, knownAt?: Date) => {
      const page = await futureGraph.relations.list({
        include_invalidated: true,
        ...(asOf ? { as_of: asOf } : {}),
        ...(knownAt ? { known_at: knownAt } : {}),
      });
      return page.items.map((r) => [
        r.id,
        r.revision,
        r.event_time,
        r.invalidated_at,
        r.invalidated_known_at,
        r.is_current,
      ]);
    };

    const expected = [[ACME, 1, at(2090), at(2024), stored!.invalidated_known_at, false]];
    expect(await listedFuture()).toEqual(expected);
    expect(await listedFuture(at(2030))).toEqual(expected);
    expect(await listedFuture(at(2030), await instant())).toEqual(expected);
    expect(await listedFuture(at(2030), futureBefore)).toEqual([]);
    expect(await listedFuture(at(2023))).toEqual([]);
    expect((await futureGraph.relations.list()).items).toEqual([]);
    expect((await futureGraph.relations.list({ as_of: at(2090) })).items).toEqual([]);
  });

  it("historical retirement lists apply event-time corrections at known_at", async () => {
    const g = await graph();
    await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: at(2020) });
    await g.relations.end(ACME, { at: at(2021) });
    await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: at(2022) });
    const before = await instant();
    await g.relations.correct(ACME, { event_time: at(2024) });

    const listed = async (knownAt?: Date) => {
      const page = await g.relations.list({
        as_of: at(2023),
        include_invalidated: true,
        ...(knownAt ? { known_at: knownAt } : {}),
      });
      return page.items.map((r) => [r.revision, r.invalidated_at]);
    };

    expect(await listed(before)).toEqual([[2, null]]);
    expect(await listed()).toEqual([[1, at(2021)]]);
    expect(await listed(await instant())).toEqual([[1, at(2021)]]);
    expect((await g.relations.list({ as_of: at(2023) })).items).toEqual([]);
  });

  it("end needs a time after the start and a current relation", async () => {
    const g = await graph();
    await insert(g, [annAt("acme", 2020)]);
    const early = await g.relations.end(ACME, { at: "2020-01-01" }).catch((exc: unknown) => exc);
    expect([(early as ValidationError).field, (early as ValidationError).message]).toEqual([
      "at",
      `relation ${ACME} took effect at 2020-01-01T00:00:00Z, so it can only end after that`,
    ]);
    await g.relations.end(ACME, { at: "2021-01-01" });
    const again = await g.relations.end(ACME).catch((exc: unknown) => exc);
    expect([(again as ValidationError).code, (again as ValidationError).message]).toEqual([
      "relation_invalidated",
      `relation ${ACME} ended at 2021-01-01T00:00:00Z; create it again to reassert it`,
    ]);
    await insert(g, [annAt("globex", 2020)]);
    await g.relations.end(GLOBEX, { at: "2099-01-01" });
    expect(await currentIds(g)).toEqual([GLOBEX]);
    expect((await g.relations.list({ as_of: "2100-01-01" })).items).toEqual([]);
  });

  it("end compares times by the microsecond", async () => {
    const g = await graph();
    const start = "2024-01-01T00:00:00.000200Z";
    await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: start });
    for (const at of ["2024-01-01T00:00:00.000100Z", start]) {
      await expect(g.relations.end(ACME, { at })).rejects.toThrow(
        `relation ${ACME} took effect at ${start}, so it can only end after that`,
      );
    }
    const ended = await g.relations.end(ACME, { at: "2024-01-01T00:00:00.000300Z" });
    expect([ended.is_current, jsonIso(ended.invalidated_at!)]).toEqual([false, "2024-01-01T00:00:00.000300Z"]);
  });

  it("end records its evidence with the relation", async () => {
    const g = await graph();
    await insert(g, [annAt("acme", 2020)]);
    const bad = [{ quote: "left Acme" }] as unknown as EvidenceInput[];
    const errors = [];
    for (const write of [
      () => g.relations.update(ACME, { evidence: bad }),
      () => g.relations.end(ACME, { at: "2022-01-01", evidence: bad }),
    ]) {
      const exc = (await write().catch((e: unknown) => e)) as ValidationError;
      errors.push([exc.code, exc.field, exc.message]);
    }
    expect(errors[1]).toEqual(errors[0]);
    expect((await g.relations.get(ACME))!.is_current).toBe(true);
    const cv = { source_id: "doc:cv", quote: "left Acme in 2022" };
    const ended = await g.relations.end(ACME, { at: "2022-01-01", evidence: [cv] });
    expect([ended.invalidated_at, ended.source_count]).toEqual([at(2022), 1]);
    const evidence = (await g.relations.evidence(ACME)).items;
    expect(evidence.map((e) => [e.source_id, e.source_version, e.quote])).toEqual([
      ["doc:cv", "doc:cv:manual", cv.quote],
    ]);
  });

  it("unmerge keeps the end of a relation the merge moved", async () => {
    const g = await graph();
    const [rel] = (await insert(g, [worksAt("person:bob", "company:acme", 2020)])).relations;
    await g.relations.end(rel!.id, { at: "2099-01-01" });
    const [merge] = (await g.entities.merge("person:ann", "person:bob")).merges;
    await g.entities.unmerge(merge!.id);
    const [back] = await g.relations.versions(rel!.id);
    expect([back!.from_entity, back!.invalidated_at, back!.invalidated_by]).toEqual(["person:bob", at(2099), null]);
  });

  it("an insert that restates a corrected start keeps the correction", async () => {
    const g = await graph("supersede");
    await insert(g, [annAt("acme", 2020)]);
    const state = async (start: string, source_id = "crm", properties = {}) => {
      const ends = { from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:globex" };
      return (await g.insert.facts({ relations: [{ ...ends, properties, event_time: start }] }, { source_id }))
        .relations[0]!;
    };
    await state("2022-01-01");
    await g.relations.correct(GLOBEX, { event_time: "2025-01-01" });
    const again = await state("2022-01-01");
    expect([again.revision, again.event_time, again.outcome]).toEqual([1, at(2025), "unchanged"]);
    expect((await state("2022-01-01", "hr")).source_count).toBe(2);
    const changed = await state("2022-01-01", "crm", { role: "cto" });
    expect([changed.revision, changed.event_time, changed.properties]).toEqual([2, at(2025), { role: "cto" }]);
    expect((await state("2022-01-01")).revision).toBe(2);
    const years = [];
    for (const year of [2021, 2023, 2026]) years.push(await employers(g, `${year}-06-01`));
    expect(years).toEqual([["company:acme"], ["company:acme"], ["company:globex"]]);
    expect((await state("2023-01-01")).event_time).toEqual(at(2023));
    expect(await employers(g, "2023-06-01")).toEqual(["company:globex"]);
    await g.relations.correct(GLOBEX, { event_time: "2024-01-01" });
    expect((await state("2023-01-01")).event_time).toEqual(at(2024));
    expect((await state("2022-01-01")).event_time).toEqual(at(2024));
    await g.relations.update(GLOBEX, { event_time: "2022-01-01" });
    await g.relations.update(GLOBEX, { event_time: "2026-01-01" });
    expect((await state("2022-01-01")).event_time).toEqual(at(2022));
  });

  it("an insert keeps a start corrected on a version after the first", async () => {
    const g = await graph("supersede");
    const row = {
      from_entity: "person:ann",
      type: "WORKS_AT",
      to_entity: "company:globex",
      event_time: "2022-01-01",
    };
    await g.insert.facts({ relations: [row] });
    await g.insert.facts({ relations: [{ ...row, properties: { role: "cto" } }] });
    await g.relations.correct(GLOBEX, { event_time: "2025-01-01" });
    const again = (await g.insert.facts({ relations: [row] })).relations[0]!;
    expect([again.revision, again.event_time, again.outcome]).toEqual([2, at(2025), "unchanged"]);
  });

  it("correct targets a revision and rejects bad input", async () => {
    const g = await graph("supersede");
    await insert(g, [annAt("acme", 2020)]);
    await g.relations.update(ACME, { set_properties: { role: "cto" }, event_time: "2022-01-01" });
    const fixed = await g.relations.correct(ACME, { event_time: "2018-01-01", revision: 1 });
    expect([fixed.relation.revision, fixed.relation.event_time, fixed.changed]).toEqual([1, at(2018), []]);
    expect((await g.neighbors("person:ann", { as_of: "2019-01-01" })).relations.map((r) => r.properties)).toEqual([{}]);
    const unchanged = await g.relations.correct(ACME, { event_time: "2018-01-01", revision: 1 });
    expect(unchanged.relation.corrections).toHaveLength(1);
    await expect(g.relations.correct(ACME, { event_time: "2018-01-01", revision: 7 })).rejects.toMatchObject({
      message: expect.stringContaining("has no revision 7; its revisions run from 1 to 2"),
      field: "revision",
    });
    await expect(g.relations.correct(ACME, { event_time: null as never })).rejects.toMatchObject({
      message: expect.stringContaining("needs event_time"),
      field: "event_time",
    });
    await insert(g, [annAt("globex", 2023)]);
    await expect(g.relations.correct(ACME, { event_time: "2021-01-01" })).rejects.toMatchObject({
      code: "relation_invalidated",
    });
  });

  it.runIf(!spec.transactional || spec.name === "sqlite")(
    "correct again with the same time finishes one cut off before settling",
    async () => {
      const g = await graph("supersede");
      await insert(g, [annAt("acme", 2020)]);
      await insert(g, [annAt("globex", 2022)]);
      const original = g.store.createEdges.bind(g.store);
      let calls = 0;
      const spy = vi.spyOn(g.store, "createEdges").mockImplementation(async (...args) => {
        calls += 1;
        if (calls === 2) throw new Error("dropped");
        return original(...args);
      });
      await expect(g.relations.correct(GLOBEX, { event_time: "2025-01-01" })).rejects.toThrow("dropped");
      spy.mockRestore();
      const retry = await g.relations.correct(GLOBEX, { event_time: "2025-01-01" });
      expect([retry.relation.event_time, retry.changed]).toEqual([at(2025), [ACME]]);
      expect([
        await employers(g, "2021-06-01"),
        await employers(g, "2023-06-01"),
        await employers(g, "2026-06-01"),
      ]).toEqual([["company:acme"], ["company:acme"], ["company:globex"]]);
      expect((await g.relations.correct(GLOBEX, { event_time: "2025-01-01" })).changed).toEqual([]);
    },
  );

  it.runIf(!spec.transactional)(
    "correct again with the same time finishes one cut after retiring it before its rival",
    async () => {
      const g = await graph("supersede");
      await insert(g, [annAt("acme", 2020)]);
      await insert(g, [annAt("globex", 2022)]);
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
      await expect(g.relations.correct(GLOBEX, { event_time: "2019-01-01" })).rejects.toThrow("dropped");
      spy.mockRestore();
      expect([await g.relations.get(ACME), await g.relations.get(GLOBEX)]).toEqual([null, null]);
      const retry = await g.relations.correct(GLOBEX, { event_time: "2019-01-01" });
      expect([retry.relation.event_time, retry.relation.is_current, retry.changed]).toEqual([at(2019), false, [ACME]]);
      expect((await g.relations.get(ACME))!.is_current).toBe(true);
      expect([
        await employers(g, "2019-06-01"),
        await employers(g, "2021-06-01"),
        await employers(g, "2023-06-01"),
      ]).toEqual([["company:globex"], ["company:acme"], ["company:acme"]]);
    },
  );

  it("reads the versions of each page of past relations once", async () => {
    const g = open();
    const ids = Array.from({ length: 24 }, (_, i) => `relation:r${String(i).padStart(2, "0")}`);
    const relations = ids.map((id, i) => {
      return { id, from_entity: `t:${i}`, type: i % 2 ? "LIKES" : "KNOWS", to_entity: "t:hub" };
    });
    const entities = ["hub", ...ids.map((_, i) => String(i))].map((name) => ({ type: "T", name }));
    await g.insert.facts({ entities, relations }, { event_time: "2020-01-01" });
    for (let role = 0; role < 3; role++) {
      await g.relations.updateMany(ids.slice(0, 12).map((id) => ({ id, set_properties: { role } })));
    }
    await g.relations.end(ids[3]!, { at: "2021-01-01" });
    await g.relations.certify(ids[7]!, { by: "ann" });
    const drain = async (options: Parameters<typeof g.relations.iterate>[0]) => {
      const found: [string, number][] = [];
      for await (const r of g.relations.iterate(options)) found.push([r.id, r.revision]);
      return found;
    };
    for (const mode of [{ as_of: "2040-01-01" }, { known_at: new Date() }, { include_invalidated: true }] as const) {
      const alive = ids
        .filter((id) => id !== ids[3] || "include_invalidated" in mode)
        .map((id) => [id, ids.indexOf(id) < 12 ? 4 : 1]);
      for (const limit of [1, 7, 100]) {
        expect(await drain({ ...mode, limit })).toEqual(alive);
        const likes = alive.filter(([id]) => ids.indexOf(id as string) % 2);
        expect(await drain({ ...mode, limit, type: "LIKES" })).toEqual(likes);
        expect(await drain({ ...mode, limit, certified: true })).toEqual([[ids[7], 4]]);
      }
      const calls = await storeCalls(g, () => drain({ ...mode, limit: 3 }));
      const read = calls.flatMap(([name, rows]) => (name === "matchEdges" ? (rows as unknown[]) : []));
      expect(read.length).toBeLessThan(4 * (12 * 4 + 12));
    }
    const seen: string[] = [];
    for await (const r of g.relations.iterate({ as_of: "2040-01-01", limit: 2 })) {
      seen.push(r.id);
      if (r.id !== ids[1]) continue;
      await g.relations.delete(ids[9]!);
      await g.relations.create("t:1", "KNOWS", "t:2", { id: "relation:r99", event_time: "2020-01-01" });
    }
    expect(seen).toEqual([...ids.filter((id) => id !== ids[3] && id !== ids[9]), "relation:r99"]);
  });

  it("correct refuses a start at or after the next revision or the end", async () => {
    const g = await graph("supersede");
    await insert(g, [annAt("acme", 2020)]);
    await g.relations.update(ACME, { set_properties: { role: "cto" }, event_time: "2022-01-01" });
    await expect(g.relations.correct(ACME, { event_time: "2024-01-01", revision: 1 })).rejects.toMatchObject({
      code: "invalid_argument",
      field: "event_time",
      message:
        `relation ${ACME} revision 1 cannot start at 2024-01-01T00:00:00+00:00; it must start before ` +
        "2022-01-01T00:00:00+00:00, when revision 2 starts",
    });
    await insert(g, [annAt("globex", 2030)]);
    await expect(g.relations.correct(ACME, { event_time: "2030-01-01" })).rejects.toMatchObject({
      message: expect.stringContaining("it must start before 2030-01-01T00:00:00+00:00, when it ends"),
    });
    expect([await employers(g, "2021-06-01"), await employers(g, "2031-06-01")]).toEqual([
      ["company:acme"],
      ["company:globex"],
    ]);
    expect((await g.relations.versions(ACME)).some((v) => v.corrections.length > 0)).toBe(false);
  });
}

await forEachStore("contradiction and as_of", suite);
