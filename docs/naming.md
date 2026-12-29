# Glossary

The words the other pages use, and the field names that go with them.

## Records

- **Entity**: a thing the graph knows, such as a person or a company, with a
  `type`, a `name`, and an id such as `company:acme`.
- **Relation**: a typed link from one entity to another, such as Ann
  `WORKS_AT` Acme. It keeps a version for each change.
- **Fact**: a statement the graph stores, usually a relation. `insert.facts`
  takes ready facts (entities, relations, preferences, and decisions) where
  `insert.text` extracts them from text, and `export_facts` returns them in
  that shape.
- **Node**: any record the store keeps as a graph node. Entities are nodes, and
  so are sources, chunks, evidence, profiles, and decision records (see the kind
  labels in [Raw Cypher](backends.md#raw-cypher)). `max_nodes` in `retrieve`
  counts entities only. `nodes` in a `drop_namespace` result counts every node.
- **Source**: a text inserted with a `source_id`, such as a file or a document.
- **Evidence**: a record that ties an entity or a relation to where it came
  from: a source, its version and chunk, and a quote. An insert records it, or
  you pass it in `evidence`.

## Where a graph lives

- A **database** is what a store connects to: a Kuzu or SQLite file, or a
  database on a server (`database=`, `SELFGRAPH_DATABASE`).
- A **namespace** is one graph inside that database. Every record carries its
  namespace in the `ns` property, so several graphs share one store. A
  `SelfGraph` object reads and writes one namespace, `default` unless you pass
  `namespace=`.
- A **graph** in these pages is the data of one namespace.
- A **HydraDB tenant** is a scope inside a HydraDB database. With `tenant=`
  the store connects to the scoped database
  ([store options](backends.md#store-options)), and namespaces live inside it as
  in any other database.

## Chunks and passages

A source is split into **chunks** when it is inserted. A **passage** is a chunk
that `retrieve` or `search` returns. In a context each passage line starts with
`SOURCE | `, and its id is the chunk id: the source version id, `:chunk:`, and
the chunk's number from 0, such as `sv:2d0c666db5f840dd0f370085:chunk:0`. See
[context format](retrieval.md#context-format) and [chunking](inserting.md#chunking).

## Retired, superseded, invalidated, and ended

A relation version that stops being current is **retired**. It keeps its
history: `versions` still returns it, and `list(include_invalidated=True)`
(`--include-invalidated`) lists it. The stored fields say **invalidated**:
`invalidated_at` is when it stopped holding, `invalidated_by` is what replaced
it, and the `relation_invalidated` error is raised for acting on it.

- **Superseded**: retired because a newer relation took its place, under a
  `max_count` rule or a contradiction judge. `invalidated_by` names the version
  that replaced it. See [contradictions](schema.md#contradictions).
- Retired by a source: no current source states it any more, after a
  [replaced source](inserting.md#replacing-a-source) or `sources.retire`. For a
  replaced source `invalidated_by` names the new source version.
- **Ended**: retired by [`relations.end`](resources.md#ending-a-relation) with
  nothing in its place. `invalidated_at` is set and `invalidated_by` is empty.

A deleted relation is not retired. It is removed and leaves a tombstone. A
preference retires the same way when its opposite stance replaces it.

## Two kinds of version

- A **source version** is one stored content of a source. Inserting a changed
  text under the same `source_id` adds one. Its id starts with `sv:`, and
  results name it in `source_version`.
- A **relation version** is one revision of a relation. A change to its
  properties or event time adds one, numbered in `revision` and listed by
  `relations.versions`.

`deleted_relation_versions` in a `DeleteResult` counts relation versions: every
stored revision of each deleted relation. `source_versions` in a
`sources.erase` result counts source versions.

## Schema and ontology

A **schema** declares entity types, relation types, their endpoints, and their
properties. It guides extraction and checks writes. See [schema](schema.md).
An **ontology** is the same `Schema` object with the fields that ground
questions: synonyms, definitions, mappings, and certified terms. See
[ontology](ontology.md). `Schema.from_neo4j_ontology` (`fromNeo4jOntology`)
reads a Neo4j graph schema, as neo4j-graphrag writes it, and takes its name from
there. It reads types, patterns, and constraints, not synonyms or definitions.
See [Neo4j graph schema interop](schema.md#neo4j-graph-schema-interop).

## Profiles

- An **MCP tool profile** (`--tools`, `SELFGRAPH_TOOLS`) picks which tools the
  server lists: `core`, `write`, `admin`, or `all`. The default `core` profile
  can write: it includes `insert_text` and `insert_facts`. Use
  [read-only mode](mcp.md#read-only-mode) for a server that cannot write. See
  [tool profiles](mcp.md#tool-profiles).
- A **`Profile`** is a stored node, one per subject entity, that holds the
  entity's preferences. `profile_id(subject_entity)` returns its id, such as
  `profile:person:ann`.

## Capabilities and tiers

Each capability has an option, a key in `graph.tiers`, and, when a model can
run it, a key in `llm_tasks`. They do not always share a name.

| Option | Capability | `graph.tiers` key | `llm_tasks` keys |
|--------|------------|-------------------|------------------|
| `extraction=` | Extraction | `extraction` | `entities`, `relations`, `preferences`, `decisions`, one per pass |
| `resolver=` | Resolution | `resolution` | `resolution` |
| `contradiction=` | Contradictions | `contradiction` | `contradiction` |
| `seeds=` | Retrieval seeds | `seeds` | `seeds` |
| `strategy=` | Traversal | `traversal` | none |
| `rerank=` | Reranking | `rerank` | `rerank` |

- `strategy=` is an argument of `retrieve` only; the [level](tiers.md#what-each-level-picks)
  sets its default. The constructor takes every other option by the name above, so
  `resolver="fuzzy"` works and `resolution="fuzzy"` fails as an unknown option.
- `llm_tasks` also holds the embedding tasks `seeds` and `rerank`, which take an
  embedding model, not an LLM. See [model-backed tasks](tiers.md#model-backed-tasks).
- `default` is the name of a resolver tier, the one `balanced` picks. It is not
  "use the default".
- `level` and `max_tier` take a level name, `light`, `balanced`, or `max`,
  never a tier name. See [tiers](tiers.md).

## Stances

A preference has a stance. Each stance is stored as a relation from the
subject's profile to the value entity, and an extracted relation of that type
becomes a preference.

| Stance | Stored relation |
|--------|-----------------|
| `preference` | `PREFERS` |
| `disinterest` | `AVOIDS` |

## Field names

Use these names in schema examples, facts, and extraction prompts. Each endpoint
field names what it contains. A schema endpoint constrains allowed types, a fact
endpoint contains an entity ID, and an extracted endpoint holds the entity name
that SelfGraph resolves to an ID.

| Concept | Fields |
|---------|--------|
| Schema entity type | `name` |
| Schema relation type | `type` |
| Schema relation endpoints | `from`, `to` |
| Allowed endpoint types | `types` |
| Entity type and name | `type`, `name` |
| Relation type and entity IDs | `from_entity`, `type`, `to_entity` |
| Extracted relation or decision step | `from_entity`, `type`, `to_entity` |

`RelationType.from_` is the Python attribute for the schema's `from` field.
Both SDKs accept `from_` in a schema dictionary for compatibility. Serialize
Python schemas with `model_dump(by_alias=True)` for the shared wire format.

## Aliases and synonyms

| Concept | Field | Meaning |
|---------|-------|---------|
| Type aliases | `aliases` | Alternate schema type names. Writes resolve them before deriving IDs. |
| Ontology synonyms | `synonyms` | Alternate terms used to match questions to the ontology. |
| Entity aliases | `aliases` | Alternate names for an individual entity. |

## Levels and tiers

A level picks a default tier per capability. A cost cap sets the highest allowed
tier per capability. See [the preset and ceiling tables](tiers.md).

| Concept | Names |
|---------|-------|
| Level | `light`, `balanced`, `max` |
| Extraction | `off`, `regex`, `spacy`, `llm` |
| Resolution | `exact`, `default`, `fuzzy`, `llm` |
| Contradictions | `off`, `warn`, `supersede`, `llm` |
| Retrieval seeds | `bm25`, `synonyms`, `embeddings` |
| Traversal | `bfs`, `dfs`, `ppr` |
| Reranking | `off`, `lexical`, `embeddings` |

The `balanced` level picks the `default` resolver. A `balanced` cost cap
allows the `fuzzy` resolver when requested.
