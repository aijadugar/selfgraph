import json

import pytest
from helpers import cli_error

from selfgraph._human import color_on, output_mode, summary
from selfgraph.cli import main
from selfgraph.errors import ValidationError

ANN = {"id": "person:ann", "type": "Person", "name": "Ann", "created_at": "T2", "updated_at": "T2"}
BOB = {**ANN, "id": "person:bob", "name": "Bob", "created_at": "T1"}
CY = {**ANN, "id": "person:cy", "name": "Cy", "created_at": "T1", "updated_at": "T1"}
KNOWS = {
    "id": "relation:1",
    "from_entity": "person:ann",
    "to_entity": "person:bob",
    "type": "KNOWS",
    "created_at": "T2",
    "revision": 2,
    "is_current": False,
}
SEARCH = {
    "query": "Ann",
    "reason": None,
    "tiers": {"seeds": "bm25", "rerank": "off"},
    "hits": [
        {"kind": "entity", "id": "person:ann", "score": 1.2876, "matched": ["ann", "annie"], "entity": ANN},
        {"kind": "passage", "id": "passage:1", "score": 0.0625, "matched": [], "passage": {"source_id": "notes.md"}},
        {
            "kind": "passage",
            "id": "passage:2",
            "score": 0.05,
            "matched": [],
            "passage": {"source_id": "ann.md"},
            "via": {"id": "passage:1", "name": "Ann Lee"},
        },
    ],
}
INSERT = {
    "source_id": "s1",
    "source_version": "sv:1",
    "created_at": "T2",
    "entities": [ANN, BOB, CY],
    "relations": [KNOWS],
    "preferences": [],
    "decisions": [],
    "warnings": [{"code": "basic_extraction", "message": "no LLM"}],
    "tiers": {},
    "source_diff": {"added": [], "kept": [], "retired": ["relation:0"]},
}
SYNC = {
    "sources": [
        {
            "source_id": "a.md",
            "status": "added",
            "source_diff": {"added": ["r1"], "kept": [], "retired": []},
            "counts": {"source_diff": {"added": 120, "kept": 0, "retired": 0}},
        },
        {"source_id": "b.md", "status": "failed", "source_diff": None},
        {"source_id": "c.md", "status": "unchanged", "source_diff": None},
    ],
    "warnings": [],
}
CODE = {
    "files": [
        {"path": "a.py", "status": "updated", "source_diff": {"added": ["x"], "kept": ["y", "z"], "retired": []}},
        {"path": "b.py", "status": "unchanged", "source_diff": None},
    ],
    "totals": {
        "files": {"updated": 1, "unchanged": 1},
        "skipped": 2,
        "skipped_by_reason": {"too_large": 1, "unsupported": 1},
        "entities": 5,
        "relations": 1,
        "retired": 0,
    },
}
NOT_READY = {
    "ready": False,
    "reachable": True,
    "store": "SQLiteStore",
    "namespace": "empty",
    "error": None,
    "counts": {"entities": 0, "relations": 0},
    "lint": [{"code": "orphan_entity", "count": 2, "sample": []}],
}
UNREACHABLE = {
    **NOT_READY,
    "reachable": False,
    "error": "connection refused",
    "error_code": "store_unreachable",
    "counts": None,
    "lint": [],
}
PAGE = {"items": [ANN, KNOWS], "next_cursor": "c1"}
PREF = {"id": "preference:1", "subject_entity": "person:ann", "key": "editor", "value_entity": "tool:x"}
SOURCE = {
    "id": "source:s1",
    "source_id": "s1",
    "source_version": "sv:1",
    "created_at": "T2",
    "retired_at": None,
    "entities": 2,
    "relations": 1,
    "preferences": 0,
    "decisions": 0,
    "versions": [],
}
DROPPED = {"namespace": "default", "dry_run": False, "entities": 2, "relations": 1, "sources": 1, "source_versions": 1}
DOCTOR = {
    "ok": False,
    "checks": [
        {"name": "settings", "status": "ok", "detail": "every setting is valid", "fix": None},
        {"name": "store", "status": "fail", "detail": "refused", "fix": "start it"},
    ],
}
DELETED = {"deleted_entities": 1, "deleted_relation_versions": 0, "warnings": []}
NEIGHBORS = {"start": ANN, "neighbors": [{"distance": 1, "entity": BOB}], "relations": [KNOWS], "truncated": True}
PATH = {"start": ANN, "end": BOB, "found": True, "steps": [{"direction": "in", "entity": BOB, "relation": KNOWS}]}
RETRIEVED = {"query": "Ann", "context": "GRAPH | Ann [Person]", "subgraph": {"entities": [ANN], "relations": []}}
EVIDENCE = {"source_id": "s1", "source_version": "sv:1", "quote": "Ann knows Bob", "chunk_id": None}


@pytest.mark.parametrize(
    ("data", "options", "expected"),
    [
        (
            SEARCH,
            {},
            "entity   person:ann  1.288  ann, annie\npassage  notes.md  0.063\npassage  ann.md  0.050  via Ann Lee\n3 hits",
        ),
        (SEARCH, {"quiet": True}, "person:ann\npassage:1\npassage:2"),
        (
            SEARCH,
            {"verbose": 1},
            "entity   person:ann  1.288  ann, annie\npassage  notes.md  0.063\npassage  ann.md  0.050  via Ann Lee\n3 hits\ntiers: rerank=off, seeds=bm25",
        ),
        (
            INSERT,
            {},
            "source s1 (sv:1)\nentities: 1 created, 1 updated, 1 unchanged\nrelations: 1 updated\nretired: 1 relation",
        ),
        (INSERT, {"quiet": True}, "person:ann\nperson:bob\nperson:cy\nrelation:1"),
        (SYNC, {}, "added a.md (120 added, 0 kept, 0 retired)\nfailed b.md\n3 sources: 1 added, 1 failed, 1 unchanged"),
        (SYNC, {"quiet": True}, "a.md\nb.md"),
        (
            CODE,
            {},
            "updated a.py (1 added, 2 kept, 0 retired)\n2 files: 1 updated, 1 unchanged, 2 skipped (1 too_large, 1 unsupported); "
            "5 entities, 1 relation",
        ),
        (NOT_READY, {}, "not ready: namespace empty on SQLiteStore holds no entities\nlint orphan_entity: 2"),
        (UNREACHABLE, {"quiet": True}, "not ready: the store is unreachable: connection refused"),
        (
            PAGE,
            {},
            "person:ann  Ann  (Person)\nrelation:1  person:ann -[KNOWS]-> person:bob  (retired)\nnext cursor: c1",
        ),
        (PAGE, {"quiet": True}, "person:ann\nrelation:1"),
        ({"items": [], "next_cursor": None}, {}, "0 items"),
        ({**INSERT, "warnings": []}, {"verbose": 1, "quiet": True}, "person:ann\nperson:bob\nperson:cy\nrelation:1"),
        ({"active": "default", "namespaces": []}, {}, "no namespace holds data; active: default"),
        (
            {
                "active": "b",
                "namespaces": [{"namespace": "a", "entities": 1, "relations": 0}, {**DROPPED, "namespace": "b"}],
            },
            {},
            "a  1 entity, 0 relations\nb  2 entities, 1 relation  (active)",
        ),
        (NEIGHBORS, {}, "1  person:bob  Bob  (Person)\n1 entity, truncated"),
        (NEIGHBORS, {"quiet": True}, "person:bob"),
        (PATH, {}, "person:ann  Ann  (Person)\n  <-[KNOWS]- person:bob  Bob  (Person)\n1 hop"),
        ({**PATH, "found": False, "steps": []}, {}, "no path from person:ann to person:bob"),
        (
            {**PATH, "found": False, "steps": [], "truncated": True},
            {},
            "no path from person:ann to person:bob, truncated",
        ),
        (
            {**PATH, "truncated": True},
            {},
            "person:ann  Ann  (Person)\n  <-[KNOWS]- person:bob  Bob  (Person)\n1 hop, truncated",
        ),
        ({**RETRIEVED, "truncated": True}, {}, "GRAPH | Ann [Person]\n1 entity, 0 relations, truncated"),
        (RETRIEVED, {}, "GRAPH | Ann [Person]\n1 entity, 0 relations"),
        (RETRIEVED, {"quiet": True}, "person:ann"),
        (
            {"items": [EVIDENCE, {**EVIDENCE, "quote": None}], "next_cursor": None},
            {},
            's1  sv:1  "Ann knows Bob"\ns1  sv:1',
        ),
        ([], {}, None),
        (PREF, {}, None),
        (PREF, {"quiet": True}, "preference:1"),
        ({"items": [PREF], "next_cursor": None}, {"quiet": True}, "preference:1"),
        (DELETED, {"quiet": True}, ""),
        (SOURCE, {}, None),
        (SOURCE, {"quiet": True}, "source:s1"),
        (DOCTOR, {}, "ok    settings: every setting is valid\nfail  store: refused\n      fix: start it"),
        (DOCTOR, {"quiet": True}, "fail  store: refused\n      fix: start it"),
        (DROPPED, {}, None),
        (DROPPED, {"quiet": True}, ""),
    ],
)
def test_text_summaries_match_the_typescript_cli(data, options, expected):
    assert summary(data, **options) == expected


def test_text_summaries_add_warnings_when_verbose_and_color_statuses_on_request():
    assert "warning:" not in summary(INSERT, verbose=1)
    assert summary({**ANN, "warnings": [{"code": "c", "message": "m"}]}, verbose=1).endswith("\nwarning: c: m")
    assert summary(SYNC, color=True).startswith("\x1b[32madded\x1b[0m a.md (120 added")


@pytest.mark.parametrize(
    ("flag", "env", "tty", "expected"),
    [
        (None, None, True, "text"),
        (None, None, False, "json"),
        (None, "text", False, "text"),
        ("json", "text", True, "json"),
    ],
)
def test_output_mode_prints_text_on_a_terminal_and_json_when_piped(flag, env, tty, expected):
    assert output_mode(flag, env, tty) == expected


@pytest.mark.parametrize(
    ("flag", "env", "tty", "expected"),
    [
        ("never", {"FORCE_COLOR": "1"}, True, False),
        ("always", {"NO_COLOR": "1"}, False, True),
        (None, {"NO_COLOR": "1", "FORCE_COLOR": "1"}, True, False),
        (None, {"FORCE_COLOR": "1"}, False, True),
        (None, {"FORCE_COLOR": "0"}, True, False),
        (None, {"NO_COLOR": ""}, True, True),
        (None, {}, False, False),
        (None, {"TERM": "dumb"}, True, False),
        (None, {"TERM": "dumb", "FORCE_COLOR": "1"}, True, True),
        ("always", {"TERM": "dumb"}, True, True),
    ],
)
def test_color_honours_the_flag_then_no_color_then_force_color_then_the_terminal(flag, env, tty, expected):
    assert color_on(flag, env, tty) is expected


def test_cli_prints_text_summaries_quiet_ids_and_colored_errors(capsys, monkeypatch, tmp_path):
    monkeypatch.delenv("SELFGRAPH_OUTPUT", raising=False)
    monkeypatch.delenv("NO_COLOR", raising=False)
    store = ["--store", "sqlite", "--uri", str(tmp_path / "g.sqlite")]
    assert main([*store, "-q", "--output", "text", "entity", "create", "--name", "Ann", "--type", "Person"]) == 0
    assert capsys.readouterr() == ("person:ann\n", "")
    assert main([*store, "search", "Ann", "--output", "text", "-v"]) == 0
    lines = capsys.readouterr().out.splitlines()
    assert lines[0].startswith("entity   person:ann  ") and lines[1:3] == ["1 hit", "tiers: rerank=off, seeds=bm25"]
    assert lines[3].startswith("took ") and len(lines) == 4
    assert json.loads((main([*store, "search", "Ann"]), capsys.readouterr().out)[1])["hits"][0]["id"] == "person:ann"
    monkeypatch.setenv("SELFGRAPH_OUTPUT", "text")
    assert (main([*store, "entity", "list"]), capsys.readouterr().out) == (0, "person:ann  Ann  (Person)\n")
    monkeypatch.setenv("SELFGRAPH_OUTPUT", "pretty")
    assert main([*store, "search", "Ann"]) == 2
    message = "output must be one of auto, json, text, got 'pretty' (from SELFGRAPH_OUTPUT)"
    assert capsys.readouterr().err == cli_error("invalid_setting", message, "selfgraph search", "output")
    with pytest.raises(ValidationError, match="output must be one of"):
        output_mode(None, "pretty", True)
    monkeypatch.delenv("SELFGRAPH_OUTPUT")
    assert main([*store, "entity", "get", "nope", "--color", "always"]) == 2
    assert capsys.readouterr().err.startswith("\x1b[1;31merror[invalid_argument]\x1b[0m: entity id must be")


def test_cli_text_output_prints_json_for_a_source_and_a_dropped_namespace(capsys, tmp_path):
    store = ["--store", "sqlite", "--uri", str(tmp_path / "g.sqlite")]
    assert main([*store, "upsert", "text", "Ada works at Acme.", "--source-id", "s1"]) == 0
    capsys.readouterr()
    for args in (["source", "get", "s1"], ["drop-namespace", "--dry-run"], ["drop-namespace", "--yes"]):
        assert main([*store, "--output", "json", *args]) == 0
        expected = capsys.readouterr().out
        if args[-1] == "--yes":
            assert main([*store, "upsert", "text", "Ada works at Acme.", "--source-id", "s1"]) == 0
            capsys.readouterr()
        assert (main([*store, "--output", "text", *args]), capsys.readouterr().out) == (0, expected)


@pytest.mark.parametrize(
    ("argv", "env", "colored"),
    [
        (["--color", "never", "search"], {"FORCE_COLOR": "1"}, False),
        (["search", "--color=always"], {"NO_COLOR": "1"}, True),
        (["--color", "always", "search", "--bogus"], {}, True),
        (["--color", "always", "--output", "pretty", "search", "Ann"], {}, True),
        (["--", "--color", "always"], {}, False),
        ([], {}, False),
    ],
)
def test_cli_honours_color_for_errors_in_the_command_line(capsys, monkeypatch, argv, env, colored):
    for name in ("NO_COLOR", "FORCE_COLOR"):
        monkeypatch.delenv(name, raising=False)
    for name, value in env.items():
        monkeypatch.setenv(name, value)
    assert main(argv) == 2
    assert capsys.readouterr().err.startswith("\x1b[1;31merror[" if colored else "error[")
