import asyncio
import collections
import json
import os
import re
import subprocess
import sys
from pathlib import Path

import pytest
from helpers import KUZU, SQLITE, EmbeddedStore

import selfgraph
from selfgraph import SelfGraph, StoreError, _ops, _serde
from selfgraph._serde import L_ENTITY, L_EVIDENCE, L_SOURCE, L_WRITE_GENERATION
from selfgraph.ids import source_node_id
from selfgraph.stores import SQLiteStore

pytest.importorskip("tree_sitter_python")
pytestmark = pytest.mark.skipif(not (KUZU or SQLITE), reason="opens database files")

HOLDS = hasattr(EmbeddedStore, "hold_writes")
commits_whole = pytest.mark.skipif(not (SQLITE or HOLDS), reason="the store commits every statement on its own")
STAMP = re.compile(r"20\d\d-\d\d-\d\dT[0-9:.]+(?:\+00:00|Z)")
LABELS = sorted(
    value for name, value in vars(_serde).items() if name.startswith("L_") and value not in (L_WRITE_GENERATION, None)
)
FILES = {
    "a.py": "import os\nfrom b import helper\n\ndef one(x):\n    return helper(os.path.join(x))\n",
    "b.py": "import os\nimport json\n\ndef helper(v):\n    return json.dumps(os.fspath(v))\n",
    "c.py": "import os, json\nfrom a import one\n\ndef three():\n    return one(json.loads(os.sep))\n",
}
KILL = """
import asyncio, os, signal, sys
from selfgraph import SelfGraph
from selfgraph.stores import {store} as Store
point, path, root = int(sys.argv[1]), sys.argv[2], sys.argv[3]
writes = [0]
def step(statement):
    if isinstance(statement, str) and any(word in statement for word in ("INSERT", "MERGE", "CREATE (")):
        writes[0] += 1
        if writes[0] == point:
            os.kill(os.getpid(), signal.SIGKILL)
async def main():
    graph = SelfGraph(Store(path))
    await graph._ensure_ready()
    if hasattr(graph.store, "_plan"):
        plan = graph.store._plan
        graph.store._plan = lambda conn, query: (step(query), plan(conn, query))[1]
    else:
        run = graph.store._sqlite
        graph.store._sqlite = lambda call, *args: (step(args[0] if args else None), run(call, *args))[1]
    await graph.code.index(root)
asyncio.run(main())
"""


class Stopped(Exception):
    pass


def store(path: Path):
    """Open the store under test on a file. @param path (Path): the file. @return (GraphStore): the store."""
    return SQLiteStore(str(path)) if SQLITE else EmbeddedStore(str(path))


@pytest.fixture(autouse=True)
def uncached(monkeypatch):
    async def skip(*_args):
        return None

    monkeypatch.setattr("selfgraph.code._index.save_cache", skip)


@pytest.fixture
def root(tmp_path):
    folder = tmp_path / "app"
    folder.mkdir()
    for name, text in FILES.items():
        (folder / name).write_text(text, encoding="utf-8")
    return folder


async def stored(graph: SelfGraph) -> collections.Counter:
    """Count every node and edge of the graph as stored, with its times and write tokens left out.

    @param graph (SelfGraph): the graph.
    @return (Counter): the encoded rows.
    """
    rows: collections.Counter = collections.Counter()

    def text(props: dict) -> str:
        return STAMP.sub("time", json.dumps(props, sort_keys=True))

    for label in LABELS:
        for node in await graph.store.match_nodes(graph.namespace, label, limit=100_000):
            rows[label, text(node)] += 1
        for edge in await graph.store.match_edges(graph.namespace, from_label=label, limit=100_000):
            rows[edge["from_id"], edge["type"], edge["to_id"], text(edge["props"])] += 1
    return rows


async def progress(graph: SelfGraph) -> dict[str, str]:
    """Tell how much of each file the graph holds.

    @param graph (SelfGraph): the graph.
    @return (dict[str, str]): complete, absent, or partial, by path.
    """
    held = {}
    for path in FILES:
        if await _ops.current_versions(graph.store, graph.namespace, path):
            held[path] = "complete"
            continue
        source = await graph.store.node_exists(graph.namespace, L_SOURCE, source_node_id(path))
        rows = await graph.store.match_nodes(graph.namespace, L_EVIDENCE, equals={"source_id": path})
        held[path] = "partial" if source or rows else "absent"
    return held


async def clean_index(path: Path, root: Path) -> collections.Counter:
    """Index a folder into a new graph with no interruption.

    @param path (Path): the database file.
    @param root (Path): the folder.
    @return (Counter): what stored returns.
    """
    async with SelfGraph(store(path)) as graph:
        await graph.code.index(root)
        return await stored(graph)


async def finish(path: Path, root: Path, clean: collections.Counter) -> dict[str, str]:
    """Reopen an interrupted graph, check that one more run completes it, and return what it held before that.

    @param path (Path): the database file.
    @param root (Path): the folder.
    @param clean (Counter): what a run with no interruption stores.
    @return (dict[str, str]): the progress of each file before the run.
    """
    async with SelfGraph(store(path)) as graph:
        before = await progress(graph)
        run = {f.path: f.status for f in (await graph.code.index(root)).files}
        assert run == {name: "unchanged" if state == "complete" else "added" for name, state in before.items()}
        assert await stored(graph) == clean
        assert {f.status for f in (await graph.code.index(root)).files} == {"unchanged"}
    return before


def test_a_first_index_stores_what_the_general_write_path_stores_and_keeps_facts_written_by_hand(
    tmp_path, root, monkeypatch
):
    async def scenario():
        clean = await clean_index(tmp_path / "first", root)
        with monkeypatch.context() as patch:

            async def never(*_args):
                return False

            patch.setattr(_ops, "first_statement", never)
            assert await clean_index(tmp_path / "general", root) == clean
        if KUZU and HOLDS:
            with monkeypatch.context() as patch:
                patch.setattr("selfgraph.stores.kuzu._HELD_BYTES", 2000)
                patch.setattr("selfgraph.stores.kuzu._HELD_ROWS", 3)
                assert await clean_index(tmp_path / "parts", root) == clean

        async with SelfGraph(store(tmp_path / "by-hand")) as graph:
            rel = await graph.relations.create(
                (await graph.entities.create("Core", "Team")).id,
                "OWNS",
                (await graph.entities.create("a.py", "File", id="file:a.py")).id,
                evidence=[{"source_id": "a.py", "quote": "owned"}],
            )
            result = await graph.code.index(root)
            assert [f.status for f in result.files] == ["added"] * 3
            assert result.files[0].source_diff.retired == []
            kept = await graph.relations.get(rel.id)
            assert kept is not None and kept.is_current

    asyncio.run(scenario())


@commits_whole
def test_an_index_stopped_at_any_write_is_finished_by_the_next_run(tmp_path, root, monkeypatch):
    name = "_sqlite" if SQLITE else "_execute"

    def stop_at(graph: SelfGraph, point: int) -> list[int]:
        """Raise at one write of the graph's store. @return (list[int]): the count of writes so far."""
        count = [0]
        run = getattr(graph.store, name)

        def step(args: tuple, options: dict) -> None:
            text = next((arg for arg in args if isinstance(arg, str)), "")
            commits = options.get("writes") is not None or getattr(args[0], "__name__", "") == "commit"
            if commits or any(word in text for word in ("INSERT", "UPDATE ", "MERGE", "CREATE (")):
                count[0] += 1
                if count[0] == point:
                    raise Stopped

        def sync(*args, **options):
            step(args, options)
            return run(*args, **options)

        async def coroutine(*args, **options):
            step(args, options)
            return await run(*args, **options)

        setattr(graph.store, name, sync if SQLITE else coroutine)
        return count

    async def scenario(held: bool):
        async with SelfGraph(store(tmp_path / f"clean-{held}")) as graph:
            await graph._ensure_ready()
            count = stop_at(graph, 0)
            await graph.code.index(root)
            clean = await stored(graph)
        writes = count[0]
        states = set()
        for point in range(1, writes + 1, 5 if SQLITE else 1 if held else 3):
            path = tmp_path / f"{held}-{point}"
            async with SelfGraph(store(path)) as graph:
                await graph._ensure_ready()
                stop_at(graph, point)
                with pytest.raises(Stopped):
                    await graph.code.index(root)
            states.update((await finish(path, root, clean)).values())
        assert states == ({"complete", "absent"} if held else {"complete", "absent", "partial"})

    asyncio.run(scenario(held=True))
    if KUZU:
        monkeypatch.setattr(EmbeddedStore, "hold_writes", lambda self: None)
        asyncio.run(scenario(held=False))


@commits_whole
@pytest.mark.skipif(sys.platform == "win32", reason="kills the process with a signal")
@pytest.mark.parametrize("point", [5, 20, 35] if SQLITE else [4, 6, 11])
def test_a_killed_index_leaves_each_file_complete_or_absent(tmp_path, root, point):
    kind = "SQLiteStore" if SQLITE else EmbeddedStore.__name__
    path = tmp_path / "killed"
    command = [sys.executable, "-c", KILL.format(store=kind), str(point), str(path), str(root)]
    paths = [str(Path(selfgraph.__file__).parents[1]), os.environ.get("PYTHONPATH", "")]
    env = {**os.environ, "PYTHONPATH": os.pathsep.join(filter(None, paths))}
    assert subprocess.run(command, capture_output=True, check=False, env=env).returncode == -9
    clean = asyncio.run(clean_index(tmp_path / "clean", root))
    before = asyncio.run(finish(path, root, clean))
    assert set(before.values()) <= {"complete", "absent"}


@commits_whole
def test_a_failing_file_leaves_the_files_before_it_and_nothing_of_its_own(tmp_path, root, monkeypatch):
    async def scenario():
        clean = await clean_index(tmp_path / "clean", root)
        path = tmp_path / "graph"
        async with SelfGraph(store(path)) as graph:
            await graph._ensure_ready()
            write = graph.store.create_edges

            async def fail(ns, from_label, to_label, rows):
                if any(kind == "CONTAINS" and source == "file:b.py" for kind, source, *_ in rows):
                    raise StoreError("disk is full")
                await write(ns, from_label, to_label, rows)

            monkeypatch.setattr(graph.store, "create_edges", fail)
            with pytest.raises(StoreError, match="disk is full"):
                await graph.code.index(root)
            assert await progress(graph) == {"a.py": "complete", "b.py": "absent", "c.py": "absent"}
            assert await graph.store.node_exists(graph.namespace, L_ENTITY, "function:a.py:one")
            source = await graph.sources.get("a.py")
            assert source is not None and source.entities > 0
        assert await finish(path, root, clean) == {"a.py": "complete", "b.py": "absent", "c.py": "absent"}

    asyncio.run(scenario())


@pytest.mark.skipif(not (KUZU and HOLDS), reason="cancels a held Kuzu transaction")
def test_a_cancelled_index_leaves_each_file_complete_or_absent(tmp_path, root):
    async def scenario():
        clean = await clean_index(tmp_path / "clean", root)
        path = tmp_path / "graph"
        async with SelfGraph(store(path)) as graph:
            await graph._ensure_ready()
            commit = graph.store._commit

            def cancelling(conn, writes):
                loop.call_soon_threadsafe(task.cancel)
                commit(conn, writes)

            graph.store._commit = cancelling
            loop = asyncio.get_running_loop()
            task = asyncio.ensure_future(graph.code.index(root))
            with pytest.raises(asyncio.CancelledError):
                await task
            graph.store._commit = commit
            assert "partial" not in (await progress(graph)).values()
        await finish(path, root, clean)

    asyncio.run(scenario())
