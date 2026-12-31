import { spawnSync } from "node:child_process";
import {
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { beforeAll, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import { copyGraph } from "../src/copyGraph.js";

import { migrate as copyStores, KuzuStore, relationId, SelfGraph, SQLiteStore, ValidationError } from "../src/index.js";
import {
  L_CHUNK,
  L_EMBEDDING,
  L_ENTITY,
  L_EVIDENCE,
  L_MERGE,
  L_MERGE_ENTRY,
  L_PROFILE,
  L_SCHEDULE,
  L_SCHEMA,
  L_SOURCE,
  L_SOURCE_VERSION,
  L_STEP,
  L_TOMBSTONE,
  L_TRACE,
  LABELS,
} from "../src/labels.js";
import { storeEmbeddings } from "../src/ops.js";
import { toJsonable } from "../src/output.js";
import type { GraphPrimitives } from "../src/protocols.js";
import { defaultStorePath } from "../src/runtime.js";
import {
  ImportReceipt,
  migrationReceipt,
  type SnapshotEdge,
  type SnapshotEnd,
  type SnapshotNode,
  type SnapshotRow,
  snapshotRows,
} from "../src/snapshot.js";
import {
  buildCli,
  cliError,
  forEachStore,
  freshGraphs,
  runCli,
  SINGLE_EMPLOYER,
  type StoreSpec,
  tempDir,
  worksAt,
} from "./helpers.js";

const sqlite = process.getBuiltinModule?.("node:sqlite");
const END = { kind: "end", nodes: 0, edges: 0 };
const CUT =
  "snapshot has no end row with kind 'end' and its node and edge counts, so it may be cut off; nothing was written";

const stated = (person: string, value: string, ...titles: string[]) => {
  const [subject_entity, value_entity] = [`person:${person.toLowerCase()}`, `tool:${value.toLowerCase()}`];
  return {
    entities: [
      { type: "Person", name: person },
      { type: "Tool", name: value },
    ],
    preferences: [{ subject_entity, stance: "preference" as const, key: "editor", value_entity }],
    decisions: titles.map((title) => ({ title, actor_entity: subject_entity })),
  };
};

/**
 * Rewrite stored values in place to other forms that reads accept.
 *
 * @param rows (SnapshotRow[]): the snapshot rows.
 */
function convertValues(rows: SnapshotRow[]): void {
  for (const { props } of rows.slice(1, -1) as SnapshotNode[]) {
    for (const key of ["index", "seq", "revision"]) if (key in props) props[key] = String(props[key]);
    if ("survivor_id" in props) props.confidence = String(props.confidence);
    if ("target_id" in props && "quote" in props) props.end_offset = 2 ** 53;
    for (const key of ["properties_json", "matched_json"]) {
      if (key in props) props[key] = JSON.parse(props[key] as string);
    }
  }
}

vi.mock("../src/stores/localHydradb.js", async (importOriginal) => {
  const { SQLiteStore } = await import("../src/stores/sqlite.js");
  class LocalHydraDBStore extends SQLiteStore {
    readonly port = 7687;
    readonly folder: string;
    constructor(folder: string) {
      super(join(folder, "node.sqlite"));
      this.folder = folder;
    }
  }
  return { ...(await importOriginal<object>()), LocalHydraDBStore };
});
const asked = vi.hoisted(() => ({ answer: "", prompts: [] as string[] }));
vi.mock("node:readline/promises", () => ({
  createInterface: () => ({
    question: async (prompt: string) => {
      asked.prompts.push(prompt);
      return asked.answer;
    },
    close: () => {},
  }),
}));
const ANN_ACME = relationId("person:ann", "WORKS_AT", "company:acme");
const ANN_GLOBEX = relationId("person:ann", "WORKS_AT", "company:globex");
const ANN = { type: "Person", name: "Ann" };
const ACME = { type: "Company", name: "Acme" };

async function instant(): Promise<Date> {
  await new Promise((r) => setTimeout(r, 10));
  const stamp = new Date();
  await new Promise((r) => setTimeout(r, 10));
  return stamp;
}

/**
 * Fill a graph with a source passage, a retired relation version, and a merge, then take a time after all of it.
 *
 * @param g (SelfGraph): the graph.
 * @return (Promise<Date>): a time after every write.
 */
async function fill(g: SelfGraph): Promise<Date> {
  const facts = { entities: [ANN, ACME], relations: [worksAt("person:ann", "company:acme", 2020)] };
  await g.insert.text("Ann works at Acme since 2020.", { source_id: "cv", facts });
  const more = [
    { type: "Company", name: "Globex" },
    { type: "Person", name: "Annie" },
  ];
  await g.insert.facts({ entities: more, relations: [worksAt("person:ann", "company:globex", 2021)] });
  await g.entities.merge("person:ann", "person:annie");
  return instant();
}

/**
 * Read what a restore must keep: search hits, as_of and known_at reads, relation versions, and merges.
 *
 * @param g (SelfGraph): the graph.
 * @param held (Date): a time after the original writes.
 * @return (Promise<Record<string, unknown>>): the reads.
 */
async function view(g: SelfGraph, held: Date): Promise<Record<string, unknown>> {
  const ids = async (at: { as_of?: Date; known_at?: Date }) =>
    (await g.retrieve("Ann", at)).subgraph.relations.map((r) => r.id).sort();
  return {
    hits: (await g.search("Ann Acme")).hits.map((hit) => [hit.kind, hit.id]),
    as_of: await ids({ as_of: new Date("2020-06-01T00:00:00Z") }),
    known_at: await ids({ known_at: held }),
    versions: toJsonable(await g.relations.versions(ANN_ACME)),
    merges: toJsonable((await g.entities.merges("person:ann")).items),
  };
}

/**
 * Count the nodes of each label and the edges of each label pair the store holds for the graph's namespace.
 *
 * @param g (SelfGraph): the graph.
 * @return (Promise<Record<string, number>>): the nonzero counts by label or label pair.
 */
async function stored(g: SelfGraph): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const label of LABELS) counts[label] = await g.store.countNodesInNs(g.namespace, label);
  for (const [a, b, , n] of await g.store.countEdgeVersionsInNs(g.namespace)) {
    counts[`${a}->${b}`] = (counts[`${a}->${b}`] ?? 0) + n;
  }
  return Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0));
}

function suite(spec: StoreSpec) {
  const open = freshGraphs(spec, "snapshot");
  const employer = () => open({ schema: SINGLE_EMPLOYER, contradiction: "supersede" });

  it("restores sources, passages, versions, merges, and timestamps", async () => {
    const g = employer();
    const held = await fill(g);
    const rows = await g.exportSnapshot({ allow_inconsistent: true });
    const back = employer();
    expect(await back.importSnapshot(rows)).toEqual({ nodes: rows.length - 7, edges: 4 });
    const again = await back.exportSnapshot({ allow_inconsistent: true });
    expect(again[0]).toEqual({ kind: "snapshot", version: 1, namespace: back.namespace });
    expect(again.slice(1)).toEqual(rows.slice(1));
    const seen = await view(back, held);
    expect(seen).toEqual(await view(g, held));
    const version = (await g.relations.evidence(ANN_ACME)).items[0]!.source_version;
    expect(seen.hits).toContainEqual(["passage", `${version}:chunk:0`]);
    expect([seen.as_of, seen.known_at]).toEqual([[ANN_ACME], [ANN_GLOBEX]]);
    const retired = (await back.relations.versions(ANN_ACME)).map((v) => v.invalidated_at?.toISOString());
    expect(retired).toEqual(["2021-01-01T00:00:00.000Z"]);
  });

  it("needs an empty namespace and valid rows", async () => {
    const g = employer();
    await fill(g);
    const rows = await g.exportSnapshot({ allow_inconsistent: true });
    const err = await g.importSnapshot(rows).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect([(err as ValidationError).code, (err as ValidationError).field]).toEqual(["invalid_argument", "namespace"]);
    expect((err as Error).message).toBe(
      `cannot import a snapshot into namespace '${g.namespace}': it already holds data; import into another namespace ` +
        "(--namespace in the CLI), pass replace to swap its data (--replace), or drop it with drop-namespace first",
    );
    const bad: [unknown, string][] = [
      [{ rows }, "snapshot must be a list of rows, got object"],
      [[], "snapshot is empty; it starts with a header row with kind 'snapshot' and version 1"],
      [[END], "snapshot row 0 is not a header; a snapshot starts with a row with kind 'snapshot' and version 1"],
      [[{ ...rows[0], version: 2 }], "snapshot version 2 is not supported; this release reads version 1"],
      [
        [rows[0], { ...rows[1], label: "Nope" }, { ...END, nodes: 1 }],
        "snapshot row 1 is not a valid node or edge row",
      ],
      [
        [rows[0], { ...rows.at(-2), from_id: null }, { ...END, edges: 1 }],
        "snapshot row 1 is not a valid node or edge row",
      ],
      [[rows[0], { ...END, nodes: true }], CUT],
      [
        [rows[0], rows[1], rows[1], { ...END, nodes: 2 }],
        `snapshot row 2 repeats the ${(rows[1] as SnapshotNode).label} node '${(rows[1] as SnapshotNode).props.id}'`,
      ],
    ];
    for (const [given, message] of bad) {
      const thrown = await employer()
        .importSnapshot(given as Record<string, unknown>[])
        .catch((e: unknown) => e);
      expect([(thrown as Error).message, (thrown as ValidationError).field]).toEqual([message, "snapshot"]);
    }
  });

  it("replaces the namespace data with replace after checking the rows", async () => {
    const g = employer();
    await fill(g);
    const rows = await g.exportSnapshot({ allow_inconsistent: true });
    await g.entities.create("Extra", "Person");
    const twice = [rows[0], rows[1], rows[1], { ...END, nodes: 2 }] as Record<string, unknown>[];
    await expect(g.importSnapshot(twice, { replace: true })).rejects.toThrow("snapshot row 2 repeats");
    expect(await g.entities.get("person:extra")).not.toBeNull();
    expect((await g.importSnapshot(rows, { replace: true })).edges).toBe(4);
    expect(await g.entities.get("person:extra")).toBeNull();
    const data = (all: SnapshotRow[]) => all.filter((row) => row.kind !== "node" || row.label !== L_SCHEMA);
    expect(data(await g.exportSnapshot({ allow_inconsistent: true }))).toEqual(data(rows));
  });

  it.runIf(spec.transactional)("keeps the old data when a replace fails to restore", async () => {
    const g = employer();
    await fill(g);
    const rows = await g.exportSnapshot({ allow_inconsistent: true });
    const real = g.store.transaction.bind(g.store);
    const fail = async () => {
      throw new ValidationError("restore failed");
    };
    const cut = vi.spyOn(g.store, "transaction").mockImplementation(((fn: (tx: GraphPrimitives) => Promise<unknown>) =>
      real((tx) =>
        fn(
          new Proxy(tx, {
            get: (target, key) => {
              if (key === "upsertNodes") return fail;
              const value = Reflect.get(target, key);
              return typeof value === "function" ? value.bind(target) : value;
            },
          }),
        ),
      )) as typeof g.store.transaction);
    try {
      await expect(g.importSnapshot(rows, { replace: true })).rejects.toThrow("restore failed");
    } finally {
      cut.mockRestore();
    }
    expect(await g.exportSnapshot({ allow_inconsistent: true })).toEqual(rows);
  });

  it("counts what each namespace holds by kind", async () => {
    const a = open();
    const b = employer();
    await a.insert.text("plain words only", { source_id: "note" });
    await fill(b);
    const listed = new Map((await a.namespaces()).map(({ namespace, ...counts }) => [namespace, counts]));
    const none = {
      entities: 0,
      relations: 0,
      relation_history: 0,
      preferences: 0,
      preference_history: 0,
      decisions: 0,
    };
    expect(listed.get(a.namespace)).toEqual({ ...none, sources: 1, passages: 1 });
    expect(listed.get(b.namespace)).toMatchObject({ relations: 1, relation_history: 1, sources: 1, passages: 1 });
  });

  it("drops a populated namespace and leaves the others", async () => {
    const g = employer();
    const kept = employer();
    const since = await fill(g);
    await fill(kept);
    await g.entities.delete("company:globex");
    const held = await stored(g);
    const labels = [L_ENTITY, L_SOURCE, L_SOURCE_VERSION, L_CHUNK, L_EVIDENCE, L_MERGE, L_TOMBSTONE, L_SCHEMA];
    for (const key of [...labels, `${L_ENTITY}->${L_ENTITY}`]) expect(held).toHaveProperty([key]);
    expect((await g.diff(since)).entities_deleted).not.toEqual([]);
    const other = [await kept.exportSnapshot({ allow_inconsistent: true }), await stored(kept)];
    const rows = await g.exportSnapshot({ allow_inconsistent: true });
    const nodes = rows.filter((row) => row.kind === "node").length;
    expect((await g.dropNamespace()).nodes).toBe(nodes);
    expect(await stored(g)).toEqual({});
    expect((await g.exportSnapshot({ allow_inconsistent: true })).slice(1)).toEqual([END]);
    expect((await g.diff(since)).entities_deleted).toEqual([]);
    expect([await kept.exportSnapshot({ allow_inconsistent: true }), await stored(kept)]).toEqual(other);
    const listed = (await g.namespaces()).map((n) => n.namespace);
    expect(listed.filter((ns) => ns === g.namespace || ns === kept.namespace)).toEqual([kept.namespace]);
    await g.importSnapshot(rows);
    expect(await g.exportSnapshot({ allow_inconsistent: true })).toEqual(rows);
    expect((await g.dropNamespace()).nodes).toBe(nodes);
    await g.insert.facts({ entities: [ANN, ACME] });
    const { WriteGeneration: tokens, EntityKey: _, ...after } = await stored(g);
    expect(tokens).toBeGreaterThanOrEqual(1);
    expect(after).toEqual({ [L_ENTITY]: 2, [L_SCHEMA]: 1 });
  });

  it("counts each kind a drop deletes with dry_run and writes nothing", async () => {
    const g = employer();
    await fill(g);
    await g.entities.delete("company:globex");
    const pref = await g.preferences.create("person:ann", "employer", "company:acme");
    await g.preferences.update(pref.id, { strength: 0.5 });
    await g.decisions.create("Pick Acme", { outcome_entity: "company:acme" });
    const held = await stored(g);
    const counts = {
      namespace: g.namespace,
      nodes: Object.entries(held)
        .filter(([key]) => !key.includes("->") && !["WriteGeneration", "EdgeKey", "EntityKey"].includes(key))
        .reduce((n, [, c]) => n + c, 0),
      entities: held[L_ENTITY],
      relations: 1,
      relation_history: (held[`${L_ENTITY}->${L_ENTITY}`] ?? 0) - 1,
      preferences: 1,
      preference_history: 1,
      decisions: 1,
      sources: held[L_SOURCE],
      source_versions: held[L_SOURCE_VERSION],
      passages: held[L_CHUNK],
      tombstones: held[L_TOMBSTONE],
      has_schema: true,
    };
    const other = new SelfGraph(g.store, { namespace: `${g.namespace}_other` });
    await other.insert.facts({ entities: [ANN, ACME], relations: [worksAt("person:ann", "company:acme")] });
    const nodes = vi.spyOn(g.store, "countNodesByNs");
    const edges = vi.spyOn(g.store, "countEdgesByNs");
    const preview = await g.dropNamespace({ dry_run: true, confirm: g.namespace });
    expect(nodes).not.toHaveBeenCalled();
    expect(edges).not.toHaveBeenCalled();
    nodes.mockRestore();
    edges.mockRestore();
    expect(preview).toEqual({ ...counts, dry_run: true });
    expect(await stored(g)).toEqual(held);
    expect(await g.dropNamespace()).toEqual({ ...preview, dry_run: false });
    expect((await other.dropNamespace()).relations).toBe(1);
    expect(await stored(g)).toEqual({});
  });

  it("refuses a confirm that is not the active namespace and unknown options", async () => {
    const g = employer();
    await g.insert.facts({ entities: [ANN, ACME] });
    const held = await stored(g);
    for (const options of [{ confirm: "other" }, { dry_run: true, confirm: "other" }]) {
      const thrown = (await g.dropNamespace(options).catch((e: unknown) => e)) as ValidationError;
      expect([thrown.message, thrown.code, thrown.field]).toEqual([
        `confirm 'other' does not match the active namespace '${g.namespace}'; nothing was dropped`,
        "invalid_argument",
        "confirm",
      ]);
    }
    const bad: [unknown, string][] = [
      [
        { dry_runn: true },
        "unknown option 'dry_runn' for drop_namespace; did you mean 'dry_run'? (valid options: dry_run, confirm)",
      ],
      [{ dry_run: "yes" }, "dry_run must be a boolean, got string"],
      [{ confirm: 1 }, "confirm must be a string, got number"],
      [{ dry_run: null }, "dry_run must be a boolean, got null"],
      ["other", "drop_namespace options must be an object, got string"],
      [true, "drop_namespace options must be an object, got boolean"],
    ];
    for (const [options, message] of bad) {
      await expect(g.dropNamespace(options as { dry_run?: boolean })).rejects.toThrow(message);
    }
    expect(await stored(g)).toEqual(held);
  });

  it("lets a strict graph without a schema take the one in the snapshot", async () => {
    const g = employer();
    await fill(g);
    const rows = await g.exportSnapshot({ allow_inconsistent: true });
    const strict = open({ schema_mode: "strict" });
    const bare = rows.filter((row) => !("label" in row && row.label === L_SCHEMA));
    const end = bare.at(-1) as SnapshotEnd;
    bare[bare.length - 1] = { ...end, nodes: end.nodes - 1 };
    await expect(strict.importSnapshot(bare)).rejects.toMatchObject({ code: "schema_required" });
    const at = rows.findIndex((row) => row.kind === "node" && row.label === L_SCHEMA);
    const held = rows[at] as SnapshotNode;
    for (const props of [{ id: L_SCHEMA }, { ...held.props, schema_json: null }, { ...held.props, id: "other" }]) {
      const given = strict.importSnapshot(rows.with(at, { ...held, props }));
      await expect(given).rejects.toMatchObject({ code: "schema_required" });
    }
    const plain = new SelfGraph(strict.store, { namespace: strict.namespace });
    expect((await plain.exportSnapshot({ allow_inconsistent: true })).slice(1)).toEqual([END]);
    await strict.importSnapshot(rows);
    expect(strict.schema).toEqual(g.schema);
    const off = strict.insert.facts({ entities: [{ type: "Planet", name: "Mars" }] });
    await expect(off).rejects.toMatchObject({ code: "schema_violation" });
  });

  it("refuses a schema a read would reject before writing", async () => {
    const g = employer();
    await fill(g);
    const rows = await g.exportSnapshot({ allow_inconsistent: true });
    const at = rows.findIndex((row) => row.kind === "node" && row.label === L_SCHEMA);
    const back = open();
    for (const schema_json of ["{", "[]", '{"entities": 5}']) {
      const bad = rows.with(at, { ...(rows[at] as SnapshotNode), props: { id: L_SCHEMA, schema_json } });
      await expect(back.importSnapshot(bad)).rejects.toMatchObject({
        message: `snapshot row ${at} holds a malformed GraphSchema node 'GraphSchema' that reads would reject; nothing was written`,
        code: "invalid_argument",
        field: "snapshot",
      });
    }
    expect((await back.exportSnapshot({ allow_inconsistent: true })).slice(1)).toEqual([END]);
  });

  it("stores its schema again after another graph drops the namespace", async () => {
    const g = employer();
    await g.insert.facts({ entities: [ANN, ACME] });
    await new SelfGraph(g.store, { namespace: g.namespace }).dropNamespace();
    await g.insert.facts({ entities: [ANN, ACME] });
    const later = new SelfGraph(g.store, { namespace: g.namespace });
    await later.initialize();
    expect(later.schema).toEqual(g.schema);
  });

  it("rejects an edge whose endpoint is not a node row", async () => {
    const g = employer();
    await g.insert.facts({ entities: [ANN, ACME], relations: [worksAt("person:ann", "company:acme", 2020)] });
    const rows = await g.exportSnapshot({ allow_inconsistent: true });
    const end = rows.at(-1) as SnapshotEnd;
    const kept = rows.slice(0, -1).filter((r) => !(r.kind === "node" && r.props.id === "company:acme"));
    kept.push({ ...end, nodes: end.nodes - 1 });
    const edge = kept.findIndex((r) => r.kind === "edge" && r.to_id === "company:acme");
    const thrown = await employer()
      .importSnapshot(kept)
      .catch((e: unknown) => e);
    expect([(thrown as Error).message, (thrown as ValidationError).code, (thrown as ValidationError).field]).toEqual([
      `snapshot row ${edge} is an edge whose to node Entity 'company:acme' is not a node row in the snapshot`,
      "invalid_argument",
      "snapshot",
    ]);
  });

  it("refuses a cut-off snapshot before writing", async () => {
    const g = employer();
    await fill(g);
    const rows = await g.exportSnapshot({ allow_inconsistent: true });
    const back = employer();
    const { nodes, edges } = rows.at(-1) as SnapshotEnd;
    const cut: [SnapshotRow[], string][] = [
      [rows.slice(0, -1), CUT],
      [rows.slice(0, 5), CUT],
      [
        [...rows.slice(0, -3), rows.at(-1)!],
        `snapshot end row counts ${nodes} nodes and ${edges} edges, but the snapshot holds ${nodes} nodes and ${edges - 2} edges, so it may be cut off; nothing was written`,
      ],
    ];
    for (const [given, message] of cut) {
      const thrown = await back.importSnapshot(given).catch((e: unknown) => e);
      const { code, field } = thrown as ValidationError;
      expect([(thrown as Error).message, code, field]).toEqual([message, "invalid_argument", "snapshot"]);
    }
    expect((await back.exportSnapshot({ allow_inconsistent: true })).slice(1)).toEqual([END]);
    expect(await back.importSnapshot(rows)).toEqual({ nodes: nodes - 1, edges });
  });

  it("refuses a row a read would reject before writing", async () => {
    const g = employer();
    await fill(g);
    await g.preferences.create("person:ann", "employer", "company:acme");
    await g.decisions.create("Join Acme", { steps: [ANN_ACME], actor_entity: "person:ann" });
    await g.entities.create("Anna", "Person");
    await g.relations.create("person:anna", "KNOWS", "company:acme", { event_time: "2099-01-01" });
    await g.entities.merge("person:ann", "person:anna");
    await storeEmbeddings(g.store, g.namespace, new Map([["person:ann", ["k", [0.5, 2]]]]));
    const rows = await g.exportSnapshot({ allow_inconsistent: true });
    const back = employer();
    const cases: [string, string, unknown, string | null][] = [
      [L_CHUNK, "text", 123, "a string"],
      [L_CHUNK, "text", null, "a string"],
      [L_CHUNK, "index", "first", "a whole number"],
      [L_CHUNK, "end_offset", "9", "a whole number"],
      [L_ENTITY, "created_at", "yesterday", "an ISO 8601 date or time"],
      [L_ENTITY, "aliases", ["Ann", 5], "a list of strings"],
      [L_ENTITY, "external_ids_json", '{"crm": 5}', "a JSON object of strings"],
      [L_ENTITY, "history_json", [], "the text of a JSON array"],
      [L_EVIDENCE, "values_json", "[]", "a JSON object"],
      [L_EVIDENCE, "confidence", "high", "a number"],
      [L_SOURCE, "source_id", 5, "a string"],
      [L_SOURCE_VERSION, "replaced_at", "soon", "an ISO 8601 date or time"],
      [L_SOURCE_VERSION, "applied_json", "{", "the text of a JSON object"],
      [L_SOURCE_VERSION, "replacements_json", "{}", "a JSON array of objects"],
      [L_MERGE, "note", 5, "a string"],
      [L_MERGE, "matched_json", "[5]", "a JSON array of strings"],
      [L_MERGE, "confidence", "high", "a number"],
      [L_MERGE_ENTRY, "kind", "other", "'source' or 'rewrite'"],
      [L_MERGE_ENTRY, "value_json", '{"kind": "relation"}', "a JSON object with a kind and an id"],
      [L_SCHEDULE, "ids", null, "a JSON object of strings"],
      [L_SOURCE_VERSION, "replacements_json", "[5]", "a JSON array of objects"],
      [L_SOURCE_VERSION, "applied_json", '{"a": NaN}', "the text of a JSON object"],
      [L_MERGE, "undo_json", '{"a": NaN}', "the text of a JSON object"],
      [L_ENTITY, "history_json", "[NaN]", "the text of a JSON array"],
      [L_STEP, "order", null, "a whole number"],
      [L_PROFILE, "subject_entity", 5, "a string"],
      [L_EMBEDDING, "vector", ["a"], "a list of numbers"],
      [L_SCHEDULE, "m209901", "x", "a whole number up to 1000000"],
      [L_SCHEDULE, "m209901", 2 ** 53, "a whole number up to 1000000"],
      [L_MERGE, "rewrite_entries", 1_000_001, "a whole number up to 1000000"],
      [L_MERGE, "source_entries", 2 ** 53, "a whole number up to 1000000"],
      [L_ENTITY, "relevance", Number.NaN, "a finite number"],
      ["WORKS_AT", "relevance", Number.POSITIVE_INFINITY, "a finite number"],
      [L_TRACE, "title", 5, "a string"],
      ["WORKS_AT", "certified_by", 5, "a string"],
      ["PREFERS", "strength", "strong", "a finite number"],
      [L_TRACE, "status", "paused", null],
    ];
    for (const [kind, name, value, holds] of cases) {
      const i = rows.findIndex((r) => ("label" in r && r.label === kind) || ("type" in r && r.type === kind));
      const row = rows[i] as SnapshotNode | SnapshotEdge;
      const what = `${kind} ${row.kind} '${row.props.id}'`;
      const bad = rows.with(i, { ...row, props: { ...row.props, [name]: value } });
      const thrown = await back.importSnapshot(bad).catch((e: unknown) => e);
      const { code, field } = thrown as ValidationError;
      const problem = holds ? `${what} whose ${name} is not ${holds}` : `a malformed ${what} that reads would reject`;
      expect([(thrown as Error).message, code, field]).toEqual([
        `snapshot row ${i} holds ${problem}; nothing was written`,
        "invalid_argument",
        "snapshot",
      ]);
    }
    expect((await back.exportSnapshot({ allow_inconsistent: true })).slice(1)).toEqual([END]);
    expect((await back.importSnapshot(rows)).edges).toBe((rows.at(-1) as SnapshotEnd).edges);
    expect((await back.exportSnapshot({ allow_inconsistent: true })).slice(1)).toEqual(rows.slice(1));
  });

  it.skipIf(!["sqlite", "kuzu"].includes(spec.name))("takes values that reads convert", async () => {
    const g = employer();
    await fill(g);
    await g.entities.create("Anna", "Person");
    await g.entities.merge("person:ann", "person:anna");
    await storeEmbeddings(g.store, g.namespace, new Map([["person:ann", ["k", [null, "1", 2] as number[]]]]));
    const rows = await g.exportSnapshot({ allow_inconsistent: true });
    const back = employer();
    await back.importSnapshot(rows);
    expect((await back.exportSnapshot({ allow_inconsistent: true })).slice(1)).toEqual(rows.slice(1));
    convertValues(rows);
    const converted = employer();
    await converted.importSnapshot(rows);
    const reads = async (graph: SelfGraph) => [
      (await graph.search("Ann Acme")).hits.map((hit) => [hit.kind, hit.id]),
      await graph.relations.versions(ANN_ACME),
      (await graph.entities.merges("person:ann")).items,
    ];
    expect(await reads(converted)).toEqual(await reads(back));
  });
}

await forEachStore("snapshot", suite);

it("keeps real target labels when ids repeat across labels", async () => {
  const nodes: Record<string, { id: string; ns: string }[]> = {
    Profile: [
      { id: "p", ns: "sq" },
      { id: "x", ns: "sq" },
    ],
    Source: [{ id: "x", ns: "sq" }],
  };
  const knows = { type: "KNOWS", from_id: "p", to_id: "x", props: { id: "e1" } };
  const cites = { type: "CITES", from_id: "p", to_id: "x", props: { id: "e2" } };
  const reader = {
    matchNodes: async (_ns: string, label: string, options: { id_gt?: string | null; limit?: number } = {}) =>
      (nodes[label] ?? []).filter((n) => !options.id_gt || n.id > options.id_gt).slice(0, options.limit),
    matchEdges: async (
      _ns: string,
      options: { from_label?: string; to_label?: string | null; skip?: number; limit?: number } = {},
    ) => {
      if (options.from_label !== "Profile") return [];
      const found = options.to_label === "Profile" ? [knows] : options.to_label === "Source" ? [cites] : [knows];
      return found.slice(options.skip ?? 0, (options.skip ?? 0) + (options.limit ?? found.length));
    },
  } as unknown as GraphPrimitives;
  const rows = await snapshotRows(reader, "sq");
  expect(rows.flatMap((row) => (row.kind === "edge" ? [[row.type, row.to_label]] : []))).toEqual([
    ["KNOWS", "Profile"],
    ["CITES", "Source"],
  ]);
});

const dir = tempDir("sg-snapshot-cli-");
const cli = (ns: string, args: string[]) =>
  runCli(["--store", "kuzu", "--uri", join(dir, "cli.kuzu"), "--namespace", ns, ...args], {
    env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined },
  });

const migrate = (args: string[]) =>
  runCli(["migrate", ...args], { env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined } });

beforeAll(buildCli);

it("drop-namespace deletes the active namespace", () => {
  const input = join(dir, "drop.json");
  writeFileSync(input, JSON.stringify({ entities: [ANN, ACME], relations: [worksAt("person:ann", "company:acme")] }));
  expect(cli("dropped", ["insert", "facts", input]).code).toBe(0);
  const lines = (cli("dropped", ["export", "snapshot"]).out as string).trim().split("\n");
  const nodes = lines.filter((line) => JSON.parse(line).kind === "node").length;
  const dry = cli("dropped", ["drop-namespace", "--dry-run"]).out as Record<string, unknown>;
  expect([dry.dry_run, dry.nodes, dry.entities, dry.relations]).toEqual([true, nodes, 2, 1]);
  expect(cli("dropped", ["drop-namespace"])).toEqual({
    code: 2,
    out: "",
    err: cliError(
      "invalid_argument",
      "drop-namespace needs --yes to drop the namespace, or --dry-run to count what it holds",
      "selfgraph drop-namespace",
      "yes",
    ),
  });
  expect(cli("dropped", ["drop-namespace", "--yes", "--confirm", "other"])).toEqual({
    code: 2,
    out: "",
    err: cliError(
      "invalid_argument",
      "confirm 'other' does not match the active namespace 'dropped'; nothing was dropped",
      "selfgraph drop-namespace",
      "confirm",
    ),
  });
  expect(cli("dropped", ["drop-namespace", "--yes", "--confirm", "dropped"]).out).toEqual({ ...dry, dry_run: false });
  const left = (cli("dropped", ["export", "snapshot"]).out as string).trim().split("\n");
  expect(left.map((line) => JSON.parse(line))).toEqual([{ kind: "snapshot", version: 1, namespace: "dropped" }, END]);
});

it.skipIf(sqlite === undefined)("drop-namespace asks for the namespace name on a terminal", async () => {
  const path = join(dir, "tty.sqlite");
  const g = new SelfGraph(new SQLiteStore(path), { namespace: "tty" });
  await g.entities.create("Ann", "Person");
  await g.close();
  const written = (_chunk: unknown, ...rest: unknown[]) => {
    (rest.find((arg) => typeof arg === "function") as (() => void) | undefined)?.();
    return true;
  };
  const out = vi.spyOn(process.stdout, "write").mockImplementation(written);
  const err = vi.spyOn(process.stderr, "write").mockImplementation(written);
  const tty = process.stdin.isTTY;
  process.stdin.isTTY = true;
  const args = ["--store", "sqlite", "--uri", path, "--namespace", "tty", "drop-namespace", "--yes"];
  try {
    asked.answer = "other";
    expect(await main(args)).toBe(2);
    asked.answer = "tty\n";
    expect(await main(args)).toBe(0);
  } finally {
    process.stdin.isTTY = tty;
    out.mockRestore();
    err.mockRestore();
  }
  expect(asked.prompts).toEqual(["type the namespace name to drop 'tty': ", "type the namespace name to drop 'tty': "]);
  const after = new SelfGraph(new SQLiteStore(path), { namespace: "tty" });
  expect(await after.namespaces()).toEqual([]);
  await after.close();
});

it("exports snapshot JSONL that import snapshot restores", () => {
  const input = join(dir, "facts.json");
  writeFileSync(input, JSON.stringify({ entities: [ANN, ACME], relations: [worksAt("person:ann", "company:acme")] }));
  expect(cli("source", ["insert", "facts", input]).code).toBe(0);
  const lines = (cli("source", ["export", "snapshot"]).out as string).trim().split("\n");
  const rows = lines.map((line) => JSON.parse(line));
  expect(rows[0]).toEqual({ kind: "snapshot", version: 1, namespace: "source" });
  const file = join(dir, "graph.jsonl");
  const count = (kind: string) => rows.filter((row) => row.kind === kind).length;
  const counts = { nodes: count("node"), edges: count("edge") };
  expect(cli("source", ["export", "snapshot", file]).out).toEqual({ file, ...counts });
  expect(cli("copy", ["import", "snapshot", file]).out).toEqual({ file, namespace: "copy", ...counts });
  const copied = (cli("copy", ["export", "snapshot"]).out as string).trim().split("\n");
  expect(copied.slice(1)).toEqual(lines.slice(1));
  const cut = join(dir, "cut.jsonl");
  writeFileSync(cut, `${lines.slice(0, 2).join("\n")}\n`);
  const failed = cli("cut", ["import", "snapshot", cut]);
  expect([failed.code, failed.err.split("\n")[0]]).toEqual([2, `error[invalid_argument]: ${CUT}`]);
  expect((cli("cut", ["export", "snapshot"]).out as string).trim().split("\n").length).toBe(2);
});

it("export snapshot keeps a file when the namespace holds nothing, unless --force", () => {
  const file = join(dir, "kept.jsonl");
  writeFileSync(file, "last good backup\n");
  const refused = cli("nothing", ["export", "snapshot", file]);
  expect([refused.code, refused.err.split("\n")[0]]).toEqual([
    2,
    `error[invalid_argument]: cannot write the snapshot to '${file}': namespace 'nothing' holds nothing to export ` +
      "and the file exists; pass --namespace with the namespace to export, or --force to replace the file",
  ]);
  expect(readFileSync(file, "utf8")).toBe("last good backup\n");
  expect(cli("nothing", ["export", "snapshot", file, "--force"]).out).toEqual({ file, nodes: 0, edges: 0 });
});

it("import snapshot --replace restores into a namespace that holds data", () => {
  const input = join(dir, "swap.json");
  writeFileSync(input, JSON.stringify({ entities: [ANN, ACME] }));
  expect(cli("swap", ["insert", "facts", input]).code).toBe(0);
  const file = join(dir, "swap.jsonl");
  const exported = cli("swap", ["export", "snapshot", file]).out;
  writeFileSync(input, JSON.stringify({ entities: [{ type: "Person", name: "Extra" }] }));
  expect(cli("swap", ["insert", "facts", input]).code).toBe(0);
  expect(cli("swap", ["import", "snapshot", file, "--replace"]).out).toEqual({
    ...(exported as object),
    namespace: "swap",
  });
  const after = join(dir, "after.jsonl");
  expect(cli("swap", ["export", "snapshot", after]).out).toEqual({ ...(exported as object), file: after });
});

it.skipIf(sqlite === undefined)("migrate copies every namespace of one store into another", async () => {
  const [source, target] = [join(dir, "pub-a.sqlite"), join(dir, "pub-b.sqlite")];
  for (const namespace of ["one", "two"]) {
    const g = new SelfGraph(new SQLiteStore(source), { namespace });
    await g.insert.facts({ entities: [ANN, ACME] });
    await g.close();
  }
  expect(await copyStores(new SQLiteStore(source), new SQLiteStore(target))).toEqual([
    { namespace: "one", nodes: 2, edges: 0, entities: 2, relations: 0 },
    { namespace: "two", nodes: 2, edges: 0, entities: 2, relations: 0 },
  ]);
  await expect(copyStores(new SQLiteStore(source), new SQLiteStore(target))).rejects.toThrow(
    "cannot migrate into 'SQLiteStore': it already holds data in 'one', 'two'; drop each there first, or copy into " +
      "another store",
  );
});

it.skipIf(sqlite === undefined)("migrate leaves signals to the application", async () => {
  const source = new SQLiteStore(join(dir, "signal.sqlite"));
  const seed = new SelfGraph(source);
  await seed.insert.facts({ entities: [ANN] });
  const on = vi.spyOn(process, "on");
  try {
    await copyStores(source, new SQLiteStore(":memory:"));
    expect(on.mock.calls.filter(([event]) => event === "SIGINT")).toEqual([]);
  } finally {
    on.mockRestore();
    await seed.close();
  }
});

it.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
  "names the reason when an empty snapshot goes to a folder it cannot read",
  () => {
    const locked = mkdtempSync(join(dir, "locked-"));
    const file = join(locked, "backup.jsonl");
    chmodSync(locked, 0o000);
    try {
      const res = cli("nothing", ["export", "snapshot", file]);
      expect(res.code).toBe(2);
      expect(res.err).toContain(`cannot write the snapshot to '${file}': permission denied`);
    } finally {
      chmodSync(locked, 0o755);
    }
  },
);

it("names the file line of a bad snapshot row and another source namespace", () => {
  const header = { kind: "snapshot", version: 1, namespace: "elsewhere" };
  const bad = join(dir, "bad.jsonl");
  writeFileSync(bad, `\n${[header, { kind: "x" }, END].map((row) => JSON.stringify(row)).join("\n")}`);
  const failed = cli("lines", ["import", "snapshot", bad]);
  expect(failed.err.split("\n")[0]).toBe(
    `error[invalid_argument]: snapshot row 1 is not a valid node or edge row (line 3 of '${bad}')`,
  );
  const good = join(dir, "good.jsonl");
  writeFileSync(good, `${JSON.stringify(header)}\n${JSON.stringify(END)}\n`);
  const done = cli("lines", ["import", "snapshot", good]);
  expect(done.out).toEqual({ file: good, namespace: "lines", nodes: 0, edges: 0 });
  expect(done.err).toContain("the snapshot was exported from namespace 'elsewhere' and is now in 'lines'");
});

it.skipIf(sqlite === undefined)(
  "copies a schema-only namespace, reports entities, and refuses a Kuzu target",
  async () => {
    const kuzu = join(dir, "schemaonly.kuzu");
    const team = new SelfGraph(new KuzuStore(kuzu), { namespace: "team" });
    await team.entities.create("Ann", "Person");
    await team.close();
    const typed = new SelfGraph(new KuzuStore(kuzu), {
      namespace: "typed",
      schema: { entities: [{ name: "Person" }] },
    });
    await typed.entities.create("Bo", "Person");
    const rows = (await typed.exportSnapshot({ allow_inconsistent: true })).filter(
      (r) => r.kind === "snapshot" || (r as { label?: string }).label === "GraphSchema",
    );
    await typed.dropNamespace({ confirm: "typed" });
    await typed.importSnapshot([...rows, { kind: "end", nodes: 1, edges: 0 }] as Record<string, unknown>[]);
    await typed.close();
    const held = join(dir, "schemaheld.sqlite");
    const other = new SelfGraph(new SQLiteStore(held), { namespace: "typed" });
    await other.importSnapshot([...rows, { kind: "end", nodes: 1, edges: 0 }] as Record<string, unknown>[]);
    await other.close();
    for (const args of [
      ["--store", "sqlite", "--uri", held, "migrate", "--from", kuzu],
      ["migrate", "--from", kuzu, "--to", held],
    ]) {
      const refused = runCli(args, { env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined } });
      expect([refused.code, refused.err.includes(`cannot migrate into '${held}': it already holds data`)]).toEqual([
        2,
        true,
      ]);
    }
    for (const target of ["copy.kuzu", "copy.ladybug"]) {
      const refused = migrate(["--from", kuzu, "--to", join(dir, target)]);
      expect([refused.code, refused.err.includes("migrate writes a SQLite file, or a LadybugDB file")]).toEqual([
        2,
        true,
      ]);
      expect(existsSync(join(dir, target))).toBe(false);
    }
    const copied = migrate(["--from", kuzu, "--to", join(dir, "schemaonly.sqlite")]);
    const out = copied.out as { namespaces: { namespace: string; entities: number; relations: number }[] };
    expect(out.namespaces.map((n) => [n.namespace, n.entities, n.relations])).toEqual([
      ["team", 1, 0],
      ["typed", 0, 0],
    ]);
  },
);

it.skipIf(sqlite === undefined)("copies a namespace whose name a new one could not have", async () => {
  const kuzu = join(dir, "hidden.kuzu");
  const hidden = "te\u200bam";
  const g = new SelfGraph(new KuzuStore(kuzu), { namespace: hidden });
  await migrationReceipt.run(new ImportReceipt(), () => g.entities.create("Ann", "Person"));
  await g.close();
  const out = migrate(["--from", kuzu, "--to", join(dir, "hidden.sqlite")]).out as {
    namespaces: { namespace: string; entities: number }[];
  };
  expect(out.namespaces.map((n) => [n.namespace, n.entities])).toEqual([[hidden, 1]]);
});

it("limits a new source id to 1024 bytes and keeps a stored longer one usable", async () => {
  const facts = { entities: [ANN] };
  const long = "s".repeat(1025);
  const old = new SelfGraph(new KuzuStore(":memory:"));
  await old.insert.facts(facts, { source_id: "short-source" });
  const rows = JSON.parse(
    JSON.stringify(await old.exportSnapshot({ allow_inconsistent: true })).replaceAll("short-source", long),
  );
  await old.close();
  const g = new SelfGraph(new KuzuStore(":memory:"));
  await g.importSnapshot(rows);
  const reason = "source id is too long (1025 bytes); keep ids under 1024 bytes";
  await expect(g.insert.facts(facts, { source_id: long })).rejects.toThrow(reason);
  await expect(g.insert.text("Ann.", { source_id: long })).rejects.toThrow(reason);
  expect((await g.sources.list()).items.map((s) => s.source_id)).toEqual([long]);
  expect((await g.sources.get(long))!.source_id).toBe(long);
  await g.sources.retire(long);
  await g.sources.erase(long);
  expect((await g.sources.list()).items).toEqual([]);
  await g.close();
});

it("exports snapshot and facts to stdout for a dash", () => {
  const input = join(dir, "dash.json");
  writeFileSync(input, JSON.stringify({ entities: [ANN, ACME], relations: [worksAt("person:ann", "company:acme")] }));
  expect(cli("dash", ["insert", "facts", input]).code).toBe(0);
  const cwd = mkdtempSync(join(dir, "cwd-"));
  const dash = (args: string[]) =>
    runCli(["--store", "kuzu", "--uri", join(dir, "cli.kuzu"), "--namespace", "dash", "export", ...args], {
      env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined },
      cwd,
    }).out;
  expect(dash(["snapshot", "-"])).toEqual(cli("dash", ["export", "snapshot"]).out);
  expect({ ...(dash(["facts", "-"]) as object), exported_at: null }).toEqual({
    ...(cli("dash", ["export", "facts"]).out as object),
    exported_at: null,
  });
  expect(readdirSync(cwd)).toEqual([]);
});

it.skipIf(sqlite === undefined)("migrates a SQLite source into the project's local HydraDB node", () => {
  const home = join(dir, "node-home");
  mkdirSync(join(home, "app", ".git"), { recursive: true });
  const env = { HOME: home, USERPROFILE: home, PATH: home, SELFGRAPH_STORE: "", SELFGRAPH_URI: undefined };
  const options = { cwd: join(home, "app"), env };
  const created = runCli(["--store", "sqlite", "entity", "create", "--name", "Ann", "--type", "Person"], options);
  expect(created.code).toBe(0);
  const moved = runCli(["migrate"], options);
  expect(moved.code).toBe(1);
  expect(moved.err).toMatch(
    /^error\[store_not_started\]: no HydraDB node is running for this project at bolt:\/\/127\.0\.0\.1:/m,
  );
  const node = readdirSync(join(home, ".selfgraph", "projects")).find((name) => name.endsWith(".hydradb"));
  expect(existsSync(join(home, ".selfgraph", "projects", node!, "migrated"))).toBe(false);
});

async function inSqliteNode(
  body: (paths: { source: string; node: string; marker: string }) => Promise<void>,
): Promise<{ out: string; err: string }> {
  const home = mkdtempSync(join(dir, "node-"));
  mkdirSync(join(home, "app", ".git"), { recursive: true });
  const [cwd, env] = [process.cwd(), { ...process.env }];
  const chunks = { out: "", err: "" };
  const capture =
    (key: "out" | "err") =>
    (chunk: unknown, ...rest: unknown[]) => {
      chunks[key] += String(chunk);
      (rest.find((arg) => typeof arg === "function") as (() => void) | undefined)?.();
      return true;
    };
  const out = vi.spyOn(process.stdout, "write").mockImplementation(capture("out"));
  const err = vi.spyOn(process.stderr, "write").mockImplementation(capture("err"));
  try {
    Object.assign(process.env, { HOME: home, SELFGRAPH_STORE: "" });
    delete process.env.SELFGRAPH_URI;
    process.chdir(join(home, "app"));
    const folder = defaultStorePath("hydradb");
    mkdirSync(folder, { recursive: true });
    await body({
      source: defaultStorePath("sqlite"),
      node: join(folder, "node.sqlite"),
      marker: join(folder, "migrated"),
    });
  } finally {
    out.mockRestore();
    err.mockRestore();
    process.chdir(cwd);
    process.env = env;
  }
  return chunks;
}

async function seed(path: string, namespace: string, remove = false): Promise<void> {
  const g = new SelfGraph(new SQLiteStore(path), { namespace });
  const entity = await g.entities.create("Ann", "Person");
  if (remove) await g.entities.delete(entity.id);
  await g.close();
}

async function held(path: string, namespaces: string[]): Promise<string[]> {
  const g = new SelfGraph(new SQLiteStore(path));
  const found: string[] = [];
  for (const namespace of namespaces) {
    if ((await new SelfGraph(g.store, { namespace }).exportSnapshot({ allow_inconsistent: true })).length > 2)
      found.push(namespace);
  }
  await g.close();
  return found;
}

it.skipIf(sqlite === undefined)("drops what an interrupted copy wrote into the node", async () => {
  const real = SelfGraph.prototype.importSnapshot;
  const { out, err } = await inSqliteNode(async ({ source, node, marker }) => {
    for (const ns of ["a", "b", "c"]) await seed(source, ns);
    await seed(source, "gone", true);
    const stopped = vi.spyOn(SelfGraph.prototype, "importSnapshot").mockImplementation(async function (
      this: SelfGraph,
      rows,
    ) {
      const written = await real.call(this, rows);
      if (this.namespace === "b") throw new Error("stopped");
      return written;
    });
    try {
      expect(await main(["migrate"])).toBe(1);
    } finally {
      stopped.mockRestore();
    }
    expect([await held(node, ["a", "b", "c"]), existsSync(marker)]).toEqual([[], false]);
    expect(await main(["migrate"])).toBe(0);
    expect([await held(node, ["a", "b", "c"]), existsSync(marker)]).toEqual([["a", "b", "c"], true]);
  });
  expect((JSON.parse(out) as { namespaces: { namespace: string }[] }).namespaces.map((n) => n.namespace)).toEqual([
    "a",
    "b",
    "c",
  ]);
  expect(err.split("\n").filter((line) => line.startsWith("note:"))).toEqual([
    "note: namespace 'gone' holds only deletion records, so migrate skips it",
    "note: namespace 'gone' holds only deletion records, so migrate skips it",
  ]);
});

it.skipIf(sqlite === undefined)("refuses a node namespace holding only deletion records", async () => {
  const { err } = await inSqliteNode(async ({ source, node, marker }) => {
    await seed(source, "a");
    await seed(node, "a", true);
    expect(await main(["migrate"])).toBe(2);
    expect([await held(node, ["a"]), existsSync(marker)]).toEqual([["a"], false]);
  });
  expect(err).toMatch(
    /^error\[invalid_argument\]: cannot migrate into 'bolt:\/\/127\.0\.0\.1:7687': it already holds data in 'a'; drop each with selfgraph --store hydradb --namespace NAME drop-namespace --yes, or pass --to with a new SQLite file$/m,
  );
});

it.skipIf(sqlite === undefined)("copies into the store the settings name and only the given namespace", async () => {
  const real = SelfGraph.prototype.importSnapshot;
  const { out, err } = await inSqliteNode(async ({ source, node, marker }) => {
    for (const ns of ["a", "b", "c"]) await seed(source, ns);
    const server = join(dir, "server.sqlite");
    await seed(server, "keep");
    const store = ["--store", "sqlite", "--uri", server];
    const stopped = vi.spyOn(SelfGraph.prototype, "importSnapshot").mockImplementation(async function (
      this: SelfGraph,
      rows,
    ) {
      const written = await real.call(this, rows);
      if (this.namespace === "b") throw new Error("stopped");
      return written;
    });
    try {
      expect(await main([...store, "migrate", "--from", source])).toBe(1);
    } finally {
      stopped.mockRestore();
    }
    expect(await held(server, ["a", "b", "c", "keep"])).toEqual(["keep"]);
    expect(await main([...store, "--namespace", "b", "migrate", "--from", source])).toBe(0);
    expect(await main([...store, "--namespace", "b", "migrate", "--from", source])).toBe(2);
    Object.assign(process.env, { SELFGRAPH_STORE: "sqlite", SELFGRAPH_NAMESPACE: "zz" });
    expect(await main(["--uri", server, "migrate", "--from", source])).toBe(2);
    expect(await main(["--uri", server, "--namespace", "a", "migrate", "--from", source])).toBe(0);
    expect(await held(server, ["a", "b", "c", "keep"])).toEqual(["a", "b", "keep"]);
    expect([existsSync(node), existsSync(marker)]).toEqual([false, false]);
    expect(await main(["migrate", "--from", source, "--to", join(dir, "x.sqlite")])).toBe(2);
  });
  const copied = out
    .trim()
    .split(/\n(?=\{)/)
    .map((text) => JSON.parse(text) as { to: string; namespaces: { namespace: string }[] });
  expect(copied.map((c) => [c.to, c.namespaces.map((n) => n.namespace)])).toEqual([
    [join(dir, "server.sqlite"), ["b"]],
    [join(dir, "server.sqlite"), ["a"]],
  ]);
  expect(err).toContain(
    `cannot migrate into '${join(dir, "server.sqlite")}': it already holds data in 'b'; drop each there`,
  );
  expect(err).toContain("or copy one into a new namespace with selfgraph export snapshot and import snapshot");
  expect(err).toContain("the graph to migrate has no namespace 'zz'; it holds 'a', 'b', 'c'");
  expect(err).toMatch(
    /^error\[invalid_argument\]: cannot pass both --store and --to to migrate; --store copies into the store it names and --to into a file, so drop one$/m,
  );
});

it.skipIf(sqlite === undefined)("refuses to copy the store file into itself", async () => {
  let path = "";
  const { err } = await inSqliteNode(async ({ source, node, marker }) => {
    path = source;
    await seed(source, "default");
    const before = [readdirSync(dirname(source)).sort(), readFileSync(source)];
    symlinkSync(source, "link.sqlite");
    process.env.SELFGRAPH_STORE = "sqlite";
    const home = `~${source.slice((process.env.HOME ?? "").length)}`;
    expect(await main(["migrate"])).toBe(2);
    expect(await main(["--uri", "link.sqlite", "migrate", "--from", home])).toBe(2);
    expect([readdirSync(dirname(source)).sort(), readFileSync(source)]).toEqual(before);
    expect([await held(source, ["default"]), existsSync(node), existsSync(marker)]).toEqual([
      ["default"],
      false,
      false,
    ]);
  });
  const message = `error[invalid_argument]: cannot migrate '${path}' into itself; pass --uri with another store, or --from with the file to copy`;
  expect(err.split("\n").filter((line) => line === message)).toHaveLength(2);
  expect(err.match(/field: uri/g)).toHaveLength(2);
});

it.skipIf(sqlite === undefined)("migrate records the evidence 0.3.0 left out", async () => {
  const [source, target] = [join(dir, "old.sqlite"), join(dir, "new.sqlite")];
  const g = new SelfGraph(new SQLiteStore(source));
  for (const text of ["Ann picked Vim", "Ann picked Vim today"]) {
    await g.insert.text(text, { source_id: "ann.md", facts: stated("Ann", "Vim", "Use Vim"), replace_source: true });
  }
  await g.insert.text("Bob likes Vim", { source_id: "bob.md", facts: stated("Bob", "Vim") });
  const { entities } = stated("Bob", "Vim");
  await g.insert.text("Bob on Vim", { source_id: "talk.md", facts: { entities } });
  await g.entities.create("Nano", "Tool");
  await g.preferences.create("person:ann", "editor", "tool:nano");
  const kept = (await g.preferences.list()).items;
  const decision = (await g.decisions.list()).items[0]!.id;
  const ids = [...kept.map((p) => p.id), decision];
  for (const target_id of ids) await g.store.deleteNodesBy("default", L_EVIDENCE, { target_id });
  await g.close();

  await copyGraph(new SQLiteStore(source), new SQLiteStore(target), target, "hint");
  const moved = new SelfGraph(new SQLiteStore(target));
  const recorded: Record<string, unknown[]> = {};
  for (const row of await moved.exportSnapshot({ allow_inconsistent: true })) {
    if (row.kind !== "node" || row.label !== L_EVIDENCE || !ids.includes(row.props.target_id as string)) continue;
    const id = row.props.target_id as string;
    recorded[id] = [...(recorded[id] ?? []), row.props.source_id];
  }
  const vim = kept.find((p) => p.subject_entity === "person:ann" && p.value_entity === "tool:vim")!.id;
  expect(recorded).toEqual({ [vim]: ["ann.md", "ann.md"], [decision]: ["ann.md", "ann.md"] });
  for (const source_id of ["ann.md", "bob.md"]) {
    await moved.insert.text("Nothing now", { source_id, facts: {}, replace_source: true });
  }
  const left = (await moved.preferences.list()).items.map((p) => [p.subject_entity, p.value_entity]).sort();
  expect(left).toEqual([
    ["person:ann", "tool:nano"],
    ["person:bob", "tool:vim"],
  ]);
  expect((await moved.decisions.get(decision))?.status).toBe("reversed");
  await moved.close();
});

it.skipIf(sqlite === undefined)("keeps a migrated decision until no current note may state it", async () => {
  const [source, target] = [join(dir, "shared.sqlite"), join(dir, "shared-new.sqlite")];
  const g = new SelfGraph(new SQLiteStore(source));
  const vim = stated("Ann", "Vim", "Use Vim");
  const tabs = (status: "active" | "completed") => ({
    ...vim,
    decisions: [...vim.decisions, { title: "Use tabs", status }],
  });
  for (const [source_id, facts] of [
    ["old.md", { entities: vim.entities }],
    ["ann.md", tabs("active")],
    ["b.md", tabs("completed")],
  ] as const) {
    await g.insert.text(`Note ${source_id}`, { source_id, facts, replace_source: true });
  }
  const ids = (await g.decisions.list()).items.map((d) => d.id);
  for (const target_id of ids) await g.store.deleteNodesBy("default", L_EVIDENCE, { target_id });
  await g.close();

  await copyGraph(new SQLiteStore(source), new SQLiteStore(target), target, "hint");
  const moved = new SelfGraph(new SQLiteStore(target));
  const left = [];
  for (const source_id of ["ann.md", "b.md"]) {
    await moved.insert.text("Nothing now", { source_id, facts: {}, replace_source: true });
    left.push(await Promise.all(ids.map(async (id) => (await moved.decisions.get(id))?.status)));
  }
  expect(left).toEqual([
    ["completed", "completed"],
    ["reversed", "reversed"],
  ]);
  await moved.close();
});

it.skipIf(sqlite === undefined)("migrates a Kuzu graph with its history into a new SQLite file", async () => {
  const kuzu = join(dir, "migrate.kuzu");
  const target = join(dir, "migrate.sqlite");
  const options = { schema: SINGLE_EMPLOYER, contradiction: "supersede" as const };
  const g = new SelfGraph(new KuzuStore(kuzu), { namespace: "team", ...options });
  const held = await fill(g);
  const before = await view(g, held);
  const other = new SelfGraph(new KuzuStore(kuzu), { namespace: "other" });
  await other.insert.facts({ entities: [ANN, ACME] });
  await other.close();
  await g.close();
  const copied = migrate(["--from", kuzu, "--to", target]);
  expect(copied.code).toBe(0);
  const out = copied.out as { from: string; to: string; namespaces: { namespace: string; edges: number }[] };
  expect([out.from, out.to]).toEqual([kuzu, target]);
  expect(out.namespaces.map((n) => [n.namespace, n.edges])).toEqual([
    ["other", 0],
    ["team", 4],
  ]);
  const back = new SelfGraph(new SQLiteStore(target), { namespace: "team", ...options });
  expect(await view(back, held)).toEqual(before);
  await back.close();
  const again = migrate(["--from", kuzu, "--to", target]);
  expect([again.code, again.err.includes(`cannot migrate into '${target}': it already holds data`)]).toEqual([2, true]);
  expect(again.err).toContain("field: to");
  const unset = runCli(["--uri", kuzu, "migrate", "--from", kuzu, "--to", join(dir, "again.sqlite")], {
    env: { SELFGRAPH_STORE: "", SELFGRAPH_URI: kuzu },
  });
  expect([unset.code, (unset.out as { to: string }).to]).toEqual([0, join(dir, "again.sqlite")]);
  const copy = migrate(["--from", target, "--to", join(dir, "copy.sqlite")]);
  expect((copy.out as { namespaces: { namespace: string; edges: number }[] }).namespaces).toMatchObject([
    { namespace: "other", edges: 0 },
    { namespace: "team", edges: 4 },
  ]);
  const missing = join(dir, "none.kuzu");
  const gone = migrate(["--from", missing, "--to", join(dir, "fresh.sqlite")]);
  expect([gone.code, gone.err.includes(`there is no Kuzu or SQLite graph at '${missing}'`)]).toEqual([2, true]);
  expect(existsSync(join(dir, "fresh.sqlite"))).toBe(false);
});

const aliceBob = (role: string, since: number) => ({
  entities: [
    { type: "Person", name: "Alice", properties: { role } },
    { type: "Person", name: "Bob" },
  ],
  relations: [{ from_entity: "person:alice", type: "KNOWS", to_entity: "person:bob", properties: { since } }],
});

class PlainStore extends SQLiteStore {}
Object.defineProperty(PlainStore.prototype, "readSnapshot", { value: undefined });

/** Open two clients of one database, holding Alice and Bob. */
async function clients(kind: string): Promise<[exporter: SelfGraph, writer: SelfGraph]> {
  const path = join(tempDir("sg-race-"), "graph");
  const open = () => (kind === "kuzu" ? new KuzuStore(path) : new SQLiteStore(kind === "memory" ? ":memory:" : path));
  const exporter = new SelfGraph(open());
  const writer = new SelfGraph(kind === "memory" ? exporter.store : open());
  await writer.insert.facts(aliceBob("eng", 2020));
  return [exporter, writer];
}

/** Export, letting another task write after the node scan and before the first edge read. */
async function exportWhile(
  exporter: SelfGraph,
  write: () => Promise<unknown>,
  run = () => exporter.exportSnapshot(),
): Promise<SnapshotRow[]> {
  let start = () => {};
  const scanned = new Promise<void>((resolve) => {
    start = resolve;
  });
  const written = scanned.then(write);
  const kind = Object.getPrototypeOf(exporter.store) as GraphPrimitives;
  const real = kind.matchEdges;
  const spy = vi.spyOn(kind, "matchEdges").mockImplementation(async function (this: GraphPrimitives, ...args) {
    start();
    await Promise.race([written, new Promise((resolve) => setTimeout(resolve, 500))]);
    return real.apply(this, args);
  });
  try {
    return await run();
  } finally {
    spy.mockRestore();
    await written;
  }
}

it.runIf(sqlite).each(["sqlite", "memory", "kuzu"])(
  "exports one committed state while another client writes: %s",
  async (kind) => {
    const [exporter, writer] = await clients(kind);
    const carol = () => writer.relations.create("person:alice", "KNOWS", "person:carol", { placeholders: true });
    for (const [write, held] of [
      [() => writer.insert.facts(aliceBob("lead", 2021)), ["eng", 2020, 1]],
      [carol, ["lead", 2021, 1]],
    ] as Array<[() => Promise<unknown>, unknown[]]>) {
      const back = new SelfGraph(new SQLiteStore(":memory:"));
      await back.importSnapshot(await exportWhile(exporter, write));
      const role = (await back.entities.get("person:alice"))!.properties.role;
      const since = (await back.relations.get(relationId("person:alice", "KNOWS", "person:bob")))!.properties.since;
      expect([role, since, (await back.relations.list()).items.length]).toEqual(held);
    }
    expect((await exporter.relations.list()).items).toHaveLength(2);
    await exporter.close();
    await writer.close();
  },
);

it.runIf(sqlite).each(["memory", "kuzu"].flatMap((kind) => [false, true].map((after) => [kind, after] as const)))(
  "exports one committed state when started inside a write on another store: %s, after it ended: %s",
  async (kind, after) => {
    const [exporter, writer] = await clients(kind);
    const other = new SQLiteStore(":memory:");
    const run = async () => {
      let end = () => {};
      const ended = new Promise<void>((resolve) => {
        end = resolve;
      });
      let rows!: Promise<SnapshotRow[]>;
      await other.transaction(async () => {
        rows = after ? ended.then(() => exporter.exportSnapshot()) : exporter.exportSnapshot();
        if (!after) await rows;
      });
      end();
      return rows;
    };
    const back = new SelfGraph(new SQLiteStore(":memory:"));
    await back.importSnapshot(await exportWhile(exporter, () => writer.insert.facts(aliceBob("lead", 2021)), run));
    const role = (await back.entities.get("person:alice"))!.properties.role;
    const since = (await back.relations.get(relationId("person:alice", "KNOWS", "person:bob")))!.properties.since;
    expect([role, since]).toEqual(["eng", 2020]);
    for (const g of [exporter, writer, back]) await g.close();
    await other.close();
  },
);

it.runIf(sqlite).each(["memory", "kuzu"])(
  "keeps a write inside a write on another store out of a running export: %s",
  async (kind) => {
    const [exporter, writer] = await clients(kind);
    const other = new SQLiteStore(":memory:");
    const write = () => other.transaction(() => writer.insert.facts(aliceBob("lead", 2021)));
    const back = new SelfGraph(new SQLiteStore(":memory:"));
    await back.importSnapshot(await exportWhile(exporter, write));
    const role = (await back.entities.get("person:alice"))!.properties.role;
    const since = (await back.relations.get(relationId("person:alice", "KNOWS", "person:bob")))!.properties.since;
    expect([role, since]).toEqual(["eng", 2020]);
    expect((await exporter.entities.get("person:alice"))!.properties.role).toBe("lead");
    for (const g of [exporter, writer, back]) await g.close();
    await other.close();
  },
);

it.runIf(sqlite).each(["memory", "kuzu"])("refuses an export inside a write on the same store: %s", async (kind) => {
  const [g, writer] = await clients(kind);
  const inside = (options?: Parameters<SelfGraph["exportSnapshot"]>[0]) =>
    writer.store.transaction(() => g.exportSnapshot(options));
  await expect(inside()).rejects.toMatchObject({
    code: "inconsistent_snapshot",
    field: "allow_inconsistent",
    message: expect.stringContaining("inside a write on the same store; export after the write ends"),
  });
  expect((await inside({ allow_inconsistent: true })).at(-1)).toMatchObject({ kind: "end", edges: 1 });
  expect((await g.exportSnapshot()).at(-1)).toMatchObject({ kind: "end", edges: 1 });
  await g.close();
  await writer.close();
});

it.runIf(sqlite)("keeps a write made during a failed in-memory export", async () => {
  const store = new SQLiteStore(":memory:");
  const g = new SelfGraph(store);
  await g.insert.facts(aliceBob("eng", 2020));
  const spy = vi.spyOn(SQLiteStore.prototype, "matchEdges").mockImplementation(async () => {
    await store.upsertNode("default", "Entity", "person:late", { id: "person:late", name: "Late" });
    throw new Error("stopped");
  });
  try {
    await expect(g.exportSnapshot()).rejects.toThrow("stopped");
  } finally {
    spy.mockRestore();
  }
  expect((await store.getNode("default", "Entity", "person:late"))!.name).toBe("Late");
  await g.close();
});

it.runIf(sqlite)("ends two writes that each export the other store with a conflict", async () => {
  const [first, second] = [new SelfGraph(new SQLiteStore(":memory:")), new SelfGraph(new SQLiteStore(":memory:"))];
  await first.insert.facts(aliceBob("eng", 2020));
  await second.insert.facts(aliceBob("eng", 2020));
  let started = 0;
  const write = (mine: SelfGraph, other: SelfGraph) =>
    mine.store.transaction(async () => {
      started += 1;
      while (started < 2) await new Promise((resolve) => setImmediate(resolve));
      return other.exportSnapshot();
    });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const ended = Promise.allSettled([write(first, second), write(second, first)]);
    while (started < 2) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(5_000);
    const codes = (await ended).map((one) => (one.status === "rejected" ? one.reason.code : null));
    expect(codes).toContain("write_conflict");
  } finally {
    vi.useRealTimers();
  }
  expect((await first.exportSnapshot()).at(-1)).toMatchObject({ kind: "end", edges: 1 });
  await first.close();
  await second.close();
});

it("makes a raw Cypher write wait for a running snapshot export", async () => {
  const [exporter, writer] = await clients("kuzu");
  const rows = await exportWhile(exporter, () => writer.runCypher("MATCH ()-[r:R]->() DELETE r"));
  expect((rows.at(-1) as SnapshotEnd).edges).toBe(1);
  expect(((await exporter.exportSnapshot()).at(-1) as SnapshotEnd).edges).toBe(0);
  await exporter.close();
  await writer.close();
});

it.runIf(sqlite)("refuses to export a store that cannot read one state unless allowed", async () => {
  const folder = tempDir("sg-plain-");
  const g = new SelfGraph(new PlainStore(join(folder, "plain.sqlite")));
  await g.insert.facts({ entities: [{ type: "Person", name: "Ann" }] });
  await expect(g.exportSnapshot()).rejects.toMatchObject({
    code: "inconsistent_snapshot",
    field: "allow_inconsistent",
    message: expect.stringContaining("PlainStore cannot export a snapshot from one committed state"),
  });
  await expect(g.exportSnapshot({ allow_inconsistent: "yes" } as never)).rejects.toThrow(
    "allow_inconsistent must be a boolean",
  );
  expect((await g.exportSnapshot({ allow_inconsistent: true })).at(-1)).toEqual({ kind: "end", nodes: 1, edges: 0 });
  const copied = await copyStores(g.store, new SQLiteStore(join(folder, "copy.sqlite")));
  expect(copied.map((entry) => entry.nodes)).toEqual([1]);
});

it.runIf(sqlite && process.platform !== "win32")(
  "replaces a backup only when the new one is complete, through a link and with its permissions",
  () => {
    buildCli();
    const folder = tempDir("sg-backup-");
    const store = ["--store", "sqlite", "--uri", join(tempDir("sg-backup-db-"), "graph.sqlite")];
    const facts = JSON.stringify({ entities: [{ type: "Person", name: "Ann" }] });
    runCli([...store, "insert", "facts", "-"], { input: facts });
    const [backup, link] = [join(folder, "backup.jsonl"), join(folder, "latest.jsonl")];
    writeFileSync(backup, "last good backup\n");
    chmodSync(backup, 0o640);
    symlinkSync(backup, link);
    const group = process.getgroups!().find((gid) => gid !== process.getgid!()) ?? process.getgid!();
    chownSync(backup, process.getuid!(), group);
    const before = statSync(backup).ino;
    expect(runCli([...store, "export", "snapshot", link]).out).toEqual({ file: link, nodes: 1, edges: 0 });
    expect(statSync(backup).mode & 0o777).toBe(0o640);
    expect(statSync(backup).gid).toBe(group);
    expect(statSync(backup).ino).not.toBe(before);
    expect(readFileSync(link, "utf8").split("\n").at(-2)).toBe('{"edges": 0, "kind": "end", "nodes": 1}');
    if (spawnSync("setfacl", ["-m", "u:0:r,g::-", backup]).status === 0) {
      expect(statSync(backup).mode & 0o777).toBe(0o640);
      runCli([...store, "export", "snapshot", link]);
      expect(statSync(backup).mode & 0o777).toBe(0o600);
      chmodSync(backup, 0o640);
      spawnSync("setfacl", ["-d", "-m", "u:0:r", folder]);
      runCli([...store, "export", "snapshot", link]);
      expect(statSync(backup).mode & 0o777).toBe(0o600);
    }
    runCli([...store, "export", "snapshot", "/dev/null"]);
    expect(readdirSync(folder).sort()).toEqual(["backup.jsonl", "latest.jsonl"]);
  },
);
