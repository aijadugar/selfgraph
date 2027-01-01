import { expect, it } from "vitest";
import type { z } from "zod";

import {
  DefaultResolver,
  EntityInput,
  type EntityResolver,
  entityId,
  type LLMClient,
  LLMResolver,
  type SelfGraph,
} from "../src/index.js";
import * as ops from "../src/ops.js";
import * as resolution from "../src/resolution.js";
import { forEachStore, freshGraphs, type StoreSpec, storedEntity } from "./helpers.js";

const SYLLABLES = "ka,ro,mi,ten,sha,lo,vir,dan,el,qu,zor,pex,ul,bri,nat,gor".split(",");
const BASES = [
  "jon smith",
  "acme corp",
  "international business machines",
  "gpt-4",
  "c++",
  "bank of america",
  "ßtraße",
];
const SEED = [
  { type: "Person", name: "Jonathan Smith", aliases: ["Johnny"] },
  { type: "Person", name: "Katherine Zorkfuzzy" },
  { type: "Person", name: "Ada Lovelace", external_ids: { orcid: "0001" } },
  { type: "Person", name: "Bobby Tables Jr" },
  { type: "Person", name: "Employee1" },
  { type: "Company", name: "International Business Machines", aliases: ["IBM"] },
  { type: "Company", name: "Bank of America" },
  { type: "Company", name: "Acme Corporation" },
  { type: "Language", name: "C++" },
  { type: "Language", name: "C#" },
  { type: "Product", name: "GPT-4" },
  { type: "City", name: "Straße" },
  { type: "Thing", name: "Globex" },
  { type: "Person", name: "李小龙" },
  { type: "Company", name: "東芝" },
  { type: "City", name: "Москва" },
];
const BATCH = [
  { type: "Person", name: "Jonathon Smith" },
  { type: "Person", name: "Jonathan Smyth" },
  { type: "Person", name: "johnny" },
  { type: "Person", name: "A. Lovelace", external_ids: { orcid: "0001" } },
  { type: "Person", name: "Ada Lovelac" },
  { type: "Person", name: "Katherine Zorkdefault" },
  { type: "Person", name: "Kathy Zork" },
  { type: "Person", name: "Bobby Tables" },
  { type: "Person", name: "Bobby Tables Jr" },
  { type: "Person", name: "Employee2" },
  { type: "Company", name: "IBM Corp" },
  { type: "Company", name: "America Bank" },
  { type: "Company", name: "Acme Corp" },
  { type: "Company", name: "Acme Corporaton" },
  { type: "Company", name: "Globex Inc" },
  { type: "Language", name: "C" },
  { type: "Product", name: "GPT-4o" },
  { type: "City", name: "STRASSE" },
  { type: "City", name: "Strase" },
  { type: "Thing", name: "IBM" },
  { type: "Thing", name: "Globexx" },
];

class FullDefault extends DefaultResolver {}
class FullLLM extends LLMResolver {}

class Judge implements LLMClient {
  /**
   * Answer by the prompt's code point sum, so both runs get the same answer for the same question.
   *
   * @param args ({ system: string; user: string; output: z.ZodType<T> }): the request.
   * @return (Promise<T>): the parsed answer.
   */
  async generate<T>(args: { system: string; user: string; output: z.ZodType<T> }): Promise<T> {
    const sum = Array.from(args.user).reduce((total, char) => total + char.codePointAt(0)!, 0);
    return args.output.parse({ same: sum % 3 !== 0 });
  }
}

/**
 * Spell a deterministic made-up word from an index.
 *
 * @param i (number): the index.
 * @return (string): the capitalized word.
 */
function word(i: number): string {
  const text = [0, 4, 8].map((shift) => SYLLABLES[(i >> shift) % 16]).join("");
  return text[0]!.toUpperCase() + text.slice(1);
}

/**
 * Make a noisy variant of a name by random deletions, insertions, substitutions, and casing.
 *
 * @param next (() => number): the seeded generator, in [0, 1).
 * @param base (string): the name to vary.
 * @return (string): the variant, never empty.
 */
function mutate(next: () => number, base: string): string {
  const chars = Array.from(base);
  const pick = (from: string[]): string => from[Math.floor(next() * from.length)]!;
  const at = (length: number): number => Math.floor(next() * length);
  for (let n = Math.floor(next() * 6); n > 0; n--) {
    const op = next();
    if (op < 0.3 && chars.length) chars.splice(at(chars.length), 1);
    else if (op < 0.6 || !chars.length)
      chars.splice(at(chars.length + 1), 0, pick(Array.from("abcdeéiknorsß -+#0123456789")));
    else chars[at(chars.length)] = pick(Array.from("aeiouKß"));
  }
  const name = chars.join("").trim() || "x";
  return next() < 0.2 ? name.toUpperCase() : name;
}

it("a resolver that scores no names indexes none", () => {
  const found = [true, false].map((similarNames) => {
    const offers = new resolution.Offers(ops.entityTypeKey, similarNames);
    offers.add(storedEntity({ id: "e0", type: "Person", name: "Quentin Oyelaran" }), true);
    const offered = offers.offer(
      EntityInput.parse({ type: "Person", name: "quentin oyelaran" }),
      new Set(["person"]),
      false,
      true,
      Number.POSITIVE_INFINITY,
    );
    return [offers.similar("Quentin Oyelaran", "person", 0.5).size, offered.map((e) => e.id)];
  });
  expect(found).toEqual([
    [1, ["e0"]],
    [0, ["e0"]],
  ]);
});

it("833 shortlist holds every name a similarity floor reaches", () => {
  let state = 833;
  const next = (): number => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
  const offers = new resolution.Offers(ops.entityTypeKey);
  const names = [...new Set(Array.from({ length: 250 }, () => mutate(next, BASES[Math.floor(next() * 7)]!)))];
  for (const [i, name] of names.entries()) offers.add(storedEntity({ id: `e${i}`, type: "Person", name }), true);
  for (let q = 0; q < 40; q++) {
    const query = mutate(next, BASES[Math.floor(next() * 7)]!);
    for (const floor of [0.3, 0.6, 0.8, 0.92, 1]) {
      const shortlist = offers.similar(query, "person", floor);
      const missed = names.filter(
        (name, i) => resolution.nameSimilarity(query, name) >= floor && !shortlist.has(`e${i}`),
      );
      expect([query, floor, missed]).toEqual([query, floor, []]);
    }
  }
});

it("835 gated shortlist keeps every name the fuzzy resolver may merge", () => {
  let state = 835;
  const next = (): number => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
  const offers = new resolution.Offers(ops.entityTypeKey);
  const names = [...new Set(Array.from({ length: 250 }, () => mutate(next, BASES[Math.floor(next() * 7)]!)))];
  for (const [i, name] of names.entries()) offers.add(storedEntity({ id: `e${i}`, type: "Person", name }), true);
  for (let q = 0; q < 40; q++) {
    const query = mutate(next, BASES[Math.floor(next() * 7)]!);
    for (const floor of [0.3, 0.6, 0.8, 0.92, 1]) {
      const reached = names
        .map((name, i) => [name, `e${i}`] as const)
        .filter(([name]) => resolution.nameSimilarity(query, name) >= floor && !resolution.distinctNames(query, name))
        .map(([, eid]) => eid)
        .filter((eid) => !offers.similar(query, "person", floor, true).has(eid));
      expect([query, floor, reached]).toEqual([query, floor, []]);
    }
  }
  offers.add(storedEntity({ id: "e-gpt4", type: "Person", name: "GPT-4" }), true);
  offers.add(storedEntity({ id: "e-gpt45", type: "Person", name: "GPT-45" }), true);
  expect(offers.similar("GPT-4", "person", 0.92, true).has("e-gpt45")).toBe(false);
  expect(offers.similar("GPT-4", "person", 0.92).has("e-gpt45")).toBe(true);
});

it("835 gated shortlist keeps numbered peers apart and empty surfaces", () => {
  const offers = new resolution.Offers(ops.entityTypeKey);
  for (let i = 0; i < 60; i++) offers.add(storedEntity({ id: `e${i}`, type: "Person", name: `Employee ${i}` }), true);
  offers.add(storedEntity({ id: "eempty", type: "Person", name: "Real", aliases: [""] }), true);
  expect(offers.similar("Employee 7", "person", 0.92, true)).toEqual(new Set(["e7"]));
  expect(offers.similar("", "person", 0.8, true)).toEqual(new Set(["eempty"]));
});

it("833 fuzzy resolution offers only a shortlist", () => {
  const offers = new resolution.Offers(ops.entityTypeKey);
  const names = Array.from({ length: 400 }, (_, i) => `${word(i)} ${word(i * 7 + 3)}`);
  for (const name of names) offers.add(storedEntity({ id: entityId("Person", name), type: "Person", name }), true);
  const offered = [`${names[5]}s`, "Quentin Oyelaran"].map((name) =>
    offers.offer(EntityInput.parse({ type: "Person", name }), new Set(["person"]), false, true, 0.92),
  );
  expect(offered[0]!.map((e) => e.id)).toContain(entityId("Person", names[5]!));
  expect(offered.flat().length).toBeLessThan(20);
});

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "short");

  type Decisions = [merges: Array<[string, string, string, number]>, ids: string[], offered: boolean[]];

  /**
   * Insert the varied batch over the seed and return its merge decisions, the entity ids it wrote, and the offers.
   *
   * @param resolver (EntityResolver): the resolver for the batch insert; its resolve is wrapped to record what it is handed.
   * @return (Promise<Decisions>): the sorted merges, the sorted entity ids, and per entity handed to the resolver whether it shares a match key with the candidate.
   */
  async function decisions(resolver: EntityResolver): Promise<Decisions> {
    const offered: boolean[] = [];
    const resolve = resolver.resolve.bind(resolver);
    resolver.resolve = async (candidate, existing) => {
      const keys = resolution.matchKeys(candidate.name, candidate.aliases, candidate.external_ids);
      for (const e of existing) {
        offered.push([...resolution.matchKeys(e.name, e.aliases, e.external_ids)].some((k) => keys.has(k)));
      }
      return resolve(candidate, existing);
    };
    const g: SelfGraph = open();
    await g.insert.facts({ entities: SEED }, { resolver: "exact" });
    const result = await g.insert.facts({ entities: BATCH }, { resolver });
    const merges = result.merges.map(
      (m) => [m.absorbed_id, m.survivor_id, m.reason, m.confidence] as [string, string, string, number],
    );
    return [merges.sort((a, b) => (a.join() < b.join() ? -1 : 1)), result.entities.map((e) => e.id).sort(), offered];
  }

  it("835 fuzzy gate does not hand every numbered pair to the resolver", async () => {
    const resolver = new DefaultResolver({ fuzzy: true });
    let offered = 0;
    const resolve = resolver.resolve.bind(resolver);
    resolver.resolve = async (candidate, existing) => {
      offered += existing.length;
      return resolve(candidate, existing);
    };
    const g: SelfGraph = open();
    const result = await g.insert.facts(
      { entities: Array.from({ length: 60 }, (_, i) => ({ type: "Person", name: `Employee ${i}` })) },
      { resolver },
    );
    expect(result.entities).toHaveLength(60);
    expect(offered).toBeLessThan(300);
  });

  const cases: Array<[string, EntityResolver, EntityResolver, string[]]> = [
    ["default", new DefaultResolver(), new FullDefault(), ["alias", "external_id"]],
    [
      "fuzzy",
      new DefaultResolver({ fuzzy: true }),
      new FullDefault({ fuzzy: true }),
      ["alias", "external_id", "similarity"],
    ],
    [
      "fuzzy at 0.6",
      new DefaultResolver({ fuzzy: true, threshold: 0.6 }),
      new FullDefault({ fuzzy: true, threshold: 0.6 }),
      ["similarity"],
    ],
    ["llm", new LLMResolver(new Judge()), new FullLLM(new Judge()), ["alias", "llm"]],
    [
      "llm with a wide band",
      new LLMResolver(new Judge(), { band: [0.3, 0.95] }),
      new FullLLM(new Judge(), { band: [0.3, 0.95] }),
      ["llm"],
    ],
  ];
  for (const [name, shortlisted, full, reasons] of cases) {
    it(`833 shortlist keeps every merge decision: ${name}`, async () => {
      const got = await decisions(shortlisted);
      const want = await decisions(full);
      expect(got.slice(0, 2)).toEqual(want.slice(0, 2));
      expect(got[2].length).toBeLessThan(want[2].length);
      if (!((shortlisted as { fuzzy?: boolean }).fuzzy ?? true)) expect(got[2].every(Boolean)).toBe(true);
      for (const reason of reasons) expect(got[0].map(([, , r]) => r)).toContain(reason);
    });
  }
}
await forEachStore("resolution shortlist", suite);
