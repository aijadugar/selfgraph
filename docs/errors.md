# Errors

Every error SelfGraph raises is a `SelfGraphError`. Catch it to handle them all,
or catch a subclass to handle one case. TypeScript exports the same classes.

```python
from selfgraph import NotFoundError, SelfGraphError

try:
    await graph.relations.update("relation:abc", set_properties={"title": "Chair"})
except NotFoundError:
    ...
except SelfGraphError as exc:
    print(exc)
```

| Exception | Default code | Raised when |
|-----------|--------------|-------------|
| `SelfGraphError` | | Base class for every error below. |
| `ValidationError` | `invalid_argument` | An argument, setting, or input fails validation. |
| `NotFoundError` | `not_found` | A required record does not exist. |
| `ConflictError` | `already_exists` | A write conflicts with the current state, such as `create` with an existing id. |
| `SetupError` | `missing_package` | An LLM dependency is missing when constructing the client or graph. Other missing packages raise this code with another class; see [`missing_package`](#missing_package). |
| `ExtractionError` | `extraction_failed` | Text extraction or the LLM contradiction judge fails (a missing or rejected API key, an unknown model, a call that failed with nothing extracted, or a failed judge call). |
| `PromptTemplateError` | `invalid_prompt_template` | An extraction prompt template is malformed. |
| `StoreError` | `query_failed` | The backend rejects a query, a connection fails, or the graph or store is closed. |
| `TransientError` | `write_conflict` | A `StoreError` from a concurrent write conflict that still failed after the SDK's retries, a busy server, or a dropped connection. Retry it. |

## Codes

Every error carries a stable `code` that names the failure and its repair, so
callers branch on it instead of parsing the message. A class has
a default code, and a raise site that knows more passes a narrower one, such as
`llm_required` on a `ValidationError`. Codes are a wire format: Python and
TypeScript raise the same code for the same failure, and renaming one is a
breaking change. So is raising a different code for a failure that already
raises one, since a caller that branches on the old code stops matching.

- `code`: one of the codes below (TypeScript type `ErrorCode`).
- `field`: the argument, input key, or setting at fault, such as
  `entities[0].name` or `uri`, when the error is about one; otherwise None
  (TypeScript `undefined`).
- `hint`: how to repair the code, the first paragraph of its section below.
- `violations`: on a `ValidationError` with code `schema_violation` from a
  strict write, each violation as `{code, message, item, property, value}`
  (see [Modes](schema.md#modes)); otherwise empty. `to_dict()`
  (TypeScript `toJSON()`) and an MCP error leave it out when it is empty.
- `retryable`: whether the same call can succeed when run again unchanged;
  true for a `TransientError` and for `llm_rate_limited`.
- `docs`: a link to the code's section below, at the installed release (tag
  `v<version>` for Python, `ts-v<version>` for TypeScript).
- `agent_guide` (TypeScript `agentGuide`): the absolute path of the same section in the copy of this page
  installed with the package, readable without a network:
  `<site-packages>/selfgraph/errors.md#<code>` for Python,
  `<node_modules>/@hydradb/selfgraph/errors.md#<code>` for TypeScript. Run from
  a source checkout, it points at the checkout's `docs/errors.md`. The
  package also installs `skill/SKILL.md` with task-specific references and examples.
- In TypeScript, compare `error.code` rather than using `instanceof`: the ESM and
  CommonJS builds each define their own classes, so an error thrown by one is
  not an instance of the other's class.
- `to_dict()` (TypeScript `toJSON()`): the fields above with the message and
  class name, as the MCP server returns them. `field` is left out when there
  is none. TypeScript types the result as `ErrorFields`. `NotFoundError` and
  `ConflictError` share the TypeScript class `ObjectError`.

```python
from selfgraph import SelfGraphError

try:
    await graph.relations.certify("relation:abc", by="ops")
except SelfGraphError as exc:
    if exc.retryable:
        ...  # run the same call again
    elif exc.code == "relation_invalidated":
        ...  # act on the current version instead
```

The [CLI](cli.md#exit-codes) prints the code, the command, the hint, and both
links, and an [MCP error result](mcp.md#errors) carries them as fields.

### Arguments and settings

#### `invalid_argument`

An argument, input field, or option has an invalid value. Use the message and `field` to locate it and supply the required type, format, or range.

For entity content errors in `insert.facts` and the `facts` argument of
`insert.text`, `field` identifies the zero-based batch entry, for example
`entities[13]`. The message includes a short preview of its type and name.
Shape errors can point to a more specific key such as `entities[13].bogus`.

A time takes an ISO 8601 value such as `2024-01-02T03:04:05Z`, `2024-01-02`,
`2024-01`, or `2024` within years 1 to 9999, and the message says so when a time is at fault.

`correct` on a relation or preference raises it with `field="event_time"` when
the new start is at or after the next revision's start or the version's own
end, such as `relation ID revision 1 cannot start at T; it must start before
T2, when revision 2 starts`. Pick a time before that limit.

Remote code fetch or ref failures, including missing git, use `invalid_argument`
with `field="roots"`. Install git and check the repository, ref, and git access.
The error omits the URL and git output so credentials are not exposed.
On MCP, a local repository URL that resolves outside the server working directory
also raises `invalid_argument` with `field="roots"`, before any fetch.

#### `unknown_key`

The call does not accept the key or option named in the message. Rename it to the `did you mean` suggestion when present; otherwise check the accepted keys for that call. Preserve the intended value.

Every public method of the graph and its resources that takes arguments raises it for an option it does not take, so a misspelled keyword argument in Python is this error rather than a bare `TypeError`. The message names the method as TypeScript does, such as `unknown option 'kind' for search` or `unknown option 'valid_from' for entities.get`.

#### `credential_in_project`

Keep raw credentials out of project files. Pass --global to write the entry, with the credential in its `env`, to your private user config. For the login or the LLM key, --auth-env NAME or --llm-api-key-env NAME writes only the name of the variable that holds it.

#### `invalid_setting`

A graph setting is missing or invalid. Correct the setting named by the message or `field` in the graph options, CLI flag, or corresponding `SELFGRAPH_*` environment variable, then reconnect.

#### `llm_required`

The call needs an LLM and none is configured. Configure one: the `llm` option,
or `--llm-provider` and `--llm-model` in the CLI and MCP server. Do not lower
`level` or turn the feature off to avoid the LLM unless the user asks.

#### `embedder_required`

The `embeddings` seeds or rerank tier needs an embedder. Pass one with the
SDK's `embedder` option. The CLI and MCP server cannot take one: there, ask the
user before you use the tier the message names instead.

#### `schema_required`

Strict schema mode, exporting the schema, or suggesting what it lacks needs a
schema. Pass one: the `schema` option, or `--schema` when you start the CLI or
MCP server. Or store one in the namespace, which a graph or server opened later
without a schema loads: the first write of a graph opened with a schema stores
it. Do not switch to schema mode `warn` unless the user asks.

#### `schema_violation`

The write contains facts that do not match the strict schema. Correct the types, properties, endpoints, or relation counts identified in the message and retry the write. Ask the user before changing the schema or its mode.

A relation over its `max_count` is a [contradiction](schema.md#contradictions).
When the newer fact replaces the older one, contradiction mode `supersede`
retires the older relation instead of failing.

#### `schema_outdated`

A newer schema version is stored in the namespace, and this graph's older schema would replace it, so the write was refused. Open the graph with the stored schema or a newer version of it, or without a schema to use the stored one. Ask the user before lowering the stored schema's version.

A write stores the graph's schema in its namespace. When both versions are
dotted numbers, such as `"2"` or `"1.4.0"`, a schema with a lower `version`
than the stored one never replaces it, and the write raises instead. See
[Schema versions](schema.md#schema-versions).

#### `missing_package`

An optional package is not installed. Run the install command in the message, or
ask the user to.

LLM dependency checks raise `SetupError` at client or graph construction, before
any extraction runs. Catch it separately from runtime `ExtractionError`.

Other places raise the same code with another class: a store whose package is
missing (Kuzu, LadybugDB, FalkorDB, Neo4j) raises `StoreError`, embeddings without
the LLM packages raise `ExtractionError`, `install` raises `ValidationError`, and
the MCP server without its package raises `SelfGraphError`. Check `code`, not the
class.

#### `outdated_package`

An optional package is older than SelfGraph needs. Run the upgrade command in the
message, or ask the user to.

`KuzuStore` checks the kuzu version when it opens, once per store, and refuses a
kuzu older than 0.11.3 with this code. The message names the version it found.
A pre-release of 0.11.3 or later passes, and so does a version string that the
check cannot read.
`LadybugStore` does the same for a ladybug package older than 0.23.1.

#### `unbound_variable`

The query plan uses a variable that its `nodes` and `relations` do not declare.
Declare it there, or use one of the variables the message lists.

#### `unsupported_plan`

A query plan reads one node, or one relation between two different nodes, and
only the fields the message lists. Reshape the plan, or use `neighbors`,
`find_path`, or `retrieve` for a longer path.

#### `read_only_query`

`run_cypher` and `query --read-only` run a single read. Write through the typed
tools or commands instead. Do not reword the query to get a write past the guard.

The message names the keyword, escape, or opening word that was refused.
[`run_cypher`](mcp.md#run_cypher) lists every blocked keyword.

#### `remote_code_disabled`

This MCP server does not fetch remote git URLs. Index a directory inside the
server's working directory instead, or ask the user to restart the server with
`--allow-remote-code` or `SELFGRAPH_ALLOW_REMOTE_CODE=1`.

`index_code` raises it with `field="paths"` for an `http://`, `https://`,
`ssh://`, or `git://` URL or an SSH path such as `git@example.test:team/app.git`,
before git runs, unless the server was started with
[the opt-in](mcp.md#indexing-code). `file:` URLs inside the working directory
are local and stay allowed. The SDK and CLI `code index` are not affected.

#### `profile_required`

This MCP server's tool profile does not allow the argument named by `field`.
Leave the argument out, or ask the user to restart the server with the
`--tools` profile the message names or `SELFGRAPH_TOOLS`.

`insert_text` and `insert_facts` (and their `upsert_` aliases) raise it before
any write. `replace_source` needs the `write` profile or larger, and so does a
`contradiction` of `supersede` or `llm` stronger than the server's, or a
`schema` with a `max_count` while the contradiction mode in effect is
`supersede` or `llm`, since each can retire relations other writers stated. Below the
`admin` profile, `schema_mode` cannot be looser than the server's (`off` below
`warn` below `strict`), `schema` is refused when the server has a schema, and
a relation in `facts` cannot list `certifications`. A stricter `schema_mode`,
or a `schema` on a server without one, is allowed. The SDK and CLI are not
affected.

#### `tool_not_served`

This MCP server leaves the tool out on purpose: it is read-only, or it keeps
every session in one namespace. Do not retry the call under another name; use
the tools it lists, or ask the user to restart the server with the flag the
message names.

A [read-only](mcp.md#read-only-mode) server raises it with `field="read_only"`
for a tool that writes, and a [pinned](mcp.md#pinning-the-namespace) one with
`field="pin_namespace"` for `use_namespace` and `run_cypher`. When the tool also
needs a larger `--tools` profile, the message names that profile next to the
flag. A tool that only a larger `--tools` profile serves stays
`invalid_argument` with `field="tools"`.

#### `cypher_query_limit`

Shorten the Cypher statement or reduce its delimiter nesting before trying again.

Raw Cypher is limited to 65,536 UTF-8 bytes and 32 nested delimiters. The
error identifies which limit the `query` exceeded.

#### `cypher_run_limit`

The raw Cypher query ran past its `timeout` or returned more rows than its `max_rows` cap or the server's own result cap, so it was stopped. Narrow it with a WHERE filter, a LIMIT, or an aggregate, then run it again. Ask the user before you raise `timeout` or `max_rows`.

`run_cypher` runs each query with a timeout of 30 seconds and a cap of
10,000 rows unless the graph's `cypher_timeout` and `cypher_max_rows`
options or the call's own `timeout` and `max_rows` set others. The `field` is `timeout` or `max_rows`, naming the limit that stopped
the query, and is unset when a FalkorDB server's `RESULTSET_SIZE` stopped it. See [backends](backends.md#raw-cypher-limits) for which stores
apply the timeout.

#### `scan_too_large`

The duplicate scan would compare more same-type name and alias pairs than
`max_comparisons` allows, so it did not start. Pass `type` to scan one type and
the types it may merge with. Ask the user before you raise `max_comparisons`:
the scan time grows with the square of the largest type's size.

`maintenance.duplicate_entities` raises it when its similarity pass would
compare more pairs than `max_comparisons`. The MCP tool
`maintenance_duplicate_entities` sets `max_comparisons` to 1,000,000 by
default. See [duplicate_entities](maintenance.md#duplicate_entities).

#### `delete_limit`

The prune would remove more entities and relations than `max_delete` allows, so it removed nothing. Review its dry run and narrow the criteria, such as an earlier `older_than` or `types`. Ask the user before you raise `max_delete`.

An applied `maintenance.prune` raises it when its plan's `entity_ids` and
`relation_ids` together number more than `max_delete`, before any delete. A
dry run never raises it. The CLI flag is `--max-delete N`, and a failed prune
exits nonzero. A [scheduled run](maintenance.md#schedule) that hits it deletes
nothing that time, logs the failure, and runs again on time. See
[prune](maintenance.md#prune).

### Graph state

#### `not_found`

The requested object id was not found in the active namespace. Check the id and namespace in the message; use the `did you mean` id when present, or list objects in that namespace to find the correct id. Do not create a placeholder to bypass the error.

For an entity id, the message names the namespace and suggests a close
existing id of the same type, such as `did you mean 'person:ada'?`. Reads give
the same message as `entity get`: `neighbors`, `find_path` (`path` in
the CLI), and `retrieve` with `entity_ids`. To stay cheap, the lookup reads at most
500 ids from each of three places: ids that share all but the last two
characters of the missing id, ids that share the name's first character, and
the type's first ids. It suggests the closest id among those, so in a large
namespace a closer id elsewhere can be missed.

#### `already_exists`

An object with this id already exists, or a property rename's new key is already
set on an entity. Update the object, or insert it, which upserts; for a
property, pick a key no entity of the type has, or drop that key first. When a
retype or rename lands on a taken id, merge the two entities, or pick another
type or name.

#### `immutable_identity`

The change touches a field that is part of the object's id: an entity's type, a
relation's endpoints and type, or a preference's subject, stance, key, and
value. Change an entity's type with `entities.retype` (CLI `entity retype`, MCP
`retype_entity`). For a relation or preference, create a new one instead of
updating this one.

#### `external_id_conflict`

Two mentions of one entity id carry different values for an external id key.
External ids are an entity's stable handles, so a disagreement means they are not
the same entity. Give the mentions separate ids or names, or correct the external
id that is wrong. Do not drop the external id to make the write pass.

#### `unknown_reference`

An entity or relation id in the input does not exist in the active namespace. Correct the referenced id or namespace, or create the referenced object first when supported by the facts.

#### `relation_certified`

A certified relation blocks the change. Certification is a person's sign-off, so
ask the user before uncertifying it. Do not uncertify it yourself to make the
call pass.

See [certification](trust.md#certification) for what certification protects.

#### `relation_invalidated`

The relation was invalidated (superseded or retired). Act on its current
version. Create it again only when the facts say it holds again.

#### `preference_invalidated`

The preference was superseded by its opposite stance. Act on the current
preference. Create it again only when the facts say it holds again.

#### `merge_reverted`

The merge was already reverted. There is nothing left to undo.

#### `merge_order`

A later merge moved what this merge wrote. Unmerge the later merge named in the
message first, then this one.

See [merge records and unmerge](resolution.md#merge-records-and-unmerge).

#### `unfinished_move`

An earlier merge or retype of this entity stopped part way, so its facts are split between two ids. Run the call named in the message again to finish it, then run this one.

Only an auto-commit store (HydraDB, Kuzu, FalkorDB) can be left in this state. See
[concurrency](backends.md#concurrency).

#### `invalid_cursor`

The cursor is malformed or does not match this listing. Restart the listing without a cursor, then pass its returned `next_cursor` unchanged with the same filters.

#### `invalid_resolver_decision`

A custom entity resolver returned a bad decision. Return a `ResolutionDecision`
whose target is one of the offered entities, with a confidence and a reason.

### LLM

#### `extraction_failed`

LLM extraction failed. The message carries the first failure. Check the LLM
settings and the provider, then run the insert again.

#### `llm_rate_limited`

The LLM provider rate limited the calls or was overloaded, so every call
failed. Wait a minute and run the same call again. If it keeps happening, lower
the LLM `concurrency` or set `requests_per_minute`.

`retryable` is true. It is raised only when every LLM call of the insert got a
429, 503 or 529 reply after its retries; when some calls succeed, the failed
ones are `extraction_partial_failure` warnings.

#### `llm_auth_failed`

The LLM provider got no API key, or rejected it. Pass `api_key` in the LLM
config, or set `SELFGRAPH_LLM_API_KEY` or the provider's own variable. Do not
write the key into source code.

#### `llm_model_not_found`

The provider does not know the model. Check the model name and the provider.

#### `invalid_llm_output`

The model, or a custom LLM client, returned output that does not match the
pass's schema, or a reply cut off at `max_tokens`. Raise `max_tokens`, use
another model, or fix the client.

#### `invalid_prompt_template`

A prompt template is malformed. Keep `{text}` in the user template and use no
placeholder other than `{text}` and `{instructions}`.

### Store

Raw Cypher result cells may contain at most 254 nested lists or maps. A deeper
result raises `invalid_argument` with field `rows` and message
`run_cypher result exceeds the maximum nesting depth of 254` in both SDKs.

#### `query_failed`

The backend rejected a query. The message keeps the engine's reason. Check any
Cypher you passed yourself.

On Neo4j and Memgraph a write that breaks a uniqueness constraint you added,
such as one on `name`, raises this code at once with the engine's message. Only
a clash on SelfGraph's own `(id, ns)` key is a race between writers, which the
SDK retries and reports as `write_conflict` if it keeps failing.

#### `inexact_value`

The Kuzu driver cannot return a result value exactly. Cast the column in the
query to a type it returns exactly, such as `cast(x AS STRING)` for an integer
beyond 2^53 or a wide DECIMAL, or `cast(x AS DOUBLE)` for a negative DECIMAL
between -0.1 and 0. Do not drop the column to make the call pass.

The Kuzu Node driver rounds an `INT64` or `UINT64` beyond 2^53 and a `DECIMAL`
with more than 15 digits before the SDK sees the value, so TypeScript raises
this code for them instead of returning a rounded number, and for a `UNION`
whose members share a driver type. Python returns them exactly. Both SDKs raise
it for a negative `DECIMAL` between -0.1 and 0, which Kuzu 0.11.3 cannot return.

#### `write_conflict`

A concurrent write conflicted and the SDK's own retries ran out. Run the same
call again: ids are deterministic and inserts are upserts, so a retry does not
duplicate anything.

On SQLite the message names the locked file and the busy timeout setting.
The store waits up to that timeout (5 seconds by default, set with
`busy_timeout` / `busyTimeout`, `--sqlite-busy-timeout`, or
`SELFGRAPH_SQLITE_BUSY_TIMEOUT`) for the other writer and the SDK does not
retry on top of that wait.
A write inside a write on another store waits up to 5 seconds for that store and
then raises it too.
On FalkorDB the message names the graph, and on HydraDB the database, whose
write lease another writer holds. The store waits up to 5 seconds per try and
the SDK retries, as [Concurrency](backends.md#concurrency) describes. On HydraDB
it is also raised when a write stalled for longer than its 10 second lease, so
another writer may have taken it over; the write stops before its next write
statement and the SDK retries it.
On hosted HydraDB the lease lasts 30 seconds and is renewed every 10; once a
renewal fails long enough for it to lapse, or finds another holder, the write
stops before its next statement with a message saying it lost the lease. A
FalkorDB write does the same with its 10 second lease.

#### `store_busy`

The server timed out or was too busy to take the query. Run the same call again
after a moment.

#### `connection_lost`

The connection to the server dropped during the call, as when a load balancer, NAT, or firewall closes an idle connection or the server restarts. Run the same call again; it opens a new connection. When the message says the write may already be stored, read it back first and run it again only if it is missing.

A write that loses its connection is retried by the SDK first, like a
`write_conflict`, so this code mostly reaches reads and raw Cypher. On a Bolt
server (Neo4j, Memgraph) a transaction that loses its connection before the
commit was rolled back. One that loses it while the commit runs may have been
stored, since only the server's reply was lost, so SelfGraph does not retry it
and the message says the write may already be stored. FalkorDB and HydraDB
auto-commit each statement, so a write cut off part-way can be partly
applied before the retry runs it again. On FalkorDB, SelfGraph first sends the
cut-off statement once more and carries on from there, so a delete that already
ran is not reported as `not_found`. It never sends raw Cypher twice.

#### `invalid_stored_data`

A stored node or edge is malformed. Repair the document identified by the message in its namespace before reading it again.

A persisted field that holds JSON (a name ending in `_json`) is never read as empty when it does not parse or
holds the wrong shape: the error names that field, and a write that would replace it fails before touching the
record. A missing field still takes its default.

#### `graph_closed`

This graph instance has been closed and cannot be reused. Create a new store and graph instance before making another call.

#### `store_closed`

This store instance has been closed because the last SelfGraph using it closed or close() was called on the store. Open a new store for the next graph; do not reuse the closed store.

#### `store_unreachable`

The connection to the backend failed. Check the host, port, and reason in the message, verify the server is running and reachable from this process, and correct the address or network access before retrying.

#### `store_locked`

Another process has the embedded database open. On Linux and macOS, `lsof` with the file's path lists that process's id. Stop it, set `kuzu_busy_timeout` to wait for it, or use a different database path, then open the store again. Do not delete database files to release the lock.

The other process is often an MCP server an agent started. The wait is `kuzu_busy_timeout` in settings (`--kuzu-busy-timeout`, `SELFGRAPH_KUZU_BUSY_TIMEOUT`), and `busy_timeout` / `busyTimeout` on `KuzuStore` and `LadybugStore`; it is 0 by default. In one process, such as a notebook, close each graph on the file: one that is still open keeps the lock ([Kuzu options](backends.md#store-options)).

#### `store_migration_required`

An earlier SelfGraph stored this project's graph in a Kuzu file, and the default store is now HydraDB. Run the commands in the message in order: install the `kuzu` package if the message names it, run `selfgraph migrate` to copy the graph into HydraDB with its history, then run `selfgraph install` again for each agent so its MCP entry runs this release. Or set the store to `kuzu` to keep using that file. Do not delete the Kuzu file.

No store is set, this project has no default SQLite file that holds data and has not been migrated, and its default Kuzu file exists, or with none `~/.selfgraph/default.kuzu` exists and the project has no local node folder yet. In the shared-file case the message also names `--store hydradb` to start this project empty. SelfGraph refuses to start an empty HydraDB graph beside it ([switching from Kuzu or SQLite](backends.md#switching-from-kuzu-or-sqlite)).

#### `store_not_started`

No HydraDB node is running for this project, or another project's node holds its port. Stop the node the message names, if any. Then install Docker or HydraDB's `graph-node` on PATH so SelfGraph starts the node (`start_local` is on unless `--no-start-local` or `SELFGRAPH_START_LOCAL=0` turns it off), or run the start command in the message, then reconnect. For a project you want to keep in an embedded file, pass `--store sqlite` (or `SELFGRAPH_STORE=sqlite`).

No store is set (or the store is `hydradb` with no URI) and nothing answers on this project's local node port. With `start_local` off SelfGraph only looks for the node; with it on (the default), SelfGraph found neither `graph-node` nor `docker` on PATH, a docker command failed or passed its time limit (the message holds Docker's error; a `docker run` that finds the container name already in use waits for that node instead), the node it started exited before it answered, or it did not answer within 60 seconds. SelfGraph checks the node it started while it waits, so an exit fails at once: for `graph-node` the message gives its exit status and `node.log`, which holds its output; for the Docker container, which `docker run --rm` removes with its output, the message gives the command that runs it in the foreground to show why. When several processes start one project's node at once, they take turns through the project's `node.lock` and end up on one node. Two projects can map to the same port: when the node on the port rejects this project's token, the message says another node or Bolt service holds the port and names the node SelfGraph started there, the `graph-node` pid `node.json` records or the container. A server on the port that does not prove it holds this project's TLS certificate gets the same kind of message, and SelfGraph does not send it the token. Without `start_local` that is the end of it; with it, SelfGraph moves the project to the next free port and starts its node there. A node that answers but fails every write with an internal error most often has a write lease left by a node that stopped without a clean shutdown (`node.log` names the cause): the message names the `docker stop` command, and the next call deletes the lease and starts the node again. The message holds the Docker command that starts the node with this project's data and token ([the local node](backends.md#the-local-hydradb-node)). `readiness` reports it as unreachable with this message.

#### `store_auth_failed`

The backend credentials are missing or were rejected. Supply valid credentials with `auth`, `--auth`, or `SELFGRAPH_AUTH`, then reconnect. Keep credentials out of source code and error reports.

#### `plan_limit`

The HydraDB account reached a plan or daily limit, so a retry fails too. Tell
the user: wait for the limit to reset, or change the plan.

#### `unsupported_store_version`

Upgrade HydraDB to at least the version named in the error, then reconnect.

#### `database_not_found`

The database named in the connection settings does not exist: the server has no database of that name, or read-only mode found no store file or graph to open. Correct the database name or path, or ask the user to create that database, then reconnect.

#### `wrong_engine`

The server does not match the configured store backend. Check which engine is running at the configured host and port, then correct the `store` setting or server address before reconnecting.

#### `read_only_store`

This store is read-only, so it refuses every write. A Postgres store reads tables the application owns: change the rows through the application. A Kuzu or SQLite database opens read-only when `read_only` is set, and a Kuzu one also when another process holds it: drop `read_only` or stop that process, then open the store again to write.

#### `unsupported_read`

This store has no Cypher engine, or reads rows only by id, by a name match, or by a walk from known rows. Use retrieve, entities.get, neighbors, or find_path instead of a call that lists every row or runs Cypher.

#### `inconsistent_snapshot`

This store cannot read every row from one committed state, or the export ran inside a write on the same store, so the snapshot could hold an old row beside a new one or miss that write. Stop every writer first, then set `allow_inconsistent` (`--allow-inconsistent` in the CLI), or wait for the write on the same store to finish before exporting. Ask the user before you set `allow_inconsistent` while anything writes.

`export_snapshot` raises it before it reads anything, with `field`
`allow_inconsistent`. [Snapshot backup and restore](exports.md#snapshot-backup-and-restore)
lists the stores that need the option.

#### `graph_unavailable`

The pg_hydradb graph is not registered, is paused, or this login cannot read its tables. Do what the message says, or ask the database owner to register the graph, refresh it, or grant SELECT.

#### `write_too_large`

A write is larger than the store accepts. Split large property values or text,
or the write into smaller calls. Do not cut data without asking the user.

HydraDB takes a node or edge row in one message. Neo4j and Memgraph split a
batch into statements of at most 8 MiB of rows and refuse a single row larger
than that. A Neo4j server that runs out of transaction memory
(`MemoryPoolOutOfMemoryError`) also raises this code, with the server's message
naming the limit, and SelfGraph does not retry it.

#### `internal_error`

An unexpected error reached the CLI or MCP boundary and was not mapped to a
specific code. The message keeps the original error with any credentials masked.
Report it with the message if it persists.

## Messages

Python and TypeScript produce the same message text, with the same paths. Both
name a value's type as JSON does (`string`, `number`, `boolean`, `null`, `array`,
`object`), a datetime as `Date`, and any other value by its class name.

### Input

| Situation | Message |
|-----------|---------|
| Empty or whitespace-only text | `<field> cannot be empty` |
| Wrong value type | `<field> must be a string, got number` |
| A model fails validation (facts, instructions, prompts, LLM config, MCP tool arguments) | One `path: message` line per problem, such as `invalid facts: entities[0].name: field required` |
| Unknown key | `unknown key 'nmae' in facts.entities[0]; did you mean 'name'? (valid keys: id, type, name, ...)`. The valid keys are listed when there are at most eight. |
| Malformed list cursor ([paging](resources.md#listing-and-iterating)) | `invalid cursor '...'` |
| Evidence `confidence` outside 0 to 1 (a preference `strength` reports the same way) | `evidence confidence must be between 0 and 1, got 1.5` |
| A property or external id key named `__proto__` | `property and external id keys cannot be '__proto__'` |
| A NaN or infinite number | `<field> cannot hold NaN or Infinity; use a finite number or a string` |
| Any other value JSON cannot hold, such as an instance of a class `Foo` | `<field> cannot hold Foo values; use plain JSON` |
| A time outside years 1 to 9999 | `<field> is outside the representable datetime range` |

In Python, the input models that go inside another one, such as `EntityInput`
or `RelationInput`, are plain pydantic models: building one directly with a bad
value raises pydantic's own `ValidationError`, not SelfGraph's. Pass the same
values as dicts in `insert.facts`, or build an `Extraction` around them, to get
SelfGraph's `ValidationError` with its `field`.

### LLM and prompts

| Situation | Message |
|-----------|---------|
| Bad `LLMConfig` value | `invalid llm config: timeout: must be > 0` |
| First-party provider with another provider's model prefix (`provider="anthropic", model="gemini/x"`) | `provider 'anthropic' conflicts with model prefix 'gemini'`, in the library, the CLI, and `connect` |
| Unknown provider | `unknown LLM provider 'x'` with a few supported ones, when settings are checked, so every CLI command and MCP startup fails before any work. In Python this needs litellm installed; without it, building the client reports the missing package. |
| Prompt template `user` without `{text}`, or with a placeholder other than `{text}` and `{instructions}` | `PromptTemplateError` listing the allowed variables, when the graph or extractor is built |
| Custom `LLMClient` reply that does not match the pass's output model ([custom clients](inserting.md#with-an-llm)) | `ExtractionError: LLM client returned an invalid result for the relations pass: relations: field required` |
| Refused or reset LLM connection | The root cause, such as `connection refused 127.0.0.1:11434`, for every provider, even when the call timed out during a retry delay |
| LLM timeout with no connection error (TypeScript) | `LLM call timed out after Ns` |

**Missing API key.** The message names every way to pass one: `api_key` in the
LLM config or `SELFGRAPH_LLM_API_KEY` (`--llm-api-key` in the CLI and MCP), or
the provider's own variable. OpenAI's `Missing credentials` is reported the same
way. For Google it lists every variable SelfGraph reads:

| SDK | Google variables |
|-----|------------------|
| Python | `GEMINI_API_KEY or GOOGLE_API_KEY` |
| TypeScript | `GOOGLE_GENERATIVE_AI_API_KEY, GEMINI_API_KEY, or GOOGLE_API_KEY` |

A prebuilt AI SDK model in TypeScript cannot take a key from SelfGraph. Its
message names the variable its provider package reads, such as
`GOOGLE_GENERATIVE_AI_API_KEY`.

### Closed graphs and stores

| Situation | Message |
|-----------|---------|
| Using a closed graph | `StoreError: this SelfGraph is closed; create a new SelfGraph to keep using the store` |
| A write still running 30 seconds after `close()` started | `StoreError: this SelfGraph was closed while a write was running and the write did not finish; run it again on a new SelfGraph` |
| A read still running 30 seconds after `close()` started | `StoreError: this SelfGraph was closed while a read was running and the read did not finish; run it again on a new SelfGraph` |
| Passing a closed store to a new graph (closing the last open graph on a store closes it) | `StoreError: this store is closed because its last SelfGraph closed or close() was called on it; open a new store` |

### Wording by surface

Hints name the setting for the surface you use:

| Library (Python) | Library (TypeScript) | CLI and MCP |
|------------------|----------------------|-------------|
| `pass store="kuzu"` | `pass store: "kuzu"` | `pass --store kuzu` |
| `pass llm_model= (or SELFGRAPH_LLM_MODEL)` | `the llm_model option` | `pass --llm-model (or SELFGRAPH_LLM_MODEL)` |
| `run maintenance.decay(dry_run=False) first` | | `run maintenance decay --apply first` (CLI) |
| | | `call maintenance_decay with dry_run false first` (MCP) |
| `use entities.retype to change its type` | | `run selfgraph entity retype ID TYPE to change its type` (CLI) |
| | | `call retype_entity to change its type` (MCP) |
| `pass embedder= to SelfGraph` | `pass embedder in the SelfGraph options` | `the CLI cannot take one; use --seeds bm25 or synonyms` (CLI) |
| | | `the MCP server cannot take one; set seeds to bm25 or synonyms` (MCP) |

MCP names the tool where the library names a call that has one.

A missing optional package names an install command that works in every shell.
In Python the command installs into the running interpreter, such as
`/path/to/venv/bin/python -m pip install "selfgraph[falkordb]"`, or goes through
`uv tool` or `pipx` when one of them installed SelfGraph. Times in messages are UTC with a `Z`
suffix, as in JSON output.

## Connections

Store setup failures are listed in [Backends](backends.md#errors). In addition:

- A connection failure names the host, port, and reason, such as
  `failed connecting to FalkorDB at localhost:6379: connection refused`. The
  reason is `connection refused`, `connection reset`, `host not found`,
  `host lookup failed`, `host unreachable`, or `connection timed out` when the
  driver says which, in both SDKs and for every server store. The Neo4j
  driver's generic text about the encryption default changing in Neo4j 4.0 is
  dropped.
- A FalkorDB address with a bad port (`host:abc`) or an unsupported scheme (such
  as `bolt://`) is a `ValidationError`.
- A Cypher syntax error keeps the engine's first line, cut to 120 characters.

**HydraDB.** `initialize()` runs a cheap read, so a wrong token, an unreachable
port, or a non-Bolt URI such as `http://` fails there.

| Situation | Library | CLI and MCP |
|-----------|---------|-------------|
| No token | `HydraDB needs a token: pass auth=TOKEN to HydraDBStore (or set SELFGRAPH_AUTH)` | `pass --auth TOKEN (or SELFGRAPH_AUTH)` |
| Protocol mismatch, or a missing database reported by Neo4j or Memgraph | adds `if this is Neo4j or Memgraph, pass store="neo4j" (or store="memgraph")` | adds `pass --store neo4j (or memgraph)` |
| Missing database on HydraDB | `database 'foo' not found` | `database 'foo' not found` |
| HydraDB version below 0.6.0 | `unsupported_store_version` names the server version and minimum | Same message and upgrade hint |

**Neo4j and Memgraph.** `initialize()` lists the existing constraints first and
skips the constraint DDL when they are all in place. Concurrent CLI calls do not
need exclusive access to the store.

## Warning codes

An insert reports a warning with a code instead of failing. The first paragraph
of each section is the hint the CLI shows with the warning. The MCP server
adjusts a hint to the tool profile it serves, as [its page](mcp.md) describes.

### Warnings by code

#### `unknown_entity_type`

An entity's type is not in the schema. Use a type the schema lists, or ask the
user to add the type to the schema.

#### `unknown_relation_type`

A relation's type is not in the schema. Use a type the schema lists, or ask the
user to add the type to the schema.

#### `endpoint_type_violation`

A relation endpoint is not one of the types the schema allows. Check the
relation's direction and its endpoints.

#### `missing_required_property`

A required property is absent or null. Add the property to the facts.

#### `property_type_mismatch`

A property value does not match its declared type. Write the value as the
declared type.

#### `property_rule_violation`

A property value breaks a rule its schema declares: `enum`, `minimum`,
`maximum`, or `pattern`. Write a value the message allows, or ask the user to
change the rule.

#### `undeclared_property`

A property is not declared on a type the schema marks `closed`. Use a declared
property name, or ask the user to declare the property.

#### `cardinality_violation`

An entity has fewer relations of a type in this insert than the schema's
`min_count`. Add the missing relations, or check the schema with the user.

#### `contradiction`

A relation breaks `max_count` against the graph, or a merge left opposite
stances on one value, and both facts stay current. Decide which fact holds; when
the newer one replaces the older, contradiction mode `supersede` retires the
older.

`supersede` settles facts as they are written or merged. After a merge, delete
the fact that does not hold, or unmerge and merge again under `supersede`.

#### `contradiction_out_of_order`

A relation just written ranks among the oldest at an endpoint, so it was stored
as history, already invalidated. Check its `event_time` if it should be current.

#### `relation_superseded`

In `supersede` mode, a newer relation retired this one. The message names both
ids. Nothing to fix unless the older fact still holds.

#### `relation_reasserted`

`relations.create` recreated a relation a contradiction retired, as its next
revision. Nothing to fix if the fact holds again.

#### `preference_superseded`

An opposite stance on the same subject, key, and value retired a preference. The
message names both ids. Nothing to fix unless the older stance still holds.

#### `preference_value_changed`

A preference gave a subject's key a new value, and the preferences with other
values stay current; retrieve marks them as a conflict, newest first. Decide
which holds: delete the older preference if the new value replaces it, or ask
the user when no tool can delete it.

#### `dropped_off_schema`

In strict mode, `insert.text` dropped an extracted item that breaks the schema
or references a dropped one. The item was not stored; insert it as facts that
match the schema if it matters.

#### `entity_merged`

Entity resolution folded an entity into another. Use the survivor's id. Unmerge
it if the two are different things.

A later insert that repeats a stored merge lists it in `merges` again, without
the warning.

#### `merge_self_loop`

A merge would have joined both ends of a relation, so the relation was dropped.
Unmerging restores it.

#### `stored_kept`

An insert gave a stored record other values and the stored ones stayed, because
a decision was written by hand and a source states others, the record changed
after the facts were exported, or the `core` tool profile cannot change a stored
decision. Ask the user which hold, and update the record if the insert was
right.

#### `certified_kept`

A certified relation stayed current where a contradiction or a replaced source
would have retired it. Ask the user whether the certification still holds.

#### `certified_dropped`

A write changed a certified relation, so its new revision is not certified. Ask
the user to certify it again if it should be.

#### `certified_deleted`

A delete removed a certified relation. Ask the user whether the fact still
holds, and create and certify it again if it does.

#### `fact_retired_by_source`

A replaced source no longer states a relation, preference, or decision, so it
was retired, or marked reversed for a decision. Nothing to fix if the source
changed on purpose.

#### `outcome_in_alternatives`

A decision listed its outcome among its alternatives, so that alternative was
dropped. List only the entities not chosen in `alternative_entities`.

`decisions.create` and `decisions.update` refuse such a list instead.

#### `placeholder_created`

With `placeholders`, a reference named an entity the graph did not hold, so a
placeholder was stored under that id. Insert or create the entity with that id
to fill it in.

#### `duplicate_name`

An entity was renamed to a name another entity of the same type already has,
so a lookup by that name finds both. Merge them with `entities.merge` if they
are one entity, or give one of them another name.

`entities.update` and `entities.update_many` add one per renamed entity. The
rename is written either way, and the old name stays as an alias. A name the
other entity holds only as an alias does not count, so two entities that swap
names give no warning.

#### `rows_folded`

Differing entity or relation rows in one insert share an id, so they were
stored as one and later properties won. Give each row its own `id` to keep them
apart, or merge the rows yourself.

`insert.facts` adds one per shared id. Rows that are exactly equal fold without
a warning. A relation's derived id comes from its endpoints and type, so two
stints at one company need their own ids.

`insert.text` adds one per relation id whose extracted rows give it two
different `event_time` values or two values for one property. The relation
keeps the last of each. The id uses the schema's names, so rows written with
a type alias fold with rows that use the type name. Rows that repeat a
relation, leave out its `event_time`, or add other properties fold without
one, since nothing is lost.

#### `extraction_partial_failure`

Some extraction calls or items failed, and the rest was inserted. The message
names the failure, the source, and the chunk. Once the cause is fixed, run the
same insert again: it extracts the incomplete version again, so the failed
chunks are retried.

A failed extraction call is also logged at WARNING on the `selfgraph` logger.

#### `dropped_reserved_relation`

A relation or decision step used a reserved type, so it was dropped. Use another
relation type.

#### `front_matter_ignored`

Use one type, a matching `type:name` ID and nonempty aliases and tags.

#### `heading_ignored`

Use a visible heading without control characters to set the note name.

#### `wiki_link_ignored`

Use a visible wiki link target without control characters.

#### `prompts_ignored`

`instructions` and `prompts` were ignored, because extraction ran without an
LLM. Configure an LLM for them to apply.

#### `basic_extraction`

Text was extracted with the built-in regex extractor, without an LLM. Configure
an LLM when the graph matters.

#### `ner_extraction`

Text was extracted with spaCy NER, without an LLM (Python only). Configure an
LLM when the graph matters.

#### `caseless_script`

The built-in regex extractor finds names by their capital letters, so it skipped
text in a script without them, such as Chinese, Japanese, Arabic, or Hindi.
Configure an LLM to extract names from that text.

The regex extractor adds it next to `basic_extraction` when the text holds a
letter with no upper or lower case. Names in a cased script in the same text are
still extracted.

#### `source_skipped`

`sync` skipped a directory or file that cannot be read, a file that is not
valid UTF-8 or holds a NUL character, a new file that is empty, or a directory
or file whose name is not valid UTF-8 or holds a control character, and left
its sources as they are. Fix its permissions, save the file as UTF-8 text, add
text to it, or rename it, or narrow `--glob` to leave a file out.

A directory that cannot be read is skipped with every file under it, and
`--remove-missing` retires nothing in that run. So is a synced folder that a
git or `.selfgraphignore` rule above it ignores, or whose files those rules all
exclude; stop ignoring it, or sync a folder git does not ignore.

A name that is not valid UTF-8 or holds a control character, such as a line
break, cannot be a source id. The warning shows it with each undecodable byte as
U+FFFD and each control character escaped, as in `notes/new\nline.md`, and the
rest of the folder still syncs.

The MCP `sync_folder` tool also skips a linked file that leads outside the
server's working directory.

#### `source_failed`

`insert.sync` could not sync a source, so it was left as it is and
`remove_missing` retired nothing in that call. The message names the source and
the failure. Sync again once the cause is fixed.

The source gets the status `failed`, and the sources after it still run. An
LLM error that every source would hit (`llm_auth_failed`,
`llm_model_not_found`, `missing_package`) is raised instead, once, and stops
the sync.

#### `folder_conflict`

`remove_missing` retired nothing, because the folder's sources were synced from
another directory with the same name that still exists, and two folders with the
same name share their source ids. Sync one of them into its own namespace, or
rename it. If you copied the folder rather than moved it, delete or rename the
old copy first.

The message names the folder, the directory its sources were synced from, and
the directory this sync read. Only `insert.sync` calls that pass `path`, such as
[`selfgraph sync`](cli.md#sync) and the MCP `sync_folder` tool, check this.

#### `extraction_settings_changed`

`insert.sync` extracted sources whose text had not changed again, because they
were last extracted with other extraction settings, and what the new extraction
no longer yields was retired. Sync a graph with the same settings everywhere:
pin `extraction` on every host, to `regex` when Python and TypeScript share it,
since spaCy runs only in Python. After a change you made on purpose, this shows
once.

One warning covers the whole sync. The message counts the sources and names the
tier this sync runs, and the tier they were last extracted with when it was
`regex`, `spacy`, or `custom` under the same chunking.

#### `source_unchanged`

`insert.text` made no extraction and no writes, because a current, complete
version of its `source_id` already holds this exact text, with the same
`event_time` and metadata, extracted with the same extraction settings. Pass
`force` to extract it again.

The message names the source and the stored version id.

#### `grammar_missing`

`code.index` skipped files because no grammar is installed for their language.
The message names each such language with its file count. Install them with `pip install "selfgraph[code]"` in Python,
or `web-tree-sitter` and the grammar packages of your languages in TypeScript.

The files are listed in `skipped` with the reason `grammar_missing` and keep what
an earlier run indexed for them.

#### `code_root_changed`

`code.index` retired every file an earlier run indexed, as happens when the same
code is indexed from a subfolder or as a `file://` URL, since paths are relative
to the root. Index the root the earlier run used. Nothing to fix if the old files
are gone on purpose.

The run still retires them. Pass `remove_missing=False` to keep the earlier files.

#### `credential_file_readable`

A user config file that holds a credential can be read by other users on this
machine. Run `chmod 600` on the file the warning names.

`install --global` creates a new user config file with mode 600, and sets an
existing one to 600 before it writes a selfgraph entry that holds a credential,
one kept from an earlier install included. When that fails, for example because
another user owns the file, install refuses with `invalid_argument` and leaves the
file as it was. A rerun that leaves such an entry unchanged also sets the file to
600; the warning means that change failed. On Windows, file modes do not apply
and install gives no such warning.

#### `redacted`

Text that looked like a secret, or a `<private>` block, was masked before it
was stored or sent to the LLM. The message counts the masks; the values are not
kept anywhere. If a masked span was not secret, ask the user whether to insert
that text with `redact` off.

`insert.text`, `insert.sync`, and `insert.facts` give it once per insert, with
the count of secrets and private blocks masked in the text and in relation
evidence quotes, and how much of the text the private blocks hide, such as
`1 private block, 92% of the text`. A high share often means a `<private>` tag
that was never closed: close it and insert the text again. See
[Redacting secrets](inserting.md#redacting-secrets).

#### `quote_not_in_source`

An evidence quote was not in the text of the source it cites, so it was dropped
and the relation was kept. Copy the quote word for word from the text and insert
it again.

`insert.text` and `insert.sync` look for each relation evidence quote that cites
the inserted text in that text. Case and runs of whitespace are ignored, so a
quote matches when it differs from the text only in those. A quote that is found
is stored in the text's own wording, with the chunk that holds it and its start
and end offsets in the text, whatever offsets were given. When the quote occurs
more than once, the occurrence that starts nearest the given `start_offset` is
kept; with only an `end_offset`, the one that ends nearest it; with neither, the
first. The evidence's `alignment` is `exact`, or `normalized` when case or whitespace
differed. A quote that is not found is dropped with its chunk and offsets, and the
warning gives the quote and the source id.

#### `type_not_stored`

No stored entity or relation has the type the call names, so nothing changed.
Check the spelling against the closest stored type the message names, or list
the types the graph holds.

`maintenance.migrate_attributes` adds one when no stored entity has its type,
and `maintenance.rename_type` when no stored entity, or relation with
`kind="relation"`, has `old`. Types are compared ignoring letter case.

## Warnings and logging

Warnings that are not errors go to a logger, never straight to stdout or stderr.
So does insert progress (`extracting chunk 2/5`). Warnings include schema
warnings in warn mode, maintenance summaries, and schema conversion notes.

| Surface | Warnings | Progress |
|---------|----------|----------|
| Library | shown | hidden |
| CLI | stderr | stderr |

- **Python:** the standard `selfgraph` logger and its children, one per module,
  such as `selfgraph.retrieval` or `selfgraph.stores.kuzu`. Configure or silence
  them all with `logging.getLogger("selfgraph")`, or one part with its child.
  With no logging set up, warnings go to stderr as `selfgraph: <message>`. The
  SDK leaves the settings of other loggers, such as `neo4j`, `mcp`, and
  `litellm`, as they are. A graph dropped without `close()` emits a
  `ResourceWarning` that names its store.
  Every record has two fields: `code`, the warning code the message is about,
  and `namespace`, the namespace of the graph call it was logged in. Either is
  `None` when it does not apply, so a formatter can use `%(code)s` and
  `%(namespace)s`.
- **TypeScript:** `setLogger(fn)` receives each `(message, level, fields)`, with
  level `"warning"`, `"info"`, or `"debug"`, and `fields` (`LogFields`) holding `code`
  and `namespace`, each `null` when it does not apply. `setLogger(null)` silences it.
  `setLogger(undefined)` restores the default, which writes warnings to stderr as
  `selfgraph: <message>` and drops info and debug.

The CLI prints debug messages only with `-vv` or `SELFGRAPH_LOG_LEVEL=debug`. In
Python they reach only a handler of a logger set to debug. In TypeScript a function
passed to `setLogger` receives them too.

To silence one warning code, such as `basic_extraction`, and keep the others. In
Python, put the filter on your handler, because a logger's filter skips the records
of its child loggers:

```python
import logging


class DropCode(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        return getattr(record, "code", None) != "basic_extraction"


handler = logging.StreamHandler()
handler.addFilter(DropCode())
logging.basicConfig(handlers=[handler])
```

```ts
import { setLogger } from "@hydradb/selfgraph";

setLogger((message, level, { code }) => {
  if (level === "warning" && code !== "basic_extraction") console.warn(`selfgraph: ${message}`);
});
```

The warning stays in the result's `warnings`; only the log line goes.

Inserting text without an LLM adds an insert warning and logs it:
`basic_extraction` for the built-in regex extractor, and `ner_extraction` (Python
only) when spaCy NER did the extraction. The regex extractor also adds and logs
`caseless_script` when the text holds a script without capital letters.
