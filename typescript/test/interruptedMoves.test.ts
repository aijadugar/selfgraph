import { expect, it } from "vitest";

import { ConflictError, type LLMClient, preferenceId, type SelfGraph } from "../src/index.js";
import { L_WRITE_GENERATION } from "../src/labels.js";
import { forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

const [ACME, WIDGETS, ADA, GLOBEX] = ["company:acme", "company:acme-widgets", "person:ada", "company:globex"];
const WRITES = [
  "createEdge",
  "createEdges",
  "deleteEdges",
  "deleteEdgesTouchingByType",
  "deleteNode",
  "deleteNodes",
  "deleteNodesBy",
  "updateCurrentEdge",
  "upsertNode",
  "upsertNodes",
  "removeNodeLabel",
];
const OPS: Record<string, (g: SelfGraph) => Promise<unknown>> = {
  merge: (g) => g.entities.merge(ACME, WIDGETS),
  retype: (g) => g.entities.retype(WIDGETS, "Vendor"),
  rename_type: (g) => g.maintenance.renameType("PARTNER_OF", "ALLIED_WITH", { kind: "relation", dry_run: false }),
  bridge: (g) => g.insert.text("Zeta is Acme, or Acme Widgets.", { source_id: "s4", resolver: "fuzzy" }),
};
const ZETA = {
  entities: [{ type: "Company", name: "Zeta", aliases: ["Acme", "Acme Widgets"] }],
  relations: [],
  preferences: [],
  decisions: [],
};
const LLM: LLMClient = { generate: async ({ output }) => output.parse(ZETA) };

const OTHER_MOVES: Record<string, Record<string, (g: SelfGraph) => Promise<unknown>>> = {
  merge: {
    reverse: (g) => g.entities.merge(WIDGETS, ACME),
    "absorbed elsewhere": (g) => g.entities.merge(GLOBEX, WIDGETS),
    "survivor elsewhere": (g) => g.entities.merge(GLOBEX, ACME),
    "retype absorbed": (g) => g.entities.retype(WIDGETS, "Supplier"),
    "retype survivor": (g) => g.entities.retype(ACME, "Supplier"),
    "rename type": (g) => g.maintenance.renameType("Company", "Supplier", { kind: "entity", dry_run: false }),
  },
  retype: {
    "merge old": (g) => g.entities.merge(GLOBEX, WIDGETS),
    "merge into old": (g) => g.entities.merge(WIDGETS, GLOBEX),
    "retype old": (g) => g.entities.retype(WIDGETS, "Supplier"),
    "retype new": (g) => g.entities.retype("vendor:acme-widgets", "Supplier"),
  },
};

const sorted = <T>(items: T[]): T[] => items.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));

/**
 * Read what a move changes, without timestamps: relations and whether each reads back by id, entities, merges, preferences, decisions with their step ends, and the statements behind each evidence record.
 *
 * @param g (SelfGraph): the graph.
 * @return (Promise<unknown>): the snapshot.
 */
async function state(g: SelfGraph): Promise<unknown> {
  const relations: unknown[] = [];
  for (const r of (await g.relations.list({ include_invalidated: true, limit: 1000 })).items) {
    const found = await g.relations.get(r.id);
    const evidence = sorted((await g.relations.evidence(r.id)).items.map((e) => [e.source_id, e.quote]));
    relations.push([r.id, r.from_entity, r.type, r.to_entity, r.revision, r.is_current, r.properties, evidence]);
    relations.push([r.id, found && [found.from_entity, found.to_entity, found.revision, found.source_count]]);
  }
  const entities = (await g.entities.list({ limit: 1000 })).items.map((e) => [
    e.id,
    e.type,
    [...e.aliases].sort(),
    e.source_count,
  ]);
  const merges: unknown[] = [];
  for (const [id] of sorted(entities)) {
    for (const m of (await g.entities.merges(id as string)).items) {
      merges.push([m.id, m.rewrites.map((rw) => [rw.kind, rw.id, rw.existed, rw.dropped])]);
    }
  }
  const prefs = (await g.preferences.list({ limit: 1000 })).items.map((p) => [p.id, p.subject_entity, p.value_entity]);
  const decisions = (await g.decisions.list({ limit: 1000 })).items.map((d) => [
    d.id,
    d.actor_entity,
    d.outcome_entity,
    d.steps.map((s) => [s.relation_id, s.from_entity, s.to_entity]),
  ]);
  const evidence = await g.store.matchNodes(g.namespace, "Evidence", { limit: 1000 });
  const via = evidence.map((e) => [e.target_id, e.source_id, e.via ?? null]);
  return [sorted(relations), sorted(entities), merges, sorted(prefs), sorted(decisions), sorted(via)];
}

/**
 * Make the store fail its k-th write, counting every write.
 *
 * @param g (SelfGraph): the graph.
 * @param k (number): the write to fail, or 0 for none.
 * @return ({ count: number; restore: () => void }): the write count so far, and a way to put the store back.
 */
function cutAt(g: SelfGraph, k: number): { count: number; restore: () => void } {
  const store = g.store as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const seen = { count: 0, restore: () => {} };
  const real = WRITES.map((name) => [name, store[name]!] as const);
  for (const [name, write] of real) {
    store[name] = async (...args: unknown[]) => {
      if (args[1] === L_WRITE_GENERATION) return write.apply(g.store, args);
      seen.count += 1;
      if (seen.count === k) throw new Error("connection lost");
      return write.apply(g.store, args);
    };
  }
  seen.restore = () => {
    for (const [name, write] of real) store[name] = write;
  };
  return seen;
}

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "moves");
  const graph = async (): Promise<SelfGraph> => {
    const g = open({ llm: LLM });
    const entities = [
      { type: "Company", name: "Acme" },
      { type: "Company", name: "Acme Widgets" },
      { type: "Person", name: "Ada" },
      { type: "Company", name: "Globex" },
    ];
    const works = {
      from_entity: ADA,
      type: "WORKS_AT",
      to_entity: WIDGETS,
      evidence: [{ source_id: "s1", quote: "q" }],
    };
    const [wid] = (await g.insert.facts({ entities, relations: [works] }, { source_id: "s1" })).relations;
    const supply = { id: "relation:supply", from_entity: GLOBEX, type: "PARTNER_OF", to_entity: WIDGETS };
    const partner = { from_entity: WIDGETS, type: "PARTNER_OF", to_entity: GLOBEX, properties: { since: 2020 } };
    const facts = {
      relations: [supply, partner, { from_entity: WIDGETS, type: "OWNS", to_entity: ACME }],
      preferences: [{ subject_entity: ADA, key: "vendor", value_entity: WIDGETS }],
      decisions: [{ title: "pick", actor_entity: ADA, outcome_entity: WIDGETS, steps: [wid!.id, supply.id] }],
    };
    await g.insert.facts(facts, { source_id: "s2" });
    await g.insert.facts({ relations: [{ ...partner, properties: { since: 2021 } }] }, { source_id: "s3" });
    await g.insert.facts({ relations: [supply] }, { source_id: "s0" });
    await g.sources.retire("s0");
    return g;
  };

  it.skipIf(!["kuzu", "falkordb", "ladybug"].includes(spec.name)).each([false, true])(
    "does not count a relation a cut-off merge already moved when the merge runs again: %s",
    async (ended) => {
      const schema = { relations: [{ type: "KNOWS", to: { types: ["Person"], max_count: 2 } }] };
      const merged = async (k: number): Promise<[number, string[]]> => {
        const g = open({ schema, contradiction: "supersede" });
        for (const name of ["Ann", "Annie", "Bob", "Carl"]) await g.entities.create(name, "Person");
        if (ended) await g.relations.create("person:ann", "KNOWS", "person:carl", { event_time: "2017-01-01" });
        await g.relations.create("person:bob", "KNOWS", "person:carl", { event_time: "2020-01-01" });
        await g.relations.create("person:annie", "KNOWS", "person:carl", { event_time: "2022-01-01" });
        const writes = cutAt(g, k);
        const merge = () => g.entities.merge("person:ann", "person:annie");
        if (k) await expect(merge()).rejects.toThrow("connection lost");
        else await merge();
        writes.restore();
        if (k) await merge();
        return [writes.count, (await g.relations.list()).items.map((r) => r.from_entity).sort()];
      };
      const [count, kept] = await merged(0);
      expect(kept).toEqual(["person:ann", "person:bob"]);
      for (let k = 1; k <= count; k++) expect([k, (await merged(k))[1]]).toEqual([k, kept]);
    },
    120_000,
  );

  it.each(Object.keys(OPS).sort())(
    "finishes a %s cut off at any write when it runs again",
    async (op) => {
      const g = await graph();
      const writes = cutAt(g, 0);
      await OPS[op]!(g);
      writes.restore();
      const want = await state(g);
      for (let k = 1; k <= writes.count; k++) {
        const cut = await graph();
        const counted = cutAt(cut, k);
        if (spec.name !== "hydradb") {
          await expect(OPS[op]!(cut)).rejects.toThrow("connection lost");
          counted.restore();
        } else {
          const outcome = await OPS[op]!(cut).then(
            () => null,
            (exc: unknown) => exc,
          );
          counted.restore();
          if (outcome === null && counted.count < k) {
            expect([k, await state(cut)]).toEqual([k, want]);
            continue;
          }
          expect(outcome).toBeInstanceOf(Error);
          expect((outcome as Error).message).toContain("connection lost");
        }
        await OPS[op]!(cut);
        expect([k, await state(cut)]).toEqual([k, want]);
      }
    },
    600_000,
  );

  it.each([
    [GLOBEX, false],
    [ACME, false],
    [GLOBEX, true],
    [ACME, true],
  ])(
    "keeps a retired relation through a merge and an unmerge cut at any write (%s, stated again since: %s)",
    async (to, again) => {
      const build = async (): Promise<SelfGraph> => {
        const g = open();
        const entities = ["Acme", "Acme Widgets", "Globex"].map((name) => ({ type: "Company", name }));
        await g.insert.facts({ entities: [...entities, { type: "Person", name: "Ada" }] });
        const knows = { from_entity: ADA, type: "KNOWS", to_entity: WIDGETS };
        await g.insert.facts({ relations: [knows] }, { source_id: "s1" });
        await g.sources.retire("s1");
        await g.insert.facts({ relations: [{ ...knows, to_entity: to }] }, { source_id: "s2" });
        return g;
      };
      const merge = async (g: SelfGraph) => (await g.entities.merge(ACME, WIDGETS)).merges[0]!.id;
      const restate = async (g: SelfGraph): Promise<void> => {
        if (!again) return;
        const old = (await g.relations.list({ from_entity: ADA, include_invalidated: true })).items.find(
          (r) => !r.is_current,
        )!;
        const fact = { id: old.id, from_entity: ADA, type: "KNOWS", to_entity: old.to_entity };
        await g.insert.facts({ relations: [fact] }, { source_id: "s3" });
      };
      const relations = async (g: SelfGraph) => ((await state(g)) as unknown[])[0];
      const g = await build();
      const before = await relations(g);
      const merging = cutAt(g, 0);
      const id = await merge(g);
      merging.restore();
      const merged = await state(g);
      await restate(g);
      const undoing = cutAt(g, 0);
      await g.entities.unmerge(id);
      undoing.restore();
      const whole = await relations(g);
      if (again) expect(whole).not.toEqual(before);
      else expect(whole).toEqual(before);
      for (let k = 1; k <= merging.count; k++) {
        const cut = await build();
        const counted = cutAt(cut, k);
        await expect(merge(cut)).rejects.toThrow("connection lost");
        counted.restore();
        if ((await cut.entities.get(WIDGETS)) !== null) await merge(cut);
        expect([k, await state(cut)]).toEqual([k, merged]);
      }
      for (let k = 1; k <= undoing.count; k++) {
        const cut = await build();
        const mid = await merge(cut);
        await restate(cut);
        const counted = cutAt(cut, k);
        await expect(cut.entities.unmerge(mid)).rejects.toThrow("connection lost");
        counted.restore();
        await cut.entities.unmerge(mid).catch((e: unknown) => expect(e).toMatchObject({ code: "merge_reverted" }));
        expect([k, await relations(cut)]).toEqual([k, whole]);
      }
    },
    600_000,
  );

  it.skipIf(!["kuzu", "falkordb", "ladybug"].includes(spec.name))(
    "keeps the unfinished move of a placeholder that is filled in",
    async () => {
      for (const op of ["merge", "retype"]) {
        for (const fill of [
          (g: SelfGraph) => g.insert.facts({ entities: [{ type: "Company", name: "Acme Widgets" }] }),
          (g: SelfGraph) => g.entities.create("Acme Widgets", "Company"),
        ]) {
          const g = open();
          for (const name of ["Acme", "Globex"]) await g.entities.create(name, "Company");
          await g.relations.create(GLOBEX, "PARTNER_OF", WIDGETS, { placeholders: true });
          const counted = cutAt(g, 6);
          await expect(OPS[op]!(g)).rejects.toThrow("connection lost");
          counted.restore();
          await fill(g);
          await expect(g.entities.merge(GLOBEX, WIDGETS)).rejects.toMatchObject({ code: "unfinished_move" });
          await OPS[op]!(g);
          expect(await g.entities.get(WIDGETS)).toBeNull();
        }
      }
    },
    120_000,
  );

  it.each([undefined, "preference:vendor"])(
    "keeps a retired preference through a merge and an unmerge cut at any write (%s)",
    async (id) => {
      const retired = async (): Promise<SelfGraph> => {
        const g = open();
        const companies = ["Acme", "Acme Widgets"].map((name) => ({ type: "Company", name }));
        await g.insert.facts({ entities: [...companies, { type: "Person", name: "Ada" }] });
        const pref = { subject_entity: ADA, key: "vendor", value_entity: WIDGETS, about_entity: WIDGETS };
        await g.insert.facts({ preferences: [id ? { ...pref, id } : pref] }, { source_id: "s1" });
        await g.sources.retire("s1");
        return g;
      };
      const merge = async (g: SelfGraph) => (await g.entities.merge(ACME, WIDGETS)).merges[0]!.id;
      const history = async (g: SelfGraph, value: string) =>
        (await g.preferences.versions(id ?? preferenceId(ADA, "preference", "vendor", value))).map((p) => [
          p.value_entity,
          p.about_entity,
          p.is_current,
        ]);
      const g = await retired();
      const merging = cutAt(g, 0);
      const mid = await merge(g);
      merging.restore();
      expect(await history(g, ACME)).toEqual([[ACME, ACME, false]]);
      const undoing = cutAt(g, 0);
      await g.entities.unmerge(mid);
      undoing.restore();
      expect(await history(g, WIDGETS)).toEqual([[WIDGETS, WIDGETS, false]]);
      for (let k = 1; k <= merging.count; k++) {
        const cut = await retired();
        const counted = cutAt(cut, k);
        await expect(merge(cut)).rejects.toThrow("connection lost");
        counted.restore();
        if ((await cut.entities.get(WIDGETS)) !== null) await merge(cut);
        expect([k, await history(cut, ACME)]).toEqual([k, [[ACME, ACME, false]]]);
      }
      for (let k = 1; k <= undoing.count; k++) {
        const cut = await retired();
        const made = await merge(cut);
        const counted = cutAt(cut, k);
        await expect(cut.entities.unmerge(made)).rejects.toThrow("connection lost");
        counted.restore();
        await cut.entities.unmerge(made).catch((e: unknown) => expect(e).toMatchObject({ code: "merge_reverted" }));
        expect([k, await history(cut, WIDGETS)]).toEqual([k, [[WIDGETS, WIDGETS, false]]]);
      }
    },
    600_000,
  );

  it.each([{ id: "decision:pick" }, {}])(
    "keeps the decision steps when an unmerge cut off at any write runs again (%o)",
    async (explicit) => {
      const picked = async (): Promise<[SelfGraph, string]> => {
        const g = open();
        for (const name of ["Acme", "Acme Widgets", "Globex"]) await g.entities.create(name, "Company");
        const rel = await g.relations.create(WIDGETS, "PARTNER_OF", GLOBEX);
        await g.decisions.create("Pick", { steps: [rel.id], actor_entity: WIDGETS, ...explicit });
        return [g, (await g.entities.merge(ACME, WIDGETS)).merges[0]!.id];
      };
      const picks = async (g: SelfGraph) => {
        const steps = await g.store.matchNodes(g.namespace, "DecisionStep");
        const decisions = (await g.decisions.list()).items.map((d) => [d.id, d.steps.map((s) => s.relation_id)]);
        return [sorted(decisions), steps.map((n) => n.id as string).sort()];
      };
      const [g, mid] = await picked();
      const undoing = cutAt(g, 0);
      await g.entities.unmerge(mid);
      undoing.restore();
      const whole = await picks(g);
      expect((whole[0] as unknown[][])[0]![1]).toHaveLength(1);
      for (let k = 1; k <= undoing.count; k++) {
        const [cut, made] = await picked();
        const counted = cutAt(cut, k);
        await expect(cut.entities.unmerge(made)).rejects.toThrow("connection lost");
        counted.restore();
        await cut.entities.unmerge(made).catch((e: unknown) => expect(e).toMatchObject({ code: "merge_reverted" }));
        expect([k, await picks(cut)]).toEqual([k, whole]);
      }
    },
    600_000,
  );

  it.skipIf(spec.transactional || spec.name === "hydradb").each(Object.keys(OTHER_MOVES))(
    "refuses a different move until a cut off %s finishes, which an insert does not disturb",
    async (op) => {
      const whole = await graph();
      await OPS[op]!(whole);
      const want = await state(whole);
      const g = await graph();
      const counted = cutAt(g, 7);
      await expect(OPS[op]!(g)).rejects.toThrow("connection lost");
      counted.restore();
      await g.insert.facts({ entities: [{ type: "Company", name: "Acme Widgets", properties: { hq: "Oslo" } }] });
      if (op === "retype") await g.entities.retype("vendor:acme-widgets", "Vendor");
      const target = op === "merge" ? ACME : "vendor:acme-widgets";
      const message = `entity '${WIDGETS}' has an unfinished ${op} into '${target}'; run that ${op} again to finish it first`;
      for (const [name, other] of Object.entries(OTHER_MOVES[op]!)) {
        const err = await other(g).then(
          () => null,
          (exc: unknown) => exc,
        );
        expect(err, name).toMatchObject({ code: "unfinished_move", message });
      }
      await OPS[op]!(g);
      const facts = (await state(g)) as unknown[][];
      const evidence = facts.pop() as Array<[string, string, unknown]>;
      expect(evidence.filter(([, sourceId]) => !sourceId).map(([id]) => id)).toEqual([target]);
      expect([...facts, evidence.filter(([, sourceId]) => sourceId)]).toEqual(want);
    },
    600_000,
  );

  it.skipIf(spec.transactional || spec.name === "hydradb")(
    "refuses a different merge until a cut off one is unmerged",
    async () => {
      const g = await graph();
      const counted = cutAt(g, 7);
      await expect(OPS.merge!(g)).rejects.toThrow("connection lost");
      counted.restore();
      const [cut] = (await g.entities.merges(ACME)).items;
      await expect(g.entities.merge(WIDGETS, ACME)).rejects.toMatchObject({ code: "unfinished_move" });
      await g.entities.unmerge(cut!.id);
      await g.entities.merge(WIDGETS, ACME);
      expect((await g.relations.get("relation:supply"))!.to_entity).toBe(WIDGETS);
    },
  );

  it.skipIf(spec.transactional)("blocks nothing after a move cut off before it moved anything", async () => {
    for (const op of ["merge", "retype"]) {
      const g = await graph();
      if (op === "merge") {
        await OPS[op]!(g);
        await g.entities.create("Acme Widgets", "Company");
      }
      const real = g.store.upsertNodes.bind(g.store);
      let marked = false;
      g.store.upsertNodes = async (ns, label, rows, options) => {
        if (marked) throw new Error("connection lost");
        marked = rows.some(([, props]) => props.move_id);
        return real(ns, label, rows, options);
      };
      await expect(OPS[op]!(g)).rejects.toThrow("connection lost");
      g.store.upsertNodes = real;
      if (op === "retype") {
        await g.entities.create("Acme Widgets", "Vendor", { properties: { by: "hand" } });
        await expect(OPS[op]!(g)).rejects.toThrow(ConflictError);
        expect((await g.entities.get("vendor:acme-widgets"))!.properties).toEqual({ by: "hand" });
      }
      await g.entities.merge(GLOBEX, WIDGETS);
      expect(await g.entities.get(WIDGETS)).toBeNull();
    }
  });

  it("finishes a cut off retype while an identical entity it did not write conflicts", async () => {
    const people = async (): Promise<SelfGraph> => {
      const g = open();
      const names: [string, string][] = [
        ["Person", "Ann"],
        ["Employee", "Ann"],
        ["Person", "Bo"],
      ];
      await g.insert.facts({ entities: names.map(([type, name]) => ({ type, name })) });
      return g;
    };
    const probe = await people();
    const writes = cutAt(probe, 0);
    await probe.entities.retype("person:bo", "Employee");
    writes.restore();
    if (writes.count < 3) return;
    const g = await people();
    const counted = cutAt(g, 3);
    if (spec.name !== "hydradb") {
      await expect(g.entities.retype("person:bo", "Employee")).rejects.toThrow("connection lost");
      counted.restore();
    } else {
      const outcome = await g.entities.retype("person:bo", "Employee").then(
        () => null,
        (exc: unknown) => exc,
      );
      counted.restore();
      if (outcome === null && counted.count < 3) return;
      expect((outcome as Error).message).toContain("connection lost");
    }
    expect((await g.entities.retype("person:bo", "Employee")).old_id).toBe("person:bo");
    await expect(g.entities.retype("person:ann", "Employee")).rejects.toThrow(ConflictError);
    expect(await g.entities.get("person:ann")).not.toBeNull();
  });
}

await forEachStore("interrupted moves", suite);
