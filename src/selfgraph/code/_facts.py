from __future__ import annotations

import json
import posixpath
from collections.abc import Collection, Iterable
from functools import cache
from itertools import count
from typing import Any

from ..ids import _canonical_id, canonical_entity_id, content_hash
from ..models import EntityInput, EvidenceInput, Extraction, RelationInput
from ._languages import DATA, tables
from ._model import FileModel, ProjectModel, ResolvedEdge, Span
from ._resolve import FUNC_KINDS, PLACES

__all__ = ["CALL_EDGES", "MAX_ID_BYTES", "as_extraction", "assign_ids", "file_facts"]

CALL_EDGES = frozenset({"CALLS", "CONSTRUCTS"})
MAX_ID_BYTES = 1000
_TYPES: dict[str, str] = DATA["types"]


def _fit(eid: str) -> str:
    """Shorten an id that would pass the store's id size limit, keeping it unique with a digest of the full id.

    @param eid (str): the id.
    @return (str): the id, or its leading part followed by "~" and a digest of the whole.
    """
    data = eid.encode("utf-8")
    if len(data) <= MAX_ID_BYTES:
        return eid
    head = data[: MAX_ID_BYTES - 26].decode("utf-8", "ignore")
    return f"{head}~{content_hash(data)}"


def _numbered(eid: str, place: int) -> str:
    """The canonical form of an id at its place among those that share a spelling: plain first, then "#2", "#3".

    @param eid (str): the raw id.
    @param place (int): its number, from 1.
    @return (str): the canonical id.
    """
    return canonical_entity_id(_fit(eid if place == 1 else f"{eid}#{place}"))


def _unique(raw: Iterable[str], taken: Collection[str] = ()) -> list[str]:
    """Give each raw id its canonical form, numbering later ones that collide with an earlier one: "#2", "#3".

    @param raw (Iterable[str]): the ids, in the order that decides which one keeps the plain form.
    @param taken (Collection[str]): canonical ids none of them may get.
    @return (list[str]): the unique ids, in the same order.
    """
    seen: dict[str, int] = {}
    used = set(taken)
    out: list[str] = []
    for eid in raw:
        key = _numbered(eid, 1)
        place = seen.get(key, 0) + 1
        while (found := _numbered(eid, place)) in used:
            place += 1
        seen[key] = place
        used.add(found)
        out.append(found)
    return out


def _module_scope(language: str) -> str:
    """The language a module name belongs to: JavaScript for JS and TS, else the file's own.

    @param language (str): the file's language id.
    @return (str): the module language.
    """
    return tables(language).get("modules", language)


def _package_modules(project: ProjectModel) -> None:
    """Rename each relative import of a language with package markers, such as Python's __init__.py, to the dotted
    name it has from the top of its package when that top is a place the resolver searches, so it shares the id of
    the same module imported by name.

    @param project (ProjectModel): the parsed project; module references are renamed in place.
    @return (None): nothing.
    """
    rules = {f.source.language: tables(f.source.language).get("resolve", {}).get("modules", {}) for f in project.files}
    packages = {
        (f.source.root, posixpath.dirname(f.source.path))
        for f in project.files
        if posixpath.basename(f.source.path) in rules[f.source.language].get("packages", [])
    }
    for model in project.files:
        here = top = posixpath.dirname(model.source.path)
        while top and (model.source.root, top) in packages:
            top = posixpath.dirname(top)
        m = rules[model.source.language]
        if m.get("relative") != "dots" or top == here or top not in {PLACES.get(w) for w in m.get("search", [])}:
            continue
        prefix = top + "/" if top else ""
        for ref in model.modules:
            rest = ref.module[len(prefix) :]
            if ref.relative and ref.module.startswith(prefix) and rest and not rest.startswith(".."):
                ref.module, ref.relative = rest.replace("/", m.get("separator", "/")), False


def _id_path(model: FileModel) -> str:
    """The path a file's declaration and call site ids take: its source id, with the "#2" of a file id numbered apart.

    @param model (FileModel): the parsed file, with its file id assigned.
    @return (str): the path.
    """
    path = model.source.source_id
    place = next(n for n in count(1) if _numbered(f"file:{path}", n) == model.id)
    return path if place == 1 else f"{path}#{place}"


def _declaration_ids(model: FileModel) -> list[str]:
    """Give a file's declarations their ids, numbering stubs such as @overload signatures after the others of a name.

    CommonJS exports come after both.

    @param model (FileModel): the parsed file.
    @return (list[str]): the ids, in declaration order.
    """
    path = _id_path(model)
    order = sorted(
        range(len(model.declarations)), key=lambda i: (model.declarations[i].exported, model.declarations[i].stub)
    )
    raw = [f"{_TYPES[model.declarations[i].kind].lower()}:{path}:{model.declarations[i].qualified}" for i in order]
    ids = dict(zip(order, _unique(raw), strict=True))
    return [ids[i] for i in range(len(order))]


def assign_ids(project: ProjectModel, taken: Collection[str] = ()) -> None:
    """Give every file, declaration, module reference, call site, and endpoint of a project its "<type>:<path>[:<name>]"
    or "endpoint:<METHOD> <path>" id.

    @param project (ProjectModel): the parsed project; ids are set in place, and a later name that collides by case
        or spacing, in document or path order, gets a "#2" suffix, which a file passes on to the ids of its contents.
    @param taken (Collection[str]): the stored file ids of indexed files that this run neither parsed nor retires.
    @return (None): nothing.
    """
    _package_modules(project)
    files = sorted(project.files, key=lambda f: f.source.source_id)
    for model, fid in zip(files, _unique((f"file:{f.source.source_id}" for f in files), taken), strict=True):
        model.id = fid
    modules = sorted({(_module_scope(f.source.language), ref.module) for f in project.files for ref in f.modules})
    module_ids = dict(zip(modules, _unique(f"module:{scope}:{name}" for scope, name in modules), strict=True))
    endpoints = sorted({(route.method, route.path) for f in project.files for route in f.routes})
    endpoint_ids = dict(zip(endpoints, _unique(f"endpoint:{m} {p}" for m, p in endpoints), strict=True))
    for model in project.files:
        path = _id_path(model)
        for decl, did in zip(model.declarations, _declaration_ids(model), strict=True):
            decl.id = did
        scope = _module_scope(model.source.language)
        for ref in model.modules:
            ref.id = module_ids[(scope, ref.module)]
        keys = [(call.label or call.callee, i if "()" in call.label else -1) for i, call in enumerate(model.calls)]
        names = list(dict.fromkeys(keys))
        call_ids = dict(zip(names, _unique(f"callsite:{path}:{name}" for name, _ in names), strict=True))
        for call, key in zip(model.calls, keys, strict=True):
            call.id = call_ids[key]
        for route in model.routes:
            route.id = endpoint_ids[(route.method, route.path)]


def _evidence(path: str, span: Span, quote: str) -> dict[str, Any]:
    """Evidence that quotes a span of a file, with character offsets that slice the quote out of its text.

    @param path (str): the file's source id.
    @param span (Span): the span.
    @param quote (str): the bounded excerpt that starts the span.
    @return (dict[str, Any]): the evidence input.
    """
    return {"source_id": path, "quote": quote, "start_offset": span.start, "end_offset": span.start + len(quote)}


def file_facts(model: FileModel, edges: list[ResolvedEdge]) -> dict[str, Any]:
    """Build the facts one file states, with its File entity carrying a digest of them and of the file text.

    @param model (FileModel): the parsed file, with ids assigned.
    @param edges (list[ResolvedEdge]): the resolved edges attributed to this file.
    @return (dict[str, Any]): the facts, as insert.facts takes them.
    """
    source = model.source
    path = source.source_id
    language = source.language
    file_entity: dict[str, Any] = {
        "id": model.id,
        "type": "File",
        "name": path,
        "properties": {"path": path, "language": language, "lines": model.lines},
    }
    entities: list[dict[str, Any]] = [file_entity]
    relations: dict[tuple[str, str, str], dict[str, Any]] = {}
    quoted: set[tuple[str, str, str, int, str | None]] = set()

    def relate(
        from_id: str, rtype: str, to_id: str, span: Span, quote: str, many: bool, how: str = ""
    ) -> dict[str, Any]:
        """Add a relation, or merge new evidence and its line into the one with the same ends and type.

        @param from_id (str): the source entity id.
        @param rtype (str): the relation type.
        @param to_id (str): the target entity id.
        @param span (Span): the span the evidence quotes.
        @param quote (str): the bounded excerpt that starts the span.
        @param many (bool): whether the relation keeps every line in "lines" rather than one "line".
        @param how (str): the resolution kind, or "" for none.
        @return (dict[str, Any]): the relation's properties.
        """
        key = (from_id, rtype, to_id)
        if (*key, span.start, quote) in quoted:
            return relations[key]["properties"]
        evidence = _evidence(path, span, quote)
        rel = relations.get(key)
        if rel is None:
            props: dict[str, Any] = {"lines": [span.line]} if many else {"line": span.line}
            if how:
                props["resolution"] = how
            rel = relations[key] = {
                "from_entity": from_id,
                "type": rtype,
                "to_entity": to_id,
                "properties": props,
                "evidence": [evidence],
            }
        else:
            rel["evidence"].append(evidence)
            if many and (*key, span.line, None) not in quoted:
                rel["properties"]["lines"].append(span.line)
        quoted.update(((*key, span.start, quote), (*key, span.line, None)))
        return rel["properties"]

    for decl in model.declarations:
        entity: dict[str, Any] = {
            "id": decl.id,
            "type": _TYPES[decl.kind],
            "name": decl.qualified,
            "properties": {
                "path": path,
                "language": language,
                "line": decl.span.line,
                "column": decl.span.column,
                "end_line": decl.span.end_line,
                "end_column": decl.span.end_column,
                "signature": decl.signature,
            },
        }
        if decl.kind in FUNC_KINDS:
            entity["properties"]["exported"] = decl.visible
        if decl.name != decl.qualified:
            entity["aliases"] = [decl.name]
        entities.append(entity)
        owner = model.id if decl.parent is None else model.declarations[decl.parent].id
        relate(owner, "CONTAINS", decl.id, decl.span, decl.excerpt, False)
    scope = _module_scope(language)
    seen: set[str] = set()
    for ref in model.modules:
        if ref.id not in seen:
            seen.add(ref.id)
            props = {"language": scope, "relative": ref.relative}
            entities.append({"id": ref.id, "type": "Module", "name": ref.module, "properties": props})
        relate(model.id, "USES_MODULE", ref.id, ref.span, ref.excerpt, True)
    linked = {(edge.span.start, edge.span.end) for edge in edges if edge.type in CALL_EDGES}
    for call in model.calls:
        if call.id not in seen:
            seen.add(call.id)
            props = {"path": path, "language": language}
            entities.append({"id": call.id, "type": "CallSite", "name": call.label or call.callee, "properties": props})
        caller = model.id if call.caller is None else model.declarations[call.caller].id
        stated = relate(caller, "CALL_SITE", call.id, call.span, call.excerpt, True)
        if (call.span.start, call.span.end) not in linked:
            stated["unresolved"] = stated.get("unresolved", 0) + 1
    for route in model.routes:
        if route.id not in seen:
            seen.add(route.id)
            props = {"method": route.method, "path": route.path}
            entities.append(
                {"id": route.id, "type": "Endpoint", "name": f"{route.method} {route.path}", "properties": props}
            )
    for binding in model.bindings:
        if binding.kind == "mapping" and binding.owner is not None:
            decl = model.declarations[binding.owner]
            entities.append(
                {
                    "id": "table:" + decl.id.split(":", 1)[1],
                    "type": "Table",
                    "name": binding.name,
                    "properties": {"path": path, "language": language},
                }
            )
    for edge in edges:
        relate(edge.from_id, edge.type, edge.to_id, edge.span, edge.excerpt, True, edge.resolution)
    facts = {"entities": entities, "relations": list(relations.values())}
    digest = {"text": content_hash(source.text.encode("utf-8")), "facts": facts}
    file_entity["properties"]["digest"] = content_hash(json.dumps(digest, sort_keys=True).encode("utf-8"))
    return facts


@cache
def _templates() -> tuple[EntityInput, RelationInput, EvidenceInput]:
    """The models as_extraction copies, made on first use since checking one compiles the name patterns.

    @return (tuple[EntityInput, RelationInput, EvidenceInput]): one model of each kind.
    """
    return (
        EntityInput(type="File", name="file"),
        RelationInput(from_entity="file:a", type="CONTAINS", to_entity="file:b"),
        EvidenceInput(source_id="file"),
    )


def as_extraction(facts: dict[str, Any]) -> Extraction:
    """Build the models of one file's facts, with canonical ids and unchecked, since the insert checks every field.

    @param facts (dict[str, Any]): what file_facts returned.
    @return (Extraction): the facts.
    """
    an_entity, a_relation, an_evidence = _templates()
    entities = []
    for entity in facts["entities"]:
        values = {
            "aliases": [],
            "external_ids": {},
            **entity,
            "id": _canonical_id(entity["id"]),
            "name": entity["name"].strip(),
        }
        entities.append(an_entity.model_copy(update=values))
    relations = []
    for relation in facts["relations"]:
        evidence = [an_evidence.model_copy(update=ev) for ev in relation["evidence"]]
        ends = {key: _canonical_id(relation[key]) for key in ("from_entity", "to_entity")}
        values = {**relation, **ends, "evidence": evidence, "certifications": []}
        relations.append(a_relation.model_copy(update=values))
    return Extraction().model_copy(update={"entities": entities, "relations": relations})
