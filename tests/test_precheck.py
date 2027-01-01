from __future__ import annotations

import importlib.util
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
ONLY = ["--skip", "tests,text,docstrings,conformance,size,merge"]


def git(repo: Path, *args: str) -> None:
    subprocess.run(
        ["git", "-c", "user.name=t", "-c", "user.email=t@t", *args], cwd=repo, check=True, capture_output=True
    )


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    """A git repo on branch main holding the real errors module, pyproject.toml, and package.json.

    @param tmp_path (Path): the test's temporary folder.
    @return (Path): the repo root, checked out on a feature branch.
    """
    for rel in ("src/selfgraph/errors.py", "pyproject.toml", "typescript/package.json"):
        (tmp_path / rel).parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / rel, tmp_path / rel)
    git(tmp_path, "init", "-q", "-b", "main")
    git(tmp_path, "add", ".")
    git(tmp_path, "commit", "-qm", "base")
    git(tmp_path, "checkout", "-qb", "change")
    return tmp_path


def precheck(repo: Path, labels: str = "") -> tuple[int, str]:
    git(repo, "add", ".")
    git(repo, "commit", "-q", "--allow-empty", "-m", "change")
    env = {**os.environ, "PRECHECK_REPO": str(repo), "PR_LABELS": labels}
    done = subprocess.run(
        [sys.executable, str(ROOT / "scripts" / "precheck.py"), "--base", "main", *ONLY],
        env=env,
        capture_output=True,
        text=True,
    )
    return done.returncode, done.stdout


def test_precheck_fails_a_base_error_without_a_code_and_a_code_outside_error_code(repo):
    (repo / "src/selfgraph/new.py").write_text(
        "from .errors import NotFoundError, SelfGraphError, ValidationError\n"
        "\n"
        "\n"
        "def check(x):\n"
        "    if x == 1:\n"
        '        raise SelfGraphError("bare")\n'
        "    if x == 2:\n"
        '        raise ValidationError("typo", code="invalid_argumnt")\n'
        "    if x == 3:\n"
        '        raise ValidationError("default code")\n'
        "    if x == 4:\n"
        '        raise SelfGraphError("coded", code="not_found")\n'
        "    if x == 5:\n"
        '        raise NotFoundError("entity", "e1")\n'
    )
    (repo / "src/selfgraph/aliased.py").write_text(
        'from .errors import SelfGraphError as Failure\n\n\ndef check():\n    raise Failure("aliased")\n'
    )
    (repo / "typescript/src").mkdir(parents=True)
    (repo / "typescript/src/new.ts").write_text(
        'import { SelfGraphError, ValidationError } from "./errors.js";\n'
        "\n"
        "export function check(x: number): void {\n"
        '  if (x === 1) throw new SelfGraphError("bare");\n'
        "  if (x === 2)\n"
        "    throw new SelfGraphError(\n"
        '      "coded",\n'
        '      { code: "not_found" },\n'
        "    );\n"
        '  if (x === 3) throw new ValidationError("default code");\n'
        '  if (x === 4) throw new SelfGraphError("no code given");\n'
        '  if (x === 5) throw new SelfGraphError("closing ) early", { code: "not_found" });\n'
        "}\n"
    )
    code, out = precheck(repo)
    assert code == 1
    assert "[FAIL] error codes" in out
    flagged = [line.strip() for line in out.splitlines() if line.strip().startswith(("src/", "typescript/src/"))]
    assert flagged == [
        "src/selfgraph/aliased.py:5: SelfGraphError without a code; raise the subclass whose code fits, or pass "
        "code= ({ code } in TypeScript)",
        "src/selfgraph/new.py:6: SelfGraphError without a code; raise the subclass whose code fits, or pass code= "
        "({ code } in TypeScript)",
        "src/selfgraph/new.py:8: code 'invalid_argumnt' is not in ErrorCode; use a listed code, or add it to "
        "ErrorCode and HINTS in both SDKs and to docs/errors.md",
        "typescript/src/new.ts:4: SelfGraphError without a code; raise the subclass whose code fits, or pass code= "
        "({ code } in TypeScript)",
        "typescript/src/new.ts:11: SelfGraphError without a code; raise the subclass whose code fits, or pass code= "
        "({ code } in TypeScript)",
    ]


@pytest.mark.skipif(sys.version_info < (3, 11), reason="reading pyproject.toml needs tomllib")
def test_precheck_fails_a_new_core_dependency_unless_labelled_deps_ok(repo):
    pyproject = repo / "pyproject.toml"
    pyproject.write_text(
        pyproject.read_text()
        .replace('"neo4j>=5.14"]', '"neo4j>=5.14", "HTTPX[http2]>=0.27"]', 1)
        .replace('tokenizer = ["tiktoken>=0.5"]', 'tokenizer = ["tiktoken>=0.5", "regex"]', 1)
    )
    package = repo / "typescript/package.json"
    manifest = json.loads(package.read_text())
    manifest["dependencies"]["lodash"] = "^4.17.21"
    manifest["peerDependencies"]["undici"] = "*"
    manifest["optionalDependencies"] = {"left-pad": "^1.3.0"}
    package.write_text(json.dumps(manifest, indent=2) + "\n")
    code, out = precheck(repo)
    assert code == 1
    assert "[FAIL] core dependencies" in out
    assert "pyproject.toml: new core dependency 'httpx' in [project] dependencies" in out
    assert "typescript/package.json: new core dependency 'left-pad' in dependencies or optionalDependencies" in out
    assert "typescript/package.json: new core dependency 'lodash' in dependencies or optionalDependencies" in out
    assert "regex" not in out and "undici" not in out
    code, out = precheck(repo, labels="size-ok,deps-ok")
    assert code == 0
    assert "[warn] core dependencies" in out
    assert "allowed for this PR (deps-ok)" in out


def run_precheck(repo: Path, *args: str, python: str = sys.executable) -> tuple[int, str]:
    env = {**os.environ, "PRECHECK_REPO": str(repo), "PR_LABELS": ""}
    script = ROOT / "scripts" / "precheck.py"
    done = subprocess.run([python, str(script), *args], env=env, capture_output=True, text=True)
    return done.returncode, done.stdout + done.stderr


def test_precheck_checks_untracked_files(repo):
    (repo / "src/selfgraph/extra.py").write_text("# a comment the rules ban\nx = 1\n")
    code, out = run_precheck(repo, "--base", "main", "--skip", "tests,docstrings,errors,deps,conformance,size,merge")
    assert code == 1
    assert "src/selfgraph/extra.py:1: comment not allowed" in out
    assert "[info] changed files\n       ? src/selfgraph/extra.py" in out


def test_precheck_fails_a_changed_test_that_did_not_run_or_fails_on_the_branch(repo, tmp_path):
    (repo / "marker.txt").write_text("fixed\n")
    (repo / "tests").mkdir()
    (repo / "tests/test_new.py").write_text(
        "from pathlib import Path\n\n\n"
        "def test_guards():\n"
        '    assert (Path(__file__).parents[1] / "marker.txt").exists()\n\n\n'
        "def test_broken():\n"
        "    assert False\n"
    )
    (repo / "tests/test_typo.py").write_text("import selfgrap\n\n\ndef test_typo():\n    assert selfgrap\n")
    (repo / "tests/test_submodule.py").write_text("def test_submodule():\n    import selfgraph.no_such_module\n")
    (repo / "tests/test_extra.py").write_text(
        'import pytest\n\npytest.importorskip("no_such_extra")\n\n\ndef test_extra():\n    assert True\n'
    )
    pyproject = repo / "pyproject.toml"
    pyproject.write_text(pyproject.read_text().replace("\ncode = [\n", '\ncode = [\n    "no-such-parser==1.0",\n'))
    (repo / "tests/test_parser.py").write_text("def test_parser():\n    import no_such_parser\n")
    (repo / "tests/test_parsers.py").write_text("import no_such_parser\n\n\ndef test_parsers():\n    pass\n")
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "change")
    only_tests = ["--base", "main", "--skip", "text,docstrings,errors,deps,conformance,size,merge"]
    code, out = run_precheck(repo, *only_tests)
    assert code == 1
    assert "tests/test_new.py:8: test 'test_broken' fails on this branch" in out
    assert "tests/test_typo.py:4: test 'test_typo' did not run on this branch" in out
    assert "tests/test_submodule.py:1: test 'test_submodule' fails on this branch" in out
    assert "tests/test_extra.py:6: test 'test_extra' skips here, so it was not checked on main" in out
    for name in ("test_parser.py:1: test 'test_parser'", "test_parsers.py:4: test 'test_parsers'"):
        assert f"tests/{name} needs a package that is not installed here, so it was not checked" in out
    assert "test_guards" not in out
    no_pytest = tmp_path / "no-pytest"
    no_pytest.write_text("#!/bin/sh\necho 'No module named pytest' >&2\nexit 1\n")
    no_pytest.chmod(0o755)
    code, out = run_precheck(repo, *only_tests, "--python", str(no_pytest))
    assert code == 1
    assert "pytest did not run with " in out and "No module named pytest" in out


def test_precheck_reports_the_python_dependency_check_as_skipped_without_tomllib(repo):
    pyproject = repo / "pyproject.toml"
    pyproject.write_text(pyproject.read_text().replace('"neo4j>=5.14"]', '"neo4j>=5.14", "httpx"]', 1))
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "change")
    script = ROOT / "scripts" / "precheck.py"
    blocked = f"import runpy, sys; sys.modules['tomllib'] = None; sys.argv = sys.argv[1:]; runpy.run_path({str(script)!r}, run_name='__main__')"
    env = {**os.environ, "PRECHECK_REPO": str(repo), "PR_LABELS": ""}
    done = subprocess.run(
        [sys.executable, "-c", blocked, str(script), "--base", "main", *ONLY], env=env, capture_output=True, text=True
    )
    assert done.returncode == 0
    assert "[warn] core dependencies\n       pyproject.toml: not checked, reading it needs tomllib" in done.stdout


def test_precheck_fails_a_base_ref_that_does_not_exist(repo):
    code, out = run_precheck(repo, "--base", "upstream/main", *ONLY)
    assert code == 1
    assert "cannot resolve base ref 'upstream/main'" in out


def load_precheck():
    """Load scripts/precheck.py as a module. @return (ModuleType): the module."""
    spec = importlib.util.spec_from_file_location("precheck", ROOT / "scripts" / "precheck.py")
    precheck = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(precheck)
    return precheck


def test_precheck_leaves_out_a_vitest_test_with_only_a_blank_line_added_after_it(repo, monkeypatch):
    path = "typescript/test/a.test.ts"
    (repo / path).parent.mkdir(parents=True, exist_ok=True)
    (repo / path).write_text('it("old", () => {\n});\n')
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "old test")
    (repo / path).write_text('it("old", () => {\n});\n\nit("new", () => {\n});\n')
    monkeypatch.setenv("PRECHECK_REPO", str(repo))
    assert load_precheck()._changed_ts_tests([("M", path)], "HEAD") == {path: ["new"]}


@pytest.mark.parametrize("call", ["it.each([", "test.each([", "it.each<[string, () => number]>(["])
def test_precheck_names_the_vitest_test_whose_multi_line_table_changed(repo, monkeypatch, call):
    path = "typescript/test/a.test.ts"
    (repo / path).parent.mkdir(parents=True, exist_ok=True)
    source = (
        'it("above", () => {\n  text.match(/`/);\n  run(`\nit.each([\n  1,\n])("quoted %s", () => {});\n`);\n  check(1);\n});\n'
        f'{call}\n  [":)", size(1), /\\(/], // :(\n  ["b", size(2)],\n] as const)("sizes %s", (a, b) => {{\n}});\n'
        'describe.each([\n  "x",\n])("suite %s", () => {\n  setup(1);\n  it("below", () => {\n  });\n});\n'
    )
    (repo / path).write_text(source)
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "old tests")
    monkeypatch.setenv("PRECHECK_REPO", str(repo))
    (repo / path).write_text(source.replace("size(2)", "size(3)"))
    assert load_precheck()._changed_ts_tests([("M", path)], "HEAD") == {path: ["sizes %s"]}
    (repo / path).write_text(source.replace("check(1)", "check(2)"))
    assert load_precheck()._changed_ts_tests([("M", path)], "HEAD") == {path: ["above"]}
    (repo / path).write_text(source.replace("setup(1)", "setup(2)"))
    assert load_precheck()._changed_ts_tests([("M", path)], "HEAD") == {}


def test_precheck_judges_each_vitest_file_and_title_on_its_own_run(monkeypatch, tmp_path):
    precheck = load_precheck()
    repo, base = tmp_path / "repo", tmp_path / "base"
    for rel in ("a.test.ts", "new/b.test.ts"):
        (repo / "typescript/test" / rel).parent.mkdir(parents=True, exist_ok=True)
        (repo / "typescript/test" / rel).write_text("")
    (repo / "typescript/node_modules").mkdir()
    (base / "typescript").mkdir(parents=True)
    monkeypatch.setattr(precheck, "REPO", str(repo))
    monkeypatch.setattr(precheck.shutil, "which", lambda name: name)

    def vitest(args, cwd, **_):
        """Report a run of a.test.ts and die before reporting any other file."""
        if args[3] == "test/a.test.ts" and cwd.startswith(str(repo)):
            cases = '<testcase name="s &gt; rejects"><skipped/></testcase><testcase name="s &gt; rejects more"/>'
        elif args[3] == "test/a.test.ts":
            cases = ""
        else:
            return subprocess.CompletedProcess(args, 1, "", "killed")
        Path(args[args.index("--outputFile") + 1]).write_text(f"<testsuites>{cases}</testsuites>")
        return subprocess.CompletedProcess(args, 0, "", "")

    monkeypatch.setattr(precheck.subprocess, "run", vitest)
    tests = {"typescript/test/a.test.ts": ["rejects", "rejects more"], "typescript/test/new/b.test.ts": ["rejects"]}
    kinds = [kind for kind, _ in precheck._run_ts_tests(str(base), tests, {})]
    assert kinds == ["note", "ok", "fail", "fail"]
    assert (base / "typescript/test/new/b.test.ts").exists()


def test_precheck_matches_a_parameterized_vitest_title_by_the_values_it_runs_with():
    precheck = load_precheck()
    passed = [('suite > rejects {"limit":0} for ann', "passed")]
    title = "rejects %j for $name"
    assert precheck._judge("a.test.ts", title, [], passed, precheck._ts_match) == ("ok", "")
    assert precheck._judge("a.test.ts", title, passed, passed, precheck._ts_match)[0] == "fail"
    kind, message = precheck._judge("a.test.ts", "accepts %j", [], passed, precheck._ts_match)
    assert kind == "fail" and "did not run on this branch" in message


def test_precheck_notes_a_test_of_which_no_case_passed_as_not_checked():
    precheck = load_precheck()
    mixed = [("rejects 1", "skipped"), ("rejects 2", "missing")]
    kind, message = precheck._judge("a.test.ts", "rejects %d", [], mixed, precheck._ts_match)
    assert kind == "note" and "needs a package that is not installed here" in message
