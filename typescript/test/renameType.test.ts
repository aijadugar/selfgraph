import { expect, it, vi } from "vitest";

import { main } from "../src/cli.js";
import { decisionId, embeddingId, preferenceId, relationId } from "../src/ids.js";
import { ConflictError, NotFoundError, SelfGraph } from "../src/index.js";
import { epochMicros, now } from "../src/internal/time.js";
import { ANN_AT_ACME, forEachStore, freshGraphs, SINGLE_EMPLOYER, tempKuzu, worksAt } from "./helpers.js";

async function staffed(g: SelfGraph): Promise<string> {
  await g.insert.facts({ entities: ANN_AT_ACME.entities });
  await g.entities.create("Initech", "Startup");
  const first = await g.relations.create("person:ann", "WORKS_AT", "company:acme", { evidence: [{ source_id: "s1" }] });
  await g.relations.update(first.id, { set_properties: { role: "dev" } });
  await g.relations.create("person:ann", "WORKS_AT", "startup:initech");
  await g.relations.create("company:globex", "OWNS", "company:acme", { id: "relation:own" });
  await g.preferences.create("person:ann", "employer", "company:globex", { about_entity: "company:acme" });
  await g.decisions.create("Join", {
    steps: [first.id],
    actor_entity: "company:acme",
    alternative_entities: ["company:globex"],
  });
  await g.insert.facts({ relations: [worksAt("person:bob", "company:hooli")] }, { placeholders: true });
  await g.entities.create("Acme Corp", "Company", { id: "company:acme-corp" });
  await g.entities.merge("company:acme", "company:acme-corp");
  return first.id;
}

/**
 * Read everything a retype could touch, so a full undo compares equal.
 *
 * @param g (SelfGraph): the graph.
 * @return (Promise<unknown>): entities, merge records, relation versions with evidence, preferences, and decisions.
 */
async function state(g: SelfGraph): Promise<unknown> {
  const entities = (await g.entities.list({ limit: 1000 })).items;
  const relations = (await g.relations.list({ include_invalidated: true, limit: 1000 })).items;
  return {
    entities,
    merges: await Promise.all(entities.map(async (e) => (await g.entities.merges(e.id)).items)),
    relations: await Promise.all(
      relations.map(async (r) => [await g.relations.versions(r.id), (await g.relations.evidence(r.id)).items]),
    ),
    preferences: (await g.preferences.list("person:ann")).items,
    decisions: (await g.decisions.list()).items,
  };
}

await forEachStore("maintenance.renameType", (spec) => {
  const open = freshGraphs(spec, "rename");

  async function checkDecisionHistory(how: "retype" | "renameType") {
    const g = open();
    await g.entities.create("Ann", "Person");
    const hire = await g.decisions.create("Hire", {
      actor_entity: "person:ann",
      status: "active",
      event_time: "2020-01-01",
    });
    const reversed = await g.decisions.update(hire.id, { status: "reversed" });
    const completed = await g.decisions.update(hire.id, { status: "completed" });

    if (how === "retype") await g.entities.retype("person:ann", "Employee");
    else await g.maintenance.renameType("Person", "Employee", { dry_run: false });

    const moved = (await g.decisions.get(decisionId("employee:ann", "Hire")))!;
    expect(moved.status).toBe("completed");
    expect(moved.status_history).toEqual(completed.status_history);
    expect((await g.decisions.get(moved.id, { known_at: hire.created_at }))!.status).toBe("active");
    expect((await g.decisions.get(moved.id, { known_at: reversed.updated_at }))!.status).toBe("reversed");
  }

  it("renames a relation type with its versions, evidence, steps, and retirements", async () => {
    const g = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
    await g.insert.facts({ entities: ANN_AT_ACME.entities });
    const first = await g.relations.create("person:ann", "WORKS_AT", "company:acme", {
      evidence: [{ source_id: "s1" }],
    });
    await g.relations.update(first.id, { set_properties: { role: "dev" } });
    await g.relations.create("person:ann", "WORKS_AT", "company:globex");
    await g.decisions.create("Join", { steps: [first.id] });
    const plan = await g.maintenance.renameType("works at", "employed_by", { kind: "relation" });
    expect(plan).toMatchObject({ old: "WORKS_AT", new: "EMPLOYED_BY", entities: 0, relations: 2, decisions: 1 });
    expect(plan.warnings.map((w) => w.code)).toEqual(["unknown_relation_type"]);
    await g.maintenance.renameType("WORKS_AT", "EMPLOYED_BY", { kind: "relation", dry_run: false });
    expect(await g.relations.get(first.id)).toBeNull();
    const moved = relationId("person:ann", "EMPLOYED_BY", "company:acme");
    const versions = await g.relations.versions(moved, { newest_first: false });
    expect(versions.map((v) => [v.type, v.revision, v.properties])).toEqual([
      ["EMPLOYED_BY", 1, {}],
      ["EMPLOYED_BY", 2, { role: "dev" }],
    ]);
    expect(versions[1]!.invalidated_by).toBe(relationId("person:ann", "EMPLOYED_BY", "company:globex"));
    expect((await g.relations.evidence(moved)).items.map((e) => e.source_id)).toEqual(["s1"]);
    expect((await g.decisions.list()).items[0]!.steps.map((s) => s.relation_id)).toEqual([moved]);
    await g.relations.create("person:ann", "LIKES", "company:acme");
    await g.relations.create("person:ann", "ENJOYS", "company:acme");
    const taken = relationId("person:ann", "ENJOYS", "company:acme");
    expect((await g.maintenance.renameType("likes", "enjoys", { kind: "relation" })).conflicts).toEqual([taken]);
    const apply = g.maintenance.renameType("LIKES", "ENJOYS", { kind: "relation", dry_run: false });
    await expect(apply).rejects.toThrow(ConflictError);
    await expect(g.maintenance.renameType("LIKES", "prefers", { kind: "relation" })).rejects.toThrow(/reserved/);
    await expect(g.maintenance.renameType("LIKES", "X", { kind: "edge" as never })).rejects.toThrow(/kind must be/);
  });

  it("preserves the decision update window when a relation type is renamed", async () => {
    const g = open();
    await g.entities.create("Ann", "Person");
    await g.entities.create("Acme", "Company");
    const first = await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    const other = await g.relations.create("person:ann", "KNOWS", "company:acme");
    const decision = await g.decisions.create("Join", {
      actor_entity: "person:ann",
      outcome_entity: "company:acme",
      status: "active",
      steps: [first.id, other.id, first.id],
    });
    const untouched = await g.decisions.create("Consider", { steps: [first.id] });
    const unaffected = await g.decisions.create("Know", { steps: [other.id] });
    const completed = await g.decisions.update(decision.id, { status: "completed" });
    const cutoff = now();
    expect((await g.diff(decision.created_at, cutoff)).decisions_updated.map((t) => t.id)).toEqual([decision.id]);

    const plan = await g.maintenance.renameType("WORKS_AT", "EMPLOYED_BY", { kind: "relation" });
    expect(plan.decisions).toBe(2);
    expect(epochMicros((await g.decisions.get(decision.id))!.updated_at)).toBe(epochMicros(completed.updated_at));
    await g.maintenance.renameType("WORKS_AT", "EMPLOYED_BY", { kind: "relation", dry_run: false });

    const moved = relationId("person:ann", "EMPLOYED_BY", "company:acme");
    const after = (await g.decisions.get(decision.id))!;
    expect(epochMicros(after.created_at)).toBe(epochMicros(decision.created_at));
    expect(epochMicros(after.updated_at)).toBe(epochMicros(completed.updated_at));
    expect(after.status).toBe(completed.status);
    expect(after.status_history).toEqual(completed.status_history);
    expect([after.actor_entity, after.outcome_entity]).toEqual([decision.actor_entity, decision.outcome_entity]);
    expect(after.steps.map((s) => [s.order, s.relation_id, s.from_entity, s.to_entity])).toEqual(
      [moved, other.id, moved].map((rid, i) => [i, rid, "person:ann", "company:acme"]),
    );
    const untouchedAfter = (await g.decisions.get(untouched.id))!;
    expect(epochMicros(untouchedAfter.updated_at)).toBe(epochMicros(untouched.created_at));
    expect(untouchedAfter.steps.map((s) => s.relation_id)).toEqual([moved]);
    expect(epochMicros((await g.decisions.get(unaffected.id))!.updated_at)).toBe(epochMicros(unaffected.updated_at));
    const earlier = await g.diff(decision.created_at, cutoff);
    expect(earlier.decisions_updated.map((t) => [t.id, epochMicros(t.updated_at)])).toEqual([
      [decision.id, epochMicros(completed.updated_at)],
    ]);
    expect((await g.diff(cutoff)).decisions_updated).toEqual([]);

    const edited = await g.decisions.update(decision.id, { summary: "Accepted" });
    expect(epochMicros(edited.updated_at)).toBeGreaterThan(epochMicros(cutoff));
    expect((await g.diff(cutoff)).decisions_updated.map((t) => t.id)).toEqual([decision.id]);
  });

  it.each(["works at", "employed by"])("preserves relation history when renamed to %s", async (type) => {
    const g = open({ schema: { relations: [{ type: "WORKS_AT", aliases: ["employed by"] }] } });
    await g.insert.facts({ entities: ANN_AT_ACME.entities });
    const first = await g.relations.create("person:ann", "WORKS_AT", "company:acme", {
      evidence: [{ source_id: "s1" }],
    });
    await g.relations.update(first.id, { set_properties: { role: "dev" } });
    const before = await g.relations.versions(first.id);
    for (const dry_run of [false, true]) {
      const result = await g.maintenance.renameType("WORKS_AT", type, { kind: "relation", dry_run });
      expect(await g.relations.versions(first.id)).toEqual(before);
      expect(result).toMatchObject({ old: "WORKS_AT", new: "WORKS_AT", relations: 0, dry_run });
    }
    expect((await g.relations.evidence(first.id)).items.map((e) => e.source_id)).toEqual(["s1"]);
  });

  it("moves ids, every relation version, and what references them", async () => {
    const g = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
    const first = await staffed(g);
    const plan = await g.maintenance.renameType("company", "Employer");
    const counts = (r: typeof plan) => [r.dry_run, r.entities, r.relations, r.preferences, r.decisions, r.conflicts];
    expect(counts(plan)).toEqual([true, 3, 3, 1, 1, []]);
    expect(plan.warnings.map((w) => w.code)).toEqual(["unknown_entity_type"]);
    expect(counts(await g.maintenance.renameType("company", "Employer", { dry_run: false }))).toEqual([
      false,
      3,
      3,
      1,
      1,
      [],
    ]);
    expect(await g.entities.get("company:acme")).toBeNull();
    expect(await g.relations.get(first)).toBeNull();
    expect(await g.entities.get("employer:acme")).toMatchObject({ type: "Employer", name: "Acme" });
    expect(await g.entities.get("employer:hooli")).toMatchObject({ placeholder: true });
    const moved = relationId("person:ann", "WORKS_AT", "employer:acme");
    const versions = await g.relations.versions(moved, { newest_first: false });
    expect(versions.map((v) => [v.revision, v.properties])).toEqual([
      [1, {}],
      [2, { role: "dev" }],
    ]);
    expect(versions[1]!.invalidated_by).toBe(relationId("person:ann", "WORKS_AT", "startup:initech"));
    expect((await g.relations.evidence(moved)).items.map((e) => e.source_id)).toEqual(["s1"]);
    expect(await g.relations.get("relation:own")).toMatchObject({
      from_entity: "employer:globex",
      to_entity: "employer:acme",
    });
    const [pref] = (await g.preferences.list("person:ann")).items;
    expect(pref).toMatchObject({
      id: preferenceId("person:ann", "preference", "employer", "employer:globex"),
      value_entity: "employer:globex",
      about_entity: "employer:acme",
    });
    const trace = await g.decisions.get(decisionId("employer:acme", "Join"));
    expect(trace).toMatchObject({
      alternative_entities: ["employer:globex"],
      steps: [{ relation_id: moved, to_entity: "employer:acme" }],
    });
    expect((await g.entities.merges("employer:acme")).items.map((m) => m.survivor_id)).toEqual(["employer:acme"]);
    expect((await g.maintenance.renameType("company", "Employer", { dry_run: false })).entities).toBe(0);
  });

  it("retypes one entity with its history, and retyping back undoes it", async () => {
    const g = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
    const first = await staffed(g);
    const before = await state(g);
    const done = await g.entities.retype("Company:Acme", "Employer");
    expect(done).toMatchObject({
      entity: { id: "employer:acme", type: "Employer" },
      old_id: "company:acme",
      old_type: "Company",
      relations: 2,
      preferences: 1,
      decisions: 1,
    });
    expect(done.warnings.map((w) => w.code)).toEqual(["unknown_entity_type"]);
    expect(await g.entities.get("company:acme")).toBeNull();
    expect(await g.relations.get(first)).toBeNull();
    expect(await g.entities.get("company:globex")).toMatchObject({ type: "Company" });
    const moved = relationId("person:ann", "WORKS_AT", "employer:acme");
    const versions = await g.relations.versions(moved, { newest_first: false });
    expect(versions.map((v) => [v.revision, v.properties])).toEqual([
      [1, {}],
      [2, { role: "dev" }],
    ]);
    expect((await g.relations.evidence(moved)).items.map((e) => e.source_id)).toEqual(["s1"]);
    expect(await g.relations.get("relation:own")).toMatchObject({
      from_entity: "company:globex",
      to_entity: "employer:acme",
    });
    expect((await g.preferences.list("person:ann")).items[0]!.about_entity).toBe("employer:acme");
    expect((await g.decisions.get(decisionId("employer:acme", "Join")))!.steps[0]!.relation_id).toBe(moved);
    const merged = (await g.entities.merges("employer:acme")).items.map((m) => m.absorbed_id);
    expect(merged).toEqual(["company:acme-corp"]);
    const back = await g.entities.retype(done.entity.id, done.old_type);
    expect([back.entity.id, back.old_id, back.relations]).toEqual(["company:acme", "employer:acme", 2]);
    expect(await state(g)).toEqual(before);
    await g.entities.create("Globex", "Startup");
    await expect(g.entities.retype("startup:globex", "Company")).rejects.toThrow(ConflictError);
    expect(await g.entities.get("startup:globex")).not.toBeNull();
    const missing = g.entities.retype("company:acmee", "Employer");
    await expect(missing).rejects.toThrow(NotFoundError);
    await expect(missing).rejects.toThrow(/did you mean 'company:acme'/);
    await expect(g.entities.retype("company:acme", "Relation")).rejects.toThrow(/reserved/);
    const vector = embeddingId("startup:initech");
    const row = { id: vector, entity_id: "startup:initech", key: "k", vector: [1] };
    await g.store.upsertNodes(g.namespace, "EntityEmbedding", [[vector, row]]);
    expect((await g.entities.retype("startup:initech", "Company")).entity.id).toBe("company:initech");
    expect(await g.store.getNode(g.namespace, "EntityEmbedding", vector)).toBeNull();
  });

  it("writes nothing on a dry retype and maps every moved id to its new id", async () => {
    const g = open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });
    const first = await staffed(g);
    const before = await state(g);
    const plan = await g.entities.retype("company:acme", "Employer", { dry_run: true });
    expect(await state(g)).toEqual(before);
    expect(plan).toMatchObject({
      entity: { id: "employer:acme", outcome: "updated" },
      relations: 2,
      preferences: 1,
      decisions: 1,
    });
    const done = await g.entities.retype("company:acme", "Employer");
    expect(done.new_ids).toEqual(plan.new_ids);
    expect(done.new_ids[first]).toBe(relationId("person:ann", "WORKS_AT", "employer:acme"));
    expect(done.new_ids["relation:own"]).toBe("relation:own");
    expect(done.new_ids[decisionId("company:acme", "Join")]).toBe(decisionId("employer:acme", "Join"));
    const [pref] = (await g.preferences.list("person:ann")).items;
    expect(Object.values(done.new_ids)).toContain(pref!.id);
    await g.entities.create("Globex", "Startup");
    await expect(g.entities.retype("startup:globex", "Company", { dry_run: true })).rejects.toThrow(ConflictError);
    const city = { name: "city", required: true };
    const schema = { entities: [{ name: "Startup" }, { name: "Firm", properties: [city] }] };
    const checked = new SelfGraph(g.store, { namespace: g.namespace, schema, schema_mode: "warn" });
    const plannedFirm = await checked.entities.retype("startup:globex", "Firm", { dry_run: true });
    const { warnings } = await checked.entities.retype("startup:globex", "Firm");
    expect(plannedFirm.warnings).toEqual(warnings);
    expect(warnings.map((w) => w.code)).toEqual(["missing_required_property"]);
  });

  it.each([false, true])("unmerging after a retype retires the moved relation (rename %s)", async (rename) => {
    const g = open({});
    for (const name of ["acme", "acme-corp"]) await g.entities.create(name, "Company", { id: `company:${name}` });
    await g.entities.create("Bob", "Person");
    await g.relations.create("person:bob", "WORKS_AT", "company:acme-corp");
    const [merge] = (await g.entities.merge("company:acme", "company:acme-corp")).merges;
    if (rename) await g.maintenance.renameType("Company", "Org", { dry_run: false });
    else await g.entities.retype("company:acme", "Org");
    await g.entities.unmerge(merge!.id);
    const current = (await g.relations.list({ limit: 100 })).items.map((r) => [r.from_entity, r.type, r.to_entity]);
    expect(current).toEqual([["person:bob", "WORKS_AT", "company:acme-corp"]]);
  });

  it("refuses conflicts, reserved and undeclared types, and keeps ids on a case change", async () => {
    const g = open({ schema: { entities: [{ name: "Person" }, { name: "Firm", aliases: ["Biz"] }] } });
    await g.entities.create("Acme", "Company");
    await g.entities.create("Acme", "Firm");
    expect(await g.maintenance.renameType("Company", "biz")).toMatchObject({
      new: "Firm",
      conflicts: ["firm:acme"],
      warnings: [],
    });
    await expect(g.maintenance.renameType("Company", "Firm", { dry_run: false })).rejects.toThrow(ConflictError);
    expect(await g.entities.get("company:acme")).toMatchObject({ type: "Company" });
    await expect(g.maintenance.renameType("Firm", "Biz", { dry_run: false })).rejects.toMatchObject({
      field: "new",
      message: "new type 'Biz' is an alias of 'Firm' in the schema, so renaming 'Firm' to it changes nothing",
    });
    await expect(g.maintenance.migrateAttributes("BigCorp", "drop", { key: "a" })).rejects.toThrow(
      "entity type 'BigCorp' is not in the schema",
    );
    await expect(g.maintenance.renameType("Company", "Relation")).rejects.toThrow(/reserved/);
    const strict = open({ schema: { entities: [{ name: "Person" }] }, schema_mode: "strict" });
    await expect(strict.maintenance.renameType("person", "Human")).rejects.toMatchObject({ code: "schema_violation" });
  });

  it("preserves decision status history when the actor changes type (retype)", async () => {
    await checkDecisionHistory("retype");
  });

  it("preserves decision status history when the actor changes type (renameType)", async () => {
    await checkDecisionHistory("renameType");
  });

  it("warns when no stored entity or relation has the type", async () => {
    const g = open();
    await g.entities.create("Acme", "Company");
    await g.entities.create("Ann", "Person");
    await g.relations.create("person:ann", "WORKS_AT", "company:acme");
    expect((await g.maintenance.renameType("Compnay", "Firm")).warnings).toMatchObject([
      { code: "type_not_stored", message: "no stored entity has type 'Compnay'; did you mean 'Company'?" },
    ]);
    const plan = await g.maintenance.renameType("WORK_AT", "EMPLOYED_BY", { kind: "relation" });
    expect(plan.warnings.map((w) => w.message)).toEqual([
      "no stored relation has type 'WORK_AT'; did you mean 'WORKS_AT'?",
    ]);
    expect((await g.maintenance.renameType("works at", "EMPLOYED_BY", { kind: "relation" })).warnings).toEqual([]);
  });

  it.each(["retype", "renameType"])(
    "lets sources.retire reach the preferences and decisions a type change moved (%s)",
    async (how) => {
      const g = open();
      const preference = { subject_entity: "organization:acme", key: "editor", value_entity: "tool:vim" };
      await g.insert.facts(
        {
          entities: [
            { type: "Organization", name: "Acme" },
            { type: "Tool", name: "Vim" },
          ],
          relations: [{ from_entity: "organization:acme", type: "USES", to_entity: "tool:vim" }],
          preferences: [preference],
          decisions: [{ title: "Pick editor", actor_entity: "organization:acme", outcome_entity: "tool:vim" }],
        },
        { source_id: "s1" },
      );
      await g.insert.facts({ preferences: [{ ...preference, stance: "disinterest" }] }, { source_id: "s2" });
      if (how === "retype") await g.entities.retype("organization:acme", "Company");
      else await g.maintenance.renameType("Organization", "Company", { dry_run: false });
      await g.sources.retire("s2");
      expect((await g.preferences.list({ stance: "preference" })).items.map((p) => p.id)).toEqual([
        preferenceId("company:acme", "preference", "editor", "tool:vim"),
      ]);
      await g.sources.retire("s1");
      expect((await g.preferences.list({ stance: "preference" })).items).toEqual([]);
      expect((await g.decisions.list()).items[0]!.status).toBe("reversed");
    },
  );
});

it("renames a type on the CLI", async () => {
  const flags = ["--store", "kuzu", "--uri", tempKuzu("sg-rename-"), "--namespace", "rename"];
  const out: string[] = [];
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown, ...rest: unknown[]) => {
    out.push(String(chunk));
    (rest.find((r) => typeof r === "function") as (() => void) | undefined)?.();
    return true;
  });
  try {
    expect(await main([...flags, "entity", "create", "--name", "Ann", "--type", "person"])).toBe(0);
    out.length = 0;
    expect(await main([...flags, "maintenance", "rename-type", "person", "Person", "--apply"])).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({ dry_run: false, entities: 1, relations: 0, new: "Person" });
    out.length = 0;
    expect(await main([...flags, "entity", "retype", "person:ann", "City"])).toBe(0);
  } finally {
    write.mockRestore();
  }
  expect(JSON.parse(out.join(""))).toMatchObject({ entity: { id: "city:ann" }, old_type: "Person", relations: 0 });
});
