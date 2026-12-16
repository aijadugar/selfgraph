import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ids } from "../src/index.js";
import { bySource, live, mask, py, roundFloats, specs, ts } from "./conformance/helpers.js";
import { dump, write } from "./conformance/ts_side.js";
import { uniqueNs } from "./helpers.js";

// Each attempt writes the same 40k-entity graph once in Python and once in TypeScript, and that work takes
// 70-130s on CI runners against the suite-wide 120s limit. A timed-out attempt is not cancelled, so the retry
// runs while the first attempt still holds the shared Kuzu file and fails on its lock instead of retrying.
const GRAPH_TIMEOUT = 240_000;

describe.skipIf(!specs.length)("cross-language conformance with the Python SDK", () => {
  for (const { name: store } of specs) {
    it.skipIf(!live.get(store))(
      `${store}: Python and TypeScript read, write, and agree on the same graph`,
      { timeout: GRAPH_TIMEOUT },
      async () => {
        const nsPy = uniqueNs("conf_py");
        const nsTs = uniqueNs("conf_ts");

        const pyOps = py("write", store, nsPy);
        const tsOps = await ts(store, nsTs, write);
        expect(tsOps.dedupe_conflicts).toEqual({ "relation:touch-b": ["active", "flags"] });
        expect(tsOps.facts_none).toBe("invalid facts: expected object");
        for (const ops of [pyOps, tsOps]) {
          const names = (ops as { unicode_text: { entities: { name: string }[] } }).unicode_text.entities.map(
            (entity) => entity.name,
          );
          expect(names).toEqual(expect.arrayContaining(["Émile Zola", "Łukasz Nowak"]));
        }
        for (const ops of [pyOps, tsOps]) {
          const nearMiss = (ops as { near_miss_text: { entities: { id: string }[]; warnings: { code: string }[] } })
            .near_miss_text;
          expect(nearMiss.entities.map((entity) => entity.id)).toEqual([
            "thing:apollo-13",
            "thing:apollo-17",
            "thing:stroustrup",
            "thing:c-plus-plus-20",
            "thing:c-plus-plus",
            "thing:c-sharp",
            "thing:alibaba",
          ]);
          expect(nearMiss.warnings.map((w) => w.code)).toEqual(["basic_extraction", "caseless_script"]);
        }
        for (const ops of [pyOps, tsOps]) {
          const openers = (ops as { opener_text: { entities: { id: string }[] } }).opener_text;
          expect(openers.entities.map((entity) => entity.id)).toEqual([
            "thing:evan-hall",
            "thing:berlin",
            "thing:bob-stone",
            "thing:ann",
            "thing:june-carter",
          ]);
        }

        const pyReadsPy = py("dump", store, nsPy);
        const tsReadsPy = await ts(store, nsPy, (g) => dump(g, nsPy));
        expect(pyReadsPy).toMatchObject({
          known_at_sources: { seeds: ["database:hydradb"], counts: { "database:hydradb": 1, "company:acme": 1 } },
        });

        const tsReadsTs = await ts(store, nsTs, (g) => dump(g, nsTs));
        const pyReadsTs = py("dump", store, nsTs);
        for (const snapshot of [pyReadsPy, tsReadsPy, tsReadsTs, pyReadsTs]) {
          expect((snapshot as { symbol_entity_ids: { ids: string[] } }).symbol_entity_ids.ids).toEqual([
            "language:c-plus-plus",
            "language:c-sharp",
            "language:c",
            "language:f-sharp",
            "language:disney-plus",
            "language:disney",
            "language:a-plus-b",
            "language:sharp-1",
            "language:plus",
            "language:c-plus-plus",
            "language:dot-net",
            "language:net",
            "language:asp-net",
            "language:minus-5",
            "language:5",
            "language:minus-5",
            "language:churn-50-percent",
            "language:churn-50",
            "language:bang-=",
            "language:=",
            "language:yahoo-bang",
            "language:5-10",
          ]);
          expect(
            (snapshot as { canonical_fact_ids: { decision_context: string } }).canonical_fact_ids.decision_context,
          ).toContain("Decision: Pick employer");
        }
        if (store === "kuzu") {
          for (const snapshot of [pyReadsPy, tsReadsPy, tsReadsTs, pyReadsTs]) {
            expect(snapshot).toMatchObject({
              filters: {
                aliases_equals: [{ id: "person:jane-doe" }],
                aliases_any_of: [{ id: "person:jane-doe" }],
                empty_any_of: [],
              },
            });
          }
        }

        const evidence = mkdtempSync(join(tmpdir(), `selfgraph-conformance-${store}-`));
        const keep = { pyOps, tsOps, pyReadsPy, tsReadsPy, tsReadsTs, pyReadsTs };
        for (const [name, value] of Object.entries(keep))
          writeFileSync(join(evidence, `${name}.json`), JSON.stringify(value, null, 2));
        const where = `(snapshots in ${evidence})`;

        expect(roundFloats(tsReadsPy), `TS decodes Python-written data exactly ${where}`).toEqual(
          roundFloats(pyReadsPy),
        );
        expect(roundFloats(pyReadsTs), `Python decodes TS-written data exactly ${where}`).toEqual(
          roundFloats(tsReadsTs),
        );
        expect(mask(roundFloats(bySource(tsReadsTs))), `both libraries write the same graph ${where}`).toEqual(
          mask(roundFloats(bySource(pyReadsPy))),
        );
        expect(mask(tsOps), `both libraries return the same results ${where}`).toEqual(mask(pyOps));
        const dec = ids.decisionId("person:jane-doe", "Pick HydraDB");
        const step = ids.stepId(dec, 0);
        for (const ops of [pyOps, tsOps]) {
          expect((ops as { dec_retry: unknown }).dec_retry).toEqual({
            links: [
              ["CONSIDERED", dec, "database:postgres"],
              ["FROM", step, "company:acme"],
              ["MADE_DECISION", "person:jane-doe", dec],
              ["RESULTED_IN", dec, "database:hydradb"],
              ["TO", step, "database:hydradb"],
            ],
            unchanged: true,
          });
        }
        if (store === "hydradb") {
          for (const ops of [pyOps, tsOps]) {
            expect((ops as { extra_label: unknown }).extra_label).toEqual({
              primary: "extra:batch-1",
              batch_extra: "extra:batch-2",
              single_extra: "extra:single",
            });
          }
        }
        for (const ops of [pyOps, tsOps]) {
          expect((ops as { large_document: unknown }).large_document).toEqual({ entity: 40_000, relation: 40_000 });
        }
        for (const ops of [pyOps, tsOps]) {
          expect((ops as { namespaces: unknown }).namespaces).toEqual({
            active: "<ns>:listed:a",
            namespaces: [
              { namespace: "<ns>:listed:a", entities: 2, relations: 1 },
              { namespace: "<ns>:listed:b", entities: 0, relations: 0 },
            ],
          });
        }
        for (const ops of [pyOps, tsOps]) {
          const folded = (ops as { rows_folded: Record<string, string[][]> }).rows_folded;
          expect(Object.fromEntries(Object.entries(folded).map(([name, ws]) => [name, ws.length]))).toEqual({
            bool_int: 1,
            nested: 1,
            evidence_only: 0,
            explicit_id: 0,
          });
        }
        for (const ops of [pyOps, tsOps]) {
          const exported = (ops as { export_facts: { first: unknown; second: unknown } }).export_facts;
          expect(exported.second, "an export inserts back to the same facts").toEqual(exported.first);
        }
        for (const ops of [pyOps, tsOps]) {
          const plural = (ops as { retrieval_plural_seeds: Record<string, { seeds: string[]; verdict: string }> })
            .retrieval_plural_seeds;
          expect(Object.values(plural).map((row) => [row.seeds.length > 0, row.verdict])).toEqual(
            Object.keys(plural).map(() => [true, "answerable"]),
          );
        }
        rmSync(evidence, { recursive: true, force: true });
      },
      300_000,
    );
  }
});
