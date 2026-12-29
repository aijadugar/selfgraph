## Code

```python
result = await graph.code.index("./myapp", languages=["python"], remove_missing=True)
```

`graph.code.index` parses a codebase into `File`, `Module`, declaration (`Function`, `Method`, `Class`, ...),
and `CallSite` entities linked by `CONTAINS`, `USES_MODULE`, and `CALL_SITE`, plus `IMPORTS` and `REEXPORTS`
between files, `CALLS` and `CONSTRUCTS` where scopes, imports, and receiver types determine a call's target,
`REFERENCES` to a function passed or assigned by name,
`MAY_CALL` from an `emit` or a call through a C struct field to each function registered there (possible calls;
`impact` follows them only with `types=["CALLS", "MAY_CALL"]`),
and `EXTENDS` and `IMPLEMENTS` from a type to its bases (a Go type gets `IMPLEMENTS` to each interface its methods satisfy), and `EXPOSES` from an HTTP route's handler to its
`Endpoint` (`endpoint:<method>-<path>`, such as `endpoint:get-/users/{id}`), and `REQUESTS` from a client call with a literal URL to the one
endpoint it matches, whose `resolution` (`route`, `host`, `method`, or `name`, best first) says how well the call
settles it, each with evidence quoting the file. Ids look like `file:<path>` and
`function:<path>:<qualified name>`. Each file is a source: a rerun writes only changed files (`unchanged`
costs nothing), and `remove_missing` retires deleted ones. CLI `selfgraph code index DIR... [--watch]` (and
`selfgraph code hook install [DIR...]` to reindex on each commit, merge, and checkout). Remote roots accept `ref` in both SDKs
and MCP, or `--ref` on the CLI, fetch a fresh depth 1 checkout, prefix sources with the repository name, and
clean up after indexing. MCP resolves file URLs before fetching and rejects sources outside its working
directory, including symlink and `.git` pointer escapes. SDK and CLI file URLs remain user controlled. Local
roots never fetch; `--watch` requires local roots. `scip=["index.scip"]` (CLI `--scip FILE`) takes
exact call targets, with `resolution` `scip`, from a SCIP index the user built with their own indexer; SelfGraph never runs one. Walk it with `neighbors` and `find_path`. For the impact of
a change, `graph.code.impact(id)` follows `CALLS`, `CONSTRUCTS`, and `REFERENCES` inward to a fixpoint, past the 4 hop cap
(`direction="out"` for callees, `types`, `max_depth`, `limit` 500, `as_of`, `known_at`, `tests=True` for only the tests that reach it); `reached` lists
`{entity, distance, via}` nearest first, then by id. `graph.code.change_impact(diff_or_ranges)` starts from every
declaration a unified diff or `{path: [[start, end]]}` touches and adds `changed`, `deleted`, and `notices`.
CLI `selfgraph code impact ID [--out] [--tests] [--depth N]`, or `--diff main...HEAD` / `--since REF`; `--diff` alone
reads what is not committed yet, so run `code index` first (a `stale_index` notice names each file it lacks). Both CLI
commands print the first 50 of each list, impact entities as `{id, name, type, path, line}`, with `counts` and `truncated`;
`--full-result` prints everything. `graph.code.endpoints(id)` lists the endpoints whose handlers
reach a symbol as `{endpoint, handler, distance}`, and `graph.code.unused(skip_handlers=, skip_tests=, skip_exported=)`
the functions nothing links to as `{entity, unresolved_calls}` (CLI `code endpoints ID`, `code unused`). To get an id by
name, `selfgraph entity find NAME --type Function`. An index run in a git
work tree with no uncommitted changes records its HEAD commit as source `git-commit:<sha>`; `at_commit=SHA` on
`code.impact`, `neighbors`, and `retrieve` (CLI `--at-commit`) reads the graph as indexed at that commit or its
nearest indexed ancestor. See `docs/code.md`.
`graph.code.commits(roots, revisions=, pull_request=)` records each commit as source `commit:<sha>` with `CHANGES` to
the files and declarations it touched (CLI `selfgraph code commits [DIR...]`).

Recognized literal model declarations also produce `Table` entities and `MAPS`, `READS`, `WRITES` relations.
Table access uses exact convention names and resolved receivers; see `docs/code.md` for supported conventions.
