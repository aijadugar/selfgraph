import { expect, it } from "vitest";
import type { SelfGraph } from "../src/index.js";
import { forEachStore, freshGraphs } from "./helpers.js";

const ROOM = "The team met in the large room and wrote down the plans for the next quarter. ";
const QUESTION = "how long does the billing service keep invoices";

async function insertAll(g: SelfGraph, docs: Record<string, string>): Promise<void> {
  for (const [source_id, text] of Object.entries(docs)) {
    await g.insert.text(text, { source_id, chunking: source_id === "section" ? "markdown" : "tokens" });
  }
}

function regions(count: number): Record<string, string> {
  const room = ROOM.repeat(12);
  const text = (i: number) => `${room}The billing service in region ${i} keeps invoices for ${i + 2} years. ${room}`;
  return Object.fromEntries(Array.from({ length: count }, (_, i) => [`region-${i}`, text(i)]));
}

function slice(text: string, start?: number | null, end?: number | null): string {
  return Array.from(text)
    .slice(start ?? 0, end ?? 0)
    .join("");
}

await forEachStore("cut passages", (spec) => {
  const open = freshGraphs(spec, "cut");

  it("later passages are extracts, so every source fits", async () => {
    const g = open({ extraction: "off" });
    const docs = regions(12);
    await insertAll(g, docs);
    const { context_records: found } = await g.retrieve(QUESTION, { budget_tokens: 3000 });
    expect(found.map((r) => r.source_id).sort()).toEqual(Object.keys(docs).sort());
    for (const r of found) expect(r.text).toContain(`keeps invoices for ${Number(r.source_id!.slice(7)) + 2} years.`);
    expect(found[0]!.text).toBe(docs[found[0]!.source_id!]!.trim());
    const cut = found.filter((r) => r.text.length < 600);
    expect(cut.length).toBeGreaterThanOrEqual(9);
    for (const r of cut) expect(slice(docs[r.source_id!]!, r.start_offset, r.end_offset)).toBe(r.text);
  });

  it("the offsets of an extract point to the text it quotes", async () => {
    const g = open({ extraction: "off" });
    const answer = "The billing service keeps invoices.";
    const room = ROOM.repeat(12);
    const hall = "会议室很大。".repeat(40);
    const docs: Record<string, string> = {
      ...Object.fromEntries([0, 1, 2].map((i) => [`first-${i}`, `${answer} Note ${i}. `.repeat(60)])),
      emoji: `\n\n ${room}\u{1f680} ${answer} \u{1f600} ${room}`,
      cjk: `${hall}${answer} 计费服务保存发票三年。${hall}`,
      title: `# Dr. Fox? No. 7\n\n${room}${answer} ${room}`,
      section: `# Money\n\n${ROOM}\n\n## Bills\n\n${room}${answer} ${room}`,
      bracket: `[section: ${room}${answer} ${room}`,
    };
    await insertAll(g, docs);
    const { context_records: records } = await g.retrieve(QUESTION, { budget_tokens: 3000 });
    const found = new Map(records.map((r) => [r.source_id, r]));
    const leads: Record<string, string> = {
      title: "[section: Dr. Fox? No. 7]\n",
      section: "[section: Money > Bills]\n",
    };
    for (const source of ["emoji", "cjk", "title", "section", "bracket"]) {
      const record = found.get(source)!;
      const quote = slice(docs[source]!, record.start_offset, record.end_offset);
      expect(record.text).toBe((leads[source] ?? "") + quote);
      expect(quote).toContain(answer);
      expect(quote.length).toBeLessThan(docs[source]!.length / 2);
    }
  });

  it("a sentence goes on after a soft line break", async () => {
    const g = open({ extraction: "off" });
    const reason = "the auditors, ".repeat(60);
    const wrapped = `The billing service keeps all of its invoices\nfor nine years, because ${reason}want them\n\`by law\`, in all of the countries it works in\n(so far).`;
    const config = Array.from({ length: 60 }, (_, i) => `\nbilling_service_${i}: invoices`).join("");
    await insertAll(g, {
      ...Object.fromEntries(
        [0, 1, 2].map((i) => [`first-${i}`, `The billing service keeps invoices. Note ${i}. `.repeat(60)]),
      ),
      wrapped: `${ROOM.repeat(6)}\n${wrapped}\n\n${ROOM.repeat(6)}`,
      config: `${ROOM.repeat(6)}\n${config}`,
    });
    const { context_records: records } = await g.retrieve(QUESTION, { budget_tokens: 3000 });
    const found = new Map(records.map((r) => [r.source_id, r.text]));
    expect(found.get("wrapped")).toContain(wrapped);
    expect(found.get("config")!.split("billing_service").length).toBeLessThan(21);
  });

  it("an extract holds a lone character of the query inside a longer run", async () => {
    const g = open({ extraction: "off" });
    const hall = "会议室很大。".repeat(40);
    await insertAll(g, {
      ...Object.fromEntries([0, 1, 2].map((i) => [`first-${i}`, `猫 是 第 ${i} 个。`.repeat(60)])),
      cat: `${hall}邻居家有一只小猫咪。${hall}`,
    });
    const { context_records: found } = await g.retrieve("猫", { budget_tokens: 3000 });
    const cat = found.find((r) => r.source_id === "cat")!;
    expect(cat.text).toContain("小猫咪");
    expect(cat.text.length).toBeLessThan(200);
  });

  it("a superseded passage stays last when it is cut", async () => {
    const g = open({ extraction: "off" });
    const docs = regions(6);
    await insertAll(g, docs);
    const facts = {
      entities: ["Billing", "Paper"].map((name) => ({ type: "Thing", name })),
      relations: [{ from_entity: "thing:billing", type: "USES", to_entity: "thing:paper" }],
    };
    const old = `${QUESTION}. ${ROOM.repeat(12)}The billing service keeps invoices on paper. ${ROOM.repeat(12)}`;
    await g.insert.text(old, { source_id: "old", facts });
    const [uses] = (await g.relations.list({ type: "USES" })).items;
    await g.relations.end(uses!.id);
    for (const rerank of ["off", "lexical"] as const) {
      const { context_records: records } = await g.retrieve(QUESTION, { budget_tokens: 3000, rerank });
      const last = records.filter((r) => r.kind === "passage").at(-1)!;
      expect([last.source_id, last.labels]).toEqual(["old", ["superseded"]]);
      expect(last.text.length).toBeLessThan(old.length / 2);
      expect(slice(old, last.start_offset, last.end_offset)).toBe(last.text);
    }
  });

  it("two linked passages come for each plain one", async () => {
    const g = open({ extraction: "off" });
    const people = ["Ilse Brandt", "Omar Haddad", "Petra Novak", "Ravi Menon"];
    await insertAll(g, {
      film: `The film Night Harbor was made by ${people.join(", ")}.`,
      ...Object.fromEntries(people.map((name) => [name, `${name} grew up near the coast.`])),
      ...Object.fromEntries(
        Array.from({ length: 20 }, (_, i) => [`film-${i}`, `A film about topic ${i} was shown. ${ROOM}`]),
      ),
    });
    const { context_records: found } = await g.retrieve("who made the film Night Harbor", { budget_tokens: 3000 });
    expect(
      found
        .slice(3, 7)
        .map((r) => r.source_id)
        .sort(),
    ).toEqual(people);
  });

  it("the filler words of a question count less", async () => {
    const g = open({ extraction: "off" });
    await insertAll(g, {
      filler: "I hear that they find rain.",
      ...Object.fromEntries(
        [0, 1].map((i) => [`lock-${i}`, `The lockfile of project ${i} sits next to its settings.`]),
      ),
      ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`other-${i}`, `${ROOM}Item ${i}.`])),
    });
    const { hits } = await g.search("where do i find the lockfile", { kinds: ["passage"] });
    expect(hits[0]!.passage!.source_id).toMatch(/^lock-/);
  });

  it("a reranker scores whole passages and up to forty of them", async () => {
    const seen: string[][] = [];
    const score = async (_: string, texts: string[]) => {
      seen.push(texts);
      return texts.map((_, i) => -i);
    };
    const g = open({ extraction: "off", reranker: { score } });
    const docs = regions(45);
    await insertAll(g, docs);
    const { context_records: found } = await g.retrieve(QUESTION, { budget_tokens: 5000 });
    expect(seen.map((texts) => texts.length)).toEqual([40]);
    const whole = new Set(Object.values(docs).map((text) => text.trim()));
    expect(seen[0]!.every((text) => whole.has(text))).toBe(true);
    expect(found.length).toBeGreaterThan(20);
  });
});
