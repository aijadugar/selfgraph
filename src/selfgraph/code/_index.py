from __future__ import annotations

import asyncio
import os
from collections import Counter
from collections.abc import Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from datetime import date, datetime
from functools import partial
from typing import TYPE_CHECKING, Any, Literal

from typing_extensions import Unpack

from .. import _ops
from .._execution import _store_call
from .._redact import redacted_warning
from .._serde import (
    L_ENTITY,
    L_EVIDENCE,
    L_SOURCE,
    L_SOURCE_VERSION,
    R_HAS_VERSION,
    _stored_json,
    decode_entity,
    now,
)
from .._telemetry import counted
from .._tracing import code_index_attributes, traced_method
from ..errors import ValidationError, install_command
from ..ids import canonical_entity_id, content_hash, source_node_id, source_version_id, type_name
from ..models import (
    ChangeImpactResult,
    CodeFile,
    CodeIndexResult,
    CodeLimits,
    CodeNotice,
    CodeSkip,
    CodeTotals,
    EndpointsResult,
    Extraction,
    HeldFact,
    ImpactResult,
    InsertWarning,
    SourceDiff,
    SyncedSource,
    SyncResult,
    UnusedResult,
    _NoOptions,
    check_options,
    did_you_mean,
    suggest_key,
    tool_signatures,
)
from ..protocols import GraphPrimitives
from ..retrieval import _neighbors, followed
from ..retrieval import impact as _impact
from ._cache import check_cache, save_cache
from ._changes import change_impact as _change_impact
from ._changes import read_changes
from ._commits import (
    commit_facts,
    commit_targets,
    merge_commits,
    pull_request_facts,
    read_commits,
    read_pull_request,
)
from ._facts import CALL_EDGES, as_extraction, assign_ids, file_facts
from ._files import check_limits, check_roots, walk
from ._git import COMMIT_SOURCE, user_config, work_tree_commit
from ._ignore import ignored, parse_rules
from ._languages import CONSTRUCTION, DATA, LANGUAGES, in_tests, language_for
from ._model import FileModel, ProjectModel, ResolvedEdge, SourceFile
from ._parse import available, parse_file
from ._remote import prepared_roots
from ._resolve import resolve
from ._scip import ReadIndexes, read_indexes
from ._scip_links import settle
from ._unused import _plain_name, _unresolved
from ._unused import endpoints as _endpoints
from ._unused import unused as _unused

if TYPE_CHECKING:
    from ..client import SelfGraph

__all__ = ["Code", "PARSE_WORKERS"]

PARSE_WORKERS = max(1, min(4, os.cpu_count() or 1))
IMPACT_TYPES = ("CALLS", "CONSTRUCTS", "REFERENCES")
_DECLARATIONS = frozenset(DATA["types"].values())
_LAPSING = {"CALL_SITE": "unresolved", "EXPOSES": "resolution"}
_KEPT_SKIPS = frozenset(
    {"not_selected", "no_grammar", "grammar_missing", "unreadable", "source_taken", "merge_conflict"}
)


def _retired(path: str, warnings: list[InsertWarning], retired: int, reason: str) -> list[InsertWarning]:
    """Replace a file's per-relation fact_retired_by_source warnings with one that counts them.

    @param path (str): the file's source id.
    @param warnings (list[InsertWarning]): the warnings of the file's write or removal.
    @param retired (int): how many relations the file retired.
    @param reason (str): why, after the source id, such as "no longer states them".
    @return (list[InsertWarning]): the other warnings, then the count, if any relation was retired.
    """
    kept = [w for w in warnings if w.code != "fact_retired_by_source" or not w.message.startswith("relation ")]
    if retired:
        noun = "1 relation was" if retired == 1 else f"{retired} relations were"
        message = f"{noun} retired: source {path} {reason}; its source_diff.retired lists them"
        kept.append(InsertWarning(code="fact_retired_by_source", message=message, source_id=path))
    return kept


def _totals(files: list[CodeFile], skipped: list[CodeSkip], calls: dict[str, int]) -> CodeTotals:
    """Count a code index run: files by status, skipped files by reason, calls, stated entities and relations, and
    retirements.

    @param files (list[CodeFile]): each file's status.
    @param skipped (list[CodeSkip]): the skipped files.
    @param calls (dict[str, int]): the resolved and unresolved calls of the indexed files.
    @return (CodeTotals): the totals.
    """
    statuses = dict.fromkeys(("added", "updated", "unchanged", "removed"), 0)
    for entry in files:
        statuses[entry.status] += 1
    return CodeTotals(
        files=statuses,
        skipped=len(skipped),
        skipped_by_reason=dict(sorted(Counter(s.reason for s in skipped).items())),
        calls=calls,
        entities=sum(f.entities for f in files),
        relations=sum(f.relations for f in files),
        retired=sum(len(f.source_diff.retired) for f in files if f.source_diff is not None),
    )


async def _impact_notices(
    graph: SelfGraph, result: ImpactResult, direction: str, types: frozenset[str], as_of: _ops.AsOf | None, tests: bool
) -> list[CodeNotice]:
    """Say why an impact may miss callers: its start is a file or not code, or left the code, or calls named like it
    were not resolved.

    @param graph (SelfGraph): the open graph.
    @param result (ImpactResult): the impact.
    @param direction (str): "in" or "out".
    @param types (frozenset[str]): the relation types followed.
    @param as_of (_ops.AsOf | None): the time the graph was read at.
    @param tests (bool): whether only test code was listed.
    @return (list[CodeNotice]): the notices.
    """
    start = result.start
    path = start.properties.get("path")
    path = path if isinstance(path, str) else ""
    shown = repr(start.id)
    if start.type == "File":
        if result.reached or "IMPORTS" in types or tests:
            return []
        message = f"{shown} is a file, and impact found no calls to follow from it; add IMPORTS to the relation types, "
        return [CodeNotice(path=path, code="file_start", message=message + "or start from a declaration in it")]
    if start.type not in _DECLARATIONS:
        message = f"{shown} is a {start.type}, not a declaration or a file, so impact found no calls to follow from it"
        return [] if result.reached else [CodeNotice(path=path, code="not_code", message=message)]
    ns = graph.namespace
    if not path:
        parts = start.id.split(":")[1:]
        files = [f"file:{':'.join(parts[:end])}" for end in range(1, len(parts))]
        held = await _ops._nodes_by_id(await graph._reader(), ns, L_ENTITY, files)
        if not held:
            return []
        path = held[max(held, key=len)]["name"]
    if not any(r.type == "CONTAINS" for r in (await _neighbors(graph, ns, [start.id], as_of, "in"))[start.id]):
        message = f"{shown} is no longer in the code: the last index of {path} does not declare it"
        return [CodeNotice(path=path, code="not_in_code", message=message)]
    if direction != "in" or not types & CALL_EDGES:
        return []
    tail = _plain_name(start)
    count = (await _unresolved(graph, {tail}, as_of))[tail]
    if not count:
        return []
    calls = "1 call" if count == 1 else f"{count} calls"
    they = "it" if count == 1 else "they"
    message = (
        f"{calls} named {tail!r} could not be resolved, so {they} may also reach {shown}; impact does not follow them"
    )
    return [CodeNotice(path=path, code="unresolved_calls", message=message)]


def _strings(name: str, value: object) -> list[str] | None:
    """Validate an optional list of strings.

    @param name (str): the argument name, for the error.
    @param value (object): the value.
    @return (list[str] | None): a copy of the list, or None.
    """
    if value is None:
        return None
    if isinstance(value, str) or not isinstance(value, Sequence):
        raise ValidationError(f"{name} must be a list of strings, got {type_name(value)}")
    for item in value:
        if not isinstance(item, str):
            raise ValidationError(f"{name} must be a list of strings, got an item of type {type_name(item)}")
    return list(value)


def _work_tree_commits(roots: list[str]) -> list[tuple[str, frozenset[str], frozenset[str]] | None]:
    """Read each root's git work tree commit, with one git config file for the run.

    @param roots (list[str]): the real root directories.
    @return (list[tuple[str, frozenset[str], frozenset[str]] | None]): what work_tree_commit reads, per root.
    """
    with user_config() as config:
        return [work_tree_commit(root, config) for root in roots]


def _parse_all(files: list[SourceFile]) -> list[FileModel | None]:
    """Parse files in a bounded thread pool, keeping their order; a file the parser cannot read becomes None.

    @param files (list[SourceFile]): the files to parse.
    @return (list[FileModel | None]): each file's model, or None.
    """

    def run(source: SourceFile) -> FileModel | None:
        try:
            return parse_file(source)
        except (RuntimeError, ValueError):
            return None

    with ThreadPoolExecutor(max_workers=PARSE_WORKERS) as pool:
        return list(pool.map(run, files))


def _header(model: FileModel) -> FileModel:
    """Copy the source and id of a parsed file, so a run can free what the parser found once it has the facts.

    @param model (FileModel): the parsed file.
    @return (FileModel): the file with no declarations or references.
    """
    return FileModel(source=model.source, lines=model.lines, id=model.id)


async def _current_versions(reader: GraphPrimitives, ns: str, source_ids: list[str]) -> dict[str, list[str]]:
    """Read the linked versions no other version replaced of many sources at once, oldest first per source, without
    those a stopped run left unfinished.

    @param reader (GraphPrimitives): the graph reader.
    @param ns (str): the namespace.
    @param source_ids (list[str]): the source ids.
    @return (dict[str, list[str]]): each source's current version ids, for the sources that have any.
    """
    versions: dict[str, list[str]] = {}
    if len(source_ids) == 1:
        rows = await _ops._versions(reader, ns, source_ids[0])
        linked = {row["id"]: source_ids[0] for row in rows}
    else:
        sources = {source_node_id(source): source for source in source_ids}
        links = await _ops._edges_into(
            reader, ns, L_SOURCE, L_SOURCE_VERSION, "from_in", list(sources), type=R_HAS_VERSION
        )
        linked = {edge["to_id"]: sources[edge["from_id"]] for edge in links}
        rows = list((await _ops._nodes_by_id(reader, ns, L_SOURCE_VERSION, list(linked))).values())
    for row in sorted(rows, key=lambda row: (row["created_at"], row["id"])):
        if row.get("replaced_by") is None and not row.get("unfinished") and linked[row["id"]] == row["source_id"]:
            versions.setdefault(row["source_id"], []).append(row["id"])
    return versions


def _limited(limit: int) -> None:
    """Check the limit of a code read.

    @param limit (int): the most entries to return.
    @return (None): nothing; raises ValidationError unless it is an integer of at least 1.
    """
    _ops._require_int("limit", limit)
    if limit < 1:
        raise ValidationError(f"limit must be >= 1, got {limit}", field="limit")


async def _held_sources(reader: GraphPrimitives, ns: str, source_ids: list[str]) -> set[str]:
    """Pick the sources with something to retire: a version no other replaced, linked or left unlinked by a stopped run,
    or left unfinished by one. A damaged history of any version refuses the write that is about to replace them.

    @param reader (GraphPrimitives): the graph reader.
    @param ns (str): the namespace.
    @param source_ids (list[str]): the source ids.
    @return (set[str]): the ids of the sources that hold such a version.
    """
    rows = await _ops._nodes_where(reader, ns, L_SOURCE_VERSION, "source_id", source_ids)
    for row in rows:
        _stored_json(row, "replacements_json", [], list)
    return {row["source_id"] for row in rows if _ops.retirable(row)}


class _SourceTaken(Exception):
    pass


async def _taken(reader: GraphPrimitives, ns: str, paths: list[str], key: str, values: list[str]) -> list[str]:
    """Find the sources that hold a current version another insert wrote to, such as a note: one whose mark says so, or
    one without a mark that no File entity has as evidence.

    @param reader (GraphPrimitives): the graph reader.
    @param ns (str): the namespace.
    @param paths (list[str]): the source ids to check.
    @param key (str): the evidence property that finds the File evidence, "source_id" or "target_id".
    @param values (list[str]): the source ids or File entity ids to read it for.
    @return (list[str]): the source ids another insert wrote to.
    """
    versions = await _current_versions(reader, ns, paths)
    held = await _ops._nodes_by_id(reader, ns, L_SOURCE_VERSION, [v for ids in versions.values() for v in ids])
    marks = {version: row.get("code_index") for version, row in held.items()}
    rows = await _ops._nodes_where(reader, ns, L_EVIDENCE, key, values) if None in marks.values() else []
    stated = {row.get("source_version") for row in rows if row["target_id"].startswith("file:")}
    indexed = {version for version, mark in marks.items() if mark or (mark is None and version in stated)}
    return [path for path, current in versions.items() if not indexed.issuperset(current)]


async def _require_own(ns: str, path: str, tx: GraphPrimitives) -> None:
    """Cancel a write that would replace or retire what another insert stored under a file's path.

    @param ns (str): the namespace.
    @param path (str): the source id.
    @param tx (GraphPrimitives): the transaction of the write.
    @return (None): nothing; raises _SourceTaken.
    """
    if await _taken(tx, ns, [path], "source_id", [path]):
        raise _SourceTaken


async def _lost_edges(
    reader: GraphPrimitives,
    ns: str,
    facts: list[tuple[FileModel, dict[str, Any]]],
    stored: dict[str, dict],
    same: set[str],
) -> dict[str, set[str]]:
    """Find the unchanged files that state an edge into a File entity a delete took it away with, whatever became of
    that file's source since.

    @param reader (GraphPrimitives): the graph reader.
    @param ns (str): the namespace.
    @param facts (list[tuple[FileModel, dict[str, Any]]]): each parsed file with the facts it states.
    @param stored (dict[str, dict]): the stored File entities by id.
    @param same (set[str]): the paths of the files whose text and facts are unchanged.
    @return (dict[str, set[str]]): by path of a file to write again, the ids of the File entities its lost edges reach.
    """
    unwritten = {
        model.id
        for model, _ in facts
        if (props := stored.get(model.id)) is None or "digest" not in decode_entity(props).properties
    }
    stated = [
        (model.source.source_id, rel["from_entity"], rel["to_entity"])
        for model, fact in facts
        if unwritten and model.source.source_id in same
        for rel in fact["relations"]
        if rel["to_entity"] in unwritten
    ]
    ends = sorted({to_id for _, _, to_id in stated})
    edges = await _ops._edges_into(reader, ns, L_ENTITY, L_ENTITY, "to_in", ends, current_only=True)
    held = {(edge["from_id"], edge["to_id"]) for edge in edges}
    lost: dict[str, set[str]] = {}
    for path, from_id, to_id in stated:
        if (from_id, to_id) not in held:
            lost.setdefault(path, set()).add(to_id)
    return lost


def _taken_skip(path: str) -> CodeSkip:
    """Skip a file whose path is the id of a source another insert wrote.

    @param path (str): the source id.
    @return (CodeSkip): the skip.
    """
    message = "another insert stored a source under this path; retire it or store it under another id"
    return CodeSkip(path=path, reason="source_taken", message=message)


@tool_signatures
class Code:
    def __init__(self, client: SelfGraph) -> None:
        self._c = client

    @traced_method("selfgraph.code.index", code_index_attributes)
    async def index(
        self,
        roots: str | os.PathLike[str] | Sequence[str | os.PathLike[str]],
        *,
        languages: Sequence[str] | None = None,
        ignore: Sequence[str] | None = None,
        limits: CodeLimits | Mapping[str, Any] | None = None,
        remove_missing: bool = True,
        ref: str | None = None,
        scip: Sequence[str | os.PathLike[str]] | None = None,
        **options: Unpack[_NoOptions],
    ) -> CodeIndexResult:
        """Index local directories or shallow remote repositories without executing them.

        A module reference that names an indexed file links the two files with IMPORTS, or REEXPORTS for a re-export. A
        call whose target its scopes, imports, and receiver types determine also links the caller to that declaration
        with CALLS, or CONSTRUCTS for a type. A type links to each indexed type it names as a base with EXTENDS, or
        IMPLEMENTS for an interface it implements. A route registered with a literal path links its handler to an
        Endpoint with EXPOSES, and a client call to a literal URL links its caller to the one Endpoint it matches with
        REQUESTS.

        Each file is a source whose id is its path relative to its root (prefixed with the root's directory name when
        there are several roots). A file whose facts and text are unchanged since the last run costs no write. A
        changed file replaces its source, so what it no longer states is retired. The project is never run, built, or
        installed.

        @param roots (str | os.PathLike[str] | Sequence[str | os.PathLike[str]]): one directory or git URL, or up to
            eight that form one graph.
        @param languages (Sequence[str] | None): the language ids to index, such as ["python", "typescript"], or None
            for every language with an installed grammar.
        @param ignore (Sequence[str] | None): extra ignore patterns in .gitignore syntax, applied at each root.
        @param limits (CodeLimits | Mapping[str, Any] | None): bounds on files, bytes, entries, entities, and relations.
        @param remove_missing (bool): retire the files indexed before that this run did not index, except the ones
            skipped for their language, grammar, or being unreadable, and files under an unreadable directory.
        @param ref (str | None): the branch, tag or commit to fetch for remote roots.
        @param scip (Sequence[str | os.PathLike[str]] | None): SCIP index files built for the roots beforehand. A call
            one settles links to that declaration with resolution "scip"; the usual rules decide the others.
        @return (CodeIndexResult): each file's status, the skipped files with reasons, the notices, and the warnings.
        """
        check_options("code.index", options, ["ref", "languages", "ignore", "limits", "remove_missing", "scip"])
        if isinstance(roots, str | os.PathLike):
            roots = [roots]
        if not isinstance(roots, Sequence):
            raise ValidationError(f"roots must be a path or a list of paths, got {type_name(roots)}")
        paths = [os.fspath(r) if isinstance(r, os.PathLike) else r for r in roots]
        if any(isinstance(p, str) and "\x00" in p for p in paths):
            raise ValidationError("roots cannot hold a NUL character", field="roots")
        async with self._c._writing(), prepared_roots(paths, ref) as (paths, remote):
            return await self._index(
                paths,
                languages=languages,
                ignore=ignore,
                limits=limits,
                remove_missing=remove_missing,
                remote=remote,
                scip=scip,
            )

    async def _index(
        self,
        roots: list[str],
        *,
        languages: Sequence[str] | None,
        ignore: Sequence[str] | None,
        limits: CodeLimits | Mapping[str, Any] | None,
        remove_missing: bool,
        remote: dict[str, str],
        scip: Sequence[str | os.PathLike[str]] | ReadIndexes | None,
    ) -> CodeIndexResult:
        """Index prepared roots through the shared parser and writer.

        @param roots (list[str]): paths.
        @param languages (Sequence | None): languages.
        @param ignore (Sequence | None): patterns.
        @param limits (CodeLimits | Mapping | None): bounds.
        @param remove_missing (bool): retire missing sources.
        @param remote (dict): stable remote names.
        @param scip (Sequence | ReadIndexes | None): SCIP index files, or the indexes already read from them.
        @return (CodeIndexResult): the run result.
        """
        selected = _strings("languages", languages)
        for language in selected or []:
            if language not in LANGUAGES:
                raise ValidationError(
                    f"unknown language {language!r}{did_you_mean(suggest_key(language, list(LANGUAGES)))}"
                    f" (valid languages: {', '.join(LANGUAGES)})"
                )
        patterns = _strings("ignore", ignore) or []
        bounds = check_limits(limits)
        _ops._require_bool("remove_missing", remove_missing)
        real, prefixes = check_roots(roots)
        if isinstance(scip, Sequence) and not isinstance(scip, str):
            scip = [os.fspath(p) if isinstance(p, os.PathLike) else p for p in scip]
        if isinstance(scip, ReadIndexes):
            indexes = scip.indexes
        else:
            indexes = await asyncio.to_thread(read_indexes, _strings("scip", scip))
        prefixes = [
            remote[path] + "/" if path in remote else prefix for path, prefix in zip(real, prefixes, strict=True)
        ]
        indexed = await self._indexed() if selected is not None else None
        found = await asyncio.to_thread(
            walk,
            real,
            prefixes,
            languages=selected,
            patterns=patterns,
            limits=bounds,
            available=available,
            indexed=frozenset(indexed.values()) if indexed is not None else (),
        )
        commits = await asyncio.to_thread(_work_tree_commits, real)
        out_roots = [remote.get(path, path) for path in real]
        meta: dict[str, object] = {"roots": out_roots, "prefixes": prefixes, "languages": selected}
        meta.update(patterns=patterns, remove_missing=remove_missing, scip=[[i.path, i.digest] for i in indexes])
        digest, gen_before, hit = await check_cache(self._c, meta, found, commits, bounds, available)
        if hit is not None:
            return hit
        indexed = await self._indexed()
        parsed = await asyncio.to_thread(_parse_all, found.files)
        skipped = list(found.skipped)
        notices = list(found.notices)
        models: list[FileModel] = []
        for source, model in zip(found.files, parsed, strict=True):
            if model is not None:
                models.append(model)
            elif not source.context:
                skipped.append(
                    CodeSkip(path=source.source_id, reason="unparsable", message="the parser could not read it")
                )
        reader = await self._c._reader()
        selected_models = [model for model in models if not model.source.context]
        ids = [model.source.source_id for model in selected_models]
        taken = await _taken(reader, self._c.namespace, ids, "target_id", list(indexed))
        skipped.extend(_taken_skip(path) for path in taken)
        for model in selected_models:
            model.source.context = model.source.source_id in taken
        project = ProjectModel(roots=real, names=prefixes, files=models, configs=found.configs)
        kept = {model.source.source_id for model in selected_models if not model.source.context} | {
            s.path for s in skipped if s.reason in _KEPT_SKIPS
        }
        unreadable = [n.path for n in notices if n.code == "unreadable_directory"]
        unreadable.extend(s.path for s in skipped if s.reason == "unreadable")
        unreadable_dirs = tuple(path if not path or path.endswith("/") else f"{path}/" for path in unreadable)
        gone = {
            eid: path
            for eid, path in indexed.items()
            if path not in kept and not any(d == "" or path.startswith(d) for d in unreadable_dirs)
        }
        parsed_paths = {model.source.source_id for model in models}
        assign_ids(project, {eid for eid, path in indexed.items() if eid not in gone and path not in parsed_paths})
        edges: dict[str, list[ResolvedEdge]] = {}
        resolved = await asyncio.to_thread(resolve, project)
        resolved, unused = await asyncio.to_thread(settle, project, resolved, indexes)
        notices.extend(unused)
        for edge in await self._stored_edges(models, resolved):
            edges.setdefault(edge.source_id, []).append(edge)
        models = [model for model in models if not model.source.context]
        notices.extend(notice for model in models for notice in model.notices)
        facts = [(_header(model), file_facts(model, edges.get(model.source.source_id, []))) for model in models]
        missed = sum(r["properties"].get("unresolved", 0) for _, f in facts for r in f["relations"])
        calls = {"resolved": sum(len(m.calls) for m in models) - missed, "unresolved": missed}
        for kind, bound in (("entities", bounds.entities), ("relations", bounds.relations)):
            if sum(len(f[kind]) for _, f in facts) > bound:
                raise ValidationError(
                    f"code index exceeds {bound} {kind}; index a narrower folder or raise the {kind} limit"
                )
        headers = [_header(model) for model in selected_models]
        del parsed, project, resolved, edges, models, selected_models
        files: list[CodeFile] = []
        warnings: list[InsertWarning] = []
        out = (files, warnings, skipped)
        if remove_missing and headers and indexed and set(indexed.values()) <= set(gone.values()):
            message = (
                f"every file an earlier run indexed is retired, {len(set(indexed.values()))} in all, as when a "
                "subfolder or a file:// URL of the same code is indexed; index the earlier root to keep them"
            )
            warnings.append(InsertWarning(code="code_root_changed", message=message))
        counts = len(found.files), len(facts)
        track: list[Any] = [gen_before, True, False, self._c]
        tok = _ops._GEN_TRACK.set(track)
        try:
            await self._write(facts, gone, out)
            if remove_missing:
                await self._remove(list(dict.fromkeys(gone.values())), out)
            await self._mark(headers, commits, patterns)
        finally:
            _ops._GEN_TRACK.reset(tok)
        langs = [
            lang
            for s in skipped
            if s.reason == "grammar_missing" and (lang := language_for(s.path.rpartition("/")[2])) is not None
        ]
        missing = Counter(lang["name"] for lang in langs)
        if missing:
            named = ", ".join(f"{name} ({n} file{'' if n == 1 else 's'})" for name, n in sorted(missing.items()))
            grammars = " ".join(sorted({lang["grammar"]["npm"] for lang in langs}))
            warnings.append(
                InsertWarning(
                    code="grammar_missing",
                    message=f"no grammar is installed for {named}, so these files were not parsed; install them with "
                    f"{install_command('code')} in Python, or npm install web-tree-sitter {grammars} in TypeScript",
                )
            )
        result = CodeIndexResult(
            roots=out_roots,
            files=sorted(files, key=lambda f: f.path),
            skipped=sorted(skipped, key=lambda s: s.path),
            notices=sorted(notices, key=lambda n: (n.path, n.line or 0)),
            ignored=found.ignored,
            warnings=warnings,
            totals=_totals(files, skipped, calls),
        )
        await save_cache(self._c, (digest, track[0], track[1], track[2]), counts, result)
        return result

    @counted("code.commits")
    async def commits(
        self,
        roots: str | os.PathLike[str] | Sequence[str | os.PathLike[str]] = ".",
        *,
        revisions: str = "HEAD",
        limit: int = 100,
        pull_request: Mapping[str, Any] | None = None,
        **options: Unpack[_NoOptions],
    ) -> SyncResult:
        """Record the commits of local git folders as sources, linked to the indexed code they change.

        Each commit that touches a folder is a source with id "commit:<sha>", its message as text, its commit time as
        event time, and its author, parents, and changed files as metadata. Its Commit entity links with CHANGES to each
        indexed file it touches and, when the indexed file is the one the commit left, to the declarations its added
        lines fall in. The graph's LLM extracts the message too, only when one is configured. A commit whose message
        and links are unchanged costs no write; a new link is added and none is retired, as commits never change.
        Messages and the pull request text are masked first when the graph redacts.

        @param roots (str | os.PathLike[str] | Sequence[str | os.PathLike[str]]): one folder in a git working tree, or
            up to eight; paths are named as code.index with the same roots names them.
        @param revisions (str): the revision or range git log takes, such as HEAD or main..HEAD.
        @param limit (int): the most commits to read per folder, newest first.
        @param pull_request (Mapping[str, Any] | None): a pull request the caller read, with number, title, and body;
            it becomes the source "pullrequest:<number>", replaced on each run, whose PullRequest entity links with
            INCLUDES to every commit read.
        @return (SyncResult): each source's status with its insert result, and every warning.
        """
        check_options("code.commits", options, ["revisions", "limit", "pull_request"])
        if isinstance(roots, str | os.PathLike):
            roots = [roots]
        if not isinstance(roots, Sequence):
            raise ValidationError(f"roots must be a path or a list of paths, got {type_name(roots)}")
        names = [os.fspath(r) if isinstance(r, os.PathLike) else r for r in roots]
        real, prefixes = check_roots(names)
        if not isinstance(revisions, str):
            raise ValidationError(f"revisions must be text, got {type_name(revisions)}", field="revisions")
        _ops._require_int("limit", limit)
        if limit < 1:
            raise ValidationError(f"limit must be >= 1, got {limit}", field="limit")
        pull = read_pull_request(pull_request)
        async with self._c._writing():
            await self._c._ensure_ready()
            folders = list(zip(real, prefixes, strict=True))
            with ExitStack() as stack:
                config = await asyncio.to_thread(stack.enter_context, user_config())
                read = partial(read_commits, revisions=revisions, limit=limit, config=config)
                commits = merge_commits(
                    [await asyncio.to_thread(read, *f) for f in zip(real, names, prefixes, strict=True)]
                )
                targets = await commit_targets(self._c, folders, commits, config)
            texts = {f"commit:{c.sha}": self._masked(c.text) for c in commits}
            if pull is not None:
                text = pull["title"] + (f"\n\n{pull['body']}" if pull["body"] else "")
                texts[f"pullrequest:{pull['number']}"] = self._masked(text)
            reader = await self._c._reader()
            stored = await _ops._nodes_by_id(
                reader, self._c.namespace, L_ENTITY, [canonical_entity_id(s) for s in texts]
            )
            state = stored, await _current_versions(reader, self._c.namespace, list(texts))
            synced: list[SyncedSource] = []
            warnings: list[InsertWarning] = []
            for commit in reversed(commits):
                sid = f"commit:{commit.sha}"
                facts = commit_facts(commit, texts[sid][0], targets[commit.sha])
                meta: dict[str, Any] = {
                    "author": commit.author,
                    "parents": commit.parents,
                    "files": sorted(commit.blobs),
                }
                synced.append(await self._source(sid, texts[sid], facts, meta, commit.time, state, warnings))
            if pull is not None:
                sid = f"pullrequest:{pull['number']}"
                facts = pull_request_facts(pull, texts[sid][0], commits)
                synced.append(
                    await self._source(sid, texts[sid], facts, {"number": pull["number"]}, None, state, warnings)
                )
            return SyncResult(sources=sorted(synced, key=lambda s: s.source_id), warnings=warnings)

    def _masked(self, text: str) -> tuple[str, int, int, int | None]:
        """Mask a commit or pull request text with the graph's redactor, as insert.text does.

        @param text (str): the text.
        @return (tuple[str, int, int, int | None]): the masked text, the secrets masked, the private blocks masked, and
            the percent of the text those hide, or None without any.
        """
        rules = self._c._redact
        if rules is None:
            return text, 0, 0, None
        masked, secrets, private = rules.mask(text)
        return masked, secrets, private, rules.private_percent(text) if private else None

    async def _source(
        self,
        source_id: str,
        masked: tuple[str, int, int, int | None],
        facts: dict[str, Any],
        metadata: dict[str, Any],
        event_time: str | None,
        state: tuple[dict[str, dict], dict[str, list[str]]],
        warnings: list[InsertWarning],
    ) -> SyncedSource:
        """Write a commit or pull request source unless its text and digested facts are unchanged.

        @param source_id (str): the source id; a pull request replaces its source, a commit only adds to it.
        @param masked (tuple[str, int, int, int | None]): the source text, masked when the graph redacts, with the
            secrets and private blocks masked and the percent of the text the blocks hide.
        @param facts (dict[str, Any]): the facts, whose first entity carries their digest.
        @param metadata (dict[str, Any]): the source metadata.
        @param event_time (str | None): the ISO 8601 event time, or None.
        @param state (tuple[dict[str, dict], dict[str, list[str]]]): the stored entities by id and the current version
            ids by source, read once per run.
        @param warnings (list[InsertWarning]): the run's warnings, appended to.
        @return (SyncedSource): the source's status, with its insert result when written.
        """
        text, secrets, private, percent = masked
        current = state[1].get(source_id, [])
        stored = state[0].get(canonical_entity_id(source_id))
        version = source_version_id(source_id, content_hash(text.encode("utf-8")))
        digest = facts["entities"][0]["properties"]["digest"]
        same = current == [version]
        if same and stored is not None and decode_entity(stored).properties.get("digest") == digest:
            return SyncedSource(source_id=source_id, status="unchanged", source_version=version)
        replace = source_id.startswith("pullrequest:")
        extraction = Extraction.model_validate(facts)
        extracted = None if same and not replace else await self._c.insert._llm_facts(text, source_id)
        notes: list[InsertWarning] = []
        held: list[HeldFact] = []
        if extracted is not None:
            more, notes, held = extracted
            if self._c._redact is not None:
                more, found, hidden = self._c._redact.mask_quotes(more)
                secrets, private = secrets + found, private + hidden
            keys = ("entities", "relations", "preferences", "decisions")
            extraction = extraction.model_copy(update={k: [*getattr(extraction, k), *getattr(more, k)] for k in keys})
        result = await self._c._apply_facts(
            extraction,
            source_id=source_id,
            parsed_text=text,
            media_type="text/plain",
            metadata=metadata,
            default_event_time=_ops.parse_time(event_time, "event_time"),
            warnings=[*notes, *redacted_warning(secrets, private, percent)],
            extraction=None if extracted is None else "llm",
            replace_source=replace,
            restated=replace,
            held_facts=held,
        )
        warnings.extend(result.warnings)
        return SyncedSource(
            source_id=source_id,
            status="updated" if current else "added",
            source_version=result.source_version,
            source_diff=result.source_diff,
            result=result,
        )

    @_store_call
    @counted("code.impact")
    async def impact(
        self,
        entity_id: str,
        *,
        direction: Literal["in", "out"] = "in",
        types: list[str] | None = None,
        max_depth: int | None = None,
        limit: int = 500,
        as_of: date | str | None = None,
        known_at: date | str | None = None,
        at_commit: str | None = None,
        tests: bool = False,
        **options: Unpack[_NoOptions],
    ) -> ImpactResult:
        """Follow calls from a code entity transitively: what reaches it, or what it reaches, nearest first.

        @param entity_id (str): the declaration or file to start from.
        @param direction (str): "in" for the callers that reach it, "out" for what it reaches.
        @param types (list[str] | None): the relation types to follow; None follows CALLS, CONSTRUCTS, and REFERENCES.
        @param max_depth (int | None): the most hops, or None to follow until nothing new is reached.
        @param limit (int): the most entities to return, nearest first, then by id.
        @param as_of (date | str | None): walk the relations valid at this time, or None for the current ones.
        @param known_at (date | str | None): walk only what the graph held at this time; alone, it also sets as_of.
        @param at_commit (str | None): walk the graph as of this git commit: known_at becomes the end of the last index
            run with a clean work tree at it, or at its nearest indexed ancestor.
        @param tests (bool): list only the entities reached that are in test code, by file path or Rust test module, and
            count only them toward limit.
        @return (ImpactResult): the start, each entity reached with its distance and the relation that first reached
            it, a notice when the start is a file or not code with nothing reached, when it is no longer in the code,
            or when calls named like it were not resolved, and whether limit cut the list; raises NotFoundError when
            the entity does not exist.
        """
        check_options(
            "code.impact",
            options,
            ["direction", "types", "max_depth", "limit", "as_of", "known_at", "at_commit", "tests"],
        )
        entity_id = canonical_entity_id(entity_id)
        follow = await self._follow(direction, types, max_depth, limit, tests)
        at = await self._c._read_at(as_of, known_at, at_commit=at_commit)
        result = await _impact(
            self._c,
            entity_id,
            direction=direction,
            types=follow,
            max_depth=max_depth,
            limit=limit,
            as_of=at,
            bridge=CONSTRUCTION if "CONSTRUCTS" in follow else None,
            keep=in_tests if tests else None,
        )
        result.notices = await _impact_notices(self._c, result, direction, follow, at, tests)
        return result

    @_store_call
    @counted("code.change_impact")
    async def change_impact(
        self,
        changes: str | Mapping[str, Sequence[Sequence[int]]],
        *,
        direction: Literal["in", "out"] = "in",
        types: list[str] | None = None,
        max_depth: int | None = None,
        limit: int = 500,
        as_of: date | str | None = None,
        known_at: date | str | None = None,
        at_commit: str | None = None,
        tests: bool = False,
        **options: Unpack[_NoOptions],
    ) -> ChangeImpactResult:
        """Find the declarations some changed lines fall in, and follow calls from all of them as impact does.

        @param changes (str | Mapping[str, Sequence[Sequence[int]]]): unified diff text, such as git diff prints, or
            each path's changed [start, end] line ranges.
        @param direction (str): "in" for the callers that reach them, "out" for what they reach.
        @param types (list[str] | None): the relation types to follow; None follows CALLS, CONSTRUCTS, and REFERENCES.
        @param max_depth (int | None): the most hops, or None to follow until nothing new is reached.
        @param limit (int): the most entities to return, nearest first, then by id.
        @param as_of (date | str | None): read the graph at this time, or None for now.
        @param known_at (date | str | None): read only what the graph held at this time; alone, it also sets as_of.
        @param at_commit (str | None): read the graph as of this git commit, as impact does.
        @param tests (bool): list only the entities reached that are in test code, by file path or Rust test module, and
            count only them toward limit.
        @return (ChangeImpactResult): the innermost declarations each range overlaps, or the file when none does,
            each entity reached from them, the ids of the declarations the diff deleted, a notice per unknown path or
            range in no declaration, and whether limit cut the list.
        """
        check_options(
            "code.change_impact",
            options,
            ["direction", "types", "max_depth", "limit", "as_of", "known_at", "at_commit", "tests"],
        )
        parsed = read_changes(changes)
        follow = await self._follow(direction, types, max_depth, limit, tests)
        at = await self._c._read_at(as_of, known_at, at_commit=at_commit)
        return await _change_impact(
            self._c,
            parsed,
            direction=direction,
            types=follow,
            max_depth=max_depth,
            limit=limit,
            as_of=at,
            bridge=CONSTRUCTION if "CONSTRUCTS" in follow else None,
            keep=in_tests if tests else None,
        )

    @counted("code.unused")
    async def unused(
        self,
        *,
        limit: int = 500,
        skip_handlers: bool = False,
        skip_tests: bool = False,
        skip_exported: bool = False,
        **options: Unpack[_NoOptions],
    ) -> UnusedResult:
        """List the indexed functions and methods with no incoming CALLS, CONSTRUCTS, or REFERENCES, by id.

        @param limit (int): the most functions to return.
        @param skip_handlers (bool): leave out route handlers.
        @param skip_tests (bool): leave out test code, by file path or Rust test module.
        @param skip_exported (bool): leave out what code outside its file or package can use by its language's rule,
            and a program's main.
        @return (UnusedResult): each function with how many unresolved calls use its name, since it may still be in
            use, and whether limit cut the list.
        """
        check_options("code.unused", options, ["limit", "skip_handlers", "skip_tests", "skip_exported"])
        _limited(limit)
        skips = {"skip_handlers": skip_handlers, "skip_tests": skip_tests, "skip_exported": skip_exported}
        for name, value in skips.items():
            _ops._require_bool(name, value)
        await self._c._ensure_ready()
        types = followed("in", list(IMPACT_TYPES), self._c.schema) or frozenset()
        return await _unused(self._c, types=types, limit=limit, **skips)

    @counted("code.endpoints")
    async def endpoints(self, entity_id: str, *, limit: int = 500, **options: Unpack[_NoOptions]) -> EndpointsResult:
        """List the endpoints whose route handler is a code entity or reaches it, nearest first, then by id.

        @param entity_id (str): the declaration or file to start from.
        @param limit (int): the most endpoints to return.
        @return (EndpointsResult): the start, each endpoint with its nearest handler and how many hops, as impact
            counts them, that handler is from the start, and whether limit cut the list; raises NotFoundError when the
            entity does not exist.
        """
        check_options("code.endpoints", options, ["limit"])
        entity_id = canonical_entity_id(entity_id)
        _limited(limit)
        await self._c._ensure_ready()
        types = followed("in", list(IMPACT_TYPES), self._c.schema) or frozenset()
        return await _endpoints(self._c, entity_id, types=types, limit=limit)

    async def _follow(
        self, direction: str, types: list[str] | None, max_depth: int | None, limit: int, tests: bool
    ) -> frozenset[str]:
        """Check the options of an impact walk and resolve the relation types it follows.

        @param direction (str): "in" or "out".
        @param types (list[str] | None): the relation types to follow, or None for CALLS, CONSTRUCTS, and REFERENCES.
        @param max_depth (int | None): the most hops, or None.
        @param limit (int): the most entities to return.
        @param tests (bool): whether to list only test code.
        @return (frozenset[str]): the relation types to follow; raises ValidationError for a bad option.
        """
        if direction not in ("in", "out"):
            raise ValidationError(f"direction must be one of in, out, got {direction!r}", field="direction")
        await self._c._ensure_ready()
        follow = followed(direction, list(IMPACT_TYPES) if types is None else types, self._c.schema)
        if max_depth is not None:
            _ops._require_int("max_depth", max_depth)
            if max_depth < 1:
                raise ValidationError(f"max_depth must be >= 1, got {max_depth}", field="max_depth")
        _limited(limit)
        _ops._require_bool("tests", tests)
        return frozenset(follow or ())

    async def _unfinished(self) -> list[str]:
        """Read the paths of the files a stopped run was writing or retiring. @return (list[str]): the source ids."""
        reader = await self._c._reader()
        rows = await _ops._nodes_where(reader, self._c.namespace, L_SOURCE_VERSION, "unfinished", [True])
        return sorted({row["source_id"] for row in rows})

    async def _indexed(self) -> dict[str, str]:
        """Read the path of every file entity an earlier run wrote, with those a stopped run left without their
        properties or did not write yet, and those deleted while their source is still current.

        @return (dict[str, str]): each path by file entity id.
        """
        reader = await self._c._reader()
        ns = self._c.namespace
        listed = await _ops._paged(partial(_ops.list_entities, reader, ns, type="File", name=None, placeholder=False))
        paths = {e.id: e.properties.get("path") for e in listed if "digest" in e.properties}
        for row in await _ops._nodes_where(reader, ns, L_EVIDENCE, "source_id", await self._unfinished()):
            stated = _ops.evidence_values(row).get("properties", {})
            if "digest" in stated and stated.get("path") == row["source_id"]:
                paths.setdefault(row["target_id"], row["source_id"])
        marked = await _ops._nodes_where(reader, ns, L_SOURCE_VERSION, "code_index", [True])
        listed_paths = {path for path in paths.values() if isinstance(path, str)}
        for path in sorted({row["source_id"] for row in marked if _ops.retirable(row)} - listed_paths):
            eid = canonical_entity_id(f"file:{path}")
            paths[f"source:{path}" if eid in paths else eid] = path
        return {eid: path for eid, path in paths.items() if isinstance(path, str)}

    async def _claim(self, versions: list[str]) -> None:
        """Mark versions an earlier release of code.index wrote as its own, leaving those another insert wrote to.

        @param versions (list[str]): the current version ids of files whose stored facts are unchanged.
        @return (None): nothing.
        """

        def unmarked(rows: dict[str, dict]) -> list[tuple[str, dict]]:
            """Pick the versions without the mark that hold no settings of another insert.

            @param rows (dict[str, dict]): the version rows by id.
            @return (list[tuple[str, dict]]): the id of each with its marked row.
            """
            others = ("code_index", "replaced_by", "extraction_fingerprint", "applied_json", "facts_state")
            return [
                (version, {**row, "code_index": True})
                for version, row in rows.items()
                if all(row.get(key) is None for key in others)
            ]

        async def mark(tx: GraphPrimitives) -> None:
            """Mark the versions that still qualify. @param tx (GraphPrimitives): the transaction."""
            await _ops.lock_keys(tx, ns, [source_node_id(row["source_id"]) for _, row in found])
            rows = unmarked(await _ops._nodes_by_id(tx, ns, L_SOURCE_VERSION, [version for version, _ in found]))
            await tx.upsert_nodes(ns, L_SOURCE_VERSION, rows)

        ns = self._c.namespace
        found = unmarked(await _ops._nodes_by_id(await self._c._reader(), ns, L_SOURCE_VERSION, versions))
        if found:
            await self._c._in_tx(mark)

    async def _stored_edges(self, models: list[FileModel], edges: list[ResolvedEdge]) -> list[ResolvedEdge]:
        """Drop the edges into a file this run reads but does not write, unless its stored index states their target.

        @param models (list[FileModel]): the parsed files, with ids assigned.
        @param edges (list[ResolvedEdge]): the resolved edges.
        @return (list[ResolvedEdge]): the edges whose target is stored or written by this run.
        """
        context = [model.source.source_id for model in models if model.source.context]
        if not context:
            return edges
        written = {e["id"] for m in models if not m.source.context for e in file_facts(m, [])["entities"]}
        reader = await self._c._reader()
        ns = self._c.namespace
        versions = await _current_versions(reader, ns, context)
        current = {version for held in versions.values() for version in held}
        away = sorted({edge.to_id for edge in edges} - written)
        rows = await _ops._nodes_where(reader, ns, L_EVIDENCE, "target_id", away)
        stored = {row["target_id"] for row in rows if row.get("source_version") in current}
        return [edge for edge in edges if edge.to_id in written or edge.to_id in stored]

    async def _write(
        self,
        facts: list[tuple[FileModel, dict[str, Any]]],
        gone: dict[str, str],
        out: tuple[list[CodeFile], list[InsertWarning], list[CodeSkip]],
    ) -> None:
        """Write each file whose facts or text changed, as a replacement of its source, and skip the rest.

        @param facts (list[tuple[FileModel, dict[str, Any]]]): each parsed file with the facts it states; emptied as
            the files are written, to free their facts.
        @param gone (dict[str, str]): by file entity id, the paths this run did not find; a file that takes over
            such an entity, as after a rename that changes only letter case, retires the old path's source.
        @param out (tuple[list[CodeFile], list[InsertWarning], list[CodeSkip]]): the run's file statuses, warnings, and
            skipped files, appended to.
        """
        files, warnings, skipped = out
        reader = await self._c._reader()
        ns = self._c.namespace
        stored = await _ops._nodes_by_id(reader, ns, L_ENTITY, [model.id for model, _ in facts])
        versions = await _current_versions(reader, ns, [model.source.source_id for model, _ in facts])
        unfinished = set(await self._unfinished())
        same = {
            model.source.source_id
            for model, fact in facts
            if (path := model.source.source_id) not in unfinished
            and versions.get(path) == [source_version_id(path, content_hash(model.source.text.encode("utf-8")))]
            and (props := stored.get(model.id)) is not None
            and decode_entity(props).properties.get("digest") == fact["entities"][0]["properties"]["digest"]
        }
        lost = await _lost_edges(reader, ns, facts, stored, same)
        same -= lost.keys()
        returning = {eid for ids in lost.values() for eid in ids}
        await self._claim([version for path in sorted(same) for version in versions[path]])
        changed = [path for model, _ in facts if (path := model.source.source_id) not in same]
        await _held_sources(reader, ns, changed)
        facts.sort(key=lambda entry: entry[0].id in returning)
        facts.reverse()
        while facts:
            model, fact = facts.pop()
            source = model.source
            path = source.source_id
            current = versions.get(path, [])
            counts = {"entities": len(fact["entities"]), "relations": len(fact["relations"])}
            if path in same:
                files.append(
                    CodeFile(
                        path=path, status="unchanged", language=source.language, source_version=current[0], **counts
                    )
                )
                continue
            for rel in fact["relations"]:
                if rel["type"] in _LAPSING:
                    rel["properties"].setdefault(_LAPSING[rel["type"]], None)
            try:
                result = await self._c._apply_facts(
                    as_extraction(fact),
                    source_id=path,
                    parsed_text=source.text,
                    media_type="text/plain",
                    metadata={"language": source.language},
                    default_event_time=None,
                    replace_source=True,
                    placeholders=True,
                    restated=True,
                    generated=True,
                    guard=partial(_require_own, ns, path),
                    stopped=path in unfinished,
                )
            except _SourceTaken:
                skipped.append(_taken_skip(path))
                continue
            files.append(
                CodeFile(
                    path=path,
                    status="updated" if current else "added",
                    language=source.language,
                    source_version=result.source_version,
                    source_diff=result.source_diff,
                    **counts,
                )
            )
            notes = [w for w in result.warnings if w.code != "placeholder_created"]
            retired = len(result.source_diff.retired) if result.source_diff is not None else 0
            warnings.extend(_retired(path, notes, retired, "no longer states them"))
            if model.id in gone:
                await self._remove([gone.pop(model.id)], out)

    async def _mark(
        self,
        models: list[FileModel],
        commits: list[tuple[str, frozenset[str], frozenset[str]] | None],
        patterns: list[str],
    ) -> None:
        """Record each HEAD commit of the roots, unless a file indexed or indexable under it differs, as a new version.

        @param models (list[FileModel]): the files this run indexed.
        @param commits (list[tuple[str, frozenset[str], frozenset[str]] | None]): per root, its HEAD commit, the paths
            that match it, and the paths deleted from it, or None outside git.
        @param patterns (list[str]): the run's extra ignore patterns.
        @return (None): nothing; at_commit reads the newest version of a commit's source as the commit's known_at.
        """
        dirty = {
            stamp[0] for m in models if (stamp := commits[m.source.root]) is not None and m.source.path not in stamp[1]
        }
        rules = parse_rules("\n".join(patterns), "")
        for stamp in filter(None, commits):
            for path in stamp[2]:
                parts = path.split("/")
                kept = not any(ignored(rules, "/".join(parts[:i]), i < len(parts)) for i in range(1, len(parts) + 1))
                if kept and language_for(parts[-1]) is not None:
                    dirty.add(stamp[0])
        for sha in sorted({stamp[0] for stamp in commits if stamp is not None} - dirty):
            await self._c._apply_facts(
                Extraction(),
                source_id=COMMIT_SOURCE + sha,
                parsed_text=now().isoformat(),
                media_type="text/plain",
                metadata={"commit": sha},
                default_event_time=None,
                replace_source=True,
            )

    async def _remove(self, paths: list[str], out: tuple[list[CodeFile], list[InsertWarning], list[CodeSkip]]) -> None:
        """Retire the sources of indexed files that are gone, linked or left unlinked by a stopped run, keeping one
        that another insert wrote to.

        @param paths (list[str]): the source ids.
        @param out (tuple[list[CodeFile], list[InsertWarning], list[CodeSkip]]): the run's file statuses, warnings, and
            skipped files, appended to.
        """
        files, warnings, skipped = out
        ns = self._c.namespace
        reader = await self._c._reader()
        held = await _held_sources(reader, ns, paths)
        ids = sorted(held)
        taken = set(await _taken(reader, ns, ids, "source_id", ids)) if ids else set()
        mode, caps = self._c._contradiction_for(None, self._c._schema)
        settle = caps if mode in ("supersede", "llm") else None

        async def retire(tx: GraphPrimitives, path: str, at: datetime) -> tuple[list[str], list[InsertWarning]] | None:
            """Retire one source, unless another insert wrote to it.

            @param tx (GraphPrimitives): the transaction.
            @param path (str): the source id.
            @param at (datetime): the time of the write.
            @return (tuple[list[str], list[InsertWarning]] | None): what remove_source returns.
            """
            await self._c._lock_source(tx, path, partial(_require_own, ns, path))
            return await _ops.remove_source(tx, ns, path, at, at, settle, resumes=True)

        for path in paths:
            if path not in held:
                continue
            if path in taken:
                skipped.append(_taken_skip(path))
                continue
            try:
                removed = await self._c._in_tx(partial(retire, path=path, at=now()))
            except _SourceTaken:
                skipped.append(_taken_skip(path))
                continue
            if removed is None:
                continue
            retired, notes = removed
            files.append(CodeFile(path=path, status="removed", source_diff=SourceDiff(retired=retired)))
            notes = [w.model_copy(update={"source_id": path}) for w in notes]
            warnings.extend(_retired(path, notes, len(retired), "was removed"))
