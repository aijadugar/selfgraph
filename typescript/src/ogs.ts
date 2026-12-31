import { ValidationError } from "./errors.js";
import { claim } from "./export.js";
import { normalizeRelType, slug } from "./ids.js";
import { casefold } from "./internal/casefold.js";
import { log } from "./internal/log.js";
import { patternAtoms } from "./internal/pattern.js";
import { isPlainObject, pyRepr, pyStrip } from "./internal/py.js";
import { asInput } from "./models.js";
import { asSchema, type ParsedSchema, Schema } from "./schema.js";
import { addLost, lineage, type SchemaImport } from "./schemaImport.js";
import { typeName } from "./validate.js";

type Obj = Record<string, unknown>;
type Term = ParsedSchema["entities"][number] | ParsedSchema["relations"][number];
type End = { types: string[]; min_count: number | null; max_count: number | null };
type Link = {
  type: string;
  from: End;
  to: End;
  description: string | null;
  aliases: string[];
  properties: Obj[];
};

const OGS_SCHEMA = "https://neo4j.com/docs/ontology-graph-spec/3.1.0/schema.json";
const URL = /^https:\/\/neo4j\.com\/docs\/ontology-graph-spec\/[123](?:\.[0-9]+)*(?:\/schema\.json)?\/?$/;
const URL_WANTED = `the schema URL of OGS version 1, 2 or 3, such as ${OGS_SCHEMA}`;
const KIND = "'EXISTS', 'KEY', 'PROPERTY_TYPE' or 'UNIQUE'";
const EXPORT = new Map<string, string>([
  ["string", "STRING"],
  ["integer", "INTEGER"],
  ["float", "FLOAT"],
  ["boolean", "BOOLEAN"],
  ["datetime", "ZONED DATETIME"],
  ["json", "ANY"],
]);
const IMPORT = new Map<string, string>([
  ["STRING", "string"],
  ["INTEGER", "integer"],
  ["INTEGER8", "integer"],
  ["INTEGER16", "integer"],
  ["INTEGER32", "integer"],
  ["FLOAT", "float"],
  ["FLOAT32", "float"],
  ["BOOLEAN", "boolean"],
  ["DATE", "datetime"],
  ["LOCAL DATETIME", "datetime"],
  ["ZONED DATETIME", "datetime"],
  ["UUID", "string"],
  ["ANY", "json"],
]);
const COUNTS = ["min_count", "max_count"] as const;
const ENDS = ["from", "to"] as const;
const NODE = ["label", "labels", "properties", "constraints", "description", "aliases", "reference", "extensions"];
const REL = ["type", "from", "to", "properties", "constraints", "description", "aliases", "reference", "extensions"];
const PROP = [
  "name",
  "type",
  "description",
  "must_exist",
  "unique",
  "key",
  "pattern",
  "one_of",
  "aliases",
  "reference",
  "dimension",
  "extensions",
];
const TOP = ["schema", "version", "id", "name", "description", "nodes", "relationships", "extensions"];
const OK = new Map<string, (value: unknown) => boolean>([
  ["an object", isPlainObject],
  ["a list", Array.isArray],
  ["a string", (value) => typeof value === "string"],
  ["a non-empty string", (value) => typeof value === "string" && pyStrip(value) !== ""],
  ["true or false", (value) => typeof value === "boolean"],
  ["a whole number of at least 0", (value) => typeof value === "number" && Number.isInteger(value) && value >= 0],
]);

/**
 * Raise a ValidationError for a value of the wrong kind.
 *
 * @param where (string): its location.
 * @param wanted (string): what it must be.
 * @param value (unknown): the value.
 * @return (never): nothing.
 */
function fail(where: string, wanted: string, value: unknown): never {
  const got = isPlainObject(value) || Array.isArray(value) ? typeName(value) : pyRepr(value);
  throw new ValidationError(`${where} must be ${wanted}, got ${got}`, { field: where });
}

/**
 * Read a value of the given kind, treating null and "" as absent when optional.
 *
 * @param value (unknown): the value.
 * @param where (string): its location.
 * @param wanted (string): a key of OK.
 * @param optional (boolean): whether absence is allowed.
 * @return (unknown): the value, or null / {} / [] when absent.
 */
function read(value: unknown, where: string, wanted: string, optional = true): unknown {
  if (value === undefined || value === null || value === "") {
    if (optional) return wanted === "an object" ? {} : wanted === "a list" ? [] : null;
    fail(where, wanted, value ?? null);
  }
  if (!OK.get(wanted)!(value)) fail(where, wanted, value);
  return value;
}

/**
 * Read an optional list of strings.
 *
 * @param value (unknown): the value.
 * @param where (string): its location.
 * @param blank (boolean): whether an empty string is allowed.
 * @return (string[]): the strings.
 */
function names(value: unknown, where: string, blank = false): string[] {
  const listed: string[] = [];
  for (const [i, item] of (read(value, where, "a list") as unknown[]).entries()) {
    const at = `${where}[${i}]`;
    if (blank) {
      if (typeof item !== "string") fail(at, "a string", item);
      listed.push(item);
    } else {
      listed.push(read(item, at, "a non-empty string", false) as string);
    }
  }
  return listed;
}

/**
 * Warn about keys and extensions the mapping does not keep.
 *
 * @param raw (Obj): the object.
 * @param known (readonly string[]): the keys that are read.
 * @param where (string): its location.
 * @param warnings (string[]): the running warnings.
 * @return (void): nothing.
 */
function keys(raw: Obj, known: readonly string[], where: string, warnings: string[]): void {
  const extra = read(raw.extensions, `${where}.extensions`, "an object") as Obj;
  const empty = (item: unknown) =>
    item == null || (isPlainObject(item) && !Object.keys(item).length) || (Array.isArray(item) && !item.length);
  const lost = Object.keys(raw).filter((key) => !known.includes(key));
  lost.push(...Object.keys(extra).filter((key) => !empty(extra[key])));
  addLost(where, lost, warnings);
}

/**
 * Log a name or description longer than the OGS limit, without shortening it.
 *
 * @param where (string): the field.
 * @param text (string | null | undefined): the text.
 * @param limit (number): the limit in code points.
 * @return (void): nothing.
 */
function long(where: string, text: string | null | undefined, limit: number): void {
  if (text != null && Array.from(text).length > limit) log(`ogs export: ${where} is longer than ${limit} characters`);
}

/**
 * Report whether a pattern ends with an unescaped dollar sign.
 *
 * @param pattern (string): the OGS pattern.
 * @return (boolean): true when the last character is an end anchor.
 */
function endAnchor(pattern: string): boolean {
  if (!pattern.endsWith("$")) return false;
  let slashes = 0;
  for (let i = pattern.length - 2; i >= 0 && pattern[i] === "\\"; i--) slashes += 1;
  return slashes % 2 === 0;
}

/**
 * Turn an OGS search pattern into a whole-value pattern SelfGraph can apply.
 *
 * @param pattern (string): the OGS pattern.
 * @return (string | null): the whole-value pattern, or null when the subset cannot say the same.
 */
function wholePattern(pattern: string): string | null {
  const start = pattern.startsWith("^");
  const end = endAnchor(pattern);
  let body = pattern.slice(start ? 1 : 0, end ? -1 : undefined);
  if (!start) body = `.*${body}`;
  if (!end) body = `${body}.*`;
  return body && patternAtoms(body) ? body : null;
}

/**
 * Render the description, aliases, and properties of an entity or relation type.
 *
 * @param kind (string): the term's kind.
 * @param name (string): its name.
 * @param spec (Term): the term.
 * @param extra (Obj): other fields left out.
 * @return (Obj): the fields that are set.
 */
function term(kind: string, name: string, spec: Term, extra: Obj): Obj {
  const fields: Obj = {
    synonyms: spec.synonyms,
    ...extra,
    "certified flag": spec.certified,
    "closed flag": spec.closed,
  };
  const entries: [string, Obj][] = [];
  for (const prop of spec.properties) {
    const rules: Obj = {};
    if (prop.enum?.length) rules.one_of = [...prop.enum];
    fields[`${prop.name} pattern`] = Boolean(prop.enum?.length) && prop.pattern != null;
    if (prop.pattern != null && !prop.enum?.length) rules.pattern = `^${prop.pattern}$`;
    fields[`${prop.name} minimum`] = prop.minimum != null;
    fields[`${prop.name} maximum`] = prop.maximum != null;
    const body: Obj = { type: EXPORT.get(prop.type) };
    if (prop.description) body.description = prop.description;
    if (prop.required) body.must_exist = true;
    entries.push([prop.name, { ...body, ...rules }]);
    long(`${prop.name} name`, prop.name, 256);
    long(`${prop.name} description`, prop.description, 8192);
  }
  const properties = Object.fromEntries(entries);
  const dropped = Object.entries(fields)
    .filter(([, value]) => (Array.isArray(value) ? value.length > 0 : Boolean(value)))
    .map(([field]) => field);
  if (dropped.length) log(`ogs export: the ${dropped.join(", ")} of ${kind} ${name} are left out`);
  long(`${kind} ${name}`, name, 256);
  long(`${kind} ${name} description`, spec.description, 8192);
  const shared: Obj = {};
  if (spec.description) shared.description = spec.description;
  if (spec.aliases.length) shared.aliases = [...spec.aliases];
  if (Object.keys(properties).length) shared.properties = properties;
  return shared;
}

/**
 * List the ancestor names of an entity type, nearest first.
 *
 * @param parent (string | null | undefined): its parent.
 * @param parents (Map<string, string | null>): each type's parent.
 * @return (string[]): the ancestors.
 */
function implied(parent: string | null | undefined, parents: Map<string, string | null>): string[] {
  const names: string[] = [];
  let current = parent ?? null;
  while (current) {
    names.push(current);
    current = parents.get(current) ?? null;
  }
  return names;
}

/**
 * Render the entity types as OGS nodes.
 *
 * @param schema (ParsedSchema): the schema.
 * @return ([string, Obj][]): the nodes by name.
 */
function writeNodes(schema: ParsedSchema): [string, Obj][] {
  const parents = new Map(schema.entities.map(({ name, parent }) => [name, parent ?? null]));
  return schema.entities.map((entity) => {
    const source = entity.mappings.find((mapping) => mapping.source && !mapping.table && !mapping.column);
    const ancestors = implied(entity.parent, parents);
    const node: Obj = ancestors.length
      ? { labels: { identifier: entity.name, implied: ancestors } }
      : { label: entity.name };
    const lostFields = {
      mappings: entity.mappings.filter((mapping) => mapping !== source),
      definitions: entity.definitions,
    };
    return [
      entity.name,
      {
        ...node,
        ...term("entity type", entity.name, entity, lostFields),
        ...(source ? { reference: source.source } : {}),
      },
    ];
  });
}

/**
 * Keep a count only when the other end has at most one type.
 *
 * @param relation (ParsedSchema["relations"][number]): the relation type.
 * @return ([Obj, Record<"from" | "to", Obj>]): the dropped count fields, and the counts kept on each side.
 */
function relCounts(relation: ParsedSchema["relations"][number]): [Obj, Record<"from" | "to", Obj>] {
  const lostFields: Obj = {};
  const counts: Record<"from" | "to", Obj> = { from: {}, to: {} };
  for (const side of ENDS) {
    const many = (side === "from" ? relation.to.types : relation.from.types).length > 1;
    for (const key of COUNTS) {
      const value = relation[side][key];
      if (value == null) continue;
      if (many) lostFields[`${side}.${key}`] = true;
      else counts[side][key] = value;
    }
  }
  return [lostFields, counts];
}

/**
 * Render the relation types as OGS relationships, one per from and to pair.
 *
 * @param schema (ParsedSchema): the schema.
 * @return ([string, Obj][]): the relationships by key.
 */
function writeRels(schema: ParsedSchema): [string, Obj][] {
  const relationships: [string, Obj][] = [];
  const taken = new Set<string>();
  const known = new Set(schema.entities.map((entity) => entity.name));
  const end = (name: string) => (!name ? {} : known.has(name) ? { node: name } : { label: name });
  for (const relation of schema.relations) {
    const type = normalizeRelType(relation.type);
    const froms = relation.from.types.length ? relation.from.types : [""];
    const tos = relation.to.types.length ? relation.to.types : [""];
    const [lostFields, counts] = relCounts(relation);
    const shared = term("relation", type, relation, lostFields);
    const pairs = froms.flatMap((from) => tos.map((to) => [from, to] as const));
    for (const [from, to] of pairs) {
      const key = pairs.length === 1 ? type : [type, from || "Any", to || "Any"].join("__");
      relationships.push([
        claim([key], taken),
        { type, from: { ...end(from), ...counts.from }, to: { ...end(to), ...counts.to }, ...shared },
      ]);
    }
  }
  return relationships;
}

/**
 * Render a schema as an Ontology Graph Specification document (3.1.0).
 *
 * @param raw (Schema | ParsedSchema): the schema.
 * @return (Obj): the OGS document.
 */
export function toOgs(raw: Schema | ParsedSchema): Obj {
  const schema = asSchema(raw)!;
  const ident = slug(schema.name ?? "") || "selfgraph";
  const version = schema.version || "1";
  const out: Obj = { schema: OGS_SCHEMA, version, id: ident };
  if (schema.name) out.name = schema.name;
  long("id", ident, 256);
  long("name", schema.name, 256);
  long("version", schema.version, 256);
  return {
    ...out,
    nodes: Object.fromEntries(writeNodes(schema)),
    relationships: Object.fromEntries(writeRels(schema)),
  };
}

/**
 * Map an OGS property type to a SelfGraph type.
 *
 * @param given (unknown): the declared type, or null.
 * @param pattern (string | null): the pattern, if any.
 * @param listed (string[]): the one_of values.
 * @param where (string): the property location.
 * @param warnings (string[]): the running warnings.
 * @return (string): the SelfGraph type.
 */
function propKind(given: unknown, pattern: string | null, listed: string[], where: string, warnings: string[]): string {
  const mapped = IMPORT.get(String(given ?? "").replaceAll("_", " "));
  const kind = given == null && (pattern || listed.length) ? "string" : (mapped ?? "json");
  if (given == null) warnings.push(`${where}: has no type, so it is read as ${kind}`);
  else if (given !== EXPORT.get(kind) && String(given).replaceAll("_", " ") !== EXPORT.get(kind)) {
    warnings.push(`${where}: type ${given} is read as ${kind}`);
  }
  return kind;
}

/**
 * Read one property.
 *
 * @param name (string): the map key.
 * @param raw (unknown): the property.
 * @param where (string): its location.
 * @param named (boolean): whether a 1.x name field is the real name.
 * @param warnings (string[]): the running warnings.
 * @return (Obj): the property, ready to validate.
 */
function property(name: string, raw: unknown, where: string, named: boolean, warnings: string[]): Obj {
  const item = read(raw, where, "an object", false) as Obj;
  keys(item, PROP, where, warnings);
  const own = read(item.name, `${where}.name`, "a string") as string | null;
  const given = item.type;
  if (given != null) read(given, `${where}.type`, "a string", false);
  const pattern = read(item.pattern, `${where}.pattern`, "a string") as string | null;
  const listed = names(item.one_of, `${where}.one_of`, true);
  const kind = propKind(given, pattern, listed, where, warnings);
  if (own && !named) addLost(where, ["name"], warnings);
  const whole = pattern && kind === "string" ? wholePattern(pattern) : null;
  const dropped: string[] = [];
  if (pattern && whole == null) dropped.push(`pattern ${pattern}`);
  if (listed.length && kind !== "string") dropped.push("one_of");
  const key = read(item.key, `${where}.key`, "true or false");
  const unique = read(item.unique, `${where}.unique`, "true or false");
  if (key || unique) dropped.push("uniqueness");
  for (const field of ["aliases", "reference"] as const) if (item[field]) dropped.push(field);
  if (item.dimension != null) dropped.push("dimension");
  addLost(where, dropped, warnings);
  return {
    name: named && own ? own : name,
    type: kind,
    description: read(item.description, `${where}.description`, "a string"),
    required: Boolean(read(item.must_exist, `${where}.must_exist`, "true or false") || key),
    enum: kind === "string" && listed.length ? listed : null,
    pattern: whole,
  };
}

/**
 * Apply one constraint to the properties it names.
 *
 * @param raw (unknown): the constraint.
 * @param at (string): its location.
 * @param properties (Map<string, Obj>): the properties by declared name.
 * @param warnings (string[]): the running warnings.
 * @return (void): nothing.
 */
function constraint(raw: unknown, at: string, properties: Map<string, Obj>, warnings: string[]): void {
  const item = read(raw, at, "an object", false) as Obj;
  if (!["EXISTS", "KEY", "PROPERTY_TYPE", "UNIQUE"].includes(item.type as string)) {
    fail(`${at}.type`, KIND, item.type ?? null);
  }
  const covered = names(read(item.properties, `${at}.properties`, "a list", false), `${at}.properties`);
  const dropped = [
    ...(item.type === "EXISTS" ? [] : [item.type === "PROPERTY_TYPE" ? "PROPERTY_TYPE" : "uniqueness"]),
    ...covered.filter((name) => !properties.has(name)).map((name) => `undeclared property ${name}`),
    ...(item.name ? ["name"] : []),
  ];
  keys(item, ["type", "properties", "name", "extensions"], at, warnings);
  addLost(at, dropped, warnings);
  if (item.type === "EXISTS" || item.type === "KEY") {
    for (const name of covered) if (properties.has(name)) properties.get(name)!.required = true;
  }
}

/**
 * Read the description, aliases, and properties of a node or relationship.
 *
 * @param raw (Obj): the node or relationship.
 * @param where (string): its location.
 * @param named (boolean): whether a 1.x property name is the real name.
 * @param warnings (string[]): the running warnings.
 * @return (Obj): the shared fields.
 */
function fields(raw: Obj, where: string, named: boolean, warnings: string[]): Obj {
  const properties = new Map<string, Obj>();
  const seen = new Set<string>();
  const declared = read(raw.properties, `${where}.properties`, "an object") as Obj;
  for (const [key, item] of Object.entries(declared)) {
    const at = `${where}.properties.${key}`;
    const prop = property(
      read(key, `${where}.properties key`, "a non-empty string", false) as string,
      item,
      at,
      named,
      warnings,
    );
    if (seen.has(prop.name as string)) {
      throw new ValidationError(`${at}: property ${pyRepr(prop.name)} is declared twice`, { field: at });
    }
    seen.add(prop.name as string);
    properties.set(key, prop);
  }
  const constraints = read(raw.constraints, `${where}.constraints`, "an object") as Obj;
  for (const key of Object.keys(constraints))
    constraint(constraints[key], `${where}.constraints.${key}`, properties, warnings);
  return {
    description: read(raw.description, `${where}.description`, "a string"),
    aliases: names(raw.aliases, `${where}.aliases`),
    properties: [...properties.values()].map((prop) => ({
      name: prop.name,
      type: prop.type,
      description: prop.description,
      required: prop.required,
      ...(prop.enum ? { enum: prop.enum } : {}),
      ...(prop.pattern ? { pattern: prop.pattern } : {}),
    })),
  };
}

/**
 * Pick the implied label that covers the others as the parent.
 *
 * @param name (string): the entity name.
 * @param impliedLabels (string[]): its implied labels.
 * @param declared (Set<string>): the entity names in the document.
 * @param lines (Map<string, Set<string>>): each declared type with its implied labels.
 * @return (string | null): the parent, or null when there is no single one.
 */
function parentOf(
  name: string,
  impliedLabels: string[],
  declared: Set<string>,
  lines: Map<string, Set<string>>,
): string | null {
  const above = impliedLabels.filter((label) => declared.has(label) && label !== name);
  const found = above.filter(
    (label) => !lines.get(label)!.has(name) && above.every((other) => lines.get(label)!.has(other)),
  );
  return found.length === 1 ? found[0]! : null;
}

/**
 * Give a repeated property the type its parent type gives it, as a child cannot change it.
 *
 * @param raws (Obj): the nodes by id.
 * @param parsed (Map<string, Obj>): the entity types by node id, updated in place.
 * @param lines (Map<string, Set<string>>): each type with its implied labels.
 * @param warnings (string[]): the running warnings.
 * @return (void): nothing.
 */
function takeParentTypes(
  raws: Obj,
  parsed: Map<string, Obj>,
  lines: Map<string, Set<string>>,
  warnings: string[],
): void {
  const parents = new Map(
    [...parsed.values()].map((entity) => [entity.name as string, entity.parent as string | null]),
  );
  const kinds = new Map(
    [...parsed.values()].map((entity) => [
      entity.name as string,
      new Map((entity.properties as Obj[]).map((prop) => [prop.name as string, prop])),
    ]),
  );
  const replaced = new Set<string>();
  const depth = (entity: Obj) => lines.get(entity.name as string)!.size;
  for (const [key, entity] of [...parsed].sort((a, b) => depth(a[1]) - depth(b[1]))) {
    const given = Object.entries(((raws[key] as Obj).properties ?? {}) as Record<string, Obj>);
    for (const [i, prop] of (entity.properties as Obj[]).entries()) {
      const name = prop.name as string;
      let above = entity.parent as string | null;
      while (above && !kinds.get(above)!.has(name)) above = parents.get(above)!;
      const kind = above ? kinds.get(above)!.get(name)!.type : prop.type;
      if (kind === prop.type) continue;
      const [label, item] = given[i]!;
      const where = `nodes.${key}.properties.${label}`;
      const said = item.type != null ? `type ${item.type} is` : "has no type, so it is";
      replaced.add(`${where}: ${said} read as ${prop.type}`);
      warnings.push(`${where}: ${said} read as ${kind}, as in ${above}`);
      addLost(
        where,
        [...(prop.enum ? ["one_of"] : []), ...(prop.pattern ? [`pattern ${item.pattern}`] : [])],
        warnings,
      );
      prop.type = kind;
      delete prop.enum;
      delete prop.pattern;
    }
  }
  const kept = warnings.filter((warning) => !replaced.has(warning));
  warnings.length = 0;
  for (const warning of kept) warnings.push(warning);
}

/**
 * Read the nodes as entity types.
 *
 * @param raws (Obj): the nodes by id.
 * @param named (boolean): whether a 1.x property name is the real name.
 * @param warnings (string[]): the running warnings.
 * @return ([Map<string, Obj>, Map<string, Set<string>>, Map<string, Set<string>>, Map<string, string>]): the entity types by node id, sure labels, optional labels, and the location of each type.
 */
function readNodes(
  raws: Obj,
  named: boolean,
  warnings: string[],
): [Map<string, Obj>, Map<string, Set<string>>, Map<string, Set<string>>, Map<string, string>] {
  const parsed = new Map<string, Obj>();
  const impliedLabels = new Map<string, string[]>();
  const optional = new Map<string, Set<string>>();
  const taken = new Map<string, string>();
  const places = new Map<string, string>();
  for (const [key, item] of Object.entries(raws)) {
    const where = `nodes.${key}`;
    const raw = read(item, where, "an object", false) as Obj;
    const labels = read(raw.labels, `${where}.labels`, "an object") as Obj;
    const identifier = read(labels.identifier, `${where}.labels.identifier`, "a string") as string | null;
    const label = read(raw.label, `${where}.label`, "a string") as string | null;
    const name = identifier || label || (read(key, "nodes key", "a non-empty string", false) as string);
    if (taken.has(name)) {
      throw new ValidationError(`${where}: label ${pyRepr(name)} is declared twice`, { field: `${where}.label` });
    }
    taken.set(name, key);
    places.set(name, where);
    impliedLabels.set(name, names(labels.implied, `${where}.labels.implied`));
    optional.set(name, new Set(names(labels.optional, `${where}.labels.optional`)));
    keys(raw, NODE, where, warnings);
    keys(labels, ["identifier", "implied", "optional", "extensions"], `${where}.labels`, warnings);
    const lost: string[] = [];
    if (identifier && label && identifier !== label) lost.push(`identifier ${identifier}`, `label ${label}`);
    lost.push(...[...optional.get(name)!].map((item) => `optional label ${item}`));
    addLost(where, lost, warnings);
    const reference = read(raw.reference, `${where}.reference`, "a string") as string | null;
    parsed.set(key, {
      name,
      parent: null,
      mappings: reference ? [{ source: reference }] : [],
      ...fields(raw, where, named, warnings),
    });
  }
  const declared = new Set(impliedLabels.keys());
  const lines = new Map([...impliedLabels.keys()].map((name) => [name, lineage(name, impliedLabels)]));
  const sure = new Map([...impliedLabels.keys()].map((name) => [name, new Set([...lines.get(name)!, name])]));
  for (const [key, entity] of parsed) {
    const name = entity.name as string;
    entity.parent = parentOf(name, impliedLabels.get(name) ?? [], declared, lines);
    const above = (impliedLabels.get(name) ?? []).filter((label) => declared.has(label) && label !== name);
    if (above.length && entity.parent == null) {
      warnings.push(`nodes.${key}: implied labels ${above.join(", ")} name no single parent`);
    }
    addLost(
      `nodes.${key}`,
      (impliedLabels.get(name) ?? [])
        .filter((item) => item !== name && !declared.has(item))
        .map((item) => `implied label ${item}`),
      warnings,
    );
  }
  takeParentTypes(raws, parsed, lines, warnings);
  return [parsed, sure, optional, places];
}

/**
 * Find the entity types a relationship label names, dropping a parent that also has the label.
 *
 * @param label (string): the label.
 * @param byName (Map<string, Obj>): the entity types by name.
 * @param labels (Map<string, Set<string>>): the labels of each type.
 * @param index (Map<string, Set<string>>): the entity names for each label.
 * @param order (Map<string, number>): the declared position of each type.
 * @return (string[]): the entity names.
 */
function matchLabel(
  label: string,
  byName: Map<string, Obj>,
  labels: Map<string, Set<string>>,
  index: Map<string, Set<string>>,
  order: Map<string, number>,
): string[] {
  const found = index.get(label) ?? new Set<string>();
  const types = [...found].filter((name) => {
    const entity = byName.get(name)!;
    return !entity.parent || !labels.get(entity.parent as string)!.has(label);
  });
  return types.sort((a, b) => order.get(a)! - order.get(b)!);
}

/**
 * Resolve one relationship end to entity types.
 *
 * @param node (string | null): the node id, if given.
 * @param label (string | null): the label, if given.
 * @param where (string): its location.
 * @param entities (Map<string, Obj>): the entity types by node id.
 * @param byName (Map<string, Obj>): the entity types by name.
 * @param sure (Map<string, Set<string>>): the identifier and implied labels of each type.
 * @param optional (Map<string, Set<string>>): the optional labels of each type.
 * @param sureIndex (Map<string, Set<string>>): entity names by sure label.
 * @param optionalIndex (Map<string, Set<string>>): entity names by optional label.
 * @param order (Map<string, number>): the declared position of each type.
 * @param dropped (string[]): the running lost names.
 * @return ([string[], boolean]): the types, and whether some of their nodes may lack the label.
 */
function resolveEnd(
  node: string | null,
  label: string | null,
  where: string,
  entities: Map<string, Obj>,
  byName: Map<string, Obj>,
  sure: Map<string, Set<string>>,
  optional: Map<string, Set<string>>,
  sureIndex: Map<string, Set<string>>,
  optionalIndex: Map<string, Set<string>>,
  order: Map<string, number>,
  dropped: string[],
): [string[], boolean] {
  if (node) {
    const found = entities.get(node);
    if (!found) {
      throw new ValidationError(`${where}.node ${pyRepr(node)} is no node in the document`, { field: `${where}.node` });
    }
    const name = found.name as string;
    if (!label || sure.get(name)!.has(label)) return [[name], false];
    dropped.push(`label ${label}`);
    return [[name], true];
  }
  let types = label ? [label] : [];
  let mayLack = false;
  if (label && entities.size) {
    const sureTypes = matchLabel(label, byName, sure, sureIndex, order);
    const optionalTypes = matchLabel(label, byName, optional, optionalIndex, order).filter(
      (name) => !sure.get(name)!.has(label),
    );
    types = [...sureTypes, ...optionalTypes].sort((a, b) => order.get(a)! - order.get(b)!);
    mayLack = optionalTypes.length > 0;
    if (!types.length) {
      throw new ValidationError(`${where}.label ${pyRepr(label)} is no label in the document`, {
        field: `${where}.label`,
      });
    }
  }
  return [types, mayLack];
}

/**
 * Read the counts of one relationship end.
 *
 * @param exact (number | null): the count field.
 * @param low (number | null): min_count.
 * @param high (number | null): max_count.
 * @param mayLack (boolean): whether some nodes of the types may lack the label.
 * @param label (string | null): the label.
 * @param dropped (string[]): the running lost names.
 * @return ([number | null, number | null]): min_count and max_count.
 */
function endCounts(
  exact: number | null,
  low: number | null,
  high: number | null,
  mayLack: boolean,
  label: string | null,
  dropped: string[],
): [number | null, number | null] {
  if (exact != null) {
    if (low != null && low !== exact) dropped.push("min_count");
    if (high != null && high !== exact) dropped.push("max_count");
    low = high = exact;
  }
  if (high === 0) {
    dropped.push("max_count 0");
    high = null;
  }
  if (low != null && high != null && low > high) {
    dropped.push("min_count", "max_count");
    low = high = null;
  }
  if (mayLack) {
    for (const [key, value] of [
      ["min_count", low],
      ["max_count", high],
    ] as const) {
      if (value != null) dropped.push(`${key}, as some nodes may not have label ${label}`);
    }
    if (low != null || high != null) return [null, null];
  }
  return [low, high];
}

/**
 * Read one end of a relationship.
 *
 * @param raw (unknown): the end.
 * @param where (string): its location.
 * @param entities (Map<string, Obj>): the entity types by node id.
 * @param byName (Map<string, Obj>): the entity types by name.
 * @param sure (Map<string, Set<string>>): the identifier and implied labels of each type.
 * @param optional (Map<string, Set<string>>): the optional labels of each type.
 * @param sureIndex (Map<string, Set<string>>): entity names by sure label.
 * @param optionalIndex (Map<string, Set<string>>): entity names by optional label.
 * @param order (Map<string, number>): the declared position of each type.
 * @param warnings (string[]): the running warnings.
 * @return (End): the endpoint.
 */
function readEnd(
  raw: unknown,
  where: string,
  entities: Map<string, Obj>,
  byName: Map<string, Obj>,
  sure: Map<string, Set<string>>,
  optional: Map<string, Set<string>>,
  sureIndex: Map<string, Set<string>>,
  optionalIndex: Map<string, Set<string>>,
  order: Map<string, number>,
  warnings: string[],
): End {
  const end = read(raw, where, "an object", false) as Obj;
  keys(end, ["node", "label", "count", "min_count", "max_count"], where, warnings);
  const node = read(end.node, `${where}.node`, "a string") as string | null;
  const label = read(end.label, `${where}.label`, "a string") as string | null;
  const exact = read(end.count, `${where}.count`, "a whole number of at least 0") as number | null;
  const low = read(end.min_count, `${where}.min_count`, "a whole number of at least 0") as number | null;
  const high = read(end.max_count, `${where}.max_count`, "a whole number of at least 0") as number | null;
  const dropped: string[] = [];
  const [types, mayLack] = resolveEnd(
    node,
    label,
    where,
    entities,
    byName,
    sure,
    optional,
    sureIndex,
    optionalIndex,
    order,
    dropped,
  );
  const [minCount, maxCount] = endCounts(exact, low, high, mayLack, label, dropped);
  addLost(where, dropped, warnings);
  return { types, min_count: minCount, max_count: maxCount };
}

/**
 * Index entity names by each label they may have.
 *
 * @param labels (Map<string, Set<string>>): the labels of each type.
 * @return (Map<string, Set<string>>): the entity names for each label.
 */
function byLabel(labels: Map<string, Set<string>>): Map<string, Set<string>> {
  const index = new Map<string, Set<string>>();
  for (const [name, line] of labels) {
    for (const label of line) {
      if (!index.has(label)) index.set(label, new Set());
      index.get(label)!.add(name);
    }
  }
  return index;
}

/**
 * Return the entity types an end matches, or null when it matches every type.
 *
 * @param types (string[]): the end types.
 * @param index (Map<string, Set<string>>): entity names by label.
 * @return (Set<string> | null): the matched names, or null for an open end.
 */
function matched(types: string[], index: Map<string, Set<string>>): Set<string> | null {
  if (!types.length) return null;
  const names = new Set<string>();
  for (const label of types) {
    const found = index.get(label);
    if (found) for (const name of found) names.add(name);
    else names.add(label);
  }
  return names;
}

/**
 * Report whether one entity type sits at this end of two relationships.
 *
 * @param group (Link[]): the relationships of one type.
 * @param side ("from" | "to"): from or to.
 * @param index (Map<string, Set<string>>): entity names by label.
 * @return (boolean): true when a count on that end would be stricter after the join.
 */
function shared(group: Link[], side: "from" | "to", index: Map<string, Set<string>>): boolean {
  if (group.length < 2) return false;
  const seen = new Set<string>();
  let openEnd = false;
  for (const link of group) {
    const found = matched(link[side].types, index);
    if (found == null) {
      if (openEnd || seen.size) return true;
      openEnd = true;
      continue;
    }
    if (openEnd && found.size) return true;
    for (const name of found) if (seen.has(name)) return true;
    for (const name of found) seen.add(name);
  }
  return openEnd && seen.size > 0;
}

/**
 * Join one end of the relationships of one type.
 *
 * @param group (Link[]): the relationships.
 * @param side ("from" | "to"): from or to.
 * @param where (string): the relation location.
 * @param together (string): the relationship locations.
 * @param index (Map<string, Set<string>>): entity names by label.
 * @param warnings (string[]): the running warnings.
 * @return (End): the joined end.
 */
function joinSide(
  group: Link[],
  side: "from" | "to",
  where: string,
  together: string,
  index: Map<string, Set<string>>,
  warnings: string[],
): End {
  const ends = group.map((link) => link[side]);
  const lists = ends.map((end) => end.types);
  const types = lists.every((item) => item.length) ? [...new Set(lists.flat())] : [];
  const joined: End = { types, min_count: null, max_count: null };
  const clash = shared(group, side, index);
  for (const key of COUNTS) {
    const same = !clash && ends.every((end) => end[key] === ends[0]![key]);
    if (same) joined[key] = ends[0]![key];
    else if (ends.some((end) => end[key] != null)) {
      warnings.push(`${where}: left out ${side}.${key}, as it does not hold for ${together} together`);
    }
  }
  return joined;
}

/**
 * Join the properties of the relationships of one type.
 *
 * @param group (Link[]): the relationships.
 * @param where (string): the relation location.
 * @param together (string): the relationship locations.
 * @param warnings (string[]): the running warnings.
 * @return (Obj[]): the joined properties.
 */
function joinProperties(group: Link[], where: string, together: string, warnings: string[]): Obj[] {
  const properties = new Map<string, Obj[]>();
  for (const prop of group.flatMap((link) => link.properties)) {
    const name = prop.name as string;
    const held = properties.get(name) ?? [];
    held.push(prop);
    properties.set(name, held);
  }
  return [...properties].map(([name, props]) => {
    const first = props[0]!;
    if (props.length === group.length && props.every((prop) => JSON.stringify(prop) === JSON.stringify(first))) {
      return first;
    }
    const kind = props.every((prop) => prop.type === first.type) ? first.type : "json";
    warnings.push(`${where}: property ${name} is not the same in ${together}, so it is read as optional ${kind}`);
    return { name, type: kind, description: first.description };
  });
}

/**
 * Report whether some relationship allows each from type with each to type.
 *
 * @param group (Link[]): the relationships of one type.
 * @param froms (string[]): the joined from types.
 * @param tos (string[]): the joined to types.
 * @return (boolean): true when the join allows no new pair.
 */
function allPaired(group: Link[], froms: string[], tos: string[]): boolean {
  if (group.length === 1) return true;
  const types = (end: End) => (end.types.length ? end.types : [""]);
  const using = new Map<string, number[]>();
  for (const [i, link] of group.entries()) {
    for (const source of types(link.from)) {
      if (!using.has(source)) using.set(source, []);
      using.get(source)!.push(i);
    }
  }
  const checked = new Set<string>();
  return froms.every((source) => {
    const spots = using.get(source) ?? [];
    const known = checked.size;
    if (checked.add(spots.join()).size === known) return true;
    const targets = new Set(spots.flatMap((i) => types(group[i]!.to)));
    return tos.every((target) => targets.has(target));
  });
}

/**
 * Join the relationships of one type into one relation type.
 *
 * @param links (Map<string, Link>): the relationships by location.
 * @param index (Map<string, Set<string>>): entity names by label.
 * @param warnings (string[]): the running warnings.
 * @return (Obj): the relation type.
 */
function join(links: Map<string, Link>, index: Map<string, Set<string>>, warnings: string[]): Obj {
  const group = [...links.values()];
  const together = [...links.keys()].join(", ");
  const type = group[0]!.type;
  const where = `relation ${type}`;
  const from = joinSide(group, "from", where, together, index, warnings);
  const to = joinSide(group, "to", where, together, index, warnings);
  if (!allPaired(group, from.types.length ? from.types : [""], to.types.length ? to.types : [""])) {
    warnings.push(`${where}: joins ${together}, so each from type allows every to type`);
  }
  const described = [...new Set(group.map((link) => link.description).filter(Boolean))] as string[];
  if (described.length > 1) warnings.push(`${where}: keeps only the first description of ${together}`);
  return {
    type,
    description: described[0] ?? null,
    aliases: [...new Set(group.flatMap((link) => link.aliases))],
    from,
    to,
    properties: joinProperties(group, where, together, warnings),
  };
}

/**
 * Keep the first use of an alias and warn about a later type that repeats it.
 *
 * @param items (Obj[]): the entity or relation types, in document order.
 * @param places (Map<string, string>): the location of each type.
 * @param nameOf ((item: Obj) => string): the type name.
 * @param keyOf ((alias: string) => string): the alias key used for clashes.
 * @param warnings (string[]): the running warnings.
 * @return (void): nothing.
 */
function keepAliases(
  items: Obj[],
  places: Map<string, string>,
  nameOf: (item: Obj) => string,
  keyOf: (alias: string) => string,
  warnings: string[],
): void {
  const owners = new Map<string, Obj>();
  for (const item of items) owners.set(keyOf(nameOf(item)), item);
  for (const item of items) {
    const kept: string[] = [];
    for (const alias of item.aliases as string[]) {
      let key: string;
      try {
        key = keyOf(alias);
      } catch (error) {
        if (!(error instanceof ValidationError)) throw error;
        kept.push(alias);
        continue;
      }
      const owner = owners.get(key);
      if (owner == null || owner === item) {
        owners.set(key, item);
        kept.push(alias);
        continue;
      }
      warnings.push(`${places.get(nameOf(item))}: left out alias ${alias}, as ${nameOf(owner)} already has it`);
    }
    item.aliases = kept;
  }
}

/**
 * Map an Ontology Graph Specification document to schema fields, without validating the schema.
 *
 * @param document (unknown): the parsed OGS document.
 * @return ({ fields: Obj; warnings: string[] }): the schema fields, and a warning for each thing it could not keep.
 */
export function mapOgs(document: unknown): { fields: Obj; warnings: string[] } {
  const data = read(document, "ogs document", "an object", false) as Obj;
  const warnings: string[] = [];
  if (typeof data.schema !== "string" || !URL.test(data.schema)) fail("schema", URL_WANTED, data.schema ?? null);
  if (typeof data.version !== "string") fail("version", "a string", data.version ?? null);
  const version = data.version;
  const ident = read(data.id, "id", "a non-empty string", false) as string;
  const name = read(data.name, "name", "a string") as string | null;
  const named = /\/ontology-graph-spec\/1(?:\.|\/|$)/.test(data.schema as string);
  keys(data, TOP, "document", warnings);
  addLost(
    "document",
    [...(ident !== (slug(name ?? "") || "selfgraph") ? ["id"] : []), ...(data.description ? ["description"] : [])],
    warnings,
  );
  const [entities, sure, optional, places] = readNodes(read(data.nodes, "nodes", "an object") as Obj, named, warnings);
  const labels = new Map([...sure.keys()].map((item) => [item, new Set([...sure.get(item)!, ...optional.get(item)!])]));
  const index = byLabel(labels);
  const byName = new Map([...entities.values()].map((entity) => [entity.name as string, entity]));
  const sureIndex = byLabel(sure);
  const optionalIndex = byLabel(optional);
  const order = new Map([...byName.keys()].map((name, i) => [name, i]));
  const links = new Map<string, Map<string, Link>>();
  const relPlaces = new Map<string, string>();
  const relationships = read(data.relationships, "relationships", "an object") as Obj;
  for (const [key, item] of Object.entries(relationships)) {
    const where = `relationships.${key}`;
    const raw = read(item, where, "an object", false) as Obj;
    const type = normalizeRelType(read(raw.type, `${where}.type`, "a non-empty string", false) as string);
    keys(raw, REL, where, warnings);
    if (raw.reference) addLost(where, ["reference"], warnings);
    const ends = {
      from: readEnd(
        read(raw.from, `${where}.from`, "an object", false),
        `${where}.from`,
        entities,
        byName,
        sure,
        optional,
        sureIndex,
        optionalIndex,
        order,
        warnings,
      ),
      to: readEnd(
        read(raw.to, `${where}.to`, "an object", false),
        `${where}.to`,
        entities,
        byName,
        sure,
        optional,
        sureIndex,
        optionalIndex,
        order,
        warnings,
      ),
    };
    if (!links.has(type)) links.set(type, new Map());
    const sharedFields = fields(raw, where, named, warnings);
    links.get(type)!.set(where, {
      type,
      ...ends,
      description: sharedFields.description as string | null,
      aliases: sharedFields.aliases as string[],
      properties: sharedFields.properties as Obj[],
    });
    if (!relPlaces.has(type)) relPlaces.set(type, where);
  }
  const entityList = [...entities.values()];
  keepAliases(entityList, places, (item) => item.name as string, casefold, warnings);
  const relations = [...links.values()].map((group) => join(group, index, warnings));
  keepAliases(relations, relPlaces, (item) => item.type as string, normalizeRelType, warnings);
  return { fields: { name, version, entities: entityList, relations }, warnings };
}

/**
 * Build a schema from an Ontology Graph Specification document (1.x, 2.x, or 3.x), the inverse of toOgs.
 *
 * @param document (unknown): the parsed OGS document.
 * @return (SchemaImport): the schema, and a warning for each thing it could not keep.
 */
export function fromOgs(document: unknown): SchemaImport {
  const { fields, warnings } = mapOgs(document);
  return {
    schema: asInput(Schema, fields, "schema")!,
    warnings,
  };
}
