import { expect, it } from "vitest";

import { HINTS } from "../src/errors.js";
import { entityId, normalizeRelType } from "../src/ids.js";
import { fromTables, KuzuStore, SelfGraph, ValidationError } from "../src/index.js";
import { parseOrThrow } from "../src/models.js";
import { Schema } from "../src/schema.js";
import { IRREGULAR, stem } from "../src/terms.js";
import { tempKuzu } from "./helpers.js";

it("306 rejects schema relation types that normalize to empty", async () => {
  await using graph = new SelfGraph(new KuzuStore(tempKuzu("schema-306-"), { buffer_pool_size: 128 << 20 }));
  await graph.initialize();
  expect((await graph.entities.list()).items).toEqual([]);
  for (const value of ["!!!", "___", " - / ", "💥"]) {
    let normalized: ValidationError | undefined;
    try {
      normalizeRelType(value);
    } catch (err) {
      normalized = err as ValidationError;
    }
    expect(normalized).toBeInstanceOf(ValidationError);
    expect(() => parseOrThrow(Schema, { relations: [{ type: value }] }, "schema")).toThrowError(
      expect.objectContaining({
        message: normalized!.message,
        code: "invalid_argument",
        field: "relations[0].type",
        hint: HINTS.invalid_argument,
      }),
    );
  }
  expect(parseOrThrow(Schema, { relations: [{ type: "works at" }] }, "schema").relations[0]!.type).toBe("works at");
});

it("307 rejects a non-list columns value", () => {
  for (const [value, name] of [
    [5, "number"],
    [true, "boolean"],
    [1.5, "number"],
    ["abc", "string"],
  ] as const) {
    let err: ValidationError | undefined;
    try {
      fromTables([{ name: "orders", columns: value as never }]);
    } catch (exc) {
      err = exc as ValidationError;
    }
    expect(err).toBeInstanceOf(ValidationError);
    expect([err?.code, err?.field]).toEqual(["invalid_argument", "columns"]);
    expect(err?.message).toBe(`tables[0].columns must be a list of column mappings, got ${name}`);
  }
});

it("1531 ignores type words inside quoted values", () => {
  const types = [
    ["enum('created','updated')", "string"],
    ["set('point','int')", "string"],
    ["ENUM('it''s a date','x')", "string"],
    ["enum('created','upda", "string"],
    ["date default 'json'", "datetime"],
    ["int unsigned", "integer"],
  ];
  const columns = types.map(([type], i) => ({ name: `c${i}`, type }));
  const schema = fromTables([{ name: "orders", columns }]);
  expect(schema.entities[0]!.properties.map((prop) => prop.type)).toEqual(types.map(([, mapped]) => mapped));
});

it("leaves out a table synonym of only stopwords", () => {
  const schema = fromTables(["it", "the_orders"].map((name) => ({ name, columns: [{ name: "id" }] })));
  expect(schema.entities.map((e) => [e.name, e.synonyms, e.mappings[0]!.table])).toEqual([
    ["It", [], "it"],
    ["TheOrder", ["the orders", "the order"], "the_orders"],
  ]);
});

it("2004 names irregular plurals in the singular", () => {
  const tables = ["People", "children", "app.indices", "matrices", "orders"].map((name) => ({ name }));
  expect(fromTables(tables).entities.map((e) => e.name)).toEqual(["Person", "Child", "Index", "Matrix", "Order"]);
});

it("gives every form of an irregular plural one stem", () => {
  for (const [plural, singular] of IRREGULAR) {
    const words = [plural, `${plural}s`, singular, `${singular}s`];
    expect(words.map((word) => [word, stem(word)])).toEqual(words.map((word) => [word, singular]));
  }
});

it("1606 reads type names as whole words", () => {
  const types = [
    ["update_kind", "string"],
    ["candidate_state", "string"],
    ["realm_status", "string"],
    ["app.lifetime_tier", "string"],
    ["boolean_like", "string"],
    ["jsonpath", "string"],
    ["serialized_form", "string"],
    ["NUMBER(10,2)", "float"],
    ["smallmoney", "float"],
    ["double precision", "float"],
    ["BINARY_DOUBLE", "float"],
    ["BIGNUMERIC", "float"],
    ["float8", "float"],
    ["bigserial", "integer"],
    ["pls_integer", "integer"],
    ["Nullable(Int32)", "integer"],
    ["timestamp with time zone", "datetime"],
    ["TIMESTAMP_NTZ(9)", "datetime"],
    ["timestamptz", "datetime"],
    ["datetime2(7)", "datetime"],
    ["datetimeoffset", "datetime"],
    ["smalldatetime", "datetime"],
    ["DateTime64(3)", "datetime"],
    ["jsonb", "json"],
    ["bool", "boolean"],
    ["DECFLOAT(16)", "float"],
    ["SMALLFLOAT", "float"],
    ["half_float", "float"],
    ["BFLOAT16", "float"],
    ["DOUBLE_PRECISION", "float"],
    ["DECIMALV3(9,2)", "float"],
    ["SMALLDECIMAL", "float"],
    ["SIMPLE_INTEGER", "integer"],
    ["TIMESTAMP_MICROS", "datetime"],
    ["DATETIMEV2(3)", "datetime"],
    ["SECONDDATE", "datetime"],
    ["bool8", "boolean"],
  ];
  const columns = types.map(([type], i) => ({ name: `c${i}`, type }));
  const schema = fromTables([{ name: "orders", columns }]);
  expect(schema.entities[0]!.properties.map((prop, i) => [types[i]![0], prop.type])).toEqual(types);
});

it("309 distinguishes schema-qualified table names", async () => {
  const schema = fromTables([
    { name: "sales.users", columns: [{ name: "support_id", references: "support.users" }] },
    { name: "support.users", columns: [{ name: "sales_id", references: "sales.users" }] },
    { name: "sales.orders", columns: [{ name: "user_id", references: "sales.users" }] },
  ]);
  expect(schema.entities.map((entity) => entity.name)).toEqual(["SalesUser", "SupportUser", "Order"]);
  expect(schema.entities.map((entity) => entity.mappings[0]!.table)).toEqual([
    "sales.users",
    "support.users",
    "sales.orders",
  ]);
  expect(schema.relations.map((rel) => [rel.from.types, rel.to.types])).toEqual([
    [["SalesUser"], ["SupportUser"]],
    [["SupportUser"], ["SalesUser"]],
    [["Order"], ["SalesUser"]],
  ]);
  await using graph = new SelfGraph(new KuzuStore(tempKuzu("schema-309-"), { buffer_pool_size: 128 << 20 }), {
    schema,
    schema_mode: "strict",
  });
  const result = await graph.insert.facts({
    entities: schema.entities.slice(0, 2).map((entity) => ({ type: entity.name, name: "Ann" })),
    relations: [
      { from_entity: entityId("SalesUser", "Ann"), type: "HAS_SUPPORT", to_entity: entityId("SupportUser", "Ann") },
    ],
  });
  expect(result.warnings).toEqual([]);
  expect((await graph.entities.list()).items).toHaveLength(2);
  expect((await graph.relations.list()).items).toHaveLength(1);
});
it("656 rejects an ambiguous short reference", () => {
  const sales = { name: "sales.orders" };
  const archive = { name: "archive.orders" };
  const items = { name: "reporting.line_items", columns: [{ name: "order_id", references: "orders" }] };
  for (const [tables, matches] of [
    [[sales, archive, items], "'sales.orders', 'archive.orders'"],
    [[archive, sales, items], "'archive.orders', 'sales.orders'"],
  ] as const) {
    let err: ValidationError | undefined;
    try {
      fromTables(tables);
    } catch (exc) {
      err = exc as ValidationError;
    }
    expect(err).toBeInstanceOf(ValidationError);
    expect([err?.code, err?.field]).toEqual(["invalid_argument", undefined]);
    expect(err?.message).toBe(`tables[2].columns[0].references: ambiguous table 'orders': matches ${matches}`);
  }
  const qualified = { name: "reporting.line_items", columns: [{ name: "order_id", references: "sales.orders" }] };
  for (const tables of [
    [sales, archive, qualified],
    [archive, sales, qualified],
  ]) {
    expect(fromTables(tables).relations[0]!.to.types).toEqual(["SalesOrder"]);
  }
  expect(fromTables([sales, items]).relations[0]!.to.types).toEqual(["Order"]);
  expect(fromTables([{ name: "orders" }, sales, items]).relations[0]!.to.types).toEqual(["Order"]);
  expect(fromTables([sales, { name: "orders" }, items]).relations[0]!.to.types).toEqual(["Order"]);
  let dupErr: ValidationError | undefined;
  try {
    fromTables([sales, sales, archive, items]);
  } catch (exc) {
    dupErr = exc as ValidationError;
  }
  expect(dupErr).toBeInstanceOf(ValidationError);
  expect(dupErr?.message).toBe(
    "tables[3].columns[0].references: ambiguous table 'orders': matches 'sales.orders', 'archive.orders'",
  );
  let err: ValidationError | undefined;
  try {
    fromTables([{ name: "orders", columns: [{ name: "customer_id", references: "customers" }] }]);
  } catch (exc) {
    err = exc as ValidationError;
  }
  expect(err).toBeInstanceOf(ValidationError);
  expect(err?.message).toBe("tables[0].columns[0].references: unknown table 'customers'");
});
