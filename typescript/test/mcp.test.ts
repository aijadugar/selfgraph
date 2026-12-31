import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import { HINTS, mcpWarningHints, WARNING_HINTS } from "../src/errors.js";
import {
  buildGraph,
  DEFAULT_SETTINGS,
  type GraphSettings,
  KuzuStore,
  type NeighborsResult,
  neighborsMermaid,
  type PathResult,
  SelfGraph,
  toNeo4jOntology,
} from "../src/index.js";
import {
  boundedInsert,
  buildServer,
  callTool,
  close,
  compact,
  configure as configureServer,
  INSTRUCTIONS,
  queryRefusal,
  READ_ONLY_INSTRUCTIONS,
  runStdio,
  TOOLS,
} from "../src/mcp.js";
import { DecisionTraceInput, EntityInput, PreferenceInput, RelationInput } from "../src/models.js";
import { DEFAULT_PAGE_LIMIT } from "../src/resources/common.js";
import { checkSettings } from "../src/runtime.js";
import { A_KNOWS_B, ANN_AT_ACME, errorLinks, SINGLE_EMPLOYER, stubStore, tempKuzu, uniqueNs } from "./helpers.js";

const BYPASSES = [
  "WITH 1 AS x insert (m:X) RETURN 1",
  "WITH 1 AS x \\u0043\\u0052EATE (m:X) RETURN 1",
  "MATCH (n) \\u0044ETACH \\u0044ELETE n",
];

const READS = ["MATCH (n) RETURN n.set AS x;", "RETURN 1; MATCH (n) RETURN n"];

const TOOL_NAMES =
  `certify_relation check_answerable check_citations check_readiness code_endpoints code_impact code_unused correct_relation create_decision create_entity create_preference
  create_relation delete_decision delete_entities delete_entity delete_preference delete_relation delete_relations draft_schema_from_tables end_relation entity_evidence entity_merges
  find_entities find_path forget_source get_decision get_entity get_preference get_relation get_schema get_source graph_diff index_code insert_facts insert_text
  list_decisions list_entities list_namespaces list_preferences list_relations list_sources maintenance_decay maintenance_dedupe_relations maintenance_duplicate_entities
  maintenance_migrate_attributes maintenance_prune maintenance_rename_type merge_entities neighbors preference_versions relation_evidence relation_versions retrieve retype_entity run_cypher search suggest_schema sync_folder uncertify_relation unmerge_entity
  update_decision update_entities update_entity update_preference update_relation update_relations upsert_facts upsert_text use_namespace`.split(
    /\s+/,
  );

const uri = tempKuzu("selfgraph-mcp-");
afterAll(close);

/**
 * Back the MCP server with the suite's Kuzu file.
 *
 * @param settings (Partial<GraphSettings>): extra settings.
 * @return (Promise<void>): resolves once the server is configured.
 */
function configure(settings: Partial<GraphSettings> = {}): Promise<void> {
  return configureServer({ ...DEFAULT_SETTINGS, store: "kuzu", uri, tools: "all", ...settings });
}

/**
 * Look up an MCP tool by name.
 *
 * @param name (string): the tool name.
 * @return ((typeof TOOLS)[number]): the tool.
 */
function mcpTool(name: string): (typeof TOOLS)[number] {
  return TOOLS.find((t) => t.name === name)!;
}

/**
 * Call an MCP tool by name and return its result, failing the test on an error result.
 *
 * @param name (string): the tool name.
 * @param args (Record<string, unknown>): the tool arguments.
 * @return (Promise<T>): the JSON-ready result.
 */
async function mcpOk<T = Record<string, string>>(name: string, args: Record<string, unknown>): Promise<T> {
  const { result, isError } = await callTool(name, args);
  expect(isError, JSON.stringify(result)).toBe(false);
  return result as T;
}

/**
 * Call an MCP tool by name and return its error result, failing the test on success.
 *
 * @param name (string): the tool name.
 * @param args (Record<string, unknown>): the tool arguments.
 * @return (Promise<{ error: string; error_type: string }>): the error message and type.
 */
async function mcpError(name: string, args: Record<string, unknown>): Promise<{ error: string; error_type: string }> {
  const { result, isError } = await callTool(name, args);
  expect(isError, `${name}: ${JSON.stringify(result)}`).toBe(true);
  return result as { error: string; error_type: string };
}

/**
 * Facts with count people, each working at a company the facts do not hold.
 *
 * @param count (number): the number of people.
 * @param prefix (string): the start of each name.
 * @return (Record<string, unknown[]>): the facts.
 */
function peopleAtMissingCompanies(count: number, prefix = "p"): Record<string, unknown[]> {
  const ids = Array.from({ length: count }, (_, i) => i);
  return {
    entities: ids.map((i) => ({ type: "Person", name: `${prefix}${i}` })),
    relations: ids.map((i) => ({
      from_entity: `person:${prefix}${i}`,
      type: "WORKS_AT",
      to_entity: `company:${prefix}-c${i}`,
    })),
  };
}

type InsertReply = {
  entities: { id: string }[];
  relations: { id: string }[];
  warnings: { code: string }[];
  source_diff: { retired: string[] } | null;
  counts: Record<string, unknown>;
  truncated: boolean;
  warning_hints?: Record<string, string>;
};

it("the extraction tier is known before the first write", async () => {
  await configure({ namespace: uniqueNs("mcp_tier") });
  expect(await mcpOk("check_readiness", {})).toMatchObject({ ready: false, tiers: { extraction: "regex" } });
  expect(mcpTool("check_readiness").description).toContain("tiers.extraction is not llm");
  const told =
    "Before the first insert_text, read tiers.extraction from check_readiness; when it is not llm, pass facts on " +
    "every insert_text.";
  expect(INSTRUCTIONS.endsWith(told)).toBe(true);
  expect(READ_ONLY_INSTRUCTIONS).not.toContain("insert_text");
});

it("use_namespace leaves the namespace of the worktree", async () => {
  const root = mkdtempSync(join(tmpdir(), "repo-"));
  mkdirSync(join(root, ".git"));
  const home = process.cwd();
  process.chdir(root);
  try {
    const active = async () => (await mcpOk<{ active: string }>("list_namespaces", {})).active;
    await configure({ namespace: uniqueNs("mcp_tree"), namespace_from: "worktree" });
    const start = await active();
    expect(start).toContain(":worktree:repo-");
    const other = uniqueNs("mcp_ns_other");
    expect(await mcpOk("use_namespace", { namespace: other })).toMatchObject({ previous: start });
    await close();
    expect(await active()).toBe(other);
  } finally {
    process.chdir(home);
    rmSync(root, { recursive: true });
  }
});

it("list_namespaces and use_namespace switch every tool to another graph on the same store", async () => {
  const first = uniqueNs("mcp_ns_first");
  const second = uniqueNs("mcp_ns_second");
  await configure({ namespace: first });
  await mcpOk("insert_facts", { facts: A_KNOWS_B });
  expect(await mcpOk("use_namespace", { namespace: second })).toEqual({
    namespace: second,
    previous: first,
    entities: 0,
    relations: 0,
    empty: true,
  });
  expect(await mcpOk("list_entities", {})).toMatchObject({ items: [] });
  expect(await mcpOk("get_relation", { id: "relation:ab" })).toBeNull();
  await mcpOk("create_entity", { name: "Solo", type: "Person" });
  expect(await mcpOk("check_readiness", {})).toMatchObject({ namespace: second });
  const listed = await mcpOk<{ active: string; namespaces: { namespace: string }[] }>("list_namespaces", {});
  expect(listed.active).toBe(second);
  const none = { relation_history: 0, preferences: 0, preference_history: 0, decisions: 0, sources: 0, passages: 0 };
  expect(listed.namespaces.filter((n) => [first, second].includes(n.namespace))).toEqual([
    { namespace: first, entities: 2, relations: 1, ...none },
    { namespace: second, entities: 1, relations: 0, ...none },
  ]);
  const closeStore = vi.spyOn(KuzuStore.prototype, "close");
  await close();
  expect(closeStore).toHaveBeenCalled();
  closeStore.mockRestore();
  expect(await mcpOk<{ items: { id: string }[] }>("list_entities", {})).toMatchObject({
    items: [{ id: "person:solo" }],
  });
  expect(await mcpOk("use_namespace", { namespace: first })).toEqual({
    namespace: first,
    previous: second,
    entities: 2,
    relations: 1,
    empty: false,
  });
  const back = await mcpOk<{ items: { id: string }[] }>("list_entities", {});
  expect(back.items.map((e) => e.id).sort()).toEqual(["t:a", "t:b"]);
  for (const [bad, message] of [
    [" x", "namespace cannot start or end with whitespace"],
    ["", "namespace cannot be empty"],
  ]) {
    expect((await mcpError("use_namespace", { namespace: bad })).error).toBe(message);
  }
  expect((await mcpError("use_namespace", { namespace: 5 })).error).toBe(
    "invalid arguments: namespace: expected string",
  );
  expect((await mcpOk<{ active: string }>("list_namespaces", {})).active).toBe(first);
});

it("an empty namespace names one that differs only by case or separators", async () => {
  const held = uniqueNs("Proj-A");
  const other = held.toLowerCase().replaceAll("-", "_");
  await configure({ namespace: held });
  await mcpOk("insert_facts", { facts: A_KNOWS_B });
  expect(await mcpOk("use_namespace", { namespace: other })).toEqual({
    namespace: other,
    previous: held,
    entities: 0,
    relations: 0,
    empty: true,
    similar: [held],
  });
  expect((await mcpOk<{ lint: unknown[] }>("check_readiness", {})).lint).toEqual([
    { code: "similar_namespace", severity: "warning", count: 1, sample: [held] },
  ]);
  const empty = await mcpOk<{ reason: string; similar: string[] }>("retrieve", { query: "A" });
  expect([empty.reason, empty.similar]).toEqual(["empty_graph", [held]]);
  expect(await mcpOk("use_namespace", { namespace: held })).not.toHaveProperty("similar");
  const lint = (await mcpOk<{ lint: { code: string }[] }>("check_readiness", {})).lint;
  expect(lint.map((issue) => issue.code)).not.toContain("similar_namespace");
  expect(await mcpOk("retrieve", { query: "nobody" })).not.toHaveProperty("similar");
});

it("insert_facts takes placeholders and list_entities filters on them", async () => {
  await configure({ namespace: "mcp_placeholders" });
  const facts = {
    entities: [{ type: "Company", name: "Acme" }],
    relations: [{ from_entity: "person:jane-doe", type: "WORKS_AT", to_entity: "company:acme" }],
  };
  expect((await mcpError("insert_facts", { facts })).error).toContain("unknown references");
  const out = await mcpOk<{ warnings: { code: string }[] }>("insert_facts", { facts, placeholders: true });
  expect(out.warnings.map((w) => w.code)).toEqual(["placeholder_created"]);
  const listed = (placeholder: boolean) =>
    mcpOk<{ items: { id: string }[] }>("list_entities", { placeholder }).then((p) => p.items.map((e) => e.id));
  expect(await listed(true)).toEqual(["person:jane-doe"]);
  expect(await listed(false)).toEqual(["company:acme"]);
});

it("graph_diff keeps proto and nested source metadata keys", async () => {
  const namespace = "mcp_diff_proto";
  const text = '{"__proto__":"literal","nested":[{"__proto__":{"kept":true},"sibling":"kept"}]}';
  await close();
  const g = buildGraph({ ...DEFAULT_SETTINGS, store: "kuzu", uri, namespace });
  try {
    await g.insert.text("Ann works at Acme.", { source_id: "proto", metadata: JSON.parse(text) });
  } finally {
    await g.close();
  }
  await configure({ namespace });
  const result = await mcpOk<{ source_versions_added: { metadata: unknown }[] }>("graph_diff", { since: "1900-01-01" });
  expect(result.source_versions_added.map((v) => JSON.stringify(v.metadata))).toEqual([text]);
});

it("graph_diff returns stored changes and validates the window", async () => {
  await configure({ namespace: "mcp_diff" });
  await mcpOk("create_entity", { name: "Ann", type: "Person" });
  const result = await mcpOk<{ entities_created: { id: string }[]; limitations: string[] }>("graph_diff", {
    since: "1900-01-01",
    until: "2100-01-01",
  });
  expect(result.entities_created.map((e) => e.id)).toEqual(["person:ann"]);
  expect(result.limitations).toEqual([
    "Entity edits other than property changes are not visible.",
    "Event time corrections are not visible.",
  ]);
  expect((await callTool("graph_diff", { since: "2100-01-01", until: "1900-01-01" })).isError).toBe(true);
  await mcpOk("create_entity", { name: "Anvil", type: "Tool" });
  const anvil = await mcpOk<{ entities_created: { id: string }[] }>("graph_diff", {
    since: "1900-01-01",
    entity: "Tool:Anvil",
  });
  expect(anvil.entities_created.map((e) => e.id)).toEqual(["tool:anvil"]);
  expect(await invalid("graph_diff", { since: "1900-01-01", entity: "anvil" })).toContain("entity id must be");
  const timeline = await mcpOk<{ events: Array<{ change: string; record: { id: string } }>; limitations: string[] }>(
    "graph_diff",
    { since: "1900-01-01", entity: "tool:anvil", timeline: true },
  );
  expect(timeline.events.map((e) => [e.change, e.record.id])).toEqual([["entity_created", "tool:anvil"]]);
  expect(Object.keys(timeline).sort()).toEqual([
    "events",
    "limitation_codes",
    "limitations",
    "next_cursor",
    "since",
    "until",
  ]);
});

it("retrieve sends context and seed ids, and the subgraph only on request", async () => {
  await configure({ namespace: "mcp_retrieve_size" });
  await mcpOk("insert_facts", { facts: A_KNOWS_B });
  const args = { query: "A", budget_tokens: 50 };
  const lean = await mcpOk<Record<string, unknown>>("retrieve", args);
  const full = await mcpOk<{
    seeds: { id: string; score: number; matched: string[] }[];
    subgraph: { relations: { id: string }[] };
    context_records: unknown[];
  }>("retrieve", { ...args, include_subgraph: true });
  expect(Object.keys(lean)).toEqual([
    "reason",
    "query",
    "strategy",
    "seeds",
    "context",
    "tiers",
    "hubs",
    "conflicts",
    "context_tokens",
    "omitted_records",
  ]);
  const { subgraph: _subgraph, context_records: _records, ...rest } = full;
  expect(lean).toEqual({ ...rest, seeds: full.seeds.map(({ id, score, matched }) => ({ id, score, matched })) });
  expect((lean.seeds as { matched: string[] }[]).map((s) => s.matched)).toEqual([["a"]]);
  expect(full.subgraph.relations.map((r) => r.id)).toEqual(["relation:ab"]);
  const mermaid = await mcpOk<Record<string, unknown>>("retrieve", { ...args, format: "mermaid" });
  expect(mermaid.diagram).toContain("flowchart LR");
  expect(mermaid.subgraph).toBeUndefined();
  const fullMermaid = await mcpOk<Record<string, unknown>>("retrieve", {
    ...args,
    format: "mermaid",
    include_subgraph: true,
  });
  expect(fullMermaid.diagram).toContain("flowchart LR");
  expect(fullMermaid.subgraph).toBeDefined();
  const near = await mcpOk<Record<string, unknown>>("neighbors", { entity_id: "t:a", format: "mermaid" });
  const walk = await mcpOk<NeighborsResult>("neighbors", { entity_id: "t:a" });
  expect(near).toEqual({ diagram: neighborsMermaid(walk), truncated: false });
  const path = await mcpOk<Record<string, unknown>>("find_path", {
    from_id: "t:a",
    to_id: "t:b",
    format: "mermaid",
  });
  const steps = await mcpOk<PathResult>("find_path", { from_id: "t:a", to_id: "t:b" });
  expect(path).toEqual({ diagram: neighborsMermaid(steps), truncated: false });
});

it("graph_diff pages by default", async () => {
  await configure({ namespace: "mcp_diff_page" });
  const people = Array.from({ length: DEFAULT_PAGE_LIMIT + 5 }, (_, i) => ({ type: "Person", name: `P${i}` }));
  await mcpOk("insert_facts", { facts: { entities: people } });
  type Page = { entities_created: unknown[]; next_cursor: string | null };
  let first: Page | undefined;
  for (const args of [{ since: "2000-01-01" }, { since: "2000-01-01", limit: null }]) {
    first = await mcpOk<Page>("graph_diff", args);
    expect(first.entities_created).toHaveLength(DEFAULT_PAGE_LIMIT);
    expect(first.next_cursor).toBeTruthy();
  }
  const rest = await mcpOk<Page>("graph_diff", { since: "2000-01-01", cursor: first!.next_cursor });
  expect(rest.entities_created).toHaveLength(5);
  expect(rest.next_cursor).toBeNull();
});

it("insert tools send ids and counts unless full_result", async () => {
  await configure({ namespace: uniqueNs("mcp_insert_page") });
  const small = await mcpOk<InsertReply>("insert_facts", { facts: A_KNOWS_B });
  expect([small.counts, small.truncated]).toEqual([
    { entities: 2, relations: 1, preferences: 0, decisions: 0, held: 0, warnings: 0, merges: 0 },
    false,
  ]);
  expect([small.entities, small.relations]).toEqual([["t:a", "t:b"], ["relation:ab"]]);
  const count = DEFAULT_PAGE_LIMIT + 5;
  for (const tool of ["insert_facts", "upsert_facts"]) {
    const args = { facts: peopleAtMissingCompanies(count, tool), placeholders: true };
    const lean = await mcpOk<InsertReply>(tool, args);
    const full = await mcpOk<InsertReply>(tool, { ...args, full_result: true });
    expect("counts" in full || "truncated" in full).toBe(false);
    expect(lean.truncated).toBe(true);
    for (const key of ["entities", "relations"] as const) {
      expect(lean.counts[key]).toBe(full[key].length);
      expect(full[key].length).toBeGreaterThanOrEqual(count);
      expect(lean[key]).toEqual(full[key].slice(0, DEFAULT_PAGE_LIMIT).map((r) => r.id));
    }
    expect([lean.counts.warnings, lean.warnings.length]).toEqual([count, DEFAULT_PAGE_LIMIT]);
    expect(new Set(lean.warnings.map((w) => w.code))).toEqual(new Set(["placeholder_created"]));
    expect(lean.warning_hints).toEqual({ placeholder_created: WARNING_HINTS.placeholder_created });
  }
});

it("insert_text cuts the source diff and counts it", async () => {
  await configure({ namespace: uniqueNs("mcp_insert_diff") });
  const facts = peopleAtMissingCompanies(DEFAULT_PAGE_LIMIT + 6);
  await mcpOk("insert_facts", { facts, placeholders: true, source_id: "staff" });
  await mcpOk("insert_facts", { facts: { relations: facts.relations.slice(0, 1) } });
  const added = await mcpOk<InsertReply>("insert_text", { text: "staff list", source_id: "staff", facts });
  expect(added.counts.relations).toBe(DEFAULT_PAGE_LIMIT + 6);
  const args = { text: "nobody", source_id: "staff", replace_source: true, facts: { entities: [] } };
  const replaced = await mcpOk<InsertReply>("insert_text", args);
  expect(replaced.counts.source_diff).toEqual({ kept: 0, added: 0, retired: DEFAULT_PAGE_LIMIT + 5 });
  expect([replaced.source_diff!.retired.length, replaced.truncated]).toEqual([DEFAULT_PAGE_LIMIT, true]);
});

it("1296 insert_text skips a source that already holds the text unless forced", async () => {
  await configure({ namespace: uniqueNs("mcp_insert_same") });
  const args = { text: "Acme Corp hired Jane Doe.", source_id: "note" };
  expect((await mcpOk<InsertReply>("insert_text", args)).counts.relations).toBeGreaterThan(0);
  const again = await mcpOk<InsertReply>("insert_text", args);
  expect([again.counts.relations, again.warnings.map((w) => w.code)]).toEqual([0, ["source_unchanged"]]);
  const forced = await mcpOk<InsertReply>("insert_text", { ...args, force: true });
  expect(forced.counts.relations).toBeGreaterThan(0);
});

it("insert reply keeps one warning of each code", () => {
  const page = DEFAULT_PAGE_LIMIT;
  const warnings = [
    ...Array.from({ length: page + 10 }, (_, i) => ({ code: "a", message: String(i) })),
    { code: "b", message: "last" },
  ];
  const empty = {
    entities: [],
    relations: [],
    preferences: [],
    decisions: [],
    merges: [],
    held: [],
    source_diff: null,
  };
  const held = Array.from({ length: page + 4 }, (_, i) => ({ kind: "relation", quote: String(i) }));
  const cut = boundedInsert({ ...empty, held, warnings: [] });
  expect([cut.held, (cut.counts as InsertReply["counts"]).held, cut.truncated]).toEqual([
    held.slice(0, page),
    page + 4,
    true,
  ]);
  const kept = boundedInsert({ ...empty, warnings }) as Omit<InsertReply, "warnings"> & { warnings: typeof warnings };
  expect(kept.warnings.map((w) => w.message)).toEqual([
    ...Array.from({ length: page - 1 }, (_, i) => String(i)),
    "last",
  ]);
  expect([kept.counts.warnings, kept.truncated]).toEqual([page + 11, true]);
  const many = Array.from({ length: page + 3 }, (_, i) => ({ code: `c${i}`, message: "" }));
  const everyCode = boundedInsert({ ...empty, warnings: many });
  expect([(everyCode.warnings as unknown[]).length, everyCode.truncated]).toEqual([page + 3, false]);
  expect(boundedInsert({ ...empty, warnings }, true).warnings).toEqual(warnings);
});

describe("MCP run_cypher guard", () => {
  it("recognizes adjacent keyword tokens", () => {
    for (const fragment of ["42SET", ".5SET", "1.SET", "1.5e+2SET", "'text'SET", "/* text */SET", "]SET"]) {
      expect(queryRefusal(`RETURN ${fragment}`), fragment).not.toBeNull();
    }
    for (const fragment of ["offset42SET", "n.set", "{set: 42}", "'42SET'", ".5e+2"]) {
      expect(queryRefusal(`RETURN ${fragment}`), fragment).toBeNull();
    }
  });

  it("refuses only tokens that engines end at different places", async () => {
    const lineEnds = ["\u2028", "\u2029", "\x85", "\x0b", "\x0c", "\x1c", "\r"];
    const cases: [string, string][] = [
      ["MATCH (n) /***/ ' /* x */ DETACH DELETE n /* ' */ RETURN count(*) AS c", "single '*'"],
      ["MATCH (n) /* note **/ RETURN n", "single '*'"],
      ...lineEnds.map((end): [string, string] => [
        `MATCH (n) //${end}'\nDETACH DELETE n //'\nRETURN count(*) AS c`,
        "line break characters",
      ]),
      ["MATCH (n) WHERE n.x = @'\\' DETACH DELETE n //'", "before the quote"],
      ["RETURN s'{1}' AS x", "before the quote"],
      ["MATCH (n) RETURN 'open", "has no end"],
      ["MATCH (n) /* open", "has no end"],
    ];
    await configure({ namespace: uniqueNs("cypher_guard_refuses") });
    for (const [query, fix] of cases) {
      expect(queryRefusal(query), query).not.toBeNull();
      expect(await mcpError("run_cypher", { query }), query).toMatchObject({
        code: "read_only_query",
        error: expect.stringContaining(fix),
      });
    }
    for (const query of ["MATCH ()-[r]->() WHERE r.x = $1DELETE r", "MATCH (n) WHERE n.x > 1_000. SET n.x = 1"]) {
      expect(queryRefusal(query), query).not.toBeNull();
    }
    for (const query of [
      "// DELETE it\nRETURN 1 AS x",
      "RETURN 1 AS x // it's DELETE\r\n",
      "/* CREATE 'a' */ RETURN 1 AS x",
      "/** doc * 2 */ RETURN /**/ 1 AS x",
      "WITH 'DELETE // /* **/ é\u2028' AS s RETURN 1 AS x",
      `WITH "it's" AS s, 'a\\'b' AS t RETURN 1 AS x`,
      "WITH 1 AS `DELETE /***/ '` RETURN 1 AS x",
    ]) {
      expect((await mcpOk<{ rows: unknown[] }>("run_cypher", { query })).rows, query).toEqual([{ x: 1 }]);
    }
  });

  it("2019 names only what it refused", async () => {
    const opening = "begin with MATCH, OPTIONAL MATCH, WITH, UNWIND, RETURN, EXPLAIN, or PROFILE.";
    const refusals: [string, string][] = [
      [
        "MATCH (n) set n.x = 1",
        "SET; use the typed tools or insert_facts for writes, and backtick-quote a name that is only an alias. " +
          "https://github.com/hydra-db/selfgraph/blob/main/docs/mcp.md lists every blocked keyword.",
      ],
      ["RETURN '\\u0027' AS x", "a \\u escape; pass text that holds one as a parameter."],
      ["RETURN \\x", "a backslash outside a string; remove it or backtick-quote the name that holds it."],
      ["RETURN 1; VACUUM graph", `a statement that begins with VACUUM; ${opening}`],
      ["(n) RETURN n", `a statement with no opening clause; ${opening}`],
    ];
    await configure({ namespace: uniqueNs("cypher_refusals") });
    for (const [query, refused] of refusals) {
      const error = `run_cypher is read-only and refused ${refused}`;
      expect(await mcpError("run_cypher", { query })).toMatchObject({ error, code: "read_only_query" });
    }
    const { error } = await mcpError("run_cypher", { query: "RETURN 'open" });
    expect(error).toMatch(/^run_cypher is read-only and refuses .*: close the string/);
  });

  it("2019 returns 50 rows unless limit asks for more", async () => {
    await configure({ namespace: uniqueNs("cypher_limit") });
    const query = "UNWIND range(1, 60) AS x RETURN x";
    for (const [args, count] of [
      [{}, 50],
      [{ limit: 59 }, 59],
      [{ limit: 60 }, 60],
      [{ limit: 10_000 }, 60],
    ] as const) {
      const result = await mcpOk<{ rows: { x: number }[]; truncated: boolean }>("run_cypher", { query, ...args });
      expect(result.rows.map((row) => Number(row.x))).toEqual(Array.from({ length: count }, (_, i) => i + 1));
      expect(result.truncated).toBe(count < 60);
    }
    for (const limit of [0, 10_001]) {
      expect(await mcpError("run_cypher", { query, limit })).toMatchObject({ field: "limit" });
    }
  });

  it("rejects SHOW statements", async () => {
    for (const query of [
      "SHOW TRANSACTIONS",
      "SHOW TRANSACTIONS YIELD currentQuery, parameters RETURN currentQuery, parameters",
      "SHOW DATABASE SETTINGS",
      "show users",
      "SHOW PRIVILEGES",
      "EXPLAIN SHOW SETTINGS",
      "RETURN 1; SHOW CONFIG",
    ]) {
      expect(queryRefusal(query), query).not.toBeNull();
      expect(await mcpError("run_cypher", { query })).toMatchObject({ code: "read_only_query" });
    }
    for (const query of ["MATCH (n) RETURN n.show AS x", "MATCH (n) RETURN n AS `show`", "RETURN 'SHOW USERS' AS x"]) {
      expect(queryRefusal(query), query).toBeNull();
    }
  });

  it("rejects INSERT, unicode escapes, bare keyword aliases, and chained admin statements", async () => {
    for (const q of BYPASSES) expect(queryRefusal(q), q).not.toBeNull();
    for (const q of READS) expect(queryRefusal(q), q).toBeNull();
    expect(await mcpError("run_cypher", { query: BYPASSES[1] })).toMatchObject({
      error_type: "ValidationError",
      code: "read_only_query",
    });
    expect(await mcpError("update_relation", { id: "relation:x", properties: {} })).toEqual({
      error:
        "unknown option 'properties' for update_relation; did you mean 'set_properties'? " +
        "(valid options: id, set_properties, remove_properties, event_time, evidence)",
      error_type: "ValidationError",
      code: "unknown_key",
      field: "properties",
      retryable: false,
      ...errorLinks("unknown_key"),
      tool: "update_relation",
    });
    expect(await mcpError("find_entities", { query: "Priya" })).toMatchObject({
      error:
        "unknown option 'query' for find_entities; did you mean 'name'? " +
        "(valid options: name, external_id, type, fuzzy, limit)",
      code: "unknown_key",
      field: "query",
    });
  });
});

/**
 * The tool definitions a profile lists, as sent.
 *
 * @param tools (string): the tool profile.
 * @return (Promise<{ name: string; description?: string; outputSchema?: object }[]>): the definitions.
 */
async function listedTools(tools: string): Promise<{ name: string; description?: string; outputSchema?: object }[]> {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  await configure({ namespace: "mcp_sizes", tools });
  const [server, client] = [await buildServer(), new Client({ name: "test", version: "0" })];
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  const listed = (await client.listTools()).tools;
  await client.close();
  return listed;
}

it.each([
  ["core", 59_600],
  ["write", 165_500],
  ["admin", 182_100],
  ["all", 214_700],
])("2019 keeps the tool definitions small: %s", async (profile, most) => {
  const size = (await listedTools(profile)).reduce((sum, tool) => sum + JSON.stringify(tool).length, 0);
  expect(size).toBeLessThanOrEqual(most);
});

it("2019 descriptions fit the profile and aliases are short", async () => {
  const [core, tools] = [await listedTools("core"), await listedTools("all")].map((listed) =>
    Object.fromEntries(listed.map((tool) => [tool.name, tool])),
  );
  expect(core!.insert_facts!.description).not.toContain("create_*");
  expect(tools!.insert_facts!.description).toContain("create_*");
  const retry = "retry a write that failed partway as it was, but correct a refused input (retryable: false) first.";
  const limits =
    "Below the admin profile, schema_mode cannot be looser than the server's, schema cannot replace the server's, " +
    "and relations cannot list certifications; in core, contradiction also cannot be supersede or llm above the " +
    "server's, nor schema set a max_count while the mode in effect retires relations.";
  for (const name of ["text", "facts"]) {
    const description = core![`insert_${name}`]!.description;
    expect(description).toContain(retry);
    expect(description).toContain(limits);
    expect(description).not.toContain("docs/mcp.md");
    const alias = `Alias of insert_${name}: the same upsert, arguments, and result.`;
    expect(tools![`upsert_${name}`]!.description).toBe(alias);
  }
  expect(tools!.run_cypher!.outputSchema).toMatchObject({ properties: { truncated: { type: "boolean" } } });
});

it("enforces raw Cypher limits before store dispatch", async () => {
  const result = { columns: [], rows: [], counters: {}, warnings: [] };
  const store = stubStore({
    initialize: vi.fn().mockResolvedValue(undefined),
    getNode: vi.fn().mockResolvedValue(null),
    runCypher: vi.fn().mockResolvedValue(result),
  });
  const graph = new SelfGraph(store);
  const prefix = "RETURN 1 // ";
  const exactBytes = prefix + "é".repeat((65_536 - prefix.length) / 2);
  for (const [query, limit] of [
    [`${exactBytes}é`, "maximum length of 65536 UTF-8 bytes"],
    [`RETURN ${"([{item:".repeat(11)}1${"}])".repeat(11)}`, "maximum nesting depth of 32"],
  ] as const) {
    await expect(graph.runCypher(query)).rejects.toMatchObject({
      message: `query exceeds the ${limit}`,
      code: "cypher_query_limit",
      field: "query",
    });
  }
  expect(store.initialize).not.toHaveBeenCalled();
  expect(store.runCypher).not.toHaveBeenCalled();
  const ignored = "([{ ".repeat(33);
  for (const query of [
    exactBytes,
    `RETURN ${"(".repeat(32)}1${")".repeat(32)}`,
    `RETURN '${ignored}' AS \`${ignored}\` /* ${ignored} */`,
  ]) {
    await expect(graph.runCypher(query)).resolves.toEqual(result);
    expect(store.runCypher).toHaveBeenLastCalledWith(query, undefined, { timeout: 30, max_rows: 10_000 });
  }
  expect(store.getNode).toHaveBeenCalledWith("default", "GraphSchema", "GraphSchema");
});

/**
 * Call an MCP tool that must fail validation and return its message.
 *
 * @param name (string): the tool name.
 * @param args (Record<string, unknown>): the tool arguments.
 * @return (Promise<string>): the error message.
 */
async function invalid(name: string, args: Record<string, unknown>): Promise<string> {
  const { error, error_type } = await mcpError(name, args);
  expect(error_type, name).toBe("ValidationError");
  return error;
}

describe("MCP source tools", () => {
  it("lists, gets, retires, and erases a source", async () => {
    await configure({ namespace: uniqueNs("mcp_sources") });
    await mcpOk("insert_facts", { facts: { entities: [{ type: "Person", name: "Ann" }] }, source_id: "crm" });
    await mcpOk("insert_facts", { facts: { entities: [{ type: "Person", name: "Bob" }] }, source_id: "wiki" });
    const listed = async () =>
      (await mcpOk<{ items: Array<{ source_id: string }> }>("list_sources", {})).items.map((s) => s.source_id);
    expect(await listed()).toEqual(["crm", "wiki"]);
    expect((await mcpOk<{ entities: number }>("get_source", { source_id: "crm" })).entities).toBe(1);
    expect(await mcpOk("get_source", { source_id: "nope" })).toBeNull();
    const plan = await mcpOk<Record<string, unknown>>("forget_source", {
      source_id: "crm",
      mode: "erase",
      dry_run: true,
    });
    expect([plan.dry_run, plan.erased, plan.deleted_entities]).toEqual([true, ["person:ann"], 0]);
    expect(await invalid("forget_source", { source_id: "crm", mode: "retire", dry_run: true })).toBe(
      "dry_run applies only to mode 'erase'",
    );
    expect(await invalid("forget_source", { source_id: "crm", mode: "drop" })).toContain("mode");
    expect((await mcpOk<{ source_id: string }>("forget_source", { source_id: "wiki", mode: "retire" })).source_id).toBe(
      "wiki",
    );
    expect((await mcpOk<{ retired_at: unknown }>("get_source", { source_id: "wiki" })).retired_at).not.toBeNull();
    const erased = await mcpOk<{ deleted_entities: number }>("forget_source", { source_id: "crm", mode: "erase" });
    expect(erased.deleted_entities).toBe(1);
    expect(await listed()).toEqual(["wiki"]);
  });
});

describe("MCP bulk tools", () => {
  it("update and delete several entities and relations", async () => {
    await configure({ namespace: "bulk" });
    await mcpOk("insert_facts", {
      facts: {
        entities: [
          { name: "A", type: "T", id: "t:a" },
          { name: "B", type: "T", id: "t:b" },
        ],
        relations: [{ id: "relation:ab", from_entity: "t:a", type: "KNOWS", to_entity: "t:b" }],
      },
    });
    const updated = await mcpOk<Array<{ aliases: string[] }>>("update_entities", {
      updates: [
        { id: "t:a", aliases: ["Ay"] },
        { id: "t:b", aliases: ["Bee"] },
      ],
    });
    expect(updated.map((e) => e.aliases)).toEqual([["Ay"], ["Bee"]]);
    const relations = await mcpOk<Array<{ properties: Record<string, unknown> }>>("update_relations", {
      updates: [{ id: "relation:ab", set_properties: { since: 2020 } }],
    });
    expect(relations[0]!.properties.since).toBe(2020);
    expect(await mcpOk("delete_relations", { ids: ["relation:ab"] })).toHaveProperty("deleted_relation_versions", 2);
    expect(await mcpOk("delete_entities", { ids: ["t:a", "t:b", "t:zz"] })).toHaveProperty("deleted_entities", 2);
  });
});

describe("MCP hints per session", () => {
  it("sends each code's hint once and the hint of each new warning code", async () => {
    await configure({ namespace: "hints" });
    const session = new Set<string>();
    const call = async (name: string, args: Record<string, unknown>, hinted = session) =>
      (await callTool(name, args, hinted)).result as Record<string, unknown>;
    const schema = { entities: [{ name: "Person" }] };
    const first = await call("insert_facts", { facts: { entities: [{ name: "B", type: "Company" }] }, schema });
    const again = await call("insert_facts", { facts: { entities: [{ name: "C", type: "Company" }] }, schema });
    expect(first.warning_hints).toEqual({ unknown_entity_type: WARNING_HINTS.unknown_entity_type });
    expect(again).not.toHaveProperty("warning_hints");
    const missing = await call("delete_entity", { id: "company:bb" });
    expect(missing.error).toMatch(/; did you mean 'company:b'\?$/);
    expect([missing.tool, missing.hint]).toEqual(["delete_entity", HINTS.not_found]);
    expect(await call("delete_entity", { id: "company:bb" })).not.toHaveProperty("hint");
    expect(await call("list_entities", { limit: "x" })).toHaveProperty("hint", HINTS.invalid_argument);
    expect(await call("list_entities", { limit: "x" })).not.toHaveProperty("hint");
    const other = new Set<string>();
    expect(await call("delete_entity", { id: "company:bb" }, other)).toHaveProperty("hint", HINTS.not_found);
    expect(await call("list_entities", { limit: "x" }, other)).toHaveProperty("hint", HINTS.invalid_argument);
  });

  it("words warning hints for the served profile", async () => {
    await configure({ namespace: uniqueNs("hints-core") });
    const core = mcpWarningHints("core");
    expect(Object.keys(core).sort()).toEqual(Object.keys(WARNING_HINTS).sort());
    const coreCodes = [
      "contradiction",
      "preference_value_changed",
      "entity_merged",
      "duplicate_name",
      "merge_self_loop",
    ];
    for (const code of coreCodes) {
      expect(core[code]).not.toBe(WARNING_HINTS[code]);
      expect(core[code]).toContain("--tools write");
    }
    expect(core.contradiction).not.toContain("supersede");
    expect(core.preference_value_changed).not.toContain("delete_preference");
    for (const tools of ["core", "write", "admin", "all"]) {
      expect(mcpWarningHints(tools).preference_value_changed).toContain("retrieve marks them as a conflict");
    }
    expect(core.entity_merged).not.toContain("unmerge_entity");
    expect(core.merge_self_loop).not.toContain("unmerge_entity");
    expect(core.duplicate_name).not.toContain("merge_entities");
    expect(core.duplicate_name).not.toContain("entities.merge");
    for (const code of ["basic_extraction", "ner_extraction", "caseless_script"]) {
      expect(core[code]).toContain("`facts`");
      expect(core[code]).toContain("`insert_text`");
      expect(core[code]).not.toContain("Configure an LLM");
    }
    expect(core.prompts_ignored).toContain("`facts`");
    expect(core.prompts_ignored).toContain("`insert_text`");
    expect(core.redacted).toContain("--redact false");
    expect(core.redacted).not.toContain("`redact` off");
    const mcpOverrides = [
      "basic_extraction",
      "ner_extraction",
      "caseless_script",
      "prompts_ignored",
      "redacted",
      "relation_reasserted",
      "dropped_off_schema",
      "source_skipped",
      "source_failed",
      "extraction_settings_changed",
      "source_unchanged",
    ];
    for (const profile of ["write", "admin", "all"]) {
      const hints = mcpWarningHints(profile);
      for (const code of ["contradiction", "preference_value_changed", "entity_merged"]) {
        expect(hints[code]).toBe(WARNING_HINTS[code]);
      }
      expect(hints.duplicate_name).not.toBe(WARNING_HINTS.duplicate_name);
      expect(hints.duplicate_name).toContain("`merge_entities`");
      expect(hints.merge_self_loop).not.toBe(WARNING_HINTS.merge_self_loop);
      expect(hints.merge_self_loop).toContain("`unmerge_entity`");
      for (const code of mcpOverrides) {
        expect(hints[code]).toBe(core[code]);
        expect(hints[code]).not.toBe(WARNING_HINTS[code]);
      }
    }
    const { result } = await callTool(
      "insert_text",
      { text: "Ana moved to Porto.", source_id: "note:move" },
      new Set(),
      TOOLS,
      undefined,
      undefined,
      "core",
    );
    expect((result as { warning_hints?: Record<string, string> }).warning_hints?.basic_extraction).toBe(
      core.basic_extraction,
    );
  });

  it("sends core-profile warning hints from a built server", async () => {
    await configure({ namespace: uniqueNs("hints-core"), tools: "core" });
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const server = await buildServer();
    const client = new Client({ name: "hints", version: "0" });
    await server.connect(serverSide);
    await client.connect(clientSide);
    try {
      const core = mcpWarningHints("core");
      const schema = {
        entities: [{ name: "Person" }, { name: "Company" }],
        relations: [{ type: "LIVES_IN", from: { types: ["Person"], max_count: 1 } }],
      };
      const lives = (city: string) => ({
        entities: [
          { type: "Person", name: "Ana" },
          { type: "Company", name: city },
        ],
        relations: [{ from_entity: "person:ana", type: "LIVES_IN", to_entity: `company:${city.toLowerCase()}` }],
      });
      await client.callTool({ name: "insert_facts", arguments: { facts: lives("Berlin"), schema } });
      const moved = await client.callTool({
        name: "insert_facts",
        arguments: { facts: lives("Lisbon"), schema },
      });
      expect((moved.structuredContent as { warning_hints?: Record<string, string> }).warning_hints).toEqual({
        contradiction: core.contradiction,
      });
      const text = await client.callTool({
        name: "insert_text",
        arguments: { text: "Bea moved to Porto.", source_id: "note:move" },
      });
      expect((text.structuredContent as { warning_hints?: Record<string, string> }).warning_hints).toEqual({
        basic_extraction: core.basic_extraction,
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("keeps a separate session for each built server", async () => {
    await configure({ namespace: "hints" });
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const hints: unknown[] = [];
    for (const server of [await buildServer(), await buildServer()]) {
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "hints", version: "0" });
      await server.connect(serverSide);
      await client.connect(clientSide);
      for (let i = 0; i < 2; i++) {
        const res = await client.callTool({ name: "list_entities", arguments: { limit: "x" } });
        hints.push((res.structuredContent as { hint?: string }).hint);
      }
      await client.close();
      await server.close();
    }
    expect(hints).toEqual([HINTS.invalid_argument, undefined, HINTS.invalid_argument, undefined]);
  });
});

describe("MCP tools over Kuzu", () => {
  it("1317 types insert_facts and takes endpoints by type and name", async () => {
    await configure({ namespace: "mcp_1317" });
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const [server, client] = [await buildServer(), new Client({ name: "test", version: "0" })];
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    await client.connect(clientSide);
    type Item = { properties: Record<string, { description?: string; anyOf?: Item[] }>; required?: string[] };
    type Facts = { additionalProperties: boolean; properties: Record<string, { items: Item }> };
    try {
      const tools = Object.fromEntries(
        (await client.listTools()).tools.map((t) => [t.name, t.inputSchema.properties as { facts: Facts }]),
      );
      const facts = tools.insert_facts!.facts;
      expect(tools.upsert_facts!.facts).toEqual(facts);
      expect(facts.additionalProperties).toBe(false);
      const models = {
        entities: EntityInput.out.shape,
        relations: RelationInput.shape,
        preferences: PreferenceInput.shape,
        decisions: DecisionTraceInput.shape,
      };
      for (const [key, shape] of Object.entries(models)) {
        const item = facts.properties[key]!.items;
        expect(Object.keys(item.properties)).toEqual(Object.keys(shape));
        expect(Object.values(item.properties).every((prop) => prop.description)).toBe(true);
      }
      expect(facts.properties.relations!.items.properties.from_entity!.anyOf![1]!.required).toEqual(["type", "name"]);
    } finally {
      await client.close();
    }
    const entities = [
      { type: "Person", name: "Ann" },
      { type: "Company", name: "Acme" },
    ];
    const byName = { from_entity: { type: "Person", name: "Ann" }, type: "WORKS_AT", to_entity: entities[1] };
    await mcpOk("insert_facts", { facts: { entities, relations: [byName] } });
    const listed = await mcpOk<{ items: Array<{ from_entity: string }> }>("list_relations", {});
    expect(listed.items[0]!.from_entity).toBe("person:ann");
    const bare = { from_entity: "Ann", type: "WORKS_AT", to_entity: "Acme" };
    expect((await mcpError("insert_facts", { facts: { relations: [bare] } })).error).toBe(
      "unknown references (relations[0].from_entity='Ann', relations[0].to_entity='Acme'); entity references must " +
        "be entity ids ('type:name') or {type, name} objects naming an entity in these facts or already in the graph, " +
        "and placeholders stores a placeholder for each missing entity instead",
    );
  });

  it("1777 gives insert_text the insert_facts schema for facts", async () => {
    await configure({ namespace: "mcp_1777" });
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const [server, client] = [await buildServer(), new Client({ name: "test", version: "0" })];
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    await client.connect(clientSide);
    try {
      const tools = Object.fromEntries(
        (await client.listTools()).tools.map((t) => [t.name, t.inputSchema.properties as { facts: unknown }]),
      );
      expect(tools.insert_text!.facts).toEqual({
        description: expect.any(String),
        anyOf: [tools.insert_facts!.facts, { type: "null" }],
      });
    } finally {
      await client.close();
    }
  });

  it("ranks entities with search", async () => {
    await configure({ namespace: "mcp_search" });
    const entities = [
      { id: "function:billing.chargecard", type: "Function", name: "chargeCard" },
      { id: "function:billing.charge_card", type: "Function", name: "charge_card" },
    ];
    await mcpOk("insert_facts", { facts: { entities } });
    const found = await mcpOk<{ hits: Array<{ id: string }> }>("search", {
      query: "chargeCard",
      kinds: ["entity"],
      k: 1,
    });
    expect(found.hits.map((h) => h.id)).toEqual(["function:billing.chargecard"]);
  });

  it("names SQLite with the stores that roll a failed insert_facts batch back", () => {
    expect(mcpTool("insert_facts").description).toContain("atomic on transactional backends (SQLite, Neo4j, Memgraph)");
  });

  it("skips a decision in search, and the search description points to retrieve", async () => {
    await configure({ namespace: "mcp_search_decision" });
    await mcpOk("insert_facts", { facts: { decisions: [{ title: "Use Postgres for billing" }] } });
    expect((await mcpOk<{ hits: unknown[] }>("search", { query: "billing" })).hits).toEqual([]);
    const description = mcpTool("search").description;
    expect(description).toContain("Decisions, preferences, and relations are not hits");
    expect(description).toContain("no hits does not mean the graph holds nothing on the topic: call retrieve for them");
  });

  it("merges two stored entities with merge_entities and lists the manual record", async () => {
    await configure({ namespace: "mcp_merge" });
    const entities = [
      { type: "Company", name: "Acme" },
      { type: "Company", name: "Acme Widgets" },
    ];
    await mcpOk("insert_facts", { facts: { entities }, resolver: "exact" });
    const res = await mcpOk<{ merges: Array<{ id: string; reason: string }> }>("merge_entities", {
      survivor_id: "company:acme",
      absorbed_id: "company:acme-widgets",
    });
    expect(res.merges.map((m) => m.reason)).toEqual(["manual"]);
    const merges = await mcpOk<{ items: Array<{ id: string }> }>("entity_merges", { id: "company:acme" });
    expect(merges.items.map((m) => m.id)).toEqual([res.merges[0]!.id]);
  });

  it("previews merge_entities and retype_entity with dry_run and keeps a merge note and actor", async () => {
    await configure({ namespace: "mcp_merge_dry" });
    const entities = [
      { type: "Company", name: "Acme" },
      { type: "Company", name: "Acme Widgets" },
    ];
    await mcpOk("insert_facts", { facts: { entities }, resolver: "exact" });
    const pair = { survivor_id: "company:acme", absorbed_id: "company:acme-widgets" };
    await mcpOk("merge_entities", { ...pair, dry_run: true });
    const moved = await mcpOk<{ entity: { id: string } }>("retype_entity", {
      id: "company:acme-widgets",
      type: "Firm",
      dry_run: true,
    });
    expect(moved.entity.id).toBe("firm:acme-widgets");
    expect((await mcpOk<{ items: unknown[] }>("entity_merges", { id: "company:acme" })).items).toEqual([]);
    await mcpOk("merge_entities", { ...pair, note: "dup", actor: "ops" });
    const merges = await mcpOk<{ items: Array<{ note: string; actor: string }> }>("entity_merges", {
      id: "company:acme",
    });
    expect(merges.items.map((m) => [m.note, m.actor])).toEqual([["dup", "ops"]]);
  });

  it("maps event_time on every write tool, dates facts inserts, and clears decision and preference fields", async () => {
    await configure();
    const keys = (name: string) => Object.keys(mcpTool(name).input).sort();
    expect(keys("insert_text")).toEqual(
      "chunking contradiction event_time facts force full_result instructions metadata prompts replace_source resolver restate schema schema_mode source_id text".split(
        " ",
      ),
    );
    const dated = "insert_facts create_relation update_relation create_preference update_preference create_decision";
    for (const name of [...dated.split(" "), "update_decision"]) expect(keys(name), name).toContain("event_time");
    const inserted = await mcpOk<{ relations: string[] }>("insert_facts", {
      facts: A_KNOWS_B,
      event_time: "2020-05-01",
    });
    const stored = await mcpOk("get_relation", { id: inserted.relations[0]! });
    expect(stored.event_time).toBe("2020-05-01T00:00:00Z");
    const at = { event_time: "2020-01-02T03:04:05+00:00" };
    const rel = await mcpOk("create_relation", { from_entity: "t:b", type: "WORKS_AT", to_entity: "t:a", ...at });
    expect(rel.event_time).toMatch(/^2020-01-02T03:04:05/);
    const updated = await mcpOk("update_relation", { id: rel.id, set_properties: { w: 1 }, event_time: "2021-01-01" });
    expect(updated.event_time).toMatch(/^2021-01-01/);
    const corrected = await mcpOk<{ relation: { event_time: string }; changed: string[] }>("correct_relation", {
      id: rel.id,
      event_time: "2021-06-01",
    });
    expect([corrected.relation.event_time, corrected.changed]).toEqual(["2021-06-01T00:00:00Z", []]);
    const prefArgs = { subject_entity: "t:b", key: "employer", value_entity: "t:a", event_time: "2019-05-05" };
    let pref = await mcpOk("create_preference", prefArgs);
    expect(pref.event_time).toMatch(/^2019-05-05/);
    pref = await mcpOk("update_preference", { id: pref.id, strength: 0.5, event_time: "2022-02-02T00:00:00+00:00" });
    expect(pref.event_time).toMatch(/^2022-02-02/);
    const decArgs = { title: "Join Acme", steps: [rel.id], summary: "s", rationale: "r", event_time: "2020-06-01" };
    const dec = await mcpOk("create_decision", decArgs);
    expect(dec.event_time).toMatch(/^2020-06-01/);
    const kept = await mcpOk("update_decision", {
      id: dec.id,
      title: "Join Acme Inc",
      summary: null,
      event_time: null,
    });
    expect([kept.summary, kept.rationale, kept.event_time.slice(0, 10)]).toEqual(["s", "r", "2020-06-01"]);
    const cleared = await mcpOk("update_decision", { id: dec.id, clear: ["summary", "event_time"] });
    expect([cleared.summary, cleared.rationale, cleared.event_time]).toEqual([null, "r", null]);
    expect((await mcpOk<{ steps: unknown[] }>("update_decision", { id: dec.id, steps: [] })).steps).toEqual([]);
    await mcpOk("update_decision", { id: dec.id, steps: [rel.id], rationale: "r2" });
    const emptied = await mcpOk<{ steps: unknown[]; rationale: null }>("update_decision", {
      id: dec.id,
      clear: ["steps", "rationale"],
    });
    expect([emptied.steps, emptied.rationale]).toEqual([[], null]);
    expect(await invalid("update_decision", { id: dec.id, summary: "x", clear: ["summary"] })).toBe(
      "decisions.update cannot both set and clear 'summary'",
    );
    expect(await mcpOk("create_decision", { title: "No steps" })).toMatchObject({ steps: [] });
    const ended = await mcpOk("end_relation", {
      id: rel.id,
      at: "2099-01-01",
      evidence: [{ source_id: "doc:mail", quote: "Ann quit" }],
    });
    expect([ended.invalidated_at, ended.invalidated_by]).toEqual(["2099-01-01T00:00:00Z", null]);
    const endEvidence = await mcpOk<{ items: Array<{ quote: string }> }>("relation_evidence", { id: rel.id });
    expect(endEvidence.items.map((e) => e.quote)).toContain("Ann quit");
    const calls: unknown[] = [];
    const fake = { preferences: { update: async (...args: unknown[]) => calls.push(args) } } as never;
    await mcpTool("update_preference").run(fake, { id: "preference:p", clear: ["strength", "about_entity"] });
    expect(calls).toEqual([["preference:p", { event_time: undefined, clear: ["strength", "about_entity"] }]]);
    expect(mcpTool("update_entity").description).toContain("case or spacing");
    await invalid("create_relation", { from_entity: "t:a", type: "LIKES", to_entity: "t:b", event_time: "not a date" });
    const textArgs = { text: "Jane works at Acme.", source_id: "note", event_time: "2018-01-01", metadata: { k: 1 } };
    const text = await mcpOk("insert_text", textArgs);
    expect(text.source_id).toBe("note");
  });

  it("pages evidence, passes relation evidence and a per-call schema to the library, and checks file settings at startup", async () => {
    await configure({ namespace: "mcp_parity" });
    await mcpOk("insert_facts", { facts: A_KNOWS_B, source_id: "s1" });
    await mcpOk("insert_facts", { facts: A_KNOWS_B, source_id: "s2" });
    expect((await mcpOk("get_entity", { id: "t:a" })).source_count).toBe(2);
    type Page = { items: Array<{ source_id: string; quote: string | null }>; next_cursor: string | null };
    const first = await mcpOk<Page>("entity_evidence", { id: "t:a", limit: 1 });
    const rest = await mcpOk<Page>("entity_evidence", { id: "t:a", limit: 1, cursor: first.next_cursor });
    expect([...first.items, ...rest.items].map((e) => e.source_id).sort()).toEqual(["s1", "s2"]);
    expect(rest.next_cursor).toBeNull();
    const evidence = [{ source_id: "doc-1", quote: "A knows B", confidence: 0.9 }];
    const created = await mcpOk("create_relation", { from_entity: "t:b", type: "LIKES", to_entity: "t:a", evidence });
    expect((await mcpOk<Page>("relation_evidence", { id: created.id })).items[0]!.quote).toBe("A knows B");
    await mcpOk("update_relation", { id: "relation:ab", evidence: [{ source_id: "doc-2" }] });
    const sources = (await mcpOk<Page>("relation_evidence", { id: "relation:ab" })).items.map((e) => e.source_id);
    expect(sources.sort()).toEqual(["doc-2", "s1", "s2"]);
    const schema = { entities: [{ name: "Person" }] };
    const facts = { entities: [{ name: "X", type: "T" }] };
    const message = "entity t:x has unknown type 'T'";
    expect(await mcpError("insert_facts", { facts, schema, schema_mode: "strict" })).toMatchObject({
      error: message,
      violations: [{ code: "unknown_entity_type", message, item: "t:x", property: null, value: "T" }],
    });
    const text = await mcpOk<{ warnings: Array<{ code: string }> }>("insert_text", {
      text: "Ann met Bob.",
      schema,
      schema_mode: "off",
      instructions: { entities: "x" },
    });
    expect(text.warnings.map((w) => w.code)).toContain("prompts_ignored");
    await expect(runStdio({ ...DEFAULT_SETTINGS, store: "kuzu", uri, prompts: "/nonexistent.json" })).rejects.toThrow(
      "cannot read",
    );
  });

  it("starts a strict server without a schema and fails its first tool call with schema_required", async () => {
    const settings = { ...DEFAULT_SETTINGS, store: "kuzu", uri, tools: "all", schema_mode: "strict" } as const;
    checkSettings(settings);
    await configureServer({ ...settings, namespace: uniqueNs("mcp_strict_none") });
    expect(await mcpError("list_entities", {})).toMatchObject({
      error: "schema_mode 'strict' needs a schema",
      code: "schema_required",
    });
  });

  it("validates arguments with the library messages, binds every parameter, and returns null for a missing get", async () => {
    await configure({ namespace: "mcp_strict" });
    await mcpOk("create_entity", { name: "A", type: "T" });
    await mcpOk("create_entity", { name: "B", type: "T" });
    const rel = await mcpOk("create_relation", { from_entity: "t:a", type: "KNOWS", to_entity: "t:b" });
    const pref = await mcpOk("create_preference", { subject_entity: "t:a", key: "likes", value_entity: "t:b" });
    const dec = await mcpOk("create_decision", { title: "D", steps: [rel.id] });
    for (const [name, id] of [
      ["update_entity", "t:a"],
      ["update_relation", rel.id],
      ["update_preference", pref.id],
      ["update_decision", dec.id],
    ] as const) {
      expect(await invalid(name, { id })).toContain("nothing to update");
    }
    expect(await invalid("insert_text", { text: "  " })).toBe("text cannot be empty or whitespace");
    expect(await invalid("list_entities", { limit: 0 })).toBe("invalid arguments: limit: must be >= 1");
    for (const flag of ["no", "false", "0", 0, null]) {
      for (const name of ["maintenance_decay", "maintenance_dedupe_relations"]) {
        expect(await invalid(name, { dry_run: flag })).toContain("dry_run");
      }
      expect(await invalid("maintenance_prune", { min_relevance: 0.5, dry_run: flag })).toContain("dry_run");
      expect(await invalid("list_relations", { include_invalidated: flag })).toContain("include_invalidated");
      expect(await invalid("relation_versions", { id: rel.id, newest_first: flag })).toContain("newest_first");
    }
    expect(await invalid("list_decisions", { status: "bogus" })).toContain("status");
    expect(await invalid("list_preferences", { stance: "bogus" })).toContain("stance");
    expect(await invalid("create_decision", { title: "D", steps: [rel.id], status: "bogus" })).toContain("status");
    expect(await invalid("run_cypher", { query: "RETURN $a AS a, '$b' AS b // $c" })).toBe("missing parameter $a");
    expect(await mcpOk("run_cypher", { query: "RETURN $a AS a", params: { a: 1, b: 2 } })).toMatchObject({
      rows: [{ a: 1 }],
    });
    const prefixed =
      `get_relation delete_relation relation_versions relation_evidence get_preference preference_versions
      delete_preference get_decision delete_decision`.split(/\s+/);
    for (const [name, args] of [
      ...prefixed.map((name) => [name, {}] as const),
      ["update_relation", { set_properties: { a: 1 } }],
      ["update_decision", { title: "x" }],
    ] as const) {
      const kind = /relation|preference|decision/.exec(name)![0];
      expect(await invalid(name, { id: "my-id", ...args })).toContain(`${kind} id must start with '${kind}:'`);
    }
    for (const id of ["x:missing", "relation:missing", "preference:missing", "decision:missing"]) {
      const kind = id.startsWith("x:") ? "entity" : id.split(":")[0];
      expect(await mcpOk(`get_${kind}`, { id })).toBeNull();
    }
  });

  it("checks number arguments and decision steps with the same messages as the Python server", async () => {
    await configure({ namespace: "mcp_numbers" });
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ["list_entities", { limit: "5" }, "limit: expected number"],
      ["list_entities", { limit: true }, "limit: expected number"],
      ["retrieve", { query: "x", depth: "2" }, "depth: expected number"],
      ["check_answerable", { question: "x", depth: false }, "depth: expected number"],
      ["maintenance_decay", { half_life_days: "30" }, "half_life_days: expected number"],
      ["maintenance_prune", { min_relevance: true }, "min_relevance: expected number"],
      [
        "create_preference",
        { subject_entity: "t:a", key: "k", value_entity: "t:b", strength: "0.5" },
        "strength: expected number",
      ],
      ["create_decision", { title: "t", steps: null }, "steps: expected array"],
    ];
    for (const [name, args, message] of cases) {
      expect(await invalid(name, args), name).toBe(`invalid arguments: ${message}`);
    }
    expect((await mcpOk<{ items: unknown[] }>("list_entities", { limit: 5.0 })).items).toEqual([]);
    expect((await mcpOk<{ half_life_days: number }>("maintenance_decay", { half_life_days: 7 })).half_life_days).toBe(
      7,
    );
  });

  it("937: advertises the runtime bounds and enums and rejects arguments outside them like the Python server", async () => {
    await configure({ namespace: "mcp_bounds" });
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ["list_entities", { limit: 5000 }, "limit: must be <= 1000"],
      ["graph_diff", { since: "1d", limit: 0 }, "limit: must be >= 1"],
      ["neighbors", { entity_id: "person:x", depth: 9 }, "depth: must be <= 4"],
      ["check_answerable", { question: "x", depth: 5 }, "depth: must be <= 4"],
      [
        "check_answerable",
        { question: "x", terms: ["🚀".repeat(501)] },
        "terms[0]: string should have at most 500 characters",
      ],
      ["find_path", { from_id: "t:a", to_id: "t:b", direction: "up" }, "direction: expected 'out', 'in' or 'both'"],
      ["retrieve", { query: "x", strategy: "bogus" }, "strategy: expected 'bfs', 'dfs' or 'ppr'"],
      ["retrieve", { query: "x", seeds: "vectors" }, "seeds: expected 'bm25', 'synonyms' or 'embeddings'"],
      [
        "retrieve",
        { query: "x", context_format: "html" },
        "context_format: expected 'prompt', 'compact', 'markdown' or 'json'",
      ],
      ["search", { query: "x", kinds: ["edge"] }, "kinds[0]: expected 'entity' or 'passage'"],
      ["code_impact", { entity_id: "function:a", max_depth: 0 }, "max_depth: must be >= 1"],
      [
        "code_impact",
        { entity_id: "function:a", max_depth: -9007199254740992 },
        "max_depth: must be >= -9007199254740991",
      ],
      ["code_impact", { entity_id: "function:a", max_depth: 1e300 }, "max_depth: must be <= 9007199254740991"],
      ["retrieve", { query: "x", k: -9007199254740992 }, "k: must be >= -9007199254740991"],
      ["retrieve", { query: "x", depth: -9007199254740992 }, "depth: must be >= -9007199254740991"],
      ["neighbors", { entity_id: "person:x", limit: 1e300 }, "limit: must be <= 9007199254740991"],
      ["maintenance_migrate_attributes", { type: "T" }, "action: field required"],
      ["maintenance_rename_type", { old: "A", new: "B", kind: "edge" }, "kind: expected 'entity' or 'relation'"],
      ["maintenance_duplicate_entities", { threshold: 0 }, "threshold: must be > 0"],
      ["maintenance_decay", { half_life_days: 0 }, "half_life_days: must be > 0"],
      ["maintenance_prune", { min_relevance: 2 }, "min_relevance: must be <= 1"],
    ];
    for (const [name, args, message] of cases) {
      const { result } = await callTool(name, args);
      expect(result, name).toMatchObject({ error: `invalid arguments: ${message}`, field: message.split(":")[0] });
    }
    expect(
      (await mcpOk<{ missing?: string[] }>("check_answerable", { question: "x", terms: ["🚀".repeat(500)] })).missing,
    ).toEqual(["🚀".repeat(500)]);
    await mcpOk("create_entity", { name: "A", type: "Person" });
    const view = await mcpOk<{ since: string; events: Array<{ change: string }> }>("graph_diff", {
      since: "1d",
      timeline: true,
    });
    expect(view.since).toMatch(/Z$/);
    expect(view.events.map((e) => e.change)).toEqual(["entity_created"]);
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const [server, client] = [await buildServer(), new Client({ name: "test", version: "0" })];
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    await client.connect(clientSide);
    try {
      type Prop = { minimum?: number; maximum?: number; enum?: string[]; anyOf?: Prop[] };
      const tools = Object.fromEntries(
        (await client.listTools()).tools.map((t) => [t.name, t.inputSchema.properties as Record<string, Prop>]),
      );
      expect([tools.list_entities!.limit!.minimum, tools.list_entities!.limit!.maximum]).toEqual([1, 1000]);
      expect([tools.neighbors!.depth!.minimum, tools.neighbors!.depth!.maximum]).toEqual([1, 4]);
      expect(tools.find_path!.max_depth!.maximum).toBe(4);
      expect(tools.neighbors!.direction!.enum).toEqual(["out", "in", "both"]);
      const strategy = tools.retrieve!.strategy!;
      expect(strategy.enum ?? strategy.anyOf?.[0]?.enum).toEqual(["bfs", "dfs", "ppr"]);
      expect(tools.retrieve!.context_format!.enum).toEqual(["prompt", "compact", "markdown", "json"]);
    } finally {
      await client.close();
    }
  });

  it("names who retired a relation, fails versions of an unknown one, and supersedes from now", async () => {
    await configure({ namespace: "mcp_retired", contradiction: "supersede", schema: SINGLE_EMPLOYER });
    await mcpOk("insert_facts", { facts: ANN_AT_ACME });
    const made = await mcpOk("create_relation", {
      from_entity: "person:ann",
      type: "WORKS_AT",
      to_entity: "company:globex",
    });
    const listed = await mcpOk<{ items: Array<{ id: string }> }>("list_relations", {});
    expect(listed.items.map((r) => r.id)).toEqual([made.id]);
    const { items } = await mcpOk<{ items: Array<{ id: string; invalidated_by: string | null }> }>("list_relations", {
      include_invalidated: true,
    });
    const acme = items.find((r) => r.invalidated_by !== null)!;
    const retired = await mcpError("get_relation", { id: acme.id });
    expect([retired.error_type, (retired as { code?: string }).code]).toEqual([
      "ValidationError",
      "relation_invalidated",
    ]);
    expect(retired.error).toContain(`relation ${acme.id} was invalidated by ${made.id}`);
    for (const name of ["relation_versions", "preference_versions"]) {
      expect((await mcpError(name, { id: `${name.split("_")[0]}:ghost` })).error_type).toBe("NotFoundError");
    }
  });

  it("walks neighbors and finds paths with the library's arguments", async () => {
    await configure({ namespace: "mcp_nav" });
    const relations = ["ab", "bd", "fa"].map((pair) => ({
      id: `relation:${pair}`,
      from_entity: `thing:${pair[0]}`,
      type: "LINKS",
      to_entity: `thing:${pair[1]}`,
    }));
    const entities = [..."abdf"].map((name) => ({ type: "Thing", name }));
    await mcpOk("insert_facts", { facts: { entities, relations } });
    const near = await mcpOk<{ neighbors: Array<{ entity: { id: string } }> }>("neighbors", {
      entity_id: "thing:a",
      depth: 2,
      direction: "in",
    });
    expect(near.neighbors.map((n) => n.entity.id)).toEqual(["thing:f"]);
    const path = await mcpOk<{ steps: Array<{ entity: { id: string } }> }>("find_path", {
      from_id: "thing:f",
      to_id: "thing:d",
      types: ["LINKS"],
      max_depth: 3,
    });
    expect(path.steps.map((s) => s.entity.id)).toEqual(["thing:a", "thing:b", "thing:d"]);
    expect(await mcpOk("find_path", { from_id: "thing:d", to_id: "thing:f", direction: "out" })).toMatchObject({
      found: false,
    });
    expect((await mcpError("neighbors", { entity_id: "thing:zed" })).error_type).toBe("NotFoundError");
    expect((await mcpError("find_path", { from_id: "thing:a", to_id: "thing:b", known_at: "later" })).error).toContain(
      "invalid known_at",
    );
  });

  it("finds entities by name or alias with the library's arguments", async () => {
    await configure({ namespace: "mcp_find" });
    await mcpOk("create_entity", { name: "Ann Lee", type: "Person", aliases: ["Ann"] });
    await mcpOk("create_entity", { name: "Ann", type: "Company" });
    const hits = await mcpOk<Array<{ entity: { id: string }; matched: string }>>("find_entities", {
      name: "ANN",
      type: "person",
    });
    expect(hits.map((m) => [m.entity.id, m.matched])).toEqual([["person:ann-lee", "alias"]]);
    expect(await mcpOk("find_entities", { name: "Anne Lee", fuzzy: true, limit: 1 })).toHaveLength(1);
    await mcpOk("update_entity", { id: "company:ann", external_ids: { crm: "42" } });
    const byId = await mcpOk<Array<{ entity: { id: string } }>>("find_entities", { external_id: { crm: "42" } });
    expect(byId.map((m) => m.entity.id)).toEqual(["company:ann"]);
    expect(await invalid("find_entities", { name: "ann", limit: 0 })).toContain("limit");
  });

  it("lists 58 tools over a transport and reports bad arguments as path: message lines", async () => {
    await configure();
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const server = await buildServer();
    const client = new Client({ name: "test", version: "0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    await client.connect(clientSide);
    try {
      expect(client.getInstructions()).toContain("check_answerable");
      expect(client.getServerCapabilities()).toEqual({ tools: { listChanged: false } });
      const tools = (await client.listTools()).tools;
      expect(tools.map((t) => t.name).sort()).toEqual(TOOL_NAMES);
      expect(TOOLS.map((t) => t.name).sort()).toEqual(TOOL_NAMES);
      const hints = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
      for (const name of ["get_entity", "list_relations", "relation_versions", "entity_evidence", "run_cypher"]) {
        expect(hints[name]).toMatchObject({ readOnlyHint: true });
      }
      for (const name of [
        "delete_entity",
        "maintenance_prune",
        "maintenance_dedupe_relations",
        "maintenance_rename_type",
        "maintenance_migrate_attributes",
      ]) {
        expect(hints[name]).toMatchObject({ destructiveHint: true, idempotentHint: true });
      }
      for (const name of ["merge_entities", "retype_entity"]) {
        expect(hints[name]).toMatchObject({ destructiveHint: true, idempotentHint: false });
      }
      expect(hints.graph_diff).toMatchObject({ readOnlyHint: true });
      expect(hints.retrieve).toMatchObject({ readOnlyHint: true });
      expect(hints.check_answerable).toMatchObject({ readOnlyHint: true });
      expect(hints.suggest_schema).toMatchObject({ readOnlyHint: true });
      expect(hints.check_citations).toMatchObject({ readOnlyHint: true });
      expect(hints.neighbors).toMatchObject({ readOnlyHint: true });
      expect(hints.search).toMatchObject({ readOnlyHint: true });
      expect(hints.find_path).toMatchObject({ readOnlyHint: true });
      expect(hints.create_entity).toMatchObject({ destructiveHint: false, idempotentHint: false });
      expect(hints.insert_facts).toMatchObject({ idempotentHint: true });
      expect(hints.sync_folder).toMatchObject({ destructiveHint: false, idempotentHint: true });
      expect(hints.list_namespaces).toMatchObject({ readOnlyHint: true });
      expect(hints.use_namespace).toMatchObject({ destructiveHint: false, idempotentHint: true });
      expect(hints.insert_text).toMatchObject({ openWorldHint: false, idempotentHint: false });
      const insertText = tools.find((t) => t.name === "insert_text")!.description!;
      expect([insertText.includes("It is not idempotent"), insertText.includes("Idempotent:")]).toEqual([true, false]);
      expect(tools.every((t) => t.annotations?.openWorldHint === false)).toBe(true);
      expect(hints.forget_source).toMatchObject({ destructiveHint: true, idempotentHint: false });
      expect(hints.get_source).toMatchObject({ readOnlyHint: true });
      expect(hints.list_sources).toMatchObject({ readOnlyHint: true });
      for (const [tool, args, message, field, links] of [
        [
          "get_schema",
          { format: "bogus" },
          "invalid arguments: format: expected 'selfgraph', 'neo4j', 'ossie' or 'ogs'",
          { field: "format" },
          errorLinks("invalid_argument"),
        ],
        ["create_entity", { name: "a" }, "invalid arguments: type: field required", { field: "type" }, {}],
        ["list_entitys", {}, "unknown tool 'list_entitys'; did you mean 'list_entities'?", {}, {}],
      ] as const) {
        const res = await client.callTool({ name: tool, arguments: args });
        expect(res.isError).toBe(true);
        expect(res.structuredContent).toEqual({
          error: message,
          error_type: "ValidationError",
          code: "invalid_argument",
          ...field,
          retryable: false,
          ...links,
          tool,
        });
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("defaults maintenance to a dry run without deleted, applies on request, and rejects a bad time", async () => {
    await configure({ namespace: "mcp_maintenance" });
    await mcpOk("create_entity", { name: "A", type: "T", id: "t:a" });
    const soon = new Date(Date.now() + 43_200).toISOString();
    expect(await mcpOk("maintenance_prune", { older_than: soon })).toMatchObject({
      dry_run: true,
      entity_ids: ["t:a"],
    });
    const unscored = await mcpOk("maintenance_prune", { min_relevance: 0.5 });
    expect(unscored).not.toHaveProperty("deleted");
    expect(unscored.note).toBe("no items have a relevance score yet; call maintenance_decay with dry_run false first");
    expect((await mcpError("update_entity", { id: "t:a", type: "Company" })).error).toBe(
      "type is part of the id 't:a'; call retype_entity to change its type",
    );
    const plan = await mcpOk("maintenance_dedupe_relations", {});
    expect(plan).toMatchObject({ dry_run: true });
    expect(plan).not.toHaveProperty("deleted");
    expect(await mcpOk("maintenance_dedupe_relations", { dry_run: false })).toHaveProperty("deleted");
    const decay = await mcpOk<{ entities: Record<string, number> }>("maintenance_decay", { dry_run: true });
    expect(decay.entities["t:a"]).toBeGreaterThan(0);
    await mcpError("maintenance_prune", { older_than: "not a date" });
    expect(await invalid("maintenance_decay", { now: "soon" })).toBe(
      "invalid now: 'soon' is not an ISO 8601 date or time (e.g. 2024-01-02T03:04:05Z) or a relative time (e.g. 7d)",
    );
    expect(await mcpOk("get_entity", { id: "t:a" })).not.toBeNull();
  });

  it("refuses an empty table list in draft_schema_from_tables", async () => {
    await configure({ namespace: uniqueNs("mcp_tables") });
    const failure = (await mcpError("draft_schema_from_tables", { tables: [] })) as Record<string, unknown>;
    expect([failure.error, failure.field, failure.code]).toEqual([
      "tables cannot be empty",
      "tables",
      "invalid_argument",
    ]);
  });

  it("returns the lowest decay scores and counts unless full_result", async () => {
    await configure({ namespace: uniqueNs("mcp_decay") });
    const entities = Array.from({ length: 60 }, (_, i) => ({ type: "Thing", name: `Item ${i}` }));
    await mcpOk("insert_facts", { facts: { entities } });
    type Decay = { entities: Record<string, number>; counts?: Record<string, number>; truncated?: boolean };
    const decay = await mcpOk<Decay>("maintenance_decay", {});
    const scores = Object.values(decay.entities);
    expect([scores.length, decay.counts, decay.truncated]).toEqual([50, { entities: 60, relations: 0 }, true]);
    expect(scores).toEqual([...scores].sort((a, b) => a - b));
    const full = await mcpOk<Decay>("maintenance_decay", { full_result: true });
    expect([Object.keys(full.entities).length, full.counts]).toEqual([60, undefined]);
  });

  it("reads one entity or relation as of a time", async () => {
    await configure({ namespace: "mcp_point_as_of" });
    await mcpOk("insert_facts", { facts: A_KNOWS_B });
    expect(await mcpOk("get_entity", { id: "t:a", as_of: "2000-01-01" })).toBeNull();
    expect((await mcpOk("get_entity", { id: "t:a" })).id).toBe("t:a");
    const [rel] = (await mcpOk<{ items: Array<{ id: string }> }>("list_relations", {})).items;
    expect(await mcpOk("get_relation", { id: rel!.id, as_of: "2000-01-01" })).toBeNull();
  });

  it("takes a resolver on insert and unmerges by id", async () => {
    await configure({ namespace: "mcp_resolution" });
    await mcpOk("insert_facts", { facts: { entities: [{ type: "Person", name: "Robert", aliases: ["Bob"] }] } });
    const res = await mcpOk<{ merges: string[]; warnings: Array<{ code: string }> }>("insert_facts", {
      facts: { entities: [{ type: "Person", name: "Bob" }] },
      resolver: "default",
    });
    expect(res.warnings.map((w) => w.code)).toEqual(["entity_merged"]);
    const merges = await mcpOk<{ items: Array<{ id: string }> }>("entity_merges", { id: "person:robert" });
    expect(merges.items.map((m) => m.id)).toEqual(res.merges);
    const out = await mcpOk<{ entity: { id: string } }>("unmerge_entity", { merge_id: res.merges[0]! });
    expect(out.entity.id).toBe("person:bob");
    const moved = await mcpOk<{ entity: { id: string } }>("retype_entity", { id: "person:bob", type: "City" });
    expect(moved.entity.id).toBe("city:bob");
  });

  it("puts the object in result for the tools that can return null, found or not, as the Python server does", async () => {
    await configure({ namespace: "mcp_395", schema: { entities: [{ name: "T" }] } });
    await mcpOk("insert_facts", { facts: A_KNOWS_B });
    const rel = await mcpOk("create_relation", { from_entity: "t:a", type: "KNOWS", to_entity: "t:b" });
    const pref = await mcpOk("create_preference", { subject_entity: "t:a", key: "likes", value_entity: "t:b" });
    const dec = await mcpOk("create_decision", { title: "Pick", steps: [rel.id] });
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const server = await buildServer();
    const client = new Client({ name: "test", version: "0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    await client.connect(clientSide);
    try {
      const found: Array<[string, Record<string, unknown>, string | null]> = [
        ["get_entity", { id: "t:a" }, "t:a"],
        ["get_relation", { id: rel.id }, rel.id],
        ["get_preference", { id: pref.id }, pref.id],
        ["get_decision", { id: dec.id }, dec.id],
        ["get_schema", {}, null],
        ["get_schema", { format: "neo4j" }, null],
      ];
      for (const [name, args, id] of found) {
        const res = await client.callTool({ name, arguments: args });
        const text = JSON.parse((res.content as Array<{ text: string }>)[0]!.text);
        expect(res.isError, name).toBeFalsy();
        expect(Object.keys(res.structuredContent as object), name).toEqual(["result"]);
        expect(res.structuredContent, name).toEqual({ result: text });
        if (id !== null) expect((text as { id: string }).id, name).toBe(id);
      }
      for (const [name, id] of [
        ["get_entity", "x:missing"],
        ["get_relation", "relation:missing"],
        ["get_preference", "preference:missing"],
        ["get_decision", "decision:missing"],
      ] as const) {
        const res = await client.callTool({ name, arguments: { id } });
        expect(res.structuredContent, name).toEqual({ result: null });
        expect((res.content as Array<{ text: string }>)[0]!.text, name).toBe("null");
      }
      await configure();
      const none = await client.callTool({ name: "get_schema", arguments: {} });
      expect(none.structuredContent).toEqual({ result: null });
      const failed = await client.callTool({ name: "get_entity", arguments: { id: "bad" } });
      expect(failed.isError).toBe(true);
      expect(failed.structuredContent).toMatchObject({ error_type: "ValidationError", tool: "get_entity" });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("sends compact JSON without null or empty fields", async () => {
    await configure({ namespace: uniqueNs("mcp_compact") });
    await mcpOk("insert_facts", { facts: A_KNOWS_B });
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const server = await buildServer();
    const client = new Client({ name: "test", version: "0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    await client.connect(clientSide);
    try {
      const res = await client.callTool({ name: "get_entity", arguments: { id: "t:a" } });
      const text = (res.content as Array<{ text: string }>)[0]!.text;
      for (const part of ["\n", ": ", "null", "[]", "{}"]) expect(text).not.toContain(part);
      expect(res.structuredContent).toEqual({ result: JSON.parse(text) });
      expect(JSON.parse(text)).toMatchObject({ id: "t:a" });
      expect("aliases" in JSON.parse(text)).toBe(false);
      const cypher = await client.callTool({ name: "run_cypher", arguments: { query: "RETURN null AS x" } });
      const rows = JSON.parse((cypher.content as Array<{ text: string }>)[0]!.text).rows;
      expect([(cypher.structuredContent as { rows: unknown }).rows, rows]).toEqual([[{ x: null }], [{ x: null }]]);
    } finally {
      await client.close();
      await server.close();
    }
    const value = { a: null, b: [], c: {}, d: { e: null, f: [{}] }, g: [null, 0, false, ""], h: { i: {} } };
    expect(compact(value)).toEqual({ d: { f: [{}] }, g: [null, 0, false, ""] });
  });

  it("serves the schema through get_schema in either format, and null without one", async () => {
    const schema = {
      entities: [{ name: "Person" }, { name: "Company" }],
      relations: [{ type: "WORKS_AT", from: { types: ["Person"] }, to: { types: ["Company"] } }],
    };
    await configure({ schema });
    expect(await mcpOk("get_schema", {})).toMatchObject(schema);
    expect(await mcpOk("get_schema", { format: "neo4j" })).toEqual(toNeo4jOntology(schema));
    await configure();
    expect(await mcpOk("get_schema", {})).toBeNull();
  });
});

it("wraps an unexpected tool error as a coded, credential-masked internal error", async () => {
  const baseUrl = "https://proxy:llm-secret@llm.example/v1";
  await configure({ namespace: "mcp_internal", llm_base_url: baseUrl });
  const tool = {
    name: "insert_facts",
    input: {},
    run: () => {
      throw new Error(`driver blew up talking to ${baseUrl}`);
    },
  };
  const { result, isError } = await callTool(tool as never, {});
  const error = result as { error: string; error_type: string; code: string };
  expect(isError).toBe(true);
  expect(error.error_type).toBe("InternalError");
  expect(error.code).toBe("internal_error");
  expect(error.error).not.toContain("llm-secret");
  expect(error.error).toContain("https://***@llm.example/v1");
});

it("rejects proto keys before MCP argument parsing drops them", async () => {
  await configure({ namespace: "proto_rejection" });
  for (const [name, args] of [
    ["create_entity", { name: "Ann", type: "Person", properties: JSON.parse('{"__proto__":"x"}') }],
    ["create_entity", { name: "Ann", type: "Person", external_ids: JSON.parse('{"__proto__":"x"}') }],
    [
      "insert_facts",
      {
        facts: {
          entities: [{ name: "Ann", type: "Person", properties: JSON.parse('{"nested":[{"__proto__":"x"}]}') }],
        },
      },
    ],
  ] as const) {
    expect(await callTool(name, args)).toEqual({
      isError: true,
      result: expect.objectContaining({
        error: "property and external id keys cannot be '__proto__'",
        error_type: "ValidationError",
        code: "invalid_argument",
      }),
    });
  }
});
it("keeps namespace selection independent across connected clients", async () => {
  const base = uniqueNs("mcp_session_base");
  await configure({ namespace: base });
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const clients = [];
  const servers = [];
  try {
    for (let i = 0; i < 2; i++) {
      const server = await buildServer();
      servers.push(server);
      const client = new Client({ name: `namespace-${i}`, version: "0" });
      clients.push(client);
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await server.connect(serverSide);
      await client.connect(clientSide);
    }
    const namespaces = [uniqueNs("mcp_session_first"), uniqueNs("mcp_session_second")];
    for (const [i, client] of clients.entries()) {
      const switched = await client.callTool({ name: "use_namespace", arguments: { namespace: namespaces[i] } });
      expect(switched.isError).not.toBe(true);
      await client.callTool({
        name: "insert_facts",
        arguments: { facts: { entities: [{ type: "T", name: `n${i}` }] } },
      });
    }
    for (const [i, client] of clients.entries()) {
      const listed = await client.callTool({ name: "list_namespaces", arguments: {} });
      expect(listed.structuredContent).toHaveProperty("active", namespaces[i]);
      const own = await client.callTool({ name: "get_entity", arguments: { id: `t:n${i}` } });
      expect(own.structuredContent).toHaveProperty("result.id", `t:n${i}`);
      const other = await client.callTool({ name: "get_entity", arguments: { id: `t:n${1 - i}` } });
      expect(other.structuredContent).toEqual({ result: null });
    }
    expect((await callTool("list_namespaces")).result).toHaveProperty("active", base);
  } finally {
    for (const client of clients) await client.close();
    for (const server of servers) await server.close();
  }
});
