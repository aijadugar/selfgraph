import { expect, it } from "vitest";

import { entityId, type LLMClient, type Schema, type SelfGraph } from "../src/index.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

const CHAIN = ["Micrsft", "Microsft", "Mikrosft"];

/**
 * List every ordering of a few names.
 *
 * @param names (string[]): the names.
 * @return (string[][]): the permutations.
 */
function permutations(names: string[]): string[][] {
  if (names.length <= 1) return [names];
  return names.flatMap((name, i) =>
    permutations([...names.slice(0, i), ...names.slice(i + 1)]).map((rest) => [name, ...rest]),
  );
}

/**
 * Group the chain names by the entity whose name or aliases hold them.
 *
 * @param g (SelfGraph): the graph.
 * @return (Promise<string[][]>): the sorted groups of chain names.
 */
async function clusters(g: SelfGraph): Promise<string[][]> {
  const groups = (await g.entities.list({ limit: 100 })).items.map((e) =>
    [...new Set([e.name, ...e.aliases])].filter((n) => CHAIN.includes(n)).sort(),
  );
  return groups.filter((group) => group.length).sort();
}

let dottedRuns = 0;

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "order");

  it("931: fuzzy clusters do not depend on insert order", async () => {
    const seen = new Set<string>();
    for (const order of permutations(CHAIN)) {
      const g = open({ resolver: "fuzzy" });
      for (const name of order) await g.insert.facts({ entities: [{ type: "Company", name }] });
      seen.add(JSON.stringify(await clusters(g)));
      const batched = open({ resolver: "fuzzy" });
      await batched.insert.facts({ entities: order.map((name) => ({ type: "Company", name })) });
      seen.add(JSON.stringify(await clusters(batched)));
    }
    expect([...seen]).toEqual([JSON.stringify([[...CHAIN].sort()])]);
  });

  it("931: a bridging merge is recorded and reversible", async () => {
    const schema: Schema = {
      entities: [{ name: "Company", properties: [{ name: "hq", type: "string", required: true }] }],
    };
    const extracted = {
      entities: [{ type: "Company", name: "Microsft", aliases: null }],
      relations: [],
      preferences: [],
      decisions: [],
    };
    const llm: LLMClient = { generate: async ({ output }) => output.parse(extracted) };
    const g = open({ resolver: "fuzzy", schema, schema_mode: "strict", llm });
    const seed = ["Micrsft", "Mikrosft"].map((name) => ({ type: "Company", name }));
    await g.insert.facts({ entities: seed }, { schema_mode: "off" });
    const dropped = await g.insert.text("Microsft is a company.", { source_id: "t" });
    expect([dropped.warnings.map((w) => w.code), dropped.entities, await clusters(g)]).toEqual([
      ["dropped_off_schema"],
      [],
      [["Micrsft"], ["Mikrosft"]],
    ]);
    const result = await g.insert.facts({ entities: [{ type: "Company", name: "Microsft" }] }, { schema_mode: "off" });
    expect(result.entities.map((e) => e.id)).toEqual(["company:micrsft"]);
    const bridge = result.merges.at(-1)!;
    expect([bridge.survivor_id, bridge.absorbed_id, bridge.reason]).toEqual([
      "company:micrsft",
      "company:mikrosft",
      "similarity",
    ]);
    await g.entities.unmerge(bridge.id);
    expect(await clusters(g)).toEqual([["Microsft", "Micrsft"], ["Mikrosft"]]);
  });

  it("931: bridges merge each pair as it joins", async () => {
    const g = open({ resolver: "fuzzy" });
    const seed = [
      { type: "Company", name: "Microsft", external_ids: { duns: "1" } },
      { type: "Company", name: "Micrsft" },
      { type: "Company", name: "Mikrosft", external_ids: { duns: "2" } },
    ];
    await g.insert.facts({ entities: seed }, { resolver: "exact" });
    const entities = [
      { type: "Company", name: "Zeta One", aliases: ["Micrsft"] },
      { type: "Company", name: "Quux Two", aliases: ["Mikrosft"] },
    ];
    const result = await g.insert.facts({ entities }, { source_id: "s1" });
    const bridge = result.merges.at(-1)!;
    expect(result.merges.map((m) => [m.absorbed_id, m.survivor_id])).toEqual([
      ["company:zeta-one", "company:microsft"],
      ["company:quux-two", "company:mikrosft"],
      ["company:micrsft", "company:microsft"],
    ]);
    expect([bridge.reason, bridge.confidence, bridge.source_id]).toEqual(["alias", 0.95, "s1"]);
    expect([...new Set(result.warnings.map((w) => w.source_id))]).toEqual(["s1"]);
    expect(await clusters(g)).toEqual([["Microsft", "Micrsft"], ["Mikrosft"]]);
  });

  it("reports opposite stances a bridging merge left current", async () => {
    const left: Record<string, unknown> = {};
    for (const contradiction of ["off", "warn", "supersede"] as const) {
      const g = open({ resolver: "fuzzy", contradiction });
      const companies = ["Micrsft", "Mikrosft"].map((name) => ({ type: "Company", name }));
      await g.insert.facts({ entities: [...companies, { type: "Database", name: "HydraDB" }] });
      await g.preferences.create("company:micrsft", "database", "database:hydradb");
      await g.preferences.create("company:mikrosft", "database", "database:hydradb", { stance: "disinterest" });
      const joiner = { type: "Company", name: "Microsft" };
      const result = await g.insert.facts({ entities: [joiner] }, { source_id: "s1" });
      expect((await g.preferences.list("company:micrsft")).items).toHaveLength(2);
      left[contradiction] = result.warnings.filter((w) => w.code === "contradiction").map((w) => w.source_id);
    }
    expect(left).toEqual({ off: [], warn: ["s1"], supersede: ["s1"] });
  });

  it("warns after chained bridging merges only about preferences that are left", async () => {
    const g = open({ resolver: "fuzzy" });
    const companies = ["Alpha", "Bravo", "Charlie"].map((name) => ({ type: "Company", name }));
    await g.insert.facts({ entities: [...companies, { type: "Database", name: "HydraDB" }] }, { resolver: "exact" });
    await g.preferences.create("company:bravo", "database", "database:hydradb");
    await g.preferences.create("company:charlie", "database", "database:hydradb", { stance: "disinterest" });
    const entities = [
      { type: "Company", name: "Yankee", aliases: ["Bravo", "Charlie"] },
      { type: "Company", name: "Zulu", aliases: ["Alpha", "Bravo"] },
    ];
    const result = await g.insert.facts({ entities });
    expect(result.merges.slice(2).map((m) => m.absorbed_id)).toEqual(["company:charlie", "company:bravo"]);
    const [first, second] = result.preferences.map((p) => p.id);
    const left = (await g.preferences.list("company:alpha")).items.map((p) => p.id);
    expect(left.sort()).toEqual([first, second].sort());
    expect(result.warnings.filter((w) => w.code === "contradiction").map((w) => w.message)).toEqual([
      `preference ${second} contradicts current preference ${first}, its opposite stance on the same value`,
    ]);
  });

  it("931: dotted corporate suffixes fold like undotted ones", () => {
    for (const [dotted, plain] of [
      ["Repsol S.A.", "Repsol SA"],
      ["SIEMENS A.G.", "Siemens AG"],
      ["Philips N.V.", "Philips NV"],
      ["Acme L.L.C.", "Acme LLC"],
      ["Acme L.L.C", "Acme LLC"],
      ["Repsol, S.A.", "Repsol SA"],
    ]) {
      expect(entityId("Company", dotted!)).toBe(entityId("Company", plain!));
    }
    expect(entityId("Company", "U.S. Steel")).toBe("company:u-s-steel");
    for (const [name, eid] of [
      ["A.G. Edwards", "company:a-g-edwards"],
      ["S.A. Brain & Co", "company:s-a-brain"],
      ["Banco S.A. de C.V.", "company:banco-s-a-de-c-v"],
    ]) {
      expect(entityId("Company", name!)).toBe(eid);
    }
    expect(entityId("Person", "Repsol S.A.")).toBe("person:repsol-s-a");
  });

  it("folds more legal forms and inner apostrophes into one id", () => {
    for (const name of [
      "Acme SAS",
      "Acme Pty Ltd",
      "Acme KK",
      "Acme B.V.",
      "Acme AB",
      "Acme Oy",
      "Acme S.R.L.",
      "Acme SpA",
    ]) {
      expect(entityId("Company", name)).toBe("company:acme");
    }
    expect(entityId("Company", "Acme Pvt. Ltd.")).toBe("company:acme");
    for (const name of ["Acme S.p.A.", "Acme S.P.A.", "Acme SpA."]) {
      expect(entityId("Company", name)).toBe("company:acme");
    }
    for (const name of ["Day Spa", "DAY SPA", "day spa"]) expect(entityId("Company", name)).toBe("company:day-spa");
    expect(entityId("Company", "ACME SPA")).toBe("company:acme-spa");
    expect(entityId("Person", "Acme SAS")).toBe("person:acme-sas");
    expect(new Set(["O'Reilly", "OReilly", "O\u{2019}Reilly"].map((n) => entityId("Person", n)))).toEqual(
      new Set(["person:oreilly"]),
    );
  });

  it("931: the dotted suffix scan is linear in the dotted run", () => {
    /** A new length on each run, so a retry cannot read the id that the cache kept from a failed run. */
    const n = 100000 + dottedRuns++;
    const started = performance.now();
    expect(entityId("Company", `${"a.".repeat(n)}!`)).toBe(`company:${Array(n).fill("a").join("-")}-bang`);
    expect(performance.now() - started).toBeLessThan(1000);
    for (const [name, eid] of [
      ["Acmeb.S.A.", "company:acmeb"],
      ["X.Y.S.A.", "company:x-y-s-a"],
      ["Acme X.S.A.", "company:acme-x-s-a"],
    ]) {
      expect(entityId("Company", name!)).toBe(eid);
    }
  });

  it("931: merge keeps the survivor's relation properties", async () => {
    const g = open({ resolver: "exact" });
    await g.entities.create("John Smith", "Person");
    await g.entities.create("J. Smith", "Person");
    await g.entities.create("Acme", "Company");
    await g.relations.create("person:john-smith", "WORKS_AT", "company:acme", { properties: { role: "eng" } });
    await g.relations.create("person:j-smith", "WORKS_AT", "company:acme", {
      properties: { role: "intern", since: 2020 },
    });
    const merged = await g.entities.merge("person:john-smith", "person:j-smith");
    const props = async (from: string) =>
      (await g.relations.list({ from_entity: from })).items.map((r) => r.properties);
    expect(await props("person:john-smith")).toEqual([{ role: "eng", since: 2020 }]);
    await g.entities.unmerge(merged.merges[0]!.id);
    expect(await props("person:john-smith")).toEqual([{ role: "eng" }]);
    expect(await props("person:j-smith")).toEqual([{ role: "intern", since: 2020 }]);
  });
}

await forEachStore("resolution order", suite);
