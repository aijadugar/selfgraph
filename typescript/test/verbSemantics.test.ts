import { expect, it } from "vitest";
import { SelfGraph } from "../src/index.js";
import { TOOLS } from "../src/mcp.js";
import { KUZU_SPEC, uniqueNs } from "./helpers.js";

it("content upsert aliases preserve records", async () => {
  const g = new SelfGraph(KUZU_SPEC.make(), { namespace: uniqueNs("content-verbs"), extraction: "regex" });
  try {
    await g.initialize();
    expect(g.content).toBe(g.insert);
    const first = await g.content.upsertText("Ann works at Acme.", { source_id: "note" });
    const second = await g.insert.text("Ann works at Acme.", { source_id: "note" });
    expect(first.source_version).toBe(second.source_version);
    const facts = { entities: [{ name: "Ann", type: "Person" }] };
    const one = await g.content.upsertFacts(facts);
    const two = await g.insert.facts(facts);
    expect(one.entities.map((e) => e.id)).toEqual(two.entities.map((e) => e.id));
  } finally {
    await g.close();
  }
});

it("write tool descriptions name semantics", () => {
  for (const name of ["upsert_text", "upsert_facts"])
    expect(TOOLS.find((t) => t.name === name)?.description).toContain("upsert");
  for (const name of ["create_relation", "create_preference", "create_decision"]) {
    expect(TOOLS.find((t) => t.name === name)?.description).toContain("fail if");
    expect(TOOLS.find((t) => t.name === name)?.description).toContain("insert_facts");
  }
});
