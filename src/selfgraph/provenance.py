from __future__ import annotations

import json
from collections.abc import Iterator, Mapping
from datetime import datetime
from typing import Any

from . import ids as _ids
from ._ops import _require_clean_evidence
from ._serde import (
    L_CHUNK,
    L_SOURCE,
    L_SOURCE_VERSION,
    R_HAS_CHUNK,
    R_HAS_VERSION,
    child_edge_id,
    to_iso,
)
from ._unicode import casefold
from .extraction.chunking import Chunking, chunk_by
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
) -> tuple[str, list[Evidence]]:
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
    @return (tuple[str, list[Evidence]]): the source version id and one source-level evidence (chunk_id None).
    """
    sv = version or _ids.text_version_id(source_id, parsed_text, sizes)
    source_node = _ids.source_node_id(source_id)

    await runner.upsert_node(ns, L_SOURCE, source_node, {"id": source_node, "ns": ns, "source_id": source_id})
    stored = await runner.get_node(ns, L_SOURCE_VERSION, sv)
    if stored is None:
        await runner.upsert_node(
            ns,
            L_SOURCE_VERSION,
            sv,
            {
                "id": sv,
                "ns": ns,
                "source_id": source_id,
                "media_type": media_type,
                "created_at": to_iso(created_at),
                **version_fields(metadata, event_time),
                **({"incomplete": True} if incomplete else {}),
            },
        )
    elif incomplete and not stored.get("incomplete"):
        await runner.upsert_node(ns, L_SOURCE_VERSION, sv, {**stored, "incomplete": True})

    chunks = []
    for chunk in chunk_by(parsed_text, chunking, sizes):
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
    await runner.upsert_nodes(ns, L_CHUNK, chunks)
    await runner.create_edges(
        ns,
        L_SOURCE_VERSION,
        L_CHUNK,
        [(R_HAS_CHUNK, sv, cid, {"ns": ns, "id": child_edge_id(R_HAS_CHUNK, cid), "revision": 1}) for cid, _ in chunks],
    )

    return sv, [Evidence(source_id=source_id, source_version=sv, chunk_id=None)]


async def link_version(
    runner: GraphPrimitives,
    ns: str,
    source_id: str,
    version: str,
    fingerprint: str | None = None,
    incomplete: bool = False,
    fields: Mapping[str, str | None] | None = None,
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
    """
    stored = await runner.get_node(ns, L_SOURCE_VERSION, version) or {}
    changes = {
        **(
            {}
            if fingerprint in (None, stored.get("extraction_fingerprint"))
            else {"extraction_fingerprint": fingerprint}
        ),
        **({"incomplete": None} if stored.get("incomplete") and not incomplete else {}),
        **({} if fields in (None, applied_fields(stored)) else {"applied_json": json.dumps(fields, sort_keys=True)}),
    }
    if stored and changes:
        await runner.upsert_node(ns, L_SOURCE_VERSION, version, {**stored, **changes})
    await runner.create_edge(
        ns,
        R_HAS_VERSION,
        L_SOURCE,
        _ids.source_node_id(source_id),
        L_SOURCE_VERSION,
        version,
        {"ns": ns, "id": child_edge_id(R_HAS_VERSION, version), "revision": 1},
    )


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
