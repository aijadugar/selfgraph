import data from "../../../src/selfgraph/code/languages.json";
import type { Entity } from "../models.js";

interface GrammarSpec {
  pypi: string;
  module: string;
  function: string;
  npm: string;
  wasm: string;
  version: string;
}

export interface HeadRule {
  through: string[];
  names: string[];
  call?: boolean;
}

export type DeclarationSpec =
  | string
  | {
      kind?: string;
      field?: string;
      kinds?: Record<string, string>;
      requires?: string;
      within?: string[];
      tokens?: Record<string, string>;
      name?: string;
      name_types?: string[];
      head?: HeadRule;
      prefix?: string;
      rest?: boolean;
      patterns?: string[];
    };

export interface CallSpec {
  chains?: boolean;
  setters?: boolean;
  field?: string;
  types?: string[];
  capitalized?: boolean;
  element?: boolean;
  until?: string;
  prefix?: string[];
}

interface ImportStep {
  field?: string;
  types?: string[];
  fieldless?: boolean;
  descendants?: string[];
}

export interface ImportRule {
  steps?: ImportStep[];
  unwrap?: Record<string, string | null>;
  rest?: boolean;
}

interface RequireSpec {
  callees: Record<string, boolean>;
  argument: string;
  types: string[];
}

export interface ModuleSpec {
  separator?: string;
  relative?: string;
  suffixes?: string[];
  search?: string[];
  local?: string;
  directory?: boolean;
  compiled?: string;
  configs?: string[];
  anchors?: Record<string, string>;
  markers?: string[];
  packages?: string[];
  index?: string[];
  transitive?: boolean;
  includes?: boolean;
  version?: string;
  stdlib?: string[];
}

export interface ResolveSpec {
  queries?: string[];
  possible?: string[];
  self?: string[];
  super?: string[];
  split?: string;
  implicit?: boolean;
  private_class_scope?: boolean;
  static?: boolean;
  package?: string;
  constructors?: string[];
  initializers?: string[];
  named_initializers?: boolean;
  field_prefix?: string;
  modules?: ModuleSpec;
  implicit_fields?: boolean;
  namespaces?: string;
  absolute?: string;
  lexical_members?: boolean;
  suffixes?: string;
  builtins?: string[];
  package_vars?: boolean;
  structural?: { basic: string; systems: string; machines: string };
  traits?: boolean;
  shadows?: boolean;
  overloads?: boolean;
  extensions?: boolean;
  enclosing?: boolean;
  companions?: boolean;
  linearized?: boolean;
}

export interface ExportRule {
  entry?: string;
  names?: string;
  upper?: boolean;
  needs?: string;
  hides?: string;
  local?: string;
  list?: string;
  statements?: boolean;
}

export interface LanguageSpec {
  id: string;
  name: string;
  extensions: string[];
  headers?: { from: string; extensions: string[]; syntax: string };
  macros?: string[];
  closers?: string[];
  preprocessor?: boolean;
  branches?: boolean;
  grammar: GrammarSpec | null;
  tables?: string;
  modules?: string;
  exports?: ExportRule;
  declarations?: Record<string, DeclarationSpec>;
  elixir?: { call: string; modules: string[]; functions: string[] };
  calls?: Record<string, CallSpec | null>;
  stubs?: { decorator: string; names: string[] };
  imports?: Record<string, ImportRule>;
  require?: RequireSpec;
  relative?: string;
  arguments?: { lists: string[]; lambdas: string[] };
  resolve?: ResolveSpec;
}

export interface LanguageData {
  version: number;
  runtime: { pypi: string; npm: string; pypi_version: string; npm_version: string };
  types: Record<string, string>;
  method_owners: string[];
  excerpts: { declaration: number; call: number; import: number; signature: number; callee: number };
  http: {
    methods: string[];
    verbs: Record<string, string>;
    constants: string[];
    slash: string[];
    prefixes: Record<string, string>;
  };
  tests: { path: string; names: Record<string, string> };
  languages: LanguageSpec[];
}

export const DATA = data as unknown as LanguageData;
export const LANGUAGES: ReadonlyMap<string, LanguageSpec> = new Map(DATA.languages.map((lang) => [lang.id, lang]));
const OWNERS = new Set(DATA.method_owners.map((kind) => DATA.types[kind]));
const CONSTRUCTED = new Set([DATA.types.class, DATA.types.struct]);
const TEST_PATH = new RegExp(DATA.tests.path);
const TEST_NAMES = new Map(Object.entries(DATA.tests.names).map(([language, name]) => [language, new RegExp(name)]));
const BY_EXTENSION = new Map(DATA.languages.flatMap((lang) => lang.extensions.map((ext) => [ext, lang] as const)));

/**
 * The language a file name belongs to, by its last extension, ignoring case.
 *
 * @param name (string): the file name.
 * @return (LanguageSpec | null): the language entry, or null when no language claims the extension.
 */
export function languageFor(name: string): LanguageSpec | null {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? (BY_EXTENSION.get(name.slice(dot).toLowerCase()) ?? null) : null;
}

/**
 * The declaration, call, and import tables of a language, following a shared "tables" entry.
 *
 * @param language (string): the language id.
 * @return (LanguageSpec): the language entry that holds its tables.
 */
export function tables(language: string): LanguageSpec {
  const entry = LANGUAGES.get(language)!;
  return entry.tables !== undefined ? LANGUAGES.get(entry.tables)! : entry;
}

/**
 * Tell whether a method is a constructor of the type that holds it, by its language's initializer names.
 *
 * @param owner (Entity): the type that contains the method.
 * @param member (Entity): the method.
 * @return (boolean): true when constructing the type runs the method.
 */
export function constructs(owner: Entity, member: Entity): boolean {
  const language = member.properties.language;
  if (!OWNERS.has(owner.type) || member.type !== DATA.types.method || typeof language !== "string") return false;
  if (!LANGUAGES.has(language)) return false;
  const rules = tables(language).resolve ?? {};
  const name = member.name.slice(member.name.lastIndexOf(".") + 1);
  return (
    (rules.initializers ?? []).includes(name) ||
    (rules.named_initializers === true && name === owner.name.slice(owner.name.lastIndexOf(".") + 1))
  );
}

/**
 * Tell whether a type without a constructor of its own is constructed through its base's.
 *
 * @param sub (Entity): the type that extends the base.
 * @param base (Entity): the type it extends.
 * @return (boolean): true when both are classes or structs of a language whose constructors the index knows.
 */
export function inherits(sub: Entity, base: Entity): boolean {
  const language = sub.properties.language;
  if (!CONSTRUCTED.has(sub.type) || !CONSTRUCTED.has(base.type) || typeof language !== "string") return false;
  if (!LANGUAGES.has(language)) return false;
  const rules = tables(language).resolve ?? {};
  return rules.initializers !== undefined || rules.named_initializers === true;
}

type Check = (from: Entity, to: Entity) => boolean;
export type Bridge = [holds: string, constructs: Check, extend: string, inherits: Check];
export const CONSTRUCTION: Bridge = ["CONTAINS", constructs, "EXTENDS", inherits];

/**
 * Tell whether an indexed entity is test code, by its file's path or its language's test module names.
 *
 * @param entity (Entity): a file or declaration.
 * @return (boolean): true when it is in a test file or a test module.
 */
export function inTests(entity: Entity): boolean {
  const { path, language } = entity.properties;
  if (typeof path !== "string") return false;
  return TEST_PATH.test(path) || (TEST_NAMES.get(language as string)?.test(entity.name) ?? false);
}
