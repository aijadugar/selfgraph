import json
import os
from pathlib import Path

import pytest
from helpers import fresh_graph, mcp_session, run

from selfgraph import ValidationError
from selfgraph.cli import build_parser, dispatch
from selfgraph.code import _scip, _scip_links

pytest.importorskip("tree_sitter_python")

FIXTURES = Path(__file__).parent / "fixtures"
SHARED = json.loads((FIXTURES / "scip_cases.json").read_text("utf-8"))
UNITS = {1: "utf-8", 2: "utf-16-le", 3: "utf-32-le"}


def varint(value: int) -> bytes:
    """Encode a protobuf varint. @param value (int): the number. @return (bytes): its bytes."""
    out = bytearray()
    while value > 0x7F:
        out.append(value & 0x7F | 0x80)
        value >>= 7
    return bytes([*out, value])


def part(number: int, data: bytes | str | int) -> bytes:
    """Encode one protobuf field.

    @param number (int): the field number.
    @param data (bytes | str | int): the value; an int is a varint, anything else is length-delimited.
    @return (bytes): the field.
    """
    if isinstance(data, int):
        return varint(number << 3) + varint(data)
    data = data.encode("utf-8") if isinstance(data, str) else data
    return varint(number << 3 | 2) + varint(len(data)) + data


def document(doc: dict, text: str) -> bytes:
    """Encode a SCIP document of a shared case.

    @param doc (dict): its path, encoding, stored text, and occurrences as [text, which one, symbol, defines, length].
    @param text (str): the file's text, in which the occurrences are looked up.
    @return (bytes): the Document message.
    """
    encoding = doc.get("encoding", 1)
    unit = UNITS[doc.get("columns", encoding or 1)]
    out = part(1, doc.get("as_", doc["path"])) + (part(5, doc["text"]) if "text" in doc else b"")
    out += part(6, encoding) if encoding else b""
    for find, nth, symbol, defines, *size in doc["at"]:
        at = -1
        for _ in range(nth + 1):
            at = text.index(find, at + 1)
        row, start = text.count("\n", 0, at), text.rfind("\n", 0, at) + 1
        width = len("a".encode(unit))
        columns = [len(text[start : at + n].encode(unit)) // width for n in (0, size[0] if size else len(find))]
        place = b"".join(varint(n) for n in (row, *columns))
        out += part(2, part(1, place) + part(2, symbol) + part(3, defines))
    return out


def write_case(case: dict, home: Path) -> tuple[list[str], list[str]]:
    """Write a shared case's files and SCIP indexes.

    @param case (dict): the case.
    @param home (Path): an empty folder.
    @return (tuple[list[str], list[str]]): the roots and the SCIP files.
    """
    folder = home / "project" / case.get("folder", "")
    for path, text in case["files"].items():
        (folder / path).parent.mkdir(parents=True, exist_ok=True)
        (folder / path).write_text(text, encoding="utf-8", newline="\n")
    scip = []
    for i, index in enumerate(case["indexes"]):
        real = folder.resolve().as_uri()
        root = index["root"].replace("{ROOT}", real).replace("{PARENT}", (home / "project").resolve().as_uri())
        docs = b"".join(part(2, document(doc, case["files"][doc["path"]])) for doc in index["docs"])
        (home / f"index{i}.scip").write_bytes(part(1, part(2, part(1, "test")) + part(3, root)) + docs)
        scip.append(str(home / f"index{i}.scip"))
    for path, text in case.get("edit", {}).items():
        (folder / path).write_text(text, encoding="utf-8", newline="\n")
    return [str(folder / root) for root in case.get("roots", [""])], scip


def links(g, **options) -> list[str]:
    """List the graph's call links.

    @param g (SyncSelfGraph): the graph.
    @param options (object): options for relations.list.
    @return (list[str]): each as "from TYPE to resolution", sorted.
    """
    rows = run(g.relations.list(limit=1000, **options)).items
    calls = [r for r in rows if r.type in ("CALLS", "CONSTRUCTS")]
    return sorted(f"{r.from_entity} {r.type} {r.to_entity} {r.properties['resolution']}" for r in calls)


@pytest.mark.parametrize("case", SHARED["cases"], ids=[case["name"] for case in SHARED["cases"]])
def test_scip_settles_calls_as_the_shared_cases_say(case, tmp_path):
    roots, scip = write_case(case, tmp_path)
    g = fresh_graph("code-scip")
    result = run(g.code.index(roots, scip=scip))
    assert links(g) == sorted(case["links"])
    assert [[os.path.basename(n.path), n.code] for n in result.notices if n.code.startswith("scip")] == case["notices"]


@pytest.mark.parametrize(("data", "why", "at"), SHARED["damaged"])
def test_a_damaged_scip_file_fails_before_anything_is_written(data, why, at, tmp_path):
    (tmp_path / "a.py").write_text("def a(): pass\n", encoding="utf-8")
    file = tmp_path / "bad.scip"
    file.write_bytes(bytes.fromhex(data))
    g = fresh_graph("code-scip-bad")
    with pytest.raises(ValidationError) as bad:
        run(g.code.index(str(tmp_path), scip=[file]))
    assert (bad.value.code, bad.value.field) == ("invalid_argument", "scip")
    assert str(bad.value).splitlines()[0] == f"SCIP file {str(file)!r} is damaged at byte {at}: {why}"
    assert run(g.entities.list(limit=5)).items == []


def test_a_cut_or_changed_index_never_fails_in_another_way(tmp_path):
    data = (FIXTURES / "code-scip" / "go" / "index.scip").read_bytes()
    file = tmp_path / "cut.scip"
    failed = 0
    for at in range(0, len(data), 7):
        for damaged in (data[:at], data[:at] + b"\xff" + data[at + 1 :]):
            file.write_bytes(damaged)
            try:
                _scip.read_index(str(file))
            except ValidationError as exc:
                assert "is damaged at byte" in str(exc)
                failed += 1
    assert failed > 100


def test_a_scip_file_that_is_missing_irregular_or_too_large_is_refused(tmp_path, monkeypatch):
    big = tmp_path / "big.scip"
    with open(big, "wb") as handle:
        handle.truncate(_scip.SCIP_BYTES + 1)
    g = fresh_graph("code-scip-file")
    for path, why in (
        (tmp_path / "none.scip", "does not exist"),
        (tmp_path, "cannot be read as a regular file"),
        (big, "takes the SCIP files over 134217728 bytes; pass an index of a smaller project"),
    ):
        with pytest.raises(ValidationError) as bad:
            run(g.code.index(str(FIXTURES / "code-scip"), scip=[str(path)]))
        assert str(bad.value).splitlines()[0] == f"SCIP file {str(path)!r} {why}" and bad.value.field == "scip"
    with pytest.raises(ValidationError, match="scip must be a list of strings, got str"):
        run(g.code.index(str(FIXTURES / "code-scip"), scip="index.scip"))
    index = str(FIXTURES / "code-scip" / "go" / "index.scip")
    for name, unit in (("SCIP_DOCUMENTS", "documents"), ("SCIP_OCCURRENCES", "occurrences")):
        with monkeypatch.context() as patch:
            patch.setattr(_scip, name, 3)
            with pytest.raises(ValidationError, match=f"the SCIP files hold more than 3 {unit}"):
                run(g.code.index(str(FIXTURES / "code-scip"), scip=[index, index]))
    assert run(g.entities.list(limit=5)).items == []


def test_a_scip_file_whose_folder_is_swapped_for_a_link_out_of_it_is_not_read(tmp_path):
    data = (FIXTURES / "code-scip" / "go" / "index.scip").read_bytes()
    base = tmp_path / "work"
    base.mkdir()
    file = base / "index.scip"
    file.write_bytes(data)
    real = os.path.realpath(file)
    assert len(_scip.read_indexes([real], os.path.realpath(base))) == 1
    (tmp_path / "away").mkdir()
    (tmp_path / "away" / "index.scip").write_bytes(data)
    base.rename(tmp_path / "moved")
    try:
        base.symlink_to(tmp_path / "away", target_is_directory=True)
    except OSError:
        pytest.skip("needs symlinks")
    assert len(_scip.read_indexes([real])) == 1
    with pytest.raises(ValidationError, match="cannot be read as a regular file"):
        _scip.read_indexes([real], os.path.dirname(real))


def test_many_documents_of_one_file_prepare_its_text_once(tmp_path, monkeypatch):
    case = next(c for c in SHARED["cases"] if c["name"] == "a call on an untyped parameter")
    case = {**case, "indexes": [{**case["indexes"][0], "docs": case["indexes"][0]["docs"] * 40}]}
    built = []
    lines = _scip_links._Lines
    monkeypatch.setattr(_scip_links, "_Lines", lambda model: built.append(model.source.path) or lines(model))
    roots, scip = write_case(case, tmp_path)
    g = fresh_graph("code-scip-many")
    run(g.code.index(roots, scip=scip))
    assert (links(g), sorted(built)) == (case["links"], ["app.py", "repo.py"])


def test_scip_links_quote_their_call_cost_no_second_write_and_are_retired_without_the_index(tmp_path):
    case = next(c for c in SHARED["cases"] if c["name"] == "a call on an untyped parameter")
    roots, scip = write_case(case, tmp_path)
    g = fresh_graph("code-scip-history")
    first = run(g.code.index(roots, scip=scip))
    entities = {e.id: e.properties for e in run(g.entities.list(limit=100)).items if e.type != "File"}
    [link] = run(g.relations.list(type="CALLS")).items
    [quote] = run(g.relations.evidence(link.id)).items
    assert (link.properties, quote.quote, quote.source_id) == (
        {"lines": [2], "resolution": "scip"},
        "service.save()",
        "app.py",
    )
    assert [f.status for f in run(g.code.index(roots, scip=scip)).files] == ["unchanged"] * len(first.files)
    then = link.created_at
    second = run(g.code.index(roots))
    assert {f.path: f.status for f in second.files} == {"app.py": "updated", "repo.py": "unchanged"}
    assert links(g) == [] and links(g, as_of=then) == case["links"]
    assert {e.id: e.properties for e in run(g.entities.list(limit=100)).items if e.type != "File"} == entities


def test_the_cli_and_mcp_take_scip_files_and_mcp_only_inside_the_working_directory(tmp_path, monkeypatch):
    case = next(c for c in SHARED["cases"] if c["name"] == "a call on an untyped parameter")
    roots, [scip] = write_case(case, tmp_path)
    g = fresh_graph("code-scip-cli")
    run(dispatch(g, build_parser().parse_args(["code", "index", roots[0], "--scip", scip])))
    assert links(g) == case["links"]
    work = Path(roots[0])
    (work / "inside.scip").write_bytes(Path(scip).read_bytes())
    monkeypatch.chdir(work)
    outside = [scip, "../index0.scip", "."]
    try:
        (work / "link.scip").symlink_to(scip)
        (work / "dangling.scip").symlink_to("../none.scip")
        outside += ["link.scip", "dangling.scip"]
    except OSError:
        pass
    with mcp_session(prefix="mcp-scip") as srv:
        for path in outside:
            with pytest.raises(ValidationError) as bad:
                run(srv.index_code(scip=[path]))
            assert str(bad.value).splitlines()[0] == (
                f"index_code reads only SCIP files inside the server's working directory; {path!r} is outside it"
            )
            assert bad.value.field == "scip"
        assert run(srv.index_code(scip=["inside.scip"]))["counts"]["added"] == 2
        assert [r["properties"]["resolution"] for r in run(srv.list_relations(type="CALLS"))["items"]] == ["scip"]
