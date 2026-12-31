import { join } from "node:path";

import { beforeAll, expect, it } from "vitest";

import { SelfGraph, ValidationError } from "../src/index.js";
import { L_SCHEMA } from "../src/labels.js";
import { asSchema, type Schema } from "../src/schema.js";
import { buildCli, captureLog, KUZU_SPEC, runCli, tempDir, uniqueNs } from "./helpers.js";

const SCHEMA: Schema = {
  entities: [{ name: "Person" }, { name: "Company", aliases: ["org"] }],
  relations: [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 } }],
};
const OTHER: Schema = { entities: [{ name: "Person" }, { name: "Company" }, { name: "City" }] };

beforeAll(buildCli);

/**
 * Open a graph on the shared Kuzu test store and initialize it.
 *
 * @param namespace (string): the namespace.
 * @param schema (Schema | undefined): the schema to pass, if any.
 * @return (SelfGraph): the graph.
 */
async function open(namespace: string, schema?: Schema): Promise<SelfGraph> {
  const g = new SelfGraph(KUZU_SPEC.make(), { namespace, ...(schema ? { schema } : {}) });
  await g.initialize();
  return g;
}

it("a graph without a schema loads the stored one", async () => {
  const ns = uniqueNs("stored_schema");
  await using a = await open(ns, SCHEMA);
  await a.insert.facts({
    entities: [
      { type: "Person", name: "Ann" },
      { type: "org", name: "Acme" },
    ],
    relations: [{ from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:acme" }],
  });
  await using b = await open(ns);
  expect(b.schema).toEqual(a.schema);
  const result = await b.insert.facts({
    entities: [
      { type: "org", name: "Acme" },
      { type: "Company", name: "Globex" },
    ],
    relations: [{ from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:globex" }],
  });
  expect((await b.entities.list()).items.map((e) => e.id).sort()).toEqual([
    "company:acme",
    "company:globex",
    "person:ann",
  ]);
  expect(result.warnings.map((w) => w.code)).toEqual(["contradiction"]);
});

it("a different schema warns and replaces the stored one on write", async () => {
  const ns = uniqueNs("stored_schema");
  await using first = await open(ns, SCHEMA);
  await first.entities.create("Ann", "Person");
  const { result: other, logged } = await captureLog(() => open(ns, OTHER));
  await using _other = other;
  expect(logged).toContain(
    `warning: namespace '${ns}' stores a different schema (entity types added ['City']; entity type 'Company': fields changed ['aliases']; relation types removed ['WORKS_AT']); this graph uses the one passed and stores it on its next write`,
  );
  await using before = await open(ns);
  expect(before.schema).toEqual(asSchema(SCHEMA));
  await other.entities.create("Paris", "City");
  await using after = await open(ns);
  expect(after.schema).toEqual(other.schema);
});

it("a passed schema replaces a stored one that is no longer valid", async () => {
  const ns = uniqueNs("stored_schema");
  await using g = await open(ns, SCHEMA);
  await g.entities.create("Ann", "Person");
  const invalid = JSON.stringify({ entities: [{ name: "Person", synonyms: ["the"] }] });
  await g.store.upsertNode(ns, L_SCHEMA, L_SCHEMA, { id: L_SCHEMA, schema_json: invalid });
  await expect(open(ns)).rejects.toThrow("invalid schema");
  await using fixed = await open(ns, SCHEMA);
  expect((await fixed.entities.list()).items.map((e) => e.id)).toEqual(["person:ann"]);
  await fixed.entities.create("Bob", "Person");
  await using after = await open(ns);
  expect(after.schema).toEqual(fixed.schema);
});

it("an older schema version never replaces a newer stored one", async () => {
  const ns = uniqueNs("stored_schema");
  const v1: Schema = { version: "1", entities: [{ name: "Person" }] };
  await using newer = await open(ns, { ...SCHEMA, version: "2" });
  await using older = await open(ns, v1);
  await newer.entities.create("Ann", "Person");
  const caught = await older.entities.create("Bob", "Person").catch((e: unknown) => e);
  expect(caught).toBeInstanceOf(ValidationError);
  expect(caught).toMatchObject({
    code: "schema_outdated",
    field: "schema",
    message: `namespace '${ns}' stores schema version '2', newer than this graph's schema version '1'; the stored schema was not replaced`,
  });
  await using after = await open(ns);
  expect((await after.entities.list()).items.map((e) => e.id)).toEqual(["person:ann"]);
  expect(after.schema).toEqual(newer.schema);
  const { result: reopened, logged } = await captureLog(() => open(ns, v1));
  await using _reopened = reopened;
  expect(logged).toEqual([
    `warning: namespace '${ns}' stores schema version '2', newer than this graph's schema version '1'; this graph's writes fail with schema_outdated`,
  ]);
});

it("schema versions compare as dotted numbers", async () => {
  const cases: [string, string, boolean][] = [
    ["1.9", "1.10", true],
    ["1.10", "1.9", false],
    ["10", "9", false],
    ["2.0", "2", true],
    ["2", "beta", true],
  ];
  const versions: unknown[] = [];
  for (const [stored, passed] of cases) {
    const ns = uniqueNs("stored_schema");
    await using first = await open(ns, { ...SCHEMA, version: stored });
    await first.entities.create("Ann", "Person");
    await using graph = await open(ns, { ...OTHER, version: passed });
    await graph.entities.create("Paris", "City").catch((e: unknown) => {
      expect(e).toMatchObject({ code: "schema_outdated" });
    });
    await using after = await open(ns);
    versions.push(after.schema?.version);
  }
  expect(versions).toEqual(cases.map(([stored, passed, replaced]) => (replaced ? passed : stored)));
});

it("reads store no schema", async () => {
  const ns = uniqueNs("stored_schema");
  await using graph = new SelfGraph(KUZU_SPEC.make(), { namespace: ns, schema: SCHEMA });
  expect((await graph.entities.list()).items).toEqual([]);
  await using fresh = await open(ns);
  expect(fresh.schema).toBeNull();
  await graph.entities.create("Ann", "Person");
  await using after = await open(ns);
  expect(after.schema).toEqual(graph.schema);
});

it("import snapshot restores the stored schema only into a graph without one", async () => {
  await using source = await open(uniqueNs("stored_schema"), SCHEMA);
  await source.entities.create("Ann", "Person");
  const rows = await source.exportSnapshot({ allow_inconsistent: true });
  const nodes = rows.filter((row) => row.kind === "node").length;
  expect(rows.flatMap((row) => (row.kind === "node" && row.label === "GraphSchema" ? [row.label] : []))).toEqual([
    "GraphSchema",
  ]);
  await using bare = await open(uniqueNs("stored_schema"));
  expect(await bare.importSnapshot(rows)).toEqual({ nodes, edges: 0 });
  expect(bare.schema).toEqual(source.schema);
  await using reopened = await open(bare.namespace);
  expect(reopened.schema).toEqual(source.schema);
  await using other = await open(uniqueNs("stored_schema"), OTHER);
  expect(await other.importSnapshot(rows)).toEqual({ nodes: nodes - 1, edges: 0 });
  await using kept = await open(other.namespace);
  expect(kept.schema).toEqual(other.schema);
});

it("cli schema prints and exports the stored schema", () => {
  const kuzu = ["--store", "kuzu", "--uri", join(tempDir("sg-stored-schema-"), "cli.kuzu")];
  const env = { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined, SELFGRAPH_NAMESPACE: "default" };
  const created = runCli(
    [...kuzu, "--schema", JSON.stringify(SCHEMA), "entity", "create", "--name", "Ann", "--type", "Person"],
    { env },
  );
  expect(created.code).toBe(0);
  expect(runCli([...kuzu, "schema"], { env }).out).toEqual(asSchema(SCHEMA));
  const exported = runCli([...kuzu, "schema", "export"], { env }).out as { node_types: Array<{ label: string }> };
  expect(exported.node_types.map((t) => t.label)).toEqual(["Person", "Company"]);
});
