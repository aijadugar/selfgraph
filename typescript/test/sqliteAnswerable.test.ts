import { join } from "node:path";
import { expect, it } from "vitest";
import { type AnswerabilityReport, SelfGraph, SQLiteStore } from "../src/index.js";
import { answerReports, fillGraph, random } from "./answerableGraphs.js";
import { tempDir } from "./helpers.js";

const sqlite = process.getBuiltinModule?.("node:sqlite") as typeof import("node:sqlite");
const dir = tempDir("selfgraph-answerable-");
function build(rand: () => number, path: string): Promise<SelfGraph> {
  return fillGraph(rand, (schema) => new SelfGraph(new SQLiteStore(path), { namespace: "ans", schema }));
}

it.skipIf(sqlite === undefined)("reads the answer-key index for the full scan's checkAnswerable report", async () => {
  for (let trial = 0; trial < 10; trial++) {
    const path = join(dir, `${trial}.sqlite`);
    const g = await build(random(trial + 1), path);
    const indexed = await answerReports(g, random(trial + 100));
    const store = g.store as unknown as Record<string, unknown>;
    store.answerCandidates = undefined;
    expect(await answerReports(g, random(trial + 100))).toEqual(indexed);
    delete store.answerCandidates;
    await g.close();
    const db = new sqlite.DatabaseSync(path);
    db.exec("DROP TABLE entity_terms_v5");
    db.close();
    const reopened = new SelfGraph(new SQLiteStore(path), { namespace: "ans", schema: g.schema ?? undefined });
    expect(await answerReports(reopened, random(trial + 100))).toEqual(indexed);
    await reopened.close();
  }
});

it.skipIf(sqlite === undefined)("reads only the entities a term names on checkAnswerable", async () => {
  const store = new SQLiteStore(":memory:");
  const g = new SelfGraph(store, { namespace: "ans" });
  const people = Array.from({ length: 400 }, (_, i) => ({ name: `Person ${i}`, type: "Person" }));
  const knows = Array.from({ length: 45 }, (_, i) => ({
    from_entity: `person:person-${i * 9}`,
    type: "KNOWS",
    to_entity: "company:acme",
  }));
  await g.insert.facts({ entities: [...people, { name: "Acme", type: "Company" }], relations: knows });
  const spied = store as unknown as { rows?: (sql: string, params?: readonly unknown[]) => unknown[] };
  const rows = spied.rows!.bind(store);
  let read = 0;
  spied.rows = (sql, params) => {
    const out = rows(sql, params);
    read += out.length;
    return out;
  };
  const missing = await g.checkAnswerable("Where does Zorblax work?");
  const named = await g.checkAnswerable("Does Person 9 know Acme?");
  delete spied.rows;
  expect(read).toBeLessThan(160);
  expect(missing.verdict).toBe("not_answerable");
  expect(named.verdict).toBe("answerable");
  await g.close();
});

/**
 * Write to the nodes table as an SDK without the answer-key table does: add an entity, rename one, delete one.
 */
function oldWriter(path: string, name: string, drop: string[] = []): void {
  const db = new sqlite.DatabaseSync(path);
  for (const obj of drop) db.exec(`DROP ${obj.endsWith("dirty") ? "TABLE" : "TRIGGER"} IF EXISTS ${obj}`);
  const ids = db
    .prepare("SELECT id FROM nodes WHERE label = 'Entity' ORDER BY id")
    .all()
    .map((r) => r.id as string);
  const docOf = (id: string) => JSON.parse(db.prepare("SELECT doc FROM nodes WHERE id = ?").get(id)!.doc as string);
  const added = {
    ...docOf(ids[0]!),
    id: `person:${name.toLowerCase()}`,
    type: "Person",
    name,
    aliases: [`${name} Jr`],
  };
  db.prepare(
    "INSERT INTO nodes(ns, id, label, doc) VALUES (?, ?, 'Entity', ?) " +
      "ON CONFLICT(ns, id) DO UPDATE SET label = excluded.label, doc = excluded.doc",
  ).run("ans", added.id, JSON.stringify(added));
  db.prepare("UPDATE nodes SET doc = ? WHERE id = ?").run(
    JSON.stringify({ ...docOf(ids[1]!), name: `${name}son` }),
    ids[1]!,
  );
  db.prepare("DELETE FROM nodes WHERE id = ?").run(ids[0]!);
  db.close();
}

async function sameAsFullScan(path: string, read_only = false): Promise<string[]> {
  const g = new SelfGraph(new SQLiteStore(path, { read_only }), { namespace: "ans" });
  const questions = ["Zorblax", "Zorblax Jr", "Zorblaxson", "Plimby", "Plimbyson", "Acme", "Bob"].map(
    (n) => `Who is ${n}?`,
  );
  const indexed: AnswerabilityReport[] = [];
  for (const q of questions) indexed.push(await g.checkAnswerable(q));
  const store = g.store as unknown as Record<string, unknown>;
  store.answerCandidates = undefined;
  const full: AnswerabilityReport[] = [];
  for (const q of questions) full.push(await g.checkAnswerable(q));
  expect(indexed).toEqual(full);
  await g.close();
  return indexed.map((r) => r.verdict);
}

it.skipIf(sqlite === undefined)("sees on checkAnswerable the entities an older SDK wrote to the file", async () => {
  const path = join(dir, "old.sqlite");
  const g = new SelfGraph(new SQLiteStore(path), { namespace: "ans" });
  const people = ["Ann", "Bob", "Cy", "Di"].map((name) => ({ name, type: "Person" }));
  await g.insert.facts({ entities: [{ name: "Acme", type: "Company" }, ...people] });
  await g.checkAnswerable("Where is Acme?");
  oldWriter(path, "Zorblax");
  await g.close();
  expect((await sameAsFullScan(path, true)).slice(0, 3)).toEqual(["answerable", "answerable", "answerable"]);
  expect((await sameAsFullScan(path)).slice(0, 3)).toEqual(["answerable", "answerable", "answerable"]);
  const db = new sqlite.DatabaseSync(path);
  expect(db.prepare("SELECT count(*) AS n FROM entity_terms_v5_dirty").get()!.n).toBe(0);
  expect(db.prepare("SELECT count(*) AS n FROM entity_terms_v5 WHERE id = 'person:zorblax'").get()!.n).toBeGreaterThan(
    0,
  );
  db.close();
  oldWriter(path, "Plimby", [
    "entity_terms_v5_insert",
    "entity_terms_v5_update",
    "entity_terms_v5_delete",
    "entity_terms_v5_dirty",
  ]);
  expect((await sameAsFullScan(path)).slice(3)).toEqual([
    "answerable",
    "answerable",
    "not_answerable",
    "not_answerable",
  ]);
});

const UNSPACED_CASES: [string[], string, string[]][] = [
  [["张三", "东京大学"], "张三在东京大学工作吗", ["张三", "东京大学", "工作"]],
  [["山田", "東京"], "山田先生は東京タワーにいますか", ["山田", "先生", "東京", "タワー"]],
  [["สมชาย", "กรุงเทพ"], "สมชายทำงานที่กรุงเทพไหม", ["สมชาย", "ทำงานที่", "กรุงเทพ"]],
];

async function unspacedReports(path: string): Promise<AnswerabilityReport[]> {
  const g = new SelfGraph(new SQLiteStore(path), { namespace: "ans" });
  const store = g.store as unknown as Record<string, unknown>;
  const out: AnswerabilityReport[] = [];
  for (const [names, question] of UNSPACED_CASES) {
    await g.insert.facts({ entities: names.map((name) => ({ name, type: "Person" })) });
    const indexed = await g.checkAnswerable(question);
    store.answerCandidates = undefined;
    expect(await g.checkAnswerable(question)).toEqual(indexed);
    delete store.answerCandidates;
    out.push(indexed);
  }
  await g.close();
  return out;
}

it.skipIf(sqlite === undefined)("splits unspaced questions at names on checkAnswerable like a full scan", async () => {
  const path = join(dir, "unspaced.sqlite");
  const expected = UNSPACED_CASES.map(([, , terms]) => terms.map((t) => t.normalize("NFKC")));
  const first = await unspacedReports(path);
  expect(first.map((r) => r.terms.map((t) => t.term))).toEqual(expected);
  expect(first.map((r) => r.verdict)).toEqual(["partial", "partial", "partial"]);
  let db = new sqlite.DatabaseSync(path);
  db.exec("DELETE FROM entity_terms_v5 WHERE key LIKE 'head:%'");
  db.exec("ALTER TABLE entity_terms_v5 RENAME TO entity_terms");
  db.exec("ALTER TABLE entity_terms_v5_dirty RENAME TO entity_terms_dirty");
  db.close();
  expect((await unspacedReports(path)).map((r) => r.terms.map((t) => t.term))).toEqual(expected);
  db = new sqlite.DatabaseSync(path);
  const names = db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'entity_terms%'").all();
  db.close();
  expect(new Set(names.map((r) => r.name))).toEqual(
    new Set(["", "_id", "_dirty", "_insert", "_update", "_delete"].map((part) => `entity_terms_v5${part}`)),
  );
});

it.skipIf(sqlite === undefined)("rebuilds answer keys written before irregular plurals", async () => {
  const path = join(dir, "plurals.sqlite");
  const asked = ["Childrens Fund", "Children Fund", "child fund", "Fraud Matrices", "fraud matrix"];
  let g = new SelfGraph(new SQLiteStore(path), { namespace: "ans" });
  await g.insert.facts({ entities: ["Childrens Fund", "Fraud Matrices"].map((name) => ({ name, type: "Program" })) });
  expect((await g.checkAnswerable("x", { terms: asked })).missing).toEqual([]);
  await g.close();
  let db = new sqlite.DatabaseSync(path);
  db.exec("UPDATE entity_terms_v5 SET key = REPLACE(key, 'word:child', 'word:children')");
  db.exec("UPDATE entity_terms_v5 SET key = REPLACE(key, 'word:matrix', 'word:matrice')");
  db.exec("ALTER TABLE entity_terms_v5 RENAME TO entity_terms_v4");
  db.close();
  g = new SelfGraph(new SQLiteStore(path), { namespace: "ans" });
  expect((await g.checkAnswerable("x", { terms: asked })).missing).toEqual([]);
  await g.close();
  db = new sqlite.DatabaseSync(path);
  const old = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'entity_terms_v4%'").get()!.n;
  db.close();
  expect(old).toBe(0);
});

it.skipIf(sqlite === undefined)(
  "folds full-width letters like entity ids in search, retrieve, and checkAnswerable",
  async () => {
    const path = join(dir, "wide.sqlite");
    let g = new SelfGraph(new SQLiteStore(path), { namespace: "ans" });
    await g.insert.facts({
      entities: [
        { name: "Ｈｙｄｒａ Ｌａｂｓ", type: "Company" },
        { name: "Orbit Works", type: "Company" },
        { name: "Ann", type: "Person" },
      ],
      relations: [{ from_entity: "person:ann", type: "WORKS_AT", to_entity: { name: "Hydra Labs", type: "Company" } }],
    });
    const cases = [
      ["Hydra Labs", "company:hydra-labs"],
      ["hydra", "company:hydra-labs"],
      ["Ｏｒｂｉｔ", "company:orbit-works"],
    ];
    for (const [query, eid] of cases) {
      expect((await g.search(query)).hits.map((h) => h.id)).toEqual([eid]);
      expect((await g.retrieve(`who works at ${query}`)).seeds.map((s) => s.id)).toContain(eid);
      expect((await g.checkAnswerable(`who works at ${query}`, { terms: [query] })).verdict).toBe("answerable");
    }
    await g.close();
    const db = new sqlite.DatabaseSync(path);
    db.exec("UPDATE entity_terms_v5 SET key = REPLACE(REPLACE(key, 'hydra', 'ｈｙｄｒａ'), 'labs', 'ｌａｂｓ')");
    db.exec("ALTER TABLE entity_terms_v5 RENAME TO entity_terms_v3");
    db.close();
    g = new SelfGraph(new SQLiteStore(path), { namespace: "ans" });
    const report = await g.checkAnswerable("who works at Hydra Labs", { terms: ["Hydra Labs"] });
    await g.close();
    expect(report.verdict).toBe("answerable");
  },
);
