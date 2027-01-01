import { expect, it } from "vitest";

import {
  ConflictError,
  type EntityInput,
  type LLMClient,
  NotFoundError,
  preferenceId,
  relationId,
  type SelfGraph,
  ValidationError,
} from "../src/index.js";
import { countStoreWrites, forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

const [ACME, ACME_W, ADA, GLOBEX] = ["company:acme", "company:acme-widgets", "person:ada", "company:globex"];
const WORKS = { from_entity: ADA, type: "WORKS_AT", to_entity: ACME_W, evidence: [{ source_id: "s1", quote: "q" }] };
const ENTITIES: EntityInput[] = [
  { type: "Company", name: "Acme", properties: { hq: "SF" } },
  {
    type: "Company",
    name: "Acme Widgets",
    aliases: ["AW"],
    external_ids: { ticker: "AC" },
    properties: { hq: "NY", size: 5 },
  },
  { type: "Person", name: "Ada" },
  { type: "Company", name: "Globex" },
];
const RELATIONS = [
  WORKS,
  { from_entity: ACME_W, type: "PARTNER_OF", to_entity: GLOBEX, properties: { since: 2020 } },
  { from_entity: ACME_W, type: "OWNS", to_entity: ACME },
];

const sorted = <T>(items: T[]): T[] => items.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));

/**
 * Read entities, relations, preferences, and decisions with their evidence, without timestamps.
 *
 * @param g (SelfGraph): the graph.
 * @return (Promise<unknown>): the snapshot.
 */
async function state(g: SelfGraph): Promise<unknown> {
  const entities: Record<string, unknown> = {};
  for (const e of (await g.entities.list({ limit: 1000 })).items) {
    const evidence = sorted((await g.entities.evidence(e.id)).items.map((v) => [v.source_id, v.quote]));
    entities[e.id] = [e.name, [...e.aliases].sort(), e.external_ids, e.properties, e.source_count, evidence];
  }
  const relations: Record<string, unknown> = {};
  for (const r of (await g.relations.list({ include_invalidated: true, limit: 1000 })).items) {
    const evidence = sorted((await g.relations.evidence(r.id)).items.map((v) => [v.source_id, v.quote]));
    relations[r.id] = [r.revision, r.is_current, r.properties, r.source_count, evidence];
  }
  const prefs = (await g.preferences.list({ limit: 1000 })).items.map((p) => [p.id, p.about_entity, p.strength]);
  const decisions = (await g.decisions.list({ limit: 1000 })).items.map((d) => [
    d.id,
    d.actor_entity,
    d.outcome_entity,
    d.alternative_entities,
    d.steps.map((s) => s.relation_id),
  ]);
  return [entities, relations, prefs, decisions];
}

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "merge");
  const graph = async (): Promise<SelfGraph> => {
    const g = open({ resolver: "exact" });
    const [works] = (await g.insert.facts({ entities: ENTITIES, relations: [WORKS] }, { source_id: "s1" })).relations;
    const decision = { title: "pick", actor_entity: ADA, outcome_entity: ACME_W, alternative_entities: [GLOBEX] };
    const preference = { subject_entity: ADA, key: "vendor", value_entity: ACME_W, strength: 0.5 };
    const facts = { entities: ENTITIES, relations: RELATIONS, preferences: [preference] };
    await g.insert.facts({ ...facts, decisions: [{ ...decision, steps: [works!.id] }] }, { source_id: "s2" });
    return g;
  };
  const owned = async (): Promise<[SelfGraph, string]> => {
    const g = open({ resolver: "exact" });
    const owns = { type: "OWNS", to_entity: GLOBEX };
    await g.insert.facts({
      entities: ["Acme", "Acme Widgets", "Globex", "Acme Widget"].map((name) => ({ type: "Company", name })),
      relations: [
        { from_entity: ACME, event_time: "2020-01-01", ...owns },
        { from_entity: ACME_W, event_time: "2023-01-01", ...owns },
      ],
    });
    return [g, relationId(ACME, "OWNS", GLOBEX)];
  };

  it("retires a survivor relation the merge reasserted when it unmerges", async () => {
    const schema = {
      entities: [{ name: "Person" }, { name: "Company" }],
      relations: [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 }, to: { types: ["Company"] } }],
    };
    const g = open({ schema, contradiction: "supersede" });
    await g.insert.facts({ entities: ENTITIES.slice(0, 3) });
    await g.relations.create(ADA, "WORKS_AT", ACME, { event_time: "2020-01-01", properties: { title: "engineer" } });
    await g.relations.create(ADA, "WORKS_AT", ACME_W, { event_time: "2023-01-01", properties: { title: "CTO" } });
    const before = await state(g);
    await g.entities.merge(ACME, ACME_W);
    const current = async () => (await g.relations.list()).items.map((r) => [r.to_entity, r.properties]);
    expect(await current()).toEqual([[ACME, { title: "CTO" }]]);
    await g.entities.unmerge((await g.entities.merges(ACME)).items[0]!.id);
    expect(await current()).toEqual([[ACME_W, { title: "CTO" }]]);
    expect(await state(g)).toEqual(before);
  });

  for (const [rival, restated] of [
    ["WORKS_AT", false],
    ["ADVISES", false],
    ["WORKS_AT", true],
  ] as const) {
    it(`restores a survivor relation the judge retired for the merge when it unmerges (${rival}, ${restated})`, async () => {
      const capped = { type: "ADVISES", from: { types: ["Person"], max_count: 1 } };
      const relations = [{ type: "WORKS_AT" }, ...(rival === "ADVISES" ? [capped] : [])];
      const schema = { entities: [{ name: "Person" }, { name: "Company" }], relations };
      const llm: LLMClient = { generate: async ({ output }) => output.parse({ retired: [1] }) };
      const g = open({ schema, contradiction: "llm", llm, extraction: "regex" });
      const [ann, kept] = ["person:ann-smith", relationId("person:ann-smith", rival, GLOBEX)];
      const people = [{ type: "Person", name: "Ann Smith", aliases: ["Annie"] }, ENTITIES[0]!, ENTITIES[3]!];
      const old = { from_entity: ann, type: rival, to_entity: GLOBEX, event_time: "2020-01-01" };
      const own = restated ? [{ ...old, type: "WORKS_AT", to_entity: ACME }] : [];
      await g.insert.facts({ entities: people, relations: [old, ...own] }, { source_id: "a" });
      const to = rival === "ADVISES" ? GLOBEX : ACME;
      const fresh = { from_entity: "person:annie", type: "WORKS_AT", to_entity: to, event_time: "2022-01-01" };
      const annie = [{ type: "Person", name: "Annie" }];
      const res = await g.insert.facts({ entities: annie, relations: [fresh] }, { source_id: "b" });
      expect(res.warnings.map((w) => w.code)).toEqual(["entity_merged", "relation_superseded"]);
      expect((await g.relations.versions(kept))[0]!.is_current).toBe(false);
      await g.entities.unmerge(res.merges[0]!.id);
      const [back] = await g.relations.versions(kept);
      expect([back!.revision, back!.is_current, back!.invalidated_by, back!.invalidated_at]).toEqual([
        1,
        true,
        null,
        null,
      ]);
      const sources = new Set((await g.relations.list()).items.map((r) => r.from_entity));
      expect(sources).toEqual(new Set([ann, "person:annie"]));
      if (restated) {
        const acme = await g.relations.versions(relationId(ann, "WORKS_AT", ACME));
        expect(acme.map((v) => v.revision)).toEqual([1]);
      }
    });
  }

  it("moves everything to the survivor and unmerge restores it", async () => {
    const g = await graph();
    const before = (await state(g)) as [unknown, Record<string, unknown[]>];
    const res = await g.entities.merge(ACME, ACME_W);
    expect(await g.entities.get(ACME_W)).toBeNull();
    const survivor = (await g.entities.get(ACME))!;
    expect([survivor.name, [...survivor.aliases].sort()]).toEqual(["Acme", ["AW", "Acme Widgets"]]);
    expect([survivor.external_ids, survivor.properties]).toEqual([{ ticker: "AC" }, { hq: "SF", size: 5 }]);
    const entityEvidence = (await g.entities.evidence(ACME)).items.map((e) => [e.source_id, e.quote]);
    expect(sorted(entityEvidence)).toEqual([
      ["s1", null],
      ["s2", null],
    ]);
    const rels = new Map((await g.relations.list()).items.map((r) => [`${r.from_entity} ${r.type} ${r.to_entity}`, r]));
    expect([...rels.keys()].sort()).toEqual([`${ACME} PARTNER_OF ${GLOBEX}`, `${ADA} WORKS_AT ${ACME}`]);
    const works = rels.get(`${ADA} WORKS_AT ${ACME}`)!.id;
    const moved = sorted((await g.relations.evidence(works)).items.map((e) => [e.source_id, e.quote]));
    expect(moved).toEqual(before[1][relationId(ADA, "WORKS_AT", ACME_W)]!.at(-1));
    expect((await g.preferences.list()).items.map((p) => p.value_entity)).toEqual([ACME]);
    const [dec] = (await g.decisions.list()).items;
    expect([dec!.outcome_entity, dec!.steps.map((s) => s.relation_id)]).toEqual([ACME, [works]]);
    expect(res.warnings.map((w) => w.code)).toEqual(["entity_merged", "merge_self_loop"]);
    const [rec] = (await g.entities.merges(ACME)).items;
    expect([rec!.id, rec!.absorbed_id, rec!.reason, rec!.confidence]).toEqual([res.merges[0]!.id, ACME_W, "manual", 1]);
    await g.entities.unmerge(rec!.id);
    expect(await state(g)).toEqual(before);
  });

  it("keeps the survivor's own preference and decision and unmerge restores both", async () => {
    const g = open({ resolver: "exact" });
    const pref = { key: "partner", value_entity: GLOBEX, properties: { tier: "gold" } };
    const dec = { title: "pick a supplier", steps: [] };
    await g.insert.facts({
      entities: ENTITIES,
      preferences: [
        { ...pref, subject_entity: ACME, strength: 0.9 },
        { ...pref, subject_entity: ACME_W, strength: 0.1, properties: { tier: "bronze", since: 2020 } },
      ],
      decisions: [
        { ...dec, actor_entity: ACME, outcome_entity: GLOBEX, status: "active" },
        {
          ...dec,
          actor_entity: ACME_W,
          outcome_entity: ADA,
          alternative_entities: [GLOBEX],
          status: "reversed",
          summary: "dropped",
        },
      ],
    });
    const before = (await state(g)) as unknown[];
    await g.entities.merge(ACME, ACME_W);
    const [p] = (await g.preferences.list()).items;
    expect([p!.subject_entity, p!.strength, p!.properties, p!.revision]).toEqual([ACME, 0.9, { tier: "gold" }, 1]);
    const [d] = (await g.decisions.list()).items;
    expect([d!.actor_entity, d!.outcome_entity, d!.status, d!.summary]).toEqual([ACME, GLOBEX, "active", null]);
    await g.entities.unmerge((await g.entities.merges(ACME)).items[0]!.id);
    expect(((await state(g)) as unknown[]).slice(2)).toEqual(before.slice(2));
    const prefs = (await g.preferences.list()).items.map((x) => [
      x.subject_entity,
      x.strength,
      x.revision,
      x.properties,
    ]);
    expect(sorted(prefs)).toEqual(
      sorted([
        [ACME, 0.9, 1, { tier: "gold" }],
        [ACME_W, 0.1, 1, { tier: "bronze", since: 2020 }],
      ]),
    );
    const decisions = (await g.decisions.list()).items.map((x) => [
      x.actor_entity,
      x.outcome_entity,
      x.alternative_entities,
      x.status,
      x.summary,
    ]);
    expect(sorted(decisions)).toEqual(
      sorted([
        [ACME, GLOBEX, [], "active", null],
        [ACME_W, ADA, [GLOBEX], "reversed", "dropped"],
      ]),
    );
  });

  it.each([
    [ACME, "company:nope", NotFoundError, undefined],
    ["company:nope", ACME, NotFoundError, undefined],
    [ACME, ACME, ValidationError, "absorbed_id"],
    [ACME, ADA, ValidationError, "absorbed_id"],
    ["company:ghost", ACME, ValidationError, "survivor_id"],
  ])("refuses merging %s and %s", async (survivor, absorbed, error, field) => {
    const g = await graph();
    const ghost = { from_entity: ADA, type: "KNOWS", to_entity: "company:ghost" };
    await g.insert.facts({ relations: [ghost] }, { placeholders: true });
    const err = await g.entities.merge(survivor, absorbed).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(error);
    expect((err as { field?: string }).field).toBe(field);
  });

  it("keeps the values of an entity created since under the absorbed id when it unmerges", async () => {
    const g = await graph();
    const merge = (await g.entities.merge(ACME, ACME_W)).merges[0]!;
    await g.entities.create("Acme Widgets", "Company", { external_ids: { ticker: "AW" }, properties: { hq: "LA" } });
    await g.entities.unmerge(merge.id);
    const ent = (await g.entities.get(ACME_W))!;
    expect([ent.external_ids, ent.properties]).toEqual([{ ticker: "AW" }, { hq: "LA", size: 5 }]);
  });

  const undoChain = async (g: SelfGraph, pairs: Array<[string, string]>): Promise<void> => {
    const start = await state(g);
    const ids: string[] = [];
    for (const [survivor, absorbed] of pairs) ids.push((await g.entities.merge(survivor, absorbed)).merges[0]!.id);
    const merged = await state(g);
    for (const mid of ids.slice(0, -1)) {
      const err = await g.entities.unmerge(mid).catch((e: ValidationError) => e);
      expect(err).toBeInstanceOf(ValidationError);
      expect([(err as ValidationError).code, (err as ValidationError).field]).toEqual(["merge_order", "merge_id"]);
      expect((err as ValidationError).message).toMatch(
        new RegExp(`moved what it wrote; unmerge '${ids.at(-1)}' first$`),
      );
      expect(await state(g)).toEqual(merged);
    }
    for (const mid of [...ids].reverse()) await g.entities.unmerge(mid);
    expect(await state(g)).toEqual(start);
  };

  for (const [name, second] of [
    ["other-endpoint", ["person:ada-l", ADA]],
    ["survivor", [GLOBEX, ACME]],
  ] as Array<[string, [string, string]]>) {
    it(`unmerges chained merges newest first and refuses oldest first (${name})`, async () => {
      const g = await graph();
      await g.insert.facts({ entities: [{ type: "Person", name: "Ada L" }] }, { source_id: "s3" });
      await undoChain(g, [[ACME, ACME_W], second]);
    });
  }

  it("unmerges a chain of three merges newest first", async () => {
    const g = await graph();
    await g.insert.facts({ entities: [{ type: "Company", name: "Initech" }] }, { source_id: "s3" });
    await undoChain(g, [
      [ACME, ACME_W],
      [GLOBEX, ACME],
      ["company:initech", GLOBEX],
    ]);
  });

  it("moves a retired relation with its history and unmerge moves it back", async () => {
    const schema = {
      entities: [{ name: "Person" }, { name: "Company" }],
      relations: [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 }, to: { types: ["Company"] } }],
    };
    const g = open({ resolver: "exact", schema, contradiction: "supersede" });
    await g.insert.facts({ entities: ENTITIES });
    await g.insert.facts({ relations: [{ ...WORKS, event_time: "2010-01-01" }] }, { source_id: "s1" });
    await g.insert.facts(
      { relations: [{ ...WORKS, to_entity: GLOBEX, event_time: "2015-01-01" }] },
      { source_id: "s2" },
    );
    const before = await state(g);
    const res = await g.entities.merge(ACME, ACME_W);
    const then = await g.neighbors(ADA, { depth: 1, direction: "out", types: ["WORKS_AT"], as_of: "2012-06-01" });
    expect(then.relations.map((r) => r.to_entity)).toEqual([ACME]);
    const history = await g.relations.list({ from_entity: ADA, include_invalidated: true });
    const [old] = history.items.filter((r) => !r.is_current);
    expect([old!.to_entity, old!.event_time?.getUTCFullYear(), old!.invalidated_at !== null]).toEqual([
      ACME,
      2010,
      true,
    ]);
    const evidence = (await g.relations.evidence(old!.id)).items.map((e) => [e.source_id, e.quote]);
    expect(evidence).toEqual([["s1", "q"]]);
    await g.entities.unmerge(res.merges[0]!.id);
    expect(await state(g)).toEqual(before);
  });

  const ONE_EMPLOYER = {
    entities: [{ name: "Person" }, { name: "Company" }],
    relations: [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 }, to: { types: ["Company"] } }],
  };
  const movedJob = async (): Promise<SelfGraph> => {
    const g = open({ resolver: "exact", schema: ONE_EMPLOYER, contradiction: "supersede" });
    await g.insert.facts({ entities: ENTITIES });
    await g.insert.facts({ relations: [{ ...WORKS, event_time: "2010-01-01" }] }, { source_id: "s1" });
    await g.insert.facts(
      { relations: [{ ...WORKS, to_entity: GLOBEX, event_time: "2015-01-01" }] },
      { source_id: "s2" },
    );
    return g;
  };
  const jobs = async (g: SelfGraph) =>
    sorted(
      (await g.relations.list({ from_entity: ADA, include_invalidated: true })).items.map((r) => [
        r.to_entity,
        r.is_current,
        r.event_time?.getUTCFullYear(),
      ]),
    );

  it("moves nothing back when the moved relation was deleted and stated again", async () => {
    const g = await movedJob();
    const merge = (await g.entities.merge(ACME, ACME_W)).merges[0]!;
    await g.relations.delete(relationId(ADA, "WORKS_AT", ACME));
    const again = { from_entity: ADA, type: "WORKS_AT", to_entity: ACME, event_time: "2020-01-01" };
    await g.insert.facts({ relations: [again] }, { source_id: "s3" });
    await g.entities.unmerge(merge.id);
    const jobs = (await g.relations.list({ from_entity: ADA, include_invalidated: true })).items;
    expect(jobs.map((r) => [r.to_entity, r.is_current, r.event_time!.getUTCFullYear()]).sort()).toEqual([
      [ACME, true, 2020],
      [GLOBEX, false, 2015],
    ]);
  });

  it("refuses to unmerge over a fact written since under a moved retired id", async () => {
    const g = await movedJob();
    const merge = (await g.entities.merge(ACME, ACME_W)).merges[0]!;
    await g.entities.create("Acme Widgets", "Company");
    await g.insert.facts({ relations: [{ ...WORKS, event_time: "2020-01-01" }] }, { source_id: "s3" });
    const held = await jobs(g);
    await expect(g.entities.unmerge(merge.id)).rejects.toBeInstanceOf(ConflictError);
    expect(await jobs(g)).toEqual(held);
  });

  it("refuses to unmerge a certified reassertion of a moved retired relation", async () => {
    const g = await movedJob();
    const merge = (await g.entities.merge(ACME, ACME_W)).merges[0]!;
    const [back] = (
      await g.insert.facts(
        { relations: [{ ...WORKS, to_entity: ACME, event_time: "2020-01-01" }] },
        { source_id: "s3" },
      )
    ).relations;
    await g.relations.certify(back!.id, { by: "ops" });
    await expect(g.entities.unmerge(merge.id)).rejects.toMatchObject({ code: "relation_certified" });
  });

  const history = async (g: SelfGraph, rid: string) => [
    (await g.relations.versions(rid)).map((v) => [
      v.revision,
      v.is_current,
      v.event_time?.getUTCFullYear(),
      v.source_count,
    ]),
    (await g.relations.evidence(rid)).items.map((e) => e.source_id).sort(),
  ];
  const retiredByOf = async (g: SelfGraph) =>
    (await g.relations.versions(relationId(ADA, "WORKS_AT", GLOBEX))).map((v) => v.invalidated_by);

  it("leaves a retired relation stated again since on the survivor when it unmerges", async () => {
    const again = { ...WORKS, to_entity: ACME, event_time: "2020-01-01", evidence: [] };
    const [old, next] = [ACME_W, ACME].map((to) => relationId(ADA, "WORKS_AT", to)) as [string, string];
    const cases: Array<[(g: SelfGraph) => Promise<unknown>, unknown[]]> = [
      [(g) => g.insert.facts({ relations: [again] }, { source_id: "s3" }), [[[1, true, 2020, 1]], ["s3"]]],
      [
        (g) => g.insert.facts({ relations: [{ ...again, event_time: "2010-01-01" }] }, { source_id: "s3" }),
        [[[1, false, 2010, 1]], ["s3"]],
      ],
      [(g) => g.relations.create(ADA, "WORKS_AT", ACME, { event_time: "2020-01-01" }), [[[1, true, 2020, 0]], []]],
    ];
    for (const [write, kept] of cases) {
      const g = await movedJob();
      const before = await history(g, old);
      const merge = (await g.entities.merge(ACME, ACME_W)).merges[0]!;
      await write(g);
      const later = await g.decisions.create("later", { actor_entity: ADA, steps: [next] });
      await g.entities.unmerge(merge.id);
      expect(await history(g, old)).toEqual(before);
      expect(await history(g, next)).toEqual(kept);
      expect((await g.decisions.get(later.id))!.steps.map((s) => s.relation_id)).toEqual([next]);
      const current = (kept[0] as unknown[][])[0]![1];
      expect(await retiredByOf(g)).toEqual([current ? next : null]);
    }
  });

  it("keeps a relation that came back only while a current source states it when it unmerges", async () => {
    type Write = (g: SelfGraph) => Promise<unknown>;
    const says =
      (source: string, company = ACME): Write =>
      (g) => {
        const job = { from_entity: ADA, type: "WORKS_AT", to_entity: company };
        return g.insert.text(`${source} says so.`, { source_id: source, facts: { relations: [job] } });
      };
    const retire =
      (source: string): Write =>
      (g) =>
        g.sources.retire(source);
    const [kept, other] = [
      [ACME, 1],
      [ACME_W, 2],
    ];
    const cases: Array<[Write[], unknown[]]> = [
      [[], [other]],
      [[says("s3")], [kept, other]],
      [[says("s3"), retire("s3")], [other]],
      [[says("s3"), (g) => g.sources.erase("s3")], [other]],
      [
        [says("s3"), says("s4"), retire("s3")],
        [kept, other],
      ],
      [[says("s1")], [kept, other]],
      [[says("s2")], [kept, other]],
      [[says("s2"), retire("s2")], [[ACME_W, 1]]],
      [[retire("s2"), (g) => g.insert.text("s2 says so.", { source_id: "s2" })], [other]],
    ];
    for (const [writes, expected] of cases) {
      const g = open({ resolver: "exact" });
      await g.insert.facts({ entities: ENTITIES });
      await says("s1")(g);
      await says("s2", ACME_W)(g);
      await says("s5", ACME_W)(g);
      await g.sources.retire("s1");
      const merge = (await g.entities.merge(ACME, ACME_W)).merges[0]!;
      for (const write of writes) await write(g);
      await g.entities.unmerge(merge.id);
      const current = (await g.relations.list({ from_entity: ADA })).items;
      expect(sorted(current.map((r) => [r.to_entity, r.source_count]))).toEqual(expected);
      const versions = await g.relations.versions(relationId(ADA, "WORKS_AT", ACME));
      expect(versions.map((v) => v.is_current)).toEqual(expected.includes(kept) ? [true, false] : [false]);
    }
  });

  const saysJobs = async (g: SelfGraph, steps: string): Promise<void> => {
    for (const step of steps.split(", ")) {
      const [source, company, year, text = "v1", type = "WORKS_AT"] = step.split(" ") as [string, ...string[]];
      const dated = Number(year) ? { event_time: `${year}-01-01T00:00:00Z` } : {};
      const job = { from_entity: ADA, type, to_entity: `company:${company}`, ...dated };
      const saved = { source_id: source, facts: { relations: company === "-" ? [] : [job] }, replace_source: true };
      if (company) await g.insert.text(`${source} says ${text}.`, saved);
      else await g.sources.erase(source);
    }
  };
  const jobsNow = async (g: SelfGraph, type = "WORKS_AT"): Promise<string> => {
    const facts = (await g.relations.list({ from_entity: ADA })).items.filter((r) => r.type === type);
    return facts
      .map((r) => `${r.to_entity.slice("company:".length)} ${r.event_time?.getUTCFullYear() ?? "-"}`)
      .sort()
      .join(", ");
  };
  const thisYear = new Date().getUTCFullYear();

  it.each([
    ["undated", ONE_EMPLOYER, "2019", "2024", "s3 acme", "acme-widgets 2024"],
    ["undated over undated", ONE_EMPLOYER, "-", "2024", "s3 acme", "acme -"],
    ["dated", ONE_EMPLOYER, "2019", "2024", "s3 acme 2024", "acme 2024"],
    ["dated, no limit", null, "2019", "2024", "s3 acme 2024", "acme 2024, acme-widgets 2024"],
    ["saved again", null, "2019", "-", "s1 acme 2019", "acme 2019, acme-widgets -"],
    ["saved without it", null, "-", "-", "s1 globex", "acme-widgets -, globex -"],
    ["dropped, same text", null, "2019", "2024", "s3 acme, s3 -", "acme-widgets 2024"],
    ["dropped and dated before that", null, "2024", "2024", "s3 acme, s3 - - v2, s3 acme 2024", "acme-widgets 2024"],
    ["dropped after", ONE_EMPLOYER, "2019", "2024", "s3 acme 2024, s3 - - v2, s4 acme", `acme-widgets ${thisYear}`],
    ["first source erased", null, "2019", "2024", "s1, s3 acme 2024", "acme 2024, acme-widgets 2024"],
  ])(
    "settles what a source stated since as it would without the merge when it unmerges: %s",
    async (_name, schema, start, other, since, expected) => {
      for (const merging of [false, true]) {
        const g = open({ resolver: "exact", schema, contradiction: "supersede" });
        await g.insert.facts({ entities: ENTITIES });
        await saysJobs(g, `s1 acme ${start}, s2 acme-widgets ${other}`);
        await saysJobs(g, "still acme - v1 KNOWS, other acme-widgets - v1 KNOWS");
        for (const source of ["s1", "still"]) await g.sources.retire(source);
        const merge = merging ? (await g.entities.merge(ACME, ACME_W)).merges[0]! : null;
        await saysJobs(g, `still acme - v1 KNOWS, ${since}`);
        if (merge) await g.entities.unmerge(merge.id);
        expect(await jobsNow(g, "KNOWS")).toBe("acme -, acme-widgets -");
        expect(await jobsNow(g)).toBe(expected);
      }
    },
  );

  it("settles a source the merge carried when its record kept no starts and it unmerges", async () => {
    const g = open({ resolver: "exact" });
    await g.insert.facts({ entities: ENTITIES });
    await saysJobs(g, "s1 acme, s2 acme-widgets");
    await g.sources.retire("s1");
    const merge = (await g.entities.merge(ACME, ACME_W)).merges[0]!;
    await saysJobs(g, "s2 acme");
    const rows = await g.store.matchNodes(g.namespace, "Evidence", { equals: { source_id: "s2" } });
    const older = rows.filter((r) => r.target_id === relationId(ADA, "WORKS_AT", ACME));
    expect(older.length).toBe(1);
    await g.store.upsertNodes(
      g.namespace,
      "Evidence",
      older.map((r) => [r.id as string, { ...r, values_json: null }]),
    );
    await saysJobs(g, "s2 acme");
    await g.entities.unmerge(merge.id);
    expect(await jobsNow(g)).toBe("acme -, acme-widgets -");
  });

  it.each([
    ["stated", "s3 acme 2024", "acme 2024"],
    ["dropped after it took the place", "s3 acme 2024, s3 - - v2, s4 acme", `acme-widgets ${thisYear}`],
  ])(
    "settles what a source stated since on a retry of an unmerge cut off at any write: %s",
    async (_name, since, expected) => {
      const merged = async (): Promise<[SelfGraph, string]> => {
        const g = open({ resolver: "exact", schema: ONE_EMPLOYER, contradiction: "supersede" });
        await g.insert.facts({ entities: ENTITIES });
        await saysJobs(g, "s1 acme 2019, s2 acme-widgets 2024");
        await g.sources.retire("s1");
        const merge = (await g.entities.merge(ACME, ACME_W)).merges[0]!.id;
        await saysJobs(g, since);
        return [g, merge];
      };
      const [clean, first] = await merged();
      const writes = await countStoreWrites(clean, null, async () => void (await clean.entities.unmerge(first)));
      expect(await jobsNow(clean)).toBe(expected);
      for (let cut = 0; cut < (spec.transactional ? 0 : writes.length); cut++) {
        const [g, merge] = await merged();
        await countStoreWrites(g, cut, async () => {
          await expect(g.entities.unmerge(merge)).rejects.toThrow("connection lost");
        });
        const [left] = (await g.entities.merges(ACME)).items;
        if (left!.reverted_at === null) await g.entities.unmerge(merge);
        expect(await jobsNow(g), `cut at write ${cut}: ${writes[cut]}`).toBe(expected);
      }
    },
  );

  it("leaves a retired relation stated again under its own id on the survivor when it unmerges", async () => {
    const g = open({ resolver: "exact", schema: ONE_EMPLOYER, contradiction: "supersede" });
    await g.insert.facts({ entities: ENTITIES });
    const job = { id: "relation:job", from_entity: ADA, type: "WORKS_AT", to_entity: ACME_W };
    await g.insert.facts({ relations: [{ ...job, event_time: "2010-01-01" }] }, { source_id: "s1" });
    await g.insert.facts(
      { relations: [{ ...WORKS, to_entity: GLOBEX, event_time: "2015-01-01" }] },
      { source_id: "s2" },
    );
    const before = await history(g, job.id);
    const merge = (await g.entities.merge(ACME, ACME_W)).merges[0]!;
    await g.insert.facts({ relations: [{ ...job, to_entity: ACME, event_time: "2020-01-01" }] }, { source_id: "s3" });
    await g.entities.unmerge(merge.id);
    expect(await history(g, job.id)).toEqual(before);
    const next = relationId(ADA, "WORKS_AT", ACME);
    expect(await history(g, next)).toEqual([[[1, true, 2020, 1]], ["s3"]]);
    expect(await retiredByOf(g)).toEqual([next]);
  });

  it("moves back a retired relation that came back without being stated again", async () => {
    const undos = [
      (g: SelfGraph) => g.relations.delete(relationId(ADA, "WORKS_AT", GLOBEX)) as Promise<unknown>,
      (g: SelfGraph) => g.sources.retire("s2") as Promise<unknown>,
    ];
    for (const undo of undos) {
      const g = open({ resolver: "exact", schema: ONE_EMPLOYER, contradiction: "supersede" });
      await g.insert.facts({ entities: ENTITIES });
      const job = { ...WORKS, evidence: [] };
      await g.insert.facts({ relations: [{ ...job, event_time: "2010-01-01" }] }, { source_id: "s1" });
      await g.insert.facts(
        { relations: [{ ...job, to_entity: GLOBEX, event_time: "2015-01-01" }] },
        { source_id: "s2" },
      );
      const merge = (await g.entities.merge(ACME, ACME_W)).merges[0]!;
      await undo(g);
      const current = async () => (await g.relations.list({ from_entity: ADA })).items.map((r) => r.to_entity);
      expect(await current()).toEqual([ACME]);
      await g.entities.unmerge(merge.id);
      expect(await current()).toEqual([ACME_W]);
    }
  });

  it("keeps a decision step on a retired relation through a merge and back", async () => {
    const g = await movedJob();
    const [old, kept, moved] = [ACME_W, GLOBEX, ACME].map((to) => relationId(ADA, "WORKS_AT", to)) as [
      string,
      string,
      string,
    ];
    const decision = { title: "pick", actor_entity: ADA, steps: [old, kept] };
    await g.insert.facts({ decisions: [decision] }, { source_id: "s4" });
    const before = await state(g);
    const steps = async () =>
      Object.fromEntries(
        (await g.decisions.list()).items.map((d) => [d.title, d.steps.map((s) => [s.relation_id, s.to_entity])]),
      );
    const first = (await g.entities.merge(ACME, ACME_W)).merges[0]!;
    expect(await steps()).toEqual({
      pick: [
        [moved, ACME],
        [kept, GLOBEX],
      ],
    });
    await g.entities.unmerge(first.id);
    expect(await state(g)).toEqual(before);
    const second = (await g.entities.merge(ACME, ACME_W)).merges[0]!;
    await g.decisions.create("later", { actor_entity: ADA, steps: [moved] });
    await g.entities.unmerge(second.id);
    expect(await steps()).toEqual({
      pick: [
        [old, ACME_W],
        [kept, GLOBEX],
      ],
      later: [[old, ACME_W]],
    });
  });

  it("names the relation that retired a relation after both move and move back", async () => {
    const adaL = "person:ada-l";
    const g = open({ resolver: "exact", schema: ONE_EMPLOYER, contradiction: "supersede" });
    await g.insert.facts({ entities: [...ENTITIES, { type: "Person", name: "Ada L" }] });
    const job = { from_entity: adaL, type: "WORKS_AT", to_entity: ACME, event_time: "2010-01-01" };
    await g.insert.facts({ relations: [job] }, { source_id: "s1" });
    await g.insert.facts({ relations: [{ ...job, to_entity: GLOBEX, event_time: "2015-01-01" }] }, { source_id: "s2" });
    const retirer = async (who: string) =>
      (await g.relations.versions(relationId(who, "WORKS_AT", ACME))).map((v) => v.invalidated_by);
    const before = await state(g);
    const merge = (await g.entities.merge(ADA, adaL)).merges[0]!;
    expect(await retirer(ADA)).toEqual([relationId(ADA, "WORKS_AT", GLOBEX)]);
    await g.entities.unmerge(merge.id);
    expect(await state(g)).toEqual(before);
    expect(await retirer(adaL)).toEqual([relationId(adaL, "WORKS_AT", GLOBEX)]);
    await g.relations.delete(relationId(adaL, "WORKS_AT", GLOBEX));
    expect((await g.relations.list({ from_entity: adaL })).items.map((r) => r.to_entity)).toEqual([ACME]);
  });

  it("brings a merged retired relation back when the relation that retired it is removed", async () => {
    const g = open({ resolver: "exact", schema: ONE_EMPLOYER, contradiction: "supersede" });
    await g.insert.facts({ entities: [...ENTITIES, { type: "Person", name: "Ada L" }] });
    const job = { from_entity: "person:ada-l", type: "WORKS_AT", to_entity: ACME, event_time: "2010-01-01" };
    await g.insert.facts({ relations: [job] }, { source_id: "s1" });
    await g.insert.facts({ relations: [{ ...job, to_entity: GLOBEX, event_time: "2015-01-01" }] }, { source_id: "s2" });
    await g.entities.merge(ADA, "person:ada-l");
    await g.sources.retire("s2");
    expect((await g.relations.list({ from_entity: ADA })).items.map((r) => r.to_entity)).toEqual([ACME]);
  });

  it("moves a retired preference with its history and unmerge moves it back", async () => {
    const g = open({ resolver: "exact" });
    await g.insert.facts({ entities: ENTITIES });
    const pref = { subject_entity: ADA, key: "vendor", value_entity: ACME_W, event_time: "2010-01-01" };
    const [created] = (await g.insert.facts({ preferences: [pref] }, { source_id: "s1" })).preferences;
    await g.sources.retire("s1");
    const history = async (pid: string) =>
      (await g.preferences.versions(pid)).map((p) => [p.value_entity, p.is_current, p.event_time?.toISOString()]);
    const before = await history(created!.id);
    const res = await g.entities.merge(ACME, ACME_W);
    const [moved] = res.merges[0]!.rewrites.filter((rw) => rw.kind === "preference");
    expect(await history(moved!.id)).toEqual([[ACME, false, before[0]![2]]]);
    await g.entities.unmerge(res.merges[0]!.id);
    expect(await history(created!.id)).toEqual(before);
  });

  it("gives each retired preference version its own entities on unmerge and keeps a current one", async () => {
    for (const [first, second] of [
      [ACME, ACME_W],
      [ACME_W, ACME],
      [GLOBEX, ACME_W],
    ]) {
      const g = open({ resolver: "exact" });
      await g.insert.facts({ entities: ENTITIES });
      const pref = { subject_entity: ADA, key: "vendor", value_entity: ACME_W };
      await g.insert.facts({ preferences: [{ ...pref, about_entity: first }] }, { source_id: "s1" });
      const later = await g.insert.facts({ preferences: [{ ...pref, about_entity: second }] }, { source_id: "s2" });
      const pid = later.preferences[0]!.id;
      await g.sources.retire("s1");
      await g.sources.retire("s2");
      const before = await g.preferences.versions(pid);
      expect(before.map((v) => [v.about_entity, v.is_current])).toEqual([
        [second, false],
        [first, false],
      ]);
      const res = await g.entities.merge(ACME, ACME_W);
      const [moved] = res.merges[0]!.rewrites.filter((rw) => rw.kind === "preference");
      const versions = await g.preferences.versions(moved!.id);
      expect([versions.length, versions.some((v) => v.about_entity === ACME_W)]).toEqual([2, false]);
      await g.entities.unmerge(res.merges[0]!.id);
      expect(await g.preferences.versions(pid)).toEqual(before);
    }
    const g = open({ resolver: "exact" });
    await g.insert.facts({ entities: ENTITIES });
    const pref = { subject_entity: ADA, key: "vendor", value_entity: GLOBEX };
    await g.insert.facts({ preferences: [{ ...pref, about_entity: ACME_W }] }, { source_id: "s1" });
    const later = await g.insert.facts({ preferences: [{ ...pref, about_entity: ACME }] }, { source_id: "s2" });
    const now = later.preferences[0]!;
    const res = await g.entities.merge(ACME, ACME_W);
    expect(res.merges[0]!.rewrites.filter((rw) => rw.kind === "preference")).toEqual([]);
    const kept = (await g.preferences.get(now.id))!;
    expect([kept.about_entity, kept.is_current, kept.revision]).toEqual([ACME, true, now.revision]);
    expect(await g.preferences.versions(now.id)).toHaveLength(2);
  });

  it.each([undefined, "preference:vendor"])(
    "leaves a preference stated again since on the survivor (%s)",
    async (id) => {
      const g = open({ resolver: "exact" });
      await g.insert.facts({ entities: ENTITIES });
      const vendor = { subject_entity: ADA, key: "vendor", ...(id ? { id } : {}) };
      const first = { ...vendor, value_entity: ACME_W, event_time: "2010-01-01" };
      const old = (await g.insert.facts({ preferences: [first] }, { source_id: "s1" })).preferences[0]!;
      await g.sources.retire("s1");
      const history = async (pid: string) =>
        (await g.preferences.versions(pid)).map((p) => [p.value_entity, p.event_time!.getUTCFullYear(), p.is_current]);
      const before = await history(old.id);
      const res = await g.entities.merge(ACME, ACME_W);
      const again = { ...vendor, value_entity: ACME, event_time: "2020-01-01" };
      await g.insert.facts({ preferences: [again] }, { source_id: "s3" });
      await g.entities.unmerge(res.merges[0]!.id);
      expect(await history(old.id)).toEqual(before);
      expect(await history(preferenceId(ADA, "preference", "vendor", ACME))).toEqual([[ACME, 2020, true]]);
    },
  );

  it("moves nothing back when the moved preference was deleted and stated again", async () => {
    const g = open({ resolver: "exact" });
    await g.insert.facts({ entities: ENTITIES });
    const vendor = { subject_entity: ADA, key: "vendor" };
    const first = { ...vendor, value_entity: ACME_W, event_time: "2010-01-01" };
    await g.insert.facts({ preferences: [first] }, { source_id: "s1" });
    await g.sources.retire("s1");
    const merge = (await g.entities.merge(ACME, ACME_W)).merges[0]!;
    const [moved, old] = [ACME, ACME_W].map((value) => preferenceId(ADA, "preference", "vendor", value)) as [
      string,
      string,
    ];
    await g.preferences.delete(moved);
    const again = { ...vendor, value_entity: ACME, event_time: "2020-01-01" };
    await g.insert.facts({ preferences: [again] }, { source_id: "s3" });
    await g.entities.unmerge(merge.id);
    expect(await g.preferences.get(old)).toBeNull();
    const kept = await g.preferences.versions(moved);
    expect(kept.map((p) => [p.value_entity, p.is_current, p.event_time!.getUTCFullYear()])).toEqual([
      [ACME, true, 2020],
    ]);
  });

  it("refuses to overwrite a preference written since under a moved id", async () => {
    const g = open({ resolver: "exact" });
    await g.insert.facts({ entities: ENTITIES });
    const pref = { subject_entity: ADA, key: "vendor", value_entity: ACME_W };
    const old = (await g.insert.facts({ preferences: [pref] }, { source_id: "s1" })).preferences[0]!;
    await g.sources.retire("s1");
    const res = await g.entities.merge(ACME, ACME_W);
    await g.preferences.create(ADA, "vendor", GLOBEX, { id: old.id });
    await expect(g.entities.unmerge(res.merges[0]!.id)).rejects.toThrow(ConflictError);
    const kept = (await g.preferences.get(old.id))!;
    expect([kept.value_entity, kept.is_current]).toEqual([GLOBEX, true]);
  });

  it("names the schema route when one name is stored under two types", async () => {
    const g = open({});
    await g.insert.facts({
      entities: [
        { type: "Company", name: "Acme" },
        { type: "Organization", name: "Acme" },
      ],
    });
    await expect(g.entities.merge(ACME, "organization:acme")).rejects.toThrow(
      "declare one type as a parent or alias of the other in the schema",
    );
  });

  it("writes nothing on a dry run and lists what would move", async () => {
    const g = await graph();
    const before = await state(g);
    const plan = await g.entities.merge(ACME, ACME_W, { dry_run: true });
    expect(await state(g)).toEqual(before);
    expect((await g.entities.merges(ACME)).items).toEqual([]);
    const done = await g.entities.merge(ACME, ACME_W);
    const moved = (r: typeof done) => r.merges[0]!.rewrites.map((rw) => [rw.kind, rw.id]);
    expect(moved(plan)).toEqual(moved(done));
    expect([...plan.entities[0]!.aliases].sort()).toEqual([...done.entities[0]!.aliases].sort());
    expect(plan.warnings.map((w) => w.code)).toEqual(["entity_merged", "merge_self_loop"]);
    await expect(g.entities.merge(ACME, ACME_W, { dry_run: true })).rejects.toThrow(NotFoundError);
  });

  it.each([
    ["warn", ["contradiction", "entity_merged", "merge_self_loop", "preference_value_changed"]],
    ["supersede", ["entity_merged", "preference_superseded", "relation_superseded"]],
    ["off", ["entity_merged", "merge_self_loop"]],
  ] as const)("gives the warnings of the merge on a dry run, contradiction %s", async (contradiction, codes) => {
    const limits = [
      { type: "WORKS_AT", from: { max_count: 1 } },
      { type: "LEADS", to: { max_count: 1 } },
    ];
    const g = open({ schema: { relations: limits }, contradiction });
    const [ann, two] = ["person:ann", "person:ann-two"];
    const ends = (from_entity: string, type: string, to_entity: string, year: number) => ({
      from_entity,
      type,
      to_entity,
      event_time: `${year}-01-01`,
    });
    const likes = { subject_entity: ann, key: "firm", value_entity: "company:acme" };
    await g.insert.facts({
      entities: [
        ...["Ann", "Ann Two", "Bob"].map((name) => ({ type: "Person", name })),
        ...["Acme", "Globex"].map((name) => ({ type: "Company", name })),
      ],
      relations: [
        ends(ann, "WORKS_AT", "company:acme", 2020),
        ends(two, "WORKS_AT", "company:globex", 2021),
        ends("person:bob", "LEADS", ann, 2022),
        ends(ann, "LEADS", two, 2023),
        ends(two, "KNOWS", "person:bob", 2023),
        { ...ends(two, "KNOWS", "company:globex", 2021), id: "relation:own" },
      ],
      preferences: [
        likes,
        { ...likes, subject_entity: two, stance: "disinterest" },
        { ...likes, subject_entity: two, value_entity: "company:globex" },
      ],
    });
    if (contradiction === "supersede") {
      await g.relations.create("person:bob", "LEADS", two, { event_time: "2024-01-01" });
    }
    const before = await state(g);
    const plan = await g.entities.merge(ann, two, { dry_run: true });
    expect(await state(g)).toEqual(before);
    const done = await g.entities.merge(ann, two);
    const said = (r: typeof done) => r.warnings.map((w) => [w.code, w.message]);
    expect(said(plan)).toEqual(said(done));
    expect([...new Set(plan.warnings.map((w) => w.code))].sort()).toEqual(codes);
  });

  it("keeps its note and actor on the merge record", async () => {
    const g = await graph();
    const start = new Date(Date.now() - 1);
    const done = await g.entities.merge(ACME, ACME_W, { note: "same company", actor: "ops" });
    const rec = done.merges[0]!;
    expect([rec.note, rec.actor, rec.matched]).toEqual(["same company", "ops", []]);
    const listed = (await g.entities.merges(ACME)).items.map((m) => [m.note, m.actor]);
    expect(listed).toEqual([["same company", "ops"]]);
    const diffed = (await g.diff(start)).entities_merged.map((m) => [m.note, m.actor]);
    expect(diffed).toEqual([["same company", "ops"]]);
    for (const [given, kept] of [
      [{}, ["same company", "ops"]],
      [{ note: "", actor: "" }, ["", ""]],
    ] as const) {
      await g.entities.create("Acme Widgets", "Company", { id: ACME_W });
      const again = (await g.entities.merge(ACME, ACME_W, given)).merges[0]!;
      expect([again.note, again.actor]).toEqual(kept);
    }
    await expect(g.entities.merge(ACME, GLOBEX, { nope: 1 } as never)).rejects.toThrow(/unknown option 'nope'/);
  });

  it("restores a survivor relation and the certification the merge ended when it unmerges", async () => {
    const [g, rid] = await owned();
    await g.relations.certify(rid, { by: "ann", note: "Read the filing." });
    const merged = await g.entities.merge(ACME, ACME_W);
    expect((await g.relations.get(rid))!.certified_by).toBeNull();
    await g.entities.unmerge(merged.merges[0]!.id);
    const rel = (await g.relations.get(rid))!;
    expect([rel.revision, rel.event_time!.getUTCFullYear(), rel.certified_by]).toEqual([1, 2020, "ann"]);
    expect(rel.certifications.map((c) => [c.by, c.until, c.note])).toEqual([["ann", null, "Read the filing."]]);
  });

  it("gives a survivor its own spelling of an alias back when it unmerges", async () => {
    const g = await graph();
    await g.entities.update(ACME, { aliases: ["zz", "Kept"] });
    await g.entities.update(ACME_W, { aliases: ["ZZ", "kept"] });
    const merge = (await g.entities.merge(ACME, ACME_W)).merges[0]!;
    expect(merge.replaced_aliases).toEqual(["zz"]);
    expect((await g.entities.get(ACME))!.aliases).toContain("ZZ");
    expect((await g.entities.unmerge(merge.id)).survivor!.aliases).toEqual(["Kept", "zz"]);
    await g.entities.update(ACME, { remove_aliases: ["zz"] });
    const again = (await g.entities.merge(ACME, ACME_W)).merges[0]!;
    await g.entities.update(ACME, { aliases: ["zz"] });
    expect((await g.entities.get(ACME))!.aliases).toContain("ZZ");
    expect((await g.entities.unmerge(again.id)).survivor!.aliases).toEqual(["Kept", "zz"]);
  });

  it.each([
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ])("leaves a survivor the aliases it had when it unmerges %i, %i, %i", async (...order) => {
    const spelled = [["ax", "strasse"], ["AX"], ["Ax", "STRASSE"]];
    for (const own of [[], ["ax"]]) {
      const g = open();
      await g.entities.create("Globex", "Company", { aliases: own });
      const merges: string[] = [];
      for (const [i, aliases] of spelled.entries()) {
        await g.entities.create(`N${i}`, "Company", { aliases });
        merges.push((await g.entities.merge(GLOBEX, `company:n${i}`)).merges[0]!.id);
      }
      const live = new Set(order);
      let left: string[] = [];
      for (const i of order) {
        await g.entities.unmerge(merges[i]!);
        live.delete(i);
        const brought = [...live].flatMap((j) => [`N${j}`, ...spelled[j]!]);
        left = (await g.entities.get(GLOBEX))!.aliases;
        const folded = new Set([...own, ...brought].map((a) => a.toLowerCase()));
        expect(left.map((a) => a.toLowerCase()).sort()).toEqual([...folded].sort());
        expect((await g.entities.get(`company:n${i}`))!.aliases).toEqual(spelled[i]);
      }
      expect(left).toEqual(own);
    }
  });

  it("keeps the created_at of a decision that moves with its actor through merge and unmerge", async () => {
    const [g] = await owned();
    const made = (await g.decisions.create("Pick Postgres", { actor_entity: ACME_W })).created_at;
    const merged = await g.entities.merge(ACME, ACME_W);
    expect((await g.decisions.list()).items.map((d) => d.created_at)).toEqual([made]);
    await g.entities.unmerge(merged.merges[0]!.id);
    expect((await g.decisions.list()).items.map((d) => [d.actor_entity, d.created_at])).toEqual([[ACME_W, made]]);
  });

  it("keeps the earlier merge and its undo when it merges the pair again", async () => {
    const [g] = await owned();
    const first = (await g.entities.merge(ACME, ACME_W)).merges[0]!;
    const undone = (await g.entities.unmerge(first.id)).merge;
    const again = (await g.entities.merge(ACME, ACME_W)).merges[0]!;
    const listed = (await g.entities.merges(ACME)).items.map((m) => [m.created_at, m.reverted_at]);
    expect(sorted(listed)).toEqual(
      sorted([
        [first.created_at, undone.reverted_at],
        [again.created_at, null],
      ]),
    );
    expect(again.id).toBe(first.id);
  });

  it("finds the merge of an absorbed id and names the survivor in errors", async () => {
    const [g] = await owned();
    await g.entities.create("Acme Labs", "Company");
    await g.entities.merge(ACME_W, "company:acme-labs");
    const mergeId = (await g.entities.merge(ACME, ACME_W)).merges[0]!.id;
    expect((await g.entities.merges(ACME_W)).items.map((m) => m.id)).toEqual([mergeId]);
    const said = `it was merged into '${ACME}' by merge ${mergeId}`;
    await expect(g.entities.update(ACME_W, { aliases: ["AW"] })).rejects.toThrow(said);
    await expect(g.neighbors(ACME_W)).rejects.toThrow(said);
    await expect(g.entities.unmerge(ACME)).rejects.toThrow("unmerge takes a merge id (entitymerge:...)");
  });

  it("follows schema type compatibility", async () => {
    const schema = { entities: [{ name: "Org" }, { name: "Company", parent: "Org" }, { name: "Person" }] };
    const g = open({ schema });
    await g.insert.facts({
      entities: [
        { type: "Org", name: "Acme" },
        { type: "Company", name: "Acme Widgets" },
      ],
    });
    expect((await g.entities.merge("org:acme", ACME_W)).merges[0]!.survivor_id).toBe("org:acme");
  });

  it("brings back a decision alternative the merge folded", async () => {
    const g = open();
    for (const name of ["Fjord Tiles", "Azulejos Lisboa", "Azulejos Porto"]) {
      await g.entities.create(name, "Company");
    }
    const options = ["company:azulejos-lisboa", "company:azulejos-porto"];
    const decision = await g.decisions.create("Pick the tiles", {
      outcome_entity: "company:fjord-tiles",
      alternative_entities: options,
    });
    const merged = await g.entities.merge(options[0]!, options[1]!);
    expect((await g.decisions.get(decision.id))!.alternative_entities).toEqual(options.slice(0, 1));

    await g.entities.unmerge(merged.merges[0]!.id);

    expect((await g.decisions.get(decision.id))!.alternative_entities).toEqual(options);
  });

  it("lets erase reach the decision an unmerge gives back (#2299)", async () => {
    const cases: Array<[string, string[]]> = [
      ["a ann, merge, b anne", ["person:ann"]],
      ["a ann, b anne, merge", ["person:ann"]],
      ["hand ann, merge, b anne", ["person:ann"]],
      ["a ann, hand anne, merge, b anne", ["person:ann", "person:anne"]],
      ["a ann, b anne, c anne, merge", ["person:ann", "person:anne"]],
      ["a ann, merge, b anne, c anne", ["person:ann", "person:anne"]],
      ["a ann, merge, b anne, hand anne", ["person:ann", "person:anne"]],
    ];
    for (const [steps, left] of cases) {
      const g = open();
      for (const name of ["Ann", "Anne"]) await g.entities.create(name, "Person");
      let merge = "";
      for (const step of steps.split(", ")) {
        if (step === "merge") {
          merge = (await g.entities.merge("person:ann", "person:anne")).merges[0]!.id;
          continue;
        }
        const [who, name] = step.split(" ") as [string, string];
        const entities = [{ type: "Person", name: name === "ann" ? "Ann" : "Anne" }];
        const decisions = [{ title: "Pick", actor_entity: `person:${name}`, rationale: who }];
        await g.insert.facts({ entities, decisions }, { source_id: who === "hand" ? null : who });
      }
      const actors = async () => (await g.decisions.list()).items.map((d) => d.actor_entity).sort();
      await g.entities.unmerge(merge);
      expect(await actors(), steps).toEqual(["person:ann", "person:anne"]);
      await g.sources.erase("b");
      expect(await actors(), steps).toEqual(left);
    }
  });

  it.each(["merge", "unmerge"])(
    "lets erase reach the decision after a %s cut off at any write (#2299)",
    async (cutOff) => {
      const picked = async (): Promise<SelfGraph> => {
        const g = open();
        for (const [source_id, name] of [
          ["a", "Ann"],
          ["b", "Anne"],
        ] as const) {
          const decisions = [{ title: "Pick", actor_entity: `person:${name.toLowerCase()}`, rationale: source_id }];
          await g.insert.facts({ entities: [{ type: "Person", name }], decisions }, { source_id });
        }
        if (cutOff === "unmerge") await g.entities.merge("person:ann", "person:anne");
        return g;
      };
      const undo = async (g: SelfGraph): Promise<void> => {
        const [merge] = (await g.entities.merges("person:ann")).items;
        if (merge!.reverted_at === null) await g.entities.unmerge(merge!.id);
      };
      const act = async (g: SelfGraph): Promise<void> => {
        if (cutOff === "merge") await g.entities.merge("person:ann", "person:anne");
        else await undo(g);
      };
      const actors = async (g: SelfGraph) => (await g.decisions.list()).items.map((d) => d.actor_entity).sort();
      const left = async (g: SelfGraph) => {
        await undo(g);
        const before = await actors(g);
        await g.sources.erase("b");
        return [before, await actors(g)];
      };
      const whole = [["person:ann", "person:anne"], ["person:ann"]];
      const clean = await picked();
      const writes = await countStoreWrites(clean, null, () => act(clean));
      expect(await left(clean)).toEqual(whole);
      for (let cut = 0; cut < (spec.transactional ? 0 : writes.length); cut++) {
        const g = await picked();
        await countStoreWrites(g, cut, async () => {
          await expect(act(g)).rejects.toThrow("connection lost");
        });
        await act(g).catch((error) => {
          if (!(error instanceof NotFoundError)) throw error;
        });
        expect(await left(g), `cut at write ${cut}: ${writes[cut]}`).toEqual(whole);
      }
    },
  );
}

await forEachStore("entities.merge", suite);
