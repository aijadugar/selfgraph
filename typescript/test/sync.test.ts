import { expect, it, vi } from "vitest";

import {
  ExtractionError,
  type Extractor,
  type LLMClient,
  SelfGraph,
  type SyncResult,
  ValidationError,
} from "../src/index.js";
import { currentVersions, storedSchema, syncedSources } from "../src/ops.js";
import * as provenance from "../src/provenance.js";
import { countStoreWrites, forEachStore, freshGraphs, type StoreSpec, storeCalls } from "./helpers.js";

const failing = vi.hoisted(() => ({ op: null as string | null }));

vi.mock("../src/ops.js", async (original) => {
  const ops = await original<typeof import("../src/ops.js")>();
  /**
   * Wrap an ops write so it throws while failing.op names it.
   *
   * @param name (string): the ops function name.
   * @param fn ((...args: A) => Promise<R>): the real function.
   * @return ((...args: A) => Promise<R>): the wrapped function.
   */
  function crashing<A extends unknown[], R>(name: string, fn: (...args: A) => Promise<R>) {
    return (...args: A): Promise<R> =>
      failing.op === name ? Promise.reject(new Error("crash mid-write")) : fn(...args);
  }
  return {
    ...ops,
    upsertRelations: crashing("upsertRelations", ops.upsertRelations),
    upsertPreferences: crashing("upsertPreferences", ops.upsertPreferences),
    replaceSource: crashing("replaceSource", ops.replaceSource),
  };
});

/**
 * Run a sync while one ops write throws.
 *
 * @param run (() => Promise<SyncResult>): the sync.
 * @param op (string): the ops function that throws.
 * @return (Promise<SyncResult>): the sync result.
 */
async function crashDuring(run: () => Promise<SyncResult>, op: string): Promise<SyncResult> {
  failing.op = op;
  try {
    return await run();
  } finally {
    failing.op = null;
  }
}

/**
 * Count the transactions a graph opens from now on.
 *
 * @param g (SelfGraph): the graph.
 * @return (() => number): the transactions opened since the last call.
 */
function countTransactions(g: SelfGraph): () => number {
  const spy = vi.spyOn(g.store, "transaction");
  return () => {
    const opened = spy.mock.calls.length;
    spy.mockClear();
    return opened;
  };
}

/**
 * An extractor that counts its calls and reads one "from TYPE to" relation per line, between Thing entities.
 *
 * @return (Extractor & { calls: number }): the extractor.
 */
function countingExtractor(): Extractor & { calls: number } {
  const extractor = {
    calls: 0,
    extract: async (document: { text: string }) => {
      extractor.calls += 1;
      const entities = new Map<string, { type: string; name: string }>();
      const relations: Array<{ from_entity: string; type: string; to_entity: string }> = [];
      for (const line of document.text.split("\n")) {
        const [a, rtype, b] = line.split(" ") as [string, string, string];
        for (const name of [a, b]) entities.set(name, { type: "Thing", name });
        relations.push({ from_entity: `thing:${a}`, type: rtype, to_entity: `thing:${b}` });
      }
      return { entities: [...entities.values()], relations };
    },
  };
  return extractor;
}

/**
 * An LLM that counts its calls and reads Ann Lee WORKS_AT Acme Corp from any text.
 *
 * @return (LLMClient & { calls: number }): the client.
 */
function extractingLlm(): LLMClient & { calls: number } {
  const llm = {
    calls: 0,
    async generate({ output }: { output: unknown }) {
      llm.calls += 1;
      const fields = (output as { shape: Record<string, unknown> }).shape;
      if ("entities" in fields) {
        const entities = [
          { type: "Person", name: "Ann Lee", aliases: [] },
          { type: "Company", name: "Acme Corp", aliases: [] },
        ];
        return { entities } as never;
      }
      if ("relations" in fields) {
        const relations = [{ from_name: "Ann Lee", type: "WORKS_AT", to_name: "Acme Corp", properties: {} }];
        return { relations } as never;
      }
      return ("preferences" in fields ? { preferences: [] } : { decisions: [] }) as never;
    },
  };
  return llm;
}

const statuses = (result: SyncResult) => Object.fromEntries(result.sources.map((s) => [s.source_id, s.status]));

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "sync");

  it.skipIf(spec.transactional).each(["sync", "text", "given", "facts"])(
    "2238 leaves nothing of an edit cut off at any write and then reverted (%s)",
    async (via) => {
      const [text, edit] = ["ann WORKS_AT acme", "ann WORKS_AT globex"];
      const written = async () => {
        const counter = countingExtractor();
        const g = open({ extractor: counter });
        await g.insert.sync({ "b.md": "bob LIKES tea" });
        await put(g, text);
        return [g, counter] as const;
      };
      const put = async (g: SelfGraph, given: string): Promise<Record<string, string>> => {
        if (via === "sync") return statuses(await g.insert.sync({ "a.md": given, "b.md": "bob LIKES tea" }));
        const options = { source_id: "a.md", replace_source: true };
        const facts = await countingExtractor().extract({ text: given } as never);
        if (via === "facts") await g.insert.facts(facts, options);
        else await g.insert.text(given, via === "given" ? { ...options, facts } : options);
        return { "b.md": "unchanged" };
      };
      const state = async (g: SelfGraph) => {
        const { hits } = await g.search("ann works", { kinds: ["passage"] });
        const { items } = await g.relations.list();
        return [hits.map((h) => h.passage!.text).sort(), items.map((r) => `${r.id} ${r.source_count}`).sort()];
      };

      const [whole] = await written();
      const clean = await state(whole);
      const writes = await countStoreWrites(whole, null, async () => void (await put(whole, edit)));
      expect(await state(whole)).not.toEqual(clean);
      expect(writes.length).toBeGreaterThan(4);
      for (let cut = 0; cut < writes.length; cut++) {
        const at = `cut at write ${cut}: ${writes[cut]}`;
        const [g, counter] = await written();
        await countStoreWrites(g, cut, async () => {
          await put(g, edit).catch((exc: Error) => expect(exc.message, at).toContain("connection lost"));
        });
        if (via === "sync" && JSON.stringify(await state(g)) !== JSON.stringify(clean)) {
          const planned = statuses(await g.insert.sync({ "a.md": text }, { dry_run: true }));
          expect(planned["a.md"], at).not.toBe("unchanged");
        }
        const reverted = await put(g, text);
        expect(await state(g), at).toEqual(clean);
        expect(reverted["b.md"], at).toBe("unchanged");
        const calls = counter.calls;
        const again = await put(g, text);
        expect([counter.calls, new Set(Object.values(again))], at).toEqual([calls, new Set(["unchanged"])]);
      }
    },
    600_000,
  );

  it.skipIf(spec.transactional)("2238 clears an edit cut off while the sync extracts an earlier source", async () => {
    const counter = countingExtractor();
    const g: SelfGraph = open({
      extractor: {
        extract: async (document) => {
          if (document.text === "ann KNOWS bob") {
            const record = provenance.recordSource;
            vi.spyOn(provenance, "recordSource").mockImplementationOnce(async (...args) => {
              await record(...args);
              throw new Error("connection lost");
            });
            const edit = g.insert.text("carl LIKES tea", { source_id: "z.md", replace_source: true });
            await expect(edit).rejects.toThrow("connection lost");
          }
          return counter.extract(document);
        },
      },
    });
    await g.insert.sync({ "z.md": "carl KNOWS dan" });
    const again = await g.insert.sync({ "a.md": "ann KNOWS bob", "z.md": "carl KNOWS dan" });
    expect(statuses(again)).toEqual({ "a.md": "added", "z.md": "updated" });
    const passages = (await g.search("carl", { kinds: ["passage"] })).hits.map((h) => h.passage!);
    expect(passages.filter((p) => p.source_id === "z.md").map((p) => p.text)).toEqual(["carl KNOWS dan"]);
  });

  it.skipIf(spec.transactional)("2238 counts only a stopped edit as one among texts added to a source", async () => {
    const schema = { relations: [{ type: "WORKS_AT", from: { max_count: 1 } }] };
    const g = open({ extractor: countingExtractor(), schema, contradiction: "supersede" });
    const added = [
      ["a.md", "ann WORKS_AT acme"],
      ["a.md", "ann KNOWS bob"],
      ["b.md", "ann WORKS_AT globex"],
    ] as const;
    for (const [source_id, text] of added) await g.insert.text(text, { source_id });
    const current = async () => (await g.relations.list()).items.map((r) => `${r.type} ${r.to_entity}`).sort();
    const held = ["KNOWS thing:bob", "WORKS_AT thing:globex"];
    const options = { source_id: "a.md", replace_source: true };
    const whole = "ann WORKS_AT acme\nann KNOWS bob";
    expect(await current()).toEqual(held);
    await g.insert.text(whole, options);
    expect(await current()).toEqual(held);
    failing.op = "replaceSource";
    try {
      await expect(g.insert.text("ann LIKES tea", options)).rejects.toThrow("crash mid-write");
    } finally {
      failing.op = null;
    }
    expect(await current()).toContain("LIKES thing:tea");
    await g.insert.text(whole, options);
    expect(await current()).not.toContain("LIKES thing:tea");
  });

  it.skipIf(spec.transactional)("2238 clears a stopped save without facts and keeps a finished one", async () => {
    const g = open({ extractor: countingExtractor() });
    const options = { source_id: "a.md", replace_source: true };
    const later = { ...options, facts: "later" } as const;
    await g.insert.text("ann KNOWS bob", options);
    failing.op = "replaceSource";
    try {
      await expect(g.insert.text("ann LIKES tea", later)).rejects.toThrow("crash mid-write");
    } finally {
      failing.op = null;
    }
    await g.insert.text("ann KNOWS bob", options);
    const { hits } = await g.search("ann", { kinds: ["passage"] });
    expect(hits.map((h) => h.passage!.text)).toEqual(["ann KNOWS bob"]);
    await g.insert.text("ann LIKES tea", later);
    const writes = await countStoreWrites(g, null, async () => void (await g.insert.text("ann LIKES tea", later)));
    expect(writes).toEqual([]);
    expect((await g.insert.waiting()).map((w) => w.source_id)).toEqual(["a.md"]);
  });

  it("extracts and writes nothing on a second sync of the same text", async () => {
    const counter = countingExtractor();
    const g = open({ extractor: counter });
    const sources = { "a.md": "ann KNOWS bob", "b.md": "bob WORKS_AT acme" };
    const first = await g.insert.sync(sources);
    expect(statuses(first)).toEqual({ "a.md": "added", "b.md": "added" });
    expect(counter.calls).toBe(2);
    const added = first.sources[0]!;
    expect(added.source_version).toBe(added.result!.source_version);
    expect(added.source_diff).toEqual(added.result!.source_diff);
    const second = await g.insert.sync(sources);
    expect(statuses(second)).toEqual({ "a.md": "unchanged", "b.md": "unchanged" });
    expect(counter.calls).toBe(2);
    expect(second.sources.map((s) => [s.source_version, s.source_diff, s.result])).toEqual(
      first.sources.map((s) => [s.source_version, null, null]),
    );
    expect(second.warnings).toEqual([]);
    const diff = await g.diff(first.sources[1]!.result!.created_at);
    expect([diff.entities_created, diff.relations_added, diff.relations_revised, diff.relations_retired]).toEqual([
      [],
      [],
      [],
      [],
    ]);
  });

  it("reads unchanged sources and marks new ones in as many store calls for few and many", async () => {
    const unchanged: number[] = [];
    const marked: number[] = [];
    for (const size of [3, 12]) {
      const g = open({ extractor: countingExtractor() });
      const sources = Object.fromEntries(
        Array.from({ length: size }, (_, i) => [`${String(i).padStart(2, "0")}.md`, `p${i} KNOWS q${i}`]),
      );
      await g.insert.sync(sources);
      for (const [counts, folder] of [
        [unchanged, null],
        [marked, "notes"],
      ] as const) {
        const calls = await storeCalls(g, async () => {
          const again = await g.insert.sync(sources, { folder });
          expect(new Set(Object.values(statuses(again)))).toEqual(new Set(["unchanged"]));
        });
        counts.push(calls.length);
      }
      expect(Object.keys(sources).sort()).toEqual([...(await syncedSources(g.store, g.namespace, "notes")).keys()]);
    }
    expect([unchanged[0], marked[0]]).toEqual([unchanged[1], marked[1]]);
  });

  it("writes a source again that another writer changes while the sync extracts an earlier one", async () => {
    const counter = countingExtractor();
    const g: SelfGraph = open({
      extractor: {
        extract: async (document) => {
          if (document.text === "ann KNOWS bob") {
            await g.insert.text("carl LIKES tea", { source_id: "z.md", replace_source: true });
          }
          return counter.extract(document);
        },
      },
    });
    await g.insert.sync({ "z.md": "carl KNOWS dan" });
    const again = await g.insert.sync({ "a.md": "ann KNOWS bob", "z.md": "carl KNOWS dan" });
    expect(statuses(again)).toEqual({ "a.md": "added", "z.md": "updated" });
    const held = (await g.relations.list()).items.map((r) => [r.from_entity, r.to_entity]).sort();
    expect(held).toEqual([
      ["thing:ann", "thing:bob"],
      ["thing:carl", "thing:dan"],
    ]);
  });

  it("writes a source again that another writer changes while the sync retires a blank one", async () => {
    const g = open({ extractor: countingExtractor() });
    await g.insert.sync({ "a.md": "ann KNOWS bob", "z.md": "carl KNOWS dan" });
    const insert = g.insert as unknown as { removeSynced: (...args: unknown[]) => Promise<void> };
    const remove = insert.removeSynced.bind(g.insert);
    insert.removeSynced = async (...args) => {
      await remove(...args);
      await g.insert.text("carl LIKES tea", { source_id: "z.md", replace_source: true });
    };
    const again = await g.insert.sync({ "a.md": " ", "z.md": "carl KNOWS dan" });
    expect(statuses(again)).toEqual({ "a.md": "removed", "z.md": "updated" });
    expect((await g.relations.list()).items.map((r) => r.to_entity)).toEqual(["thing:dan"]);
  });

  it("updates an edited source and retires what it no longer says", async () => {
    const counter = countingExtractor();
    const g = open({ extractor: counter });
    const first = await g.insert.sync({ "a.md": "ann KNOWS bob\nann WORKS_AT acme", "b.md": "bob LIKES tea" });
    const [knows, works] = first.sources[0]!.result!.relations.map((r) => r.id);
    const edited = await g.insert.sync({ "a.md": "ann KNOWS bob\nann READS news", "b.md": "bob LIKES tea" });
    expect(statuses(edited)).toEqual({ "a.md": "updated", "b.md": "unchanged" });
    expect(counter.calls).toBe(3);
    const diff = edited.sources[0]!.source_diff!;
    expect([diff.kept, diff.retired, diff.added.length]).toEqual([[knows], [works], 1]);
    expect(edited.warnings.map((w) => [w.code, w.source_id])).toEqual([["fact_retired_by_source", "a.md"]]);
    expect(edited.warnings[0]!.message).toBe(
      "1 relation was retired: source a.md no longer states them; its source_diff.retired lists them",
    );
    const [retired] = await g.relations.versions(works!);
    expect([retired!.is_current, retired!.invalidated_by]).toEqual([false, edited.sources[0]!.source_version]);
  });

  it("retires a missing source only with remove_missing", async () => {
    const g = open({ extractor: countingExtractor() });
    const first = await g.insert.sync({ "a.md": "ann KNOWS bob", "b.md": "bob LIKES tea\nann KNOWS bob" });
    const likes = first.sources[1]!.result!.relations[0]!.id;
    const knows = first.sources[0]!.result!.relations[0]!.id;
    expect(statuses(await g.insert.sync({ "a.md": "ann KNOWS bob" }))).toEqual({ "a.md": "unchanged" });
    expect((await g.relations.get(likes))!.is_current).toBe(true);
    const removed = await g.insert.sync({ "a.md": "ann KNOWS bob" }, { remove_missing: true });
    expect(statuses(removed)).toEqual({ "a.md": "unchanged", "b.md": "removed" });
    const entry = removed.sources[1]!;
    expect([entry.source_version, entry.result, entry.source_diff]).toEqual([
      null,
      null,
      { kept: [], added: [], retired: [likes] },
    ]);
    expect(removed.warnings.map((w) => [w.code, w.source_id])).toEqual([["fact_retired_by_source", "b.md"]]);
    const [retired] = await g.relations.versions(likes);
    expect([retired!.is_current, retired!.invalidated_by]).toEqual([false, first.sources[1]!.source_version]);
    expect((await g.relations.get(knows))!.is_current).toBe(true);
    expect((await g.retrieve("bob tea")).context).not.toContain("bob -[LIKES]-> tea");
    const then = await g.retrieve("bob tea", { as_of: first.sources[1]!.result!.created_at });
    expect(then.context).toContain("bob -[LIKES]-> tea");
    expect(statuses(await g.insert.sync({ "a.md": "ann KNOWS bob" }, { remove_missing: true }))).toEqual({
      "a.md": "unchanged",
    });
    const back = await g.insert.sync({ "a.md": "ann KNOWS bob", "b.md": "bob LIKES tea" });
    expect(statuses(back)).toEqual({ "a.md": "unchanged", "b.md": "added" });
    expect(back.sources[1]!.source_diff!.added).toEqual([likes]);
    expect((await g.relations.get(likes))!.is_current).toBe(true);
  });

  it("drops the mark of a stopped code index from a moved source", async () => {
    const g = open({ extractor: countingExtractor() });
    const text = "ann KNOWS bob";
    const version = (await g.insert.sync({ "a.md": text })).sources[0]!.source_version!;
    const row = await g.store.getNode(g.namespace, "SourceVersion", version);
    await g.store.upsertNode(g.namespace, "SourceVersion", version, { ...row, unfinished: true });
    const moved = await g.insert.sync({ "b.md": text }, { remove_missing: true });
    expect(statuses(moved)).toEqual({ "b.md": "moved" });
    const rows = await g.store.matchNodes(g.namespace, "SourceVersion", { limit: 10 });
    expect(rows.map((r) => Boolean(r.unfinished))).toEqual([false, false]);
  });

  it.each([false, true])("no longer marks a moved source as an indexed file, target held before %s", async (held) => {
    const g = open({ extractor: countingExtractor() });
    const text = "ann KNOWS bob";
    if (held) {
      await g.insert.sync({ "b.md": text });
      await g.sources.retire("b.md");
    }
    await g.insert.sync({ "a.md": text });
    for (const row of await g.store.matchNodes(g.namespace, "SourceVersion", { limit: 10 }))
      await g.store.upsertNode(g.namespace, "SourceVersion", String(row.id), { ...row, code_index: true });
    const moved = await g.insert.sync({ "b.md": text }, { remove_missing: true });
    expect(statuses(moved)).toEqual({ "b.md": "moved" });
    const rows = await g.store.matchNodes(g.namespace, "SourceVersion", { limit: 10 });
    expect(Object.fromEntries(rows.map((r) => [r.source_id, r.code_index]))).toEqual({ "a.md": true, "b.md": false });
  });

  it("leaves the entities of a removed source out of search and retrieve seeding", async () => {
    const g = open({ extractor: countingExtractor() });
    const first = await g.insert.sync({ "a.md": "ann KNOWS bob", "b.md": "cat LIKES tea\nbob READS tea" });
    await g.entities.create("kettle", "Thing");
    const removed = await g.insert.sync({ "a.md": "ann KNOWS bob" }, { remove_missing: true });
    expect(statuses(removed)).toEqual({ "a.md": "unchanged", "b.md": "removed" });
    const hits = (await g.search("cat bob tea kettle", { kinds: ["entity"] })).hits;
    expect(hits.map((h) => h.id).sort()).toEqual(["thing:bob", "thing:kettle"]);
    expect((await g.retrieve("cat tea")).seeds).toEqual([]);
    const then = await g.retrieve("cat tea", { as_of: first.sources[1]!.result!.created_at });
    expect(then.seeds.map((s) => s.id).sort()).toEqual(["thing:cat", "thing:tea"]);
    await g.insert.sync({ "a.md": "ann KNOWS bob", "b.md": "cat LIKES tea" });
    expect((await g.retrieve("cat tea")).seeds.map((s) => s.id).sort()).toEqual(["thing:cat", "thing:tea"]);
  });

  it("leaves the entities of a removed source out of entities.find", async () => {
    const g = open({ extractor: countingExtractor() });
    await g.insert.sync({ "a.md": "ann KNOWS bob", "b.md": "cat LIKES tea\nbob READS tea" });
    await g.entities.create("cat", "Zoo");
    await g.insert.sync({ "a.md": "ann KNOWS bob" }, { remove_missing: true });
    const found = async (name: string, options = {}) => (await g.entities.find(name, options)).map((m) => m.entity.id);
    expect([await found("cat"), await found("cat", { limit: 1 }), await found("tea", { fuzzy: true })]).toEqual([
      ["zoo:cat"],
      ["zoo:cat"],
      [],
    ]);
    expect(await found("bob")).toEqual(["thing:bob"]);
    await g.insert.sync({ "a.md": "ann KNOWS bob", "b.md": "cat LIKES tea" });
    expect(await found("cat")).toEqual(["thing:cat", "zoo:cat"]);
  });

  it("stops counting a removed or replaced source toward source counts", async () => {
    const g = open({ extractor: countingExtractor() });
    const first = await g.insert.sync({ "a.md": "ann KNOWS bob", "b.md": "ann KNOWS bob" });
    const rid = first.sources[0]!.result!.relations[0]!.id;
    const counts = async (opts = {}) => {
      const found = (await g.retrieve("ann", opts)).subgraph;
      return [found.relations.map((r) => r.source_count), found.entities.map((e) => [e.id, e.source_count])];
    };
    const current = async () => [
      (await g.relations.get(rid))!.source_count,
      (await g.entities.get("thing:ann"))!.source_count,
    ];
    const then = first.sources[1]!.result!.created_at;
    await g.insert.sync({ "a.md": "" });
    expect(await current()).toEqual([1, 1]);
    expect((await g.readiness()).counts!.sources).toBe(1);
    expect((await g.relations.evidence(rid)).items.map((e) => e.source_id)).toEqual(["b.md", "a.md"]);
    expect(await counts({ known_at: then })).toEqual([[2], expect.arrayContaining([["thing:ann", 2]])]);
    expect(await counts()).toEqual([[1], expect.arrayContaining([["thing:ann", 1]])]);
    await g.insert.sync({ "a.md": "ann KNOWS bob" });
    expect(await current()).toEqual([2, 2]);
    expect((await g.readiness()).counts!.sources).toBe(2);
    await g.insert.sync({ "a.md": "ann KNOWS bob", "b.md": "ann LIKES tea" });
    expect(await current()).toEqual([1, 2]);
    await g.insert.sync({ "a.md": "ann KNOWS bob", "b.md": "ann LIKES tea", "c.md": "ann KNOWS bob" });
    expect(await current()).toEqual([2, 3]);
  });

  it("stops counting a source removed from a widely stated fact before the next insert adds to it", async () => {
    const g = open({ extractor: countingExtractor() });
    const files = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`${i}.md`, "ann KNOWS bob"]));
    const rid = (await g.insert.sync(files)).sources[0]!.result!.relations[0]!.id;
    const current = async () => [
      (await g.relations.get(rid))!.source_count,
      (await g.entities.get("thing:ann"))!.source_count,
    ];
    expect(await current()).toEqual([17, 17]);
    await g.insert.sync({ "0.md": "" });
    expect(await current()).toEqual([16, 16]);
    await g.insert.sync({ "new.md": "ann KNOWS bob" });
    expect(await current()).toEqual([17, 17]);
    const witness = await g.store.matchNodes(g.namespace, "SourceCountWitness", { equals: { target_id: "thing:ann" } });
    expect(witness.map((w) => w.count)).toEqual([17]);
    await g.insert.sync({ "0.md": "ann KNOWS bob" });
    expect(await current()).toEqual([18, 18]);
  });

  it.skipIf(spec.transactional)("counts exactly after a restore stopped after its version marks", async () => {
    const g = open({ extractor: countingExtractor() });
    const files = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`${i}.md`, "ann KNOWS bob"]));
    await g.insert.sync({ ...files, "a.md": "ann KNOWS bob" });
    await g.insert.sync({ "a.md": "" });
    await g.insert.sync({ "new.md": "ann KNOWS bob" });
    expect((await g.entities.get("thing:ann"))!.source_count).toBe(18);
    const original = g.store.upsertNodes.bind(g.store);
    const spy = vi.spyOn(g.store, "upsertNodes").mockImplementation(async (ns, label, rows, options) => {
      await original(ns, label, rows, options);
      if (label !== "SourceVersion" || !rows.some(([, props]) => props.replaced_by === null)) return;
      spy.mockRestore();
      throw new Error("connection lost");
    });
    await g.insert.sync({ "a.md": "ann KNOWS bob" }).catch(() => undefined);
    spy.mockRestore();
    await g.insert.sync({ "other.md": "ann KNOWS bob" });
    expect((await g.entities.get("thing:ann"))!.source_count).toBe(20);
    const witness = await g.store.matchNodes(g.namespace, "SourceCountWitness", { equals: { target_id: "thing:ann" } });
    expect(witness.map((w) => w.count)).toEqual([20]);
  });

  it("still quotes a removed source in an as_of read from before the removal", async () => {
    const g = open({ extractor: countingExtractor() });
    const first = await g.insert.sync({ "a.md": "ann KNOWS bob" });
    const then = first.sources[0]!.result!.created_at;
    await g.insert.sync({ "a.md": "" });
    expect((await g.entities.get("thing:ann"))!.source_count).toBe(0);
    const quoted = async (opts = {}) =>
      (await g.retrieve(null, { entity_ids: ["thing:ann"], ...opts })).context.includes("SOURCE | ann KNOWS bob");
    expect([await quoted({ as_of: then }), await quoted({ known_at: then }), await quoted()]).toEqual([
      true,
      true,
      false,
    ]);
  });

  it("keeps the count of a source restated without a fact until it is replaced", async () => {
    const counter = countingExtractor();
    const g = open({ extractor: counter });
    const first = await g.insert.sync({ "a.md": "ann KNOWS bob", "b.md": "ann KNOWS bob" });
    const rid = first.sources[0]!.result!.relations[0]!.id;
    const extract = counter.extract.bind(counter);
    counter.extract = (document) => extract({ ...document, text: document.text.replace("KNOWS", "LIKES") });
    await g.insert.sync({ "a.md": "ann KNOWS bob" }, { force: true });
    expect((await g.relations.get(rid))!.source_count).toBe(2);
    counter.extract = extract;
    await g.insert.sync({ "c.md": "ann KNOWS bob" });
    expect((await g.relations.get(rid))!.source_count).toBe(3);
    await g.insert.sync({ "b.md": "" });
    expect((await g.relations.get(rid))!.source_count).toBe(2);
  });

  it("writes a sync that failed mid-write again", async () => {
    const g = open({ extractor: countingExtractor() });
    expect(statuses(await crashDuring(() => g.insert.sync({ "a.md": "ann KNOWS bob" }), "upsertRelations"))).toEqual({
      "a.md": "failed",
    });
    const retry = await g.insert.sync({ "a.md": "ann KNOWS bob" });
    expect(statuses(retry)).toEqual({ "a.md": "added" });
    expect((await g.relations.list()).items.map((r) => r.type)).toEqual(["KNOWS"]);
  });

  it("writes a failed sync back to an older text again", async () => {
    const g = open({ extractor: countingExtractor() });
    const first = await g.insert.sync({ "a.md": "ann KNOWS bob" });
    await g.insert.sync({ "a.md": "ann LIKES tea" });
    expect(statuses(await crashDuring(() => g.insert.sync({ "a.md": "ann KNOWS bob" }), "upsertPreferences"))).toEqual({
      "a.md": "failed",
    });
    const retry = await g.insert.sync({ "a.md": "ann KNOWS bob" });
    expect(statuses(retry)).toEqual({ "a.md": "updated" });
    expect(retry.sources[0]!.source_version).toBe(first.sources[0]!.source_version);
    expect((await g.relations.list()).items.map((r) => r.type)).toEqual(["KNOWS"]);
  });

  it("replaces the version a failed sync left on a later sync", async () => {
    const g = open({ extractor: countingExtractor() });
    await g.insert.sync({ "a.md": "ann KNOWS bob" });
    expect(statuses(await crashDuring(() => g.insert.sync({ "a.md": "zed KNOWS quux" }), "upsertRelations"))).toEqual({
      "a.md": "failed",
    });
    await g.insert.sync({ "a.md": "ann LIKES tea" });
    expect((await g.search("quux", { kinds: ["passage"] })).hits).toEqual([]);
    const records = (await g.retrieve("zed quux")).context_records;
    expect(records.filter((r) => r.kind === "passage").map((r) => r.text)).toEqual([]);
  });

  it("retires the version of a removed source whose only sync failed", async () => {
    const g = open({ extractor: countingExtractor() });
    expect(statuses(await crashDuring(() => g.insert.sync({ "a.md": "zed KNOWS quux" }), "upsertRelations"))).toEqual({
      "a.md": "failed",
    });
    const left = spec.transactional ? {} : { "a.md": "removed" };
    expect(statuses(await g.insert.sync({ "a.md": "" }, { dry_run: true }))).toEqual(left);
    expect(statuses(await g.insert.sync({}, { remove_missing: true, dry_run: true }))).toEqual(left);
    expect(statuses(await g.insert.sync({}, { remove_missing: true }))).toEqual(left);
    expect((await g.search("quux", { kinds: ["passage"] })).hits).toEqual([]);
  });

  it("leaves a source with null text as it is", async () => {
    const counter = countingExtractor();
    const g = open({ extractor: counter });
    await g.insert.sync({ "a.md": "ann KNOWS bob" });
    const result = await g.insert.sync({ "a.md": null, "b.md": "bob LIKES tea" }, { remove_missing: true });
    expect(statuses(result)).toEqual({ "b.md": "added" });
    expect(counter.calls).toBe(2);
  });

  it("extracts a source with a failed chunk again on the next sync", async () => {
    let failing = true;
    const llm: LLMClient = {
      async generate({ user, output }) {
        const [field] = Object.keys((output as unknown as { shape: object }).shape);
        if (field !== "entities") return { [field as string]: [] } as never;
        if (failing && user.includes("Bob")) throw new Error("provider 500");
        return {
          entities: ["Ann", "Bob"].filter((n) => user.includes(n)).map((name) => ({ type: "Person", name })),
        } as never;
      },
    };
    const g = open({ llm });
    const sources = { "notes.md": `${"Ann likes tea. ".repeat(400)}\n\n${"Bob likes coffee. ".repeat(400)}` };
    const first = await g.insert.sync(sources);
    expect(statuses(first)).toEqual({ "notes.md": "added" });
    expect(first.warnings.map((w) => w.code)).toContain("extraction_partial_failure");
    expect((await g.entities.list()).items.map((e) => e.name)).toEqual(["Ann"]);
    expect(statuses(await g.insert.sync(sources))).toEqual({ "notes.md": "updated" });
    failing = false;
    const retried = await g.insert.sync(sources);
    expect(statuses(retried)).toEqual({ "notes.md": "updated" });
    expect(retried.warnings).toEqual([]);
    expect((await g.entities.list()).items.map((e) => e.name).sort()).toEqual(["Ann", "Bob"]);
    expect(statuses(await g.insert.sync(sources))).toEqual({ "notes.md": "unchanged" });
  });

  it("reports a failing source and still syncs the rest", async () => {
    const counter = countingExtractor();
    const extractor: Extractor = {
      extract: async (document) => {
        if (document.text.includes("BOOM")) throw new Error("provider 500");
        return counter.extract(document);
      },
    };
    const g = open({ extractor });
    const old = (await g.insert.sync({ "old.md": "olga KNOWS oleg" })).sources[0]!.result!.relations[0]!.id;
    const sources = { "a.md": "ann KNOWS bob", "b.md": "BOOM", "c.md": "cid LIKES tea" };
    const result = await g.insert.sync(sources, { remove_missing: true });
    expect(statuses(result)).toEqual({ "a.md": "added", "b.md": "failed", "c.md": "added" });
    const failed = result.sources[1]!;
    expect([failed.source_version, failed.source_diff, failed.result]).toEqual([null, null, null]);
    expect(result.warnings.map((w) => [w.code, w.source_id, w.message])).toEqual([
      ["source_failed", "b.md", "b.md failed: ExtractionError: extraction failed: provider 500"],
    ]);
    expect((await g.relations.get(old))!.is_current).toBe(true);
    const again = await g.insert.sync({ "a.md": "ann KNOWS bob", "c.md": "cid LIKES tea" }, { remove_missing: true });
    expect(statuses(again)).toEqual({ "a.md": "unchanged", "c.md": "unchanged", "old.md": "removed" });
  });

  it("stops at an LLM error every source would hit", async () => {
    const users: string[] = [];
    const llm: LLMClient = {
      async generate({ user }) {
        users.push(user);
        throw new ExtractionError("no API key for LLM provider openai", { code: "llm_auth_failed" });
      },
    };
    const sync = open({ llm }).insert.sync({ "a.md": "Ann met Bob.", "b.md": "Cid met Dee.", "c.md": "Eve met Fay." });
    await expect(sync).rejects.toMatchObject({ code: "llm_auth_failed" });
    expect(users.length).toBeGreaterThan(0);
    expect(users.every((user) => user.includes("Ann met Bob."))).toBe(true);
  });

  it("extracts an unchanged text again when the extraction changed", async () => {
    const g = open({ extraction: "regex" });
    const sources = { "a.md": "Ann Lee works at Acme Corp." };
    await g.insert.sync(sources);
    const llm = extractingLlm();
    const upgraded = new SelfGraph(g.store, { namespace: g.namespace, llm });
    const first = await upgraded.insert.sync(sources);
    expect(statuses(first)).toEqual({ "a.md": "updated" });
    const calls = llm.calls;
    expect(calls).toBeGreaterThan(0);
    const relations = (await upgraded.relations.list()).items;
    expect(relations.map((r) => [r.from_entity, r.type, r.to_entity])).toEqual([
      ["person:ann-lee", "WORKS_AT", "company:acme"],
    ]);
    expect(statuses(await upgraded.insert.sync(sources))).toEqual({ "a.md": "unchanged" });
    expect(llm.calls).toBe(calls);
    const guided = await upgraded.insert.sync(sources, { instructions: { entities: "Only people." } });
    expect(statuses(guided)).toEqual({ "a.md": "updated" });
    expect(llm.calls).toBe(2 * calls);
  });

  it("warns once per sync when hosts sync with different extraction settings", async () => {
    const g = open({ extraction: "regex" });
    const sources = { "a.md": "ann KNOWS bob", "b.md": "cid LIKES tea" };
    await g.insert.sync(sources);
    const custom = new SelfGraph(g.store, { namespace: g.namespace, extractor: countingExtractor() });
    const settingsChanged = (result: SyncResult) =>
      result.warnings.filter((w) => w.code === "extraction_settings_changed");
    const down = new SelfGraph(g.store, {
      namespace: g.namespace,
      extractor: {
        extract: async () => {
          throw new Error("provider down");
        },
      },
    });
    const failed = await down.insert.sync(sources);
    expect(statuses(failed)).toEqual({ "a.md": "failed", "b.md": "failed" });
    expect(settingsChanged(failed)).toEqual([]);
    const first = await custom.insert.sync({ ...sources, "c.md": "dan KNOWS eve" });
    expect(statuses(first)).toEqual({ "a.md": "updated", "b.md": "updated", "c.md": "added" });
    expect(settingsChanged(first).map((w) => [w.code, w.source_id ?? null, w.message])).toEqual([
      [
        "extraction_settings_changed",
        null,
        "extracted 2 source(s) with unchanged text again because they were last extracted with tier 'regex' and this sync runs tier 'custom'; hosts that sync one graph with different extraction settings extract it all again on every sync",
      ],
    ]);
    expect(settingsChanged(await custom.insert.sync(sources))).toEqual([]);
    expect(settingsChanged(await g.insert.sync(sources, { force: true }))).toEqual([]);
    const upgraded = new SelfGraph(g.store, { namespace: g.namespace, llm: extractingLlm() });
    await upgraded.insert.sync({ "a.md": "ann KNOWS bob" });
    const back = await custom.insert.sync(sources);
    expect(settingsChanged(back).map((w) => w.message)).toEqual([
      "extracted 2 source(s) with unchanged text again because they were last extracted with tier 'regex' or other chunking, spaCy model, or LLM settings and this sync runs tier 'custom'; hosts that sync one graph with different extraction settings extract it all again on every sync",
    ]);
  });

  it("extracts again with force and retires what the text no longer yields", async () => {
    const counter = countingExtractor();
    const g = open({ extractor: counter });
    const first = await g.insert.sync({ "a.md": "ann KNOWS bob" });
    const knows = first.sources[0]!.result!.relations[0]!.id;
    expect(statuses(await g.insert.sync({ "a.md": "ann KNOWS bob" }))).toEqual({ "a.md": "unchanged" });
    const extract = counter.extract.bind(counter);
    counter.extract = (document) => extract({ ...document, text: document.text.replace("KNOWS", "LIKES") });
    const forced = await g.insert.sync({ "a.md": "ann KNOWS bob" }, { force: true });
    expect(statuses(forced)).toEqual({ "a.md": "updated" });
    expect(counter.calls).toBe(2);
    expect(forced.sources[0]!.source_diff!.retired).toEqual([knows]);
    expect(await g.relations.get(knows)).toBeNull();
    await expect(g.insert.sync({ "a.md": "ann KNOWS bob" }, { force: "yes" as never })).rejects.toThrow(
      /^force must be a boolean/,
    );
  });

  it("extracts again a re-extraction that failed mid-write", async () => {
    const g = open({ extraction: "regex" });
    await g.insert.sync({ "a.md": "ann KNOWS bob" });
    const custom = new SelfGraph(g.store, { namespace: g.namespace, extractor: countingExtractor() });
    const sync = () => custom.insert.sync({ "a.md": "ann KNOWS bob" });
    expect(statuses(await crashDuring(sync, "upsertRelations"))).toEqual({ "a.md": "failed" });
    expect(statuses(await sync())).toEqual({ "a.md": "updated" });
  });

  it("extracts again a retry of a failed chunk that failed mid-write", async () => {
    let failing = true;
    const llm: LLMClient = {
      async generate({ user, output }) {
        const [field] = Object.keys((output as unknown as { shape: object }).shape);
        if (field !== "entities") return { [field as string]: [] } as never;
        if (failing && user.includes("Bob")) throw new Error("provider 500");
        return {
          entities: ["Ann", "Bob"].filter((n) => user.includes(n)).map((name) => ({ type: "Person", name })),
        } as never;
      },
    };
    const g = open({ llm });
    const sources = { "notes.md": `${"Ann likes tea. ".repeat(400)}\n\n${"Bob likes coffee. ".repeat(400)}` };
    expect((await g.insert.sync(sources)).warnings.map((w) => w.code)).toContain("extraction_partial_failure");
    failing = false;
    expect(statuses(await crashDuring(() => g.insert.sync(sources), "upsertRelations"))).toEqual({
      "notes.md": "failed",
    });
    const names = async () => (await g.entities.list()).items.map((e) => e.name).sort();
    expect(await names()).toEqual(spec.transactional ? ["Ann"] : ["Ann", "Bob"]);
    const retried = await g.insert.sync(sources);
    expect(statuses(retried)).toEqual({ "notes.md": "updated" });
    expect(retried.warnings).toEqual([]);
    expect(await names()).toEqual(["Ann", "Bob"]);
    expect(statuses(await g.insert.sync(sources))).toEqual({ "notes.md": "unchanged" });
  });

  it("rejects bad sources before any write", async () => {
    const counter = countingExtractor();
    const g = open({ extractor: counter });
    const cases: Array<[unknown, string, string?]> = [
      [["a.md"], "sources must be a mapping of source id to text, got array"],
      [{ " ": "x" }, "source_id cannot be empty", "source_id"],
      [{ "a.md": "a\u0000b" }, "sources['a.md'] must be text without NUL characters"],
      [{ "a.md": 3 }, "sources['a.md'] must be text without NUL characters"],
      [{}, "folder cannot be empty", "folder"],
    ];
    for (const [sources, message, field] of cases) {
      const given = Array.isArray(sources) ? sources : { "z.md": "ann KNOWS bob", ...(sources as object) };
      const folder = message.startsWith("folder") ? " " : null;
      await expect(g.insert.sync(given as Record<string, string>, { folder })).rejects.toThrow(
        new ValidationError(message, { field }),
      );
    }
    expect(counter.calls).toBe(0);
  });

  it("retires a source whose text is empty", async () => {
    const g = open({ extractor: countingExtractor() });
    const first = await g.insert.sync({ "a.md": "ann KNOWS bob", "b.md": "bob LIKES tea" });
    const [knows, likes] = first.sources.map((s) => s.result!.relations[0]!.id);
    const emptied = await g.insert.sync({ "a.md": " \n", "b.md": "bob LIKES tea", "c.md": "" });
    expect(statuses(emptied)).toEqual({ "a.md": "removed", "b.md": "unchanged" });
    expect(emptied.warnings.map((w) => [w.code, w.message])).toEqual([
      ["fact_retired_by_source", "1 relation was retired: source a.md was removed; its source_diff.retired lists them"],
      ["source_skipped", "c.md was skipped: it is empty"],
    ]);
    expect(emptied.sources[0]!.source_diff!.retired).toEqual([knows]);
    expect(await g.relations.get(knows!)).toBeNull();
    expect((await g.relations.get(likes!))!.is_current).toBe(true);
    expect(statuses(await g.insert.sync({ "a.md": "" }))).toEqual({});
  });

  it("reports each status on a dry run and writes nothing", async () => {
    const counter = countingExtractor();
    const g = open({ extractor: counter });
    await g.insert.sync({ "a.md": "ann KNOWS bob", "b.md": "bob LIKES tea", "c.md": "cy LIKES tea" });
    const sources = { "a.md": "ann KNOWS bob", "b.md": "bob LIKES cake", "d.md": "dan KNOWS eve" };
    const plan = await g.insert.sync(sources, { remove_missing: true, dry_run: true });
    expect(statuses(plan)).toEqual({ "a.md": "unchanged", "b.md": "updated", "c.md": "removed", "d.md": "added" });
    expect([counter.calls, plan.warnings]).toEqual([3, []]);
    expect(plan.sources.every((s) => s.result === null && s.source_diff === null)).toBe(true);
    expect(statuses(await g.insert.sync(sources, { remove_missing: true }))).toEqual(statuses(plan));
  });

  it.each([true, false])("keeps the store calls of remove_missing flat as sources retire (dry run %s)", async (dry) => {
    const g = open({ extractor: countingExtractor() });
    await g.insert.sync({ "0.md": "n0 KNOWS bob" });
    await g.insert.sync({}, { remove_missing: true });
    const names = ["matchNodes", "childNodes", "getNode", "transaction"] as const;
    const spies = names.map((name) => vi.spyOn(g.store, name));
    const cost = async (): Promise<number> => {
      for (const spy of spies) spy.mockClear();
      expect((await g.insert.sync({}, { remove_missing: true, dry_run: dry })).sources).toEqual([]);
      return spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
    };
    const few = await cost();
    await g.insert.sync(Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((n) => [`${n}.md`, `n${n} KNOWS bob`])));
    await g.insert.sync({}, { remove_missing: true });
    expect(await cost()).toBe(few);
  });

  it("retires only the sources of the same folder with remove_missing", async () => {
    const g = open({ extractor: countingExtractor() });
    const manual = (await g.insert.text("eve KNOWS fay", { source_id: "elsewhere/manual.txt" })).relations[0]!.id;
    await g.insert.sync({ "a.md": "ann KNOWS bob" }, { folder: "/notes" });
    const other = (await g.insert.sync({ "b.md": "bob LIKES tea" }, { folder: "/other" })).sources[0]!.result!
      .relations[0]!.id;
    const plain = (await g.insert.sync({ "c.md": "cy LIKES tea" })).sources[0]!.result!.relations[0]!.id;
    const removed = await g.insert.sync({}, { folder: "/notes", remove_missing: true });
    expect(statuses(removed)).toEqual({ "a.md": "removed" });
    for (const id of [manual, other, plain]) expect((await g.relations.get(id))!.is_current).toBe(true);
    expect(statuses(await g.insert.sync({}, { remove_missing: true }))).toEqual({ "c.md": "removed" });
    const moved = await g.insert.sync({ "b.md": "bob LIKES tea" }, { folder: "/notes" });
    expect(statuses(moved)).toEqual({ "b.md": "unchanged" });
    expect(statuses(await g.insert.sync({}, { folder: "/other", remove_missing: true }))).toEqual({});
    expect(statuses(await g.insert.sync({}, { folder: "/notes", remove_missing: true }))).toEqual({
      "b.md": "removed",
    });
    expect((await g.relations.get(manual))!.is_current).toBe(true);
  });

  it("opens a transaction only for the sources whose folder or path changed", async () => {
    const g = open({ extractor: countingExtractor() });
    const a = { "a.md": "ann KNOWS bob" };
    const b = { "b.md": "bob LIKES tea" };
    await g.insert.sync({ ...a, ...b }, { folder: "/notes", path: "/x" });
    const opened = countTransactions(g);
    const sync = async (sources: Record<string, string>, folder: string, path?: string) => {
      const result = await g.insert.sync(sources, { folder, path });
      expect(new Set(Object.values(statuses(result)))).toEqual(new Set(["unchanged"]));
      return [opened(), Object.fromEntries(await syncedSources(g.store, g.namespace, folder))];
    };
    expect(await sync({ ...a, ...b }, "/notes", "/x")).toEqual([0, { "a.md": "/x", "b.md": "/x" }]);
    expect(await sync({ ...a, ...b }, "/notes")).toEqual([0, { "a.md": "/x", "b.md": "/x" }]);
    expect(await sync(a, "/notes", "/y")).toEqual([1, { "a.md": "/y", "b.md": "/x" }]);
    expect(await sync({ ...a, ...b }, "/notes", "/y")).toEqual([1, { "a.md": "/y", "b.md": "/y" }]);
    expect(await sync(b, "/other")).toEqual([1, { "b.md": "/y" }]);
    expect(await sync({ ...a, ...b }, "/other", "/y")).toEqual([1, { "a.md": "/y", "b.md": "/y" }]);
  });

  it("still stores a new schema once on a sync that changes nothing", async () => {
    const sources = { "a.md": "ann KNOWS bob", "b.md": "bob LIKES tea" };
    const g = open({ extractor: countingExtractor() });
    await g.insert.sync(sources);
    const typed = new SelfGraph(g.store, {
      namespace: g.namespace,
      extractor: countingExtractor(),
      schema: { entities: [{ name: "Thing" }], relations: [{ type: "KNOWS" }] },
    });
    const opened = countTransactions(typed);
    expect(statuses(await typed.insert.sync(sources))).toEqual({ "a.md": "unchanged", "b.md": "unchanged" });
    expect(opened()).toBe(1);
    expect((await storedSchema(g.store, g.namespace))?.entities).toMatchObject([{ name: "Thing" }]);
    await typed.insert.sync(sources);
    expect(opened()).toBe(0);
  });

  it.each(["Postgres", "Kafka", null])("keeps the stored decision of a dropped actor, outcome %s", async (outcome) => {
    let reply = { actor_entity: "Ann", outcome_entity: "Postgres" as string | null };
    let owned: Record<string, unknown[]> | null = null;
    const llm: LLMClient = {
      async generate({ output }) {
        const [field] = Object.keys((output as unknown as { shape: object }).shape);
        if (owned !== null) return { [field!]: owned[field!] ?? [] } as never;
        const names = [
          ["Person", "Ann"],
          ["Technology", "Postgres"],
          ["Technology", "Kafka"],
        ];
        if (field === "entities") return { entities: names.map(([type, name]) => ({ type, name })) } as never;
        if (field === "decisions")
          return { decisions: [{ title: "Use a queue", status: "active", steps: [], ...reply }] } as never;
        return { [field as string]: [] } as never;
      },
    };
    const g = open({ llm });
    const first = await g.insert.sync({ "notes.md": "Ann chose Postgres." });
    const stored = first.sources[0]!.result!.decisions[0]!;
    const actor = "the platform and infrastructure reliability team lead";
    reply = { actor_entity: actor, outcome_entity: outcome };
    const edited = await g.insert.sync({ "notes.md": "Ann chose Postgres, says the lead." });
    expect(edited.warnings.map((w) => [w.code, w.message])).toEqual([
      ["extraction_partial_failure", `dropped an extracted entity: name '${actor}' has more than 6 words`],
    ]);
    const kept = (await g.decisions.list()).items;
    expect(kept.map((d) => [d.id, d.actor_entity, d.status])).toEqual([[stored.id, "person:ann", "active"]]);
    owned = {
      entities: [
        { type: "Project", name: "Use a queue" },
        { type: "Person", name: actor },
      ],
      relations: [{ from_entity: actor, type: "OWNS", to_entity: "Use a queue" }],
    };
    await g.insert.sync({ "notes.md": "The lead owns the project." });
    expect((await g.decisions.list()).items.map((d) => [d.id, d.status])).toEqual([[stored.id, "reversed"]]);
  });

  const longName = "University of Texas MD Anderson Cancer Center";
  it.each([
    [
      [
        ["Person", "Ann"],
        ["Company", "Acme"],
        ["Organization", "Acme"],
      ],
      "Acme",
      "unresolved extracted entity reference 'Acme': multiple entity types match",
    ],
    [
      [
        ["Person", "Ann"],
        ["Organization", longName],
      ],
      longName,
      `dropped an extracted entity: name '${longName}' has more than 6 words`,
    ],
  ])(
    "keeps the source facts and extracts again after a dropped extracted relation",
    async (entities, target, message) => {
      let reply = {
        entities: [
          ["Person", "Ann"],
          ["Company", "Acme"],
        ],
        target: "Acme",
      };
      const llm: LLMClient = {
        async generate({ output }) {
          const [field] = Object.keys((output as unknown as { shape: object }).shape);
          if (field === "entities")
            return { entities: reply.entities.map(([type, name]) => ({ type, name })) } as never;
          if (field === "relations")
            return { relations: [{ from_entity: "Ann", type: "WORKS_AT", to_entity: reply.target }] } as never;
          return { [field as string]: [] } as never;
        },
      };
      const g = open({ llm });
      const works = (await g.insert.sync({ "notes.md": "Ann works at Acme." })).sources[0]!.result!.relations[0]!.id;
      reply = { entities, target };
      const sources = { "notes.md": "Ann works at Acme. More about where Ann works." };
      const edited = await g.insert.sync(sources);
      expect(edited.warnings.map((w) => [w.code, w.message])).toEqual([["extraction_partial_failure", message]]);
      expect(edited.warnings[0]!.chunk_id).not.toBeNull();
      expect(edited.sources[0]!.source_diff!.retired).toEqual([]);
      expect((await g.relations.list()).items.map((r) => r.id)).toEqual([works]);
      expect(statuses(await g.insert.sync(sources))).toEqual({ "notes.md": "updated" });
    },
  );

  it.each([
    [[["Organization", longName]]],
    [
      [
        ["Company", "Acme"],
        ["Organization", "Acme"],
      ],
    ],
  ])("keeps only the facts of the entities a dropped extracted relation names", async (dropped) => {
    const people = [
      ["Person", "Ann"],
      ["Person", "Bob"],
      ["Person", "Cy"],
    ];
    let reply = {
      entities: [...people, ["Company", "Acme"]],
      relations: [
        ["Ann", "WORKS_AT", "Acme"],
        ["Bob", "KNOWS", "Cy"],
      ],
    };
    const llm: LLMClient = {
      async generate({ output }) {
        const [field] = Object.keys((output as unknown as { shape: object }).shape);
        if (field === "entities") return { entities: reply.entities.map(([type, name]) => ({ type, name })) } as never;
        if (field === "relations")
          return {
            relations: reply.relations.map(([from_entity, type, to_entity]) => ({ from_entity, type, to_entity })),
          } as never;
        return { [field as string]: [] } as never;
      },
    };
    const g = open({ llm });
    const first = await g.insert.sync({ "notes.md": "Ann works at Acme. Bob knows Cy." });
    const works = first.sources[0]!.result!.relations.find((r) => r.type === "WORKS_AT")!.id;
    const target = dropped[0]![1]!;
    reply = { entities: [people[0]!, ...dropped], relations: [["Ann", "WORKS_AT", target]] };
    for (let i = 0; i < 2; i++) {
      const edited = await g.insert.sync({ "notes.md": `Ann works at ${target}.` });
      expect(edited.sources[0]!.status).toBe("updated");
      expect((await g.relations.list()).items.map((r) => r.id)).toEqual([works]);
    }
    reply = { entities: [people[0]!], relations: [] };
    const gone = await g.insert.sync({ "notes.md": "Ann." });
    expect(gone.sources[0]!.source_diff!.retired).toEqual([works]);
    expect((await g.relations.list()).items).toEqual([]);
  });

  it("matches a dropped extracted relation to a spelling variant of a stored entity", async () => {
    let reply = {
      entities: [
        ["Person", "Dr. Lee"],
        ["Organization", "MD Anderson"],
        ["Person", "Bob"],
        ["Person", "Cy"],
      ],
      relations: [
        ["Dr. Lee", "WORKS_AT", "MD Anderson"],
        ["Bob", "KNOWS", "Cy"],
      ],
    };
    const llm: LLMClient = {
      async generate({ output }) {
        const [field] = Object.keys((output as unknown as { shape: object }).shape);
        if (field === "entities") return { entities: reply.entities.map(([type, name]) => ({ type, name })) } as never;
        if (field === "relations")
          return {
            relations: reply.relations.map(([from_entity, type, to_entity]) => ({ from_entity, type, to_entity })),
          } as never;
        return { [field as string]: [] } as never;
      },
    };
    const g = open({ llm });
    const first = await g.insert.sync({ "notes.md": "Dr. Lee works at MD Anderson. Bob knows Cy." });
    const works = first.sources[0]!.result!.relations.find((r) => r.type === "WORKS_AT")!.id;
    reply = { entities: [["Organization", longName]], relations: [["Dr Lee", "WORKS_AT", longName]] };
    const edited = await g.insert.sync({ "notes.md": `Dr Lee works at ${longName}.` });
    expect(edited.sources[0]!.status).toBe("updated");
    expect((await g.relations.list()).items.map((r) => r.id)).toEqual([works]);
  });

  it("keeps the facts of the steps of a dropped extracted decision", async () => {
    const people = [
      ["Person", "Ann"],
      ["Service", "Billing"],
      ["Technology", "Postgres"],
    ];
    let reply = {
      entities: [...people, ["Person", "Bob"], ["Person", "Cy"]],
      relations: [["Bob", "KNOWS", "Cy"]],
      rationale: "Cheaper.",
    };
    const llm: LLMClient = {
      async generate({ output }) {
        const [field] = Object.keys((output as unknown as { shape: object }).shape);
        if (field === "entities") return { entities: reply.entities.map(([type, name]) => ({ type, name })) } as never;
        if (field === "relations")
          return {
            relations: reply.relations.map(([from_entity, type, to_entity]) => ({ from_entity, type, to_entity })),
          } as never;
        const step = { from_entity: "Billing", type: "USES", to_entity: "Postgres" };
        const decision = { title: "Move billing", actor_entity: "Ann", rationale: reply.rationale, steps: [step] };
        return { [field as string]: field === "decisions" ? [decision] : [] } as never;
      },
    };
    const g = open({ llm });
    const first = await g.insert.sync({ "notes.md": "Ann moved Billing to Postgres. Cheaper. Bob knows Cy." });
    const uses = first.sources[0]!.result!.relations.find((r) => r.type === "USES")!.id;
    reply = { entities: people, relations: [], rationale: "Cheaper.\u001bFaster." };
    const edited = await g.insert.sync({ "notes.md": "Ann moved Billing to Postgres. Cheaper. Faster." });
    expect(edited.sources[0]!.status).toBe("updated");
    expect((await g.relations.list()).items.map((r) => r.id)).toEqual([uses]);
  });

  it("stores each source's event time and metadata", async () => {
    const counter = countingExtractor();
    const g = open({ extractor: counter });
    const sources = { a: "x R y", b: "y R z" };
    const times = { a: "2020-01-02" };
    const meta = { a: { author: "ann" }, b: { author: "bob" } };
    const res = await g.insert.sync(sources, { event_time: times, metadata: meta });
    const stored = await g.store.getNode(g.namespace, "SourceVersion", res.sources[0]!.source_version!);
    expect(String(stored?.event_time).startsWith("2020-01-02T00:00:00")).toBe(true);
    expect(stored?.metadata_json).toBe('{"author": "ann"}');
    expect(res.sources[0]!.result!.relations[0]!.event_time?.getUTCFullYear()).toBe(2020);
    expect(statuses(await g.insert.sync(sources, { event_time: times, metadata: meta }))).toEqual({
      a: "unchanged",
      b: "unchanged",
    });
    const moved = await g.insert.sync(sources, { event_time: { a: "2021-01-01" }, metadata: meta });
    expect(statuses(moved)).toEqual({ a: "updated", b: "unchanged" });
    const [dated, cy] = [{ event_time: { a: "2021-01-01" } }, { metadata: { a: { author: "cy" } } }];
    const first = { event_time: times, metadata: { a: meta.a } };
    for (const [given, status] of [
      [{ ...dated, metadata: { a: meta.a } }, "unchanged"],
      [dated, "unchanged"],
      [cy, "updated"],
      [cy, "unchanged"],
      [{}, "unchanged"],
      [first, "updated"],
      [first, "unchanged"],
    ] as const) {
      const again = await g.insert.sync({ a: "x R y" }, given);
      expect([statuses(again), again.warnings.map((w) => w.code)]).toEqual([{ a: status }, []]);
    }
    const calls = counter.calls;
    for (const _ of [1, 2]) {
      await g.insert.text("x R y", { source_id: "a", metadata: { author: "dee" } });
      expect(counter.calls).toBe(calls + 1);
    }
    await expect(g.insert.sync({ a: "x R y" }, { metadata: { c: {} } })).rejects.toMatchObject({
      message: "metadata names sources that sources does not: c",
      field: "metadata",
    });
  });

  it("keeps the facts of a renamed source without an extraction", async () => {
    const llm = extractingLlm();
    const g = open({ llm });
    const text = "Ann Lee works at Acme Corp.";
    const other = "Ann Lee runs Acme Corp.";
    const first = await g.insert.sync({ "a.md": other, "b.md": text });
    const { relations, created_at: then } = first.sources[1]!.result!;
    const rid = relations[0]!.id;
    const versions = await g.relations.versions(rid);
    const cited = async (at = {}) => {
      const records = (await g.retrieve(null, { entity_ids: ["person:ann-lee"], ...at })).context_records;
      const of = (kind: string) => new Set(records.filter((r) => r.kind === kind).flatMap((r) => r.source_ids));
      return [[...of("relation")].sort(), [...of("passage")].sort()];
    };
    const before = [await cited({ as_of: then }), await cited({ known_at: then })];
    expect(before[0]).toEqual([
      ["a.md", "b.md"],
      ["a.md", "b.md"],
    ]);
    const calls = llm.calls;
    const files = { "a.md": other, "moved.md": text };
    const moved = (result: SyncResult) => result.sources.map((s) => [s.source_id, s.status, s.moved_from]);
    const expected = [
      ["a.md", "unchanged", null],
      ["moved.md", "moved", "b.md"],
    ];
    expect(moved(await g.insert.sync(files, { remove_missing: true, dry_run: true }))).toEqual(expected);
    expect((await g.sources.get("b.md"))!.retired_at).toBeNull();
    const result = await g.insert.sync(files, { remove_missing: true });
    expect([moved(result), result.warnings, llm.calls]).toEqual([expected, [], calls]);
    expect(await g.relations.versions(rid)).toEqual(versions);
    expect((await g.relations.get(rid))!.source_count).toBe(2);
    expect((await g.entities.get("person:ann-lee"))!.source_count).toBe(2);
    expect(await cited()).toEqual([
      ["a.md", "moved.md"],
      ["a.md", "moved.md"],
    ]);
    expect([await cited({ as_of: then }), await cited({ known_at: then })]).toEqual(before);
    const [now, old] = [(await g.sources.get("moved.md"))!, (await g.sources.get("b.md"))!];
    expect([now.relations, now.entities, now.retired_at, old.source_version]).toEqual([1, 2, null, null]);
    const copied = await g.store.matchNodes(g.namespace, "Evidence", { equals: { source_id: "moved.md" } });
    const written = copied.map((row) => new Date(row.created_at as string));
    for (const at of [now.created_at!, ...written, old.retired_at!]) {
      for (const near of [-1, 0, 1]) {
        const [relation, passage] = await cited({ known_at: new Date(at.getTime() + near) });
        expect(passage).toEqual(relation);
        expect([
          ["a.md", "b.md"],
          ["a.md", "moved.md"],
        ]).toContainEqual(relation);
      }
    }
    const back = await g.insert.sync({ "a.md": other, "b.md": text }, { remove_missing: true });
    expect(moved(back)[1]).toEqual(["b.md", "moved", "moved.md"]);
    expect([(await g.relations.get(rid))!.source_count, llm.calls]).toEqual([2, calls]);
  });

  it("moves a renamed source only with the event time and metadata it has", async () => {
    const counter = countingExtractor();
    const g = open({ extractor: counter });
    const sync = async (name: string, year: number, author = "ann") => {
      const given = { event_time: { [name]: `${year}-01-02` }, metadata: { [name]: { author } } };
      const found = statuses(await g.insert.sync({ [name]: "ann KNOWS bob" }, { remove_missing: true, ...given }));
      const [relation] = (await g.relations.list()).items;
      return [found[name], relation!.event_time?.getUTCFullYear(), counter.calls];
    };
    expect(await sync("a.md", 2020)).toEqual(["added", 2020, 1]);
    expect(await sync("b.md", 2020)).toEqual(["moved", 2020, 1]);
    expect(await sync("b.md", 2020)).toEqual(["unchanged", 2020, 1]);
    for (const [name, year, author, status, calls] of [
      ["b.md", 2020, "bob", "updated", 2],
      ["a.md", 2020, "bob", "moved", 2],
      ["a.md", 2020, "bob", "unchanged", 2],
      ["c.md", 2020, "ann", "added", 3],
      ["d.md", 2021, "ann", "added", 4],
    ] as const) {
      const [got, , made] = await sync(name, year, author);
      expect([name, got, made]).toEqual([name, status, calls]);
    }
    const moved = await g.insert.sync({ "e.md": "ann KNOWS bob" }, { remove_missing: true });
    expect(statuses(moved)).toEqual({ "e.md": "moved" });
  });

  it("treats only a one-to-one match as a move", async () => {
    const text = "ann KNOWS bob";
    const cases: Array<[string[], Record<string, string | null>, object, Record<string, string>]> = [
      [["b"], { b: text, copy: text }, {}, { b: "unchanged", copy: "added" }],
      [["b"], { c: text, d: text }, {}, { b: "removed", c: "added", d: "added" }],
      [["b", "c"], { d: text }, {}, { b: "removed", c: "removed", d: "added" }],
      [["b", "c"], { c: text, d: text }, {}, { b: "removed", c: "unchanged", d: "added" }],
      [["b", "c"], { c: null, d: text }, {}, { b: "removed", d: "added" }],
      [["b"], { c: "ann LIKES tea" }, {}, { b: "removed", c: "added" }],
      [["b"], { c: text }, { force: true }, { b: "removed", c: "added" }],
      [["b"], { c: text }, { chunking: "markdown" }, { b: "removed", c: "added" }],
      [["b"], { c: text }, { remove_missing: false }, { c: "added" }],
    ];
    for (const [before, given, extra, expected] of cases) {
      const counter = countingExtractor();
      const g = open({ extractor: counter });
      await g.insert.sync(Object.fromEntries(before.map((s) => [s, text])));
      const calls = counter.calls;
      const options = { remove_missing: true, ...extra };
      const plan = await g.insert.sync(given, { ...options, dry_run: true });
      expect(statuses(plan)).toEqual(expected);
      expect(plan.sources.every((s) => s.moved_from === null)).toBe(true);
      expect(counter.calls).toBe(calls);
      expect(statuses(await g.insert.sync(given, options))).toEqual(expected);
      expect(counter.calls).toBeGreaterThan(calls);
    }
  });

  it.each(["LIKES", "KNOWS"])(
    "does not bring back what a retired source stated (%s) when a file moves onto it",
    async (type) => {
      const counter = countingExtractor();
      const g = open({ extractor: counter });
      const text = "ann KNOWS bob";
      const entities = ["ann", "bob"].map((name) => ({ type: "Thing", name }));
      const facts = { entities, relations: [{ from_entity: "thing:ann", type, to_entity: "thing:bob" }] };
      await g.insert.text(text, { source_id: "a.md", facts });
      await g.sources.retire("a.md");
      await g.insert.sync({ "b.md": text });
      const [calls, same] = [counter.calls, type === "KNOWS"];
      const expected = same ? { "a.md": "moved" } : { "a.md": "added", "b.md": "removed" };
      for (const dry_run of [true, false])
        expect(statuses(await g.insert.sync({ "a.md": text }, { remove_missing: true, dry_run }))).toEqual(expected);
      expect(counter.calls).toBe(calls + Number(!same));
      const kept = (await g.relations.list()).items;
      expect(kept.map((r) => [r.type, r.source_count])).toEqual([["KNOWS", 1]]);
    },
  );

  it("extracts a source with evidence recorded by hand under its new id", async () => {
    const counter = countingExtractor();
    const g = open({ extractor: counter });
    await g.insert.sync({ "b.md": "ann KNOWS bob" });
    const evidence = [{ source_id: "b.md", quote: "by hand" }];
    await g.insert.facts({
      relations: [{ from_entity: "thing:ann", type: "KNOWS", to_entity: "thing:bob", evidence }],
    });
    const moved = await g.insert.sync({ "c.md": "ann KNOWS bob" }, { remove_missing: true });
    expect(moved.sources.map((s) => [s.status, s.moved_from])).toEqual([
      ["removed", null],
      ["added", null],
    ]);
    expect(counter.calls).toBe(2);
  });

  it.skipIf(spec.transactional)("keeps every fact of a move finished after its new file was extracted", async () => {
    const moved = { "moved.md": "ann KNOWS bob" };
    const options = { remove_missing: true };
    const extractor = countingExtractor();
    const g = open({ extractor });
    const first = await g.insert.sync({ "b.md": "ann KNOWS bob" });
    const knows = first.sources[0]!.result!.relations[0]!.id;
    const write = g.store.upsertNodes.bind(g.store);
    const spy = vi.spyOn(g.store, "upsertNodes").mockImplementation(async (ns, label, ...rest) => {
      if (label === "Evidence") throw new Error("connection lost");
      return write(ns, label, ...rest);
    });
    expect(statuses(await g.insert.sync(moved, options))).toEqual({ "moved.md": "failed" });
    spy.mockRestore();
    const extract = extractor.extract;
    extractor.extract = (document) => extract({ ...document, text: "ann LIKES bob" });
    expect(statuses(await g.insert.sync(moved))).toEqual({ "moved.md": "added" });
    expect(statuses(await g.insert.sync(moved, options))).toEqual({ "moved.md": "moved" });
    expect((await g.relations.get(knows))!.source_count).toBe(1);
    const cited = (await g.relations.evidence(knows)).items.map((e) => e.source_id);
    expect(cited.sort()).toEqual(["b.md", "moved.md"]);
    expect(statuses(await g.insert.sync({}, options))).toEqual({ "moved.md": "removed" });
    expect((await g.relations.list()).items).toEqual([]);
  });

  it.skipIf(spec.transactional && spec.name !== "sqlite")(
    "finishes a move cut off at any write on the next sync",
    async () => {
      const text = "ann KNOWS bob\nann LIKES tea";
      const options = { folder: "notes", remove_missing: true };
      let cut = 0;
      for (let status = ""; status !== "moved"; cut++) {
        const counter = countingExtractor();
        const g = open({ extractor: counter });
        const first = await g.insert.sync({ "b.md": text }, { folder: "notes" });
        const { created_at: then, relations } = first.sources[0]!.result!;
        const rids = relations.map((r) => r.id);
        await countStoreWrites(g, cut, async () => {
          status = statuses(await g.insert.sync({ "moved.md": text }, options))["moved.md"]!;
        });
        const done = !(await currentVersions(g.store, g.namespace, "b.md")).length;
        for (const rid of rids) expect((await g.relations.get(rid))!.is_current, `cut ${cut}`).toBe(true);
        await g.insert.text("ann KNOWS bob", { source_id: "other.md" });
        const calls = counter.calls;
        const retried = await g.insert.sync({ "moved.md": text }, options);
        expect([counter.calls, statuses(retried)], `cut ${cut}`).toEqual([
          calls,
          { "moved.md": done ? "unchanged" : "moved" },
        ]);
        expect(retried.sources[0]!.moved_from).toBe(done ? null : "b.md");
        const counts = [];
        for (const rid of rids) counts.push((await g.relations.get(rid))!.source_count);
        expect(counts, `cut ${cut}`).toEqual([2, 1]);
        const evidence = (await g.relations.evidence(rids[1]!)).items.map((e) => e.source_id);
        expect(evidence.sort(), `cut ${cut}`).toEqual(["b.md", "moved.md"]);
        const hits = (await g.search("likes tea", { kinds: ["passage"] })).hits.map((h) => h.passage!);
        expect(hits.filter((p) => p.text.includes("LIKES")).map((p) => p.source_id)).toEqual(["moved.md"]);
        const past = await g.retrieve(null, { entity_ids: ["thing:tea"], known_at: then });
        expect(new Set(past.context_records.flatMap((r) => r.source_ids))).toEqual(new Set(["b.md"]));
        expect(statuses(await g.insert.sync({}, options))).toEqual({ "moved.md": "removed" });
        expect((await g.relations.list()).items.map((r) => r.id)).toEqual([rids[0]]);
      }
      expect(cut).toBeGreaterThan(8);
    },
    600_000,
  );

  it("keeps one source version across line endings and a BOM", async () => {
    const counter = countingExtractor();
    const g = open({ extractor: counter });
    const lf = "ann KNOWS bob\nbob WORKS_AT acme";
    const first = await g.insert.text(lf, { source_id: "a.md", replace_source: true });
    for (const text of [
      lf.replaceAll("\n", "\r\n"),
      lf.replaceAll("\n", "\r"),
      `\uFEFF${lf.replaceAll("\n", "\r\n")}`,
    ]) {
      const again = await g.insert.text(text, { source_id: "a.md", replace_source: true });
      expect(again.source_version).toBe(first.source_version);
    }
    const calls = counter.calls;
    const synced = await g.insert.sync({ "a.md": `\uFEFF${lf.replaceAll("\n", "\r\n")}` });
    expect([statuses(synced), counter.calls]).toEqual([{ "a.md": "unchanged" }, calls]);
    const chunks = await g.store.childNodes(g.namespace, "SourceVersion", first.source_version!, "HAS_CHUNK", "Chunk");
    expect(chunks.map((c) => [c.text, lf.slice(c.start_offset as number, c.end_offset as number)])).toEqual([[lf, lf]]);
  });
}

await forEachStore("sync", suite);
