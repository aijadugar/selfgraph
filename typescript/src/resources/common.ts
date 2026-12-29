import type { GraphAccess } from "../access.js";
import { ValidationError } from "../errors.js";
import { isPlainObject, pyRepr, pyStrip } from "../internal/py.js";
import { lower } from "../internal/unicode.js";
import {
  type DateTimeInput,
  type Evidence,
  EvidenceInput,
  type InsertWarning,
  insertWarning,
  type Page,
  parseOrThrow,
} from "../models.js";
import { evidenceFromInputs } from "../ops.js";
import type { GraphPrimitives } from "../protocols.js";
import { unknownTypeHint } from "../schema.js";
import { hasControl, keysOf, requireInt, typeName } from "../validate.js";

const MAX_OFFSET = 2 ** 31;
export const MAX_PAGE_LIMIT = 1000;
export const DEFAULT_PAGE_LIMIT = 50;

/**
 * Encode an offset, or the last id a keyset page returned, as an opaque cursor (URL-safe base64 with padding).
 *
 * @param position (number | string): the next offset or the last id seen.
 * @return (string): the cursor.
 */
export function encodeCursor(position: number | string): string {
  return Buffer.from(String(position), "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
}

/**
 * Decode a cursor's text, requiring the exact encoding encodeCursor writes and a position valid accepts.
 *
 * @param cursor (unknown): the cursor from a previous page, or null to start.
 * @param valid ((text: string) => boolean): whether the decoded text is a position this list pages by.
 * @return (string | null): the encoded position, or null to start.
 */
export function cursorText(cursor: unknown, valid: (text: string) => boolean): string | null {
  if (cursor === null || cursor === undefined) return null;
  if (typeof cursor !== "string") throw new ValidationError(`cursor must be a string, got ${typeName(cursor)}`);
  const invalid = new ValidationError(`invalid cursor ${pyRepr(cursor)}`, { code: "invalid_cursor", field: "cursor" });
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(cursor, "base64url"));
  } catch {
    throw invalid;
  }
  if (!text || encodeCursor(text) !== cursor || !valid(text)) throw invalid;
  return text;
}

/**
 * Decode an opaque cursor into its next offset, rejecting anything that is not a cursor this SDK wrote.
 *
 * @param cursor (unknown): the cursor from a previous page, or null to start.
 * @return (number): the offset to resume from.
 */
export function decodeCursor(cursor: unknown): number {
  const text = cursorText(
    cursor,
    (t) => /^\d+$/.test(t) && String(Number.parseInt(t, 10)) === t && Number.parseInt(t, 10) < MAX_OFFSET,
  );
  return text === null ? 0 : Number.parseInt(text, 10);
}

/**
 * Decode an opaque keyset cursor into the last id the previous page returned, requiring the same filters.
 *
 * @param cursor (unknown): the cursor from a previous page, or null to start.
 * @param kind (string): the id kind the list pages by; entity accepts any 'type:name' id, others need their own prefix.
 * @param scope (unknown[]): the listing's filters, which the cursor must carry unchanged.
 * @return (string | null): the id to resume after, or null to start.
 */
export function decodeKeyCursor(cursor: unknown, kind: string, scope: unknown[]): string | null {
  const text = cursorText(cursor, (t) => {
    let value: unknown;
    try {
      value = JSON.parse(t);
    } catch {
      return false;
    }
    if (!Array.isArray(value) || value.length !== scope.length + 1 || JSON.stringify(value) !== t) return false;
    const last: unknown = value.at(-1);
    if (typeof last !== "string") return false;
    const colon = last.indexOf(":");
    const prefix = last.slice(0, colon);
    return (
      colon >= 0 &&
      !!pyStrip(prefix) &&
      !!pyStrip(last.slice(colon + 1)) &&
      !hasControl(last) &&
      (kind === "entity" || lower(prefix) === kind)
    );
  });
  if (text === null) return null;
  const value = JSON.parse(text) as unknown[];
  if (JSON.stringify(value.slice(0, -1)) !== JSON.stringify(scope)) {
    throw new ValidationError(
      `invalid cursor ${pyRepr(cursor)} was returned for other filters; pass the filters of the listing that returned it`,
      { code: "invalid_cursor", field: "cursor" },
    );
  }
  return value.at(-1) as string;
}

/**
 * Make a page that iterates over its items and has their length, keeping only items and next_cursor as its own keys.
 *
 * @param items (T[]): the records on the page.
 * @param next_cursor (string | null): the cursor of the next page, or null on the last page.
 * @return (Page<T>): the page.
 */
export function pageOf<T>(items: T[], next_cursor: string | null): Page<T> {
  return Object.defineProperties({ items, next_cursor } as Page<T>, {
    length: {
      get(this: Page<T>) {
        return this.items.length;
      },
    },
    [Symbol.iterator]: {
      value(this: Page<T>) {
        return this.items[Symbol.iterator]();
      },
    },
  });
}

/**
 * Count the items an iteration yields.
 *
 * @param items (AsyncIterable<unknown>): the items.
 * @return (Promise<number>): how many there are.
 */
export async function countOf(items: AsyncIterable<unknown>): Promise<number> {
  let n = 0;
  for await (const _ of items) n++;
  return n;
}

/**
 * Yield every item across pages by following the list cursor.
 *
 * @param list ((cursor: string | null) => Promise<Page<T>>): a list function taking a cursor.
 * @return (AsyncGenerator<T>): every item across all pages.
 */
export async function* paginate<T>(list: (cursor: string | null) => Promise<Page<T>>): AsyncGenerator<T> {
  let cursor: string | null = null;
  for (;;) {
    const page = await list(cursor);
    yield* page.items;
    if (page.next_cursor === null) return;
    cursor = page.next_cursor;
  }
}

/**
 * Parse caller evidence into records, rejecting a non-list or a non-object item with the Python SDK's text.
 *
 * @param inputs (readonly EvidenceInput[]): the evidence records.
 * @return (Evidence[]): the evidence.
 */
export function parseEvidence(inputs: readonly EvidenceInput[]): Evidence[] {
  if (!Array.isArray(inputs)) {
    throw new ValidationError(`evidence must be a list of Evidence objects, got ${typeName(inputs)}`);
  }
  return evidenceFromInputs(
    inputs.map((ev: unknown) => {
      if (!isPlainObject(ev)) {
        throw new ValidationError(
          `evidence must be EvidenceInput objects (selfgraph.EvidenceInput(...)), got a ${typeName(ev)}`,
        );
      }
      return parseOrThrow(EvidenceInput, ev, "evidence");
    }),
  );
}

export interface PageOptions {
  cursor?: string | null | undefined;
  limit?: number | undefined;
}

export const PAGE_KEYS = keysOf<PageOptions>({ cursor: true, limit: true });
export const VERSIONS_KEYS = ["newest_first"];

export interface GetOptions {
  as_of?: DateTimeInput | null | undefined;
  known_at?: DateTimeInput | null | undefined;
}

export const GET_KEYS = keysOf<GetOptions>({ as_of: true, known_at: true });

export interface CorrectOptions {
  event_time: DateTimeInput;
  revision?: number | null | undefined;
}

export const CORRECT_KEYS = keysOf<CorrectOptions>({ event_time: true, revision: true });

/**
 * Validate a page size: an integer from 1 to 1000, default 50.
 *
 * @param options (PageOptions): the page options.
 * @return (number): the page size.
 */
export function pageLimit(options: PageOptions): number {
  const limit: unknown = options.limit ?? DEFAULT_PAGE_LIMIT;
  requireInt("limit", limit);
  if (limit < 1) throw new ValidationError(`limit must be >= 1, got ${limit}`, { field: "limit" });
  if (limit > MAX_PAGE_LIMIT)
    throw new ValidationError(`limit must be <= ${MAX_PAGE_LIMIT}, got ${limit}`, { field: "limit" });
  return limit;
}

export abstract class Resource {
  constructor(protected readonly graph: GraphAccess) {}

  /**
   * Read the store's count of each entity type and current relation type, when the store has a catalog read.
   *
   * @return ([Map<string, number>, Map<string, number>] | null): the two counts by type, or null without a catalog read.
   */
  protected catalog(): Promise<[Map<string, number>, Map<string, number>] | null> {
    return this.graph.read((store, ns) => {
      const { catalog } = store as { catalog?: (ns: string) => Promise<[Map<string, number>, Map<string, number>]> };
      return catalog ? catalog.call(store, ns) : Promise.resolve(null);
    });
  }

  /**
   * Check a new type against the schema: warn when it is not declared, or fail in strict mode.
   *
   * @param kind (string): "entity" or "relation".
   * @param type (string): the new type.
   * @param declared (boolean): whether the schema declares it.
   * @param field (string): the argument at fault in strict mode.
   * @param item (string): the entity id or the type that would change.
   * @return (InsertWarning[]): an unknown_entity_type or unknown_relation_type warning, or none.
   */
  protected typeWarnings(kind: string, type: string, declared: boolean, field: string, item: string): InsertWarning[] {
    if (declared || this.graph.schemaMode === "off") return [];
    const message = `${kind} type ${pyRepr(type)} is not in the schema${unknownTypeHint(kind, type, this.graph.schema)}`;
    const code = `unknown_${kind}_type`;
    if (this.graph.schemaMode === "strict") {
      const violations = [{ code, message, item, property: null, value: type }];
      throw new ValidationError(message, { code: "schema_violation", field, violations });
    }
    return [insertWarning(code, message)];
  }

  /**
   * Fetch one page: validate the limit (1 to 1000) and cursor, read limit + 1 rows, and set the next cursor; the extra row only signals a next page.
   *
   * @param options (PageOptions): the cursor and page size.
   * @param fetch ((store: GraphPrimitives, ns: string, window: { skip: number; limit: number }) => Promise<T[]>): the list read.
   * @return (Page<T>): the page.
   */
  protected async page<T>(
    options: PageOptions,
    fetch: (store: GraphPrimitives, ns: string, window: { skip: number; limit: number }) => Promise<T[]>,
  ): Promise<Page<T>> {
    const limit = pageLimit(options);
    const offset = decodeCursor(options.cursor);
    const rows = await this.graph.read((store, ns) => fetch(store, ns, { skip: offset, limit: limit + 1 }));
    return pageOf(rows.slice(0, limit), rows.length > limit ? encodeCursor(offset + limit) : null);
  }

  /**
   * Fetch one keyset page: like page, but resume after the last id the previous page returned, so deletes and inserts between pages neither skip nor repeat an item.
   *
   * @param kind (string): the id kind the list pages by.
   * @param options (PageOptions): the cursor and page size.
   * @param scope (unknown[]): the filters the cursor carries, so another listing rejects it.
   * @param fetch ((store: GraphPrimitives, ns: string, window: { skip: number; limit: number; after: string | null }) => Promise<T[]>): the list read.
   * @return (Page<T>): the page.
   */
  protected async pageById<T extends { id: string }>(
    kind: string,
    options: PageOptions,
    scope: unknown[],
    fetch: (
      store: GraphPrimitives,
      ns: string,
      window: { skip: number; limit: number; after: string | null },
    ) => Promise<T[]>,
  ): Promise<Page<T>> {
    const limit = pageLimit(options);
    const after = decodeKeyCursor(options.cursor, kind, scope);
    const rows = await this.graph.read((store, ns) => fetch(store, ns, { skip: 0, limit: limit + 1, after }));
    const next = rows.length > limit ? encodeCursor(JSON.stringify([...scope, rows[limit - 1]!.id])) : null;
    return pageOf(rows.slice(0, limit), next);
  }
}
