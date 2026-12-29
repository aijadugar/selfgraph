from __future__ import annotations

import re
from collections.abc import Callable

from ._marks import FORMAT_CLASS
from ._unicode import IGNORABLE_CLASS, PICTOGRAPHIC_CLASS, LazyPattern

__all__ = ["context_payload", "escape_hidden", "quote_fence"]

_ESCAPED = LazyPattern(
    f"((?:[{PICTOGRAPHIC_CLASS}][\\ufe0f\\U0001f3fb-\\U0001f3ff]?\\u200d)+[{PICTOGRAPHIC_CLASS}][\\ufe0e\\ufe0f]?"
    f"|[{PICTOGRAPHIC_CLASS}][\\ufe0e\\ufe0f]|[0-9#*]\\ufe0f(?=\\u20e3))"
    f"|[\\x00-\\x08\\x0a-\\x1f\\x7f-\\x9f{FORMAT_CLASS}{IGNORABLE_CLASS}]"
)


def escape_hidden(text: str, code: Callable[[int], str]) -> str:
    """Write each control, format, and invisible character as a code, keeping emoji sequences whole.

    @param text (str): the text.
    @param code (Callable[[int], str]): renders a code point, such as "\\u202e".
    @return (str): the text with those characters written as codes.
    """
    return _ESCAPED.sub(lambda m: m[1] or code(ord(m[0])), text)


def context_payload(text: str, *, header: str | None = None) -> str:
    """Contain stored content before admitting it to an LLM prompt's SDK-owned structure.

    @param text (str): a source passage or assembled graph record, never its trust header.
    @param header (str | None): preserve passage lines and label each with this source header, such as "SOURCE".
    @return (str): display-safe content with no unlabelled physical lines.
    """
    rendered = [
        escape_hidden(row, lambda point: f"\\u{point:04x}")
        for row in re.split(r"\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]", text)
    ]
    return "\n".join(f"{header} | {row}" for row in rendered) if header else "\\n".join(rendered)


def quote_fence(text: str, mark: str, minimum: int) -> str:
    """A fence of ``mark`` repeated past the longest run of it in ``text``, so the text cannot close it.

    @param text (str): the content the fence wraps.
    @param mark (str): the single fence character.
    @param minimum (int): the shortest fence.
    @return (str): the fence.
    """
    return mark * max(minimum, 1 + max(map(len, re.findall(f"{re.escape(mark)}+", text)), default=0))
