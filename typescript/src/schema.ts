import { z } from "zod";
import { ValidationError } from "./errors.js";
import { canonicalId, entityId, normalizeRelType, relationId, slug } from "./ids.js";
import { casefold } from "./internal/casefold.js";
import { matchesPattern, patternAtoms } from "./internal/pattern.js";
import { comparePy, deepEqual, pyRepr, pyStrip } from "./internal/py.js";
import { L_ENTITY } from "./labels.js";
import {
  asInput,
  type DeepReadonly,
  type Entity,
  type InsertWarning,
  insertWarning,
  type JsonObject,
  type JsonValue,
  type LintIssue,
  optInt,
  optString,
  type ParsedExtraction,
  type Relation,
  type SchemaViolation,
} from "./models.js";
import {
  cleanText,
  currentRelations,
  dedupList,
  getEntity,
  mergeProps,
  nodesById,
  type RelationCap,
  relationOf,
} from "./ops.js";
import type { GraphPrimitives } from "./protocols.js";
import { tokenList } from "./retrieval.js";
import { decodeEntity } from "./serde.js";
import { didYouMean, parseTime, suggestKey } from "./validate.js";

const PropertyTypeSchema = z.enum(["string", "integer", "float", "boolean", "datetime", "json"]);
export type PropertyType = z.infer<typeof PropertyTypeSchema>;
export const SCHEMA_MODES = ["off", "warn", "strict"] as const;
export type SchemaMode = (typeof SCHEMA_MODES)[number];
export const CONTRADICTION_MODES = ["off", "warn", "supersede", "llm"] as const;
export type ContradictionMode = (typeof CONTRADICTION_MODES)[number];

const schemaName = z.string().transform((value, ctx) => {
  if (!value || !pyStrip(value)) {
    ctx.addIssue({ code: "custom", message: `Must be a non-empty string, got ${pyRepr(value)}` });
    return z.NEVER;
  }
  return value;
});

const optBound = z
  .number()
  .nullish()
  .transform((value) => (value == null ? undefined : value + 0));

export const PropertySpec = z.strictObject({
  name: schemaName,
  type: PropertyTypeSchema.default("string"),
  required: z.boolean().default(false),
  description: optString,
  enum: z
    .array(z.string())
    .readonly()
    .nullish()
    .transform((value) => value ?? undefined),
  minimum: optBound,
  maximum: optBound,
  pattern: z
    .string()
    .nullish()
    .transform((value) => value ?? undefined),
});

export const TermMapping = z.strictObject({
  source: optString,
  table: optString,
  column: optString,
});

export const Definition = z.strictObject({
  name: z.string(),
  expression: z.string(),
  description: optString,
  synonyms: z.array(z.string()).default([]),
  certified: z.boolean().default(false),
});

export const EntityType = z.strictObject({
  name: schemaName,
  description: optString,
  aliases: z.array(z.string()).default([]),
  synonyms: z.array(z.string()).default([]),
  properties: z.array(PropertySpec).default([]),
  parent: optString,
  mappings: z.array(TermMapping).default([]),
  definitions: z.array(Definition).default([]),
  certified: z.boolean().default(false),
  closed: z
    .boolean()
    .optional()
    .transform((value) => value || undefined),
});

export const RelationEndpoint = z.strictObject({
  types: z.array(z.string()).default([]),
  min_count: optInt,
  max_count: optInt,
});

/**
 * Read the source endpoint, including when schema consistency runs after a count error.
 * @param relation (object): the relation with either spelling of its source endpoint.
 * @return (ParsedEndpoint): the source endpoint or an unconstrained one.
 */
function sourceEndpoint(relation: {
  from?: ParsedEndpoint | undefined;
  from_?: ParsedEndpoint | undefined;
}): ParsedEndpoint {
  return relation.from ?? relation.from_ ?? { types: [], min_count: null, max_count: null };
}

export const RelationType = z.strictObject({
  type: schemaName,
  description: optString,
  aliases: z.array(z.string()).default([]),
  synonyms: z.array(z.string()).default([]),
  certified: z.boolean().default(false),
  from: RelationEndpoint.default({ types: [], min_count: null, max_count: null }),
  to: RelationEndpoint.default({ types: [], min_count: null, max_count: null }),
  properties: z.array(PropertySpec).default([]),
  closed: z
    .boolean()
    .optional()
    .transform((value) => value || undefined),
});

const SchemaRelationType = RelationType.extend({
  from: RelationEndpoint.optional(),
  from_: RelationEndpoint.optional(),
})
  .superRefine(({ from, from_ }, ctx) => {
    if (from !== undefined && from_ !== undefined) {
      ctx.addIssue({ code: "custom", path: ["from_"], message: "extra inputs are not permitted" });
    }
  })
  .transform(({ from, from_, to, properties, ...relation }) => ({
    ...relation,
    from: sourceEndpoint({ from, from_ }),
    to,
    properties,
  }));

const SchemaObject = z.strictObject({
  name: optString,
  version: optString,
  entities: z.array(EntityType).default([]),
  relations: z.array(SchemaRelationType).default([]),
});

export const Schema = SchemaObject.superRefine((schema, ctx) => {
  const problem = schemaProblem(schema);
  if (problem !== null) ctx.addIssue({ code: "custom", path: problem[0], message: problem[1] });
});

export type Schema = DeepReadonly<z.input<typeof Schema>>;
export type ParsedSchema = z.output<typeof Schema>;
type ParsedEntityType = z.output<typeof EntityType>;
type ParsedRelationType = z.output<typeof RelationType>;
export type ParsedPropertySpec = z.output<typeof PropertySpec>;
type ParsedEndpoint = z.output<typeof RelationEndpoint>;

const entityRef = (ent: { id: string | null; type: string; name: string }): string =>
  ent.id || entityId(ent.type, ent.name);

export interface SchemaSubject {
  entities: ReadonlyArray<{ id: string | null; type: string; name: string; properties: JsonObject }>;
  relations: ReadonlyArray<{
    id: string | null;
    from_entity: string;
    type: string;
    to_entity: string;
    properties: JsonObject;
  }>;
}

interface SchemaCheckOptions {
  graphTypes?: ReadonlyMap<string, string>;
  cardinality?: boolean;
  maxCount?: boolean;
}

/**
 * Coerce a schema argument: a parsed schema passes through, an object is validated, null stays null.
 *
 * @param value (Schema | ParsedSchema | null | undefined): the schema argument.
 * @return (ParsedSchema | null): the parsed schema, or null.
 */
export function asSchema(value: Schema | ParsedSchema | null | undefined): ParsedSchema | null {
  return asInput(Schema, value, "schema");
}

/**
 * Reject a mode name outside its allowed set.
 *
 * @param field (string): the option name, for the error.
 * @param mode (unknown): the mode.
 * @param modes (readonly string[]): the allowed modes, in the order the error lists them.
 */
export function requireMode(field: string, mode: unknown, modes: readonly string[]): void {
  if (!(modes as readonly unknown[]).includes(mode)) {
    throw new ValidationError(`${field} must be one of ${modes.join(", ")}, got ${pyRepr(mode)}`, { field });
  }
}

/**
 * Reject a schema mode other than off, warn, or strict.
 *
 * @param mode (unknown): the schema mode.
 */
export function requireSchemaMode(mode: unknown): void {
  requireMode("schema_mode", mode, SCHEMA_MODES);
}

/**
 * Reject strict schema mode when no schema is set, since there is nothing to be strict about.
 *
 * @param mode (unknown): the schema mode.
 * @param schema (unknown): the schema, a schema source, or null.
 */
export function requireSchemaForMode(mode: unknown, schema: unknown): void {
  if (mode === "strict" && schema == null)
    throw new ValidationError("schema_mode 'strict' needs a schema", { code: "schema_required" });
}

/**
 * Split a dotted numeric schema version into its parts without leading zeros.
 *
 * @param version (unknown): the version.
 * @return (string[] | null): the parts, or null when the version is not dotted digits.
 */
function versionParts(version: unknown): string[] | null {
  if (typeof version !== "string") return null;
  const parts = version.split(".");
  if (!parts.every((p) => /^[0-9]+$/.test(p))) return null;
  return parts.map((p) => p.replace(/^0+/, "") || "0");
}

/**
 * Tell whether a dotted numeric version is lower than another, missing parts counting as zero.
 *
 * @param version (unknown): the version to test.
 * @param than (unknown): the version to compare against.
 * @return (boolean): true when both are dotted digits and the first is lower.
 */
function olderVersion(version: unknown, than: unknown): boolean {
  const a = versionParts(version);
  const b = versionParts(than);
  if (a === null || b === null) return false;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? "0";
    const y = b[i] ?? "0";
    if (x !== y) return x.length !== y.length ? x.length < y.length : x < y;
  }
  return false;
}

/**
 * Describe a stored schema whose version is higher than the graph's, or return null when it is not.
 *
 * @param ns (string): the namespace.
 * @param schema (ParsedSchema): the graph's schema.
 * @param stored (JsonObject | null): the stored schema document, or null.
 * @return (string | null): the description, or null when the graph's version is not lower.
 */
export function outdatedSchema(ns: string, schema: ParsedSchema, stored: JsonObject | null): string | null {
  const newer = stored?.version;
  if (!olderVersion(schema.version, newer)) return null;
  return `namespace ${pyRepr(ns)} stores schema version ${pyRepr(newer)}, newer than this graph's schema version ${pyRepr(schema.version)}`;
}

/**
 * Name what differs between a stored schema and a new one: name, version, types, and their properties.
 *
 * @param stored (ParsedSchema): the stored schema.
 * @param schema (ParsedSchema): the new schema.
 * @return (string): the differences joined with "; ", or "" when only the order differs.
 */
export function schemaChanges(stored: ParsedSchema, schema: ParsedSchema): string {
  const parts: string[] = [];
  for (const key of ["name", "version"] as const) {
    const [old, next] = [stored[key] ?? null, schema[key] ?? null];
    if (old !== next) parts.push(`${key} ${pyRepr(old)} -> ${pyRepr(next)}`);
  }
  const sections: Array<[string, Map<string, Record<string, unknown>>, Map<string, Record<string, unknown>>]> = [
    ["entity type", new Map(stored.entities.map((t) => [t.name, t])), new Map(schema.entities.map((t) => [t.name, t]))],
    [
      "relation type",
      new Map(stored.relations.map((t) => [normalizeRelType(t.type), t])),
      new Map(schema.relations.map((t) => [normalizeRelType(t.type), t])),
    ],
  ];
  const changed = (what: string, names: string[]): string[] => (names.length ? [`${what} ${pyRepr(names)}`] : []);
  for (const [label, olds, news] of sections) {
    parts.push(
      ...changed(
        `${label}s added`,
        [...news.keys()].filter((k) => !olds.has(k)),
      ),
      ...changed(
        `${label}s removed`,
        [...olds.keys()].filter((k) => !news.has(k)),
      ),
    );
    for (const [key, next] of news) {
      const old = olds.get(key);
      if (old === undefined || deepEqual(old, next)) continue;
      const byName = (t: Record<string, unknown>) =>
        new Map((t.properties as ParsedPropertySpec[]).map((p) => [p.name, p] as const));
      const [oldProps, newProps] = [byName(old), byName(next)];
      const details = [
        ...changed(
          "properties added",
          [...newProps.keys()].filter((k) => !oldProps.has(k)),
        ),
        ...changed(
          "properties removed",
          [...oldProps.keys()].filter((k) => !newProps.has(k)),
        ),
        ...changed(
          "properties changed",
          [...newProps.keys()].filter((k) => oldProps.has(k) && !deepEqual(oldProps.get(k), newProps.get(k))),
        ),
        ...changed(
          "fields changed",
          [...new Set([...Object.keys(old), ...Object.keys(next)])]
            .filter((k) => k !== "properties" && !deepEqual(old[k], next[k]))
            .sort(),
        ),
      ];
      if (details.length) parts.push(`${label} ${pyRepr(key)}: ${details.join(", ")}`);
    }
  }
  return parts.join("; ");
}

/**
 * Refuse to replace a namespace's stored schema with one of a lower version.
 *
 * @param ns (string): the namespace.
 * @param schema (ParsedSchema): the graph's schema.
 * @param stored (JsonObject | null): the stored schema document, or null.
 */
export function requireSchemaNotOlder(ns: string, schema: ParsedSchema, stored: JsonObject | null): void {
  const outdated = outdatedSchema(ns, schema, stored);
  if (outdated !== null) {
    throw new ValidationError(`${outdated}; the stored schema was not replaced`, {
      code: "schema_outdated",
      field: "schema",
    });
  }
}

/**
 * Reject a contradiction mode other than off, warn, supersede, or llm.
 *
 * @param mode (unknown): the contradiction mode.
 */
export function requireContradictionMode(mode: unknown): void {
  requireMode("contradiction", mode, CONTRADICTION_MODES);
}

/**
 * Collect the max_count limits a contradiction check enforces, keyed by normalized relation type and alias.
 *
 * @param schema (ParsedSchema | null): the active schema.
 * @return (Map<string, RelationCap>): each constrained type's canonical type, stored type names, and limits.
 */
export function contradictionCaps(schema: ParsedSchema | null): Map<string, RelationCap> {
  const caps = new Map<string, RelationCap>();
  for (const relation of schema?.relations ?? []) {
    const limits: Array<[string, number]> = [];
    for (const side of ["from", "to"] as const) {
      const max = relation[side].max_count;
      if (max !== null) limits.push([side, max]);
    }
    const canonical = normalizeRelType(relation.type);
    const names = [...new Set([canonical, ...relation.aliases.map(normalizeRelType)])];
    for (const name of names) {
      if (limits.length) caps.set(name, { canonical, types: names, limits });
      else caps.delete(name);
    }
  }
  return caps;
}

/**
 * Map each entity type name and alias to its type.
 *
 * @param schema (ParsedSchema): the schema.
 * @return (Map<string, ParsedEntityType>): name and alias to type.
 */
export function entityIndex(schema: ParsedSchema): Map<string, ParsedEntityType> {
  const index = new Map<string, ParsedEntityType>();
  for (const entity of schema.entities) {
    index.set(entity.name, entity);
    for (const alias of entity.aliases) index.set(alias, entity);
  }
  return index;
}

const RULE_TYPES = [
  ["enum", ["string"]],
  ["minimum", ["integer", "float"]],
  ["maximum", ["integer", "float"]],
  ["pattern", ["string"]],
] as const;

/**
 * Fill the value rules a property leaves unset with those of the same property on a parent type.
 *
 * @param spec (ParsedPropertySpec): the property.
 * @param parent (ParsedPropertySpec | undefined): the parent type's property of that name, if any.
 * @return (ParsedPropertySpec): the property with every rule that applies to it.
 */
function inheritRules(spec: ParsedPropertySpec, parent: ParsedPropertySpec | undefined): ParsedPropertySpec {
  if (parent === undefined) return spec;
  return {
    ...spec,
    enum: spec.enum ?? parent.enum,
    minimum: spec.minimum ?? parent.minimum,
    maximum: spec.maximum ?? parent.maximum,
    pattern: spec.pattern ?? parent.pattern,
  };
}

/**
 * Find a value rule its property's type cannot have, or that no value or no SDK can apply.
 *
 * @param path (Array<string | number>): the property's location.
 * @param declared (ParsedPropertySpec): the property as declared.
 * @param inherited (ParsedPropertySpec | undefined): the parent type's property of that name, if any.
 * @return ([Array<string | number>, string] | null): the path and message of the first problem, or null.
 */
function ruleProblem(
  path: Array<string | number>,
  declared: ParsedPropertySpec,
  inherited: ParsedPropertySpec | undefined,
): [Array<string | number>, string] | null {
  for (const [field, types] of RULE_TYPES) {
    const value = declared[field];
    if (value === undefined) continue;
    if (!(types as readonly string[]).includes(declared.type)) {
      const wanted = types.map((t) => pyRepr(t)).join(" or ");
      return [[...path, field], `needs a property of type ${wanted}, got ${pyRepr(declared.type)}`];
    }
    if (Array.isArray(value) && !value.length) return [[...path, field], "must list at least one value"];
    if (typeof value === "string" && patternAtoms(value) === null) {
      return [
        [...path, field],
        `unsupported pattern ${pyRepr(value)}; it matches the whole value and takes characters, ., \\d, \\w, [...] classes, and the repeats *, +, ?, {n}, {n,}, and {n,m}, in at most 100 parts`,
      ];
    }
    if (typeof value === "number" && Math.abs(value) > Number.MAX_SAFE_INTEGER) {
      const limit = value > 0 ? `<= ${Number.MAX_SAFE_INTEGER}` : `>= ${-Number.MAX_SAFE_INTEGER}`;
      return [[...path, field], `must be ${limit}`];
    }
  }
  const { minimum, maximum } = inheritRules(declared, inherited);
  if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
    return [path, `minimum ${pyRepr(minimum)} is greater than maximum ${pyRepr(maximum)}`];
  }
  return null;
}

/**
 * Find a property declared twice, declared with another type than its parent type gives it, or with a bad rule.
 *
 * @param path (Array<string | number>): the type's location.
 * @param specs (ParsedPropertySpec[]): the type's own property specs.
 * @param inherited (ParsedPropertySpec[]): the parent type's property specs, own and inherited.
 * @param parent (string | null): the parent type name, or null.
 * @return ([Array<string | number>, string] | null): the path and message of the first problem, or null.
 */
function propertyProblem(
  path: Array<string | number>,
  specs: ParsedPropertySpec[],
  inherited: ParsedPropertySpec[],
  parent: string | null,
): [Array<string | number>, string] | null {
  const given = new Map(inherited.map((spec) => [spec.name, spec]));
  const seen = new Set<string>();
  for (const [j, spec] of specs.entries()) {
    if (seen.has(spec.name)) return [[...path, "properties", j, "name"], `duplicate property ${pyRepr(spec.name)}`];
    seen.add(spec.name);
    const expected = given.get(spec.name)?.type ?? spec.type;
    if (expected !== spec.type) {
      return [
        [...path, "properties", j, "type"],
        `property ${pyRepr(spec.name)} is ${pyRepr(expected)} in parent type ${pyRepr(parent)}, got ${pyRepr(spec.type)}`,
      ];
    }
    const problem = ruleProblem([...path, "properties", j], spec, given.get(spec.name));
    if (problem !== null) return problem;
  }
  return null;
}

/**
 * Find a blank alias or synonym, a synonym no question word can match, or a mapping with no source or table.
 *
 * @param types (ReadonlyArray<object>): the entity or relation types.
 * @param kind (string): their key in the schema, entities or relations.
 * @return ([Array<string | number>, string] | null): the path and message of the first problem, or null.
 */
function termProblem(
  types: ReadonlyArray<{
    aliases: string[];
    synonyms: string[];
    definitions?: ReadonlyArray<{ synonyms: string[] }>;
    mappings?: ReadonlyArray<{ source?: string | null | undefined; table?: string | null | undefined }>;
  }>,
  kind: string,
): [Array<string | number>, string] | null {
  for (const [i, item] of types.entries()) {
    const lists: Array<[Array<string | number>, string[]]> = [
      [[kind, i, "aliases"], item.aliases],
      [[kind, i, "synonyms"], item.synonyms],
      ...(item.definitions ?? []).map((definition, k): [Array<string | number>, string[]] => [
        [kind, i, "definitions", k, "synonyms"],
        definition.synonyms,
      ]),
    ];
    for (const [path, terms] of lists) {
      for (const [j, term] of terms.entries()) {
        if (!pyStrip(term)) return [[...path, j], `must be a non-empty string, got ${pyRepr(term)}`];
        if (path.at(-1) === "synonyms" && !tokenList(term).length) {
          return [[...path, j], `has no word other than a stopword, so no question can match it, got ${pyRepr(term)}`];
        }
      }
    }
    for (const [j, mapping] of (item.mappings ?? []).entries()) {
      if (!mapping.source && !mapping.table) return [[kind, i, "mappings", j], "needs a source or a table"];
    }
  }
  return null;
}

/**
 * Find a property problem on any entity or relation type.
 *
 * @param schema (z.output<typeof SchemaObject>): the schema, with parents resolved.
 * @param index (Map<string, ParsedEntityType>): the entity type index.
 * @return ([Array<string | number>, string] | null): the path and message of the first problem, or null.
 */
function schemaPropertyProblem(
  schema: z.output<typeof SchemaObject>,
  index: Map<string, ParsedEntityType>,
): [Array<string | number>, string] | null {
  for (const [i, entity] of schema.entities.entries()) {
    const parent = entity.parent == null ? undefined : index.get(entity.parent);
    const inherited = parent === undefined ? [] : propertySpecs(parent, index);
    const problem = propertyProblem(["entities", i], entity.properties, inherited, entity.parent ?? null);
    if (problem !== null) return problem;
  }
  for (const [i, relation] of schema.relations.entries()) {
    const problem = propertyProblem(["relations", i], relation.properties, [], null);
    if (problem !== null) return problem;
  }
  return null;
}

/**
 * Find the first inconsistency in a schema: a duplicate type or property, a blank alias or synonym, a synonym of only stopwords,
 * a mapping with no source or table, an alias or synonym of another type,
 * an unknown or cyclic parent, a property retyped from its parent type, a value rule that cannot apply, an unknown endpoint type, or a bad count.
 *
 * @param schema (z.output<typeof SchemaObject>): the schema.
 * @return ([Array<string | number>, string] | null): the path and message of the first problem, or null.
 */
function schemaProblem(schema: z.output<typeof SchemaObject>): [Array<string | number>, string] | null {
  const names = new Set<string>();
  for (const [i, entity] of schema.entities.entries()) {
    if (names.has(casefold(entity.name))) {
      return [["entities", i, "name"], `duplicate entity type ${pyRepr(entity.name)}`];
    }
    names.add(casefold(entity.name));
  }
  const blank = termProblem(schema.entities, "entities") ?? termProblem(schema.relations, "relations");
  if (blank !== null) return blank;
  const owners = new Map<string, number>(schema.entities.map((entity, i) => [casefold(entity.name), i]));
  for (const [i, entity] of schema.entities.entries()) {
    for (const [j, alias] of entity.aliases.entries()) {
      const key = casefold(alias);
      if (!owners.has(key)) owners.set(key, i);
      const owner = owners.get(key) as number;
      if (owner !== i) {
        return [
          ["entities", i, "aliases", j],
          `${pyRepr(alias)} is already a name or alias of entity type ${pyRepr(schema.entities[owner]?.name)}`,
        ];
      }
    }
  }
  for (const [i, entity] of schema.entities.entries()) {
    for (const [j, synonym] of entity.synonyms.entries()) {
      const key = casefold(synonym);
      if (!owners.has(key)) owners.set(key, i);
      const owner = owners.get(key) as number;
      if (owner !== i) {
        return [
          ["entities", i, "synonyms", j],
          `${pyRepr(synonym)} is already a name, alias, or synonym of entity type ${pyRepr(schema.entities[owner]?.name)}`,
        ];
      }
    }
  }
  const index = entityIndex(schema);
  for (const [i, entity] of schema.entities.entries()) {
    if (entity.parent == null) continue;
    const given = entity.parent;
    const resolved = canonicalEntityType(given, schema);
    if (!index.has(resolved)) return [["entities", i, "parent"], `unknown type ${pyRepr(given)}`];
    entity.parent = resolved;
  }
  for (const [i, entity] of schema.entities.entries()) {
    if (entity.parent == null) continue;
    let current = index.get(entity.parent);
    if (current === undefined) return [["entities", i, "parent"], `unknown type ${pyRepr(entity.parent)}`];
    const chain = [entity.name];
    const seen = new Set([entity.name]);
    while (current !== undefined) {
      chain.push(current.name);
      if (current.name === entity.name) {
        return [["entities", i, "parent"], `parent cycle ${chain.map((n) => pyRepr(n)).join(" -> ")}`];
      }
      if (seen.has(current.name)) break;
      seen.add(current.name);
      current = current.parent == null ? undefined : index.get(current.parent);
    }
  }
  const propertyIssue = schemaPropertyProblem(schema, index);
  if (propertyIssue !== null) return propertyIssue;
  const types = new Map<string, number>();
  for (const [i, relation] of schema.relations.entries()) {
    let rtype: string;
    try {
      rtype = normalizeRelType(relation.type);
    } catch (err) {
      if (err instanceof ValidationError) {
        throw new ValidationError(err.message, { code: err.code, field: `relations[${i}].type` });
      }
      throw err;
    }
    if (types.has(rtype)) {
      return [["relations", i, "type"], `duplicate relation type ${pyRepr(relation.type)}`];
    }
    types.set(rtype, i);
    for (const side of ["from", "to"] as const) {
      const endpoint = side === "from" ? sourceEndpoint(relation) : relation.to;
      if (schema.entities.length) {
        const resolvedTypes: string[] = [];
        for (const [j, name] of endpoint.types.entries()) {
          const resolved = canonicalEntityType(name, schema);
          if (!names.has(casefold(resolved))) {
            return [["relations", i, side, "types", j], `unknown type ${pyRepr(name)}`];
          }
          if (!resolvedTypes.includes(resolved)) resolvedTypes.push(resolved);
        }
        endpoint.types = resolvedTypes;
      }
      const { min_count: min, max_count: max } = endpoint;
      if (max != null && max < 1) return [["relations", i, side, "max_count"], "must be >= 1"];
      if (min != null && min < 0) return [["relations", i, side, "min_count"], "must be >= 0"];
      if (min != null && max != null && min > max) {
        return [["relations", i, side, "min_count"], `min_count ${min} is greater than max_count ${max}`];
      }
    }
  }
  for (const [i, relation] of schema.relations.entries()) {
    for (const [j, alias] of relation.aliases.entries()) {
      let key: string;
      try {
        key = normalizeRelType(alias);
      } catch (err) {
        if (err instanceof ValidationError) {
          throw new ValidationError(err.message, { code: err.code, field: `relations[${i}].aliases[${j}]` });
        }
        throw err;
      }
      if (!types.has(key)) types.set(key, i);
      const owner = types.get(key) as number;
      if (owner !== i) {
        return [
          ["relations", i, "aliases", j],
          `${pyRepr(alias)} is already a name or alias of relation type ${pyRepr(schema.relations[owner]?.type)}`,
        ];
      }
    }
  }
  return null;
}

/**
 * Map each normalized relation type and alias to its type.
 *
 * @param schema (ParsedSchema): the schema.
 * @return (Map<string, ParsedRelationType>): normalized type and alias to type.
 */
export function relationIndex(schema: ParsedSchema): Map<string, ParsedRelationType> {
  const index = new Map<string, ParsedRelationType>();
  for (const relation of schema.relations) {
    index.set(normalizeRelType(relation.type), relation);
    for (const alias of relation.aliases) index.set(normalizeRelType(alias), relation);
  }
  return index;
}

/**
 * Rename an entity type written as a schema type name or alias, in any letter case, to the schema's type name.
 *
 * An exact match wins; otherwise the first schema name or alias that matches ignoring case, in schema order.
 *
 * @param etype (string): the cleaned entity type.
 * @param schema (ParsedSchema | null): the active schema.
 * @return (string): the schema type name for a name or alias, else the type unchanged.
 */
export function canonicalEntityType(etype: string, schema: ParsedSchema | null): string {
  if (schema === null) return etype;
  const index = entityIndex(schema);
  const folded = casefold(etype);
  const matched = index.get(etype) ?? [...index].find(([name]) => casefold(name) === folded)?.[1];
  return matched?.name ?? etype;
}

/**
 * Every type a stored entity can carry and still match a type filter: the type, and its schema and subtype names.
 *
 * A stored type matches when it names the same schema type or a subtype of it, through its name or an alias in any
 * letter case, or when no schema type claims it and it equals the filter ignoring case.
 *
 * @param etype (string): the cleaned entity type.
 * @param schema (ParsedSchema | null): the active schema.
 * @return (string[]): the type, then each name and alias of its schema type and that type's subtypes.
 */
export function entityTypeSpellings(etype: string, schema: ParsedSchema | null): string[] {
  if (schema === null) return [etype];
  const key = casefold(canonicalEntityType(etype, schema));
  const index = entityIndex(schema);
  const names = [...index].filter(([, entity]) => [...lineage(entity, index)].some((t) => casefold(t.name) === key));
  return [etype, ...names.map(([name]) => name)];
}

/**
 * Rewrite an explicit entity id whose prefix is another name or alias of its own schema type to the canonical id. For an entity typed Company or org, where org is an alias of Company, the id org:acme becomes company:acme. A prefix that names a different type is left as is, so the id check rejects it.
 *
 * @param eid (T): the explicit entity id as given.
 * @param etype (string): the cleaned entity type as given.
 * @param schema (ParsedSchema | null): the active schema.
 * @return (T): the canonical entity id, or eid canonicalized but otherwise unchanged.
 */
export function canonicalEntityRef<T>(eid: T, etype: string, schema: ParsedSchema | null): T {
  const id = canonicalId(eid);
  if (schema === null || typeof id !== "string" || !id.includes(":")) return id;
  const canonical = canonicalEntityType(etype, schema);
  const forms = [etype, canonical, ...(entityIndex(schema).get(canonical)?.aliases ?? [])];
  const at = id.indexOf(":");
  const prefix = id.slice(0, at);
  const target = slug(canonical);
  if (prefix !== target && forms.some((form) => slug(form) === prefix)) {
    return `${target}:${id.slice(at + 1)}` as T;
  }
  return id;
}

/**
 * Rewrite an entity id whose prefix is a schema type alias, and no type's name, to the id writes store.
 *
 * @param eid (T): the entity id as given.
 * @param schema (ParsedSchema | null): the active schema.
 * @return (T): the canonical entity id under its schema type's name, or eid canonicalized but otherwise unchanged.
 */
export function schemaEntityId<T>(eid: T, schema: ParsedSchema | null): T {
  const id = canonicalId(eid);
  if (schema === null || typeof id !== "string" || !id.includes(":")) return id;
  const at = id.indexOf(":");
  const prefix = id.slice(0, at);
  if (schema.entities.some((t) => slug(t.name) === prefix)) return id;
  const matched = schema.entities.find((t) => t.aliases.some((a) => slug(a) === prefix));
  return matched === undefined ? id : (`${slug(matched.name)}:${id.slice(at + 1)}` as T);
}

/**
 * Map each entity id whose prefix is a schema type alias, and that the graph does not hold, to the id writes store.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param refs (Iterable<unknown>): the entity references as given.
 * @param schema (ParsedSchema | null): the active schema.
 * @return (Promise<Map<string, string>>): each such canonical id to its id under the schema type's name.
 */
export async function aliasedIds(
  runner: GraphPrimitives,
  ns: string,
  refs: Iterable<unknown>,
  schema: ParsedSchema | null,
): Promise<Map<string, string>> {
  const moved = new Map<string, string>();
  for (const eid of [...refs].map(canonicalId)) {
    const target = schemaEntityId(eid, schema);
    if (typeof eid === "string" && target !== eid) moved.set(eid, target as string);
  }
  const held = moved.size ? await nodesById(runner, ns, L_ENTITY, [...moved.keys()]) : new Map();
  return new Map([...moved].filter(([eid]) => !held.has(eid)));
}

/**
 * Rewrite the entity references aliasedIds maps, keeping every other one as given.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param refs (readonly T[]): the entity references as given.
 * @param schema (ParsedSchema | null): the active schema.
 * @return (Promise<T[]>): the references, in order.
 */
export async function aliasRefs<T>(
  runner: GraphPrimitives,
  ns: string,
  refs: readonly T[],
  schema: ParsedSchema | null,
): Promise<T[]> {
  const moved = await aliasedIds(runner, ns, refs, schema);
  return refs.map((ref) => {
    const eid = canonicalId(ref);
    return typeof eid === "string" ? ((moved.get(eid) ?? ref) as T) : ref;
  });
}

/**
 * Canonicalize types as canonicalizeTypes does, reading an aliased reference the graph lacks as its type's id.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param facts (ParsedExtraction): the facts.
 * @param schema (ParsedSchema | null): the active schema.
 * @return (Promise<ParsedExtraction>): the facts with canonical types.
 */
export async function canonicalizeStoredTypes(
  runner: GraphPrimitives,
  ns: string,
  facts: ParsedExtraction,
  schema: ParsedSchema | null,
): Promise<ParsedExtraction> {
  if (schema === null) return facts;
  const refs = [
    ...facts.relations.flatMap((r) => [r.from_entity, r.to_entity]),
    ...facts.preferences.flatMap((p) => [p.subject_entity, p.value_entity, p.about_entity]),
    ...facts.decisions.flatMap((d) => [d.actor_entity, d.outcome_entity, ...d.alternative_entities]),
  ];
  return canonicalizeTypes(facts, schema, await aliasedIds(runner, ns, refs, schema));
}

/**
 * Rename a relation type written as a schema alias to the schema's normalized type.
 *
 * @param rtype (string): the relation type.
 * @param schema (ParsedSchema | null): the active schema.
 * @return (string): the normalized schema type for an alias, else the type unchanged.
 */
export function canonicalRelationType(rtype: string, schema: ParsedSchema | null): string {
  const matched = schema === null ? undefined : relationIndex(schema).get(normalizeRelType(rtype));
  if (matched === undefined || normalizeRelType(matched.type) === normalizeRelType(rtype)) return rtype;
  return normalizeRelType(matched.type);
}

/**
 * The normalized stored relation types a type filter matches: its schema type and aliases, else itself.
 *
 * @param rtype (string): the relation type.
 * @param schema (ParsedSchema | null): the active schema.
 * @return (Set<string>): the normalized types.
 */
export function relationTypeForms(rtype: string, schema: ParsedSchema | null): Set<string> {
  const given = normalizeRelType(rtype);
  const index = schema === null ? new Map<string, ParsedRelationType>() : relationIndex(schema);
  const matched = index.get(given);
  if (matched === undefined) return new Set([given]);
  return new Set([...index].filter(([, rel]) => rel === matched).map(([form]) => form));
}

/**
 * Rename entity and relation types written as schema aliases to the schema names and follow the moved ids.
 *
 * @param facts (ParsedExtraction): the facts.
 * @param schema (ParsedSchema | null): the active schema.
 * @param aliased (ReadonlyMap<string, string>): stored references to move too, as aliasedIds maps them.
 * @return (ParsedExtraction): the facts with canonical types.
 */
export function canonicalizeTypes(
  facts: ParsedExtraction,
  schema: ParsedSchema | null,
  aliased: ReadonlyMap<string, string> = new Map(),
): ParsedExtraction {
  if (schema === null) return facts;
  const forms = new Map(schema.entities.map((t) => [t.name, [t.name, ...t.aliases]]));
  let moved = new Map<string, string>();
  const entities = facts.entities.map((ent) => {
    const etype = cleanText(ent.type);
    const canonical = canonicalEntityType(etype, schema);
    const next = canonical === etype ? ent : { ...ent, type: canonical };
    const target =
      ent.id === null ? entityId(canonical, cleanText(ent.name)) : canonicalEntityRef(ent.id, etype, schema);
    const cut = target.indexOf(":");
    const name = ent.id === null ? cleanText(ent.name) : target.slice(cut + 1);
    const own = ent.id === null || target.slice(0, cut) === slug(canonical);
    for (const form of own ? [etype, ...(forms.get(canonical) ?? [])] : []) {
      if (form.includes(":")) continue;
      const alt = ent.id === null ? entityId(form, name) : canonicalId(`${form}:${name}`);
      if (alt !== target && !moved.has(alt)) moved.set(alt, target);
    }
    return ent.id === null || target === ent.id ? next : { ...next, id: target };
  });
  if (moved.size) {
    const kept = new Set(entities.map((ent) => ent.id || entityId(cleanText(ent.type), cleanText(ent.name))));
    moved = new Map([...moved].filter(([old]) => !kept.has(old)));
  }
  const m = <T extends string | null>(eid: T): T =>
    eid === null ? eid : ((moved.get(eid) ?? aliased.get(eid) ?? eid) as T);
  const steps = new Map<string, string>();
  const relations = facts.relations.map((rel) => {
    const rtype = canonicalRelationType(rel.type, schema);
    const next = { ...rel, type: rtype, from_entity: m(rel.from_entity), to_entity: m(rel.to_entity) };
    if (!rel.id && (rtype !== rel.type || next.from_entity !== rel.from_entity || next.to_entity !== rel.to_entity)) {
      steps.set(
        relationId(rel.from_entity, rel.type, rel.to_entity),
        relationId(next.from_entity, rtype, next.to_entity),
      );
    }
    return next;
  });
  const preferences = facts.preferences.map((p) => ({
    ...p,
    subject_entity: m(p.subject_entity),
    value_entity: m(p.value_entity),
    about_entity: m(p.about_entity),
  }));
  const decisions = facts.decisions.map((d) => ({
    ...d,
    actor_entity: m(d.actor_entity),
    outcome_entity: m(d.outcome_entity),
    alternative_entities: d.alternative_entities.map(m),
    steps: d.steps.map((s) => steps.get(s) ?? s),
  }));
  return { ...facts, entities, relations, preferences, decisions };
}

/**
 * Yield an entity type and then each declared ancestor, stopping at a missing parent or a cycle.
 *
 * @param entity (ParsedEntityType): the starting type.
 * @param index (Map<string, ParsedEntityType>): the entity type index.
 * @return (Generator<ParsedEntityType>): the type, then its parent chain.
 */
export function* lineage(entity: ParsedEntityType, index: Map<string, ParsedEntityType>): Generator<ParsedEntityType> {
  const seen = new Set<string>();
  let current: ParsedEntityType | undefined = entity;
  while (current !== undefined && !seen.has(current.name)) {
    yield current;
    seen.add(current.name);
    current = current.parent !== null ? index.get(current.parent) : undefined;
  }
}

/**
 * Collect an entity type's property specs with those inherited through parents, the nearest declaration of each rule winning.
 *
 * @param entity (ParsedEntityType): the type.
 * @param index (Map<string, ParsedEntityType>): the entity type index.
 * @return (ParsedPropertySpec[]): own specs first, then each ancestor's specs not already declared.
 */
export function propertySpecs(entity: ParsedEntityType, index: Map<string, ParsedEntityType>): ParsedPropertySpec[] {
  const specs = new Map<string, ParsedPropertySpec>();
  for (const current of lineage(entity, index)) {
    for (const spec of current.properties) {
      const own = specs.get(spec.name);
      specs.set(spec.name, own === undefined ? spec : inheritRules(own, spec));
    }
  }
  return [...specs.values()];
}

/**
 * Report whether a JSON property value loosely matches a declared property type.
 *
 * @param value (unknown): the property value.
 * @param expected (PropertyType): the declared type.
 * @return (boolean): true when the value is acceptable.
 */
function typeOk(value: unknown, expected: PropertyType): boolean {
  if (value === null || value === undefined || expected === "json") return true;
  if (expected === "datetime") {
    if (typeof value !== "string") return false;
    try {
      parseTime(value, "value", null, false);
      return true;
    } catch {
      return false;
    }
  }
  if (expected === "string") return typeof value === "string";
  if (expected === "boolean") return typeof value === "boolean";
  if (expected === "integer")
    return typeof value === "number" && Number.isInteger(value) && Number.isSafeInteger(value);
  if (expected === "float") return typeof value === "number";
  return true;
}

/**
 * List the value rules a property declares, each as the text a warning and a prompt share and its check.
 *
 * @param spec (Partial<ParsedPropertySpec>): the property.
 * @return (Array<[string, (value: unknown) => boolean]>): each rule's text with a check of a value of the declared type.
 */
function propertyRules(spec: Partial<ParsedPropertySpec>): Array<[string, (value: unknown) => boolean]> {
  const { enum: allowed, minimum, maximum, pattern } = spec;
  const rules: Array<[string, (value: unknown) => boolean]> = [];
  if (allowed !== undefined) rules.push([`one of ${pyRepr(allowed)}`, (value) => allowed.includes(value as string)]);
  if (minimum !== undefined) rules.push([`>= ${pyRepr(minimum)}`, (value) => (value as number) >= minimum]);
  if (maximum !== undefined) rules.push([`<= ${pyRepr(maximum)}`, (value) => (value as number) <= maximum]);
  if (pattern !== undefined) {
    rules.push([`text matching ${pyRepr(pattern)}`, (value) => matchesPattern(pattern, value as string)]);
  }
  return rules;
}

/**
 * Check an instance's properties against its declared property specs.
 *
 * @param kind (string): the object kind for messages.
 * @param ref (string): the instance identifier for messages.
 * @param properties (Record<string, unknown>): the instance properties.
 * @param specs (readonly (Pick<ParsedPropertySpec, "name" | "type" | "required"> & Partial<ParsedPropertySpec>)[]): the declared specs.
 * @param closed (boolean): whether a property the specs do not declare is a violation.
 * @return (SchemaViolation[]): the violations.
 */
export function checkProperties(
  kind: string,
  ref: string,
  properties: Record<string, unknown>,
  specs: readonly (Pick<ParsedPropertySpec, "name" | "type" | "required"> & Partial<ParsedPropertySpec>)[],
  closed = false,
): SchemaViolation[] {
  const warnings: SchemaViolation[] = [];
  const violation = (code: string, message: string, property: string, value: unknown = null): SchemaViolation => ({
    code,
    message,
    item: ref,
    property,
    value: value as JsonValue,
  });
  for (const spec of specs) {
    if (spec.required && (!Object.hasOwn(properties, spec.name) || properties[spec.name] == null)) {
      warnings.push(
        violation(
          "missing_required_property",
          `${kind} ${ref} is missing required property ${pyRepr(spec.name)}`,
          spec.name,
        ),
      );
    }
  }
  for (const spec of specs) {
    const value = Object.hasOwn(properties, spec.name) ? properties[spec.name] : null;
    if (value == null) continue;
    if (!typeOk(value, spec.type)) {
      warnings.push(
        violation(
          "property_type_mismatch",
          `${kind} ${ref} property ${pyRepr(spec.name)} should be ${spec.type}`,
          spec.name,
          value,
        ),
      );
      continue;
    }
    for (const [text, holds] of propertyRules(spec)) {
      if (holds(value)) continue;
      warnings.push(
        violation(
          "property_rule_violation",
          `${kind} ${ref} property ${pyRepr(spec.name)} should be ${text}`,
          spec.name,
          value,
        ),
      );
    }
  }
  const declared = new Set(specs.map((spec) => spec.name));
  for (const [name, value] of Object.entries(properties)) {
    if (!closed || value == null || declared.has(name)) continue;
    warnings.push(
      violation("undeclared_property", `${kind} ${ref} property ${pyRepr(name)} is not declared`, name, value),
    );
  }
  return warnings;
}

/**
 * The suffix naming the declared entity or relation type closest to an unknown one, or "".
 *
 * @param kind (string): "entity" or "relation".
 * @param name (string): the unknown type.
 * @param schema (ParsedSchema | null): the schema.
 * @return (string): such as "; did you mean 'Person'?".
 */
export function unknownTypeHint(kind: string, name: string, schema: ParsedSchema | null): string {
  if (schema === null) return "";
  const names =
    kind === "entity" ? schema.entities.map((t) => t.name) : schema.relations.map((r) => normalizeRelType(r.type));
  const folded = new Map(names.map((n) => [casefold(n), n] as const));
  const match = suggestKey(casefold(name), [...folded.keys()]);
  return didYouMean(match === null ? null : (folded.get(match) ?? null));
}

/**
 * Check facts against a schema and return advisory warnings in a stable order.
 *
 * @param facts (SchemaSubject): the facts to check.
 * @param schema (ParsedSchema): the schema to check against.
 * @param options (SchemaCheckOptions): the stored type of each relation endpoint outside the facts, whether to count relations per endpoint against min_count and max_count (default true), and whether to report counts above max_count, which a contradiction check reports instead (default true).
 * @return (InsertWarning[]): the warnings, entities first then relations then cardinality.
 */
export function validateAgainstSchema(
  facts: SchemaSubject,
  schema: ParsedSchema,
  options: SchemaCheckOptions = {},
): InsertWarning[] {
  return violations(facts, schema, options).map((v) => insertWarning(v.code, v.message));
}

/**
 * Check facts against a schema, as validateAgainstSchema does, keeping each violation's item and value.
 *
 * @param facts (SchemaSubject): the facts to check.
 * @param schema (ParsedSchema): the schema to check against.
 * @param options (SchemaCheckOptions): as validateAgainstSchema takes.
 * @return (SchemaViolation[]): the violations, in the order of validateAgainstSchema.
 */
function violations(facts: SchemaSubject, schema: ParsedSchema, options: SchemaCheckOptions = {}): SchemaViolation[] {
  const entities = entityIndex(schema);
  const relations = relationIndex(schema);
  const warnings: SchemaViolation[] = [];
  const hints = new Map<string, string>();
  const typeHint = (kind: string, name: string): string => {
    const key = `${kind}:${name}`;
    const hint = hints.get(key) ?? unknownTypeHint(kind, name, schema);
    hints.set(key, hint);
    return hint;
  };

  const typeOfId = new Map<string, ParsedEntityType>();
  const rawTypeOfId = new Map<string, string>(options.graphTypes ?? []);
  for (const [eid, etype] of rawTypeOfId) {
    const matched = entities.get(canonicalEntityType(etype, schema));
    if (matched !== undefined) typeOfId.set(eid, matched);
  }
  for (const ent of facts.entities) {
    const matched = entities.get(canonicalEntityType(ent.type, schema));
    const ref = entityRef(ent);
    rawTypeOfId.set(ref, ent.type);
    if (matched === undefined) {
      if (entities.size) {
        const hint = entities.has(canonicalEntityType(ent.name, schema))
          ? `; its name ${pyRepr(ent.name)} is a schema type, so name and type look swapped`
          : typeHint("entity", ent.type);
        const message = `entity ${ref} has unknown type ${pyRepr(ent.type)}${hint}`;
        warnings.push({ code: "unknown_entity_type", message, item: ref, property: null, value: ent.type });
      }
    } else {
      typeOfId.set(ref, matched);
      const closed = [...lineage(matched, entities)].some((t) => t.closed);
      warnings.push(...checkProperties("entity", ref, ent.properties, propertySpecs(matched, entities), closed));
    }
  }

  const counts = new Map<string, { rtype: string; side: string; eid: string; ids: Set<string> }>();
  for (const rel of facts.relations) {
    const rtype = normalizeRelType(rel.type);
    const matched = relations.get(rtype);
    const ref = rel.id || `${rel.from_entity} -${rtype}-> ${rel.to_entity}`;
    if (matched === undefined) {
      if (relations.size) {
        const message = `relation ${ref} has unknown type ${pyRepr(rtype)}${typeHint("relation", rtype)}`;
        warnings.push({ code: "unknown_relation_type", message, item: ref, property: null, value: rtype });
      }
      continue;
    }
    const canonical = normalizeRelType(matched.type);
    const rid = rel.id || relationId(rel.from_entity, canonical, rel.to_entity);
    const sides: Array<[string, ParsedEndpoint, string]> = [
      ["from", matched.from, rel.from_entity],
      ["to", matched.to, rel.to_entity],
    ];
    for (const [side, endpoint, eid] of sides) {
      const endType = typeOfId.get(eid);
      const rawType = rawTypeOfId.get(eid);
      const allowed = new Set(endpoint.types.map((t) => canonicalEntityType(t, schema)));
      const mismatch =
        endType !== undefined
          ? ![...lineage(endType, entities)].some((t) => allowed.has(t.name))
          : rawType !== undefined && !allowed.has(canonicalEntityType(rawType, schema));
      if (endpoint.types.length && mismatch) {
        warnings.push({
          code: "endpoint_type_violation",
          message: `relation ${ref} ${side} entity ${eid} is not one of ${pyRepr(endpoint.types)}`,
          item: ref,
          property: null,
          value: eid,
        });
      }
      const key = `${canonical}\x1f${side}\x1f${eid}`;
      const existing = counts.get(key);
      if (existing) existing.ids.add(rid);
      else counts.set(key, { rtype: canonical, side, eid, ids: new Set([rid]) });
    }
    warnings.push(...checkProperties("relation", ref, rel.properties, matched.properties, matched.closed));
  }

  for (const relation of options.cardinality === false ? [] : schema.relations) {
    const rtype = normalizeRelType(relation.type);
    for (const side of ["from", "to"] as const) {
      const { min_count: low, max_count: high } = relation[side];
      if (low === null && high === null) continue;
      for (const { rtype: ctype, side: cside, eid, ids } of counts.values()) {
        if (ctype !== rtype || cside !== side) continue;
        const n = ids.size;
        const bounds: Array<[string, number | null, boolean]> = [
          ["below min", low, low !== null && n < low],
          ["above max", high, options.maxCount !== false && high !== null && n > high],
        ];
        for (const [bound, limit, broken] of bounds) {
          if (broken) {
            warnings.push({
              code: "cardinality_violation",
              message: `${eid} has ${n} ${rtype} (${side}) in this insert, ${bound} ${limit}`,
              item: eid,
              property: null,
              value: n,
            });
          }
        }
      }
    }
  }
  return warnings;
}

/**
 * Find the stored entities and current relations that break a schema, by the insert warning they would raise.
 *
 * @param entities (readonly Entity[]): every entity; placeholders are left out.
 * @param relations (readonly Relation[]): every current relation.
 * @param schema (ParsedSchema): the schema.
 * @return (Array<[LintIssue["code"], string[]]>): missing_required_property, property_type_mismatch, property_rule_violation, undeclared_property, endpoint_type_violation, and cardinality_violation, each with the entity or relation ids that break it; for cardinality, the entities over a max_count.
 */
export function schemaViolations(
  entities: readonly Entity[],
  relations: readonly Relation[],
  schema: ParsedSchema,
): Array<[LintIssue["code"], string[]]> {
  const index = entityIndex(schema);
  const declared = relationIndex(schema);
  const found = new Map<string, string[]>([
    ["missing_required_property", []],
    ["property_type_mismatch", []],
    ["property_rule_violation", []],
    ["undeclared_property", []],
    ["endpoint_type_violation", []],
    ["cardinality_violation", []],
  ]);
  const types = new Map<string, string>();
  for (const ent of entities) {
    if (ent.placeholder) continue;
    types.set(ent.id, canonicalEntityType(ent.type, schema));
    const matched = index.get(types.get(ent.id)!);
    const specs = matched === undefined ? [] : propertySpecs(matched, index);
    const closed = matched !== undefined && [...lineage(matched, index)].some((t) => t.closed);
    for (const code of new Set(checkProperties("entity", ent.id, ent.properties, specs, closed).map((w) => w.code)))
      found.get(code)!.push(ent.id);
  }
  const counts = new Map<string, { eid: string; n: number; limit: number }>();
  for (const rel of relations) {
    const matched = declared.get(normalizeRelType(canonicalRelationType(rel.type, schema)));
    if (matched === undefined) continue;
    let broken = false;
    const sides: Array<[string, ParsedEndpoint, string]> = [
      ["from", matched.from, rel.from_entity],
      ["to", matched.to, rel.to_entity],
    ];
    for (const [side, endpoint, eid] of sides) {
      const type = types.get(eid);
      if (endpoint.types.length && type !== undefined) {
        const end = index.get(type);
        const names = end === undefined ? [type] : [...lineage(end, index)].map((t) => t.name);
        const allowed = new Set(endpoint.types.map((t) => canonicalEntityType(t, schema)));
        broken ||= !names.some((name) => allowed.has(name));
      }
      if (endpoint.max_count !== null && type !== undefined) {
        const key = `${normalizeRelType(matched.type)}\x1f${side}\x1f${eid}`;
        const seen = counts.get(key);
        counts.set(key, { eid, n: (seen?.n ?? 0) + 1, limit: endpoint.max_count });
      }
    }
    if (broken) found.get("endpoint_type_violation")!.push(rel.id);
    for (const code of new Set(
      checkProperties("relation", rel.id, rel.properties, matched.properties, matched.closed).map((w) => w.code),
    ))
      found.get(code)!.push(rel.id);
  }
  found.set("cardinality_violation", [
    ...new Set([...counts.values()].filter(({ n, limit }) => n > limit).map(({ eid }) => eid)),
  ]);
  return [...found] as Array<[LintIssue["code"], string[]]>;
}

/**
 * Resolve the entity types and entity and relation properties an upsert of facts would store.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param facts (T): the facts being upserted, with canonical types.
 * @param schema (ParsedSchema): the active schema.
 * @return (Promise<T>): a copy whose entities and relations carry their post-upsert types and properties.
 */
async function mergedFacts<T extends SchemaSubject>(
  runner: GraphPrimitives,
  ns: string,
  facts: T,
  schema: ParsedSchema,
): Promise<T> {
  const schemaTypes = new Set(schema.entities.map((t) => t.name));
  const entityKeys = facts.entities.map((ent) => {
    const etype = cleanText(ent.type);
    return { eid: ent.id || entityId(etype, cleanText(ent.name)), etype, ent };
  });
  const eids = dedupList(entityKeys.map((item) => item.eid));
  const entityState = new Map<string, [string, JsonObject]>();
  for (const [eid, props] of await nodesById(runner, ns, L_ENTITY, eids)) {
    const stored = decodeEntity(props);
    if (!stored.placeholder) entityState.set(eid, [stored.type, stored.properties]);
  }
  for (const { eid, etype, ent } of entityKeys) {
    const [prevType, prevProps] = entityState.get(eid) ?? [etype, null];
    entityState.set(eid, [schemaTypes.has(etype) ? etype : prevType, mergeProps(prevProps, ent.properties)]);
  }
  const entities = entityKeys.map(({ eid, ent }) => {
    const [type, properties] = entityState.get(eid)!;
    return { ...ent, type, properties };
  });

  const relKeys = facts.relations.map(
    (rel) => [rel.id || relationId(rel.from_entity, rel.type, rel.to_entity), rel] as const,
  );
  const relProps = new Map<string, JsonObject>();
  for (const [rid, edge] of await currentRelations(runner, ns, relKeys)) {
    relProps.set(rid, relationOf(edge).properties);
  }
  for (const [rid, rel] of relKeys) {
    relProps.set(rid, mergeProps(relProps.get(rid) ?? null, rel.properties));
  }
  const relations = relKeys.map(([rid, rel]) => ({ ...rel, properties: relProps.get(rid)! }));

  return { ...facts, entities, relations };
}

/**
 * Check a pending write against the schema, looking up stored endpoint types, and apply the schema mode.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param facts (SchemaSubject): the state about to be written.
 * @param schema (ParsedSchema | null): the active schema.
 * @param mode (SchemaMode): off skips the check, warn returns the warnings, strict throws on any.
 * @param cardinality (boolean): whether to count relations per endpoint against min_count and max_count.
 * @param maxCount (boolean): whether to report counts above max_count, which a contradiction check reports instead.
 * @param before (SchemaSubject | null): the stored state an update replaces, or null for a new write; only the warnings the update introduces then count, in both warn and strict mode.
 * @param upsert (boolean): whether to merge facts onto stored entities and relations before checking.
 * @return (InsertWarning[]): the warnings, empty when off or clean.
 */
export async function enforceSchema(
  runner: GraphPrimitives,
  ns: string,
  facts: SchemaSubject,
  schema: ParsedSchema | null,
  mode: SchemaMode,
  cardinality = true,
  maxCount = true,
  before: SchemaSubject | null = null,
  upsert = false,
): Promise<InsertWarning[]> {
  if (schema === null || mode === "off") return [];
  const target = upsert ? await mergedFacts(runner, ns, facts, schema) : facts;
  const check = async (subject: SchemaSubject): Promise<SchemaViolation[]> => {
    const graphTypes = await storedTypes(runner, ns, subject);
    return violations(subject, schema, { graphTypes, cardinality, maxCount });
  };
  let warnings = await check(target);
  if (before !== null && warnings.length) {
    const known = new Set((await check(before)).map((w) => JSON.stringify([w.code, w.message])));
    warnings = warnings.filter((w) => !known.has(JSON.stringify([w.code, w.message])));
  }
  if (mode === "strict" && warnings.length) {
    const message = warnings.map((w) => w.message).join("; ");
    throw new ValidationError(message, { code: "schema_violation", violations: warnings });
  }
  return warnings.map((w) => insertWarning(w.code, w.message));
}

/**
 * Look up the stored type of every relation endpoint the facts do not define.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param facts (SchemaSubject): the pending write.
 * @return (Map<string, string>): each stored endpoint's type by entity id.
 */
async function storedTypes(runner: GraphPrimitives, ns: string, facts: SchemaSubject): Promise<Map<string, string>> {
  const local = new Set(facts.entities.map(entityRef));
  const graphTypes = new Map<string, string>();
  for (const rel of facts.relations) {
    for (const eid of [rel.from_entity, rel.to_entity]) {
      if (local.has(eid) || graphTypes.has(eid)) continue;
      const stored = await getEntity(runner, ns, eid);
      if (stored !== null) graphTypes.set(eid, stored.type);
    }
  }
  return graphTypes;
}

/**
 * Drop the extracted entities and relations a schema rejects, and whatever references a dropped one.
 *
 * Strict mode applies this to extracted data, so one off-schema guess by the extractor does not fail the insert.
 *
 * @param runner (GraphPrimitives): the graph runner.
 * @param ns (string): the namespace.
 * @param facts (ParsedExtraction): the extracted facts, with canonical types.
 * @param schema (ParsedSchema | null): the active schema.
 * @return ([ParsedExtraction, InsertWarning[]]): the kept facts and a "dropped_off_schema" warning per drop.
 */
export async function dropOffSchema(
  runner: GraphPrimitives,
  ns: string,
  facts: ParsedExtraction,
  schema: ParsedSchema | null,
): Promise<[ParsedExtraction, InsertWarning[]]> {
  if (schema === null) return [facts, []];
  const merged = await mergedFacts(runner, ns, facts, schema);
  const warnings: InsertWarning[] = [];
  const dropped = new Set<string>();
  const keep = (kind: string, id: string, reasons: string[]): boolean => {
    if (reasons.length && !dropped.has(id)) {
      dropped.add(id);
      warnings.push(insertWarning("dropped_off_schema", `dropped extracted ${kind} ${id}: ${reasons.join("; ")}`));
    }
    return !reasons.length;
  };
  const lost = (refs: ReadonlyArray<string | null>): string[] =>
    [...new Set(refs)].filter((ref) => ref !== null && dropped.has(ref)).map((ref) => `${ref} was dropped`);
  const messages = (found: InsertWarning[]): string[] => found.map((w) => w.message);

  const entities: ParsedExtraction["entities"] = [];
  const byId = new Map<string, ParsedExtraction["entities"][number]>();
  facts.entities.forEach((ent, i) => {
    const checkEnt = merged.entities[i]!;
    const eid = entityRef(ent);
    const reasons = messages(
      validateAgainstSchema({ entities: [checkEnt], relations: [] }, schema, { cardinality: false }),
    );
    if (keep("entity", eid, reasons)) {
      entities.push(ent);
      byId.set(eid, checkEnt);
    }
  });
  const graphTypes = await storedTypes(runner, ns, facts);
  const relations = facts.relations.filter((rel, i) => {
    const checkRel = merged.relations[i]!;
    const ends = [rel.from_entity, rel.to_entity].flatMap((e) => byId.get(e) ?? []);
    const found = validateAgainstSchema({ entities: ends, relations: [checkRel] }, schema, {
      graphTypes,
      cardinality: false,
    });
    const gone = lost([rel.from_entity, rel.to_entity]);
    const rid = rel.id || relationId(rel.from_entity, rel.type, rel.to_entity);
    return keep("relation", rid, gone.length ? gone : messages(found));
  });
  const preferences = facts.preferences.filter((p) =>
    keep("preference", p.id || p.key, lost([p.subject_entity, p.value_entity, p.about_entity])),
  );
  const decisions = facts.decisions.filter((d) =>
    keep("decision", d.id || d.title, lost([d.actor_entity, d.outcome_entity, ...d.alternative_entities, ...d.steps])),
  );
  return [{ ...facts, entities, relations, preferences, decisions }, warnings];
}

const RELATION_RULES =
  "Only extract a relationship that the text itself states; do not guess one because two entities appear near each other. " +
  "Read each triple back as `from_entity` type `to_entity`: it must say the same thing as the text, in the same direction. " +
  "If no listed type says what the text says, use a short type of your own instead of the nearest listed one.";

/**
 * Render the entity and relation catalogs as compact guidance blocks for extraction prompts.
 *
 * @param schema (ParsedSchema): the schema.
 * @return ([string, string]): the entity block and relation block, empty when there is nothing to list.
 */
export function renderSchemaCatalog(schema: ParsedSchema): [string, string] {
  const entityLines = schema.entities.map((entity) => {
    const suffix = entity.aliases.length ? `. aliases: ${entity.aliases.join(", ")}` : "";
    return `- ${entity.name}: ${entity.description || "no description"}${suffix}`;
  });
  const relationLines = schema.relations.map((relation) => {
    const froms = relation.from.types.join("/") || "any";
    const tos = relation.to.types.join("/") || "any";
    const ruled = relation.properties.flatMap((spec) => {
      const rules = propertyRules(spec).map(([text]) => text);
      return rules.length ? [`${spec.name} (${spec.type}, ${rules.join(", ")})`] : [];
    });
    const suffix = ruled.length ? `. properties: ${ruled.join("; ")}` : "";
    return `- ${normalizeRelType(relation.type)} (${froms} -> ${tos})${suffix}`;
  });
  const entityBlock = entityLines.length
    ? `Extract entities using these known types where they fit:\n${entityLines.join("\n")}`
    : "";
  const relationBlock = relationLines.length
    ? ["Known relationship types:", ...relationLines, RELATION_RULES].join("\n")
    : "";
  return [entityBlock, relationBlock];
}

export interface EntityTypeCount {
  count: number;
  properties: Record<string, number>;
}

export interface RelationTypeCount {
  count: number;
  from_types: Record<string, number>;
  to_types: Record<string, number>;
  properties: Record<string, number>;
}

export interface SchemaCounts {
  entities: Record<string, EntityTypeCount>;
  relations: Record<string, RelationTypeCount>;
}

export interface SchemaSuggestion {
  draft: ParsedSchema;
  counts: SchemaCounts;
}

type SuggestedProperty = { name: string; type: PropertyType; required: boolean };
type SuggestedEntity = { name: string; properties: SuggestedProperty[] };
type SuggestedRelation = {
  type: string;
  from: { types: string[] };
  to: { types: string[] };
  properties: SuggestedProperty[];
};

const WIDER = new Map<string, PropertyType>([
  ["float,integer", "float"],
  ["datetime,string", "string"],
]);

/**
 * Name the narrowest property type a stored value checks against.
 *
 * @param value (unknown): the stored property value.
 * @return (PropertyType | null): the property type, or null for a null value.
 */
function valueType(value: unknown): PropertyType | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return Number.isSafeInteger(value) ? "integer" : "float";
  if (typeof value === "string") return value.length >= 10 && typeOk(value, "datetime") ? "datetime" : "string";
  return "json";
}

/**
 * Suggest property specs from the stored properties of one type's items.
 *
 * @param items (readonly JsonObject[]): the properties of every item of the type.
 * @param minCount (number): the fewest items that must hold a non-null value for a property to be suggested.
 * @return (SuggestedProperty[]): the specs in name order, each with the widest type its values need, required when every item holds a value.
 */
function suggestProperties(items: readonly JsonObject[], minCount: number): SuggestedProperty[] {
  const kinds = new Map<string, Set<PropertyType>>();
  const held = new Map<string, number>();
  for (const props of items) {
    for (const [key, value] of Object.entries(props)) {
      const kind = valueType(value);
      if (kind === null) continue;
      kinds.set(key, (kinds.get(key) ?? new Set()).add(kind));
      held.set(key, (held.get(key) ?? 0) + 1);
    }
  }
  return [...kinds.keys()]
    .sort(comparePy)
    .filter((key) => held.get(key)! >= minCount)
    .map((key) => {
      const found = [...kinds.get(key)!].sort();
      const type = found.length === 1 ? found[0]! : (WIDER.get(found.join(",")) ?? "json");
      return { name: key, type, required: held.get(key) === items.length };
    });
}

/**
 * Count the items that hold a non-null value for each suggested property.
 *
 * @param items (readonly { properties: JsonObject }[]): the items of one type.
 * @param specs (readonly { name: string }[]): the properties suggested for the type.
 * @return (Record<string, number>): each property name with its count, in the order given.
 */
function heldCounts(
  items: readonly { properties: JsonObject }[],
  specs: readonly { name: string }[],
): Record<string, number> {
  const held = tally(
    items.flatMap((i) => Object.keys(i.properties).filter((key) => (i.properties[key] ?? null) !== null)),
  );
  return pick(
    held,
    specs.map((s) => s.name),
  );
}

/**
 * Count how often each value appears.
 *
 * @param values (readonly (string | undefined)[]): the values; undefined is skipped.
 * @return (Map<string, number>): each value with its count.
 */
function tally(values: readonly (string | undefined)[]): Map<string, number> {
  const found = new Map<string, number>();
  for (const value of values) if (value !== undefined) found.set(value, (found.get(value) ?? 0) + 1);
  return found;
}

/**
 * Read the counts of the given names, in their order.
 *
 * @param found (Map<string, number>): the counts.
 * @param names (readonly string[]): the names to keep.
 * @return (Record<string, number>): each name with its count.
 */
function pick(found: Map<string, number>, names: readonly string[]): Record<string, number> {
  return Object.fromEntries(names.map((name) => [name, found.get(name) ?? 0]));
}

/**
 * Count the stored items behind each type, property, and endpoint type a suggested schema lists.
 *
 * @param draft (ParsedSchema): the suggested schema.
 * @param entities (Map<string, Entity[]>): the entities of each type by suggested name.
 * @param relations (Map<string, Relation[]>): the current relations of each type.
 * @param typeOf (Map<string, string>): the suggested type name of each entity id.
 * @return (SchemaCounts): the counts, in the order the schema lists them.
 */
function suggestionCounts(
  draft: ParsedSchema,
  entities: Map<string, Entity[]>,
  relations: Map<string, Relation[]>,
  typeOf: Map<string, string>,
): SchemaCounts {
  const byType = new Map([...relations].map(([rtype, members]) => [normalizeRelType(rtype), members]));
  return {
    entities: Object.fromEntries(
      draft.entities.map((e) => {
        const members = entities.get(e.name)!;
        return [e.name, { count: members.length, properties: heldCounts(members, e.properties) }];
      }),
    ),
    relations: Object.fromEntries(
      draft.relations.map((rel) => {
        const members = byType.get(normalizeRelType(rel.type))!;
        const counted: RelationTypeCount = {
          count: members.length,
          from_types: pick(tally(members.map((r) => typeOf.get(r.from_entity))), rel.from.types),
          to_types: pick(tally(members.map((r) => typeOf.get(r.to_entity))), rel.to.types),
          properties: heldCounts(members, rel.properties),
        };
        return [rel.type, counted];
      }),
    ),
  };
}

/**
 * Keep only what a schema does not declare: new types, relation types, endpoint types, and properties.
 *
 * @param schema (ParsedSchema): the graph schema.
 * @param entities (Map<string, SuggestedEntity>): the suggested entity types by schema name.
 * @param relations (Map<string, SuggestedRelation>): the suggested relation types by schema type.
 * @return ([SuggestedEntity[], SuggestedRelation[]]): the entity and relation types left, in name order; a declared type keeps only its new properties, and appears bare when a new endpoint names it.
 */
function undeclared(
  schema: ParsedSchema,
  entities: Map<string, SuggestedEntity>,
  relations: Map<string, SuggestedRelation>,
): [SuggestedEntity[], SuggestedRelation[]] {
  const index = entityIndex(schema);
  const declaredRelations = relationIndex(schema);
  const kept = new Map<string, SuggestedEntity>();
  for (const [name, ent] of entities) {
    const declared = index.get(name);
    const known = new Set(declared ? propertySpecs(declared, index).map((s) => s.name) : []);
    const properties = ent.properties.filter((p) => !known.has(p.name));
    if (declared === undefined || properties.length) kept.set(name, { name, properties });
  }
  const newRelations: SuggestedRelation[] = [];
  for (const rtype of [...relations.keys()].sort(comparePy)) {
    const rel = relations.get(rtype)!;
    const declared = declaredRelations.get(normalizeRelType(rtype));
    if (declared === undefined) {
      newRelations.push(rel);
      continue;
    }
    const sideTypes = (end: ParsedEndpoint, seen: string[]): { types: string[] } => {
      const allowed = new Set(end.types.map((t) => canonicalEntityType(t, schema)));
      const covered = (t: string): boolean =>
        index.has(t) && [...lineage(index.get(t)!, index)].some((x) => allowed.has(x.name));
      return { types: end.types.length ? seen.filter((t) => !covered(t)) : [] };
    };
    const known = new Set(declared.properties.map((s) => s.name));
    const next: SuggestedRelation = {
      type: declared.type,
      from: sideTypes(declared.from, rel.from.types),
      to: sideTypes(declared.to, rel.to.types),
      properties: rel.properties.filter((p) => !known.has(p.name)),
    };
    if (next.from.types.length || next.to.types.length || next.properties.length) newRelations.push(next);
  }
  for (const rel of newRelations) {
    for (const t of [...rel.from.types, ...rel.to.types]) if (!kept.has(t)) kept.set(t, { name: t, properties: [] });
  }
  return [[...kept.keys()].sort(comparePy).map((k) => kept.get(k)!), newRelations];
}

/**
 * Suggest a schema from stored entities and current relations, or with extend only what the schema lacks.
 *
 * Entity types that differ only in letter case are one type, named by the spelling most entities use.
 *
 * @param entities (readonly Entity[]): every stored entity; placeholders are left out.
 * @param relations (readonly Relation[]): every current relation.
 * @param schema (ParsedSchema | null): the graph schema; with extend, stored types are first renamed as it names them.
 * @param extend (boolean): return only the types, endpoint types, and properties the schema does not declare.
 * @param minCount (number): the fewest items a type or property needs to be suggested.
 * @return (SchemaSuggestion): the suggested schema, every list in name order, with its counts.
 */
export function suggestFromGraph(
  entities: readonly Entity[],
  relations: readonly Relation[],
  schema: ParsedSchema | null,
  extend: boolean,
  minCount: number,
): SchemaSuggestion {
  const rename = extend ? schema : null;
  const groups = new Map<string, Array<[string, Entity]>>();
  for (const ent of entities) {
    if (ent.placeholder) continue;
    const etype = canonicalEntityType(ent.type, rename);
    const key = casefold(etype);
    const group = groups.get(key) ?? [];
    group.push([etype, ent]);
    groups.set(key, group);
  }
  const typeOf = new Map<string, string>();
  const found = new Map<string, SuggestedEntity>();
  const named = new Map<string, Entity[]>();
  for (const members of groups.values()) {
    if (members.length < minCount) continue;
    const spellings = tally(members.map(([etype]) => etype));
    const name = [...spellings.keys()].sort((a, b) => spellings.get(b)! - spellings.get(a)! || comparePy(a, b))[0]!;
    for (const [, ent] of members) typeOf.set(ent.id, name);
    named.set(
      name,
      members.map(([, ent]) => ent),
    );
    found.set(name, {
      name,
      properties: suggestProperties(
        members.map(([, e]) => e.properties),
        minCount,
      ),
    });
  }
  const byType = new Map<string, Relation[]>();
  for (const rel of relations) {
    const rtype = canonicalRelationType(rel.type, rename);
    const group = byType.get(rtype) ?? [];
    group.push(rel);
    byType.set(rtype, group);
  }
  const ends = (ids: string[]): { types: string[] } => ({
    types: [...new Set(ids.filter((id) => typeOf.has(id)).map((id) => typeOf.get(id)!))].sort(comparePy),
  });
  const foundRelations = new Map<string, SuggestedRelation>();
  for (const [rtype, members] of byType) {
    if (members.length < minCount) continue;
    foundRelations.set(rtype, {
      type: rtype,
      from: ends(members.map((r) => r.from_entity)),
      to: ends(members.map((r) => r.to_entity)),
      properties: suggestProperties(
        members.map((r) => r.properties),
        minCount,
      ),
    });
  }
  const sorted = <T>(map: Map<string, T>): T[] => [...map.keys()].sort(comparePy).map((k) => map.get(k)!);
  const [ents, rels] =
    schema !== null && extend ? undeclared(schema, found, foundRelations) : [sorted(found), sorted(foundRelations)];
  const draft = asSchema({ entities: ents, relations: rels })!;
  return { draft, counts: suggestionCounts(draft, named, byType, typeOf) };
}
