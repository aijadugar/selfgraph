# AGENTS.md

Guidance for AI coding agents working in this repository. SelfGraph is an SDK,
in Python with a TypeScript port, that builds a versioned knowledge graph from
unstructured text and reads it back through typed lookups, traversal, and raw
Cypher. A schema can carry an ontology (terms, synonyms, definitions) that
grounds questions. Every capability is a ladder of tiers set by one `level`
option. Keep changes small, match the surrounding code, and respect the
invariants below.

## Setup and commands

- Python 3.10+. The core depends on `pydantic` and the `neo4j` Bolt driver.
- Install for development: `make dev` (both SDKs), or `pip install -e ".[dev,kuzu]"` for Python alone. `make test` runs both suites on SQLite, `make test-store STORE=<name>` on one store, and `make ci` what CI runs. Add `[llm]` to run extraction, `[tokenizer]` for token-aware chunking and budgets. BM25 seeding is built in, no extra needed.
- Build the package: `python -m build`.
- `typescript/` is a pure TypeScript port that derives the same ids, stores the same encoding, and versions, validates, and retrieves the same way (it has no spaCy path and no sync client). When you change ids, encoding, validation, retrieval, tiers, schema fields, or term matching in Python, port the change there and run `npm test` in `typescript/` with `SELFGRAPH_PY` set to a Python that has this checkout installed; the conformance test compares both sides byte for byte.
- Wire formats match across the two SDKs: result and schema keys, CLI flags, `SELFGRAPH_*` variables, MCP tool names and arguments, warning codes, error codes and text, and LLM prompts. The conformance pair (`typescript/test/conformance/py_side.py` and `ts_side.ts`) covers the deterministic paths, including `from_tables`, schema term forms, `check_answerable`, synonym seeding, and `graph.tiers`. Extend both sides when you add a deterministic behaviour. LLM tiers are covered by mirrored tests with a fake client, not by conformance.
- Run `pre-commit install` once; each commit runs ruff, zizmor, the PR gate tests, pyright, Biome, `tsc`, and the docs site build when their files change, and each push runs the static precheck rules, the TypeScript build, and the probes. The CI `lint` job runs the commit hooks on every file. Lint and format before pushing: `ruff check .` and `ruff format .` (config lives in `pyproject.toml`; the hooks run both). Ruff caps a function's cyclomatic complexity at 25 and Biome caps cognitive complexity at 25; the files listed in `per-file-ignores` and the Biome `overrides` are today's offenders, so split a function rather than adding a file there. The hooks also run pyright in basic mode over `src/selfgraph` and fails when the error count rises above `BASELINE` in `scripts/pyright_baseline.py`; when you fix type errors, lower it.
- In `typescript/`, lint and format with Biome before pushing: `npm run lint` checks and `npm run format` fixes (config lives in `typescript/biome.json`; the CI `lint` job runs `lint` and `typecheck`, and other jobs run `build` and `test`).
- The test suite lives in `tests/` and needs a graph backend: embedded SQLite, which the Python suite uses when no store is named, embedded Kuzu or LadybugDB, a Bolt server (Neo4j or Memgraph), FalkorDB, or HydraDB, selected with `SELFGRAPH_TEST_STORE` (or the first entry of `SELFGRAPH_TEST_STORES`, the TypeScript suite's plural selector); an unknown store name stops either suite. Backend connection details accept the TypeScript `SG_*` names first (`SG_NEO4J_URI`, `SG_NEO4J_PASSWORD`, `SG_MEMGRAPH_URI`, `SG_FALKOR_PORT`, `SG_HYDRADB_URI`, `SG_HYDRADB_TOKEN`), then the bare names (`NEO4J_URI`, `NEO4J_AUTH`, `CYPHER_URI`, `FALKOR_PORT`, `HYDRADB_URI`, `HYDRADB_TOKEN`), so one set of variables drives both suites. If you add tests, drive async code with `asyncio.run(...)` and do not add `pytest-asyncio`. Test an LLM or embedder tier with a small fake object that implements `generate` or `embed`, as `tests/test_tiers.py` does; never call a real model. On a pull request and on main, CI runs both suites on embedded Kuzu with the `tokenizer` extra installed, on Python 3.10 and Node 20, and the store tests on SQLite. The merge queue adds the newest Python and Node, the other systems, and every store, and a nightly run the versions between, so run `make test-store STORE=<name>` when you change a store. The Postgres store tests (`tests/test_pg_hydradb_store.py`, `typescript/test/pgHydradbStore.test.ts`) skip unless `SG_PG_HYDRADB_URI` names a Postgres with pg_hydradb; the CI `postgres` job builds pg_hydradb from the hydradb commit pinned in `ci.yml` (`HYDRADB_REF`) and runs them on Postgres 17, and in the merge queue also on 16.

## Architecture invariant

The SDK owns all logic. Merge, versioning, ID derivation, validation, and the
relation reads and retirements behind contradiction handling live in `_ops.py`
and the resource classes. A `GraphStore` implements graph primitives
(`upsert_node`, `create_edge`, `get_node`, `match_nodes`, `match_edges`,
`update_current_edge`, and so on); `_ops.py` calls only those and never writes
dialect. Each backend translates the primitives to its own engine: `CypherStore`
to standard openCypher over Bolt (`Neo4jStore` is the same store under the Neo4j name),
`FalkorDBStore` reusing the Cypher primitives over FalkorDB's Redis protocol,
`KuzuStore` to embedded Kuzu over one generic node table and one rel table with
json_extract filtering, `HydraDBStore` to HydraDB's dialect with integer surrogate keys and
auto-commit. Never put business logic in a store, and never make `_ops` backend-aware.

Where things live: `client.py` is the `SelfGraph` entry point. `tiers.py` holds the
capability ladders, the `level` presets, and the `max_tier` ceilings. `insert.py` is the
insert namespace, `schema.py` is the optional TBox that guides extraction and
validates inserts (`_neo4j_schema.py` converts it to and from the Neo4j graph
schema, `_tables.py` drafts one from table metadata, `_schema_import.py` reads one from an Apache Ossie ontology, `_export.py` renders it as one and
the graph as an Obsidian vault), `terms.py` maps schema terms to their
surface forms, `resolution.py` merges duplicate entities on insert, `contradiction.py`
is the LLM judge behind `contradiction="llm"`, `resources/` holds the
typed CRUD and `graph.maintenance` (with `_maintenance.py`), `extraction/` runs LLM
extraction, `retrieval.py` does seeded BFS/DFS/PageRank retrieval (BM25, schema synonym,
and embedder seeding) and the `check_answerable` check, `llm/` wraps the
LLM through litellm, `stores/` holds the backends (`_cypher.py` is the Cypher
primitive base, `cypher.py` holds `CypherStore` and `Neo4jStore`, `falkordb.py`, `kuzu.py`, `hydradb.py`),
and `runtime.py` is the shared factory
behind `cli.py` and `mcp/server.py`. The TypeScript port mirrors each Python module
in `typescript/src/` under the same name in camelCase, without the leading underscore
(`_neo4j_schema.py` is `neo4jSchema.ts`, `stores/hydradb_cloud.py` is
`stores/hydradbCloud.ts`, `code/_parse.py` is `code/parse.ts`). Private helpers with no
public surface (`_glob.py`, `_marks.py`, `_pattern.py`, `_payload.py`, `_execution.py`,
`_cypher_guard.py`, `_embedding_cache.py`, `_unicode.py` with `_unicode_data.py`,
`_tracing.py`, `_telemetry.py`) live in `typescript/src/internal/`. The rest differ:
`__init__.py` and `llm/base.py` are `index.ts` and `llm/index.ts`, `extraction/chunking.py`
is `chunking.ts`, `mcp/server.py` is `mcp.ts`, `mcp/spec.py` is `mcpSpec.ts`, `_human.py`
is `output.ts`, `stores/_cypher.py` is `stores/cypherPrimitives.ts`, and `stores/_local.py`
is `stores/localHydradb.ts`. `sync.py` and `studio/` have no TypeScript side.

A module that calls an LLM (`resolution.py`, `contradiction.py`) keeps the prompt and the
decision there and asks `_ops` for the reads and writes. `_ops` never calls an LLM or an
embedder.

## Conventions

- Put docstrings only on functions and methods, in doxygen form: a one-line summary, then `@param <name> (<type>)` and `@return (<type>)`. Do not write module-level or class-level docstrings. Thin pass-through methods take no docstring. Exception: classes and methods exported from the public `selfgraph` package may carry a class docstring and `Args:`/`Returns:` sections, so language servers can show them on hover.
- Do not write narration comments. Keep only functional pragmas such as `# type:`, `# noqa`, and `# pragma`.
- Do not use em dashes anywhere, in code or prose.
- Raise every new failure with a code: the class default, or a narrower `code=` (`{ code }` in TypeScript). A new code goes in `ErrorCode` and `HINTS` in `errors.py`, in `HINTS` in `errors.ts`, and in a `docs/errors.md` section; a new insert warning code goes in `WARNING_HINTS` in both SDKs and a warning section there. A hint is the first paragraph of its section, word for word, and `tests/test_errors.py` and `typescript/test/errors.test.ts` name any that drift. A hint says what to fix and leaves turning a check off to the user. Pass `field=` (`{ field }`) when one argument, key, or setting is at fault.
- Errors are read by agents as well as people. Name the id, namespace, or setting at fault in the message; a missing entity suggests a close id of its type. The API, CLI, and MCP give the same code, field, and hint for the same failure (MCP adds `tool`), and identical text in both SDKs. Never echo a password, token, or credentialed URI in a message, hint, or chained cause. A new code needs a real call that raises it in the "every code" tests of both SDKs.
- Models are pydantic. IDs are deterministic and every insert is an idempotent upsert; preserve both properties.
- Keep the public surface listed in each module's `__all__` and exposed through the typed resource classes.
- A graph option that users set also goes through `runtime.py` (`GraphSettings`, so `SELFGRAPH_*` reads it), the CLI flags, the MCP server, `SyncSelfGraph`, and the matching docs page. `level` and `max_tier` are the model to follow. `tests/test_settings_surfaces.py` and `typescript/test/settingsSurfaces.test.ts` walk every field; a field or `SelfGraph` option kept off a surface goes in their allow lists.
- Schema fields have two roles. An alias is rewritten to the schema name on write, so it changes ids. A synonym only matches question words and never changes what is stored. `certified`, `mappings`, and `definitions` are stored and returned, never executed.

## Tiers

Every capability is a ladder of tiers from light to powerful (`tiers.py`, `docs/tiers.md`).
When you add a tier:

- The `balanced` default stays free and deterministic. A tier that calls an LLM or an
  embedder is opt-in and sits above the `balanced` ceiling, so `max_tier` can cap it.
- Passing `llm=` turns on LLM extraction only. No other capability escalates because an
  LLM or an embedder is configured.
- A higher tier runs the lower ones first and takes only what they left undecided.
- Every tier writes the same ids and encoding. A tier never needs a migration.
- Add the tier to `LADDERS`, `PRESETS`, and `CEILINGS` in `tiers.py` and `tiers.ts`.
  Lower a requested tier to the cap first, then check its dependency, so a capped tier
  never raises for a missing LLM or embedder.
- Results report the tier that ran in `tiers` (`InsertResult`, `RetrievalResult`,
  `graph.tiers`): the engine that actually ran, and `custom` for a caller's own object.
- Bound an LLM tier's cost and document the bound. The contradiction judge makes one
  call per new relation that has a rival, and none for unchanged relations.

`docs/tiers.md` lists the rungs that are not built yet. Do not describe them as existing.

## Scope

SelfGraph builds and reads graphs through typed lookups, traversal, and raw
Cypher. A vector store, GraphRAG, English-to-Cypher, file parsing, and row-level
structured input are out of scope for the core. Do not add them or their
dependencies to the core. Embeddings are allowed only as a seeding tier over a
caller-supplied `Embedder`: the SDK ships no embedding model, and stores only the
entity vectors that seeding reuses, never a vector store or index.
Schema drafts read table metadata the caller passes, or a store's own catalog and registry (such as the pg_hydradb tables that `PgHydraDBStore.draft_schema` reads). A draft never reads user rows.

## Commits

Use short, one-line commit messages.

## Releases

Publishing a GitHub release runs `.github/workflows/publish.yml`, which picks the
registry from the tag. A `vX.Y.Z` tag publishes the Python package to PyPI; bump
`__version__` in `src/selfgraph/__init__.py` first. A `ts-vX.Y.Z` tag publishes
`typescript/` to npm; bump `version` in `typescript/package.json` and
`typescript/package-lock.json` first. Both jobs fail when the tag and the version
differ. The two SDKs are released on their own, so `__version__` and the npm
`version` may differ; nothing checks that they match. Before tagging, move the
Unreleased entries in `CHANGELOG.md` under the new version. Never publish by hand.

## Do not

- Do not add a runtime dependency to the core beyond `pydantic` and the `neo4j` driver. The precheck fails a new core dependency in either SDK unless a maintainer adds the `deps-ok` label.
- Do not put logic in a `GraphStore`; keep backend dialects inside the store, not in `_ops`.
- Do not reintroduce file or row-level structured-data ingestion, a vector store, or a bundled embedding model.
- Do not add em dashes, module docstrings, class docstrings outside the public surface, or narration comments.
- Do not make an LLM or embedder tier a default, or let a tier change ids or the stored encoding.
- Do not change one SDK without the other where the two must agree.
