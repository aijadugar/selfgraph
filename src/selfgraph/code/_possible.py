from __future__ import annotations

import posixpath
import re
from bisect import bisect_left
from collections import Counter
from collections.abc import Iterable, Iterator
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from ..models import CodeNotice
from ._model import CallSite, ResolvedEdge

if TYPE_CHECKING:
    from ._resolve import _File, _Resolver, _Sym

__all__ = ["MAX_POSSIBLE", "Emitters", "Pointers", "possible_calls", "read_emitters", "read_pointers"]

MAX_POSSIBLE = 64
_DEPTH = 16
_CALLED = frozenset({"function", "method"})
_RECORDS = frozenset({"struct_specifier", "union_specifier", "class_specifier"})
_SCALARS = frozenset({"primitive_type", "sized_type_specifier", "enum_specifier"})
_PARAMETERS = frozenset({"parameter_declaration", "optional_parameter_declaration"})
_WRAPPED = {"array_declarator": "[", "pointer_declarator": "*", "function_declarator": "(", "reference_declarator": "&"}
_PLAIN_MEMBERS = frozenset(
    {
        "comment",
        "access_specifier",
        "alias_declaration",
        "using_declaration",
        "type_definition",
        "template_declaration",
        "friend_declaration",
        "static_assert_declaration",
        "preproc_def",
        "preproc_function_def",
    }
)
_HANDLERS = ("identifier", "member_expression")
_THIS = re.compile(r"this(?![A-Za-z0-9_$])")
_VALUES = {"compound_literal_expression": "whole", "string_literal": "string", "concatenated_string": "string"}
_CONDITIONAL = re.compile(rb"(?<![^\n])[ \t]*#[ \t]*(?:if|el|endif)")


@dataclass
class Emitters:
    calls: list[tuple[str, str, str, str, int, int]] = field(default_factory=list)
    until: dict[int, int] = field(default_factory=dict)
    hoisted: dict[str, set[tuple[int, int]]] = field(default_factory=dict)


@dataclass(frozen=True)
class TypeRef:
    kind: str
    name: str = ""
    at: int = 0
    dims: int = 0
    direct: bool = True


@dataclass
class Record:
    fields: list[tuple[str, TypeRef]]
    ordered: bool
    union: bool
    index: dict[str, int] = field(default_factory=dict)


@dataclass(frozen=True)
class Item:
    kind: str
    text: str = ""
    at: int = 0
    path: tuple[str, ...] | None = None
    items: tuple[Item, ...] = ()
    split: bool = False


@dataclass(frozen=True)
class Place:
    base: TypeRef | None
    name: str
    at: int
    fields: tuple[str, ...]


@dataclass
class Pointers:
    types: dict[int, Record | TypeRef] = field(default_factory=dict)
    tags: dict[str, list[int]] = field(default_factory=dict)
    names: dict[str, list[int]] = field(default_factory=dict)
    variables: dict[str, list[TypeRef]] = field(default_factory=dict)
    macros: dict[str, list[str]] = field(default_factory=dict)
    stores: list[tuple[TypeRef | Place, Item]] = field(default_factory=list)
    calls: list[tuple[Place, int, int]] = field(default_factory=list)


_UNKNOWN = TypeRef("")
_BARE = {kind: Item(kind) for kind in ("value", "whole", "string")}
_SCALAR = "scalar"
_RecordKey = tuple[Any, int]
_Found = tuple[Any, int, bool]
_Stored = list[tuple[tuple[Any, int, str], Any]]


def _events(query: Any, root: Any) -> list[tuple[Any, str]]:
    """List the nodes a query captures with their roles, in document order, an outer node before the ones inside it.

    @param query (Any): the compiled query.
    @param root (Any): the root node.
    @return (list[tuple[Any, str]]): each node and its capture name.
    """
    import tree_sitter

    found = [
        (node, role)
        for role, nodes in tree_sitter.QueryCursor(query).captures(root).items()
        if not role.startswith("_")
        for node in nodes
    ]
    return sorted(found, key=lambda event: (event[0].start_byte, -event[0].end_byte, event[1]))


def _loop_names(node: Any) -> Iterator[Any]:
    """List the names a loop header or a switch case binds for the whole statement only.

    @param node (Any): a for statement or a switch body.
    @return (Iterator[Any]): the name nodes.
    """
    if node.type == "for_in_statement":
        kind = node.child_by_field_name("kind")
        pending = [node.child_by_field_name("left")] if kind is not None and kind.type != "var" else []
    else:
        held = [node] if node.type == "for_statement" else node.named_children
        lists = [child for part in held for child in part.named_children if child.type == "lexical_declaration"]
        pending = [d.child_by_field_name("name") for part in lists for d in part.named_children]
    return _bound_names(pending)


def _bound_names(pending: list[Any]) -> Iterator[Any]:
    """List the names some patterns bind.

    @param pending (list[Any]): the pattern nodes, or None among them.
    @return (Iterator[Any]): the name nodes.
    """
    while pending:
        name = pending.pop()
        if name is not None and name.type in ("identifier", "shorthand_property_identifier_pattern"):
            yield name
        elif name is not None:
            pending.extend(name.named_children)


def read_emitters(query: Any, root: Any, text: Any, literal: Any) -> Emitters:
    """Read the calls that register a named handler for a literal event name, or emit one.

    @param query (Any): the compiled "emitters" query.
    @param root (Any): the root node.
    @param text (Any): the file text.
    @param literal (Any): a function that reads a plain string literal, or gives None.
    @return (Emitters): each call as (verb, emitter, event, handler, start, end), and where the names that loop headers
        and switch cases bind go out of scope and which function each name bound with var belongs to.
    """
    out = Emitters()
    held: list[tuple[int, bool, int]] = []
    for node, role in _events(query, root):
        while held and held[-1][0] <= node.start_byte:
            held.pop()
        if role == "block":
            end = text.offset(node.end_byte)
            out.until.update((text.offset(name.start_byte), end) for name in _loop_names(node))
            continue
        if role == "hoisted":
            loop = node.type == "for_in_statement"
            named = (
                [node.child_by_field_name("left")]
                if loop
                else [d.child_by_field_name("name") for d in node.named_children]
            )
            for name in _bound_names(named) if held else ():
                region = text.offset(held[-1][2]), text.offset(held[-1][0])
                out.hoisted.setdefault(text.node(name), set()).add(region)
            continue
        if role != "call":
            own = bool(held) and held[-1][1] if role == "arrow" else role != "function"
            held.append((node.end_byte, own, node.start_byte))
            continue
        callee = node.child_by_field_name("function")
        listed = node.child_by_field_name("arguments")
        args = [c for c in listed.named_children if c.type != "comment"] if listed.type == "arguments" else []
        verb = text.node(callee.child_by_field_name("property"))
        named = args and args[0].type in ("string", "template_string")
        event = literal(text.node(args[0])) if named else None
        handler = args[1] if verb != "emit" and len(args) > 1 else None
        if event is None or (verb != "emit" and (handler is None or handler.type not in _HANDLERS)):
            continue
        words = [text.node(callee.child_by_field_name("object")), text.node(handler) if handler is not None else ""]
        if any(_THIS.match(word) for word in words) and not (held and held[-1][1]):
            continue
        span = text.offset(node.start_byte), text.offset(node.end_byte)
        out.calls.append((verb, words[0], event, words[1], *span))
    return out


def _inner(node: Any) -> Any:
    """The declarator that a C or C++ declarator wraps.

    @param node (Any): the declarator.
    @return (Any): the wrapped declarator or name, or None.
    """
    held = node.child_by_field_name("declarator")
    if held is None:
        held = next((c for c in node.named_children if c.type.endswith(("declarator", "identifier"))), None)
    return held


def _declared(node: Any) -> tuple[Any, list[str]]:
    """Read a declarator: the name it declares, and what wraps the name from the nearest outward.

    @param node (Any): the declarator, or None.
    @return (tuple[Any, list[str]]): the name node or None, and "[" for an array, "*" for a pointer, "(" for a
        function, and "&" for a reference.
    """
    wraps: list[str] = []
    while node is not None and not node.type.endswith("identifier"):
        mark = _WRAPPED.get(node.type.removeprefix("abstract_"))
        wraps.extend([mark] if mark else [])
        node = _inner(node)
    return node, wraps[::-1]


def _shaped(base: TypeRef, wraps: list[str]) -> TypeRef:
    """The type a declarator makes of its base type.

    @param base (TypeRef): the base type.
    @param wraps (list[str]): what wraps the declared name, from the nearest outward.
    @return (TypeRef): the type: how many arrays hold the base type, and whether they hold it rather than a pointer.
    """
    dims = next((i for i, mark in enumerate(wraps) if mark != "["), len(wraps))
    return TypeRef(base.kind, base.name, base.at, dims, dims == len(wraps))


class _PointerReader:
    def __init__(self, text: Any, cpp: bool) -> None:
        self.text, self.cpp, self.out = text, cpp, Pointers()
        self.scopes: list[tuple[int, list[str]]] = []
        self.bound: dict[str, list[TypeRef]] = {}
        self.conditions = [m.start() for m in _CONDITIONAL.finditer(text.data)]

    def split(self, node: Any) -> bool:
        """Whether a conditional directive sits inside a node, so its parts depend on the build.

        @param node (Any): the node.
        @return (bool): True when one does.
        """
        i = bisect_left(self.conditions, node.start_byte)
        return i < len(self.conditions) and self.conditions[i] < node.end_byte

    def bind(self, key: str, ref: TypeRef) -> bool:
        """Bind a name in the innermost open scope.

        @param key (str): "v", "n", or "t" for a variable, a typedef, or a tag, then the name.
        @param ref (TypeRef): its type.
        @return (bool): False at the top level of the file, where nothing is bound.
        """
        if self.scopes:
            self.bound.setdefault(key, []).append(ref)
            self.scopes[-1][1].append(key)
        return bool(self.scopes)

    def local(self, key: str) -> TypeRef | None:
        """What the open scopes bind under a key.

        @param key (str): the key, as bind takes it.
        @return (TypeRef | None): the innermost binding, or None.
        """
        held = self.bound.get(key)
        return held[-1] if held else None

    def base(self, node: Any) -> TypeRef:
        """Read a written type without its declarator.

        @param node (Any): the type node, or None.
        @return (TypeRef): the type, unknown when it names no struct, typedef, or plain type.
        """
        if node is None:
            return _UNKNOWN
        at = self.text.offset(node.start_byte)
        if node.type == "type_descriptor":
            held = self.base(node.child_by_field_name("type"))
            return _shaped(held, _declared(node.child_by_field_name("declarator"))[1])
        if node.type in _SCALARS:
            return TypeRef(_SCALAR)
        if node.type in _RECORDS:
            name = node.child_by_field_name("name")
            if node.child_by_field_name("body") is not None:
                return TypeRef("at", "", at)
            if name is None or name.type != "type_identifier":
                return _UNKNOWN
            tag = self.text.node(name)
            return self.local("t" + tag) or TypeRef("tag", tag, at)
        if node.type in ("type_identifier", "qualified_identifier"):
            name = self.text.node(node)
            return (None if self.cpp else self.local("n" + name)) or TypeRef("name", name, at)
        return _UNKNOWN

    def variables(self, node: Any) -> None:
        """Bind the variables of a declaration, a parameter, or a loop header, and keep their brace initializers.

        @param node (Any): the node, with a type and declarators.
        @return (None): nothing.
        """
        base = self.base(node.child_by_field_name("type"))
        for declarator in node.children_by_field_name("declarator"):
            name, wraps = _declared(declarator)
            if wraps[:1] == ["("] and node.type not in _PARAMETERS:
                continue
            wraps = ["*", *wraps] if wraps[:1] == ["("] else wraps
            ref = _shaped(base, wraps)
            if name is not None and name.type == "identifier":
                word = self.text.node(name)
                if not self.bind("v" + word, ref):
                    self.out.variables.setdefault(word, []).append(ref)
            self.initialized(ref, declarator.child_by_field_name("value"))

    def initialized(self, ref: TypeRef, value: Any) -> None:
        """Keep a brace initializer that names something, with the type it builds.

        @param ref (TypeRef): the type.
        @param value (Any): the initializer, or None.
        @return (None): nothing.
        """
        if value is not None and value.type == "initializer_list" and ref.kind not in ("", _SCALAR):
            item = self.item(value)
            if item.items:
                self.out.stores.append((ref, item))

    def item(self, node: Any, path: tuple[str, ...] | None = None, depth: int = 0) -> Item:
        """Read one initializer or assigned value.

        @param node (Any): the value node.
        @param path (tuple[str, ...] | None): the designators written before it, "[" for an array index.
        @param depth (int): how many braces are around it.
        @return (Item): a "name", a "list", a "string", a "whole" struct, another single "value", or a "macro" that may
            stand for any number of values. A list that names nothing has no items.
        """
        while node is not None:
            if node.type == "parenthesized_expression":
                node = node.named_child(0)
            elif node.type == "cast_expression":
                node = node.child_by_field_name("value")
            elif node.type == "pointer_expression" and node.children[0].type == "&":
                node = node.child_by_field_name("argument")
            else:
                break
        kind = node.type if node is not None else "ERROR"
        if node is None or node.is_missing or kind in ("ERROR", "call_expression") or kind.startswith("preproc"):
            return Item("macro", path=path)
        if kind in ("identifier", "qualified_identifier"):
            word = self.text.node(node)
            known = self.local("v" + word) is not None
            return Item("value" if known else "name", word, self.text.offset(node.start_byte), path)
        if kind != "initializer_list":
            kind = _VALUES.get(kind, "value")
            return Item(kind, path=path) if path is not None else _BARE[kind]
        if depth >= _DEPTH:
            return Item("macro", path=path)
        items = []
        for child in node.named_children:
            if child.type == "comment":
                continue
            steps = None
            if child.type == "initializer_pair":
                marks = child.children_by_field_name("designator")
                steps = tuple(
                    "[" if m.type.startswith("subscript") else self.text.node(m).lstrip(". \t\r\n") for m in marks
                )
                child = child.child_by_field_name("value")
            items.append(self.item(child, steps, depth + 1))
        named = any(i.kind == "name" or i.items for i in items)
        return Item("list", "", 0, path, tuple(items) if named else (), self.split(node))

    def place(self, node: Any) -> Place | None:
        """Read the field an expression names, looking through dereferences and indexes.

        @param node (Any): the expression.
        @return (Place | None): the field, or None when it is no field of a variable, a cast, or this.
        """
        fields: list[str] = []
        while node is not None:
            if node.type == "field_expression":
                name = node.child_by_field_name("field")
                if name is None or name.type != "field_identifier":
                    return None
                fields.append(self.text.node(name))
                node = node.child_by_field_name("argument")
            elif node.type in ("subscript_expression", "pointer_expression"):
                node = node.child_by_field_name("argument")
            elif node.type == "parenthesized_expression":
                node = node.named_child(0)
            else:
                break
        if node is None or not fields or node.type not in ("identifier", "this", "cast_expression"):
            return None
        at, name, base = self.text.offset(node.start_byte), "", None
        if node.type == "cast_expression":
            base = self.base(node.child_by_field_name("type"))
        elif node.type == "identifier":
            name = self.text.node(node)
            base = self.local("v" + name)
        return Place(base, name, at, tuple(reversed(fields))) if base is None or base.kind else None

    def scope(self, node: Any) -> None:
        """Open the scope a node holds and bind the parameters or the loop variable it declares.

        @param node (Any): the node.
        @return (None): nothing.
        """
        self.scopes.append((node.end_byte, []))
        if node.type == "for_range_loop":
            self.variables(node)
        held, own = node.child_by_field_name("declarator"), node if node.type == "catch_clause" else None
        while held is not None and node.type in ("function_definition", "lambda_expression"):
            own = held if held.type.endswith("function_declarator") else own
            held = _inner(held)
        listed = own.child_by_field_name("parameters") if own is not None else None
        for param in listed.named_children if listed is not None else []:
            if param.type in _PARAMETERS:
                self.variables(param)

    def typedef(self, node: Any) -> None:
        """Keep the names a typedef declares.

        @param node (Any): the type definition.
        @return (None): nothing.
        """
        base = self.base(node.child_by_field_name("type"))
        at = self.text.offset(node.start_byte)
        for i, declarator in enumerate(node.children_by_field_name("declarator")):
            name, wraps = _declared(declarator)
            if name is None:
                continue
            word = self.text.node(name)
            at = self.text.offset(name.start_byte) if i else at
            self.out.types[at] = _shaped(base, wraps)
            if not self.bind("n" + word, TypeRef("at", "", at)):
                self.out.names.setdefault(word, []).append(at)

    def record(self, node: Any) -> None:
        """Keep the fields of a struct, union, or class body, and whether an initializer can fill them by position.

        @param node (Any): the specifier.
        @return (None): nothing.
        """
        at, tag, body = (
            self.text.offset(node.start_byte),
            node.child_by_field_name("name"),
            node.child_by_field_name("body"),
        )
        word = self.text.node(tag) if tag is not None else ""
        ordered = not self.split(body) and all(c.type != "base_class_clause" for c in node.named_children)
        fields: list[tuple[str, TypeRef]] = []
        pending = list(reversed(body.named_children))
        while pending:
            child = pending.pop()
            if child.type.startswith("preproc_") and child.type not in _PLAIN_MEMBERS:
                pending.extend(reversed(child.named_children))
            if child.type in ("declaration", "function_definition"):
                name = _declared(child.child_by_field_name("declarator"))[0]
                ordered = ordered and (name is None or self.text.node(name) != word)
            elif child.type != "field_declaration":
                ordered = ordered and child.type in _PLAIN_MEMBERS
            else:
                ordered = ordered and not child.has_error
                fields.extend(self.members(child))
        index: dict[str, int] = {}
        for i, (name, _) in enumerate(fields):
            index.setdefault(name, i)
        self.out.types[at] = Record(fields, ordered, node.type == "union_specifier", index)
        if tag is not None and tag.type == "type_identifier" and not self.bind("t" + word, TypeRef("at", "", at)):
            self.out.tags.setdefault(word, []).append(at)

    def members(self, node: Any) -> Iterator[tuple[str, TypeRef]]:
        """List the data members one field declaration adds, an unnamed struct or union under the name "".

        @param node (Any): the field declaration.
        @return (Iterator[tuple[str, TypeRef]]): each member's name and type, without methods and static members.
        """
        written = node.child_by_field_name("type")
        base = self.base(written)
        declarators = node.children_by_field_name("declarator")
        if any(c.type == "storage_class_specifier" and self.text.node(c) == "static" for c in node.named_children):
            return
        if not declarators and base.kind == "at" and written.child_by_field_name("name") is None:
            yield "", base
        for declarator in declarators:
            name, wraps = _declared(declarator)
            if name is not None and not name.is_missing and wraps[:1] != ["("]:
                yield self.text.node(name), _shaped(base, wraps)

    def read(self, node: Any, role: str) -> None:
        """Keep what one captured node says.

        @param node (Any): the node.
        @param role (str): its capture name.
        @return (None): nothing.
        """
        while self.scopes and self.scopes[-1][0] <= node.start_byte:
            for key in self.scopes.pop()[1]:
                self.bound[key].pop()
        if role == "scope":
            self.scope(node)
        elif role == "variable":
            self.variables(node)
        elif role == "typedef":
            self.typedef(node)
        elif role == "record":
            self.record(node)
        elif role == "literal":
            self.initialized(self.base(node.child_by_field_name("type")), node.child_by_field_name("value"))
        elif role == "macro":
            body = node.child_by_field_name("value")
            name = self.text.node(node.child_by_field_name("name"))
            self.out.macros.setdefault(name, []).append(self.text.node(body).strip() if body is not None else "")
        elif role == "call":
            place = self.place(node.child_by_field_name("function"))
            if place is not None:
                self.out.calls.append((place, self.text.offset(node.start_byte), self.text.offset(node.end_byte)))
        elif node.child_by_field_name("operator").type == "=":
            value = self.item(node.child_by_field_name("right"))
            place = self.place(node.child_by_field_name("left")) if value.kind == "name" else None
            if place is not None:
                self.out.stores.append((place, value))


def read_pointers(query: Any, root: Any, text: Any, cpp: bool) -> Pointers:
    """Read the struct types of a C or C++ file, the values stored in their fields, and the calls through a field.

    @param query (Any): the compiled "pointers" query.
    @param root (Any): the root node.
    @param text (Any): the file text.
    @param cpp (bool): whether the file is C++.
    @return (Pointers): what the file says, with local names already bound to their types.
    """
    reader = _PointerReader(text, cpp)
    for node, role in _events(query, root):
        reader.read(node, role)
    return reader.out


class _Linker:
    def __init__(self, resolver: _Resolver) -> None:
        self.r = resolver
        self.pointers: dict[Any, Pointers] = {
            f: f.model.possible for f in resolver.files if isinstance(f.model.possible, Pointers)
        }
        self.emitters: dict[Any, Emitters] = {
            f: f.model.possible for f in resolver.files if isinstance(f.model.possible, Emitters)
        }
        self.by_base: dict[tuple[int, str], list[_File]] = {}
        self.holders: dict[tuple[str, str], list[_File]] = {}
        self.seen: dict[Any, set[Any]] = {}
        self.direct: dict[Any, list[Any]] = {}
        self.above: dict[Any, set[Any]] = {}
        self.bindings: dict[tuple[str, int], tuple[str, str, int] | None] = {}
        self.overloads: dict[Any, Counter[tuple[str, Any, Any]]] = {}
        for f, held in self.pointers.items():
            self.by_base.setdefault((f.root, posixpath.basename(f.path)), []).append(f)
            for kind in ("tags", "names", "variables", "macros"):
                for name in getattr(held, kind):
                    self.holders.setdefault((kind, name), []).append(f)

    def _edges(self, f: _File, how: str, found: Iterable[tuple[int, int, dict[str, _Sym]]]) -> list[ResolvedEdge]:
        """Link the code around each triggering call to the functions it may run, up to MAX_POSSIBLE for one call.

        @param f (_File): the file.
        @param how (str): the resolution, "event" or "field".
        @param found (Iterable[tuple[int, int, dict[str, _Sym]]]): each call's start and end, and its targets by id.
        @return (list[ResolvedEdge]): the edges; a call with more targets adds a notice to the file.
        """
        calls: dict[tuple[int, int], CallSite] = {(c.span.start, c.span.end): c for c in f.model.calls}
        out: list[ResolvedEdge] = []
        for start, end, targets in found:
            call = calls.get((start, end))
            if call is None:
                continue
            caller = f.model.declarations[call.caller].id if call.caller is not None else f.model.id
            for target in list(targets)[:MAX_POSSIBLE]:
                out.append(ResolvedEdge(f.sid, caller, "MAY_CALL", target, call.span, call.excerpt, how))
            if len(targets) > MAX_POSSIBLE:
                line = call.span.line
                total = len(targets)
                message = f"line {line} may call {total} functions; MAY_CALL links the first {MAX_POSSIBLE}"
                f.model.notices.append(CodeNotice(path=f.sid, line=line, code="possible_calls_cut", message=message))
        return out

    def _function(self, f: _File, at: int, name: str) -> _Sym | None:
        """The one named function a name written as a value stands for.

        @param f (_File): the file.
        @param at (int): where it is written.
        @param name (str): the name or path.
        @return (_Sym | None): the function, or None, also when a C++ name is overloaded.
        """
        found = self.r._resolve(f, at, name)
        sym = found[0] if found is not None and found[0].kind in _CALLED else None
        if sym is not None and sym.file.r.get("implicit"):
            if sym.file not in self.overloads:
                self.overloads[sym.file] = Counter((s.name, s.parent, s.owner) for s in sym.file.syms)
            return sym if self.overloads[sym.file][(sym.name, sym.parent, sym.owner)] == 1 else None
        return sym

    def _variable(self, f: _File, at: int, name: str) -> tuple[str, str, int] | None:
        """Settle which variable a name stands for: the scope that binds it, through the imports of an exported one.

        @param f (_File): the file.
        @param at (int): where it is used.
        @param name (str): the name.
        @return (tuple[str, str, int] | None): the kind, file, and offset of its one declaration, or None.
        """
        key = self._bound(f, at, name)
        regions = self.emitters[f].hoisted.get(name, ())
        if key is not None and any(a <= at < b and not (key[1] == f.sid and a <= key[2] < b) for a, b in regions):
            return None
        return key

    def _bound(self, f: _File, at: int, name: str) -> tuple[str, str, int] | None:
        """Find what binds a name in the nearest scope, past the loop headers and switch cases that ended before it.

        @param f (_File): the file.
        @param at (int): where it is used.
        @param name (str): the name.
        @return (tuple[str, str, int] | None): the kind, file, and offset of its one declaration, or None.
        """
        until = self.emitters[f].until
        scope = self.r._scope_at(f, at)
        while scope is not None:
            entries = [(k, v) for k, v in scope.names.get(name, []) if k != "sym" or v.kind != "method"]
            held = [v for k, v in entries if k == "var"]
            within = [b.span.start for b in held if b.span.start <= at < until.get(b.span.start, 0)]
            if within:
                return "var", f.sid, max(within)
            left = [b for b in held if b.span.start not in until]
            others = len(held) < len(entries)
            if others or any(b.kind != "write" or len(left) == len(held) for b in left):
                found = None if any(k == "sym" for k, _ in entries) else self.r._imports(f, entries, False)
                if found is not None or any(k == "sym" for k, _ in entries):
                    return self._binding(found[1]) if found is not None and found[0] == "var" else None
                if left:
                    return self._binding((f, left))
                return ("import", f.sid, entries[0][1].span.start) if len(entries) == 1 else None
            scope = scope.parent
        return None

    def _binding(self, held: tuple[_File, list[Any]]) -> tuple[str, str, int] | None:
        """Tell a variable from every other by where it is declared.

        @param held (tuple[_File, list[Any]]): the file and what binds the name there.
        @return (tuple[str, str, int] | None): the kind, file, and offset, or None when it is not declared once.
        """
        until = self.emitters[held[0]].until if held[0] in self.emitters else {}
        where = held[0].sid, held[1][0].span.start
        if where not in self.bindings:
            starts = {b.span.start for b in held[1] if b.kind != "write" and b.span.start not in until}
            self.bindings[where] = ("var", held[0].sid, starts.pop()) if len(starts) == 1 else None
        return self.bindings[where]

    def _ancestors(self, cls: _Sym) -> set[Any]:
        """The classes a class is built from.

        @param cls (_Sym): the class.
        @return (set[Any]): the class and its base classes, up to 64 in all.
        """
        if cls not in self.above:
            seen: dict[Any, None] = {}
            pending = [cls]
            while pending and len(seen) < 64:
                current = pending.pop(0)
                if current not in seen:
                    seen[current] = None
                    pending.extend(self.r._supers(current))
            self.above[cls] = set(seen)
        return self.above[cls]

    def _emitter(self, f: _File, at: int, text: str) -> tuple[tuple[str, str, Any] | None, _Sym | None]:
        """Settle which emitter an expression names: a variable, or a field of a class.

        @param f (_File): the file.
        @param at (int): where it is written.
        @param text (str): the expression.
        @return (tuple[tuple[str, str, Any] | None, _Sym | None]): a key that only the same variable or field has, or
            None, and the class of the object whose field it is, or None for a variable.
        """
        segs = self.r._segments(f, text)
        if len(segs) < 2:
            return self._variable(f, at, segs[0]) if segs and segs[0] not in f.selfs else None, None
        receiver = self.r._receiver(f, at, segs[:-1], 0)
        if receiver is None or receiver[0] not in ("obj", "mod"):
            return None, None
        if receiver[0] == "mod":
            found = self.r._step(receiver, segs[-1], False, f)
            return self._binding(found[1]) if found is not None and found[0] == "var" else None, None
        if segs[-1].startswith("#"):
            owner = self.r._class_at(f, at)
            return ("field", owner.id, segs[-1]) if owner is not None else None, owner
        held = any(segs[-1] in cls.fields for cls in self._ancestors(receiver[1]))
        return ("field", "", segs[-1]) if held else None, receiver[1]

    def _in_line(self, cls: _Sym | None, other: _Sym | None) -> bool:
        """Tell whether one object can be of both classes, so that they share its emitter field: one extends the other.

        @param cls (_Sym | None): one class.
        @param other (_Sym | None): the other class.
        @return (bool): True when they can.
        """
        if cls is None or other is None:
            return False
        return cls in self._ancestors(other) or other in self._ancestors(cls)

    def events(self) -> list[ResolvedEdge]:
        """Link each emit call to the named functions registered for its event on the same emitter.

        @return (list[ResolvedEdge]): the edges, file by file.
        """
        emitted = {call[2] for held in self.emitters.values() for call in held.calls if call[0] == "emit"}
        handlers: dict[Any, dict[tuple[_Sym | None, str], _Sym]] = {}
        for f, held in self.emitters.items():
            for verb, emitter, event, handler, at, _ in held.calls:
                if verb == "emit" or event not in emitted:
                    continue
                key, cls = self._emitter(f, at, emitter)
                target = self._function(f, at, handler) if key is not None else None
                if target is not None:
                    handlers.setdefault((key, event), {}).setdefault((cls, target.id), target)
        reached: dict[Any, dict[str, _Sym]] = {}

        def reach(key: Any, cls: _Sym | None, event: str) -> dict[str, _Sym]:
            """The handlers one emit may run: those of the same variable, or of a class in line with the emitter's.

            @param key (Any): the emitter's key, or None.
            @param cls (_Sym | None): the class whose field emits, or None for a variable.
            @param event (str): the event.
            @return (dict[str, _Sym]): the functions by id, in the order they are registered.
            """
            slot = key, cls, event
            if slot not in reached:
                reached[slot] = {
                    eid: target
                    for (other, eid), target in handlers.get((key, event), {}).items()
                    if cls is other or self._in_line(cls, other)
                }
            return reached[slot]

        out: list[ResolvedEdge] = []
        for f, held in self.emitters.items():
            fired = [
                (at, end, reach(*self._emitter(f, at, emitter), event))
                for verb, emitter, event, _, at, end in held.calls
                if verb == "emit"
            ]
            out += self._edges(f, "event", fired)
        return out

    def _visible(self, f: _File) -> set[Any]:
        """The C and C++ files a file includes, directly or through others. An include that no folder settles names the
        one file of the root whose path ends with it.

        @param f (_File): the file.
        @return (set[Any]): the files, with the file itself.
        """
        if f not in self.seen:
            seen, pending = {f}, [f]
            while pending:
                fresh = [other for other in self._included(pending.pop()) if other not in seen]
                seen.update(fresh)
                pending += fresh
            self.seen[f] = seen
        return self.seen[f]

    def _included(self, f: _File) -> list[Any]:
        """The C and C++ files a file includes directly.

        @param f (_File): the file.
        @return (list[Any]): the files, each once.
        """
        if f not in self.direct:
            out: dict[Any, None] = {}
            for ref in f.model.modules:
                spec = ref.specifier
                found = self.r._files(f, spec, ref.relative)
                if not found and not spec.startswith(".") and (ref.relative or "/" in spec):
                    held = self.by_base.get((f.root, posixpath.basename(spec)), [])
                    found = [o for o in held if f"/{o.path}".endswith(f"/{spec}")]
                if len(found) == 1 and found[0] in self.pointers:
                    out[found[0]] = None
            self.direct[f] = list(out)
        return self.direct[f]

    def _holding(self, origin: _File, f: _File, kind: str, name: str) -> list[Any]:
        """The files that define a name a file can see: the file itself, else the ones it or the origin includes.

        @param origin (_File): the file whose code needs the name.
        @param f (_File): the file the name is written in.
        @param kind (str): "tags", "names", "variables", or "macros".
        @param name (str): the name.
        @return (list[Any]): the files.
        """
        held = self.holders.get((kind, name), [])
        if name in getattr(self.pointers[f], kind):
            return [f]
        return [o for o in held if o in self._visible(f) or o in self._visible(origin)]

    def _definition(self, origin: _File, f: _File, ref: TypeRef) -> _RecordKey | None:
        """Find the one struct or typedef a written type names.

        @param origin (_File): the file whose code needs the type.
        @param f (_File): the file the type is written in.
        @param ref (TypeRef): the type.
        @return (_RecordKey | None): the file and offset of its definition, or None.
        """
        if ref.kind == "at":
            return f, ref.at
        if ref.kind == "name" and f.r.get("implicit"):
            found = self.r._type(f, ref.at, ref.name)
            sym = found[0] if found is not None else None
            seen = sym is not None and (sym.file in self._visible(f) or sym.file in self._visible(origin))
            return (sym.file, sym.decl.span.start) if sym is not None and seen else None
        kind = "tags" if ref.kind == "tag" else "names"
        found = [
            (o, at)
            for o in self._holding(origin, f, kind, ref.name)
            for at in getattr(self.pointers[o], kind)[ref.name]
        ]
        same = {
            (e.kind, e.name, e.dims, e.direct) if isinstance(e := self.pointers[o].types[at], TypeRef) else at
            for o, at in found
        }
        alike = len(same) == 1 and all(isinstance(key, tuple) and key[0] == "tag" for key in same)
        return found[0] if len(found) == 1 or (found and alike) else None

    def _type(self, origin: _File, f: _File, ref: TypeRef) -> _Found:
        """Follow a written type through typedefs.

        @param origin (_File): the file whose code needs the type.
        @param f (_File): the file the type is written in.
        @param ref (TypeRef): the type.
        @return (_Found): the struct as its file and offset, "scalar", or None when unknown; how many arrays hold it;
            and whether they hold it rather than a pointer to it.
        """
        dims, direct = 0, True
        for _ in range(_DEPTH):
            if direct:
                dims, direct = dims + ref.dims, ref.direct
            if ref.kind in ("", _SCALAR):
                return ref.kind or None, dims, direct
            found = self._definition(origin, f, ref)
            entry = (
                self.pointers[found[0]].types.get(found[1]) if found is not None and found[0] in self.pointers else None
            )
            if found is None or entry is None:
                break
            if isinstance(entry, Record):
                return found, dims, direct
            f, ref = found[0], entry
        return None, dims, direct

    def _member(self, record: Any, name: str) -> tuple[_RecordKey, int, TypeRef] | None:
        """Find a field of a struct, also inside its unnamed structs and unions.

        @param record (Any): the struct, or anything else for no field.
        @param name (str): the field name.
        @return (tuple[_RecordKey, int, TypeRef] | None): the struct that declares it, its position in the outer struct
            or -1 inside an unnamed one, and its type.
        """
        pending = [record] if isinstance(record, tuple) else []
        for current in pending:
            held = self.pointers[current[0]].types[current[1]]
            if not isinstance(held, Record):
                continue
            at = held.index.get(name)
            if name and at is not None:
                return current, at if current is record else -1, held.fields[at][1]
            pending.extend((current[0], ref.at) for other, ref in held.fields if not other)
        return None

    def _root(self, f: _File, place: Place) -> tuple[Any, tuple[str, ...]]:
        """Settle the struct a field expression starts from: a declared local, a member of the C++ class around it, or a
        variable at the top level of this file or one it includes, unless the class has a base that may hold the name.

        @param f (_File): the file.
        @param place (Place): the expression.
        @return (tuple[Any, tuple[str, ...]]): the struct as its file and offset, or anything else when it is not
            settled, and the fields to follow from it.
        """
        if place.base is not None:
            return self._type(f, f, place.base)[0], place.fields
        cls = self.r._class_at(f, place.at) if f.r.get("implicit") else None
        known = cls is not None and cls.file in self.pointers
        here = (cls.file, cls.decl.span.start) if cls is not None and known else None
        here = here if here is not None and here[1] in self.pointers[here[0]].types else None
        if not place.name:
            return here, place.fields
        if self._member(here, place.name) is not None:
            return here, (place.name, *place.fields)
        if cls is not None and cls.bases:
            return None, place.fields
        held = self._holding(f, f, "variables", place.name)
        kinds = {self._type(f, o, ref)[0] for o in held for ref in self.pointers[o].variables[place.name]}
        return kinds.pop() if len(kinds) == 1 else None, place.fields

    def _slot(self, f: _File, place: Place) -> tuple[Any, int, str] | None:
        """Settle which field of which struct type an expression names, from declared types.

        @param f (_File): the file.
        @param place (Place): the expression.
        @return (tuple[Any, int, str] | None): the struct's file and offset and the field, or None.
        """
        record, names = self._root(f, place)
        for i, name in enumerate(names):
            found = self._member(record, name)
            if found is None:
                return None
            if i == len(names) - 1:
                return (*found[0], name)
            record = self._type(f, found[0][0], found[2])[0]
        return None

    def _expands(self, f: _File, name: str) -> bool | None:
        """Tell whether a name is a macro, and one that may stand for several values.

        @param f (_File): the file.
        @param name (str): the name.
        @return (bool | None): None for no macro, else whether a comma is in what it stands for.
        """
        found = None
        for _ in range(_DEPTH):
            bodies = {b for o in self._holding(f, f, "macros", name) for b in self.pointers[o].macros[name]}
            if not bodies:
                return found
            found = any("," in body for body in bodies)
            if found or len(bodies) > 1:
                return found
            name = bodies.pop()
        return True

    def _give(self, f: _File, kind: _Found, slot: Any, item: Item, out: _Stored) -> bool:
        """Store one initializer in an object of a type.

        @param f (_File): the file.
        @param kind (_Found): the object's type.
        @param slot (Any): the struct field the object is, or None.
        @param item (Item): the initializer.
        @param out (_Stored): the functions stored in fields, appended to.
        @return (bool): whether the initializer surely fills this object and nothing else.
        """
        record, dims, direct = kind
        whole = dims > 0 or (direct and isinstance(record, tuple))
        if item.kind == "list":
            if dims:
                self._elements(f, (record, dims - 1, direct), slot, item, out)
            elif whole:
                self._fields(f, record, item, out)
            elif item.items and item.items[0].path is None and item.items[0].kind != "list":
                self._give(f, kind, slot, item.items[0], out)
            return True
        if item.kind == "name":
            several = self._expands(f, item.text)
            named = several is None and item.text not in self.pointers[f].variables
            target = self._function(f, item.at, item.text) if named else None
            if target is not None and not whole:
                out.extend([(slot, target)] if slot is not None else [])
                return True
            if several or target is not None:
                return False
        known = record is not None or not direct
        text = item.kind == "string" and dims == 1 and direct and record == _SCALAR
        return item.kind == "whole" or text or (item.kind != "macro" and known and not whole)

    def _reach(self, f: _File, kind: _Found, path: tuple[str, ...], slot: Any, item: Item, out: _Stored) -> None:
        """Store an initializer in the part of an object its designators name.

        @param f (_File): the file.
        @param kind (_Found): the object's type.
        @param path (tuple[str, ...]): the designators.
        @param slot (Any): the struct field the object is, or None.
        @param item (Item): the initializer.
        @param out (_Stored): the functions stored in fields, appended to.
        @return (None): nothing.
        """
        for step in path:
            record, dims, direct = kind
            if step == "[" and dims:
                kind = (record, dims - 1, direct)
                continue
            found = self._member(record, step) if not dims and direct else None
            if found is None:
                return
            kind, slot = self._type(f, found[0][0], found[2]), (*found[0], step)
        self._give(f, kind, slot, item, out)

    def _elements(self, f: _File, kind: _Found, slot: Any, listed: Item, out: _Stored) -> None:
        """Store the initializers of an array, up to one that leaves out the braces of its element.

        @param f (_File): the file.
        @param kind (_Found): the element type.
        @param slot (Any): the struct field the array is, or None.
        @param listed (Item): the brace list.
        @param out (_Stored): the functions stored in fields, appended to.
        @return (None): nothing.
        """
        whole = kind[1] > 0 or (kind[2] and isinstance(kind[0], tuple))
        for item in listed.items:
            path = item.path or ("[",)
            if path[0] != "[":
                return
            bare = item.kind in ("value", "string") or (item.kind == "name" and self._expands(f, item.text) is None)
            if whole and bare and len(path) == 1:
                return
            self._reach(f, kind, path[1:], slot, item, out)

    def _fields(self, f: _File, record: _RecordKey, listed: Item, out: _Stored) -> None:
        """Store the initializers of a struct, by designator, or by position while each one surely fills one field.

        @param f (_File): the file.
        @param record (_RecordKey): the struct.
        @param listed (Item): the brace list.
        @param out (_Stored): the functions stored in fields, appended to.
        @return (None): nothing.
        """
        held = self.pointers[record[0]].types[record[1]]
        if not isinstance(held, Record):
            return
        fields = held.fields[:1] if held.union else held.fields
        placed: _Stored = []
        at: int | None = 0
        for item in listed.items:
            if item.path is not None:
                found = self._member(record, item.path[0]) if item.path else None
                self._reach(f, (record, 0, True), item.path, None, item, out)
                at = found[1] + 1 if found is not None and found[1] >= 0 and len(item.path) == 1 else None
            elif at is not None and held.ordered and not listed.split:
                if at >= len(fields):
                    placed, at = [], None
                    continue
                name, ref = fields[at]
                slot = (*record, name) if name else None
                at = at + 1 if self._give(f, self._type(f, record[0], ref), slot, item, placed) else None
        out.extend(placed)

    def fields(self) -> list[ResolvedEdge]:
        """Link each call through a struct field to the functions stored in that field of that struct type.

        @return (list[ResolvedEdge]): the edges, file by file.
        """
        stored: dict[Any, dict[str, _Sym]] = {}
        for f, held in self.pointers.items():
            found: _Stored = []
            for target, item in held.stores:
                if isinstance(target, TypeRef):
                    self._give(f, self._type(f, f, target), None, item, found)
                    continue
                slot = self._slot(f, target)
                if slot is not None:
                    self._give(f, (_SCALAR, 0, True), slot, item, found)
            for slot, sym in found:
                stored.setdefault(slot, {}).setdefault(sym.id, sym)
        names = {slot[2] for slot in stored}
        out: list[ResolvedEdge] = []
        for f, held in self.pointers.items():
            calls = [(self._slot(f, place), at, end) for place, at, end in held.calls if place.fields[-1] in names]
            out += self._edges(f, "field", [(at, end, stored.get(slot, {})) for slot, at, end in calls])
        return out


def possible_calls(resolver: _Resolver) -> list[ResolvedEdge]:
    """Link calls whose target depends on what ran before, through event names and struct fields, with MAY_CALL.

    @param resolver (_Resolver): the resolver, which has linked every settled call.
    @return (list[ResolvedEdge]): the edges, each attributed to the file that holds the triggering call.
    """
    linker = _Linker(resolver)
    return [*linker.events(), *linker.fields()]
