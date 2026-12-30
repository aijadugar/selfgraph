from __future__ import annotations

import os
import re
import stat
import sys
from collections.abc import Callable, Collection, Mapping
from dataclasses import dataclass, field
from typing import Any

from .._ops import _require_int
from ..errors import ValidationError, mask_uri
from ..ids import normalize_source_text, type_name
from ..models import CodeLimits, CodeNotice, CodeSkip, check_options
from ._ignore import Rule, ignored, parse_rules
from ._languages import DATA, language_for
from ._model import SourceFile
from ._projects import CONFIG_FILES, extended, names_code

__all__ = [
    "MAX_ROOTS",
    "SKIPPED_NAMES",
    "SKIPPED_RULES",
    "IGNORE_FILES",
    "Walk",
    "check_roots",
    "check_limits",
    "ignore_rules",
    "is_directory",
    "is_link",
    "outer_rules",
    "walk",
]

MAX_ROOTS = 8
SKIPPED_NAMES = frozenset(
    {
        ".git",
        ".hg",
        ".svn",
        "node_modules",
        "vendor",
        "dist",
        "build",
        "coverage",
        ".next",
        ".nuxt",
        ".cache",
        ".venv",
        "venv",
        "target",
        "release",
        ".turbo",
        "__pycache__",
    }
)
IGNORE_FILES = (".gitignore", ".selfgraphignore")
SKIPPED_RULES = parse_rules("\n".join(SKIPPED_NAMES), "")
_GENERATED = re.compile(r"(?:\.min\.[cm]?js|\.d\.[cm]?ts|\.generated\.[jt]sx?)$", re.IGNORECASE)
_CONFLICT = (re.compile(r"^<{7}(?: |$)", re.M), re.compile(r"^={7}$", re.M), re.compile(r"^>{7}(?: |$)", re.M))
_IGNORE_FILE_BYTES = 65_536
_GIT_CONFIG_BYTES = 4 << 20
_CONFIG_BYTES = 262_144
_LIMIT_KEYS = tuple(CodeLimits.model_fields)


@dataclass
class Walk:
    files: list[SourceFile] = field(default_factory=list)
    skipped: list[CodeSkip] = field(default_factory=list)
    notices: list[CodeNotice] = field(default_factory=list)
    rules: list[Rule] = field(default_factory=list)
    ignored: int = 0
    entries: int = 0
    bytes: int = 0
    context: int = 0
    context_bytes: int = 0
    configs: list[dict[str, str]] = field(default_factory=list)


def check_roots(roots: list[str]) -> tuple[list[str], list[str]]:
    """Validate the roots of one code graph and return their real paths and the prefix of each root's paths.

    @param roots (list[str]): one to eight directories.
    @return (tuple[list[str], list[str]]): the real paths, and per root the prefix its source ids take: "" for a
        single root, else the root's directory name. Raises ValidationError for a missing, linked, overlapping, or
        duplicate root.
    """
    if not roots or len(roots) > MAX_ROOTS:
        raise ValidationError(f"code index takes between 1 and {MAX_ROOTS} root directories, got {len(roots)}")
    real: list[str] = []
    for root in roots:
        if not isinstance(root, str) or not root:
            raise ValidationError("each code root must be a non-empty path")
        try:
            info = os.lstat(root)
        except OSError:
            raise ValidationError(f"code root {mask_uri(root)!r} does not exist") from None
        if is_link(info) or not stat.S_ISDIR(info.st_mode):
            raise ValidationError(f"code root {mask_uri(root)!r} must be a directory, not a file or a symbolic link")
        real.append(os.path.realpath(root))
    for i, a in enumerate(real):
        for j, b in enumerate(real):
            if i != j and (a == b or a.startswith(b.rstrip(os.sep) + os.sep)):
                raise ValidationError(f"code roots must not overlap: {mask_uri(roots[i])!r} and {mask_uri(roots[j])!r}")
    names = [os.path.basename(path) for path in real]
    if len(real) > 1 and len(set(names)) < len(names):
        raise ValidationError("code roots must have different directory names, since each one prefixes its paths")
    return real, [name + "/" if len(real) > 1 else "" for name in names]


def check_limits(value: CodeLimits | Mapping[str, Any] | None) -> CodeLimits:
    """Validate code index bounds, filling the ones not given with their defaults.

    @param value (CodeLimits | Mapping[str, Any] | None): the bounds to change, or None for the defaults.
    @return (CodeLimits): the bounds; raises ValidationError for an unknown name or a value that is not a positive
        integer.
    """
    if value is None:
        return CodeLimits()
    if isinstance(value, CodeLimits):
        value = value.model_dump()
    if not isinstance(value, Mapping):
        raise ValidationError(f"limits must be a mapping of limit name to count, got {type_name(value)}")
    check_options("code.index limits", value.keys(), _LIMIT_KEYS)
    counts: dict[str, int] = {}
    for key, count in value.items():
        _require_int(f"limits.{key}", count)
        counts[key] = int(count)
        if counts[key] < 1:
            raise ValidationError(f"limits.{key} must be at least 1, got {counts[key]}")
    return CodeLimits(**counts)


def is_link(info: os.stat_result) -> bool:
    """Tell whether an lstat result is a symbolic link or a Windows directory junction, which Node reports as a link.

    @param info (os.stat_result): the entry's lstat result.
    @return (bool): True for a symbolic link or a junction.
    """
    junction = getattr(stat, "IO_REPARSE_TAG_MOUNT_POINT", None)
    return stat.S_ISLNK(info.st_mode) or (junction is not None and getattr(info, "st_reparse_tag", None) == junction)


def is_directory(entry: os.DirEntry[str]) -> bool:
    """Tell whether a directory entry is a directory itself, not a link or a junction to one.

    @param entry (os.DirEntry[str]): the entry.
    @return (bool): True for a directory that is neither a link nor a junction.
    """
    try:
        return entry.is_dir(follow_symlinks=False) and not is_link(entry.stat(follow_symlinks=False))
    except OSError:
        return False


def _opened_path(fd: int) -> str:
    """Get the path of an open descriptor without reopening its original pathname.

    @param fd (int): an open file descriptor.
    @return (str): its current filesystem path; raises OSError when verification fails.
    """
    if sys.platform == "darwin":
        import fcntl

        return os.fsdecode(fcntl.fcntl(fd, 50, bytes(1024)).split(b"\0", 1)[0])
    if os.name == "nt":
        import ctypes
        import msvcrt
        from ctypes import wintypes

        resolve = ctypes.WinDLL("kernel32", use_last_error=True).GetFinalPathNameByHandleW
        resolve.argtypes = [wintypes.HANDLE, wintypes.LPWSTR, wintypes.DWORD, wintypes.DWORD]
        resolve.restype = wintypes.DWORD
        buffer = ctypes.create_unicode_buffer(32768)
        length = resolve(msvcrt.get_osfhandle(fd), buffer, len(buffer), 0)
        if length == 0 or length >= len(buffer):
            raise OSError("cannot resolve the open file")
        path = buffer.value
        if path.startswith("\\\\?\\UNC\\"):
            return "\\\\" + path[8:]
        return path.removeprefix("\\\\?\\")
    return os.path.realpath(f"/proc/self/fd/{fd}", strict=True)


def _read(path: str, limit: int, base: str | None = None) -> bytes | None:
    """Read a regular file without following a link or waiting on a pipe, or None when it is larger than the limit.

    @param path (str): the file path.
    @param limit (int): the most bytes to read.
    @param base (str | None): the real path of the directory the opened file must be in, or None for any.
    @return (bytes | None): the content, or None when the file holds more than limit bytes.
    """
    flags = (getattr(os, name, 0) for name in ("O_NONBLOCK", "O_NOFOLLOW", "O_BINARY"))
    fd = os.open(path, os.O_RDONLY | sum(flags))
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise OSError("not a regular file")
        if base is not None and not _opened_path(fd).startswith(base.rstrip(os.sep) + os.sep):
            raise OSError("outside the directory")
        if info.st_size > limit:
            return None
        chunks: list[bytes] = []
        size = 0
        while size <= limit:
            chunk = os.read(fd, limit + 1 - size)
            if not chunk:
                break
            chunks.append(chunk)
            size += len(chunk)
        return None if size > limit else b"".join(chunks)
    finally:
        os.close(fd)


def ignore_rules(directory: str, rel: str, names: Collection[str]) -> tuple[list[Rule], list[str]]:
    """Read the .gitignore and .selfgraphignore files a directory holds into rules, naming each one that cannot be read.

    @param directory (str): the directory path.
    @param rel (str): the directory's path relative to the root, "" for the root.
    @param names (Collection[str]): the names in the directory.
    @return (tuple[list[Rule], list[str]]): the rules in file order, and the ignore files that could not be read.
    """
    rules: list[Rule] = []
    failed: list[str] = []
    for name in IGNORE_FILES:
        if name not in names:
            continue
        try:
            data = _read(os.path.join(directory, name), _IGNORE_FILE_BYTES)
            if data is None:
                raise OSError("too large")
            rules += parse_rules(data.decode("utf-8", "replace"), rel)
        except OSError:
            failed.append(name)
    return rules, failed


def _git_file(path: str, limit: int = _IGNORE_FILE_BYTES) -> str | None:
    """Read a file git reads, following a link, or None when it or its link target does not exist.

    @param path (str): the file path.
    @param limit (int): the most bytes to read, 64 KiB unless given.
    @return (str | None): the text; raises OSError when it exists but cannot be read or is over the limit.
    """
    try:
        data = _read(os.path.realpath(path), limit)
    except (FileNotFoundError, NotADirectoryError):
        return None
    if data is None:
        raise OSError("too large")
    return data.decode("utf-8", "replace")


_GIT_FAILED = frozenset(
    {
        "the .git file",
        "the .git/commondir file",
        "the XDG git config file",
        "the ~/.gitconfig file",
        "the .git/config file",
        "the global excludes file",
        ".git/info/exclude",
    }
)


def _git_rules(root: str) -> tuple[list[Rule], list[str], list[str]]:
    """Read a repository's global excludes file (core.excludesFile, else git's default) and info/exclude into rules.

    @param root (str): the repository root.
    @return (tuple[list[Rule], list[str], list[str]]): the rules that could be read, the global ones first; the
        name of each file git reads that could not be read, whose rules alone are dropped; and the path of each
        file the rules depend on, whether it exists or not.
    """
    failed: list[str] = []
    depends: list[str] = []
    gitdir = os.path.join(root, ".git")
    if not os.path.isdir(gitdir):
        depends.append(gitdir)
        try:
            gitdir = os.path.join(root, (_git_file(gitdir) or "").strip().removeprefix("gitdir:").strip())
        except OSError:
            failed.append("the .git file")
            gitdir = os.path.join(root, ".git")
    depends.append(os.path.join(gitdir, "commondir"))
    try:
        common = os.path.join(gitdir, (_git_file(os.path.join(gitdir, "commondir")) or ".").strip())
    except OSError:
        failed.append("the .git/commondir file")
        common = gitdir
    home = os.path.expanduser("~")
    xdg = os.environ.get("XDG_CONFIG_HOME") or os.path.join(home, ".config")
    excludes = os.path.join(xdg, "git", "ignore")
    configs = (
        (os.path.join(xdg, "git", "config"), "the XDG git config file"),
        (os.path.join(home, ".gitconfig"), "the ~/.gitconfig file"),
        (os.path.join(common, "config"), "the .git/config file"),
    )
    for config, name in configs:
        depends.append(config)
        try:
            text = _git_file(config, _GIT_CONFIG_BYTES) or ""
        except OSError:
            failed.append(name)
            continue
        section = ""
        for raw in text.split("\n"):
            line = raw.strip()
            if line.startswith("["):
                section = line[1 : line.find("]")].strip().lower()
            key, eq, value = line.partition("=")
            if section == "core" and eq and key.strip().lower() == "excludesfile":
                value = value.strip()
                value = value[1:].partition('"')[0] if value.startswith('"') else re.split("[#;]", value)[0].strip()
                value = os.path.join(home, value[2:]) if value.startswith("~/") else value
                excludes = value or excludes
    rules: list[Rule] = []
    for path, name in (
        (excludes, "the global excludes file"),
        (os.path.join(common, "info", "exclude"), ".git/info/exclude"),
    ):
        depends.append(path)
        try:
            rules += parse_rules(_git_file(path) or "", "")
        except OSError:
            failed.append(name)
    return rules, failed, depends


def outer_rules(folder: str) -> tuple[str, list[Rule], bool, list[str], list[str]]:
    """Read the ignore rules git applies to a folder from above it, up to its repository root and git's own files.

    @param folder (str): the folder.
    @return (tuple[str, list[Rule], bool, list[str], list[str]]): the folder's path relative to the repository root
        ("" outside a repository or at its root); the global excludes, info/exclude, and ancestor ignore file rules
        with bases relative to that root; whether the folder or a directory above it is ignored; the ignore files
        that could not be read; and the path of each file the rules depend on, whether it exists or not.
    """
    real = os.path.realpath(folder)
    root = real
    while not os.path.lexists(os.path.join(root, ".git")):
        if os.path.dirname(root) == root:
            return "", [], False, [], []
        root = os.path.dirname(root)
    lead = os.path.relpath(real, root).replace(os.sep, "/") if real != root else ""
    rules, failed, depends = _git_rules(root)
    parts = lead.split("/") if lead else []
    for depth in range(len(parts)):
        directory = os.path.join(root, *parts[:depth])
        depends += [os.path.join(directory, name) for name in IGNORE_FILES]
    rel = ""
    for part in parts:
        directory = os.path.join(root, rel)
        names = [name for name in IGNORE_FILES if os.path.lexists(os.path.join(directory, name))]
        found, bad = ignore_rules(directory, rel, names)
        rules += found
        failed += [os.path.join(rel, name).replace(os.sep, "/") for name in bad]
        rel = f"{rel}/{part}" if rel else part
        if ignored(rules, rel, True):
            return lead, rules, True, failed, depends
    return lead, rules, False, failed, depends


def _conflict_line(text: str) -> int | None:
    """Find the merge conflict markers git leaves in a file: <<<<<<<, then =======, then >>>>>>>, each at a line start.

    @param text (str): the file text, with LF line endings.
    @return (int | None): the line of the first <<<<<<< marker, or None when the file holds no conflict.
    """
    at = 0
    first = None
    for marker in _CONFLICT:
        found = marker.search(text, at)
        if found is None:
            return None
        at = found.end()
        first = first if first is not None else found.start()
    return text.count("\n", 0, first) + 1


def _decoded(data: bytes) -> tuple[str | None, str, str]:
    """Read a source file as text, or tell why it is skipped.

    @param data (bytes): the file's bytes.
    @return (tuple[str | None, str, str]): the text with LF line endings and no BOM, or None with the skip reason
        and message.
    """
    if b"\x00" in data:
        return None, "binary", "binary file"
    try:
        text = normalize_source_text(data.decode("utf-8"))
    except UnicodeDecodeError:
        return None, "not_utf8", "the file is not valid UTF-8 text"
    line = _conflict_line(text)
    if line is not None:
        return None, "merge_conflict", f"line {line} starts a merge conflict; resolve it and index again"
    return text, "", ""


def _skip(out: Walk, path: str, reason: str, message: str) -> None:
    """Record a file that is not indexed.

    @param out (Walk): the walk.
    @param path (str): the file's source id.
    @param reason (str): the reason code.
    @param message (str): what happened, for people.
    """
    out.skipped.append(CodeSkip(path=path, reason=reason, message=message))


def _add_context(out: Walk, path: str, source: SourceFile, limits: CodeLimits, wanted: bool) -> None:
    """Read a wanted file that only resolves the edges of others into a walk, unless it is not readable source text.

    @param out (Walk): the walk.
    @param path (str): the file path.
    @param source (SourceFile): the file, without its text.
    @param limits (CodeLimits): the bounds.
    @param wanted (bool): an earlier run indexed the file and its grammar is installed.
    @return (None): nothing; raises ValidationError past the files or total_bytes limit, counted for these files alone.
    """
    try:
        data = _read(path, limits.file_bytes) if wanted else None
        if data is None or b"\x00" in data:
            return
        source.text = normalize_source_text(data.decode("utf-8"))
    except (OSError, UnicodeDecodeError):
        return
    source.context = True
    out.context += 1
    out.context_bytes += len(data)
    for name, count in (("files", out.context), ("total_bytes", out.context_bytes)):
        if count > getattr(limits, name):
            raise ValidationError(
                f"the indexed files of languages not selected exceed the {name} limit of {getattr(limits, name)}; "
                "index a narrower folder, add .selfgraphignore rules, or raise the limit"
            )
    out.files.append(source)


def _add_bytes(out: Walk, size: int, limits: CodeLimits) -> None:
    """Count the bytes of a file read into a walk.

    @param out (Walk): the walk.
    @param size (int): the file's bytes.
    @param limits (CodeLimits): the bounds.
    @return (None): nothing; raises ValidationError past the total_bytes limit.
    """
    out.bytes += size
    if out.bytes > limits.total_bytes:
        raise ValidationError(
            f"code index exceeds {limits.total_bytes} bytes of source; index a narrower folder, "
            "add .selfgraphignore rules, or raise the total_bytes limit"
        )


def _add_config(
    out: Walk, path: str, source_id: str, child: str, limits: CodeLimits, languages: Collection[str] | None
) -> None:
    """Read a project file into the last root of a walk, as empty text when it cannot be read.

    @param out (Walk): the walk.
    @param path (str): the file path.
    @param source_id (str): the source id the file would have.
    @param child (str): the file's path relative to its root.
    @param limits (CodeLimits): the bounds.
    @param languages (Collection[str] | None): the languages, or None for all, that get a notice when nothing can be
        imported through the file.
    @return (None): nothing; raises ValidationError past the total_bytes limit.
    """
    name = os.path.basename(path)
    try:
        data = _read(path, _CONFIG_BYTES)
        text = None if data is None else data.decode("utf-8").removeprefix("\ufeff")
    except (OSError, UnicodeDecodeError):
        data = text = None
    _add_bytes(out, len(data or b""), limits)
    out.configs[-1][child] = text or ""
    wanted = languages is None or any(reader in languages for reader in CONFIG_FILES.get(name, ()))
    if wanted and (text is None or not names_code(name, text)):
        out.notices.append(
            CodeNotice(
                path=source_id,
                code="nested_project_file",
                message=f"{name} cannot be read, is over {_CONFIG_BYTES} bytes, or names no package, so imports "
                "through it are not resolved",
            )
        )


def _add_extended(out: Walk, root: str, plain: set[str], limits: CodeLimits) -> None:
    """Read the files that the tsconfig.json files of a walk's last root extend, directly or through others.

    @param out (Walk): the walk.
    @param root (str): the real root path.
    @param plain (set[str]): the files the walk found and no rule ignores, relative to the root.
    @param limits (CodeLimits): the bounds.
    @return (None): nothing; raises ValidationError past the total_bytes limit.
    """
    configs = out.configs[-1]
    pending = [path for path in configs if path.endswith(("tsconfig.json", "jsconfig.json"))]
    for path in pending:
        for target in extended(path, configs[path]):
            if target in plain and target not in configs:
                _add_config(out, os.path.join(root, target), "", target, limits, ())
                pending.append(target)


def walk(
    roots: list[str],
    prefixes: list[str],
    *,
    languages: Collection[str] | None,
    patterns: list[str],
    limits: CodeLimits,
    available: Callable[[str], bool],
    indexed: Collection[str] = (),
) -> Walk:
    """Find and read the source files under each root, skipping what the ignore rules, bounds, and languages exclude.

    @param roots (list[str]): the real root paths.
    @param prefixes (list[str]): the source id prefix of each root.
    @param languages (Collection[str] | None): the language ids to index, or None for all.
    @param patterns (list[str]): extra ignore patterns, applied at each root after its ignore files.
    @param limits (CodeLimits): the bounds; exceeding files, entries, or total bytes raises ValidationError.
    @param available (Callable[[str], bool]): reports whether a language's grammar is installed.
    @param indexed (Collection[str]): the source ids an earlier run indexed; one of a language not selected is read as
        context, which the files and total_bytes limits count apart.
    @return (Walk): the files in path order, the skipped files with reasons, the notices, the ignored count, and each
        root's project files by path.
    """
    out = Walk()

    def visit(index: int, directory: str, rel: str, rules: list[Rule], at: str, extra: list[Rule]) -> None:
        """Walk one directory of a root, applying its ignore files before the extra patterns.

        @param index (int): the root's position.
        @param directory (str): the directory path.
        @param rel (str): the directory's path relative to the root.
        @param rules (list[Rule]): the ignore rules in force, the extra patterns last.
        @param at (str): the root's path relative to its repository root, with a trailing slash, or "" outside one.
        @param extra (list[Rule]): the extra patterns, based at the root.
        @return (None): nothing; adds to the walk.
        """
        prefix = prefixes[index]
        try:
            names = sorted(os.listdir(directory))
        except OSError:
            out.notices.append(
                CodeNotice(path=prefix + rel, code="unreadable_directory", message="the directory cannot be read")
            )
            return
        found, failed = ignore_rules(directory, (at + rel).rstrip("/"), names)
        out.rules.extend(found)
        local = [*rules[: len(rules) - len(extra)], *found, *extra]
        for name in failed:
            out.notices.append(
                CodeNotice(
                    path=prefix + (rel + "/" if rel else "") + name,
                    code="unreadable_ignore_file",
                    message="the ignore file cannot be read; its rules are not applied",
                )
            )
        for name in names:
            out.entries += 1
            if out.entries > limits.entries:
                raise ValidationError(
                    f"code index exceeds {limits.entries} directory entries; index a narrower folder, "
                    "add .selfgraphignore rules, or raise the entries limit"
                )
            path = os.path.join(directory, name)
            child = rel + "/" + name if rel else name
            try:
                info = os.lstat(path)
            except OSError:
                _skip(out, prefix + child, "unreadable", "the entry cannot be inspected")
                continue
            is_dir = stat.S_ISDIR(info.st_mode)
            if not rel and name in CONFIG_FILES and stat.S_ISREG(info.st_mode):
                _add_config(out, path, name, name, limits, ())
            if is_link(info) or name.startswith(".") or ignored(local, at + child, is_dir):
                out.ignored += 1
                continue
            if is_dir:
                visit(index, path, child, local, at, extra)
                continue
            if not stat.S_ISREG(info.st_mode):
                continue
            source_id = prefix + child
            plain.add(child)
            if rel and name in CONFIG_FILES:
                _add_config(out, path, source_id, child, limits, languages)
            lang = language_for(name)
            if lang is None:
                _skip(out, source_id, "unsupported", "no language is indexed for this file type")
                continue
            if _GENERATED.search(name):
                _skip(out, source_id, "generated", "minified, generated, or declaration file")
                continue
            if languages is not None and lang["id"] not in languages and lang.get("tables") not in languages:
                _skip(out, source_id, "not_selected", f"{lang['name']} is not among the selected languages")
                wanted = source_id in indexed and available(lang["id"])
                _add_context(out, path, SourceFile(index, child, source_id, lang["id"], ""), limits, wanted)
                continue
            if lang["grammar"] is None:
                _skip(
                    out,
                    source_id,
                    "no_grammar",
                    f"{lang['name']} is recognized but not parsed: no grammar is published at one version "
                    "for both SDKs",
                )
                continue
            if not available(lang["id"]):
                _skip(out, source_id, "grammar_missing", f"the {lang['name']} grammar is not installed")
                continue
            if len(out.files) - out.context >= limits.files:
                raise ValidationError(
                    f"code index exceeds {limits.files} source files; index a narrower folder, "
                    "add .selfgraphignore rules, or raise the files limit"
                )
            try:
                data = _read(path, limits.file_bytes)
            except OSError:
                _skip(out, source_id, "unreadable", "the file cannot be read")
                continue
            if data is None:
                _skip(out, source_id, "too_large", f"the file is larger than {limits.file_bytes} bytes")
                continue
            text, reason, message = _decoded(data)
            if text is None:
                _skip(out, source_id, reason, message)
                continue
            _add_bytes(out, len(data), limits)
            out.files.append(SourceFile(root=index, path=child, source_id=source_id, language=lang["id"], text=text))

    for index, root in enumerate(roots):
        plain: set[str] = set()
        out.configs.append({})
        lead, outer, excluded, unread, _depends = outer_rules(root)
        out.rules.extend(outer)
        prefix = prefixes[index]
        for name in unread:
            out.notices.append(
                CodeNotice(
                    path=prefix.rstrip("/") if name in _GIT_FAILED else prefix + name,
                    code="unreadable_ignore_file",
                    message=f"{name} cannot be read; its rules are not applied"
                    if name in _GIT_FAILED
                    else "the ignore file above this root cannot be read; its rules are not applied",
                )
            )
        if excluded:
            out.ignored += 1
            out.notices.append(
                CodeNotice(
                    path=prefix.rstrip("/"),
                    code="ignored_root",
                    message="an ignore rule above this root excludes it; nothing under it is indexed",
                )
            )
            continue
        extra = parse_rules("\n".join(patterns), lead)
        visit(index, root, "", [*SKIPPED_RULES, *outer, *extra], lead + "/" if lead else "", extra)
        _add_extended(out, root, plain, limits)
    _headers(out.files, available)
    return out


def _headers(files: list[SourceFile], available: Callable[[str], bool]) -> None:
    """Read a header as the language that claims it when its root holds that language's sources and it uses its syntax.

    @param files (list[SourceFile]): the files found, whose language is changed in place.
    @param available (Callable[[str], bool]): reports whether a language's grammar is installed.
    @return (None): nothing.
    """
    for lang in DATA["languages"]:
        rule = lang.get("headers")
        if rule is None or not available(lang["id"]):
            continue
        syntax = re.compile(rule["syntax"])
        roots = {f.root for f in files if f.language == lang["id"]}
        for f in files:
            ext = f.path[f.path.rfind(".") :].lower()
            if f.root in roots and f.language == rule["from"] and ext in rule["extensions"] and syntax.search(f.text):
                f.language = lang["id"]
