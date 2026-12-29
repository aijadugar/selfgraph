import { basename } from "node:path";
import { canonicalEntityId, contentHash } from "../ids.js";
import { comparePy, cpLen, pyJsonDumps, utf8 } from "../internal/py.js";
import { DATA, tables } from "./languages.js";
import type { Declaration, FileModel, ProjectModel, ResolvedEdge, Span } from "./model.js";
import { dirname } from "./projects.js";
import { FUNC_KINDS, PLACES } from "./resolve.js";

export const CALL_EDGES: ReadonlySet<string> = new Set(["CALLS", "CONSTRUCTS"]);
export const MAX_ID_BYTES = 1000;

interface EvidenceFact {
  source_id: string;
  quote: string;
  start_offset: number;
  end_offset: number;
}

interface EntityFact {
  id: string;
  type: string;
  name: string;
  aliases?: string[];
  properties: Record<string, string | number | boolean>;
}

interface RelationFact {
  from_entity: string;
  type: string;
  to_entity: string;
  properties: { line?: number; lines?: number[]; resolution?: string | null; unresolved?: number | null };
  evidence: EvidenceFact[];
}

export interface FileFacts {
  entities: EntityFact[];
  relations: RelationFact[];
}

/**
 * Shorten an id that would pass the store's id size limit, keeping it unique with a digest of the full id.
 *
 * @param eid (string): the id.
 * @return (string): the id, or its leading part followed by "~" and a digest of the whole.
 */
function fit(eid: string): string {
  const data = utf8(eid);
  if (data.length <= MAX_ID_BYTES) return eid;
  let head = "";
  let size = 0;
  for (const ch of eid) {
    size += utf8(ch).length;
    if (size > MAX_ID_BYTES - 26) break;
    head += ch;
  }
  return `${head}~${contentHash(data)}`;
}

/**
 * The canonical form of an id at its place among those that share a spelling: plain first, then "#2", "#3".
 *
 * @param eid (string): the raw id.
 * @param count (number): its place, from 1.
 * @return (string): the canonical id.
 */
function numbered(eid: string, count: number): string {
  return canonicalEntityId(fit(count === 1 ? eid : `${eid}#${count}`));
}

/**
 * Give each raw id its canonical form, numbering later ones that collide with an earlier one: "#2", "#3".
 *
 * @param raw (string[]): the ids, in the order that decides which one keeps the plain form.
 * @param taken (Iterable<string>): canonical ids none of them may get.
 * @return (string[]): the unique ids, in the same order.
 */
function unique(raw: string[], taken: Iterable<string> = []): string[] {
  const seen = new Map<string, number>();
  const used = new Set(taken);
  return raw.map((eid) => {
    const key = numbered(eid, 1);
    let count = (seen.get(key) ?? 0) + 1;
    while (used.has(numbered(eid, count))) count += 1;
    seen.set(key, count);
    const found = numbered(eid, count);
    used.add(found);
    return found;
  });
}

/**
 * The language a module name belongs to: JavaScript for JS and TS, else the file's own.
 *
 * @param language (string): the file's language id.
 * @return (string): the module language.
 */
function moduleScope(language: string): string {
  return tables(language).modules ?? language;
}

/**
 * Rename each relative import of a language with package markers, such as Python's __init__.py, to the dotted name it
 * has from the top of its package when that top is a place the resolver searches, so it shares the id of the same
 * module imported by name.
 *
 * @param project (ProjectModel): the parsed project; module references are renamed in place.
 */
function packageModules(project: ProjectModel): void {
  const rules = (language: string) => tables(language).resolve?.modules ?? {};
  const packages = new Set(
    project.files
      .filter((f) => (rules(f.source.language).packages ?? []).includes(basename(f.source.path)))
      .map((f) => `${f.source.root}\u0000${dirname(f.source.path)}`),
  );
  for (const model of project.files) {
    const here = dirname(model.source.path);
    let top = here;
    while (top && packages.has(`${model.source.root}\u0000${top}`)) top = dirname(top);
    const m = rules(model.source.language);
    const bases = new Set((m.search ?? []).map((w) => PLACES[w]));
    if (m.relative !== "dots" || top === here || !bases.has(top)) continue;
    const prefix = top ? `${top}/` : "";
    for (const ref of model.modules) {
      const rest = ref.module.slice(prefix.length);
      if (ref.relative && ref.module.startsWith(prefix) && rest && !rest.startsWith("..")) {
        ref.module = rest.split("/").join(m.separator ?? "/");
        ref.relative = false;
      }
    }
  }
}

/**
 * The path a file's declaration and call site ids take: its source id, with the "#2" of a file id numbered apart.
 *
 * @param model (FileModel): the parsed file, with its file id assigned.
 * @return (string): the path.
 */
function idPath(model: FileModel): string {
  const path = model.source.source_id;
  let place = 1;
  while (numbered(`file:${path}`, place) !== model.id) place += 1;
  return place === 1 ? path : `${path}#${place}`;
}

/**
 * Give a file's declarations their ids, numbering stubs such as @overload signatures after the others of a name, and CommonJS exports after those.
 *
 * @param model (FileModel): the parsed file.
 * @return (string[]): the ids, in declaration order.
 */
function declarationIds(model: FileModel): string[] {
  const path = idPath(model);
  const decls = model.declarations;
  const last = decls.map((decl) => Number(decl.exported ?? false) * 2 + Number(decl.stub));
  const order = decls.map((_, i) => i).sort((a, b) => last[a]! - last[b]! || a - b);
  const raw = unique(order.map((i) => `${DATA.types[decls[i]!.kind]!.toLowerCase()}:${path}:${decls[i]!.qualified}`));
  const ids: string[] = [];
  order.forEach((i, k) => {
    ids[i] = raw[k]!;
  });
  return ids;
}

/**
 * Give every file, declaration, module reference, call site, and endpoint of a project its "<type>:<path>[:<name>]"
 * or "endpoint:<METHOD> <path>" id.
 *
 * @param project (ProjectModel): the parsed project; ids are set in place, and a later name that collides by case or spacing, in document or path order, gets a "#2" suffix, which a file passes on to the ids of its contents.
 * @param taken (Iterable<string>): the stored file ids of indexed files that this run neither parsed nor retires.
 */
export function assignIds(project: ProjectModel, taken: Iterable<string> = []): void {
  packageModules(project);
  const files = [...project.files].sort((a, b) => comparePy(a.source.source_id, b.source.source_id));
  const fileIds = unique(
    files.map((f) => `file:${f.source.source_id}`),
    taken,
  );
  files.forEach((model, i) => {
    model.id = fileIds[i]!;
  });
  const pairs = new Map<string, [string, string]>();
  for (const f of project.files) {
    const scope = moduleScope(f.source.language);
    for (const ref of f.modules) pairs.set(`${scope}\u0000${ref.module}`, [scope, ref.module]);
  }
  const modules = [...pairs.entries()].sort(([, a], [, b]) => comparePy(a[0], b[0]) || comparePy(a[1], b[1]));
  const moduleIds = unique(modules.map(([, [scope, name]]) => `module:${scope}:${name}`));
  const moduleId = new Map(modules.map(([key], i) => [key, moduleIds[i]!]));
  const routes = new Map<string, [string, string]>();
  for (const f of project.files) for (const r of f.routes) routes.set(`${r.method}\u0000${r.path}`, [r.method, r.path]);
  const endpoints = [...routes.entries()].sort(([, a], [, b]) => comparePy(a[0], b[0]) || comparePy(a[1], b[1]));
  const endpointIds = unique(endpoints.map(([, [method, path]]) => `endpoint:${method} ${path}`));
  const endpointId = new Map(endpoints.map(([key], i) => [key, endpointIds[i]!]));
  for (const model of project.files) {
    const path = idPath(model);
    const declIds = declarationIds(model);
    model.declarations.forEach((decl, i) => {
      decl.id = declIds[i]!;
    });
    const scope = moduleScope(model.source.language);
    for (const ref of model.modules) ref.id = moduleId.get(`${scope}\u0000${ref.module}`)!;
    const keyOf = (call: { label?: string; callee: string }, i: number) =>
      `${call.label || call.callee}\0${call.label?.includes("()") ? i : ""}`;
    const labels = new Map(model.calls.map((call, i) => [keyOf(call, i), call.label || call.callee]));
    const ids = unique([...labels.values()].map((label) => `callsite:${path}:${label}`));
    const callIds = new Map([...labels.keys()].map((key, i) => [key, ids[i]!]));
    model.calls.forEach((call, i) => {
      call.id = callIds.get(keyOf(call, i))!;
    });
    for (const route of model.routes) route.id = endpointId.get(`${route.method}\u0000${route.path}`)!;
  }
}

/**
 * Evidence that quotes a span of a file, with code point offsets that slice the quote out of its text.
 *
 * @param path (string): the file's source id.
 * @param span (Span): the span.
 * @param quote (string): the bounded excerpt that starts the span.
 * @return (EvidenceFact): the evidence input.
 */
function evidence(path: string, span: Span, quote: string): EvidenceFact {
  return { source_id: path, quote, start_offset: span.start, end_offset: span.start + cpLen(quote) };
}

/**
 * The property that says whether a function or method is exported.
 *
 * @param decl (Declaration): the declaration.
 * @return (Record<string, boolean>): the property, or nothing for another declaration.
 */
function exportMark(decl: Declaration): Record<string, boolean> {
  return FUNC_KINDS.has(decl.kind) ? { exported: decl.visible } : {};
}

/**
 * Build the facts one file states, with its File entity carrying a digest of them and of the file text.
 *
 * @param model (FileModel): the parsed file, with ids assigned.
 * @param edges (ResolvedEdge[]): the resolved edges attributed to this file.
 * @return (FileFacts): the facts, as insert.facts takes them.
 */
export function fileFacts(model: FileModel, edges: ResolvedEdge[]): FileFacts {
  const source = model.source;
  const path = source.source_id;
  const language = source.language;
  const fileEntity: EntityFact = {
    id: model.id,
    type: "File",
    name: path,
    properties: { path, language, lines: model.lines },
  };
  const entities: EntityFact[] = [fileEntity];
  const relations = new Map<string, RelationFact>();
  const quoted = new Set<string>();
  const relate = (fromId: string, type: string, toId: string, span: Span, quote: string, many: boolean, how = "") => {
    const key = `${fromId}\u0000${type}\u0000${toId}`;
    const place = `${key}\u0000${span.start}\u0000${quote}`;
    if (quoted.has(place)) return relations.get(key)!.properties;
    const ev = evidence(path, span, quote);
    let rel = relations.get(key);
    if (rel === undefined) {
      rel = {
        from_entity: fromId,
        type,
        to_entity: toId,
        properties: { ...(many ? { lines: [span.line] } : { line: span.line }), ...(how ? { resolution: how } : {}) },
        evidence: [ev],
      };
      relations.set(key, rel);
    } else {
      rel.evidence.push(ev);
      if (many && !quoted.has(`${key}\u0000${span.line}`)) rel.properties.lines!.push(span.line);
    }
    quoted.add(place).add(`${key}\u0000${span.line}`);
    return rel.properties;
  };
  for (const decl of model.declarations) {
    const entity: EntityFact = {
      id: decl.id,
      type: DATA.types[decl.kind]!,
      name: decl.qualified,
      properties: {
        path,
        language,
        line: decl.span.line,
        column: decl.span.column,
        end_line: decl.span.end_line,
        end_column: decl.span.end_column,
        signature: decl.signature,
        ...exportMark(decl),
      },
    };
    if (decl.name !== decl.qualified) entity.aliases = [decl.name];
    entities.push(entity);
    const owner = decl.parent === null ? model.id : model.declarations[decl.parent]!.id;
    relate(owner, "CONTAINS", decl.id, decl.span, decl.excerpt, false);
  }
  const scope = moduleScope(language);
  const seen = new Set<string>();
  for (const ref of model.modules) {
    if (!seen.has(ref.id)) {
      seen.add(ref.id);
      entities.push({
        id: ref.id,
        type: "Module",
        name: ref.module,
        properties: { language: scope, relative: ref.relative },
      });
    }
    relate(model.id, "USES_MODULE", ref.id, ref.span, ref.excerpt, true);
  }
  const linked = new Set(edges.filter((e) => CALL_EDGES.has(e.type)).map((e) => `${e.span.start}:${e.span.end}`));
  for (const call of model.calls) {
    if (!seen.has(call.id)) {
      seen.add(call.id);
      entities.push({ id: call.id, type: "CallSite", name: call.label || call.callee, properties: { path, language } });
    }
    const caller = call.caller === null ? model.id : model.declarations[call.caller]!.id;
    const stated = relate(caller, "CALL_SITE", call.id, call.span, call.excerpt, true);
    if (!linked.has(`${call.span.start}:${call.span.end}`)) stated.unresolved = (stated.unresolved ?? 0) + 1;
  }
  for (const route of model.routes) {
    if (!seen.has(route.id)) {
      seen.add(route.id);
      entities.push({
        id: route.id,
        type: "Endpoint",
        name: `${route.method} ${route.path}`,
        properties: { method: route.method, path: route.path },
      });
    }
  }
  for (const binding of model.bindings) {
    if (binding.kind === "mapping" && binding.owner !== null) {
      const decl = model.declarations[binding.owner]!;
      entities.push({
        id: `table:${decl.id.slice(decl.id.indexOf(":") + 1)}`,
        type: "Table",
        name: binding.name,
        properties: { path, language },
      });
    }
  }
  for (const edge of edges) relate(edge.from_id, edge.type, edge.to_id, edge.span, edge.excerpt, true, edge.resolution);
  const facts: FileFacts = { entities, relations: [...relations.values()] };
  const digest = { text: contentHash(utf8(source.text)), facts };
  fileEntity.properties.digest = contentHash(utf8(pyJsonDumps(digest, { sortKeys: true })));
  return facts;
}
