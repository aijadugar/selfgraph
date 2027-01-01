# Entity resolution

Entity resolution merges a new entity into a stored one when their IDs or names
indicate they refer to the same thing. It uses entity aliases, the alternate
names for individual entities. It runs on insert and records reversible merges.
The [level](tiers.md) `balanced` selects the `default` resolution tier.

Over MCP: `find_entities`, plus `merge_entities`, `unmerge_entity`, and `entity_merges`
with the [`write` tools](mcp.md#tool-profiles). In a shell: `selfgraph entity find`,
`merge`, `unmerge`, `merges`.

You may not need it. [Id derivation](resources.md#ids) already collapses "Acme
Inc", "Acme Corp", and "ACME" into one `company:acme`, with no merge record.

## Modes

Set the mode on the graph, or override it on one insert:

```python
from selfgraph import SelfGraph, SQLiteStore

store = SQLiteStore("graph.sqlite")
facts = {"entities": [{"type": "Company", "name": "Acme Inc"}]}
text = "Jane Doe joined Acme."
graph = SelfGraph(store, resolver="default")
result = await graph.insert.facts(facts)
await graph.insert.text(text, resolver="exact")
```

| Mode | What merges |
|------|-------------|
| `exact` | Nothing beyond derived ids. Runs no extra queries. The mode at `level="light"`. |
| `default` (default) | An id match, a shared external id, or a name or eligible alias match. LLM-free and deterministic. Same as `DefaultResolver()`. |
| `fuzzy` | Everything `default` merges, plus same-type names whose lexical similarity reaches 0.92, also within one insert. LLM-free. Same as `DefaultResolver(fuzzy=True)`. |
| `llm` | Everything `fuzzy` merges, plus pairs in a similarity band that the configured LLM confirms. Needs `llm=`. |

`resolver` also takes a configured `DefaultResolver`, `LLMResolver`, or a
[custom resolver](#custom-resolvers). `resolver="llm"` without an LLM raises
`ValidationError` when the graph is built.

## Which entities are resolved

Resolution runs inside the insert, after validation and the schema check and
before anything is written.

An entity is a candidate when both hold:

- It has no explicit `id`. An entity you give an id is never merged, so omit `id`
  in facts you want resolved.
- Its derived id is not already stored. A known id is a plain upsert.

The resolver, built in or custom, is offered exactly these entities for each
candidate:

1. Every stored entity of a compatible type, ordered by id.
2. Then the compatible entities earlier in the same insert, unless the resolver
   sets `within_batch` to false.
3. For a candidate of type `Thing` (the extraction fallback for a name the
   entity pass did not list, see [With an LLM](inserting.md#with-an-llm)), also entities of
   other types, stored or in the same insert, whose name or eligible alias matches its
   name or an eligible alias, ignoring case. So `thing:robert-johnson` folds into
   `person:robert-johnson`. A typed candidate is never offered a `Thing`.

It never sees the rest of the namespace.

Types are compatible when they match case-sensitively after NFC normalization and
whitespace stripping. With a [schema](schema.md), a type is also compatible with
its `parent` ancestors and descendants. A `Manager` and a `Person` can merge, but
siblings never do.

| Resolver | Reads per insert |
|----------|------------------|
| Default (`fuzzy=False`) | Stored entities that share a folded name, alias, or external id. Kuzu and HydraDB use a key index; Neo4j, Memgraph, and FalkorDB use indexed `EntityKey` nodes. |
| Fuzzy, LLM, or custom | Every stored entity once, in pages, with no cap. |

A custom resolver is handed every compatible entity, so memory grows with their number.
The built-in ones get a shortlist: the entities above, plus same-type entities whose name
could reach the lowest similarity the resolver acts on. The shortlist never drops a merge
the full list would make.

## DefaultResolver

`DefaultResolver(fuzzy=False, threshold=0.92)` scores each compatible entity by
the first signal that fires:

| Signal | Confidence | Reason |
|--------|------------|--------|
| The candidate's id equals the entity's id. | 1.0 | `id` |
| The candidate and the entity share an external id key with the same value. Keys and values are never blank: inserts, `create`, and `update` reject them. | 1.0 | `external_id` |
| The candidate's name or an eligible alias matches the entity's name or an eligible alias, after NFKC normalization and case folding. | 0.95 | `alias` |
| Same type, and the lexical similarity of a candidate name or eligible alias and an entity name or eligible alias reaches `threshold`. Only with `fuzzy=True`. | the best score | `similarity` |

An alias that starts with `the`, `a`, `an`, `this`, `that`, `these`, or
`those` (ignoring case), or whose cased letters are all lowercase, cannot
trigger an alias or similarity merge on its own. Modern Georgian is treated as
uncased for this check. These aliases are still stored and searchable with
`entities.find`.

The highest confidence wins. A tie goes to the lexicographically smallest id. A
name match and an alias match score the same. So a candidate with alias `Jane`,
facing `person:jane` (alias `Jane`) and `person:jane3` (named `Jane`), merges
into `person:jane`.

Lexical similarity is the higher of two scores: Jaro-Winkler over the
case-folded names, and the Jaccard overlap of their content tokens. The overlap
ignores word order, so `Wei Li` and `Li Wei` match. For names that do not fold
alike it counts at most 0.92, below an exact match, so such a pair merges at the
default threshold and not above it.

With `fuzzy=True` an entity can also merge into one earlier in the same insert
(`within_batch`). Without it, only stored entities are targets.

Fuzzy clusters do not depend on insert order. When a candidate matches more than
one same-type entity, it merges into the strongest. After the insert writes, the
other matches merge into that survivor too, as
[`entities.merge`](#merging-stored-entities-by-hand) would, each with its own
record (with the reason and confidence of its match) and `entity_merged`
warning in `result.merges` and `result.warnings`, naming the insert's
`source_id`. Each such merge happens as its match joins the two groups. So
`Micrsft`, `Microsft`, and `Mikrosft`, where only neighbours are similar, end as
one entity in every order; only the survivor's id depends on it. Two groups whose external ids clash, or a
match whose group has a certified relation, stay apart. A candidate that a
strict schema drops merges nothing.

### Names that never merge by similarity

A similarity merge, and an `LLMResolver` question, also needs the names to carry
the same distinguishing tokens (`distinct_names`). Id derivation is unaffected.

| Rule | Kept apart |
|------|------------|
| Digit runs of the case-folded names, each with the letters right after it, must be identical as multisets. | `Employee1` and `Employee2`, `Project 12` and `Project 13`, `Server00` and `Server0`, `GPT-4` and `GPT-4o`, `3rd Avenue` and `3 Avenue` |
| When both names have single letters, those must match. A single letter is a one-letter word or a lone capital that ends a word after a letter that is not a capital. | `Model A` and `Model B`, `CompanyA` and `CompanyB` (but `John F Kennedy` and `John Kennedy`, or `CompanyA` and `Company A`, can merge) |
| Generational and regnal suffixes `Jr`, `Sr`, and the Roman numerals `II` to `XXXIX` must match. | `Bobby Tables Jr` and `Bobby Tables`, `Henry Ford II` and `Henry Ford III`, `Henry VII` and `Henry VIII`, `Louis XV` and `Louis XVI` |
| The `+`, `#`, `%`, and `!` symbols, read as the words `plus`, `sharp`, `percent`, and `bang`, and a minus sign before a number, read as `minus`, must match. | `C`, `C++`, and `C#`, `A` and `A+`, `-5` and `5`, `Churn 50%` and `Churn 50` (but `C++` and `C plus plus` can merge) |
| A dot that starts a word, read as the word `dot`, must match. | `.NET` and `NET` (but `.NET` and `Dot NET` can merge) |
| When both names have several words, every word of the shorter one (of both, at equal length) needs a counterpart in the other. | `Katherine Zorkfuzzy` and `Katherine Zorkdefault` |
| Without an LLM to confirm it, two one-word names, or two similar words, must differ by a misspelling, not only start alike. | `Austria` and `Australia`, `Niger` and `Nigeria`, `Bank of Austria` and `Bank of Australia` (but `Microsoft` and `Microsft` can merge) |
| Without an LLM to confirm it, every word of both names needs a counterpart in the other, one-word names included, except an initial before another word and the corporate suffixes of [organization names](resources.md#ids). Names that differ only in where the words are split pass. | `Photoshop Pro` and `Photoshop`, `Windows 10 S` and `Windows 10`, `Mary Smith-Jones` and `Mary Smith`, `John Fitzgerald Kennedy` and `John Kennedy` (but `John F Kennedy` and `John Kennedy`, or `Wal Mart Stores` and `Walmart Stores`, can merge) |

A counterpart is a word it starts with or that starts with it, such as `Jon` and
`Jonathan` or the initial `J`. It can also be a word whose Jaro-Winkler
similarity reaches the threshold: `threshold` for `DefaultResolver`, the band's
bottom for `LLMResolver`.

Words differ by a misspelling when their Jaro similarity, without Winkler's
bonus for a shared start, reaches the threshold. They also do when Jaro-Winkler
reaches it and few letters have no match in the other word: one, or one in six
of a word of 12 letters or more. `entities.find` with `fuzzy` and
`maintenance.duplicate_entities` apply the same check. `LLMResolver` applies it
to pairs at or above the band's top, which it then neither merges nor asks about.

Examples:

- `Jonathan Smithers` and `Jonathon Smithers` (similarity 0.976) merge under
  `fuzzy`.
- `Jon Smithers` and `Jonathan Smithers` pass the word check but score 0.873,
  below the default 0.92. They merge only with a lower threshold, such as
  `DefaultResolver(fuzzy=True, threshold=0.85)`, or when an `LLMResolver`
  confirms them.

Spelling alone never ties a nickname or an acronym to the full name, so `Bob Smith`
and `Robert Smith`, or `IBM` and `International Business Machines`, stay two
entities under `fuzzy`. Give one an alias that names the other, the same external
id, or join them with [`entities.merge`](#merging-stored-entities-by-hand).

## LLMResolver

`LLMResolver(llm, band=(0.8, 0.92), max_questions=3)` decides lexically first.
The `default` signals, and similarity at or above the band's top, merge without
asking.

For same-type names whose similarity falls in `[low, high)`, it asks the LLM a
strict yes/no question, highest similarity first, at most `max_questions` times
per candidate. It merges on the first yes, with reason `llm` and the similarity
as confidence. It also merges within one insert.

The question has one line per mention. Line breaks and control characters in
types, names, and aliases are escaped there, so stored text cannot add a line.

Below the band nothing is asked, so the LLM never merges an entity without a
lexical candidate. Pairs that fail the [word check](#names-that-never-merge-by-similarity)
are never asked either. `Bill Gates` and `William Gates` score 0.81, inside the
band, but `Bill` has no counterpart in `William`, so they stay apart. Link such
names with an alias or a shared external id.

## Custom resolvers

Any object with an async `resolve(candidate, existing)` method works as
`resolver`.

```python
from collections.abc import Sequence

from selfgraph import Entity, EntityInput, ResolutionDecision, SelfGraph


class TickerResolver:
    async def resolve(self, candidate: EntityInput, existing: Sequence[Entity]) -> ResolutionDecision:
        ticker = candidate.properties.get("ticker")
        for ent in existing:
            if ticker and ent.properties.get("ticker") == ticker:
                return ResolutionDecision(target_id=ent.id, confidence=1.0, reason="ticker")
        return ResolutionDecision()


graph = SelfGraph(store, resolver=TickerResolver())
```

- `candidate` is the `EntityInput`.
- `existing` holds the compatible stored entities as `Entity` models, plus the
  same-insert ones unless the resolver sets `within_batch = False`.
- It returns `ResolutionDecision(target_id, confidence, reason)`. `target_id` is
  the id of one offered entity to merge into, or `None` to keep the candidate.
- A merge needs `confidence` and `reason`, which go into the merge record. With
  no `target_id` both are optional.

These raise `ValidationError`: returning anything else, a merge missing either
field (the error names it), or an id that was not offered.

In TypeScript the method is `resolve(candidate: ParsedEntityInput, existing:
readonly Entity[]): Promise<ResolutionDecision>`. It returns `{ target_id,
confidence, reason }`, or `{ target_id: null }` for no merge.

## What a merge does

- The survivor keeps its id, name, and type.
- The candidate's name and aliases become survivor aliases.
- The candidate's external ids and properties fill only keys the survivor lacks.
- Every reference to the candidate in the same insert is rewritten to the
  survivor: relation endpoints, preference entities, and the decision actor,
  outcome, and alternatives. Derived relation, preference, and decision ids, and
  decision steps, follow.
- `result.entities` lists each stored entity once, at its first input's
  position.

Each merge adds a record to `result.merges`. A new merge also adds an
`entity_merged` warning with the id in its `merge_id`; an insert that repeats a
stored merge does not:

```text
entity person:jd merged into person:jane-doe (alias, confidence 0.95, merge id entitymerge:...); undo with unmerge
```

A merge can turn a relation into a self-loop, such as `jane LIKES j` when `j`
merges into `jane`. That relation is dropped with a `merge_self_loop` warning,
along with decision steps naming it. The merge record keeps it, so unmerging
restores it.

## Merge records and unmerge

```python
page = await graph.entities.merges("company:international-business-machines")
result = await graph.entities.unmerge(page.items[0].id)
```

A merge record holds:

- the survivor and absorbed ids, and the absorbed input;
- the reason and confidence, and in `matched` what matched: the candidate's
  and the entity's name or alias (or the two names for `similarity` and
  `llm`), the external id as `system=id`, or the id; empty for a merge by hand;
- `note` and `actor`, as given to `entities.merge`;
- `source_id` (the first source) and `source_ids`;
- exactly what the merge added to the survivor (`added_aliases`,
  `added_external_ids`, `added_properties`), and the survivor's aliases it
  respelled with a capital letter (`replaced_aliases`), which `unmerge` puts back;
- each rewritten relation, preference, and decision, in its original and
  rewritten form, with the `evidence` of a relation dropped as a self-loop.

Inserting the same merge again updates the one record. Merging the same pair again
after an unmerge writes a new record, and the reverted one moves to an id of its
own, so `entities.merges` and `diff` still list the earlier merge and its undo. A repeat's aliases,
external ids, and properties fold into the absorbed input as an upsert of the
absorbed id would fold them, so unmerging restores them too.

`unmerge` does the following:

- Recreates the absorbed entity, with the evidence the merge wrote on the
  survivor (restoring its `source_count`) and the merge's `created_at`. The
  survivor drops that evidence and recounts its `source_count`, unless a direct
  statement or another live merge wrote the same row. An entity created under
  the absorbed id since the merge keeps its own external ids and property
  values; the absorbed ones fill only missing keys.
- Removes from the survivor only what the merge added. Its aliases, external ids,
  and properties end up exactly as they were before.
- Moves each rewritten object back between its original endpoints, with the
  current properties and event time, and deletes the redirected one. An object
  that existed before the merge stays, and the original is added beside it.
- Moves exactly the evidence the merge carried. Evidence stated directly, or carried by
  another merge, stays on the survivor.
- Keeps a survivor relation that still has such evidence, or that another live merge
  rewrote, with its `source_count` recounted.
- Keeps decision steps on the relations they name. A step list edited after the merge is
  kept as edited.
- Puts a relation from before the merge back to its earlier revision, when only the merge
  wrote after it, nothing certified the merge's version, and nothing else backs it. A
  certification the merge ended comes back with it. One the merge made current again goes
  back retired, and what current sources stated of it since is then applied as if there had
  been no merge: it comes back only if that would have brought it back, and `max_count` is
  settled under the graph's `contradiction` mode.
- Never brings back a fact a [replaced source](inserting.md#replacing-a-source) withdrew
  or [`relations.end`](resources.md#ending-a-relation) ended.
  One stated by hand after that stays current.
- Makes current again what the merge retired: relations retired by a `max_count` cap
  that their endpoint is no longer over, by a contradiction, or the [LLM judge](schema.md#llm-judged-contradictions),
  and preferences superseded by a moved opposite stance.
- Retires again a preference that only `entities.merge` had made current, unless it was
  stated again after the merge.
- Moves back a retired relation with the versions and evidence the
  merge carried. What was stated on the survivor since the merge stays there, as
  a history of its own numbered from revision 1.
- Refuses, with `ValidationError` and before writing anything, when a relation
  it would move is [certified](trust.md#certification). The mark verified the
  merged endpoints, so uncertify the relation first.
- Refuses, with `ConflictError` and before writing anything, when a fact written
  since the merge holds the id a moved retired relation would take back.
- Refuses, with `ValidationError` code `merge_order` and before writing
  anything, while a later live merge absorbed this merge's survivor or moved a
  relation, preference, or decision this merge wrote. The message names the
  newest such merge. Unmerge chained merges newest first.
- Where another live merge rewrote the same object, updates that merge's record
  to undo from the new place. Unmerging every merge of an insert, in any order,
  leaves exactly what the insert would have written without them.

The record stays, marked with `reverted_at`. `entities.merges` still lists it, so
a record with `reverted_at` set is no longer live. Unmerging it twice raises
`ValidationError`. `unmerge` takes a merge id (`entitymerge:...`); an entity id
raises `NotFoundError` saying so.

`entities.merges` with the id of an absorbed entity, which no longer exists, lists
the merges that absorbed it. Other calls given that id raise `NotFoundError`
naming the survivor and the merge id of the live merge that absorbed it.

Deleting the survivor, or an entity whose id a merge absorbed, deletes those merge
records. A later merge of the same pair starts fresh.

### Merging stored entities by hand

```python
res = await graph.entities.merge("company:acme", "company:acme-widgets")
```

`entities.merge(survivor_id, absorbed_id)` merges two entities already in the
graph exactly as a resolver merge does. The survivor keeps its id, name, type,
and values. The absorbed entity adds its name and aliases as aliases, fills
missing external ids and properties, and its current relations, preferences,
decisions, and evidence move to the survivor. A moved relation the survivor
already has keeps the survivor's properties, and the absorbed one fills only
missing keys. A moved preference or decision the survivor already has (same
key and value, or same title) keeps the survivor's as it is, so unmerge leaves
it unchanged and brings the absorbed one back beside it. It returns an
`InsertResult` with
the survivor, the moved objects, the record, and the `entity_merged`,
`merge_self_loop`, and conflict warnings.

The record has reason `manual` and confidence 1.0, so `entities.merges` lists it
and `unmerge` reverses it. `note` and `actor` are kept on the record, and
`dry_run=True` writes nothing and returns the survivor as it would be and the
unstored record, whose `rewrites` list every relation, preference, and decision
that would move, with the warnings the merge would give; a merge that would fail
raises the same error.

```python
plan = await graph.entities.merge("company:acme", "company:acme-widgets", dry_run=True)
res = await graph.entities.merge("company:acme", "company:acme-widgets", note="same company", actor="ops")
```
 With `contradiction="supersede"`, moving facts settles
capped relation endpoints and opposite preference stances by event time. Unmerge
restores facts retired by the merge. In the `warn` and `llm` modes both facts stay
current, and each moved one gets a `contradiction` warning that names the other;
the LLM judge does not run. Values that differ under one preference key get
`preference_value_changed`. `off` keeps both with no warning. When an insert joins
stored entities, conflicts between them stay current with the same warnings in
every mode but `off`. Unmerge writes the facts the merge moved back with checks off in every mode.

- Both entities must exist (`NotFoundError`) and differ (`ValidationError`).
- Their types must be compatible as for a resolver merge: the same, or related
  through the schema's `parent` or aliases (`ValidationError`). To join
  `organization:acme` and `company:acme`, declare one type as a `parent` or
  alias of the other in the schema and merge them; a retype to the other type
  fails, since both ids end in the same name. To fix an entity stored under the
  wrong type with no entity of the same name there, use [`entities.retype`](resources.md#changing-an-entitys-type).
- The survivor cannot be a [placeholder](inserting.md#references-to-entities-not-yet-inserted),
  since writing into it would fill it. A placeholder can be absorbed.
- A certified relation of the absorbed entity is refused, as `unmerge` refuses one.
- Older relation and preference versions of the absorbed entity go with it, as
  on delete, so `unmerge` restores its current facts.
- An earlier merge into the absorbed entity, or one that wrote a moved object,
  keeps its record as it is. The moved evidence remembers that merge, so after
  this merge is unmerged the earlier one undoes exactly. Until then `unmerge`
  refuses the earlier one with `merge_order`.

To find candidates, [`maintenance.duplicate_entities`](maintenance.md#duplicate_entities)
lists stored entities the default resolver would merge, each group ready to pass
here a pair at a time.

## Looking up entities

### Which one do I want: find or search?

Use `entities.find` for identity lookup by name, alias, or external id. Use
[`graph.search`](retrieval.md#search) for ranked relevance across entities and
source passages. A role phrase is a search query; a known name is a lookup.

`entities.find(name, type=None, fuzzy=False, limit=10)` turns a name into the
entity ids it could mean, by the same rules `DefaultResolver` merges with, so a
lookup and a merge agree.

```python
await graph.entities.find("ann lee", type="Person")
await graph.entities.find("Jonathon Smithers", fuzzy=True)
```

Each match is `{entity, score, matched}`:

| `matched` | When | `score` |
|-----------|------|---------|
| `name` | The name equals the entity's name after NFKC normalization and case folding, or derives the entity's id under its type, as an insert that merges into it would: `Acme Incorporated` and `Acme` find `company:acme`. | 1.0 |
| `alias` | It equals one of the entity's aliases the same way. | 1.0 |
| `name` or `alias` | They are equal only once accents on Latin letters are dropped: `Jose Muller` finds `José Müller`. | 0.95 |
| `similarity` | Only with `fuzzy`: the lexical similarity of the names reaches 0.92 and `distinct_names` keeps them together. | the similarity |

Matches come highest score first, then declarations before `CallSite` entities, then by id, so a function
comes before the calls that use its name. `type` keeps one type and its
schema subtypes, ignoring case, and a schema alias matches its type. Deleted entities are never returned,
and neither is an entity whose evidence all comes from replaced source versions
and that no current relation names, such as a function of a deleted file.

`external_id={"crm": "42"}` looks up an external id instead of a name. It takes
one `{system: id}` pair, matched exactly as resolution compares external ids,
and each match has `matched` `external_id` and `score` 1.0. Pass a name or
`external_id`, not both; `fuzzy` works only with a name. TypeScript passes
`null` for the name: `entities.find(null, { external_id: { crm: "42" } })`.
A name or external id lookup reads the index resolution keeps, a key table on
SQLite; `fuzzy` reads every entity.

## CLI and MCP

| Task | CLI | MCP |
|------|-----|-----|
| Set the mode | global `--resolver`, or `SELFGRAPH_RESOLVER` | server setting |
| Override for one insert | `insert text --resolver`, `insert facts --resolver` | `resolver` argument of `insert_text` and `insert_facts` |
| Look up entities by name | `selfgraph entity find NAME [--type T] [--fuzzy] [--limit N]` | `find_entities` |
| Look up entities by external id | `selfgraph entity find --external-id SYSTEM=ID` | `find_entities` `external_id` |
| List merge records | `selfgraph entity merges ID` | `entity_merges` |
| Merge two stored entities | `selfgraph entity merge SURVIVOR ABSORBED` | `merge_entities` |
| Find stored duplicates | `selfgraph maintenance duplicate-entities [--type T] [--threshold X] [--limit N] [--max-comparisons M]` | `maintenance_duplicate_entities` |
| Reverse a merge | `selfgraph entity unmerge MERGE_ID` | `unmerge_entity` |

## TypeScript

The options and fields keep their Python names. Both SDKs score names and make
decisions identically, and a parity fixture checks it.

```ts
import { DefaultResolver, SelfGraph, SQLiteStore } from "@hydradb/selfgraph";

const store = new SQLiteStore("graph.sqlite");
const facts = { entities: [{ type: "Company", name: "International Business Machines" }] };
const graph = new SelfGraph(store, { resolver: "default" });
await graph.insert.facts(facts, { resolver: new DefaultResolver({ fuzzy: true }) });
const page = await graph.entities.merges("company:international-business-machines");
await graph.entities.unmerge(page.items[0]!.id);
```
