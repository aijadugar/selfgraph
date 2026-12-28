import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { beforeAll, expect, it } from "vitest";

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
    expect(dumps(await empty.exportFacts())).toBe(dumps(out));
  });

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
  expect(readFileSync(file, "utf8")).toBe(`${dumps(out)}\n`);
  expect(cli("copy", ["insert", "facts", file, "--placeholders"]).code).toBe(0);
  expect(cli("copy", ["export", "facts"]).out).toEqual(out);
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
