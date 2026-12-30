import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { checkCitations, SelfGraph, ValidationError } from "../src/index.js";
import { SessionEvidence } from "../src/internal/sessionEvidence.js";
import { callTool, close, configure } from "../src/mcp.js";
import { DEFAULT_SETTINGS } from "../src/runtime.js";
import { buildCli, forEachStore, freshGraphs, runCli, type StoreSpec, tempDir, tempKuzu, uniqueNs } from "./helpers.js";

const FACTS = {
  entities: [
    { type: "Person", name: "Ann" },
    { type: "Company", name: "Acme" },
  ],
  relations: [{ from_entity: "person:ann", type: "CEO_OF", to_entity: "company:acme", properties: { since: 2019 } }],
};

it("splits sentences after closing punctuation and keeps abbreviations in continuations", () => {
  const evidence = [{ n: 1, kind: "passage", id: "p1", text: "Ann acquired Globex Corp. next." }];
  for (const first of [
    'Bob said "No."',
    "Bob asked “Why?”",
    "Bob refused (for now!)",
    "Bob said 'No.'",
    "Bob said ‘No.’",
    "Bob said «No.»",
    "He runs (Acme Corp.)",
  ]) {
    const report = checkCitations(`${first} Ann acquired Globex [1].`, evidence);
    expect([report.uncited, report.unsupported]).toEqual([[first], []]);
  }

  const report = checkCitations("Ann (“Globex Corp.” next) acquired Globex [1].", evidence);
  expect(report.ok).toBe(true);
});

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "cite");
  const graph = async (): Promise<SelfGraph> => {
    const g = open();
    await g.insert.facts(FACTS);
    await g.insert.text("Acme hired 40 engineers.", { source_id: "note" });
    return g;
  };

  it("finds and cites a word split by an invisible format character", async () => {
    for (const hidden of ["\u00ad", "\u2060"]) {
      const text = `The sur${hidden}charge on high in${hidden}comes is due.`;
      const g = open();
      await g.insert.text(text, { source_id: "doc", facts: { entities: [], relations: [] } });
      expect((await g.search("surcharge incomes")).hits).toHaveLength(1);
      const passage = [{ n: 1, kind: "passage", id: "p", text }];
      expect(checkCitations("The surcharge on high incomes is due [1].", passage).ok).toBe(true);
      const plain = [{ n: 1, kind: "passage", id: "p", text: text.replaceAll(hidden, "") }];
      expect(checkCitations(`${text.slice(0, -1)} [1].`, plain).ok).toBe(true);
    }
    const bought = "บริษัทแอคมี\u200bซื้อ\u200bบริษัทโกลเบ็กซ์";
    const thai = [{ n: 1, kind: "passage", id: "p", text: `${bought}\u200bในปี 2021` }];
    expect(checkCitations(`${bought} [1].`, thai).ok).toBe(true);
  });

  it("numbers every record and lists the evidence", async () => {
    const g = await graph();
    const plain = await g.retrieve("Ann Acme engineers");
    expect("evidence" in plain).toBe(false);
    const result = await g.retrieve("Ann Acme engineers", { numbered: true });
    const lines = result.context.split("\n");
    expect(lines[0]).toBe("SOURCE #1 | Acme hired 40 engineers.");
    expect(result.evidence!.map((r) => r.n)).toEqual(lines.map((_, i) => i + 1));
    expect(lines.map((line) => line.split(" | ").slice(1).join(" | "))).toEqual(result.evidence!.map((r) => r.text));
    expect(result.evidence![0]!.kind).toBe("passage");
    expect(result.evidence![0]!.id).toMatch(/^sv:.*:chunk:/);
    expect(plain.context).toBe(lines.map((line, i) => line.replace(` #${i + 1} |`, " |")).join("\n"));
    const later = await g.retrieve("Acme engineers", { numbered: 7 });
    expect(later.evidence![0]!.n).toBe(7);
    expect(later.context.startsWith("SOURCE #7 | ")).toBe(true);
    expect((await g.retrieve("Ann", { numbered: true, budget_tokens: 1 })).evidence).toEqual([]);
    await expect(g.retrieve("Ann", { numbered: 0 })).rejects.toThrow("numbered must be >= 1, got 0");
    await expect(g.retrieve("Ann", { numbered: "1" as never })).rejects.toThrow(
      "numbered must be an integer, got string",
    );
  });

  it("reports unknown, uncited, and unsupported citations", async () => {
    const g = await graph();
    const result = await g.retrieve("Ann Acme engineers", { numbered: true });
    const ceo = result.evidence!.find((r) => r.text.includes("CEO_OF"))!.n;
    const answer = `Ann is CEO of Acme [${ceo}]. Acme hired 40 engineers.[1]\nIt is in Berlin [1, 9]! Bob runs it [1]. Yes.\nCarol owns Globex [99].`;
    expect(await g.checkCitations(answer, result)).toEqual({
      ok: false,
      unknown: [9, 99],
      uncited: ["Yes."],
      unsupported: [
        { sentence: "It is in Berlin [1, 9]!", cited: [1, 9], missing: ["Berlin"], closest: null },
        { sentence: "Bob runs it [1].", cited: [1], missing: ["Bob", "runs"], closest: null },
      ],
    });
    const good = `Ann is CEO of Acme since 2019 [${ceo}].\n\nAcme has 40 engineers [1].`;
    expect(checkCitations(good, result).ok).toBe(true);
    expect(checkCitations(good, JSON.parse(JSON.stringify(result))).ok).toBe(true);
    expect(checkCitations(good, result.evidence).ok).toBe(true);
    const plain = await g.retrieve("Ann");
    for (const unnumbered of [plain, { foo: 1 }, { evidence: null }, []]) {
      const check = () => checkCitations(good, unnumbered);
      expect(check).toThrow(
        expect.objectContaining({
          message: "evidence holds no numbered records; check against the result of a numbered retrieve",
          field: "evidence",
        }),
      );
    }
    const bad = () => checkCitations(good, [{ n: "1", text: "x" }]);
    expect(bad).toThrow(ValidationError);
    expect(bad).toThrow("evidence must be a retrieve result");
    expect(() => checkCitations(null as never, [])).toThrow("answer must be a string, got null");
  });
}

await forEachStore("citations", suite);

const dir = tempDir("sg-cite-cli-");
const cli = (args: string[]) =>
  runCli(["--store", "kuzu", "--uri", join(dir, "cli.kuzu"), ...args], {
    env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined },
  });

beforeAll(buildCli);
afterAll(close);

it("prints numbered evidence and checks an answer file against it", () => {
  const facts = join(dir, "facts.json");
  writeFileSync(facts, JSON.stringify(FACTS));
  expect(cli(["insert", "facts", facts]).code).toBe(0);
  expect(cli(["insert", "text", "Acme hired 40 engineers.", "--source-id", "note"]).code).toBe(0);
  const evidence = join(dir, "evidence.json");
  writeFileSync(evidence, JSON.stringify(cli(["retrieve", "Ann", "Acme", "--numbered"]).out));
  const answer = join(dir, "answer.txt");
  writeFileSync(answer, "Acme hired 40 engineers [1]. Globex did too [1].");
  const report = cli(["check-citations", answer, "--evidence", evidence]).out as { unsupported: unknown };
  expect(report.unsupported).toEqual([
    { sentence: "Globex did too [1].", cited: [1], missing: ["Globex"], closest: null },
  ]);
});

it("passes a refusal and reads ranges, footnotes, and lenticular brackets", () => {
  const evidence = [
    { n: 1, kind: "relation", id: "r1", text: "Ann -[WORKS_AT]-> Acme" },
    { n: 2, kind: "relation", id: "r2", text: "Bob -[WORKS_AT]-> Acme" },
    { n: 3, kind: "passage", id: "p3", text: "Bob lives in Berlin." },
  ];
  for (const [answer, uncited, unsupported] of [
    ["I don't know.", [], []],
    ["The graph does not say.", [], []],
    ["I cannot answer. Nothing is known. None of the sources say.", [], []],
    ["Ann never answered.", ["Ann never answered."], []],
    ["Ann does not work at Acme.", ["Ann does not work at Acme."], []],
    ["Ann and Bob work at Acme [1-2]. Ann works at Acme [^1]. Bob works at Acme 【2】。", [], []],
    ["It ran in [2021-2022].", ["It ran in [2021-2022]."], []],
    ["Bob lives in Paris [1, 3].", [], [[[1, 3], ["Paris"], 3]]],
    ["Ann lives in Rome [1–3].", [], [[[1, 2, 3], ["Rome"], 1]]],
    ["Carol is in Rome [1].", [], [[[1], ["Carol", "Rome"], null]]],
  ] as Array<[string, string[], Array<[number[], string[], number | null]>]>) {
    const report = checkCitations(answer, evidence);
    const got = report.unsupported.map((u) => [u.cited, u.missing, u.closest]);
    expect([report.ok, report.uncited, got], answer).toEqual([
      !uncited.length && !unsupported.length,
      uncited,
      unsupported,
    ]);
  }
  expect(checkCitations("Ann works at Acme [1-900].", evidence).unknown).toEqual([900]);
  expect(checkCitations(`Ann works at Acme [${2n ** 70n}].`, evidence).unknown).toEqual([2 ** 70]);
});

it("exits 1 when the report is not ok, and an empty answer is not ok", () => {
  const evidence = { evidence: [{ n: 1, text: "Ann Lee is the CEO of Acme." }] };
  expect(["", " \n ", "[1]"].map((text) => checkCitations(text, evidence).ok)).toEqual([false, false, false]);
  const path = join(dir, "lee.json");
  const answer = join(dir, "lee.txt");
  writeFileSync(path, JSON.stringify(evidence));
  for (const [text, code] of [
    ["Ann Lee is the CEO of Acme [1].", 0],
    ["Ann Lee is the CEO of Globex [1].", 1],
    ["", 1],
  ] as const) {
    writeFileSync(answer, text);
    const run = cli(["check-citations", answer, "--evidence", path]);
    expect([run.code, (run.out as { ok: boolean }).ok]).toEqual([code, code === 0]);
  }
});

it("continues MCP numbering across retrieves and resets it on a namespace switch", async () => {
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri: tempKuzu("sg-cite-mcp-"), namespace: uniqueNs("cite") });
  type Evidence = { evidence: Array<{ n: number; text: string }> };
  await callTool("insert_facts", { facts: FACTS });
  const first = ((await callTool("retrieve", { query: "Ann", numbered: true })).result as Evidence).evidence;
  const second = ((await callTool("retrieve", { query: "Acme", numbered: true })).result as Evidence).evidence;
  expect("evidence" in ((await callTool("retrieve", { query: "Acme" })).result as object)).toBe(false);
  expect([...first, ...second].map((r) => r.n)).toEqual([...first, ...second].map((_, i) => i + 1));
  const last = second.find((r) => r.text.includes("CEO_OF"))!.n;
  const checked = () => callTool("check_citations", { answer: `Ann is CEO of Acme [${last}].` });
  const leads = await callTool("check_citations", {
    answer: `Ann is CEO of Acme [${last}]. Ann leads Acme [${last}].`,
  });
  expect((leads.result as { unsupported: unknown }).unsupported).toEqual([
    { sentence: `Ann leads Acme [${last}].`, cited: [last], missing: ["leads"], closest: last },
  ]);
  expect(await checked()).toMatchObject({ result: { ok: true } });
  await callTool("use_namespace", { namespace: uniqueNs("cite-other") });
  const failed = await checked();
  expect(failed).toMatchObject({
    isError: true,
    result: {
      code: "invalid_argument",
      error: "no numbered retrieve in this session; call retrieve with numbered true first",
    },
  });
  expect("field" in (failed.result as object)).toBe(false);
});

it("never gives concurrent MCP retrieves in one session the same number", async () => {
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri: tempKuzu("sg-cite-race-"), namespace: uniqueNs("cite") });
  type Evidence = { evidence: Array<{ n: number; text: string }> };
  await callTool("insert_facts", { facts: FACTS });
  const [first, second] = (
    await Promise.all(["Ann", "Acme"].map((query) => callTool("retrieve", { query, numbered: true })))
  ).map((r) => (r.result as Evidence).evidence);
  const numbers = [...first!, ...second!].map((r) => r.n).sort((a, b) => a - b);
  expect(numbers).toEqual(numbers.map((_, i) => i + 1));
  const [a, b] = [first!, second!].map((held) => held.find((r) => r.text.includes("CEO_OF"))!.n);
  const checked = await callTool("check_citations", { answer: `Ann is CEO of Acme [${a}]. Ann runs Acme [${b}].` });
  const report = checked.result as { unknown: number[]; unsupported: Array<{ missing: string[] }> };
  expect([report.unknown, report.unsupported.map((u) => u.missing)]).toEqual([[], [["runs"]]]);
});

it("keeps no evidence from MCP retrieves overtaken by a namespace switch", async () => {
  const first = uniqueNs("cite");
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri: tempKuzu("sg-cite-switch-"), namespace: first });
  type Evidence = { evidence: Array<{ n: number; text: string }> };
  await callTool("insert_facts", { facts: FACTS });
  const retrieve = SelfGraph.prototype.retrieve;
  let begin = () => {};
  let release = () => {};
  const started = new Promise<void>((resolve) => (begin = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  const spy = vi.spyOn(SelfGraph.prototype, "retrieve").mockImplementation(async function (this: SelfGraph, ...args) {
    begin();
    await released;
    return retrieve.apply(this, args);
  });
  try {
    const calls = ["Ann", "Acme"].map((query) => callTool("retrieve", { query, numbered: true }));
    await started;
    await callTool("use_namespace", { namespace: uniqueNs("cite-other") });
    await callTool("use_namespace", { namespace: first });
    release();
    for (const { result } of await Promise.all(calls)) expect((result as Evidence).evidence).not.toEqual([]);
  } finally {
    spy.mockRestore();
  }
  expect(await callTool("check_citations", { answer: "Ann is CEO of Acme [1]." })).toMatchObject({
    isError: true,
    result: { error: "no numbered retrieve in this session; call retrieve with numbered true first" },
  });
  const fresh = ((await callTool("retrieve", { query: "Ann", numbered: true })).result as Evidence).evidence;
  expect(fresh[0]!.n).toBe(1);
  const cited = fresh.find((r) => r.text.includes("CEO_OF"))!.n;
  expect(await callTool("check_citations", { answer: `Ann is CEO of Acme [${cited}].` })).toMatchObject({
    result: { ok: true },
  });
});

it("keeps one copy of a repeated MCP evidence record under every number", async () => {
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri: tempKuzu("sg-cite-kept-"), namespace: uniqueNs("cite") });
  type Evidence = { evidence: Array<{ n: number; kind: string; id: string; text: string }> };
  const call = async (tool: string, args: Record<string, unknown>) => {
    const { result, isError } = await callTool(tool, args);
    expect(isError, JSON.stringify(result)).toBe(false);
    return result;
  };
  const note = "Acme hired 40 engineers.";
  await call("insert_facts", { facts: FACTS });
  await call("insert_text", { text: note, source_id: "note", metadata: { desk: "news" } });
  const issued: Evidence["evidence"] = [];
  const ask = async () => {
    const queries = ["Ann Acme", "Acme", "Ann"];
    const results = await Promise.all(queries.map((query) => call("retrieve", { query, numbered: true })));
    for (const result of results) issued.push(...(result as Evidence).evidence);
  };
  const hold = vi.spyOn(SessionEvidence.prototype, "hold");
  try {
    await ask();
    await ask();
    await call("update_entity", { id: "person:ann", properties: { role: "director" } });
    await call("forget_source", { source_id: "note", mode: "erase" });
    await call("insert_text", { text: note, source_id: "memo" });
    await ask();

    issued.sort((a, b) => a.n - b.n);
    expect(issued.map((r) => r.n)).toEqual(issued.map((_, i) => i + 1));
    const keys = issued.map(({ kind, id, text }) => ({ kind, id, text }));
    const distinct = new Set(keys.map((key) => JSON.stringify(key))).size;
    const [held, ...others] = new Set(hold.mock.contexts as SessionEvidence[]);
    expect(others).toEqual([]);
    expect(new Set(held!.records).size).toBe(distinct);
    expect(distinct).toBeLessThan(keys.length);
    expect(held!.records).toEqual(keys);
    expect(new Set(keys.filter((r) => r.kind === "passage" && r.text === note).map((r) => r.id)).size).toBe(2);

    const leads = issued.filter((r) => r.text.includes("CEO_OF")).map((r) => r.n);
    expect(leads.length).toBeGreaterThan(3);
    const answer = leads.map((n) => `Ann is CEO of Acme [${n}].`).join(" ");
    expect(await call("check_citations", { answer })).toMatchObject({ ok: true });
    const ann = issued.filter((r) => r.id === "person:ann").map((r) => r.n);
    const [old, now] = [ann[0]!, ann.at(-1)!];
    expect(
      await call("check_citations", { answer: `Ann is director [${old}]. Ann is director [${now}].` }),
    ).toMatchObject({ unsupported: [{ cited: [old], missing: ["director"] }] });
    const next = issued.length + 1;
    expect(await call("check_citations", { answer: `Ann [${next}].` })).toMatchObject({ unknown: [next] });

    await call("use_namespace", { namespace: uniqueNs("cite-other") });
    expect(held).toEqual(new SessionEvidence());
  } finally {
    hold.mockRestore();
  }
});

it("checks lowercase words, and one entity record per claim", () => {
  const evidence = [
    { n: 1, kind: "entity", id: "person:priya-raman", text: "Priya Raman (Person)" },
    { n: 2, kind: "entity", id: "team:platform-team", text: "Platform Team (Team)" },
    { n: 3, kind: "relation", id: "r1", text: "Priya Raman WORKS_AT Acme. Acme stores orders in Postgres." },
  ];
  const answers: Record<string, string[]> = {
    "Priya Raman leads the Platform Team [1, 2].": ["leads", "Platform", "Team"],
    "Priya Raman is in the Platform Team [1, 2].": ["Platform", "Team"],
    "Priya Raman owns a robot named zed [1].": ["owns", "robot", "named", "zed"],
    "Acme stores orders in mysql [3].": ["mysql"],
    "Acme stores orders in MySQL [3].": ["MySQL"],
  };
  for (const [answer, missing] of Object.entries(answers)) {
    const report = checkCitations(answer, evidence);
    expect([report.ok, report.unsupported.map((u) => u.missing)]).toEqual([false, [missing]]);
  }
  for (const answer of [
    "Priya Raman works at Acme [3].",
    "Priya Raman is a person [1].",
    "Acme stores orders [1, 3].",
  ]) {
    expect(checkCitations(answer, evidence).ok).toBe(true);
  }
});

it("keeps abbreviations inside cited sentences while splitting real sentence ends", () => {
  const evidence = [
    {
      n: 1,
      kind: "passage",
      id: "p1",
      text: "Duke Energy Corp. and NextEra Energy, Inc. and Chevron Corp. operate U.S. utilities. No. 1",
    },
    { n: 2, kind: "passage", id: "p2", text: "European grid assets expanded." },
  ];
  for (const answer of [
    "Duke Energy Corp. operates utilities [1].",
    "Duke Energy Corp. operates No. 1 [1].",
    "NextEra Energy, Inc. and Chevron Corp. operate U.S. utilities [1].",
    "NextEra Energy, Inc. operates in the U.S. [1] European grid assets expanded [2].",
  ]) {
    expect(checkCitations(answer, evidence).ok).toBe(true);
  }
  const ev = [
    { n: 1, kind: "passage", id: "p1", text: "Ann acquired Globex." },
    { n: 2, kind: "passage", id: "p2", text: "She leads sales." },
  ];
  for (const [answer, first] of [
    ["Bob said no. Ann acquired Globex [1].", "Bob said no."],
    ["Acme Corp. She leads sales [2].", "Acme Corp."],
    ["Bob said no. she leads sales [2].", "Bob said no."],
  ] as const) {
    const report = checkCitations(answer, ev);
    expect([report.uncited, report.unsupported]).toEqual([[first], []]);
  }
  const split = checkCitations("U.S. utilities operate. European grid assets expanded [2].", evidence);
  expect([split.uncited, split.unsupported]).toEqual([["U.S. utilities operate."], []]);
  const splitQ = checkCitations("Did it operate in the U.S.? European grid assets expanded [2].", evidence);
  expect([splitQ.ok, splitQ.uncited, splitQ.unsupported]).toEqual([false, ["Did it operate in the U.S.?"], []]);
  const uncited = checkCitations("Duke Energy Corp. operates in the U.S.", evidence);
  expect([uncited.ok, uncited.uncited]).toEqual([false, ["Duke Energy Corp. operates in the U.S."]]);
});

it("checkCitations skips function words but not acronyms and names", () => {
  for (const [answer, text, missing] of [
    ["Le plafond est fixé à 32 600 € par enfant pour les familles [1].", "Plafond fixé 32 600 € enfant.", ["familles"]],
    ["Für einen Antrag mit einem Formular [1].", "Antrag Formular", []],
    ["Les familles ont un plafond [1].", "Familles plafond", []],
    ["À Paris, une famille per ora [1].", "Paris famille ora", []],
    ["The UN sanctioned Iran [1].", "The EU sanctioned Iran.", ["UN"]],
    ["UN sanctioned Iran [1].", "The EU sanctioned Iran.", ["UN"]],
    ["Ed met Al about Y, OS and NAS [1].", "Met.", ["Ed", "Al", "Y", "OS", "NAS"]],
  ] as const) {
    const report = checkCitations(answer, [{ n: 1, kind: "passage", id: "p1", text }]);
    expect(report.unsupported.flatMap((u) => u.missing)).toEqual(missing);
  }
});

it("checkCitations ignores romance and German function words and elisions", () => {
  const evidence = [
    { n: 1, kind: "passage", id: "p1", text: "Le plafond est fixé à 32 600 € et la majoration à 100 € par enfant." },
  ];
  expect(checkCitations("Le plafond de la majoration est de 100 € par enfant [1].", evidence).ok).toBe(true);
  const report = checkCitations("Le plafond du quotient familial s'élève à 32 600 € [1].", evidence);
  expect(report.unsupported.map((u) => u.missing)).toEqual([["quotient", "familial", "élève"]]);
  const english = [{ n: 1, kind: "passage", id: "p1", text: "Cells need oxygen." }];
  expect(checkCitations("Cells die without oxygen [1].", english).unsupported.map((u) => u.missing)).toEqual([
    ["die", "without"],
  ]);
  expect(checkCitations("Cells need l'2 oxygen [1].", english).unsupported.map((u) => u.missing)).toEqual([["l", "2"]]);
  const two = [{ n: 1, kind: "passage", id: "p1", text: "Cells need 2 oxygen." }];
  expect(checkCitations("Cells need l'_2 oxygen [1].", two).unsupported.map((u) => u.missing)).toEqual([["l"]]);
  const modifier = [{ n: 1, kind: "passage", id: "p1", text: "L\u02bcenfant dort." }];
  expect(checkCitations("L\u02bcenfant dort [1].", modifier).ok).toBe(true);
});

it("rejects two evidence records with one number, in either order", () => {
  const good = { n: 1, kind: "passage", id: "p1", text: "The fee is 25 dollars." };
  const other = { n: 1, kind: "passage", id: "p2", text: "Unrelated text about reporting." };
  for (const evidence of [[good, other], [other, good], { evidence: [good, { ...good, n: 2 }, other] }]) {
    const check = () => checkCitations("The fee is 25 dollars [1].", evidence);
    expect(check).toThrow(ValidationError);
    expect(check).toThrow(
      expect.objectContaining({
        message:
          "evidence has more than one record numbered 1; give each record its own number, as a numbered retrieve does",
        field: "evidence",
      }),
    );
  }
});
it("ignores discourse markers and plain prepositions, whatever their case", () => {
  const evidence = [
    { n: 1, kind: "passage", id: "p1", text: "The rule requires a firm to keep records for six years." },
  ];
  for (const answer of [
    "Under the rule, a firm must keep records for six years [1].",
    "A firm must keep records for six years under the rule [1].",
    "However, a firm must keep records for six years [1].",
    "Therefore a firm must keep records within six years [1].",
    "Moreover, upon the rule a firm thus keeps records because of six years [1].",
  ]) {
    expect(checkCitations(answer, evidence).ok).toBe(true);
  }
  const report = checkCitations("However, a bank must keep files for six years [1].", evidence);
  expect(report.unsupported.map((u) => u.missing)).toEqual([["bank", "files"]]);
  for (const [answer, text, missing] of [
    ["Recruit owns Indeed [1].", "Recruit owns Glassdoor.", ["Indeed"]],
    ["Ann rides Via [1].", "Ann rides Uber.", ["Via"]],
    ["HOWEVER, Ann rides Uber [1].", "Ann rides Uber.", ["HOWEVER"]],
    ["Indeed, Ann rides Uber [1].", "Ann rides Uber.", []],
  ] as const) {
    const found = checkCitations(answer, [{ n: 1, kind: "passage", id: "p1", text }]);
    expect(found.unsupported.flatMap((u) => u.missing)).toEqual(missing);
  }
});

it("supports with the best entity record in any order, and keeps clitics whole", () => {
  const team = { n: 1, kind: "entity", id: "team:platform-team", text: "Platform Team (Team)" };
  const head = {
    n: 2,
    kind: "entity",
    id: "person:priya-raman",
    text: "Priya Raman (Person) {role=head of Platform Team}",
  };
  for (const evidence of [
    [team, head],
    [
      { ...head, n: 1 },
      { ...team, n: 2 },
    ],
  ]) {
    expect(checkCitations("Priya Raman is head of Platform Team [1, 2].", evidence).ok).toBe(true);
    const report = checkCitations("Priya Raman leads Platform Team [1, 2].", evidence);
    expect(report.unsupported.map((u) => u.missing)).toEqual([["leads"]]);
  }
  const relation = [{ n: 1, kind: "relation", id: "r1", text: "Ann -[CEO_OF]-> Acme" }];
  expect(checkCitations("Ann is Acme's CEO [1].", relation).ok).toBe(true);
  expect(checkCitations("ANN IS ACME'S CEO [1].", relation).ok).toBe(true);
  for (const answer of [
    "Ann doesn't run Acme [1].",
    "Ann can't run Acme [1].",
    "Ann won’t run Acme [1].",
    "Can't Ann run Acme [1].",
  ]) {
    expect(checkCitations(answer, relation).unsupported.map((u) => u.missing)).toEqual([["run"]]);
  }
});
