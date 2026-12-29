import { NotFoundError } from "../errors.js";
import { canonicalId, preferenceKey } from "../ids.js";
import { warnSchema } from "../internal/execution.js";
import { countMethods } from "../internal/telemetry.js";
import { traceMethods } from "../internal/tracing.js";
import {
  type CorrectedPreference,
  type DateTimeInput,
  DEFAULT_STANCE,
  type DeleteResult,
  type InsertWarning,
  type JsonObject,
  type Page,
  type Preference,
  type Stance,
} from "../models.js";
import * as ops from "../ops.js";
import { checkOptions, keysOf, parseTime, requireBool } from "../validate.js";
import {
  CORRECT_KEYS,
  type CorrectOptions,
  GET_KEYS,
  type GetOptions,
  paginate,
  Resource,
  VERSIONS_KEYS,
} from "./common.js";

export interface PreferenceCreateOptions {
  id?: string | null | undefined;
  stance?: Stance | undefined;
  about_entity?: string | null | undefined;
  strength?: number | null | undefined;
  properties?: JsonObject | null | undefined;
  event_time?: DateTimeInput | null | undefined;
}

export interface PreferenceListOptions {
  key?: string | null | undefined;
  stance?: Stance | null | undefined;
  cursor?: string | null | undefined;
  limit?: number | undefined;
}

export interface PreferenceUpdateOptions {
  strength?: number | null | undefined;
  properties?: JsonObject | null | undefined;
  remove_properties?: readonly string[] | undefined;
  event_time?: DateTimeInput | null | undefined;
  clear?: readonly string[] | undefined;
}

const CREATE_KEYS = keysOf<PreferenceCreateOptions>({
  id: true,
  stance: true,
  about_entity: true,
  strength: true,
  properties: true,
  event_time: true,
});
const LIST_KEYS = keysOf<PreferenceListOptions>({ key: true, stance: true, cursor: true, limit: true });
const UPDATE_KEYS = keysOf<PreferenceUpdateOptions>({
  strength: true,
  properties: true,
  remove_properties: true,
  event_time: true,
  clear: true,
});

function splitArgs<O extends object>(
  subjectOrOptions: string | null | undefined | O,
  options: O | undefined,
): [string | null, O] {
  if (subjectOrOptions !== null && typeof subjectOrOptions === "object") return [null, subjectOrOptions];
  return [subjectOrOptions ?? null, options ?? ({} as O)];
}

export class Preferences extends Resource {
  /**
   * Create a preference; fail if its id exists, except one its opposite stance retired is reasserted.
   *
   * The preference retires its current opposite stance on the same subject, key, and value with a "preference_superseded" warning, and gets a "preference_value_changed" warning when the subject's key holds other values with the same stance. Use insert.facts for idempotent upserts.
   *
   * @param subjectEntity (string): the subject entity id.
   * @param key (string): the preference dimension, e.g. "database".
   * @param valueEntity (string): the value entity id.
   * @param options (PreferenceCreateOptions): the id, stance, about entity, strength, properties, and valid time.
   * @return (Preference): the created preference.
   */
  async create(
    subjectEntity: string,
    key: string,
    valueEntity: string,
    options: PreferenceCreateOptions = {},
  ): Promise<Preference> {
    checkOptions("preferences.create", options, CREATE_KEYS);
    const stance = options.stance ?? DEFAULT_STANCE;
    const eventTime = parseTime(options.event_time, "event_time");
    const warnings: InsertWarning[] = [];
    const pref = await this.graph.write((tx, ns) => {
      warnings.length = 0;
      const fields = {
        subject_entity: subjectEntity,
        key,
        value_entity: valueEntity,
        id: options.id,
        stance,
        about_entity: options.about_entity,
        strength: options.strength,
        properties: options.properties ?? null,
        event_time: eventTime,
      };
      return ops.createPreference(tx, ns, fields, warnings);
    });
    pref.warnings.push(...warnings);
    warnSchema(warnings);
    return pref;
  }

  /**
   * Look up the current version of a preference by its id, or the version valid at a point in time.
   *
   * @param id (string): the preference id.
   * @param options (GetOptions): as_of, fetch the version valid then, as retrieve reads it; known_at, read only what the graph held at that time (alone, it also sets as_of).
   * @return (Preference | null): the version, or null when there is none.
   */
  async get(id: string, options: GetOptions = {}): Promise<Preference | null> {
    checkOptions("preferences.get", options, GET_KEYS);
    ops.validateOwnId("preference", id);
    const asOf = ops.parseAsOf(options.as_of, options.known_at);
    return this.graph.read(async (store, ns) =>
      ops.getPreference(store, ns, id, await ops.readAtHeld(store, ns, asOf, this.graph.heldSchedule())),
    );
  }

  /**
   * List current preferences, for one subject or, without one, for every subject.
   *
   * @param subjectOrOptions (string | null | PreferenceListOptions): the subject entity id, or the options to list every subject.
   * @param options (PreferenceListOptions): filters by key and stance, a cursor, and the page size.
   * @return (Page<Preference>): a page of preferences.
   */
  async list(
    subjectOrOptions?: string | null | PreferenceListOptions,
    options?: PreferenceListOptions,
  ): Promise<Page<Preference>> {
    const [subject, opts] = splitArgs(subjectOrOptions, options);
    checkOptions("preferences.list", opts, LIST_KEYS);
    return this.pageById(
      "preference",
      opts,
      [
        canonicalId(subject ?? null),
        typeof opts.key === "string" ? preferenceKey(opts.key) : (opts.key ?? null),
        opts.stance ?? null,
      ],
      async (store, ns, window) =>
        ops.listPreferences(store, ns, {
          subject_entity: subject,
          key: opts.key,
          stance: opts.stance ?? null,
          at: await ops.readAtHeld(store, ns, null, this.graph.heldSchedule()),
          ...window,
        }),
    );
  }

  /**
   * Yield every match across pages, following the list cursor.
   *
   * @param subjectOrOptions (string | null | object): the subject entity id, or the options.
   * @param options (object): the list filters, and limit: the page size per fetch, not a cap; iteration yields every match.
   * @return (AsyncGenerator<Preference>): every matching preference.
   */
  iterate(
    subjectOrOptions?: string | null | Omit<PreferenceListOptions, "cursor">,
    options?: Omit<PreferenceListOptions, "cursor">,
  ): AsyncGenerator<Preference> {
    const [subject, opts] = splitArgs(subjectOrOptions, options);
    checkOptions(
      "preferences.iterate",
      opts,
      LIST_KEYS.filter((k) => k !== "cursor"),
    );
    return paginate((cursor) => this.list(subject, { ...opts, cursor }));
  }

  /**
   * Every version of a preference.
   *
   * @param id (string): the preference id.
   * @param options ({ newest_first?: boolean }): newest_first (default true).
   * @return (Preference[]): the versions; throws NotFoundError when the id has none.
   */
  async versions(id: string, options: { newest_first?: boolean | undefined } = {}): Promise<Preference[]> {
    checkOptions("preferences.versions", options, VERSIONS_KEYS);
    requireBool("newest_first", options.newest_first ?? true);
    ops.validateOwnId("preference", id);
    const versions = await this.graph.read((store, ns) =>
      ops.listPreferenceVersions(store, ns, id, options.newest_first ?? true),
    );
    if (!versions.length) throw new NotFoundError("Preference", id, undefined, { namespace: this.graph.namespace });
    return versions;
  }

  /**
   * Create a new version of a preference with changed strength or merged properties; an unchanged update is a no-op. Null keeps a field; name it in clear to remove its value instead.
   *
   * @param id (string): the preference id.
   * @param options (PreferenceUpdateOptions): the new strength, properties to merge and remove, valid time, and the fields to clear (strength, about_entity, event_time).
   * @return (Preference): the current version.
   */
  async update(id: string, options: PreferenceUpdateOptions = {}): Promise<Preference> {
    checkOptions("preferences.update", options, UPDATE_KEYS);
    ops.validateOwnId("preference", id);
    ops.requireNonNull(options, ["strength", "properties", "event_time"], ops.PREFERENCE_CLEARABLE);
    const eventTime = parseTime(options.event_time, "event_time");
    return this.graph.write((tx, ns) =>
      ops.updatePreference(tx, ns, id, {
        strength: options.strength,
        properties: options.properties ?? null,
        remove_properties: options.remove_properties === undefined ? [] : options.remove_properties,
        event_time: eventTime,
        clear: options.clear ?? [],
      }),
    );
  }

  /**
   * Correct when a revision of a preference took effect, in place, instead of adding a later version.
   *
   * Moving the current revision also moves the retirement of the opposite stance it retired, or brings that one back as current when it now took effect later. A read with known_at before the correction still sees the old time. See relations.correct.
   *
   * @param id (string): the preference id.
   * @param options (CorrectOptions): event_time, when the revision really took effect, and revision, the one to correct (default the current one).
   * @return (CorrectedPreference): the corrected revision, and the ids of the preferences whose validity changed; throws ValidationError for a retired preference or an unknown revision.
   */
  async correct(id: string, options: CorrectOptions): Promise<CorrectedPreference> {
    checkOptions("preferences.correct", options, CORRECT_KEYS);
    ops.validateOwnId("preference", id);
    return this.graph.write((tx, ns) =>
      ops.correctPreference(tx, ns, id, options.event_time, options.revision ?? null),
    );
  }

  /**
   * Delete a preference and every version of it.
   *
   * The opposite stance it retired is current again when a current source or a hand write still states it.
   *
   * @param id (string): the preference id.
   * @return (DeleteResult): the count of preference versions removed; throws NotFoundError when the id is unknown.
   */
  async delete(id: string): Promise<DeleteResult> {
    ops.validateOwnId("preference", id);
    return this.graph.write((tx, ns) => ops.deletePreference(tx, ns, id));
  }
}

traceMethods(Preferences, "preferences", ["create", "list", "update", "delete"]);
countMethods(Preferences, "preferences");
