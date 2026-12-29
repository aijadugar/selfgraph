import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { rerankTier } from "../src/access.js";
import { surfaceHint } from "../src/errors.js";
import {
  type Embedder,
  type FactsInput,
  type LLMClient,
  type RelationInput,
  type Reranker,
  type RetrieveOptions,
  SelfGraph,
  type SelfGraphOptions,
} from "../src/index.js";
import { callTool, close, configure } from "../src/mcp.js";
import { DEFAULT_SETTINGS } from "../src/runtime.js";
import { buildCli, forEachStore, freshGraphs, runCli, type StoreSpec, tempDir, tempKuzu } from "./helpers.js";

const LINKS = [
  ["WORKS_AT", "company:acme"],
  ["LIVES_IN", "city:paris"],
  ["LIKES", "fruit:mango"],
];
const PLACES = [
  { type: "Person", name: "Ann" },
  { type: "Company", name: "Acme" },
  { type: "City", name: "Paris" },
  { type: "Fruit", name: "Mango" },
];
const LEXICAL = [
  "GRAPH [unsourced] | Ann -[LIVES_IN]-> Paris",
  "GRAPH | Paris [City]",
  "GRAPH | Ann [Person]",
  "GRAPH [unsourced] | Ann -[WORKS_AT]-> Acme",
  "GRAPH [unsourced] | Ann -[LIKES]-> Mango",
  "GRAPH | Acme [Company]",
  "GRAPH | Mango [Fruit]",
];

const NOTES = [
  "Ann leads the Paris office.",
  "Ann leads the Paris office now.",
  "Today Ann leads the Paris office.",
  "Ann joined from Oslo in May.",
];
const VARIED = [NOTES[0], NOTES[3], NOTES[1], NOTES[2]];

const LIVES_IN = { type: "LIVES_IN", from: { types: ["Person"], max_count: 1 }, to: { types: ["City"] } };
const MOVES: SelfGraphOptions = { schema: { relations: [LIVES_IN] }, contradiction: "supersede" };
const WHERE = "Where does Ann live?";
const lives = (city: string, year: number, fields: Partial<RelationInput> = {}) => ({
  entities: [
    { type: "Person", name: "Ann" },
    { type: "City", name: city },
  ],
  relations: [
    {
      from_entity: "person:ann",
      type: "LIVES_IN",
      to_entity: `city:${city.toLowerCase()}`,
      event_time: `${year}-03-01`,
      ...fields,
    },
  ],
});
const pause = (): Promise<void> => new Promise((done) => setTimeout(done, 10));

const quoted = async (g: SelfGraph, query: string | null = WHERE, options: RetrieveOptions = {}) =>
  (await g.retrieve(query, options)).context_records
    .filter((r) => r.kind === "passage")
    .map((r) => [r.source_id, r.labels]);
const picked = async (g: SelfGraph, options: RetrieveOptions = {}) =>
  (await g.retrieve("Billing database", options)).context_records.filter((r) => r.kind === "decision").map((r) => r.id);

const judge: LLMClient = { generate: async <T>(args: { output: { parse(v: unknown): T } }) => args.output.parse({}) };

class FakeEmbedder implements Embedder {
  readonly calls: string[][] = [];

  async embed(texts: string[]): Promise<number[][]> {
    this.calls.push([...texts]);
    return texts.map((t) => [t.toLowerCase().split("mango").length - 1, 1]);
  }
}

const reranker = (scores: number[] | null = null): Reranker => ({
  score: async (_query, texts) => scores ?? texts.map((t) => t.length),
});
const body = (line: string): string => line.slice(line.indexOf(" | ") + 3);

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "rerank");
  const places = async (options: SelfGraphOptions = {}): Promise<SelfGraph> => {
    const g = open(options);
    await g.insert.facts({ entities: PLACES });
    await g.insert.facts({
      relations: LINKS.map(([t, e]) => ({ from_entity: "person:ann", type: t!, to_entity: e! })),
    });
    return g;
  };

  const moves = async (...cities: string[]): Promise<SelfGraph> => {
    const g = open(MOVES);
    for (const [i, city] of cities.entries()) {
      const last = i === cities.length - 1;
      const text = last ? `In the spring Ann moved to ${city} for a new job.` : `Ann lives in ${city}.`;
      const facts = lives(city, 2010 + i);
      await g.insert.text(text, { source_id: city, event_time: `${2010 + i}-03-01`, facts });
    }
    return g;
  };

  const billing = async (reversed: number): Promise<SelfGraph> => {
    const g = open();
    await g.insert.facts({ entities: [{ type: "Service", name: "Billing" }] });
    const outcome_entity = "service:billing";
    const summary = "picked for cost and speed after long talks in the team";
    for (let i = 0; i < reversed; i++) {
      const fields = { id: `decision:${i}`, outcome_entity, status: "reversed" as const, summary };
      await g.decisions.create(`Run Billing on database option ${i}`, fields);
    }
    await g.decisions.create("Run Billing on CockroachDB", { id: "decision:9", outcome_entity });
    return g;
  };

  it("levels pick the rerank tier and the cap lowers it", async () => {
    expect(open({ level: "light" }).tiers.rerank).toBe("off");
    expect(open({ level: "max", llm: judge }).tiers.rerank).toBe("lexical");
    expect(open({ level: "max", llm: judge, embedder: new FakeEmbedder() }).tiers.rerank).toBe("embeddings");
    const capped = open({ max_tier: "balanced", embedder: new FakeEmbedder(), rerank: "embeddings" });
    expect(capped.tiers.rerank).toBe("lexical");
    expect(open({ reranker: reranker() }).tiers.rerank).toBe("custom");
    expect(open({ reranker: reranker(), rerank: "lexical" }).tiers.rerank).toBe("lexical");
    expect(() => open({ rerank: "embeddings" })).toThrow(/rerank 'embeddings' needs an embedder/);
    expect(() => open({ reranker: {} as Reranker })).toThrow("reranker must have a score method, got object");
    await expect(open().retrieve("Ann", { rerank: "best" as "off" })).rejects.toThrow(
      "rerank must be one of off, lexical, embeddings, got 'best'",
    );
  });

  it("numbers and evidence follow the reranked order", async () => {
    const cited = await (await places()).retrieve("Ann Paris", { rerank: "lexical", numbered: true });
    expect(cited.evidence!.map((e) => e.n)).toEqual(LEXICAL.map((_, i) => i + 1));
    expect(cited.evidence!.map((e) => e.text)).toEqual(LEXICAL.map(body));
    expect(cited.context.split("\n").slice(0, 2)).toEqual([
      "GRAPH [unsourced] #1 | Ann -[LIVES_IN]-> Paris",
      "GRAPH #2 | Paris [City]",
    ]);
    expect([cited.evidence![1]!.kind, cited.evidence![1]!.id]).toEqual(["entity", "city:paris"]);
  });

  it("lexical reranks the context before the budget and keeps the subgraph", async () => {
    const g = await places();
    const off = await g.retrieve("Ann Paris");
    const ranked = await g.retrieve("Ann Paris", { rerank: "lexical" });
    expect(ranked.tiers.rerank).toBe("lexical");
    expect(ranked.context.split("\n")).toEqual(LEXICAL);
    expect(off.context.split("\n").sort()).toEqual([...LEXICAL].sort());
    expect([ranked.seeds, ranked.subgraph]).toEqual([off.seeds, off.subgraph]);
    const tight = (await g.retrieve("Ann Paris", { rerank: "lexical", budget_tokens: 22 })).context.split("\n");
    expect(tight).toEqual(LEXICAL.slice(0, tight.length));
    expect(tight).toContain("GRAPH | Paris [City]");
    expect((await g.retrieve("Ann Paris", { budget_tokens: 22 })).context).not.toContain("GRAPH | Paris [City]");
  });

  it("lexical rerank does not score the entity type label", async () => {
    const g = open();
    const firms = [0, 1, 2, 3, 4, 5].map((i) => `Firm${i}`);
    const entities = [
      { type: "Person", name: "Ann" },
      ...["Acme", ...firms].map((name) => ({ type: "Company", name })),
    ];
    const links = [["WORKS_AT", "Acme"], ...firms.map((n) => ["VISITED", n])];
    const relations = links.map(([type, n]) => ({
      from_entity: "person:ann",
      type: type!,
      to_entity: `company:${n!.toLowerCase()}`,
    }));
    await g.insert.facts({ entities, relations });
    const result = await g.retrieve("which company employs Ann", { rerank: "lexical", budget_tokens: 60 });
    expect(result.context).toContain("Ann -[WORKS_AT]-> Acme");
  });

  it.each(["off", "lexical"] as const)("diversity moves repeats down before the budget: %s", async (rerank) => {
    const g = open({ rerank, extractor: { extract: async () => ({ entities: [] }) } });
    for (const [i, text] of NOTES.entries()) await g.insert.text(text, { source_id: `note${i}` });
    const plain = await g.retrieve("Ann Paris office");
    expect(plain.context_records.map((r) => r.text)).toEqual(NOTES);
    const varied = await g.retrieve("Ann Paris office", { diversity: 0.8, numbered: true });
    expect(varied.evidence!.map((e) => e.text)).toEqual(VARIED);
    expect(varied.evidence!.map((e) => e.n)).toEqual([1, 2, 3, 4]);
    expect(varied.tiers).toEqual(plain.tiers);
    for (const [diversity, order] of [
      [0, NOTES],
      [0.8, VARIED],
    ] as const) {
      const tight = (await g.retrieve("Ann Paris office", { budget_tokens: 24, diversity })).context_records;
      expect(tight.map((r) => r.text).slice(0, 2)).toEqual(order.slice(0, 2));
      expect(tight.length).toBeLessThan(NOTES.length);
    }
  });

  it("gives context records the rerank score only when a tier ran", async () => {
    const g = await places({ reranker: reranker() });
    const ranked = (await g.retrieve("Ann", { numbered: true })).context_records;
    expect(ranked.map((r) => r.score)).toEqual(ranked.map((r) => r.text.length));
    for (const options of [{ rerank: "off" as const }, { rerank: "off" as const, diversity: 0.5 }]) {
      const records = (await g.retrieve("Ann", options)).context_records;
      expect(new Set(records.map((r) => r.score))).toEqual(new Set([null]));
    }
  });

  it("diversity scales reranker scores too far apart to subtract", async () => {
    const extractor = { extract: async () => ({ entities: [] }) };
    const g = open({ extractor, reranker: reranker([1e308, 9e307, 8e307, -1e308]) });
    for (const [i, text] of NOTES.entries()) await g.insert.text(text, { source_id: `note${i}` });
    const varied = await g.retrieve("Ann Paris office", { diversity: 0.8 });
    expect(varied.context_records.map((r) => r.text)).toEqual(VARIED);
  });

  it("diversity reorders graph records and keeps the subgraph", async () => {
    const g = await places();
    const plain = await g.retrieve("Ann Paris", { rerank: "lexical" });
    const varied = await g.retrieve("Ann Paris", { rerank: "lexical", diversity: 1 });
    expect(varied.context.split("\n").slice(0, 3)).toEqual([LEXICAL[0], LEXICAL[5], LEXICAL[6]]);
    expect(varied.context.split("\n").sort()).toEqual([...LEXICAL].sort());
    expect([varied.seeds, varied.subgraph]).toEqual([plain.seeds, plain.subgraph]);
  });

  it.each([
    [1.5, "between 0 and 1, got 1.5"],
    [-0.1, "between 0 and 1, got -0.1"],
    [Number.NaN, "a finite number"],
    [true, "a number, got bool"],
  ])("rejects a diversity of %s", async (diversity, problem) => {
    await expect(open().retrieve("Ann", { diversity: diversity as number })).rejects.toMatchObject({
      message: expect.stringContaining(`diversity must be ${problem}`),
      field: "diversity",
    });
  });

  it("marks a superseded passage and puts it last", async () => {
    const g = await moves("Hamburg", "Munich");
    const ordered = [
      ["Munich", []],
      ["Hamburg", ["superseded"]],
    ];
    const varied: RetrieveOptions[] = [{}, { rerank: "lexical" }, { diversity: 0.8 }, { strategy: "ppr" }];
    for (const options of varied) expect(await quoted(g, WHERE, options)).toEqual(ordered);
    expect(await quoted(g, null, { entity_ids: ["person:ann"] })).toEqual(ordered);
    for (const context_format of ["prompt", "compact", "markdown"] as const) {
      const { context } = await g.retrieve(WHERE, { context_format });
      const old = context.indexOf("SOURCE [superseded] | Ann lives in Hamburg.");
      expect(old).toBeGreaterThan(context.indexOf("SOURCE | In the spring"));
    }
    expect((await g.retrieve(WHERE, { budget_tokens: 25 })).context).not.toContain("Hamburg");
  });

  it("judges a passage at the time read", async () => {
    const g = open(MOVES);
    const insert = (city: string, year: number) =>
      g.insert.text(`Ann lives in ${city}.`, { source_id: city, event_time: `${year}`, facts: lives(city, year) });
    await insert("Hamburg", 2010);
    await pause();
    const known_at = new Date();
    await pause();
    await insert("Munich", 2012);
    expect(await quoted(g, WHERE, { as_of: "2011-06-01" })).toEqual([["Hamburg", []]]);
    expect(await quoted(g, WHERE, { known_at })).toEqual([["Hamburg", []]]);
    expect(await quoted(g, WHERE, { as_of: "2013-06-01" })).toEqual([
      ["Munich", []],
      ["Hamburg", ["superseded"]],
    ]);
  });

  it("lets a current copy of a superseded passage stand for it", async () => {
    const text = "Ann lives in Hamburg.";
    const likes = { from_entity: "person:ann", type: "LIKES", to_entity: "city:hamburg" };
    const { entities } = lives("Hamburg", 2010);
    for (const facts of [
      { entities, relations: [likes] },
      { entities: [], relations: [] },
    ]) {
      const g = await moves("Hamburg", "Munich");
      await g.insert.text(text, { source_id: "Zcopy", facts });
      expect(new Map((await quoted(g)) as [string, string[]][])).toEqual(
        new Map([
          ["Munich", []],
          ["Zcopy", []],
        ]),
      );
    }
  });

  it("quotes a current passage below many superseded ones first", async () => {
    const g = open(MOVES);
    for (let i = 0; i < 45; i++) {
      await g.insert.text(`ann live home ${i}`, { source_id: `old${i}`, facts: lives(`City ${i}`, 1950 + i) });
    }
    const late = "after many years by the sea, she and her two dogs left; ann has found a home in the hills at last.";
    await g.insert.text(late, { source_id: "now", facts: lives("Munich", 2012) });
    for (const options of [{}, { max_passages: 3 }, { rerank: "lexical" }] as const) {
      expect((await quoted(g, "ann live home", options))[0]).toEqual(["now", []]);
    }
    expect(await quoted(g, "ann live home")).toHaveLength(40);
  });

  it("lets a current copy under another section stand for a superseded passage", async () => {
    const g = open(MOVES);
    const long = "The house by the harbour has a small garden and a view of the ships. ".repeat(3);
    const options = { chunking: "markdown", chunk_size: 60, chunk_overlap: 0 } as const;
    const textOf = (name: string) => `# ${name}\n\n${long}\n\nAnn lives in Hamburg, near the old fish market.`;
    for (const source_id of ["One", "Two"]) {
      const facts = { entities: [{ type: "Person", name: "Ann" }] };
      await g.insert.text(textOf(source_id), { source_id, facts, ...options });
    }
    const chunks = await g.store.matchNodes(g.namespace, "Chunk", { limit: 1000 });
    const copies = chunks
      .filter((c) => (c.text as string).trim().startsWith("Ann lives"))
      .map((c) => [c.id as string, c.section as string] as const)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    expect(copies.map(([, section]) => section).sort()).toEqual(["One", "Two"]);
    const [home, source_id] = copies[0]!;
    const facts = lives("Hamburg", 2010, { evidence: [{ source_id, chunk_id: home }] });
    await g.insert.text(textOf(source_id), { source_id, facts, ...options });
    await g.insert.facts(lives("Munich", 2012));
    const { context_records: records } = await g.retrieve(WHERE);
    const found = records.filter((r) => r.text.includes("fish market")).map((r) => [r.id, r.labels]);
    expect(found).toEqual([[copies[1]![0], []]]);
  });

  const STATUS =
    "Status: on leave until further notice, so please ask the team lead about open work and send no new tasks here.";
  const HEATER =
    "The office heater is broken. The heater in the office stays cold, and a broken office heater is for the landlord.";
  const splitSources = async (g: SelfGraph, names: string[], line: string): Promise<void> => {
    const about =
      "The unit is on the second floor of the north building and has twelve desks, two meeting rooms and a kitchen.";
    const options = { chunking: "markdown", chunk_size: 40, chunk_overlap: 0, facts: {} } as const;
    for (const source_id of names) {
      await g.insert.text(`# ${source_id}\n\n${about}\n\n${line}`, { source_id, ...options });
    }
    const chunks = await g.store.matchNodes(g.namespace, "Chunk", { limit: 1000 });
    expect(chunks.filter((c) => (c.text as string).trim() === line)).toHaveLength(names.length);
  };

  it("quotes the same text under other sections, the section asked about first", async () => {
    const g = open();
    const people = ["Alice", "Bob", "Cy", "Dee", "Eva", "Finn", "Gus", "Hal"];
    await splitSources(g, people, STATUS);
    for (const name of people) {
      const { context_records: records } = await g.retrieve(`is ${name} on leave`);
      const found = records.filter((r) => r.text.includes("further notice")).map((r) => r.source_id);
      expect(found[0]).toBe(name);
      expect([...found].sort()).toEqual(people);
    }
  });

  it("gives a text repeated under many sections only the places other texts leave", async () => {
    const g = open();
    const units = Array.from({ length: 60 }, (_, i) => `Unit ${i}`);
    await splitSources(g, units, HEATER);
    const memos = ["memo0", "memo1", "memo2", "memo3"];
    for (const [i, source_id] of memos.entries()) {
      await g.insert.text(`Memo ${i} asks who repairs the office heater.`, { source_id, facts: {} });
    }
    for (const options of [
      {},
      { rerank: "lexical" },
      { diversity: 0.5 },
      { rerank: "lexical", diversity: 0.5 },
    ] as const) {
      for (const budget_tokens of [400, 3000]) {
        const found = await g.retrieve("is the office heater broken", { budget_tokens, ...options });
        const passages = found.context_records.filter((r) => r.kind === "passage");
        expect(passages.slice(0, 5).map((r) => r.source_id)).toEqual(expect.arrayContaining(memos));
        const repeated = passages.filter((r) => r.text.includes("stays cold"));
        expect(repeated).toHaveLength(passages.length - 4);
        expect(repeated.length).toBeGreaterThan(1);
      }
    }
  });

  it("reads the evidence and facts of a long superseded source once", async () => {
    const g = open(MOVES);
    const text = Array.from({ length: 80 }, (_, i) => `# Home ${i}\n\nAnn lives in Hamburg ${i}.`).join("\n\n");
    const insert = (facts: FactsInput) => g.insert.text(text, { source_id: "long", chunking: "markdown", facts });
    const { source_version } = await insert({ entities: [{ type: "Person", name: "Ann" }] });
    const evidence = Array.from({ length: 80 }, (_, i) => ({
      source_id: "long",
      chunk_id: `${source_version}:chunk:${i}`,
    }));
    await insert(lives("Hamburg", 2010, { evidence }));
    await g.insert.facts(lives("Munich", 2012));
    const reads: number[] = [];
    const match = g.store.matchNodes.bind(g.store);
    const spy = vi.spyOn(g.store, "matchNodes").mockImplementation(async (ns, label, options) => {
      const wanted = options?.any_of as Record<string, unknown> | undefined;
      if (label === "Evidence" && wanted?.source_version) reads.push(options?.skip ?? 0);
      return match(ns, label, options);
    });
    try {
      expect((await quoted(g)).map(([, labels]) => labels)).toEqual(Array(40).fill(["superseded"]));
    } finally {
      spy.mockRestore();
    }
    expect(reads.length).toBeGreaterThan(0);
    expect(new Set(reads).size).toBe(reads.length);
  });

  it("does not let superseded passages take the places of current ones", async () => {
    const g = await moves("Hamburg", "Berlin", "Paris", "Oslo", "Rome", "Madrid", "Lisbon", "Vienna", "Munich");
    for (const [limit, options] of [
      [6, { max_passages: 6 }],
      [9, {}],
    ] as const) {
      const found = await quoted(g, WHERE, options);
      expect(found[0]).toEqual(["Munich", []]);
      expect(found.slice(1).map(([, labels]) => labels)).toEqual(Array(limit - 1).fill(["superseded"]));
    }
  });

  it("does not mark a passage that backs anything current", async () => {
    const g = await moves("Hamburg", "Munich");
    const old = lives("Hamburg", 2010);
    const decisions = [{ title: "Ann picks the Hamburg flat", actor_entity: "person:ann" }];
    const relations = [...old.relations, { from_entity: "person:ann", type: "LIKES", to_entity: "city:hamburg" }];
    const { entities } = old;
    await g.insert.text("Ann lives in Hamburg and likes it.", { source_id: "both", facts: { ...old, decisions } });
    await g.insert.text("Ann lives in Hamburg, a city she likes.", {
      source_id: "liked",
      facts: { ...old, relations },
    });
    await g.insert.text("Ann lives by the sea.", { source_id: "plain", facts: { entities } });
    const marked = Object.fromEntries(await quoted(g));
    expect(marked).toEqual({ Munich: [], both: [], liked: [], plain: [], Hamburg: ["superseded"] });
  });

  it("marks only the chunk of a long source a superseded fact names", async () => {
    const g = open(MOVES);
    const text = (home: string, work: string) =>
      `# Home\n\nAnn lives in Hamburg${home}.\n\n# Work\n\nAnn lives for her work${work}.`;
    const insert = (body: string, source_id: string, facts: FactsInput) =>
      g.insert.text(body, { source_id, chunking: "markdown", facts });
    await insert(text("", ""), "unplaced", lives("Hamburg", 2010));
    const placed = text(" by the lake", " there");
    const stored = await insert(placed, "placed", { entities: [{ type: "Person", name: "Ann" }] });
    const home = `${stored.source_version}:chunk:0`;
    const evidence = [{ source_id: "placed", chunk_id: home }];
    await insert(placed, "placed", lives("Hamburg", 2010, { evidence }));
    await g.insert.facts(lives("Munich", 2012));
    const records = (await g.retrieve(WHERE)).context_records;
    expect(records.filter((r) => r.kind === "passage")).toHaveLength(4);
    expect(records.filter((r) => r.labels.includes("superseded")).map((r) => r.id)).toEqual([home]);
  });

  it("puts reversed decisions after the others at the same distance", async () => {
    const g = await billing(4);
    const varied: RetrieveOptions[] = [{}, { rerank: "lexical" }, { diversity: 0.8 }];
    for (const options of [...varied, { rerank: "lexical" as const, diversity: 0.8 }]) {
      const order = ["decision:9", "decision:0", "decision:1", "decision:2", "decision:3"];
      expect(await picked(g, options)).toEqual(order);
      expect((await picked(g, { ...options, budget_tokens: 150 }))[0]).toBe("decision:9");
    }
    const one = await g.retrieve("Billing", { max_nodes: 1 });
    expect(one.subgraph.decisions.map((d) => d.id)).toEqual(["decision:9"]);
  });

  it("keeps a nearer reversed decision ahead of a farther one", async () => {
    const g = await billing(1);
    await g.insert.facts({ entities: [{ type: "Tool", name: "Kafka" }] });
    await g.relations.create("service:billing", "USES", "tool:kafka");
    await g.decisions.create("Keep Kafka", { id: "decision:far", outcome_entity: "tool:kafka" });
    expect(await picked(g)).toEqual(["decision:9", "decision:0", "decision:far"]);
  });

  it("ranks a decision reversed later by its status then", async () => {
    const g = open();
    await g.insert.facts({ entities: [{ type: "Service", name: "Billing" }] });
    const outcome_entity = "service:billing";
    await g.decisions.create("Run Billing on MySQL", { id: "decision:1", outcome_entity });
    await g.decisions.create("Run Billing on Postgres", { id: "decision:2", outcome_entity });
    await g.decisions.create("Freeze the database budget", { id: "decision:3" });
    await pause();
    const as_of = new Date();
    await pause();
    for (const i of [1, 3]) await g.decisions.update(`decision:${i}`, { status: "reversed" });
    expect(await picked(g)).toEqual(["decision:2", "decision:1", "decision:3"]);
    const past = (await g.retrieve("Billing database", { as_of })).context_records;
    expect(past.filter((r) => r.kind === "decision").map((r) => [r.id, r.labels])).toEqual(
      [1, 2, 3].map((i) => [`decision:${i}`, ["unsourced"]]),
    );
  });

  it("embeddings keep a superseded passage last and score a current copy of one", async () => {
    const embed = async (texts: string[]) => texts.map((t) => (t.includes("Hamburg") || t === WHERE ? [1, 0] : [0, 1]));
    const g = await moves("Hamburg", "Munich");
    const reranked = async () => {
      const graph = new SelfGraph(g.store, { namespace: g.namespace, embedder: { embed } });
      const { context_records: records } = await graph.retrieve(WHERE, { rerank: "embeddings" });
      return records.filter((r) => r.kind === "passage").map((r) => [r.source_id, r.labels, r.score]);
    };
    expect(await reranked()).toEqual([
      ["Munich", [], 0],
      ["Hamburg", ["superseded"], 1],
    ]);
    await g.insert.text("Ann lives in Hamburg.", { source_id: "Zcopy", facts: {} });
    for (let i = 0; i < 30; i++) await g.insert.text(`${WHERE} ${i}`, { source_id: `asked-${i}`, facts: {} });
    expect(await reranked()).toContainEqual(["Zcopy", [], 1]);
    for (let i = 0; i < 45; i++) {
      await g.insert.text(`ann live home ${i}`, { source_id: `old${i}`, facts: lives(`City ${i}`, 1950 + i) });
    }
    const now = "so ann, at last, has a home of her own up there.";
    await g.insert.text(now, { source_id: "now", facts: lives("Oslo", 2020) });
    const graph = new SelfGraph(g.store, { namespace: g.namespace, embedder: { embed } });
    const { context_records: found } = await graph.retrieve("ann live home", {
      rerank: "embeddings",
      max_passages: 45,
    });
    expect(found.find((r) => r.source_id === "now")).toMatchObject({ labels: [], score: 1 });
    for (const stale of ["One", "Two"]) {
      const g = open(MOVES);
      const calls: string[][] = [];
      const embedder = {
        embed: async (texts: string[]) => {
          calls.push(texts);
          return texts.map((t) => (t.includes(`section: ${stale}]`) || t === WHERE ? [1, 0] : [0, 1]));
        },
      };
      const graph = new SelfGraph(g.store, { namespace: g.namespace, embedder });
      expect((await graph.retrieve(WHERE, { rerank: "embeddings" })).context_records).toEqual([]);
      expect(calls).toEqual([]);
      const long = "The house by the harbour has a small garden and a view of the ships. ".repeat(3);
      const options = { chunking: "markdown", chunk_size: 60, chunk_overlap: 0 } as const;
      for (const source_id of ["One", "Two"]) {
        const text = `# ${source_id}\n\n${long}\n\nAnn lives in Hamburg, near the old fish market.`;
        const facts = { entities: [{ type: "Person", name: "Ann" }] };
        const { source_version } = await g.insert.text(text, { source_id, facts, ...options });
        if (source_id !== stale) continue;
        const chunks = await g.store.matchNodes(g.namespace, "Chunk", { limit: 1000 });
        const held = chunks.find((c) => (c.id as string).startsWith(source_version!) && /fish/.test(c.text as string))!;
        const old = lives("Hamburg", 2010, { evidence: [{ source_id, chunk_id: held.id as string }] });
        await g.insert.text(text, { source_id, facts: old, ...options });
      }
      await g.insert.facts(lives("Munich", 2012));
      const { context_records: records } = await graph.retrieve(WHERE, { rerank: "embeddings" });
      const quotes = records.filter((r) => r.text.includes("fish market"));
      expect(quotes.map((r) => [r.source_id, r.labels, r.score])).toEqual([[stale === "One" ? "Two" : "One", [], 0]]);
    }
  });

  it("embeddings choose a passage the words rank too low", async () => {
    const embedded: string[] = [];
    const near = (t: string): boolean => t.includes("refund") || t === "invoice retry policy";
    const embedder: Embedder = {
      embed: async (texts) => {
        embedded.push(...texts);
        return texts.map((t) => (near(t) ? [1, 0] : [0, 1]));
      },
    };
    const g = open({ embedder, extractor: { extract: async () => ({ entities: [] }) } });
    for (let i = 0; i < 3; i++) await g.insert.text(`Invoice retry policy ${i}.`, { source_id: `best${i}` });
    for (let i = 0; i < 30; i++) {
      await g.insert.text(`The policy of team ${i} on lunch.`, { source_id: `note${i}` });
    }
    const late = "When a customer asks for a refund, the policy of the billing team is to pay it back in ten days.";
    await g.insert.text(late, { source_id: "late" });
    const passages = async (rerank: "off" | "embeddings") =>
      (await g.retrieve("invoice retry policy", { rerank, budget_tokens: 250 })).context_records.filter(
        (r) => r.kind === "passage",
      );
    const plain = (await passages("off")).map((r) => r.text);
    expect(plain).not.toContain(late);
    const found = await passages("embeddings");
    expect(found.slice(0, 3).map((r) => r.text)).toEqual(plain.slice(0, 3));
    expect(found.find((r) => r.text === late)?.score).toBe(1);
    expect(found[0]!.score).toBe(0);
    expect(found.length).toBeGreaterThan(20);
    expect(new Set(embedded).size).toBe(embedded.length);
  });

  it("embeddings and a custom reranker order the records", async () => {
    const embedder = new FakeEmbedder();
    const g = await places({ embedder });
    const order = (await g.retrieve("mango")).context.split("\n").map(body);
    const lines = (await g.retrieve("mango", { rerank: "embeddings" })).context.split("\n");
    expect(lines.slice(0, 2)).toEqual(["GRAPH [unsourced] | Ann -[LIKES]-> Mango", "GRAPH | Mango [Fruit]"]);
    expect(embedder.calls).toEqual([["mango"], order]);
    const custom = (await (await places({ reranker: reranker() })).retrieve("Ann")).context.split("\n");
    expect(custom).toEqual([...custom].sort((a, b) => body(b).length - body(a).length));
    await expect((await places({ reranker: reranker([1]) })).retrieve("Ann")).rejects.toThrow(
      "reranker returned 1 scores for 7 records",
    );
    await expect((await places({ reranker: reranker(Array(7).fill(Number.NaN)) })).retrieve("Ann")).rejects.toThrow(
      "reranker scores must be finite numbers",
    );
  });
}

await forEachStore("rerank", suite);

it("passes diversity from the CLI and MCP", async () => {
  buildCli();
  const uri = join(tempDir("sg-diversity-"), "graph.kuzu");
  const cli = (...args: string[]) =>
    runCli(["--store", "kuzu", "--uri", uri, ...args], { env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined } });
  const passages = (found: unknown): string[] =>
    (found as { context_records: Array<{ kind: string; text: string }> }).context_records
      .filter((r) => r.kind === "passage")
      .map((r) => r.text);
  for (const [i, text] of NOTES.entries()) cli("insert", "text", text, "--source-id", `note${i}`);
  expect(passages(cli("retrieve", "Ann Paris office", "--diversity", "0.8").out)).toEqual(VARIED);
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri: tempKuzu("sg-diversity-mcp-") });
  try {
    for (const [i, text] of NOTES.entries()) await callTool("insert_text", { text, source_id: `note${i}` });
    const args = { query: "Ann Paris office", diversity: 0.8, include_subgraph: true };
    expect(passages((await callTool("retrieve", args)).result)).toEqual(VARIED);
  } finally {
    await close();
  }
}, 120_000);

it("rewords the rerank embedder hint for the CLI", () => {
  expect(() => rerankTier("embeddings", null, "max")).toThrow(
    "rerank 'embeddings' needs an embedder: pass embedder in the SelfGraph options to rerank by embeddings",
  );
  const message =
    "rerank 'embeddings' needs an embedder: pass embedder in the SelfGraph options to rerank by embeddings";
  expect(surfaceHint(message)).toBe(
    "rerank 'embeddings' needs an embedder: the CLI cannot take one; use --rerank lexical",
  );
  expect(surfaceHint(message, true)).toBe(
    "rerank 'embeddings' needs an embedder: the MCP server cannot take one; set rerank to lexical",
  );
});
