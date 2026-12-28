<p align="center">
  <img src="https://raw.githubusercontent.com/hydra-db/selfgraph/main/assets/logo.png" alt="" width="92" />
</p>

<h1 align="center">SelfGraph</h1>

<p align="center">
  <b>Graph memory for agents.</b><br/>
  Ask why. Get the decision and the lines that prove it.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/python-3.10%2B-3776AB?logo=python&logoColor=white" alt="Python 3.10+" />
  <img src="https://img.shields.io/badge/node-20%2B-3178C6?logo=typescript&logoColor=white" alt="TypeScript, Node 20+" />
  <img src="https://img.shields.io/badge/license-Apache--2.0-3DA639" alt="License Apache-2.0" />
  <a href="https://pepy.tech/projects/selfgraph"><img src="https://static.pepy.tech/personalized-badge/selfgraph?period=total&amp;units=INTERNATIONAL_SYSTEM&amp;left_color=BLACK&amp;right_color=GREEN&amp;left_text=downloads" alt="PyPI Downloads" /></a>
  <a href="https://discord.gg/HcBKJHXmnu"><img src="https://img.shields.io/badge/Discord-join-5865F2?logo=discord&logoColor=white" alt="Discord" /></a>
</p>

## Set up your agent

<!-- mcp-name: io.github.hydra-db/selfgraph-memory -->

Paste this to your agent:

```text
Set up SelfGraph as your memory in this project.
Read https://raw.githubusercontent.com/hydra-db/selfgraph/main/docs/agents.md and follow it.
```

Or run it yourself in the project folder, then restart the agent:

```bash
uv tool install "selfgraph[mcp]"   # or: pipx install "selfgraph[mcp]"
selfgraph install claude           # or cursor, codex, vscode, gemini, windsurf
selfgraph analyze claude           # or: install it and index the code and docs in one go
selfgraph studio                   # watch what it saves
```

You need Python 3.10 or newer. Each project gets its own graph in a local HydraDB node, started with HydraDB's `graph-node` or Docker. With neither, install picks embedded SQLite. Upgrading from 0.3? See [Upgrading from 0.3](#upgrading-from-03).

| Your agent can | With |
|----------------|------|
| Recall facts and the passages behind them | `retrieve` |
| Save a note, with or without an LLM | `insert_text`, `insert_facts` |
| Ask why: the decision, its reason, and what was passed over | `retrieve` |
| Check that the graph can answer before it does | `check_answerable` |
| Check the citations in its answer | `check_citations` |
| Read what was true, or known, on a past date | `as_of`, `known_at` |
| See what changed | `graph_diff` |
| See what a code change can break, in 18 languages | `index_code`, `code_impact` (`--tools write`) |
| Keep a folder of docs in the graph | `sync_folder` (`--tools write`) |

It runs on HydraDB, Neo4j, Memgraph, FalkorDB, SQLite, or Kuzu, and needs no vector store.

To see what the agent saves, run [`selfgraph studio`](https://github.com/hydra-db/selfgraph/blob/main/docs/studio.md) in the project folder. It opens the graph in a local web app.

See the [agent guide](https://github.com/hydra-db/selfgraph/blob/main/docs/agents.md) and [every tool](https://github.com/hydra-db/selfgraph/blob/main/docs/mcp.md#tools).

## Use it from code

```bash
uv venv && . .venv/bin/activate    # on Windows: .venv\Scripts\activate
uv pip install selfgraph           # HydraDB (the default), embedded SQLite, Neo4j, and Memgraph
uv pip install "selfgraph[llm]"    # plus LLM extraction
```

Without uv, use `python3 -m venv .venv` and `pip install`. For other extras, see [install](https://github.com/hydra-db/selfgraph/blob/main/docs/install.md). For TypeScript (Node 20 or newer), see [typescript/README.md](https://github.com/hydra-db/selfgraph/blob/main/typescript/README.md).

## Quickstart

No server and no LLM:

```python
import asyncio

from selfgraph import SelfGraph, SQLiteStore


async def main() -> None:
    async with SelfGraph(store=SQLiteStore("graph.sqlite")) as graph:
        await graph.insert.facts(
            {
                "entities": [
                    {"type": "Person", "name": "Jane Doe"},
                    {"type": "Company", "name": "Acme"},
                ],
                "relations": [
                    {"from_entity": "person:jane-doe", "type": "WORKS_AT", "to_entity": "company:acme"},
                ],
            }
        )
        result = await graph.retrieve("who works at Acme")
        print(result.context)


asyncio.run(main())
```

It prints:

```text
GRAPH [unsourced] | Jane Doe -[WORKS_AT]-> Acme
GRAPH | Acme [Company]
GRAPH | Jane Doe [Person]
```

`retrieve` returns context to pass to a model, not an answer. `GRAPH` lines are
entities and relations; `SOURCE` lines quote the passages they came from, so
facts inserted without text show only `GRAPH` lines, marked `[unsourced]`. See
[context format](https://github.com/hydra-db/selfgraph/blob/main/docs/retrieval.md#context-format).

These entities derive the ids `person:jane-doe` and `company:acme` from their
`type` and `name`. See [Ids](https://github.com/hydra-db/selfgraph/blob/main/docs/resources.md#ids) for the id contract and explicit ids.

Shorter snippets after the quickstart assume `graph`, an open `SelfGraph` as in the quickstart, and an async context such as `python -m asyncio`, so top-level `await` works. Every other name is imported or defined in the snippet or in an earlier one on the same page.

With an LLM and a server:

```python
from selfgraph import LLMConfig, Neo4jStore, SelfGraph

async with SelfGraph(
    store=Neo4jStore("bolt://localhost:7687", auth=("neo4j", "password")),
    llm=LLMConfig(provider="anthropic", model="claude-sonnet-5-5"),
) as graph:
    await graph.insert.text("Soham prefers HydraDB. The team picked it for temporal history.")
    result = await graph.retrieve("which database and why")
    print(result.context)
```

`SyncSelfGraph` has the same API without `await`. Without an LLM, `insert.text` falls back to spaCy or a simple regex pass; see [inserting](https://github.com/hydra-db/selfgraph/blob/main/docs/inserting.md).

## Levels

`level` sets the tier of every capability. The default, `balanced`, is free and deterministic.

| Capability | `light` | `balanced` (default) | `max` |
|------------|---------|----------------------|-------|
| Extraction | regex | spaCy, else regex | LLM |
| Entity resolution | `exact` | `default` | `llm` |
| Contradictions | warn on schema limits | warn on schema limits | LLM-judged, no schema needed |
| Retrieval seeds | BM25 | BM25 plus schema synonyms | plus embeddings, with your embedder |
| Traversal | BFS | BFS | PageRank |

```python
from selfgraph import LLMConfig, SelfGraph, SQLiteStore

store = SQLiteStore("graph.sqlite")
llm = LLMConfig(provider="anthropic", model="claude-sonnet-5-5")
graph = SelfGraph(store=store, llm=llm, level="max")  # everything on
graph = SelfGraph(store=store, llm=llm, contradiction="llm")  # one capability
graph = SelfGraph(store=store, llm=llm, level="max", max_tier="balanced")  # cap: no LLM calls
print(graph.tiers)
```

- Passing `llm=` turns on LLM extraction only. Every other LLM tier is opt-in.
- A higher tier runs the lower ones first and sends only the undecided cases up, so cost follows the hard cases.
- Every tier writes the same ids and encoding. Changing a tier needs no migration.
- Each result reports the tiers that produced it in `result.tiers`.

See [tiers](https://github.com/hydra-db/selfgraph/blob/main/docs/tiers.md).

## Facts that change

A newer fact can retire an older one. Set `from.max_count: 1` on `WORKS_AT` in the schema
to keep one employer per person with `supersede`. This runs with `pip install selfgraph`:

```python
import asyncio

from selfgraph import SelfGraph, SQLiteStore

schema = {
    "relations": [
        {"type": "WORKS_AT", "from": {"types": ["Person"], "max_count": 1}, "to": {"types": ["Company"]}},
    ],
}


async def main() -> None:
    async with SelfGraph(store=SQLiteStore(":memory:"), schema=schema, contradiction="supersede") as graph:
        await graph.entities.create("Ann", "Person")
        await graph.entities.create("Acme", "Company")
        await graph.entities.create("Globex", "Company")
        await graph.relations.create("person:ann", "WORKS_AT", "company:acme", event_time="2020-01-01")
        await graph.relations.create("person:ann", "WORKS_AT", "company:globex", event_time="2022-01-01")

        now = await graph.retrieve("where does Ann work")
        then = await graph.retrieve("where does Ann work", as_of="2021-06-01")
        print(now.subgraph.relations[0].to_entity)  # company:globex
        print(then.subgraph.relations[0].to_entity)  # company:acme


asyncio.run(main())
```

The retired relation keeps its history and records what replaced it. See [contradictions](https://github.com/hydra-db/selfgraph/blob/main/docs/schema.md#contradictions), and [`graph.diff`](https://github.com/hydra-db/selfgraph/blob/main/docs/retrieval.md#changes-between-known-times) for what changed between two times.

## Ontology

A schema can carry synonyms, certified definitions, and where each term's data lives. `check_answerable` then grounds a question in those terms before an agent answers:

```python
schema = {
    "entities": [
        {
            "name": "Company",
            "synonyms": ["employer", "firm"],
            "definitions": [{"name": "headcount", "expression": "count(Person)", "synonyms": ["staff size"]}],
        }
    ]
}
graph = SelfGraph(store=store, schema=schema)
await graph.insert.facts({"entities": [{"name": "Acme", "type": "Company"}]})

report = await graph.check_answerable("What is the staff size of the firm Acme by ad spend?")
report.missing  # ["ad", "spend"]
await graph.retrieve("which employers")  # seeds Company entities through the synonym
```

`Schema.from_tables` drafts a schema from table and column metadata, with no database connection. See [ontology](https://github.com/hydra-db/selfgraph/blob/main/docs/ontology.md).

## Backends

HydraDB requires version 0.6.0 or later. See [Run HydraDB locally](https://github.com/hydra-db/selfgraph/blob/main/docs/quickstart.md#run-hydradb-locally).

```python
from selfgraph import CypherStore, FalkorDBStore, HydraDBStore, KuzuStore, Neo4jStore, SQLiteStore

Neo4jStore("bolt://localhost:7687", auth=("neo4j", "password"))
CypherStore("bolt://localhost:7687", auth=("user", "password"))  # Memgraph and other Bolt engines
FalkorDBStore(host="localhost", port=6379)  # needs the falkordb extra
SQLiteStore("graph.sqlite")  # embedded, needs no extra
KuzuStore("graph.kuzu")  # embedded, needs the kuzu extra
HydraDBStore("bolt://127.0.0.1:7687", auth=("neo4j", "<token>"))
```

See [backends](https://github.com/hydra-db/selfgraph/blob/main/docs/backends.md) to configure from settings or add your own store.

## CLI and MCP

```bash
selfgraph --store sqlite insert text "Jane runs Acme." --source-id notes
selfgraph --store sqlite retrieve "who runs Acme" --context-only
```

To keep a folder of notes in the graph, run `selfgraph sync notes/ --watch`. See [`sync`](https://github.com/hydra-db/selfgraph/blob/main/docs/cli.md#sync).

[`selfgraph studio`](https://github.com/hydra-db/selfgraph/blob/main/docs/studio.md) opens the graph in a local web app. It needs the `mcp` extra.

`selfgraph install` writes the MCP config for you. By hand, set the connection in `env`, since clients do not pass your shell environment:

```json
{
  "mcpServers": {
    "selfgraph": {
      "command": "selfgraph",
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

## Upgrading from 0.3

SelfGraph 0.3 kept every project's graph in one Kuzu file, `~/.selfgraph/default.kuzu`. Now each project has its own HydraDB node, and a project refuses to open with `store_migration_required` until you copy the graph into it. In each project where your agent uses SelfGraph, run:

```bash
uv tool install "selfgraph[mcp,kuzu]" --force   # or: pipx install --force "selfgraph[mcp,kuzu]"
cd path/to/your/project
selfgraph migrate                               # copy the 0.3 graph into this project's node
selfgraph install claude                        # name the agents you set up before
```

Then restart the agent. In a virtual environment, use `pip install -U "selfgraph[mcp,kuzu]"` for the first line. The `kuzu` extra is needed only to read the old file. `selfgraph install` again is needed because the agent's MCP entry from 0.3 does not start this release's node.

`selfgraph migrate` copies all of `~/.selfgraph/default.kuzu`, every namespace, into the project where you run it. Each project you migrate gets its own copy. To start a project empty instead, run `selfgraph --store hydradb init` there once. Keep `~/.selfgraph/default.kuzu` until every project is migrated. [Switching from Kuzu or SQLite](https://github.com/hydra-db/selfgraph/blob/main/docs/backends.md#switching-from-kuzu-or-sqlite) has the details.

## Documentation

[Agent guide](https://github.com/hydra-db/selfgraph/blob/main/docs/agents.md), [quickstart](https://github.com/hydra-db/selfgraph/blob/main/docs/quickstart.md), [tutorial](https://github.com/hydra-db/selfgraph/blob/main/docs/tutorial/index.md), [examples](https://github.com/hydra-db/selfgraph/tree/main/examples), [CLI](https://github.com/hydra-db/selfgraph/blob/main/docs/cli.md), [answering safely](https://github.com/hydra-db/selfgraph/blob/main/docs/trust.md), [errors](https://github.com/hydra-db/selfgraph/blob/main/docs/errors.md), [code](https://github.com/hydra-db/selfgraph/blob/main/docs/code.md), [preferences](https://github.com/hydra-db/selfgraph/blob/main/docs/resources.md#preferences), and [reference](https://github.com/hydra-db/selfgraph/blob/main/docs/reference/index.md).

## Telemetry

SelfGraph sends anonymous usage counts (operation names, timings, error codes) to HydraDB, never graph data, queries or text. Turn it off with `SELFGRAPH_TELEMETRY=false` or `DO_NOT_TRACK=1`. See [usage telemetry](https://github.com/hydra-db/selfgraph/blob/main/docs/telemetry.md) for the exact payload.

## Contributing

Contributions start with an approved issue; see [CONTRIBUTING.md](https://github.com/hydra-db/selfgraph/blob/main/CONTRIBUTING.md). Join us on [Discord](https://discord.gg/HcBKJHXmnu).

## License

Apache-2.0.
