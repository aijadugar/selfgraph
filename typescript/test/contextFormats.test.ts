import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type ContextEvidence,
  type ContextRecord,
  countTokens,
  DEFAULT_SETTINGS,
  type RetrieveOptions,
} from "../src/index.js";
import { callTool, close, configure } from "../src/mcp.js";
import { buildCli, forEachStore, freshGraphs, runCli, tempDir, tempKuzu } from "./helpers.js";

const unplaced = ({ metadata: _m, start_offset: _s, end_offset: _e, score: _r, ...rest }: ContextRecord) => rest;
const place = (r: ContextRecord) => [r.metadata, r.start_offset, r.end_offset, r.score];

await forEachStore("context formats", (spec) => {
  const open = freshGraphs(spec, "context_formats");
  it("marks relations over a max_count as conflicts at read time", async () => {
    const graph = open({
      schema: {
        entities: [{ name: "Person" }, { name: "Company" }],
        relations: [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 } }],
      },
      contradiction: "warn",
    });
    await graph.insert.facts({
      entities: [
        { type: "Person", name: "Ann" },
        ...["Acme", "Globex", "Initech"].map((name) => ({ type: "Company", name })),
      ],
    });
    const ids: string[] = [];
    for (const [company, year] of [
      ["acme", 2020],
      ["globex", 2022],
      ["initech", 2024],
    ] as const) {
      const options = { event_time: `${year}-01-01T00:00:00Z` };
      ids.push((await graph.relations.create("person:ann", "WORKS_AT", `company:${company}`, options)).id);
    }
    const [acme, globex, initech] = ids as [string, string, string];
    await graph.relations.delete(initech);
    const expected = [{ endpoint: "person:ann", side: "from", type: "WORKS_AT", relations: [acme, globex].sort() }];

    const prompt = await graph.retrieve("where does Ann work");
    expect(prompt.context.split("\n").slice(0, 2)).toEqual([
      "GRAPH [conflict] [unsourced] | Ann -[WORKS_AT]-> Globex",
      "GRAPH [conflict] [unsourced] | Ann -[WORKS_AT]-> Acme",
    ]);
    expect(prompt.conflicts).toEqual(expected);
    const compact = await graph.retrieve("where does Ann work", { context_format: "compact" });
    expect(compact.context).toMatch(
      /^GRAPH \[conflict\] \[unsourced\] \| Ann -\[WORKS_AT\]-> Globex \|\| GRAPH \[conflict\] \[unsourced\] \| Ann -\[WORKS_AT\]-> Acme/,
    );
    const markdown = await graph.retrieve("where does Ann work", { context_format: "markdown" });
    expect(markdown.context.startsWith("- ` GRAPH [conflict] [unsourced] | Ann -[WORKS_AT]-> Globex `")).toBe(true);
    const json = await graph.retrieve("where does Ann work", { context_format: "json" });
    const records = JSON.parse(json.context) as { id: string; labels: string[] }[];
    expect(records.slice(0, 2).map((r) => [r.id, r.labels])).toEqual([
      [globex, ["conflict", "unsourced"]],
      [acme, ["conflict", "unsourced"]],
    ]);

    const cut = await graph.retrieve(null, { entity_ids: ["company:acme"], depth: 1, budget_tokens: 60 });
    expect(cut.subgraph.relations.map((r) => r.id)).toEqual([acme]);
    expect(cut.context.split("\n")[0]).toBe("GRAPH [conflict] [unsourced] | Ann -[WORKS_AT]-> Acme");
    expect(cut.conflicts).toEqual(expected);
    const before = await graph.retrieve("where does Ann work", { as_of: "2021-01-01T00:00:00Z" });
    expect([before.context.includes("[conflict]"), before.conflicts]).toEqual([false, []]);

    await graph.relations.create("person:ann", "WORKS_AT", "company:initech", { contradiction: "supersede" });
    const settled = await graph.retrieve("where does Ann work");
    expect([settled.context.includes("[conflict]"), settled.conflicts]).toEqual([false, []]);
  });

  it("renders entity aliases and properties within the budget", async () => {
    const graph = open();
    await graph.insert.facts({
      entities: [{ type: "Person", name: "Ann", aliases: ["Annie"], properties: { title: "CTO" } }],
    });
    const line = "Ann [Person] (aka Annie) {title=CTO}";
    expect((await graph.retrieve("what is Ann's title")).context).toBe(`GRAPH | ${line}`);
    const json = await graph.retrieve("what is Ann's title", { context_format: "json" });
    const entity = { kind: "entity", id: "person:ann", text: line, labels: [], n: null };
    expect(JSON.parse(json.context)).toEqual([{ ...entity, source_id: null, source_version: null, source_ids: [] }]);
    const tight = await graph.retrieve("what is Ann's title", { budget_tokens: 5 });
    expect(countTokens(tight.context)).toBeLessThanOrEqual(5);
    expect(tight.context_records).toEqual([]);
    const trimmed = await graph.retrieve("what is Ann's title", { budget_tokens: 16, context_format: "markdown" });
    expect([trimmed.context, trimmed.context_records, trimmed.reason]).toEqual(["", [], "no_visible_context"]);
  });

  it("sets the reason from the records in every format", async () => {
    const graph = open();
    const formats: RetrieveOptions["context_format"][] = ["prompt", "compact", "markdown", "json", () => "custom"];
    const reasons = (query: string, options: RetrieveOptions = {}) =>
      Promise.all(formats.map(async (f) => (await graph.retrieve(query, { ...options, context_format: f })).reason));
    expect(await reasons("who is ann")).toEqual(Array(5).fill("empty_graph"));
    await graph.entities.create("Ann", "Person");
    expect(await reasons("zzz")).toEqual(Array(5).fill("no_seeds_matched"));
    expect((await reasons("who is ann", { budget_tokens: 1 })).slice(0, 4)).toEqual(
      Array(4).fill("no_visible_context"),
    );
    expect(await reasons("who is ann")).toEqual(Array(5).fill(null));
  });

  it("keeps every built-in format within the budget", async () => {
    const graph = open();
    const people = Array.from({ length: 60 }, (_, i) => ({
      type: "Person",
      name: `Person ${i}`,
      properties: { title: "engineer" },
    }));
    await graph.insert.facts({
      entities: [{ type: "Company", name: "Acme" }, ...people],
      relations: people.map((_, i) => ({
        from_entity: `person:person-${i}`,
        type: "WORKS_AT",
        to_entity: "company:acme",
      })),
    });
    for (const budget of [100, 500]) {
      for (const format of ["prompt", "compact", "markdown", "json"] as const) {
        const result = await graph.retrieve("who works at Acme", {
          budget_tokens: budget,
          numbered: true,
          context_format: format,
        });
        expect(countTokens(result.context), `${format} ${budget}`).toBeLessThanOrEqual(budget);
        expect(result.evidence?.map((e) => e.n)).toEqual(result.context_records.map((r) => r.n));
        expect(result.context_records.length).toBeGreaterThan(0);
      }
      const structured = await graph.retrieve("who works at Acme", { budget_tokens: budget, context_format: "json" });
      expect(JSON.parse(structured.context)).toEqual(structured.context_records.map(unplaced));
      const nulls = structured.context_records.map(() => [null, null, null, null]);
      expect(structured.context_records.map(place)).toEqual(nulls);
    }
  });

  it("lets passages give way to facts in every built-in format", async () => {
    const graph = open();
    await graph.insert.facts({
      entities: [
        { type: "Person", name: "Ann Lee" },
        { type: "Company", name: "Acme" },
      ],
      relations: [{ id: "relation:works", from_entity: "person:ann-lee", type: "WORKS_AT", to_entity: "company:acme" }],
    });
    await graph.relations.certify("relation:works", { by: "reviewer" });
    for (let i = 0; i < 24; i++) {
      await graph.insert.text(`Ann Lee wrote note ${i} about the Acme office move.`, { source_id: `note-${i}` });
    }
    const counts: number[] = [];
    for (let budget = 600; budget <= 3000; budget += 300) {
      for (const context_format of ["prompt", "compact", "markdown", "json"] as const) {
        const { context, context_records: records } = await graph.retrieve("where does Ann Lee work", {
          budget_tokens: budget,
          context_format,
          numbered: 3,
        });
        expect(records.map((r) => r.id)).toContain("relation:works");
        expect(records.map((r) => r.n)).toEqual(records.map((_, i) => i + 3));
        expect(countTokens(context)).toBeLessThanOrEqual(budget);
        counts.push(records.filter((r) => r.kind === "passage").length);
      }
    }
    expect(Math.min(...counts)).toBeGreaterThanOrEqual(4);
    expect(Math.max(...counts)).toBe(24);
  });

  it("keeps the best seed record under a tight budget", async () => {
    const graph = open();
    const text =
      "NaviOS data is encrypted at rest with keys held in Orbitly's key vault. The security lead is Rashid Haddad, " +
      "who joined from Lumen Optics. Rashid Haddad runs the annual SOC 2 audit with the firm Aldermere Audit.";
    const others = [
      ["Company", "Orbitly"],
      ["Company", "Lumen Optics"],
      ["Company", "Aldermere Audit"],
      ["Certification", "SOC 2"],
      ["Software", "NaviOS"],
    ].map(([type, name]) => ({ type: type!, name: name! }));
    const links = [
      ["person:rashid-haddad", "WORKS_AT", "company:orbitly"],
      ["person:rashid-haddad", "FORMERLY_AT", "company:lumen-optics"],
      ["person:rashid-haddad", "RUNS_AUDIT", "certification:soc-2"],
      ["company:aldermere-audit", "AUDITS", "company:orbitly"],
      ["software:navios", "PROTECTED_BY", "certification:soc-2"],
    ];
    await graph.insert.text(text, {
      source_id: "security",
      facts: {
        entities: [{ type: "Person", name: "Rashid Haddad", properties: { title: "Security Lead" } }, ...others],
        relations: links.map(([from_entity, type, to_entity]) => ({ from_entity, type, to_entity })),
      },
    });
    const lines = (await graph.retrieve("who is the security lead", { budget_tokens: 120 })).context.split("\n");
    expect(lines[1]).toBe("GRAPH | Rashid Haddad [Person] {title=Security Lead}");
  });

  it("renders the same records and trust labels in every format", async () => {
    const graph = open();
    const names = ["Ada", ...Array.from({ length: 49 }, (_, i) => `Leaf ${i}`)];
    await graph.insert.facts({
      entities: ["Hub", ...names].map((name) => ({ type: "Thing", name })),
      relations: names.map((name, i) => ({
        id: `relation:has-${i}`,
        from_entity: "thing:hub",
        type: "HAS",
        to_entity: `thing:${name.toLowerCase()}`,
      })),
    });
    const relationId = "relation:has-0";
    await graph.relations.certify(relationId, { by: "reviewer" });
    const retrieve = (options: RetrieveOptions = {}) =>
      graph.retrieve(null, { entity_ids: ["thing:ada"], depth: 1, skip_hubs: true, numbered: 3, ...options });

    const prompt = await retrieve();
    expect(prompt.context).toBe(
      "GRAPH [certified] [unsourced] (via hub) #3 | Hub -[HAS]-> Ada\nGRAPH #4 | Ada [Thing]\nGRAPH #5 | Hub [Thing]",
    );
    expect((await retrieve({ context_format: "prompt" })).context).toBe(prompt.context);
    expect((await retrieve({ context_format: "compact" })).context).toBe(prompt.context.split("\n").join(" || "));
    expect((await retrieve({ context_format: "markdown" })).context).toBe(
      prompt.context
        .split("\n")
        .map((line) => `- \` ${line} \``)
        .join("\n"),
    );

    const structured = await retrieve({ context_format: "json" });
    const records = JSON.parse(structured.context);
    expect(records).toEqual(structured.context_records.map(unplaced));
    expect(structured.context_records.map(place)).toEqual(records.map(() => [null, null, null, null]));
    expect(structured.context_records).toEqual(prompt.context_records);
    expect(structured.evidence).toEqual(prompt.evidence);
    expect(records[0]).toEqual({
      kind: "relation",
      id: relationId,
      text: "Hub -[HAS]-> Ada",
      labels: ["certified", "unsourced", "via_hub"],
      n: 3,
      source_id: null,
      source_version: null,
      source_ids: [],
    });
    expect(
      (
        await retrieve({
          context_format: ({ subgraph, records }) => `${subgraph.relations[0]!.id}:${records[0]!.labels.join(",")}`,
        })
      ).context,
    ).toBe(`${relationId}:certified,unsourced,via_hub`);
    expect(JSON.parse((await retrieve({ context_format: "json", budget_tokens: 1 })).context)).toEqual([]);
    for (const format of ["xml", () => 42]) {
      await expect(retrieve({ context_format: format as never })).rejects.toMatchObject({ field: "context_format" });
    }
  });

  it("marks records with no evidence as unsourced", async () => {
    const graph = open();
    const board = [
      { id: "hypothesis:leak", type: "Hypothesis", name: "cache leak" },
      { id: "observation:heap", type: "Observation", name: "heap dump" },
      { id: "observation:gc", type: "Observation", name: "gc pauses" },
    ];
    const heap = { from_entity: "observation:heap", type: "SUPPORTS", to_entity: "hypothesis:leak" };
    const gc = { from_entity: "observation:gc", type: "SUPPORTS", to_entity: "hypothesis:leak" };
    const preference = { subject_entity: "observation:gc", key: "cause", value_entity: "hypothesis:leak" };
    const decision = { title: "Cap the cache", outcome_entity: "hypothesis:leak" };
    const evidence = [{ source_id: "obs:heap", quote: "LRU cache holding 3.1 GB" }];
    await graph.insert.facts({ entities: board, relations: [{ ...heap, evidence }] });
    await graph.insert.facts({ relations: [gc], preferences: [preference], decisions: [decision] });
    const marks = (result: { context_records: ContextRecord[] }) =>
      result.context_records
        .filter((r) => r.kind !== "passage" && r.kind !== "entity")
        .map((r) => [r.kind, r.labels, r.source_ids]);

    const unsourced = [
      ["preference", ["unsourced"], []],
      ["decision", ["unsourced"], []],
    ];
    const now = await graph.retrieve("cache leak");
    expect(now.context.split("\n").slice(0, 4)).toEqual([
      "GRAPH | heap dump -[SUPPORTS]-> cache leak",
      "GRAPH [unsourced] | gc pauses -[SUPPORTS]-> cache leak",
      "GRAPH [unsourced] | gc pauses prefers cache leak (cause)",
      "GRAPH [unsourced] | Decision: Cap the cache; outcome cache leak",
    ]);
    expect(marks(now)).toEqual([["relation", [], ["obs:heap"]], ["relation", ["unsourced"], []], ...unsourced]);
    const compact = await graph.retrieve("cache leak", { context_format: "compact" });
    expect(
      compact.context.startsWith(
        "GRAPH | heap dump -[SUPPORTS]-> cache leak || GRAPH [unsourced] | gc pauses -[SUPPORTS]-> cache leak",
      ),
    ).toBe(true);
    const json = await graph.retrieve("cache leak", { context_format: "json" });
    const records = JSON.parse(json.context) as ContextRecord[];
    expect(records.filter((r) => r.kind === "relation").map((r) => r.labels)).toEqual([[], ["unsourced"]]);

    const learned = new Date();
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    const facts = { relations: [{ ...gc, evidence: [{ quote: "The gc pauses grow with the cache." }] }] };
    await graph.insert.text("The gc pauses grow with the cache.", {
      source_id: "obs:gc",
      facts: { ...facts, preferences: [preference], decisions: [decision] },
    });
    const then = await graph.retrieve("cache leak", { known_at: learned });
    expect(marks(then)).toEqual([["relation", [], ["obs:heap"]], ["relation", ["unsourced"], []], ...unsourced]);
    expect(marks(await graph.retrieve("cache leak")).map(([, labels]) => labels)).toEqual([[], [], [], []]);
  });

  it("gives context records and evidence their sources", async () => {
    const graph = open();
    const ann = { type: "Person", name: "Ann Lee" };
    const globex = { type: "Company", name: "Globex" };
    const facts = {
      entities: [ann, globex],
      relations: [{ from_entity: "person:ann-lee", type: "WORKS_AT", to_entity: "company:globex" }],
    };
    await graph.insert.text("Ann Lee works at Globex.", { source_id: "notes/b.md", facts });
    const inserted = await graph.insert.text("Ann Lee joined Globex in March.", { source_id: "notes/a.md", facts });
    const rid = inserted.relations[0]!.id;
    const before = new Date().toISOString();
    await graph.insert.text("Ann Lee left.", {
      source_id: "notes/b.md",
      facts: { entities: [ann] },
      replace_source: true,
    });
    const sources = (result: { context_records: ContextRecord[] }) =>
      new Map(result.context_records.map((r) => [r.id, [r.source_id, r.source_version, r.source_ids]]));

    const now = await graph.retrieve("Ann Lee Globex", { numbered: true });
    const passages = now.context_records.filter((r) => r.kind === "passage");
    expect(Object.fromEntries(passages.map((r) => [r.text, r.source_ids]))).toEqual({
      "Ann Lee joined Globex in March.": ["notes/a.md"],
      "Ann Lee left.": ["notes/b.md"],
    });
    for (const r of passages) {
      expect([r.source_id, r.source_version]).toEqual([r.source_ids[0], r.id.slice(0, r.id.lastIndexOf(":chunk:"))]);
    }
    const found = sources(now);
    expect(found.get(rid)).toEqual(["notes/a.md", null, ["notes/a.md"]]);
    expect(found.get("person:ann-lee")).toEqual(["notes/a.md", null, ["notes/a.md", "notes/b.md"]]);
    expect(found.get("company:globex")).toEqual(["notes/a.md", null, ["notes/a.md"]]);
    expect(now.evidence).toEqual(now.context_records.map(({ score: _, ...rest }) => rest));

    const earlier = await graph.retrieve("Ann Lee Globex", { as_of: before });
    expect(sources(earlier).get(rid)).toEqual(["notes/a.md", null, ["notes/a.md", "notes/b.md"]]);
    const structured = await graph.retrieve("Ann Lee Globex", { context_format: "json" });
    expect(JSON.parse(structured.context)).toEqual(structured.context_records.map(unplaced));
  });

  it("gives passages their source metadata and offsets and keeps labels on evidence", async () => {
    const graph = open();
    const facts = {
      entities: [
        { type: "Person", name: "Ann" },
        { type: "Company", name: "Acme" },
      ],
      relations: [{ from_entity: "person:ann", type: "RUNS", to_entity: "company:acme" }],
    };
    const url = { url: "https://example.com/1" };
    const text = "Ann runs Acme.";
    const stored = await graph.insert.text(text, { source_id: "note-1", metadata: url, facts });
    await graph.relations.certify(stored.relations[0]!.id, { by: "ops" });
    const found = await graph.retrieve("who runs Acme", { numbered: true });
    const passage = found.context_records.find((r) => r.kind === "passage")!;
    expect([passage.metadata, text.slice(passage.start_offset!, passage.end_offset!)]).toEqual([url, text]);
    const relation = found.context_records.find((r) => r.kind === "relation")!;
    expect([relation.labels, relation.metadata, relation.start_offset]).toEqual([["certified"], null, null]);
    expect(found.evidence!.map((e) => [e.id, e.labels])).toEqual(found.context_records.map((r) => [r.id, r.labels]));
    expect(found.evidence!.find((e) => e.kind === "passage")!.metadata).toEqual(url);
  });
});

beforeAll(buildCli);
afterAll(close);

it("selects the context format through the CLI and MCP", async () => {
  const file = join(tempDir("sg-context-cli-"), "graph.kuzu");
  const cli = (args: string[]) =>
    runCli(["--store", "kuzu", "--uri", file, "retrieve", "unknown", ...args], {
      env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined },
    });
  expect(cli(["--context-format", "json", "--context-only"])).toMatchObject({ code: 0, out: [] });
  expect(cli(["--context-format", "xml"])).toMatchObject({
    code: 2,
    err: expect.stringContaining("--context-format got 'xml'; choose from prompt, compact, markdown, json"),
  });
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri: tempKuzu("sg-context-mcp-"), namespace: "context_mcp" });
  const found = await callTool("retrieve", { query: "unknown", context_format: "json" });
  expect(found).toMatchObject({ isError: false, result: { context: "[]" } });
});

it("gives numbered evidence its metadata, offsets, and labels through MCP", async () => {
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri: tempKuzu("sg-place-mcp-"), namespace: "place_mcp" });
  const url = { url: "https://example.com/1" };
  await callTool("insert_text", { text: "Ann runs Acme.", source_id: "note-1", metadata: url });
  const found = await callTool("retrieve", { query: "who runs Acme", numbered: true });
  const evidence = (found.result as { evidence: ContextEvidence[] }).evidence;
  const first = evidence.find((e) => e.kind === "passage")!;
  expect([first.metadata, first.start_offset, first.end_offset]).toEqual([url, 0, 14]);
  expect(evidence.every((e) => Array.isArray(e.labels))).toBe(true);
});

it("lists the sources of numbered evidence through MCP", async () => {
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri: tempKuzu("sg-sources-mcp-"), namespace: "sources_mcp" });
  await callTool("insert_text", { text: "Ann Lee joined Globex in March.", source_id: "notes/a.md" });
  const found = await callTool("retrieve", { query: "Ann Lee Globex", numbered: true });
  const evidence = (found.result as { evidence: ContextEvidence[] }).evidence;
  expect(new Set(evidence.map((e) => e.source_id))).toEqual(new Set(["notes/a.md"]));
  expect(evidence[0]!.source_version).toBe(evidence[0]!.id.slice(0, evidence[0]!.id.lastIndexOf(":chunk:")));
});
