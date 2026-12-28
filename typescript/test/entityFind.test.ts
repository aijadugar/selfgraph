import { expect, it } from "vitest";

import { type EntityMatch, type SelfGraph, type SelfGraphOptions, ValidationError } from "../src/index.js";
import { findEntities } from "../src/resolution.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

const PEOPLE: Array<[string, string, string[]]> = [
  ["Ann Lee", "Person", ["Ann", "Annie"]],
  ["Ann", "Person", []],
  ["Ann", "Company", []],
  ["Jonathan Smithers", "Person", []],
  ["Project 12", "Project", []],
];

const found = (matches: EntityMatch[]) => matches.map((m) => [m.entity.id, m.score, m.matched]);
const ids = (matches: EntityMatch[]) => matches.map((m) => m.entity.id);

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "find");
  const graph = async (options: SelfGraphOptions = {}): Promise<SelfGraph> => {
    const g = open(options);
    for (const [name, type, aliases] of PEOPLE) await g.entities.create(name, type, { aliases });
    return g;
  };

  it("matches names and aliases ignoring case, ranked by id", async () => {
    const g = await graph();
    expect(found(await g.entities.find("ann"))).toEqual([
      ["company:ann", 1, "name"],
      ["person:ann", 1, "name"],
      ["person:ann-lee", 1, "alias"],
    ]);
    expect(found(await g.entities.find("  ANNIE "))).toEqual([["person:ann-lee", 1, "alias"]]);
    expect(found(await g.entities.find("ann", { limit: 1 }))).toEqual([["company:ann", 1, "name"]]);
    expect(await g.entities.find("Ann Le")).toEqual([]);
  });

  it("puts a declaration before call sites with its name", async () => {
    const g = open();
    for (let i = 0; i < 12; i++) {
      await g.entities.create("connect", "CallSite", { id: `callsite:m${String(i).padStart(2, "0")}.py:connect` });
    }
    await g.entities.create("connect", "Function", { id: "function:db.py:connect" });
    expect(ids(await g.entities.find("connect")).slice(0, 2)).toEqual([
      "function:db.py:connect",
      "callsite:m00.py:connect",
    ]);
  });

  it("drops invisible characters from stored names and aliases", async () => {
    const g = open();
    const joined = "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645";
    await g.insert.facts({
      entities: [
        { type: "Org", name: "Zeta\u200bCorp", aliases: ["Ze\u00adta\ufeff", "Z\u3164"] },
        { type: "Org", name: joined },
      ],
    });
    await g.insert.facts({ entities: [{ type: "Org", name: "Zeta\u2060Corp" }] });
    const stored = (await g.entities.get("org:zetacorp"))!;
    expect([stored.name, [...stored.aliases].sort()]).toEqual(["ZetaCorp", ["Z", "Zeta"]]);
    for (const name of ["ZetaCorp", "Zeta\u200bCorp"]) {
      expect((await g.entities.list({ name })).items.map((e) => e.id)).toEqual(["org:zetacorp"]);
    }
    expect((await g.retrieve("ZetaCorp")).context).toContain("ZetaCorp");
    expect((await g.entities.list({ name: joined })).items.map((e) => e.name)).toEqual([joined]);
  });

  it("cleans the stored name when an older entity is written again", async () => {
    const g = open();
    await g.entities.create("Alice", "Person");
    const changes: Array<[string, (n: string) => Promise<unknown>]> = [
      ["same", (n) => g.insert.facts({ entities: [{ type: "Org", name: `${n}\u200bCorp` }] })],
      ["plain", (n) => g.insert.facts({ entities: [{ type: "Org", name: `${n}Corp` }] })],
      ["update", (n) => g.entities.update(`org:${n}corp`, { properties: { size: 1 } })],
    ];
    for (const [name, write] of changes) {
      const eid = `org:${name}corp`;
      await g.entities.create(`${name}Corp`, "Org");
      const { id } = await g.relations.create("person:alice", "RUNS", eid);
      await g.relations.certify(id, { by: "ann" });
      const node = (await g.store.getNode(g.namespace, "Entity", eid))!;
      const older = { ...node, name: `${name}\u200bCorp` };
      await g.store.upsertNode(g.namespace, "Entity", eid, older, { extra_label: "Org" });
      expect((await g.entities.list({ name: `${name}Corp` })).items).toEqual([]);
      await write(name);
      const stored = (await g.entities.list({ name: `${name}Corp` })).items;
      expect(stored.map((e) => [e.id, e.name, e.aliases])).toEqual([[eid, `${name}Corp`, []]]);
    }
  });

  it("keeps the combining grapheme joiner in a stored name but not in its id", async () => {
    const g = open();
    const name = "\u05dc\u05b7\u034f\u05b4\u05dd";
    const stored = await g.entities.create(name, "Place");
    expect([stored.name, stored.id]).toEqual([name, "place:\u05dc\u05b4\u05b7\u05dd"]);
    expect((await g.entities.list({ name })).items.map((e) => e.id)).toEqual([stored.id]);
  });

  it("leaves out a name that only starts alike when fuzzy", async () => {
    const g = open();
    for (const name of ["Austria", "Bank of Austria", "Microsoft"]) await g.entities.create(name, "Place");
    expect(await g.entities.find("Australia", { fuzzy: true })).toEqual([]);
    expect(await g.entities.find("Bank of Australia", { fuzzy: true })).toEqual([]);
    expect(ids(await g.entities.find("Microsft", { fuzzy: true }))).toEqual(["place:microsoft"]);
  });

  it("filters by type, where a schema alias matches its type", async () => {
    const g = await graph({
      schema: { entities: [{ name: "Person", aliases: ["Human"] }, { name: "Company" }, { name: "Project" }] },
    });
    expect(ids(await g.entities.find("ann", { type: "person" }))).toEqual(["person:ann", "person:ann-lee"]);
    expect(ids(await g.entities.find("ann", { type: "Human" }))).toEqual(["person:ann", "person:ann-lee"]);
    expect(await g.entities.find("ann", { type: "Place" })).toEqual([]);
  });

  it("filters by type, including its schema subtypes", async () => {
    const g = await graph({
      schema: { entities: [{ name: "Party" }, { name: "Company", parent: "Party" }, { name: "Person" }] },
    });
    for (const [name, fuzzy] of [
      ["Ann", false],
      ["Ann Inc", false],
      ["Ann", true],
    ] as const)
      expect(found(await g.entities.find(name, { type: "party", fuzzy }))).toEqual([["company:ann", 1, "name"]]);
  });

  it("adds similar names when fuzzy but keeps distinct ones apart", async () => {
    const g = await graph();
    expect(await g.entities.find("Jonathon Smithers")).toEqual([]);
    const [match, ...rest] = await g.entities.find("Jonathon Smithers", { fuzzy: true });
    expect(rest).toEqual([]);
    expect([match!.entity.id, match!.matched]).toEqual(["person:jonathan-smithers", "similarity"]);
    expect(match!.score).toBeGreaterThanOrEqual(0.92);
    expect(match!.score).toBeLessThan(1);
    expect(await g.entities.find("Project 13", { fuzzy: true })).toEqual([]);
    expect(found(await g.entities.find("ann", { fuzzy: true, type: "Company" }))).toEqual([["company:ann", 1, "name"]]);
  });

  it("never returns a deleted entity", async () => {
    const g = await graph();
    await g.entities.create("Gone", "Thing", { aliases: ["Ann"] });
    expect(ids(await g.entities.find("ann"))).toContain("thing:gone");
    await g.entities.delete("thing:gone");
    expect(ids(await g.entities.find("ann"))).not.toContain("thing:gone");
    expect(ids(await g.entities.find("ann", { fuzzy: true }))).not.toContain("thing:gone");
  });

  it("scans for the same matches on a store without a key table", async () => {
    const g = await graph();
    const store = Object.assign(Object.create(g.store), { entitiesMatching: undefined });
    const scanned = await findEntities(store, g.namespace, "ann", { type: null, fuzzy: false, limit: 10 });
    expect(found(scanned)).toEqual(found(await g.entities.find("ann")));
  });

  it("finds names insert merges and accent-free spellings", async () => {
    const g = open();
    await g.insert.facts({
      entities: [
        { type: "Company", name: "Acme Inc" },
        { type: "Person", name: "José Müller" },
      ],
    });
    await g.entities.create("Zoe Muller", "Person", { aliases: ["Chloé"] });
    for (const [name, options] of [
      ["Acme Incorporated", { type: "Company" }],
      ["Acme Incorporated", { type: "Company", fuzzy: true }],
      ["Acme, Inc.", {}],
      ["Acme", {}],
    ] as const) {
      expect(found(await g.entities.find(name, options))).toEqual([["company:acme", 1, "name"]]);
    }
    expect(found(await g.entities.find("josé müller"))).toEqual([["person:josé-müller", 1, "name"]]);
    expect(found(await g.entities.find("Jose Muller"))).toEqual([["person:josé-müller", 0.95, "name"]]);
    expect(found(await g.entities.find("Jose Muller", { fuzzy: true }))[0]).toEqual([
      "person:josé-müller",
      0.95,
      "name",
    ]);
    expect(found(await g.entities.find("Zöe Müller"))).toEqual([["person:zoe-muller", 0.95, "name"]]);
    expect(found(await g.entities.find("chloe"))).toEqual([["person:zoe-muller", 0.95, "alias"]]);
    const store = Object.assign(Object.create(g.store), { entitiesMatching: undefined });
    for (const name of ["Acme", "Jose Muller", "chloe"]) {
      const scanned = await findEntities(store, g.namespace, name, { type: null, fuzzy: false, limit: 10 });
      expect(found(scanned)).toEqual(found(await g.entities.find(name)));
    }
  });

  it("matches an external id exactly by system and id", async () => {
    const g = await graph();
    await g.entities.update("person:ann-lee", { external_ids: { crm: "42", github: "ann" } });
    await g.entities.update("company:ann", { external_ids: { crm: "42" } });
    await g.entities.update("person:ann", { external_ids: { crm: "420" } });
    const crm = (id: string, options = {}) => g.entities.find(null, { external_id: { crm: id }, ...options });
    expect(found(await crm("42"))).toEqual([
      ["company:ann", 1, "external_id"],
      ["person:ann-lee", 1, "external_id"],
    ]);
    expect(ids(await crm("42", { type: "Person" }))).toEqual(["person:ann-lee"]);
    expect(ids(await crm("42", { limit: 1 }))).toEqual(["company:ann"]);
    expect(await g.entities.find(null, { external_id: { CRM: "42" } })).toEqual([]);
    expect(await crm("4")).toEqual([]);
    expect(await g.entities.find(null, { external_id: { github: "Ann" } })).toEqual([]);
    expect(await g.entities.find(null, { external_id: { constructor: "x" } })).toEqual([]);
    await g.entities.update("company:ann", { external_ids: { crm: "99" } });
    expect(ids(await crm("42"))).toEqual(["person:ann-lee"]);
    await g.entities.delete("person:ann-lee");
    expect(await crm("42")).toEqual([]);
    const store = Object.assign(Object.create(g.store), { entitiesMatching: undefined });
    const scanned = await findEntities(store, g.namespace, null, {
      type: null,
      fuzzy: false,
      limit: 10,
      external_id: ["crm", "99"],
    });
    expect(found(scanned)).toEqual(found(await crm("99")));
  });

  it("validates its arguments", async () => {
    const g = await graph();
    for (const [call, message] of [
      [() => g.entities.find(" "), "name cannot be empty"],
      [() => g.entities.find(5 as never), "name must be a string, got number"],
      [() => g.entities.find("ann", { limit: 0 }), "limit must be >= 1, got 0"],
      [() => g.entities.find("ann", { fuzzy: "yes" as never }), "fuzzy must be a boolean, got str"],
      [() => g.entities.find("ann", { type: 5 as never }), "type filter must be a string or null"],
      [() => g.entities.find("ann", { depth: 1 } as never), "unknown option 'depth' for entities.find"],
      [() => g.entities.find(), "pass a name or external_id"],
      [() => g.entities.find("ann", { external_id: { crm: "42" } }), "pass a name or external_id, not both"],
      [() => g.entities.find(null, { external_id: {} }), "external_id must hold one {system: id} pair, got 0"],
      [() => g.entities.find(null, { external_id: { a: "1", b: "2" } }), "must hold one {system: id} pair, got 2"],
      [() => g.entities.find(null, { external_id: { crm: " " } }), "external_id values cannot be empty or whitespace"],
      [() => g.entities.find(null, { external_id: { crm: "42" }, fuzzy: true }), "fuzzy works only with a name"],
    ] as const) {
      await expect(call()).rejects.toThrow(ValidationError);
      await expect(call()).rejects.toThrow(message);
    }
  });
}

await forEachStore("entities.find", suite);
