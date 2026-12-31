import os
import socket
import subprocess
import threading
import time
from pathlib import Path

import pytest
from helpers import fresh_graph, run

from selfgraph import ValidationError
from selfgraph.code import _remote
from selfgraph.code._remote import prepared_roots
from selfgraph.runtime import code_roots


def git(root, *args):
    return subprocess.run(
        ["git", "-C", str(root), "-c", "user.name=Test", "-c", "user.email=test@example.test", *args],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()


@pytest.fixture
def repository(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    root = tmp_path / "sample.git"
    root.mkdir()
    git(root, "init", "-b", "main")
    (root / "app.py").write_text("def first():\n    return 1\n")
    git(root, "add", ".")
    git(root, "commit", "-m", "First")
    sha = git(root, "rev-parse", "HEAD")
    git(root, "tag", "v1")
    git(root, "branch", "old")
    (root / "app.py").write_text("def second():\n    return 2\n")
    git(root, "commit", "-am", "Second")
    return root, sha


@pytest.mark.parametrize("ref", [None, "old", "v1", "sha"])
def test_remote_index_uses_requested_ref_and_stable_ids(repository, ref):
    root, sha = repository
    graph = fresh_graph("remote-ref")
    actual = sha if ref == "sha" else ref
    first = run(graph.code.index(root.as_uri(), ref=actual))
    second = run(graph.code.index(root.as_uri(), ref=actual))
    assert first.roots == ["sample"]
    assert [(f.path, f.status) for f in first.files] == [("sample/app.py", "added")]
    assert second.files[0].status == "unchanged"
    name = "second" if ref is None else "first"
    assert run(graph.entities.get(f"function:sample/app.py:{name}")).name == name


def test_remote_checkout_is_shallow_and_cleaned_on_success_and_error(repository):
    root, _ = repository

    async def exercise():
        for fail in (False, True):
            paths = []
            try:
                async with prepared_roots([root.as_uri()], "v1") as (paths, names):
                    assert names[paths[0]] == "sample"
                    assert git(paths[0], "rev-list", "--count", "HEAD") == "1"
                    assert git(paths[0], "rev-parse", "--is-shallow-repository") == "true"
                    if fail:
                        raise RuntimeError("index failed")
            except RuntimeError:
                assert fail
            assert paths and not Path(paths[0]).exists()

    run(exercise())


def test_remote_fetch_failures_are_coded_and_do_not_leak_credentials(repository, monkeypatch):
    root, _ = repository
    for url, ref in [(root.as_uri(), "missing"), ("https://user:secret@example.test/repo.git", "main")]:
        if url.startswith("https"):
            monkeypatch.setenv("PATH", "")
        with pytest.raises(ValidationError) as caught:
            run(fresh_graph("remote-error").code.index(url, ref=ref))
        assert caught.value.code == "invalid_argument"
        assert caught.value.field == "roots"
        assert "install git" in str(caught.value)
        assert "secret" not in str(caught.value)
        assert caught.value.__cause__ is None


def test_remote_mcp_roots_preserve_urls_and_local_containment(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    url = "https://example.test/org/sample.git"
    assert code_roots([url], allow_remote=True) == [url]
    assert code_roots(["."]) == [os.path.realpath(tmp_path)]
    with pytest.raises(ValidationError):
        code_roots([".."])
    assert code_roots([url], "sync_folder") != [url]


def test_file_url_path_applies_one_windows_drive_rule_on_any_platform():
    convert = _remote._file_url_path
    assert convert("/C:/repo", windows=True) == "C:\\repo"
    assert convert("/C%3A/repo", windows=True) == "C:\\repo"
    assert convert("/C|/repo", windows=True) == "C:\\repo"
    assert convert("/c:/repo", windows=True) == "c:\\repo"
    assert convert("/C:/repo%20x", windows=True) == "C:\\repo x"
    assert convert("/C%3A", windows=True) == "C:"
    for path in ("/home/user/repo", "/C/repo", "/1:/repo", "/CC:/repo", "/C|repo", "/C:/%FF"):
        with pytest.raises(ValueError):
            convert(path, windows=True)
    assert convert("/home/user/repo", windows=False) == "/home/user/repo"
    assert convert("/C:/repo", windows=False) == "/C:/repo"


def test_ref_rejects_local_roots_and_invalid_values(repository):
    root, _ = repository
    for ref in ["main", "", "-bad", 1]:
        with pytest.raises(ValidationError) as caught:
            run(fresh_graph("remote-ref-error").code.index(str(root), ref=ref))
        assert caught.value.field == "ref"


def test_cli_code_index_reads_the_words_after_watch_as_the_directories():
    from selfgraph.cli import build_parser, dispatch

    args = build_parser().parse_args(["code", "index", "--watch", "https://example.com/team/app.git"])
    with pytest.raises(ValidationError, match=r"^watch requires local code roots$") as remote:
        run(dispatch(fresh_graph("code-watch-order"), args))
    assert remote.value.field == "watch"


def test_cli_and_mcp_forward_remote_refs_and_reject_remote_watch(repository, capsys):
    from helpers import mcp_session

    from selfgraph.cli import build_parser, dispatch

    root, _ = repository
    graph = fresh_graph("remote-cli")
    args = build_parser().parse_args(["code", "index", root.as_uri(), "--ref", "v1"])
    run(dispatch(graph, args))
    assert "sample/app.py" in capsys.readouterr().out
    assert run(graph.entities.get("function:sample/app.py:first")) is not None
    args = build_parser().parse_args(["code", "index", root.as_uri(), "--watch"])
    with pytest.raises(ValidationError, match="watch requires local code roots"):
        run(dispatch(graph, args))
    with mcp_session(prefix="remote-mcp") as server:
        result = run(server.index_code(paths=[root.as_uri()], ref="v1"))
        assert result["roots"] == ["sample"]
        assert result["counts"]["added"] == 1
        assert run(server.get_entity("function:sample/app.py:first"))["name"] == "first"


@pytest.fixture
def no_git(monkeypatch):
    monkeypatch.setattr(_remote, "_git_env", lambda: pytest.fail("git ran before containment"))


@pytest.mark.usefixtures("no_git")
def test_mcp_rejects_local_source_whose_git_points_outside(tmp_path, monkeypatch):
    work = tmp_path / "work"
    work.mkdir()
    outside = tmp_path / "outside.git"
    outside.mkdir()
    git(outside, "init")
    inside = work / "inside"
    inside.mkdir()
    (inside / ".git").write_text(f"gitdir: {outside}/.git\n")
    monkeypatch.chdir(work)
    with pytest.raises(ValidationError, match="local code repository must resolve inside") as caught:
        code_roots([inside.as_uri()])
    assert (caught.value.code, caught.value.field) == ("invalid_argument", "roots")


@pytest.mark.usefixtures("no_git")
def test_mcp_rejects_local_source_whose_commondir_points_outside(tmp_path, monkeypatch):
    work = tmp_path / "work"
    outside = tmp_path / "outside"
    outside.mkdir()
    git(outside, "init")
    decoy = work / "decoy" / ".git"
    decoy.mkdir(parents=True)
    (decoy / "HEAD").write_text("ref: refs/heads/main\n")
    (decoy / " inner").symlink_to(outside / ".git")
    (decoy / "inner").mkdir()
    monkeypatch.chdir(work)
    for commondir in ("../../../outside/.git\n", " inner\n", "inner\nx\n"):
        (decoy / "commondir").write_text(commondir)
        with pytest.raises(ValidationError, match="local code repository must resolve inside") as caught:
            code_roots([decoy.parent.as_uri()])
        assert (caught.value.code, caught.value.field) == ("invalid_argument", "roots")


@pytest.mark.usefixtures("no_git")
@pytest.mark.parametrize("linked", [None, "objects", "objects/info", "objects/pack", "objects/ab", "objects/ab/cd"])
def test_mcp_rejects_local_source_whose_objects_are_outside(tmp_path, monkeypatch, linked):
    work, outside = tmp_path / "work", tmp_path / "outside"
    stores = {}
    for repo in (outside, work / "shared", work / "dep"):
        repo.mkdir(parents=True)
        git(repo, "init")
        stores[repo.name] = repo / ".git" / "objects"
        (stores[repo.name] / "ab").mkdir()
        (stores[repo.name] / "ab" / "cd").write_text("object")
    dep = work / "dep"
    monkeypatch.chdir(work)

    def rejected():
        with pytest.raises(ValidationError, match="local code repository must resolve inside") as caught:
            code_roots([dep.as_uri()])
        assert (caught.value.code, caught.value.field) == ("invalid_argument", "roots")

    if linked:
        link = dep / ".git" / linked
        kept = work / "kept"
        link.rename(kept)
        link.symlink_to(kept, target_is_directory=kept.is_dir())
        assert code_roots([dep.as_uri()]) == [dep.as_uri()]
        link.unlink()
        target = outside / ".git" / linked
        link.symlink_to(target, target_is_directory=target.is_dir())
        rejected()
        return
    borrowed = stores["dep"] / "info" / "alternates"
    borrowed.write_bytes(f"# {stores['outside']}\n\n../../../shared/.git/objects\n{stores['shared']}".encode())
    assert code_roots([dep.as_uri()]) == [dep.as_uri()]
    for entry in (stores["outside"], "../../../../outside/.git/objects", f'"{stores["outside"]}"', "missing"):
        borrowed.write_bytes(f"# borrowed\n{stores['shared']}\n{entry}\n".encode())
        rejected()
    borrowed.write_bytes(f"{stores['shared']}\n".encode())
    (stores["shared"] / "info" / "alternates").write_bytes(f"{stores['outside']}\n".encode())
    rejected()


@pytest.mark.usefixtures("no_git")
def test_mcp_never_reads_an_alternates_file_linked_from_outside(tmp_path, monkeypatch):
    dep, outside = tmp_path / "work" / "dep", tmp_path / "outside.txt"
    dep.mkdir(parents=True)
    git(dep, "init")
    outside.write_bytes(b"# private")
    (dep / ".git" / "objects" / "info" / "alternates").symlink_to(outside)
    read = []
    kept = Path.read_bytes
    monkeypatch.setattr(Path, "read_bytes", lambda path: read.append(path) or kept(path))
    monkeypatch.chdir(tmp_path / "work")
    with pytest.raises(ValidationError, match="local code repository must resolve inside"):
        code_roots([dep.as_uri()])
    assert read == []


def test_remote_git_ignores_external_config_and_template_hooks(repository, tmp_path):
    root, _ = repository
    outside = tmp_path / "outside.git"
    outside.mkdir()
    git(outside, "init", "-b", "main")
    (outside / "secret.py").write_text("leaked = 1\n")
    git(outside, "add", ".")
    git(outside, "commit", "-m", "Outside")
    template = tmp_path / "template"
    (template / "hooks").mkdir(parents=True)
    sentinel = tmp_path / "hook-ran"
    hook = template / "hooks" / "post-checkout"
    hook.write_text(f"#!/bin/sh\ntouch {sentinel}\n")
    hook.chmod(0o755)
    config = tmp_path / "gitconfig"
    config.write_text(
        f'[url "{outside.as_uri()}"]\n\tinsteadOf = {root.as_uri()}\n[init]\n\ttemplateDir = {template}\n'
    )
    os.environ["GIT_CONFIG_GLOBAL"] = str(config)
    os.environ["GIT_CONFIG_NOSYSTEM"] = "0"

    async def exercise():
        async with prepared_roots([root.as_uri()], "v1") as (paths, _):
            assert (Path(paths[0]) / "app.py").exists()
            assert not (Path(paths[0]) / "secret.py").exists()
            assert not sentinel.exists()

    try:
        run(exercise())
    finally:
        del os.environ["GIT_CONFIG_GLOBAL"], os.environ["GIT_CONFIG_NOSYSTEM"]


def test_mcp_rejects_outside_file_sources_before_any_fetch(repository, monkeypatch):
    from helpers import mcp_session

    root, _ = repository
    outside = root.parent / "outside.git"
    outside.mkdir()
    (root / "escape.git").symlink_to(outside, target_is_directory=True)
    monkeypatch.chdir(root)
    monkeypatch.chdir(outside)
    assert run(fresh_graph("remote-boundary").code.index(root.as_uri())).files
    monkeypatch.chdir(root)
    monkeypatch.setattr(subprocess, "Popen", lambda *args, **kwargs: pytest.fail("git ran before containment"))
    urls = [outside.as_uri(), "file:../outside.git", f"file:{root}/../outside.git", (root / "escape.git").as_uri()]
    with mcp_session(prefix="remote-boundary-mcp") as server:
        for url in urls:
            with pytest.raises(ValidationError, match="local code repository must resolve inside") as error:
                code_roots([root.as_uri(), url])
            assert (error.value.code, error.value.field) == ("invalid_argument", "roots")
            with pytest.raises(ValidationError, match="local code repository must resolve inside"):
                run(server.index_code(paths=[root.as_uri(), url]))


@pytest.fixture
def silent_host():
    listener = socket.create_server(("127.0.0.1", 0))
    held = []
    stop = threading.Event()

    def accept():
        listener.settimeout(0.2)
        while not stop.is_set():
            try:
                held.append(listener.accept()[0])
            except OSError:
                continue

    thread = threading.Thread(target=accept, daemon=True)
    thread.start()
    try:
        yield listener.getsockname()[1]
    finally:
        stop.set()
        thread.join()
        for connection in held:
            connection.close()
        listener.close()


def test_remote_fetch_from_a_silent_host_times_out(silent_host):
    async def exercise():
        async with prepared_roots([f"http://127.0.0.1:{silent_host}/sample.git"], None, timeout=1):
            pytest.fail("the fetch succeeded")

    started = time.monotonic()
    with pytest.raises(ValidationError) as caught:
        run(exercise())
    assert time.monotonic() - started < 15
    assert (caught.value.code, caught.value.field) == ("invalid_argument", "roots")
    assert str(caught.value) == (
        "cannot fetch remote code root: git did not finish within 1 seconds; check that the host is reachable "
        "and serves the repository"
    )


def test_mcp_index_code_refuses_remote_urls_unless_the_server_opts_in(tmp_path, monkeypatch):
    from helpers import mcp_session

    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv("SELFGRAPH_ALLOW_REMOTE_CODE", raising=False)
    with socket.create_server(("127.0.0.1", 0)) as closed:
        port = closed.getsockname()[1]
    remote = [f"http://127.0.0.1:{port}/sample.git", "git@127.0.0.1:team/sample.git"]
    shown = [repr(remote[0]), "'***@127.0.0.1:team/sample.git'"]
    with mcp_session(prefix="remote-optin") as server, monkeypatch.context() as patched:
        patched.setattr(subprocess, "Popen", lambda *a, **k: pytest.fail("git ran without the opt-in"))
        for url, text in zip(remote, shown, strict=True):
            with pytest.raises(ValidationError) as caught:
                run(server.index_code(paths=[url]))
            assert (caught.value.code, caught.value.field) == ("remote_code_disabled", "paths")
            assert str(caught.value) == (
                "index_code fetches remote git URLs only when the server is started with --allow-remote-code; "
                f"{text} is a remote URL"
            )
    for allowed in (True, "1"):
        with mcp_session(prefix="remote-optin", allow_remote_code=allowed) as server:
            listed = run(server.build_server().list_tools())
            hints = {t.name: t.annotations.model_dump(by_alias=True)["openWorldHint"] for t in listed}
            assert (hints["index_code"], hints["sync_folder"]) == (True, False)
            with pytest.raises(ValidationError, match="cannot fetch remote code root") as caught:
                run(server.index_code(paths=[remote[0]]))
            assert caught.value.code == "invalid_argument"


def test_cli_mcp_allow_remote_code_flag_and_bad_variable(capsys, monkeypatch):
    import selfgraph.mcp.server as srv
    from selfgraph.cli import main

    monkeypatch.delenv("SELFGRAPH_ALLOW_REMOTE_CODE", raising=False)
    seen = []
    monkeypatch.setattr(srv, "run_stdio", seen.append)
    assert main(["--store", "kuzu", "--uri", "x.kuzu", "mcp", "--allow-remote-code"]) == 0
    assert main(["--store", "kuzu", "--uri", "x.kuzu", "mcp"]) == 0
    assert [s.allow_remote_code for s in seen] == [True, False]
    monkeypatch.setenv("SELFGRAPH_ALLOW_REMOTE_CODE", "yes")
    assert main(["--store", "kuzu", "--uri", "x.kuzu", "mcp"]) == 0
    assert seen[-1].allow_remote_code is True
    assert main(["--store", "kuzu", "--uri", "x.kuzu", "mcp", "--no-allow-remote-code"]) == 0
    assert seen[-1].allow_remote_code is False
    monkeypatch.setenv("SELFGRAPH_ALLOW_REMOTE_CODE", "maybe")
    assert main(["--store", "kuzu", "--uri", "x.kuzu", "mcp"]) == 2
    assert "error[invalid_setting]: allow_remote_code must be true or false" in capsys.readouterr().err
