# Troubleshooting

Find what you see below. A failed call also prints a code and a hint, and
[Errors](errors.md#codes) has a section for each code.

## Check the setup

Run this in the project folder. It names the store and the namespace in use,
and says whether the store answers and holds data.

```bash
selfgraph readiness
```

To see more, add `-v` to a command for its warnings, or `-vv` for debug
messages too.

## The graph looks empty

| Cause | What to do |
|-------|------------|
| Nothing was saved yet | `readiness` stays `not ready` until the first save. |
| Another folder | With no store set, each project has [its own local node](backends.md#the-local-hydradb-node). Run the command in the folder the agent works in. |
| Another namespace | Names match exactly, so `Project-A` is not `project_a`. The `similar_namespace` line of `readiness` names a close match that holds data. Pass it with `--namespace`. |
| Another store | An agent uses the settings in its MCP entry's `env`. Your shell uses its own flags and `SELFGRAPH_*` variables. [Make them match](mcp.md#connection-settings). |

## `retrieve` returns nothing

Read `reason` in the result.

| `reason` | Means |
|----------|-------|
| `empty_graph` | The namespace holds nothing. See [above](#the-graph-looks-empty). |
| `no_terms` | The query has only stopwords and question words, such as `where is it`. Name what you look for. |
| `stored_later` | The query matches only entities, records, or passages stored after `as_of` or `known_at`, or all the given `entity_ids` were stored later, so the graph held none of them then. |
| `no_seeds_matched` | No entity matched the words of the query. Name an entity, or add [synonyms](ontology.md#terms) to the schema. |
| `no_visible_context` | Entities matched, but nothing passed the read's time and size limits. Check `as_of` and `budget_tokens`. |

`check-answerable` lists the words of a question that the graph does not cover
([answering safely](trust.md#check_answerable)).

## Every entity is a `Thing`

The text was read without an LLM, and the insert warned with
[`basic_extraction`](errors.md#basic_extraction). [Set an LLM](providers.md), or
let your agent pass the [facts with the text](inserting.md#facts-with-their-text).

## The store does not open

| Code | Usual cause |
|------|-------------|
| [`store_not_started`](errors.md#store_not_started) | Neither `graph-node` nor Docker is on `PATH`, or Docker is not running. |
| [`store_locked`](errors.md#store_locked) | Another process has the database file open. |
| [`store_unreachable`](errors.md#store_unreachable) | The server is down, or the host or port is wrong. |
| [`store_auth_failed`](errors.md#store_auth_failed) | The credentials are missing or were rejected. |
| [`store_migration_required`](errors.md#store_migration_required) | The project still has a graph from 0.3 in a Kuzu file. |

## The agent has no SelfGraph tools

1. Restart the agent. It reads its MCP config when it starts.
2. Run `selfgraph install claude --dry-run`, with your agent's name, to see what
   install would change. Run it without `--dry-run` to write it.
3. If only some tools are missing, the server leaves them out. The default
   [profile](mcp.md#tool-profiles) is `core`, and a
   [read-only](mcp.md#read-only-mode) server has no tool that writes.

## Report a bug

Open an [issue](https://github.com/hydra-db/selfgraph/issues/new/choose) with the
output of `selfgraph --version`, the store you use, the error code and message,
and the smallest commands that show it. Leave out secrets and private data.
