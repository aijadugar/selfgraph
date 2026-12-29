import os
import re

import pytest
from helpers import fresh_graph, mcp_session, run
from test_sync import FailingExtractor

from selfgraph import ValidationError
from selfgraph.mcp.server import bounded_sync
from selfgraph.runtime import scan_folder, surfaced, sync_files, sync_glob, to_jsonable


def test_mcp_sync_folder_refuses_an_empty_globs_list(tmp_path, monkeypatch):
    (tmp_path / "notes").mkdir()
    (tmp_path / "notes" / "a.md").write_text("Alice works at Acme.", encoding="utf-8")
    monkeypatch.chdir(tmp_path)
    with mcp_session(prefix="mcp-sync-globs") as srv:
        with pytest.raises(
            ValidationError, match="^globs cannot be empty; leave it out to use the default patterns$"
        ) as caught:
            run(srv.sync_folder("notes", globs=[]))
        assert caught.value.field == "globs"
        assert run(srv.list_sources())["items"] == []


def test_mcp_sync_folder_syncs_a_folder_inside_the_working_directory(tmp_path, monkeypatch):
    root = tmp_path / "project"
    (root / "notes").mkdir(parents=True)
    (root / "notes" / "a.md").write_text("Alice works at Acme.", encoding="utf-8")
    (root / "notes" / "b.txt").write_text("Bob knows Carol.", encoding="utf-8")
    (root / "notes" / "empty.md").write_text(" \n", encoding="utf-8")
    (root / "kept.md").write_text("Carol knows Dan.", encoding="utf-8")
    (tmp_path / "secret.md").write_text("Dan met Erin.", encoding="utf-8")
    os.symlink(root / "kept.md", root / "notes" / "inner.md")
    os.symlink(tmp_path / "secret.md", root / "notes" / "outer.md")
    monkeypatch.chdir(root)
    with mcp_session(prefix="mcp-sync") as srv:
        out = run(srv.sync_folder("notes"))
        assert [(s["source_id"], s["status"]) for s in out["sources"]] == [
            ("notes/a.md", "added"),
            ("notes/b.txt", "added"),
            ("notes/inner.md", "added"),
        ]
        assert [(w["code"], w["source_id"], w["message"]) for w in out["warnings"][:1]] == [
            (
                "source_skipped",
                "notes/outer.md",
                "notes/outer.md was skipped: it leads outside the server's working directory",
            ),
        ]
        out = run(srv.sync_folder("notes", globs=["*.md"], remove_missing=True))
        assert (out["sources"], out["counts"]["unchanged"]) == ([], 2)
        (root / "notes" / "b.txt").unlink()
        out = run(srv.sync_folder("notes", globs=["*.md"], remove_missing=True))
        assert [(s["source_id"], s["status"]) for s in out["sources"]] == [("notes/b.txt", "removed")]
        assert out["sources"][0]["source_diff"]["retired"] and out["warnings"][-1]["code"] == "fact_retired_by_source"
        for outside in ("..", str(tmp_path), "notes/../.."):
            message = (
                f"sync_folder reads only directories inside the server's working directory; {outside!r} is outside it"
            )
            with pytest.raises(ValidationError, match=f"^{re.escape(message)}$"):
                run(srv.sync_folder(outside))
        with pytest.raises(ValidationError, match=r"^'nope' is not a directory$") as missing:
            run(srv.sync_folder("nope"))
        assert missing.value.field == "directory"
        monkeypatch.chdir(os.path.expanduser("~"))
        with pytest.raises(ValidationError, match="^sync_folder reads only .* the home or filesystem root here"):
            run(srv.sync_folder("."))


def test_mcp_sync_folder_moves_a_renamed_file(tmp_path, monkeypatch):
    (tmp_path / "notes").mkdir()
    (tmp_path / "notes" / "b.md").write_text("Alice works at Acme.", encoding="utf-8")
    monkeypatch.chdir(tmp_path)
    with mcp_session(prefix="mcp-sync-move") as srv:
        run(srv.sync_folder("notes"))
        (tmp_path / "notes" / "b.md").rename(tmp_path / "notes" / "moved.md")
        for dry_run in (True, False):
            out = run(srv.sync_folder("notes", remove_missing=True, dry_run=dry_run))
            moved = [(s["source_id"], s["status"], s["moved_from"]) for s in out["sources"]]
            assert (moved, out["warnings"]) == ([("notes/moved.md", "moved", "notes/b.md")], [])


def test_mcp_sync_folder_sends_insert_ids_and_counts_unless_full_result(tmp_path, monkeypatch):
    (tmp_path / "notes").mkdir()
    (tmp_path / "notes" / "a.md").write_text("Alice works at Acme.", encoding="utf-8")
    monkeypatch.chdir(tmp_path)
    with mcp_session(prefix="mcp-sync-ids") as srv:
        out = run(srv.sync_folder("notes"))
        lean = out["sources"][0]["result"]
        assert (out["counts"], out["truncated"], out["sources"][0]["counts"]["source_diff"]["added"]) == (
            {"unchanged": 0, "warnings": 1},
            False,
            1,
        )
        assert "source_diff" not in lean
        assert lean["entities"] and all(isinstance(e, str) for e in lean["entities"])
        assert lean["counts"]["entities"] == len(lean["entities"]) and lean["truncated"] is False
        (tmp_path / "notes" / "a.md").write_text("Bob works at Acme.", encoding="utf-8")
        plan = run(srv.sync_folder("notes", dry_run=True))
        assert [(s["source_id"], s["status"], s["result"]) for s in plan["sources"]] == [
            ("notes/a.md", "updated", None)
        ]
        out = run(srv.sync_folder("notes", full_result=True))
        assert out["sources"][0]["status"] == "updated"
        full = out["sources"][0]["result"]
        assert full["entities"] and all(isinstance(e, dict) for e in full["entities"]) and "counts" not in full
        assert "counts" not in out and "counts" not in out["sources"][0]


def test_mcp_sync_folder_keeps_every_failed_source_warning(tmp_path):
    for i in range(55):
        (tmp_path / f"bad{i}.md").write_bytes(b"\xff\xfe nope")
    for name in ("y.md", "z.md"):
        (tmp_path / name).write_text("BOOM", encoding="utf-8")
    g = fresh_graph("mcp-sync-failed", extractor=FailingExtractor())
    scan = scan_folder(tmp_path, [sync_glob("**/*.md")])
    out = bounded_sync(to_jsonable(surfaced(run(sync_files(g, tmp_path, scan, scan.found.keys())))))
    failed = [f"{tmp_path.name}/y.md", f"{tmp_path.name}/z.md"]
    assert [s["source_id"] for s in out["sources"] if s["status"] == "failed"] == failed
    assert [w["source_id"] for w in out["warnings"] if w["code"] == "source_failed"] == failed
    assert (out["counts"], len(out["warnings"]), out["truncated"]) == ({"unchanged": 0, "warnings": 57}, 50, True)


def test_mcp_sync_folder_skips_what_gitignore_and_selfgraphignore_exclude(tmp_path, monkeypatch):
    for sub in ("private", "drafts", "linked"):
        (tmp_path / sub).mkdir()
    (tmp_path / ".gitignore").write_text("private/\n*.local.md\n", encoding="utf-8")
    (tmp_path / "drafts" / ".selfgraphignore").write_text("*.md\n!keep.md\n", encoding="utf-8")
    (tmp_path / "rules").write_text("*.md\n", encoding="utf-8")
    os.symlink(tmp_path / "rules", tmp_path / "linked" / ".gitignore")
    for name in ("meeting.md", "private/a.txt", "config.local.md", "drafts/plan.md", "drafts/keep.md", "linked/a.md"):
        (tmp_path / name).write_text("Alice met Bob at Acme.", encoding="utf-8")
    monkeypatch.chdir(tmp_path)
    with mcp_session(prefix="mcp-sync-ignore") as srv:
        out = run(srv.sync_folder("."))
    assert [s["source_id"] for s in out["sources"]] == [
        f"{tmp_path.name}/drafts/keep.md",
        f"{tmp_path.name}/meeting.md",
    ]
    assert (
        out["warnings"][0]["message"]
        == f"{tmp_path.name}/linked/ was skipped: its .gitignore is a link, over 64 KiB, or cannot be read"
    )


def test_mcp_sync_folder_retires_a_file_deleted_after_the_project_moved(tmp_path, monkeypatch):
    (tmp_path / "proj-a" / "notes").mkdir(parents=True)
    (tmp_path / "proj-a" / "notes" / "a.md").write_text("Ann Lee works at Acme Corp.", encoding="utf-8")
    (tmp_path / "proj-a" / "notes" / "b.md").write_text("Bob Ray works at Globex Inc.", encoding="utf-8")
    monkeypatch.chdir(tmp_path / "proj-a")
    with mcp_session(prefix="mcp-sync-moved") as srv:
        run(srv.sync_folder("notes"))
        (tmp_path / "proj-a").rename(tmp_path / "proj-b")
        (tmp_path / "proj-b" / "notes" / "b.md").unlink()
        monkeypatch.chdir(tmp_path / "proj-b")
        out = run(srv.sync_folder("notes", remove_missing=True))
    assert [(s["source_id"], s["status"]) for s in out["sources"]] == [("notes/b.md", "removed")]


def _repo(tmp_path, monkeypatch):
    home = tmp_path / "home"
    (home / "xdg" / "git").mkdir(parents=True)
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("XDG_CONFIG_HOME", str(home / "xdg"))
    repo = tmp_path / "repo"
    (repo / ".git" / "info").mkdir(parents=True)
    (repo / "notes" / "private").mkdir(parents=True)
    for name in ("a.md", "db.secret.md", "excluded.md", "plan.draft.md", "private/p.md"):
        (repo / "notes" / name).write_text("Alice met Bob at Acme.", encoding="utf-8")
    (repo / ".gitignore").write_text("notes/private/\n*.secret.md\n", encoding="utf-8")
    (repo / ".git" / "info" / "exclude").write_text("notes/excluded.md\n", encoding="utf-8")
    return home, repo


def test_mcp_sync_folder_applies_the_repository_ignore_rules_above_the_folder(tmp_path, monkeypatch):
    home, repo = _repo(tmp_path, monkeypatch)
    (home / ".gitconfig").write_text(
        '[user]\n\tname = x\n[core]\n\texcludesFile = "~/global-ignore"\n', encoding="utf-8"
    )
    (home / "global-ignore").write_text("*.draft.md\n", encoding="utf-8")
    monkeypatch.chdir(repo)
    with mcp_session(prefix="mcp-sync-outer") as srv:
        out = run(srv.sync_folder("notes"))
    assert [s["source_id"] for s in out["sources"]] == ["notes/a.md"]


def test_scan_folder_reads_the_default_global_excludes_and_ignored_ancestors(tmp_path, monkeypatch):
    home, repo = _repo(tmp_path, monkeypatch)
    (home / "xdg" / "git" / "ignore").write_text("*.draft.md\n", encoding="utf-8")
    assert sorted(scan_folder(repo / "notes", [sync_glob("**/*.md")]).found) == ["a.md"]
    (repo / ".gitignore").write_text("/notes/\n", encoding="utf-8")
    assert sorted(scan_folder(repo / "notes" / "private", [sync_glob("**/*.md")]).found) == []
    assert sorted(scan_folder(repo, [sync_glob("**/*.md")]).found) == []


def test_scan_folder_stays_strict_when_one_exclude_file_cannot_be_read(tmp_path, monkeypatch):
    home, repo = _repo(tmp_path, monkeypatch)
    (home / ".gitconfig").write_text("[core]\n\texcludesFile = ~/global-ignore\n", encoding="utf-8")
    (home / "global-ignore").write_text("*.draft.md\n", encoding="utf-8")
    (repo / ".git" / "info" / "exclude").write_text("#" * 70_000 + "\n", encoding="utf-8")
    scan = scan_folder(repo / "notes", [sync_glob("**/*.md")])
    assert scan.found == {}
    assert scan.unreadable == [("", ".git/info/exclude above it is a link, over 64 KiB, or cannot be read")]


@pytest.mark.skipif(not hasattr(os, "geteuid") or os.geteuid() == 0, reason="permissions do not bind root")
def test_scan_folder_reports_a_git_link_into_an_unreadable_folder(tmp_path, monkeypatch):
    home, repo = _repo(tmp_path, monkeypatch)
    (home / ".gitconfig").write_text("[core]\n\texcludesFile = ~/global-ignore\n", encoding="utf-8")
    (home / "global-ignore").write_text("*.draft.md\n", encoding="utf-8")
    (tmp_path / "shut").mkdir()
    (repo / ".git").rename(tmp_path / "shut" / "git")
    (repo / ".git").symlink_to(tmp_path / "shut" / "git")
    (tmp_path / "shut").chmod(0)
    try:
        scan = scan_folder(repo / "notes", [sync_glob("**/*.md")])
    finally:
        (tmp_path / "shut").chmod(0o755)
    assert scan.found == {}
    unread = ("the .git file", "the .git/commondir file", "the .git/config file", ".git/info/exclude")
    assert scan.unreadable == [
        ("", f"{name} above it is a link, over {'4 MiB' if 'config' in name else '64 KiB'}, or cannot be read")
        for name in unread
    ]


def test_scan_folder_treats_a_dangling_global_excludes_link_as_absent(tmp_path, monkeypatch):
    home, repo = _repo(tmp_path, monkeypatch)
    (home / "xdg" / "git" / "ignore").symlink_to(tmp_path / "nowhere")
    scan = scan_folder(repo / "notes", [sync_glob("**/*.md")])
    assert sorted(scan.found) == ["a.md", "plan.draft.md"]
    assert scan.unreadable == []


def test_scan_folder_reads_a_git_config_over_64_kib_and_fails_closed_over_4_mib(tmp_path, monkeypatch):
    home, repo = _repo(tmp_path, monkeypatch)
    branches = "".join(f'[branch "f{i}"]\n\tremote = origin\n\tmerge = refs/heads/f{i}\n' for i in range(2000))
    (repo / ".git" / "config").write_text(branches + "[core]\n\texcludesFile = ~/global-ignore\n", encoding="utf-8")
    (home / "global-ignore").write_text("*.draft.md\n", encoding="utf-8")
    scan = scan_folder(repo / "notes", [sync_glob("**/*.md")])
    assert (sorted(scan.found), scan.unreadable) == (["a.md"], [])
    (home / ".gitconfig").write_text("#" * (4 << 20) + "\n", encoding="utf-8")
    scan = scan_folder(repo / "notes", [sync_glob("**/*.md")])
    assert (scan.found, scan.unreadable) == (
        {},
        [("", "the ~/.gitconfig file above it is a link, over 4 MiB, or cannot be read")],
    )


def test_scan_folder_skips_a_link_to_a_file_it_also_finds(tmp_path):
    (tmp_path / "notes" / "sub").mkdir(parents=True)
    (tmp_path / "notes" / "a.md").write_text("Ann works at Acme.", encoding="utf-8")
    (tmp_path / "notes" / "alias.md").symlink_to("a.md")
    (tmp_path / "notes" / "sub" / "deep.md").symlink_to("../alias.md")
    scan = scan_folder(tmp_path / "notes", [sync_glob("**/*.md")])
    assert sorted(scan.found) == ["a.md"]
    assert sorted(scan_folder(tmp_path / "notes", [sync_glob("alias.md")]).found) == ["alias.md"]


def test_scan_folder_compares_a_link_target_in_any_letter_case_and_keeps_one_on_another_drive(tmp_path, monkeypatch):
    (tmp_path / "a.md").write_text("Ann works at Acme.", encoding="utf-8")
    (tmp_path / "alias.md").symlink_to("a.md")
    (tmp_path / "far.md").symlink_to("a.md")
    realpath, relpath = os.path.realpath, os.path.relpath
    spelled = {str(tmp_path / "alias.md"): str(tmp_path / "A.md"), str(tmp_path / "far.md"): "D:/a.md"}
    if not (tmp_path / "A.md").exists():
        os.link(tmp_path / "a.md", tmp_path / "A.md")
    listed = os.scandir
    monkeypatch.setattr(os, "scandir", lambda p: _Listing([e for e in listed(p) if e.name != "A.md"]))
    monkeypatch.setattr(os.path, "realpath", lambda p, *a, **k: spelled.get(str(p)) or realpath(p, *a, **k))

    def drives(path, start=os.curdir):
        if str(path).startswith("D:"):
            raise ValueError("path is on mount 'D:', start on mount 'C:'")
        return relpath(path, start)

    monkeypatch.setattr(os.path, "relpath", drives)
    assert sorted(scan_folder(tmp_path, [sync_glob("**/*.md")]).found) == ["a.md", "far.md"]


class _Listing(list):
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return None


def test_sync_files_names_the_folder_as_the_file_system_stores_it(tmp_path, monkeypatch):
    (tmp_path / "Notes").mkdir()
    (tmp_path / "Notes" / "a.md").write_text("Ann works at Acme.", encoding="utf-8")
    if not (tmp_path / "notes").exists():
        (tmp_path / "notes").symlink_to("Notes")
    typed, realpath, listdir = str(tmp_path / "notes"), os.path.realpath, os.listdir
    monkeypatch.setattr(os.path, "realpath", lambda p, *a, **k: typed if str(p) == typed else realpath(p, *a, **k))
    monkeypatch.setattr(os, "listdir", lambda p=".": [n for n in listdir(p) if n != "notes"])
    g = fresh_graph("sync-case")
    scan = scan_folder(tmp_path / "notes", [sync_glob("**/*.md")])
    result = run(sync_files(g, tmp_path / "notes", scan, scan.found))
    assert [s.source_id for s in result.sources] == ["Notes/a.md"]


def test_mcp_sync_folder_warns_and_retires_nothing_when_the_folder_is_ignored(tmp_path, monkeypatch):
    _, repo = _repo(tmp_path, monkeypatch)
    monkeypatch.chdir(repo)
    with mcp_session(prefix="mcp-sync-ignored-dir") as srv:
        run(srv.sync_folder("notes"))
        (repo / ".gitignore").write_text("/notes/\n", encoding="utf-8")
        out = run(srv.sync_folder("notes", remove_missing=True))
        (repo / ".gitignore").write_text("notes/private/\n*.secret.md\n", encoding="utf-8")
        again = run(srv.sync_folder("notes"))
    assert out["sources"] == []
    assert [(w["code"], w["message"]) for w in out["warnings"]] == [
        ("source_skipped", "notes/ was skipped: an ignore rule above it excludes it"),
    ]
    assert (again["sources"], again["counts"]["unchanged"]) == ([], 2)


def test_mcp_sync_folder_warns_and_retires_nothing_when_ignore_rules_exclude_every_file(tmp_path, monkeypatch):
    _, repo = _repo(tmp_path, monkeypatch)
    (repo / "notes" / ".gitkeep").write_text("", encoding="utf-8")
    monkeypatch.chdir(repo)
    outs = []
    with mcp_session(prefix="mcp-sync-ignored-files") as srv:
        run(srv.sync_folder("notes"))
        for rules in ("notes/*\n!notes/.gitkeep\n", "notes/**\n"):
            (repo / ".gitignore").write_text(rules, encoding="utf-8")
            outs.append(run(srv.sync_folder("notes", remove_missing=True)))
        (repo / ".gitignore").write_text("notes/private/\n*.secret.md\n", encoding="utf-8")
        (repo / "notes" / ".gitignore").write_text("*\n", encoding="utf-8")
        outs.append(run(srv.sync_folder("notes", remove_missing=True)))
        (repo / "notes" / ".gitignore").unlink()
        again = run(srv.sync_folder("notes"))
        (repo / "logs").mkdir()
        (repo / "logs" / "a.md").write_text("Alice met Bob at Acme.", encoding="utf-8")
        run(srv.sync_folder("logs"))
        (repo / "logs" / "a.md").unlink()
        (repo / "logs" / "run.tmp").write_text("x", encoding="utf-8")
        (repo / "logs" / ".gitignore").write_text("*.tmp\n", encoding="utf-8")
        gone = run(srv.sync_folder("logs", remove_missing=True))
    for out in outs:
        assert out["sources"] == []
        assert [(w["code"], w["message"]) for w in out["warnings"]] == [
            ("source_skipped", "notes/ was skipped: an ignore rule excludes every file it would sync"),
        ]
    assert (again["sources"], again["counts"]["unchanged"]) == ([], 2)
    assert [(s["source_id"], s["status"]) for s in gone["sources"]] == [("logs/a.md", "removed")]
