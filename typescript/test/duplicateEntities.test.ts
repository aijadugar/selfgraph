import { join } from "node:path";

import { afterAll, beforeAll, expect, it, vi } from "vitest";

import {
  DEFAULT_SETTINGS,
  type DuplicateEntitiesOptions,
  type EntityInput,
  type SelfGraph,
  ValidationError,
} from "../src/index.js";
import { comparePy } from "../src/internal/py.js";
import { buildServer, callTool, close, configure } from "../src/mcp.js";
import { entityTypeKey } from "../src/ops.js";
import { DefaultResolver } from "../src/resolution.js";
import { buildCli, forEachStore, freshGraphs, runCli, type StoreSpec, tempDir, tempKuzu } from "./helpers.js";

const PEOPLE = [
  { type: "Person", name: "Ada Lovelace", external_ids: { crm: "1" } },
  { type: "Person", name: "Augusta King", external_ids: { crm: "1" } },
  { type: "Person", name: "Jonathan Smithers" },
  { type: "Person", name: "Jonathon Smithers" },
];
const FACTS = {
  entities: [
    ...PEOPLE,
    { type: "Company", name: "Initech", external_ids: { crm: "7" } },
    { type: "Company", name: "Initech Systems", aliases: ["Initech"] },
    { type: "Company", name: "Initrode", external_ids: { crm: "7" } },
    { type: "Product", name: "Initech" },
    { type: "Place", name: "New York", aliases: ["NYC"] },
    { type: "Place", name: "Big Apple", aliases: ["Nyc"] },
    { type: "Project", name: "Project 12" },
    { type: "Project", name: "Project 13" },
  ],
  relations: [{ from_entity: "person:ada-lovelace", type: "VISITED", to_entity: "place:nyc" }],
};
const INITECH = ["company:initech", "company:initech-systems", "company:initrode"];
const ADA = ["person:ada-lovelace", "person:augusta-king"];
const SMITHERS = ["person:jonathan-smithers", "person:jonathon-smithers"];
const NYC = ["place:big-apple", "place:new-york"];

const ANAGRAMS = permutations("abcdefgh", 80).map((p) => ({ type: "Person", name: `Person ${p}` }));
const WORDS =
  "Ada ada Lovelace Lovelase Jon John Jonathan Smithers Jr II C++ C# C GPT-4 4o 12 13 A B Acme acme Corp Corp. Café Cafe Straße STRASSE".split(
    " ",
  );

/**
 * The first permutations of a word's letters, in lexicographic order.
 *
 * @param word (string): the letters.
 * @param count (number): how many to return.
 * @return (string[]): the permutations.
 */
function permutations(word: string, count: number): string[] {
  const out: string[] = [];
  const walk = (prefix: string, rest: string): void => {
    if (out.length >= count) return;
    if (!rest) out.push(prefix);
    for (const [i, c] of [...rest].entries()) walk(prefix + c, rest.slice(0, i) + rest.slice(i + 1));
  };
  walk("", word);
  return out;
}

/**
 * Draw a graph of names, aliases, and external ids that pair by every signal, typos included.
 *
 * @param seed (number): the random seed.
 * @return ({ entities: EntityInput[] }): the facts.
 */
function randomFacts(seed: number): { entities: EntityInput[] } {
  let state = seed;
  const rand = (n: number): number => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return Math.floor((state / 2147483648) * n);
  };
  const name = (): string => {
    const words = Array.from({ length: 1 + rand(3) }, () => WORDS[rand(WORDS.length)]!);
    if (rand(10) < 3) {
      const i = rand(words.length);
      const at = rand(words[i]!.length + 1);
      words[i] = words[i]!.slice(0, at) + "aeiotrs"[rand(7)] + words[i]!.slice(at + 1);
    }
    return words.join(" ");
  };
  return {
    entities: Array.from({ length: 2 + rand(39) }, () => ({
      type: ["Person", "person", "Company"][rand(3)]!,
      name: name(),
      aliases: Array.from({ length: [0, 0, 1, 2][rand(4)]! }, name),
      external_ids: rand(100) < 15 ? { crm: String(rand(4)) } : ({} as Record<string, string>),
    })),
  };
}

/**
 * Group a graph's entities by scoring every same-type pair, as the finder did before it skipped any pair.
 *
 * @param g (SelfGraph): the graph.
 * @param threshold (number): the similarity threshold.
 * @return (Promise<unknown[]>): the groups, as groups() lists them.
 */
async function everyPair(g: SelfGraph, threshold: number): Promise<unknown[]> {
  const ents = (await g.entities.list({ limit: 1000 })).items;
  const resolver = new DefaultResolver({ fuzzy: true, threshold });
  const parent = new Map<string, string>();
  const root = (id: string): string => (parent.get(id) === undefined ? id : root(parent.get(id)!));
  const links: Array<[string, [number, string]]> = [];
  for (const [i, a] of ents.entries()) {
    for (const b of ents.slice(i + 1)) {
      const hit = entityTypeKey(a.type) === entityTypeKey(b.type) ? resolver.score(a, b) : null;
      if (hit === null) continue;
      links.push([a.id, hit]);
      const [ra, rb] = [root(a.id), root(b.id)].sort(comparePy) as [string, string];
      if (ra !== rb) parent.set(rb, ra);
    }
  }
  const rank = (hit: [number, string]): [number, number] => [
    hit[0],
    -["external_id", "alias", "similarity"].indexOf(hit[1]),
  ];
  const best = new Map<string, [number, string]>();
  for (const [id, hit] of links) {
    const held = best.get(root(id));
    const [x, y] = [rank(hit), held && rank(held)];
    if (y === undefined || x[0] > y[0] || (x[0] === y[0] && x[1] > y[1])) best.set(root(id), hit);
  }
  const found = [...best].map(([top, hit]) => {
    const ids = ents.map((e) => e.id).filter((id) => root(id) === top && (id === top || parent.has(id)));
    return { entities: ids.sort(comparePy), reason: hit[1], confidence: hit[0] };
  });
  found.sort((a, b) => b.confidence - a.confidence || comparePy(a.entities[0]!, b.entities[0]!));
  return found.map((d) => [d.entities, d.reason, Math.round(d.confidence * 1e4) / 1e4]);
}

/**
 * List the duplicate groups as [entities, reason, confidence] with the confidence to four decimals.
 *
 * @param g (SelfGraph): the graph.
 * @param options (DuplicateEntitiesOptions): the finder options.
 * @return (Promise<unknown[]>): the groups.
 */
async function groups(g: SelfGraph, options: DuplicateEntitiesOptions = {}): Promise<unknown[]> {
  const found = await g.maintenance.duplicateEntities(options);
  return found.map((d) => [d.entities, d.reason, Math.round(d.confidence * 1e4) / 1e4]);
}

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "dupes");

  it("groups the pairs the default resolver would merge", async () => {
    const g = open({ resolver: "exact" });
    await g.insert.facts(FACTS, { placeholders: true });
    expect((await g.entities.get("place:nyc"))!.placeholder).toBe(true);
    expect(await groups(g)).toEqual([
      [INITECH, "external_id", 1],
      [ADA, "external_id", 1],
      [SMITHERS, "similarity", 0.9765],
      [NYC, "alias", 0.95],
    ]);
    expect(await groups(g, { limit: 1 })).toEqual([[INITECH, "external_id", 1]]);
    expect(await groups(g, { type: "PERSON", threshold: 1 })).toEqual([[ADA, "external_id", 1]]);
    expect(await groups(g, { threshold: 0.5, type: "project" })).toEqual([]);
  });

  it("keeps names ending in different capitals apart", async () => {
    const g = open({ resolver: "exact" });
    const teams: EntityInput[] = [
      ..."ABCDE".split("").map((c) => ({ type: "Team", name: `Team${c}` })),
      { type: "Team", name: "Team B" },
      { type: "Team", name: "Server 1" },
      { type: "Team", name: "Server 2" },
      { type: "Team", name: "Lovelace" },
      { type: "Team", name: "Lovelase" },
      { type: "Team", name: "Widget" },
      { type: "Team", name: "Widgets" },
      { id: "team:acme-dot", type: "Team", name: "Acme Corp." },
      { type: "Team", name: "Acme Corp" },
      { id: "team:initech-caps", type: "Team", name: "INITECH" },
      { type: "Team", name: "Initech" },
    ];
    await g.insert.facts({ entities: teams });
    expect(await groups(g)).toEqual([
      [["team:acme-corp", "team:acme-dot"], "similarity", 0.98],
      [["team:widget", "team:widgets"], "similarity", 0.9714],
      [["team:team-b", "team:teamb"], "similarity", 0.9667],
      [["team:initech", "team:initech-caps"], "alias", 0.95],
      [["team:lovelace", "team:lovelase"], "similarity", 0.95],
    ]);
  });

  it("pairs names that derive one id at any threshold", async () => {
    const g = open({ resolver: "exact" });
    await g.insert.facts({
      entities: [
        { id: "company:a1", type: "Company", name: "Acme Corp" },
        { id: "company:a2", type: "Company", name: "Acme Corporation" },
        { id: "company:b1", type: "Company", name: "Bolt SAS", external_ids: { crm: "1" } },
        { id: "company:b2", type: "Company", name: "Bolt", external_ids: { crm: "2" } },
      ],
    });
    expect(await groups(g, { threshold: 1 })).toEqual([[["company:a1", "company:a2"], "alias", 0.95]]);
  });

  it("refuses a similarity pass over max_comparisons", async () => {
    const g = open({ resolver: "exact" });
    await g.insert.facts(FACTS, { placeholders: true });
    const full = await groups(g);
    expect(await groups(g, { max_comparisons: 16 })).toEqual(full);
    const err = await g.maintenance.duplicateEntities({ max_comparisons: 15 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err).toMatchObject({ code: "scan_too_large", field: "max_comparisons" });
    expect((err as Error).message).toBe(
      "duplicate_entities would compare 16 same-type name and alias pairs, more than max_comparisons 15; " +
        "the largest type 'Person' has 4 entities",
    );
    expect(await groups(g, { type: "Place", max_comparisons: 4 })).toEqual([[NYC, "alias", 0.95]]);
    await expect(g.maintenance.duplicateEntities({ type: "Place", max_comparisons: 3 })).rejects.toThrow(
      "compare 4 same-type name and alias pairs",
    );
    expect(await open().maintenance.duplicateEntities({ max_comparisons: 1 })).toEqual([]);
    for (const max_comparisons of [0, 1.5]) {
      const bad = await g.maintenance.duplicateEntities({ max_comparisons }).catch((e: unknown) => e);
      expect(bad).toMatchObject({ code: "invalid_argument", field: "max_comparisons" });
    }
  });

  it("matches scoring every pair on random graphs", async () => {
    for (let seed = 1; seed <= 25; seed++) {
      const g = open({ resolver: "exact" });
      await g.insert.facts(randomFacts(seed));
      const threshold = [0.3, 0.6, 0.8, 0.92, 1][seed % 5]!;
      expect(await groups(g, { threshold, limit: 1000 })).toEqual(await everyPair(g, threshold));
    }
  });

  it("scores only the pairs that can pair", async () => {
    const g = open({ resolver: "exact" });
    const numbered = Array.from({ length: 200 }, (_, i) => ({ type: "Project", name: `Project ${i}` }));
    await g.insert.facts({ entities: [...numbered, ...PEOPLE] });
    const scored: string[] = [];
    const score = DefaultResolver.prototype.score;
    const spy = vi.spyOn(DefaultResolver.prototype, "score").mockImplementation(function (this: DefaultResolver, a, b) {
      scored.push(b.id);
      return score.call(this, a, b);
    });
    try {
      expect(await groups(g)).toEqual([
        [ADA, "external_id", 1],
        [SMITHERS, "similarity", 0.9765],
      ]);
    } finally {
      spy.mockRestore();
    }
    expect(scored.sort()).toEqual(["person:augusta-king", "person:jonathon-smithers"]);
  });

  it("yields to the event loop while it scores pairs", async () => {
    const g = open({ resolver: "exact" });
    await g.insert.facts({ entities: ANAGRAMS.slice(0, 30) });
    const score = DefaultResolver.prototype.score;
    const slow = vi.spyOn(DefaultResolver.prototype, "score").mockImplementation(function (
      this: DefaultResolver,
      a,
      b,
    ) {
      const until = Date.now() + 1;
      while (Date.now() < until);
      return score.call(this, a, b);
    });
    let ticks = 0;
    const timer = setInterval(() => ticks++, 0);
    try {
      await g.maintenance.duplicateEntities();
    } finally {
      clearInterval(timer);
      slow.mockRestore();
    }
    expect(ticks).toBeGreaterThan(5);
  });

  it("stops a scan when its signal aborts, and the next call does not wait", async () => {
    const g = open({ resolver: "exact" });
    await g.insert.facts({ entities: ANAGRAMS.slice(0, 80) });
    const score = DefaultResolver.prototype.score;
    let scored = 0;
    const slow = vi.spyOn(DefaultResolver.prototype, "score").mockImplementation(function (
      this: DefaultResolver,
      a,
      b,
    ) {
      scored++;
      const until = Date.now() + 1;
      while (Date.now() < until);
      return score.call(this, a, b);
    });
    try {
      const abort = new AbortController();
      const scan = g.maintenance.duplicateEntities({ signal: abort.signal }).catch((e: unknown) => e);
      setTimeout(() => abort.abort(), 100);
      expect(await scan).toMatchObject({ name: "AbortError" });
      const stoppedAt = scored;
      const started = Date.now();
      expect(await g.maintenance.duplicateEntities({ type: "Place" })).toEqual([]);
      expect(Date.now() - started).toBeLessThan(1000);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(scored).toBe(stoppedAt);
      expect(stoppedAt).toBeLessThan(3160 / 2);
    } finally {
      slow.mockRestore();
    }
  });

  it("stops a scan when its signal aborts while no pair can pair", async () => {
    const g = open({ resolver: "exact" });
    const syllables = ["ka", "ki", "ta", "to", "na", "ra"];
    const name = (i: number): string =>
      syllables.map((_, k) => syllables[Math.floor((i * 7919) / 6 ** k) % 6]).join("");
    await g.insert.facts({ entities: Array.from({ length: 600 }, (_, i) => ({ type: "Person", name: name(i) })) });
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 1);
    const err = await g.maintenance
      .duplicateEntities({ threshold: 0.99, signal: abort.signal })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "AbortError" });
  });

  it("follows schema type compatibility and feeds entities.merge", async () => {
    const schema = { entities: [{ name: "Org" }, { name: "Company", parent: "Org" }, { name: "Person" }] };
    const g = open({ schema, resolver: "exact" });
    await g.insert.facts({
      entities: [
        { type: "Org", name: "Acme", external_ids: { t: "1" } },
        { type: "Company", name: "Acme Widgets", external_ids: { t: "1" } },
        { type: "Person", name: "Acme", external_ids: { t: "1" } },
      ],
    });
    const pair = [["company:acme-widgets", "org:acme"], "external_id", 1];
    expect(await groups(g)).toEqual([pair]);
    expect(await groups(g, { type: "company" })).toEqual([pair]);
    expect(await groups(g, { type: "Person" })).toEqual([]);
    await g.entities.merge("org:acme", "company:acme-widgets");
    expect(await groups(g)).toEqual([]);
  });

  it("names the option it rejects", async () => {
    const rejected = [{ threshold: 0 }, { threshold: 1.5 }, { threshold: true as unknown as number }, { limit: 0 }];
    for (const options of rejected) {
      const err = await open()
        .maintenance.duplicateEntities(options)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ValidationError);
      expect((err as { field?: string }).field).toBe(Object.keys(options)[0]);
    }
  });
}

await forEachStore("maintenance.duplicateEntities", suite);

const dir = tempDir("sg-dupes-cli-");
const uri = tempKuzu("sg-dupes-mcp-");
beforeAll(buildCli);
afterAll(close);

it("lists duplicate entities from the CLI", () => {
  const kuzu = ["--store", "kuzu", "--uri", join(dir, "cli.kuzu"), "--namespace", "cli_dupes"];
  const env = { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined };
  const facts = JSON.stringify(FACTS);
  const insert = runCli([...kuzu, "insert", "facts", "-", "--resolver", "exact", "--placeholders"], {
    input: facts,
    env,
  });
  expect(insert.code).toBe(0);
  const args = ["maintenance", "duplicate-entities", "--type", "person", "--threshold", "1", "--limit", "5"];
  expect(runCli([...kuzu, ...args], { env }).out).toEqual({
    items: [{ entities: ADA, reason: "external_id", confidence: 1 }],
    next_cursor: null,
  });
  const bounded = runCli([...kuzu, "maintenance", "duplicate-entities", "--max-comparisons", "10"], { env });
  expect(bounded.code).not.toBe(0);
  expect(bounded.err).toContain("scan_too_large");
});

it("serves maintenance_duplicate_entities as a read-only MCP tool", async () => {
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace: "mcp_dupes", tools: "all" });
  expect((await callTool("insert_facts", { facts: { entities: PEOPLE }, resolver: "exact" })).isError).toBe(false);
  const { result } = await callTool("maintenance_duplicate_entities", { type: "Person", limit: 1 });
  expect(result).toEqual([{ entities: ADA, reason: "external_id", confidence: 1 }]);
  const bounded = await callTool("maintenance_duplicate_entities", { max_comparisons: 5 });
  expect(bounded.isError).toBe(true);
  expect(bounded.result).toMatchObject({ code: "scan_too_large", field: "max_comparisons" });
  expect((await callTool("maintenance_duplicate_entities", { max_comparisons: null })).result).toHaveLength(2);
  const aborted = await callTool("maintenance_duplicate_entities", {}, new Set(), undefined, AbortSignal.abort());
  expect(aborted.isError).toBe(true);
  expect(JSON.stringify(aborted.result)).toContain("aborted");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const [server, client] = [await buildServer(), new Client({ name: "test", version: "0" })];
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  try {
    const tool = (await client.listTools()).tools.find((t) => t.name === "maintenance_duplicate_entities");
    expect(tool!.annotations).toEqual({ readOnlyHint: true, openWorldHint: false });
    expect((tool!.inputSchema.properties as Record<string, { default?: unknown }>).max_comparisons!.default).toBe(
      1_000_000,
    );
    expect(tool!.description).toContain("scan_too_large");
  } finally {
    await client.close();
  }
});
