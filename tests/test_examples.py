import asyncio
import os
import re
import subprocess
import sys
from pathlib import Path

import pytest

from selfgraph import SelfGraph, SQLiteStore

ROOT = Path(__file__).resolve().parents[1]
SKILL = ROOT / "skill" / "examples"
EMBEDDED_EXAMPLES = sorted(
    p for p in (ROOT / "examples").glob("*.py") if "LLMConfig(" not in p.read_text(encoding="utf-8")
)
WITHOUT_KUZU = "import runpy, sys; sys.modules['kuzu'] = None; sys.argv = sys.argv[1:]; runpy.run_path(sys.argv[0], run_name='__main__')"

QUICKSTART_BLOCKS = [
    b
    for b in re.findall(r"```python\n(.*?)```", (ROOT / "docs" / "quickstart.md").read_text(encoding="utf-8"), re.S)
    if "SQLiteStore(" in b
]
TUTORIAL = (ROOT / "docs" / "tutorial" / "index.md").read_text(encoding="utf-8")


def run_example(path, cwd, *args):
    """Run one example script with this interpreter, as a plain install without the kuzu package.

    @param path (Path): the example script.
    @param cwd (Path): the working directory, where a persistent store writes its files.
    @param args (str): command line arguments for the script.
    @return (subprocess.CompletedProcess): the finished process with its captured output.
    """
    env = {**os.environ, "PYTHONPATH": os.pathsep.join(filter(None, [str(ROOT / "src"), os.environ.get("PYTHONPATH")]))}
    return subprocess.run(
        [sys.executable, "-c", WITHOUT_KUZU, str(path), *args],
        cwd=cwd,
        env=env,
        capture_output=True,
        text=True,
        timeout=300,
        check=False,
    )


def test_examples_run_twice_in_one_directory_without_kuzu(tmp_path):
    assert {"quickstart.py", "blocking_quickstart.py", "read_at_time.py"} <= {p.name for p in EMBEDDED_EXAMPLES}
    for path in EMBEDDED_EXAMPLES:
        cwd = tmp_path / path.stem
        cwd.mkdir()
        first = run_example(path, cwd)
        assert first.returncode == 0, f"{path.name}: {first.stderr}"
        second = run_example(path, cwd)
        assert second.returncode == 0, f"{path.name}: {second.stderr}"
        assert second.stdout == first.stdout, path.name


def test_quickstart_doc_sqlite_snippets_run_in_order_twice(tmp_path):
    assert len(QUICKSTART_BLOCKS) >= 2
    for i, block in enumerate(QUICKSTART_BLOCKS):
        (tmp_path / f"snippet_{i}.py").write_text(block, encoding="utf-8")
    for _ in range(2):
        for i in range(len(QUICKSTART_BLOCKS)):
            done = run_example(tmp_path / f"snippet_{i}.py", tmp_path)
            assert done.returncode == 0, done.stderr


def test_skill_retrieval_example_runs_without_kuzu(tmp_path):
    done = run_example(ROOT / "skill" / "examples" / "retrieval.py", tmp_path, str(tmp_path / "notes.sqlite"))
    assert done.returncode == 0, done.stderr
    assert "Acme" in done.stdout


def test_skill_time_maintenance_and_code_examples_run_without_kuzu(tmp_path):
    pytest.importorskip("tree_sitter_python")
    db = str(tmp_path / "notes.sqlite")
    assert run_example(SKILL / "retrieval.py", tmp_path, db).returncode == 0

    async def first_relation():
        async with SelfGraph(SQLiteStore(db)) as graph:
            return (await graph.relations.list()).items[0].id

    relation = asyncio.run(first_relation())
    (tmp_path / "repo").mkdir()
    (tmp_path / "repo" / "app.py").write_text("def ping():\n    return 1\n", encoding="utf-8")
    for args, expected in (
        (("time.py", db, relation), relation),
        (("maintenance.py", db), "half_life_days=30.0"),
        (("code.py", db, str(tmp_path / "repo")), "app.py"),
    ):
        done = run_example(SKILL / args[0], tmp_path, *args[1:])
        assert done.returncode == 0, f"{args[0]}: {done.stderr}"
        assert expected in done.stdout, f"{args[0]}: {done.stdout}"


def test_tutorial_python_steps_print_the_output_the_page_shows(tmp_path):
    steps = "".join(re.findall(r"```python\n(.*?)```", TUTORIAL, re.S))
    assert "SelfGraph(" in steps
    script = tmp_path / "tutorial.py"
    script.write_text(
        "import ast, asyncio, sys\n"
        "code = compile(sys.stdin.read(), 'tutorial', 'exec', flags=ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)\n"
        "asyncio.run(eval(code, {}))\n",
        encoding="utf-8",
    )
    env = {**os.environ, "PYTHONPATH": os.pathsep.join(filter(None, [str(ROOT / "src"), os.environ.get("PYTHONPATH")]))}
    done = subprocess.run(
        [sys.executable, str(script)], input=steps, cwd=tmp_path, env=env, capture_output=True, text=True, timeout=300
    )
    assert done.returncode == 0, done.stderr
    assert done.stdout == "".join(re.findall(r"```text\n(.*?)```", TUTORIAL, re.S))
