import contextlib
import json
import os
import re
import socket
import stat
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import pytest
from helpers import run

from selfgraph import runtime
from selfgraph.errors import StoreError
from selfgraph.runtime import GraphSettings, build_graph, check_settings, store_kind
from selfgraph.stores import _local
from selfgraph.stores._local import LocalHydraDBStore, ensure_node, node_port, node_token
from selfgraph.stores.hydradb import HydraDBStore

FAKE_NODE = """#!{python}
import json, os, socket
host, port = os.environ["GRAPH_BOLT_ADDR"].rsplit(":", 1)
seen = {{k: v for k, v in os.environ.items() if k.startswith(("GRAPH_", "LOCAL_", "CLOUD_", "RUST_MIN"))}}
with open(os.path.join(os.path.dirname(os.environ["LOCAL_PATH"]), "env.json"), "w") as out:
    json.dump(seen, out)
server = socket.create_server((host, int(port)))
server.settimeout(30)
conn, _ = server.accept()
conn.recv(20)
conn.sendall(bytes(4))
conn.close()
"""


@pytest.fixture
def project(monkeypatch, tmp_path):
    """Run in a git project under an empty home folder, with no store set and nothing on PATH.

    @param monkeypatch (pytest.MonkeyPatch): the test's monkeypatch.
    @param tmp_path (Path): the home folder.
    @return (Path): the folder PATH names, empty.
    """
    app, path = tmp_path / "app", tmp_path / "bin"
    (app / ".git").mkdir(parents=True)
    path.mkdir()
    for key in ("HOME", "USERPROFILE"):
        monkeypatch.setenv(key, str(tmp_path))
    monkeypatch.setenv("PATH", str(path))
    for key in ("SELFGRAPH_STORE", "SELFGRAPH_URI"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.chdir(app)
    return path


def test_no_store_opens_this_projects_local_hydradb_node(project):
    folder = runtime._default_store_path("hydradb")
    assert store_kind(GraphSettings()) == "hydradb" and folder.endswith(".hydradb")
    store = runtime._build_store(check_settings(GraphSettings(store="hydradb")))
    assert store.start is False
    assert isinstance(store, LocalHydraDBStore) and store.folder == folder
    assert 21000 <= store.port < 30000 and store.port == node_port(folder)
    assert [node_port(f"/home/u/.selfgraph/projects/{name}-0123456789ab.hydradb") for name in ("app", "ünï")] == [
        28303,
        24291,
    ]
    with open(os.path.join(folder, "auth-token")) as token:
        written = token.read()
    assert re.fullmatch(r"[0-9a-f]{64}\n", written) and node_token(folder) == written.strip()
    if os.name == "posix":
        assert stat.S_IMODE(os.stat(os.path.join(folder, "auth-token")).st_mode) == 0o600
    assert sorted(os.listdir(folder)) == ["auth-token", "cache", "store"]
    run(store.close())


def _start_command(folder, port):
    """The Docker command a store_not_started message names for a project's node.

    @param folder (str): the project's HydraDB folder.
    @param port (int): the node's port.
    @return (str): the command.
    """
    user = f"--user {os.getuid()}:{os.getgid()} " if hasattr(os, "getuid") else ""
    return (
        f"docker run -d --rm --name selfgraph-hydradb-{port} {user}-p 127.0.0.1:{port}:7687 "
        f"--mount 'type=bind,\"src={folder}\",dst=/data' "
        "-e CLOUD_PROVIDER=local -e GRAPH_ALLOW_PLAINTEXT=true -e GRAPH_NODE_LOG=warn -e RUST_MIN_STACK=33554432 "
        "-e LOCAL_PATH=/data/store -e GRAPH_DATA_CACHE_DIR=/data/cache -e GRAPH_AUTH_TOKEN_FILE=/data/auth-token "
        "ghcr.io/hydra-db/hydradb:0.5.0"
    )


def test_readiness_reports_a_missing_local_node_with_the_command_that_starts_it(project):
    folder = runtime._default_store_path("hydradb")
    port = node_port(folder)
    graph = build_graph(GraphSettings(store="hydradb"))
    report = run(graph.readiness())
    assert (report.ready, report.reachable, report.store) == (False, False, "LocalHydraDBStore")
    assert report.error == (
        f"no HydraDB node is running for this project at bolt://127.0.0.1:{port}; start it with: "
        f"{_start_command(folder, port)}, or pass the start_local option (or SELFGRAPH_START_LOCAL) to let SelfGraph "
        "start it with graph-node or docker"
    )
    with pytest.raises(StoreError) as raised:
        run(graph.initialize())
    assert (raised.value.code, raised.value.field) == ("store_not_started", "store")
    run(graph.close())
    starting = build_graph(GraphSettings(store="hydradb", start_local="1"))
    assert run(starting.readiness()).error == (
        f"no HydraDB node is running for this project at bolt://127.0.0.1:{port}, and neither graph-node nor docker "
        f"is on PATH to start one; start it with: {_start_command(folder, port)}"
    )
    run(starting.close())


@pytest.mark.skipif(sys.platform == "win32", reason="the fake graph-node is a shebang script")
def test_a_missing_local_node_starts_with_graph_node_from_path_only_when_asked(project):
    fake = project / "graph-node"
    fake.write_text(FAKE_NODE.format(python=sys.executable))
    fake.chmod(0o755)
    folder = runtime._default_store_path("hydradb")
    port = node_port(folder)
    node_token(folder)
    with pytest.raises(StoreError):
        ensure_node(folder, port)
    assert not os.path.exists(os.path.join(folder, "env.json"))
    ensure_node(folder, port, start=True)
    with open(os.path.join(folder, "env.json")) as seen:
        env = json.load(seen)
    assert env == {
        "CLOUD_PROVIDER": "local",
        "GRAPH_ALLOW_PLAINTEXT": "true",
        "GRAPH_NODE_LOG": "warn",
        "RUST_MIN_STACK": "33554432",
        "LOCAL_PATH": os.path.join(folder, "store"),
        "GRAPH_DATA_CACHE_DIR": os.path.join(folder, "cache"),
        "GRAPH_AUTH_TOKEN_FILE": os.path.join(folder, "auth-token"),
        "GRAPH_BOLT_ADDR": f"127.0.0.1:{port}",
        "GRAPH_ADVERTISED_BOLT_ADDR": f"127.0.0.1:{port}",
        "GRAPH_HTTP_ADDR": "127.0.0.1:0",
        "GRAPH_ADMIN_ADDR": "127.0.0.1:0",
    }


def test_a_node_that_rejects_the_projects_token_reports_store_not_started(project, monkeypatch):
    async def rejected(self):
        raise StoreError("authentication failed", code="store_auth_failed")

    monkeypatch.setattr(HydraDBStore, "initialize", rejected)
    server = socket.create_server(("127.0.0.1", 0))
    threading.Thread(target=lambda: server.accept()[0].sendall(bytes(4)), daemon=True).start()
    store = runtime._build_store(check_settings(GraphSettings(store="hydradb")))
    store.port = port = server.getsockname()[1]
    with pytest.raises(StoreError) as raised:
        run(store.initialize())
    server.close()
    assert (raised.value.code, raised.value.field) == ("store_not_started", "store")
    assert str(raised.value) == (
        f"the node at bolt://127.0.0.1:{port} rejected this project's token, so another project's HydraDB node or "
        f"another Bolt service holds port {port}; stop it (a node SelfGraph started with docker is the container "
        f"selfgraph-hydradb-{port}), then start this project's node with: {_start_command(store.folder, port)}"
    )
    run(store.close())


def test_threads_creating_a_projects_token_at_once_share_one_token(tmp_path):
    for trial in range(20):
        folder = str(tmp_path / f"p{trial}.hydradb")
        with ThreadPoolExecutor(4) as pool:
            tokens = set(pool.map(node_token, [folder] * 4))
        assert tokens == {node_token(folder)} and sorted(os.listdir(folder)) == ["auth-token", "cache", "store"]


@pytest.mark.skipif(sys.platform == "win32", reason="the fake docker is a shebang script")
def test_a_failed_docker_run_fails_at_once_with_dockers_error(project):
    fake = project / "docker"
    fake.write_text(
        "#!/bin/sh\nprintf 'docker: Cannot connect to the Docker daemon.\\nSee docker run --help.\\n' >&2\nexit 1\n"
    )
    fake.chmod(0o755)
    folder = runtime._default_store_path("hydradb")
    port = node_port(folder)
    node_token(folder)
    with pytest.raises(StoreError) as raised:
        ensure_node(folder, port, start=True)
    assert (raised.value.code, str(raised.value)) == (
        "store_not_started",
        f"docker could not start the HydraDB node for this project at bolt://127.0.0.1:{port}: docker: Cannot connect "
        "to the Docker daemon. See docker run --help.",
    )
    with open(os.path.join(folder, "node.log")) as log:
        assert "Cannot connect to the Docker daemon." in log.read()


def _answer(server, stop):
    """Answer Bolt handshakes on a listening socket until the stop event is set.

    @param server (socket.socket): the listening socket.
    @param stop (threading.Event): the event that ends the loop.
    @return (None): nothing.
    """
    server.settimeout(0.2)
    while not stop.is_set():
        with contextlib.suppress(OSError):
            conn, _ = server.accept()
            with contextlib.suppress(OSError):
                conn.settimeout(1)
                conn.recv(20)
                conn.sendall(bytes(4))
            conn.close()


def _serve(port, tries, stop, delay=1.0):
    """Answer Bolt handshakes on a port, about a delay after the fake docker records its first run.

    @param port (int): the port to serve.
    @param tries (str): the file that holds a line per docker run.
    @param stop (threading.Event): the event that ends the loop.
    @param delay (float): the seconds between the run and the node listening.
    @return (None): nothing.
    """
    while not os.path.exists(tries) and not stop.is_set():
        time.sleep(0.02)
    if stop.wait(delay):
        return
    with socket.socket() as server:
        server.bind(("127.0.0.1", port))
        server.listen()
        _answer(server, stop)


def _fake_docker(project, monkeypatch, folder, port):
    """Install a docker that records each run and exits 125 once the container name is taken.

    @param project (Path): the folder PATH names.
    @param monkeypatch (pytest.MonkeyPatch): the test's monkeypatch.
    @param folder (str): the project's HydraDB folder.
    @param port (int): the node's Bolt port.
    @return (tuple[str, str]): the file that holds a line per docker run, and the one per launch.
    """
    tries, launches = os.path.join(folder, "tries"), os.path.join(folder, "launches")
    monkeypatch.setenv("SG_TRIES", tries)
    monkeypatch.setenv("SG_LAUNCHES", launches)
    conflict = (
        f'Error response from daemon: Conflict. The container name "/selfgraph-hydradb-{port}" is already in use '
        'by container "0f0f".\\n'
    )
    fake = project / "docker"
    fake.write_text(
        "#!/bin/sh\n"
        'echo tried >> "$SG_TRIES"\n'
        'if [ -e "$SG_LAUNCHES" ]; then\n'
        f"  printf 'docker: {conflict}' >&2\n"
        "  exit 125\n"
        "fi\n"
        'echo launched >> "$SG_LAUNCHES"\n'
        "exit 0\n"
    )
    fake.chmod(0o755)
    return tries, launches


@pytest.mark.skipif(sys.platform == "win32", reason="the fake docker is a shebang script")
def test_two_threads_starting_one_projects_node_launch_it_once(project, monkeypatch):
    folder = runtime._default_store_path("hydradb")
    port = node_port(folder)
    node_token(folder)
    tries, launches = _fake_docker(project, monkeypatch, folder, port)
    stop = threading.Event()
    serving = threading.Thread(target=_serve, args=(port, tries, stop), daemon=True)
    serving.start()
    with ThreadPoolExecutor(2) as pool:
        calls = [pool.submit(ensure_node, folder, port, True) for _ in range(2)]
        assert [call.result() for call in calls] == [None, None]
    stop.set()
    serving.join(timeout=5)
    with open(tries) as out:
        assert out.read().split() == ["tried"]
    with open(launches) as out:
        assert out.read().split() == ["launched"]
    assert not os.path.exists(os.path.join(folder, "node.lock"))


@pytest.mark.skipif(sys.platform == "win32", reason="the fake docker is a shebang script")
def test_two_processes_starting_one_projects_node_launch_it_once(project, monkeypatch):
    folder = runtime._default_store_path("hydradb")
    port = node_port(folder)
    node_token(folder)
    tries, launches = _fake_docker(project, monkeypatch, folder, port)
    stop = threading.Event()
    serving = threading.Thread(target=_serve, args=(port, tries, stop), daemon=True)
    serving.start()
    script = (
        "import sys\n"
        "from selfgraph.stores._local import ensure_node\n"
        "ensure_node(sys.argv[1], int(sys.argv[2]), start=True)\n"
    )
    children = [
        subprocess.Popen(
            [sys.executable, "-c", script, folder, str(port)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
        )
        for _ in range(2)
    ]
    for child in children:
        assert child.communicate(timeout=90) == ("", "")
        assert child.returncode == 0
    stop.set()
    serving.join(timeout=5)
    with open(tries) as out:
        assert out.read().split() == ["tried"]
    with open(launches) as out:
        assert out.read().split() == ["launched"]


@pytest.mark.skipif(sys.platform == "win32", reason="the fake docker is a shebang script")
def test_a_docker_name_conflict_waits_for_the_node_to_listen(project, monkeypatch):
    folder = runtime._default_store_path("hydradb")
    port = node_port(folder)
    node_token(folder)
    tries, launches = _fake_docker(project, monkeypatch, folder, port)
    with open(launches, "w") as out:
        out.write("launched\n")
    stop = threading.Event()
    serving = threading.Thread(target=_serve, args=(port, tries, stop), daemon=True)
    serving.start()
    ensure_node(folder, port, start=True)
    stop.set()
    serving.join(timeout=5)
    with open(tries) as out:
        assert out.read().split() == ["tried"]
    with open(launches) as out:
        assert out.read().split() == ["launched"]
    with open(os.path.join(folder, "node.json")) as saved:
        assert json.load(saved)["container"] == f"selfgraph-hydradb-{port}"


def test_a_start_waits_for_the_lock_another_process_holds(project, monkeypatch):
    folder = runtime._default_store_path("hydradb")
    port = node_port(folder)
    node_token(folder)
    monkeypatch.setattr(_local, "_START_SECONDS", 1)
    lock = os.path.join(folder, "node.lock")
    held = f'{{"pid":{os.getpid()},"at":{int(time.time())}}}'
    with open(lock, "w") as out:
        out.write(held)
    with pytest.raises(StoreError) as raised:
        ensure_node(folder, port, start=True)
    assert "did not listen" in str(raised.value)
    with open(lock) as handed:
        assert handed.read() == held
    os.remove(lock)
    with pytest.raises(StoreError) as raised:
        ensure_node(folder, port, start=True)
    assert "neither graph-node nor docker is on PATH" in str(raised.value)


def test_a_lock_past_its_age_limit_is_taken_over(project):
    folder = runtime._default_store_path("hydradb")
    port = node_port(folder)
    node_token(folder)
    lock = os.path.join(folder, "node.lock")
    with open(lock, "w") as out:
        out.write(f'{{"pid":{os.getpid()},"at":{int(time.time()) - _local._START_SECONDS - 11}}}')
    with pytest.raises(StoreError) as raised:
        ensure_node(folder, port, start=True)
    assert "neither graph-node nor docker is on PATH" in str(raised.value)
    assert not os.path.exists(lock)


@pytest.mark.skipif(sys.platform == "win32", reason="a lock's pid is only probed on POSIX")
def test_a_lock_with_a_dead_pid_is_taken_over(project):
    folder = runtime._default_store_path("hydradb")
    port = node_port(folder)
    node_token(folder)
    dead = subprocess.Popen([sys.executable, "-c", ""])
    dead.wait()
    lock = os.path.join(folder, "node.lock")
    with open(lock, "w") as out:
        out.write(f'{{"pid":{dead.pid},"at":{int(time.time())}}}')
    with pytest.raises(StoreError) as raised:
        ensure_node(folder, port, start=True)
    assert "neither graph-node nor docker is on PATH" in str(raised.value)
    assert not os.path.exists(lock)


def test_the_next_free_port_skips_a_port_a_non_bolt_service_holds(project):
    folder = runtime._default_store_path("hydradb")
    port = node_port(folder)
    node_token(folder)
    stop = threading.Event()
    foreign = socket.create_server(("127.0.0.1", port))
    threading.Thread(target=_answer, args=(foreign, stop), daemon=True).start()
    held = socket.create_server(("127.0.0.1", port + 1))
    try:
        assert _local._free_port(folder, port) == port + 2
        with open(os.path.join(folder, "node.json")) as saved:
            assert json.load(saved)["port"] == port + 2
    finally:
        stop.set()
        foreign.close()
        held.close()


@pytest.mark.skipif(sys.platform == "win32", reason="the fake docker is a shebang script")
def test_a_project_whose_port_another_node_holds_starts_on_the_next_free_port(project, monkeypatch):
    folder = runtime._default_store_path("hydradb")
    port = node_port(folder)
    node_token(folder)
    launches = _fake_docker(project, monkeypatch, folder, port)[1]
    stop = threading.Event()
    foreign = socket.create_server(("127.0.0.1", port))
    threading.Thread(target=_answer, args=(foreign, stop), daemon=True).start()
    held = socket.create_server(("127.0.0.1", port + 1))
    serving = threading.Thread(target=_serve, args=(port + 2, os.path.join(folder, "tries"), stop, 0.0), daemon=True)
    serving.start()
    rejections = []

    async def rejected(self):
        rejections.append(self._uri)
        if len(rejections) == 1:
            raise StoreError("authentication failed", code="store_auth_failed")

    monkeypatch.setattr(HydraDBStore, "initialize", rejected)
    store = runtime._build_store(check_settings(GraphSettings(store="hydradb", start_local="1")))
    try:
        run(store.initialize())
        assert store.port == port + 2
        with open(os.path.join(folder, "node.json")) as saved:
            record = json.load(saved)
        assert (record["port"], record["pid"], record["container"]) == (port + 2, None, f"selfgraph-hydradb-{port + 2}")
        fresh = subprocess.run(
            [sys.executable, "-c", f"from selfgraph.stores._local import node_port; print(node_port({folder!r}))"],
            capture_output=True,
            text=True,
        )
        assert fresh.stdout.strip() == str(port + 2)
        with open(launches) as out:
            assert out.read().split() == ["launched"]
    finally:
        stop.set()
        serving.join(timeout=5)
        foreign.close()
        held.close()
        run(store.close())


@pytest.mark.skipif(sys.platform == "win32", reason="the fake docker is a shebang script")
def test_a_started_container_is_recorded_in_node_json_without_its_token(project, monkeypatch):
    folder = runtime._default_store_path("hydradb")
    port = node_port(folder)
    token = node_token(folder)
    tries = _fake_docker(project, monkeypatch, folder, port)[0]
    stop = threading.Event()
    serving = threading.Thread(target=_serve, args=(port, tries, stop, 0.0), daemon=True)
    serving.start()
    try:
        ensure_node(folder, port, start=True)
    finally:
        stop.set()
        serving.join(timeout=5)
    with open(os.path.join(folder, "node.json")) as saved:
        written = saved.read()
    assert re.fullmatch(
        rf'\{{"port":{port},"pid":null,"container":"selfgraph-hydradb-{port}","started_at":\d+\}}', written
    )
    assert token not in written


@pytest.mark.skipif(sys.platform == "win32", reason="the fake graph-node is a shebang script")
def test_a_started_graph_node_is_recorded_in_node_json_without_its_token(project):
    fake = project / "graph-node"
    fake.write_text(FAKE_NODE.format(python=sys.executable))
    fake.chmod(0o755)
    folder = runtime._default_store_path("hydradb")
    port = node_port(folder)
    token = node_token(folder)
    ensure_node(folder, port, start=True)
    with open(os.path.join(folder, "node.json")) as saved:
        written = saved.read()
    assert re.fullmatch(rf'\{{"port":{port},"pid":\d+,"container":null,"started_at":\d+\}}', written)
    assert token not in written
    assert not os.path.exists(os.path.join(folder, "node.lock"))


def test_the_rejected_token_error_names_the_node_selfgraph_started(project, monkeypatch):
    async def rejected(self):
        raise StoreError("authentication failed", code="store_auth_failed")

    monkeypatch.setattr(HydraDBStore, "initialize", rejected)
    server = socket.create_server(("127.0.0.1", 0))
    stop = threading.Event()
    threading.Thread(target=_answer, args=(server, stop), daemon=True).start()
    folder = runtime._default_store_path("hydradb")
    store = runtime._build_store(check_settings(GraphSettings(store="hydradb")))
    store.port = port = server.getsockname()[1]
    _local._write_node(folder, port, pid=4242)
    with pytest.raises(StoreError) as raised:
        run(store.initialize())
    assert str(raised.value) == (
        f"the node at bolt://127.0.0.1:{port} rejected this project's token, so another project's HydraDB node or "
        f"another Bolt service holds port {port}; stop it (a node SelfGraph started for this project is the "
        f"graph-node process with pid 4242), then start this project's node with: {_start_command(folder, port)}"
    )
    _local._write_node(folder, port + 1, pid=4242)
    with pytest.raises(StoreError) as raised:
        run(store.initialize())
    assert str(raised.value).count("a node SelfGraph started with docker is the container ") == 1
    stop.set()
    server.close()
    run(store.close())
