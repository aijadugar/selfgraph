import { describe, expect, it, vi } from "vitest";
import type { RetrieveOptions, SelfGraph } from "../src/index.js";
import { PassageScan } from "../src/retrieval.js";
import { forEachStore, freshGraphs } from "./helpers.js";

const FILLER = "The committee met to discuss budgets, parking, lunch menus, and a long list of other small matters.";

async function quotedSources(g: SelfGraph, query: string, options: RetrieveOptions = {}): Promise<unknown[]> {
  const { context_records: records } = await g.retrieve(query, options);
  const versions = await g.store.matchNodes(g.namespace, "SourceVersion", { limit: 1000 });
  const sources = new Map(versions.map((v) => [v.id, v.source_id]));
  return records.filter((r) => r.kind === "passage").map((r) => sources.get(r.id.split(":chunk:")[0]!));
}

const PEOPLE = [
  "Ilse Brandt",
  "Omar Keita",
  "Lena Voss",
  "Ravi Menon",
  "Nora Lind",
  "Ivo Marsh",
  "Ada Brook",
  "Tom Reyes",
  "Mia Castor",
  "Leo Hahn",
  "Uma Patel",
  "Kai Lund",
];
const QUESTION = "Who made the film Night Harbor?";

async function library(g: SelfGraph, scan: boolean): Promise<SelfGraph> {
  if (scan) Object.defineProperty(g.store, "passageIndex", { value: undefined });
  await g.insert.text("The film Night Harbor was directed by Ilse Brandt.", { source_id: "film" });
  await g.insert.text("Ilse Brandt grew up near the coast and studied in Tromso.", { source_id: "director" });
  for (let i = 0; i < 30; i++) {
    await g.insert.text(`A film about topic ${i} was shown. ${FILLER}`, { source_id: `film-${i}` });
  }
  return g;
}

async function retiredHome(g: SelfGraph, text: string, source_id: string): Promise<void> {
  const facts = {
    entities: [
      { type: "Person", name: "Ilse Brandt" },
      { type: "City", name: "Tromso" },
    ],
    relations: [{ from_entity: "person:ilse-brandt", type: "LIVES_IN", to_entity: "city:tromso" }],
  };
  await g.insert.text(text, { source_id, facts });
  const [home] = (await g.relations.list({ type: "LIVES_IN" })).items;
  await g.relations.end(home!.id);
}

await forEachStore("linked passages", (spec) => {
  const open = freshGraphs(spec, "linked");

  describe.each([
    ["the word index", false],
    ["a full read", true],
  ])("with %s", (_, scan) => {
    it("links stay within the wanted sources", async () => {
      const g = await library(open(), scan);
      expect(await quotedSources(g, QUESTION, { source_ids: ["film", "director"] })).toEqual(["film", "director"]);
      expect(await quotedSources(g, QUESTION, { source_ids: ["film", "film-1"] })).toEqual(["film", "film-1"]);
      const all = await quotedSources(g, QUESTION, { budget_tokens: 6000, max_passages: 20 });
      expect(all).toHaveLength(20);
      for (const n of [0, 1, 2, 5])
        expect(await quotedSources(g, QUESTION, { max_passages: n })).toEqual(all.slice(0, n));
    });

    it("passage search raises what a name leads to and says why", async () => {
      const g = await library(open(), scan);
      const passages = { kinds: ["passage" as const], explain: true };
      const { hits } = await g.search(QUESTION, passages);
      const [film, director] = hits;
      expect([film, director].map((h) => h!.passage!.source_id)).toEqual(["film", "director"]);
      expect([director!.matched, director!.via]).toEqual([[], { id: film!.id, name: "Ilse Brandt" }]);
      expect("via" in film!).toBe(false);
      expect([film!.parts!.link, director!.parts!.words, director!.parts!.phrase]).toEqual([0, 0, 0]);
      expect(director!.parts!.link).toBeGreaterThan(0);
      expect(hits.map((h) => h.score)).toEqual(hits.map((h) => h.score).sort((a, b) => b - a));
      for (const { score, parts } of hits) {
        expect(score).toBeCloseTo(parts!.words! + parts!.substring! + parts!.phrase! + parts!.link!, 7);
      }
      expect((await g.search(QUESTION, { ...passages, k: 2 })).hits).toEqual(hits.slice(0, 2));
      expect((await g.search(QUESTION, { ...passages, as_of: "2100-01-01" })).hits).toEqual(hits);
      const some = (await g.search(QUESTION, { ...passages, source_ids: ["film", "film-1"] })).hits;
      expect(some.map((h) => [h.passage!.source_id, h.via])).toEqual([
        ["film", undefined],
        ["film-1", undefined],
      ]);
      const ranked = (await g.search(QUESTION, { ...passages, rerank: "lexical" })).hits;
      expect(ranked.filter((h) => h.via).map((h) => h.score)).toEqual([0]);
      expect(ranked.every((h) => h.parts!.rerank === h.score)).toBe(true);
    });

    it("a link never lowers a score and leaves a search with entities alone", async () => {
      const g = await library(open(), scan);
      await g.insert.text("Ilse Brandt made a second film.", { source_id: "second" });
      const both = (await g.search(QUESTION, { k: 100, explain: true })).hits.filter((h) => h.kind === "passage");
      const { hits } = await g.search(QUESTION, { kinds: ["passage"], k: 100, explain: true });
      const linked = new Map(hits.map((h) => [h.id, h]));
      expect(both.every((h) => !h.via && h.matched.length > 0 && h.parts!.link === 0)).toBe(true);
      for (const h of both) expect(linked.get(h.id)!.score).toBeCloseTo(h.score + linked.get(h.id)!.parts!.link!, 7);
      const second = hits.find((h) => h.passage!.source_id === "second")!;
      expect([second.matched.length > 0, second.via?.name]).toEqual([true, "Ilse Brandt"]);
      expect(Math.min(second.parts!.words!, second.parts!.link!)).toBeGreaterThan(0);
    });

    it("a link to a repeated text keeps the copy that matched", async () => {
      const g = open();
      if (scan) Object.defineProperty(g.store, "passageIndex", { value: undefined });
      await g.insert.text(`The film Night Harbor was made by ${PEOPLE.join(", ")}.`, { source_id: "film" });
      for (const name of PEOPLE) {
        const text = `# Notes\n\n## Life\n\n${name} grew up here.\n\n# Film\n\n## Life\n\n${name} grew up here.`;
        await g.insert.text(text, { source_id: name, chunking: "markdown" });
      }
      const both = (await g.search("Night Harbor film", { k: 100 })).hits.filter((h) => h.kind === "passage");
      const { hits } = await g.search("Night Harbor film", { kinds: ["passage"], k: 100 });
      const linked = new Map(hits.map((h) => [h.id, h]));
      expect([both.length, linked.size, hits.filter((h) => h.via).length]).toEqual([13, 13, 12]);
      for (const h of both) {
        expect(linked.get(h.id)!.score).toBeGreaterThanOrEqual(h.score);
        expect(linked.get(h.id)!.matched).toEqual(h.matched);
      }
    });

    it("a text that two sources repeat does not raise itself", async () => {
      const g = open();
      if (scan) Object.defineProperty(g.store, "passageIndex", { value: undefined });
      for (const source_id of ["first", "second"])
        await g.insert.text(`A harbor film by ${PEOPLE.join(", ")}.`, { source_id });
      for (let i = 0; i < 12; i++)
        await g.insert.text(`A film about topic ${i} was shown. ${FILLER}`, { source_id: `film-${i}` });
      const { hits } = await g.search("harbor", { kinds: ["passage"], explain: true });
      expect(hits.map((h) => [h.via, h.parts!.link])).toEqual([[undefined, 0]]);
    });

    it("a superseded passage a name leads to comes last", async () => {
      const g = await library(open(), scan);
      await retiredHome(g, "Ilse Brandt lives in Tromso.", "old");
      const found = await g.retrieve(QUESTION, { budget_tokens: 6000, max_passages: 60 });
      const passages = found.context_records.filter((r) => r.kind === "passage").map((r) => [r.source_id, r.labels]);
      expect(passages[0]).toEqual(["film", []]);
      expect(passages.slice(0, 5)).toContainEqual(["director", []]);
      expect(passages.at(-1)).toEqual(["old", ["superseded"]]);
      expect(await quotedSources(g, QUESTION, { max_passages: 20 })).not.toContain("old");
    });

    it("judges a few facts of a passage at a time, and all of them before it counts as superseded", async () => {
      const g = await library(open(), scan);
      const entities = Array.from({ length: 30 }, (_, i) => ({ type: "Film", name: `Reel ${i}` }));
      const facts = {
        entities: [{ type: "Person", name: "Ilse Brandt" }, ...entities],
        relations: entities.map((_, i) => ({
          from_entity: "person:ilse-brandt",
          type: "CUT",
          to_entity: `film:reel-${i}`,
        })),
      };
      await g.insert.text("Ilse Brandt cut thirty reels.", { source_id: "reels", facts });
      const labels = async (): Promise<string[]> => {
        const found = await g.retrieve(QUESTION, { budget_tokens: 6000, max_passages: 60, k: 1, depth: 0 });
        return found.context_records.find((r) => r.source_id === "reels")!.labels;
      };
      const cuts = (await g.relations.list({ type: "CUT", limit: 100 })).items.map((r) => r.id).sort();
      for (const id of cuts.slice(0, -1)) await g.relations.end(id);
      expect(await labels()).toEqual([]);
      await g.relations.end(cuts.at(-1)!);
      expect(await labels()).toEqual(["superseded"]);
    });

    it("a current copy in another source stands for a superseded link target", async () => {
      const g = await library(open(), scan);
      const text = "Ilse Brandt lives in Tromso.";
      await retiredHome(g, text, "old");
      await g.insert.text(text, { source_id: "copy", facts: {} });
      const found = await g.retrieve(QUESTION, { budget_tokens: 6000, max_passages: 60 });
      const same = found.context_records.filter((r) => r.kind === "passage" && r.text === text);
      expect(same.map((r) => [r.source_id, r.labels])).toEqual([["copy", []]]);
      expect((await quotedSources(g, QUESTION)).slice(0, 6)).toContain("copy");
      const old = await g.retrieve(QUESTION, { source_ids: ["film", "old"] });
      expect(old.context_records.filter((r) => r.kind === "passage").map((r) => [r.source_id, r.labels])).toEqual([
        ["film", []],
        ["old", ["superseded"]],
      ]);
    });

    it("a lone character is found inside longer runs, and a name leads on from there", async () => {
      const g = open();
      if (scan) Object.defineProperty(g.store, "passageIndex", { value: undefined });
      await g.insert.text("東京の茶は有名です。 Ilse Brandt.", { source_id: "tea" });
      await g.insert.text("Ilse Brandt grew up near the coast.", { source_id: "director" });
      await g.insert.text("我喜欢喝茶水。", { source_id: "water" });
      await g.insert.text("今天天气很好。", { source_id: "weather" });
      const found = await quotedSources(g, "茶");
      expect(found).toEqual(expect.arrayContaining(["water", "director"]));
      expect(found).not.toContain("weather");
      expect(await quotedSources(g, "茶", { source_ids: ["water", "weather"] })).toEqual(["water"]);
    });
  });

  it("retrieve follows a name from the best passage to the next", async () => {
    const g = open();
    await g.insert.text("The film Night Harbor was directed by Ilse Brandt.", { source_id: "film" });
    await g.insert.text("Ilse Brandt grew up near the coast and studied in Tromso.", { source_id: "director" });
    for (let i = 0; i < 30; i++) {
      await g.insert.text(`A film about topic ${i} was shown. ${FILLER}`, { source_id: `film-${i}` });
    }
    const found = await quotedSources(g, "Who made the film Night Harbor?");
    expect(found[0]).toBe("film");
    expect(found.slice(0, 5)).toContain("director");
  });

  it("a part of a name joined by of links too", async () => {
    const g = open();
    await g.insert.text("The prize went to the University of Tromso.", { source_id: "prize" });
    await g.insert.text("Tromso lies in the north.", { source_id: "town" });
    await g.insert.text(FILLER, { source_id: "other" });
    expect(await quotedSources(g, "who won the prize")).toEqual(["prize", "town"]);
  });

  it("a name many passages share links nothing", async () => {
    const g = open();
    await g.insert.text("The film Night Harbor was shown by Acme and Ilse Brandt.", { source_id: "film" });
    await g.insert.text("Ilse Brandt grew up near the coast.", { source_id: "director" });
    for (let i = 0; i < 70; i++) await g.insert.text(`Acme sells item ${i}. ${FILLER}`, { source_id: `item-${i}` });
    expect(await quotedSources(g, "Night Harbor")).toEqual(["film", "director"]);
  });

  it("a passage about the subject beats one that only names it", async () => {
    const g = open();
    const about =
      "The cache has one folder. Clear the cache by hand. Move the cache to a new disk. Share the cache in CI.";
    const names = "Every release of the tool writes a few files to the cache and a short note to the team page.";
    await g.insert.text(about, { source_id: "about" });
    await g.insert.text(names, { source_id: "names" });
    for (let i = 0; i < 12; i++) {
      const plan = `Plan ${i} for the next ${i < 4 ? "release" : "meeting"} was agreed by all of the people who came on that day.`;
      await g.insert.text(plan, { source_id: `plan-${i}` });
    }
    const found = await quotedSources(g, "how does the cache work after a release");
    expect(found.slice(0, 2)).toEqual(["about", "names"]);
  });

  it("two of the three best passages in one source are both quoted", async () => {
    const g = open();
    const parts = ["Rotate the signing key with keyctl every month.", "Rotate the signing key by hand after a leak."];
    const guide = `# Monthly\n\n${parts[0]}\n\n# Leaks\n\n${parts[1]}`;
    await g.insert.text(guide, { source_id: "guide", chunking: "markdown" });
    for (let i = 0; i < 25; i++) {
      await g.insert.text(`Note ${i} on the signing key. ${FILLER}`, { source_id: `note-${i}` });
    }
    for (const budget_tokens of [3000, 100_000]) {
      const { context } = await g.retrieve("rotate the signing key", { budget_tokens });
      for (const part of parts) expect(context).toContain(part);
    }
    const found = await quotedSources(g, "rotate the signing key");
    expect(found.slice(0, 3).filter((id) => id === "guide")).toHaveLength(2);
    expect(found.length).toBeGreaterThan(6);
  });

  it.each(["off", "lexical"] as const)("a fact is kept before bare relations, rerank %s", async (rerank) => {
    const g = open();
    const others = Array.from({ length: 20 }, (_, i) => `Ann Banks ${i}`);
    const facts = {
      entities: ["Ann", "Bo", ...others].map((name) => ({ type: "Person", name })),
      relations: [
        { from_entity: "person:ann", type: "OWES_MONEY_TO", to_entity: "person:bo" },
        ...others.map((name) => ({
          from_entity: "person:ann",
          type: "RELATED_TO",
          to_entity: `person:${name.toLowerCase()}`,
        })),
      ],
    };
    await g.insert.text("Ann met everyone at the bank.", { source_id: "met", facts });
    for (let i = 0; i < 12; i++) {
      await g.insert.text(`Ann Banks note ${i}. ${FILLER} ${FILLER}`, { source_id: `note-${i}` });
    }
    const found = await g.retrieve("Ann Banks", { budget_tokens: 600, rerank, k: 30 });
    const types = new Map(found.subgraph.relations.map((r) => [r.id, r.type]));
    const shown = found.context_records.filter((r) => r.kind === "relation").map((r) => types.get(r.id));
    expect(new Set(types.values())).toEqual(new Set(["OWES_MONEY_TO", "RELATED_TO"]));
    expect(shown[0]).toBe("OWES_MONEY_TO");
  });

  it.each(["off", "lexical"] as const)(
    "every entity line with properties keeps its space, rerank %s",
    async (rerank) => {
      const g = open();
      const titles = { Ann: "CTO", Bo: "Head of Sales", Cy: "Security Lead" };
      await g.insert.facts({
        entities: Object.entries(titles).map(([name, title]) => ({ type: "Person", name, properties: { title } })),
      });
      for (let i = 0; i < 30; i++) await g.insert.text(`Ann, Bo and Cy met ${i}.`, { source_id: `note-${i}` });
      let quoted = 0;
      for (const budget_tokens of [150, 250, 300]) {
        const found = await g.retrieve("titles of Ann, Bo and Cy", { budget_tokens, rerank, max_passages: 20 });
        expect(Object.values(titles).filter((title) => !found.context.includes(`{title=${title}}`))).toEqual([]);
        quoted = found.context_records.filter((r) => r.kind === "passage").length;
      }
      expect(quoted).toBe(20);
    },
  );

  it("a fact keeps its space when the format is longer than the prompt", async () => {
    const g = open();
    await g.insert.facts({
      entities: ["Ann", "Bo"].map((name) => ({ type: "Person", name })),
      relations: [{ id: "relation:owes", from_entity: "person:ann", type: "OWES_MONEY_TO", to_entity: "person:bo" }],
    });
    for (let i = 0; i < 24; i++) await g.insert.text(`Ann wrote note ${i}. ${FILLER}`, { source_id: `note-${i}` });
    const missing: string[] = [];
    let quoted = 0;
    for (const context_format of ["compact", "markdown", "json"] as const) {
      for (let budget_tokens = 300; budget_tokens <= 1000; budget_tokens += 50) {
        const found = await g.retrieve("what did Ann write in a note", { budget_tokens, context_format });
        if (!found.context_records.some((r) => r.id === "relation:owes")) {
          missing.push(`${context_format} ${budget_tokens}`);
        }
        quoted = found.context_records.filter((r) => r.kind === "passage").length;
      }
      expect(quoted).toBeGreaterThanOrEqual(9);
    }
    expect(missing).toEqual([]);
  });

  it("a name at the end of a sentence links", async () => {
    const g = open();
    const film = "The film Night Harbor was directed by Ilse Brandt. Production began in May.";
    await g.insert.text(film, { source_id: "film" });
    await g.insert.text("Ilse Brandt grew up near the coast.", { source_id: "director" });
    await g.insert.text(FILLER, { source_id: "other" });
    expect(await quotedSources(g, "Night Harbor")).toEqual(["film", "director"]);
  });

  it("passages take the space of relations that only say two things are related", async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `person:person-number-${i}`);
    for (const [type, saysMore] of [
      ["RELATED_TO", false],
      ["KNOWS", true],
    ] as const) {
      const g = open();
      await g.insert.facts({
        entities: ids.map((_, i) => ({ type: "Person", name: `Person Number ${i}` })),
        relations: ids.slice(1).map((other) => ({ from_entity: ids[0]!, type, to_entity: other })),
      });
      for (let i = 0; i < 12; i++) {
        const text = `Person Number 0 wrote note ${i}. ${FILLER.repeat(3)}`;
        await g.insert.text(text, { source_id: `note-${i}`, facts: {} });
      }
      const { context_records: records } = await g.retrieve("Person Number 0 note", { budget_tokens: 1000 });
      const count = (kind: string): number => records.filter((r) => r.kind === kind).length;
      if (saysMore) {
        expect(count("relation")).toBeGreaterThanOrEqual(10);
        expect(count("passage")).toBeLessThanOrEqual(8);
      } else expect(count("passage")).toBeGreaterThanOrEqual(10);
    }
  });

  it("a query that leads to no names looks none up", async () => {
    const g = open();
    await g.insert.text("The film Night Harbor was directed by Ilse Brandt.", { source_id: "film" });
    g.store.passageIndex = undefined;
    const holders = vi.spyOn(PassageScan.prototype, "passageHolders");
    try {
      await g.retrieve("zebra quilt");
      expect(holders).not.toHaveBeenCalled();
      await g.retrieve("Night Harbor");
      expect(holders).toHaveBeenCalledOnce();
    } finally {
      holders.mockRestore();
    }
  });
});
