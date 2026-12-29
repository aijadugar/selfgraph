import { describe, expect, it } from "vitest";
import type { GraphPrimitives } from "../src/index.js";
import { listRelations, relationVersions, scan } from "../src/ops.js";

const lister =
  (total: number, limits: number[], serverCap = Number.POSITIVE_INFINITY) =>
  async (skip: number, limit: number): Promise<number[]> => {
    limits.push(limit);
    const size = Math.max(0, Math.min(total - skip, limit, serverCap));
    return Array.from({ length: size }, (_, i) => skip + i);
  };

describe("paged reads", () => {
  it("a long read takes a few growing pages", async () => {
    const limits: number[] = [];
    const rows = await scan(lister(51_000, limits));
    expect(rows).toEqual(Array.from({ length: 51_000 }, (_, i) => i));
    expect(limits).toEqual([500, 1000, 2000, 4000, ...Array(7).fill(8000)]);
  });

  it.each([undefined, 500, 1200, 5000])("reads every row under a server row cap of %s", async (serverCap) => {
    for (const total of [0, 499, 500, 501, 1500, 1501, 12_345]) {
      expect(await scan(lister(total, [], serverCap))).toEqual(Array.from({ length: total }, (_, i) => i));
    }
  });

  it.each([undefined, 1200])(
    "lists past relations of a type and its alias whole under a row cap of %s",
    async (cap) => {
      const edge = (id: string, type: string, revision: number, is_current = true) => {
        const props = { id, ns: "n", type, from_entity: "t:a", to_entity: "t:b", revision, is_current };
        return { type, from_id: "t:a", to_id: "t:b", props: { ...props, created_at: "2020-01-01T00:00:00+00:00" } };
      };
      const edges = [
        ...Array.from({ length: 1300 }, (_, i) => edge("relation:many", "KNOWS", i + 1, i === 1299)),
        edge("relation:next", "KNOWS", 1),
        edge("relation:other", "LIKES", 1),
      ];
      const runner = {
        matchEdges: async (_: string, f: { type: string; id_gt?: string | null; skip: number; limit: number }) =>
          edges
            .filter((e) => e.type === f.type && (f.id_gt == null || e.props.id > f.id_gt))
            .slice(f.skip, f.skip + Math.min(f.limit, cap ?? f.limit)),
      } as unknown as GraphPrimitives;
      const args = { type: "KNOWS", aliases: ["LIKES"], skip: 0, limit: 50, include_invalidated: true };
      const listed = await listRelations(runner, "n", args);
      expect(listed.map((r) => [r.id, r.revision])).toEqual([
        ["relation:many", 1300],
        ["relation:next", 1],
        ["relation:other", 1],
      ]);
    },
  );

  it.each([
    ["relation", "KNOWS"],
    ["preference", "PREFERS"],
  ] as const)("reads the versions of many %s ids whole under a row cap", async (kind, type) => {
    const ids = Array.from({ length: 100 }, (_, i) => `${kind}:${String(i).padStart(3, "0")}`);
    const revisions = Array.from({ length: 13 }, (_, n) => n);
    const asked: number[] = [];
    const runner = {
      edgeVersions: async (_ns: string, _from: string, _to: string, wanted: string[]) => {
        asked.push(wanted.length);
        return wanted.flatMap((id) => revisions.map((revision) => ({ type, props: { id, revision } }))).slice(0, 1200);
      },
    } as unknown as GraphPrimitives;
    const found = await relationVersions(runner, "n", ids, kind);
    expect([...found].map(([id, rows]) => [id, rows.map((e) => e.props.revision)])).toEqual(
      ids.map((id) => [id, revisions]),
    );
    expect(asked).toEqual([100, 50, 25, 25, 50, 25, 25]);
  });
});
