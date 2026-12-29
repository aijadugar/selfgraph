import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { buildParser, main } from "../src/cli.js";
import { ValidationError } from "../src/errors.js";
import { lenientTime } from "../src/extraction/extractor.js";
import { DEFAULT_SETTINGS } from "../src/index.js";
import { callTool, close, configure } from "../src/mcp.js";
import { parseAsOf } from "../src/ops.js";
import { parseTime } from "../src/validate.js";
import { forEachStore, freshGraphs, type StoreSpec, tempKuzu } from "./helpers.js";

const clock = vi.hoisted(() => ({ now: null as (() => Date) | null }));
vi.mock("../src/internal/time.js", async (original) => {
  const time = await original<typeof import("../src/internal/time.js")>();
  return { ...time, now: () => clock.now?.() ?? time.now() };
});

const AT = new Date("2026-01-15T12:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const REJECTED = ["7d ", "202", "2021Z", "2021-06T09", "2021-13", "soon"];
const REL =
  "is not a relative time, which is a positive whole number of m (minutes), h (hours), d (days), or w (weeks) before now, such as 7d";
const NAMED: Array<[string, string]> = [
  ["7M", REL],
  ["-1d", REL],
  ["now", REL],
  ["0000", "has a year out of range; years run from 0001 to 9999"],
  ["10000-01-01", "has a year out of range; years run from 0001 to 9999"],
  ["2024-02-30", "names a day that does not exist; month 02 of 2024 has 29 days"],
  ["2023-02-29", "names a day that does not exist; month 02 of 2023 has 28 days"],
  ["1700000000", "looks like a Unix timestamp, which is not read; pass ISO 8601 text (e.g. 2024-01-02T03:04:05Z)"],
];
const PEOPLE = {
  entities: [
    { type: "Person", name: "Ann" },
    { type: "Company", name: "Acme" },
    { type: "Company", name: "Globex" },
  ],
};

/**
 * Make each new Date() and each SDK clock read a step later than the last, so two reads in one call would disagree.
 *
 * @param start (number): the first time, in epoch milliseconds.
 * @param step (number): how far each later read moves, in milliseconds.
 */
function steppingClock(start = AT.getTime(), step = HOUR): void {
  const Real = Date;
  let tick = 0;
  class Stepping extends Real {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(start + step * tick++);
      else super(args[0] as string | number | Date);
    }
  }
  vi.stubGlobal("Date", Stepping);
  clock.now = () => new Stepping();
}

/**
 * Run the CLI in process and collect what it writes.
 *
 * @param args (string[]): the CLI arguments.
 * @return (Promise<{ code: number; out: string; err: string }>): the exit code, stdout, and stderr.
 */
async function cli(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown, ...rest: unknown[]) => {
    out.push(String(chunk));
    const done = rest.find((r) => typeof r === "function") as (() => void) | undefined;
    done?.();
    return true;
  });
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  try {
    const code = await main(args);
    return { code, out: out.join(""), err: err.join("") };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

afterEach(() => {
  clock.now = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("relative times", () => {
  it("reads a relative as_of against the clock and refuses it where not allowed", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: AT });
    expect(parseTime("1h", "as_of")).toEqual(new Date(AT.getTime() - HOUR));
    expect(() => parseTime("7d", "value", null, false)).toThrow(ValidationError);
    expect(lenientTime("7d")).toBeNull();
  });

  it.each(REJECTED)("keeps %j invalid and names the relative form", (text) => {
    let caught: unknown;
    try {
      parseTime(text, "since", AT);
    } catch (exc) {
      caught = exc;
    }
    expect(caught).toBeInstanceOf(ValidationError);
    expect(caught).toMatchObject({ code: "invalid_argument", field: "since" });
    expect((caught as Error).message).toMatch(
      /^invalid since: .* is not an ISO 8601 date or time \(e\.g\. 2024-01-02T03:04:05Z\) or a relative time \(e\.g\. 7d\)$/,
    );
  });

  it.each(NAMED)("names what is wrong with %j", (text, reason) => {
    expect(() => parseTime(text, "since", AT)).toThrow(`invalid since: '${text}' ${reason}`);
  });

  it("calls an invalid Date an invalid date", () => {
    expect(() => parseTime(new Date(Number.NaN), "as_of")).toThrow("as_of is an invalid date");
  });

  it("reads a year or a month as midnight UTC at its start", () => {
    expect(parseTime("2021", "as_of")).toEqual(new Date("2021-01-01T00:00:00Z"));
    expect(parseTime("2021-06", "as_of")).toEqual(new Date("2021-06-01T00:00:00Z"));
  });

  it("rejects a count that reaches before year one", () => {
    for (const text of ["520000w", `${"9".repeat(5000)}m`]) {
      expect(() => parseTime(text, "since", AT)).toThrow(/^since is outside the representable datetime range$/);
    }
    expect(parseTime("100000w", "since", AT).getUTCFullYear()).toBe(109);
  });
});

await forEachStore("relative times", (spec: StoreSpec) => {
  const open = freshGraphs(spec, "relative");

  it("reads since and until in one call against one now", async () => {
    const g = open();
    await g.insert.facts(PEOPLE);
    steppingClock();
    const d = await g.diff("7d", "1d");
    expect([d.since.getTime(), d.until.getTime()]).toEqual([AT.getTime() - 7 * DAY, AT.getTime() - DAY]);
    steppingClock();
    const open1 = await g.diff("1h");
    expect([open1.since.getTime(), open1.until.getTime()]).toEqual([AT.getTime() - HOUR, AT.getTime()]);
    steppingClock();
    const at = parseAsOf("1d", "2d")!;
    expect([at.valid.getTime(), at.known!.getTime()]).toEqual([AT.getTime() - DAY, AT.getTime() - 2 * DAY]);
  });

  it("reads a relative since and until from the cursor on later diff pages", async () => {
    const g = open();
    await g.insert.facts({ entities: PEOPLE.entities.slice(0, 2) });
    await g.insert.facts({ entities: PEOPLE.entities.slice(2) });
    steppingClock(Date.now() + 10 * 60_000, 60_000);
    let page = await g.diff("1h", "1m", { limit: 1 });
    const first = page.next_cursor;
    const window = [page.since.getTime(), page.until.getTime()];
    expect(window[1]! - window[0]!).toBe(59 * 60_000);
    const ids = page.entities_created.map((e) => e.id);
    while (page.next_cursor !== null) {
      page = await g.diff("1h", "1m", { cursor: page.next_cursor, limit: 1 });
      expect([page.since.getTime(), page.until.getTime()]).toEqual(window);
      ids.push(...page.entities_created.map((e) => e.id));
    }
    expect(ids.sort()).toEqual(["company:acme", "company:globex", "person:ann"]);
    const shifted = new Date(window[0]! + 1000);
    await expect(g.diff(shifted, null, { cursor: first!, limit: 1 })).rejects.toMatchObject({ code: "invalid_cursor" });
  });

  it("reads a year or a month as_of as the start of that period", async () => {
    const g = open();
    await g.insert.facts(PEOPLE);
    const rel = await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: "2021-06" });
    expect(rel.event_time).toEqual(new Date("2021-06-01T00:00:00Z"));
    const seen = async (asOf: string) => (await g.retrieve("Ann", { as_of: asOf })).subgraph.relations.map((r) => r.id);
    expect(await seen("2021")).toEqual([]);
    expect(await seen("2021-06")).toEqual([rel.id]);
  });

  it("takes event_time and as_of while facts items stay ISO 8601", async () => {
    const g = open();
    await g.insert.facts(PEOPLE);
    const before = Date.now();
    const acme = await g.relations.create("person:ann", "WORKS_AT", "company:acme", { event_time: "3d" });
    const after = Date.now();
    expect(acme.event_time!.getTime()).toBeGreaterThanOrEqual(before - 3 * DAY);
    expect(acme.event_time!.getTime()).toBeLessThanOrEqual(after - 3 * DAY);
    await g.relations.create("person:ann", "KNOWS", "company:globex");
    const facts = { relations: [{ from_entity: "person:ann", type: "VISITED", to_entity: "company:globex" }] };
    const marked = Date.now();
    const visited = (await g.insert.facts(facts, { event_time: "2w" })).relations[0]!;
    expect(visited.event_time!.getTime()).toBeGreaterThanOrEqual(marked - 14 * DAY);
    expect(visited.event_time!.getTime()).toBeLessThanOrEqual(Date.now() - 14 * DAY);
    const ids = (rels: Array<{ id: string }>) => rels.map((r) => r.id).sort();
    const wanted = [acme.id, visited.id].sort();
    expect(ids((await g.retrieve("Ann", { as_of: "1d" })).subgraph.relations)).toEqual(wanted);
    expect(ids((await g.neighbors("person:ann", { as_of: "1d" })).relations)).toEqual(wanted);
    expect((await g.retrieve("Ann", { known_at: "1d" })).subgraph.relations).toEqual([]);
    const relation = { from_entity: "person:ann", type: "VISITED", to_entity: "company:acme", event_time: "7d" };
    await expect(g.insert.facts({ relations: [relation] })).rejects.toThrow('invalid ISO 8601 string: "7d"');
    const schema = { entities: [{ name: "Company", properties: [{ name: "founded", type: "datetime" as const }] }] };
    const strict = open({ schema, schema_mode: "strict" });
    await expect(strict.entities.create("Initech", "Company", { properties: { founded: "7d" } })).rejects.toThrow(
      ValidationError,
    );
  });
});

describe("relative times on the CLI and MCP", () => {
  const cliPath = tempKuzu("selfgraph-relative-cli-");
  const mcpPath = tempKuzu("selfgraph-relative-mcp-");
  afterAll(close);

  it("takes relative time flags and says so in help", async () => {
    const kuzu = ["--store", "kuzu", "--uri", cliPath, "--namespace", "relative_cli"];
    for (const [name, type] of [
      ["Ann", "Person"],
      ["Acme", "Company"],
    ]) {
      expect((await cli([...kuzu, "entity", "create", "--name", name!, "--type", type!])).code).toBe(0);
    }
    const diff = JSON.parse((await cli([...kuzu, "diff", "--since", "7d", "--until", "1d", "--json"])).out);
    expect(Date.parse(diff.until) - Date.parse(diff.since)).toBe(6 * DAY);
    const before = Date.now();
    const created = await cli([
      ...kuzu,
      "relation",
      "create",
      "person:ann",
      "WORKS_AT",
      "company:acme",
      "--event-time",
      "3d",
    ]);
    const rel = JSON.parse(created.out);
    expect(Date.parse(rel.event_time)).toBeGreaterThanOrEqual(before - 3 * DAY);
    const found = JSON.parse((await cli([...kuzu, "retrieve", "Ann", "--as-of", "1d"])).out);
    expect(found.subgraph.relations.map((r: { id: string }) => r.id)).toEqual([rel.id]);
    const bad = await cli([...kuzu, "diff", "--since", "7D"]);
    expect(bad.code).toBe(2);
    expect(bad.err.startsWith(`error[invalid_argument]: invalid since: '7D' ${REL}`)).toBe(true);
    expect(bad.err).toContain("field: since");
    const help = buildParser()
      .commands.find((c) => c.name() === "diff")!
      .helpInformation();
    expect(help.replace(/\s+/g, " ")).toContain("relative such as 7d");
  });

  it("takes relative time arguments", async () => {
    await configure({ ...DEFAULT_SETTINGS, store: "kuzu", uri: mcpPath, namespace: "relative_mcp" });
    const ok = async (name: string, args: Record<string, unknown>) => {
      const { result, isError } = await callTool(name, args);
      expect(isError, JSON.stringify(result)).toBe(false);
      return result as Record<string, unknown>;
    };
    await ok("insert_facts", { facts: { entities: PEOPLE.entities.slice(0, 2) } });
    const diff = await ok("graph_diff", { since: "7d", until: "1d" });
    expect(Date.parse(diff.until as string) - Date.parse(diff.since as string)).toBe(6 * DAY);
    const rel = await ok("create_relation", {
      from_entity: "person:ann",
      type: "WORKS_AT",
      to_entity: "company:acme",
      event_time: "3d",
    });
    const found = (await ok("retrieve", { query: "Ann", as_of: "1d", include_subgraph: true })) as {
      subgraph: { relations: Array<{ id: string }> };
    };
    expect(found.subgraph.relations.map((r) => r.id)).toEqual([rel.id]);
    const hidden = await callTool("neighbors", { entity_id: "person:ann", known_at: "1d" });
    expect(hidden.isError).toBe(true);
    expect((hidden.result as { code: string }).code).toBe("not_found");
    const { result, isError } = await callTool("retrieve", { query: "Ann", as_of: "7D" });
    expect(isError).toBe(true);
    expect((result as { error: string }).error).toBe(`invalid as_of: '7D' ${REL}`);
  });
});
