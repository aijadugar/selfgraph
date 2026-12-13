from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import os
import secrets
import shlex
import shutil
import socket
import subprocess
import time

from ..errors import StoreError, setting_hint
from .hydradb import HydraDBStore

__all__ = ["LocalHydraDBStore", "node_port", "node_token"]

IMAGE = "ghcr.io/hydra-db/hydradb:0.5.0"
_START_SECONDS = 60
_LOCK_SECONDS = _START_SECONDS + 10
_NAME_IN_USE = "is already in use"
_HANDSHAKE = bytes.fromhex("6060b01700000405000000040000000000000000")
_NODE_ENV = {
    "CLOUD_PROVIDER": "local",
    "GRAPH_ALLOW_PLAINTEXT": "true",
    "GRAPH_NODE_LOG": "warn",
    "RUST_MIN_STACK": "33554432",
}


def node_port(folder: str) -> int:
    """The Bolt port of a project's local HydraDB node, derived from its folder so both SDKs find the same node.

    @param folder (str): the project's HydraDB folder.
    @return (int): a port from 21000 to 29999.
    """
    return 21000 + int(hashlib.sha256(folder.encode("utf-8", "surrogateescape")).hexdigest()[:8], 16) % 9000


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
    with open(path, encoding="utf-8") as token:
        return token.read().strip()


def start_command(folder: str, port: int) -> list[str]:
    """The Docker command that starts the project's node with its data and token in the project's folder.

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
    }
    flags = [part for key, value in env.items() for part in ("-e", f"{key}={value}")]
    mount = 'type=bind,"src={}",dst=/data'.format(folder.replace('"', '""'))
    ports = ["-p", f"127.0.0.1:{port}:7687", "--mount", mount]
    return ["docker", "run", "-d", "--rm", "--name", f"selfgraph-hydradb-{port}", *user, *ports, *flags, IMAGE]


def start_line(folder: str, port: int) -> str:
    """The Docker command that starts the project's node, quoted for a POSIX shell.

    @param folder (str): the project's HydraDB folder.
    @param port (int): the node's Bolt port.
    @return (str): the command line.
    """
    return " ".join(shlex.quote(part) for part in start_command(folder, port))


def _listening(port: int) -> bool:
    """Whether a Bolt server answers a handshake on the port, which a container's port proxy alone does not.

    @param port (int): the port on 127.0.0.1.
    @return (bool): True once the server replies with its Bolt version.
    """
    with contextlib.suppress(OSError), socket.create_connection(("127.0.0.1", port), timeout=1) as bolt:
        bolt.sendall(_HANDSHAKE)
        return len(bolt.recv(4)) == 4
    return False


def _claim(path: str) -> bool:
    """Create a lock file holding this process's pid and the time, unless another process holds it.

    @param path (str): the lock file.
    @return (bool): False when the file already exists.
    """
    try:
        opened = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        return False
    with os.fdopen(opened, "w", encoding="utf-8") as lock:
        lock.write(json.dumps({"pid": os.getpid(), "at": int(time.time())}, separators=(",", ":")))
    return True


def _stale_lock(path: str) -> bool:
    """Whether the holder of a start lock is gone: the lock is past its age limit, or on POSIX its pid is dead.

    @param path (str): the lock file.
    @return (bool): True when the lock may be taken over.
    """
    try:
        with open(path, encoding="utf-8") as held:
            lock = json.load(held)
        at, pid = int(lock["at"]), int(lock["pid"])
    except (OSError, ValueError, KeyError, TypeError):
        return True
    if time.time() - at > _LOCK_SECONDS:
        return True
    if os.name != "posix":
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    except OSError:
        return False
    return False


def _take_lock(folder: str) -> bool:
    """Take the project's start lock, taking over a lock whose holder is gone.

    @param folder (str): the project's HydraDB folder.
    @return (bool): True when this process holds the lock.
    """
    path = os.path.join(folder, "node.lock")
    if _claim(path):
        return True
    if not _stale_lock(path):
        return False
    with contextlib.suppress(OSError):
        os.remove(path)
    return _claim(path)


def _launch(folder: str, port: int, log: str) -> bool:
    """Start the project's node in the background with graph-node from PATH, else with Docker.

    @param folder (str): the project's HydraDB folder.
    @param port (int): the node's Bolt port.
    @param log (str): the file that takes the launcher's output.
    @return (bool): False when neither graph-node nor docker is on PATH; raises StoreError when docker run fails.
    """
    address = f"127.0.0.1:{port}"
    env = {
        **_NODE_ENV,
        "LOCAL_PATH": os.path.join(folder, "store"),
        "GRAPH_DATA_CACHE_DIR": os.path.join(folder, "cache"),
        "GRAPH_AUTH_TOKEN_FILE": os.path.join(folder, "auth-token"),
        "GRAPH_BOLT_ADDR": address,
        "GRAPH_ADVERTISED_BOLT_ADDR": address,
        "GRAPH_HTTP_ADDR": "127.0.0.1:0",
        "GRAPH_ADMIN_ADDR": "127.0.0.1:0",
    }
    node, docker = shutil.which("graph-node"), shutil.which("docker")
    if node is None and docker is None:
        return False
    with open(log, "ab") as out:
        if node is not None:
            subprocess.Popen(
                [node],
                env={**os.environ, **env},
                stdin=subprocess.DEVNULL,
                stdout=out,
                stderr=out,
                start_new_session=True,
            )
        elif docker is not None:
            run = [docker, *start_command(folder, port)[1:]]
            done = subprocess.run(run, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.PIPE)
            out.write(done.stderr)
            reason = " ".join(done.stderr.decode("utf-8", "replace").split()) or f"exit status {done.returncode}"
            if done.returncode and _NAME_IN_USE not in reason:
                raise StoreError(
                    f"docker could not start the HydraDB node for this project at bolt://{address}: {reason}",
                    code="store_not_started",
                    field="store",
                )
    return True


def ensure_node(folder: str, port: int, start: bool = False) -> None:
    """Find the project's node listening on its port, else, when allowed, start it and wait until it listens.

    @param folder (str): the project's HydraDB folder.
    @param port (int): the node's Bolt port.
    @param start (bool): start a missing node with graph-node or Docker, as the start_local setting asks.
    @return (None): nothing; raises StoreError with code store_not_started when no node can be found or started.
    """
    if _listening(port):
        return
    uri, log = f"bolt://127.0.0.1:{port}", os.path.join(folder, "node.log")
    command = start_line(folder, port)
    if not start:
        raise StoreError(
            f"no HydraDB node is running for this project at {uri}; start it with: {command}, or pass "
            f"{setting_hint('start_local')} to let SelfGraph start it with graph-node or docker",
            code="store_not_started",
            field="store",
        )
    deadline = time.monotonic() + _START_SECONDS
    held = _take_lock(folder)
    while not held and not _listening(port) and time.monotonic() < deadline:
        time.sleep(0.25)
        held = _take_lock(folder)
    if held:
        try:
            if _listening(port):
                return
            if not _launch(folder, port, log):
                raise StoreError(
                    f"no HydraDB node is running for this project at {uri}, and neither graph-node nor docker is on "
                    f"PATH to start one; start it with: {command}",
                    code="store_not_started",
                    field="store",
                )
            while time.monotonic() < deadline:
                if _listening(port):
                    return
                time.sleep(0.25)
        finally:
            os.remove(os.path.join(folder, "node.lock"))
    if _listening(port):
        return
    raise StoreError(
        f"the HydraDB node for this project did not listen at {uri} within {_START_SECONDS} seconds; see {log!r}",
        code="store_not_started",
        field="store",
    )


class LocalHydraDBStore(HydraDBStore):
    def __init__(self, folder: str, *, database: str | None = None, start: bool = False) -> None:
        """A HydraDB store on this project's local node, which initialize finds, or starts when allowed.

        @param folder (str): the project's HydraDB folder, holding the token and the node's data.
        @param database (str | None): the database, default "default".
        @param start (bool): start a missing node with graph-node or Docker.
        """
        self.folder, self.port, self.start = folder, node_port(folder), start
        super().__init__(f"bolt://127.0.0.1:{self.port}", auth=node_token(folder), database=database)

    async def initialize(self) -> None:
        """Find or start the project's node, check it as HydraDBStore does, and report a node that rejects the token.

        @return (None): nothing; raises StoreError when no node is found or started, or another node holds the port.
        """
        await asyncio.to_thread(ensure_node, self.folder, self.port, self.start)
        try:
            await super().initialize()
        except StoreError as exc:
            if exc.code != "store_auth_failed":
                raise
            raise StoreError(
                f"the node at bolt://127.0.0.1:{self.port} rejected this project's token, so another project's "
                f"HydraDB node or another Bolt service holds port {self.port}; stop it (a node SelfGraph started "
                f"with docker is the container selfgraph-hydradb-{self.port}), then start this project's node "
                f"with: {start_line(self.folder, self.port)}",
                code="store_not_started",
                field="store",
            ) from exc
