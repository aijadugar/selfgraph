import { DECAY_HINT, ValidationError } from "../errors.js";
import { entityId, normalizeRelType } from "../ids.js";
import { log } from "../internal/log.js";
import { comparePy, pyRepr } from "../internal/py.js";
import { countMethods } from "../internal/telemetry.js";
import { toIso, now as utcNow } from "../internal/time.js";
import { traceMethods } from "../internal/tracing.js";
import { lower } from "../internal/unicode.js";
import * as m from "../maintenance.js";
import type {
  DateTimeInput,
  DecayResult,
  DedupeGroup,
  DedupeResult,
  DuplicateEntityGroup,
  Entity,
  InsertWarning,
  JsonValue,
  MigrateAttributesResult,
  PruneCriterion,
  PrunedEntity,
  PrunedRelation,
  PruneResult,
  Relation,
  RelationLabel,
  RenameTypeResult,
} from "../models.js";
import { insertWarning } from "../models.js";
import * as ops from "../ops.js";
import type { EdgeRow, GraphPrimitives } from "../protocols.js";
import { DefaultResolver, duplicateEntities } from "../resolution.js";
import { canonicalEntityType, canonicalRelationType, relationIndex, relationTypeForms } from "../schema.js";
import {
  checkOptions,
  didYouMean,
  keysOf,
  parseTime,
  requireBool,
  requireInt,
  requireJsonMapping,
  requireList,
  requireOptionalText,
  requireStr,
  suggestKey,
} from "../validate.js";
import { Resource } from "./common.js";

export interface DecayOptions {
  half_life_days?: number | undefined;
  now?: DateTimeInput | null | undefined;
  dry_run?: boolean | undefined;
}

export interface PruneOptions {
  min_relevance?: number | null | undefined;
  older_than?: DateTimeInput | null | undefined;
  types?: readonly string[] | null | undefined;
  relation_types?: readonly string[] | null | undefined;
  orphaned?: boolean | undefined;
  retired_before?: DateTimeInput | null | undefined;
  include_certified?: boolean | undefined;
  max_delete?: number | null | undefined;
  dry_run?: boolean | undefined;
}

export interface DedupeRelationsOptions {
  dry_run?: boolean | undefined;
}

export interface MigrateAttributesOptions {
  from_key?: string | null | undefined;
  to_key?: string | null | undefined;
  key?: string | null | undefined;
  value?: JsonValue | undefined;
  dry_run?: boolean | undefined;
}

export interface RenameTypeOptions {
  kind?: "entity" | "relation" | undefined;
  dry_run?: boolean | undefined;
}

const DECAY_KEYS = keysOf<DecayOptions>({ half_life_days: true, now: true, dry_run: true });
export const PRUNE_KEYS = keysOf<PruneOptions>({
  min_relevance: true,
  older_than: true,
  types: true,
  relation_types: true,
  orphaned: true,
  retired_before: true,
  include_certified: true,
  max_delete: true,
  dry_run: true,
});
export interface DuplicateEntitiesOptions {
  type?: string | null | undefined;
  threshold?: number | undefined;
  limit?: number | undefined;
  max_comparisons?: number | null | undefined;
  signal?: AbortSignal | undefined;
}

const DEDUPE_RELATIONS_KEYS = keysOf<DedupeRelationsOptions>({ dry_run: true });
const RENAME_TYPE_KEYS = keysOf<RenameTypeOptions>({ kind: true, dry_run: true });
const DUPLICATE_ENTITIES_KEYS = keysOf<Omit<DuplicateEntitiesOptions, "signal">>({
  type: true,
  threshold: true,
  limit: true,
  max_comparisons: true,
});
const UNSCORED = `no items have a relevance score yet; ${DECAY_HINT}`;
const SURVIVOR_RULE =
  "each group keeps its lowest relation id as the survivor and only the survivor's version history; " +
  "every version of each duplicate is deleted (versions_lost)";

/**
 * Validate the arguments of Maintenance.prune and fill in their defaults.
 *
 * @param options (PruneOptions): the arguments.
 * @return (object): the checked arguments, and in current whether a criterion other than retired_before is set.
 */
export function checkPrune(options: PruneOptions) {
  const minRelevance = options.min_relevance ?? null;
  if (minRelevance !== null) m.requireNumber("min_relevance", minRelevance, false, 1);
  const olderThan = parseTime(options.older_than, "older_than");
  if (olderThan !== null) ops.requireNotFuture("older_than", olderThan, "prune removes items older than");
  const before = parseTime(options.retired_before, "retired_before");
  if (before !== null) ops.requireNotFuture("retired_before", before, "prune removes versions retired before");
  const types = options.types ?? null;
  const relTypes = options.relation_types ?? null;
  if (types !== null) requireList("types", types);
  if (relTypes !== null) requireList("relation_types", relTypes);
  const orphaned = options.orphaned ?? false;
  requireBool("orphaned", orphaned);
  const includeCertified = options.include_certified ?? false;
  requireBool("include_certified", includeCertified);
  const dryRun = options.dry_run ?? true;
  requireBool("dry_run", dryRun);
  const maxDelete: unknown = options.max_delete ?? null;
  if (maxDelete !== null) {
    requireInt("max_delete", maxDelete);
    if (maxDelete < 0) throw new ValidationError(`max_delete must be >= 0, got ${maxDelete}`, { field: "max_delete" });
  }
  const current = minRelevance !== null || olderThan !== null || orphaned;
  if (!current && before === null) {
    throw new ValidationError(
      "prune needs min_relevance, older_than, orphaned, or retired_before; types and relation_types only narrow them",
    );
  }
  return { minRelevance, olderThan, before, types, relTypes, orphaned, includeCertified, dryRun, maxDelete, current };
}

/**
 * Warn that no stored entity or relation has a type, naming the closest stored type when one is close.
 *
 * @param runner (GraphPrimitives): graph runner.
 * @param ns (string): namespace.
 * @param kind (string): "entity" or "relation".
 * @param asked (string): the type the caller named, for the message.
 * @param wanted (string): the asked type in the form stored types are compared in.
 * @param key ((type: string) => string): maps a stored type to that form.
 * @return (InsertWarning[]): a type_not_stored warning, or none when a stored item has the type.
 */
async function unstoredType(
  runner: GraphPrimitives,
  ns: string,
  kind: string,
  asked: string,
  wanted: string,
  key: (type: string) => string = String,
): Promise<InsertWarning[]> {
  const items = kind === "entity" ? await m.scanEntities(runner, ns) : await m.scanRelations(runner, ns);
  const held = new Map(items.map((item) => [key(item.type), item.type]));
  if (held.has(wanted)) return [];
  const close = suggestKey(wanted, [...held.keys()].sort(comparePy));
  const message = `no stored ${kind} has type ${pyRepr(asked)}${didYouMean(close && (held.get(close) ?? null))}`;
  return [insertWarning("type_not_stored", message)];
}

/**
 * The endpoints and type of a relation, as a plan lists them.
 *
 * @param relation (Relation): the relation version.
 * @return (RelationLabel): its endpoints and type.
 */
const planRelation = (relation: Relation): RelationLabel => ({
  from_entity: relation.from_entity,
  type: relation.type,
  to_entity: relation.to_entity,
});

/**
 * The name, type, or endpoints of each entity and relation a prune removes, with the criteria it matched.
 *
 * @param ids ({ entity_ids: string[]; relation_ids: string[] }): the entities and relations removed.
 * @param named (Map<string, Entity>): the entities read, by id.
 * @param ends (Map<string, RelationLabel>): the relations read, by id.
 * @param criteria (PruneCriterion[]): the criteria an entity or a directly matched relation met.
 * @param reasons (Map<string, PruneCriterion[]>): the criteria of each directly matched or compacted relation.
 * @return (object): entity_details and relation_details.
 */
function pruneDetails(
  ids: { entity_ids: string[]; relation_ids: string[] },
  named: Map<string, Entity>,
  ends: Map<string, RelationLabel>,
  criteria: PruneCriterion[],
  reasons: Map<string, PruneCriterion[]>,
): { entity_details: Record<string, PrunedEntity>; relation_details: Record<string, PrunedRelation> } {
  const entity_details: Record<string, PrunedEntity> = {};
  for (const eid of ids.entity_ids) {
    const e = named.get(eid);
    if (e) entity_details[eid] = { type: e.type, name: e.name, matched: criteria };
  }
  const relation_details: Record<string, PrunedRelation> = {};
  for (const rid of ids.relation_ids) {
    const label = ends.get(rid);
    if (label) relation_details[rid] = { ...label, matched: reasons.get(rid) ?? ["endpoint"] };
  }
  return { entity_details, relation_details };
}

export class Maintenance extends Resource {
  /**
   * Score every entity and current relation by recency and frequency and store it as relevance.
   *
   * relevance = recency * (1 + frequency) / 2, rounded to six decimals, where recency = 0.5 ** (age_days / half_life_days) from the latest of created_at, updated_at, and event_time, and frequency = n / (n + 1) with n = source_count, plus degree (current relations touching it) for an entity. With dry_run false, scores are written in place with relevance_at, without a new version and without touching user properties. Nothing is deleted; rerunning with the same now writes nothing.
   *
   * @param options (DecayOptions): half_life_days (default 30), now (default the current time, at most one minute ahead), and dry_run (true by default) to compute without writing.
   * @return (DecayResult): the score per entity and relation id and how many were written.
   */
  async decay(options: DecayOptions = {}): Promise<DecayResult> {
    return this.graph.tracked(() => this.runDecay(options), false, true);
  }

  /**
   * Score and write relevance, for decay, once close waits for the whole call.
   *
   * @param options (DecayOptions): as for decay.
   * @return (DecayResult): as for decay.
   */
  private async runDecay(options: DecayOptions): Promise<DecayResult> {
    checkOptions("maintenance.decay", options, DECAY_KEYS);
    const halfLife = options.half_life_days ?? 30;
    m.requireNumber("half_life_days", halfLife, true);
    const now = parseTime(options.now, "now");
    const dryRun = options.dry_run ?? true;
    requireBool("dry_run", dryRun);
    const at = now ?? utcNow();
    ops.requireNotFuture("now", at, "decay scores items as of");
    const [relations, entities] = await this.graph.read(async (store, ns) => [
      await m.scanRelations(store, ns),
      await m.scanEntities(store, ns),
    ]);
    const degree = new Map<string, number>();
    for (const rel of relations) {
      for (const eid of new Set([rel.from_entity, rel.to_entity])) degree.set(eid, (degree.get(eid) ?? 0) + 1);
    }
    const relScores = new Map(
      relations.map((r) => [r.id, m.relevanceScore([r.created_at, r.event_time], at, halfLife, r.source_count)]),
    );
    const entScores = new Map(
      entities.map((e) => [
        e.id,
        m.relevanceScore([e.created_at, e.updated_at], at, halfLife, e.source_count + (degree.get(e.id) ?? 0)),
      ]),
    );
    const result: DecayResult = {
      dry_run: dryRun,
      half_life_days: halfLife,
      now: at,
      entities: Object.fromEntries(entScores),
      relations: Object.fromEntries(relScores),
      entity_details: Object.fromEntries(entities.map((e) => [e.id, { type: e.type, name: e.name }])),
      relation_details: Object.fromEntries(relations.map((r) => [r.id, planRelation(r)])),
      updated_entities: 0,
      updated_relations: 0,
    };
    if (dryRun) return result;
    const stamp = toIso(at);
    const stale = <T extends { id: string; relevance: number | null; relevance_at: Date | null }>(
      items: T[],
      scores: Map<string, number>,
    ) => items.filter((x) => x.relevance !== scores.get(x.id) || toIso(x.relevance_at) !== stamp);
    for (const batch of ops.batches(stale(entities, entScores))) {
      const scores = new Map(batch.map((e) => [e.id, entScores.get(e.id)!]));
      result.updated_entities += await this.graph.write((tx, ns) => m.writeEntityRelevance(tx, ns, scores, at));
    }
    for (const batch of ops.batches(stale(relations, relScores))) {
      const scores = new Map(batch.map((r) => [r.id, relScores.get(r.id)!]));
      result.updated_relations += await this.graph.write((tx, ns) =>
        m.writeRelationRelevance(tx, ns, batch, scores, at),
      );
    }
    const { updated_entities, updated_relations } = result;
    const ns = pyRepr(this.graph.namespace);
    log(
      `scored relevance on ${updated_entities} entities and ${updated_relations} relations in namespace ${ns}`,
      "info",
    );
    return result;
  }

  /**
   * Remove entities and current relations that are below a relevance, older than a time, or orphaned.
   *
   * Every given criterion among min_relevance, older_than, and orphaned must hold. orphaned matches entities that no current relation, current preference, decision, live merge record, or evidence record references, and no relation directly. retired_before also compacts history on its own: a relation a contradiction retired before that time is deleted with every version, and every other relation loses each older version whose successor was written and took effect before it, keeping its newest version. With orphaned and retired_before, a relation version retired at or after that time keeps both its endpoints, so an orphan prune never takes history the compaction keeps. An item never scored by decay, or written since decay last scored it (an entity updated or a relation version created after its relevance_at), never matches min_relevance, and with min_relevance a current relation like that keeps both its endpoints, so a fact added since decay never goes with an entity decay scored low. With older_than, a relation version, current or retired, whose latest timestamp is not before it keeps both its endpoints, so a newer relation is never removed through an old entity; this covers relations only, and newer preferences and decisions still go with their old entities. types narrows the entities to these entity types and relation_types the relations to these relation types; neither is a criterion on its own. Given only one of them, the other kind is not matched directly, so types alone removes no relation except those of a removed entity, and relation_types alone removes no entity. Removal goes through the normal deletes, so a removed entity takes its relations, evidence, preferences, and decisions with it; those cascaded relations, current or retired, are listed too. Without retired_before only current relations are matched: a relation a contradiction invalidated stays as history unless its entity is removed. Removal runs in batches of up to 1000 ids per transaction. A certified relation, and each entity it connects, is kept and listed in certified unless include_certified is set. merge_ids lists the live merge records a removed entity takes with it, whose unmerge is then lost. With max_delete, an applied prune whose plan removes more entities and relations than that fails with delete_limit before it deletes anything; it counts the planned entities and relations, not cascaded preference versions, decisions, or evidence. A relation version that takes effect or is retired later than now is never removed and keeps both its endpoints, so a scheduled relation and the one it displaces stay; such a preference version keeps its subject, value, and about entities. A relation a decision uses as a step is never removed directly or by retired_before and is listed in decision_steps, so a prune deletes a decision only with an entity it removes.
   *
   * @param options (PruneOptions): min_relevance, older_than (at most one minute ahead), types (entity types, not their subtypes, ignoring letter case; with a schema, an alias matches its type), relation_types, orphaned, retired_before (at most one minute ahead), include_certified (false by default), max_delete (the most entities and relations an applied prune may remove, at least 0, or null for no bound), and dry_run (true by default).
   * @return (PruneResult): the entity and relation ids removed, or that would be, the certified relations kept, the relations kept as decision steps, how many versions each trimmed relation loses, the merge records lost, and delete counts (no deleted block on a dry run); with min_relevance and nothing scored yet, a note says to run decay first.
   */
  async prune(options: PruneOptions = {}): Promise<PruneResult> {
    return this.graph.tracked(() => this.runPrune(options), false, true);
  }

  /**
   * Plan and apply a prune, for prune, once close waits for the whole call.
   *
   * @param options (PruneOptions): as for prune.
   * @return (PruneResult): as for prune.
   */
  private async runPrune(options: PruneOptions): Promise<PruneResult> {
    checkOptions("maintenance.prune", options, PRUNE_KEYS);
    const { minRelevance, olderThan, before, types, relTypes, orphaned, includeCertified, dryRun, maxDelete, current } =
      checkPrune(options);
    const narrowed = types !== null || relTypes !== null;
    await this.graph.ensureReady();
    const schema = this.graph.schema;
    const typeKey = (etype: string): string => ops.entityTypeKey(etype, (type) => canonicalEntityType(type, schema));
    const entityTypes = narrowed ? new Set((types ?? []).map(typeKey)) : null;
    const relationTypes = narrowed
      ? new Set((relTypes ?? []).flatMap((type) => [...relationTypeForms(type, schema)]))
      : null;
    const matches = (
      relevance: number | null,
      stamps: Array<Date | null>,
      kind: string,
      allowed: Set<string> | null,
    ): boolean => {
      if (!current || (allowed !== null && !allowed.has(kind))) return false;
      if (minRelevance !== null && (relevance === null || relevance >= minRelevance)) return false;
      return olderThan === null || m.latest(stamps).getTime() < olderThan.getTime();
    };

    const [relations, entities, merges, used, scanned, ns] = await this.graph.read(async (store, ns) => {
      const relations = await m.scanRelations(store, ns);
      return [
        relations,
        await m.scanEntities(store, ns),
        await m.scanLiveMerges(store, ns),
        orphaned ? await m.referencedEntities(store, ns, relations) : new Set<string>(),
        before === null ? new Map<string, EdgeRow[]>() : await m.scanHistory(store, ns),
        ns,
      ] as const;
    });
    const entityMatches = (e: Entity) =>
      matches(m.freshRelevance(e), [e.created_at, e.updated_at], typeKey(e.type), entityTypes);
    const at = utcNow();
    const relationMatches = (r: Relation) =>
      !orphaned &&
      !ops.pending(r, at) &&
      matches(m.freshRelevance(r), [r.created_at, r.event_time], r.type, relationTypes);
    const holds = (r: Relation): boolean => {
      if (ops.pending(r, at)) return true;
      if (minRelevance !== null && r.is_current && m.freshRelevance(r) === null) return true;
      if (olderThan !== null && m.latest([r.created_at, r.event_time]).getTime() >= olderThan.getTime()) return true;
      const ended = r.invalidated_known_at ?? r.invalidated_at;
      return orphaned && before !== null && ended !== null && ended.getTime() >= before.getTime();
    };
    const hit = new Set(entities.filter((e) => !used.has(e.id) && entityMatches(e)).map((e) => e.id));
    const hitRels = new Set(relations.filter(relationMatches).map((r) => r.id));
    const certifiedRels = includeCertified ? [] : relations.filter((r) => r.certified_at !== null);
    const kept = new Set(certifiedRels.map((r) => r.id));
    const touching = await this.graph.read((store, n) => m.versionsTouching(store, n, [...hit].sort(comparePy)));
    const held = new Set([...certifiedRels, ...touching.filter(holds)].flatMap((r) => [r.from_entity, r.to_entity]));
    for (const eid of await this.graph.read((store, n) => m.scheduledStanceEntities(store, n, at))) held.add(eid);
    const doomed = [...hit].filter((eid) => !held.has(eid)).sort(comparePy);
    const gone = new Set(doomed);
    const cascaded = m.takenBy(touching, doomed);
    const candidates = new Set([...hitRels].filter((rid) => !cascaded.has(rid) && !kept.has(rid)));
    const steps = await this.graph.read((store, n) => m.steppedRelations(store, n, [...candidates]));
    const direct = relations
      .filter((r) => candidates.has(r.id) && !steps.has(r.id))
      .map((r) => r.id)
      .sort(comparePy);
    const skip = new Set([...cascaded, ...direct]);
    const history = new Map(
      [...scanned].filter(
        ([rid, [e]]) =>
          !skip.has(rid) &&
          !gone.has(e!.from_id) &&
          !gone.has(e!.to_id) &&
          (relationTypes === null || relationTypes.has(e!.type)),
      ),
    );
    const [ended, keptHistory, trimmed]: [string[], string[], Map<string, EdgeRow[]>] =
      before === null ? [[], [], new Map()] : m.planHistory(history, before, includeCertified);
    const historySteps = await this.graph.read((store, n) => m.steppedRelations(store, n, ended));
    const decisionSteps = [...new Set([...steps, ...historySteps])].sort(comparePy);
    const whole = ended.filter((rid) => !historySteps.has(rid));
    const relationIds = [...new Set([...cascaded, ...direct, ...whole])].sort(comparePy);
    const certified = [
      ...certifiedRels
        .filter((r) => hitRels.has(r.id) || hit.has(r.from_entity) || hit.has(r.to_entity))
        .map((r) => r.id),
      ...keptHistory,
    ].sort(comparePy);
    const compacted = [...new Set([...whole, ...keptHistory, ...trimmed.keys()])].sort(comparePy);
    const note =
      minRelevance !== null && [...entities, ...relations].every((item) => item.relevance === null) ? UNSCORED : null;
    const plan = {
      dry_run: dryRun,
      entity_ids: doomed,
      relation_ids: relationIds,
      certified,
      decision_steps: decisionSteps,
      merge_ids: merges
        .filter((row) => gone.has(row.survivor_id as string) || gone.has(row.absorbed_id as string))
        .map((row) => row.id as string),
      retired_versions: Object.fromEntries(
        [...trimmed].map(([rid, edges]) => [rid, history.get(rid)!.length - edges.length]),
      ),
    };
    const ends = new Map([...relations, ...touching].map((r) => [r.id, planRelation(r)]));
    for (const [rid, [edge]] of history) ends.set(rid, planRelation(ops.relationOf(edge!)));
    const given = [
      ["min_relevance", minRelevance !== null],
      ["older_than", olderThan !== null],
      ["orphaned", orphaned],
    ] as const;
    const criteria = given.filter(([, on]) => on).map(([name]) => name);
    const reasons = new Map<string, PruneCriterion[]>(direct.map((rid) => [rid, criteria]));
    for (const rid of whole) reasons.set(rid, ["retired_before"]);
    const describe = (ids: { entity_ids: string[]; relation_ids: string[] }) =>
      pruneDetails(ids, new Map(entities.map((e) => [e.id, e])), ends, criteria, reasons);
    if (dryRun) return { ...plan, ...describe(plan), note };
    const planned = doomed.length + relationIds.length;
    if (maxDelete !== null && planned > maxDelete) {
      throw new ValidationError(
        `prune would delete ${doomed.length} entities and ${relationIds.length} relations in namespace ${pyRepr(ns)}, ` +
          `${planned} in all, more than max_delete ${maxDelete}; nothing was deleted`,
        { code: "delete_limit", field: "max_delete" },
      );
    }
    const deleted = { ...ops.NO_DELETES, warnings: [] };
    const removed: string[] = [];
    const taken = new Set<string>();
    const merged = new Set<string>();
    const keptNow = new Set(certified);
    const steppedNow = [...decisionSteps];
    for (const batch of ops.batches(doomed)) {
      const done = await this.graph.write((tx, n) =>
        m.pruneEntities(tx, n, batch, entityMatches, includeCertified, this.graph.caps(), orphaned, holds, at),
      );
      ops.addCounts(deleted, done.counts);
      removed.push(...done.entity_ids);
      for (const rid of done.relation_ids) taken.add(rid);
      for (const mid of done.merge_ids) merged.add(mid);
      for (const rid of done.certified) keptNow.add(rid);
    }
    for (const batch of ops.batches(direct)) {
      const done = await this.graph.write((tx, n) =>
        m.pruneRelations(tx, n, batch, relationMatches, includeCertified, this.graph.caps()),
      );
      ops.addCounts(deleted, done.counts);
      for (const rid of done.relation_ids) taken.add(rid);
      for (const rid of done.certified) keptNow.add(rid);
      steppedNow.push(...done.decision_steps);
    }
    const retired = new Map<string, number>();
    for (const batch of ops.batches(compacted)) {
      const [done, lost] = await this.graph.write((tx, n) =>
        m.compactHistory(tx, n, batch, before!, includeCertified, this.graph.caps()),
      );
      ops.addCounts(deleted, done.counts);
      for (const rid of done.relation_ids) taken.add(rid);
      for (const rid of done.certified) keptNow.add(rid);
      steppedNow.push(...done.decision_steps);
      for (const [rid, n] of lost) retired.set(rid, n);
    }
    const result = {
      dry_run: dryRun,
      entity_ids: removed.sort(comparePy),
      relation_ids: [...taken].sort(comparePy),
      certified: [...keptNow].sort(comparePy),
      decision_steps: [...new Set(steppedNow)].sort(comparePy),
      merge_ids: [...merged].sort(comparePy),
      retired_versions: Object.fromEntries([...retired].sort(([a], [b]) => comparePy(a, b))),
    };
    log(
      `pruned ${result.entity_ids.length} entities and ${result.relation_ids.length} relations in namespace '${ns}'`,
      "info",
    );
    return { ...result, ...describe(result), deleted, note };
  }

  /**
   * Collapse parallel current relations with the same endpoints and type but different ids into one.
   *
   * The survivor of each group is the lowest id, whichever is newer, and only its version history is kept: every version of each duplicate is deleted, and the plan lists how many per duplicate in versions_lost (the result's note states the rule). Properties are unioned: the survivor wins a conflict, then each duplicate in id order, and every key a duplicate loses is reported in the group's conflicts. The survivor takes the earliest event_time of the group, the duplicates' evidence moves onto it (recounting its distinct sources), decisions that used a duplicate as a step are repointed to it, and the duplicates are then deleted. Relations a contradiction invalidated are never grouped. A group holding a certified relation is listed in certified and left alone, since merging would change or delete what a person verified; uncertify it to merge.
   *
   * @param options (DedupeRelationsOptions): dry_run, true by default, lists the groups without merging them.
   * @return (DedupeResult): each group's survivor, duplicates, conflicting keys, and versions lost per duplicate, the groups left alone as certified, the survivor rule, and delete counts (no deleted block on a dry run).
   */
  async dedupeRelations(options: DedupeRelationsOptions = {}): Promise<DedupeResult> {
    return this.graph.tracked(() => this.runDedupeRelations(options), false, true);
  }

  /**
   * Plan and apply a dedupe of parallel relations, for dedupeRelations, once close waits for the whole call.
   *
   * @param options (DedupeRelationsOptions): as for dedupeRelations.
   * @return (DedupeResult): as for dedupeRelations.
   */
  private async runDedupeRelations(options: DedupeRelationsOptions): Promise<DedupeResult> {
    checkOptions("maintenance.dedupeRelations", options, DEDUPE_RELATIONS_KEYS);
    const dryRun = options.dry_run ?? true;
    requireBool("dry_run", dryRun);
    const [relations, ns] = await this.graph.read(async (store, ns) => [await m.scanRelations(store, ns), ns] as const);
    const groups = new Map<string, Relation[]>();
    for (const rel of relations) {
      const key = JSON.stringify([rel.from_entity, rel.type, rel.to_entity]);
      groups.set(key, [...(groups.get(key) ?? []), rel]);
    }
    const plan: DedupeGroup[] = [];
    const held: DedupeGroup[] = [];
    const ordered = [...groups.values()]
      .filter((rels) => rels.length > 1)
      .sort(
        ([a], [b]) =>
          comparePy(a!.from_entity, b!.from_entity) ||
          comparePy(a!.type, b!.type) ||
          comparePy(a!.to_entity, b!.to_entity),
      );
    for (const rels of ordered) {
      const [survivor, ...duplicates] = rels.sort((a, b) => comparePy(a.id, b.id)) as [Relation, ...Relation[]];
      const versionsLost: Record<string, number> = {};
      for (const { id } of duplicates) {
        versionsLost[id] = (await this.graph.read((store, n) => ops.listRelationVersions(store, n, id, false))).length;
      }
      (rels.some((r) => r.certified_at !== null) ? held : plan).push({
        from_entity: survivor.from_entity,
        type: survivor.type,
        to_entity: survivor.to_entity,
        survivor: survivor.id,
        duplicates: duplicates.map((r) => r.id),
        conflicts: m.foldProperties(survivor, duplicates)[1],
        versions_lost: versionsLost,
      });
    }
    if (dryRun) return { dry_run: dryRun, groups: plan, certified: held, note: plan.length ? SURVIVOR_RULE : null };
    const deleted = { ...ops.NO_DELETES, warnings: [] };
    const merged: DedupeGroup[] = [];
    for (const group of plan) {
      const ends = [group.from_entity, group.type, group.to_entity] as const;
      const [counts, nowCertified, folded] = await this.graph.write((tx, n) =>
        m.mergeRelations(tx, n, group.survivor, group.duplicates, ends),
      );
      ops.addCounts(deleted, counts);
      if (nowCertified) held.push(group);
      else if (folded !== null) merged.push(folded);
    }
    held.sort(
      (a, b) =>
        comparePy(a.from_entity, b.from_entity) || comparePy(a.type, b.type) || comparePy(a.to_entity, b.to_entity),
    );
    const removed = merged.reduce((n, g) => n + g.duplicates.length, 0);
    log(`deduplicated ${merged.length} relation groups in namespace '${ns}', removing ${removed} duplicates`, "info");
    return { dry_run: dryRun, groups: merged, certified: held, deleted, note: merged.length ? SURVIVOR_RULE : null };
  }

  /**
   * List groups of stored entities the default resolver would merge, without changing anything.
   *
   * A pair is reported when its types are compatible and a fuzzy DefaultResolver with this threshold would merge them: a shared external id, a folded name or alias match, or a similar name that distinctNames keeps together. A group is a connected set of pairs with the confidence and reason of its strongest pair. The similarity pass skips same-type pairs that cannot reach the threshold, but its worst case grows with the square of the largest type's size; max_comparisons fails the call with scan_too_large before that pass when every pair of the same type would be more pairs.
   *
   * @param options (DuplicateEntitiesOptions): type, only entities of this type and the types it may merge with, ignoring letter case; threshold, the name similarity a similarity pair needs, in (0, 1], default 0.92; limit, the most groups to return, default 100; max_comparisons, the most same-type name and alias pairs the similarity pass may compare, at least 1, default null for no bound; signal, an AbortSignal that stops the scoring at its next yield and rejects with the signal's reason.
   * @return (DuplicateEntityGroup[]): each group's entity ids in id order, reason, and confidence; highest confidence first, then by id.
   */
  async duplicateEntities(options: DuplicateEntitiesOptions = {}): Promise<DuplicateEntityGroup[]> {
    return this.graph.tracked(() => this.runDuplicateEntities(options), true);
  }

  /**
   * The body of duplicateEntities, which close waits for as a whole.
   *
   * @param options (DuplicateEntitiesOptions): as for duplicateEntities.
   * @return (DuplicateEntityGroup[]): as for duplicateEntities.
   */
  private async runDuplicateEntities(options: DuplicateEntitiesOptions): Promise<DuplicateEntityGroup[]> {
    const { signal, ...rest } = options;
    checkOptions("maintenance.duplicateEntities", rest, DUPLICATE_ENTITIES_KEYS);
    const type = options.type ?? null;
    requireOptionalText("type filter", type);
    const resolver = new DefaultResolver({ fuzzy: true, threshold: options.threshold ?? 0.92 });
    const limit: unknown = options.limit ?? 100;
    requireInt("limit", limit);
    if (limit < 1) throw new ValidationError(`limit must be >= 1, got ${limit}`, { field: "limit" });
    const maxComparisons: unknown = options.max_comparisons ?? null;
    if (maxComparisons !== null) {
      requireInt("max_comparisons", maxComparisons);
      if (maxComparisons < 1) {
        throw new ValidationError(`max_comparisons must be >= 1, got ${maxComparisons}`, {
          field: "max_comparisons",
        });
      }
    }
    await this.graph.ensureReady();
    const schema = this.graph.schema;
    return this.graph.read((store, ns) =>
      duplicateEntities(store, ns, resolver, {
        type: type === null ? null : ops.cleanText(type),
        limit,
        schema,
        max_comparisons: maxComparisons,
        signal: signal ?? null,
      }),
    );
  }

  /**
   * Rename an entity or relation type across stored data, moving what has it to the new type and id.
   *
   * Every entity of type old, ignoring letter case and placeholders included, takes type new and the id new:<name part>. Its relations move with every version, relation, preference, and decision ids derived from it are derived again, and its evidence, profile, decision links, and the merge records it survived follow. With kind "relation", every version of every relation of type old takes type new, its id derived again when it was derived, with its evidence, decision steps, and retirements. A new id that is already stored is a conflict: a dry run lists it, and an apply throws ConflictError before writing. With a schema, a type it does not declare gives an unknown_entity_type or unknown_relation_type warning, or fails in strict mode.
   *
   * @param old (string): the type to rename.
   * @param type (string): the new type; with a schema, an alias becomes its type name.
   * @param options (RenameTypeOptions): kind, "entity" (default) or "relation"; dry_run, count what would move without moving it, default true.
   * @return (RenameTypeResult): the entities, relations, preferences, and decisions that move, the conflicting ids, and schema warnings.
   */
  async renameType(old: string, type: string, options: RenameTypeOptions = {}): Promise<RenameTypeResult> {
    checkOptions("maintenance.renameType", options, RENAME_TYPE_KEYS);
    requireStr("old type", old, "old");
    requireStr("new type", type, "new");
    const kind = options.kind ?? "entity";
    ops.requireChoice("kind", kind, ["entity", "relation"]);
    const dryRun = options.dry_run ?? true;
    requireBool("dry_run", dryRun);
    await this.graph.ensureReady();
    const { schema } = this.graph;
    let renamed: string;
    let declared: boolean;
    if (kind === "entity") {
      renamed = canonicalEntityType(ops.cleanText(type), schema);
      ops.validateEntityIdentity(entityId(renamed, renamed), renamed, renamed);
      declared = schema === null || schema.entities.some((t) => t.name === renamed);
    } else {
      renamed = normalizeRelType(canonicalRelationType(ops.cleanText(type), schema));
      ops.rejectReservedRelType(renamed, renamed);
      declared = schema === null || relationIndex(schema).has(renamed);
    }
    const given = ops.cleanText(type);
    const same = kind === "entity" ? canonicalEntityType(ops.cleanText(old), schema) : null;
    if (same !== null && lower(given) !== lower(renamed) && lower(same) === lower(renamed)) {
      throw new ValidationError(
        `new type ${pyRepr(given)} is an alias of ${pyRepr(renamed)} in the schema, so renaming ${pyRepr(old)} to it changes nothing`,
        { field: "new" },
      );
    }
    const rename = kind === "entity" ? m.renameEntityType : m.renameRelationType;
    const warnings = this.typeWarnings(kind, renamed, declared, "new", old);
    const result = dryRun
      ? await this.graph.read((store, ns) => rename(store, ns, old, renamed, false))
      : await this.graph.write((tx, ns) => rename(tx, ns, old, renamed, true));
    if (!dryRun) {
      const [moved, noun] = kind === "relation" ? [result.relations, "relations"] : [result.entities, "entities"];
      const ns = this.graph.namespace;
      log(`renamed ${moved} ${noun} of type ${pyRepr(old)} to ${pyRepr(renamed)} in namespace ${pyRepr(ns)}`, "info");
    }
    if (!(kind === "relation" ? result.relations : result.entities)) {
      const [wanted, key] =
        kind === "relation" ? [result.old, String] : [ops.entityTypeKey(old), (t: string) => ops.entityTypeKey(t)];
      const found = await this.graph.read((store, ns) => unstoredType(store, ns, kind, result.old, wanted, key));
      warnings.push(...found);
    }
    return { ...result, warnings };
  }

  /**
   * Rename, drop, or default one property key on every entity of a type, leaving its subtypes alone.
   *
   * The changed entities are checked against the schema as entities.update checks them, failing in strict mode.
   *
   * @param type (string): the entity type, ignoring letter case; with a schema, an alias matches its type.
   * @param action ("rename" | "drop" | "default"): rename, drop, or default.
   * @param options (MigrateAttributesOptions): keys, literal default, preview.
   * @return (MigrateAttributesResult): how many entities change and the rename targets already taken.
   */
  async migrateAttributes(
    type: string,
    action: "rename" | "drop" | "default",
    options: MigrateAttributesOptions = {},
  ): Promise<MigrateAttributesResult> {
    checkOptions("maintenance.migrateAttributes", options, ["from_key", "to_key", "key", "value", "dry_run"]);
    requireStr("type", type);
    ops.requireChoice("action", action, ["default", "drop", "rename"], true);
    const { from_key = null, to_key = null, key = null, value = null, dry_run = true } = options;
    requireBool("dry_run", dry_run);
    if (action === "rename") {
      requireStr("from_key", from_key);
      requireStr("to_key", to_key);
      if (from_key === to_key || key !== null || value !== null)
        throw new ValidationError("rename needs distinct from_key and to_key and no key or value");
      requireJsonMapping("properties", { [from_key!]: null, [to_key!]: null });
    } else {
      requireStr("key", key);
      if (from_key !== null || to_key !== null || (action === "drop" && value !== null))
        throw new ValidationError("drop and default take key, with value only for default");
      requireJsonMapping("properties", { [key!]: value });
    }
    await this.graph.ensureReady();
    const canonical = (t: string) => canonicalEntityType(t, this.graph.schema);
    const normalized = ops.entityTypeKey(type, canonical);
    if (this.graph.schema !== null) {
      const names = new Map(this.graph.schema.entities.map((t) => [ops.entityTypeKey(t.name), t.name]));
      if (!names.has(normalized)) {
        const close = suggestKey(normalized, [...names.keys()].sort(comparePy));
        throw new ValidationError(
          `entity type ${pyRepr(type)} is not in the schema${didYouMean(close && (names.get(close) ?? null))}`,
          { code: "schema_violation", field: "type" },
        );
      }
    }
    const run = (runner: Parameters<typeof m.migrateAttributes>[0], ns: string) =>
      m.migrateAttributes(
        runner,
        ns,
        normalized,
        action,
        from_key,
        to_key,
        key,
        value,
        !dry_run,
        canonical,
        this.graph.schemaCheck,
      );
    const result = dry_run ? await this.graph.read(run) : await this.graph.write(run);
    if (!dry_run) {
      const change = `action=${pyRepr(action)}, from_key=${pyRepr(from_key)}, to_key=${pyRepr(to_key)}, key=${pyRepr(key)}`;
      log(
        `migrated attributes of ${result.entities} entities of type ${pyRepr(normalized)} ` +
          `in namespace ${pyRepr(this.graph.namespace)} (${change})`,
        "info",
      );
    }
    if (!result.entities) {
      const asked = ops.cleanText(type);
      const key = (t: string) => ops.entityTypeKey(t, canonical);
      result.warnings = await this.graph.read((store, ns) => unstoredType(store, ns, "entity", asked, normalized, key));
    }
    return result;
  }
}

traceMethods(Maintenance, "maintenance", [
  "decay",
  "prune",
  "dedupeRelations",
  "duplicateEntities",
  "renameType",
  "migrateAttributes",
]);
countMethods(Maintenance, "maintenance");
