# Changes between known times

`await graph.diff(since, until=None)` returns `GraphDiff`, one list per kind of
stored change. `SyncSelfGraph` has the same method. The window is
`(since, until]` on the known-time axis, not `event_time`. `until` defaults to
now; naive times mean UTC. Both also take [relative times](inserting.md#relative-times)
read against one now, so `graph.diff("7d", "1d")` covers exactly six days.
Each write in one process is stamped at least a microsecond after the one before,
even within one clock tick, so a write made after a diff returns falls after that
diff's `until`, and passing `until` as the next `since` finds it. A write also falls
after any time read from the clock before it: in TypeScript, where `Date` keeps
only milliseconds, a write is stamped past the start of its millisecond, so a
`Date` taken just before a write and passed as `since` still lists it. When the
clock goes back more than a second, as when a test stops freezing time in the
future, writes follow the clock again instead of the latest time handed out.

| List | Holds | In the window when |
|------|-------|--------------------|
| `entities_created` | `Entity` | `created_at` |
| `entities_updated` | `EntityUpdate`, one per property edit | `at`, when the edit was written |
| `relations_added` | `Relation` revision 1 | `created_at` |
| `relations_revised` | `RevisedRelation`, revision 2 and later | `created_at` |
| `relations_retired` | `Relation` with `invalidated_by` | `invalidated_known_at` |
| `relations_certified` | `Relation` version | a certification's `at` |
| `relations_uncertified` | `Relation` version | a certification's `until` |
| `preferences_added` | `Preference` revision 1 | `created_at` |
| `preferences_revised` | `RevisedPreference`, revision 2 and later | `created_at` |
| `preferences_retired` | `Preference` with `invalidated_by` | `invalidated_known_at` |
| `decisions_created` | `DecisionTrace` | `created_at` |
| `decisions_updated` | `DecisionTrace` | `updated_at`, when later than `created_at` |
| `entities_merged` | `MergeRecord` | `created_at` |
| `entities_unmerged` | `MergeRecord` | `reverted_at` |
| `source_versions_added` | `SourceVersion` | `created_at` |
| `entities_deleted` | `Tombstone` of an entity | `deleted_at` |
| `relations_deleted` | `Tombstone` of a relation | `deleted_at` |

A `RevisedRelation` or `RevisedPreference` is the version with `changes`: each
property key whose value differs from the previous revision, as `{"old": ...,
"new": ...}`, with `null` for a key that was not set or was removed. `changes`
is `null` when the previous revision is no longer stored, as after a prune with
`retired_before`. Each value is a `PropertyChange`. An `EntityUpdate` holds the entity's `id`, `type`, `name`, the
time `at` the edit was written, and its `changes` in the same form, read from the
property history the entity keeps for `known_at` reads.

A `SourceVersion` holds the stored `id`, `source_id`, `media_type`, `metadata`,
`event_time`, and `created_at` of one version of a source.

A `Tombstone` records one delete: the deleted `id`, its `kind` (`entity` or
`relation`), its `type`, the `cause` (`delete`, `prune`, or `dedupe`), and
`deleted_at`; a relation's also holds `from_entity` and `to_entity`. Every
entity delete, relation delete, prune, and `dedupe_relations` writes one per
deleted entity and relation, including the relations an entity delete takes with
it. A deleted relation is listed once, not once per version. Tombstones are kept,
so an id deleted, recreated, and deleted again has one per delete.

A relation's tombstone keeps every version the delete removed, so a diff still
lists the deleted relation's earlier adds, revisions, retirements, and
certifications in the windows that hold them, followed by the delete. This holds
for `relations.delete`, entity deletes, and prunes. `dedupe_relations` keeps no
versions of a duplicate, whose facts live on in the relation it was folded into.
So deleting a relation does not erase its text or properties: they stay on the
tombstone until [`drop_namespace`](exports.md#dropping-a-namespace) deletes the namespace.

## One entity

`entity="service:auth"` keeps only the changes that involve that entity, for
what changed about it. The id is canonicalized like `neighbors`, so
`Service:Auth` works. An id with no history, or one that was deleted, gives
empty lists rather than an error.

| List | Kept when the entity is |
|------|-------------------------|
| `entities_created`, `entities_updated`, `entities_deleted` | the entity |
| `relations_*` | `from_entity` or `to_entity` |
| `preferences_*` | `subject_entity`, `value_entity`, or `about_entity` |
| `decisions_*` | `actor_entity`, `outcome_entity`, an alternative, or an endpoint of a step |
| `entities_merged`, `entities_unmerged` | `survivor_id` or `absorbed_id` |

`source_versions_added` is empty, since a source version names no entity. The
order and `limitations` are the same as for the whole diff.

## Timeline

`diff.timeline()` returns the same changes as one list of `TimelineEvent`,
oldest first, so they read as a story. It works on any diff, with or without
`entity`, and has one event per list entry, nothing added or dropped.

```python
d = await graph.diff("2026-11-01", entity="person:ann")
for event in d.timeline():
    print(event.at, event.change, event.record.id)
```

| Field | Holds |
|-------|-------|
| `at` | the known time that put the change in the window: the field in the table above, and for certifications the first `at` or `until` inside the window |
| `change` | `entity_created`, `entity_updated`, `relation_added`, `relation_revised`, `relation_retired`, `relation_certified`, `relation_uncertified`, `preference_added`, `preference_revised`, `preference_retired`, `decision_created`, `decision_updated`, `entity_merged`, `entity_unmerged`, `source_version_added`, `entity_deleted`, or `relation_deleted` |
| `record` | the record from the matching list, unchanged |

Events are ordered by `at`, then by `change` in the order above, then id, then
revision. It is built from the diff in memory, with no new reads. TypeScript
uses `diffTimeline(diff)`.

## Pages

`limit` reads the diff in pages. A page holds up to `limit` changes (1 to 1000)
in timeline order, so no change is split across pages or repeated. The result
keeps the same lists, holding only that page's changes, and `timeline()` lists
that page's events. `next_cursor` is set while more changes follow; pass it as
`cursor`, with the same `since` and `entity`, for the next page. It is `None`
on the last page.

```python
page = await graph.diff("2026-11-01", limit=100)
while page.next_cursor is not None:
    page = await graph.diff("2026-11-01", cursor=page.next_cursor, limit=100)
```

The cursor is opaque and tied to the window and `entity`. It carries the first
page's `until`, so later pages need not repeat it; an `until` that is passed must
match. A relative `since` or `until`, such as `7d`, is read from the cursor on
later pages, so passing the same `7d` again keeps the first page's window. A cursor from another window or entity, or one that was altered, fails
with `invalid_cursor`. Without `limit` the diff is one result and `next_cursor`
is `None`. Each page reads the window again; when `until` is later than now, a
change stored between pages lands on a later page. TypeScript uses
`await graph.diff(since, until, { cursor, limit })`.

Each new relation or preference revision is listed. Reassertions count as
revisions. One record can appear in several lists: a relation created, revised,
and retired in the same window appears in all three, and a merge made and undone
in the window appears in both merge lists. Certifications are read from every
version of a relation, so a certification on a version that was later revised
still shows. A relation version certified by one verifier and then by another
in the window is in both certification lists. A decision stores only its latest
update time, so an update is listed only in the window that holds the latest one.
Relation and preference lists are sorted by id and revision, retired relations and
preferences by id and retirement time, deleted entities and relations by id and `deleted_at`, and
the others by id.

This scans the namespace's stored records, not an isolated snapshot or an audit
log. Entity edits other than property changes, such as a new alias, and event time
corrections are not visible. The result includes
`limitations: ["Entity edits other than property changes are not visible.", "Event time corrections are not visible."]` and the same
entries as codes in `limitation_codes: ["entity_edits_not_visible", "event_time_corrections_not_visible"]`. A deleted entity is listed only as a
tombstone, so its record cannot be recovered, and overwritten retirement history
is not kept. A delete-triggered restoration is visible as a new relation revision.
Deleted preferences and decisions are not listed.
Returned records reflect their stored values, not their historical values.
TypeScript uses `await graph.diff(since, until, { entity })`, or `await graph.diff(since, { entity })` with no `until`. Both SDKs return the same fields.
