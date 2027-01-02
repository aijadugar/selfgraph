from __future__ import annotations

import json
import posixpath
import re
from collections import defaultdict
from collections.abc import Iterator
from dataclasses import dataclass

from .. import _ops, _serde, ids
from .._export import _stem
from .._marks import MARK_CLASS
from .._unicode import ALNUM_CLASS, WORD_CLASS, LazyPattern, casefold, lower, upper
from ..errors import ValidationError, mask_uri
from ..ids import _require_str, canonical_entity_id, content_hash, entity_id, normalize_rel_type, normalize_text
from ..models import EntityInput, EvidenceInput, Extraction, InsertWarning, RelationInput
from ..schema import Schema, canonical_entity_ref, canonical_entity_type
from .chunking import _CLOSING, _FENCE, _FENCE_END, _HEADING, _LIST

_BREAK = re.compile(
    r"(?ais) {0,3}(?:([-_*])(?: *\1){2,} *|</?(?:address|article|aside|base|basefont|blockquote|body|dd|"
    r"caption|center|col|colgroup|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|"
    r"h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|pre|"
    r"script|search|section|style|summary|table|tbody|td|textarea|tfoot|th|thead|title|tr|track|ul)(?=[ />]|$).*)"
)
_DEEP = re.compile(r" {4,}" + _FENCE.pattern)
_QUOTE = re.compile(r" {0,3}> ?")
_ITEM = re.compile(_QUOTE.pattern + "|" + _LIST.pattern + r"(?: {1,4}(?=[^ ])|[ \t]|$)| {0,3}\[\^[^\]]+\]: *")
_LINK = re.compile(r"(?<![\\!])\[\[([^\[\]\n\x00]+)\]\]")
_SPAN = re.compile(
    r"(?<!\\)\||`+|<!---?>|<!--|--!?>|%%|</(pre|code|script|style|textarea)\s*>|<(?:pre|code|script|style|textarea)(?=[\s/>]|$)",
    re.I | re.A,
)
_MARKER = re.compile(
    _LINK.pattern + r"|(?<![\\`])`+|(?<!\\)(?:<!--|%%|<(?:pre|code|script|style|textarea)(?=[\s/>]|$))", re.I | re.A
)
_ESCAPED_PAIRS = re.compile(r"(?<!\\)(?:\\\\)+(?=\[\[|`|<!--|%%|<)")
_BOUNDARY = LazyPattern(
    rf"(?<=[.!?])(?<!(?<![{WORD_CLASS}])(?ai:Dr|Mr|Ms)\.)(?<!(?<![{WORD_CLASS}])(?ai:Mrs)\.)(?<!(?<![{WORD_CLASS}])(?ai:Prof)\.)\s+"
)
_TYPED = LazyPattern(rf"\s*([{ALNUM_CLASS}][{WORD_CLASS}{MARK_CLASS}]*)\s+")
_QUOTED = r""""(?:\\.|[^"\\\n])*"|'(?:''|[^'\n])*'"""
_COMMENT = re.compile(r"(?<!\w)(?:" + _QUOTED + r")|(?<!\S)#.*")
_VALUE = re.compile(_QUOTED + r"""|[^,'"\s][^,]*""")
_EXPORT = re.compile(
    r'^---\nid: (".+")\ntype: "(.+)"\n(?:aliases: \[.*\]\n)?---\n# (.+)\n'
    r"(?:\n## (?:Properties|Links|Decisions)\n(?:- .*\n)+)*"
)


def _container(row: str) -> tuple[str, int, bool, bool]:
    """Read prefixes. @param row (str): source line. @return (tuple): content, depth, list and block boundaries."""
    line, depth, item = row.strip(), 0, False
    pos = 0
    while prefix := _ITEM.match(line, pos):
        if prefix[0].startswith(">"):
            depth += 1
        else:
            item = True
        pos = prefix.end()
        while pos < len(line) and line[pos].isspace():
            pos += 1
    line = line[pos:]
    separate = not line or bool(_HEADING.fullmatch(line) or _FENCE.match(line) or re.fullmatch("=+", line))
    return line, depth, item, separate


def _span_ends(rows: list[str]) -> dict[int, int]:
    """Index the next closer in each block. Keep block markup separate from inline spans.
    @param rows (list): lines. @return (dict): source offsets from opener to end."""
    size = sum(len(row) + 1 for row in rows)
    offset, deeper, blank = size, 0, size
    block: dict[str, int] = {}
    document: dict[str, int] = {}
    ends = {}
    content = [_container(row) for row in rows]
    tables = set()
    for i, (line, depth, _, _) in enumerate(content):
        if not i or "|" not in line or content[i - 1][1] != depth:
            continue
        if i - 1 in tables:
            tables.add(i)
        elif "|" in content[i - 1][0] and "-" in line and re.fullmatch(r"[ |:\t-]+", line):
            tables.update((i - 1, i))
    for i in reversed(range(len(rows))):
        row = rows[i]
        offset -= len(row) + 1
        line, depth, item, boundary = content[i]
        table = i in tables or line.startswith("|")
        separate = boundary or table
        if separate or deeper > depth:
            block.clear()
        block.pop("%%", None)
        lead = len(row.rstrip()) - len(line)
        if not line:
            blank = offset
        elif line.lower() == "<code>":
            prev, quotes, _, boundary = content[i - 1] if i else ("", 0, False, True)
            if item or depth > quotes or boundary or _BREAK.fullmatch(prev):
                ends[offset + lead] = blank
        for token in reversed(list(_SPAN.finditer(row))):
            key = token[0].lower()
            at = offset + token.start()
            if table and key == "|":
                block.clear()
                continue
            if key.endswith(">"):
                if key.startswith("<!"):
                    ends[at] = offset + token.end()
                key = "<" + token[1].lower() if token[1] else "<!--"
                block[key] = document[key] = offset + token.end()
                continue
            close = block.get(key)
            if key.startswith("`"):
                block[key] = offset + token.end()
            elif token.start() == lead and key in ("<!--", "%%", "<pre", "<script", "<style", "<textarea"):
                close = document.get(key, size)
            if close is not None:
                ends[at] = close
            if key == "%%":
                block[key] = document[key] = offset + token.end()
        if separate or item or (_BREAK.fullmatch(line) and not line.startswith("</")):
            block.clear()
        deeper = depth
    return ends


def _visible(row: str, offset: int, end: int, mask: str, spans: dict[int, int]) -> tuple[str, int, str]:
    """Mask spans across lines. @param row (str): line. @param offset (int): start. @param end (int): hidden until.
    @param mask (str): NUL for code, else space. @param spans (dict): ranges. @return (tuple): line, end and mask."""
    row = _ESCAPED_PAIRS.sub(lambda m: "\x00" * len(m[0]), row)
    start = pos = max(0, end - offset)
    pieces = [mask * min(pos, len(row))]
    while token := _MARKER.search(row, pos):
        pos = token.end()
        if token[1] or offset + token.start() not in spans:
            continue
        end, mask = spans[offset + token.start()], "\x00" if token[0].startswith("`") else " "
        pieces.append(row[start : token.start()])
        start = pos = min(len(row), end - offset)
        pieces.append(mask * (pos - token.start()))
    return "".join(pieces) + row[start:], end, mask


def _serialized(value: str) -> bool:
    """Check exported data. @param value (str): property JSON. @return (bool): whether it parsed."""
    try:
        json.loads(value, parse_constant=_serde._reject_json_constant)
        return True
    except (ValueError, RecursionError):
        return False


def _export_data(row: str, section: str) -> bool:
    """Skip serialized values. @param row (str): line. @param section (str): export heading. @return (bool): data."""
    if section == "## Properties" and row.startswith("- "):
        return any(_serialized(row[m.end() :]) for m in re.finditer(": ", row))
    bare = section == "## Links" and re.fullmatch(r"- \S+ [^\s\[]+:\S+ (\{.*\})", row, re.S)
    return bool(bare and _serialized(bare[1]))


def _body(rows: list[str], first: int, exported: bool) -> list[tuple[int, str, bool]]:
    """Group Markdown blocks. Deep fences own their padding. Indented code ends only on dedent.
    @param rows (list): lines. @param first (int): start. @param exported (bool): export. @return (list): blocks."""
    body, block, parents, paragraph = [], [], [], False
    fence = section = ""
    spans, hidden, mask = _span_ends(rows), 0, " "
    start = offset = sum(len(row) + 1 for row in rows[:first])
    for i, row in enumerate([*rows[first:], ""], first):
        here, offset = offset, offset + len(row) + 1
        if exported:
            row = row.removesuffix("\r")
            if row.startswith("## "):
                section = row
            elif section and row.startswith("- ") and not _export_data(row, section):
                body.append((here, row, section == "## Links"))
            continue
        following = rows[i + 1].rstrip() if i + 1 < len(rows) else ""
        comment = hidden > here
        if not comment or not paragraph or not row.rstrip().strip(" >\t"):
            line, depth, pos = row.removesuffix("\r").expandtabs(4), 0, 0
            trimmed = line.rstrip()
            for indent in parents:
                prefix = indent or ((quote := _QUOTE.match(line, pos)) and quote[0])
                if not prefix or trimmed[pos : pos + len(prefix)].ljust(len(prefix)) != prefix:
                    break
                pos += len(prefix)
                depth += 1
            if comment and depth != len(parents):
                comment, hidden = False, 0
            pad = len(fence) - len(fence.lstrip())
            if fence and depth == len(parents) and (line.startswith(fence[:pad], pos) or not line[pos:].strip()):
                if (close := _FENCE_END.fullmatch(line, pos + pad)) and close[1].startswith(fence[pad:] or fence):
                    fence, paragraph = "", bool(pad)
                continue
            matched, line = parents[:depth], "" if comment else line[pos:]
            underline = paragraph and depth == len(parents) and re.fullmatch(r" {0,3}(?:=+|-+) *", line)
            thematic_start = min(len(line.rstrip(" -")), len(line.rstrip(" *")))
            pos = 0
            while not underline and (prefix := _ITEM.match(line, pos)):
                if pos >= thematic_start and _BREAK.fullmatch(line, pos):
                    break
                paragraph = False
                padding = 4 if "[^" in prefix[0] else len(prefix[0]) + (not prefix[0].endswith(" "))
                matched.append("" if prefix[0].lstrip().startswith(">") else " " * padding)
                pos = prefix.end()
            line = line[pos:]
            if len(matched) > depth and not line.strip() and re.sub(r"[ \t]", "", following) == ">" * row.count(">"):
                matched.pop()
            deep = _DEEP.match(line) if paragraph else re.match(r" {4}", line.rstrip())
            fence = mark[1] if (mark := _FENCE.match(line)) else deep[0] if deep else ""
            boundary = (
                fence
                or underline
                or _BREAK.fullmatch(line)
                or _HEADING.fullmatch(line)
                or not line.strip()
                or line.lstrip().startswith(("<!--", "%%"))
                or (not paragraph and line.strip().lower() == "<code>")
            )
            parents = parents if paragraph and not boundary else matched
            paragraph = not boundary
        if not fence:
            row, hidden, mask = _visible(row, here, hidden, mask, spans)
        heading = _HEADING.fullmatch(row)
        continuation = parents and (not following or following.startswith(("  ", "\t")))
        split = _BREAK.fullmatch(row.removesuffix("\r")) or (
            _LIST.match(rows[i].lstrip()) if row.strip() else not continuation
        )
        if block and (heading or fence or i == len(rows) or split):
            body.append((start, "\n".join(block), False))
            block = []
        if heading:
            body.append((here, row, False))
        elif not fence and (block or row.strip()):
            start = start if block else here
            block.append(row)
    return body


def _quotes(body: list[tuple[int, str, bool]]) -> Iterator[tuple[int, str, bool]]:
    """Split prose at sentence boundaries. @param body (list): blocks. @return (Iterator): quotes."""
    for offset, block, outgoing in body:
        if "[[" not in block:
            continue
        row = block.lstrip()
        offset, start = offset + len(block) - len(row), 0
        if not _LIST.match(row):
            masked = _LINK.sub(lambda m: "x" * len(m[0]), row)
            for boundary in _BOUNDARY.finditer(masked):
                yield offset + start, row[start : boundary.start()], False
                start = boundary.end()
        yield offset + start, row[start:].rstrip(), outgoing


def _references(body: list[tuple[int, str, bool]], text: str) -> list[tuple[str, str, str, int]]:
    """@param body (list): blocks. @param text (str): source. @return (list): links."""
    refs = []
    for start, quote, outgoing in _quotes(body):
        marker = _LIST.match(quote)
        for link in _LINK.finditer(quote):
            target = re.split(r"\\?\||#", link[1], maxsplit=1)[0].strip()
            typed = marker and _TYPED.fullmatch(quote, marker.end(), link.start())
            marker = None
            if target:
                label = typed[1] if typed else ""
                is_type = label and upper(label) == label and (outgoing or lower(label) != label)
                left, right = (max(0, link.start() - 32), link.end() + 32) if len(quote) > 160 else (0, len(quote))
                evidence = text[start + left : start + min(right, len(quote))]
                refs.append((label if is_type else "LINKS_TO", target, evidence, start + left))
            if outgoing and typed and quote.startswith(" {", link.end()) and _serialized(quote[link.end() + 1 :]):
                break
    return refs


@dataclass
class Note:
    id: str
    name: str
    type: str
    aliases: list[str]
    tags: list[str]
    refs: list[tuple[str, str, str, int]]
    warnings: list[InsertWarning]
    exported: bool = False

    def facts(self, source: str, prose: Extraction) -> Extraction:
        """Join facts. @param source (str): ID. @param prose (Extraction): facts. @return (Extraction): both."""
        if self.id.startswith("decision:"):
            return prose
        entities = [EntityInput(id=self.id, name=self.name, type=self.type, aliases=self.aliases)]
        edges: dict[tuple[str, str], list[EvidenceInput]] = defaultdict(list)
        for tag in self.tags:
            eid = entity_id("Tag", tag)
            if ("TAGGED", eid) not in edges:
                entities.append(EntityInput(id=eid, name=tag, type="Tag"))
                edges["TAGGED", eid] = []
        for kind, target, quote, start in self.refs:
            edges[kind, target].append(EvidenceInput(source_id=source, quote=quote, start_offset=start))
        links = [
            RelationInput(from_entity=self.id, type=kind, to_entity=target, evidence=evidence)
            for (kind, target), evidence in edges.items()
        ]
        return prose.model_copy(update={"entities": entities + prose.entities, "relations": links + prose.relations})


def _parse_note(text: str, path: str, schema: Schema | None, source: str) -> tuple[Note, bool]:
    """Read a note. @param text (str): Markdown. @param path (str): relative path. @param schema (Schema | None): names.
    @param source (str): path. @return (tuple): note and whether its ID was generated."""
    metadata = text.replace("\r\n", "\n") if text.startswith("---") else text
    stem, rows = posixpath.basename(path), metadata.split("\n")
    end = next((i for i, r in enumerate(rows[1:], 1) if r.rstrip() in ("---", "...")), 0) if rows[0] == "---" else 0
    decision = re.match(r'^---\nid: ("decision:.+")\nstatus: ".+"\n---\n# .+', metadata)
    if decision and source.split("/")[-2:-1] == ["decisions"] and (did := _serde._loads(decision[1], "")):
        return Note(did, stem, "Note", [], [], [], []), False
    clean = _COMMENT.sub(lambda m: "" if m[0].startswith("#") else m[0], "\n".join(rows[1:end]))
    fields = dict(re.findall(r"(?m)^(\w+):(.*(?:\n(?:(?:[ \t\]]|-(?=[ \t]|$)).*)?)*)", clean))
    warnings, aliases, tags = [], [], []
    eid, kind = "", canonical_entity_type("Note", schema)
    for key in (k for k in ("type", "id", "aliases", "tags") if k in fields):
        field = fields[key].strip()
        if key in ("type", "id"):
            values = [""] if re.match(r"-(?:\s|$)", field) else [field]
        elif field.startswith("["):
            values = _VALUE.findall(field[1:-1]) if field.endswith("]") else [""]
        else:
            values = [s for i, s in enumerate(re.split(r"(?m)^[ \t]*-(?=[ \t]|$)", field)) if i or s]
        for raw in values:
            value = raw.strip()
            if value.startswith('"'):
                value = _serde._loads(value, "")
            elif value.startswith("'") and value.endswith("'"):
                value = value[1:-1].replace("''", "'")
            try:
                if key == "type":
                    candidate = canonical_entity_type(value, schema)
                    _ops._validate_entity_identity(entity_id(candidate, "note"), candidate, "note")
                    kind = candidate
                elif key == "id":
                    candidate = canonical_entity_id(canonical_entity_ref(value, kind, schema))
                    _ops.placeholder_identity(candidate)
                    _ops._require_id_matches_type(candidate, kind)
                    eid = candidate
                elif key == "tags":
                    _ops._validate_entity_identity(entity_id("Tag", value), "Tag", value)
                    tags.append(value)
                else:
                    _require_str("entity alias", value)
                    aliases.append(value)
            except ValidationError:
                message = f"ignored front matter {key}"
                warnings.append(InsertWarning(code="front_matter_ignored", message=message, source_id=source))
    title = ""
    if match := _EXPORT.fullmatch(metadata):
        options = (match[3], f"{match[3]} ({match[2]})", _serde._loads(match[1], ""))
        stems = [normalize_text(_stem(s)) if not ids._has_control(s) else "" for s in options]
        filename = normalize_text(stem)
        if filename in stems or re.sub(r" (?:[2-9]|[1-9][0-9]+)$", "", filename) == stems[-1]:
            title = match[3]
    raw_rows = rows if metadata == text else text.split("\n")
    body = _body(raw_rows, end + 2 if title else end + 1 if end else 0, bool(title))
    heading = ""
    for start, row, _ in body:
        if (match := _HEADING.fullmatch(row)) and match[1] == "#" and match[2]:
            at = start + match.start(2)
            heading = "".join(text[at + i] if c == "\x00" else c for i, c in enumerate(match[2]))
            break
    name = (title or _CLOSING.sub("", heading)).strip() or stem
    if ids._is_blank(name) or ids._has_control(name):
        warnings.append(InsertWarning(code="heading_ignored", message="used filename as note name", source_id=source))
        name = stem
    key = path if "/" in path or source.lower().endswith(".md") else name
    refs = _references(body, text)
    return Note(eid or entity_id(kind, key), name, kind, aliases, tags, refs, warnings, bool(title)), not eid


def notes(sources: dict[str, str], folder: str | None = None, schema: Schema | None = None) -> dict[str, Note]:
    """Resolve paths before filenames, headings and aliases. @param sources (dict): Markdown by path.
    @param folder (str | None): root. @param schema (Schema | None): names. @return (dict): notes by path."""
    prefix = f"{folder}/" if folder else ""
    result, note_type = {}, canonical_entity_type("Note", schema)
    exact, files, names, missing = (defaultdict[str, set[str]](set) for _ in range(4))
    claimed: dict[str, tuple[str, bool]] = {}
    for source, text in sources.items():
        path = re.sub(r"\.md$", "", source.removeprefix(prefix), flags=re.I)
        try:
            note, derived = _parse_note(text, path, schema, source)
            owner, owner_derived = claimed.get(note.id, ("", False))
            if owner and (derived or owner_derived):
                raise ValidationError(
                    f"conflicting note ID {mask_uri(note.id)} with {mask_uri(owner)}. "
                    "Set a unique id: in the front matter of one file.",
                    field="links",
                )
        except ValidationError as exc:
            raise ValidationError(f"{mask_uri(source)}: {exc}", code=exc.code, field=exc.field) from exc
        result[source], claimed[note.id] = note, (source, derived)
        path = casefold(normalize_text(path))
        exact[path].add(source)
        files[path.rsplit("/", 1)[-1]].add(source)
        for key in [note.name, *note.aliases]:
            names[casefold(normalize_text(key))].add(source)

    def resolve(target: str, source: str, note: Note) -> tuple[str, str]:
        """@param target (str): link. @param source (str): path. @param note (Note): owner. @return (tuple): ID, key."""
        relative = target.startswith(("./", "../"))
        lookup = target
        if relative:
            lookup = posixpath.normpath(posixpath.join(posixpath.dirname(source.removeprefix(prefix)), target))
        key = casefold(normalize_text(lookup))
        stem = key.removesuffix(".md") or key
        for index in (exact,) if relative else (exact, files, names):
            if matches := index.get(key) or index.get(stem):
                eid = result[next(iter(matches))].id
                if len(matches) > 1 and any(result[file].id != eid for file in matches):
                    paths = ", ".join(map(mask_uri, sorted(matches)))
                    raise ValidationError(
                        f"ambiguous wiki link [[{mask_uri(target)}]] in {mask_uri(source)} "
                        f"(matches {paths}), use a path",
                        field="links",
                    )
                return eid, ""
        if ids._is_blank(stem) or ids._has_control(stem):
            note.warnings.append(InsertWarning(code="wiki_link_ignored", message="invalid link", source_id=source))
            return "", ""
        eid = entity_id(note_type, stem)
        missing[eid].add(stem)
        return eid, stem

    targets = {(src, t): resolve(t, src, note) for src, note in result.items() for _, t, _, _ in note.refs}
    for source, note in result.items():
        try:
            if not note.id.startswith("decision:"):
                _ops._validate_entity_identity(note.id, note.type, note.name)
            resolved = []
            for kind, target, quote, start in note.refs:
                eid, key = targets[source, target]
                if key:
                    if note.exported and quote.startswith("- [[decisions/"):
                        continue
                    if len(missing[eid]) > 1 or eid in claimed:
                        eid += "/" + content_hash(key.encode())
                    while eid in claimed:
                        eid += "/wiki"
                    try:
                        _ops.placeholder_identity(eid)
                    except ValidationError:
                        warning = InsertWarning(code="wiki_link_ignored", message="invalid link", source_id=source)
                        note.warnings.append(warning)
                        continue
                if eid and not eid.startswith("decision:"):
                    if not _ops._is_relation_type(normalize_rel_type(kind)):
                        message = "reserved relation type replaced with LINKS_TO"
                        warning = InsertWarning(code="dropped_reserved_relation", message=message, source_id=source)
                        note.warnings.append(warning)
                        kind = "LINKS_TO"
                    resolved.append((kind, eid, quote, start))
            note.refs = resolved
        except ValidationError as exc:
            raise ValidationError(f"{mask_uri(source)}: {exc}", code=exc.code, field=exc.field) from exc
    return result
