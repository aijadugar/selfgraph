import { normalizeRelType } from "./ids.js";
import { cpLen } from "./internal/py.js";
import { canonicalEntityType, canonicalRelationType, entityIndex, lineage, type ParsedSchema } from "./schema.js";

export type Tokenize = (text: string) => Set<string>;

export type SchemaTermKind = "type" | "definition" | "relation";

const SINGULARS = new Map([
  ["calories", "calorie"],
  ["cookies", "cookie"],
  ["hoodies", "hoodie"],
  ["movies", "movie"],
  ["rookies", "rookie"],
  ["selfies", "selfie"],
  ["zombies", "zombie"],
  ["quizzes", "quiz"],
  ["echoes", "echo"],
  ["heroes", "hero"],
  ["potatoes", "potato"],
  ["tomatoes", "tomato"],
  ["vetoes", "veto"],
  ["buses", "bus"],
  ["crises", "crisis"],
  ["news", "news"],
  ["series", "series"],
  ["species", "species"],
]);
/** The singular of each irregular plural, by the plural without its final s. */
export const IRREGULAR = new Map([
  ["people", "person"],
  ["children", "child"],
  ["indice", "index"],
  ["matrice", "matrix"],
]);
const PLURALS = new Map<string, string[]>();
for (const [plural, single] of [...SINGULARS, ...IRREGULAR]) {
  PLURALS.set(single, [...(PLURALS.get(single) ?? []), plural]);
}
const KEEP_S = new Set(["alias", "atlas", "bias", "canvas", "gas", "iris"]);
const NOT_US_ENDINGS = ["menus", "fuses"];
const NOT_US = new Set([
  "gurus",
  "bemuses",
  "hypotenuses",
  "recuses",
  "sudokus",
  "haikus",
  "menus",
  "accuses",
  "confuses",
  "diffuses",
  "disuses",
  "enthuses",
  "excuses",
  "infuses",
  "misuses",
  "overuses",
  "peruses",
  "recluses",
  "refuses",
]);
const ES_AFTER = ["ss", "sh", "x", "zz", "tz"];
const SIS_PLURALS = ["yses", "theses", "gnoses"];
const VOWELS = "aeiou";

/**
 * Report whether a singular forms its plural with "es", so the plural loses both letters.
 *
 * @param base (string): a plural without its final "es".
 * @return (boolean): true after ss, sh, x, zz, or tz, and after a consonant followed by ch.
 */
function takesEs(base: string): boolean {
  if (ES_AFTER.some((end) => base.endsWith(end))) return true;
  const before = Array.from(base).at(-3);
  return base.endsWith("ch") && before !== undefined && !VOWELS.includes(before);
}

/**
 * Report whether a token is a singular whose final s belongs to the word, such as "class", "analysis", or "virus".
 *
 * @param token (string): a casefolded token.
 * @return (boolean): true for -ss and -sis, for -us in a word of five or more letters with a vowel before the -us and
 *   no "a" right before it, so not "cpus" or "bureaus", and for the -as and -is words in KEEP_S. NOT_US holds the -u
 *   plurals, such as "menus", and the -use plurals, such as "excuses", that the -us rule would misread.
 */
function keepsS(token: string): boolean {
  if (KEEP_S.has(token) || token.endsWith("ss") || token.endsWith("sis")) return true;
  return (
    token.endsWith("us") &&
    !token.endsWith("aus") &&
    cpLen(token) > 4 &&
    Array.from(token.slice(0, -2)).some((c) => VOWELS.includes(c)) &&
    !NOT_US.has(token) &&
    !NOT_US_ENDINGS.some((end) => token.endsWith(end))
  );
}

/**
 * Strip a plural ending so "customers" and "customer", or "addresses" and "address", compare equal.
 *
 * A singular whose final s belongs to the word, as keepsS finds, keeps it, and its -es plural loses the es, so
 * "viruses" and "virus" or "aliases" and "alias" compare equal, but not -ouses and -euses, which are plurals of -use
 * words such as "houses". The -yses, -theses, and -gnoses plurals of -sis words, such as "analyses", end in -sis.
 *
 * @param token (string): a casefolded token.
 * @return (string): the token in its singular form.
 */
function stripPlural(token: string): string {
  const known = SINGULARS.get(token);
  if (known !== undefined) return known;
  if (keepsS(token)) return token;
  if (SIS_PLURALS.some((end) => token.endsWith(end))) return `${token.slice(0, -2)}is`;
  if (
    token.endsWith("es") &&
    keepsS(token.slice(0, -2)) &&
    !NOT_US.has(token) &&
    !token.endsWith("ouses") &&
    !token.endsWith("euses") &&
    !token.endsWith("fuses")
  ) {
    return token.slice(0, -2);
  }
  if (token.endsWith("ies") && cpLen(token) > 4) return `${token.slice(0, -3)}y`;
  if (token.endsWith("es") && cpLen(token) > 4 && takesEs(token.slice(0, -2))) return token.slice(0, -2);
  if (token.endsWith("s") && !token.endsWith("ss") && cpLen(token) > 3) return token.slice(0, -1);
  return token;
}

/**
 * Give the singular of a token, irregular plurals included, so "children", "childrens", and "child" compare equal.
 *
 * @param token (string): a casefolded token.
 * @return (string): the token without its plural ending, or the singular that IRREGULAR gives for the rest.
 */
export function stem(token: string): string {
  const base = stripPlural(token);
  return IRREGULAR.get(base) ?? base;
}

/**
 * List pieces of which every token with a stem holds one, to rule out a text without splitting it into words.
 *
 * @param stemmed (string): what stem returns for the tokens.
 * @return (string[]): the irregular plurals of the stem, and the part of each that no plural ending changes.
 */
export function stemParts(stemmed: string): string[] {
  const irregular = PLURALS.get(stemmed) ?? [];
  const bases = [stemmed, ...irregular, ...irregular.flatMap((plural) => PLURALS.get(plural) ?? [])];
  return bases.map((base) => base.slice(0, base.length - (base.endsWith("is") ? 2 : base.endsWith("y") ? 1 : 0)));
}

/**
 * Put spaces at camel-case and underscore boundaries, so InvoiceLine and WORKS_AT read as words.
 *
 * @param name (string): the type name.
 * @return (string): the name as space-separated words.
 */
export function spaced(name: string): string {
  return name.replace(/(?<=[a-z0-9])(?=[A-Z])/g, " ").replaceAll("_", " ");
}

/**
 * List the distinct surface forms of a term, each also split into words.
 *
 * @param names (readonly string[]): the name, aliases, and synonyms.
 * @return (string[]): the forms, in order.
 */
function forms(names: readonly string[]): string[] {
  return [...new Set(names.flatMap((name) => [name, spaced(name)]))];
}

/** Each definition form's names and declaring types, and each name's certified flag across its declaring types. */
export interface DefinitionIndex {
  owners: Map<string, Map<string, string[]>>;
  certified: Map<string, boolean>;
}

/**
 * Index the schema's definitions by surface form, keeping every declaring entity type and every declaration.
 *
 * A name declared twice by one type, or by several types, keeps the synonyms of every declaration. A type certifies a name when any of its declarations of it is certified, and the name is certified only when every declaring type certifies it.
 *
 * @param schema (ParsedSchema | null): the schema, or null for no definitions.
 * @return (DefinitionIndex): each form's definitions and declaring types, and each name's certified flag.
 */
export function definitionIndex(schema: ParsedSchema | null): DefinitionIndex {
  const owners = new Map<string, Map<string, Set<string>>>();
  const byType = new Map<string, Map<string, boolean>>();
  for (const entity of schema?.entities ?? []) {
    for (const definition of entity.definitions) {
      const flags = byType.get(definition.name) ?? new Map<string, boolean>();
      byType.set(definition.name, flags.set(entity.name, (flags.get(entity.name) ?? false) || definition.certified));
      for (const form of forms([definition.name, ...definition.synonyms])) {
        const names = owners.get(form) ?? new Map<string, Set<string>>();
        names.set(definition.name, (names.get(definition.name) ?? new Set<string>()).add(entity.name));
        owners.set(form, names);
      }
    }
  }
  return {
    owners: new Map(
      [...owners].map(([form, names]) => [form, new Map([...names].map(([name, types]) => [name, [...types]]))]),
    ),
    certified: new Map([...byType].map(([name, flags]) => [name, [...flags.values()].every(Boolean)])),
  };
}

/**
 * List the terms the stored graph holds instances of, by kind, so a schema term alone never grounds a question.
 *
 * A type is held when an entity of it or of a subtype is stored, and a relation type when a relation of it is stored. The stored types themselves are held too. A definition is held through its declaring entity types, which the caller checks against the held types.
 *
 * @param schema (ParsedSchema | null): the schema, or null for the stored types only.
 * @param entityTypes (Iterable<string>): the stored entities' types.
 * @param relationTypes (Iterable<string>): the stored relations' types.
 * @return (Record<"type" | "relation", Set<string>>): for "type" and "relation", the held term names.
 */
export function groundedTerms(
  schema: ParsedSchema | null,
  entityTypes: Iterable<string>,
  relationTypes: Iterable<string>,
): Record<"type" | "relation", Set<string>> {
  const types = new Set(entityTypes);
  const rels = new Set(relationTypes);
  const held: Record<"type" | "relation", Set<string>> = { type: new Set(types), relation: new Set(rels) };
  if (schema === null) return held;
  const index = entityIndex(schema);
  for (const etype of types) {
    const entity = index.get(canonicalEntityType(etype, schema));
    if (entity !== undefined) for (const t of lineage(entity, index)) held.type.add(t.name);
  }
  const stored = new Set([...rels].map((t) => normalizeRelType(canonicalRelationType(t, schema))));
  for (const r of schema.relations) if (stored.has(normalizeRelType(r.type))) held.relation.add(r.type);
  return held;
}

/**
 * Map every surface form of the schema's terms, by kind, to the terms it names and whether each is certified.
 *
 * Entity types and relation types are named by name, alias, and synonym, and definitions by name and synonym; each form is also listed split into words, so InvoiceLine reads as "Invoice Line". A type or relation form names the first term that declares it. A definition form names every definition that declares it, and a name declared by several entity types is certified only when each of them certifies it in some declaration.
 *
 * @param schema (ParsedSchema | null): the schema, or null for no terms.
 * @param definitions (DefinitionIndex): the schema's definition index when the caller already built it.
 * @return (Record<SchemaTermKind, Map<string, Array<readonly [string, boolean]>>>): for "type", "definition", and "relation", each form's terms and their certified flags.
 */
export function schemaForms(
  schema: ParsedSchema | null,
  definitions: DefinitionIndex = definitionIndex(schema),
): Record<SchemaTermKind, Map<string, Array<readonly [string, boolean]>>> {
  const found: Record<SchemaTermKind, Map<string, Array<readonly [string, boolean]>>> = {
    type: new Map(),
    definition: new Map(),
    relation: new Map(),
  };
  if (schema === null) return found;
  const note = (kind: SchemaTermKind, term: string, names: readonly string[], certified: boolean): void => {
    for (const form of forms(names)) if (!found[kind].has(form)) found[kind].set(form, [[term, certified]]);
  };
  for (const entity of schema.entities) {
    note("type", entity.name, [entity.name, ...entity.aliases, ...entity.synonyms], entity.certified);
  }
  for (const [form, names] of definitions.owners) {
    found.definition.set(
      form,
      [...names.keys()].map((name) => [name, definitions.certified.get(name)!] as const),
    );
  }
  for (const relation of schema.relations) {
    note("relation", relation.type, [relation.type, ...relation.aliases, ...relation.synonyms], relation.certified);
  }
  return found;
}

/** Map each surface form of a relation synonym of more than one word to its words in order, stopwords kept. */
export function relationPhrases(schema: ParsedSchema | null, split: (text: string) => string[]): Map<string, string[]> {
  const synonyms = forms((schema?.relations ?? []).flatMap((r) => r.synonyms));
  return new Map(synonyms.map((form) => [form, split(form)] as const).filter(([, words]) => words.length > 1));
}

/**
 * Report whether a question holds every word of a schema form, ignoring a plain plural ending.
 *
 * @param form (string): the name, alias, or synonym.
 * @param stems (ReadonlySet<string>): the question's content tokens, each stemmed.
 * @param tokenize (Tokenize): splits text into content tokens.
 * @return (boolean): true when the form has words and each is among the stems.
 */
export function spells(form: string, stems: ReadonlySet<string>, tokenize: Tokenize): boolean {
  const words = [...tokenize(form)].map(stem);
  return words.length > 0 && words.every((w) => stems.has(w));
}

/**
 * Add the words of each entity type and its subtypes when a question names the type or a definition.
 *
 * A definition adds the words of every entity type that declares it and those types' subtypes.
 *
 * @param tokens (ReadonlySet<string>): the question's content tokens.
 * @param schema (ParsedSchema | null): the schema, or null for no expansion.
 * @param tokenize (Tokenize): splits text into content tokens.
 * @return (Set<string>): the tokens with the matched type and subtype names added.
 */
export function expandTokens(
  tokens: ReadonlySet<string>,
  schema: ParsedSchema | null,
  tokenize: Tokenize,
): Set<string> {
  const out = new Set(tokens);
  if (schema === null) return out;
  const index = entityIndex(schema);
  const stems = new Set([...tokens].map(stem));
  const named = new Map<string, Set<string>>();
  const add = (form: string, type: string) => named.set(form, (named.get(form) ?? new Set<string>()).add(type));
  for (const [form, terms] of schemaForms(schema).type) for (const [term] of terms) add(form, term);
  for (const [form, names] of definitionIndex(schema).owners) {
    for (const types of names.values()) for (const owner of types) add(form, owner);
  }
  for (const [form, types] of named) {
    if (!spells(form, stems, tokenize)) continue;
    for (const entity of schema.entities) {
      if ([...lineage(entity, index)].some((t) => types.has(t.name))) {
        for (const token of tokenize(entity.name)) out.add(token);
      }
    }
  }
  return out;
}
