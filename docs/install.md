# Install

SelfGraph needs Python 3.10 or newer. The core gives you the library and the
`selfgraph` command, and depends only on `pydantic` and the `neo4j` Bolt driver.
It includes the HydraDB store, which is the default, and the embedded SQLite,
Neo4j, and Memgraph stores. Other stores need an extra. The default store runs a
[local HydraDB node per project](backends.md#the-local-hydradb-node). SelfGraph
starts it with HydraDB's `graph-node` or Docker from `PATH`; with neither, run
`selfgraph --store sqlite install` for embedded SQLite.

In a virtual environment:

```bash
python3 -m venv .venv
. .venv/bin/activate        # on Windows: .venv\Scripts\activate
pip install selfgraph
```

With uv, use `uv venv` and `uv pip install selfgraph`.

To install the command in its own environment, use `uv tool` or `pipx`. Neither
installs extras unless you name them:

```bash
uv tool install "selfgraph[llm,mcp]"
pipx install "selfgraph[llm,mcp]"
```

To add the MCP server to an agent such as Claude Code or Cursor, run
`selfgraph install` ([quick setup](mcp.md#quick-setup)). If something does not work, run
[`selfgraph doctor`](cli.md#doctor), which names what is wrong and what to run next.

Upgrading from 0.3 with a graph in `~/.selfgraph/default.kuzu`? Add the `kuzu`
extra, run `selfgraph migrate` in each project, then run `selfgraph install`
again for your agents ([upgrading from 0.3](upgrading.md#upgrade-steps)).

## Supported platforms

| | Supported | Tested in CI |
|-|-----------|--------------|
| Operating system | Linux, macOS, and Windows | Linux for every test job. macOS and Windows run only the tests that keep a folder sync inside its folder, for both SDKs, and the install of the TypeScript SDK's native reader. |
| Python | 3.10 or newer | 3.10, 3.11, 3.12, and 3.13 on Kuzu; 3.12 on the other stores. |
| Node | 20 or newer; `SQLiteStore` needs 22.13 or newer | 20, 22, and 24 on Kuzu; 22 on the other stores. |

## Extras

| Extra | Adds | Needed for |
|-------|------|------------|
| `llm` | Text extraction through any litellm provider. | `insert text` with `--llm-*`, `--resolver llm`. |
| `ner` | LLM-free extraction with spaCy. | spaCy entity types without an LLM. |
| `tokenizer` | Token-aware chunking and budgets through tiktoken. | Exact token counts. Without it, counts are estimated. |
| `falkordb` | The FalkorDB backend. | `--store falkordb`. |
| `falkordb-fast` | The FalkorDB backend plus the native `hiredis` RESP parser. | Faster `--store falkordb` replies. |
| `kuzu` | The embedded Kuzu backend. | `--store kuzu`, and `selfgraph migrate` from a Kuzu graph. The default HydraDB store and the SQLite store need no extra. |
| `ladybug` | The embedded LadybugDB backend, the maintained fork of Kuzu ([Backends](backends.md#ladybugdb)). | `--store ladybug`, and `selfgraph migrate --to-store ladybug`. |
| `postgres` | The asyncpg driver. | `PgHydraDBStore` over Postgres tables ([Backends](backends.md#postgres-tables-read-only)). |
| `mcp` | The MCP server. | `selfgraph mcp`. |
| `code` | Source code parsing with tree-sitter grammars at pinned versions. | `graph.code.index` ([Code](code.md)). |
| `otel` | The OpenTelemetry API. | Spans for inserts, retrieval, and LLM calls ([Tracing](tracing.md)). |
| `all` | Everything above except `falkordb-fast`, `ladybug`, and `postgres`. | All of the above except those three. |

`all` leaves out `hiredis`, `ladybug`, and the Postgres driver, so add those extras by name,
for example `pip install "selfgraph[all,postgres]"`.

```bash
pip install "selfgraph[kuzu]"          # embedded backend, no server
pip install "selfgraph[kuzu,ner]"      # LLM-free extraction on an embedded graph
```

The `ner` extra installs spaCy but no model. Without a model, extraction falls
back to the regex pass. Install one:

```bash
python -m spacy download en_core_web_sm
```

For text in another language, install that language's model and name it in
`SELFGRAPH_SPACY_MODEL`, such as `SELFGRAPH_SPACY_MODEL=de_core_news_sm`.

An entry with no store and no URI uses the project's local HydraDB node, which
needs no token setting. For an entry with a HydraDB URI, set `SELFGRAPH_AUTH` in
the environment of the process that launches the MCP server. If you keep the token in a private file, export
it with `export SELFGRAPH_AUTH="$(cat ./path/to/token-file)"` before starting
that process. See [Run HydraDB locally](quickstart.md#run-hydradb-locally).

For TypeScript, run `npm install @hydradb/selfgraph`. See
[TypeScript](typescript.md#install) for its optional packages.

## Enable extraction after setup

`selfgraph install` merges new settings into the existing server environment.
Rerunning it with only LLM flags preserves the store, URI, namespace, and unrelated settings.
When the flags move the entry to another store, the old store's `SELFGRAPH_URI`, `SELFGRAPH_AUTH`,
`SELFGRAPH_DATABASE`, `SELFGRAPH_TENANT`, and `SELFGRAPH_SUB_TENANT` are dropped unless given again, so `--store kuzu` on a SQLite entry does not keep the `.sqlite` path.
`--dry-run` prints a unified diff and writes nothing. Credential values in the diff are masked.

After an initial install, enable extraction with one command in either CLI:

```bash
selfgraph llm enable provider/model --api-key-env MY_KEY
```

This installs the optional extraction packages, merges LLM settings into existing entries,
and prints the diff. Set `MY_KEY` in the environment inherited by the agent, then restart it.
The project config stores the variable name, never its value. Without `--api-key-env`, the
entry names no key variable and the provider's own one, such as `OPENAI_API_KEY`, is used.
Pass agent names after the model to select entries, or `--global` to update existing user
entries. `--dry-run` also skips package installation. Package installation uses the active interpreter or the
server's package environment. Rerunning install keeps the tool profile of a `--global` entry; a
project entry keeps only `enabled` and its safe `SELFGRAPH_*` settings, with a warning for each item dropped
([MCP](mcp.md#quick-setup)).

For a manual install, `--llm-api-key-env MY_KEY` writes
`SELFGRAPH_LLM_API_KEY_ENV=MY_KEY` to the entry. At startup, the runtime reads the named
variable for the key. It wins over `SELFGRAPH_LLM_API_KEY` in the same entry, and an
`--llm-api-key` or `--llm-api-key-env` flag in the entry's arguments wins over both
([connection flags](cli.md#connection-flags)). When the
named variable is unset, empty or blank, startup fails with `llm_auth_failed`, naming the variable.
For `LLMConfig`, where the key is read from, and the LLM options, see
[with an LLM](inserting.md#with-an-llm).
Raw credentials in project flags raise `credential_in_project` with a specific hint.
A credential is `--auth`, `--llm-api-key`, a user or password in a URI, or a URI query or
fragment parameter that has a value and a name that contains `key`, `token`, `secret`,
`passw`, `pwd`, `auth`, `credential`, or `signature`, or is `sig`. The check ignores case,
`-`, `_`, and percent encoding in the name. For example, `?api_key=...` is refused and
`?api-version=2024-01-01` is not.
