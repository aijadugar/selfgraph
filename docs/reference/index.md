# Reference

Look up SDK options, result fields, and operational behavior. The pages cover
both SDKs. See [TypeScript](../typescript.md) for differences in names and setup.

| Page | Covers |
|------|--------|
| [Glossary](../naming.md) | The basic words, the names that differ across options and results, and the field names. |
| [Install](../install.md) | The package and its optional extras. |
| [Inserting](../inserting.md) | Extracting from text, and writing ready facts. |
| [Providers](../providers.md) | One client for generation, embeddings, and reranking through a gateway. |
| [Tiers](../tiers.md) | The `level` preset, what each level picks, and the cost cap. |
| [Schema](../schema.md) | Optional types that guide extraction and check writes. |
| [Ontology](../ontology.md) | Terms, synonyms, definitions, grounding a question, and drafts from table metadata. |
| [Entity resolution](../resolution.md) | Merging duplicate entities on insert, and undoing a merge. |
| [Resources](../resources.md) | Typed CRUD over entities, relations, preferences, and decisions. |
| [Code](../code.md) | Indexing source code into files, declarations, imports, and call sites, and resolving which declaration a call reaches. |
| [Retrieval](../retrieval.md) | `retrieve`, how it seeds and traverses, `neighbors` and `find_path`, and raw Cypher. |
| [Changes between known times](../diffs.md) | `diff`: what was added, revised, retired, merged, and deleted between two times. |
| [Export and backup](../exports.md) | Obsidian and facts export, snapshot backup and restore, and dropping a namespace. |
| [Answering safely](../trust.md) | Readiness, answerability, hubs, and certified facts, for agents. |
| [Maintenance](../maintenance.md) | Relevance decay, pruning once or on a schedule (`run`), merging duplicate relations, `migrate-attributes`, `rename-type`, and `duplicate-entities`. |
| [Tracing](../tracing.md) | Spans for inserts, retrieval, code indexing, and LLM calls. |
| [Backends](../backends.md) | The built-in stores, how to add your own, and raw Cypher. |
| [CLI](../cli.md) | The `selfgraph` command. |
| [Studio](../studio.md) | The local web app to browse a graph and its code, and repair it. |
| [Agent guide](../agents.md) | Set up, recall, and save, written for the agent. |
| [MCP](../mcp.md) | The Model Context Protocol server. |
| [Studio](../studio.md) | The local web app to browse a graph and its code, and repair it. |
| [Integrations](../integrations.md) | Agent frameworks, web services, and notebooks. |
| [Testing](../testing.md) | In-memory stores, a fake LLM, and times in snapshots. |
| [Errors](../errors.md) | Exceptions, messages, and logging. |
| [TypeScript](../typescript.md) | The npm package and how it differs from Python. |
| [Exported names](exports.md) | Each exported type and helper that other pages only use, and where it is explained. |

## Result field descriptions

Each field of `InsertResult`, and of the records inside it (`Entity`,
`Relation`, `Preference`, `DecisionTrace`, `Evidence`, `InsertWarning`,
`MergeRecord`, `SourceDiff`, and their parts), carries a one-line description.
In Python it is the field's `description`, so `InsertResult.model_json_schema()`
includes it. In TypeScript it is the JSDoc on the interface field, which editors
show on hover. The Python models are the source: after changing a description,
run `python scripts/gen_spec.py` to rewrite the TypeScript JSDoc.
`tests/test_spec.py` fails when a field has no description or the TypeScript
JSDoc is stale.

The options and results of the MCP tools are described in
`src/selfgraph/mcp/spec.py`. The same script writes them to
`typescript/src/mcpSpec.ts`, so both servers list the same option descriptions
and [output schemas](../mcp.md#output-schemas).
