# Tutorial

This tutorial builds one small graph step by step: Ann Lee, the companies she
works for, and how those facts change over time. Each step shows the Python
code, the same step in TypeScript, and the output you should see. It uses the
embedded SQLite store in memory, so there is no server to start and no LLM to
configure. Read the [quickstart](../quickstart.md) first if you have not
installed SelfGraph yet.

For Python, install the SDK and open the asyncio REPL, which accepts `await`
at the top level. Paste each step into it in order.

```bash
pip install selfgraph
python -m asyncio
```

For TypeScript, use Node 22.13 or newer. Add each step to the end of
`tutorial.mjs` and run `node tutorial.mjs`. The output under each step is what
that step adds.

```bash
npm install @hydradb/selfgraph
node tutorial.mjs
```

## Open a graph

The schema declares two entity types and a `WORKS_AT` relation that a person
holds at most once (`from.max_count: 1`). With `contradiction="supersede"`, a
new `WORKS_AT` for the same person retires the old one. `resolver="default"`
merges a new mention into a stored entity it matches.

```python
from selfgraph import SelfGraph, SQLiteStore

schema = {
    "entities": [{"name": "Person"}, {"name": "Company"}],
    "relations": [
        {"type": "WORKS_AT", "from": {"types": ["Person"], "max_count": 1}, "to": {"types": ["Company"]}},
    ],
}
graph = SelfGraph(store=SQLiteStore(":memory:"), schema=schema, contradiction="supersede", resolver="default")
```

```ts
import { SelfGraph, SQLiteStore } from "@hydradb/selfgraph";

const schema = {
  entities: [{ name: "Person" }, { name: "Company" }],
  relations: [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 }, to: { types: ["Company"] } }],
};
const graph = new SelfGraph(new SQLiteStore(":memory:"), { schema, contradiction: "supersede", resolver: "default" });
```

This step prints nothing. The store opens on first use.

## Add facts

Insert Ann Lee, known as Annie, and Acme, where she started as a Developer in
January 2024. Each entity id comes from its type and name, so the relation can
name `person:ann-lee` and `company:acme` in the same call.

```python
added = await graph.insert.facts({
    "entities": [
        {"type": "Person", "name": "Ann Lee", "aliases": ["Annie"]},
        {"type": "Company", "name": "Acme"},
    ],
    "relations": [
        {
            "from_entity": "person:ann-lee",
            "type": "WORKS_AT",
            "to_entity": "company:acme",
            "properties": {"role": "Developer"},
            "event_time": "2024-01-01",
        },
    ],
})
for entity in added.entities:
    print(entity.id)
```

```ts
const added = await graph.insert.facts({
  entities: [
    { type: "Person", name: "Ann Lee", aliases: ["Annie"] },
    { type: "Company", name: "Acme" },
  ],
  relations: [
    {
      from_entity: "person:ann-lee",
      type: "WORKS_AT",
      to_entity: "company:acme",
      properties: { role: "Developer" },
      event_time: "2024-01-01",
    },
  ],
});
for (const entity of added.entities) console.log(entity.id);
```

```text
person:ann-lee
company:acme
```

[Inserting reference](../inserting.md) · [Ids](../resources.md#ids)

## Retrieve context

`retrieve` finds the entities a question names and walks the graph around them.
`context` is plain text, ready to pass to a model. A fact stored with no evidence,
like this relation, is marked `[unsourced]`.

```python
result = await graph.retrieve("Where does Ann Lee work?")
print(result.context)
```

```ts
const result = await graph.retrieve("Where does Ann Lee work?");
console.log(result.context);
```

```text
GRAPH | Ann Lee [Person] (aka Annie)
GRAPH [unsourced] | Ann Lee -[WORKS_AT]-> Acme {role=Developer}
GRAPH | Acme [Company]
```

[Retrieval reference](../retrieval.md) · [Context format](../retrieval.md#context-format)

## Read facts at a point in time

Ann's role was recorded as Developer by mistake. Correct it to Engineer.
`as_of` asks for the facts true in June 2024 and sees the correction. Adding
the first version's recording time as `known_at` replays what the graph knew
before the correction.

```python
original = added.relations[0]
updated = await graph.relations.update(original.id, set_properties={"role": "Engineer"})
now = await graph.retrieve("Ann Lee", as_of="2024-06-01")
then = await graph.retrieve("Ann Lee", as_of="2024-06-01", known_at=original.created_at)
print(now.subgraph.relations[0].properties["role"])
print(then.subgraph.relations[0].properties["role"])
```

```ts
const original = added.relations[0];
await graph.relations.update(original.id, { set_properties: { role: "Engineer" } });
const now = await graph.retrieve("Ann Lee", { as_of: "2024-06-01" });
const then = await graph.retrieve("Ann Lee", { as_of: "2024-06-01", known_at: original.created_at });
console.log(now.subgraph.relations[0].properties.role);
console.log(then.subgraph.relations[0].properties.role);
```

```text
Engineer
Developer
```

[Time-aware retrieval reference](../retrieval.md#as-of-a-point-in-time) ·
[As the graph knew it](../retrieval.md#as-the-graph-knew-it)

- [Python file](../../examples/read_at_time.py) · `python examples/read_at_time.py`
- [TypeScript example](../../typescript/examples/read-at-time.mjs) · `node typescript/examples/read-at-time.mjs`

The TypeScript example waits 2 ms before the update. A `known_at` taken from a
`Date` [covers its whole millisecond](../concepts.md), so an update written in
the same millisecond as the first version would show in the `known_at` read.

## Supersede an older fact

Ann moves to Globex in January 2025. Because `WORKS_AT` allows one per
person, the new relation retires the Acme one and the insert reports it with a
`relation_superseded` warning. The current read shows Globex. A read as of
June 2024 still shows Acme.

```python
moved = await graph.insert.facts({
    "entities": [{"type": "Company", "name": "Globex"}],
    "relations": [
        {"from_entity": "person:ann-lee", "type": "WORKS_AT", "to_entity": "company:globex", "event_time": "2025-01-01"},
    ],
})
print(moved.warnings[0].code)
current = await graph.retrieve("Ann Lee")
past = await graph.retrieve("Ann Lee", as_of="2024-06-01")
print(current.subgraph.relations[0].to_entity)
print(past.subgraph.relations[0].to_entity)
```

```ts
const moved = await graph.insert.facts({
  entities: [{ type: "Company", name: "Globex" }],
  relations: [{ from_entity: "person:ann-lee", type: "WORKS_AT", to_entity: "company:globex", event_time: "2025-01-01" }],
});
console.log(moved.warnings[0].code);
const current = await graph.retrieve("Ann Lee");
const past = await graph.retrieve("Ann Lee", { as_of: "2024-06-01" });
console.log(current.subgraph.relations[0].to_entity);
console.log(past.subgraph.relations[0].to_entity);
```

```text
relation_superseded
company:globex
company:acme
```

[Contradictions reference](../schema.md#contradictions)

- [Python file](../../examples/supersede_fact.py) · `python examples/supersede_fact.py`
- [TypeScript example](../../typescript/examples/supersede-fact.mjs) · `node typescript/examples/supersede-fact.mjs`

## Resolve duplicate entities

A later source calls her Annie. Insert that mention without an id, so the
resolver can match it to a stored entity. It matches the alias on Ann Lee, so
Annie merges into `person:ann-lee` and the insert returns the merge record.

```python
mention = await graph.insert.facts({"entities": [{"type": "Person", "name": "Annie"}]})
for merge in mention.merges:
    print(f"{merge.absorbed_id} merged into {merge.survivor_id} by {merge.reason}")
```

```ts
const mention = await graph.insert.facts({ entities: [{ type: "Person", name: "Annie" }] });
for (const merge of mention.merges) {
  console.log(`${merge.absorbed_id} merged into ${merge.survivor_id} by ${merge.reason}`);
}
```

```text
person:annie merged into person:ann-lee by alias
```

[Entity resolution reference](../resolution.md)

- [Python file](../../examples/resolve_entities.py) · `python examples/resolve_entities.py`
- [TypeScript example](../../typescript/examples/resolve-entities.mjs) · `node typescript/examples/resolve-entities.mjs`

## Close the graph

Close the graph to release the store.

```python
await graph.close()
```

```ts
await graph.close();
```

The example files in `examples/` and `typescript/examples/` run each lesson on
its own against the embedded SQLite store. Run them from the repository root
after `pip install -e .` (SQLite needs no extra), or with Node 22.13 or newer
after `npm ci` and `npm run build` in `typescript/`, as the
[examples README](../../examples/README.md#typescript) also does.
