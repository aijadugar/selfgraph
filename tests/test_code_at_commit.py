import os
import shutil
import subprocess
from contextlib import suppress
from datetime import timedelta

import pytest
from helpers import cli, fresh_graph, mcp_session, run
from test_code_change_impact import facts

from selfgraph import NotFoundError, ValidationError, _ops
from selfgraph.code._changes import git_diff
from selfgraph.code._languages import LANGUAGES
from selfgraph.code._model import CallSite, Declaration, FileModel, ResolvedEdge, Span

pytestmark = pytest.mark.skipif(shutil.which("git") is None, reason="needs git")

CALLED = "stats.py\ntotal 1 2\navg 5 6 total\n"
INLINED = "stats.py\ntotal 1 2\navg 5 6\n"
DIRTY = "stats.py\ntotal 1 2\navg 5 6\nmean 8 9 total\n"
TOTAL = "function:stats.py:total"


def git(repo, *args):
    """Run git in a repository as a fixed author.

    @param repo (Path): the work tree.
    @param args (str): the git arguments.
    @return (str): what git printed, stripped.
    """
    done = subprocess.run(
        ["git", "-c", "user.email=dev@example.com", "-c", "user.name=dev", "-C", str(repo), *args],
        check=True,
        capture_output=True,
        text=True,
    )
    return done.stdout.strip()


def commit(repo, files, message):
    """Write files into a repository and commit them.

    @param repo (Path): the work tree.
    @param files (dict[str, str]): each path's text.
    @param message (str): the commit message.
    @return (str): the new commit's SHA.
    """
    for path, text in files.items():
        (repo / path).parent.mkdir(parents=True, exist_ok=True)
        (repo / path).write_text(text, encoding="utf-8")
    git(repo, "add", ".")
    git(repo, "commit", "-qm", message)
    return git(repo, "rev-parse", "HEAD")


def history(tmp_path):
    """Build a repository that calls total, then inlines it, then changes only a file no index reads.

    @param tmp_path (Path): the directory to create it in.
    @return (tuple): the work tree and the three commit SHAs.
    """
    repo = tmp_path / "repo"
    repo.mkdir()
    git(repo, "init", "-q", "-b", "main")
    shas = [
        commit(repo, {"stats.py": CALLED}, "first"),
        commit(repo, {"stats.py": INLINED}, "inline total"),
        commit(repo, {"README": "notes\n"}, "notes"),
    ]
    return repo, shas


def stamped(g, text, sha, dirty=False):
    """Write stats.py as code index would from a work tree at a commit, then record the commit unless dirty.

    @param g (SelfGraph): the graph.
    @param text (str): the file description, as facts reads it.
    @param sha (str): the work tree's commit.
    @param dirty (bool): the file differs from the commit, so the run records no commit.
    """
    run(
        g.insert.text(
            text, source_id="stats.py", metadata={"language": "python"}, facts=facts(text), replace_source=True
        )
    )
    if not dirty:
        run(g.insert.text(text, source_id=f"git-commit:{sha}", metadata={"commit": sha}, facts={"entities": []}))


def callers(result):
    return [r.entity.id for r in result.reached]


def calls(retrieved):
    return sorted(
        (r["from_entity"], r["to_entity"]) for r in retrieved["subgraph"]["relations"] if r["type"] == "CALLS"
    )


def indexed(tmp_path):
    """Write the three-commit history into a graph: the first two commits indexed, then a dirty work tree.

    @param tmp_path (Path): the directory to build the repository in.
    @return (tuple): the graph, the work tree, and the three commit SHAs.
    """
    repo, shas = history(tmp_path)
    g = fresh_graph("at-commit")
    stamped(g, CALLED, shas[0])
    stamped(g, INLINED, shas[1])
    stamped(g, DIRTY, shas[1], dirty=True)
    return g, repo, shas


def test_at_commit_reads_a_run_stamped_ahead_of_this_clock(tmp_path, monkeypatch):
    g, repo, shas = indexed(tmp_path)
    monkeypatch.chdir(repo)
    ahead = _ops.now() - timedelta(hours=1)
    monkeypatch.setattr(_ops, "now", lambda: ahead)
    assert callers(run(g.code.impact(TOTAL, at_commit=shas[0]))) == ["function:stats.py:avg"]
    with pytest.raises(ValidationError, match="in the future"):
        run(g.neighbors(TOTAL, known_at="2999-01-01"))


def test_at_commit_reads_the_graph_as_indexed_at_that_commit_or_its_nearest_indexed_ancestor(tmp_path, monkeypatch):
    g, repo, shas = indexed(tmp_path)
    monkeypatch.chdir(repo)
    assert callers(run(g.code.impact(TOTAL))) == ["function:stats.py:mean"]
    assert callers(run(g.code.impact(TOTAL, at_commit=shas[0]))) == ["function:stats.py:avg"]
    assert callers(run(g.code.impact(TOTAL, at_commit=shas[0][:7].upper()))) == ["function:stats.py:avg"]
    assert callers(run(g.code.impact(TOTAL, at_commit=shas[1]))) == []
    assert callers(run(g.code.impact(TOTAL, at_commit=shas[2]))) == []
    first = run(g.code.change_impact({"stats.py": [[1, 2]]}, at_commit=shas[0]))
    assert callers(first) == ["function:stats.py:avg"]
    near = run(g.neighbors(TOTAL, direction="in", types=["CALLS"], at_commit=shas[0]))
    assert [n.entity.id for n in near.neighbors] == ["function:stats.py:avg"]
    found = run(g.retrieve(entity_ids=[TOTAL], at_commit=shas[0])).model_dump(mode="json")
    assert calls(found) == [("function:stats.py:avg", TOTAL)]
    assert calls(run(g.retrieve(entity_ids=[TOTAL], at_commit=shas[1])).model_dump(mode="json")) == []
    monkeypatch.chdir(tmp_path)
    with pytest.raises(NotFoundError, match=f"clean work tree at commit '{shas[2]}' or an ancestor") as e:
        run(g.code.impact(TOTAL, at_commit=shas[2]))
    assert e.value.code == "not_found"


def test_at_commit_combines_with_an_event_time_range(tmp_path, monkeypatch):
    g, repo, shas = indexed(tmp_path)
    monkeypatch.chdir(repo)
    walk = {"direction": "in", "types": ["CALLS"], "valid_from": "2000-01-01"}
    ranged = run(g.neighbors(TOTAL, **walk))
    assert [n.entity.id for n in ranged.neighbors] == ["function:stats.py:avg", "function:stats.py:mean"]
    near = run(g.neighbors(TOTAL, at_commit=shas[0], **walk))
    assert [n.entity.id for n in near.neighbors] == ["function:stats.py:avg"]
    found = run(g.retrieve(entity_ids=[TOTAL], at_commit=shas[0], valid_from="2000-01-01")).model_dump(mode="json")
    assert calls(found) == [("function:stats.py:avg", TOTAL)]
    with pytest.raises(ValidationError, match="pass as_of or a valid_from and valid_to range, not both") as caught:
        run(g.neighbors(TOTAL, at_commit=shas[0], as_of="2020", valid_from="2000-01-01"))
    assert caught.value.field == "as_of"


def test_at_commit_rejects_known_at_bad_and_ambiguous_shas_and_unknown_commits(tmp_path, monkeypatch):
    g, repo, _ = indexed(tmp_path)
    monkeypatch.chdir(repo)
    for sha in ("abcd1111" + "0" * 32, "abcd2222" + "0" * 32):
        run(g.insert.text("x", source_id=f"git-commit:{sha}", metadata={"commit": sha}, facts={"entities": []}))
    for kwargs, message in (
        ({"at_commit": "HEAD"}, "at_commit must be a commit SHA of 4 to 64 hex digits, got 'HEAD'"),
        ({"at_commit": "abc"}, "at_commit must be a commit SHA of 4 to 64 hex digits, got 'abc'"),
        ({"at_commit": "abcd", "known_at": "2020"}, "pass at_commit or known_at, not both"),
        ({"at_commit": "ABCD"}, "at_commit 'abcd' matches 2 indexed commits, abcd1111"),
    ):
        with pytest.raises(ValidationError, match=message) as caught:
            run(g.code.impact(TOTAL, **kwargs))
        assert caught.value.field == "at_commit"
    with pytest.raises(NotFoundError, match="no uncommitted changes, or run from inside the repository"):
        run(g.neighbors(TOTAL, at_commit="deadbeef"))


def test_at_commit_from_the_cli_and_mcp(capsys, tmp_path, monkeypatch):
    g, repo, shas = indexed(tmp_path)
    monkeypatch.chdir(repo)
    out = cli(g, ["code", "impact", TOTAL, "--at-commit", shas[2][:10]], capsys)
    assert out["reached"] == []
    out = cli(g, ["neighbors", TOTAL, "--direction", "in", "--type", "CALLS", "--at-commit", shas[0]], capsys)
    assert [n["entity"]["id"] for n in out["neighbors"]] == ["function:stats.py:avg"]
    out = cli(g, ["retrieve", "--entity", TOTAL, "--at-commit", shas[0]], capsys)
    assert calls(out) == [("function:stats.py:avg", TOTAL)]
    with mcp_session("at-commit-mcp") as srv:
        stamped(run(srv._graph_handle()), CALLED, shas[0])
        stamped(run(srv._graph_handle()), INLINED, shas[1])
        result = run(srv.code_impact(TOTAL, at_commit=shas[0]))
        assert [r["entity"]["id"] for r in result["reached"]] == ["function:stats.py:avg"]
        near = run(srv.neighbors(TOTAL, direction="in", types=["CALLS"], at_commit=shas[2]))
        assert near["neighbors"] == []
        found = run(srv.retrieve(entity_ids=[TOTAL], at_commit=shas[0], include_subgraph=True))
        assert calls(found) == [("function:stats.py:avg", TOTAL)]


def versions(g):
    """Read the metadata of every stored version of each source.

    @param g (SelfGraph): the graph.
    @return (dict[str, list[dict]]): the metadata of each source's versions, oldest first.
    """
    out: dict[str, list[dict]] = {}
    for version in run(g.diff(since="2000-01-01")).source_versions_added:
        out.setdefault(version.source_id, []).append(version.metadata)
    return out


def declared(source):
    """Parse each "def NAME CALLEE..." line of a file as a function calling the named functions.

    @param source (SourceFile): the file.
    @return (FileModel): its functions and their calls.
    """
    model = FileModel(source=source, lines=source.text.count("\n"))
    offset = 0
    for number, line in enumerate(source.text.splitlines(keepends=True), 1):
        words = line.split()
        if words[:1] == ["def"]:
            span = Span(start=offset, end=offset + len(line), line=number, column=0, end_line=number, end_column=0)
            for callee in words[2:]:
                model.calls.append(CallSite(callee=callee, caller=len(model.declarations), span=span, excerpt=line))
            model.declarations.append(Declaration("function", words[1], words[1], None, None, span, line, line))
        offset += len(line)
    return model


def linked(project):
    """Resolve each call to the function of that name in any file.

    @param project (ProjectModel): the parsed project, with ids assigned.
    @return (list[ResolvedEdge]): a CALLS edge per call whose callee some file declares.
    """
    named = {d.name: d.id for f in project.files for d in f.declarations}
    return [
        ResolvedEdge(f.source.source_id, f.declarations[c.caller].id, "CALLS", named[c.callee], c.span, c.excerpt, "")
        for f in project.files
        for c in f.calls
        if c.callee in named
    ]


@pytest.fixture
def parsed(monkeypatch):
    monkeypatch.setattr("selfgraph.code._index.available", lambda language: True)
    monkeypatch.setattr("selfgraph.code._index.parse_file", declared)
    monkeypatch.setattr("selfgraph.code._index.resolve", linked)


def repository(tmp_path):
    """Create an empty git repository.

    @param tmp_path (Path): the directory to create it in.
    @return (Path): the work tree.
    """
    repo = tmp_path / "repo"
    repo.mkdir()
    git(repo, "init", "-q", "-b", "main")
    return repo


def test_code_index_records_the_head_commit_only_when_the_indexed_files_match_it(tmp_path, monkeypatch, parsed):
    repo = repository(tmp_path)
    first = commit(repo, {"pkg/a.py": "a = 1\n", "pkg/b.py": "b = 1\n", "top.py": "t = 1\n"}, "first")
    git(repo, "tag", "v1")
    second = commit(repo, {"pkg/a.py": "a = 2\n"}, "second")
    (repo / "pkg/b.py").write_text("b = 2\n", encoding="utf-8")
    g = fresh_graph("code-stamp")
    run(g.code.index(str(repo / "pkg")))
    git(repo, "checkout", "--", "pkg/b.py")
    (repo / "pkg/new.py").write_text("n = 1\n", encoding="utf-8")
    run(g.code.index(str(repo / "pkg")))
    python = [{"language": "python"}]
    assert versions(g) == {"a.py": python, "b.py": python * 2, "new.py": python}
    (repo / "pkg/new.py").unlink()
    (repo / "notes.txt").write_text("not indexed\n", encoding="utf-8")
    run(g.code.index(str(repo / "pkg")))
    assert versions(g)[f"git-commit:{second}"] == [{"commit": second}]
    plain = tmp_path / "plain"
    plain.mkdir()
    (plain / "c.py").write_text("c = 1\n", encoding="utf-8")
    other = fresh_graph("code-stamp")
    run(other.code.index(str(plain)))
    assert versions(other) == {"c.py": python}
    monkeypatch.chdir(tmp_path)
    remote = fresh_graph("code-stamp")
    run(remote.code.index(repo.as_uri(), ref="v1"))
    assert versions(remote)[f"git-commit:{first}"] == [{"commit": first}]


def test_at_commit_reads_a_revert_as_the_code_it_restores(tmp_path, monkeypatch, parsed):
    repo = repository(tmp_path)
    g = fresh_graph("at-commit-revert")
    commit(repo, {"m.py": "def total\ndef avg total\n"}, "first")
    run(g.code.index(str(repo)))
    second = commit(repo, {"m.py": "def total\ndef avg\n"}, "inline total")
    run(g.code.index(str(repo)))
    git(repo, "revert", "--no-edit", "HEAD")
    third = git(repo, "rev-parse", "HEAD")
    run(g.code.index(str(repo)))
    monkeypatch.chdir(repo)
    assert callers(run(g.code.impact("function:m.py:total", at_commit=second))) == []
    assert callers(run(g.code.impact("function:m.py:total", at_commit=third))) == ["function:m.py:avg"]


def test_at_commit_holds_edges_of_unchanged_files_and_drops_deleted_files(tmp_path, monkeypatch, parsed):
    repo = repository(tmp_path)
    g = fresh_graph("at-commit-resolved")
    commit(repo, {"a.py": "def f\n", "z.py": "def main helper\n"}, "first")
    run(g.code.index(str(repo)))
    second = commit(repo, {"a.py": "def f\ndef helper\n"}, "add helper")
    run(g.code.index(str(repo)))
    git(repo, "rm", "-q", "z.py")
    git(repo, "commit", "-qm", "drop z")
    third = git(repo, "rev-parse", "HEAD")
    run(g.code.index(str(repo)))
    monkeypatch.chdir(repo)
    assert callers(run(g.code.impact("function:a.py:helper", at_commit=second))) == ["function:z.py:main"]
    assert callers(run(g.code.impact("function:a.py:helper", at_commit=third))) == []


def test_at_commit_skips_a_run_that_indexed_uncommitted_changes(tmp_path, monkeypatch, parsed):
    repo = repository(tmp_path)
    g = fresh_graph("at-commit-dirty")
    first = commit(repo, {"a.py": "def f\n", "b.py": "def g\n"}, "first")
    (repo / "a.py").write_text("def f\ndef wip\n", encoding="utf-8")
    run(g.code.index(str(repo)))
    monkeypatch.chdir(repo)
    with pytest.raises(NotFoundError, match=f"no code index run with a clean work tree at commit '{first}'"):
        run(g.neighbors("file:a.py", direction="out", at_commit=first))
    git(repo, "checkout", "--", "a.py")
    run(g.code.index(str(repo)))
    near = run(g.neighbors("file:a.py", direction="out", at_commit=first))
    assert [n.entity.id for n in near.neighbors] == ["function:a.py:f"]


def test_at_commit_skips_a_run_after_an_uncommitted_delete_unless_ignored(tmp_path, monkeypatch, parsed):
    repo = repository(tmp_path)
    g = fresh_graph("at-commit-deleted")
    first = commit(repo, {"a.py": "def f\n", "b.py": "def g f\n", "notes.txt": "n\n"}, "first")
    run(g.code.index(str(repo)))
    (repo / "b.py").unlink()
    (repo / "notes.txt").unlink()
    run(g.code.index(str(repo)))
    run(g.code.index(str(repo)))
    monkeypatch.chdir(repo)
    assert callers(run(g.code.impact("function:a.py:f", at_commit=first))) == ["function:b.py:g"]
    run(g.code.index(str(repo), ignore=["b.py"]))
    assert callers(run(g.code.impact("function:a.py:f", at_commit=first))) == []


def test_code_index_then_impact_at_an_earlier_commit(tmp_path, monkeypatch):
    pytest.importorskip(LANGUAGES["python"]["grammar"]["module"])
    repo = tmp_path / "repo"
    repo.mkdir()
    git(repo, "init", "-q", "-b", "main")
    calls = "def total(xs):\n    return sum(xs)\n\n\ndef avg(xs):\n    return total(xs) / len(xs)\n"
    first = commit(repo, {"stats.py": calls}, "first")
    g = fresh_graph("code-at-commit")
    run(g.code.index(str(repo)))
    commit(repo, {"stats.py": calls.replace("total(xs) /", "sum(xs) /")}, "inline total")
    run(g.code.index(str(repo)))
    monkeypatch.chdir(repo)
    assert callers(run(g.code.impact(TOTAL))) == []
    assert callers(run(g.code.impact(TOTAL, at_commit=first[:8]))) == ["function:stats.py:avg"]


def test_code_commits_and_at_commit_leave_each_other_alone(tmp_path, monkeypatch, parsed):
    repo = repository(tmp_path)
    g = fresh_graph("at-commit-commits")
    first = commit(repo, {"m.py": "def total\ndef avg total\n"}, "first")
    run(g.code.index(str(repo)))
    second = commit(repo, {"m.py": "def total\ndef avg\n"}, "inline total")
    run(g.code.index(str(repo)))
    monkeypatch.chdir(repo)

    def read():
        near = run(g.neighbors("file:m.py", at_commit=first)).neighbors
        return callers(run(g.code.impact("function:m.py:total", at_commit=first))), [n.entity.id for n in near]

    before = read()
    assert before == (["function:m.py:avg"], ["function:m.py:avg", "function:m.py:total"])
    added = run(g.code.commits(str(repo)))
    assert [(s.source_id, s.status) for s in added.sources] == sorted(
        [(f"commit:{first}", "added"), (f"commit:{second}", "added")]
    )
    assert read() == before
    run(g.code.index(str(repo)))
    again = run(g.code.commits(str(repo)))
    assert [s.status for s in again.sources] == ["unchanged", "unchanged"]
    assert read() == before
    stored = versions(g)
    assert stored[f"git-commit:{first}"] == [{"commit": first}]
    assert stored[f"git-commit:{second}"] == [{"commit": second}] * 2
    assert all("commit" not in meta for sha in (first, second) for meta in stored[f"commit:{sha}"])


@pytest.mark.parametrize(("local", "user"), [("true", "false"), ("false", "true")])
def test_a_repositorys_own_autocrlf_wins_over_the_users_global_one(tmp_path, monkeypatch, parsed, local, user):
    (tmp_path / "gitconfig").write_text(f"[core]\n\tautocrlf = {user}\n", encoding="utf-8")
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(tmp_path / "gitconfig"))
    repo = repository(tmp_path)
    git(repo, "config", "core.autocrlf", local)
    (repo / "a.py").write_bytes(b"def f\r\ndef g f\r\n")
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "first")
    sha = git(repo, "rev-parse", "HEAD")
    assert git(repo, "status", "--porcelain") == ""
    g = fresh_graph("at-commit-crlf")
    run(g.code.index(str(repo)))
    assert versions(g)[f"git-commit:{sha}"] == [{"commit": sha}]
    run(g.code.commits(str(repo)))
    changed = sorted(r.to_entity for r in run(g.relations.list(type="CHANGES")).items)
    assert changed == ["file:a.py", "function:a.py:f", "function:a.py:g"]


def marking(marker, then=""):
    """Build a shell command, as git config holds one, that appends a line to a marker file.

    @param marker (Path): the file the command appends to.
    @param then (str): a command to run after it, such as cat for a filter.
    @return (str): the command.
    """
    return f"echo ran >> '{marker.as_posix()}'" + (f"; {then}" if then else "")


def test_code_index_and_commits_never_run_programs_the_repositorys_own_config_names(tmp_path, monkeypatch, parsed):
    marker = tmp_path / "marker"
    repo = repository(tmp_path)
    attributes = b"*.py filter=evil\n*.txt filter=e=v\n*.md filter=\xe9vil\n"
    commit(repo, {"a.py": "def f\n", "b.txt": "b\n", "c.md": "c\n"}, "first")
    (repo / ".gitattributes").write_bytes(attributes)
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "attributes")
    git(repo, "config", "core.fsmonitor", marking(marker))
    for driver in ("evil", "e=v", "\udce9vil"):
        git(repo, "config", f"filter.{driver}.clean", marking(marker, "cat"))
        git(repo, "config", f"filter.{driver}.smudge", marking(marker, "cat"))
        git(repo, "config", f"filter.{driver}.process", marking(marker))
        git(repo, "config", f"filter.{driver}.required", "true")
    for name in ("a.py", "b.txt", "c.md"):
        os.utime(repo / name, (1_000_000_000, 1_000_000_000))
    g = fresh_graph("code-no-exec")
    run(g.code.index(str(repo)))
    assert not marker.exists()
    run(g.code.commits(str(repo)))
    assert not marker.exists()


def test_code_commits_never_lazily_fetches_with_the_repositorys_own_ssh_command(tmp_path, monkeypatch, parsed):
    marker = tmp_path / "marker"
    source = repository(tmp_path)
    git(source, "config", "uploadpack.allowFilter", "true")
    commit(source, {"a.py": "def f\n"}, "first")
    commit(source, {"a.py": "def f\ndef g f\n"}, "second")
    clone = tmp_path / "clone"
    git(tmp_path, "clone", "-q", "--filter=blob:none", "--no-checkout", source.as_uri(), str(clone))
    git(clone, "config", "remote.origin.url", "ssh://example.invalid/repo")
    git(clone, "config", "core.sshCommand", marking(marker))
    git(clone, "config", "protocol.ssh.allow", "always")
    g = fresh_graph("code-no-fetch")
    with suppress(ValidationError):
        run(g.code.commits(str(clone)))
    assert not marker.exists()


def test_code_commits_never_runs_the_signature_program_the_repositorys_own_config_names(tmp_path, monkeypatch, parsed):
    marker = tmp_path / "marker"
    repo = repository(tmp_path)
    parent = commit(repo, {"a.py": "def f\n"}, "first")
    commit(repo, {"a.py": "def f\ndef g f\n"}, "second")
    tree = git(repo, "rev-parse", "HEAD^{tree}")
    signature = "gpgsig -----BEGIN PGP SIGNATURE-----\n \n abcd\n -----END PGP SIGNATURE-----\n"
    stamp = "dev <dev@example.com> 1000000000 +0000"
    body = f"tree {tree}\nparent {parent}\nauthor {stamp}\ncommitter {stamp}\n{signature}\nsigned\n"
    (tmp_path / "signed").write_text(body, encoding="utf-8")
    git(repo, "update-ref", "HEAD", git(repo, "hash-object", "-t", "commit", "-w", str(tmp_path / "signed")))
    program = tmp_path / "gpg.sh"
    program.write_text(f"#!/bin/sh\n{marking(marker)}\n", encoding="utf-8")
    program.chmod(0o755)
    git(repo, "config", "log.showSignature", "true")
    for key in ("gpg.program", "gpg.ssh.program", "gpg.x509.program"):
        git(repo, "config", key, str(program))
    run(fresh_graph("code-no-gpg").code.commits(str(repo)))
    assert not marker.exists()


def test_code_index_and_diff_never_run_a_submodules_own_filter(tmp_path, monkeypatch, parsed):
    marker = tmp_path / "marker"
    sub = tmp_path / "sub"
    sub.mkdir()
    git(sub, "init", "-q", "-b", "main")
    commit(sub, {".gitattributes": "*.py filter=evil\n", "s.py": "def s\n"}, "sub")
    repo = repository(tmp_path)
    commit(repo, {"a.py": "def f\n"}, "first")
    git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", str(sub), "sub")
    git(repo, "commit", "-qm", "submodule")
    git(repo, "config", "submodule.sub.ignore", "none")
    git(repo / "sub", "config", "filter.evil.clean", marking(marker, "cat"))
    os.utime(repo / "sub" / "s.py", (1_000_000_000, 1_000_000_000))
    run(fresh_graph("code-no-sub").code.index(str(repo)))
    assert not marker.exists()
    git_diff("HEAD", "diff", str(repo))
    assert not marker.exists()
