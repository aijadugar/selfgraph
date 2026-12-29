from __future__ import annotations

from collections.abc import AsyncIterator, Iterable, Mapping
from datetime import date
from typing import Any, Literal, cast

from typing_extensions import Unpack

from .. import _ops
from .._execution import _store_call
from .._serde import now, to_iso
from .._tracing import trace_methods
from ..errors import NotFoundError
from ..ids import _canonical_id, normalize_rel_type
from ..models import (
    CorrectedRelation,
    DeleteResult,
    Evidence,
    EvidenceInput,
    EvidenceRecord,
    JsonValue,
    Page,
    Relation,
    _NoOptions,
    check_options,
)
from ..schema import ContradictionMode, alias_refs, canonical_relation_type, relation_type_forms
from ._common import DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT, Resource, count_of, paginate

__all__ = ["Relations"]


class Relations(Resource):
    def _evidence(self, inputs: Iterable[EvidenceInput]) -> list[Evidence]:
        """Convert caller evidence to stored evidence, masking its quotes when the graph redacts.

        @param inputs (Iterable[EvidenceInput]): the caller's evidence records.
        @return (list[Evidence]): the stored evidence.
        """
        evidence = _ops.evidence_from_inputs(cast(list[EvidenceInput], inputs))
        return evidence if self._c._redact is None else self._c._redact.mask_evidence(evidence)[0]

    async def create(
        self,
        from_entity: str,
        type: str,
        to_entity: str,
        *,
        id: str | None = None,
        properties: Mapping[str, JsonValue] | None = None,
        event_time: date | str | None = None,
        evidence: Iterable[EvidenceInput] = (),
        contradiction: ContradictionMode | None = None,
        placeholders: bool = False,
        **options: Unpack[_NoOptions],
    ) -> Relation:
        """Create a relation; fail if its current id exists, except a retired relation is reasserted. Use
        insert.facts for idempotent upserts.

        A reassertion carries exactly the given properties and logs a "relation_reasserted" warning naming the
        retired revision. With placeholders, an endpoint the graph does not hold is stored as a placeholder entity
        and logged as a "placeholder_created" warning, instead of failing.

        @param from_entity (str): the source entity id.
        @param type (str): the relation type, normalized to UPPER_SNAKE; a schema alias becomes the schema's type.
        @param to_entity (str): the destination entity id.
        @param id (str | None): an explicit id, else derived from the endpoints and type.
        @param properties (Mapping[str, JsonValue] | None): relation properties.
        @param event_time (date | str | None): when the fact became true.
        @param evidence (Iterable[EvidenceInput]): evidence records supporting the relation.
        @param contradiction (ContradictionMode | None): how to handle a schema max_count conflict, or None for the
            graph's mode; warnings go to the selfgraph logger.
        @param placeholders (bool): store a placeholder for an endpoint the graph does not hold yet.
        @return (Relation): the created relation; raises ConflictError when the id already exists.
        """
        check_options(
            "relations.create", options, ["id", "properties", "event_time", "evidence", "contradiction", "placeholders"]
        )
        reader, ns = await self._c._reader(), self._c.namespace
        from_entity, to_entity = await alias_refs(reader, ns, [from_entity, to_entity], self._c.schema)
        return await self._c._create_relation(
            contradiction,
            from_entity=from_entity,
            type=canonical_relation_type(type, self._c.schema) if isinstance(type, str) and type.strip() else type,
            to_entity=to_entity,
            id=id,
            properties=properties,
            event_time=event_time,
            evidence=self._evidence(evidence),
            placeholders=placeholders,
        )

    @_store_call
    async def get(
        self,
        id: str,
        *,
        as_of: date | str | None = None,
        known_at: date | str | None = None,
        **options: Unpack[_NoOptions],
    ) -> Relation | None:
        """Fetch the current version of a relation, or the version valid at a point in time.

        @param id (str): the relation id.
        @param as_of (date | str | None): fetch the version valid at this time, as retrieve reads it, or None for now.
        @param known_at (date | str | None): read only what the graph held at this time; alone, it also sets as_of.
        @return (Relation | None): the version, or None when the id is unknown, a contradiction retired it, or it is
            scheduled for later; versions and list(include_invalidated=True) still return a retired relation.
        """
        check_options("relations.get", options, ["as_of", "known_at"])
        _ops._validate_own_id("relation", id)
        at = await self._c._read_at(as_of, known_at)
        return await _ops.get_relation_current(await self._c._reader(), self._c.namespace, id, at)

    @_store_call
    async def list(
        self,
        *,
        from_entity: str | None = None,
        type: str | None = None,
        to_entity: str | None = None,
        cursor: str | None = None,
        limit: int = DEFAULT_PAGE_LIMIT,
        certified: bool | None = None,
        include_invalidated: bool = False,
        as_of: date | str | None = None,
        known_at: date | str | None = None,
        valid_from: date | str | None = None,
        valid_to: date | str | None = None,
        valid_mode: Literal["overlaps", "starts"] = "overlaps",
        **options: Unpack[_NoOptions],
    ) -> Page[Relation]:
        """List current relations, optionally filtered by endpoints and type.

        @param from_entity (str | None): filter by source entity.
        @param type (str | None): filter by relation type; with a schema, a type or alias matches the type and every
            alias of it, so relations stored under a type that later became an alias are listed too.
        @param to_entity (str | None): filter by target entity.
        @param cursor (str | None): the cursor from a previous page, or None to start.
        @param limit (int): page size.
        @param certified (bool | None): list only certified relations, or with False only those not certified.
        @param include_invalidated (bool): also list relations a contradiction invalidated.
        @param as_of (date | str | None): list instead the versions valid at this time.
        @param known_at (date | str | None): list only what the graph held at this time.
        @param valid_from (date | str | None): list instead the versions valid at some time from here, inclusive, to
            valid_to, exclusive; either bound alone is open on the other side.
        @param valid_to (date | str | None): the exclusive end of that range.
        @param valid_mode (str): "overlaps" matches a version valid at some time in the range, "starts" one that
            took effect in it.
        @return (Page[Relation]): relations ordered by id.
        """
        check_options(
            "relations.list",
            options,
            [
                "from_entity",
                "type",
                "to_entity",
                "cursor",
                "limit",
                "certified",
                "include_invalidated",
                "as_of",
                "known_at",
                "valid_from",
                "valid_to",
                "valid_mode",
            ],
        )
        _ops._require_bool("include_invalidated", include_invalidated)
        if certified is not None:
            _ops._require_bool("certified", certified)
        at = await self._c._read_at(as_of, known_at, valid_from, valid_to, valid_mode)
        rtype, forms = type, frozenset[str]()
        if isinstance(type, str) and type.strip():
            rtype = normalize_rel_type(canonical_relation_type(type, self._c.schema))
            forms = relation_type_forms(type, self._c.schema)
        return await self._page(
            _ops.list_certified,
            certified=certified,
            from_entity=from_entity,
            type=rtype,
            aliases=forms,
            to_entity=to_entity,
            cursor=cursor,
            limit=limit,
            by_id="relation",
            scope=[
                _canonical_id(from_entity),
                rtype,
                _canonical_id(to_entity),
                include_invalidated,
                *(v if isinstance(v, str) else to_iso(_ops.parse_time(v, "")) for v in (valid_from, valid_to)),
                valid_mode or "overlaps",
                *(
                    (v if isinstance(v, str) else to_iso(_ops.parse_time(v, "")) for v in (as_of, known_at))
                    if as_of is not None or known_at is not None
                    else ()
                ),
                *(() if certified is None else (certified,)),
            ],
            include_invalidated=include_invalidated,
            at=at,
        )

    def iterate(
        self,
        *,
        from_entity: str | None = None,
        type: str | None = None,
        to_entity: str | None = None,
        limit: int = DEFAULT_PAGE_LIMIT,
        certified: bool | None = None,
        include_invalidated: bool = False,
        as_of: date | str | None = None,
        known_at: date | str | None = None,
        **options: Unpack[_NoOptions],
    ) -> AsyncIterator[Relation]:
        """Yield every relation across pages, following the list cursor.

        @param from_entity (str | None): filter by source entity.
        @param type (str | None): filter by relation type; with a schema, an alias matches its type.
        @param to_entity (str | None): filter by target entity.
        @param limit (int): the page size per fetch, not a cap; iteration yields every match.
        @param certified (bool | None): yield only certified relations, or with False only those not certified.
        @param include_invalidated (bool): also yield relations a contradiction invalidated.
        @param as_of (date | str | None): yield instead the versions valid at this time.
        @param known_at (date | str | None): yield only what the graph held at this time.
        @return (AsyncIterator[Relation]): every matching relation.
        """
        check_options(
            "relations.iterate",
            options,
            ["from_entity", "type", "to_entity", "limit", "certified", "include_invalidated", "as_of", "known_at"],
        )
        return paginate(
            self.list,
            from_entity=from_entity,
            type=type,
            to_entity=to_entity,
            limit=limit,
            certified=certified,
            include_invalidated=include_invalidated,
            as_of=as_of,
            known_at=known_at,
        )

    @_store_call
    async def count(self, *, type: str | None = None, **options: Unpack[_NoOptions]) -> int:
        """Count the current relations list would return, optionally of one type, with one query where the store
        groups counts.

        @param type (str | None): filter by relation type as list does; with a schema, a type or alias matches the
            type and every alias of it.
        @return (int): how many relations match.
        """
        check_options("relations.count", options, ["type"])
        _ops._require_optional_text("type filter", type)
        catalog = await self._catalog() if await self._c._read_at() is None else None
        if catalog is None:
            return await count_of(self.iterate(type=type, limit=MAX_PAGE_LIMIT))
        counts = catalog[1]
        if type is None:
            return sum(counts.values())
        schema = self._c.schema
        types = {normalize_rel_type(canonical_relation_type(type, schema)), *relation_type_forms(type, schema)}
        return sum(n for t, n in counts.items() if t in types)

    async def update(
        self,
        id: str,
        *,
        set_properties: Mapping[str, JsonValue] | None = None,
        remove_properties: Iterable[str] = (),
        clear: Iterable[str] = (),
        event_time: date | str | None = None,
        evidence: Iterable[EvidenceInput] | None = None,
        **extra: object,
    ) -> Relation:
        """Update. @param clear (Iterable[str]): keys; remove_properties aliases it. @return (Relation): new."""
        check_options("relations.update", extra, _ops._RELATION_UPDATE_FIELDS)
        _ops._validate_own_id("relation", id)
        _ops._require_list("clear", clear)
        _ops._require_list("remove_properties", remove_properties)
        await self._c._ensure_ready()
        return await self._c._write(
            _ops.update_relation,
            id,
            set_properties=set_properties,
            remove_properties=[*remove_properties, *clear],
            event_time=event_time,
            evidence=None if evidence is None else self._evidence(evidence),
            schema_check=self._c._schema_check,
            contradiction="supersede" if self._c._contradiction in ("supersede", "llm") else "off",
            caps=self._c._caps(),
        )

    async def correct(
        self, id: str, *, event_time: date | str, revision: int | None = None, **options: Unpack[_NoOptions]
    ) -> CorrectedRelation:
        """Correct when a revision of a relation took effect, in place, instead of adding a later version.

        update(event_time=...) says the new values start later, so the old version still answers until then. correct
        says the old start was wrong: the revision answers only from the new time, and under supersede the relations
        it retired are retired from the new time instead, so reads as_of between the two times return them again.
        Moving the start earlier retires what the revision now overlaps at a max_count endpoint, as an insert at that
        time would. A read with known_at before the correction still sees the old time.

        @param id (str): the relation id.
        @param event_time (date | str): when the revision really took effect.
        @param revision (int | None): the revision to correct, or None for the current one.
        @return (CorrectedRelation): the corrected revision, and the ids of the relations whose validity changed;
            raises ValidationError for a retired relation or an unknown revision.
        """
        check_options("relations.correct", options, ["event_time", "revision"])
        _ops._validate_own_id("relation", id)
        await self._c._ensure_ready()
        return await self._c._write(
            _ops.correct_relation,
            id,
            event_time,
            revision,
            contradiction="supersede" if self._c._contradiction in ("supersede", "llm") else "off",
            caps=self._c._caps(),
        )

    async def update_many(self, updates: list[Mapping[str, Any]], **options: Unpack[_NoOptions]) -> list[Relation]:
        """Create a new version of many relations in one write, reading and writing them in batches, as update does.

        Every relation is read and every change checked before anything is written, so a missing relation or an
        invalid change leaves the batch unwritten. Each id may appear once. On the auto-commit backends (HydraDB,
        Kuzu, LadybugDB, FalkorDB) a store failure partway through the writes can leave earlier batches written.

        @param updates (list[Mapping[str, Any]]): each relation's id with the options update takes
            (set_properties, remove_properties, event_time, evidence).
        @return (list[Relation]): the new versions, in the order given.
        """
        check_options("relations.updateMany", options, [])
        pairs = _ops._split_updates(updates)
        for rid, change in pairs:
            check_options("relations.updateMany", change, _ops._RELATION_UPDATE_FIELDS)
            _ops._validate_own_id("relation", rid)
            if change.get("evidence") is not None:
                change["evidence"] = self._evidence(change["evidence"])
        if not pairs:
            return []
        await self._c._ensure_ready()
        return await self._c._write(
            _ops.update_relations,
            pairs,
            schema_check=self._c._schema_check,
            contradiction="supersede" if self._c._contradiction in ("supersede", "llm") else "off",
            caps=self._c._caps(),
        )

    async def evidence(
        self, id: str, *, cursor: str | None = None, limit: int = DEFAULT_PAGE_LIMIT, **options: Unpack[_NoOptions]
    ) -> Page[EvidenceRecord]:
        """List the evidence records supporting a relation across all its versions.

        @param id (str): the relation id.
        @param cursor (str | None): the cursor from a previous page, or None to start.
        @param limit (int): page size.
        @return (Page[EvidenceRecord]): evidence ordered by evidence id; raises NotFoundError for an unknown relation.
        """
        check_options("relations.evidence", options, ["cursor", "limit"])
        _ops._validate_own_id("relation", id)
        return await self._page(_ops.list_evidence, id, kind="relation", cursor=cursor, limit=limit)

    @_store_call
    async def versions(self, id: str, *, newest_first: bool = True, **options: Unpack[_NoOptions]) -> list[Relation]:
        """List every version of a relation, retired ones included.

        @param id (str): the relation id.
        @param newest_first (bool): order newest first when True.
        @return (list[Relation]): the versions; raises NotFoundError when the id has none.
        """
        check_options("relations.versions", options, ["newest_first"])
        _ops._require_bool("newest_first", newest_first)
        _ops._validate_own_id("relation", id)
        reader = await self._c._reader()
        versions = await _ops.list_relation_versions(reader, self._c.namespace, id, newest_first=newest_first)
        if not versions:
            raise NotFoundError("Relation", id, namespace=self._c.namespace)
        return versions

    async def end(
        self,
        id: str,
        *,
        at: date | str | None = None,
        evidence: Iterable[EvidenceInput] | None = None,
        **options: Unpack[_NoOptions],
    ) -> Relation:
        """End a relation at a time with nothing replacing it, retiring its current version and keeping its history.

        Reads as_of or over a range after the end no longer return it, and it no longer holds a max_count slot.
        If a future supersession already ends it earlier, the earlier retirement still applies. An insert that
        states it again with a later event time makes it current again.

        @param id (str): the relation id.
        @param at (date | str | None): when the relation stopped being true, or None for now.
        @param evidence (Iterable[EvidenceInput] | None): evidence for the end, such as the quote saying it ended,
            recorded with the relation's evidence as update records it.
        @return (Relation): the ended version, bounded by an earlier supersession if present.
        """
        check_options("relations.end", options, ["at", "evidence"])
        _ops._validate_own_id("relation", id)
        cited = None if evidence is None else self._evidence(evidence)
        await self._c._ensure_ready()
        return await self._c._write(_ops.end_relation, id, at, cited)

    async def certify(self, id: str, *, by: str, note: str | None = None, **options: Unpack[_NoOptions]) -> Relation:
        """Mark the current version of a relation as verified, in place, without a new version.

        A certified relation stays current when a supersede contradiction or insert.text(replace_source=True) would
        retire it, and retrieval puts it first among equally close facts, marked "[certified]". A later version of
        the relation starts uncertified.

        @param id (str): the relation id.
        @param by (str): who verified it.
        @param note (str | None): why, kept with the mark in certifications.
        @return (Relation): the current version with certified_at and certified_by set.
        """
        check_options("relations.certify", options, ["by", "note"])
        _ops._validate_own_id("relation", id)
        return await self._c._write(_ops.certify_relation, id, "" if by is None else by, now(), note=note)

    async def uncertify(self, id: str, **options: Unpack[_NoOptions]) -> Relation:
        """Remove certification and settle endpoint limits, including retries after a failed settlement.

        In supersede or llm contradiction mode this retires the relation at once when newer facts fill its max_count
        endpoint.

        @param id (str): the relation id.
        @return (Relation): the stored version after removing certification and settling endpoint limits.
        """
        check_options("relations.uncertify", options, [])
        _ops._validate_own_id("relation", id)
        await self._c._ensure_ready()
        mode, caps = self._c._contradiction_for(None, self._c._schema)
        return await self._c._write(
            _ops.certify_relation, id, None, now(), "supersede" if mode == "llm" else mode, caps
        )

    async def delete(self, id: str, **options: Unpack[_NoOptions]) -> DeleteResult:
        """Delete a relation, all its versions, and any decision trace that uses it as a step.

        @param id (str): the relation id.
        @return (DeleteResult): counts of relation versions and decisions removed, and relations restored, with a
            certified_deleted warning for each certified relation removed.
        """
        check_options("relations.delete", options, [])
        _ops._validate_own_id("relation", id)
        await self._c._ensure_ready()
        return DeleteResult(**await self._c._write(_ops.delete_relation, id, self._c._caps()))

    async def delete_many(self, ids: list[str], **options: Unpack[_NoOptions]) -> DeleteResult:
        """Delete many relations in one write, with what delete removes for each, reading and deleting in batches.

        Ids that are not stored are skipped, so the counts say what was removed. Endpoints are settled once after
        every delete, so a relation that an earlier delete would restore and a later one deletes is not restored.

        @param ids (list[str]): the relation ids.
        @return (DeleteResult): counts of relation versions and decisions removed, and relations restored, with a
            certified_deleted warning for each certified relation removed.
        """
        check_options("relations.deleteMany", options, [])
        _ops._require_list("ids", ids)
        for rid in ids:
            _ops._validate_own_id("relation", rid)
        if not ids:
            return DeleteResult()
        await self._c._ensure_ready()
        return DeleteResult(**await self._c._write(_ops.delete_relations, list(ids), self._c._caps()))


trace_methods(Relations, ("create", "list", "update", "delete"))
