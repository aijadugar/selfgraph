<p align="center">
  <img src="https://raw.githubusercontent.com/hydra-db/selfgraph/main/assets/logo.png" alt="SelfGraph" width="92" />
</p>

<h1 align="center">SelfGraph for TypeScript</h1>

<p align="center">
  <b>Turn unstructured text into a queryable, versioned knowledge graph.</b><br/>
  One graph API over any graph database. A native TypeScript port of the Python SDK.
</p>

## Why SelfGraph

- **Text in, graph out.** Extract entities and relations with any LLM through the AI SDK, or without one.
- **Any graph database.** HydraDB (the default, a local node per project), embedded SQLite, Neo4j, Memgraph, FalkorDB, or embedded Kuzu, behind one API.
- **History built in.** Relation and preference changes are versioned, newer facts can retire older ones, and you can read the graph as of any past time. A changed entity name, alias, or external id keeps no history.
- **No vector store.** Retrieval walks the graph from keyword matches and returns the source passages.
- **Same graph as Python.** Both SDKs derive the same ids and storage, so either can read what the other wrote.

## Install

```bash
npm install @hydradb/selfgraph                        # embedded SQLite, Neo4j, Memgraph, and HydraDB
npm install @hydradb/selfgraph kuzu                   # plus embedded Kuzu
npm install @hydradb/selfgraph ai @ai-sdk/anthropic   # plus LLM extraction (any AI SDK provider)
```

Node 20 or newer, ESM and CommonJS. It runs on servers only, not in a browser. **SQLite (`SQLiteStore`) requires Node 22.13 or newer** because it uses the built-in `node:sqlite`; an older Node raises `missing_package` for it, so use Kuzu there with `--store kuzu` (or `SELFGRAPH_STORE=kuzu`). Other optional packages (FalkorDB, js-tiktoken, the MCP SDK) and the provider list are in [TypeScript](https://github.com/hydra-db/selfgraph/blob/main/docs/typescript.md#install).

Each store needs this package next to `@hydradb/selfgraph`:

| Store | Package to install |
|-------|--------------------|
| `SQLiteStore` | none; **requires Node 22.13+** (built-in `node:sqlite`) |
| `HydraDBStore` (the default), `HydraDBCloudStore`, `Neo4jStore`, `CypherStore` (Memgraph) | none; `neo4j-driver` is a dependency |
| `KuzuStore` | `kuzu` |
| `LadybugStore` | `@ladybugdb/core` |
| `FalkorDBStore` | `falkordb` |
| `PgHydraDBStore` | `pg` |

## Quickstart

The examples use top-level `await`, so run them as an ES module: set `"type": "module"` in `package.json` or name the file `.mts`.

The type declarations reference `Symbol.asyncDispose`. With `skipLibCheck: false`, or to use `await using` in your code, use `@types/node` 20 or newer, or add `"esnext.disposable"` to `lib` in `tsconfig.json`.

Start with `SelfGraph` and a store such as `SQLiteStore`, `HydraDBStore`, or `Neo4jStore`.
Use `Schema` to define entity and relation types and `Extraction` to describe structured facts.
Both are zod schemas, not classes: pass a plain object, and validate one with `Schema.parse(value)` or `Extraction.parse(value)` instead of `new`.
Declare a schema kept in a variable with `satisfies Schema`, as in [Schema](https://github.com/hydra-db/selfgraph/blob/main/docs/schema.md#typescript).
Resource methods return typed results. Import the other types and helpers as you need them.

No server and no LLM, with `npm install @hydradb/selfgraph` on Node 22.13 or newer:

```ts
import { SelfGraph, SQLiteStore } from "@hydradb/selfgraph";

const graph = new SelfGraph(new SQLiteStore("graph.sqlite"));
try {
  await graph.insert.facts({
    entities: [
      { type: "Person", name: "Jane Doe" },
      { type: "Company", name: "Acme" },
    ],
    relations: [{ from_entity: "person:jane-doe", type: "WORKS_AT", to_entity: "company:acme" }],
  });

  const result = await graph.retrieve("who works at Acme");
  console.log(result.context);
} finally {
  await graph.close();
}
```

The first run can print two lines on stderr that are safe to ignore. Node 22
prints `ExperimentalWarning: SQLite is an experimental feature` when
`SQLiteStore` loads `node:sqlite`. Without the `js-tiktoken` package, SelfGraph
logs `js-tiktoken is not installed; token counts and chunks fall back to a length
estimate`, and runs with estimated token counts; `npm install js-tiktoken` gives
exact ones.

These entities derive the ids `person:jane-doe` and `company:acme` from their
`type` and `name`. See [Ids](https://github.com/hydra-db/selfgraph/blob/main/docs/resources.md#ids) for the id contract and explicit ids.

With an LLM and a server:

```ts
import { Neo4jStore, SelfGraph } from "@hydradb/selfgraph";

const graph = new SelfGraph(new Neo4jStore("bolt://localhost:7687", { auth: ["neo4j", "password"] }), {
  llm: { provider: "anthropic", model: "claude-sonnet-5-5" },
});
try {
  await graph.insert.text("Soham prefers HydraDB. The team picked it for temporal history.");
  const result = await graph.retrieve("which database and why");
  console.log(result.context);
} finally {
  await graph.close();
}
```

Close the graph when you are done: an open server connection keeps Node running. `await using graph = ...` closes it for you, but needs TypeScript 5.2+ or Node 24+.

## Backends

HydraDB requires version 0.6.0 or later. See [Run HydraDB locally](https://github.com/hydra-db/selfgraph/blob/main/docs/quickstart.md#run-hydradb-locally).

```ts
import { CypherStore, FalkorDBStore, HydraDBStore, KuzuStore, Neo4jStore, SQLiteStore } from "@hydradb/selfgraph";

new Neo4jStore("bolt://localhost:7687", { auth: ["neo4j", "password"] });
new CypherStore("bolt://localhost:7687", { auth: ["user", "password"] }); // Memgraph and other Bolt engines
new FalkorDBStore("localhost", 6379);
new SQLiteStore("graph.sqlite");                                          // embedded
new KuzuStore("graph.kuzu");                                              // embedded, needs the kuzu package
new HydraDBStore("bolt://127.0.0.1:7687", { auth: ["neo4j", "<token>"] });
```

See [backends](https://github.com/hydra-db/selfgraph/blob/main/docs/backends.md) to configure from settings or add your own store.

## CLI and MCP

```bash
npx @hydradb/selfgraph --store neo4j --uri bolt://localhost:7687 insert text "Jane runs Acme." --source-id notes
npx @hydradb/selfgraph --store neo4j --uri bolt://localhost:7687 mcp
```

The CLI and MCP server match the Python ones. Stdio MCP clients do not pass your shell environment, so set the connection in `env`. This entry uses Neo4j. For the default store, a local HydraDB node per project, leave out `SELFGRAPH_STORE` and `SELFGRAPH_URI`, and the first tool call starts the node with `graph-node` or Docker; for embedded SQLite, which needs nothing running, set `SELFGRAPH_STORE` to `sqlite`; for embedded Kuzu, set `SELFGRAPH_STORE` to `kuzu` and add `kuzu` to the `npm install` line below (or run `selfgraph install`, which does both steps). Install the server into a folder of its own with `npm install --prefix ~/.selfgraph/mcp @hydradb/selfgraph @modelcontextprotocol/sdk@1` and start it by absolute path, never through `npx`, which runs a `node` or `sh` found in the `node_modules/.bin` of the folder the agent opens. On Windows use the absolute path of `node.exe` as the command and the folder's `node_modules\@hydradb\selfgraph\dist\cli.js` as the first argument:

```json
{
  "mcpServers": {
    "selfgraph": {
      "command": "/home/you/.selfgraph/mcp/node_modules/.bin/selfgraph",
      "args": ["mcp"],
      "env": {
        "SELFGRAPH_STORE": "neo4j",
        "SELFGRAPH_URI": "bolt://localhost:7687",
        "SELFGRAPH_AUTH": "neo4j:password"
      }
    }
  }
}
```

## Documentation

The [documentation index](https://github.com/hydra-db/selfgraph/blob/main/docs/index.md) links to concepts, tutorial chapters with TypeScript examples, and reference. The [TypeScript reference](https://github.com/hydra-db/selfgraph/blob/main/docs/typescript.md) covers SDK differences and development commands. Runnable scripts are in [examples](https://github.com/hydra-db/selfgraph/tree/main/typescript/examples).

## License

Apache-2.0.
