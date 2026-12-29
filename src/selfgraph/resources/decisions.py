from __future__ import annotations

from collections.abc import AsyncIterator, Iterable
from datetime import date
from typing import Any, Literal, TypedDict

from typing_extensions import Unpack

from .. import _ops
from .._execution import _store_call
from .._tracing import trace_methods
from ..errors import ValidationError
from ..ids import _canonical_id
from ..models import DecisionTrace, DeleteResult, Page, Status, _NoOptions, check_options
from ..retrieval import decision_at
from ._common import DEFAULT_PAGE_LIMIT, Resource, paginate

__all__ = ["Decisions"]


class _DecisionUpdate(TypedDict, total=False):
    title: str
    steps: list[str]
    actor_entity: str | None
    summary: str | None
    rationale: str | None
    outcome_entity: str | None
    alternative_entities: list[str]
    status: Status
    event_time: date | str | None


class Decisions(Resource):
    async def create(
        self,
        title: str,
        *,
        steps: Iterable[str] = (),
        id: str | None = None,
        actor_entity: str | None = None,
        summary: str | None = None,
        rationale: str | None = None,
        outcome_entity: str | None = None,
        alternative_entities: Iterable[str] = (),
        status: Status = "completed",
        event_time: date | str | None = None,
        **options: Unpack[_NoOptions],
    ) -> DecisionTrace:
        """Create a decision trace; fail if its id exists. Use insert.facts for idempotent upserts.

        @param title (str): the decision title.
        @param steps (Iterable[str]): ids of relations that already exist, in order, default none; they are not checked
            to connect.
        @param id (str | None): explicit id, else derived.
        @param actor_entity (str | None): the deciding entity id.
        @param summary (str | None): a short summary.
        @param rationale (str | None): why the decision was made.
        @param outcome_entity (str | None): the resulting entity id.
        @param alternative_entities (Iterable[str]): entity ids that were considered and not chosen.
        @param status (Status): the decision status.
        @param event_time (date | str | None): the decision's valid time.
        @return (DecisionTrace): the recorded trace.
        """
        check_options(
            "decisions.create",
            options,
            [
                "steps",
                "id",
                "actor_entity",
                "summary",
                "rationale",
                "outcome_entity",
                "alternative_entities",
                "status",
                "event_time",
            ],
        )
        return await self._c._write(
            _ops.create_trace,
            title=title,
            steps=steps,
            id=id,
            actor_entity=actor_entity,
            summary=summary,
            rationale=rationale,
            outcome_entity=outcome_entity,
            alternative_entities=alternative_entities,
            status=status,
            event_time=event_time,
        )

    @_store_call
    async def get(
        self,
        id: str,
        *,
        as_of: date | str | None = None,
        known_at: date | str | None = None,
        **options: Unpack[_NoOptions],
    ) -> DecisionTrace | None:
        """Look up a decision trace by its id, now or as retrieve shows it at a point in time.

        @param id (str): the decision id.
        @param as_of (date | str | None): keep the trace only when it took effect by this time and every entity it
            names was visible then, or None for now.
        @param known_at (date | str | None): read only what the graph held at this time; alone, it also sets as_of.
        @return (DecisionTrace | None): the trace, or None when the id is unknown or it was not visible at as_of.
        """
        check_options("decisions.get", options, ["as_of", "known_at"])
        _ops._validate_own_id("decision", id)
        at = _ops.parse_as_of(as_of, known_at)
        trace = await _ops.get_trace(await self._c._reader(), self._c.namespace, id)
        return trace if trace is None or at is None else await decision_at(self._c, trace, at)

    async def list(
        self,
        *,
        actor_entity: str | None = None,
        status: Status | None = None,
        cursor: str | None = None,
        limit: int = DEFAULT_PAGE_LIMIT,
        **options: Unpack[_NoOptions],
    ) -> Page[DecisionTrace]:
        """List matching records in id order.

        @param options (Any): extra option names to reject.
        @return (Page): the matching records.
        """
        check_options("decisions.list", options, ["actor_entity", "status", "cursor", "limit"])
        return await self._page(
            _ops.list_traces,
            actor_entity=actor_entity,
            status=status,
            cursor=cursor,
            limit=limit,
            by_id="decision",
            scope=[_canonical_id(actor_entity), status],
        )

    def iterate(
        self,
        *,
        actor_entity: str | None = None,
        status: Status | None = None,
        limit: int = DEFAULT_PAGE_LIMIT,
        **options: Unpack[_NoOptions],
    ) -> AsyncIterator[DecisionTrace]:
        """Yield every decision trace across pages, following the list cursor.

        @param actor_entity (str | None): filter by actor entity.
        @param status (Status | None): filter by status.
        @param limit (int): the page size per fetch, not a cap; iteration yields every match.
        @return (AsyncIterator[DecisionTrace]): every matching decision trace.
        """
        check_options("decisions.iterate", options, ["actor_entity", "status", "limit"])
        return paginate(self.list, actor_entity=actor_entity, status=status, limit=limit)

    async def update(
        self,
        id: str,
        *,
        clear: Iterable[
            Literal[
                "actor_entity", "summary", "rationale", "outcome_entity", "alternative_entities", "steps", "event_time"
            ]
        ] = (),
        **fields: Unpack[_DecisionUpdate],
    ) -> DecisionTrace:
        """Update a trace while keeping omitted fields.

        Args:
            id: The trace id.
            clear: Fields to reset to None or to an empty list.
            **fields: Changes to the title, status, steps, or other trace fields.

        Returns:
            The updated trace.
        """
        _ops._validate_own_id("decision", id)
        return await self._c._write(_ops.update_trace, id, clear=clear, **fields)

    async def correct(self, id: str, *, event_time: date | str, **options: Unpack[_NoOptions]) -> DecisionTrace:
        """Correct when a decision took effect. A decision keeps no versions, so its event_time is set in place.

        @param id (str): the decision id.
        @param event_time (date | str): when the decision really took effect.
        @return (DecisionTrace): the corrected trace.
        """
        check_options("decisions.correct", options, ["event_time"])
        _ops._validate_own_id("decision", id)
        if _ops.parse_time(event_time, "event_time") is None:
            raise ValidationError(
                f"correcting decision {id} needs event_time, the time it really took effect", field="event_time"
            )
        return await self._c._write(_ops.update_trace, id, event_time=event_time)

    async def delete(self, id: str, **options: Unpack[_NoOptions]) -> DeleteResult:
        """Delete a decision trace and its steps.

        @param id (str): the decision id.
        @return (DeleteResult): the count of decisions removed; raises NotFoundError when the id is unknown.
        """
        check_options("decisions.delete", options, [])
        _ops._validate_own_id("decision", id)
        counts: dict[str, Any] = dict(await self._c._write(_ops.delete_trace, id))
        return DeleteResult(**counts)


trace_methods(Decisions, ("create", "list", "update", "delete"))
