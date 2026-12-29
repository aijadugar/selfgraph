from __future__ import annotations

import posixpath
import re
import unicodedata
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING

from ._languages import tables
from ._model import FileModel, ResolvedEdge

if TYPE_CHECKING:
    from tree_sitter import Node

__all__ = ["GoFile", "read_types", "satisfied"]

_NEST = 32
_REACH = 64
_TRIES = 1_000_000
_BLOCKED = -1
_NAMED = ("type_identifier", "qualified_type", "generic_type")
_SPECS = ("type_spec", "type_alias")
_BASIC, _SYSTEMS, _MACHINES = (
    frozenset(tables("go")["resolve"]["structural"][key].split()) for key in ("basic", "systems", "machines")
)
_SAME = {"byte": "uint8", "rune": "int32"}
_LENGTH = re.compile(r"(?:0|[1-9][0-9]*)")
_WORDS = re.compile(r"[^A-Za-z0-9_]+")
_VERSION = re.compile(r"v[0-9]+")
_IGNORED = re.compile(r"(?a)\bignore\b")


@dataclass(frozen=True)
class GoExpr:
    kind: str
    text: str
    parts: tuple[GoExpr, ...] = ()


@dataclass
class GoType:
    at: int
    name: str
    form: str
    hidden: frozenset[str]
    local: bool
    generic: bool
    target: GoExpr | None = None
    fields: list[str] = field(default_factory=list)
    embeds: list[GoExpr | None] = field(default_factory=list)
    methods: list[tuple[str, GoExpr | None]] = field(default_factory=list)


@dataclass
class GoMethod:
    name: str
    owner: str
    hidden: frozenset[str]
    signature: GoExpr | None


@dataclass
class GoFile:
    package: str = ""
    condition: str = ""
    broken: bool = False
    dotted: bool = False
    imports: list[tuple[str, str]] = field(default_factory=list)
    types: list[GoType] = field(default_factory=list)
    methods: list[GoMethod] = field(default_factory=list)


def _items(node: Node | None) -> list[Node]:
    """The named children of a node, without comments.

    @param node (Node | None): the node.
    @return (list[Node]): the children.
    """
    return [c for c in node.named_children if c.type != "comment"] if node is not None else []


def _expr(node: Node | None, text: Callable[[Node], str], depth: int = 0) -> GoExpr | None:
    """Read a written type into the parts that decide whether two types are identical.

    @param node (Node | None): the type node.
    @param text (Callable[[Node], str]): returns a node's text.
    @param depth (int): how deep the type is nested in another.
    @return (GoExpr | None): the type, or None for one that is not compared, such as a struct with fields.
    """
    if node is None or depth > _NEST or node.has_error:
        return None
    kind = node.type
    if kind == "type_identifier":
        return GoExpr("name", text(node))
    if kind == "qualified_type":
        names = [node.child_by_field_name("package"), node.child_by_field_name("name")]
        return GoExpr("qual", ".".join(text(n) for n in names if n is not None))
    if kind in ("interface_type", "struct_type"):
        held = _items(node) if kind == "interface_type" else [c for part in _items(node) for c in _items(part)]
        return None if held else GoExpr("empty", kind)
    if kind == "function_type":
        return _signature(node, text, depth + 1)
    if kind in ("parenthesized_type", "type_elem"):
        held = _items(node)
        return _expr(held[0], text, depth + 1) if len(held) == 1 else None
    mark = ""
    if kind == "generic_type":
        nodes = [node.child_by_field_name("type"), *_items(node.child_by_field_name("type_arguments"))]
    elif kind == "pointer_type":
        nodes = _items(node)
    elif kind == "slice_type":
        nodes = [node.child_by_field_name("element")]
    elif kind == "array_type":
        length = node.child_by_field_name("length")
        mark = text(length) if length is not None else ""
        nodes = [node.child_by_field_name("element")] if _LENGTH.fullmatch(mark) else [None]
    elif kind == "map_type":
        nodes = [node.child_by_field_name("key"), node.child_by_field_name("value")]
    elif kind == "channel_type":
        mark = "".join(c.type for c in node.children if not c.is_named)
        nodes = [node.child_by_field_name("value")]
    else:
        return None
    parts = [_expr(n, text, depth + 1) for n in nodes]
    known = tuple(p for p in parts if p is not None)
    return GoExpr(kind, mark, known) if len(known) == len(parts) else None


def _signature(node: Node, text: Callable[[Node], str], depth: int = 0) -> GoExpr | None:
    """Read the parameter and result types of a function type, a method, or an interface's method.

    @param node (Node): the node that holds the parameters and the result.
    @param text (Callable[[Node], str]): returns a node's text.
    @param depth (int): how deep the type is nested in another.
    @return (GoExpr | None): the function type, or None when one of its types is not compared.
    """
    taken = _side(node.child_by_field_name("parameters"), text, depth)
    given = _side(node.child_by_field_name("result"), text, depth)
    if taken is None or given is None:
        return None
    return GoExpr("function", "", (GoExpr("parameters", "", taken), GoExpr("result", "", given)))


def _side(listed: Node | None, text: Callable[[Node], str], depth: int) -> tuple[GoExpr, ...] | None:
    """Read the types of a parameter list, one per parameter, or of a single result.

    @param listed (Node | None): the list or the type.
    @param text (Callable[[Node], str]): returns a node's text.
    @param depth (int): how deep the function type is nested in another.
    @return (tuple[GoExpr, ...] | None): the types, or None when one of them is not compared.
    """
    if listed is None:
        return ()
    if listed.has_error:
        return None
    parts: list[GoExpr] = []
    for item in _items(listed) if listed.type == "parameter_list" else [listed]:
        variadic = item.type == "variadic_parameter_declaration"
        declared = variadic or item.type == "parameter_declaration"
        held = _expr(item.child_by_field_name("type") if declared else item, text, depth + 1)
        if held is None:
            return None
        count = max(1, len(item.children_by_field_name("name"))) if declared else 1
        parts.extend([GoExpr("variadic", "", (held,)) if variadic else held] * count)
    return tuple(parts)


def _parameters(node: Node, text: Callable[[Node], str]) -> list[str]:
    """The names of the type parameters a type, function, or generic receiver declares.

    @param node (Node): the declaration node.
    @param text (Callable[[Node], str]): returns a node's text.
    @return (list[str]): the names.
    """
    out = [
        text(name)
        for item in _items(node.child_by_field_name("type_parameters"))
        for name in item.children_by_field_name("name")
    ]
    kind = _receiver(node)
    if kind is not None and kind.type == "generic_type":
        out.extend(text(item) for item in _items(kind.child_by_field_name("type_arguments")))
    return out


def _receiver(node: Node) -> Node | None:
    """The type a method's receiver names, without its pointer and parentheses.

    @param node (Node): the method node.
    @return (Node | None): the type node, or None when the node has no receiver.
    """
    held = _items(node.child_by_field_name("receiver"))
    kind = held[0].child_by_field_name("type") if held else None
    for _ in range(_NEST):
        if kind is None or kind.type not in ("pointer_type", "parenthesized_type"):
            break
        kind = next(iter(_items(kind)), None)
    return kind


def _condition(path: str, comments: list[str]) -> str:
    """Describe the build a file belongs to: the system and machine in its name, whether it is a test, and its build
    constraint.

    @param path (str): the file's path.
    @param comments (list[str]): the comments above its package clause.
    @return (str): the description, "" for a file that is in every build.
    """
    words = posixpath.basename(path).split(".", 1)[0].split("_")[1:]
    parts = ["test"] if words[-1:] == ["test"] else []
    words = words[: len(words) - len(parts)]
    if len(words) > 1 and words[-2] in _SYSTEMS and words[-1] in _MACHINES:
        parts.append("_".join(words[-2:]))
    elif words and (words[-1] in _SYSTEMS or words[-1] in _MACHINES):
        parts.append(words[-1])
    marks = ("//go:build ", "// +build ")
    return ";".join([*parts, *(c.strip() for c in comments if c.startswith(marks))])


def _read_type(node: Node, at: int, text: Callable[[Node], str], hidden: frozenset[str] | None) -> GoType:
    """Read a type declaration: what it embeds, its field names, and the methods an interface lists.

    @param node (Node): the type_spec or type_alias node.
    @param at (int): the index of its declaration.
    @param text (Callable[[Node], str]): returns a node's text.
    @param hidden (frozenset[str] | None): the names a type declared in a function cannot settle, None at the top level.
    @return (GoType): the type.
    """
    params = _parameters(node, text)
    name = node.child_by_field_name("name")
    held = node.child_by_field_name("type")
    for _ in range(_NEST):
        if held is None or held.type != "parenthesized_type":
            break
        held = next(iter(_items(held)), None)
    form = {"struct_type": "struct", "interface_type": "interface"}.get(held.type if held is not None else "", "other")
    form = "alias" if node.type == "type_alias" else form
    out = GoType(
        at,
        text(name) if name is not None else "",
        form,
        hidden=frozenset(params) | (hidden or frozenset()),
        local=hidden is not None,
        generic=bool(params),
    )
    if held is None or form in ("alias", "other"):
        out.target = _expr(held, text)
        if form == "other" and out.target is None and (held is None or held.type in _NAMED):
            out.form, out.embeds = "struct", [None]
        return out
    if held.has_error:
        out.embeds.append(None)
    for item in _items(held) if form == "interface" else [c for part in _items(held) for c in _items(part)]:
        _read_item(item, text, out)
    return out


def _read_item(item: Node, text: Callable[[Node], str], out: GoType) -> None:
    """Read one line of a struct or an interface into its type: fields, an embedded type, or a method.

    @param item (Node): the field_declaration, type_elem, or method_elem node.
    @param text (Callable[[Node], str]): returns a node's text.
    @param out (GoType): the type, added to.
    @return (None): nothing.
    """
    named = [text(n) for n in item.children_by_field_name("name")]
    if item.type == "method_elem":
        out.methods.extend((name, _signature(item, text)) for name in named)
    elif item.type == "type_elem":
        inner = _items(item)
        out.embeds.append(_expr(inner[0], text) if len(inner) == 1 and inner[0].type in _NAMED else None)
    elif item.type == "field_declaration":
        out.fields.extend(named)
        if not named:
            base = _expr(item.child_by_field_name("type"), text)
            out.embeds.append(base)
            base = base.parts[0] if base is not None and base.parts else base
            out.fields.extend([base.text.rsplit(".", 1)[-1]] if base is not None else [])


def read_types(root: Node, specs: list[tuple[Node, int]], path: str, text: Callable[[Node], str]) -> GoFile:
    """Read what decides which interfaces a Go file's types satisfy: its types, methods, imports, and build.

    @param root (Node): the root node.
    @param specs (list[tuple[Node, int]]): the file's declarations with their nodes, in document order.
    @param path (str): the file's path.
    @param text (Callable[[Node], str]): returns a node's text.
    @return (GoFile): the file's types and methods.
    """
    out = GoFile(broken=root.has_error)
    top = _read_header(root, path, text, out)
    types = [(node, at) for node, at in specs if node.type in _SPECS]
    local = {text(n) for node, _ in types if node.start_byte not in top for n in node.children_by_field_name("name")}
    for node, _ in specs:
        if node.type not in _SPECS:
            params = _parameters(node, text)
            local.update(params)
            kind = _receiver(node)
            base = kind.child_by_field_name("type") if kind is not None and kind.type == "generic_type" else kind
            name = node.child_by_field_name("name")
            if base is not None and name is not None:
                out.methods.append(GoMethod(text(name), text(base), frozenset(params), _signature(node, text)))
    hidden = frozenset(local)
    for node, at in types:
        out.types.append(_read_type(node, at, text, None if node.start_byte in top else hidden))
    return out


def _read_header(root: Node, path: str, text: Callable[[Node], str], out: GoFile) -> set[int]:
    """Read a file's package, build, and imports.

    @param root (Node): the root node.
    @param path (str): the file's path.
    @param text (Callable[[Node], str]): returns a node's text.
    @param out (GoFile): the file, added to.
    @return (set[int]): where each type declared at the top level starts.
    """
    comments: list[str] = []
    top: set[int] = set()
    for node in root.named_children:
        if node.type == "comment" and not out.package:
            comments.append(text(node))
        elif node.type == "package_clause":
            out.package = "".join(text(n) for n in _items(node))
        elif node.type == "type_declaration":
            top.update(spec.start_byte for spec in _items(node))
        elif node.type == "import_declaration":
            listed = [i for c in _items(node) for i in (_items(c) if c.type == "import_spec_list" else [c])]
            for item in listed:
                name, held = item.child_by_field_name("name"), item.child_by_field_name("path")
                if held is not None:
                    out.imports.append((text(name) if name is not None else "", text(held)[1:-1]))
    out.dotted = any(name == "." for name, _ in out.imports)
    out.condition = _condition(path, comments)
    return top


@dataclass(eq=False)
class _Decl:
    order: int
    package: str
    file: _Source | None
    type: GoType
    condition: str


@dataclass(eq=False)
class _Source:
    model: FileModel
    go: GoFile
    package: str
    imports: dict[str, str | None] | None = None


_ERROR = GoExpr("function", "", (GoExpr("parameters", ""), GoExpr("result", "", (GoExpr("basic", "string"),))))


class _Types:
    def __init__(self, files: list[FileModel], locate: Callable[[FileModel, str], list[FileModel] | None]) -> None:
        self.locate = locate
        self.sources: list[_Source] = []
        self.decls: dict[tuple[str, str], list[_Decl]] = {}
        self.types: list[_Decl] = []
        self.methods: dict[tuple[str, str], dict[str, list[tuple[str, int]]]] = {}
        self.broken: set[str] = set()
        self.ids: dict[str, int] = {}
        self.aliases: dict[tuple[str, str], int | None] = {}
        self.owned: dict[_Decl, dict[str, int]] = {}
        self.spread: dict[_Decl, list[_Decl] | None] = {}
        self.reached: dict[_Decl, list[list[tuple[_Decl | None, bool]]]] = {}
        self.checked: dict[tuple[_Decl, _Decl], bool] = {}
        listed = GoType(-1, "error", "interface", frozenset(), False, False, methods=[("Error", _ERROR)])
        self.error = _Decl(-1, "", None, listed, "")
        self.any = _Decl(-1, "", None, GoType(-1, "any", "interface", frozenset(), False, False), "")
        self.basic = _Decl(-1, "", None, GoType(-1, "", "other", frozenset(), False, False), "")
        for model in files:
            if model.go is None:
                continue
            source = _Source(model, model.go, _package(model, model.go))
            self.sources.append(source)
            if model.go.broken:
                self.broken.add(source.package)
            for held in model.go.types:
                decl = _Decl(len(self.types), source.package, source, held, model.go.condition)
                self.types.append(decl)
                if not held.local:
                    self.decls.setdefault((source.package, held.name), []).append(decl)
        for source in self.sources:
            for method in source.go.methods:
                sig = self._identity(method.signature, source, method.hidden)
                names = self.methods.setdefault(self._base(source.package, method.owner), {})
                entry = (source.go.condition, _BLOCKED if sig is None else sig)
                names.setdefault(_key(source.package, method.name), []).append(entry)

    def _base(self, package: str, name: str) -> tuple[str, str]:
        """The type a method's receiver names, through aliases of a type in the same package.

        @param package (str): the package.
        @param name (str): the receiver's type name.
        @return (tuple[str, str]): the package and name of the type.
        """
        for _ in range(_REACH):
            held = self.decls.get((package, name), [])
            target = held[0].type.target if len(held) == 1 and held[0].type.form == "alias" else None
            target = target.parts[0] if target is not None and target.kind == "pointer_type" else target
            if target is None or target.kind != "name":
                break
            name = target.text
        return package, name

    def _import(self, source: _Source, name: str) -> str | None:
        """The package a qualifier names in a file: an indexed one, or the import path of one outside the roots.

        @param source (_Source): the file.
        @param name (str): the qualifier as written.
        @return (str | None): the package, or None when the imports do not settle it.
        """
        if source.imports is None:
            source.imports = self._imports(source)
        return source.imports.get(name)

    def _imports(self, source: _Source) -> dict[str, str | None]:
        """Name the packages a file imports, by the names the file uses for them: the one an import gives, the one an
        indexed package declares, else the last part of the path, or a word of it as in "go-redis" or "yaml.v3".

        @param source (_Source): the file.
        @return (dict[str, str | None]): each name's package, or None when it is not settled.
        """
        settled: dict[str, str | None] = {}
        guessed: dict[str, str | None] = {}
        loose: dict[str, str | None] = {}
        for local, path in source.go.imports:
            package, known = self._located(source, path)
            if local or known:
                settled[local or known] = package
            elif package is not None:
                parts = path.split("/")
                last = parts[-2] if len(parts) > 1 and _VERSION.fullmatch(parts[-1]) else parts[-1]
                words = _WORDS.split(last)
                table = guessed if len(words) == 1 else loose
                table.update({w: package if table.get(w, package) == package else None for w in words})
        return {**loose, **guessed, **settled}

    def _located(self, source: _Source, path: str) -> tuple[str | None, str]:
        """Find the package an import path names.

        @param source (_Source): the importing file.
        @param path (str): the import path.
        @return (tuple[str | None, str]): the package, or None when it is not settled, and its name when it is known.
        """
        if path == "C":
            return None, path
        files = self.locate(source.model, path)
        if files is None or (not files and path.startswith(".")):
            return None, ""
        if not files:
            return "path " + path, ""
        found = {
            _package(m, m.go): m.go.package
            for m in files
            if m.go is not None and not m.source.path.endswith("_test.go") and not _IGNORED.search(m.go.condition)
        }
        found = {k: v for k, v in found.items() if v != "main"} or found
        return next(iter(found.items())) if len(found) == 1 else (None, "")

    def _identity(self, expr: GoExpr | None, source: _Source, hidden: frozenset[str], depth: int = 0) -> int | None:
        """Number a type so that two written types get one number only when they are identical.

        @param expr (GoExpr | None): the type as written.
        @param source (_Source): the file it is written in.
        @param hidden (frozenset[str]): the names it cannot settle there, such as type parameters.
        @param depth (int): how deep the type is nested, aliases included.
        @return (int | None): the number, or None when the source does not settle the type.
        """
        if expr is None or depth > _REACH:
            return None
        if expr.kind == "name":
            return None if expr.text in hidden else self._name(source, source.package, expr.text, depth)
        if expr.kind == "qual":
            package, _, name = expr.text.partition(".")
            found = self._import(source, package)
            return self._name(None, found, name, depth) if found is not None else None
        parts: list[int | None] = []
        last: GoExpr | None = None
        for part in expr.parts:
            parts.append(parts[-1] if part is last else self._identity(part, source, hidden, depth + 1))
            last = part
        return None if None in parts else self._number(f"{expr.kind} {expr.text} {','.join(map(str, parts))}")

    def _number(self, text: str) -> int:
        return self.ids.setdefault(text, len(self.ids))

    def _name(self, source: _Source | None, package: str, name: str, depth: int) -> int | None:
        """Number a named type: the one its package declares, through aliases, or a predeclared one.

        @param source (_Source | None): the file that names it without a qualifier, or None for a qualified name.
        @param package (str): the package.
        @param name (str): the type name.
        @param depth (int): how deep the type is nested, aliases included.
        @return (int | None): the number, or None when the source does not settle the type.
        """
        held = self.decls.get((package, name), [])
        if not held and source is not None:
            if name == "any":
                return self._number("empty interface_type ")
            if name in _BASIC or name in _SAME:
                return self._number(f"basic {_SAME.get(name, name)} ")
            if name == "comparable" or (source.go.dotted and _exported(name)):
                return None
        if _repeated(held):
            return None
        own = self._number(f"named {package} {name}")
        if len(held) != 1 or held[0].type.form != "alias":
            return own
        if held[0].type.generic:
            return None
        if (package, name) not in self.aliases:
            self.aliases[(package, name)] = own
            origin = held[0]
            assert origin.file is not None
            found = self._identity(origin.type.target, origin.file, origin.type.hidden, depth + 1)
            self.aliases[(package, name)] = own if found is None else found
        return self.aliases[(package, name)]

    def _find(self, expr: GoExpr | None, at: _Decl, embedded: bool = False) -> _Decl | None:
        """Find the declaration an embedded type or a defined type's source names, through aliases.

        @param expr (GoExpr | None): the type as written in a declaration.
        @param at (_Decl): the declaration.
        @param embedded (bool): whether a struct embeds it, so that an alias of a pointer names what it points to.
        @return (_Decl | None): the declaration, a stand-in for a predeclared type, or None when it is not indexed or
            not settled.
        """
        condition = at.condition
        for _ in range(_REACH):
            for kind in ("pointer_type", "generic_type") if embedded else ("generic_type",):
                expr = expr.parts[0] if expr is not None and expr.kind == kind else expr
            if expr is None or at.file is None:
                return None
            if expr.kind == "empty" and expr.text == "interface_type":
                return self.any
            if expr.kind not in ("name", "qual"):
                return self.basic
            place = self._place(expr, at.file, at.type.hidden)
            if place is None:
                return None
            held = self.decls.get(place, [])
            if not held and expr.kind == "name":
                basic = self.basic if expr.text in _BASIC or expr.text in _SAME else None
                return {"error": self.error, "any": self.any}.get(expr.text, basic)
            fits = [d for d in held if d.condition in ("", condition)]
            if len(fits) != 1:
                return None
            if fits[0].type.form != "alias":
                return fits[0]
            at, expr = fits[0], fits[0].type.target
        return None

    def _place(self, expr: GoExpr, source: _Source, hidden: frozenset[str]) -> tuple[str, str] | None:
        """The package and name a written type refers to.

        @param expr (GoExpr): the type, a plain or qualified name.
        @param source (_Source): the file it is written in.
        @param hidden (frozenset[str]): the names it cannot settle there.
        @return (tuple[str, str] | None): the package and name, or None when they are not settled.
        """
        if expr.kind == "name":
            return None if expr.text in hidden else (source.package, expr.text)
        head, _, name = expr.text.partition(".")
        found = self._import(source, head)
        return (found, name) if found is not None else None

    def _under(self, decl: _Decl) -> _Decl | None:
        """The declaration that spells out a type's structure, following types defined from other types.

        @param decl (_Decl): the type.
        @return (_Decl | None): the declaration, or None when it is not indexed or not settled.
        """
        for _ in range(_REACH):
            target = decl.type.target
            if decl.type.form != "other" or target is None or target.kind not in ("name", "qual", "generic_type"):
                return decl
            found = self._find(target, decl)
            if found is None:
                return None
            decl = found
        return None

    def _members(self, decl: _Decl) -> list[_Decl] | None:
        """The interfaces whose listed methods make up an interface: itself and those it embeds.

        @param decl (_Decl): the interface, or a type defined from one.
        @return (list[_Decl] | None): the interfaces, or None for a constraint or one that embeds a type that is not
            indexed.
        """
        if decl in self.spread:
            return self.spread[decl]
        self.spread[decl] = None
        out: list[_Decl] = []
        pending: list[_Decl | None] = [decl]
        while pending:
            found = pending.pop()
            held = self._under(found) if found is not None else None
            if held is None or held.type.form != "interface" or len(out) >= _REACH:
                return None
            if held not in out:
                out.append(held)
                pending.extend(self._find(e, held) for e in held.type.embeds)
        self.spread[decl] = out
        return out

    def _listed(self, decl: _Decl) -> dict[str, int]:
        """The methods an interface lists itself, with their numbered signatures.

        @param decl (_Decl): the interface.
        @return (dict[str, int]): each method's signature, -1 when it is not settled.
        """
        if decl not in self.owned:
            out: dict[str, int] = {}
            for name, sig in decl.type.methods:
                found = self._identity(sig, decl.file or self.sources[0], decl.type.hidden)
                key = _key(decl.package, name)
                out[key] = _BLOCKED if found is None or out.get(key, found) != found else found
            self.owned[decl] = out
        return self.owned[decl]

    def _levels(self, decl: _Decl) -> list[list[tuple[_Decl | None, bool]]]:
        """The types a type's methods come from, by embedding depth: itself, what it embeds, what those embed.

        @param decl (_Decl): the type.
        @return (list[list[tuple[_Decl | None, bool]]]): per depth, each type once and whether it is embedded there
            more than once; None stands for a type that is not indexed or not settled, and ends the list.
        """
        if decl in self.reached:
            return self.reached[decl]
        out: list[list[tuple[_Decl | None, bool]]] = [[(decl, False)]]
        seen: set[_Decl | None] = {decl}
        while None not in seen:
            found: dict[_Decl | None, bool] = {}
            for held, several in out[-1]:
                under = self._under(held) if held is not None else None
                for expr in under.type.embeds if under is not None and under.type.form == "struct" else []:
                    base = self._find(expr, under, True) if under is not None else None
                    if base not in seen and base is not self.basic and base is not self.any:
                        found[base] = several or base in found
            if not found:
                break
            seen.update(found if len(seen) + len(found) <= _REACH else [None])
            out.append(list(found.items()) if None not in seen else [*found.items(), (None, False)])
        self.reached[decl] = out
        return out

    def _provided(self, decl: _Decl | None, key: str, condition: str) -> tuple[int | None, bool]:
        """What a type itself holds under a method name, not counting what it embeds in a struct.

        @param decl (_Decl | None): the type, or None for one that is not known.
        @param key (str): the method name, with its package when it is not exported.
        @param condition (str): the build of the type whose methods are collected.
        @return (tuple[int | None, bool]): the method's signature, -1 for a field or a method that is not settled, or
            None when it holds nothing of that name; and whether it is in that build.
        """
        under = self._under(decl) if decl is not None else None
        if decl is None:
            return _BLOCKED, True
        if under is not None and under.type.form == "interface":
            members = self._members(decl)
            if members is None:
                return _BLOCKED, True
            return next((self._listed(m)[key] for m in members if key in self._listed(m)), None), True
        held = [] if decl.type.local else self.methods.get((decl.package, decl.type.name), {}).get(key, [])
        fits = {sig for where, sig in held if where in ("", condition)}
        if not fits:
            if under is None or decl.package in self.broken:
                return _BLOCKED, True
            if any(_key(under.package, name) == key for name in under.type.fields):
                return _BLOCKED, True
        found = fits or {sig for _, sig in held}
        return _BLOCKED if len(found) > 1 else next(iter(found), None), bool(fits)

    def _lookup(self, decl: _Decl, key: str) -> int | None:
        """Find a method of a type as a selector does: at the shallowest depth that holds the name, when only one type
        there does. A method of another build may hide it there, so it has to have the same signature.

        @param decl (_Decl): the type.
        @param key (str): the method name, with its package when it is not exported.
        @return (int | None): the method's signature, or None when it has none or the source does not settle it.
        """
        nearer: set[int] = set()
        for level in self._levels(decl):
            hits: list[int] = []
            settled = False
            for held, several in level:
                found, here = self._provided(held, key, decl.condition)
                if found is not None:
                    hits.extend([found] * (2 if several else 1))
                    settled = settled or here
            nearer.update(hits)
            if len(hits) > 1 or len(nearer) > 1 or _BLOCKED in nearer:
                return None
            if settled:
                return hits[0]
        return None

    def _holds(self, decl: _Decl, member: _Decl) -> bool:
        """Whether a type has every method an interface lists itself.

        @param decl (_Decl): the type.
        @param member (_Decl): the interface.
        @return (bool): True when each one is there with the same signature.
        """
        pair = (decl, member)
        if pair not in self.checked:
            self.checked[pair] = all(self._lookup(decl, k) == sig for k, sig in self._listed(member).items())
        return self.checked[pair]

    def _concrete(self) -> list[_Decl]:
        """The types that can satisfy an interface: not an alias, an interface, or a type one build declares twice.

        @return (list[_Decl]): the types, in order.
        """
        out: list[_Decl] = []
        for decl in self.types:
            under = self._under(decl)
            repeated = not decl.type.local and _repeated(self.decls[(decl.package, decl.type.name)])
            derived = under is not None and under.type.form == "interface"
            if decl.type.form not in ("alias", "interface") and not repeated and not derived:
                out.append(decl)
        return out

    def _indexed(self, concrete: list[_Decl]) -> tuple[dict[tuple[str, int], list[_Decl]], dict[_Decl, list[_Decl]]]:
        """Index the types by the methods they declare or list, and by the types they embed.

        @param concrete (list[_Decl]): the types that can satisfy an interface.
        @return (tuple[dict[tuple[str, int], list[_Decl]], dict[_Decl, list[_Decl]]]): the types per method name and
            signature, and the types that embed each type.
        """
        holders: dict[tuple[str, int], list[_Decl]] = {}
        above: dict[_Decl, list[_Decl]] = {}
        for decl in [*(d for d in self.types if d.type.form in ("interface", "other")), self.error]:
            for member in self._members(decl) or []:
                if member is not decl:
                    above.setdefault(member, []).append(decl)
            for entry in self._listed(decl).items():
                holders.setdefault(entry, []).append(decl)
        for decl in concrete:
            under = self._under(decl)
            for expr in under.type.embeds if under is not None else []:
                base = self._find(expr, under, True) if under is not None else None
                if base is not None:
                    above.setdefault(base, []).append(decl)
            held = {} if decl.type.local else self.methods.get((decl.package, decl.type.name), {})
            for key, entries in held.items():
                for sig in dict.fromkeys(sig for _, sig in entries):
                    holders.setdefault((key, sig), []).append(decl)
        return holders, above

    def pairs(self) -> list[tuple[_Decl, _Decl]]:
        """Pair each type with the interfaces it satisfies, trying only the types that hold an interface's rarest
        method.

        @return (list[tuple[_Decl, _Decl]]): each type and interface, in the order of the types, then the interfaces.
        """
        concrete = self._concrete()
        wanted = [d for d in self.types if d.type.form in ("interface", "other") and not d.type.generic]
        holders, above = self._indexed(concrete)
        allowed = set(concrete)
        tops: dict[_Decl, list[_Decl]] = {}
        counts: dict[tuple[str, int], int] = {}
        for entry, held in holders.items():
            for decl in held:
                if decl not in tops:
                    tops[decl] = [d for d in _above(decl, above) if d in allowed]
            counts[entry] = sum(len(tops[d]) for d in held) if entry[1] != _BLOCKED else 0
        rarest: dict[_Decl, tuple[int, tuple[str, int]] | None] = {}
        out: list[tuple[_Decl, _Decl]] = []
        tries = 0
        for face in wanted:
            members = self._members(face) or []
            for member in members:
                if member not in rarest:
                    counted = [(counts[entry], entry) for entry in self._listed(member).items()]
                    rarest[member] = min(counted, key=lambda c: c[0], default=None)
            best = min((r for m in members if (r := rarest[m]) is not None), key=lambda c: c[0], default=None)
            tries += best[0] if best is not None else 0
            if best is None or tries > _TRIES:
                continue
            for decl in dict.fromkeys(d for held in holders[best[1]] for d in tops[held]):
                apart = decl.condition and face.condition and decl.condition != face.condition
                if not apart and all(self._holds(decl, m) for m in members):
                    out.append((decl, face))
        return sorted(out, key=lambda pair: (pair[0].order, pair[1].order))


def _above(start: _Decl, above: dict[_Decl, list[_Decl]]) -> list[_Decl]:
    """List a type and every type that embeds it, directly or through others.

    @param start (_Decl): the type.
    @param above (dict[_Decl, list[_Decl]]): the types that embed each type.
    @return (list[_Decl]): the types, nearest first.
    """
    seen = {start: None}
    level = [start]
    for _ in range(_REACH):
        level = [d for d in dict.fromkeys(up for held in level for up in above.get(held, [])) if d not in seen]
        seen.update(dict.fromkeys(level))
        if not level:
            break
    return list(seen)


def _exported(name: str) -> bool:
    return unicodedata.category(name[0]) == "Lu"


def _key(package: str, name: str) -> str:
    """The name a method is matched by, which holds its package when it is not exported.

    @param package (str): the package.
    @param name (str): the method name.
    @return (str): the key.
    """
    return name if _exported(name) else f"{package} {name}"


def _package(model: FileModel, go: GoFile) -> str:
    """The package a file belongs to: its folder and package name, and the file itself when builds ignore it.

    @param model (FileModel): the file.
    @param go (GoFile): its types.
    @return (str): the package.
    """
    alone = model.source.path if _IGNORED.search(go.condition) else ""
    return f"{model.source.root}:{posixpath.dirname(model.source.path)}:{go.package}:{alone}"


def _repeated(held: list[_Decl]) -> bool:
    return len({d.condition for d in held}) < len(held)


def satisfied(files: list[FileModel], locate: Callable[[FileModel, str], list[FileModel] | None]) -> list[ResolvedEdge]:
    """Link each Go type to the interfaces its methods satisfy, quoting the line that declares the type.

    @param files (list[FileModel]): the parsed files, in path order, with ids assigned.
    @param locate (Callable[[FileModel, str], list[FileModel] | None]): returns the indexed files an import path names
        from a file, or None when it could name more than one package.
    @return (list[ResolvedEdge]): the IMPLEMENTS edges, in the order of the types.
    """
    out: list[ResolvedEdge] = []
    for decl, face in _Types(files, locate).pairs() if any(f.go is not None for f in files) else []:
        if decl.file is None or face.file is None:
            continue
        held = decl.file.model.declarations[decl.type.at]
        to_id = face.file.model.declarations[face.type.at].id
        sid = decl.file.model.source.source_id
        out.append(ResolvedEdge(sid, held.id, "IMPLEMENTS", to_id, held.span, held.signature, "methods"))
    return out
