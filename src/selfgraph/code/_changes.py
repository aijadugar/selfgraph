from __future__ import annotations

import os
import re
import sys
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from .. import _ops
from .._ops import AsOf
from .._serde import L_ENTITY, L_EVIDENCE, _parse_iso, _stored_json, decode_entity
from ..errors import ValidationError
from ..ids import content_hash, normalize_source_text, source_version_id, type_name
from ..models import ChangeImpactResult, CodeNotice, Entity, ImpactedEntity
from ..retrieval import Bridge, _flags_partial, _neighbors, _walk
from ._git import git_output

if TYPE_CHECKING:
    from ..client import SelfGraph

__all__ = ["Changes", "change_impact", "diff_changes", "file_version", "git_diff", "read_changes", "stale_files"]

_HUNK = re.compile(r"^@@ -([0-9]+)(?:,([0-9]+))? \+([0-9]+)(?:,([0-9]+))? @@")
_QUOTED = re.compile(r'"((?:[^"\\]|\\.)*)"')
_ESCAPE = re.compile(rb"\\([0-7]{3}|.)", re.DOTALL)
_ESCAPES = {b"a": b"\a", b"b": b"\b", b"t": b"\t", b"n": b"\n", b"v": b"\v", b"f": b"\f", b"r": b"\r"}
_LINE_BREAK = re.compile(r"\r\n|\n|\r")


@dataclass
class Changes:
    lines: dict[str, list[tuple[int, int]]] = field(default_factory=dict)
    gaps: dict[str, list[int]] = field(default_factory=dict)
    removed: dict[str, list[tuple[int, int]]] = field(default_factory=dict)
    renamed: set[str] = field(default_factory=set)


def _runs(numbers: list[int]) -> list[tuple[int, int]]:
    """Group line numbers into runs of consecutive lines.

    @param numbers (list[int]): ascending line numbers.
    @return (list[tuple[int, int]]): each run's first and last line.
    """
    runs: list[tuple[int, int]] = []
    for n in numbers:
        if runs and runs[-1][1] == n - 1:
            runs[-1] = (runs[-1][0], n)
        else:
            runs.append((n, n))
    return runs


def _unquote(path: str) -> str:
    """Decode a path git prints in double quotes, with backslash escapes and octal UTF-8 bytes.

    @param path (str): the path as the diff has it.
    @return (str): the decoded path, or the path unchanged when it is not quoted.
    """
    quoted = _QUOTED.fullmatch(path)
    if quoted is None:
        return path
    raw = _ESCAPE.sub(
        lambda m: bytes([int(m[1], 8) & 0xFF]) if len(m[1]) == 3 else _ESCAPES.get(m[1], m[1]),
        quoted[1].encode("utf-8", "surrogatepass"),
    )
    return raw.decode("utf-8", "replace")


def _diff_path(header: str, prefix: str) -> str | None:
    """Read the path of a "---" or "+++" line, without git's a/ or b/ prefix.

    @param header (str): the line after its marker.
    @param prefix (str): "a/" for the old side, "b/" for the new.
    @return (str | None): the path, or None for /dev/null.
    """
    path = _unquote(header.split("\t", 1)[0])
    if path == "/dev/null":
        return None
    return path.removeprefix(prefix)


def _push(table: dict[str, list[int]], key: str | None, value: int) -> None:
    """Append a line number to the list a table holds under a path, unless the path is None.

    @param table (dict[str, list[int]]): the line numbers by path.
    @param key (str | None): the path, or None for a side the diff does not have.
    @param value (int): the line number.
    """
    if key is not None:
        table.setdefault(key, []).append(value)


def _read_hunk(
    lines: list[str], at: int, match: re.Match[str], paths: list[str | None], out: dict[str, dict[str, list[int]]]
) -> int:
    """Read the body of one hunk: the lines it adds, the line after which it only deletes, and the lines it removes.

    @param lines (list[str]): the diff's lines.
    @param at (int): the index of the hunk's first body line.
    @param match (re.Match[str]): the hunk header's numbers.
    @param paths (list[str | None]): the old and new path, or None for /dev/null.
    @param out (dict[str, dict[str, list[int]]]): the added, gap, and removed line numbers by path, updated in place.
    @return (int): the index of the first line after the hunk.
    """
    old_path, new_path = paths
    old_count = 1 if match[2] is None else int(match[2])
    new_count = 1 if match[4] is None else int(match[4])
    old_line = int(match[1]) + (old_count == 0)
    new_line = int(match[3]) + (new_count == 0)
    pending = False
    i = at
    while (old_count > 0 or new_count > 0) and i < len(lines):
        mark = lines[i][:1]
        i += 1
        if mark == "\\":
            continue
        if mark not in ("+", "-") and pending:
            _push(out["gaps"], new_path, new_line - 1)
        pending = mark == "-"
        if mark != "+":
            if mark == "-":
                _push(out["removed"], old_path, old_line)
            old_line += 1
            old_count -= 1
        if mark != "-":
            if mark == "+":
                _push(out["added"], new_path, new_line)
            new_line += 1
            new_count -= 1
    if pending:
        _push(out["gaps"], new_path, new_line - 1)
    return i


def diff_changes(text: str) -> Changes:
    """Read the lines a unified diff adds, the places where it only deletes, and the old lines it removes.

    A renamed file counts as changed in full, and every line of its old path as removed.

    @param text (str): unified diff text, such as git diff prints.
    @return (Changes): new-side line runs and deletion points by new path, removed line runs by old path, and the new
        paths of renamed files.
    """
    out: dict[str, dict[str, list[int]]] = {"added": {}, "gaps": {}, "removed": {}}
    paths: list[str | None] = [None, None]
    old_names: set[str] = set()
    new_names: set[str] = set()
    header = False
    lines = _LINE_BREAK.split(text)
    if lines[-1] == "":
        lines.pop()
    i = 0
    while i < len(lines):
        line = lines[i]
        i += 1
        match = _HUNK.match(line)
        if line.startswith("diff --git "):
            header = True
        elif header and line.startswith("rename from "):
            old_names.add(_diff_path(line[12:], "") or "")
        elif header and line.startswith("rename to "):
            new_names.add(_diff_path(line[10:], "") or "")
        elif line.startswith("--- "):
            header = False
            paths[0] = _diff_path(line[4:], "a/")
        elif line.startswith("+++ "):
            paths[1] = _diff_path(line[4:], "b/")
        elif match is not None:
            i = _read_hunk(lines, i, match, paths, out)
    return Changes(
        lines={path: _runs(numbers) for path, numbers in out["added"].items()},
        gaps=out["gaps"],
        removed={path: _runs(numbers) for path, numbers in out["removed"].items()}
        | {path: [(1, sys.maxsize)] for path in old_names},
        renamed=new_names,
    )


def read_changes(changes: object) -> Changes:
    """Read the changes code.change_impact takes: unified diff text, or line ranges by path.

    @param changes (object): a unified diff, or a mapping of each path to [start, end] line ranges.
    @return (Changes): the changes; raises ValidationError when they are neither.
    """
    if isinstance(changes, str):
        return diff_changes(changes)
    if not isinstance(changes, Mapping):
        raise ValidationError(
            f"changes must be unified diff text or a mapping of path to line ranges, got {type_name(changes)}",
            field="changes",
        )
    out = Changes()
    for path, ranges in changes.items():
        if not isinstance(path, str) or not path:
            raise ValidationError(f"changes keys must be non-empty paths, got {path!r}", field="changes")
        if isinstance(ranges, (str, bytes)) or not isinstance(ranges, (list, tuple)):
            raise ValidationError(
                f"changes[{path!r}] must be a list of [start, end] line ranges, got {type_name(ranges)}",
                field="changes",
            )
        for span in ranges:
            ok = isinstance(span, (list, tuple)) and len(span) == 2
            ok = ok and all(isinstance(n, int) and not isinstance(n, bool) for n in span)
            if not ok or not 1 <= span[0] <= span[1]:
                raise ValidationError(
                    f"changes[{path!r}] has {span!r}; a range is [start, end] with 1 <= start <= end",
                    field="changes",
                )
            out.lines.setdefault(path, []).append((span[0], span[1]))
    return out


def git_diff(revisions: str, field: str, cwd: str | None = None) -> str:
    """Print the changes of a git range, such as main...HEAD, with paths relative to the working directory.

    @param revisions (str): the revision range git diff takes.
    @param field (str): the flag that named the range, for errors.
    @param cwd (str | None): the working directory, or None for the current one.
    @return (str): the unified diff with no context lines; raises ValidationError when git fails.
    """
    if not revisions or revisions.startswith("-"):
        raise ValidationError(f"{field} must name a revision range, got {revisions!r}", field=field)
    args = [
        "diff",
        "--no-ext-diff",
        "--ignore-submodules=dirty",
        "--no-textconv",
        "--no-color",
        "--no-renames",
        "--relative",
        "--unified=0",
        revisions,
        "--",
    ]
    return git_output(args, field, cwd)


def file_version(name: str, path: str) -> str | None:
    """Read the version id code.index gives a file's present text.

    @param name (str): the file to read.
    @param path (str): its indexed path.
    @return (str | None): the version id, or None when the file cannot be read.
    """
    try:
        with open(name, "rb") as handle:
            text = normalize_source_text(handle.read().decode("utf-8", "replace"))
    except OSError:
        return None
    return source_version_id(path, content_hash(text.encode("utf-8")))


async def stale_files(graph: SelfGraph, diff: str) -> list[CodeNotice]:
    """List the indexed files a work tree diff changes whose present text is not the indexed one.

    @param graph (SelfGraph): the open graph.
    @param diff (str): what git_diff printed for the current directory.
    @return (list[CodeNotice]): a stale_index notice per file, by path.
    """
    changes = diff_changes(diff)
    notices: list[CodeNotice] = []
    for path in sorted({*changes.lines, *changes.gaps, *changes.removed}):
        info = await graph.sources.get(path)
        if info is None or info.source_version in (None, file_version(os.path.join(os.curdir, path), path)):
            continue
        message = "the index does not have this file's present text, so lines may map wrong; run code index first"
        notices.append(CodeNotice(path=path, code="stale_index", message=message))
    return notices


def _span(entity: Entity) -> tuple[int, int] | None:
    """Read the first and last line of a declaration.

    @param entity (Entity): an entity of an indexed file.
    @return (tuple[int, int] | None): its line and end_line, or None when it is not a declaration.
    """
    line, end = entity.properties.get("line"), entity.properties.get("end_line")
    if type(line) is int and type(end) is int:
        return line, end
    return None


def _placed(entity: Entity, row: Mapping[str, Any], at: AsOf | None) -> Entity:
    """Give a declaration whose file does not state its place at a time the last properties before then that did.

    @param entity (Entity): an entity of an indexed file.
    @param row (Mapping[str, Any]): the entity as stored.
    @param at (AsOf | None): the time the graph is read at, or None for now.
    @return (Entity): the entity, with its last properties that have a path when it has none now.
    """
    if "path" in entity.properties:
        return entity
    history = _stored_json(row, "history_json", [], list)
    if at is not None:
        cutoff = at.valid if at.known is None else min(at.valid, at.known)
        history = [h for h in history if _parse_iso(h["until"]) <= cutoff]
    last = next((h["properties"] for h in reversed(history) if "path" in h["properties"]), entity.properties)
    return entity.model_copy(update={"properties": last})


def _innermost(decls: list[tuple[Entity, tuple[int, int]]], start: int, end: int) -> list[Entity]:
    """Pick the declarations that own a line of a range that no declaration nested in them also covers.

    @param decls (list[tuple[Entity, tuple[int, int]]]): the file's declarations with their spans.
    @param start (int): the range's first line.
    @param end (int): the range's last line.
    @return (list[Entity]): the innermost declarations the range touches.
    """
    hit = [(e, s) for e, s in decls if s[0] <= end and s[1] >= start]
    kept: list[Entity] = []
    for entity, (first, last) in hit:
        low, high = max(start, first), min(end, last)
        inner = sorted(
            (max(low, s[0]), s[1])
            for e, s in hit
            if e is not entity and first <= s[0] and s[1] <= last and s != (first, last)
        )
        for a, b in inner:
            if a > low:
                break
            low = max(low, b + 1)
        if low <= high:
            kept.append(entity)
    return kept


def _touched(
    path: str, changes: Changes, current: list[tuple[Entity, tuple[int, int]]], file: Entity | None, notices: list
) -> list[Entity]:
    """Map one file's changed lines to the innermost current declarations they touch, or to the file when none does.

    @param path (str): the file's path.
    @param changes (Changes): the changed lines by path.
    @param current (list[tuple[Entity, tuple[int, int]]]): the file's current declarations with their spans.
    @param file (Entity | None): the file's File entity, or None when the graph has none.
    @param notices (list[CodeNotice]): the notices so far, appended to for an unknown path or a range in no declaration.
    @return (list[Entity]): the entities the changed lines touch.
    """
    ranges = [(s, e, False) for s, e in changes.lines.get(path, [])]
    ranges += [(c, c + 1, True) for c in changes.gaps.get(path, [])]
    if path in changes.renamed:
        total = file.properties.get("lines") if file is not None else None
        ends = [total if type(total) is int else 1, *(s[1] for _, s in current)]
        ranges = [(1, max(ends), False)]
    if not ranges:
        return []
    if file is None:
        notices.append(CodeNotice(path=path, code="unknown_path", message="no indexed file has this path"))
        return []
    out: list[Entity] = []
    for start, end, gap in sorted(ranges):
        pool = [(e, s) for e, s in current if s[0] <= start and s[1] >= end] if gap else current
        hit = _innermost(pool, start, end)
        if not hit:
            where = f"the lines deleted after line {start} were" if gap else f"lines {start} to {end} are"
            message = f"{where} in no declaration, so the file stands for them"
            notices.append(CodeNotice(path=path, line=start, code="no_declaration", message=message))
            hit.append(file)
        out += hit
    return out


async def _locate(
    graph: SelfGraph, changes: Changes, at: AsOf | None
) -> tuple[list[Entity], list[str], list[CodeNotice]]:
    """Map changed lines to the innermost current declarations, or the file, and removed lines to retired ones.

    @param graph (SelfGraph): the open graph.
    @param changes (Changes): the changed lines by path.
    @param at (AsOf | None): the time to read the graph at, or None for now.
    @return (tuple[list[Entity], list[str], list[CodeNotice]]): the changed entities by id, the ids of the deleted
        declarations, and a notice per unknown path or range in no declaration.
    """
    ns = graph.namespace
    paths = sorted({*changes.lines, *changes.gaps, *changes.removed, *changes.renamed})
    rows = await _ops._nodes_where(graph.store, ns, L_EVIDENCE, "source_id", paths)
    stored = await _ops._nodes_by_id(graph.store, ns, L_ENTITY, list(dict.fromkeys(r["target_id"] for r in rows)))
    found = sorted((decode_entity(p) for p in stored.values()), key=lambda e: e.id)
    if (asked := _ops.explicit(at)) is not None:
        found = await _ops.entities_as_of(graph.store, ns, found, asked)
    found = [e for e in (_placed(e, stored[e.id], asked) for e in found) if e.properties.get("path") in paths]
    decls = [(e, s) for e in found if (s := _span(e)) is not None]
    adjacency = await _neighbors(graph, ns, [e.id for e, _ in decls], at)
    live = {e.id for e, _ in decls if any(r.type == "CONTAINS" and r.to_entity == e.id for r in adjacency[e.id])}
    files: dict[str, Entity] = {}
    for e in found:
        if e.type == "File":
            files.setdefault(str(e.properties["path"]), e)
    changed: dict[str, Entity] = {}
    deleted: set[str] = set()
    notices: list[CodeNotice] = []
    for path in paths:
        mine = [(e, s) for e, s in decls if e.properties["path"] == path]
        current = [(e, s) for e, s in mine if e.id in live]
        changed.update((e.id, e) for e in _touched(path, changes, current, files.get(path), notices))
        for start, end in changes.removed.get(path, []):
            deleted.update(e.id for e, s in mine if e.id not in live and s[0] <= end and s[1] >= start)
    return [changed[k] for k in sorted(changed)], sorted(deleted), notices


@_flags_partial
async def change_impact(
    graph: SelfGraph,
    changes: Changes,
    *,
    direction: str,
    types: frozenset[str],
    max_depth: int | None,
    limit: int,
    as_of: AsOf | None,
    bridge: Bridge | None,
    keep: Callable[[Entity], bool] | None,
) -> ChangeImpactResult:
    """Map changed lines to the declarations they touch and follow relations of the given types from all of them.

    @param graph (SelfGraph): the open graph to read.
    @param changes (Changes): the changed lines by path.
    @param direction (str): "in" for what reaches them, "out" for what they reach.
    @param types (frozenset[str]): the relation types to follow.
    @param max_depth (int | None): the most hops, or None for no bound.
    @param limit (int): the most entities to return, not counting the changed ones.
    @param as_of (AsOf | None): the time to read the graph at, or None for now.
    @param bridge (Bridge | None): the relations that lead through a constructor, also followed, or None for none.
    @param keep (Callable[[Entity], bool] | None): list only the entities reached that pass this check, or None for all.
    @return (ChangeImpactResult): the changed entities, each entity reached from them, the deleted declarations,
        the notices, and whether limit cut the list.
    """
    changed, deleted, notices = await _locate(graph, changes, as_of)
    entities, dist, _, via, truncated = await _walk(
        graph, changed, max_depth, direction, types, limit, as_of, bridge, keep
    )
    return ChangeImpactResult(
        changed=entities[: len(changed)],
        reached=[ImpactedEntity(entity=e, distance=dist[e.id], via=via[e.id]) for e in entities[len(changed) :]],
        deleted=deleted,
        notices=notices,
        truncated=truncated,
    )
