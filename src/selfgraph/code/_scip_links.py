from __future__ import annotations

import re
from bisect import bisect_left
from dataclasses import dataclass, field

from ..ids import normalize_source_text
from ..models import CodeNotice
from ._languages import DATA, tables
from ._model import CallSite, Declaration, FileModel, ProjectModel, ResolvedEdge
from ._resolve import FUNC_KINDS, TYPE_KINDS
from ._scip import DEFINITION, Document, Index, constructed, descriptor, package_of, symbol_name

__all__ = ["settle"]

UTF8, UTF16, UTF32 = 1, 2, 3
_CALLS = ("CALLS", "CONSTRUCTS")
_NAME_CHARS = 1000
_CALLEE_CHARS: int = DATA["excerpts"]["callee"]
_CALLEE_SPAN = 4096
_ALIGN_PARTS = 8
_SPACES = frozenset(" \t\n\r\f\v")
_BREAKS = frozenset(" \t()[]{},;")
_JOINS = ("?->", "->", "&.", "?.", "::", ".")
_LEAD = re.compile(r"(?:new[ \t\n\r\f\v]+|@[ \t\n\r\f\v]*)")
_STANDINS = frozenset(
    {"this", "self", "Self", "super", "base", "static", "parent", "cls", "new", "var", "it", "$this"}
    | {"constructor", "default"}
)

_INITIALIZERS = frozenset({"__init__", "__new__"})

_Found = tuple[int, int, str, bool]
_Place = tuple[FileModel, int]


def _word(char: str) -> bool:
    """Tell whether a character can be part of a name.

    @param char (str): one character, or "" past the end of the text.
    @return (bool): True for an ASCII letter, digit, "_", or "$", and for any character outside ASCII.
    """
    return bool(char) and (char > "\x7f" or char.isalnum() or char in "_$")


class _Lines:
    def __init__(self, model: FileModel) -> None:
        """Prepare what every document of a file is checked against, so that a second document costs only its own size.

        @param model (FileModel): the file.
        @return (None): nothing.
        """
        self.text = text = model.source.text
        self.aliases: dict[str, list[str]] = {}
        for b in model.bindings:
            if b.kind == "import" and b.name:
                self.aliases.setdefault(b.name, []).append(b.value)
        self.named: dict[str, list[int]] = {}
        for i, decl in enumerate(model.declarations):
            self.named.setdefault(decl.name, []).append(i)
        self.starts = [0, *(m.end() for m in re.finditer("\n", text))]
        self.ascii = text.isascii()
        self.units: dict[int, list[int]] = {}

    def offset(self, line: int, column: int, encoding: int) -> int | None:
        """Turn a SCIP position into a character offset.

        @param line (int): the 0-based line.
        @param column (int): the column, in the units of the encoding.
        @param encoding (int): 1 for UTF-8 bytes, 2 for UTF-16 code units, 3 for characters.
        @return (int | None): the offset, or None outside the line or inside a character.
        """
        if line >= len(self.starts):
            return None
        last = self.starts[line + 1] - 1 if line + 1 < len(self.starts) else len(self.text)
        at = self.starts[line]
        if self.ascii or encoding == UTF32:
            return at + column if at + column <= last else None
        if encoding not in self.units:
            units = [0]
            for char in self.text:
                code = ord(char)
                wide = (
                    1 + (code > 0xFFFF) if encoding == UTF16 else 1 + (code > 0x7F) + (code > 0x7FF) + (code > 0xFFFF)
                )
                units.append(units[-1] + wide)
            self.units[encoding] = units
        units = self.units[encoding]
        unit = units[at] + column
        found = bisect_left(units, unit)
        return found if found <= last and units[found] == unit else None


@dataclass
class _Side:
    index: int
    calls: dict[int, list[tuple[int, str]]] = field(default_factory=dict)
    locals: dict[str, list[_Place]] = field(default_factory=dict)


_Covering = dict[int, list[_Side]]


class _Links:
    def __init__(self) -> None:
        self.defined: list[dict[str, list[_Place]]] = []
        self.named: list[dict[str, set[str]]] = []
        self.torn: set[str] = set()


def _root_path(uri: str) -> str:
    """The folder a SCIP project_root names, read as text and never opened.

    @param uri (str): the project_root, a file URI.
    @return (str): the folder with "/" separators and no trailing one, or "" when it names none.
    """

    def plain(found: re.Match[str]) -> str:
        """Decode a run of percent escapes, keeping one that is not UTF-8."""
        try:
            return bytes.fromhex(found.group().replace("%", "")).decode("utf-8")
        except UnicodeDecodeError:
            return found.group()

    path = uri
    if uri[:7].lower() == "file://":
        path = re.sub(r"(?:%[0-9A-Fa-f]{2})+", plain, uri[7:][max(uri[7:].find("/"), 0) :])
    path = path.replace("\\", "/")
    return (path[1:] if re.match(r"/[A-Za-z]:", path) else path).rstrip("/")


def _moves(root: str, base: str) -> list[list[tuple[str, str]]]:
    """The ways a document path can become a path under a root: a folder to take off its front, and one to put there.

    @param root (str): the real root path.
    @param base (str): the folder the index says it was built in, or "".
    @return (list[list[tuple[str, str]]]): the way the two folders' paths give, when one holds the other, then the
        ways left when the index was built in a copy at another place, by the names of the folders around each.
    """
    root = root.replace("\\", "/").rstrip("/")
    exact: list[tuple[str, str]] = []
    if base and root == base:
        exact = [("", "")]
    elif base and root.startswith(base + "/"):
        exact = [(root[len(base) + 1 :] + "/", "")]
    elif base and base.startswith(root + "/"):
        exact = [("", base[len(root) + 1 :] + "/")]
    inner, outer = (path.rsplit("/", _ALIGN_PARTS)[1:] for path in (root, base))
    moved = [("", "")]
    moved += [("/".join(inner[-n:]) + "/", "") for n in range(1, len(inner) + 1)]
    moved += [("", "/".join(outer[-n:]) + "/") for n in range(1, len(outer) + 1)]
    return [exact, moved]


def _match(project: ProjectModel, index: Index) -> list[tuple[Document, FileModel]]:
    """Pair the documents of an index with the parsed files they describe, comparing paths as text only.

    @param project (ProjectModel): the parsed project.
    @param index (Index): the index.
    @return (list[tuple[Document, FileModel]]): the pairs, without a document that fits files of two roots.
    """
    files: list[dict[str, FileModel]] = [{} for _ in project.roots]
    for model in project.files:
        files[model.source.root][model.source.path] = model
    base = _root_path(index.root)
    for step in (0, 1):
        found: dict[int, list[FileModel]] = {}
        for root, held in zip(project.roots, files, strict=True):
            best: list[tuple[int, FileModel]] = []
            for cut, add in _moves(root, base)[step]:
                hits = [
                    (i, model)
                    for i, doc in enumerate(index.documents)
                    if doc.path.startswith(cut) and (model := held.get(add + doc.path[len(cut) :])) is not None
                ]
                best = hits if len(hits) > len(best) else best
            for i, model in best:
                found.setdefault(i, []).append(model)
        if found:
            return [(index.documents[i], models[0]) for i, models in sorted(found.items()) if len(models) == 1]
    return []


def _holds(text: str, name: str) -> bool:
    """Tell whether a text is a name or holds it as a whole word.

    @param text (str): the text.
    @param name (str): the name.
    @return (bool): True when it does.
    """
    if text == name:
        return True
    at = text.find(name) if name else -1
    while at >= 0:
        if not _word(text[at - 1 : at]) and not _word(text[at + len(name) : at + len(name) + 1]):
            return True
        at = text.find(name, at + 1)
    return False


def _names(symbol: str) -> tuple[str, list[str]]:
    """What a global symbol can be spelled as in source.

    @param symbol (str): the symbol.
    @return (tuple[str, list[str]]): the kind of its last descriptor and its name; for a constructor also the name of
        its type; for a module, whose dotted name an import may write in part, the parts of its name and of the one
        before it; no names when it has no descriptor.
    """
    last = descriptor(symbol)
    if last is None:
        return "", []
    owner = descriptor(symbol[: last[2]])
    module = last[0] in ("namespace", "meta")
    owned = module or constructed(symbol) != symbol or last[1] in _INITIALIZERS
    names = [last[1], *([owner[1]] if owner and owned else [])]
    if module:
        names = [*names, *(part for name in names for part in name.split("."))]
        names = [name for name in names if name not in ("", "__init__")]
    return last[0], names


def _spelled(doc: Document, places: list[tuple[int, int]], lines: _Lines) -> bool:
    """Check that the text under each occurrence is still the one the indexer saw, as far as its symbol tells.

    A range as long as the name must spell it, or an import alias of it or a word such as "this". A range of another
    length never held the name, so it must only be a whole token. The ranges of a local symbol must all agree.

    @param doc (Document): the document.
    @param places (list[tuple[int, int]]): the start and end offset of each occurrence.
    @param lines (_Lines): the file's lines.
    @return (bool): False when a range shows that the file changed.
    """
    text, aliases = lines.text, lines.aliases
    rows = list(zip(doc.occurrences, places, strict=True))
    names: dict[str, tuple[str, list[str]]] = {}
    macros: set[int] = set()
    for defining in (True, False):
        for (_, symbol, roles), (start, end) in rows:
            if symbol not in names and (bool(roles & DEFINITION) == defining or not symbol.startswith("local ")):
                local = symbol.startswith("local ")
                names[symbol] = ("local", [text[start : min(end, start + _NAME_CHARS)]]) if local else _names(symbol)
            if symbol in names and names[symbol][0] == "macro":
                macros.add(start)
    for (numbers, symbol, _), (start, end) in rows:
        kind, wanted = names[symbol]
        if start == end or numbers[0] != numbers[2] or start in macros or not wanted:
            continue
        if end - start > _NAME_CHARS:
            return False
        shown = text[start:end]
        if (kind != "local" and shown in _STANDINS) or any(_holds(shown, name) for name in wanted):
            continue
        if any(value.endswith("#default") or _holds(value, n) for value in aliases.get(shown, []) for n in wanted):
            continue
        cut = _word(text[start - 1 : start] if start else "") and _word(shown[0])
        cut = cut or (_word(shown[-1]) and _word(text[end : end + 1])) or any(char in _BREAKS for char in shown)
        if any(len(name) == len(shown) for name in wanted) or (cut and kind not in ("namespace", "meta")):
            return False
    return True


def _place(doc: Document, lines: _Lines) -> list[_Found] | None:
    """Turn a document's occurrences into character offsets, unless it does not match the file's text.

    An index that does not say how it counts columns is read each way that fits the text, and an occurrence those
    ways place differently is left out.

    @param doc (Document): the document.
    @param lines (_Lines): the file's lines.
    @return (list[_Found] | None): each occurrence's start, end, symbol, and whether it defines it, or None for a
        document of another text.
    """
    if doc.text is not None and normalize_source_text(doc.text) != lines.text:
        return None
    ways = [doc.encoding] if doc.encoding in (UTF8, UTF16, UTF32) else [UTF8, UTF16, UTF32]
    fits: list[list[tuple[int, int]]] = []
    for encoding in ways[:1] if lines.ascii else ways:
        places: list[tuple[int, int]] = []
        for (row, column, end_row, end_column), _, _ in doc.occurrences:
            start, end = lines.offset(row, column, encoding), lines.offset(end_row, end_column, encoding)
            if start is None or end is None or start > end:
                break
            places.append((start, end))
        if len(places) == len(doc.occurrences) and (doc.text is not None or _spelled(doc, places, lines)):
            fits.append(places)
    if not fits:
        return None
    return [
        (*fits[0][i], symbol, bool(roles & DEFINITION))
        for i, (_, symbol, roles) in enumerate(doc.occurrences)
        if all(places[i] == fits[0][i] for places in fits)
    ]


def _declared(model: FileModel, lines: _Lines, found: list[_Found]) -> dict[int, list[str]]:
    """Find the symbols each declaration of a file is defined as.

    @param model (FileModel): the file.
    @param lines (_Lines): the file's lines.
    @param found (list[_Found]): the occurrences of its document.
    @return (dict[int, list[str]]): by declaration number, the symbols defined at the first place inside it that
        defines its name, a function or type before a variable or local symbol.
    """
    at: dict[tuple[int, int], list[str]] = {}
    spots: tuple[dict[str, set[int]], dict[str, set[int]]] = ({}, {})
    for start, end, symbol, defines in found:
        if not defines or start == end or end - start > _NAME_CHARS:
            continue
        kind = "local" if symbol.startswith("local ") else (descriptor(symbol) or ("",))[0]
        if kind in ("method", "type", "term", "local"):
            tier = 0 if kind in ("method", "type") else 1
            spots[tier].setdefault(model.source.text[start:end], set()).add(start)
            at.setdefault((tier, start), []).append(symbol)
    ordered = [{name: sorted(starts) for name, starts in tier.items()} for tier in spots]
    claims: dict[tuple[int, int], int] = {}
    for i in sorted({i for tier in ordered for name in tier for i in lines.named.get(name, ())}):
        decl = model.declarations[i]
        for tier in (0, 1):
            starts = ordered[tier].get(decl.name, [])
            j = bisect_left(starts, decl.span.start)
            if j < len(starts) and starts[j] < decl.span.end:
                held = claims.get((tier, starts[j]))
                if held is None or model.declarations[held].span.start <= decl.span.start:
                    claims[(tier, starts[j])] = i
                break
    return {i: at[key] for key, i in claims.items()}


def _called(text: str, call: CallSite, language: str) -> tuple[int, int] | None:
    """Find the name a call calls: the last name of its callee, by reading the callee's text off the call.

    @param text (str): the file's text.
    @param call (CallSite): the call.
    @param language (str): the file's language id.
    @return (tuple[int, int] | None): the start and end offset of the name, or None when the callee was cut, ends in no
        name, or is not written the way it is stored.
    """
    callee, span = call.callee, call.span
    if len(callee) >= _CALLEE_CHARS:
        return None
    lead = _LEAD.match(text, span.start, min(span.end, span.start + _CALLEE_SPAN))
    for at in (span.start, lead.end() if lead else -1):
        last = min(span.end, at + _CALLEE_SPAN)
        ends: list[int] = []
        for char in callee if at >= 0 else "":
            if char == " ":
                ends.append(at)
                continue
            while at < last and text[at] in _SPACES:
                at += 1
            step = 1 if at < last and text[at] == char else 0
            if char == ".":
                step = next((len(join) for join in _JOINS if text.startswith(join, at)), 0)
            if not step:
                break
            at += step
            ends.append(at)
        if ends and len(ends) == len(callee):
            size = _name_end(callee, language)
            begin = size - (1 if callee[size - 1 : size] in ("?", "!") else 0)
            while begin and _word(callee[begin - 1]):
                begin -= 1
            end = ends[size - 1]
            return (end - (size - begin), end) if begin < size and _word(callee[begin]) else None
    return None


def _name_end(callee: str, language: str) -> int:
    """Where a callee ends without the type arguments or the operator after its name.

    @param callee (str): the callee as written.
    @param language (str): the language id; only a Ruby name ends in "?" or "!".
    @return (int): the end of its last name.
    """
    size = len(callee)
    while language != "ruby" and callee[size - 1 : size] in ("?", "!"):
        size -= 1
    opens, closes = "[]" if language == "scala" else "<>"
    if callee[size - 1 : size] == closes:
        depth = 0
        while size:
            size -= 1
            depth += (callee[size] == closes) - (callee[size] == opens)
            if not depth:
                break
        while size and callee[size - 1] in ": ":
            size -= 1
    return size


def _built(symbol: str, name: str) -> str:
    """The type a symbol builds when it is written with the type's name, else the symbol.

    @param symbol (str): the symbol at a call's name.
    @param name (str): the name as written.
    @return (str): the type's symbol, or the symbol unchanged.
    """
    built = constructed(symbol)
    last = descriptor(symbol)
    if built != symbol or last is None or last[0] != "method" or last[1] == name:
        return built
    owner = descriptor(symbol[: last[2]])
    return symbol[: last[2]] if owner and owner[0] == "type" and owner[1] == name else symbol


def _symbols(side: _Side, start: int, end: int, name: str) -> list[str]:
    """The symbols an index records at a call's name.

    @param side (_Side): the document's links.
    @param start (int): where the name starts.
    @param end (int): where it ends.
    @param name (str): the name.
    @return (list[str]): the symbols, those of the same name when there are any, or none for a macro.
    """
    found = [symbol for at, symbol in side.calls.get(end, []) if at <= start]
    if any((descriptor(symbol) or ("",))[0] == "macro" for symbol in found):
        return []
    if name == "new" and any(constructed(symbol) != symbol for symbol in found):
        found = [s for _, s in side.calls.get(start - 1, []) if (descriptor(s) or ("",))[0] == "type"]
    built = list(dict.fromkeys(_built(symbol, name) for symbol in found))
    return [symbol for symbol in built if symbol_name(symbol) == name] or built


def _reached(links: _Links, side: _Side, symbols: list[str], name: str, traits: bool) -> list[_Place]:
    """Find the declarations a call's symbols are defined at.

    @param links (_Links): the definitions of every index.
    @param side (_Side): the document's links.
    @param symbols (list[str]): the symbols at the call's name.
    @param name (str): the name.
    @param traits (bool): the language is one whose calls never reach a type alias.
    @return (list[_Place]): the functions and types, those of the document's own index before those of another.
    """
    out: list[_Place] = []
    for symbol in symbols:
        if symbol.startswith("local "):
            out += [(m, i) for m, i in side.locals.get(symbol, []) if m.declarations[i].name == name]
            continue
        own = links.defined[side.index].get(symbol)
        out += own or [place for held in links.defined for place in held.get(symbol, [])]
    kinds = FUNC_KINDS | (TYPE_KINDS - {"type"} if traits else TYPE_KINDS)
    return [(m, i) for m, i in out if m.declarations[i].kind in kinds]


def _elsewhere(links: _Links, side: _Side, symbols: list[str], target: Declaration | None) -> bool:
    """Tell whether an index names a function or type of another package than the one a call was resolved to.

    @param links (_Links): the definitions of every index.
    @param side (_Side): the document's links.
    @param symbols (list[str]): the symbols at the call's name, which no declaration is defined as.
    @param target (Declaration | None): the declaration the resolver linked, if any.
    @return (bool): True when the call cannot reach it.
    """
    if target is None or not symbols:
        return False
    held = {package_of(symbol) for symbol in links.named[side.index].get(target.id, ())}
    if not held:
        tools = {symbol.split(" ", 1)[0] for symbol in symbols}
        named = {package_of(symbol) for other in links.named for symbol in other.get(target.id, ())}
        held = {package for package in named if package.split(" ", 1)[0] in tools}
    return bool(held) and all(
        (descriptor(symbol) or ("",))[0] in ("method", "type")
        and symbol_name(symbol) == target.name
        and package_of(symbol) not in ("", *held)
        and symbol not in links.torn
        for symbol in symbols
    )


def _single(places: list[_Place], held: str | None) -> Declaration | None:
    """Choose the one declaration a call reaches.

    @param places (list[_Place]): the declarations its symbols are defined at.
    @param held (str | None): the id the resolver linked, which settles which of several overloads it is.
    @return (Declaration | None): the declaration, or None when several are left.
    """
    found = {m.declarations[i].id: m.declarations[i] for m, i in places}
    if held in found:
        return found[held]
    if len(found) > 1:
        found = {key: decl for key, decl in found.items() if not decl.stub and not decl.bodyless}
    return next(iter(found.values())) if len(found) == 1 else None


def _read(project: ProjectModel, indexes: list[Index]) -> tuple[_Links, dict[str, _Covering], list[CodeNotice]]:
    """Check every document of the indexes against its file and collect what the matching ones define and reference.

    @param project (ProjectModel): the parsed project, with ids assigned.
    @param indexes (list[Index]): the SCIP indexes.
    @return (tuple[_Links, dict[str, _Covering], list[CodeNotice]]): the definitions, by source id each covered file's
        documents by the offsets they record a call's name to end at, and a notice per file whose documents were left
        out and per index that describes no file.
    """
    links = _Links()
    sides: dict[str, _Covering] = {}
    stale: dict[str, bool] = {}
    notices: list[CodeNotice] = []
    lines: dict[str, _Lines] = {}
    for number, index in enumerate(indexes):
        links.defined.append({})
        links.named.append({})
        pairs = _match(project, index)
        if not pairs:
            message = "no document of this SCIP index names an indexed file; build it in the folder you index"
            notices.append(CodeNotice(path=index.path, code="scip_unmatched", message=message))
        for doc, model in pairs:
            sid = model.source.source_id
            if sid not in lines:
                lines[sid] = _Lines(model)
            found = _place(doc, lines[sid])
            if found is None:
                stale[sid] = not model.source.context
                links.torn.update(symbol for _, symbol, roles in doc.occurrences if roles & DEFINITION)
                continue
            side = _Side(number)
            for start, end, symbol, defines in found:
                if not defines and start < end:
                    side.calls.setdefault(end, []).append((start, symbol))
            for i, symbols in _declared(model, lines[sid], found).items():
                known = links.named[number].setdefault(model.declarations[i].id, set())
                for symbol in symbols:
                    if symbol.startswith("local "):
                        side.locals.setdefault(symbol, []).append((model, i))
                    elif symbol not in known:
                        links.defined[number].setdefault(symbol, []).append((model, i))
                    known.add(symbol)
            covering = sides.setdefault(sid, {})
            for end in side.calls:
                covering.setdefault(end, []).append(side)
    message = "the SCIP index does not match the text of this file, so its calls are resolved without it"
    notices += [
        CodeNotice(path=sid, code="scip_stale", message=message)
        for sid, shown in stale.items()
        if shown and sid not in sides
    ]
    return links, sides, notices


def _answer(
    links: _Links, covering: _Covering, text: str, call: CallSite, language: str, held: Declaration | None
) -> tuple[Declaration | None, bool]:
    """Find what the documents of a file say one call reaches.

    @param links (_Links): the definitions of every index.
    @param covering (_Covering): the documents that match the file, by the offsets where a call's name ends.
    @param text (str): the file's text.
    @param call (CallSite): the call.
    @param language (str): the file's language id.
    @param held (Declaration | None): the declaration the resolver linked, if any.
    @return (tuple[Declaration | None, bool]): the one declaration, or None, and whether the documents settle the call.
    """
    at = _called(text, call, language)
    if at is None:
        return None, False
    name = text[at[0] : at[1]]
    traits = bool(tables(language).get("resolve", {}).get("traits"))
    places: list[_Place] = []
    away = False
    for side in covering.get(at[1], []):
        symbols = _symbols(side, *at, name)
        reached = _reached(links, side, symbols, name, traits)
        places += reached
        away = away or (not reached and _elsewhere(links, side, symbols, held))
    return _single(places, held.id if held else None), bool(places) or away


def settle(
    project: ProjectModel, edges: list[ResolvedEdge], indexes: list[Index]
) -> tuple[list[ResolvedEdge], list[CodeNotice]]:
    """Replace the resolver's call links with those SCIP indexes settle, and keep it where they have no answer.

    @param project (ProjectModel): the parsed project, with ids assigned.
    @param edges (list[ResolvedEdge]): the resolver's edges.
    @param indexes (list[Index]): the SCIP indexes.
    @return (tuple[list[ResolvedEdge], list[CodeNotice]]): the edges, a file's calls in document order, and the notices.
    """
    if not indexes:
        return edges, []
    links, sides, notices = _read(project, indexes)
    declarations = {decl.id: decl for model in project.files for decl in model.declarations}
    resolved = {id(edge.span): edge for edge in edges if edge.type in _CALLS}
    changed: dict[str, list[ResolvedEdge]] = {}
    for model in project.files:
        sid = model.source.source_id
        calls: list[ResolvedEdge] = []
        found = False
        for call in model.calls if sid in sides else []:
            edge = resolved.get(id(call.span))
            held = declarations.get(edge.to_id) if edge else None
            target, settled = _answer(links, sides[sid], model.source.text, call, model.source.language, held)
            found = found or settled
            if target is not None:
                caller = model.declarations[call.caller].id if call.caller is not None else model.id
                rtype = "CONSTRUCTS" if target.kind in TYPE_KINDS else "CALLS"
                calls.append(ResolvedEdge(sid, caller, rtype, target.id, call.span, call.excerpt, "scip"))
            elif edge is not None and not settled:
                calls.append(edge)
        if found:
            changed[sid] = calls
    out = [edge for edge in edges if edge.source_id not in changed or edge.type not in _CALLS]
    return [*out, *(edge for calls in changed.values() for edge in calls)], notices
