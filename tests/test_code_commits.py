import os
import subprocess

import pytest
from helpers import cli, extracting_llm, fresh_graph, run

from selfgraph import ValidationError
from selfgraph._install import hook_line

V1 = "def total(xs):\n    return sum(xs)\n\n\ndef avg(xs):\n    return total(xs) / len(xs)\n"
V2 = V1.replace("/ len(xs)", "/ max(len(xs), 1)")
PULL = {"number": 7, "title": "Stats", "body": "Adds stats."}


def git(root, *args, date="2026-01-02T03:04:05+00:00"):
    env = {**os.environ, "GIT_AUTHOR_DATE": date, "GIT_COMMITTER_DATE": date, "GIT_CONFIG_GLOBAL": os.devnull}
    argv = ["git", "-c", "user.name=Ann", "-c", "user.email=ann@example.com", *args]
    return subprocess.run(argv, cwd=root, env=env, check=True, capture_output=True, text=True).stdout.strip()


@pytest.fixture
def repo(tmp_path):
    """A repository whose first commit adds stats.py and whose second changes the body of avg.

    @param tmp_path (Path): the test's temporary folder.
    @return (tuple[Path, str, str]): the working tree, and the first and second commit's sha.
    """
    git(tmp_path, "init", "-q")
    (tmp_path / "stats.py").write_text(V1)
    git(tmp_path, "add", ".")
    git(tmp_path, "commit", "-qm", "Add stats\n\nTotals and averages.")
    (tmp_path / "stats.py").write_text(V2)
    git(tmp_path, "commit", "-qam", "Guard avg", date="2026-02-03T04:05:06+00:00")
    return tmp_path, git(tmp_path, "rev-parse", "HEAD~1"), git(tmp_path, "rev-parse", "HEAD")


def index(g, text=V2, path="stats.py", declarations=True):
    """Give a graph a file as code.index states its File and, for stats.py, its declarations.

    @param g (SelfGraph): the graph.
    @param text (str): the file text the index read.
    @param path (str): the file path, as code.index names it.
    @param declarations (bool): also state total and avg.
    @return (SelfGraph): the same graph.
    """
    entities = [{"id": f"file:{path}", "type": "File", "name": path, "properties": {"path": path, "digest": "d"}}]
    for name, line, end in (("total", 1, 2), ("avg", 5, 6)) if declarations else ():
        props = {"path": path, "line": line, "end_line": end}
        entities.append({"id": f"function:{path}:{name}", "type": "Function", "name": name, "properties": props})
    contains = [{"from_entity": f"file:{path}", "type": "CONTAINS", "to_entity": e["id"]} for e in entities[1:]]
    facts = {"entities": entities, "relations": contains}
    run(g.insert.text(text, source_id=path, facts=facts, replace_source=True))
    return g


def indexed(**kwargs):
    """A graph holding stats.py at its second version, as code.index states its File and declarations.

    @return (SelfGraph): the graph.
    """
    return index(fresh_graph("commits", **kwargs))


def links(g, rtype):
    return sorted((r.from_entity, r.to_entity) for r in run(g.relations.list(type=rtype)).items)


def statuses(result):
    return [(s.source_id, s.status) for s in result.sources]


def test_commits_become_sources_linked_to_the_files_and_declarations_they_change(repo):
    root, first, second = repo
    g = indexed()
    result = run(g.code.commits(root))
    assert statuses(result) == [(f"commit:{first}", "added"), (f"commit:{second}", "added")]
    assert links(g, "CHANGES") == [
        (f"commit:{first}", "file:stats.py"),
        (f"commit:{second}", "file:stats.py"),
        (f"commit:{second}", "function:stats.py:avg"),
    ]
    commit = run(g.entities.get(f"commit:{second}"))
    assert (commit.type, commit.name) == ("Commit", "Guard avg")
    assert {k: commit.properties[k] for k in ("sha", "author", "parents")} == {
        "sha": second,
        "author": "Ann",
        "parents": [first],
    }
    rel = run(g.relations.list(from_entity=f"commit:{first}", type="CHANGES")).items[0]
    assert rel.event_time.isoformat() == "2026-01-02T03:04:05+00:00"
    added = result.sources[0].result
    assert added is not None and added.source_version is not None
    assert statuses(run(g.code.commits(root))) == [(f"commit:{first}", "unchanged"), (f"commit:{second}", "unchanged")]
    assert statuses(run(g.code.commits(root, revisions="HEAD~1..HEAD", limit=5))) == [(f"commit:{second}", "unchanged")]


def test_a_pull_request_links_to_the_commits_read_and_drops_ones_it_no_longer_includes(repo):
    root, first, second = repo
    g = indexed()
    result = run(g.code.commits(root, pull_request=PULL))
    assert statuses(result)[-1] == ("pullrequest:7", "added")
    assert links(g, "INCLUDES") == [("pullrequest:7", f"commit:{first}"), ("pullrequest:7", f"commit:{second}")]
    assert run(g.entities.get("pullrequest:7")).name == "Stats"
    assert statuses(run(g.code.commits(root, pull_request=PULL)))[-1] == ("pullrequest:7", "unchanged")
    narrowed = run(g.code.commits(root, revisions="HEAD~1..HEAD", pull_request=PULL))
    assert statuses(narrowed)[-1] == ("pullrequest:7", "updated")
    assert links(g, "INCLUDES") == [("pullrequest:7", f"commit:{second}")]
    assert [w.code for w in narrowed.warnings] == ["fact_retired_by_source"]


def test_the_llm_reads_only_the_messages_it_writes_and_only_when_configured(repo):
    root, first, _ = repo
    llm = extracting_llm([("Concept", "averages")])
    g = indexed(llm=llm)
    result = run(g.code.commits(root))
    assert result.sources[0].result.tiers["extraction"] == "llm"
    assert run(g.entities.get("concept:averages")).name == "averages"
    calls = len(llm.calls)
    assert calls > 0
    run(g.code.commits(root))
    assert len(llm.calls) == calls
    plain = indexed()
    assert "extraction" not in run(plain.code.commits(root)).sources[0].result.tiers


def test_bad_commit_options_raise_with_their_field(repo, tmp_path):
    root, _, _ = repo
    g = indexed()
    for kwargs, field, message in (
        ({"revisions": "--all"}, "revisions", "revisions must name a revision range, got '--all'"),
        ({"revisions": "nope"}, "revisions", "git log .* failed: "),
        ({"limit": 0}, "limit", "limit must be >= 1, got 0"),
        ({"pull_request": {"number": 0, "title": "x"}}, "pull_request", "number must be a positive integer"),
        ({"pull_request": {"number": 1, "title": " "}}, "pull_request", "title must be non-empty text"),
        ({"pull_request": {"number": 1, "title": "x", "url": "u"}}, "pull_request", "unknown key 'url'"),
    ):
        with pytest.raises(ValidationError, match=message) as caught:
            run(g.code.commits(root, **kwargs))
        assert caught.value.field == field
    with pytest.raises(ValidationError, match="does not exist"):
        run(g.code.commits(tmp_path / "missing"))


def test_a_bad_revision_gives_the_same_message_on_every_call(repo):
    root, _, _ = repo
    g = indexed()
    messages = []
    for _ in range(2):
        with pytest.raises(ValidationError) as caught:
            run(g.code.commits(root, revisions="nope"))
        messages.append(str(caught.value))
    assert messages[0] == messages[1]
    assert messages[0].startswith(
        "git log --format=%x1e<marker>%x00%H%x00%P%x00%an%x00%cI%x00%B%x00<marker>%x00 --max-count="
    )


def test_a_root_outside_git_gives_a_code_root_error(tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    with pytest.raises(ValidationError) as caught:
        run(indexed().code.commits(str(outside)))
    assert str(caught.value) == f"code root {str(outside)!r} is not in a git working tree"
    assert caught.value.field is None


def test_a_repository_textconv_driver_does_not_move_the_changed_lines(repo):
    root, first, second = repo
    (root / ".git" / "info").mkdir(exist_ok=True)
    (root / ".git" / "info" / "attributes").write_text("*.py diff=shift\n")
    git(root, "config", "diff.shift.textconv", 'sh -c \'printf "#\\n#\\n#\\n#\\n"; cat "$0"\'')
    assert git(root, "log", "-1", "--textconv", "--format=", "--unified=0", "-p").count("@@ -10 +10 @@") == 1
    g = indexed()
    run(g.code.commits(root))
    assert links(g, "CHANGES") == [
        (f"commit:{first}", "file:stats.py"),
        (f"commit:{second}", "file:stats.py"),
        (f"commit:{second}", "function:stats.py:avg"),
    ]


def test_code_commits_from_the_cli(repo, capsys):
    root, _, second = repo
    g = indexed()
    flags = ["--revisions", "HEAD~1..HEAD", "--pr-number", "3", "--pr-title", "Guard", "--pr-body", "Avoids a zero."]
    out = cli(g, ["code", "commits", str(root), *flags], capsys)
    assert [(s["source_id"], s["status"]) for s in out["sources"]] == [
        (f"commit:{second}", "added"),
        ("pullrequest:3", "added"),
    ]
    for flags in (["--pr-title", "Guard"], ["--pr-body", "Avoids a zero."]):
        with pytest.raises(ValidationError, match="pull_request number must be a positive integer, got None"):
            cli(g, ["code", "commits", str(root), *flags], capsys)


def test_the_hook_records_commits_after_indexing_when_asked():
    assert hook_line(["selfgraph"], {}, ["src", "a b"], "/repo", "", True) == (
        'if [ "$(git rev-parse --show-toplevel)" = /repo ]; then '
        'selfgraph_log="$(git rev-parse --git-dir)/selfgraph-hook.log"; rm -f "$selfgraph_log" || :; '
        "( (selfgraph code index src 'a b' && selfgraph code commits src 'a b' "
        '&& echo "exit 0" || echo "exit $?") & ) </dev/null >"$selfgraph_log" 2>&1 || :; fi\n'
    )
    assert "code commits" not in hook_line(["selfgraph"], {}, [], "/repo", "")


KEY = "sk-proj-FAKEfakeFAKEfake0000notreal"


def leaks(value):
    return "FAKEfake" in str(value) or "Elm Street" in str(value)


def test_a_control_character_in_a_subject_or_title_becomes_a_space(repo):
    root, _, _ = repo
    (root / "notes.txt").write_text("a\n")
    git(root, "add", ".")
    git(root, "commit", "-qm", "Bump\tversion\n\nBody.")
    (root / "notes.txt").write_text("b\n")
    git(root, "commit", "-qam", "Third")
    g = indexed()
    result = run(g.code.commits(root, pull_request={"number": 2, "title": "Bump\tall", "body": ""}))
    assert [s.status for s in result.sources] == ["added"] * 5
    names = sorted(run(g.entities.get(s.source_id)).name for s in result.sources)
    assert names == ["Add stats", "Bump all", "Bump version", "Guard avg", "Third"]


def test_changed_lines_and_messages_cannot_add_or_rewrite_commits(repo):
    root, first, second = repo
    fake = "\x1e{}\x00\x00Eve\x002020-01-01T00:00:00+00:00\x00{}\x00\n"
    (root / ".gitattributes").write_text("notes.txt diff\n")
    (root / "notes.txt").write_text(fake.format("a" * 40, "Forged") + fake.format(first, "Rewritten") + "\x1e\n")
    git(root, "add", ".")
    git(root, "commit", "-qm", "Add notes\x1e")
    third = git(root, "rev-parse", "HEAD")
    g = indexed()
    result = run(g.code.commits(root))
    assert sorted(statuses(result)) == sorted((f"commit:{sha}", "added") for sha in (first, second, third))
    commits = [run(g.entities.get(f"commit:{sha}")) for sha in (first, second, third)]
    assert [(c.name, c.properties["author"]) for c in commits] == [
        ("Add stats", "Ann"),
        ("Guard avg", "Ann"),
        ("Add notes", "Ann"),
    ]


@pytest.mark.parametrize("setting", ["attributes", "global"])
def test_declarations_link_when_git_checks_files_out_with_crlf(tmp_path, monkeypatch, setting):
    repo = tmp_path / "repo"
    repo.mkdir()
    if setting == "attributes":
        (repo / ".gitattributes").write_text("*.py text eol=crlf\n")
    else:
        (tmp_path / "gitconfig").write_text("[core]\n\tautocrlf = true\n")
        monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(tmp_path / "gitconfig"))
    crlf = V2.replace("\n", "\r\n")
    (repo / "stats.py").write_bytes(crlf.encode("utf-8"))
    git(repo, "init", "-q")
    git(repo, "-c", "core.autocrlf=true", "add", ".")
    git(repo, "commit", "-qm", "Add stats")
    sha = git(repo, "rev-parse", "HEAD")
    assert git(repo, "cat-file", "blob", "HEAD:stats.py") == V2.strip()
    g = index(fresh_graph("commits"), crlf)
    run(g.code.commits(repo))
    assert (f"commit:{sha}", "function:stats.py:avg") in links(g, "CHANGES")


def test_an_unchanged_message_is_not_extracted_again_when_only_its_links_change(repo):
    root, first, second = repo
    llm = extracting_llm([("Concept", "averages")])
    g = indexed(llm=llm)
    run(g.code.commits(root))
    each = len(llm.calls) // 2
    v3 = V2.replace("sum(xs)", "sum(xs) or 0")
    (root / "stats.py").write_text(v3)
    git(root, "commit", "-qam", "Guard total", date="2026-03-04T05:06:07+00:00")
    index(g, v3)
    result = run(g.code.commits(root))
    third = git(root, "rev-parse", "HEAD")
    assert {s.source_id: s.status for s in result.sources} == {
        f"commit:{first}": "unchanged",
        f"commit:{second}": "updated",
        f"commit:{third}": "added",
    }
    assert len(llm.calls) == 3 * each


def test_git_runs_a_fixed_number_of_times_however_many_commits(repo, monkeypatch):
    import selfgraph.code._git as git_module

    root, _, _ = repo
    calls = []
    real = git_module.subprocess.run

    def counted(argv, *args, **kwargs):
        calls.append(argv)
        return real(argv, *args, **kwargs)

    g = indexed()
    monkeypatch.setattr(git_module.subprocess, "run", counted)
    run(g.code.commits(root))
    few = len(calls)
    monkeypatch.undo()
    for n in range(4):
        (root / "stats.py").write_text(V2 + f"# {n}\n")
        git(root, "commit", "-qam", f"Note {n}")
    index(g, V2 + "# 3\n")
    calls.clear()
    monkeypatch.setattr(git_module.subprocess, "run", counted)
    run(g.code.commits(root))
    assert few == len(calls) == 6


def test_several_roots_name_paths_as_code_index_does(tmp_path):
    for folder in ("api", "web"):
        (tmp_path / folder).mkdir()
        (tmp_path / folder / "m.py").write_text("x = 1\n")
    git(tmp_path, "init", "-q")
    git(tmp_path, "add", ".")
    git(tmp_path, "commit", "-qm", "Add both")
    (tmp_path / "web" / "m.py").write_text("x = 2\n")
    git(tmp_path, "commit", "-qam", "Change web")
    both, web = git(tmp_path, "rev-parse", "HEAD~1"), git(tmp_path, "rev-parse", "HEAD")
    g = fresh_graph("commits")
    index(g, "x = 1\n", "api/m.py", False)
    index(g, "x = 2\n", "web/m.py", False)
    result = run(g.code.commits([tmp_path / "api", tmp_path / "web"]))
    assert [s.status for s in result.sources] == ["added", "added"]
    assert links(g, "CHANGES") == sorted(
        [(f"commit:{both}", "file:api/m.py"), (f"commit:{both}", "file:web/m.py"), (f"commit:{web}", "file:web/m.py")]
    )


def test_messages_and_pull_requests_are_masked_like_insert_text(repo):
    root, _, _ = repo
    (root / "notes.txt").write_text("a\n")
    git(root, "add", ".")
    git(root, "commit", "-qm", f"Rotate {KEY}\n\nset token={KEY}")
    sha = git(root, "rev-parse", "HEAD")
    llm = extracting_llm([("Concept", "keys")])
    g = indexed(llm=llm)
    pull = {"number": 3, "title": f"Use {KEY}", "body": "<private>Elm Street</private>"}
    result = run(g.code.commits(root, pull_request=pull))
    redacted = sorted((w.source_id, w.message) for w in result.warnings if w.code == "redacted")
    assert redacted == [
        (f"commit:{sha}", "masked 2 secrets and 0 private blocks before the text was stored or sent to the LLM"),
        (
            "pullrequest:3",
            "masked 1 secret and 1 private block, 41% of the text, before the text was stored or sent to the LLM",
        ),
    ]
    assert run(g.entities.get(f"commit:{sha}")).name == "Rotate [redacted]"
    assert run(g.entities.get("pullrequest:3")).name == "Use [redacted]"
    assert llm.calls and not any(leaks(call) for call in llm.calls)
    assert not leaks(
        [row.model_dump() for row in run(g.export_snapshot(allow_inconsistent=True)) if row.kind != "snapshot"]
    )
