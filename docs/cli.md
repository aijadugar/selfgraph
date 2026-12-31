# CLI

The `selfgraph` command reads and writes the graph from a shell. It prints JSON
when piped and a short summary on a terminal ([output](#output)). In TypeScript,
`npx @hydradb/selfgraph` takes the same flags and commands.

```bash
selfgraph init
selfgraph insert facts graph.json
selfgraph retrieve "who works at Acme" --context-only
selfgraph entity list --type Company
```

`graph.json` holds [facts](inserting.md#from-facts), for example:

```json
{
  "entities": [
    {"id": "person:jane", "type": "Person", "name": "Jane Doe"},
    {"id": "company:acme", "type": "Company", "name": "Acme"}
  ],
  "relations": [
    {"from_entity": "person:jane", "type": "WORKS_AT", "to_entity": "company:acme"}
  ]
}
```

With no `--store` and no `--uri`, it uses
[a local HydraDB node per project](backends.md#the-local-hydradb-node), which it
starts with `graph-node` or Docker. For a single file instead, pass
`--store sqlite --uri graph.sqlite`. A project with an older default SQLite graph
keeps using it. One with an older Kuzu graph, and no SQLite file or an empty one, fails with `store_migration_required`
until you [switch](backends.md#switching-from-kuzu-or-sqlite).

Run any command with `--help` for what it does and its arguments.
`selfgraph completion bash` (or `zsh`, `fish`) prints a script that completes
commands and flags; add `source <(selfgraph completion bash)` to `~/.bashrc`,
or save the fish one as `~/.config/fish/completions/selfgraph.fish`.

## Connection flags

These flags go before or after the subcommand. Each falls back to its
`SELFGRAPH_*` environment variable, so `--llm-api-key` reads
`SELFGRAPH_LLM_API_KEY`. A subcommand's own flag of the same name (`--resolver`
or `--contradiction` on an insert or `relation create`) wins after it.
An empty variable counts as unset, except `SELFGRAPH_URI` and `SELFGRAPH_NAMESPACE`,
which fail. SelfGraph reads no `.env` file; load one into the shell first, such as
`set -a; . ./.env; set +a`.
The LLM key is one setting with two forms, `--llm-api-key` and `--llm-api-key-env`:
either flag ignores both `SELFGRAPH_LLM_API_KEY` and `SELFGRAPH_LLM_API_KEY_ENV`.
When both forms come from the same place, `--llm-api-key-env` wins.
The store login works the same way with `--auth` and `--auth-env`.

| Flag | Meaning |
|------|---------|
| `--store` | `hydradb`, `hydradb-cloud` ([hosted HydraDB](backends.md#hosted-hydradb)), `neo4j`, `cypher`, `memgraph`, `falkordb`, `postgres` (read-only Postgres tables, see [Backends](backends.md#postgres-tables-read-only)), `kuzu`, `ladybug` ([LadybugDB](backends.md#ladybugdb)), or `sqlite` ([SQLite](backends.md#sqlite)). Default: `hydradb`, this project's [local HydraDB node](backends.md#the-local-hydradb-node), or the server at `--uri` when it is given. So a file path needs its store too: `--store sqlite --uri graph.sqlite` or `--store kuzu --uri graph.kuzu`. |
| `--uri` | Bolt URI for the Bolt stores. File path for `kuzu`, `ladybug`, and `sqlite`, default one per project. A relative path is read from the folder each command runs in, so the same `SELFGRAPH_URI` makes a second, empty file in a subfolder: use an absolute path. `host:port` or a `redis://`, `rediss://`, `falkor://`, or `falkors://` URL for `falkordb` ([details](backends.md#from-settings)). A `postgresql://` URI with the login for `postgres`. API address for `hydradb-cloud`, default `https://api.hydradb.com`. |
| `--auth` | `user:password`, or a bare token with user `neo4j`. For `falkordb`, `user:password` or a bare password for the default user; it wins over credentials in the URI. For `hydradb-cloud`, the API key. |
| `--auth-env` | The name of an environment variable that holds the `--auth` value, read when the store opens. An unset, empty or blank variable fails then with `store_auth_failed`. Use it to keep the login out of a config file ([credentials](mcp.md#credentials-in-the-client-config)). |
| `--database` | Bolt: database name (default: the server default). FalkorDB: graph name (default `selfgraph`). Postgres: the pg_hydradb graph name, required. Hosted HydraDB: the database name, required. |
| `--tenant`, `--sub-tenant` | HydraDB only: the [tenant scope](backends.md#store-options) the store connects to inside `--database`. `--sub-tenant` needs `--tenant`. |
| `--namespace` | Graph namespace, default `default`. |
| `--namespace-from` | `branch`, `worktree`, or `off` (default). Keeps [a graph per Git branch or worktree](backends.md#a-graph-per-branch-or-worktree), in a namespace named after it. |
| `--telemetry`, `--telemetry-url` | [Anonymous usage reporting](telemetry.md), on by default. `--telemetry false` turns it off; `--telemetry-url` picks another receiver. |
| `--llm-provider`, `--llm-model`, `--llm-api-key`, `--llm-base-url` | LLM settings for `insert text`. A provider-prefixed model such as `openai/gpt-4o-mini` needs no `--llm-provider`. Routers such as `openrouter`, and any `--llm-base-url`, take vendor-prefixed models. |
| `--llm-timeout` | Seconds to wait for each LLM call, default 120. A positive decimal or exponent number in ASCII digits, such as `30`, `1.5`, or `1e1`; no underscores, no `0x` prefix. |
| `--llm-concurrency` | Chunks `insert text` extracts at once, default 4, each running four LLM calls. A positive integer in ASCII digits, at most 9007199254740991. Results merge in chunk order. |
| `--llm-max-tokens` | Most output tokens each LLM call may use, default 8192. A positive integer in ASCII digits, at most 9007199254740991. |
| `--llm-max-retries` | Times to retry a failed LLM call, default 3. A non-negative integer in ASCII digits. |
| `--llm-requests-per-minute` | Most LLM requests to start in a minute, default no limit. A positive integer in ASCII digits. |
| `--schema` | A [schema](schema.md) JSON file applied to every insert and stored for the namespace, or inline JSON when the value starts with `{`. Without it, the namespace's stored schema applies. |
| `--instructions`, `--prompts` | Extraction instructions and prompt templates, as a JSON file or inline JSON ([custom prompts](inserting.md#custom-prompts)). |
| `--schema-mode` | `warn` (default), `strict`, or `off`. |
| `--level` | `light`, `balanced` (default), or `max`. Sets every capability's default [tier](tiers.md). |
| `--max-tier` | A cost cap no capability climbs past: `light`, `balanced`, or `max` (default). |
| `--resolver` | [Entity resolution](resolution.md) on insert: `exact`, `default`, `fuzzy`, or `llm`. Default: by level. |
| `--contradiction` | `warn`, `supersede`, `llm`, or `off`. Default: by level. See [contradictions](schema.md#contradictions). |
| `--extraction` | Text extraction: `off`, `regex`, `spacy`, or `llm`. Default: by level. See [tiers](tiers.md). |
| `--redact` | Mask secrets and `<private>` blocks in inserted and synced text before it is stored or sent to the LLM: `true` (default), `false`, or a JSON list of extra regular expressions ([redacting secrets](inserting.md#redacting-secrets)). `SELFGRAPH_REDACT` takes the same values; an empty one keeps the default. |
| `--start-local`, `--no-start-local` | Start this project's [local HydraDB node](backends.md#the-local-hydradb-node) with `graph-node` or Docker when the store is HydraDB with no `--uri` and no node answers, with one line on stderr. On by default. `SELFGRAPH_START_LOCAL` takes the same words as `SELFGRAPH_READ_ONLY`, or `volume` to keep a new store in a Docker volume ([details](backends.md#the-local-hydradb-node)). |
| `--sqlite-busy-timeout` | Seconds a SQLite statement waits for another writer's lock before `write_conflict`, default 5. A non-negative decimal or exponent number in ASCII digits, such as `30`, `1.5`, or `1e1`; 0 waits not at all. Only the SQLite store reads it ([SQLite](backends.md#sqlite)). |
| `--kuzu-busy-timeout` | Seconds to wait for another process to close a Kuzu or LadybugDB file before `store_locked`, default 0, which waits not at all. Takes the same numbers as `--sqlite-busy-timeout` ([locks](backends.md#store-options)). |
| `--read-only`, `--no-read-only` | After `mcp`: serve only the read tools ([read-only mode](mcp.md#read-only-mode)); `--no-read-only` turns off a `SELFGRAPH_READ_ONLY` that is on. After `query`: run only a single read, with the store opened read-only, as the MCP `run_cypher` tool does. `SELFGRAPH_READ_ONLY` takes `1`, `true`, `yes`, or `on`, and `0`, `false`, `no`, or `off`, in any letter case. |
| `--pin-namespace`, `--no-pin-namespace` | After `mcp` only: keep every session in `--namespace`, listing only it and serving neither `use_namespace` nor `run_cypher` ([pinning](mcp.md#pinning-the-namespace)). Default: `$SELFGRAPH_PIN_NAMESPACE`, else on with `--read-only`. The variable takes the same words as `SELFGRAPH_READ_ONLY`. |
| `--allow-remote-code`, `--no-allow-remote-code` | After `mcp` only: let `index_code` fetch remote git URLs as the server's user ([indexing code](mcp.md#indexing-code)). Off by default, and `--no-allow-remote-code` turns off a `SELFGRAPH_ALLOW_REMOTE_CODE` that is on. `SELFGRAPH_ALLOW_REMOTE_CODE` takes the same words as `SELFGRAPH_READ_ONLY`. |
| `--maintenance-every`, `--maintenance-prune` | After `mcp` only: prune in the background every interval, with these `maintenance_prune` arguments as JSON ([background maintenance](mcp.md#background-maintenance)). Default: `$SELFGRAPH_MAINTENANCE_EVERY` and `$SELFGRAPH_MAINTENANCE_PRUNE`, else off. |
| `--tools` | After `mcp` only: the [tool profile](mcp.md#tool-profiles) to serve, `core` (the default), `write`, `admin`, or `all`, in any letter case. Default: `$SELFGRAPH_TOOLS`, else `core`. |

### Validation

Every setting is validated before any command runs, `version` and `mcp` included.
A bad setting fails with exit code 2 even when the command needs no graph.
One check waits for the graph: `--schema-mode strict` with neither `--schema` nor
a schema stored in the namespace fails with `schema_required` (exit code 2) on the
first command that opens the graph. `version` and `mcp` still start.

| Bad input | Error |
|-----------|-------|
| `--uri` empty | An error, not the default store. |
| `--uri` scheme-less and ending in `.kuzu`, `.sqlite`, or `.db`, equal to `:memory:`, or containing a path separator, with a server store (`--uri graph.kuzu version`) | A hint to pass `--store kuzu` for a `.kuzu` path, else `--store sqlite`. |
| `--namespace-from branch` outside a Git repository or on a detached HEAD, or `worktree` outside a work tree | An error when a command opens the graph. `version` and `install` still run. |
| `--namespace` empty, with a control character, or with leading or trailing whitespace | An error. |
| `--llm-provider` without `--llm-model` | `pass --llm-model` |
| Unknown LLM provider, or a first-party provider with another provider's prefix (`--llm-provider anthropic --llm-model gemini/x`) | See [errors](errors.md#messages). Python checks the provider only when litellm is installed. |
| `--schema`, `--instructions`, `--prompts`: missing file, invalid JSON (including `NaN` or `Infinity`), bad schema, or a prompt template without `{text}` | An error before the command runs. The `SELFGRAPH_*` variables are checked the same way. |
| Unknown store, mode, timeout, concurrency, `SELFGRAPH_READ_ONLY`, `SELFGRAPH_PIN_NAMESPACE`, `SELFGRAPH_ALLOW_REMOTE_CODE`, `SELFGRAPH_TOOLS`, or `SELFGRAPH_OUTPUT` value | An error. |

A bad setting's error names the setting in `field`, or the key at fault inside a
JSON one. When the value came from a `SELFGRAPH_*` variable, the message names it
too, such as
`level must be one of light, balanced, max, got 'huge' (from SELFGRAPH_LEVEL)`.

`kuzu`, `ladybug`, and `sqlite` ignore `--auth` and `--database`. Passing either flag prints a warning
such as `warning: --database is ignored by store kuzu` on stderr. Every store but `hydradb` ignores
`--tenant` and `--sub-tenant` the same way. The same
settings from the environment are ignored silently.

A `SELFGRAPH_*` variable that is not a setting but is spelt close to one prints a warning such as `warning: SELFGRAPH_READONLY is not a selfgraph
setting and is ignored; did you mean 'SELFGRAPH_READ_ONLY'?` on stderr, and the
command runs without it. `drop-namespace` refuses instead, with
`invalid_setting`, so a misspelt `SELFGRAPH_NAMESPACE` cannot drop `default`.
`SelfGraph.from_env()` (`fromEnv` in TypeScript) logs the same warning.
`mcp` also warns about `SELFGRAPH_HOST`, `SELFGRAPH_PORT`, and `SELFGRAPH_TRANSPORT`,
which are not settings: pass `--host`, `--port`, and `--transport`.
Other `SELFGRAPH_*` names, and the key variable named by
`--llm-api-key-env`, are left alone.

## Output

These flags also go before or after the subcommand.

| Flag | Meaning |
|------|---------|
| `--output` | `auto` (default), `json`, or `text`. `auto` prints text when stdout is a terminal and JSON when it is piped or redirected, so scripts get the same JSON as before. Default: `$SELFGRAPH_OUTPUT`, else `auto`; any other value fails with `invalid_setting`. |
| `--color` | `auto` (default), `always`, or `never`, for text and for the `error[CODE]` prefix of an error on stderr. `auto` colors a terminal, unless `NO_COLOR` is set and not empty or `TERM` is `dumb`; a `FORCE_COLOR` other than `0` colors a pipe or a `dumb` terminal too. The flag also applies to an error in the command line itself, such as a missing argument. |
| `-q`, `--quiet` | In text mode print only the ids a result holds (the written records, hits, or changed sources), or nothing. In both modes hide the library's progress and warning lines and the notes below on stderr. Errors still print. |
| `-v`, `--verbose` | In text mode add the result's warnings (those not already on stderr, as an insert's are), its tiers, and a `took 0.12s` line. The TypeScript CLI also prints the `js-tiktoken is not installed` warning only with `-v`. `-vv` also prints debug messages on stderr. |

Without `-q` or `-vv`, `SELFGRAPH_LOG_LEVEL` sets which library messages print on
stderr: `debug`, `info` (the default), `warning`, or `error`, in any case.
`error` prints none, as the library logs no errors. Any other value fails with
`invalid_setting`. It also applies to `selfgraph mcp`, where `-q` and `-vv` win too.
The server's own lines, such as a maintenance run, always print.

Text mode summarizes these results, the same way in both CLIs:

| Result | Text |
|--------|------|
| `search` | One line per hit: kind, id (the source id for a passage), score to three decimals, and matched terms, or `via NAME` for a passage that holds none; then `N hits` and any `reason`. |
| `upsert` and `insert` | `source ID (VERSION)`, then counts of the entities and relations it created, updated, or left unchanged, preferences and decisions when there are any, and `retired: N relations` when the source lost some. |
| `sync` and `code commits` | One line per changed source, such as `added notes.md (2 added, 0 kept, 0 retired)`, then a total such as `3 sources: 1 added, 2 unchanged`. |
| `code index` | One line per changed file, then a total with the file statuses, skipped files by reason, entities, and relations. |
| `readiness` | `ready:` with the namespace, store, and counts, or `not ready:` with why, then one `lint CODE: COUNT` line per lint issue. |
| `maintenance decay` | `decay as of NOW, half life N days: ...` with the counts scored and written, then the ten lowest scored entities and relations: score, id, and name and type or endpoints. With `-q`, the first line alone. |
| `maintenance prune` | `prune would remove N entities, M relations` (`removed` once applied), one `- ID ...  [CRITERIA]` line per item, then the certified and decision step relations kept, merge records lost, and relations trimmed, and any note. |
| An entity, a relation, or a list or page of them | One line each: `ID  NAME  (TYPE)` or `ID  FROM -[TYPE]-> TO`, then `next cursor: ...` when there is one. |
| `entity evidence`, `relation evidence` | One line per record: `SOURCE  VERSION  "QUOTE"`, then `next cursor: ...` when there is one. |
| `neighbors` | One line per entity: its distance, then `ID  NAME  (TYPE)`; then `N entities`, with `truncated` when more were reachable. |
| `path` | The start, then one line per hop such as `  -[WORKS_AT]-> ID  NAME  (TYPE)`, then `N hops`; or `no path from A to B`. `truncated` follows when a store cut a read short. |
| `retrieve` | The context text, then `N entities, M relations`, with `truncated` when a store cut a read short. |
| `namespaces` | One line per namespace with its entity and relation counts, the active one marked `(active)`. |

Any other result, and every result in `json` mode, prints the JSON. `diff`
prints its summary unless `--json`, `--output json`, or `SELFGRAPH_OUTPUT=json`
is given. Errors print
the same structured lines on stderr in both modes ([exit codes](#exit-codes)).

**Lists.** A command that prints a list prints it as `{"items": [...], "next_cursor": ...}`, with
`next_cursor` null on the last page or when the command does not page, as for `entity find`,
`relation versions`, `preference versions`, and `maintenance duplicate-entities`.

**Notes.** A command that succeeds but did nothing, or likely not what you meant,
says so on stderr in a line that starts with `note:`. The exit code stays 0,
stdout does not change, and `-q` hides the line.

| Command | Prints a note when |
|---------|--------------------|
| `retrieve` | Nothing reached the context. It gives the result's [`reason`](retrieval.md). |
| `code index` | It found no file it can index; once per file with [notices](code.md#sources-and-evidence), with their count and the first one; and once for the source files no parser reads (Swift, Dart, R, and SQL, and `.vue`, `.svelte`, `.astro`, `.ipynb`, and a few other source extensions), with a count per extension. `--watch` prints them on every run. |
| `code impact ID` | The result has [`notices`](code.md#impact): `ID` is a file or not code and nothing was reached, it is no longer in the code, or calls named like it were not resolved. |
| `drop-namespace` | The namespace holds nothing, as when its name is misspelt. |
| `insert text TEXT` | `TEXT` is the path of a file, since only the path is stored as text. |
| `insert facts -` | Stdin is a terminal, so it waits for you to type the JSON. |
| `diff` without `--json` | Always, one for each kind of change it cannot show. |

**Output stability.** Any release can add a field to the JSON, so ignore the
fields you do not know. Removing or renaming a field, or changing its type, is a
breaking change: it gets a line in the [changelog](../CHANGELOG.md) and a before
and after in [Upgrading](upgrading.md).

Output is always UTF-8. An argument that is not valid UTF-8 fails with
`invalid_argument` in Python; the TypeScript CLI reads such bytes as U+FFFD.

## Commands

A `-` file argument reads stdin to its end, so a pipe from a slow writer
such as `curl URL | selfgraph insert facts -` gets the whole input. `search -`,
`retrieve -`, and `query -` read the query from stdin the same way, without its
last line break.

| Command | Does |
|---------|------|
| `init` | Checks the connection, creates the store's indexes or constraints where the backend has them, and prints the store and namespace in use, with the `path` of an embedded file, or the `uri` of a server without its credentials and the `server_version` a Bolt server reports. |
| `version` | Prints the installed version as JSON. `--version` or `-V` prints it bare. |
| `doctor` | Checks the version, settings, extras, store, and agent configs, each with a fix, and writes nothing. Exits 1 when a check fails. See [`doctor`](#doctor). |
| `completion SHELL` | Prints a completion script for `bash`, `zsh`, or `fish`. |
| `mcp` | Runs the [MCP](mcp.md) server over stdio with the global flags, or over streamable HTTP with `--transport http`, `--host`, `--port`, `--token`, `--token-file`, `--allowed-host`, and `--access-log` ([over HTTP](mcp.md#over-http)). `--tools` picks the [tool profile](mcp.md#tool-profiles), `--read-only` serves only its read tools, `--pin-namespace` keeps it in one namespace, and `--allow-remote-code` lets `index_code` fetch remote git URLs. |
| `studio` | Opens [Studio](studio.md), a web app on `127.0.0.1` to browse and repair the graph, with `--port`, `--no-open`, and `--read-only`. Needs the `mcp` extra; Python only. |
| `install` | Adds the MCP server to an agent's config. See [`install`](#install). |
| `analyze` | Indexes this folder's code and docs, sets up an agent, and prints a first query. See [`analyze`](#analyze). |
| `schema codegen FILE [--check OUT]` | Emits [typed models](schema.md#generating-typed-models) in the CLI's SDK language. `-` reads schema JSON from stdin. `--check OUT` prints nothing and fails when `OUT` is not what it would emit. |
| `schema from-tables FILE` | Drafts schema JSON from table metadata, reading no rows and opening no connection. `-` reads stdin. |
| `schema` | Prints the active schema, `--schema` or else the namespace's stored one, or `null` with a hint on stderr. `schema import FILE` and `schema export` convert from and to a [Neo4j graph schema](schema.md#neo4j-graph-schema-interop); `schema export --to ossie` prints an [Apache Ossie ontology](schema.md#apache-ossie-export-and-import), and `schema import --from ossie FILE` reads one. `schema export --to ogs` prints an [OGS document](schema.md#ogs-export-and-import), and `schema import --from ogs FILE` reads one. `schema suggest` [suggests a schema](schema.md#suggesting-a-schema-from-the-graph) from the stored types, with `--extend`, `--min-count N`, `--counts`, and `--format selfgraph` or `neo4j`. Importing a file that is already a SelfGraph schema fails with a hint to pass it as `--schema`. |
| `readiness` | Prints whether the store is reachable and the namespace holds data, with counts (also by entity and relation type) and lint ([readiness](trust.md#readiness)). A Kuzu, LadybugDB, or SQLite file that does not exist is reported unreachable and not created. Exits 1 when not ready. |
| `namespaces` | Prints `active`, the `--namespace` in use, and `namespaces`: each namespace in the store that holds entities, sources, or decisions, with its counts of entities, current relations and preferences, their retired versions (`relation_history`, `preference_history`), decisions, sources, and passages. The MCP `list_namespaces` tool prints the same ([several graphs](mcp.md#several-graphs)). |
| `check-answerable` | Judges whether the graph holds what a question asks about. Unquoted words join into one question; `--term` (repeatable) checks given phrases instead, and then the question may be left out, with `--as-of`, `--known-at`, and `--depth` ([check_answerable](trust.md#check_answerable)). |
| `export obsidian DIR` | Writes the namespace into `DIR` as an Obsidian vault and prints the directory, the number of notes written, the number of stale notes removed, and the edited stale notes kept ([Export to Obsidian](exports.md#export-to-obsidian)). It refuses a non-empty `DIR` unless `--force` is given. |
| `export mermaid [FILE]`, `export dot [FILE]` | Writes a bounded namespace diagram, or a subgraph selected by `--type` and `--depth` or `--query`, to `FILE` or stdout. `--max-nodes` caps graph size (default 200). |
| `view --out FILE` | Writes a self-contained HTML graph view that runs offline. `--query` or `--entity` selects a subgraph; `--as-of` and `--known-at` select a historical read. Click a record to inspect its properties, marks, evidence quotes, source ids, and timestamps. `--max-nodes` caps graph size (default 200). |
| `export facts [FILE]` | Writes the namespace's current state as facts that `insert facts` reads back, to `FILE`, or to stdout without one or for `-` ([Export as facts](exports.md#export-as-facts)). With `FILE`, it prints the file and the count of each list. |
| `export snapshot [FILE]` | Writes every stored row of the namespace, history and timestamps included, as JSONL to `FILE`, or to stdout without one or for `-`, so `export snapshot - \| gzip > backup.gz` works ([Snapshot backup and restore](exports.md#snapshot-backup-and-restore)). With `FILE`, it prints the file and the node and edge counts, and replaces an old file only once the new one is complete. `--allow-inconsistent` exports from a store that refuses with [`inconsistent_snapshot`](errors.md#inconsistent_snapshot). |
| `import snapshot FILE` | Restores a snapshot from `FILE`, or `-` for stdin, into the active namespace, which must hold no data, and prints the node and edge counts. A file that lacks its closing `end` row, or whose counts differ, fails before anything is written. |
| `drop-namespace --yes [--confirm NAME]` | Deletes everything the active namespace stores, history, tombstones, and stored schema included, and prints the namespace, the nodes deleted, and the counts by kind ([Dropping a namespace](exports.md#dropping-a-namespace)). `--yes` is required unless `--dry-run`, which prints the counts and deletes nothing. `--confirm NAME` must match the active namespace; without it, on a terminal, the command asks for the name. |
| `migrate [--from FILE] [--to FILE] [--to-store ladybug]` | Copies every namespace of a Kuzu or SQLite file into this project's [local HydraDB node](backends.md#the-local-hydradb-node), or another store, history included. See [`migrate`](#migrate). |
| `query` | Runs one raw Cypher statement in the backend's own dialect. See [`query`](#query). |
| `retrieve` | Retrieves context for a query. See [`retrieve`](#retrieve). |
| `check-citations ANSWER_FILE --evidence FILE` | Checks the `[n]` citations in an answer file, or `-` for stdin, against the JSON `retrieve --numbered` printed, or a list of its evidence records, and prints the report ([citing the context](retrieval.md#citing-the-context)). It opens no store, and exits 1 when the report is not `ok`. |
| `search` | Prints the ranked entities and passages for a query as JSON. See [`search`](#search). |
| `neighbors`, `path` | List the entities near an entity, or find how two connect. See [`neighbors` and `path`](#neighbors-and-path). |
| `upsert text` | Extracts from text, or `-` for stdin, with the configured LLM, else spaCy or the regex fallback ([inserting](inserting.md#from-text)). `--metadata` takes a JSON object or `KEY=VALUE` pairs, repeatable and merged in order. `--replace-source` makes the text [replace](inserting.md#replacing-a-source) the earlier versions of `--source-id`. `--chunking markdown` splits it on [headings](inserting.md#markdown), and `--chunk-size` and `--chunk-overlap` set the [chunk size](inserting.md#chunk-size). `--facts FILE` stores the facts in that JSON file with the text instead of extracting ([facts with their text](inserting.md#facts-with-their-text)); `--no-restate` with `--replace-source` finishes a version written over several calls. `--force` extracts text that `--source-id` already holds [again](inserting.md#inserting-the-same-text-again). |
| `upsert facts` | Inserts facts from a JSON file, or `-` for stdin. `--placeholders` stores a [placeholder](inserting.md#references-to-entities-not-yet-inserted) for an entity reference not yet in the graph instead of failing. `--replace-source` makes the facts [replace](inserting.md#from-facts) what `--source-id` stated before. `--jsonl` reads one facts object per line and writes `--batch-size` lines per call, 100 by default ([batch size](inserting.md#batch-size)). `insert text` and `insert facts` still work as compatibility aliases. |
| `sync DIR` | Syncs the text files under `DIR`, extracting only those that changed, once or with `--watch` until interrupted. Without `--watch`, exits 1 when a source failed. See [`sync`](#sync). |
| `code index DIR...` | Indexes source code into the graph, writing only the files that changed, once or with `--watch` until interrupted. See [`code index`](#code-index). |
| `code commits [DIR...]` | Records the commits of git folders as sources linked to the code they change. See [`code commits`](#code-commits). |
| `code hook install [DIR...]` | Writes git hooks that index the code again after each commit, merge, and checkout. See [`code hook install`](#code-hook-install). |
| `code hook status` | Shows what each git hook runs in this working tree and how the last run ended. See [`code hook status`](#code-hook-status). |
| `code impact ID` | Follows calls from a code entity, or with `--diff [RANGE]` from what a git range changes, transitively. See [`code impact`](#code-impact). |
| `code unused` | Lists the functions and methods nothing calls, constructs, or references. See [`code unused`](#code-unused). |
| `code endpoints ID` | Lists the endpoints whose handlers reach a code entity. See [`code endpoints`](#code-endpoints). |
| `entity` | `create`, `get`, `list`, `find`, `evidence`, `merges`, `merge SURVIVOR ABSORBED`, `unmerge`, `retype ID TYPE`, `update`, `update-many FILE`, `delete`, `delete-many ID...`. `list --placeholder` lists only placeholders. See [listing](#listing) and [bulk updates and deletes](#bulk-updates-and-deletes). |
| `relation` | `create`, `get`, `list`, `versions`, `evidence`, `update`, `update-many FILE`, `correct ID --event-time T`, `end ID [--at T]`, `certify ID --by NAME [--note TEXT]`, `uncertify`, `delete`, `delete-many ID...`. `list --relation-type TYPE` filters by type; `--type` is the same flag. |
| `preference` | `create`, `get`, `list`, `versions`, `update`, `delete`. |
| `source` | `list`, `get ID`, `check ID FILE`, `retire ID [--at TIME]`, `erase ID --yes` ([Sources](resources.md#sources)). `erase` needs `--yes`, or `--dry-run` to print what it would delete and write nothing. `check` compares the stored evidence quotes with the text in `FILE`, or `-` for stdin, and prints the ones that drifted. |
| `decision` | `create`, `get`, `list`, `update`, `delete`. `create` without `--step` records no steps. |
| `maintenance` | `decay`, `prune`, `run --every INTERVAL` ([prune on a schedule](maintenance.md#schedule)), `dedupe-relations`, `migrate-attributes TYPE ACTION [--from-key KEY --to-key KEY] [--key KEY --value LITERAL]`, `rename-type OLD NEW [--relation]`, `duplicate-entities`. The five write operations print the plan or scores, and write only with `--apply`. A plan has no `deleted` counts. A prune `note` appears only in the JSON. `prune` and `run` also take `--max-delete N`, which fails an apply with `delete_limit` when the plan lists more than N entities and relations. `duplicate-entities` takes `--type`, `--threshold`, `--limit`, and `--max-comparisons` and never writes. See [Maintenance](maintenance.md). |

Table metadata for `schema from-tables` is a JSON list. Each table has `name`,
`columns`, and optional `description`. Each column has `name` and optional `type`,
`nullable`, `description`, and `references` (a table name). Review the draft before
using it as `--schema`.

```bash
selfgraph schema from-tables tables.json > draft.json
```

An unknown command, an unknown flag, a missing argument, or an extra argument
fails with exit code 2 and `error[invalid_argument]`, the same in both CLIs.
Flags are never abbreviated, so `--nam` is an unknown flag, not `--namespace`:

| Command line | Error |
|--------------|-------|
| `relation list --from-entity X` | `unknown option '--from-entity'` (`field: from_entity`) |
| `entity list --limt 5` | `unknown option '--limt'; did you mean '--limit'?` |
| `entity find Ada --nam other` | `unknown option '--nam'` (`field: nam`) |
| `entity create` | `the following arguments are required: --name, --type` |
| `entity list --limit` | `expected one argument` (`field: limit`) |
| `relation list X` | `unexpected argument 'X'` |
| `--bogus x` | `unknown option '--bogus'` (`field: bogus`) |
| `entity frobnicate` | `unknown command 'frobnicate'; choose from create, delete, ...` |
| `serch x` | `unknown command 'serch'; choose from analyze, ...; did you mean 'search'?` |
| `entity` | `missing command; choose from create, delete, ...` |

**Insert output.** Both inserts print the result JSON on stdout. Each warning
also goes to stderr as `selfgraph: CODE: message`. An LLM insert of more than one
chunk prints `selfgraph: extracting chunk N/M` on stderr. Hints name CLI flags
rather than library settings ([errors](errors.md#messages)).

### `doctor`

`doctor` prints `ok` and `checks`. Each check has a `name`, a `status` (`ok`, `warn`, or `fail`), a `detail`,
and a `fix`, the next command or change, or `null`. It still runs when a setting is not valid, takes the
[connection flags](#connection-flags), and starts no local node. `-q` prints only the checks that failed.

| Check | What it looks at |
|-------|------------------|
| `version` | The selfgraph version and the Python or Node that runs it. |
| `settings` | Every flag and `SELFGRAPH_*` variable is valid, and no variable is misspelt. |
| `extras` | Which optional packages are installed. Warns when the configured LLM lacks its package, and in Python when `mcp` is missing. |
| `store` | The store opens read-only and answers one read. A store file not created yet, a local node that is not running but can be started, and a file another process holds are warnings; a missing store package is a failure. Left out when a setting is not valid. |
| `writable` | The process may write the SQLite, Kuzu, or Ladybug file and its folder. Warns when `SELFGRAPH_READ_ONLY` is on. A server store has no such check, since only a write can tell. |
| `agents` | One row per agent config with a `selfgraph` entry, with the state of each file as [`install --check`](#install) reports it. A config that does not parse fails, and so does an entry with no `command` or URL. |

### Listing

The `list` commands take these flags, and print one page as `{items, next_cursor}`
with no total:

| Command | Filters |
|---------|---------|
| `entity list` | `--type`, `--name` (exact, case-sensitive), `--placeholder` |
| `relation list` | `--from`, `--type`, `--to`, `--certified` or `--no-certified`, `--include-invalidated`, `--as-of`, `--known-at`, `--valid-from`, `--valid-to`, `--valid-mode` |
| `preference list` | `SUBJECT` (optional entity id), `--key`, `--stance` |
| `decision list` | `--actor`, `--status` |
| `source list` | none |

Each also takes `--limit`, the page size from 1 to 1000 (default 50), and
`--cursor`, the `next_cursor` of the previous page with the same filters. A
`next_cursor` of `null` marks the last page.

### Bulk updates and deletes

`entity update-many FILE` and `relation update-many FILE` read a JSON list from
`FILE`, or `-` for stdin, with one object per record: its `id` and the fields
`update` takes, as `update_many` does in the SDK ([resources](resources.md)).
Every id is read and checked before anything is written. `entity delete-many
ID...` and `relation delete-many ID...` delete every id given in one write, skip
the ones not stored, and print one summed result.

```bash
echo '[{"id": "person:ann", "aliases": ["Annie"]}]' | selfgraph entity update-many -
selfgraph relation delete-many relation:ab12 relation:cd34
```

### `install`

`install [AGENT ...] [--global] [--dry-run | --check] [--remove] [--tools PROFILE] [--read-only] [--[no-]pin-namespace] [--force] [--session-hook] [--url URL] [--unset SETTING]` writes the `selfgraph`
server entry into each agent's MCP config, and a memory block into its
instructions file.

| Argument | Meaning |
|----------|---------|
| `AGENT` | `claude`, `cursor`, `vscode`, `gemini`, `windsurf`, or `codex`. Default: every agent whose config folder exists in the scope; in a project with none, the one agent set up in the home folder. |
| `--global` | Write the user-level file instead of the project's. `vscode` has none. |
| `--dry-run` | Print what would change and write nothing. |
| `--check` | Print whether each file is `current`, `outdated`, `missing`, or a skill file you `edited`, then the command to run next, and write nothing. Exits 1 when a file is outdated or missing. The tool profile and any settings you added to the entry do not count as outdated. TypeScript also reports missing server packages. With `--session-hook`, the hook is checked too. Without `--url`, an entry that connects to a running server is checked at the address it holds. Not with `--dry-run` or `--remove`. |
| `--remove` | Delete the `selfgraph` entry, the skill, the memory block, and the session hook, keeping the rest. A file left with nothing else is deleted, unless it is a symlink. Only the skill files install wrote are deleted, then the skill folder and its `skills/` folder if left empty. Git hooks that [`code hook install`](#code-hook-install) wrote for the current working tree stay; a warning names them and the command that removes them. |
| `--tools PROFILE` | Serve `core`, `write`, `admin`, or `all`. Default: the profile a `--global` entry already has, else `core`. |
| `--read-only` | Serve only the read tools. A `--global` entry that already is stays read-only on a rerun. |
| `--pin-namespace`, `--no-pin-namespace` | Write `SELFGRAPH_PIN_NAMESPACE=1` or `0` into the entry's `env`, to keep every session in `--namespace` or let a read-only server switch ([pinning](mcp.md#pinning-the-namespace)). |
| `--force` | Overwrite skill files you edited since install wrote them. Without it, a rerun keeps them. |
| `--session-hook` | `claude` only. Also add a `SessionStart` hook to `.claude/settings.json` (`~/.claude/settings.json` with `--global`) that runs `selfgraph code index .` in the project in the background. See [session hook](#session-hook). Any other agent fails with `invalid_argument`. |
| `--url URL` | Connect to a running [HTTP server](mcp.md#over-http) at this `https://` address, or `http://` on this machine, instead of starting one. The entry reads the token from `SELFGRAPH_MCP_TOKEN` in the agent's environment and never holds it ([details](mcp.md#connect-an-agent)). Takes no connection flag, `--tools`, `--read-only`, `--pin-namespace`, `--session-hook`, or `--unset`: the server has its own. |
| `--unset SETTING` | Drop a setting an earlier install wrote to the entry, such as `namespace` for `SELFGRAPH_NAMESPACE`. Repeatable. A setting cannot be given and unset in one run. |

Install prints one line per file, such as `claude: wrote .mcp.json`, then a reminder to
restart the agent. It writes nothing when it fails:

| Failure | Result |
|---------|--------|
| A config file does not parse, or may not be written | Exit code 2. `--dry-run` reports it too. |
| The Python that runs the server lacks `mcp` or the store's package | `missing_package`, exit code 1, with the command that installs them |
| The embedded store does not open or read | The store's own code, such as `store_migration_required` |

Connection flags go into the entry's `env` as `SELFGRAPH_*` variables, with
`--start-local` as `SELFGRAPH_START_LOCAL=1` and `--no-start-local` as `0`. See
[MCP quick setup](mcp.md#quick-setup) for file locations and credentials.

`SELFGRAPH_STORE`, `SELFGRAPH_URI`, `SELFGRAPH_DATABASE`, `SELFGRAPH_TENANT`, `SELFGRAPH_SUB_TENANT`, `SELFGRAPH_NAMESPACE`, and `SELFGRAPH_NAMESPACE_FROM` set in
the shell go into the entry too; a flag wins over its variable. A variable that holds a
credential, such as a `SELFGRAPH_URI` with a password in it, is left out and stays in the
environment. With `--global`, a relative SQLite, Kuzu, or Ladybug `--uri` is written as an absolute path, resolved against the folder
install ran in, so every project opens the same file. The skill's
`scripts/readiness.sh` exports the entry's store, uri, database, tenant, sub-tenant, namespace, and namespace source, so it checks
the store the server opens. A value that holds a credential is never written there; the
script reads it from the environment it runs in.

#### Session hook

The [git hooks](#code-hook-install) run only on commit, merge, and checkout, so a
`git reset --hard`, a `git stash pop`, or an uncommitted edit leaves the code graph
stale. `selfgraph install claude --session-hook` adds one `SessionStart` hook that
indexes the project again each time a Claude Code session starts:

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "(mkdir -p ~/.selfgraph; exec >~/.selfgraph/session-hook.log 2>&1; cd \"${CLAUDE_PROJECT_DIR:-.}\" && SELFGRAPH_STORE=sqlite selfgraph code index .) </dev/null >/dev/null 2>&1 & # selfgraph session hook"
          }
        ]
      }
    ]
  }
}
```

The index runs in the background, so the session starts at once and a failed run does
not stop it. `~/.selfgraph/session-hook.log` holds the output of the last run, errors
included. The hook sets the same store variables as `scripts/readiness.sh`, so it indexes
the store the server opens. A credential or a `${VAR}` reference is never written there:
the hook reads its variable, such as `SELFGRAPH_AUTH`, from the environment Claude Code
runs in. When only the server entry holds one, install refuses the hook with
`invalid_argument` and names the variables to set. Install keeps every
other setting and hook in the file. A rerun updates the hook in place, and
`install --remove` takes out only this hook, found by its `# selfgraph session hook`
ending. Without `--session-hook`, install leaves the file alone.

- With `--global`, the hook runs in every project, so install refuses it with
  `invalid_argument` when the server opens one graph everywhere: a store with a `--uri`,
  a server store, or the `~/.selfgraph/default.kuzu` file of earlier releases. Indexing
  one project would take the others' code out of that graph. Use a store that keeps one
  graph per project, such as `--store sqlite` without a `--uri`, pass
  `--namespace-from worktree`, or install in each project without `--global`.
- The hook runs the `selfgraph` you ran install with, which needs a code grammar
  ([code graph](code.md)). Without one, install fails with `missing_package`.
- A Kuzu or LadybugDB file is open in one process at a time. When the MCP server has it
  open, the run fails and the graph stays as it was; while the hook indexes, the server's
  calls fail with [`store_locked`](errors.md#store_locked). Use SQLite or HydraDB with
  this hook.
- The hook is a POSIX shell command, so on Windows Claude Code needs Git Bash to run it.

### `analyze`

```bash
selfgraph analyze claude
selfgraph --store sqlite analyze
```

`analyze [AGENT ...]` goes from an empty project to an agent that can read
its graph:

1. Works out the same files as [`install`](#install), and stops if a check fails.
2. Runs `code index .`, then `sync docs` when the folder has a `docs` folder. It uses
   the store in the agent's entry, so the agent reads the graph it builds. Code of files
   that are gone stays; `code index .` retires it.
3. Writes the agent's files.
4. Prints what was indexed, what calls the most called function in the first
   1,000 calls, not counting calls to itself, and the command that asks for it again.

It never calls an LLM, whatever LLM settings are given, so docs go through the
regex or spaCy [extraction tier](tiers.md). Reading code needs the grammars
([Code](code.md)). If indexing fails, no agent file is written. It exits 1 when a
docs file fails to sync, and stops with `invalid_argument` when the named agents'
entries open different stores or namespaces, or an in-memory store. Other settings come
from the first agent's entry. Run it again at any time; unchanged files are skipped.

### `retrieve`

Unquoted words join into one query, so `retrieve who works at Acme` works.
`--entity ID` starts from that entity instead of a query; repeat it for more
than one, and pass no query with it. See [Retrieval](retrieval.md) and
[From entity ids](retrieval.md#from-entity-ids). When nothing reaches the context,
a note on stderr gives the `reason` with the namespace and the store read, its URI
without credentials, such as
`note: retrieve found no context: empty_graph (namespace 'default' in store sqlite at 'typo.sqlite')`.

| Flag | Default | Meaning |
|------|---------|---------|
| `--entity` | | An entity id to start from instead of a query (repeatable). |
| `--strategy` | by level | `bfs`, `dfs`, or `ppr`. |
| `--seeds` | by level | `bm25`, `synonyms`, or `embeddings`. See [seeding tiers](retrieval.md#seeding-tiers). `embeddings` needs an embedder, which only the SDK takes, so the CLI fails with `embedder_required`. |
| `--rerank` | by level | `off`, `lexical`, or `embeddings`. See [reranking](retrieval.md#reranking). `embeddings` needs an embedder, as for `--seeds`. |
| `--diversity` | 0 | Move records that repeat a higher one down, from 0 to 1. See [diversity](retrieval.md#diversity). |
| `--depth` | 3 | Hops from each seed. |
| `--k` | 20 | Seed entities. |
| `--max-nodes` | 200 | Entity cap. |
| `--budget-tokens` | 3000 | Context budget. |
| `--max-passages` | 40 | Most source passages, 0 for graph records only. |
| `--type` | | Keep only entities of this type and its subtypes, and the relations among them (repeatable). |
| `--relation-type` | | Walk and keep only relations of this type (repeatable). |
| `--source-id` | | Keep only the passages of this source and the facts it supports (repeatable). See [parameters](retrieval.md#parameters). |
| `--as-of` | | Read the graph at this time. |
| `--known-at` | | Read only what the graph held at this time. See [As the graph knew it](retrieval.md#as-the-graph-knew-it). |
| `--valid-from`, `--valid-to`, `--valid-mode` | `overlaps` | Read over a range of event time instead. See [Over a range of event time](retrieval.md#over-a-range-of-event-time). |
| `--at-commit SHA` | | Read the code graph as indexed at this git commit, or its nearest indexed ancestor. See [Reading at a commit](code.md#reading-at-a-commit). |
| `--skip-hubs` | | Do not walk through [hubs](trust.md#hubs). |
| `--context-format` | `prompt` | `prompt`, `compact`, `markdown`, or `json`: how the context text is laid out. See [context formats](retrieval.md#context-format). |
| `--context-only` | | Print the context to stdout and passage sources to stderr. Use `--quiet` to hide the sources. |
| `--numbered` | | Number each context record and list it in `evidence`. See [citing the context](retrieval.md#citing-the-context). |
| `--number-passages-only` | | With `--numbered`, number and list only the source passages. |
| `--explain` | | Give each seed the parts of its score. See [score parts](retrieval.md#score-parts). |

### `search`

Unquoted words join into one query, so `search charge card` works. It prints
the hits as JSON, best first, with no walk and no context. See
[Search](retrieval.md#search).

| Flag | Default | Meaning |
|------|---------|---------|
| `--type` | | Keep only entities of this type and its subtypes (repeatable). Passages are kept; add `--kind entity` for entities only. |
| `--kind` | both | `entity` or `passage`. |
| `--source-id` | | Keep only the passages of this source and the entities with evidence from it (repeatable). |
| `--k`, `--limit` | 20 | Most hits. |
| `--seeds` | by level | `bm25`, `synonyms`, or `embeddings` (SDK only, see [`retrieve`](#retrieve)). |
| `--rerank` | by level | `off`, `lexical`, or `embeddings` (SDK only). |
| `--as-of` | | Read the graph at this time. |
| `--known-at` | | Read only what the graph held at this time. |
| `--valid-from`, `--valid-to`, `--valid-mode` | `overlaps` | Read over a range of event time instead. |
| `--explain` | | Give each hit the parts of its score. See [score parts](retrieval.md#score-parts). |

### `neighbors` and `path`

`selfgraph neighbors ID` prints the entities within `--depth` hops of an entity.
`selfgraph path FROM TO` prints one shortest path between two entities. Both
print JSON, or with `--format mermaid` or `--format dot` a diagram as plain text.
See [Navigating the graph](retrieval.md#navigating-the-graph).

```bash
selfgraph neighbors service:auth --direction in --depth 2
selfgraph path person:ann company:globex --relation-type WORKS_AT --relation-type KNOWS
selfgraph neighbors company:acme --depth 2 --format dot | dot -Tsvg > acme.svg
```

The `dot` command comes from [Graphviz](https://graphviz.org), which you
install yourself.

A diagram has one node per entity, labelled `name (type)`, and one edge per
relation walked, labelled with its type and pointing from `from_entity` to
`to_entity` as stored. Nodes are `n0`, `n1`, and so on in entity id order, and
edges follow in relation id order, so both SDKs print the same text. The start
is marked (Mermaid class `start`, DOT `style=bold`), and on `path` so is the end
(class `finish`, `peripheries=2`). Mermaid labels write `"`, `#`, `&`, `<`, `>`,
brackets, `|`, backticks, and control characters as `#code;` entities. DOT labels
escape `\`, `"`, and line breaks with a backslash. Direction marks, zero-width
characters, and other invisible characters become `#code;` in Mermaid and a shown
`\uXXXX` in DOT, as in `retrieve` context. When `path` finds nothing, the diagram
starts with the comment line `no path was found`. Mermaid draws at most 500 edges
by default, so a larger `--format mermaid` diagram, here or from `export mermaid`,
adds a note on stderr that suggests `--format dot` or a lower `--limit` or
`--max-nodes`.

| Flag | Command | Default | Meaning |
|------|---------|---------|---------|
| `--depth` | `neighbors` | 1 | Hops to walk, 1 to 4. |
| `--limit` | `neighbors` | 100 | Most entities to print. `truncated` is true when more were reachable. |
| `--max-depth`, `--depth` | `path` | 4 | Most hops, 1 to 4. |
| `--direction` | both | `both` | `out`, `in`, or `both`. |
| `--relation-type` | both | | Follow only relations of this type (repeatable). `--type` is a deprecated alias that prints a warning, since elsewhere `--type` names an entity type. |
| `--as-of` | both | | Walk the graph at this time. |
| `--known-at` | both | | Walk only what the graph held at this time. |
| `--valid-from`, `--valid-to`, `--valid-mode` | `neighbors` | `overlaps` | Walk the relations valid over a range of event time instead. |
| `--at-commit SHA` | `neighbors` | | Walk the code graph as indexed at this git commit. See [Reading at a commit](code.md#reading-at-a-commit). |
| `--format` | both | `json` | `json`, `mermaid`, or `dot`. |

An entity that does not exist exits 1 with `error[not_found]: Entity 'ID' does not exist`.

### `sync`

```bash
selfgraph --store kuzu --uri graph.kuzu sync notes
selfgraph --store kuzu --uri graph.kuzu sync notes --remove-missing --watch --watch-interval 5
```

Syncs the files under `DIR` with
[`insert.sync`](inserting.md#keeping-a-folder-in-sync). A file's source id is
the name of `DIR` as it is on disk, in its stored letter case, a slash, and its path inside `DIR` with forward slashes, such
as `notes/meetings/jan.md` for `meetings/jan.md` inside a `DIR` named `notes`. Two folders that each hold a `README.md` keep two sources, and moving
`DIR` elsewhere keeps its source ids.

| Flag | Default | Meaning |
|------|---------|---------|
| `--glob PATTERN` | `**/*.md` and `**/*.txt` | Files to sync, repeatable. `**/` matches any number of directories, while `*` and `?` stay within one name, so `*.md` matches only the top level. A leading `./` is ignored and a backslash reads as a slash, so `.\notes\*.md` means `notes/*.md`. Matching is case sensitive, so `**/*.md` skips `B.MD`; add `--glob '**/*.MD'` for those. Matching takes time linear in the path length, whatever the glob. |
| `--remove-missing` | | Retire the sources an earlier sync of `DIR` wrote for files now gone or ignored, such as a deleted file. A file still on disk keeps its source, even when `--glob` no longer matches it. A file moved or renamed inside `DIR` with its text unchanged keeps its facts under its new path, with no LLM call. |
| `--dry-run` | | List the sources that would be `added`, `updated`, `moved`, and `removed`, and the `unchanged` count, with no LLM call and no write. |
| `--force` | | Extract every file again, even when its text and extraction settings are unchanged. |
| `--watch` | | Keep polling and sync what changed, until interrupted. |
| `--watch-interval SECONDS` | 2 seconds | Time between `--watch` polls, in seconds or with a unit, such as `5`, `5s`, `1m`, or `1h`; requires `--watch`. |
| `--full-result` | | Print each insert result in full, every entity and relation record, instead of ids and counts. |
| `--chunking MODE` | `tokens` | `markdown` splits each changed file on [headings](inserting.md#markdown). |
| `--chunk-size N`, `--chunk-overlap N` | 512, `min(64, N / 4)` | Tokens per chunk and tokens consecutive chunks share. Another size extracts every file again ([chunk size](inserting.md#chunk-size)). |
| `--resolver`, `--contradiction` | the global flag | Override the global flag for this sync. |

The global `--extraction off`, or `SELFGRAPH_EXTRACTION=off`, stores the text and
extracts nothing ([without extraction](inserting.md#without-extraction)).

- Hidden directories, whose names start with `.`, are skipped. Hidden files,
  such as `.draft.md`, are synced when a glob matches them. A link to a file
  is followed, a link or a Windows junction to a directory is not. A link to a
  file that `DIR` also syncs is skipped, so the file counts as one source.
- Files and directories that a `.gitignore` or `.selfgraphignore` file in `DIR`
  or below it excludes are skipped, as in [`code index`](code.md), so a
  gitignored `private/` or `*.local.md` is never read or sent to the LLM. With
  `--remove-missing` their earlier sources are retired. An ignore file that
  cannot be read, such as a link or one over 64 KiB, skips its whole directory
  with a `source_skipped` warning.
- When `DIR` is inside a git repository, the rules git applies from outside it
  hold too: the ignore files in each directory from the repository root down to
  `DIR`, `.git/info/exclude`, and the global excludes file (`core.excludesFile`
  in `~/.gitconfig`, `$XDG_CONFIG_HOME/git/config`, or the repository's config,
  else `$XDG_CONFIG_HOME/git/ignore`, which defaults to `~/.config/git/ignore`).
  A `DIR` that is itself ignored, or whose files the rules all exclude (such as
  `notes/*` next to a kept `notes/.gitkeep`), syncs nothing and retires
  nothing, even with `--remove-missing`, and warns `source_skipped`. One of these files that
  cannot be read, an excludes file over 64 KiB, or a config file over 4 MiB
  skips the whole sync with a `source_skipped` warning.
- Files are read as UTF-8 text; other formats are not parsed. A file that is not
  valid UTF-8, holds a NUL character, or cannot be read is skipped with a
  [`source_skipped`](errors.md#source_skipped) warning, and its source is left
  as it is, even with `--remove-missing`.
- A file or subdirectory whose name is not valid UTF-8 or holds a control
  character, such as a line break, is skipped with a `source_skipped` warning
  that shows the name escaped, and the rest of `DIR` still syncs.
- A subdirectory that cannot be read is skipped with a `source_skipped` warning
  and the rest of `DIR` still syncs. `--remove-missing` then retires nothing in
  that run, since the files under it cannot be checked.
- A file that is empty, or holds only whitespace, retires its source, so the
  relations only it stated are invalidated and it reports `removed`. A new file
  that is empty is skipped with a `source_skipped` warning.
- Without `--remove-missing`, the sources of files synced before that are now
  gone or ignored, such as the old path of a moved file, stay current, and
  stderr says so once: `selfgraph: sources of files gone or now ignored stay
  current: notes/b.md; --remove-missing retires them`.
- Without `--watch`, it prints the sync result as JSON and each distinct warning
  once on stderr as `selfgraph: CODE: message`, like the inserts. A warning that
  more than one file gave prints once with the file count, such as
  `selfgraph: basic_extraction: 203 files: extracted without an LLM ...`, and
  each file's insert result keeps its own copy. The relations a file retired
  print as one `fact_retired_by_source` line with their count, as in
  `code index`; its `source_diff.retired` lists them. Each source's insert
  result is bounded as the MCP tool bounds it ([result size](mcp.md#result-size)):
  the first 50 ids of each list, the first warnings, `counts`, and `truncated`,
  and leaves out the `source_diff` the source itself gives. Unchanged sources
  are only counted, in `counts.unchanged`. `--full-result` prints every record
  instead, unchanged sources included, which can be many times the size of the
  synced text.
- Without `--watch`, it exits 1 after printing the result when any source
  `failed`, such as when the LLM is unreachable, even if the other sources
  synced. A `source_skipped` file does not change the exit code.
- Before it extracts a file, it prints `selfgraph: syncing notes/a.md (3/12)` on
  stderr: the file's place among the files it read.
- With `--watch`, it prints `watching notes: 12 files, every 2s`, syncs once, then checks each file's modification time and
  size every `--watch-interval` seconds and syncs only the files that changed or appeared. With
  `--remove-missing`, a deleted file's source is retired. It prints one line per
  source that changed, such as `updated notes/a.md (1 added, 2 kept, 1 retired)`
  or `moved notes/new.md from notes/old.md`,
  and runs until interrupted. It prints the warnings of each pass as a sync
  without `--watch` does. A source that fails prints `failed notes/a.md` and
  its `source_failed` warning, and is synced again when its file changes; a file
  deleted in that poll is retired at the next one. A sync that fails as a whole
  logs `selfgraph: sync failed: ...` on stderr and is tried again at the next
  poll.
- A `DIR` that is not a directory, or a `--watch-interval` that is not a
  positive number or comes without `--watch`, fails with exit code 2.

`--remove-missing` retires only the sources an earlier sync of a folder with the
same name wrote, so it still retires a note deleted after `DIR` was moved.
Sources written by `insert text`, `insert facts`, `code index`, or a sync of a
folder with another name stay as they are. Two folders with the same name are one
folder to the graph, as with [`code index`](code.md) roots: rename one or sync it
into its own namespace. While the folder a source was last synced from still
exists, `--remove-missing` from another folder with the same name retires
nothing and warns [`folder_conflict`](errors.md#folder_conflict), so syncing
`other/notes` never retires the notes of `notes`. Renaming `DIR` gives its files
new source ids; sync an empty folder with the old name with `--remove-missing` to
retire the old ones.

The MCP [`sync_folder`](mcp.md#syncing-a-folder) tool runs the same sync without
`--watch`, on a directory inside the server's working directory.

### `code index`

The index includes literal table mappings and exact model access edges described
in [Code](code.md#table-mappings). No extra flags are needed.

```bash
selfgraph --store kuzu --uri code.kuzu --namespace myapp code index ./myapp
selfgraph --store kuzu --uri code.kuzu --namespace backend code index ./api ./lib --language python --watch
```

Runs [`graph.code.index`](code.md) on one directory or remote git URL, or up to
eight roots that form one graph, and prints JSON, with each warning on stderr.
Retirements print one line per file that retired relations, with their count,
and the JSON `totals` counts files by status, skipped files by reason, resolved
and unresolved calls, entities, relations, and retirements for the run. The JSON is bounded as `sync` bounds it: changed files
come first, `files`, `skipped`, `notices`, and `warnings` hold the first 50
entries, each file's `source_diff` the first 50 ids of each list with their
full length in the file's `counts`, the top-level `counts` has the full length of
each list, and `truncated` is true when one was cut. `--full-result` prints
everything. Text output is not cut: it has a line for every changed file.

It skips hidden folders, dependency folders, and what `.gitignore` and
`.selfgraphignore` files exclude, as in [limits and exclusions](code.md#limits-and-exclusions).
Tests are indexed like other code. To leave them out, pass ignore patterns:

```bash
selfgraph code index . --ignore 'tests/' --ignore '*_test.go' --ignore '*.test.ts'
```
For example, `selfgraph code index https://example.test/team/app.git --ref v1`.
Remote roots fetch a fresh shallow checkout and clean it up after indexing.
`--watch` requires local roots; remote roots fail with `invalid_argument`.
CLI file URLs may name repositories outside the working directory. MCP checks
local repository URL sources for containment before any fetch.

| Flag | Default | Meaning |
|------|---------|---------|
| `--ref REF` | remote default branch | Branch, tag or commit for URL roots; requires at least one remote root. |
| `--language LANGUAGE` | every language with a grammar | Index only this language id, repeatable. |
| `--ignore PATTERN` | | Extra ignore pattern in `.gitignore` syntax, repeatable. |
| `--keep-missing` | | Keep every file indexed before that this run did not index, not only the ones skipped for their language or grammar. |
| `--scip FILE` | | A [SCIP index](code.md#exact-references-from-a-scip-index) built for the project beforehand, repeatable. The calls it settles are linked as it says. |
| `--limit-files`, `--limit-file-bytes`, `--limit-total-bytes`, `--limit-entries`, `--limit-entities`, `--limit-relations N` | see [limits](code.md#limits-and-exclusions) | Change one bound of the run. |
| `--watch` | | Keep polling and index again when a file changes, until interrupted. |
| `--watch-interval SECONDS` | 2 seconds | Time between `--watch` polls, in seconds or with a unit, such as `5`, `5s`, `1m`, or `1h`; requires `--watch`. |
| `--full-result` | | Print every file and source diff in the JSON instead of the first 50 of each list and their counts. |

With `--watch`, it indexes once, then checks the modification time and size of
each file under the roots, outside hidden and dependency folders, every
`--watch-interval` seconds. When one changed, appeared, or went away, it indexes again, which
writes only the changed files. It prints one line per file that changed, such
as `updated src/app.py (1 added, 22 kept, 0 retired)`, and runs until
interrupted. Each run reads the `--scip` files again, but a new one starts a run only
when it is under the roots. A `--watch-interval` that is not a positive number or comes
without `--watch`, or a limit that is not an integer, fails with exit code 2.

### `code impact`

```bash
selfgraph --store kuzu --uri code.kuzu --namespace myapp code impact function:src/db.py:connect
selfgraph --store kuzu --uri code.kuzu --namespace myapp code impact function:src/main.py:main --out --depth 3
```

Runs [`graph.code.impact`](code.md#impact) and prints the result as JSON: the
start, each entity reached with its `distance` and the `via` relation that
first reached it, `notices`, each also printed as a note, and `truncated`. Each
entity is printed as its `id`, `name`, `type`, `path`, and `line`, each `via` as
its `id` and `type`, and each list holds the first 50 entries. `counts` has the
full length of `reached` and `notices`, and with `--diff` or `--since` of
`changed` and `deleted`. `truncated` is also true when the 50 cut a list.
`--full-result` prints every record in full.

```bash
selfgraph --store kuzu --uri code.kuzu --namespace myapp code impact --diff main...HEAD
selfgraph --store kuzu --uri code.kuzu --namespace myapp code impact --since origin/main
selfgraph --store kuzu --uri code.kuzu --namespace myapp code impact --diff --tests
```

With `--diff [RANGE]` or `--since REF` instead of an id, it runs
`git diff --unified=0` in the current folder and prints
[`graph.code.change_impact`](code.md#impact-of-a-change) for the
declarations the range changes. Give one of an id, `--diff`, or `--since`.

| Flag | Default | Meaning |
|------|---------|---------|
| `--diff [RANGE]` | `HEAD` | Start from the declarations `git diff RANGE` changes, such as `main...HEAD`. Without `RANGE`, from what is not committed yet: run `code index` first, or a file whose present text is not indexed gives a `stale_index` notice. |
| `--since REF` | | Short for `--diff REF...HEAD`. |
| `--out` | | Follow what the entity reaches instead of what reaches it. |
| `--tests` | | Print only what is in test code. See [Tests that reach a symbol](code.md#tests-that-reach-a-symbol). |
| `--depth N` | none | Most hops. Without it the walk goes on until nothing new is reached. |
| `--relation-type TYPE` | `CALLS`, `CONSTRUCTS` | Follow this relation type instead, repeatable, such as `--relation-type CALLS --relation-type MAY_CALL` to add [possible calls](code.md#possible-calls). `--type` is a deprecated alias that prints a warning. |
| `--limit N` | 500 | Most entities to reach. `truncated` is true when more were reachable. Without `--full-result`, the first 50 are printed. |
| `--as-of`, `--known-at` | now | Walk the graph as of a time, or only what it held then. |
| `--at-commit SHA` | | Walk the graph as indexed at this git commit, or its nearest indexed ancestor. See [Reading at a commit](code.md#reading-at-a-commit). |
| `--full-result` | | Print every entity and relation in full. Without it, each list is cut to its first 50 entries and each entity to its id, name, type, path, and line. |

### `code unused`

```bash
selfgraph --store kuzu --uri code.kuzu --namespace myapp code unused --skip-handlers --skip-tests
```

Runs [`graph.code.unused`](code.md#unused-functions) and prints the result as
JSON: each function with its `unresolved_calls`, and `truncated`.

| Flag | Default | Meaning |
|------|---------|---------|
| `--skip-handlers` | | Leave out route handlers. |
| `--skip-tests` | | Leave out test code. |
| `--skip-exported` | | Leave out what code outside its file or package can use. See [What counts as exported](code.md#what-counts-as-exported). |
| `--limit N` | 500 | Most functions to print. |

### `code endpoints`

```bash
selfgraph --store kuzu --uri code.kuzu --namespace myapp code endpoints function:src/db.py:connect
```

Runs [`graph.code.endpoints`](code.md#endpoints-that-reach-a-symbol) and prints
the result as JSON: the start, each endpoint with its nearest `handler` and
`distance`, and `truncated`. `--limit N` sets the most endpoints to print
(default 500).

### `code commits`

```bash
selfgraph --store kuzu --uri code.kuzu --namespace myapp code commits
selfgraph --store kuzu --uri code.kuzu --namespace myapp code commits src --revisions main..HEAD
selfgraph code commits --revisions main..feature --pr-number 42 --pr-title "Guard avg" --pr-body "Avoids a zero."
```

Runs [`graph.code.commits`](code.md#commits) on the `DIR`s, the current folder
by default, and prints the sync result. Give it the roots you gave `code index`,
so the commit paths match the indexed ones. A `DIR` outside a git working tree
fails with exit code 2.

| Flag | Default | Meaning |
|------|---------|---------|
| `--revisions RANGE` | `HEAD` | The revision or range `git log` reads, such as `main..HEAD`. |
| `--limit N` | 100 | Most commits to read per root, newest first. |
| `--pr-number N` | | Number of a pull request that includes the commits read. `--pr-title` or `--pr-body` without it is an error. |
| `--pr-title TITLE` | | Its title. |
| `--pr-body TEXT` | empty | Its description. |

### `code hook install`

```bash
selfgraph --store kuzu --uri code.kuzu --namespace myapp code hook install
selfgraph code hook install --remove
```

Writes `post-commit`, `post-merge`, and `post-checkout` hooks in the git
repository of the current folder, in the folder that `core.hooksPath` names when
it is set, else `.git/hooks`. Each hook runs `code index` on the `DIR` roots, or
on the current folder when none is given, from the folder you ran install in and
with the connection flags you passed, and the store settings set as
`SELFGRAPH_*` variables in the shell, so a relative `--uri` or `DIR` means the
same thing. A variable that holds a credential is left out, so git must get it
from its own environment. It calls this install by its absolute path, so it runs from a shell
or git client that lacks your virtual environment on `PATH`. It runs in the
background, so a commit never waits for it and never fails because of it; its
output goes to `selfgraph-hook.log` in the git folder, such as
`.git/selfgraph-hook.log`, a new file for each run that ends with `exit N`, the run's exit status.
It prints one line per hook, such as `post-commit: wrote .git/hooks/post-commit`.

Some git commands change files without running any of these hooks:
`git reset --hard`, `git stash pop`, and `git rebase --abort`. The graph keeps
the old code until the next commit, merge, or checkout, so run `code index`
after them. While a merge or rebase stops on a conflict, a file with conflict
markers is skipped as `merge_conflict` and keeps what was indexed for it before.

The index runs only for the working tree you ran install in. Repositories that
share a `core.hooksPath` folder, and the linked worktrees of one repository,
share the hook files, so run install in each one you want indexed, with its own
flags. A line names its working tree by absolute path: after you move the
repository, run install again.

- The SelfGraph lines sit between `# >>> selfgraph code hook >>>` and
  `# <<< selfgraph code hook <<<`. A hook that already exists keeps its other
  lines and gets the block at its end; a hook that does not gets `#!/bin/sh`
  and the block. Each hook is made executable.
- Install refuses, and writes no hook, when an existing hook could not run the
  block: one whose shebang names a program other than `sh`, `bash`, `dash`,
  `ash`, `ksh`, or `zsh`, or one with an `exec` that runs a command or a final
  `exit`, since lines added at its end would never run. Call `code index` from
  such a hook by hand. It also never writes through a hook that is a symlink, so
  a script tracked in the repository is never changed; add the lines to that
  script by hand, or replace the link with a file. Install and `--remove` also
  refuse, naming the hook and line, when a marker has lost its partner, rather
  than guess where the block ends.
- Installing again replaces this working tree's line in the block, so the latest
  flags and roots win, and prints `unchanged` when nothing differs. The lines of
  other working trees stay.
- The index goes to the namespace `default` unless you pass `--namespace`, and so do
  the notes an agent saves over MCP. Install says so on stderr, as `selfgraph install`
  does when the hook is already there
  ([code and notes in one store](code.md#code-and-notes-in-one-store)).
- `--commits` also runs `code commits` on the same roots once `code index` is done.
- `--remove` takes this working tree's line out, the block with its last line,
  and deletes a hook only when nothing but a shebang is left. Run it before you
  delete a worktree. A hook that keeps other lines prints
  `post-commit: removed the selfgraph lines from .git/hooks/post-commit`.
- Outside a git working tree, with a `DIR` that is not a directory, or with a
  credential (`--auth`, `--llm-api-key`, or a URI with a user or password), it
  fails with exit code 2 before writing anything. Set the credential as a
  `SELFGRAPH_*` variable where git runs instead; the hook inherits it.
- Python writes the `selfgraph` command that [`install`](#install) uses.
  TypeScript writes the absolute paths of the Node and the `selfgraph` script
  that ran the install, so it runs that copy with its grammars, never downloads
  one, and never runs a copy that a checked out branch puts in `node_modules`.

### `code hook status`

```bash
selfgraph code hook status
```

Prints one line per hook with the command it runs for this working tree, such as
`post-commit: runs selfgraph code index . from .git/hooks/post-commit`, or
`post-commit: not set in .git/hooks/post-commit`, or what keeps a damaged hook from being read, then how the newest run ended
and where its log is: `last run: ok, log .git/selfgraph-hook.log`,
`failed with exit N`, `still running or no exit status`, or `none`. Outside a
git working tree it fails with exit code 2.

### `migrate`

`migrate [--from FILE] [--to FILE] [--to-store ladybug]` copies every namespace
of a Kuzu or SQLite file into this project's [local HydraDB
node](backends.md#the-local-hydradb-node) through
[snapshots](exports.md#snapshot-backup-and-restore), history and timestamps
included. It prints the source path, the node's URI, and per namespace the node
and edge rows written with the `entities` and `relations` it now holds, the
counts `namespaces` prints.

- The source defaults to this project's [SQLite file, else its Kuzu file, else
  `~/.selfgraph/default.kuzu`](backends.md#switching-from-kuzu-or-sqlite); name
  another file with `--from`. The source file is left as it was.
- It refuses a node where a namespace it would copy holds data, deletion records
  and a stored schema included, and names those namespaces for `drop-namespace`, or for `export snapshot` and
  `import snapshot` to copy one into a new namespace. A copy that fails or is
  stopped with Ctrl-C drops the namespaces it wrote. It marks the project
  migrated once every namespace copied, so the default store becomes HydraDB.
- A source namespace that holds only a schema is copied. One that holds only
  deletion records is skipped with a note on stderr.
- With `--store` (or `SELFGRAPH_STORE`) set, it copies into that store at
  `--uri`, `--auth`, and `--database` instead, only the namespace `--namespace`
  (or `SELFGRAPH_NAMESPACE`) names when one is set. It refuses only the
  namespaces it would copy that the store already holds, refuses a store file
  that is the source file, writes no `migrated` mark, and fails with
  `invalid_argument` when `--to` or `--to-store` is also given ([Moving to a
  server store](backends.md#moving-to-a-server-store)).
- `--to` copies into a new or empty SQLite file instead: it copies into a
  `.migrating` file beside it and renames it over the target only when the copy
  succeeds, so a failed copy leaves the target as it was, and it refuses a
  target that already holds data.
- `--to-store ladybug` copies the same way into a new or empty
  [LadybugDB](backends.md#ladybugdb) file, `--to` or else this project's
  `.ladybug` file.
- A `--to` ending in `.kuzu`, or in `.ladybug` without `--to-store ladybug`, fails
  with `invalid_argument`, since `migrate` writes only SQLite and LadybugDB files.

### `query`

`query CYPHER --param KEY=VALUE` runs one statement.

- Unlike the MCP `run_cypher` tool, it can write, even delete the whole graph.
  Neither is scoped to the namespace. `--read-only`, or `SELFGRAPH_READ_ONLY=1`,
  opens the store read-only and refuses a statement that is not a single read
  with `read_only_query`, the same check `run_cypher` makes.
- `query --help` shows a namespace-scoped example per backend.
- Every `$name` the query references (outside literals and comments) needs a
  `--param`, else it fails with `missing parameter $name`. Unreferenced params
  are dropped.
- A query that returns no rows, or that the backend rejects, comes with
  [notes](backends.md#cypher-notes) on labels, relationship types, and names the
  namespace does not hold.

### Arguments

**Ids.** A relation, preference, or decision id must start with `relation:`,
`preference:`, or `decision:` for every command that takes one.

**`KEY=VALUE` flags** (`--prop`, `--set`, `--param`) parse VALUE as JSON when it
is valid JSON. So `zip=12345` stores the number. Write `zip='"12345"'` to keep
text. `NaN`, `Infinity`, and `-Infinity` are not JSON, so they stay text, while a
number too large for a float, such as `1e400`, raises `ValidationError`. A pair
without `=` fails naming the flag (`--prop expects KEY=VALUE`).

**Time flags** (`--event-time`, `--as-of`, `--known-at`, `--valid-from`, `--valid-to`, `--since`, `--until`,
`--now`, `--older-than`) take ISO 8601 text or a
[relative time](inserting.md#relative-times) such as `7d`. No offset, or a bare
date, means UTC, and `2021` or `2021-06` is the start of that year or month.
Times in output are UTC with a `Z` suffix. `insert facts --event-time` is the
default for items without their own.

**Updates.**

- Repeatable flags merge into what is stored. `entity update --alias` and
  `--prop` add, `--remove-alias` and `--remove-prop` drop, and
  `--external-id SYSTEM=ID` sets.
- `relation update` takes `--set` and `--remove` (aliases `--prop` and
  `--remove-prop`). Removing an absent key is ignored.
- `entity update --type` cannot change the type, since it is part of the id. A
  spelling with the same id form (`person` for `Person`) is adopted only when it
  is a schema type name. Otherwise the stored type is kept.
- `decision update --step` and `--alternative` replace their lists.
- `--clear FIELD` (repeatable) clears a decision or preference field. The
  clearable fields are listed in [Clearing fields](resources.md#clearing-fields).

**Preferences.** `preference list` without a subject lists every subject and
filters by `--key` and `--stance`. `preference create --about` sets the entity a
preference is about. Its `VALUE` must be an existing entity id.

**Versions.** `relation versions` and `preference versions` list newest first.
`--oldest-first` reverses them.

**Evidence.** `relation create` and `relation update` take `--evidence JSON`
(repeatable). It is an object `{"source_id": ..., "quote": ...,
"start_offset": ..., "end_offset": ..., "confidence": ...}` or an array of them,
with `confidence` from 0 to 1. `update` adds to the existing evidence.

**Per-call overrides.** Both inserts and `sync` take `--resolver` and
`--contradiction`, and `relation create` takes `--contradiction`, to override the
global flag for one call.

**Retired relations.** `relation list --include-invalidated` adds relations a
[contradiction](schema.md#contradictions) retired.
`relation list --as-of T` lists the versions valid at T, and `--known-at T`
only what the graph held at T.
`relation list --valid-from T --valid-to T` lists the versions valid over a range
of event time instead, with `--valid-mode starts` for those that took effect in
it (see [Over a range of event time](retrieval.md#over-a-range-of-event-time)).

**Bad input.** A bad input file or setting fails with one `path: message` line per
problem, such as `invalid facts: entities[0].name: field required`. See
[errors](errors.md#messages).

## Exit codes

A failed command prints the error on stderr: its [code](errors.md#codes) and
message, the command that failed, the field at fault when there is one, the
code's hint, the docs link, and the installed copy of the docs:

```
error[not_found]: Entity 'person:ad' does not exist in namespace 'default'; did you mean 'person:ada'?
command: selfgraph entity get
hint: The object does not exist in the namespace the message names. Check the id and the namespace, and use the `did you mean` suggestion when there is one. Do not create a placeholder object just to make the call pass.
docs: https://github.com/hydra-db/selfgraph/blob/v<version>/docs/errors.md#not_found
agent guide: /path/to/site-packages/selfgraph/errors.md#not_found
```

A missing file prints `error: <message>` alone. Any other error that is not a
SelfGraph error prints `error[internal_error]` with the same lines. A
warning prints as `selfgraph: <code>: <message>`, followed the first time its
code appears by a `hint:` line from
[Warning codes](errors.md#warning-codes).

| Code | Meaning |
|------|---------|
| `0` | Success. |
| `1` | A check that did not pass, after printing its result: `readiness` with `"ready": false` (the store is unreachable or the namespace is empty), `check-citations` and `doctor` with `"ok": false`, `install --check` with a file that is outdated or missing, and `sync` with a `"failed"` source. A runtime failure: a missing id (`get`, `update`, `delete`, `not_found`), a conflict (`already_exists`), a backend or connection error (`query_failed` and the other store codes), or an LLM error (`extraction_failed` and the other LLM codes). A `get` for a missing id prints the error on stderr and nothing on stdout. The library and MCP return `null` instead. |
| `2` | Invalid input or usage, decided by the error code rather than the class: a bad flag or setting (`invalid_argument`, `unknown_key`, `invalid_setting`), a missing schema or a schema violation, a bad cursor, a missing or unreadable file (`insert facts nofile.json`, `--instructions nofile.json`), invalid JSON or `--schema`, `--instructions`, or `--prompts` content, or a malformed prompt template. `invalid_setting` is 2 even when a `StoreError` raises it, such as a `bolt://` URI that the HydraDB driver rejects. |
| `130` | Interrupted with Ctrl-C. |
| `141` | The reader of stdout closed early, as with `head`. |

## Secrets

Command-line arguments are visible to other users through `ps` and land in shell
history. Pass credentials through the environment:

```bash
export SELFGRAPH_AUTH=neo4j:password       # instead of --auth
export SELFGRAPH_LLM_API_KEY=sk-...        # instead of --llm-api-key
export SELFGRAPH_MCP_TOKEN=...             # instead of mcp --token
selfgraph --store neo4j --uri bolt://localhost:7687 \
  --llm-provider openai --llm-model gpt-4o-mini \
  insert text "Acme acquired Beta Corp." --source-id notes
```

## Names across surfaces

The CLI and MCP name some arguments differently from the library. MCP tools take
the library's keyword names. TypeScript uses the Python names, with camelCase
methods (`runCypher`) and options in a trailing object
(`entities.create(name, type, { id })`).

| Library | CLI | MCP |
|---------|-----|-----|
| `entities.create(name, type, aliases=[...])` | `entity create --name N --type T --alias A` | `create_entity` `name`, `type`, `aliases` |
| `external_ids={"crm": "42"}` | `--external-id crm=42` | `external_ids` |
| `properties={...}` | `--prop KEY=VALUE` | `properties` |
| `entities.update(id, properties=, remove_properties=, aliases=, remove_aliases=)` | `entity update ID --prop`, `--remove-prop`, `--alias`, `--remove-alias` | `update_entity` same names |
| `entities.get(id, as_of=, known_at=)`, also `relations`, `preferences`, `decisions` | `entity get ID --as-of T --known-at T`, also `relation`, `preference`, `decision` | `get_entity` `id`, `as_of`, `known_at`, also `get_relation`, `get_preference`, `get_decision` |
| `entities.find(name, type=, fuzzy=, limit=)` | `entity find NAME --type T --fuzzy --limit N` | `find_entities` same names |
| `entities.find(external_id={"crm": "42"})` | `entity find --external-id crm=42` | `find_entities` `external_id` |
| `entities.evidence`, `merges`, `unmerge(merge_id)` | `entity evidence`, `merges`, `unmerge` | `entity_evidence`, `entity_merges`, `unmerge_entity` |
| `entities.merge(survivor_id, absorbed_id, dry_run=, note=, actor=)` | `entity merge SURVIVOR ABSORBED [--dry-run] [--note] [--actor]` | `merge_entities` `survivor_id`, `absorbed_id`, `dry_run`, `note`, `actor` |
| `entities.retype(id, type, dry_run=)` | `entity retype ID TYPE [--dry-run]` | `retype_entity` `id`, `type`, `dry_run` |
| `relations.create(from_entity, type, to_entity)` | `relation create FROM TYPE TO` | `create_relation` `from_entity`, `type`, `to_entity` |
| `relations.list(from_entity=, to_entity=)` | `relation list --from --to` | `list_relations` `from_entity`, `to_entity` |
| `relations.list(certified=)` | `relation list --certified`, `--no-certified` | `list_relations` `certified` |
| `relations.list(as_of=, known_at=)` | `relation list --as-of --known-at` | `list_relations` `as_of`, `known_at` |
| `relations.list(valid_from=, valid_to=, valid_mode=)`, also `search`, `retrieve`, `neighbors` | `--valid-from`, `--valid-to`, `--valid-mode` | `valid_from`, `valid_to`, `valid_mode` |
| `insert.facts(..., placeholders=True)`, `entities.list(placeholder=True)` | `insert facts --placeholders`, `entity list --placeholder` | `insert_facts` `placeholders`, `list_entities` `placeholder` |
| `insert.facts(..., replace_source=True)` | `insert facts --replace-source` | `insert_facts` `replace_source` |
| `relations.update(id, set_properties=, remove_properties=, event_time=, evidence=)` | `relation update ID --set KEY=VALUE --remove KEY --event-time T --evidence JSON` | `update_relation` `set_properties`, `remove_properties`, `event_time`, `evidence` |
| `relations.correct(id, event_time=, revision=)` | `relation correct ID --event-time T --revision N` | `correct_relation` `id`, `event_time`, `revision` |
| `relations.end(id, at=, evidence=)` | `relation end ID --at T --evidence JSON` | `end_relation` `id`, `at`, `evidence` |
| `evidence=[{...}]` on `relations.create` | `relation create --evidence JSON` | `create_relation` `evidence` |
| `relations.versions(id, newest_first=False)` | `relation versions ID --oldest-first` | `relation_versions` `newest_first: false` |
| `relations.evidence` | `relation evidence` | `relation_evidence` |
| `relations.certify(id, by=, note=)`, `uncertify(id)` | `relation certify ID --by NAME --note TEXT`, `relation uncertify ID` | `certify_relation` `id`, `by`, `note`; `uncertify_relation` |
| `readiness()`, `check_answerable(question, terms=)` | `readiness`, `check-answerable QUESTION --term T` | `check_readiness`, `check_answerable` |
| `retrieve(..., numbered=True)`, `check_citations(answer, evidence)` | `retrieve --numbered`, `check-citations ANSWER_FILE --evidence FILE` | `retrieve` `numbered`, `check_citations` `answer` |
| `namespaces()`, `SelfGraph(namespace=)` | `namespaces`, `--namespace` | `list_namespaces`, `use_namespace` |
| `insert.text(..., schema=, schema_mode=, instructions=, prompts=)` | global `--schema`, `--schema-mode`, `--instructions`, `--prompts` | `insert_text` same names, per call |
| `insert.sync(sources, remove_missing=, folder=, path=, chunking=, chunk_size=, chunk_overlap=, force=, dry_run=)` | `sync DIR --remove-missing --chunking --chunk-size --chunk-overlap --force --dry-run --full-result` (reads the files, `DIR` is the folder) | `sync_folder` `directory`, `[remove_missing]`, `[chunking]`, `[force]`, `[dry_run]`, `[full_result]` (reads the files, `directory` is the folder) |
| `insert.text(..., chunking=, chunk_size=, chunk_overlap=)` | `insert text --chunking --chunk-size --chunk-overlap` | `insert_text` `chunking` |
| `insert.text(..., force=)` | `insert text --force` | `insert_text` `force` |
| `preferences.create(subject_entity, key, value_entity)` | `preference create SUBJECT KEY VALUE` | `create_preference` `subject_entity`, `key`, `value_entity` |
| `about_entity=` | `preference create --about` | `about_entity` |
| `preferences.list(subject_entity)` (first positional) | `preference list [SUBJECT]` | `list_preferences` `subject_entity` |
| `preferences.update(id, properties=, remove_properties=, clear=[...])` | `preference update ID --prop`, `--remove-prop`, `--clear` | `update_preference` same names |
| `decisions.create(title, steps=[...])` | `decision create TITLE --step ID` (repeatable, in order) | `create_decision` `title`, `[steps]` |
| `actor_entity=`, `outcome_entity=`, `alternative_entities=[...]` | `--actor`, `--outcome`, `--alternative` (repeatable) | same names |
| `event_time=` | `--event-time` | `event_time` |
| `run_cypher(query, params)` | `query CYPHER --param KEY=VALUE` | `run_cypher` `query`, `params` (read-only) |
| `maintenance.decay`, `prune`, `dedupe_relations`, `rename_type(dry_run=True)`, `migrate_attributes` | `maintenance decay`, `prune`, `dedupe-relations`, `rename-type`, `migrate-attributes`, `--apply` to write | `maintenance_*` with `dry_run: false` to write |
| `maintenance.duplicate_entities(type=, threshold=, limit=, max_comparisons=)` | `maintenance duplicate-entities --type T --threshold X --limit N --max-comparisons M` | `maintenance_duplicate_entities` same names (`max_comparisons` defaults to 1,000,000) |

Watch the property argument: `entities.update` and `preferences.update` take
`properties=` (CLI `--prop`), while `relations.update` takes `set_properties=`
(CLI `--set`).

## Changes between known times

```bash
selfgraph diff --since 2026-01-01T00:00:00Z --until 2026-02-01T00:00:00Z
selfgraph diff --since 2026-01-01T00:00:00Z --json
selfgraph diff --since 7d --until 1d
selfgraph diff --since 2026-01-01T00:00:00Z --entity service:auth
selfgraph diff --since 2026-01-01T00:00:00Z --entity service:auth --timeline
selfgraph diff --since 2026-01-01T00:00:00Z --limit 100
selfgraph diff --since 2026-01-01T00:00:00Z --limit 100 --cursor CURSOR
```

One line per change, then a count of each kind that has changes, or `No changes`:

| Mark | Change |
|------|--------|
| `+` | Created entities, added relations and preferences, decisions, merges, source versions |
| `~` | Entity property edits, revised relations and preferences, updated decisions; an edit or revision ends with each changed property as `key OLD -> NEW` |
| `-` | Retired relations and preferences (with `invalidated_by` and `reason`), undone merges |
| `*` | Certified and uncertified relations |
| `x` | Deleted entities and relations, with the cause |

| Flag | Does |
|------|------|
| `--since`, `--until` | Set the known-time window `(since, until]`. `until` defaults to now. |
| `--entity ID` | Keeps only changes that involve [that entity](diffs.md#one-entity). |
| `--timeline` | Prints `AT CHANGE ID`, with the endpoints and type of a relation, in [time order](diffs.md#timeline) instead of grouped lines. |
| `--limit N`, `--cursor C` | Print one [page](diffs.md#pages), then `Next cursor: CURSOR` while more follow. Keep `--since` and `--entity` the same. |
| `--json` | Prints the typed result, with `limitations`, `limitation_codes`, and `next_cursor`. With `--timeline` it prints `since`, `until`, `events`, `limitations`, `limitation_codes`, and `next_cursor`. `--output json` and `SELFGRAPH_OUTPUT=json` do the same. |

Entity edits other than property changes and event time corrections are not
visible. See
[diff semantics and limits](diffs.md).

## LLM key

`selfgraph llm enable provider/model [AGENT...] --api-key-env MY_KEY` installs the
extraction extra (TypeScript: into `~/.selfgraph/mcp`) and merges LLM settings into existing entries. Add `--dry-run`
to print the diff without installing or writing, or `--global` for user entries.
Without `--api-key-env`, the provider's own key variable, such as `OPENAI_API_KEY`, is used.
`selfgraph install --llm-api-key-env MY_KEY` also accepts a named key reference.
See [enable extraction after setup](install.md#enable-extraction-after-setup), and
[with an LLM](inserting.md#with-an-llm) for the key and `LLMConfig` options.
