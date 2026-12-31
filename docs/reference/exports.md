# Exported names

Every name that `selfgraph` (`__all__`) or `@hydradb/selfgraph` exports is
described on some page. This one lists the names that other pages only use, with
where each is explained. A row without a mark lists names that both SDKs export;
(Python) or (TypeScript) at its end marks names that only that SDK exports.
`tests/test_docs_drift.py` and `typescript/test/docsDrift.test.ts` fail when an
exported name appears on no page, or when a mark here is wrong.

## Setup

| Name | What it is |
|------|------------|
| `__version__` (Python) | The installed package version. TypeScript exports `version`. |
| `build_llm_client` (Python) | Builds the LLM client that `llm=` builds from an `LLMConfig` or a model string ([providers](../providers.md)). |
| `buildLlmClient` (TypeScript) | The same as `build_llm_client`. |
| `buildGraph`, `settingsFromEnv`, `DEFAULT_SETTINGS` (TypeScript) | What `SelfGraph.connect` and `SelfGraph.fromEnv` run: build a graph from settings, read the `SELFGRAPH_*` variables, and the settings unset ([from settings](../backends.md#from-settings)). |
| `SelfGraphOptions` (TypeScript) | The options of `new SelfGraph(store, options)`. |
| `Logger`, `LogLevel` (TypeScript) | The logger `setLogger` takes, and its levels ([warnings and logging](../errors.md#warnings-and-logging)). |
| `JsonValue`, `JsonObject`, `DateTimeInput`, `Outcome` (TypeScript) | A JSON value and object, a time argument ([relative times](../inserting.md#relative-times)), and the `created`, `updated`, or `unchanged` outcome of a write. |

## Stores

| Name | What it is |
|------|------------|
| `CypherStoreOptions`, `FalkorDBStoreOptions`, `FalkorDBSocketOptions`, `HydraDBStoreOptions`, `HydraDBCloudStoreOptions`, `KuzuStoreOptions`, `PgHydraDBStoreOptions`, `SQLiteStoreOptions` (TypeScript) | The options of each store constructor ([store options](../backends.md#store-options)). |
| `GraphSettings` | The settings `SelfGraph.connect` and `SelfGraph.from_env` (`fromEnv`) build a graph from ([from settings](../backends.md#from-settings)). |
| `PgHydraDBStore` | The read-only store over Postgres tables that a pg_hydradb graph registers ([Postgres tables](../backends.md#postgres-tables-read-only)). |
| `NodeRow`, `EdgeRow`, `EdgeWrite`, `Props`, `UpsertNodeOptions`, `MatchNodesOptions`, `MatchEdgesOptions`, `CountEdgesOptions` (TypeScript) | The rows and arguments of the store primitives ([a custom backend](../backends.md#a-custom-backend)). |
| `CypherResult` | The result of `graph.run_cypher` ([raw Cypher](../retrieval.md#raw-cypher)). |
| `CypherRow` (TypeScript) | One row of a `CypherResult`. |
| `CypherLimits` (TypeScript) | The limits a raw Cypher call runs under ([raw Cypher limits](../backends.md#raw-cypher-limits)). |
| `NamespaceInfo` | One entry of `graph.namespaces()`: a namespace and its entity and relation counts ([the graph object](../quickstart.md#the-graph-object)). |
| `ImportSnapshotOptions` (TypeScript) | The options of `graph.importSnapshot`: `replace` restores a snapshot in place of what the namespace holds. |
| `DropNamespaceOptions` (TypeScript) | The options of `graph.dropNamespace` ([dropping a namespace](../exports.md#dropping-a-namespace)). |

## Inserting

| Name | What it is |
|------|------------|
| `InsertTextOptions`, `InsertFactsOptions`, `InsertExtractOptions`, `SyncOptions` (TypeScript) | The options of `insert.text`, `insert.facts`, `insert.extract`, and `insert.sync` ([inserting](../inserting.md)). |
| `RelationInput`, `PreferenceInput`, `EvidenceInput`, `CertificationInput` | The relation, preference, evidence, and certification items of facts ([from facts](../inserting.md#from-facts)). |
| `FactsInput`, `ParsedExtraction`, `ParsedRelationInput`, `ParsedPreferenceInput`, `ParsedDecisionTraceInput`, `ParsedEvidenceInput` (TypeScript) | Facts as `insert.facts` takes them, and the zod output types of `Extraction` and its items. |
| `HeldFact` | An extracted fact whose quote failed the check, listed in `InsertResult.held` ([with an LLM](../inserting.md#with-an-llm)). |
| `SyncResult`, `SyncedSource` | The result of a folder sync and one file of it ([keeping a folder in sync](../inserting.md#keeping-a-folder-in-sync)). |
| `WaitingSource` | A source saved without its facts ([saving a text before its facts](../inserting.md#saving-a-text-before-its-facts)). |
| `SyncStatus` (TypeScript) | The status of a `SyncedSource`. |
| `DEFAULT_PROMPTS`, `PromptTemplate`, `ExtractionPrompts`, `ExtractionInstructions` | The built-in extraction prompts, one template, the overrides, and the domain guidance ([custom prompts](../inserting.md#custom-prompts)). |
| `NERExtractor` | The extractor that runs without an LLM: spaCy in Python when installed, else regex ([without an LLM](../inserting.md#without-an-llm)). |
| `LLMExtractorOptions`, `ExtractionTier` (TypeScript) | The options of `LLMExtractor`, and the extraction tiers `regex`, `spacy`, and `llm` ([tiers](../tiers.md)). |
| `Encoder`, `Tokenizer` (TypeScript) | The encoder `setTokenizer` takes, and what `loadTokenizer` returns ([chunking](../inserting.md#chunking)). |
| `LLMTask`, `LLMTasks`, `EmbeddingTask` | The per-task model settings of `llm_tasks` ([model-backed tasks](../tiers.md#model-backed-tasks)). |
| `LLMArg`, `EmbedderArg`, `ParsedLLMConfig` (TypeScript) | What `llm` and `embedder` take, and an `LLMConfig` after parsing ([providers](../providers.md)). |

## Schema

| Name | What it is |
|------|------------|
| `PropertySpec`, `RelationEndpoint`, `TermMapping`, `Definition` | A declared property, a relation's endpoint types, and an ontology mapping and definition ([defining one](../schema.md#defining-one), [terms](../ontology.md#terms)). |
| `PropertyType` (TypeScript) | The type of a declared property. |
| `SchemaMode`, `ContradictionMode`, `ParsedSchema` (TypeScript) | The `schema_mode` and `contradiction` values ([modes](../schema.md#modes), [contradictions](../schema.md#contradictions)), and a `Schema` after parsing. |
| `SchemaViolation` | One entry of `violations` on a strict mode error, as `{code, message, item, property, value}` ([modes](../schema.md#modes)). |
| `SchemaSuggestion`, `SchemaCounts`, `EntityTypeCount`, `RelationTypeCount` | The result of `suggest_schema` with `counts`, and its counts by type ([suggesting a schema](../schema.md#suggesting-a-schema-from-the-graph)). |
| `SuggestSchemaOptions`, `SuggestSchemaCountsOptions` (TypeScript) | The options of those calls. |
| `SchemaImport` | An imported schema and its warnings ([Apache Ossie export and import](../schema.md#apache-ossie-export-and-import), [OGS export and import](../schema.md#ogs-export-and-import)). |
| `FromTablesOptions` (TypeScript) | The options of `fromTables` ([a draft from table metadata](../ontology.md#a-draft-from-table-metadata)). |
| `checkGeneratedProperties` (TypeScript) | The property check that generated models call ([generating typed models](../schema.md#generating-typed-models)). |

## Resources

| Name | What it is |
|------|------------|
| `EntityCreateOptions`, `EntityFindOptions`, `EntityListOptions`, `EntityUpdateFields`, `RelationCreateOptions`, `RelationListOptions`, `RelationUpdateOptions`, `PreferenceCreateOptions`, `PreferenceListOptions`, `PreferenceUpdateOptions`, `DecisionCreateOptions`, `DecisionListOptions`, `DecisionUpdateFields`, `SourceListOptions`, `SourceCheckQuotesOptions`, `SourceRetireOptions`, `SourceEraseOptions` (TypeScript) | The options of the resource methods ([resources](../resources.md)). |
| `GetOptions`, `PageOptions`, `CorrectOptions`, `EndOptions`, `CertifyOptions` (TypeScript) | The options of `get`, of every paged `list`, of `correct`, of `relations.end`, and of `relations.certify` ([listing and iterating](../resources.md#listing-and-iterating), [correcting a start time](../resources.md#correcting-a-start-time), [ending a relation](../resources.md#ending-a-relation), [certification](../trust.md#certification)). |
| `Correction`, `StatusChange` | An earlier event time a correction replaced, and an earlier decision status. |
| `CorrectedRelation`, `CorrectedPreference` | The result of `relations.correct` and `preferences.correct`: the new version and the ids whose validity changed ([correcting a start time](../resources.md#correcting-a-start-time)). |
| `RetypeResult` | The result of `entities.retype` ([changing an entity's type](../resources.md#changing-an-entitys-type)). |
| `SourceRetireResult` | The result of `sources.retire` ([sources](../resources.md#sources)). |
| `MergeRewrite`, `UnmergeResult` | A record a merge rewrote, and the result of `entities.unmerge` ([merge records and unmerge](../resolution.md#merge-records-and-unmerge)). |
| `EntityResolver`, `ResolverMode` | A resolver object and the `resolver` values ([custom resolvers](../resolution.md#custom-resolvers), [modes](../resolution.md#modes)). |
| `DefaultResolverOptions`, `LLMResolverOptions` (TypeScript) | The options of `DefaultResolver` and `LLMResolver` ([DefaultResolver](../resolution.md#defaultresolver), [LLMResolver](../resolution.md#llmresolver)). |

## Maintenance

| Name | What it is |
|------|------------|
| `DecayOptions`, `PruneOptions`, `DedupeRelationsOptions`, `DuplicateEntitiesOptions`, `MigrateAttributesOptions`, `RenameTypeOptions` (TypeScript) | The options of the `graph.maintenance` methods ([maintenance](../maintenance.md)). |
| `DedupeGroup` | One group `dedupe_relations` folds ([dedupe_relations](../maintenance.md#dedupe_relations)). |
| `DuplicateEntityGroup` | One group `duplicate_entities` reports ([duplicate_entities](../maintenance.md#duplicate_entities)). |

## Retrieval

| Name | What it is |
|------|------------|
| `RetrievalResult`, `Subgraph`, `RelationConflict` | The result of `retrieve`, its collected records, and one entry of its `conflicts` ([retrieval](../retrieval.md), [conflicting facts](../retrieval.md#conflicting-facts)). |
| `RetrieveOptions`, `Strategy`, `SeedTier`, `RerankTier` (TypeScript) | The options of `retrieve`, and its `strategy`, `seeds`, and `rerank` values ([parameters](../retrieval.md#parameters)). |
| `Embedder`, `Reranker` | The objects `embedder=` and `reranker=` take ([seeding tiers](../retrieval.md#seeding-tiers), [reranking](../retrieval.md#reranking)). |
| `ContextFormat`, `ContextRenderer`, `ContextRecord`, `ContextLabel` | The built-in context formats, a renderer of your own, one context record, and its trust labels ([context format](../retrieval.md#context-format)). |
| `ContextEvidence`, `CitationReport`, `UnsupportedSentence` | A numbered record, the result of `check_citations`, and a sentence it found no support for ([citing the context](../retrieval.md#citing-the-context)). |
| `CitationEvidence` (TypeScript) | What `checkCitations` takes as evidence. |
| `SearchResult`, `SearchPassage`, `SearchLink` | The result of `search`, a passage in it, and the name that raised a passage ([search](../retrieval.md#search)). |
| `SearchOptions`, `SearchKind` (TypeScript) | The options of `search` and the kinds of hit. |
| `ScoreParts` | What a seed's or a hit's score is made of, set with `explain` ([score parts](../retrieval.md#score-parts)). |
| `NeighborsResult`, `PathResult` | The results of `neighbors` and `find_path` ([navigating the graph](../retrieval.md#navigating-the-graph)). |
| `NeighborsOptions`, `FindPathOptions`, `Direction` (TypeScript) | The options of those calls, and the direction a walk follows. |
| `QueryPlan`, `PlanNode`, `PlanRelation`, `PlanFilter`, `PlanOrder`, `QueryResult` | A query plan, its parts, and the result of `graph.query` ([query plans](../retrieval.md#query-plans)). |
| `DiffOptions`, `TimelineChange`, `TIMELINE_CHANGES` (TypeScript) | The options of `graph.diff`, and the kinds of timeline change ([changes between known times](../diffs.md#changes-between-known-times)). |
| `obsidianVault` (TypeScript) | Renders entities, relations, preferences, and decisions as vault notes ([export to Obsidian](../exports.md#export-to-obsidian)). |

## Answering safely

| Name | What it is |
|------|------------|
| `AnswerabilityReport`, `TermCoverage`, `MatchedValue`, `MissingInformation`, `TermAmbiguity`, `AmbiguousEntity` | The result of `check_answerable` and its parts ([the report](../trust.md#the-report)). |
| `CheckAnswerableOptions` (TypeScript) | The options of `checkAnswerable`. |
| `LintIssue` | One entry of `lint` in the `readiness` report ([readiness](../trust.md#readiness)). |
| `ReadinessCounts` (TypeScript) | The `counts` of that report. |

## Code

| Name | What it is |
|------|------------|
| `CodeIndexOptions`, `CodeImpactOptions`, `CodeCommitsOptions` (TypeScript) | The options of `code.index`, `code.impact`, and `code.commits` ([code](../code.md)). |
| `CodeIndexResult`, `CodeFile`, `CodeSkip`, `CodeTotals`, `CodeNotice` | The result of `code.index`, a file in it, a skipped file, the totals, and a notice. |
| `CodeLimits` | The size limits of an index run ([limits and exclusions](../code.md#limits-and-exclusions)). |
| `CODE_LIMITS` (TypeScript) | Their defaults. |
| `ImpactResult`, `ImpactedEntity`, `ChangeImpactResult` | The result of `code.impact`, one entity it reaches, and the impact of a change ([impact](../code.md#impact), [impact of a change](../code.md#impact-of-a-change)). |
| `CodeUnusedOptions`, `CodeEndpointsOptions` (TypeScript) | The options of `code.unused` and `code.endpoints`. |
| `UnusedResult`, `UnusedFunction` | The result of `code.unused` and one function in it. |
| `EndpointsResult`, `ReachedEndpoint` | The result of `code.endpoints` and one endpoint in it. |
