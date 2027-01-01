import { ValidationError } from "./errors.js";
import { isPlainObject, pyRepr, pyStr } from "./internal/py.js";
import { ALNUM_CLASS, lower, upper } from "./internal/unicode.js";
import { asInput } from "./models.js";
import { tokenList } from "./retrieval.js";
import { type ParsedSchema, Schema } from "./schema.js";
import { spaced, stem } from "./terms.js";
import { checkOptions, typeName } from "./validate.js";

const QUOTED = /'[^']*'?/g;
const TYPE_NAMES = [
  [String.raw`bool(?:ean|8)?`, "boolean"],
  [String.raw`jsonb?`, "json"],
  [
    String.raw`(?:small|second)?date(?:time)?(?:offset|v?\d+)?|time(?:stamp)?(?:_?(?:[ln]?tz|[mnu]?s|sec|millis|micros|nanos)|\d+)?`,
    "datetime",
  ],
  [
    String.raw`(?:binary_|pls_|simple_)?u?(?:tiny|small|medium|big|huge|byte|var)?int(?:eger|\d*)|(?:big|small)?serial\d*`,
    "integer",
  ],
  [
    String.raw`(?:binary_|simple_|half_|scaled_|small|dec|b)?float\d*|(?:binary_|simple_)?double(?:_precision|\d*)|real|(?:big|small)?(?:numeric|decimal)(?:v?\d+)?|(?:small)?money|number`,
    "float",
  ],
] as const;
const TYPES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^_|\[|array|range/, "string"],
  [/(?<![a-z0-9_])(?:list|map|multiset|nested|record|row|struct|tuple|union|variant)\s*[<(]/, "string"],
  ...TYPE_NAMES.map(([names, mapped]) => [new RegExp(`(?<![a-z0-9_])(?:${names})(?![a-z0-9_])`), mapped] as const),
];
const WORD = new RegExp(`[${ALNUM_CLASS}]+`, "gu");

export interface FromTablesOptions {
  name?: string | null | undefined;
}

interface DraftRelation {
  type: string;
  from: { types: string[]; max_count: number };
  to: { types: string[] };
}

interface DraftEntity {
  name: string;
  description: unknown;
  synonyms: string[];
  properties: unknown[];
  mappings: Array<{ table: string }>;
}

/**
 * Split a table or column name into lowercase words, dropping any schema qualifier.
 *
 * @param name (string): the name, such as sales.invoice_lines or InvoiceLines.
 * @return (string[]): the words.
 */
export function words(name: string): string[] {
  return Array.from(spaced(name.slice(name.lastIndexOf(".") + 1)).matchAll(WORD), (m) => lower(m[0]));
}

/**
 * Name the entity type for a table: its words in PascalCase with the last one singular.
 *
 * @param table (string): the table name.
 * @return (string): the entity type name.
 */
function typeNameOf(table: string): string {
  const parts = words(table);
  if (!parts.length) throw new ValidationError(`tables: table name ${pyRepr(table)} has no letters or digits`);
  parts[parts.length - 1] = stem(parts[parts.length - 1]!);
  return parts
    .map((w) => {
      const [first = "", ...rest] = Array.from(w);
      return upper(first) + rest.join("");
    })
    .join("");
}

/**
 * Map a SQL column type to the nearest SelfGraph property type by whole words, ignoring quoted values.
 *
 * @param sqlType (unknown): the column type text, or null.
 * @return (string): the property type, string when nothing closer fits.
 */
function propertyType(sqlType: unknown): string {
  const text = sqlType ? pyStr(sqlType).replace(QUOTED, "").toLowerCase() : "";
  for (const [pattern, mapped] of TYPES) if (pattern.test(text)) return mapped;
  return "string";
}

/**
 * Draft a schema from relational table metadata: no rows are read and nothing is certified.
 *
 * Each table becomes an entity type named in singular PascalCase, with the table name as a synonym and a mapping to
 * the table. A column becomes a property mapped to the nearest SelfGraph type, required when it is not nullable. A
 * column that references another table becomes a relation type HAS_<COLUMN> from this table's type to the referenced
 * one, with a max_count of 1 on the from side.
 *
 * @param tables (readonly object[]): each table's name, optional description, and columns; a column holds a name and optional type, nullable, description, and references (a table name).
 * @param options (FromTablesOptions): name, the schema name.
 * @return (ParsedSchema): the draft schema.
 */
export function fromTables(tables: readonly object[], options: FromTablesOptions = {}): ParsedSchema {
  return asInput(Schema, draftTables(tables, options), "schema")!;
}

/**
 * Draft the schema fromTables returns as a plain mapping, before it is validated.
 *
 * @param tables (readonly object[]): each table's metadata, as fromTables takes it.
 * @param options (FromTablesOptions): name, the schema name.
 * @return ({ name: string | null; entities: DraftEntity[]; relations: DraftRelation[] }): the schema as a mapping, ready to validate.
 */
export function draftTables(
  tables: readonly object[],
  options: FromTablesOptions = {},
): { name: string | null; entities: DraftEntity[]; relations: DraftRelation[] } {
  checkOptions("fromTables", options, ["name"]);
  if (!Array.isArray(tables)) {
    throw new ValidationError(`tables must be a list of table mappings, got ${typeName(tables)}`);
  }
  const names = new Map<string, string>();
  const shortNames = new Map<string, string[]>();
  for (const [i, table] of tables.entries()) {
    if (!isPlainObject(table) || typeof table.name !== "string") {
      throw new ValidationError(`tables[${i}]: each table needs a name`);
    }
    names.set(table.name, typeNameOf(table.name));
    const bare = table.name.slice(table.name.lastIndexOf(".") + 1);
    const group = shortNames.get(bare) ?? [];
    if (!group.includes(table.name)) group.push(table.name);
    shortNames.set(bare, group);
  }
  const fullNames = new Set(names.keys());
  const typeNames = [...names.values()];
  for (const [tableName, etype] of names) {
    if (tableName.includes(".") && typeNames.filter((name) => name === etype).length > 1) {
      names.set(tableName, typeNameOf(tableName.replaceAll(".", "_")));
    }
  }
  for (const [tableName, etype] of [...names]) {
    const bare = tableName.slice(tableName.lastIndexOf(".") + 1);
    if (!names.has(bare)) names.set(bare, etype);
  }
  const entities: DraftEntity[] = [];
  const relations = new Map<string, DraftRelation>();
  for (const [i, table] of (tables as Array<Record<string, unknown>>).entries()) {
    const tableName = table.name as string;
    const etype = names.get(tableName)!;
    const qualified = etype === typeNameOf(tableName) ? tableName : tableName.replaceAll(".", "_");
    const properties: unknown[] = [];
    const columns = table.columns;
    if (columns != null && !Array.isArray(columns)) {
      throw new ValidationError(`tables[${i}].columns must be a list of column mappings, got ${typeName(columns)}`, {
        field: "columns",
      });
    }
    for (const [j, column] of ((columns || []) as unknown[]).entries()) {
      if (!isPlainObject(column) || typeof column.name !== "string") {
        throw new ValidationError(`tables[${i}].columns[${j}]: each column needs a name`);
      }
      const target = column.references;
      if (target != null) {
        if (typeof target === "string" && !fullNames.has(target)) {
          const matches = shortNames.get(target) ?? [];
          if (matches.length > 1) {
            throw new ValidationError(
              `tables[${i}].columns[${j}].references: ambiguous table ${pyRepr(target)}: matches ${matches.map((match) => pyRepr(match)).join(", ")}`,
            );
          }
        }
        const referenced = typeof target === "string" ? names.get(target) : undefined;
        if (referenced === undefined) {
          throw new ValidationError(`tables[${i}].columns[${j}].references: unknown table ${pyRepr(target)}`);
        }
        const own = words(column.name).filter((w) => w !== "id");
        const rtype = `HAS_${upper((own.length ? own : words(target as string)).join("_"))}`;
        let relation = relations.get(rtype);
        if (relation === undefined) {
          relation = { type: rtype, from: { types: [], max_count: 1 }, to: { types: [] } };
          relations.set(rtype, relation);
        }
        if (!relation.from.types.includes(etype)) relation.from.types.push(etype);
        if (!relation.to.types.includes(referenced)) relation.to.types.push(referenced);
        continue;
      }
      properties.push({
        name: column.name,
        type: propertyType(column.type),
        required: column.nullable === false,
        description: column.description ?? null,
      });
    }
    entities.push({
      name: etype,
      description: table.description ?? null,
      synonyms: [...new Set([words(qualified).join(" "), words(etype).join(" ")])].filter((s) => tokenList(s).length),
      properties,
      mappings: [{ table: tableName }],
    });
  }
  return { name: options.name ?? null, entities, relations: [...relations.values()] };
}
