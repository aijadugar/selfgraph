import type { GraphAccess } from "../access.js";
import { ValidationError } from "../errors.js";
import { canonicalEntityId } from "../ids.js";
import { comparePy } from "../internal/py.js";
import type { EndpointsResult, Entity, UnusedResult } from "../models.js";
import * as ops from "../ops.js";
import type { GraphPrimitives } from "../protocols.js";
import {
  endpoint,
  flagsPartial,
  followed,
  IMPACT_DEFAULTS,
  IMPACT_TYPES,
  load,
  neighbors,
  walk,
} from "../retrieval.js";
import { checkOptions, keysOf, requireBool, requireInt } from "../validate.js";
import { CONSTRUCTION, DATA, inTests } from "./languages.js";

export interface CodeUnusedOptions {
  limit?: number | undefined;
  skip_handlers?: boolean | undefined;
  skip_tests?: boolean | undefined;
  skip_exported?: boolean | undefined;
}

export interface CodeEndpointsOptions {
  limit?: number | undefined;
}

const UNUSED_KEYS = keysOf<CodeUnusedOptions>({
  limit: true,
  skip_handlers: true,
  skip_tests: true,
  skip_exported: true,
});
const ENDPOINTS_KEYS = keysOf<CodeEndpointsOptions>({ limit: true });

/**
 * Check the limit of a code read.
 *
 * @param limit (number | undefined): the most entries to return, or undefined for the default.
 * @return (number): the limit; throws ValidationError unless it is an integer of at least 1.
 */
function limited(limit: number | undefined): number {
  const most = limit ?? IMPACT_DEFAULTS.limit;
  requireInt("limit", most);
  if (most < 1) throw new ValidationError(`limit must be >= 1, got ${most}`, { field: "limit" });
  return most;
}

/**
 * Read the name a callee calls: its last segment, without the type arguments after it.
 *
 * @param callee (string): the callee as written, such as "service.save::<u8>".
 * @return (string): the name, or "" when type arguments are all it holds.
 */
function called(callee: string): string {
  let end = callee.length;
  for (;;) {
    while (end && ": \t\r\n".includes(callee[end - 1]!)) end -= 1;
    if (!end || !">]}".includes(callee[end - 1]!)) {
      return callee
        .slice(0, end)
        .split(/[.:>\\ \t\r\n]/)
        .pop()!;
    }
    let depth = 0;
    while (end) {
      end -= 1;
      if ("<[{".includes(callee[end]!)) depth -= 1;
      else if (">]}".includes(callee[end]!) && !(end && "-=".includes(callee[end - 1]!))) depth += 1;
      if (depth <= 0) break;
    }
  }
}

/**
 * Take the name a call to a function ends in.
 *
 * @param entity (Entity): the function.
 * @return (string): the last part of its qualified name.
 */
export function plainName(entity: Entity): string {
  return called(entity.name) || entity.name.split(".").pop()!;
}

/**
 * Count the unresolved calls that use some names.
 *
 * @param store (GraphPrimitives): the graph reader.
 * @param ns (string): the namespace.
 * @param names (Set<string>): the plain function names.
 * @param asOf (AsOf | null): the time to read the calls at.
 * @return (Promise<Map<string, number>>): the unresolved calls by name.
 */
export async function unresolved(
  store: GraphPrimitives,
  ns: string,
  names: Set<string>,
  asOf: ops.AsOf | null = null,
): Promise<Map<string, number>> {
  const named = (row: Record<string, unknown>) => row.type === "CallSite" && names.has(called(row.name as string));
  const rows = await ops.readPrefixes(store, ns, {}, [["callsite:", true]], null, Number.MAX_SAFE_INTEGER, named);
  const sites = new Map(rows.map((row) => [row.id as string, called(row.name as string)]));
  const count = new Map<string, number>();
  for (const [id, rels] of await neighbors(store, ns, [...sites.keys()], asOf, "in")) {
    const name = sites.get(id)!;
    for (const { type, properties } of rels) {
      if (type !== "CALL_SITE" || typeof properties.unresolved !== "number") continue;
      count.set(name, (count.get(name) ?? 0) + properties.unresolved);
    }
  }
  return count;
}

/**
 * List the indexed functions and methods with no incoming CALLS, CONSTRUCTS, or REFERENCES, by id.
 *
 * @param graph (GraphAccess): the graph to read.
 * @param options (CodeUnusedOptions): limit (default 500), skip_handlers, true to leave out route handlers, skip_tests, true to leave out test code, and skip_exported, true to leave out what code outside its file or package can use by its language's rule, and a program's main.
 * @return (UnusedResult): each function with how many unresolved calls use its name, and whether limit cut the list.
 */
export async function codeUnused(graph: GraphAccess, options: CodeUnusedOptions = {}): Promise<UnusedResult> {
  checkOptions("code.unused", options, UNUSED_KEYS);
  const limit = limited(options.limit);
  const { skip_handlers = false, skip_tests = false, skip_exported = false } = options;
  for (const [name, value] of Object.entries({ skip_handlers, skip_tests, skip_exported })) requireBool(name, value);
  await graph.ensureReady();
  const types = followed("in", IMPACT_TYPES, graph.schema)!;
  return flagsPartial(() =>
    graph.read(async (store, ns) => {
      const found: Entity[] = [];
      for (const kind of ["function", "method"]) {
        if (found.length > limit) break;
        const listed = (after: string | null, size: number) =>
          ops.listEntities(store, ns, { type: DATA.types[kind], skip: 0, limit: size, after });
        for await (const page of ops.keyset(listed)) {
          let pool = page.filter(
            (e) => !(skip_tests && inTests(e)) && !(skip_exported && e.properties.exported === true),
          );
          const ids = () => pool.map((e) => e.id);
          const into = await neighbors(store, ns, ids(), null, "in");
          pool = pool.filter((e) => {
            const rels = into.get(e.id)!;
            return rels.some((r) => r.type === "CONTAINS") && !rels.some((r) => types.has(r.type));
          });
          if (skip_handlers) {
            const out = await neighbors(store, ns, ids(), null, "out");
            pool = pool.filter((e) => !out.get(e.id)!.some((r) => r.type === "EXPOSES"));
          }
          found.push(...pool);
          if (found.length > limit) break;
        }
      }
      const kept = found.slice(0, limit);
      const names = new Set(kept.map(plainName));
      const count = names.size ? await unresolved(store, ns, names) : new Map<string, number>();
      return {
        unused: kept.map((entity) => ({ entity, unresolved_calls: count.get(plainName(entity)) ?? 0 })),
        truncated: found.length > limit,
      };
    }),
  );
}

/**
 * List the endpoints whose route handler is a code entity or reaches it, nearest first, then by id.
 *
 * @param graph (GraphAccess): the graph to read.
 * @param entityId (string): the declaration or file to start from.
 * @param options (CodeEndpointsOptions): limit, the most endpoints to return (default 500).
 * @return (EndpointsResult): the start, each endpoint with its nearest handler and how many hops, as codeImpact counts them, that handler is from the start, and whether limit cut the list; throws NotFoundError when the entity does not exist.
 */
export async function codeEndpoints(
  graph: GraphAccess,
  entityId: string,
  options: CodeEndpointsOptions = {},
): Promise<EndpointsResult> {
  checkOptions("code.endpoints", options, ENDPOINTS_KEYS);
  const eid = canonicalEntityId(entityId);
  const limit = limited(options.limit);
  await graph.ensureReady();
  const types = followed("in", IMPACT_TYPES, graph.schema)!;
  return flagsPartial(() =>
    graph.read(async (store, ns) => {
      const start = await endpoint(store, ns, eid);
      const all = Number.POSITIVE_INFINITY;
      const { entities, dist } = await walk(store, ns, [start], null, "in", types, all, null, CONSTRUCTION);
      const out = await neighbors(
        store,
        ns,
        entities.map((e) => e.id),
        null,
        "out",
      );
      const nearest = new Map<string, Entity>();
      for (const entity of entities) {
        for (const rel of out.get(entity.id)!) {
          if (rel.type === "EXPOSES" && !nearest.has(rel.to_entity)) nearest.set(rel.to_entity, entity);
        }
      }
      const known = new Map<string, Entity>();
      await load(store, ns, known, nearest.keys());
      const ranked = [...known.values()]
        .map((e) => ({ endpoint: e, handler: nearest.get(e.id)!, distance: dist.get(nearest.get(e.id)!.id)! }))
        .sort((a, b) => a.distance - b.distance || comparePy(a.endpoint.id, b.endpoint.id));
      return { start, endpoints: ranked.slice(0, limit), truncated: ranked.length > limit };
    }),
  );
}
