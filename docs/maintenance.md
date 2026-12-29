# Maintenance

`graph.maintenance` scores, prunes, merges, and renames what a graph holds.

Over MCP, with the [`admin` tools](mcp.md#tool-profiles): the `maintenance_*` tools. In
a shell: `selfgraph maintenance`.

| Operation | Does |
|-----------|------|
| [`decay`](#decay) | Scores how relevant each entity and relation still is. |
| [`prune`](#prune) | Removes what falls below a bar, orphaned entities, and old history. |
| [`dedupe_relations`](#dedupe_relations) | Merges duplicate relations. |
| [`migrate_attributes`](#migrate_attributes) | Renames, drops, or defaults entity properties. |
| [`rename_type`](#rename_type) | Renames an entity or relation type and moves its ids. |
| [`duplicate_entities`](#duplicate_entities) | Lists entities that name the same thing. Read only. |

Nothing runs on its own. The five write operations are dry runs by default. Pass
`dry_run=False` to write. `duplicate_entities` never writes.

```python
scores = await graph.maintenance.decay(half_life_days=30)
stored = await graph.maintenance.decay(half_life_days=30, dry_run=False)
plan = await graph.maintenance.prune(min_relevance=0.05)
done = await graph.maintenance.prune(min_relevance=0.05, dry_run=False)
merged = await graph.maintenance.dedupe_relations(dry_run=False)
renamed = await graph.maintenance.rename_type("Company", "Organization", dry_run=False)
groups = await graph.maintenance.duplicate_entities(type="Company")
```

## decay

`decay(half_life_days=30, now=None, dry_run=True)` scores every entity and
current relation. It returns a `DecayResult` with the score per id in
`entities` and `relations`, and each item's name and type in `entity_details`
(an `EntityLabel` each) and endpoints and type in `relation_details` (a
`RelationLabel` each). With
`dry_run=False` it stores each score as `relevance`, and the time as
`relevance_at`, and counts what it wrote. Both fields are `None` until the first
applied decay.

Python and TypeScript compute the same value:

```
age_days   = max(0, now - latest timestamp), counted in whole milliseconds
recency    = 0.5 ** (age_days / half_life_days)
n          = source_count, plus degree for an entity
frequency  = n / (n + 1)
relevance  = round_half_up(recency * (1 + frequency) / 2, 6 decimals)
```

- The latest timestamp is the later of `created_at` and `updated_at` for an
  entity, and of `created_at` and `event_time` for a relation.
- Degree counts the current relations that touch the entity.
- A score lies in `[0, 1)`. A brand-new relation from one source scores `0.75`.
  A brand-new item with no sources and no relations scores `0.5`.

The score is written in place. It creates no new relation version, leaves
`updated_at` and user properties untouched, and survives later entity updates. A
new relation version starts unscored. Rerunning with the same `now` writes
nothing. A `now` more than one minute in the future raises `ValidationError`.

Retrieval uses `relevance` only to break ties between seeds with equal keyword
scores.

## prune

`prune(min_relevance=None, older_than=None, types=None, relation_types=None, orphaned=False, retired_before=None, include_certified=False, max_delete=None, dry_run=True)`
removes entities and current relations that match every criterion given, and
compacts history with `retired_before`. At least one of `min_relevance`,
`older_than`, `orphaned`, or `retired_before` is required.

| Argument | Matches |
|----------|---------|
| `min_relevance` | Items whose `relevance` is below this, a number in `[0, 1]`. Items never scored, or written since `decay` scored them, do not match. A current relation like that keeps both its endpoints. |
| `older_than` | Items whose latest timestamp is before this time. A relation, current or retired, whose latest timestamp is not before it keeps both its endpoints. A time more than one minute ahead raises `ValidationError`. |
| `orphaned` | Entities that no current relation, current preference, decision, live merge record, or evidence record references. No relation matches. With `retired_before`, a relation version retired at or after that time keeps both its endpoints. |
| `types` | Narrows the entities to these entity types, ignoring letter case; with a schema, an alias matches its type. Subtypes are not included; name each one. Not a criterion on its own. |
| `relation_types` | Narrows the relations to these relation types, normalized like any relation type; with a schema, a type or alias matches the type and every alias of it. Not a criterion on its own. |

Each narrowing filter applies only to its own kind:

| Given | Entities matched | Relations matched directly |
|-------|------------------|----------------------------|
| Neither | all that meet the criteria | all that meet the criteria |
| Only `types` | those types | none |
| Only `relation_types` | none | those types |
| Both | those entity types | those relation types |

The relations of a pruned entity always go with it. So `types=["Tool"],
relation_types=["NOPE"]` still lists the matching `Tool` entities and their
relations.

An entity's age reads only its own timestamps, so with `older_than` a relation
version that is not older than the cutoff keeps both its endpoints, whether it
is current or a [contradiction](schema.md#contradictions) retired it. An old
entity that a new relation touches stays, and so does the new relation. The
check runs again under the locks of an applied prune, so a relation created
since the scan keeps its endpoints too.

A score is a snapshot from the last `decay`. An entity updated after its
`relevance_at`, say by a new mention, and a relation version created after its
`relevance_at` count as unscored until the next `decay`. With `min_relevance`, a
current relation like that keeps both its endpoints, so a fact added since the
last `decay` never goes with an entity that `decay` scored low.

This covers relations only. A preference or decision created after the cutoff
does not keep its old subject, value, or actor entity, so it goes with that
entity like any other cascade. A
[scheduled](retrieval.md#scheduled-facts) preference is the exception, as below.

Removal goes through the normal deletes, so a pruned entity takes what
[`entities.delete`](resources.md#updating-and-deleting) takes. A relation a
[contradiction](schema.md#contradictions) retired is never matched or scored. It
stays as history until an endpoint is pruned or `retired_before` passes it.
Pruning a relation settles its `max_count` endpoints again as a delete does, and
`deleted.restored_relations` counts the relations that came back. Each pruned
entity and relation leaves a tombstone with cause `prune`, which
[`diff`](retrieval.md#changes-between-known-times) lists. A relation version
that takes effect, or is retired, later than now is never pruned and keeps both
its endpoints, so a [scheduled](retrieval.md#scheduled-facts) relation and the
one it displaces stay. A preference version that takes effect, or is retired,
later than now keeps its subject, value, and `about_entity`.

An applied prune checks `orphaned` and the scheduled versions again under its
locks. An entity that gained a relation, preference, decision, merge, or evidence
record since the scan is not orphaned, so it stays.

`retired_before` compacts relation history and needs no other criterion.
`min_relevance`, `older_than`, and `orphaned` do not apply to it, and
`relation_types` narrows it as it narrows current relations. A time more than
one minute ahead raises `ValidationError`.

- A relation whose newest version a contradiction retired before the time is
  deleted with every version, through the normal delete, and listed in
  `relation_ids`. The time is the later of `invalidated_known_at`, when the graph
  learned of the retirement, and `invalidated_at`, when it took effect.
- Every other relation loses each older version whose next version was written,
  and took effect, before the time. Its newest version always stays, so a
  current relation keeps its state, evidence, and certification. `retired_versions` maps each such
  relation id to the number of versions it loses. Only the versions it loses are
  deleted, so a run cut off part way, on any store, never touches a version that
  stays, and running the same prune again removes the rest.
- `relations.versions` and `as_of` reads no longer see a removed version.

A relation a [decision](resources.md#decisions) uses as a step is never matched
directly by `min_relevance` or `older_than`, or removed by `retired_before`,
current or retired. The plan leaves it out of `relation_ids` and lists it in
`decision_steps` instead. A prune
deletes a decision only with an entity it removes, which takes its relations
and their decisions as `entities.delete` does. An applied prune reads the steps
again after it takes its locks, so a decision made since the plan keeps its
steps too. If Ann's move from Acme to Globex is a decision with both jobs as
steps, the scheduled `--orphaned --retired-before 30d` keeps the retired
`WORKS_AT` and Acme for as long as the decision stays.

With `orphaned` and `retired_before`, a relation version a contradiction
retired at or after that time keeps both its endpoints, so the history the
compaction keeps stays readable through `relations.versions` and `as_of`. If
Ann moves from Acme to Globex today, the scheduled `--orphaned --retired-before 30d`
keeps Acme and the retired `WORKS_AT` until that retirement is 30 days old, and
then removes both in one run. Without `retired_before`, only current references
count, so `orphaned` alone removes Acme and its retired relation at once.

An applied prune with `orphaned` reads each entity again under its lock and
keeps it when a current relation or an evidence record now references it, or a
relation version retired at or after `retired_before` touches it.

A [certified](trust.md#certification) relation is kept, and so is each entity it
connects, since removing the entity would take the relation with it. The plan
lists the certified relations it kept in `certified`. Pass
`include_certified=True` to remove them too; `deleted.warnings` then has a
`certified_deleted` warning for each certified relation removed.

Removing a merge survivor deletes its [merge records](resolution.md#merge-records-and-unmerge),
so the merge can no longer be undone. The plan lists those records in
`merge_ids`; review them in the dry run.

The `PruneResult` lists `entity_ids` and `relation_ids`, including relations
removed with an endpoint, current or retired. `entity_details` gives each
removed entity's `name`, `type`, and `matched`, the criteria it met
(`min_relevance`, `older_than`, `orphaned`), and `relation_details` each
removed relation's `from_entity`, `type`, `to_entity`, and `matched`:
`retired_before` for a relation whose history goes, `endpoint` for one that goes
with a removed entity, else the criteria it met. The entries are `PrunedEntity`
and `PrunedRelation`, and TypeScript types a criterion as `PruneCriterion`. Once applied, it adds `deleted` counts, and one line is
logged at INFO on the `selfgraph` logger.

`max_delete` bounds an applied prune. When the plan's `entity_ids` and
`relation_ids` together number more than it, the prune raises `ValidationError`
with code [`delete_limit`](errors.md#delete_limit) before it deletes anything,
and the CLI exits 1. A dry run never raises it. It counts relations, not the
versions that `retired_versions` trims, and it does not count the preference
versions, decisions, or evidence records that the planned entities take with
them. Set it on a scheduled prune so a run
that would remove far more than usual fails instead.

An applied prune checks its plan again in each write transaction, under the
entities' locks. An item that a concurrent write changed so it no longer
matches is kept and left out of the result. An item certified since the scan is
kept and listed in `certified`. The applied result lists what was actually
removed, including a relation created since the scan that went with a pruned
endpoint, and the merge records the removed entities took with them.

With `min_relevance` and nothing scored yet, the plan is empty and its `note`
says `no items have a relevance score yet; run maintenance.decay(dry_run=False) first`.
The CLI words it `run maintenance decay --apply first` and MCP
`call maintenance_decay with dry_run false first`, and both show it only in the
JSON.

## dedupe_relations

`dedupe_relations(dry_run=True)` finds current relations that share the same source,
normalized type, and target but have different ids. This happens when relations
are created with explicit ids. Each group collapses into its lowest id:

- **Properties** are unioned. The survivor wins a conflict, then each duplicate in
  id order. Every key whose value a duplicate loses is listed in the group's
  `conflicts`, by duplicate id. A property change makes a new survivor version.
- **Event time.** The survivor takes the earliest non-null `event_time` of the
  group.
- **Evidence** records move onto the survivor. Its `source_count` becomes the
  number of distinct sources across them.
- **Decision steps** on a duplicate are repointed to the survivor before it is
  deleted. A trace with steps on both then lists the survivor twice. No decision
  is deleted, so `deleted.deleted_decisions` is always 0.
- **Versions.** The duplicates are deleted with every version. Only the
  survivor's history is kept, even when a duplicate is newer or has more
  versions.
- **Retirements.** A relation a duplicate had retired is re-pointed to the
  survivor in place, since the survivor states the same fact.

Relations a contradiction invalidated are never grouped. A group holding a
[certified](trust.md#certification) relation is listed in `certified` and left
alone, since merging would change or delete what a person verified. Uncertify
it to merge the group. An applied dedupe reads each group again under its
source entity's lock, so a group certified after the scan is also left alone
and listed in `certified`. A relation that no longer has the group's endpoints
and type, such as one deleted and recreated between other entities, is not
merged or deleted. The applied result is built from the merge itself: only the
duplicates it folded, the keys each lost, and the versions it deleted.

The `DedupeResult` lists each group's `survivor`, `duplicates`, `conflicts`,
and `versions_lost` (each duplicate's version count, all deleted). It also has a
`note` stating the survivor rule. Once applied, it adds `deleted` counts and logs
one INFO line. Each deleted duplicate leaves a tombstone with cause `dedupe`, which
[`diff`](retrieval.md#changes-between-known-times) lists. Review `versions_lost` in the dry run before applying.

## migrate_attributes

`migrate_attributes(type, action, from_key=None, to_key=None, key=None, value=None, dry_run=True)`
changes entity properties only, within the graph namespace. Type matching ignores
case: with a schema, the type or any of its aliases matches entities stored
under either. Subtypes are left alone, unlike in `entities.list(type=...)`. A type absent
from a configured schema raises `schema_violation`, naming the closest schema type
when one is close. When no stored entity has the type, the result carries a
[`type_not_stored`](errors.md#type_not_stored) warning that names the closest
stored type. The changed entities are checked against the schema
as `entities.update` checks them, in a dry run too: only violations the migration
introduces count, such as dropping a required property or defaulting a `datetime`
to a number. Strict mode raises `schema_violation` and writes nothing.

- **Rename:** `action="rename", from_key="old", to_key="new"` moves each value
  unchanged. If both keys exist, the entity id appears in `conflicts`; applying while
  any conflict remains fails with `already_exists`, naming the first such entity and
  the key it already has, and writes nothing.
  Source and target keys must differ.
- **Drop:** `action="drop", key="old"` removes the key wherever present.
- **Default:** `action="default", key="status", value="active"` fills missing keys.
  Existing values, including null, remain. Omitted `value` means a null default.
  Literals may be nested JSON values; no conversion or computation runs.

The `MigrateAttributesResult` returns `dry_run`, `entities` (the number changed or
that would change), sorted `conflicts` entity ids, and `warnings`. Dry runs never write.
An apply rechecks each entity under its lock in one transaction and uses the
existing entity encoder and write guards. Relations and other types remain untouched. Only
keys relevant to the action are accepted; unknown options and invalid literals
raise the existing validation errors.

```python
await graph.maintenance.migrate_attributes("Person", "rename", from_key="role", to_key="title")
await graph.maintenance.migrate_attributes("Person", "drop", key="old", dry_run=False)
await graph.maintenance.migrate_attributes("Person", "default", key="status", value="active", dry_run=False)
```

```ts
await graph.maintenance.migrateAttributes("Person", "rename", { from_key: "role", to_key: "title" });
await graph.maintenance.migrateAttributes("Person", "drop", { key: "old", dry_run: false });
await graph.maintenance.migrateAttributes("Person", "default", { key: "status", value: "active", dry_run: false });
```

The sync client exposes the same Python method. CLI:
`selfgraph maintenance migrate-attributes Person rename --from-key role --to-key title --apply`.
Use `--key` for drop or default and `--value` for the literal default, parsed as
JSON when valid, otherwise text. MCP `maintenance_migrate_attributes` takes the
same snake_case arguments and defaults `dry_run` to true. It is destructive and
idempotent, and is excluded from read-only servers.

## rename_type

`rename_type(old, new, dry_run=True)` gives every entity of type `old`, ignoring
letter case and placeholders included, the type `new` and the id
`<new>:<name part>`: `company:acme` becomes `organization:acme`. The name part
of the id is kept as it is. Everything that names the old id moves with it:

- **Relations** keep every version. A relation id derived from its endpoints is
  derived again from the new ones, and an explicit id is kept. A relation another
  one retired keeps pointing at it under its new id.
- **Preferences** and **decisions** whose subject, value, `about_entity`, actor,
  outcome, or alternatives name it are rewritten, and a derived preference or
  decision id is derived again. Preferences keep every version, and decision
  steps follow their relations.
- **Evidence** moves to the new id, and so do the entity's profile and the
  merge records it survived. A merge record keeps its id, so `entities.unmerge`
  still takes it, and each live merge record's rewrites point at the moved
  relations, preferences, and decisions, so unmerging after a rename undoes them
  at their new ids.

A new id that is already stored is a conflict: the dry run lists it in
`conflicts`, and the apply raises `ConflictError` before writing anything. A
rename that changes only letter case keeps every id.

The rename rewrites history. Past versions of the moved relations,
preferences, and decisions take the new ids too, so a `known_at` read from
before the rename finds `organization:acme`, not `company:acme`, the old
relation ids no longer resolve, and `diff` across the rename reports no change.
Export a [snapshot](retrieval.md#snapshot-backup-and-restore) first to keep the
old ids.

To retype one entity, use [`entities.retype`](resources.md#changing-an-entitys-type).

`rename_type(old, new, kind="relation")` renames a relation type instead.
Every version of every relation of type `old`, matched after normalizing it
like any relation type, takes type `new`. A derived relation id is derived
again and an explicit one is kept; evidence, decision steps, and the relations
each one retired follow the new id. A new id that is already stored is a
conflict, as for entities.

`new` follows the rules of an entity or relation type. With a schema, an alias
becomes its type name, and a type the schema does not declare adds an
`unknown_entity_type` or `unknown_relation_type` warning, or fails with
`schema_violation` in strict mode. When no stored entity, or relation with
`kind="relation"`, has the type `old`, a
[`type_not_stored`](errors.md#type_not_stored) warning names the closest stored
type. The `RenameTypeResult` counts the
`entities`, `relations`, `preferences`, and `decisions` that move, lists
`conflicts` and `warnings`, and once applied logs one INFO line.

## duplicate_entities

`duplicate_entities(type=None, threshold=0.92, limit=100, max_comparisons=None)` finds entities
already in the graph that came in under different ids but name the same thing.
It uses the rules of the [default resolver](resolution.md#defaultresolver):
it reports a pair only when `DefaultResolver(fuzzy=True, threshold=threshold)`
would merge one into the other.

| `reason` | When | `confidence` |
|----------|------|--------------|
| `external_id` | They share an external id. | 1.0 |
| `alias` | A name or alias of one equals a name or alias of the other, ignoring case, or both names derive the same id, as `Acme Corp` and `Acme Corporation` do. | 0.95 |
| `similarity` | Same type, the similarity of a name or alias of one and a name or alias of the other reaches `threshold`, and `distinct_names` keeps that pair together. | the similarity |

- Only entities whose types may merge pair: the same type ignoring case, or
  types related through the schema's `parent` or aliases, as in resolution.
- `distinct_names` keeps names with different numbers, generational suffixes,
  `+` or `#` symbols, or single letters apart, so `Project 12` and `Project 13`,
  or `CompanyA` and `CompanyB`, never pair at any threshold.
- [Placeholders](inserting.md#references-to-entities-not-yet-inserted) are
  skipped, since the resolver never offers them.
- `type` keeps entities of that type and of the types it may merge with,
  ignoring case; with a schema, an alias matches its type.
- `threshold` is in `(0, 1]` and applies only to `similarity`. `limit` is the
  most groups to return, at least 1. `limit` does not reduce the work.
- `max_comparisons` is the most same-type name and alias pairs the similarity
  pass may compare, at least 1, or `None` (the default) for no bound. When the pass
  would compare more, the call fails with
  [`scan_too_large`](errors.md#scan_too_large) before it compares any pair.
  The error names the pair count and the largest type.

It returns a list of groups, each `{entities, reason, confidence}`. A group is a
connected set of pairs: when A pairs with B and B with C, the group holds all
three, even if A and C would not pair directly. `entities` lists the ids in id
order. `reason` and `confidence` come from the group's strongest pair: the
highest confidence, then `external_id` before `alias` before `similarity`.
Groups come highest confidence first, then by their first id.

Nothing is merged. Review a group, then pass two of its ids to
[`entities.merge`](resolution.md#merging-stored-entities-by-hand), once per
entity to fold in. Similarity is a guess from spelling alone, and a group is a
connected set, so any group can hold a member joined only by spelling. This loop
merges only pairs backed by a shared external id or name (`threshold=1.0`), then
prints what is left for review:

```python
for group in await graph.maintenance.duplicate_entities(threshold=1.0):
    survivor, *rest = group.entities
    for absorbed in rest:
        await graph.entities.merge(survivor, absorbed)
for group in await graph.maintenance.duplicate_entities():
    print("review:", group.entities, group.reason, group.confidence)
```

**Cost.** The finder reads every entity once and keeps the ones it considers in memory.
It scores only same-type names that could reach `threshold`, with the same result as
scoring every pair. In the worst case that grows with the square of the largest type:
1,000 entities are about 500,000 pairs, 20,000 are about 200 million.

- On a large graph, narrow it with `type`, and set `max_comparisons` to fail fast.
- Other calls go on during a scan. In Python, at most two scans score at once in a
  process and a third waits.
- To cancel, cancel the task in Python, or pass `signal` in TypeScript. The MCP servers
  stop a scan when the client cancels the request.

## Schedule

`selfgraph maintenance run --every INTERVAL` prunes now and then once per
interval until interrupted. The interval is a whole number of minutes (`m`),
hours (`h`), days (`d`), or weeks (`w`), from `1m` to `2w`. It takes the `prune`
flags. With no criterion (`--min-relevance`, `--older-than`, `--orphaned`, or
`--retired-before`) each run prunes orphaned entities and relation versions
retired over 30 days ago, as `--orphaned --retired-before 30d`. A relative time
counts back from the start of each run. Every run is a dry run unless `--apply`
is given, so nothing is deleted unless you ask.

```bash
selfgraph maintenance run --every 6h
selfgraph maintenance run --every 1d --retired-before 90d --apply
selfgraph maintenance run --every 1d --older-than 180d --max-delete 500 --apply
```

Each run prints one line on stdout, such as
`prune dry_run=true entities=2 relations=1 retired_versions=4`, with a prune
`note` after a `;`. A run that fails prints `selfgraph: maintenance failed: <error>`
on stderr, and the next run goes ahead on time. A run past `--max-delete` fails
this way with `delete_limit` and deletes nothing.

The MCP server runs the same schedule in the background with
`--maintenance-every INTERVAL` (or `SELFGRAPH_MAINTENANCE_EVERY`), taking the
`maintenance_prune` arguments as a JSON object in `--maintenance-prune` (or
`SELFGRAPH_MAINTENANCE_PRUNE`). See [MCP](mcp.md#background-maintenance).

## Scale

Each operation reads a page at a time and writes in batches of up to 1000 ids.
`decay` and `prune` use one transaction per batch, `dedupe_relations` one per
group, and `rename_type` and `migrate_attributes` one for the whole operation. The scan holds every id in memory, so maintain very large graphs from a
worker rather than a request path.

## CLI, MCP, and TypeScript

```bash
selfgraph maintenance decay --half-life-days 14 --apply
selfgraph maintenance prune --older-than 2025-01-01 --type Session
selfgraph maintenance prune --older-than 2025-01-01 --relation-type VISITED
selfgraph maintenance prune --min-relevance 0.05 --max-delete 1000 --apply
selfgraph maintenance prune --orphaned --retired-before 2025-01-01 --apply
selfgraph maintenance dedupe-relations --apply
selfgraph maintenance rename-type Company Organization --apply
selfgraph maintenance rename-type WORKS_AT EMPLOYED_BY --relation --apply
selfgraph maintenance duplicate-entities --type Company --threshold 0.95 --limit 20
```

- The CLI writes only with `--apply`. `decay` also takes `--now`, and
  `rename-type` takes `--relation` for `kind="relation"`.
- With `--output text`, `decay` prints the counts it scored and wrote, then the
  ten lowest scored entities and relations with their names or endpoints, and
  `prune` prints how many entities and relations it removes or would remove,
  one line per item with the criteria it matched, then the counts it kept or
  trims. `--quiet` prints the decay counts alone and the prune ids alone.
- The MCP tools `maintenance_decay`, `maintenance_prune`,
  `maintenance_dedupe_relations`, `maintenance_rename_type`, and
  `maintenance_migrate_attributes` take the same
  arguments, with `dry_run` defaulting to true. The read-only `maintenance_duplicate_entities` takes `type`, `threshold`,
  `limit`, and `max_comparisons`, which defaults to 1,000,000 there (pass
  `null` for no bound). The CLI takes `--max-comparisons N`.
- In TypeScript the options keep their Python names:

```ts
await graph.maintenance.decay({ half_life_days: 30, dry_run: false });
await graph.maintenance.prune({ older_than: "2025-01-01", dry_run: false });
await graph.maintenance.prune({ orphaned: true, retired_before: "2025-01-01", dry_run: false });
await graph.maintenance.dedupeRelations({ dry_run: false });
await graph.maintenance.renameType("WORKS_AT", "EMPLOYED_BY", { kind: "relation", dry_run: false });
await graph.maintenance.duplicateEntities({ type: "Company", threshold: 0.95 });
```
