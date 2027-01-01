import { ValidationError } from "../errors.js";
import { canonicalEntityId, entityId } from "../ids.js";
import { pyRepr } from "../internal/py.js";
import { countMethods } from "../internal/telemetry.js";
import { upcoming } from "../internal/time.js";
import { traceMethods } from "../internal/tracing.js";
import { retypeEntity } from "../maintenance.js";
import type {
  DeleteResult,
  Entity,
  EntityMatch,
  EvidenceRecord,
  InsertResult,
  JsonObject,
  MergeRecord,
  Page,
  RetypeResult,
  UnmergeResult,
} from "../models.js";
import { insertWarning } from "../models.js";
import * as ops from "../ops.js";
import { findEntities, listMerges, type ManualMerge, mergeEntities, unmerge } from "../resolution.js";
import { entityAt } from "../retrieval.js";
import { aliasRefs, canonicalEntityRef, canonicalEntityType, entityTypeSpellings } from "../schema.js";
import {
  checkOptions,
  keysOf,
  requireBool,
  requireInt,
  requireList,
  requireOptionalText,
  requireStr,
  requireStrMapping,
} from "../validate.js";
import {
  countOf,
  GET_KEYS,
  type GetOptions,
  MAX_PAGE_LIMIT,
  PAGE_KEYS,
  type PageOptions,
  paginate,
  Resource,
} from "./common.js";

export interface EntityCreateOptions {
  id?: string | null | undefined;
  aliases?: readonly string[] | null | undefined;
  external_ids?: Record<string, string> | null | undefined;
  properties?: JsonObject | null | undefined;
}

export interface EntityListOptions {
  type?: string | null | undefined;
  name?: string | null | undefined;
  cursor?: string | null | undefined;
  limit?: number | undefined;
  placeholder?: boolean | null | undefined;
}

export interface EntityFindOptions {
  /** One external system and id pair. Use with a null name. */
  external_id?: Record<string, string> | null | undefined;
  /** Restrict matches to this type or schema alias. */
  type?: string | null | undefined;
  /** Include similar names as well as exact matches. */
  fuzzy?: boolean | undefined;
  /** Maximum number of matches, ranked by score. */
  limit?: number | undefined;
}

export type EntityUpdateFields = ops.UpdateEntityFields;

const CREATE_KEYS = keysOf<EntityCreateOptions>({ id: true, aliases: true, external_ids: true, properties: true });
const LIST_KEYS = keysOf<EntityListOptions>({ type: true, name: true, cursor: true, limit: true, placeholder: true });
const FIND_KEYS = keysOf<EntityFindOptions>({ external_id: true, type: true, fuzzy: true, limit: true });

export class Entities extends Resource {
  /**
   * Create one entity; fail if its id exists, except a placeholder is filled. Use insert.facts for idempotent upserts.
   *
   * A placeholder with the same id becomes this entity, keeping its relations.
   *
   * @param name (string): the entity name.
   * @param type (string): the entity type; a schema alias becomes the schema's type name before the id is derived.
   * @param options (EntityCreateOptions): an explicit id, whose prefix naming the type's schema alias becomes the schema type's id form; aliases, external ids, and properties.
   * @return (Entity): the created entity.
   */
  async create(name: string, type: string, options: EntityCreateOptions = {}): Promise<Entity> {
    checkOptions("entities.create", options, CREATE_KEYS);
    await this.graph.ensureReady();
    const schema = this.graph.schema;
    const cleaned = typeof type === "string" ? ops.cleanText(type) : type;
    const canonical = typeof cleaned === "string" ? canonicalEntityType(cleaned, schema) : cleaned;
    const id = typeof cleaned === "string" ? canonicalEntityRef(options.id, cleaned, schema) : options.id;
    return this.graph.write((tx, ns) =>
      ops.createEntity(tx, ns, { name, type: canonical, ...options, id }, this.graph.schemaCheck),
    );
  }

  /**
   * Look up an entity by its id or a schema type alias, now or as it stood at a point in time.
   *
   * @param id (string): the entity id.
   * @param options (GetOptions): as_of, read the entity as retrieve does at that valid time, with the properties stored then; known_at, read only what the graph held at that time (alone, it also sets as_of).
   * @return (Entity | null): the entity, or null when it is absent or was not visible at as_of.
   */
  async get(id: string, options: GetOptions = {}): Promise<Entity | null> {
    checkOptions("entities.get", options, GET_KEYS);
    const at = ops.parseAsOf(options.as_of, options.known_at);
    return this.graph.read(async (store, ns) => {
      const entity = await ops.getEntity(store, ns, (await aliasRefs(store, ns, [id], this.graph.schema))[0]!);
      return entity === null || at === null ? entity : entityAt(store, ns, entity, at);
    });
  }

  /**
   * Look up many entities by id or schema type alias in one read, as get does for one.
   *
   * @param ids (readonly string[]): the entity ids.
   * @return (Array<Entity | null>): each entity in the order given, or null where it is absent.
   */
  async getMany(ids: readonly string[]): Promise<Array<Entity | null>> {
    requireList("ids", ids);
    return this.graph.read(async (store, ns) =>
      ops.getEntities(store, ns, await aliasRefs(store, ns, ids, this.graph.schema)),
    );
  }

  /**
   * Count the entities list would return, optionally of one type, with one query where the store groups counts.
   *
   * @param options ({ type?: string | null }): the type filter as list takes it: ignoring letter case, with a schema an alias matches its type, and a type its subtypes.
   * @return (number): how many entities match.
   */
  async count(options: { type?: string | null } = {}): Promise<number> {
    checkOptions("entities.count", options, ["type"]);
    const type = options.type ?? null;
    requireOptionalText("type filter", type);
    return this.graph.tracked(async () => {
      const catalog = await this.catalog();
      if (catalog === null) return countOf(this.iterate({ type, limit: MAX_PAGE_LIMIT }));
      const [counts] = catalog;
      const schema = this.graph.schema;
      const key = (t: string): string => ops.entityTypeKey(t, (c) => canonicalEntityType(c, schema));
      const wanted = type === null ? null : new Set(entityTypeSpellings(ops.cleanText(type), schema).map(key));
      let n = 0;
      for (const [t, c] of counts) if (wanted === null || wanted.has(key(t))) n += c;
      return n;
    }, true);
  }

  /**
   * List entities, optionally filtered by type, exact name, and placeholder mark.
   *
   * @param options (EntityListOptions): the type filter, which ignores letter case and, with a schema, matches an alias's type and a type's subtypes; the exact name filter; placeholder, true for placeholders still waiting for their entity and false for the rest; the cursor and page size.
   * @return (Page<Entity>): entities ordered by id.
   */
  async list(options: EntityListOptions = {}): Promise<Page<Entity>> {
    return this.graph.tracked(() => this.readList(options), true);
  }

  /**
   * The body of list, which close waits for as a whole.
   *
   * @param options (EntityListOptions): as for list.
   * @return (Page<Entity>): as for list.
   */
  private async readList(options: EntityListOptions): Promise<Page<Entity>> {
    checkOptions("entities.list", options, LIST_KEYS);
    await this.graph.ensureReady();
    const schema = this.graph.schema;
    const canonical = (type: string): string => canonicalEntityType(type, schema);
    const type = typeof options.type === "string" ? ops.entityTypeKey(options.type, canonical) : options.type;
    return this.pageById(
      "entity",
      options,
      [
        type ?? null,
        typeof options.name === "string" ? ops.cleanText(options.name) : (options.name ?? null),
        options.placeholder ?? null,
      ],
      (store, ns, window) =>
        ops.listEntities(store, ns, {
          type: options.type,
          name: options.name,
          ...window,
          canonical,
          spellings: (type: string): string[] => entityTypeSpellings(type, schema),
          placeholder: options.placeholder,
        }),
    );
  }

  /**
   * Look up the entities a name or an external id could mean, by the rules entity resolution merges with.
   * See also graph.search for ranked relevance across entities and passages; this resolves identity by name, alias, or external id.
   *
   * @param name (string | null): the name or alias, matched ignoring letter case, then accents, or by the id it derives; null to look up options.external_id.
   * @param options (EntityFindOptions): external_id, one {system: id} pair matched exactly in place of a name; the type to keep, which ignores letter case and, with a schema, matches an alias's type and a type's subtypes; fuzzy, to also return names whose similarity reaches the default resolver threshold; the most matches to return, default 10.
   * @return (EntityMatch[]): each entity with its score and whether its name, an alias, a similar name, or the external id matched; highest score first, then declarations before call sites, then by id. An entity only removed or replaced sources state, with no current relation, is left out.
   */
  async find(name: string | null = null, options: EntityFindOptions = {}): Promise<EntityMatch[]> {
    return this.graph.tracked(() => this.readFind(name, options), true);
  }

  /**
   * The body of find, which close waits for as a whole.
   *
   * @param name (string | null): as for find.
   * @param options (EntityFindOptions): as for find.
   * @return (EntityMatch[]): as for find.
   */
  private async readFind(name: string | null, options: EntityFindOptions): Promise<EntityMatch[]> {
    checkOptions("entities.find", options, FIND_KEYS);
    const externalId = options.external_id ?? null;
    if (name === null && externalId === null)
      throw new ValidationError("pass a name or external_id", { field: "name" });
    if (name !== null && externalId !== null) {
      throw new ValidationError("pass a name or external_id, not both", { field: "external_id" });
    }
    const fuzzy = options.fuzzy ?? false;
    let pair: [string, string] | null = null;
    if (externalId === null) {
      requireStr("name", name);
    } else {
      requireStrMapping("external_id", externalId);
      const pairs = Object.entries(externalId);
      if (pairs.length !== 1) {
        throw new ValidationError(`external_id must hold one {system: id} pair, got ${pairs.length}`, {
          field: "external_id",
        });
      }
      if (fuzzy) throw new ValidationError("fuzzy works only with a name", { field: "fuzzy" });
      pair = pairs[0]!;
    }
    requireOptionalText("type filter", options.type);
    requireBool("fuzzy", fuzzy);
    const limit: unknown = options.limit ?? 10;
    requireInt("limit", limit);
    if (limit < 1) throw new ValidationError(`limit must be >= 1, got ${limit}`, { field: "limit" });
    await this.graph.ensureReady();
    const schema = this.graph.schema;
    return this.graph.read((store, ns) =>
      findEntities(store, ns, name === null ? null : ops.cleanText(name), {
        type: options.type ?? null,
        fuzzy,
        limit,
        canonical: (type) => canonicalEntityType(type, schema),
        spellings: (type) => entityTypeSpellings(type, schema),
        external_id: pair,
      }),
    );
  }

  /**
   * List the evidence records supporting an entity, one per source, version, chunk, and quote.
   *
   * @param id (string): the entity id.
   * @param options (PageOptions): the cursor and page size.
   * @return (Page<EvidenceRecord>): evidence ordered by evidence id; throws NotFoundError for an unknown entity.
   */
  async evidence(id: string, options: PageOptions = {}): Promise<Page<EvidenceRecord>> {
    checkOptions("entities.evidence", options, PAGE_KEYS);
    return this.page(options, (store, ns, window) =>
      ops.listEvidence(store, ns, id, "entity", window.skip, window.limit),
    );
  }

  /**
   * List the merge records of entities folded into this one, or of the merges that absorbed it when it is gone.
   *
   * @param id (string): the surviving entity id, or the id of an absorbed entity.
   * @param options (PageOptions): the cursor and page size.
   * @return (Page<MergeRecord>): records ordered by merge id; throws NotFoundError for an unknown entity.
   */
  async merges(id: string, options: PageOptions = {}): Promise<Page<MergeRecord>> {
    checkOptions("entities.merges", options, PAGE_KEYS);
    return this.page(options, (store, ns, window) => listMerges(store, ns, id, window.skip, window.limit));
  }

  /**
   * Merge a stored entity into another as entity resolution would, with reason manual, so unmerge reverses it.
   *
   * @param survivorId (string): the entity that keeps its id, name, type, and values.
   * @param absorbedId (string): the entity whose names, references, and evidence move to the survivor.
   * @param options (ManualMerge): dry_run writes nothing and returns the survivor as it would be and the unstored merge record, whose rewrites list every relation, preference, and decision that would move; note and actor say why and by whom, kept on the merge record.
   * @return (InsertResult): the survivor, the moved relations, preferences, and decisions, the merge record, and the entity_merged, merge_self_loop, and contradiction warnings.
   */
  async merge(survivorId: string, absorbedId: string, options: ManualMerge = {}): Promise<InsertResult> {
    checkOptions("entities.merge", options, ["dry_run", "note", "actor"]);
    requireBool("dry_run", options.dry_run ?? false);
    requireOptionalText("note", options.note, true);
    requireOptionalText("actor", options.actor);
    const mode = this.graph.contradiction === "llm" ? "warn" : this.graph.contradiction;
    const merge = async (runner: Parameters<typeof mergeEntities>[0], ns: string): Promise<InsertResult> => {
      const since = upcoming();
      return ops.insertOutcomes(
        await mergeEntities(
          runner,
          ns,
          survivorId,
          absorbedId,
          this.graph.schema,
          undefined,
          null,
          mode,
          this.graph.caps(),
          options,
        ),
        [],
        since,
      );
    };
    if (!options.dry_run) return this.graph.write(merge);
    return this.graph.read((store) => ops.withClaims(() => this.graph.noted(store, merge)));
  }

  /**
   * Reverse one merge: recreate the absorbed entity, drop the aliases it added, and move its references back.
   *
   * @param mergeId (string): the merge record id, from entities.merges or InsertResult.merges.
   * @return (UnmergeResult): the reverted record, the recreated entity, the survivor, and what moved back.
   */
  async unmerge(mergeId: string): Promise<UnmergeResult> {
    return this.graph.write((tx, ns) => {
      const { contradiction, caps } = this.graph.contradictionFor(null, this.graph.schema);
      return unmerge(tx, ns, mergeId, caps, contradiction);
    });
  }

  /**
   * Give one entity a new type and the id type:<name part>, keeping its relations and their history.
   *
   * Its relations move with every version; relation, preference, and decision ids derived from it are derived again; its evidence, profile, decision links, and the merge records it survived follow, as maintenance.renameType moves a whole type. A new id that is already stored throws ConflictError before writing. Retyping the new id back to old_type undoes it. With a schema, an alias becomes its type name, and a type the schema does not declare gives an unknown_entity_type warning, or fails in strict mode; the entity is checked against its new type's properties as entities.create checks it.
   *
   * @param id (string): the entity id.
   * @param type (string): the new type.
   * @param options (object): dry_run writes nothing and returns the entity as it would be and what would move, or throws the same error.
   * @return (RetypeResult): the entity under its new id, its old id and type, the relations, preferences, and decisions that moved, each of their ids mapped to its new id, and schema warnings.
   */
  async retype(id: string, type: string, options: { dry_run?: boolean | undefined } = {}): Promise<RetypeResult> {
    checkOptions("entities.retype", options, ["dry_run"]);
    requireStr("type", type);
    const dryRun = options.dry_run ?? false;
    requireBool("dry_run", dryRun);
    await this.graph.ensureReady();
    const { schema } = this.graph;
    const renamed = canonicalEntityType(ops.cleanText(type), schema);
    ops.validateEntityIdentity(entityId(renamed, renamed), renamed, renamed);
    const declared = schema === null || schema.entities.some((t) => t.name === renamed);
    const warnings = this.typeWarnings("entity", renamed, declared, "type", id);
    const check = schema !== null && declared ? this.graph.schemaCheck : undefined;
    const result = dryRun
      ? await this.graph.read((store) =>
          this.graph.noted(store, (runner, ns) => retypeEntity(runner, ns, id, renamed, check, false)),
        )
      : await this.graph.write((tx, ns) => retypeEntity(tx, ns, id, renamed, check));
    return { ...result, warnings: [...warnings, ...result.warnings] };
  }

  /**
   * Yield every match across pages, following the list cursor.
   *
   * @param options (object): the list filters, and limit: the page size per fetch, not a cap; iteration yields every match.
   * @return (AsyncGenerator<Entity>): every matching entity.
   */
  iterate(options: Omit<EntityListOptions, "cursor"> = {}): AsyncGenerator<Entity> {
    checkOptions(
      "entities.iterate",
      options,
      LIST_KEYS.filter((k) => k !== "cursor"),
    );
    return paginate((cursor) => this.list({ ...options, cursor }));
  }

  /**
   * Update an entity: name and type replace, aliases/external_ids/properties merge, and remove_aliases / remove_properties drop entries.
   *
   * A type that differs only in case or spacing keeps the stored type; with a schema, a type naming a schema type or
   * alias stores the schema's type name.
   *
   * @param id (string): the entity id.
   * @param fields (EntityUpdateFields): name, type, aliases, external_ids, properties, remove_aliases, remove_properties.
   * @return (Entity): the updated entity.
   */
  async update(id: string, fields: EntityUpdateFields): Promise<Entity> {
    await this.graph.ensureReady();
    const given = this.canonicalType(fields);
    const types = this.schemaTypes();
    const renamed = new Map<string, string>();
    const entity = await this.graph.write((tx, ns) =>
      ops.updateEntity(tx, ns, id, given, this.graph.schemaCheck, [], types, renamed),
    );
    await this.warnDuplicateNames([entity], renamed);
    return entity;
  }

  /**
   * Update many entities in one write, reading and writing them in batches, as update does for one.
   *
   * Every id is read and every field checked before anything is written, so a missing entity or an invalid field
   * leaves the batch unwritten. Each id may appear once. On the auto-commit backends (HydraDB, Kuzu, LadybugDB,
   * FalkorDB) a store failure partway through the writes can leave earlier batches written.
   *
   * @param updates (ReadonlyArray<EntityUpdateFields & { id: string }>): each entity's id with the fields update takes.
   * @return (Entity[]): the updated entities, in the order given.
   */
  async updateMany(updates: ReadonlyArray<EntityUpdateFields & { id: string }>): Promise<Entity[]> {
    await this.graph.ensureReady();
    const pairs = ops.splitUpdates(updates).map(([id, fields]) => {
      checkOptions("entities.updateMany", fields, ops.ENTITY_UPDATE_FIELDS);
      return [id as string, this.canonicalType(fields as EntityUpdateFields)] as const;
    });
    if (!pairs.length) return [];
    const types = this.schemaTypes();
    const renamed = new Map<string, string>();
    const entities = await this.graph.write((tx, ns) =>
      ops.updateEntities(tx, ns, pairs, this.graph.schemaCheck, [], types, renamed),
    );
    await this.warnDuplicateNames(entities, renamed);
    return entities;
  }

  /**
   * Add a duplicate_name warning to each renamed entity whose new name another entity of its type has.
   *
   * @param entities (Entity[]): the updated entities, given warnings in place.
   * @param renamed (ReadonlyMap<string, string>): the new name of each renamed entity, by id.
   * @return (void): nothing.
   */
  private async warnDuplicateNames(entities: Entity[], renamed: ReadonlyMap<string, string>): Promise<void> {
    if (!renamed.size) return;
    const schema = this.graph.schema;
    for (const entity of entities) {
      if (!renamed.has(entity.id)) continue;
      const matches = await this.graph.read((store, ns) =>
        findEntities(store, ns, entity.name, {
          type: entity.type,
          fuzzy: false,
          limit: Number.POSITIVE_INFINITY,
          canonical: (type) => canonicalEntityType(type, schema),
        }),
      );
      const own = entityId(entity.type, entity.name);
      const others = matches
        .filter((m) => m.entity.id !== entity.id && entityId(m.entity.type, m.entity.name) === own)
        .map((m) => m.entity.id);
      if (others.length) {
        entity.warnings.push(
          insertWarning(
            "duplicate_name",
            `entity ${pyRepr(entity.id)} was renamed to ${pyRepr(entity.name)}, the name of ${pyRepr(others[0]!)} of the same type; a lookup by that name finds both`,
          ),
        );
      }
    }
  }

  /**
   * Rewrite a type naming a schema type or alias in update fields to the schema's type name.
   *
   * @param fields (EntityUpdateFields): the update fields.
   * @return (EntityUpdateFields): the fields, with the schema's type name when they name one.
   */
  private canonicalType(fields: EntityUpdateFields): EntityUpdateFields {
    const schema = this.graph.schema;
    return schema !== null && typeof fields?.type === "string"
      ? { ...fields, type: canonicalEntityType(ops.cleanText(fields.type), schema) }
      : fields;
  }

  /**
   * The schema's entity type names, which a case-only type change may adopt.
   *
   * @return (Set<string>): the names, empty without a schema.
   */
  private schemaTypes(): Set<string> {
    return new Set(this.graph.schema?.entities.map((t) => t.name) ?? []);
  }

  /**
   * Delete an entity, its relations and preferences, and any decision trace that references it.
   *
   * @param id (string): the entity id.
   * @return (DeleteResult): counts of what was removed, with a certified_deleted warning for each certified relation removed.
   */
  async delete(id: string): Promise<DeleteResult> {
    return this.graph.write((tx, ns) => ops.deleteEntity(tx, ns, id, this.graph.caps()));
  }

  /**
   * Delete many entities in one write, with what delete removes for each, reading and deleting in batches.
   *
   * Ids that are not stored are skipped, so the counts say what was removed.
   *
   * @param ids (readonly string[]): the entity ids.
   * @return (DeleteResult): counts of what was removed, summed over the batch, with a certified_deleted warning for each certified relation removed.
   */
  async deleteMany(ids: readonly string[]): Promise<DeleteResult> {
    requireList("ids", ids);
    const eids = ids.map((eid) => canonicalEntityId(eid));
    if (!eids.length) return { ...ops.NO_DELETES, warnings: [] };
    return this.graph.write((tx, ns) => ops.deleteEntities(tx, ns, eids, this.graph.caps()));
  }
}

traceMethods(Entities, "entities", ["create", "list", "update", "delete"]);
countMethods(Entities, "entities");
