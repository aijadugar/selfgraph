from __future__ import annotations

from collections.abc import Callable, Collection
from itertools import count as count_from
from typing import Literal, get_args

from pydantic import TypeAdapter

from ._payload import context_payload, quote_fence
from .errors import SelfGraphError, ValidationError
from .extraction.chunking import context_tokens
from .models import ContextData, ContextRecord

__all__ = ["ContextFormat", "ContextRenderer"]

ContextFormat = Literal["prompt", "compact", "markdown", "json"]
ContextRenderer = Callable[[ContextData], str]
CONTEXT_FORMATS = get_args(ContextFormat)
_MARKERS = {
    "certified": " [certified]",
    "conflict": " [conflict]",
    "unsourced": " [unsourced]",
    "via_hub": " (via hub)",
    "reversed": " [reversed]",
    "superseded": " [superseded]",
}
_RECORDS = TypeAdapter(list[ContextRecord])
_PLACE = {"metadata", "start_offset", "end_offset", "score"}


def validate_context_format(value: object) -> None:
    """Check the context selector.

    @param value (object): format name or renderer.
    @return (None): raises on invalid input.
    """
    if not callable(value) and (not isinstance(value, str) or value not in CONTEXT_FORMATS):
        raise ValidationError(
            f"context_format must be one of {', '.join(CONTEXT_FORMATS)} or a renderer", field="context_format"
        )


def prompt_line(record: ContextRecord, n: int | None, *, multiline: bool = True) -> str:
    """Render a prompt record.

    @param record (ContextRecord): source or graph record.
    @param n (int | None): citation number.
    @param multiline (bool): retain source line boundaries.
    @return (str): framed text.
    """
    header = "SOURCE" if record.kind == "passage" else "GRAPH"
    header += "".join(_MARKERS[label] for label in record.labels)
    if n is not None:
        header += f" #{n}"
    if record.kind == "passage" and multiline:
        return context_payload(record.text, header=header)
    return f"{header} | {context_payload(record.text)}"


def _markdown_line(record: ContextRecord) -> str:
    """Render a source or graph record as a list item.

    @param record (ContextRecord): admitted record.
    @return (str): Markdown list item.
    """
    text = prompt_line(record, record.n, multiline=False)
    fence = quote_fence(text, "`", 1)
    return f"- {fence} {text} {fence}"


def render_context(renderer: ContextFormat | ContextRenderer, data: ContextData, prompt: str) -> str:
    """Render admitted context.

    @param renderer (ContextFormat | ContextRenderer): chosen renderer.
    @param data (ContextData): subgraph and admitted records.
    @param prompt (str): cached budgeted prompt text.
    @return (str): rendered context.
    """
    if renderer == "prompt":
        return prompt
    if renderer == "compact":
        return " || ".join(
            prompt_line(record, record.n, multiline=False).replace("||", r"\|\|") for record in data.records
        )
    if renderer == "markdown":
        return "\n".join(map(_markdown_line, data.records))
    if renderer == "json":
        return _RECORDS.dump_json(data.records, exclude={"__all__": _PLACE}).decode()
    try:
        rendered = renderer(data)
    except SelfGraphError:
        raise
    except Exception as exc:
        raise ValidationError(f"context renderer failed: {exc}", field="context_format") from exc
    if not isinstance(rendered, str):
        raise ValidationError("context renderer must return a string", field="context_format")
    return rendered


def _most(limit: int, fits: Callable[[int], bool]) -> int:
    """Find the largest count that fits, when every smaller one does too.

    @param limit (int): the largest count to try.
    @param fits (Callable[[int], bool]): whether a count fits; zero is taken to.
    @return (int): the count.
    """
    lo, hi = 0, limit
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if fits(mid):
            lo = mid
        else:
            hi = mid - 1
    return lo


def fit_context(
    renderer: ContextFormat | ContextRenderer,
    data: ContextData,
    prompt: str,
    budget: int,
    passage_budget: int,
    spare: Collection[str],
) -> tuple[str, list[ContextRecord]]:
    """Render admitted context, cutting records until its built-in rendering fits the budget.

    The last passages go first, until the facts fit or the passages are within their own share. Then the last
    records go. Numbered records are numbered again without a gap.

    @param renderer (ContextFormat | ContextRenderer): chosen renderer.
    @param data (ContextData): subgraph and admitted records, passages first.
    @param prompt (str): cached budgeted prompt text.
    @param budget (int): the token budget.
    @param passage_budget (int): the tokens passages may take when the graph records need the rest.
    @param spare (Collection[str]): the ids of the graph records that leave their space to passages.
    @return (tuple[str, list[ContextRecord]]): the rendered context and the records it holds.
    """

    def render(records: list[ContextRecord]) -> str:
        return render_context(renderer, ContextData(subgraph=data.subgraph, records=records), prompt)

    def fits(records: list[ContextRecord], tokens: int = budget) -> bool:
        return context_tokens(render(records)) <= tokens

    text = render(data.records)
    if renderer == "prompt" or callable(renderer) or context_tokens(text) <= budget:
        return text, data.records
    passages = sum(record.kind == "passage" for record in data.records)
    start = next((r.n for r in data.records if r.n is not None), 1)

    facts = [record for record in data.records[passages:] if record.id not in spare]

    def keep(count: int, graph: list[ContextRecord]) -> list[ContextRecord]:
        numbers = count_from(start)
        records = [*data.records[:count], *graph]
        return [r if r.n is None else r.model_copy(update={"n": next(numbers)}) for r in records]

    count = _most(passages, lambda n: fits(keep(n, facts)) or fits(data.records[:n], passage_budget))
    kept = keep(count, data.records[passages:])
    kept = kept[: _most(len(kept), lambda n: fits(kept[:n]))]
    return render(kept), kept
