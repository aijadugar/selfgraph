import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as cache from "../src/code/cache.js";
import { available } from "../src/code/parse.js";
import { KuzuStore, SelfGraph, SQLiteStore } from "../src/index.js";
import * as labels from "../src/labels.js";
import * as ops from "../src/ops.js";
import type { GraphPrimitives } from "../src/protocols.js";
import * as kuzu from "../src/stores/kuzu.js";
import { tempDir, tempKuzu } from "./helpers.js";

const FILES = {
  "a.py": "import os\nfrom b import helper\n\ndef one(x):\n    return helper(os.path.join(x))\n",
  "b.py": "import os\nimport json\n\ndef helper(v):\n    return json.dumps(os.fspath(v))\n",
  "c.py": "import os, json\nfrom a import one\n\ndef three():\n    return one(json.loads(os.sep))\n",
};
const LABELS = Object.entries(labels)
  .filter(([name, value]) => name.startsWith("L_") && value !== labels.L_WRITE_GENERATION)
  .map(([, value]) => String(value));
const NS = "default";
const SQLITE = Boolean(process.getBuiltinModule?.("node:sqlite"));
const HELD = (kuzu as { HELD?: { bytes: number; rows: number } }).HELD;
const HOLDS = Boolean((KuzuStore.prototype as GraphPrimitives).holdWrites);
type Store = KuzuStore | SQLiteStore;

/**
 * Every node and edge of a graph as stored, sorted, with its times left out.
 *
 * @param store (Store): the store.
 * @return (Promise<string[]>): the encoded rows.
 */
async function stored(store: Store): Promise<string[]> {
  const rows: unknown[] = [];
  for (const label of LABELS) {
    for (const node of await store.matchNodes(NS, label, { limit: 100_000 })) rows.push([label, node]);
    for (const e of await store.matchEdges(NS, { from_label: label, limit: 100_000 })) {
      rows.push([e.from_id, e.type, e.to_id, e.props]);
    }
  }
  return rows.map((row) => JSON.stringify(row).replace(/20\d\d-\d\d-\d\dT[0-9:.]+(?:\+00:00|Z)/g, "time")).sort();
}

/**
 * Tell how much of each file a graph holds.
 *
 * @param store (Store): the store.
 * @return (Promise<string[]>): complete, absent, or partial, in path order.
 */
async function progress(store: Store): Promise<string[]> {
  return Promise.all(
    Object.keys(FILES).map(async (path) => {
      if ((await ops.currentVersions(store, NS, path)).length) return "complete";
      const rows = await store.matchNodes(NS, labels.L_EVIDENCE, { equals: { source_id: path } });
      return rows.length ? "partial" : "absent";
    }),
  );
}

const root = join(tempDir("sg-code-first-"), "app");
mkdirSync(root);
for (const [path, text] of Object.entries(FILES)) writeFileSync(join(root, path), text);

/**
 * Index the folder into a new graph with no interruption.
 *
 * @param store (Store): a store on a new file.
 * @return (Promise<string[]>): what stored returns.
 */
async function cleanIndex(store: Store): Promise<string[]> {
  await using graph = new SelfGraph(store);
  await graph.code.index(root);
  return await stored(store);
}

describe.skipIf(!available("python"))("first code index", () => {
  beforeEach(() => {
    vi.spyOn(cache, "saveCache").mockResolvedValue(undefined);
  });
  const sqlite = tempDir("sg-first-sqlite-");
  const kinds = {
    sqlite: { open: (path: string) => new SQLiteStore(path), path: (name: string) => join(sqlite, name) },
    kuzu: {
      open: (path: string) => new KuzuStore(path),
      path: (
        (paths) => (name: string) =>
          paths[Number(name)]!
      )(Array.from({ length: 5 }, () => tempKuzu("sg-first-kuzu-"))),
    },
  };

  for (const [kind, { open, path }] of Object.entries(kinds)) {
    const runs = it.skipIf(kind === "sqlite" && !SQLITE);
    runs(`stores what the general write path stores on ${kind}`, async () => {
      const clean = await cleanIndex(open(path("0")));
      const general = vi.spyOn(ops, "firstStatement").mockResolvedValue(false);
      try {
        expect(await cleanIndex(open(path("1")))).toEqual(clean);
        expect(general).toHaveBeenCalledTimes(3);
      } finally {
        general.mockRestore();
      }
      if (kind !== "kuzu" || !HELD) return;
      const limits = { ...HELD };
      Object.assign(HELD, { bytes: 2000, rows: 3 });
      try {
        expect(await cleanIndex(open(path("4")))).toEqual(clean);
      } finally {
        Object.assign(HELD, limits);
      }
    });

    const whole = it.skipIf(kind === "sqlite" ? !SQLITE : !HOLDS);
    whole(`keeps the files before a failing one, and nothing of its own, on ${kind}`, async () => {
      {
        const store = open(path("2"));
        await using graph = new SelfGraph(store);
        const write = store.createEdges.bind(store);
        vi.spyOn(store, "createEdges").mockImplementation(async (ns, from, to, rows) => {
          if (rows.some(([type, source]) => type === "CONTAINS" && source === "file:b.py"))
            throw new Error("disk full");
          await write(ns, from, to, rows);
        });
        await expect(graph.code.index(root)).rejects.toThrow("disk full");
        expect(await progress(store)).toEqual(["complete", "absent", "absent"]);
      }
      const store = open(path("2"));
      await using graph = new SelfGraph(store);
      expect((await graph.code.index(root)).files.map((f) => f.status)).toEqual(["unchanged", "added", "added"]);
      expect(await stored(store)).toEqual(await cleanIndex(open(path("3"))));
    });
  }
});
