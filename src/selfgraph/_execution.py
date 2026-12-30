from __future__ import annotations

from collections.abc import Awaitable, Callable
from contextvars import ContextVar
from functools import wraps
from typing import TYPE_CHECKING, Any, TypeVar, cast

if TYPE_CHECKING:
    from concurrent.futures import Future

    from .models import InsertWarning

_WRITE_WARNINGS: ContextVar[list[InsertWarning] | None] = ContextVar("selfgraph_write_warnings", default=None)

_ACTIVE: ContextVar[dict[int, list[bool]] | None] = ContextVar("selfgraph_execution", default=None)

_WRITING: ContextVar[dict[int, Future[None]] | None] = ContextVar("selfgraph_writing", default=None)

_CLOSING: ContextVar[frozenset[Future[None]]] = ContextVar("selfgraph_closing", default=frozenset())


_Method = TypeVar("_Method", bound=Callable[..., Awaitable[Any]])


def _running(fn: _Method) -> _Method:
    """Scope one graph operation that reads and may write, which close waits for as a whole."""

    @wraps(fn)
    async def run(self, *args, **kwargs):
        """Run the operation as one of its graph's running writes."""
        async with getattr(self, "_c", self)._writing(checks=True):
            return await fn(self, *args, **kwargs)

    return cast(_Method, run)


def _store_call(fn: _Method) -> _Method:
    """Scope one graph read, which close waits for, and hold its connection once it has run a statement."""

    @wraps(fn)
    async def run(self, *args, **kwargs):
        """Run the operation inside its store read scope, releasing the connection lease it took when it finishes."""
        graph = getattr(self, "_c", self)
        store = graph.store
        current = _ACTIVE.get()
        outer = current is None or id(store) not in current
        active = dict(current or {})
        box = active.setdefault(id(store), [False])
        token = _ACTIVE.set(active)
        try:
            async with graph._writing(read=True):
                return await fn(self, *args, **kwargs)
        finally:
            _ACTIVE.reset(token)
            if outer and box[0]:
                release = getattr(store, "_release_read", None)
                if release is not None:
                    release()

    return cast(_Method, run)
