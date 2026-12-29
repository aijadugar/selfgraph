import { expect, it } from "vitest";
import { SelfGraph } from "../src/index.js";
import { forEachStore, freshGraphs } from "./helpers.js";

const schema = {
  entities: [{ name: "Person", properties: [{ name: "role", required: true }] }, { name: "Company" }],
  relations: [{ type: "WORKS_AT", from: { types: ["Person"] }, to: { types: ["Company"] } }],
};

await forEachStore("write warnings", (spec) => {
  const open = freshGraphs(spec, "write-warnings");
  it("returns single resource warnings without storing them or leaking between writes", async () => {
    const graph = open({
      schema,
      contradiction: "llm",
      llm: {
        generate: async () => {
          throw new Error("a relation without rivals needs no judgment");
        },
      },
    });
    const person = await graph.entities.create("Ada", "Person", { properties: { role: "builder" } });
    const company = await graph.entities.create("Acme", "Company");
    const [relation, decision] = await Promise.all([
      graph.relations.create(company.id, "WORKS_AT", person.id),
      graph.decisions.create("Pick"),
    ]);
    expect(relation.warnings.map((w) => w.code)).toEqual(["endpoint_type_violation", "endpoint_type_violation"]);
    expect(Object.keys(relation.warnings[0]!).sort()).toEqual(["chunk_id", "code", "merge_id", "message", "source_id"]);
    expect([decision.warnings, company.warnings, person.warnings]).toEqual([[], [], []]);
    expect((await graph.relations.get(relation.id))!.warnings).toEqual([]);
    const changed = await graph.entities.update(person.id, { remove_properties: ["role"] });
    expect(changed.warnings.length).toBeGreaterThan(0);
    expect((await graph.entities.get(person.id))!.warnings).toEqual([]);
    expect(await graph.store.getNode(graph.namespace, "Entity", person.id)).not.toHaveProperty("warnings");
    const pref = await graph.preferences.create(person.id, "employer", company.id);
    expect(pref.warnings).toEqual([]);
    expect((await graph.preferences.update(pref.id, { strength: 0.5 })).warnings).toEqual([]);
    expect((await graph.decisions.update(decision.id, { title: "Picked" })).warnings).toEqual([]);
    expect((await graph.relations.update(relation.id, { set_properties: { x: 1 } })).warnings).toEqual([]);
    expect((await graph.decisions.delete(decision.id)).warnings).toEqual([]);
    expect((await graph.relations.delete(relation.id)).warnings).toEqual([]);
    expect((await graph.preferences.delete(pref.id)).warnings).toEqual([]);
    expect((await graph.entities.delete(person.id)).warnings).toEqual([]);
  });

  it("explains empty graphs and missing matches", async () => {
    const graph = open({ level: "light" });
    expect((await graph.retrieve("nobody")).reason).toBe("empty_graph");
    expect((await graph.search("nobody")).reason).toBe("empty_graph");
    expect((await graph.checkAnswerable("who runs Acme")).missing_information).toEqual([
      { reason: "empty_graph", terms: ["runs", "acme"], suggestion: null },
    ]);
    await graph.entities.create("Ada", "Person");
    expect((await graph.retrieve("unmatched")).reason).toBe("no_seeds_matched");
    expect((await graph.search("unmatched")).reason).toBe("no_matches");
    expect((await graph.retrieve("Ada")).reason).toBeNull();
    expect((await graph.search("Ada")).reason).toBeNull();
  });

  it("names a namespace that differs from an empty one only by case or separators", async () => {
    const held = open({});
    await held.entities.create("Ada", "Person");
    const empty = new SelfGraph(held.store, { namespace: held.namespace.toUpperCase().replaceAll("_", " ") });
    expect((await empty.readiness()).lint).toEqual([
      { code: "similar_namespace", severity: "warning", count: 1, sample: [held.namespace] },
    ]);
    const result = await empty.retrieve("Ada");
    expect([result.reason, result.similar]).toEqual(["empty_graph", [held.namespace]]);
    expect(await held.retrieve("nobody")).not.toHaveProperty("similar");
    expect((await held.readiness()).lint.map((issue) => issue.code)).not.toContain("similar_namespace");
  });

  it("reports the fallback engine and custom extractor in graph and result tiers", async () => {
    const graph = open({ extraction: "spacy" });
    expect([graph.tiers.extraction, graph.tiers.seeds]).toEqual(["regex", "bm25"]);
    expect((await graph.insert.text("Ada builds Engines.")).tiers.extraction).toBe("regex");
    expect((await graph.retrieve("Ada")).tiers.seeds).toBe(graph.tiers.seeds);
    const custom = open({
      extractor: { tier: "claimed", extract: async () => ({ entities: [] }) },
      extraction: "regex",
    });
    expect(custom.tiers.extraction).toBe("custom");
    expect((await custom.insert.text("Ada builds Engines.")).tiers.extraction).toBe("custom");
  });
});
