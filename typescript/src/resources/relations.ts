import type { GraphAccess } from "../access.js";
import { judgeContradictions } from "../contradiction.js";
import { NotFoundError } from "../errors.js";
import { canonicalId, normalizeRelType } from "../ids.js";
import { warnSchema } from "../internal/execution.js";
import { pyStrip } from "../internal/py.js";
import { countMethods } from "../internal/telemetry.js";
import { now, toIso } from "../internal/time.js";
import { traceMethods } from "../internal/tracing.js";
import type {
  CorrectedRelation,
  DateTimeInput,
  DeleteResult,
  Evidence,
  EvidenceInput,
  EvidenceRecord,
  InsertWarning,
  JsonObject,
  Page,
  Relation,
} from "../models.js";
import * as ops from "../ops.js";
import type { Redactor } from "../redact.js";
import { aliasRefs, type ContradictionMode, canonicalRelationType, relationTypeForms } from "../schema.js";
import { checkOptions, keysOf, parseTime, requireBool, requireList, requireOptionalText } from "../validate.js";
import {
  CORRECT_KEYS,
  type CorrectOptions,
  countOf,
  GET_KEYS,
  type GetOptions,
  MAX_PAGE_LIMIT,
  PAGE_KEYS,
  type PageOptions,
  paginate,
  parseEvidence,
  Resource,
  VERSIONS_KEYS,
} from "./common.js";

export interface RelationCreateOptions {
  id?: string | null | undefined;
  properties?: JsonObject | null | undefined;
  event_time?: DateTimeInput | null | undefined;
  evidence?: readonly EvidenceInput[] | undefined;
  contradiction?: ContradictionMode | null | undefined;
  placeholders?: boolean | undefined;
}

export interface RelationListOptions {
  from_entity?: string | null | undefined;
  type?: string | null | undefined;
  to_entity?: string | null | undefined;
  cursor?: string | null | undefined;
  limit?: number | undefined;
  certified?: boolean | null | undefined;
  include_invalidated?: boolean | undefined;
  as_of?: DateTimeInput | null | undefined;
  known_at?: DateTimeInput | null | undefined;
  valid_from?: DateTimeInput | null | undefined;
  valid_to?: DateTimeInput | null | undefined;
  valid_mode?: ops.ValidMode | undefined;
}

export interface RelationUpdateOptions {
  set_properties?: JsonObject | null | undefined;
  remove_properties?: readonly string[] | undefined;
  clear?: readonly string[] | undefined;
  event_time?: DateTimeInput | null | undefined;
  evidence?: readonly EvidenceInput[] | null | undefined;
}

const CREATE_KEYS = keysOf<RelationCreateOptions>({
  id: true,
  properties: true,
  event_time: true,
  evidence: true,
  contradiction: true,
  placeholders: true,
});
const LIST_KEYS = keysOf<RelationListOptions>({
  from_entity: true,
  type: true,
  to_entity: true,
  cursor: true,
  limit: true,
  certified: true,
  include_invalidated: true,
  as_of: true,
  known_at: true,
  valid_from: true,
  valid_to: true,
  valid_mode: true,
});
const NULL_KEEPS = ["set_properties", "event_time", "evidence"];
const UPDATE_KEYS = keysOf<RelationUpdateOptions>({
  set_properties: true,
  remove_properties: true,
  clear: true,
  event_time: true,
  evidence: true,
});

export interface CertifyOptions {
  /** Who verified it. */
  by: string;
  /** Why, kept with the mark in certifications. */
  note?: string | null | undefined;
}
const CERTIFY_KEYS = keysOf<CertifyOptions>({ by: true, note: true });

export interface EndOptions {
  /** When the relation stopped being true; defaults to now. */
  at?: DateTimeInput | null | undefined;
  /** Evidence for the end, such as the quote saying it ended, recorded with the relation's evidence. */
  evidence?: readonly EvidenceInput[] | null | undefined;
}
const END_KEYS = keysOf<EndOptions>({ at: true, evidence: true });

export class Relations extends Resource {
  /**
   * Bind the relation resource to a graph and the redactor its evidence quotes go through.
   *
   * @param graph (GraphAccess): the graph.
   * @param redact (Redactor | null): masks evidence quotes, or null when redaction is off.
   */
  constructor(
    graph: GraphAccess,
    private readonly redact: Redactor | null = null,
  ) {
    super(graph);
  }

  /**
   * Create a relation; fail if its current id exists, except a retired relation is reasserted. Use insert.facts for idempotent upserts.
   *
   * A reassertion carries exactly the given properties and emits a "relation_reasserted" warning naming the retired revision. With placeholders, an endpoint the graph does not hold is stored as a placeholder entity and reported as a "placeholder_created" warning, instead of failing.
   *
   * Under contradiction mode llm the cardinality rules run as supersede, then the LLM judges older rival relations and retires the ones the new relation makes untrue.
   *
   * In strict schema mode a max_count conflict with the stored graph throws ValidationError, unless the contradiction mode is supersede, which retires the older relation instead, or off, which skips max_count checks.
   *
   * @param fromEntity (string): the source entity id.
   * @param type (string): the relation type, normalized to UPPER_SNAKE; a schema alias becomes the schema's type.
   * @param toEntity (string): the destination entity id.
   * @param options (RelationCreateOptions): an explicit id, properties, event time, evidence, a per-call contradiction mode whose warnings go to stderr, and placeholders.
   * @return (Relation): the created relation; throws ConflictError when the id already exists.
   */
  async create(
    fromEntity: string,
    type: string,
    toEntity: string,
    options: RelationCreateOptions = {},
  ): Promise<Relation> {
    checkOptions("relations.create", options, CREATE_KEYS);
    const eventTime = parseTime(options.event_time, "event_time");
    const evidence = maskedEvidence(parseEvidence(options.evidence ?? []), this.redact);
    await this.graph.ensureReady();
    const { judged, ...conflicts } = this.graph.contradictionFor(options.contradiction, this.graph.schema);
    const strict = this.graph.schemaMode === "strict" && conflicts.contradiction === "warn";
    const rtype = typeof type === "string" && pyStrip(type) ? canonicalRelationType(type, this.graph.schema) : type;
    const { llm } = this.graph.tiers;
    const warnings: InsertWarning[] = [];
    const rel = await this.graph.write(async (tx, ns) => {
      warnings.length = 0;
      const [from, to] = await aliasRefs(tx, ns, [fromEntity, toEntity], this.graph.schema);
      const fields = {
        from_entity: from!,
        type: rtype,
        to_entity: to!,
        id: options.id,
        properties: options.properties ?? null,
        event_time: eventTime,
        evidence,
        placeholders: options.placeholders ?? false,
      };
      const check = { ...conflicts, ...(strict && { contradiction: "strict" }) };
      let judgment: ((at: Date) => Promise<InsertWarning[]>) | null = null;
      if (judged && llm !== null) {
        const planned = await ops.createRelation(tx, ns, fields, this.graph.schemaCheck, { ...check, dry_run: true });
        judgment = await judgeContradictions(tx, ns, llm, [planned], conflicts.caps, planned.created_at);
      }
      const created = await ops.createRelation(tx, ns, fields, this.graph.schemaCheck, { ...check, warnings });
      if (judgment !== null) warnings.push(...(await judgment(created.created_at)));
      return created;
    });
    rel.warnings.push(...warnings);
    warnSchema(warnings);
    return rel;
  }

  /**
   * Fetch the current version of a relation, or the version valid at a point in time.
   *
   * @param id (string): the relation id.
   * @param options (GetOptions): as_of, fetch the version valid then, as retrieve reads it; known_at, read only what the graph held at that time (alone, it also sets as_of).
   * @return (Relation | null): the current version, or null when the id is unknown, a contradiction retired it, or it is scheduled for later; versions and list({ include_invalidated: true }) still return a retired relation.
   */
  async get(id: string, options: GetOptions = {}): Promise<Relation | null> {
    checkOptions("relations.get", options, GET_KEYS);
    ops.validateOwnId("relation", id);
    const asOf = ops.parseAsOf(options.as_of, options.known_at);
    return this.graph.read(async (store, ns) =>
      ops.getRelationCurrent(store, ns, id, await ops.readAtHeld(store, ns, asOf, this.graph.heldSchedule())),
    );
  }

  /**
   * List current relations, optionally filtered by endpoints and type.
   *
   * @param options (RelationListOptions): from_entity, type, to_entity, cursor, limit, and include_invalidated; certified lists only certified relations, or with false only those not certified; with a schema, a type or alias matches the type and every alias of it, so relations stored under a type that later became an alias are listed too. as_of lists instead the versions valid at that time, and known_at only what the graph held then. valid_from (inclusive) and valid_to (exclusive) list instead the versions valid at some time in that event-time range, either bound alone open on the other side; valid_mode "starts" keeps only those that took effect in it.
   * @return (Page<Relation>): relations ordered by id.
   */
  async list(options: RelationListOptions = {}): Promise<Page<Relation>> {
    return this.graph.tracked(() => this.readList(options), true);
  }

  /**
   * The body of list, which close waits for as a whole.
   *
   * @param options (RelationListOptions): as for list.
   * @return (Page<Relation>): as for list.
   */
  private async readList(options: RelationListOptions): Promise<Page<Relation>> {
    checkOptions("relations.list", options, LIST_KEYS);
    requireBool("include_invalidated", options.include_invalidated ?? false);
    const certified = options.certified ?? null;
    if (certified !== null) requireBool("certified", certified);
    const given = ops.parseAsOf(
      options.as_of,
      options.known_at,
      options.valid_from,
      options.valid_to,
      options.valid_mode,
    );
    await this.graph.ensureReady();
    const named = typeof options.type === "string" && pyStrip(options.type) ? options.type : null;
    const rtype = named === null ? options.type : normalizeRelType(canonicalRelationType(named, this.graph.schema));
    const forms = named === null ? [] : relationTypeForms(named, this.graph.schema);
    const scope = [
      canonicalId(options.from_entity ?? null),
      rtype ?? null,
      canonicalId(options.to_entity ?? null),
      options.include_invalidated ?? false,
      ...[options.valid_from, options.valid_to].map((v) => (typeof v === "string" ? v : toIso(v))),
      options.valid_mode ?? "overlaps",
      ...((options.as_of ?? options.known_at ?? null) === null
        ? []
        : [options.as_of, options.known_at].map((v) => (typeof v === "string" ? v : toIso(v)))),
      ...(certified === null ? [] : [certified]),
    ];
    return this.pageById("relation", options, scope, async (store, ns, window) =>
      ops.listCertified(store, ns, certified, {
        from_entity: options.from_entity,
        type: rtype,
        aliases: forms,
        to_entity: options.to_entity,
        include_invalidated: options.include_invalidated,
        at: await ops.readAtHeld(store, ns, given, this.graph.heldSchedule()),
        ...window,
      }),
    );
  }

  /**
   * Yield every match across pages, following the list cursor.
   *
   * @param options (object): the list filters, and limit: the page size per fetch, not a cap; iteration yields every match; with a schema, an alias matches its type. as_of and known_at read the graph at that time, as list does.
   * @return (AsyncGenerator<Relation>): every matching relation.
   */
  iterate(
    options: Omit<RelationListOptions, "cursor" | "valid_from" | "valid_to" | "valid_mode"> = {},
  ): AsyncGenerator<Relation> {
    checkOptions(
      "relations.iterate",
      options,
      LIST_KEYS.filter((k) => k !== "cursor" && !k.startsWith("valid_")),
    );
    return paginate((cursor) => this.list({ ...options, cursor }));
  }

  /**
   * Count the current relations list would return, optionally of one type, with one query where the store groups counts.
   *
   * @param options ({ type?: string | null }): the relation type filter as list takes it; with a schema, a type or alias matches the type and every alias of it.
   * @return (number): how many relations match.
   */
  async count(options: { type?: string | null } = {}): Promise<number> {
    checkOptions("relations.count", options, ["type"]);
    const type = options.type ?? null;
    requireOptionalText("type filter", type);
    return this.graph.tracked(async () => {
      const held = this.graph.heldSchedule();
      const scheduled = await this.graph.read(
        async (store, ns) => (await ops.readAtHeld(store, ns, null, held)) !== null,
      );
      const catalog = scheduled ? null : await this.catalog();
      if (catalog === null) return countOf(this.iterate({ type, limit: MAX_PAGE_LIMIT }));
      const schema = this.graph.schema;
      const types =
        type === null
          ? null
          : new Set([normalizeRelType(canonicalRelationType(type, schema)), ...relationTypeForms(type, schema)]);
      let n = 0;
      for (const [t, c] of catalog[1]) if (types === null || types.has(t)) n += c;
      return n;
    }, true);
  }

  /**
   * Create a new version of a relation with merged properties; an unchanged update is a no-op.
   *
   * @param id (string): the relation id.
   * @param options (RelationUpdateOptions): properties to set and remove, a new valid time, and evidence records to add.
   * @return (Relation): the new version, current unless supersede retired it.
   */
  async update(id: string, options: RelationUpdateOptions = {}): Promise<Relation> {
    checkOptions("relations.update", options, UPDATE_KEYS);
    ops.validateOwnId("relation", id);
    ops.requireNonNull(options, NULL_KEEPS);
    const args = updateArgs(options, this.redact);
    await this.graph.ensureReady();
    const { contradiction, caps } = this.graph.contradictionFor(null, this.graph.schema);
    return this.graph.write((tx, ns) =>
      ops.updateRelation(tx, ns, id, args, this.graph.schemaCheck, { contradiction, caps }),
    );
  }

  /**
   * Correct when a revision of a relation took effect, in place, instead of adding a later version.
   *
   * update with event_time says the new values start later, so the old version still answers until then. correct says the old start was wrong: the revision answers only from the new time, and under supersede the relations it retired are retired from the new time instead, so reads as_of between the two times return them again. Moving the start earlier retires what the revision now overlaps at a max_count endpoint, as an insert at that time would. A read with known_at before the correction still sees the old time.
   *
   * @param id (string): the relation id.
   * @param options (CorrectOptions): event_time, when the revision really took effect, and revision, the one to correct (default the current one).
   * @return (CorrectedRelation): the corrected revision, and the ids of the relations whose validity changed; throws ValidationError for a retired relation or an unknown revision.
   */
  async correct(id: string, options: CorrectOptions): Promise<CorrectedRelation> {
    checkOptions("relations.correct", options, CORRECT_KEYS);
    ops.validateOwnId("relation", id);
    await this.graph.ensureReady();
    const { contradiction, caps } = this.graph.contradictionFor(null, this.graph.schema);
    return this.graph.write((tx, ns) =>
      ops.correctRelation(tx, ns, id, options.event_time, options.revision ?? null, { contradiction, caps }),
    );
  }

  /**
   * Create a new version of many relations in one write, reading and writing them in batches, as update does.
   *
   * Every relation is read and every change checked before anything is written, so a missing relation or an invalid
   * change leaves the batch unwritten. Each id may appear once. On the auto-commit backends (HydraDB, Kuzu, LadybugDB,
   * FalkorDB) a store failure partway through the writes can leave earlier batches written.
   *
   * @param updates (ReadonlyArray<RelationUpdateOptions & { id: string }>): each relation's id with the options update takes.
   * @return (Relation[]): the new versions, in the order given.
   */
  async updateMany(updates: ReadonlyArray<RelationUpdateOptions & { id: string }>): Promise<Relation[]> {
    const pairs = ops.splitUpdates(updates).map(([id, options]) => {
      checkOptions("relations.updateMany", options, UPDATE_KEYS);
      ops.validateOwnId("relation", id);
      ops.requireNonNull(options, NULL_KEEPS);
      return [id as string, updateArgs(options as RelationUpdateOptions, this.redact)] as const;
    });
    if (!pairs.length) return [];
    await this.graph.ensureReady();
    const { contradiction, caps } = this.graph.contradictionFor(null, this.graph.schema);
    return this.graph.write((tx, ns) =>
      ops.updateRelations(tx, ns, pairs, this.graph.schemaCheck, { contradiction, caps }),
    );
  }

  /**
   * List the evidence records supporting a relation across all its versions.
   *
   * @param id (string): the relation id.
   * @param options (PageOptions): the cursor and page size.
   * @return (Page<EvidenceRecord>): evidence ordered by evidence id; throws NotFoundError for an unknown relation.
   */
  async evidence(id: string, options: PageOptions = {}): Promise<Page<EvidenceRecord>> {
    checkOptions("relations.evidence", options, PAGE_KEYS);
    ops.validateOwnId("relation", id);
    return this.page(options, (store, ns, window) =>
      ops.listEvidence(store, ns, id, "relation", window.skip, window.limit),
    );
  }

  /**
   * List every version of a relation, retired ones included.
   *
   * @param id (string): the relation id.
   * @param options ({ newest_first?: boolean }): newest_first (default true).
   * @return (Relation[]): the versions; throws NotFoundError when the id has none.
   */
  async versions(id: string, options: { newest_first?: boolean | undefined } = {}): Promise<Relation[]> {
    checkOptions("relations.versions", options, VERSIONS_KEYS);
    requireBool("newest_first", options.newest_first ?? true);
    ops.validateOwnId("relation", id);
    const versions = await this.graph.read((store, ns) =>
      ops.listRelationVersions(store, ns, id, options.newest_first ?? true),
    );
    if (!versions.length) throw new NotFoundError("Relation", id, undefined, { namespace: this.graph.namespace });
    return versions;
  }

  /**
   * End a relation at a time with nothing replacing it, retiring its current version and keeping its history.
   *
   * Reads as_of or over a range after the end no longer return it, and it no longer holds a max_count slot.
   * If a future supersession already ends it earlier, the earlier retirement still applies. An insert that
   * states it again with a later event time makes it current again.
   *
   * @param id (string): the relation id.
   * @param options (EndOptions): at, when the relation stopped being true, or null for now, and evidence for the end, recorded as update records it.
   * @return (Relation): the ended version, bounded by an earlier supersession if present.
   */
  async end(id: string, options: EndOptions = {}): Promise<Relation> {
    checkOptions("relations.end", options, END_KEYS);
    ops.validateOwnId("relation", id);
    const evidence = options.evidence == null ? null : maskedEvidence(parseEvidence(options.evidence), this.redact);
    await this.graph.ensureReady();
    return this.graph.write((tx, ns) => ops.endRelation(tx, ns, id, options.at ?? null, evidence));
  }

  /**
   * Mark the current version of a relation as verified, in place, without a new version.
   *
   * A certified relation stays current when a supersede contradiction or insert.text with replace_source would retire it, and retrieval puts it first among equally close facts, marked "[certified]". A later version of the relation starts uncertified.
   *
   * @param id (string): the relation id.
   * @param options (CertifyOptions): by, who verified it, and note, why, kept with the mark in certifications.
   * @return (Relation): the current version with certified_at and certified_by set.
   */
  async certify(id: string, options: CertifyOptions): Promise<Relation> {
    checkOptions("relations.certify", options, CERTIFY_KEYS);
    ops.validateOwnId("relation", id);
    return this.graph.write((tx, ns) =>
      ops.certifyRelation(tx, ns, id, options.by ?? "", now(), "off", null, options.note ?? null),
    );
  }

  /**
   * Remove certification and settle endpoint limits, including retries after a failed settlement.
   *
   * In supersede or llm contradiction mode this retires the relation at once when newer facts fill its max_count endpoint.
   *
   * @param id (string): the relation id.
   * @return (Relation): the stored version after removing certification and settling endpoint limits.
   */
  async uncertify(id: string): Promise<Relation> {
    ops.validateOwnId("relation", id);
    await this.graph.ensureReady();
    const { contradiction, caps } = this.graph.contradictionFor(null, this.graph.schema);
    return this.graph.write((tx, ns) => ops.certifyRelation(tx, ns, id, null, now(), contradiction, caps));
  }

  /**
   * Delete a relation, all its versions, and any decision trace that uses it as a step.
   *
   * @param id (string): the relation id.
   * @return (DeleteResult): counts of what was removed, and relations restored, with a certified_deleted warning for each certified relation removed.
   */
  async delete(id: string): Promise<DeleteResult> {
    ops.validateOwnId("relation", id);
    return this.graph.write((tx, ns) => ops.deleteRelation(tx, ns, id, this.graph.caps()));
  }

  /**
   * Delete many relations in one write, with what delete removes for each, reading and deleting in batches.
   *
   * Ids that are not stored are skipped, so the counts say what was removed. Endpoints are settled once after every
   * delete, so a relation that an earlier delete would restore and a later one deletes is not restored.
   *
   * @param ids (readonly string[]): the relation ids.
   * @return (DeleteResult): counts of what was removed, and relations restored, with a certified_deleted warning for each certified relation removed.
   */
  async deleteMany(ids: readonly string[]): Promise<DeleteResult> {
    requireList("ids", ids);
    for (const rid of ids) ops.validateOwnId("relation", rid);
    if (!ids.length) return { ...ops.NO_DELETES, warnings: [] };
    return this.graph.write((tx, ns) => ops.deleteRelations(tx, ns, ids, this.graph.caps()));
  }
}

/**
 * Convert relation update options to the change updateRelations writes.
 *
 * @param options (RelationUpdateOptions): properties to set and remove, a new valid time, and evidence records to add.
 * @param redact (Redactor | null): masks the evidence quotes, or null when redaction is off.
 * @return (ops.UpdateRelationArgs): the parsed change.
 */
function updateArgs(options: RelationUpdateOptions, redact: Redactor | null): ops.UpdateRelationArgs {
  requireList("clear", options.clear === undefined ? [] : options.clear);
  requireList("remove_properties", options.remove_properties === undefined ? [] : options.remove_properties);
  return {
    set_properties: options.set_properties ?? null,
    remove_properties: [...(options.remove_properties ?? []), ...(options.clear ?? [])],
    event_time: options.event_time ?? null,
    evidence: options.evidence == null ? null : maskedEvidence(parseEvidence(options.evidence), redact),
  };
}

/**
 * Mask the quotes of parsed evidence when the graph redacts.
 *
 * @param evidence (Evidence[]): the parsed evidence.
 * @param redact (Redactor | null): the redactor, or null when redaction is off.
 * @return (Evidence[]): the evidence to store.
 */
function maskedEvidence(evidence: Evidence[], redact: Redactor | null): Evidence[] {
  return redact === null ? evidence : redact.maskEvidence(evidence)[0];
}

traceMethods(Relations, "relations", ["create", "list", "update", "delete"]);
countMethods(Relations, "relations");
