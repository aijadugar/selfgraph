<p align="center">
  <img src="https://raw.githubusercontent.com/hydra-db/selfgraph/main/assets/logo.png" alt="" width="92" />
</p>

<h1 align="center">SelfGraph</h1>

<p align="center">
  <b>The last framework you and your agent need to turn any text into context graphs.</b><br/>
  Open source, for Python and TypeScript.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/python-3.10%2B-3776AB?logo=python&logoColor=white" alt="Python 3.10+" />
  <img src="https://img.shields.io/badge/node-20%2B-3178C6?logo=typescript&logoColor=white" alt="TypeScript, Node 20+" />
  <img src="https://img.shields.io/badge/license-Apache--2.0-3DA639" alt="License Apache-2.0" />
  <a href="https://pepy.tech/projects/selfgraph"><img src="https://static.pepy.tech/personalized-badge/selfgraph?period=total&amp;units=INTERNATIONAL_SYSTEM&amp;left_color=BLACK&amp;right_color=GREEN&amp;left_text=downloads" alt="PyPI Downloads" /></a>
  <a href="https://discord.gg/HcBKJHXmnu"><img src="https://img.shields.io/badge/Discord-join-5865F2?logo=discord&logoColor=white" alt="Discord" /></a>
</p>

<!-- mcp-name: io.github.hydra-db/selfgraph-memory -->

SelfGraph reads text, docs and code and stores them as a context graph: entities, the relations between them, the passage each fact came from, and when it was true. Agents query it over MCP. Your code queries it through the SDK. It runs on the graph database you already have and needs no vector store.

## Set up your agent

Run this in your project folder, then restart the agent:

```bash
uv tool install "selfgraph[mcp]"   # or: pipx install "selfgraph[mcp]"
selfgraph install claude           # or cursor, codex, vscode, gemini, windsurf
selfgraph analyze claude           # or: install it and index the code and docs in one go
```

Or paste this to your agent:

```text
Set up SelfGraph in this project.
Read https://raw.githubusercontent.com/hydra-db/selfgraph/main/docs/agents.md and follow it.
```

You need Python 3.10 or newer. Each project gets its own graph in a local HydraDB node, which needs Docker or HydraDB's `graph-node`. With neither, install picks SQLite. To see the graph, run [`selfgraph studio`](https://github.com/hydra-db/selfgraph/blob/main/docs/studio.md).

## What your agent can do

| Task | Tool |
|------|------|
| Find facts and the passages behind them | `retrieve` |
| Save text or facts | `insert_text`, `insert_facts` |
| Check that the graph can answer a question | `check_answerable` |
| Check the citations in an answer | `check_citations` |
| Read what was true, or known, on a past date | `retrieve` with `as_of` or `known_at` |
| See what changed | `graph_diff` |
| See what a code change can break, in 18 languages | `index_code`, `code_impact` |
| Keep a folder of docs in the graph | `sync_folder` |

The last two need `--tools write`. See [every tool](https://github.com/hydra-db/selfgraph/blob/main/docs/mcp.md#tools).

## Quickstart

```bash
pip install selfgraph              # in a virtual environment
```

This needs no server and no LLM:

```python
import asyncio

from selfgraph import SelfGraph, SQLiteStore


async def main() -> None:
    async with SelfGraph(store=SQLiteStore("graph.sqlite")) as graph:
        await graph.insert.text("Jane Doe works at Acme.", source_id="notes")
        result = await graph.retrieve("who works at Acme")
        print(result.context)


asyncio.run(main())
```

It prints the context to pass to your model, with the source passage first:

```text
SOURCE | Jane Doe works at Acme.
GRAPH | Jane Doe -[RELATED_TO]-> Acme
GRAPH | Acme [Thing]
GRAPH | Jane Doe [Thing]
```

To get typed entities and relations from text, install `selfgraph[llm]` and pass [`llm=`](https://github.com/hydra-db/selfgraph/blob/main/docs/providers.md). To store facts you already have, use [`insert.facts`](https://github.com/hydra-db/selfgraph/blob/main/docs/inserting.md).

For TypeScript on Node 20 or newer, run `npm install @hydradb/selfgraph` and see the [TypeScript guide](https://github.com/hydra-db/selfgraph/blob/main/typescript/README.md).

## FAQ

### What is a context graph?

A graph of entities and relations that also keeps where each fact came from and when it was true. An agent can answer from it and show the source.

### Which graph databases does SelfGraph support?

HydraDB, Neo4j, Memgraph and FalkorDB as servers, and SQLite, LadybugDB and Kuzu embedded. See [backends](https://github.com/hydra-db/selfgraph/blob/main/docs/backends.md).

### Does SelfGraph need an LLM or a vector database?

No. Without an LLM it extracts with spaCy or a regex, and it finds passages by keyword and by walking the graph. You can add an LLM or an embedder for each step. See [tiers](https://github.com/hydra-db/selfgraph/blob/main/docs/tiers.md).

### What happens when a fact changes?

By default both facts stay. If your schema allows only one value, you get a warning. Add `contradiction="supersede"` and the new fact retires the old one, which stays readable with `as_of`. See [facts that change](https://github.com/hydra-db/selfgraph/blob/main/docs/schema.md#facts-that-change).

### How do I upgrade from 0.3?

Install the `kuzu` extra, run `selfgraph migrate` in each project, then run `selfgraph install` again. See [upgrading](https://github.com/hydra-db/selfgraph/blob/main/docs/upgrading.md#upgrade-steps).

## Documentation

- Start: [agent guide](https://github.com/hydra-db/selfgraph/blob/main/docs/agents.md), [quickstart](https://github.com/hydra-db/selfgraph/blob/main/docs/quickstart.md), [tutorial](https://github.com/hydra-db/selfgraph/blob/main/docs/tutorial/index.md), [examples](https://github.com/hydra-db/selfgraph/tree/main/examples)
- Build: [inserting](https://github.com/hydra-db/selfgraph/blob/main/docs/inserting.md), [schema](https://github.com/hydra-db/selfgraph/blob/main/docs/schema.md), [ontology](https://github.com/hydra-db/selfgraph/blob/main/docs/ontology.md), [code graphs](https://github.com/hydra-db/selfgraph/blob/main/docs/code.md)
- Query: [retrieval](https://github.com/hydra-db/selfgraph/blob/main/docs/retrieval.md), [answering safely](https://github.com/hydra-db/selfgraph/blob/main/docs/trust.md), [diffs](https://github.com/hydra-db/selfgraph/blob/main/docs/diffs.md)
- Run: [CLI](https://github.com/hydra-db/selfgraph/blob/main/docs/cli.md), [MCP server](https://github.com/hydra-db/selfgraph/blob/main/docs/mcp.md), [production](https://github.com/hydra-db/selfgraph/blob/main/docs/production.md), [errors](https://github.com/hydra-db/selfgraph/blob/main/docs/errors.md), [reference](https://github.com/hydra-db/selfgraph/blob/main/docs/reference/index.md)

## Telemetry

SelfGraph sends anonymous usage counts to HydraDB, never graph data, queries or text. Turn it off with `SELFGRAPH_TELEMETRY=false` or `DO_NOT_TRACK=1`. See [what is sent](https://github.com/hydra-db/selfgraph/blob/main/docs/telemetry.md).

## Contributing

Start with an approved issue; see [CONTRIBUTING.md](https://github.com/hydra-db/selfgraph/blob/main/CONTRIBUTING.md). Join us on [Discord](https://discord.gg/HcBKJHXmnu).

## License

Apache-2.0.
