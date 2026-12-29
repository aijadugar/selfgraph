import { version } from "../package.json";
import { ValidationError } from "./errors.js";
import { contentHash, normalizeRelType } from "./ids.js";
import { dumps } from "./internal/json.js";
import { pyRepr, utf8 } from "./internal/py.js";
import type { JsonObject } from "./models.js";
import { cleanText } from "./ops.js";
import {
  asSchema,
  checkProperties,
  entityIndex,
  lineage,
  type ParsedPropertySpec,
  type PropertyType,
  propertySpecs,
  type Schema,
} from "./schema.js";
import { requireJsonMapping } from "./validate.js";

const TYPES: Record<PropertyType, string> = {
  string: "string",
  integer: "number",
  float: "number",
  boolean: "boolean",
  datetime: "string",
  json: "Exclude<JsonValue, null>",
};
const RESERVED = [
  "Entity",
  "Exclude",
  "False",
  "JsonValue",
  "Literal",
  "NewType",
  "None",
  "NotRequired",
  "Promise",
  "PropertySpec",
  "Record",
  "Relation",
  "SelfGraph",
  "True",
  "TypedDict",
];
type Kind = "entity" | "relation";
interface GeneratedPropertySpec extends Partial<ParsedPropertySpec> {
  name: string;
  type: PropertyType;
  required: boolean;
}

/**
 * Validate the properties of a generated model.
 * @param kind (Kind): the record kind.
 * @param ref (string): the record ID or type being created.
 * @param properties (JsonObject): the properties to validate.
 * @param specs (GeneratedPropertySpec[]): the generated property declarations.
 * @param closed (boolean): also reject a property the declarations do not name, as create does.
 * @return (JsonObject): the validated properties.
 */
export function checkGeneratedProperties(
  kind: Kind,
  ref: string,
  properties: JsonObject,
  specs: readonly GeneratedPropertySpec[],
  closed = false,
): JsonObject {
  requireJsonMapping("properties", properties);
  const checked = properties ?? {};
  const problems = checkProperties(kind, ref, checked, specs).map((warning) => warning.message);
  if (closed) {
    const declared = new Set(specs.map((spec) => spec.name));
    for (const key of Object.keys(checked)) {
      if (!declared.has(key)) problems.push(`${kind} ${ref} has undeclared property ${pyRepr(key)}`);
    }
  }
  if (problems.length) throw new ValidationError(problems.join("; "), { code: "schema_violation" });
  return checked;
}

function allocateSymbol(name: string, used: Set<string>): string {
  const words = name.match(/[A-Za-z0-9]+/g) ?? [];
  let base = words.length
    ? words
        .map(
          (word) =>
            word[0]!.toUpperCase() + (word === word.toUpperCase() ? word.slice(1).toLowerCase() : word.slice(1)),
        )
        .join("")
    : [...name].map((char) => `U${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`).join("");
  if (!words.length || /^[0-9]/.test(base)) base = `Type${base}`;
  let symbol = base;
  const taken = (candidate: string) => [candidate, `${candidate}Properties`, `${candidate}Id`].some((n) => used.has(n));
  for (let suffix = 2; taken(symbol); suffix++) symbol = `${base}${suffix}`;
  for (const reserved of [symbol, `${symbol}Properties`, `${symbol}Id`]) used.add(reserved);
  return symbol;
}

function endType(types: readonly string[], ids: ReadonlyMap<string, string>): string {
  if (!types.length || types.some((type) => !ids.has(type))) return "string";
  return [...new Set(types.map((type) => ids.get(type)!))].join(" | ");
}

function render(
  symbol: string,
  name: string,
  kind: Kind,
  specs: readonly ParsedPropertySpec[],
  ends: readonly [string, string],
): string {
  const storedType = JSON.stringify(name);
  const props = `${symbol}Properties`;
  const fields = specs.map((spec) => {
    const key = JSON.stringify(spec.name);
    return spec.required ? `  ${key}: ${TYPES[spec.type]};` : `  ${key}?: ${TYPES[spec.type]} | null;`;
  });
  const properties = fields.length ? `{\n${fields.join("\n")}\n}` : "Record<string, never>";
  const declarations = specs.map(({ description, ...spec }) => `  ${JSON.stringify(spec)},`);
  const propertySpecs = declarations.length ? `[\n${declarations.join("\n")}\n]` : "[]";
  const optional = specs.some((spec) => spec.required) ? "" : " = {}";
  const entity = kind === "entity";
  const resource = entity ? "entities" : "relations";
  const idType = entity ? `${symbol}Id` : "string";
  const identity = entity ? "  name: string;" : `  from_entity: ${ends[0]};\n  to_entity: ${ends[1]};`;
  const args = entity ? "name: string" : `from_entity: ${ends[0]}, to_entity: ${ends[1]}`;
  const createArgs = entity ? `name, ${storedType}` : `from_entity, ${storedType}, to_entity`;
  const sides = (["from_entity", "to_entity"] as const).map((side, i) =>
    ends[i] === "string" ? `${side}: value.${side}` : `${side}: value.${side} as ${ends[i]}`,
  );
  const id = entity ? `value.id as ${idType}` : "value.id";
  const readFields = entity ? "name: value.name" : sides.join(", ");
  return `export type ${props} = ${properties};
const _${symbol}Specs = ${propertySpecs} as const;

export interface ${symbol} {
  id: ${idType};
  type: ${storedType};
${identity}
  properties: ${props};
}

export const ${symbol} = {
  async create(graph: SelfGraph, ${args}, properties: ${props}${optional}): Promise<${symbol}> {
    const checked = checkGeneratedProperties("${kind}", ${storedType}, properties, _${symbol}Specs, true);
    const value = await graph.${resource}.create(${createArgs}, { properties: checked });
    return { id: ${id}, type: ${storedType}, ${readFields}, properties: value.properties as ${props} };
  },
  async get(graph: SelfGraph, id: string): Promise<${symbol} | null> {
    const value = await graph.${resource}.get(id);
    if (value === null || value.type !== ${storedType}) return null;
    const checked = checkGeneratedProperties("${kind}", id, value.properties, _${symbol}Specs);
    return { id: ${id}, type: ${storedType}, ${readFields}, properties: checked as ${props} };
  },
};`;
}

/**
 * Generate an importable TypeScript module from a declared schema, headed by the version and schema it came from.
 * @param schema (Schema): the schema or its JSON mapping.
 * @return (string): the TypeScript source, with a trailing newline.
 */
export function generateSchemaTypes(schema: Schema): string {
  const parsed = asSchema(schema);
  if (parsed === null)
    throw new ValidationError("schema codegen needs a schema", { code: "schema_required", field: "schema" });
  const index = entityIndex(parsed);
  const used = new Set(RESERVED);
  const symbols = new Map(parsed.entities.map((entity) => [entity.name, allocateSymbol(entity.name, used)]));
  const relSymbols = parsed.relations.map((relation) => allocateSymbol(relation.type, used));
  const ids = new Map([...symbols].map(([name, symbol]) => [name, `${symbol}Id`]));
  const depth = (entity: Parameters<typeof lineage>[0]) => [...lineage(entity, index)].length;
  const idTypes = [...parsed.entities]
    .sort((a, b) => depth(a) - depth(b))
    .map((entity) => {
      const base = entity.parent == null ? "string" : ids.get(entity.parent)!;
      return `export type ${ids.get(entity.name)} = ${base} & { readonly ${JSON.stringify(`selfgraph:${cleanText(entity.name)}`)}: true };`;
    });
  const blocks = [
    ...parsed.entities.map((entity) => ({
      symbol: symbols.get(entity.name)!,
      storedType: cleanText(entity.name),
      kind: "entity" as const,
      specs: propertySpecs(entity, index),
      ends: ["string", "string"] as const,
    })),
    ...parsed.relations.map((relation, i) => ({
      symbol: relSymbols[i]!,
      storedType: normalizeRelType(relation.type),
      kind: "relation" as const,
      specs: relation.properties,
      ends: [endType(relation.from.types, ids), endType(relation.to.types, ids)] as const,
    })),
  ];
  const types = ["type SelfGraph"];
  if (blocks.some(({ specs }) => specs.some((spec) => spec.type === "json"))) types.push("type JsonValue");
  const models = blocks.map(({ symbol, storedType, kind, specs, ends }) =>
    render(symbol, storedType, kind, specs, ends),
  );
  const digest = contentHash(utf8(dumps(parsed)));
  const header =
    `// Generated by selfgraph ${version} schema codegen from schema ${digest}. Do not edit:\n` +
    "// `selfgraph schema codegen SCHEMA --check FILE` fails when this file is out of date.";
  if (!models.length) return `${header}\nexport {};\n`;
  const imports = `${header}\nimport { checkGeneratedProperties, ${types.join(", ")} } from "@hydradb/selfgraph";`;
  return `${[imports, ...(idTypes.length ? [idTypes.join("\n")] : []), ...models].join("\n\n")}\n`;
}
