import { writeFileSync } from "node:fs";

import { test } from "vitest";

import { KuzuStore, SelfGraph } from "../../typescript/src/index.js";

test("code parity emits the TypeScript side", async () => {
  const folder = process.env.CODE_PARITY_DIR;
  const dest = process.env.CODE_PARITY_OUT;
  if (!folder || !dest) return;
  const graph = new SelfGraph(new KuzuStore(""), { namespace: "probe" });
  try {
    await graph.initialize();
    await graph.code.index(folder);
    const entities: [string, string, string][] = [];
    for await (const e of graph.entities.iterate()) entities.push([e.id, e.type, e.name]);
    const relations: [string, string, string, string, unknown][] = [];
    for await (const r of graph.relations.iterate()) {
      relations.push([r.id, r.from_entity, r.type, r.to_entity, r.properties?.resolution ?? null]);
    }
    writeFileSync(dest, JSON.stringify({ entities, relations }));
  } finally {
    await graph.close();
  }
}, 600_000);
