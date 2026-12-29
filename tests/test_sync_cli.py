import asyncio
import json
import logging
import os
import sys

import pytest
from helpers import cli, fresh_graph, run

from selfgraph import InsertWarning, SyncResult, ValidationError
from selfgraph._human import summary
from selfgraph.cli import _diagnostics, _watch, build_parser, dispatch
from selfgraph.runtime import sync_glob as _glob


@pytest.fixture
def tmp_path(tmp_path):
    """Give each test a folder named vault to sync, so its source ids start with vault/.

    @param tmp_path (Path): pytest's temporary directory.
    @return (Path): the vault folder inside it.
    """
    (tmp_path / "vault").mkdir()
    return tmp_path / "vault"


def test_globs_span_directories_only_with_double_star():
    deep, top = _glob("**/*.md"), _glob("*.md")
    assert [bool(deep.fullmatch(p)) for p in ("a.md", "x/y/a.md", "a.mdx", "a.txt")] == [True, True, False, False]
    assert [bool(top.fullmatch(p)) for p in ("a.md", "x/a.md")] == [True, False]
    assert _glob("notes/?.txt").fullmatch("notes/a.txt") and not _glob("notes/?.txt").fullmatch("notes/ab.txt")


def test_a_leading_dot_slash_and_backslashes_name_the_same_files_as_plain_slashes(capsys, tmp_path):
    (tmp_path / "docs" / "deep").mkdir(parents=True)
    (tmp_path / "docs" / "a.md").write_text("Alice works at Acme.", encoding="utf-8")
    (tmp_path / "docs" / "deep" / "b.md").write_text("Bob knows Carol.", encoding="utf-8")
    (tmp_path / "other.md").write_text("Dan met Erin.", encoding="utf-8")
    plain = _glob("docs/*.md")
    assert not _glob("docs\\*.md").fullmatch("docs\\a.md")
    assert [bool(g.fullmatch("docs/a.md")) for g in (plain, _glob("./docs/*.md"), _glob("././docs/*.md"))] == [True] * 3
    assert [bool(_glob(p).fullmatch("docs/deep/b.md")) for p in ("docs/**/*.md", ".\\docs\\**\\*.md")] == [True] * 2
    assert not _glob("./docs/*.md").fullmatch("./docs/a.md")
    for pattern in ("./docs/*.md", "docs\\*.md", ".\\docs\\*.md"):
        g = fresh_graph("sync-glob-prefix", extraction="regex")
        out = cli(g, ["sync", str(tmp_path), "--glob", pattern], capsys)
        assert [s["source_id"] for s in out["sources"]] == ["vault/docs/a.md"], pattern


def test_cli_sync_reads_text_files_and_skips_what_is_not_utf8(capsys, caplog, tmp_path):
    (tmp_path / "notes").mkdir()
    (tmp_path / ".hidden").mkdir()
    (tmp_path / "a.md").write_text("Alice works at Acme.", encoding="utf-8")
    (tmp_path / "notes" / "b.txt").write_text("Bob knows Carol.", encoding="utf-8")
    (tmp_path / ".hidden" / "c.md").write_text("Dan met Erin.", encoding="utf-8")
    (tmp_path / "d.json").write_text("Dan met Erin.", encoding="utf-8")
    (tmp_path / "bad.md").write_bytes(b"Caf\xe9 au lait")
    (tmp_path / "empty.md").write_text(" \n", encoding="utf-8")
    g = fresh_graph("sync-cli", extraction="regex")
    run(dispatch(g, build_parser().parse_args(["sync", str(tmp_path)])))
    printed = capsys.readouterr()
    out = json.loads(printed.out)
    assert [(s["source_id"], s["status"]) for s in out["sources"]] == [
        ("vault/a.md", "added"),
        ("vault/notes/b.txt", "added"),
    ]
    assert [(w["code"], w["source_id"], w["message"]) for w in out["warnings"][:1]] == [
        ("source_skipped", "vault/bad.md", "vault/bad.md was skipped: it is not valid UTF-8 text"),
    ]
    assert ("source_skipped", "vault/empty.md was skipped: it is empty") in [
        (w["code"], w["message"]) for w in out["warnings"]
    ]
    assert "source_skipped: vault/bad.md was skipped: it is not valid UTF-8 text" in caplog.messages
    (tmp_path / "a.md").unlink()
    out = cli(g, ["sync", str(tmp_path), "--glob", "*.md", "--remove-missing"], capsys)
    assert [(s["source_id"], s["status"]) for s in out["sources"]] == [("vault/a.md", "removed")]
    out = cli(g, ["sync", str(tmp_path), "--glob", "**/*.zz", "--remove-missing"], capsys)
    assert out["sources"] == []


def test_cli_sync_prints_ids_and_counts_unless_full_result_and_logs_progress(capsys, caplog, tmp_path):
    caplog.set_level(logging.INFO, logger="selfgraph")
    names = "\n".join(f"{a}{b}n Lee works at Acme Corp." for a in "ABCDEFGHIJKL" for b in "aeiou")
    (tmp_path / "a.md").write_text(names, encoding="utf-8")
    (tmp_path / "b.md").write_text("Bob knows Carol.", encoding="utf-8")
    g = fresh_graph("sync-cli-bounded", extraction="regex")
    out = cli(g, ["sync", str(tmp_path)], capsys)
    big, small = out["sources"]
    assert [m for m in caplog.messages if m.startswith("syncing")] == [
        "syncing vault/a.md (1/2)",
        "syncing vault/b.md (2/2)",
    ]
    assert (big["result"]["counts"]["entities"], big["result"]["counts"]["relations"]) == (61, 60)
    assert (len(big["result"]["entities"]), big["result"]["truncated"], out["truncated"]) == (50, True, True)
    assert big["counts"] == {"source_diff": {"kept": 0, "added": 60, "retired": 0}}
    assert len(big["source_diff"]["added"]) == 50 and "source_diff" not in big["result"]
    assert small["result"]["entities"] == ["thing:bob", "thing:carol"] and small["result"]["truncated"] is False
    (tmp_path / "a.md").write_text("Ann Lee works at Acme Corp.", encoding="utf-8")
    caplog.clear()
    out = cli(g, ["sync", str(tmp_path)], capsys)
    assert [m for m in caplog.messages if m.startswith("syncing")] == ["syncing vault/a.md (1/2)"]
    assert (out["counts"], len(out["warnings"]), len(out["sources"])) == ({"unchanged": 1, "warnings": 2}, 2, 1)
    (tmp_path / "a.md").write_text(names, encoding="utf-8")
    out = cli(g, ["sync", str(tmp_path), "--full-result"], capsys)
    big = out["sources"][0]
    assert "counts" not in out and "counts" not in big and big["result"]["entities"][0]["id"] == "thing:aan-lee"
    assert (len(big["result"]["entities"]), len(big["source_diff"]["added"]), len(out["warnings"])) == (61, 60, 2)


@pytest.mark.skipif(os.name == "nt" or os.geteuid() == 0, reason="needs POSIX permissions as a non-root user")
def test_cli_sync_skips_an_unreadable_directory_and_retires_nothing(capsys, tmp_path):
    (tmp_path / "locked").mkdir()
    (tmp_path / "a.md").write_text("Alice works at Acme.", encoding="utf-8")
    (tmp_path / "b.md").write_text("Bob knows Carol.", encoding="utf-8")
    (tmp_path / "locked" / "c.md").write_text("Dan met Erin.", encoding="utf-8")
    g = fresh_graph("sync-cli-locked", extraction="regex")
    cli(g, ["sync", str(tmp_path)], capsys)
    (tmp_path / "b.md").unlink()
    (tmp_path / "locked").chmod(0)
    try:
        out = cli(g, ["sync", str(tmp_path), "--remove-missing"], capsys)
    finally:
        (tmp_path / "locked").chmod(0o755)
    assert [(s["source_id"], s["status"]) for s in out["sources"]] == []
    assert [(w["code"], w["source_id"], w["message"]) for w in out["warnings"]] == [
        ("source_skipped", None, "vault/locked/ was skipped: it cannot be read"),
    ]
    out = cli(g, ["sync", str(tmp_path), "--remove-missing"], capsys)
    assert [(s["source_id"], s["status"]) for s in out["sources"]] == [
        ("vault/b.md", "removed"),
    ]


@pytest.mark.skipif(os.name == "nt", reason="needs a newline in a file name")
def test_cli_sync_remove_missing_passes_over_an_odd_name_it_does_not_match(capsys, tmp_path):
    (tmp_path / "a.md").write_text("Alice works at Acme.", encoding="utf-8")
    (tmp_path / "b.md").write_text("Bob knows Carol.", encoding="utf-8")
    (tmp_path / "c.txt").write_text("Dan met Erin.", encoding="utf-8")
    (tmp_path / "pic\nx.png").write_bytes(b"png")
    g = fresh_graph("sync-cli-odd", extraction="regex")
    cli(g, ["sync", str(tmp_path)], capsys)
    (tmp_path / "b.md").unlink()
    out = cli(g, ["sync", str(tmp_path), "--glob", "*.md", "--remove-missing"], capsys)
    assert [(s["source_id"], s["status"]) for s in out["sources"]] == [
        ("vault/b.md", "removed"),
    ]


@pytest.mark.skipif(sys.platform != "linux", reason="needs file names that are not valid UTF-8")
def test_cli_sync_skips_a_file_or_folder_whose_name_is_not_utf8_or_holds_a_newline(capsys, caplog, tmp_path):
    raw = os.fsencode(tmp_path)
    (tmp_path / "a.md").write_text("Alice works at Acme.", encoding="utf-8")
    (tmp_path / "b.md").write_text("Bob knows Carol.", encoding="utf-8")
    (tmp_path / "new\nline.md").write_text("Dan met Erin.", encoding="utf-8")
    with open(raw + b"/\xff\xfebad.md", "wb") as bad:
        bad.write(b"Erin met Frank.")
    os.mkdir(raw + b"/d\xffir")
    with open(raw + b"/d\xffir/c.md", "wb") as inner:
        inner.write(b"Gus met Hal.")
    g = fresh_graph("sync-cli-misnamed", extraction="regex")
    out = cli(g, ["sync", str(tmp_path)], capsys)
    assert [(s["source_id"], s["status"]) for s in out["sources"]] == [("vault/a.md", "added"), ("vault/b.md", "added")]
    reason = "was skipped: its name is not valid UTF-8 or holds a control character"
    assert [(w["code"], w["source_id"], w["message"]) for w in out["warnings"][:3]] == [
        ("source_skipped", None, f"vault/d\ufffdir/ {reason}"),
        ("source_skipped", None, f"vault/new\\nline.md {reason}"),
        ("source_skipped", None, f"vault/\ufffd\ufffdbad.md {reason}"),
    ]
    assert f"source_skipped: vault/new\\nline.md {reason}" in caplog.messages
    (tmp_path / "b.md").unlink()
    out = cli(g, ["sync", str(tmp_path), "--remove-missing"], capsys)
    assert [(s["source_id"], s["status"]) for s in out["sources"]] == [
        ("vault/b.md", "removed"),
    ]


@pytest.mark.skipif(os.name == "nt" or os.geteuid() == 0, reason="needs POSIX permissions as a non-root user")
def test_cli_sync_warns_on_a_matched_file_it_cannot_stat_and_keeps_it(capsys, tmp_path):
    (tmp_path / "shut").mkdir()
    (tmp_path / "a.md").write_text("Alice works at Acme.", encoding="utf-8")
    (tmp_path / "b.md").write_text("Bob knows Carol.", encoding="utf-8")
    (tmp_path / "shut" / "c.md").write_text("Dan met Erin.", encoding="utf-8")
    g = fresh_graph("sync-cli-shut", extraction="regex")
    cli(g, ["sync", str(tmp_path)], capsys)
    (tmp_path / "b.md").unlink()
    (tmp_path / "shut").chmod(0o644)
    try:
        out = cli(g, ["sync", str(tmp_path), "--remove-missing"], capsys)
    finally:
        (tmp_path / "shut").chmod(0o755)
    assert [(s["source_id"], s["status"]) for s in out["sources"]] == [
        ("vault/b.md", "removed"),
    ]
    assert [(w["source_id"], w["message"]) for w in out["warnings"] if w["code"] == "source_skipped"] == [
        ("vault/shut/c.md", "vault/shut/c.md was skipped: it cannot be read"),
    ]


def test_cli_sync_retires_an_emptied_file_and_leaves_other_sources(capsys, tmp_path):
    notes, other = tmp_path / "notes", tmp_path / "other"
    notes.mkdir()
    other.mkdir()
    (notes / "a.md").write_text("Ann Lee works at Acme Corp.", encoding="utf-8")
    (other / "b.md").write_text("Cy Fox works at Initech.", encoding="utf-8")
    g = fresh_graph("sync-cli-scope", extraction="regex")
    cli(g, ["insert", "text", "Bob Ray works at Globex Inc.", "--source-id", "elsewhere/manual.txt"], capsys)
    cli(g, ["sync", str(notes)], capsys)
    cli(g, ["sync", str(other)], capsys)
    (notes / "a.md").write_text("", encoding="utf-8")
    out = cli(g, ["sync", str(notes), "--remove-missing"], capsys)
    assert [(s["source_id"], s["status"]) for s in out["sources"]] == [("notes/a.md", "removed")]
    current = {r.from_entity for r in run(g.relations.list()).items if r.is_current}
    assert current == {"thing:bob-ray", "thing:cy-fox"}


def test_cli_sync_dry_run_writes_nothing_and_names_old_sources_that_stay_current(capsys, caplog, tmp_path):
    (tmp_path / "a.md").write_text("Alice works at Acme.", encoding="utf-8")
    (tmp_path / "b.md").write_text("Bob knows Carol.", encoding="utf-8")
    g = fresh_graph("sync-cli-dry-run", extraction="regex")
    cli(g, ["sync", str(tmp_path)], capsys)
    (tmp_path / "b.md").rename(tmp_path / "c.md")
    (tmp_path / ".gitignore").write_text("a.md\n", encoding="utf-8")
    out = cli(g, ["sync", str(tmp_path), "--dry-run"], capsys)
    assert [(s["source_id"], s["status"]) for s in out["sources"]] == [("vault/c.md", "added")]
    note = "sources of files gone or now ignored stay current: vault/a.md, vault/b.md; --remove-missing retires them"
    assert note in caplog.messages
    caplog.clear()
    out = cli(g, ["sync", str(tmp_path), "--dry-run", "--remove-missing"], capsys)
    assert [(s["source_id"], s["status"]) for s in out["sources"]] == [
        ("vault/a.md", "removed"),
        ("vault/c.md", "moved"),
    ]
    assert note not in caplog.messages
    out = cli(g, ["sync", str(tmp_path), "--remove-missing"], capsys)
    assert [s["status"] for s in out["sources"]] == ["removed", "moved"]


def test_cli_sync_exits_1_after_printing_when_a_source_failed(capsys, tmp_path, monkeypatch):
    vault = tmp_path / "vault"
    vault.mkdir()
    (vault / "a.md").write_text("Alice works at Acme.", encoding="utf-8")
    (vault / "b.md").write_text("Bob knows Carol.", encoding="utf-8")
    (vault / "bad.md").write_bytes(b"Caf\xe9")
    g = fresh_graph("sync-cli-exit", extraction="regex")
    text, down = g.insert._text, []

    async def flaky(body, **options):
        if "BOOM" in body or down:
            raise RuntimeError("provider 500")
        return await text(body, **options)

    def sync() -> tuple[int, list[tuple[str, str]]]:
        code = run(dispatch(g, build_parser().parse_args(["sync", str(vault)])))
        return code, [(s["source_id"], s["status"]) for s in json.loads(capsys.readouterr().out)["sources"]]

    monkeypatch.setattr(g.insert, "_text", flaky)
    assert sync() == (0, [("vault/a.md", "added"), ("vault/b.md", "added")])
    (vault / "a.md").write_text("BOOM", encoding="utf-8")
    assert sync() == (1, [("vault/a.md", "failed")])
    (vault / "b.md").write_text("Bob knows Dan.", encoding="utf-8")
    down.append(True)
    assert sync() == (1, [("vault/a.md", "failed"), ("vault/b.md", "failed")])


def test_cli_sync_rejects_a_missing_directory_and_a_bad_interval(tmp_path):
    g = fresh_graph("sync-cli-bad", extraction="regex")
    with pytest.raises(ValidationError, match="is not a directory$") as missing:
        cli(g, ["sync", str(tmp_path / "nope")], None)
    assert missing.value.field == "directory"
    with pytest.raises(
        ValidationError,
        match=r"^--watch-interval expects a positive number of seconds, or one with a unit such as 5s or 1m, got '0'$",
    ) as bad:
        build_parser().parse_args(["sync", str(tmp_path), "--watch", "--watch-interval", "0"])
    assert bad.value.field == "watch_interval"
    with pytest.raises(ValidationError, match=r"^--watch-interval needs --watch$") as alone:
        cli(g, ["sync", str(tmp_path), "--watch-interval", "1"], None)
    assert alone.value.field == "watch_interval"


def test_cli_sync_reads_the_word_after_watch_as_the_directory(tmp_path):
    g = fresh_graph("sync-cli-watch-order", extraction="regex")
    with pytest.raises(ValidationError, match="is not a directory$") as missing:
        cli(g, ["sync", "--watch", str(tmp_path / "nope")], None)
    assert missing.value.field == "directory"


def test_cli_sync_moves_a_renamed_file_and_a_dry_run_only_lists_it(capsys, tmp_path):
    (tmp_path / "a.md").write_text("Alice works at Acme.", encoding="utf-8")
    (tmp_path / "b.md").write_text("Bob knows Carol.", encoding="utf-8")
    g = fresh_graph("sync-cli-move", extraction="regex")
    cli(g, ["sync", str(tmp_path)], capsys)
    (tmp_path / "b.md").rename(tmp_path / "moved.md")
    (tmp_path / "a.md").unlink()
    expected = [("vault/a.md", "removed", None), ("vault/moved.md", "moved", "vault/b.md")]
    for flags in (["--dry-run"], []):
        out = cli(g, ["sync", str(tmp_path), "--remove-missing", *flags], capsys)
        assert [(s["source_id"], s["status"], s["moved_from"]) for s in out["sources"]] == expected
    assert summary(out).splitlines()[1:] == ["moved vault/moved.md from vault/b.md", "2 sources: 1 moved, 1 removed"]
    assert [r.from_entity for r in run(g.relations.list()).items] == ["thing:bob"]


def test_watch_moves_a_renamed_file(tmp_path):
    (tmp_path / "a.md").write_text("Alice works at Acme.", encoding="utf-8")
    g = fresh_graph("sync-watch-move", extraction="regex")
    args = build_parser().parse_args(["sync", "--watch", "--watch-interval", "0.01", "--remove-missing", str(tmp_path)])
    lines = _watch(g, args)
    assert run(anext(lines)).startswith("watching ")
    assert run(anext(lines)) == "added vault/a.md (1 added, 0 kept, 0 retired)"
    (tmp_path / "a.md").rename(tmp_path / "moved.md")
    assert run(asyncio.wait_for(anext(lines), 10)) == "moved vault/moved.md from vault/a.md"
    run(lines.aclose())


def test_watch_syncs_a_changed_file(tmp_path):
    (tmp_path / "a.md").write_text("Alice works at Acme.", encoding="utf-8")
    (tmp_path / "b.md").write_text("Bob knows Carol.", encoding="utf-8")
    g = fresh_graph("sync-watch", extraction="regex")
    args = build_parser().parse_args(["sync", "--watch", "--watch-interval", "0.01", str(tmp_path)])
    lines = _watch(g, args)
    assert [run(asyncio.wait_for(anext(lines), 10)) for _ in range(3)] == [
        f"watching {tmp_path}: 2 files, every 0.01s",
        "added vault/a.md (1 added, 0 kept, 0 retired)",
        "added vault/b.md (1 added, 0 kept, 0 retired)",
    ]
    (tmp_path / "a.md").write_text("Alice works at Globex.", encoding="utf-8")
    assert run(asyncio.wait_for(anext(lines), 10)) == "updated vault/a.md (1 added, 0 kept, 1 retired)"
    run(lines.aclose())


def test_watch_logs_a_failed_sync_and_keeps_going(tmp_path, caplog, monkeypatch):
    (tmp_path / "a.md").write_text("Alice works at Acme.", encoding="utf-8")
    g = fresh_graph("sync-watch-fail", extraction="regex")
    sync, calls = g.insert.sync, []

    async def flaky(sources, **options):
        calls.append(sources)
        if len(calls) == 1:
            raise RuntimeError("store hiccup")
        return await sync(sources, **options)

    monkeypatch.setattr(g.insert, "sync", flaky)
    lines = _watch(g, build_parser().parse_args(["sync", str(tmp_path), "--watch", "--watch-interval", "0.01"]))
    assert run(anext(lines)).startswith("watching ")
    assert run(asyncio.wait_for(anext(lines), 10)) == "added vault/a.md (1 added, 0 kept, 0 retired)"
    run(lines.aclose())
    assert "sync failed: RuntimeError: store hiccup" in caplog.messages


def test_watch_retires_a_file_deleted_while_another_failed(tmp_path, monkeypatch):
    (tmp_path / "a.md").write_text("Alice works at Acme.", encoding="utf-8")
    (tmp_path / "b.md").write_text("Bob knows Carol.", encoding="utf-8")
    g = fresh_graph("sync-watch-gone", extraction="regex")
    text = g.insert._text

    async def flaky(body, **options):
        if "BOOM" in body:
            raise RuntimeError("provider 500")
        return await text(body, **options)

    monkeypatch.setattr(g.insert, "_text", flaky)
    lines = _watch(
        g, build_parser().parse_args(["sync", str(tmp_path), "--watch", "--watch-interval", "0.01", "--remove-missing"])
    )
    assert run(anext(lines)).startswith("watching ")
    assert run(asyncio.wait_for(anext(lines), 10)) == "added vault/a.md (1 added, 0 kept, 0 retired)"
    assert run(asyncio.wait_for(anext(lines), 10)) == "added vault/b.md (1 added, 0 kept, 0 retired)"
    (tmp_path / "b.md").unlink()
    (tmp_path / "a.md").write_text("BOOM", encoding="utf-8")
    assert run(asyncio.wait_for(anext(lines), 10)) == "failed vault/a.md"
    assert run(asyncio.wait_for(anext(lines), 10)).startswith("removed vault/b.md")
    run(lines.aclose())


@pytest.mark.skipif(os.name == "nt" or os.geteuid() == 0, reason="needs POSIX permissions as a non-root user")
def test_watch_retires_a_file_deleted_while_its_directory_was_locked(tmp_path, monkeypatch):
    locked = tmp_path / "locked"
    locked.mkdir()
    (tmp_path / "a.md").write_text("Alice works at Acme.", encoding="utf-8")
    (locked / "c.md").write_text("Bob knows Carol.", encoding="utf-8")
    g = fresh_graph("sync-watch-locked", extraction="regex")
    sync, calls = g.insert.sync, []

    async def unlock(sources, **options):
        calls.append(sources)
        if len(calls) == 2:
            locked.chmod(0o755)
            (locked / "c.md").unlink()
        return await sync(sources, **options)

    monkeypatch.setattr(g.insert, "sync", unlock)
    lines = _watch(
        g, build_parser().parse_args(["sync", str(tmp_path), "--watch", "--watch-interval", "0.01", "--remove-missing"])
    )
    assert run(anext(lines)).startswith("watching ")
    assert run(asyncio.wait_for(anext(lines), 10)) == "added vault/a.md (1 added, 0 kept, 0 retired)"
    assert run(asyncio.wait_for(anext(lines), 10)) == "added vault/locked/c.md (1 added, 0 kept, 0 retired)"
    locked.chmod(0)
    try:
        assert run(asyncio.wait_for(anext(lines), 5)).startswith("removed vault/locked/c.md")
    finally:
        locked.chmod(0o755)
        run(lines.aclose())


def test_cli_sync_keeps_same_named_files_of_two_folders_apart(capsys, tmp_path):
    for folder, text in (("team-a", "Ann Lee works at Acme Corp."), ("team-b", "Bob Ray works at Globex Inc.")):
        (tmp_path / folder).mkdir()
        (tmp_path / folder / "README.md").write_text(text, encoding="utf-8")
    g = fresh_graph("sync-cli-two", extraction="regex")
    cli(g, ["sync", str(tmp_path / "team-a")], capsys)
    out = cli(g, ["sync", str(tmp_path / "team-b"), "--remove-missing"], capsys)
    assert [(s["source_id"], s["status"]) for s in out["sources"]] == [("team-b/README.md", "added")]
    out = cli(g, ["sync", str(tmp_path / "team-a")], capsys)
    assert [(s["source_id"], s["status"]) for s in out["sources"]] == []
    current = {r.from_entity for r in run(g.relations.list()).items if r.is_current}
    assert current == {"thing:ann-lee", "thing:bob-ray"}


def test_cli_sync_retires_a_file_deleted_after_its_folder_moved(capsys, tmp_path):
    (tmp_path / "old" / "notes").mkdir(parents=True)
    (tmp_path / "old" / "notes" / "a.md").write_text("Ann Lee works at Acme Corp.", encoding="utf-8")
    (tmp_path / "old" / "notes" / "b.md").write_text("Bob Ray works at Globex Inc.", encoding="utf-8")
    g = fresh_graph("sync-cli-moved", extraction="regex")
    cli(g, ["sync", str(tmp_path / "old" / "notes")], capsys)
    (tmp_path / "old").rename(tmp_path / "new")
    (tmp_path / "new" / "notes" / "b.md").unlink()
    out = cli(g, ["sync", str(tmp_path / "new" / "notes"), "--remove-missing"], capsys)
    assert [(s["source_id"], s["status"]) for s in out["sources"]] == [
        ("notes/b.md", "removed"),
    ]
    assert {r.from_entity for r in run(g.relations.list()).items if r.is_current} == {"thing:ann-lee"}


def test_cli_sync_remove_missing_keeps_the_notes_of_another_folder_with_the_same_name(capsys, tmp_path):
    for folder, name in ((tmp_path / "notes", "a.md"), (tmp_path / "other" / "notes", "z.md")):
        folder.mkdir(parents=True)
        (folder / name).write_text("Ann Lee works at Acme Corp." if name == "a.md" else "Zed Ray works at Globex Inc.")
    g = fresh_graph("sync-cli-same-name", extraction="regex")
    cli(g, ["sync", str(tmp_path / "notes")], capsys)
    out = cli(g, ["sync", str(tmp_path / "other" / "notes"), "--remove-missing"], capsys)
    assert [(s["source_id"], s["status"]) for s in out["sources"]] == [("notes/z.md", "added")]
    first, second = os.path.realpath(tmp_path / "notes"), os.path.realpath(tmp_path / "other" / "notes")
    assert [(w["code"], w["message"]) for w in out["warnings"] if w["code"] == "folder_conflict"] == [
        (
            "folder_conflict",
            f"remove_missing retired nothing: folder 'notes' was synced from {first}, which still exists, "
            f"not from {second}",
        )
    ]
    assert {r.from_entity for r in run(g.relations.list()).items if r.is_current} == {"thing:ann-lee", "thing:zed-ray"}


def _warned(err: str) -> list[list[str]]:
    """The code and the next part of each warning line a sync printed on stderr.

    @param err (str): the captured stderr.
    @return (list[list[str]]): the code and the part after it of each warning line, in order.
    """
    lines = [line for line in err.splitlines() if not line.startswith(("selfgraph: syncing", "hint: "))]
    return [line.split(": ", 3)[1:3] for line in lines]


def test_cli_sync_prints_a_warning_many_files_gave_once_with_the_file_count(capsys, tmp_path):
    secret = "ghp_0123456789abcdefABCDEF0123456789abcd"
    for i in range(3):
        (tmp_path / f"n{i}.md").write_text(f"{secret if i < 2 else ''}\nAlice Brown met Bob Stone.", encoding="utf-8")
    g = fresh_graph("sync-cli-warn-once", extraction="regex")
    args = build_parser().parse_args(["sync", str(tmp_path)])
    with _diagnostics(args):
        run(dispatch(g, args))
    printed = capsys.readouterr()
    assert _warned(printed.err) == [["basic_extraction", "3 files"], ["redacted", "2 files"]]
    assert "selfgraph: redacted: 2 files: masked 1 secret and 0 private blocks before the text" in printed.err
    out = json.loads(printed.out)
    assert [[w["code"] for w in s["result"]["warnings"]] for s in out["sources"]] == [
        ["basic_extraction", "redacted"],
        ["basic_extraction", "redacted"],
        ["basic_extraction"],
    ]
    (tmp_path / "n3.md").write_text("Carol Diaz met Dan Evans.", encoding="utf-8")
    (tmp_path / "n4.md").write_text("Erin Fox met Gus Hale.", encoding="utf-8")
    args = build_parser().parse_args(["sync", "--watch", "--watch-interval", "0.01", str(tmp_path)])
    with _diagnostics(args):
        lines = _watch(g, args)
        assert run(anext(lines)).startswith("watching ")
        assert run(anext(lines)) == "added vault/n3.md (1 added, 0 kept, 0 retired)"
        run(lines.aclose())
    assert _warned(capsys.readouterr().err) == [["basic_extraction", "2 files"]]


def test_cli_sync_counts_the_files_that_gave_a_warning_not_its_copies(capsys, monkeypatch, tmp_path):
    (tmp_path / "a.md").write_text("Ann Lee works at Acme.", encoding="utf-8")
    g = fresh_graph("sync-cli-warn-files", extraction="regex")

    def warning(message, source_id=None):
        return InsertWarning(code="unknown_type", message=message, source_id=source_id)

    async def fake(sources, **options):
        given = [("twice", "vault/a.md"), ("twice", "vault/a.md"), ("shared", "vault/a.md"), ("shared", "vault/b.md")]
        return SyncResult(sources=[], warnings=[*(warning(*w) for w in given), warning("once"), warning("once")])

    monkeypatch.setattr(g.insert, "sync", fake)
    args = build_parser().parse_args(["sync", str(tmp_path)])
    with _diagnostics(args):
        run(dispatch(g, args))
    assert _warned(capsys.readouterr().err) == [
        ["unknown_type", "twice"],
        ["unknown_type", "2 files"],
        ["unknown_type", "once"],
    ]
