from __future__ import annotations

import argparse
import ast
import json
import os
import re
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from selfgraph.code._facts import assign_ids
from selfgraph.code._files import check_roots, walk
from selfgraph.code._index import _parse_all
from selfgraph.code._model import Declaration, FileModel, ProjectModel
from selfgraph.code._parse import available
from selfgraph.code._resolve import resolve
from selfgraph.models import CodeLimits

CALL_TYPES = ("CALLS", "CONSTRUCTS")
DEF_KINDS = ("function", "method", "class", "struct", "interface", "enum", "type")
CONSTRUCTOR_NAMES = ("constructor", "__construct", "__init__", "initialize", "init")


@dataclass
class Tally:
    calls: int = 0
    targetable: int = 0
    reference: int = 0
    ours: int = 0
    agree: int = 0
    disagree: int = 0
    unverified: int = 0
    honest: int = 0
    edges_reference: set[tuple[str, str]] = field(default_factory=set)
    edges_ours: set[tuple[str, str]] = field(default_factory=set)
    examples: list[dict[str, Any]] = field(default_factory=list)


def _positive(text: str) -> int:
    """Parse a positive integer flag.

    @param text (str): the flag value.
    @return (int): the number; raises ArgumentTypeError otherwise.
    """
    try:
        value = int(text)
    except ValueError:
        value = 0
    if value < 1:
        raise argparse.ArgumentTypeError(f"expected a positive integer, got {text!r}")
    return value


def build(root: str, languages: list[str]) -> ProjectModel:
    """Walk and parse one root with SelfGraph's code indexer, without a graph store.

    @param root (str): the root directory.
    @param languages (list[str]): the language ids to read.
    @return (ProjectModel): the parsed project, with ids assigned.
    """
    real, prefixes = check_roots([root])
    found = walk(real, prefixes, languages=languages, patterns=[], limits=CodeLimits(), available=available)
    models = [model for model in _parse_all(found.files) if model is not None]
    project = ProjectModel(roots=real, names=prefixes, files=models, configs=found.configs)
    assign_ids(project)
    return project


def _innermost(model: FileModel, name: str, line: int, column: int) -> Declaration | None:
    """The innermost declaration of a file with a given name whose span holds a position.

    @param model (FileModel): the file.
    @param name (str): the declared name.
    @param line (int): the 1-based line.
    @param column (int): the 1-based column.
    @return (Declaration | None): the declaration, or None.
    """
    best: Declaration | None = None
    for decl in model.declarations:
        span = decl.span
        if decl.name != name or decl.kind not in DEF_KINDS:
            continue
        inside = (span.line, span.column) <= (line, column) <= (span.end_line, span.end_column)
        if inside and (best is None or (span.line, span.column) >= (best.span.line, best.span.column)):
            best = decl
    return best


def _caller(model: FileModel, index: int | None) -> str:
    """Name the declaration around a call, or the file for top-level code.

    @param model (FileModel): the file.
    @param index (int | None): the caller's declaration index.
    @return (str): the caller's entity id.
    """
    return model.id if index is None else model.declarations[index].id


def _jedi_positions(text: str) -> dict[tuple[int, int, int, int], tuple[int, int, str]]:
    """Map each Python call's span to the position and name of the identifier it calls.

    @param text (str): the file text.
    @return (dict[tuple[int, int, int, int], tuple[int, int, str]]): (line, column, end line, end column) of each
        call, columns 1-based in characters, to (line, 0-based character column, name) of its callee's last name.
    """
    try:
        tree = ast.parse(text)
    except (SyntaxError, ValueError):
        return {}
    lines = text.split("\n")

    def chars(line: int, offset: int) -> int:
        """Turn a UTF-8 byte offset within a line into a character count.

        @param line (int): the 1-based line.
        @param offset (int): the byte offset within it.
        @return (int): the characters before that offset.
        """
        return len(lines[line - 1].encode("utf-8")[:offset].decode("utf-8", "ignore"))

    out: dict[tuple[int, int, int, int], tuple[int, int, str]] = {}
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call) or node.end_lineno is None or node.end_col_offset is None:
            continue
        func = node.func
        start = (
            node.lineno,
            chars(node.lineno, node.col_offset) + 1,
            node.end_lineno,
            chars(node.end_lineno, node.end_col_offset) + 1,
        )
        if isinstance(func, ast.Name):
            out[start] = (func.lineno, chars(func.lineno, func.col_offset), func.id)
        elif isinstance(func, ast.Attribute) and func.end_lineno is not None and func.end_col_offset is not None:
            end = chars(func.end_lineno, func.end_col_offset)
            out[start] = (func.end_lineno, end - len(func.attr), func.attr)
    return out


def _key(path: str, span: Any) -> tuple[str, int, int, int, int]:
    """Identify a call by its file and span.

    @param path (str): the file path relative to the root.
    @param span (Any): the call's span.
    @return (tuple[str, int, int, int, int]): the key.
    """
    return path, span.line, span.column, span.end_line, span.end_column


def jedi_reference(project: ProjectModel, max_files: int, max_calls: int) -> dict[tuple[str, int, int, int, int], Any]:
    """Ask Jedi where each sampled Python call goes, keeping only targets inside the root.

    @param project (ProjectModel): the parsed project.
    @param max_files (int): the most files to sample, in path order.
    @param max_calls (int): the most calls to sample per file, in document order.
    @return (dict[tuple[str, int, int, int, int], Any]): per sampled call, the target declaration id, or None when
        Jedi finds no single target inside the root.
    """
    import jedi

    root = project.roots[0]
    parent = os.path.dirname(root)
    sys_path = [root, parent] if os.path.exists(os.path.join(root, "__init__.py")) else [root]
    jproject = jedi.Project(root, sys_path=sys_path, smart_sys_path=False)
    by_path = {model.source.path: model for model in project.files}
    out: dict[tuple[str, int, int, int, int], Any] = {}
    for model in sorted(project.files, key=lambda m: m.source.path)[:max_files]:
        text = model.source.text
        positions = _jedi_positions(text)
        script = jedi.Script(text, path=os.path.join(root, model.source.path), project=jproject)
        for call in model.calls[:max_calls]:
            key = _key(model.source.path, call.span)
            position = positions.get(key[1:])
            if position is None:
                continue
            line, column, name = position
            try:
                names = script.goto(line, column, follow_imports=True)
            except Exception:  # noqa: BLE001
                out[key] = None
                continue
            targets: set[str] = set()
            for found in names:
                path = str(found.module_path or "")
                if not path.startswith(root + os.sep) or found.type not in ("function", "class") or found.line is None:
                    continue
                target_model = by_path.get(os.path.relpath(path, root).replace(os.sep, "/"))
                decl = _innermost(target_model, found.name, found.line, found.column + 1) if target_model else None
                if decl is not None:
                    targets.add(decl.id)
            out[key] = targets.pop() if len(targets) == 1 else None
    return out


def file_reference(project: ProjectModel, path: str) -> dict[tuple[str, int, int, int, int], Any]:
    """Read a reference resolver's answers from a JSON file of call spans and target declarations.

    @param project (ProjectModel): the parsed project.
    @param path (str): the JSON file: a list of {file, line, column, end_line, end_column, target_file, target_line,
        target_column, target_name}, columns 1-based, with target_file null when the reference found no target
        inside the root.
    @return (dict[tuple[str, int, int, int, int], Any]): per call, the target declaration id or None.
    """
    by_path = {model.source.path: model for model in project.files}
    out: dict[tuple[str, int, int, int, int], Any] = {}
    for row in json.loads(Path(path).read_text("utf-8")):
        key = (row["file"], row["line"], row["column"], row["end_line"], row["end_column"])
        target = by_path.get(row["target_file"]) if row.get("target_file") else None
        decl = _innermost(target, row["target_name"], row["target_line"], row["target_column"]) if target else None
        out[key] = decl.id if decl is not None else None
    return out


def _overloads(eid: str | None) -> str | None:
    """Fold the ids of a function's overload signatures and its body into one, the way they read in source.

    @param eid (str | None): a declaration id, where a repeated name carries "#2", "#3", and so on.
    @return (str | None): the id without that suffix.
    """
    return re.sub(r"#\d+$", "", eid) if eid is not None else None


def constructors(project: ProjectModel) -> dict[str, str]:
    """Map each constructor's declaration id to its class's, so a construction counts the same whichever one it names.

    @param project (ProjectModel): the parsed project.
    @return (dict[str, str]): constructor ids, without overload suffixes, to class ids.
    """
    out: dict[str, str] = {}
    for model in project.files:
        for decl in model.declarations:
            owner = model.declarations[decl.parent] if decl.parent is not None else None
            if decl.kind != "method" or owner is None or owner.kind not in ("class", "struct"):
                continue
            if decl.name == owner.name or decl.name in CONSTRUCTOR_NAMES:
                out[str(_overloads(decl.id))] = owner.id
    return out


def score(project: ProjectModel, reference: dict[tuple[str, int, int, int, int], Any], examples: int) -> Tally:
    """Compare SelfGraph's resolved calls with a reference resolver's, call by call and edge by edge.

    @param project (ProjectModel): the parsed project.
    @param reference (dict[tuple[str, int, int, int, int], Any]): the reference answers for the sampled calls.
    @param examples (int): how many disagreements to keep for inspection.
    @return (Tally): the counts.
    """
    edges = resolve(project)
    ours: dict[tuple[str, int, int, int, int], str] = {}
    sids = {model.source.source_id: model.source.path for model in project.files}
    for edge in edges:
        if edge.type in CALL_TYPES:
            ours[_key(sids[edge.source_id], edge.span)] = edge.to_id
    names = {d.name for model in project.files for d in model.declarations if d.kind in DEF_KINDS}
    folded = constructors(project)
    tally = Tally()
    for model in project.files:
        for call in model.calls:
            key = _key(model.source.path, call.span)
            if key not in reference:
                continue
            tally.calls += 1
            mine = _overloads(ours.get(key))
            truth = _overloads(reference[key])
            mine, truth = folded.get(mine or "", mine), folded.get(truth or "", truth)
            caller = _caller(model, call.caller)
            last = call.callee.replace("::", ".").replace("->", ".").split(".")[-1]
            if last in names:
                tally.targetable += 1
                tally.honest += mine is not None
            if truth is not None:
                tally.reference += 1
                tally.edges_reference.add((caller, truth))
            if mine is not None:
                tally.ours += 1
                tally.edges_ours.add((caller, mine))
                if truth is None:
                    tally.unverified += 1
                elif truth == mine:
                    tally.agree += 1
                else:
                    tally.disagree += 1
            if (truth is not None or mine is not None) and truth != mine and len(tally.examples) < examples:
                tally.examples.append(
                    {"call": f"{key[0]}:{key[1]}", "callee": call.callee, "ours": mine, "reference": truth}
                )
    return tally


def _pct(part: int, whole: int) -> float | None:
    """A percentage with one decimal, or None for an empty whole.

    @param part (int): the part.
    @param whole (int): the whole.
    @return (float | None): the percentage.
    """
    return round(100 * part / whole, 1) if whole else None


def summary(tally: Tally) -> dict[str, Any]:
    """Turn the counts into precision and recall figures.

    @param tally (Tally): the counts.
    @return (dict[str, Any]): the figures and the counts behind them.
    """
    shared = tally.edges_ours & tally.edges_reference
    return {
        "calls": tally.calls,
        "reference_resolved": tally.reference,
        "selfgraph_resolved": tally.ours,
        "agree": tally.agree,
        "disagree": tally.disagree,
        "unverified": tally.unverified,
        "precision": _pct(tally.agree, tally.agree + tally.disagree),
        "precision_strict": _pct(tally.agree, tally.ours),
        "recall": _pct(tally.agree, tally.reference),
        "edge_precision": _pct(len(shared), len(tally.edges_ours)),
        "edge_recall": _pct(len(shared), len(tally.edges_reference)),
        "honest_rate": _pct(tally.honest, tally.targetable),
        "targetable": tally.targetable,
    }


def main() -> None:
    """Parse the flags, measure one root, and print the figures.

    @return (None): nothing.
    """
    parser = argparse.ArgumentParser(description="Measure SelfGraph call resolution against a reference resolver.")
    parser.add_argument("root", help="the source root to measure")
    parser.add_argument("--language", action="append", help="language ids to read (default: python)")
    parser.add_argument("--reference", help="a JSON file of reference answers; without it, Jedi is asked")
    parser.add_argument("--max-files", type=_positive, default=400, help="the most files to sample")
    parser.add_argument("--max-calls", type=_positive, default=400, help="the most calls to sample per file")
    parser.add_argument("--examples", type=int, default=20, help="disagreements to print")
    parser.add_argument("--json", help="write the figures to this file")
    args = parser.parse_args()
    languages = args.language or ["python"]
    started = time.perf_counter()
    project = build(args.root, languages)
    if args.reference:
        reference = file_reference(project, args.reference)
    else:
        reference = jedi_reference(project, args.max_files, args.max_calls)
    tally = score(project, reference, args.examples)
    figures = summary(tally)
    figures["root"] = os.path.basename(os.path.abspath(args.root))
    figures["files"] = len(project.files)
    figures["seconds"] = round(time.perf_counter() - started, 1)
    print(json.dumps(figures, indent=2))
    for example in tally.examples:
        print(json.dumps(example), file=sys.stderr)
    if args.json:
        Path(args.json).write_text(json.dumps(figures, indent=2) + "\n", "utf-8")


if __name__ == "__main__":
    main()
