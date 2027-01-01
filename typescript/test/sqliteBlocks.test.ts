import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { SelfGraph, SQLiteStore } from "../src/index.js";
import { tempDir } from "./helpers.js";

const dir = tempDir("sg-sqlite-blocks-");
const freshFile = () => join(mkdtempSync(join(dir, "try-")), "graph.sqlite");
const sqlite = process.getBuiltinModule?.("node:sqlite");

it.skipIf(!sqlite)("writes and keys many entities in blocks", async () => {
  const store = new SQLiteStore(freshFile());
  await using g = new SelfGraph(store, { namespace: "sq" });
  await g.initialize();
  const internal = store as unknown as { execute(sql: string, params?: unknown[]): unknown };
  const execute = vi.spyOn(internal, "execute");
  const entities = ["Person", "Company"].flatMap((type) =>
    Array.from({ length: 300 }, (_, i) => ({ type, name: `${type} ${i}` })),
  );
  await g.insert.facts({ entities });
  expect(execute.mock.calls.filter(([sql]) => /^(INSERT|DELETE)/.test(sql)).length).toBeLessThan(60);
  const count = (table: string) => internal.execute(`SELECT count(DISTINCT id) AS n FROM ${table}`) as { n: number }[];
  const counts = ["entity_keys", "entity_terms_v5", "entity_terms_v5_dirty"].map((table) => count(table)[0]!.n);
  expect(counts).toEqual([600, 600, 0]);
  expect((await g.entities.find("Company 299", { limit: 1 })).map((m) => m.entity.id)).toEqual(["company:company-299"]);
});

it.skipIf(!sqlite)("gives a new file small pages, so a change rewrites little", async () => {
  const store = new SQLiteStore(freshFile());
  const internal = store as unknown as { execute(sql: string): Record<string, number>[] };
  expect(internal.execute("PRAGMA page_size")[0]!.page_size).toBe(4096);
  await store.close();
});

it.skipIf(!sqlite).each([4096, 16384])("copies the log at the same size with %i byte pages", async (pageSize) => {
  const path = freshFile();
  const older = new sqlite!.DatabaseSync(path);
  older.exec(`PRAGMA page_size = ${pageSize}; PRAGMA journal_mode = WAL; CREATE TABLE older(x)`);
  older.close();
  const store = new SQLiteStore(path);
  await using g = new SelfGraph(store, { namespace: "sq" });
  const internal = store as unknown as {
    execute(sql: string): Record<string, number>[];
    writeWords(...args: unknown[]): void;
  };
  const pragma = (name: string) => internal.execute(`PRAGMA ${name}`)[0]![name]!;
  const logMb = () => (pragma("wal_autocheckpoint") * pragma("page_size")) / 2 ** 20;
  expect(pragma("page_size")).toBe(pageSize);
  expect(logMb()).toBe(32);
  await g.insert.text("Ann works at Acme.", { source_id: "a.md" });
  const during: number[] = [];
  const write = internal.writeWords.bind(store);
  vi.spyOn(internal, "writeWords").mockImplementation((...args) => {
    during.push(logMb());
    write(...args);
  });
  expect((await g.search("Acme")).hits).not.toEqual([]);
  expect(during).toEqual([64]);
  expect(logMb()).toBe(32);
});
