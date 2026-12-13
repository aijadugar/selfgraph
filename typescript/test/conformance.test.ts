import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ids, KuzuStore, type Readiness, SelfGraph } from "../src/index.js";
import { KUZU, live, mask, PY, py, specs, ts } from "./conformance/helpers.js";
import {
  answerablePassages,
  cliUsageErrors,
  codeFacts,
  codeHooks,
  codeIgnore,
  codeParse,
  codeWalk,
  determinism,
  exitCodes,
  hydradbVersions,
  insertWithFacts,
  kuzuOpenErrors,
  kuzuParamErrors,
  kuzuReadOnly,
  kuzuSchemeErrors,
  kuzuStatements,
  kuzuValues,
  kuzuVersions,
  misspeltEnvCases,
  nodePortOrder,
  pgStore,
  pinnedUnicode,
  SUPERSEDE_SCHEMA,
  schemaWarnings,
  sqliteRead,
  sqliteRows,
  sqliteWrite,
  storedSchemaBytes,
  supersede,
  syncGlobs,
  termFolding,
  tokenChunks,
  unmerge,
} from "./conformance/ts_side.js";
import { tempDir, tempKuzu, uniqueNs } from "./helpers.js";

const PROJECT_ID = "3f2b8c1e-8f5c-4c2a-9d7e-1a2b3c4d5e6f";
const SQLITE_DIR = tempDir("selfgraph-conf-sqlite-");

describe.skipIf(!PY)("cross-language conformance with the Python SDK", () => {
  it("enforces the same minimum HydraDB version in both languages", async () => {
    const result = await hydradbVersions();
    expect(result).toEqual(py("hydradb_versions", "-", "-"));
    expect(result).toEqual([
      expect.objectContaining({ code: "unsupported_store_version" }),
      expect.objectContaining({ code: "unsupported_store_version" }),
      "accepted",
      "accepted",
      "accepted",
    ]);
  });

  it.skipIf(!live.get("sqlite"))("writes byte-identical SQLite files that the other SDK reads", async () => {
    const [tsPath, pyPath] = [join(SQLITE_DIR, "ts.sqlite"), join(SQLITE_DIR, "py.sqlite")];
    await sqliteWrite(tsPath);
    const result = py("sqlite_files", tsPath, pyPath) as Record<string, unknown>;
    expect(result.py_rows).toEqual(sqliteRows(tsPath));
    expect(sqliteRows(pyPath)).toEqual(result.py_rows);
    expect(await sqliteRead(pyPath)).toEqual(result.py_reads_ts);
    expect(result.py_reads_ts).toMatchObject({
      nodes: [{ id: "t:a" }, { id: "t:b" }],
      edges: [
        { type: "KNOWS", props: { note: "replaced", revision: 2, is_current: false } },
        { type: "LIKES", props: { tags: ["x", { y: 1 }] } },
      ],
    });
  });

  it.skipIf(!live.get("kuzu"))("keeps scalar and rendering determinism identical in both SDKs", async () => {
    const result = await determinism();
    expect(result).toEqual(py("determinism", "-", "-"));
    expect(result).toMatchObject({ revisions: [1, 2, 2, 3, 4, 4], embedding_seeds: [] });
  });

  it("reads the node port a project recorded and falls back to the folder's hash the same way", () => {
    const folder = tempDir("selfgraph-conf-node-");
    expect(nodePortOrder(folder)).toEqual(py("node_port_order", folder, "-"));
  });

  it("renders code hook blocks and merges them into hook scripts the same way in both languages", () => {
    const result = codeHooks();
    expect(result.merged[0]![3]).toBeNull();
    expect(result.merged[2]![3]).toBe("#!/bin/sh\necho mine\n");
    expect(result).toEqual(py("code_hooks", "-", "-"));
  });

  it.skipIf(!live.get("kuzu"))(
    "inserts text with caller facts and inherits the source id the same way in both languages",
    async () => {
      expect(await insertWithFacts()).toEqual(py("insert_with_facts", "-", "-"));
    },
  );

  it.skipIf(!live.get("kuzu"))(
    "rejects empty Kuzu parameters with the same error fields in both languages",
    async () => {
      expect(await kuzuParamErrors()).toEqual(py("kuzu_params", "-", "-"));
      expect(await kuzuParamErrors()).toEqual({
        list: expect.objectContaining({
          error: "parameter 'x' is an empty list, which Kuzu cannot type; pass a non-empty list",
          code: "invalid_argument",
          field: "x",
        }),
        map: expect.objectContaining({
          error: "parameter 'x' is an empty map, which Kuzu cannot type; pass a non-empty map",
          code: "invalid_argument",
          field: "x",
        }),
        nested_list: expect.objectContaining({
          error: "parameter 'x.a' is an empty list, which Kuzu cannot type; pass a non-empty list",
          code: "invalid_argument",
          field: "x",
        }),
        nested_map: expect.objectContaining({
          error: "parameter 'x.a' is an empty map, which Kuzu cannot type; pass a non-empty map",
          code: "invalid_argument",
          field: "x",
        }),
        sorted_map: expect.objectContaining({
          error: "parameter 'x.1' is an empty map, which Kuzu cannot type; pass a non-empty map",
          code: "invalid_argument",
          field: "x",
        }),
      });
    },
  );

  it.skipIf(!live.get("kuzu"))("isolates anonymous Kuzu databases in both languages", async () => {
    const result: (boolean | string)[] = [];
    for (const path of ["", ":memory:"]) {
      await using first = new SelfGraph(new KuzuStore(path));
      await using second = new SelfGraph(new KuzuStore(path));
      const entity = await first.entities.create("Jane", "Person");
      result.push((await second.entities.get(entity.id)) === null);
      await second.insert.facts({ entities: [{ name: "Jane", type: "Person" }] });
      await second.entities.delete(entity.id);
      result.push((await first.entities.get(entity.id))?.id === entity.id);
    }
    const shared = new KuzuStore(KUZU);
    await shared.initialize();
    for (const options of [{ read_only: true }, { read_only: true, max_db_size: 1024 }]) {
      try {
        await new KuzuStore(KUZU, options).initialize();
        result.push("no error");
      } catch (exc) {
        result.push(exc instanceof Error ? exc.message : String(exc));
      }
    }
    await shared.close();
    expect(result.slice(0, 4)).toEqual([true, true, true, true]);
    expect(py("kuzu_isolation", "-", "-")).toEqual(result);
  });

  it.skipIf(!live.get("kuzu"))(
    "refuses a server URI with the same code, field and store name in both languages",
    () => {
      expect(kuzuSchemeErrors()).toEqual(py("kuzu_scheme_errors", "-", "-"));
    },
  );

  it("maps errors, parses ids, seeds, and drafts the same way in the postgres store of both languages", async () => {
    const result = (await pgStore()) as Record<string, unknown>;
    expect(result).toEqual(py("pg_store", "-", "-"));
    expect(result.keys).toEqual({ company: ["", "acme", "ACME Corp", "100%"], person: ["12"], project: [PROJECT_ID] });
    expect(result.found).toEqual(["company:%41%43%4d%45%20%43orp", "company:%43hlo%c3%a9", "company:100%25"]);
    const [asked, termed, past] = result.answerable as Array<Record<string, unknown>>;
    expect([asked!.verdict, asked!.truncated, termed!.verdict, termed!.truncated, past!.code]).toEqual([
      "answerable",
      true,
      "partial",
      true,
      "unsupported_read",
    ]);
    expect(result.neighbors).toEqual([
      true,
      ["company:%41%43%4d%45%20%43orp", "company:acme"],
      ["relation:ties:20", "relation:ties:24", "relation:works_at:10"],
    ]);
    expect((result.readiness as Readiness).lint).toEqual([
      {
        code: "missing_trgm_index",
        count: 1,
        sample: ['CREATE INDEX "people_full_name_trgm" ON "s"."people" USING gin ("full_name" gin_trgm_ops);'],
      },
    ]);
  });

  it("refuses the same kuzu versions with the same code, message, and hint in both languages", () => {
    const result = kuzuVersions();
    expect(result).toEqual(py("kuzu_versions", "-", "-"));
    const refused = ["outdated_package", "KuzuStore needs kuzu 0.11.3 or later, found 0.11.2; <install>"];
    expect(result[1]).toEqual([...refused, expect.any(String)]);
    expect(result.map((r) => (r === "accepted" ? r : (r as string[])[0]))).toEqual([
      ...Array(4).fill("outdated_package"),
      ...Array(7).fill("accepted"),
    ]);
  });

  it.skipIf(!live.get("kuzu"))(
    "raises the same code and message when a Kuzu database cannot be opened in both languages",
    async () => {
      const result = await kuzuOpenErrors();
      expect(result).toEqual(py("kuzu_open_errors", "-", "-"));
      expect(result).toEqual({
        locked: {
          code: "store_locked",
          message:
            "could not open Kuzu database '<root>/lock.kuzu': another process (an MCP server or script) has this Kuzu database open; Kuzu allows one process at a time",
        },
        read_only_empty: {
          code: "query_failed",
          message:
            "could not open Kuzu database '<root>/none.kuzu': Cannot create an empty database under READ ONLY mode.",
        },
      });
    },
  );

  it("stores the same schema JSON bytes in both languages", async () => {
    const result = await storedSchemaBytes();
    expect(result).toEqual(py("stored_schema", "-", "-"));
  });

  it.skipIf(!live.get("kuzu"))(
    "reads a stored graph read-only and survives a failed read-only open the same way in both languages",
    async () => {
      const result = await kuzuReadOnly();
      expect(result).toEqual(py("kuzu_read_only", "-", "-"));
      expect(result).toEqual({
        ids: ["company:acme", "person:ann"],
        context: expect.stringContaining("Ann -[WORKS_AT]-> Acme"),
        empty_database_code: "query_failed",
        write_after_failed_open: true,
      });
    },
  );

  it("counts tokens and splits chunks the same around a NEL or a byte order mark in both languages", async () => {
    const result = await tokenChunks();
    expect(result).toEqual(py("token_chunks", "-", "-"));
    expect(result[2]).toEqual({ tokens: 2, chunks: [[0, 3]] });
  });

  it("decides ignore patterns and file languages the same in both languages", () => {
    const result = codeIgnore();
    expect(result.languages.slice(0, 3)).toEqual(["python", "typescript", "tsx"]);
    expect(result).toEqual(py("code_ignore", "-", "-"));
  });

  it("flags the same misspelt SELFGRAPH_* variables in both languages", () => {
    const result = misspeltEnvCases();
    expect(result[0]!.map(([name, meant]) => [name, meant])).toContainEqual([
      "SELFGRAPH_READONLY",
      "SELFGRAPH_READ_ONLY",
    ]);
    expect(result).toEqual(py("misspelt_env", "-", "-"));
  });

  it("matches sync globs the same in both languages, without backtracking", () => {
    const result = syncGlobs();
    expect(result[5]).toEqual([true, false]);
    expect(result).toEqual(py("sync_globs", "-", "-"));
  });

  it("walks a code tree into the same files, skips, notices and errors in both languages", async () => {
    const result = await codeWalk();
    expect(result.files).toHaveLength(5);
    expect(result).toEqual(py("code_walk", "-", "-"));
  });

  it("parses declarations, calls, imports and syntax errors the same way in both languages", async () => {
    const result = await codeParse();
    expect(result.available).toEqual([true, true, true, true, false, false]);
    expect(result).toEqual(py("code_parse", "-", "-"));
  });

  it("assigns code ids and builds code facts with the same evidence and digests in both languages", async () => {
    const result = await codeFacts();
    expect(result[1]!.entities.map((e) => e.id)).toEqual([
      "file:app/a.py#2",
      "function:app/a.py:go",
      "function:app/a.py:go#2",
    ]);
    expect(result).toEqual(py("code_facts", "-", "-"));
  });

  it("derives ids, relation types, and tokens from the pinned Unicode tables in both languages", () => {
    const pinned = pinnedUnicode();
    expect(pinned.entity_ids.slice(0, 4)).toEqual(["person:王", "company:王", "person:王", "company:王"]);
    expect(pinned).toEqual(py("pinned_unicode", "-", "-"));
  });

  it.skipIf(!live.get("kuzu"))(
    "folds accents, pairs CJK characters, and skips dates in questions the same way in both languages",
    async () => {
      const result = await termFolding();
      expect(result.tokens[1]).toContain("火箭");
      expect(result.hits[0]!.map((hit) => hit[0])).toEqual(["entity", "passage"]);
      expect(result.hits[10]!.map((hit) => hit[1])).toEqual(["drink:thé", expect.any(String)]);
      expect(result.tokens[4]).toEqual(["мой", "дом", "мои", "книги", "the", "a", "la", "menthe"]);
      expect((result.answerable as Array<{ missing: string[] }>).map((r) => r.missing)).toEqual([
        [],
        [],
        ["zurich"],
        [],
        ["june"],
        ["founded", "sun"],
        ["fly", "boeing", "747"],
        [],
        ["founded", "sun"],
        ["use", "windows", "95", "98"],
        ["apollo", "11"],
        [],
        [],
        ["2025"],
      ]);
      expect(result).toEqual(py("term_folding", "-", "-"));
    },
  );

  it.skipIf(!live.get("kuzu"))("covers terms from passage text the same way in both languages", async () => {
    const result = (await answerablePassages()) as Array<{ verdict: string; missing: string[] }>;
    expect(result.map((r) => [r.verdict, r.missing])).toEqual([
      ["answerable", []],
      ["partial", ["fail"]],
      ["answerable", []],
      ["uncertain", []],
      ["partial", ["back"]],
      ["not_answerable", ["backups", "run"]],
    ]);
    expect(result).toEqual(py("answerable_passages", "-", "-"));
  });

  it("gives every error code the same CLI exit code in both languages", () => {
    expect(exitCodes()).toEqual(py("exit_codes", "-", "-"));
  });

  it("reports an unknown flag, a missing argument, or an unknown command with the same CLI error in both languages", async () => {
    const result = await cliUsageErrors();
    expect(result).toEqual(py("cli_usage_errors", "-", "-"));
    expect(result[0]).toEqual([
      ["relation", "list", "--from-entity", "person:ann"],
      2,
      expect.arrayContaining([
        "error[invalid_argument]: unknown option '--from-entity'",
        "command: selfgraph relation list",
      ]),
    ]);
  });

  it.skipIf(!live.get("kuzu"))("rejects a multi-statement run_cypher identically in both languages", async () => {
    const result = await kuzuStatements(tempKuzu("selfgraph-conf-stmt-"));
    const multi = {
      error: "Kuzu runs one statement per query; pass one statement, not several joined by ';'",
      code: "query_failed",
    };
    expect(result).toEqual({
      outcomes: [multi, multi, { rows: [{ s: "a; b" }] }, { rows: [{ c: 2 }] }],
      ids: ["t:a", "t:b"],
    });
    expect(py("kuzu_statements", "-", "-")).toEqual(result);
  });

  it.skipIf(!live.get("kuzu"))("returns the same run_cypher values in both languages", async () => {
    const fromTs = await kuzuValues(tempKuzu("selfgraph-conf-values-"));
    const fromPy = py("kuzu_values", "-", "-") as typeof fromTs;
    const one = (v: unknown) => ({ rows: [{ v }] });
    expect(fromTs.agree).toEqual(fromPy.agree);
    expect(fromPy.wide).toEqual([
      one("9007199254740993"),
      one("-9223372036854775808"),
      one("18446744073709551615"),
      one("123456789012345678.5"),
      one("99999999999999999999999999999999999999"),
      one("1.50000000000000000000"),
      one([1, "9007199254740993"]),
      one({ a: "9007199254740993" }),
      one({ 1: "9007199254740993" }),
      one("9007199254740993"),
      { rows: [{ w: { pk: 1, big: "9007199254740993", u: 1.5, _label: "W", _id: { offset: 0, table: 8 } } }] },
      one(1.5),
    ]);
    expect(fromTs.wide.map((outcome) => (outcome as { code: string }).code)).toEqual(
      fromPy.wide.map(() => "inexact_value"),
    );
    expect(fromPy.subsecond).toEqual([
      one("2024-01-01T12:34:56.789123Z"),
      one("1969-12-31T23:59:59.999999Z"),
      one("2024-01-01T12:34:56.789123Z"),
      one("PT0.000001S"),
    ]);
    expect(fromTs.subsecond).toEqual([
      one("2024-01-01T12:34:56.789000Z"),
      one("1970-01-01T00:00:00Z"),
      one("2024-01-01T12:34:56.789000Z"),
      one("PT0S"),
    ]);
  });

  it("schema validation produces identical warnings in both languages", () => {
    const warnings = schemaWarnings();
    expect(warnings).toEqual(py("schema", "-", "-"));
    expect(warnings.consistency_errors.map((error) => error.field)).toEqual([
      "entities[1].name",
      "entities[0].parent",
      "relations[0].to.types[0]",
      "relations[1].type",
      "relations[0].from.max_count",
    ]);
    expect(warnings.neo4j_duplicate_errors).toEqual([
      {
        code: "invalid_argument",
        field: "entities[1].name",
        message: "invalid schema: entities[1].name: duplicate entity type 'Person'",
      },
      {
        code: "invalid_argument",
        field: "relations[1].type",
        message: "invalid schema: relations[1].type: duplicate relation type 'KNOWS'",
      },
      {
        code: "invalid_argument",
        field: "entities[2].name",
        message: "invalid schema: entities[2].name: duplicate entity type 'A'",
      },
      {
        code: "invalid_argument",
        field: "entities[1].name",
        message: "invalid schema: entities[1].name: duplicate entity type '__proto__'",
      },
      {
        code: "invalid_argument",
        field: "entities[1].name",
        message: "invalid schema: entities[1].name: duplicate entity type 'person'",
      },
      {
        code: "invalid_argument",
        field: "relations[1].type",
        message: "invalid schema: relations[1].type: duplicate relation type 'works at'",
      },
    ]);
    expect(warnings.ossie.warnings).toContain("the OneToMany multiplicity of relation LEADS are left out");
  });

  for (const { name: store } of specs) {
    it.skipIf(!live.get(store))(`${store}: superseding at both endpoints agrees in both languages`, async () => {
      const fromPy = py("supersede", store, uniqueNs("conf_sup_py"));
      const fromTs = await ts(store, uniqueNs("conf_sup_ts"), supersede, {
        schema: SUPERSEDE_SCHEMA,
        contradiction: "supersede",
      });
      expect(mask(fromTs)).toEqual(mask(fromPy));
      const ended = Object.values((fromTs as { versions: Record<string, unknown[][]> }).versions).map((v) => v[0]![3]);
      expect(ended.filter((at) => at !== null).sort()).toEqual(["2022-01-01T00:00:00Z", "2026-01-01T00:00:00Z"]);
      expect((fromTs as { undated_correction: unknown[][] }).undated_correction.map((v) => v[2])).toEqual([
        true,
        false,
      ]);
      const nakatomi = ids.relationId("person:kim", "WORKS_AT", "company:nakatomi");
      const moved = fromTs as { moved_later: unknown[][]; moved_later_valid: string[] };
      expect(moved.moved_later).toEqual([[1, false, nakatomi, "2022-01-01T00:00:00Z"]]);
      expect(moved.moved_later_valid).toEqual([nakatomi]);
      const parallel = (fromTs as { parallel_retirement: Record<string, Record<string, unknown[]>> })
        .parallel_retirement;
      expect(parallel.chronological!["relation:old"]).toEqual([1, false, "relation:new", "2020-02-15T00:00:00Z"]);
      expect(parallel.other_end_unread!["relation:f0"]).toEqual([1, false, "relation:f3", "2020-11-15T00:00:00Z"]);
      const apertureMia = ids.relationId("person:mia", "WORKS_AT", "company:aperture");
      const gap = fromTs as { moved_earlier_gap: unknown[][]; moved_earlier_gap_valid: string[] };
      expect(gap.moved_earlier_gap).toEqual([[1, false, apertureMia, "2014-01-01T00:00:00Z"]]);
      expect(gap.moved_earlier_gap_valid).toEqual([apertureMia]);
      const reasserted = fromTs as {
        reasserted_earlier: Record<string, unknown[][]>;
        reasserted_earlier_valid: string[];
      };
      expect(reasserted.reasserted_earlier.x![0]).toEqual([3, false, "relation:y", "2020-08-28T00:00:00Z"]);
      expect(reasserted.reasserted_earlier_valid).toEqual(["relation:y"]);
    });
  }

  for (const { name: store } of specs) {
    it.skipIf(!live.get(store))(`${store}: unmerging a merge with no source agrees in both languages`, async () => {
      const nsPy = uniqueNs("conf_um_py");
      const nsTs = uniqueNs("conf_um_ts");
      const fromPy = py("unmerge", store, nsPy);
      const fromTs = await ts(store, nsTs, unmerge, { resolver: "default" });
      expect(fromTs).toEqual(fromPy);
      expect(fromTs).toEqual({
        "person:bob": { source_count: 0, sources: [] },
        "person:robert": { source_count: 1, sources: ["s2"] },
      });
    });
  }
});
