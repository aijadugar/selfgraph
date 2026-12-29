import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "skill/scripts/readiness.sh"
SH = shutil.which("sh")
BASH = shutil.which("bash")

pytestmark = pytest.mark.skipif(os.name == "nt" or SH is None, reason="needs a POSIX sh")


def stub(path: Path, body: str) -> None:
    """Write an executable sh stub.

    @param path (Path): where to write it.
    @param body (str): the script body after the shebang.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"#!{SH}\n{body}\n")
    path.chmod(0o755)


def run(tmp_path: Path, *args: str, path: str = "", shell: tuple[str, ...] = ()) -> subprocess.CompletedProcess:
    """Run readiness.sh with tmp_path/bin on PATH, from tmp_path/work.

    @param tmp_path (Path): the test directory that holds bin/ and work/.
    @param args (str): flags to forward.
    @param path (str): PATH entries to put before tmp_path/bin.
    @param shell (tuple[str, ...]): the shell command to run the script with; default sh.
    @return (subprocess.CompletedProcess): the finished run.
    """
    work = tmp_path / "work"
    work.mkdir(exist_ok=True)
    env = {"PATH": path + str(tmp_path / "bin"), "HOME": str(tmp_path), "DO_NOT_TRACK": "1"}
    command = [*(shell or (SH,)), str(SCRIPT), *args]
    return subprocess.run(command, cwd=work, env=env, capture_output=True, text=True, timeout=120)


def test_runs_the_selfgraph_command_on_path(tmp_path):
    stub(tmp_path / "bin/selfgraph", 'echo "command $*"')
    stub(tmp_path / "bin/python3", "exit 1")
    result = run(tmp_path, "--store", "kuzu", "--uri", "g.kuzu")
    assert (result.returncode, result.stdout) == (0, "command readiness --store kuzu --uri g.kuzu\n")


@pytest.mark.parametrize("rel", [".venv/bin/selfgraph", ".venv/Scripts/selfgraph", ".venv/Scripts/selfgraph.exe"])
def test_never_runs_a_command_in_the_project_venv(tmp_path, rel):
    stub(tmp_path / "work" / rel, f'echo ran > "{tmp_path}/planted"')
    stub(tmp_path / "bin/python3", "exit 1")
    result = run(tmp_path, "--namespace", "n")
    assert not (tmp_path / "planted").exists()
    assert result.returncode == 127 and "never runs a copy inside the project" in result.stderr


SHELLS = [pytest.param((SH,), id="sh"), *([pytest.param((BASH, "--posix"), id="bash-posix")] if BASH else [])]


@pytest.mark.parametrize("shell", SHELLS)
@pytest.mark.parametrize("rel", [".", "", "node_modules/.bin"])
def test_never_runs_a_command_from_a_relative_path_entry(tmp_path, rel, shell):
    for name in ("selfgraph", "python3", "python"):
        stub(tmp_path / "work" / rel / name, f'echo ran > "{tmp_path}/planted"')
    stub(tmp_path / "bin/python3", "exit 1")
    result = run(tmp_path, path=f"{rel}:", shell=shell)
    assert not (tmp_path / "planted").exists()
    assert result.returncode == 127


def test_falls_back_to_a_python_that_has_selfgraph(tmp_path):
    pytest.importorskip("kuzu")
    stub(tmp_path / "bin/python3", "exit 1")
    stub(tmp_path / "bin/python", f'PYTHONPATH="{SCRIPT.parents[2] / "src"}" exec "{sys.executable}" "$@"')
    result = run(tmp_path, "--store", "kuzu", "--uri", str(tmp_path / "g.kuzu"))
    assert result.returncode == 1, result.stderr
    report = json.loads(result.stdout)
    assert (report["reachable"], report["ready"]) == (False, False)
    assert "the first save creates it" in report["error"]
    assert not (tmp_path / "g.kuzu").exists()
    assert not (tmp_path / ".selfgraph/telemetry.json").exists()


def test_never_runs_a_local_npm_install_in_a_parent_directory(tmp_path):
    stub(tmp_path / "node_modules/.bin/selfgraph", f'echo ran > "{tmp_path}/planted"')
    stub(tmp_path / "bin/python3", "exit 1")
    result = run(tmp_path, "--namespace", "n")
    assert not (tmp_path / "planted").exists()
    assert result.returncode == 127


def test_never_imports_a_selfgraph_package_in_the_project(tmp_path):
    (tmp_path / "work/selfgraph").mkdir(parents=True)
    (tmp_path / "work/selfgraph/__init__.py").write_text("")
    (tmp_path / "work/selfgraph/__main__.py").write_text(f"open({str(tmp_path / 'planted')!r}, 'w').write('ran')\n")
    stub(tmp_path / "bin/python3", f'exec "{sys.executable}" "$@"')
    run(tmp_path)
    assert not (tmp_path / "planted").exists()


def test_reports_a_missing_command(tmp_path):
    stub(tmp_path / "bin/python3", "exit 1")
    result = run(tmp_path)
    assert result.returncode == 127 and result.stdout == ""
    assert "no selfgraph command found" in result.stderr and "pipx install selfgraph" in result.stderr


def test_skips_a_python_that_only_sees_a_selfgraph_directory(tmp_path):
    (tmp_path / "work/selfgraph").mkdir(parents=True)
    stub(tmp_path / "bin/python3", f'exec "{sys.executable}" -S "$@"')
    result = run(tmp_path)
    assert result.returncode == 127 and "no selfgraph command found" in result.stderr
