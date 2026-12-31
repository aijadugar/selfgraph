# TypeScript

`@hydradb/selfgraph` on npm is a pure TypeScript port of the Python SDK. It needs
Node 20+ and ships ESM and CommonJS. It runs on servers only, not in a browser.
The examples use top-level `await`, which needs an ES module: set
`"type": "module"` in `package.json` or name the file `.mts`.

Both SDKs derive the same ids, store the same properties in the same encoding,
and version the same way. Either SDK can read and extend a graph the other wrote.
The test suite checks this byte for byte on every backend. The [package
README](https://github.com/hydra-db/selfgraph/blob/main/typescript/README.md) has
the quickstart.

## Install

```bash
npm install @hydradb/selfgraph
```

This covers Neo4j, the openCypher family, and HydraDB, with no native addon. Each
optional feature is a peer package:

| Package | Adds |
|---------|------|
| `koffi` | Sandboxed MCP reads of folders and SCIP files on macOS and Windows. |
| `kuzu` | The embedded Kuzu backend (a native addon). |
| `@ladybugdb/core` | The embedded LadybugDB backend, the maintained fork of Kuzu ([Backends](backends.md#ladybugdb)). |
| `falkordb` | The FalkorDB backend. |
| `ai` (6 or newer) plus a provider such as `@ai-sdk/anthropic` | LLM text extraction. |
| `js-tiktoken` | Token-aware chunking and budgets. |
| `@modelcontextprotocol/sdk` | The MCP server. |
| `@opentelemetry/api` | OpenTelemetry spans ([Tracing](tracing.md)). |
| `web-tree-sitter` plus the grammar packages of your languages | [Code](code.md#typescript-install) indexing, at the versions in `package.json`. |

The package is for servers: it has no browser build. An app that imports the
SDK bundles with esbuild, as ESM or CommonJS, which the test suite checks; other
bundlers are not tested.
The bundle loads these peers from `node_modules` at run time rather than
including them, so install the ones you use where the bundle runs. The same goes
for the `neo4j-driver` dependency, which loads only when a Neo4j, Memgraph, or
HydraDB store opens.

LLM extraction needs `ai` plus the package for your `provider`:

| `provider` | Package |
|------------|---------|
| `anthropic` | `@ai-sdk/anthropic` |
| `openai`, `azure` | `@ai-sdk/openai`, `@ai-sdk/azure` |
| `google`, `gemini` | `@ai-sdk/google` |
| `vertex`, `vertex_ai` | `@ai-sdk/google-vertex` |
| `bedrock` | `@ai-sdk/amazon-bedrock` |
| `mistral`, `groq`, `xai`, `deepseek`, `cohere`, `cerebras`, `perplexity` | `@ai-sdk/<provider>` |
| `togetherai`, `together_ai`; `fireworks`, `fireworks_ai` | `@ai-sdk/togetherai`; `@ai-sdk/fireworks` |
| `openrouter` | `@openrouter/ai-sdk-provider` |
| `gateway` | `@ai-sdk/gateway` |
| `ollama`, or any other name with `base_url` | `@ai-sdk/openai-compatible` |

The type declarations reference `Symbol.asyncDispose`. With `skipLibCheck: false`,
or to use `await using` in your code, use `@types/node` 20 or newer, or add
`"esnext.disposable"` to `lib` in `tsconfig.json`.

The type declarations are checked with TypeScript 5.5 and newer; older
versions are not supported. The `@hydradb/selfgraph/mcp` and
`@hydradb/selfgraph/testing` entry points are found only through the package's
`exports`, so they need `moduleResolution` `node16`, `nodenext`, or `bundler`.
With `node10` (the old `node`), `tsc` reports
`TS2307: Cannot find module '@hydradb/selfgraph/mcp'`.

## Naming

Method names are camelCase, and options go in a trailing object. Model fields and
option keys keep their Python names (`from_entity`, `event_time`, `next_cursor`,
`budget_tokens`). So facts JSON, MCP payloads, and these docs carry over
unchanged. The exceptions are camelCase: the server options of `runStdio` and
`runHttp` (`maintenanceEvery`, `maintenancePrune`, `allowedHosts`), and some
[store options](backends.md#store-options), such as `busyTimeout`,
`connectionTimeout`, and `poolSize`.

| Python | TypeScript |
|--------|------------|
| `SelfGraph(store=..., llm=..., namespace=...)` | `new SelfGraph(store, { llm, namespace })` |
| `SelfGraph.from_env()` / `SelfGraph.connect(...)` | `SelfGraph.fromEnv()` / `SelfGraph.connect({...})` |
| `graph.run_cypher(q, params)` | `graph.runCypher(q, params)` |
| `graph.query(plan)` | `graph.query(plan)` |
| `graph.entities.create(name, type, id=..., properties=...)` | `graph.entities.create(name, type, { id, properties })` |
| `graph.relations.versions(id, newest_first=False)` | `graph.relations.versions(id, { newest_first: false })` |
| `graph.retrieve(q, max_nodes=100)` | `graph.retrieve(q, { max_nodes: 100 })` |
| `graph.neighbors(id, depth=2)`, `graph.find_path(a, b, direction="out")` | `graph.neighbors(id, { depth: 2 })`, `graph.findPath(a, b, { direction: "out" })` |
| `neighbors_mermaid(result)`, `neighbors_dot(result)` | `neighborsMermaid(result)`, `neighborsDot(result)` |
| `graph.code.impact(id, direction="out", max_depth=3)` | `graph.code.impact(id, { direction: "out", max_depth: 3 })` |
| `graph.code.change_impact(diff, max_depth=3)` | `graph.code.changeImpact(diff, { max_depth: 3 })` |
| `graph.code.unused(skip_tests=True)` | `graph.code.unused({ skip_tests: true })` |
| `graph.code.commits(roots, revisions="main..HEAD")` | `graph.code.commits(roots, { revisions: "main..HEAD" })` |
| `async for e in graph.entities.iterate()` | `for await (const e of graph.entities.iterate())` |
| `async with SelfGraph(...) as graph` | `await using graph = new SelfGraph(...)` |
| `entity_id(type, name)` | `entityId(type, name)` (also `relationId`, `preferenceId`, `decisionId`, `profileId`, `normalizeRelType`; other helpers under `ids`) |
| `Schema.from_neo4j_ontology(data)`, `schema.to_neo4j_ontology()` | `fromNeo4jOntology(data)`, `toNeo4jOntology(schema)` |
| `Schema.from_tables(tables, name="sales")` | `fromTables(tables, { name: "sales" })` |
| `SelfGraph(store, level="light", max_tier="balanced", embedder=e)`, `graph.tiers` | `new SelfGraph(store, { level: "light", max_tier: "balanced", embedder: e })`, `graph.tiers` |
| `schema.to_ossie()`, `Schema.from_ossie(document)` | `toOssie(schema)`, `fromOssie(document)` |
| `schema.to_ogs()`, `Schema.from_ogs(document)` | `toOgs(schema)`, `fromOgs(document)` |
| `(await graph.diff(since)).timeline()` | `diffTimeline(await graph.diff(since))` |
| `graph.check_answerable(q, terms=[...])`, `graph.readiness()`, `graph.namespaces()`, `graph.export_obsidian()`, `graph.export_facts()`, `graph.export_snapshot()`, `graph.import_snapshot(rows)`, `graph.drop_namespace(dry_run=True)`, `graph.suggest_schema(extend=True)` | `graph.checkAnswerable(q, { terms: [...] })`, `graph.readiness()`, `graph.namespaces()`, `graph.exportObsidian()`, `graph.exportFacts()`, `graph.exportSnapshot()`, `graph.importSnapshot(rows)`, `graph.dropNamespace({ dry_run: true })`, `graph.suggestSchema({ extend: true })` |
| `graph.relations.certify(id, by="hr")` | `graph.relations.certify(id, { by: "hr" })` |

`await using` needs TypeScript 5.2+ or Node 24+. In plain JavaScript on Node 20
to 22, call `await graph.close()` in a `finally` block.

**Values.** Timestamps are `Date` objects. Inputs also accept ISO text.
`JSON.stringify` on a result writes each `Date` with milliseconds only, so the
microseconds the graph stores are lost; `toJsonable` keeps them. To read stored
JSON back as a typed result, parse it and turn the time fields back into `Date`
objects yourself, for example with `new Date(entity.created_at)`; the package has
no helper for it, and a string property that looks like a time stays a string. A `null`
inside `properties` removes that key. The `steps`, `alternative_entities`, and
`remove_properties` options take arrays; a `Set` or generator raises
`ValidationError`, as a non-list does in Python. Some options read `null` as
left out where Python raises `invalid_argument` for `None`, such as `limit` on
`entities.list`, `depth` and `direction` on `neighbors`, and `replace_source`,
`chunking`, and `force` on `insert.text`. The number options of `retrieve`
refuse `null` in both.

**Updates.** An omitted field keeps its value. `null` behaves as `None` does in
Python:

- On a decision, relation, or preference, `null` keeps the value. Remove a
  decision or preference field by naming it in `clear`.

## Differences

**LLM.**

- `llm` takes an `LLMConfig`, any AI SDK model object such as
  `anthropic("claude-sonnet-5-5")`, or an `LLMClient`. Python goes through
  litellm.
- `provider: "gateway"` with `model: "openai/gpt-4o"` routes any vendor through
  the Vercel AI Gateway (`AI_GATEWAY_API_KEY` or `api_key`).
- `provider: "openai"` with `base_url` targets any OpenAI-compatible endpoint.
- The `google` provider reads `api_key`, then `GOOGLE_GENERATIVE_AI_API_KEY`,
  `GEMINI_API_KEY`, or `GOOGLE_API_KEY`. A prebuilt `google(...)` model reads only
  `GOOGLE_GENERATIVE_AI_API_KEY`.
- A custom `LLMClient` gets a different zod `output` schema per pass, and must
  answer the one it is given.

**Extraction.**

- There is no spaCy path. Without an LLM, `insert.text` uses the regex fallback.
  `extraction: "spacy"` is accepted and runs as `"regex"`, and `graph.tiers.extraction`
  reads `"regex"` wherever Python reads `"spacy"` (the balanced level, for one).
  When Python with a spaCy model and TypeScript sync the same graph, each side
  sees the other's extraction settings as changed, extracts every source again,
  and retires what the other extracted, on every sync, with an
  [`extraction_settings_changed`](errors.md#extraction_settings_changed)
  warning. Pin `extraction: "regex"` (or one LLM) on both sides.
- Token counting uses js-tiktoken once `loadTokenizer()` has loaded it. It
  returns `{ countTokens, chunkText, exact }`. Without js-tiktoken, `exact` is
  `false`, counts and chunks use the character estimate and differ from Python
  with tiktoken, and the first load logs one warning. `setTokenizer(encoder)`
  uses your encoder, or `null` for the character estimate. `chunkMarkdown` uses the same tokenizer,
  and a `tokens` chunk has no `section` key where Python's `Chunk.section` is `None`.

**Lifecycle.**

- There is no `SyncSelfGraph`. `new SelfGraph(...)`, `SelfGraph.connect(...)`,
  and `SelfGraph.fromEnv()` are synchronous. The first call connects.
- `retrieve`, `search` and `runCypher` take `signal`, an `AbortSignal`. When it
  fires, the call rejects with the signal's reason. Python cancels the task instead.
- An unclosed graph on a server store (Neo4j, Memgraph, HydraDB, FalkorDB) keeps
  the Node process alive through its open connections. An unclosed Kuzu graph
  does not.

**Other.**

- `SQLiteStore` needs Node 22.13 or later ([SQLite](backends.md#sqlite)).
- Warnings go through `setLogger`, not Python's `logging`
  ([logging](errors.md#warnings-and-logging)).
- `FalkorDBStore(host, port, options)` accepts only `graph`, `read_only`, `read_timeout`, `username`,
  `password`, `socket`, `name`, `pingInterval`, `disableClientInfo`,
  `clientInfoTag`, and `retryWritesOnConnectionLoss`. Python passes any FalkorDB
  client keyword through.
- `runCypher` returns an integer beyond `Number.MAX_SAFE_INTEGER` as a `bigint`.
  `HydraDBCloudStore` rounds it instead, since the API replies in JSON.
  Pass rows through `toJsonable()` before `JSON.stringify`.
- `callTool` runs an MCP tool without a server.

## CLI and MCP

`npx @hydradb/selfgraph` (installed: `selfgraph`) takes the same flags, commands,
and `SELFGRAPH_*` variables as the Python [CLI](cli.md), and prints the same
JSON. `npx @hydradb/selfgraph mcp` serves the same [MCP tools](mcp.md#tools).

## Known issues

- HydraDB writes its Bolt handshake reply in more than one packet, and
  neo4j-driver for JavaScript does not reassemble it. SelfGraph joins the packets
  before the driver reads them. When it cannot reach the driver's connection class,
  such as in a bundled app, a query retries a failed handshake with jitter. This
  is safe because nothing has run yet.
- The `kuzu` npm package is deprecated upstream. The Python SDK depends on the
  same release.
  `LadybugStore` runs the same store on `@ladybugdb/core`.

To work on the package, see [TypeScript development](maintainers/typescript.md).
