# Export and backup

Read a namespace out as an Obsidian vault, as facts, or as a snapshot of every
stored row, restore a snapshot, and drop a namespace.

## Export to Obsidian

```python
notes = await graph.export_obsidian()  # {"Jane Doe.md": "...", "decisions/Pick a database.md": "..."}
```

`export_obsidian` renders the namespace as an [Obsidian](https://obsidian.md)
vault, one Markdown note per entity and one per decision, and returns each
note's path and text. It writes nothing; `selfgraph export obsidian DIR` writes
the notes into a folder you can open as a vault.

- An entity note is named after the entity. When two names collide, ignoring
  case, the later one in id order is named `Name (Type)`. Characters a file name
  or wiki link cannot hold become `-`, and a name longer than 200 UTF-8 bytes is
  cut to that length.
- It holds the id, type, and aliases as front matter, then the properties, the
  current outgoing relations and preferences as `[[wiki links]]`, and links to the
  decisions the entity made. Obsidian derives backlinks, so incoming links are
  not repeated.
- A decision note, in `decisions/`, links its actor, outcome, alternatives, and
  steps in order.

`selfgraph export obsidian DIR` refuses a `DIR` that is not empty, so it never
replaces a hand-written note by accident. With `--force` it writes into it,
overwriting notes of the same name, edited or not. It records the notes it wrote
and a hash of each in `DIR/.selfgraph-export.json`, and the next export removes
the recorded notes it no longer writes, such as those of deleted or merged
entities. If you edited such a note, put a link in its place, or made it
unreadable, the export keeps it, lists it under `kept`, and no longer tracks it. Notes it did not write are left alone, and so is a
recorded note whose folder resolves outside `DIR`, such as one behind a symlink.
It refuses to write at all, with `invalid_argument` and `field="directory"`,
when a note or the record would resolve outside `DIR` through a symlink. A
missing `DIR` is created, even for an empty namespace.

## Export as facts

```python
from selfgraph import SelfGraph, SQLiteStore

other_graph = SelfGraph(SQLiteStore("copy.sqlite"))
facts = await graph.export_facts()  # TypeScript: await graph.exportFacts()
await other_graph.insert.facts(facts, placeholders=True)
```

`export_facts` returns the namespace's current state in the shape
[`insert.facts`](inserting.md#from-facts) reads, and writes nothing. In Python
it is an `ExportFacts`, an `Extraction` whose `model_dump()` keeps only the
fields the export set; use `model_dump(mode="json")` or `model_dump_json()` for
JSON, since times are `datetime` objects. In TypeScript it is an `ExportFacts` object.
`selfgraph export facts FILE` writes it to `FILE`, or to stdout without one or for `-`.

- It lists entities with their aliases, external ids, and properties; current
  relations with their properties, event time, evidence, and
  [certifications](trust.md#certification); current preferences; and decisions
  with their steps. Ids are kept.
- Each list is ordered by id, and a field appears only when it is set, so both
  SDKs write the same file but for `exported_at`.
- `exported_at` is when the export began. An insert of facts that carry it does not
  undo later work: an entity, relation, preference, or decision written since then
  keeps its stored values, and a relation or preference retired since stays
  retired, each with a [`stored_kept`](errors.md#stored_kept) warning when the
  facts say otherwise. To go back to the exported values, remove `exported_at`
  before the insert.
- Retired versions, sources and chunks, merge records, and entity evidence are
  left out. Relation evidence is listed without its source version, the way an
  insert without a source records it, once per record that insert would keep.
- Placeholders are left out of the entities, so insert with `placeholders=True`
  to restore them. A decision step whose relation is retired is left out.

Inserting an export into an empty namespace, with the same settings, and
exporting again gives the same JSON but for `exported_at`. This includes
explicit null values stored by an attribute migration. In an ordinary
property update, a null still removes the key.

## Snapshot backup and restore

```python
rows = await graph.export_snapshot()  # TypeScript: await graph.exportSnapshot()
await other_graph.import_snapshot(rows)  # TypeScript: await otherGraph.importSnapshot(rows)
```

`export_snapshot` reads every stored row of the namespace, and
`import_snapshot` writes them back, so a restored graph answers `as_of`,
`known_at`, and passage search the way the original did. Use it for backups and
for moving a namespace to another store.

Every row comes from one committed state, also while other clients write:

| Store | During the export |
|-------|-------------------|
| SQLite | Reads in one transaction on a connection of its own, and writers go on. |
| Kuzu, LadybugDB, HydraDB, FalkorDB | Holds the [write lock](backends.md#concurrency), so writers wait until the rows are read. A writer in another process that waits too long raises `write_conflict`, as it does for any long write. |
| Neo4j, Memgraph, a custom store without `read_snapshot` | Raises [`inconsistent_snapshot`](errors.md#inconsistent_snapshot). |

`allow_inconsistent=True` (`ExportSnapshotOptions` `{ allow_inconsistent: true }` in
TypeScript, `--allow-inconsistent` in the CLI) exports from any store and holds no writer.
Stop the writers first, or a write during the export can leave an old row beside a
new one. Raw Cypher sent by another process, or by a client other than SelfGraph,
does not take the write lock. `migrate` reads this way, so stop the writers of the
store it copies from.

An export inside a write on the same store, as in a hook, also raises
`inconsistent_snapshot`, since that write is not complete. On a SQLite file it gives
the state from before the write.

`selfgraph export snapshot FILE` writes a new file beside `FILE` and moves it over
once complete, so it needs write access to the folder. The new file keeps the old
one's owner, group, and permissions, but not its access control list or other hard links.
When the export replaces an old file and the group cannot be kept, the old file has
such a list, or the folder gives new files one, only the owner can read it.

- The first row is a header, `{"kind": "snapshot", "version": 1, "namespace": ...}`.
  Then come a `node` row per stored node, with its `label` and stored `props`,
  and an `edge` row per stored edge version, with its `type`, `from_label`,
  `from_id`, `to_label`, `to_id`, and `props`. The last row is
  `{"kind": "end", "nodes": N, "edges": M}`, with the number of node and edge
  rows.
- A node row's `label` is one of `Entity`, `Profile`, `DecisionTrace`,
  `DecisionStep`, `Source`, `SourceVersion`, `Chunk` (a passage), `Evidence`,
  `EntityMerge`, `EntityMergeEntry`, `Tombstone` (a deletion record),
  `EntityEmbedding`, `GraphSchema`, and `GraphSchedule`. Its `props` are the
  properties the store holds for the node, `id` included and `ns` left out,
  with lists and objects as the JSON text they are stored as.
- This release writes and reads version 1 only. A snapshot with another version
  fails with a message that names it. A release that changes the row format
  raises the version and says in [upgrading](upgrading.md) whether it still
  reads version 1.
- Each row is a `SnapshotRow`: a `SnapshotHeader`, `SnapshotNode`,
  `SnapshotEdge`, or `SnapshotEnd`, in both SDKs (pydantic models in Python,
  `row.model_dump()` gives the JSON object). `import_snapshot` takes these rows
  or their JSON objects and returns a `SnapshotImport` with the `nodes` and
  `edges` it wrote.
- `import_snapshot` checks every row before it writes any. A snapshot without
  the end row, or whose end row counts other than the node and edge rows it
  holds, fails with `invalid_argument` on field `snapshot` and writes nothing,
  so a file cut off by a full disk, a stopped export, or a partial copy never
  restores as a partial graph. A row holding a value a read would reject or
  skip, such as a passage whose `text` is a number or a `created_at` that is not
  a timestamp, fails the same way and names its row and field, so one bad row
  never breaks listing and search for the whole namespace.
- It keeps what `export_facts` leaves out: retired relation versions, sources,
  source versions and their passages, evidence, merge records, profiles, and
  decisions, with every stored timestamp and id.
- `import_snapshot` writes the rows as stored, without extraction, merging, or
  schema checks. SQLite, Neo4j, and Memgraph write them in one transaction. On
  HydraDB, Kuzu, LadybugDB, and FalkorDB a write that fails partway leaves the
  rows it already wrote, as [backends](backends.md#concurrency) describes; drop
  the namespace before you import again. The namespace must hold no data, and
  may differ from the one in the header. Every edge row's endpoints must be
  node rows in the same snapshot, and a node row may not repeat the label and
  id of an earlier one, or nothing is written.
- `replace=True` (`{ replace: true }` in TypeScript) checks the rows, then drops
  what the namespace holds and restores the snapshot in the same transaction,
  so a failed import leaves the old data in place. On the auto-commit stores
  (HydraDB, Kuzu, FalkorDB) the drop and the import are not one unit, and a
  failed import leaves the namespace dropped; export it first.
- Edge keys (`EdgeKey` nodes, Kuzu table `E`) and entity keys (`EntityKey`
  nodes) are not exported; `import_snapshot` writes them again as it writes the
  edges and entities.
- The namespace's write tokens (`WriteGeneration` nodes, a table of that
  name on Kuzu, which the seed index checks) are not exported either; every write
  stores a new one, and `drop_namespace` deletes them. The same holds for `SourceCountWitness` nodes
  (see [evidence](resources.md)); a write that finds none counts again.
  `CodeIndexState` nodes, the record of the last [code index](code.md#incremental-runs),
  are left out too, so the first index after an import parses every file.
- The stored schema travels as a `GraphSchema` node row. A namespace that
  stores only its schema counts as empty. When the importing graph has a schema,
  passed or stored, it keeps that one and skips the snapshot's; otherwise it
  restores the snapshot's schema and uses it.

`selfgraph export snapshot FILE` writes the rows as JSONL, one row per line, to
`FILE`, or to stdout without one or for `-`. When the namespace holds nothing
and `FILE` exists, it fails with `invalid_argument` on field `file` and leaves
the file alone, so a mistyped `--namespace` does not replace a backup with an
empty one; `--force` writes it anyway. `selfgraph import snapshot FILE` restores
them into the active namespace; `-` reads stdin. `--replace` passes `replace`.
It prints that `namespace`, and a note when the header names another one. An
error about a row names the line of `FILE` it is on, counted from 1, while the
SDK counts rows from 0.

## Dropping a namespace

```python
preview = await graph.drop_namespace(dry_run=True)  # TypeScript: await graph.dropNamespace({ dry_run: true })
await graph.drop_namespace(confirm="tenant-a")  # TypeScript: await graph.dropNamespace({ confirm: "tenant-a" })
```

`drop_namespace` deletes everything the graph's namespace stores: entities,
relations with their retired versions, tombstones, sources, source versions,
passages, evidence, merge records, profiles, preferences, decisions, embeddings,
edge keys, and the stored schema. It returns a `DropNamespaceResult`:
`namespace`, `dry_run`, `nodes` (every node deleted), and the counts by kind,
`entities`, `relations` and `relation_history` (current and retired versions),
`preferences` and `preference_history`, `decisions`, `sources`,
`source_versions`, `passages`, `tombstones`, and `has_schema`, whether a stored
schema was deleted. `dry_run=True` writes nothing and returns the same counts
for what a drop would delete. `confirm`, when given, must equal the graph's
namespace, or the call fails with `invalid_argument` and field `confirm` and
nothing is deleted. Any other option fails with `unknown_key`.
Afterwards no id or name of the namespace is left in the store, `diff` lists
nothing, `namespaces` leaves it out, and `import_snapshot` accepts it as empty.
Other namespaces are untouched. `SyncSelfGraph` has the same method.

The transactional stores drop the namespace in one transaction. On the
auto-commit backends (HydraDB, Kuzu, LadybugDB, FalkorDB) a store failure
partway through can leave part of the namespace stored; run the drop again to
finish it.

The graph keeps the schema it holds, passed or stored, and stores it again on
its next write. So does any other graph still open on the namespace, such as a
running MCP server or app: its next write recreates the namespace with that
graph's schema, and `namespaces` lists it again once it holds data. A drop cannot be undone; take an `export_snapshot` first to keep
a backup. The read-only Postgres store refuses it with `read_only_store`, as it
refuses every write.

`selfgraph drop-namespace --yes` drops the active `--namespace` and prints the
result. Without `--yes` it fails and deletes nothing. `--dry-run` prints the
counts without deleting and needs no `--yes`. `--confirm NAME` passes `confirm`;
without it, when stdin is a terminal, the command asks for the namespace name
and drops only when the answer matches. To drop the graph of a deleted branch, see
[a graph per branch or worktree](backends.md#a-graph-per-branch-or-worktree).
