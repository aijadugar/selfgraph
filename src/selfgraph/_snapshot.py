from __future__ import annotations

import json
from collections.abc import Callable, Iterable, Mapping, Sequence
from contextvars import ContextVar
from functools import partial
from hashlib import sha256
from math import isfinite
from typing import Any, cast

from pydantic import BaseModel

from . import _ops
from ._serde import (
    EDGE_TYPES,
    L_CHUNK,
    L_CODE_INDEX,
    L_EDGE_KEY,
    L_ENTITY,
    L_ENTITY_KEY,
    L_EVIDENCE,
    L_MERGE,
    L_MERGE_ENTRY,
    L_PROFILE,
    L_SCHEDULE,
    L_SCHEMA,
    L_SOURCE,
    L_SOURCE_COUNT,
    L_SOURCE_VERSION,
    L_STEP,
    L_TOMBSTONE,
    L_TRACE,
    L_WRITE_GENERATION,
    LABELS,
    R_HAS_PROFILE,
    _stored_json,
    decode_entity,
    decode_evidence,
    decode_source_version,
    decode_tombstone,
    decode_trace,
    encode_evidence_props,
    from_iso,
    preference_stance_of,
)
from .errors import StoreError, ValidationError, inconsistent_snapshot
from .ids import evidence_id, type_name
from .models import Evidence, SnapshotEdge, SnapshotEnd, SnapshotHeader, SnapshotImport, SnapshotNode, SnapshotRow
from .protocols import GraphPrimitives
from .schema import Schema, as_schema

SNAPSHOT_VERSION = 1
_MAX_COUNT = 1_000_000
_DERIVED_LABELS = (L_WRITE_GENERATION, L_SOURCE_COUNT, L_CODE_INDEX)
_SNAPSHOT_LABELS = tuple(label for label in LABELS if label not in (L_EDGE_KEY, L_ENTITY_KEY, *_DERIVED_LABELS))


def _decode_schema(props: dict[str, Any]) -> Schema | None:
    """Decode a schema node.

    @param props (dict[str, Any]): the node's props.
    @return (Schema | None): the schema, or None when the node holds no document.
    """
    return as_schema(_stored_json(props, "schema_json", None, dict))


_NODE_DECODERS = {
    L_ENTITY: decode_entity,
    L_EVIDENCE: decode_evidence,
    L_SCHEMA: _decode_schema,
    L_SOURCE_VERSION: decode_source_version,
    L_TOMBSTONE: decode_tombstone,
    L_TRACE: partial(decode_trace, steps=[]),
}
_FIELD_CHECKS: dict[str, tuple[str, Callable[[Any], object]]] = {
    field: (holds, check)
    for holds, check, fields in (
        (
            "a string",
            lambda value: isinstance(value, str),
            "type name text section title summary rationale status key kind cause reason note actor quote alignment "
            "media_type source_id source_version chunk_id target_id merge_id merge_to retype_to survivor_id "
            "absorbed_id relation_id subject_entity about_entity actor_entity outcome_entity from_entity to_entity "
            "replaced_by invalidated_by certified_by sync_folder sync_path",
        ),
        ("a whole number", int, "index DecisionStep.order seq revision"),
        ("a whole number", lambda value: int("0" if value == "" else value), "source_count"),
        (
            f"a whole number up to {_MAX_COUNT}",
            lambda value: int("0" if value == "" else value) <= _MAX_COUNT,
            "source_entries rewrite_entries",
        ),
        (f"a whole number up to {_MAX_COUNT}", lambda value: int(value) <= _MAX_COUNT, "month"),
        (
            "a whole number",
            lambda value: _is_number(value) and value % 1 == 0,
            "start_offset end_offset",
        ),
        ("a finite number", lambda value: isfinite(float(value)), "relevance strength"),
        ("a number", lambda value: _is_number(value), "confidence"),
        ("a number", lambda value: float("0" if value == "" else value), "EntityMerge.confidence"),
        (
            "a list of numbers",
            lambda value: isinstance(value, list) and [float(x) for x in value if x is not None],
            "vector",
        ),
        ("a list of strings", lambda value: isinstance(value, list) and _all_strings(value), "aliases via"),
        (
            "an ISO 8601 date or time",
            from_iso,
            "created_at updated_at deleted_at event_time invalidated_at invalidated_known_at relevance_at certified_at "
            "replaced_at reverted_at direct_at ended_at sourced_from",
        ),
        (
            "a JSON object",
            lambda value: _json_of(value, dict),
            "properties_json metadata_json absorbed_json values_json source_aliases_json",
        ),
        (
            "the text of a JSON object",
            lambda value: isinstance(value, str) and _json_of(value, dict),
            "applied_json undo_json",
        ),
        (
            "a JSON array",
            lambda value: _json_of(value, list),
            "status_history_json certifications_json corrections_json",
        ),
        (
            "a JSON array of objects",
            lambda value: all(isinstance(item, dict) for item in _json_of(value, list)),
            "versions_json replacements_json",
        ),
        ("the text of a JSON array", lambda value: isinstance(value, str) and _json_of(value, list), "history_json"),
        (
            "a JSON object of strings",
            lambda value: _all_strings(_json_of(value, dict).values()),
            "external_ids_json ids",
        ),
        (
            "a JSON array of strings",
            lambda value: _all_strings(_json_of(value, list)),
            "alternative_entities_json matched_json added_aliases_json replaced_aliases_json added_external_ids_json "
            "added_properties_json",
        ),
        ("'source' or 'rewrite'", lambda value: value in ("source", "rewrite"), "EntityMergeEntry.kind"),
        ("a JSON string", lambda value: isinstance(_json_of(value), str), "source.value_json"),
        (
            "a JSON object with a kind and an id",
            lambda value: _is_rewrite(_json_of(value, dict)),
            "rewrite.value_json",
        ),
    )
    for field in fields.split()
}
_REQUIRED_FIELDS = {
    L_CHUNK: ("index", "text"),
    L_EVIDENCE: ("target_id",),
    L_MERGE: ("survivor_id", "absorbed_id", "created_at"),
    L_MERGE_ENTRY: ("merge_id", "kind", "seq", "value_json"),
    L_PROFILE: ("subject_entity", "created_at"),
    L_SCHEDULE: ("ids",),
    L_SOURCE: ("source_id",),
    L_STEP: ("order", "relation_id", "from_entity", "to_entity"),
}
_DROP_COUNTS = {
    "entities": L_ENTITY,
    "decisions": L_TRACE,
    "sources": L_SOURCE,
    "source_versions": L_SOURCE_VERSION,
    "passages": L_CHUNK,
    "tombstones": L_TOMBSTONE,
}


def _local(props: dict) -> dict:
    """Drop the namespace from stored properties, so a snapshot restores into any namespace.

    @param props (dict): the stored properties.
    @return (dict): the properties without ns.
    """
    return {key: value for key, value in props.items() if key != "ns"}


async def export_rows(store: Any, ns: str, allow_inconsistent: bool) -> list[SnapshotRow]:
    """Read a namespace's snapshot rows from one committed state of the store.

    @param store (Any): the store.
    @param ns (str): namespace.
    @param allow_inconsistent (bool): read without holding or isolating writers, on any store.
    @return (list[SnapshotRow]): the header row, node and edge rows, then the end row; raises StoreError with code
        inconsistent_snapshot before reading when the store cannot give one state and allow_inconsistent is off.
    """
    if allow_inconsistent:
        return await snapshot_rows(store, ns)
    if getattr(store, "read_snapshot", None) is None or getattr(store, "isolates_processes", True) is False:
        raise inconsistent_snapshot(type(store).__name__)
    async with store.read_snapshot() as reader:
        return await snapshot_rows(reader, ns)


async def snapshot_rows(reader: GraphPrimitives, ns: str) -> list[SnapshotRow]:
    """Read every stored node and edge of a namespace, versions and timestamps included, as snapshot rows.

    @param reader (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @return (list[SnapshotRow]): the header row, nodes by label and id, edges by label pair, then the end row.
    """
    rows: list[SnapshotRow] = [SnapshotHeader(version=SNAPSHOT_VERSION, namespace=ns)]
    held = []
    labels_of: dict[str, set[str]] = {}
    for label in _SNAPSHOT_LABELS:
        nodes = [props async for page in _ops.scan_nodes(reader, ns, label) for props in page]
        held += [label] if nodes else []
        for props in nodes:
            labels_of.setdefault(props["id"], set()).add(label)
        rows += (SnapshotNode(label=label, props=_local(props)) for props in nodes)
    for from_label in held:
        edges = await _ops._paged(partial(reader.match_edges, ns, from_label=from_label))
        by_to: dict[str, list[dict]] = {}
        refetch: set[str] = set()
        for edge in edges:
            candidates = labels_of.get(edge["to_id"])
            if not candidates:
                continue
            if len(candidates) == 1:
                by_to.setdefault(next(iter(candidates)), []).append(edge)
            else:
                refetch.update(candidates)
        for to_label in held:
            pair_edges = (
                await _ops._paged(partial(reader.match_edges, ns, from_label=from_label, to_label=to_label))
                if to_label in refetch
                else by_to.get(to_label, [])
            )
            rows += (
                SnapshotEdge(
                    type=edge["type"],
                    from_label=from_label,
                    from_id=edge["from_id"],
                    to_label=to_label,
                    to_id=edge["to_id"],
                    props=_local(edge["props"]),
                )
                for edge in pair_edges
            )
    kinds = [row.kind for row in rows]
    return [*rows, SnapshotEnd(nodes=kinds.count("node"), edges=kinds.count("edge"))]


def with_source_evidence(rows: Sequence[SnapshotRow | dict[str, Any]]) -> list[dict[str, Any]]:
    """Add the evidence 0.3.0 did not store for the preferences and decisions a source stated, so that editing or
    retiring the source retires them.

    0.3.0 stamped a source version and all it stated with one created_at, so a fact is matched to the one version
    with its stamp, and to the current version of that source when it names the same entities. A preference that the
    current version of another source may also state is left as it is. A decision is also recorded under each later
    current version that names the same entities, so it stays until none of them may state it.

    @param rows (Sequence[SnapshotRow | dict[str, Any]]): a namespace's snapshot rows.
    @return (list[dict[str, Any]]): the rows with the missing evidence rows, and the end row's count, added.
    """
    out = [row.model_dump() if isinstance(row, BaseModel) else row for row in rows]
    versions: dict[str, dict[str, Any]] = {}
    stamped: dict[str | None, list[str]] = {}
    citing: dict[str | None, set[str | None]] = {}
    facts: dict[str, tuple[set[str | None], set[str | None]]] = {}
    decisions: set[str] = set()
    for row in out:
        props = row.get("props", {})
        if row.get("label") == L_SOURCE_VERSION and props.get("source_id") and props.get("created_at"):
            versions[props["id"]] = props
            stamped.setdefault(props["created_at"], []).append(props["id"])
        elif row.get("label") == L_EVIDENCE:
            citing.setdefault(props.get("target_id"), set()).add(props.get("source_version"))
        elif row.get("label") == L_TRACE:
            decisions.add(props["id"])
            named = {props.get("actor_entity"), props.get("outcome_entity")} - {None}
            facts[props["id"]] = ({props.get("created_at"), props.get("updated_at")} - {None}, named)
        elif row.get("from_label") == L_PROFILE and preference_stance_of(row["type"]):
            named = {props.get("subject_entity"), row["to_id"]}
            facts.setdefault(props["id"], (set(), named))[0].add(props.get("created_at"))
    current = {vid for vid, version in versions.items() if version.get("replaced_by") is None}
    added = []
    for target, (stamps, named) in facts.items():
        held = citing.get(target, set())
        found = [stamped[stamp][0] for stamp in stamps if len(stamped.get(stamp, ())) == 1]
        stating = set(found) - held
        if not stating:
            continue
        sources = {versions[vid]["source_id"] for vid in stating}
        naming = current.intersection(*(citing.get(eid, set()) for eid in named)) - held if named else set()
        if target in decisions:
            naming = {vid for vid in naming if versions[vid]["created_at"] > min(filter(None, stamps))}
        elif any(versions[vid]["source_id"] not in sources for vid in naming):
            continue
        for vid in sorted(stating | naming):
            evidence = Evidence(source_id=versions[vid]["source_id"], source_version=vid)
            eid = evidence_id(target, evidence.source_id, vid, None, None, None, None)
            props = _local(encode_evidence_props(ns="", id=eid, target_id=target, evidence=evidence))
            props["created_at"] = versions[vid]["created_at"]
            added.append({"kind": "node", "label": L_EVIDENCE, "props": props})
    return [*out[:-1], *added, {**out[-1], "nodes": out[-1]["nodes"] + len(added)}]


def _valid_row(row: object) -> bool:
    """Whether a snapshot row is a well-formed node or edge row.

    @param row (object): the row.
    @return (bool): True for a node or edge row.
    """
    if not isinstance(row, dict) or not isinstance(row.get("props"), dict):
        return False
    if row.get("kind") == "node":
        return row.get("label") in _SNAPSHOT_LABELS and isinstance(row["props"].get("id"), str)
    return (
        row.get("kind") == "edge"
        and isinstance(row.get("type"), str)
        and bool(row["type"])
        and row.get("from_label") in _SNAPSHOT_LABELS
        and row.get("to_label") in _SNAPSHOT_LABELS
        and isinstance(row.get("from_id"), str)
        and isinstance(row.get("to_id"), str)
    )


def _is_number(value: object) -> bool:
    """Whether a stored value is a number.

    @param value (object): the value.
    @return (bool): True for an int or float, False for a bool.
    """
    return isinstance(value, int | float) and not isinstance(value, bool)


def _is_rewrite(held: dict[str, Any]) -> bool:
    """Whether a decoded merge entry names the record the merge rewrote.

    @param held (dict[str, Any]): the decoded value.
    @return (bool): True when it has the kind and id a MergeRewrite needs.
    """
    return held.get("kind") in ("relation", "preference", "decision") and isinstance(held.get("id"), str)


def _all_strings(items: Iterable[object]) -> bool:
    """Whether every item is a string.

    @param items (Iterable[object]): the items.
    @return (bool): True when each one is.
    """
    return all(isinstance(item, str) for item in items)


def _json_of(value: object, shape: type | None = None) -> Any:
    """Decode a stored *_json value as a read does.

    @param value (object): the JSON text, or the object or list it stands for.
    @param shape (type | None): dict, list, or None for any JSON value.
    @return (Any): the decoded value; raises StoreError when it is not JSON of that shape.
    """
    return _stored_json({"value": value}, "value", None, shape)


def _row_name(row: dict) -> str:
    """Name a node or edge row in an error message.

    @param row (dict): a node or edge row.
    @return (str): its label or type, and its id.
    """
    what = f"{row['label']} node" if row["kind"] == "node" else f"{row['type']} edge"
    return f"{what} {row['props'].get('id')!r}"


def _field_check(label: str, props: dict, field: str) -> tuple[str, Callable[[Any], object]] | None:
    """Find the check of a stored field, which can mean another thing on another label or kind of merge entry.

    @param label (str): the node label, or "" for an edge.
    @param props (dict): the stored properties.
    @param field (str): the field.
    @return (tuple[str, Callable[[Any], object]] | None): what the field holds and its check, or None when any value
        reads.
    """
    if label == L_SCHEDULE and _ops._SCHEDULE_MONTH.fullmatch(field):
        field = "month"
    scope = props.get("kind") if label == L_MERGE_ENTRY and field == "value_json" else label
    return _FIELD_CHECKS.get(f"{scope}.{field}") or _FIELD_CHECKS.get(field)


def _check_fields(i: int, row: dict) -> None:
    """Check that each stored field of a node or edge row is one that reads take, which a store does not check.

    @param i (int): the row's index in the snapshot.
    @param row (dict): a node or edge row.
    @return (None): raises ValidationError naming the row and the field.
    """
    props, label = row["props"], row.get("label", "")
    required = _REQUIRED_FIELDS.get(label, ())
    for field in (*required, *props):
        value = props.get(field)
        found = _field_check(label, props, field)
        if found is None or (value is None and field not in required):
            continue
        holds, check = found
        try:
            fits = value is not None and check(value) is not False
        except (StoreError, TypeError, ValueError, OverflowError):
            fits = False
        if not fits:
            raise ValidationError(
                f"snapshot row {i} holds {_row_name(row)} whose {field} is not {holds}; nothing was written",
                field="snapshot",
            )


def _row_decoder(row: dict) -> Callable[[dict], Any] | None:
    """The decoder a read applies to a node or edge row, or None for a row no typed read decodes.

    @param row (dict): a node or edge row.
    @return (Callable[[dict], Any] | None): the decoder, given the node's props or the edge row.
    """
    if row["kind"] == "node":
        decode = _NODE_DECODERS.get(row["label"])
        return decode and (lambda node: decode(node["props"]))
    if row["from_label"] == row["to_label"] == L_ENTITY and row["type"] not in EDGE_TYPES:
        return _ops._relation_of
    if row["from_label"] == L_PROFILE and preference_stance_of(row["type"]):
        return _ops._preference_of
    return None


def _check_decodes(i: int, row: dict) -> None:
    """Decode a node or edge row the way a read decodes it, so a malformed row fails before anything is written.

    @param i (int): the row's index in the snapshot.
    @param row (dict): a node or edge row.
    @return (None): raises ValidationError naming the row when a read would reject it.
    """
    decode = _row_decoder(row)
    try:
        if decode is not None:
            decode(row)
    except (StoreError, ValidationError):
        raise ValidationError(
            f"snapshot row {i} holds a malformed {_row_name(row)} that reads would reject; nothing was written",
            field="snapshot",
        ) from None


def _check_end(rows: list | tuple) -> None:
    """Check that the snapshot closes with an end row whose counts match its node and edge rows.

    @param rows (list | tuple): the rows, header first.
    @return (None): raises ValidationError for a missing end row or a count that differs.
    """
    end = rows[-1] if len(rows) > 1 and isinstance(rows[-1], dict) else {}
    counts = [end.get(key) for key in ("nodes", "edges")]
    if end.get("kind") != "end" or not all(type(n) is int for n in counts):
        raise ValidationError(
            "snapshot has no end row with kind 'end' and its node and edge counts, so it may be cut off; "
            "nothing was written",
            field="snapshot",
        )
    kinds = [row.get("kind") if isinstance(row, dict) else None for row in rows[1:-1]]
    held = [kinds.count("node"), kinds.count("edge")]
    if counts != held:
        raise ValidationError(
            f"snapshot end row counts {counts[0]} nodes and {counts[1]} edges, but the snapshot holds "
            f"{held[0]} nodes and {held[1]} edges, so it may be cut off; nothing was written",
            field="snapshot",
        )


def check_snapshot(rows: object) -> list[dict[str, Any]]:
    """Validate snapshot rows: a version 1 header, node rows, edge rows between those nodes, and a matching end row.

    @param rows (object): the rows, as export_snapshot returns them or as JSON objects.
    @return (list[dict[str, Any]]): the node and edge rows.
    """
    if not isinstance(rows, list | tuple):
        raise ValidationError(f"snapshot must be a list of rows, got {type_name(rows)}", field="snapshot")
    rows = [row.model_dump() if isinstance(row, BaseModel) else row for row in rows]
    if not rows:
        raise ValidationError(
            f"snapshot is empty; it starts with a header row with kind 'snapshot' and version {SNAPSHOT_VERSION}",
            field="snapshot",
        )
    head = rows[0] if isinstance(rows[0], dict) else {}
    version = head.get("version")
    if head.get("kind") != "snapshot":
        raise ValidationError(
            f"snapshot row 0 is not a header; a snapshot starts with a row with kind 'snapshot' and version "
            f"{SNAPSHOT_VERSION}",
            field="snapshot",
        )
    if isinstance(version, bool) or version != SNAPSHOT_VERSION:
        raise ValidationError(
            f"snapshot version {version!r} is not supported; this release reads version {SNAPSHOT_VERSION}",
            field="snapshot",
        )
    _check_end(rows)
    for i, row in enumerate(rows[1:-1], 1):
        if not _valid_row(row):
            raise ValidationError(f"snapshot row {i} is not a valid node or edge row", field="snapshot")
    held: set[tuple[str, str]] = set()
    for i, row in enumerate(rows[1:-1], 1):
        if row["kind"] != "node":
            continue
        if (row["label"], row["props"]["id"]) in held:
            raise ValidationError(
                f"snapshot row {i} repeats the {row['label']} node {row['props']['id']!r}", field="snapshot"
            )
        held.add((row["label"], row["props"]["id"]))
    for i, row in enumerate(rows[1:-1], 1):
        for end in ("from", "to") if row["kind"] == "edge" else ():
            label, node_id = row[f"{end}_label"], row[f"{end}_id"]
            if (label, node_id) not in held:
                raise ValidationError(
                    f"snapshot row {i} is an edge whose {end} node {label} {node_id!r} "
                    "is not a node row in the snapshot",
                    field="snapshot",
                )
        _check_fields(i, row)
        _check_decodes(i, row)
    return list(rows[1:-1])


def snapshot_schema(rows: list[dict[str, Any]]) -> Schema | None:
    """The schema a graph reads once the snapshot is restored.

    @param rows (list[dict[str, Any]]): node and edge rows from check_snapshot.
    @return (Schema | None): the schema, or None when the snapshot holds none.
    """
    held = (row["props"] for row in rows if row.get("label") == L_SCHEMA and row["props"]["id"] == L_SCHEMA)
    return next(map(_decode_schema, held), None)


async def holds_rows(runner: GraphPrimitives, ns: str) -> bool:
    """Whether a namespace holds any stored row other than its schema, deletion records included.

    @param runner (GraphPrimitives): graph runner.
    @param ns (str): namespace.
    @return (bool): True when a snapshot could not restore into it.
    """
    for label in _SNAPSHOT_LABELS:
        if label != L_SCHEMA and await runner.match_nodes(ns, label, limit=1):
            return True
    return False


def _fingerprint(*parts: object) -> bytes:
    """Ignore top-level null properties, which native Cypher removes on write."""
    props = {key: value for key, value in cast(Mapping[str, object], parts[-1]).items() if value is not None}
    return sha256(json.dumps((*parts[:-1], props), sort_keys=True).encode()).digest()


class ImportReceipt:
    """Track attempted batches and match only persisted rows during rollback."""

    def __init__(self) -> None:
        self.nodes: set[bytes] = set()
        self.edges: set[bytes] = set()

    async def undo(self, tx: GraphPrimitives, ns: str) -> None:
        """Remove unchanged imported rows without detaching another writer's edges."""
        if not self.nodes:
            return
        nodes: dict[str, str] = {}
        protected: set[str] = set()
        imported: list[SnapshotEdge] = []
        for row in await snapshot_rows(tx, ns):
            if isinstance(row, SnapshotNode) and _fingerprint(row.label, row.props) in self.nodes:
                nodes[row.props["id"]] = row.label
            elif isinstance(row, SnapshotEdge):
                key = _fingerprint(row.from_label, row.to_label, row.type, row.from_id, row.to_id, row.props)
                if key not in self.edges:
                    protected.update((row.from_id, row.to_id))
                else:
                    imported.append(row)
        if not nodes and not imported:
            return
        for edge in imported:
            if edge.type == R_HAS_PROFILE and (edge.to_id in protected or edge.to_id not in nodes):
                protected.add(edge.from_id)
            elif "id" in edge.props and "revision" in edge.props:
                await tx.delete_edges(ns, edge.props["id"], [edge.props["revision"]])
        batches: dict[str, list[str]] = {}
        for oid, label in nodes.items():
            if oid not in protected:
                batches.setdefault(label, []).append(oid)
        for label, ids in batches.items():
            await tx.delete_nodes(ns, label, ids)
        await _ops.bump_write_generation(tx, ns)


migration_receipt: ContextVar[ImportReceipt | None] = ContextVar("migration_receipt", default=None)


async def restore_rows(runner: GraphPrimitives, ns: str, rows: list[dict[str, Any]]) -> SnapshotImport:
    """Write checked snapshot rows into an empty namespace as stored, keeping a schema the namespace already stores.

    @param runner (GraphPrimitives): graph runner, inside a transaction.
    @param ns (str): the namespace to restore into.
    @param rows (list[dict[str, Any]]): node and edge rows from check_snapshot.
    @return (SnapshotImport): the nodes and edges written.
    """
    if await holds_rows(runner, ns):
        raise ValidationError(
            f"cannot import a snapshot into namespace {ns!r}: it already holds data; import into another namespace "
            "(--namespace in the CLI), pass replace to swap its data (--replace), or drop it with drop-namespace first",
            field="namespace",
        )
    nodes: dict[tuple[str, str | None], list[tuple[str, dict]]] = {}
    edges: dict[tuple[str, str], list[tuple[str, str, str, dict]]] = {}
    if await runner.get_node(ns, L_SCHEMA, L_SCHEMA) is not None:
        rows = [row for row in rows if row.get("label") != L_SCHEMA]
    for row in rows:
        props = {**row["props"], "ns": ns}
        if row["kind"] == "node":
            extra = props.get("type") if row["label"] == L_ENTITY else None
            nodes.setdefault((row["label"], extra), []).append((props["id"], props))
        else:
            key = (row["from_label"], row["to_label"])
            edges.setdefault(key, []).append((row["type"], row["from_id"], row["to_id"], props))
    for (label, _), batch in nodes.items():
        await _ops._precheck_nodes(runner, ns, label, batch)
    for (from_label, to_label), batch in edges.items():
        await _ops._precheck_edges(runner, ns, from_label, to_label, batch)
    receipt = migration_receipt.get()
    for (label, extra), batch in nodes.items():
        if receipt is not None:
            receipt.nodes.update(_fingerprint(label, _local(props)) for _, props in batch)
        await runner.upsert_nodes(ns, label, batch, extra_label=extra)
    for (from_label, to_label), batch in edges.items():
        if receipt is not None:
            receipt.edges.update(
                _fingerprint(from_label, to_label, kind, src, dst, _local(props)) for kind, src, dst, props in batch
            )
        await runner.create_edges(ns, from_label, to_label, batch)
    return SnapshotImport(nodes=sum(map(len, nodes.values())), edges=sum(map(len, edges.values())))


async def drop_rows(runner: GraphPrimitives, ns: str, *, dry_run: bool = False) -> dict[str, Any]:
    """Delete every stored node of a namespace with its edges, history, tombstones, and stored schema included.

    @param runner (GraphPrimitives): graph runner, inside a transaction unless dry_run.
    @param ns (str): the namespace to drop.
    @param dry_run (bool): count what a drop would delete and write nothing.
    @return (dict[str, Any]): the nodes deleted, the counts by kind, and whether a stored schema was deleted.
    """
    counts: dict[str, Any] = {"dry_run": dry_run}
    versions = await runner.count_edge_versions_in_ns(ns)
    for name, from_label in (("relation", L_ENTITY), ("preference", L_PROFILE)):
        counts[f"{name}s"] = versions.get((from_label, L_ENTITY, True), 0)
        counts[f"{name}_history"] = versions.get((from_label, L_ENTITY, False), 0)
    batch = getattr(runner, "delete_namespace_nodes", None)
    if dry_run:
        held = {label: await runner.count_nodes_in_ns(ns, label) for label in _SNAPSHOT_LABELS}
    elif batch is not None:
        held = await batch(ns, (*_DERIVED_LABELS, *_SNAPSHOT_LABELS))
        for label in _DERIVED_LABELS:
            held.pop(label, None)
    else:
        for label in _DERIVED_LABELS:
            await runner.delete_nodes_by(ns, label, equals={})
        held = {label: await runner.delete_nodes_by(ns, label, equals={}) for label in _SNAPSHOT_LABELS}
    counts["nodes"] = sum(held.values())
    counts.update({name: held[label] for name, label in _DROP_COUNTS.items()})
    return {**counts, "has_schema": held[L_SCHEMA] > 0}
