import { describe, expect, it, vi } from "vitest";

import { type Evidence, ids, NotFoundError, type Page, type SelfGraph, ValidationError } from "../src/index.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

const FACTS = {
  entities: [
    { type: "Person", name: "Ada" },
    { type: "Company", name: "Acme" },
  ],
  relations: [{ from_entity: "person:ada", type: "WORKS_AT", to_entity: "company:acme" }],
};
const REL = ids.relationId("person:ada", "WORKS_AT", "company:acme");

/**
 * Read every page of an evidence listing, two items at a time.
 *
 * @param list ((id: string, options: { cursor?: string | null; limit?: number }) => Promise<Page<Evidence>>): the listing.
 * @param id (string): the entity or relation id.
 * @return (Evidence[]): all the evidence.
 */
async function all(
  list: (id: string, options: { cursor?: string | null; limit?: number }) => Promise<Page<Evidence>>,
  id: string,
): Promise<Evidence[]> {
  const items: Evidence[] = [];
  let cursor: string | null = null;
  do {
    const page: Page<Evidence> = await list(id, { cursor, limit: 2 });
    items.push(...page.items);
    cursor = page.next_cursor;
  } while (cursor !== null);
  return items;
}

/**
 * Make the next write of evidence records fail, as a dropped connection does, and leave later writes alone.
 *
 * @param g (SelfGraph): the graph whose store fails.
 * @return (void): nothing.
 */
function failNextEvidenceWrite(g: SelfGraph): void {
  const original = g.store.upsertNodes.bind(g.store);
  const spy = vi.spyOn(g.store, "upsertNodes").mockImplementation(async (ns, label, rows, options) => {
    if (label !== "Evidence") return original(ns, label, rows, options);
    spy.mockRestore();
    throw new Error("connection lost");
  });
}

/**
 * The count a target's source count witness holds.
 *
 * @param g (SelfGraph): the graph.
 * @param target (string): the entity or relation id.
 * @return (Promise<number | null>): the witness count, or null without a witness.
 */
async function witnessCount(g: SelfGraph, target: string): Promise<number | null> {
  const rows = await g.store.matchNodes(g.namespace, "SourceCountWitness", { equals: { target_id: target } });
  return rows.length ? (rows[0]!.count as number) : null;
}

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "ev");
  const records = (g: SelfGraph) => g.store.matchNodes(g.namespace, "Evidence");

  it.each(["retired", "replaced"])("marks the evidence of a %s source", async (how) => {
    const g = open();
    await g.insert.facts(FACTS, { source_id: "wiki" });
    await g.insert.text("Ada works at Acme.", { source_id: "note", facts: FACTS });
    await g.relations.update(REL, { evidence: [{ source_id: "hand", quote: "Ada is at Acme" }] });
    if (how === "retired") await g.sources.retire("note");
    else await g.insert.text("Ada left.", { source_id: "note", facts: {}, replace_source: true });
    for (const page of [await g.relations.evidence(REL), await g.entities.evidence("person:ada")]) {
      const marks = Object.fromEntries(page.items.map((e) => [e.source_id, e.is_current]));
      expect({ hand: true, ...marks }).toEqual({ hand: true, wiki: true, note: false });
    }
  });

  it("records the evidence of a created relation, rejects bad offsets, and needs a known object", async () => {
    const g = open();
    await expect(g.entities.evidence("person:nobody")).rejects.toBeInstanceOf(NotFoundError);
    await expect(g.relations.evidence("relation:nothing")).rejects.toBeInstanceOf(NotFoundError);
    const cursorError = await g.entities.evidence("person:nobody", { cursor: "NTA=" }).catch((exc) => exc);
    expect(cursorError).toBeInstanceOf(NotFoundError);
    expect(cursorError.code).toBe("not_found");
    await expect(g.relations.evidence("relation:nothing", { cursor: "NTA=" })).rejects.toBeInstanceOf(NotFoundError);
    await g.entities.create("Ada", "Person");
    expect((await g.entities.evidence("person:ada")).items).toEqual([]);
    await g.entities.create("Acme", "Company");
    const rel = await g.relations.create("person:ada", "WORKS_AT", "company:acme", {
      evidence: [{ source_id: "m", quote: "a", start_offset: 1, end_offset: 2, confidence: 0.5 }],
    });
    expect(rel.source_count).toBe(1);
    expect(await all((id, o) => g.relations.evidence(id, o), rel.id)).toEqual([
      {
        source_id: "m",
        source_version: "m:manual",
        chunk_id: null,
        quote: "a",
        start_offset: 1,
        end_offset: 2,
        confidence: 0.5,
        alignment: null,
        is_current: true,
      },
    ]);
    for (const [bad, message] of [
      [{ start_offset: -1 }, "evidence start_offset cannot be negative, got -1"],
      [{ end_offset: -2 }, "evidence end_offset cannot be negative, got -2"],
      [{ start_offset: 5, end_offset: 2 }, "evidence start_offset 5 is greater than end_offset 2"],
      [{ confidence: 1.5 }, "evidence confidence must be between 0 and 1, got 1.5"],
      [{ confidence: -0.5 }, "evidence confidence must be between 0 and 1, got -0.5"],
    ] as const) {
      await expect(
        g.relations.create("person:ada", "KNOWS", "company:acme", { evidence: [{ source_id: "m", ...bad }] }),
      ).rejects.toThrow(message);
      await expect(g.relations.update(REL, { evidence: [{ source_id: "m", ...bad }] })).rejects.toThrow(message);
    }
  });

  it("records one evidence per source version, and other sources on their own manual version", async () => {
    const g = open();
    const rel = { ...FACTS.relations[0]!, evidence: [{ source_id: "doc", quote: "Ada works at Acme" }] };
    const res = await g.insert.facts({ ...FACTS, relations: [rel] }, { source_id: "doc" });
    const [ev, ...rest] = (await g.relations.evidence(REL)).items;
    expect(rest).toEqual([]);
    expect([ev!.source_id, ev!.source_version, ev!.quote]).toEqual(["doc", res.source_version, "Ada works at Acme"]);
    expect((await g.entities.evidence("person:ada")).items).toHaveLength(1);
    const other = { ...rel, evidence: [{ source_id: "elsewhere", quote: "q" }] };
    await g.insert.facts({ ...FACTS, relations: [other] }, { source_id: "doc2" });
    const sources = (await g.relations.evidence(REL)).items.map((e) => e.source_id).sort();
    expect(sources).toEqual(["doc", "doc2", "elsewhere"]);
    const twoSources = {
      entities: [
        { type: "Person", name: "A" },
        { type: "Person", name: "B" },
      ],
      relations: [
        {
          from_entity: "person:a",
          type: "KNOWS",
          to_entity: "person:b",
          evidence: [
            { source_id: "doc1", quote: "other" },
            { source_id: "src1", quote: "own" },
          ],
        },
      ],
    };
    const own = await g.insert.facts(twoSources, { source_id: "src1" });
    const rid = own.relations[0]!.id;
    const byQuote = new Map((await g.relations.evidence(rid)).items.map((e) => [e.quote, e]));
    expect(byQuote.get("other")!.source_version).toBe("doc1:manual");
    expect(byQuote.get("own")!.source_version).toBe(own.source_version);
    const plain = await g.insert.facts(twoSources);
    expect(plain.relations[0]!.source_count).toBe(2);
    const items = (await g.relations.evidence(rid)).items;
    expect(items.filter((e) => e.source_id === "doc1").map((e) => e.source_version)).toEqual(["doc1:manual"]);
  });

  it("counts each source once and pages through evidence", async () => {
    const g = open();
    let res = await g.insert.facts(FACTS, { source_id: "doc-0" });
    for (let i = 1; i < 5; i++) res = await g.insert.facts(FACTS, { source_id: `doc-${i}` });
    const again = await g.insert.facts(FACTS, { source_id: "doc-0" });
    expect(res.entities.map((e) => e.source_count)).toEqual([5, 5]);
    expect(again.entities.map((e) => e.source_count)).toEqual([5, 5]);
    expect(again.relations[0]!.source_count).toBe(5);
    expect((await g.entities.get("person:ada"))!.source_count).toBe(5);
    const evidence = await all((id, o) => g.entities.evidence(id, o), "person:ada");
    expect(evidence.map((e) => e.source_id).sort()).toEqual(["doc-0", "doc-1", "doc-2", "doc-3", "doc-4"]);
    expect(await all((id, o) => g.relations.evidence(id, o), REL)).toHaveLength(5);
    expect(await records(g)).toHaveLength(15);
  });

  it("counts a source once for an entity repeated in one insert", async () => {
    const g = open();
    const res = await g.insert.facts(
      {
        entities: [
          { type: "Person", name: "Ada" },
          { type: "Person", name: "Ada", aliases: ["A"] },
        ],
      },
      { source_id: "s" },
    );
    expect(res.entities.map((e) => e.source_count)).toEqual([1]);
    expect(res.entities[0]!.aliases).toEqual(["A"]);
    expect(await all((id, o) => g.entities.evidence(id, o), "person:ada")).toHaveLength(1);
  });

  it("adds relation evidence on update and never clears it", async () => {
    const g = open();
    await g.insert.facts(FACTS, { source_id: "s1" });
    const same = await g.relations.update(REL, { evidence: [{ source_id: "s2", quote: "works there" }] });
    expect([same.revision, same.source_count]).toEqual([1, 2]);
    const moved = await g.relations.update(REL, { set_properties: { role: "CTO" } });
    expect([moved.revision, moved.source_count]).toEqual([2, 2]);
    const again = await g.relations.update(REL, { evidence: [{ source_id: "s2", quote: "works there" }] });
    expect(again.source_count).toBe(2);
    const quotes = (await all((id, o) => g.relations.evidence(id, o), REL)).map((e) => [e.source_id, e.quote]).sort();
    expect(quotes).toEqual([
      ["s1", null],
      ["s2", "works there"],
    ]);
  });

  it("rejects non-list evidence and a non-object item with the Python text", async () => {
    const g = open();
    await g.insert.facts(FACTS);
    const cases: [unknown, string][] = [
      ["x", "evidence must be a list of Evidence objects, got string"],
      [[5], "evidence must be EvidenceInput objects (selfgraph.EvidenceInput(...)), got a number"],
    ];
    for (const [bad, message] of cases) {
      const created = g.relations.create("person:ada", "KNOWS", "company:acme", { evidence: bad as never });
      await expect(created).rejects.toThrow(new ValidationError(message));
      await expect(g.relations.update(REL, { evidence: bad as never })).rejects.toThrow(new ValidationError(message));
    }
  });

  it("reads evidence that does not grow with the mentions of a known entity or relation", async () => {
    const g = open();
    const mention = (name: string) => ({
      entities: [
        { type: "Person", name },
        { type: "Company", name: "Acme" },
      ],
      relations: [{ from_entity: `person:${name.toLowerCase()}`, type: "WORKS_AT", to_entity: "company:acme" }],
    });
    const evidenceRowsRead = async (write: () => Promise<unknown>): Promise<number> => {
      const original = g.store.matchNodes.bind(g.store);
      let rows = 0;
      const spy = vi.spyOn(g.store, "matchNodes").mockImplementation(async (ns, label, options) => {
        const found = await original(ns, label, options);
        if (label === "Evidence") rows += found.length;
        return found;
      });
      await write();
      spy.mockRestore();
      return rows;
    };
    const reads: [number, number][] = [];
    let written = 0;
    for (const mentions of [20, 40]) {
      for (; written < mentions; written++) {
        await g.insert.facts(mention(`P${written}`), { source_id: `s${written}` });
        await g.insert.facts(FACTS, { source_id: `s${written}` });
      }
      const probe = `probe${mentions}`;
      const hub = await evidenceRowsRead(() => g.insert.facts(mention(`Probe${mentions}`), { source_id: probe }));
      const same = await evidenceRowsRead(() => g.insert.facts(FACTS, { source_id: probe }));
      reads.push([hub, same]);
      expect((await g.entities.get("company:acme"))!.source_count).toBe(mentions + reads.length);
      expect((await g.relations.get(REL))!.source_count).toBe(mentions + reads.length);
      expect(await all((id, o) => g.relations.evidence(id, o), REL)).toHaveLength(mentions + reads.length);
    }
    expect(reads[0]).toEqual(reads[1]);
    expect(await g.store.matchNodes(g.namespace, "SourceCountWitness")).not.toEqual([]);
    await g.dropNamespace();
    expect(await g.store.matchNodes(g.namespace, "SourceCountWitness")).toEqual([]);
  });

  it("counts only the live sources of a widely stated relation retired then stated again", async () => {
    const schema = {
      entities: [{ name: "Person" }, { name: "Company" }],
      relations: [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 } }],
    };
    const g = open({ schema, contradiction: "supersede" });
    await g.insert.facts({
      entities: [
        { type: "Person", name: "Ann" },
        { type: "Company", name: "Acme" },
        { type: "Company", name: "Globex" },
      ],
    });
    const rid = ids.relationId("person:ann", "WORKS_AT", "company:acme");
    const works = (company: string, event_time: string) => ({
      relations: [{ from_entity: "person:ann", type: "WORKS_AT", to_entity: `company:${company}`, event_time }],
    });
    for (let i = 0; i < 17; i++) await g.insert.facts(works("acme", "2020-01-01"), { source_id: `s${i}` });
    await g.insert.facts(works("globex", "2021-01-01"), { source_id: "g" });
    expect(await g.relations.get(rid)).toBeNull();
    await g.sources.retire("s0");
    await g.insert.facts(works("acme", "2022-01-01"), { source_id: "back" });
    const current = (await g.relations.get(rid))!;
    expect([current.is_current, current.source_count]).toEqual([true, 17]);
    expect(await witnessCount(g, rid)).toBe(17);
  });

  it("stores no witness for a write that adds many evidence records and counts the next write exactly", async () => {
    const g = open();
    await g.entities.create("Ada", "Person");
    await g.entities.create("Acme", "Company");
    const evidence = Array.from({ length: 300 }, (_, i) => ({ source_id: `s${i % 20}`, quote: `line ${i}` }));
    const rel = await g.relations.create("person:ada", "WORKS_AT", "company:acme", { evidence });
    expect(rel.source_count).toBe(20);
    expect(await g.store.matchNodes(g.namespace, "SourceCountWitness")).toEqual([]);
    await g.insert.facts(FACTS, { source_id: "later" });
    expect((await g.relations.get(REL))!.source_count).toBe(21);
    expect(await witnessCount(g, REL)).toBe(21);
  });

  describe.skipIf(spec.transactional)("a write retried after its evidence write failed", () => {
    it.each([0, 1, 2, 17])("counts an insert once, with %i earlier sources", async (earlier) => {
      const g = open();
      for (let i = 0; i < earlier; i++) await g.insert.facts(FACTS, { source_id: `earlier-${i}` });
      failNextEvidenceWrite(g);
      await expect(g.insert.facts(FACTS, { source_id: "retried" })).rejects.toThrow("connection lost");
      const retried = await g.insert.facts(FACTS, { source_id: "retried" });
      const expected = earlier + 1;
      expect(retried.entities.map((e) => e.source_count)).toEqual([expected, expected]);
      expect(retried.relations.map((r) => r.source_count)).toEqual([expected]);
      expect((await g.entities.get("person:ada"))!.source_count).toBe(expected);
      expect((await g.relations.get(REL))!.source_count).toBe(expected);
      expect(await all((id, o) => g.entities.evidence(id, o), "person:ada")).toHaveLength(expected);
      expect(await all((id, o) => g.relations.evidence(id, o), REL)).toHaveLength(expected);
    });

    it.each([0, 2, 17])("counts a relation-only insert once, with %i earlier sources", async (earlier) => {
      const g = open();
      const relationOnly = { relations: FACTS.relations };
      await g.insert.facts(FACTS, { source_id: "base" });
      for (let i = 0; i < earlier; i++) await g.insert.facts(relationOnly, { source_id: `earlier-${i}` });
      failNextEvidenceWrite(g);
      await expect(g.insert.facts(relationOnly, { source_id: "retried" })).rejects.toThrow("connection lost");
      const retried = await g.insert.facts(relationOnly, { source_id: "retried" });
      const expected = earlier + 2;
      expect(retried.relations.map((r) => r.source_count)).toEqual([expected]);
      expect((await g.relations.get(REL))!.source_count).toBe(expected);
      expect(await all((id, o) => g.relations.evidence(id, o), REL)).toHaveLength(expected);
      expect((await g.entities.get("person:ada"))!.source_count).toBe(1);
    });

    it("counts a relation update once", async () => {
      const g = open();
      await g.insert.facts(FACTS, { source_id: "s1" });
      const evidence = [{ source_id: "s2", quote: "works there" }];
      failNextEvidenceWrite(g);
      await expect(g.relations.update(REL, { evidence })).rejects.toThrow("connection lost");
      expect((await g.relations.update(REL, { evidence })).source_count).toBe(2);
      expect((await g.relations.get(REL))!.source_count).toBe(2);
      expect(await all((id, o) => g.relations.evidence(id, o), REL)).toHaveLength(2);
    });
  });

  it("counts only live sources on the next insert after unmerging a widely stated entity", async () => {
    const g = open();
    const company = (name: string) => ({ entities: [{ type: "Company", name }] });
    for (let i = 0; i < 17; i++) await g.insert.facts(company("Globex"), { source_id: `g${i}` });
    await g.insert.facts(company("Acme"), { source_id: "a" });
    await g.entities.merge("company:acme", "company:globex");
    await g.sources.retire("g3");
    await g.entities.unmerge((await g.entities.merges("company:acme")).items[0]!.id);
    await g.insert.facts(company("Globex"), { source_id: "g100" });
    expect((await g.entities.get("company:globex"))!.source_count).toBe(17);
  });

  it("counts only live sources on the next insert naming a widely stated survivor after an unmerge", async () => {
    const g = open();
    const company = (name: string) => ({ entities: [{ type: "Company", name }] });
    for (let i = 0; i < 17; i++) await g.insert.facts(company("Acme"), { source_id: `a${i}` });
    await g.insert.facts(company("Globex"), { source_id: "g" });
    await g.entities.merge("company:acme", "company:globex");
    await g.sources.retire("a3");
    await g.insert.facts(company("Acme"), { source_id: "a100" });
    await g.entities.unmerge((await g.entities.merges("company:acme")).items[0]!.id);
    await g.insert.facts(company("Acme"), { source_id: "a101" });
    expect((await g.entities.get("company:acme"))!.source_count).toBe(18);
  });

  it.runIf(spec.name === "hydradb")(
    "still writes an entity mentioned by 300 sources on HydraDB",
    async () => {
      const g = open();
      let res = await g.insert.facts({ entities: [{ type: "Person", name: "Ada" }] }, { source_id: "src-0" });
      for (let i = 1; i < 300; i++) {
        res = await g.insert.facts({ entities: [{ type: "Person", name: "Ada" }] }, { source_id: `src-${i}` });
      }
      expect(res.entities[0]!.source_count).toBe(300);
      expect((await g.entities.get("person:ada"))!.source_count).toBe(300);
      const page = await g.entities.evidence("person:ada", { limit: 1000 });
      expect(page.items).toHaveLength(300);
      expect(page.next_cursor).toBeNull();
    },
    300_000,
  );
}

await forEachStore("evidence records", suite);
