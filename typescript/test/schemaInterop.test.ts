import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { fromNeo4jOntology, fromOssie, toNeo4jOntology, toOssie, ValidationError } from "../src/index.js";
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
