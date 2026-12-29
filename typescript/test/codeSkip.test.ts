import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import * as parse from "../src/code/parse.js";
import type { CodeIndexResult } from "../src/index.js";
import { freshGraphs, KUZU_SPEC, tempDir } from "./helpers.js";

const grammars = vi.hoisted(() => ({ installed: true, missing: "" }));

vi.mock("../src/code/parse.js", async (original) => {
  const real = await original<typeof import("../src/code/parse.js")>();
  return {
    ...real,
    available: (language: string) => grammars.installed && language !== grammars.missing && real.available(language),
  };
});

/**
 * Map each file a code index changed to its status.
 *
 * @param result (CodeIndexResult): the result.
 * @return (Record<string, string>): each path that is not unchanged, with its status.
 */
function statuses(result: CodeIndexResult): Record<string, string> {
  return Object.fromEntries(result.files.filter((f) => f.status !== "unchanged").map((f) => [f.path, f.status]));
}

const ROOT_OR_WINDOWS = process.platform === "win32" || process.getuid?.() === 0;

describe.skipIf(!parse.available("python"))("skipped code files", () => {
  const open = freshGraphs(KUZU_SPEC, "code_skip");
  const dir = tempDir("sg-code-skip-");

  it.skipIf(ROOT_OR_WINDOWS)("keeps unreadable files and directories with their relations", async () => {
    const root = join(dir, "unreadable");
    const files = {
      "a.py": "def top():\n    pass\n",
      "locked.py": "def helper():\n    pass\n\n\ndef caller():\n    helper()\n",
      "shut/c.py": "def inside():\n    leaf()\n\n\ndef leaf():\n    pass\n",
      "listed/b.py": "def outer():\n    inner()\n\n\ndef inner():\n    pass\n",
      "listed/inner/x.py": "def nested():\n    leaflet()\n\n\ndef leaflet():\n    pass\n",
      "shut/sub/d.py": "def deep():\n    pass\n",
      "shut_other/gone.py": "def gone():\n    pass\n",
      "locked.py_extra.py": "def extra():\n    pass\n",
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    const g = open();
    await g.code.index(root);
    const before = (await g.relations.list({ limit: 100 })).items.length;
    expect(before).toBeGreaterThan(0);
    chmodSync(join(root, "locked.py"), 0);
    chmodSync(join(root, "shut"), 0);
    chmodSync(join(root, "listed"), 0o444);
    try {
      const kept = await g.code.index(root);
      expect(kept.skipped.map((s) => [s.path, s.reason])).toEqual([
        ["listed/b.py", "unreadable"],
        ["listed/inner", "unreadable"],
        ["locked.py", "unreadable"],
      ]);
      expect(kept.notices.map((n) => [n.path, n.code])).toEqual([["shut", "unreadable_directory"]]);
      expect(statuses(kept)).toEqual({});
      expect(kept.totals.files.removed).toBe(0);
      expect((await g.relations.list({ limit: 100 })).items.length).toBe(before);
      rmSync(join(root, "shut_other", "gone.py"));
      rmSync(join(root, "locked.py_extra.py"));
      const pruned = await g.code.index(root);
      expect(statuses(pruned)).toEqual({ "shut_other/gone.py": "removed", "locked.py_extra.py": "removed" });
      expect((await g.relations.list({ limit: 100 })).items.length).toBe(before - 2);
    } finally {
      chmodSync(join(root, "locked.py"), 0o644);
      chmodSync(join(root, "shut"), 0o755);
      chmodSync(join(root, "listed"), 0o755);
    }
    const restored = await g.code.index(root);
    expect([statuses(restored), restored.skipped, restored.notices]).toEqual([{}, [], []]);
    expect((await g.relations.list({ limit: 100 })).items.length).toBe(before - 2);
  });

  it("names each language whose grammar is missing when another language was parsed", async () => {
    const root = join(dir, "mixed");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "a.py"), "def a():\n    pass\n");
    for (const name of ["b", "c"]) writeFileSync(join(root, `${name}.rb`), `def ${name}\nend\n`);
    grammars.missing = "ruby";
    try {
      const result = await open().code.index(root);
      expect(statuses(result)).toEqual({ "a.py": "added" });
      expect(result.warnings.map((w) => [w.code, w.message])).toEqual([
        [
          "grammar_missing",
          'no grammar is installed for Ruby (2 files), so these files were not parsed; install them with pip install "selfgraph' +
            '[code]" in Python, or npm install web-tree-sitter tree-sitter-ruby in TypeScript',
        ],
      ]);
    } finally {
      grammars.missing = "";
    }
  });

  it("keeps only a language or grammar skip's index and warns when no grammar is installed", async () => {
    const root = join(dir, "proj");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "a.py"), "def a():\n    b()\n\n\ndef b():\n    pass\n");
    const g = open();
    await g.code.index(root);
    const before = (await g.relations.list({ limit: 100 })).items.length;
    const other = await g.code.index(root, { languages: ["go"] });
    expect(other.skipped.map((s) => [s.path, s.reason])).toEqual([["a.py", "not_selected"]]);
    expect([statuses(other), other.warnings]).toEqual([{}, []]);
    grammars.installed = false;
    try {
      const bare = await g.code.index(root);
      expect(bare.skipped.map((s) => [s.path, s.reason])).toEqual([["a.py", "grammar_missing"]]);
      expect(statuses(bare)).toEqual({});
      expect(bare.warnings.map((w) => [w.code, w.message])).toEqual([
        [
          "grammar_missing",
          'no grammar is installed for Python (1 file), so these files were not parsed; install them with pip install "selfgraph' +
            '[code]" in Python, or npm install web-tree-sitter tree-sitter-python in TypeScript',
        ],
      ]);
    } finally {
      grammars.installed = true;
    }
    expect([(await g.relations.list({ limit: 100 })).items.length, before > 0]).toEqual([before, true]);
    rmSync(join(root, "a.py"));
    expect(statuses(await g.code.index(root))).toEqual({ "a.py": "removed" });
    writeFileSync(join(root, "b.py"), "def b():\n    c()\n\n\ndef c():\n    pass\n");
    writeFileSync(join(root, "d.py"), "def d():\n    pass\n");
    await g.code.index(root);
    writeFileSync(join(root, "b.py"), `def e():\n    pass\n${"#".repeat(200)}`);
    writeFileSync(join(root, "d.py"), Buffer.from([0, 1, 2]));
    const changed = await g.code.index(root, { limits: { file_bytes: 100 } });
    expect(changed.skipped.map((s) => [s.path, s.reason]).sort()).toEqual([
      ["b.py", "too_large"],
      ["d.py", "binary"],
    ]);
    expect(statuses(changed)).toEqual({ "b.py": "removed", "d.py": "removed" });
    expect((await g.relations.list({ limit: 100 })).items).toEqual([]);
  });
});
