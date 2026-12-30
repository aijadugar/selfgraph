import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { beforeAll, expect, it, vi } from "vitest";
import { profileId } from "../src/ids.js";
import { decisionId, type Extraction, relationId, type SelfGraph, ValidationError } from "../src/index.js";
import { jsonIso } from "../src/internal/time.js";
import { FACTS_SCHEMA } from "../src/mcp.js";
import { dumps } from "../src/output.js";
import {
  buildCli,
  cliError,
  forEachStore,
  freshGraphs,
  runCli,
  SINGLE_EMPLOYER,
  type StoreSpec,
  tempDir,
  worksAt,
} from "./helpers.js";

const ANN_ACME = relationId("person:ann", "WORKS_AT", "company:acme");
const ANN_GLOBEX = relationId("person:ann", "WORKS_AT", "company:globex");
const BOB_ACME = relationId("person:bob", "WORKS_AT", "company:acme");
const BOB_GLOBEX = relationId("person:bob", "WORKS_AT", "company:globex");
const ANN_CY = relationId("person:ann", "KNOWS", "person:cy");
const QUOTE = { source_id: "cv", quote: "Ann joined Acme", start_offset: 0, end_offset: 15, confidence: 0.75 };
const ANN = { type: "Person", name: "Ann", aliases: ["Annie"], external_ids: { hr: "7" }, properties: { age: 40 } };
const KNOWS = { from_entity: "person:ann", type: "KNOWS", to_entity: "person:cy", properties: { since: 2001 } };
const FIRST: Extraction = {
  entities: [
    { type: "Company", name: "Globex" },
    ANN,
    { type: "Person", name: "Bob" },
    { type: "Company", name: "Acme" },
  ],
  relations: [
    { ...worksAt("person:ann", "company:acme", 2020), evidence: [QUOTE, QUOTE] },
    worksAt("person:bob", "company:acme", 2019),
    KNOWS,
  ],
};
const PREFERENCE = {
  subject_entity: "person:ann",
  stance: "disinterest" as const,
  key: "employer",
  value_entity: "company:acme",
  about_entity: "person:bob",
  strength: 0.25,
  properties: { why: "commute" },
  event_time: "2022-03-01T00:00:00Z",
};
const DECISION = {
  title: "Move to Globex",
  actor_entity: "person:ann",
  steps: [ANN_GLOBEX, BOB_ACME],
  summary: "Ann left Acme",
  outcome_entity: "company:globex",
  alternative_entities: ["company:acme"],
  status: "active" as const,
  event_time: "2021-02-01T00:00:00Z",
};
const LATER: Extraction = {
  relations: [worksAt("person:ann", "company:globex", 2021), worksAt("person:bob", "company:globex", 2021)],
  preferences: [PREFERENCE],
  decisions: [DECISION],
};
const ends = (from: string, type: string, to: string) => ({ from_entity: from, type, to_entity: to });

/**
 * Fill a graph with entities, a placeholder, certified and retired relations, a preference, and a decision.
 *
 * @param g (SelfGraph): the graph.
 * @return (Promise<SelfGraph>): the same graph.
 */
async function fill(g: SelfGraph): Promise<SelfGraph> {
  await g.insert.facts(FIRST, { source_id: "hr", placeholders: true });
  await g.relations.certify(ANN_ACME, { by: "alice" });
  await g.relations.certify(ANN_ACME, { by: "bob", note: "Read the contract." });
  await g.insert.facts(LATER);
  return g;
}

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "export");
  const employer = () => open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });

  it("lists current facts by id and inserts back to the same JSON", async () => {
    const g = await fill(employer());
    const out = await g.exportFacts();
    const [alice, bob] = (await g.relations.get(ANN_ACME))!.certifications;
    const hr = { source_id: "hr" };
    const expected: Record<string, object> = {
      [ANN_ACME]: {
        ...ends("person:ann", "WORKS_AT", "company:acme"),
        event_time: "2020-01-01T00:00:00Z",
        evidence: [QUOTE, hr],
        certifications: [
          { by: "alice", at: jsonIso(alice!.at), until: jsonIso(alice!.until!) },
          { by: "bob", at: jsonIso(bob!.at), note: "Read the contract." },
        ],
      },
      [ANN_GLOBEX]: { ...ends("person:ann", "WORKS_AT", "company:globex"), event_time: "2021-01-01T00:00:00Z" },
      [BOB_GLOBEX]: { ...ends("person:bob", "WORKS_AT", "company:globex"), event_time: "2021-01-01T00:00:00Z" },
      [ANN_CY]: { ...KNOWS, evidence: [hr] },
    };
    expect(out.entities!.map((e) => e.id)).toEqual(["company:acme", "company:globex", "person:ann", "person:bob"]);
    expect(out.entities![2]).toEqual({ id: "person:ann", ...ANN });
    expect(out.relations).toEqual(
      Object.keys(expected)
        .sort()
        .map((id) => ({ id, ...expected[id] })),
    );
    expect(out.preferences).toEqual([{ id: out.preferences![0]!.id, ...PREFERENCE }]);
    expect(out.decisions).toEqual([
      { id: decisionId("person:ann", "Move to Globex"), ...DECISION, steps: [ANN_GLOBEX] },
    ]);
    const empty = employer();
    await empty.insert.facts(out, { placeholders: true });
    const again = await empty.exportFacts();
    expect(String(again.exported_at) > String(out.exported_at)).toBe(true);
    expect(dumps({ ...again, exported_at: null })).toBe(dumps({ ...out, exported_at: null }));
  });

  it("preserves null attribute defaults through a facts export round trip", async () => {
    const g = open();
    const ann = await g.entities.create("Ann", "Person", { properties: { keep: false } });
    await g.maintenance.migrateAttributes("Person", "default", { key: "nickname", dry_run: false });
    const facts = await g.exportFacts();
    expect(facts.entities![0]!.properties).toEqual({ keep: false, nickname: null });
    expect((await g.insert.facts(facts)).status).toBe("unchanged");
    for (const payload of [facts, JSON.parse(dumps(facts)) as Extraction]) {
      const back = open();
      const result = await back.insert.facts(payload, { placeholders: true });
      expect(result.entities[0]!.properties).toEqual(facts.entities![0]!.properties);
      const again = await back.exportFacts();
      expect(dumps({ ...again, exported_at: null })).toBe(dumps({ ...facts, exported_at: null }));
      expect((await back.maintenance.migrateAttributes("Person", "default", { key: "nickname" })).entities).toBe(0);
      const replay = await back.insert.facts(payload);
      expect([replay.status, replay.warnings]).toEqual(["unchanged", []]);
      expect((await back.entities.update(ann.id, { properties: { nickname: null } })).properties).toEqual({
        keep: false,
      });
      const stale = await back.insert.facts(payload);
      expect(stale.warnings.map((w) => w.code)).toEqual(["stored_kept"]);
      expect(stale.entities[0]!.properties).toEqual({ keep: false });
    }
    await g.insert.facts({ entities: [{ type: "Person", name: "Ann", properties: { nickname: null } }] });
    expect((await g.entities.get(ann.id))!.properties).toEqual({ keep: false });
  });

  it("removes a null default when its import source is erased", async () => {
    const back = open();
    const ann = await back.entities.create("Ann", "Person", { properties: { keep: false } });
    const g = open();
    await g.entities.create("Ann", "Person");
    await g.maintenance.migrateAttributes("Person", "default", { key: "nickname", dry_run: false });
    await back.insert.facts(await g.exportFacts(), { source_id: "import" });
    expect((await back.entities.get(ann.id))!.properties).toEqual({ keep: false, nickname: null });
    await back.sources.erase("import");
    expect((await back.entities.get(ann.id))!.properties).toEqual({ keep: false });
  });

  it("does not undo what was written since when an old export is inserted", async () => {
    const g = open();
    const pref = { subject_entity: "person:ann", key: "db", value_entity: "tool:pg" };
    const liked = { ...pref, key: "editor", strength: 0.2 };
    const decision = { title: "Pick a database", actor_entity: "person:ann", outcome_entity: "tool:pg" };
    const uses = ends("person:ann", "USES", "tool:pg");
    const knows = ends("person:ann", "KNOWS", "tool:pg");
    const likes = ends("person:ann", "LIKES", "tool:pg");
    const entity = (type: string, name: string) => ({ type, name, properties: { note: "old" } });
    await g.insert.facts({
      entities: [entity("Person", "Ann"), entity("Tool", "PG"), entity("Tool", "My")],
      relations: [...[uses, likes].map((r) => ({ ...r, properties: { plan: "old" } })), knows],
      preferences: [pref, liked],
      decisions: [{ ...decision, status: "active" }],
    });
    const old = await g.exportFacts();
    expect((await g.insert.facts(old)).status).toBe("unchanged");
    await g.insert.facts({
      entities: [{ ...entity("Person", "Ann"), properties: { note: "new" } }],
      relations: [
        { ...uses, properties: { plan: "new" }, event_time: "2024-01-01" },
        { ...likes, properties: { plan: "new" } },
      ],
      preferences: [
        { ...pref, stance: "disinterest" },
        { ...liked, strength: 0.9 },
      ],
      decisions: [{ ...decision, status: "reversed", outcome_entity: "tool:my" }],
    });
    await g.relations.end(relationId("person:ann", "KNOWS", "tool:pg"));
    const before = await g.exportFacts();

    const late = await g.insert.facts(old);
    const exported = "after these facts were exported, so it";
    const [db, editor] = ["db", "editor"].map((key) => old.preferences!.find((p) => p.key === key)!.id);
    expect(late.warnings.every((w) => w.code === "stored_kept")).toBe(true);
    expect(late.warnings.map((w) => w.message).sort()).toEqual(
      [
        `entity person:ann was written ${exported} keeps its stored properties`,
        `relation ${relationId("person:ann", "USES", "tool:pg")} was written ${exported} keeps its stored properties`,
        `relation ${relationId("person:ann", "LIKES", "tool:pg")} was written ${exported} keeps its stored properties`,
        `relation ${relationId("person:ann", "KNOWS", "tool:pg")} was retired ${exported} stays retired`,
        `preference ${db} was retired ${exported} stays retired`,
        `preference ${editor} was written ${exported} keeps its stored strength`,
        `decision ${late.decisions[0]!.id} was written ${exported} keeps its stored outcome_entity, status`,
      ].sort(),
    );
    expect(late.status).toBe("unchanged");
    const twice = { ...old, decisions: [...old.decisions!, ...old.decisions!] };
    expect((await g.insert.facts(twice, { event_time: "2022-01-01" })).status).toBe("unchanged");
    expect({ ...(await g.exportFacts()), exported_at: null }).toEqual({ ...before, exported_at: null });
    await g.insert.facts({ ...old, exported_at: null });
    expect((await g.decisions.get(late.decisions[0]!.id))!.status).toBe("active");
  });

  it.skipIf(!["sqlite", "kuzu"].includes(spec.name))(
    "keeps what a writer that an old export waited for wrote",
    async () => {
      const g = open({
        schema: { relations: [{ type: "LEADS", to: { max_count: 1 } }] },
        contradiction: "supersede",
      });
      const done = await g.insert.facts({
        entities: [
          { type: "Person", name: "Ann" },
          { type: "Person", name: "Bob" },
          { type: "Company", name: "Acme" },
        ],
        relations: [ends("person:ann", "LEADS", "company:acme")],
        preferences: [{ subject_entity: "person:ann", key: "editor", value_entity: "company:acme", strength: 0.2 }],
        decisions: [{ title: "Pick Acme", actor_entity: "person:ann", status: "active" }],
      });
      const old = { ...(await g.exportFacts()), entities: [] };
      const [liked, picked] = [done.preferences[0]!.id, done.decisions[0]!.id];
      const writes = new Map<string, () => Promise<unknown>>([
        ["company:acme", () => g.relations.create("person:bob", "LEADS", "company:acme")],
        [profileId("person:ann"), () => g.preferences.update(liked, { strength: 0.9 })],
        [picked, () => g.decisions.update(picked, { status: "completed" })],
      ]);
      const real = g.store.lockNode.bind(g.store);
      const spy = vi.spyOn(g.store, "lockNode").mockImplementation(async (ns, label, id) => {
        await real(ns, label, id);
        const write = writes.get(id);
        writes.delete(id);
        await write?.();
      });
      const late = await g.insert.facts(old);
      spy.mockRestore();
      expect(writes.size).toBe(0);
      expect(late.warnings.filter((w) => w.code === "stored_kept")).toHaveLength(3);
      expect((await g.relations.list()).items.map((r) => r.from_entity)).toEqual(["person:bob"]);
      expect((await g.preferences.get(liked))!.strength).toBe(0.9);
      expect((await g.decisions.get(picked))!.status).toBe("completed");
    },
  );

  it("exports facts that match the schema the MCP insert tools advertise", async () => {
    const valid = new AjvJsonSchemaValidator().getValidator(FACTS_SCHEMA as object);
    const facts = JSON.parse(dumps(await (await fill(open())).exportFacts()));
    expect(valid(facts).errorMessage).toBeUndefined();
    facts.relations[0].certifications = [{ by: "bob", at: "2024-01-01", reason: "Seen." }];
    expect(valid(facts).valid).toBe(false);
  });

  it("starts a new relation with its inserted certifications and leaves a stored one alone", async () => {
    const g = open();
    const held = [
      { by: "ann", at: "2024-01-01T00:00:00Z", until: "2024-02-01T00:00:00Z" },
      { by: "bob", at: "2024-02-01T00:00:00Z" },
    ];
    const rel = { ...ends("t:a", "KNOWS", "t:b"), certifications: held };
    const entities = [
      { type: "T", name: "A" },
      { type: "T", name: "B" },
    ];
    await g.insert.facts({ entities, relations: [rel] });
    const stored = (await g.relations.get(relationId("t:a", "KNOWS", "t:b")))!;
    expect([stored.certified_by, stored.certified_at?.toISOString()]).toEqual(["bob", "2024-02-01T00:00:00.000Z"]);
    await g.insert.facts({ relations: [{ ...rel, certifications: held.slice(0, 1) }] });
    expect((await g.relations.get(stored.id))!.certifications).toEqual(stored.certifications);
    const blank = g.insert.facts({
      relations: [{ ...rel, certifications: [{ by: " ", at: "2024-01-01T00:00:00Z" }] }],
    });
    await expect(blank).rejects.toThrow(ValidationError);
    await expect(blank).rejects.toThrow("certification by must be a non-empty string");
    await expect(g.insert.facts({ relations: [{ ...rel, certifications: [{ by: "ann" }] }] })).rejects.toThrow(
      "certification at must be a datetime or ISO 8601 text",
    );
    const future = [{ by: "ann", at: "2999-01-01T00:00:00Z" }];
    await expect(g.insert.facts({ relations: [{ ...rel, certifications: future }] })).rejects.toThrow(
      "certification at must not be in the future",
    );
    for (const [until, message] of [
      ["2999-01-01T00:00:00Z", "certification until must not be in the future"],
      ["2023-01-01", "certification until must not be before at"],
    ]) {
      const ended = [{ by: "ann", at: "2024-01-01T00:00:00Z", until }];
      await expect(g.insert.facts({ relations: [{ ...rel, certifications: ended }] })).rejects.toThrow(message);
    }
  });
}

await forEachStore("export facts", suite);

const dir = tempDir("sg-export-cli-");
const cli = (ns: string, args: string[]) =>
  runCli(["--store", "kuzu", "--uri", join(dir, "cli.kuzu"), "--namespace", ns, ...args], {
    env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined },
  });

beforeAll(buildCli);

it("exports to stdout or a file that insert facts reads back", () => {
  for (const facts of [FIRST, LATER]) {
    const file = join(dir, "in.json");
    writeFileSync(file, JSON.stringify(facts));
    expect(cli("source", ["insert", "facts", file, "--placeholders"]).code).toBe(0);
  }
  const out = cli("source", ["export", "facts"]).out as Extraction;
  expect(out.relations!.map((r) => r.id)).toEqual([ANN_CY, BOB_ACME, ANN_ACME, ANN_GLOBEX, BOB_GLOBEX].sort());
  const file = join(dir, "facts.json");
  const counts = { entities: 4, relations: 5, preferences: 1, decisions: 1 };
  expect(cli("source", ["export", "facts", file]).out).toEqual({ file, ...counts });
  const text = readFileSync(file, "utf8");
  expect(text).toBe(`${dumps({ ...out, exported_at: JSON.parse(text).exported_at })}\n`);
  expect(cli("copy", ["insert", "facts", file, "--placeholders"]).code).toBe(0);
  const copied = cli("copy", ["export", "facts"]).out as Extraction;
  expect(String(copied.exported_at) > String(out.exported_at)).toBe(true);
  expect({ ...copied, exported_at: null }).toEqual({ ...out, exported_at: null });
  const bad = cli("source", ["export", "facts", dir]);
  expect([bad.code, bad.err]).toEqual([
    2,
    cliError(
      "invalid_argument",
      `cannot write the facts to '${dir}': is a directory`,
      "selfgraph export facts",
      "file",
    ),
  ]);
});
