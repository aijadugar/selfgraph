## Ingesting data

```python
text = "Ann works at Acme."
res = await graph.insert.text(text, source_id="doc1", metadata={"url": "..."}, event_time=None)
```

To keep a set of texts in step, such as a folder of notes, `await graph.insert.sync({"notes/a.md": text, ...},
remove_missing=True)` extracts only the sources whose text or extraction settings changed (`force=True`
extracts them all again). Each entry in `result.sources` is
`unchanged`, `added`, `updated`, or `removed`; a removed source's relations and preferences are retired and its decisions
marked reversed as `replace_source` retires them (`source_diff.retired` lists relations only), and nothing is deleted. CLI `selfgraph sync DIR [--watch]`. See `docs/inserting.md`. Pass `chunking="markdown"` to either call to split
markdown on its headings: each chunk keeps its heading path as `section`, and `retrieve()` shows it as a
`SOURCE | [section: ...]` line atop the passage.

For structured facts, skip extraction (no LLM, deterministic):

```python
await graph.insert.facts(
    {
        "entities": [
            {"id": "company:acme", "type": "Company", "name": "Acme"},
            {"type": "Company", "name": "Beta Corp"},
        ],
        "relations": [
            {
                "from_entity": "company:acme",
                "type": "ACQUIRED",
                "to_entity": "company:beta",
                "properties": {"year": 2021},
            },
        ],
        "preferences": [],
        "decisions": [],
    },
    source_id="import-1",
)
```

To keep the text as the source too, pass the same facts to `insert.text(text, source_id=..., facts=...)`:
nothing is extracted, and passages, citations, and `replace_source` work as they do for extracted text.
Relation evidence that names no `source_id` cites the call's `source_id`, in `insert.text` and `insert.facts`.

`await graph.export_facts()` (CLI `selfgraph export facts [FILE]`) returns the namespace's current entities,
relations (with evidence and `certifications`), preferences, and decisions in this shape, each list ordered by
id. Inserting it into an empty namespace, with `placeholders=True` when it names placeholders, and exporting
again gives the same JSON.

No passages are created, so retrieval over these facts is relationships-only. Unknown keys in facts, schema,
`instructions`, or `prompts` raise `ValidationError` naming the closest valid key (`unknown key 'entites' in
facts; did you mean 'entities'?`).

Every entity a relation, preference, or decision names must be in the facts or the graph, or the batch fails
with `relation endpoint not found`. When another source will describe it later, pass `placeholders=True` to
`insert.facts` (CLI `insert facts --placeholders`, MCP insert_facts with `placeholders`; the text inserts do not
take it): each missing reference is stored as an entity with `placeholder: true`,
typed and named from its id (`person:jane-doe` is `person` / `jane doe`), and reported as a
`placeholder_created` warning. Inserting an entity with that id later fills it in and keeps its relations.
`entities.list(placeholder=True)` and the `unresolved_placeholder` readiness lint show what is still
unresolved.

Id rules:

- An omitted entity id is `type:canonical-name` (`entity_id(type, name)` computes it; organization-like types
drop `The` and suffixes like `Inc`). Relation ids are hashes (`relation_id(from, type, to)`).
- An explicit entity id is lowercased with whitespace runs hyphenated (`Person:Jane Doe` is
`person:jane-doe`), keeps punctuation, must be `type:name` with both parts non-empty, and must carry the
entity's type as its prefix (`id 'company:x' does not match type 'Person'`). With a schema, an alias-form
prefix (`org:acme` for alias `org` of `Company`) is rewritten to the canonical id.
- An explicit id is never re-derived from the name, so `person:jane` named `Jane Doe` and a later `Jane Doe`
without an id are two entities unless a resolver merges them. Pass explicit ids when you need to reference a
fact later, such as in decision `steps`.
- Entity types may contain only letters, digits, spaces, `_`, `-`, and `.`. Property keys cannot be empty or
whitespace. Aliases are trimmed, and a blank alias or one equal to the entity's name (ignoring case) is
dropped.

## Schema (optional)

A `schema` on the graph or on one insert declares the entity and relation types you expect. It is SDK-only
(nothing is written to the backend), guides `insert.text` extraction, and validates every write, including
entity and relation `create` and `update` and so the CLI and MCP tools.

```python
from selfgraph import Schema

schema = Schema(
    entities=[
        {"name": "Person", "aliases": ["user"], "properties": [{"name": "age", "type": "integer", "required": True}]},
        {"name": "Manager", "parent": "Person"},
        {"name": "Company", "aliases": ["org"]},
    ],
    relations=[{"type": "WORKS_AT", "from": {"types": ["Person"], "max_count": 1}, "to": {"types": ["Company"]}}],
)
facts = {"entities": [{"type": "user", "name": "Ann"}, {"type": "org", "name": "Acme"}]}
res = await graph.insert.facts(facts, schema=schema)
for w in res.warnings:
    print(w.code, w.message)
```

`schema_mode` is `"warn"` (default: violations go to `res.warnings`, or for `create` and `update` to the
`selfgraph` logger, and the write proceeds), `"strict"` (a violation raises `ValidationError` before writing,
except that `insert.text` drops each off-schema extracted item with a `dropped_off_schema` warning; strict
needs a schema), or `"off"`. A per-insert `schema` or `schema_mode` overrides the graph's. Type and relation
aliases are rewritten to the canonical name before ids are derived, and a child type inherits its `parent`'s
properties and satisfies its endpoints.

`max_count` is also checked against the stored graph as a contradiction: `contradiction="warn"` (default)
keeps both with a `contradiction` warning, `"supersede"` retires the oldest current relations (by
`event_time`, else write time) until the cap holds, and `"off"` skips the check. Set it on the graph or per
`insert.text`, `insert.facts`, or `relations.create`. A retired relation has `is_current=False`,
`invalidated_at`, and `invalidated_by`; `relations.get` returns `None` for it and `relations.list` hides it
unless `include_invalidated=True`; creating it again reasserts it (ranking details in `docs/schema.md`).

`await graph.suggest_schema(extend=False, min_count=1, counts=False)` (CLI `selfgraph schema suggest`)
drafts a schema from the stored entity types, their properties with inferred types and `required` flags, and
each relation type's endpoint types, leaving out placeholders. `extend=True` returns only what the graph
schema does not declare yet. `counts=True` returns that schema as `draft` beside `counts` of the stored items
behind each type, property, and endpoint type.

## Entity resolution (optional)

`resolver` on the graph or one insert folds a new entity into an existing one that names the same thing.
`"exact"` (default) merges nothing beyond derived ids; `"default"` merges on an id match, a shared external
id, or a case-folded name or alias match; `"fuzzy"` adds same-type names at 0.92 similarity or above, guarded
so differing numbers, initials, or generational suffixes never merge; `"llm"` (needs `llm=`) also asks the LLM
about names in `[0.8, 0.92)`. Only entities without an explicit `id` whose derived id is not stored are
candidates, and each is offered only entities of compatible types (schema `parent` counts). The survivor keeps
its id, name, type, and values; the absorbed entity adds aliases and fills missing external ids and
properties.

```python
res = await graph.insert.facts(facts, resolver="default")
res.merges
await graph.entities.merges("company:acme")
await graph.entities.unmerge(res.merges[0].id)
await graph.entities.merge("company:acme", "company:acme-widgets")
```

See `docs/resolution.md`.

## Entities

```python
e = await graph.entities.create(
    "Acme", "Company", aliases=["Acme Inc"], external_ids={"crunchbase": "acme"}, properties={"stage": "seed"}
)
await graph.entities.get("company:acme")
await graph.entities.list(type="Company", name=None, limit=50, cursor=None)
await graph.entities.find("acme inc", type="Company", fuzzy=False, limit=10)
await graph.entities.update("company:acme", properties={"stage": "series-a"})
await graph.entities.update_many([{"id": "company:acme", "name": "Acme Inc"}])
await graph.entities.delete("company:acme")
await graph.entities.delete_many(["company:acme", "person:jane"])
```

`create` takes `name` then `type` and raises `ConflictError` for an existing id. `update` merges properties,
aliases, and external ids (`remove_properties`, `remove_aliases` drop entries); it cannot change the type,
which is part of the id. `find` returns the entities a name or alias could mean, ignoring case, by the rules
resolution merges with; `fuzzy` adds names at 0.92 similarity or above; `find(external_id={"crm": "42"})`
matches one external id exactly instead. Use it to get an id from a name or another system's id. CLI:
`selfgraph entity find NAME`; MCP: `find_entities`. `delete` cascades to the entity's relations, preferences,
evidence, and the decision traces that reference it; a decision that only lists it as an alternative drops
that alternative.

## Relations (versioned)

```python
r = await graph.relations.create("person:jane", "WORKS_AT", "company:acme", properties={"title": "CEO"})
await graph.relations.get(r.id)
await graph.relations.list(from_entity="person:jane", type=None, to_entity=None)
await graph.relations.list(certified=False)
await graph.relations.update(r.id, set_properties={"title": "Chair"})
await graph.relations.update_many([{"id": r.id, "set_properties": {"title": "Chair"}}])
await graph.relations.versions(r.id)
await graph.relations.delete(r.id)
await graph.relations.delete_many([r.id])
```

`update` makes a new revision. Endpoints and type are immutable; create a new relation to change them.

## Preferences (agent memory)

```python
p = await graph.preferences.create("person:jane", "database", "company:acme", stance="preference", strength=0.9)
await graph.preferences.list("person:jane", key=None, stance=None)
await graph.preferences.update(p.id, strength=1.0)
await graph.preferences.update(p.id, clear=["strength", "about_entity"])
await graph.preferences.delete(p.id)
```

`create` takes `subject_entity`, `key`, then `value_entity` (an existing entity). `stance` is `"preference"`
or `"disinterest"`. In `update`, `None` keeps a field; `clear` removes `strength`, `about_entity`, or
`event_time`.

## Decision traces

```python
r1 = await graph.relations.create("person:jane", "EVALUATED", "company:acme")
r2 = await graph.relations.create("person:jane", "EVALUATED", "company:other")
await graph.decisions.create(
    "Pick the database",
    steps=[r1.id, r2.id],
    actor_entity="person:jane",
    outcome_entity="company:acme",
    alternative_entities=["company:other"],
    rationale="Needs temporal history.",
    id="decision:db",
)
await graph.decisions.list(actor_entity="person:jane", status=None)
await graph.decisions.update("decision:db", status="reversed")
await graph.decisions.delete("decision:db")
```

In `update`, an explicit `None` clears `actor_entity`, `summary`, `rationale`, `outcome_entity`, or
`event_time`, and so does naming it in `clear`, which also empties `alternative_entities` or `steps`.
