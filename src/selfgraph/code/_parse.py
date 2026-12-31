from __future__ import annotations

import importlib
import posixpath
import re
import unicodedata
from bisect import bisect_left
from collections.abc import Callable, Iterable
from functools import cache, partial
from importlib import resources
from typing import TYPE_CHECKING, Any, cast

from ..ids import _has_control
from ..models import CodeNotice
from ._go import read_types
from ._languages import DATA, LANGUAGES, tables
from ._model import Binding, CallSite, Declaration, FileModel, ModuleRef, Reference, Request, Route, SourceFile, Span
from ._possible import read_emitters, read_pointers
from ._resolve import _ARROW, _ELEMS, _NULLS, _close, _split_top, clean_type, shape_type

if TYPE_CHECKING:
    from tree_sitter import Language, Node, Query

__all__ = ["available", "parse_file"]

_EXITS = frozenset({"return_statement", "raise_statement", "throw_statement", "continue_statement", "break_statement"})
_BLOCKS = ("block", "statement_block")
_SPREADS = ("spread_element", "list_splat", "dictionary_splat", "keyword_argument")
_LIMITS = DATA["excerpts"]
_WRAPPING = ("typescript", "tsx", "javascript")
_WRAP_DEPTH = 64
_WRAPPERS = (
    "parenthesized_expression",
    "non_null_expression",
    "as_expression",
    "satisfies_expression",
    "type_assertion",
)
_LINKS = ("identifier", "this", "super", "member_expression", "subscript_expression", "call_expression")
_CALLED_FIELD = {"call_expression": "function", "new_expression": "constructor"}
_METHOD_OWNERS = frozenset(DATA["method_owners"])
_EXPORTS = re.compile(r"(?:module\.)?exports(?=$|[.\[])")
_NAME_TYPES = ("identifier", "simple_identifier", "type_identifier", "word", "object_reference")
_DECLARATOR_NAMES = ("identifier", "field_identifier", "operator_name")
_WS = re.compile(r"\s+")
_DOTS = re.compile(r" ?(\?\.|\.|::|->) ?")
_GENERICS = re.compile(r"<[^<>]*>")
_QUOTES = {'"': '"', "'": "'", "`": "`", "<": ">"}
_FILE_NOTICES = 20
_NAME = re.compile(r"(?a)^[$@]?[A-Za-z_][A-Za-z0-9_$]*$")
_PATH = re.compile(r"(?a)^[$@]?[A-Za-z_][A-Za-z0-9_$]*(?:(?:\.|->|::|\?\.)[A-Za-z_$#][A-Za-z0-9_$]*)*$")
_BASES = ("reference.class", "reference.implementation", "reference.interface")
_HTTP = DATA["http"]
_PARAM = re.compile(r"(?a):(\w+)|<(?:\w+:)?(\w+)>|\{(\w+):[^/]+\}")
_VERB_PATH = re.compile(r"([A-Z]+) +(/.*)", re.S)
_CHAIN_VERBS = ("get", "post", "put", "patch", "delete")
_ORIGIN = re.compile(r"(?:[A-Za-z][A-Za-z0-9+.-]*:)?//[^/?#]*")
_UNTIL_QUERY = re.compile(r"[^?#]*")
_CLOSER = re.compile(r"(?<=[^\s{;])(?<!->)(?<!\*/)[ \t](?=\})")
_HOLDERS = {"pair": "key", "variable_declarator": "name", "assignment_expression": "left"}
_DIRECTIVE = re.compile(r"[ \t]*#[ \t]*(if|ifdef|ifndef|elif|elifdef|elifndef|else|endif)(?![A-Za-z0-9_])")
_USING = re.compile(
    r"using[ \t\r\n]+((?:[A-Za-z_][A-Za-z0-9_]*[ \t\r\n]*::[ \t\r\n]*)+([A-Za-z_][A-Za-z0-9_]*))[ \t\r\n]*;"
)


@cache
def _grammar(language: str) -> tuple[Language, Query] | None:
    """Load a language's tree-sitter grammar and its capture query, or None when the grammar is not installed.

    @param language (str): the language id.
    @return (tuple[Language, Query] | None): a (Language, Query) pair, or None.
    """
    spec = LANGUAGES[language]["grammar"]
    try:
        import tree_sitter

        module = importlib.import_module(spec["module"])
    except ImportError:
        return None
    lang = tree_sitter.Language(getattr(module, spec["function"])())
    t = tables(language)
    parts = []
    for name, key in (("decl", "declarations"), ("call", "calls"), ("import", "imports")):
        nodes = [node for node in t.get(key, {}) if lang.id_for_node_kind(node, True)]
        plain = [node for node in nodes if not isinstance(t[key][node], dict) or "patterns" not in t[key][node]]
        if plain:
            parts.append("[" + " ".join(f"({node})" for node in plain) + "] @" + name)
        parts.extend(pattern for node in nodes if node not in plain for pattern in t[key][node]["patterns"])
    return lang, tree_sitter.Query(lang, "\n".join(parts))


@cache
def _queries(language: str, key: str = "queries") -> Query | None:
    """Load the queries call resolution reads for a language: the grammar packages' own query files it names, and the
    repository's.

    @param language (str): the language id.
    @param key (str): the resolution table's entry that lists them, "queries" or "possible".
    @return (Query | None): the compiled query, or None when the language names none.
    """
    import tree_sitter

    sources: list[str] = []
    for name in tables(language).get("resolve", {}).get(key, []):
        if "/" in name:
            owner, file = name.split("/", 1)
            try:
                found = resources.files(LANGUAGES[owner]["grammar"]["module"]).joinpath("queries", file)
                sources.append(found.read_text("utf-8"))
            except (ImportError, OSError):
                continue
        else:
            sources.append(resources.files(__package__).joinpath("queries", name + ".scm").read_text("utf-8"))
    return tree_sitter.Query(_grammar(language)[0], "\n".join(sources)) if sources else None


def available(language: str) -> bool:
    """Report whether a language's grammar is installed.

    @param language (str): the language id.
    @return (bool): True when the grammar loads.
    """
    return LANGUAGES[language]["grammar"] is not None and _grammar(language) is not None


class _Text:
    def __init__(self, text: str, data: bytes) -> None:
        self.text = text
        self.data = data
        self.cont = None if len(text) == len(data) else [m.start() for m in re.finditer(rb"[\x80-\xbf]", data)]
        self.line_starts = [0, *(m.end() for m in re.finditer("\n", text))]

    def offset(self, byte: int) -> int:
        """Turn a UTF-8 byte offset into a character offset.

        @param byte (int): the byte offset.
        @return (int): the character offset.
        """
        return byte if self.cont is None else byte - bisect_left(self.cont, byte)

    def node(self, node: Node) -> str:
        """The text a syntax node covers.

        @param node (Node): the node.
        @return (str): its text.
        """
        return self.data[node.start_byte : node.end_byte].decode("utf-8")

    def span(self, node: Node, last: Node | None = None) -> Span:
        """Where a syntax node sits, or the run from it to the end of another, in characters and 1-based lines and
        columns.

        @param node (Node): the node.
        @param last (Node | None): the node the span ends with, None for the node itself.
        @return (Span): its span.
        """
        final = node if last is None else last
        start, end = self.offset(node.start_byte), self.offset(final.end_byte)
        row, end_row = node.start_point[0], final.end_point[0]
        return Span(
            start=start,
            end=end,
            line=row + 1,
            column=start - self.line_starts[row] + 1,
            end_line=end_row + 1,
            end_column=end - self.line_starts[end_row] + 1,
        )


def _clean(text: str, limit: int) -> str:
    """Collapse whitespace runs to one space, trim, and cut to a length.

    @param text (str): the text.
    @param limit (int): the most characters to keep.
    @return (str): the cleaned text.
    """
    return _WS.sub(" ", text).strip()[:limit]


def _first_of(node: Node, types: tuple[str, ...] | list[str]) -> Node | None:
    """The first named child of one of the given types.

    @param node (Node): the parent node.
    @param types (tuple[str, ...] | list[str]): the node types.
    @return (Node | None): the child, or None.
    """
    for child in node.named_children:
        if child.type in types:
            return child
    return None


def _descendant(node: Node | None, types: tuple[str, ...], depth: int = 0) -> Node | None:
    """The first node of one of the given types at or below a node, depth first, at most six levels down.

    @param node (Node | None): the node to search from.
    @param types (tuple[str, ...]): the node types.
    @param depth (int): the current depth.
    @return (Node | None): the node found, or None.
    """
    if node is None or depth > 6:
        return None
    if node.type in types:
        return node
    for child in node.named_children:
        found = _descendant(child, types, depth + 1)
        if found is not None:
            return found
    return None


def _inner(declarator: Node) -> Node | None:
    """The declarator a C or C++ declarator wraps: its declarator field, or a reference declarator's operand.

    @param declarator (Node): the declarator node.
    @return (Node | None): the wrapped declarator, or None.
    """
    inner = declarator.child_by_field_name("declarator")
    if inner is None and declarator.type == "reference_declarator" and declarator.named_children:
        inner = declarator.named_children[-1]
    return inner


def _identifier(node: Node) -> Node | None:
    """Find the node that names a declaration: its name field, its declarator chain, or a leading identifier.

    @param node (Node): the declaration node.
    @return (Node | None): the name node, or None.
    """
    name = node.child_by_field_name("name")
    while name is not None and name.type == "qualified_identifier" and name.child_by_field_name("name") is not None:
        name = name.child_by_field_name("name")
    if name is not None:
        return name
    declarator = node.child_by_field_name("declarator")
    while declarator is not None:
        if declarator.type in _DECLARATOR_NAMES:
            return declarator
        if declarator.type == "qualified_identifier":
            qualified = declarator.child_by_field_name("name")
            while qualified is not None and qualified.type == "qualified_identifier":
                inner = qualified.child_by_field_name("name")
                if inner is None:
                    break
                qualified = inner
            if qualified is not None:
                return qualified
        declarator = _inner(declarator)
    return _first_of(node, _NAME_TYPES)


def _last_segment(text: str) -> str:
    """The last name of a dotted or "::" path, without type arguments, pointers, or references.

    @param text (str): the path, such as "std::vector<T>" or "pkg.Type".
    @return (str): the last name, or "".
    """
    while True:
        stripped = _GENERICS.sub("", text)
        if stripped == text:
            break
        text = stripped
    parts = [part for part in re.split(r"::|\.", text.strip()) if part]
    return parts[-1].strip("*& ") if parts else ""


def _owner_type(language: str, node: Node, text: _Text) -> str | None:
    """The type a function belongs to without being nested in it: a Go receiver, a Rust impl, a C++ qualified name.

    @param language (str): the language id.
    @param node (Node): the function declaration node.
    @param text (_Text): the file text.
    @return (str | None): the type name, or None.
    """
    found = ""
    if language == "go" and node.type == "method_declaration":
        receiver = node.child_by_field_name("receiver")
        param = _first_of(receiver, ("parameter_declaration",)) if receiver is not None else None
        kind = param.child_by_field_name("type") if param is not None else None
        named = _descendant(kind, ("type_identifier",))
        found = text.node(named) if named is not None else ""
    elif language == "rust":
        parent = node.parent
        impl = parent.parent if parent is not None and parent.type == "declaration_list" else None
        kind = impl.child_by_field_name("type") if impl is not None and impl.type == "impl_item" else None
        while kind is not None and kind.type in ("reference_type", "pointer_type"):
            kind = kind.child_by_field_name("type")
        found = _last_segment(text.node(kind)) if kind is not None else ""
    elif language in ("c", "cpp"):
        qualified = node.child_by_field_name("name") or node.child_by_field_name("declarator")
        while qualified is not None and qualified.type != "qualified_identifier":
            qualified = _inner(qualified)
        if qualified is not None:
            words = _WS.split(_GENERICS.sub("", text.node(qualified)).strip())
            found = ".".join(part for part in words[-1].split("::")[:-1] if part)
    elif language == "kotlin" and node.type == "function_declaration":
        for i, child in enumerate(node.children):
            if node.field_name_for_child(i) == "name":
                break
            if child.type == "user_type":
                found = _last_segment(text.node(child))
                break
    return found or None


def _spelled(node: Node, text: _Text) -> str:
    """The text of a name on one line, without its comments and the space around its dots.

    @param node (Node): the name's node, such as a member expression.
    @param text (_Text): the file text.
    @return (str): the name.
    """
    data, at, parts, pending = text.data, node.start_byte, [], [node]
    while pending:
        current = pending.pop()
        if current.type == "comment":
            parts.append(data[at : current.start_byte])
            at = current.end_byte
        else:
            pending.extend(reversed(current.children))
    name = b" ".join([*parts, data[at : node.end_byte]]).decode("utf-8")
    return re.sub(r"[ \t\r\n\f\v]+", " ", re.sub(r"[ \t\r\n\f\v]*(\??\.)[ \t\r\n\f\v]*", r"\1", name))


def _holder(node: Node, text: _Text) -> str:
    """The dotted name of the variable, assignment, or keys that hold the object literal a method is written in.

    @param node (Node): the method node.
    @param text (_Text): the file text.
    @return (str): the name, such as "a" for const a = { act() {} }, or "" when nothing names the object.
    """
    parts: list[str] = []
    current = node.parent
    while current is not None and current.type == "object" and current.parent is not None:
        holder = current.parent
        key = holder.child_by_field_name(_HOLDERS[holder.type]) if holder.type in _HOLDERS else None
        if key is None:
            return ""
        parts.append(_spelled(key, text))
        if holder.type != "pair":
            return ".".join(reversed(parts))
        current = holder.parent
    return ""


def _definition_head(t: dict[str, Any], rule: dict[str, Any], node: Node) -> tuple[Any, Any] | None:
    """Follow a definition's head, such as Julia's f(x) in f(x) = x, through its wrappers to the node that names it.

    @param t (dict[str, Any]): the language tables.
    @param rule (dict[str, Any]): the head rule: the wrapper types to go "through", the name types it accepts as
        "names", and whether a "call" must hold the name.
    @param node (Node): the declaration node.
    @return (tuple[Any, Any] | None): the name node (None when the head names nothing) and the call that holds it (None
        when there is none), or None when the node declares nothing.
    """
    current = node.named_child(0)
    while current is not None and current.type in rule["through"]:
        current = current.named_child(0)
    call = current if current is not None and current.type in t["calls"] else None
    if call is not None:
        current = call.named_child(0)
    elif rule.get("call"):
        return None
    return (current if current is not None and current.type in rule["names"] else None), call


def _declaration(t: dict[str, Any], node: Node, text: _Text) -> tuple[str, str, Any] | None:
    """Decide whether a node declares something, returning its kind, its name, and the call that names it.

    @param t (dict[str, Any]): the language tables.
    @param node (Node): a captured node.
    @param text (_Text): the file text.
    @return (tuple[str, str, Any] | None): the kind, the name as written ("" when nothing names it), and the head call
        that is part of the declaration rather than a call (or None), or None when the node declares nothing.
    """
    elixir = t.get("elixir")
    if elixir is not None:
        if node.type != elixir["call"]:
            return None
        target = node.child_by_field_name("target")
        args = _first_of(node, ("arguments",))
        head = args.named_children[0] if args is not None and args.named_children else None
        word = (target.text or b"").decode("utf-8") if target is not None else ""
        if head is None:
            return None
        if word in elixir["modules"]:
            return "namespace", text.node(head), None
        if word in elixir["functions"]:
            return "function", text.node(head.child_by_field_name("target") or head), head
        return None
    spec = t["declarations"].get(node.type)
    if spec is None:
        return None
    if isinstance(spec, str):
        spec = cast(dict[str, Any], {"kind": spec})
    outer: Node | None = node
    for within in spec.get("within", []):
        outer = outer.parent if outer is not None else None
        if outer is None or outer.type != within:
            return None
    if "requires" in spec and node.child_by_field_name(spec["requires"]) is None:
        return None
    kind = spec.get("kind")
    if "field" in spec:
        child = node.child_by_field_name(spec["field"])
        kind = spec["kinds"].get(child.type if child is not None else "", kind)
    for child in node.children:
        if not child.is_named and child.type in spec.get("tokens", {}):
            kind = spec["tokens"][child.type]
            break
    if kind is None:
        return None
    call = None
    if "head" in spec:
        found = _definition_head(t, spec["head"], node)
        if found is None:
            return None
        name, call = found
    elif "name" in spec:
        name = node
        for field in spec["name"].split("."):
            name = name.child_by_field_name(field) if name is not None else None
        if name is not None and name.type == "string":
            name = name.named_children[0]
    elif "name_types" in spec:
        name = _first_of(node, spec["name_types"])
    else:
        name = _identifier(node)
    return kind, spec.get("prefix", "") + text.node(name) if name is not None else "", call


def _listed_exports(t: dict[str, Any], root: Node, text: _Text) -> set[str] | None:
    """Read the names a file exports away from their declarations: Python's __all__, or export {a} and module.exports.

    @param t (dict[str, Any]): the language tables, whose "exports" entry says what the language lists.
    @param root (Node): the file's root node.
    @param text (_Text): the file text.
    @return (set[str] | None): the names, or None when the file has no list or one that is not all string literals.
    """
    rule = t.get("exports", {})
    names: set[str] = set()
    if "list" in rule:
        found = False
        for statement in root.named_children:
            if statement.type != "expression_statement" or not re.match(rule["list"], text.node(statement)):
                continue
            change = statement.named_children[0]
            held = change.child_by_field_name("right")
            items = [c for c in held.named_children if c.type != "comment"] if held is not None else []
            if held is None or held.type not in ("list", "tuple") or any(c.type != "string" for c in items):
                return None
            found = True
            if change.type == "assignment":
                names.clear()
            names.update(text.node(c).strip("\"'") for c in items)
        return names if found else None
    for statement in root.named_children if rule.get("statements") else []:
        if statement.type == "export_statement" and statement.child_by_field_name("source") is None:
            for child in statement.named_children:
                if child.type == "identifier":
                    names.add(text.node(child))
                for spec in child.named_children if child.type == "export_clause" else []:
                    local = spec.child_by_field_name("name")
                    names.update([text.node(local)] if local is not None else [])
        elif statement.type == "expression_statement" and statement.named_children:
            held = statement.named_children[0]
            shared = False
            while held is not None and held.type == "assignment_expression":
                shared = shared or _to_exports(held, text)
                held = held.child_by_field_name("right")
            if shared and held is not None:
                values = [c.child_by_field_name("value") or c for c in held.named_children]
                names.update(
                    text.node(c)
                    for c in ([held] if held.type == "identifier" else values if held.type == "object" else [])
                    if c.type in ("identifier", "shorthand_property_identifier")
                )
    return names or None


def _to_exports(node: Node, text: _Text) -> bool:
    """Tell whether an assignment sets a CommonJS module's exports.

    @param node (Node): the assignment.
    @param text (_Text): the file text.
    @return (bool): True for module.exports, exports, or a member of either.
    """
    left = node.child_by_field_name("left")
    return left is not None and _EXPORTS.match(text.node(left)) is not None


def _in_export(node: Node, text: _Text) -> bool:
    """Tell whether a JavaScript declaration sits in an export statement or in a value assigned to module.exports.

    @param node (Node): the declaration node.
    @param text (_Text): the file text.
    @return (bool): True when the innermost block or the file exports it where it stands.
    """
    held: Node | None = node
    while held is not None and held.type != "statement_block":
        if held.type == "export_statement" or (held.type == "assignment_expression" and _to_exports(held, text)):
            return True
        held = held.parent
    return False


def _exported(
    t: dict[str, Any],
    node: Node,
    text: _Text,
    named: tuple[str, str],
    owner: Declaration | None,
    listed: set[str] | None,
) -> bool:
    """Tell whether code outside a declaration's file or package can use it by its language's rule, or it is a main.

    @param t (dict[str, Any]): the language tables, whose "exports" entry holds the rule.
    @param node (Node): the declaration node.
    @param text (_Text): the file text.
    @param named (tuple[str, str]): the declaration's kind and plain name.
    @param owner (Declaration | None): the declaration it is nested in, or None.
    @param listed (set[str] | None): the names the file exports in a list, from _listed_exports.
    @return (bool): True when it is exported.
    """
    rule = t.get("exports", {})
    kind, name = named
    if owner is not None and owner.kind in ("function", "method"):
        return False
    if "entry" in rule and re.search(rule["entry"], name):
        return True
    member = owner is not None and owner.kind in _METHOD_OWNERS
    if member and not cast(Declaration, owner).visible:
        return False
    parts = [p for child in node.children for p in (child, *(child.children if child.type == "modifiers" else []))]
    words = [text.data[p.start_byte : min(p.end_byte, p.start_byte + 32)].decode("utf-8", "ignore") for p in parts]
    hides = [rule[key] for key in ("hides", *(["local"] if kind == "function" else [])) if key in rule]
    if any(re.search(pattern, word) for pattern in hides for word in words):
        return False
    if rule.get("statements"):
        return member or _in_export(node, text) or (owner is None and name in (listed or ()))
    if not member and "list" in rule and listed is not None:
        return name in listed
    if rule.get("upper"):
        return unicodedata.category(name[0]) == "Lu"
    if "names" in rule:
        return re.search(rule["names"], name) is not None
    if "needs" not in rule or (owner is not None and owner.kind == "interface"):
        return True
    return any(re.search(rule["needs"], word) for word in words)


def _stub(t: dict[str, Any], node: Node, text: _Text) -> bool:
    """Whether a declaration carries a decorator that marks it a stub, such as Python's @overload.

    @param t (dict[str, Any]): the language tables.
    @param node (Node): the declaration node.
    @param text (_Text): the file text.
    @return (bool): True when one of its decorators names a stub marker.
    """
    spec = t.get("stubs")
    if spec is None or node.parent is None:
        return False
    return any(
        child.type == spec["decorator"]
        and child.named_children
        and text.node(child.named_children[0]).rsplit(".", 1)[-1] in spec["names"]
        for child in node.parent.children
    )


def _called_part(spec: dict[str, Any] | None, node: Node) -> Node | None:
    """The child of a call node that names what it calls; what follows it in the call is arguments.

    @param spec (dict[str, Any] | None): the call table entry, None for the general rule.
    @param node (Node): the call node.
    @return (Node | None): the child, or None when the node has none.
    """
    if spec is not None and "field" in spec:
        return node.child_by_field_name(spec["field"])
    for field in ("function", "method", "target", "name"):
        target = node.child_by_field_name(field)
        if target is not None:
            return target
    named = node.named_children
    return named[0] if named else None


class _Labels:
    def __init__(self, t: dict[str, Any], calls: Iterable[Node], text: _Text) -> None:
        """Collect where the file's calls are and what the label of a chained call leaves out.

        That is each call's arguments, and the comments before them.

        @param t (dict[str, Any]): the language tables.
        @param calls (Iterable[Node]): the file's call nodes.
        @param text (_Text): the file text.
        @return (None): nothing.
        """
        self.text = text
        self.chained = False
        cuts: dict[int, tuple[int, str]] = {}
        self.ends: dict[int, int] = {}
        for call in calls:
            self.ends[call.start_byte] = min(call.end_byte, self.ends.get(call.start_byte, call.end_byte))
            part = _called_part(t["calls"][call.type], call)
            if part is None:
                continue
            if part.end_byte < call.end_byte:
                cuts[part.end_byte] = (call.end_byte, "()")
            head = text.data[call.start_byte : part.end_byte]
            if not any(mark in head for mark in (b"//", b"/*", b"#", b"--")):
                continue
            stack = [c for c in call.children if c.start_byte < part.end_byte]
            while stack:
                child = stack.pop()
                if child.type.endswith("comment"):
                    cuts[child.start_byte] = (child.end_byte, "")
                elif child.type not in t["calls"]:
                    stack.extend(child.children)
        self.starts = sorted(cuts)
        self.cuts = cuts
        self.calls = sorted(self.ends)

    def read(self, node: Node) -> str:
        """The start of the text a node covers, long enough for a label, with each cut left out.

        @param node (Node): the node.
        @return (str): the text, "()" in place of a call's arguments; chained is set when it holds a call.
        """
        first = bisect_left(self.calls, node.start_byte)
        held = self.calls[first : first + 2]
        self.chained = self.chained or any(at < node.end_byte and self.ends[at] <= node.end_byte for at in held)
        out: list[str] = []
        at, size = node.start_byte, 0
        while at < node.end_byte and size <= 4 * _LIMITS["callee"]:
            i = bisect_left(self.starts, at)
            cut = self.starts[i] if i < len(self.starts) else node.end_byte
            end, shown = self.cuts[cut] if cut < node.end_byte else (node.end_byte, "")
            piece = _WS.sub(" ", self.text.data[at : min(cut, node.end_byte)].decode("utf-8")) + shown
            size += len(piece)
            out.append(piece)
            at = end
        return "".join(out)

    def of(self, spec: dict[str, Any] | None, node: Node) -> str:
        """The label of a call: its callee, without the arguments and comments of the calls it is chained on.

        @param spec (dict[str, Any] | None): the call table entry, None for the general rule.
        @param node (Node): the call node.
        @return (str): the label, or "" when the callee holds no other call.
        """
        self.chained = False
        label = _DOTS.sub(r"\1", _WS.sub(" ", _callee(spec, node, self.text, self.read)).strip())
        return label[: _LIMITS["callee"]] if self.chained else ""


def _callee(spec: dict[str, Any] | None, node: Node, text: _Text, read: Callable[[Node], str] | None = None) -> str:
    """The callee expression of a call node as written, or "" when the node is not a call to report.

    @param spec (dict[str, Any] | None): the call table entry, None for the general rule.
    @param node (Node): the call node.
    @param text (_Text): the file text.
    @param read (Callable[[Node], str] | None): reads the text of a node for the result, None for text.node.
    @return (str): the callee text.
    """
    read = read or text.node
    if spec is not None and "field" in spec:
        target = node.child_by_field_name(spec["field"])
        if target is None or ("types" in spec and target.type not in spec["types"]):
            return ""
        name = text.node(target)
        capitalized = spec.get("capitalized") or (spec.get("element") and target.type == "identifier")
        return "" if capitalized and not re.match(r"[A-Z]", _last_segment(name)) else read(target)
    if spec is not None and "until" in spec:
        mark = _first_of(node, (spec["until"],))
        return text.data[node.start_byte : mark.end_byte].decode("utf-8") if mark is not None else ""
    target = _called_part(None, node)
    if target is None or (spec is not None and target.type not in spec.get("types", [target.type])):
        return ""
    if spec is not None and target.type in spec.get("prefix", []):
        target = target.child_by_field_name("argument") or target
    name = read(target)
    receiver = None
    for field in ("receiver", "object", "scope"):
        receiver = node.child_by_field_name(field)
        if receiver is not None:
            break
    method = node.child_by_field_name("method") or node.child_by_field_name("name")
    if receiver is not None and method is not None and target.start_byte == method.start_byte:
        owner = text.node(receiver)
        if owner and ("\n" not in owner or (spec or {}).get("chains")):
            name = read(receiver) + "." + read(method)
    if spec is not None and spec.get("prefix"):
        name = re.sub(r"^[!+\-~]+", "", name)
    parent = node.parent
    if (spec or {}).get("setters") and parent is not None and parent.type in ("assignment", "left_assignment_list"):
        left = parent.child_by_field_name("left") if parent.type == "assignment" else node
        name += "=" if left is not None and left.id == node.id and receiver is not None else ""
    return name


def _asserted_type(written: str) -> str:
    """The type an assertion names, by its outer name when it is generic: Box for Box<Item>.

    @param written (str): the type as written.
    @return (str): the descriptor (see clean_type), or "" when the text names no single type.
    """
    parts = [part for part in _split_top(written, "|") if part not in _NULLS]
    kept = parts[0] if len(parts) == 1 else written
    start = kept.find("<")
    if start < 0 or _ELEMS.match(kept) or _close(kept.replace("=>", _ARROW), start) != len(kept) - 1:
        return clean_type(written)
    return clean_type(kept[:start])


def _plain_callee(target: Node | None, text: _Text) -> str:
    """The callee without the parentheses, "!", and type assertions around it and around what it is called on.

    A receiver that is asserted to be of a type gives "|<type>|<members after it>|<callee without wrappers>". The last
    part is "" when the assertion replaces another one, so the declared type says nothing about the value.

    @param target (Node | None): the callee expression of a TypeScript or JavaScript call.
    @param text (_Text): the file text.
    @return (str): the callee, or "" when nothing wraps it or a call it is chained on asserts its own receiver's type.
    """
    cuts: list[tuple[int, int]] = []
    asserted: tuple[str, int] | None = None
    member, plain, chained, recast, node = -1, True, False, False, target
    for _ in range(_WRAP_DEPTH):
        if node is None:
            break
        if node.type in _WRAPPERS:
            parts = [c for c in node.named_children if c.type != "comment"]
            if not parts or (node.type == "parenthesized_expression" and not (len(parts) == 1 and _links(parts[0]))):
                break
            core = parts[-1] if node.type == "type_assertion" else parts[0]
            if len(parts) == 2 and node.type != "satisfies_expression" and member >= 0:
                named = _asserted_type(text.node(parts[0])[1:-1] if core is parts[1] else text.node(parts[1]))
                if recast:
                    plain = False
                elif named not in ("type:any", "type:unknown"):
                    if chained and named:
                        return ""
                    recast = True
                    asserted = (named, member) if named else None
            cuts += [(node.start_byte, core.start_byte), (core.end_byte, node.end_byte)]
            if not _links(core):
                plain = False
                break
            node = core
        elif node.type in ("member_expression", "subscript_expression"):
            node = node.child_by_field_name("object")
            member = node.end_byte if node is not None else -1
        elif node.type in ("call_expression", "new_expression"):
            node, chained = node.child_by_field_name(_CALLED_FIELD[node.type]), True
        else:
            break
    if target is None or not cuts:
        return ""

    def left(at: int) -> str:
        pieces = []
        for start, end in sorted(cuts):
            pieces.append(text.data[at : max(at, start)])
            at = max(at, end)
        return _clean((b"".join(pieces) + text.data[at : target.end_byte]).decode("utf-8"), _LIMITS["callee"])

    whole = left(target.start_byte) if plain else ""
    return f"|{asserted[0]}|{left(asserted[1])}|{whole}" if asserted is not None else whole


def _links(node: Node) -> bool:
    """Whether an expression can be read as part of a callee once the parentheses around it are gone.

    @param node (Node): the expression.
    @return (bool): True for a name, a member, a call, or another wrapper; False for new without arguments.
    """
    if node.type == "new_expression":
        return node.child_by_field_name("arguments") is not None
    return node.type in _WRAPPERS or node.type in _LINKS


def _arity(t: dict[str, Any], node: Node) -> int:
    """Count the arguments a call passes, trailing lambdas included.

    @param t (dict[str, Any]): the language tables, whose "arguments" entry names the argument list and lambda types.
    @param node (Node): the call node.
    @return (int): the count, or -1 when the language does not count arguments.
    """
    spec = t.get("arguments")
    if spec is None:
        return -1

    def count(held: Node) -> int:
        """Count what one argument node passes: each item of a list, or one block.

        @param held (Node): the argument node.
        @return (int): the count.
        """
        if held.type in spec["lists"]:
            return sum(1 for c in held.named_children if not c.type.endswith("comment"))
        return 1

    held = node.child_by_field_name("arguments") or _first_of(node, spec["lists"])
    total = count(held) if held is not None else 0
    total += sum(1 for c in node.named_children if c.type in spec["lambdas"])
    parent = node.parent
    if parent is not None and parent.type == node.type and cast("Node", parent.named_child(0)).id == node.id:
        outer = parent.child_by_field_name("arguments")
        total += sum(1 for c in parent.named_children if c.type in spec["lambdas"])
        total += 1 if outer is not None and outer.type not in spec["lists"] else 0
    return total


def _specifier(raw: str) -> str:
    """Read a module specifier out of its source text, dropping matching quotes or angle brackets.

    @param raw (str): the specifier as written.
    @return (str): the specifier.
    """
    spec = _clean(raw, 10_000)
    if len(spec) >= 2 and spec[0] in _QUOTES and spec[-1] == _QUOTES[spec[0]]:
        spec = spec[1:-1].strip()
    return spec


def _group_paths(node: Node) -> list[Node]:
    """List the paths of the grouped imports a module name is nested in, such as a in Rust's use a::{b::c}.

    @param node (Node): the module name.
    @return (list[Node]): each enclosing group's path, outermost first.
    """
    paths: list[Node] = []
    group = node.parent
    while group is not None:
        path = group.child_by_field_name("path") if group.type == "scoped_use_list" else None
        if path is not None and path.end_byte <= node.start_byte:
            paths.insert(0, path)
        group = group.parent
    return paths


def _normpath(path: str) -> str:
    """Collapse "." and ".." segments of a relative slash-separated path.

    @param path (str): the path.
    @return (str): the normalized path, "." when nothing is left.
    """
    parts: list[str] = []
    for part in path.split("/"):
        if part in ("", "."):
            continue
        if part == ".." and parts and parts[-1] != "..":
            parts.pop()
        else:
            parts.append(part)
    return "/".join(parts) or "."


def _module_name(directory: str, spec: str, relative: bool) -> str:
    """Name the module an import refers to: the specifier, or for a relative one the path it leads to from the file.

    @param directory (str): the importing file's directory, relative to its root.
    @param spec (str): the module specifier as written.
    @param relative (bool): whether the specifier is relative to the importing file.
    @return (str): the module name.
    """
    if not relative:
        return spec
    if spec.startswith(("./", "../")):
        return _normpath(directory + "/" + spec)
    if spec.startswith("."):
        dots = len(spec) - len(spec.lstrip("."))
        rest = spec[dots:].replace(".", "/")
        return _normpath(directory + "/" + "../" * (dots - 1) + rest)
    return _normpath(directory + "/" + spec)


def _import_nodes(rule: dict[str, Any], node: Node) -> list[Any]:
    """Follow an import rule's steps (a field, named children of some types, or descendants) to its specifier nodes.

    @param rule (dict[str, Any]): the import table entry.
    @param node (Node): the import node.
    @return (list[Any]): the specifier nodes, in order.
    """
    current = [node]
    for step in rule.get("steps", []):
        found: list[Any] = []
        for cur in current:
            if "field" in step:
                found.extend(cur.children_by_field_name(step["field"]))
            elif "types" in step:
                for i, child in enumerate(cur.children):
                    fielded = step.get("fieldless") and cur.field_name_for_child(i) is not None
                    if child.is_named and child.type in step["types"] and not fielded:
                        found.append(child)
            else:
                pending = list(reversed(cur.named_children))
                while pending:
                    child = pending.pop()
                    if child.type in step["descendants"]:
                        found.append(child)
                    else:
                        pending.extend(reversed(child.named_children))
        current = found
    unwrap = rule.get("unwrap", {})
    out = []
    for n in current:
        if n.type in unwrap:
            field = unwrap[n.type]
            n = (n.child_by_field_name(field) if field is not None else n.named_child(0)) or n
        out.append(n)
    return out


def _listed(node: Node, text: _Text, head: str = "") -> list[str]:
    """Spell out each path a grouped import names, such as a::b and a::c for Rust's use a::{b, c}.

    @param node (Node): the specifier node.
    @param text (_Text): the file text.
    @param head (str): the paths of the groups it is nested in, each followed by "::".
    @return (list[str]): the paths, in order.
    """
    if node.type == "use_as_clause":
        node = node.child_by_field_name("path") or node
    if node.type == "self" and head:
        return [head[:-2]]
    if node.type in ("scoped_use_list", "use_list"):
        path = node.child_by_field_name("path")
        group = node.child_by_field_name("list") if node.type == "scoped_use_list" else node
        inner = head + (text.node(path) + "::" if path is not None else "")
        if group is not None:
            items = [child for child in group.named_children if not child.type.endswith("comment")]
            return [found for child in items for found in _listed(child, text, inner)]
    return [head + text.node(node)]


def _errors(root: Node, path: str) -> list[CodeNotice]:
    """List the lines that hold a syntax error or a missing node, at most twenty per file.

    @param root (Node): the root node of a tree that has errors.
    @param path (str): the file's source id.
    @return (list[CodeNotice]): one notice per line, in line order.
    """
    notices: list[CodeNotice] = []
    lines: set[int] = set()
    pending = [root]
    while pending and len(notices) < _FILE_NOTICES:
        node = pending.pop()
        if node.is_error or node.is_missing:
            line = node.start_point[0] + 1
            if line not in lines:
                lines.add(line)
                what = "a syntax error" if node.is_error else f"a missing {node.type}"
                notices.append(CodeNotice(path=path, line=line, code="syntax_error", message=f"line {line} has {what}"))
            continue
        pending.extend(child for child in reversed(node.children) if child.has_error or child.is_missing)
    return sorted(notices, key=lambda n: n.line or 0)


def _describe(t: dict[str, Any], node: Node, text: _Text, called: Callable[[Node], str]) -> str:
    """Describe what a bound expression holds, for type flow: a call, a copied name, or an attribute path.

    @param t (dict[str, Any]): the language tables.
    @param node (Node): the expression node.
    @param text (_Text): the file text.
    @param called (Callable[[Node], str]): a function that returns a call node's callee text.
    @return (str): "call:<callee>", "copy:<name>", "path:<a.b>", "extends:<name>" for a class expression, or "" when
        nothing is known.
    """
    if node.type in t["calls"]:
        callee = "" if (t["calls"][node.type] or {}).get("element") else called(node)
        return "call:" + callee if callee else ""
    if node.type == "class":
        found = re.match(r"(?a)class(?:\s+[A-Za-z_$][\w$]*)?\s+extends\s+([A-Za-z_$][\w$]*)\s*\{", text.node(node))
        return "extends:" + found.group(1) if found else ""
    value = _clean(text.node(node), _LIMITS["callee"])
    if _NAME.match(value):
        return "copy:" + value
    return "path:" + value if _PATH.match(value) else ""


def _literal(raw: str) -> str | None:
    """The value of a plain string literal, or None for anything else, such as interpolation, escapes, or prefixes.

    @param raw (str): the literal as written.
    @return (str | None): the text between its quotes, or None.
    """
    if len(raw) < 2 or raw[0] not in "\"'`" or raw[-1] != raw[0] or "\\" in raw or "${" in raw:
        return None
    inner = raw[1:-1]
    return None if raw[0] in inner else inner


def _methods(raw: str) -> list[str] | None:
    """Read the HTTP methods a route lists, as string literals or method constants, in a bracketed list or alone.

    @param raw (str): the methods argument as written, such as '["GET", "POST"]', "RequestMethod.PUT", or
        "http.MethodPut".
    @return (list[str] | None): the methods in upper case, or None when one of them is not a literal method.
    """
    inner = raw.strip()
    if inner[:1] in "[({" and inner[-1:] in "])}":
        inner = inner[1:-1]
    out: list[str] = []
    for item in (part.strip() for part in inner.split(",")):
        value = _literal(item) if item else ""
        if value is None:
            value = next((item[len(name) :] for name in _HTTP["constants"] if item.startswith(name)), None)
        if value is None or (value and value.upper() not in _HTTP["methods"]):
            return None
        if value and value.upper() not in out:
            out.append(value.upper())
    return out or None


def _template(path: str) -> str:
    """Write a route path's parameters, ":name", "<name>", "<converter:name>", and "{name:pattern}", as "{name}".

    @param path (str): the route path.
    @return (str): the path template.
    """
    return "/".join(
        "{" + (found[1] or found[2] or found[3]) + "}" if (found := _PARAM.fullmatch(seg)) else seg
        for seg in path.split("/")
    )


def _line(text: _Text, node: Node) -> tuple[Span, str]:
    """The line a node starts on, without its indentation and trailing spaces, as a span and its bounded quote.

    @param text (_Text): the file text.
    @param node (Node): the node.
    @return (tuple[Span, str]): the span and the quote.
    """
    row = node.start_point[0]
    start = text.line_starts[row]
    end = text.line_starts[row + 1] - 1 if row + 1 < len(text.line_starts) else len(text.text)
    line = text.text[start:end]
    lead = len(line) - len(line.lstrip(" \t"))
    quote = line[lead:].rstrip(" \t\r")[: _LIMITS["call"]]
    begin = start + lead
    return Span(begin, begin + len(quote), row + 1, lead + 1, row + 1, lead + len(quote) + 1), quote


def _mounted(
    router: Node,
    mounts: dict[int, tuple[str, Any]],
    bindings: list[Binding],
    scopes: set[tuple[int, int]],
    classes: set[tuple[int, int]],
    text: _Text,
) -> str | None:
    """Read the prefix of the router a route is registered on, from the call the nearest assignment before it makes.

    @param router (Node): the node of the route's receiver.
    @param mounts (dict[int, tuple[str, Any]]): the prefix keyword and arguments of each router call, by the start of
        the name it is assigned to.
    @param bindings (list[Binding]): the names the file binds.
    @param scopes (set[tuple[int, int]]): the file's scopes.
    @param classes (set[tuple[int, int]]): the scopes that are class bodies, whose names only the body itself sees.
    @param text (_Text): the file text.
    @return (str | None): the prefix, "" when the router has none or is not created in the file, or None when it is
        not a literal.
    """
    name, at = text.node(router), text.span(router).start

    def innermost(offset: int) -> tuple[int, int]:
        """Find the smallest scope around an offset.

        @param offset (int): the offset.
        @return (tuple[int, int]): the scope's start and end.
        """
        return max((s for s in scopes if s[0] <= offset < s[1]), key=lambda s: (s[0], -s[1]))

    here = innermost(at)
    starts = []
    for b in bindings:
        bound = b.name
        if b.kind == "import" and not bound:
            module, separator, member = b.value.partition("#")
            bound = member if separator else module.partition(".")[0]
        if b.kind in ("var", "walrus", "loop", "enter", "import") and bound == name and b.span.start < at:
            scope = innermost(b.span.start)
            if scope == here or (scope[0] <= at < scope[1] and scope not in classes):
                starts.append(b.span.start)
    if not starts or max(starts) not in mounts:
        return ""
    keyword, arguments = mounts[max(starts)]
    for argument in arguments.named_children:
        if argument.type == "keyword_argument" and text.node(argument.child_by_field_name("name")) == keyword:
            value = text.node(argument.child_by_field_name("value"))
            return "" if value == "None" else _literal(value)
    spread = any(argument.type in ("list_splat", "dictionary_splat") for argument in arguments.named_children)
    return None if spread else ""


def _mapped(text: _Text, caps: dict[str, Any], name: str) -> list[str | None]:
    """Read the paths of a route or of the class that holds it: the string literal captured under a name, or each
    literal of a Java array once, [""] when its Java mapping sets no path, or [None] when a path is not a literal.

    @param text (_Text): the file text.
    @param caps (dict[str, Any]): the captures of the route or class.
    @param name (str): the capture of the literal path, "route.path" or "route.prefix".
    @return (list[str | None]): the paths, [""] for no path or an empty array, or [None] when one is not a literal.
    """
    comments = ("line_comment", "block_comment")
    node = caps.get(name)
    if node is not None and node.type == "element_value_array_initializer":
        items = [_literal(text.node(c)) for c in node.named_children if c.type not in comments]
        return [None] if None in items else list(dict.fromkeys(items)) or [""]
    if node is not None:
        return [_literal(text.node(node))]
    for child in caps["route.mapping"].named_children if "route.mapping" in caps else []:
        if child.type in comments:
            continue
        if child.type == "element_value_pair":
            if text.node(child.child_by_field_name("key")) in ("value", "path"):
                return [None]
            continue
        return _mapped(text, {"route.path": child}, "route.path")
    return [""]


def _routes(
    language: str,
    found: dict[int, dict[str, Any]],
    owners: list[dict[str, Any]],
    text: _Text,
    decls: dict[tuple[int, int], int],
    receivers: set[str],
    mounted: Callable[[Any], str | None],
    uses: dict[str, list[tuple[str, str | None]]],
) -> list[Route]:
    """Turn the route captures of a file into routes, one per method, skipping any whose path or methods are not
    literal or whose receiver is not a known app or router.

    @param language (str): the language id.
    @param found (dict[int, dict[str, Any]]): the route captures, by the start of their verb.
    @param owners (list[dict[str, Any]]): the captures of the classes whose mapping prefixes the routes inside them.
    @param text (_Text): the file text.
    @param decls (dict[tuple[int, int], int]): the declarations, by span.
    @param receivers (set[str]): the names the file binds to an app or router.
    @param mounted (Callable[[Any], str | None]): reads the prefix of the router a route is registered on.
    @param uses (dict[str, list[tuple[str, str | None]]]): what each Express router is mounted on, and at which prefix.
    @return (list[Route]): the routes, in document order.
    """
    out: list[Route] = []
    for _, caps in sorted(found.items()):
        handler = caps.get("route.handler")
        receiver = caps.get("route.receiver")
        if handler is None:
            continue
        if "route.named" not in caps and receiver is not None and text.node(receiver) not in receivers:
            continue
        paths = _mapped(text, caps, "route.path")
        verb = _HTTP["verbs"][text.node(caps["route.verb"])]
        listed = _methods(text.node(caps["route.methods"])) if "route.methods" in caps else [verb]
        held = [o for o in owners if o["route.owner"].start_byte <= handler.start_byte < o["route.owner"].end_byte]
        prefixes: list[str | None] = [mounted(caps["route.router"]) if "route.router" in caps else ""]
        if held:
            prefixes = _mapped(text, held[-1], "route.prefix")
        span = text.span(handler)
        target = text.node(handler)
        handled = "" if (span.start, span.end) in decls or not _PATH.match(target) else target
        line, quote = _line(text, caps["route.verb"])
        seen: set[tuple[str, str]] = set()
        for prefix in prefixes:
            for path in paths:
                methods = listed
                explicit = _VERB_PATH.fullmatch(path or "")
                if explicit and explicit[1] in _HTTP["methods"] and verb == "ANY":
                    methods, path = [explicit[1]], explicit[2]
                if held or prefix != "":
                    if prefix is None or path is None:
                        continue
                    path = prefix.rstrip("/") + "/" + path.lstrip("/") if path else prefix
                if path is None or methods is None:
                    continue
                if language in _HTTP["slash"] and not path.startswith("/"):
                    path = "/" + path
                if not path.startswith("/"):
                    continue
                if held or ("route.named" not in caps and receiver is None):
                    full_paths = [path]
                else:
                    full_paths = _served(
                        text.node(cast("Node", caps.get("route.named", receiver))), path, uses, receivers
                    )
                for full in full_paths:
                    for method in methods:
                        if (method, _template(full)) not in seen:
                            seen.add((method, _template(full)))
                            out.append(Route(method, _template(full), handled, span.start, line, quote))
    return out


def _served(name: str, path: str, uses: dict[str, list[tuple[str, str | None]]], receivers: set[str]) -> list[str]:
    """Find the paths a route on an app or router is served at, through every chain of mounts in its file.

    @param name (str): the app or router the route is registered on.
    @param path (str): the route path, starting with "/".
    @param uses (dict[str, list[tuple[str, str | None]]]): what each Express router is mounted on, and at which prefix.
    @param receivers (set[str]): the names the file binds to an app or router.
    @return (list[str]): the paths, without repeats; empty when every chain has a prefix that is not literal.
    """
    out: list[str] = []
    pending = [(name, path, frozenset({name}))]
    while pending:
        current, served, seen = pending.pop(0)
        parents = [
            (parent, prefix)
            for parent, prefix in uses.get(current, [])
            if parent not in seen and (parent in receivers or parent in ("app", "router"))
        ]
        if not parents and served not in out:
            out.append(served)
        for parent, prefix in parents:
            if prefix is not None:
                pending.append((parent, _prefixed(prefix, served), seen | {parent}))
    return out


def _path_like(node: Node) -> bool:
    """Tell whether an expression can only be a path, so Express could not read it as middleware.

    A string, a template, a regular expression, or a sum such as `base + "/v1"` is one. A choice, as in
    `flag ? "/a" : "/b"` or `BASE || "/api"`, is one when a side it can give is, so `auth || noop` is not.

    @param node (Node): the expression.
    @return (bool): True when the expression is a path.
    """
    if node.type == "binary_expression":
        operator = node.child_by_field_name("operator")
        if operator is None or operator.type not in ("&&", "||", "??"):
            return True
        sides = [node.child_by_field_name("left"), node.child_by_field_name("right")]
    elif node.type == "ternary_expression":
        sides = [node.child_by_field_name("consequence"), node.child_by_field_name("alternative")]
    elif node.type == "parenthesized_expression":
        sides = node.named_children
    else:
        return node.type in ("string", "template_string", "regex")
    return any(side is not None and _path_like(side) for side in sides)


def _mount_prefixes(args: list[Any], text: _Text) -> list[str | None]:
    """Read the prefixes a use call mounts its last argument at, the way Express reads its first argument.

    A first argument that can only be a path, or a list that starts with one, is read as the path, and only a plain
    string or template literal gives a prefix. Anything else first, such as a name, a call, `new`, or `await`, is
    middleware, and the router is mounted at the root.

    @param args (list[Any]): the call's arguments, with the mounted router last.
    @param text (_Text): the file text.
    @return (list[str | None]): "" for the root, each literal path, and None for a path that is not literal.
    """
    first = head = args[0]
    while head.type == "array" and (items := [c for c in head.named_children if c.type != "comment"]):
        head = items[0]
    if len(args) == 1 or not _path_like(head):
        return [""]
    items = [c for c in first.named_children if c.type != "comment"] if first.type == "array" else [first]
    return [_literal(text.node(c)) if c.type in ("string", "template_string") else None for c in items]


def _add_use(uses: dict[str, list[tuple[str, str | None]]], receiver: str, use: Node, text: _Text) -> None:
    """Record what a use call mounts: its last argument, when that is a name, on the receiver at each prefix it reads.

    @param uses (dict[str, list[tuple[str, str | None]]]): what each Express router is mounted on, and at which prefix.
    @param receiver (str): the app or router the use call is on.
    @param use (Node): the call's arguments.
    @param text (_Text): the file text.
    """
    args = [c for c in use.named_children if c.type != "comment"]
    if args and args[-1].type == "identifier":
        for prefix in _mount_prefixes(args, text):
            uses.setdefault(text.node(args[-1]), []).append((receiver, prefix))


def _prefixed(base: str, path: str) -> str:
    """Join the prefix a router is mounted at to a route path, as Express serves them.

    @param base (str): the mount prefix, "" for a router mounted at the root.
    @param path (str): the route path, starting with "/".
    @return (str): the path the router serves the route at.
    """
    if not base:
        return path
    return ("" if base == "/" else base if base.startswith("/") else "/" + base).rstrip("/") + path


def _chained(call: Node) -> list[tuple[Any, Any]]:
    """Find the verb calls chained onto a call, such as the get and post in app.route(path).get(h).post(h).

    @param call (Node): the call the chain starts from.
    @return (list[tuple[Any, Any]]): each verb name and the last argument of its call, in order.
    """
    out: list[tuple[Any, Any]] = []
    node = call
    while node.parent is not None and node.parent.type == "member_expression":
        member = node.parent
        if not _same(member.child_by_field_name("object"), node):
            break
        verb_call = member.parent
        if verb_call is None or verb_call.type != "call_expression":
            break
        if not _same(verb_call.child_by_field_name("function"), member):
            break
        listed = cast("Node", verb_call.child_by_field_name("arguments"))
        args = [c for c in listed.named_children if c.type != "comment"]
        if args:
            out.append((member.child_by_field_name("property"), args[-1]))
        node = verb_call
    return out


def _same(a: Node | None, b: Node | None) -> bool:
    """Tell whether two syntax nodes cover the same text with the same type.

    @param a (Node | None): a syntax node, or None.
    @param b (Node | None): a syntax node.
    @return (bool): true when both are present and match.
    """
    return (
        a is not None
        and b is not None
        and a.type == b.type
        and a.start_byte == b.start_byte
        and a.end_byte == b.end_byte
    )


def _plain(name: str, node: Node) -> bool:
    """Whether a client call's options, captured as not readable, are an object literal or absent after all.

    @param name (str): the capture name.
    @param node (Node): the captured node.
    @return (bool): True when the capture says nothing about the call.
    """
    opened = name in ("request.unknown", "request.dynamic", "request.opaque")
    return opened and node.type in ("object", "null", "undefined")


def _requests(found: dict[int, dict[str, Any]], text: _Text) -> list[Request]:
    """Turn the client call captures of a file into requests, keeping those whose URL is a literal with a path that
    nothing else in the call can change.

    @param found (dict[int, dict[str, Any]]): the client call captures, by the start of their verb.
    @param text (_Text): the file text.
    @return (list[Request]): the requests, in document order, with the method "" when the call does not fix it.
    """
    out: list[Request] = []
    for _, caps in sorted(found.items()):
        url = _literal(text.node(caps["request.url"])) if "request.url" in caps else None
        origin = _ORIGIN.match(url or "")
        path = cast(re.Match[str], _UNTIL_QUERY.match(url[origin.end() :] if origin and url else url or ""))[0]
        if origin and not path:
            path = "/"
        if url is None or not path.startswith("/") or "request.dynamic" in caps:
            continue
        method = _HTTP["verbs"][text.node(caps["request.verb"])]
        if "request.method" in caps:
            listed = _methods(text.node(caps["request.method"]))
            method = listed[0] if listed is not None and len(listed) == 1 else ""
        line, quote = _line(text, caps["request.verb"])
        at = text.span(caps["request.verb"]).start
        client = text.node(caps["request.client"]) if "request.client" in caps else ""
        host = origin is not None or "request.opaque" in caps
        out.append(Request("" if "request.unknown" in caps else method, path, client, host, at, line, quote))
    return out


def _guarded(check: Node, text: _Text) -> Span | None:
    """Find where a type check holds: the block an if guards with it, or the rest of the block after an exit.

    @param check (Node): the isinstance call or instanceof expression.
    @param text (_Text): the file text.
    @return (Span | None): the region, or None when the check guards no block.
    """
    node, negated = check, False
    while node.parent is not None:
        parent = node.parent
        operator = parent.child_by_field_name("operator")
        if parent.type == "parenthesized_expression" or (
            operator is not None and text.node(operator) in (("or", "||") if negated else ("and", "&&"))
        ):
            node = parent
        elif parent.type in ("not_operator", "unary_expression") and parent.children[0].type in ("not", "!"):
            node, negated = parent, not negated
        else:
            break
    parent = node.parent
    if parent is None or parent.type == "elif_clause":
        return None
    if parent.type != "assert_statement" or negated:
        condition = parent.child_by_field_name("condition")
        body = parent.child_by_field_name("consequence")
        if condition is None or body is None or condition.id != node.id:
            return None
        if not negated:
            return text.span(body)
        tail = [c for c in body.named_children if c.type != "comment"] if body.type in _BLOCKS else [body]
        if parent.type != "if_statement" or parent.child_by_field_name("alternative") is not None:
            return None
        if not tail or tail[-1].type not in _EXITS:
            return None
    if parent.next_named_sibling is None:
        return None
    after, block = text.span(parent.next_named_sibling), text.span(cast("Node", parent.parent))
    return Span(after.start, block.end, after.line, after.column, block.end_line, block.end_column)


def _callbacks(t: dict[str, Any], node: Node, text: _Text, called: Callable[[Node], str]) -> list[Binding]:
    """Bind a callback argument's untyped parameters as "arg:<arg>:<args>:<param>:<call offset>:<callee>".

    @param t (dict[str, Any]): the language tables.
    @param node (Node): the arrow function, function expression, or lambda.
    @param text (_Text): the file text.
    @param called (Callable[[Node], str]): a function that returns a call node's callee text.
    @return (list[Binding]): the parameter bindings, empty when the call spreads or names its arguments.
    """
    listing = cast("Node", node.parent)
    call = listing.parent
    items = [c for c in listing.named_children if c.type != "comment"]
    callee = _describe(t, call, text, called) if call is not None and call.type in t["calls"] else ""
    params = node.child_by_field_name("parameters") or node.child_by_field_name("parameter")
    if call is None or not callee or params is None or any(c.type in _SPREADS for c in items):
        return []
    head = f"arg:{[c.id for c in items].index(node.id)}:{len(items)}:"
    out: list[Binding] = []
    listed = [params] if params.type == "identifier" else [c for c in params.named_children if c.type != "comment"]
    for k, param in enumerate(listed):
        name = param.child_by_field_name("pattern") or param.child_by_field_name("name") or param
        if name.type in ("rest_pattern", "list_splat_pattern", "dictionary_splat_pattern"):
            break
        if name.type == "identifier" and param.child_by_field_name("type") is None:
            desc = f"{head}{k}:{text.span(call).start}:{callee[5:]}"
            out.append(Binding("var", text.node(name), desc, text.span(name)))
    return out


def _destructured(
    t: dict[str, Any], node: Node, value: Node, text: _Text, called: Callable[[Node], str]
) -> list[Binding]:
    """Bind the names a pattern takes apart as "part:<property or position>:<source>".

    @param t (dict[str, Any]): the language tables.
    @param node (Node): the pattern.
    @param value (Node): the expression it takes apart.
    @param text (_Text): the file text.
    @param called (Callable[[Node], str]): a function that returns a call node's callee text.
    @return (list[Binding]): the bindings, empty when nothing is known about the source.
    """
    source = _describe(t, value, text, called)
    out: list[Binding] = []
    index = 0
    for child in node.children if source else []:
        key = name = None
        if child.type == ",":
            index += 1
        elif child.type in ("rest_pattern", "list_splat_pattern"):
            break
        elif child.type == "identifier":
            key, name = str(index), child
        elif child.type == "shorthand_property_identifier_pattern":
            key, name = text.node(child), child
        elif child.type == "object_assignment_pattern":
            left = cast("Node", child.child_by_field_name("left"))
            key, name = text.node(left), left if left.type == "shorthand_property_identifier_pattern" else None
        elif child.type == "pair_pattern":
            label = cast("Node", child.child_by_field_name("key"))
            held = cast("Node", child.child_by_field_name("value"))
            if label.type == "property_identifier" and held.type == "identifier":
                key, name = text.node(label), held
        if name is not None:
            out.append(Binding("var", text.node(name), f"part:{key}:{source}", text.span(name)))
    return out


def _resolution(
    language: str, t: dict[str, Any], root: Node, text: _Text, model: FileModel, called: Callable[[Node], str]
) -> None:
    """Run a language's resolution queries over a file and keep its scopes, bindings, imports, and bases.

    @param language (str): the language id.
    @param t (dict[str, Any]): the language tables.
    @param root (Node): the root node.
    @param text (_Text): the file text.
    @param model (FileModel): the parsed file, which receives the scopes and bindings.
    @param called (Callable[[Node], str]): a function that returns a call node's callee text.
    @return (None): nothing.
    """
    import tree_sitter

    query = _queries(language)
    if query is None:
        return
    decls = {(d.span.start, d.span.end): i for i, d in enumerate(model.declarations)}
    scopes: set[tuple[int, int]] = set()
    comprehensions: set[tuple[int, int]] = set()
    out: list[Binding] = []
    routes: dict[int, dict[str, Any]] = {}
    owners: dict[int, dict[str, Any]] = {}
    requests: dict[int, dict[str, Any]] = {}
    apps: list[tuple[str, str]] = []
    mounts: dict[int, tuple[str, Any]] = {}
    classes: set[tuple[int, int]] = set()
    uses: dict[str, list[tuple[str, str | None]]] = {}
    for _, caps in tree_sitter.QueryCursor(query).matches(root):

        def one(name: str, caps: dict[str, list[Any]] = caps) -> Node | None:
            """The first node this match captured under a name.

            @param name (str): the capture name.
            @param caps (dict[str, list[Any]]): the match's captures.
            @return (Node | None): the node, or None.
            """
            nodes = caps.get(name)
            return nodes[0] if nodes else None

        def held_by(name: str, caps: dict[str, list[Any]] = caps) -> Node:
            """The first node captured under a name that the query always captures with this match.

            @param name (str): the capture name.
            @param caps (dict[str, list[Any]]): the match's captures.
            @return (Node): the node.
            """
            return caps[name][0]

        for node in caps.get("local.scope", []):
            span = text.span(node)
            scopes.add((span.start, span.end))
        for node in caps.get("local.scope.comprehension", []):
            span = text.span(node)
            comprehensions.add((span.start, span.end))
        ref = one("reference")
        if ref is not None:
            line, quote = _line(text, ref)
            model.references.append(Reference(text.node(ref), text.span(ref).start, line, quote))
            continue
        body = one("route.class")
        if body is not None:
            classes.add((text.span(body).start, text.span(body).end))
            continue
        app = one("route.app")
        if app is not None:
            apps.append((text.node(app), text.node(held_by("route.factory"))))
            continue
        mount = one("route.mount")
        if mount is not None:
            keyword = _HTTP["prefixes"][text.node(held_by("route.factory"))]
            mounts[text.span(mount).start] = (keyword, one("route.arguments"))
            continue
        chain = one("route.chain")
        if chain is not None:
            chained_on = held_by("route.receiver")
            for verb, handler in _chained(chain):
                if text.node(verb) in _CHAIN_VERBS:
                    entry = {
                        "route.receiver": chained_on,
                        "route.path": one("route.path"),
                        "route.verb": verb,
                        "route.handler": handler,
                    }
                    if text.node(chained_on) in ("app", "router"):
                        entry["route.named"] = chained_on
                    routes.setdefault(verb.start_byte, {}).update(entry)
            continue
        use = one("mount.args")
        if use is not None:
            _add_use(uses, text.node(held_by("mount.receiver")), use, text)
            continue
        anchor = one("route.owner") or one("route.verb")
        if anchor is not None:
            bucket = owners if "route.owner" in caps else routes
            bucket.setdefault(anchor.start_byte, {}).update(
                {k: v[0] for k, v in caps.items() if k.startswith("route.")}
            )
            continue
        verb = one("request.verb")
        if verb is not None:
            requests.setdefault(verb.start_byte, {}).update(
                {k: v[0] for k, v in caps.items() if k.startswith("request.") and not _plain(k, v[0])}
            )
            continue
        module = one("import.module") or one("import.path")
        if module is not None:
            local = one("local.definition.import") or one("import.default")
            name = one("import.name")
            member = "default" if one("import.default") is not None else (text.node(name) if name is not None else "")
            sep = t["resolve"]["modules"].get("separator", "/")
            head = "".join(text.node(path) + sep for path in _group_paths(module))
            written = (
                _specifier(text.node(module))
                if "import.module" in caps
                else sep.join(text.node(c) for c in module.children_by_field_name("path") if c.is_named)
            )
            spec = head + written + ("#" + member if member else "")
            kind = "star" if "import.star" in caps else "import"
            local_name = text.node(local) if local is not None else "global" if "import.global" in caps else ""
            out.append(Binding(kind, local_name, spec, text.span(module)))
            statement = one("import.reexport")
            if statement is not None:
                out.append(Binding("reexport", "", "", text.span(statement)))
            continue
        for key, nodes in caps.items():
            if not key.startswith("local.definition") or key == "local.definition.import":
                continue
            kind = key[len("local.definition.") :] if key != "local.definition" else "var"
            kind = kind if kind in ("field", "loop", "enter", "write", "walrus") else "var"
            declared = one("local.type") or one("local.elems")
            value = one("local.value")
            desc = clean_type(text.node(declared)) if declared is not None else ""
            desc = "elems:" + desc[5:] if desc.startswith("type:") and "local.elems" in caps else desc
            if not desc and value is not None:
                desc = _describe(t, value, text, called)
            out.append(Binding(kind, text.node(nodes[0]), desc, text.span(nodes[0])))
        narrow = one("local.narrow")
        named = clean_type(text.node(held_by("local.type"))) if narrow is not None else ""
        region = _guarded(held_by("local.check"), text) if named.startswith("type:") else None
        if narrow is not None and region is not None:
            out.append(Binding("narrow", text.node(narrow), named, region))
        package = one("local.package")
        if package is not None:
            out.append(Binding("package", "", _WS.sub("", text.node(package)), text.span(package)))
        bound = one("local.bound")
        limit = one("local.type") if bound is not None else None
        named = clean_type(text.node(limit)) if limit is not None else ""
        if bound is not None and (named.startswith("type:") or limit is None):
            out.append(Binding("bound", text.node(bound), named, text.span(bound)))
        mixin = one("local.mixin")
        named = clean_type(text.node(mixin)) if mixin is not None else ""
        if mixin is not None and named.startswith("type:"):
            out.append(Binding("mixin", named[5:], "", text.span(mixin)))
        using = one("local.using")
        named = _USING.fullmatch(text.node(using)) if using is not None else None
        if using is not None and named is not None:
            out.append(Binding("using", named.group(2), "path:" + _WS.sub("", named.group(1)), text.span(using)))
        typing = one("local.typing")
        if typing is not None:
            out.append(Binding("typing", "", "", text.span(typing)))
        owner = one("local.owner")
        index = decls.get((text.span(owner).start, text.span(owner).end)) if owner is not None else None
        returned = one("local.return")
        returns = clean_type(text.node(returned)) if returned is not None else ""
        shape = shape_type(text.node(returned)) if returned is not None and index is not None else []
        if returned is not None:
            out.extend(Binding("shape", key, desc, text.span(returned), index) for key, desc in shape)
        if returned is not None and returns and index is not None and not shape:
            out.append(Binding("return", "", returns, text.span(returned), index))
        generics = one("local.generics")
        for key, kind in (("local.params", "sig"), ("local.alias", "alias")):
            node = one(key)
            if node is not None and index is not None:
                bound = text.node(generics) if generics is not None else ""
                out.append(Binding(kind, bound, text.node(node), text.span(node), index))
        callback = one("local.callback")
        if callback is not None:
            out.extend(_callbacks(t, callback, text, called))
        pattern = one("local.destructure")
        if pattern is not None:
            out.extend(_destructured(t, pattern, held_by("local.value"), text, called))
        base = one("local.base")
        if (
            base is None
            and "name" in caps
            and any(key in caps and caps[key][0].type not in t["calls"] for key in _BASES)
        ):
            base = one("name")
        if base is not None:
            named = clean_type(text.node(base))
            held = clean_type(text.node(owner)) if owner is not None and index is None else ""
            if named.startswith("type:"):
                out.append(Binding("base", named[5:], held[5:], text.span(base), index))
            elif base.type in t["calls"] and (given := base.child_by_field_name("arguments")) is not None:
                args = [c for c in given.named_children if c.type != "comment"]
                names = ",".join(text.node(c) if c.type == "identifier" else "" for c in args)
                out.append(Binding("base", names, _describe(t, base, text, called), text.span(base), index))
        result = one("local.result")
        if result is not None:
            out.append(Binding("result", "", _describe(t, result, text, called), text.span(result)))
        alias = one("export.alias")
        if alias is not None:
            spec = "./" + posixpath.basename(model.source.path) + "#" + text.node(held_by("export.local"))
            out.append(Binding("import", text.node(alias), spec, text.span(alias)))
        for key in ("export.default", "export.table"):
            node = one(key)
            if node is not None:
                out.append(Binding(key[7:], text.node(node), "", text.span(node)))
    model.scopes = sorted(scopes | comprehensions)
    model.comprehensions = sorted(comprehensions)
    express = {
        b.name or b.value.partition("#")[2]
        for b in out
        if b.kind == "import" and b.value.partition("#")[0] == "express"
    }
    receivers = {name for name, factory in apps if factory in express}
    mounted = partial(_mounted, mounts=mounts, bindings=out, scopes=scopes, classes=classes, text=text)
    model.routes = _routes(language, routes, [owners[k] for k in sorted(owners)], text, decls, receivers, mounted, uses)
    model.requests = _requests(requests, text)
    model.bindings = sorted([*model.bindings, *out], key=lambda b: (b.span.start, b.span.end, b.kind, b.name, b.value))


def _table(node: Node, text: _Text, model: FileModel) -> Binding | None:
    """Map. @param node (Node): AST @param text (_Text): text @param model (FileModel): file @return (Binding): map."""
    language = model.source.language
    owner = len(model.declarations) - 1
    name = model.declarations[owner].name
    literal = r"([\"'])([A-Za-z_][A-Za-z0-9_.]*)\1"
    body = node.child_by_field_name("body")
    candidates: list[tuple[Any, str, str]] = []
    for child in body.named_children if body is not None else []:
        if language == "python" and child.type == "expression_statement":
            candidates.append((child, r"__tablename__\s*=\s*" + literal, "query"))
        elif language == "python" and child.type == "class_definition":
            named = child.child_by_field_name("name")
            inner = child.child_by_field_name("body")
            if named is not None and text.node(named) == "Meta" and inner is not None:
                candidates.extend((c, r"db_table\s*=\s*" + literal, "objects") for c in inner.named_children)
        elif language in ("typescript", "tsx", "javascript") and child.type in (
            "public_field_definition",
            "field_definition",
        ):
            candidates.append((child, r"static\s+tableName\s*=\s*" + literal + r";?", "static"))
        elif language == "ruby" and child.type == "assignment":
            candidates.append((child, r"self\.table_name\s*=\s*" + literal, "record"))
    annotations = [c for c in node.named_children if c.type in ("modifiers", "attribute_list")]
    default = False
    entity = None
    for group in annotations:
        for child in group.named_children:
            raw = text.node(child)
            if language == "java":
                candidates.append((child, r"@Table\s*\(\s*name\s*=\s*" + literal + r"\s*\)", "mapped"))
                if raw in ("@Entity", "@Entity()"):
                    default, entity = True, child
            elif language == "c_sharp":
                candidates.append((child, r"Table\s*\(\s*" + literal + r"\s*\)", "mapped"))
    found = [
        (m.group(2), mode, c) for c, pattern, mode in candidates if (m := re.fullmatch(pattern, text.node(c).strip()))
    ]
    declared = sum(
        bool(
            re.match(
                r"^(?:__tablename__|db_table|static\s+tableName|self\.table_name|@Table|Table)(?!\w)",
                text.node(c).strip(),
            )
        )
        for c, _, _ in candidates
    )
    if len(found) == 1 and declared == 1:
        table, mode, child = found[0]
        return Binding("mapping", table, mode, text.span(child), owner)
    if default and not found and not any(re.match(r"@(?:\w+\.)*Table\b", text.node(c)) for c, _, _ in candidates):
        return Binding("mapping", name, "mapped", text.span(entity) if entity is not None else text.span(node), owner)
    return None


def _masked(t: dict[str, Any], text: str) -> str:
    """Blank the macro names a grammar cannot parse, such as an export macro before a class name, keeping offsets.

    @param t (dict[str, Any]): the language tables, whose "macros" patterns capture the names to blank.
    @param text (str): the file text.
    @return (str): the text with each captured name replaced by spaces.
    """
    for pattern in t.get("macros", []):
        spans = [m.span(1) for m in re.finditer(pattern, text) if m.group(1).isascii()]
        for start, end in reversed(spans):
            text = text[:start] + " " * (end - start) + text[end:]
    if t.get("branches"):
        return _first_branch(text)
    return _unguarded(text) if t.get("preprocessor") else text


def _closed(t: dict[str, Any], text: str) -> str:
    """Put a ";" in place of the space before each brace that closes a one-line body, for a grammar that needs it.

    @param t (dict[str, Any]): the language tables, whose "closers" patterns match the lines with such bodies.
    @param text (str): the file text.
    @return (str): the text, with the same offsets.
    """
    for pattern in t.get("closers", []):
        text = re.sub(pattern, lambda line: _CLOSER.sub(";", line[0]), text)
    return text


def _first_branch(text: str) -> str:
    """Keep only the first branch of each conditional directive block, blanking the directives and the other branches.

    @param text (str): the file text.
    @return (str): the text with those lines replaced by spaces, keeping offsets.
    """
    lines = text.split("\n")
    stack: list[bool] = []
    for k, line in enumerate(lines):
        found = _DIRECTIVE.match(line)
        word = found.group(1) if found else ""
        dropped = any(stack)
        if word.startswith("if"):
            stack.append(False)
        elif word == "endif" and stack:
            stack.pop()
        elif word and stack:
            stack[-1] = True
        if (word or dropped) and line.isascii():
            lines[k] = " " * len(line.rstrip("\r")) + line[len(line.rstrip("\r")) :]
    return "\n".join(lines)


def _unguarded(text: str) -> str:
    """Blank the directives of each conditional block that has no else branch, so its body parses as plain code.

    @param text (str): the file text.
    @return (str): the text with those directive lines, up to any comment, replaced by spaces.
    """
    lines = text.split("\n")
    stack: list[tuple[list[int], bool]] = []
    blank: list[int] = []
    i = 0
    while i < len(lines):
        span = [i]
        while lines[span[-1]].rstrip("\r").endswith("\\") and span[-1] + 1 < len(lines):
            span.append(span[-1] + 1)
        found = _DIRECTIVE.match(lines[i])
        word = found.group(1) if found else ""
        if word.startswith("if"):
            stack.append((span, False))
        elif word == "endif" and stack:
            opened, other = stack.pop()
            blank.extend([] if other else [*opened, *span])
        elif word and stack:
            stack[-1] = (stack[-1][0], True)
        i = span[-1] + 1
    for k in blank:
        line = lines[k]
        cut = min((at for at in (line.find("//"), line.find("/*")) if at >= 0), default=len(line.rstrip("\r")))
        if line[:cut].isascii():
            lines[k] = " " * cut + line[cut:]
    return "\n".join(lines)


def parse_file(source: SourceFile) -> FileModel:
    """Parse one source file into its declarations, module references, call sites, bindings, and syntax notices.

    @param source (SourceFile): the file, with its language and text.
    @return (FileModel): the parsed file; raises RuntimeError when the parser returns no tree.
    """
    import tree_sitter

    lang, query = cast("tuple[Language, Query]", _grammar(source.language))
    t = tables(source.language)
    data = source.text.encode("utf-8")
    text = _Text(source.text, data)
    masked = _masked(t, source.text)
    tree = tree_sitter.Parser(lang).parse(masked.encode("utf-8"))
    if tree is None:
        raise RuntimeError("the parser returned no tree")
    model = FileModel(source=source, lines=len(text.line_starts))
    root = tree.root_node
    if root.has_error:
        model.notices.extend(_errors(root, source.source_id))
        closed = _closed(t, masked)
        retried = tree_sitter.Parser(lang).parse(closed.encode("utf-8")) if closed != masked else None
        left = _errors(retried.root_node, source.source_id) if retried is not None else model.notices
        if retried is not None and len(left) < len(model.notices):
            root, model.notices = retried.root_node, left
    roles: dict[int, tuple[Any, set[str]]] = {}
    for role, nodes in tree_sitter.QueryCursor(query).captures(root).items():
        for node in nodes:
            roles.setdefault(node.id, (node, set()))[1].add(role)
    ordered = sorted(roles.values(), key=lambda item: (item[0].start_byte, -item[0].end_byte, item[0].type))
    directory = posixpath.dirname(source.path)
    relative = re.compile(t["relative"]) if "relative" in t else None
    require = t.get("require")
    labels = _Labels(t, (node for node, kinds in ordered if "call" in kinds), text)

    def called(node: Node) -> str:
        return _clean(_callee(t["calls"][node.type], node, text), _LIMITS["callee"])

    def plain(node: Node) -> str:
        wrapped = source.language in _WRAPPING and node.type in _CALLED_FIELD
        return _plain_callee(node.child_by_field_name(_CALLED_FIELD[node.type]), text) if wrapped else ""

    def module(raw: str, rel: bool, node: Node) -> bool:
        spec = _specifier(raw)
        if spec:
            model.modules.append(
                ModuleRef(
                    specifier=spec,
                    module=_module_name(directory, spec, rel),
                    relative=rel,
                    span=text.span(node),
                    excerpt=text.node(node)[: _LIMITS["import"]],
                )
            )
        return bool(spec)

    listed = _listed_exports(t, root, text)
    stack: list[tuple[int, int]] = []
    heads: set[int] = set()
    specs: list[tuple[Node, int]] = []
    for node, kinds in ordered:
        while stack and stack[-1][1] <= node.start_byte:
            stack.pop()
        parent = stack[-1][0] if stack else None
        declared = _declaration(t, node, text) if "decl" in kinds or "call" in kinds else None
        if declared is not None:
            kind, raw, head = declared
            if head is not None:
                heads.add(head.id)
            name = _clean(raw, _LIMITS["callee"])
            owner = model.declarations[parent] if parent is not None and name else None
            owned = kind in ("function", "method") or source.language in ("c", "cpp", "rust")
            owner_type = _owner_type(source.language, node, text) if name and owned else None
            held = _holder(node, text) if name and node.type == "method_definition" else ""
            parts = (owner.qualified if owner is not None else "", held, owner_type)
            prefix = ".".join(part for part in parts if part)
            if name and _has_control(prefix + name):
                line = node.start_point[0] + 1
                message = f"line {line} declares a name with a control character; the declaration is skipped"
                model.notices.append(CodeNotice(path=source.source_id, line=line, code="invalid_name", message=message))
            elif name:
                if kind == "function" and (owner_type or (owner is not None and owner.kind in _METHOD_OWNERS)):
                    kind = "method"
                spec = t["declarations"].get(node.type)
                last = node.parent if isinstance(spec, dict) and spec.get("rest") and node.parent else node
                body = text.node(node)
                model.declarations.append(
                    Declaration(
                        kind=kind,
                        name=name,
                        qualified=prefix + "." + name if prefix else name,
                        parent=parent,
                        owner_type=owner_type,
                        span=text.span(node, last),
                        signature=body.split("\n", 1)[0].rstrip()[: _LIMITS["signature"]],
                        excerpt=body[: _LIMITS["declaration"]],
                        stub=_stub(t, node, text),
                        exported=isinstance(spec, dict) and "patterns" in spec,
                        visible=_exported(t, node, text, (kind, name), owner, listed),
                        bodyless=node.type.endswith("_signature"),
                    )
                )
                specs.append((node, len(model.declarations) - 1))
                if kind == "class":
                    mapping = _table(node, text, model)
                    if mapping is not None:
                        model.bindings.append(mapping)
                stack.append((len(model.declarations) - 1, last.end_byte))
                continue
        if declared is not None and "elixir" in t:
            continue
        if "call" in kinds and node.id not in heads:
            callee = called(node)
            if not callee:
                continue
            if require is not None and callee in require["callees"]:
                arg = node.child_by_field_name(require["argument"]) or _first_of(node, (require["argument"],))
                if arg is not None and arg.type not in require["types"]:
                    named = arg.named_children
                    arg = named[0] if named else None
                if arg is not None and arg.type in require["types"]:
                    raw = text.node(arg)
                    rel = require["callees"][callee] or bool(relative and relative.search(raw))
                    if module(raw, rel, node):
                        continue
            model.calls.append(
                CallSite(
                    callee=callee,
                    caller=parent,
                    span=text.span(node),
                    excerpt=text.node(node)[: _LIMITS["call"]],
                    args=_arity(t, node),
                    label=labels.of(t["calls"][node.type], node),
                    plain=plain(node),
                )
            )
        if "import" in kinds:
            rule = t["imports"][node.type]
            if rule.get("rest"):
                raws = [text.data[node.children[0].end_byte : node.end_byte].decode("utf-8").rstrip(";")]
            else:
                raws = [raw for name_node in _import_nodes(rule, node) for raw in _listed(name_node, text)]
            for raw in raws:
                module(raw, bool(relative and relative.search(raw.strip())), node)
    _resolution(source.language, t, root, text, model, lambda node: plain(node) or called(node))
    if source.language == "go":
        model.go = read_types(root, specs, source.path, text.node)
    possible = _queries(source.language, "possible")
    if possible is not None and "preprocessor" in t:
        model.possible = read_pointers(possible, root, text, t["id"] == "cpp")
    elif possible is not None:
        model.possible = read_emitters(possible, root, text, _literal)
    return model
