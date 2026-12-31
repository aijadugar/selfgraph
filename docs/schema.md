# Schema

A schema describes the entity and relation types you expect. It is
optional.

Over MCP: `get_schema` with the [`write` tools](mcp.md#tool-profiles), `suggest_schema`
and `draft_schema_from_tables` with `admin`. In a shell: `selfgraph schema`.

It does two things:

- Its catalogs go into the LLM prompt, so `insert.text` prefers your types.
- Every write is checked against it: `insert.text`, `insert.facts`, entity and
  relation `create` and `update`, `entities.retype`, and
  `maintenance.migrate_attributes`, from the library, CLI, or MCP.

By default it only reports violations.

The schema is stored per namespace. The first write of a graph opened with a
schema stores it, and a graph opened without one loads the namespace's stored
schema when it first touches the store, so every client on the namespace, such
as the MCP server next to an SDK app, applies the same aliases and `max_count`
rules. A graph opened with a schema that differs from the stored one logs a
warning, uses the schema it was given, and replaces the stored one on its next
write, unless the stored one has a higher `version` (see
[Schema versions](#schema-versions)). Reads store nothing. `graph.schema` reports the stored schema once the
graph has touched the store, which `initialize()` and `async with` do.

The schema defines types; stored items only name them. `EntityType` and
`RelationType` are schema definitions, while `Entity.type` and `Relation.type`
are the plain type names on stored items, such as `"Person"` or `"WORKS_AT"`.
Without a schema, any name is accepted.

## Schema versions

`version` is optional. When the schema passed and the stored one both have a
`version` made of dot-separated digits, such as `"2"` or `"1.4.0"`, they are
compared part by part as numbers, with a missing part counting as zero. A write
from a graph whose schema has a lower version than the stored one raises
`ValidationError` with code [`schema_outdated`](errors.md#schema_outdated) and
writes nothing, so a process still running an older schema cannot roll the
namespace back. Opening such a graph logs a warning that names both versions
and says its writes fail with `schema_outdated`. Any other `version`, or none, is not compared, and the schema
passed replaces the stored one as above.

The warning names what differs, as in `namespace 'default' stores a different
schema (version '1' -> '2'; entity type 'Person': properties added ['email'])`.

### Changing a schema that already has data

Stored items are not checked again when the schema changes, so items written
under the old schema can break the new one.

1. Raise `version`, so a process still on the old schema cannot store it back.
2. Find the items that no longer fit: `graph.readiness()` lists them under
   `lint` by code, such as `type_off_schema`, `missing_required_property`, and
   `undeclared_property` (see [readiness](trust.md#readiness)).
3. Fix them: [`maintenance.rename_type`](maintenance.md#rename_type) moves
   entities or relations to a new type name, and
   [`maintenance.migrate_attributes`](maintenance.md#migrate_attributes)
   renames, drops, or defaults a property on the entities of a type.
4. Switch to `schema_mode="strict"` once `readiness()` lists nothing.

## Generating typed models

Run `selfgraph schema codegen schema.json > graph_models.py` with the Python
CLI, or `selfgraph schema codegen schema.json > graph-models.ts` with the
TypeScript CLI. Pass `-` to read schema JSON from stdin, so
`selfgraph schema | selfgraph schema codegen - > graph_models.py` generates
models from the schema stored in the namespace. Code generation
also works from the SDK via `selfgraph.schema_codegen.generate_schema_types`
in Python or `generateSchemaTypes` in TypeScript.

Each entity or relation has a model and a corresponding property type.
Properties include inherited declarations. Required keys need a non-null
value, and date and time properties use ISO 8601 strings. The generated
identifiers use letters and digits from the schema type names, with numeric
suffixes for collisions. A name with no ASCII letter or digit is named by its
code points, so `人` becomes `TypeU4EBA` wherever it sits in the schema. The
helpers use the stored type name and the original property keys.

Each entity type also gets an ID type, such as `PersonId`, that a subtype's ID
type extends. Relation helpers take the ID types of their endpoint types, so a
type checker flags swapped endpoints and accepts a `Manager` ID where a
`Person` ID is expected. An endpoint with no types takes any string.

The file starts with a comment naming the SelfGraph version and a digest of
the schema it came from. `selfgraph schema codegen schema.json --check
graph_models.py` prints nothing when the file is what codegen writes for that
schema and version, and fails with `invalid_argument` otherwise, so CI can
catch a stale file.

This example uses a schema that declares `Person` with a required integer `age`.

```python
from graph_models import Person

created = await Person.create(graph, "Ada", {"age": 42})
person = await Person.get(graph, created.id)
if person is not None:
    age: int = person.properties["age"]
```

```typescript
import { Person } from "./graph-models.js";

const created = await Person.create(graph, "Ada", { age: 42 });
const person = await Person.get(graph, created.id);
const age = person?.properties.age;
```

Use the same schema to configure the graph and generate its models. Relation
helpers take the source ID, destination ID, and properties. The properties
argument is optional when the type requires none. The generated `create` and
`get` return the model: the ID, type, name or endpoints, and typed properties.
`get` returns null (`None` in Python) for a missing record or a different type.
Invalid properties raise `schema_violation` through these helpers even when the
graph uses warning mode, and `create` also refuses a property the type does not
declare. Regenerate the module when the schema changes.

## Defining one

Pass a `Schema`, or a dictionary with the same shape, to the graph or to one
insert. When writing a schema by hand, use objects in both lists. Each entry
in `entities` needs a `name`, such as `{"name": "Company"}`. Each entry in
`relations` needs a `type`, such as `{"type": "WORKS_AT"}`. A bare string
such as `"Company"` fails validation. The [naming glossary](naming.md) lists
the keys for each surface.

```json
{
    "entities": [
        {"name": "Person", "aliases": ["user"],
         "properties": [{"name": "age", "type": "integer", "required": true}]},
        {"name": "Manager", "parent": "Person"},
        {"name": "Company", "aliases": ["org"], "synonyms": ["employer"]}
    ],
    "relations": [
        {"type": "WORKS_AT", "aliases": ["employed by"],
         "from": {"types": ["Person"], "max_count": 1},
         "to": {"types": ["Company"], "min_count": 1}}
    ]
}
```

`graph.schema` returns the graph-level schema, or `None`.

**Properties.** Property types are `string`, `integer`, `float`, `boolean`,
`datetime`, or `json`. A property without a `type` is a `string`. A `datetime` is ISO 8601 text, parsed like the CLI time
flags but without the relative form, so `2021` and `2021-03` are valid too.

**Property rules.** A property can limit its values. A value of the right type
that breaks a rule gives a `property_rule_violation`.

| Key | On | A value must |
|-----|----|--------------|
| `enum` | `string` | be one of the listed strings, case included |
| `minimum`, `maximum` | `integer`, `float` | be at least, or at most, this number |
| `pattern` | `string` | match the pattern from start to end |

```json
{"name": "Order", "properties": [
    {"name": "status", "enum": ["open", "shipped"]},
    {"name": "quantity", "type": "integer", "minimum": 1, "maximum": 100},
    {"name": "sku", "pattern": "[A-Z]{3}-\\d+"}
]}
```

A pattern is a small part of regular expressions that both SDKs read the same
way: plain characters, `.` (any character, line breaks included), `\d` (`0` to
`9`), `\w` (ASCII letters, digits, and `_`), classes such as `[A-Z_]` and
`[^@]`, and the repeats `*`, `+`, `?`, `{n}`, `{n,}`, and `{n,m}`. Put `\`
before a special character to match it, and before a `-` inside a class. Groups,
`|`, `^`, and `$` are rejected. A pattern has at most 100 parts, each one character,
escape, or class with its repeat, and a value over 10,000 characters never
matches, so a check cannot hold up a write.

**Closed types.** By default a property the type does not declare is stored
without a warning. Set `"closed": true` on an entity or relation type to report
each such property as an `undeclared_property` violation, a warning in `warn`
mode and an error in `strict` mode. Properties a parent type declares count as
declared, and a child of a closed type is closed too.

```json
{"name": "Person", "closed": true, "properties": [{"name": "age", "type": "integer"}]}
```

With this type, an entity `Person` with the property `agee` gives
`entity person:ann property 'agee' is not declared`.

The extraction prompt lists the rules of relation properties. The extractor
returns no entity properties, so entity rules check what you write yourself.

**Parents.** An entity type may name a `parent`. A child inherits its parent's
properties, including required ones. A child may declare an inherited property
again, for example to make it required, but only with the same `type`. It keeps
each rule it does not set again. Endpoint checks follow the parent chain, so
a `Manager` satisfies an endpoint that wants a `Person`. The entity type filters of `entities.list`,
`entities.iterate`, `entities.find`, and `search` follow it too, so `type="Person"` also returns managers.

**Type aliases.** A type alias is rewritten to the schema name before the ID
is derived. This applies on insert and in `entities.create` and
`relations.create`.

- An entity typed `org` is stored as `Company` with a `company:` id.
- A relation typed `works for`, an alias of `WORKS_AT`, is stored as
  `WORKS_AT`.
- References in the same insert may use `org:acme` or `company:acme`. An
  explicit ID using a type alias is rewritten the same way. See [IDs](resources.md#ids).
- Later calls find it by either ID too: `entities.get("org:acme")`,
  `relations.create`, and insert references read `company:acme`, unless the
  graph holds an entity stored as `org:acme`, such as one written before the alias.
- Entity types match names and aliases ignoring case, and an exact match wins, so
  `person` becomes `Person`. Relation types match after UPPER_SNAKE
  normalization.
- The extraction prompt lists type aliases for entity types.
- A relation type filter (`relations.list`, `neighbors`, `find_path`, and
  `relation_types` in `maintenance.prune`) given a type or an alias matches the
  type and every alias of it. Relations stored under a type that a later schema
  made an alias, such as `WORKS_FOR` before `WORKS_AT` listed it, still match.

**Ontology synonyms.** Add `synonyms` to a schema type or definition to match
question terms such as `employer` to `Company`. See [retrieval seeds](retrieval.md#seeding-tiers).

**Endpoints.** A schema relation names its endpoints `from` and `to`. A stored
relation uses `from_entity` and `to_entity`. In Python the field is `from_`, so
serialize with `schema.model_dump(by_alias=True)` (or
`model_dump_json(by_alias=True)`) to get the `from` key. Both SDKs accept the Python spelling `from_`
when reading schema dictionaries.

The `types` of an endpoint name entity types the same way entities do: by name or alias,
ignoring case, with the parent chain followed. An entity typed `Company` matches an
endpoint that lists `org`, where `org` is an alias of `Company`.

### Invalid schemas

An unknown key is rejected ([Unknown keys](inserting.md#unknown-keys)). Names
from other tools, such as `node_types` or `edges`, suggest `entities` or
`relations`.

An inconsistent schema raises `ValidationError` (`invalid schema: ...`) naming the
first problem by its path:

| Problem | Message |
|---------|---------|
| Two entity types with the same name, ignoring case | `entities[1].name: duplicate entity type 'Person'` |
| An entity or relation type alias that is blank | `entities[0].aliases[0]: must be a non-empty string, got ''` |
| An entity type alias that is another type's name or alias, ignoring case | `entities[1].aliases[0]: 'Person' is already a name or alias of entity type 'Person'` |
| An entity type synonym that is another type's name, alias, or synonym, ignoring case | `entities[1].synonyms[0]: 'Law' is already a name, alias, or synonym of entity type 'Statute'` |
| A relation type alias that names another relation after normalization | `relations[1].aliases[0]: 'works at' is already a name or alias of relation type 'WORKS_AT'` |
| A `parent` that is no entity type name or alias | `entities[1].parent: unknown type 'X'` |
| A `parent` chain that loops back | `entities[0].parent: parent cycle 'A' -> 'B' -> 'A'` |
| Two properties with the same name on one entity or relation type | `entities[0].properties[1].name: duplicate property 'age'` |
| A property declared with another type than its parent type gives it | `entities[1].properties[0].type: property 'age' is 'string' in parent type 'Person', got 'integer'` |
| An `enum` with no values | `entities[0].properties[0].enum: must list at least one value` |
| A rule on a property type it does not apply to | `entities[0].properties[0].minimum: needs a property of type 'integer' or 'float', got 'string'` |
| A `minimum` above the `maximum`, inherited ones included | `entities[0].properties[0]: minimum 5 is greater than maximum 1` |
| A `minimum` or `maximum` beyond 2^53 - 1 either way | `entities[0].properties[0].maximum: must be <= 9007199254740991` |
| A `pattern` with other syntax | `entities[0].properties[0].pattern: unsupported pattern '^a$'; it matches the whole value and takes ...` |
| An endpoint type that is no entity type name or alias, in a schema with entities | `relations[0].to.types[1]: unknown type 'B'` |
| Two relation types equal after normalization | `relations[1].type: duplicate relation type 'works at'` |
| `max_count` below 1 | `relations[0].from.max_count: must be >= 1` |
| `min_count` below 0 | `relations[0].to.min_count: must be >= 0` |
| `min_count` above `max_count` | `relations[0].from.min_count: min_count 2 is greater than max_count 1` |
| A `min_count` or `max_count` with a fractional part (`2.0` is read as `2`) | `relations[0].from.max_count: expected integer` |
| A `min_count` or `max_count` that is not a number, such as `true` or `"1"` | `relations[0].from.max_count: expected number` |
| A `min_count` or `max_count` above 2^53 - 1, the largest integer JavaScript holds exactly | `relations[0].from.max_count: must be <= 9007199254740991` |
| A `min_count` or `max_count` below -(2^53 - 1) | `relations[0].from.max_count: must be >= -9007199254740991` |

A count outside that range is listed together with the first problem above, if any, one per line, as in
`invalid schema:\n  relations[0].from.max_count: must be >= -9007199254740991\n  relations[0].from.max_count: must be >= 1`.

Constructing `Schema(...)` or `Extraction(...)` directly raises the same
`ValidationError`, never a raw pydantic error.

## Modes

```python
schema = {"entities": [{"name": "Person"}, {"name": "Company"}]}
facts = {"entities": [{"type": "Person", "name": "Ann"}, {"type": "Robot", "name": "R2"}]}
result = await graph.insert.facts(facts, schema=schema)
for w in result.warnings:
    print(w.code, w.message)

await graph.insert.facts(facts, schema=schema, schema_mode="strict")
```

Set `schema_mode` on the graph or on one insert. A per-insert `schema` or
`schema_mode` overrides the graph's. Entity and relation `create` and `update`
use the graph-level schema and mode.

| Mode | Effect |
|------|--------|
| `warn` (default) | The write proceeds. An insert adds each violation to `result.warnings`. `create` and `update` return each one in `warnings` on the record they return, and log it at WARNING on the `selfgraph` logger as `schema warning [<code>]: <message>` (TypeScript writes `selfgraph: schema warning [<code>]: <message>` to stderr). |
| `strict` | Any violation raises `ValidationError` with code `schema_violation` before anything is written. Its `violations` lists each one as `{code, message, item, property, value}`, where `item` is the entity or relation id and `value` is what the item has, such as the property value or the unknown type. `strict` uses the schema passed or, without one, the namespace's stored schema. With neither, the first call that touches the store, other than an `import_snapshot` whose snapshot carries a schema, raises `ValidationError` with code `schema_required` (CLI exit code 2; an MCP tool call returns it). |
| `off` | No schema checks run, cardinality included. The extraction catalog is still used. [Contradiction](#contradictions) checks still run under their own option. |

How checks are applied:

- Cardinality counts distinct relation ids. Repeating a relation in one insert
  counts it once; different explicit relation ids count separately, even when
  their endpoints and type match.
- An insert checks each entity and relation after entity resolution and after
  merging its properties with what is already stored and other entries in the
  same batch, so restating or extending a stored item does not require
  repeating its required properties.
- An `update` is checked on the state it would produce. Only violations it
  introduces count. A violation the stored record already had, say from before
  the schema was set, neither raises nor is logged again.
- Endpoint types are checked against entities in the same insert and in the
  graph. When a relation type lists endpoint types, any other type is a
  violation.
- Schema checks run before existence checks. A strict `create` that breaks the
  schema reports the violation, not `ConflictError`.

**Strict mode and `insert.text`.** `insert.facts` raises on any violation.
`insert.text` instead drops each extracted item that breaks the schema, and
anything referencing it, with a `dropped_off_schema` warning, and writes the
rest. A cardinality violation still raises. The regex fallback types every entity
`Thing` and every relation `RELATED_TO`. Unless the schema declares both, a strict
`insert.text` without an LLM or spaCy drops everything and returns an empty
result full of `dropped_off_schema` warnings.

### Which option controls which warning

`schema_mode` owns the schema checks and `min_count`. `contradiction` owns
`max_count`. They are independent.

| Warning | `schema_mode` | `contradiction` |
|---------|---------------|-----------------|
| `unknown_entity_type`, `unknown_relation_type`, `endpoint_type_violation`, `missing_required_property`, `property_type_mismatch`, `property_rule_violation`, `undeclared_property`, `dropped_off_schema` | `off` skips, `warn` reports, `strict` raises (`insert.text` drops) | no effect |
| `cardinality_violation` below `min_count` | `off` skips, `warn` reports, `strict` raises | no effect |
| Over `max_count`, within one insert or against the graph (`contradiction`, `contradiction_out_of_order`, `relation_superseded`) | no effect, except that `strict` turns a `warn` conflict, and an in-insert `supersede` conflict, into a `ValidationError` with nothing written | `off` skips every `max_count` check, `warn` reports, `supersede` retires the older relation |

## Warning codes

| Code | Raised when |
|------|-------------|
| `unknown_entity_type` | An entity's type is not in the schema, and the schema lists at least one entity type. The message names the closest declared type, if one is close, as in `; did you mean 'Person'?`. |
| `missing_required_property` | A required property is absent or `None` (`null`). |
| `property_type_mismatch` | A property value does not match its declared type. |
| `property_rule_violation` | A property value breaks its `enum`, `minimum`, `maximum`, or `pattern`. |
| `undeclared_property` | A type marked `closed` does not declare a property, its parents included. |
| `unknown_relation_type` | A relation's type is not in the schema, and the schema lists at least one relation type. The message names the closest declared type, as for entities. |
| `endpoint_type_violation` | A relation endpoint is not one of the allowed types. |
| `cardinality_violation` | An entity that is an endpoint of at least one relation of that type in this insert has fewer than `min_count` such relations in the insert. Over `max_count` is a [contradiction](#contradictions); in strict mode it raises as a cardinality violation unless `contradiction` is `off`. |
| `contradiction`, `contradiction_out_of_order` | A relation breaks `max_count` across the graph or within one insert. `contradiction` also reports opposite preference stances a [merge](resolution.md#merging-stored-entities-by-hand) left current. See [Contradictions](#contradictions). |
| `relation_superseded` | In `supersede` mode, a newer relation retired this one. The message names both ids. |
| `relation_reasserted` | `relations.create` recreated a relation a contradiction retired, as its next revision. Logged on the `selfgraph` logger. |
| `dropped_off_schema` | In strict mode, `insert.text` dropped an extracted item that breaks the schema or references a dropped one. |
| `entity_merged` | Entity resolution folded an entity into another. See [Entity resolution](resolution.md). |
| `outcome_in_alternatives` | A decision listed its outcome among its alternatives, so that alternative was dropped. |
| `merge_self_loop` | A merge would have joined both ends of a relation, so the relation was dropped. Unmerging restores it. |
| `stored_kept` | A stored record kept its values over an insert's: a source stated others for a [decision written by hand](resources.md#decisions), the record changed after the [facts were exported](exports.md#export-as-facts), or the `core` [tool profile](mcp.md#tool-profiles) cannot change a stored decision. |
| `certified_kept` | A [certified](trust.md#certification) relation stayed current where a contradiction or a replaced source would have retired it. |
| `certified_dropped` | A write, an insert or `relations.update`, changed a certified relation, so its new revision is not certified. |
| `certified_deleted` | A relation or entity delete removed a certified relation. Returned in the delete result. |
| `fact_retired_by_source` | A [replaced source](inserting.md#replacing-a-source) no longer states a relation, preference, or decision, so it was retired (a decision is marked reversed). |
| `placeholder_created` | With `placeholders`, a reference named an entity the graph did not hold, so a placeholder was stored for it. See [References to entities not yet inserted](inserting.md#references-to-entities-not-yet-inserted). |
| `rows_folded` | Differing entity or relation rows in one `insert.facts` call share an id, so they were stored as one. `insert.text` reports it when extracted rows give one relation two `event_time` values or two values for one property. |

Cardinality is counted per insert call, over that batch's relations only. So:

- a single `create` or `update` skips it;
- an entity with no relation of that type in the batch is never flagged;
- `min_count: 1` never fires.

An empty schema reports nothing.

## Contradictions

`max_count` is also checked against the whole graph. Say `WORKS_AT` has
`from.max_count` 1 and `person:ann WORKS_AT company:acme` is current. Writing
`person:ann WORKS_AT company:globex` is then a contradiction.

- `from.max_count` caps the relations of a type leaving one entity.
- `to.max_count` caps those arriving at one entity.
- Relation type aliases count toward their canonical type.
- Conflicts within one insert are resolved in input order.
- Relations with the same effective time rank by when they were written: a
  later write wins, and within one insert the later input wins. A repeated
  relation in one insert counts at its last position. Restating a stored
  relation unchanged does not write it again, so replays keep the same current
  relation. Any new revision counts as a later write, a metadata-only
  `relations.update` included. Input order is not stored, so two relations
  from one earlier insert that are both still current, under a `max_count`
  above 1 or a mode other than `supersede`, tie on relation id when a later
  `supersede` write must retire one of them.
- Conflicts key on entity ids. `Acme Corp` and `Acme Inc` share `company:acme`.
  A `Manager` `Ann` beside a `Person` `Ann` is a different entity unless a
  resolver merges them.

The `contradiction` option decides what happens:

| Mode | Effect |
|------|--------|
| `warn` (default) | Both relations stay current. A `contradiction` warning names the conflicting ids, and `retrieve` marks both `[conflict]` (see [conflicting facts](retrieval.md#conflicting-facts)). |
| `supersede` | The newer facts win. After the write, every current relation at that endpoint, including the ones just written, is ranked. All but the newest `max_count` are retired, each with one warning. |
| `llm` | `supersede`, plus an LLM judges relations no `max_count` covers. Needs `llm=`. See [LLM-judged contradictions](#llm-judged-contradictions). |
| `off` | No `max_count` check at all, within one insert or against the graph, and no warning. |

`schema_mode="off"` does not stop these checks. `contradiction="off"` does (see
[which option controls which warning](#which-option-controls-which-warning)).

Deleting a relation at a `max_count` endpoint
[settles](concepts.md#time-and-changing-facts) that endpoint again, as
`supersede` would have without it. Only relations still stated can come back.
A withdrawn relation still counts for `as_of` until its last source withdrew it
or a remaining rival displaced it, whichever came first. An older relation it
displaced can come back from that point. Deleting a relation leaves what the
LLM judge retired for it as it is (see
[updating and deleting](resources.md#updating-and-deleting)).

A source that stops stating a relation, through `replace_source`, `sync`, or the
code index, settles its endpoints the same way. Only a relation still stated
comes back: by the new text, another source, or hand, or with no evidence (see
[replacing a source](inserting.md#replacing-a-source)). A relation the
[LLM judge](#llm-judged-contradictions) retired for the one no longer stated
comes back too, under `supersede` and `llm`. The judge is not asked again.

Moving a relation to another `event_time` settles its endpoints again the same
way, under `supersede` and `llm`. That covers `relations.update` with a new
`event_time` and an insert that restates a stored relation with a different
one. A relation the moved one retired comes back when fewer than `max_count`
newer facts remain at every endpoint that caps it, and the moved relation is
retired when it is now the older fact. `relations.update` then returns it
retired. A move to a later `event_time` keeps the relations the moved one
retired as they were: its earlier revision stays valid until the new time (see
[as of a point in time](retrieval.md#as-of-a-point-in-time)), so it displaced
them from the same time. The other modes leave the endpoint as it is.

```python
from selfgraph import SelfGraph, SQLiteStore

store = SQLiteStore("graph.sqlite")
graph = SelfGraph(store, schema=schema, contradiction="supersede")
await graph.insert.facts(facts, contradiction="warn")    # per insert
await graph.relations.create("person:ann", "WORKS_AT", "company:globex", contradiction="off")
```

### Facts that change

With `from.max_count: 1` on `WORKS_AT` and `supersede`, a person has one current
employer. The older relation is retired, keeps its history, and records what
replaced it:

```python
import asyncio

from selfgraph import SelfGraph, SQLiteStore

schema = {
    "relations": [
        {"type": "WORKS_AT", "from": {"types": ["Person"], "max_count": 1}, "to": {"types": ["Company"]}},
    ],
}


async def main() -> None:
    async with SelfGraph(store=SQLiteStore(":memory:"), schema=schema, contradiction="supersede") as graph:
        await graph.entities.create("Ann", "Person")
        await graph.entities.create("Acme", "Company")
        await graph.entities.create("Globex", "Company")
        await graph.relations.create("person:ann", "WORKS_AT", "company:acme", event_time="2020-01-01")
        await graph.relations.create("person:ann", "WORKS_AT", "company:globex", event_time="2022-01-01")

        now = await graph.retrieve("where does Ann work")
        then = await graph.retrieve("where does Ann work", as_of="2021-06-01")
        print(now.subgraph.relations[0].to_entity)  # company:globex
        print(then.subgraph.relations[0].to_entity)  # company:acme


asyncio.run(main())
```

[`graph.diff`](diffs.md) shows what changed between two times.

### LLM-judged contradictions

`contradiction="llm"` needs no schema. After a write, each new relation is
compared with its rivals, and the LLM is asked which rivals can no longer be
true. Those are retired exactly as `supersede` retires a relation, with a
`relation_superseded` warning and `invalidated_by` set to the new relation. A
[certified](trust.md#certification) rival is never retired: it gets a
`certified_kept` warning instead.

```python
from selfgraph import LLMConfig

llm = LLMConfig(provider="anthropic", model="claude-sonnet-5-5")
graph = SelfGraph(store, llm=llm, contradiction="llm")
await graph.relations.create("person:ann", "WORKS_AT", "company:acme", event_time="2020-01-01")
await graph.relations.create("person:ann", "WORKS_AT", "company:globex", event_time="2022-01-01")
# WORKS_AT Acme is retired if the LLM judges the two cannot both hold
```

A rival of a new relation is a current relation that:

- has the same source entity, and either the same type with another destination
  (`WORKS_AT Acme` against `WORKS_AT Globex`) or the same destination with
  another type (`LIKES Acme` against `DISLIKES Acme`);
- took effect no later than the new relation; and
- was not written by the same insert.

What bounds the cost:

- One LLM call per new relation that has a rival. A relation with none costs
  nothing.
- A relation type with a `max_count` is settled by that rule and never sent.
- Only relations this write created or changed are judged, so re-inserting the
  same facts asks nothing.
- At most 20 rivals are listed per call, lowest id first.

Each fact is sent to the LLM as one numbered line. Line breaks and control
characters in names, types, and property keys or values are escaped there, so
stored text cannot add a numbered fact to the prompt.

The LLM can decide differently on a rerun. Use `max_count` where the rule is
known, and keep `llm` for what a schema cannot state.

The judge runs before anything is written. If its LLM call fails, such as a
provider outage, a refused connection, or a timeout, the write raises an
`ExtractionError` with code [`extraction_failed`](errors.md#extraction_failed)
and the message `LLM contradiction judge failed: <reason>`, and nothing is
written. A key or model error keeps its own code, such as `llm_auth_failed`. A
malformed verdict raises `invalid_llm_output`.

### Ranking and retirement

Facts are ranked by effective time (`event_time`, else when the version was
written), and ties are broken by the relation's id, so the order is the same
every time the same facts are reasserted. So a `create` without `event_time`
takes effect now, and replaying the same facts keeps the same relation current
instead of flipping it. A fact with a future `event_time` ranks by that time
too: it retires the older relation from then on, and a fact written today after
it lands before it as history. Reads without `as_of` show the relation valid now
until the scheduled time (see [Scheduled facts](retrieval.md#scheduled-facts)).

A retired relation keeps its revision and gains four fields:

| Field | Value |
|-------|-------|
| `is_current` | `False` |
| `invalidated_by` | The fact that displaced it in time order: the `max_count`-th newer fact at that endpoint, retired history included. With `max_count` 1, that is the next newer one. |
| `invalidated_at` | That fact's effective time. If newer facts were moved to a later `event_time`, it is the earliest time by which `max_count` newer facts had all taken effect, counting a moved fact from when its earlier revision took effect, as long as that is at or after the retired relation took effect. |
| `invalidated_known_at` | When the retirement was written. A [`known_at`](retrieval.md#as-the-graph-knew-it) read before it shows the relation as current. |

Example: with facts from 2019, 2020, and 2022, the 2019 one is invalidated by the
2020 one at 2020. An `as_of` of 2020-06 shows only the 2020 fact.

A fact that arrives late and lands between a retired relation and the fact that retired it
changes which fact displaced the retired one. The retired relation then takes a new revision
that copies its content and carries the corrected `invalidated_by` and `invalidated_at`, so a
[`known_at`](retrieval.md#as-the-graph-knew-it) read from before that write still sees the
earlier retirement.

A relation constrained at both endpoints ends at the earliest time either endpoint displaces it,
whichever order the facts arrive in.

- Retirements are written ahead of new current versions, so a write cut off by a crash never leaves
  more than `max_count` current relations at an endpoint. Run the same insert again to complete it.
- The ranking covers every current relation at the endpoint, including one being
  restated, such as one of two that a `warn` insert left current.
- A relation just written that ranks among the oldest is written as history,
  already invalidated, with a `contradiction_out_of_order` warning. Any other
  retired relation gets a `relation_superseded` warning.
- Each endpoint is settled once per insert, so a batch warns once per retired
  relation.

### Reading and reasserting a retired relation

A retired relation reads as described in [Relations](resources.md#relations).
`relations.update` on it raises `ValidationError`.

`relations.create`, or an insert with an effective time at or after its
invalidation, reasserts it as the next revision. That revision is checked
against what is current now. An insert with an earlier effective time leaves it
retired, so replaying the same inputs is idempotent. Under `supersede`, an
insert without `event_time` that restates a relation unchanged keeps its stored
time, so it stays retired by the relation that displaced it, while one a
[replaced source](inserting.md#replacing-a-source) retired comes back. Under
`supersede`, a `relations.create` reassertion settles the relation's `max_count` endpoints
again, so it ends the same relations an insert of that fact would.

## CLI and MCP

| Setting | CLI flag | Environment variable |
|---------|----------|----------------------|
| Schema (a JSON file, or inline JSON starting with `{`) | `--schema` | `SELFGRAPH_SCHEMA` |
| Mode | `--schema-mode` | `SELFGRAPH_SCHEMA_MODE` |
| Contradiction mode | `--contradiction` | `SELFGRAPH_CONTRADICTION` |

These apply to the CLI and the MCP server. `SelfGraph.connect(schema=...)` and
`from_env` accept a file path or the schema itself. `selfgraph schema` prints the
active schema, and the MCP `get_schema` tool returns it.

## Suggesting a schema from the graph

`suggest_schema` drafts a schema from what a namespace already stores, so a graph
built without one can adopt one. It reads every entity and current relation a
page at a time, writes nothing, and calls no LLM.

```python
draft = await graph.suggest_schema()                  # TypeScript: await graph.suggestSchema()
missing = await graph.suggest_schema(extend=True)     # { extend: true }; needs a graph schema
common = await graph.suggest_schema(min_count=3)      # { min_count: 3 }
found = await graph.suggest_schema(counts=True)       # { counts: true }
found.counts.entities["Person"].properties            # {"age": 998, "agee": 1}
```

- **Entity types.** Every stored type, with each property that holds a non-null
  value. Types that differ only in letter case are one type, named by the
  spelling most entities use. Placeholders are left out.
- **Property types.** `boolean`, `integer`, `float`, `datetime` (ISO 8601 text with a full date),
  `string`, or `json` (lists and objects). Integers mixed with floats give
  `float`, dates mixed with other text give `string`, and any other mix gives
  `json`, so every stored value checks against the suggestion. A property is
  `required` when every entity of the type holds it.
- **Relation types.** Every current relation type, with the `from` and `to`
  types seen and its own properties, inferred the same way.
- **`min_count`** (default 1) leaves out types, relation types, and properties
  seen on fewer items. A type left out is also left out of endpoint lists.
- **`extend=True`** needs a graph schema (else `schema_required`) and returns
  only what it does not declare yet. Stored types are first renamed to the
  schema's names and aliases. A declared type lists only its new properties,
  inherited ones counting as declared. A declared relation type lists only new
  endpoint types (none where its endpoint lists no types) and new properties. A
  declared type that a new endpoint names appears with no properties, so the
  result is itself a valid schema.
- **`counts=True`** returns the suggested schema as `draft` beside `counts`, so
  you can tell a real property from a one-off before you adopt it.
  `counts.entities` gives each listed type its `count` of entities and, under
  `properties`, how many hold a non-null value. `counts.relations` does the same
  for current relations, with `from_types` and `to_types` counting the relations
  at each listed endpoint type.
- Every list is in name order.

The CLI is `selfgraph schema suggest [--extend] [--min-count N] [--counts]
[--format selfgraph|neo4j]`, and the read-only MCP tool is `suggest_schema` with
`extend`, `min_count`, `counts`, and `format`. `neo4j` prints a
[Neo4j graph schema](#neo4j-graph-schema-interop).

## Neo4j graph schema interop

SelfGraph reads and writes the Neo4j graph schema JSON used by
[neo4j-graphrag](https://github.com/neo4j/neo4j-graphrag-python)'s
`SchemaBuilder` and `GraphSchema`.

```python
import json

from selfgraph import Schema

schema = Schema.from_neo4j_ontology(json.load(open("graph_schema.json")))
neo4j_json = schema.to_neo4j_ontology()
```

| Surface | Import | Export |
|---------|--------|--------|
| Python | `Schema.from_neo4j_ontology(data)` | `schema.to_neo4j_ontology()` |
| TypeScript | `fromNeo4jOntology(data)` | `toNeo4jOntology(schema)` |
| CLI | `selfgraph schema import --from neo4j FILE` (prints the SelfGraph schema) | `selfgraph --schema FILE schema export --to neo4j` |
| MCP | | `get_schema` with `format: "neo4j"` |

`toNeo4jOntology` also takes a raw schema object, and raises `ValidationError`
when it is not a valid schema.

The format it reads:

- `node_types` and `relationship_types`, each with a `label`, `description`, and
  `properties` (`name`, `type`, `description`, `required`). A node type may also
  be a bare label string.
- `patterns` as `[source, relationship, target]` lists, or objects with those
  keys.
- `constraints` with a `type`, `property_names`, and a `node_type` or
  `relationship_type`.
- Import also reads the camelCase keys (`nodeTypes`, `relationshipTypes`,
  `nodeType`, `relationshipType`, `propertyNames`, `propertyName`). The
  snake_case key wins when both are present.
- Each label appears once per kind. A repeated label in `node_types` or
  `relationship_types` raises the same `ValidationError` as a schema built
  directly, such as `entities[1].name: duplicate entity type 'Person'`.
  Node labels are compared ignoring case, so `Person` and `person` clash.
- A node type has one label. A list of labels raises `ValidationError`, since
  multi-label nodes are not supported.
- Property types are read ignoring case, so `string` reads as `STRING`. A
  property with no `type` is read as `STRING`, with a warning. `required` must
  be `true` or `false` when present.

| Neo4j | SelfGraph |
|-------|-----------|
| node type `label` | entity type `name` |
| relationship type `label` | relation `type`, kept as written |
| `description` (`""` when empty) | `description` (`None` when empty) |
| `aliases`, if present | `aliases` |
| `patterns` | `from.types` and `to.types` of the relation |
| `EXISTENCE` or `KEY` constraint, or legacy `required: true` | property `required` |
| `STRING`, `INTEGER`, `FLOAT`, `BOOLEAN` | `string`, `integer`, `float`, `boolean` |
| `DATE`, `LOCAL_DATETIME`, `ZONED_DATETIME` | `datetime` (exported as `ZONED_DATETIME`) |
| any other type, such as `POINT`, `LIST`, `DURATION` | `json`, with a warning (exported as `STRING`) |

Export does not write `required` on a property. A required property becomes
an `EXISTENCE` constraint on its type, as in `{"type": "EXISTENCE",
"property_names": ["name"], "node_type": "Person"}`, and import reads it back
as `required`.

SelfGraph endpoints are per relation type, not per pattern. Patterns
`(Person)-[R]->(Company)` and `(Company)-[R]->(City)` become `from: [Person,
Company]` and `to: [Company, City]`. Export writes every source and target pair.

### Reading the schema of a running Neo4j database

SelfGraph does not connect to Neo4j to read its schema. neo4j-graphrag's
`SchemaFromExistingGraphExtractor` reads the labels, relationship types,
properties, and existence constraints of a database and saves them in the
format above:

```python
import neo4j
from neo4j_graphrag.components.schema import SchemaFromExistingGraphExtractor

with neo4j.GraphDatabase.driver("neo4j://localhost:7687", auth=("neo4j", "password")) as driver:
    neo4j_schema = await SchemaFromExistingGraphExtractor(driver).run()
neo4j_schema.save("graph_schema.json")
```

Older neo4j-graphrag releases have it in
`neo4j_graphrag.experimental.components.schema`. Then run
`selfgraph schema import --from neo4j graph_schema.json > schema.json`, or
pass the file's JSON to `Schema.from_neo4j_ontology`.

### What a round trip loses

Within the mapped subset above, a round trip is lossless. Outside it:

- Import drops what SelfGraph does not model: `UNIQUENESS` constraints, the
  uniqueness half of `KEY`, the `additional_*` flags, indexes, and any other key.
- Export warns about `name`, `version`, `parent`, cardinality, `enum`,
  `minimum`, `maximum`, `pattern`, `json` properties, `synonyms`, `mappings`, `definitions`, the `certified` and `closed` flags, and
  an endpoint constrained on one side only.
- Neo4j to SelfGraph to Neo4j turns `DATE` and `LOCAL_DATETIME` into
  `ZONED_DATETIME`.
- SelfGraph to Neo4j to SelfGraph loses `parent`, `min_count`, `max_count`,
  the property rules (`enum`, `minimum`, `maximum`, `pattern`),
  `synonyms`, `mappings`, `definitions`, and each type's `certified` and `closed` flags.

Each direction names every loss in one warning on the `selfgraph` logger. The
CLI and TypeScript print it on stderr.

## Apache Ossie export and import

`schema.to_ossie()` renders the schema as an
[Apache Ossie](https://ossie.apache.org/) ontology document (spec 0.3.0.dev0). JSON is valid YAML, so the result can
be saved as either. The CLI is `selfgraph --schema FILE schema export --to ossie`,
and the MCP `get_schema` tool takes `format: "ossie"`.

| SelfGraph | Ossie |
|-----------|-------|
| Entity type | An `EntityType` entry of `concepts`, with its `name` and `extends: [parent]`. |
| Property | A `ManyToOne` relationship to the built-in value type. For `json`, to a `ValueType` entry named `Json` that extends `String`; the name gets a `_` when an entity type is called `Json`. |
| `minimum`, `maximum` | `requires` expressions on that relationship, such as `Integer >= 1`. |
| Relation type | A relationship under each `from` type, one per `to` type (`Any` when none), named by the type, plus the `to` type when there are several. |
| `from.max_count: 1` | `ManyToOne`, or `OneToOne` when `to.max_count` is 1 too. |
| `from.max_count != 1` and `to.max_count: 1` | The unsupported `OneToMany` multiplicity is left out and logged. |
| A relation between two entities of one type | The second role is named `other`, as in `{Person} knows {Person:other}`. |

Export leaves out, with a warning on the `selfgraph` logger, a relation type with
no `from` types, the properties of relation types, and each `enum` and
`pattern`; Ossie has no place for them. A schema with no entity types raises `ValidationError`.

`Schema.from_ossie(document)` (TypeScript `fromOssie(document)`) is the inverse. It
takes the parsed document and returns the schema with a `warnings` list that
names each thing it could not keep:

```python
import json

from selfgraph import Schema

schema, warnings = Schema.from_ossie(json.load(open("people.ontology.json")))
```

The CLI is `selfgraph schema import --from ossie FILE`. It prints the schema and
writes the warnings to stderr. The file must be JSON, so convert a YAML document first.

| Ossie | SelfGraph |
|-------|-----------|
| `EntityType` concept | Entity type. The first declared concept in `extends` is its `parent`. |
| `ValueType` concept | No type of its own. A property that uses it gets the type of the built-in value type it extends, or `json` for the value type that export writes for `json`. |
| Relationship to a value type | Property. `Date` and `DateTime` become `datetime`, `Decimal` becomes `float`. Without a `multiplicity` it may hold several values, so it becomes `json`. |
| Relationship with no other role | `boolean` property. |
| Relationship to an entity type | Relation type with the normalized name. `ManyToOne` sets `from.max_count` to 1, and `OneToOne` sets both sides. |
| Relationship with more than two roles | Left out. |

Relationships that share a normalized name become one relation type. It keeps a
`max_count` only when that is no stricter than the document, and a warning says when
one is dropped. Import reads the `concepts` and `name` keys of the published
spec, and the `ontology` and `concept` keys that `to_ossie` in 0.4.0 writes.

A round trip keeps what export writes. Relation types come back in upper snake case and
may change order.

## OGS export and import

`schema.to_ogs()` writes an Ontology Graph Specification document (3.1.0). The CLI is
`selfgraph --schema FILE schema export --to ogs`, and the MCP `get_schema` tool takes `format: "ogs"`.

| SelfGraph | OGS |
|-----------|-----|
| `name`, `version` | `name`, `version` (`"1"` when unset), `id` as kebab-case of the name. |
| Entity type | A node keyed by name. A parent writes `labels.identifier` and the ancestor names as `implied` labels. |
| Property | `STRING`, `INTEGER`, `FLOAT`, `BOOLEAN`, `ZONED DATETIME`, or `ANY`. `required` is `must_exist`, `enum` is `one_of`, and `pattern` is written with `^` and `$`. |
| Source-only mapping | `reference`. |
| Relation type | One relationship per from/to pair. Counts stay when the other end has one type. |

Export logs synonyms, definitions, other mappings, `minimum`, `maximum`, `certified`, and `closed`.
`pattern` is left out when `one_of` is set. A name over 256 or a description over 8192 is written
unchanged and logged.

`Schema.from_ogs(document)` (TypeScript `fromOgs(document)`) is the inverse. It takes the parsed
document and returns the schema with a `warnings` list that names each thing it could not keep:

```python
import json

from selfgraph import Schema

schema, warnings = Schema.from_ogs(json.load(open("people.ogs.json")))
```

The CLI is `selfgraph schema import --from ogs FILE`. It prints the schema and writes the warnings
to stderr. The file must be JSON.

| OGS | SelfGraph |
|-----|-----------|
| Identifying label, else node id | Entity name. The parent is the implied label that covers the others. |
| `must_exist`, `key`, EXISTS/KEY | `required`. Uniqueness is warned. |
| Label on a relationship end | The entity types that have that label as an identifier, an implied label, or an optional label, in declared order. Counts on that end are dropped and named in a warning when an optional match is among them. An end given by `node` stays that node, and its counts are dropped the same way when it also gives a label that the node does not always have. A label that no node declares matches itself. |
| Property that a parent also has | The type of the parent's property. A type that differs is named in a warning. |
| Pattern | Read as a search. `^` and `$` are anchors; a missing anchor becomes a leading or trailing `.*`. A pattern the subset cannot say is left out with a warning. `\$` at the end is no anchor. |
| `count: n` | `min_count` and `max_count` n. A joined count is kept only when it is no stricter than the document. |
| Shared alias | Kept on the first type. The later type is named in a warning. |
| `LIST`, `VECTOR`, `POINT`, `DATE`, `UUID`, older widths | Nearest type, with a warning. |

A round trip keeps what export writes, including a blank version and a blank `one_of` value.

Types, properties and relationships keep the order of the document. In TypeScript, keys that are whole
numbers, such as `"2"`, come first, as JavaScript orders them.

## TypeScript

The options and fields keep their Python names. `schema` is a plain object with
the shape above, using `from` for the source endpoint. `graph.schema` is the
parsed graph-level schema, or `null`.

`Schema` and `Extraction` are zod schemas, each with a type of the same name,
not classes, so `new Schema(...)` throws `TypeError: Schema is not a constructor`.
`Schema.parse(value)` checks an object and returns it parsed, with defaults
filled in. It throws zod's `ZodError`; the graph options and inserts raise
`ValidationError` (`invalid schema: ...`) for the same object.

Declare a schema kept in a variable with `satisfies Schema`.
Without it, TypeScript widens a literal such as `type: "integer"` to `string`,
and the object no longer matches the `schema` option.

```ts
import { type Schema, SelfGraph, SQLiteStore } from "@hydradb/selfgraph";

const schema = {
  entities: [
    { name: "Person", aliases: ["user"], properties: [{ name: "age", type: "integer", required: true }] },
    { name: "Company", aliases: ["org"] },
  ],
  relations: [{ type: "WORKS_AT", from: { types: ["Person"], max_count: 1 }, to: { types: ["Company"] } }],
} satisfies Schema;

const facts = { entities: [{ type: "user", name: "Ann", properties: { age: 42 } }] };
const text = "Ann works at Acme.";
const graph = new SelfGraph(new SQLiteStore("graph.sqlite"), { schema, schema_mode: "warn" });
await graph.insert.facts(facts, { schema, schema_mode: "strict" });
await graph.insert.text(text, { schema });
```
