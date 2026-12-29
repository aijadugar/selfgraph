import { expect, it, vi } from "vitest";
import { HINTS } from "../src/errors.js";
import {
  DecisionsOut,
  EntitiesOut,
  ExtractionError,
  type Extractor,
  type HeldFact,
  ids,
  type LLMClient,
  PreferencesOut,
  RelationsOut,
  relationId,
} from "../src/index.js";
import { setLogger } from "../src/internal/log.js";
import { toIso } from "../src/internal/time.js";
import { restatedByHeld } from "../src/ops.js";
import { freshGraphs, KUZU_SPEC } from "./helpers.js";

const graph = freshGraphs(KUZU_SPEC, "llm_regression");
const entities = ["A", "B", "C"].map((name) => ({ type: "T", name }));
const relation = { from_entity: "t:a", type: "KNOWS", to_entity: "t:c" };

function client(
  reply: unknown,
  properties: Record<string, unknown> = {},
  extracted: unknown[] = entities.map((e) => ({ ...e, aliases: [] })),
  relations: unknown[] = [{ from_name: "A", type: "KNOWS", to_name: "C", properties, event_time: null }],
): LLMClient {
  return {
    async generate({ output }) {
      const fields = (output as unknown as { shape: Record<string, unknown> }).shape;
      const result =
        "retired" in fields
          ? reply
          : "entities" in fields
            ? { entities: extracted }
            : "relations" in fields
              ? { relations }
              : "preferences" in fields
                ? { preferences: [] }
                : { decisions: [] };
      return result as never;
    },
  };
}

function failingEntities(knows = false): LLMClient & { fail: boolean } {
  const llm = client(
    {},
    {},
    [
      { type: "Person", name: "Ann", aliases: [] },
      { type: "Company", name: "Acme", aliases: [] },
      { type: "Person", name: "Bo", aliases: [] },
    ],
    [
      { from_name: "Ann", type: "WORKS_AT", to_name: "Acme", properties: {}, event_time: null },
      ...(knows ? [{ from_name: "Ann", type: "KNOWS", to_name: "Bo", properties: {}, event_time: null }] : []),
    ],
  );
  const generate = llm.generate.bind(llm);
  return Object.assign(llm, {
    fail: true,
    async generate(args: Parameters<LLMClient["generate"]>[0]) {
      if (this.fail && "entities" in (args.output as unknown as { shape: object }).shape) {
        throw new Error("entities pass down");
      }
      return generate(args);
    },
  });
}

const QUOTED = { relations: { quotes: true }, preferences: { quotes: true }, decisions: { quotes: true } };

function quoting(replies: Record<string, unknown[]>): LLMClient & { asked: Record<string, [boolean, boolean]> } {
  const asked: Record<string, [boolean, boolean]> = {};
  return {
    asked,
    async generate({ user, output }) {
      const [name] = Object.keys((output as unknown as { shape: object }).shape) as [string];
      const plain = [EntitiesOut, RelationsOut, PreferencesOut, DecisionsOut].some((model) => Object.is(model, output));
      asked[name] = [plain, user.includes("`quote`")];
      return output.parse({ [name]: replies[name] ?? [] });
    },
  };
}

const stated = (from_entity: string, type: string, to_entity: string, quote: string | null) => ({
  from_entity,
  type,
  to_entity,
  quote,
});

async function endpoints(g: ReturnType<typeof graph>): Promise<string[][]> {
  return (await g.relations.list()).items.map((r) => [r.from_entity, r.type, r.to_entity]).sort();
}

it("a quoted pass stores the quotes it finds and holds the other facts", async () => {
  const text = "Ann works at Acme.\nBob   leads Globex, and Bob likes tea.";
  const drink = { subject_entity: "Bob", key: "drink" };
  const llm = quoting({
    relations: [
      stated("Ann", "WORKS_AT", "Acme", "Ann works at Acme"),
      stated("Bob", "LEADS", "Globex", "bob leads globex"),
      stated("Ann", "OWNS", "Mars", "Ann owns Mars"),
      stated("Ann", "KNOWS", "Bob", " at "),
      stated("Ann", "KNOWS", "Bob", null),
    ],
    preferences: [
      { ...drink, value_entity: "tea", quote: "Bob likes tea" },
      { ...drink, value_entity: "rum", quote: "Bob likes rum" },
    ],
    decisions: [{ title: "Move", steps: [{ from_entity: "Ann", type: "LEFT", to_entity: "Acme" }], quote: "we move" }],
  });
  const g = graph({ llm, llm_tasks: QUOTED });
  const result = await g.insert.text(text, { source_id: "note" });
  const found: Record<string, unknown> = {};
  for (const rel of result.relations) {
    const [ev] = (await g.relations.evidence(rel.id)).items;
    expect(text.slice(ev!.start_offset!, ev!.end_offset!)).toBe(ev!.quote);
    expect(ev!.chunk_id).not.toBeNull();
    found[rel.type] = [ev!.quote, ev!.alignment];
  }
  expect(found).toEqual({ WORKS_AT: ["Ann works at Acme", "exact"], LEADS: ["Bob   leads Globex", "normalized"] });
  expect(result.held.map((h) => [h.kind, h.reason, h.quote, h.fact.type ?? null, h.source_id])).toEqual([
    ["relation", "quote_not_found", "Ann owns Mars", "OWNS", "note"],
    ["relation", "quote_too_short", " at ", "KNOWS", "note"],
    ["relation", "quote_missing", null, "KNOWS", "note"],
    ["preference", "quote_not_found", "Bob likes rum", null, "note"],
    ["decision", "quote_not_found", "we move", null, "note"],
  ]);
  expect([result.preferences.length, result.decisions, result.warnings]).toEqual([1, [], []]);
  expect(await g.entities.get("thing:mars")).toBeNull();
});

it("a pass without quotes keeps its prompt and output model", async () => {
  const llm = quoting({});
  await graph({ llm, llm_tasks: { relations: { quotes: true } } }).insert.text("Ann works at Acme.");
  expect(llm.asked).toEqual({
    entities: [true, false],
    relations: [false, true],
    preferences: [true, false],
    decisions: [true, false],
  });
});

it("a quote from a continued table keeps its place in the text", async () => {
  const rows = Array.from({ length: 40 }, (_, i) => `| Person${i} | Team${i} |\n`).join("");
  const text = `| Name | Team |\n|---|---|\n${rows}`;
  const row = "| Person39 | Team39 |";
  const relations = [stated("Ann", "LEADS", "Acme", row), stated("Ann", "OWNS", "Acme", `|---|---|\n${row}`)];
  const g = graph({ llm: quoting({ relations }), llm_tasks: QUOTED });
  const sizes = { chunking: "markdown", chunk_size: 80, chunk_overlap: 0 } as const;
  const given = await g.insert.extract(text, { source_id: "note", ...sizes });
  const cited = given.relations.flatMap((r) => r.evidence.map((e) => [r.type, e.quote, e.start_offset, e.end_offset]));
  expect(cited).toEqual([["LEADS", row, text.indexOf(row), text.indexOf(row) + row.length]]);
});

it("held facts read the older facts once", async () => {
  const facts = Array.from({ length: 12 }, (_, i) => stated("Hub", "KNOWS", `P${i}`, `Hub knows P${i}`));
  const g = graph({ llm: quoting({ relations: facts }), llm_tasks: QUOTED });
  const first = await g.insert.text(facts.map((f) => f.quote).join(". "), { source_id: "note" });
  const found = first.relations.map((r) => r.id);
  const read = vi.spyOn(g.store, "getCurrentEdge");
  const held = facts.slice(1).map((fact) => ({ fact }) as unknown as HeldFact);
  const left = found.filter((id) => id !== relationId("thing:hub", "KNOWS", "thing:p0"));
  expect(await restatedByHeld(g.store, g.namespace, found, held)).toEqual(new Set(left));
  expect(read).toHaveBeenCalledTimes(12);
  read.mockRestore();
});

it("a held fact does not retire the same fact an older version stated", async () => {
  const works = stated("Ann", "WORKS_AT", "Acme", "Ann works at Acme");
  const replies = { relations: [works, stated("Ann", "LEADS", "Globex", "Ann leads Globex")] };
  const g = graph({ llm: quoting(replies), llm_tasks: QUOTED });
  const first = await g.insert.text("Ann works at Acme. Ann leads Globex.", { source_id: "note" });
  const [kept, gone] = ["WORKS_AT", "LEADS"].map((type) => first.relations.find((r) => r.type === type)!.id);
  const ends = { from_entity: "thing:ann", type: "WORKS_AT", to_entity: "thing:acme" };
  const ann = { type: "Thing", name: "Ann", properties: { shift: "late" } };
  const facts = { entities: [ann], relations: [{ ...ends, properties: { role: "cook" } }] };
  await g.insert.text("Ann works at Acme. Ann leads Globex.", { source_id: "note", facts });
  replies.relations = [{ ...works, quote: "Ann is employed by Acme" }];
  const second = await g.insert.text("Ann works at Acme.", { source_id: "note", replace_source: true });
  expect(second.held.map((h) => h.reason)).toEqual(["quote_not_found"]);
  expect(second.source_diff!.retired).toEqual([gone]);
  expect((await g.relations.list()).items.map((r) => [r.id, r.properties])).toEqual([[kept, { role: "cook" }]]);
  expect((await g.entities.get("thing:ann"))!.properties).toEqual({});
});

it.each([false, true])(
  "1566 a retry of a failed entities pass retires the Thing relation it left (replace %s)",
  async (replace) => {
    const llm = failingEntities();
    const g = graph({ llm, extraction: "llm" });
    const text = "Ann works at Acme.";
    const first = await g.insert.text(text, { source_id: "doc", replace_source: replace });
    expect(first.warnings.map((w) => w.code)).toEqual(["extraction_partial_failure"]);
    expect(await endpoints(g)).toEqual([["thing:ann", "WORKS_AT", "thing:acme"]]);
    llm.fail = false;
    const second = await g.insert.text(text, { source_id: "doc", replace_source: replace });
    expect(second.warnings.map((w) => w.code)).toEqual(["fact_retired_by_source"]);
    expect(await endpoints(g)).toEqual([["person:ann", "WORKS_AT", "company:acme"]]);
  },
);

it("a retry of a failed entities pass keeps a Thing another source states", async () => {
  const llm = failingEntities();
  const g = graph({ llm, extraction: "llm" });
  await g.insert.text("Ann works at Acme.", { source_id: "doc" });
  await g.insert.facts({ entities: [{ type: "Thing", name: "Ann" }] }, { source_id: "other" });
  llm.fail = false;
  await g.insert.text("Ann works at Acme.", { source_id: "doc" });
  expect((await g.entities.list()).items.map((e) => e.id).sort()).toEqual([
    "company:acme",
    "person:ann",
    "person:bo",
    "thing:ann",
  ]);
});

it("a retry of a failed entities pass keeps a Thing edited or considered since", async () => {
  const llm = failingEntities(true);
  const g = graph({ llm, extraction: "llm" });
  await g.insert.text("Ann works at Acme and knows Bo.", { source_id: "doc" });
  await g.entities.update("thing:ann", { properties: { team: "Core" } });
  await g.entities.create("Zed", "Team");
  await g.decisions.create("Pick a vendor", { outcome_entity: "team:zed", alternative_entities: ["thing:acme"] });
  llm.fail = false;
  await g.insert.text("Ann works at Acme and knows Bo.", { source_id: "doc" });
  const things = (await g.entities.list({ type: "Thing" })).items.map((e) => e.id).sort();
  expect(things).toEqual(["thing:acme", "thing:ann"]);
});

it("1566 a retry of a failed entities pass keeps what another version of the source states", async () => {
  const llm = failingEntities(true);
  const g = graph({ llm, extraction: "llm" });
  const facts = {
    entities: [
      { type: "Thing", name: "Ann" },
      { type: "Thing", name: "Acme" },
    ],
    relations: [{ from_entity: "thing:ann", type: "WORKS_AT", to_entity: "thing:acme" }],
  };
  await g.insert.text("Ann was at Acme.", { source_id: "doc", facts });
  await g.insert.text("Ann works at Acme and knows Bo.", { source_id: "doc" });
  llm.fail = false;
  const second = await g.insert.text("Ann works at Acme and knows Bo.", { source_id: "doc" });
  expect(second.warnings.map((w) => w.code)).toEqual(["fact_retired_by_source"]);
  expect(await endpoints(g)).toEqual([
    ["person:ann", "KNOWS", "person:bo"],
    ["person:ann", "WORKS_AT", "company:acme"],
    ["thing:ann", "WORKS_AT", "thing:acme"],
  ]);
});

const AMENDED_BY = {
  entities: [{ name: "Instrument" }, { name: "Organization" }],
  relations: [{ type: "AMENDED_BY", from: { types: ["Instrument"] }, to: { types: ["Instrument"] } }],
};

function amending(listed: unknown[], target: string): LLMClient {
  return client({}, {}, listed, [
    { from_name: "Safety Rules", type: "AMENDED_BY", to_name: target, properties: {}, event_time: null },
  ]);
}

async function amendments(g: ReturnType<typeof graph>): Promise<string[][]> {
  return (await g.relations.list()).items.map((r) => [r.from_entity, r.to_entity]);
}

it.each(["warn", "strict"] as const)(
  "1527 an endpoint the entity pass missed takes the one type its relation side allows (%s)",
  async (mode) => {
    const llm = amending([{ type: "Instrument", name: "Safety Rules", aliases: [] }], "First Order");
    const g = graph({ llm, extraction: "llm", schema: AMENDED_BY, schema_mode: mode });
    const result = await g.insert.text("The Safety Rules were amended by the First Order.");
    expect(result.warnings).toEqual([]);
    expect(await amendments(g)).toEqual([["instrument:safety-rules", "instrument:first-order"]]);
  },
);

it("1527 an endpoint named by a listed alias or a stored entity stays a Thing and folds into it", async () => {
  const listed = [
    { type: "Instrument", name: "Safety Rules", aliases: [] },
    { type: "Instrument", name: "Second Order", aliases: ["Order Two"] },
  ];
  const relations = ["First Order", "Order Two", "Third Order", "Cafe Order"].map((target) => ({
    from_name: "Safety Rules",
    type: "AMENDED_BY",
    to_name: target,
    properties: {},
    event_time: null,
  }));
  const g = graph({ llm: client({}, {}, listed, relations), extraction: "llm", schema: AMENDED_BY });
  const stored = ["Third Order", "Café Order"].map((name) => ({ type: "Organization", name }));
  await g.insert.facts({ entities: stored });
  const result = await g.insert.text("The Safety Rules were amended by three orders.");
  const codes = ["endpoint_type_violation", "entity_merged", "entity_merged"];
  expect(result.warnings.map((w) => w.code).sort()).toEqual(codes);
  expect((await amendments(g)).sort()).toEqual([
    ["instrument:safety-rules", "instrument:cafe-order"],
    ["instrument:safety-rules", "instrument:first-order"],
    ["instrument:safety-rules", "instrument:second-order"],
    ["instrument:safety-rules", "organization:third-order"],
  ]);
  expect(await g.entities.get("instrument:order-two")).toBeNull();
  expect(await g.entities.get("instrument:third-order")).toBeNull();
});

it.each(["", "   "])("339 drops empty extracted property %j", async (key) => {
  const g = graph({ llm: client({}, { [key]: "bad", since: 2020 }), extraction: "llm" });
  const result = await g.insert.text("A knows C.");
  expect(result.entities).toHaveLength(3);
  expect(result.relations.map((r) => r.properties)).toEqual([{ since: 2020 }]);
  expect(result.warnings).toHaveLength(1);
  expect(result.warnings[0]).toMatchObject({
    code: "extraction_partial_failure",
    message: "dropped an extracted relation property: properties keys cannot be empty or whitespace",
  });
});

class UpstreamError extends Error {
  override name = "UpstreamError";
}

async function judgedWrite(operation: string, reply: unknown): Promise<unknown> {
  const llm = client(reply);
  const generate = llm.generate.bind(llm);
  llm.generate = async (args) => {
    if (reply instanceof Error && "retired" in (args.output as unknown as { shape: object }).shape) throw reply;
    return generate(args);
  };
  const g = graph({ llm, extraction: "llm", contradiction: "llm" });
  await g.insert.facts({ entities, relations: [{ ...relation, to_entity: "t:b" }] });
  const before = (await g.relations.list()).items;
  const write =
    operation === "text"
      ? () => g.insert.text("A knows C.", { source_id: "new-source" })
      : operation === "create"
        ? () => g.relations.create("t:a", "KNOWS", "t:c")
        : () =>
            g.insert.facts(
              { entities: [{ type: "T", name: "D" }], relations: [relation] },
              { source_id: "new-source" },
            );
  const error = await write().catch((error: unknown) => error);
  expect((await g.relations.list()).items).toEqual(before);
  expect(await g.entities.get("t:d")).toBeNull();
  expect(await g.store.getNode(g.namespace, "Source", "new-source")).toBeNull();
  return error;
}

for (const operation of ["facts", "text", "create"]) {
  it.each([{ retired: "bad" }, { retired: [null] }])(
    `336 ${operation} rejects verdict %j before writes`,
    async (reply) => {
      expect(await judgedWrite(operation, reply)).toMatchObject({
        name: new ExtractionError("").name,
        code: "invalid_llm_output",
        field: "retired",
        hint: HINTS.invalid_llm_output,
        message: "LLM client returned an invalid contradiction verdict",
      });
    },
  );

  it.each([
    [new UpstreamError("upstream overloaded"), "UpstreamError: upstream overloaded"],
    [new DOMException("timed out", "TimeoutError"), "TimeoutError: timed out"],
  ])(`judge ${operation} codes LLM failure %s`, async (reply, reason) => {
    const error = await judgedWrite(operation, reply);
    expect(error).toBeInstanceOf(ExtractionError);
    expect(error).toMatchObject({
      code: "extraction_failed",
      field: undefined,
      hint: HINTS.extraction_failed,
      retryable: false,
      message: `LLM contradiction judge failed: ${reason}`,
      cause: reply,
    });
    const coded = new ExtractionError("LLM authentication failed for provider openai", { code: "llm_auth_failed" });
    expect(await judgedWrite(operation, coded)).toBe(coded);
  });
}

const BLANK_NAME = "dropped an extracted entity: entity name cannot be empty";
const BLANK_TYPE = "dropped an extracted entity: entity type cannot be empty";
const CONTROL_NAME = "dropped an extracted entity: entity name cannot contain control or surrogate characters";

const ann = { type: "Person", name: "Ann" };
const acme = { type: "Company", name: "Acme" };
const worksAt = { from_name: "Ann", type: "WORKS_AT", to_name: "Acme" };

it.each([
  [{ type: "Person", name: "" }, BLANK_NAME],
  [{ type: "Person", name: "   " }, BLANK_NAME],
  [{ type: "Company", name: "\t" }, BLANK_NAME],
])("333 invalid entity %j keeps the rest of the chunk typed", async (bad, message) => {
  const g = graph({ llm: client({}, {}, [ann, acme, bad], [worksAt]), extraction: "llm" });
  const result = await g.insert.text("Ann works at Acme.");
  const stored = Object.fromEntries((await g.entities.list()).items.map((e) => [e.id, e.type]));
  expect(stored).toEqual({ "person:ann": "Person", "company:acme": "Company" });
  expect(result.relations.map((r) => [r.from_entity, r.type, r.to_entity])).toEqual([
    ["person:ann", "WORKS_AT", "company:acme"],
  ]);
  expect(result.warnings.map((w) => [w.code, w.message])).toEqual([["extraction_partial_failure", message]]);
});

it.each([
  [{ type: " ", name: "Bob" }, { "thing:bob": "Thing" }, [BLANK_NAME, BLANK_TYPE]],
  [{ type: "Person", name: "Bob\u0007" }, {}, [BLANK_NAME, CONTROL_NAME, CONTROL_NAME]],
])("333 relation naming dropped entity %j follows the unknown name rule", async (bad, extra, messages) => {
  const relation = { from_name: "Ann", type: "KNOWS", to_name: bad.name };
  const g = graph({ llm: client({}, {}, [ann, { type: "Person", name: "" }, bad], [relation]), extraction: "llm" });
  const result = await g.insert.text("Ann knows Bob.");
  const stored = Object.fromEntries((await g.entities.list()).items.map((e) => [e.id, e.type]));
  expect(stored).toEqual({ "person:ann": "Person", ...extra });
  expect(result.relations.map((r) => r.to_entity)).toEqual(Object.keys(extra));
  expect(result.warnings.map((w) => w.message)).toEqual(messages);
});

it("333 chunk with only invalid entities still inserts", async () => {
  const bad = [
    { type: "Person", name: "" },
    { type: " ", name: "Ann" },
    { type: "Company", name: "  " },
    { type: "", name: "Cy" },
  ];
  const g = graph({ llm: client({}, {}, bad, [worksAt]), extraction: "llm" });
  const result = await g.insert.text("Ann works at Acme.");
  const stored = Object.fromEntries((await g.entities.list()).items.map((e) => [e.id, e.type]));
  expect(stored).toEqual({ "thing:ann": "Thing", "thing:acme": "Thing" });
  expect(result.warnings.map((w) => w.message)).toEqual([BLANK_NAME, BLANK_TYPE, BLANK_NAME, BLANK_TYPE]);
});

function rotating(): LLMClient & { calls: number } {
  let company = "";
  return {
    calls: 0,
    async generate({ output }) {
      const fields = (output as unknown as { shape: Record<string, unknown> }).shape;
      if ("entities" in fields) {
        company = ["Acme", "Globex", "Initech"][this.calls % 3]!;
        this.calls += 1;
        return {
          entities: [
            { type: "Person", name: "Ann" },
            { type: "Company", name: company },
          ],
        } as never;
      }
      if ("relations" in fields)
        return { relations: [{ from_name: "Ann", type: "WORKS_AT", to_name: company }] } as never;
      return { [Object.keys(fields)[0]!]: [] } as never;
    },
  };
}

async function employers(g: ReturnType<typeof graph>): Promise<string[]> {
  const items = (await g.relations.list({ type: "WORKS_AT" })).items;
  return items
    .filter((r) => r.is_current)
    .map((r) => r.to_entity)
    .sort();
}

it("1296 inserting the same text again skips extraction unless forced", async () => {
  const llm = rotating();
  const g = graph({ llm, extraction: "llm" });
  const text = "Ann works\nat a company.";
  const first = await g.insert.text(text, { source_id: "doc1" });
  const again = await g.insert.text(text.replaceAll("\n", "\r\n"), { source_id: "doc1", replace_source: true });
  expect([llm.calls, await employers(g)]).toEqual([1, ["company:acme"]]);
  expect([again.source_version, again.relations, again.entities]).toEqual([first.source_version, [], []]);
  expect(again.warnings.map((w) => [w.code, w.source_id])).toEqual([["source_unchanged", "doc1"]]);
  expect(again.source_diff).toEqual({ kept: [first.relations[0]!.id], added: [], retired: [] });
  expect(again.warnings[0]!.message).toContain(`'doc1' already holds this text as version ${first.source_version}`);
  expect((await g.insert.text(text, { source_id: "doc1", chunking: "markdown" })).relations).not.toEqual([]);
  expect(llm.calls).toBe(2);
  const forced = await g.insert.text(text, { source_id: "doc1", chunking: "markdown", force: true });
  expect([llm.calls, forced.relations.length > 0, forced.warnings]).toEqual([3, true, []]);
  await g.insert.text(text, { facts: { entities: [{ type: "Person", name: "Ann" }] }, source_id: "doc1" });
  expect(llm.calls).toBe(3);
  await expect(g.insert.text(text, { source_id: "doc1", force: "yes" as never })).rejects.toThrow("force");
});

it("unchanged replacement only looks up relation targets", async () => {
  const works = { id: "Relation:works", from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:acme" };
  const g = graph({ extractor: { extract: async () => ({ entities: [ann, acme], relations: [works] }) } });
  const text = "Ann works at Acme.";
  await g.insert.text(text, { source_id: "doc" });
  const read = vi.spyOn(g.store, "getCurrentEdge");
  try {
    const again = await g.insert.text(text, { source_id: "doc", replace_source: true });
    expect(again.source_diff?.kept).toEqual(["Relation:works"]);
    expect(read.mock.calls).toEqual([[g.namespace, "Relation:works"]]);
  } finally {
    read.mockRestore();
  }
});

it("1296 same text is extracted when its version is not the only current one to replace", async () => {
  const llm = rotating();
  const g = graph({ llm, extraction: "llm" });
  await g.insert.text("Ann works at a company.", { source_id: "doc1" });
  const firm = (await g.insert.text("Ann works at a firm.", { source_id: "doc1" })).relations[0]!.id;
  const skipped = await g.insert.text("Ann works at a company.", { source_id: "doc1" });
  expect([skipped.warnings[0]!.code, llm.calls]).toEqual(["source_unchanged", 2]);
  const result = await g.insert.text("Ann works at a company.", { source_id: "doc1", replace_source: true });
  expect([llm.calls, result.source_diff?.retired]).toEqual([3, [firm]]);
  expect(await employers(g)).toEqual(["company:acme", "company:initech"]);
  expect((await g.insert.text("Ann works at a company.", { source_id: "doc2" })).relations).not.toEqual([]);
  expect(llm.calls).toBe(4);
});

it("1296 same text with a new event_time or metadata is extracted again", async () => {
  const seen: unknown[] = [];
  const extractor: Extractor = {
    extract: async (document) => {
      seen.push(document.metadata);
      return {
        entities: [
          { type: "Person", name: "Ann" },
          { type: "Company", name: "Acme" },
        ],
        relations: [
          { from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:acme", properties: document.metadata },
        ],
      };
    },
  };
  const g = graph({ extractor });
  const text = "Ann works at Acme.";
  const works = async () =>
    (await g.relations.list({ type: "WORKS_AT" })).items
      .filter((r) => r.is_current)
      .map((r) => [r.event_time, r.properties]);
  await g.insert.text(text, { source_id: "doc1", event_time: "2020-01-01", metadata: { a: 1, b: [2] } });
  const same = await g.insert.text(text, {
    source_id: "doc1",
    event_time: new Date(Date.UTC(2020, 0, 1)),
    metadata: { b: [2], a: 1 },
  });
  expect([seen.length, same.warnings.map((w) => w.code)]).toEqual([1, ["source_unchanged"]]);
  const dated = await g.insert.text(text, { source_id: "doc1", event_time: "2024-06-01", metadata: { a: 1, b: [2] } });
  expect([seen.length, dated.warnings]).toEqual([2, []]);
  expect(await works()).toEqual([[new Date("2024-06-01T00:00:00Z"), { a: 1, b: [2] }]]);
  const tagged = await g.insert.text(text, { source_id: "doc1", event_time: "2020-01-01", metadata: { a: 3 } });
  expect([seen.at(-1), tagged.warnings]).toEqual([{ a: 3 }, []]);
  expect((await works()).map(([, properties]) => properties)).toEqual([{ a: 3, b: [2] }]);
  expect((await g.insert.text(text, { source_id: "doc1" })).relations).not.toEqual([]);
  expect(seen.length).toBe(4);
});

it("1556 reports extracted rows that clash on one relation id", async () => {
  const rows: [string, string, string, Record<string, unknown>, string | null][] = [
    ["A", "WORKS_AT", "B", {}, "2019"],
    ["A", "WORKS_AT", "B", {}, "2021-06-01"],
    ["A", "lives in", "C", { flag: true }, null],
    ["A", "LIVES_IN", "C", { flag: 1 }, null],
    ["A", "VISITED", "D", {}, "2020-01-01T00:00:00Z"],
    ["A", "VISITED", "D", { x: 1 }, "2020-01-01T05:30:00+05:30"],
    ["A", "VISITED", "D", { y: 2 }, "2020"],
    ["A", "VISITED", "D", {}, null],
    ["C", "KNOWS", "E", { since: 2020, constructor: "x" }, "2020"],
    ["C", "KNOWS", "E", { since: 2020, constructor: "x" }, "2020"],
    ["B", "PARTNERS_WITH", "E", { tier: "gold" }, null],
    ["B", "PARTNERS_WITH", "E", { tier: "gold" }, null],
    ["B", "PARTNERS_WITH", "E", { tier: "silver" }, null],
  ];
  const replies: Record<string, unknown> = {
    entities: { entities: [..."ABCDE"].map((name) => ({ type: "T", name, aliases: [] })) },
    relations: {
      relations: rows.map(([from_name, type, to_name, properties, event_time]) => ({
        from_name,
        type,
        to_name,
        properties,
        event_time,
      })),
    },
    preferences: { preferences: [] },
    decisions: {
      decisions: [{ title: "Visit D", actor_name: "A", steps: [{ from_name: "A", type: "VISITED", to_name: "D" }] }],
    },
  };
  const g = graph({ llm: scripted(replies), extraction: "llm" });
  const result = await g.insert.text("A worked at B, lives in C, visited D; C knows E; B partners with E.");
  const advice = "and were stored as one; give each row its own id to keep them apart";
  const clashes: [number, string, string, string][] = [
    [2, "t:a", "WORKS_AT", "t:b"],
    [2, "t:a", "LIVES_IN", "t:c"],
    [3, "t:b", "PARTNERS_WITH", "t:e"],
  ];
  expect(result.warnings.map((w) => [w.code, w.message])).toEqual(
    clashes.map(([n, a, t, b]) => [
      "rows_folded",
      `${n} relation rows share id '${ids.relationId(a, t, b)}' ${advice}`,
    ]),
  );
  const stored = new Map((await g.relations.list()).items.map((r) => [`${r.type} ${r.to_entity}`, r]));
  expect(Object.fromEntries([...stored].map(([key, r]) => [key, r.properties]))).toEqual({
    "WORKS_AT t:b": {},
    "LIVES_IN t:c": { flag: 1 },
    "VISITED t:d": { x: 1, y: 2 },
    "KNOWS t:e": { since: 2020, constructor: "x" },
    "PARTNERS_WITH t:e": { tier: "silver" },
  });
  expect(["WORKS_AT t:b", "VISITED t:d"].map((key) => stored.get(key)?.event_time?.toISOString())).toEqual([
    "2021-06-01T00:00:00.000Z",
    "2020-01-01T00:00:00.000Z",
  ]);
});

it("1556 names the stored id when extracted rows clash through schema aliases", async () => {
  const schema = {
    entities: [{ name: "Person" }, { name: "Organization", aliases: ["Company"] }],
    relations: [{ type: "WORKS_AT", aliases: ["EMPLOYED_BY"] }],
  };
  const rows: [string, string, Record<string, unknown>, string | null][] = [
    ["Ann", "WORKS_AT", { role: "engineer" }, null],
    ["Ann", "EMPLOYED_BY", { role: "cto" }, null],
    ["Bob", "WORKS_AT", {}, "2024-01-01T00:00:00.000001Z"],
    ["Bob", "WORKS_AT", {}, "2024-01-01T00:00:00.000002Z"],
    ["Cy", "EMPLOYED_BY", { a: 1 }, null],
    ["Cy", "WORKS_AT", { b: 2 }, null],
  ];
  const replies: Record<string, unknown> = {
    entities: {
      entities: [
        ...["Ann", "Bob", "Cy"].map((name) => ({ type: "Person", name, aliases: [] })),
        { type: "Company", name: "Acme", aliases: [] },
      ],
    },
    relations: {
      relations: rows.map(([from_name, type, properties, event_time]) => ({
        from_name,
        type,
        to_name: "Acme",
        properties,
        event_time,
      })),
    },
    preferences: { preferences: [] },
    decisions: { decisions: [] },
  };
  const g = graph({ llm: scripted(replies), extraction: "llm", schema });
  const result = await g.insert.text("Ann, Bob and Cy work at Acme.");
  const advice = "and were stored as one; give each row its own id to keep them apart";
  expect(result.warnings.map((w) => [w.code, w.message])).toEqual(
    ["ann", "bob"].map((n) => [
      "rows_folded",
      `2 relation rows share id '${ids.relationId(`person:${n}`, "WORKS_AT", "organization:acme")}' ${advice}`,
    ]),
  );
  const stored = new Map((await g.relations.list()).items.map((r) => [r.from_entity, r]));
  expect(Object.fromEntries([...stored].map(([eid, r]) => [eid, [r.type, r.to_entity, r.properties]]))).toEqual({
    "person:ann": ["WORKS_AT", "organization:acme", { role: "cto" }],
    "person:bob": ["WORKS_AT", "organization:acme", {}],
    "person:cy": ["WORKS_AT", "organization:acme", { a: 1, b: 2 }],
  });
  expect(toIso(stored.get("person:bob")?.event_time)).toBe("2024-01-01T00:00:00.000002+00:00");
});

function scripted(replies: Record<string, unknown>): LLMClient {
  return {
    async generate({ output }) {
      const fields = (output as unknown as { shape: Record<string, unknown> }).shape;
      const kind = Object.keys(replies).find((key) => key in fields)!;
      return replies[kind] as never;
    },
  };
}

it("1284 a failed extraction call is logged", async () => {
  const base = client({});
  const llm: LLMClient = {
    async generate(args) {
      if ("relations" in (args.output as unknown as { shape: object }).shape) {
        throw new Error("relations call timed out");
      }
      return base.generate(args);
    },
  };
  const logged: string[] = [];
  const previous = setLogger((message, level) => {
    if (level === "warning") logged.push(message);
  });
  try {
    const result = await graph({ llm, extraction: "llm" }).insert.text("A knows C.", { source_id: "logged" });
    const message = "relations extraction failed on chunk 0: Error: relations call timed out";
    expect(result.warnings.map((w) => [w.code, w.message])).toEqual([["extraction_partial_failure", message]]);
    expect(logged).toEqual([`extraction_partial_failure: ${message}`]);
  } finally {
    setLogger(previous);
  }
});
