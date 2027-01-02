import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ids } from "../src/index.js";
import { bySource, live, mask, pyAsync, roundFloats, specs, ts } from "./conformance/helpers.js";
import { dump, write } from "./conformance/ts_side.js";
import { storeTimeout, uniqueNs } from "./helpers.js";

const FILE_STORES = new Set(["kuzu", "sqlite", "ladybug"]);

/**
 * Run the steps together on a server store, and one after another on a file store that only one process may open.
 *
 * @param store (string): the store under test.
 * @param steps (Array<() => Promise<unknown>>): the steps.
 * @return (Promise<unknown[]>): each step's result, in order.
 */
async function overlap(store: string, steps: Array<() => Promise<unknown>>): Promise<unknown[]> {
  if (!FILE_STORES.has(store)) return Promise.all(steps.map((step) => step()));
  const out: unknown[] = [];
  for (const step of steps) out.push(await step());
  return out;
}

/**
 * Check the results both SDKs must return for the shared write operations.
 * @param ops (unknown): one SDK's write results.
 * @param store (string): the store under test.
 */
function expectSharedResults(ops: unknown, store: string): void {
  expect((ops as { backfilled_relations: unknown }).backfilled_relations).toEqual([
    ["thing:paris"],
    ["thing:rome"],
    ["thing:berlin"],
    ["thing:berlin"],
  ]);
  const dec = ids.decisionId("person:jane-doe", "Pick HydraDB");
  const step = ids.stepId(dec, 0);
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
  if (store === "hydradb") {
    expect((ops as { extra_label: unknown }).extra_label).toEqual({
      primary: "extra:batch-1",
      batch_extra: "extra:batch-2",
      single_extra: "extra:single",
    });
  }
  expect((ops as { large_document: unknown }).large_document).toEqual({ entity: 40_000, relation: 40_000 });
  const none = { relation_history: 0, preferences: 0, preference_history: 0, decisions: 0, sources: 0, passages: 0 };
  expect((ops as { namespaces: unknown }).namespaces).toEqual({
    active: "<ns>:listed:a",
    namespaces: [
      { namespace: "<ns>:listed:a", entities: 2, relations: 1, ...none, relation_history: 1 },
      { namespace: "<ns>:listed:b", entities: 0, relations: 0, ...none, decisions: 1 },
    ],
    similar: {
      lint: [{ code: "similar_namespace", severity: "warning", count: 1, sample: ["<ns>:listed:a"] }],
      retrieve: ["empty_graph", ["<ns>:listed:a"]],
    },
  });
  const folded = (ops as { rows_folded: Record<string, string[][]> }).rows_folded;
  expect(Object.fromEntries(Object.entries(folded).map(([name, ws]) => [name, ws.length]))).toEqual({
    bool_int: 1,
    nested: 1,
    evidence_only: 0,
    explicit_id: 0,
    outcome_in_alternatives: 1,
  });
  const { extracted, ...located } = (
    ops as { quotes_located: Record<string, { warnings: unknown[]; evidence: unknown[]; held?: unknown[] }> }
  ).quotes_located;
  expect(extracted?.held, "each extracted fact whose quote fails the check is held").toHaveLength(7);
  expect(
    Object.fromEntries(
      Object.entries(located).map(([name, row]) => [
        name,
        [row.warnings.length, row.evidence[0], row.evidence[2], row.evidence[3]],
      ]),
    ),
  ).toEqual({
    invented: [1, null, null, null],
    folded: [0, "Ann Lee works at Acme", 0, 21],
    repeated: [0, "Ann Lee works at Acme", 30, 51],
    end_only: [0, "Ann Lee works at Acme", 30, 51],
    emoji_strasse: [0, "Acme on Hauptstraße", 19, 38],
    nel_space: [0, "Ann\x85Lee works", 0, 13],
    bom_not_space: [1, null, null, null],
  });
  const exported = (ops as { export_facts: { first: object; second: object; stale: [string[]] } }).export_facts;
  expect({ ...exported.second, exported_at: null }, "an export inserts back to the same facts").toEqual({
    ...exported.first,
    exported_at: null,
  });
  const kept = exported.stale[0].filter((w) => w.startsWith("stored_kept: "));
  expect(kept.map((w) => w.split(" ")[1]).sort(), "an old export keeps later writes").toEqual([
    "decision",
    "entity",
    "relation",
  ]);
  const refs = (ops as { wiki_refs: Record<string, [string, string, string, number][]> }).wiki_refs;
  const targets = (file: string) => refs[file]!.map(([, target]) => target);
  expect(targets("a/Meeting.md")).toEqual(["note:ai", "note:ux"]);
  expect(refs["a/Meeting.md"]!.map(([, , , start]) => start)).toEqual([0, 134]);
  expect(targets("Raw.md")).toEqual(["note:a1", "note:a2", "note:a3"]);
  expect(targets("Percent.md")).toEqual(["note:a1"]);
  expect(targets("PercentBlock.md")).toEqual(["note:a1", "note:a2"]);
  expect(refs["Prefixes.md"]).toEqual([["LINKS_TO", "note:a1", "See [[A1]].", 200_008]]);
  expect(refs["Span.md"]).toEqual([["LINKS_TO", "note:t", "See `one\ntwo\nthree` and [[T]].", 0]]);
  expect(targets("Comments.md")).toEqual(["note:a1", "note:a2", "note:a3"]);
  expect(targets("Nested.md")).toEqual(["note:a1", "note:a2", "note:a3"]);
  for (const file of ["Blocks.md", "Closers.md", "Markup.md", "Containers.md", "Scope.md", "Depth.md"]) {
    expect(targets(file), file).toEqual(["note:a1", "note:a2", "note:a3", "note:a4"]);
  }
  expect(targets("Cells.md")).toEqual(["note:a1", "note:a2", "note:a3", "note:a4", "note:a5"]);
  expect(targets("Continuation.md")).toEqual(["note:a1", "note:a2", "note:a3", "note:a4", "note:a5", "note:a6"]);
  expect(refs["Continuation.md"]![0]).toEqual(["USES", "note:a1", "- USES\n  <!--\n  - old\n  -->\n  [[A1]]", 0]);
  expect(refs["Cells.md"]![1]).toEqual(["LINKS_TO", "note:a2", "Run `a\nb` - SEE [[A2]]", 38]);
  for (const file of ["Indented.md", "Foot.md"]) expect(targets(file), file).toEqual(["note:a1", "note:a2"]);
  expect(refs["Foot.md"]![1]).toEqual(["LINKS_TO", "note:a2", "See \\\\[[A2]].", 39]);
  expect(refs["Label.md"]!.map(([kind]) => kind)).toEqual(["USES", "LINKS_TO"]);
  expect((ops as { wiki_metadata: unknown }).wiki_metadata).toMatchObject({
    "Windows.md": ["service:kept", "Service", ["Cart"], ["backend"]],
    "Unicode.md": ["note:k", "Note", ["Foo\u2029- Bar"], ["a\u2028- b"]],
    "ByteOrder.md": ["note:bom", "Note", ["\ufeff#x"], ["\ufefftag"]],
  });
  expect((ops as { wiki_errors: unknown }).wiki_errors).toEqual([
    "ambiguous wiki link [[a]] in c.md (matches one/a.md, two/a.md), use a path",
    "sub/a.md: conflicting note ID note:sub-a with sub-a.md. Set a unique id: in the front matter of one file.",
  ]);
  expect(refs["decisions/Unicode.md"]).toEqual([]);
  expect(targets("Unicode.md")).toEqual(["note:shared-id"]);
  expect(refs["Windows.md"]).toEqual([["LINKS_TO", "note:a1", "See [[A1]].", 98]]);
  expect(targets("WinExport.md")).toEqual(["note:a1"]);
  expect(targets("Oversize.md")).toEqual(["service:kept", "note:a2"]);
  expect(refs["CRLF.md"]).toEqual([["LINKS_TO", "note:real", "See [[Real]].", 22]]);
  expect(refs["Quoted.md"]).toEqual([["LINKS_TO", "note:real", "See [[Real]].", 109]]);
  expect(refs["Ana.md"]!.map(([type, target]) => [type, target])).toEqual([["OWNS", "note:a-meeting"]]);
  const warnings = (ops as { wiki_warnings: string[][] }).wiki_warnings;
  const warned = (code: string) => warnings.filter(([c]) => c === code).map(([, source]) => source);
  expect(warned("heading_ignored")).toEqual(["Ana.md", "Acme.md"]);
  expect(warned("wiki_link_ignored")).toEqual(["Ana.md", "Ana.md", "Oversize.md"]);
  const plural = (ops as { retrieval_plural_seeds: Record<string, { seeds: string[]; verdict: string }> })
    .retrieval_plural_seeds;
  expect(Object.values(plural).map((row) => [row.seeds.length > 0, row.verdict])).toEqual(
    Object.keys(plural).map(() => [true, "answerable"]),
  );
}

describe.skipIf(!specs.length)("cross-language conformance with the Python SDK", () => {
  for (const { name: store } of specs) {
    it.skipIf(!live.get(store))(
      `${store}: Python and TypeScript read, write, and agree on the same graph`,
      async () => {
        const nsPy = uniqueNs("conf_py");
        const nsTs = uniqueNs("conf_ts");

        const [pyOps, tsOps] = (await overlap(store, [
          () => pyAsync("write", store, nsPy),
          () => ts(store, nsTs, write),
        ])) as [unknown, Awaited<ReturnType<typeof write>>];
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
          const possessive = (ops as { possessive_text: { entities: { id: string }[] } }).possessive_text;
          expect(possessive.entities.map((entity) => entity.id)).toEqual(["thing:ada-wong", "thing:initrode-2023"]);
          const openers = (ops as { opener_text: { entities: { id: string }[] } }).opener_text;
          expect(openers.entities.map((entity) => entity.id)).toEqual([
            "thing:evan-hall",
            "thing:berlin",
            "thing:bob-stone",
            "thing:ann",
            "thing:june-carter",
          ]);
        }

        const [pyReadsPy, tsReadsPy, tsReadsTs, pyReadsTs] = await overlap(store, [
          () => pyAsync("dump", store, nsPy),
          () => ts(store, nsPy, (g) => dump(g, nsPy)),
          () => ts(store, nsTs, (g) => dump(g, nsTs)),
          () => pyAsync("dump", store, nsTs),
        ]);
        expect(pyReadsPy).toMatchObject({
          known_at_sources: {
            seeds: ["database:hydradb"],
            counts: { "database:hydradb": 1, "company:acme": 1 },
            listed: { [ids.relationId("company:acme", "USES", "database:hydradb")]: 1 },
          },
        });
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
        for (const ops of [pyOps, tsOps]) expectSharedResults(ops, store);
        rmSync(evidence, { recursive: true, force: true });
      },
      storeTimeout(store, 300_000),
    );
  }
});
