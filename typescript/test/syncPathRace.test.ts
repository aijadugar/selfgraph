import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { SelfGraph } from "../src/client.js";
import { descriptorPath, realPath } from "../src/internal/filePath.js";
import { type FolderScan, globPattern, scanFolder, syncFiles } from "../src/runtime.js";

const hooks = vi.hoisted(() => ({
  afterResolve: (_path: unknown) => {},
  afterOpen: (_fd: number) => {},
  afterStat: () => {},
  resolvedAs: (_path: unknown, resolved: string) => resolved,
  listed: (names: unknown) => names,
}));
vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  return {
    ...original,
    realpathSync: Object.assign(
      (path: fs.PathLike, options?: unknown) => {
        const resolved = original.realpathSync(path, options as undefined);
        hooks.afterResolve(path);
        return hooks.resolvedAs(path, resolved);
      },
      {
        native: (path: fs.PathLike, options?: unknown) => {
          const resolved = original.realpathSync.native(path, options as undefined);
          hooks.afterResolve(path);
          return resolved;
        },
      },
    ),
    readdirSync: (path: fs.PathLike, options?: unknown) =>
      hooks.listed(original.readdirSync(path, options as undefined)),
    fstatSync: (...args: Parameters<typeof original.fstatSync>) => {
      const stat = original.fstatSync(...args);
      hooks.afterStat();
      return stat;
    },
    openSync: (...args: Parameters<typeof original.openSync>) => {
      const fd = original.openSync(...args);
      hooks.afterOpen(fd);
      return fd;
    },
  };
});

const WINDOWS = process.platform === "win32";
const roots: string[] = [];
const scanOf = (paths: string[]): FolderScan => ({
  found: new Map(paths.map((path) => [path, ""])),
  kept: new Set(),
  failed: [],
  unreadable: [],
  named: [],
});
afterEach(() => {
  hooks.afterResolve = () => {};
  hooks.afterOpen = () => {};
  hooks.afterStat = () => {};
  hooks.resolvedAs = (_path, resolved) => resolved;
  hooks.listed = (names) => names;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

it.each(["file", "parent", "opened-parent", "verified-parent"])(
  "reads only the verified descriptor after replacing %s",
  async (phase) => {
    const rawBase = fs.mkdtempSync(join(tmpdir(), "sg-sync-race-"));
    const base = realPath(rawBase);
    roots.push(base);
    const root = join(base, "project");
    const notes = join(root, "notes");
    const outside = join(base, "project-outside");
    fs.mkdirSync(notes, { recursive: true });
    fs.mkdirSync(outside);
    const text = "inside\r\n" + "é".repeat(40000);
    const name = "note-é.md";
    fs.writeFileSync(join(notes, name), text);
    fs.writeFileSync(join(outside, name), "OUTSIDE_SENTINEL");
    fs.symlinkSync(join(notes, name), join(root, "link.md"), "file");
    fs.symlinkSync(join(outside, name), join(root, "outside.md"), "file");
    const probe = fs.openSync(join(notes, name), fs.constants.O_RDONLY);
    try {
      const actual = (await descriptorPath.get())(probe);
      expect(actual.toLowerCase()).toBe(realPath(join(notes, name)).toLowerCase());
      expect(realPath(join(rawBase, "project", "notes", name)).toLowerCase()).toBe(actual.toLowerCase());
      expect(fs.readFileSync(probe, "utf8") === text).toBe(true);
    } finally {
      fs.closeSync(probe);
    }
    const sync = vi.fn(async () => ({ warnings: [] }));
    const graph = { insert: { sync } } as unknown as SelfGraph;
    const initial = await syncFiles(
      graph,
      root,
      scanOf(["link.md", "outside.md"]),
      new Set(["link.md", "outside.md"]),
      {},
      root,
    );
    expect(initial.warnings.filter((w) => w.source_id === "project/link.md")).toEqual([]);
    expect(sync).toHaveBeenLastCalledWith(
      { "project/link.md": text, "project/outside.md": null },
      { folder: "project", path: root },
    );
    let swapped = false;
    const descriptors: number[] = [];
    const swap = () => {
      swapped = true;
      if (phase === "file") {
        fs.unlinkSync(join(notes, name));
        fs.symlinkSync(join(outside, name), join(notes, name), "file");
      } else {
        try {
          fs.renameSync(notes, join(root, "old-notes"));
        } catch (exc) {
          if (
            !["opened-parent", "verified-parent"].includes(phase) ||
            !["EPERM", "EACCES", "EBUSY"].includes((exc as NodeJS.ErrnoException).code ?? "")
          )
            throw exc;
          return;
        }
        fs.symlinkSync(outside, notes, process.platform === "win32" ? "junction" : "dir");
      }
    };
    hooks.afterResolve = (path) => {
      if (path === join(notes, name) && ["file", "parent"].includes(phase) && !swapped) swap();
    };
    hooks.afterOpen = (fd) => {
      descriptors.push(fd);
      if (phase === "opened-parent") swap();
    };
    hooks.afterStat = () => {
      if (phase === "verified-parent" && !swapped) swap();
    };
    const path = `notes/${name}`;
    await syncFiles(graph, root, scanOf([path]), new Set([path]), {}, root + (process.platform === "win32" ? sep : ""));
    expect(swapped).toBe(true);
    expect(sync).toHaveBeenLastCalledWith(
      { [`project/${path}`]: ["opened-parent", "verified-parent"].includes(phase) ? text : null },
      { folder: "project", path: root },
    );
    for (const fd of descriptors) expect(() => fs.fstatSync(fd)).toThrow();
  },
);
it.skipIf(!WINDOWS)("keeps distinct Unicode directories outside the allowed root", async () => {
  const base = realPath(fs.mkdtempSync(join(tmpdir(), "sg-sync-unicode-")));
  roots.push(base);
  const root = join(base, "İ");
  const outside = join(base, "i\u0307");
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  fs.writeFileSync(join(outside, "note.md"), "OUTSIDE_SENTINEL");
  fs.symlinkSync(join(outside, "note.md"), join(root, "link.md"), "file");
  const sync = vi.fn(async () => ({ warnings: [] }));
  const graph = { insert: { sync } } as unknown as SelfGraph;
  await syncFiles(graph, root, scanOf(["link.md"]), new Set(["link.md"]), {}, realPath(root));
  expect(sync).toHaveBeenCalledWith({ "İ/link.md": null }, { folder: "İ", path: realPath(root) });
});

it.skipIf(WINDOWS)("skips a link that spells a found file in another letter case", () => {
  const root = realPath(fs.mkdtempSync(join(tmpdir(), "sg-sync-spelled-")));
  roots.push(root);
  fs.writeFileSync(join(root, "a.md"), "Ann works at Acme.");
  fs.symlinkSync("a.md", join(root, "alias.md"));
  if (!fs.existsSync(join(root, "A.md"))) fs.linkSync(join(root, "a.md"), join(root, "A.md"));
  hooks.resolvedAs = (path, resolved) => (String(path) === join(root, "alias.md") ? join(root, "A.md") : resolved);
  hooks.listed = (names) =>
    (names as fs.Dirent<Buffer>[]).filter((entry) => String((entry as { name?: unknown }).name ?? entry) !== "A.md");
  expect([...scanFolder(root, [globPattern("**/*.md")]).found.keys()]).toEqual(["a.md"]);
});

it.skipIf(WINDOWS)("names the synced folder as the file system stores it", async () => {
  const base = realPath(fs.mkdtempSync(join(tmpdir(), "sg-sync-case-")));
  roots.push(base);
  fs.mkdirSync(join(base, "Notes"));
  fs.writeFileSync(join(base, "Notes", "a.md"), "Ann works at Acme.");
  if (!fs.existsSync(join(base, "notes"))) fs.symlinkSync(join(base, "Notes"), join(base, "notes"), "dir");
  const typed = join(base, "notes");
  hooks.resolvedAs = (path, resolved) => (String(path) === typed ? typed : resolved);
  hooks.listed = (names) => (Array.isArray(names) ? names.filter((name) => name !== "notes") : names);
  const sync = vi.fn(async () => ({ warnings: [] }));
  const graph = { insert: { sync } } as unknown as SelfGraph;
  await syncFiles(graph, typed, scanOf(["a.md"]), new Set(["a.md"]), {});
  expect(sync).toHaveBeenCalledWith({ "Notes/a.md": "Ann works at Acme." }, { folder: "Notes", path: typed });
});
