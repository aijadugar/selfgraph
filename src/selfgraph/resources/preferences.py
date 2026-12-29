from __future__ import annotations

from collections.abc import AsyncIterator, Iterable, Mapping
from datetime import date
from typing import Any

from typing_extensions import Unpack

from .. import _ops
from .._execution import _store_call
from .._tracing import trace_methods
from ..errors import NotFoundError
from ..ids import _canonical_id, preference_key
from ..models import (
    CorrectedPreference,
    DeleteResult,
    InsertWarning,
    JsonValue,
    Page,
    Preference,
    Stance,
    _NoOptions,
    check_options,
)
from ..protocols import GraphPrimitives
from ..schema import log_schema_warnings
from ._common import DEFAULT_PAGE_LIMIT, Resource, paginate

__all__ = ["Preferences"]


class Preferences(Resource):
    async def create(
        self,
        subject_entity: str,
        key: str,
        value_entity: str,
        *,
        id: str | None = None,
        stance: Stance = "preference",
        about_entity: str | None = None,
        strength: float | None = None,
        properties: Mapping[str, JsonValue] | None = None,
        event_time: date | str | None = None,
        **options: Unpack[_NoOptions],
    ) -> Preference:
        """Create a preference; fail if its id exists, except one its opposite stance retired is reasserted.

        The preference retires its current opposite stance on the same subject, key, and value with a
        "preference_superseded" warning, and gets a "preference_value_changed" warning when the subject's key holds
        other values with the same stance. Use insert.facts for idempotent upserts.

        @param options (Any): extra option names to reject.
        @return (Preference): the created preference.
        """
        check_options(
            "preferences.create", options, ["id", "stance", "about_entity", "strength", "properties", "event_time"]
        )
        found: list[InsertWarning] = []

        async def create(tx: GraphPrimitives, ns: str) -> Preference:
            """Create the preference in one attempt. @param tx (GraphPrimitives): writer. @return (Preference): it."""
            found.clear()
            return await _ops.create_preference(
                tx,
                ns,
                subject_entity=subject_entity,
                key=key,
                value_entity=value_entity,
                id=id,
                stance=stance,
                about_entity=about_entity,
                strength=strength,
                properties=properties,
                event_time=event_time,
                warnings=found,
            )

        pref = await self._c._write(create)
        pref.warnings.extend(found)
        log_schema_warnings(found)
        return pref

    @_store_call
    async def get(
        self,
        id: str,
        *,
        as_of: date | str | None = None,
        known_at: date | str | None = None,
        **options: Unpack[_NoOptions],
    ) -> Preference | None:
        """Look up the current version of a preference by its id, or the version valid at a point in time.

        @param id (str): the preference id.
        @param as_of (date | str | None): fetch the version valid at this time, as retrieve reads it, or None for now.
        @param known_at (date | str | None): read only what the graph held at this time; alone, it also sets as_of.
        @return (Preference | None): the version, or None when there is none.
        """
        check_options("preferences.get", options, ["as_of", "known_at"])
        _ops._validate_own_id("preference", id)
        at = await self._c._read_at(as_of, known_at)
        return await _ops.get_preference(await self._c._reader(), self._c.namespace, id, at)

    @_store_call
    async def list(
        self,
        subject_entity: str | None = None,
        *,
        key: str | None = None,
        stance: Stance | None = None,
        cursor: str | None = None,
        limit: int = DEFAULT_PAGE_LIMIT,
        **options: Unpack[_NoOptions],
    ) -> Page[Preference]:
        """List matching records in id order.

        @param options (Any): extra option names to reject.
        @return (Page): the matching records.
        """
        check_options("preferences.list", options, ["key", "stance", "cursor", "limit"])
        return await self._page(
            _ops.list_preferences,
            subject_entity=subject_entity,
            key=key,
            stance=stance,
            cursor=cursor,
            limit=limit,
            by_id="preference",
            scope=[_canonical_id(subject_entity), preference_key(key) if isinstance(key, str) else key, stance],
            at=await self._c._read_at(),
        )

    def iterate(
        self,
        subject_entity: str | None = None,
        *,
        key: str | None = None,
        stance: Stance | None = None,
        limit: int = DEFAULT_PAGE_LIMIT,
        **options: Unpack[_NoOptions],
    ) -> AsyncIterator[Preference]:
        """Yield preferences across pages, following the list cursor.

        @param subject_entity (str | None): the subject entity id, or None for every subject.
        @param key (str | None): filter by dimension key.
        @param stance (Stance | None): filter by preference or disinterest.
        @param limit (int): the page size per fetch, not a cap; iteration yields every match.
        @return (AsyncIterator[Preference]): every matching preference.
        """
        check_options("preferences.iterate", options, ["key", "stance", "limit"])
        return paginate(self.list, subject_entity=subject_entity, key=key, stance=stance, limit=limit)

    @_store_call
    async def versions(self, id: str, *, newest_first: bool = True, **options: Unpack[_NoOptions]) -> list[Preference]:
        """List every version of a preference, retired ones included.

        @param id (str): the preference id.
        @param newest_first (bool): order newest first when True.
        @return (list[Preference]): the versions; raises NotFoundError when the id has none.
        """
        check_options("preferences.versions", options, ["newest_first"])
        _ops._require_bool("newest_first", newest_first)
        _ops._validate_own_id("preference", id)
        reader = await self._c._reader()
        versions = await _ops.list_preference_versions(reader, self._c.namespace, id, newest_first=newest_first)
        if not versions:
            raise NotFoundError("Preference", id, namespace=self._c.namespace)
        return versions

    async def update(
        self,
        id: str,
        *,
        strength: float | None = None,
        properties: Mapping[str, JsonValue] | None = None,
        remove_properties: Iterable[str] = (),
        event_time: date | str | None = None,
        clear: Iterable[str] = (),
        **extra: object,
    ) -> Preference:
        """Create a new version of a preference with changed strength or properties.

        None keeps a field; name it in clear to remove its value instead.

        This is a read-modify-write, serialized per preference on the transactional
        backends (Neo4j, Memgraph). The auto-commit backends (HydraDB, Kuzu, LadybugDB, FalkorDB)
        run one write at a time per graph object, so concurrent updates in one process all apply;
        writers in separate processes are not serialized there and can lose updates.

        @param id (str): the preference id.
        @param strength (float | None): the new strength.
        @param properties (Mapping[str, JsonValue] | None): properties to merge.
        @param remove_properties (Iterable[str]): property keys to drop.
        @param event_time (date | str | None): the new valid time.
        @param clear (Iterable[str]): fields to clear: strength, about_entity, or event_time.
        @return (Preference): the new current version.
        """
        check_options(
            "preferences.update", extra, ("strength", "properties", "remove_properties", "event_time", "clear")
        )
        _ops._validate_own_id("preference", id)
        return await self._c._write(
            _ops.update_preference,
            id,
            strength=strength,
            properties=properties,
            remove_properties=remove_properties,
            event_time=event_time,
            clear=clear,
        )

    async def correct(
        self, id: str, *, event_time: date | str, revision: int | None = None, **options: Unpack[_NoOptions]
    ) -> CorrectedPreference:
        """Correct when a revision of a preference took effect, in place, instead of adding a later version.

        Moving the current revision also moves the retirement of the opposite stance it retired, or brings that one
        back as current when it now took effect later. A read with known_at before the correction still sees the old
        time. See relations.correct.

        @param id (str): the preference id.
        @param event_time (date | str): when the revision really took effect.
        @param revision (int | None): the revision to correct, or None for the current one.
        @return (CorrectedPreference): the corrected revision, and the ids of the preferences whose validity changed;
            raises ValidationError for a retired preference or an unknown revision.
        """
        check_options("preferences.correct", options, ["event_time", "revision"])
        _ops._validate_own_id("preference", id)
        return await self._c._write(_ops.correct_preference, id, event_time, revision)

    async def delete(self, id: str, **options: Unpack[_NoOptions]) -> DeleteResult:
        """Delete a preference and every version of it.

        The opposite stance it retired is current again when a current source or a hand write still states it.

        @param id (str): the preference id.
        @return (DeleteResult): the count of preference versions removed; raises NotFoundError when the id is unknown.
        """
        check_options("preferences.delete", options, [])
        _ops._validate_own_id("preference", id)
        counts: dict[str, Any] = dict(await self._c._write(_ops.delete_preference, id))
        return DeleteResult(**counts)


trace_methods(Preferences, ("create", "list", "update", "delete"))
