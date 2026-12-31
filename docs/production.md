# Running in production

The [quickstart](quickstart.md) gets one person to a local graph. This page is for
putting SelfGraph behind an app with many users, or hosting one MCP server for a
team. It links to the other pages for the details.

## Many users in one app

Open one store for the whole app and one `SelfGraph` per user or request, each in
its own namespace. A namespace is a separate graph in the same store: ids, reads,
retrieval, and maintenance stay inside it.

```python
from selfgraph import Neo4jStore, SelfGraph

store = Neo4jStore("bolt://db:7687", auth=("neo4j", "<password>"))
app_graph = SelfGraph(store=store)


async def answer(user_id: str, question: str) -> str:
    async with SelfGraph(store=store, namespace=f"user:{user_id}") as graph:
        result = await graph.retrieve(question)
        return result.context
```

```ts
import { Neo4jStore, SelfGraph } from "@hydradb/selfgraph";

const store = new Neo4jStore("bolt://db:7687", { auth: ["neo4j", "<password>"] });
const appGraph = new SelfGraph(store);

async function answer(userId: string, question: string): Promise<string> {
  await using userGraph = new SelfGraph(store, { namespace: `user:${userId}` });
  return (await userGraph.retrieve(question)).context;
}
```

- **One store.** A store holds the connection pool, so build it once and share
  it. Building a `SelfGraph` on it is cheap.
- **Close each per-request graph.** Closing it waits for its writes and frees it.
  The store closes only when the last graph on it closes, so keep one graph open
  for the life of the app (`app_graph` above) and close it at shutdown. A closed
  store cannot be reused ([backends](backends.md)).
- **Pick the namespace on the server.** Build it from the signed-in user, never
  from a value the client sends.

### What a namespace does not separate

A namespace keeps honest callers apart. It is not access control:

- [`run_cypher`](backends.md#raw-cypher) is not scoped to the namespace and can
  read every namespace in the store. Do not pass user text to it. The MCP server
  leaves it out when it is [pinned](mcp.md#pinning-the-namespace) or
  [read-only](mcp.md#read-only-mode).
- Anyone with the store login can read and change every namespace.
- The MCP `use_namespace` tool switches to any namespace unless the server is
  pinned.

When users must not be able to reach each other's data even through a bug or a
leaked login, give each one a HydraDB [`tenant`](backends.md#store-options), a
separate graph inside the node, or a separate database with its own login.

## Checklist

- **Store.** Use a server store for more than one process: Neo4j, Memgraph,
  FalkorDB, or HydraDB. SQLite suits one machine; Kuzu and LadybugDB allow one
  writing process per file ([what each store supports](backends.md#what-each-store-supports)).
- **Several writers.** Every insert is an idempotent upsert, so a retried write
  never duplicates. Stores without all-or-nothing writes can leave part of a failed
  write in place; run the same insert again ([concurrency](backends.md#concurrency)).
  Retry `write_conflict` and `TransientError`.
- **Backups.** Back up the server with its own tools, or write a namespace with
  [`selfgraph export snapshot`](exports.md#snapshot-backup-and-restore) and
  restore it with `import snapshot`.
- **Timeouts.** `llm_timeout` (default 120 seconds per LLM call),
  `sqlite_busy_timeout` (default 5 seconds), and the graph's `cypher_timeout` for
  `run_cypher` ([raw Cypher limits](backends.md#raw-cypher-limits)). HydraDB ends a
  statement after 30 seconds by default ([store options](backends.md#store-options)).
- **Logs and tracing.** SelfGraph logs through the standard `logging` module (the
  `selfgraph` logger) and emits [OpenTelemetry spans](tracing.md) when the API is
  installed. The MCP server logs to stderr.
- **Telemetry.** Anonymous usage counts are on by default. Set
  `SELFGRAPH_TELEMETRY=false` or `DO_NOT_TRACK=1` to turn them off ([telemetry](telemetry.md)).
- **Upgrades.** Read [upgrading](upgrading.md) before each release. Ids are
  stable across tiers and releases unless that page says otherwise. Take a
  snapshot first.
- **Secrets.** Keep the store login and LLM key in the environment and name them
  with `SELFGRAPH_AUTH_ENV` and `SELFGRAPH_LLM_API_KEY_ENV`
  ([credentials](mcp.md#credentials-in-the-client-config)).

## Settings

Every setting is a CLI flag and a `SELFGRAPH_*` variable. The settings in the first
table are also options of `SelfGraph.connect(...)` and `SelfGraph.from_env(...)`
under the same name. A flag wins over its variable.

| Variable | Flag | Default |
|----------|------|---------|
| `SELFGRAPH_STORE` | `--store` | `hydradb`: this project's local node, or the server at the URI |
| `SELFGRAPH_URI` | `--uri` | one file or node per project |
| `SELFGRAPH_AUTH` | `--auth` | none |
| `SELFGRAPH_AUTH_ENV` | `--auth-env` | none |
| `SELFGRAPH_DATABASE` | `--database` | the server's default |
| `SELFGRAPH_TENANT`, `SELFGRAPH_SUB_TENANT` | `--tenant`, `--sub-tenant` | none |
| `SELFGRAPH_NAMESPACE` | `--namespace` | `default` |
| `SELFGRAPH_NAMESPACE_FROM` | `--namespace-from` | `off` |
| `SELFGRAPH_LLM_PROVIDER`, `SELFGRAPH_LLM_MODEL` | `--llm-provider`, `--llm-model` | none: no LLM |
| `SELFGRAPH_LLM_TASKS` | `--llm-tasks` | none ([model-backed tasks](tiers.md#model-backed-tasks)) |
| `SELFGRAPH_LLM_API_KEY` | `--llm-api-key` | the provider's own variable |
| `SELFGRAPH_LLM_API_KEY_ENV` | `--llm-api-key-env` | none |
| `SELFGRAPH_LLM_BASE_URL` | `--llm-base-url` | the provider's |
| `SELFGRAPH_LLM_TIMEOUT` | `--llm-timeout` | `120` |
| `SELFGRAPH_LLM_CONCURRENCY` | `--llm-concurrency` | `4` |
| `SELFGRAPH_LLM_MAX_TOKENS` | `--llm-max-tokens` | `8192` |
| `SELFGRAPH_SCHEMA` | `--schema` | the namespace's stored schema |
| `SELFGRAPH_INSTRUCTIONS`, `SELFGRAPH_PROMPTS` | `--instructions`, `--prompts` | none |
| `SELFGRAPH_SCHEMA_MODE` | `--schema-mode` | `warn` |
| `SELFGRAPH_RESOLVER` | `--resolver` | by level |
| `SELFGRAPH_CONTRADICTION` | `--contradiction` | by level |
| `SELFGRAPH_EXTRACTION` | `--extraction` | by level |
| `SELFGRAPH_LEVEL` | `--level` | `balanced` |
| `SELFGRAPH_MAX_TIER` | `--max-tier` | `max` |
| `SELFGRAPH_READ_ONLY` | `mcp --read-only` | off |
| `SELFGRAPH_PIN_NAMESPACE` | `mcp --pin-namespace` | on with read-only, else off |
| `SELFGRAPH_ALLOW_REMOTE_CODE` | `mcp --allow-remote-code` | off |
| `SELFGRAPH_TOOLS` | `mcp --tools` | `core` |
| `SELFGRAPH_START_LOCAL` | `--start-local` | on |
| `SELFGRAPH_REDACT` | `--redact` | `true` |
| `SELFGRAPH_SQLITE_BUSY_TIMEOUT` | `--sqlite-busy-timeout` | `5` |
| `SELFGRAPH_TELEMETRY` | `--telemetry` | `true` |
| `SELFGRAPH_TELEMETRY_URL` | `--telemetry-url` | the SelfGraph receiver |

These are read by the CLI and the MCP server only:

| Variable | Flag | Default |
|----------|------|---------|
| `SELFGRAPH_MCP_TOKEN` | `mcp --token` | a random token on a loopback host ([over HTTP](mcp.md#over-http)) |
| `SELFGRAPH_MCP_ALLOWED_HOSTS` | `mcp --allowed-host` | none |
| `SELFGRAPH_MAINTENANCE_EVERY` | `mcp --maintenance-every` | off ([background maintenance](mcp.md#background-maintenance)) |
| `SELFGRAPH_MAINTENANCE_PRUNE` | `mcp --maintenance-prune` | prune orphans and history retired over 30 days ago |
| `SELFGRAPH_OUTPUT` | `--output` | `auto` |

[CLI connection flags](cli.md#connection-flags) gives the accepted values of each.

## What is sent to a provider

Only the tasks you turn on send anything. The `balanced` default calls no LLM and no
embedder ([tiers](tiers.md)).

| Task | Sent to | What it sends |
|------|---------|---------------|
| Extraction (`entities`, `relations`, `preferences`, `decisions`) | the LLM | Each text chunk of `insert.text`, `insert.sync`, and the MCP `insert_text` and `sync_folder` tools, with the schema and instructions |
| `resolution` | the LLM | The type, name, and aliases of a new entity and of an existing entity it may match |
| `contradiction` | the LLM | The names of the entities at each end, and the type and properties of the new relation and of each older one it may replace |
| `seeds` | the embedder | The query, and each entity's text: its name, type, aliases, and string property values |
| `rerank` | the embedder | The query and the context records retrieval picked |

Inserted text and evidence quotes are [redacted](inserting.md#redacting-secrets)
before they are stored or sent: secrets and `<private>` blocks are masked. Names
and properties you pass as facts are stored and sent as they are.

To send nothing, set no LLM and no embedder, or cap every task with
`max_tier="balanced"` (`--max-tier balanced`, `SELFGRAPH_MAX_TIER=balanced`),
which no task climbs past even when a model is set ([cost cap](tiers.md#cost-cap)).
Telemetry sends only counts, never graph data ([payload](telemetry.md#payload)).

## A shared MCP server

[Over HTTP](mcp.md#over-http) covers the server's options, a
[shared server](mcp.md#a-shared-server), [connecting an agent](mcp.md#connect-an-agent)
with `selfgraph install --url`, [client code](mcp.md#connect-from-code), and a
[deploy behind TLS](mcp.md#deploy-behind-tls).
