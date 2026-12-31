import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  fromNeo4jOntology,
  fromOgs,
  fromOssie,
  toNeo4jOntology,
  toOgs,
  toOssie,
  ValidationError,
} from "../src/index.js";
import { asSchema, Schema } from "../src/schema.js";
import { buildCli, captureWarnings, runCli, tempDir } from "./helpers.js";

const NEO4J = {
  node_types: [
    {
      label: "Person",
      description: "A human",
      properties: [
        { name: "name", type: "STRING", description: "full name" },
        { name: "born", type: "DATE", description: "" },
        { name: "home", type: "POINT", description: "" },
      ],
      additional_properties: false,
    },
    "Company",
    { label: "City", properties: [{ name: "pop", type: "INTEGER", required: true }] },
  ],
  relationship_types: [
    { label: "WORKS_FOR", description: "employment", properties: [{ name: "since", type: "FLOAT" }] },
    { label: "KNOWS" },
  ],
  patterns: [
    ["Person", "WORKS_FOR", "Company"],
    { source: "Person", relationship: "LIVES_IN", target: "City" },
    ["Company", "LIVES_IN", "City"],
    ["Person", "KNOWS", "Person"],
  ],
  constraints: [
    { type: "EXISTENCE", property_names: ["name"], node_type: "Person" },
    { type: "UNIQUENESS", property_names: ["name"], node_type: "Person" },
    { type: "KEY", property_name: "since", relationship_type: "WORKS_FOR" },
  ],
  additional_node_types: false,
  indexes: [],
};

const CANONICAL = {
  node_types: [
    {
      label: "Person",
      description: "A human",
      aliases: ["Human"],
      properties: [
        { name: "name", type: "STRING", description: "full name" },
        { name: "born", type: "ZONED_DATETIME", description: "" },
        { name: "age", type: "INTEGER", description: "" },
        { name: "score", type: "FLOAT", description: "" },
        { name: "active", type: "BOOLEAN", description: "" },
      ],
    },
    { label: "Company", description: "", properties: [] },
  ],
  relationship_types: [
    { label: "WORKS_FOR", description: "", properties: [{ name: "role", type: "STRING", description: "" }] },
    { label: "KNOWS", description: "", properties: [] },
  ],
  patterns: [
    ["Person", "WORKS_FOR", "Company"],
    ["Person", "WORKS_FOR", "Person"],
    ["Person", "KNOWS", "Person"],
  ],
  constraints: [
    { type: "EXISTENCE", property_names: ["name"], node_type: "Person" },
    { type: "EXISTENCE", property_names: ["role"], relationship_type: "WORKS_FOR" },
  ],
};

const personNode = (body: Record<string, unknown> = {}): Record<string, unknown> => ({ label: "Person", ...body });

const thrown = (run: () => unknown): ValidationError => {
  try {
    run();
  } catch (err) {
    return err as ValidationError;
  }
  return expect.unreachable("expected a ValidationError");
};

describe("Neo4j graph schema interop", () => {
  it.each([
    [
      {
        node_types: [
          personNode({ properties: [{ name: "name", required: true }] }),
          personNode({ properties: [{ name: "age" }] }),
        ],
      },
      { entities: [{ name: "Person" }, { name: "Person" }] },
      "entities[1].name",
    ],
    [
      {
        node_types: [
          personNode({ properties: [{ name: "age" }] }),
          personNode({ properties: [{ name: "name", required: true }] }),
        ],
      },
      { entities: [{ name: "Person" }, { name: "Person" }] },
      "entities[1].name",
    ],
    [
      {
        relationship_types: [
          { label: "KNOWS", properties: [{ name: "since", required: true }] },
          { label: "KNOWS", properties: [{ name: "note" }] },
        ],
      },
      { relations: [{ type: "KNOWS" }, { type: "KNOWS" }] },
      "relations[1].type",
    ],
    [{ nodeTypes: ["Person", "Person"] }, { entities: [{ name: "Person" }, { name: "Person" }] }, "entities[1].name"],
    [
      {
        node_types: [personNode({ properties: [{ name: "name" }] }), personNode()],
        constraints: [{ type: "EXISTENCE", node_type: "Person", property_names: ["name"] }],
      },
      { entities: [{ name: "Person" }, { name: "Person" }] },
      "entities[1].name",
    ],
    [
      { relationship_types: ["constructor", "constructor"] },
      { relations: [{ type: "constructor" }, { type: "constructor" }] },
      "relations[1].type",
    ],
  ])("rejects duplicate labels like the direct schema (%j)", (ontology, direct, field) => {
    const viaDirect = thrown(() => asSchema(direct as never));
    const viaImport = thrown(() => fromNeo4jOntology(ontology));
    expect(viaImport.code).toBe("invalid_argument");
    expect(viaImport.field).toBe(field);
    expect([viaImport.code, viaImport.field, viaImport.message, viaImport.hint]).toEqual([
      viaDirect.code,
      viaDirect.field,
      viaDirect.message,
      viaDirect.hint,
    ]);
  });

  it("maps types, patterns, and constraints, and lists what it drops", async () => {
    const { result: schema, warnings: lines } = await captureWarnings(() => fromNeo4jOntology(NEO4J));
    const [person, company, city] = schema.entities;
    expect([person!.name, person!.description]).toEqual(["Person", "A human"]);
    expect(person!.properties.map((p) => [p.name, p.type, p.required, p.description])).toEqual([
      ["name", "string", true, "full name"],
      ["born", "datetime", false, null],
      ["home", "json", false, null],
    ]);
    expect([company!.name, company!.properties]).toEqual(["Company", []]);
    expect(city!.properties.map((p) => [p.name, p.type, p.required])).toEqual([["pop", "integer", true]]);
    const [works, knows, lives] = schema.relations;
    expect([works!.type, works!.description, works!.from.types, works!.to.types]).toEqual([
      "WORKS_FOR",
      "employment",
      ["Person"],
      ["Company"],
    ]);
    expect(works!.properties.map((p) => [p.name, p.type, p.required])).toEqual([["since", "float", true]]);
    expect([knows!.from.types, knows!.to.types]).toEqual([["Person"], ["Person"]]);
    expect([lives!.type, lives!.from.types, lives!.to.types]).toEqual(["LIVES_IN", ["Person", "Company"], ["City"]]);
    expect(lines.join("\n")).toContain("Person.home type POINT maps to json");
    const dropped = lines.filter((l) => l.includes("dropped"));
    expect(dropped).toHaveLength(1);
    for (const key of [
      "additional_node_types",
      "indexes",
      "Person.additional_properties",
      "constraints[1] UNIQUENESS on Person(name)",
      "constraints[2] KEY uniqueness on WORKS_FOR(since)",
    ]) {
      expect(dropped[0]).toContain(key);
    }
  });

  it("round-trips the mapped subset", async () => {
    const { result: schema, warnings } = await captureWarnings(() => {
      const parsed = fromNeo4jOntology(CANONICAL);
      expect(toNeo4jOntology(parsed)).toEqual(CANONICAL);
      return parsed;
    });
    expect(warnings).toEqual([]);
    expect(fromNeo4jOntology(toNeo4jOntology(schema))).toEqual(schema);
  });

  it("warns on export about fields without a Neo4j counterpart", async () => {
    const schema = Schema.parse({
      name: "s",
      entities: [{ name: "Person", parent: "Agent", properties: [{ name: "blob", type: "json" }] }, { name: "Agent" }],
      relations: [{ type: "OWNS", from: { types: ["Person"], max_count: 1 } }],
    });
    const { result, warnings } = await captureWarnings(() => toNeo4jOntology(schema));
    const out = result as {
      patterns: unknown[];
      node_types: Array<{ properties: Array<{ type: string }> }>;
    };
    expect(out.patterns).toEqual([]);
    expect(out.node_types[0]!.properties[0]!.type).toBe("STRING");
    for (const key of [
      "name",
      "Person.parent",
      "Person.blob json type",
      "OWNS endpoint types on one side only",
      "OWNS.from",
    ]) {
      expect(warnings.join("\n")).toContain(key);
    }
  });

  it("names every field it drops, and the round trip loses", async () => {
    const schema = Schema.parse({
      name: "s",
      entities: [
        {
          name: "Person",
          aliases: ["Human"],
          synonyms: ["individual"],
          certified: true,
          mappings: [{ source: "crm", table: "users" }],
          definitions: [{ name: "seniority", expression: "count(Job)" }],
        },
        { name: "Company" },
      ],
      relations: [
        { type: "OWNS", synonyms: ["holds"], certified: true, from: { types: ["Person"] }, to: { types: ["Company"] } },
      ],
    });
    const { result, warnings } = await captureWarnings(() => toNeo4jOntology(schema));
    const out = result as { node_types: Array<{ aliases?: string[] }> };
    expect(out.node_types[0]!.aliases).toEqual(["Human"]);
    const named = new Set(
      warnings
        .join("\n")
        .split(":")
        .pop()!
        .split(",")
        .map((part) => part.trim()),
    );
    const spelled: Record<string, string> = { certified: "certified flag" };
    const restored = fromNeo4jOntology(out as never);
    const pairs: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ...schema.entities.map((entity, i) => [entity.name, entity, restored.entities[i]!] as [string, never, never]),
      ...schema.relations.map(
        (relation, i) => [relation.type, relation, restored.relations[i]!] as [string, never, never],
      ),
    ];
    for (const [name, before, after] of pairs) {
      for (const field of ["aliases", "synonyms", "certified", "mappings", "definitions"]) {
        if (JSON.stringify(before[field]) === JSON.stringify(after[field])) continue;
        const key = `${name}.${spelled[field] ?? field}`;
        expect(named, `${key} was lost without being named`).toContain(key);
      }
    }
  });

  it("rejects malformed input on import and export", () => {
    for (const bad of [
      [],
      { node_types: "Person" },
      { node_types: [{ description: "no label" }] },
      { node_types: [{ label: "P", properties: [{ type: "STRING" }] }] },
      { patterns: [["A", "R"]] },
      { node_types: [{ label: "P", aliases: "x" }] },
    ]) {
      expect(() => fromNeo4jOntology(bad), JSON.stringify(bad)).toThrow(ValidationError);
    }
    for (const bad of [null, [], { entity_types: [] }]) {
      expect(() => toNeo4jOntology(bad as never), JSON.stringify(bad)).toThrow(ValidationError);
    }
  });

  it("reads types ignoring case and refuses what it cannot read", async () => {
    const properties = [{ name: "email", type: "string" }, { name: "age", type: "Integer" }, { name: "note" }];
    const { result: schema, warnings } = await captureWarnings(() =>
      fromNeo4jOntology({ node_types: [{ label: "Person", properties }] }),
    );
    expect(schema.entities[0]!.properties.map((p) => [p.name, p.type])).toEqual([
      ["email", "string"],
      ["age", "integer"],
      ["note", "string"],
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("neo4j ontology: Person.note has no type and is read as STRING");
    expect(() =>
      fromNeo4jOntology({ node_types: [{ label: "Person", properties: [{ name: "email", required: "yes" }] }] }),
    ).toThrow(/^Person.properties\[0\].required must be true or false, got 'yes'$/);
    const unset = {
      node_types: [{ label: "Person", properties: [{ name: "email", type: "STRING", required: null }] }],
    };
    expect(() => fromNeo4jOntology(unset)).toThrow(
      expect.objectContaining({
        field: "required",
        message: "Person.properties[0].required must be true or false, got None",
      }),
    );
    expect(() => fromNeo4jOntology({ node_types: [{ label: ["Person", "Employee"] }] })).toThrow(
      "node_types[0].label must be one label, got ['Person', 'Employee']; a node type has one label, " +
        "and multi-label nodes are not supported",
    );
  });

  it("rejects non-list constraint property_names", () => {
    for (const [bad, name] of [
      [1, "number"],
      [true, "boolean"],
      [1.5, "number"],
      ["age", "string"],
    ] as const) {
      let err: unknown;
      try {
        fromNeo4jOntology({
          node_types: ["Person"],
          constraints: [{ type: "EXISTENCE", node_type: "Person", property_names: bad }],
        });
        expect.unreachable(`property_names ${String(JSON.stringify(bad))} should have been rejected`);
      } catch (e) {
        err = e;
      }
      expect((err as Error).message).toBe(`constraints[0].property_names must be a list, got ${name}`);
      expect((err as ValidationError).field).toBe("property_names");
    }
  });

  it("reads camelCase keys and exports a raw schema object", () => {
    const schema = fromNeo4jOntology({
      nodeTypes: [{ label: "Person", properties: [{ name: "age", type: "INTEGER" }] }],
      relationshipTypes: [{ label: "KNOWS" }],
      patterns: [["Person", "KNOWS", "Person"]],
      constraints: [{ type: "EXISTENCE", nodeType: "Person", propertyNames: ["age"] }],
    });
    expect(schema.entities.map((e) => [e.name, e.properties[0]?.required])).toEqual([["Person", true]]);
    expect(schema.relations.map((r) => [r.type, r.from.types, r.to.types])).toEqual([
      ["KNOWS", ["Person"], ["Person"]],
    ]);
    expect(toNeo4jOntology({ entities: [{ name: "Person" }] }).node_types).toEqual([
      { label: "Person", description: "", properties: [] },
    ]);
  });
});

const OSSIE = JSON.parse(readFileSync(new URL("../../tests/fixtures/ossie.json", import.meta.url), "utf8"));

describe("Ossie import", () => {
  it.each(["round_trip", "built_in_names"])("is the inverse of the export for %s", (name) => {
    const schema = Schema.parse(OSSIE[name]);
    expect(fromOssie(toOssie(schema))).toEqual({ schema, warnings: [] });
  });

  it("keeps json next to an entity type called Json", () => {
    const schema = Schema.parse(OSSIE.json_names);
    expect(fromOssie(toOssie(schema))).toEqual({ schema, warnings: [] });
  });

  it("finds the exported json type by its contents, not its name", () => {
    const { schema, warnings } = fromOssie(OSSIE.two_json_types);
    expect(schema.entities[0]!.properties.map((prop) => prop.type)).toEqual(["integer", "json"]);
    expect(warnings).toEqual(["value type Json: read as integer"]);
  });

  it("leaves later exports and imports alone when an exported json type is edited", () => {
    const schema = Schema.parse(OSSIE.json_names);
    const edited = toOssie(schema) as { concepts: Array<{ extends: string[] }> };
    const saved = JSON.stringify(toOssie(schema));
    edited.concepts.at(-1)!.extends[0] = "Integer";
    expect(JSON.stringify(toOssie(schema))).toBe(saved);
    expect(fromOssie(JSON.parse(saved))).toEqual({ schema, warnings: [] });
  });

  it("drops a joined max_count stricter than the document", () => {
    const { schema, warnings } = fromOssie(OSSIE.joins);
    expect(schema.relations).toEqual(Schema.parse({ relations: OSSIE.joined.relations }).relations);
    expect(warnings).toEqual(OSSIE.joined.warnings);
  });

  it("reads a published document and lists what it drops", () => {
    expect(fromOssie(OSSIE.document)).toEqual({ schema: Schema.parse(OSSIE.schema), warnings: OSSIE.warnings });
  });

  it.each(OSSIE.malformed as Array<[unknown, string]>)("rejects a malformed document %j", (document, message) => {
    const error = thrown(() => fromOssie(document));
    expect([error.message, error.code]).toEqual([message, "invalid_argument"]);
  });

  it("runs on the CLI with warnings on stderr", () => {
    buildCli();
    const result = runCli(["schema", "import", "--from", "ossie", "-"], {
      input: JSON.stringify(OSSIE.document),
      env: { SELFGRAPH_STORE: "kuzu", SELFGRAPH_URI: join(tempDir("sg-ossie-"), "g.db") },
    });
    expect(result.out).toEqual(Schema.parse(OSSIE.schema));
    for (const warning of OSSIE.warnings) expect(result.err).toContain(`schema import: ${warning}`);
  });
});

const OGS = JSON.parse(readFileSync(new URL("../../tests/fixtures/ogs.json", import.meta.url), "utf8"));

const OGS_URL = "https://neo4j.com/docs/ontology-graph-spec/3.1.0/schema.json";
const ogs = (fields: Record<string, unknown> = {}) => ({
  schema: OGS_URL,
  version: "1",
  id: "selfgraph",
  nodes: {},
  relationships: {},
  ...fields,
});

describe("OGS import", () => {
  it("is the inverse of the export", () => {
    const schema = Schema.parse(OGS.round_trip);
    expect(fromOgs(toOgs(schema))).toEqual({ schema, warnings: [] });
  });

  it("reads a foreign document and lists what it drops", () => {
    expect(fromOgs(OGS.document)).toEqual({ schema: Schema.parse(OGS.schema), warnings: OGS.warnings });
  });

  it.each(OGS.cases as Array<{ name: string; document: unknown; schema: unknown; warnings: string[] }>)(
    "reads what the document says: $name",
    ({ document, schema, warnings }) => {
      expect(fromOgs(document)).toEqual({ schema: Schema.parse(schema), warnings });
    },
  );

  it("writes every ancestor and each pair of types", () => {
    const document = toOgs(
      Schema.parse({
        entities: [{ name: "A" }, { name: "B", parent: "A" }, { name: "C", parent: "B" }],
        relations: [{ type: "works at", from: { types: ["A"], max_count: 1 }, to: { types: ["B", "C"] } }],
      }),
    );
    expect(document.version).toBe("1");
    expect((document.nodes as Record<string, unknown>).C).toEqual({ labels: { identifier: "C", implied: ["B", "A"] } });
    expect(document.relationships).toEqual({
      WORKS_AT__A__B: { type: "WORKS_AT", from: { node: "A" }, to: { node: "B" } },
      WORKS_AT__A__C: { type: "WORKS_AT", from: { node: "A" }, to: { node: "C" } },
    });
  });

  it("joins relationships of one type", () => {
    const joined = fromOgs(OGS.joins);
    expect(joined.schema.relations).toEqual(Schema.parse({ relations: OGS.joined.relations }).relations);
    expect(joined.warnings).toEqual(OGS.joined.warnings);
  });

  it.each([
    OGS.v1,
    { ...OGS.v1, schema: "https://neo4j.com/docs/ontology-graph-spec/2.0.0/schema.json" },
    { ...OGS.v1, schema: "https://neo4j.com/docs/ontology-graph-spec/3.1.0/schema.json" },
  ])("reads versions 1, 2 and 3 from $schema", (document) => {
    const imported = fromOgs(document);
    const v1 = document.schema.includes("/1");
    expect(imported.schema).toEqual(
      Schema.parse(
        v1 ? OGS.v1_schema : { ...OGS.v1_schema, entities: [{ name: "Person", properties: [{ name: "n" }] }] },
      ),
    );
    expect(imported.warnings).toContain("document: left out id");
  });

  it("logs each field the export leaves out", async () => {
    const schema = Schema.parse({
      entities: [
        {
          name: "Person",
          synonyms: ["human"],
          definitions: [{ name: "Person", expression: "a human" }],
          mappings: [{ source: "https://example.test/person" }, { table: "people" }],
          certified: true,
          closed: true,
          properties: [{ name: "age", type: "integer", minimum: 0, maximum: 120 }],
        },
      ],
    });
    const { warnings } = await captureWarnings(() => toOgs(schema));
    const text = warnings.join(" ");
    for (const name of [
      "synonyms",
      "definitions",
      "mappings",
      "certified flag",
      "closed flag",
      "age minimum",
      "age maximum",
    ]) {
      expect(text).toContain(name);
    }
  });

  it("logs a name or description over the limit", async () => {
    const schema = Schema.parse({
      name: "n".repeat(257),
      entities: [{ name: "Person", description: "d".repeat(8193) }],
    });
    const { warnings } = await captureWarnings(() => toOgs(schema));
    expect(warnings.join(" ")).toContain("name is longer than 256 characters");
    expect(warnings.join(" ")).toContain("Person description is longer than 8192 characters");
  });

  it("logs a pattern left out when one_of is set", async () => {
    const schema = Schema.parse({
      entities: [{ name: "Person", properties: [{ name: "code", enum: ["AB"], pattern: "[A-Z]{2}" }] }],
    });
    const { result, warnings } = await captureWarnings(() => toOgs(schema));
    expect(
      (result.nodes as { Person: { properties: { code: { pattern?: string } } } }).Person.properties.code.pattern,
    ).toBeUndefined();
    expect(warnings.join(" ")).toContain("code pattern");
  });

  it("reads keys and types with prototype names", () => {
    const { schema, warnings } = fromOgs(
      ogs({ nodes: { p: { label: "Person", properties: { constructor: { type: "constructor" } } } } }),
    );
    expect(schema.entities[0]?.properties[0]).toMatchObject({ name: "constructor", type: "json" });
    expect(warnings.some((warning) => warning.includes("type constructor is read as json"))).toBe(true);
  });

  it("drops counts on an optional label", () => {
    const { schema, warnings } = fromOgs(
      ogs({
        nodes: { p: { labels: { identifier: "Person", optional: ["Vip"] } } },
        relationships: { r: { type: "HAS", from: { label: "Vip", min_count: 1 }, to: {} } },
      }),
    );
    expect(schema.relations[0]?.from).toMatchObject({ types: ["Person"], min_count: null });
    expect(warnings).toContain("relationships.r.from: left out min_count, as some nodes may not have label Vip");
  });

  it.each([
    ["abc", ".*abc.*"],
    ["^abc", "abc.*"],
    ["abc$", ".*abc"],
    ["^abc$", "abc"],
    ["abc\\$", ".*abc\\$.*"],
  ])("reads pattern %s as a search", (pattern, whole) => {
    const { schema, warnings } = fromOgs(
      ogs({ nodes: { p: { label: "Person", properties: { code: { type: "STRING", pattern } } } } }),
    );
    expect(schema.entities[0]?.properties[0]?.pattern).toBe(whole);
    expect(warnings.some((warning) => warning.includes("pattern"))).toBe(false);
  });

  it("accepts every document the export writes", () => {
    const schema = Schema.parse({ version: "  ", entities: [{ name: "P", properties: [{ name: "e", enum: [""] }] }] });
    const imported = fromOgs(toOgs(schema));
    expect(imported.schema.version).toBe("  ");
    expect(imported.schema.entities[0]?.properties[0]?.enum).toEqual([""]);
    expect(imported.warnings).toEqual([]);
  });

  it("keeps the first alias and warns about the other", () => {
    const { schema, warnings } = fromOgs(
      ogs({
        nodes: { a: { label: "A", aliases: ["Bee"] }, b: { label: "B", aliases: ["Bee"] } },
        relationships: {
          r1: { type: "R1", from: {}, to: {}, aliases: ["Same"] },
          r2: { type: "R2", from: {}, to: {}, aliases: ["Same"] },
        },
      }),
    );
    expect(schema.entities.map((entity) => entity.aliases)).toEqual([["Bee"], []]);
    expect(schema.relations.map((relation) => relation.aliases)).toEqual([["Same"], []]);
    expect(warnings).toContain("nodes.b: left out alias Bee, as A already has it");
    expect(warnings).toContain("relationships.r2: left out alias Same, as R1 already has it");
  });

  it("keeps a property named __proto__ through JSON and import", () => {
    const schema = Schema.parse({ entities: [{ name: "P", properties: [{ name: "__proto__" }] }] });
    const document = JSON.parse(JSON.stringify(toOgs(schema)));
    expect(Object.keys(document.nodes.P.properties)).toContain("__proto__");
    const imported = fromOgs(document);
    expect(imported.schema.entities[0]?.properties[0]?.name).toBe("__proto__");
    expect(imported.warnings).toEqual([]);
  });

  it("joins sure and optional matches of one label", () => {
    const { schema, warnings } = fromOgs(
      ogs({
        nodes: {
          p: { labels: { identifier: "Person" } },
          e: { labels: { identifier: "Employee", optional: ["Person"] } },
        },
        relationships: { r: { type: "HAS", from: { label: "Person", min_count: 1 }, to: {} } },
      }),
    );
    expect(schema.relations[0]?.from.types).toEqual(["Person", "Employee"]);
    expect(schema.relations[0]?.from.min_count).toBeNull();
    expect(warnings).toContain("relationships.r.from: left out min_count, as some nodes may not have label Person");
    const byNode = fromOgs(
      ogs({
        nodes: {
          p: { labels: { identifier: "Person" } },
          e: { labels: { identifier: "Employee", optional: ["Person"] } },
        },
        relationships: { r: { type: "HAS", from: { node: "p", min_count: 1 }, to: {} } },
      }),
    );
    expect(byNode.schema.relations[0]?.from).toMatchObject({ types: ["Person"], min_count: 1 });
    expect(byNode.warnings.some((warning) => warning.includes("min_count"))).toBe(false);
  });

  it("keeps the count of an end given by its label", () => {
    const nodes = { p: { label: "Person" }, c: { label: "Company" } };
    const ends = { from: { label: "Person", max_count: 1 }, to: { label: "Company", count: 2 } };
    const { schema, warnings } = fromOgs(ogs({ nodes, relationships: { r: { type: "HAS", ...ends } } }));
    expect(schema.relations[0]?.from).toMatchObject({ types: ["Person"], max_count: 1 });
    expect(schema.relations[0]?.to).toMatchObject({ types: ["Company"], min_count: 2, max_count: 2 });
    expect(warnings).toEqual([]);
  });

  it("drops a joined count when no node declares the label", () => {
    const { schema, warnings } = fromOgs(
      ogs({
        relationships: {
          r1: { type: "LINKS", from: { label: "A", max_count: 1 }, to: { label: "B" } },
          r2: { type: "LINKS", from: { label: "A", max_count: 1 }, to: { label: "C" } },
        },
      }),
    );
    expect(schema.relations[0]?.from).toMatchObject({ types: ["A"], max_count: null });
    expect(schema.relations[0]?.to.types).toEqual(["B", "C"]);
    expect(warnings.some((warning) => warning.includes("from.max_count"))).toBe(true);
  });

  it("reports a bad type before a bad one_of", () => {
    const error = thrown(() =>
      fromOgs(ogs({ nodes: { p: { label: "P", properties: { n: { type: 1, one_of: "x" } } } } })),
    );
    expect(error.message).toBe("nodes.p.properties.n.type must be a string, got 1");
  });

  it("joins in time that grows with the number of relationships", async () => {
    const { mapOgs } = await import("../src/ogs.js");
    const timed = (size: number, oneType: boolean) => {
      const nodes = Object.fromEntries(Array.from({ length: size }, (_, i) => [`n${i}`, { label: `N${i}` }]));
      const relationships = Object.fromEntries(
        Array.from({ length: size }, (_, i) => [
          `r${i}`,
          {
            type: oneType ? "T" : `T${i}`,
            from: { label: `N${i}` },
            to: { label: `N${(i + 1) % size}` },
            properties: { shared: { type: "INTEGER" } },
          },
        ]),
      );
      const document = ogs({ nodes, relationships });
      const started = performance.now();
      mapOgs(document);
      return performance.now() - started;
    };
    for (const oneType of [false, true]) {
      const small = Math.min(timed(400, oneType), timed(400, oneType), timed(400, oneType));
      const large = Math.min(timed(4000, oneType), timed(4000, oneType), timed(4000, oneType));
      expect(large).toBeLessThan(small * 40);
    }
  });

  it("grows with the types at an end", async () => {
    const { mapOgs } = await import("../src/ogs.js");
    const timed = (size: number) => {
      const nodes = Object.fromEntries(
        Array.from({ length: size }, (_, i) => [`n${i}`, { labels: { identifier: `N${i}`, implied: ["Base"] } }]),
      );
      const link = { type: "R", from: { label: "Base" }, to: { label: "Base" } };
      const document = ogs({ nodes, relationships: { r1: link, r2: link } });
      const started = performance.now();
      mapOgs(document);
      return performance.now() - started;
    };
    const small = Math.min(timed(400), timed(400), timed(400));
    const large = Math.min(timed(4000), timed(4000), timed(4000));
    expect(large).toBeLessThan(small * 60);
  });

  it.each(OGS.malformed as Array<[unknown, string]>)("rejects a malformed document %j", (document, message) => {
    const error = thrown(() => fromOgs(document));
    expect([error.message, error.code]).toEqual([message, "invalid_argument"]);
  });

  it("runs on the CLI with warnings on stderr", () => {
    buildCli();
    const result = runCli(["schema", "import", "--from", "ogs", "-"], {
      input: JSON.stringify(OGS.document),
      env: { SELFGRAPH_STORE: "kuzu", SELFGRAPH_URI: join(tempDir("sg-ogs-"), "g.db") },
    });
    expect(result.out).toEqual(Schema.parse(OGS.schema));
    for (const warning of OGS.warnings) expect(result.err).toContain(`schema import: ${warning}`);
  });
});
