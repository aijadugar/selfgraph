from __future__ import annotations

from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from ..models import CodeNotice

if TYPE_CHECKING:
    from ._go import GoFile

__all__ = [
    "Span",
    "Declaration",
    "ModuleRef",
    "CallSite",
    "Binding",
    "Route",
    "Request",
    "Reference",
    "SourceFile",
    "FileModel",
    "ProjectModel",
    "ResolvedEdge",
]


@dataclass(frozen=True)
class Span:
    start: int
    end: int
    line: int
    column: int
    end_line: int
    end_column: int


@dataclass
class Declaration:
    kind: str
    name: str
    qualified: str
    parent: int | None
    owner_type: str | None
    span: Span
    signature: str
    excerpt: str
    stub: bool = False
    exported: bool = False
    visible: bool = False
    bodyless: bool = False
    id: str = ""


@dataclass
class ModuleRef:
    specifier: str
    module: str
    relative: bool
    span: Span
    excerpt: str
    id: str = ""


@dataclass
class CallSite:
    callee: str
    caller: int | None
    span: Span
    excerpt: str
    id: str = ""
    args: int = -1
    label: str = ""
    plain: str = ""


@dataclass(eq=False)
class Binding:
    kind: str
    name: str
    value: str
    span: Span
    owner: int | None = None


@dataclass
class Route:
    method: str
    path: str
    handler: str
    at: int
    span: Span
    excerpt: str
    id: str = ""


@dataclass
class Request:
    method: str
    path: str
    client: str
    host: bool
    at: int
    span: Span
    excerpt: str


@dataclass
class Reference:
    name: str
    at: int
    span: Span
    excerpt: str


@dataclass
class SourceFile:
    root: int
    path: str
    source_id: str
    language: str
    text: str
    context: bool = False


@dataclass
class FileModel:
    source: SourceFile
    lines: int
    declarations: list[Declaration] = field(default_factory=list)
    modules: list[ModuleRef] = field(default_factory=list)
    calls: list[CallSite] = field(default_factory=list)
    bindings: list[Binding] = field(default_factory=list)
    scopes: list[tuple[int, int]] = field(default_factory=list)
    comprehensions: list[tuple[int, int]] = field(default_factory=list)
    routes: list[Route] = field(default_factory=list)
    requests: list[Request] = field(default_factory=list)
    references: list[Reference] = field(default_factory=list)
    notices: list[CodeNotice] = field(default_factory=list)
    go: GoFile | None = None
    possible: Any = None
    id: str = ""


@dataclass
class ProjectModel:
    roots: list[str]
    names: list[str]
    files: list[FileModel] = field(default_factory=list)
    configs: list[dict[str, str]] = field(default_factory=list)


@dataclass(frozen=True)
class ResolvedEdge:
    source_id: str
    from_id: str
    type: str
    to_id: str
    span: Span
    excerpt: str
    resolution: str
