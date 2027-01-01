# Resources

`graph.entities`, `graph.relations`, `graph.preferences`, and `graph.decisions`
each offer `create`, `get`, `list`, `iterate`, `update`, and `delete`.

Over MCP, with the [`write` tools](mcp.md#tool-profiles): `create_relation`,
`update_entity`, and [the rest](mcp.md#tools). In a shell: `selfgraph entity`,
`relation`, `preference`, `decision`.

Rules shared by all four:

| Call | Behaviour |
|------|-----------|
| `create` with an id that exists, explicit or derived | Raises `ConflictError` (`Relation '<id>' already exists`). Use `update`, or `insert.facts`, which merges into it. |
| `get` on a missing id | Returns `None` (`null` in TypeScript and from MCP `get_*` tools). CLI `get` exits 1 (see [exit codes](cli.md#exit-codes)). |
| `update`, `delete`, `versions` on a missing id | Raise `NotFoundError`. |
| `update` that names no field | Raises `ValidationError` (`nothing to update`). So does an unknown field. |

Property keys and values follow the [property value rules](inserting.md#property-values).

`graph.entities` and `graph.relations` also offer `update_many` and
`delete_many` (TypeScript `updateMany` and `deleteMany`), which do what `update`
and `delete` do for many records in one write, reading and writing in batches:

```python
r, other = (await graph.relations.list(from_entity="person:jane")).items[:2]
await graph.entities.update_many([{"id": "company:acme", "name": "Acme Inc"}, {"id": "person:jane", "aliases": ["JD"]}])
await graph.relations.update_many([{"id": r.id, "set_properties": {"title": "Chair"}}])
await graph.relations.delete_many([r.id, other.id])   # one DeleteResult for the batch
```

```typescript
const [r, other] = (await graph.relations.list({ from_entity: "person:jane" })).items;
await graph.entities.updateMany([
  { id: "company:acme", name: "Acme Inc" },
  { id: "person:jane", aliases: ["JD"] },
]);
await graph.relations.updateMany([{ id: r!.id, set_properties: { title: "Chair" } }]);
await graph.relations.deleteMany([r!.id, other!.id]); // one DeleteResult for the batch
```

`update_many` reads every id and checks every update before it writes, so a
missing record or a bad field writes nothing, and each id may appear once.
`delete_many` skips ids that are not stored. On the auto-commit backends
(HydraDB, Kuzu, LadybugDB, FalkorDB) a store failure partway through can leave
earlier batches written. The CLI has them as `entity update-many FILE`,
`entity delete-many ID...`, and the same under `relation` (see [cli.md](cli.md#bulk-updates-and-deletes)),
and MCP as the `update_entities`, `delete_entities`, `update_relations`, and
`delete_relations` tools of the `admin` profile.

The id helpers compute the id an insert derives:

| Python | TypeScript |
|--------|------------|
| `entity_id(type, name)` | `entityId(type, name)` |
| `relation_id(from_entity, type, to_entity)` | `relationId(fromEntity, type, toEntity)` |
| `preference_id(subject_entity, stance, key, value_entity)` | `preferenceId(subjectEntity, stance, key, valueEntity)` |
| `decision_id(actor_entity, title)` | `decisionId(actorEntity, title)` |
| `profile_id(subject_entity)` | `profileId(subjectEntity)` |
| `normalize_rel_type(type)`, the stored UPPER_SNAKE relation type | `normalizeRelType(type)` |

## Write warnings

Single-resource create and update results (`Entity`, `Relation`, `Preference`,
`DecisionTrace`) and `DeleteResult` expose `warnings`, an empty list for a clean
write. Each warning has the same `code`, `message`, `source_id`, `chunk_id`, and
`merge_id` fields as an `insert.*` warning. Schema and contradiction warnings are
returned as well as logged. For example, creating a relation with endpoints
reversed against its schema returns `endpoint_type_violation` warnings.
Warnings describe that write call, are not stored on the resource, and are empty
when a resource is read back. Batched writes return the call's warnings on each
returned resource, except `certified_dropped`, which a relation update returns
only on the relation whose certification it dropped. A relation or entity delete
that removes a [certified](trust.md#certification) relation warns
`certified_deleted`. Existing resource names and fields remain available.

## Entities

Start with `{"type": "Person", "name": "Jane Doe"}` in `insert.facts`.
SelfGraph derives the id `person:jane-doe` from those fields.

```python
from selfgraph import entity_id

entity_id("Company", "Acme, Inc.")              # 'company:acme'

acme = await graph.entities.create("Acme", "Company")
jane = await graph.entities.create("Jane Doe", "Person", aliases=["Jane"], properties={"role": "CEO"})
await graph.entities.get("company:acme")
await graph.entities.get_many(["company:acme", "person:jane"])   # [Entity | None], in the order given
await graph.entities.evidence("company:acme", limit=50)   # Page of EvidenceRecord
await graph.entities.update("company:acme", name="Acme Inc")
await graph.entities.delete("company:acme")
```

```typescript
import { entityId } from "@hydradb/selfgraph";

entityId("Company", "Acme, Inc."); // 'company:acme'

const acme = await graph.entities.create("Acme", "Company");
const jane = await graph.entities.create("Jane Doe", "Person", { aliases: ["Jane"], properties: { role: "CEO" } });
await graph.entities.get("company:acme");
await graph.entities.evidence("company:acme", { limit: 50 }); // Page of Evidence
await graph.entities.update("company:acme", { name: "Acme Inc" });
await graph.entities.delete("company:acme");
```

A delete leaves a tombstone for the entity and for each relation it takes with
it, and `relations.delete` one for the relation, so
[`diff`](diffs.md) lists them as deleted.
To erase every row of a namespace, tombstones included, use
[`drop_namespace`](exports.md#dropping-a-namespace).

`entities.list(name=...)` is an exact, case-sensitive match on the current name.
To find an entity from a variant, use `entities.get(entity_id(type, name))`. The
`type` filter ignores case and, with a schema, follows aliases and includes
subtypes: with `Manager` under `Person`, `type="Person"` lists managers too. Check
`entity.type` to tell them apart.

An entity carries `placeholder`, true when it was stored for a reference before
any source described it (see
[References to entities not yet inserted](inserting.md#references-to-entities-not-yet-inserted)).
`entities.list(placeholder=True)` and `iterate(placeholder=True)` (TypeScript
`{ placeholder: true }`, CLI `entity list --placeholder`, MCP `list_entities` with
`placeholder: true`) return only placeholders, so you can see what is still
unresolved; `placeholder=False` returns the rest. `entities.create` with a
placeholder's id fills the placeholder in instead of raising `ConflictError`.

### Ids

An entity id is a semantic `type:slug` identifier. Its prefix must agree with
`type`. A derived relation id is a hash of its two endpoint ids and its
normalized type, such as `relation:a4b698967fceb2c72cc81f83`. Both SDKs derive
the same id from the same endpoints and type. It changes only when a release
changes how entity ids or types are normalized, as the migration notes below
describe.

Entity ids are matched in any letter case, so `entities.get("PERSON:JANE")`
finds `person:jane`. Relation ids are matched exactly.

When setting an id by hand, `{"id": "person:jane", "name": "Jane"}` derives
`type="person"` from its prefix. If you also supply `type`, the agreement check
still applies. An id without a non-empty prefix and slug is rejected.

Ids are scoped to the namespace: the same id in two namespaces names two
separate objects, each with its own versions and history.

A derived entity id slugs both the type and name:

- format characters dropped from the name, such as zero-width spaces, the BOM,
  the Mongolian free variation selectors U+180B to U+180F, the Hangul fillers,
  and the combining grapheme joiner, so `Alice` with an invisible character
  inside still gets `person:alice`;
- the type lowercased and stripped, then NFC-normalized, since lowercasing `İ`
  gives `i` and a combining dot that can land out of order;
- the name stripped, NFKC-normalized, and casefolded, with `İ` folded to `i`,
  so full-width, ligature, and case variants (`Ａｃｍｅ`, `Straße`, `STRASSE`,
  `İstanbul`) share one form;
- whitespace runs turned into one hyphen, except between Han or kana
  characters, where they are dropped, so `山田 太郎` and `山田太郎` share an id;
- the Arabic tatweel (U+0640), which only stretches a word, dropped, so `محـمد`
  and `محمد` share an id;
- `+`, `#`, `%`, and `!` spelled out as the words `plus`, `sharp`, `percent`,
  and `bang`, and a minus sign (`-` or `−`) at the start of a word and before a
  digit spelled out as `minus`;
- a single dot that starts a word, before a letter or a digit, spelled out as
  the word `dot`;
- each run of symbols and emoji kept as a word of its own, except the marks
  `©`, `®`, `℠`, and `™`, which are dropped;
- an apostrophe (`'` or `’`) inside a word dropped, so `O'Reilly` and `OReilly`
  share `person:oreilly`;
- other punctuation dropped from the name. Combining marks, such as the vowel
  signs of Devanagari or Thai, are part of the word and stay.

So `Acme`, `ACME`, and `Acme™` share an id, `Straße` and `STRASSE` both become
`person:strasse`, `Bob 😀` becomes `person:bob-😀` and stays apart from `Bob`,
type `Per son` gives `per-son:bob`, and `राम` and `रीमा` stay apart as
`person:राम` and `person:रीमा`. `C++`, `C#`, and `C` give `language:c-plus-plus`,
`language:c-sharp`, and `language:c`, and `Disney+` gives `service:disney-plus`,
so `C++` and `C plus plus` share an id. `.NET` gives `language:dot-net` and `NET`
gives `language:net`. A dot inside a word is dropped as before, so `ASP.NET`
gives `language:asp-net` and `Node.js` gives `language:node-js`. A dot after
another dot, as in `..NET` or `...Then`, is dropped too. The dot rule runs after
NFKC, so the full-width `．NET` also gives `language:dot-net`, and `…NET`, which
NFKC turns into `...NET`, gives `language:net`. `-5` and `−5` give
`value:minus-5` and `5` gives `value:5`, `-5°C` gives `temperature:minus-5-°-c`,
`Churn 50%` gives `metric:churn-50-percent`, `!=` gives `operator:bang-=`, and
`Yahoo!` gives `company:yahoo-bang`. A hyphen inside a word or between numbers
is dropped as before, so `COVID-19` gives `thing:covid-19` and `5-10` gives
`thing:5-10`. A decimal point inside a number is dropped too, so `1.5` and `1-5`
share an id. A name with nothing else left keeps its punctuation (`person:...`).

**Migration.** A graph written before names were NFKC-normalized and casefolded
holds `Straße` under `person:straße` and `Bob 😀` under `person:bob`, and keeps
those ids. An id call canonicalizes its argument first, so
`entities.get("person:straße")` now looks for `person:strasse` and finds nothing.
Ids made only of lowercase ASCII letters, digits, and hyphens do not move. To move the
others, reinsert the sources into a fresh namespace, or rewrite the stored ids
with raw Cypher.

A graph written before `+` and `#` were spelled out holds `C++` under
`language:c`, and keeps that id. `entities.get(entity_id("Language", "C++"))` now
looks for `language:c-plus-plus` and finds nothing, while an insert still lands on
the old entity by name in every mode but `exact`.

In the same way, a graph written before a word-leading dot was spelled out holds
`.NET` under `language:net`, and keeps that id.
`entities.get(entity_id("Language", ".NET"))` now looks for `language:dot-net`
and finds nothing, while an insert still lands on the old entity by name in every
mode but `exact`. When `language:net` is only a placeholder, it has no name to
match, so the insert creates `language:dot-net`.

A graph written before a minus sign, `%`, and `!` were spelled out holds `-5°C`
under `temperature:5-°-c` and `!=` under `operator:=`, and keeps those ids, with
any name that shared the id, such as `5°C`, stored as an alias. An insert of
`-5°C` still lands on the old entity by name in every mode but `exact`, while
`entity_id("Temperature", "-5°C")` now gives `temperature:minus-5-°-c`.

A graph written before the tatweel and spaces between Han or kana were dropped
holds `山田 太郎` under `person:山田-太郎` and `محـمد` under `person:محـمد`, and
keeps those ids. `entity_id` now gives `person:山田太郎` and `person:محمد`, while
an insert of the same name still lands on the old entity by name in every mode
but `exact`.

Both SDKs take what counts as a letter, a digit, a symbol, or a combining mark,
and the lowercase, uppercase, and case-folding mappings, from fixed tables of
Unicode 15.0, so none of them depends on the Python or Node version. A character added
after 15.0, such as a CJK Extension I ideograph (15.1) or the Cyrillic capital
Tje (16.0), is not a letter to the SDK and is dropped like punctuation on every
runtime, so `王𮯰` and `王` share the id `person:王`. NFC and NFKC normalization
are the steps that still follow the runtime's Unicode data. Relation types and the
retrieval tokens use the same tables.

**Organization names.** For organization-like types, the name also drops a
leading `The` and trailing suffixes until one word is left. A suffix that ends
the name spelled with a dot after each letter (`S.A.`, `A.G.`, `L.L.C.`) is
dropped like `SA`, `AG`, and `LLC`, so `Acme B.V.` and
`Acme Pty Ltd` are both `company:acme`. Dotted letters elsewhere stay separate words
(`A.G. Edwards` is `company:a-g-edwards`), and so do other words, such as `Labs`
or `U.S.` (`company:acme-labs`, `company:u-s-steel`). Other types keep every word (`work:the-trial`).

| | Values (any case) |
|---|---|
| Organization-like types | `Company`, `Organization`, `Organisation`, `Org`, `Corporation`, `Corp`, `Business`, `Firm`, `Institution`, `Agency`, `Employer`, `Vendor`, `Bank` |
| Dropped suffixes | `Inc`, `Incorporated`, `Corp`, `Corporation`, `Co`, `Company`, `Ltd`, `Limited`, `LLC`, `LLP`, `LP`, `PLC`, `Group`, `Holdings`, `GmbH`, `AG`, `SA`, `NV`, `SAS`, `Pty`, `KK`, `BV`, `AB`, `Oy`, `SRL`, `SpA`, `Pvt`, `The` |

`SpA` is dropped only as written `SpA`, `S.p.A.`, or `S.P.A.`, since spa is also
an ordinary word: `Day Spa` and `DAY SPA` are `company:day-spa`, and an
all-capitals `ACME SPA` keeps its own id, `company:acme-spa`.

So `Acme Group` and `Acme Holdings` both become `company:acme` and merge. Pass an
explicit `id` to keep them apart.

A graph written before dotted suffixes were dropped holds `Repsol S.A.` under
`company:repsol-s-a`, and keeps that id. `entities.get(entity_id("Company", "Repsol S.A."))`
now looks for `company:repsol` and finds nothing, while an insert of the same
name still lands on the old entity by name in every mode but `exact`. When
`company:repsol` is stored too, its id matches first and the insert writes to it. To join it
with `company:repsol`, use `entities.merge("company:repsol", "company:repsol-s-a")`,
or reinsert the sources into a fresh namespace.

**Explicit ids.** An explicit entity id is canonicalized wherever one is
accepted. It is split at the first colon, and each part is stripped and has
whitespace runs turned into one hyphen. The type is lowercased and
NFC-normalized, and the name NFKC-normalized and casefolded like a derived name.
So `Person:Jane Doe` names `person:jane-doe` and `Person:Straße` names
`person:strasse`. Punctuation is kept (`doc:v1.2`).
`ids.canonical_entity_id(id)` (`ids.canonicalEntityId`) returns that form.

| Explicit id | Result |
|-------------|--------|
| No colon or an empty part (`jane`, `person:`) | `ValidationError` (`entity id must be 'type:name'`) |
| Prefix does not match the type (`{"id": "company:x", "type": "Person"}`) | `ValidationError` (`id 'company:x' does not match type 'Person' (expected prefix 'person:')`) |
| With a [schema](schema.md), prefix is another name or alias of the entity's type (`{"id": "org:acme", "type": "org"}`, `org` an alias of `Company`) | Stored as `company:acme`. References to `org:acme` in the same insert follow it. |

An explicit id is never re-derived from the name. `person:jane` named `Jane Doe`
and a later `Jane Doe` without an id (`person:jane-doe`) are two entities. To
join them, reference the explicit id or set `resolver="default"` (see
[Entity resolution](resolution.md)).

**Allowed and reserved types.** An entity type may contain only letters (any
script, with their combining marks), digits, spaces, `_`, `-`, and `.`. These
are reserved in any case and raise `ValidationError`:

- entity types `Entity`, `Profile`, `DecisionTrace`, `DecisionStep`, `Source`,
  `SourceVersion`, `Chunk`, `Evidence`, `EntityMerge`, `EntityMergeEntry`,
  `Tombstone`, `EntityEmbedding`, `EdgeKey`, `EntityKey`, and `CodeIndexState`;
- entity id prefixes `relation:`, `preference:`, `decision:`, `decisionstep:`, `profile:`,
  `source:`, `sv:`, `evidence:`, `entitymerge:`, `tombstone:`, and `entityembedding:`.

### Updating and deleting

`entities.update(id, ...)` takes these keyword fields and no others. Any other
raises `ValidationError`.

| Field | Effect |
|-------|--------|
| `name` | Replaces the stored name. The id does not change. The old name is kept as an alias, so `retrieve`, `search`, and `entities.find` still find the entity by it; pass it in `remove_aliases` to drop it, or spell it your own way in `aliases` and that spelling is kept instead. A placeholder keeps no old name. A new name another entity of the same type already has as its own name adds a [`duplicate_name`](errors.md#duplicate_name) warning. A new name, beyond case or spacing, for an endpoint of a [certified](trust.md#certification) relation raises `ValidationError` with code `relation_certified`. |
| `type` | May change only case or spacing, since the type is part of the id. Any other type raises `ValidationError`; use [`entities.retype`](#changing-an-entitys-type). The stored type is kept, so `type="person"` on a `Person` is a no-op, unless the new type is a schema type name or alias, which stores the schema's type name. |
| `aliases`, `remove_aliases` | Add or remove aliases. |
| `properties`, `remove_properties` | Merge into or remove from the stored properties. The entity keeps the properties it replaced, with when they ended, so `as_of` and `known_at` reads show the properties stored then. |
| `external_ids` | Merges into the stored external ids. A blank key or value raises `ValidationError`. |

Only properties are versioned. An `as_of` or `known_at` read of an entity
returns the properties it had then, with its current name, aliases, external
ids, and type. After renaming `Acme` to `Acme Global` and moving its `city` from
`Pune` to `Delhi`, a read as of a time before the update returns `Acme Global`
with `{"city": "Pune"}`.

Aliases are cleaned like names (trimmed, NFC-normalized, and without invisible
characters that never change how a name reads, such as zero-width spaces, soft
hyphens, and the Hangul filler U+3164) before they are stored or compared, so
`" Other"` is stored as `Other`. `remove_aliases` is cleaned the same way.
Inserts, `create`, and `update` silently drop a blank alias, or one equal to the
entity's name ignoring case. That includes a rename to one of its aliases. Of
aliases that differ only in case one is kept, the first with a capital letter if
any, since an all-lowercase alias cannot trigger a merge: `ZZ`, `zz`, and `Zz`
are stored as `ZZ`.

### Changing an entity's type

`entities.retype(id, type)` gives one entity a new type and the id
`<type>:<name part>`, so a city stored as `person:paris` becomes `city:paris`.
It moves the entity as [`maintenance.rename_type`](maintenance.md#rename_type)
moves a whole type: its relations keep every version, derived relation,
preference, and decision ids are derived again, and its evidence, profile,
decision links, and the merge records it survived follow. Other entities of the
old type stay as they are.

The result holds the moved `entity`, its `old_id` and `old_type`, how many
`relations`, `preferences`, and `decisions` moved, and `new_ids`, which maps
each of their ids to the id it has now, so ids saved elsewhere can follow.
`dry_run=True` writes nothing and returns the same result, or raises the same
error. Retyping the new id back to
`old_type` undoes it and restores every id. A new id that is already stored
raises `ConflictError` before anything is written. With a schema, an alias
becomes its type name, and an undeclared type gives an `unknown_entity_type`
warning, or fails in strict mode. The entity is checked against its new type's
properties as `create` checks it, so a missing required property or a wrong
property type fails in strict mode. Like `rename_type`, a retype
[rewrites history](maintenance.md#rename_type). The CLI is `selfgraph entity retype ID TYPE [--dry-run]`
and the MCP tool is `retype_entity`.

```python
moved = await graph.entities.retype("person:paris", "City")
await graph.entities.retype(moved.entity.id, moved.old_type)
```

```typescript
const moved = await graph.entities.retype("person:paris", "City");
await graph.entities.retype(moved.entity.id, moved.old_type);
```

Deleting an entity removes its relations, preferences, evidence, merge records,
and any decision trace that references it. Two exceptions:

- A decision that only considered it as an alternative drops that alternative.
- A preference only about it gets a new version without `about_entity`.

The result's `deleted_preference_versions` counts the versions of each preference
removed with its subject or value entity, once per preference however many of
its entities go. The version a delete writes to drop an `about_entity` is never
counted, so the total is the same in any delete order, in one batch, and in
`maintenance.prune`. `preferences.delete` follows the same rule.

Deleting a relation at an endpoint the schema's `max_count` constrains settles
that endpoint again, as [`supersede`](schema.md#contradictions) would have
settled it without the deleted relation. This covers `relations.delete`,
`relations.delete_many`, relations removed with an entity, and `maintenance.prune`.

- The newest `max_count` relations that are still stated win at each endpoint.
  A relation counts as stated if a current source states it, it was added by
  hand, or it has no evidence.
- A relation displaced at either endpoint stays retired. Its latest revision
  records the remaining rival's id in `invalidated_by` and the time it took over
  in `invalidated_at`. It never points to a deleted rival.
- A withdrawn relation stays retired even if no rival remains. It ends when its
  last source withdrew it, with that source version (`sv:...`) as
  `invalidated_by`, unless a remaining rival displaced it earlier.
- A restored relation gets a new revision with its old properties and a count
  of its live sources. `as_of` reads show it from its original start. If a
  withdrawn relation displaced it, the older relation resumes when the withdrawn
  one ended. A later rival can still end that interval.
  `restored_relations` counts restorations. Correcting a retirement alone
  leaves the count unchanged.
- A retirement by the [LLM judge](schema.md#llm-judged-contradictions) or by
  [`replace_source`](inserting.md#replacing-a-source) is left as it is.
  `sources.retire` and `sources.erase` do bring back what the judge retired.
- The deleted relation loses every version, so no `known_at` read shows it.
  Other relations keep their older versions, so a `known_at` read from before
  the delete still shows a restored relation retired. If B superseded A and B is
  deleted, a `known_at` read from while B was current shows neither.

## Evidence

Page through evidence with `entities.evidence(id, cursor=None, limit=50)` or
`relations.evidence(id, ...)`.

- Each piece of evidence is its own record per entity or relation, source,
  source version, chunk, and quote. Re-inserting a source adds nothing.
- `is_current` is `False` when the source was retired or its text was replaced.
  Do not quote such a record as what the source says now.
- An entity or relation carries `source_count`, the number of distinct sources
  behind it. A write that adds a source sets it from the stored evidence, so
  retrying a write that failed partway counts each source once. When an entity
  or relation has 16 or more sources, the write reads only its evidence from
  the new sources and adds to the stored count. A `SourceCountWitness` node
  records the last count and the evidence it added. When that evidence is
  missing or the count changed since, the write reads all the evidence and
  counts again. So an insert that names a much-mentioned entity costs the same
  as any other insert.
- An edit, a retirement, and a text saved again work the same way for an entity
  with 16 or more sources: the write reads only the evidence of the source that
  changes, and stores the `SourceCountWitness` again as its last step. These
  writes lock the entity first, so two of them that change it at once both
  count.
- These still read more with every source that states the same thing:
  - an edit or a retirement of a source that gave the entity a property value,
    and one of any source of an entity that holds an alias a source added;
  - an edit or a retirement that touches a relation, preference, or decision
    that many sources state, and a sync that moves a renamed source;
  - `sources.erase` of a source that may be the only one that stated a value or
    alias the entity holds. Erase first reads the evidence of a few other
    sources, and reads all of it when those do not settle the question. It also
    reads all the evidence of a relation, preference, or decision it stated;
  - the first write after the witness is missing or no longer matches, and one
    that goes back to an earlier text that now names the entity for the first
    time, which read all the evidence once.
- Evidence from a [replaced or removed](inserting.md#replacing-a-source) source
  version stays listed but no longer counts in `source_count`, so a source that
  is removed, or replaced by text that no longer states the fact, stops
  counting. A `known_at` read from before the change still counts it.
- `evidence` returns a `Page` in a fixed order, by a stored key that hashes the
  fact, source, source version, chunk, quote, and offsets. `Evidence` has no
  field for that key. It raises `NotFoundError` for an unknown id.
- Evidence passed to `relations.update` adds records. It never replaces them.
  `entities.update` takes no evidence.
- An evidence `confidence` must be from 0 to 1.

## Relations

```python
rel = await graph.relations.create("person:jane", "WORKS_AT", "company:acme", properties={"title": "CEO"})
await graph.relations.update(rel.id, set_properties={"title": "Chair"})
await graph.relations.versions(rel.id)        # newest first
await graph.relations.evidence(rel.id)        # Page of EvidenceRecord, all versions
```

```typescript
const rel = await graph.relations.create("person:jane", "WORKS_AT", "company:acme", { properties: { title: "CEO" } });
await graph.relations.update(rel.id, { set_properties: { title: "Chair" } });
await graph.relations.versions(rel.id); // newest first
await graph.relations.evidence(rel.id); // Page of Evidence, all versions
```

- `create` asserts the fact now, with exactly the given properties. Both
  endpoints must exist, unless `placeholders=True` (TypeScript
  `{ placeholders: true }`), which stores a
  [placeholder](inserting.md#references-to-entities-not-yet-inserted) for a
  missing one and logs `placeholder_created` on the `selfgraph` logger.
- `update` writes a new version and keeps the old ones. An update that changes
  nothing writes no version: it returns `outcome` `unchanged` and the same
  `revision`.
- A relation type is normalized to UPPER_SNAKE, splitting camelCase. `works at`,
  `worksAt`, and `WORKS_AT` are one type, and `HTTPServer` is `HTTP_SERVER`. A
  digit and the letter after it split too, so `uses k8s` and `USES_K8S` are both
  `USES_K8_S`. Normalizing a stored type again returns it unchanged.
- The types `PREFERS`, `AVOIDS`, `HAS_PROFILE`, `MADE_DECISION`, `HAS_STEP`,
  `FROM`, `TO`, `RESULTED_IN`, `CONSIDERED`, `HAS_VERSION`, and `HAS_CHUNK` are
  reserved in any case. Use the preference and decision resources, or another
  type.
- A custom `id` for a relation, preference, or decision must be its kind, a
  colon, and a non-empty name, as in `relation:jane-acme`.
- `certify(id, by=..., note=None)` marks the current version as verified
  (`certified_at`, `certified_by`) and `uncertify(id)` clears it. Every mark stays
  in `certifications` with its note. `list(certified=True)` lists the marked
  relations, and `certified=False` the others. See
  [Certification](trust.md#certification).

**Retired relations.** A [contradiction](schema.md#contradictions) can retire a
relation.

| Read | Result |
|------|--------|
| `get` | `None` |
| `versions`, `list(include_invalidated=True)` | Still return it. |
| CLI `relation get`, MCP `get_relation` | Fail with `relation_invalidated`, naming the retiring relation. |

Creating a retired relation again reasserts it as the next revision, carrying
nothing over, with a `relation_reasserted` warning on the `selfgraph` logger.

A retired version's `invalidated_reason` (TypeScript type `EndReason`) says why it ended: `ended` by
[`end`](#ending-a-relation), `superseded` by a rival relation, `judge` for one
the [LLM judge](schema.md#llm-judged-contradictions) retired, or `source` when
its source no longer states it. It is `null` while the version is not retired,
including an older revision a later revision of the same relation replaced.
Preference versions carry the same field. A judge retirement written before
this field existed reads as `superseded`.

### Correcting a start time

`update(id, event_time=T)` says the new values start at T, so the version
before still answers until then. `correct(id, event_time=T)` says the recorded
start was wrong: it rewrites that version's `event_time` in place, so the
relation answers only from T.

```python
# Ann's move to Globex was recorded as 2022, but she joined in 2025
globex = await graph.relations.create("person:ann", "WORKS_AT", "company:globex", event_time="2022-01-01")
fixed = await graph.relations.correct(globex.id, event_time="2025-01-01")
fixed.relation   # the corrected version
fixed.changed    # ids whose validity changed, such as the Acme relation
```

```typescript
// Ann's move to Globex was recorded as 2022, but she joined in 2025
const globex = await graph.relations.create("person:ann", "WORKS_AT", "company:globex", { event_time: "2022-01-01" });
const fixed = await graph.relations.correct(globex.id, { event_time: "2025-01-01" });
fixed.relation; // the corrected version
fixed.changed; // ids whose validity changed, such as the Acme relation
```

- It corrects the current version, or the one `revision=` names. A retired
  relation fails with `relation_invalidated`, as `update` does. A T at or
  after the next revision's start, or the version's own end, fails with
  `invalid_argument` and `field="event_time"`, since that version would then
  answer no `as_of` read.
- Calling it again with the same T writes nothing new but settles the
  endpoints again, so it finishes a correction that a failure left half
  written on an auto-commit store such as Kuzu.
- Under `contradiction="supersede"`, the relations it retired at a
  [max_count](schema.md#contradictions) endpoint are retired from T instead,
  so `as_of` between the old and the new start returns them again. Moving the
  start earlier retires what it now overlaps, as an insert at T would.
- The old time is kept in the version's `corrections` (`event_time`, `at`), so
  a [`known_at`](retrieval.md#as-the-graph-knew-it) read from before the
  correction still sees it.
- An insert that gives the old time again, such as the next import of the source
  that had it wrong, keeps the corrected start. An insert with any other
  `event_time` [moves the relation](schema.md#contradictions) as before. To go back to the old
  time, call `correct` with it.
- TypeScript: `graph.relations.correct(id, { event_time, revision })`. CLI:
  `selfgraph relation correct ID --event-time T [--revision N]`. MCP:
  `correct_relation` (write profile).
- `preferences.correct(id, event_time=, revision=)` does the same for a
  preference: moving any of its versions also moves the retirement of the
  opposite stance it retired to the preference's new start, or brings that
  stance back when it now took effect later. `decisions.correct(id, event_time=)` sets a decision's
  `event_time`, which keeps no versions, so it matches
  `decisions.update(id, event_time=)`.

### Ending a relation

A relation can stop being true with nothing replacing it, such as a board seat
someone left or a contract that expired. `end(id, at=T)` retires its current
version at T, keeping its history:

```python
seat = await graph.relations.create("person:ann", "BOARD_MEMBER_OF", "org:acme", event_time="2001-03-01")
ended = await graph.relations.end(
    seat.id, at="2004-03-01", evidence=[{"source_id": "doc:filing", "quote": "Ann resigned from the board"}]
)
ended.invalidated_at   # 2004-03-01, with no invalidated_by
ended.invalidated_reason   # "ended"
```

```typescript
const seat = await graph.relations.create("person:ann", "BOARD_MEMBER_OF", "org:acme", { event_time: "2001-03-01" });
const ended = await graph.relations.end(seat.id, {
  at: "2004-03-01",
  evidence: [{ source_id: "doc:filing", quote: "Ann resigned from the board" }],
});
ended.invalidated_at; // 2004-03-01, with no invalidated_by
```

- `evidence` takes the same records as `update`, such as the quote saying it
  ended. They are added to the relation's evidence, listed by
  `relations.evidence(id)`, and counted in the ended version's `source_count`.
- `as_of` and range reads (`valid_from`, `valid_to`) after T, and `retrieve`
  with `as_of`, no longer return it. Reads before T still do.
- At T the relation releases its [max_count](schema.md#contradictions) slot.
  With `contradiction="supersede"`, if a newer relation displaces it before
  its scheduled end, it ends when the replacement takes effect. An earlier
  `known_at` still sees the original schedule. A replacement starting at or
  after T leaves the end unchanged. The newest statement ranks first, whether
  or not its relation has a scheduled end. Certified relations keep their
  scheduled end and warn with `certified_kept`; shortening an uncertified
  scheduled end returns a supersession warning. A later explicit end recorded
  after a future supersession does not extend the relation past the
  supersession. If the replacement is deleted or moved beyond T, the original
  explicit end still applies. The relations it retired stay retired.
- `at` defaults to now. A T in the future keeps the relation current until then.
  A T at or before the version's start fails with `invalid_argument` and
  `field="at"`. Ending a retired relation fails with `relation_invalidated`.
- Inserting it again with a later `event_time` makes it current again as the
  next revision. One with an earlier `event_time` restates history and leaves it
  ended.
- `unmerge` moves an ended relation back ended.
- TypeScript: `graph.relations.end(id, { at, evidence })`. CLI:
  `selfgraph relation end ID [--at T] [--evidence JSON]`. MCP: `end_relation` (write profile).

## Preferences

A preference records that a subject prefers or avoids a value entity along a key.
It has an optional `strength` from 0 to 1. Preferences are versioned like
relations.

```python
pref = await graph.preferences.create("person:jane", "database", "company:acme", stance="preference", strength=0.9)
await graph.preferences.list("person:jane")   # one subject; no argument lists every subject
await graph.preferences.update(pref.id, strength=0.5)
await graph.preferences.update(pref.id, clear=["strength", "about_entity"])
await graph.preferences.versions(pref.id)   # every version, newest first
async for item in graph.preferences.iterate("person:jane", key="database", stance="disinterest"):
    print(item.id)
```

```typescript
const pref = await graph.preferences.create("person:jane", "database", "company:acme", {
  stance: "preference",
  strength: 0.9,
});
await graph.preferences.list("person:jane"); // one subject; no argument lists every subject
await graph.preferences.update(pref.id, { strength: 0.5 });
await graph.preferences.update(pref.id, { clear: ["strength", "about_entity"] });
await graph.preferences.versions(pref.id); // every version, newest first
for await (const item of graph.preferences.iterate("person:jane", { key: "database", stance: "disinterest" })) {
  console.log(item.id);
}
```

`list` and `iterate` take the same filters: `key` and `stance` (`preference` or
`disinterest`). `versions` lists retired versions too, and
`newest_first=False` turns the order around.

**Keys.** A key is NFKC-normalized and casefolded like an entity name, with `İ`
folded to `i`, and stored in that form. So `Database`, `DATABASE`, and
`database` are one key: they share preference ids, an opposite stance on any of
them retires the other, and `list(key=...)` matches all of them. A graph written
before keys were folded keeps a key such as `Database` as written; reinsert its
sources into a fresh namespace to fold it.

**Changed preferences.** Stance and value are part of a preference's id, so a
changed mind is a new preference. When a preference is created or upserted:

- A current preference with the opposite stance on the same subject, key, and
  value is retired, with a `preference_superseded` warning. The two stances
  rank by effective time (`event_time`, else when written), like relations
  (see [ranking and retirement](schema.md#ranking-and-retirement)): when the
  new one took effect earlier, it is written as history instead, retired at
  the other's effective time, and the other stays current. `get` and `list`
  stop returning it, `versions` still does, and `update` fails with
  `preference_invalidated`. Creating it again reasserts it as its next revision
  and retires the other stance in turn. So does an undated insert from a source
  that never stated it. Inserting the same source again, or facts without a
  source, changes nothing. When `preferences.delete`, a source edit or a source
  removal takes the other stance away, it comes back on its own if a current
  source or a hand write still states it (see [replacing a
  source](inserting.md#replacing-a-source)). If nothing did when the other stance
  was deleted, the next insert that states it makes it current.
- Opposite stances in one insert also rank by effective time, whichever is
  listed first. A stored preference that the insert moves to another time
  ranks by the new one. When the times differ, `InsertResult.preferences`
  includes both stances in input order. When the times are equal or both are
  missing, the last stance listed wins, and only that one is written and
  returned, without a warning, unless the insert moves the other one from a
  later stored time.
- Current preferences with the same stance and key but another value stay
  current, and the new one carries a `preference_value_changed` warning naming
  them. `retrieve` marks them as a [conflict](retrieval.md#conflicting-facts).
  Delete the older one if the new value replaces it. A [replaced
  source](inserting.md#replacing-a-source) that retires the older value in the
  same write gives no such warning.

The warnings are on the returned preference (or the insert result) and the
`selfgraph` logger.

### Clearing fields

On preferences, relations, and decisions, `None` (`null` in TypeScript) leaves a
field unchanged. Use `clear=[...]` to remove values. Preferences accept
`strength`, `about_entity`, and `event_time`. Decisions accept `actor_entity`,
`summary`, `rationale`, `outcome_entity`, and `event_time`, plus
`alternative_entities` and `steps` to empty those lists. Relations accept property
keys; `remove_properties` remains a back-compatible alias for `clear`, and keys
from both options are removed. Relation `update_many` accepts the same alias.

Clearing a field that is not clearable, or setting and clearing one field, raises
`ValidationError`.

## Decisions

A decision trace records a choice: its steps, rationale, outcome, and
alternatives. It is updated in place, not versioned. The outcome cannot also be
an alternative: `create` and `update` refuse it, and an insert drops that
alternative with an `outcome_in_alternatives` warning.

```python
step = await graph.relations.create("person:jane", "COMPARED", "company:acme")
await graph.decisions.create(
    "Picked the backend",
    steps=[step.id],
    rationale="best temporal support",
    outcome_entity="company:acme",
)
```

```typescript
const step = await graph.relations.create("person:jane", "COMPARED", "company:acme");
await graph.decisions.create("Picked the backend", {
  steps: [step.id],
  rationale: "best temporal support",
  outcome_entity: "company:acme",
});
```

- In Python every field after `title` is keyword-only.
- `steps` defaults to `[]`. Each is the id of an existing relation, possibly
  retired. They are kept in order and not checked to form a path.
- `retrieve` collects a decision with or without steps: through a step relation
  it keeps, or through its actor, outcome, or an alternative entity it reaches.
  A reversed decision is still collected, and its context line carries the
  `[reversed]` header mark.
- Each status change, by an update or a [source that stops stating
  it](inserting.md#replacing-a-source), appends the old status and when the new
  one was written to `status_history`, oldest first. `as_of` and `known_at`
  reads before a change show the status it replaced.
- `status` defaults to `"completed"`.
- `summary` and `rationale` are free text and may hold tabs and line breaks.
  Any other control character, or an unpaired surrogate, raises
  `ValidationError`, and `insert.text` drops an extracted decision that holds
  one with an `extraction_partial_failure` warning.
- The derived id hashes the actor and title. A second `create` with both equal
  raises `ConflictError`, while `insert.facts` and `insert.text` update the
  stored decision. Use distinct titles or an explicit `id` for distinct decisions.
- An insert that restates a stored decision keeps every field it leaves out. A
  missing field or an empty `steps` or `alternative_entities` keeps the stored
  value, and a given one replaces it, except over MCP in the
  [`core` profile](mcp.md#argument-rules), and in an
  [export](exports.md#export-as-facts) older than the stored decision. A new decision without a `status` is
  `"completed"`, and so is one without a `status` that was `reversed` only
  because its [source stopped stating it](inserting.md#replacing-a-source).
  `DecisionTraceInput.status` is therefore `None` until the insert fills it. To clear a field, use `decisions.update(clear=[...])`.
- An insert with a `source_id` does not change a decision that was also written by
  hand, with `create` or an insert without a source. It keeps every stored field,
  empty ones too, and a [`stored_kept`](errors.md#stored_kept) warning names the
  decision and the fields the source gives other values. The source still counts as
  evidence, and retiring it leaves the decision as you wrote it. Use
  `decisions.update` to take the source's values.

## Sources

Every `source_id` an insert or a sync wrote is a source. `graph.sources` lists
them, reads one, checks its quotes against its current text, retires one, and
erases one, whether it came in as text, as facts, or as a synced file.

```python
page = await graph.sources.list(limit=50)
crm = await graph.sources.get("crm-export-2024")
print(crm.source_version, crm.entities, crm.relations)

check = await graph.sources.check_quotes("crm-export-2024", "Ann now advises Globex.")
for drift in check.drifted:
    print(drift.relation_id, drift.status, drift.evidence.quote)

result = await graph.sources.retire("crm-export-2024")
print(result.source_diff.retired, result.warnings)

plan = await graph.sources.erase("crm-export-2024", dry_run=True)
print(plan.erased, plan.passages)
await graph.sources.erase("crm-export-2024")
```

```typescript
const page = await graph.sources.list({ limit: 50 });
const crm = await graph.sources.get("crm-export-2024");
console.log(crm?.source_version, crm?.entities, crm?.relations);

const check = await graph.sources.checkQuotes("crm-export-2024", "Ann now advises Globex.");
for (const drift of check.drifted) console.log(drift.relation_id, drift.status, drift.evidence.quote);

const result = await graph.sources.retire("crm-export-2024");
console.log(result.source_diff.retired, result.warnings);

const plan = await graph.sources.erase("crm-export-2024", { dry_run: true });
console.log(plan.erased, plan.passages);
await graph.sources.erase("crm-export-2024");
```

- A `SourceInfo` holds the source node `id`, the `source_id`, its
  `source_version` (the newest current version, `None` once retired), every
  version oldest first in `versions`, `created_at` of its first version,
  `retired_at`, and how many `entities`, `relations`, `preferences`, and
  `decisions` its current versions back.
- `get` returns `None` for a source the namespace never stored.
- `check_quotes` compares the evidence quotes stored for a source with the text
  you pass and writes nothing. It returns a `QuoteCheck` with `intact`, the
  number of quotes still in place, and `drifted`, one `QuoteDrift` per quote
  that is not, each with its `relation_id`, `status`, and stored `evidence`:

  | `status` | Meaning |
  |----------|---------|
  | `moved` | The text holds the quote once, at another place, given in `start_offset` and `end_offset`. |
  | `ambiguous` | The text holds the quote more than once, and not where it was. |
  | `changed` | The text no longer holds the quote, and its old place now reads something else. |
  | `gone` | The text no longer holds the quote, and it ends before the old place, or none was stored. |

  Quotes match as `insert.text` matches them, ignoring case and runs of
  whitespace, and the text is masked by the graph's `redact` or the call's own.
  A quote stored without offsets is intact when the text holds it once. Only
  quotes that back a current relation from a current version of the source, or
  that were added by hand, are checked, so run it before you insert the new
  text. Evidence with no quote is not counted. An unknown `source_id` that no
  evidence cites raises `NotFoundError`.
- `retire` does what `insert.sync` does for a removed file (see
  [Replacing a source](inserting.md#replacing-a-source)): a relation or
  preference only this source states is retired, a decision is marked reversed,
  one also written without a source stays current,
  and shared facts drop it from `source_count` and lose the property values only it stated.
  Entities lose the aliases only it added. No fact is deleted, so `as_of`
  before `at` still reads them. `at` defaults to now and may not be in the
  future. The result's `source_diff.retired` lists the retired relations and
  `warnings` carries one `fact_retired_by_source` per retired fact. Retiring a
  retired source changes nothing and returns an empty result. An unknown
  `source_id` raises `NotFoundError`.
- `erase` removes a source for good. It retires the source first, so shared
  facts drop it from `source_count`, then deletes every relation, preference,
  and decision that only this source wrote, with all their versions, and every
  entity that only it wrote and that no kept relation, preference, or decision
  references. A fact or entity also written without a source stays, with
  `source_count` 0, and so do the values that write gave, whichever of the two
  came first. A decision that uses a deleted relation as a step goes with it, as
  in `relations.delete`, and is listed in `erased`. Under `max_count`, erase
  follows the [delete rules](#updating-and-deleting) above. Withdrawn relations
  stay retired and still count for `as_of` until they ended. A relation the
  [LLM judge](schema.md#llm-judged-contradictions) retired for a deleted one can
  come back from its own start and counts in `restored_relations`.
  A preference that a deleted opposite stance had superseded comes back from its
  own start too.
  An entity made with `entities.create` is never deleted, even when
  this source was its only mention: erase removes only what the source wrote,
  so the entity stays with `source_count` 0. Merging a created entity into
  another keeps the survivor the same way. Every merge record that moved this
  source's evidence, or that keeps a value only it stated of a preference or
  decision, is deleted too, so a later `unmerge` of it raises `NotFoundError`
  instead of bringing back what the source wrote; the merge stays in place. An entity or relation that stays loses the property values
  and aliases only this source stated, in every version and in the entity's
  earlier property sets: a property goes back to the newest value another
  source states for it, or is dropped when none does, and a value written
  later by hand or by another source stays. The same goes for a preference's
  `strength`, `about_entity`, and properties, and a decision's `summary`,
  `rationale`, and `outcome_entity`. Each evidence record keeps the
  values its source stated, which is how erase tells them apart. A value a source
  changed counts as its own only until then. Erase also cleans the relation
  versions a tombstone keeps after a delete or a prune. Tombstones and changed
  values stored by an earlier release stay as they are. Then it deletes
  the source's evidence, passages, versions, and the source itself, so `as_of`
  and `search` no longer see them. The
  `SourceEraseResult` carries the `DeleteResult` counts, `erased` (the ids of
  the facts deleted), `source_versions`, `passages`, and `evidence`. With
  `dry_run=True` it fills `erased` and those three counts and writes nothing.
  An unknown `source_id` raises `NotFoundError`. Tombstones of the deleted
  entities and relations stay, as for any delete, with each relation's versions
  but without their properties. On SQLite the erased text also leaves the
  database file once the graph is closed; see [backends](backends.md).
- TypeScript takes the same calls: `graph.sources.list({ limit })`,
  `graph.sources.get(id)`, `graph.sources.checkQuotes(id, text, { redact })`,
  `graph.sources.retire(id, { at })`, and
  `graph.sources.erase(id, { dry_run })`.
- The CLI has `selfgraph source list`, `source get ID`, `source check ID FILE`
  (`-` reads the text from stdin), `source retire ID`, and
  `source erase ID --yes` ([CLI](cli.md#commands)). The MCP server has
  `list_sources`, `get_source`, and `forget_source` ([MCP](mcp.md#tools)).

## Listing and iterating

```python
page = await graph.entities.list(type="Company", limit=50)
next_page = await graph.entities.list(type="Company", cursor=page.next_cursor)

async for entity in graph.entities.iterate(type="Company"):
    print(entity.name)
```

```typescript
const page = await graph.entities.list({ type: "Company", limit: 50 });
const nextPage = await graph.entities.list({ type: "Company", cursor: page.next_cursor });

for await (const entity of graph.entities.iterate({ type: "Company" })) console.log(entity.name);
```

`list` returns one `Page`. Pass its `next_cursor` to read the next. `iterate`
follows the cursor for you. Pass `None` as the cursor to start.

`limit` is the page size: 1 to 1000, default 50. A larger one raises
`ValidationError: limit must be <= 1000`. On `iterate` it is the size of each
page it reads, not a cap: `iterate` yields every match.

A page iterates over its items and has their length: `for entity in page` and
`len(page)` in Python, `for (const entity of page)` and `page.length` in
TypeScript. Its JSON is still `{items, next_cursor}`, and a list has no total.
To count, use `count`, which takes the type filter `list` does:

```python
await graph.entities.count(type="Company")   # 12
await graph.relations.count(type="WORKS_AT")  # current relations, as list returns them
```

On SQLite, Kuzu, LadybugDB, Neo4j, Memgraph, and FalkorDB `count` is one grouped
query. On HydraDB and Postgres, and for relations while a scheduled fact is
pending, it reads the matching items page by page.

Cursors are opaque:

- For entities, relations, preferences, decisions, and sources, a cursor marks the last id
  returned (keyset paging in id order) and carries the listing's filters.
  Deleting or adding items while you iterate never skips or repeats one. Offset
  cursors from earlier releases are no longer accepted.
- `evidence` and `merges` page by offset.

An empty or malformed cursor raises `ValidationError: invalid cursor '...'`. So
does a relation, preference, or decision list cursor whose id has another kind's
prefix, and a keyset cursor passed with other filters than the listing that
returned it, such as a `type="Person"` cursor passed to `list(type="Company")`.
All of these carry the `invalid_cursor` code. Filters that only differ in
spelling, such as `type="KNOWS"` and `type="knows"` or `person:ann` and
`Person:Ann`, share a cursor.

List filters are validated like writes: `decisions.list(status="zzz")` and
`preferences.list(stance="zzz")` raise `ValidationError`.
An empty `relations.list(type="")` raises the same `ValidationError` as a blank type, so it never lists every relation. `type=None` means no filter.
