from __future__ import annotations

import asyncio
import os
import re
import signal
import stat
import subprocess
from collections.abc import AsyncIterator
from contextlib import AsyncExitStack, asynccontextmanager, suppress
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import unquote, urlsplit

from ..errors import ValidationError
from ._files import MAX_ROOTS

__all__ = ["GIT_TIMEOUT", "remote_name", "checked_source", "prepared_roots"]

_SCHEME = re.compile(r"^(?:https?|ssh|git)://", re.IGNORECASE)
_HARDENING = [
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "log.showSignature=false",
    "-c",
    "init.templateDir=",
]
_LOW_SPEED = ["-c", "http.lowSpeedLimit=1000", "-c", "http.lowSpeedTime=60"]
GIT_TIMEOUT = 300.0


def _git_env() -> dict[str, str]:
    """Build a git environment that ignores external config and transport rewrites.

    @return (dict[str, str]): the process environment with system and global config disabled.
    """
    return {**os.environ, "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_TERMINAL_PROMPT": "0"}


def _kill_tree(process: subprocess.Popen[bytes]) -> None:
    """Kill a git process and every helper it started, using taskkill on Windows where killing the parent leaves them.

    @param process (subprocess.Popen[bytes]): the git process that outlived its timeout.
    """
    if hasattr(os, "killpg"):
        with suppress(ProcessLookupError):
            os.killpg(process.pid, signal.SIGKILL)
        return
    with suppress(OSError):
        subprocess.run(
            ["taskkill", "/PID", str(process.pid), "/T", "/F"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
    with suppress(OSError):
        process.kill()


def _run_git(args: list[str], timeout: float) -> None:
    """Run one git command with no terminal, killing it and every helper it started when it outlives the timeout.

    @param args (list[str]): the git arguments.
    @param timeout (float): the seconds git may run.
    """
    with subprocess.Popen(
        ["git", *args],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        env=_git_env(),
        start_new_session=True,
    ) as process:
        try:
            code = process.wait(timeout)
        except subprocess.TimeoutExpired:
            _kill_tree(process)
            process.wait()
            raise
    if code:
        raise subprocess.CalledProcessError(code, args)


def _inside(path: str, base: str) -> bool:
    """Report whether a real path is the working directory or sits under it.

    @param path (str): a real path.
    @param base (str): the real working directory.
    @return (bool): True when path is base or a descendant of base.
    """
    return path == base or path.startswith(base.rstrip(os.sep) + os.sep)


def _local_git_dir(source: str) -> str:
    """Resolve the git directory a fetch from a local repository directory would use.

    @param source (str): the real path of a local repository directory.
    @return (str): the real git directory, following a .git gitfile or symlink.
    """
    marker = os.path.join(source, ".git")
    try:
        info = os.lstat(marker)
    except OSError:
        return source
    if stat.S_ISREG(info.st_mode):
        text = Path(marker).read_text(encoding="utf-8", errors="strict").rstrip("\r\n")
        if text.startswith("gitdir: "):
            target = text[len("gitdir: ") :]
            if not os.path.isabs(target):
                target = os.path.join(source, target)
            return os.path.realpath(target, strict=True)
    return os.path.realpath(marker, strict=True)


def _common_dir(git_dir: str) -> str:
    """Resolve the common directory a git directory shares objects and refs with.

    @param git_dir (str): the real git directory.
    @return (str): the real directory its commondir file names, or git_dir when it has none.
    """
    marker = os.path.join(git_dir, "commondir")
    if not os.path.lexists(marker):
        return git_dir
    target = Path(marker).read_text(encoding="utf-8", errors="strict").rstrip("\r\n")
    return os.path.realpath(os.path.join(git_dir, target), strict=True)


def _objects_inside(objects: str, base: str) -> bool:
    """Report whether every object git can read from an objects directory is under the working directory.

    This follows each link in the directory and each line of its info/alternates file, which names another objects
    directory to read from. Git resolves ".." in a line before it follows links. A quoted line counts as outside.

    @param objects (str): the objects directory.
    @param base (str): the real working directory.
    @return (bool): True when none of them leads outside base.
    """
    pending = [objects]
    seen: set[str] = set()
    while pending:
        path = os.path.realpath(pending.pop(), strict=True)
        if not _inside(path, base):
            return False
        if path in seen or not os.path.isdir(path):
            continue
        seen.add(path)
        with os.scandir(path) as entries:
            pending += [entry.path for entry in entries if entry.is_symlink() or entry.is_dir()]
        try:
            alternates = os.path.realpath(os.path.join(path, "info", "alternates"), strict=True)
        except (FileNotFoundError, NotADirectoryError):
            continue
        if not _inside(alternates, base):
            return False
        if os.path.isfile(alternates):
            for line in Path(alternates).read_bytes().decode("utf-8").split("\n"):
                if line.startswith('"'):
                    return False
                if line and not line.startswith("#"):
                    pending.append(os.path.normpath(os.path.join(path, line)))
    return True


def _file_url_path(path: str, windows: bool | None = None) -> str:
    """Convert a file URL pathname to a local path, decoding percent escapes first.

    @param path (str): the still-encoded pathname from the URL.
    @param windows (bool | None): apply the Windows drive-letter rule, or None for the platform rule.
    @return (str): the local path.
    """
    if windows is None:
        windows = os.name == "nt"
    decoded = unquote(path, encoding="utf-8", errors="strict")
    if not windows:
        return decoded
    match = re.match(r"^/([A-Za-z])[:|](?=/|$)", decoded)
    if not match:
        raise ValueError("windows file URL path has no drive letter")
    return match.group(1) + ":" + decoded[3:].replace("/", "\\")


def checked_source(root: str) -> str:
    """Resolve local repository URLs before any fetch.

    @param root (str): a source URL or path.
    @return (str): a checked canonical URL or the unchanged remote URL or local path.
    """
    if not isinstance(root, str) or not root.lower().startswith("file:"):
        return root
    try:
        url = urlsplit(root)
        if url.netloc not in ("", "localhost") or url.query or url.fragment:
            raise ValueError()
        source = os.path.realpath(_file_url_path(url.path), strict=True)
        base = os.path.realpath(os.getcwd())
        if not url.path or (source != base and not _inside(source, base)):
            raise ValueError()
        git_dir = _local_git_dir(source)
        common = _common_dir(git_dir)
        if not _inside(git_dir, base) or not _inside(common, base):
            raise ValueError()
        objects = os.path.join(common, "objects")
        if os.path.lexists(objects) and not _objects_inside(objects, base):
            raise ValueError()
        return Path(source).as_uri()
    except (OSError, ValueError):
        raise ValidationError(
            "local code repository must resolve inside the working directory", field="roots"
        ) from None


def remote_name(root: str) -> str | None:
    """Recognize a git URL and derive its repository name.

    @param root (str): a root.
    @return (str | None): its name or None for a local path.
    """
    if not isinstance(root, str):
        return None
    if root.lower().startswith("file:"):
        path = urlsplit(root).path
    elif _SCHEME.match(root):
        path = re.split(r"[?#]", root.split("://", 1)[1].partition("/")[2])[0]
    elif re.match(r"^[^/\s:]+@[^/\s:]+:.+", root):
        path = root.split(":", 1)[1]
    else:
        return None
    name = path.rstrip("/").rsplit("/", 1)[-1].removesuffix(".git")
    if not name or name in (".", "..") or "\\" in name:
        raise ValidationError("remote code root must name a repository", field="roots")
    return name


@asynccontextmanager
async def prepared_roots(
    roots: list[str], ref: str | None, timeout: float = GIT_TIMEOUT
) -> AsyncIterator[tuple[list[str], dict[str, str]]]:
    """Fetch remote roots for one run and always remove them.

    @param roots (list[str]): local paths or git URLs.
    @param ref (str | None): a branch, tag or commit.
    @param timeout (float): the seconds each git command may run.
    @return (AsyncIterator): checkout paths and their stable names.
    """
    if not roots or len(roots) > MAX_ROOTS:
        raise ValidationError(f"code index takes between 1 and {MAX_ROOTS} root directories, got {len(roots)}")
    if ref is not None and (not isinstance(ref, str) or not ref or ref.startswith("-") or "\x00" in ref):
        raise ValidationError("ref must be a non-empty git ref that does not start with '-'", field="ref")
    names = [remote_name(root) for root in roots]
    if ref is not None and not any(names):
        raise ValidationError("ref requires a remote code root", field="ref")
    async with AsyncExitStack() as stack:
        paths = list(roots)
        remote: dict[str, str] = {}
        for index, name in enumerate(names):
            if name is None:
                continue
            temp = stack.enter_context(TemporaryDirectory(prefix="selfgraph-code-", ignore_cleanup_errors=True))
            path = os.path.join(temp, name)
            transport = (
                ["-c", "protocol.file.allow=always"]
                if roots[index].lower().startswith("file:")
                else ["-c", "protocol.file.allow=never", "-c", "protocol.ext.allow=never"]
            )
            try:
                for opts, args in (
                    (_HARDENING, ["init", "--quiet", path]),
                    (
                        _HARDENING + transport + _LOW_SPEED,
                        ["-C", path, "fetch", "--quiet", "--depth", "1", "--", roots[index], ref or "HEAD"],
                    ),
                    (_HARDENING, ["-C", path, "checkout", "--quiet", "--detach", "FETCH_HEAD"]),
                ):
                    await asyncio.to_thread(_run_git, [*opts, *args], timeout)
            except subprocess.TimeoutExpired:
                raise ValidationError(
                    f"cannot fetch remote code root: git did not finish within {timeout:g} seconds; check that the "
                    "host is reachable and serves the repository",
                    field="roots",
                ) from None
            except (OSError, subprocess.CalledProcessError):
                raise ValidationError(
                    "cannot fetch remote code root; install git and check the repository, ref, and git access",
                    field="roots",
                ) from None
            paths[index] = os.path.realpath(path)
            remote[paths[index]] = name
        yield paths, remote
