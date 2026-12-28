# Examples

Runnable scripts. The SQLite examples need no server and no extra.

| Script | What it shows | Run |
|--------|---------------|-----|
| `quickstart.py` | `insert.facts`, iterate, retrieve. No LLM, no server. | `pip install selfgraph && python quickstart.py` |
| `extract_from_text.py` | Text to graph via spaCy NER, no LLM. | `pip install "selfgraph[ner]" && python -m spacy download en_core_web_sm && python extract_from_text.py` |
| `blocking_quickstart.py` | The same API without async, via `SyncSelfGraph`. | `pip install selfgraph && python blocking_quickstart.py` |
| `with_llm.py` | LLM extraction and retrieval. Needs `OPENAI_API_KEY`. | `pip install "selfgraph[llm]" && OPENAI_API_KEY=... python with_llm.py` |
| `read_at_time.py` | Reading a corrected fact with `as_of` and `known_at` ([tutorial](../docs/tutorial/index.md#read-facts-at-a-point-in-time)). | `pip install selfgraph && python read_at_time.py` |
| `supersede_fact.py` | A `max_count: 1` relation superseding the older one ([tutorial](../docs/tutorial/index.md#supersede-an-older-fact)). | `pip install selfgraph && python supersede_fact.py` |
| `resolve_entities.py` | An alias resolving a new mention to a stored entity ([tutorial](../docs/tutorial/index.md#resolve-duplicate-entities)). | `pip install selfgraph && python resolve_entities.py` |
| `answer_check.py` | `check_answerable` before answering, `check_citations` after ([answering safely](../docs/trust.md)). | `pip install selfgraph && python answer_check.py` |
| `ontology.py` | A schema with synonyms and a definition grounding a question ([ontology](../docs/ontology.md)). | `pip install selfgraph && python ontology.py` |
| `text_with_facts.py` | `insert.text` with your own `facts=`, so the text is quoted as their source. | `pip install selfgraph && python text_with_facts.py` |
| `sync_folder.py` | `insert.sync` adding, updating, and removing sources. | `pip install selfgraph && python sync_folder.py` |
| `search_and_path.py` | `search` for an id, then `find_path` between two entities. | `pip install selfgraph && python search_and_path.py` |
| `namespaces.py` | Two namespaces in one store. | `pip install selfgraph && python namespaces.py` |

## What they print

`quickstart.py`:

```text
entity: Jane Doe Person
companies:
 - Acme
 - Beta Corp

context:
GRAPH [unsourced] | Acme -[ACQUIRED]-> Beta Corp
GRAPH [unsourced] | Jane Doe -[WORKS_AT]-> Acme {title=CEO}
GRAPH | Acme [Company]
GRAPH | Beta Corp [Company]
GRAPH | Jane Doe [Person]
```

`GRAPH` lines are entities and relations; `SOURCE` lines quote the passages they
came from. These facts were inserted without text, so they are `[unsourced]`.
See [context format](../docs/retrieval.md#context-format).

`extract_from_text.py`, after an `ner_extraction` warning on stderr:

```text
entities: [('Person', 'Jane Doe'), ('Organization', 'Acme Corp'), ('Place', 'London'), ('Organization', 'Beta Inc.')]
relations: [('person:jane-doe', 'WORK', 'organization:acme'), ('organization:acme', 'ACQUIRE', 'organization:beta')]
```

`blocking_quickstart.py`:

```text
Acme
Beta Corp
company:acme ACQUIRED company:beta
```

`with_llm.py` prints the retrieved context. Its lines depend on the model.

`read_at_time.py`:

```text
Corrected role: Engineer
Role as first recorded: Developer
```

`supersede_fact.py`, after a `relation_superseded` warning on stderr:

```text
Current employer: company:globex
Employer in June 2024: company:acme
```

`resolve_entities.py`:

```text
person:annie merged into person:ann-lee by alias
```

`answer_check.py`:

```text
verdict: partial missing: ['salary']
GRAPH [unsourced] #1 | Ann -[WORKS_AT]-> Acme
GRAPH #2 | Ann [Person]
GRAPH #3 | Acme [Company]
ok: False unknown: [7]
```

`ontology.py`:

```text
staff size -> definition ['headcount']
firm -> type ['Company']
acme -> entity ['company:acme']
ad -> missing []
spend -> missing []
verdict: partial
```

`text_with_facts.py`:

```text
SOURCE | Ann joined Acme as CTO in 2024.
GRAPH | Ann -[WORKS_AT]-> Acme {title=CTO}
GRAPH | Ann [Person]
GRAPH | Acme [Company]
```

`sync_folder.py`, after a `basic_extraction` warning on stderr:

```text
notes/acme.md added
notes/globex.md added
notes/acme.md updated
notes/globex.md removed
```

`search_and_path.py`:

```text
search: ['company:globex']
path: [('WORKS_AT', 'company:acme'), ('ACQUIRED', 'company:globex')]
```

`namespaces.py`:

```text
team-a: ['Acme']
team-b: ['Globex']
namespaces: [('team-a', 1), ('team-b', 1)]
```

## TypeScript

The TypeScript examples live in [`typescript/examples`](../typescript/examples).
Use Node 22.13 or newer. Run `npm ci` and `npm run build` in `typescript/`
first; `npm ci` takes about 1.6 GB of disk there, since it installs the build
and test tools and every store package the tests use. Then run each one from the
repository root, as the [tutorial](../docs/tutorial/index.md) does.

| Script | What it shows | Run |
|--------|---------------|-----|
| `quickstart.ts` | `insert.facts`, iterate, retrieve, with types. No LLM, no server. Node 22.18 or newer runs a `.ts` file directly. | `node typescript/examples/quickstart.ts` |
| `read-at-time.mjs` | The same as `read_at_time.py`. | `node typescript/examples/read-at-time.mjs` |
| `supersede-fact.mjs` | The same as `supersede_fact.py`. | `node typescript/examples/supersede-fact.mjs` |
| `resolve-entities.mjs` | The same as `resolve_entities.py`. | `node typescript/examples/resolve-entities.mjs` |
| `with-llm.mjs` | The same as `with_llm.py`. Needs `OPENAI_API_KEY`. | `OPENAI_API_KEY=... node typescript/examples/with-llm.mjs` |

Each prints what its Python pair prints.
