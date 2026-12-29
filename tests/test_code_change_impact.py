import shutil
import subprocess

import pytest
from helpers import cli, fresh_graph, mcp_session, run

from selfgraph import Extraction, ValidationError
from selfgraph.code._changes import diff_changes, git_diff
from selfgraph.code._languages import LANGUAGES

STATS = "stats.py\ntotal 1 2\navg 5 6 total\nhelper 8 12\nhelper.inner 9 10 total\n"
APP = "app.py\nreport 4 5 function:stats.py:avg\n"


def facts(text):
    """Read a file path, then one "name line end_line callee..." declaration per line, as code.index states them.

    @param text (str): the file description.
    @return (dict): the File, its declarations, CONTAINS from their owners, and CALLS to the callees.
    """
    path, *rows = text.splitlines()
    file_id = f"file:{path}"
    entities = [{"id": file_id, "type": "File", "name": path, "properties": {"path": path}}]
    relations = []
    for row in rows:
        name, line, end, *callees = row.split()
        eid = f"function:{path}:{name}"
        props = {"path": path, "line": int(line), "end_line": int(end)}
        entities.append({"id": eid, "type": "Function", "name": name, "properties": props})
        owner = f"function:{path}:{name.rsplit('.', 1)[0]}" if "." in name else file_id
        relations.append({"from_entity": owner, "type": "CONTAINS", "to_entity": eid})
        for callee in callees:
            target = callee if ":" in callee else f"function:{path}:{callee}"
            relations.append({"from_entity": eid, "type": "CALLS", "to_entity": target})
    return {"entities": entities, "relations": relations}


class Declarations:
    async def extract(self, document):
        return Extraction.model_validate(facts(document.text))


def graph(stats=STATS):
    g = fresh_graph("change-impact", extractor=Declarations())
    run(g.insert.text(stats, source_id="stats.py", replace_source=True))
    run(g.insert.text(APP, source_id="app.py", replace_source=True))
    return g


def ids(entities):
    return [e.id for e in entities]


def reached(result):
    return [(r.entity.id, r.distance) for r in result.reached]


DIFF = """diff --git a/stats.py b/stats.py
--- a/stats.py
+++ b/stats.py
@@ -2 +2 @@ def total(xs):
-    return sum(xs)
+    return sum(x for x in xs if x is not None)
"""


def test_a_diff_maps_its_lines_to_the_declaration_they_fall_in_and_follows_its_callers():
    g = graph()
    result = run(g.code.change_impact(DIFF))
    assert ids(result.changed) == ["function:stats.py:total"]
    assert reached(result) == [
        ("function:stats.py:avg", 1),
        ("function:stats.py:helper.inner", 1),
        ("function:app.py:report", 2),
    ]
    assert (result.deleted, result.notices, result.truncated) == ([], [], False)
    same = run(g.code.change_impact({"stats.py": [[2, 2]]}))
    assert same == result


def test_ranges_take_the_innermost_declaration_and_the_file_outside_any():
    g = graph()
    result = run(g.code.change_impact({"stats.py": [(9, 9), (11, 11), (3, 4)], "app.py": [(1, 1)]}))
    assert ids(result.changed) == [
        "file:app.py",
        "file:stats.py",
        "function:stats.py:helper",
        "function:stats.py:helper.inner",
    ]
    assert [(n.path, n.line, n.code) for n in result.notices] == [
        ("app.py", 1, "no_declaration"),
        ("stats.py", 3, "no_declaration"),
    ]
    assert result.notices[1].message == "lines 3 to 4 are in no declaration, so the file stands for them"
    cut = run(g.code.change_impact({"stats.py": [(1, 6)]}, max_depth=1, limit=1))
    assert ids(cut.changed) == ["function:stats.py:avg", "function:stats.py:total"]
    assert (reached(cut), cut.truncated) == ([("function:app.py:report", 1)], True)
    out = run(g.code.change_impact({"app.py": [(4, 4)]}, direction="out"))
    assert reached(out) == [("function:stats.py:avg", 1), ("function:stats.py:total", 2)]


def test_unknown_paths_and_deleted_declarations():
    g = graph()
    run(g.insert.text("stats.py\ntotal 1 2\navg 4 5 total\n", source_id="stats.py", replace_source=True))
    diff = (
        "--- a/stats.py\n+++ b/stats.py\n@@ -3 +2,0 @@\n-\n@@ -8,5 +5,0 @@\n-def helper():\n-a\n-b\n-c\n-d\n"
        "--- a/gone.py\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-x\n-y\n"
        "--- /dev/null\n+++ b/new.py\n@@ -0,0 +1 @@\n+z\n"
    )
    result = run(g.code.change_impact(diff))
    assert ids(result.changed) == ["file:stats.py"]
    assert result.deleted == ["function:stats.py:helper", "function:stats.py:helper.inner"]
    assert [(n.path, n.line, n.code) for n in result.notices] == [
        ("new.py", None, "unknown_path"),
        ("stats.py", 2, "no_declaration"),
        ("stats.py", 5, "no_declaration"),
    ]
    assert result.notices[0].message == "no indexed file has this path"
    assert (
        result.notices[1].message
        == "the lines deleted after line 2 were in no declaration, so the file stands for them"
    )


def test_a_past_read_places_a_deleted_declaration_where_it_was_by_then():
    g = graph()
    gone = run(g.insert.text("stats.py\ntotal 1 2\n", source_id="stats.py", replace_source=True)).created_at
    assert run(g.entities.get("function:stats.py:helper")).properties == {}
    run(g.insert.text("stats.py\ntotal 1 2\nhelper 20 24\n", source_id="stats.py", replace_source=True))
    run(g.insert.text("stats.py\ntotal 1 2\navg 5 6\n", source_id="stats.py", replace_source=True))
    first, second = (f"--- a/stats.py\n+++ b/stats.py\n@@ -{at},5 +3,0 @@\n" + "-x\n" * 5 for at in (8, 20))
    for diff, as_of, deleted in (
        (first, gone, ["function:stats.py:helper", "function:stats.py:helper.inner"]),
        (second, gone, []),
        (second, None, ["function:stats.py:helper"]),
    ):
        assert run(g.code.change_impact(diff, as_of=as_of)).deleted == deleted


def test_unified_diff_parsing_keeps_added_lines_deletion_points_and_removed_lines():
    text = (
        "--- a/x.py\n+++ b/x.py\n@@ -3,5 +3,3 @@ ctx\n a\n-b\n--- not a header\n+c\n d\n-e\n\\ No newline at end of file\n"
        "@@ -20,0 +20,2 @@\n+f\n+g\n"
    )
    changes = diff_changes(text)
    assert changes.lines == {"x.py": [(4, 4), (20, 21)]}
    assert changes.gaps == {"x.py": [5]}
    assert changes.removed == {"x.py": [(4, 5), (7, 7)]}


def test_a_quoted_path_is_decoded_as_git_wrote_it():
    def paths(old, new):
        read = diff_changes(f"--- {old}\n+++ {new}\n@@ -1 +1 @@\n-a\n+b\n")
        return [*read.removed, *read.lines]

    assert paths(r'"a/caf\303\251.py"', r'"b/caf\303\251.py"') == ["café.py", "café.py"]
    assert paths(r'"a/\"q\"\\\t.py"', r'"b/\346\227\245 x.py"') == ['"q"\\\t.py', "日 x.py"]
    assert paths('a/"half.py', "b/a b.py\t") == ['"half.py', "a b.py"]


def test_change_impact_rejects_bad_changes():
    g = graph()
    for changes, message in (
        (3, "changes must be unified diff text or a mapping of path to line ranges, got number"),
        ({"a.py": "1-2"}, r"changes\['a.py'\] must be a list of \[start, end\] line ranges, got str"),
        ({"a.py": [[2, 1]]}, r"changes\['a.py'\] has \[2, 1\]; a range is \[start, end\] with 1 <= start <= end"),
        ({"a.py": [[0, 1, 2]]}, r"changes\['a.py'\] has \[0, 1, 2\]"),
    ):
        with pytest.raises(ValidationError, match=message) as caught:
            run(g.code.change_impact(changes))
        assert caught.value.field == "changes"
    with pytest.raises(ValidationError, match="limit must be >= 1, got 0"):
        run(g.code.change_impact(DIFF, limit=0))


RENAMED = (
    "diff --git a/old.py b/stats.py\nsimilarity index 100%\nrename from old.py\nrename to stats.py\n"
    "diff --git a/app.py b/app.py\n--- a/app.py\n+++ b/app.py\n@@ -1 +1 @@\n-from old import avg\n+from stats import avg\n"
)


def test_a_renamed_file_counts_as_changed_and_its_old_declarations_as_deleted():
    g = fresh_graph("change-rename", extractor=Declarations())
    run(g.insert.text("old.py\ntotal 1 2\n", source_id="old.py", replace_source=True))
    run(g.insert.text("old.py\n", source_id="old.py", replace_source=True))
    run(g.insert.text(STATS, source_id="stats.py", replace_source=True))
    run(g.insert.text(APP, source_id="app.py", replace_source=True))
    result = run(g.code.change_impact(RENAMED))
    declared = ["avg", "helper", "helper.inner", "total"]
    assert ids(result.changed) == ["file:app.py", *(f"function:stats.py:{name}" for name in declared)]
    assert reached(result) == [("function:app.py:report", 1)]
    assert result.deleted == ["function:old.py:total"]
    assert [(n.path, n.code) for n in result.notices] == [("app.py", "no_declaration")]


def test_a_rename_is_read_only_from_a_git_header():
    read = diff_changes("rename to prose.py\n" + RENAMED + "rename to prose.py\n")
    assert read.renamed == {"stats.py"}
    assert list(read.removed) == ["app.py", "old.py"]


@pytest.mark.skipif(shutil.which("git") is None, reason="git is not installed")
def test_git_diff_honours_the_users_global_safe_directory(tmp_path, monkeypatch):
    repo, home = tmp_path / "repo", tmp_path / "home"
    repo.mkdir()
    home.mkdir()
    git = ["git", "-C", str(repo), "-c", "user.email=dev@example.com", "-c", "user.name=dev"]
    subprocess.run([*git, "init", "-q", "-b", "main"], check=True)
    (repo / "stats.py").write_text("def total(xs):\n    return sum(xs)\n")
    subprocess.run([*git, "add", "."], check=True)
    subprocess.run([*git, "commit", "-qm", "init"], check=True)
    (repo / "stats.py").write_text("def total(xs):\n    return sum(x for x in xs if x)\n")
    subprocess.run([*git, "commit", "-qam", "skip None"], check=True)
    (home / ".gitconfig").write_text(f"[safe]\n\tdirectory = {repo.resolve().as_posix()}\n")
    for name in ("GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "XDG_CONFIG_HOME"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("GIT_TEST_ASSUME_DIFFERENT_OWNER", "1")
    assert "+    return sum(x for x in xs if x)" in git_diff("HEAD~1...HEAD", "diff", str(repo))


SHIFTED = "def beta():\n    return 2\n\n\ndef gamma():\n    return 3\n"


@pytest.mark.skipif(shutil.which("git") is None, reason="git is not installed")
def test_a_work_tree_diff_names_the_files_whose_present_text_is_not_indexed(capsys, tmp_path, monkeypatch):
    pytest.importorskip(LANGUAGES["python"]["grammar"]["module"])
    monkeypatch.chdir(tmp_path)
    git = ["git", "-c", "user.email=dev@example.com", "-c", "user.name=dev"]
    subprocess.run([*git, "init", "-q", "-b", "main"], check=True)
    (tmp_path / "m.py").write_text(SHIFTED)
    (tmp_path / "gone.py").write_text("def old():\n    pass\n")
    subprocess.run([*git, "add", "."], check=True)
    subprocess.run([*git, "commit", "-qm", "init"], check=True)
    g = fresh_graph("change-stale")
    run(g.code.index(".", languages=["python"]))
    (tmp_path / "m.py").write_text("def new():\n    pass\n\n\n" + SHIFTED.replace("3", "30"))
    (tmp_path / "gone.py").unlink()
    stale = cli(g, ["code", "impact", "--diff"], capsys)["notices"]
    assert [(n["path"], n["line"], n["code"]) for n in stale[:2]] == [
        ("gone.py", None, "stale_index"),
        ("m.py", None, "stale_index"),
    ]
    assert stale[0]["message"] == (
        "the index does not have this file's present text, so lines may map wrong; run code index first"
    )
    assert "stale_index" not in [n["code"] for n in cli(g, ["code", "impact", "--since", "HEAD"], capsys)["notices"]]
    run(g.code.index(".", languages=["python"]))
    fresh = cli(g, ["code", "impact", "--diff"], capsys)
    assert [e["id"] for e in fresh["changed"]] == ["function:m.py:gamma", "function:m.py:new"]
    assert "stale_index" not in [n["code"] for n in fresh["notices"]]


@pytest.mark.skipif(shutil.which("git") is None, reason="needs git")
def test_cli_change_impact_prints_one_page_of_deleted_ids_and_notices(capsys, tmp_path, monkeypatch):
    g = fresh_graph("change-impact-page", extractor=Declarations())
    for stats in ("stats.py\n" + "".join(f"f{i:02} {i + 1} {i + 1}\n" for i in range(60)), "stats.py\n"):
        run(g.insert.text(stats, source_id="stats.py", replace_source=True))
    monkeypatch.chdir(tmp_path)
    git = ["git", "-c", "user.email=dev@example.com", "-c", "user.name=dev"]
    subprocess.run([*git, "init", "-q", "-b", "main"], check=True)
    (tmp_path / "stats.py").write_text("x = 1\n" * 60)
    subprocess.run([*git, "add", "."], check=True)
    subprocess.run([*git, "commit", "-qm", "init"], check=True)
    (tmp_path / "stats.py").unlink()
    for i in range(60):
        (tmp_path / f"m{i:02}.py").write_text("x = 1\n")
    subprocess.run([*git, "add", "."], check=True)
    subprocess.run([*git, "commit", "-qm", "split"], check=True)
    out = cli(g, ["code", "impact", "--since", "HEAD~1"], capsys)
    full = cli(g, ["code", "impact", "--since", "HEAD~1", "--full-result"], capsys)
    assert (len(full["deleted"]), len(full["notices"]), full["truncated"]) == (60, 60, False)
    assert (out["deleted"], out["notices"]) == (full["deleted"][:50], full["notices"][:50])
    assert out["counts"] == {"changed": 0, "reached": 0, "deleted": 60, "notices": 60}
    assert out["truncated"] is True


def test_change_impact_from_the_cli_and_mcp(capsys, tmp_path, monkeypatch):
    g = graph()
    with pytest.raises(ValidationError, match="code impact takes an id, --diff, or --since"):
        cli(g, ["code", "impact"], capsys)
    with pytest.raises(ValidationError, match="code impact takes an id, --diff, or --since"):
        cli(g, ["code", "impact", "function:stats.py:avg", "--since", "main"], capsys)
    if shutil.which("git") is not None:
        monkeypatch.chdir(tmp_path)
        git = ["git", "-c", "user.email=dev@example.com", "-c", "user.name=dev"]
        subprocess.run([*git, "init", "-q", "-b", "main"], check=True)
        (tmp_path / "stats.py").write_text("def total(xs):\n    return sum(xs)\n")
        subprocess.run([*git, "add", "."], check=True)
        subprocess.run([*git, "commit", "-qm", "init"], check=True)
        subprocess.run([*git, "switch", "-qc", "feature"], check=True)
        (tmp_path / "stats.py").write_text("def total(xs):\n    return sum(x for x in xs if x)\n")
        subprocess.run([*git, "commit", "-qam", "skip None"], check=True)
        for flags in (["--diff", "main...HEAD"], ["--since", "main"]):
            out = cli(g, ["code", "impact", *flags], capsys)
            assert [e["id"] for e in out["changed"]] == ["function:stats.py:total"]
            assert [r["entity"]["id"] for r in out["reached"]][-1] == "function:app.py:report"
        assert cli(g, ["code", "impact", "--diff"], capsys)["changed"] == []
        (tmp_path / "stats.py").write_text("def total(xs):\n    return sum(xs) or 0\n")
        out = cli(g, ["code", "impact", "--diff", "--tests"], capsys)
        assert ([e["id"] for e in out["changed"]], out["reached"]) == (["function:stats.py:total"], [])
        with pytest.raises(ValidationError, match="git diff .* failed: ") as caught:
            cli(g, ["code", "impact", "--since", "nope"], capsys)
        assert caught.value.field == "since"
    with mcp_session("change-impact-mcp") as srv:
        run(srv.insert_facts(facts(STATS), source_id="stats.py"))
        result = run(srv.code_impact(changes={"stats.py": [[2, 2]]}, max_depth=1))
        assert [e["id"] for e in result["changed"]] == ["function:stats.py:total"]
        assert [r["entity"]["id"] for r in result["reached"]] == [
            "function:stats.py:avg",
            "function:stats.py:helper.inner",
        ]
        run(srv.insert_facts(facts("test_stats.py\ncheck 1 2 function:stats.py:avg\n"), source_id="test_stats.py"))
        for asked in ({"changes": {"stats.py": [[2, 2]]}}, {"entity_id": "function:stats.py:total"}):
            tests = run(srv.code_impact(**asked, tests=True))["reached"]
            assert [(r["entity"]["id"], r["distance"]) for r in tests] == [("function:test_stats.py:check", 2)]
        with pytest.raises(ValidationError, match="code_impact takes entity_id or changes, exactly one of them"):
            run(srv.code_impact("function:stats.py:avg", changes=DIFF))
        with pytest.raises(ValidationError, match="code_impact takes entity_id or changes, exactly one of them"):
            run(srv.code_impact())
