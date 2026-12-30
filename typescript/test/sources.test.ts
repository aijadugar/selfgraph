import { expect, it, vi } from "vitest";

import {
  decisionId,
  type FactsInput,
  type LLMClient,
  NotFoundError,
  preferenceId,
  type RetrieveOptions,
  relationId,
  type Schema,
  type SelfGraph,
  ValidationError,
} from "../src/index.js";
import { quoteCheck } from "../src/provenance.js";
import { forEachStore, freshGraphs, SINGLE_EMPLOYER, type StoreSpec, storeCalls } from "./helpers.js";

const PEOPLE = [
  { type: "Person", name: "Ann" },
  { type: "Company", name: "Acme" },
  { type: "Company", name: "Globex" },
];
const WORKS = { from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:acme" };
const ADVISES = { from_entity: "person:ann", type: "ADVISES", to_entity: "company:globex" };

const OWNS = { from_entity: "person:ann", type: "WORKS_ON", to_entity: "service:billing" };
const owns = relationId(OWNS.from_entity, OWNS.type, OWNS.to_entity);
const billing = (owner?: string | null, role?: string | null): FactsInput => ({
  entities: [
    { type: "Service", name: "Billing", properties: owner ? { owner } : {} },
    { type: "Person", name: "Ann" },
  ],
  relations: [{ ...OWNS, properties: role ? { role } : {} }],
});
const heldValues = async (g: SelfGraph, when: { as_of?: Date } = {}) => [
  (await g.entities.get("service:billing", when))!.properties.owner,
  (await g.relations.list(when)).items[0]!.properties.role,
];
const withdraw = async (g: SelfGraph, how: string) => {
  if (how === "retire") return g.sources.retire("note");
  if (how === "sync") return g.insert.sync({ note: "" });
  return g.insert.text("Ann works on it.", { source_id: "note", replace_source: true, facts: billing() });
};

const WITHDRAWALS = ["replace", "retire", "sync"].flatMap((how) => ["nothing", "source", "hand"].map((b) => [how, b]));

const REMOVALS = ["erase", "delete", "batch", "entity", "prune"].flatMap((remove) =>
  ["replace", "retire"].map((how) => [remove, how] as const),
);

const JUDGE: LLMClient = {
  generate: async (args) => args.output.parse({ retired: [1] }),
};

const FIRST_DRAFT =
  "Ann works at Acme. Ann advises Globex. Ann founded Initech. Ann left Umbrella in the spring of 2019. " +
  "Ann likes Hooli.";
const NEXT_DRAFT = "Ann  works at ACME. So, Ann advises Globex. Ann founded Initech! Ann founded Initech.";
const QUOTES = {
  WORKS_AT: "works at",
  ADVISES: "Ann advises Globex",
  FOUNDED: "Ann founded Initech",
  LEFT: "Ann left Umbrella",
  LIKES: "Ann likes Hooli",
};
const quoting = (quotes: Record<string, string>, source_id = "memo") => ({
  entities: PEOPLE.slice(0, 2),
  relations: Object.entries(quotes).map(([type, quote]) => ({ ...WORKS, type, evidence: [{ source_id, quote }] })),
});

const drifts = (text: string, quote: string, start_offset: number | null, end_offset: number | null) => {
  const evidence = { source_id: "memo", source_version: "", chunk_id: null, quote, start_offset, end_offset };
  const found = quoteCheck("memo", text, [["relation:a", { ...evidence, confidence: null, alignment: null }]]);
  return found.drifted.map((d) => d.status);
};

it("stops looking for a quote once its repeats settle the answer", () => {
  const text = "ab ".repeat(1000);
  for (const [start, end, statuses, most] of [
    [null, null, ["ambiguous"], 2],
    [31, 33, ["ambiguous"], 12],
    [null, 31, ["ambiguous"], 11],
    [30, null, [], 11],
    [null, 62, [], 21],
  ] as const) {
    const search = vi.spyOn(String.prototype, "indexOf");
    const found = drifts(text, "ab", start, end);
    const looked = search.mock.calls.filter(([wanted]) => wanted === "ab").length;
    search.mockRestore();
    expect(found).toEqual(statuses);
    expect(looked).toBeLessThanOrEqual(most);
  }
});

it("reads an end offset of zero as no place", () => {
  for (const text of ["", "Bob called."]) expect(drifts(text, "Ann", null, 0)).toEqual(["gone"]);
});

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "sources");

  it("lists, gets, and retires what one source wrote", async () => {
    const g = open();
    const first = await g.insert.facts({ entities: PEOPLE, relations: [WORKS, ADVISES] }, { source_id: "crm" });
    await g.insert.facts({ entities: PEOPLE.slice(0, 2), relations: [WORKS] }, { source_id: "wiki" });
    const works = relationId(WORKS.from_entity, WORKS.type, WORKS.to_entity);
    const advises = relationId(ADVISES.from_entity, ADVISES.type, ADVISES.to_entity);

    const page = await g.sources.list({ limit: 1 });
    expect(page.items.map((s) => s.source_id)).toEqual(["crm"]);
    const rest = await g.sources.list({ limit: 1, cursor: page.next_cursor });
    expect([rest.items.map((s) => s.id), rest.next_cursor]).toEqual([["source:wiki"], null]);
    const crm = page.items[0]!;
    expect([crm.entities, crm.relations, crm.preferences, crm.decisions]).toEqual([3, 2, 0, 0]);
    expect([crm.source_version, crm.versions[0]!.id]).toEqual([first.source_version, first.source_version]);
    expect([crm.created_at, crm.retired_at]).toEqual([first.created_at, null]);

    const at = new Date();
    const result = await g.sources.retire("crm", { at });
    expect([result.source_id, result.source_diff.retired]).toEqual(["crm", [advises]]);
    expect(result.warnings.map((w) => [w.code, w.source_id])).toEqual([["fact_retired_by_source", "crm"]]);
    expect(await g.relations.get(advises)).toBeNull();
    expect((await g.relations.get(works))!.source_count).toBe(1);

    const related = async (when: RetrieveOptions = {}) =>
      (await g.retrieve(null, { entity_ids: ["person:ann"], ...when })).subgraph.relations.map((r) => r.id).sort();
    expect(await related({ as_of: first.created_at })).toEqual([works, advises].sort());
    expect(await related()).toEqual([works]);
    const gone = (await g.sources.get("crm"))!;
    expect([gone.source_version, gone.retired_at, gone.entities, gone.relations]).toEqual([null, at, 0, 0]);
    expect(gone.versions).toHaveLength(1);
    expect((await g.sources.get("wiki"))!.relations).toBe(1);
    const again = await g.sources.retire("crm");
    expect([again.source_diff.retired, again.warnings]).toEqual([[], []]);
  });

  it("shortens a scheduled relation end when retiring its last source", async () => {
    for (const shared of [false, true]) {
      const g = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
      const works = { ...WORKS, event_time: "2020-01-01" };
      await g.insert.facts({ entities: PEOPLE, relations: [works] }, { source_id: "crm" });
      if (shared) await g.insert.facts({ relations: [works] }, { source_id: "wiki" });
      const later = await g.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: "2099-01-01" });
      const rid = relationId(WORKS.from_entity, WORKS.type, WORKS.to_entity);
      expect((await g.relations.get(rid))!.invalidated_by).toBe(later.id);
      const at = new Date("2024-01-01T00:00:00Z");
      const result = await g.sources.retire("crm", { at });
      expect(result.source_diff.retired).toEqual(shared ? [] : [rid]);
      expect(result.warnings.map((w) => w.code)).toEqual(shared ? [] : ["fact_retired_by_source"]);
      expect((await g.sources.get("crm"))!.retired_at).toEqual(at);
      expect((await g.retrieve("Ann")).subgraph.relations.map((r) => r.id).sort()).toEqual(shared ? [rid] : []);
      expect((await g.relations.get(rid)) !== null).toBe(shared);
      expect((await g.relations.get(rid, { as_of: "2023-01-01" }))!.id).toBe(rid);
      expect((await g.relations.get(rid, { as_of: "2025-01-01", known_at: later.created_at }))!.id).toBe(rid);
      expect((await g.relations.get(later.id, { as_of: "2099-01-01" }))!.id).toBe(later.id);
      const newest = (await g.relations.versions(rid))[0]!;
      expect(newest.invalidated_at).toEqual(shared ? later.event_time : at);
      expect((await g.sources.retire("crm")).source_diff.retired).toEqual([]);
    }
  });

  it("restores only the gap before a scheduled successor when retiring a source", async () => {
    for (const older of [false, true]) {
      const g = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
      const people = [...PEOPLE, { type: "Company", name: "Initech" }, { type: "Company", name: "Umbrella" }];
      await g.insert.facts({ entities: people });
      const old = older
        ? (
            await g.insert.facts(
              { relations: [{ ...WORKS, to_entity: "company:umbrella", event_time: "2019-01-01" }] },
              { source_id: "old" },
            )
          ).relations[0]!
        : null;
      const first = (
        await g.insert.facts({ relations: [{ ...WORKS, event_time: "2020-01-01" }] }, { source_id: "wiki" })
      ).relations[0]!;
      const middle = (
        await g.insert.facts(
          { relations: [{ ...WORKS, to_entity: "company:globex", event_time: "2022-01-01" }] },
          { source_id: "crm" },
        )
      ).relations[0]!;
      const later = await g.relations.create("person:ann", "WORKS_AT", "company:initech", { event_time: "2099-01-01" });
      const at = new Date("2024-01-01T00:00:00Z");
      const related = async (as_of: string, when: RetrieveOptions = {}) =>
        (await g.retrieve(null, { entity_ids: ["person:ann"], as_of, ...when })).subgraph.relations
          .map((r) => r.id)
          .sort();

      expect(await related("2023-01-01")).toEqual([middle.id]);
      expect(await related("2025-01-01")).toEqual([middle.id]);
      expect((await g.sources.retire("crm", { at })).source_diff.retired).toEqual([middle.id]);
      expect(await related("2021-01-01")).toEqual([first.id]);
      expect(await related("2022-01-01")).toEqual([middle.id]);
      expect(await related("2023-01-01")).toEqual([middle.id]);
      expect(await related("2024-01-01")).toEqual([first.id]);
      expect(await related("2098-12-31")).toEqual([first.id]);
      expect(await related("2099-01-01")).toEqual([later.id]);
      expect(await related("2025-01-01", { known_at: later.created_at })).toEqual([middle.id]);
      const [restored, original] = await g.relations.versions(first.id);
      expect([restored!.event_time, restored!.invalidated_at, restored!.invalidated_by]).toEqual([
        at,
        later.event_time,
        later.id,
      ]);
      expect([original!.event_time, original!.invalidated_at, original!.invalidated_by]).toEqual([
        first.event_time,
        middle.event_time,
        middle.id,
      ]);
      if (old) {
        expect(await related("2019-06-01")).toEqual([old.id]);
        expect(await g.relations.versions(old.id)).toHaveLength(1);
      }
      expect((await g.sources.retire("crm")).source_diff.retired).toEqual([]);
      expect(await g.relations.versions(first.id)).toHaveLength(2);
    }
  });

  it("shortens a scheduled preference end when retiring its last source", async () => {
    for (const shared of [false, true]) {
      const g = open();
      const liked = {
        subject_entity: "person:ann",
        key: "company",
        value_entity: "company:acme",
        event_time: "2020-01-01",
      };
      const first = (await g.insert.facts({ entities: PEOPLE, preferences: [liked] }, { source_id: "crm" }))
        .preferences[0]!;
      if (shared) await g.insert.facts({ preferences: [liked] }, { source_id: "wiki" });
      const later = await g.preferences.create("person:ann", "company", "company:acme", {
        stance: "disinterest",
        event_time: "2099-01-01",
      });
      expect((await g.preferences.get(first.id))!.invalidated_by).toBe(later.id);
      const at = new Date("2024-01-01T00:00:00Z");
      const result = await g.sources.retire("crm", { at });
      expect(result.source_diff.retired).toEqual([]);
      expect(result.warnings.map((w) => w.code)).toEqual(shared ? [] : ["fact_retired_by_source"]);
      expect((await g.preferences.list()).items.map((p) => p.id)).toEqual(shared ? [first.id] : []);
      expect((await g.preferences.get(first.id)) !== null).toBe(shared);
      expect((await g.preferences.get(first.id, { as_of: "2023-01-01" }))!.id).toBe(first.id);
      expect((await g.preferences.get(first.id, { as_of: "2025-01-01", known_at: later.created_at }))!.id).toBe(
        first.id,
      );
      expect((await g.preferences.get(later.id, { as_of: "2099-01-01" }))!.id).toBe(later.id);
      const newest = (await g.preferences.versions(first.id))[0]!;
      expect(newest.invalidated_at).toEqual(shared ? later.event_time : at);
      expect((await g.sources.retire("crm")).warnings).toEqual([]);
    }
  });

  it("tells how each quote drifted from the current text", async () => {
    const g = open();
    await g.insert.text(FIRST_DRAFT, { source_id: "memo", facts: quoting(QUOTES) });
    const same = await g.sources.checkQuotes("memo", `\ufeff${FIRST_DRAFT}`);
    expect(same).toEqual({ source_id: "memo", intact: 5, drifted: [] });
    const recased = await g.sources.checkQuotes("memo", FIRST_DRAFT.replace("works at", "WORKS\nAT"));
    expect([recased.intact, recased.drifted]).toEqual([5, []]);

    const found = await g.sources.checkQuotes("memo", NEXT_DRAFT);
    const at = NEXT_DRAFT.indexOf("Ann advises");
    const moved = NEXT_DRAFT.indexOf("works at");
    const id = (type: string) => relationId("person:ann", type, "company:acme");
    const drift = Object.fromEntries(
      found.drifted.map((d) => [d.relation_id, [d.status, d.start_offset, d.end_offset]]),
    );
    expect(drift).toEqual({
      [id("WORKS_AT")]: ["moved", moved, moved + 8],
      [id("ADVISES")]: ["moved", at, at + 18],
      [id("FOUNDED")]: ["ambiguous", null, null],
      [id("LEFT")]: ["changed", null, null],
      [id("LIKES")]: ["gone", null, null],
    });
    expect(new Set(found.drifted.map((d) => d.evidence.quote))).toEqual(new Set(Object.values(QUOTES)));
    expect((await g.sources.checkQuotes("memo", FIRST_DRAFT)).intact).toBe(5);

    await g.relations.end(id("LIKES"), { at: new Date() });
    const empty = await g.sources.checkQuotes("memo", "");
    const left = ["WORKS_AT", "ADVISES", "FOUNDED", "LEFT"].map(id).sort();
    expect(empty.drifted.map((d) => d.relation_id).sort()).toEqual(left);
    expect(new Set(empty.drifted.map((d) => d.status))).toEqual(new Set(["gone"]));
  });

  it("checks only the quotes the source still states", async () => {
    const g = open();
    const advises = quoting({ ADVISES: QUOTES.ADVISES });
    await g.insert.text(FIRST_DRAFT, { source_id: "memo", facts: advises });
    await g.insert.text(NEXT_DRAFT, { source_id: "memo", facts: advises, replace_source: true });
    const kept = await g.sources.checkQuotes("memo", NEXT_DRAFT);
    expect([kept.intact, kept.drifted]).toEqual([1, []]);

    await g.insert.facts(quoting({ KNOWS: "Ann knows Acme", MET: "Ann" }, "call"));
    const call = await g.sources.checkQuotes("call", "Ann knows Acme. Ann called.");
    expect([call.intact, call.drifted.map((d) => d.status)]).toEqual([1, ["ambiguous"]]);
    const lost = await g.sources.checkQuotes("call", "Bob called.");
    expect(lost.drifted.map((d) => d.status)).toEqual(["gone", "gone"]);

    const line = "Ann: password=hunter2x9 ok";
    await g.insert.text(line, { source_id: "keys", facts: quoting({ HAS: "password=hunter2x9 ok" }, "keys") });
    expect((await g.sources.checkQuotes("keys", line)).intact).toBe(1);
    expect((await g.sources.checkQuotes("keys", line, { redact: false })).intact).toBe(0);

    await expect(g.sources.checkQuotes("nope", "text")).rejects.toThrow("Source 'nope' does not exist");
    await expect(g.sources.checkQuotes("memo", 3 as never)).rejects.toThrow("text must be a string, got number");
  });

  it("checks a relation's quotes until its scheduled end", async () => {
    const g = open();
    await g.insert.text(FIRST_DRAFT, { source_id: "memo", facts: quoting(QUOTES) });
    const id = relationId("person:ann", "LEFT", "company:acme");
    await g.relations.end(id, { at: new Date(Date.now() + 86_400_000) });
    expect(await g.relations.get(id)).not.toBeNull();
    expect((await g.sources.checkQuotes("memo", FIRST_DRAFT)).intact).toBe(5);
  });

  it("erases what only one source backs, with a dry run first", async () => {
    const g = open();
    const liked = { subject_entity: "person:ann", key: "company", value_entity: "company:globex" };
    const facts = { entities: PEOPLE, relations: [WORKS, ADVISES], preferences: [liked] };
    const first = await g.insert.text("Ann advises Globex and likes it.", { source_id: "crm", facts });
    await g.insert.facts({ entities: PEOPLE.slice(0, 2), relations: [WORKS] }, { source_id: "wiki" });
    const works = relationId(WORKS.from_entity, WORKS.type, WORKS.to_entity);
    const advises = relationId(ADVISES.from_entity, ADVISES.type, ADVISES.to_entity);
    const likedId = preferenceId("person:ann", "preference", "company", "company:globex");

    expect((await g.search("advises Globex", { kinds: ["passage"] })).hits).not.toEqual([]);
    const plan = await g.sources.erase("crm", { dry_run: true });
    expect(plan.erased).toEqual([advises, likedId, "company:globex"].sort());
    expect([plan.dry_run, plan.source_versions, plan.passages, plan.deleted_entities]).toEqual([true, 1, 1, 0]);
    expect(await g.relations.get(advises)).not.toBeNull();

    const done = await g.sources.erase("crm");
    expect([done.dry_run, done.erased, done.evidence]).toEqual([false, plan.erased, plan.evidence]);
    expect([done.deleted_entities, done.deleted_relation_versions, done.deleted_preference_versions]).toEqual([
      1, 1, 1,
    ]);
    expect(await g.sources.get("crm")).toBeNull();
    expect((await g.sources.list()).items.map((s) => s.source_id)).toEqual(["wiki"]);
    await expect(g.relations.versions(advises)).rejects.toThrow("does not exist");
    expect(await g.entities.get("company:globex")).toBeNull();
    expect((await g.relations.get(works))!.source_count).toBe(1);
    expect((await g.entities.get("person:ann"))!.source_count).toBe(1);
    const past = await g.retrieve(null, { entity_ids: ["person:ann"], as_of: first.created_at });
    expect(past.subgraph.relations.map((r) => r.id)).toEqual([works]);
    expect((await g.search("advises Globex", { kinds: ["passage"] })).hits).toEqual([]);
    await expect(g.sources.erase("crm")).rejects.toThrow("Source 'crm' does not exist");
    await expect(g.sources.erase("wiki", { dry_run: "yes" as never })).rejects.toThrow("dry_run must be a boolean");
  });

  it("keeps an alias another source spells with an invisible character", async () => {
    const g = open();
    await g.entities.create("Acme", "Company");
    for (const [source_id, alias] of [
      ["plain", "Zeta"],
      ["hidden", "Ze\u200bta"],
    ] as const)
      await g.insert.facts({ entities: [{ type: "Company", name: "Acme", aliases: [alias] }] }, { source_id });
    await g.sources.erase("plain");
    expect((await g.entities.get("company:acme"))!.aliases).toEqual(["Zeta"]);
    await g.sources.erase("hidden");
    expect((await g.entities.get("company:acme"))!.aliases).toEqual([]);
  });

  it("takes back the values only the erased source wrote", async () => {
    const g = open();
    const secret = "SSN-987-65-4321";
    const knows = { from_entity: "person:ann", type: "KNOWS", to_entity: "person:bob" };
    const bob = { type: "Person", name: "Bob" };
    const smith = { type: "Person", name: "A. Smith" };
    const wikiAnn = { type: "Person", name: "Ann", properties: { team: "blue", city: "Paris" } };
    const wiki = { entities: [wikiAnn, bob, smith], relations: [{ ...knows, properties: { since: "2019" } }] };
    await g.insert.facts(wiki, { source_id: "wiki" });
    const ann = {
      type: "Person",
      name: "Ann",
      aliases: [`Annie ${secret}`],
      properties: { ssn: secret, team: "red", city: "Paris", desk: "4B" },
    };
    const alias = { ...smith, properties: { pin: `pin ${secret}` } };
    const note = { note: secret, since: "2019" };
    const crm = {
      entities: [ann, bob, alias, PEOPLE[1]!],
      relations: [
        { ...knows, properties: note },
        { ...WORKS, properties: { note: secret } },
      ],
    };
    await g.insert.facts(crm, { source_id: "crm" });
    await g.entities.merge("person:ann", "person:a-smith");
    await g.entities.update("person:ann", { properties: { desk: "5C" } });

    await g.sources.erase("crm");
    const kept = (await g.entities.get("person:ann"))!;
    expect([kept.aliases, kept.properties]).toEqual([["A. Smith"], { team: "blue", city: "Paris", desk: "5C" }]);
    const versions = await g.relations.versions(relationId(knows.from_entity, knows.type, knows.to_entity));
    expect(new Set(versions.map((v) => v.properties.note))).toEqual(new Set([undefined]));
    expect(versions.every((v) => v.properties.since === "2019")).toBe(true);
    expect((await g.search(secret)).hits).toEqual([]);
    expect((await g.retrieve(`Ann ${secret}`)).context).not.toContain(secret);
    expect(JSON.stringify(await g.diff("2000-01-01"))).not.toContain(secret);
  });

  it.each(WITHDRAWALS)("takes back the values only a source withdrawn by %s stated, over %s", async (how, before) => {
    const g = open();
    const was = before === "nothing" ? [undefined, undefined] : ["Bob", "dev"];
    const wiki = before === "source" ? billing("Bob", "dev") : billing();
    await g.insert.text("Ann works on Billing.", { source_id: "wiki", facts: wiki });
    if (before === "hand") {
      await g.entities.update("service:billing", { properties: { owner: "Bob" } });
      await g.relations.update(owns, { set_properties: { role: "dev" } });
    }
    const note = { source_id: "note", facts: billing("Ann", "lead") };
    await g.insert.text("Ann leads Billing and owns it.", note);
    const stated = new Date();
    await new Promise((done) => setTimeout(done, 5));
    const result = await withdraw(g, how!);
    expect(await heldValues(g)).toEqual(was);
    expect(await heldValues(g, { as_of: stated })).toEqual(["Ann", "lead"]);
    const versions = await g.relations.versions(owns);
    expect(versions.filter((v) => v.is_current)).toHaveLength(1);
    if ("entities" in result) {
      expect(await heldValues(g, { as_of: result.created_at })).toEqual(was);
      expect([result.entities[0]!.properties.owner, result.relations[0]!.properties.role]).toEqual(was);
    }
  });

  it("leaves values others state or wrote since a withdrawn source", async () => {
    const g = open();
    await g.entities.create("Billing", "Service", { properties: { owner: "Ann" } });
    await g.insert.text("Ann leads Billing.", { source_id: "note", facts: billing("Ann", "lead") });
    await g.insert.text("Ann is the lead.", { source_id: "wiki", facts: billing(null, "lead") });
    await withdraw(g, "retire");
    expect(await heldValues(g)).toEqual(["Ann", "lead"]);
    const next = { source_id: "note", replace_source: true, facts: billing("Cy", "boss") };
    await g.insert.text("Cy owns Billing.", next);
    await g.entities.update("service:billing", { properties: { owner: "Dee" } });
    await g.relations.update(owns, { set_properties: { role: "chief" } });
    await withdraw(g, "sync");
    expect(await heldValues(g)).toEqual(["Dee", "chief"]);
    await g.insert.text("Eve runs Billing.", { source_id: "note", facts: billing("Eve", "head") });
    await withdraw(g, "retire");
    expect(await heldValues(g)).toEqual(["Dee", "chief"]);
  });

  it("does not bring back what an earlier withdrawn source stated", async () => {
    const g = open();
    await g.insert.text("Ann works on Billing.", { source_id: "wiki", facts: billing() });
    await g.insert.text("Bob owns Billing.", { source_id: "old", facts: billing("Bob", "dev") });
    await g.insert.text("Cy owns Billing.", { source_id: "note", facts: billing("Cy", "ops") });
    const next = { source_id: "note", replace_source: true, facts: billing("Ann", "lead") };
    await g.insert.text("Ann owns it.", next);
    await g.sources.retire("old");
    expect(await heldValues(g)).toEqual(["Ann", "lead"]);
    await withdraw(g, "retire");
    expect(await heldValues(g)).toEqual([undefined, undefined]);
  });

  it.each(["wiki", "note", "hand"])(
    "leaves the past and the scheduled start of a relation, first %s",
    async (first) => {
      const g = open();
      for (const [i, source_id] of (first === "hand" ? ["wiki", "note"] : ["wiki", first, "note"]).entries()) {
        const year = i === 2 ? 2099 : 2021;
        const { entities, relations } = billing(null, source_id === "note" ? "lead" : null);
        const facts = { entities, relations: [{ ...relations![0]!, event_time: `${year}-01-01` }] };
        await g.insert.text(`${source_id} on Billing in ${year}.`, { source_id, facts });
      }
      if (first === "hand") await g.relations.update(owns, { remove_properties: ["role"], event_time: "2099-01-01" });
      await g.sources.retire("note", { at: "2025-01-01" });
      const reads = ["2024-01-01", "2025-02-01", null, "2099-02-01"].map((as_of) => g.relations.get(owns, { as_of }));
      const found = await Promise.all(reads);
      const held = first === "wiki" ? undefined : "lead";
      expect(found.map((r) => r!.properties.role)).toEqual([held, undefined, undefined, undefined]);
      const now = held ? 2025 : 2021;
      expect(found.slice(1).map((r) => r!.event_time!.getUTCFullYear())).toEqual([now, now, 2099]);
    },
  );

  it("takes a value that filled a placeholder back with its source", async () => {
    const g = open();
    const facts = { entities: [{ type: "Person", name: "Ann" }], relations: [OWNS] };
    await g.insert.facts(facts, { placeholders: true });
    await g.insert.text("Ann owns Billing.", { source_id: "note", facts: billing("Ann") });
    await withdraw(g, "retire");
    expect((await g.entities.get("service:billing"))!.properties).toEqual({});
  });

  it("keeps the values a withdrawn source gave a certified relation", async () => {
    const g = open();
    await g.insert.text("Ann works on Billing.", { source_id: "wiki", facts: billing() });
    await g.insert.text("Ann leads Billing.", { source_id: "note", facts: billing(null, "lead") });
    await g.relations.certify(owns, { by: "ops" });
    const message = `relation ${owns} is certified, so it keeps property values source note no longer states`;
    const { warnings } = await withdraw(g, "retire");
    expect(warnings.map((w) => [w.code, w.message])).toEqual([["certified_kept", message]]);
    const kept = (await g.relations.get(owns))!;
    expect([kept.properties, kept.certified_by]).toEqual([{ role: "lead" }, "ops"]);
  });

  it("keeps the values of the entities a dropped item names in an incomplete version", async () => {
    const name = "University of Texas MD Anderson Cancer Center";
    const service = { type: "Service", name: "Billing" };
    let reply: Record<string, unknown[]> = {
      entities: [service, { type: "Organization", name }],
      relations: [{ from_entity: "Billing", type: "USES", to_entity: name }],
    };
    const llm: LLMClient = {
      generate: async ({ output }) => {
        const [field] = Object.keys((output as unknown as { shape: object }).shape);
        return { [field!]: reply[field!] ?? [] } as never;
      },
    };
    const g = open({ llm });
    await g.insert.text("Ann leads Billing and owns it.", { source_id: "note", facts: billing("Ann", "lead") });
    await g.insert.sync({ note: `Billing uses ${name}.` });
    expect(await heldValues(g)).toEqual(["Ann", "lead"]);
    reply = { entities: [service] };
    await g.insert.sync({ note: "Billing." });
    expect((await g.entities.get("service:billing"))!.properties).toEqual({});
  });

  it.each(["retire", "replace", "sync"])("takes back the aliases only a withdrawn source added: %s", async (mode) => {
    const g = open();
    const ann = PEOPLE[0]!;
    await g.entities.create("Ann", "Person", { aliases: ["Annie"] });
    const named = { entities: [{ ...ann, aliases: ["Bob Stone", "Annie", "Nan"] }] };
    await g.insert.text("Ann, also Bob Stone, Annie or Nan.", { source_id: "crm", facts: named });
    await g.insert.facts({ entities: [{ ...ann, aliases: ["nan"] }] }, { source_id: "wiki" });

    if (mode === "retire") await g.sources.retire("crm");
    else if (mode === "sync") await g.insert.sync({ crm: "" });
    else {
      const facts = { entities: [ann] };
      const [entity] = (await g.insert.text("Ann.", { source_id: "crm", facts, replace_source: true })).entities;
      expect([entity!.aliases, entity!.outcome]).toEqual([["Annie", "Nan"], "updated"]);
    }
    expect((await g.entities.get("person:ann"))!.aliases).toEqual(["Annie", "Nan"]);
    await g.insert.facts({
      entities: [{ type: "Person", name: "Bob Stone" }, PEOPLE[1]!],
      relations: [{ ...WORKS, from_entity: "person:bob-stone" }],
    });
    expect((await g.relations.list()).items.map((r) => r.from_entity)).toEqual(["person:bob-stone"]);

    await g.sources.retire("wiki");
    expect((await g.entities.get("person:ann"))!.aliases).toEqual(["Annie"]);
  });

  it.each([
    ["update", false],
    ["update", true],
    ["insert", false],
    ["insert", true],
  ])("keeps an alias written by hand with %s, its source retired first: %s", async (by, retired) => {
    const g = open();
    const named = { entities: [{ ...PEOPLE[0]!, aliases: ["Annie"] }] };
    await g.insert.facts(named, { source_id: "crm" });
    if (retired) {
      await g.sources.retire("crm");
      expect((await g.entities.get("person:ann"))!.aliases).toEqual([]);
    }
    if (by === "update") await g.entities.update("person:ann", { aliases: ["annie"] });
    else await g.insert.facts(named);
    await g.insert.facts(named, { source_id: "wiki" });
    for (const source of ["crm", "wiki"]) await g.sources.retire(source);
    expect((await g.entities.get("person:ann"))!.aliases.map((a) => a.toLowerCase())).toEqual(["annie"]);
  });

  it("keeps an alias a merged entity had by hand after the merge is undone", async () => {
    const g = open();
    await g.insert.facts({ entities: [{ ...PEOPLE[0]!, aliases: ["Annie"] }] }, { source_id: "crm" });
    await g.entities.create("Bob", "Person", { aliases: ["Annie"] });
    const { merges } = await g.entities.merge("person:ann", "person:bob");
    await g.sources.retire("crm");
    expect((await g.entities.get("person:ann"))!.aliases).toEqual(["Annie", "Bob"]);
    await g.entities.unmerge(merges[0]!.id);
    expect((await g.entities.get("person:bob"))!.aliases).toEqual(["Annie"]);
  });

  it("does not bring back the alias of a replaced text that is replayed", async () => {
    const g = open();
    await g.entities.create("Ann", "Person");
    const ann = { ...PEOPLE[0]!, aliases: ["Annie"] };
    const put = (year: number, person: { type: string; name: string }) =>
      g.insert.text(`About ${person.name}.`, {
        source_id: "crm",
        event_time: `${year}-01-01`,
        replace_source: true,
        facts: { entities: [person] },
      });
    await put(2020, ann);
    await put(2021, { type: "Person", name: "Bob" });
    expect((await put(2020, ann)).entities[0]!.aliases).toEqual([]);
    expect((await g.entities.get("person:ann"))!.aliases).toEqual([]);
  });

  it("keeps the aliases a merged entity brought when its source is retired", async () => {
    const g = open();
    const lee = { type: "Person", name: "A Lee", aliases: ["Annie", "Al"] };
    await g.insert.facts({ entities: [lee] }, { source_id: "crm" });
    await g.entities.create("Ann", "Person", { aliases: ["Annie"] });
    await g.entities.merge("person:ann", "person:a-lee");
    await g.sources.retire("crm");
    expect((await g.entities.get("person:ann"))!.aliases).toEqual(["Annie", "Al", "A Lee"]);
  });

  it.each([false, true])("keeps an alias that names a merged entity, merged again: %s", async (again) => {
    const g = open();
    await g.entities.create("Ann", "Person");
    await g.entities.create("Bob Stone", "Person", { aliases: ["Bobby"] });
    const bob = { type: "Person", name: "Bob Stone" };
    const named = { entities: [{ ...PEOPLE[0]!, aliases: ["Bob Stone", "Bobby", "Nan"] }, bob] };
    await g.insert.text("Ann, also Bob Stone.", { source_id: "crm", facts: named });
    await g.entities.merge("person:ann", "person:bob-stone");
    if (again) {
      await g.entities.create("Carol", "Person");
      await g.entities.merge("person:carol", "person:ann");
    }
    await g.sources.retire("crm");
    const kept = again ? "person:carol" : "person:ann";
    const names = again ? ["Ann", "Bob Stone", "Bobby", "Nan"] : ["Bob Stone", "Bobby"];
    expect([...(await g.entities.get(kept))!.aliases].sort()).toEqual(names);
    expect((await g.insert.facts({ entities: [bob] })).entities[0]!.id).toBe(kept);
  });

  it.runIf(!spec.transactional)(
    "marks the aliases of an insert cut off before its evidence when it is retried",
    async () => {
      const g = open();
      await g.entities.create("Ann", "Person");
      const named = { entities: [{ ...PEOPLE[0]!, aliases: ["Annie"] }] };
      const real = g.store.upsertNodes.bind(g.store);
      const spy = vi.spyOn(g.store, "upsertNodes").mockImplementation(async (ns, label, ...rest) => {
        if (label === "Evidence") throw new Error("cut off");
        return real(ns, label, ...rest);
      });
      await expect(g.insert.facts(named, { source_id: "crm" })).rejects.toThrow("cut off");
      spy.mockRestore();
      await g.insert.facts(named, { source_id: "crm" });
      expect((await g.entities.get("person:ann"))!.aliases).toEqual(["Annie"]);
      await g.sources.retire("crm");
      expect((await g.entities.get("person:ann"))!.aliases).toEqual([]);
    },
  );

  it.runIf(!spec.transactional)(
    "drops a withdrawn alias when an unmerge cut off before its end is retried",
    async () => {
      const g = open({ resolver: "exact" });
      await g.entities.create("Ann", "Person");
      await g.insert.facts({ entities: [{ type: "Person", name: "Bob", aliases: ["Al"] }] }, { source_id: "crm" });
      const { merges } = await g.entities.merge("person:ann", "person:bob");
      await g.sources.retire("crm");
      const real = g.store.upsertNodes.bind(g.store);
      const spy = vi.spyOn(g.store, "upsertNodes").mockImplementation(async (ns, label, ...rest) => {
        if (label === "EntityMerge") throw new Error("cut off");
        return real(ns, label, ...rest);
      });
      await expect(g.entities.unmerge(merges[0]!.id)).rejects.toThrow("cut off");
      spy.mockRestore();
      await g.entities.unmerge(merges[0]!.id);
      for (const name of ["ann", "bob"]) expect((await g.entities.get(`person:${name}`))!.aliases).toEqual([]);
    },
  );

  it.each([
    ["retire", false],
    ["retire", true],
    ["unmerge", false],
    ["unmerge", true],
  ])(
    "gives back on unmerge only the aliases a current source states, %s first, resolved %s",
    async (first, resolved) => {
      const g = open({ resolver: resolved ? "default" : "exact" });
      await g.entities.create("Robert", "Person", { aliases: ["Al", "Bob"] });
      const bob = (aliases: string[]) => ({ entities: [{ type: "Person", name: "Bob", aliases }] });
      await g.insert.facts(bob(["Lee"]), { source_id: "wiki" });
      const found = await g.insert.facts(bob(["Al", "Lee"]), { source_id: "crm" });
      const { merges } = resolved ? found : await g.entities.merge("person:robert", "person:bob");
      if (first === "retire") await g.sources.retire("crm");
      await g.entities.unmerge(merges[0]!.id);
      if (first === "unmerge") await g.sources.retire("crm");
      expect((await g.entities.get("person:bob"))!.aliases).toEqual(["Lee"]);
      expect((await g.entities.get("person:robert"))!.aliases).toEqual(["Al", "Bob"]);
      await g.sources.retire("wiki");
      expect((await g.entities.get("person:bob"))!.aliases).toEqual([]);
    },
  );

  it("leaves no trace of the aliases an erased source gave", async () => {
    const g = open();
    await g.entities.create("Ann", "Person");
    for (const [source_id, aliases] of [
      ["crm", ["Zelda", "Nan"]],
      ["wiki", ["Nan"]],
    ] as const)
      await g.insert.facts({ entities: [{ ...PEOPLE[0]!, aliases: [...aliases] }] }, { source_id });
    await g.sources.erase("crm");
    const node = await g.store.getNode(g.namespace, "Entity", "person:ann");
    expect(node!.aliases).toEqual(["Nan"]);
    expect(JSON.stringify(node).toLowerCase()).not.toContain("zelda");
    await g.sources.retire("wiki");
    expect((await g.entities.get("person:ann"))!.aliases).toEqual([]);
  });

  it("keeps an entity entities.create made and drops the merges that moved the source", async () => {
    const g = open();
    await g.entities.create("Ann", "Person");
    await g.entities.create("Bob", "Person");
    await g.insert.facts({ entities: PEOPLE.slice(0, 2), relations: [WORKS] }, { source_id: "crm" });
    await g.insert.facts({ entities: [{ type: "Person", name: "Robert" }] }, { source_id: "crm" });
    const merge = (await g.entities.merge("person:bob", "person:robert")).merges[0]!.id;

    const done = await g.sources.erase("crm");
    expect(done.erased).toEqual([relationId(WORKS.from_entity, WORKS.type, WORKS.to_entity), "company:acme"].sort());
    const kept = await Promise.all(["person:ann", "person:bob"].map((eid) => g.entities.get(eid)));
    expect(kept.map((e) => e!.source_count)).toEqual([0, 0]);
    expect(await g.entities.get("company:acme")).toBeNull();
    expect((await g.entities.merges("person:bob")).items).toEqual([]);
    await expect(g.entities.unmerge(merge)).rejects.toThrow("does not exist");
    expect(await g.entities.get("person:robert")).toBeNull();
  });

  it.each(REMOVALS)("respects a withdrawn fact when removing its rival with %s after %s", async (remove, how) => {
    await checkWithdrawnJob(remove, how, "withdrawn");
  });

  it.each(["chain", "last", "to", "two"])("keeps withdrawal dates when deleting a rival: %s", async (scenario) => {
    await checkWithdrawnJob("delete", "retire", scenario);
  });

  it("distinguishes withdrawal from other support and displacement when deleting a rival", async () => {
    for (const scenario of ["shared", "manual", "bare", "earlier", "later"]) {
      await checkWithdrawnJob("delete", "retire", scenario);
    }
    for (const remove of ["delete", "erase"]) {
      await checkWithdrawnJob(remove, "retire", "ended").finally(() => vi.useRealTimers());
    }
  });

  const retiredJobs = [1, 2].flatMap((limit) =>
    ["2025-06-01", "2022-01-01", "2017-01-01"].flatMap((date) =>
      ["delete", "erase"].map((remove) => [limit, date, remove] as const),
    ),
  );
  it.each(retiredJobs)("keeps prior ends when deleting a rival: %i %s %s", async (limit, date, remove) => {
    const cap = { types: ["Person"], max_count: limit };
    const schema = { ...SINGLE_EMPLOYER, relations: [{ type: "WORKS_AT", from: cap }] };
    const people = [...PEOPLE, { type: "Company", name: "Initech" }, { type: "Company", name: "Umbrella" }];
    const jobs = [{ ...WORKS, to_entity: "company:globex", event_time: "2015-01-01" }];
    if (limit === 2) jobs.push({ ...WORKS, to_entity: "company:umbrella", event_time: "2016-01-01" });
    jobs.push({ ...WORKS, to_entity: "company:initech", event_time: "2019-01-01" });
    const build = async () => {
      const g = open({ schema, contradiction: "supersede" });
      await g.insert.facts({ entities: people });
      await g.insert.facts({ relations: jobs }, { source_id: "crm" });
      await g.sources.retire("crm", { at: "2024-01-01" });
      return g;
    };
    const jobsAt = async (g: SelfGraph, as_of?: string) =>
      (await g.relations.list(as_of ? { as_of } : {})).items.map((r) => r.to_entity).sort();
    const expected = await build();
    const g = await build();
    await g.insert.facts({ relations: [WORKS] }, { source_id: "hr", event_time: date });
    const rid = relationId(WORKS.from_entity, WORKS.type, WORKS.to_entity);
    const done = remove === "erase" ? await g.sources.erase("hr") : await g.relations.delete(rid);
    expect(done.restored_relations).toBe(0);
    const active = jobs
      .slice(1)
      .map((j) => j.to_entity)
      .sort();
    for (const year of [2020, 2023]) expect(await jobsAt(expected, `${year}-01-01`)).toEqual(active);
    for (const at of ["2017-01-01", "2019-01-01", "2020-01-01", "2023-01-01", "2024-01-01", undefined]) {
      expect(await jobsAt(g, at), at).toEqual(await jobsAt(expected, at));
    }
    for (const rel of (await expected.relations.list({ include_invalidated: true })).items) {
      const actual = (await g.relations.versions(rel.id))[0]!;
      if (rel.to_entity === "company:globex") {
        expect(rel.invalidated_at).toEqual(new Date("2019-01-01"));
        expect(rel.invalidated_by).toBe(relationId("person:ann", "WORKS_AT", "company:initech"));
      }
      expect([actual.invalidated_by, actual.invalidated_at]).toEqual([rel.invalidated_by, rel.invalidated_at]);
    }
  });

  const displacers = ["delete", "erase"].flatMap((remove) =>
    ["2012-01-01", "2018-01-01"].flatMap((date) => [true, false].map((first) => [remove, date, first] as const)),
  );
  it.each(displacers)("restores a fact after deleting a rival: %s %s %s", async (remove, date, first) => {
    const people = [...PEOPLE, { type: "Company", name: "Initech" }, { type: "Company", name: "Umbrella" }];
    const old = { ...WORKS, to_entity: "company:globex" };
    const early = { ...WORKS, to_entity: "company:initech", event_time: "2016-01-01" };
    const late = { ...WORKS, to_entity: "company:umbrella", event_time: "2019-01-01" };
    const id = (job: typeof WORKS) => relationId(job.from_entity, job.type, job.to_entity);
    const build = async (withRival: boolean, order: string[]) => {
      const g = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
      await g.insert.facts({ entities: people });
      const statements = [{ source_id: "old", job: old, event_time: "2010-01-01" }];
      if (withRival) statements.splice(first ? 0 : 1, 0, { source_id: "hr", job: WORKS, event_time: date });
      for (const { source_id, job, event_time } of statements) {
        await g.insert.facts({ relations: [job] }, { source_id, event_time });
      }
      if (order.length === 1) {
        await g.insert.facts({ relations: [early, late] }, { source_id: "crm" });
      } else {
        await g.insert.facts({ relations: [early] }, { source_id: "crm" });
        await g.insert.facts({ relations: [late] }, { source_id: "other" });
        await g.sources.retire(order[0]!, { at: "2023-01-01" });
      }
      await g.sources.retire(order.at(-1)!, { at: "2024-01-01" });
      return g;
    };
    const current = async (g: SelfGraph) => (await g.relations.list()).items.map((r) => [r.id, r.source_count]);
    for (const order of [["crm"], ["crm", "other"], ["other", "crm"]]) {
      const expected = await build(false, order);
      const g = await build(true, order);
      const done = remove === "erase" ? await g.sources.erase("hr") : await g.relations.delete(id(WORKS));
      expect(await current(expected)).toEqual([[id(old), 1]]);
      expect(await current(g), order.join(",")).toEqual(await current(expected));
      expect(done.restored_relations).toBe(1);
      if (order.length === 1) {
        const b = await g.relations.get(id(old));
        const a = (await g.relations.versions(id(early)))[0]!;
        const c = (await g.relations.versions(id(late)))[0]!;
        expect(b!.event_time).toEqual(new Date("2024-01-01"));
        expect(c.invalidated_at).toEqual(b!.event_time);
        expect(c.invalidated_by).toBe((await g.sources.get("crm"))!.versions[0]!.id);
        expect([a.invalidated_by, a.invalidated_at]).toEqual([c.id, new Date("2019-01-01")]);
      }
    }
  });

  const both = (orders: string[]) => orders.flatMap((o) => ["delete", "erase"].map((remove) => [remove, o] as const));
  const rooms = both(["hooli umbrella", "umbrella hooli"]);
  it.each(rooms)("restores every fact with room when deleting a rival: %s %s", async (remove, order) => {
    const withdrawn = order.split(" ");
    const cap = { types: ["Person"], max_count: 2 };
    const schema = { ...SINGLE_EMPLOYER, relations: [{ type: "WORKS_AT", from: cap }] };
    const jobs = { Globex: 2016, Initech: 2011, Acme: 2021, Umbrella: 2020, Hooli: 2015 };
    const build = async (withRival: boolean) => {
      const g = open({ schema, contradiction: "supersede" });
      for (const [name, year] of Object.entries(jobs)) {
        if (name === "Acme" && !withRival) continue;
        const source_id = name.toLowerCase();
        const relations = [{ ...WORKS, to_entity: `company:${source_id}` }];
        const facts = { entities: [PEOPLE[0]!, { type: "Company", name }], relations };
        await g.insert.facts(facts, { source_id, event_time: `${year}-01-01` });
      }
      for (const [i, name] of withdrawn.entries()) await g.sources.retire(name, { at: `${2023 + i}-01-01` });
      return g;
    };
    const current = async (g: SelfGraph) =>
      (await g.relations.list()).items.map((r) => `${r.to_entity} ${r.source_count}`).sort();
    const expected = await build(false);
    const g = await build(true);
    const before = await current(g);
    const rid = (to: string) => relationId(WORKS.from_entity, WORKS.type, to);
    const done = remove === "erase" ? await g.sources.erase("acme") : await g.relations.delete(rid(WORKS.to_entity));
    const after = await current(g);
    expect(await current(expected)).toEqual(["company:globex 1", "company:initech 1"]);
    expect(after).toEqual(await current(expected));
    expect(done.restored_relations).toBe(after.filter((r) => !before.includes(r)).length);
    if (withdrawn.at(-1) === "umbrella") {
      expect((await g.relations.get(rid("company:initech")))!.event_time).toEqual(new Date("2024-01-01"));
    }
  });

  it.each(both(["one two", "two one"]))(
    "ends a fact with its last backfilled version: %s %s",
    async (remove, order) => {
      const [first, second] = order.split(" ") as [string, string];
      const g = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
      await g.insert.facts({ entities: PEOPLE });
      const globex = { ...WORKS, to_entity: "company:globex", event_time: "2020-01-01" };
      const facts = { relations: [globex] };
      await g.insert.text(first, { source_id: "crm", facts, event_time: "2020-01-01" });
      await g.insert.facts({ relations: [WORKS] }, { source_id: "hr", event_time: "2021-01-01" });
      const gone = { source_id: "crm", replace_source: true };
      const left = { entities: PEOPLE.slice(0, 1) };
      const last = await g.insert.text("Ann left", { ...gone, facts: left, event_time: "2024-01-01" });
      await g.insert.text(second, { ...gone, facts, event_time: "2022-01-01" });
      const acme = relationId(WORKS.from_entity, WORKS.type, WORKS.to_entity);
      await (remove === "erase" ? g.sources.erase("hr") : g.relations.delete(acme));
      const id = relationId(globex.from_entity, globex.type, globex.to_entity);
      const ended = (await g.relations.versions(id))[0]!;
      expect([ended.invalidated_by, ended.invalidated_at]).toEqual([last.source_version, new Date("2024-01-01")]);
    },
  );

  it("handles missing replacement history when deleting a rival", async () => {
    await checkWithdrawnJob("delete", "retire", "legacy");
  });

  async function checkWithdrawnJob(remove: string, how: string, scenario: string) {
    const soon = new Date(Date.now() + 3_600_000);
    const cap = { types: ["Person"], max_count: scenario === "two" ? 2 : 1 };
    const schema = { ...SINGLE_EMPLOYER, relations: [{ type: "WORKS_AT", [scenario === "to" ? "to" : "from"]: cap }] };
    const people = [...PEOPLE, { type: "Company", name: "Initech" }, { type: "Company", name: "Umbrella" }];
    const job = (company: string) => {
      const target = `company:${company}`;
      return scenario === "to"
        ? { ...WORKS, from_entity: target, to_entity: "person:ann" }
        : { ...WORKS, to_entity: target };
    };
    const byHand = scenario === "manual" || scenario === "bare";
    const addGlobex = async (g: SelfGraph) => {
      const first = job("globex");
      if (byHand) {
        const evidence = scenario === "manual" ? [{ source_id: "note" }] : [];
        await g.relations.create(first.from_entity, first.type, first.to_entity, {
          event_time: "2020-01-01",
          evidence,
        });
      } else {
        const facts = { relations: [first] };
        const args = [first.from_entity, first.type, first.to_entity] as const;
        if (scenario === "ended") await g.relations.create(...args, { event_time: "2020-01-01" });
        await g.insert.text("Ann at Globex", { source_id: "crm", facts, event_time: "2020-01-01" });
        if (scenario === "ended") await g.relations.end(relationId(...args), { at: soon });
        if (scenario === "shared" || scenario === "last") {
          await g.insert.facts(facts, { source_id: "other", event_time: "2020-01-01" });
        }
      }
    };
    const build = async (withRival: boolean) => {
      const g = open({ schema, contradiction: "supersede" });
      await g.insert.facts({ entities: people });
      if (scenario === "chain" || scenario === "two") {
        await g.insert.facts({ relations: [job("initech")] }, { source_id: "old", event_time: "2018-01-01" });
      }
      await addGlobex(g);
      if (withRival) {
        await g.insert.facts({ relations: [job("acme")] }, { source_id: "hr", event_time: "2023-01-01" });
      }
      if (["earlier", "later", "two"].includes(scenario)) {
        const start = scenario === "later" ? "2026-01-01" : "2024-01-01";
        await g.insert.facts({ relations: [job("umbrella")] }, { source_id: "new", event_time: start });
      }
      if (how === "replace") {
        await g.insert.text("Ann", {
          source_id: "crm",
          facts: { entities: PEOPLE.slice(0, 1) },
          replace_source: true,
          event_time: "2025-01-01",
        });
      } else if (!byHand) {
        await g.sources.retire("crm", { at: "2025-01-01" });
      }
      if (scenario === "last") await g.sources.retire("other", { at: "2025-06-01" });
      return g;
    };

    const current = async (graph: SelfGraph, as_of?: string) =>
      (await graph.relations.list(as_of ? { as_of } : {})).items.map((r) => r.id).sort();
    const g = await build(true);
    const expected = await build(false);
    if (scenario === "ended") vi.useFakeTimers({ toFake: ["Date"], now: soon.getTime() + 3_600_000 });
    if (scenario === "legacy") {
      const version = (await g.sources.get("crm"))!.versions[0]!.id;
      const { replacements_json: _, ...props } = (await g.store.getNode(g.namespace, "SourceVersion", version))!;
      await g.store.upsertNode(g.namespace, "SourceVersion", version, { ...props, replacements_json: null });
      await g.store.upsertNode(g.namespace, "SourceVersion", version, props);
      expect(await g.store.getNode(g.namespace, "SourceVersion", version)).not.toHaveProperty("replacements_json");
    }
    const before = await current(g);
    const acme = job("acme");
    const rid = relationId(acme.from_entity, acme.type, acme.to_entity);
    const drop = async () => {
      if (remove === "erase") return g.sources.erase("hr");
      if (remove === "batch") return g.relations.deleteMany([rid]);
      if (remove === "entity") return g.entities.delete("company:acme");
      if (remove === "prune") {
        const older_than = new Date(Date.now() + 10000);
        return (await g.maintenance.prune({ older_than, relation_types: ["WORKS_AT"], dry_run: false })).deleted;
      }
      return g.relations.delete(rid);
    };
    const done = await drop();
    const wanted = await current(expected);
    expect(await current(g), scenario).toEqual(wanted);
    const back = wanted.filter((id) => !before.includes(id)).length + (scenario === "ended" ? 1 : 0);
    expect(done?.restored_relations, scenario).toBe(back);
    for (const year of [2019, 2021, 2023, 2024, 2025, 2026]) {
      const at = `${year}-07-01`;
      expect(await current(g, at), `${scenario} ${at}`).toEqual(await current(expected, at));
    }
    for (const rel of (await expected.relations.list({ include_invalidated: true })).items) {
      const actual = (await g.relations.versions(rel.id))[0]!;
      if (rel.is_current) expect(actual.source_count, scenario).toBe(rel.source_count);
      expect([actual.event_time, actual.invalidated_by, actual.invalidated_at], scenario).toEqual([
        rel.event_time,
        rel.invalidated_by,
        rel.invalidated_at,
      ]);
    }
  }

  it("brings back what an erased source superseded from its own start", async () => {
    const g = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
    const acme = relationId(WORKS.from_entity, WORKS.type, WORKS.to_entity);
    const globex = { ...WORKS, to_entity: "company:globex" };
    await g.insert.facts(
      { entities: PEOPLE.slice(0, 2), relations: [WORKS] },
      { source_id: "hr", event_time: "2020-01-01" },
    );
    await g.insert.facts(
      { entities: [PEOPLE[0]!, PEOPLE[2]!], relations: [globex] },
      { source_id: "bad", event_time: "2022-01-01" },
    );

    const done = await g.sources.erase("bad");
    const globexId = relationId(globex.from_entity, globex.type, globex.to_entity);
    expect([done.erased, done.restored_relations]).toEqual([[globexId, "company:globex"].sort(), 1]);
    const current = (await g.relations.get(acme))!;
    expect([current.is_current, current.event_time!.toISOString().slice(0, 10)]).toEqual([true, "2020-01-01"]);
    const seen = (await g.retrieve(null, { entity_ids: ["person:ann"], as_of: "2023-06-01" })).subgraph.relations;
    expect(seen.map((r) => r.id)).toEqual([acme]);
  });

  it("brings back what the judge retired for a withdrawn source", async () => {
    for (const how of ["retire", "erase", "replace", "sync"] as const) {
      for (const order of [["one", "two"] as const, ["two", "one"] as const]) {
        const g = open({ contradiction: "llm", llm: JUDGE, extraction: "regex" });
        const [globex, initech] = ["globex", "initech"].map((name) => ({ ...WORKS, to_entity: `company:${name}` }));
        const people = [...PEOPLE, { type: "Company", name: "Initech" }];
        await g.insert.facts({ entities: people, relations: [WORKS] }, { event_time: "2020-01-01" });
        for (const [source, rel, year] of [
          ["one", globex!, 2022],
          ["two", initech!, 2023],
        ] as const) {
          const facts = { entities: people, relations: [rel] };
          await g.insert.text(`note ${source}`, { source_id: source, facts, event_time: `${year}-01-01` });
        }
        const jobs = async () => (await g.relations.list()).items.map((r) => r.to_entity);
        expect(await jobs()).toEqual(["company:initech"]);

        const withdraw = async (source: string): Promise<number | null> => {
          if (how === "erase") return (await g.sources.erase(source)).restored_relations;
          if (how === "retire") await g.sources.retire(source);
          else if (how === "sync") await g.insert.sync({ [source]: "" });
          else await g.insert.text("nothing", { source_id: source, replace_source: true, facts: {} });
          return null;
        };

        await withdraw(order[0]);
        expect(await jobs()).toEqual([order[0] === "one" ? "company:initech" : "company:globex"]);
        const restored = await withdraw(order[1]);
        const items = (await g.relations.list()).items;
        const id = relationId(WORKS.from_entity, WORKS.type, WORKS.to_entity);
        expect(items.map((r) => [r.id, r.revision, r.invalidated_by])).toEqual([[id, 2, null]]);
        if (how === "erase") {
          expect([items[0]!.event_time!.getUTCFullYear(), restored]).toEqual([2020, 1]);
        } else {
          const rival = order[1] === "two" ? initech! : globex!;
          const [gone] = await g.relations.versions(relationId(rival.from_entity, rival.type, rival.to_entity));
          expect(items[0]!.event_time).toEqual(gone!.invalidated_at);
        }
      }
    }
  });

  it("brings back only what is still stated when a source is withdrawn", async () => {
    const g = open({ contradiction: "llm", llm: JUDGE, extraction: "regex" });
    const people = [...PEOPLE, { type: "Company", name: "Initech" }];
    await g.insert.facts({ entities: people, relations: [WORKS] });
    for (const [text, to_entity] of [
      ["old", "company:globex"],
      ["new", "company:initech"],
    ] as const) {
      const facts = { entities: people, relations: [{ ...WORKS, to_entity }] };
      await g.insert.text(text, { source_id: "crm", facts });
    }
    await g.sources.retire("crm");
    expect((await g.relations.list()).items.map((r) => r.to_entity)).toEqual(["company:acme"]);
  });

  it("restores a judged fact only until its scheduled successor when retiring its source", async () => {
    const schema: Schema = {
      entities: [{ name: "Person" }, { name: "Company" }],
      relations: [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 } }, { type: "LEFT" }],
    };
    const g = open({ contradiction: "llm", llm: JUDGE, extraction: "regex", schema });
    const people = [...PEOPLE, { type: "Company", name: "Initech" }];
    const first = (
      await g.insert.facts({ entities: people, relations: [WORKS] }, { source_id: "wiki", event_time: "2020-01-01" })
    ).relations[0]!;
    const invalidator = (
      await g.insert.text("Ann left Acme.", {
        source_id: "crm",
        facts: { relations: [{ ...WORKS, type: "LEFT" }] },
        event_time: "2022-01-01",
      })
    ).relations[0]!;
    expect((await g.relations.versions(first.id))[0]!.invalidated_by).toBe(invalidator.id);
    const later = await g.relations.create("person:ann", "WORKS_AT", "company:initech", { event_time: "2099-01-01" });
    const at = new Date("2024-01-01T00:00:00Z");
    const related = async (as_of: string, when: RetrieveOptions = {}) =>
      (await g.retrieve(null, { entity_ids: ["person:ann"], as_of, ...when })).subgraph.relations
        .map((r) => r.id)
        .sort();

    expect(await related("2023-01-01")).toEqual([invalidator.id]);
    expect((await g.sources.retire("crm", { at })).source_diff.retired).toEqual([invalidator.id]);
    expect(await related("2021-01-01")).toEqual([first.id]);
    expect(await related("2023-01-01")).toEqual([invalidator.id]);
    expect(await related("2024-01-01")).toEqual([first.id]);
    expect(await related("2098-12-31")).toEqual([first.id]);
    expect(await related("2099-01-01")).toEqual([later.id]);
    expect(await related("2025-01-01", { known_at: later.created_at })).toEqual([invalidator.id]);
    const [restored, original] = await g.relations.versions(first.id);
    expect([restored!.event_time, restored!.invalidated_at, restored!.invalidated_by]).toEqual([
      at,
      later.event_time,
      later.id,
    ]);
    expect([original!.event_time, original!.invalidated_at, original!.invalidated_by]).toEqual([
      first.event_time,
      invalidator.event_time,
      invalidator.id,
    ]);
  });

  it("brings back the first fact once max_count and the judge no longer retire it", async () => {
    const schema: Schema = {
      entities: [{ name: "Person" }, { name: "Company" }],
      relations: [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 } }, { type: "LEFT" }],
    };
    for (const order of [
      ["one", "two"],
      ["two", "one"],
    ]) {
      const g = open({ contradiction: "llm", llm: JUDGE, extraction: "regex", schema });
      const globex = { ...WORKS, to_entity: "company:globex" };
      await g.insert.facts({ entities: PEOPLE, relations: [WORKS] }, { event_time: "2020-01-01" });
      for (const [source, rel, year] of [
        ["one", globex, 2021],
        ["two", { ...globex, type: "LEFT" }, 2022],
      ] as const) {
        const facts = { entities: PEOPLE, relations: [rel] };
        await g.insert.text(`note ${source}`, { source_id: source, facts, event_time: `${year}-01-01` });
      }
      expect((await g.relations.list()).items.map((r) => r.type)).toEqual(["LEFT"]);
      for (const source of order) await g.sources.retire(source);
      expect((await g.relations.list()).items.map((r) => r.to_entity)).toEqual(["company:acme"]);
    }
  });

  it("keeps a preference context and previews the decisions an erase takes", async () => {
    const g = open();
    await g.insert.facts({ entities: PEOPLE, relations: [ADVISES] }, { source_id: "crm" });
    const advises = relationId(ADVISES.from_entity, ADVISES.type, ADVISES.to_entity);
    const liked = { subject_entity: "person:ann", key: "company", value_entity: "company:acme" };
    await g.insert.facts({ preferences: [{ ...liked, about_entity: "company:globex" }] }, { source_id: "wiki" });
    await g.insert.facts({ decisions: [{ title: "Pick adviser", steps: [advises] }] }, { source_id: "wiki" });

    const plan = await g.sources.erase("crm", { dry_run: true });
    expect(plan.erased).toEqual([advises, decisionId(null, "Pick adviser")].sort());
    const done = await g.sources.erase("crm");
    expect([done.erased, done.deleted_decisions, done.deleted_entities]).toEqual([plan.erased, 1, 0]);
    expect(await g.entities.get("company:globex")).not.toBeNull();
    expect((await g.preferences.list()).items.map((p) => p.about_entity)).toEqual(["company:globex"]);
  });

  it("erases a Constructor entity and refuses a null dry_run", async () => {
    const g = open();
    await g.insert.facts({ entities: [{ type: "Constructor", name: "Ann" }] }, { source_id: "crm" });
    await expect(g.sources.erase("crm", { dry_run: null as never })).rejects.toThrow("dry_run must be a boolean");
    expect((await g.sources.erase("crm", { dry_run: true })).erased).toEqual(["constructor:ann"]);
    expect((await g.sources.erase("crm")).deleted_entities).toBe(1);
  });

  it("rejects an unknown source and a future time", async () => {
    const g = open();
    await g.insert.facts({ entities: PEOPLE.slice(0, 1) }, { source_id: "crm" });
    expect(await g.sources.get("nope")).toBeNull();
    await expect(g.sources.retire("nope")).rejects.toThrow(NotFoundError);
    await expect(g.sources.retire("nope")).rejects.toThrow("Source 'nope' does not exist");
    await expect(g.sources.retire("crm", { at: new Date(Date.now() + 86_400_000) })).rejects.toThrow(
      /is in the future/,
    );
    await expect(g.sources.get(" ")).rejects.toThrow(ValidationError);
    await expect(g.sources.retire("crm", { mode: "erase" } as never)).rejects.toThrow(/unknown option/);
    expect((await g.sources.get("crm"))!.source_version).not.toBeNull();
  });

  it.runIf(!spec.transactional)("finishes a retire that failed partway when it is retried", async () => {
    const g = open();
    await g.insert.facts({ entities: PEOPLE, relations: [WORKS, ADVISES] }, { source_id: "crm" });
    await g.insert.facts({ entities: PEOPLE.slice(0, 2), relations: [WORKS] }, { source_id: "wiki" });
    const upsert = g.store.upsertNodes.bind(g.store);
    const crash = vi.spyOn(g.store, "upsertNodes").mockImplementation(async (ns, label, ...rest) => {
      if (label === "Entity") throw new Error("crash");
      return upsert(ns, label, ...rest);
    });
    await expect(g.sources.retire("crm")).rejects.toThrow("crash");
    crash.mockRestore();
    await g.sources.retire("crm");
    expect((await g.relations.get(relationId(WORKS.from_entity, WORKS.type, WORKS.to_entity)))!.source_count).toBe(1);
    expect((await g.entities.get("person:ann"))!.source_count).toBe(1);
    expect(await g.relations.get(relationId(ADVISES.from_entity, ADVISES.type, ADVISES.to_entity))).toBeNull();
    expect((await g.sources.get("crm"))!.source_version).toBeNull();
  });
  it("does not re-report a retirement on same-text replace when the displaced relation lost support", async () => {
    const g = open({
      schema: {
        entities: [{ name: "Person" }, { name: "Company" }],
        relations: [{ type: "WORKS_AT" }, { type: "ADVISES", from: { types: ["Person"], max_count: 1 } }],
      },
      contradiction: "supersede",
    });
    const oldco = { type: "Company", name: "Oldco" };
    const initech = { type: "Company", name: "Initech" };
    const oldRel = { ...ADVISES, to_entity: "company:oldco" };
    const newRel = { ...ADVISES, to_entity: "company:initech" };
    const oldId = relationId(oldRel.from_entity, oldRel.type, oldRel.to_entity);
    const newId = relationId(newRel.from_entity, newRel.type, newRel.to_entity);
    const globex = { ...WORKS, to_entity: "company:globex" };
    const text = "Ann works at Globex and advises Initech.";
    await g.insert.text("Ann advises Oldco.", {
      source_id: "doc0",
      event_time: "2010-01-01",
      facts: { entities: [PEOPLE[0]!, oldco], relations: [oldRel] },
    });
    await g.insert.text(text, {
      source_id: "doc2",
      replace_source: true,
      event_time: "2024-01-01",
      facts: { entities: [PEOPLE[0]!, PEOPLE[2]!, initech], relations: [globex, newRel] },
    });
    expect((await g.relations.versions(oldId))[0]?.invalidated_by).toBe(newId);
    await g.sources.retire("doc0");

    const record = () =>
      g.insert.text(text, {
        source_id: "doc2",
        replace_source: true,
        facts: { entities: [PEOPLE[0]!, PEOPLE[2]!], relations: [globex] },
      });

    expect((await record()).source_diff?.retired).toEqual([newId]);
    const retried = await record();
    expect(retried.source_diff?.retired).toEqual([]);
    expect(retried.warnings.map((w) => w.code)).not.toContain("fact_retired_by_source");
    expect(await g.relations.get(oldId)).toBeNull();
    expect(await g.relations.get(newId)).toBeNull();
  });

  it("finishes restoring displaced facts on retire or replace retry", async () => {
    const schema = {
      entities: [{ name: "Person" }, { name: "Company" }],
      relations: [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 } }, { type: "ADVISES" }],
    };
    const globex = { from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:globex" };
    const acmeId = relationId(WORKS.from_entity, WORKS.type, WORKS.to_entity);
    const globexId = relationId(globex.from_entity, globex.type, globex.to_entity);
    for (const mode of ["retire", "replace", "restated"] as const) {
      const g = open({ schema, contradiction: "supersede" });
      await g.insert.text("Ann works at Acme.", {
        source_id: "doc1",
        event_time: "2020-01-01",
        facts: { entities: PEOPLE.slice(0, 2), relations: [WORKS] },
      });
      if (mode === "restated") {
        const initech = { type: "Company", name: "Initech" };
        const initechRel = { from_entity: "person:ann", type: "ADVISES", to_entity: "company:initech" };
        const initechId = relationId(initechRel.from_entity, initechRel.type, initechRel.to_entity);

        const first = await g.insert.text("Ann works at Globex and advises Initech.", {
          source_id: "doc2",
          replace_source: true,
          event_time: "2024-01-01",
          facts: { entities: [PEOPLE[0]!, PEOPLE[2]!, initech], relations: [globex, initechRel] },
        });
        const second = await g.insert.text("Ann works at Globex and advises Initech.", {
          source_id: "doc2",
          replace_source: true,
          event_time: "2024-06-01",
          facts: { entities: [PEOPLE[0]!, PEOPLE[2]!], relations: [globex] },
        });
        expect(second.source_diff?.retired).toEqual([initechId]);
        const versionsAfterSecond = await g.relations.versions(initechId);
        expect(versionsAfterSecond).toHaveLength(1);
        const retiredAt = versionsAfterSecond[0]!.invalidated_at;
        expect(retiredAt).not.toBeNull();
        expect(versionsAfterSecond[0]!.invalidated_by).toBe(first.source_version);

        const third = await g.insert.text("Ann works at Globex.", {
          source_id: "doc2",
          replace_source: true,
          event_time: "2024-09-01",
          facts: { entities: [PEOPLE[0]!, PEOPLE[2]!], relations: [globex] },
        });
        expect(third.source_diff?.retired).toEqual([]);
        expect(third.warnings.filter((w) => w.code === "fact_retired_by_source")).toEqual([]);
        const versionsAfterThird = await g.relations.versions(initechId);
        expect(versionsAfterThird).toHaveLength(1);
        expect(versionsAfterThird[0]!.invalidated_at?.getTime()).toBe(retiredAt!.getTime());
        expect(versionsAfterThird[0]!.invalidated_by).toBe(first.source_version);
      } else {
        await g.insert.text("Ann works at Globex.", {
          source_id: "doc2",
          event_time: "2024-01-01",
          facts: { entities: [PEOPLE[0]!, PEOPLE[2]!], relations: [globex] },
        });
      }
      const act = () =>
        mode === "retire"
          ? g.sources.retire("doc2")
          : g.insert.text(mode === "restated" ? "Ann works at Globex." : "Ann moved on.", {
              source_id: "doc2",
              replace_source: true,
              facts: { entities: PEOPLE.slice(0, 1), relations: [] },
            });
      if (!spec.transactional) {
        const original = g.store.createEdges.bind(g.store);
        const crash = vi.spyOn(g.store, "createEdges").mockImplementation(async (ns, fromLabel, toLabel, rows) => {
          if (rows.some((row) => row[3].id === acmeId)) throw new Error("store disconnected");
          return original(ns, fromLabel, toLabel, rows);
        });
        await expect(act()).rejects.toThrow("store disconnected");
        crash.mockRestore();
      }
      const retried = await act();
      expect(retried.source_diff?.retired).toEqual([globexId]);
      if (mode === "restated") expect((await act()).source_diff?.retired).toEqual([]);
      expect((await g.relations.list()).items.map((r) => r.to_entity)).toEqual(["company:acme"]);
      expect(await g.relations.get(globexId)).toBeNull();
      expect((await g.sources.get("doc2"))!.source_version !== null).toBe(mode !== "retire");
    }
  });
  it.each(["create", "insert"])("changes only a decision that a source stated first (%s)", async (by) => {
    const g = open();
    await g.insert.facts({ entities: PEOPLE, relations: [WORKS] });
    const hand = { actor_entity: "person:ann", rationale: "Reviewed.", status: "active" as const };
    const title = "Use Postgres";
    if (by === "create") await g.decisions.create(title, hand);
    else await g.insert.facts({ decisions: [{ title, ...hand }] });
    const did = decisionId("person:ann", title);
    const before = await g.decisions.get(did);
    const note = {
      title,
      actor_entity: "person:ann",
      summary: "Dropped it.",
      rationale: "Heard.",
      status: "reversed" as const,
      steps: [relationId("person:ann", "WORKS_AT", "company:acme")],
      outcome_entity: "company:acme",
    };
    const texts = ["Ann dropped Postgres.", "Ann dropped Postgres again."];
    for (const text of texts) {
      const options = { source_id: "chat", event_time: "2024-01-01", replace_source: true };
      const result = await g.insert.text(text, { ...options, facts: { decisions: [note] } });
      expect(result.warnings.map((w) => [w.code, w.message])).toEqual([
        [
          "stored_kept",
          `decision ${did} was written by hand, so it keeps its stored steps, summary, rationale, outcome_entity, status over what source chat states`,
        ],
      ]);
      expect(await g.decisions.get(did)).toEqual(before);
    }
    const same = await g.insert.text(texts[1]!, { source_id: "wiki", facts: { decisions: [{ title, ...hand }] } });
    expect(same.warnings).toEqual([]);
    expect((await g.sources.get("chat"))!.decisions).toBe(1);
    for (const source of ["chat", "wiki"]) {
      expect((await g.sources.retire(source)).warnings).toEqual([]);
      expect(await g.decisions.get(did)).toEqual(before);
    }
    expect((await g.decisions.update(did, { status: "reversed" })).status).toBe("reversed");

    const stated = { title: "Use Kafka", status: "active" as const };
    const twice = [stated, { ...stated, summary: "For billing." }];
    const first = await g.insert.facts({ decisions: twice }, { source_id: "chat" });
    expect([first.warnings, first.decisions[0]!.summary]).toEqual([[], "For billing."]);
    for (const [source_id, status] of [
      ["chat", "completed"],
      ["wiki", "reversed"],
    ] as const) {
      const result = await g.insert.facts({ decisions: [{ ...stated, status }] }, { source_id });
      expect([result.warnings, result.decisions[0]!.status]).toEqual([[], status]);
    }
  });

  it("reads a page of sources together as it reads each source alone", async () => {
    const counts: number[] = [];
    for (const size of [4, 16]) {
      const g = open();
      for (let i = 0; i < size; i++) {
        const to_entity = i % 2 ? "company:acme" : "company:globex";
        const relations = [{ from_entity: "person:ann", type: "WORKS_AT", to_entity }];
        await g.insert.facts({ entities: PEOPLE, relations }, { source_id: `s${i}` });
      }
      const facts = { entities: PEOPLE };
      await g.insert.text("Ann works at Acme.", { source_id: "s0", facts, replace_source: true });
      await g.sources.retire("s1");
      let items: Awaited<ReturnType<typeof g.sources.list>>["items"] = [];
      const read = async () => {
        ({ items } = await g.sources.list());
      };
      counts.push((await storeCalls(g, read)).length);
      expect(items).toHaveLength(size);
      for (const source of items) expect(source).toEqual(await g.sources.get(source.source_id));
    }
    expect(counts[0]).toBe(counts[1]);
  });

  it.runIf(!spec.transactional)(
    "keeps the retirement time when preference stance restore is retried later",
    async () => {
      const g = open();
      const liked = {
        subject_entity: "person:ann",
        key: "company",
        value_entity: "company:acme",
        stance: "preference" as const,
      };
      const avoided = { ...liked, stance: "disinterest" as const };
      await g.insert.text("Ann prefers Acme.", {
        source_id: "doc1",
        event_time: "2020-01-01",
        facts: { entities: PEOPLE.slice(0, 2), preferences: [liked] },
      });
      await g.insert.text("Ann avoids Acme.", {
        source_id: "doc2",
        event_time: "2024-01-01",
        facts: { entities: PEOPLE.slice(0, 2), preferences: [avoided] },
      });
      const likedId = preferenceId("person:ann", "preference", "company", "company:acme");
      const t1 = new Date(Math.floor(Date.now() / 1000) * 1000 - 2 * 3600_000);
      const t2 = new Date(t1.getTime() + 3600_000);
      const between = new Date(t1.getTime() + 1800_000);

      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(t1);
        const original = g.store.createEdges.bind(g.store);
        const crash = vi.spyOn(g.store, "createEdges").mockImplementation(async (ns, fromLabel, toLabel, rows) => {
          if (rows.some((row) => row[3].id === likedId)) throw new Error("store disconnected");
          return original(ns, fromLabel, toLabel, rows);
        });
        await expect(g.sources.retire("doc2")).rejects.toThrow("store disconnected");
        crash.mockRestore();

        vi.setSystemTime(t2);
        await g.sources.retire("doc2");

        const restored = await g.preferences.get(likedId);
        expect(restored).not.toBeNull();
        expect(restored!.event_time?.getTime()).toBe(t1.getTime());
        expect((await g.retrieve("Ann", { as_of: between })).context).toContain("prefers Acme");
      } finally {
        vi.useRealTimers();
      }
    },
  );
}

await forEachStore("sources", suite);
