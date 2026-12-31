import { ValidationError } from "./errors.js";
import { OSSIE_JSON, OSSIE_TYPES, OSSIE_VERSION } from "./export.js";
import { normalizeRelType } from "./ids.js";
import { pyRepr, pyStr } from "./internal/py.js";
import { asInput } from "./models.js";
import { items, object, text } from "./neo4jSchema.js";
import { type ParsedSchema, Schema } from "./schema.js";
import { typeName } from "./validate.js";

type Obj = Record<string, unknown>;

export interface SchemaImport {
  schema: ParsedSchema;
  warnings: string[];
}

interface Link {
  label: string;
  source: string;
  targets: string[];
  description: string | null;
  caps: { from: number | null; to: number | null };
  exported: boolean;
}

const OSSIE_VALUES = new Map<string, string>([
  ...Object.entries(OSSIE_TYPES).map(([name, ossie]) => [ossie, name] as const),
  ["Date", "datetime"],
  ["Decimal", "float"],
]);
const VALUE_KEYS = ["name", "concept", "type", "extends"];
const ENTITY_KEYS = [...VALUE_KEYS, "description", "relationships"];
const RELATIONSHIP_KEYS = ["name", "description", "roles", "multiplicity", "verbalizes"];

/**
 * List the keys of an object that are not mapped.
 *
 * @param data (Obj): the object.
 * @param known (readonly string[]): the mapped keys.
 * @return (string[]): the other keys.
 */
function others(data: Obj, known: readonly string[]): string[] {
  return Object.keys(data).filter((key) => !known.includes(key));
}

/**
 * Record what one item of the source document holds that a schema cannot.
 *
 * @param where (string): the item.
 * @param names (string[]): what is lost, repeats allowed.
 * @param warnings (string[]): the running warnings, extended in place.
 */
export function addLost(where: string, names: string[], warnings: string[]): void {
  if (names.length) warnings.push(`${where}: left out ${[...new Set(names)].join(", ")}`);
}

/**
 * Read an optional description.
 *
 * @param raw (Obj): the object holding it.
 * @param where (string): its location, for the error message.
 * @return (string | null): the description, null when it is absent or empty.
 */
function described(raw: Obj, where: string): string | null {
  const value = raw.description ?? null;
  if (value !== null && typeof value !== "string") {
    throw new ValidationError(`${where}.description must be a string, got ${typeName(value)}`, {
      field: "description",
    });
  }
  return value || null;
}

/**
 * Collect a concept and every concept it extends, directly or not.
 *
 * @param name (string): the concept.
 * @param bases (Map<string, string[]>): what each concept extends.
 * @return (Set<string>): the names.
 */
export function lineage(name: string, bases: Map<string, string[]>): Set<string> {
  const line = new Set([name]);
  for (const current of line) for (const base of bases.get(current) ?? []) line.add(base);
  return line;
}

/**
 * Join the links of one relation type into one relation, dropping a max_count they do not share.
 *
 * A max_count is also dropped when the join would make it stricter: a cap on the to side counts every from type together, and two links that one entity type has, its own or inherited, would share its cap. Only a document read without loss, whose links are all as the export writes them, keeps the caps it joins.
 *
 * @param rtype (string): the normalized relation type.
 * @param group (Link[]): its links.
 * @param lines (Set<string>[]): each entity type with every type it extends.
 * @param lossless (boolean): the document was read without a warning.
 * @param warnings (string[]): the running warnings, extended in place.
 * @return (Obj): the relation, ready to validate.
 */
function joined(rtype: string, group: Link[], lines: Set<string>[], lossless: boolean, warnings: string[]): Obj {
  const labels = group.map((link) => link.label).join(", ");
  const bySource = new Map<string, Set<string>>();
  for (const link of group) {
    const reached = link.targets.length ? link.targets : [""];
    bySource.set(link.source, new Set([...(bySource.get(link.source) ?? []), ...reached]));
  }
  const reach = [...bySource.values()].map((targets) => JSON.stringify([...targets].sort()));
  const written = [...bySource].flatMap(([source, targets]) =>
    [...targets].map((target) => `${source}.${rtype}${targets.size > 1 ? `_${target}` : ""}`),
  );
  const named = written.length === group.length && group.every((link) => link.exported && written.includes(link.label));
  const alike = new Set(group.map(({ caps }) => `${caps.from} ${caps.to}`)).size === 1;
  const exported = lossless && new Set(reach).size === 1 && named && alike;
  const repeated = !exported && lines.some((line) => group.filter((link) => line.has(link.source)).length > 1);
  if (repeated || new Set(reach).size > 1) {
    warnings.push(`relation ${rtype}: joins ${labels}, so each from type allows every to type`);
  }
  const ends: Record<string, Obj> = { from: {}, to: {} };
  for (const side of ["from", "to"] as const) {
    const caps = group.map((link) => link.caps[side]);
    const stricter = repeated || (side === "to" && bySource.size > 1 && !exported);
    if (new Set(caps).size === 1 && !stricter) ends[side] = { max_count: caps[0] };
    else if (caps.some(Boolean)) {
      warnings.push(`relation ${rtype}: left out ${side}.max_count, as it does not hold for ${labels} together`);
    }
  }
  const descriptions = new Set(group.map((link) => link.description).filter((value) => value !== null));
  if (descriptions.size > 1) warnings.push(`relation ${rtype}: keeps only the first description of ${labels}`);
  const targets = group.every((link) => link.targets.length) ? group.flatMap((link) => link.targets) : [];
  return {
    type: rtype,
    description: [...descriptions][0] ?? null,
    from: { types: [...bySource.keys()], ...ends.from },
    to: { types: [...new Set(targets)], ...ends.to },
  };
}

/**
 * Find the property type of an Ossie value type through the value types it extends.
 *
 * @param name (string): the value type.
 * @param values (Map<string, string[]>): what each declared value type extends.
 * @param warnings (string[]): the running warnings, extended in place.
 * @return (string): the property type, string when no built-in value type is reached.
 */
function valueType(name: string, values: Map<string, string[]>, warnings: string[]): string {
  const queue = new Set([name]);
  for (const current of queue) {
    const builtIn = values.has(current) ? undefined : OSSIE_VALUES.get(current);
    if (builtIn !== undefined) return builtIn;
    for (const base of values.get(current) ?? []) queue.add(base);
  }
  warnings.push(`value type ${name}: extends no built-in value type, so it is read as string`);
  return "string";
}

/**
 * Tell whether a relationship is verbalized by exactly one given pattern.
 *
 * @param relationship (Obj): the relationship.
 * @param pattern (string): the pattern.
 * @return (boolean): true when it is the only one.
 */
function verbalizedAs(relationship: Obj, pattern: string): boolean {
  const patterns = relationship.verbalizes;
  return Array.isArray(patterns) && patterns.length === 1 && patterns[0] === pattern;
}

/**
 * Tell whether a value type is the one toOssie declares for json properties, whatever its name.
 *
 * @param raw (Obj): the value type concept.
 * @return (boolean): true when it holds exactly what the export writes.
 */
function isJsonType(raw: Obj): boolean {
  const bases = raw.extends;
  return (
    others(raw, ["name", ...Object.keys(OSSIE_JSON)]).length === 0 &&
    raw.description === OSSIE_JSON.description &&
    Array.isArray(bases) &&
    bases.length === 1 &&
    bases[0] === OSSIE_JSON.extends[0]
  );
}

/**
 * Read an Ossie relationship between two entity types.
 *
 * @param owner (string): the concept that declares it.
 * @param name (string): its name.
 * @param target (string): the concept in its one role.
 * @param relationship (Obj): the relationship.
 * @param lost (string[]): what the relationship loses, extended in place.
 * @return ([string, Link]): the normalized relation type and the link.
 */
function ossieLink(owner: string, name: string, target: string, relationship: Obj, lost: string[]): [string, Link] {
  const role = (relationship.roles as Obj[])[0]!;
  const placeholder = target === owner ? `${target}:other` : target;
  const exported = (rtype: string) =>
    verbalizedAs(relationship, `{${owner}} ${rtype.toLowerCase().replaceAll("_", " ")} {${placeholder}}`);
  const base = name.endsWith(`_${target}`) ? name.slice(0, -target.length - 1) : name;
  const rtype = normalizeRelType(base !== name && exported(base) ? base : name);
  if (role.name != null && !(target === owner && role.name === "other")) lost.push("role name");
  if (relationship.verbalizes != null && !exported(rtype)) lost.push("verbalizes");
  const multiplicity = relationship.multiplicity ?? null;
  const link = {
    label: `${owner}.${name}`,
    source: owner,
    targets: target === "Any" ? [] : [target],
    description: described(relationship, `${owner}.${name}`),
    caps: { from: multiplicity === null ? null : 1, to: multiplicity === "OneToOne" ? 1 : null },
    exported: exported(rtype),
  };
  return [rtype, link];
}

/**
 * Read an Ossie relationship to a value type, or one with no other role, as a property.
 *
 * @param owner (string): the concept that declares it.
 * @param name (string): its name.
 * @param target (string): the value type.
 * @param relationship (Obj): the relationship.
 * @param values (Map<string, string[]>): what each declared value type extends.
 * @param jsonTypes (Set<string>): the value types that stand for json.
 * @param lost (string[]): what the relationship loses, extended in place.
 * @param warnings (string[]): the running warnings, extended in place.
 * @return (Obj): the property.
 */
function ossieProperty(
  owner: string,
  name: string,
  target: string,
  relationship: Obj,
  values: Map<string, string[]>,
  jsonTypes: Set<string>,
  lost: string[],
  warnings: string[],
): Obj {
  const role = items(relationship, "roles", `${owner}.${name}`)[0] as Obj | undefined;
  let type = jsonTypes.has(target) ? "json" : valueType(target, values, []);
  if (role && relationship.multiplicity == null) {
    warnings.push(`${owner}.${name}: may hold several values, so it is read as json`);
    type = "json";
  }
  if (relationship.multiplicity === "OneToOne") lost.push("OneToOne multiplicity");
  if (role && Object.hasOwn(role, "name")) lost.push("role name");
  if (relationship.verbalizes != null && !verbalizedAs(relationship, `{${owner}} has ${name} {${target}}`)) {
    lost.push("verbalizes");
  }
  return { name, type, description: described(relationship, `${owner}.${name}`) };
}

/**
 * Build a schema from an Apache Ossie ontology document (spec 0.3.0.dev0), the inverse of toOssie.
 *
 * Entity types and their first supertype become entity types, relationships to a value type become properties, and relationships to an entity type become relation types. It reads the published concepts and name keys and the ontology and concept keys that toOssie writes.
 *
 * @param document (unknown): the parsed Ossie document.
 * @return (SchemaImport): the schema, and a warning for each thing it could not keep.
 */
export function fromOssie(document: unknown): SchemaImport {
  const data = object(document, "ossie ontology");
  const warnings: string[] = [];
  const key = Object.hasOwn(data, "concepts") ? "concepts" : "ontology";
  const raws = items(data, key, "ossie ontology").map((raw, i) => object(raw, `${key}[${i}]`));
  if (!raws.length) {
    throw new ValidationError("an Ossie ontology needs at least one concept in concepts", { field: "concepts" });
  }
  addLost("ontology", others(data, ["version", "name", key]), warnings);
  if (data.version != null && data.version !== OSSIE_VERSION) {
    warnings.push(`ontology: version ${pyStr(data.version)} is read as ${OSSIE_VERSION}`);
  }
  const seen = new Set<string>();
  const concepts = raws.map((raw, i) => {
    const name = text(Object.hasOwn(raw, "name") ? raw.name : raw.concept, `${key}[${i}].name`);
    if (seen.has(name)) {
      throw new ValidationError(`${key}[${i}].name ${pyRepr(name)} is declared twice`, { field: `${key}[${i}].name` });
    }
    seen.add(name);
    if (raw.type !== "EntityType" && raw.type !== "ValueType") {
      throw new ValidationError(`${key}[${i}].type must be 'EntityType' or 'ValueType'`, {
        field: `${key}[${i}].type`,
      });
    }
    return [name, raw] as const;
  });
  const extended = (name: string, raw: Obj) => items(raw, "extends", name).map((base) => text(base, `${name}.extends`));
  const valueConcepts = concepts.filter(([, raw]) => raw.type === "ValueType");
  const entityConcepts = concepts.filter(([, raw]) => raw.type === "EntityType");
  const values = new Map(valueConcepts.map(([name, raw]) => [name, extended(name, raw)]));
  const entityNames = new Set(entityConcepts.map(([name]) => name));
  const jsonTypes = new Set(valueConcepts.filter(([, raw]) => isJsonType(raw)).map(([name]) => name));
  for (const [name, raw] of valueConcepts) {
    if (jsonTypes.has(name)) continue;
    const type = valueType(name, values, warnings);
    warnings.push(`value type ${name}: read as ${type}`);
    addLost(`value type ${name}`, others(raw, VALUE_KEYS), warnings);
  }
  const links = new Map<string, Link[]>();
  const extending = new Map<string, string[]>();
  const related = new Set([...entityNames, "Any"].filter((name) => !values.has(name)));
  const writtenValues = new Set<string>(Object.values(OSSIE_TYPES));
  const read = (owner: string, item: unknown, i: number): Obj[] => {
    const relationship = object(item, `${owner}.relationships[${i}]`);
    const name = text(relationship.name, `${owner}.relationships[${i}].name`);
    const where = `${owner}.${name}`;
    const roles = items(relationship, "roles", where).map((role) => object(role, `${where}.roles`));
    if (roles.length > 1) {
      warnings.push(`${where}: left out, as it relates more than two concepts`);
      return [];
    }
    const target = roles[0] ? text(roles[0].concept, `${where}.roles[0].concept`) : "Boolean";
    if (relationship.multiplicity != null && !["ManyToOne", "OneToOne"].includes(relationship.multiplicity as string)) {
      throw new ValidationError(`${where}.multiplicity must be 'ManyToOne' or 'OneToOne'`, { field: "multiplicity" });
    }
    const lost = others(relationship, RELATIONSHIP_KEYS);
    for (const role of roles) lost.push(...others(role, ["concept", "name"]).map((k) => `role ${k}`));
    const properties: Obj[] = [];
    const isValue =
      !roles.length || (writtenValues.has(target) && verbalizedAs(relationship, `{${owner}} has ${name} {${target}}`));
    if (!isValue && related.has(target)) {
      const [rtype, link] = ossieLink(owner, name, target, relationship, lost);
      const group = links.get(rtype) ?? [];
      group.push({ ...link, targets: [target].filter((concept) => entityNames.has(concept)) });
      links.set(rtype, group);
    } else if (values.has(target) || OSSIE_VALUES.has(target)) {
      properties.push(ossieProperty(owner, name, target, relationship, values, jsonTypes, lost, warnings));
    } else {
      warnings.push(`${where}: left out, as concept ${target} is not declared`);
      return [];
    }
    addLost(where, lost, warnings);
    return properties;
  };
  const entities = entityConcepts.map(([owner, raw]) => {
    const bases = extended(owner, raw).filter((base) => base !== "Any" || entityNames.has("Any"));
    extending.set(owner, bases);
    const parent = bases.find((base) => entityNames.has(base)) ?? null;
    const dropped = bases.filter((base) => base !== parent).map((base) => `extends ${base}`);
    addLost(owner, [...others(raw, ENTITY_KEYS), ...dropped], warnings);
    const properties = items(raw, "relationships", owner).flatMap((item, i) => read(owner, item, i));
    return { name: owner, description: described(raw, owner), parent, properties };
  });
  const lines = [...extending.keys()].map((name) => lineage(name, extending));
  const lossless = !warnings.length;
  const relations = [...links].map(([rtype, group]) => joined(rtype, group, lines, lossless, warnings));
  return { schema: asInput(Schema, { name: data.name ?? null, entities, relations }, "schema")!, warnings };
}
