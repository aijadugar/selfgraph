import { ValidationError } from "./errors.js";
import { evidenceId, normalizeRelType } from "./ids.js";
import { casefold } from "./internal/casefold.js";
import { dumps } from "./internal/json.js";
import { log } from "./internal/log.js";
import { comparePy, isPlainObject, pyFloatRepr, pyRepr, pyStrip, utf8 } from "./internal/py.js";
import { jsonIso } from "./internal/time.js";
import type { DecisionTrace, Entity, Evidence, ExportFacts, JsonObject, Preference, Relation } from "./models.js";
import { asSchema, type ParsedPropertySpec, type ParsedSchema, type Schema } from "./schema.js";

type Obj = Record<string, unknown>;

export const OSSIE_VERSION = "0.3.0.dev0";
export const OSSIE_TYPES: Record<string, string> = {
  string: "String",
  integer: "Integer",
  float: "Float",
  boolean: "Boolean",
  datetime: "DateTime",
};
export const OSSIE_JSON = {
  type: "ValueType",
  description: "A SelfGraph json property value.",
  extends: ["String"],
};
// biome-ignore lint/suspicious/noControlCharactersInRegex: file names must not hold control characters
const UNSAFE = /[\\/:*?"<>|#^[\]\x00-\x1f]/g;
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?=\.|$)/i;
const STEM_MAX_BYTES = 200;

/**
 * Compare string tuples element by element in Python order.
 *
 * @param a (readonly string[]): the first tuple.
 * @param b (readonly string[]): the second tuple.
 * @return (number): negative, zero, or positive.
 */
function compareTuples(a: readonly string[], b: readonly string[]): number {
  for (let i = 0; i < a.length; i++) {
    const c = comparePy(a[i]!, b[i]!);
    if (c !== 0) return c;
  }
  return 0;
}

/**
 * Log the set fields of a schema term that an Ossie document has no place for.
 *
 * @param kind (string): the term's kind, such as "entity type".
 * @param name (string): the term's name.
 * @param fields (Record<string, unknown>): each field's description with its value; only set ones are logged.
 * @return (void): nothing.
 */
function leftOut(kind: string, name: string, fields: Record<string, unknown>): void {
  const lost = Object.entries(fields)
    .filter(([, value]) => (Array.isArray(value) ? value.length > 0 : Boolean(value)))
    .map(([field]) => field);
  if (lost.length) log(`ossie export: the ${lost.join(", ")} of ${kind} ${name} are left out`);
}

/**
 * Render a property's minimum and maximum as the constraints of its Ossie relationship.
 *
 * @param prop (ParsedPropertySpec): the property.
 * @return (Obj): the requires key with one expression per bound, or nothing.
 */
function ossieRange({ type, minimum, maximum }: ParsedPropertySpec): Obj {
  const requires = [];
  if (minimum !== undefined) requires.push(`${OSSIE_TYPES[type]} >= ${pyRepr(minimum)}`);
  if (maximum !== undefined) requires.push(`${OSSIE_TYPES[type]} <= ${pyRepr(maximum)}`);
  return requires.length ? { requires } : {};
}

/**
 * Name the value type that stands for json, apart from every concept the schema names.
 *
 * @param schema (ParsedSchema): the schema.
 * @return (string): Json, with underscores appended while an entity type has the name.
 */
function ossieJsonName(schema: ParsedSchema): string {
  const taken = new Set<string | null | undefined>([
    ...schema.entities.flatMap((entity) => [entity.name, entity.parent]),
    ...schema.relations.flatMap((relation) => [...relation.from.types, ...relation.to.types]),
  ]);
  let name = "Json";
  while (taken.has(name)) name += "_";
  return name;
}

/**
 * Render a schema as an Apache Ossie ontology document (spec 0.3.0.dev0).
 *
 * Each entity type becomes an EntityType concept that extends its parent. Each property becomes a ManyToOne relationship to the matching built-in value type, or for json to a declared value type that extends String and that fromOssie reads back as json. Each relation type becomes a relationship under every one of its from types, one per to type (Any when it lists none), named by its type plus the to type when there are several; it is ManyToOne when from max_count is 1 and OneToOne when to max_count is 1 too. A relation type with no from types is left out, as Ossie declares a relationship under a concept. Relation properties, aliases, synonyms, definitions, mappings, certified and closed flags, required flags, enums, patterns, min counts, and OneToMany multiplicities have no Ossie form and are left out too; each omission is logged. A property's minimum and maximum become requires expressions on its relationship.
 *
 * @param raw (Schema | ParsedSchema): the schema.
 * @return (Obj): the Ossie document; JSON is valid YAML, so it can be written as either.
 */
export function toOssie(raw: Schema | ParsedSchema): Obj {
  const schema = asSchema(raw)!;
  if (!schema.entities.length) {
    throw new ValidationError("an Ossie ontology needs at least one concept; the schema declares no entity types");
  }
  const jsonName = ossieJsonName(schema);
  const valueTypes: Record<string, string> = { ...OSSIE_TYPES, json: jsonName };
  const concepts = new Map<string, Obj & { relationships: Obj[] }>();
  for (const entity of schema.entities) {
    const concept: Obj = { name: entity.name, type: "EntityType" };
    if (entity.description) concept.description = entity.description;
    if (entity.parent) concept.extends = [entity.parent];
    concept.relationships = entity.properties.map((prop) => ({
      name: prop.name,
      ...(prop.description ? { description: prop.description } : {}),
      roles: [{ concept: valueTypes[prop.type] }],
      multiplicity: "ManyToOne",
      verbalizes: [`{${entity.name}} has ${prop.name} {${valueTypes[prop.type]}}`],
      ...ossieRange(prop),
    }));
    concepts.set(entity.name, concept as Obj & { relationships: Obj[] });
    leftOut("entity type", entity.name, {
      aliases: entity.aliases,
      synonyms: entity.synonyms,
      mappings: entity.mappings,
      definitions: entity.definitions,
      "certified flag": entity.certified,
      "closed flag": entity.closed,
      "required flags": entity.properties.some((p) => p.required),
      enums: entity.properties.some((p) => p.enum !== undefined),
      patterns: entity.properties.some((p) => p.pattern !== undefined),
    });
  }
  for (const relation of schema.relations) {
    const rtype = normalizeRelType(relation.type);
    if (!relation.from.types.length) {
      log(`ossie export: relation ${rtype} has no from types, so it is left out`);
      continue;
    }
    leftOut("relation", rtype, {
      properties: relation.properties,
      aliases: relation.aliases,
      synonyms: relation.synonyms,
      "certified flag": relation.certified,
      "closed flag": relation.closed,
      "min counts": relation.from.min_count != null || relation.to.min_count != null,
      "OneToMany multiplicity": relation.from.max_count !== 1 && relation.to.max_count === 1,
    });
    const words = rtype.toLowerCase().replaceAll("_", " ");
    const targets = relation.to.types.length ? relation.to.types : ["Any"];
    const multiplicity: Obj = {};
    if (relation.from.max_count === 1) {
      multiplicity.multiplicity = relation.to.max_count === 1 ? "OneToOne" : "ManyToOne";
    }
    for (const source of relation.from.types) {
      for (const target of targets) {
        const role: Obj = { concept: target };
        let placeholder = target;
        if (target === source) {
          role.name = "other";
          placeholder = `${target}:other`;
        }
        if (!concepts.has(source)) concepts.set(source, { name: source, type: "EntityType", relationships: [] });
        concepts.get(source)!.relationships.push({
          name: targets.length === 1 ? rtype : `${rtype}_${target}`,
          ...(relation.description ? { description: relation.description } : {}),
          roles: [role],
          ...multiplicity,
          verbalizes: [`{${source}} ${words} {${placeholder}}`],
        });
      }
    }
  }
  const components: Obj[] = [];
  for (const concept of concepts.values()) {
    const out: Obj = { ...concept };
    if (!concept.relationships.length) delete out.relationships;
    components.push(out);
  }
  if (schema.entities.some((entity) => entity.properties.some((prop) => prop.type === "json"))) {
    components.push({ name: jsonName, ...OSSIE_JSON, extends: [...OSSIE_JSON.extends] });
  }
  return { version: OSSIE_VERSION, name: schema.name || "selfgraph", concepts: components };
}

/**
 * Make a note file name from text, replacing the characters file systems or Obsidian links reject.
 *
 * @param text (string): the name.
 * @return (string): the file name without extension, or "" when nothing usable is left.
 */
export function stem(text: string): string {
  let cleaned = text.replace(UNSAFE, "-");
  for (let trimmed = pyStrip(pyStrip(cleaned), "."); trimmed !== cleaned; trimmed = pyStrip(pyStrip(cleaned), ".")) {
    cleaned = trimmed;
  }
  cleaned = cleaned.replace(RESERVED, "$1-");
  const raw = utf8(cleaned);
  if (raw.length <= STEM_MAX_BYTES) return cleaned;
  let end = STEM_MAX_BYTES;
  while (end > 0 && (raw[end]! & 0xc0) === 0x80) end--;
  return stem(new TextDecoder("utf-8", { ignoreBOM: true }).decode(raw.subarray(0, end)));
}

/**
 * Pick the first file name not taken yet, ignoring case, numbering the last option when all are taken.
 *
 * @param options (string[]): the candidate file names, best first.
 * @param taken (Set<string>): the casefolded names already used, updated in place.
 * @return (string): the chosen file name.
 */
export function claim(options: string[], taken: Set<string>): string {
  let chosen = options.find((s) => s && !taken.has(casefold(s)));
  for (let n = 2; chosen === undefined; n++) {
    const candidate = `${options[options.length - 1] || "note"} ${n}`;
    if (!taken.has(casefold(candidate))) chosen = candidate;
  }
  taken.add(casefold(chosen));
  return chosen;
}

/**
 * Indent the lines after the first, so the whole text stays inside its list item.
 *
 * @param text (string): the text.
 * @return (string): the text with two spaces before each later line that is not blank.
 */
function indented(text: string): string {
  return text.replace(/(?:\r\n|[\r\n])(?=([^\r\n]?))/g, (_, next: string) => (next ? "\n  " : "\n"));
}

/**
 * Format properties as one JSON object, or nothing when there are none.
 *
 * @param properties (JsonObject): the properties.
 * @return (string): " " plus the JSON object, or "".
 */
function propsText(properties: JsonObject): string {
  return Object.keys(properties).length ? ` ${dumps(properties)}` : "";
}

/**
 * Render a graph as an Obsidian vault: one Markdown note per entity and one per decision.
 *
 * An entity note is named after the entity, then after its name and type, then its id, when names collide ignoring case; it has the id, type, and aliases as front matter, then its properties, its outgoing relations and preferences as wiki links, and its decisions. Obsidian derives backlinks, so incoming links are not repeated. Decision notes go in decisions/. Values are written as JSON, which is valid YAML.
 *
 * @param entities (Entity[]): the entities, in id order.
 * @param relations (Relation[]): the current relations.
 * @param preferences (Preference[]): the current preferences.
 * @param decisions (DecisionTrace[]): the decisions.
 * @return (Record<string, string>): each note's path relative to the vault, with its Markdown.
 */
export function obsidianVault(
  entities: Entity[],
  relations: Relation[],
  preferences: Preference[],
  decisions: DecisionTrace[],
): Record<string, string> {
  const byId = <T extends { id: string }>(items: T[]): T[] => [...items].sort((a, b) => comparePy(a.id, b.id));
  let taken = new Set<string>();
  const stems = new Map<string, string>();
  for (const e of byId(entities))
    stems.set(e.id, claim([stem(e.name), stem(`${e.name} (${e.type})`), stem(e.id)], taken));
  const link = (eid: string): string => (stems.has(eid) ? `[[${stems.get(eid)}]]` : eid);
  const outgoing = new Map<string, string[]>();
  const add = (map: Map<string, string[]>, key: string, line: string) => map.set(key, [...(map.get(key) ?? []), line]);
  const sortedRelations = [...relations].sort((a, b) =>
    compareTuples([a.from_entity, a.type, a.to_entity, a.id], [b.from_entity, b.type, b.to_entity, b.id]),
  );
  for (const r of sortedRelations)
    add(outgoing, r.from_entity, `- ${r.type} ${link(r.to_entity)}${propsText(r.properties)}`);
  const sortedPreferences = [...preferences].sort((a, b) =>
    compareTuples([a.subject_entity, a.key, a.id], [b.subject_entity, b.key, b.id]),
  );
  for (const p of sortedPreferences) {
    const verb = p.stance === "preference" ? "prefers" : "avoids";
    const strength = p.strength === null ? "" : ` (strength ${pyFloatRepr(p.strength)})`;
    add(outgoing, p.subject_entity, `- ${verb} ${link(p.value_entity)} for ${p.key}${strength}`);
  }
  taken = new Set<string>();
  const decisionStems = new Map<string, string>();
  for (const d of byId(decisions)) decisionStems.set(d.id, claim([stem(d.title), stem(d.id)], taken));
  const made = new Map<string, string[]>();
  for (const d of decisions) {
    if (d.actor_entity) add(made, d.actor_entity, `- [[decisions/${decisionStems.get(d.id)}]]`);
  }
  const vault: Record<string, string> = {};
  for (const e of byId(entities)) {
    const lines = ["---", `id: ${dumps(e.id)}`, `type: ${dumps(e.type)}`];
    if (e.aliases.length) lines.push(`aliases: ${dumps(e.aliases)}`);
    lines.push("---", `# ${e.name}`);
    const properties = Object.entries(e.properties)
      .sort(([a], [b]) => comparePy(a, b))
      .map(([k, v]) => `- ${k}: ${dumps(v)}`);
    const sections: Array<[string, string[]]> = [
      ["Properties", properties],
      ["Links", outgoing.get(e.id) ?? []],
      ["Decisions", [...(made.get(e.id) ?? [])].sort(comparePy)],
    ];
    for (const [title, body] of sections) if (body.length) lines.push("", `## ${title}`, ...body);
    vault[`${stems.get(e.id)}.md`] = `${lines.join("\n")}\n`;
  }
  for (const d of byId(decisions)) {
    const lines = ["---", `id: ${dumps(d.id)}`, `status: ${dumps(d.status)}`, "---", `# ${d.title}`];
    const facts: Array<[string, string]> = [];
    for (const [label, eid] of [
      ["Actor", d.actor_entity],
      ["Outcome", d.outcome_entity],
    ] as const) {
      if (eid) facts.push([label, link(eid)]);
    }
    if (d.alternative_entities.length) facts.push(["Alternatives", d.alternative_entities.map(link).join(", ")]);
    for (const [label, text] of [
      ["Summary", d.summary],
      ["Rationale", d.rationale],
    ] as const) {
      if (text) facts.push([label, text]);
    }
    if (facts.length) lines.push("", ...facts.map(([label, text]) => `- ${label}: ${indented(text)}`));
    if (d.steps.length) {
      const ordered = [...d.steps].sort((a, b) => a.order - b.order);
      const steps = ordered.map(
        (s, i) => `${i + 1}. ${link(s.from_entity)} to ${link(s.to_entity)} (${s.relation_id})`,
      );
      lines.push("", "## Steps", ...steps);
    }
    vault[`decisions/${decisionStems.get(d.id)}.md`] = `${lines.join("\n")}\n`;
  }
  return vault;
}

/**
 * Keep the fields that hold a value, so an export lists only what is set.
 *
 * @param fields (Obj): each field with its value.
 * @return (Obj): the fields that are not null, empty lists, or empty objects.
 */
function setFields(fields: Obj): Obj {
  const empty = (v: unknown) =>
    v === null || (Array.isArray(v) && v.length === 0) || (isPlainObject(v) && Object.keys(v).length === 0);
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => !empty(v)));
}

/**
 * Render a graph's current state as facts that insert.facts reads back, each list ordered by id.
 *
 * Placeholders are left out, so their references need insert.facts with placeholders. Evidence is listed as an insert writes it without a source, ordered and deduplicated by the id it then gets. A decision step whose relation is no longer current is left out, since an insert could not resolve it.
 *
 * @param entities (readonly Entity[]): the entities.
 * @param relations (readonly Relation[]): the current relations.
 * @param evidence (ReadonlyMap<string, readonly Evidence[]>): each target id's evidence records, in stored order.
 * @param preferences (readonly Preference[]): the current preferences.
 * @param decisions (readonly DecisionTrace[]): the decisions.
 * @param exportedAt (Date): the time the reads began.
 * @return (ExportFacts): the facts, as JSON-ready data.
 */
export function factsDocument(
  entities: readonly Entity[],
  relations: readonly Relation[],
  evidence: ReadonlyMap<string, readonly Evidence[]>,
  preferences: readonly Preference[],
  decisions: readonly DecisionTrace[],
  exportedAt: Date,
): ExportFacts {
  const byId = <T extends { id: string }>(items: readonly T[]) => [...items].sort((a, b) => comparePy(a.id, b.id));
  const iso = (d: Date | null | undefined) => (d == null ? null : jsonIso(d));
  const current = new Set(relations.map((r) => r.id));
  const cited = (rid: string) => {
    const unique = new Map<string, Evidence>();
    for (const ev of evidence.get(rid) ?? []) {
      const key = evidenceId(rid, { ...ev, source_version: `${ev.source_id}:manual` });
      if (!unique.has(key)) unique.set(key, ev);
    }
    return [...unique.entries()]
      .sort(([a], [b]) => comparePy(a, b))
      .map(([, ev]) =>
        setFields({
          source_id: ev.source_id,
          chunk_id: ev.chunk_id,
          quote: ev.quote,
          start_offset: ev.start_offset,
          end_offset: ev.end_offset,
          confidence: ev.confidence,
          alignment: ev.alignment,
        }),
      );
  };
  return {
    entities: byId(entities.filter((e) => !e.placeholder)).map((e) => ({
      id: e.id,
      type: e.type,
      name: e.name,
      ...setFields({ aliases: e.aliases, external_ids: e.external_ids, properties: e.properties }),
    })),
    relations: byId(relations).map((r) => ({
      id: r.id,
      from_entity: r.from_entity,
      type: r.type,
      to_entity: r.to_entity,
      ...setFields({
        properties: r.properties,
        event_time: iso(r.event_time),
        evidence: cited(r.id),
        certifications: r.certifications.map((c) =>
          setFields({ by: c.by, at: iso(c.at), until: iso(c.until), note: c.note }),
        ),
      }),
    })),
    preferences: byId(preferences).map((p) => ({
      id: p.id,
      subject_entity: p.subject_entity,
      stance: p.stance,
      key: p.key,
      value_entity: p.value_entity,
      ...setFields({
        about_entity: p.about_entity,
        strength: p.strength,
        properties: p.properties,
        event_time: iso(p.event_time),
      }),
    })),
    decisions: byId(decisions).map((d) => ({
      id: d.id,
      title: d.title,
      ...setFields({
        steps: [...d.steps]
          .sort((a, b) => a.order - b.order)
          .flatMap((s) => (current.has(s.relation_id) ? [s.relation_id] : [])),
        actor_entity: d.actor_entity,
        summary: d.summary,
        rationale: d.rationale,
        outcome_entity: d.outcome_entity,
        alternative_entities: d.alternative_entities,
      }),
      status: d.status,
      ...setFields({ event_time: iso(d.event_time) }),
    })),
    exported_at: jsonIso(exportedAt),
  } as ExportFacts;
}
