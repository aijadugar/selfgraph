import json
import os
import subprocess
import sys
from importlib.util import find_spec
from pathlib import Path

import pytest

from selfgraph.errors import StoreError
from selfgraph.stores.kuzu import _check_kuzu_version
from selfgraph.stores.ladybug import LadybugStore

SRC = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "src")
needs_ladybug = pytest.mark.skipif(find_spec("ladybug") is None, reason="needs the ladybug package")
needs_both = pytest.mark.skipif(
    find_spec("ladybug") is None or find_spec("kuzu") is None, reason="needs the kuzu and ladybug packages"
)

FILL = """
import asyncio, json, sys
from selfgraph import KuzuStore, SelfGraph

SPEC = {"entities": [{"name": "Person"}, {"name": "Company"}],
        "relations": [{"type": "WORKS_AT", "from": {"types": ["Person"], "max_count": 1}}]}

def works_at(company, year):
    return {"from_entity": "person:ann", "type": "WORKS_AT", "to_entity": f"company:{company}",
            "event_time": f"{year}-01-01T00:00:00+00:00"}

async def fill():
    g = SelfGraph(store=KuzuStore(sys.argv[1]), namespace="team", schema=SPEC, contradiction="supersede")
    people = [{"type": "Person", "name": "Ann"}, {"type": "Company", "name": "Acme"}]
    await g.insert.text("Ann works at Acme since 2020.", source_id="cv",
                        facts={"entities": people, "relations": [works_at("acme", 2020)]})
    await g.insert.facts({"entities": [{"type": "Company", "name": "Globex"}, {"type": "Person", "name": "Annie"}],
                          "relations": [works_at("globex", 2021)]})
    await g.entities.merge("person:ann", "person:annie")
    other = SelfGraph(store=KuzuStore(sys.argv[1]), namespace="other")
    await other.insert.facts({"entities": people})
    await other.close()
    await g.close()

asyncio.run(fill())
"""

DUMP = """
import asyncio, json, sys
from selfgraph import KuzuStore, LadybugStore, SelfGraph

async def dump():
    store = (LadybugStore if sys.argv[2] == "ladybug" else KuzuStore)(sys.argv[1])
    async with SelfGraph(store=store) as g:
        names = [info.namespace for info in await g.namespaces()]
        rows = {ns: [r.model_dump() for r in await SelfGraph(store=store, namespace=ns).export_snapshot()] for ns in names}
    print(json.dumps(rows))

asyncio.run(dump())
"""


def _with_extensions(home: str) -> str:
    """Give a test's HOME the LadybugDB extensions of the real one, so a child does not download them again.

    @param home (str): the HOME of the child.
    @return (str): the same folder.
    """
    held, link = Path.home() / ".lbdb", Path(home) / ".lbdb"
    if os.environ.get("CI"):
        held.mkdir(exist_ok=True)
    if held.is_dir() and not link.exists():
        link.symlink_to(held, target_is_directory=True)
    return home


def _child(code: str, *argv: str, home: str, **extra: str) -> subprocess.CompletedProcess:
    """Run Python code in a child process, since the kuzu and ladybug packages cannot load into one process.

    @param code (str): the code to run.
    @param argv (str): its arguments.
    @param home (str): the HOME for the child.
    @param extra (str): more environment variables for the child.
    @return (subprocess.CompletedProcess): the finished process, its output captured as text.
    """
    path = os.pathsep.join(p for p in (SRC, os.environ.get("PYTHONPATH")) if p)
    env = {**os.environ, "PYTHONPATH": path, "HOME": _with_extensions(home), "USERPROFILE": home, **extra}
    for key in ("SELFGRAPH_STORE", "SELFGRAPH_URI"):
        env.pop(key, None)
    return subprocess.run([sys.executable, "-c", code, *argv], capture_output=True, text=True, env=env, timeout=300)


def test_ladybug_names_its_package_in_the_version_check():
    with pytest.raises(StoreError) as raised:
        _check_kuzu_version("0.22.0", LadybugStore.minimum, "LadybugStore", LadybugStore.package)
    assert raised.value.code == "outdated_package"
    assert str(raised.value).startswith(
        'LadybugStore needs ladybug 0.23.1 or later, found 0.22.0; pip install "ladybug>=0.23.1"'
    )


def test_ladybug_on_python_3_10_says_it_needs_a_newer_python(monkeypatch):
    monkeypatch.setitem(sys.modules, "ladybug", None)
    monkeypatch.setattr(sys, "version_info", (3, 10, 14, "final", 0))
    with pytest.raises(StoreError) as raised:
        LadybugStore("unused.lbug")
    assert (raised.value.code, str(raised.value).splitlines()[0]) == (
        "missing_package",
        "the 'ladybug' package is required for LadybugStore; it needs Python 3.11 or newer, and this is Python 3.10",
    )


@needs_ladybug
def test_ladybug_is_a_store_name_with_a_per_project_default_file(tmp_path):
    app = tmp_path / "app"
    (app / ".git").mkdir(parents=True)
    code = """
import json, os, sys
from selfgraph import LadybugStore, runtime
from selfgraph.cli import main

os.chdir(sys.argv[1])
store = runtime._build_store(runtime.check_settings(runtime.GraphSettings(store="Ladybug")))
print(json.dumps([type(store).__name__, store._cache_key, runtime.ignored_settings(
    runtime.GraphSettings(store="ladybug", auth="u:p"))]))
sys.stdout.flush()
sys.exit(main(["--store", "ladybug", "entity", "create", "--name", "Ann", "--type", "Person"])
         or main(["--store", "ladybug", "query", "MATCH (n:N) WHERE n.id = $id RETURN n.id AS id",
                  "--param", "id=person:ann"]))
"""
    done = _child(code, str(app), home=str(tmp_path))
    assert done.returncode == 0, done.stderr
    out, values = done.stdout, []
    while out.strip():
        value, end = json.JSONDecoder().raw_decode(out.strip())
        values.append(value)
        out = out.strip()[end:]
    (kind, path, ignored), created, found = values
    assert kind == "LadybugStore" and ignored == ["auth"]
    assert os.path.dirname(path) == str(tmp_path / ".selfgraph" / "projects") and path.endswith(".ladybug")
    assert created["id"] == "person:ann" and found["rows"] == [{"id": "person:ann"}]


@needs_both
def test_kuzu_and_ladybug_refuse_to_load_into_one_process(tmp_path):
    code = """
import sys
from selfgraph import KuzuStore, LadybugStore
from selfgraph.errors import StoreError

first, second = (KuzuStore, LadybugStore) if sys.argv[1] == "kuzu" else (LadybugStore, KuzuStore)
first(sys.argv[2] + "/first")
try:
    second(sys.argv[2] + "/second")
except StoreError as exc:
    print(exc.code, exc.field, str(exc).splitlines()[0])
"""
    for first, store, package, loaded in (
        ("kuzu", "LadybugStore", "ladybug", "kuzu"),
        ("ladybug", "KuzuStore", "kuzu", "ladybug"),
    ):
        done = _child(code, first, str(tmp_path / first), home=str(tmp_path))
        assert done.returncode == 0, done.stderr
        assert done.stdout.strip() == (
            f"invalid_setting store {store} cannot load the {package!r} package into a Python process that already "
            f"loaded {loaded!r}; open it in another process"
        )


@needs_both
def test_migrate_copies_a_kuzu_graph_with_its_history_into_a_new_ladybug_file(tmp_path):
    home = str(tmp_path)
    kuzu, target = str(tmp_path / "graph.kuzu"), str(tmp_path / "graph.lbug")
    assert _child(FILL, kuzu, home=home).returncode == 0
    before = _child(DUMP, kuzu, "kuzu", home=home)
    assert before.returncode == 0, before.stderr
    migrate = "import sys; from selfgraph.cli import main; sys.exit(main(sys.argv[1:]))"
    done = _child(migrate, "migrate", "--from", kuzu, "--to-store", "ladybug", "--to", target, home=home)
    assert done.returncode == 0, done.stderr
    copied = json.loads(done.stdout)
    assert (copied["from"], copied["to"]) == (kuzu, target)
    assert [(n["namespace"], n["edges"]) for n in copied["namespaces"]] == [("other", 0), ("team", 4)]
    after = _child(DUMP, target, "ladybug", home=home)
    assert after.returncode == 0, after.stderr
    rows, held = json.loads(before.stdout), json.loads(after.stdout)
    assert sorted(held) == ["other", "team"] and held == rows
    assert os.path.exists(kuzu) and not [p for p in os.listdir(tmp_path) if ".migrating" in p]
    again = _child(migrate, "migrate", "--from", kuzu, "--to-store", "ladybug", "--to", target, home=home)
    assert again.returncode == 2
    assert f"cannot migrate into {target!r}: it already holds data" in again.stderr and "field: to" in again.stderr


@needs_both
def test_migrate_copies_non_ascii_text_when_the_reader_pipe_is_not_utf8(tmp_path):
    home = str(tmp_path)
    kuzu, target = str(tmp_path / "graph.kuzu"), str(tmp_path / "graph.lbug")
    code = """
import asyncio, sys
from selfgraph import KuzuStore, SelfGraph

async def fill():
    async with SelfGraph(store=KuzuStore(sys.argv[1])) as g:
        for name in ("Zo\u00eb", "\u674e\u96f7", "Ola\U0001f600"):
            await g.entities.create(name, "Person")

asyncio.run(fill())
"""
    assert _child(code, kuzu, home=home).returncode == 0
    migrate = "import sys; from selfgraph.cli import main; sys.exit(main(sys.argv[1:]))"
    done = _child(
        migrate,
        "migrate",
        "--from",
        kuzu,
        "--to-store",
        "ladybug",
        "--to",
        target,
        home=home,
        PYTHONIOENCODING="cp1252",
    )
    assert done.returncode == 0, done.stderr
    before, after = _child(DUMP, kuzu, "kuzu", home=home), _child(DUMP, target, "ladybug", home=home)
    assert before.returncode == after.returncode == 0, before.stderr + after.stderr
    assert "\\u674e\\u96f7" in before.stdout and after.stdout == before.stdout


WRITE = """
import asyncio, sys
from selfgraph import LadybugStore, SelfGraph

async def write():
    g = SelfGraph(store=LadybugStore(sys.argv[1]))
    await g.entities.create(sys.argv[2], "Person")
    print("written", flush=True)
    if len(sys.argv) > 3:
        sys.stdin.readline()
    await g.close()

asyncio.run(write())
"""

READ = """
import asyncio, sys
import selfgraph.stores.ladybug as ladybug
from selfgraph import LadybugStore, SelfGraph

ladybug.fcntl = None

async def read():
    async with SelfGraph(store=LadybugStore(sys.argv[1], read_only=True)) as g:
        print((await g.entities.get("person:ann")).name, flush=True)
        sys.stdin.readline()
        try:
            await g.entities.get("person:ann")
        except Exception as exc:
            print(exc.code, str(exc).splitlines()[0])

asyncio.run(read())
"""


def _spawn(code: str, *argv: str, home: str) -> subprocess.Popen:
    """Start Python code in a child process that reads lines from the test.

    @param code (str): the code to run.
    @param argv (str): its arguments.
    @param home (str): the HOME for the child.
    @return (subprocess.Popen): the running process, its stdin and stdout as text pipes.
    """
    path = os.pathsep.join(p for p in (SRC, os.environ.get("PYTHONPATH")) if p)
    env = {**os.environ, "PYTHONPATH": path, "HOME": _with_extensions(home), "USERPROFILE": home}
    pipe = subprocess.PIPE
    return subprocess.Popen([sys.executable, "-c", code, *argv], stdin=pipe, stdout=pipe, text=True, env=env)


@needs_ladybug
def test_a_read_only_ladybug_store_refuses_reads_once_another_process_wrote_the_file(tmp_path):
    home, path = str(tmp_path), str(tmp_path / "graph.lbug")
    assert _child(WRITE, path, "Ann", home=home).returncode == 0
    reader = _spawn(READ, path, home=home)
    try:
        assert reader.stdout.readline() == "Ann\n"
        written = _child(WRITE, path, "Bob", home=home)
        assert written.returncode == 0, written.stderr
        out, _ = reader.communicate("\n", timeout=120)
    finally:
        reader.kill()
    assert out.strip() == (
        "store_locked LadybugDB query failed: another process wrote this LadybugDB database after this process "
        "opened it read-only; close every store on it and open it again"
    )


@needs_ladybug
@pytest.mark.skipif(sys.platform == "win32", reason="LadybugStore holds no read lock on Windows")
def test_a_ladybug_file_another_process_writes_refuses_a_read_only_open(tmp_path):
    home, path = str(tmp_path), str(tmp_path / "graph.lbug")
    writer = _spawn(WRITE, path, "Ann", "hold", home=home)
    try:
        assert writer.stdout.readline() == "written\n"
        code = """
import sys
from selfgraph.runtime import GraphSettings, _build_store
from selfgraph.errors import StoreError
try:
    _build_store(GraphSettings(store="ladybug", uri=sys.argv[1], read_only=True))
except StoreError as exc:
    print(exc.code, str(exc).splitlines()[0])
"""
        done = _child(code, path, home=home)
    finally:
        writer.kill()
        writer.wait()
    assert done.returncode == 0, done.stderr
    assert done.stdout.strip() == (
        f"store_locked could not open LadybugDB database {path!r}: another process (an MCP server or script) has "
        "this LadybugDB database open; LadybugDB allows one process at a time"
    )


@needs_ladybug
def test_a_ladybug_file_reopens_after_a_cancelled_write(tmp_path):
    code = """
import asyncio, gc, sys, threading
from selfgraph import LadybugStore, SelfGraph

async def check():
    path = sys.argv[1]
    held = []
    async with SelfGraph(store=LadybugStore(path)) as graph:
        await graph.entities.create("Ann", "Person")
        loop = asyncio.get_running_loop()
        interrupted = threading.Event()
        run_in_executor = loop.run_in_executor

        def record(executor, fn, *args):
            work = run_in_executor(executor, fn, *args)
            held.append(work)
            return work

        loop.run_in_executor = record
        orig_commit = graph.store._commit

        def cancelling(conn, writes):
            orig_exec, orig_interrupt = conn.execute, conn.interrupt

            def interrupt():
                interrupted.set()
                orig_interrupt()

            def execute(query, parameters=None):
                if type(query).__name__ == "PreparedStatement":
                    loop.call_soon_threadsafe(task.cancel)
                    interrupted.wait(5.0)
                    raise RuntimeError("Interrupted.")
                if query == "ROLLBACK":
                    orig_exec(query, parameters=parameters)
                    raise RuntimeError("No active transaction")
                return orig_exec(query, parameters=parameters)

            conn.interrupt, conn.execute = interrupt, execute
            try:
                orig_commit(conn, writes)
            finally:
                conn.interrupt, conn.execute = orig_interrupt, orig_exec

        graph.store._commit = cancelling
        q = "UNWIND range(0, $n) AS x WITH count(x) AS c WHERE c < 0 MERGE (z:N {pk: 'never'})"
        task = asyncio.ensure_future(graph.store._execute("", writes=[(q, {"n": 1})]))
        try:
            await task
        except asyncio.CancelledError:
            pass
    exc = held[-1].exception()
    assert isinstance(exc, RuntimeError) and interrupted.is_set()
    await LadybugStore(path).close()
    assert not [o for o in gc.get_objects() if type(o).__name__ == "PreparedStatement"]
    print("reopened")

asyncio.run(check())
"""
    done = _child(code, str(tmp_path / "graph.lbug"), home=str(tmp_path))
    assert done.returncode == 0, done.stderr
    assert done.stdout.strip() == "reopened"
