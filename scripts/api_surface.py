#!/usr/bin/env python3
import argparse
import importlib
import inspect
import re
import sys
from pathlib import Path
from types import UnionType
from typing import Annotated, Any, ForwardRef, Literal, TypeVar, Union, get_args, get_origin

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from pydantic import BaseModel  # noqa: E402

RECORD = ROOT / "tests" / "fixtures" / "api_python.txt"
MODULES = (
    "selfgraph",
    "selfgraph.code",
    "selfgraph.insert",
    "selfgraph.mcp.server",
    "selfgraph.resources",
    "selfgraph.testing",
)
SKIPPED_BASES = (object, BaseModel, Exception, BaseException)
ADDRESS = re.compile(r" at 0x[0-9a-fA-F]+")


def render(tp: Any) -> str:
    """Write a type annotation the same way on every Python version.

    @param tp (Any): the annotation, evaluated or as source text.
    @return (str): the annotation as text.
    """
    if isinstance(tp, str):
        return tp
    if tp is None or tp is type(None):
        return "None"
    if tp is Any:
        return "Any"
    if isinstance(tp, ForwardRef):
        return tp.__forward_arg__
    if isinstance(tp, TypeVar):
        return tp.__name__
    if isinstance(tp, list):
        return f"[{', '.join(render(a) for a in tp)}]"
    origin, args = get_origin(tp), get_args(tp)
    if origin is Annotated:
        return render(args[0])
    if origin is Literal:
        return f"Literal[{', '.join(repr(a) for a in args)}]"
    if origin in (Union, UnionType):
        return " | ".join(render(a) for a in args)
    if origin is not None:
        name = getattr(origin, "__name__", None) or str(origin).removeprefix("typing.")
        return f"{name}[{', '.join(render(a) for a in args)}]" if args else name
    return getattr(tp, "__name__", None) or str(tp).removeprefix("typing.")


def signature(fn: Any) -> str:
    """Write a callable's parameters, kinds, annotations, and defaults.

    @param fn (Any): the callable.
    @return (str): the signature, such as "(query: str, *, k: int = 20) -> SearchResult".
    """
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return "(...)"
    parts, starred = [], False
    for p in sig.parameters.values():
        if p.kind is p.KEYWORD_ONLY and not starred:
            parts.append("*")
        starred = starred or p.kind in (p.VAR_POSITIONAL, p.KEYWORD_ONLY)
        text = {p.VAR_POSITIONAL: "*", p.VAR_KEYWORD: "**"}.get(p.kind, "") + p.name
        if p.annotation is not p.empty:
            text += f": {render(p.annotation)}"
        if p.default is not p.empty:
            text += f" = {ADDRESS.sub('', repr(p.default))}"
        parts.append(text)
        if p.kind is p.POSITIONAL_ONLY:
            parts.append("/")
    tail = "" if sig.return_annotation is sig.empty else f" -> {render(sig.return_annotation)}"
    return f"({', '.join(parts)}){tail}"


def members(cls: type) -> list[str]:
    """Write the public fields, methods, and properties of a class, including inherited ones.

    @param cls (type): the class.
    @return (list[str]): one indented line per member, sorted by name.
    """
    lines = []
    if issubclass(cls, BaseModel):
        for name, field in cls.model_fields.items():
            default = "" if field.is_required() else f" = {'factory' if field.default_factory else repr(field.default)}"
            lines.append(f"  .{name}: {render(field.annotation)}{default}")
    seen = set(cls.model_fields) if issubclass(cls, BaseModel) else set()
    for klass in cls.__mro__:
        if klass in SKIPPED_BASES or klass.__module__ in ("typing", "builtins", "abc"):
            continue
        for name, value in vars(klass).items():
            if name in seen or (name.startswith("_") and name != "__init__"):
                continue
            seen.add(name)
            if isinstance(value, property):
                lines.append(f"  .{name}: property")
            elif isinstance(value, (staticmethod, classmethod)):
                lines.append(f"  .{name}{signature(getattr(cls, name))}")
            elif inspect.isfunction(value):
                lines.append(f"  .{name}{signature(value)}")
    return sorted(lines)


def surface() -> str:
    """Write the public API: every name each public module exports, with its signature or members.

    @return (str): the record, one line per name or member.
    """
    lines = []
    for module_name in MODULES:
        module = importlib.import_module(module_name)
        for name in sorted(module.__all__):
            obj = getattr(module, name)
            if get_origin(obj) or isinstance(obj, (TypeVar, UnionType)):
                lines.append(f"{module_name}.{name} = {render(obj)}")
            elif inspect.isclass(obj):
                bases = [b.__name__ for b in obj.__bases__ if b is not object]
                lines.append(f"{module_name}.{name}: class({', '.join(bases)})")
                lines += members(obj)
            elif callable(obj):
                lines.append(f"{module_name}.{name}{signature(obj)}")
            else:
                lines.append(f"{module_name}.{name}: {type(obj).__name__}")
    return "\n".join(lines) + "\n"


def main(argv: list[str] | None = None) -> int:
    """Rewrite the recorded Python API, or with --check fail when the code no longer matches it.

    @param argv (list[str] | None): command-line arguments.
    @return (int): 0 when the record matches, else 1.
    """
    parser = argparse.ArgumentParser(description=main.__doc__)
    parser.add_argument("--check", action="store_true", help="fail on drift instead of writing")
    args = parser.parse_args(argv)
    new = surface()
    old = RECORD.read_text(encoding="utf-8") if RECORD.exists() else ""
    if new == old:
        return 0
    if not args.check:
        RECORD.write_text(new, encoding="utf-8")
        return 0
    old_lines, new_lines = set(old.splitlines()), set(new.splitlines())
    for line in sorted(old_lines - new_lines):
        print(f"- {line}", file=sys.stderr)
    for line in sorted(new_lines - old_lines):
        print(f"+ {line}", file=sys.stderr)
    print("the recorded API is stale; run python scripts/api_surface.py", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
