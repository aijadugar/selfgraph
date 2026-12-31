from __future__ import annotations

import os
import posixpath
import re
from bisect import bisect_right
from collections.abc import Callable
from typing import Any, TypeVar

from ..models import CodeNotice
from ._go import satisfied
from ._languages import tables
from ._model import Binding, Declaration, FileModel, ModuleRef, ProjectModel, Request, ResolvedEdge
from ._possible import possible_calls
from ._projects import Projects, norm

__all__ = ["PLACES", "clean_type", "resolve", "shape_type"]

TYPE_KINDS = frozenset({"class", "struct", "interface", "enum", "type"})
FUNC_KINDS = frozenset({"function", "method"})
_T = TypeVar("_T")
_DEPTH = 6
PLACES = {"root": "", "lib": "lib", "src": "src"}
_IDENT = re.compile(r"(?a)^[$@#]?[A-Za-z_][A-Za-z0-9_$]*$")
_TYPE = re.compile(r"(?a)^\\?[A-Za-z_$][A-Za-z0-9_$]*(?:(?:\.|::|\\)[A-Za-z_$][A-Za-z0-9_$]*)*$")
_WRAPPERS = re.compile(
    r"(?a)^(?:typing\.)?(?:Optional|Final|ClassVar|Box|Rc|Arc|RefCell|Option|Promise)\s*[\[<](.*)[\]>]$", re.S
)
_ELEMS = re.compile(
    r"(?a)^(?:typing\.)?(?:list|List|Sequence|Iterable|Iterator|set|Set|frozenset|Array|ReadonlyArray|Vec|"
    r"ArrayList|IEnumerable|IList|MutableList|Collection)\s*[\[<](.*)[\]>]$",
    re.S,
)
_SPACES = re.compile(r"(?a)\s+")
_NULLS = frozenset({"None", "null", "undefined", "nil"})
_SLOT = re.compile(r"(?a)\{\w+\}")
_GO_ALIAS = re.compile(r"(?:type\s+)?[^\s=\[]+\s*(?:\[[^\]]*\]\s*)?=")
_CLASS = re.compile(r"(?a)^(?:typeof\s+([\w$.]+)|(?:typing\.)?(?:type|Type)\s*\[\s*([\w$.]+)\s*\])$")
_TUPLE = re.compile(r"(?a)^(?:typing\.)?(?:tuple|Tuple)\s*\[(.*)\]$", re.S)
_MEMBER = re.compile(r"(?a)^(?:readonly\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\??\s*:(.*)$", re.S)
_CALLABLE = re.compile(r"(?a)^(?:typing\.|collections\.abc\.)?Callable\s*\[\s*\[(.*)\]\s*,.*\]$", re.S)
_REFERENCE = re.compile(r"(?a)^([A-Za-z_$][A-Za-z0-9_$.]*)\s*(?:<(.*)>)?$", re.S)
_ARROW = "\x01\x02"
_MODIFIERS = re.compile(r"(?a)@[\w.]+(?:\([^()]*\))?|\[[^\]]*\]|\b(?:final|vararg|params|this|ref|out|in|implicit)\s")


def _split_top(text: str, sep: str) -> list[str]:
    """Split on a one-character separator that is not nested in brackets.

    @param text (str): the text.
    @param sep (str): the separator.
    @return (list[str]): the stripped parts.
    """
    parts: list[str] = []
    depth = start = 0
    for i, ch in enumerate(text):
        if ch in "[<({":
            depth += 1
        elif ch in "]>)}":
            depth -= 1
        elif ch == sep and depth == 0:
            parts.append(text[start:i].strip())
            start = i + 1
    parts.append(text[start:].strip())
    return parts


def clean_type(text: str) -> str:
    """Reduce a written type to the class it names: "type:Name", or "elems:Name" for a collection of it.

    @param text (str): the type as written, with an optional leading ":" or "->".
    @return (str): the descriptor, "class:Name" for the class object itself, or "" when the text names no single
        type.
    """
    t = text.strip()
    for _ in range(8):
        before = t
        t = t.removeprefix("->").removeprefix(":").strip().strip("&*?! ").removeprefix("mut ").strip()
        t = re.sub(r"(?a)^'\w+\s+", "", t.removeprefix("impl ").removeprefix("dyn ")).strip()
        if len(t) >= 2 and t[0] in "\"'" and t[-1] == t[0]:
            t = t[1:-1]
        parts = [p for p in _split_top(t, "|") if p not in _NULLS]
        t = parts[0] if len(parts) == 1 else t
        found = _WRAPPERS.match(t)
        t = found.group(1).strip() if found else t
        if t == before:
            break
    found = _CLASS.match(t)
    if found:
        return "class:" + (found.group(1) or found.group(2))
    kind = "type"
    found = _ELEMS.match(t)
    if found:
        kind, t = "elems", _split_top(found.group(1), ",")[0]
    elif t.endswith("[]") or t.startswith("[]"):
        kind, t = "elems", t.strip("[]")
    if len(t) >= 2 and t[0] in "\"'" and t[-1] == t[0]:
        t = t[1:-1]
    while True:
        stripped = re.sub(r"(?a)<[^<>]*>|\[[^\[\]]*\]", "", t)
        if stripped == t:
            break
        t = stripped
    t = t.strip("&* ")
    if not _TYPE.match(t) or t in ("var", "auto", "dynamic", "_", "Final", "typing.Final", "ClassVar"):
        return ""
    return kind + ":" + t


def _close(text: str, start: int) -> int:
    """Find the bracket that closes the one at an index.

    @param text (str): the text, with arrows hidden.
    @param start (int): the index of the opening bracket.
    @return (int): the index of the closing bracket, or -1.
    """
    depth = 0
    for i in range(start, len(text)):
        depth += 1 if text[i] in "[<({" else -1 if text[i] in "]>)}" else 0
        if depth == 0:
            return i
    return -1


def _params(text: str, sep: str = ":") -> list[tuple[str, str, str, str]]:
    """Split a written parameter or type parameter list into names, types or bounds, markers, and defaults.

    @param text (str): the list, with or without its parentheses or angle brackets.
    @param sep (str): ":" for parameters, " extends " for type parameters.
    @return (list[tuple[str, str, str, str]]): each name, type, marker ("?" optional, "..." rest), and default.
    """
    inner = text.strip().replace("=>", _ARROW)
    inner = inner[1:-1] if inner[:1] in "(<" and inner and _close(inner, 0) == len(inner) - 1 else inner
    out: list[tuple[str, str, str, str]] = []
    for part in _split_top(inner, ","):
        head = [p.replace(_ARROW, "=>") for p in _split_top(part, "=")]
        name, _, kind = head[0].partition(sep)
        name = name.strip()
        mark = "..." if name.startswith(("...", "*")) else "?" if name.endswith("?") or len(head) > 1 else ""
        if part and name not in ("/", "this"):
            out.append((name.strip(".*?"), kind.strip(), mark, head[1] if len(head) > 1 else ""))
    return out


def _signature(text: str) -> list[tuple[str, str, str, str]] | None:
    """The parameters of a written function type, such as "(c: Context) => R" or "Callable[[Context], R]".

    @param text (str): the type.
    @return (list[tuple[str, str, str, str]] | None): the parameters, or None when it is not a function type.
    """
    found = _CALLABLE.match(text)
    if found:
        return [("", p, "", "") for p in _split_top(found.group(1), ",") if p]
    t = re.sub(r"(?a)^(?:abstract\s+)?new\s+", "", text.replace("=>", _ARROW))
    if t.startswith("<"):
        t = t[_close(t, 0) + 1 :].strip()
    close = _close(t, 0) if t.startswith("(") else -1
    if close < 0 or not t[close + 1 :].strip().startswith(_ARROW):
        return None
    return _params(t[: close + 1].replace(_ARROW, "=>"))


def shape_type(text: str) -> list[tuple[str, str]]:
    """Read the fields an object or tuple type spells out: each property's or position's type descriptor.

    @param text (str): the type as written, with an optional leading ":" or "->".
    @return (list[tuple[str, str]]): (property name or position, descriptor) pairs for the fields that name a type.
    """
    t = text.strip().removeprefix("->").removeprefix(":").strip()
    parts = [p for p in _split_top(t, "|") if p not in _NULLS]
    found = _WRAPPERS.match(parts[0]) if len(parts) == 1 else None
    parts = [p for p in _split_top(found.group(1).strip(), "|") if p not in _NULLS] if found else parts
    if len(parts) != 1:
        return []
    t = parts[0]
    found = _TUPLE.match(t)
    if _close(t.replace("=>", _ARROW), t.index("[") if found else 0) != len(t) - 1:
        return []
    if found or (t.startswith("[") and t.endswith("]")):
        items = _split_top(found.group(1) if found else t[1:-1], ",")
        pairs = [] if "..." in items else [(str(i), item) for i, item in enumerate(items)]
    elif t.startswith("{") and t.endswith("}"):
        pieces = [p for member in _split_top(t[1:-1].replace("=>", _ARROW), ";") for p in _split_top(member, ",")]
        held = [_MEMBER.match(p) for p in pieces]
        pairs = [(m.group(1), m.group(2).replace(_ARROW, "=>")) for m in held if m is not None]
    else:
        return []
    return [(key, desc) for key, desc in ((k, clean_type(v)) for k, v in pairs) if desc]


def _counts(text: str) -> tuple[int, int]:
    """Count the arguments a written parameter list accepts: the fewest and the most, a variadic one unbounded.

    @param text (str): the parameter list, with its parentheses.
    @return (tuple[int, int]): the fewest and the most arguments.
    """
    inner = text.strip().replace("->", _ARROW).replace("=>", _ARROW)
    inner = inner[1:-1] if inner[:1] == "(" and inner[-1:] == ")" else inner
    low = high = 0
    for part in (p for p in _split_top(inner, ",") if p):
        if "..." in part or part.endswith("*") or re.match(r"(?a)^(?:@\S+\s+)*(?:vararg|params)\s", part):
            high = 1 << 30
        else:
            high += 1 if high < 1 << 30 else 0
            low += 1 if len(_split_top(part, "=")) == 1 else 0
    return low, high


def _type_args(text: str, name: str) -> int:
    """Count the type arguments or parameters written after the first occurrence of a type's name.

    @param text (str): the text, such as a declaration's first line or a base as written.
    @param name (str): the type's name.
    @return (int): the count, 0 when the name is not generic there.
    """
    found = re.search(r"(?a)(?<![\w$])" + re.escape(name) + r"(?![\w$])\s*", text)
    rest = text[found.end() :] if found is not None else ""
    close = _close(rest, 0) if rest.startswith("<") else -1
    return len(_split_top(rest[1:close], ",")) if close > 0 else 0


def _extends(text: str) -> bool:
    """Whether a written parameter list opens with a receiver parameter, as a C# extension method's "this" does.

    @param text (str): the parameter list, with its parentheses.
    @return (bool): True when its first parameter is marked "this".
    """
    return re.match(r"(?a)^\(\s*(?:\[[^\]]*\]\s*)*this\s", text.strip()) is not None


def _param_types(sym: _Sym) -> str:
    """The parameter types a declaration's first parameter list writes, without names, defaults, or modifiers.

    @param sym (_Sym): the declaration.
    @return (str): the types, joined with commas.
    """
    inner = (sym.sigs[0].value if sym.sigs else "").strip().replace("->", _ARROW).replace("=>", _ARROW)
    inner = inner[1:-1] if inner[:1] == "(" and inner[-1:] == ")" else inner
    return ",".join(_SPACES.sub("", _param_type(p)) for p in _split_top(inner, ",") if p)


def _param_type(part: str) -> str:
    """The type one written parameter declares, without its name, default, annotations, or modifiers.

    @param part (str): the parameter as written.
    @return (str): the type.
    """
    head = _MODIFIERS.sub(" ", _split_top(part, "=")[0])
    named = _split_top(head, ":")
    return (named[1] if len(named) > 1 else re.sub(r"(?a)[\w$]+\s*$", "", head)).strip()


def _fits(request: Request, method: str, template: tuple[str, ...]) -> bool:
    """Report whether a client call can reach an endpoint: the methods agree and each path segment matches the
    template's literal segment or fills its "{name}" parameter.

    @param request (Request): the client call, whose method is "" when unknown.
    @param method (str): the endpoint's method, or "ANY".
    @param template (tuple[str, ...]): the endpoint's path segments.
    @return (bool): True when the call matches the endpoint.
    """
    segs = request.path.split("/")
    if (request.method and method not in (request.method, "ANY")) or len(segs) != len(template):
        return False
    return all(t == s or (s != "" and _SLOT.fullmatch(t) is not None) for t, s in zip(template, segs, strict=True))


def _stands_in(sym: _Sym) -> bool:
    """Whether a type with a written target is only another name for it, as every one is but a Go type definition.

    @param sym (_Sym): the type.
    @return (bool): False for a Go type such as "type A B", which has none of the methods of B.
    """
    return not sym.file.r.get("structural") or _GO_ALIAS.match(sym.decl.signature) is not None


def _strongest(kinds: set[str]) -> str:
    """Pick the best settled of the ways a caller's client calls reached one endpoint.

    @param kinds (set[str]): the resolution kinds, at least one.
    @return (str): the kind to record.
    """
    return next(kind for kind in ("route", "host", "method", "name") if kind in kinds)


def _dotted(name: str) -> str:
    """Write a qualified name with dots between its segments.

    @param name (str): the name, with ".", "::", or a backslash between segments.
    @return (str): the dotted name.
    """
    return name.replace("::", ".").replace("\\", ".")


def _join_member(cls: _Sym, sym: _Sym) -> None:
    """Make a declaration a member of a type, marking the name ambiguous when another file already defines it there.

    @param cls (_Sym): the type.
    @param sym (_Sym): the member.
    @return (None): nothing.
    """
    held = cls.members.get(sym.name)
    if held is not None and (held.file is not sym.file or sym.name in cls.clashes):
        cls.clashes.setdefault(sym.name, [held]).append(sym)
    cls.members[sym.name] = sym
    cls.overloads.setdefault(sym.name, []).append(sym)


def _pick(entries: list[tuple[str, Any]], types: bool) -> _Sym | None:
    """The declaration a scope binds under a name: the type in a type position, else the value, so a function or
    constant wins over an interface or type alias of the same name.

    @param entries (list[tuple[str, Any]]): what the scope binds under the name.
    @param types (bool): whether the name is in a type position.
    @return (_Sym | None): the declaration, or None when there is none or a value position finds only a type beside a
        variable or an import of the same name.
    """
    syms = [value for kind, value in entries if kind == "sym"]
    for sym in syms:
        if sym.kind in TYPE_KINDS if types else sym.kind not in ("interface", "type"):
            return sym
    return syms[0] if syms and (types or all(kind == "sym" for kind, _ in entries)) else None


class _Sym:
    def __init__(self, file: _File, decl: Declaration) -> None:
        self.file, self.decl, self.kind, self.name, self.id = file, decl, decl.kind, decl.name, decl.id
        self.parent: _Sym | None = None
        self.owner: _Sym | None = None
        self.members: dict[str, _Sym] = {}
        self.overloads: dict[str, list[_Sym]] = {}
        self.clashes: dict[str, list[_Sym]] = {}
        self.fields: dict[str, list[tuple[_File, Binding]]] = {}
        self.bases: list[tuple[_File, Binding]] = []
        self.returns = ""
        self.results: list[Binding] = []
        self.sigs: list[Binding] = []
        self.alias: Binding | None = None
        self.shape: dict[str, str] = {}
        self.mixed: dict[str, _Sym] = {}
        self.home: _Scope | None = None
        self.key = ""
        self.local = False


class _Scope:
    def __init__(self, start: int, end: int) -> None:
        self.start, self.end = start, end
        self.parent: _Scope | None = None
        self.decl: _Sym | None = None
        self.names: dict[str, list[tuple[str, Any]]] = {}
        self.stars: list[Binding] = []


class _File:
    def __init__(self, model: FileModel) -> None:
        source = model.source
        self.model, self.sid, self.root, self.path = model, source.source_id, source.root, source.path
        self.dir = posixpath.dirname(source.path)
        self.r: dict[str, Any] = tables(source.language).get("resolve", {})
        self.m: dict[str, Any] = self.r.get("modules") or {}
        self.split = re.compile(self.r.get("split", r"\."))
        self.selfs: list[str] = self.r.get("self", [])
        self.supers: list[str] = self.r.get("super", [])
        self.syms = [_Sym(self, decl) for decl in model.declarations]
        self.exports: dict[str, list[_Sym]] = {}
        for sym in self.syms:
            if sym.decl.exported:
                self.exports.setdefault(sym.name, []).append(sym)
        self.order = sorted(self.syms, key=lambda s: (s.decl.span.start, -s.decl.span.end))
        self.arities = {(c.span.start, c.plain or c.callee): c.args for c in model.calls}
        self.narrows: list[Binding] = []
        self.typing: list[Binding] = []
        self.spaces: dict[str, _Sym] = {}
        self.starts = [s.decl.span.start for s in self.order]
        whole = len(source.text.rstrip())
        inner = [(a, b) for a, b in model.scopes if a > 0 or b < whole]
        spans = sorted({(0, len(source.text) + 1), *inner}, key=lambda s: (s[0], -s[1]))
        self.scopes = [_Scope(a, b) for a, b in spans]
        self.scope_starts = [s.start for s in self.scopes]
        self.comprehensions = set(model.comprehensions)
        stack: list[_Scope] = []
        for scope in self.scopes:
            while stack and stack[-1].end < scope.end:
                stack.pop()
            scope.parent = stack[-1] if stack else None
            stack.append(scope)
        self.top = self.scopes[0]


def _innermost(starts: list[int], items: list[_T], offset: int, up: Callable[[_T], tuple[int, _T | None]]) -> _T | None:
    """The innermost of nested spans that holds an offset.

    @param starts (list[int]): the span starts, sorted.
    @param items (list[_T]): the spans, in the same order.
    @param offset (int): the offset.
    @param up (Callable[[_T], tuple[int, _T | None]]): a function that returns a span's end and its enclosing span.
    @return (_T | None): the span, or None.
    """
    i = bisect_right(starts, offset) - 1
    current = items[i] if i >= 0 else None
    while current is not None:
        end, parent = up(current)
        if offset < end:
            return current
        current = parent
    return None


class _Resolver:
    def __init__(self, project: ProjectModel) -> None:
        self.roots = project.roots
        self.projects = Projects(project.configs or [{} for _ in project.roots])
        self.files = [_File(m) for m in sorted(project.files, key=lambda m: m.source.source_id)]
        self.by_path = {(f.root, f.path): f for f in self.files}
        self.cache: dict[Any, Any] = {}
        self.active: set[Any] = set()
        self.starred: dict[Any, Any] = {}
        self.cut = False
        self.deep = False
        self.packages: dict[tuple[str, str], dict[str, list[_Sym]]] = {}
        self.package_files: dict[tuple[str, str], list[_File]] = {}
        self.extensions: dict[tuple[str, str], dict[str, list[_Sym]]] = {}
        self.globals: dict[tuple[int, str], list[tuple[_File, Binding]]] = {}
        for f in self.files:
            self._index(f)
            if f.r.get("namespaces"):
                self._spaced(f)
            if f.r.get("package") == "declared":
                self._packaged(f)
        for f in self.files:
            for sym in f.syms:
                if sym.decl.owner_type:
                    found = self._type(f, sym.decl.span.start, sym.decl.owner_type)
                    if found is not None and found[0] is not self._bound(f, sym.decl.span.start, sym.decl.owner_type):
                        sym.owner = found[0]
                        _join_member(found[0], sym)
        for f in self.files:
            for b in f.model.bindings:
                if b.kind == "field":
                    cls = self._class_at(f, b.span.start)
                    if cls is not None:
                        cls.fields.setdefault(b.name.removeprefix(f.r.get("field_prefix", "\0")), []).append((f, b))
                elif b.kind == "mixin":
                    cls = self._class_at(f, b.span.start)
                    if cls is not None:
                        cls.bases.insert(sum(held.kind == "mixin" for _, held in cls.bases), (f, b))
                elif b.kind == "base":
                    cls = f.syms[b.owner] if b.owner is not None else None
                    if cls is None and b.value:
                        held = self._type(f, b.span.start, b.value)
                        cls = held[0] if held is not None else None
                    cls = cls or self._class_at(f, b.span.start)
                    if cls is not None:
                        cls.bases.append((f, b))

    def _hit(self, key: object, depth: int) -> tuple[bool, Any]:
        """Read a cached type-flow result, unless the depth limit cut it short at a depth deeper than a request's.

        @param key (object): the cache key.
        @param depth (int): the type-flow depth of the request.
        @return (tuple[bool, Any]): whether the cache holds a result for the depth, and the result.
        """
        if key not in self.cache or (self.cache[key][1] is not None and depth < self.cache[key][1]):
            return False, None
        self.deep = self.deep or self.cache[key][1] is not None
        return True, self.cache[key][0]

    def _begin(self, key: object) -> bool:
        """Start computing a type-flow result: guard it against cycles and watch for the depth limit below it.

        @param key (object): the cache key.
        @return (bool): whether the depth limit already cut the computations that enclose it.
        """
        self.active.add(key)
        outer, self.deep = self.deep, False
        return outer

    def _finish(self, key: object, outer: bool, depth: int, result: _T) -> _T:
        """Cache a type-flow result, marked with its depth when the depth limit cut it short.

        @param key (object): the cache key.
        @param outer (bool): whether the depth limit cut the enclosing computations.
        @param depth (int): the type-flow depth it was computed at.
        @param result (_T): the result.
        @return (_T): the result.
        """
        self.active.discard(key)
        self.cache[key] = (result, depth if self.deep else None)
        self.deep = self.deep or outer
        return result

    def _index(self, f: _File) -> None:
        """Bind a file's declarations and bindings in the scopes that hold them.

        @param f (_File): the file.
        @return (None): nothing.
        """
        spans = {(s.start, s.end): s for s in f.scopes}
        loose = f.r.get("lexical_members")
        for sym in f.syms:
            decl = sym.decl
            sym.parent = f.syms[decl.parent] if decl.parent is not None else None
            if sym.parent is not None and (sym.parent.kind in TYPE_KINDS or (loose and sym.parent.kind == "namespace")):
                _join_member(sym.parent, sym)
            own = spans.get((decl.span.start, decl.span.end))
            if own is not None:
                own.decl = sym
            parted = sym.parent is not None and sym.parent.kind in TYPE_KINDS
            if (
                decl.exported
                or decl.owner_type
                or (sym.kind == "method" and not parted and not loose)
                or (parted and (f.r.get("traits") or f.r.get("structural")))
            ):
                continue
            if parted and f.r.get("package") == "declared" and sym.kind == "method" and sym.name == sym.parent.name:
                continue
            scope = self._scope_at(f, decl.span.start)
            while scope.parent is not None and scope.start >= decl.span.start and scope.end <= decl.span.end:
                scope = scope.parent
            held = [*scope.names.get(sym.name, []), ("sym", sym)]
            scope.names[sym.name] = sorted(held, key=lambda entry: entry[1].decl.stub)
            sym.home = scope
        for b in sorted(f.model.bindings, key=lambda b: b.kind == "write"):
            scope = self._scope_at(f, b.span.start)
            if b.kind == "write":
                while scope.parent is not None and b.name not in scope.names:
                    scope = scope.parent
            elif b.kind == "walrus":
                while scope.parent is not None and (scope.start, scope.end) in f.comprehensions:
                    scope = scope.parent
            if b.kind in ("var", "loop", "enter", "write", "walrus"):
                scope.names.setdefault(b.name, []).append(("var", b))
            elif b.kind in ("using", "bound"):
                scope.names.setdefault(b.name, []).append((b.kind, b))
            elif b.kind == "import":
                scope.names.setdefault(self._local(f, b), []).append(("import", b))
            elif b.kind == "star" and b.name == "global":
                self.globals.setdefault((f.root, f.model.source.language), []).append((f, b))
            elif b.kind == "star":
                scope.stars.append(b)
            elif b.kind in ("narrow", "typing"):
                (f.narrows if b.kind == "narrow" else f.typing).append(b)
            elif b.kind == "return" and b.owner is not None:
                f.syms[b.owner].returns = b.value
            elif b.kind == "sig" and b.owner is not None:
                f.syms[b.owner].sigs.append(b)
            elif b.kind == "alias" and b.owner is not None:
                f.syms[b.owner].alias = b
            elif b.kind == "shape" and b.owner is not None:
                f.syms[b.owner].shape[b.name] = b.value
            elif b.kind == "result":
                sym = self._decl_at(f, b.span.start)
                while sym is not None and sym.kind not in FUNC_KINDS:
                    sym = sym.parent
                if sym is not None:
                    sym.results.append(b)

    def _spaced(self, f: _File) -> None:
        """Key a file's declarations that only namespaces enclose by their dotted namespace path and name.

        @param f (_File): the file.
        @return (None): nothing; fills the file's spaces.
        """
        for sym in f.syms:
            up = sym.parent
            while up is not None and (up.kind == "namespace" or (f.r.get("lexical_members") and up.kind in TYPE_KINDS)):
                up = up.parent
            if up is None and sym.home is not None and not sym.decl.owner_type:
                sym.local = sym.home is not f.top and (sym.home.decl is None or sym.home.decl is not sym.parent)
                statement = sym.parent is None and sym.kind != "namespace" and f.r["namespaces"] == "statement"
                held = self._namespaces(f, sym.decl.span.start) if statement else []
                sym.key = ".".join([*held[:1], _dotted(sym.decl.qualified)])
                f.spaces.setdefault(sym.key, sym)

    def _packaged(self, f: _File) -> None:
        """Enter a file's declarations that no type or function encloses in the package or namespace they belong to.

        @param f (_File): the file.
        @return (None): nothing; fills the package tables.
        """
        lang = f.model.source.language
        held = self._visible(f, len(f.model.source.text))[:1]
        for sym in f.syms:
            up = sym.parent
            while up is not None and up.kind == "namespace":
                up = up.parent
            pkg = self._visible(f, sym.decl.span.start)[0]
            receiver = up is not None and up is sym.parent and up.kind in TYPE_KINDS
            if receiver and sym.sigs and _extends(sym.sigs[0].value):
                self.extensions.setdefault((lang, pkg), {}).setdefault(sym.name, []).append(sym)
            if up is not None or sym.kind == "namespace":
                continue
            if sym.decl.owner_type:
                self.extensions.setdefault((lang, pkg), {}).setdefault(sym.name, []).append(sym)
            held.append(pkg)
            self.packages.setdefault((lang, pkg), {}).setdefault(sym.name, []).append(sym)
        for pkg in dict.fromkeys(held):
            self.package_files.setdefault((lang, pkg), []).append(f)

    def _visible(self, f: _File, offset: int) -> list[str]:
        """The packages whose members a plain name sees at an offset, innermost first: the declared package, each
        package a chained clause opens, and in languages whose namespaces nest, every enclosing namespace.

        @param f (_File): the file.
        @param offset (int): the character offset.
        @return (list[str]): the dotted package names, "" for the unnamed one.
        """
        heads = [b.value for b in f.model.bindings if b.kind == "package" and b.span.start <= offset]
        space = self._decl_at(f, offset)
        while space is not None and space.kind != "namespace":
            space = space.parent
        inner = _dotted(space.decl.qualified) if space is not None else ""
        full = ".".join(p for p in (*heads, inner) if p).split(".")
        if f.r.get("enclosing"):
            return [*(".".join(full[:i]) for i in range(len(full), 0, -1) if full[0]), ""]
        out = [".".join(heads[:i]) for i in range(len(heads), 0, -1)]
        return [".".join(full), *out[1:]] if full[0] else [""]

    def _in_package(self, f: _File, pkg: str, name: str) -> list[_Sym]:
        """The declarations a package holds under a name, a companion pair declared together counting once.

        @param f (_File): a file of the package's language.
        @param pkg (str): the dotted package name.
        @param name (str): the name.
        @return (list[_Sym]): the declarations, one per file that declares the name.
        """
        out: list[_Sym] = []
        for sym in self.packages.get((f.model.source.language, pkg), {}).get(name, []):
            if all(o.file is not sym.file for o in out):
                out.append(sym)
        clean = [s for s in out if not any(n.code == "syntax_error" for n in s.file.model.notices)]
        return clean if len(out) > 1 and len(clean) == 1 else out

    def _namespaces(self, f: _File, offset: int) -> list[str]:
        """The dotted namespaces that hold an offset, innermost first, or the namespace a statement opened before it.

        @param f (_File): the file.
        @param offset (int): the character offset.
        @return (list[str]): the namespace paths.
        """
        out: list[str] = []
        sym = self._decl_at(f, offset)
        while sym is not None:
            if sym.kind == "namespace" or (f.r.get("lexical_members") and sym.kind in TYPE_KINDS):
                out.append(_dotted(sym.decl.qualified))
            sym = sym.parent
        if not out and f.r.get("namespaces") == "statement":
            heads = [s for s in f.syms if s.kind == "namespace" and s.parent is None and s.decl.span.start <= offset]
            out = [_dotted(heads[-1].decl.qualified)] if heads else []
        return out

    def _absolute(self, f: _File, segs: list[str]) -> tuple[str, Any] | None:
        """Resolve a fully qualified name from the global namespace: its longest declared prefix, then its members.

        @param f (_File): the file it is written in.
        @param segs (list[str]): the segments.
        @return (tuple[str, Any] | None): ("sym", declaration), or None.
        """
        for k in range(len(segs), 0, -1):
            hit = self._space(f, ".".join(segs[:k]))
            if hit is not None:
                current: tuple[str, Any] | None = ("sym", hit)
                for seg in segs[k:]:
                    current = self._step(current, seg, False, f) if current is not None else None
                return current if current is not None and current[0] == "sym" else None
        return None

    def _hidden(self, sym: _Sym) -> bool:
        """Whether only the files that include a declaration's file can name it: static, or bound inside a block or an
        anonymous namespace.

        @param sym (_Sym): the declaration.
        @return (bool): True when it is not visible across the whole root.
        """
        return sym.local or sym.decl.signature.startswith("static ")

    def _reopened(self, sym: _Sym) -> list[_Sym]:
        """The other declarations that reopen a class or module, in languages whose classes and modules are open, the
        type a Go alias stands for, and the interface a Go type is defined from.

        @param sym (_Sym): the class, module, or type.
        @return (list[_Sym]): the declarations of the same name in the other files of its root, or the Go type.
        """
        f = sym.file
        if f.r.get("structural"):
            if sym.kind == "type" and sym.returns.startswith("type:") and _stands_in(sym):
                found = self._type(f, sym.decl.span.start, sym.returns[5:])
                return [found[0]] if found is not None and found[0] is not sym else []
            held = self._defined(sym)
            return [held] if held is not None and held.kind == "interface" else []
        if f.r.get("companions") and sym.kind in TYPE_KINDS:
            return [
                o
                for o in f.syms
                if o is not sym and o.name == sym.name and o.parent is sym.parent and o.kind in TYPE_KINDS
            ]
        if not sym.key or not f.r.get("lexical_members"):
            return []
        key = ("reopened", f.root, sym.key)
        if key not in self.cache:
            self.cache[key] = [
                o.spaces[sym.key] for o in self.files if o.root == f.root and o.r is f.r and sym.key in o.spaces
            ]
        return [o for o in self.cache[key] if o is not sym]

    def _defined(self, sym: _Sym) -> _Sym | None:
        """The struct or interface a Go type is defined from, through other defined types.

        @param sym (_Sym): the type.
        @return (_Sym | None): the struct or interface, or None for an alias or when the chain does not reach one.
        """
        if not sym.file.r.get("structural") or _stands_in(sym):
            return None
        held = sym
        for _ in range(_DEPTH):
            if held.kind != "type" or not held.returns.startswith("type:"):
                break
            found = self._type(held.file, held.decl.span.start, held.returns[5:])
            if found is None:
                return None
            held = found[0]
        return held if held is not sym and held.kind in ("struct", "interface") else None

    def _lent(self, sym: _Sym) -> list[_Sym]:
        """Where a type finds methods besides itself and its bases: what reopens it, and for a Go type defined from a
        struct, the types that struct embeds.

        @param sym (_Sym): the class, module, or type.
        @return (list[_Sym]): the declarations.
        """
        held = self._defined(sym)
        embedded = self._bases(held) if held is not None and held.kind == "struct" else []
        return [*self._reopened(sym), *(base[0] for base in embedded)]

    def _near(self, f: _File, key: str) -> _Sym | None:
        """Find a namespace member by its dotted path in a file or the files it includes, a global in a C header too.

        @param f (_File): the file the name is used in.
        @param key (str): the dotted namespace path and name.
        @return (_Sym | None): the declaration, or None.
        """
        for other in [f, *self._reachable(f)]:
            if other.r.get("namespaces"):
                hit = other.spaces.get(key)
            else:
                hit = self._top_sym(other, key) if "." not in key else None
            if hit is not None:
                return hit
        return None

    def _space(self, f: _File, key: str) -> _Sym | None:
        """Find a namespace member by its dotted path: in the file, the files it includes, then the one other file that
        declares it visibly.

        @param f (_File): the file the name is used in.
        @param key (str): the dotted namespace path and name.
        @return (_Sym | None): the declaration, or None when none or several other files declare it.
        """
        hit = self._near(f, key)
        if hit is not None:
            return hit
        found = [
            o.spaces[key]
            for o in self.files
            if o is not f and o.root == f.root and o.r is f.r and key in o.spaces and not self._hidden(o.spaces[key])
        ]
        return found[0] if len(found) == 1 or (found and all(s.kind == "namespace" for s in found)) else None

    def _scope_at(self, f: _File, offset: int) -> _Scope:
        """The innermost scope of a file that holds an offset.

        @param f (_File): the file.
        @param offset (int): the character offset.
        @return (_Scope): the scope.
        """
        return _innermost(f.scope_starts, f.scopes, offset, lambda s: (s.end, s.parent)) or f.top

    def _decl_at(self, f: _File, offset: int) -> _Sym | None:
        """The innermost declaration of a file whose span holds an offset.

        @param f (_File): the file.
        @param offset (int): the character offset.
        @return (_Sym | None): the declaration, or None.
        """
        return _innermost(f.starts, f.order, offset, lambda s: (s.decl.span.end, s.parent))

    def _class_at(self, f: _File, offset: int) -> _Sym | None:
        """The class self or this names at an offset: the nearest enclosing type, or the type a method belongs to.

        @param f (_File): the file.
        @param offset (int): the character offset.
        @return (_Sym | None): the class, or None.
        """
        sym = self._decl_at(f, offset)
        while sym is not None:
            if sym.kind in TYPE_KINDS:
                return sym
            if sym.owner is not None:
                return sym.owner
            sym = sym.parent
        return None

    def _local(self, f: _File, b: Binding) -> str:
        """The name an import binds when the query names none: its member, or the first or last module segment before
        any major version suffix.

        @param f (_File): the file.
        @param b (Binding): the import binding.
        @return (str): the local name.
        """
        if b.name:
            return b.name
        module, _, member = b.value.partition("#")
        if member:
            return member
        parts = [p for p in module.split(f.m.get("separator", "/")) if p not in ("", ".", "..")]
        version = f.m.get("version")
        while version and len(parts) > 1 and re.fullmatch(version, parts[-1]):
            parts.pop()
        if not parts:
            return ""
        return parts[0] if f.m.get("local") == "first" else parts[-1]

    def _lookup(self, f: _File, offset: int, name: str, types: bool = False) -> tuple[str, Any, str] | None:
        """Find what a plain name means at an offset, innermost scope first, through the imports that bind it,
        then the package scope.

        @param f (_File): the file.
        @param offset (int): where the name is used.
        @param name (str): the name.
        @param types (bool): skip variables, for names in type positions.
        @return (tuple[str, Any, str] | None): ("sym", declaration, how), ("var", (file, bindings), how), or
            ("mod", module, how), where how is "scope" or "import".
        """
        scope: _Scope | None = self._scope_at(f, offset)
        start = scope
        declared = f.r.get("package") == "declared"
        deferred: list[tuple[_File, Binding]] = []
        while scope is not None:
            private = scope is not start and scope.decl is not None and scope.decl.kind in TYPE_KINDS
            entries = [] if private and f.r.get("private_class_scope") else scope.names.get(name, [])
            sym = _pick(entries, types)
            if sym is not None:
                return "sym", sym, "scope"
            used = self._agree([self._using(f, b, types) for kind, b in entries if kind == "using"])
            if used is not None:
                return used[0], used[1], "import"
            found = self._imports(f, entries, types)
            if found is not None and not (types and found[0] == "var"):
                return found[0], found[1], "import"
            if declared and any(kind == "import" for kind, _ in entries):
                return None
            held = [value for kind, value in entries if kind == "var"]
            text = f.model.source.text
            before = [b for b in held if ";" in text[b.span.end : offset]] if f.r.get("shadows") else []
            if held and not types:
                return "var", (f, before[-1:] or held), "scope"
            if any(kind == "import" for kind, _ in entries):
                return None
            stars = [(f, star) for star in scope.stars]
            stars += self.globals.get((f.root, f.model.source.language), []) if scope.parent is None else []
            deferred += stars if declared else []
            for owner, star in [] if declared else stars:
                found = self._member(self._import(owner, star), name, types)
                if found is not None and found[0] != "mod":
                    return found[0], found[1], "import"
            scope = scope.parent
        cls = self._class_at(f, offset) if f.r.get("namespaces") == "open" or declared else None
        member = self._find(cls, name) if cls is not None else None
        if member is not None and member.kind in TYPE_KINDS:
            return "sym", member, "member"
        for pkg in self._visible(f, offset) if f.r.get("enclosing") and deferred else []:
            if self._in_package(f, pkg, name):
                break
            held = [
                self._member(self._import(owner, star), name, types)
                for owner, star in deferred
                if self._visible(owner, star.span.start)[0] == pkg
            ]
            used = self._agree([hit for hit in held if hit is None or hit[0] != "mod"])
            if used is not None:
                return used[0], used[1], "import"
        found = self._package(f, name, offset)
        if found is None and declared and not types:
            held = self._package_var(f, name, self._visible(f, offset)[0])
            if held is not None:
                return "var", held, "scope"
        if found is None and deferred:
            held = [self._member(self._import(owner, star), name, types) for owner, star in deferred]
            used = self._agree([hit for hit in held if hit is None or hit[0] != "mod"])
            return (used[0], used[1], "import") if used is not None else None
        if found is None and f.r.get("package_vars"):
            held = self._package_var(f, name)
            return ("var", held, "scope") if held is not None else None
        return ("sym", found, "scope") if found is not None else None

    def _using(self, f: _File, b: Binding, types: bool) -> tuple[str, Any] | None:
        """Resolve a using-declaration to the declaration its qualified name names.

        @param f (_File): the file.
        @param b (Binding): the using binding, whose value is "path:" and the qualified name.
        @param types (bool): whether the name is in a type position.
        @return (tuple[str, Any] | None): ("sym", declaration), or None.
        """
        key = ("using", f.sid, b.span.start, types)
        if key in self.active:
            return None
        self.active.add(key)
        found = self._path(f, b.span.start, self._segments(f, b.value[5:]), types)
        self.active.discard(key)
        return found[0] if found is not None and found[0][0] == "sym" else None

    def _imports(self, f: _File, entries: list[tuple[str, Any]], types: bool) -> tuple[str, Any] | None:
        """Resolve the imports one scope binds to a name: the target they agree on, TYPE_CHECKING ones in types.

        @param f (_File): the file.
        @param entries (list[tuple[str, Any]]): what the scope binds under the name.
        @param types (bool): whether the name is in a type position.
        @return (tuple[str, Any] | None): the target, or None when none resolves or they differ.
        """
        imports = [value for kind, value in entries if kind == "import"]
        typed = [b for b in imports if any(r.span.start <= b.span.start < r.span.end for r in f.typing)]
        if typed and (types or len(typed) == len(entries)):
            imports = typed
        elif typed:
            imports = [b for b in imports if b not in typed]
        return self._agree([self._import(f, b, types) for b in imports])

    def _package(self, f: _File, name: str, offset: int) -> _Sym | None:
        """Find a top-level declaration in the files a file includes, or that share its package.

        @param f (_File): the file.
        @param name (str): the name.
        @param offset (int): where the name is used, which sets the namespaces searched first.
        @return (_Sym | None): the declaration when exactly one file of the package declares it, else None.
        """
        if f.r.get("namespaces"):
            held = self._namespaces(f, offset)
            keys = [*(space + "." + name for space in held), name]
            for look in (self._near, self._space):
                for key in keys:
                    hit = look(f, key)
                    if hit is not None and (
                        key != name or not held or f.r["namespaces"] == "open" or hit.kind == "function"
                    ):
                        return hit
            return None
        if f.m.get("transitive"):
            for other in self._reachable(f):
                hit = self._top_sym(other, name)
                if hit is not None:
                    return hit
        kind = f.r.get("package")
        if kind == "declared":
            for pkg in self._visible(f, offset):
                found = self._in_package(f, pkg, name)
                if found:
                    return found[0] if len(found) == 1 else None
            return None
        if kind not in ("directory", "global"):
            return None
        found: list[_Sym] = []
        for other in self.files:
            if other is f or other.root != f.root or other.r is not f.r or (kind == "directory" and other.dir != f.dir):
                continue
            hit = self._top_sym(other, name)
            if hit is not None and not hit.decl.signature.startswith("static "):
                found.append(hit)
        return found[0] if len(found) == 1 else None

    def _package_var(self, f: _File, name: str, pkg: str | None = None) -> tuple[_File, list[Binding]] | None:
        """Find a variable that another file of a file's package binds at its top level.

        @param f (_File): the file.
        @param name (str): the name.
        @param pkg (str | None): the declared package to search, None for the file's directory.
        @return (tuple[_File, list[Binding]] | None): the file and its bindings of the name, or None when no one other
            file binds it.
        """
        found: list[tuple[_File, list[Binding]]] = []
        lang = f.model.source.language
        for other in self.files if pkg is None else self.package_files.get((lang, pkg), []):
            if other is not f and (pkg is not None or (other.root == f.root and other.r is f.r and other.dir == f.dir)):
                held = [value for kind, value in other.top.names.get(name, []) if kind == "var"]
                found.extend([(other, held)] if held else [])
        return found[0] if len(found) == 1 else None

    def _top_sym(self, f: _File, name: str) -> _Sym | None:
        """The declaration a file binds at its top level under a name.

        @param f (_File): the file.
        @param name (str): the name.
        @return (_Sym | None): the declaration, or None.
        """
        for kind, value in f.top.names.get(name, []):
            if kind == "sym":
                return value
        return None

    def _reachable(self, f: _File) -> list[_File]:
        """The files a file includes, requires, or imports, directly or through others, nearest first.

        @param f (_File): the file.
        @return (list[_File]): the files.
        """
        key = ("reach", f.sid)
        if key not in self.cache:
            out: list[_File] = []
            frontier = [f]
            for _ in range(_DEPTH):
                following = []
                for current in frontier:
                    for ref in current.model.modules:
                        for target in self._files(current, ref.specifier, ref.relative):
                            if target is not f and target not in out:
                                out.append(target)
                                following.append(target)
                frontier = following
            self.cache[key] = out
        return self.cache[key]

    def _import(self, f: _File, b: Binding, types: bool = False) -> tuple[str, Any] | None:
        """Resolve an import binding to the declaration, variable, or module it names.

        @param f (_File): the importing file.
        @param b (Binding): the binding.
        @param types (bool): whether the name is in a type position.
        @return (tuple[str, Any] | None): ("sym", declaration), ("var", ...), or ("mod", module), or None.
        """
        key = ("import", f.sid, b.span.start, b.value, types)
        if key in self.cache:
            return self.cache[key]
        if key in self.active:
            return None
        self.active.add(key)
        module, _, member = b.value.partition("#")
        sep = f.m.get("separator", "/")
        module = self._inline(f, b.span.start, module)
        if module is None:
            self.active.discard(key)
            self.cache[key] = None
            return None
        if not member and not b.name and b.kind != "star" and f.m.get("local") == "first":
            module = module.split(sep)[0]
        result = self._module(f, module)
        if member:
            result = self._member(result, member, types) or self._module(f, self._join(f, module, member))
        elif result is None and sep in module.strip(sep):
            parent, _, last = module.rpartition(sep)
            result = self._member(self._module(f, parent), last)
        if not member and f.r.get("namespaces"):
            result = self._absolute(f, [s for s in module.split(sep) if s]) or result
        if result is None and f.r.get("package") == "declared":
            segs = [*module.split(sep), *([member] if member else [])]
            for pkg in ["", *(p for p in self._visible(f, b.span.start) if p)]:
                result = result or self._qualified(f, [*(pkg.split(".") if pkg else []), *segs])
                if not member and result is None and pkg:
                    result = self._module(f, pkg + sep + module)
        self.active.discard(key)
        if not self.cut:
            self.cache[key] = result
        return result

    def _qualified(self, f: _File, segs: list[str]) -> tuple[str, Any] | None:
        """Resolve a fully qualified name through its longest package prefix, then the types and members it names.

        @param f (_File): the file it is written in.
        @param segs (list[str]): the segments.
        @return (tuple[str, Any] | None): ("sym", declaration), or None.
        """
        for k in range(len(segs) - 1, 0, -1):
            current = self._module(f, ".".join(segs[:k]))
            if current is not None:
                for seg in segs[k:]:
                    current = self._step(current, seg, False, f) if current is not None else None
                return current if current is not None and current[0] == "sym" else None
        return None

    def _inline(self, f: _File, offset: int, module: str) -> str | None:
        """Read a path that starts at the current or parent module from inside a module declared inline in a file.

        @param f (_File): the file.
        @param offset (int): where the path is written.
        @param module (str): the path.
        @return (str | None): the path from the file's own module, or None when it names an inline module's items.
        """
        anchors = f.m.get("anchors", {})
        head, *rest = module.split(f.m.get("separator", "/"))
        inline = sum(s.kind == "namespace" and s.decl.span.start < offset < s.decl.span.end for s in f.syms)
        if not inline or anchors.get(head) not in ("module", "parent"):
            return module
        lead = [k for k, v in anchors.items() if v == "module"]
        return f.m.get("separator", "/").join([lead[0], *rest]) if anchors[head] == "parent" and inline == 1 else None

    def _join(self, f: _File, module: str, name: str) -> str:
        """The name of a submodule.

        @param f (_File): the file the module name is written in.
        @param module (str): the module name.
        @param name (str): the submodule's name.
        @return (str): the joined name.
        """
        return module + name if module.endswith(".") else module + f.m.get("separator", "/") + name

    def _module(self, f: _File, text: str) -> tuple[str, Any] | None:
        """A module, as the files a module name or path stands for from a file.

        @param f (_File): the file the name is written in.
        @param text (str): the module name or path.
        @return (tuple[str, Any] | None): ("mod", (file, text, files)), or None when it is outside the roots.
        """
        files = self._files(f, text, False)
        return ("mod", (f, text, files)) if files else None

    def _member(self, target: tuple[str, Any] | None, name: str, types: bool = False) -> tuple[str, Any] | None:
        """Find a name inside a module: what its top level binds, or a submodule.

        @param target (tuple[str, Any] | None): the module, or None.
        @param name (str): the name.
        @param types (bool): whether the name is in a type position.
        @return (tuple[str, Any] | None): ("sym", ...), ("var", ...), or ("mod", ...), or None when absent or
            ambiguous.
        """
        if target is not None and target[0] == "sym" and target[1].file.r.get("package") == "declared":
            sym = target[1]
            hit = self._find(sym, name) if sym.kind in TYPE_KINDS else None
            return ("sym", hit) if hit is not None else None
        if target is None or target[0] != "mod":
            return None
        origin, text, files = target[1]
        if origin.r.get("package") == "declared":
            held = self._in_package(origin, text, name)
            if not held:
                found = self._package_var(origin, name, text)
                return ("var", found) if found is not None else self._module(origin, self._join(origin, text, name))
            return ("sym", held[0]) if len(held) == 1 else None
        found: list[tuple[str, Any]] = []
        for m in files:
            if name == "default":
                exported = [b.name for b in m.model.bindings if b.kind == "default"]
                held = exported[0] if exported else name if name in m.top.names or name in m.exports else None
                hit = self._top(m, held, types) if held is not None else None
            else:
                hit = self._top(m, name, types)
            if hit is not None and hit not in found:
                found.append(hit)
        if not found:
            return self._module(origin, self._join(origin, text, name))
        return found[0] if len(found) == 1 else None

    def _top(self, m: _File, name: str, types: bool = False) -> tuple[str, Any] | None:
        """What a file gives another under a name: a function assigned to its CommonJS exports, else what its top
        level binds, including what it imports or re-exports and a returned table's fields.

        @param m (_File): the file.
        @param name (str): the name.
        @param types (bool): whether the name is in a type position.
        @return (tuple[str, Any] | None): the binding, or None.
        """
        if not types and name in m.exports:
            return ("sym", m.exports[name][0]) if len(m.exports[name]) == 1 else None
        entries = m.top.names.get(name, [])
        sym = _pick(entries, types)
        if sym is not None:
            return "sym", sym
        if any(kind == "import" for kind, _ in entries):
            return self._imports(m, entries, types)
        held = [value for kind, value in entries if kind == "var"]
        if held:
            return "var", (m, held)
        for b in m.model.bindings:
            if b.kind == "table":
                for sep in (".", ":"):
                    hit = self._top_sym(m, b.name + sep + name)
                    if hit is not None:
                        return "sym", hit
        return self._starred(m, name, types) if m.top.stars else None

    def _starred(self, m: _File, name: str, types: bool) -> tuple[str, Any] | None:
        """Look a name up through a file's star imports, reading each file once per search so a cycle of them ends.

        @param m (_File): the file.
        @param name (str): the name.
        @param types (bool): whether the name is in a type position.
        @return (tuple[str, Any] | None): the binding, or None.
        """
        key = (m.sid, name, types)
        if key in self.starred:
            done, hit = self.starred[key]
            self.cut = self.cut or not done
            return hit
        outermost = not self.starred
        self.starred[key] = (False, None)
        found = None
        for star in m.top.stars:
            hit = self._member(self._import(m, star), name, types)
            if hit is not None and hit[0] != "mod":
                found = hit
                break
        self.starred[key] = (True, found)
        if outermost:
            self.starred.clear()
            self.cut = False
        return found

    def _files(self, f: _File, text: str, relative: bool) -> list[_File]:
        """The indexed files a module name or path stands for, through the language's module table.

        @param f (_File): the file it is written in.
        @param text (str): the module name or path.
        @param relative (bool): whether the parser marked it relative to the file.
        @return (list[_File]): the files, empty when it names nothing inside the roots.
        """
        key = ("files", f.sid, text, relative)
        if key in self.cache:
            return self.cache[key]
        if f.r.get("package") == "declared":
            self.cache[key] = list(self.package_files.get((f.model.source.language, text), []))
            return self.cache[key]
        m = f.m
        sep = m.get("separator", "/")
        search = m.get("search", [])
        bases: list[tuple[int, str]] = []
        path = text
        if m.get("relative") == "dots" and text.startswith("."):
            dots = len(text) - len(text.lstrip("."))
            parts = f.dir.split("/") if f.dir else []
            if dots > len(parts) + 1:
                self.cache[key] = []
                return []
            bases = [(f.root, "/".join(parts[: len(parts) - dots + 1]))]
            path = text[dots:].replace(sep, "/")
        elif (relative and not m.get("includes")) or text.startswith(("./", "../")) or text in (".", ".."):
            bases = [(f.root, f.dir)]
        elif m:
            segs = [s for s in text.split(sep) if s] if sep != "/" else [text]
            anchor = m.get("anchors", {}).get(segs[0]) if segs else None
            if anchor is not None:
                bases, segs = [(f.root, self._anchor(f, anchor))], segs[1:]
                marks = [k for k in f.m.get("markers", []) if (f.root, posixpath.join(bases[0][1], k)) in self.by_path]
                own = [k for k in marks if f.dir == bases[0][1] and posixpath.basename(f.path) == k]
                segs = segs or [posixpath.splitext(k)[0] for k in (own or marks if len(own or marks) == 1 else [])]
            path = "/".join(segs)
            for where in search if anchor is None else []:
                if where == "ancestors" and segs and segs[0] in m.get("stdlib", []):
                    continue
                if where == "ancestors":
                    parts = f.dir.split("/") if f.dir else []
                    bases.extend((f.root, "/".join(parts[:i])) for i in range(len(parts), -1, -1))
                else:
                    place = {"file": f.dir, **PLACES}.get(where)
                    bases.append((f.root, place if place is not None else self._anchor(f, where)))
            if "root" in search:
                bases.extend((i, "") for i in range(len(self.roots)) if i != f.root)
        candidates = [(root, norm(f"{base}/{path}")) for root, base in bases] + self._configured(f, text)
        candidates += self._own(f, text)
        out = next(filter(None, (self._at(f, root, full, text in (".", "..")) for root, full in candidates)), [])
        self.cache[key] = out
        return out

    def _at(self, f: _File, root: int, full: str, folder: bool = False) -> list[_File]:
        """The indexed files a path stands for in a language, through its file suffixes or as a package directory.

        @param f (_File): a file of the language.
        @param root (int): the root's position.
        @param full (str): the path, relative to the root.
        @param folder (bool): whether the path can only name a directory.
        @return (list[_File]): the files, empty for a path outside the root.
        """
        m = f.m
        if full.startswith(".."):
            return []
        if m.get("directory"):
            return [o for o in self.files if o.root == root and o.dir == full and o.r is f.r]
        suffixes = [s for s in m.get("suffixes", [""]) if not folder or s.startswith("/")]
        names = [(full + s).removeprefix("/") for s in suffixes]
        compiled = m.get("compiled")
        if compiled and re.search(compiled, full):
            stem = re.sub(compiled, "", full)
            names = [stem + s for s in m["suffixes"] if s and "/" not in s] + names
        return [self.by_path[(root, n)] for n in names if (root, n) in self.by_path][:1]

    def _own(self, f: _File, text: str) -> list[tuple[int, str]]:
        """The paths a module name maps to when its first segment names a root that is itself a package.

        @param f (_File): the file.
        @param text (str): the module name.
        @return (list[tuple[int, str]]): (root index, path) pairs to try.
        """
        sep = f.m.get("separator", "/")
        head, _, rest = text.partition(sep)
        return [
            (index, rest.replace(sep, "/"))
            for index, root in enumerate(self.roots)
            if head == os.path.basename(os.path.normpath(root))
            and any((index, marker) in self.by_path for marker in f.m.get("packages", []))
        ]

    def _anchor(self, f: _File, anchor: str) -> str:
        """The directory a leading path segment such as crate, self, or super stands for.

        @param f (_File): the file.
        @param anchor (str): "crate", "module", or "parent".
        @return (str): the directory relative to the root.
        """
        module = f.dir if posixpath.basename(f.path) in f.m.get("index", []) else posixpath.splitext(f.path)[0]
        if anchor == "module":
            return module
        if anchor == "parent":
            return posixpath.dirname(module)
        parts = f.dir.split("/") if f.dir else []
        for i in range(len(parts), -1, -1):
            base = "/".join(parts[:i])
            if any((f.root, posixpath.join(base, marker)) in self.by_path for marker in f.m.get("markers", [])):
                return base
        return ""

    def _configured(self, f: _File, text: str) -> list[tuple[int, str]]:
        """The paths a module name maps to through the project files the language reads.

        @param f (_File): the file.
        @param text (str): the module name.
        @return (list[tuple[int, str]]): (root index, path) pairs to try.
        """

        def find(root: int, full: str) -> str | None:
            """The first indexed file a path stands for.

            @param root (int): the root's position.
            @param full (str): the path, relative to the root.
            @return (str | None): the file's path, or None.
            """
            return next((o.path for o in self._at(f, root, full)), None)

        sep = f.m.get("separator", "/")
        kinds = f.m.get("configs", [])
        return [c for kind in kinds for c in self.projects.candidates(kind, f.root, f.dir, text, sep, find)]

    def _type(self, f: _File, offset: int, text: str) -> tuple[_Sym, str] | None:
        """Resolve a type name, plain or qualified, written at an offset.

        @param f (_File): the file.
        @param offset (int): where it is written.
        @param text (str): the type name.
        @return (tuple[_Sym, str] | None): the type and how it was found, or None.
        """
        key = ("type", f.sid, offset, text)
        if key in self.cache:
            return self.cache[key]
        if key in self.active:
            return None
        self.active.add(key)
        segs = [s for s in re.split(r"::|\.|\\", text) if s]
        result = None
        mark = f.r.get("absolute")
        if mark and text.startswith(mark):
            found = self._absolute(f, segs)
            result = (found[1], "scope") if found is not None and found[1].kind in TYPE_KINDS else None
        elif segs == ["Self"]:
            cls = self._class_at(f, offset)
            result = (cls, "member") if cls is not None else None
        else:
            found = self._path(f, offset, segs, types=True)
            if found is not None and found[0][0] == "sym" and found[0][1].kind in TYPE_KINDS:
                sym = found[0][1]
                alias = self._type(sym.file, sym.decl.span.start, sym.returns[5:]) if sym.kind == "type" else None
                follows = sym.returns[:5] == "type:" and _stands_in(sym)
                result = (alias[0] if alias is not None and follows else sym, found[1])
            elif found is None and len(segs) == 1 and f.r.get("traits"):
                bound = self._bound(f, offset, segs[0])
                result = (bound, "scope") if bound is not None else None
        self.active.discard(key)
        self.cache[key] = result
        return result

    def _bound(self, f: _File, offset: int, name: str, local: bool = True) -> _Sym | None:
        """The trait a generic type parameter is bounded by: the one bound of its innermost declaration that names a
        trait inside the roots.

        @param f (_File): the file.
        @param offset (int): where the parameter is used.
        @param name (str): the parameter.
        @param local (bool): whether a parameter a function declares itself counts, not only one it bounds.
        @return (_Sym | None): the trait, or None when no bound or several bounds name one.
        """
        scope: _Scope | None = self._scope_at(f, offset)
        while scope is not None:
            held = [b for kind, b in scope.names.get(name, []) if kind == "bound"]
            own = scope.decl is not None and scope.decl.kind in FUNC_KINDS and any(not b.value for b in held)
            if own and not local:
                return None
            if held:
                found = [self._type(f, b.span.start, b.value[5:]) for b in held if b.value]
                traits = list(dict.fromkeys(t[0] for t in found if t is not None and t[0].kind == "interface"))
                return traits[0] if len(traits) == 1 else None
            scope = scope.parent
        return None

    def _generic(self, f: _File, offset: int, cls: _Sym, name: str) -> tuple[str, Any] | None:
        """What a field typed by one of its struct's generic parameters holds where it is used: the trait that names
        the parameter's bound there.

        @param f (_File): the file the field is used in.
        @param offset (int): where it is used.
        @param cls (_Sym): the struct.
        @param name (str): the field.
        @return (tuple[str, Any] | None): ("obj", trait), or None.
        """
        held = cls.fields.get(name, [])
        param = held[0][1].value[5:] if len(held) == 1 and held[0][1].value.startswith("type:") else ""
        if not _IDENT.match(param) or self._type(held[0][0], held[0][1].span.start, param) is not None:
            return None
        bound = self._bound(f, offset, param, False)
        return ("obj", bound) if bound is not None else None

    def _path(self, f: _File, offset: int, segs: list[str], types: bool = False) -> tuple[tuple[str, Any], str] | None:
        """Resolve a qualified name whose head is bound in scope or is a module name.

        @param f (_File): the file.
        @param offset (int): where it is written.
        @param segs (list[str]): the segments.
        @param types (bool): skip variables for the head.
        @return (tuple[tuple[str, Any], str] | None): what it names and how, or None.
        """
        if not segs:
            return None
        found = self._lookup(f, offset, segs[0], types)
        current: tuple[str, Any] | None = (found[0], found[1]) if found is not None and found[0] != "var" else None
        how = found[2] if found is not None else "import"
        rest = segs[1:]
        if current is None and f.m and (len(segs) > 1 or segs[0] in f.m.get("anchors", {}) or f.r.get("traits")):
            for k in range(max(len(segs) - 1, 1), 0, -1):
                current = self._module(f, f.m.get("separator", "/").join(segs[:k]))
                if current is not None:
                    rest = segs[k:]
                    break
        for seg in rest:
            current = self._step(current, seg, types, f) if current is not None else None
        return (current, how) if current is not None else None

    def _step(
        self, current: tuple[str, Any], seg: str, types: bool = False, f: _File | None = None, args: int = -1
    ) -> tuple[str, Any] | None:
        """Follow one segment of a qualified name from a module, a namespace, or a type.

        @param current (tuple[str, Any]): ("sym", declaration) or ("mod", module).
        @param seg (str): the segment.
        @param types (bool): whether the name is in a type position.
        @param f (_File | None): the file the name is written in, whose includes an open namespace is searched through.
        @param args (int): the argument count when the segment is called, -1 otherwise.
        @return (tuple[str, Any] | None): what it names, or None.
        """
        if current[0] == "mod":
            return self._member(current, seg, types)
        if current[0] != "sym":
            return None
        sym = current[1]
        if sym.kind in TYPE_KINDS:
            found = self._find(sym, seg, args=args)
            return ("sym", found) if found is not None else None
        if sym.kind == "namespace" and sym.file.r.get("lexical_members"):
            found = self._find(sym, seg)
            return ("sym", found) if found is not None else None
        if sym.kind == "namespace" and sym.file.r.get("namespaces"):
            found = self._space(f or sym.file, _dotted(sym.decl.qualified) + "." + seg)
            return ("sym", found) if found is not None else None
        for child in sym.file.syms:
            if child.parent is sym and child.name == seg:
                return "sym", child
        held = [k for k, v in sym.file.m.get("anchors", {}).items() if v == "module"]
        if sym.kind == "namespace" and held and sym.parent is None:
            return self._member(
                self._module(sym.file, held[0] + sym.file.m.get("separator", "/") + sym.name), seg, types
            )
        return None

    def _bases(self, cls: _Sym) -> list[tuple[_Sym, _File, Binding, str]]:
        """Resolve the bases a type names.

        @param cls (_Sym): the type.
        @return (list[tuple[_Sym, _File, Binding, str]]): each base, the file and binding that name it, and how it
            was found.
        """
        key = ("bases", cls.id)
        if key in self.cache:
            return self.cache[key]
        if key in self.active:
            return []
        self.active.add(key)
        out: list[tuple[_Sym, _File, Binding, str]] = []
        for f, b in cls.bases:
            if b.kind == "mixin":
                found = self._mixin(f, b)
            else:
                found = self._factory(cls, f, b) if b.value.startswith("call:") else self._type(f, b.span.start, b.name)
            if found is not None and b.kind == "base":
                raw = f.model.source.text[b.span.start : b.span.end]
                found = (self._twin(found[0], _type_args(raw, re.split(r"::|\.|\\", b.name)[-1])), found[1])
            if found is not None and found[0] is not cls and all(found[0] is not o[0] for o in out):
                out.append((found[0], f, b, found[1]))
        self.active.discard(key)
        self.cache[key] = out[::-1] if cls.file.r.get("linearized") else out
        return self.cache[key]

    def _twin(self, sym: _Sym, count: int) -> _Sym:
        """The declaration of a type's name that takes a number of type parameters, for a generic and a plain type
        declared under one name.

        @param sym (_Sym): the type a name resolved to.
        @param count (int): the number of type arguments written with the name.
        @return (_Sym): the declaration of the same name and scope with that many type parameters, else the type.
        """
        if _type_args(sym.decl.signature, sym.name) == count:
            return sym
        for other in sym.file.syms:
            twin = other.name == sym.name and other.parent is sym.parent and other.kind in TYPE_KINDS
            if twin and _type_args(other.decl.signature, other.name) == count:
                return other
        return sym

    def _mixin(self, f: _File, b: Binding) -> tuple[_Sym, str] | None:
        """Resolve a mixin a type uses, such as a PHP trait or a Ruby module, to its declaration.

        @param f (_File): the file the mixin is named in.
        @param b (Binding): the mixin binding, whose name is the type or module.
        @return (tuple[_Sym, str] | None): the mixin and how it was found, or None.
        """
        found = self._type(f, b.span.start, b.name)
        if found is None:
            path = self._path(f, b.span.start, self._segments(f, b.name), types=True)
            sym = path[0][1] if path is not None and path[0][0] == "sym" else None
            found = (sym, path[1]) if sym is not None and sym.kind == "namespace" and path is not None else None
        return found

    def _factory(self, cls: _Sym, f: _File, b: Binding) -> tuple[_Sym, str] | None:
        """Resolve a base written as a factory call to the class it returns or the argument its class extends.

        @param cls (_Sym): the type that names the base.
        @param f (_File): the file the base is written in.
        @param b (Binding): the base, whose value is "call:<callee>" and whose name lists the plain-name arguments.
        @return (tuple[_Sym, str] | None): the base class and how the factory was found, or None.
        """
        target = self._resolve(f, b.span.start, b.value[5:])
        fn = target[0] if target is not None and target[0].kind in FUNC_KINDS else None
        if fn is None or fn.returns.startswith("class:"):
            found = self._type(fn.file, fn.decl.span.start, fn.returns[6:]) if fn is not None else None
            return (found[0], target[1]) if found is not None and target is not None else None
        made = fn.results[0] if len(fn.results) == 1 and fn.results[0].value.startswith("extends:") else None
        names = [p[0] for p in _params(fn.sigs[0].value)] if made is not None and fn.sigs else []
        args = b.name.split(",")
        at = names.index(made.value[8:]) if made is not None and made.value[8:] in names else len(args)
        found = self._type(f, b.span.start, args[at]) if at < len(args) and args[at] else None
        if found is None or made is None or target is None:
            return None
        for sym in fn.file.syms:
            if sym.parent is fn and sym.kind == "method" and made.span.start <= sym.decl.span.start < made.span.end:
                cls.mixed[sym.name] = sym
        return found[0], target[1]

    def _supers(self, cls: _Sym) -> list[_Sym]:
        """List the bases a super call in a type reaches: every base for an interface, else its non-interface bases.

        @param cls (_Sym): the type.
        @return (list[_Sym]): the bases, in the order the type names them.
        """
        return [b[0] for b in self._bases(cls) if cls.kind == "interface" or b[0].kind != "interface"]

    def _fitting(self, current: _Sym, name: str, args: int) -> tuple[list[_Sym], list[_Sym]]:
        """List the overloads of one type a call with a number of arguments can reach.

        @param current (_Sym): the type.
        @param name (str): the member name.
        @param args (int): the argument count, or -1 when it is not known.
        @return (tuple[list[_Sym], list[_Sym]]): the overloads that accept the count, in declaration order, and every
            overload of the name the type declares.
        """
        member = current.members.get(name) or current.mixed.get(name)
        if member is None or args < 0 or not current.file.r.get("overloads"):
            return ([member], [member]) if member is not None else ([], [])
        group = current.overloads.get(name, [member])
        return [s for s in group if self._accepts(s, args)], group

    def _rival(self, pending: list[_Sym], seen: list[_Sym], name: str, args: int, fits: list[_Sym]) -> bool:
        """Whether the nearest type declares more than one overload the argument count fits, or a farther type declares
        one with other parameter types, so the count alone cannot tell which one a call reaches.

        @param pending (list[_Sym]): the types still to visit.
        @param seen (list[_Sym]): the types visited.
        @param name (str): the member name.
        @param args (int): the argument count.
        @param fits (list[_Sym]): the overloads the nearest type declares that fit the count.
        @return (bool): True when the call is ambiguous.
        """
        if args < 0 or not fits[0].file.r.get("overloads"):
            return False
        mine = {_param_types(s) for s in fits}
        if len(mine) > 1:
            return True
        pending, seen = list(pending), list(seen)
        while pending and len(seen) < 64:
            current = pending.pop(0)
            if current in seen:
                continue
            seen.append(current)
            if any(_param_types(s) not in mine for s in self._fitting(current, name, args)[0]):
                return True
            pending.extend([*(base[0] for base in self._bases(current)), *self._reopened(current)])
        return False

    def _accepts(self, sym: _Sym, args: int) -> bool:
        """Whether a declaration's first parameter list accepts a number of arguments, when both are known.

        @param sym (_Sym): the function, method, or class.
        @param args (int): the argument count, -1 when it is not known.
        @return (bool): False only when the declaration's parameters are known and do not accept the count.
        """
        if args < 0 or not sym.sigs or not sym.file.r.get("overloads"):
            return True
        low, high = _counts(sym.sigs[0].value)
        return low <= args <= high

    def _find(self, cls: _Sym, name: str, static: bool | None = None, args: int = -1) -> _Sym | None:
        """Find a member of a type, through its bases when it does not declare it, nearest first.

        @param cls (_Sym): the type.
        @param name (str): the member name.
        @param static (bool | None): keep only static members when True, only instance members when False, either when
            None.
        @param args (int): the argument count of a call, which picks among overloads; -1 when it is not known.
        @return (_Sym | None): the member, the nearest type's only declaration of the name when no overload accepts
            the count, or None.
        """
        seen: list[_Sym] = []
        pending = [cls]
        nearest: list[_Sym] = []
        while pending and len(seen) < 64:
            current = pending.pop(0)
            if current in seen:
                continue
            seen.append(current)
            bases = self._bases(current)
            if name in current.clashes:
                return None
            fits, group = self._fitting(current, name, args)
            fits = [s for s in fits if static is None or s.decl.signature.startswith("static ") == static]
            pending.extend([*(base[0] for base in bases), *self._lent(current)])
            if fits:
                return None if self._rival(pending, seen, name, args, fits) else fits[0]
            nearest = nearest or group
        return nearest[0] if len(nearest) == 1 and static is None else None

    def _method(self, cls: _Sym, name: str, args: int = -1) -> _Sym | None:
        """Find what calling an instance's member runs: the nearest method, or the function the nearest attribute holds.

        @param cls (_Sym): the instance's class.
        @param name (str): the member name.
        @param args (int): the argument count of the call, which picks among overloads; -1 when it is not known.
        @return (_Sym | None): the member or function, or None when the attribute holds no one function.
        """
        seen: list[_Sym] = []
        pending = [cls]
        nearest: list[_Sym] = []
        while pending and len(seen) < 64:
            current = pending.pop(0)
            if current in seen:
                continue
            seen.append(current)
            bases = self._bases(current)
            if name in current.clashes:
                return None
            fits, group = self._fitting(current, name, args)
            if fits:
                later = [*pending, *(base[0] for base in bases), *self._lent(current)]
                return None if self._rival(later, seen, name, args, fits) else fits[0]
            if group:
                nearest = nearest or group
                pending.extend([*(base[0] for base in bases), *self._lent(current)])
                continue
            under = self._defined(current)
            held = current.fields.get(name) or (under.fields.get(name) if under is not None else None)
            if held:
                key = ("method", current.id, name)
                if key in self.active:
                    return None
                self.active.add(key)
                outcomes = [self._eval(f, b.span.start, b.value, 1) for f, b in held]
                self.active.discard(key)
                found = self._declared([b for _, b in held], outcomes) or self._agree(outcomes)
                return found[1] if found is not None and found[0] == "sym" and found[1].kind in FUNC_KINDS else None
            pending.extend([*(base[0] for base in bases), *self._lent(current)])
        return nearest[0] if len(nearest) == 1 else None

    def _clashed(self, cls: _Sym, name: str) -> bool:
        """Whether a type or one of its bases defines a member name in more than one file, so a call is ambiguous.

        @param cls (_Sym): the type.
        @param name (str): the member name.
        @return (bool): True when the name is ambiguous on the type.
        """
        seen: list[_Sym] = []
        pending = [cls]
        while pending and len(seen) < 64:
            current = pending.pop(0)
            if current in seen:
                continue
            seen.append(current)
            if name in current.clashes:
                return True
            pending.extend(base[0] for base in self._bases(current))
        return False

    def _assigned(self, cls: _Sym, name: str) -> bool:
        """Whether a type or one of its bases assigns the attribute, overriding a declared table access.

        @param cls (_Sym): the type.
        @param name (str): the attribute name.
        @return (bool): whether the attribute is assigned on the type or a base.
        """
        seen: list[_Sym] = []
        pending = [cls]
        while pending and len(seen) < 64:
            current = pending.pop(0)
            if current in seen:
                continue
            seen.append(current)
            if name in current.fields:
                return True
            pending.extend(base[0] for base in self._bases(current))
        return False

    def _field(self, cls: _Sym, name: str, depth: int) -> tuple[str, Any] | None:
        """The type an attribute of a class holds, through its bases.

        @param cls (_Sym): the class.
        @param name (str): the attribute.
        @param depth (int): the type-flow depth so far.
        @return (tuple[str, Any] | None): ("obj", class) or ("elems", class), or None.
        """
        seen: list[_Sym] = []
        pending = [cls]
        while pending and len(seen) < 64:
            current = pending.pop(0)
            if current in seen:
                continue
            seen.append(current)
            held = current.fields.get(name, [])
            getter = current.members.get(name)
            outcomes = [
                self._eval(f, b.span.start, b.value, depth + 1)
                if b.value or getter is None or getter.kind not in FUNC_KINDS
                else self._returns(getter, depth + 1)
                for f, b in held
            ]
            found = self._declared([b for _, b in held], outcomes) or self._agree(outcomes)
            if held:
                return found if found is not None and found[0] in ("obj", "elems") else None
            pending.extend(base[0] for base in self._bases(current))
            if current.file.r.get("structural"):
                under = self._defined(current)
                pending.extend([*self._reopened(current), *([under] if under is not None else [])])
        return None

    def _declared(self, held: list[Binding], outcomes: list[tuple[str, Any] | None]) -> tuple[str, Any] | None:
        """The one type the annotated bindings of a variable or attribute agree on, which every assignment keeps.

        @param held (list[Binding]): its bindings.
        @param outcomes (list[tuple[str, Any] | None]): what each binding holds.
        @return (tuple[str, Any] | None): the shared type, or None.
        """
        typed = zip(held, outcomes, strict=True)
        return self._agree([outcome for b, outcome in typed if b.value.startswith(("type:", "elems:"))])

    def _agree(self, outcomes: list[tuple[str, Any] | None]) -> tuple[str, Any] | None:
        """The one value a set of bindings agrees on, ignoring those that resolve to nothing.

        @param outcomes (list[tuple[str, Any] | None]): what each binding holds.
        @return (tuple[str, Any] | None): the shared value, or None when there is none or they disagree.
        """
        found: list[tuple[str, Any]] = []
        for outcome in outcomes:
            if outcome is not None and outcome not in found:
                found.append(outcome)
        return found[0] if len(found) == 1 else None

    def _var(self, f: _File, held: list[Binding], depth: int) -> tuple[str, Any] | None:
        """What a variable holds: the one value all of its bindings in the scope that binds it agree on.

        @param f (_File): the file.
        @param held (list[Binding]): its bindings.
        @param depth (int): the type-flow depth so far.
        @return (tuple[str, Any] | None): ("obj", class), ("elems", class), ("sym", declaration), or ("mod", module).
        """
        key = ("var", f.sid, held[0].span.start)
        cached, value = self._hit(key, depth)
        if cached:
            return value
        self.deep = self.deep or depth > _DEPTH
        if key in self.active or depth > _DEPTH:
            return None
        outer = self._begin(key)
        outcomes = []
        for b in held:
            found = self._eval(f, b.span.start, b.value, depth + 1)
            if b.kind == "loop":
                found = ("obj", found[1]) if found is not None and found[0] == "elems" else None
            elif b.kind == "enter":
                method = self._find(found[1], "__enter__") if found is not None and found[0] == "obj" else None
                found = self._returns(method, depth + 1) if method is not None else None
            outcomes.append(found)
        declared = self._declared(held, outcomes)
        result = declared or self._agree(outcomes)
        if (
            declared is None
            and result is not None
            and (result[0] == "sym" or any(b.kind == "write" or not b.value for b in held))
        ):
            known = {b.span.start for b, outcome in zip(held, outcomes, strict=True) if outcome is not None}
            if any(
                outcome is None and b.span.start not in known and b.value != "copy:" + b.name
                for b, outcome in zip(held, outcomes, strict=True)
            ):
                result = None
        return self._finish(key, outer, depth, result)

    def _narrowed(self, f: _File, offset: int, name: str, held: list[Binding]) -> tuple[str, Any] | None:
        """Find the class an isinstance or instanceof check narrows a variable to at a use it guards.

        @param f (_File): the file.
        @param offset (int): where the variable is used.
        @param name (str): the variable.
        @param held (list[Binding]): the bindings the use resolves to.
        @return (tuple[str, Any] | None): ("obj", class), or None when no check narrows it there.
        """
        guards = [b for b in f.narrows if b.name == name and b.span.start <= offset < b.span.end]
        if not guards:
            return None
        guard = max(guards, key=lambda b: b.span.start)
        at = guard.span.start - 1
        found = self._lookup(f, at, name)
        if found is None or found[0] != "var" or found[1][1][0] is not held[0]:
            return None
        if any(guard.span.start <= b.span.start < guard.span.end for b in held):
            return None
        scope: _Scope | None = self._scope_at(f, offset)
        outer = self._scope_at(f, at)
        while scope is not outer:
            if scope is None or not f.model.source.text.startswith("{", scope.start):
                return None
            scope = scope.parent
        cls = self._type(f, at, guard.value[5:])
        return ("obj", cls[0]) if cls is not None and cls[0].kind == "class" else None

    def _eval(self, f: _File, offset: int, desc: str, depth: int) -> tuple[str, Any] | None:
        """Evaluate a value descriptor written at an offset to what it holds.

        @param f (_File): the file.
        @param offset (int): where it is written.
        @param desc (str): "type:", "elems:", "class:", "call:", "copy:", "path:", "part:", or "arg:" with its text.
        @param depth (int): the type-flow depth so far.
        @return (tuple[str, Any] | None): ("obj", class), ("elems", class), ("sym", declaration), ("mod", module),
            or None.
        """
        if depth > _DEPTH or not desc:
            self.deep = self.deep or bool(desc)
            return None
        kind, _, text = desc.partition(":")
        if kind in ("type", "elems", "class"):
            found = self._type(f, offset, text)
            return ({"type": "obj", "elems": "elems", "class": "type"}[kind], found[0]) if found is not None else None
        if kind == "part":
            key, _, source = text.partition(":")
            return self._part(self._eval(f, offset, source, depth + 1), key, depth + 1)
        if kind == "arg":
            index, count, position, at, callee = text.split(":", 4)
            return self._contextual(f, int(at), callee, (int(index), int(count), int(position)))
        if kind == "call":
            target = self._resolve(f, offset, text, depth + 1, f.arities.get((offset, text), -1))
            if target is None:
                return self._overloaded(f, offset, text, depth + 1) if f.r.get("traits") else None
            if target[0].kind in TYPE_KINDS:
                return "obj", target[0]
            return self._returns(target[0], depth + 1) if target[0].kind in FUNC_KINDS else None
        if kind == "copy" and text in f.selfs:
            cls = self._class_at(f, offset)
            return ("obj", cls) if cls is not None else None
        segs = self._segments(f, text) if kind in ("copy", "path") else []
        if not segs:
            return None
        if kind == "copy":
            found = self._lookup(f, offset, segs[0])
            if found is None:
                return None
            if found[0] != "var":
                return found[0], found[1]
            return self._narrowed(f, offset, segs[0], found[1][1]) or self._var(*found[1], depth + 1)
        receiver = self._receiver(f, offset, segs[:-1], depth + 1)
        if receiver is not None and receiver[0] == "obj":
            if self._assigned(receiver[1], segs[-1]):
                return self._field(receiver[1], segs[-1], depth + 1)
            found = self._find(receiver[1], segs[-1])
            return ("sym", found) if found is not None else None
        if receiver is not None and receiver[0] == "type":
            if f.r.get("static"):
                found = self._find(receiver[1], segs[-1], static=True)
                return ("sym", found) if found is not None else None
            if self._assigned(receiver[1], segs[-1]):
                return None
            receiver = ("sym", receiver[1])
        return self._step(receiver, segs[-1], False, f) if receiver is not None else None

    def _overloaded(self, f: _File, offset: int, callee: str, depth: int) -> tuple[str, Any] | None:
        """What a call returns when its member is defined in several files, such as one trait method per impl: the one
        type all of the definitions return.

        @param f (_File): the file.
        @param offset (int): where the call is.
        @param callee (str): the callee as written.
        @param depth (int): the type-flow depth so far.
        @return (tuple[str, Any] | None): ("obj", class) or another value every definition returns, or None.
        """
        segs = self._segments(f, callee)
        receiver = self._receiver(f, offset, segs[:-1], depth) if len(segs) > 1 else None
        seen: list[_Sym] = []
        pending = [receiver[1]] if receiver is not None and receiver[0] in ("obj", "type") else []
        while pending and len(seen) < 64:
            current = pending.pop(0)
            if current in seen:
                continue
            seen.append(current)
            if segs[-1] in current.clashes:
                outcomes = [self._returns(sym, depth) for sym in current.clashes[segs[-1]]]
                return self._agree(outcomes) if None not in outcomes else None
            if segs[-1] in current.members:
                return None
            pending.extend(base[0] for base in self._bases(current))
        return None

    def _part(self, source: tuple[str, Any] | None, key: str, depth: int) -> tuple[str, Any] | None:
        """Find what one property or position of a value holds, through a spelled-out type or a class attribute.

        @param source (tuple[str, Any] | None): the value.
        @param key (str): the property name, or the position as digits.
        @param depth (int): the type-flow depth so far.
        @return (tuple[str, Any] | None): ("obj", class) or ("elems", class), or None.
        """
        if source is None or source[0] not in ("obj", "elems", "shape"):
            return None
        kind, sym = source
        if kind == "elems":
            return ("obj", sym) if key.isdigit() else None
        if key in sym.shape:
            found = self._eval(sym.file, sym.decl.span.start, sym.shape[key], depth)
            return found if found is not None and found[0] in ("obj", "elems") else None
        return self._field(sym, key, depth) if kind == "obj" and not key.isdigit() else None

    def _signatures(self, f: _File, at: int, callee: str) -> list[tuple[_File, int, str, str]]:
        """List the parameter lists a call reaches: each overload it names, or its attribute's call signatures.

        @param f (_File): the file.
        @param at (int): where the call is.
        @param callee (str): the callee as written.
        @return (list[tuple[_File, int, str, str]]): (file, offset, parameter list, type parameter list) for each.
        """
        target = self._resolve(f, at, callee)
        sym = target[0] if target is not None else None
        if sym is not None and sym.kind in TYPE_KINDS:
            sym = self._find(sym, "__init__") or self._find(sym, "constructor")
        if sym is None:
            held = self._eval(f, at, "path:" + callee, 0) if len(self._segments(f, callee)) > 1 else None
            sym = held[1] if held is not None and held[0] == "obj" and held[1].kind == "interface" else None
            return [(sym.file, b.span.start, b.value, b.name) for b in sym.sigs] if sym is not None else []
        group = [s for s in sym.file.syms if s.name == sym.name and s.parent is sym.parent and s.kind == sym.kind]
        return [(s.file, b.span.start, b.value, b.name) for s in group if s.kind in FUNC_KINDS for b in s.sigs]

    def _contextual(self, f: _File, at: int, callee: str, slot: tuple[int, int, int]) -> tuple[str, Any] | None:
        """Type a callback's parameter by the function type every fitting overload of the callee declares for it.

        @param f (_File): the file.
        @param at (int): where the call is.
        @param callee (str): the callee as written.
        @param slot (tuple[int, int, int]): the callback's argument index, the argument count, and the parameter index.
        @return (tuple[str, Any] | None): ("obj", class), or None.
        """
        index, count, position = slot
        outcomes = []
        for owner, offset, listed, generics in self._signatures(f, at, callee):
            params = _params(listed)
            params = params[1:] if params and params[0][0] in owner.selfs else params
            params = params[: next((i + 1 for i, p in enumerate(params) if p[2] == "..."), len(params))]
            rest = params[-1][1] if params and params[-1][2] == "..." else None
            fixed = params[:-1] if rest is not None else params
            kind = fixed[index][1] if index < len(fixed) else rest[:-2] if rest and rest.endswith("[]") else ""
            if kind and len([p for p in fixed if p[2] == ""]) <= count and (count <= len(fixed) or rest is not None):
                names = dict.fromkeys(p[0] for p in _params(generics, " extends "))
                found = self._hook(owner, offset, kind, position, names, 0)
                outcomes.append(("obj", found) if found is not None else None)
        return self._agree(outcomes) if outcomes and None not in outcomes else None

    def _hook(self, f: _File, offset: int, kind: str, position: int, names: dict[str, Any], depth: int) -> _Sym | None:
        """Find the class a function type gives one of its parameters, through unions and type aliases.

        @param f (_File): the file the type is written in.
        @param offset (int): where it is written.
        @param kind (str): the type as written.
        @param position (int): the parameter index, or -1 for the class the type itself names.
        @param names (dict[str, Any]): the type parameters in scope, each mapped to (text, file, offset, names) for
            the argument or default it stands for, or None when that is not known.
        @param depth (int): the type-flow depth so far.
        @return (_Sym | None): the class, or None when the type gives the parameter no one known class.
        """
        if position < 0:
            desc = clean_type(kind)
            name = desc[5:] if desc.startswith("type:") and depth <= _DEPTH else ""
            mapped = names.get(name)
            if name in names or not name:
                return self._hook(mapped[1], mapped[2], mapped[0], -1, mapped[3], depth + 1) if mapped else None
            found = self._type(f, offset, name)
            return found[0] if found is not None else None
        t = kind.strip()
        while t.startswith("(") and _close(t.replace("=>", _ARROW), 0) == len(t) - 1:
            t = t[1:-1].strip()
        params = _signature(t)
        if depth > _DEPTH or params is not None:
            held = params[position] if params and position < len(params) and params[position][2] != "..." else None
            return self._hook(f, offset, held[1], -1, names, depth + 1) if held is not None else None
        parts = [p.replace(_ARROW, "=>") for p in _split_top(t.replace("=>", _ARROW), "|") if p not in _NULLS]
        if len(parts) != 1 or parts[0] != t:
            outcomes = [self._hook(f, offset, p, position, names, depth + 1) for p in parts]
            return outcomes[0] if outcomes and None not in outcomes and len(set(outcomes)) == 1 else None
        found = _REFERENCE.match(t)
        mapped = names.get(found.group(1)) if found is not None else None
        if found is None or found.group(1) in names:
            return self._hook(mapped[1], mapped[2], mapped[0], position, mapped[3], depth + 1) if mapped else None
        path = self._path(f, offset, found.group(1).split("."), types=True)
        sym = path[0][1] if path is not None and path[0][0] == "sym" else None
        if sym is None or sym.alias is None:
            return None
        given = _split_top(found.group(2), ",") if found.group(2) else []
        inner: dict[str, Any] = {}
        for i, (name, _, _, default) in enumerate(_params(sym.alias.name, " extends ")):
            inner[name] = (given[i], f, offset, names) if i < len(given) else None
            if i >= len(given) and default:
                inner[name] = (default, sym.file, sym.alias.span.start, inner)
        return self._hook(sym.file, sym.alias.span.start, sym.alias.value, position, inner, depth + 1)

    def _returns(self, sym: _Sym, depth: int) -> tuple[str, Any] | None:
        """What a function returns: its declared return type, or the one type its return statements agree on.

        @param sym (_Sym): the function.
        @param depth (int): the type-flow depth so far.
        @return (tuple[str, Any] | None): ("obj", class), ("elems", class), ("type", class), or ("shape", function)
            for an object or tuple type it spells out, or None.
        """
        key = ("returns", sym.id)
        cached, value = self._hit(key, depth)
        if cached:
            return value
        self.deep = self.deep or depth > _DEPTH
        if key in self.active or depth > _DEPTH:
            return None
        outer = self._begin(key)
        f = sym.file
        if sym.returns:
            result = self._eval(f, sym.decl.span.start, sym.returns, depth + 1)
        elif sym.shape:
            result = ("shape", sym)
        else:
            result = self._agree([self._eval(f, b.span.start, b.value, depth + 1) for b in sym.results])
        result = result if result is not None and result[0] in ("obj", "elems", "type", "shape") else None
        return self._finish(key, outer, depth, result)

    def _segments(self, f: _File, text: str) -> list[str]:
        """Split a callee or a path into names, reading a field prefix such as Ruby's @ as self.

        @param f (_File): the file.
        @param text (str): the text.
        @return (list[str]): the segments, or [] when one of them is not a plain name.
        """
        segs = [s for s in f.split.split(_SPACES.sub("", text)) if s]
        prefix = f.r.get("field_prefix")
        if prefix and segs and segs[0].startswith(prefix) and f.selfs:
            segs = [f.selfs[0], segs[0][len(prefix) :], *segs[1:]]
        marks = f.r.get("suffixes", "")
        return segs if all(_IDENT.match(s[:-1] if s[-1] in marks else s) for s in segs) else []

    def _receiver(
        self, f: _File, offset: int, segs: list[str], depth: int, types: bool = False
    ) -> tuple[str, Any] | None:
        """Evaluate the receiver of a member access: everything before its last segment.

        @param f (_File): the file.
        @param offset (int): where it is written.
        @param segs (list[str]): the receiver segments.
        @param depth (int): the type-flow depth so far.
        @param types (bool): skip variables for the head, for a path whose head names a type or module.
        @return (tuple[str, Any] | None): ("obj", class), ("type", class), ("super", class), ("sym", namespace), or
            ("mod", module).
        """
        head = segs[0]
        current: tuple[str, Any] | None
        cls = self._class_at(f, offset) if head in f.selfs or head in f.supers else None
        if cls is not None:
            current = ("super" if head in f.supers else "type" if head == "Self" else "obj", cls)
        else:
            found = self._lookup(f, offset, head, types)
            called = found is not None and found[0] == "sym" and found[1].kind in FUNC_KINDS
            owner = self._class_at(f, offset) if (found is None or called) and f.r.get("implicit_fields") else None
            if owner is not None and self._assigned(owner, head):
                found = ("obj", owner, "member")
                segs = [f.selfs[0], *segs]
            bound = self._bound(f, offset, head) if found is None and f.r.get("traits") else None
            found = ("sym", bound, "scope") if bound is not None else found
            if found is None and f.m:
                path = self._path(f, offset, segs)
                found = (path[0][0], path[0][1], path[1]) if path is not None else None
                segs = segs[:1]
            if found is None:
                return None
            if found[0] == "var":
                current = self._narrowed(f, offset, head, found[1][1]) or self._var(*found[1], depth + 1)
            else:
                current = (found[0], found[1])
        for seg in segs[1:]:
            if current is None or current[0] not in ("obj", "mod", "sym"):
                return None
            if current[0] == "obj":
                found = self._part(current, seg, depth + 1)
                current = found or (self._generic(f, offset, current[1], seg) if f.r.get("traits") else None)
                continue
            current = self._step(current, seg, False, f)
            if current is not None and current[0] == "var":
                current = self._var(*current[1], depth + 1)
        if current is not None and current[0] == "sym" and current[1].kind in TYPE_KINDS:
            return "type", current[1]
        return current if current is not None and current[0] not in ("elems", "shape") else None

    def _chain(self, f: _File, offset: int, callee: str, depth: int, args: int = -1) -> tuple[_Sym, str] | None:
        """Resolve a callee whose receiver is another call's result, such as make().render.

        @param f (_File): the file.
        @param offset (int): where the call is.
        @param callee (str): the callee as written, with a ")" before its last segments.
        @param depth (int): the type-flow depth so far.
        @param args (int): the argument count of the call, -1 when it is not known.
        @return (tuple[_Sym, str] | None): the member and "member", or None.
        """
        text = _SPACES.sub("", re.sub(r"(?a)^new\s+", "", callee.strip()))
        close = text.rfind(")")
        found = re.match(r"(?a)^(?:\?\.|\.|->|::)(.+)$", text[close + 1 :])
        if not found or "(" in found.group(1):
            return None
        level, start = 0, -1
        for i in range(close, -1, -1):
            level += {")": 1, "(": -1}.get(text[i], 0)
            if level == 0:
                start = i
                break
        inner = re.sub(r"(?a)<[^()]*>$", "", text[:start].removesuffix("?.")) if start > 0 else ""
        segs = self._segments(f, found.group(1))
        if not inner or not segs:
            return None
        if inner in f.supers or inner == "super":
            cls = self._class_at(f, offset)
            receiver: tuple[str, Any] | None = ("super", cls) if cls is not None else None
        else:
            receiver = self._eval(f, offset, "call:" + inner, depth + 1)
        for seg in segs[:-1]:
            receiver = self._field(receiver[1], seg, depth + 1) if receiver and receiver[0] == "obj" else None
        return self._final(f, receiver, segs[-1], "member", args) or self._extension(
            f, offset, receiver, segs[-1], args, receiver is None or receiver[0] == "obj"
        )

    def _asserted(self, f: _File, offset: int, callee: str, depth: int, args: int) -> tuple[_Sym, str] | None:
        """Resolve a member of a receiver that a type assertion gives a type, such as (value as Box).render.

        @param f (_File): the file.
        @param offset (int): where the call is.
        @param callee (str): the asserted type, the members after it, and the callee without wrappers, each after "|".
        @param depth (int): the type-flow depth so far.
        @param args (int): the argument count of the call, -1 when it is not known.
        @return (tuple[_Sym, str] | None): the member of the asserted type, or when that type is not in the roots, what
            the callee without wrappers reaches.
        """
        _, named, members, plain = callee.split("|", 3)
        receiver = self._eval(f, offset, named, depth + 1)
        if receiver is None:
            return self._resolve(f, offset, plain, depth + 1, args) if plain else None
        segs = self._segments(f, members)
        for seg in segs[:-1]:
            receiver = self._field(receiver[1], seg, depth + 1) if receiver and receiver[0] == "obj" else None
        return self._final(f, receiver, segs[-1], "member", args) if segs else None

    def _extension(
        self,
        f: _File,
        offset: int,
        receiver: tuple[str, Any] | None,
        name: str,
        args: int,
        valued: bool,
        hint: str = "",
    ) -> tuple[_Sym, str] | None:
        """Find the extension function a call on a value reaches: the one the file sees under the name whose receiver
        type is the value's class or one of its bases, or names the value's declared type outside the roots, or when
        nothing is known of the value's type and no type declares a member of the name, the only one.

        @param f (_File): the file.
        @param offset (int): where the call is.
        @param receiver (tuple[str, Any] | None): the evaluated receiver, None when its type is not known.
        @param name (str): the member name.
        @param args (int): the argument count, -1 when it is not known.
        @param valued (bool): whether the receiver is a value rather than a type, module, or unknown name.
        @param hint (str): the type the value is declared with when that type is outside the roots, else "".
        @return (tuple[_Sym, str] | None): the extension and "import", or None.
        """
        if not f.r.get("extensions") or not valued:
            return None
        lang = f.model.source.language
        spaces = list(self._visible(f, offset))
        scope: _Scope | None = self._scope_at(f, offset)
        while scope is not None:
            spaces += [b.value for b in scope.stars]
            scope = scope.parent
        spaces += [b.value for _, b in self.globals.get((f.root, lang), [])]
        found = [sym for space in dict.fromkeys(spaces) for sym in self.extensions.get((lang, space), {}).get(name, [])]
        held = self._lookup(f, offset, name)
        found += [held[1]] if held is not None and held[0] == "sym" and held[1].decl.owner_type else []
        chain: list[_Sym] = []
        pending = [receiver[1]] if receiver is not None else []
        while pending and len(chain) < 64:
            current = pending.pop(0)
            if current not in chain:
                chain.append(current)
                pending.extend(base[0] for base in self._bases(current))
        out: list[_Sym] = []
        for sym in dict.fromkeys(found):
            low, high = _counts(sym.sigs[0].value) if sym.sigs else (0, 1 << 30)
            shift = 0 if sym.decl.owner_type else 1
            if args >= 0 and not low <= args + shift <= high:
                continue
            first = _split_top(sym.sigs[0].value.strip()[1:-1], ",")[0] if sym.sigs else ""
            written = sym.decl.owner_type or clean_type(_param_type(first))
            kind = self._type(sym.file, sym.decl.span.start, written.removeprefix("type:"))
            last = re.split(r"\.", written.removeprefix("type:"))[-1]
            if receiver is None and hint:
                out += [sym] if kind is None and last == re.split(r"\.", hint)[-1] else []
            elif (receiver is None and name not in self._members(lang)) or (kind is not None and kind[0] in chain):
                out.append(sym)
        return (out[0], "import") if len(out) == 1 else None

    def _members(self, lang: str) -> set[str]:
        """The names a language's types declare as members, which a call on a value of unknown type could reach.

        @param lang (str): the language id.
        @return (set[str]): the member names.
        """
        key = ("members", lang)
        if key not in self.cache:
            self.cache[key] = {
                sym.name
                for f in self.files
                if f.model.source.language == lang
                for sym in f.syms
                if sym.parent is not None
                and sym.parent.kind in TYPE_KINDS
                and not (sym.sigs and _extends(sym.sigs[0].value))
            }
        return self.cache[key]

    def _final(
        self, f: _File, receiver: tuple[str, Any] | None, member: str, how: str, args: int = -1
    ) -> tuple[_Sym, str] | None:
        """Find the member a call names on its evaluated receiver.

        @param f (_File): the file.
        @param receiver (tuple[str, Any] | None): the receiver.
        @param member (str): the last segment of the callee.
        @param how (str): how the receiver was bound.
        @param args (int): the argument count of the call, -1 when it is not known.
        @return (tuple[_Sym, str] | None): the target and how it was found, or None.
        """
        if receiver is None:
            return None
        kind, value = receiver
        if kind == "obj":
            found = self._method(value, member, args)
            return (found, "member") if found is not None else None
        if kind == "super":
            for base in self._supers(value):
                hit = self._find(base, member, args=args)
                if hit is not None:
                    return hit, "member"
            return None
        if kind == "type" and member in f.r.get("constructors", []):
            return value, how
        if kind == "type" and f.r.get("static"):
            found = self._find(value, member, static=True, args=args)
            return (found, how) if found is not None else None
        step = self._step(("sym" if kind == "type" else kind, value), member, False, f, args)
        return (step[1], how) if step is not None and step[0] == "sym" else None

    def _resolve(self, f: _File, offset: int, callee: str, depth: int = 0, args: int = -1) -> tuple[_Sym, str] | None:
        """Resolve a callee to the declaration it calls, or refuse when scopes, imports, and types do not determine
        it.

        @param f (_File): the file.
        @param offset (int): where the call is.
        @param callee (str): the callee as written.
        @param depth (int): the type-flow depth so far.
        @param args (int): the argument count of the call, -1 when it is not known.
        @return (tuple[_Sym, str] | None): the target and how it was found ("scope", "import", or "member").
        """
        if depth > _DEPTH:
            self.deep = True
            return None
        if callee.startswith("|"):
            return self._asserted(f, offset, callee, depth, args)
        if ")" in callee:
            return self._chain(f, offset, callee, depth, args)
        mark = f.r.get("absolute")
        if mark and callee.startswith(mark):
            segs = self._segments(f, callee)
            if len(segs) < 2:
                hit = self._space(f, segs[0]) if segs else None
                return (hit, "scope") if hit is not None else None
            found = self._absolute(f, segs[:-1])
            if found is not None and found[1].kind in TYPE_KINDS:
                found = ("type", found[1])
            return self._final(f, found, segs[-1], "scope", args)
        top = self._top_sym(f, callee) if not _IDENT.match(callee) else None
        if top is not None:
            return top, "scope"
        segs = self._segments(f, callee)
        if not segs:
            found = re.match(r"(?a)^[\w$.]+\[[^\[\]]*\]\??\.([A-Za-z_$][\w$]*)$", _SPACES.sub("", callee))
            return self._extension(f, offset, None, found.group(1), args, True) if found else None
        cls = self._class_at(f, offset)
        if len(segs) == 1:
            name = segs[0]
            if cls is not None and name in f.supers:
                bases = self._supers(cls)
                return (bases[0], "member") if bases else None
            if cls is not None and name in f.selfs and f.r.get("private_class_scope"):
                return cls, "member"
            local = self._lookup(f, offset, name) if cls is not None and f.r.get("implicit") else None
            inner = local[1] if local is not None and local[0] == "sym" and local[1].parent is not None else None
            nested = inner is not None and inner.parent.kind in FUNC_KINDS and inner.kind in FUNC_KINDS
            nested = nested and inner.decl.span.start <= offset
            if nested and self._accepts(inner, args):
                return inner, "scope"
            if cls is not None and f.r.get("implicit") and not f.r.get("lexical_members"):
                member = self._find(cls, name, args=args)
                fitted = member is None or self._accepts(member, args)
                outer = None if fitted else self._top_sym(f, name) or self._package(f, name, offset)
                if outer is not None and not outer.decl.owner_type and self._accepts(outer, args):
                    return outer, "scope"
                if member is not None:
                    return member, "member"
                if self._clashed(cls, name):
                    return None
            held = self._decl_at(f, offset) if f.r.get("lexical_members") else None
            while held is not None:
                member = self._find(held, name) if held.kind in TYPE_KINDS or held.kind == "namespace" else None
                if member is not None:
                    return member, "member"
                held = None if held.kind in TYPE_KINDS or held.kind == "namespace" else held.owner or held.parent
            if name in f.r.get("builtins", []):
                return None
            found = self._lookup(f, offset, name)
            if found is not None and found[0] == "var":
                held = self._var(*found[1], depth + 1)
                return (held[1], "scope") if held is not None and held[0] == "sym" else None
            if found is not None and f.r.get("lexical_members") and found[0] == "sym" and found[1].parent is not None:
                return None
            if found is not None and found[0] == "sym" and found[1].home is not None and f.r.get("overloads"):
                group = [v for k, v in found[1].home.names.get(name, []) if k == "sym"]
                fits = [s for s in group if self._accepts(s, args)] or (group if len(group) == 1 else [])
                same = all(
                    s.parent is fits[0].parent
                    and (s.kind in TYPE_KINDS) == (fits[0].kind in TYPE_KINDS)
                    and _param_types(s) == _param_types(fits[0])
                    for s in fits
                )
                return (fits[0], found[2]) if fits and same else None
            return (found[1], found[2]) if found is not None and found[0] == "sym" else None
        head = segs[0]
        how = "member"
        types = bool(f.r.get("traits") and re.match(r"(?a)^\w+\s*::", callee))
        if head not in f.selfs and head not in f.supers:
            found = self._lookup(f, offset, head, types)
            how = "member" if found is not None and found[0] == "var" else found[2] if found is not None else "import"
        receiver = self._receiver(f, offset, segs[:-1], depth + 1, types)
        valued, hint = receiver is not None and receiver[0] == "obj", ""
        if receiver is None and f.r.get("extensions"):
            known = self._lookup(f, offset, head) if head not in f.selfs else ("var", (f, []), "")
            owner = self._class_at(f, offset) if known is None else None
            held = owner.fields.get(head, []) if owner is not None else []
            valued = (known is not None and known[0] == "var") or bool(held)
            written = {b.value for b in (known[1][1] if valued and known is not None else [h[1] for h in held])}
            typed = len(segs) == 2 and len(written) == 1 and min(written).startswith("type:")
            hint = written.pop()[5:] if typed else ""
        return self._final(f, receiver, segs[-1], how, args) or self._extension(
            f, offset, receiver, segs[-1], args, valued, hint
        )

    def _unresolved(self, f: _File, ref: ModuleRef) -> None:
        """Add a notice for an import that names a top-level runtime package of the index but no indexed file.

        @param f (_File): the importing file.
        @param ref (ModuleRef): the import, which resolved to no file.
        @return (None): nothing.
        """
        head = ref.specifier.split(f.m.get("separator", "/"))[0]
        if "packages" not in f.m or head in f.m.get("stdlib", []):
            return
        if ("packages",) not in self.cache:
            dirs = {(o.root, o.dir) for o in self.files if posixpath.basename(o.path) in o.m.get("packages", [])[:1]}
            self.cache[("packages",)] = {
                posixpath.basename(d) for root, d in dirs if d and (root, posixpath.dirname(d)) not in dirs
            }
        if head in self.cache[("packages",)]:
            line = ref.span.line
            message = (
                f"line {line} imports {ref.specifier}, which names the package {head} in the index but no indexed "
                "file; calls through it are not linked"
            )
            f.model.notices.append(CodeNotice(path=f.sid, line=line, code="unresolved_import", message=message))

    def _references(self, f: _File) -> list[ResolvedEdge]:
        """Link the code around each function a file passes or assigns by name to that function with REFERENCES.

        @param f (_File): the file.
        @return (list[ResolvedEdge]): the edges, in document order.
        """
        out: list[ResolvedEdge] = []
        for ref in f.model.references:
            found = self._resolve(f, ref.at, ref.name)
            if found is not None and found[0].kind in FUNC_KINDS:
                holder = self._decl_at(f, ref.at)
                source = holder.id if holder is not None else f.model.id
                out.append(ResolvedEdge(f.sid, source, "REFERENCES", found[0].id, ref.span, ref.excerpt, found[1]))
        return out

    def _requested(self, f: _File, request: Request) -> str:
        """Say how well a client call settles the endpoint it matches, by the weakest thing it leaves open.

        @param f (_File): the file.
        @param request (Request): the client call.
        @return (str): "name" when the client is a parameter, variable, or indexed declaration that only shares the
            library's name, "method" when the method is unknown, "host" when the URL names a host, or "route".
        """
        scope: _Scope | None = self._scope_at(f, request.at)
        while scope is not None and (
            request.client not in scope.names or (scope.decl is not None and scope.decl.kind in TYPE_KINDS)
        ):
            scope = scope.parent
        entries = scope.names[request.client] if request.client and scope is not None else []
        if entries and not any(kind == "import" and self._import(f, b) is None for kind, b in entries):
            return "name"
        return "method" if not request.method else "host" if request.host else "route"

    def _go_package(self, model: FileModel, path: str) -> list[FileModel] | None:
        """The indexed files of the Go package an import path names.

        @param model (FileModel): the importing file.
        @param path (str): the import path.
        @return (list[FileModel] | None): the files, or None when several roots hold the module it is in.
        """
        f = self.by_path[(model.source.root, model.source.path)]
        if len({root for root, _ in self._configured(f, path)}) > 1:
            return None
        return [other.model for other in self._files(f, path, False)]

    def _heritage(self) -> dict[str, list[ResolvedEdge]]:
        """Link each type to the bases it names, and each Go type to the interfaces its methods satisfy.

        @return (dict[str, list[ResolvedEdge]]): the edges, by the source id of the file that states them.
        """
        heritage: dict[str, list[ResolvedEdge]] = {}
        for owner in self.files:
            for sym in owner.syms:
                for base, f, b, how in self._bases(sym) if sym.bases else []:
                    rtype = "IMPLEMENTS" if base.kind == "interface" and sym.kind != "interface" else "EXTENDS"
                    quote = f.model.source.text[b.span.start : b.span.end]
                    heritage.setdefault(f.sid, []).append(
                        ResolvedEdge(f.sid, sym.id, rtype, base.id, b.span, quote, how)
                    )
        named = {(e.from_id, e.type, e.to_id) for held in heritage.values() for e in held}
        for edge in satisfied([f.model for f in self.files], self._go_package):
            if (edge.from_id, edge.type, edge.to_id) not in named:
                heritage.setdefault(edge.source_id, []).append(edge)
        return heritage

    def edges(self) -> list[ResolvedEdge]:
        """Resolve every import, base, call, function reference, route handler, and client call of the project.

        @return (list[ResolvedEdge]): the edges, file by file in path order, each in document order.
        """
        heritage = self._heritage()
        mappings = {
            f.syms[b.owner]: b
            for f in self.files
            for b in f.model.bindings
            if b.kind == "mapping" and b.owner is not None
        }
        out: list[ResolvedEdge] = []
        endpoints = {(r.id, r.method, tuple(r.path.split("/"))) for f in self.files for r in f.model.routes}
        for sym, b in mappings.items():
            quote = sym.file.model.source.text[b.span.start : b.span.end]
            out.append(
                ResolvedEdge(
                    sym.file.sid,
                    sym.id,
                    "MAPS",
                    "table:" + sym.id.split(":", 1)[1],
                    b.span,
                    quote,
                    "declaration",
                )
            )
        for f in self.files:
            model = f.model
            reexports = {b.span.start for b in model.bindings if b.kind == "reexport"}
            for ref in model.modules:
                targets = list(self._files(f, ref.specifier, ref.relative))
                direct = bool(targets)
                for b in model.bindings:
                    if b.kind == "import" and ref.span.start <= b.span.start < ref.span.end:
                        found = self._import(f, b)
                        named = not direct and found is not None and found[0] == "sym" and found[1].kind != "namespace"
                        prop = not direct and found is not None and found[0] == "var"
                        for target in (
                            found[1][2]
                            if found is not None and found[0] == "mod"
                            else [found[1].file]
                            if named
                            else [found[1][0]]
                            if prop
                            else []
                        ):
                            if target not in targets:
                                targets.append(target)
                if not targets:
                    self._unresolved(f, ref)
                rtype = "REEXPORTS" if ref.span.start in reexports else "IMPORTS"
                for target in targets:
                    if target is not f:
                        out.append(ResolvedEdge(f.sid, model.id, rtype, target.model.id, ref.span, ref.excerpt, "path"))
            out.extend(heritage.get(f.sid, []))
            for call in model.calls:
                callee = call.plain or call.callee
                segs = self._segments(f, callee) if mappings else []
                if len(segs) >= 2 and call.caller is not None and model.declarations[call.caller].kind in FUNC_KINDS:
                    manager = segs[-2] if len(segs) >= 3 and segs[-2] in ("objects", "query") else ""
                    receiver = self._receiver(f, call.span.start, segs[:-2] if manager else segs[:-1], 0)
                    sym = receiver[1] if receiver is not None and receiver[0] in ("obj", "type") else None
                    mapping = mappings.get(sym)
                    attr = manager or segs[-1]
                    if mapping is not None and self._find(sym, attr) is None and not self._assigned(sym, attr):
                        mode = mapping.value
                        reads = {
                            "query": {"all", "first", "get", "filter", "filter_by", "count"},
                            "objects": {"all", "get", "filter", "exclude", "count", "first"},
                            "static": {"findAll", "findOne", "findByPk", "count"},
                            "record": {"find", "find_by", "where", "all", "count"},
                        }
                        writes = {
                            "query": {"update", "delete"},
                            "objects": {"create", "update", "get_or_create", "update_or_create"},
                            "static": {"create", "update", "destroy"},
                            "record": {"create", "update", "destroy", "delete"},
                        }
                        allowed = (
                            manager == mode and (mode != "objects" or receiver[0] == "type")
                            if mode in ("objects", "query")
                            else not manager and receiver[0] == "type"
                        )
                        rtype = (
                            "READS"
                            if allowed and segs[-1] in reads.get(mode, set())
                            else "WRITES"
                            if allowed and segs[-1] in writes.get(mode, set())
                            else ""
                        )
                        if (
                            not manager
                            and receiver[0] == "obj"
                            and mode in ("objects", "record")
                            and segs[-1] in ({"save", "delete"} if mode == "objects" else {"save", "delete", "destroy"})
                        ):
                            rtype = "WRITES"
                        if rtype:
                            caller = model.declarations[call.caller].id
                            out.append(
                                ResolvedEdge(
                                    f.sid,
                                    caller,
                                    rtype,
                                    "table:" + sym.id.split(":", 1)[1],
                                    call.span,
                                    call.excerpt,
                                    "member",
                                )
                            )
                found = self._resolve(f, call.span.start, callee, 0, call.args)
                if found is None and re.match(r"(?a)new\s", call.excerpt):
                    found = self._type(f, call.span.start, callee)
                if found is None or found[0].kind == "namespace" or (found[0].kind == "type" and f.r.get("traits")):
                    continue
                target, how = found
                rtype = "CONSTRUCTS" if target.kind in TYPE_KINDS else "CALLS"
                caller = model.declarations[call.caller].id if call.caller is not None else model.id
                out.append(ResolvedEdge(f.sid, caller, rtype, target.id, call.span, call.excerpt, how))
            out.extend(self._references(f))
            for route in model.routes:
                found = self._resolve(f, route.at, route.handler) if route.handler else None
                how = found[1] if found is not None and found[0].kind in FUNC_KINDS else ""
                handler = found[0] if found is not None and how else self._decl_at(f, route.at)
                source = handler.id if handler is not None else model.id
                out.append(ResolvedEdge(f.sid, source, "EXPOSES", route.id, route.span, route.excerpt, how))
            settled: dict[tuple[str, str], set[str]] = {}
            requested: list[tuple[str, str, Request]] = []
            for request in model.requests:
                reached = {eid for eid, method, segs in endpoints if _fits(request, method, segs)}
                if len(reached) == 1:
                    caller = self._decl_at(f, request.at)
                    source = caller.id if caller is not None else model.id
                    target = reached.pop()
                    settled.setdefault((source, target), set()).add(self._requested(f, request))
                    requested.append((source, target, request))
            for source, target, request in requested:
                how = _strongest(settled[(source, target)])
                out.append(ResolvedEdge(f.sid, source, "REQUESTS", target, request.span, request.excerpt, how))
        return out


def resolve(project: ProjectModel) -> list[ResolvedEdge]:
    """Resolve calls, imports, and inheritance across a parsed project into edges between its entities.

    A module reference is linked to the indexed files it names, and a call only when lexical scopes, imports, and
    declared or inferred types determine its target; any other call stays a call site. Nothing is matched by a name's
    spelling alone. A call through an event name or a struct field gives a MAY_CALL edge instead.

    @param project (ProjectModel): the parsed project, with entity ids assigned.
    @return (list[ResolvedEdge]): the resolved edges, each attributed to the file whose text states it.
    """
    resolver = _Resolver(project)
    return [*resolver.edges(), *possible_calls(resolver)]
