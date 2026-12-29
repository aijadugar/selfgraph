# Tiers

Each capability runs at a tier. Higher tiers cost more. One option, `level`,
sets them all, and you can set any one yourself.

The default level is `balanced`. Its default tiers are free and deterministic.
See the [naming glossary](naming.md) for level and tier names.

```python
from selfgraph import LLMConfig, SelfGraph, SQLiteStore

store = SQLiteStore("graph.sqlite")
llm = LLMConfig(provider="anthropic", model="claude-sonnet-5-5")
text = "Jane Doe works at Acme."
graph = SelfGraph(store=store)                                # level="balanced"
graph = SelfGraph(store=store, level="light")
graph = SelfGraph(store=store, llm=llm, level="max")
graph = SelfGraph(store=store, llm=llm, contradiction="llm")  # one capability
await graph.insert.text(text, resolver="fuzzy")               # one call
print(graph.tiers)
```

```typescript
import { type LLMConfig, SelfGraph, SQLiteStore } from "@hydradb/selfgraph";

const store = new SQLiteStore("graph.sqlite");
const llm: LLMConfig = { provider: "anthropic", model: "claude-sonnet-5-5" };
const text = "Jane Doe works at Acme.";
let graph = new SelfGraph(store); // level: "balanced"
graph = new SelfGraph(store, { level: "light" });
graph = new SelfGraph(store, { llm, level: "max" });
graph = new SelfGraph(store, { llm, contradiction: "llm" }); // one capability
await graph.insert.text(text, { resolver: "fuzzy" }); // one call
console.log(graph.tiers);
```

## Ladders

Cheapest tier first.

| Capability | Tiers | Set with |
|------------|-------|----------|
| Extraction | `off`, `regex`, `spacy`, `llm` | `extraction=` on the graph or an insert |
| [Resolution](resolution.md) | `exact`, `default`, `fuzzy`, `llm` | `resolver=` on the graph or an insert |
| [Contradictions](schema.md#contradictions) | `off`, `warn`, `supersede`, `llm` | `contradiction=` on the graph or a write |
| [Retrieval seeds](retrieval.md#seeding-tiers) | `bm25`, `synonyms`, `embeddings` | `seeds=` on the graph or a `retrieve` |
| [Traversal](retrieval.md) | `bfs`, `dfs`, `ppr` | `strategy=` on a `retrieve` |
| [Reranking](retrieval.md#reranking) | `off`, `lexical`, `embeddings` | `rerank=` on the graph or a `retrieve` |

## What each level picks

| Capability | `light` | `balanced` (default) | `max` |
|------------|---------|----------------------|-------|
| Extraction | `regex` | `spacy` if installed, else `regex` | `llm` |
| Resolution | `exact` | `default` | `llm` |
| Contradictions | `warn` | `warn` | `llm` |
| Retrieval seeds | `bm25` | `synonyms` | `embeddings` with an `embedder=`, else `synonyms` |
| Traversal | `bfs` | `bfs` | `ppr` |
| Reranking | `off` | `off` | `embeddings` with an `embedder=`, else `lexical` |

With `llm=` set, extraction uses the LLM at every level, `light` and `balanced`
included; pass `extraction="regex"` or `"spacy"` to keep it off (see [Rules](#rules)).

`level="max"` needs an LLM and raises `ValidationError` without one. So do
`resolver="llm"`, `contradiction="llm"`, and `extraction="llm"`.
`seeds="embeddings"` and `rerank="embeddings"` need an `embedder=`.
These checks run after the [cost cap](#cost-cap), so a tier the cap lowers
never raises. The CLI and the MCP server run them at startup and exit with code 2.

## Rules

**No silent escalation.** Passing `llm=` makes the LLM tiers available. It does
not switch them on. Passing `provider=` makes its reranker available the same
way: retrieval calls `provider.rerank` only where reranking would otherwise run
`embeddings`, such as `level="max"`. The one exception is extraction:
`insert.text` uses the LLM when one is passed, at any level. Pass
`extraction="regex"` or `"spacy"` to keep it off, or `"off"` to
[extract nothing](inserting.md#without-extraction).

**Cascade.** A higher tier runs the lower ones first and takes only what they
could not decide. The `llm` resolver asks the model only about names in a middle
similarity band. The `llm` contradiction tier judges only relations that no
`max_count` rule covers.

**One data model.** Every tier writes the same ids and encoding. Changing a tier
needs no migration and no re-insert.

**Determinism.** Inserts are idempotent and reproducible at every tier below the
LLM tiers. An LLM tier can decide differently on a rerun.

## Cost cap

`max_tier` is a ceiling no capability climbs past, whatever the level or a
per-call option asks for. A tier above the ceiling is lowered to it, not
rejected.

```python
graph = SelfGraph(store=store, llm=llm, level="max", max_tier="balanced")
```

```typescript
const capped = new SelfGraph(store, { llm, level: "max", max_tier: "balanced" });
```

| `max_tier` | Extraction | Resolution | Contradictions | Seeds | Reranking |
|------------|------------|------------|----------------|-------|-----------|
| `light` | `regex` | `exact` | `supersede` | `bm25` | `lexical` |
| `balanced` | `spacy` | `fuzzy` | `supersede` | `synonyms` | `lexical` |
| `max` (default) | `llm` | `llm` | `llm` | `embeddings` | `embeddings` |

With `level="balanced"`, resolution defaults to `default`. The `balanced` cost
cap also permits `resolver="fuzzy"` when explicitly selected.

`max_tier="balanced"` guarantees no LLM or embedder call from the built-in
tiers. A custom `extractor=`, resolver, or `reranker=` object is yours and is not capped.

## Model-backed tasks

Set `llm_tasks` on `SelfGraph` in either SDK. Every task accepts an object with
optional `enabled` and `model` fields. The LLM tasks also take `max_tokens`, the
most output tokens per call; a task without it uses the graph `llm` value, and
then the default of 8192. The same JSON works with `--llm-tasks`
(inline or a JSON file) and `SELFGRAPH_LLM_TASKS` for CLI and MCP startup.

```json
{
  "entities": {"model": "provider/extraction-model", "max_tokens": 4000},
  "preferences": {"enabled": false},
  "decisions": {"enabled": false},
  "resolution": {"enabled": true, "model": "provider/resolution-model"},
  "contradiction": {"enabled": true, "model": "provider/judge-model"},
  "seeds": {"enabled": true, "model": "provider/vector-model"}
}
```

Use the `provider/model` shorthand for `llm`, `embedder`, or a task's `model`.
Replace the placeholders with a provider and model installed and configured for
your SDK. Use a full LLM config object for explicit credentials or endpoint
settings. An LLM task model with the same provider as the graph's `llm` inherits
its `api_key` and `base_url` when it does not set them, so `--llm-api-key` and
`--llm-base-url` given once reach every pass. A model from another provider
uses only its own settings. SDK callers can
also pass existing client objects or create a library-backed embedder with
`build_embedder` in Python or `buildEmbedder` in TypeScript.

The `relations`, `preferences`, and `decisions` passes also take `quotes`. Set it to
`true` to [check each fact against a quote](inserting.md#checking-facts-against-a-quote).

The extraction passes use `llm` as their fallback. On the LLM extraction tier
all four passes start enabled. Setting any pass to `enabled: true` selects LLM
extraction by default, so provide a model for each remaining enabled pass or
set the graph's `llm`. LLM extraction with all four passes disabled raises
`ValidationError` (`invalid_setting`) when the graph is built; set `extraction`
to `regex` to extract without an LLM. Configure custom extraction through `extractor`.

Resolution and contradiction also fall back to the graph's `llm`. Seeding and
reranking fall back to `embedder`, with independent model overrides. For these
four tasks, `enabled: true` selects the model-backed tier by default.
Explicit tier selections still apply, subject to `max_tier`. Setting
`enabled: false` skips an extraction pass or limits that task to its built-in
balanced ceiling, even when a per-call option asks for its model-backed tier.

| Task | SDK calls per operation |
|------|-------------------------|
| `entities`, `relations`, `preferences`, `decisions` | One per chunk per enabled pass. Disabling two yields two calls per chunk. At the default concurrency of four, two enabled passes allow up to eight calls in flight. |
| `resolution` | At most three per candidate by default, only for unresolved matches in the similarity band. An explicit resolver can set `max_questions`. |
| `contradiction` | At most one per new or changed relation with eligible rivals, and zero for unchanged relations. |
| `seeds` | One query embedding plus batches of up to 64 entity texts with no stored vector for the current text and model per scanned page. |
| `rerank` | One query embedding plus batches of up to 64 texts, the candidate passages (up to about 100) and the graph records, whenever embedding reranking runs. |

These counts apply per SDK attempt. An LLM call that gets a 408, 409, 429 or
5xx response is retried up to `max_retries` times, and the underlying libraries
may split an embedding batch to meet a provider's limit.

## Which tier ran

`graph.tiers` holds the level, the cap, and each capability's effective default
tier, including fallbacks. Extraction reports `regex` when the requested engine
is unavailable. Seeding reports `bm25` without a schema, and caller-supplied
extractors report `custom` in both the graph and insert result.
Every result names the tiers that produced it:

```python
result = await graph.insert.text("Ann works at Acme.")
result.tiers   # {"extraction": "regex", "resolution": "default", "contradiction": "warn"}
found = await graph.retrieve("Ann")
found.tiers    # {"seeds": "bm25", "traversal": "bfs", "rerank": "off"}
```

```typescript
const result = await graph.insert.text("Ann works at Acme.");
result.tiers; // {"extraction": "regex", "resolution": "default", "contradiction": "warn"}
const found = await graph.retrieve("Ann");
found.tiers; // {"seeds": "bm25", "traversal": "bfs", "rerank": "off"}
```

`extraction` reports the engine that ran, so it is `regex` when spaCy is not
installed. `seeds` is `bm25` when the graph has no schema to take synonyms
from. A custom extractor, resolver, or reranker reports `custom`. A merge also records its
own signal in `MergeRecord.reason`, and a retired relation records what retired
it in `invalidated_by`.

## CLI and MCP

| | CLI | Environment |
|---|-----|-------------|
| Level | `--level` | `SELFGRAPH_LEVEL` |
| Cost cap | `--max-tier` | `SELFGRAPH_MAX_TIER` |

The MCP server reads the same settings. The CLI and MCP server take no
`embedder` object, but a `seeds` or `rerank` task with a `model` in
[`--llm-tasks`](#model-backed-tasks) or `SELFGRAPH_LLM_TASKS` gives them
`embeddings` seeding and reranking.
