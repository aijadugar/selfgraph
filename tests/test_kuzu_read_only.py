from __future__ import annotations

import asyncio
import hashlib
import importlib
import os
import subprocess
import sys
import tempfile
import threading
from contextlib import contextmanager
from pathlib import Path

import pytest
from helpers import KUZU, LADYBUG, TEST_STORE, EmbeddedStore, run

from selfgraph import SelfGraph, StoreError, SyncSelfGraph, runtime
from selfgraph.runtime import GraphSettings

FACTS = {
    "entities": [
        {"id": "person:ann", "type": "Person", "name": "Ann"},
        {"id": "company:acme", "type": "Company", "name": "Acme"},
    ],
    "relations": [{"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": "company:acme"}],
}
BOB = {"entities": [{"id": "person:bob", "type": "Person", "name": "Bob"}]}
HOLD = (
    f"import sys, time\nfrom selfgraph import {EmbeddedStore.__name__} as Store\nstore = Store(sys.argv[1], read_only=len(sys.argv) < 3)"
    "\nprint('ready', flush=True)\ntime.sleep(60)"
)


class FailsToInitialize(EmbeddedStore):
    async def initialize(self) -> None:
        raise StoreError("setup failed")


def built() -> str:
    path = str(Path(tempfile.mkdtemp()) / "graph.kuzu")

    async def build() -> None:
        async with SelfGraph(store=EmbeddedStore(path)) as graph:
            await graph.insert.facts(FACTS)

    run(build())
    return path


def drop_key_table(path: str, table: str = "K") -> None:
    kuzu = importlib.import_module(EmbeddedStore.package)

    db = kuzu.Database(path)
    conn = kuzu.Connection(db)
    conn.execute(f"DROP TABLE {table}")
    conn.close()
    db.close()


@contextmanager
def held_read_only(path: str, *writes: str):
    """Hold a Kuzu database open read-only in another process for the duration of the block.

    @param path (str): the database path.
    @param writes (str): any value to hold it read-write instead.
    @return (Iterator[subprocess.Popen]): the process that holds the file while the block runs.
    """
    proc = subprocess.Popen([sys.executable, "-c", HOLD, path, *writes], stdout=subprocess.PIPE, text=True)
    try:
        assert proc.stdout.readline() == "ready\n"
        yield proc
    finally:
        proc.kill()
        proc.wait()


async def read_only(path: str, store: EmbeddedStore | None = None) -> tuple[list[str], str]:
    async with SelfGraph(store=store or EmbeddedStore(path, read_only=True)) as graph:
        ids = sorted(e.id for e in (await graph.entities.list()).items)
        context = (await graph.retrieve("who works at Acme")).context
    return ids, context


async def write_bob(path: str) -> str:
    async with SelfGraph(store=EmbeddedStore(path)) as graph:
        await graph.insert.facts(BOB)
        return (await graph.entities.get("person:bob")).name


@pytest.mark.skipif(not KUZU, reason="read_only is Kuzu's")
def test_a_graph_built_read_write_reads_back_read_only():
    ids, context = run(read_only(built()))
    assert ids == ["company:acme", "person:ann"]
    assert "Ann -[WORKS_AT]-> Acme" in context


@pytest.mark.skipif(not KUZU, reason="read_only is Kuzu's")
def test_a_graph_stored_before_the_key_table_reads_back_read_only():
    path = built()
    drop_key_table(path)
    ids, context = run(read_only(path))
    assert ids == ["company:acme", "person:ann"]
    assert "Ann -[WORKS_AT]-> Acme" in context


@pytest.mark.skipif(not KUZU, reason="read_only is Kuzu's")
def test_a_graph_stored_before_the_edge_key_table_reads_relation_history_read_only():
    path = built()
    drop_key_table(path, "E")

    async def history() -> tuple[str, int]:
        async with SelfGraph(store=EmbeddedStore(path, read_only=True)) as graph:
            rel = (await graph.relations.list()).items[0]
            return (await graph.relations.get(rel.id)).type, len(await graph.relations.versions(rel.id))

    assert run(history()) == ("WORKS_AT", 1)


@pytest.mark.skipif(not KUZU, reason="read_only is Kuzu's")
def test_a_failed_read_only_open_leaves_the_path_open_to_a_read_write_store():
    path = built()

    async def fail() -> None:
        async with SelfGraph(store=FailsToInitialize(path, read_only=True)):
            pass

    with pytest.raises(StoreError, match="setup failed"):
        run(fail())
    assert run(write_bob(path)) == "Bob"


@pytest.mark.skipif(not KUZU, reason="read_only is Kuzu's")
def test_a_failed_sync_read_only_open_leaves_the_path_open_to_a_read_write_store():
    path = built()
    with pytest.raises(StoreError, match="setup failed"), SyncSelfGraph(store=FailsToInitialize(path, read_only=True)):
        pass
    assert run(write_bob(path)) == "Bob"


@pytest.mark.skipif(
    not KUZU or (LADYBUG and sys.platform == "win32"), reason="LadybugStore holds no read lock on Windows"
)
def test_a_store_on_a_file_another_process_reads_opens_read_only_and_refuses_writes():
    path = built()
    with held_read_only(path):
        ids, context = run(read_only(path, EmbeddedStore(path)))
        with pytest.raises(StoreError) as write:
            run(write_bob(path))
        with pytest.raises(StoreError) as locked:
            EmbeddedStore(path, read_only=False)
    assert ids == ["company:acme", "person:ann"]
    assert "Ann -[WORKS_AT]-> Acme" in context
    assert (write.value.code, str(write.value)) == (
        "read_only_store",
        f"{EmbeddedStore.engine} query failed: this {EmbeddedStore.engine} database is open read-only and refuses writes",
    )
    assert locked.value.code == "store_locked"
    assert run(write_bob(path)) == "Bob"


@pytest.mark.skipif(
    not KUZU or (LADYBUG and sys.platform == "win32"), reason="LadybugStore holds no read lock on Windows"
)
def test_busy_timeout_waits_for_another_process_to_close_the_file():
    path = built()
    settings = GraphSettings(store=TEST_STORE, uri=path, kuzu_busy_timeout="30")
    with held_read_only(path) as holder:
        with pytest.raises(StoreError) as locked:
            EmbeddedStore(path, read_only=False, busy_timeout=0.1)
        assert locked.value.code == "store_locked"
        release = threading.Timer(0.3, holder.kill)
        release.start()
        store = EmbeddedStore(path, busy_timeout=30)
        assert (store._read_only, holder.wait() is None) == (False, False)
        run(store.close())
    with pytest.raises(StoreError, match="busy_timeout must be a non-negative number of seconds, got -1"):
        EmbeddedStore(path, busy_timeout=-1)
    seen = []
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(EmbeddedStore, "__init__", lambda self, path, **options: seen.append(options))
        runtime._build_store(settings)
    assert seen == [{"busy_timeout": 30.0}]


@pytest.mark.skipif(TEST_STORE != "kuzu", reason="migrate reads a Kuzu source")
@pytest.mark.parametrize("apart", [False, True])
def test_migrate_waits_for_another_process_to_close_the_kuzu_source(tmp_path, apart):
    path = built()
    settings = GraphSettings(kuzu_busy_timeout="30")

    async def names() -> list[str]:
        if apart:
            async with runtime._read_apart(path, {}, 30.0) as (found, _, _):
                return found
        copied = await runtime.migrate_graph(path, str(tmp_path / "copy.sqlite"), scope=settings)
        return [row["namespace"] for row in copied["namespaces"]]

    with held_read_only(path, "writes") as holder:
        release = threading.Timer(1, holder.kill)
        release.start()
        assert run(names()) == ["default"]
        release.join()


@pytest.mark.skipif(not KUZU, reason="read_only is Kuzu's")
def test_two_stores_on_a_file_another_process_reads_both_open_read_only():
    path = built()

    async def both() -> list[tuple[list[str], str]]:
        return list(await asyncio.gather(read_only(path, EmbeddedStore(path)), read_only(path, EmbeddedStore(path))))

    with held_read_only(path):
        results = run(both())
    for ids, context in results:
        assert ids == ["company:acme", "person:ann"]
        assert "Ann -[WORKS_AT]-> Acme" in context


@pytest.mark.skipif(not KUZU, reason="read_only is Kuzu's")
def test_the_default_kuzu_file_is_one_per_project_and_opens_read_only_for_a_read_only_server(monkeypatch, tmp_path):
    home = tmp_path / "home"
    app = home / "work" / "app"
    (app / ".git").mkdir(parents=True)
    (app / "src").mkdir()
    (home / "other").mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))

    def default_in(folder: Path) -> str:
        monkeypatch.chdir(folder)
        return runtime._default_store_path(TEST_STORE)

    digest = hashlib.sha256(os.path.realpath(app).encode()).hexdigest()[:12]
    expected = str(home / ".selfgraph" / "projects" / f"app-{digest}.{TEST_STORE}")
    assert default_in(app) == default_in(app / "src") == expected
    other = default_in(home / "other")
    assert other != expected and Path(other).name.startswith("other-")
    assert default_in(home) == str(home / ".selfgraph" / f"default.{TEST_STORE}")
    monkeypatch.chdir(app / "src")
    with pytest.raises(StoreError) as missing:
        runtime._build_store(GraphSettings(store=TEST_STORE, read_only=True))
    assert (missing.value.code, os.path.exists(expected)) == ("database_not_found", False)
    fresh = runtime._build_store(GraphSettings(store=TEST_STORE))
    joined = runtime._build_store(GraphSettings(store=TEST_STORE, read_only=True))
    assert (fresh._read_only, joined._read_only, os.path.exists(expected)) == (False, False, True)
    run(joined.close())
    run(fresh.close())
    store = runtime._build_store(GraphSettings(store=TEST_STORE, read_only="1"))
    assert store._read_only is True
    run(store.close())


def test_a_git_repo_in_the_home_folder_does_not_make_home_every_folder_s_project(monkeypatch, tmp_path):
    home = tmp_path / "home"
    (home / ".git").mkdir(parents=True)
    (home / "notes" / "a").mkdir(parents=True)
    (home / "client").mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))

    def default_in(folder: Path) -> str:
        monkeypatch.chdir(folder)
        return runtime._default_store_path("sqlite")

    projects = home / ".selfgraph" / "projects"
    notes, client = default_in(home / "notes" / "a"), default_in(home / "client")
    assert (Path(notes).parent, Path(client).parent) == (projects, projects)
    assert Path(notes).name.startswith("a-") and Path(client).name.startswith("client-")
    assert default_in(home) == str(home / ".selfgraph" / "default.sqlite")


@pytest.mark.skipif(not KUZU, reason="read_only is Kuzu's")
def test_read_only_keeps_in_memory_kuzu_writable():
    assert runtime._build_store(GraphSettings(store=TEST_STORE, uri=":memory:", read_only=True))._read_only is False


def test_read_only_masks_a_server_uri_given_to_sqlite():
    with pytest.raises(StoreError) as wrong:
        runtime._build_store(GraphSettings(store="sqlite", uri="bolt://user:hunter2@h:1/x", read_only=True))
    assert wrong.value.code == "invalid_setting" and "hunter2" not in str(wrong.value)


def test_read_only_names_a_missing_relative_store_by_its_absolute_path(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    with pytest.raises(StoreError) as missing:
        runtime._build_store(GraphSettings(store="sqlite", uri="typo.sqlite", read_only=True))
    assert str(missing.value).startswith(f"no store exists at {str(tmp_path / 'typo.sqlite')!r}")
