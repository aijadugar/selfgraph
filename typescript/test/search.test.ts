import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, expect, it, vi } from "vitest";

import {
  type Extraction,
  ids,
  KuzuStore,
  type Reranker,
  type RetrievalResult,
  type Schema,
  type SearchResult,
  SelfGraph,
  type SelfGraphOptions,
} from "../src/index.js";
import { comparePy } from "../src/internal/py.js";
import { callTool, close, configure } from "../src/mcp.js";
import { passageDocs, passageWords, remember } from "../src/retrieval.js";
import { DEFAULT_SETTINGS } from "../src/runtime.js";
import { buildCli, forEachStore, freshGraphs, runCli, type StoreSpec, tempDir, tempKuzu } from "./helpers.js";

const SIGNATURE = { signature: "def chargeCard(card)", path: "billing/cards.py" };
const CODE = [
  { id: "function:billing.chargecard", type: "Function", name: "chargeCard", properties: SIGNATURE },
  { id: "function:billing.charge_card", type: "Function", name: "charge_card" },
  { id: "file:billing", type: "File", name: "billing/cards.py" },
];

const reranker: Reranker = { score: async (_query, texts) => texts.map((t) => t.length) };
const hits = (result: SearchResult) => result.hits.map((h) => [h.kind, h.id, h.matched]);
const scores = (result: SearchResult) => result.hits.map((h) => h.score);
const descending = (values: number[]) => [...values].sort((a, b) => b - a);
const pause = () => new Promise((r) => setTimeout(r, 10));

beforeAll(buildCli);

it("retrieve, search and runCypher take a signal and reject with its reason once it fires", async () => {
  const g = new SelfGraph(new KuzuStore(join(tempDir("sg-signal-"), "g.kuzu")));
  try {
    await g.insert.facts({ entities: CODE });
    const calls = [
      (signal: AbortSignal) => g.retrieve("charge card", { signal }),
      (signal: AbortSignal) => g.search("charge card", { signal }),
      (signal: AbortSignal) => g.runCypher("MATCH (n) RETURN count(n) AS n", null, { signal }),
    ];
    for (const call of calls) {
      await call(new AbortController().signal);
      await expect(call(AbortSignal.abort(new Error("stopped before")))).rejects.toThrow("stopped before");
      const abort = new AbortController();
      const running = call(abort.signal);
      abort.abort(new Error("stopped while running"));
      await expect(running).rejects.toThrow("stopped while running");
    }
    await expect(g.search("charge", { signal: "stop" } as never)).rejects.toMatchObject({ field: "signal" });
  } finally {
    await g.close();
  }
});

it("prints the search hits from the CLI", () => {
  const kuzu = ["--store", "kuzu", "--uri", join(tempDir("sg-search-"), "cli.kuzu")];
  const env = { env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined } };
  expect(runCli([...kuzu, "insert", "facts", "-"], { ...env, input: JSON.stringify({ entities: CODE }) }).code).toBe(0);
  const found = runCli(
    [...kuzu, "search", "charge", "card", "--kind", "entity", "--type", "Function", "--k", "1"],
    env,
  );
  expect([found.code, (found.out as SearchResult).hits.map((h) => [h.id, h.passage])]).toEqual([
    0,
    [["function:billing.charge_card", null]],
  ]);
});

it("passes explain from the CLI and MCP", async () => {
  const kuzu = ["--store", "kuzu", "--uri", join(tempDir("sg-explain-"), "cli.kuzu")];
  const env = { env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined } };
  expect(runCli([...kuzu, "insert", "facts", "-"], { ...env, input: JSON.stringify({ entities: CODE }) }).code).toBe(0);
  const parts = (rows: Array<{ parts?: object }>) => rows.every((r) => r.parts && "words" in r.parts);
  const searched = runCli([...kuzu, "search", "charge", "card", "--explain"], env).out as SearchResult;
  expect(parts(searched.hits)).toBe(true);
  const retrieved = runCli([...kuzu, "retrieve", "charge", "card", "--explain"], env).out as RetrievalResult;
  expect(parts(retrieved.seeds)).toBe(true);
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri: tempKuzu("sg-explain-mcp-") });
  try {
    expect((await callTool("insert_facts", { facts: { entities: CODE } })).isError).toBe(false);
    const hits = ((await callTool("search", { query: "charge card", explain: true })).result as SearchResult).hits;
    expect(parts(hits)).toBe(true);
    const seeds = async (explain: boolean) =>
      ((await callTool("retrieve", { query: "charge card", explain })).result as RetrievalResult).seeds;
    expect((await seeds(true)).length).toBeGreaterThan(0);
    expect((await seeds(true)).map((s) => Object.keys(s).sort())).toEqual(
      (await seeds(false)).map(() => ["id", "matched", "parts", "score"]),
    );
    expect((await seeds(false)).map((s) => Object.keys(s).sort())).toEqual(
      (await seeds(false)).map(() => ["id", "matched", "score"]),
    );
  } finally {
    await close();
  }
}, 120_000);

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "search");
  const codeGraph = async (options: SelfGraphOptions = {}): Promise<SelfGraph> => {
    const g = open(options);
    await g.insert.facts({ entities: CODE });
    for (const source of ["note", "copy"])
      await g.insert.text("Ann charges every card on Monday.", { source_id: source });
    return g;
  };

  const agentGraph = async (): Promise<SelfGraph> => {
    const data = new URL("../../benchmarks/agent/data/", import.meta.url);
    const schema = JSON.parse(readFileSync(new URL("schema.json", data), "utf8")) as Schema;
    const facts = JSON.parse(readFileSync(new URL("facts.json", data), "utf8")) as Extraction;
    const g = open({ schema, contradiction: "supersede" });
    await g.insert.facts(facts);
    return g;
  };

  it("folds accents and finds CJK words", async () => {
    const g = open();
    const none = { entities: [], relations: [] };
    await g.insert.text("José works at Café Münster in Zürich.", { source_id: "fr", facts: none });
    await g.insert.text("安妮在阿克米公司工作。他们生产火箭。", { source_id: "zh", facts: none });
    await g.insert.facts({ entities: [{ type: "Person", name: "Bob Café" }] });
    for (const query of ["cafe", "Café", "CAFE"]) {
      expect((await g.search(query)).hits.map((h) => [h.kind, h.matched])).toEqual([
        ["entity", ["cafe"]],
        ["passage", ["cafe"]],
      ]);
    }
    for (const query of ["jose", "zurich", "火箭", "安妮"]) {
      expect((await g.search(query)).hits.map((h) => h.kind)).toEqual(["passage"]);
    }
    await g.insert.facts({ entities: [{ type: "Drink", name: "Thé" }] });
    expect((await g.search("thé")).hits.map((h) => h.id)).toEqual(["drink:thé"]);
    await g.insert.text("Мой дом.", { source_id: "ru", facts: none });
    expect((await g.search("мой")).hits.map((h) => h.kind)).toEqual(["passage"]);
    expect((await g.search("мои")).hits).toEqual([]);
  });

  it("search and retrieve find a one-character CJK query", async () => {
    const g = open();
    await g.insert.text("猫が好きです。", {
      source_id: "note",
      facts: { entities: [{ type: "Person", name: "Taro" }] },
    });
    expect((await g.search("猫")).hits.map((h) => [h.kind, h.matched])).toEqual([["passage", ["猫"]]]);
    expect((await g.retrieve("猫")).context).toContain("猫が好きです。");
  });

  it("a one-character query counts every use alike", async () => {
    for (const [query, texts] of [
      ["猫", ["猫 猫咪", "猫咪 猫咪"]],
      ["カ", ["カタカナ", "ｶﾀｶﾅ"]],
      ["人", ["人。人工のもの", "人。大工のもの"]],
    ] as const) {
      const g = open();
      for (const [i, text] of texts.entries()) {
        await g.insert.text(text, { source_id: `s${i}`, facts: { entities: [], relations: [] } });
      }
      const scores = (await g.search(query, { kinds: ["passage"] })).hits.map((h) => h.score);
      expect([scores.length, scores[0]], query).toEqual([2, scores[1]]);
      expect(scores[0]).toBeGreaterThan(0);
    }
  });

  it("finds words inside unspaced Thai, Lao, Khmer, and Burmese text", async () => {
    const g = open();
    const unspaced = [
      ["สมชายทำงานที่ธนาคารกรุงเทพ", "ธนาคาร"],
      ["ສົມພອນເຮັດວຽກຢູ່ທະນາຄານ", "ທະນາຄານ"],
      ["សុខដារាធ្វើការនៅធនាគារ", "ធនាគារ"],
      ["အောင်ကျော်သည်ဘဏ်တွင်အလုပ်လုပ်သည်", "ဘဏ်"],
    ] as const;
    for (const [i, [text]] of unspaced.entries())
      await g.insert.text(text, { source_id: `u${i}`, facts: { entities: [], relations: [] } });
    const found = [];
    for (const [, word] of unspaced) found.push((await g.search(word)).hits.map((h) => h.passage?.text));
    expect(found).toEqual(unspaced.map(([text]) => [text]));
  });

  it("splits unspaced questions at names and question words", async () => {
    const g = open();
    await g.insert.facts({ entities: ["张伟", "田中太郎", "สมชาย"].map((name) => ({ type: "Person", name })) });
    const reports = [];
    for (const q of ["张伟在哪里工作？", "田中太郎はどこで働いていますか？", "สมชายทำงานที่ไหน"])
      reports.push(await g.checkAnswerable(q));
    expect(reports.map((r) => [r.verdict, r.terms.map((t) => [t.term, t.status])])).toEqual([
      [
        "partial",
        [
          ["张伟", "entity"],
          ["工作", "missing"],
        ],
      ],
      [
        "partial",
        [
          ["田中太郎", "entity"],
          ["働", "missing"],
        ],
      ],
      [
        "partial",
        [
          ["สมชาย", "entity"],
          ["ทำงาน".normalize("NFKC"), "missing"],
        ],
      ],
    ]);
  });

  it("keeps question words inside words and covers lone characters", async () => {
    const g = open();
    const passages = ["ผ้าฝ้ายราคาสองร้อยบาท", "张伟住在北京", "田中太郎は東京の会社で働いています"];
    for (const [i, text] of passages.entries())
      await g.insert.text(text, { source_id: `p${i}`, facts: { entities: [], relations: [] } });
    await g.insert.facts({ entities: ["张伟", "田中太郎", "အောင်ကျော်"].map((name) => ({ type: "Person", name })) });
    const questions = [
      "ผ้าไหมราคาเท่าไหร่",
      "อาคารไหม้เมื่อไหร่",
      "အောင်ကျော်ဘာသာဘာသင်သလဲ",
      "张伟教几何吗",
      "张伟住哪里？",
      "田中太郎はどこで働いていますか？",
    ];
    const reports = [];
    for (const q of questions) reports.push(await g.checkAnswerable(q));
    expect(reports.map((r) => [r.verdict, ...r.terms.map((t) => `${t.term}:${t.status}`)])).toEqual([
      ["not_answerable", "ผ้าไหมราคา:missing"],
      ["not_answerable", "อาคารไหม้:missing"],
      ["partial", "အောင်ကျော်:entity", "ဘာသာဘာသင်:missing"],
      ["partial", "张伟:entity", "教几何:missing"],
      ["answerable", "张伟:entity", "住:passage"],
      ["answerable", "田中太郎:entity", "働:passage"],
    ]);
  });

  it("needs lone kanji and Korean syllables to stand alone", async () => {
    const g = open();
    const passages = [
      "田中太郎は銀行で働いています",
      "田中太郎の祖父は医者です",
      "田中太郎は住所を変えた",
      "민수는 집중을 좋아해요",
    ];
    for (const [i, text] of [...passages, "ひろしは学生です"].entries())
      await g.insert.text(text, { source_id: `p${i}`, facts: { entities: [], relations: [] } });
    await g.insert.facts({ entities: ["田中太郎", "민수", "ひろし"].map((name) => ({ type: "Person", name })) });
    const questions = [
      "田中太郎はどこへ行きましたか？",
      "田中太郎の父は誰ですか？",
      "田中太郎はどこに住んでいますか？",
      "민수 집 좋아해요?",
      "ひろしはどこ？",
    ];
    const reports = [];
    for (const q of questions) reports.push(await g.checkAnswerable(q));
    expect(reports.map((r) => [r.verdict, ...r.terms.map((t) => `${t.term}:${t.status}`)])).toEqual([
      ["partial", "田中太郎:entity", "行:missing"],
      ["partial", "田中太郎:entity", "父:missing"],
      ["partial", "田中太郎:entity", "住:missing"],
      ["partial", "민수:entity", "집:missing", "좋아해요:passage"],
      ["answerable", "ひろし:entity"],
    ]);
    await g.insert.text("田中太郎は北京に行きました", { source_id: "p5", facts: { entities: [], relations: [] } });
    const report = await g.checkAnswerable(questions[0]!);
    expect([report.verdict, ...report.terms.map((t) => `${t.term}:${t.status}`)]).toEqual([
      "answerable",
      "田中太郎:entity",
      "行:passage",
    ]);
  });

  it("tuned defaults rank the causing incident above generic systems", async () => {
    const g = await agentGraph();
    const found = await g.search("List every incident and the system that caused it.", { kinds: ["entity"], k: 8 });
    const systems = found.hits.filter((h) => h.id.startsWith("system:")).map((h) => h.score);
    expect(found.hits[0].id).toBe("incident:inc-114");
    expect(systems.every((s) => found.hits[0].score > s)).toBe(true);
  });

  it("tuned defaults keep the q19 dependency chain at budget", async () => {
    const g = await agentGraph();
    const res = await g.retrieve("If Keyring is unavailable, which systems are affected, directly or indirectly?", {
      numbered: true,
      budget_tokens: 110,
    });
    expect(res.context).toContain("Dockside -[DEPENDS_ON]-> Atlas Gateway");
  });

  it("corpus statistics count each section identity", async () => {
    const same = "# Keyring\n## Export pipeline\nnightly invoice job runs.";
    const other = "# Atlas\n## Export pipeline\nnightly invoice job runs.";
    const query = "keyring atlas export pipeline invoice";
    const score = async (docs: [string, string][]): Promise<number[]> => {
      const g = open();
      for (const [body, source] of docs) await g.insert.text(body, { source_id: source, chunking: "markdown" });
      return (await g.search(query, { kinds: ["passage"] })).hits.map((h) => h.score);
    };
    expect(
      await score([
        [same, "a"],
        [same, "b"],
      ]),
    ).not.toEqual(
      await score([
        [same, "a"],
        [other, "b"],
      ]),
    );
  });

  it("possessive query ranks the name above a contraction fragment", async () => {
    const g = open();
    await g.insert.text("Ann owns the ledger.", { source_id: "owner" });
    await g.insert.text("S S S S.", { source_id: "noise" });
    const found = await g.search("Ann's", { kinds: ["passage"] });
    expect(found.hits.map((h) => h.passage!.text)).toEqual(["Ann owns the ledger."]);
    expect(found.hits[0].matched).toEqual(["ann"]);
    await g.insert.text("Ca owns the backup.", { source_id: "negative-noise" });
    expect((await g.search("can’t", { kinds: ["passage"] })).hits).toEqual([]);
    await g.insert.facts({ entities: [{ type: "Letter", name: "S" }] });
    expect((await g.search("Ann’s", { kinds: ["entity"] })).hits.map((h) => h.id)).not.toContain("letter:s");
  });

  it("digit and acronym code parts rank the specific passage first", async () => {
    const g = open();
    await g.insert.text("parser parser.", { source_id: "generic" });
    await g.insert.text("HTTP2Parser handles requests.", { source_id: "specific" });
    const found = await g.search("http parser", { kinds: ["passage"] });
    expect(found.hits[0].passage!.source_id).toBe("specific");
    expect(found.hits[0].matched).toEqual(["http", "parser"]);
  });

  it("duplicate source copies do not change passage scores or order", async () => {
    const g = open();
    await g.insert.text("quartz routing", { source_id: "routing" });
    await g.insert.text("quartz", { source_id: "mineral" });
    const before = await g.search("quartz routing", { kinds: ["passage"] });
    for (let i = 0; i < 4; i++) await g.insert.text("quartz routing", { source_id: `copy-${i}` });
    const after = await g.search("quartz routing", { kinds: ["passage"] });
    expect(after.hits.map((h) => [h.passage!.text, h.score])).toEqual(
      before.hits.map((h) => [h.passage!.text, h.score]),
    );
  });

  it("lexical retrieve ranks code parts above a partial match", async () => {
    const g = open();
    await g.insert.facts({ entities: ["parser", "HTTP2Parser"].map((name) => ({ type: "Function", name })) });
    const found = await g.retrieve("http parser", { rerank: "lexical", numbered: true });
    expect(found.evidence![0].text).toBe("HTTP2Parser [Function]");
  });

  it("retrieve quotes a passage no entity reaches", async () => {
    const g = open();
    const memo = "Ann leads the team at Acme. The quarterly budget was cut by forty percent because revenue fell.";
    await g.insert.text(memo, { source_id: "memo" });
    await g.insert.text("Bob plays chess in Paris.", { source_id: "other" });
    const found = await g.retrieve("why was the budget cut", { numbered: true });
    expect(found.seeds).toEqual([]);
    expect(found.reason).toBeNull();
    expect(found.evidence!.map((e) => [e.kind, e.text])).toEqual([["passage", memo]]);
  });

  it("passage BM25 ranks concise evidence above word overlap", async () => {
    const g = open();
    const long = `Ann works at Acme. quartz ${"padding ".repeat(40)}`;
    const short = "Ann works at Acme. quartz.";
    await g.insert.text(long, { source_id: "long-2" });
    await g.insert.text(short, { source_id: "short" });
    const found = await g.retrieve("Ann quartz", { numbered: true });
    expect(found.evidence![0].text).toBe(short);
  });

  it("a passage with the query words together ranks above long passages with them apart", async () => {
    const g = open();
    const long =
      "Ann keeps the API docs in the wiki. The key for the vault is with Bob. Linear holds the tickets. ".repeat(5);
    const phrase = "The Linear API key is in the vault.";
    for (let i = 0; i < 8; i++) await g.insert.text(`Note ${i}. ${long}`, { source_id: `long-${i}` });
    await g.insert.text(phrase, { source_id: "phrase" });
    const found = (await g.search("linear api key", { kinds: ["passage"] })).hits;
    expect(found[0].passage!.source_id).toBe("phrase");
    expect(found[0].score).toBeGreaterThan(found[1].score);
    expect((await g.search("api docs wiki", { kinds: ["passage"] })).hits[0].passage!.source_id).toMatch(/^long-/);
    expect((await g.retrieve("where is the linear api key")).context).toContain(phrase);
  });

  it("phrase bonus needs the words next to each other in one sentence as written", async () => {
    const g = open();
    const texts: Record<string, string> = {
      phrase: "Rotate the API key monthly.",
      break: "API. Key rotation.",
      ordered: "API key rotation.",
      reversed: "Rotation API key.",
      camel: "apiKey unrelated vaultToken.",
      twin: "vaultToken unrelated apiKey.",
    };
    for (const [source, text] of Object.entries(texts)) await g.insert.text(text, { source_id: source });
    const scoresOf = async (query: string): Promise<Record<string, number>> =>
      Object.fromEntries(
        (await g.search(query, { kinds: ["passage"] })).hits.map((h) => [h.passage!.source_id, h.score]),
      );
    const plain = await scoresOf("api key");
    expect(plain.phrase).toBeGreaterThan(plain.break);
    const camel = await scoresOf("apiKey rotation");
    expect(camel.ordered).toBeGreaterThan(camel.reversed);
    const split = open();
    await split.insert.text("api key rotation.", { source_id: "b" });
    await split.insert.text("rotation api key.", { source_id: "a" });
    expect((await split.retrieve("apiKey rotation")).context.split("\n")[0]).toBe("SOURCE | api key rotation.");
    const vault = await scoresOf("key vault");
    expect(vault.camel).toBe(vault.twin);
    await g.insert.text("alpha\u00adBeta notes.", { source_id: "soft" });
    const soft = (await g.search("alpha beta", { kinds: ["passage"] })).hits;
    expect(soft.map((h) => [h.passage!.source_id, h.matched])).toEqual([["soft", ["alpha", "beta"]]]);
  });

  it("duplicate passage ties choose the lowest chunk id", async () => {
    const g = open();
    const text = "Ann works at Acme.";
    const hash = ids.contentHash(new TextEncoder().encode(text));
    const sources = ["one", "two"].sort((a, b) =>
      comparePy(ids.chunkId(ids.sourceVersionId(a, hash), 0), ids.chunkId(ids.sourceVersionId(b, hash), 0)),
    );
    for (const source of [...sources].reverse()) await g.insert.text(text, { source_id: source });
    const found = await g.retrieve("Ann", { numbered: true });
    expect(found.evidence!.filter((e) => e.kind === "passage").map((e) => e.id)).toEqual([
      ids.chunkId(ids.sourceVersionId(sources[0], hash), 0),
    ]);
    expect((await g.retrieve("Ann", { numbered: true })).context).toBe(found.context);
  });

  it("finds an emoji name and Arabic words with or without the article", async () => {
    const g = open();
    await g.entities.create("🚀🔥", "Project");
    const none = { entities: [], relations: [] };
    await g.insert.text("مدرسة كبيرة", { source_id: "bare", facts: none });
    await g.insert.text("زرت المدرسة", { source_id: "article", facts: none });
    expect((await g.search("🚀🔥", { kinds: ["entity"] })).hits.map((h) => h.id)).toEqual([
      ids.entityId("Project", "🚀🔥"),
    ]);
    for (const query of ["مدرسة", "المدرسة", "بالمدرسة"]) {
      const found = (await g.search(query, { kinds: ["passage"] })).hits;
      expect(found.map((h) => h.passage!.source_id).sort()).toEqual(["article", "bare"]);
    }
  });

  it("says a query of stopwords has no terms in search and retrieve", async () => {
    const g = open();
    await g.entities.create("Ann Lee", "Person");
    for (const query of ["where is it", "what is a", "I", "?!", "."]) {
      const reasons = [(await g.search(query)).reason, (await g.retrieve(query)).reason];
      expect(reasons, query).toEqual(["no_terms", "no_terms"]);
    }
    expect((await g.search("\u{1f680}")).reason).toBe("no_matches");
    expect([(await g.search("zebra")).reason, (await g.retrieve("zebra")).reason]).toEqual([
      "no_matches",
      "no_seeds_matched",
    ]);
  });

  it("numbers only the passages with number_passages_only", async () => {
    const g = open();
    const facts = {
      entities: [
        { type: "Person", name: "Ann Lee" },
        { type: "Company", name: "Acme" },
      ],
      relations: [{ from_entity: "person:ann-lee", type: "WORKS_AT", to_entity: "company:acme" }],
    };
    await g.insert.text("Ann Lee works at Acme.", { source_id: "note", facts });
    const found = await g.retrieve("Ann Lee", { numbered: 3, number_passages_only: true });
    expect(found.evidence!.map((e) => [e.n, e.kind])).toEqual([[3, "passage"]]);
    const graph = found.context_records.filter((r) => r.kind !== "passage");
    expect(graph.length > 0 && graph.every((r) => r.n === null)).toBe(true);
  });

  it("says the query matches only entities stored later", async () => {
    const g = open();
    await g.entities.create("Ann Lee", "Person");
    expect((await g.retrieve("Ann Lee", { as_of: "1999-01-01" })).reason).toBe("stored_later");
    expect((await g.retrieve("zebra", { as_of: "1999-01-01" })).reason).toBe("no_seeds_matched");
    await g.insert.facts({ decisions: [{ title: "Deploy on Fridays" }] });
    await g.insert.text("Lunch is at noon.", { source_id: "note", facts: { entities: [], relations: [] } });
    for (const query of ["deploy", "lunch"]) {
      expect((await g.retrieve(query, { as_of: "1999-01-01" })).reason, query).toBe("stored_later");
    }
    const embed = async (texts: string[]) => texts.map((t) => (/Car|automobile/.test(t) ? [1, 0] : [0, 1]));
    const cars = open({ embedder: { embed } });
    await cars.entities.create("Car", "Thing");
    for (const [query, reason] of [
      ["automobile", "stored_later"],
      ["zebra", "no_seeds_matched"],
    ] as const) {
      expect((await cars.retrieve(query, { seeds: "embeddings", as_of: "1999-01-01" })).reason).toBe(reason);
    }
  });

  it("search ranks entities and passages with code-aware words", async () => {
    const g = await codeGraph();
    const found = await g.search("charge card", { types: ["function", "File"] });
    expect(found.tiers).toEqual({ seeds: "bm25", rerank: "off" });
    expect(hits(found).filter((h) => h[0] === "entity")).toEqual([
      ["entity", "function:billing.charge_card", ["card", "charge"]],
      ["entity", "function:billing.chargecard", ["card", "charge"]],
      ["entity", "file:billing", ["card"]],
    ]);
    const passage = found.hits.find((h) => h.kind === "passage")!;
    expect([passage.entity, found.hits[0]!.passage, passage.matched]).toEqual([null, null, ["card", "charge"]]);
    expect(passage.passage!.text).toBe("Ann charges every card on Monday.");
    const hash = ids.contentHash(new TextEncoder().encode(passage.passage!.text));
    const versions = Object.fromEntries(["note", "copy"].map((s) => [s, ids.sourceVersionId(s, hash)]));
    const lowest = Object.values(versions)
      .map((sv) => ids.chunkId(sv, 0))
      .sort(comparePy)[0];
    expect([passage.id, versions[passage.passage!.source_id]]).toEqual([lowest, passage.passage!.source_version]);
    expect(scores(found)).toEqual(descending(scores(found)));
    expect(hits(await g.search("chargeCard", { kinds: ["entity"] })).slice(0, 2)).toEqual([
      ["entity", "function:billing.chargecard", ["card", "charge", "chargecard"]],
      ["entity", "function:billing.charge_card", ["card", "charge"]],
    ]);
    expect(hits(await g.search("cards.py", { types: ["function"], k: 1 }))).toEqual([
      ["entity", "function:billing.chargecard", ["cards", "py"]],
    ]);
    expect((await g.search("charge card", { kinds: ["passage"] })).hits.map((h) => h.kind)).toEqual(["passage"]);
  });

  it("search breaks BM25 ties by id before applying k", async () => {
    const g = open();
    for (const id of ["place:b", "place:a"]) await g.entities.create("North depot", "Place", { id });
    await g.entities.create("Container", "Thing", { id: "thing:c" });
    await g.relations.create("place:b", "HOLDS", "thing:c");
    await g.maintenance.decay({ dry_run: false });

    const search = async (k: number) =>
      (await g.search("North depot", { k, kinds: ["entity"], seeds: "bm25", rerank: "off" })).hits;
    const first = await search(1);
    const both = await search(2);
    expect(both.map((h) => h.id)).toEqual(["place:a", "place:b"]);
    expect(both[0]!.score).toBe(both[1]!.score);
    expect(both[0]!.entity!.relevance!).toBeLessThan(both[1]!.entity!.relevance!);
    expect(first).toEqual(both.slice(0, 1));
  });

  it("search types include schema subtypes", async () => {
    const g = open({
      schema: { entities: [{ name: "Person" }, { name: "Manager", parent: "Person" }, { name: "Place" }] },
    });
    await g.insert.facts({ entities: ["Person", "Manager", "Place"].map((type) => ({ type, name: `Ann ${type}` })) });
    const ids = async (type: string) => (await g.search("ann", { types: [type] })).hits.map((h) => h.id).sort();
    expect(await ids("person")).toEqual(["manager:ann-manager", "person:ann-person"]);
    expect(await ids("Manager")).toEqual(["manager:ann-manager"]);
  });

  it("search reranks the hits on one scale", async () => {
    const g = await codeGraph({ reranker });
    const custom = await g.search("charge card");
    expect([custom.tiers.rerank, custom.hits[0]!.id]).toEqual(["custom", "function:billing.chargecard"]);
    const off = await g.search("Monday charges", { rerank: "off" });
    const lexical = await g.search("Monday charges", { rerank: "lexical" });
    expect(lexical.tiers).toEqual({ seeds: "bm25", rerank: "lexical" });
    expect(lexical.hits.map((h) => h.id).sort()).toEqual(off.hits.map((h) => h.id).sort());
    expect(scores(lexical)).toEqual(descending(scores(lexical)));
    expect(scores(lexical)).not.toEqual(scores(off));
  });

  it("explain splits each score into its parts", async () => {
    const g = await codeGraph();
    await g.insert.text("Ann pays with the charge card on Monday.", { source_id: "long" });
    const found = (await g.search("charge card", { explain: true })).hits;
    expect(new Set(found.map((h) => h.kind))).toEqual(new Set(["entity", "passage"]));
    for (const { parts, score } of found) {
      expect([parts!.embedding, parts!.rerank]).toEqual([null, null]);
      expect(parts!.words! + parts!.substring! + parts!.phrase!).toBeCloseTo(score, 6);
    }
    expect(found.some((h) => h.kind === "entity" && h.parts!.substring)).toBe(true);
    expect(found.some((h) => h.kind === "passage" && h.parts!.phrase)).toBe(true);
    const seeds = (await g.retrieve("charge card", { explain: true })).seeds;
    const entityParts = found.filter((h) => h.kind === "entity").map((h) => h.parts);
    expect(seeds.map((s) => s.parts)).toEqual(entityParts.slice(0, seeds.length));
    const ranked = (await g.search("charge card", { rerank: "lexical", explain: true })).hits;
    expect(ranked.every((h) => h.parts!.rerank === h.score)).toBe(true);
    expect("parts" in (await g.search("charge card")).hits[0]!).toBe(false);
    expect("parts" in (await g.retrieve("charge card")).seeds[0]!).toBe(false);
  });

  it("search reads the graph as of a time and skips replaced passages", async () => {
    const g = open();
    await g.insert.text("Ann paints murals.", { source_id: "note" });
    await pause();
    const before = new Date();
    await pause();
    await g.insert.text("Ann paints portraits.", { source_id: "note", replace_source: true });
    await g.insert.facts({ entities: [{ type: "Style", name: "Mural Painting" }] });
    const now = await g.search("paints", { kinds: ["passage"] });
    expect(now.hits.map((h) => h.passage!.text)).toEqual(["Ann paints portraits."]);
    const then = await g.search("murals", { known_at: before });
    expect(then.hits.flatMap((h) => (h.passage ? [h.passage.text] : []))).toEqual(["Ann paints murals."]);
    expect(then.hits.map((h) => h.id)).not.toContain("style:mural-painting");
    expect((await g.search("murals")).hits.map((h) => h.id)).toContain("style:mural-painting");
  });

  it("a full passage cache drops every eighth entry", () => {
    const cache = new Map<string, number>();
    for (let i = 0; i <= 40_000; i++) remember(cache, String(i), i);
    expect(cache.size).toBe(35_001);
    expect([0, 1, 7, 8, 9, 40_000].map((i) => cache.has(String(i)))).toEqual([false, true, true, false, true, true]);
  });

  it("search and retrieve tokenize each passage once", async () => {
    const g = open();
    Object.defineProperty(g.store, "passageIndex", { value: undefined });
    const texts = ["Ann charges every card on Monday.", "Bob paints murals in Zurich on Fridays."];
    for (const [i, text] of texts.entries()) await g.insert.text(text, { source_id: `s${i}` });
    passageDocs.clear();
    const first = await g.search("charge card", { kinds: ["passage"] });
    const cached = new Map(passageDocs);
    const reads = vi.spyOn(passageDocs, "get");
    const writes = vi.spyOn(passageDocs, "set");
    expect(await g.search("charge card", { kinds: ["passage"] })).toEqual(first);
    expect((await g.retrieve("Ann charges card")).context).toContain("Ann charges every card");
    expect(writes).not.toHaveBeenCalled();
    const [ann, bob] = texts.map((text) => ids.contentHash(new TextEncoder().encode(`\n${text}`)));
    const read = (key: string): number => reads.mock.calls.filter(([k]) => k === key).length;
    expect(read(ann!)).toBe(read(bob!));
    expect(cached.get(ann!)).toEqual(passageWords("", texts[0]!).slice(0, 3));
    expect(cached.size).toBe(texts.length);
    expect([...cached].every(([key, doc]) => passageDocs.get(key) === doc)).toBe(true);
    vi.restoreAllMocks();
  });

  it("checks many terms and reports hub-only pairs", async () => {
    const g = open();
    await expect(g.checkAnswerable("x", { depth: 5 })).rejects.toThrow("depth must be between 1 and 4, got 5");
    const leaves = 55;
    await g.insert.facts({
      entities: [
        { type: "Thing", name: "hub" },
        ...Array.from({ length: leaves }, (_, i) => ({ type: "Thing", name: `leaf${i}` })),
      ],
      relations: Array.from({ length: leaves }, (_, i) => ({
        type: "HAS",
        from_entity: "thing:hub",
        to_entity: `thing:leaf${i}`,
      })),
    });
    const hub = await g.checkAnswerable("leaf0 and leaf1", { terms: ["leaf0", "leaf1"], depth: 2 });
    expect(hub.verdict).toBe("uncertain");
    expect(hub.hub_only).toEqual([["leaf0", "leaf1"]]);

    const chained = open();
    await chained.insert.facts({
      entities: Array.from({ length: 300 }, (_, i) => ({ type: "Thing", name: `term${i}` })),
      relations: Array.from({ length: 299 }, (_, i) => ({
        type: "NEXT",
        from_entity: `thing:term${i}`,
        to_entity: `thing:term${i + 1}`,
      })),
    });
    const chain = await chained.checkAnswerable("all terms", {
      terms: Array.from({ length: 300 }, (_, i) => `term${i}`),
      depth: 3,
    });
    expect(chain.terms).toHaveLength(300);
    expect(chain.missing).toEqual([]);
    expect(chain.connected).toBe(false);
    expect(chain.hub_only).toEqual([]);
    expect(chain.verdict).toBe("uncertain");
  });

  it("search keeps only the passages and entities of the given sources", async () => {
    const g = open();
    await g.insert.text("Ann moved to Lisbon.", {
      source_id: "turn-1",
      facts: { entities: [{ type: "City", name: "Lisbon" }] },
    });
    await g.insert.text("Lisbon trams are yellow.", { source_id: "turn-2", facts: { entities: [] } });
    const ids = (result: SearchResult) => result.hits.map((h) => h.passage?.source_id ?? h.id).sort(comparePy);
    expect(ids(await g.search("Lisbon", { source_ids: ["turn-2"] }))).toEqual(["turn-2"]);
    expect(ids(await g.search("Lisbon", { source_ids: ["turn-1"] }))).toEqual(["city:lisbon", "turn-1"]);
    await expect(g.search("a", { source_ids: [] })).rejects.toThrow("source_ids must name at least one source id");
  });

  it("search validates its arguments", async () => {
    const g = open();
    const cases: Array<[string, object, string]> = [
      [" ", {}, "query cannot be empty"],
      ["a", { kinds: [] }, "kinds must name at least one kind"],
      ["a", { kinds: ["edge"] }, "kinds must be entity or passage, got 'edge'"],
      ["a", { types: [] }, "types must name at least one type"],
      ["a", { k: 0 }, "k must be >= 1, got 0"],
      ["a", { explain: 1 }, "explain must be a boolean, got number"],
    ];
    for (const [query, options, message] of cases) await expect(g.search(query, options)).rejects.toThrow(message);
  });
}

await forEachStore("search", suite);
