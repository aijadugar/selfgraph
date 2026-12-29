---
name: selfgraph
description: >-
  Build and read a versioned knowledge graph from text with SelfGraph.
  Use for context graphs, typed facts, source passages, traversal, and code indexing,
  and as long-term memory for a coding agent through the MCP server.
---

# SelfGraph

Use the Python or TypeScript API. Calls are async; Python also has `SyncSelfGraph`.
Keep one namespace per tenant. Every read and write stays inside its namespace.
Ids are deterministic. `insert.facts` upserts idempotently; `create` fails for an
existing record, except that entity placeholders can be filled and retired relations reasserted.
To use the MCP server as your memory (when to recall, what to save), read `references/memory.md`.

## Setup

The default store is a local HydraDB node per project; SelfGraph starts it with `graph-node` or Docker (`--no-start-local` turns that off), and `--store sqlite` picks embedded SQLite.
SQLite needs no extra. Install `selfgraph[llm]` for extraction.
Configure the store and namespace before writing. `selfgraph init` checks the connection.
`selfgraph install` adds the MCP server and this directory to a supported agent config.
Use `selfgraph readiness` to check reachability and graph contents. The helper
`scripts/readiness.sh` finds the installed command (in an absolute PATH entry, or through
`python3 -m selfgraph` with the project kept off the import path) and forwards
connection flags to it. It never runs a copy inside the project, such as
`./.venv` or `node_modules`; run that one yourself when you trust it.
The helper needs a POSIX shell. On Windows, run `selfgraph readiness` with the
same flags, or `py -m selfgraph readiness` when only the Python package is installed.

## Choose a read

- `entities.find`: resolve a name or alias to ids.
- `search`: rank entities and passages without a walk.
- `neighbors`: inspect surroundings of a known id.
- `find_path`: connect two known ids.
- `retrieve`: collect passages and facts for a question.
- `check_answerable`: check whether the graph holds the question's terms.

Answer from returned context. With numbered retrieval, cite `[n]` and check the answer
with `graph.check_citations(answer, result)`. Missing evidence means the graph cannot support the answer.

## End to end

```python
import asyncio
from selfgraph import SelfGraph, SQLiteStore


async def main():
    async with SelfGraph(SQLiteStore("notes.sqlite"), extraction="regex") as graph:
        await graph.insert.text("Ann works at Acme.", source_id="note")
        result = await graph.retrieve("Ann")
        print(result.context)


asyncio.run(main())
```

The heuristic extractor is coarse. Ready facts avoid extraction; LLM extraction is opt-in.
Run `examples/retrieval.py` for the same workflow against a path you choose.

## Without an LLM key

With no LLM configured, extract the facts yourself instead of relying on the heuristic
extractor: give entities real types, name the relations, and pass them with the text.

```python
text = "Ann works at Acme."
await graph.insert.text(text, source_id="note", facts={"entities": [...], "relations": [...]})
```

Nothing is extracted. The text is still stored as the source, so passages, citations, and
`replace_source` keep working. Evidence that names no `source_id` cites the call's, so
`{"quote": "..."}` is enough. Copy each quote word for word from the text: a quote the text does not hold is dropped with a `quote_not_in_source` warning. CLI `selfgraph insert text TEXT --facts FILE`. The facts shape is in `references/writing.md`.

## Load details when needed

- Writes, schema, CRUD, resolution: `references/writing.md`.
- Search, citations, walks, and read controls: `references/retrieval.md`.
- Revisions and time filters: `references/time.md`; `examples/time.py`.
- Maintenance and dry runs: `references/maintenance.md`; `examples/maintenance.py`.
- Code indexing and impact: `references/code.md`; `examples/code.py`.
- Backends, CLI, MCP, errors, and TypeScript: `references/runtime.md`.
