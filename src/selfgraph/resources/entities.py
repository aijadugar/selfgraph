from __future__ import annotations

import sys
from collections.abc import AsyncIterator, Mapping
from datetime import date
from functools import partial
from typing import Any, Literal, TypedDict, overload

from typing_extensions import Unpack

from .. import _maintenance as _m
from .. import _ops, resolution
from .. import ids as _ids
from .._execution import _store_call
from .._tracing import trace_methods
from ..errors import ValidationError
from ..models import (
    DeleteResult,
    Entity,
    EntityMatch,
    EvidenceRecord,
    InsertResult,
    InsertWarning,
    JsonValue,
    MergeRecord,
    Page,
    RetypeResult,
    UnmergeResult,
    _NoOptions,
    check_options,
)
from ..protocols import GraphPrimitives
from ..retrieval import entity_at
from ..schema import alias_refs, canonical_entity_ref, canonical_entity_type, entity_type_spellings
from ._common import DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT, Resource, count_of, paginate

__all__ = ["Entities"]


class _EntityUpdate(TypedDict, total=False):
    name: str
    type: str
    aliases: list[str]
    external_ids: Mapping[str, str]
    properties: Mapping[str, JsonValue] | None
    remove_aliases: list[str]
    remove_properties: list[str]


class Entities(Resource):
    async def create(
        self,
        name: str,
        type: str,
        *,
        id: str | None = None,
        aliases: list[str] | None = None,
        external_ids: dict[str, str] | None = None,
        properties: dict[str, JsonValue] | None = None,
        **options: Unpack[_NoOptions],
    ) -> Entity:
        """Create one entity; fail if its id exists, except a placeholder is filled. Use
        insert.facts for idempotent upserts.

        A placeholder with the same id becomes this entity, keeping its relations.

        Args:
            name: the entity name.
            type: the entity type; a schema alias becomes the schema's type name before the id is derived.
            id: explicit id, else derived as type:name; a prefix naming the type's schema alias
                becomes the schema type's id form.
            aliases: alternate names.
            external_ids: external system ids.
            properties: extra properties.

        Returns:
            the created entity.
        """
        check_options("entities.create", options, ["id", "aliases", "external_ids", "properties"])
        await self._c._ensure_ready()
        schema = self._c.schema
        if isinstance(type, str):
            type = _ops._clean_text(type)
            id = canonical_entity_ref(id, type, schema)
            type = canonical_entity_type(type, schema)
        return await self._c._write(
            _ops.create_entity,
            name=name,
            type=type,
            id=id,
            aliases=aliases,
            external_ids=external_ids,
            properties=properties,
            schema_check=self._c._schema_check,
        )

    @_store_call
    async def get(
        self,
        id: str,
        *,
        as_of: date | str | None = None,
        known_at: date | str | None = None,
        **options: Unpack[_NoOptions],
    ) -> Entity | None:
        """Look up an entity by its id or a schema type alias, now or as it stood at a point in time.

        Args:
            id: the entity id.
            as_of: read the entity as retrieve does at this valid time, with the properties stored then.
            known_at: read only what the graph held at this time; alone, it also sets as_of.

        Returns:
            the entity, or None when it is absent or was not visible at as_of.
        """
        check_options("entities.get", options, ["as_of", "known_at"])
        at = _ops.parse_as_of(as_of, known_at)
        reader, ns = await self._c._reader(), self._c.namespace
        entity = await _ops.get_entity(reader, ns, (await alias_refs(reader, ns, [id], self._c.schema))[0])
        return entity if entity is None or at is None else await entity_at(self._c, entity, at)

    @_store_call
    async def get_many(self, ids: list[str], **options: Unpack[_NoOptions]) -> list[Entity | None]:
        """Look up many entities by id or schema type alias in one read, as get does for one.

        @param ids (list[str]): the entity ids.
        @return (list[Entity | None]): each entity in the order given, or None where it is absent.
        """
        check_options("entities.getMany", options, [])
        _ops._require_list("ids", ids)
        reader, ns = await self._c._reader(), self._c.namespace
        return await _ops.get_entities(reader, ns, await alias_refs(reader, ns, ids, self._c.schema))

    @_store_call
    async def count(self, *, type: str | None = None, **options: Unpack[_NoOptions]) -> int:
        """Count the entities list would return, optionally of one type, with one query where the store groups counts.

        @param type (str | None): filter by type as list does: ignoring letter case, with a schema an alias matches
            its type, and a type its subtypes.
        @return (int): how many entities match.
        """
        check_options("entities.count", options, ["type"])
        _ops._require_optional_text("type filter", type)
        catalog = await self._catalog()
        if catalog is None:
            return await count_of(self.iterate(type=type, limit=MAX_PAGE_LIMIT))
        counts = catalog[0]
        if type is None:
            return sum(counts.values())
        key = partial(_ops.entity_type_key, canonical=partial(canonical_entity_type, schema=self._c.schema))
        wanted = {key(t) for t in entity_type_spellings(_ops._clean_text(type), self._c.schema)}
        return sum(n for t, n in counts.items() if key(t) in wanted)

    @_store_call
    async def list(
        self,
        *,
        type: str | None = None,
        name: str | None = None,
        cursor: str | None = None,
        limit: int = DEFAULT_PAGE_LIMIT,
        placeholder: bool | None = None,
        **options: Unpack[_NoOptions],
    ) -> Page[Entity]:
        """List entities, optionally filtered by type, exact name, and placeholder mark.

        Args:
            type: filter by type, ignoring letter case; with a schema, an alias matches its type, and a type its
                subtypes.
            name: filter by exact name.
            cursor: the cursor from a previous page, or None to start.
            limit: page size.
            placeholder: True for placeholders still waiting for their entity, False for the rest.

        Returns:
            entities ordered by id.
        """
        check_options("entities.list", options, ["type", "name", "cursor", "limit", "placeholder"])
        await self._c._ensure_ready()
        canonical = partial(canonical_entity_type, schema=self._c.schema)
        return await self._page(
            _ops.list_entities,
            type=type,
            name=name,
            cursor=cursor,
            limit=limit,
            by_id="entity",
            scope=[
                _ops.entity_type_key(type, canonical) if isinstance(type, str) else type,
                _ops._clean_text(name),
                placeholder,
            ],
            canonical=canonical,
            spellings=partial(entity_type_spellings, schema=self._c.schema),
            placeholder=placeholder,
        )

    @overload
    async def find(
        self, name: str, *, external_id: None = None, type: str | None = None, fuzzy: bool = False, limit: int = 10
    ) -> list[EntityMatch]: ...

    @overload
    async def find(
        self,
        name: None = None,
        *,
        external_id: dict[str, str],
        type: str | None = None,
        fuzzy: Literal[False] = False,
        limit: int = 10,
    ) -> list[EntityMatch]: ...

    @_store_call
    async def find(
        self,
        name: str | None = None,
        *,
        external_id: dict[str, str] | None = None,
        type: str | None = None,
        fuzzy: bool = False,
        limit: int = 10,
        **options: Unpack[_NoOptions],
    ) -> list[EntityMatch]:
        """Look up the entities a name or an external id could mean, by the rules entity resolution merges with.
        See also graph.search for ranked relevance across entities and passages; this resolves identity by name, alias,
        or external id.

        Args:
            name: the name or alias, matched ignoring case, then accents, or by its id; give this or external_id.
            external_id: one {system: id} pair, matched exactly.
            type: keep only this type, ignoring letter case; with a schema, an alias matches its type, and a type its
                subtypes.
            fuzzy: also return names whose similarity reaches the default resolver threshold.
            limit: the most matches to return.

        Returns:
            each entity with its score and whether its name, an alias, a similar name, or the
            external id matched; highest score first, then declarations before call sites, then by id. An entity
            only removed or replaced sources state, with no current relation, is left out.
        """
        check_options("entities.find", options, ["external_id", "type", "fuzzy", "limit"])
        if name is None and external_id is None:
            raise ValidationError("pass a name or external_id", field="name")
        if name is not None and external_id is not None:
            raise ValidationError("pass a name or external_id, not both", field="external_id")
        pair = None
        if external_id is None:
            _ops._require_text("name", name)
        else:
            _ops._require_str_mapping("external_id", external_id)
            if len(external_id) != 1:
                raise ValidationError(
                    f"external_id must hold one {{system: id}} pair, got {len(external_id)}", field="external_id"
                )
            if fuzzy:
                raise ValidationError("fuzzy works only with a name", field="fuzzy")
            [pair] = external_id.items()
        _ops._require_optional_text("type filter", type)
        _ops._require_bool("fuzzy", fuzzy)
        _ops._require_int("limit", limit)
        if limit < 1:
            raise ValidationError(f"limit must be >= 1, got {limit}", field="limit")
        await self._c._ensure_ready()
        schema = self._c.schema
        return await resolution.find_entities(
            await self._c._reader(),
            self._c.namespace,
            None if name is None else _ops._clean_text(name),
            type=type,
            fuzzy=fuzzy,
            limit=int(limit),
            canonical=partial(canonical_entity_type, schema=schema),
            spellings=partial(entity_type_spellings, schema=schema),
            external_id=pair,
        )

    async def evidence(
        self, id: str, *, cursor: str | None = None, limit: int = DEFAULT_PAGE_LIMIT, **options: Unpack[_NoOptions]
    ) -> Page[EvidenceRecord]:
        """List the evidence records supporting an entity, one per source, version, chunk, and quote.

        @param id (str): the entity id.
        @param cursor (str | None): the cursor from a previous page, or None to start.
        @param limit (int): page size.
        @return (Page[EvidenceRecord]): evidence ordered by evidence id; raises NotFoundError for an unknown entity.
        """
        check_options("entities.evidence", options, ["cursor", "limit"])
        return await self._page(_ops.list_evidence, id, kind="entity", cursor=cursor, limit=limit)

    async def merges(
        self, id: str, *, cursor: str | None = None, limit: int = DEFAULT_PAGE_LIMIT, **options: Unpack[_NoOptions]
    ) -> Page[MergeRecord]:
        """List the merge records of entities folded into this one, or of the merges that absorbed it when it is gone.

        @param id (str): the surviving entity id, or the id of an absorbed entity.
        @param cursor (str | None): the cursor from a previous page, or None to start.
        @param limit (int): page size.
        @return (Page[MergeRecord]): records ordered by merge id; raises NotFoundError for an unknown entity.
        """
        check_options("entities.merges", options, ["cursor", "limit"])
        return await self._page(resolution.list_merges, id, cursor=cursor, limit=limit)

    async def merge(
        self,
        survivor_id: str,
        absorbed_id: str,
        *,
        dry_run: bool = False,
        note: str | None = None,
        actor: str | None = None,
        **options: Unpack[_NoOptions],
    ) -> InsertResult:
        """Merge a stored entity into another as entity resolution would, with reason manual, so unmerge reverses it.

        @param survivor_id (str): the entity that keeps its id, name, type, and values.
        @param absorbed_id (str): the entity whose names, references, and evidence move to the survivor.
        @param dry_run (bool): write nothing; return the survivor as it would be and the unstored merge record, whose
            rewrites list every relation, preference, and decision that would move.
        @param note (str | None): why the merge is made, kept on the merge record.
        @param actor (str | None): who makes the merge, kept on the merge record.
        @return (InsertResult): the survivor, the moved relations, preferences, and decisions, the merge record, and
            the entity_merged, merge_self_loop, and contradiction warnings.
        """
        check_options("entities.merge", options, ["dry_run", "note", "actor"])
        _ops._require_bool("dry_run", dry_run)
        _ops._require_optional_text("note", note, lines=True)
        _ops._require_optional_text("actor", actor)
        await self._c._ensure_ready()
        schema = self._c.schema
        contradiction, caps = self._c._contradiction_for(None, schema)
        if contradiction == "llm":
            contradiction = "warn"

        async def merge(tx: GraphPrimitives, ns: str) -> InsertResult:
            """Merge, then stamp its writes. @param tx (GraphPrimitives): writer. @return (InsertResult): result."""
            since = _ops.now()
            result = await resolution.merge_entities(
                tx,
                ns,
                survivor_id,
                absorbed_id,
                schema,
                contradiction=contradiction,
                caps=caps,
                note=note,
                actor=actor,
                dry_run=dry_run,
            )
            return _ops.insert_outcomes(result, [], since)

        if dry_run:
            async with _ops.claim_scope():
                return await self._c._noted(await self._c._reader(), merge)
        return await self._c._write(merge)

    async def unmerge(self, merge_id: str, **options: Unpack[_NoOptions]) -> UnmergeResult:
        """Reverse one merge: recreate the absorbed entity, drop the aliases it added, and move its references back.

        @param merge_id (str): the merge record id, from entities.merges or InsertResult.merges.
        @return (UnmergeResult): the reverted record, the recreated entity, the survivor, and what moved back.
        """
        check_options("entities.unmerge", options, [])
        await self._c._ensure_ready()
        mode = "supersede" if self._c._contradiction == "llm" else self._c._contradiction
        return await self._c._write(resolution.unmerge, merge_id, self._c._caps(), mode)

    async def retype(self, id: str, type: str, *, dry_run: bool = False, **options: Unpack[_NoOptions]) -> RetypeResult:
        """Give one entity a new type and the id type:<name part>, keeping its relations and their history.

        Its relations move with every version; relation, preference, and decision ids derived from it are derived
        again; its evidence, profile, decision links, and the merge records it survived follow, as
        maintenance.rename_type moves a whole type. A new id that is already stored raises ConflictError before
        writing. Retyping the new id back to old_type undoes it. With a schema, an alias becomes its type name, and
        a type the schema does not declare gives an unknown_entity_type warning, or fails in strict mode; the entity
        is checked against its new type's properties as entities.create checks it.

        Args:
            id: the entity id.
            type: the new type.
            dry_run: write nothing; return the entity as it would be and what would move, or raise the same error.

        Returns:
            the entity under its new id, its old id and type, the relations, preferences, and decisions that moved,
            each of their ids mapped to its new id, and schema warnings.
        """
        check_options("entities.retype", options, ["dry_run"])
        _ops._require_text("type", type)
        _ops._require_bool("dry_run", dry_run)
        await self._c._ensure_ready()
        schema = self._c.schema
        type = canonical_entity_type(_ops._clean_text(type), schema)
        _ops._validate_entity_identity(_ids.entity_id(type, type), type, type)
        declared = schema is None or type in {t.name for t in schema.entities}
        warnings = self._type_warnings("entity", type, declared, "type", id)
        check = self._c._schema_check if schema is not None and declared else None
        if dry_run:
            result = await self._c._noted(await self._c._reader(), _m.retype_entity, id, type, check, False)
        else:
            result = await self._c._write(_m.retype_entity, id, type, check)
        result.warnings = [*warnings, *result.warnings]
        return result

    def iterate(
        self,
        *,
        type: str | None = None,
        name: str | None = None,
        limit: int = DEFAULT_PAGE_LIMIT,
        placeholder: bool | None = None,
        **options: Unpack[_NoOptions],
    ) -> AsyncIterator[Entity]:
        """Yield every entity across pages, following the list cursor.

        Args:
            type: filter by type, ignoring letter case; with a schema, an alias matches its type, and a type its
                subtypes.
            name: filter by exact name.
            limit: the page size per fetch, not a cap; iteration yields every match.
            placeholder: True for placeholders still waiting for their entity, False for the rest.

        Returns:
            every matching entity.
        """
        check_options("entities.iterate", options, ["type", "name", "limit", "placeholder"])
        return paginate(self.list, type=type, name=name, limit=limit, placeholder=placeholder)

    async def update(self, id: str, **fields: Unpack[_EntityUpdate]) -> Entity:
        """Update an entity's fields; scalars replace, collections merge.

        The type is part of the id, so a type change is limited to case or spacing that
        keeps the id's type prefix; anything else raises ValidationError. Use retype to
        change it.

        This is a read-modify-write, serialized per entity on the transactional backends
        (Neo4j, Memgraph). The auto-commit backends (HydraDB, Kuzu, LadybugDB, FalkorDB)
        run one write at a time per graph object, so concurrent updates in one process all apply;
        writers in separate processes are not serialized there and can lose updates.

        A type that differs only in case or spacing keeps the stored type; with a schema, a
        type naming a schema type or alias stores the schema's type name.

        Args:
            id: the entity id.
            fields: name, type, aliases, external_ids, properties, remove_aliases, remove_properties.

        A new name keeps the old one as an alias, and a name another entity of the same type
        already has adds a duplicate_name warning.

        Returns:
            the updated entity.
        """
        await self._c._ensure_ready()
        check_options("entities.update", fields, _ops._ENTITY_UPDATE_FIELDS)
        self._canonical_type(fields)
        renamed: dict[str, str] = {}
        entity = await self._c._write(_ops.update_entity, id, **self._update_options(), renamed=renamed, **fields)
        await self._warn_duplicate_names([entity], renamed)
        return entity

    async def update_many(self, updates: list[Mapping[str, Any]], **options: Unpack[_NoOptions]) -> list[Entity]:
        """Update many entities in one write, reading and writing them in batches, as update does for one.

        Every id is read and every field checked before anything is written, so a missing entity or an invalid
        field leaves the batch unwritten. Each id may appear once. On the auto-commit backends (HydraDB, Kuzu,
        LadybugDB, FalkorDB) a store failure partway through the writes can leave earlier batches written.

        @param updates (list[Mapping[str, Any]]): each entity's id with the fields update takes (name, type,
            aliases, external_ids, properties, remove_aliases, remove_properties).
        @return (list[Entity]): the updated entities, in the order given.
        """
        check_options("entities.updateMany", options, [])
        await self._c._ensure_ready()
        pairs = _ops._split_updates(updates)
        for _, fields in pairs:
            check_options("entities.updateMany", fields, _ops._ENTITY_UPDATE_FIELDS)
            self._canonical_type(fields)
        if not pairs:
            return []
        renamed: dict[str, str] = {}
        entities = await self._c._write(_ops.update_entities, pairs, **self._update_options(), renamed=renamed)
        await self._warn_duplicate_names(entities, renamed)
        return entities

    async def _warn_duplicate_names(self, entities: list[Entity], renamed: Mapping[str, str]) -> None:
        """Add a duplicate_name warning to each renamed entity whose new name is the name of another of its type.

        @param entities (list[Entity]): the updated entities, given warnings in place.
        @param renamed (Mapping[str, str]): the new name of each renamed entity, by id.
        @return (None): nothing.
        """
        if not renamed:
            return
        reader = await self._c._reader()
        canonical = partial(canonical_entity_type, schema=self._c.schema)
        for entity in entities:
            if entity.id not in renamed:
                continue
            matches = await resolution.find_entities(
                reader,
                self._c.namespace,
                entity.name,
                type=entity.type,
                fuzzy=False,
                limit=sys.maxsize,
                canonical=canonical,
            )
            own = _ids.entity_id(entity.type, entity.name)
            others = [
                m.entity.id
                for m in matches
                if m.entity.id != entity.id and _ids.entity_id(m.entity.type, m.entity.name) == own
            ]
            if others:
                entity.warnings.append(
                    InsertWarning(
                        code="duplicate_name",
                        message=f"entity {entity.id!r} was renamed to {entity.name!r}, the name of "
                        f"{others[0]!r} of the same type; a lookup by that name finds both",
                    )
                )

    def _canonical_type(self, fields: _EntityUpdate | dict[str, Any]) -> None:
        """Rewrite a type naming a schema type or alias in update fields to the schema's type name, in place.

        @param fields (dict[str, Any]): the update fields.
        @return (None): nothing.
        """
        schema = self._c.schema
        if schema is not None and isinstance(fields.get("type"), str):
            fields["type"] = canonical_entity_type(_ops._clean_text(fields["type"]), schema)

    def _update_options(self) -> dict[str, Any]:
        """The schema check and schema type names an entity update runs with.

        @return (dict[str, Any]): schema_check and schema_types, as update_entity and update_entities take them.
        """
        schema = self._c.schema
        types = frozenset(t.name for t in schema.entities) if schema is not None else ()
        return {"schema_check": self._c._schema_check, "schema_types": types}

    async def delete(self, id: str, **options: Unpack[_NoOptions]) -> DeleteResult:
        """Delete an entity, its relations, and any decision trace that references it.

        @param id (str): the entity id.
        @return (DeleteResult): counts of entities, relation versions, and decisions removed, with a certified_deleted
            warning for each certified relation removed.
        """
        check_options("entities.delete", options, [])
        await self._c._ensure_ready()
        return DeleteResult(**await self._c._write(_ops.delete_entity, id, self._c._caps()))

    async def delete_many(self, ids: list[str], **options: Unpack[_NoOptions]) -> DeleteResult:
        """Delete many entities in one write, with what delete removes for each, reading and deleting in batches.

        Ids that are not stored are skipped, so the counts say what was removed.

        @param ids (list[str]): the entity ids.
        @return (DeleteResult): counts of entities, relation versions, and decisions removed, summed over the batch,
            with a certified_deleted warning for each certified relation removed.
        """
        check_options("entities.deleteMany", options, [])
        _ops._require_list("ids", ids)
        eids = [_ids.canonical_entity_id(eid) for eid in ids]
        if not eids:
            return DeleteResult()
        await self._c._ensure_ready()
        return DeleteResult(**await self._c._write(_ops.delete_entities, eids, self._c._caps()))


trace_methods(Entities, ("create", "list", "update", "delete"))
