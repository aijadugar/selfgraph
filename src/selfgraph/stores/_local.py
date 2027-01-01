from __future__ import annotations

import asyncio
import contextlib
import glob
import hashlib
import json
import os
import re
import secrets
import shlex
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Callable
from functools import partial
from typing import Any

from .._human import write_stderr
from ..errors import STORE_SQLITE_HINT, StoreError, TransientError, ValidationError, on_path, setting_hint
from ._cypher import NO_REPLY
from .hydradb import HydraDBStore

__all__ = ["LocalHydraDBStore", "node_cert", "node_port", "node_token", "node_volume", "on_path"]

IMAGE = "ghcr.io/hydra-db/hydradb:0.6.0"
_START_SECONDS = 60
_PULL_SECONDS = 600
_DOCKER_SECONDS = 120
_INSPECT_SECONDS = 5
_POLL_SECONDS = 0.25
_NOT_WRITABLE_MARKERS = (
    "notaleader",
    "forbiddenonreadonlydatabase",
    "no write service available",
    "databaseunavailable",
)
_LOCK_SECONDS = _START_SECONDS + 10
_LOCK_REFRESH_SECONDS = 10
_PORT_MIN = 21000
_PORT_COUNT = 9000
_PORT_TRIES = 100
_NAME_IN_USE = "is already in use"
_LEFTOVER_LEASE = "internal query execution error"
_HANDSHAKE = bytes.fromhex("6060b01700000405000000040000000000000000")
_NODE_ENV = {
    "CLOUD_PROVIDER": "local",
    "GRAPH_NODE_LOG": "warn",
    "RUST_MIN_STACK": "33554432",
    "GRAPH_GRACEFUL_SHUTDOWN_MS": "5000",
    "GRAPH_WAL_FLUSH_INTERVAL_MS": "1",
}
_LEASES = ("store", "graph", "data", "namespaces", "*", "graphs", "*", "_writer_leases", "*", "*")
_TLS = "tls"
_VOLUME = "volume"
_IMAGE_USER = "10001:10001"
_VOLUME_SCRIPT = f'mkdir -p /vol/store /vol/cache && chown "$0" /vol/store /vol/cache && rm -f /vol/{"/".join(_LEASES)}'
_CERT_ARGS = ("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "36500")
_CERT_CONFIG = (
    "[req]\ndistinguished_name = dn\nx509_extensions = ext\nprompt = no\n"
    "[dn]\nCN = 127.0.0.1\n[ext]\nsubjectAltName = IP:127.0.0.1\n"
)
_CERT_SCRIPT = (
    "[ -s /data/tls/node.crt ] || { t=$(mktemp -d /data/tls.XXXXXX) && "
    f"openssl {' '.join(_CERT_ARGS)} -subj /CN=127.0.0.1 -addext subjectAltName=IP:127.0.0.1 "
    "-keyout $t/node.key -out $t/node.crt 2>/dev/null && mv -T $t /data/tls || rm -rf $t; }; exec graph-node"
)


def _container_name(port: int) -> str:
    """The Docker container name of a project's node on a port.

    @param port (int): the node's Bolt port.
    @return (str): the name.
    """
    return f"selfgraph-hydradb-{port}"


def _node_record(folder: str) -> dict:
    """The record of the node this project started, empty when it has none.

    @param folder (str): the project's HydraDB folder.
    @return (dict): the port, the pid or container, and started_at it holds, or nothing.
    """
    try:
        with open(os.path.join(folder, "node.json"), encoding="utf-8") as saved:
            record = json.load(saved)
    except (OSError, ValueError):
        return {}
    return record if isinstance(record, dict) else {}


def _write_node(folder: str, port: int, pid: int | None = None, container: str | None = None) -> None:
    """Write the port, the started pid or container, and the time, to the project's node.json.

    @param folder (str): the project's HydraDB folder.
    @param port (int): the node's Bolt port.
    @param pid (int | None): the pid of the graph-node process SelfGraph started, or None.
    @param container (str | None): the Docker container SelfGraph started, or None.
    @return (None): nothing.
    """
    started_at = int(time.time()) if pid or container else None
    record = {"port": port, "pid": pid, "container": container, "started_at": started_at}
    path = os.path.join(folder, "node.json")
    draft = f"{path}.{secrets.token_hex(8)}"
    with open(draft, "w", encoding="utf-8") as out:
        json.dump(record, out, separators=(",", ":"))
    os.replace(draft, path)


def _recorded_int(folder: str, key: str) -> int | None:
    """A whole-number field of the project's node.json.

    @param folder (str): the project's HydraDB folder.
    @param key (str): the field, port or pid.
    @return (int | None): the field, or None when node.json holds no integer there.
    """
    saved = _node_record(folder).get(key)
    return saved if isinstance(saved, int) and not isinstance(saved, bool) else None


def _recorded_port(folder: str) -> int | None:
    """The port the project's node.json records, when it is one a project's node can use.

    @param folder (str): the project's HydraDB folder.
    @return (int | None): the port from 21000 to 29999, or None when node.json holds none.
    """
    saved = _recorded_int(folder, "port")
    return saved if saved is not None and _PORT_MIN <= saved < _PORT_MIN + _PORT_COUNT else None


def node_port(folder: str) -> int:
    """The Bolt port of a project's local HydraDB node: the one node.json holds, else derived from its real path.

    @param folder (str): the project's HydraDB folder.
    @return (int): a port from 21000 to 29999.
    """
    saved = _recorded_port(folder)
    if saved is not None:
        return saved
    real = os.path.realpath(folder).encode("utf-8", "surrogateescape")
    return _PORT_MIN + int(hashlib.sha256(real).hexdigest()[:8], 16) % _PORT_COUNT


def node_volume(folder: str) -> str:
    """The Docker volume that holds the store of a project whose node keeps it in a volume.

    @param folder (str): the project's HydraDB folder.
    @return (str): the volume name.
    """
    return "selfgraph-hydradb-" + hashlib.sha256(folder.encode("utf-8", "surrogateescape")).hexdigest()[:16]


def _uses_volume(folder: str) -> bool:
    return os.path.exists(os.path.join(folder, _VOLUME))


def _store_place(folder: str) -> str:
    """Name where the project's node keeps its store, for a message.

    @param folder (str): the project's HydraDB folder.
    @return (str): the Docker volume, or the quoted store folder.
    """
    return f"the Docker volume {node_volume(folder)}" if _uses_volume(folder) else repr(os.path.join(folder, "store"))


def _choose_volume(folder: str) -> None:
    """Record that the project's node keeps its store in a Docker volume, refusing when the folder already holds one.

    @param folder (str): the project's HydraDB folder.
    @return (None): nothing; raises ValidationError when the project's store is already in the folder.
    """
    if _uses_volume(folder):
        return
    store = os.path.join(folder, "store")
    if os.path.isdir(store) and os.listdir(store):
        raise ValidationError(
            f"start_local volume keeps a new store in a Docker volume, but this project's HydraDB store is already in "
            f"{store!r}; leave start_local on without volume to keep using it, or export a snapshot, move that folder "
            "away, and import the snapshot with start_local volume",
            code="invalid_setting",
            field="start_local",
        )
    with open(os.path.join(folder, _VOLUME), "w", encoding="utf-8") as marker:
        marker.write(node_volume(folder) + "\n")


def node_token(folder: str) -> str:
    """Read the project's node token, first creating the folder, its store and cache directories, and the token.

    @param folder (str): the project's HydraDB folder.
    @return (str): the token the node checks.
    """
    for sub in ("store", "cache"):
        os.makedirs(os.path.join(folder, sub), mode=0o700, exist_ok=True)
    path = os.path.join(folder, "auth-token")
    if not os.path.exists(path):
        draft = f"{path}.{secrets.token_hex(8)}"
        with open(os.open(draft, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as out:
            out.write(secrets.token_hex(32) + "\n")
        with contextlib.suppress(FileExistsError):
            os.link(draft, path)
        os.remove(draft)
    return _read_token(folder)


def _read_token(folder: str) -> str:
    """Read the project's node token, creating nothing.

    @param folder (str): the project's HydraDB folder.
    @return (str): the token the node checks.
    """
    with open(os.path.join(folder, "auth-token"), encoding="utf-8") as token:
        return token.read().strip()


def start_command(folder: str, port: int) -> list[str]:
    """The Docker command that starts the project's node with its token in the project's folder, and its data there too
    unless the project keeps its store in a Docker volume.

    @param folder (str): the project's HydraDB folder.
    @param port (int): the node's Bolt port.
    @return (list[str]): the command and its arguments.
    """
    user = ["--user", f"{os.getuid()}:{os.getgid()}"] if hasattr(os, "getuid") else []
    env = {
        **_NODE_ENV,
        "LOCAL_PATH": "/data/store",
        "GRAPH_DATA_CACHE_DIR": "/data/cache",
        "GRAPH_AUTH_TOKEN_FILE": "/data/auth-token",
        "GRAPH_TLS_CERTIFICATE": "/data/tls/node.crt",
        "GRAPH_TLS_PRIVATE_KEY": "/data/tls/node.key",
    }
    src = f"src={folder}"
    if re.search(r'[",\r\n]', src):
        src = '"' + src.replace('"', '""') + '"'
    mount = f"type=bind,{src},dst=/data"
    ports = ["-p", f"127.0.0.1:{port}:7687", "--mount", mount]
    if _uses_volume(folder):
        env.update(LOCAL_PATH="/vol/store", GRAPH_DATA_CACHE_DIR="/vol/cache")
        ports += ["--mount", f"type=volume,src={node_volume(folder)},dst=/vol"]
    flags = [part for key, value in env.items() for part in ("-e", f"{key}={value}")]
    name = ["--name", _container_name(port)]
    return [
        "docker",
        "run",
        "-d",
        "--rm",
        *name,
        *user,
        *ports,
        *flags,
        "--entrypoint",
        "sh",
        IMAGE,
        "-c",
        _CERT_SCRIPT,
    ]


def start_line(folder: str, port: int) -> str:
    """The Docker command that starts the project's node, quoted for this system's shell.

    @param folder (str): the project's HydraDB folder.
    @param port (int): the node's Bolt port.
    @return (str): the command line.
    """
    return _command_line(start_command(folder, port))


def _command_line(parts: list[str]) -> str:
    """Quote a command for this system's shell: PowerShell on Windows, else a POSIX shell.

    @param parts (list[str]): the program and its arguments.
    @return (str): the command line.
    """
    if os.name != "nt":
        return shlex.join(parts)
    safe = re.compile(r"[\w%+=:./\\-]+", re.ASCII)
    return " ".join(p if safe.fullmatch(p) else "'" + re.sub("(['\u2018-\u201b])", r"\1\1", p) + "'" for p in parts)


def node_cert(folder: str) -> str:
    """The path of the TLS certificate the project's node presents, which the client trusts and nothing else.

    @param folder (str): the project's HydraDB folder.
    @return (str): the certificate's path; the file exists once the node has started once.
    """
    return os.path.join(folder, _TLS, "node.crt")


def _make_cert(folder: str, openssl: str) -> None:
    """Make the project's TLS key and certificate with openssl, in one rename so no reader sees half of them.

    @param folder (str): the project's HydraDB folder.
    @param openssl (str): the openssl executable.
    @return (None): nothing; raises StoreError with code store_not_started when openssl fails.
    """
    draft = tempfile.mkdtemp(prefix=f"{_TLS}.", dir=folder)
    try:
        config = os.path.join(draft, "req.cnf")
        with open(config, "w", encoding="utf-8") as out:
            out.write(_CERT_CONFIG)
        keys = ["-config", config, "-keyout", os.path.join(draft, "node.key"), "-out", os.path.join(draft, "node.crt")]
        done = subprocess.run([openssl, *_CERT_ARGS, *keys], stdin=subprocess.DEVNULL, capture_output=True)
        if done.returncode:
            reason = " ".join(done.stderr.decode("utf-8", "replace").split()) or f"exit status {done.returncode}"
            raise StoreError(
                f"openssl could not make the TLS certificate of this project's HydraDB node: {reason}",
                code="store_not_started",
                field="store",
            )
        os.chmod(os.path.join(draft, "node.key"), 0o600)
        os.remove(config)
        with contextlib.suppress(OSError):
            os.rename(draft, os.path.join(folder, _TLS))
    finally:
        shutil.rmtree(draft, ignore_errors=True)


def _listening(port: int, folder: str) -> bool:
    """Whether this project's node answers on the port: it proves the project's TLS certificate, then Bolt.

    No Bolt message, and so never the token, goes to a server before it proves the certificate.

    @param port (int): the port on 127.0.0.1.
    @param folder (str): the project's HydraDB folder, holding the certificate.
    @return (bool): True once the node replies with its Bolt version, False while nothing completes a TLS
        handshake; raises StoreError with code store_not_started when a server answers without the certificate.
    """
    try:
        bolt = socket.create_connection(("127.0.0.1", port), timeout=1)
    except OSError:
        return False
    with bolt:
        cert = node_cert(folder)
        known = os.path.exists(cert)
        try:
            context = ssl.create_default_context(cafile=cert if known else None)
            context.minimum_version = ssl.TLSVersion.TLSv1_2
            with context.wrap_socket(bolt, server_hostname="127.0.0.1") as tls:
                if known:
                    tls.sendall(_HANDSHAKE)
                    return len(tls.recv(4)) == 4
        except (ssl.SSLEOFError, ssl.SSLZeroReturnError, ConnectionError, TimeoutError):
            return False
        except ssl.SSLError:
            pass
    raise _not_this_node(port)


def _not_this_node(port: int) -> StoreError:
    """The error for a server on the project's port that does not prove the project's TLS certificate.

    @param port (int): the port on 127.0.0.1.
    @return (StoreError): the store_not_started error.
    """
    return StoreError(
        f"a server on bolt://127.0.0.1:{port} did not prove with this project's TLS certificate that it is this "
        f"project's HydraDB node, so SelfGraph did not send it the project's token; another project's node or another "
        f"service holds port {port}: stop it (a node SelfGraph started with docker is the container "
        f"{_container_name(port)}), then retry",
        code="store_not_started",
        field="store",
    )


def _answers(port: int, folder: str) -> bool | None:
    """Whether this project's node answers on the port.

    @param port (int): the port on 127.0.0.1.
    @param folder (str): the project's HydraDB folder, holding the certificate.
    @return (bool | None): True when the node answers, False when nothing completes a TLS handshake, None when
        another server holds the port.
    """
    try:
        return _listening(port, folder)
    except StoreError:
        return None


def _free(port: int, folder: str) -> bool:
    """Whether nothing holds a port: no server answers on it and it can be bound on 127.0.0.1.

    @param port (int): the port on 127.0.0.1.
    @param folder (str): the project's HydraDB folder, holding the certificate.
    @return (bool): True when the port is free.
    """
    if _answers(port, folder) is not False:
        return False
    with contextlib.suppress(OSError), socket.socket() as probe:
        probe.bind(("127.0.0.1", port))
        return True
    return False


def _free_port(folder: str, port: int) -> int | None:
    """The next free port after a project's own, saved as the port its node uses.

    @param folder (str): the project's HydraDB folder.
    @param port (int): the port another node holds.
    @return (int | None): the free port, or None when every port it tries is taken.
    """
    for step in range(1, _PORT_TRIES + 1):
        candidate = _PORT_MIN + (port - _PORT_MIN + step) % _PORT_COUNT
        if _free(candidate, folder):
            _write_node(folder, candidate)
            return candidate
    return None


def _read_lock(path: str) -> str | None:
    """The text a start lock holds, or None when it cannot be read.

    @param path (str): the lock file.
    @return (str | None): the text, with bytes that are not UTF-8 replaced, or None when the file is missing or
        unreadable.
    """
    with contextlib.suppress(OSError), open(path, encoding="utf-8", errors="replace") as held:
        return held.read()
    return None


def _claim(path: str) -> str | None:
    """Take the lock by linking a fully written file into place, unless another process holds it.

    The text goes to a draft file first, so no process ever reads a lock that is still being written.

    @param path (str): the lock file.
    @return (str | None): the text this process wrote, or None when the lock is already held.
    """
    mine = json.dumps({"pid": os.getpid(), "at": int(time.time())}, separators=(",", ":"))
    draft = f"{path}.{secrets.token_hex(8)}"
    with open(os.open(draft, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as lock:
        lock.write(mine)
    try:
        os.link(draft, path)
    except FileExistsError:
        return None
    finally:
        os.remove(draft)
    return mine


def _aged(path: str) -> bool:
    """Whether a lock file's mtime is past the lock age limit.

    @param path (str): the lock file.
    @return (bool): True when the file is older than the limit.
    """
    with contextlib.suppress(OSError):
        return time.time() - os.stat(path).st_mtime > _LOCK_SECONDS
    return False


def _stale_lock(path: str) -> bool:
    """Whether the holder of a start lock is gone: its holder stopped keeping it fresh, or on POSIX its pid is dead.

    A holder touches the lock every _LOCK_REFRESH_SECONDS, so only a lock no holder touched for _LOCK_SECONDS is
    past its age limit, however long the holder's start takes. A lock that cannot be read or parsed is stale only
    once it is past the age limit, so a lock another process has yet to finish writing is never taken over.

    @param path (str): the lock file.
    @return (bool): True when the lock may be taken over.
    """
    text = _read_lock(path)
    if text is None:
        return False
    if _aged(path):
        return True
    try:
        pid = int(json.loads(text)["pid"])
    except (ValueError, KeyError, TypeError):
        return False
    if os.name != "posix":
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    except OSError:
        return False
    return False


def _take_lock(folder: str) -> str | None:
    """Take the project's start lock, taking over a lock whose holder is gone.

    A takeover moves the lock it judged stale aside, checks that the moved file is still the one it
    judged, and claims only then; a lock another process replaced in between goes back and stays held.

    @param folder (str): the project's HydraDB folder.
    @return (str | None): the text this process holds, else None while another process holds the lock.
    """
    path = os.path.join(folder, "node.lock")
    mine = _claim(path)
    if mine is not None:
        return mine
    judged = _read_lock(path)
    if judged is None or not _stale_lock(path):
        return None
    tomb = f"{path}.{secrets.token_hex(8)}.stale"
    try:
        os.rename(path, tomb)
    except OSError:
        return None
    try:
        if _read_lock(tomb) != judged:
            with contextlib.suppress(OSError):
                os.link(tomb, path)
            return None
    finally:
        with contextlib.suppress(OSError):
            os.remove(tomb)
    return _claim(path)


def _keep_lock(folder: str, mine: str) -> threading.Event:
    """Touch the project's start lock every _LOCK_REFRESH_SECONDS while it holds this process's text.

    @param folder (str): the project's HydraDB folder.
    @param mine (str): the text this process wrote when it took the lock.
    @return (threading.Event): the event that stops the touching once set.
    """
    path = os.path.join(folder, "node.lock")
    done = threading.Event()

    def keep() -> None:
        while not done.wait(_LOCK_REFRESH_SECONDS):
            if _read_lock(path) == mine:
                with contextlib.suppress(OSError):
                    os.utime(path)

    threading.Thread(target=keep, daemon=True).start()
    return done


def _release_lock(folder: str, mine: str) -> None:
    """Remove the project's start lock while it still holds this process's own text, never raising.

    @param folder (str): the project's HydraDB folder.
    @param mine (str): the text this process wrote when it took the lock.
    @return (None): nothing.
    """
    path = os.path.join(folder, "node.lock")
    if _read_lock(path) != mine:
        return
    with contextlib.suppress(OSError):
        os.remove(path)


def _clear_leases(folder: str) -> None:
    """Delete the write leases a node stopped without a clean shutdown left, which a new node cannot take over.

    @param folder (str): the project's HydraDB folder.
    @return (None): nothing.
    """
    for lease in glob.glob(os.path.join(glob.escape(folder), *_LEASES)):
        with contextlib.suppress(OSError):
            os.remove(lease)


def _docker(args: list[str], out, seconds: int, address: str, check: bool = True) -> int:
    """Run one docker command with a time limit, its stderr going to the log.

    @param args (list[str]): the command and its arguments.
    @param out: the open log, or subprocess.DEVNULL, that takes the command's stdout.
    @param seconds (int): the time limit.
    @param address (str): the node's Bolt address, for the message.
    @param check (bool): raise StoreError when the command fails.
    @return (int): the exit status; raises StoreError with code store_not_started when the time limit passes, or
        when check is set and the command fails.
    """
    try:
        done = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.PIPE, timeout=seconds)
    except subprocess.TimeoutExpired:
        raise StoreError(
            f"`docker {args[1]}` did not finish within {seconds} seconds, so the HydraDB node for this project at "
            f"bolt://{address} did not start; check that Docker runs and can reach ghcr.io, then retry",
            code="store_not_started",
            field="store",
        ) from None
    if out is not subprocess.DEVNULL:
        out.write(done.stderr)
    if check and done.returncode:
        reason = " ".join(done.stderr.decode("utf-8", "replace").split()) or f"exit status {done.returncode}"
        raise StoreError(
            f"docker could not start the HydraDB node for this project at bolt://{address}: {reason}",
            code="store_not_started",
            field="store",
        )
    return done.returncode


def _process_exit(process: subprocess.Popen, port: int, log: str) -> str | None:
    """Why the graph-node the launch started stopped before it listened, or None while it runs.

    @param process (subprocess.Popen): the graph-node process.
    @param port (int): the node's Bolt port.
    @param log (str): the file that takes graph-node's output.
    @return (str | None): the store_not_started message, or None while the process runs.
    """
    status = process.poll()
    if status is None:
        return None
    return (
        f"graph-node exited with status {status} before the HydraDB node for this project listened at "
        f"bolt://127.0.0.1:{port}; see {log!r}"
    )


def _container_exit(docker: str, folder: str, port: int) -> str | None:
    """Why the node's container stopped before it listened, or None while it runs; docker run --rm removes it on exit.

    @param docker (str): the docker executable.
    @param folder (str): the project's HydraDB folder.
    @param port (int): the node's Bolt port.
    @return (str | None): the store_not_started message, or None while the container runs or docker does not answer.
    """
    name = _container_name(port)
    try:
        done = subprocess.run(
            [docker, "container", "inspect", "--format", "{{.State.Running}}", name],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=_INSPECT_SECONDS,
        )
    except subprocess.TimeoutExpired:
        return None
    if done.stdout.strip() == b"true":
        return None
    foreground = _command_line([part for part in start_command(folder, port) if part != "-d"])
    return (
        f"the docker container {name} exited before the HydraDB node for this project listened at "
        f"bolt://127.0.0.1:{port}, and docker removed it with its output; run it in the foreground to see why: "
        f"{foreground}"
    )


def _launch(folder: str, port: int, log: str) -> Callable[[], str | None] | None:
    """Start the project's node in the background with graph-node from PATH, else with Docker, and record it.

    @param folder (str): the project's HydraDB folder.
    @param port (int): the node's Bolt port.
    @param log (str): the file that takes the launcher's output.
    @return (Callable[[], str | None] | None): a check that returns why the started node stopped, or None while it
        runs; None when neither graph-node nor docker is on PATH. Raises StoreError when docker fails or times out.
    """
    address = f"127.0.0.1:{port}"
    env = {
        **_NODE_ENV,
        "LOCAL_PATH": os.path.join(folder, "store"),
        "GRAPH_DATA_CACHE_DIR": os.path.join(folder, "cache"),
        "GRAPH_AUTH_TOKEN_FILE": os.path.join(folder, "auth-token"),
        "GRAPH_TLS_CERTIFICATE": node_cert(folder),
        "GRAPH_TLS_PRIVATE_KEY": os.path.join(folder, _TLS, "node.key"),
        "GRAPH_BOLT_ADDR": address,
        "GRAPH_ADVERTISED_BOLT_ADDR": address,
        "GRAPH_HTTP_ADDR": "127.0.0.1:0",
        "GRAPH_ADMIN_ADDR": "127.0.0.1:0",
    }
    node, docker = on_path("graph-node"), on_path("docker")
    openssl = on_path("openssl")
    volume = _uses_volume(folder)
    if volume:
        if docker is None:
            raise StoreError(
                f"this project's HydraDB node keeps its store in the Docker volume {node_volume(folder)}, so it needs "
                f"docker on PATH to start at bolt://{address}; install Docker and retry",
                code="store_not_started",
                field="store",
            )
        node = None
    if node is not None and openssl is None and not os.path.exists(node_cert(folder)):
        if docker is None:
            raise StoreError(
                f"graph-node needs openssl on PATH to make the TLS certificate of this project's HydraDB node at "
                f"bolt://{address}; install OpenSSL, or Docker, and retry",
                code="store_not_started",
                field="store",
            )
        node = None
    if node is None and docker is None:
        return None
    write_stderr(
        f"selfgraph: starting this project's HydraDB node with {'graph-node' if node else 'docker'} at bolt://{address}"
    )
    gone: Callable[[], str | None] | None = None
    with open(log, "ab") as out:
        if node is not None:
            if openssl is not None and not os.path.exists(node_cert(folder)):
                _make_cert(folder, openssl)
            detach: dict[str, Any] = {"start_new_session": True}
            if sys.platform == "win32":
                detach = {"creationflags": subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP}
            started = subprocess.Popen(
                [node], env={**os.environ, **env}, stdin=subprocess.DEVNULL, stdout=out, stderr=out, **detach
            )
            _write_node(folder, port, pid=started.pid)
            gone = partial(_process_exit, started, port, log)
        elif docker is not None:
            if _docker([docker, "image", "inspect", IMAGE], subprocess.DEVNULL, _DOCKER_SECONDS, address, False):
                write_stderr("selfgraph: pulling HydraDB image (~180 MB), first run only")
                _docker([docker, "pull", IMAGE], out, _PULL_SECONDS, address)
            if volume:
                owner = f"{os.getuid()}:{os.getgid()}" if hasattr(os, "getuid") else _IMAGE_USER
                mount = f"type=volume,src={node_volume(folder)},dst=/vol"
                prepare = ["run", "--rm", "--user", "0:0", "--mount", mount, "--entrypoint", "sh", IMAGE]
                _docker([docker, *prepare, "-c", _VOLUME_SCRIPT, owner], out, _DOCKER_SECONDS, address)
            try:
                _docker([docker, *start_command(folder, port)[1:]], out, _DOCKER_SECONDS, address)
            except StoreError as exc:
                if _NAME_IN_USE not in str(exc):
                    raise
            _write_node(folder, port, container=_container_name(port))
            gone = partial(_container_exit, docker, folder, port)
    return gone


def _starting_up(exc: StoreError) -> bool:
    """Whether a write probe failure looks like a node still coming up rather than a real error.

    @param exc (StoreError): the failure the probe raised.
    @return (bool): True while the node plausibly still starts accepting writes.
    """
    if isinstance(exc, TransientError) or exc.code == "store_unreachable":
        return True
    texts = [str(exc).lower()]
    cause = exc.__cause__
    if cause is not None:
        texts.append(str(cause).lower())
        code = getattr(cause, "code", None)
        if code is not None:
            texts.append(str(code).lower())
    return any(marker in text for marker in _NOT_WRITABLE_MARKERS for text in texts)


def _not_listening(port: int, log: str) -> StoreError:
    """The error for a node that did not listen on its port in time.

    @param port (int): the node's Bolt port.
    @param log (str): the node's log file.
    @return (StoreError): the store_not_started error.
    """
    return StoreError(
        f"the HydraDB node for this project did not listen at bolt://127.0.0.1:{port} within {_START_SECONDS} "
        f"seconds; see {log!r}",
        code="store_not_started",
        field="store",
    )


def ensure_node(folder: str, port: int, start: bool = False) -> tuple[bool, int]:
    """Find the project's node listening on its port, else, when allowed, start it and wait until it listens.

    Under the project's node.lock it reads the port node.json records, which another process may have moved the
    node to, moves the node to the next free port, recorded in node.json, when another server holds its port, and
    deletes leftover write leases before it starts the node. Waiting for the lock and waiting for the started node
    to listen each have _START_SECONDS.

    @param folder (str): the project's HydraDB folder.
    @param port (int): the node's Bolt port.
    @param start (bool): start a missing node with graph-node or Docker, as the start_local setting (on by default)
        asks.
    @return (tuple[bool, int]): whether this call started the node, and the port the node listens on; raises
        StoreError with code store_not_started when no node can be found or started.
    """
    log = os.path.join(folder, "node.log")
    if not start:
        if _listening(port, folder):
            return False, port
        held = _take_lock(folder)
        if held is not None:
            try:
                if _listening(port, folder):
                    return False, port
                _clear_leases(folder)
            finally:
                _release_lock(folder, held)
        raise StoreError(
            f"no HydraDB node is running for this project at bolt://127.0.0.1:{port} and start_local is off; start it "
            f"with: {start_line(folder, port)}, or turn on {setting_hint('start_local')} to let SelfGraph start it "
            "with graph-node or docker",
            code="store_not_started",
            field="store",
        )
    if _answers(port, folder):
        return False, port
    deadline = time.monotonic() + _START_SECONDS
    held = _take_lock(folder)
    while held is None:
        port = _recorded_port(folder) or port
        if _answers(port, folder):
            return False, port
        if time.monotonic() >= deadline:
            raise _not_listening(port, log)
        time.sleep(_POLL_SECONDS)
        held = _take_lock(folder)
    kept = _keep_lock(folder, held)
    try:
        port = _recorded_port(folder) or port
        answer = _answers(port, folder)
        if answer:
            return False, port
        if answer is None:
            moved = _free_port(folder, port)
            if moved is None:
                raise _not_this_node(port)
            port = moved
        _clear_leases(folder)
        gone = _launch(folder, port, log)
        if gone is None:
            raise StoreError(
                f"no HydraDB node is running for this project at bolt://127.0.0.1:{port}, and neither graph-node nor "
                f"docker is on PATH to start one (the PATH this process started with, which an agent may set shorter "
                f"than your shell's); if one is installed, add its folder to that PATH, else install Docker "
                f"(https://docs.docker.com/get-docker/) and retry, or use a SQLite file instead: {STORE_SQLITE_HINT}",
                code="store_not_started",
                field="store",
            )
        deadline = time.monotonic() + _START_SECONDS
        while time.monotonic() < deadline:
            if _listening(port, folder):
                return True, port
            stopped = gone()
            if stopped is not None:
                raise StoreError(stopped, code="store_not_started", field="store")
            time.sleep(_POLL_SECONDS)
    finally:
        kept.set()
        _release_lock(folder, held)
    raise _not_listening(port, log)


class LocalHydraDBStore(HydraDBStore):
    def __init__(
        self,
        folder: str,
        *,
        database: str | None = None,
        tenant: str | None = None,
        sub_tenant: str | None = None,
        start: bool | str = False,
        setup: bool = True,
    ) -> None:
        """A HydraDB store on this project's local node, which initialize finds, or starts when allowed.

        @param folder (str): the project's HydraDB folder, holding the token and the node's data.
        @param database (str | None): the database, default "default".
        @param tenant (str | None): the HydraDB tenant that scopes the database, or None for none.
        @param sub_tenant (str | None): the sub-tenant within the tenant, or None for none.
        @param start (bool | str): start a missing node with graph-node or Docker, or "volume" to start it with
            Docker and keep a new store in a Docker volume.
        @param setup (bool): create the folder's missing parts; False only reads a folder that has its token.
        """
        self.folder, self.start = folder, bool(start)
        self._database_options: dict[str, Any] = {"database": database, "tenant": tenant, "sub_tenant": sub_tenant}
        if setup or not os.path.exists(os.path.join(folder, "auth-token")):
            node_token(folder)
        if start == "volume":
            _choose_volume(folder)
        self._connect(node_port(folder))

    def _connect(self, port: int) -> None:
        """Point the store at this project's node on a port, trusting only the project's TLS certificate.

        @param port (int): the node's Bolt port.
        @return (None): nothing.
        """
        from neo4j import TrustCustomCAs

        self.port = port
        super().__init__(
            f"bolt://127.0.0.1:{port}",
            auth=_read_token(self.folder),
            **self._database_options,
            encrypted=True,
            trusted_certificates=TrustCustomCAs(node_cert(self.folder)),
        )

    def _log_help(self) -> str:
        """Name the node's log and the docker command that shows a container's log, for the read timeout message.

        @return (str): the text.
        """
        return (
            f" (this project's node logs to {os.path.join(self.folder, 'node.log')!r}, and a node SelfGraph started "
            f"with docker shows its log with: docker logs {_container_name(self.port)})"
        )

    def _rejected(self, exc: BaseException) -> StoreError:
        """The error for a node on this project's port that rejects its token, naming the node SelfGraph started.

        @param exc (BaseException): the store_auth_failed error the node raised.
        @return (StoreError): the store_not_started error to raise in its place.
        """
        pid = _recorded_int(self.folder, "pid") if _recorded_int(self.folder, "port") == self.port else None
        node = (
            f"a node SelfGraph started for this project is the graph-node process with pid {pid}"
            if pid
            else f"a node SelfGraph started with docker is the container {_container_name(self.port)}"
        )
        return StoreError(
            f"the node at bolt://127.0.0.1:{self.port} rejected this project's token, so another project's "
            f"HydraDB node or another Bolt service holds port {self.port}; stop it ({node}), then start this "
            f"project's node with: {start_line(self.folder, self.port)}",
            code="store_not_started",
            field="store",
        )

    async def initialize(self) -> None:
        """Find or start the project's node, check it as HydraDBStore does, and wait until it accepts writes.

        @return (None): nothing; raises StoreError when no node is found or started, another node holds the port,
            or the node does not accept writes within _START_SECONDS.
        """
        started, port = await asyncio.to_thread(ensure_node, self.folder, self.port, self.start)
        if port != self.port:
            await self._driver.close()
            self._connect(port)
        uri, log = f"bolt://127.0.0.1:{self.port}", os.path.join(self.folder, "node.log")
        deadline = time.monotonic() + _START_SECONDS
        wait_for_writes = started or self.start
        initialized = False
        while True:
            try:
                if not initialized:
                    await super().initialize()
                    initialized = True
                if not wait_for_writes:
                    return
                await self._probe_write()
                return
            except StoreError as exc:
                if exc.code == "store_auth_failed":
                    raise self._rejected(exc) from exc
                if initialized and _LEFTOVER_LEASE in str(exc).lower():
                    raise StoreError(
                        f"the HydraDB node for this project at {uri} answers but fails every write with an internal "
                        f"error; {log!r} names the cause, most often a write lease that a node stopped without a clean "
                        f"shutdown left in {_store_place(self.folder)}; for that, stop the node (a node "
                        f"SelfGraph started with docker stops with: docker stop selfgraph-hydradb-{self.port}), and "
                        f"SelfGraph deletes the lease and starts it again on the next call",
                        code="store_not_started",
                        field="store",
                    ) from exc
                if not wait_for_writes or not _starting_up(exc):
                    raise
                if time.monotonic() >= deadline:
                    if NO_REPLY in str(exc):
                        raise
                    raise StoreError(
                        f"the HydraDB node for this project at {uri} did not accept writes within "
                        f"{_START_SECONDS} seconds; see {log!r}",
                        code="store_not_started",
                        field="store",
                    ) from exc
                await asyncio.sleep(_POLL_SECONDS)

    async def _wait_for_start(self, exc: StoreError, since: float) -> None:
        """Wait before retrying a lease failure while the node recovers, up to _START_SECONDS from the first failure.

        @param exc (StoreError): the lease failure.
        @param since (float): the event loop time of this write's first lease failure.
        @return (None): nothing; raises exc when the node is not starting or sent no reply, or a retryable
            TransientError once the node has not taken the lease for _START_SECONDS.
        """
        if NO_REPLY in str(exc) or not _starting_up(exc):
            raise exc
        if asyncio.get_running_loop().time() - since >= _START_SECONDS:
            raise TransientError(
                f"the local HydraDB node for this project at bolt://127.0.0.1:{self.port} is still recovering after "
                f"an unclean stop and did not accept its write lease within {_START_SECONDS} seconds; retry the write",
                code="connection_lost",
            ) from exc
        await asyncio.sleep(_POLL_SECONDS)
