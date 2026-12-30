# Upgrading

What to change when you move from 0.3.0 to the next release. The
[changelog](../CHANGELOG.md) lists every change; this page covers the ones that
need action.

## Upgrade steps

In each project where your agent uses SelfGraph, run:

```bash
uv tool install "selfgraph[mcp,kuzu]" --force   # or: pipx install --force "selfgraph[mcp,kuzu]"
cd path/to/your/project
selfgraph migrate                               # copy the 0.3 graph into this project's node
selfgraph install claude                        # name the agents you set up before
```

Then restart the agent.

- In a virtual environment, use `pip install -U "selfgraph[mcp,kuzu]"` for the
  first line. Only reading the old file needs the `kuzu` extra.
- Run `selfgraph install` again because the agent's MCP entry from 0.3 does not
  start this release's node.
- `selfgraph migrate` copies every namespace of `~/.selfgraph/default.kuzu` into
  the project where you run it, so each project gets its own copy. To start a
  project empty instead, run `selfgraph --store hydradb init` there once.
- Keep `~/.selfgraph/default.kuzu` until every project is migrated.

## The default store and migrate

0.3.0 kept every project's graph in one Kuzu file, `~/.selfgraph/default.kuzu`.
The default store is now a [local HydraDB node](backends.md#the-local-hydradb-node)
per project. A project whose Kuzu graph exists refuses to start an empty HydraDB
graph beside it and fails with code
[`store_migration_required`](errors.md#store_migration_required). Either copy the graph once:

```
selfgraph migrate
```

or keep using the Kuzu file by naming the store:

```python
from selfgraph import SelfGraph

graph = SelfGraph.connect(store="kuzu", uri="graph.kuzu")
```

```ts
import { SelfGraph } from "@hydradb/selfgraph";

const graph = SelfGraph.connect({ store: "kuzu", uri: "graph.kuzu" });
```

For the CLI and MCP server, pass `--store kuzu` or set `SELFGRAPH_STORE=kuzu`.
[Switching from Kuzu or SQLite](backends.md#switching-from-kuzu-or-sqlite) has the
details. Do not delete the Kuzu file before the migration finishes.

0.3.0 did not record which source stated a preference or decision, so on its
graphs editing or retiring a note leaves them current. `selfgraph migrate` adds
the missing records where the stored timestamps show the source. To stay on
Kuzu, copy the file once before you write to it with this release:

```
selfgraph --store kuzu --uri new.kuzu migrate --from ~/.selfgraph/default.kuzu
```

A preference that another current source may also state gets no record, and
neither does one the stored timestamps do not match. Those stay current until
you delete them, and so does one its note had already dropped under 0.3.0.
A decision is also recorded for every later note that names the same actor and
outcome, so it is reversed once you have edited or retired all of them. One with
neither is recorded only for the notes whose timestamps match it.
`migrate` reads files only, so a 0.3.0 graph in a server store such as Neo4j
gets no records either.

Do not run 0.3.0 and this release on the same graph. 0.3.0 does not maintain
the lookup data this release reads, so a fact it writes can be missing from
reads and an edit can leave the old fact current. Stop every 0.3.0 process, MCP
servers included, before the first open with this release, and upgrade them all.

## MCP entries from the TypeScript 0.3.0 install

The TypeScript 0.3.0 `selfgraph install` wrote an MCP entry without a version:

```
npx -y -p @hydradb/selfgraph -p @modelcontextprotocol/sdk -p kuzu selfgraph mcp
```

The `-p kuzu` is there for the default store, Kuzu. FalkorDB and Postgres had
`-p falkordb` and `-p pg` in its place, and the other stores had none.

npx looks for a newer version of a package given by name only, so this entry
moves to the new release by itself, without an upgrade on your side. If no store
is set and the project's graph is still in `~/.selfgraph/default.kuzu`, the
server's tools then fail with
[`store_migration_required`](errors.md#store_migration_required). In each such
project run:

```
selfgraph migrate
selfgraph install claude
```

Without a `selfgraph` command on your path, run both through npx. `migrate` needs
the `kuzu` package to read the old file:

```
npx -y -p @hydradb/selfgraph -p kuzu selfgraph migrate
npx -y @hydradb/selfgraph install claude
```

Name the agents you set up before, then restart them. Installing again replaces
the npx entry with a server in [`~/.selfgraph/mcp`](mcp.md#typescript-install),
which stays on the release you installed. To stay on 0.3.0 instead, pin the
version in the entry's `args` and keep its other packages:

```
npx -y -p @hydradb/selfgraph@0.3.0 -p @modelcontextprotocol/sdk -p kuzu selfgraph mcp
```

## Git hooks from 0.3.0

The 0.3.0 `selfgraph code hook install` wrote hooks that run `selfgraph code
index .` in the background and send its output to `/dev/null`. A hook installed
without `--store` fails with `store_migration_required` once this release is
installed and `~/.selfgraph/default.kuzu` exists, and since the error is
discarded, the code graph stops updating without a message. After `selfgraph
migrate`, run this again in each repository that has such a hook:

```
selfgraph code hook install
```

Pass the same flags you gave in 0.3.0. The new hooks write their output to
`selfgraph-hook.log` in the git folder, such as `.git/selfgraph-hook.log`.

## Synced folders

0.3.0 named a synced file by its path inside the folder, `a.md`. The source id
now starts with the folder's name, `notes/a.md`, so the first `selfgraph sync
notes` adds every file as a second source, and the old one keeps its facts
current after you edit or delete the file. After that first sync, retire the
old source of each file:

```python
from pathlib import Path

from selfgraph import SelfGraph


async def retire_old_sources(graph: SelfGraph, folder: Path) -> None:
    files = [file.relative_to(folder).as_posix() for file in folder.rglob("*.md")]
    synced = {f"{folder.name}/{file}" for file in files}
    for old in files:
        if old not in synced and await graph.sources.get(old) and await graph.sources.get(f"{folder.name}/{old}"):
            await graph.sources.retire(old)
```

or run `selfgraph source retire a.md` for each. `selfgraph source list` shows
the ids; also retire the ones of files you deleted since the last 0.3.0 sync.
Facts the new source states stay current.

## Kuzu files opened through a symlink

Kuzu used to name its log after the symlink. A process that crashed on 0.4.0 or earlier
with the database open through a symlink to the file left its last writes in
`<link>.wal`, which later releases do not read. If that file exists, open and close
the link once with the old release before you upgrade, and before anything opens the
real path. Symlinks to a folder are not affected.

## MCP server

- The server serves the `core` tool profile by default. To serve every tool as 0.3.0 did:

  ```
  selfgraph mcp --tools all
  ```

  or set `"SELFGRAPH_TOOLS": "all"` in the entry's `env` ([tool profiles](mcp.md#tool-profiles)).
- Under the default `core` tool profile, an insert can fill the empty fields of a stored
  decision but not change its values. Before: `insert_facts` could set a decision to
  `reversed`. After: it keeps the stored status with a `stored_kept` warning, so start the
  server with `--tools write` to change decisions.
- Over HTTP every request needs `Authorization: Bearer <token>`. Set
  `SELFGRAPH_MCP_TOKEN` to a long random secret; a weak token fails at startup.
- `index_code` refuses remote git URLs unless the server runs with
  `--allow-remote-code` or `SELFGRAPH_ALLOW_REMOTE_CODE=1`.
- The `run_cypher` tool rejects `SHOW` statements. `run_cypher` in the Python and
  TypeScript API still runs them.
- The `run_cypher` tool returns 50 rows by default and sets `truncated` when the
  query returned more. Before, it returned every row, up to 10,000. Pass `limit`
  (at most 10,000) for more:

  ```
  before: {"query": "MATCH (n) RETURN n.id AS id"}
  after:  {"query": "MATCH (n) RETURN n.id AS id", "limit": 1000}
  ```

  `run_cypher` in the Python and TypeScript API and `selfgraph query` still return
  every row.

## CLI

- Flags are never abbreviated in the Python CLI. Before: `selfgraph --nam work search acme`.
  After: `selfgraph --namespace work search acme`.
- `export obsidian DIR` refuses a non-empty `DIR`. Add `--force` to write into it.
- `selfgraph sync` exits 1 when any source failed, so a script that ignored failures now stops.
- `selfgraph install` in a project no longer keeps the entry's `args` (including `--tools` and
  `--read-only`), `cwd`, `disabled`, `envFile`, or variables other than `SELFGRAPH_*`, and prints a
  warning for each one it drops. Before: `selfgraph install claude --tools write --read-only`, then
  `selfgraph install claude` kept `--tools write --read-only`. After: pass the flags on every run, or
  install with `--global`.
- `selfgraph install claude` in a project refuses to replace a skill file that a symlink leads to, with
  `--force` too. Before: it wrote through the link and overwrote the file at its end. After: it fails with
  `invalid_argument` and changes nothing, so delete the link and run install again. Linked skill folders that
  install wrote, and `--global`, work as before.
- `selfgraph llm enable` installs the LLM extra with an isolated installer: an empty working folder, no uv
  configuration files, and uv only from absolute `PATH` entries. Before: an index or credential set in your own
  `uv.toml` applied to that install. After: it does not, so set `UV_INDEX_URL` or install the extra yourself when
  the command fails with `missing_package`.

## Going back to 0.3.0

0.3.0 has no `--tools` flag and no `sqlite`, `ladybug`, or `hydradb-cloud`
store, so an MCP entry that uses one of them does not start there. Its own
`selfgraph install` keeps the `env` of an entry it finds, old store settings
included. Remove the entry of each agent before you change versions, with
`--global` too when it is a user-level one:

```bash
selfgraph install claude --remove
```

With npm, run `npx -y @hydradb/selfgraph install claude --remove`. Then install
0.3.0 with the store settings it should use, and restart the agent. For Python:

```bash
pip install "selfgraph[kuzu,mcp]==0.3.0"
selfgraph install claude
```

For npm, with `-p falkordb` or `-p pg` in place of `-p kuzu` on FalkorDB or
Postgres, and without it on the other stores:

```bash
npx -y -p @hydradb/selfgraph@0.3.0 -p kuzu selfgraph install claude
```

The entry this writes names no version, so npx would start the newest release.
Change `@hydradb/selfgraph` to `@hydradb/selfgraph@0.3.0` in its `args`, as
[above](#mcp-entries-from-the-typescript-030-install).

With no store or URI set, 0.3.0 opens `~/.selfgraph/default.kuzu`. `selfgraph
migrate` leaves that file as it was, so what you wrote after the upgrade is not
there. 0.3.0 also opens any other Kuzu file or server graph you name. Do not
point it at one this release has written to
([why](#the-default-store-and-migrate)); restore a copy from before the upgrade.

## Python and TypeScript API

- `store_contract` (`storeContract`) has a new case, `a_closed_store_refuses_calls`. Before: a
  custom store could answer after `close()`. After: a read or write on it must raise
  `StoreError` with code `store_closed`. A store without a `close()` passes the case.
- Retiring, replacing or syncing away a source takes the aliases only it added off their entities.
  Before: they stayed. After: write an alias you want to keep by hand, with `entities.update`.
- `llm_tasks` cannot disable all four extraction passes. Before: `insert.text` stored nothing and
  the next sync retired the source's facts. After: the graph fails to open with `invalid_setting`,
  so set `extraction="regex"` or enable a pass.
- On Neo4j and Memgraph, a connection lost during a commit raises `connection_lost`. Before: the
  write ran again on top of its own result. After: read the item back before you repeat the call.
- On Neo4j and Memgraph, a row over 8 MiB and a server out of transaction memory both raise
  `write_too_large`. Before: the row was sent, and the memory error was retried as `write_conflict`.
  After: split the text, the property values or the write.
- `retrieve` shows at most 200 characters of a property value in a context line. Before: one long
  value could fill the budget and leave no facts. After: the line ends in `...`, and `subgraph`
  keeps the whole value.
- `retrieve` quotes up to 40 passages: the best three for the query, then the next best mixed with
  passages that share a rare name with one of the best. Before: the best 6. After: `context` is longer
  within the same `budget_tokens`, and the passages differ. Pass `max_passages=6` to get as few as before.
- `retrieve` cuts long passages after the first 30% of `budget_tokens` to an extract. Before: a
  passage record held the whole chunk. After: `text`, `start_offset` and `end_offset` cover only the
  extract, and `id` still names the chunk. Call `search` where you need whole passages.
- `search` with `kinds=["passage"]` raises passages that share a rare name with one of the best
  three. Before: every hit held a query word, and `words + substring + phrase` was the score. After:
  a hit can have an empty `matched` and a `via` that names the link, more hits pass a threshold on
  `score`, and `parts` has a `link` to add. No score is lower than before. To drop the added hits,
  skip those with an empty `matched`, or compare `words + phrase` from `explain=True`.
- A `reranker=` gets up to 40 passages for each `retrieve`. Before: 6. After: set `max_passages` lower
  if the model is slow or billed per passage.
- Without the `tokenizer` extra, `retrieve` counts tokens more strictly, so the same
  `budget_tokens` holds fewer records. Raise the budget, or install the extra for exact counts.
- A decision's outcome cannot also be an alternative. Before: `decisions.create` stored both.
  After: it raises `ValidationError`, so list only the entities not chosen.
- `selfgraph diff` prints times with `Z` instead of `+00:00`, and `diff --timeline` ends a relation
  line with its endpoints and type. Adjust a script that parses these lines.
- With `SELFGRAPH_READ_ONLY` on, `selfgraph query` runs only a single read. Before: some
  stores ran a write. After: it fails with `read_only_query`, so unset the variable for a
  `query` that writes.
- `--output text` prints text for `neighbors`, `path`, `retrieve`, `namespaces`, and the
  evidence commands, and `--output json` prints JSON for `diff`. Before: each printed the
  other format. After: a script that parses these with `--output text` needs `--output json`.
- Python sends `openai` with a `base_url` a `json_schema` response format. Before: a forced tool
  call. After: a gateway that supports only tool calls fails, as it did in TypeScript, so use one
  that takes `json_schema`.
- TypeScript adds `/v1` to an Anthropic `base_url` that does not end in it. Before:
  `http://gw/messages`. After: `http://gw/v1/messages`, as in Python.
- The entities prompt asks to keep names in the language of the text. With an LLM, the next insert
  or sync of a stored source extracts it again, so upgrade every host that syncs one graph together.
- A query of only stopwords gives the reason `no_terms`. Before: `no_seeds_matched` from
  `retrieve` and `no_matches` from `search`. With `as_of` or `known_at`, a match stored
  later gives `stored_later`, also in `check_answerable`. Before: `no_seeds_matched` and
  `not_stored`. After: handle the new values where you compare `reason`.
- `selfgraph readiness` on a store file that does not exist reports `reachable: false`.
  Before: it created the file and reported `reachable: true`. The exit code stays 1.
- `LintIssue` has a required `severity` of `error`, `warning`, or `info`. Python code that
  builds one by hand passes it.
- The `llm` and `all` extras of the Python package need `litellm>=1.108.1`. Before: `litellm>=1.40`.
  If your project pins an older `litellm`, raise the pin, or the install fails to resolve. If an
  environment ever had `litellm` 1.82.7, 1.82.8, or 1.107.0, which were published with malware,
  replace the credentials it could read.
- Python raises `ValidationError` with code `unknown_key` for an unknown option,
  where 0.3.0 raised `TypeError`. Catch `ValidationError`, or fix the option the
  message names.

  ```python
  from selfgraph import SelfGraph, ValidationError

  try:
      SelfGraph.connect(namespce="work")
  except ValidationError as error:
      assert error.code == "unknown_key"
  ```
- Reads without `as_of` or `known_at` leave out facts whose `event_time` is still
  to come ([scheduled facts](retrieval.md#scheduled-facts)). Pass `as_of` with that
  time to read them.
- A `provider=` reranker runs only where reranking would run `embeddings`, such as
  `level="max"` or `rerank="embeddings"`, not at the default level ([tiers](tiers.md#rules)).
- `export_facts` adds `exported_at`, and an insert of those facts no longer undoes later
  work. Before: inserting an old export put back its values. After: a record written or
  retired since the export stays as it is, with a `stored_kept` warning. Remove
  `exported_at` first to go back to the exported values, or to read the file with 0.4.0 or
  older.
- The Ossie export renames two keys. Before: `doc["ontology"][0]["concept"]`. After:
  `doc["concepts"][0]["name"]`. Export again to replace saved documents.
- A certification in `insert_facts` whose `until` is in the future or before its `at` fails
  with `invalid_argument`. Before: the relation was stored as not certified. After: fix or
  drop that `until` first, also in an old export.
- TypeScript `insert.upsert_text` and `insert.upsert_facts` are now `upsertText` and
  `upsertFacts`, also on `graph.content`. Before: `graph.content.upsert_text(text)`. After:
  `graph.content.upsertText(text)`.
- TypeScript: a function passed to `setLogger` also receives `"debug"` messages.
  Before: only `"info"` and `"warning"`. After: return early
  when the level is `"debug"` unless you want them.
- TypeScript store constructors refuse unknown options. Before:
  `new SQLiteStore(path, { readonly: true })` opened a writable store. After: it throws
  `unknown_key`, so write `read_only: true`.
- An MCP token must be ASCII. Before: the server started with a token such as `töken`.
  After: it stops with `invalid_setting`, so make one with `openssl rand -hex 32`.
- `selfgraph sync` and MCP `sync_folder` leave unchanged sources out of `sources`. Before: one record
  for each. After: `counts.unchanged` has their number, and a source's `result` no longer repeats
  `source_diff`. Pass `--full-result` (`full_result`) for the old JSON.
- `insert.sync` gives one `fact_retired_by_source` warning per source, with a count. Before: one for
  each retired relation. After: read the ids from `source_diff.retired`.
- With a schema that gives `Manager` the parent `Person`, a type filter now includes
  subtypes. Before: `entities.list(type="Person")` left managers out. After: it returns
  them too, so check `entity.type == "Person"` where you want only that type.
- Shared words count at most 0.92 in the fuzzy similarity of names that do not fold alike;
  Jaro-Winkler can still score higher. Before: `Wei Li` and `Li Wei` scored 1.0. After: they
  still merge at the default threshold, but not above it.
- `check_answerable` also looks for a term in string property values
  ([what covers a term](trust.md#what-covers-a-term)). Before: a term stored only
  in a value was in `missing`, and the verdict was `partial` or `not_answerable`. After: its
  status is `value`, and the verdict can be `answerable` or `uncertain`. To treat it as before,
  look for the status `value` in `terms`.
- `run_cypher` on Kuzu and LadybugDB fails with `missing parameter $name`. Before: the
  query ran with the parameter unbound and could return every row. After: pass a value for
  each `$name` in the query.
- `SQLiteStore(path, read_only=True)` on a missing file fails with `database_not_found`.
  Before: `store_unreachable`. After: check for the new code.
- Python modules log to child loggers such as `selfgraph.retrieval`. Handlers and levels on
  `selfgraph` still apply. Before: `record.name` was always `selfgraph`. After: a filter
  that compares the name, or one added to the `selfgraph` logger, has to go on a handler.
- `selfgraph entity find`, `relation versions`, `preference versions`, and
  `maintenance duplicate-entities` print `{"items": [...], "next_cursor": null}`. Before: a
  bare list. After: read `items`. The library calls still return a list.
- In Python an empty list `Page` is falsy, and iterating a page gives its items. Before: `if page:`
  was true for every page, and `for x in page` gave field pairs. After: use `if page is not None:`
  to test for a page.
- `catalog(ns)` on the SQLite, Kuzu, and Cypher stores returns the count of each type by name. Before:
  two lists of type names. After: two dicts (`Map` in TypeScript); read their keys for the names.
- `selfgraph diff --timeline --json` always prints an object. Before: a bare list of events
  without `--limit`. After: read `events`.
- `Readiness.counts` is null when the store could not be read. Before: `{}`. After: check
  `reachable` or `error_code` before you read a count.
- A note no longer changes a decision you wrote by hand. Before: `insert.text` with a `source_id`
  replaced its status and rationale. After: the decision stays as written and the insert warns
  `stored_kept`, so call `decisions.update` when the note is right.
- A blank `by` in `relations.certify` says `by must be a non-empty string`, with `field` `by`.
  Before: `certified_by must be a non-empty string`, with no `field`.
- A bad `level`, `max_tier`, `schema_mode`, `contradiction`, or `resolver` from a `SELFGRAPH_*`
  variable, `from_env`, or `connect` fails with `invalid_setting`. Before: `invalid_argument`,
  which the `SelfGraph` constructor still raises. After: catch both codes, or the class
  `ValidationError`.
- The MCP `maintenance_decay` tool returns the 50 lowest scores of `entities` and of
  `relations`, with `counts` and `truncated`. Before: every score. After: pass
  `full_result: true` for all of them. The library and the CLI still return every score.
- The MCP tools refuse an empty `globs` on `sync_folder` and an empty `tables` on
  `draft_schema_from_tables`. Before: the default patterns, and an empty schema. After:
  leave `globs` out to use the default patterns.
- An empty `SELFGRAPH_START_LOCAL` counts as unset. Before: it turned the local HydraDB node off.
  After: the default applies, which is on, so set it to `0`.
- `selfgraph code index` and `code impact` cut their JSON output. Before: every record in full. After: the
  first 50 of each list with `counts` and `truncated`, and `code impact` shows an entity as `id`,
  `name`, `type`, `path` and `line`. Pass `--full-result` in a script that needs the rest.
- Models from `schema codegen` changed. Before: `create` returned `Entity` or `Relation`, and
  relation helpers took any string as an endpoint. After: `create` returns the generated model, and
  the helpers take its typed id. Run `schema codegen` again and pass ids from generated models.
- A schema with a blank synonym, a synonym of only stopwords, or a mapping with neither `source` nor
  `table` fails with a validation error, also when it is stored in a namespace. Before: it loaded.
  Remove those entries. To repair a stored one, pass the corrected schema; the next write stores it.
- `known_at` must not be more than a minute ahead of now. Before: a later time was accepted
  and read scheduled facts as current. After: `invalid_argument` with field `known_at`, so
  pass `as_of` to read a future date.
- The last line of `selfgraph diff` lists only kinds that changed, each with its full name,
  such as `1 relations revised`, or says `No changes`. Before: it always had 16 counts.
  After: read `selfgraph diff --json` in a script.
- TypeScript: `Relation` and `Preference` have a required `invalidated_reason`. Code that
  builds one by hand sets it to `null`.
- TypeScript input types refuse values that fail at run time: an entity input with neither `type`
  nor `id`, a `migrateAttributes` action typed `string`, and fact `properties` typed
  `Record<string, unknown>` or holding a `Date`. Type the properties as `JsonObject`, and pass dates
  as ISO text.
- The TypeScript `Schema` type is read-only at every level. Before: `schema.version = "2"` and
  `schema.entities.push(...)` compiled. After: build a new object, such as
  `{ ...schema, version: "2" }`.
- `code index` names a method of an object literal by what holds it. Before: `method:m.js:act` and
  `method:m.js:act#2`. After: `method:m.js:a.act` and `method:m.js:b.act`. The second of two files
  whose paths differ only in case, and Rust use lists, get new ids too. Run `code index` again to
  retire the old ids.
- `sync` skips a link to a file it also syncs. Before: the file was stored twice. After: the copy
  under the link's path is retired on the next `sync` that removes missing files.
- A new namespace must be in Unicode NFC form, hold no invisible character, and stay
  within 1024 bytes. A new `source_id` has the same size limit. Before: any text was taken.
  After: `invalid_argument`. Namespaces and sources already stored can still be read,
  retired, erased, and migrated.
- `namespace` on `SelfGraph` and `SyncSelfGraph` is read-only. Before: setting it skipped
  every check. After: `AttributeError`, so open another graph for another namespace.
- `selfgraph migrate --to x.kuzu` fails. Before: it wrote a SQLite file under that name.
  After: pass a `.sqlite` file, or a `.ladybug` file with `--to-store ladybug`.

## Changed ids

Ids now spell a word-leading dot as `dot`, so `.NET` and `NET` are two entities,
spell a minus sign before a number, `%`, and `!` as `minus`, `percent`, and
`bang`, so `-5` and `5` are two entities, drop a dotted company suffix, so
`Acme S.A.` is `company:acme`, and fold entity names with NFKC and casefold.

Ids also drop the Arabic tatweel and spaces between Japanese or Chinese characters.
Before: `山田 太郎` was `person:山田-太郎`. After: it is `person:山田太郎`. Inserts still
find an entity stored under the old id by its name.

An entity stored by 0.3.0 keeps its old id. Inserts with the default resolver
match it by name and keep using it. `entities.create` and `resolver="exact"` go
by id, so they add a second entity under the new one. Find such pairs with
`maintenance.duplicate_entities` and fold them with `entities.merge`.

Ids also drop U+034F, U+115F, U+1160, U+17B4, U+17B5, U+3164, and U+FFA0. Before:
`entity_id("Person", "Alice\u3164")` was `person:alice\u1160`. After: it is
`person:alice`. Fold an entity stored under the old id into the new one with
`entities.merge`.

Stored names no longer keep invisible characters such as U+200B. An entity stored
with one keeps it, and `entities.list(name=...)` does not find it, until an insert
or `entities.update` reaches it and stores the cleaned name.

Ids of organization names also drop `SAS`, `Pty`, `KK`, `BV`, `AB`, `Oy`, `SRL`, `SpA`,
and `Pvt`, and every id drops an apostrophe inside a word. Before: `O'Reilly` was
`person:o-reilly`. After: it is `person:oreilly`. Inserts still find an entity stored
under the old id when they spell its name the same way. Find pairs with
`maintenance.duplicate_entities` and fold them with `entities.merge`.

Fuzzy matching no longer merges a name into one with an extra word. Before: with
`resolver="fuzzy"`, `Windows 10 Pro` joined `Windows 10`. After: they stay apart, and so
do `John Fitzgerald Kennedy` and `John Kennedy`, unless they share an alias or an
external id.

The id and name of a chained call in the code graph leave out the arguments and
comments of the calls before it. Before: `callsite:web.js:fetch("/users").then`.
After: `callsite:web.js:fetch().then`. The next `code index` writes the new ids and
retires the relations of the old ones. The old `CallSite` entities stay without a
current relation, as those of a call you delete do.

## Deprecated names

The table below lists the old names that still work. A rename that is not in it
has no old spelling, and this page says what to change. The changelog and the
table announce a deprecated name, and it stays for at least one minor release
after that. Only the CLI prints a warning when a deprecated name is used; the
API, MCP, and input keys accept it silently. Before 1.0, a minor release may
remove a deprecated name or change behaviour. A patch release does neither. A
name marked kept has no removal planned.

| Old name | Use | Status |
|----------|-----|--------|
| `graph.content.upsert_text`, `graph.content.upsert_facts` | `graph.insert.text`, `graph.insert.facts` | kept, as `upsertText` and `upsertFacts` in TypeScript |
| `selfgraph insert text`, `selfgraph insert facts` | `selfgraph upsert text`, `selfgraph upsert facts` | kept |
| MCP `upsert_text`, `upsert_facts` (only with `--tools all`) | `insert_text`, `insert_facts` | kept |
| `remove_properties` on `relations.update` and `relations.update_many` | `clear` | kept |
| Seed `id` and entity-hit `id` in retrieval results | `entity.id` | kept |
| `from_name`, `to_name`, `subject_name`, `value_name`, `about_name`, `actor_name`, `outcome_name`, `alternative_names` in extraction output | the `_entity` and `_entities` fields | kept |
| Python: the same `_name` attributes on `RelationOut`, `PreferenceOut`, `StepOut`, and `DecisionOut` | the `_entity` and `_entities` attributes | kept |
| Python: `_EntityOut`, `_EntitiesOut`, `_RelOut`, `_RelationsOut`, `_PrefOut`, `_PreferencesOut`, `_StepOut`, `_DecOut`, `_DecisionsOut` in `selfgraph.extraction.extractor` | the names without the underscore, `RelationOut`, `PreferenceOut`, and `DecisionOut` for the short ones, from `selfgraph` | kept |
| `from_` in a schema dictionary | `from` | kept |
| `--type` on `neighbors`, `path`, and `code impact` | `--relation-type` | deprecated, warns |
