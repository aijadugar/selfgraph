from __future__ import annotations

import contextlib
import functools
import logging
from collections.abc import Awaitable, Callable, Iterator, Mapping, Sequence
from contextvars import ContextVar
from pathlib import Path
from types import ModuleType
from typing import Any, TypeVar, cast

from ._telemetry import F, count_llm, counted
from .errors import SelfGraphError
from .models import (
    CodeIndexResult,
    InsertResult,
    InsertWarning,
    NeighborsResult,
    PathResult,
    RetrievalResult,
    SearchResult,
    SyncResult,
)

__all__ = [
    "add_usage",
    "code_index_attributes",
    "insert_attributes",
    "llm_attributes",
    "neighbors_attributes",
    "path_attributes",
    "retrieve_attributes",
    "search_attributes",
    "span",
    "sync_attributes",
    "trace_methods",
    "traced",
    "traced_method",
]

T = TypeVar("T")
Attributes = Mapping[str, str | bool | int | Sequence[str]]

_NAMESPACE: ContextVar[str | None] = ContextVar("selfgraph_log_namespace", default=None)


class _LogFields(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        """Give each selfgraph log record a code and a namespace field, None when the record has none.

        @param record (logging.LogRecord): the record.
        @return (bool): True, so the record is kept.
        """
        record.code = getattr(record, "code", None)
        record.namespace = getattr(record, "namespace", None) or _NAMESPACE.get()
        return True


_PACKAGE = Path(__file__).parent
_FIELDS = _LogFields()
for _path in _PACKAGE.rglob("*.py"):
    _parts = (__name__.rpartition(".")[0], *_path.relative_to(_PACKAGE).with_suffix("").parts)
    logging.getLogger(".".join(_parts).removesuffix(".__init__")).addFilter(_FIELDS)

_usage: ContextVar[list[int] | None] = ContextVar("selfgraph_llm_usage", default=None)


def add_usage(input_tokens: int | None, output_tokens: int | None) -> None:
    """Count the tokens one LLM call reports toward its span and the insert that made it.

    @param input_tokens (int | None): the prompt tokens, or None when the provider sent none.
    @param output_tokens (int | None): the reply tokens, or None when the provider sent none.
    @return (None): nothing.
    """
    sink = _usage.get()
    if sink is not None and (input_tokens is not None or output_tokens is not None):
        sink[0] += input_tokens or 0
        sink[1] += output_tokens or 0
        sink[2] = 1


def _used(sink: list[int]) -> dict[str, int]:
    """The token counts a span gathered.

    @param sink (list[int]): the input tokens, output tokens, and 1 when any call reported them.
    @return (dict[str, int]): input_tokens and output_tokens, or empty when no call reported them.
    """
    return {"input_tokens": sink[0], "output_tokens": sink[1]} if sink[2] else {}


@functools.cache
def _api() -> ModuleType | None:
    """Import the OpenTelemetry trace API once, or report that it is not installed.

    @return (ModuleType | None): the opentelemetry.trace module, or None without the otel extra.
    """
    try:
        from opentelemetry import trace
    except ImportError:
        return None
    return trace


@contextlib.contextmanager
def span(name: str, attributes: Attributes | None = None) -> Iterator[Callable[[Attributes], None]]:
    """Run a block inside a span of the selfgraph tracer, or plainly when OpenTelemetry is not installed.

    @param name (str): the span name.
    @param attributes (Attributes | None): the attributes known before the block; a namespace also names the block's
        log records.
    @return (Iterator[Callable[[Attributes], None]]): a function that adds attributes to the span; an error or
        cancellation sets the span status and its code and is raised unchanged.
    """
    attributes = attributes or {}
    namespace = attributes.get("selfgraph.namespace")
    token = _NAMESPACE.set(namespace) if isinstance(namespace, str) else None
    try:
        trace = _api()
        if trace is None:
            yield lambda _: None
            return
        with trace.get_tracer("selfgraph").start_as_current_span(
            name, attributes=dict(attributes), record_exception=False, set_status_on_exception=False
        ) as current:
            try:
                yield lambda more: current.set_attributes(dict(more))
            except BaseException as exc:
                code = exc.code if isinstance(exc, SelfGraphError) else "internal_error"
                current.set_attributes({"selfgraph.error.code": code, "error.type": code})
                current.set_status(trace.Status(trace.StatusCode.ERROR, code))
                raise
    finally:
        if token is not None:
            _NAMESPACE.reset(token)


async def traced(
    name: str, attributes: Attributes, call: Awaitable[T], describe: Callable[[T], Attributes] | None = None
) -> T:
    """Await a call inside a span of the selfgraph tracer, or plainly when OpenTelemetry is not installed.

    @param name (str): the span name.
    @param attributes (Attributes): the attributes known before the call.
    @param call (Awaitable[T]): the call to await.
    @param describe (Callable[[T], Attributes] | None): the attributes of its result, counts and tiers only.
    @return (T): the call's result; an error or cancellation sets the span status and its code and is raised unchanged.
    """
    if name == "selfgraph.llm":
        call = count_llm(cast(str, attributes.get("selfgraph.llm.task")), call)
    outer, sink = _usage.get(), [0, 0, 0]
    token = _usage.set(sink)
    try:
        with span(name, attributes) as note:
            try:
                result = await call
            finally:
                if name == "selfgraph.llm":
                    note({f"gen_ai.usage.{k}": v for k, v in _used(sink).items()})
            if describe is not None:
                note(describe(result))
    finally:
        _usage.reset(token)
        if outer is not None and sink[2]:
            outer[:] = [outer[0] + sink[0], outer[1] + sink[1], 1]
    if isinstance(result, InsertResult) and sink[2]:
        result.usage = _used(sink)
    return result


def traced_method(name: str, describe: Callable[[Any], Attributes] | None = None) -> Callable[[F], F]:
    """Wrap an async graph method in a span that carries the graph's namespace and the counts of its result.

    @param name (str): the span name.
    @param describe (Callable[[Any], Attributes] | None): the attributes of the method's result, or None for a method
        the usage report already counts.
    @return (Callable[[F], F]): the decorator.
    """

    def wrap(fn: F) -> F:
        @functools.wraps(fn)
        async def run(self: object, *args: object, **kwargs: object) -> object:
            graph: Any = getattr(self, "_c", self)
            return await traced(name, {"selfgraph.namespace": graph.namespace}, fn(self, *args, **kwargs), describe)

        return cast(F, run) if describe is None else counted(name.removeprefix("selfgraph."))(cast(F, run))

    return wrap


def trace_methods(cls: type, names: Sequence[str]) -> None:
    """Wrap some async methods of a resource class in spans named selfgraph.<resource>.<method>.

    @param cls (type): the resource class, such as Entities.
    @param names (Sequence[str]): the methods.
    @return (None): the methods are wrapped in place.
    """
    for name in names:
        setattr(cls, name, traced_method(f"selfgraph.{cls.__name__.lower()}.{name}")(getattr(cls, name)))


def llm_attributes(task: str, client: object) -> Attributes:
    """Name the LLM task, and the provider and model when the client has a model_id such as openai/gpt-4o-mini.

    @param task (str): extraction, resolution, or contradiction.
    @param client (object): the LLM client.
    @return (Attributes): the attributes.
    """
    model_id = getattr(client, "model_id", None)
    if not isinstance(model_id, str) or not model_id:
        return {"selfgraph.llm.task": task}
    provider, _, model = model_id.partition("/")
    if not model:
        return {"selfgraph.llm.task": task, "gen_ai.request.model": model_id}
    return {"selfgraph.llm.task": task, "gen_ai.provider.name": provider, "gen_ai.request.model": model}


def _tiers(tiers: Mapping[str, str]) -> dict[str, str]:
    """Name each tier that ran as a selfgraph.tier attribute.

    @param tiers (Mapping[str, str]): the result's tiers.
    @return (dict[str, str]): the attributes.
    """
    return {f"selfgraph.tier.{key}": value for key, value in tiers.items()}


def _status_counts(prefix: str, statuses: list[str]) -> dict[str, int]:
    """Count each status in a list of statuses under a prefix.

    @param prefix (str): the attribute prefix.
    @param statuses (list[str]): the statuses.
    @return (dict[str, int]): one count per status.
    """
    return {f"{prefix}.{s}": statuses.count(s) for s in ("added", "updated", "unchanged", "removed")}


def _warnings(warnings: list[InsertWarning]) -> Attributes:
    """Count the warnings and list their distinct codes.

    @param warnings (list[InsertWarning]): the result's warnings.
    @return (Attributes): selfgraph.warnings, and selfgraph.warning_codes in sorted order when there are any.
    """
    codes = sorted({w.code for w in warnings})
    return {"selfgraph.warnings": len(warnings), **({"selfgraph.warning_codes": codes} if codes else {})}


def _reason(reason: str | None) -> Attributes:
    """Name why a read came back empty.

    @param reason (str | None): the result's reason, such as no_seeds_matched, or None.
    @return (Attributes): selfgraph.reason, or nothing when the result has no reason.
    """
    return {} if reason is None else {"selfgraph.reason": reason}


def insert_attributes(result: InsertResult) -> Attributes:
    """Count what an insert wrote, with the tiers that ran.

    @param result (InsertResult): the insert result.
    @return (Attributes): the attributes.
    """
    return {
        "selfgraph.entities": len(result.entities),
        "selfgraph.relations": len(result.relations),
        "selfgraph.preferences": len(result.preferences),
        "selfgraph.decisions": len(result.decisions),
        "selfgraph.merges": len(result.merges),
        **_warnings(result.warnings),
        **_tiers(result.tiers),
    }


def sync_attributes(result: SyncResult) -> Attributes:
    """Count the synced sources by status, with the warnings.

    @param result (SyncResult): the sync result.
    @return (Attributes): the attributes.
    """
    statuses = [source.status for source in result.sources]
    return {
        "selfgraph.sources": len(statuses),
        **_status_counts("selfgraph.sources", statuses),
        "selfgraph.sources.moved": statuses.count("moved"),
        **_warnings(result.warnings),
    }


def retrieve_attributes(result: RetrievalResult) -> Attributes:
    """Count what a retrieval collected, with the tiers that ran.

    @param result (RetrievalResult): the retrieval result.
    @return (Attributes): the attributes.
    """
    return {
        "selfgraph.seeds": len(result.seeds),
        "selfgraph.entities": len(result.subgraph.entities),
        "selfgraph.relations": len(result.subgraph.relations),
        "selfgraph.hubs": len(result.hubs),
        "selfgraph.truncated": result.truncated,
        **_reason(result.reason),
        **_tiers(result.tiers),
    }


def search_attributes(result: SearchResult) -> Attributes:
    """Count the hits a search returned by kind, with the tiers that ran.

    @param result (SearchResult): the search result.
    @return (Attributes): the attributes.
    """
    entities = sum(h.kind == "entity" for h in result.hits)
    return {
        "selfgraph.hits": len(result.hits),
        "selfgraph.entities": entities,
        "selfgraph.passages": len(result.hits) - entities,
        **_reason(result.reason),
        **_tiers(result.tiers),
    }


def neighbors_attributes(result: NeighborsResult) -> Attributes:
    """Count the entities and relations a neighbors call reached.

    @param result (NeighborsResult): the neighbors result.
    @return (Attributes): the attributes.
    """
    return {
        "selfgraph.entities": len(result.neighbors),
        "selfgraph.relations": len(result.relations),
        "selfgraph.truncated": result.truncated,
    }


def path_attributes(result: PathResult) -> Attributes:
    """Report whether a path was found and its length.

    @param result (PathResult): the path result.
    @return (Attributes): the attributes.
    """
    return {"selfgraph.found": result.found, "selfgraph.steps": len(result.steps)}


def code_index_attributes(result: CodeIndexResult) -> Attributes:
    """Count the files a code index wrote by status, with the skipped files and the warnings.

    @param result (CodeIndexResult): the code index result.
    @return (Attributes): the attributes.
    """
    statuses = [f.status for f in result.files]
    return {
        "selfgraph.files": len(statuses),
        **_status_counts("selfgraph.files", statuses),
        "selfgraph.skipped": len(result.skipped),
        **_warnings(result.warnings),
    }
