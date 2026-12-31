import { expect, it } from "vitest";
import type { SelfGraph } from "../src/index.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

const BASE = "Mara Lind owns the Billing Service. The Billing Service runs in Zurich and depends on Queue Seven.";
const NEXT = "Omar Reed owns the Billing Service. The Billing Service runs in Zurich.";

/** Every stored entity, evidence record, passage, and source version of a graph, without its times. */
async function dump(graph: SelfGraph): Promise<unknown> {
  const out: Record<string, string[]> = {};
  for (const label of ["Entity", "Evidence", "Chunk", "SourceVersion", "SourceCountWitness"]) {
    const rows = await graph.store.matchNodes(graph.namespace, label, {});
    const kept = rows.map((row) => Object.entries(row).filter(([k]) => k !== "ns" && !/_at$|^history|^id_key/.test(k)));
    out[label] = kept.map((row) => JSON.stringify(row.sort(([a], [b]) => (a < b ? -1 : 1)))).sort();
  }
  const relations = (await graph.relations.list({ limit: 500 })).items;
  out.relations = relations.map((r) => JSON.stringify([r.id, r.revision, r.properties, r.source_count])).sort();
  return out;
}

await forEachStore("insert.text with facts later", (spec: StoreSpec) => {
  const fresh = freshGraphs(spec, "facts_later");

  it("finds the text at once, and inserting it again gives the graph of a normal insert", async () => {
    const [normal, saved] = [fresh(), fresh()];
    const texts = [BASE, NEXT, "# Empty\n\n# Full\n\nAcme Corp works with Omar Reed 😀 in Oslo.\n\n# Tail\n"];
    for (const [i, text] of texts.entries()) {
      const options = { source_id: `s${i}`, chunking: "markdown" as const };
      await normal.insert.text(text, options);
      expect((await saved.insert.text(text, { ...options, facts: "later" })).relations).toEqual([]);
      expect((await saved.search("Reed OR Mara")).hits.length).toBeGreaterThan(0);
    }
    expect((await saved.insert.waiting()).map((w) => [w.source_id, w.state])).toEqual([
      ["s0", "waiting"],
      ["s1", "waiting"],
      ["s2", "waiting"],
    ]);
    for (const [i, text] of texts.entries()) {
      await saved.insert.text(text, { source_id: `s${i}`, chunking: "markdown" });
    }
    expect(await saved.insert.waiting()).toEqual([]);
    expect(await dump(saved)).toEqual(await dump(normal));
  });

  it("leaves no text without its mark when a save stops part way", async () => {
    for (let stop = 1; stop < 20; stop++) {
      const graph = fresh();
      await graph.initialize();
      const store = graph.store as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      let writes = 0;
      for (const name of ["upsertNode", "upsertNodes", "createEdges"]) {
        const write = store[name]!.bind(store);
        store[name] = async (...args) => {
          if (++writes === stop) throw new Error("stopped");
          return write(...args);
        };
      }
      store.holdWrites = () => expect.unreachable("the source is not new or has no facts yet");
      const options = { source_id: "a", replace_source: true, facts: "later" } as const;
      await graph.insert.text(BASE, options).catch((error) => expect(error.message).toContain("stopped"));
      const rows = await graph.store.matchNodes(graph.namespace, "SourceVersion", {});
      expect(rows.filter((row) => row.facts_state !== "waiting")).toEqual([]);
      writes += stop;
      await graph.insert.text(BASE, options);
      expect((await graph.insert.waiting()).map((w) => w.state)).toEqual(["waiting"]);
      await graph.insert.text(BASE, { ...options, facts: {} });
      expect(await graph.insert.waiting()).toEqual([]);
    }
  });

  const facts = {
    entities: ["Mara Lind", "Zurich"].map((name) => ({ type: "Thing", name })),
    relations: [{ from_entity: "thing:mara-lind", type: "KNOWS", to_entity: "thing:zurich" }],
  };
  const states = async (graph: SelfGraph) => (await graph.insert.waiting()).map((w) => [w.source_id, w.state]);

  it.each(["extracted", "given", "waiting", "replaced", "erased"])(
    "brings a text back when saved again: %s",
    async (was) => {
      const [graph, normal] = [fresh(), fresh()];
      const given = { given: facts, waiting: "later" as const }[was];
      await graph.insert.text(BASE, { source_id: "a", ...(given && { facts: given }) });
      if (was === "replaced") {
        await graph.insert.text(NEXT, { source_id: "a", replace_source: true });
        await normal.insert.text(NEXT, { source_id: "a" });
      } else await graph.sources[was === "erased" ? "erase" : "retire"]("a");
      await graph.insert.text(BASE, { source_id: "a", facts: "later" });
      expect(await states(graph)).toEqual([["a", "waiting"]]);
      expect((await graph.sources.get("a"))!.retired_at).toBeNull();
      expect((await graph.search("Mara Lind owns")).hits.map((hit) => hit.passage?.text)).toContain(BASE);
      for (const g of [graph, normal]) await g.insert.text(BASE, { source_id: "a" });
      const found = [graph, normal].map(async (g) =>
        (await g.relations.list()).items.map((r) => `${r.id} ${r.source_count}`).sort(),
      );
      expect(await found[0]).toEqual(await found[1]);
      expect(await states(graph)).toEqual([]);
    },
  );

  it.each([
    [facts, false],
    [facts, true],
    [undefined, true],
  ])("does not save a text again that has its facts: %#", async (given, replace_source) => {
    const [graph, options] = [fresh(), { source_id: "a", replace_source }];
    await graph.insert.text(BASE, { ...options, facts: given });
    const before = await dump(graph);
    const again = await graph.insert.text(BASE, { ...options, facts: "later" });
    expect(again.warnings.map((w) => w.code)).toEqual(["source_unchanged"]);
    expect([await dump(graph), await states(graph)]).toEqual([before, []]);
    for (const other of [{ metadata: { k: 1 } }, { event_time: "2024-01-01" }, { force: true }]) {
      await graph.insert.text(BASE, { ...options, ...other, facts: "later" });
      expect(await states(graph)).toEqual([["a", "waiting"]]);
      await graph.insert.text(BASE, { ...options, facts: given });
    }
  });

  it("lets a text without facts wait, whatever its chunking was", async () => {
    const graph = fresh();
    await graph.insert.text(BASE, { source_id: "empty", facts: {} });
    await graph.insert.text(BASE, { source_id: "off", extraction: "off" });
    await graph.insert.facts(facts, { source_id: "apart" });
    for (const source_id of ["empty", "off", "apart"])
      await graph.insert.text(BASE, { source_id, facts: "later", chunking: "markdown" });
    expect(await states(graph)).toEqual(["empty", "off", "apart"].map((id) => [id, "waiting"]));
  });
});
