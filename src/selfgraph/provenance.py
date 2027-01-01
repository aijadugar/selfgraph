from __future__ import annotations

import json
from collections import Counter
from collections.abc import Callable, Iterable, Iterator, Mapping
from datetime import datetime
from functools import partial
from typing import Any

from . import _ops
from . import ids as _ids
from ._maintenance import evidence_at
from ._ops import _require_clean_evidence, clear_marks, failed_in_part
from ._serde import (
    L_CHUNK,
    L_EVIDENCE,
    L_SOURCE,
    L_SOURCE_VERSION,
    R_HAS_CHUNK,
    R_HAS_VERSION,
    _dumps,
    _parse_iso,
    _stored_json,
    child_edge_id,
    from_iso,
    now,
    to_iso,
)
from ._unicode import casefold
from .extraction.chunking import Chunk, Chunking, chunk_by
from .models import Evidence, EvidenceInput, Extraction, InsertWarning, QuoteAlignment, QuoteCheck, QuoteDrift
from .protocols import GraphPrimitives


def version_fields(metadata: dict[str, Any] | None, event_time: datetime | None) -> dict[str, str | None]:
    """Serialize an insert's event_time and metadata the way a new source version stores them.

    @param metadata (dict[str, Any] | None): the insert's metadata.
    @param event_time (datetime | None): the insert's event time.
    @return (dict[str, str | None]): the version's event_time and metadata_json properties.
    """
    return {"event_time": to_iso(event_time), "metadata_json": json.dumps(metadata or {}, sort_keys=True, default=str)}


def applied_fields(stored: Mapping[str, Any]) -> dict[str, str | None]:
    """Read the event_time and metadata that the last insert of a stored source version gave.

    @param stored (Mapping[str, Any]): the source version node, empty when it is not stored.
    @return (dict[str, str | None]): the fields as version_fields writes them.
    """
    if stored.get("applied_json"):
        return json.loads(stored["applied_json"])
    return {key: stored.get(key) for key in ("event_time", "metadata_json")}


async def insert_version(
    runner: GraphPrimitives,
    ns: str,
    source_id: str,
    text: str | None,
    sizes: tuple[int, int] | None,
    facts: Extraction,
    replace_source: bool,
) -> str:
    """The version id of an insert: the one of its text, or for insert.facts, which has none, one from its facts.

    Facts that replace the source get the id of their content, whatever order they come in, so other facts are another
    version as another text is. Facts added to it share one version, or get one of their own once that was replaced, as
    evidence of a replaced version does not count.

    @param runner (GraphPrimitives): the graph runner.
    @param ns (str): the namespace.
    @param source_id (str): the source id.
    @param text (str | None): the source text, or None for insert.facts.
    @param sizes (tuple[int, int] | None): the chunk size and overlap from chunk_sizes, or None for the defaults.
    @param facts (Extraction): the facts as given.
    @param replace_source (bool): the insert is the new content of the source.
    @return (str): the version id, the same in both SDKs.
    """
    if text is not None:
        return _ids.text_version_id(source_id, text, sizes)
    from .runtime import dumps, to_jsonable

    rows = {
        kind: sorted(
            dumps({k: v for k, v in to_jsonable(item.model_dump()).items() if v not in (None, [], {})})
            for item in getattr(facts, kind)
        )
        for kind in ("entities", "relations", "preferences", "decisions")
    }
    digest = _ids.content_hash(dumps(rows).encode("utf-8"))
    version = _ids.source_version_id(source_id, digest) if replace_source else _ids.text_version_id(source_id, "")
    count = 0
    while not replace_source and (await runner.get_node(ns, L_SOURCE_VERSION, version) or {}).get("replaced_by"):
        version = _ids.source_version_id(source_id, _ids.content_hash(f"{digest}:{count}".encode()))
        count += 1
    return version


async def record_source(
    runner: GraphPrimitives,
    ns: str,
    *,
    source_id: str,
    parsed_text: str,
    media_type: str,
    metadata: dict[str, Any] | None,
    created_at: datetime,
    event_time: datetime | None = None,
    chunking: Chunking = "tokens",
    incomplete: bool = False,
    sizes: tuple[int, int] | None = None,
    version: str | None = None,
    unfinished: bool = False,
    waits: bool = False,
    code_index: bool = False,
) -> tuple[str, list[Evidence], dict[str, Any]]:
    """Write the source, content-addressed version, and chunks, leaving the version unlinked until link_version.

    @param runner (GraphPrimitives): the graph runner used to write nodes and relationships.
    @param ns (str): the namespace the source belongs to.
    @param source_id (str): the stable id of the source.
    @param parsed_text (str): the parsed document text to chunk and record.
    @param media_type (str): the media type of the source content.
    @param metadata (dict[str, Any] | None): optional metadata stored on the version.
    @param created_at (datetime): the insert timestamp; content stored before keeps every field of its first insert.
    @param event_time (datetime | None): when the content took effect, stored on the version node when set.
    @param chunking (Chunking): "tokens", or "markdown" to split on headings and store each chunk's section.
    @param incomplete (bool): a chunk failed extraction, so the version is marked incomplete until link_version.
    @param sizes (tuple[int, int] | None): the chunk size and overlap from chunk_sizes, or None for the defaults.
    @param version (str | None): the version id from insert_version, or None for the one of the text.
    @param unfinished (bool): mark the version unfinished until link_version, so code.index resumes a stopped write.
    @param waits (bool): the text is saved without its facts, so the version is marked waiting for them.
    @param code_index (bool): code.index writes the version, which is marked its own unless another insert wrote it too.
        Any other insert takes that mark off until the version is replaced or retired, so the index never replaces or
        retires what it stored.
    @return (tuple[str, list[Evidence], dict[str, Any]]): the source version id, one source-level evidence (chunk_id
        None), and the version row as written.
    """
    _ids._require_id_size("source", source_id)
    sv = version or _ids.text_version_id(source_id, parsed_text, sizes)
    source_node = _ids.source_node_id(source_id)

    await runner.upsert_node(ns, L_SOURCE, source_node, {"id": source_node, "ns": ns, "source_id": source_id})
    split = chunk_by(parsed_text, chunking, sizes)
    stored = await runner.get_node(ns, L_SOURCE_VERSION, sv)
    marks = {k: True for k, held in (("incomplete", incomplete), ("unfinished", unfinished)) if held}
    shared = stored is not None and stored.get("code_index") is False and stored.get("replaced_by") is None
    if code_index and not shared:
        marks["code_index"] = True
    elif stored is not None and stored.get("code_index") and not code_index:
        stored = {**stored, "code_index": False}
        await runner.upsert_node(ns, L_SOURCE_VERSION, sv, stored)
    waiting = {}
    if waits:
        waiting = _waiting_fields(parsed_text, split, chunking, sizes, created_at, failed_in_part(stored or {}))
    if stored is None:
        await runner.upsert_node(
            ns,
            L_SOURCE_VERSION,
            sv,
            stored := {
                "id": sv,
                "ns": ns,
                "source_id": source_id,
                "media_type": media_type,
                "created_at": to_iso(created_at),
                **version_fields(metadata, event_time),
                **marks,
                **waiting,
            },
        )
    elif waits:
        stored = {**stored, **waiting, "extraction_fingerprint": None}
        await runner.upsert_node(ns, L_SOURCE_VERSION, sv, stored)
    elif any(not stored.get(mark) for mark in marks):
        await runner.upsert_node(ns, L_SOURCE_VERSION, sv, stored := {**stored, **marks})

    chunks = []
    for chunk in split:
        cid = _ids.chunk_id(sv, chunk.index)
        chunks.append(
            (
                cid,
                {
                    "id": cid,
                    "ns": ns,
                    "index": chunk.index,
                    "text": chunk.text,
                    "start_offset": chunk.start_offset,
                    "end_offset": chunk.end_offset,
                    **({} if chunk.section is None else {"section": chunk.section}),
                },
            )
        )
    await _write_chunks(runner, ns, sv, chunks)

    return sv, [Evidence(source_id=source_id, source_version=sv, chunk_id=None)], stored


async def _write_chunks(runner: GraphPrimitives, ns: str, version: str, chunks: list[tuple[str, dict]]) -> None:
    """Write the chunks of a source version and link them to it.

    @param runner (GraphPrimitives): the graph runner.
    @param ns (str): the namespace.
    @param version (str): the source version id.
    @param chunks (list[tuple[str, dict]]): the chunk ids and properties.
    @return (None): nothing.
    """
    await runner.upsert_nodes(ns, L_CHUNK, chunks)
    edges = [
        (R_HAS_CHUNK, version, cid, {"ns": ns, "id": child_edge_id(R_HAS_CHUNK, cid), "revision": 1})
        for cid, _ in chunks
    ]
    await runner.create_edges(ns, L_SOURCE_VERSION, L_CHUNK, edges)


def _waiting_fields(
    text: str, chunks: list[Chunk], chunking: Chunking, sizes: tuple[int, int] | None, since: datetime, partial: bool
) -> dict[str, Any]:
    """Describe a text saved without its facts, with what a later build needs beyond the passages.

    @param text (str): the text as stored.
    @param chunks (list[Chunk]): its passages, in order.
    @param chunking (Chunking): how it was split.
    @param sizes (tuple[int, int] | None): the chunk size and overlap, or None for the defaults.
    @param since (datetime): when it was saved.
    @param partial (bool): the version holds the facts of an extraction that failed in part.
    @return (dict[str, Any]): the version properties.
    """
    gaps, end = [], 0
    for start, stop in [*((c.start_offset, c.end_offset) for c in chunks), (len(text), len(text))]:
        if start > end:
            gaps.append([end, text[end:start]])
        end = max(end, stop)
    settings = _dumps({"chunking": chunking, "gaps": gaps, "sizes": sizes, **({"partial": True} if partial else {})})
    return {"incomplete": True, "facts_state": "waiting", "facts_since": to_iso(since), "facts_json": settings}


async def link_version(
    runner: GraphPrimitives,
    ns: str,
    source_id: str,
    version: str,
    fingerprint: str | None = None,
    incomplete: bool = False,
    fields: Mapping[str, str | None] | None = None,
    waits: bool = False,
    recorded: Mapping[str, Any] | None = None,
) -> None:
    """Stamp and link a recorded version to its source as the insert's last writes, so a failed insert is retried.

    @param runner (GraphPrimitives): the graph runner used to write the relationship.
    @param ns (str): the namespace the source belongs to.
    @param source_id (str): the stable id of the source.
    @param version (str): the source version id record_source returned.
    @param fingerprint (str | None): the extraction settings that produced the facts, stored on the version when set.
    @param incomplete (bool): a chunk failed extraction; False clears the incomplete mark a failed chunk left.
    @param fields (Mapping[str, str | None] | None): the insert's version_fields, stored apart from the version's own
        when they differ from the last applied ones, so the same insert is seen as unchanged next time.
    @param waits (bool): the text was saved without its facts, so the waiting mark stays.
    @param recorded (Mapping[str, Any] | None): the row record_source wrote, for a held group that cannot read it.
    """
    stored = await runner.get_node(ns, L_SOURCE_VERSION, version) or recorded or {}
    changes = {
        **(
            {}
            if fingerprint in (None, stored.get("extraction_fingerprint"))
            else {"extraction_fingerprint": fingerprint}
        ),
        **({"incomplete": None} if stored.get("incomplete") and not (incomplete or waits) else {}),
        **({"unfinished": None} if stored.get("unfinished") and not waits else {}),
        **({} if fields in (None, applied_fields(stored)) else {"applied_json": json.dumps(fields, sort_keys=True)}),
    }
    if stored.get("facts_state") is not None and not waits:
        if incomplete:
            changes |= {"facts_state": "failed"}
        else:
            await clear_marks(runner, ns, [{**stored, **changes}])
            changes = {}
    if stored and changes:
        await runner.upsert_node(ns, L_SOURCE_VERSION, version, {**stored, **changes})
    props = {"ns": ns, "id": child_edge_id(R_HAS_VERSION, version), "revision": 1}
    await runner.create_edges(
        ns, L_SOURCE, L_SOURCE_VERSION, [(R_HAS_VERSION, _ids.source_node_id(source_id), version, props)]
    )


async def _versions_by_source(runner: GraphPrimitives, ns: str, source_ids: list[str]) -> dict[str, list[dict]]:
    """Read every version node of some sources, linked or not.

    @param runner (GraphPrimitives): the graph runner.
    @param ns (str): the namespace.
    @param source_ids (list[str]): the source ids.
    @return (dict[str, list[dict]]): the version rows of each source that has any.
    """
    found: dict[str, list[dict]] = {}
    for row in await _ops._nodes_where(runner, ns, L_SOURCE_VERSION, "source_id", source_ids):
        found.setdefault(row["source_id"], []).append(row)
    return found


def _can_move(old: list[dict], new: list[dict], source: str, target: str) -> bool:
    """Whether a source's only unreplaced version can move to a source that has none, or whose move stopped just
    before the old version was marked replaced: the new version was last held back by the old one, which has no
    replacement by it from that time.

    @param old (list[dict]): the version rows of the source the text moves from.
    @param new (list[dict]): the version rows of the source it moves to.
    @param source (str): the version id of the text under the old source.
    @param target (str): the version id of the text under the new source.
    @return (bool): True when the move can start or finish.
    """
    if _ops._unreplaced(old) != [source]:
        return False
    live = _ops._unreplaced(new)
    if live != [target]:
        return not live
    history = _stored_json(next(r for r in new if r["id"] == target), "replacements_json", [], list)
    if not history or history[-1]["by"] != source:
        return False
    marks = _stored_json(next(r for r in old if r["id"] == source), "replacements_json", [], list)
    return all((r["by"], r["known_at"]) != (target, history[-1]["until"]) for r in marks)


async def find_moves(
    runner: GraphPrimitives,
    ns: str,
    digests: Mapping[str, str],
    unread: Iterable[str],
    gone: list[str],
    fresh: Callable[[str, Mapping[str, Any]], bool],
) -> dict[str, str]:
    """Match each new source to the one gone source that held its text, when no other source has that text.

    A gone source with evidence recorded by hand does not match, since that evidence has no version to move with. Nor
    does a new one that held the text before with other facts or passages, which the move would make current again.

    @param runner (GraphPrimitives): the graph runner.
    @param ns (str): the namespace.
    @param digests (Mapping[str, str]): each given source id with its text_digest.
    @param unread (Iterable[str]): the source ids still there whose text was not given.
    @param gone (list[str]): the source ids that are gone.
    @param fresh (Callable[[str, Mapping[str, Any]], bool]): whether a stored version has this run's extraction
        settings, and the event time and metadata given for the new source id.
    @return (dict[str, str]): each moved source's new id with its old one.
    """
    old = await _versions_by_source(runner, ns, gone)
    held = {source_id: live for source_id, rows in old.items() if (live := _ops._unreplaced(rows))}
    if not held:
        return {}
    new = await _versions_by_source(runner, ns, list(digests))
    given = Counter(digests.values())
    moves: dict[str, str] = {}
    for source_id, digest in digests.items():
        rows = new.get(source_id, [])
        if given[digest] > 1 or any(not r.get("replaced_by") and not r.get("replacements_json") for r in rows):
            continue
        found = [s for s, live in held.items() if _ids.source_version_id(s, digest) in live]
        if len(found) == 1:
            source, target = (_ids.source_version_id(s, digest) for s in (found[0], source_id))
            stored = next(r for r in old[found[0]] if r["id"] == source)
            if fresh(source_id, stored) and _can_move(old[found[0]], rows, source, target):
                moves[source_id] = found[0]
    copies = {_ids.source_version_id(s, digests[m]): m for s in (unread if moves else ()) for m in moves}
    stored_copies = await _ops._nodes_by_id(runner, ns, L_SOURCE_VERSION, list(copies))
    copied = {copies[sv] for sv, row in stored_copies.items() if row.get("replaced_by") is None}
    manual = [f"{source_id}:manual" for source_id in moves.values()]
    by_hand = {r["source_id"] for r in await _ops._nodes_where(runner, ns, L_EVIDENCE, "source_version", manual)}
    out = {}
    for moved, source_id in moves.items():
        if moved in copied or source_id in by_hand:
            continue
        source, target = (_ids.source_version_id(s, digests[moved]) for s in (source_id, moved))
        row = next((r for r in new.get(moved, []) if r["id"] == target), None)
        if not await _holds_more(runner, ns, source_id, source, row):
            out[moved] = source_id
    return out


async def _version_evidence(runner: GraphPrimitives, ns: str, source_id: str, version: str) -> list[dict]:
    """Read the evidence rows of one version of a source.

    @param runner (GraphPrimitives): the graph runner.
    @param ns (str): the namespace.
    @param source_id (str): the source id.
    @param version (str): the version id.
    @return (list[dict]): the rows, ordered by id.
    """
    equals = {"source_id": source_id, "source_version": version}
    return await _ops._paged(partial(runner.match_nodes, ns, L_EVIDENCE, equals=equals), _ops._BATCH)


async def _version_chunks(runner: GraphPrimitives, ns: str, version: str) -> dict[int, dict]:
    """Read the passages of one source version.

    @param runner (GraphPrimitives): the graph runner.
    @param ns (str): the namespace.
    @param version (str): the version id.
    @return (dict[int, dict]): each passage's properties without its id, by index.
    """
    edges = await _ops._edges_into(runner, ns, L_SOURCE_VERSION, L_CHUNK, "from_in", [version], type=R_HAS_CHUNK)
    rows = await _ops._nodes_by_id(runner, ns, L_CHUNK, [e["to_id"] for e in edges])
    return {int(row["index"]): {k: v for k, v in row.items() if k != "id"} for row in rows.values()}


async def _holds_more(runner: GraphPrimitives, ns: str, old: str, version: str, target: dict | None) -> bool:
    """Whether a retired version of the text under the new source has evidence or passages the moved one does not.

    @param runner (GraphPrimitives): the graph runner.
    @param ns (str): the namespace.
    @param old (str): the source id that is gone.
    @param version (str): its version id.
    @param target (dict | None): the version stored under the new source id, or None.
    @return (bool): False too when the target is current or holds what a stopped run of this move copied.
    """
    if target is None or target.get("replaced_by") in (None, version):
        return False
    copies = dict(_copies(await _version_evidence(runner, ns, old, version), target["source_id"], target["id"]))
    for row in await _version_evidence(runner, ns, target["source_id"], target["id"]):
        if row["id"] not in copies or row.get("values_json") != copies[row["id"]].get("values_json"):
            return True
    chunks = await _version_chunks(runner, ns, version)
    return any(chunks.get(i) != chunk for i, chunk in (await _version_chunks(runner, ns, target["id"])).items())


async def move_source(runner: GraphPrimitives, ns: str, old: str, new: str, digest: str) -> bool:
    """Move the only current version of a source that is gone to a new source id, with its passages and evidence.

    The new version is written as replaced by the old one, so nothing counts it until its passages, evidence, and link
    are stored. It is then made current, and the old version is marked replaced by it last, from the same time, which is
    after the last copy was written, so no known_at read finds neither. Stopped at any write, the old version is still
    current, so running the move again finishes it. The old version keeps its own passages and
    evidence for as_of and known_at reads.

    @param runner (GraphPrimitives): the graph runner.
    @param ns (str): the namespace.
    @param old (str): the source id that is gone.
    @param new (str): the source id that has its text now.
    @param digest (str): the text_digest of that text.
    @return (bool): False, with nothing written, when the stored versions no longer allow the move.
    """
    _ids._require_id_size("source", new)
    await _ops.lock_keys(runner, ns, [_ids.source_node_id(old), _ids.source_node_id(new)])
    source_id, target_id = (_ids.source_version_id(s, digest) for s in (old, new))
    rows = await _versions_by_source(runner, ns, [old, new])
    source = next((r for r in rows.get(old, []) if r["id"] == source_id), None)
    target = next((r for r in rows.get(new, []) if r["id"] == target_id), None)
    if source is None:
        return False
    if target is not None and not target.get("replaced_by") and source.get("replaced_by") == target_id:
        return True
    if not _can_move(rows[old], rows.get(new, []), source_id, target_id):
        return False
    if await _holds_more(runner, ns, old, source_id, target):
        return False
    source, target = _ops.finished(source), None if target is None else _ops.finished(target)
    evidence = await _version_evidence(runner, ns, old, source_id)
    targets = _ops._dedup_list(row["target_id"] for row in evidence)
    await _ops.lock_hubs(runner, ns, targets)
    await _ops._drop_witnesses(runner, ns, targets)
    if target is None or target.get("replaced_by"):
        since = await _copy_version(runner, ns, source, target, new, target_id, evidence)
    else:
        copied = await _copy_evidence(runner, ns, evidence, new, target_id)
        since = await _make_current(runner, ns, target, copied)
    history = _stored_json(source, "replacements_json", [], list)
    history.append({"at": since, "by": target_id, "known_at": since, "until": None})
    mark = {**source, "replaced_at": since, "replaced_by": target_id, "replacements_json": _dumps(history)}
    support = await _ops._nodes_where(runner, ns, L_EVIDENCE, "target_id", targets)
    live = await _ops._live_sources(runner, ns, support, {source_id: mark})
    await _ops._write_source_counts(runner, ns, {t: len(live.get(t, ())) for t in targets})
    await runner.upsert_node(ns, L_SOURCE_VERSION, source_id, mark)
    return True


async def _copy_version(
    runner: GraphPrimitives,
    ns: str,
    source: dict[str, Any],
    target: dict[str, Any] | None,
    new: str,
    version: str,
    evidence: list[dict],
) -> str:
    """Store a version under another source id with its passages and evidence, and make it current as the last write.

    @param runner (GraphPrimitives): the graph runner.
    @param ns (str): the namespace.
    @param source (dict[str, Any]): the stored version to copy.
    @param target (dict[str, Any] | None): the replaced version stored under the new source id, or None.
    @param new (str): the new source id.
    @param version (str): the version id under the new source id.
    @param evidence (list[dict]): the evidence rows of the stored version.
    @return (str): when it became current.
    """
    stamp = to_iso(now())
    history = _stored_json(target or {}, "replacements_json", [], list)
    if target is None or target["replaced_by"] != source["id"]:
        start = stamp if target is not None else source.get("event_time") or source["created_at"]
        if history:
            history[-1].update(until=stamp, valid_until=stamp)
        history.append({"at": start, "by": source["id"], "known_at": stamp, "until": None})
    applied = applied_fields(source)
    base = target or {**source, "id": version, "source_id": new, "created_at": stamp}
    row = {
        **base,
        "extraction_fingerprint": source["extraction_fingerprint"],
        **({"incomplete": None} if base.get("incomplete") else {}),
        **({"code_index": False} if base.get("code_index") else {}),
        **({} if applied == applied_fields(base) else {"applied_json": json.dumps(applied, sort_keys=True)}),
        "replaced_at": history[-1]["at"],
        "replaced_by": source["id"],
        "replacements_json": _dumps(history),
    }
    node = _ids.source_node_id(new)
    held = await runner.get_node(ns, L_SOURCE, _ids.source_node_id(source["source_id"])) or {"ns": ns}
    await runner.upsert_node(ns, L_SOURCE, node, {**held, "id": node, "source_id": new})
    await runner.upsert_node(ns, L_SOURCE_VERSION, version, row)

    chunks = [
        (cid := _ids.chunk_id(version, i), {**chunk, "id": cid})
        for i, chunk in (await _version_chunks(runner, ns, source["id"])).items()
    ]
    await _write_chunks(runner, ns, version, chunks)

    await _copy_evidence(runner, ns, evidence, new, version)
    await link_version(runner, ns, new, version)
    return await _make_current(runner, ns, row, now())


async def _make_current(runner: GraphPrimitives, ns: str, row: dict[str, Any], at: datetime | None) -> str:
    """Make a copied version current from a time, or from later when it already is.

    @param runner (GraphPrimitives): the graph runner.
    @param ns (str): the namespace.
    @param row (dict[str, Any]): the version as stored, last replaced by the one it was copied from.
    @param at (datetime | None): when its last copied evidence was written, or None when it has none.
    @return (str): when it became current.
    """
    history = _stored_json(row, "replacements_json", [], list)
    until = from_iso(history[-1]["until"])
    if until is not None and (at is None or at <= until):
        return history[-1]["until"]
    history[-1].update(until=to_iso(at), valid_until=to_iso(at))
    current = {"replaced_at": None, "replaced_by": None, "replacements_json": _dumps(history)}
    await runner.upsert_node(ns, L_SOURCE_VERSION, row["id"], {**row, **current})
    return history[-1]["until"]


def _copies(evidence: list[dict], new: str, version: str) -> list[tuple[str, dict]]:
    """Point the evidence of a stored version at the same text's version of another source.

    @param evidence (list[dict]): the evidence rows of the stored version.
    @param new (str): the other source id.
    @param version (str): the version id under the other source.
    @return (list[tuple[str, dict]]): the rows to write, each with its id.
    """
    copies = []
    for item in evidence:
        cid, prefix = item.get("chunk_id"), f"{item['source_version']}:"
        if cid and cid.startswith(prefix):
            cid = f"{version}:{cid.removeprefix(prefix)}"
        moved = {**item, "source_id": new, "source_version": version, "chunk_id": cid}
        copies.append(evidence_at(moved, item["target_id"]))
    return copies


async def _copy_evidence(
    runner: GraphPrimitives, ns: str, evidence: list[dict], new: str, version: str
) -> datetime | None:
    """Record the evidence of a stored version under the same text's version of another source.

    @param runner (GraphPrimitives): the graph runner.
    @param ns (str): the namespace.
    @param evidence (list[dict]): the evidence rows of the stored version.
    @param new (str): the other source id.
    @param version (str): the version id under the other source.
    @return (datetime | None): when the newest of the rows was written, or None without any.
    """
    copies = _copies(evidence, new, version)
    stored = await _ops._nodes_by_id(runner, ns, L_EVIDENCE, [evid for evid, _ in copies])
    stamp = to_iso(now())
    for evid, row in copies:
        row["created_at"] = stored.get(evid, {}).get("created_at") or stamp
    if copies:
        await runner.upsert_nodes(ns, L_EVIDENCE, copies)
    return max((_parse_iso(row["created_at"]) for _, row in copies), default=None)


def _folded(text: str) -> tuple[str, list[int]]:
    """Casefold a text and turn each run of whitespace into one space, keeping where every character came from.

    @param text (str): the text.
    @return (tuple[str, list[int]]): the folded text, and for each of its characters the offset it came from.
    """
    out: list[str] = []
    at: list[int] = []
    for offset, char in enumerate(text):
        if char.isspace():
            if out and out[-1] == " ":
                continue
            folded = " "
        else:
            folded = casefold(char)
        out.extend(folded)
        at.extend([offset] * len(folded))
    return "".join(out), at


def _quote_spots(folded: str, at: list[int], quote: str) -> Iterator[tuple[int, int]]:
    """Yield every place a folded text holds a quote, ignoring case and runs of whitespace.

    @param folded (str): the folded text.
    @param at (list[int]): the source offset of each folded character.
    @param quote (str): the quote as given.
    @return (Iterator[tuple[int, int]]): the start and end offsets in the source text, in order.
    """
    wanted = _folded(quote)[0].strip()
    pos = folded.find(wanted) if wanted else -1
    while pos >= 0:
        stop = pos + len(wanted)
        if (pos == 0 or at[pos - 1] != at[pos]) and (stop == len(at) or at[stop] != at[stop - 1]):
            yield at[pos], at[stop - 1] + 1
        pos = folded.find(wanted, pos + 1)


def _find_quote(folded: str, at: list[int], quote: str, start: int | None, end: int | None) -> tuple[int, int] | None:
    """Find a quote in a folded text, ignoring case and runs of whitespace.

    @param folded (str): the folded text.
    @param at (list[int]): the source offset of each folded character.
    @param quote (str): the quote as given.
    @param start (int | None): the start offset the caller gave; between repeats, the one starting nearest it wins.
    @param end (int | None): the end offset the caller gave; without a start, the repeat ending nearest it wins.
    @return (tuple[int, int] | None): the start and end offsets in the source text, or None when it is not there.
    """
    side, near = (0, start) if start is not None else (1, end)
    best = None
    for found in _quote_spots(folded, at, quote):
        if best is None or (near is not None and abs(found[side] - near) < abs(best[side] - near)):
            best = found
        if near is None or found[side] >= near:
            break
    return best


def locate_quote(text: str, quote: str) -> tuple[int, int, QuoteAlignment] | None:
    """Find a quote in a text, word for word first, then ignoring case and runs of whitespace.

    @param text (str): the text.
    @param quote (str): the quote as given.
    @return (tuple[int, int, QuoteAlignment] | None): the start and end offsets and how it matched, or None when the
        text does not hold it.
    """
    wanted = quote.strip()
    start = text.find(wanted)
    if start >= 0:
        return start, start + len(wanted), "exact"
    found = _find_quote(*_folded(text), wanted, None, None)
    return None if found is None else (*found, "normalized")


def _quote_drift(text: str, folded: str, at: list[int], relation_id: str, ev: Evidence) -> QuoteDrift | None:
    """Tell how a stored quote drifted from the current text of its source.

    @param text (str): the current text.
    @param folded (str): the folded text.
    @param at (list[int]): the source offset of each folded character.
    @param relation_id (str): the relation the evidence backs.
    @param ev (Evidence): the stored evidence, with a quote.
    @return (QuoteDrift | None): the drift, or None when the quote is still where it was.
    """
    quote, start, end = ev.quote or "", ev.start_offset, ev.end_offset
    if start is not None and end is not None and _folded(text[start:end])[0].strip() == _folded(quote)[0].strip():
        return None
    placed = start is not None or end is not None
    spots: list[tuple[int, int]] = []
    for spot in _quote_spots(folded, at, quote):
        if placed and start in (None, spot[0]) and end in (None, spot[1]):
            return None
        if len(spots) < 2:
            spots.append(spot)
        if len(spots) == 2 and (spot[1] > (end or 0) if start is None else spot[0] > start):
            break
    if len(spots) == 1:
        if not placed:
            return None
        moved = spots[0]
        return QuoteDrift(
            relation_id=relation_id, status="moved", evidence=ev, start_offset=moved[0], end_offset=moved[1]
        )
    if spots:
        return QuoteDrift(relation_id=relation_id, status="ambiguous", evidence=ev)
    place = start if start is not None else (end or 0) - 1
    held = 0 <= place < len(text)
    return QuoteDrift(relation_id=relation_id, status="changed" if held else "gone", evidence=ev)


def quote_check(source_id: str, text: str, cited: list[tuple[str, Evidence]]) -> QuoteCheck:
    """Compare the stored quotes of a source with its current text.

    @param source_id (str): the source id.
    @param text (str): the current text, normalized and masked as an insert stores it.
    @param cited (list[tuple[str, Evidence]]): each relation id with an evidence record that quotes the source.
    @return (QuoteCheck): how many quotes are intact, and the ones that drifted in the order given.
    """
    folded, at = _folded(text)
    found = [_quote_drift(text, folded, at, rid, ev) for rid, ev in cited]
    drifted = [drift for drift in found if drift is not None]
    return QuoteCheck(source_id=source_id, intact=len(found) - len(drifted), drifted=drifted)


def check_quotes(
    facts: Extraction, source_id: str, text: str, chunking: Chunking, sizes: tuple[int, int] | None
) -> tuple[Extraction, list[InsertWarning]]:
    """Locate every relation evidence quote that cites an inserted text, and drop the ones the text does not hold.

    @param facts (Extraction): the facts inserted with the text.
    @param source_id (str): the source the text is stored under.
    @param text (str): the text as stored.
    @param chunking (Chunking): how the text is chunked.
    @param sizes (tuple[int, int] | None): the chunk size and overlap from chunk_sizes, or None for the defaults.
    @return (tuple[Extraction, list[InsertWarning]]): the facts with each found quote's text, chunk, and offsets taken
        from the source, and a "quote_not_in_source" warning per quote that was dropped.
    """
    cited = [ev for rel in facts.relations for ev in rel.evidence if ev.source_id == source_id and ev.quote]
    if not cited:
        return facts, []
    folded, at = _folded(text)
    version = _ids.text_version_id(source_id, text, sizes)
    chunks = chunk_by(text, chunking, sizes)
    warnings: list[InsertWarning] = []

    def locate(ev: EvidenceInput) -> EvidenceInput:
        if ev.source_id != source_id or not ev.quote:
            return ev
        _require_clean_evidence(ev)
        found = _find_quote(folded, at, ev.quote, ev.start_offset, ev.end_offset)
        if found is None:
            message = (
                f"quote {ev.quote!r} is not in the text of source {source_id!r}; the relation was stored without it"
            )
            warnings.append(InsertWarning(code="quote_not_in_source", message=message, source_id=source_id))
            return ev.model_copy(
                update={"quote": None, "chunk_id": None, "start_offset": None, "end_offset": None, "alignment": None}
            )
        start, end = found
        chunk = next((c for c in chunks if c.start_offset <= start and end <= c.end_offset), None)
        return ev.model_copy(
            update={
                "quote": text[start:end],
                "chunk_id": None if chunk is None else _ids.chunk_id(version, chunk.index),
                "start_offset": start,
                "end_offset": end,
                "alignment": (ev.alignment or "exact") if text[start:end] == ev.quote else "normalized",
            }
        )

    relations = [rel.model_copy(update={"evidence": [locate(ev) for ev in rel.evidence]}) for rel in facts.relations]
    return facts.model_copy(update={"relations": relations}), warnings
