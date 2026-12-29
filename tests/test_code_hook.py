import os
import shlex
import stat
import subprocess
import sys
import time

import pytest

from selfgraph import _install
from selfgraph.cli import main
from selfgraph.runtime import SETTING_KEYS

HOOKS = ("post-commit", "post-merge", "post-checkout")
LOG = '>"$(git rev-parse --git-dir)/selfgraph-hook.log" 2>&1 &'
FRESH = 'selfgraph_log="$(git rev-parse --git-dir)/selfgraph-hook.log"; rm -f "$selfgraph_log" || :; '
DONE = ' && echo "exit 0" || echo "exit $?"'
START, END = "# >>> selfgraph code hook >>>\n", "# <<< selfgraph code hook <<<\n"


def line(run="selfgraph code index ."):
    top = git("rev-parse", "--show-toplevel").strip()
    guard = f'if [ "$(git rev-parse --show-toplevel)" = {shlex.quote(top)} ]; then '
    return f'{guard}{FRESH}( ({run}{DONE}) & ) </dev/null >"$selfgraph_log" 2>&1 || :; fi\n'


def block():
    return START + line() + END


def git(*argv):
    return subprocess.run(["git", *argv], check=True, capture_output=True, text=True).stdout


@pytest.fixture
def repo(tmp_path, monkeypatch):
    """Run in a new git repository with no global git config and no SELFGRAPH_* variables.

    @param tmp_path (Path): the test's temporary folder.
    @param monkeypatch (pytest.MonkeyPatch): restores the environment afterwards.
    @return (Path): the repository's working tree.
    """
    for key in [k for k in os.environ if k.startswith("GIT_")]:
        monkeypatch.delenv(key)
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")
    monkeypatch.setenv("GIT_CEILING_DIRECTORIES", str(tmp_path))
    monkeypatch.setenv("HOME", str(tmp_path))
    for key in SETTING_KEYS:
        monkeypatch.delenv(f"SELFGRAPH_{key.upper()}", raising=False)
    monkeypatch.setattr("selfgraph.cli.server_command", lambda bare=True: ("selfgraph", ["mcp"]))
    root = tmp_path / "repo"
    root.mkdir()
    monkeypatch.chdir(root)
    git("init", "-q")
    return root


def hook(capsys, *argv):
    code = main(["code", "hook", "install", *argv])
    out, err = capsys.readouterr()
    return code, out.splitlines(), err


def test_writes_three_hooks_that_index_in_the_background(capsys, repo):
    code, out, _ = hook(capsys)
    assert code == 0
    assert out == [f"{name}: wrote .git/hooks/{name}" for name in HOOKS]
    for name in HOOKS:
        path = repo / ".git/hooks" / name
        assert path.read_text() == "#!/bin/sh\n" + block()
        assert path.stat().st_mode & stat.S_IXUSR
    assert hook(capsys)[1] == [f"{name}: unchanged .git/hooks/{name}" for name in HOOKS]


def test_passes_flags_roots_and_folder_and_replaces_on_reinstall(capsys, repo):
    (repo / "app/src").mkdir(parents=True)
    os.chdir(repo / "app")
    code, out, _ = hook(capsys, "src", ".", "--store", "kuzu", "--uri", "code db.kuzu", "--namespace", "it's")
    assert code == 0
    assert out[0] == "post-commit: wrote ../.git/hooks/post-commit"
    run = "cd app && selfgraph --store kuzu --uri 'code db.kuzu' --namespace 'it'\"'\"'s' code index src ."
    assert (repo / ".git/hooks/post-merge").read_text() == "#!/bin/sh\n" + START + line(run) + END
    code, _, err = hook(capsys, "--namespace", "other", "--auth", "u:p")
    assert (code, "--auth holds a credential" in err) == (2, True)
    hook(capsys, "--store", "sqlite", "--namespace", "other", "--auth", "ignored", "--start-local")
    text = (repo / ".git/hooks/post-merge").read_text()
    assert text.count("selfgraph code hook >>>") == 1
    assert "(cd app && selfgraph --store sqlite --namespace other --start-local code index . &&" in text
    hook(capsys, "--store", "sqlite", "--no-start-local")
    assert (
        "(cd app && selfgraph --store sqlite --no-start-local code index . &&"
        in (repo / ".git/hooks/post-merge").read_text()
    )


def test_keeps_other_hook_lines_and_removes_only_its_own(capsys, repo):
    hooks = repo / ".git/hooks"
    (hooks / "post-commit").write_text("#!/bin/sh\necho mine")
    hook(capsys)
    assert (hooks / "post-commit").read_text() == "#!/bin/sh\necho mine\n" + block()
    code, out, _ = hook(capsys, "--remove")
    assert code == 0
    assert out == [
        "post-commit: removed the selfgraph lines from .git/hooks/post-commit",
        "post-merge: removed .git/hooks/post-merge",
        "post-checkout: removed .git/hooks/post-checkout",
    ]
    assert (hooks / "post-commit").read_text() == "#!/bin/sh\necho mine\n"
    assert not (hooks / "post-merge").exists()
    assert hook(capsys, "--remove")[1] == ["post-commit: unchanged .git/hooks/post-commit"]


def test_refuses_a_hook_whose_block_lost_its_end_marker(capsys, repo):
    hooks = repo / ".git/hooks"
    text = "#!/bin/sh\n# >>> selfgraph code hook >>>\nold\necho mine\n"
    (hooks / "post-merge").write_text(text)
    message = (
        "error[invalid_argument]: cannot update '.git/hooks/post-merge': line 2 has '# >>> selfgraph code hook >>>' "
        "with no matching '# <<< selfgraph code hook <<<'; add the missing marker or delete line 2, "
        "then run install again"
    )
    for flags in ((), ("--remove",)):
        code, out, err = hook(capsys, *flags)
        assert (code, out, err.splitlines()[0]) == (2, [], message)
        assert (hooks / "post-merge").read_text() == text and not (hooks / "post-commit").exists()


def test_honours_core_hooks_path(capsys, repo):
    git("config", "core.hooksPath", "githooks")
    assert hook(capsys)[1][0] == "post-commit: wrote githooks/post-commit"
    assert (repo / "githooks/post-checkout").read_text() == "#!/bin/sh\n" + block()
    assert not (repo / ".git/hooks/post-checkout").exists()


def test_shared_hooks_folder_keeps_a_line_per_repository(capsys, repo, tmp_path, monkeypatch):
    git("config", "--file", str(tmp_path / "gitconfig"), "core.hooksPath", str(tmp_path / "hooks"))
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(tmp_path / "gitconfig"))
    shared = tmp_path / "hooks/post-commit"
    shared.parent.mkdir()
    shared.write_text(f"#!/bin/sh\n{START}(selfgraph code index .) </dev/null {LOG}\n{END}")
    hook(capsys, "--namespace", "app")
    first = line("selfgraph --namespace app code index .")
    assert shared.read_text() == "#!/bin/sh\n" + START + first + END
    git("init", "-q", str(tmp_path / "it's other"))
    os.chdir(tmp_path / "it's other")
    assert hook(capsys, "--remove")[1][0] == f"post-commit: unchanged {shared.as_posix()}"
    hook(capsys, "--namespace", "other")
    second = line("selfgraph --namespace other code index .")
    assert shared.read_text() == "#!/bin/sh\n" + START + first + second + END
    os.chdir(repo)
    assert "unchanged" in hook(capsys, "--namespace", "app")[1][0]
    hook(capsys, "--remove")
    assert shared.read_text() == "#!/bin/sh\n" + START + second + END
    os.chdir(tmp_path / "it's other")
    hook(capsys, "--remove")
    assert not shared.exists()


@pytest.mark.skipif(sys.platform == "win32", reason="the fake CLI is a shell script")
def test_each_worktree_runs_only_its_own_line(capsys, repo, tmp_path, monkeypatch):
    fake, ran = tmp_path / "fake-selfgraph", tmp_path / "ran"
    fake.write_text(f'#!/bin/sh\nprintf "%s\\n" "$PWD $2" >> "{ran}"\n')
    fake.chmod(0o755)
    monkeypatch.setattr("selfgraph.cli.server_command", lambda bare=True: (str(fake), ["mcp"]))
    commit = ("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x")
    git(*commit)
    linked, bare = tmp_path / "linked", tmp_path / "bare"
    git("worktree", "add", "-q", str(linked))
    hook(capsys, "--namespace", "app")
    os.chdir(linked)
    hook(capsys, "--namespace", "linked")
    git("worktree", "add", "-q", str(bare))
    for tree in (bare, repo, linked):
        git("-C", str(tree), *commit)
    want = sorted(f"{os.path.realpath(tree)} {name}" for tree, name in ((repo, "app"), (linked, "linked")))
    deadline = time.monotonic() + 20
    while not (ran.exists() and ran.read_text().count("\n") >= 2) and time.monotonic() < deadline:
        time.sleep(0.05)
    time.sleep(0.5)
    assert sorted(ran.read_text().splitlines()) == want


@pytest.mark.parametrize(
    ("argv", "message", "field"),
    [
        (["--store", "neo4j", "--uri", "bolt://localhost:7687", "--auth", "u:p"], "--auth holds a credential", "auth"),
        (["--store", "neo4j", "--uri", "bolt://u:p@localhost:7687"], "--uri holds a credential", "uri"),
        (["missing"], "'missing' is not a directory", "directories"),
    ],
)
def test_refuses_credentials_and_missing_roots(capsys, repo, argv, message, field):
    code, out, err = hook(capsys, *argv)
    assert (code, out) == (2, [])
    assert message in err and f"field: {field}" in err
    assert not (repo / ".git/hooks/post-commit").exists()


def test_refuses_hooks_the_block_cannot_run_in_and_appends_to_sh_compatible_ones(capsys, repo):
    hooks = repo / ".git/hooks"
    for text, message in [
        ('#!/usr/bin/env python3\nprint("mine")\n', "runs with python3, not sh"),
        ("#!/usr/bin/env -S node --no-warnings\nconsole.log(1)\n", "runs with node, not sh"),
        ('#!/bin/sh\nexec npx lefthook run post-commit "$@"\n', "can stop at exec or exit"),
        ('#!/bin/sh\nif true; then\n  exec pre-commit "$@"\nfi\n', "can stop at exec or exit"),
        ("#!/bin/bash\necho mine\nexit 0\n\n# done\n", "can stop at exec or exit"),
    ]:
        (hooks / "post-merge").write_text(text)
        code, out, err = hook(capsys)
        assert (code, out) == (2, [])
        assert f"error[invalid_argument]: .git/hooks/post-merge {message}" in err
        assert (hooks / "post-merge").read_text() == text
        assert not (hooks / "post-commit").exists()
    text = "#!/usr/bin/env bash\nexec >&2\necho mine\n"
    (hooks / "post-merge").write_text(text)
    assert hook(capsys)[0] == 0
    assert (hooks / "post-merge").read_text() == text + block()


@pytest.mark.skipif(sys.platform == "win32", reason="symlinks need extra rights on Windows")
@pytest.mark.parametrize("dangling", [False, True])
def test_never_writes_through_a_symlinked_hook(capsys, repo, dangling):
    script = repo / "scripts/post-commit.sh"
    script.parent.mkdir()
    if not dangling:
        script.write_text("#!/bin/sh\necho team\n")
    (repo / ".git/hooks/post-commit").symlink_to(script)
    code, out, err = hook(capsys)
    assert (code, out) == (2, [])
    assert "error[invalid_argument]: .git/hooks/post-commit is a symlink" in err
    assert (script.read_text() if script.exists() else None) == (None if dangling else "#!/bin/sh\necho team\n")


def test_hook_and_install_say_when_code_and_notes_share_the_default_namespace(capsys, repo, monkeypatch):
    monkeypatch.setattr("selfgraph.cli.check_server_store", lambda *_: None)
    monkeypatch.setattr("selfgraph.cli.missing_server_packages", lambda stores: None)

    def notes(*argv):
        assert main(list(argv)) == 0
        return capsys.readouterr().err.count(f"note: {_install.SHARED_NAMESPACE}\n")

    install = ("--store", "sqlite", "install", "claude")
    assert notes(*install) == 0
    assert notes("code", "hook", "install") == 1
    assert notes(*install, "--dry-run") == 0
    assert notes(*install) == 1
    assert notes(*install, "--remove") == 0
    assert notes("--namespace", "notes", *install) == 0
    assert notes("-q", "code", "hook", "install") == 0
    assert notes("--namespace", "code", "code", "hook", "install") == 0
    assert notes(*install) == 0
    assert notes("code", "hook", "install", "--remove") == 0


def test_refuses_outside_a_git_repository(capsys, repo, tmp_path):
    os.chdir(tmp_path)
    code, _, err = hook(capsys)
    assert code == 2
    assert "error[invalid_argument]: the current folder is not in a git working tree" in err


@pytest.mark.skipif(sys.platform == "win32", reason="the fake CLI is a shell script")
def test_commit_runs_the_index_without_waiting_or_failing(capsys, repo, tmp_path, monkeypatch):
    fake, ran = tmp_path / "fake-selfgraph", tmp_path / "ran"
    fake.write_text(f'#!/bin/sh\necho index failed >&2\nprintf "%s\\n" "$PWD" "$@" > "{ran}"\nexit 1\n')
    fake.chmod(0o755)
    monkeypatch.setattr("selfgraph.cli.server_command", lambda bare=True: (str(fake), ["mcp"]))
    (repo / "lib").mkdir()
    os.chdir(repo / "lib")
    hook(capsys, "--namespace", "app")
    (repo / "lib/a.py").write_text("x = 1\n")
    git("add", "a.py")
    done = subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x"], check=False)
    assert done.returncode == 0
    deadline = time.monotonic() + 20
    while not (ran.exists() and ran.read_text().count("\n") == 6) and time.monotonic() < deadline:
        time.sleep(0.05)
    lines = ran.read_text().splitlines()
    assert os.path.realpath(lines[0]) == os.path.realpath(repo / "lib")
    assert lines[1:] == ["--namespace", "app", "code", "index", "."]
    log = repo / ".git/selfgraph-hook.log"
    while not (log.exists() and log.read_text()) and time.monotonic() < deadline:
        time.sleep(0.05)
    while not log.read_text().endswith("exit 1\n") and time.monotonic() < deadline:
        time.sleep(0.05)
    assert log.read_text() == "index failed\nexit 1\n"
    assert main(["code", "hook", "status"]) == 0
    assert capsys.readouterr().out.splitlines()[-1] == "last run: failed with exit 1, log ../.git/selfgraph-hook.log"


def test_hook_runs_this_install_and_the_store_set_in_the_environment(capsys, repo, tmp_path, monkeypatch):
    scripts = tmp_path / "scripts"
    scripts.mkdir()
    (scripts / "selfgraph").write_text("#!/bin/sh\n")
    (scripts / "selfgraph").chmod(0o755)
    monkeypatch.setenv("PATH", f"{scripts}{os.pathsep}{os.environ['PATH']}")
    monkeypatch.setattr("selfgraph._install.sysconfig.get_path", lambda name: str(scripts))
    monkeypatch.setattr("selfgraph.cli.server_command", _install.server_command)
    monkeypatch.setenv("SELFGRAPH_STORE", "sqlite")
    monkeypatch.setenv("SELFGRAPH_URI", "/data/code.sqlite")
    assert hook(capsys, "--namespace", "app")[0] == 0
    run = (repo / ".git/hooks/post-commit").read_text().splitlines()[2]
    flag = "-P" if sys.version_info >= (3, 11) else "-I"
    command = f"{sys.executable} {flag} -m selfgraph --store sqlite --uri /data/code.sqlite --namespace app"
    assert f"; ( ({command} code index .{DONE}) &" in run


def test_hook_leaves_a_credential_set_in_the_environment_to_git(capsys, repo, monkeypatch):
    monkeypatch.setenv("SELFGRAPH_STORE", "neo4j")
    monkeypatch.setenv("SELFGRAPH_URI", "bolt://neo4j:s3cret@127.0.0.1:7687")
    assert hook(capsys)[0] == 0
    assert f"; ( (selfgraph --store neo4j code index .{DONE}) &" in (repo / ".git/hooks/post-commit").read_text()


def test_status_shows_what_each_hook_runs_and_how_the_last_run_ended(capsys, repo):
    (repo / "app").mkdir()
    os.chdir(repo / "app")
    hook(capsys, "--namespace", "app")
    (repo / ".git/hooks/post-merge").unlink()
    assert main(["code", "hook", "status"]) == 0
    assert capsys.readouterr().out.splitlines() == [
        "post-commit: runs cd app && selfgraph --namespace app code index . from ../.git/hooks/post-commit",
        "post-merge: not set in ../.git/hooks/post-merge",
        "post-checkout: runs cd app && selfgraph --namespace app code index . from ../.git/hooks/post-checkout",
        "last run: none, log ../.git/selfgraph-hook.log",
    ]
    for text, state in (("indexed\nexit 0\n", "ok"), ("indexing\n", "still running or no exit status")):
        (repo / ".git/selfgraph-hook.log").write_text(text)
        main(["code", "hook", "status"])
        assert capsys.readouterr().out.splitlines()[-1].startswith(f"last run: {state}, log ")


def test_status_goes_on_past_a_damaged_hook_and_reads_a_line_an_earlier_version_wrote(capsys, repo):
    hook(capsys)
    old = line().replace(FRESH + "( (", "(").replace(DONE + ") & ) </dev/null", ") </dev/null")
    (repo / ".git/hooks/post-commit").write_text(f"#!/bin/sh\n{START}{old}{END}")
    (repo / ".git/hooks/post-merge").write_text(f"#!/bin/sh\n{START}")
    assert main(["code", "hook", "status"]) == 0
    first, second, third, _ = capsys.readouterr().out.splitlines()
    assert first == "post-commit: runs selfgraph code index . from .git/hooks/post-commit"
    assert second.startswith("post-merge: cannot update '.git/hooks/post-merge': line 2 has ")
    assert third == "post-checkout: runs selfgraph code index . from .git/hooks/post-checkout"
    assert main(["install", "claude", "--remove"]) == 0
    warned = capsys.readouterr().err.splitlines()[-1]
    assert warned.startswith("warning: .git/hooks/post-commit, .git/hooks/post-checkout still run code index")


@pytest.mark.skipif(sys.platform == "win32", reason="the fake CLI is a shell script")
def test_status_shows_the_newest_run_and_a_failure_under_errexit(capsys, repo, tmp_path, monkeypatch):
    fake, go, runs = tmp_path / "fake-selfgraph", tmp_path / "go", tmp_path / "runs"
    fake.write_text(
        f'#!/bin/sh\necho x >> "{runs}"\n[ "$(wc -l < "{runs}")" -gt 1 ] && exit 0\n'
        f'while [ ! -e "{go}" ]; do sleep 0.05; done\nexit 3\n'
    )
    fake.chmod(0o755)
    monkeypatch.setattr("selfgraph.cli.server_command", lambda bare=True: (str(fake), ["mcp"]))
    (repo / ".git/hooks/post-commit").write_text("#!/bin/sh\nset -e\n")
    hook(capsys)
    commit = ("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x")

    def last(state):
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            main(["code", "hook", "status"])
            shown = capsys.readouterr().out.splitlines()[-1]
            if shown.startswith(f"last run: {state}, log "):
                return True
            time.sleep(0.05)
        return False

    git(*commit)
    deadline = time.monotonic() + 20
    while not runs.exists() and time.monotonic() < deadline:
        time.sleep(0.05)
    git(*commit)
    assert last("ok")
    go.touch()
    time.sleep(0.5)
    assert last("ok")
    runs.unlink()
    git(*commit)
    assert last("failed with exit 3")


def test_install_remove_names_the_hooks_it_leaves(capsys, repo):
    assert main(["install", "claude", "--remove"]) == 0
    assert "code hook" not in capsys.readouterr().err
    hook(capsys)
    assert main(["install", "claude", "--remove"]) == 0
    assert capsys.readouterr().err.splitlines()[-1] == (
        "warning: .git/hooks/post-commit, .git/hooks/post-merge, .git/hooks/post-checkout still run code index in "
        "the background; remove them with selfgraph code hook install --remove"
    )
