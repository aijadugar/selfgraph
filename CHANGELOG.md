# Changelog

Notable changes to both SDKs: the Python package `selfgraph` (tags `vX.Y.Z`) and
the TypeScript package `@hydradb/selfgraph` (tags `ts-vX.Y.Z`). An entry marked
**Python** or **TypeScript** applies to that SDK only; any other entry applies to
both. [Upgrading](docs/upgrading.md) says what to change in your code.

A pull request whose "Breaking changes" section is not `None.` adds its line
under Unreleased here.

## Unreleased

### Added

- `Schema.from_ogs` and `schema.to_ogs` read and write Ontology Graph Specification documents, and the CLI and MCP `get_schema` accept the `ogs` format (#2267).
- `extraction="off"` on the graph stores texts with their passages and extracts nothing, to load many documents fast (#2085).
- `readiness` and `check_readiness` report the graph's `tiers`, and the memory block that `selfgraph install` writes tells agents to check them before the first save (#1774).
- A store can offer `hold_writes` (`holdWrites`) to commit a whole write group at once, as `KuzuStore` and `LadybugStore` do, and `upsert_typed_nodes` (`upsertTypedNodes`) to take the nodes of several types in one call, as they and `SQLiteStore` do (#2136).
- `insert.text` takes `facts="later"` to save a text that `search` and `retrieve` find at once, and `insert.waiting` lists the sources without facts (#2184).

### Changed

- `retrieve` lists facts that rank the same in a fixed order: by the walk, then outgoing relations first, then by id. So two such facts can swap places in the context, and where `budget_tokens` ends between them, the context can hold the other one. `subgraph.relations` has this order too (#2331).
- `export_snapshot` reads every row from one committed state. SQLite, Kuzu, LadybugDB, HydraDB, and FalkorDB can; on Neo4j, Memgraph, a custom store without `read_snapshot`, and inside a write on the same store it raises `inconsistent_snapshot` unless `allow_inconsistent` (`--allow-inconsistent` in the CLI) is set. `selfgraph export snapshot FILE` replaces an old file only once the new one is complete. A raw Cypher write on a store that runs one write at a time waits for its turn, and so does a write inside a write on another store, which raises `write_conflict` after 5 seconds (#1681).
- `search` with `kinds=["passage"]` raises passages that share a rare name with one of the best three. Such a hit has `via`, its `matched` can be empty, and `explain` splits its score with a new `link` part ([linked passages](docs/retrieval.md#linked-passages)) (#2249).
- A graph that extracts with an LLM and disables all four extraction passes in `llm_tasks` fails with `invalid_setting`. `decisions.create` and `decisions.update` refuse an outcome that is also an alternative. `entity_merged` warns only for a new merge. `selfgraph diff` prints times with `Z`, and `--timeline` adds a relation's endpoints and type (#1997).
- On Neo4j and Memgraph, a node or edge row over 8 MiB fails with `write_too_large`, and so does a transaction the server has no memory for. A connection lost during a commit fails once with `connection_lost` and is not run again. A server that refuses the constraint statement gives `wrong_engine` (#2016).
- `entity find`, `relation versions`, `preference versions`, and `maintenance duplicate-entities` print `{"items": [...], "next_cursor": null}` instead of a bare list, and `diff --timeline --json` always prints the object with `events`. `readiness` gives `counts` as null instead of `{}` when the store could not be read (#2013).
- `retrieve` cuts a property value over 200 characters in its context line, holds `budget_tokens` without a tokenizer by a stricter estimate, and quotes evidence passages that do not name the entity in `entity_ids` reads (#1983).
- An insert with a `source_id` no longer changes a decision written by hand. It keeps the stored values and warns `stored_kept`. A blank `by` in `relations.certify` fails with `field` `by` (#1994).
- **Python:** the `llm` and `all` extras need `litellm` 1.108.1 or later, so pip can no longer keep or pick a release with a published advisory, such as the compromised 1.82.7 and 1.82.8 (#1882).
- Derived ids drop more legal forms from organization names (`SAS`, `Pty`, `KK`, `BV`, `AB`, `Oy`, `SRL`, `SpA`, `Pvt`) and an apostrophe inside a word, so such a name gets a new id. Fuzzy matching keeps names apart when one has an extra word, such as `Windows 10` and `Windows 10 Pro` (#1987).
- Derived ids drop the Arabic tatweel and spaces between Japanese or Chinese characters. Shared words count at most 0.92 toward the fuzzy similarity of names that do not fold alike. Of aliases that differ only in case, one is stored. `entities.unmerge` brings back a certification the merge ended (#1989).
- A bad `level`, `max_tier`, `schema_mode`, `contradiction`, or `resolver` from a `SELFGRAPH_*` variable, `from_env`, or `connect` fails with `invalid_setting` instead of `invalid_argument` (#2021).
- An empty `SELFGRAPH_*` variable counts as unset, except `SELFGRAPH_URI` and `SELFGRAPH_NAMESPACE`. So `SELFGRAPH_START_LOCAL=` no longer turns the local node off (#2006).
- The id and name of a chained `CallSite` leave out the arguments and comments of the calls before it, such as `callsite:web.js:fetch().then` ([changed ids](docs/upgrading.md#changed-ids)) (#2063).
- `store_contract` (`storeContract` in TypeScript) checks that a closed store raises `StoreError` with code `store_closed` on a read and a write (#2034).
- The JSON of `selfgraph code index` and `code impact` holds at most 50 entries per list, short entities in `code impact`, and `counts` and `truncated`. `--full-result` prints everything (#2010).
- Generated `create` helpers return the generated model, take typed endpoint ids, and refuse an undeclared property. A schema with a blank or stopword-only synonym, or a mapping with neither `source` nor `table`, is refused. `Schema.from_neo4j_ontology` refuses a list of labels and a `required` that is not a boolean (#2004).
- A `known_at` more than a minute in the future fails with `invalid_argument`. The last line of `selfgraph diff` leaves out kinds with no changes and names each kind, or says `No changes`. **TypeScript**: `Relation` and `Preference` have a required `invalidated_reason` (#1996).
- With `SELFGRAPH_READ_ONLY` on, `selfgraph query` runs only a single read on every store and fails with `read_only_query` otherwise. `--output json` makes `diff` print JSON, and `--output text` prints text for `neighbors`, `path`, `retrieve`, `namespaces`, and the evidence commands (#2012).
- TypeScript `insert.upsert_text` and `insert.upsert_facts` are renamed to `upsertText` and `upsertFacts`. Input types refuse calls that fail at run time, such as an entity with neither `type` nor `id`, or a `Date` in fact properties, and `Schema` is read-only (#2024).
- `code index` gives new ids to methods of an object literal, to Rust use lists, and to the second of two files whose paths differ only in case. It skips a file with merge conflict markers. `sync` skips a link to a file it also syncs (#2011).
- New namespaces must be in Unicode NFC form, hold no invisible character, and stay within 1024 bytes, and a new `source_id` stays within 1024 bytes too; stored ones keep working. `namespace` is read-only on both Python clients. `selfgraph migrate --to` refuses a Kuzu target, and `maintenance.rename_type` refuses an alias of the same entity type. **TypeScript**: a store path starting with `~user` fails with `invalid_setting` (#2017).
- The Ossie export uses the keys of the published schema: `concepts` instead of `ontology`, and each concept's `name` instead of `concept` (#1942).
- **TypeScript**: `LogLevel` includes `"debug"`, and a function passed to `setLogger` also receives debug messages and a third `fields` argument with the warning code and namespace (#2029).
- Derived ids drop seven more invisible characters, such as the Hangul filler U+3164, so a name holding one gets a new id. Stored names and aliases drop invisible characters too, and fuzzy matching no longer pairs words that only start alike, such as Austria and Australia (#1913).
- An LLM `base_url` reaches the same endpoint in both SDKs: Python sends `openai` with a `base_url` a `json_schema` response format, and TypeScript adds `/v1` to an Anthropic `base_url` that lacks it. The entities prompt changed, so sources are extracted again on their next sync. An insert whose LLM calls were all rate limited fails with `llm_rate_limited` (#2000).
- An MCP token with a character outside ASCII fails at startup. A certification whose `until` is in the future or before its `at` fails with `invalid_argument`. In TypeScript, an unknown option to `SQLiteStore`, `Neo4jStore`, `CypherStore`, or `HydraDBStore` throws `unknown_key` (#1922).
- `retrieve` and `search` give the reason `no_terms` for a query of only stopwords, and `retrieve` and `check_answerable` give `stored_later` for a match stored after `as_of`. `LintIssue` has a required `severity`. `selfgraph readiness` on a missing Kuzu, LadybugDB, or SQLite file reports `reachable: false` and creates nothing, and its counts put a placeholder under the stored spelling of its type (#1986).
- `run_cypher` on Kuzu and LadybugDB fails on a `$name` it is not given a value for, instead of running with it unbound. A read-only `SQLiteStore` on a missing file fails with `database_not_found`. Python modules log to child loggers such as `selfgraph.retrieval`, and SelfGraph no longer sets the level of the `neo4j.notifications` and `mcp` loggers. **TypeScript**: the npm package has no source maps (#2030).
- With a schema that uses `parent`, the type filters of `entities.list`, `entities.iterate`, `entities.find`, and `search`, and `--type` on `export mermaid` and `export dot`, now also return the subtypes of the type you name (#1901).
- With a schema that lists relation types, the relations prompt asks only for relationships the text states, in the direction it states them, and for a type of the model's own when no listed type fits. With an LLM and such a schema, the next insert or `sync` of a stored source extracts it again, and types outside your schema appear more often; `schema_mode="strict"` drops those (#1975).
- `check_answerable` counts a term as covered when a string property value holds it, so its verdict can change (#1956).
- The MCP `run_cypher` tool returns 50 rows by default and sets `truncated` when the query returned more; pass `limit` for up to 10,000. A refused query names what was refused. `merge_entities` and `retype_entity` send `destructiveHint: true`, so a client may ask before it runs them (#2019).
- `export_facts` records `exported_at`, and inserting those facts keeps any record written or retired since, with a `stored_kept` warning. Remove `exported_at` to go back to the exported values; 0.4.0 and older reject the field (#1905).
- On an MCP server with the default `core` tool profile, `insert_facts` and `insert_text` no longer change a value of a stored decision, such as its `status`. Start the server with `--tools write` to allow it (#1905).
- The JSON of `selfgraph sync` and MCP `sync_folder` counts unchanged sources instead of listing them, and gives each source's diff once. `insert.sync` gives one `fact_retired_by_source` warning per source. `sync --watch` prints a start line (#2007).
- **Python:** `--prop`, `--set`, and `--param` fail with `invalid_argument` on a number too large for a float, such as `1e400`, instead of storing it as text (#2014).
- A list `Page` has a length and iterates over its items, so in Python an empty page is falsy. The `catalog` method of the SQLite, Kuzu, and Cypher stores returns counts by type instead of lists of type names (#2022).
- The MCP `maintenance_decay` tool returns at most the 50 lowest entity and relation scores, with `counts` and `truncated`; `full_result: true` returns every score. The MCP tools refuse `globs: []` on `sync_folder` and `tables: []` on `draft_schema_from_tables`. **Python**: the MCP server no longer answers `prompts/*`, `resources/*`, or `subscriptions/*`, which it never served anything for (#2020).
- The first `code.index` of a folder takes about half the time on SQLite and Kuzu, and stores the same graph (#2136).
- `search -`, `retrieve -`, and `query -` read the query from stdin instead of using `-` as the query (#2014).
- `install claude` in a project fails with `invalid_argument` when a skill file is a symlink to another file, instead of writing through it and overwriting that file (#2146).
- A new SQLite file uses 4 KB pages and a node table with row ids; existing files keep their layout (#2136).
- `CodeIndexState` is a reserved label, so it cannot be used as an entity type (#2137).

### Fixed

- An edit or a retirement of a source no longer reads all the evidence of an entity that many sources state, and neither does the next insert that names it ([what still grows](docs/resources.md#evidence)). Text backfilled with an earlier `event_time` no longer counts in the `source_count` of an entity that the source's current text does not name, a backfill no longer miscounts a source with more than one current text, a sync stopped while it moved a renamed source no longer leaves a wrong `source_count`, and `InsertResult.entities` carries the stored `source_count` when an earlier or backfilled text is saved (#2154).
- `sources.erase` no longer reads all the evidence and relations of an entity that many sources state, unless the source may be the only one that stated a value or alias the entity holds. The next write that names the entity no longer counts its sources again ([what still grows](docs/resources.md#evidence)) (#2352).
- `code.index` indexes a file again after its `File` entity was deleted, with the edges of the files that import it, and retires its source once the file is gone. Before, every later run skipped the file as `source_taken`, or left its facts current when the file was gone. A graph an earlier release indexed is covered after its next run; a file already skipped this way needs `sources.retire` once. A file whose own text another insert added facts to is now skipped as `source_taken` when it changes or is gone, where the run used to retire those facts (#2282).
- `insert.sync`, and `insert.text` with `replace_source`, no longer report a source as unchanged while an edit that was stopped part way is still stored, also when it stops during the sync. Putting the earlier text or facts back, with `insert.facts` too, now removes the stopped edit's text from `search` and retires its relations. The source is extracted once more (#2238).
- A text that only names the `<private>` tag in inline code keeps what comes after it. Before, everything after the tag was masked. The `redacted` warning also says how much of the text the private blocks hide (#2237).
- Opposite preference stances in one insert rank by effective time. When the times differ, `InsertResult.preferences` now includes the older stance too (#2151).
- A relation, preference, or decision also written without a source stays when a source that states it is edited, retired, or erased, whichever of the two came first; `sources.erase` also keeps the entities and the values that write gave (#1843).
- `sources.erase` reaches a decision that `entities.unmerge` gave back to the merged entity. `unmerge` now gives it the evidence of the sources that stated it. A merge recorded by an earlier release does not name them (#2299).
- `sources.erase` also takes the source's values out of the versions kept by tombstones, and the earlier values of an entity or relation the source changed. Tombstones and changed values stored before this release do not name their source and stay as they are (#2128).
- `check_citations` reads a number with a superscript, subscript, or fraction as one number: `10²` is held by `10²`, and not by `102` or by a `10` and a `2` apart, and `1½` not by `11/2` (#1864).
- `code.index` finishes a file whose earlier run was stopped part way, instead of reporting it `unchanged` or skipping it as `source_taken`. On Kuzu a new file is committed in one transaction, so a stopped run leaves it complete or absent (#2136).
- A `code.index` stopped part way no longer leaves facts current that the file does not state, or a restored file without its relations, when the file changes before the next run (#2257).
- `retrieve` quotes different passages: the best three for the query, then the next best mixed with passages that share a rare name with one of the best. After the best three, each source is quoted once before any is quoted again. `max_passages` is 20 by default instead of 6, within the same share of `budget_tokens` (#2053).
- In `retrieve`, passages also take the part of `budget_tokens` that facts do not need. A `RELATED_TO` relation with no properties no longer counts as one and comes after them, with `rerank` too (#2090).
- With `rerank="embeddings"`, `retrieve` uses the embedder to choose the passages and not only to reorder the chosen ones, and keeps the three that match the words best first. It embeds up to about 100 passages for each query (#2165).
- `search` and `retrieve` rank a passage that is about the subject of a query above one that only names it: a repeated word counts more, and scores of passages change (#2167).
- `retrieve` quotes later passages as extracts, so more sources fit: after the first 30% of `budget_tokens`, a long passage is cut to its best run of whole sentences. The `text`, `start_offset`, and `end_offset` of its record cover only the extract. `max_passages` is 40 by default, and a `reranker=` gets as many. Filler words of a question count less when passages are scored (#2183).
- A preference that comes back after `sources.erase` deletes the opposite stance that superseded it starts from its own start again, not from the time of the erase, so `as_of` reads have no gap (#1978).
- `export obsidian` in TypeScript refuses a note whose link leads out of the vault through another link, as Python does (#2239).
- The code index links TypeScript and JavaScript calls whose callee or receiver is written in parentheses or with `!`, `as`, `satisfies`, or `<T>`, so `code unused` and `code impact` no longer miss them (#2212).
- `sources.erase` takes the erased source's `strength`, `about_entity`, and properties off a preference, and its `summary`, `rationale`, and `outcome_entity` off a decision, that another source also states. Evidence written before this release does not record these values, so erase leaves them. `unmerge` no longer writes a source's values into a decision written by hand that had kept its own (#1976).
- The MCP `index_code` tool refuses a `file:` repository whose `objects` folder has a link, or an `info/alternates` line, that leads outside the working directory (#2152).

## 0.4.0

### Added

- `insert.text` and `insert.sync` take `chunk_size` and `chunk_overlap`, with `--chunk-size` and `--chunk-overlap` on `insert text` and `sync`; a size other than the default makes the text a version of its own (#1599).
- `selfgraph migrate` copies a Kuzu or SQLite graph into the project's local HydraDB node, history included; `--to-store ladybug` copies into LadybugDB (#1188, #1197).
- Stores: `SQLiteStore` (#905, #914, #917), `LadybugStore` (#1197), and a local HydraDB node per project for `store="hydradb"` with no URI (#1187).
- `HydraDBCloudStore` (`store="hydradb-cloud"`) keeps a graph in a hosted HydraDB database over HTTPS (#1735).
- `export_snapshot` and `import_snapshot`, with CLI commands (#901); `-` writes snapshots and facts to stdout (#1247).
- `drop_namespace` deletes a namespace, deletion records included (#946).
- `entities.retype` (#888), prune of retired history and orphaned entities (#898), and an opt-in maintenance schedule for the CLI and MCP server (#916).
- Event-time range filters on `relations.list`, `search`, `retrieve`, and `neighbors` (#1194); time arguments accept dates and year or month times (#1027).
- `run_cypher` takes a query timeout and a row cap (#878).
- MCP tool profiles: `--tools core|write|admin|all` (#882).
- Code index: impact from a git diff or commit range (#1195), the code graph as of a commit (#1196), commits and pull requests as sources (#1200), and imports for Java, Kotlin, PHP, and Rust (#1030).
- Code index: a function passed or assigned by name in Python, JavaScript, or TypeScript, as in `map(helper, xs)` or `p.then(helper)`, links the code around it to the function with `REFERENCES`, which `code.impact` follows by default (#1686).
- Retrieve: passages seeded lexically alongside entities (#889), entity aliases and properties in context (#890), conflicting current facts marked (#1192), and reversed decisions marked (#1080, #1171).
- Embedding seed vectors are stored in the graph and reused (#894).
- `diff` reports deletes, prunes, dedupes, and retired preferences (#879, #1177).
- Inserted text has secrets and private blocks redacted (#1193).
- `insert.extract` runs the graph's extraction on a text and writes nothing, so its facts can be stored later with `insert.text(facts=...)` (#1655).
- `make dev`, `make test`, `make test-store`, and `make ci`, a store contract suite (`selfgraph.testing` and `@hydradb/selfgraph/testing`), and guides for adding a store or a code index language.

### Changed

- `sources.erase` now also takes the property values and aliases that only the erased source gave off the entities and relations it keeps, their version history, and deletion records. Evidence records now store the values their source gave; evidence written before this change has none, so erase cannot take those older values back (#1797).
- Code index now applies the ignore rules above the indexed folder, as sync already did: ancestor `.gitignore` and `.selfgraphignore` files, `.git/info/exclude`, and the global excludes file. Indexing a repository root now applies `.git/info/exclude` and global excludes too, a root excluded by a rule above it indexes nothing and raises the new `ignored_root` notice (previously indexed files under it are removed on a `remove_missing` reindex), and unreadable git exclude or config notices and sync reasons now name the specific failed file (#1627).
- The HydraDB store requires HydraDB 0.6.0 and the local node runs 0.6.0. A 0.5.0 node is refused with `unsupported_store_version`; move a 0.5.0 graph with `export_snapshot` and `import_snapshot` (#1679).
- Anonymous usage telemetry is on by default. Turn it off with `telemetry=False`, `SELFGRAPH_TELEMETRY=false` or `DO_NOT_TRACK=1`; [Usage telemetry](docs/telemetry.md) lists what is sent (#824).
- The default store is a local HydraDB node per project. A project with a Kuzu graph from 0.3.0 refuses to start an empty graph beside it until you run `selfgraph migrate` or set the store (#1189, #1209).
- `HydraDBStore` takes `read_timeout`, 30 seconds by default as on the other server stores, and the local node uses that default: a call whose reply does not come in time fails with `store_unreachable` instead of waiting for ever. Raise it if your server allows statements longer than 30 seconds (#1807).
- Kuzu graphs are kept per project, and a locked graph opens read-only (#900).
- The MCP server serves the `core` tool profile by default (#882) and stays pinned to its namespace (#947).
- The MCP HTTP server always requires a bearer token and refuses weak ones (#868, #947, #1072).
- `index_code` refuses remote roots unless the server is started with `--allow-remote-code` (#871).
- CLI flags are never abbreviated (#1243). **Python**
- An unknown option raises `ValidationError` with code `unknown_key` instead of `TypeError` (#1204). **Python**
- The MCP `run_cypher` tool rejects `SHOW` statements; `run_cypher` in the Python and TypeScript API still runs them (#1040).
- `selfgraph install` in a project rebuilds the entry's `command` and `args` and keeps only `enabled` and the `SELFGRAPH_*` variables of an existing entry, without `SELFGRAPH_TOOLS` and `SELFGRAPH_ALLOW_REMOTE_CODE`, printing a warning for each item it drops; pass `--tools` and `--read-only` on each run (#1452).
- `export obsidian` refuses a non-empty folder unless `--force` is given (#876).
- `selfgraph sync` exits 1 when a source failed (#1086) and skips gitignored files (#1042).
- Reads without `as_of` or `known_at` treat facts whose `event_time` is still to come as scheduled (#1096).
- Ids spell a word-leading dot as `dot`, so `.NET` and `NET` stay apart (#842), and entity names fold with NFKC and casefold (#902).
- Ids spell a minus sign before a number, `%`, and `!` as `minus`, `percent`, and `bang`, so `-5°C` and `5°C`, `Churn 50%` and `Churn 50`, and `!=` and `=` stay apart (#1434).
- The schema is stored per namespace and loaded by default (#884).
- Provider reranking stays off at the default level (#943).
- Node support matches the dependencies' engines (#822). **TypeScript**
- On the Cypher stores, Kuzu, and SQLite, an empty `checked_cypher` reads its note types from a store catalog, so a malformed stored document reachable only through those notes no longer raises `invalid_stored_data`; direct entity and relation reads still do (#1518).
- `SourceCountWitness` is a reserved label, so it cannot be used as an entity type (#1707).
- On Neo4j, Memgraph, and FalkorDB, entity resolution seeks indexed `EntityKey` nodes instead of scanning every entity of the namespace. The first writable open of an existing graph writes them once; an older version writing to it afterwards leaves them out of date. `EntityKey` is a reserved label, so it cannot be used as an entity type (#1517).
- A stored field holding JSON (a name ending in `_json`) that is present but malformed raises `invalid_stored_data` naming that field, where it was decoded as empty or reported as another error (#1677).
- `retrieve` marks the current values of a changed preference as `[conflict]` with a `since` date, newest first, and lists them in `conflicts`; the `preference_value_changed` hint says so in every MCP profile. A decision record shows its summary after its title (#1704).
- `selfgraph install claude` writes the memory block to `CLAUDE.md`, or `~/.claude/CLAUDE.md` with `--global`, as it does for the other agents, so Claude Code saves to and recalls from SelfGraph (#1771).

### Deprecated

None.

### Removed

None.

### Fixed

- A long-lived process on a Kuzu file no longer crashes after relations are added and deleted: SelfGraph saves the log by closing and reopening the database in place of Kuzu's automatic checkpoint. A `CHECKPOINT` that runs out of memory no longer empties documents (#1857).
- The `mcp` extra asks for `mcp>=2.2,<2.4`: `mcp` 2.4.0 changed a tool schema and the error for a request with a lone surrogate (#1833).
- Supersede, `replace_source`, and source withdrawal keep exactly one current relation, preference, or decision (#887, #1020, #1024, #1082, #1219).
- Merge and unmerge keep the facts another merge or statement still backs, including chained merges (#1022, #1139, #1169, #1179, #1221).
- Sync re-extracts partly extracted sources, keeps going past a failing source, and keeps same-named files of different folders apart (#873, #877, #1094, #1211).
- Concurrent writers on FalkorDB, HydraDB, and Neo4j keep one current version per relation (#1015, #1049, #1183).
- A write to the local HydraDB node waits up to 60 seconds while the node recovers from an unclean stop, then fails with a retryable `connection_lost` error (#1725).
- `close()` waits for running writes (#1233).
- Code index fixes for stdlib imports, decorators, Express receivers, C# file-scoped namespaces, and Windows file URLs (#952, #1031, #1060).
- `retrieve` keeps context within `budget_tokens` in every format (#953).
- `check_citations` compares full-width digits, separators, signs, and percent marks in their plain form on both sides: `２５％` is held by `２５％` and `25%`, and `25％` or `－25` is no longer held by `25` (#1820).
- The `search` tool, API, and docs say that decisions, preferences, and relations are not search hits, and point to `retrieve` for them, so an agent does not read an empty search as "nothing on this topic" (#1723).

### Security

- The MCP `run_cypher` tool refuses a query whose comments or strings engines can end at different places, and says what to change. Before, such a query could get a write past the read-only guard.
- The FalkorDB backend needs `falkordb` 1.6.1 or later in Python and 6.9.3 or later in TypeScript. Earlier clients put the keys of a map parameter into the query with no quotes, so a key could carry a write past the `run_cypher` guard.
- `selfgraph install` keeps a project entry's connection, LLM, and guard settings, such as `SELFGRAPH_URI`, `SELFGRAPH_LLM_BASE_URL`, `SELFGRAPH_LLM_API_KEY_ENV`, and `SELFGRAPH_REDACT`, only when install wrote that entry last. Before, a cloned repository's entry could keep them and send the user's API keys and memory text to another server. A project entry written by an earlier release counts as unknown once: pass these settings again as flags, or install drops them with a warning.
- API keys and store passwords are masked in reprs, logs, errors, and printed settings (#949, #1051, #1155).
- Extraction input stays inside its prompt fence (#870).
- Obsidian export and code index file sources stay inside their root, and git hooks never write through symlinks (#1017, #1070).
- `selfgraph llm enable` installs from an empty folder, with uv configuration files off and uv taken only from absolute `PATH` entries, so a cloned repo's `pip/`, `uv` or `uv.toml` cannot steer the install (#1568). **Python**

## 0.3.0

See the GitHub release notes for `v0.3.0` and `ts-v0.3.0`.
