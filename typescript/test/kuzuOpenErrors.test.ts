import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import { KuzuStore, SelfGraph, StoreError } from "../src/index.js";
import { buildStore, DEFAULT_SETTINGS } from "../src/runtime.js";
import { kuzuError } from "../src/stores/kuzu.js";
import { buildCli, holdKuzuLock, runCli } from "./helpers.js";

const sqlite = process.getBuiltinModule?.("node:sqlite");
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "selfgraph-ts-open-")));
beforeAll(buildCli);
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function failure(call: () => Promise<unknown>): Promise<StoreError> {
  try {
    await call();
  } catch (exc) {
    expect(exc).toBeInstanceOf(StoreError);
    return exc as StoreError;
  }
  throw new Error("the open succeeded");
}

describe("kuzu open failures", () => {
  it("reports a path whose directory cannot be created as invalid_setting on uri", async () => {
    writeFileSync(join(root, "file"), "");
    const path = join(root, "file", "dir", "g.kuzu");
    const error = await failure(async () => new KuzuStore(path));
    expect([error.code, error.field, error.message]).toEqual([
      "invalid_setting",
      "uri",
      `could not open Kuzu database '${path}': cannot create directory '${join(root, "file", "dir")}' (ENOTDIR)`,
    ]);
    const run = runCli(["--store", "kuzu", "--uri", path, "readiness"], {
      env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined },
    });
    expect([run.code, run.err.startsWith(`error[invalid_setting]: ${error.message}\n`)]).toEqual([2, true]);
  });

  it.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
    "reports a path the OS denies as invalid_setting on uri, and still reads read-only",
    async () => {
      const locked = mkdtempSync(join(root, "ro-"));
      const seed = new SelfGraph(new KuzuStore(join(locked, "seed.kuzu")));
      await seed.initialize();
      await seed.entities.create("Ann", "Person");
      await seed.close();
      chmodSync(locked, 0o555);
      try {
        const path = join(locked, "g.kuzu");
        const error = await failure(() => new SelfGraph(new KuzuStore(path)).initialize());
        expect([error.code, error.field, error.message]).toEqual([
          "invalid_setting",
          "uri",
          `could not open Kuzu database '${path}': cannot open file '${path}' (EACCES); make the file and its directory writable by this process, pass a path it can write, or set read_only to read an existing database`,
        ]);
        const run = runCli(["--store", "kuzu", "--uri", path, "entity", "list"], {
          env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined },
        });
        expect([run.code, run.err.startsWith(`error[invalid_setting]: ${error.message}\n`)]).toEqual([2, true]);
        const g = new SelfGraph(new KuzuStore(join(locked, "seed.kuzu"), { read_only: true }));
        await g.initialize();
        expect((await g.entities.list()).items.map((e) => e.name)).toEqual(["Ann"]);
        await g.close();
        const write = await failure(async () => {
          const w = new SelfGraph(new KuzuStore(join(locked, "seed.kuzu")));
          try {
            await w.initialize();
            await w.entities.create("Bob", "Person");
          } finally {
            await w.close();
          }
        });
        expect([write.code, write.message.split(" (")[0]]).toEqual([
          "invalid_setting",
          `Kuzu query failed: cannot open file '${join(locked, "seed.kuzu.wal")}'`,
        ]);
      } finally {
        chmodSync(locked, 0o755);
      }
    },
  );

  it("reports a read-only filesystem as invalid_setting on uri", () => {
    const error = kuzuError(
      new Error("IO exception: Cannot open file /mnt/g.kuzu: Read-only file system"),
      "x",
      "/mnt/g.kuzu",
    );
    expect([error.code, error.field, error.message.startsWith("x: cannot open file '/mnt/g.kuzu' (EROFS); ")]).toEqual([
      "invalid_setting",
      "uri",
      true,
    ]);
  });

  it.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
    "keeps an unreadable file in a query on a writable store as query_failed",
    async () => {
      const dir = mkdtempSync(join(root, "csv-"));
      const csv = join(dir, "s.csv");
      writeFileSync(csv, "a\n");
      chmodSync(csv, 0o000);
      const g = new SelfGraph(new KuzuStore(join(dir, "g.kuzu")));
      try {
        await g.initialize();
        const error = await failure(() => g.runCypher(`LOAD FROM '${csv}' RETURN *`));
        expect([error.code, error.field, error.message.includes("Permission denied")]).toEqual([
          "query_failed",
          undefined,
          true,
        ]);
      } finally {
        await g.close();
        chmodSync(csv, 0o644);
      }
    },
  );

  it.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
    "tells a read-only open of an unreadable database to make it readable",
    async () => {
      const path = join(mkdtempSync(join(root, "unreadable-")), "g.kuzu");
      const seed = new SelfGraph(new KuzuStore(path));
      await seed.initialize();
      await seed.close();
      chmodSync(path, 0o000);
      try {
        const error = await failure(() => new SelfGraph(new KuzuStore(path, { read_only: true })).initialize());
        expect([error.code, error.field, error.message]).toEqual([
          "invalid_setting",
          "uri",
          `could not open Kuzu database '${path}': cannot open file '${path}' (EACCES); make the file readable by this process`,
        ]);
      } finally {
        chmodSync(path, 0o644);
      }
    },
  );

  it("reports a database another process holds as store_locked, and opens once it is freed", async () => {
    const path = join(root, "lock.kuzu");
    const release = await holdKuzuLock(path);
    try {
      const error = await failure(() => new SelfGraph(new KuzuStore(path)).initialize());
      expect([error.code, error.message]).toEqual([
        "store_locked",
        `could not open Kuzu database '${path}': another process (an MCP server or script) has this Kuzu database open; Kuzu allows one process at a time`,
      ]);
    } finally {
      await release();
    }
    const store = new KuzuStore(path);
    await store.initialize();
    await store.close();
  });

  it("waits up to busyTimeout for another process to close the database", async () => {
    const path = join(root, "wait.kuzu");
    const release = await holdKuzuLock(path);
    let released: Promise<void> | undefined;
    try {
      const early = await failure(() => new KuzuStore(path, { busyTimeout: 0.1 }).initialize());
      expect(early.code).toBe("store_locked");
      const settings = { store: "kuzu", uri: path, kuzu_busy_timeout: "30" };
      const graphs = ["Ann", "Bob"].map((name) => [name, SelfGraph.connect(settings)] as const);
      setTimeout(() => {
        released = release();
      }, 300);
      await Promise.all(graphs.map(([, g]) => g.initialize()));
      expect(released).toBeDefined();
      for (const [name, g] of graphs) await g.entities.create(name, "Person");
      for (const [, g] of graphs) await g.close();
    } finally {
      await (released ?? release());
    }
    expect(() => new KuzuStore(path, { busyTimeout: -1 })).toThrow(
      "busy_timeout must be a non-negative number of seconds, got -1",
    );
  });

  it("keeps later graphs on the path behind the one that waits for the lock", async () => {
    const path = join(root, "queue.kuzu");
    const waiting = new KuzuStore(path, { busyTimeout: 30 });
    const later = new KuzuStore(path);
    const release = await holdKuzuLock(path);
    const opened = waiting.initialize();
    let released: Promise<void> | undefined;
    try {
      const queue = waiting.writeQueueKey();
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(later.writeQueueKey()).toBe(queue);
      setTimeout(() => {
        released = release();
      }, 300);
      await Promise.all([opened, later.initialize()]);
    } finally {
      await (released ?? release());
    }
    await waiting.close();
    await later.close();
  });

  it.skipIf(sqlite === undefined)("migrate waits for another process to close the Kuzu source", async () => {
    const path = join(root, "source.kuzu");
    const seed = new SelfGraph(new KuzuStore(path));
    await seed.initialize();
    await seed.entities.create("Ann", "Person");
    await seed.close();
    const release = await holdKuzuLock(path);
    const chunks: string[] = [];
    const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown, ...rest: unknown[]) => {
      chunks.push(String(chunk));
      (rest.find((r) => typeof r === "function") as (() => void) | undefined)?.();
      return true;
    });
    let released: Promise<void> | undefined;
    setTimeout(() => {
      released = release();
    }, 300);
    try {
      const args = ["--kuzu-busy-timeout", "30", "migrate", "--from", path, "--to", join(root, "copy.sqlite")];
      expect(await main(args)).toBe(0);
    } finally {
      out.mockRestore();
      await (released ?? release());
    }
    expect(JSON.parse(chunks.join(""))).toMatchObject({ from: path, namespaces: [{ namespace: "default" }] });
  });

  it("opens a database another process reads read-only, refusing writes, unless read_only is set", async () => {
    const path = join(root, "shared.kuzu");
    const seed = new SelfGraph(new KuzuStore(path));
    await seed.initialize();
    await seed.entities.create("Ann", "Person");
    await seed.close();
    const release = await holdKuzuLock(path, true);
    try {
      const g = new SelfGraph(new KuzuStore(path));
      await g.initialize();
      expect((await g.entities.list()).items.map((e) => e.name)).toEqual(["Ann"]);
      const write = await failure(() => g.entities.create("Bob", "Person"));
      expect([write.code, write.message]).toEqual([
        "read_only_store",
        "Kuzu query failed: this Kuzu database is open read-only and refuses writes",
      ]);
      await g.close();
      const strict = await failure(() => new SelfGraph(new KuzuStore(path, { read_only: false })).initialize());
      expect(strict.code).toBe("store_locked");
    } finally {
      await release();
    }
    const g = new SelfGraph(new KuzuStore(path));
    await g.initialize();
    await g.entities.create("Bob", "Person");
    await g.close();
  });

  it("opens two stores on a path another process reads read-only, not only the first", async () => {
    const path = join(root, "pair.kuzu");
    const seed = new SelfGraph(new KuzuStore(path));
    await seed.initialize();
    await seed.entities.create("Ann", "Person");
    await seed.close();
    const release = await holdKuzuLock(path, true);
    try {
      const graphs = [new SelfGraph(new KuzuStore(path)), new SelfGraph(new KuzuStore(path))];
      await Promise.all(graphs.map((g) => g.initialize()));
      for (const g of graphs) {
        expect((await g.entities.list()).items.map((e) => e.name)).toEqual(["Ann"]);
        await g.close();
      }
    } finally {
      await release();
    }
  });

  it("keeps one Kuzu file per project, read-only for a read-only server once it exists", async () => {
    const home = join(root, "home");
    const app = join(home, "work", "app");
    mkdirSync(join(app, ".git"), { recursive: true });
    mkdirSync(join(app, "src"));
    mkdirSync(join(home, "other"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    const cwd = vi.spyOn(process, "cwd");
    const storePath = (folder: string, read_only: boolean | string | null = null) => {
      cwd.mockReturnValue(folder);
      return buildStore({ ...DEFAULT_SETTINGS, store: "kuzu", read_only }) as unknown as {
        path: string;
        options: object;
      };
    };
    try {
      const digest = createHash("sha256").update(realpathSync(app)).digest("hex").slice(0, 12);
      const expected = join(home, ".selfgraph", "projects", `app-${digest}.kuzu`);
      expect([storePath(app).path, storePath(join(app, "src")).path]).toEqual([expected, expected]);
      const other = storePath(join(home, "other")).path;
      expect([other === expected, basename(other).startsWith("other-")]).toEqual([false, true]);
      expect(storePath(home).path).toBe(join(home, ".selfgraph", "default.kuzu"));
      expect(() => storePath(app, true)).toThrow(expect.objectContaining({ code: "database_not_found" }));
      expect(existsSync(expected)).toBe(false);
      const fresh = new SelfGraph(new KuzuStore(expected));
      await fresh.initialize();
      expect([existsSync(expected), storePath(app, true).options]).toEqual([true, { busyTimeout: 0 }]);
      await fresh.close();
      expect(storePath(app, "1").options).toEqual({ read_only: true, busyTimeout: 0 });
    } finally {
      cwd.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("reports a read-only open of a path with no database as query_failed, and opens read-write after", async () => {
    const path = join(root, "none.kuzu");
    const error = await failure(() => new SelfGraph(new KuzuStore(path, { read_only: true })).initialize());
    expect([error.code, error.message]).toEqual([
      "query_failed",
      `could not open Kuzu database '${path}': Cannot create an empty database under READ ONLY mode.`,
    ]);
    const store = new KuzuStore(path);
    await store.initialize();
    await store.close();
  });

  it("keeps read-only in-memory Kuzu writable and masks a server URI given to SQLite", () => {
    const memory = buildStore({ ...DEFAULT_SETTINGS, store: "kuzu", uri: ":memory:", read_only: true });
    expect((memory as unknown as { options: object }).options).toEqual({ busyTimeout: 0 });
    let wrong: unknown;
    try {
      buildStore({ ...DEFAULT_SETTINGS, store: "sqlite", uri: "bolt://user:hunter2@h:1/x", read_only: true });
    } catch (exc) {
      wrong = exc;
    }
    expect(wrong).toBeInstanceOf(StoreError);
    expect((wrong as StoreError).code).toBe("invalid_setting");
    expect(String((wrong as StoreError).message)).not.toContain("hunter2");
  });

  it("names a missing relative store by its absolute path", () => {
    const folder = mkdtempSync(join(root, "relative-"));
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(folder);
    try {
      expect(() => buildStore({ ...DEFAULT_SETTINGS, store: "sqlite", uri: "typo.sqlite", read_only: true })).toThrow(
        `no store exists at '${join(folder, "typo.sqlite")}'`,
      );
    } finally {
      cwd.mockRestore();
    }
  });
});
