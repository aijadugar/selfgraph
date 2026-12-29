import { ValidationError } from "../errors.js";
import { canonicalId } from "../ids.js";
import { countMethods } from "../internal/telemetry.js";
import { traceMethods } from "../internal/tracing.js";
import {
  type DateTimeInput,
  DEFAULT_STATUS,
  type DecisionTrace,
  type DeleteResult,
  type Page,
  type Status,
} from "../models.js";
import * as ops from "../ops.js";
import { decisionAt } from "../retrieval.js";
import { checkOptions, keysOf, parseTime } from "../validate.js";
import { GET_KEYS, type GetOptions, paginate, Resource } from "./common.js";

export interface DecisionCreateOptions {
  steps?: readonly string[] | undefined;
  id?: string | null | undefined;
  actor_entity?: string | null | undefined;
  summary?: string | null | undefined;
  rationale?: string | null | undefined;
  outcome_entity?: string | null | undefined;
  alternative_entities?: readonly string[] | undefined;
  status?: Status | undefined;
  event_time?: DateTimeInput | null | undefined;
}

export interface DecisionListOptions {
  actor_entity?: string | null | undefined;
  status?: Status | null | undefined;
  cursor?: string | null | undefined;
  limit?: number | undefined;
}

export interface DecisionUpdateFields {
  title?: string | undefined;
  steps?: readonly string[] | undefined;
  actor_entity?: string | null | undefined;
  summary?: string | null | undefined;
  rationale?: string | null | undefined;
  outcome_entity?: string | null | undefined;
  alternative_entities?: readonly string[] | undefined;
  status?: Status | undefined;
  event_time?: DateTimeInput | null | undefined;
  clear?: readonly string[] | undefined;
}

const CREATE_KEYS = keysOf<DecisionCreateOptions>({
  steps: true,
  id: true,
  actor_entity: true,
  summary: true,
  rationale: true,
  outcome_entity: true,
  alternative_entities: true,
  status: true,
  event_time: true,
});
const LIST_KEYS = keysOf<DecisionListOptions>({ actor_entity: true, status: true, cursor: true, limit: true });
const UPDATE_KEYS = keysOf<DecisionUpdateFields>({
  title: true,
  steps: true,
  actor_entity: true,
  summary: true,
  rationale: true,
  outcome_entity: true,
  alternative_entities: true,
  status: true,
  event_time: true,
  clear: true,
});

export class Decisions extends Resource {
  /**
   * Create a decision trace; fail if its id exists. Use insert.facts for idempotent upserts.
   *
   * @param title (string): the decision title.
   * @param options (DecisionCreateOptions): steps (ids of existing relations in order, default none), the id, actor, summary, rationale, outcome, alternatives, status, and valid time.
   * @return (DecisionTrace): the recorded trace.
   */
  async create(title: string, options: DecisionCreateOptions = {}): Promise<DecisionTrace> {
    checkOptions("decisions.create", options, CREATE_KEYS);
    const status = options.status ?? DEFAULT_STATUS;
    const eventTime = parseTime(options.event_time, "event_time");
    return this.graph.write((tx, ns) =>
      ops.createTrace(tx, ns, {
        title,
        steps: options.steps === undefined ? [] : options.steps,
        id: options.id,
        actor_entity: options.actor_entity,
        summary: options.summary,
        rationale: options.rationale,
        outcome_entity: options.outcome_entity,
        alternative_entities: options.alternative_entities === undefined ? [] : options.alternative_entities,
        status,
        event_time: eventTime,
      }),
    );
  }

  /**
   * Look up a decision trace by its id, now or as retrieve shows it at a point in time.
   *
   * @param id (string): the decision id.
   * @param options (GetOptions): as_of, keep the trace only when it took effect by then and every entity it names was visible then; known_at, read only what the graph held at that time (alone, it also sets as_of).
   * @return (DecisionTrace | null): the trace, or null when the id is unknown or it was not visible at as_of.
   */
  async get(id: string, options: GetOptions = {}): Promise<DecisionTrace | null> {
    checkOptions("decisions.get", options, GET_KEYS);
    ops.validateOwnId("decision", id);
    const at = ops.parseAsOf(options.as_of, options.known_at);
    return this.graph.read(async (store, ns) => {
      const trace = await ops.getTrace(store, ns, id);
      return trace === null || at === null ? trace : decisionAt(store, ns, trace, at);
    });
  }

  async list(options: DecisionListOptions = {}): Promise<Page<DecisionTrace>> {
    checkOptions("decisions.list", options, LIST_KEYS);
    return this.pageById(
      "decision",
      options,
      [canonicalId(options.actor_entity ?? null), options.status ?? null],
      (store, ns, window) =>
        ops.listTraces(store, ns, {
          actor_entity: options.actor_entity,
          status: options.status ?? null,
          ...window,
        }),
    );
  }

  /**
   * Yield every match across pages, following the list cursor.
   *
   * @param options (object): the list filters, and limit: the page size per fetch, not a cap; iteration yields every match.
   * @return (AsyncGenerator<DecisionTrace>): every matching decision trace.
   */
  iterate(options: Omit<DecisionListOptions, "cursor"> = {}): AsyncGenerator<DecisionTrace> {
    checkOptions(
      "decisions.iterate",
      options,
      LIST_KEYS.filter((k) => k !== "cursor"),
    );
    return paginate((cursor) => this.list({ ...options, cursor }));
  }

  /**
   * Update a decision trace, rewriting its structure; omitted fields and null keep their values.
   *
   * @param id (string): the trace id.
   * @param fields (DecisionUpdateFields): the fields to change, and clear: fields to clear (actor_entity, summary, rationale, outcome_entity, event_time to null; alternative_entities, steps to []).
   * @return (DecisionTrace): the updated trace.
   */
  async update(id: string, fields: DecisionUpdateFields): Promise<DecisionTrace> {
    checkOptions("decisions.update", fields, UPDATE_KEYS);
    ops.validateOwnId("decision", id);
    ops.requireNonNull(fields, null, ops.DECISION_CLEARABLE);
    const out: ops.UpdateTraceFields = {};
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined) continue;
      if (key === "event_time") out.event_time = parseTime(value, "event_time");
      else (out as Record<string, unknown>)[key] = value;
    }
    return this.graph.write((tx, ns) => ops.updateTrace(tx, ns, id, out));
  }

  /**
   * Correct when a decision took effect. A decision keeps no versions, so its event_time is set in place.
   *
   * @param id (string): the decision id.
   * @param options ({ event_time: DateTimeInput }): when the decision really took effect.
   * @return (DecisionTrace): the corrected trace.
   */
  async correct(id: string, options: { event_time: DateTimeInput }): Promise<DecisionTrace> {
    checkOptions("decisions.correct", options, ["event_time"]);
    ops.validateOwnId("decision", id);
    const eventTime = parseTime(options.event_time, "event_time");
    if (eventTime === null) {
      throw new ValidationError(`correcting decision ${id} needs event_time, the time it really took effect`, {
        field: "event_time",
      });
    }
    return this.graph.write((tx, ns) => ops.updateTrace(tx, ns, id, { event_time: eventTime }));
  }

  async delete(id: string): Promise<DeleteResult> {
    ops.validateOwnId("decision", id);
    return this.graph.write((tx, ns) => ops.deleteTrace(tx, ns, id));
  }
}

traceMethods(Decisions, "decisions", ["create", "list", "update", "delete"]);
countMethods(Decisions, "decisions");
