# Backends

Pass a store to `SelfGraph(store=...)`. All logic lives in the SDK, and a store
only implements a small set of graph primitives, so the same graph runs on any
backend.

Building a file store creates its file at once, so pasting the block below
leaves `graph.kuzu`, `graph.lbug`, and `graph.sqlite` in the current folder.

```python
from selfgraph import CypherStore, FalkorDBStore, HydraDBStore, KuzuStore, LadybugStore, Neo4jStore, SQLiteStore
from selfgraph import HydraDBCloudStore

Neo4jStore("bolt://localhost:7687", auth=("neo4j", "password"))
CypherStore("bolt://localhost:7687", auth=("user", "password"))
FalkorDBStore(host="localhost", port=6379)
KuzuStore("graph.kuzu")
LadybugStore("graph.lbug")
SQLiteStore("graph.sqlite")
HydraDBStore("bolt://127.0.0.1:7687", auth=("neo4j", "<token>"))
HydraDBCloudStore("<database>", api_key="<api key>")
```

| Store | Target | Python extra |
|-------|--------|-------|
| `Neo4jStore` | Neo4j over Bolt. The same store as `CypherStore`. | core |
| `CypherStore` | Any Bolt and openCypher database, Memgraph included. Creates the id uniqueness constraints on `initialize()`. | core |
| `FalkorDBStore` | FalkorDB over its Redis protocol. | `falkordb` |
| `KuzuStore` | Embedded Kuzu, in process, no server. | `kuzu` |
| `LadybugStore` | Embedded LadybugDB, the maintained fork of Kuzu, in process, no server ([details](#ladybugdb)). | `ladybug` |
| `SQLiteStore` | Embedded SQLite, in process, no server ([details](#sqlite)). | core |
| `HydraDBStore` | HydraDB 0.6.0 or newer. | core |
| `HydraDBCloudStore` | A hosted HydraDB database over HTTPS ([details](#hosted-hydradb)). | core |
| `PgHydraDBStore` | Postgres tables that a pg_hydradb graph registers, read-only ([details](#postgres-tables-read-only)). | `postgres` |

Neo4j and Memgraph are tested on Bolt. The npm packages each store needs in
TypeScript are listed in the [TypeScript README](https://github.com/hydra-db/selfgraph/blob/main/typescript/README.md).

### What each store supports

| Store | Kind | Raw Cypher | Opens read-only | All-or-nothing writes | Several writer processes | Python | TypeScript |
|-------|------|------------|-----------------|-----------------------|--------------------------|--------|------------|
| Neo4j | server | yes | yes | yes | yes | yes | yes |
| Memgraph (`CypherStore`) | server | yes | yes | yes | yes | yes | yes |
| FalkorDB | server | yes | yes | no | yes, one write at a time per graph | yes | yes |
| HydraDB, local node or server | server | yes | no | no | yes, one write at a time per database | yes | yes |
| Hosted HydraDB | hosted | yes, FalkorDB dialect | no | no | yes, one write at a time per database | yes | yes |
| Kuzu | embedded | yes, Kuzu dialect | yes | no | no, one writing process per file | yes | yes |
| LadybugDB | embedded | yes, Kuzu dialect | yes | no | no, one writing process per file | yes, Python 3.11+ | yes |
| SQLite | embedded | no | yes | yes | yes, one write at a time per file | yes | yes, Node 22.13+ |
| Postgres tables | server | no | always | no writes | no writes | yes | yes |

- **Raw Cypher** is [`run_cypher`](#raw-cypher). Its dialect follows the store.
- **Opens read-only** means the `read_only` setting opens the store so that every
  write raises `read_only_store`. On a store without it, the MCP
  [read-only mode](mcp.md#read-only-mode) still serves only the read tools.
- **All-or-nothing writes** means a failed batch rolls back as one unit. The
  others commit each statement, and running the same insert again completes it
  ([concurrency](#concurrency)).
- **Several writer processes** means separate processes, or machines, can write
  the same graph at once ([concurrency](#concurrency)).

### Running a server store

Each of these starts a server for local testing. CI tests Neo4j 5.26, HydraDB
0.6.0, and the latest Memgraph and FalkorDB images.

```bash
# Neo4j 5.26: --store neo4j --uri bolt://localhost:7687 --auth neo4j:<password>
docker run -d --name neo4j -p 7687:7687 -e NEO4J_AUTH=neo4j/<password> neo4j:5.26

# Memgraph: --store memgraph --uri bolt://localhost:7688
docker run -d --name memgraph -p 7688:7687 memgraph/memgraph:latest

# FalkorDB: --store falkordb --uri localhost:6379
docker run -d --name falkordb -p 6379:6379 falkordb/falkordb:latest
```

For HydraDB, see [the local HydraDB node](#the-local-hydradb-node), which
SelfGraph starts for you, and [Run HydraDB locally](quickstart.md#run-hydradb-locally).
In production, give the server a real password, keep its port off the public
network, and back it up with the server's own tools or
[`selfgraph export snapshot`](exports.md#snapshot-backup-and-restore).

`SelfGraph.close()`, or leaving `async with`, closes the store you passed in
once no other open `SelfGraph` uses it. Several graphs, one per namespace, can
share one store; it stays open until the last of them closes. A closed store
cannot be reused, so build a new one after that ([errors](errors.md#messages)).
`close()` waits up to 30 seconds for reads and writes that are already running
before it closes the store, and still closes it when the wait is cancelled. That
covers every read, the whole of `insert.text`, `insert.facts`, `insert.sync`,
`code.index` and `code.commits`, extraction included, every maintenance call, the
first-use setup of the store, and the transaction of every other write. A read or
write still running after that fails with `graph_closed` and did not finish, so
run it again on a new graph. A `close()` that starts while another `close()` is
shutting the graph down waits for that shutdown and receives its error if the
shutdown fails; a `close()` from inside the shutdown, or from a write that
shutdown still waits for, returns at once. Calls made
after `close()` starts fail with `graph_closed`, and so does any other write
that was still in its first-use setup when `close()` started; it did not run. In
TypeScript, an unclosed graph on a server store keeps the Node process alive
([differences](typescript.md#differences)).

### What a namespace keeps apart

| Separate per namespace | Shared by the whole store |
|------------------------|---------------------------|
| Entities, relations, preferences, decisions, and their ids: the same id in two namespaces is two objects | The file or database, its connection, and `read_only` |
| Sources, source versions, passages, and evidence | Indexes and constraints |
| History, merge records, and deletion records | The write lock: one per SQLite or Kuzu file, one per HydraDB database |
| The stored schema and the write tokens | Raw Cypher, which is not scoped to a namespace |
| `export_snapshot`, `drop_namespace`, and `readiness` | `namespaces()`, which lists every namespace in the store |

A new namespace has no invisible character, is in Unicode NFC form (`café` written
with one code point for `é`), and is at most 1024 bytes in UTF-8. A namespace that
already holds data or a schema keeps working under its name.

## Kuzu is archived upstream

The Kuzu project ([kuzudb/kuzu](https://github.com/kuzudb/kuzu)) is archived on
GitHub. Its last release is 0.11.3, from 10 October 2025. This has these effects:

- Kuzu gets no more fixes from upstream.
- Both SDKs need kuzu 0.11.3. `KuzuStore` refuses an older kuzu when it
  opens, with the code [`outdated_package`](errors.md#outdated_package). An
  older kuzu can stay installed, for example after `pip install --no-deps` or
  `pip install -U selfgraph` without the `[kuzu]` extra. Then run
  `pip install "kuzu>=0.11.3"` (TypeScript: `npm install kuzu@^0.11.3`).
- SelfGraph still supports `KuzuStore`, and CI still runs the test suites on
  it. It is no longer the default store: select it with `store="kuzu"`,
  `--store kuzu`, or `SELFGRAPH_STORE=kuzu`.

Use Kuzu for tests, demos, and local work. For data that you must keep for a
long time, use a server store: `Neo4jStore`, `CypherStore` with Memgraph,
`FalkorDBStore`, or `HydraDBStore`. `PgHydraDBStore` is read-only, so it cannot
hold a graph that SelfGraph writes.

`SQLiteStore` is a maintained embedded store, and so is
[`LadybugStore`](#ladybugdb), the fork of Kuzu. The default store is now a local
HydraDB node per project ([the local HydraDB node](#the-local-hydradb-node)).

## LadybugDB

[LadybugDB](https://github.com/LadybugDB/ladybug) is the maintained fork of
Kuzu. `LadybugStore` is `KuzuStore` on the `ladybug` package: the same schema,
the same Cypher dialect, and the same options. Select it with
`store="ladybug"`, `--store ladybug`, or `SELFGRAPH_STORE=ladybug`.

```bash
pip install "selfgraph[ladybug]"
npm install @ladybugdb/core
```

- The Python package needs Python 3.11 or newer; on 3.10 the extra installs
  nothing, and the store's `missing_package` error says so.
- Both SDKs need ladybug 0.23.1 or later, and refuse an older one with
  [`outdated_package`](errors.md#outdated_package).
- Download size: about 10 MB as a Python wheel. For Node, npm installs
  `@ladybugdb/core`, the build for your platform, and their dependencies,
  about 80 MB on disk on Linux x64, where the `kuzu` package takes about
  520 MB.
- Disk size: about 11 MB for 1,000 entities and 1,000 relations. A graph is
  one file, plus a `.wal` file while it is open.
- LadybugDB ships its JSON functions as an extension: native code that the
  first store opened with a LadybugDB release downloads over HTTPS from
  `extension.ladybugdb.com` into `~/.lbdb/extension` and loads into the
  process. Every later open loads that file. So the first open needs network
  access, and later opens work offline. When the download fails, the store
  raises [`missing_package`](errors.md#missing_package).
- Memory works as for [`KuzuStore`](#store-options): each open database
  reserves 8 TB of virtual memory unless you pass `max_db_size`.
- Locking: one process writes a file. LadybugDB itself takes no lock for a
  read-only open, so the SDKs differ from Kuzu here:
  - Python on Linux and macOS holds a shared lock on the file while a
    read-only store has it open, so it works as on Kuzu: a second store
    opened without `read_only` falls back to read-only and its writes raise
    `read_only_store`, and a read-only open of a file another process holds
    read-write raises `store_locked`.
  - TypeScript, and Python on Windows, hold no lock. A read-only store opens
    even while another process writes the file, and that process may write
    while the store is open. A read-only database does not see later writes,
    so once the file changes every read raises `store_locked` ("another
    process wrote this LadybugDB database after this process opened it
    read-only"). Close every store on the file and open it again. Any other
    process that opens the file without `read_only` counts as a writer, even
    one that only reads, because LadybugDB rewrites the file when it closes.
- In Python, the `kuzu` and `ladybug` packages cannot both load into one
  process, so a store on the second one raises `invalid_setting` naming both.
  Node loads both.
- `selfgraph migrate --to-store ladybug` copies a Kuzu or SQLite file into a
  new or empty LadybugDB file through
  [snapshots](exports.md#snapshot-backup-and-restore), history and
  timestamps included. `--from` names the source (default this project's
  SQLite file, else its Kuzu file) and `--to` the target (default this
  project's `.ladybug` file). It refuses a target that holds data and leaves
  the source as it was. In Python it reads a Kuzu source in a child process.
  LadybugDB does not open a Kuzu file in place.

## SQLite

`SQLiteStore` keeps the graph in one SQLite file: a `nodes` table and an
`edges` table that hold each record's JSON, with indexes on namespace, id,
relation id, and endpoints, and on the `target_id` and `source_id` of a record,
so finding a fact's evidence or a source's versions stays fast as the graph
grows. Opening a file made before those indexes existed adds them. It writes the
same ids and records as every other store.

- Name it with `store="sqlite"`, `--store sqlite`, or `SELFGRAPH_STORE=sqlite`.
  `uri` is the file path, default one per project as [below](#from-settings). It
  ignores `auth` and `database`. A project that already has its default SQLite
  file keeps opening it when no store is set
  ([switching from Kuzu or SQLite](#switching-from-kuzu-or-sqlite)).
- Both SDKs write the same tables and the same JSON, so either SDK reads a file
  the other wrote.
- Download size: none. Python uses the standard library `sqlite3` module and
  TypeScript uses Node's built-in `node:sqlite`, so it needs no extra or npm
  package. In TypeScript it needs Node 22.13 or later; an older Node raises
  [`missing_package`](errors.md#missing_package). Kuzu, by contrast, is about
  12 MB as a Python wheel and downloads about 185 MB for Node, which unpacks to
  about 530 MB.
- Disk size: about 0.9 MB for 1,000 entities and 1,000 relations, where Kuzu
  takes about 11 MB for the same graph.
- Write speed: on one laptop, SQLite wrote 1,000 entities and 1,000 relations
  in `insert.facts` calls of 100 each about twice as fast as Kuzu, and 100
  single-entity inserts more than ten times as fast. Choose SQLite for an
  embedded graph unless you need [raw Cypher](#raw-cypher) on it, which among the
  embedded stores only Kuzu and LadybugDB give, or already have a Kuzu file.
- It runs in write-ahead log mode, so other processes can open and read the
  file while one writes. Opening a file that already has its tables only reads
  it; processes that open a new file together wait for the first to create
  them. A second writer waits up to the busy timeout for the first (in
  TypeScript without blocking the event loop), then raises
  [`write_conflict`](errors.md#write_conflict) naming the file and the setting.
  SelfGraph does not retry it, so the whole wait stays about that long. The
  timeout is 5 seconds by default and 0 waits not at all: pass
  `busy_timeout` in Python (`SQLiteStore(path, busy_timeout=30)`) or
  `busyTimeout` in TypeScript (`new SQLiteStore(path, { busyTimeout: 30 })`),
  or set `--sqlite-busy-timeout` / `SELFGRAPH_SQLITE_BUSY_TIMEOUT` for stores
  the CLI, MCP server, or settings open.
- A write connection sets `synchronous = NORMAL`, the setting SQLite
  recommends for write-ahead log mode. A commit does not wait for the disk to
  sync the log, so an insert is about 3 to 4 times faster than with `FULL`. A
  process that crashes or is killed loses no committed write. A power loss or
  an operating system crash can lose the last commits, but the file is never
  corrupted.
- SQLite moves the log into the database file each time it passes 32 MB, or 64 MB
  while a search indexes new passages, so the `-wal` file beside an open graph
  can grow to about that size. A connection that writes caches up to 16 MB of
  pages.
- A write connection also sets `secure_delete = ON`, so SQLite overwrites the
  pages a delete frees. After `sources.erase` and `close()`, the erased text is
  no longer in the database file. Other stores may keep freed data on disk
  until their own compaction.
- `store.transaction()` is a SQLite transaction, so a failed insert rolls back
  as one unit. It is a store method; a graph has no `transaction()`. Write
  groups in one process run one at a time.
- In Python, a store runs its SQLite calls on one worker thread, and a large
  write hands the event loop a turn every 10 ms while it validates and prepares
  its rows, so a long write does not block the event loop. TypeScript's
  `node:sqlite` is synchronous.
  One store serves several threads that each run their own event loop. A store
  opened before `os.fork()` reopens its file in the child, and `close()` also
  works from an `atexit` handler.
- An insert reads the stored versions of its relations up to 256 ids per query,
  like the other writable stores, not one query per relation.
- An `entity_keys` table holds each entity's folded names, aliases, and
  external ids, so an insert or `entities.find` reads only the entities it
  could match instead of every entity. Opening a file made before the table
  existed fills it once; a read-only file without it reads every entity. An
  entity another writer changed is re-keyed by the same notes as
  `entity_terms_v5` below before the next lookup.
- An `entity_terms_v5` table holds the folded names, word stems, and multi-word
  phrases of each entity's name and aliases, and the first two characters of a
  name in Chinese, Japanese, Thai, Lao, Khmer, or Burmese, so a question word
  that runs a name into other words still finds it. `check_answerable` without
  `as_of` reads through it only the entities a question can name, the
  relations within `depth - 1` hops of the ones it names, and the distinct
  entity types, relation types, and property keys, which SQLite collects
  without returning every record. A term nothing else covers is then looked for in
  the stored property values, inside SQLite. The report is the same as a full read.
  Opening a file made before the table existed, or with the older
  `entity_terms` table, fills it once from the stored entities; a read-only file without it reads every entity. Triggers on the
  node table note each entity any writer adds, changes, or deletes, older
  releases included, and the next `check_answerable` updates their rows first.
  A read-only file with such notes pending reads every entity.
- A word index (`passage_chunks_v3`, `passage_words_v3`, `passage_orders_v3`,
  `passage_vocabulary_v3`, `passage_parts_v3`) holds the word stems of each chunk, so `search` and
  `retrieve` without `as_of` read only the words a question uses instead of
  every chunk. The ranking is the same as a full read. Each stem is kept as a
  salted number, not as a readable word. Triggers note each chunk any writer
  adds, changes, or deletes. For every 125 chunks an open store has written, the
  insert that completes them indexes 125 after its own commit, so it takes
  longer than the others. A document of 1,000 chunks indexes its own, 125 per
  transaction. If that fails, the insert is still saved; a cancel or a timeout
  during it reaches the caller although the insert is saved. The index keeps
  the words in parts of 1,024 consecutive chunks, so a load writes at the end
  of it and not all over it. The next `search` or `retrieve` indexes
  the chunks still waiting, 500 per transaction. Writes of the same process run
  between the batches of the chunks that waited when the read began. They then
  wait for one last turn, which adds the chunks written meanwhile. Another
  process can write between any two batches. The first read of a file made
  before the index existed takes longer: about a minute for 25,000 chunks. A
  read-only file without the index, or with such notes pending, reads every
  chunk. An open store keeps the list of a namespace's current chunks (their
  ids and digests, no text, for at most 40,000 chunks) and reads it again after
  any write to the file, by itself or by another process. The index adds about
  9% to a file with extracted facts, and about 80% with `extraction="off"`.
  Deleting a chunk takes its words out in the same transaction. The number in
  the table names changes with the word rules or the layout. A release removes
  indexes with a lower number only at the moment it builds its own, never
  later. So when an older release opens the file again, it builds its index
  once more, and from then on both stay and neither is built again. The next
  higher number removes them all. A graph that was open when a newer release
  removed its index reads every chunk until it is opened again, and so does a
  read-only file with only another number. Release 0.4.0 has no word index and
  reads every chunk; the triggers note what it writes.
- The file does not shrink after `maintenance.prune`, `drop_namespace`, or
  `sources.erase`: SQLite keeps the freed pages and reuses them for later
  writes. To give the space back, close every graph and process that has the
  file open and run `sqlite3 graph.sqlite VACUUM`, or
  `python -c "import sqlite3; sqlite3.connect('graph.sqlite').execute('VACUUM')"`.
- It has no Cypher engine. `run_cypher` raises
  [`unsupported_read`](errors.md#unsupported_read); read through the typed calls.
- It expands a leading `~` and creates the file's folder if needed. `:memory:`
  opens a database that lives only in that store.
- `read_only=True` (`SQLiteStore(path, read_only=True)`, or
  `new SQLiteStore(path, { read_only: true })` in TypeScript) opens an existing
  file read-only. Reads work as usual and every write raises
  [`read_only_store`](errors.md#read_only_store). The `read_only` setting (the
  MCP read-only mode) opens the file this way.

## The local HydraDB node

With no store and no URI (or `store="hydradb"` with no URI), `SelfGraph.connect`,
`from_env`, the CLI, the MCP server, and the entries `selfgraph install` writes
use a local HydraDB node that belongs to the project. Both SDKs find the same
node:

- Its folder is the project's default store path with a `.hydradb` extension
  ([below](#from-settings)). It holds `auth-token`, the node's data in `store/`
  and `cache/`, `tls/`, `node.log`, `node.json`, which records the port and the
  node SelfGraph started, and `node.lock` while a process is starting a node.
  SelfGraph writes a random 64-character token there, readable only by you, the
  first time it opens the store.
- The node serves Bolt over TLS with a certificate that belongs to the project.
  Its key and certificate are in `tls/`, which only you can read. The node's
  container makes them with `openssl` the first time it starts. With
  `graph-node`, SelfGraph makes them with `openssl` from `PATH`. Both SDKs trust
  only that certificate. Any local user can open the port first, so SelfGraph
  sends the token only to a server that proves it holds the project's key. Any
  other server on the port gets no Bolt message, and SelfGraph raises
  [`store_not_started`](errors.md#store_not_started). A node that an earlier
  SelfGraph started without TLS does not prove the key: stop it once
  (`docker stop selfgraph-hydradb-<port>`), and SelfGraph starts it again with TLS.
- Its Bolt port is `127.0.0.1:<port>`, with the port from 21000 to 29999. The
  port in `node.json` wins, so a project keeps the port it started on; with no
  `node.json`, for example on a project that has never started a node, the port
  is taken from the SHA-256 of the folder's real path, with symlinks resolved.
  Separate projects use separate nodes and separate graphs, and a project whose
  port another node already holds moves to the next free port, which nothing
  answers Bolt on and which SelfGraph can bind, then records it.
- The CLI, an MCP server, and scripts in one project all write to that node.
  Their writes take turns through HydraDB's write lease on the database, as
  [concurrency](#concurrency) describes, so `max_count` and merges hold across
  processes.
- `initialize()` (and so the first call) checks for a node that answers a Bolt
  handshake on that port. If none does, it raises
  [`store_not_started`](errors.md#store_not_started), and `readiness` reports
  the store unreachable with the same message. The message holds the
  `docker run` command that starts the node with this project's folder and port,
  quoted for PowerShell on Windows and for a POSIX shell elsewhere.
  SelfGraph never falls back to SQLite.
- With `start_local` on, the default (turn it off with `start_local=False`,
  `--no-start-local`, or `SELFGRAPH_START_LOCAL=0`), it starts a missing node in the background
  instead: HydraDB's `graph-node` when it is on `PATH`, else the
  `ghcr.io/hydra-db/hydradb:0.6.0` image with Docker, as a container named
  `selfgraph-hydradb-<port>`. It prints one line on stderr when it starts the
  node, and pulls a missing image first with a note on stderr and a 10-minute
  limit. It waits up to 60 seconds for the node and raises
  `store_not_started` when neither is on `PATH`, `docker run` fails for any
  reason other than a container name already in use, the node does not answer,
  or another node on the port rejects the token. Processes that start one
  project's node at once take turns through `node.lock` and end up on one node,
  and a `docker run` that finds the container name in use waits for the node the
  other process started instead of failing. The node keeps running after the
  process exits; stop it like any other process or container.
- On Docker Desktop (macOS, Windows) every read and write of a store in the
  project's folder crosses the host file sharing layer, which can make inserts
  about 5 times slower than on a Docker volume. Measured on Docker Desktop for
  Windows 11 with HydraDB 0.5.0, 40 `insert.text` calls took 33.1 s and 35.7 s
  (1.2 and 1.1 per second) with the store in the folder, and 7.5 s and 6.4 s
  (5.3 and 6.3 per second) with it on a Docker volume. Set `start_local="volume"`
  (or `SELFGRAPH_START_LOCAL=volume`) on a project that has no store yet to keep
  its store and cache in the Docker volume `selfgraph-hydradb-<hash>` instead,
  named in the folder's `volume` file. The token, `tls/`, and `node.log` stay in
  the folder. From then on the project's node always starts with Docker on that
  volume, whatever `start_local` says, and SelfGraph clears leftover write
  leases there too. A project whose `store/` already holds data refuses the
  setting with [`invalid_setting`](errors.md#invalid_setting): export a
  snapshot, move the folder away, and import it into the new node. Back up a
  volume store with `export_snapshot`, and delete it with
  `docker volume rm selfgraph-hydradb-<hash>` once the node is stopped.
- A node killed without a clean shutdown (`docker kill`, an OOM kill, power
  loss) leaves its write lease in `store/`, and a new node cannot take it over,
  so it would fail every write. Whenever no node answers, SelfGraph first
  deletes those leftover leases, so the next node, started by SelfGraph or by
  hand, writes again with the graph intact.
- SelfGraph starts the node with `GRAPH_GRACEFUL_SHUTDOWN_MS=5000`. A stop or
  restart (`docker stop`, `docker restart`, Docker Desktop) then ends cleanly
  within Docker's 10-second stop timeout, also while an MCP server or another
  client stays connected, so the node keeps writing after a restart. If a node
  that answers still fails every write with an internal error, the first call
  raises [`store_not_started`](errors.md#store_not_started) that names
  `node.log` and the `docker stop` command that clears a leftover lease.
- When the node SelfGraph started exits before it answers, the first call
  fails at once with [`store_not_started`](errors.md#store_not_started)
  instead of waiting 60 seconds. Docker removes the exited container with its
  output, so the message gives the start command without `-d`: run it to see
  the node's output in your terminal.
- A node SelfGraph started on 0.5.0 keeps running and fails `initialize` with
  [`unsupported_store_version`](errors.md#unsupported_store_version). A 0.6.0
  node started on a store that 0.5.0 wrote still reads it, but relations stored
  before this release have no list order, so an unfiltered relation list in
  that namespace falls back to a slower full read. To upgrade, export the graph
  with `export_snapshot` from the SelfGraph release you ran on 0.5.0, stop the
  container `selfgraph-hydradb-<port>`, move `store/` out of the project's
  HydraDB folder, and import the snapshot into the new node with
  `import_snapshot`.

To use your own HydraDB server, pass its URI and token as below.

## Hosted HydraDB

`HydraDBCloudStore` keeps the graph in a hosted HydraDB database over HTTPS, so
machines can share it. Create the database and an API key in your HydraDB
account first.

```bash
export SELFGRAPH_STORE=hydradb-cloud
export SELFGRAPH_AUTH=<api key>
export SELFGRAPH_DATABASE=<database>
```

- The graph goes in the collection `selfgraph`; `collection=` names another.
- Writers on every machine take turns through a write lease in the database,
  renewed every 10 seconds while a write runs. A writer whose lease lapsed or
  passed to another writer stops before its next statement with
  [`write_conflict`](errors.md#write_conflict). The server does not check the
  lease, so a process paused for longer than the 30 second lease between that
  check and the send still sends that statement. Each statement commits on its
  own, so a write cut off part-way can be partly applied. Run it again.
- Taking the lease relies on the hosted engine running one `MERGE ... SET`
  statement atomically, so two writers cannot both take it. Nobody has checked
  that on the hosted engine yet.
- Each statement is one API request and counts toward the account's limits. A
  small insert takes about 15, a search about 6. Past a limit, calls fail with
  [`plan_limit`](errors.md#plan_limit).
- A request holds 256 KiB. Batches are split, and a larger node or edge fails
  with [`write_too_large`](errors.md#write_too_large).
- `run_cypher` takes the FalkorDB dialect without procedures, ignores `timeout`,
  and returns no counters. Return `properties(n)`, not `n`: the API replaces the
  `id` of a returned node or relationship.
- The API returns some ASCII control characters, such as escape, as text (`\x1b`).

## Switching from Kuzu or SQLite

Release 0.3.0 and earlier kept one Kuzu graph for every project, at
`~/.selfgraph/default.kuzu`. Later builds before HydraDB kept one file per
project, a `.kuzu` file and then a `.sqlite` one. When no store is set and the
project has not been migrated:

- an existing project `.sqlite` file keeps opening as SQLite, with a warning that
  names it and points to `selfgraph migrate`. A file that holds no data, such as
  one a single `--store sqlite` read created, does not count when there is a Kuzu file;
- else an existing project `.kuzu` file, or with none `~/.selfgraph/default.kuzu`,
  makes SelfGraph refuse to open with
  [`store_migration_required`](errors.md#store_migration_required) rather than
  start an empty HydraDB graph beside your data. Every project that has not been
  migrated refuses while that shared file exists, since each one used it; pass
  `--store hydradb` to start a project empty instead. Once a project has its own
  node folder, from one `--store hydradb` run, the shared file no longer counts
  for it and the default opens its node.

With none of these files, the default opens the node and, once it connects and
unless it opens read-only, writes `migrated` in the node's folder. A start that
fails, for example with [`store_not_started`](errors.md#store_not_started),
writes nothing, so a later `--store sqlite` file still opens by default. A
project that starts on HydraDB stays there even if a project `.sqlite` file
appears later, for example from a one-off `--store sqlite` run. While a project still opens its `.sqlite` file,
`init` reports `sqlite` and warns that `--auth` and `--database` are ignored.
Both SDKs do the same. Then either:

- run `selfgraph migrate` once in the project. It copies every namespace of the
  project's SQLite file, else, or when that one is empty, its Kuzu file, else
  `~/.selfgraph/default.kuzu`, into the project's HydraDB node
  through [snapshots](exports.md#snapshot-backup-and-restore), history and
  timestamps included, so `as_of` and `known_at` reads answer as before. It
  refuses a node that holds data, and once every namespace copied it writes
  `migrated` in the node's folder, so the default store becomes HydraDB. `--from`
  names another Kuzu or SQLite file, and `--to` copies into a new or empty
  SQLite file instead, which it renames into place only when every namespace
  copied. A Kuzu source needs the `kuzu` package. It leaves the source file for
  you to delete. `--to-store ladybug` copies into a LadybugDB file instead
  ([LadybugDB](#ladybugdb));
- or keep the old store with `--store sqlite` or `--store kuzu`
  (`SELFGRAPH_STORE`, or `"SELFGRAPH_STORE": "sqlite"` in an MCP entry's `env`).
  With no URI and no project `.kuzu` file, `--store kuzu` opens
  `~/.selfgraph/default.kuzu` when it exists, with a warning that names it.

When the target is HydraDB, keep two of its limits in mind. Like Kuzu, LadybugDB,
and FalkorDB, it does not roll a failed batch back, so an insert that fails
partway can leave some of its writes ([concurrency](#concurrency)). A failed
`migrate` drops the namespaces it wrote. HydraDB also refuses a node or edge row
larger than 2 MiB minus 64 KiB ([store options](#store-options)), so a graph with
very large property values may not copy.

## Moving to a server store

To move a Kuzu or SQLite graph into a server store such as Neo4j, history
included, name the store in the settings when you run `migrate`:

```bash
selfgraph --store neo4j --uri bolt://localhost:7687 --auth neo4j:secret migrate --from old.sqlite
```

It copies every namespace of the file into that store, or with `--namespace`
(or `SELFGRAPH_NAMESPACE`) only that one, under the same name. It refuses when
the store already holds data in a namespace it would copy, naming those
namespaces, and leaves the store's other namespaces alone. A copy that fails or
is stopped with Ctrl-C drops the namespaces it wrote. It writes no `migrated`
mark, since the default store is unchanged; keep passing the store settings to
use the copy. `--to` and `--to-store` cannot be combined with a store setting.
A store file that is the source file itself, such as `SELFGRAPH_STORE=sqlite`
with no `--uri`, is refused with `invalid_argument` on `field: uri` before it
is opened. Both SDKs' CLIs do the same.

In code, `migrate(source, target)` copies every namespace of one store into
another, with the same checks and the same cleanup on failure, and returns the
`namespace`, `nodes`, `edges`, `entities`, and `relations` of each one it
copied. It refuses a target that holds data in a namespace it would copy, and
closes both stores when done unless an open graph still holds them:

```python
from selfgraph import Neo4jStore, SQLiteStore, migrate

copied = await migrate(SQLiteStore("old.sqlite"), Neo4jStore("bolt://localhost:7687", auth=("neo4j", "secret")))
```

```ts
import { migrate, Neo4jStore, SQLiteStore } from "@hydradb/selfgraph";

const copied = await migrate(new SQLiteStore("old.sqlite"), new Neo4jStore("bolt://localhost:7687", { auth: ["neo4j", "secret"] }));
```

The [snapshot](exports.md#snapshot-backup-and-restore) route copies one
namespace at a time and also works between any two stores. An export from Neo4j or
Memgraph needs `--allow-inconsistent`. HydraDB, FalkorDB, Kuzu, and LadybugDB do
not roll a failed batch back, so an import into one of them that fails leaves what
it wrote, and HydraDB refuses a row larger than 2 MiB minus 64 KiB:

```bash
selfgraph --store sqlite --uri old.sqlite --namespace team export snapshot team.jsonl
selfgraph --store neo4j --uri bolt://localhost:7687 --auth neo4j:secret --namespace team import snapshot team.jsonl
```

## Store options

**Bolt stores** take `auth` as any of:

- `"user:password"`;
- a bare token (user `neo4j`);
- a `(user, password)` pair;
- a driver auth object.

Any other shape raises `ValidationError` when the store is built.
`connection_timeout` and `connection_acquisition_timeout` default to 10 seconds
(`connectionTimeout` and `connectionAcquisitionTimeout` in TypeScript, also in
seconds). Pass your own driver settings to change them.

**Read timeout.** `CypherStore`, `Neo4jStore`, `FalkorDBStore`, and
`HydraDBStore` take `read_timeout` (same name in both SDKs), the seconds a call
waits for the server's reply, 30 by default. A `run_cypher` timeout adds to it. A server that
accepts the connection and then stops answering, such as a paused container,
fails the call with [`store_unreachable`](errors.md#store_unreachable) once
the time is up, instead of hanging. Raise it for statements that run longer, or
pass `None` (`null` in TypeScript) to wait for ever. The server can still apply a
write whose reply did not come in time, so the store does not retry it. The ids
are deterministic: run the same insert again once the server answers.

HydraDB ends a statement itself after 30 seconds by default
(`GRAPH_MAX_QUERY_RUNTIME_MS` on the server). If you raise that limit, raise
`read_timeout` with it. For this project's [local node](#the-local-hydradb-node)
the message also names `node.log` and the `docker logs` command. A local node that
listens but does not answer while it starts is asked again until the 60-second
start limit passes.

**`HydraDBStore`** takes its token bare or in the second slot of a pair.
See [Run HydraDB locally](quickstart.md#run-hydradb-locally) for the address
and token setup. On initialization, a server that reports a HydraDB version
below 0.6.0 raises [`unsupported_store_version`](errors.md#unsupported_store_version).
If the server does not report a recognizable HydraDB version, the connection
probe still runs.

`tenant` (and an optional `sub_tenant`) puts the graph in that HydraDB tenant
scope, a separate graph inside the node, so a large tenant's reads never scan
another tenant's nodes. The store connects to the scoped database
`{database}.scope1.{tenant}.{sub_tenant}`, each id as URL-safe base64 without
padding and `_` for no sub-tenant, the name HydraDB itself builds. A tenant that
is empty or holds a control character or a lone surrogate, a `sub_tenant`
without a `tenant`, or a name over 255 bytes raises
[`invalid_setting`](errors.md#invalid_setting) naming the setting, when the
settings are checked and before any connection opens, so `selfgraph install`
writes nothing for them. In settings they are `tenant` and `sub_tenant`
(`SELFGRAPH_TENANT`, `SELFGRAPH_SUB_TENANT`, `--tenant`, `--sub-tenant`), which
also scope this project's local node, `selfgraph migrate` included; every other
store ignores them.

```python
HydraDBStore("bolt://127.0.0.1:7687", auth=("neo4j", "<token>"), tenant="acme")  # default.scope1.YWNtZQ._
# TypeScript: new HydraDBStore("bolt://127.0.0.1:7687", { auth: ["neo4j", "<token>"], tenant: "acme" })
```

For large imports, split `insert.facts` into batches, starting at about 100
entities ([batch size](inserting.md#batch-size)), and record progress after
each successful call. If HydraDB reports a query timeout, reduce the batch
size and check the server's query time limit. The graph's `cypher_timeout`
applies to `run_cypher` and does not extend an insert.

Each node or edge row goes in one Bolt message, which HydraDB caps at 2 MiB, so a row
may take at most 2 MiB minus 64 KiB. A larger row raises `StoreError` before
it is written. Batches are split to stay under the cap.

Every HydraDB write waits for a WAL flush, every 10 ms by default. The local
node SelfGraph starts sets `GRAPH_WAL_FLUSH_INTERVAL_MS=1`, the minimum, which
cuts a single-entity insert by about a third. Set it in your own server's
environment for the same effect. More frequent flushes can increase
object-storage requests. Batch operations share this cost across records.

**`FalkorDBStore`** passes extra keyword arguments to the FalkorDB client and
rejects unknown ones. The TypeScript store accepts a
[fixed option set](typescript.md#differences). It omits `readonly`, a
cluster-only option that a standalone server rejects. `read_only=True` (both
SDKs) opens an existing graph only: `initialize()` writes nothing and fails with
[`database_not_found`](errors.md#database_not_found) when the graph does not
exist, and every query runs as `GRAPH.RO_QUERY`, so the server refuses writes.
FalkorDB stores a float exactly but returns it with 15 significant digits, so a
preference `strength` of 0.30000000000000004 reads back as 0.3. On every store,
strengths that agree to 15 digits count as the same and write no new version.

Connecting to FalkorDB gives up after 10 seconds, whatever the read timeout
(`socket_timeout`) is. In Python, set `socket_connect_timeout` in seconds to
change it. In TypeScript, set `socket.connectTimeout` in milliseconds; it bounds
the whole connect, including the client's own retries.

**`KuzuStore`** needs no server.

- It expands a leading `~` and creates the file's folder if needed.
- With no path, it opens `selfgraph_kuzu` in the current directory.
- An empty path or `:memory:` opens a separate in-memory database for each store.
  Stores opened on the same file share that file's database instead, whether by
  its real path or through a symlink. The log sits next to the real file.
  A store that passes different database options (such as `max_db_size` or
  `buffer_pool_size`) than the database already open on that path raises
  `ValidationError`; omitted options join the open database.
- Kuzu writes each change to a log (`<path>.wal`). When the log of a
  file-backed database is larger than 16 MB, SelfGraph saves it to the main
  file: before the next statement, it closes the database and opens it again
  for every store on the path. It does not use Kuzu's own automatic checkpoint,
  which can crash the process after relations are added and deleted.
  - With an explicit `buffer_pool_size`, the limit is at most one 512th of the
    pool. This frees committed write buffers sooner during repeated updates
    without dropping historical versions.
  - A save waits until the current write, any running graph read, and any raw
    transaction end, on every store on the path.
  - If another process opens the file during a save, SelfGraph waits up to 5
    seconds, then the call raises `store_locked` and writes nothing. The next
    call tries again. Data that was already written is safe.
  - A save that needs more memory than `buffer_pool_size` is made with Kuzu's
    default pool, only for that save.
  - The Python store honors an explicit `checkpoint_threshold`. An explicit
    `auto_checkpoint=True` is the default and saves in the same way.
    `auto_checkpoint=False` saves only when the last store on the path closes.
  - A `CHECKPOINT` through `run_cypher` is followed by the same save, also when it
    fails because the pool is full. Do not run one while another call is reading
    the graph.
  - A save ends state that a raw statement set on the open database, such as
    `ATTACH`.
- An in-memory database has no log and makes no checkpoint, so it cannot free
  its write buffers this way.
- Each open Kuzu database reserves 8 TB of virtual memory by default, so a
  process holding many can run out of address space. Pass `max_db_size` (a
  positive integer of bytes), as in `KuzuStore("graph.kuzu", max_db_size=1 << 30)`,
  or close each graph when done.
- A read of the nodes or relations of a list of ids (the neighbors that
  retrieval expands, for example) is one statement whose text does not depend
  on how many ids there are, so Kuzu reuses its prepared plan. A list of one id
  seeks it by primary key.
- Kuzu allows one process to write a database, or several to read it. A store
  opened without `read_only` on a file another process holds opens it
  read-only instead, and its writes raise `read_only_store`. That works only
  while every holder reads: a process holding the file read-write blocks every
  other open with `store_locked`. Route writes through one long-lived process,
  or use a server backend. To wait for a process that closes the file soon, pass
  `busy_timeout` in Python (`KuzuStore(path, busy_timeout=30)`) or `busyTimeout`
  in TypeScript, in seconds, or set `--kuzu-busy-timeout` /
  `SELFGRAPH_KUZU_BUSY_TIMEOUT`. The Python store waits in its constructor and
  blocks the event loop. A file that other processes only read opens read-only once
  the wait ends. `lsof <file>` names the process on Linux and macOS.
- The file stays locked until every graph on it in the process is closed.
  Garbage collection does not release it. A notebook cell that opens
  `SelfGraph(KuzuStore(path))` and runs twice leaves the first graph open, so
  close the old graph first, or open it with `async with`:

  ```python
  from selfgraph import KuzuStore, SelfGraph

  if "g" in globals():
      await g.close()
  g = SelfGraph(KuzuStore("graph.kuzu"))
  ```
- A Kuzu store opened before `os.fork()` cannot run in the child, since its
  engine threads stay in the parent. In the child, its calls raise
  `store_locked` at once instead of hanging. Open the store after the fork.

## From settings

`SelfGraph.connect(...)` and `SelfGraph.from_env()` build the store and LLM
config from settings. They take the same settings as the
[CLI](cli.md#connection-flags). `from_env` reads `SELFGRAPH_STORE`,
`SELFGRAPH_URI`, `SELFGRAPH_AUTH`, `SELFGRAPH_DATABASE`, `SELFGRAPH_NAMESPACE`,
and the other `SELFGRAPH_*` variables. Every setting is validated when the graph
is built. `from_env` treats an empty variable as unset, except `SELFGRAPH_URI` and
`SELFGRAPH_NAMESPACE`, and logs a warning for a `SELFGRAPH_*` name spelt close to a
setting, as the [CLI](cli.md#validation) does.

```python
from selfgraph import SelfGraph

SelfGraph.connect(store="hydradb", uri="bolt://127.0.0.1:7687", auth="neo4j:<token>")
SelfGraph.connect(store="kuzu", uri="graph.kuzu")
SelfGraph.connect(store="neo4j", uri="bolt://localhost:7687", auth="neo4j:password")
```

| Setting | Rules |
|---------|-------|
| `store` | `hydradb`, `hydradb-cloud` (uses `HydraDBCloudStore`), `neo4j`, `cypher`, `memgraph` (uses `CypherStore`), `falkordb`, `postgres` (uses `PgHydraDBStore`), `kuzu`, or `sqlite` (uses `SQLiteStore`). Unset: HydraDB, at the URI when there is one, else the project's [local node](#the-local-hydradb-node) ([switching from Kuzu or SQLite](#switching-from-kuzu-or-sqlite)). |
| `uri` | HydraDB: the Bolt URI; unset means the project's local node, which ignores `auth`. Hosted HydraDB: the API address, default `https://api.hydradb.com`. Kuzu and SQLite: the file path. A path-like URI with a server store fails with a hint: `store="kuzu"` for a `.kuzu` path such as `graph.kuzu`, else `store="sqlite"` (a `.sqlite` or `.db` file, `:memory:`, or any path with a separator). FalkorDB: see below. An empty URI is a `ValidationError`. |
| `auth` | Hosted HydraDB: the API key, required. FalkorDB: `user:password`, or a bare password for the default user. FalkorDB takes no tokens. It wins over credentials in the URI. |
| `database` | Hosted HydraDB: the database name, required. FalkorDB: the graph name, default `selfgraph` (the `graph=` argument of `FalkorDBStore`). The graph is created on first use. Postgres: the pg_hydradb graph name, required. |
| `start_local` | HydraDB with no URI: start the project's [local node](#the-local-hydradb-node) with `graph-node` or Docker when none answers. On by default. Takes a boolean, or `1`, `true`, `yes`, `on`, `0`, `false`, `no`, `off`, or `volume` to start it with Docker and keep a new store in a Docker volume. |
| `namespace` | Unset means `default`. An empty or blank one is a `ValidationError`, as for `SelfGraph(namespace="")`. |
| `namespace_from` | `branch`, `worktree`, or `off`, the default. See [a graph per branch or worktree](#a-graph-per-branch-or-worktree). |

The other settings take the values of the [connection flag](cli.md#connection-flags)
of the same name, with `_` for `-`, so `llm_model` is `--llm-model`:

| Setting | See |
|---------|-----|
| `tenant`, `sub_tenant` | HydraDB only: the [tenant scope](#store-options). |
| `llm_provider`, `llm_model`, `llm_api_key`, `llm_api_key_env`, `llm_base_url`, `llm_timeout`, `llm_concurrency`, `llm_max_tokens` | [LLM options](inserting.md#with-an-llm) and [providers](providers.md). |
| `llm_tasks` | [Model-backed tasks](tiers.md#model-backed-tasks). |
| `schema`, `schema_mode` | [Schema](schema.md) and its [modes](schema.md#modes). |
| `instructions`, `prompts` | [Custom prompts](inserting.md#custom-prompts). |
| `level`, `max_tier` | [Tiers](tiers.md) and the [cost cap](tiers.md#cost-cap). |
| `resolver` | [Entity resolution](resolution.md). |
| `contradiction` | [Contradictions](schema.md#contradictions). |
| `redact` | [Redacting secrets](inserting.md#redacting-secrets). |
| `read_only` | Opens an existing file read-only; see below. |
| `sqlite_busy_timeout` | [SQLite](#sqlite). |
| `telemetry`, `telemetry_url` | [Telemetry](telemetry.md). |
| `tools`, `pin_namespace`, `allow_remote_code` | Read only by the MCP server: [tool profiles](mcp.md#tool-profiles), [pinning the namespace](mcp.md#pinning-the-namespace), and [indexing code](mcp.md#indexing-code). `connect` and `from_env` check their values and otherwise ignore them. |

Each project has its own default file, the same for the CLI, the MCP server, and both SDKs:

| Where you run it | File |
|------------------|------|
| In a project: the nearest folder that holds `.git`, else the working directory | `~/.selfgraph/projects/<folder name>-<first 12 hex digits of the SHA-256 of its real path>.sqlite` |
| In the home folder or the filesystem root | `~/.selfgraph/default.sqlite` |

- A `.git` in the home folder itself does not make home the project.
- The file is keyed by the folder's path, not by the repository in it: delete a clone,
  clone another repository into the same folder, and the old graph opens. SelfGraph
  keeps a hash of the repository's `origin` URL next to the default store, in
  `~/.selfgraph/projects/<folder name>-<hash>.origin`, and logs a warning when the
  folder later holds a repository with another origin. Set `uri` to keep the two graphs
  apart, or delete that file to keep using the store. A store it creates in that moment
  gives no such warning.
- `store="kuzu"` uses `.kuzu`, and the local HydraDB node a `.hydradb` folder. With no
  project `.kuzu` file, `store="kuzu"` opens `~/.selfgraph/default.kuzu` from earlier
  releases when it exists ([switching](#switching-from-kuzu-or-sqlite)).
- The name follows the folder's path. After the project moves, and in another worktree,
  SelfGraph starts a new store and says where on stderr. When folders of the same name
  already have stores, it lists them. To keep using one of the files, pass it as `--uri`
  with its `--store`.
- With `read_only`, an existing file opens read-only: writes raise `read_only_store`, and a
  Kuzu file does not block other readers. A store that does not exist is not created and
  fails with [`database_not_found`](errors.md#database_not_found).

SelfGraph creates `~/.selfgraph`, `~/.selfgraph/projects`, and a project's
`.hydradb` folder readable only by you (mode 0700), and a new default SQLite
file with mode 0600. It leaves folders and files that already exist as they are.
To make a folder from an earlier release private, run `chmod 700 ~/.selfgraph`.

A FalkorDB `uri` is `host:port`, or a `redis://`, `rediss://`, `falkor://`, or
`falkors://` URL such as `redis://user:password@host:port`. `rediss://` and
`falkors://` connect over TLS. Any other scheme, such as `bolt://`, is a
`ValidationError`. The URL's user and password are percent-decoded, so write a
literal `%` as `%25`; `auth` takes precedence over them.

## A graph per branch or worktree

Facts and code indexed on a feature branch mix with those of `main` when both use
one namespace. `namespace_from` (`--namespace-from`, `SELFGRAPH_NAMESPACE_FROM`)
adds the current Git branch or worktree to the namespace:

| Value | Namespace, with `namespace` left at `default` |
|-------|-----------|
| `off` | `default` |
| `branch` | `default:branch:feature/login`, the branch name as Git has it |
| `worktree` | `default:worktree:<folder name>-<first 12 hex digits of the SHA-256 of its real path>` |

```bash
export SELFGRAPH_NAMESPACE_FROM=branch
selfgraph code index .
selfgraph init          # prints the namespace in use
selfgraph namespaces    # lists every branch's graph in the store
```

- Git is read from the working directory once, when the graph opens. An open
  graph, a running MCP server, and `code index --watch` stay on that branch.
- The first run on a branch starts an empty graph. Nothing is copied from `main`,
  and data already in `default` stays there.
- `branch` fails with `field="namespace_from"` outside a Git repository, on a
  detached HEAD, as during a rebase, and on a branch whose name is not valid UTF-8,
  and reads and writes nothing. `worktree` works
  on a detached HEAD and fails outside a work tree below the home folder.
- Each worktree already has its own default store file. `worktree` separates them
  in a store they share, such as a server.
- `code hook install --namespace-from branch` indexes each branch into its own
  graph on commit, merge, and checkout.
- `migrate` ignores the setting and copies namespaces under their stored names.

Deleting or renaming a branch leaves its graph under the old name. Drop it by its
full name, with the setting off:

```bash
selfgraph --namespace-from off --namespace default:branch:feature/login drop-namespace --yes
```

## Concurrency

Inserts are idempotent upserts. Re-running one never duplicates data and
reconciles a partial earlier write. A multi-item insert validates every reference
before writing anything.

| | Transactional (Neo4j, Memgraph) | SQLite | Auto-commit (HydraDB, Kuzu, LadybugDB, FalkorDB) |
|---|---|---|---|
| A failed batch | Rolls back as one unit. | Rolls back as one unit. | Can leave some of its writes in place. HydraDB runs writes that do not depend on each other concurrently, so they need not be the earlier ones. An update cut off between retiring a relation's or preference's current version and writing the next leaves no current version, and the next update or insert of it completes the write. One that finds a write of it still running in the same process, in a task that shares its outer transaction, raises `TransientError` instead. A decision update leaves the steps alone when they are unchanged, and writes new steps before it deletes stale ones, so a cut off update never loses a step. |
| A failed insert with a `source_id` | Rolls back as one unit. | Rolls back as one unit. | Retires what the source no longer states, merges the entities a fuzzy match joined, and links the new version to its source as its last writes, so a failed insert never leaves its new version as the source's only current one, and running `insert.text` or `insert.sync` again writes the text in full. |
| A supersede write cut off by a crash | Rolls back as one unit. | Rolls back as one unit. | Writes the retirements ahead of the new versions, so a cut off write can leave a `max_count` endpoint with fewer current relations than before, never with more than `max_count`. Run the same insert again to complete it. |
| A `sources.retire` or `replace_source` cut off before restore | Rolls back as one unit. | Rolls back as one unit. | Retires the source's relations before restoring displaced `max_count` relations and marks old source versions replaced last, so retrying sees what this source already retired and finishes the restore. |
| An `entities.merge`, `entities.retype`, or `maintenance.rename_type` cut off part way | Rolls back as one unit. | Rolls back as one unit. | Writes every relation, preference, and decision at its new id before it deletes the old one, and deletes the absorbed or retyped entity last, so a cut off call loses nothing. Run the same call again to finish it: a merge record or new entity that a cut off call already wrote is read as that call, not as a conflict. Until it finishes, a merge or retype that would move either of its entities elsewhere raises `ValidationError` with code [`unfinished_move`](errors.md#unfinished_move), which names the call to run again. |
| Writers in one process | Serialized per subject node. | One write at a time per file, across every store object on it. | One write at a time per store object. Kuzu and LadybugDB share one queue across every store object on the same path, FalkorDB one lease per graph, and HydraDB one lease per database ([details](#writers-in-separate-processes-on-the-auto-commit-stores)). A write inside a write on another store, as a hook may do, waits up to 5 seconds for that store and then raises `write_conflict`. |
| Writers in separate processes | Each keeps its own version. A loser under heavy contention raises `TransientError` to retry. | One write at a time per file. A write holds the file's write lock from its first read to its commit, so `max_count` and merges hold. A writer that waits too long for the lock raises [`write_conflict`](errors.md#write_conflict), as [SQLite](#sqlite) describes. | One writer at a time ([details](#writers-in-separate-processes-on-the-auto-commit-stores)). |

Within one process, one concurrent `create` of an id wins and the rest raise
`ConflictError`. Every backend keeps exactly one current version per relation or
preference. On Neo4j, `replace_source` writes of one source id run one after the
other, and so do inserts whose new entities share a name, alias, or external id,
so concurrent writers end as if run in turn. A fuzzy or LLM match between names
that share no form is not serialized. Memgraph isolates snapshots, so it
serializes these writes only through a row both update, such as a source written
before.

### Writers in separate processes on the auto-commit stores

- Kuzu and LadybugDB let only one process open a database for writing.
- FalkorDB runs one write at a time per graph: a write holds a lease on the
  Redis key `selfgraph:write-lock:<graph>` from its first read to its last
  write, so `max_count` and merges hold and each relation keeps one current
  version. A writer waits up to 5 seconds per try for the lease and then raises
  [`write_conflict`](errors.md#write_conflict), which SelfGraph retries. A
  writer that dies holding the lease frees it after 10 seconds, and one that
  lost its lease stops before its next statement with `write_conflict`.
- HydraDB does the same with a lease on one `_SgWriteLock` node per database,
  which a writer takes with HydraDB's atomic guarded upsert. Every namespace in
  a database shares that lease, so HydraDB runs one write at a time across the
  whole database. A live holder renews the lease every few seconds, and a waiter
  treats it as dead once it has seen no renewal for 10 seconds on its own clock,
  so clock differences between machines do not matter. A write that stalled for
  longer than that, so its lease may have been taken over, stops before its next
  write statement and raises [`write_conflict`](errors.md#write_conflict), which
  SelfGraph retries.
- On both, SelfGraph checks the lease before it sends a statement and the server
  does not check it, so a process paused between the check and the send for
  longer than the lease (10 seconds, 30 on hosted HydraDB) can still send that
  one statement after another writer has taken over.

## A custom backend

To add a store to SelfGraph itself, see [Adding a store](contributing/adding-a-store.md).

Implement every `GraphStore` method and pass your store to `SelfGraph`:
`initialize`, `transaction`, `run_cypher`, `get_node`, `node_exists`, `lock_node`,
`upsert_node`, `upsert_nodes`, `remove_node_label`, `match_nodes`,
`count_nodes_in_ns`, `count_edge_versions_in_ns`, `count_nodes_by_ns`,
`delete_node`, `delete_nodes`, `delete_nodes_by`,
`create_edge`, `create_edges`, `get_current_edge`, `list_edge_versions`,
`update_current_edge`, `delete_edges`, `match_edges`, `count_edges_by_ns`,
`child_nodes`, and `delete_edges_touching_by_type` (camelCase in TypeScript).
`SelfGraph(store)` raises `ValidationError` with field `store` naming the first
one missing. `match_nodes` returns nodes in `id` order and `match_edges` edges in
`id` and then `revision` order; `child_nodes` may return children in any order.
`--store`, `SELFGRAPH_STORE`, and the MCP server open only the built-in stores, so
a custom store works only through `SelfGraph(store)`. The rest are optional, and
SelfGraph uses them when present:
`nodes_exist`, `lock_nodes`, `lock_keys`, `upsert_new_nodes`, `upsert_typed_nodes`,
`hold_writes`, `read_snapshot`, `delete_edges_from`,
`iter_nodes`, `iter_edges`, `edge_versions`, `children_of`, `entities_matching`,
`seed_candidates`, `read_plan`, `missing_name_indexes`, `check_node_writes`,
`check_edge_writes`, `close`, and the flags `parallel_reads`,
`lock_refreshes_reads`, `isolates_processes`, and `waits_for_writers`.
Keep the dialect inside the store. In TypeScript, a Cypher
engine can instead extend `CypherPrimitives` and implement `_run`. A custom
`run_cypher` takes keyword arguments `timeout` (seconds) and `max_rows`
(a third `{ timeout, max_rows }` argument in TypeScript); apply the timeout when
the engine has one.

Namespace drops use `count_nodes_in_ns(ns, label)` for dry runs and
`count_edge_versions_in_ns(ns)` for both previews and deletion. Filter by
namespace before grouping. Return edge counts keyed by
`(from_label, to_label, is_current)` in Python and rows of
`[fromLabel, toLabel, isCurrent, count]` in TypeScript. Omit empty groups.

Property keys and `order_by` columns reach the primitives as plain identifiers
(letters, digits, and underscores); the built-in stores reject anything else with
`ValidationError`. A store with a write limit can implement the optional
`check_node_writes(ns, label, rows)` and `check_edge_writes(ns, from_label, to_label, rows)`
(`checkNodeWrites` and `checkEdgeWrites` in TypeScript). SelfGraph calls them
before each write, so a raise leaves that write undone.
A store whose writes other processes can interleave sets
`isolates_processes = False` (`isolatesProcesses` in TypeScript), so SelfGraph
logs this warning once per store object, which
[Warnings and logging](errors.md#warnings-and-logging) shows how to silence:

```text
MyStore isolates writes only within one store object in one process; writers in other processes or on other store objects for the same graph can exceed max_count and lose merges, so route writes through one store object (docs/backends.md#concurrency)
```
A store that already waits for another writer's lock before raising
`TransientError` sets `waits_for_writers = True` (`waitsForWriters`), so
SelfGraph raises that error at once instead of retrying the write.

## Raw Cypher

The SDK, CLI, and MCP reject queries over 65,536 UTF-8 bytes or 32 levels of
parentheses, brackets, and braces before dispatching to a backend. Delimiters
inside strings, quoted identifiers, and comments do not count toward depth.

`graph.run_cypher()` sends a statement straight to the backend. It sees the
physical storage rather than the typed model, so it is not portable across
backends.

- It is not scoped to the namespace. Filter on `ns` yourself.
- It can write, as can `selfgraph query`. Only the MCP `run_cypher` tool is
  read-only.
- `result.counters` is always empty on Kuzu.
- On Kuzu, both SDKs return a result value in one form, read from its column type. An
  integer, or a `DECIMAL` of at most 15 digits, is a number while a double holds it exactly,
  and is its decimal text beyond that (Python: `INT64`, `UINT64`, `INT128`, and wider
  `DECIMAL` values). A `DATE` is `YYYY-MM-DD`, a timestamp is `YYYY-MM-DDTHH:MM:SS[.ffffff]Z`
  in UTC, an interval is an ISO 8601 duration such as `P1DT2H3M4.5S` (a month counts as 30
  days), a `BLOB` is hex, and a `UNION` is the value it holds.
- The Kuzu Node driver rounds an `INT64` or `UINT64` beyond 2^53, a `DECIMAL` of more than
  15 digits, and a timestamp or interval to milliseconds before the SDK sees it. The
  TypeScript SDK raises [`inexact_value`](errors.md#inexact_value) for the first two,
  naming the column, so `cast(x AS STRING)` it in the query. Timestamps and intervals
  keep only milliseconds there, and a timestamp before 1970 rounds toward 1970. The driver
  does not say which member a `UNION` value holds, so TypeScript raises the same code when
  two members share a driver type, such as `INT64` and `DOUBLE`. A node, relationship, or
  path reads each property with the type its table declares. A `MAP` key keeps Kuzu's text
  in TypeScript, which Python matches except for `INTERVAL` and `BLOB` keys.
- The Kuzu store reopens its connection every 500 statements to free the memory
  Kuzu keeps per statement, so a `CALL` setting or `USE` may not last until a
  later statement. It does not reopen between statements of a typed read or
  while a raw transaction is open.

Every SelfGraph node carries a kind label:

| Label | Holds |
|-------|-------|
| `Entity`, `Profile`, `DecisionTrace`, `DecisionStep` | The graph's own records |
| `Source`, `SourceVersion`, `Chunk`, `Evidence` | Sources and what they back |
| `EntityMerge`, `EntityMergeEntry` | A merge, and each source or rewrite in it |
| `Tombstone` | One entity or relation delete |
| `EntityEmbedding` | An entity's vector, written only by `seeds="embeddings"` |

The entity type is the `type` property. Neo4j, Memgraph, and FalkorDB also add it as a
second label. HydraDB does so when the type uses only ASCII letters, digits, `_`, `.`, or
`-`.

**Edge keys.** Neo4j, Memgraph, and FalkorDB keep one `EdgeKey` node per relationship, with
its source node in `k.label` and `k.src`. Kuzu keeps the same in table `E`. A lookup by
relationship id uses that key, so it does not find a relationship written with raw Cypher.
An older graph gets its keys on the first writable open. Until then, a Kuzu file opened
`read_only` scans instead.

**Entity keys.** The same stores keep one `EntityKey` node per entity match key (`k.ns`,
`k.key`, and the entity id in `k.eid`), indexed, so entity resolution seeks the entities
that share a key instead of scanning them all. An older graph gets its keys on the first
writable open. Until then, `entities.find` on a `read_only` store finds nothing.

| | Neo4j, Memgraph, FalkorDB | Kuzu | HydraDB |
|---|---|---|---|
| Node label | `Entity` and the type, e.g. `Person` | table `N`; kind in `n.label` | `Entity`, and the type when it is a valid HydraDB label |
| SelfGraph id | `n.id` | `n.id` | `n.sid` (`n.id` is an internal integer) |
| Namespace | `n.ns` | `n.ns` | `n.ns` |
| Other fields | properties such as `n.type`, `n.name`, `n.properties_json` | JSON in `n.doc`, read with `json_extract(n.doc, 'name')` | scalar properties such as `n.type`, `n.name`; the full record as JSON in `n.doc` |
| Relation | the relation type, e.g. `[r:WORKS_AT]` | table `R`; type in `r.etype` | `[r:RELATES]`; type in `r.etype` |
| `MATCH (n:Person)` | matches | error, no such table; match `(n:N)` and filter on `json_extract(n.doc, 'type') = '"Person"'` | matches; a type that is not a valid HydraDB label, such as `Big Co`, is rejected as a label, so filter on `n.type` |

- Relations keep every version. Add `r.is_current = true` to read only the
  current one.
- Returned nodes and relationships omit SelfGraph's internal `_lock` counter,
  which Neo4j, Memgraph, and FalkorDB keep on locked nodes. `RETURN n._lock`
  still reads it.
- Neo4j, Memgraph, and FalkorDB also keep an internal `_keys` list on each
  entity: its folded name, aliases, and external ids, which SelfGraph writes
  to the entity's `EntityKey` nodes. Returned nodes omit it too. An entity
  written with raw Cypher has no `EntityKey` nodes, so resolution does not find
  it until SelfGraph rewrites it; a raw Cypher change to the name, aliases, or
  external ids of an entity leaves its keys out of date.
- Kuzu rejects a parameter the statement does not use. Its `json_extract` returns
  JSON text, so a string compares against its quoted form (`'"Person"'`).
- HydraDB runs a narrow openCypher subset. `RETURN` accepts only `alias.property`
  items and `count(*)`, so write `RETURN n.sid`, not `RETURN n`, and `count(*)`,
  not `count(n)`. Match edges by `RELATES` and `r.etype`, not by relation type. A
  typed pattern such as `[r:WORKS_AT]` matches nothing, and `selfgraph query` and the
  MCP `run_cypher` tool say so in a warning.
- HydraDB also stores `_SgEntityKey` nodes: an index of every entity's folded
  name, aliases, and external ids, which entity resolution looks up instead of
  reading every entity. They are not SelfGraph records, but carry the entity's
  `ns`. An entity written with raw Cypher is not indexed, so resolution does
  not see it.

### Raw Cypher limits

Every `run_cypher` call, and so `selfgraph query` and the MCP `run_cypher` tool, runs
with a timeout and a row cap. A query that runs past the timeout or returns more rows
than the cap raises [`cypher_run_limit`](errors.md#cypher_run_limit) instead of holding
the store. The defaults are 30 seconds and 10,000 rows. Change them for a graph with
the `cypher_timeout` and `cypher_max_rows` options, or for one call with `timeout` and
`max_rows` (`{ timeout, max_rows }` in TypeScript). The CLI and MCP server use the
defaults. The cap raises; it never truncates.

| Store | Timeout | Row cap |
|-------|---------|---------|
| Kuzu | The connection's query timeout, set for the raw query alone and cleared after it. | Checked before any row is read. |
| Neo4j, Memgraph | The Bolt transaction timeout of the query's auto-commit transaction. Neo4j checks it periodically, so a query can finish or run a little past a very short timeout. Memgraph applies it only where its server honors the client timeout. | Checked after the rows are read. |
| FalkorDB | FalkorDB's per-query `TIMEOUT`. The server may apply it to reads only. | Checked after the rows are read. A result that reaches the server's `RESULTSET_SIZE`, which drops the rows past it, also raises. A server that does not let the client read `RESULTSET_SIZE` logs one warning per store instead, and can cut a result short. |
| HydraDB | None: the store sends no timeout. It waits for the reply for `timeout` plus its `read_timeout`. | Checked after the rows are read. |
| A custom store | Whatever its `run_cypher` does with `timeout`. | Checked after the rows are read. |

On Kuzu every statement waits on one lock per database, so the timeout also bounds how
long a raw query can hold up other calls and `close()`.

These list current `WORKS_AT` edges in the graph's namespace, one per backend
family:

```python
# Neo4j, Memgraph, FalkorDB
await graph.run_cypher(
    "MATCH (a:Person)-[r:WORKS_AT]->(b:Entity) WHERE a.ns = $ns AND r.is_current = true "
    "RETURN a.id AS person, b.id AS company",
    {"ns": graph.namespace},
)

# Kuzu
await graph.run_cypher(
    "MATCH (a:N)-[r:R]->(b:N) WHERE r.ns = $ns AND r.etype = 'WORKS_AT' AND r.is_current "
    "RETURN a.id AS person, b.id AS company",
    {"ns": graph.namespace},
)

# HydraDB
await graph.run_cypher(
    "MATCH (a:Entity)-[r:RELATES]->(b:Entity) WHERE r.ns = $ns AND r.etype = 'WORKS_AT' "
    "AND r.is_current = true RETURN a.sid AS person, b.sid AS company",
    {"ns": graph.namespace},
)
```

### Cypher notes

The MCP `run_cypher` tool and the CLI `query` command explain a query that
returns no rows. `warnings` names:

- each label or relationship type the namespace never stored, with the stored
  ones;
- each `name` literal no entity has exactly, when one differs only by letter
  case or spacing;
- on Kuzu and HydraDB, which keep every relation under one edge type (`R` and
  `RELATES`), each relationship type used in a pattern, with a note to match that
  edge type and filter on `r.etype`. On those stores, each relation type that
  an `r.etype` filter compares to (`=`, `IN [...]`, or `{etype: '...'}`) and the
  namespace never stored gets the same "not stored" note;
- each stored entity type used as a label on a store that keeps it out of
  labels, with the pattern that matches it. Kuzu keeps every entity in table
  `N`, so `MATCH (n:Person)` gets
  `match (n:N) and filter on json_extract(n.doc, 'type') = '"Person"'`.
  HydraDB does the same for a type that is not a valid HydraDB label, such as
  `Big Co`: `match (n:Entity) and filter on n.type = 'Big Co'`.

When the backend rejects the query instead (Kuzu does for an unknown label), the
same notes are appended to the error. On a store with a catalog read the notes
take the stored types from it and look name literals up by their match keys;
other stores read every entity and relation. Either way they run only for an
empty or failed query. `graph.run_cypher` in the SDK
does not add them.

## Errors

Store failures raise `StoreError`. Common setup mistakes get a plain message:

| Cause | Message |
|-------|---------|
| Wrong token or password on a Bolt store | `authentication failed for <uri>: check the token/password` |
| No `auth` on a Neo4j, Memgraph, or Cypher store whose server needs a login | `authentication failed for <uri>: no credentials were given; pass the auth option (or SELFGRAPH_AUTH)` |
| Unknown database name | `database '<name>' not found` |
| Nothing speaks Bolt at the URI | `could not connect to <uri>: ...`, after at most 10 s |
| No FalkorDB server takes the connection | `failed connecting to FalkorDB at <host>:<port>: ...`, after at most 10 s |
| `store="neo4j"` or `cypher` pointed at a HydraDB server | the parse error from `initialize`, ending `if this is a HydraDB server use store 'hydradb'` |
| Another process has the Kuzu database open | the Kuzu lock error, ending `Kuzu allows one process at a time` |
| The OS refuses a Kuzu database file: no permission on it or its directory, or a read-only filesystem | `could not open Kuzu database '<path>': cannot open file '<file>' (EACCES)`, or `(EROFS)`, ending `or set read_only to read an existing database`, or `make the file readable by this process` when read_only is set (code `invalid_setting`, field `uri`); a plain open of an existing database in a folder it cannot write fails on its first statement, reads included since startup writes the schema, with `Kuzu query failed: cannot open file '<path>.wal'`. Only the database file and its `<path>.*` files map this way; a query that cannot read or write another file, such as `LOAD FROM` a CSV, stays `query_failed` |
| A write to a Kuzu database opened read-only | `Kuzu query failed: this Kuzu database is open read-only and refuses writes` (code `read_only_store`) |
| A write to a SQLite database opened read-only | `SQLite statement failed: this SQLite database is open read-only and refuses writes` (code `read_only_store`) |
| Kuzu cannot reserve memory for another database | the Kuzu mmap error, ending `pass a smaller max_db_size` |
| A kuzu package older than 0.11.3 | `KuzuStore needs kuzu 0.11.3 or later, found <version>; pip install "kuzu>=0.11.3"` (code `outdated_package`; TypeScript ends `npm install kuzu@^0.11.3`) |
| A ladybug package older than 0.23.1 | `LadybugStore needs ladybug 0.23.1 or later, found <version>; pip install "ladybug>=0.23.1"` (code `outdated_package`; TypeScript names `@ladybugdb/core` and ends `npm install @ladybugdb/core@^0.23.1`) |
| LadybugDB cannot download its JSON extension on the first open | `LadybugStore could not install the LadybugDB json extension, which LadybugDB downloads once per release on first use: <reason>; open the store once with network access, then it works offline` (code `missing_package`) |
| A `LadybugStore` in a Python process that already loaded kuzu, or a `KuzuStore` after ladybug | `LadybugStore cannot load the 'ladybug' package into a Python process that already loaded 'kuzu'; open it in another process` (code `invalid_setting`, field `store`) |
| A second `KuzuStore` on an open path with other options | `KuzuStore('<path>') is already open with different options: <option> <open> vs <new>` (`ValidationError`) |
| A HydraDB row over the write cap | `HydraDB rejects this write at <n> bytes; ...` |
| A store URI whose user or password has an unencoded `/`, `?`, `#`, `@`, `[` or `]` (brackets around an IPv6 host are fine), or whose user, password or host has a lookalike such as fullwidth `＠` that NFKC turns into one of `/ ? # @ : [ ]` | `the store URI has an unencoded character in its user or password; percent-encode it (/ as %2F, ? as %3F, # as %23, @ as %40, [ as %5B, ] as %5D)` (`ValidationError`, raised before any driver reads the URI) |
| A FalkorDB URL whose user or password has a `%` not followed by two hex digits, or escapes that are not UTF-8 | `the store URI has a malformed percent escape in its user or password; write a literal % as %25 and percent-encode other characters as UTF-8` (`ValidationError`, code `invalid_setting`, field `uri`) |

A URI in these messages, and in the address errors raised before connecting, shows `***` in place of its user and password, as in `redis://***@host:6379`.
A TypeScript store holds the URI it was given, and a FalkorDB password, as a `SecretStr`,
which `console.log`, `util.inspect`, and `JSON.stringify` show as `**********`.

More connection messages are in [Errors](errors.md#connections).

### Optional store primitives

Stores may implement `nodes_exist` (`nodesExist` in TypeScript) to check a bounded
group of node ids without decoding documents. Validation falls back to singular
checks when this primitive is unavailable or fails.

`upsert_new_nodes` (`upsertNewNodes`) is an upsert hint for groups read as absent.
It must preserve ordinary upsert behavior, including key and label repair.

`upsert_typed_nodes(ns, label, by_type)` (`upsertTypedNodes`) takes the rows of
several entity types in one call, for a store that keeps no second label.

`hold_writes()` (`holdWrites`) lets a store that commits each statement on its own
commit a whole write at once. It is called inside `transaction()`, before the first
write. From then on the store keeps the writes, with deletions and updates in their
order, and commits them together when the transaction ends, or drops them when it
fails. A group that holds more than 64 MB is committed in parts as it goes, so if it
fails later, the parts committed before stay. A raw Cypher statement still runs at
once. Reads until then return the graph as it was before those writes. An edge
written before its endpoints in the same group may be kept, where a group that holds
nothing drops it. `KuzuStore` and `LadybugStore` implement it.

Transaction writers may implement `lock_nodes` (`lockNodes`) to acquire locks in
the supplied order, and `lock_and_get_node` (`lockAndGetNode`) to return properties
after acquiring a lock. Stores whose lock is a no-op declare
`lock_refreshes_reads = False` (`lockRefreshesReads = false`); other stores keep
the read after locking.

A store whose keyset page reads are slow may implement `iter_nodes(ns, label, *, page)`
(`iterNodes` in TypeScript) and `iter_edges(ns, *, from_label, to_label, current_only, page)`
(`iterEdges`). Each yields every matching row in the order `match_nodes` and
`match_edges` read it by id, in pages of at most `page` rows. Whole-namespace scans
(`retrieve` and `search` seeding, `check_answerable`, `diff`, export, maintenance,
and entity resolution) then read through them instead of one `id_gt` query per page.
`KuzuStore` implements both with one query each, since Kuzu re-sorts the table for
every page; other stores page by id.

A store that cannot list every entity may implement `seed_candidates(ns, terms)`
(`seedCandidates` in TypeScript). It returns the stored properties of the entities
whose names hold one of the query words. The words are accent-free, and a word
the query writes with accents is also sent as written, so a store that matches
names as stored finds `José` for a query that spells it so. `retrieve` and
`search` then rank only those candidates with BM25, instead of reading every
entity page.
`check_answerable` without `as_of` judges those candidates and the entities within
`depth` hops of them, and sets `truncated` to true on its report, which leaves
`truncated` out when it is false.

A store that can filter and sort in its own engine may implement `read_plan(ns, plan)`
(`readPlan` in TypeScript) to serve [`graph.query`](retrieval.md#query-plans). `plan` is a
`StorePlan`: checked, with `a` and `b` for the nodes and `r` for the relation between them.
It returns the query it ran, its parameters, and the rows, keyed `c0`, `c1`, ... in `select`
order. Without it, `graph.query` raises `unsupported_read`.

A store that cuts an edge read short, for example at an engine limit, calls
`selfgraph.retrieval.mark_partial()` (`markPartial` in TypeScript) during the read.
Only `match_edges` may come back partial: node reads by id still return every
node that exists.
The `retrieve`, `neighbors`, `find_path`, and impact result of that call then has
`truncated` set to true. `retrieve` and `find_path` leave `truncated` out of their
output when it is false.

For FalkorDB's optional native RESP parser, install `selfgraph[falkordb-fast]`.
The regular `falkordb` extra remains available without it.

## Postgres tables (read-only)

`PgHydraDBStore` reads tables that already live in Postgres. It uses
[pg_hydradb](https://github.com/hydra-db/hydradb/tree/main/crates/pg-hydradb),
a Postgres extension that keeps an index of the links between your tables.
A row of a vertex table is an entity. A row of an edge table is a current relation
with one version. The tables stay the source of truth: the store never writes.

You do the setup. Self Graph never changes anything in your database.

1. Build Postgres 17 with pg_hydradb. Save this as `Dockerfile`:

   ```dockerfile
   FROM postgres:17-bookworm AS build
   RUN apt-get update && apt-get install -y --no-install-recommends build-essential curl \
       ca-certificates pkg-config libclang-dev clang postgresql-server-dev-17
   RUN curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain 1.99.0
   ENV PATH=/root/.cargo/bin:$PATH
   ARG HYDRADB_REF=58390740c6d7f0b2f572b5c0c0170ef59da4a3c5
   RUN mkdir /src && curl -sSfL "https://codeload.github.com/hydra-db/hydradb/tar.gz/${HYDRADB_REF}" \
       | tar -xz -C /src --strip-components 1
   WORKDIR /src/crates/pg-hydradb
   RUN PGRX_PG_CONFIG_PATH=/usr/lib/postgresql/17/bin/pg_config \
       cargo build --release --locked --no-default-features --features pg17

   FROM postgres:17-bookworm
   COPY --from=build /src/crates/pg-hydradb/target/release/libpg_hydradb.so /usr/lib/postgresql/17/lib/pg_hydradb.so
   COPY --from=build /src/crates/pg-hydradb/pg_hydradb.control /src/crates/pg-hydradb/sql/pg_hydradb--0.1.0.sql \
       /usr/share/postgresql/17/extension/
   ```

   Then start it:

   ```sh
   docker build -t pg-hydradb .
   docker run -d --name pg-hydradb -e POSTGRES_PASSWORD=owner -p 5433:5432 pg-hydradb
   ```

   The build compiles Rust, pgrx, and pg_hydradb from source, so the first one
   takes several minutes.
   Port 5433 keeps it clear of a Postgres that already runs on this machine.
   `HYDRADB_REF` is hydradb v0.5.0, the commit that CI tests this store with.
   pg_hydradb 0.1.0 is a preview: to change the commit, drop the graph, build
   again, and register the graph again. On a server you run yourself,
   `just pg-install 17` in the hydradb repository at that commit installs the
   extension instead. Hosted Postgres services do not offer
   pg_hydradb, so use a copy of the tables in a Postgres you control.

2. Register the graph and create a login that can only read. Run this as the
   table owner, for example with `docker exec -i pg-hydradb psql -U postgres`:

   ```sql
   CREATE EXTENSION pg_hydradb;
   CREATE TABLE people (id bigint PRIMARY KEY, full_name text);
   CREATE TABLE companies (slug text PRIMARY KEY, name text NOT NULL);
   CREATE TABLE employment (id bigint PRIMARY KEY,
     person_id bigint NOT NULL REFERENCES people, company_slug text NOT NULL REFERENCES companies);
   INSERT INTO people VALUES (1, 'Ann Lee'), (2, 'Bob Stone');
   INSERT INTO companies VALUES ('acme', 'Acme'), ('globex', 'Globex');
   INSERT INTO employment VALUES (10, 1, 'acme'), (11, 2, 'globex');
   SELECT hydradb.create_graph('work',
     '[{"label": "person", "table": "public.people", "key": "id"},
       {"label": "company", "table": "public.companies", "key": "slug"}]',
     '[{"label": "works_at", "table": "public.employment", "key": "id",
        "source": "person_id", "source_label": "person",
        "target": "company_slug", "target_label": "company"}]');
   CREATE ROLE reader LOGIN PASSWORD 'reader-pw';
   GRANT SELECT ON people, companies, employment TO reader;
   ```

3. Install the extra and connect:

   ```sh
   pip install "selfgraph[postgres]"
   ```

   ```python
   import asyncio

   from selfgraph import PgHydraDBStore, SelfGraph


   async def main():
       store = PgHydraDBStore("postgresql://reader:reader-pw@127.0.0.1:5433/postgres", graph="work")
       async with SelfGraph(store) as graph:
           print(await store.draft_schema())
           print((await graph.retrieve("who works at Acme")).context)
           print(await graph.neighbors("company:acme"))


   asyncio.run(main())
   ```

   In TypeScript, install the `pg` driver next to the SDK:

   ```sh
   npm install @hydradb/selfgraph pg
   ```

   ```ts
   import { PgHydraDBStore, SelfGraph } from "@hydradb/selfgraph";

   const store = new PgHydraDBStore("postgresql://reader:reader-pw@127.0.0.1:5433/postgres", { graph: "work" });
   const graph = new SelfGraph(store);
   console.log(await store.draftSchema());
   console.log((await graph.retrieve("who works at Acme")).context);
   await graph.close();
   ```

   The TypeScript options are `graph`, `names`, `statementTimeout`, `seedLimit`,
   and `poolSize`.

   The CLI and the MCP server take the same store from settings. The URI holds
   the login, and `database` names the pg_hydradb graph. The MCP server also
   needs its extra, `pip install "selfgraph[postgres,mcp]"`:

   ```sh
   selfgraph --store postgres --uri postgresql://reader:reader-pw@127.0.0.1:5433/postgres \
     --database work retrieve "who works at Acme"
   selfgraph --store postgres --uri postgresql://reader:reader-pw@127.0.0.1:5433/postgres \
     --database work mcp --read-only
   ```

**Ids and names.** An entity id is the vertex label and the row key:
`person:1`, `company:acme`. A relation id is `relation:<edge label>:<key>`, such
as `relation:works_at:10`. The entity type and the relation type come from the
labels, as `Schema.from_tables` names a table (`person` is `Person`, `works_at`
is `WORKS_AT`); an edge table with a `kind` column uses each row's kind.
`draft_schema()` returns these types as a schema, with each table as a synonym and
a mapping; a table name that another type also uses gets its schema, so `hr.people`
gives the synonym `hr people`, and a type whose qualified name clashes too gets no
table synonym. An entity's name is its display column: pass `names={"person":
"full_name"}`, or the store takes the first text column called `name`,
`full_name`, `display_name`, `title`, `label`, `login`, or `username`, else the
first text column. A row whose name is NULL shows its key. A store serves one
namespace (`namespace=`, default `default`; the CLI and MCP pass theirs), so two
graphs with different namespaces cannot share one store.

**What works.** `retrieve` from a question or from `entity_ids`, `neighbors`,
`find_path`, `entities.get`, `entities.find`, `relations.get`, and
`check_answerable`. `check_answerable` judges the rows whose names hold a word
of the question, found as `retrieve` seeds them, and the rows within `depth`
hops of them, and sets `truncated` to true on its report
([check_answerable](trust.md#check_answerable)). Each read sees
the rows as they are now: pg_hydradb's triggers update its link index in the same
transaction as the application's write.

**What is refused.** Every write raises `StoreError` with code `read_only_store`.
A read that lists or counts every row (`entities.list`, `relations.list`,
`namespaces`, `suggest_schema`) or runs Cypher raises code
`unsupported_read`; `readiness` reports the graph ready with no counts, and lints
only the name lookup indexes (below).
`check_answerable` with `as_of` or `known_at` raises `unsupported_read` too,
because rows carry no history. A graph that is not registered, is paused for
`hydradb.refresh_graph`, or that the login cannot read fails `initialize` with code
`graph_unavailable`. When a registered table, column, or schema is renamed while
the store is open, the next read reads the registration again and tries once
more; if that also fails, it raises `graph_unavailable` and says that the graph
changed. A query that runs past `statement_timeout` (10 s by default)
raises `TransientError` with code `store_busy`. The timeout must be a positive
number of seconds, or the store raises `ValidationError` with field
`statement_timeout`; one past Postgres's cap of 2**31 - 1 milliseconds
(about 24.8 days) is lowered to that cap.

**What the store runs.** Every statement is fixed in the code. Values are always
bound parameters, and table and column names come only from the pg_hydradb
registry, quoted. Each connection starts with `default_transaction_read_only=on`
and the `statement_timeout`, and the pool runs no reset statement. The URI cannot
turn these off: the store applies its settings after any `options` in the URI,
and ignores a `statement_timeout` in the URI. A connection attempt stops after
`connect_timeout` seconds (60 by default, `connectTimeout` in TypeScript) with
`store_unreachable`, and the message says how long it waited. The statements
are:

- reads of `hydradb.graphs`, `hydradb.graph_vertex_tables`, and
  `hydradb.graph_edge_tables`, with the catalog rows that name their tables and
  columns and, for `readiness`, their pg_trgm indexes;
- `hydradb.reachable_edges(graph, seeds, options)` for one hop at a time;
- `SELECT <key>, <columns> FROM <registered table> WHERE <key> = ANY(...)`;
- `SELECT <key>, <name> FROM <registered table> WHERE <name> ILIKE $1 LIMIT $2`,
  once per table and query word, to find the rows a question names. Up to
  `pool_size` (4) of these run at the same time.

The name lookup reads up to `seed_limit` (200) rows per table and word. A
trigram index makes it fast on a large table:

```sql
CREATE EXTENSION pg_trgm;
CREATE INDEX people_full_name_trgm ON people USING gin (full_name gin_trgm_ops);
```

`readiness` reports each display column with no pg_trgm index (`gin_trgm_ops` or
`gist_trgm_ops`, valid and not partial) as a [`missing_trgm_index`](trust.md#readiness)
lint, whose sample holds the statement to run for that column:
`CREATE INDEX "people_full_name_trgm" ON "public"."people" USING gin ("full_name" gin_trgm_ops);`.
Create the extension first.

**Limits.** One hop reads at most 5,000 edges per row, pg_hydradb's limit; a row
with more edges is read partially and the result has `truncated` set to true.
pg_hydradb still loads every edge of such a row, about 0.5 s for 50,000 edges.
pg_hydradb refuses walks for a login that row-level security applies to. An edge
label or kind whose type Self Graph keeps for its own edges (such as `prefers` or
`has_profile`) fails with `graph_unavailable`; register it under another label. An
edge row whose kind gives such a type, or no valid type, is left out of reads, and
the result has `truncated` set to true. Name
lookups use Postgres `ILIKE`, so a spelling that differs only by full Unicode case
folding (`ß` and `ss`) is not found. A text key that is not already in id form
(it has capitals, spaces, or a `%`) is percent-escaped in its id: the key
`ACME Corp` of the `company` label gives `company:%41%43%4d%45%20%43orp`. Use ids
as reads return them. Rows carry no other properties, sources, or history.
