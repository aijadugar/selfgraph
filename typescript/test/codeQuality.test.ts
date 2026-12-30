import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { assignIds } from "../src/code/facts.js";
import type { ResolvedEdge } from "../src/code/model.js";
import { parseFile } from "../src/code/parse.js";
import { resolve } from "../src/code/resolve.js";
import { PY } from "./conformance/helpers.js";

const cases: { name: string; files: Record<string, string>; required: string[][]; forbidden: string[][] }[] =
  JSON.parse(readFileSync(new URL("../../tests/_quality_cases.json", import.meta.url), "utf8"));
let paired: Record<string, ResolvedEdge[]> = {};
if (PY) {
  const python = spawnSync(PY, ["../tests/test_code_quality.py", "--emit"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8",
  });
  if (python.status !== 0) throw new Error(python.stderr);
  paired = JSON.parse(python.stdout);
}

for (const fixture of cases) {
  it.skipIf(!PY)(fixture.name, async () => {
    const files = await Promise.all(
      Object.entries(fixture.files).map(([path, text]) =>
        parseFile({ root: 0, path, source_id: path, language: path.endsWith(".ts") ? "typescript" : "python", text }),
      ),
    );
    const project = { roots: ["/quality"], names: [""], files };
    assignIds(project);
    const edges = resolve(project);
    expect(edges).toEqual(paired[fixture.name]);
    const actual = edges.map((edge) => [edge.type, edge.from_id, edge.to_id]);
    for (const edge of fixture.required) expect(actual).toContainEqual(edge);
    for (const edge of fixture.forbidden) expect(actual).not.toContainEqual(edge);
  });
}

it("batches current versions without writes or evidence churn", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { vi } = await import("vitest");
  const { SelfGraph } = await import("../src/client.js");
  const { KuzuStore } = await import("../src/stores/kuzu.js");
  const dir = mkdtempSync(join(tmpdir(), "sg-quality-"));
  const root = join(dir, "sources");
  mkdirSync(root);
  for (let index = 0; index < 12; index++)
    writeFileSync(join(root, `file${index}.py`), "def helper():\n    return 1\ndef use():\n    helper()\n");
  const path = join(dir, "store");
  const store = new KuzuStore(path);
  const graph = new SelfGraph(store, { namespace: "quality" });
  try {
    await graph.code.index(root);
    const before = await store.matchNodes("quality", "Evidence", { limit: 10000 });
    const calls = vi.spyOn(store as unknown as { _run: (...args: unknown[]) => Promise<unknown> }, "_run");
    const result = await graph.code.index(root);
    const statements = calls.mock.calls.map(([query]) => String(query));
    calls.mockRestore();
    expect(result.files.every((file) => file.status === "unchanged" && file.source_diff === null)).toBe(true);
    expect(statements).toHaveLength(2);
    expect(statements.some((query) => /\b(?:MERGE|CREATE|SET|DELETE)\b/.test(query))).toBe(false);
    expect(await store.matchNodes("quality", "Evidence", { limit: 10000 })).toEqual(before);
  } finally {
    await store.close();
    await KuzuStore.closeDatabase(path);
    rmSync(dir, { recursive: true, force: true });
  }
});
