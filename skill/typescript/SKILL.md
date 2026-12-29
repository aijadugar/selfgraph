---
name: selfgraph
description: >-
  Build and read a versioned knowledge graph from text with SelfGraph.
  Use for context graphs, typed facts, source passages, traversal, and code indexing,
  and as long-term memory for a coding agent through the MCP server.
---

# SelfGraph

Use the TypeScript API from `@hydradb/selfgraph`. Calls are async.
Keep one namespace per tenant. Every read and write stays inside its namespace.
Ids are deterministic. `insert.facts` upserts idempotently; `create` fails for an
existing record, except that entity placeholders can be filled and retired relations reasserted.
To use the MCP server as your memory (when to recall, what to save), read `references/memory.md`.

## Setup

Run `npm install @hydradb/selfgraph`; the embedded SQLite store needs Node 22.13 or newer and
no extra package. Add `ai` with a provider package such as `@ai-sdk/anthropic` for extraction.
Configure the store and namespace before writing. `npx selfgraph init` checks the connection.
`npx selfgraph install` adds the MCP server and this directory to a supported agent config.
Use `npx selfgraph readiness` to check reachability and graph contents. The helper
`scripts/readiness.sh` finds the installed command (in an absolute PATH entry, or through
`python3 -m selfgraph` with the project kept off the import path) and forwards
connection flags to it. It never runs a copy inside the project, such as
`./.venv` or `node_modules`; run that one yourself when you trust it.

## Choose a read

- `entities.find`: resolve a name or alias to ids.
- `search`: rank entities and passages without a walk.
- `neighbors`: inspect surroundings of a known id.
- `findPath`: connect two known ids.
- `retrieve`: collect passages and facts for a question.
- `checkAnswerable`: check whether the graph holds the question's terms.

Answer from returned context. With numbered retrieval, cite `[n]` and check the answer
with `graph.checkCitations(answer, result)`. Missing evidence means the graph cannot support the answer.

## End to end

```ts
import { SelfGraph, SQLiteStore } from "@hydradb/selfgraph";

const graph = new SelfGraph(new SQLiteStore("notes.sqlite"), { extraction: "regex" });
try {
  await graph.insert.text("Ann works at Acme.", { source_id: "note" });
  const result = await graph.retrieve("Ann");
  console.log(result.context);
} finally {
  await graph.close();
}
```

The heuristic extractor is coarse. Ready facts avoid extraction; LLM extraction is opt-in.

## Without an LLM key

With no LLM configured, extract the facts yourself instead of relying on the heuristic
extractor: give entities real types, name the relations, and pass them with the text.

```ts
const text = "Ann works at Acme.";
await graph.insert.text(text, { source_id: "note", facts: { entities: [{ type: "Person", name: "Ann" }], relations: [] } });
```

Nothing is extracted. The text is still stored as the source, so passages, citations, and
`replace_source` keep working. Evidence that names no `source_id` cites the call's, so
`{ quote: "..." }` is enough. Copy each quote word for word from the text: a quote the text does not hold is dropped with a `quote_not_in_source` warning. CLI `npx selfgraph insert text TEXT --facts FILE`.
The facts shape is in `references/writing.md`.

## Load details when needed

The references show Python calls. TypeScript takes the same wire fields and option names,
with camelCase methods and `null` for `None`; see `references/runtime.md`.

- Writes, schema, CRUD, resolution: `references/writing.md`.
- Search, citations, walks, and read controls: `references/retrieval.md`.
- Revisions and time filters: `references/time.md`.
- Maintenance and dry runs: `references/maintenance.md`.
- Code indexing and impact: `references/code.md`.
- Backends, CLI, MCP, errors, and TypeScript: `references/runtime.md`.
