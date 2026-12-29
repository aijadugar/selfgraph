import { expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import { ConflictError, SelfGraph, ValidationError } from "../src/index.js";
import { callTool, close, configure } from "../src/mcp.js";
import { DEFAULT_SETTINGS } from "../src/runtime.js";
import { asRead, captureLog, forEachStore, freshGraphs, tempKuzu } from "./helpers.js";

await forEachStore("maintenance.migrateAttributes", (spec) => {
  const open = freshGraphs(spec, "attr");
  it("logs what decay and migrateAttributes wrote", async () => {
    const g = open();
    await g.entities.create("Ann", "Person", { properties: { old: 1 } });
    await g.entities.create("Bob", "Person");
    await g.relations.create("person:ann", "KNOWS", "person:bob");
    const { logged } = await captureLog(async () => {
      for (const dry_run of [true, false]) {
        await g.maintenance.decay({ dry_run });
        await g.maintenance.migrateAttributes("Person", "rename", { from_key: "old", to_key: "new", dry_run });
      }
    });
    expect(logged).toEqual([
      `info: scored relevance on 2 entities and 1 relations in namespace '${g.namespace}'`,
      `info: migrated attributes of 1 entities of type 'person' in namespace '${g.namespace}' ` +
        "(action='rename', from_key='old', to_key='new', key=None)",
    ]);
  });

  it("preserves values, clashes, scope and idempotence", async () => {
    const g = open();
    const value = { nested: [null, false, 0, "", { x: 2 }] };
    await g.entities.create("A", "Person", { properties: { old: value } });
    await g.entities.create("B", "Person", { properties: { old: 1, new: false } });
    await g.entities.create("C", "Person", { properties: { new: 0 } });
    await g.entities.create("X", "Other", { properties: { old: value } });
    const other = new SelfGraph(g.store, { namespace: `${g.namespace}_other` });
    await other.entities.create("A", "Person", { properties: { old: value } });
    const rel = await g.relations.create("person:a", "KNOWS", "person:b", { properties: { old: value } });
    const args = { from_key: "old", to_key: "new" };
    const before = await g.entities.get("person:a");
    const plan = await g.maintenance.migrateAttributes("person", "rename", args);
    expect(plan).toEqual({ dry_run: true, entities: 1, conflicts: ["person:b"], warnings: [] });
    expect(await g.entities.get("person:a")).toEqual(before);
    await expect(
      g.maintenance.migrateAttributes("Person", "rename", { ...args, dry_run: false }),
    ).rejects.toMatchObject({
      name: ConflictError.name,
      message: "cannot rename property 'old' to 'new': entity 'person:b' already has 'new'",
      hint: expect.stringContaining("for a property, pick a key no entity of the type has"),
    });
    expect(await g.entities.get("person:a")).toEqual(before);
    expect((await g.entities.get("person:b"))!.properties).toEqual({ old: 1, new: false });
    expect((await g.maintenance.migrateAttributes("Person", "drop", { key: "new", dry_run: false })).entities).toBe(2);
    const done = await g.maintenance.migrateAttributes("Person", "rename", { ...args, dry_run: false });
    expect(done).toEqual({ dry_run: false, entities: 2, conflicts: [], warnings: [] });
    expect((await g.entities.get("person:a"))!.properties).toEqual({ new: value });
    expect((await g.entities.get("person:b"))!.properties).toEqual({ new: 1 });
    expect((await g.maintenance.migrateAttributes("Person", "rename", { ...args, dry_run: false })).entities).toBe(0);
    for (const [action, expected] of [
      ["default", 1],
      ["drop", 3],
      ["drop", 0],
      ["default", 3],
      ["default", 0],
    ] as const) {
      expect((await g.maintenance.migrateAttributes("Person", action, { key: "new", dry_run: false })).entities).toBe(
        expected,
      );
    }
    expect((await g.entities.get("person:a"))!.properties).toEqual({ new: null });
    expect(
      (await g.maintenance.migrateAttributes("Person", "rename", { from_key: "new", to_key: "nil", dry_run: false }))
        .entities,
    ).toBe(3);
    expect((await g.entities.get("person:a"))!.properties).toEqual({ nil: null });
    expect((await g.maintenance.migrateAttributes("Person", "default", { key: "new", dry_run: false })).entities).toBe(
      3,
    );
    expect(
      (await g.maintenance.migrateAttributes("Person", "rename", { from_key: "nil", to_key: "new" })).conflicts,
    ).toEqual(["person:a", "person:b", "person:c"]);
    expect((await g.entities.get("other:x"))!.properties).toEqual({ old: value });
    expect((await other.entities.get("person:a"))!.properties).toEqual({ old: value });
    expect(await g.relations.get(rel.id)).toEqual(asRead(rel));
    expect((await g.maintenance.migrateAttributes("Missing", "drop", { key: "old" })).entities).toBe(0);
  });

  it("names the closest type when none is stored", async () => {
    const g = open();
    await g.entities.create("A", "Person", { properties: { old: 1 } });
    const plan = await g.maintenance.migrateAttributes("Persn", "drop", { key: "old" });
    expect([plan.entities, plan.warnings]).toMatchObject([
      0,
      [{ code: "type_not_stored", message: "no stored entity has type 'Persn'; did you mean 'Person'?" }],
    ]);
    expect((await g.maintenance.migrateAttributes("person", "drop", { key: "missing" })).warnings).toEqual([]);
    const typed = open({ schema: { entities: [{ name: "Person" }] }, schema_mode: "warn" });
    await expect(typed.maintenance.migrateAttributes("Persn", "drop", { key: "old" })).rejects.toMatchObject({
      message: "entity type 'Persn' is not in the schema; did you mean 'Person'?",
      code: "schema_violation",
    });
  });

  it("validates arguments and accepts schema aliases", async () => {
    const g = open({ schema: { entities: [{ name: "Person", aliases: ["Human"] }] } });
    await g.entities.create("A", "Person");
    expect((await g.maintenance.migrateAttributes("Human", "default", { key: "x", value: [1] })).entities).toBe(1);
    for (const [type, action, options] of [
      ["Missing", "drop", { key: "x" }],
      ["", "drop", { key: "x" }],
      ["Person", "other", {}],
      ["Person", "rename", { from_key: "x", to_key: "x" }],
      ["Person", "rename", { from_key: "x" }],
      ["Person", "drop", { key: " " }],
      ["Person", "drop", { key: "x", value: 1 }],
      ["Person", "default", { key: "x", value: Number.NaN }],
      ["Person", "default", { key: "__proto__" }],
      ["Person", "default", { key: "x", dry_run: "false" }],
      ["Person", "default", { key: "x", unknown: 1 }],
    ] as const) {
      await expect(g.maintenance.migrateAttributes(type, action as never, options as never)).rejects.toBeInstanceOf(
        ValidationError,
      );
    }
    expect(
      (await g.maintenance.migrateAttributes("Human", "default", { key: "x", value: false, dry_run: false })).entities,
    ).toBe(1);
    expect((await g.entities.get("person:a"))!.properties).toEqual({ x: false });
  });
});

it("migrates literal defaults through CLI and MCP with dry runs", async () => {
  const uri = tempKuzu("sg-attr-cli-");
  const flags = ["--store", "kuzu", "--uri", uri, "--namespace", "attr"];
  const out: string[] = [];
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown, ...rest: unknown[]) => {
    out.push(String(chunk));
    (rest.find((r) => typeof r === "function") as (() => void) | undefined)?.();
    return true;
  });
  try {
    expect(await main([...flags, "entity", "create", "--name", "A", "--type", "Person"])).toBe(0);
    const command = [
      ...flags,
      "maintenance",
      "migrate-attributes",
      "Person",
      "default",
      "--key",
      "state",
      "--value",
      "[false,0]",
    ];
    out.length = 0;
    expect(await main(command)).toBe(0);
    expect(JSON.parse(out.join(""))).toEqual({ dry_run: true, entities: 1, conflicts: [], warnings: [] });
    out.length = 0;
    expect(await main([...command, "--apply"])).toBe(0);
    expect(JSON.parse(out.join(""))).toEqual({ dry_run: false, entities: 1, conflicts: [], warnings: [] });
  } finally {
    write.mockRestore();
  }
  await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace: "attr" });
  try {
    expect(await callTool("get_entity", { id: "person:a" })).toMatchObject({
      result: { properties: { state: [false, 0] } },
    });
    const args = { type: "Person", action: "drop", key: "state" };
    expect(await callTool("maintenance_migrate_attributes", args)).toEqual({
      isError: false,
      result: { dry_run: true, entities: 1, conflicts: [], warnings: [] },
    });
    expect(await callTool("get_entity", { id: "person:a" })).toMatchObject({
      result: { properties: { state: [false, 0] } },
    });
    expect(await callTool("maintenance_migrate_attributes", { ...args, dry_run: false })).toEqual({
      isError: false,
      result: { dry_run: false, entities: 1, conflicts: [], warnings: [] },
    });
    expect(await callTool("get_entity", { id: "person:a" })).toMatchObject({ result: { properties: {} } });
  } finally {
    await close();
  }
});
