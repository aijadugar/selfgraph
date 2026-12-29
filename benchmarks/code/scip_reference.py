from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import resolve_accuracy as ra  # noqa: E402

from selfgraph.code._scip import (  # noqa: E402
    DEFINITION,
    Document,
    Index,
    constructed,
    read_index,
    symbol_name,
)

UTF8, UTF16, UTF32 = 1, 2, 3
UTF16_TOOLS = ("scip-java", "scip-dotnet", "scip-typescript")
_WORD = re.compile(r"[A-Za-z_$@][\w$]*[?!]?")


def pick(symbols: list[str], name: str) -> list[str] | None:
    """Choose the symbols a call's callee name refers to among those an index records at its position.

    @param symbols (list[str]): the referenced symbols at the callee name.
    @param name (str): the callee name.
    @return (list[str] | None): the symbols to follow, or None when the name invokes a macro, which no declaration
        stands for.
    """
    if any(symbol.endswith("!") for symbol in symbols):
        return None
    named = [symbol for symbol in symbols if symbol_name(constructed(symbol)) == name]
    return named or symbols


def _columns(line: str, offset: int, encoding: int) -> int:
    """Turn a SCIP column offset into a count of characters.

    @param line (str): the line's text.
    @param offset (int): the offset in the document's position encoding.
    @param encoding (int): 1 for UTF-8 bytes, 2 for UTF-16 code units, 3 for characters.
    @return (int): the 0-based character column.
    """
    if encoding == UTF32:
        return offset
    if encoding == UTF16:
        units = chars = 0
        for char in line:
            if units >= offset:
                break
            units += 2 if ord(char) > 0xFFFF else 1
            chars += 1
        return chars
    return len(line.encode("utf-8")[:offset].decode("utf-8", "ignore"))


def _callee_at(text: str, start: int, end: int, callee: str) -> tuple[int, str] | None:
    """Find the name a call site calls.

    @param text (str): the file text.
    @param start (int): the call's start offset.
    @param end (int): the call's end offset.
    @param callee (str): the callee text the indexer recorded.
    @return (tuple[int, str] | None): the character offset and text of the callee's last name, or None when it
        cannot be found.
    """
    words = _WORD.findall(callee.replace("::", ".").replace("->", ".").split(".")[-1])
    if not words:
        return None
    last = words[0]
    body = text[start:end]
    at = body.find(callee)
    if at >= 0:
        tail = body.rfind(last, at, at + len(callee))
        if tail >= 0:
            return start + tail, last
    found = re.search(r"(?<![\w$])" + re.escape(last) + r"(?![\w$])", body)
    return (start + found.start(), last) if found else None


def reference_rows(project: Any, index: Index, prefix: str = "") -> list[dict[str, Any]]:
    """Answer each call site SelfGraph parses with the definition a SCIP index gives for its callee name.

    @param project (Any): the ProjectModel from resolve_accuracy.build.
    @param index (Index): the SCIP index, its paths relative to the directory it was built in.
    @param prefix (str): the measured root relative to that directory, "" when they are the same.
    @return (list[dict[str, Any]]): reference rows in the format resolve_accuracy reads, one per call site in a
        document the index covers.
    """
    lead = prefix.strip("/") + "/" if prefix.strip("/") not in ("", ".") else ""
    by_path = {model.source.path: model for model in project.files}
    encoding_default = UTF16 if index.tool in UTF16_TOOLS else UTF8
    lines: dict[str, list[str]] = {}
    documents: dict[str, Document] = {}
    for doc in index.documents:
        if doc.path.startswith(lead) and doc.path[len(lead) :] in by_path:
            documents[doc.path[len(lead) :]] = doc
    definitions: dict[str, list[tuple[str, int, int, int]]] = {}
    locals_: dict[tuple[str, str], list[tuple[str, int, int, int]]] = {}
    references: dict[str, dict[int, list[tuple[int, int, str]]]] = {}
    for path, doc in documents.items():
        text_lines = lines.setdefault(path, by_path[path].source.text.split("\n"))
        encoding = doc.encoding or encoding_default
        at: dict[int, list[tuple[int, int, str]]] = {}
        for numbers, symbol, roles in doc.occurrences:
            if len(numbers) < 4 or not symbol or numbers[0] >= len(text_lines):
                continue
            row = numbers[0]
            column = _columns(text_lines[row], numbers[1], encoding)
            end = _columns(text_lines[row], numbers[3], encoding) if numbers[2] == row else column + 1
            if roles & DEFINITION:
                site = (path, row, column, end)
                if symbol.startswith("local "):
                    locals_.setdefault((path, symbol), []).append(site)
                else:
                    definitions.setdefault(symbol, []).append(site)
            else:
                at.setdefault(row, []).append((column, end, symbol))
        references[path] = at

    def target(path: str, symbol: str) -> dict[str, Any] | None:
        """Locate the in-root declaration a symbol, or else the type it constructs, is defined at.

        @param path (str): the file the reference is in.
        @param symbol (str): the referenced symbol.
        @return (dict[str, Any] | None): the target fields, or None outside the root or off a declaration.
        """
        for each in dict.fromkeys((symbol, constructed(symbol))):
            sites = locals_.get((path, each), []) if each.startswith("local ") else definitions.get(each, [])
            for file, row, column, end in sites:
                name = lines[file][row][column:end]
                if ra._innermost(by_path[file], name, row + 1, column + 1) is not None:
                    return {
                        "target_file": file,
                        "target_line": row + 1,
                        "target_column": column + 1,
                        "target_name": name,
                    }
        return None

    rows: list[dict[str, Any]] = []
    for path in sorted(documents):
        model = by_path[path]
        text = model.source.text
        at = references[path]
        names: list[str | None] = []
        symbols: list[list[str]] = []
        for call in model.calls:
            found = _callee_at(text, call.span.start, call.span.end, call.callee)
            hits: list[str] = []
            if found is not None:
                line = text.count("\n", 0, found[0])
                column = found[0] - (text.rfind("\n", 0, found[0]) + 1)
                on_line = at.get(line, [])
                hits = [symbol for start, _, symbol in on_line if start == column]
                hits = hits or [symbol for start, end, symbol in on_line if start < column < end]
                if found[1] == "new" and any(constructed(symbol) != symbol for symbol in hits):
                    hits = [symbol for _, end, symbol in on_line if end == column - 1 and symbol.endswith("#")] or hits
            names.append(found[1] if found else None)
            symbols.append(hits)
        for number, call in enumerate(model.calls):
            span, name, hits = call.span, names[number], symbols[number]
            chosen = pick(hits, name) if hits and name else None
            if not hits and name:
                outer = sorted(
                    (other.span.end - other.span.start, index)
                    for index, other in enumerate(model.calls)
                    if other.span.start <= span.start and span.end <= other.span.end and index != number
                )
                for _, index in outer:
                    chosen = [symbol for symbol in symbols[index] if symbol_name(constructed(symbol)) == name]
                    if chosen:
                        break
            row: dict[str, Any] = {
                "file": path,
                "line": span.line,
                "column": span.column,
                "end_line": span.end_line,
                "end_column": span.end_column,
                "target_file": None,
            }
            targets = {json.dumps(t, sort_keys=True) for t in (target(path, s) for s in chosen or []) if t}
            if len(targets) == 1:
                row.update(json.loads(targets.pop()))
            rows.append(row)
    return rows


def main(argv: list[str] | None = None) -> None:
    """Parse the flags, convert one SCIP index, and write the reference file.

    @param argv (list[str] | None): the arguments, or None for the command line.
    @return (None): nothing.
    """
    parser = argparse.ArgumentParser(description="Turn a SCIP index into reference answers for resolve_accuracy.")
    parser.add_argument("root", help="the source root to measure")
    parser.add_argument("index", help="the index.scip file")
    parser.add_argument("out", help="where to write the reference JSON")
    parser.add_argument("--language", action="append", required=True, help="language ids to read; repeat")
    parser.add_argument("--prefix", default="", help="the root relative to the directory the index was built in")
    args = parser.parse_args(argv)
    project = ra.build(args.root, args.language)
    rows = reference_rows(project, read_index(args.index), args.prefix)
    Path(args.out).write_text(json.dumps(rows) + "\n", "utf-8")
    resolved = sum(1 for row in rows if row["target_file"])
    print(f"{len(rows)} calls, {resolved} resolved inside the root", file=sys.stderr)


if __name__ == "__main__":
    main()
