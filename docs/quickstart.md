# Quickstart

Build a graph, read an entity back, iterate a type, and retrieve context. This
uses the embedded SQLite store, so there is no server to start, no
extra to install, and no LLM to configure. Use Python 3.10 or newer, in a
virtual environment ([install](install.md)). Upgrading from 0.3? See
[upgrading from 0.3](upgrading.md#upgrade-steps).

```bash
pip install selfgraph
```

```python
import asyncio

from selfgraph import SelfGraph, SQLiteStore


async def main() -> None:
    async with SelfGraph(store=SQLiteStore("graph.sqlite")) as graph:
        await graph.insert.facts({
            "entities": [
                {"type": "Person", "name": "Jane Doe"},
                {"type": "Company", "name": "Acme"},
            ],
            "relations": [
                {"from_entity": "person:jane-doe", "type": "WORKS_AT", "to_entity": "company:acme"},
            ],
        })

        jane = await graph.entities.get("person:jane-doe")
        if jane is not None:
            print(jane.name, jane.type)

        async for company in graph.entities.iterate(type="Company"):
            print(company.name)

        result = await graph.retrieve("who works at Acme")
        print(result.context)


asyncio.run(main())
```

It prints:

```text
Jane Doe Person
Acme
GRAPH [unsourced] | Jane Doe -[WORKS_AT]-> Acme
GRAPH | Acme [Company]
GRAPH | Jane Doe [Person]
```

`retrieve` returns context to pass to a model, not an answer. `GRAPH` lines are
entities and relations; `SOURCE` lines quote the passages they came from, so
facts inserted without text show only `GRAPH` lines, marked `[unsourced]`. See
[context format](retrieval.md#context-format).

These entities derive the ids `person:jane-doe` and `company:acme` from their
`type` and `name`. See [Ids](resources.md#ids) for the id contract and explicit ids.

## The graph object

`SelfGraph(store=...)` takes a [backend](backends.md).

- `async with` initializes the store on entry and closes it on exit.
- Without `async with`, the store initializes on first use. Call
  `await graph.close()` yourself.
- `namespace=` (default `default`) keeps several graphs in one store. You can
  pass the same store object to one `SelfGraph` per namespace; `close()` closes
  the store when the last of them closes.
  `await graph.namespaces()` lists the ones that hold data, with entity and
  relation counts.
  For one graph per user or request, see
  [many users in one app](production.md#many-users-in-one-app).

`SyncSelfGraph` has the same API without `await`. Each method, including those
under `graph.entities` and the other resources, takes the same parameters and
returns the same types, so editors and type checkers see them:

```python
from selfgraph import SQLiteStore, SyncSelfGraph

with SyncSelfGraph(store=SQLiteStore(":memory:")) as graph:
    graph.entities.create("Acme", "Company")
```

Each call blocks until it ends. Called from async code, it blocks that event
loop for the whole call, so async code should use `SelfGraph`. One lock runs
calls from several threads one at a time.

To use one graph from both sides, wrap it with `SyncSelfGraph.from_graph(graph)`,
or read `sync_graph.graph` for the `SelfGraph` behind a `SyncSelfGraph`. Blocking
calls run on the wrapper's own event loop, and closing either one closes the
graph. Await the calls still running on your event loop before you close the
wrapper there, since closing it blocks that loop while it waits for them. On
SQLite, Kuzu and LadybugDB both sides can be used. On a server store (Neo4j,
Memgraph, FalkorDB, HydraDB), use the graph from one side only, because its
connections belong to the event loop that opened them.

To build the store and LLM config from settings or environment variables, use
`SelfGraph.connect(store=..., uri=..., auth=...)` or `SelfGraph.from_env()`. See
[From settings](backends.md#from-settings).

Continue with [time-aware reads, superseding facts, and entity resolution](tutorial/index.md).

## Run HydraDB locally

With no store and no URI, SelfGraph already uses a local HydraDB node per
project, and starts it with `graph-node` from `PATH` or with Docker ([the local HydraDB node](backends.md#the-local-hydradb-node)). Run one yourself
when you want a node shared by several projects or a build from source.

Use HydraDB 0.6.0 or newer. The fastest way is the published Docker image: one
`docker run` command, with no Rust toolchain. Follow
[Run with Docker](https://github.com/hydra-db/hydradb/blob/main/README.md#run-with-docker)
in the HydraDB repository. On Linux, do its `chown` step too, or the node exits
with `Permission denied`. To build from source instead, follow
[Run a local node](https://github.com/hydra-db/hydradb/blob/v0.6.0/README.md#run-a-local-node)
to configure local storage and the token file, then start
`cargo run --locked --features server-runtime --bin graph-node`.
Both listen on Bolt at `127.0.0.1:7687` and keep the token in `.hydradb/auth-token`.

In a second shell, in the folder that holds `.hydradb/`, export the token and connection settings.

```bash
export SELFGRAPH_STORE=hydradb
export SELFGRAPH_URI=bolt://127.0.0.1:7687
export SELFGRAPH_AUTH="$(cat .hydradb/auth-token)"
```

Install the Python SDK with `pip install selfgraph`. Save the snippet as
`connect.py` and run `python connect.py`.

```python
import asyncio

from selfgraph import SelfGraph


async def main() -> None:
    async with SelfGraph.from_env():
        print("Connected to HydraDB")


asyncio.run(main())
```

Install the TypeScript SDK with `npm install @hydradb/selfgraph`. Save the
snippet as `connect.mjs` and run `node connect.mjs`.

```javascript
import { SelfGraph } from "@hydradb/selfgraph";

const graph = SelfGraph.fromEnv();
try {
  await graph.initialize();
  console.log("Connected to HydraDB");
} finally {
  await graph.close();
}
```
