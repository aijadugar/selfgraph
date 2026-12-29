from __future__ import annotations

from datetime import date
from functools import partial

from typing_extensions import Unpack

from .. import _ops
from .._execution import _running, _store_call
from .._redact import Redact, redactor
from .._serde import now
from ..errors import ValidationError
from ..ids import normalize_source_text, type_name
from ..models import (
    Page,
    QuoteCheck,
    SourceDiff,
    SourceEraseResult,
    SourceInfo,
    SourceRetireResult,
    _NoOptions,
    check_options,
)
from ..provenance import quote_check
from ._common import DEFAULT_PAGE_LIMIT, Resource

__all__ = ["Sources"]


class Sources(Resource):
    async def list(
        self, *, cursor: str | None = None, limit: int = DEFAULT_PAGE_LIMIT, **options: Unpack[_NoOptions]
    ) -> Page[SourceInfo]:
        """List the stored sources in id order, with their versions and counts of what each backs.

        @param cursor (str | None): the cursor from a previous page, or None to start.
        @param limit (int): the page size.
        @return (Page[SourceInfo]): the sources.
        """
        check_options("sources.list", options, ["cursor", "limit"])
        return await self._page(_ops.list_sources, cursor=cursor, limit=limit, by_id="source")

    @_store_call
    async def get(self, source_id: str, **options: Unpack[_NoOptions]) -> SourceInfo | None:
        """Look up a stored source by its id.

        @param source_id (str): the source id.
        @return (SourceInfo | None): the source, or None when the namespace never stored it.
        """
        check_options("sources.get", options, [])
        _ops._require_text("source_id", source_id)
        return await _ops.get_source(await self._c._reader(), self._c.namespace, source_id)

    @_store_call
    async def check_quotes(
        self, source_id: str, text: str, *, redact: Redact | None = None, **options: Unpack[_NoOptions]
    ) -> QuoteCheck:
        """Compare the evidence quotes stored for a source with its current text, writing nothing.

        @param source_id (str): the source id.
        @param text (str): the source's text as it reads now.
        @param redact (Redact | None): how the text is masked before it is compared, as insert.text takes it; None
            for the graph's.
        @return (QuoteCheck): how many quotes are intact, and each one that moved, is ambiguous, changed, or is gone.
        """
        check_options("sources.check_quotes", options, ["redact"])
        _ops._require_text("source_id", source_id)
        if not isinstance(text, str):
            raise ValidationError(f"text must be a string, got {type_name(text)}")
        rules = self._c._redact if redact is None else redactor(redact)
        text = normalize_source_text(text)
        if rules is not None:
            text = rules.mask(text)[0]
        at = await self._c._read_at()
        cited = await _ops.source_quotes(await self._c._reader(), self._c.namespace, source_id, at)
        return quote_check(source_id, text, cited)

    async def retire(
        self, source_id: str, *, at: date | str | None = None, **options: Unpack[_NoOptions]
    ) -> SourceRetireResult:
        """Retire a source as sync retires a removed file: what only it states stops counting, history is kept.

        @param source_id (str): the source id.
        @param at (date | str | None): when the source stopped stating its facts, default now.
        @return (SourceRetireResult): the retired relations and one warning per retired fact; empty when the source
            was retired before.
        """
        check_options("sources.retire", options, ["at"])
        _ops._require_text("source_id", source_id)
        known = now()
        when = _ops.parse_time(at, "at") or known
        _ops.require_not_future("at", when, "retire a source at")
        mode, caps = self._c._contradiction_for(None, self._c._schema)
        settle = caps if mode in ("supersede", "llm") else None
        op = partial(_ops.retire_source, ns=self._c.namespace, source_id=source_id, at=when, known=known, caps=settle)
        removed = await self._c._in_tx(op)
        if removed is None:
            return SourceRetireResult(source_id=source_id)
        retired, notes = removed
        warnings = [w.model_copy(update={"source_id": source_id}) for w in notes]
        return SourceRetireResult(source_id=source_id, source_diff=SourceDiff(retired=retired), warnings=warnings)

    @_running
    async def erase(self, source_id: str, *, dry_run: bool = False, **options: Unpack[_NoOptions]) -> SourceEraseResult:
        """Erase a source for good: its versions, passages, and evidence, and the facts no other source backs.

        @param source_id (str): the source id.
        @param dry_run (bool): only count what would go and write nothing.
        @return (SourceEraseResult): the delete counts, the erased fact ids, and the versions, passages, and evidence
            records removed, or that would be with dry_run.
        """
        check_options("sources.erase", options, ["dry_run"])
        _ops._require_text("source_id", source_id)
        _ops._require_bool("dry_run", dry_run)
        if dry_run:
            reader = await self._c._reader()
            found = await _ops.erase_source(reader, self._c.namespace, source_id, self._c._caps(), dry_run=True)
        else:
            found = await self._c._write(_ops.erase_source, source_id, self._c._caps())
        return SourceEraseResult(source_id=source_id, dry_run=dry_run, **found)
