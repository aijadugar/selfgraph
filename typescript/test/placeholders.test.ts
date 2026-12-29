import { expect, it } from "vitest";

import { ConflictError, type Extraction, ids, type SelfGraph, ValidationError } from "../src/index.js";
import { captureLog, forEachStore, freshGraphs, type StoreSpec } from "./helpers.js";

const FACTS: Extraction = {
  entities: [{ type: "Company", name: "Acme" }],
  relations: [{ from_entity: "person:jane-doe", type: "WORKS_AT", to_entity: "company:acme" }],
};
const WORKS = ids.relationId("person:jane-doe", "WORKS_AT", "company:acme");

/**
 * Collect the ids an async generator of entities yields.
 *
 * @param items (AsyncGenerator<{ id: string }>): the entities.
 * @return (Promise<string[]>): their ids in order.
 */
async function idsOf(items: AsyncGenerator<{ id: string }>): Promise<string[]> {
  const out: string[] = [];
  for await (const item of items) out.push(item.id);
  return out;
}

/**
 * The entity id a placeholder_created warning names.
 *
 * @param message (string): the warning message.
 * @return (string): the quoted id.
 */
const named = (message: string): string => message.split("'")[1]!;

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "ph");
  const placeholderIds = async (g: SelfGraph) => (await g.entities.list({ placeholder: true })).items.map((e) => e.id);

  it("filters the list by the placeholder mark and lints what is unresolved", async () => {
    const g = open();
    await g.insert.facts(FACTS, { placeholders: true });
    expect(await placeholderIds(g)).toEqual(["person:jane-doe"]);
    expect((await g.entities.list({ placeholder: false })).items.map((e) => e.id)).toEqual(["company:acme"]);
    expect((await g.entities.list({ type: "Person", placeholder: true })).items.map((e) => e.id)).toEqual([
      "person:jane-doe",
    ]);
    expect(await idsOf(g.entities.iterate({ placeholder: true }))).toEqual(["person:jane-doe"]);
    await expect(g.entities.list({ placeholder: "yes" as unknown as boolean })).rejects.toThrow(
      "placeholder filter must be a boolean",
    );
    const lint = (await g.readiness()).lint.find((issue) => issue.code === "unresolved_placeholder");
    expect(lint?.sample).toEqual(["person:jane-doe"]);
  });

  it("names a placeholder by its id in retrieval and leaves it out of check_answerable", async () => {
    const g = open();
    await g.insert.facts(FACTS, { placeholders: true });
    const context = (await g.retrieve("acme")).context;
    expect(context).toContain("GRAPH [unsourced] | person:jane-doe -[WORKS_AT]-> Acme");
    expect(context).not.toContain("jane doe");
    expect(context).not.toContain("[person]");
    const report = await g.checkAnswerable("jane doe");
    expect([report.verdict, report.terms[0]!.status]).toEqual(["not_answerable", "missing"]);
    await g.insert.facts({ entities: [{ type: "Person", name: "Jane Doe" }] });
    expect((await g.retrieve("acme")).context).toContain("Jane Doe -[WORKS_AT]-> Acme");
    expect((await g.checkAnswerable("jane doe")).verdict).toBe("answerable");
  });

  it("stores a placeholder typed and named from the id and reports it, and fails without the option", async () => {
    const g = open();
    await expect(g.insert.facts(FACTS)).rejects.toThrow("unknown references");
    expect(await g.entities.get("person:jane-doe")).toBeNull();
    const result = await g.insert.facts(FACTS, { placeholders: true, source_id: "memo" });
    expect(result.warnings.map((w) => [w.code, w.message])).toEqual([
      [
        "placeholder_created",
        "entity 'person:jane-doe' is not in the graph yet; stored a placeholder until an entity with this id is inserted",
      ],
    ]);
    expect(result.entities.map((e) => e.id)).toEqual(["company:acme"]);
    const held = (await g.entities.get("person:jane-doe"))!;
    expect([held.type, held.name, held.placeholder, held.source_count]).toEqual(["person", "jane doe", true, 0]);
    expect((await g.entities.evidence("person:jane-doe")).items).toEqual([]);
    expect((await g.relations.get(WORKS))!.source_count).toBe(1);
    expect((await g.entities.get("company:acme"))!.placeholder).toBe(false);
  });

  it("covers every entity reference in facts", async () => {
    const g = open();
    const result = await g.insert.facts(
      {
        preferences: [{ subject_entity: "person:ann", key: "editor", value_entity: "tool:vim" }],
        decisions: [
          {
            title: "Pick an editor",
            actor_entity: "person:ann",
            outcome_entity: "tool:vim",
            alternative_entities: ["tool:emacs-29"],
          },
        ],
      },
      { placeholders: true },
    );
    expect(result.warnings.map((w) => named(w.message))).toEqual(["person:ann", "tool:vim", "tool:emacs-29"]);
    expect((await g.entities.get("tool:emacs-29"))!.name).toBe("emacs 29");
  });

  it("still fails on a reference that cannot name an entity", async () => {
    const g = open();
    for (const [ref, reason] of [
      ["jane", "entity id must be 'type:name'"],
      ["relation:x", "reserved for internal use"],
      ["a@b:x", "can only contain letters"],
    ] as const) {
      const facts = { relations: [{ from_entity: ref, type: "KNOWS", to_entity: "person:jane" }] };
      const error = await g.insert.facts(facts, { placeholders: true }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as Error).message).toMatch(
        new RegExp(`^cannot create a placeholder for entity '${ref}': .*${reason}`),
      );
    }
    expect((await g.entities.list()).items).toEqual([]);
    await expect(g.insert.facts(FACTS, { placeholders: "yes" as unknown as boolean })).rejects.toThrow(
      "placeholders must be a boolean, got string",
    );
  });

  it("fills a placeholder from a later insert and keeps its relations", async () => {
    const g = open();
    await g.insert.facts(FACTS, { placeholders: true });
    const created = (await g.entities.get("person:jane-doe"))!.created_at;
    const result = await g.insert.facts(
      { entities: [{ type: "Person", name: "Jane Doe", aliases: ["JD"], properties: { age: 41 } }] },
      { source_id: "hr" },
    );
    expect(result.warnings).toEqual([]);
    const filled = (await g.entities.get("person:jane-doe"))!;
    expect([filled.type, filled.name, filled.aliases, filled.properties]).toEqual([
      "Person",
      "Jane Doe",
      ["JD"],
      { age: 41 },
    ]);
    expect([filled.placeholder, filled.source_count, filled.created_at]).toEqual([false, 1, created]);
    expect((await g.relations.list({ from_entity: "person:jane-doe" })).items.map((r) => r.id)).toEqual([WORKS]);
    expect((await g.entities.list({ type: "person" })).items).toEqual([filled]);
  });

  it("fills a placeholder from entities.create and still conflicts on a real entity", async () => {
    const g = open();
    const { logged } = await captureLog(() =>
      g.relations.create("person:bob", "KNOWS", "person:carl", { placeholders: true }),
    );
    expect(logged.filter((line) => line.includes("placeholder_created"))).toHaveLength(2);
    await expect(g.relations.create("person:bob", "LIKES", "person:dan")).rejects.toThrow("relation endpoint");
    const carl = await g.entities.create("Carl", "Person", { properties: { team: "ops" } });
    expect([carl.name, carl.type, carl.placeholder, carl.properties]).toEqual([
      "Carl",
      "Person",
      false,
      { team: "ops" },
    ]);
    expect((await g.entities.get("person:bob"))!.placeholder).toBe(true);
    expect((await g.relations.list({ to_entity: "person:carl" })).items).toHaveLength(1);
    await expect(g.entities.create("Carl", "Person")).rejects.toBeInstanceOf(ConflictError);
  });

  it("is idempotent", async () => {
    const g = open();
    const first = await g.insert.facts(FACTS, { placeholders: true });
    const stored = await g.entities.get("person:jane-doe");
    const again = await g.insert.facts(FACTS, { placeholders: true });
    expect(first.warnings).toHaveLength(1);
    expect(again.warnings).toEqual([]);
    expect(await g.entities.get("person:jane-doe")).toEqual(stored);
    expect(await g.relations.versions(WORKS)).toHaveLength(1);
    const twice = ["A", "B"].map((type) => ({ from_entity: "person:jane-doe", type, to_entity: "company:globex" }));
    const result = await g.insert.facts({ relations: twice }, { placeholders: true });
    expect(result.warnings.map((w) => named(w.message))).toEqual(["company:globex"]);
    expect((await g.entities.get("company:globex"))!.placeholder).toBe(true);
  });

  it("never lets resolution merge a real entity into a placeholder", async () => {
    const g = open({ resolver: "fuzzy" });
    const knows = { relations: [{ from_entity: "person:ann-lee", type: "KNOWS", to_entity: "company:acme" }] };
    await g.insert.facts({ ...knows, entities: [{ type: "Company", name: "Acme" }] }, { placeholders: true });
    const near = { entities: [{ type: "Person", name: "Ann Leee" }] };
    expect((await g.insert.facts(near)).merges).toEqual([]);
    expect((await g.entities.get("person:ann-lee"))!.placeholder).toBe(true);
    expect((await g.entities.get("person:ann-leee"))!.placeholder).toBe(false);
    const real = open({ resolver: "fuzzy" });
    await real.insert.facts({ entities: [{ type: "Person", name: "Ann Lee" }] });
    expect((await real.insert.facts(near)).merges.map((m) => m.survivor_id)).toEqual(["person:ann-lee"]);
  });
}

await forEachStore("placeholder entities", suite);
