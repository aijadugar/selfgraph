from __future__ import annotations

import hashlib
import os
from collections.abc import Iterator
from dataclasses import dataclass, field

from ..errors import ValidationError, mask_uri
from ._files import _read

__all__ = [
    "CONSTRUCTORS",
    "DEFINITION",
    "Document",
    "Index",
    "ReadIndexes",
    "constructed",
    "descriptor",
    "package_of",
    "read_index",
    "read_indexes",
    "symbol_name",
]

DEFINITION = 1
SCIP_BYTES = 128 << 20
SCIP_DOCUMENTS = 100_000
SCIP_OCCURRENCES = 2_000_000
CONSTRUCTORS = frozenset({"<init>", ".ctor", "__construct", "constructor", "<constructor>", "initialize"})
_INT32 = (1 << 31) - 1
_SPECIAL = frozenset(" \t\n\r`#./:!()[]")
_SUFFIXES = {"/": "namespace", "#": "type", ".": "term", ":": "meta", "!": "macro", ")": "parameter", "]": "parameter"}


@dataclass
class Document:
    path: str
    encoding: int = 0
    occurrences: list[tuple[tuple[int, ...], str, int]] = field(default_factory=list)
    text: str | None = None


@dataclass
class Index:
    tool: str = ""
    version: str = ""
    documents: list[Document] = field(default_factory=list)
    root: str = ""
    path: str = ""
    digest: str = ""


@dataclass
class ReadIndexes:
    indexes: list[Index]


class _Damaged(Exception):
    def __init__(self, at: int, why: str) -> None:
        super().__init__(why)
        self.at = at


class _Counts:
    def __init__(self) -> None:
        self.bytes = SCIP_BYTES
        self.documents = 0
        self.occurrences = 0
        self.symbols: dict[bytes, str] = {}


def _varint(buf: bytes, pos: int, end: int) -> tuple[int, int]:
    """Decode one protobuf varint.

    @param buf (bytes): the file.
    @param pos (int): where the varint starts.
    @param end (int): where the message holding it ends.
    @return (tuple[int, int]): the value and the position after it; raises _Damaged when it is cut short or too long.
    """
    value = 0
    for i in range(10):
        if pos + i >= end:
            raise _Damaged(pos, "a number is cut short")
        byte = buf[pos + i]
        value |= (byte & 0x7F) << (7 * i)
        if byte < 0x80:
            return value, pos + i + 1
    raise _Damaged(pos, "a number is longer than 10 bytes")


def _small(value: int, at: int) -> int:
    """Check a number SCIP defines as a non-negative int32.

    @param value (int): the number.
    @param at (int): where it was read, for the error.
    @return (int): the number; raises _Damaged when it is out of range.
    """
    if value > _INT32:
        raise _Damaged(at, "a number is out of range")
    return value


def _fields(buf: bytes, start: int, end: int) -> Iterator[tuple[int, int, int, int]]:
    """Walk the fields of one protobuf message, without entering the messages it holds.

    @param buf (bytes): the file.
    @param start (int): where the message starts.
    @param end (int): where it ends.
    @return (Iterator[tuple[int, int, int, int]]): per field its number, its wire type, and for a varint its value and
        position, for any other type the start and end of its bytes; raises _Damaged for bytes that are not a message.
    """
    pos = start
    while pos < end:
        at = pos
        key, pos = _varint(buf, pos, end)
        number, wire = key >> 3, key & 7
        if key > 0xFFFFFFFF or not number:
            raise _Damaged(at, "a field number is out of range")
        if wire == 0:
            value, after = _varint(buf, pos, end)
            yield number, wire, value, pos
            pos = after
            continue
        if wire == 2:
            size, pos = _varint(buf, pos, end)
        elif wire in (1, 5):
            size = 8 if wire == 1 else 4
        else:
            raise _Damaged(at, f"wire type {wire} is not used by SCIP")
        if size > end - pos:
            raise _Damaged(at, "a length runs past the end of the data")
        yield number, wire, pos, pos + size
        pos += size


def _text(buf: bytes, start: int, end: int) -> str:
    """Decode a string field.

    @param buf (bytes): the file.
    @param start (int): where the string starts.
    @param end (int): where it ends.
    @return (str): the string; raises _Damaged when it is not UTF-8.
    """
    try:
        return buf[start:end].decode("utf-8")
    except UnicodeDecodeError:
        raise _Damaged(start, "a string is not valid UTF-8") from None


def _occurrence(buf: bytes, start: int, end: int, counts: _Counts) -> tuple[tuple[int, ...], str, int]:
    """Decode one Occurrence: its range, symbol, and roles.

    @param buf (bytes): the file.
    @param start (int): where the message starts.
    @param end (int): where it ends.
    @param counts (_Counts): the run's counts, which share each symbol's text.
    @return (tuple[tuple[int, ...], str, int]): the range as (start line, start column, end line, end column), 0-based,
        or () when it has none; the symbol; and the role bits.
    """
    numbers: list[int] = []
    typed: list[int] | None = None
    symbol, roles = "", 0
    for number, wire, a, b in _fields(buf, start, end):
        if number == 1 and wire == 2:
            pos = a
            while pos < b and len(numbers) <= 4:
                value, after = _varint(buf, pos, b)
                numbers.append(_small(value, pos))
                pos = after
        elif number == 1 and wire == 0:
            numbers.append(_small(a, b))
        elif number in (8, 9) and wire == 2:
            typed = [0] * (4 if number == 9 else 3)
            for part, part_wire, value, at in _fields(buf, a, b):
                if part_wire == 0 and part <= len(typed):
                    typed[part - 1] = _small(value, at)
        elif number == 2 and wire == 2:
            raw = buf[a:b]
            known = counts.symbols.get(raw)
            symbol = counts.symbols.setdefault(raw, _text(buf, a, b)) if known is None else known
        elif number == 3 and wire == 0:
            roles = _small(a, b)
        if len(numbers) > 4:
            raise _Damaged(start, "an occurrence range does not hold 3 or 4 numbers")
    numbers = typed or numbers
    if len(numbers) not in (0, 3, 4):
        raise _Damaged(start, "an occurrence range does not hold 3 or 4 numbers")
    if len(numbers) == 3:
        numbers.insert(2, numbers[0])
    return tuple(numbers), symbol, roles


def _document(buf: bytes, start: int, end: int, counts: _Counts) -> Document:
    """Decode one Document: its path, position encoding, text, and the occurrences that name a symbol.

    @param buf (bytes): the file.
    @param start (int): where the message starts.
    @param end (int): where it ends.
    @param counts (_Counts): the run's counts.
    @return (Document): the document; raises ValidationError past the occurrence limit.
    """
    doc = Document(path="")
    for number, wire, a, b in _fields(buf, start, end):
        if number == 1 and wire == 2:
            doc.path = _text(buf, a, b)
        elif number == 2 and wire == 2:
            counts.occurrences += 1
            if counts.occurrences > SCIP_OCCURRENCES:
                raise ValidationError(
                    f"the SCIP files hold more than {SCIP_OCCURRENCES} occurrences; pass an index of a smaller project",
                    field="scip",
                )
            found = _occurrence(buf, a, b, counts)
            if found[0] and found[1]:
                doc.occurrences.append(found)
        elif number == 5 and wire == 2:
            doc.text = _text(buf, a, b) or None
        elif number == 6 and wire == 0:
            doc.encoding = _small(a, b)
    return doc


def _metadata(buf: bytes, start: int, end: int, index: Index) -> None:
    """Read the tool and the project root of an index's Metadata.

    @param buf (bytes): the file.
    @param start (int): where the message starts.
    @param end (int): where it ends.
    @param index (Index): the index, changed in place.
    @return (None): nothing.
    """
    for number, wire, a, b in _fields(buf, start, end):
        if number == 3 and wire == 2:
            index.root = _text(buf, a, b)
        elif number == 2 and wire == 2:
            for part, part_wire, c, d in _fields(buf, a, b):
                if part == 1 and part_wire == 2:
                    index.tool = _text(buf, c, d)
                elif part == 2 and part_wire == 2:
                    index.version = _text(buf, c, d)


def _decode(buf: bytes, counts: _Counts) -> Index:
    """Decode the parts of a SCIP index that locate symbols, checking every length and number first.

    @param buf (bytes): the file.
    @param counts (_Counts): the run's counts.
    @return (Index): the index; raises _Damaged for bytes that are not one.
    """
    index = Index()
    index.digest = hashlib.sha256(buf).hexdigest()
    known = False
    for number, wire, a, b in _fields(buf, 0, len(buf)):
        if wire != 2 or number not in (1, 2):
            continue
        known = True
        if number == 1:
            _metadata(buf, a, b, index)
            continue
        counts.documents += 1
        if counts.documents > SCIP_DOCUMENTS:
            raise ValidationError(
                f"the SCIP files hold more than {SCIP_DOCUMENTS} documents; pass an index of a smaller project",
                field="scip",
            )
        index.documents.append(_document(buf, a, b, counts))
    if not known:
        raise _Damaged(0, "it holds no metadata and no document")
    return index


def read_indexes(paths: list[str] | None, base: str | None = None) -> list[Index]:
    """Read SCIP index files with no protobuf library, trusting nothing they hold.

    @param paths (list[str] | None): the files, or None for none.
    @param base (str | None): the real path of the directory the files must be in when they are read, or None for any.
    @return (list[Index]): one index per file; raises ValidationError for a file that is missing, damaged, or not a
        regular file, or when the files together pass the byte, document, or occurrence limit.
    """
    counts = _Counts()
    out: list[Index] = []
    for path in paths or []:
        name = f"SCIP file {mask_uri(path)!r}"
        try:
            data = _read(os.path.realpath(path), counts.bytes, base)
        except (FileNotFoundError, NotADirectoryError, ValueError):
            raise ValidationError(f"{name} does not exist", field="scip") from None
        except OSError:
            raise ValidationError(f"{name} cannot be read as a regular file", field="scip") from None
        if data is None:
            raise ValidationError(
                f"{name} takes the SCIP files over {SCIP_BYTES} bytes; pass an index of a smaller project",
                field="scip",
            )
        counts.bytes -= len(data)
        try:
            index = _decode(data, counts)
        except _Damaged as exc:
            raise ValidationError(f"{name} is damaged at byte {exc.at}: {exc}", field="scip") from None
        index.path = path
        out.append(index)
    return out


def read_index(path: str) -> Index:
    """Read one SCIP index file.

    @param path (str): the file.
    @return (Index): the index; raises ValidationError as read_indexes does.
    """
    return read_indexes([path])[0]


def descriptor(symbol: str) -> tuple[str, str, int] | None:
    """Read the last descriptor of a SCIP symbol, from its end and in one pass.

    @param symbol (str): the symbol.
    @return (tuple[str, str, int] | None): its kind (namespace, type, term, method, meta, macro, or parameter), its
        unescaped name, and where it starts, or None for a local symbol or one with no descriptor.
    """
    kind = _SUFFIXES.get(symbol[-1:])
    if kind is None or symbol.startswith("local "):
        return None
    stop = len(symbol) - 1
    if kind == "term" and symbol[stop - 1 : stop] == ")":
        kind, stop = "method", symbol.rfind("(", 0, stop)
    if stop < 1:
        return None
    if symbol[stop - 1] != "`":
        begin = stop
        while begin and symbol[begin - 1] not in _SPECIAL:
            begin -= 1
        return (kind, symbol[begin:stop], begin) if begin < stop else None
    begin = stop - 2
    while begin >= 0:
        if symbol[begin] != "`":
            begin -= 1
        elif begin and symbol[begin - 1] == "`":
            begin -= 2
        else:
            return kind, symbol[begin + 1 : stop - 1].replace("``", "`"), begin
    return None


def constructed(symbol: str) -> str:
    """Name the type a constructor symbol builds.

    @param symbol (str): a SCIP symbol.
    @return (str): the owning type's symbol for a constructor, else the symbol unchanged.
    """
    method = descriptor(symbol)
    if method is None or method[0] != "method":
        return symbol
    owner = symbol[: method[2]]
    kind = descriptor(owner)
    return owner if kind and kind[0] == "type" and (method[1] in CONSTRUCTORS or method[1] == kind[1]) else symbol


def symbol_name(symbol: str) -> str | None:
    """The name a SCIP symbol's last descriptor declares.

    @param symbol (str): a SCIP symbol.
    @return (str | None): the name, unescaped, or None for a local symbol, a parameter, or a type parameter.
    """
    found = descriptor(symbol)
    return found[1] if found and found[0] != "parameter" else None


def package_of(symbol: str) -> str:
    """The package a global SCIP symbol belongs to, without its version.

    @param symbol (str): a SCIP symbol.
    @return (str): its scheme, manager, and package name, or "" when it names no package.
    """
    fields: list[str] = []
    start = at = 0
    while len(fields) < 3:
        at = symbol.find(" ", at)
        if at < 0:
            return ""
        if symbol[at + 1 : at + 2] == " ":
            at += 2
            continue
        fields.append(symbol[start:at])
        start = at = at + 1
    return "" if fields[2] in ("", ".") else symbol[: start - 1]
