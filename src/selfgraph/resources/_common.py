from __future__ import annotations

import base64
import binascii
import inspect
import json
from collections.abc import AsyncIterator, Awaitable, Callable
from typing import TYPE_CHECKING, Any, TypeVar, cast

from .._execution import _store_call
from .._ops import _require_int
from .._telemetry import counted
from .._unicode import lower
from ..errors import ValidationError
from ..ids import _has_control, type_name
from ..models import InsertWarning, Page, SchemaViolation, tool_signatures
from ..schema import unknown_type_hint

if TYPE_CHECKING:
    from ..client import SelfGraph

T = TypeVar("T")


async def paginate(list_fn: Callable[..., Awaitable[Page[T]]], **filters) -> AsyncIterator[T]:
    """Yield every item across pages by following the list cursor.

    @param list_fn (Callable[..., Awaitable[Page[T]]]): a resource list method.
    @param filters: filter and limit keyword arguments forwarded to list_fn.
    @return (AsyncIterator[T]): every matching item across all pages.
    """
    cursor = None
    while True:
        page = await list_fn(cursor=cursor, **filters)
        for item in page.items:
            yield item
        if page.next_cursor is None:
            return
        cursor = page.next_cursor


async def count_of(items: AsyncIterator[Any]) -> int:
    """Count the items an iteration yields, keeping none of them.

    @param items (AsyncIterator[Any]): the items.
    @return (int): how many there are.
    """
    n = 0
    async for _ in items:
        n += 1
    return n


_MAX_OFFSET = 2**31


def encode_cursor(position: int | str) -> str:
    """Encode an offset, or the last id a keyset page returned, as an opaque cursor.

    @param position (int | str): the next offset or the last id seen.
    @return (str): the opaque cursor.
    """
    return base64.urlsafe_b64encode(str(position).encode("utf-8")).decode("ascii")


def cursor_json(value: list[Any]) -> str:
    """Write a cursor position as compact JSON, the same text in both SDKs.

    @param value (list[Any]): the position.
    @return (str): the JSON text.
    """
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False, default=repr)


def cursor_text(cursor: str | None, valid: Callable[[str], bool]) -> str | None:
    """Decode a cursor's text, requiring the exact encoding encode_cursor writes and a position valid accepts.

    @param cursor (str | None): the opaque cursor from a previous page, or None to start.
    @param valid (Callable[[str], bool]): whether the decoded text is a position this list pages by.
    @return (str | None): the encoded position, or None to start.
    """
    if cursor is None:
        return None
    if not isinstance(cursor, str):
        raise ValidationError(f"cursor must be a string, got {type_name(cursor)}")
    try:
        text = base64.urlsafe_b64decode(cursor.encode("ascii")).decode("utf-8")
    except (ValueError, binascii.Error):
        raise ValidationError(f"invalid cursor {cursor!r}", code="invalid_cursor", field="cursor") from None
    if not text or encode_cursor(text) != cursor or not valid(text):
        raise ValidationError(f"invalid cursor {cursor!r}", code="invalid_cursor", field="cursor")
    return text


def decode_cursor(cursor: str | None) -> int:
    """Decode an opaque cursor into its next offset.

    @param cursor (str | None): the opaque cursor from a previous page, or None to start.
    @return (int): the offset to resume from.
    """
    text = cursor_text(cursor, lambda t: t.isascii() and t.isdecimal() and str(int(t)) == t and int(t) < _MAX_OFFSET)
    return 0 if text is None else int(text)


def decode_key_cursor(cursor: str | None, kind: str, scope: list[Any]) -> str | None:
    """Decode an opaque keyset cursor into the last id the previous page returned, requiring the same filters.

    @param cursor (str | None): the opaque cursor from a previous page, or None to start.
    @param kind (str): the id kind the list pages by; entity accepts any 'type:name' id, others need their own prefix.
    @param scope (list[Any]): the listing's filters, which the cursor must carry unchanged.
    @return (str | None): the id to resume after, or None to start.
    """

    def valid(text: str) -> bool:
        try:
            value = json.loads(text)
        except (ValueError, RecursionError):
            return False
        if not isinstance(value, list) or len(value) != len(scope) + 1 or cursor_json(value) != text:
            return False
        last = value[-1]
        if not isinstance(last, str):
            return False
        prefix, colon, name = last.partition(":")
        return bool(
            colon
            and prefix.strip()
            and name.strip()
            and not _has_control(last)
            and (kind == "entity" or lower(prefix) == kind)
        )

    text = cursor_text(cursor, valid)
    if text is None:
        return None
    *filters, after = json.loads(text)
    if cursor_json(filters) != cursor_json(scope):
        raise ValidationError(
            f"invalid cursor {cursor!r} was returned for other filters; "
            "pass the filters of the listing that returned it",
            code="invalid_cursor",
            field="cursor",
        )
    return after


MAX_PAGE_LIMIT = 1000
DEFAULT_PAGE_LIMIT = 50


def page_limit(limit: object) -> int:
    """Validate a page size: an integer from 1 to 1000.

    @param limit (object): the requested page size.
    @return (int): the page size.
    """
    _require_int("limit", limit)
    size = int(cast(int, limit))
    if size < 1:
        raise ValidationError(f"limit must be >= 1, got {size}", field="limit")
    if size > MAX_PAGE_LIMIT:
        raise ValidationError(f"limit must be <= {MAX_PAGE_LIMIT}, got {size}", field="limit")
    return size


class Resource:
    def __init__(self, client: SelfGraph) -> None:
        self._c = client

    def __init_subclass__(cls, **kwargs: object) -> None:
        """Count each public async method of a resource as resource.method in the usage report.

        @param kwargs (object): passed to the base class.
        @return (None): the methods are wrapped in place.
        """
        super().__init_subclass__(**kwargs)
        for name, fn in list(vars(cls).items()):
            if not name.startswith("_") and inspect.iscoroutinefunction(fn):
                setattr(cls, name, counted(f"{cls.__name__.lower()}.{name}")(fn))
        tool_signatures(cls)

    async def _catalog(self) -> tuple[dict[str, int], dict[str, int]] | None:
        """Read the store's count of each entity type and current relation type, when the store has a catalog read.

        @return (tuple[dict[str, int], dict[str, int]] | None): the two counts by type, or None without a catalog read.
        """
        catalog = getattr(await self._c._reader(), "catalog", None)
        return None if catalog is None else await catalog(self._c.namespace)

    def _type_warnings(self, kind: str, new: str, declared: bool, field: str, item: str) -> list[InsertWarning]:
        """Check a new type against the schema: warn when it is not declared, or fail in strict mode.

        @param kind (str): "entity" or "relation".
        @param new (str): the new type.
        @param declared (bool): whether the schema declares it.
        @param field (str): the argument at fault in strict mode.
        @param item (str): the entity id or the type that would change.
        @return (list[InsertWarning]): an unknown_entity_type or unknown_relation_type warning, or none.
        """
        if declared or self._c._schema_mode == "off":
            return []
        message = f"{kind} type {new!r} is not in the schema{unknown_type_hint(kind, new, self._c.schema)}"
        code = "unknown_entity_type" if kind == "entity" else "unknown_relation_type"
        if self._c._schema_mode == "strict":
            violation = SchemaViolation(code=code, message=message, item=item, value=new)
            raise ValidationError(message, code="schema_violation", field=field, violations=[violation])
        return [InsertWarning(code=code, message=message)]

    @_store_call
    async def _page(
        self,
        op: Callable[..., Awaitable[list[T]]],
        *args: object,
        cursor: str | None,
        limit: int,
        by_id: str | None = None,
        scope: list[Any] | None = None,
        **filters: object,
    ) -> Page[T]:
        """Fetch one page: validate the limit and cursor, read limit + 1 rows, and set the next cursor.

        A keyset page resumes after the last id the previous page returned, so deletes and inserts between pages
        neither skip nor repeat an item; an offset page resumes at a row count.

        @param op (Callable[..., Awaitable[list[T]]]): the _ops list read, called as op(reader, namespace, *args, ...).
        @param args (object): positional arguments after the namespace.
        @param cursor (str | None): the opaque cursor from a previous page, or None to start.
        @param limit (int): the page size.
        @param by_id (str | None): the id kind to page by id (op takes after), or None to page by offset.
        @param scope (list[Any] | None): the filters a keyset cursor carries, so another listing rejects it.
        @param filters (object): filter keyword arguments forwarded to op.
        @return (Page[T]): the page; the extra row only signals a next page.
        """
        limit = page_limit(limit)
        reader, ns = await self._c._reader(), self._c.namespace
        if by_id is not None:
            scope = scope or []
            after = decode_key_cursor(cursor, by_id, scope)
            rows = await op(reader, ns, *args, skip=0, limit=limit + 1, after=after, **filters)
            next_cursor = encode_cursor(cursor_json([*scope, rows[limit - 1].id])) if len(rows) > limit else None
        else:
            offset = decode_cursor(cursor)
            rows = await op(reader, ns, *args, skip=offset, limit=limit + 1, **filters)
            next_cursor = encode_cursor(offset + limit) if len(rows) > limit else None
        return Page(items=rows[:limit], next_cursor=next_cursor)
