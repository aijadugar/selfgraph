import { expect, it } from "vitest";

import type { SelfGraph, SelfGraphOptions } from "../src/index.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

const chain = ["Quartz", "Routekeeper", "Dockside", "Ashgrove"];
const note = { note: "the message bus that every site shares with the rest of the company" };
const needs = [
  ["routekeeper", "quartz"],
  ["dockside", "routekeeper"],
  ["ashgrove", "dockside"],
  ["tidyverse", "r"],
  ["dplyr", "tidyverse"],
  ["berth", "harbor"],
  ["crane", "berth"],
];

const facts = () => {
  const names = [...chain, "Tidyverse", "Dplyr", "Berth", "Crane"];
  const entities: Array<{ type: string; name: string; properties?: Record<string, string> }> = [
    ...names.map((name) => ({ type: "Thing", name })),
    ...["Harbor", "R"].map((name) => ({ type: "Thing", name, properties: note })),
  ];
  const relations = needs.map(([a, b]) => ({ from_entity: `thing:${a}`, type: "NEEDS", to_entity: `thing:${b}` }));
  for (let i = 0; i < 8; i++) {
    entities.push({ type: "Thing", name: `Report ${i} of an outage` });
    for (let j = 0; j < 3; j++) {
      entities.push({ type: "Thing", name: `Item ${i} ${j}` });
      const report = `thing:report-${i}-of-an-outage`;
      relations.push({ from_entity: report, type: "LISTS", to_entity: `thing:item-${i}-${j}` });
    }
  }
  return { entities, relations };
};

const topics = {
  embed: async (texts: string[]) => texts.map((t) => (/outage|Quartz/.test(t) ? [1, 0] : [0, 1])),
};

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "weak_seeds");
  const graph = async (options: SelfGraphOptions = {}): Promise<SelfGraph> => {
    const g = open(options);
    await g.insert.facts(facts());
    return g;
  };
  const collected = async (g: SelfGraph, query: string, maxNodes: number): Promise<string[]> =>
    (await g.retrieve(query, { max_nodes: maxNodes })).subgraph.entities.map((e) => e.id);

  it("leaves room for what the named entity reaches", async () => {
    const g = await graph();
    const result = await g.retrieve("Quartz outage", { max_nodes: 20 });
    const ids = result.subgraph.entities.map((e) => e.id);
    expect(ids).toContain("thing:ashgrove");
    expect(ids).toContain("thing:report-0-of-an-outage");
    expect(result.seeds).toHaveLength(9);
    expect(await collected(g, "outage", 12)).not.toContain("thing:ashgrove");
    const ranked = (await g.retrieve("Quartz outage", { max_nodes: 20, strategy: "ppr" })).subgraph.entities;
    expect(ranked.map((e) => e.id)).toEqual(expect.arrayContaining(["thing:ashgrove", "thing:report-0-of-an-outage"]));
  });

  it("reaches the named entity within the context budget before weak seeds", async () => {
    const g = await graph();
    const lines = (await g.retrieve("Quartz outage", { budget_tokens: 60 })).context.split("\n");
    expect(lines.slice(0, 3).map((line) => line.split(" | ")[1])).toEqual([
      "Routekeeper -[NEEDS]-> Quartz",
      "Dockside -[NEEDS]-> Routekeeper",
      "Ashgrove -[NEEDS]-> Dockside",
    ]);
  });

  it.each(["bfs", "dfs", "ppr"] as const)("puts facts only weak seeds reach last (%s)", async (strategy) => {
    const g = await graph();
    const report = "thing:report-1-of-an-outage";
    const backup = { key: "backup", value_entity: "thing:dockside", stance: "preference" as const };
    await g.insert.facts({
      relations: [{ from_entity: report, type: "CITES", to_entity: "thing:ashgrove" }],
      preferences: ["thing:quartz", report].map((subject_entity) => ({ subject_entity, ...backup })),
      decisions: [
        { title: "Keep one bus", actor_entity: "thing:quartz" },
        { title: "File the outage", actor_entity: report },
      ],
    });
    const small = (await g.retrieve("Quartz outage", { strategy, budget_tokens: 120 })).context;
    expect(small).toContain("Quartz prefers Dockside");
    expect(small).toContain("Decision: Keep one bus");
    const records = (await g.retrieve("Quartz outage", { strategy })).context_records;
    const weak = records.filter((r) => r.kind !== "entity").map((r) => r.text.includes("outage"));
    expect(weak.filter(Boolean)).toHaveLength(8 * 3 + 3);
    expect(weak.indexOf(true)).toBe(weak.length - (8 * 3 + 3));
  });

  it("walks every named entity before weak seeds", async () => {
    const g = await graph();
    const found = await collected(g, "Is the Quartz outage hitting Harbor or R?", 10);
    expect(found).toEqual(expect.arrayContaining(["thing:ashgrove", "thing:crane", "thing:dplyr"]));
  });

  it.each(["bfs", "dfs", "ppr"] as const)("takes seeds matched only on their type last (%s)", async (strategy) => {
    const g = open();
    const names = ["chargeCard", "parseDate", "renderPage", "sendMail"];
    const calls = [
      ["function:chargecard", "gateway:alpha"],
      ["gateway:alpha", "gateway:beta"],
      ["function:parsedate", "gateway:gamma"],
    ] as const;
    await g.insert.facts({
      entities: [
        ...names.map((name) => ({ type: "Function", name })),
        ...["Alpha", "Beta", "Gamma"].map((name) => ({ type: "Gateway", name })),
      ],
      relations: calls.map(([from_entity, to_entity]) => ({ from_entity, type: "CALLS", to_entity })),
    });
    const read = async (query: string) => {
      const result = await g.retrieve(query, { strategy });
      const lines = result.context_records.filter((r) => r.kind === "relation").map((r) => r.text);
      return { seeds: result.seeds.map((s) => s.id).sort(), order: lines.map((line) => line.includes("parseDate")) };
    };
    const everything = names.map((n) => `function:${n.toLowerCase()}`);
    expect(await read("which function charges a card")).toEqual({ seeds: everything, order: [false, false, true] });
    const listed = await read("list the functions");
    expect(listed.seeds).toEqual(everything);
    expect(listed.order[2]).toBe(false);
  });

  it("only a seed matched on its own type moves behind one matched on its name", async () => {
    const gateways = ["alpha", "beta", "gamma"].map((n): [string, string] => ["Gateway", n]);
    const read = async (
      query: string,
      entities: [string, string][],
      links: [string, string][],
      options: { max_nodes?: number; budget_tokens?: number } = {},
    ) => {
      const g = open();
      await g.insert.facts({
        entities: [...entities, ...gateways].map(([type, name]) => ({ type, name })),
        relations: links.map(([from_entity, b]) => ({ from_entity, type: "CALLS", to_entity: `gateway:${b}` })),
      });
      const { context, context_records } = await g.retrieve(query, options);
      return { context, first: context_records.find((r) => r.kind === "relation")?.text };
    };
    const engine = "charge engine for many regions and tenants";
    const typed = await read(
      "which function charges cards",
      [
        ["Function", "a"],
        ["Service", engine],
      ],
      [
        ["function:a", "alpha"],
        [`service:${engine.replaceAll(" ", "-")}`, "beta"],
      ],
    );
    expect(typed.first).toBe(`${engine} -[CALLS]-> beta`);
    const spelled = await read(
      "what does the find command call in billing",
      [
        ["Command", "find"],
        ["Module", "billing"],
      ],
      [
        ["command:find", "alpha"],
        ["module:billing", "beta"],
      ],
      { max_nodes: 3 },
    );
    expect(spelled.first).toBe("find -[CALLS]-> alpha");
    const inside = await read(
      "where does the audit log go",
      [
        ["Policy", "audit rules"],
        ["App", "log shipper"],
        ["Catalog", "products"],
      ],
      [
        ["app:log-shipper", "alpha"],
        ["policy:audit-rules", "beta"],
      ],
      { max_nodes: 4 },
    );
    expect(inside.first).toBe("log shipper -[CALLS]-> alpha");
    const { context } = await read(
      "is queue used for billing retry",
      [
        ["Service", "queue"],
        ["Queue", "jobs"],
        ["Queue", "mail"],
        ["Queue", "video"],
        ["Module", "billing retry worker"],
        ["Module", "billing dashboard"],
      ],
      [
        ["service:queue", "alpha"],
        ["module:billing-dashboard", "beta"],
        ["module:billing-retry-worker", "gamma"],
      ],
      { budget_tokens: 36 },
    );
    expect(context).toContain("queue -[CALLS]-> alpha");
    expect(context).not.toContain("dashboard");
  });

  it("the line of a best scoring seed matched only on its type does not lead the context", async () => {
    const g = open();
    const names = ["North", "South", "East", "West"].map((n) => `Charge engine ${n} for many regions and tenants`);
    await g.insert.facts({
      entities: [
        { type: "Function", name: "zed", aliases: ["zed helper"] },
        { type: "Gateway", name: "Alpha" },
        ...names.map((name) => ({ type: "Service", name })),
      ],
      relations: names.map((n) => ({
        from_entity: `service:${n.toLowerCase().replaceAll(" ", "-")}`,
        type: "CALLS",
        to_entity: "gateway:alpha",
      })),
    });
    const result = await g.retrieve("which function charges a card");
    expect(result.seeds[0]!.id).toBe("function:zed");
    expect(result.context_records.slice(0, 4).map((r) => r.kind)).toEqual(Array(4).fill("relation"));
    expect(result.context).toContain("zed helper");
  });

  it("walks embedding seeds together", async () => {
    const g = await graph({ embedder: topics });
    const query = "Quartz outage";
    expect((await g.retrieve(query, { budget_tokens: 60 })).context).toContain("Dockside -[NEEDS]-> Routekeeper");
    const fused = await g.retrieve(query, { budget_tokens: 60, seeds: "embeddings" });
    expect(fused.context).not.toContain("Dockside -[NEEDS]-> Routekeeper");
  });
}

await forEachStore("weak seeds", suite);
