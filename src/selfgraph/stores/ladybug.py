from __future__ import annotations

import os
from types import ModuleType
from typing import TYPE_CHECKING, Any

from ..errors import StoreError, escape_controls
from .kuzu import _WS_RUN, KuzuStore, _locked_error

if TYPE_CHECKING:
    import kuzu


try:
    import fcntl
except ImportError:  # pragma: no cover
    fcntl = None

__all__ = ["LadybugStore"]

_NO_JSON = (
    "LadybugStore could not install the LadybugDB json extension, which LadybugDB downloads once per release on "
    "first use"
)
_ONLINE = "open the store once with network access, then it works offline"
_WRITTEN = (
    "LadybugDB query failed: another process wrote this LadybugDB database after this process opened it read-only; "
    "close every store on it and open it again"
)


def _file_stamp(path: str) -> tuple[object, ...]:
    """Fingerprint a database file and its write-ahead log, which change whenever another process writes.

    @param path (str): the database file.
    @return (tuple[object, ...]): the inode, size and modification time of each file, None for a missing one.
    """
    stamp: list[object] = []
    for name in (path, path + ".wal"):
        try:
            st = os.stat(name)
        except FileNotFoundError:
            stamp.append(None)
        else:
            stamp.append((st.st_ino, st.st_size, st.st_mtime_ns))
    return tuple(stamp)


class _ReadOnlyFile:
    def __init__(self, path: str) -> None:
        """Fingerprint a database file before it opens, so a write made while it opens is caught too.

        @param path (str): the database file.
        @return (None): nothing.
        """
        self._path = path
        self._file: Any = None
        self._stamp = _file_stamp(path)

    def lock(self) -> _ReadOnlyFile:
        """Hold a shared lock on the file where the OS has one, which makes a LadybugDB writer elsewhere fail to open.

        @return (_ReadOnlyFile): this guard; raises StoreError with code store_locked when another process writes it.
        """
        if fcntl is not None and os.path.exists(self._path):
            self._file = open(self._path, "rb")  # noqa: SIM115
            try:
                fcntl.lockf(self._file, fcntl.LOCK_SH | fcntl.LOCK_NB)
            except OSError as exc:
                self._file.close()
                raise _locked_error(f"could not open LadybugDB database {self._path!r}", "LadybugDB") from exc
        self.check()
        return self

    def check(self) -> None:
        """Refuse to read once another process wrote the file, since a read-only database keeps its old page map.

        @return (None): nothing; raises StoreError with code store_locked when the file changed.
        """
        if _file_stamp(self._path) != self._stamp:
            raise StoreError(_WRITTEN, code="store_locked")

    def close(self) -> None:
        """Release the shared lock.

        @return (None): nothing.
        """
        if self._file is not None:
            self._file.close()


class LadybugStore(KuzuStore):
    engine = "LadybugDB"
    package = "ladybug"
    extra = "ladybug"
    minimum = (0, 23, 1)
    python = (3, 11)
    checkpoints_safely = True

    def __init__(self, path: str = "selfgraph_ladybug", *, busy_timeout: float = 0, **db_kwargs: object) -> None:
        """Open a LadybugDB store on a path, sharing one cached database per path in this process.

        @param path (str): the database file.
        @param busy_timeout (float): seconds to wait for another process to close the file, as KuzuStore takes it.
        @param db_kwargs (object): ladybug.Database options, applied when this process first opens the path;
            a second store on the path must not pass different values.
        @return (None): nothing.
        """
        super().__init__(path, busy_timeout=busy_timeout, **db_kwargs)

    def _load_extensions(self, kuzu: ModuleType, db: kuzu.Database) -> None:
        """Load the json extension the store's queries need, installing it first when this release has not yet.

        @param kuzu (ModuleType): the loaded ladybug package.
        @param db (kuzu.Database): the database.
        @return (None): nothing; raises StoreError with code missing_package when the install fails.
        """
        conn = kuzu.Connection(db)
        try:
            try:
                conn.execute("LOAD json")
            except RuntimeError:
                try:
                    conn.execute("INSTALL json")
                    conn.execute("LOAD json")
                except RuntimeError as exc:
                    detail = _WS_RUN.sub(" ", escape_controls(str(exc))).strip()
                    raise StoreError(f"{_NO_JSON}: {detail}; {_ONLINE}", code="missing_package") from exc
        finally:
            conn.close()

    def _hold(self, path: str) -> _ReadOnlyFile | None:
        """Start guarding a database file about to open, since LadybugDB takes no lock for a read-only open.

        @param path (str): the database path, or "" or ":memory:" in memory.
        @return (_ReadOnlyFile | None): the guard, or None in memory.
        """
        return None if path in ("", ":memory:") else _ReadOnlyFile(path)
