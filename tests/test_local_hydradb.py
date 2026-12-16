import contextlib
import itertools
import json
import os
import re
import shutil
import socket
import ssl
import stat
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import pytest
from helpers import run

from selfgraph import runtime
from selfgraph.errors import StoreError, ValidationError, pip_command
from selfgraph.runtime import GraphSettings, build_graph, check_settings, store_kind
from selfgraph.stores import _local
<<<<<<< HEAD
from selfgraph.stores._local import (
    LocalHydraDBStore,
    ensure_node,
    node_cert,
    node_port,
    node_token,
    node_volume,
    start_line,
)
=======
from selfgraph.stores._local import LocalHydraDBStore, ensure_node, node_port, node_token
>>>>>>> 8cfe045d9 (Serialize local HydraDB node starts with a per-project lock)
from selfgraph.stores.hydradb import HydraDBStore

OPENSSL = shutil.which("openssl")
needs_openssl = pytest.mark.skipif(OPENSSL is None, reason="needs openssl to make a node certificate")
FAKE_NODE = """#!{python}
import json, os, socket, ssl
host, port = os.environ["GRAPH_BOLT_ADDR"].rsplit(":", 1)
seen = {{k: v for k, v in os.environ.items() if k.startswith(("GRAPH_", "LOCAL_", "CLOUD_", "RUST_MIN"))}}
with open(os.path.join(os.path.dirname(os.environ["LOCAL_PATH"]), "env.json"), "w") as out:
    json.dump(seen, out)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain(os.environ["GRAPH_TLS_CERTIFICATE"], os.environ["GRAPH_TLS_PRIVATE_KEY"])
server = socket.create_server((host, int(port)))
server.settimeout(30)
conn, _ = server.accept()
with context.wrap_socket(conn, server_side=True) as tls:
    tls.recv(20)
    tls.sendall(bytes(4))
"""


def _bolt_server(folder=None):
    """A server on a free port that answers every Bolt handshake, over TLS with the project's key when folder is set,
    else in plain Bolt with a version and a SUCCESS.

    @param folder (str | None): the project's HydraDB folder whose certificate and key it presents, or None for
        plain TCP.
    @return (tuple[socket.socket, list[bytes]]): the listening socket, and the first bytes each client sent.
    """
    server, seen = socket.create_server(("127.0.0.1", 0)), []
    context = None
    if folder is not None:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(node_cert(folder), os.path.join(folder, "tls", "node.key"))

    def serve():
        while True:
            try:
                conn, _ = server.accept()
            except OSError:
                return
            try:
                with context.wrap_socket(conn, server_side=True) if context else conn as bolt:
                    seen.append(bolt.recv(20 if context else 65536))
                    bolt.sendall(bytes(4) if context else bytes.fromhex("000004050003b170a00000"))
                    bolt.recv(65536)
            except OSError:
                pass

    threading.Thread(target=serve, daemon=True).start()
    return server, seen


def _project_cert(folder):
    """Make the project's node certificate with the openssl found before the test emptied PATH.

    @param folder (str): the project's HydraDB folder.
    @return (str): the folder.
    """
    node_token(folder)
    _local._make_cert(folder, OPENSSL)
    return folder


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
    assert store.start is True
    off = runtime._build_store(check_settings(GraphSettings(store="hydradb", start_local="0")))
    assert isinstance(off, LocalHydraDBStore) and off.start is False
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


def test_the_node_stops_cleanly_before_dockers_stop_timeout_even_with_a_client_connected():
    assert " -e GRAPH_GRACEFUL_SHUTDOWN_MS=5000 " in start_line("/p.hydradb", 21000)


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
        "-e CLOUD_PROVIDER=local -e GRAPH_NODE_LOG=warn -e RUST_MIN_STACK=33554432 "
        "-e GRAPH_GRACEFUL_SHUTDOWN_MS=5000 -e GRAPH_WAL_FLUSH_INTERVAL_MS=1 "
        "-e LOCAL_PATH=/data/store -e GRAPH_DATA_CACHE_DIR=/data/cache -e GRAPH_AUTH_TOKEN_FILE=/data/auth-token "
        "-e GRAPH_TLS_CERTIFICATE=/data/tls/node.crt -e GRAPH_TLS_PRIVATE_KEY=/data/tls/node.key "
        "--entrypoint sh ghcr.io/hydra-db/hydradb:0.6.0 -c '[ -s /data/tls/node.crt ] || { t=$(mktemp -d "
        "/data/tls.XXXXXX) && openssl req -x509 -newkey rsa:2048 -nodes -days 36500 -subj /CN=127.0.0.1 -addext "
        "subjectAltName=IP:127.0.0.1 -keyout $t/node.key -out $t/node.crt 2>/dev/null && mv -T $t /data/tls || "
        "rm -rf $t; }; exec graph-node'"
    )


def test_readiness_reports_a_missing_local_node_with_the_command_that_starts_it(project):
    folder = runtime._default_store_path("hydradb")
    port = node_port(folder)
    graph = build_graph(GraphSettings(store="hydradb", start_local="0"))
    report = run(graph.readiness())
    assert (report.ready, report.reachable, report.store) == (False, False, "LocalHydraDBStore")
    assert report.error == (
        f"no HydraDB node is running for this project at bolt://127.0.0.1:{port} and start_local is off; start it "
        f"with: {_start_command(folder, port)}, or turn on the start_local option (or SELFGRAPH_START_LOCAL) to let "
        "SelfGraph start it with graph-node or docker"
    )
    with pytest.raises(StoreError) as raised:
        run(graph.initialize())
    assert (raised.value.code, raised.value.field) == ("store_not_started", "store")
    run(graph.close())
    starting = build_graph(GraphSettings(store="hydradb"))
    assert run(starting.readiness()).error == (
        f"no HydraDB node is running for this project at bolt://127.0.0.1:{port}, and neither graph-node nor docker "
        "is on PATH to start one; install Docker (https://docs.docker.com/get-docker/) and retry, or use a SQLite file "
        'instead: pass store="sqlite" (or SELFGRAPH_STORE=sqlite)'
    )
    run(starting.close())


def test_a_node_that_does_not_open_leaves_the_project_unmarked_so_its_sqlite_file_still_opens(project):
    from selfgraph import SQLiteStore

    graph = build_graph(GraphSettings())
    assert not run(graph.readiness()).reachable
    with pytest.raises(StoreError) as raised:
        run(graph.initialize())
    run(graph.close())
    assert raised.value.code == "store_not_started"
    assert not os.path.exists(os.path.join(runtime._default_store_path("hydradb"), "migrated"))
    sqlite = SQLiteStore(runtime._default_store_path("sqlite"))
    run(sqlite.initialize())
    run(sqlite.close())
    assert runtime.resolved_kind(GraphSettings()) == "sqlite"


@needs_openssl
@pytest.mark.skipif(sys.platform == "win32", reason="the fake graph-node is a shebang script")
def test_a_missing_local_node_starts_with_graph_node_from_path_only_when_asked(project):
    (project / "openssl").symlink_to(OPENSSL)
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
        "GRAPH_NODE_LOG": "warn",
        "RUST_MIN_STACK": "33554432",
        "GRAPH_GRACEFUL_SHUTDOWN_MS": "5000",
        "GRAPH_WAL_FLUSH_INTERVAL_MS": "1",
        "LOCAL_PATH": os.path.join(folder, "store"),
        "GRAPH_DATA_CACHE_DIR": os.path.join(folder, "cache"),
        "GRAPH_AUTH_TOKEN_FILE": os.path.join(folder, "auth-token"),
        "GRAPH_TLS_CERTIFICATE": os.path.join(folder, "tls", "node.crt"),
        "GRAPH_TLS_PRIVATE_KEY": os.path.join(folder, "tls", "node.key"),
        "GRAPH_BOLT_ADDR": f"127.0.0.1:{port}",
        "GRAPH_ADVERTISED_BOLT_ADDR": f"127.0.0.1:{port}",
        "GRAPH_HTTP_ADDR": "127.0.0.1:0",
        "GRAPH_ADMIN_ADDR": "127.0.0.1:0",
    }
    assert sorted(os.listdir(os.path.join(folder, "tls"))) == ["node.crt", "node.key"]
    if os.name == "posix":
        assert stat.S_IMODE(os.stat(os.path.join(folder, "tls", "node.key")).st_mode) == 0o600


@needs_openssl
@pytest.mark.skipif(os.name != "posix", reason="needs POSIX file modes")
def test_the_tls_key_is_private_even_when_openssl_writes_it_world_readable(tmp_path):
    lenient = tmp_path / "openssl"
    lenient.write_text(
        f'#!/bin/sh\n"{OPENSSL}" "$@" || exit $?\n'
        'while [ $# -gt 0 ]; do [ "$1" = -keyout ] && /bin/chmod 644 "$2"; shift; done\n'
    )
    lenient.chmod(0o755)
    folder = str(tmp_path / "hydradb")
    os.makedirs(folder)
    _local._make_cert(folder, str(lenient))
    assert stat.S_IMODE(os.stat(os.path.join(folder, "tls", "node.key")).st_mode) == 0o600


@needs_openssl
def test_a_node_that_rejects_the_projects_token_reports_store_not_started(project, monkeypatch):
    async def rejected(self):
        raise StoreError("authentication failed", code="store_auth_failed")

    monkeypatch.setattr(HydraDBStore, "initialize", rejected)
    store = runtime._build_store(check_settings(GraphSettings(store="hydradb")))
    server, _ = _bolt_server(_project_cert(store.folder))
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


<<<<<<< HEAD
<<<<<<< HEAD
=======
def _answer(server, stop, folder):
    """Answer Bolt handshakes over TLS with the project's key on a listening socket until the stop event is set.

    @param server (socket.socket): the listening socket.
    @param stop (threading.Event): the event that ends the loop.
    @param folder (str): the project's HydraDB folder whose certificate and key it presents.
    @return (None): nothing.
    """
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.load_cert_chain(node_cert(folder), os.path.join(folder, "tls", "node.key"))
    server.settimeout(0.2)
    while not stop.is_set():
        with contextlib.suppress(OSError):
            conn, _ = server.accept()
            with contextlib.suppress(OSError):
                conn.settimeout(1)
                with context.wrap_socket(conn, server_side=True) as tls:
                    tls.recv(20)
                    tls.sendall(bytes(4))
            conn.close()


def _serve(port, tries, stop, delay=1.0):
    """Answer Bolt handshakes on a port, about a delay after the fake docker records its first run.

    @param port (int): the port to serve.
    @param tries (str): the file that holds a line per docker run, in the project's HydraDB folder.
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
        _answer(server, stop, os.path.dirname(tries))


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
        '[ "$1" = image ] && exit 0\n'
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


RACER = (
    "import os, sys, time\n"
    "from selfgraph.stores._local import ensure_node\n"
    "gate, folder, port = sys.argv[1], sys.argv[2], int(sys.argv[3])\n"
    "open(os.path.join(gate, str(os.getpid())), 'w').close()\n"
    "while not os.path.exists(os.path.join(gate, 'go')):\n"
    "    time.sleep(0.001)\n"
    "ensure_node(folder, port, start=True)\n"
)


def _race(folder, port, count):
    """Release count processes into ensure_node at the same moment, so all of them race for the lock.

    @param folder (str): the project's HydraDB folder.
    @param port (int): the node's Bolt port.
    @param count (int): the number of processes to race.
    @return (list[subprocess.Popen]): the running children.
    """
    gate = os.path.join(folder, "gate")
    os.makedirs(gate)
    children = [
        subprocess.Popen(
            [sys.executable, "-c", RACER, gate, folder, str(port)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        for _ in range(count)
    ]
    deadline = time.monotonic() + 60
    while len(os.listdir(gate)) < count and time.monotonic() < deadline:
        time.sleep(0.001)
    open(os.path.join(gate, "go"), "w").close()
    return children


@needs_openssl
@pytest.mark.skipif(sys.platform == "win32", reason="the fake docker is a shebang script")
def test_two_threads_starting_one_projects_node_launch_it_once(project, monkeypatch):
    folder = runtime._default_store_path("hydradb")
    port = node_port(folder)
    _project_cert(folder)
    tries, launches = _fake_docker(project, monkeypatch, folder, port)
    stop = threading.Event()
    serving = threading.Thread(target=_serve, args=(port, tries, stop), daemon=True)
    serving.start()
    with ThreadPoolExecutor(2) as pool:
        calls = [pool.submit(ensure_node, folder, port, True) for _ in range(2)]
        assert sorted(call.result() for call in calls) == [False, True]
    stop.set()
    serving.join(timeout=5)
    with open(tries) as out:
        assert out.read().split() == ["tried"]
    with open(launches) as out:
        assert out.read().split() == ["launched"]
    assert not os.path.exists(os.path.join(folder, "node.lock"))


>>>>>>> 925f54852 (Leave the node.json check to part 2 and pin TLS 1.2 in the fake node)
@pytest.mark.skipif(sys.platform == "win32", reason="the fakes are shell scripts")
def test_an_empty_path_entry_never_runs_a_docker_or_graph_node_from_the_working_folder(project, monkeypatch, capfd):
    from selfgraph import _install
    from selfgraph.stores import _local

    calls = project / "calls"
    for name in ("docker", "graph-node", "uv"):
        fake = Path.cwd() / name
        fake.write_text(f'#!/bin/sh\necho "{name} $1" >> {calls}\nexit 1\n')
        fake.chmod(0o755)
    monkeypatch.setattr(_local, "_START_SECONDS", 1)
    folder = runtime._default_store_path("hydradb")
    port = node_port(folder)
    node_token(folder)
    for path in (f"{project}:", f":{project}", f"{project}::{project}", ""):
        monkeypatch.setenv("PATH", path)
        with pytest.raises(StoreError) as raised:
            ensure_node(folder, port, start=True)
        assert "neither graph-node nor docker is on PATH" in str(raised.value)
        assert (_install._can_start_node(), pip_command()[0]) == (False, sys.executable)
        assert [_local.on_path(name) for name in ("docker", "graph-node", "uv")] == [None, None, None]
    assert not calls.exists() and capfd.readouterr() == ("", "")
    monkeypatch.setenv("PATH", f"{Path.cwd()}:")
    assert _local.on_path("docker") == str(Path.cwd() / "docker")


@pytest.mark.skipif(sys.platform == "win32", reason="the fake docker is a shell script")
def test_docker_pulls_a_missing_image_first_with_a_note_on_stderr_and_a_time_limit(project, monkeypatch, capfd):
    from selfgraph.stores import _local

    calls = project / "calls"
    fake = project / "docker"
    fake.write_text(
        f'#!/bin/sh\necho "$1" >> {calls}\n[ "$1" = image ] && exit "${{IMAGE_STATUS:-1}}"\n'
        f'[ "$1" = pull ] && exec {sys.executable} -c "import time; time.sleep(5)"\nexit 0\n'
    )
    fake.chmod(0o755)
    monkeypatch.setattr(_local, "_PULL_SECONDS", 1)
    folder = runtime._default_store_path("hydradb")
    port = node_port(folder)
    node_token(folder)
    with pytest.raises(StoreError) as raised:
        ensure_node(folder, port, start=True)
    assert (raised.value.code, str(raised.value)) == (
        "store_not_started",
        f"`docker pull` did not finish within 1 seconds, so the HydraDB node for this project at "
        f"bolt://127.0.0.1:{port} did not start; check that Docker runs and can reach ghcr.io, then retry",
    )
    started = f"selfgraph: starting this project's HydraDB node with docker at bolt://127.0.0.1:{port}\n"
    out, err = capfd.readouterr()
    assert out == "" and err == f"{started}selfgraph: pulling HydraDB image (~180 MB), first run only\n"
    assert calls.read_text().split() == ["image", "pull"]
    calls.unlink()
    monkeypatch.setenv("IMAGE_STATUS", "0")
    assert _local._launch(folder, port, os.path.join(folder, "node.log"))
    assert calls.read_text().split() == ["image", "run"] and capfd.readouterr() == ("", started)


@pytest.mark.skipif(sys.platform == "win32", reason="the fake docker is a shell script")
def test_start_local_volume_keeps_the_store_in_a_docker_volume_from_then_on(project):
    calls = project / "calls"
    for name in ("docker", "graph-node", "openssl"):
        fake = project / name
        fake.write_text(f'#!/bin/sh\nprintf "%s\\n" "{name} $*" >> {calls}\nexit 0\n')
        fake.chmod(0o755)
    folder = runtime._default_store_path("hydradb")
    settings = check_settings(GraphSettings(store="hydradb", start_local="volume"))
    assert settings.start_local == "volume"
    assert runtime._build_store(settings).start is True
    port, volume = node_port(folder), node_volume(folder)
    assert _local._launch(folder, port, os.path.join(folder, "node.log"))
    inspect, prepare, start = calls.read_text().splitlines()
    owner = f"{os.getuid()}:{os.getgid()}" if hasattr(os, "getuid") else "10001:10001"
    assert inspect.startswith("docker image inspect")
    assert prepare.startswith(f"docker run --rm --user 0:0 --mount type=volume,src={volume},dst=/vol --entrypoint sh")
    assert prepare.endswith(
        f'mkdir -p /vol/store /vol/cache && chown "$0" /vol/store /vol/cache && rm -f '
        f"/vol/store/graph/data/namespaces/*/graphs/*/_writer_leases/*/* {owner}"
    )
    mounts = f'--mount type=bind,"src={folder}",dst=/data --mount type=volume,src={volume},dst=/vol'
    assert mounts in start and "-e LOCAL_PATH=/vol/store -e GRAPH_DATA_CACHE_DIR=/vol/cache" in start
    runtime._build_store(check_settings(GraphSettings(store="hydradb", start_local="1")))
    assert f"type=volume,src={volume},dst=/vol" in start_line(folder, port)


def test_start_local_volume_refuses_a_project_whose_store_is_in_its_folder(project):
=======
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


RACER = (
    "import os, sys, time\n"
    "from selfgraph.stores._local import ensure_node\n"
    "gate, folder, port = sys.argv[1], sys.argv[2], int(sys.argv[3])\n"
    "open(os.path.join(gate, str(os.getpid())), 'w').close()\n"
    "while not os.path.exists(os.path.join(gate, 'go')):\n"
    "    time.sleep(0.001)\n"
    "ensure_node(folder, port, start=True)\n"
)


def _race(folder, port, count):
    """Release count processes into ensure_node at the same moment, so all of them race for the lock.

    @param folder (str): the project's HydraDB folder.
    @param port (int): the node's Bolt port.
    @param count (int): the number of processes to race.
    @return (list[subprocess.Popen]): the running children.
    """
    gate = os.path.join(folder, "gate")
    os.makedirs(gate)
    children = [
        subprocess.Popen(
            [sys.executable, "-c", RACER, gate, folder, str(port)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        for _ in range(count)
    ]
    deadline = time.monotonic() + 60
    while len(os.listdir(gate)) < count and time.monotonic() < deadline:
        time.sleep(0.001)
    open(os.path.join(gate, "go"), "w").close()
    return children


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


def test_a_missing_node_drops_the_write_leases_a_killed_node_left_and_keeps_its_data(project):
>>>>>>> 8cfe045d9 (Serialize local HydraDB node starts with a per-project lock)
    folder = runtime._default_store_path("hydradb")
    node_token(folder)
    with open(os.path.join(folder, "store", "manifest"), "w") as out:
        out.write("data")
    with pytest.raises(ValidationError) as raised:
        runtime._build_store(check_settings(GraphSettings(store="hydradb", start_local="volume")))
    store = os.path.join(folder, "store")
    assert (raised.value.code, raised.value.field, str(raised.value)) == (
        "invalid_setting",
        "start_local",
        f"start_local volume keeps a new store in a Docker volume, but this project's HydraDB store is already in "
        f"{store!r}; leave start_local on without volume to keep using it, or export a snapshot, move that folder "
        "away, and import the snapshot with start_local volume",
    )
    assert "type=volume" not in start_line(folder, node_port(folder))
    with pytest.raises(ValidationError) as raised:
        check_settings(GraphSettings(store="hydradb", start_local="vol"))
    assert (raised.value.field, str(raised.value)) == (
        "start_local",
        "start_local must be true, false, or volume (1, true, yes, on, 0, false, no, off, volume), got 'vol'",
    )


@needs_openssl
def test_a_missing_node_drops_the_write_leases_a_killed_node_left_and_keeps_its_data(project):
    folder = _project_cert(runtime._default_store_path("hydradb"))
    graph = os.path.join(folder, "store", "graph", "data", "namespaces", "default", "graphs", "default")
    lease, data = os.path.join(graph, "_writer_leases", "v2", "cell-0"), os.path.join(graph, "cell-0", "wal", "1.sst")
    for path in (lease, data):
        os.makedirs(os.path.dirname(path))
        with open(path, "w") as out:
            out.write("graph-node-0\nactive\n")
    server, _ = _bolt_server(folder)
    ensure_node(folder, server.getsockname()[1])
    server.close()
    assert os.path.exists(lease)
    with pytest.raises(StoreError):
        ensure_node(folder, node_port(folder))
    assert (os.path.exists(lease), os.path.exists(data)) == (False, True)


def _probe_store(project, port):
    """A start_local store whose node port is the handshake server's.

    @param project (Path): the test's empty PATH folder fixture.
    @param port (int): the port to point the store at.
    @return (LocalHydraDBStore): the store.
    """
    store = runtime._build_store(check_settings(GraphSettings(store="hydradb", start_local="1")))
    store.port = port
    return store


def _handshake_server():
    """A server that answers every Bolt handshake over TLS with this project's certificate, until it is closed.

    @return (socket.socket): the listening server socket.
    """
    return _bolt_server(_project_cert(runtime._default_store_path("hydradb")))[0]


@needs_openssl
def test_a_started_node_is_polled_until_it_accepts_writes(project, monkeypatch):
    async def healthy(self):
        return None

    calls = []

    async def probe(self, query, params=None):
        calls.append(query)
        if len(calls) == 1:
            raise StoreError(
                "could not connect to bolt://127.0.0.1:1: No write service available for pool 0",
                code="store_unreachable",
            )
        if len(calls) == 2:
            cause = OSError("write rejected")
            cause.code = "Neo.ClientError.Cluster.NotALeader"
            raise StoreError("HydraDB query failed: write rejected", code="query_failed") from cause

    monkeypatch.setattr(HydraDBStore, "initialize", healthy)
    monkeypatch.setattr(HydraDBStore, "_exec", probe)
    server = _handshake_server()
    store = _probe_store(project, server.getsockname()[1])
    run(store.initialize())
    server.close()
    assert len(calls) == 3 and all("MERGE" in query and "_SgInit" in query for query in calls)
    run(store.close())


@needs_openssl
def test_a_started_node_that_never_accepts_writes_fails_with_store_not_started(project, monkeypatch):
    async def healthy(self):
        return None

    async def probe(self, query, params=None):
        raise StoreError(
            "could not connect to bolt://127.0.0.1:1: No write service available for pool 0",
            code="store_unreachable",
        )

    ticks = itertools.chain((0.0, 30.0), itertools.repeat(61.0))
    monkeypatch.setattr(HydraDBStore, "initialize", healthy)
    monkeypatch.setattr(HydraDBStore, "_exec", probe)
    monkeypatch.setattr(
        "selfgraph.stores._local.time", SimpleNamespace(monotonic=lambda: next(ticks), sleep=time.sleep)
    )
    server = _handshake_server()
    store = _probe_store(project, server.getsockname()[1])
    with pytest.raises(StoreError) as raised:
        run(store.initialize())
    server.close()
    log = os.path.join(store.folder, "node.log")
    assert (raised.value.code, raised.value.field) == ("store_not_started", "store")
    assert str(raised.value) == (
        f"the HydraDB node for this project at bolt://127.0.0.1:{store.port} did not accept writes within "
        f"60 seconds; see {log!r}"
    )
    run(store.close())


@needs_openssl
def test_a_started_node_fails_at_once_on_a_real_error_or_a_rejected_token(project, monkeypatch):
    async def healthy(self):
        return None

    calls = []

    async def failing(self, query, params=None):
        calls.append(query)
        raise StoreError("HydraDB query failed: syntax error", code="query_failed")

    monkeypatch.setattr(HydraDBStore, "initialize", healthy)
    monkeypatch.setattr(HydraDBStore, "_exec", failing)
    server = _handshake_server()
    store = _probe_store(project, server.getsockname()[1])
    with pytest.raises(StoreError) as raised:
        run(store.initialize())
    assert (raised.value.code, len(calls)) == ("query_failed", 1)
    run(store.close())

    async def rejected(self):
        raise StoreError("authentication failed", code="store_auth_failed")

    monkeypatch.setattr(HydraDBStore, "initialize", rejected)
    calls.clear()
    store = _probe_store(project, server.getsockname()[1])
    with pytest.raises(StoreError) as raised:
        run(store.initialize())
    server.close()
    assert (raised.value.code, raised.value.field, len(calls)) == ("store_not_started", "store", 0)
    assert "rejected this project's token" in str(raised.value)
    run(store.close())


def test_a_node_that_fails_every_write_with_an_internal_error_names_the_leftover_lease(project, monkeypatch):
    async def healthy(self):
        return None

    calls = []

    async def leftover_lease(self, query, params=None):
        calls.append(query)
        raise StoreError(
            "HydraDB query failed: {neo4j_code: Neo.DatabaseError.General.UnknownError} "
            "{message: internal query execution error}",
            code="query_failed",
        )

    monkeypatch.setattr(HydraDBStore, "initialize", healthy)
    monkeypatch.setattr(HydraDBStore, "_exec", leftover_lease)
    server = _handshake_server()
    store = _probe_store(project, server.getsockname()[1])
    with pytest.raises(StoreError) as raised:
        run(store.initialize())
    port, folder = store.port, store.folder
    assert (raised.value.code, raised.value.field, len(calls)) == ("store_not_started", "store", 1)
    assert str(raised.value) == (
        f"the HydraDB node for this project at bolt://127.0.0.1:{port} answers but fails every write with an "
        f"internal error; {os.path.join(folder, 'node.log')!r} names the cause, most often a write lease that a node "
        f"stopped without a clean shutdown left in {os.path.join(folder, 'store')!r}; for that, stop the node (a "
        f"node SelfGraph started with docker stops with: docker stop selfgraph-hydradb-{port}), and SelfGraph "
        "deletes the lease and starts it again on the next call"
    )
    run(store.close())
    with open(os.path.join(folder, "volume"), "w") as marker:
        marker.write(node_volume(folder) + "\n")
    store = _probe_store(project, server.getsockname()[1])
    with pytest.raises(StoreError) as raised:
        run(store.initialize())
    assert f"shutdown left in the Docker volume {node_volume(folder)}; for that" in str(raised.value)
    run(store.close())

    async def failed_read(self):
        await leftover_lease(self, "RETURN 1")

    monkeypatch.setattr(HydraDBStore, "initialize", failed_read)
    store = _probe_store(project, server.getsockname()[1])
    with pytest.raises(StoreError) as raised:
        run(store.initialize())
    server.close()
    assert raised.value.code == "query_failed"
    run(store.close())


def test_a_slow_launch_does_not_eat_the_listen_or_write_budget(project, monkeypatch):
    async def healthy(self):
        return None

    launched = [False]
    calls = []

    def launch(folder, port, log):
        time.sleep(0.6)
        launched[0] = True
        return True

    async def probe(self, query, params=None):
        calls.append(query)
        if len(calls) == 1:
            raise StoreError(
                "could not connect to bolt://127.0.0.1:1: No write service available for pool 0",
                code="store_unreachable",
            )

    monkeypatch.setattr("selfgraph.stores._local._START_SECONDS", 0.5)
    monkeypatch.setattr("selfgraph.stores._local._POLL_SECONDS", 0.02)
    monkeypatch.setattr("selfgraph.stores._local._listening", lambda port, folder: launched[0])
    monkeypatch.setattr("selfgraph.stores._local._launch", launch)
    monkeypatch.setattr(HydraDBStore, "initialize", healthy)
    monkeypatch.setattr(HydraDBStore, "_exec", probe)
    store = runtime._build_store(check_settings(GraphSettings(store="hydradb", start_local="1")))
    try:
        run(store.initialize())
    finally:
        run(store.close())
    assert len(calls) == 2 and all("MERGE" in query and "_SgInit" in query for query in calls)


<<<<<<< HEAD
def _not_this_node(port):
    """The store_not_started message for a server on the project's port that does not prove its certificate.

    @param port (int): the port.
    @return (str): the message.
    """
    return (
        f"a server on bolt://127.0.0.1:{port} did not prove with this project's TLS certificate that it is this "
        "project's HydraDB node, so SelfGraph did not send it the project's token; another project's node or another "
        f"service holds port {port}: stop it (a node SelfGraph started with docker is the container "
        f"selfgraph-hydradb-{port}), then retry"
    )


@needs_openssl
def test_a_server_without_the_projects_certificate_never_gets_a_bolt_message(project, tmp_path):
    folder = runtime._default_store_path("hydradb")
    node_token(folder)
    other = _project_cert(str(tmp_path / "other.hydradb"))
    for make_cert, server_folder in ((False, None), (True, None), (True, other)):
        if make_cert:
            _project_cert(folder)
        server, seen = _bolt_server(server_folder)
        port = server.getsockname()[1]
        with pytest.raises(StoreError) as raised:
            ensure_node(folder, port, start=True)
        server.close()
        assert (raised.value.code, raised.value.field, str(raised.value)) == (
            "store_not_started",
            "store",
            _not_this_node(port),
        )
        assert seen == [] or not any(first.startswith(bytes.fromhex("6060b017")) for first in seen)


@needs_openssl
def test_the_local_store_speaks_bolt_only_over_tls_with_the_projects_certificate(project, monkeypatch):
    server, seen = _bolt_server()
    monkeypatch.setattr(_local, "node_port", lambda folder: server.getsockname()[1])
    store = runtime._build_store(check_settings(GraphSettings(store="hydradb")))
    _project_cert(store.folder)
    with pytest.raises(StoreError):
        run(HydraDBStore.initialize(store))
    run(store.close())
    server.close()
    assert seen and all(first[:1] == b"\x16" for first in seen)


@needs_openssl
@pytest.mark.skipif(sys.platform == "win32", reason="the fake graph-node is a shebang script")
def test_graph_node_counts_as_a_launcher_only_with_openssl(project):
    from selfgraph import _install

    fake = project / "graph-node"
    fake.write_text("#!/bin/sh\nexit 1\n")
    fake.chmod(0o755)
    assert _install._can_start_node() is False
    (project / "openssl").symlink_to(OPENSSL)
    assert _install._can_start_node() is True
=======
@pytest.mark.skipif(sys.platform == "win32", reason="the fake docker is a shebang script")
def test_racing_processes_start_one_projects_node_once(project, monkeypatch, tmp_path):
    for round_no in range(4):
        folder = str(tmp_path / f"round{round_no}.hydradb")
        port = node_port(folder)
        node_token(folder)
        tries, launches = _fake_docker(project, monkeypatch, folder, port)
        stop = threading.Event()
        serving = threading.Thread(target=_serve, args=(port, tries, stop, 0.5), daemon=True)
        serving.start()
        children = _race(folder, port, 8)
        for child in children:
            assert child.communicate(timeout=90) == ("", "")
            assert child.returncode == 0
        stop.set()
        serving.join(timeout=5)
        with open(tries) as out:
            assert out.read().split() == ["tried"]
        with open(launches) as out:
            assert out.read().split() == ["launched"]
        assert not os.path.exists(os.path.join(folder, "node.lock"))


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


def test_a_lock_that_cannot_be_parsed_is_taken_over_only_once_it_is_old(project, monkeypatch):
    folder = runtime._default_store_path("hydradb")
    port = node_port(folder)
    node_token(folder)
    monkeypatch.setattr(_local, "_START_SECONDS", 1)
    lock = os.path.join(folder, "node.lock")
    with open(lock, "w") as out:
        out.write("")
    with pytest.raises(StoreError) as raised:
        ensure_node(folder, port, start=True)
    assert "did not listen" in str(raised.value)
    with open(lock) as held:
        assert held.read() == ""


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
>>>>>>> 8cfe045d9 (Serialize local HydraDB node starts with a per-project lock)
