import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SelfGraph, SQLiteStore } from "../src/index.js";
import type { PassageCorpus, PassageRows, PassageSource, PassageStems } from "../src/protocols.js";
import { PassageScan, passageDocs, passageWords } from "../src/retrieval.js";
import { narrow, WORD_INDEX, widen } from "../src/stores/sqlite.js";
import { runCli } from "./helpers.js";

const sqlite = process.getBuiltinModule?.("node:sqlite");
const QUERIES = [
  "invoice retry policy",
  "Who owns the invoice retry?",
  "parseInvoiceLine error handling",
  "Zürich office",
  "日本語の検索",
  "nothing here matches zzz",
  "the of and",
];
const WORDS = ["invoice", "retry", "policy", "acme", "zurich", "owner", "日本", "検索", "zzz"];

/** List the stems a chunk holds. @param held (PassageStems): the index. @param no (number): the chunk. @return (unknown[]): each stem's place, the stem, and its count, in order. */
const places = (held: PassageStems, no: number): Array<[number, string, number]> =>
  [...held]
    .flatMap(
      ([word, found]): Array<[number, string, number]> =>
        found.has(no) ? [[found.get(no)![0], word, found.get(no)![1]]] : [],
    )
    .sort((a, b) => a[0] - b[0]);

describe.skipIf(!sqlite)("the SQLite passage index", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "passage-index-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const open = (name: string): [SelfGraph, SQLiteStore] => {
    const store = new SQLiteStore(join(dir, name));
    return [new SelfGraph(store, { namespace: "words" }), store];
  };
  const snapshot = async (store: SQLiteStore): Promise<Map<string, unknown[]>> => {
    await store.initialize();
    const [rows, held] = (await store.passageIndex("words", WORDS))!;
    const orders = await store.passageOrders([...rows.keys()]);
    return new Map([...rows.values()].map(({ no, id, ...row }) => [id, [row, places(held, no), orders.get(no)]]));
  };
  const answers = async (g: SelfGraph): Promise<unknown[]> => {
    const found: unknown[] = [];
    for (const query of QUERIES) {
      const { hits } = await g.search(query, { kinds: ["passage"], k: 50, explain: true });
      found.push(hits, (await g.retrieve(query)).context);
    }
    return found;
  };
  const sameAsScan = async (g: SelfGraph, store: SQLiteStore): Promise<void> => {
    passageDocs.clear();
    const indexed = await answers(g);
    expect(passageDocs.size).toBe(0);
    Object.defineProperty(store, "passageIndex", { value: undefined, configurable: true });
    const scanned = await answers(g);
    Reflect.deleteProperty(store, "passageIndex");
    expect(indexed).toEqual(scanned);
  };
  const load = async (g: SelfGraph): Promise<void> => {
    const vocabulary =
      "invoice retry policy owner Mara Acme Zürich office parseInvoiceLine retryPolicy error 日本語 検索".split(" ");
    for (let i = 0; i < 30; i++) {
      const line = (at: number): string =>
        Array.from({ length: 9 }, (_, j) => vocabulary[(i * 7 + at * 5 + j * (1 + (i % 4))) % vocabulary.length]).join(
          " ",
        );
      const text = `# Part ${i % 4}\n\n${[0, 1, 2, 3].map((at) => `${line(at)}.`).join("\n")}`;
      await g.insert.text(text, { source_id: `s${i}`, chunking: "markdown" });
    }
    for (let i = 0; i < 3; i++) await g.insert.text("The invoice retry policy is shared.", { source_id: `same${i}` });
  };
  const reads = (store: SQLiteStore): string[] => {
    const inner = store as unknown as { rows(sql: string, params?: unknown): unknown };
    const rows = inner.rows.bind(store);
    const seen: string[] = [];
    inner.rows = (sql, params) => {
      if (sql.startsWith("SELECT no, id, version")) seen.push(sql);
      return rows(sql, params);
    };
    return seen;
  };
  const kept = (store: SQLiteStore): PassageRows | undefined =>
    (store as unknown as { passages?: { rows: PassageRows } }).passages?.rows;
  const indexed = (name: string): unknown[] => {
    const db = new sqlite!.DatabaseSync(join(dir, name));
    const rows = db
      .prepare("SELECT no, id, (SELECT count(*) FROM passage_chunks_v2_dirty) AS n FROM passage_chunks_v2")
      .all();
    db.close();
    return rows;
  };

  it("holds the words of every current chunk", async () => {
    const [g, store] = open("words.sqlite");
    await load(g);
    const found = await snapshot(store);
    const chunks = await store.matchNodes("words", "Chunk", { limit: 1000 });
    expect([...found.keys()].sort()).toEqual(chunks.map((c) => c.id).sort());
    for (const { id, section, text } of chunks) {
      const [length, counts, order, digests] = passageWords((section as string) || "", (text as string).trim());
      const [identity, quoted, body] = digests;
      const version = (id as string).split(":chunk:")[0];
      const held = [...counts]
        .map(([word, n], at) => [at, word, n])
        .filter(([, word]) => WORDS.includes(word as string));
      expect(found.get(id as string)).toEqual([{ version, identity, quoted, body, length }, held, order]);
    }
    const words = [...found.values()].flatMap(([, held]) =>
      (held as Array<[number, string, number]>).map(([, w]) => w),
    );
    expect(new Set(words)).toEqual(new Set(WORDS.slice(0, -1)));
    await g.close();
  });

  it("equals an index built anew after edits", async () => {
    const [g, store] = open("edits.sqlite");
    await load(g);
    const before = await snapshot(store);
    await g.insert.text("Mara owns the invoice retry now.", { source_id: "s1", replace_source: true });
    await g.sources.retire("s2");
    await g.sources.erase("s3");
    await g.insert.text("A new invoice error.", { source_id: "late" });
    const edited = await snapshot(store);
    expect(edited).not.toEqual(before);
    await g.close();
    const db = new sqlite!.DatabaseSync(join(dir, "edits.sqlite"));
    const names = db.prepare("SELECT type, name FROM sqlite_master WHERE name GLOB 'passage_*_v2*'").all();
    expect(names.length).toBeGreaterThan(5);
    for (const { type, name } of names.reverse()) if (type !== "index") db.exec(`DROP ${type} IF EXISTS ${name}`);
    db.close();
    const [again, rebuilt] = open("edits.sqlite");
    expect(await snapshot(rebuilt)).toEqual(edited);
    await again.close();
  });

  it("takes the words of an erased source out of the file", async () => {
    const [g, store] = open("erased.sqlite");
    await g.insert.text("the passphrase is xylophonequartz", { source_id: "secret" });
    await g.insert.text("the invoice retry policy", { source_id: "kept" });
    expect((await store.passageIndex("words", ["xylophonequartz"]))![1].size).toBe(1);
    await g.sources.erase("secret");
    expect((await store.passageIndex("words", ["xylophonequartz"]))![1].size).toBe(0);
    await g.close();
    const files = readdirSync(dir).filter((f) => f.startsWith("erased.sqlite"));
    const bytes = Buffer.concat(files.map((f) => readFileSync(join(dir, f))));
    expect(bytes.includes("xylophonequartz")).toBe(false);
    expect(bytes.includes("invoice")).toBe(true);
  });

  it("ranks like a scan through edits and erasure", async () => {
    const [g, store] = open("ranked.sqlite");
    await load(g);
    await sameAsScan(g, store);
    await g.insert.text("Mara owns the invoice retry now.", { source_id: "s1", replace_source: true });
    await g.sources.retire("s2");
    await g.sources.erase("s3");
    await g.insert.text("A new invoice error.", { source_id: "late" });
    await sameAsScan(g, store);
    await g.close();
  });

  it("serves a new process without counting any passage again", async () => {
    const [g] = open("process.sqlite");
    await load(g);
    const { hits } = await g.search("invoice retry", { kinds: ["passage"], k: 50 });
    await g.close();
    const before = indexed("process.sqlite");
    expect(before.length).toBeGreaterThan(0);
    const flags = ["--store", "sqlite", "--uri", join(dir, "process.sqlite"), "--namespace", "words"];
    const found = runCli([...flags, "search", "invoice retry", "--kind", "passage", "--k", "50"]);
    expect(found.code, found.err).toBe(0);
    expect((found.out as { hits: unknown }).hits).toEqual(JSON.parse(JSON.stringify(hits)));
    expect(hits.length).toBeGreaterThan(0);
    expect(indexed("process.sqlite")).toEqual(before);
  });

  it("reads only the passages of an entity's sources in retrieve by id", async () => {
    const [g] = open("by-id.sqlite");
    await load(g);
    await g.insert.facts({ entities: [{ type: "Person", name: "Nobody Known" }] });
    for (let i = 0; i < 8; i++) await g.insert.text(`Ilse Brandt reads book ${i}.`, { source_id: `ilse${i}` });
    passageDocs.clear();
    await g.retrieve(null, { entity_ids: ["person:nobody-known"] });
    expect(passageDocs.size).toBe(0);
    const { context_records: records } = await g.retrieve(null, { entity_ids: ["thing:ilse-brandt"], depth: 0 });
    expect(records.filter((r) => r.kind === "passage")).toHaveLength(8);
    expect(passageDocs.size).toBe(8);
    expect(indexed("by-id.sqlite")).toEqual([]);
    await g.close();
  });

  it("gives what a scan gives", async () => {
    const [g, store] = open("scan.sqlite");
    await load(g);
    await store.initialize();
    const read = async (source: PassageSource): Promise<unknown[]> => {
      const [rows, held] = (await source.passageIndex("words", WORDS))!;
      const orders = await source.passageOrders([...new Set([...held.values()].flatMap((found) => [...found.keys()]))]);
      const names = await source.passageHolders("words", [["acme"], ["acme", "mara"], ["zzz"]], 1000);
      const found = [...rows.values()].map(({ no, id, ...row }) => [id, [row, places(held, no), orders.get(no)]]);
      return [
        new Map(found as Array<[string, unknown]>),
        names.map((nos) => new Set([...nos].map((no) => rows.get(no)!.id))),
      ];
    };
    const indexed = await read(store);
    expect(await read(new PassageScan(store, "words", null, null))).toEqual(indexed);
    expect((indexed[1] as Array<Set<string>>).map((ids) => ids.size > 0)).toEqual([true, true, false]);
    const version = [...(indexed[0] as Map<string, unknown>).keys()][0]!.split(":chunk:")[0]!;
    const source = (await store.getNode("words", "SourceVersion", version))!.source_id as string;
    const [only] = await new PassageScan(store, "words", null, new Set([source])).passageIndex("words", []);
    expect(only.size).toBeGreaterThan(0);
    expect(new Set([...only.values()].map((row) => row.version))).toEqual(new Set([version]));
    await g.close();
  });

  it("holds no readable word, and gives a word the same number as the Python SDK", async () => {
    const [g, store] = open("numbered.sqlite");
    await store.initialize();
    const db = new sqlite!.DatabaseSync(join(dir, "numbered.sqlite"));
    db.prepare("UPDATE passage_salt_v2 SET salt = ?").run(Uint8Array.from({ length: 16 }, (_, i) => i));
    await g.insert.text("invoice 日本", { source_id: "s" });
    expect((await store.passageIndex("words", ["invoice", "日本"]))![1].size).toBe(2);
    const held = db.prepare(
      "SELECT v.word FROM passage_words_v2 w JOIN passage_vocabulary_v2 v ON v.no = w.word ORDER BY w.first",
    );
    expect(held.all().map((r) => r.word)).toEqual([4592393271973, 15707920101857]);
    expect(db.prepare("SELECT words FROM passage_orders_v2").get()!.words).toBe("1,1");
    db.close();
    await g.close();
  });

  const versions = (name: string, add?: { version: number; alone: boolean }): Map<number, number> => {
    const db = new sqlite!.DatabaseSync(join(dir, name));
    const named = db
      .prepare("SELECT type, name, sql FROM sqlite_master WHERE sql LIKE '%passage\\_%' ESCAPE '\\'")
      .all() as Array<{ type: string; name: string; sql: string }>;
    if (add) {
      const mine = [...named].reverse();
      if (add.alone) for (const { type, name } of mine) db.exec(`DROP ${type} IF EXISTS ${name}`);
      const rank = ["table", "index", "trigger"];
      for (const { sql } of named.sort((a, b) => rank.indexOf(a.type) - rank.indexOf(b.type))) {
        db.exec(sql.replaceAll("_v2", `_v${add.version}`));
      }
      db.exec(
        `INSERT INTO passage_chunks_v${add.version}(ns, id, version, identity, quoted, body, length) SELECT ns, id, ` +
          "substr(id, 1, instr(id, ':chunk:') - 1), zeroblob(32), zeroblob(32), randomblob(32), 1 FROM nodes " +
          "WHERE label = 'Chunk'",
      );
    }
    const held = new Map<number, number>();
    for (const version of [1, 2, 3]) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(`passage_chunks_v${version}`)) continue;
      held.set(version, db.prepare(`SELECT count(*) AS n FROM passage_chunks_v${version}`).get()!.n as number);
    }
    db.close();
    return held;
  };

  it("reads a file with an older index in full, and then indexes it anew", async () => {
    const [g] = open("older.sqlite");
    await load(g);
    const before = await answers(g);
    await g.close();
    expect([...versions("older.sqlite", { version: 1, alone: true }).keys()]).toEqual([1]);
    const reader = new SelfGraph(new SQLiteStore(join(dir, "older.sqlite"), { read_only: true }), {
      namespace: "words",
    });
    expect(await answers(reader)).toEqual(before);
    await reader.close();
    const [again] = open("older.sqlite");
    expect(await answers(again)).toEqual(before);
    await again.close();
    expect([...versions("older.sqlite").keys()]).toEqual([2]);
  });

  it.each([1, 3])("keeps its index beside the one of a release with number %i", async (version) => {
    const [g] = open("both.sqlite");
    await load(g);
    const before = await answers(g);
    await g.close();
    const held = versions("both.sqlite", { version, alone: false });
    expect(new Set(held.keys())).toEqual(new Set([2, version]));
    for (let i = 0; i < 3; i++) {
      const [again, store] = open("both.sqlite");
      const inner = store as unknown as { writeWords(ns: string, rows: unknown[]): void };
      inner.writeWords = () => expect.unreachable("the index is built again");
      expect(await answers(again)).toEqual(before);
      await again.close();
    }
    expect(versions("both.sqlite")).toEqual(held);
    const [last] = open("both.sqlite");
    await last.sources.erase("s3");
    await last.close();
    expect(versions("both.sqlite")).toEqual(new Map([...held].map(([v, n]) => [v, n - 1])));
  });

  it("reads in full when a newer release removed the index of an open graph", async () => {
    const [g] = open("removed.sqlite");
    await load(g);
    const before = await answers(g);
    expect([...versions("removed.sqlite", { version: 3, alone: true }).keys()]).toEqual([3]);
    expect(await answers(g)).toEqual(before);
    await g.insert.text("the quokka policy", { source_id: "late" });
    expect((await g.search("quokka", { kinds: ["passage"] })).hits).toHaveLength(1);
    await g.close();
    const [again, store] = open("removed.sqlite");
    await sameAsScan(again, store);
    await again.close();
    expect([...versions("removed.sqlite").keys()].sort()).toEqual([2, 3]);
  });

  it.each(["search", "retrieve", "retrieve by meaning"])(
    "answers a %s alike when its index goes in the middle",
    async (ask) => {
      const embed = async (texts: string[]): Promise<number[][]> =>
        texts.map((t) => [t.toLowerCase().split("invoice").length, t.toLowerCase().split("retry").length, 1]);
      const store = new SQLiteStore(join(dir, "middle.sqlite"));
      const g = new SelfGraph(store, { namespace: "words", embedder: { embed } });
      await load(g);
      const rerank = ask.includes("meaning") ? "embeddings" : "off";
      const answer = (): Promise<unknown> =>
        ask === "search"
          ? g.search("invoice retry policy", { kinds: ["passage"], k: 50, explain: true })
          : g.retrieve("Who owns the invoice retry of Acme?", { rerank });
      const before = await answer();
      const read = store.passageIndex.bind(store);
      let removed = 0;
      store.passageIndex = async (ns, words) => {
        const index = await read(ns, words);
        if (index) removed += [...versions("middle.sqlite", { version: 3, alone: true }).keys()].length;
        return index;
      };
      expect(await answer()).toEqual(before);
      expect(removed).toBe(1);
      await g.close();
    },
  );

  it("never finds another word or passage by a number another process freed", async () => {
    const [g, store] = open("freed.sqlite");
    await g.insert.text("the policy is kept", { source_id: "kept" });
    await snapshot(store);
    await g.insert.text("invoice", { source_id: "last" });
    const [rows] = (await store.passageIndex("words", ["invoice"]))!;
    const old = Math.max(...rows.keys());
    const inner = store as unknown as { wordNumbers(words: Iterable<string>): Map<string, number> };
    const numbers = inner.wordNumbers.bind(store);
    let fresh = 0;
    inner.wordNumbers = (words) => {
      const found = numbers(words);
      const db = new sqlite!.DatabaseSync(join(dir, "freed.sqlite"));
      db.prepare("DELETE FROM nodes WHERE label = 'Chunk' AND id = ?").run(rows.get(old)!.id);
      const word = db.prepare("INSERT INTO passage_vocabulary_v2(word) VALUES (77)").run().lastInsertRowid;
      const chunk =
        "INSERT INTO passage_chunks_v2(ns, id, version, identity, quoted, body, length) " +
        "SELECT ns, 'quokka', version, identity, quoted, body, length FROM passage_chunks_v2";
      fresh = Number(db.prepare(chunk).run().lastInsertRowid);
      db.prepare("INSERT INTO passage_words_v2 VALUES (?, ?, 1, 0)").run(word, fresh);
      db.prepare("INSERT INTO passage_orders_v2 VALUES (?, ?, ?)").run(fresh, String(word), new Uint8Array(2));
      db.close();
      return found;
    };
    const [found] = await store.passageHolders("words", [["invoice"]], 10);
    Reflect.deleteProperty(store, "wordNumbers");
    expect(fresh).toBeGreaterThan(old);
    expect(found!.has(fresh)).toBe(false);
    expect((await store.passageOrders([old])).size).toBe(0);
    await g.close();
  });

  it("gets a new number when the word rules change", () => {
    const rules = JSON.parse(
      readFileSync(new URL("../../tests/fixtures/word_rules.json", import.meta.url), "utf8"),
    ) as { index: number; digest: string; texts: Array<[string, string]> };
    const counted = rules.texts.map(([section, text]) => {
      const [length, counts, order] = passageWords(section, text);
      return [length, [...counts], [...order]];
    });
    const digest = createHash("sha256").update(JSON.stringify(counted)).digest("hex");
    expect(
      [WORD_INDEX, digest],
      "the word rules changed, so files hold an index of the old ones: rename its tables to the next _v number in " +
        "sqlite.py and sqlite.ts, and set that number and the new digest in tests/fixtures/word_rules.json",
    ).toEqual([rules.index, rules.digest]);
  });

  it.each([0, 60])("looks at a text repeated under many sections once, beside %i other passages", async (others) => {
    let looked = 0;
    const counted = (group: number[]): number[] =>
      new Proxy(group, {
        get: (target, key, self) => {
          if (typeof key === "string" && /^\d+$/.test(key)) looked += 1;
          return Reflect.get(target, key, self);
        },
      });
    const line =
      "The heater in the office on the second floor of the building is broken again, and it will stay cold until " +
      "the landlord sends a person who can repair the old boiler in the cellar before winter.";
    const seen: number[] = [];
    for (const sections of [100, 400]) {
      const [g, store] = open(`repeated-${sections}.sqlite`);
      const text = Array.from({ length: sections }, (_, i) => `# Page${i}\n\n${line}`).join("\n\n");
      await g.insert.text(text, { source_id: "big", chunking: "markdown", chunk_size: 40, chunk_overlap: 0 });
      for (let i = 0; i < others; i++) {
        await g.insert.text(`Person ${i} repairs an old boiler in cellar ${i}.`, { source_id: `o${i}` });
      }
      const read = store.passageIndex.bind(store);
      store.passageIndex = async (ns, words) => {
        const index = await read(ns, words);
        let corpus: PassageCorpus | undefined;
        Object.defineProperty(index![0], "corpus", {
          configurable: true,
          get: () => corpus,
          set: (value: PassageCorpus) => {
            const groups = new Map([...new Set(value.twins.values())].map((group) => [group, counted(group)]));
            corpus = { ...value, twins: new Map([...value.twins].map(([no, group]) => [no, groups.get(group)!])) };
          },
        });
        return index;
      };
      looked = 0;
      expect((await g.retrieve("who repairs the old boiler in the cellar")).context_records).not.toEqual([]);
      expect((await g.search("who repairs the old boiler", { kinds: ["passage"] })).hits).not.toEqual([]);
      seen.push(looked);
      await g.close();
    }
    expect(seen[1]).toBeGreaterThanOrEqual(400);
    expect(seen[1]).toBeLessThanOrEqual(12 * 400);
    expect(seen[1]).toBeLessThanOrEqual(6 * seen[0]!);
  });

  it.each([3, 65_534, 65_535, 70_000])("packs and unpacks the stem order of %i different words", (words) => {
    const order = Uint32Array.from([0, 0xffffffff, ...Array(words).keys()]);
    const packed = narrow(order, words);
    expect(packed.length).toBe(words < 0xffff ? order.length * 2 : order.length * 4 + 1);
    expect(widen(packed)).toEqual(order);
  });

  it.each(["its own", "another store's"])("reads the passages again only after a write, %s too", async (whose) => {
    const file = `kept-${whose.length}-${Date.now()}.sqlite`;
    const [g, store] = open(file);
    await load(g);
    const seen = reads(store);
    const texts = async (query: string): Promise<string[]> =>
      (await g.search(query, { kinds: ["passage"], k: 50 })).hits.map((h) => h.passage!.text);
    expect(await texts("quokka")).toEqual([]);
    const other = whose === "its own" ? g : open(file)[0];
    for (const [step, text] of ["quokka one", "quokka two", "wombat"].entries()) {
      await other.insert.text(text, { source_id: "changing", replace_source: true });
      if (other !== g) await other.search("quokka", { kinds: ["passage"] });
      expect(await texts("quokka")).toEqual(text.includes("quokka") ? [text] : []);
      expect(await texts("wombat")).toEqual(text.includes("wombat") ? [text] : []);
      await g.retrieve("quokka");
      expect(seen).toHaveLength(step + 2);
    }
    for (const change of ["retire", "erase"] as const) {
      await other.insert.text("quokka", { source_id: change, replace_source: true });
      expect(await texts("quokka")).toEqual(["quokka"]);
      expect(kept(store)?.size).toBeGreaterThan(0);
      await other.sources[change](change);
      expect(await texts("quokka")).toEqual([]);
    }
    await sameAsScan(g, store);
    if (other !== g) await other.close();
    await g.close();
  });

  it("reads only the words of a question after many edits, which leave high chunk numbers", async () => {
    const [g, store] = open("edited.sqlite");
    const inner = store as unknown as { rows(sql: string, params?: unknown): unknown };
    const rows = inner.rows.bind(store);
    const asked: string[] = [];
    inner.rows = (sql, params) => {
      expect(sql.replace("_v2_dirty", "")).not.toMatch(/count\(\*\).* FROM passage_chunks_v2/);
      if (sql.includes("FROM passage_words_v2 WHERE word = ?")) asked.push(sql);
      return rows(sql, params);
    };
    for (let i = 0; i < 12; i++) {
      await g.insert.text(`the invoice, edition ${i}`, { source_id: "edited" });
      const [found] = (await store.passageIndex("words", ["invoice"]))!;
      if (i < 11) await g.sources.erase("edited");
      else expect(Math.min(...found.keys())).toBeGreaterThan(2 * found.size);
    }
    expect(asked).toHaveLength(12);
    expect(asked.filter((sql) => sql.includes("AND +chunk IN"))).toEqual([]);
    const other = new SelfGraph(store, { namespace: "other" });
    for (let i = 0; i < 3; i++) await other.insert.text(`an invoice ${i}`, { source_id: `other${i}` });
    expect((await store.passageIndex("other", ["invoice"]))![0].size).toBe(3);
    expect((await store.passageIndex("words", ["invoice"]))![0].size).toBe(1);
    expect(asked.at(-1)).toContain("AND +chunk IN");
    await g.close();
  });

  it("does not keep passages read in a transaction that is undone", async () => {
    const [g, store] = open("undone.sqlite");
    await load(g);
    const before = await snapshot(store);
    expect(kept(store)?.size).toBe(before.size);
    const undone = store.transaction(async () => {
      await g.insert.text("quokka", { source_id: "undone" });
      expect((await g.search("quokka", { kinds: ["passage"] })).hits).toHaveLength(1);
      throw new Error("undo");
    });
    await expect(undone).rejects.toThrow("undo");
    expect((await g.search("quokka", { kinds: ["passage"] })).hits).toEqual([]);
    expect(await snapshot(store)).toEqual(before);
    await g.close();
  });

  it("reads the rows and the words from one state of the file", async () => {
    const [g, store] = open("state.sqlite");
    await g.insert.text("quokka", { source_id: "s1" });
    await snapshot(store);
    const inner = store as unknown as { wordNumbers(words: Iterable<string>): Map<string, number> };
    const numbers = inner.wordNumbers.bind(store);
    inner.wordNumbers = (words) => {
      const other = new sqlite!.DatabaseSync(join(dir, "state.sqlite"));
      other.exec("DELETE FROM nodes WHERE label = 'Chunk'");
      other.close();
      return numbers(words);
    };
    const [rows, held] = (await store.passageIndex("words", ["quokka"]))!;
    expect([rows.size, held.get("quokka")?.size]).toEqual([1, 1]);
    expect((await store.passageIndex("words", ["quokka"]))!.map((part) => part.size)).toEqual([0, 0]);
    await g.close();
  });

  it("looks names up alike with and without the kept rows, and lets go of a read it stops early", async () => {
    const file = `names-${Date.now()}.sqlite`;
    const [g, store] = open(file);
    await load(g);
    const names = [["acme"], ["acme", "mara"], ["mara", "zurich", "invoice"], ["acme", "zzz"], ["zzz"]];
    const both = async (): Promise<number[]> => {
      await store.passageIndex("words", []);
      expect(kept(store)).toBeDefined();
      const found = await store.passageHolders("words", names, 1000);
      (store as unknown as { passages?: unknown }).passages = undefined;
      expect(await store.passageHolders("words", names, 1000)).toEqual(found);
      return found.map((chunks) => chunks.size);
    };
    const before = await both();
    expect(before.map((n) => n > 0)).toEqual([true, true, true, false, false]);
    await store.passageIndex("words", []);
    expect((await store.passageHolders("words", names, 2)).map((c) => c.size)).toEqual(
      before.map((n) => Math.min(n, 3)),
    );
    const [other] = open(file);
    for (let i = 0; i < 10; i++) await other.sources.retire(`s${i}`);
    await other.close();
    const [after] = await store.passageHolders("words", names, 1000);
    expect(after!.size).toBeLessThan(before[0]!);
    expect((await both())[0]).toBe(after!.size);
    await g.close();
  });

  it("lets timers run between the batches that build the index", async () => {
    const [g, store] = open("batches.sqlite");
    for (let i = 0; i < 1100; i++) await g.insert.text(`invoice number ${i}`, { source_id: `s${i}` });
    const waiting = new sqlite!.DatabaseSync(join(dir, "batches.sqlite"));
    const left = waiting.prepare("SELECT count(*) AS n FROM passage_chunks_v2_dirty");
    const seen = new Set<unknown>();
    const timer = setInterval(() => seen.add(left.get()!.n), 0);
    const [rows] = (await store.passageIndex("words", ["invoice"]))!;
    clearInterval(timer);
    waiting.close();
    expect(rows.size).toBe(1100);
    expect([...seen].filter((n) => (n as number) > 0 && (n as number) < 1100)).not.toEqual([]);
    await g.close();
  });

  it("leaves a transaction that throws beside the build rolled back", async () => {
    const [g, store] = open("beside.sqlite");
    for (let i = 0; i < 1100; i++) await g.insert.text(`invoice number ${i}`, { source_id: `s${i}` });
    const building = store.passageIndex("words", ["invoice"]);
    const thrown: Array<Promise<unknown>> = [];
    for (let i = 0; i < 40; i++) {
      const undone = store.transaction(async (tx) => {
        await tx.upsertNode("words", "Entity", `undone${i}`, { name: `undone${i}` });
        await tx.upsertNode("words", "Entity", `late${i}`, { name: `late${i}` });
        throw new Error("undo");
      });
      thrown.push(undone.catch(() => null));
      for (let turn = 0; turn < i % 7; turn++) await null;
      if (i % 5 === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    await Promise.all(thrown);
    expect((await building)![0].size).toBe(1100);
    expect(await store.countNodesInNs("words", "Entity")).toBe(0);
    await g.close();
  });

  it.each([
    ["pauses", true],
    ["never pauses", false],
  ])("does not wait for a writer that adds more than a batch each time and %s", async (_, pauses) => {
    const [g, store] = open(`busy-${pauses}-${Date.now()}.sqlite`);
    for (let i = 0; i < 12; i++) await g.insert.text(`invoice number ${i}`, { source_id: `s${i}` });
    let written = 0;
    const write = async (times: number): Promise<void> => {
      for (let n = 0; n < times; n++) {
        const ids = Array.from({ length: 1600 }, (_, i) => `late${written}:${i}`);
        await store.upsertNodes(
          "words",
          "Chunk",
          ids.map((id) => [id, { id, ns: "words", text: `invoice ${id}` }]),
        );
        written++;
        if (pauses) await new Promise((resolve) => setImmediate(resolve));
      }
    };
    await write(1);
    const writer = write(19);
    const [rows] = (await store.passageIndex("words", ["invoice"]))!;
    expect(rows.size).toBe(12);
    expect(written).toBeLessThan(12);
    await writer;
    await g.close();
  });

  it("lets another connection write between the batches of the last turn", async () => {
    const file = `other-${Date.now()}.sqlite`;
    const [g, store] = open(file);
    await g.insert.text("invoice number one", { source_id: "one" });
    const other = new sqlite!.DatabaseSync(join(dir, file), { timeout: 0 });
    const left = other.prepare("SELECT count(*) AS n FROM passage_chunks_v2_dirty");
    other.exec("CREATE TABLE beside(n)");
    const between: number[] = [];
    const timer = setInterval(() => {
      const n = left.get()!.n as number;
      try {
        other.exec("INSERT INTO beside VALUES (1)");
      } catch {
        return;
      }
      if (n > 0 && n < 3000) between.push(n);
    }, 0);
    const reading = store.passageIndex("words", ["invoice"]);
    const ids = Array.from({ length: 3000 }, (_, i) => `late:${i}`);
    const late = store.upsertNodes(
      "words",
      "Chunk",
      ids.map((id) => [id, { id, ns: "words", text: `invoice ${id}` }]),
    );
    const [rows] = (await reading)!;
    await late;
    clearInterval(timer);
    other.close();
    expect(rows.size).toBe(1);
    expect(between).not.toEqual([]);
    await g.close();
  });

  it("reads the index before a write that waits for its last turn", async () => {
    const [g, store] = open(`edited-${Date.now()}.sqlite`);
    await g.insert.text("invoice retry", { source_id: "one" });
    const [chunk] = (await store.passageIndex("words", []))![0].values();
    const edit = (n: number): Promise<unknown> =>
      store.upsertNodes("words", "Chunk", [
        [chunk!.id, { id: chunk!.id, ns: "words", text: `invoice ${"retry ".repeat(n)}` }],
      ]);
    const inner = store as unknown as { rows(sql: string, params?: unknown): Array<Record<string, unknown>> };
    const rows = inner.rows.bind(store);
    const stale: number[] = [];
    let reads = 0;
    let turns = 0;
    inner.rows = (sql, params) => {
      if (sql.startsWith("SELECT no, id, version")) {
        reads++;
        if (rows("SELECT count(*) AS n FROM passage_chunks_v2_dirty")[0]!.n) stale.push(turns);
      }
      return rows(sql, params);
    };
    for (; turns < 120; turns++) {
      await edit(1);
      const reading = store.passageIndex("words", ["retry"]);
      for (let turn = 0; turn < turns; turn++) await null;
      await Promise.all([reading, edit(2)]);
    }
    expect(reads).toBeGreaterThan(0);
    expect(stale).toEqual([]);
    await g.close();
  });

  it("follows a node that stops or starts being a chunk", async () => {
    const [g, store] = open("relabelled.sqlite");
    await g.insert.text("the invoice retry policy", { source_id: "kept" });
    const before = await snapshot(store);
    const db = new sqlite!.DatabaseSync(join(dir, "relabelled.sqlite"));
    const marked: unknown[] = [];
    for (const label of ["Chunk", "Other", "Chunk"]) {
      db.prepare("UPDATE nodes SET label = ? WHERE id = ?").run(label, [...before.keys()][0]!);
      marked.push(db.prepare("SELECT count(*) AS n FROM passage_chunks_v2_dirty").get()!.n);
      expect(await snapshot(store)).toEqual(label === "Chunk" ? before : new Map());
    }
    db.close();
    expect(marked).toEqual([0, 1, 1]);
    await g.close();
  });

  it("drops a passage whose link is deleted", async () => {
    const [g, store] = open("unlinked.sqlite");
    const { source_version: from_id } = await g.insert.text("the invoice retry policy", { source_id: "kept" });
    expect((await snapshot(store)).size).toBe(1);
    const [link] = await store.matchEdges("words", {
      from_label: "SourceVersion",
      to_label: "Chunk",
      from_id: from_id!,
    });
    await store.deleteEdges("words", link!.props.id as string);
    expect((await snapshot(store)).size).toBe(0);
    await g.close();
  });
});
