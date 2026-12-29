import os
import stat
import threading
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace

import pytest

from selfgraph import ValidationError
from selfgraph.cli import _code_stamps
from selfgraph.code._files import MAX_ROOTS, check_limits, check_roots, walk
from selfgraph.models import CodeLimits
from selfgraph.runtime import scan_folder, sync_glob


def scan(root, files, limits=None, **options):
    """Write files under a root, then walk it.

    @param root (Path): the root directory.
    @param files (dict[str, str | bytes]): file content by path relative to the root.
    @param limits (dict | None): the bounds to change.
    @param options (dict): languages, patterns and available, each optional.
    @return (Walk): the walk.
    """
    for path, content in files.items():
        (root / path).parent.mkdir(parents=True, exist_ok=True)
        (root / path).write_bytes(content if isinstance(content, bytes) else content.encode())
    real, prefixes = check_roots([str(root)])
    return walk(
        real,
        prefixes,
        languages=options.get("languages"),
        patterns=options.get("patterns", []),
        limits=check_limits(limits),
        available=options.get("available", lambda language: True),
    )


@pytest.mark.skipif(not hasattr(os, "geteuid") or os.geteuid() == 0, reason="permissions do not bind root")
def test_unreadable_files_and_directories_are_reported(tmp_path):
    scan(tmp_path, {"a.py": "", "locked.py": "", "shut/c.py": ""})
    (tmp_path / "locked.py").chmod(0)
    (tmp_path / "shut").chmod(0)
    try:
        out = scan(tmp_path, {})
    finally:
        (tmp_path / "locked.py").chmod(0o644)
        (tmp_path / "shut").chmod(0o755)
    assert [f.path for f in out.files] == ["a.py"]
    assert [(s.path, s.reason) for s in out.skipped] == [("locked.py", "unreadable")]
    assert [(n.path, n.code) for n in out.notices] == [("shut", "unreadable_directory")]


def test_limits_raise_and_reject_bad_values(tmp_path):
    files = {f"m{i}.py": "x = 1\n" for i in range(4)}
    assert len(scan(tmp_path, files, {"files": 4, "entries": 4, "total_bytes": 24}).files) == 4
    for limits, message in (
        ({"files": 3}, "code index exceeds 3 source files; index a narrower folder"),
        ({"entries": 3}, "code index exceeds 3 directory entries"),
        ({"total_bytes": 23}, "code index exceeds 23 bytes of source"),
        ({"files": True}, "limits.files must be an integer, got boolean"),
    ):
        with pytest.raises(ValidationError, match=message):
            scan(tmp_path, {}, limits)
    assert check_limits(None) == CodeLimits() and check_limits({"files": 3.0}) == CodeLimits(files=3)
    assert check_limits(CodeLimits(entries=9)) == CodeLimits(entries=9)


def test_roots_are_checked_and_prefixed(tmp_path):
    one, two, twin = tmp_path / "one", tmp_path / "x" / "two", tmp_path / "y" / "one"
    for path in (one / "a.py", two / "b.py", twin / "c.py"):
        path.parent.mkdir(parents=True)
        path.write_text("", "utf-8")
    real, prefixes = check_roots([str(one), str(two)])
    assert real == [os.path.realpath(one), os.path.realpath(two)] and prefixes == ["one/", "two/"]
    out = walk(real, prefixes, languages=None, patterns=[], limits=CodeLimits(), available=lambda language: True)
    assert [(f.root, f.source_id) for f in out.files] == [(0, "one/a.py"), (1, "two/b.py")]
    assert check_roots([str(one)])[1] == [""]
    (tmp_path / "ln").symlink_to(one, target_is_directory=True)
    for roots, message in (
        ([], "between 1 and 8 root directories, got 0"),
        ([str(one)] * (MAX_ROOTS + 1), "between 1 and 8 root directories, got 9"),
        ([""], "each code root must be a non-empty path"),
        ([str(tmp_path / "missing")], "does not exist"),
        ([str(one / "a.py")], "must be a directory, not a file or a symbolic link"),
        ([str(tmp_path / "ln")], "must be a directory, not a file or a symbolic link"),
        ([str(one), str(one)], "code roots must not overlap"),
        ([str(tmp_path), str(one)], "code roots must not overlap"),
        ([str(one), str(twin)], "code roots must have different directory names"),
    ):
        with pytest.raises(ValidationError, match=message):
            check_roots(roots)


def test_a_nested_go_mod_or_cargo_toml_the_walk_cannot_use_gives_a_notice(tmp_path):
    files = {"go.mod": "", "go/go.mod": "", "rust/Cargo.toml": "", "web/package.json": "", "main.py": ""}
    out = scan(tmp_path, files)
    assert [(n.path, n.code) for n in out.notices] == [
        ("go/go.mod", "nested_project_file"),
        ("rust/Cargo.toml", "nested_project_file"),
    ]
    assert out.notices[0].message == (
        "go.mod cannot be read, is over 262144 bytes, or names no package, so imports through it are not resolved"
    )
    assert [n.path for n in scan(tmp_path, {}, languages=["rust"]).notices] == ["rust/Cargo.toml"]
    used = {"go/go.mod": "module example.com/go\n", "rust/Cargo.toml": '[package]\nname = "rust"\n'}
    assert scan(tmp_path, {**used, "all/Cargo.toml": "[workspace]\n"}).notices == []
    (tmp_path / "web" / "package.json").write_text(" " * 262_145)
    assert [n.path for n in scan(tmp_path, {}).notices] == ["web/package.json"]
    (tmp_path / "web" / "package.json").write_text("")
    assert scan(tmp_path, {}, languages=["python"]).notices == []


def test_selecting_typescript_also_selects_tsx_files(tmp_path):
    out = scan(tmp_path, {"a.ts": "", "b.tsx": "", "c.js": ""}, languages={"typescript"})
    assert [f.path for f in out.files] == ["a.ts", "b.tsx"]
    assert [(s.path, s.reason) for s in out.skipped] == [("c.js", "not_selected")]
    assert [f.path for f in scan(tmp_path, {}, languages={"tsx"}).files] == ["b.tsx"]


def test_a_not_rule_keeps_a_source_folder_named_like_a_build_folder(tmp_path):
    files = {"build/out.py": "", "src/build/a.py": "", "src/release/b.py": "", "web/node_modules/c.py": ""}
    out = scan(tmp_path, files)
    assert [f.path for f in out.files] == [] and out.ignored == 4
    (tmp_path / ".selfgraphignore").write_text("!src/build/\n")
    assert [f.path for f in scan(tmp_path, {}).files] == ["src/build/a.py"]
    out = scan(tmp_path, {}, patterns=["!release/", "!node_modules/"])
    assert [f.path for f in out.files] == ["src/build/a.py", "src/release/b.py", "web/node_modules/c.py"]


def test_the_watch_poll_sees_edits_in_a_folder_a_not_rule_keeps(tmp_path):
    scan(
        tmp_path,
        {"build/out.py": "", "src/build/a.py": "x = 1\n", "vendor/v.py": "", ".selfgraphignore": "!src/build/\n"},
    )
    before = _code_stamps([str(tmp_path)], ["!vendor/"])
    assert sorted(Path(p).relative_to(tmp_path).as_posix() for p in before) == [
        ".selfgraphignore",
        "src/build/a.py",
        "vendor/v.py",
    ]
    (tmp_path / "src" / "build" / "a.py").write_text("x = 22\n")
    assert _code_stamps([str(tmp_path)], ["!vendor/"]) != before


def junction(monkeypatch, path):
    """Make lstat and scandir report a directory the way Windows reports an NTFS junction.

    @param monkeypatch (pytest.MonkeyPatch): the patcher.
    @param path (Path): the directory to report as a junction.
    """
    tag, real_lstat, real_scandir = 0xA0000003, os.lstat, os.scandir

    def lstat(target, *args, **kwargs):
        info = real_lstat(target, *args, **kwargs)
        return SimpleNamespace(st_mode=info.st_mode, st_reparse_tag=tag) if str(target) == str(path) else info

    class Entry:
        def __init__(self, entry):
            self.name, self.path = entry.name, entry.path

        def is_dir(self, follow_symlinks=True):
            return True

        def is_file(self, follow_symlinks=True):
            return False

        def stat(self, follow_symlinks=True):
            return lstat(self.path)

    @contextmanager
    def scandir(target):
        with real_scandir(target) as listing:
            yield [Entry(entry) if entry.path == str(path) else entry for entry in listing]

    monkeypatch.setattr(stat, "IO_REPARSE_TAG_MOUNT_POINT", tag, raising=False)
    monkeypatch.setattr(os, "lstat", lstat)
    monkeypatch.setattr(os, "scandir", scandir)


def test_a_windows_junction_is_skipped_like_a_symbolic_link(tmp_path, monkeypatch):
    scan(tmp_path, {"app.py": "def main():\n    return 0\n", "junc/outside_mod.py": "def helper():\n    return 1\n"})
    junction(monkeypatch, tmp_path / "junc")
    out = scan(tmp_path, {})
    assert ([f.path for f in out.files], out.ignored) == (["app.py"], 1)
    with pytest.raises(ValidationError, match="must be a directory, not a file or a symbolic link"):
        check_roots([str(tmp_path / "junc")])
    assert [Path(p).name for p in _code_stamps([str(tmp_path)], [])] == ["app.py"]
    folder = scan_folder(tmp_path, [sync_glob("**/*.py")])
    assert (sorted(folder.found), sorted(folder.kept)) == (["app.py"], ["junc"])


def test_watch_rejects_a_junction_root_before_scanning_it(tmp_path, monkeypatch):
    root = tmp_path / "junction"
    root.mkdir()
    junction(monkeypatch, root)
    monkeypatch.setattr(os, "scandir", lambda path: pytest.fail(f"unexpected scan of {path}"))
    with pytest.raises(ValidationError, match="must be a directory, not a file or a symbolic link"):
        _code_stamps([str(root)], [])


def test_a_file_is_read_with_lf_line_endings_and_no_bom(tmp_path):
    out = scan(tmp_path, {"a.py": b"\xef\xbb\xbfx = 1\r\ny = 2\rz = 3\n"})
    assert [f.text for f in out.files] == ["x = 1\ny = 2\nz = 3\n"]


def _repo(tmp_path, monkeypatch):
    """Build a repository whose ignore rules above apps/web exclude most of its files.

    @param tmp_path (Path): the test folder.
    @param monkeypatch: the pytest monkeypatch fixture, for HOME and XDG_CONFIG_HOME.
    @return (tuple[Path, Path]): the repository root and the apps/web subfolder.
    """
    home = tmp_path / "home"
    (home / "xdg").mkdir(parents=True)
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    monkeypatch.setenv("XDG_CONFIG_HOME", str(home / "xdg"))
    (home / ".gitconfig").write_text("[core]\n\texcludesFile = ~/global-ignore\n", encoding="utf-8")
    (home / "global-ignore").write_text("*.draft.py\n", encoding="utf-8")
    repo = tmp_path / "repo"
    (repo / ".git" / "info").mkdir(parents=True)
    (repo / ".git" / "info" / "exclude").write_text("local_only.py\n", encoding="utf-8")
    (repo / ".gitignore").write_text("*.gen.py\ngenerated/\napps/web/anchored.py\n", encoding="utf-8")
    (repo / ".selfgraphignore").write_text("secret.py\n", encoding="utf-8")
    sub = repo / "apps" / "web"
    (repo / "apps" / ".gitignore").parent.mkdir(parents=True, exist_ok=True)
    (repo / "apps" / ".gitignore").write_text("mid.py\n", encoding="utf-8")
    scan(
        sub,
        {
            "main.py": "",
            "keep.py": "",
            "app.gen.py": "",
            "generated/g.py": "",
            "local_only.py": "",
            "secret.py": "",
            "mid.py": "",
            "anchored.py": "",
            "x.draft.py": "",
        },
    )
    return repo, sub


def test_a_subfolder_root_applies_the_ignore_rules_above_it(tmp_path, monkeypatch):
    repo, sub = _repo(tmp_path, monkeypatch)
    out = scan(sub, {})
    assert [f.path for f in out.files] == ["keep.py", "main.py"]
    assert out.ignored == 7 and out.notices == []
    out = scan(repo, {})
    assert [f.path for f in out.files] == ["apps/web/keep.py", "apps/web/main.py"]
    out = scan(sub, {}, patterns=["/keep.py"])
    assert [f.path for f in out.files] == ["main.py"]
    stamps = _code_stamps([str(sub)], [])
    stamped = sorted(Path(p).relative_to(sub).as_posix() for p in stamps if Path(p).is_relative_to(sub))
    assert "generated/g.py" not in stamped and "main.py" in stamped


def test_a_root_an_ignore_rule_above_it_excludes_indexes_nothing(tmp_path, monkeypatch):
    repo, sub = _repo(tmp_path, monkeypatch)
    (repo / ".gitignore").write_text("/apps/\n", encoding="utf-8")
    out = scan(sub, {})
    assert out.files == [] and out.ignored == 1
    assert [(n.path, n.code) for n in out.notices] == [("", "ignored_root")]
    stamps = _code_stamps([str(sub)], [])
    assert not [p for p in stamps if Path(p).is_relative_to(sub)]
    assert os.path.realpath(repo / ".gitignore") in stamps


def test_the_watch_poll_sees_ignore_rule_edits_above_the_root(tmp_path, monkeypatch):
    repo, sub = _repo(tmp_path, monkeypatch)
    home = tmp_path / "home"
    seen = _code_stamps([str(sub)], [])
    edits = [
        lambda: (repo / ".gitignore").write_text("*.gen.py\ngenerated/\napps/web/main.py\n", encoding="utf-8"),
        lambda: (repo / "apps" / ".selfgraphignore").write_text("keep.py\n", encoding="utf-8"),
        lambda: (repo / "apps" / ".selfgraphignore").unlink(),
        lambda: (repo / ".git" / "info" / "exclude").write_text("local_only.py\nmain.py\n", encoding="utf-8"),
        lambda: (home / "global-ignore").write_text("*.draft.py\nkeep.py\n", encoding="utf-8"),
        lambda: (repo / ".selfgraphignore").unlink(),
        lambda: (home / ".gitconfig").write_text("[core]\n\texcludesFile = ~/other-ignore\n", encoding="utf-8"),
    ]
    for edit in edits:
        edit()
        found = _code_stamps([str(sub)], [])
        assert found != seen
        seen = found


@pytest.mark.skipif(not hasattr(os, "geteuid") or os.geteuid() == 0, reason="permissions do not bind root")
def test_a_git_link_into_an_unreadable_folder_is_reported_not_raised(tmp_path, monkeypatch):
    repo, sub = _repo(tmp_path, monkeypatch)
    (tmp_path / "shut").mkdir()
    (repo / ".git").rename(tmp_path / "shut" / "git")
    (repo / ".git").symlink_to(tmp_path / "shut" / "git")
    (tmp_path / "shut").chmod(0)
    try:
        out = scan(sub, {})
    finally:
        (tmp_path / "shut").chmod(0o755)
    assert [f.path for f in out.files] == ["keep.py", "local_only.py", "main.py"]
    unread = ("the .git file", "the .git/commondir file", "the .git/config file", ".git/info/exclude")
    assert [(n.path, n.code, n.message) for n in out.notices] == [
        ("", "unreadable_ignore_file", f"{name} cannot be read; its rules are not applied") for name in unread
    ]


@pytest.mark.skipif(not hasattr(os, "mkfifo"), reason="the platform has no named pipes")
def test_a_named_pipe_in_place_of_an_ignore_file_is_reported_not_waited_on(tmp_path, monkeypatch):
    repo, sub = _repo(tmp_path, monkeypatch)
    (repo / ".git" / "info" / "exclude").unlink()
    os.mkfifo(repo / ".git" / "info" / "exclude")
    os.mkfifo(sub / ".gitignore")
    walks = []
    worker = threading.Thread(target=lambda: walks.append(scan(sub, {})), daemon=True)
    worker.start()
    worker.join(20)
    assert walks, "the walk waits for a writer on the pipe"
    assert [f.path for f in walks[0].files] == ["keep.py", "local_only.py", "main.py"]
    assert [(n.path, n.code, n.message) for n in walks[0].notices] == [
        ("", "unreadable_ignore_file", ".git/info/exclude cannot be read; its rules are not applied"),
        (".gitignore", "unreadable_ignore_file", "the ignore file cannot be read; its rules are not applied"),
    ]


def test_a_readable_exclude_file_still_applies_when_the_other_cannot_be_read(tmp_path, monkeypatch):
    repo, sub = _repo(tmp_path, monkeypatch)
    home = tmp_path / "home"
    (repo / ".git" / "info" / "exclude").write_text("#" * 70_000 + "\n", encoding="utf-8")
    out = scan(sub, {})
    assert [f.path for f in out.files] == ["keep.py", "local_only.py", "main.py"]
    assert [(n.path, n.code, n.message) for n in out.notices] == [
        ("", "unreadable_ignore_file", ".git/info/exclude cannot be read; its rules are not applied")
    ]
    (repo / ".git" / "info" / "exclude").write_text("local_only.py\n", encoding="utf-8")
    (home / "global-ignore").write_text("#" * 70_000 + "\n", encoding="utf-8")
    out = scan(sub, {})
    assert [f.path for f in out.files] == ["keep.py", "main.py", "x.draft.py"]
    assert [(n.path, n.code, n.message) for n in out.notices] == [
        ("", "unreadable_ignore_file", "the global excludes file cannot be read; its rules are not applied")
    ]
