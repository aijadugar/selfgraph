import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { buildGraph } from "../src/client.js";
import { toOssie } from "../src/export.js";
import { relationId } from "../src/ids.js";
import { FalkorDBStore, KuzuStore, type LLMClient, SelfGraph, toNeo4jOntology, ValidationError } from "../src/index.js";
import { EntityInput, Extraction, type JsonObject, parseOrThrow } from "../src/models.js";
import { DEFAULT_SETTINGS } from "../src/runtime.js";
import { asSchema, renderSchemaCatalog, Schema, validateAgainstSchema } from "../src/schema.js";
import { suggestKey } from "../src/validate.js";
import { captureWarnings, freshGraphs, KUZU_SPEC, SINGLE_EMPLOYER, tempDir } from "./helpers.js";

const SPEC = {
  name: "test",
  entities: [
    {
      name: "Person",
      description: "a human",
      aliases: ["user"],
      properties: [
        { name: "age", type: "integer" as const, required: true },
        { name: "score", type: "float" as const },
      ],
    },
    { name: "Manager", parent: "Person" },
    { name: "Company", aliases: ["org"], properties: [{ name: "founded", type: "datetime" as const }] },
  ],
  relations: [
    { type: "WORKS_AT", from: { types: ["Person"], max_count: 1 }, to: { types: ["Company"], min_count: 1 } },
    { type: "KNOWS", aliases: ["is friends with"], from: { types: ["Person"] }, to: { types: ["Person"] } },
  ],
};

const CLOSED_SPEC: Schema = {
  entities: [
    { name: "Person", closed: true, properties: [{ name: "age", type: "integer" }] },
    { name: "Manager", parent: "Person", properties: [{ name: "team" }] },
    { name: "Note" },
  ],
  relations: [{ type: "WORKS_AT", closed: true }],
};

const RULES_SPEC = {
  entities: [
    {
      name: "Item",
      properties: [
        { name: "status", enum: ["open", "it's done"] },
        { name: "qty", type: "integer" as const, minimum: 1, maximum: 10 },
        { name: "ratio", type: "float" as const, minimum: -0.5, maximum: 1e-7 },
        { name: "sku", pattern: "[A-Z]{2,3}-\\d+" },
      ],
    },
    { name: "Part", parent: "Item", properties: [{ name: "qty", type: "integer" as const, maximum: 5 }] },
  ],
  relations: [{ type: "HOLDS", properties: [{ name: "since", type: "integer" as const, minimum: 1900 }] }],
};

const TYPES_SPEC = {
  entities: [
    {
      name: "Thing",
      properties: [
        { name: "b", type: "boolean" as const },
        { name: "j", type: "json" as const },
        { name: "f", type: "float" as const },
        { name: "i", type: "integer" as const },
        { name: "s", type: "string" as const },
      ],
    },
  ],
};

const WRITE_SPEC = {
  entities: [
    { name: "Person", properties: [{ name: "age", type: "integer" as const, required: true }] },
    { name: "Manager", parent: "Person" },
    { name: "Company" },
  ],
  relations: [
    {
      type: "WORKS_AT",
      aliases: ["employed by"],
      from: { types: ["Person"], max_count: 1 },
      to: { types: ["Company"] },
      properties: [{ name: "since", type: "integer" as const }],
    },
  ],
};

const INHERIT_SPEC = {
  entities: [
    { name: "Person", properties: [{ name: "age", type: "integer" as const }] },
    { name: "Employee", parent: "Person", aliases: ["Staff"] },
    { name: "Manager", parent: "Employee" },
    { name: "Company" },
  ],
  relations: [
    { type: "WORKS_AT", from: { types: ["Person"] }, to: { types: ["Company"] } },
    { type: "MANAGES", from: { types: ["Manager"] }, to: { types: ["Employee"] } },
  ],
};

const PERSON = { id: "person:p", type: "Person", name: "P", properties: { age: 1 } };
const COMPANY = { id: "company:c", type: "Company", name: "C" };

const check = (schema: unknown, facts: unknown) => validateAgainstSchema(Extraction.parse(facts), Schema.parse(schema));

describe("explicit entity alias references", () => {
  const fresh = freshGraphs(KUZU_SPEC, "explicit_alias_refs");
  it.each(["company", "org", "business"])("explicit %s ids accept all schema alias references", async (prefix) => {
    const graph = fresh({
      schema: { entities: [{ name: "Company", aliases: ["org", "business"] }] },
      resolver: "exact",
    });
    await graph.initialize();
    const result = await graph.insert.facts({
      entities: [{ id: `${prefix}:42`, type: "Company", name: "Acme" }],
      relations: [{ from_entity: "business:42", type: "PARTNERS", to_entity: "org:42" }],
      preferences: [
        {
          subject_entity: "org:42",
          key: "partner",
          value_entity: "business:42",
          about_entity: "company:42",
        },
      ],
      decisions: [
        {
          title: "Partner",
          actor_entity: "business:42",
          outcome_entity: "org:42",
          alternative_entities: ["business:42"],
          steps: [relationId("business:42", "PARTNERS", "org:42")],
        },
        { title: "Weigh", alternative_entities: ["business:42"] },
      ],
    });
    expect(result.entities.map((e) => e.id)).toEqual(["company:42"]);
    const relation = result.relations[0]!;
    expect([relation.from_entity, relation.to_entity]).toEqual(["company:42", "company:42"]);
    const preference = (await graph.preferences.get(result.preferences[0]!.id))!;
    expect([preference.subject_entity, preference.value_entity, preference.about_entity]).toEqual([
      "company:42",
      "company:42",
      "company:42",
    ]);
    const decision = (await graph.decisions.get(result.decisions[0]!.id))!;
    expect([decision.actor_entity, decision.outcome_entity]).toEqual(["company:42", "company:42"]);
    expect(decision.alternative_entities).toEqual([]);
    expect(result.decisions[1]!.alternative_entities).toEqual(["company:42"]);
    expect(decision.steps.map((s) => s.relation_id)).toEqual([relation.id]);
  });

  it("alias-prefixed ids read and link entities created earlier", async () => {
    const graph = fresh({
      schema: {
        entities: [
          { name: "Person", aliases: ["contact"] },
          { name: "Company", aliases: ["org"] },
        ],
        relations: [{ type: "WORKS_AT" }, { type: "KNOWS" }],
      },
    });
    expect((await graph.entities.create("Bob", "contact", { id: "contact:bob" })).id).toBe("person:bob");
    await graph.entities.create("Acme", "org", { id: "org:acme" });
    expect((await graph.entities.get("contact:bob"))?.id).toBe("person:bob");
    const rel = await graph.relations.create("contact:bob", "WORKS_AT", "org:acme");
    expect([rel.from_entity, rel.to_entity]).toEqual(["person:bob", "company:acme"]);
    const res = await graph.insert.facts({
      relations: [{ from_entity: "org:acme", type: "KNOWS", to_entity: "contact:bob" }],
    });
    expect(res.relations.map((r) => [r.from_entity, r.to_entity])).toEqual([["company:acme", "person:bob"]]);
  });
});

describe("endpoint types", () => {
  it("resolve like entity types and are only checked when the schema has entities", () => {
    const schema = {
      entities: [{ name: "Person" }, { name: "Company", aliases: ["Org"] }],
      relations: [{ type: "WORKS_AT", from: { types: ["person"] }, to: { types: ["Org"] } }],
    };
    const facts = {
      entities: [
        { type: "Person", name: "Ann" },
        { type: "Company", name: "Acme" },
      ],
      relations: [{ from_entity: "person:ann", type: "WORKS_AT", to_entity: "company:acme" }],
    };
    expect(check(schema, facts)).toEqual([]);
    const swapped = { ...facts, relations: [{ ...facts.relations[0]!, from_entity: "company:acme" }] };
    expect(check(schema, swapped).map((w) => w.code)).toEqual(["endpoint_type_violation"]);
    const parsed = asSchema({
      entities: [
        { name: "Person", aliases: ["Human"] },
        { name: "Company", aliases: ["Org"] },
      ],
      relations: [
        { type: "WORKS_AT", from: { types: ["person"] }, to: { types: ["Company", "Org"] } },
        { type: "KNOWS", from: { types: ["Person"] }, to: { types: ["Human"] } },
      ],
    })!;
    expect(parsed.relations.map((r) => [r.from.types, r.to.types])).toEqual([
      [["Person"], ["Company"]],
      [["Person"], ["Person"]],
    ]);
    expect((toOssie(parsed).concepts as Array<{ name: string }>).map((c) => c.name)).toEqual(["Person", "Company"]);
    expect(
      (toOssie(parsed).concepts as Array<{ relationships: Array<{ roles: unknown }> }>)[0]!.relationships[1]!.roles,
    ).toEqual([{ concept: "Person", name: "other" }]);
    expect(toNeo4jOntology(parsed).patterns).toEqual([
      ["Person", "WORKS_AT", "Company"],
      ["Person", "KNOWS", "Person"],
    ]);
    expect(Schema.parse({ relations: [{ type: "R", to: { types: ["Anything"] } }] }).entities).toEqual([]);
    expect(() => asSchema({ ...schema, entities: [...schema.entities, { name: "Team", aliases: ["org"] }] })).toThrow(
      "entities[2].aliases[0]",
    );
  });
});

describe("Schema.parse and asSchema", () => {
  it("fills defaults, keeps endpoints and aliases, and passes a parsed schema or null through", () => {
    const schema = Schema.parse(SPEC);
    expect(schema.entities[0]?.properties[0]).toEqual({
      name: "age",
      type: "integer",
      required: true,
      description: null,
    });
    expect(schema.entities[0]?.aliases).toEqual(["user"]);
    expect(schema.entities[1]?.parent).toBe("Person");
    expect(schema.relations[0]?.from).toEqual({ types: ["Person"], min_count: null, max_count: 1 });
    expect(schema.relations[1]?.to).toEqual({ types: ["Person"], min_count: null, max_count: null });
    expect(asSchema(schema)).toEqual(schema);
    expect(asSchema(SPEC)).toEqual(schema);
    expect(asSchema(null)).toBeNull();
    expect(asSchema(undefined)).toBeNull();
    const aliased = asSchema({
      entities: [
        { name: "Person", aliases: ["human"] },
        { name: "Manager", parent: "human" },
      ],
    });
    expect(aliased?.entities[1]?.parent).toBe("Person");
  });

  it.each([
    [{ entities: [{ description: "no name" }] }, "entities[0].name: field required"],
    [{ entities: [{ name: "Person" }, { name: "person" }] }, "entities[1].name: duplicate entity type 'person'"],
    [
      { entities: [{ name: "Company", aliases: ["person"] }, { name: "Person" }] },
      "entities[0].aliases[0]: 'person' is already a name or alias of entity type 'Person'",
    ],
    [
      { entities: [{ name: "A" }], relations: [{ type: "R", to: { types: ["A", "B"] } }] },
      "relations[0].to.types[1]: unknown type 'B'",
    ],
    [
      { relations: [{ type: "WORKS_AT" }, { type: "works at" }] },
      "relations[1].type: duplicate relation type 'works at'",
    ],
    [{ entities: [{ name: "  " }] }, "entities[0].name: must be a non-empty string, got '  '"],
    [
      { entities: [{ name: "Person", properties: [{ name: " " }] }] },
      "entities[0].properties[0].name: must be a non-empty string, got ' '",
    ],
    [{ relations: [{ type: "  " }] }, "relations[0].type: must be a non-empty string, got '  '"],
    [{ relations: [{ type: "R", to: { min_count: -1 } }] }, "relations[0].to.min_count: must be >= 0"],
    [{ relations: [{ type: "R", to: { min_count: 1e20 } }] }, "relations[0].to.min_count: must be <= 9007199254740991"],
    [
      { relations: [{ type: "R", from: { min_count: 2, max_count: 1 } }] },
      "relations[0].from.min_count: min_count 2 is greater than max_count 1",
    ],
  ])("rejects %j", (spec, message) => {
    expect(() => asSchema(spec as Schema)).toThrow(
      expect.objectContaining({ name: "ValidationError", message: `invalid schema: ${message}` }),
    );
  });

  it("rejects a symbol-only relation alias at its indexed field", () => {
    const spec = { relations: [{ type: "WORKS_AT", aliases: ["employed by", "!!!"] }] };
    expect(() => asSchema(spec)).toThrow(
      expect.objectContaining({
        name: "ValidationError",
        code: "invalid_argument",
        field: "relations[0].aliases[1]",
        message: "relation type cannot be empty; use a verb phrase, e.g. 'works at' or 'WORKS_AT'",
      }),
    );
  });

  it("rejects a synonym that is another type's name, alias, or synonym", () => {
    const clashes: Array<[Schema, string]> = [
      [
        { entities: [{ name: "Drug", synonyms: ["patient"] }, { name: "Patient" }] },
        "entities[0].synonyms[0]: 'patient' is already a name, alias, or synonym of entity type 'Patient'",
      ],
      [
        {
          entities: [
            { name: "Company", aliases: ["org"] },
            { name: "Team", synonyms: ["Org"] },
          ],
        },
        "entities[1].synonyms[0]: 'Org' is already a name, alias, or synonym of entity type 'Company'",
      ],
    ];
    for (const [spec, message] of clashes) {
      expect(() => asSchema(spec)).toThrow(
        expect.objectContaining({ name: "ValidationError", message: `invalid schema: ${message}` }),
      );
    }
  });

  it("rejects duplicate and retyped properties and blank aliases", () => {
    const person = { name: "Person", properties: [{ name: "age", type: "string" as const }] };
    const cases: Array<[Schema, string]> = [
      [
        { entities: [{ name: "Person", properties: [{ name: "age" }, { name: "age", type: "integer" }] }] },
        "entities[0].properties[1].name: duplicate property 'age'",
      ],
      [
        { relations: [{ type: "R", properties: [{ name: "since" }, { name: "since" }] }] },
        "relations[0].properties[1].name: duplicate property 'since'",
      ],
      [{ entities: [{ name: "Person", aliases: [""] }] }, "entities[0].aliases[0]: must be a non-empty string, got ''"],
      [{ relations: [{ type: "R", aliases: [" "] }] }, "relations[0].aliases[0]: must be a non-empty string, got ' '"],
      [
        { entities: [{ name: "Person", synonyms: ["human", ""] }] },
        "entities[0].synonyms[1]: must be a non-empty string, got ''",
      ],
      [
        { relations: [{ type: "R", synonyms: ["of the"] }] },
        "relations[0].synonyms[0]: has no word other than a stopword, so no question can match it, got 'of the'",
      ],
      [
        { entities: [{ name: "Person", definitions: [{ name: "n", expression: "e", synonyms: ["-"] }] }] },
        "entities[0].definitions[0].synonyms[0]: has no word other than a stopword, so no question can match it, got '-'",
      ],
      [{ entities: [{ name: "Person", mappings: [{}] }] }, "entities[0].mappings[0]: needs a source or a table"],
      [
        { entities: [{ name: "Person", mappings: [{ table: "t" }, { column: "c" }] }] },
        "entities[0].mappings[1]: needs a source or a table",
      ],
      [
        { entities: [person, { name: "Employee", parent: "Person", properties: [{ name: "age", type: "integer" }] }] },
        "entities[1].properties[0].type: property 'age' is 'string' in parent type 'Person', got 'integer'",
      ],
      [
        {
          entities: [
            { name: "Manager", parent: "Employee", properties: [{ name: "age", type: "float" }] },
            { name: "Employee", parent: "Person" },
            person,
          ],
        },
        "entities[0].properties[0].type: property 'age' is 'string' in parent type 'Employee', got 'float'",
      ],
    ];
    for (const [spec, message] of cases) {
      expect(() => asSchema(spec)).toThrow(
        expect.objectContaining({
          name: "ValidationError",
          message: `invalid schema: ${message}`,
          field: message.split(":")[0],
        }),
      );
    }
    const child = { name: "Employee", parent: "Person", properties: [{ name: "age", required: true }] };
    expect(asSchema({ entities: [person, child] })?.entities[1]?.properties[0]?.required).toBe(true);
  });

  it.each([
    [
      { relations: [{ type: "R", from: { min_count: 1e21, max_count: 5 } }] },
      [
        "relations[0].from.min_count: must be <= 9007199254740991",
        "relations[0].from.min_count: min_count 1e+21 is greater than max_count 5",
      ],
    ],
    [
      { relations: [{ type: "R", from: { min_count: 1e20 + 16384, max_count: 5 } }] },
      [
        "relations[0].from.min_count: must be <= 9007199254740991",
        "relations[0].from.min_count: min_count 100000000000000020000 is greater than max_count 5",
      ],
    ],
  ])("reports an unsafe count and then the first consistency problem for %j", (spec, lines) => {
    const message = `invalid schema:${lines.map((line) => `\n  ${line}`).join("")}`;
    expect(() => asSchema(spec as Schema)).toThrow(expect.objectContaining({ name: "ValidationError", message }));
  });

  it("lets an alias repeat its own type name", () => {
    const schema = asSchema({
      entities: [
        { name: "Person", aliases: ["person", "Human", "human"] },
        { name: "Company", aliases: ["org"] },
      ],
    });
    expect(schema?.entities.map((e) => e.aliases)).toEqual([["person", "Human", "human"], ["org"]]);
    const relation = asSchema({ relations: [{ type: "WORKS_AT", aliases: ["works at", "works-at"] }] });
    expect(relation?.relations[0]?.aliases).toEqual(["works at", "works-at"]);
  });

  it("stores a parent as the schema type name", () => {
    const spec = {
      entities: [
        { name: "Person", properties: [{ name: "age", type: "integer" as const, required: true }] },
        { name: "Manager", parent: "person" },
      ],
    };
    const schema = asSchema(spec);
    expect((toOssie(schema!).concepts as { extends?: string[] }[])[1]).toMatchObject({ extends: ["Person"] });
    expect(check(spec, { entities: [{ type: "Manager", name: "M" }] }).map((w) => w.message)).toEqual([
      "entity manager:m is missing required property 'age'",
    ]);
  });
});

describe("validateAgainstSchema", () => {
  it.each([
    [
      "a schema with nothing to check against",
      {},
      {
        entities: [{ id: "thing:x", type: "Whatever", name: "X" }],
        relations: [{ from_entity: "thing:x", type: "ANYTHING", to_entity: "thing:x" }],
      },
      [],
    ],
    [
      "an endpoint whose types are unrestricted",
      { entities: [{ name: "Person" }, { name: "Company" }], relations: [{ type: "RELATES_TO" }] },
      {
        entities: [PERSON, COMPANY],
        relations: [{ from_entity: "person:p", type: "RELATES_TO", to_entity: "company:c" }],
      },
      [],
    ],
    [
      "valid property values, an int for a float, and null",
      TYPES_SPEC,
      {
        entities: [
          { id: "thing:a", type: "Thing", name: "A", properties: { b: true, j: { x: [1, 2] }, f: 3, i: 7, s: "hi" } },
          { id: "thing:b", type: "Thing", name: "B", properties: { b: null, i: null } },
        ],
      },
      [],
    ],
    [
      "wrong property types and a boolean given as an integer",
      TYPES_SPEC,
      {
        entities: [
          { id: "thing:x", type: "Thing", name: "X", properties: { b: "yes", f: "big", i: true, s: 5, j: 42 } },
        ],
      },
      Array(4).fill("property_type_mismatch"),
    ],
    [
      "a missing required property and a type mismatch in order",
      SPEC,
      {
        entities: [
          { ...PERSON, properties: { score: "high" } },
          { ...COMPANY, properties: { founded: 5 } },
        ],
      },
      ["missing_required_property", "property_type_mismatch", "property_type_mismatch"],
    ],
  ])("gives the codes for %s", (_, schema, facts, expected) => {
    expect(check(schema, facts).map((w) => w.code)).toEqual(expected);
  });

  it("uses canonical ids and words messages for inheritance, aliases, and min counts", () => {
    const [unknown, ...rest] = check(SPEC, {
      entities: [
        { type: "Alien", name: "Z" },
        { type: "Person", name: "A" },
      ],
    });
    expect(unknown).toEqual({
      code: "unknown_entity_type",
      message: "entity alien:z has unknown type 'Alien'",
      source_id: null,
      chunk_id: null,
      merge_id: null,
    });
    expect(rest.map((w) => w.message)).toEqual(["entity person:a is missing required property 'age'"]);
    expect(check(WRITE_SPEC, { entities: [{ id: "manager:m", type: "Manager", name: "M" }] })).toMatchObject([
      { message: "entity manager:m is missing required property 'age'" },
    ]);
    const twoEmployers = check(WRITE_SPEC, {
      entities: [
        PERSON,
        { id: "company:a", type: "Company", name: "A" },
        { id: "company:b", type: "Company", name: "B" },
      ],
      relations: [
        { from_entity: "person:p", type: "WORKS_AT", to_entity: "company:a" },
        { from_entity: "person:p", type: "employed by", to_entity: "company:b" },
      ],
    });
    expect(twoEmployers.map((w) => w.message)).toEqual(["person:p has 2 WORKS_AT (from) in this insert, above max 1"]);
    const below = check(
      {
        entities: [{ name: "Person" }, { name: "Company" }],
        relations: [{ type: "WORKS_AT", from: { types: ["Person"], min_count: 2 }, to: { types: ["Company"] } }],
      },
      {
        entities: [PERSON, COMPANY],
        relations: [{ from_entity: "person:p", type: "WORKS_AT", to_entity: "company:c" }],
      },
    );
    expect(below).toMatchObject([{ code: "cardinality_violation", message: expect.stringContaining("below min 2") }]);
  });

  it("checks property rules and carries them to subtypes", () => {
    const rules = (type: string, properties: JsonObject) =>
      check(RULES_SPEC, { entities: [{ type, name: "X", properties }] }).map((w) => [
        w.code,
        w.message.split(" property ")[1],
      ]);
    const broken = "property_rule_violation";
    expect(rules("Item", { status: "it's done", qty: 10, ratio: 0, sku: "AB-12" })).toEqual([]);
    expect(rules("Item", { status: null, qty: null, ratio: null, sku: null })).toEqual([]);
    expect(rules("Item", { status: "shut", qty: 0, ratio: 0.1, sku: "AB-12\n" })).toEqual([
      [broken, `'status' should be one of ['open', "it's done"]`],
      [broken, "'qty' should be >= 1"],
      [broken, "'ratio' should be <= 1e-07"],
      [broken, "'sku' should be text matching '[A-Z]{2,3}-\\\\d+'"],
    ]);
    expect(rules("Item", { qty: "0", status: 1 }).map(([code]) => code)).toEqual(
      Array(2).fill("property_type_mismatch"),
    );
    expect(rules("Part", { qty: 6 })).toEqual([[broken, "'qty' should be <= 5"]]);
    expect(rules("Part", { qty: 0, sku: `AB-${"1".repeat(9_998)}` }).map(([code]) => code)).toEqual([broken, broken]);
  });

  it.each([
    [{ enum: [] }, ".enum: must list at least one value"],
    [{ minimum: 1 }, ".minimum: needs a property of type 'integer' or 'float', got 'string'"],
    [{ type: "float", maximum: 1e300 }, ".maximum: must be <= 9007199254740991"],
    [{ type: "float", minimum: Number.NaN }, ".minimum: expected number"],
    [{ pattern: "^a$" }, ".pattern: unsupported pattern '^a$'; it matches the whole value"],
    [{ pattern: "a".repeat(101) }, `.pattern: unsupported pattern '${"a".repeat(101)}'; it matches the whole value`],
    [{ pattern: "[z-a]" }, ".pattern: unsupported pattern '[z-a]'; it matches the whole value"],
  ])("rejects the property rule %o", (rule, message) => {
    const spec = { entities: [{ name: "T", properties: [{ name: "p", ...rule }] }] };
    expect(() => asSchema(spec as Schema)).toThrow(`invalid schema: entities[0].properties[0]${message}`);
  });

  it("checks datetime properties as ISO 8601", () => {
    const spec = { entities: [{ name: "Event", properties: [{ name: "at", type: "datetime" }] }] };
    const codes = (value: unknown) =>
      check(spec, { entities: [{ type: "Event", name: "E", properties: { at: value } }] }).map((w) => w.code);
    const good = ["2024-01-02", "2024-01-02T03:04:05Z", "2024-01-02T03:04:05+05:30", "2024", "2024-03"];
    expect(good.map(codes)).toEqual(Array(5).fill([]));
    expect(["yesterday", "", "2024-13-01", 5].map(codes)).toEqual(Array(4).fill(["property_type_mismatch"]));
  });
});

describe("renderSchemaCatalog", () => {
  it("lists entities with aliases and relations with endpoints, and nothing for an empty schema", () => {
    const [entities, relations] = renderSchemaCatalog(Schema.parse(SPEC));
    expect(entities).toBe(
      "Extract entities using these known types where they fit:\n" +
        "- Person: a human. aliases: user\n" +
        "- Manager: no description\n" +
        "- Company: no description. aliases: org",
    );
    const [listed, rules] = relations.split(/\n(?=[^\n]*$)/);
    expect(listed).toBe("Known relationship types:\n- WORKS_AT (Person -> Company)\n- KNOWS (Person -> Person)");
    expect(rules).toMatch(/^Only extract a relationship that the text itself states; /);
    expect(rules).toMatch(/use a short type of your own instead of the nearest listed one\.$/);
    expect(renderSchemaCatalog(Schema.parse({ entities: SPEC.entities }))[1]).toBe("");
    expect(renderSchemaCatalog(Schema.parse({}))).toEqual(["", ""]);
    expect(renderSchemaCatalog(Schema.parse(RULES_SPEC))[1]).toMatch(
      /- HOLDS \(any -> any\)\. properties: since \(integer, >= 1900\)$/m,
    );
  });
});

describe("schema through the client", () => {
  const dir = tempDir("selfgraph-schema-");
  const schema = {
    entities: [{ name: "Person", properties: [{ name: "age", type: "integer" as const, required: true }] }],
  };
  const facts = { entities: [{ id: "person:p", type: "Person", name: "P" }] };
  const open = freshGraphs(KUZU_SPEC, "schema");

  it("exposes a graph-level schema, rejects violations in strict mode, and lets a per-insert mode override it", async () => {
    const graph = open({ schema });
    expect(graph.schema?.entities[0]?.name).toBe("Person");
    expect((await graph.insert.facts(facts)).warnings.map((w) => w.code)).toEqual(["missing_required_property"]);
    expect((await graph.insert.facts(facts, { schema_mode: "off" })).warnings).toEqual([]);
    await expect(open({ schema, schema_mode: "strict" }).insert.facts(facts)).rejects.toBeInstanceOf(ValidationError);
  });

  it("stores nothing that breaks a property rule in strict mode, and stores the rules", async () => {
    const graph = open({ schema: RULES_SPEC, schema_mode: "strict" });
    await expect(graph.entities.create("Bolt", "Item", { properties: { qty: 11 } })).rejects.toMatchObject({
      code: "schema_violation",
      message: "entity item:bolt property 'qty' should be <= 10",
    });
    expect(await graph.entities.get("item:bolt")).toBeNull();
    await graph.entities.create("Bolt", "Item", { properties: { qty: 10 } });
    const reopened = new SelfGraph(graph.store, { namespace: graph.namespace });
    await reopened.initialize();
    expect(reopened.schema).toEqual(Schema.parse(RULES_SPEC));
  });

  it("stores an entity without an optional constructor property in strict mode", async () => {
    const cars = { entities: [{ name: "Car", properties: [{ name: "constructor", type: "string" as const }] }] };
    const graph = open({ schema: cars, schema_mode: "strict" });
    const result = await graph.insert.facts({ entities: [{ type: "Car", name: "SF-24", properties: { year: 2024 } }] });
    expect(result.warnings).toEqual([]);
    expect((await graph.entities.get("car:sf-24"))?.properties).toEqual({ year: 2024 });
  });

  it("injects the schema catalog into the extraction prompt", async () => {
    const prompts: string[] = [];
    const recorder: LLMClient = {
      async generate({ system, user, output }) {
        prompts.push(system + user);
        return output.parse({ entities: [], relations: [], preferences: [], decisions: [] });
      },
    };
    await open({ llm: recorder, schema: SPEC }).insert.text("Jane manages Acme.");
    const joined = prompts.join("\n");
    expect(joined).toContain("Extract entities using these known types");
    expect(joined).toContain("Known relationship types:");
    expect(joined).toContain("use a short type of your own");
    prompts.length = 0;
    await open({ llm: recorder }).insert.text("Jane manages Acme.");
    expect(prompts.join("\n")).not.toContain("use a short type of your own");
  });

  it("rejects a bad schema mode and strict mode without a schema everywhere", async () => {
    const memory = (options: object) => () => new SelfGraph(new KuzuStore(":memory:"), options);
    expect(memory({ schema_mode: "loud" })).toThrow(/schema_mode/);
    await expect(open().insert.facts({ entities: [] }, { schema: SPEC, schema_mode: "loud" as never })).rejects.toThrow(
      /schema_mode/,
    );
    const message = /^schema_mode 'strict' needs a schema$/;
    await expect(memory({ schema_mode: "strict" })().initialize()).rejects.toThrow(message);
    await expect(open().insert.facts({ entities: [] }, { schema_mode: "strict" })).rejects.toThrow(message);
    await expect(open().insert.text("Jane met Bob.", { schema_mode: "strict" })).rejects.toThrow(message);
  });

  it("loads the schema setting from a file or an object", async () => {
    const file = join(dir, "schema.json");
    writeFileSync(file, JSON.stringify(SPEC));
    const settings = { ...DEFAULT_SETTINGS, store: "kuzu", uri: join(dir, "e.kuzu"), schema_mode: "strict" };
    const fromFile = buildGraph({ ...settings, schema: file });
    try {
      expect(fromFile.schema).toEqual(Schema.parse(SPEC));
      await expect(fromFile.insert.facts({ entities: [{ type: "Robot", name: "R2" }] })).rejects.toBeInstanceOf(
        ValidationError,
      );
    } finally {
      await fromFile.close();
      await KuzuStore.closeDatabase(settings.uri);
    }
    expect(buildGraph({ ...settings, uri: ":memory:", schema: SPEC }).schema).toEqual(Schema.parse(SPEC));
    expect(() => buildGraph({ ...settings, schema: join(dir, "missing.json") })).toThrow(/cannot read/);
  });

  it("checks the endpoint types of stored entities, including undeclared types, on insert and create", async () => {
    const graph = open({ schema: WRITE_SPEC });
    await graph.entities.create("Acme", "Company");
    const result = await graph.insert.facts({
      entities: [{ type: "Company", name: "Beta" }],
      relations: [{ from_entity: "company:acme", type: "WORKS_AT", to_entity: "company:beta" }],
    });
    expect(result.warnings.map((w) => w.message)).toEqual([
      "relation company:acme -WORKS_AT-> company:beta from entity company:acme is not one of ['Person']",
    ]);
    const entities = [PERSON, { id: "tool:t", type: "Tool", name: "T" }];
    const toTool = { entities, relations: [{ from_entity: "person:p", type: "WORKS_AT", to_entity: "tool:t" }] };
    expect(check(WRITE_SPEC, toTool).at(-1)?.message).toBe(
      "relation person:p -WORKS_AT-> tool:t to entity tool:t is not one of ['Company']",
    );
    const strict = open({ schema: WRITE_SPEC, schema_mode: "strict" });
    await strict.insert.facts({ entities }, { schema_mode: "off" });
    await expect(strict.relations.create("person:p", "WORKS_AT", "tool:t")).rejects.toThrow(
      "to entity tool:t is not one of ['Company']",
    );
  });

  it("reports undeclared properties of closed types and names the closest type to an unknown one", async () => {
    const graph = open({ schema: CLOSED_SPEC });
    const result = await graph.insert.facts({
      entities: [
        { type: "Person", name: "Ann", properties: { agee: 41 } },
        { type: "Manager", name: "Bo", properties: { age: 5, team: "x", boss: "y" } },
        { type: "Note", name: "N", properties: { any: 1 } },
        { type: "Persons", name: "Cy" },
      ],
      relations: [
        { from_entity: "person:ann", type: "WORKS_AT", to_entity: "note:n", properties: { since: 1 } },
        { from_entity: "person:ann", type: "WORKS_ATT", to_entity: "note:n" },
      ],
    });
    expect(result.warnings.map((w) => w.message)).toEqual([
      "entity person:ann property 'agee' is not declared",
      "entity manager:bo property 'boss' is not declared",
      "entity persons:cy has unknown type 'Persons'; did you mean 'Person'?",
      "relation person:ann -WORKS_AT-> note:n property 'since' is not declared",
      "relation person:ann -WORKS_ATT-> note:n has unknown type 'WORKS_ATT'; did you mean 'WORKS_AT'?",
    ]);
  });

  it("lists each violation on a strict schema_violation", async () => {
    const graph = open({ schema: CLOSED_SPEC, schema_mode: "strict" });
    const error = await graph.insert
      .facts({
        entities: [
          { type: "Robot", name: "R2" },
          { type: "Person", name: "Ann", properties: { age: "old", agee: 41 } },
        ],
      })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).code).toBe("schema_violation");
    expect((error as ValidationError).violations).toEqual([
      {
        code: "unknown_entity_type",
        message: "entity robot:r2 has unknown type 'Robot'",
        item: "robot:r2",
        property: null,
        value: "Robot",
      },
      {
        code: "property_type_mismatch",
        message: "entity person:ann property 'age' should be integer",
        item: "person:ann",
        property: "age",
        value: "old",
      },
      {
        code: "undeclared_property",
        message: "entity person:ann property 'agee' is not declared",
        item: "person:ann",
        property: "agee",
        value: 41,
      },
    ]);
    expect((error as ValidationError).toJSON().violations).toEqual((error as ValidationError).violations);
    expect(new ValidationError("bad").toJSON()).not.toHaveProperty("violations");
  });

  it("names no suggestion for a very long unknown type without comparing it", () => {
    const started = performance.now();
    expect(suggestKey("a".repeat(30_000), ["b".repeat(40_000)])).toBeNull();
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("lists the violation of a strict type change and max_count conflict", async () => {
    const spec: Schema = {
      entities: [{ name: "Person" }, { name: "Company" }],
      relations: [{ type: "WORKS_AT", from: { max_count: 1 } }],
    };
    const graph = open({ schema: spec, schema_mode: "strict" });
    const { id: ann } = await graph.entities.create("Ann", "Person");
    for (const name of ["Acme", "Globex"]) await graph.entities.create(name, "Company");
    await graph.relations.create(ann, "WORKS_AT", "company:acme");
    const cases: Array<[() => Promise<unknown>, unknown[]]> = [
      [() => graph.entities.retype(ann, "Persn"), ["unknown_entity_type", ann, "Persn"]],
      [() => graph.maintenance.renameType("Person", "Persn"), ["unknown_entity_type", "Person", "Persn"]],
      [
        () => graph.relations.create(ann, "WORKS_AT", "company:globex"),
        ["contradiction", relationId(ann, "WORKS_AT", "company:globex"), 2],
      ],
    ];
    for (const [call, expected] of cases) {
      const error = await call().catch((e: unknown) => e);
      expect((error as ValidationError).violations.map((v) => [v.code, v.item, v.value])).toEqual([expected]);
    }
  });

  it("rejects entity and relation writes in strict mode before writing, ahead of a conflict", async () => {
    const graph = open({ schema: WRITE_SPEC, schema_mode: "strict" });
    await expect(graph.entities.create("R2", "Robot")).rejects.toThrow(/^entity robot:r2 has unknown type 'Robot'$/);
    expect(await graph.entities.get("robot:r2")).toBeNull();
    await expect(graph.entities.create("Jane", "Person")).rejects.toThrow(
      /^entity person:jane is missing required property 'age'$/,
    );
    await expect(graph.entities.create("Jane", "Person", { properties: { age: "old" } })).rejects.toThrow(
      /property 'age' should be integer/,
    );
    const jane = await graph.entities.create("Jane", "Person", { properties: { age: 30 } });
    await expect(graph.entities.update(jane.id, { remove_properties: ["age"] })).rejects.toThrow(
      /^entity person:jane is missing required property 'age'$/,
    );
    expect((await graph.entities.get(jane.id))?.properties).toEqual({ age: 30 });
    await expect(graph.entities.create("Jane", "Person")).rejects.toThrow("missing required property 'age'");
    await graph.entities.create("Acme", "Company");
    await expect(graph.relations.create("company:acme", "WORKS_AT", "person:jane")).rejects.toThrow(
      "from entity company:acme is not one of ['Person']",
    );
    await expect(graph.relations.create("person:jane", "LIKES", "company:acme")).rejects.toThrow(
      "has unknown type 'LIKES'",
    );
    expect((await graph.relations.list()).items).toEqual([]);
    const rel = await graph.relations.create("person:jane", "employed by", "company:acme", {
      properties: { since: 2020 },
    });
    await expect(graph.relations.update(rel.id, { set_properties: { since: "2020" } })).rejects.toThrow(
      `relation ${rel.id} property 'since' should be integer`,
    );
    expect((await graph.relations.versions(rel.id)).map((r) => r.revision)).toEqual([1]);
    await expect(
      graph.relations.create("person:jane", "WORKS_AT", "company:acme", { id: rel.id, properties: { since: "x" } }),
    ).rejects.toThrow(new RegExp(`^relation ${rel.id} property 'since' should be integer$`));
  });

  it("warns on stderr for each violation in warn mode and skips write checks in off mode", async () => {
    const { warnings } = await captureWarnings(async () => {
      const graph = open({ schema: WRITE_SPEC });
      await graph.entities.create("R2", "Robot");
      await graph.entities.update("robot:r2", { properties: { x: 1 } });
      await graph.relations.create("robot:r2", "WORKS_AT", "robot:r2");
      expect((await graph.entities.get("robot:r2"))?.properties).toEqual({ x: 1 });
    });
    expect(warnings).toEqual([
      "selfgraph: schema warning [unknown_entity_type]: entity robot:r2 has unknown type 'Robot'",
      "selfgraph: schema warning [endpoint_type_violation]: relation robot:r2 -WORKS_AT-> robot:r2 from entity robot:r2 is not one of ['Person']",
      "selfgraph: schema warning [endpoint_type_violation]: relation robot:r2 -WORKS_AT-> robot:r2 to entity robot:r2 is not one of ['Company']",
    ]);
    const off = await captureWarnings(async () => {
      const graph = open({ schema: WRITE_SPEC, schema_mode: "off" });
      await graph.entities.create("R2", "Robot");
      await graph.entities.update("robot:r2", { type: "ROBOT" });
      expect((await graph.entities.get("robot:r2"))?.type).toBe("Robot");
    });
    expect(off.warnings).toEqual([]);
  });

  it("fails or warns on an update only for violations it introduces", async () => {
    const plain = open();
    await plain.entities.create("Jane", "Person", { properties: { nick: "J" } });
    await plain.entities.create("Acme", "Company");
    const rel = await plain.relations.create("person:jane", "WORKS_AT", "company:acme", {
      properties: { since: "2020" },
    });
    const strict = open({ namespace: plain.namespace, schema: WRITE_SPEC, schema_mode: "strict" });
    const renamed = await strict.entities.update("person:jane", { name: "Janet", remove_properties: ["nick"] });
    expect([renamed.name, renamed.properties]).toEqual(["Janet", {}]);
    expect((await strict.relations.update(rel.id, { set_properties: { note: "x" } })).revision).toBe(2);
    await expect(strict.entities.update("person:jane", { properties: { age: "old" } })).rejects.toThrow(
      /^entity person:jane property 'age' should be integer$/,
    );
    const { warnings } = await captureWarnings(async () => {
      const warn = open({ namespace: plain.namespace, schema: WRITE_SPEC });
      await warn.entities.update("person:jane", { properties: { x: 1 } });
      await warn.entities.update("person:jane", { properties: { age: "old" } });
    });
    expect(warnings).toEqual([
      "selfgraph: schema warning [property_type_mismatch]: entity person:jane property 'age' should be integer",
    ]);
  });

  it("checks inheritance in strict mode for stored entities with case-variant types", async () => {
    const plain = open();
    await plain.entities.create("Ann", "employee");
    await plain.entities.create("Pat", "staff");
    await plain.entities.create("Bob", "person");
    await plain.entities.create("Beta", "company");
    await plain.entities.create("Acme", "Company");
    await plain.entities.create("R2", "Robot");

    const strict = open({ namespace: plain.namespace, schema: INHERIT_SPEC, schema_mode: "strict" });
    const workRel = await strict.relations.create("employee:ann", "WORKS_AT", "company:acme");
    expect(workRel.type).toBe("WORKS_AT");
    const inserted = await strict.insert.facts({
      relations: [{ from_entity: "staff:pat", type: "WORKS_AT", to_entity: "company:acme" }],
    });
    expect(inserted.warnings).toEqual([]);

    for (const [fromId, rtype, toId] of [
      ["company:beta", "WORKS_AT", "company:acme"],
      ["robot:r2", "WORKS_AT", "company:acme"],
      ["person:bob", "MANAGES", "employee:ann"],
    ] as const) {
      await expect(strict.relations.create(fromId, rtype, toId)).rejects.toMatchObject({
        code: "schema_violation",
      });
    }
    await expect(strict.entities.update("employee:ann", { properties: { age: "old" } })).rejects.toMatchObject({
      code: "schema_violation",
      message: expect.stringContaining("property 'age' should be integer"),
    });

    const storedRels = await strict.relations.list();
    expect(storedRels.items.map((r) => r.id).sort()).toEqual(
      [workRel.id, ...inserted.relations.map((r) => r.id)].sort(),
    );
    expect((await strict.entities.get("employee:ann"))?.properties).toEqual({});
  });

  it("drops off-schema extractions on a strict text insert but rejects them on facts insert", async () => {
    const extracted = {
      entities: [
        { type: "Person", name: "Soham", aliases: null },
        { type: "Company", name: "HydraDB", aliases: null },
        { type: "Thing", name: "Team", aliases: null },
      ],
      relations: [
        { from_name: "Soham", type: "WORKS_AT", to_name: "HydraDB", event_time: null },
        { from_name: "Team", type: "SELECTED", to_name: "HydraDB", event_time: null },
      ],
      preferences: [],
      decisions: [],
    };
    const llm: LLMClient = { generate: async ({ output }) => output.parse(extracted) };
    const graph = open({ llm, schema: SINGLE_EMPLOYER, schema_mode: "strict" });
    const res = await graph.insert.text("Soham works at HydraDB. The team selected it.");
    expect(res.entities.map((e) => e.id).sort()).toEqual(["company:hydradb", "person:soham"]);
    expect(res.relations.map((r) => r.type)).toEqual(["WORKS_AT"]);
    const dropped = res.warnings.filter((w) => w.code === "dropped_off_schema").map((w) => w.message);
    expect(dropped[0]).toBe("dropped extracted entity thing:team: entity thing:team has unknown type 'Thing'");
    expect(dropped.some((m) => m.includes("relation") && m.includes("thing:team was dropped"))).toBe(true);
    await expect(graph.insert.facts({ entities: [{ type: "Team", name: "Core" }] })).rejects.toThrow(
      "unknown type 'Team'",
    );

    const agedSchema: Schema = {
      entities: [
        { name: "Person", properties: [{ name: "age", type: "integer", required: true }] },
        { name: "Company" },
      ],
      relations: [{ type: "WORKS_AT", from: { types: ["Person"] }, to: { types: ["Company"] } }],
    };
    const agedGraph = open({ llm, schema: agedSchema, schema_mode: "strict" });
    await agedGraph.insert.facts({
      entities: [{ type: "Person", name: "Soham Gupta", aliases: ["Soham"], properties: { age: 28 } }],
    });
    const agedRes = await agedGraph.insert.text("Soham works at HydraDB. The team selected it.");
    expect(agedRes.entities.map((e) => e.id).sort()).toEqual(["company:hydradb", "person:soham-gupta"]);
    expect(agedRes.relations.map((r) => [r.from_entity, r.type])).toEqual([["person:soham-gupta", "WORKS_AT"]]);
    expect(agedRes.merges.map((m) => m.survivor_id)).toEqual(["person:soham-gupta"]);
    expect((await agedGraph.entities.get("person:soham-gupta"))?.properties).toEqual({ age: 28 });
  });

  it("checks merged properties on insert and treats null as missing for required specs", async () => {
    const spec: Schema = {
      entities: [
        { name: "Person", properties: [{ name: "age", type: "integer", required: true }] },
        { name: "Company", properties: [{ name: "note", type: "string" }] },
      ],
      relations: [
        {
          type: "WORKS_AT",
          from: { types: ["Person"] },
          to: { types: ["Company"] },
          properties: [{ name: "since", type: "integer", required: true }],
        },
        {
          type: "KNOWS",
          from: { types: ["Person"] },
          to: { types: ["Person"] },
          properties: [{ name: "since", type: "integer", required: true }],
        },
      ],
    };
    const parsed = Schema.parse(spec);
    expect(
      validateAgainstSchema(
        Extraction.parse({ entities: [{ type: "Person", name: "Jane", properties: { age: null } }] }),
        parsed,
      ).map((w) => w.code),
    ).toEqual(["missing_required_property"]);
    expect(
      validateAgainstSchema(
        Extraction.parse({ entities: [{ type: "Company", name: "Acme", properties: { note: null } }] }),
        parsed,
      ),
    ).toEqual([]);

    const strict = open({ schema: spec, schema_mode: "strict" });
    await expect(
      strict.insert.facts({ entities: [{ type: "Person", name: "Ghost", properties: { age: null } }] }),
    ).rejects.toThrow(/^entity person:ghost is missing required property 'age'$/);
    expect(await strict.entities.get("person:ghost")).toBeNull();

    const seeded = await strict.insert.facts({
      entities: [
        { type: "Person", name: "Jane", properties: { city: "NYC" } },
        { type: "Person", name: "Jane", properties: { age: 30 } },
        { type: "Company", name: "Acme" },
      ],
      relations: [
        {
          from_entity: "person:jane",
          type: "WORKS_AT",
          to_entity: "company:acme",
          properties: { since: 2020 },
        },
      ],
    });
    expect(seeded.warnings.map((w) => w.code)).toEqual(["rows_folded"]);

    const extended = await strict.insert.facts({
      entities: [{ type: "Person", name: "Jane", properties: { city: "SF" } }],
      relations: [
        {
          from_entity: "person:jane",
          type: "WORKS_AT",
          to_entity: "company:acme",
          properties: { role: "CTO" },
        },
      ],
    });
    expect(extended.warnings).toEqual([]);
    expect((await strict.entities.get("person:jane"))?.properties).toEqual({ age: 30, city: "SF" });
    const [rel] = (await strict.relations.list({ from_entity: "person:jane" })).items;
    expect(rel?.properties).toEqual({ since: 2020, role: "CTO" });

    const warn = open({ namespace: strict.namespace, schema: spec, schema_mode: "warn" });
    expect(
      (
        await warn.insert.facts({
          entities: [{ type: "Person", name: "Jane" }],
          relations: [{ from_entity: "person:jane", type: "WORKS_AT", to_entity: "company:acme" }],
        })
      ).warnings,
    ).toEqual([]);

    await expect(
      strict.insert.facts({ entities: [{ type: "Person", name: "Jane", properties: { age: null } }] }),
    ).rejects.toThrow(/^entity person:jane is missing required property 'age'$/);
    await expect(
      strict.insert.facts({
        relations: [
          {
            from_entity: "person:jane",
            type: "WORKS_AT",
            to_entity: "company:acme",
            properties: { since: null },
          },
        ],
      }),
    ).rejects.toThrow("missing required property 'since'");
    expect((await strict.entities.get("person:jane"))?.properties).toEqual({ age: 30, city: "SF" });
    expect((await strict.relations.get(rel!.id))?.properties).toEqual({ since: 2020, role: "CTO" });

    const foldedRel = await strict.insert.facts({
      entities: [{ type: "Person", name: "Jane Doe", aliases: ["Janie"], properties: { age: 35 } }],
      relations: [
        {
          from_entity: "person:jane",
          type: "KNOWS",
          to_entity: "person:jane-doe",
          properties: { role: "mentor" },
        },
        {
          from_entity: "person:jane",
          type: "KNOWS",
          to_entity: "person:jane-doe",
          properties: { since: 2021 },
        },
      ],
    });
    expect(foldedRel.warnings.map((w) => w.code)).toEqual(["rows_folded"]);
    expect(foldedRel.relations[0]?.properties).toEqual({ role: "mentor", since: 2021 });

    const resolvedRes = await strict.insert.facts({
      entities: [{ type: "Person", name: "Janie" }],
      relations: [
        {
          from_entity: "person:janie",
          type: "WORKS_AT",
          to_entity: "company:acme",
          properties: { since: 2022 },
        },
      ],
    });
    expect(resolvedRes.merges.map((m) => m.survivor_id)).toEqual(["person:jane-doe"]);
    expect(resolvedRes.relations.map((r) => r.from_entity)).toEqual(["person:jane-doe"]);
  });
});

describe("unknown keys and options", () => {
  const open = freshGraphs(KUZU_SPEC, "opts");

  it("rejects them on every input and options bag with the location and a close suggestion", async () => {
    const g = open();
    const facts = (relation: object) =>
      g.insert.facts({
        entities: [
          { type: "T", name: "a" },
          { type: "T", name: "b" },
        ],
        relations: [relation],
      } as never);
    const cases: Array<[() => unknown, string]> = [
      [() => asSchema({ edges: [] } as never), "unknown key 'edges' in schema; did you mean 'relations'?"],
      [
        () => new SelfGraph(new KuzuStore(":memory:"), { instructions: { entites: "x" } as never }),
        "unknown key 'entites' in instructions; did you mean 'entities'?",
      ],
      [
        () =>
          new SelfGraph(new KuzuStore(":memory:"), {
            prompts: { entities: { system: "s", user: "{text}", versoin: "1" } } as never,
          }),
        "unknown key 'versoin' in prompts.entities; did you mean 'version'?",
      ],
      [() => parseOrThrow(EntityInput, { type: "T", name: "n", zz: 1 }, "entity"), "unknown key 'zz' in entity"],
      [
        () => new SelfGraph(new KuzuStore(":memory:"), { namespce: "x" } as never),
        "unknown option 'namespce' for SelfGraph; did you mean 'namespace'?",
      ],
      [
        () => new KuzuStore(":memory:", { max_db_sise: 1 } as never),
        "unknown option 'max_db_sise' for KuzuStore; did you mean 'max_db_size'?",
      ],
      [
        () => new FalkorDBStore("localhost", 6379, { graphName: "g" } as never),
        "unknown option 'graphName' for FalkorDBStore; did you mean 'graph'?",
      ],
      [
        () => g.retrieve("x", { stratgy: "bfs" } as never),
        "unknown option 'stratgy' for retrieve; did you mean 'strategy'?",
      ],
      [
        () => g.insert.facts({}, { sourse_id: "s" } as never),
        "unknown option 'sourse_id' for insert.facts; did you mean 'source_id'?",
      ],
      [
        () => g.insert.text("x", { source: "notes" } as never),
        "unknown option 'source' for insert.text; did you mean 'source_id'?",
      ],
      [() => g.entities.create("A", "T", { evidence: [] } as never), "unknown option 'evidence' for entities.create"],
      [() => g.entities.list({ limt: 5 } as never), "unknown option 'limt' for entities.list; did you mean 'limit'?"],
      [
        () => g.entities.update("t:a", { nmae: "B" } as never),
        "unknown option 'nmae' for entities.update; did you mean 'name'?",
      ],
      [() => g.maintenance.prune({ apply: true } as never), "unknown option 'apply' for maintenance.prune"],
      [
        () => g.insert.text("Jane met Bob.", { instructions: { relatoins: "x" } as never }),
        "unknown key 'relatoins' in instructions; did you mean 'relations'?",
      ],
      [
        () => facts({ subject: "t:a", type: "R", to_entity: "t:b" }),
        "unknown key 'subject' in facts.relations[0]; did you mean 'from_entity'?",
      ],
      [
        () => facts({ from_entity: "t:a", predicate: "R", to_entity: "t:b" }),
        "unknown key 'predicate' in facts.relations[0]; did you mean 'type'?",
      ],
      [
        () => facts({ from_entity: "t:a", type: "R", object: "t:b" }),
        "unknown key 'object' in facts.relations[0]; did you mean 'to_entity'?",
      ],
      [() => g.maintenance.prune({ min_relevance: -1 }), "min_relevance must be between 0 and 1, got -1"],
    ];
    for (const [call, message] of cases) {
      const error = await Promise.resolve()
        .then(call)
        .catch((exc: unknown) => exc);
      expect(error, message).toBeInstanceOf(ValidationError);
      expect((error as Error).message.split(" (valid keys: ")[0]).toContain(message);
    }
    expect(() => parseOrThrow(Extraction, { entities: [{ type: "Person", nmae: "Jane" }] }, "facts")).toThrow(
      "(valid keys: id, type, name, aliases, external_ids, properties)",
    );
    expect(() => parseOrThrow(Extraction, { entities: [{ type: "P", name: 3 }, { type: "P" }] }, "facts")).toThrow(
      "invalid facts:\n  entities[0].name: expected string\n  entities[1].name: field required",
    );
    const d = await g.decisions.create("D", { steps: [] });
    expect(d.steps).toEqual([]);
    expect((await g.decisions.create("No steps")).steps).toEqual([]);
    expect((await g.maintenance.decay()).dry_run).toBe(true);
    await g.insert.facts({
      entities: [
        { type: "Person", name: "Ann" },
        { type: "Company", name: "Acme" },
      ],
    });
    const rel = await g.relations.create("person:ann", "WORKS_AT", "company:acme", {
      properties: { role: "lead", r: "keep_r" },
    });
    const pref = await g.preferences.create("person:ann", "employer", "company:acme", {
      properties: { role: "lead", r: "keep_r" },
    });
    const listCases: Array<[() => Promise<unknown>, string]> = [
      [
        () => g.relations.update(rel.id, { remove_properties: "role" as never }),
        "remove_properties must be a list of strings, got string",
      ],
      [
        () => g.relations.update(rel.id, { remove_properties: null as never }),
        "remove_properties must be a list of strings, got null",
      ],
      [
        () => g.preferences.update(pref.id, { remove_properties: "role" as never }),
        "remove_properties must be a list of strings, got string",
      ],
      [
        () => g.decisions.create("Bad steps", { steps: "relation:x" as never }),
        "decision steps must be a list of strings, got string",
      ],
      [
        () => g.decisions.create("Bad alts", { alternative_entities: "person:ann" as never }),
        "alternative_entities must be a list of strings, got string",
      ],
      [
        () => g.decisions.update(d.id, { steps: "relation:x" as never }),
        "decision steps must be a list of strings, got string",
      ],
      [
        () => g.decisions.update(d.id, { steps: null as never }),
        "nothing to update; null keeps the stored value of steps; list steps in clear to remove the value",
      ],
      [
        () => g.decisions.update(d.id, { alternative_entities: null as never }),
        "nothing to update; null keeps the stored value of alternative_entities; list alternative_entities in clear to remove the value",
      ],
    ];
    for (const [call, message] of listCases) {
      await expect(call()).rejects.toThrow(new ValidationError(message));
    }
    expect((await g.relations.get(rel.id))?.properties).toEqual({ role: "lead", r: "keep_r" });
    expect((await g.preferences.get(pref.id))?.properties).toEqual({ role: "lead", r: "keep_r" });
  });

  it("suggests within edit distance two and breaks ties by declared order", () => {
    expect(suggestKey("nmae", ["id", "type", "name"])).toBe("name");
    expect(suggestKey("ab", ["ax", "ay"])).toBe("ax");
    expect(suggestKey("x", ["id"])).toBeNull();
    expect(suggestKey("entity_types", ["name", "version", "entities", "relations"])).toBe("entities");
    expect(suggestKey("relationship_types", ["name", "version", "entities", "relations"])).toBe("relations");
    expect(suggestKey("nodes", ["id", "type"])).toBeNull();
    expect(suggestKey("properties", ["id", "set_properties", "remove_properties"])).toBe("set_properties");
  });
});
