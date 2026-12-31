import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as cache from "../src/code/cache.js";
import { limitsOf, walk } from "../src/code/files.js";
import * as parse from "../src/code/parse.js";
import { SelfGraph, SQLiteStore } from "../src/index.js";
import { now } from "../src/internal/time.js";
import { L_CODE_INDEX } from "../src/labels.js";
import * as ops from "../src/ops.js";
import type { GraphPrimitives } from "../src/protocols.js";
import { captureLog, forEachStore, freshGraphs, type StoreSpec, tempDir } from "./helpers.js";

function tree(root: string, files: Record<string, string>): string {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

const src = (v: number) => ({
  "a.py": `def h(x):\n    return x + ${v}\n`,
  "b.py": `from a import h\n\ndef m():\n    return h(${v})\n`,
});
const sqlite = process.getBuiltinModule?.("node:sqlite");
const taken = (r: { skipped: { path: string; reason: string }[] }) =>
  r.skipped.some((s) => s.path === "note.py" && s.reason === "source_taken");

function onUpsert(g: SelfGraph, label: string, fn: (tx: GraphPrimitives) => Promise<void>) {
  const realTx = g.store.transaction.bind(g.store);
  return vi.spyOn(g.store, "transaction").mockImplementation((body) =>
    realTx(async (tx) => {
      const orig = tx.upsertNode.bind(tx);
      let hit = false;
      tx.upsertNode = async (ns, lbl, id, props) => {
        const out = await orig(ns, lbl, id, props);
        if (!hit && lbl === label) {
          hit = true;
          await fn(tx);
        }
        return out;
      };
      return body(tx);
    }),
  );
}

describe.skipIf(!parse.available("python") || sqlite === undefined)("code index unchanged cache", () => {
  it("handles lifecycle, races, torn chunk reads, and save errors", async () => {
    const files: Record<string, string> = { ...src(1) };
    for (let i = 0; i < 200; i++) files[`s_${String(i).padStart(3, "0")}_${"x".repeat(100)}.txt`] = "0";
    const dir = tempDir("sg-code-cb-");
    const [repo, db] = [tree(join(dir, "r"), files), join(dir, "db", "g.sqlite")];
    mkdirSync(dirname(db), { recursive: true });
    const g1 = new SelfGraph(new SQLiteStore(db), { namespace: "cb", schema: { entities: [{ name: "Note" }] } });
    const g2 = new SelfGraph(new SQLiteStore(db), { namespace: "cb" });
    const spy = vi.spyOn(parse, "parseFile");
    const liveA = async () => (await g1.neighbors("file:a.py", { direction: "out" })).neighbors.map((n) => n.entity.id);
    const realTx = g1.store.transaction.bind(g1.store);
    const reindex = async (opts?: Parameters<typeof g1.code.index>[1]) => {
      spy.mockClear();
      return g1.code.index(repo, opts);
    };
    try {
      const first = await reindex();
      expect([spy.mock.calls.length, first.files.map((f) => f.status)]).toEqual([2, ["added", "added"]]);
      expect(readdirSync(dirname(db)).every((n) => /^g\.sqlite(-(wal|shm))?$/.test(n))).toBe(true);
      const node = await g1.store.getNode(g1.namespace, L_CODE_INDEX, L_CODE_INDEX);
      expect(typeof node?.hash === "string" && node.hash.length === 64 && Number(node.chunks) >= 2).toBe(true);
      const cached = await reindex();
      expect([await g2.code.index(repo), spy.mock.calls.length]).toEqual([cached, 0]);
      const ids = (await g1.store.matchNodes(g1.namespace, L_CODE_INDEX)).map((r) => String(r.id));
      await g1.store.deleteNodes(g1.namespace, L_CODE_INDEX, ids);
      expect([await reindex(), spy.mock.calls.length]).toEqual([cached, 2]);
      await g2.entities.create("n", "Note");
      await reindex();
      expect(spy).toHaveBeenCalledTimes(2);
      const rows = await g1.exportSnapshot({ allow_inconsistent: true });
      expect(rows.every((r) => !(r.kind === "node" && r.label === L_CODE_INDEX))).toBe(true);
      expect((await g1.dropNamespace()).nodes).toBe(rows.filter((r) => r.kind === "node").length);
      for (const [v, during] of [
        [10, false],
        [20, true],
      ] as const) {
        await g1.store.deleteNodes(g1.namespace, L_CODE_INDEX, [L_CODE_INDEX]);
        tree(repo, src(v));
        const hook = during
          ? onUpsert(g1, "SourceVersion", async (tx) => {
              const at = now();
              await ops.retireSource(tx, g1.namespace, "a.py", at, at, null);
              await ops.bumpWriteGeneration(tx, g1.namespace);
            })
          : vi.spyOn(g1.store, "transaction").mockImplementationOnce(async (fn) => {
              const r = await realTx(fn);
              await g2.sources.retire("a.py");
              return r;
            });
        await reindex();
        hook.mockRestore();
        expect(await g1.store.getNode(g1.namespace, L_CODE_INDEX, L_CODE_INDEX)).toBeNull();
        if (during) expect(await liveA()).toEqual([]);
        await reindex();
        expect([spy.mock.calls.length, await liveA()]).toEqual([2, ["function:a.py:h"]]);
      }
      await reindex({ ignore: ["b.py"], remove_missing: false });
      const realMatch = g1.store.matchNodes.bind(g1.store);
      const matchSpy = vi.spyOn(g1.store, "matchNodes").mockImplementation(async (ns, label, opts) => {
        if (label === L_CODE_INDEX) {
          matchSpy.mockRestore();
          await g2.code.index(repo, { ignore: ["a.py"], remove_missing: false });
          spy.mockClear();
        }
        return realMatch(ns, label, opts);
      });
      const res = await reindex({ ignore: ["b.py"], remove_missing: false });
      expect([spy.mock.calls.map(([s]) => s.source_id), res.files.map((f) => f.path)]).toEqual([["a.py"], ["a.py"]]);
      tree(repo, src(99));
      onUpsert(g1, L_CODE_INDEX, () => Promise.reject(new Error("cache write failed")));
      const { result: resFail, logged } = await captureLog(() => reindex());
      expect(resFail.files.map((f) => f.path).sort()).toEqual(["a.py", "b.py"]);
      expect(logged.some((m) => m.includes("cache save failed"))).toBe(true);
    } finally {
      vi.restoreAllMocks();
      await g2.close();
      await g1.close();
    }
  });
});

if (parse.available("python")) {
  await forEachStore("code index cache invalidation", (spec: StoreSpec) => {
    const open = freshGraphs(spec, "code_cache");
    it("invalidates on inputs, taken sources, version, grammar, limits, and git", async () => {
      const dir = tempDir(`sg-code-cache-${spec.name}-`);
      const repo = tree(join(dir, "m"), { ...src(1), "tsconfig.json": '{"a": 1}\n' });
      const g = open();
      const spy = vi.spyOn(parse, "parseFile");
      const realAvail = parse.available;
      const aSpy = vi.spyOn(parse, "available");
      const idx = async (opts?: Parameters<typeof g.code.index>[1], c = g, r = repo) => {
        spy.mockClear();
        return [await c.code.index(r, opts), spy.mock.calls.length] as const;
      };
      try {
        expect([(await idx())[1], (await idx())[1]]).toEqual([2, 0]);
        await expect(g.code.index(repo, { limits: { entities: 1 } })).rejects.toThrow("code index exceeds 1 entities");
        for (const [f, want] of [
          [{ "a.py": "def h(x):\n    return x + 10\n" }, 2],
          [{ "tsconfig.json": '{"a": 2}\n' }, 2],
          [{ ".gitignore": "*.log\n" }, 2],
          [{ "c.py": "def c():\n    return 3\n" }, 3],
        ] as const) {
          tree(repo, f);
          expect([(await idx())[1], (await idx())[1]]).toEqual([want, 0]);
        }
        expect([(await idx({ ignore: ["b.py"] }))[1], (await idx({ ignore: ["b.py"] }))[1]]).toEqual([2, 0]);
        rmSync(join(repo, "c.py"));
        expect((await idx({ remove_missing: false }))[1]).toBe(2);
        const [rem, nRem] = await idx({ remove_missing: true });
        const st = Object.fromEntries(rem.files.map((f) => [f.path, f.status]));
        expect([nRem, st]).toEqual([2, { "a.py": "unchanged", "b.py": "unchanged", "c.py": "removed" }]);
        tree(repo, { "note.py": "def taken():\n    return 0\n" });
        await idx();
        await g.insert.facts({ entities: [{ type: "Note", name: "N" }], relations: [] }, { source_id: "note.py" });
        const [t1, nt1] = await idx();
        expect([nt1, taken(t1), await idx()]).toEqual([3, true, [t1, 0]]);
        rmSync(join(repo, "note.py"));
        const [td, ntd] = await idx({ remove_missing: true });
        expect([ntd, taken(td), await idx({ remove_missing: true })]).toEqual([2, true, [td, 0]]);
        if (realAvail("javascript")) {
          tree(repo, { "ctx.js": "export function help() { return 1; }\n" });
          await idx();
          const [p1, np1] = await idx({ languages: ["python"] });
          expect([np1 > 0, await idx({ languages: ["python"] })]).toEqual([true, [p1, 0]]);
        }
        const scip = join(dir, "idx.scip");
        writeFileSync(scip, Buffer.from("\x0a\x04\x1a\x02/a"));
        const [s1, ns1] = await idx({ scip: [scip] });
        expect([ns1 > 0, s1.notices.some((n) => n.code === "scip_unmatched")]).toEqual([true, true]);
        expect(await idx({ scip: [scip] })).toEqual([s1, 0]);
        writeFileSync(scip, Buffer.from("\x0a\x04\x1a\x02/b"));
        expect([(await idx({ scip: [scip] }))[1] > 0, (await idx())[1] > 0]).toEqual([true, true]);
        const walkOpts = { languages: null, patterns: [], limits: limitsOf(null), available: realAvail };
        const walked = await walk([repo], [""], walkOpts);
        const grams = cache.grammarVersions(realAvail);
        const h0 = cache.indexHash({ version: "0.4.0", grammars: grams }, walked, []);
        expect(h0).not.toBe(cache.indexHash({ version: "9.9.9", grammars: grams }, walked, []));
        aSpy.mockImplementation((lang) => lang === "python");
        expect((await idx())[1]).toBeGreaterThan(0);
        aSpy.mockImplementation(realAvail);
        const [gr, gg] = [tree(join(dir, "git"), { "a.py": "def v1():\n    pass\n" }), open()];
        const gBase = ["-c", "user.email=a@b", "-c", "user.name=a", "-C", gr];
        const git = (c: string) => execFileSync("git", [...gBase, ...c.split(" ")], { encoding: "utf8" }).trim();
        for (const cmd of ["init -q -b main", "add .", "commit -qm v1"]) git(cmd);
        tree(gr, { "a.py": "def v2():\n    pass\n" });
        expect([(await idx(undefined, gg, gr))[1], (await idx(undefined, gg, gr))[1]]).toEqual([1, 0]);
        for (const cmd of ["add .", "commit -qm v2"]) git(cmd);
        const sha = git("rev-parse HEAD");
        expect([(await idx(undefined, gg, gr))[1], (await idx(undefined, gg, gr))[1]]).toEqual([1, 0]);
        vi.spyOn(process, "cwd").mockReturnValue(gr);
        const out = await gg.neighbors("file:a.py", { direction: "out", at_commit: sha });
        expect(out.neighbors.map((n) => n.entity.id)).toEqual(["function:a.py:v2"]);
      } finally {
        vi.restoreAllMocks();
      }
    });
  });
}
