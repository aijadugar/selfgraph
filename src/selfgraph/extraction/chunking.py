from __future__ import annotations

import logging
import re
from bisect import bisect_left, bisect_right
from dataclasses import dataclass
from itertools import accumulate
from math import ceil
from typing import TYPE_CHECKING, Literal

from .._ops import _require_int
from ..errors import ValidationError, error_reason

if TYPE_CHECKING:
    from tiktoken import Encoding


__all__ = ["CHUNKINGS", "Chunk", "Chunking", "chunk_markdown", "chunk_text", "count_tokens"]

Chunking = Literal["tokens", "markdown"]
CHUNKINGS: tuple[Chunking, ...] = ("tokens", "markdown")
DEFAULT_CHUNK_SIZE = 512

_log = logging.getLogger(__name__)


@dataclass
class _EncoderCache:
    encoder: Encoding | None = None
    ready: bool = False


_ENCODER = _EncoderCache()
_TOKEN_SIZES: dict[int, int] = {}
_AS_SPACE = str.maketrans("\x85\ufeff", "  ")
_HEADING = re.compile(r" {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*", re.S)
_CLOSING = re.compile(r"(?:^|[ \t]+)#+$")
_FENCE = re.compile(r" {0,3}(`{3,}(?=[^`]*$)|~{3,})")
_FENCE_END = re.compile(r" {0,3}(`{3,}|~{3,})[ \t]*")
_LIST = re.compile(r"( {0,3})(?:[-*+]|[0-9]{1,9}[.)])(?=[ \t]|$)")
_CODE_SPAN = re.compile(r"\x00|(`+)(.+?)\1")
_CODE_MARK = re.compile(r"\x00([0-9]+)\x00")
_LINK = re.compile(r"!?\[([^\]]*)\]\([^)]*\)")
_STARS = re.compile(r"(\*{1,3})(?=\S)(.+?)(?<=\S)\1")
_UNDERSCORES = re.compile(r"(?<![A-Za-z0-9])(_{1,3})(?=\S)(.+?)(?<=\S)\1(?![A-Za-z0-9])")
_RUN = re.compile(r"([A-Za-z]+)|([0-9]+)|([\x80-\U0010ffff]+)|(\n)|[!-/:-@\[-`{-~]+")


def _encoder() -> Encoding | None:
    """Return a cached tiktoken encoder, or None when tiktoken is not installed or cl100k_base fails to load.

    @return (Encoding | None): the encoder, or None.
    """
    if not _ENCODER.ready:
        _ENCODER.ready = True
        try:
            import tiktoken
        except ImportError:
            return None
        try:
            _ENCODER.encoder = tiktoken.get_encoding("cl100k_base")
        except (ImportError, OSError, ValueError, RuntimeError) as exc:
            _log.warning(
                "tiktoken is installed but could not load cl100k_base (%s); token counts and chunks fall back to a "
                "length estimate; set TIKTOKEN_CACHE_DIR to a directory holding the cached encoding to run offline",
                error_reason(exc),
            )
    return _ENCODER.encoder


def count_tokens(text: str) -> int:
    """Count tokens with tiktoken when installed, falling back to a length estimate.

    @param text (str): the text to measure.
    @return (int): the token count.
    """
    enc = _encoder()
    if enc is None:
        return max(1, len(text) // 4)
    return len(_encode(enc, text))


def context_tokens(text: str) -> int:
    """Count tokens with tiktoken when installed, else by estimate_tokens, as retrieve's budget counts them.

    @param text (str): the text to measure.
    @return (int): the token count, 0 for empty text.
    """
    enc = _encoder()
    return estimate_tokens(text) if enc is None else len(_encode(enc, text))


def estimate_tokens(text: str) -> int:
    """Estimate tokens per run of text so the count stays above tiktoken's on most text.

    A run of ASCII letters counts one token per 4 letters, digits one per 3, punctuation one per 2, a newline one,
    and other characters one per 2 UTF-8 bytes, an emoji 3.

    @param text (str): the text to measure.
    @return (int): the estimate, 0 for empty text.
    """
    total = 0
    for m in _RUN.finditer(text):
        letters, digits, wide, newline = m.groups()
        if letters:
            total += ceil(len(letters) / 4)
        elif digits:
            total += ceil(len(digits) / 3)
        elif wide:
            total += ceil(sum(2 if ord(c) < 0x800 else 3 if ord(c) < 0x10000 else 6 for c in wide) / 2)
        else:
            total += 1 if newline else ceil(len(m.group()) / 2)
    return total


def _encode(enc: Encoding, text: str) -> list[int]:
    """Encode text as ordinary text, so a special token such as <|endoftext|> in it is tokenized and not rejected.

    U+0085 and U+FEFF encode as spaces, since the regex engines of the two SDKs disagree on whether they are whitespace.

    @param enc (Encoding): the tiktoken encoder.
    @param text (str): the text to encode.
    @return (list[int]): the tokens.
    """
    return enc.encode(text if text.isascii() else text.translate(_AS_SPACE), disallowed_special=())


_CONTINUATION = bytes(range(0x80, 0xC0))


def _char_bounds(enc: Encoding, tokens: list[int], text: str) -> list[int]:
    """Map each token boundary to a character offset in text, moving a boundary inside a character to its start.

    @param enc (Encoding): the tiktoken encoder.
    @param tokens (list[int]): the tokens of text.
    @param text (str): the encoded text.
    @return (list[int]): len(tokens) + 1 character offsets, the first 0 and the last len(text).
    """
    if text.isascii():
        for token in set(tokens).difference(_TOKEN_SIZES):
            _TOKEN_SIZES[token] = len(enc.decode_single_token_bytes(token))
        return list(accumulate(map(_TOKEN_SIZES.__getitem__, tokens), initial=0))
    pieces = enc.decode_tokens_bytes(tokens)
    bounds = [0]
    chars = 0
    for piece, after in zip(pieces, pieces[1:], strict=False):
        chars += len(piece.translate(None, _CONTINUATION))
        bounds.append(chars - 1 if after and after[0] & 0xC0 == 0x80 else chars)
    bounds.append(len(text))
    return bounds


@dataclass(frozen=True)
class Chunk:
    index: int
    text: str
    start_offset: int
    end_offset: int
    section: str | None = None


def _require_count(field: str, value: object, *, minimum: int, named: bool = False) -> None:
    """Validate a chunking size is an integer no smaller than the minimum.

    @param field (str): the parameter name, for the message.
    @param value (object): the value to check.
    @param minimum (int): the smallest accepted value.
    @param named (bool): name the field on the error, for an option a caller passes by that name.
    @return (None): nothing; raises ValidationError on a non-integer or a value below the minimum.
    """
    _require_int(field, value)
    count = int(value)  # type: ignore[arg-type]
    if count < minimum:
        raise ValidationError(f"{field} must be at least {minimum}, got {count}", field=field if named else None)


def _sizes(max_tokens: int, overlap_tokens: int | None, names: tuple[str, str] | None = None) -> tuple[int, int]:
    """Validate the chunk size and overlap, defaulting the overlap to min(64, max_tokens // 4).

    @param max_tokens (int): the maximum tokens per chunk.
    @param overlap_tokens (int | None): the token overlap, or None for the default.
    @param names (tuple[str, str] | None): the option names to report and set as the error field, or None for
        max_tokens and overlap_tokens with no field.
    @return (tuple[int, int]): the size and the overlap.
    """
    size_name, overlap_name = names or ("max_tokens", "overlap_tokens")
    _require_count(size_name, max_tokens, minimum=1, named=names is not None)
    size = int(max_tokens)
    if overlap_tokens is None:
        overlap_tokens = min(64, size // 4)
    _require_count(overlap_name, overlap_tokens, minimum=0, named=names is not None)
    overlap = int(overlap_tokens)
    if overlap >= size:
        raise ValidationError(
            f"{overlap_name} ({overlap}) must be smaller than {size_name} ({size})",
            field=overlap_name if names is not None else None,
        )
    return size, overlap


def chunk_sizes(chunk_size: object = None, chunk_overlap: object = None) -> tuple[int, int] | None:
    """Validate the chunk_size and chunk_overlap options of a call that stores source text.

    @param chunk_size (object): the maximum tokens per chunk, or None for 512.
    @param chunk_overlap (object): the token overlap, or None for min(64, chunk_size // 4).
    @return (tuple[int, int] | None): the size and the overlap, or None when they are the defaults.
    """
    if chunk_size is None and chunk_overlap is None:
        return None
    size = DEFAULT_CHUNK_SIZE if chunk_size is None else chunk_size
    sizes = _sizes(size, chunk_overlap, ("chunk_size", "chunk_overlap"))  # type: ignore[arg-type]
    return None if sizes == _sizes(DEFAULT_CHUNK_SIZE, None) else sizes


def require_chunking(chunking: object) -> None:
    """Validate a chunking mode.

    @param chunking (object): the mode to check.
    @return (None): nothing; raises ValidationError for anything but "tokens" or "markdown".
    """
    if chunking not in CHUNKINGS:
        raise ValidationError(f"chunking must be one of {', '.join(CHUNKINGS)}, got {chunking!r}", field="chunking")


def chunk_by(text: str, chunking: Chunking, sizes: tuple[int, int] | None = None) -> list[Chunk]:
    """Split text with a chunking mode, at the given sizes or the mode's defaults.

    @param text (str): the text to split.
    @param chunking (Chunking): "tokens" for chunk_text, or "markdown" for chunk_markdown.
    @param sizes (tuple[int, int] | None): the chunk size and overlap from chunk_sizes, or None for the defaults.
    @return (list[Chunk]): the chunks, in order.
    """
    split = chunk_markdown if chunking == "markdown" else chunk_text
    if sizes is None:
        return split(text)
    return split(text, max_tokens=sizes[0], overlap_tokens=sizes[1])


_MAX_PLAIN_TITLE = 1000


def _plain_title(title: str) -> str:
    """Drop the inline markup of a heading: emphasis keeps its words, a link or image its text, a code span its code.

    @param title (str): the heading text.
    @return (str): the text without markup, or the text unchanged when it is over 1000 characters.
    """
    if len(title) > _MAX_PLAIN_TITLE:
        return title
    code: list[str] = []

    def hide(span: re.Match[str]) -> str:
        code.append(span[2] or span[0])
        return f"\x00{len(code) - 1}\x00"

    text = _LINK.sub(r"\1", _CODE_SPAN.sub(hide, title))
    while (plain := _UNDERSCORES.sub(r"\2", _STARS.sub(r"\2", text))) != text:
        text = plain
    return _CODE_MARK.sub(lambda mark: code[int(mark[1])], text)


def chunk_markdown(text: str, *, max_tokens: int = 512, overlap_tokens: int | None = None) -> list[Chunk]:
    """Split markdown on ATX headings outside front matter and fenced code into bounded section windows.

    @param text (str): the markdown to split.
    @param max_tokens (int): the maximum tokens per chunk, at least 1.
    @param overlap_tokens (int | None): the token overlap within a section, or None for min(64, max_tokens // 4).
    @return (list[Chunk]): the chunks, in order, none spanning two sections, each with its heading path joined
        with " > " as section ("" before the first heading); a section with nothing under its heading has none.
    """
    size, overlap = _sizes(max_tokens, overlap_tokens)
    sections: list[tuple[int, int, str]] = [(0, 0, "")]
    tables: dict[int, list[tuple[int, int, int]]] = {}
    path: list[tuple[int, str]] = []
    fence = ""
    offset = 0
    rows = text.split("\n")
    front_end = (
        next((i for i, row in enumerate(rows[1:], 1) if row.removesuffix("\r") in ("---", "...")), 0)
        if rows[0].removesuffix("\r") == "---"
        else 0
    )
    for number, line in enumerate(rows):
        row = line.removesuffix("\r")
        if number <= front_end and front_end:
            pass
        elif fence:
            close = _FENCE_END.fullmatch(row)
            fence = "" if close and close.group(1).startswith(fence) else fence
        elif mark := _FENCE.match(row):
            fence = mark.group(1)
        elif heading := _HEADING.fullmatch(row):
            level = len(heading.group(1))
            path = [(depth, title) for depth, title in path if depth < level]
            path.append((level, _plain_title(_CLOSING.sub("", heading.group(2) or "").strip(" \t"))))
            sections.append((offset, offset + len(line) + 1, " > ".join(title for _, title in path if title)))
        elif "|" in row and "-" in row and number and (span := _pipe_table(rows, number, offset, len(text))):
            tables.setdefault(sections[-1][0], []).append(span)
        offset += len(line) + 1
    chunks: list[Chunk] = []
    for (start, body, section), (end, *_) in zip(sections, [*sections[1:], (len(text),)], strict=True):
        if not text[body:end].strip():
            continue
        pieces = _markdown_windows(text[start:end], size=size, overlap=overlap)
        if (
            start in tables
            and len(pieces) > 1
            and any(
                not any(start + c.start_offset <= first and start + c.end_offset >= stop for c in pieces)
                for first, _, stop in tables[start]
            )
        ):
            pieces = _table_windows(text, start, end, tables[start], size, overlap)
        for piece in pieces:
            shift = {"start_offset": start + piece.start_offset, "end_offset": start + piece.end_offset}
            chunks.append(Chunk(index=len(chunks), text=piece.text, section=section, **shift))
    return chunks


def _pipe_cells(row: str) -> list[str]:
    """Split a pipe row on unescaped delimiters.

    @param row (str): one markdown line.
    @return (list[str]): cells without optional outer pipes.
    """
    cells = re.sub(r"\\.", "x", row.strip()).split("|")
    if len(cells) < 2:
        return []
    return cells[int(not cells[0]) : len(cells) - int(not cells[-1])]


def _is_heading(row: str) -> bool:
    """Tell whether a line opens an ATX heading without a backtracking regex.

    @param row (str): one markdown line.
    @return (bool): whether the line is a heading.
    """
    body = row.lstrip(" ")
    marks = len(body) - len(body.lstrip("#"))
    return len(row) - len(body) <= 3 and 1 <= marks <= 6 and body[marks : marks + 1] in ("", " ", "\t")


def _pipe_table(rows: list[str], i: int, offset: int, length: int) -> tuple[int, int, int] | None:
    """Find the source span of a table at a possible delimiter row.

    @param rows (list[str]): document lines.
    @param i (int): delimiter line index.
    @param offset (int): delimiter start.
    @param length (int): document length.
    @return (tuple[int, int, int] | None): header start, body start and table end.
    """
    cells = _pipe_cells(rows[i])
    if not cells or not all(re.fullmatch(r":?-+:?", cell.strip()) for cell in cells):
        return None
    if len(_pipe_cells(rows[i - 1])) != len(cells) or _is_heading(rows[i - 1]):
        return None
    body = end = offset + len(rows[i]) + 1
    for j in range(i + 1, len(rows)):
        row = rows[j]
        if _FENCE.match(row) or _is_heading(row) or not _pipe_cells(row):
            break
        if (
            j + 1 < len(rows)
            and re.fullmatch(r"[ \t:|\-\r]+", rows[j + 1])
            and "|" in rows[j + 1]
            and "-" in rows[j + 1]
        ):
            break
        end += len(row) + 1
    return (offset - len(rows[i - 1]) - 1, body, min(length, end)) if end > body else None


def _table_windows(
    text: str, start: int, end: int, tables: list[tuple[int, int, int]], size: int, overlap: int
) -> list[Chunk]:
    """Reserve header space in split tables and keep offsets relative to the original section.

    @param text (str): source document.
    @param start (int): section start.
    @param end (int): section end.
    @param tables (list[tuple[int, int, int]]): table spans.
    @param size (int): token budget.
    @param overlap (int): overlap within windows.
    @return (list[Chunk]): section windows with labels on each continuation.
    """
    chunks: list[Chunk] = []
    cursor = start

    def prose(until: int) -> None:
        for c in _markdown_windows(text[cursor:until], size=size, overlap=overlap):
            chunks.append(Chunk(len(chunks), c.text, cursor - start + c.start_offset, cursor - start + c.end_offset))

    for first, body, stop in tables:
        header = text[first:body]
        room = size - (count_tokens(header) if _encoder() else ceil(len(header) / 4))
        if room < 1:
            continue
        pieces = _markdown_windows(text[body:stop], size=room, overlap=min(overlap, room - 1), table=True)
        if any(count_tokens(header + c.text) > size for c in pieces):
            continue
        prose(first)
        for c in pieces:
            begin = first if c.index == 0 else body + c.start_offset
            chunks.append(Chunk(len(chunks), header + c.text, begin - start, body - start + c.end_offset))
        cursor = stop
    prose(end)
    return chunks


def _markdown_marks(text: str) -> tuple[list[int], list[int], list[int], list[tuple[int, int]]]:
    """Scan markdown lines for the offsets that bound a clean chunk cut.

    @param text (str): the section text.
    @return (tuple[list[int], list[int], list[int], list[tuple[int, int]]]): block edges (fence closes and blank
        lines), every non-heading line end, list-item closes, and the protected (open, close) ranges of fenced blocks
        and list items sorted by open.
    """
    blocks: list[int] = []
    lines: list[int] = []
    items: list[int] = []
    ranges: list[tuple[int, int]] = []
    fence = ""
    fence_open = 0
    item_open: int | None = None
    item_indent = 0
    item_end = 0
    offset = 0

    def close_item() -> None:
        nonlocal item_open
        if item_open is not None:
            items.append(item_end)
            ranges.append((item_open, item_end))
            item_open = None

    for line in re.findall(r"[^\n]*\n|[^\n]+$", text):
        row = line.rstrip("\r\n")
        start = offset
        offset += len(line)
        if fence:
            close = _FENCE_END.fullmatch(row)
            if close and close.group(1).startswith(fence):
                fence = ""
                blocks.append(offset)
                ranges.append((fence_open, offset))
        elif mark := _FENCE.match(row):
            close_item()
            fence = mark.group(1)
            fence_open = start
        elif not row.strip():
            blocks.append(offset)
            close_item()
        elif item_open is not None and len(row) - len(row.lstrip(" ")) > item_indent:
            item_end = offset
        elif marker := _LIST.match(row):
            close_item()
            item_open = start
            item_indent = len(marker.group(1))
            item_end = offset
        else:
            close_item()
        if not _HEADING.fullmatch(row):
            lines.append(offset)
    close_item()
    ranges.sort()
    return blocks, lines, items, ranges


def _nearer(best: int | None, value: int, target: int) -> int:
    """Return whichever of best and value sits closer to the balanced target, preferring the smaller on a tie.

    @param best (int | None): the current best offset, or None.
    @param value (int): a candidate offset.
    @param target (int): the balanced target offset.
    @return (int): the nearer offset.
    """
    if best is None:
        return value
    return value if (abs(value - target), value) < (abs(best - target), best) else best


def _choose_boundary(
    text: str, blocks: list[int], items: list[int], lines: list[int], low: int, end: int, cap: int
) -> int:
    """Choose a chunk end on a clean markdown edge within the budget, before falling back to an interior cut.

    A block edge at or below the balanced target wins; otherwise the nearest fenced-block or list-item edge in the
    whole budget wins, so a protected edge beyond the balanced target is taken rather than a cut inside the block.

    @param text (str): the section text.
    @param blocks (list[int]): fence-close and blank-line edges.
    @param items (list[int]): list-item close edges.
    @param lines (list[int]): every non-heading line end.
    @param low (int): the earliest acceptable end.
    @param end (int): the balanced target end.
    @param cap (int): the hard budget end.
    @return (int): the chosen end offset.
    """
    at = bisect_left(blocks, end + 1) - 1
    if at >= 0 and blocks[at] >= low:
        return blocks[at]
    best: int | None = None
    for cands in (blocks, items):
        below = bisect_left(cands, end + 1) - 1
        if below >= 0 and cands[below] >= low:
            best = _nearer(best, cands[below], end)
        above = bisect_left(cands, end + 1)
        if above < len(cands) and cands[above] <= cap:
            best = _nearer(best, cands[above], end)
    if best is not None:
        return best
    at = bisect_left(lines, end + 1) - 1
    if at >= 0 and lines[at] >= low:
        return lines[at]
    cut = end
    while cut > low and not text[cut - 1].isspace():
        cut -= 1
    return cut if cut > low else end


def _overlap_begin(begin: int, end: int, ranges: list[tuple[int, int]], opens: list[int]) -> int:
    """Advance an overlap start out of any protected range it lands inside, while it keeps progress toward the end.

    @param begin (int): the proposed overlap start.
    @param end (int): the current chunk end.
    @param ranges (list[tuple[int, int]]): protected (open, close) pairs sorted by open.
    @param opens (list[int]): the open offsets of ranges.
    @return (int): the adjusted overlap start.
    """
    while True:
        at = bisect_right(opens, begin) - 1
        if at >= 0 and ranges[at][0] < begin < ranges[at][1] < end:
            begin = ranges[at][1]
        else:
            return begin


def _markdown_windows(text: str, *, size: int, overlap: int, table: bool = False) -> list[Chunk]:
    """Pack section text into overlapping windows that begin and end on clean markdown edges within the budget.

    @param text (str): the section text.
    @param size (int): the token budget per window.
    @param overlap (int): the token overlap between windows.
    @param table (bool): prefer complete rows for table bodies.
    @return (list[Chunk]): the windows, in order.
    """
    enc = _encoder()
    bounds = _char_bounds(enc, _encode(enc, text), text) if enc else list(range(len(text) + 1))
    limit, shared = (size, overlap) if enc else (size * 4, overlap * 4)
    blocks, lines, items, ranges = _markdown_marks(text)
    opens = [open_ for open_, _ in ranges]
    chunks: list[Chunk] = []
    start = 0
    begin = 0
    n = len(bounds) - 1
    while begin < len(text):
        remaining = n - start
        windows = max(1, ceil((remaining - shared) / (limit - shared)))
        target = min(limit, ceil((remaining + (windows - 1) * shared) / windows))
        end = max(begin + 1, bounds[min(start + target, n)])
        if remaining > limit:
            low = bounds[start + max(1, target // 2)]
            cap = bounds[min(start + limit, n)]
            at = bisect_right(lines, cap) - 1 if table else -1
            if at >= 0 and lines[at] > begin:
                end = lines[at]
            else:
                end = _choose_boundary(text, blocks, items, lines, low, end, cap)
        while enc and end > begin + 1 and len(_encode(enc, text[begin:end])) > size:
            end = max(begin + 1, bounds[bisect_left(bounds, end) - 1])
        if text[begin:end].strip():
            chunks.append(Chunk(len(chunks), text[begin:end], begin, end))
        if end >= len(text):
            break
        stop = bisect_left(bounds, end)
        begin = end if not shared else max(begin + 1, bounds[min(n, max(start + 1, stop - shared))])
        if shared and ranges:
            begin = _overlap_begin(begin, end, ranges, opens)
        if table:
            begin = min(end, lines[bisect_left(lines, begin)])
        else:
            while begin < end and begin > 0 and not text[begin - 1].isspace():
                begin += 1
            while begin < end and text[begin].isspace():
                begin += 1
        start = bisect_left(bounds, begin)
    return chunks


def chunk_text(text: str, *, max_tokens: int = 512, overlap_tokens: int | None = None) -> list[Chunk]:
    """Split text into overlapping chunks sized by tokens, falling back to characters cut on whitespace.

    @param text (str): the text to split.
    @param max_tokens (int): the maximum tokens per chunk, at least 1.
    @param overlap_tokens (int | None): the token overlap between consecutive chunks, from 0 to max_tokens - 1, or
        None for min(64, max_tokens // 4).
    @return (list[Chunk]): the chunks, in order.
    """
    max_tokens, overlap_tokens = _sizes(max_tokens, overlap_tokens)
    if not text.strip():
        return []

    enc = _encoder()
    if enc is None:
        return _chunk_by_chars(text, size=max_tokens * 4, overlap=overlap_tokens * 4)

    tokens = _encode(enc, text)
    bounds = _char_bounds(enc, tokens, text)
    step = max_tokens - overlap_tokens
    chunks: list[Chunk] = []
    index = 0
    i = 0
    n = len(tokens)
    while i < n:
        start, end = bounds[i], bounds[min(i + max_tokens, n)]
        piece = text[start:end]
        if piece.strip():
            chunks.append(Chunk(index=index, text=piece, start_offset=start, end_offset=end))
            index += 1
        if i + max_tokens >= n:
            break
        i += step
    return chunks


def _chunk_by_chars(text: str, *, size: int, overlap: int) -> list[Chunk]:
    """Split text into overlapping chunks sized by characters, starting and ending each on a word boundary.

    A chunk ends at the last whitespace within its size, and the next one starts at the first word that begins
    inside the overlap; a single word longer than the size is cut.

    @param text (str): the text to split.
    @param size (int): the maximum characters per chunk.
    @param overlap (int): the character overlap between consecutive chunks.
    @return (list[Chunk]): the chunks, in order.
    """
    size = max(1, size)
    overlap = max(0, min(overlap, size - 1))
    chunks: list[Chunk] = []
    start = len(text) - len(text.lstrip())
    n = len(text)
    index = 0
    while start < n:
        end = min(start + size, n)
        if end < n:
            cut = end
            while cut > start and not text[cut].isspace():
                cut -= 1
            if cut > start:
                end = cut
        piece = text[start:end]
        if piece.strip():
            chunks.append(Chunk(index=index, text=piece, start_offset=start, end_offset=end))
            index += 1
        if end >= n:
            break
        nxt = max(end - overlap, start + 1)
        while nxt < end and not text[nxt - 1].isspace():
            nxt += 1
        while nxt < n and text[nxt].isspace():
            nxt += 1
        start = nxt
    return chunks
